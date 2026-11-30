/**
 * Pedestrian walk graph.
 *
 *  - Pavements are derived from the drivable roads (offset beside the carriageway, tag-aware, none along the tram reservation),
 *    with corner links around junctions and a crosswalk across every leg of a junction.
 *  - Footways, paths, pedestrian streets and steps from the data are added as they are, snapped to the pavements.
 *  - Plazas become a coarse grid of nodes so people can cross open squares.
 *  - Every edge is tested against the tram tracks and the car lanes: each intersection becomes a crossing (`Xing`) carrying
 *    the tram crossing id (signal state) and/or a pedestrian zone registered with the traffic network (cars give way).
 */
import type { AreaData, BuildingData, CrossingData, StationData, WorldData } from '../../world/schema.ts';
import { StaticGrid } from '../life/grid.ts';
import { Poly, hyp, offsetRight, pointInPolygon, ringArea, ringBounds, segIntersect, smoothPolyline } from '../life/geom.ts';
import * as G from '../life/geom.ts';
import { GAUGE_HALF_WIDTH } from '../life/trackIndex.ts';
import type { TrackIndex } from '../life/trackIndex.ts';
import type { RoadNetwork } from '../traffic/network.ts';
import type { DirEdge, Node, PedZone } from '../traffic/types.ts';

const WALK_TRACK_CLEARANCE = GAUGE_HALF_WIDTH + 0.95;

export const EdgeKind = { Pavement: 0, Footway: 1, Crosswalk: 2, Plaza: 3, Link: 4 } as const;
export type EdgeKind = (typeof EdgeKind)[keyof typeof EdgeKind];

export interface WNode {
  id: number;
  x: number;
  z: number;
  edges: number[];
  /** attraction / richness weight for spawning and destinations */
  w: number;
  park: boolean;
  /** 0..1 proximity to a tram station */
  hub: number;
  /** bars and clubs nearby */
  night: number;
}

export interface TramX {
  trackIdx: number;
  trackId: string;
  /** first and last arc-length of the track that the crossing covers (equal for a perpendicular crossing) */
  s: number;
  s0: number;
  s1: number;
  crossingId: string;
  signalised: boolean;
}

export interface Xing {
  id: number;
  /** distance along the edge (from `a`) where the crossing starts and ends */
  sa: number;
  sb: number;
  trams: TramX[];
  road: PedZone | null;
  sigNode: Node | null;
  legGroup: number;
  /** index in `edge.xings` of the last crossing chained with this one (no refuge between) */
  chainEnd: number;
  x: number;
  z: number;
  /** pedestrians waiting/crossing (activity hook for the tram driver) */
  presence: number;
}

export interface WEdge {
  id: number;
  a: number;
  b: number;
  poly: Poly;
  len: number;
  kind: EdgeKind;
  width: number;
  xings: Xing[];
  /** junction node and leg (crosswalks created for a leg) */
  node: Node | null;
  leg: DirEdge | null;
  speed: number;
}

export interface PlatformInfo {
  stationId: string;
  name: string;
  trackIdx: number;
  trackId: string;
  stopS: number;
  side: 'left' | 'right';
  polygon: [number, number][];
  sMin: number;
  sMax: number;
  /** lateral extent beyond the gauge, on the platform side (positive numbers, from the rail axis) */
  latMin: number;
  latMax: number;
  cx: number;
  cz: number;
  importance: number;
  stopIndex: number;
  accessNode: number;
}

export class WalkGraph {
  readonly nodes: WNode[] = [];
  readonly edges: WEdge[] = [];
  readonly xings: Xing[] = [];
  readonly platforms: PlatformInfo[] = [];
  readonly nodeGrid = new StaticGrid(25);
  readonly shopNodes: number[] = [];
  readonly parkNodes: number[] = [];
  readonly hubNodes: number[] = [];
  readonly nightNodes: number[] = [];
  private tPrev = 0;
  readonly stats = { timings: {} as Record<string, number>, nodes: 0, edges: 0, lengthKm: 0, xings: 0, tramXings: 0, roadXings: 0, plazaNodes: 0, pavementKm: 0, footKm: 0 };
  private nid = 0;
  readonly net: RoadNetwork;
  readonly tracks: TrackIndex;
  readonly world: WorldData;

  constructor(world: WorldData, net: RoadNetwork, tracks: TrackIndex) {
    this.world = world;
    this.net = net;
    this.tracks = tracks;
    this.build();
  }

  // ───────────────────────── nodes and edges ─────────────────────────

  private nodeAt(x: number, z: number, merge = 0.5): number {
    let found = -1;
    let bd = merge;
    this.nodeGrid.query(x, z, merge + 0.1, (id) => {
      const n = this.nodes[id];
      const d = hyp(n.x - x, n.z - z);
      if (d < bd) {
        bd = d;
        found = id;
      }
    });
    if (found >= 0) return found;
    const n: WNode = { id: this.nid++, x, z, edges: [], w: 1, park: false, hub: 0, night: 0 };
    this.nodes.push(n);
    this.nodeGrid.insert(n.id, x, z);
    return n.id;
  }

  private addEdge(a: number, b: number, xs: ArrayLike<number>, zs: ArrayLike<number>, kind: EdgeKind, width: number, node: Node | null = null, leg: DirEdge | null = null): WEdge | null {
    if (a === b) return null;
    const poly = new Poly(xs, zs);
    if (poly.length < 0.3) return null;
    const e: WEdge = {
      id: this.edges.length, a, b, poly, len: poly.length, kind, width, xings: [], node, leg,
      speed: kind === EdgeKind.Crosswalk ? 1.15 : 1,
    };
    this.edges.push(e);
    this.nodes[a].edges.push(e.id);
    this.nodes[b].edges.push(e.id);
    return e;
  }

  private linkNodes(a: number, b: number, kind: EdgeKind = EdgeKind.Link, width = 2): WEdge | null {
    const A = this.nodes[a];
    const B = this.nodes[b];
    return this.addEdge(a, b, [A.x, B.x], [A.z, B.z], kind, width);
  }

  // ───────────────────────── build ─────────────────────────

  private build(): void {
    const tm = (label: string) => {
      if (typeof performance === 'undefined') return;
      const t = performance.now();
      this.stats.timings[label] = Math.round(t - this.tPrev);
      this.tPrev = t;
    };
    this.tPrev = typeof performance === 'undefined' ? 0 : performance.now();
    const world = this.world;
    const net = this.net;
    const tracks = this.tracks;

    // ── 1. footways, paths, pedestrian streets
    const FOOT = new Set(['footway', 'path', 'pedestrian', 'steps', 'living_street']);
    const footRoads = world.roads.filter((r) => FOOT.has(r.kind) && r.kind !== 'living_street' && r.points.length >= 2);
    // vertex incidence to split at shared vertices
    const tmp = new StaticGrid(2);
    const vpos: { x: number; z: number; n: number }[] = [];
    const vid = (x: number, z: number): number => {
      let f = -1;
      tmp.query(x, z, 0.7, (id) => {
        if (f < 0 && hyp(vpos[id].x - x, vpos[id].z - z) < 0.6) f = id;
      });
      if (f >= 0) {
        vpos[f].n++;
        return f;
      }
      vpos.push({ x, z, n: 1 });
      tmp.insert(vpos.length - 1, x, z);
      return vpos.length - 1;
    };
    const fv = footRoads.map((r) => r.points.map((p) => vid(p[0], p[2])));
    const footEnds: number[] = [];
    footRoads.forEach((r, ri) => {
      const ids = fv[ri];
      const splits = [0];
      for (let i = 1; i < ids.length - 1; i++) if (vpos[ids[i]].n > 1) splits.push(i);
      splits.push(ids.length - 1);
      for (let k = 0; k < splits.length - 1; k++) {
        const pts = r.points.slice(splits[k], splits[k + 1] + 1);
        if (pts.length < 2) continue;
        const [xs, zs] = smoothPolyline(pts, 4);
        const a = this.nodeAt(xs[0], zs[0]);
        const b = this.nodeAt(xs[xs.length - 1], zs[zs.length - 1]);
        const e = this.addEdge(a, b, xs, zs, EdgeKind.Footway, Math.min(Math.max(r.width, 1.6), r.kind === 'pedestrian' ? 7 : 3.5));
        if (e !== null) {
          if (r.kind === 'steps') e.speed = 0.7;
          this.stats.footKm += e.len / 1000;
          if (k === 0) footEnds.push(a);
          if (k === splits.length - 2) footEnds.push(b);
        }
      }
    });

    tm('footways');
    // ── 2. pavements along drivable roads
    interface Leg {
      node: Node;
      dx: number;
      dz: number;
      legKey: number;
      road: number;
      ends: { w: number; x: number; z: number }[];
    }
    const legs = new Map<string, Leg>();
    const legAt = (node: Node, e: DirEdge, outward: [number, number]): Leg => {
      const key = node.id + ':' + (e.rev !== null ? Math.min(e.id, e.rev.id) : e.id);
      let l = legs.get(key);
      if (l === undefined) {
        l = { node, dx: outward[0], dz: outward[1], legKey: e.id, road: e.rank, ends: [] };
        legs.set(key, l);
      }
      return l;
    };
    const defaultSide = (e: DirEdge): 'both' | 'none' => {
      if (e.rank >= 7 || !e.car || e.road.kind === 'service' || e.road.kind.endsWith('_link')) return 'none';
      return 'both';
    };
    const attach = footEnds.map((n) => [this.nodes[n].x, this.nodes[n].z, n] as [number, number, number]);
    const attachGrid = new StaticGrid(6);
    attach.forEach((a, i) => attachGrid.insert(i, a[0], a[1]));
    const tmpPose = { x: 0, z: 0, tx: 0, tz: 0 };
    for (const e of net.edges) {
      if (!e.car) continue;
      if (e.rev !== null && e.id > e.rev.id) continue; // one pass per physical road
      const tag = e.road.sidewalk ?? defaultSide(e);
      if (tag === 'none') continue;
      const wantR = tag === 'both' || tag === 'right';
      const wantL = tag === 'both' || tag === 'left';
      const lane0 = e.lanes[0].poly;
      // centreline: lane 0 shifted back by its offset
      const [cx, cz] = offsetRight(lane0.xs, lane0.zs, -e.lane0Off);
      const off = e.width / 2 + 1.3;
      for (const side of [1, -1]) {
        if ((side === 1 && !wantR) || (side === -1 && !wantL)) continue;
        const [px, pz] = offsetRight(cx, cz, side * off);
        // cut away stretches near the tram reservation
        const pieces: [number[], number[]][] = [];
        let cur: [number[], number[]] = [[], []];
        for (let i = 0; i < px.length; i++) {
          const bad = tracks.distance(px[i], pz[i], 3.4) < 3.4;
          if (bad) {
            if (cur[0].length >= 2) pieces.push(cur);
            cur = [[], []];
          } else {
            cur[0].push(px[i]);
            cur[1].push(pz[i]);
          }
        }
        if (cur[0].length >= 2) pieces.push(cur);
        for (const [qx, qz] of pieces) {
          // split at footway endpoints close to the pavement
          const poly = new Poly(qx, qz);
          const cuts: { s: number; foot: number }[] = [];
          for (let i = 0; i < poly.n - 1; i++) {
            const mx = (poly.xs[i] + poly.xs[i + 1]) / 2;
            const mz = (poly.zs[i] + poly.zs[i + 1]) / 2;
            attachGrid.query(mx, mz, poly.cum[i + 1] - poly.cum[i] + 3, (id) => {
              const a = attach[id];
              const s = poly.project(a[0], a[1]);
              if (Poly.lastD2 < 2.6 * 2.6 && s > 2 && s < poly.length - 2 && !cuts.some((c) => c.foot === a[2])) cuts.push({ s, foot: a[2] });
            });
          }
          cuts.sort((p, q) => p.s - q.s);
          const ss = [0, ...cuts.map((c) => c.s), poly.length];
          let prevNode = -1;
          for (let k = 0; k < ss.length - 1; k++) {
            if (ss[k + 1] - ss[k] < 0.4) continue;
            const xs: number[] = [];
            const zs: number[] = [];
            poly.at(ss[k], tmpPose);
            xs.push(tmpPose.x);
            zs.push(tmpPose.z);
            for (let i = 0; i < poly.n; i++) if (poly.cum[i] > ss[k] + 0.3 && poly.cum[i] < ss[k + 1] - 0.3) {
              xs.push(poly.xs[i]);
              zs.push(poly.zs[i]);
            }
            poly.at(ss[k + 1], tmpPose);
            xs.push(tmpPose.x);
            zs.push(tmpPose.z);
            const a = prevNode >= 0 ? prevNode : this.nodeAt(xs[0], zs[0], 0.3);
            const b = this.nodeAt(xs[xs.length - 1], zs[zs.length - 1], 0.3);
            const ed = this.addEdge(a, b, xs, zs, EdgeKind.Pavement, 2.0);
            if (ed !== null) this.stats.pavementKm += ed.len / 1000;
            prevNode = b;
            if (k < cuts.length) this.linkNodes(b, cuts[k].foot);
          }
          // leg ends for junction corners
          if (poly.length > 1) {
            const first = this.nodeAt(poly.xs[0], poly.zs[0], 0.3);
            const last = this.nodeAt(poly.xs[poly.n - 1], poly.zs[poly.n - 1], 0.3);
            // only the real ends (cuts at tram clearances are dead ends)
            if (qx[0] === px[0] && qz[0] === pz[0]) {
              const l = legAt(e.from, e, [e.sx, e.sz]);
              l.ends.push({ w: first, x: poly.xs[0], z: poly.zs[0] });
            }
            if (qx[qx.length - 1] === px[px.length - 1] && qz[qz.length - 1] === pz[pz.length - 1]) {
              const l = legAt(e.to, e, [-e.ex, -e.ez]);
              l.ends.push({ w: last, x: poly.xs[poly.n - 1], z: poly.zs[poly.n - 1] });
            }
          }
        }
      }
    }
    // reverse-direction legs: edges whose reverse was skipped still define a leg at both nodes (handled by legAt keys)

    tm('pavements');
    // ── 3. junction corners and crosswalks
    const byNode = new Map<number, Leg[]>();
    for (const l of legs.values()) {
      let a = byNode.get(l.node.id);
      if (a === undefined) byNode.set(l.node.id, (a = []));
      a.push(l);
    }
    const seenLink = new Set<number>();
    const link = (a: number, b: number, kind: EdgeKind, node: Node | null, leg: DirEdge | null, width: number) => {
      if (a === b) return;
      const key = Math.min(a, b) * 1_000_000 + Math.max(a, b);
      if (seenLink.has(key)) return;
      seenLink.add(key);
      const A = this.nodes[a];
      const B = this.nodes[b];
      if (hyp(A.x - B.x, A.z - B.z) > 34) return;
      this.addEdge(a, b, [A.x, B.x], [A.z, B.z], kind, width, node, leg);
    };
    for (const [nid, ls] of byNode) {
      const node = net.nodes[nid];
      // crosswalk across each leg
      const degree = new Set([...node.in.map((e) => e.from.id), ...node.out.map((e) => e.to.id)]).size;
      for (const l of ls) {
        if (l.ends.length === 2 && degree >= 3 && l.road < 7) {
          const edge = node.in.concat(node.out).find((e) => e.id === l.legKey) ?? null;
          const leg = node.in.find((e) => e.rev !== null && (e.id === l.legKey || e.rev.id === l.legKey)) ?? node.in.find((e) => e.id === l.legKey) ?? edge;
          link(l.ends[0].w, l.ends[1].w, EdgeKind.Crosswalk, node, leg, 3);
        }
      }
      if (ls.length === 1) {
        if (ls[0].ends.length === 2) link(ls[0].ends[0].w, ls[0].ends[1].w, EdgeKind.Link, null, null, 2);
        continue;
      }
      const sorted = ls.slice().sort((p, q) => Math.atan2(p.dz, p.dx) - Math.atan2(q.dz, q.dx));
      for (let i = 0; i < sorted.length; i++) {
        const A = sorted[i];
        const B = sorted[(i + 1) % sorted.length];
        if (A === B) continue;
        let best = Infinity;
        let pa = -1;
        let pb = -1;
        for (const ea of A.ends) {
          for (const eb of B.ends) {
            const d = hyp(ea.x - eb.x, ea.z - eb.z);
            // avoid pairing the same sides twice
            if (d < best && !seenLink.has(Math.min(ea.w, eb.w) * 1_000_000 + Math.max(ea.w, eb.w))) {
              best = d;
              pa = ea.w;
              pb = eb.w;
            }
          }
        }
        if (pa >= 0 && best < 30) link(pa, pb, EdgeKind.Link, null, null, 2);
      }
    }

    tm('corners');
    // ── 4. plazas
    this.buildPlazas(world.areas);

    tm('plazas');
    // ── 5. connectivity cleanup: stitch nearby free ends
    this.stitchFreeEnds();

    tm('stitch');
    // ── 5b. nothing may end on the rails: trim edges that stop inside the tram gauge
    this.trimFoulEnds();

    tm('trim');
    // ── 6. crossings (tram tracks and car lanes)
    this.buildCrossings(world.crossings);

    tm('crossings');
    // ── 7. node attributes, platforms
    this.buildAttributes(world.buildings, world.areas, world.stations);

    tm('attributes');
    this.stats.nodes = this.nodes.length;
    this.stats.edges = this.edges.length;
    for (const e of this.edges) this.stats.lengthKm += e.len / 1000;
    this.stats.xings = this.xings.length;
  }

  private buildPlazas(areas: readonly AreaData[]): void {
    const cell = 13;
    const plazaNodes: number[] = [];
    for (const a of areas) {
      if (a.kind !== 'plaza') continue;
      const area = ringArea(a.polygon);
      if (area < 120) continue;
      const [x0, z0, x1, z1] = ringBounds(a.polygon);
      const grid = new Map<number, number>();
      const key = (i: number, j: number) => i * 4096 + j;
      const inside = (x: number, z: number) => pointInPolygon(x, z, a.polygon, a.holes);
      const i0 = Math.floor(x0 / cell);
      const i1 = Math.ceil(x1 / cell);
      const j0 = Math.floor(z0 / cell);
      const j1 = Math.ceil(z1 / cell);
      if ((i1 - i0) * (j1 - j0) > 900) continue;
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const x = (i + 0.5) * cell;
          const z = (j + 0.5) * cell;
          if (!inside(x, z) || !inside(x + 1.5, z) || !inside(x - 1.5, z) || !inside(x, z + 1.5) || !inside(x, z - 1.5)) continue;
          if (this.tracks.distance(x, z, 4) < 4) continue;
          const id = this.nodeAt(x, z, 2);
          grid.set(key(i, j), id);
          plazaNodes.push(id);
        }
      }
      if (grid.size === 0) {
        // small plaza: one node at its centre
        const cx = (x0 + x1) / 2;
        const cz = (z0 + z1) / 2;
        if (inside(cx, cz)) plazaNodes.push(this.nodeAt(cx, cz, 2));
        continue;
      }
      for (const [k, id] of grid) {
        const i = Math.floor(k / 4096);
        const j = k - i * 4096;
        for (const [di, dj] of [[1, 0], [0, 1], [1, 1], [1, -1]]) {
          const o = grid.get(key(i + di, j + dj));
          if (o === undefined || o === id) continue;
          const A = this.nodes[id];
          const B = this.nodes[o];
          const mx = (A.x + B.x) / 2;
          const mz = (A.z + B.z) / 2;
          if (!inside(mx, mz)) continue;
          this.addEdge(id, o, [A.x, B.x], [A.z, B.z], EdgeKind.Plaza, 8);
        }
      }
    }
    this.stats.plazaNodes = plazaNodes.length;
    // access from plazas to the rest of the graph
    const plazaSet = new Set(plazaNodes);
    for (const id of plazaNodes) {
      const n = this.nodes[id];
      let best = -1;
      let bd = 11;
      this.nodeGrid.query(n.x, n.z, 12, (o) => {
        if (plazaSet.has(o) || o === id) return;
        const d = hyp(this.nodes[o].x - n.x, this.nodes[o].z - n.z);
        if (d < bd && this.tracks.nearest((n.x + this.nodes[o].x) / 2, (n.z + this.nodes[o].z) / 2, 2) === null) {
          bd = d;
          best = o;
        }
      });
      if (best >= 0) this.linkNodes(id, best, EdgeKind.Link, 4);
    }
  }

  /** Connect isolated degree-1 nodes to a close node of another component-ish (cheap heuristic: nearest node within 4 m). */
  private stitchFreeEnds(): void {
    const n0 = this.nodes.length;
    for (let i = 0; i < n0; i++) {
      const n = this.nodes[i];
      if (n.edges.length !== 1) continue;
      let best = -1;
      let bd = 4.5;
      this.nodeGrid.query(n.x, n.z, 5, (o) => {
        if (o === i) return;
        const m = this.nodes[o];
        const d = hyp(m.x - n.x, m.z - n.z);
        if (d < bd && !n.edges.some((eid) => this.edges[eid].a === o || this.edges[eid].b === o)) {
          bd = d;
          best = o;
        }
      });
      if (best >= 0) this.linkNodes(i, best);
    }
  }

  private trimFoulEnds(): void {
    const tracks = this.tracks;
    const clear = WALK_TRACK_CLEARANCE;
    const pose = { x: 0, z: 0, tx: 0, tz: 0 };
    const removeFrom = (node: number, eid: number) => {
      const l = this.nodes[node].edges;
      const i = l.indexOf(eid);
      if (i >= 0) l.splice(i, 1);
    };
    for (const e of this.edges) {
      const p = e.poly;
      const near = tracks.nearest((p.xs[0] + p.xs[p.n - 1]) / 2, (p.zs[0] + p.zs[p.n - 1]) / 2, e.len / 2 + 3);
      if (near === null) continue;
      const da = tracks.distance(p.xs[0], p.zs[0], clear);
      const db = tracks.distance(p.xs[p.n - 1], p.zs[p.n - 1], clear);
      if (da >= clear && db >= clear) continue;
      // keep the longest stretch that is clear of the gauge at the ends; scan every 0.5 m
      let s0 = 0;
      let s1 = e.len;
      if (da < clear) {
        s0 = -1;
        for (let u = 0; u <= e.len; u += 0.5) {
          p.at(u, pose);
          if (tracks.distance(pose.x, pose.z, clear) >= clear) {
            s0 = u;
            break;
          }
        }
      }
      if (db < clear) {
        s1 = -1;
        for (let u = e.len; u >= 0; u -= 0.5) {
          p.at(u, pose);
          if (tracks.distance(pose.x, pose.z, clear) >= clear) {
            s1 = u;
            break;
          }
        }
      }
      if (s0 < 0 || s1 < 0 || s1 - s0 < 0.6) {
        // remove the edge entirely
        removeFrom(e.a, e.id);
        removeFrom(e.b, e.id);
        e.len = 0.001;
        e.a = e.b = -1;
        e.poly = new Poly([p.xs[0], p.xs[0] + 0.001], [p.zs[0], p.zs[0]]);
        continue;
      }
      const xs: number[] = [];
      const zs: number[] = [];
      p.at(s0, pose);
      xs.push(pose.x);
      zs.push(pose.z);
      for (let i = 0; i < p.n; i++) if (p.cum[i] > s0 + 0.3 && p.cum[i] < s1 - 0.3) {
        xs.push(p.xs[i]);
        zs.push(p.zs[i]);
      }
      p.at(s1, pose);
      xs.push(pose.x);
      zs.push(pose.z);
      const np = new Poly(xs, zs);
      if (s0 > 0) {
        removeFrom(e.a, e.id);
        e.a = this.nodeAt(xs[0], zs[0], 0.3);
        this.nodes[e.a].edges.push(e.id);
      }
      if (s1 < e.len) {
        removeFrom(e.b, e.id);
        e.b = this.nodeAt(xs[xs.length - 1], zs[zs.length - 1], 0.3);
        this.nodes[e.b].edges.push(e.id);
      }
      e.poly = np;
      e.len = np.length;
    }
  }

  // ───────────────────────── crossings ─────────────────────────

  private buildCrossings(crossings: readonly CrossingData[]): void {
    const net = this.net;
    const tracks = this.tracks;
    const pedCross = crossings.filter((c) => c.kind !== 'road');
    interface Hit {
      margin: number;
      s: number;
      kind: 0 | 1;
      track: number;
      ts: number;
      x: number;
      z: number;
      cosA: number;
      lane: number;
    }
    const hits: Hit[] = [];
    const tmpPose = { x: 0, z: 0, tx: 0, tz: 0 };
    const seenLane = new Set<number>();
    let xid = 0;
    for (const e of this.edges) {
      if (e.a < 0) continue;
      hits.length = 0;
      const p = e.poly;
      const mid0 = p.at(e.len / 2, tmpPose);
      void mid0;
      const edgeNearTrack = tracks.nearest(tmpPose.x, tmpPose.z, e.len / 2 + 3) !== null;
      const checkLanes = e.kind !== EdgeKind.Pavement;
      for (let i = 0; i < p.n - 1; i++) {
        const ax = p.xs[i];
        const az = p.zs[i];
        const bx = p.xs[i + 1];
        const bz = p.zs[i + 1];
        const sl = hyp(bx - ax, bz - az);
        if (sl < 1e-6) continue;
        // tracks
        if (edgeNearTrack) tracks.crossings(ax, az, bx, bz, (ti, ts, x, z, t, cosA) => {
          const ty = tracks.tracks[ti].path.sample(ts).pos[1];
          void ty;
          hits.push({ margin: -1, s: p.cum[i] + t * sl, kind: 0, track: ti, ts, x, z, cosA, lane: -1 });
        });
        // car lanes
        if (!checkLanes) continue;
        seenLane.clear();
        net.laneGrid.query((ax + bx) / 2, (az + bz) / 2, sl / 2 + 8, (lid) => {
          if (seenLane.has(lid)) return;
          seenLane.add(lid);
          const lane = net.laneOf(lid);
          if (lane === undefined || !lane.car) return;
          const lp = lane.poly;
          for (let j = 0; j < lp.n - 1; j++) {
            const lx0 = lp.xs[j];
            const lz0 = lp.zs[j];
            const lx1 = lp.xs[j + 1];
            const lz1 = lp.zs[j + 1];
            if (Math.max(lx0, lx1) < Math.min(ax, bx) - 0.1 || Math.min(lx0, lx1) > Math.max(ax, bx) + 0.1) continue;
            if (Math.max(lz0, lz1) < Math.min(az, bz) - 0.1 || Math.min(lz0, lz1) > Math.max(az, bz) + 0.1) continue;
            const t = segIntersect(ax, az, bx, bz, lx0, lz0, lx1, lz1);
            if (t >= 0) hits.push({ margin: 1.4, s: p.cum[i] + t * sl, kind: 1, track: -1, ts: 0, x: ax + (bx - ax) * t, z: az + (bz - az) * t, cosA: 0, lane: lid });
          }
        });
      }
      // stretches of the edge that lie inside the tram gauge without crossing the axis (ends on the rails, runs alongside)
      const mid = e.poly.at(e.len / 2, tmpPose);
      void mid;
      const nearTrack = tracks.nearest(tmpPose.x, tmpPose.z, e.len / 2 + 3.2) !== null;
      for (let u = 0; nearTrack && u <= e.len + 1e-6; u += 1.0) {
        e.poly.at(Math.min(u, e.len), tmpPose);
        const th = tracks.nearest(tmpPose.x, tmpPose.z, GAUGE_HALF_WIDTH + 1.0);
        if (th !== null) hits.push({ margin: 0.7, s: Math.min(u, e.len), kind: 0, track: th.track, ts: th.s, x: tmpPose.x, z: tmpPose.z, cosA: 0, lane: -1 });
      }
      if (hits.length === 0) continue;
      hits.sort((a, b) => a.s - b.s);
      // cluster tram hits and road hits separately
      for (const kind of [0, 1] as const) {
        const hs = hits.filter((h) => h.kind === kind);
        let k = 0;
        while (k < hs.length) {
          let j = k;
          const gap = kind === 0 ? 14 : 10;
          while (j + 1 < hs.length && hs[j + 1].s - hs[j].s < gap) j++;
          const first = hs[k];
          const last = hs[j];
          let sa = first.s;
          let sb = last.s;
          const xing: Xing = {
            id: xid++, sa: 0, sb: 0, trams: [], road: null, sigNode: null, legGroup: 0, chainEnd: 0,
            x: (first.x + last.x) / 2, z: (first.z + last.z) / 2, presence: 0,
          };
          if (kind === 0) {
            let m = 0;
            for (let q = k; q <= j; q++) {
              const h = hs[q];
              const sin = Math.sqrt(Math.max(0.1, 1 - h.cosA * h.cosA));
              m = Math.max(m, h.margin >= 0 ? h.margin : (GAUGE_HALF_WIDTH + 1.15) / Math.max(0.35, sin));
              const same = xing.trams.find((t) => t.trackIdx === h.track && Math.abs(t.s - h.ts) < 40);
              if (same !== undefined) {
                if (h.ts < same.s0) same.s0 = h.ts;
                if (h.ts > same.s1) same.s1 = h.ts;
              } else {
                // registered crossing?
                let reg: CrossingData | undefined;
                let bd = 1e9;
                const tid = tracks.tracks[h.track].id;
                for (const c of pedCross) {
                  if (c.trackId !== tid) continue;
                  const d = Math.abs(c.s - h.ts);
                  if (d < c.width / 2 + 7 && d < bd) {
                    bd = d;
                    reg = c;
                  }
                }
                xing.trams.push({
                  trackIdx: h.track, trackId: tid, s: h.ts, s0: h.ts, s1: h.ts, crossingId: reg?.id ?? '', signalised: reg?.signalised ?? false,
                });
              }
            }
            sa = Math.max(0, sa - m);
            sb = Math.min(e.len, sb + m);
            this.stats.tramXings++;
          } else {
            sa = Math.max(0, sa - 1.4);
            sb = Math.min(e.len, sb + 1.4);
            const reach = Math.max(4.5, (sb - sa) / 2 + 3);
            xing.road = net.addPedZone(xing.x, xing.z, reach);
            if (e.node !== null && e.leg !== null) {
              xing.sigNode = e.node;
              xing.legGroup = e.leg.group;
            }
            this.stats.roadXings++;
          }
          xing.sa = sa;
          xing.sb = sb;
          e.xings.push(xing);
          this.xings.push(xing);
          k = j + 1;
        }
      }
      e.xings.sort((a, b) => a.sa - b.sa);
      // merge overlapping tram+road crossings that cover the same stretch into chains
      for (let i = 0; i < e.xings.length; i++) {
        let end = i;
        while (end + 1 < e.xings.length && e.xings[end + 1].sa - e.xings[end].sb < 7) end++;
        for (let q = i; q <= end; q++) e.xings[q].chainEnd = end;
        i = end;
      }
    }
  }

  // ───────────────────────── attributes ─────────────────────────

  private buildAttributes(buildings: readonly BuildingData[], areas: readonly AreaData[], stations: readonly StationData[]): void {
    const tracks = this.tracks;
    const T0 = typeof performance === 'undefined' ? 0 : performance.now();
    const nightKinds = /bar|pub|nightclub|cafe|fast_food|restaurant/;
    const shopKinds = /shop=|amenity=(restaurant|cafe|fast_food|pharmacy|bank|post_office|bar|pub)/;
    const bGrid = new StaticGrid(30);
    const shops: { x: number; z: number; night: boolean }[] = [];
    for (const b of buildings) {
      if (b.groundUse === undefined) continue;
      let cx = 0;
      let cz = 0;
      for (const p of b.footprint) {
        cx += p[0];
        cz += p[1];
      }
      cx /= b.footprint.length;
      cz /= b.footprint.length;
      if (!shopKinds.test(b.groundUse)) continue;
      bGrid.insert(shops.length, cx, cz);
      shops.push({ x: cx, z: cz, night: /bar|pub|nightclub/.test(b.groundUse) || (nightKinds.test(b.groundUse) && false) });
    }
    const parks = areas.filter((a) => a.kind === 'park' || a.kind === 'garden' || a.kind === 'grass').filter((a) => ringArea(a.polygon) > 600);
    const parkBounds = parks.map((a) => ringBounds(a.polygon));
    const hubs: { x: number; z: number; imp: number }[] = [];
    for (const st of stations) {
      let cx = 0;
      let cz = 0;
      let n = 0;
      for (const p of st.platforms) for (const q of p.polygon) {
        cx += q[0];
        cz += q[1];
        n++;
      }
      if (n > 0) hubs.push({ x: cx / n, z: cz / n, imp: st.importance ?? (/gare|guillemins|lambert/i.test(st.name) ? 3 : 1.5) });
    }
    for (const n of this.nodes) {
      let sc = 0;
      let nc = 0;
      bGrid.query(n.x, n.z, 70, (id) => {
        const s = shops[id];
        const d = hyp(s.x - n.x, s.z - n.z);
        if (d < 60) {
          sc += 1 - d / 60;
          if (s.night) nc += 1 - d / 60;
        }
      });
      for (const h of hubs) {
        const d = hyp(h.x - n.x, h.z - n.z);
        if (d < 160) n.hub = Math.max(n.hub, (1 - d / 160) * Math.min(1, h.imp / 2));
      }
      n.w = 0.35 + Math.min(2.2, sc * 0.18) + n.hub * 1.2;
      n.night = Math.min(1, nc / 2);
      for (let pi = 0; pi < parks.length; pi++) {
        const a = parks[pi];
        const [x0, z0, x1, z1] = parkBounds[pi];
        if (n.x < x0 || n.x > x1 || n.z < z0 || n.z > z1) continue;
        if (pointInPolygon(n.x, n.z, a.polygon, a.holes)) {
          n.park = true;
          break;
        }
      }
      if (sc > 1.2) this.shopNodes.push(n.id);
      if (n.park) this.parkNodes.push(n.id);
      if (n.hub > 0.35) this.hubNodes.push(n.id);
      if (n.night > 0.25) this.nightNodes.push(n.id);
    }
    this.stats.timings.attrNodes = Math.round((typeof performance === 'undefined' ? 0 : performance.now()) - T0);
    // platforms
    const idx = new Map<string, number>();
    for (const st of stations) {
      for (const p of st.platforms) {
        const ti = tracks.tracks.findIndex((t) => t.id === p.trackId);
        if (ti < 0) continue;
        const tg = tracks.tracks[ti];
        let sMin = Infinity;
        let sMax = -Infinity;
        let latMin = Infinity;
        let latMax = -Infinity;
        let cx = 0;
        let cz = 0;
        for (const q of p.polygon) {
          const h = tracks.nearest(q[0], q[1], 30);
          if (h === null || h.track !== ti) continue;
          sMin = Math.min(sMin, h.s);
          sMax = Math.max(sMax, h.s);
          const lat = Math.abs(h.lateral);
          latMin = Math.min(latMin, lat);
          latMax = Math.max(latMax, lat);
          cx += q[0];
          cz += q[1];
        }
        if (!(sMax > sMin)) continue;
        const n = p.polygon.length;
        const ps = (idx.get(p.trackId) ?? 0) + 1;
        idx.set(p.trackId, ps);
        void tg;
        this.platforms.push({
          stationId: st.id, name: st.name, trackIdx: ti, trackId: p.trackId, stopS: p.stopS, side: p.side, polygon: p.polygon as [number, number][],
          sMin, sMax, latMin, latMax, cx: cx / n, cz: cz / n, importance: st.importance ?? 1, stopIndex: -1, accessNode: -1,
        });
      }
    }
    // access node of each platform: nearest graph node on the platform's side of the rails
    for (const pl of this.platforms) {
      let best = -1;
      let bd = 60;
      this.nodeGrid.query(pl.cx, pl.cz, 60, (id) => {
        const nn = this.nodes[id];
        const d = hyp(nn.x - pl.cx, nn.z - pl.cz);
        if (nn.edges.length === 0 || d >= bd || tracks.distance(nn.x, nn.z, WALK_TRACK_CLEARANCE) < WALK_TRACK_CLEARANCE) return;
        let cross = false;
        tracks.crossings(pl.cx, pl.cz, nn.x, nn.z, () => {
          cross = true;
        });
        if (!cross) {
          bd = d;
          best = id;
        }
      });
      pl.accessNode = best;
    }
  }

  // ───────────────────────── queries ─────────────────────────

  nearestNode(x: number, z: number, r: number): number {
    let best = -1;
    let bd = r;
    this.nodeGrid.query(x, z, r, (id) => {
      const n = this.nodes[id];
      const d = hyp(n.x - x, n.z - z);
      if (d < bd && n.edges.length > 0) {
        bd = d;
        best = id;
      }
    });
    return best;
  }
}

export { G };
