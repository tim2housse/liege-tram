/**
 * Lane graph built from the drivable `RoadData` of the world.
 *
 *  - OSM ways are merged into nodes wherever vertices coincide (0.7 m, same level); endpoints that touch another way's
 *    interior (T junctions with no shared vertex) are snapped by inserting a vertex.
 *  - Ways are split at junction nodes into directed edges (one per direction, one only for one-way roads), right-hand
 *    traffic, each edge with `n` lanes whose centrelines are offset from the smoothed road centreline.
 *  - Junction connectors (Bezier curves between lanes) and the priority relation between movements are built lazily, the
 *    first time a vehicle needs them.
 *  - Every place where a lane crosses a tram track at grade becomes a `TramZone`; pedestrian zebras register `PedZone`s;
 *    TEC bus stops are attached to the right-most lane.
 */
import type { CrossingData, FurnitureData, RoadData, WorldData } from '../../world/schema.ts';
import { StaticGrid } from '../life/grid.ts';
import { Poly, hyp, offsetRight, segIntersect, smoothPolyline, wrapAngle, distToSeg } from '../life/geom.ts';
import { GAUGE_HALF_WIDTH } from '../life/trackIndex.ts';
import type { TrackIndex } from '../life/trackIndex.ts';
import { Rng } from '../life/rng.ts';
import { EntryType, Light, TrafficClass, Turn } from './types.ts';
import type { BusStop, DirEdge, Lane, LaneEntry, Movement, Node, NodeSignal, PedZone, TramZone } from './types.ts';

export const CAR_KINDS = new Set([
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link', 'secondary', 'secondary_link',
  'tertiary', 'tertiary_link', 'residential', 'unclassified', 'living_street', 'service',
]);
const RANK: Record<string, number> = {
  motorway: 9, trunk: 8, primary: 7, motorway_link: 6, secondary: 6, trunk_link: 6, primary_link: 6, tertiary: 5, secondary_link: 5,
  tertiary_link: 4, unclassified: 4, residential: 3, living_street: 2, service: 1, cycleway: 1,
};
const DEFAULT_KMH: Record<string, number> = {
  motorway: 80, trunk: 70, primary: 50, secondary: 50, tertiary: 50, motorway_link: 50, trunk_link: 50, primary_link: 40, secondary_link: 40,
  tertiary_link: 40, unclassified: 30, residential: 30, living_street: 15, service: 20, cycleway: 20,
};

const ARTERIAL_NAME = /^(boulevard|avenue|quai|pont)\b/i;
const PLACE_FERRER_TRACK_STUB = 'w8294232';

/** Function of a road for traffic purposes. OSM tags undersell the city-centre boulevards (residential/tertiary, 1-3 lanes, 50 km/h). */
export function classifyEdge(road: RoadData, rank: number, kmh: number, nLanes: number, isBike: boolean): number {
  if (isBike) return TrafficClass.Cycleway;
  if (rank >= 7) return TrafficClass.Primary;
  if (rank >= 5) return TrafficClass.Arterial;
  const named = ARTERIAL_NAME.test(road.name ?? '');
  if (rank === 4) return kmh >= 50 || named ? TrafficClass.Arterial : TrafficClass.Collector;
  if (rank === 3) return named && kmh >= 40 ? TrafficClass.Arterial : kmh >= 50 || nLanes >= 2 ? TrafficClass.Collector : TrafficClass.Local;
  return TrafficClass.Service;
}

class Signal implements NodeSignal {
  readonly cycle: number;
  readonly greenB: number;
  readonly offset: number;
  readonly greenA: number;
  readonly amber: number;
  readonly allRed: number;
  constructor(offset: number, greenA: number, gB: number, amber: number, allRed: number) {
    this.offset = offset;
    this.greenA = greenA;
    this.amber = amber;
    this.allRed = allRed;
    this.greenB = gB;
    this.cycle = greenA + gB + 2 * amber + 2 * allRed;
  }
  private phase(group: number, t: number): number {
    let tt = (t + this.offset) % this.cycle;
    if (tt < 0) tt += this.cycle;
    return group === 0 ? tt : (tt - (this.greenA + this.amber + this.allRed) + this.cycle) % this.cycle;
  }
  light(group: number, t: number): Light {
    const p = this.phase(group, t);
    const g = group === 0 ? this.greenA : this.greenB;
    if (p < g) return Light.Green;
    if (p < g + this.amber) return Light.Amber;
    return Light.Red;
  }
  untilChange(group: number, t: number): number {
    const p = this.phase(group, t);
    const g = group === 0 ? this.greenA : this.greenB;
    if (p < g) return g - p;
    if (p < g + this.amber) return g + this.amber - p;
    return this.cycle - p;
  }
}

interface RV {
  x: number;
  z: number;
  y: number;
  node: number;
}

export interface NetworkStats {
  roads: number;
  nodes: number;
  edges: number;
  lanes: number;
  lengthKm: number;
  tramZones: number;
  signalised: number;
  busStops: number;
  snapped: number;
  /** road edges dropped because they lie on the tram rails */
  onRails: number;
}

export class RoadNetwork {
  readonly nodes: Node[] = [];
  readonly edges: DirEdge[] = [];
  readonly lanes: Lane[] = [];
  readonly zones: TramZone[] = [];
  readonly pedZones: PedZone[] = [];
  readonly busStops: BusStop[] = [];
  readonly stats: NetworkStats = { roads: 0, nodes: 0, edges: 0, lanes: 0, lengthKm: 0, tramZones: 0, signalised: 0, busStops: 0, snapped: 0, onRails: 0 };
  /** road lanes by 15 m chunk midpoints (cell 30 m) */
  readonly laneGrid = new StaticGrid(30);
  readonly nodeGrid = new StaticGrid(20);
  /** zone world points */
  readonly zoneGrid = new StaticGrid(30);
  private readonly connMap = new Map<number, Lane>();
  private nextLaneId = 0;

  readonly world: WorldData;
  readonly tracks: TrackIndex;
  private readonly laneById = new Map<number, Lane>();

  constructor(world: WorldData, tracks: TrackIndex, seed = 1) {
    this.world = world;
    this.tracks = tracks;
    this.build(seed);
  }

  // ───────────────────────── build ─────────────────────────

  private build(seed: number): void {
    const world = this.world;
    const rng = new Rng(seed ^ 0x51ed);
    const roads: RoadData[] = [];
    for (const r of world.roads) if ((CAR_KINDS.has(r.kind) || r.kind === 'cycleway') && r.points.length >= 2) roads.push(r);
    this.stats.roads = roads.length;

    // (a) nodes
    const nodePos: { x: number; z: number; y: number; roads: Set<number> }[] = [];
    const tmpGrid = new StaticGrid(2);
    const nodeAt = (x: number, z: number, y: number): number => {
      let found = -1;
      tmpGrid.query(x, z, 0.8, (id) => {
        if (found >= 0) return;
        const n = nodePos[id];
        if (hyp(n.x - x, n.z - z) < 0.7 && Math.abs(n.y - y) < 3) found = id;
      });
      if (found >= 0) return found;
      nodePos.push({ x, z, y, roads: new Set() });
      tmpGrid.insert(nodePos.length - 1, x, z);
      return nodePos.length - 1;
    };
    const V: RV[][] = roads.map((r, ri) => {
      const out: RV[] = [];
      for (const p of r.points) {
        const last = out[out.length - 1];
        if (last !== undefined && hyp(last.x - p[0], last.z - p[2]) < 0.05) continue;
        const node = nodeAt(p[0], p[2], p[1]);
        if (last !== undefined && last.node === node) continue;
        out.push({ x: p[0], z: p[2], y: p[1], node });
        nodePos[node].roads.add(ri);
      }
      return out;
    });

    // (c) snap loose endpoints onto the interior of other ways
    const segRoad: number[] = [];
    const segIdx: number[] = [];
    const segGrid = new StaticGrid(12);
    for (let ri = 0; ri < V.length; ri++) {
      for (let i = 0; i < V[ri].length - 1; i++) {
        const id = segRoad.length;
        segRoad.push(ri);
        segIdx.push(i);
        segGrid.insertBox(id, V[ri][i].x, V[ri][i].z, V[ri][i + 1].x, V[ri][i + 1].z);
      }
    }
    const inserts = new Map<number, { i: number; t: number; v: RV }[]>();
    for (let ri = 0; ri < V.length; ri++) {
      if (V[ri].length < 2) continue;
      for (const vi of [0, V[ri].length - 1]) {
        const v = V[ri][vi];
        if (nodePos[v.node].roads.size > 1) continue;
        let best = 1.3;
        let pick: { rb: number; i: number; t: number } | null = null;
        segGrid.query(v.x, v.z, 1.5, (id) => {
          const rb = segRoad[id];
          if (rb === ri) return;
          const i = segIdx[id];
          const a = V[rb][i];
          const b = V[rb][i + 1];
          if (Math.abs(a.y - v.y) > 3 && Math.abs(b.y - v.y) > 3) return;
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const l2 = dx * dx + dz * dz;
          if (l2 < 1e-6) return;
          const t = ((v.x - a.x) * dx + (v.z - a.z) * dz) / l2;
          if (t < 0.03 || t > 0.97) return;
          const d = hyp(a.x + dx * t - v.x, a.z + dz * t - v.z);
          if (d < best) {
            best = d;
            pick = { rb, i, t };
          }
        });
        if (pick !== null) {
          const p = pick as { rb: number; i: number; t: number };
          let l = inserts.get(p.rb);
          if (l === undefined) inserts.set(p.rb, (l = []));
          l.push({ i: p.i, t: p.t, v: { x: v.x, z: v.z, y: v.y, node: v.node } });
          nodePos[v.node].roads.add(p.rb);
          this.stats.snapped++;
        }
      }
    }
    for (const [rb, list] of inserts) {
      list.sort((p, q) => (q.i - p.i) || (q.t - p.t));
      for (const it of list) V[rb].splice(it.i + 1, 0, it.v);
    }

    // (d) nodes and edges
    const nodes = this.nodes;
    const nodeIdMap = new Map<number, Node>();
    const getNode = (raw: number): Node => {
      let n = nodeIdMap.get(raw);
      if (n === undefined) {
        const p = nodePos[raw];
        n = { id: nodes.length, x: p.x, z: p.z, y: p.y, in: [], out: [], signal: null, moves: null, moveMap: null, roads: p.roads.size };
        nodes.push(n);
        nodeIdMap.set(raw, n);
        this.nodeGrid.insert(n.id, p.x, p.z);
      }
      return n;
    };

    const rawOf = new Map<DirEdge, RV[]>();
    for (let ri = 0; ri < roads.length; ri++) {
      const road = roads[ri];
      const vs = V[ri];
      if (vs.length < 2) continue;
      const splits: number[] = [0];
      for (let i = 1; i < vs.length - 1; i++) if (nodePos[vs[i].node].roads.size > 1) splits.push(i);
      splits.push(vs.length - 1);
      for (let k = 0; k < splits.length - 1; k++) {
        const seg = vs.slice(splits[k], splits[k + 1] + 1);
        this.addEdges(road, seg, getNode(seg[0].node), getNode(seg[seg.length - 1].node), rawOf, rng);
      }
    }
    this.finalizeEdges();
    this.stats.nodes = nodes.length;
    this.stats.edges = this.edges.length;
    this.stats.lanes = this.lanes.length;

    // (g) tram zones
    this.buildTramZones(rawOf);
    // (h) bus stops and signals
    this.attachBusStops(world.furniture);
    this.attachSignals(world.furniture);
  }

  private addEdges(road: RoadData, seg: RV[], from: Node, to: Node, rawOf: Map<DirEdge, RV[]>, rng: Rng): void {
    let len = 0;
    for (let i = 1; i < seg.length; i++) len += hyp(seg[i].x - seg[i - 1].x, seg[i].z - seg[i - 1].z);
    if (len < 0.6) return;
    if (from === to && len < 8) return;
    // A "road" that lies on the rails (shared tram/bus track bed mapped as a highway): vehicles must not drive there.
    if (CAR_KINDS.has(road.kind)) {
      let on = 0;
      let tot = 0;
      for (let i = 0; i < seg.length - 1; i++) {
        const n = Math.max(1, Math.ceil(hyp(seg[i + 1].x - seg[i].x, seg[i + 1].z - seg[i].z) / 4));
        for (let k = 0; k <= n; k++) {
          const t = k / n;
          const x = seg[i].x + (seg[i + 1].x - seg[i].x) * t;
          const z = seg[i].z + (seg[i + 1].z - seg[i].z) * t;
          const h = this.tracks.nearest(x, z, 2.3);
          tot++;
          if (h !== null) {
            const ty = this.tracks.tracks[h.track].path.sample(h.s).pos[1];
            if (Math.abs(ty - (seg[i].y + (seg[i + 1].y - seg[i].y) * t)) < 3.2) on++;
          }
        }
      }
      if (on / Math.max(1, tot) > 0.5 && on * 4 > 25) {
        this.stats.onRails++;
        return;
      }
    }
    // This short spur on Rue de l'Île Coune ends on the rails and places queued cars in the tram's clearance.
    if (road.id === PLACE_FERRER_TRACK_STUB && len <= 5) {
      this.stats.onRails++;
      return;
    }
    const isBike = road.kind === 'cycleway';
    const rank = RANK[road.kind] ?? 3;
    const kmh = road.maxSpeedKmh ?? DEFAULT_KMH[road.kind] ?? 30;
    const speed = Math.max(2.5, kmh / 3.6);
    const oneway = road.oneway || (isBike && road.width < 2.4);
    const width = Math.max(road.width, 2.2);
    const lanesTag = Math.max(1, road.lanes);
    let nLanes = oneway ? Math.min(3, lanesTag) : Math.max(1, Math.min(3, Math.floor(lanesTag / 2)));
    // The pipeline guesses lane counts from widths, so a 6.5 m one-way residential street is really one lane plus a parking strip.
    let parkW = 0;
    if (!isBike && oneway && rank <= 4 && lanesTag >= 2 && width >= 5.5) {
      nLanes = Math.max(1, lanesTag - 1);
      parkW = Math.max(2.2, width - nLanes * 3.0);
    }
    const laneW = isBike
      ? Math.min(1.8, Math.max(1.0, width / (oneway ? 1 : 2)))
      : Math.min(3.3, Math.max(2.5, (width - parkW) / (oneway ? nLanes : 2 * nLanes)));
    let parkOff = 0;
    if (parkW > 0) parkOff = width / 2 - 1.1;
    else if (!isBike && rank <= 5) {
      const spare = oneway ? (width - nLanes * laneW) / 2 : width / 2 - nLanes * laneW;
      if (spare >= 1.7) parkOff = (oneway ? (nLanes * laneW) / 2 : nLanes * laneW) + 1.0;
    }
    const pts = seg.map((p) => [p.x, p.z]);
    const [sx, sz] = smoothPolyline(pts, 3);
    const weight = isBike ? 1 : road.kind === 'service' ? 0.25 : rank >= 6 ? 1.6 : rank >= 5 ? 1.3 : 1;
    const cls = classifyEdge(road, rank, kmh, nLanes, isBike);
    const make = (a: Node, b: Node, xs: number[], zs: number[], raw: RV[]): DirEdge => {
      const L = new Poly(xs, zs).length;
      const e: DirEdge = {
        id: this.edges.length, road, rank, from: a, to: b, lanes: [], length: L, width, oneway, car: !isBike, rev: null, speed, weight,
        ex: 0, ez: -1, sx: 0, sz: -1, group: 0, narrow: !isBike && width < 4.8, parkOff, lane0Off: 0, cls,
      };
      this.edges.push(e);
      a.out.push(e);
      b.in.push(e);
      rawOf.set(e, raw);
      this.pending.push({ e, xs, zs, nLanes, laneW, parkW, speed, isBike });
      return e;
    };
    const fwd = make(from, to, sx, sz, seg);
    if (!oneway) {
      const rx = sx.slice().reverse();
      const rz = sz.slice().reverse();
      const back = make(to, from, rx, rz, seg.slice().reverse());
      fwd.rev = back;
      back.rev = fwd;
    }
    void rng;
  }

  private readonly pending: { e: DirEdge; xs: number[]; zs: number[]; nLanes: number; laneW: number; parkW: number; speed: number; isBike: boolean }[] = [];

  /** Trims every edge at junction mouths (stop lines stand clear of the crossing roadway) and creates the lanes. */
  private finalizeEdges(): void {
    const setback = new Map<Node, number>();
    for (const n of this.nodes) {
      const nb = new Set<number>();
      let wmax = 0;
      for (const e of n.in) {
        nb.add(e.from.id);
        wmax = Math.max(wmax, e.width);
      }
      for (const e of n.out) {
        nb.add(e.to.id);
        wmax = Math.max(wmax, e.width);
      }
      setback.set(n, nb.size >= 3 ? Math.min(8, Math.max(2.5, 0.5 * wmax + 1.2)) : 0);
    }
    for (const pe of this.pending) {
      const e = pe.e;
      let { xs, zs } = pe;
      const L = new Poly(xs, zs).length;
      let t0 = setback.get(e.from) ?? 0;
      let t1 = setback.get(e.to) ?? 0;
      const room = Math.max(0, L - 3);
      if (t0 + t1 > room) {
        const k = room / (t0 + t1);
        t0 *= k;
        t1 *= k;
      }
      if (t0 > 0 || t1 > 0) [xs, zs] = trimPolyline(xs, zs, t0, t1);
      const n = xs.length;
      e.length = new Poly(xs, zs).length;
      const sl = hyp(xs[1] - xs[0], zs[1] - zs[0]) || 1;
      const el = hyp(xs[n - 1] - xs[n - 2], zs[n - 1] - zs[n - 2]) || 1;
      e.sx = (xs[1] - xs[0]) / sl;
      e.sz = (zs[1] - zs[0]) / sl;
      e.ex = (xs[n - 1] - xs[n - 2]) / el;
      e.ez = (zs[n - 1] - zs[n - 2]) / el;
      const { nLanes, laneW, parkW } = pe;
      for (let r = 0; r < nLanes; r++) {
        let off: number;
        if (e.oneway) off = ((nLanes - 1) / 2 - r) * laneW - parkW / 2;
        else off = (nLanes - 0.5 - r) * laneW;
        if (!e.oneway && e.width < 2 * laneW) off = Math.max(1.1, e.width / 4);
        const [lx, lz] = offsetRight(xs, zs, off);
        if (r === 0) e.lane0Off = off;
        e.lanes.push(this.makeLane(e, r, new Poly(lx, lz), pe.speed, !pe.isBike));
      }
      this.stats.lengthKm += e.length / 1000;
    }
    this.pending.length = 0;
  }

  private makeLane(edge: DirEdge | null, idx: number, poly: Poly, speed: number, car: boolean): Lane {
    const n = poly.n;
    const vcap = new Float32Array(n);
    const cap = Math.max(3, speed);
    for (let i = 0; i < n; i++) {
      let v = cap;
      if (i > 0 && i < n - 1) {
        const ax = poly.xs[i] - poly.xs[i - 1];
        const az = poly.zs[i] - poly.zs[i - 1];
        const bx = poly.xs[i + 1] - poly.xs[i];
        const bz = poly.zs[i + 1] - poly.zs[i];
        const la = hyp(ax, az);
        const lb = hyp(bx, bz);
        if (la > 0.05 && lb > 0.05) {
          const ang = Math.abs(Math.atan2(ax * bz - az * bx, ax * bx + az * bz));
          const kappa = ang / ((la + lb) / 2);
          if (kappa > 1e-4) v = Math.min(cap, Math.max(2.8, Math.sqrt(2.0 / kappa)));
        }
      }
      vcap[i] = v;
    }
    // look-ahead braking envelope (b = 1.8 m/s2)
    for (let i = n - 2; i >= 0; i--) {
      const d = poly.cum[i + 1] - poly.cum[i];
      const lim = Math.sqrt(vcap[i + 1] * vcap[i + 1] + 2 * 1.8 * d);
      if (lim < vcap[i]) vcap[i] = lim;
    }
    const mid = new (class { x = 0; z = 0; tx = 0; tz = 0 })();
    poly.at(poly.length / 2, mid);
    const lane: Lane = {
      id: this.nextLaneId++, road: edge !== null, edge, idx, poly, length: poly.length, speed, vtarget: vcap, entries: [], vehs: [], car,
      move: null, fromLane: null, toLane: null, turn: Turn.Straight, mx: mid.x, mz: mid.z, vmin: speed, merge: [], touched: -1,
    };
    if (edge !== null) {
      this.lanes.push(lane);
      this.laneById.set(lane.id, lane);
      const chunks = Math.max(1, Math.ceil(lane.length / 15));
      const p = { x: 0, z: 0, tx: 0, tz: 0 };
      for (let c = 0; c < chunks; c++) {
        poly.at(((c + 0.5) * lane.length) / chunks, p);
        this.laneGrid.insert(lane.id, p.x, p.z);
      }
    }
    return lane;
  }

  /** Resolves any lane id of the graph (road lanes and connectors built so far). */
  laneOf(id: number): Lane | undefined {
    return this.laneById.get(id);
  }

  // ───────────────────────── tram zones ─────────────────────────

  private buildTramZones(rawOf: Map<DirEdge, RV[]>): void {
    const tracks = this.tracks;
    if (tracks.tracks.length === 0) return;
    const crossings = this.world.crossings.filter((c) => c.kind !== 'pedestrian');
    const hits: { s: number; track: number; ts: number; x: number; z: number; cosA: number }[] = [];
    for (const lane of this.lanes) {
      const p = lane.poly;
      hits.length = 0;
      let raw: RV[] | undefined;
      for (let i = 0; i < p.n - 1; i++) {
        const mx = (p.xs[i] + p.xs[i + 1]) / 2;
        const mz = (p.zs[i] + p.zs[i + 1]) / 2;
        if (tracks.nearest(mx, mz, 16) === null) continue;
        raw ??= rawOf.get(lane.edge!);
        tracks.crossings(p.xs[i], p.zs[i], p.xs[i + 1], p.zs[i + 1], (ti, ts, x, z, t, cosA) => {
          // same level? compare with the nearest raw road vertex
          let ry = 0;
          let bd = Infinity;
          for (const v of raw!) {
            const d = hyp(v.x - x, v.z - z);
            if (d < bd) {
              bd = d;
              ry = v.y;
            }
          }
          const ty = tracks.tracks[ti].path.sample(ts).pos[1];
          if (Math.abs(ty - ry) > 3.2) return;
          hits.push({ s: p.cum[i] + t * (p.cum[i + 1] - p.cum[i]), track: ti, ts, x, z, cosA });
        });
      }
      if (hits.length === 0) continue;
      hits.sort((a, b) => a.s - b.s);
      let k = 0;
      while (k < hits.length) {
        let j = k;
        while (j + 1 < hits.length && hits[j + 1].s - hits[j].s < 25) j++;
        const zone: TramZone = {
          lane, a: 0, b: 0, x: hits[k].x, z: hits[k].z, tracks: [], crossingIds: [], signalised: false, tick: -1, eta: Infinity, occupied: false, light: -1,
          id: this.zones.length,
        };
        let a = Infinity;
        let b = -Infinity;
        for (let q = k; q <= j; q++) {
          const h = hits[q];
          const sin = Math.sqrt(Math.max(0.1, 1 - h.cosA * h.cosA));
          const m = Math.min(10, (GAUGE_HALF_WIDTH + 0.6) / Math.max(0.35, sin));
          a = Math.min(a, h.s - m);
          b = Math.max(b, h.s + m);
          if (!zone.tracks.some((t) => t.track === h.track && Math.abs(t.s - h.ts) < 15)) zone.tracks.push({ track: h.track, trackId: tracks.tracks[h.track].id, s: h.ts });
        }
        zone.a = Math.max(0.3, a);
        zone.b = Math.min(lane.length - 0.3, b);
        if (zone.b - zone.a < 1) {
          k = j + 1;
          continue;
        }
        // registered crossings
        for (const t of zone.tracks) {
          let match: CrossingData | undefined;
          for (const c of crossings) {
            if (c.trackId !== t.trackId) continue;
            if (c.roadId !== undefined && c.roadId === lane.edge!.road.id && Math.abs(c.s - t.s) < 25) {
              match = c;
              break;
            }
          }
          if (match === undefined) {
            let bd = 9;
            for (const c of crossings) {
              if (c.trackId !== t.trackId || c.kind === 'cycle' !== (lane.edge!.car === false)) continue;
              const d = Math.abs(c.s - t.s);
              if (d < bd) {
                bd = d;
                match = c;
              }
            }
          }
          if (match !== undefined && !zone.crossingIds.includes(match.id)) {
            zone.crossingIds.push(match.id);
            if (match.signalised) zone.signalised = true;
          }
        }
        lane.entries.push({ type: EntryType.Tram, a: zone.a, b: zone.b, tram: zone, ped: null, bus: null });
        this.zones.push(zone);
        this.zoneGrid.insert(zone.id, zone.x, zone.z);
        k = j + 1;
      }
      lane.entries.sort((p1, p2) => p1.a - p2.a);
    }
    this.stats.tramZones = this.zones.length;
  }

  // ───────────────────────── pedestrian zones ─────────────────────────

  /** Registers a zebra / kerb-to-kerb crossing at (x, z): lanes passing within `reach` metres get a stop entry. */
  addPedZone(x: number, z: number, reach = 7): PedZone {
    const zone: PedZone = { id: this.pedZones.length, x, z, occ: 0, waiting: 0 };
    this.pedZones.push(zone);
    const seen = new Set<number>();
    this.laneGrid.query(x, z, reach + 12, (id) => {
      if (seen.has(id)) return;
      seen.add(id);
      const lane = this.laneById.get(id);
      if (lane === undefined || !lane.car) return;
      const s = lane.poly.project(x, z);
      const d = Math.sqrt(Poly.lastD2);
      if (d > reach) return;
      if (lane.length < 6) return;
      const a = Math.max(0.2, s - 1.6);
      const b = Math.min(lane.length - 0.2, s + 1.6);
      if (b - a < 1) return;
      lane.entries.push({ type: EntryType.Ped, a, b, tram: null, ped: zone, bus: null });
      lane.entries.sort((p1, p2) => p1.a - p2.a);
    });
    return zone;
  }

  // ───────────────────────── bus stops & signals ─────────────────────────

  private attachBusStops(furniture: readonly FurnitureData[]): void {
    for (const f of furniture) {
      if (f.kind !== 'busStop') continue;
      const x = f.pos[0];
      const z = f.pos[2];
      let best: Lane | null = null;
      let bestS = 0;
      let bd = 10;
      const seen = new Set<number>();
      this.laneGrid.query(x, z, 12, (id) => {
        if (seen.has(id)) return;
        seen.add(id);
        const lane = this.laneById.get(id);
        if (lane === undefined || !lane.car || lane.idx !== 0 || lane.edge!.rank < 3 || lane.edge!.rank > 7) return;
        const s = lane.poly.project(x, z);
        const d = Math.sqrt(Poly.lastD2);
        if (d < bd && s > 12 && s < lane.length - 14) {
          bd = d;
          best = lane;
          bestS = s;
        }
      });
      if (best === null) continue;
      const lane = best as Lane;
      if (lane.entries.some((e) => (e.type === EntryType.Tram || e.type === EntryType.Bus) && Math.abs(e.a - bestS) < 18)) continue;
      const stop: BusStop = { id: this.busStops.length, name: f.name ?? 'Arrêt', x, z, lane, s: bestS, waiting: 0 };
      this.busStops.push(stop);
      lane.entries.push({ type: EntryType.Bus, a: bestS, b: bestS, tram: null, ped: null, bus: stop });
      lane.entries.sort((p1, p2) => p1.a - p2.a);
    }
    this.stats.busStops = this.busStops.length;
  }

  private attachSignals(furniture: readonly FurnitureData[]): void {
    const rng = new Rng(0x7a51);
    const sigNodes = new Set<Node>();
    for (const f of furniture) {
      if (f.kind !== 'trafficSignal') continue;
      const x = f.pos[0];
      const z = f.pos[2];
      // belongs to a tram crossing?
      let tramSig = false;
      this.zoneGrid.query(x, z, 22, (id) => {
        const zz = this.zones[id];
        if (zz.signalised && hyp(zz.x - x, zz.z - z) < 20) tramSig = true;
      });
      if (tramSig) continue;
      let best: Node | null = null;
      let bd = 28;
      this.nodeGrid.query(x, z, 30, (id) => {
        const n = this.nodes[id];
        const deg = new Set([...n.in.map((e) => e.from.id), ...n.out.map((e) => e.to.id)]).size;
        if (deg < 3) return;
        const d = hyp(n.x - x, n.z - z);
        if (d < bd) {
          bd = d;
          best = n;
        }
      });
      if (best !== null) sigNodes.add(best);
    }
    for (const n of sigNodes) {
      if (n.in.length < 2) continue;
      // group approaches by axis relative to the highest-ranking approach
      let main = n.in[0];
      for (const e of n.in) if (e.rank > main.rank || (e.rank === main.rank && e.lanes.length > main.lanes.length)) main = e;
      const ax = main.ex;
      const az = main.ez;
      for (const e of n.in) e.group = Math.abs(e.ex * ax + e.ez * az) > 0.7 ? 0 : 1;
      const gA = 22 + Math.round(rng.range(0, 14));
      const gB = 14 + Math.round(rng.range(0, 12));
      n.signal = new Signal(rng.range(0, 90), gA, gB, 3, 2);
    }
    this.stats.signalised = sigNodes.size;
  }

  // ───────────────────────── junction movements and connectors ─────────────────────────

  /** All movements (in-edge -> out-edge) at a node, with the priority relation between them. Built on first use. */
  movesOf(node: Node): Movement[] {
    if (node.moves !== null) return node.moves;
    const moves: Movement[] = [];
    const map = new Map<number, Movement>();
    node.moves = moves;
    node.moveMap = map;
    for (const e of node.in) {
      let any = false;
      for (const o of node.out) {
        if (o === e.rev) continue;
        any = true;
        this.makeMove(node, e, o, moves, map);
      }
      if (!any && e.rev !== null) this.makeMove(node, e, e.rev, moves, map);
    }
    // priority relation
    for (const m of moves) {
      for (const m2 of moves) {
        if (m === m2 || !this.conflict(m, m2)) continue;
        m.conflicts.push(m2);
        if (this.hasPriority(m2, m)) m.yieldTo.push(m2);
      }
    }
    return moves;
  }

  moveFor(node: Node, from: DirEdge, to: DirEdge): Movement {
    const ms = this.movesOf(node);
    void ms;
    const key = from.id * 65536 + to.id;
    let m = node.moveMap!.get(key);
    if (m === undefined) {
      m = this.makeMove(node, from, to, node.moves!, node.moveMap!);
    }
    return m;
  }

  private makeMove(node: Node, from: DirEdge, to: DirEdge, moves: Movement[], map: Map<number, Movement>): Movement {
    const a = from.lanes[0].poly;
    const b = to.lanes[0].poly;
    const poly = bezier(a.xs[a.n - 1], a.zs[a.n - 1], from.ex, from.ez, b.xs[0], b.zs[0], to.sx, to.sz);
    const ang = Math.atan2(from.ex * to.sz - from.ez * to.sx, from.ex * to.sx + from.ez * to.sz);
    const turn: Turn = Math.abs(ang) > 2.6 ? Turn.UTurn : ang > 0.45 ? Turn.Right : ang < -0.45 ? Turn.Left : Turn.Straight;
    const m: Movement = { from, to, turn, node, poly, yieldTo: [], conflicts: [], lanes: [], car: from.car && to.car, key: from.id * 65536 + to.id };
    moves.push(m);
    map.set(m.key, m);
    return m;
  }

  private conflict(a: Movement, b: Movement): boolean {
    if (a.from === b.from) return false;
    if (a.to === b.to) return true; // merge
    const p = a.poly;
    const q = b.poly;
    for (let i = 0; i < p.n - 1; i++) {
      for (let j = 0; j < q.n - 1; j++) {
        if (segIntersect(p.xs[i], p.zs[i], p.xs[i + 1], p.zs[i + 1], q.xs[j], q.zs[j], q.xs[j + 1], q.zs[j + 1]) >= 0) return true;
      }
    }
    return false;
  }

  /** Does movement `b` have priority over `a` (non-signalised rules, Belgian "priorité de droite" between equal roads)? */
  private hasPriority(b: Movement, a: Movement): boolean {
    if (b.from.rank !== a.from.rank) return b.from.rank > a.from.rank;
    const high = a.from.rank >= 5;
    const ar = [-a.from.ez, a.from.ex]; // right of a's approach
    const dot = -(b.from.ex * ar[0] + b.from.ez * ar[1]);
    if (!high && dot > 0.35) return true; // b comes from my right
    if (!high && dot < -0.35) return false;
    // opposing / same side: straight and right beat left turns
    const rankTurn = (t: Turn) => (t === Turn.Left ? 2 : t === Turn.UTurn ? 3 : t === Turn.Right ? 1 : 0);
    if (rankTurn(b.turn) !== rankTurn(a.turn)) return rankTurn(b.turn) < rankTurn(a.turn);
    return false;
  }

  /** The junction connector from a road lane to the first lane of its target. */
  connector(a: Lane, b: Lane): Lane {
    const key = a.id * 262144 + b.id;
    let c = this.connMap.get(key);
    if (c !== undefined) return c;
    const ea = a.edge!;
    const eb = b.edge!;
    const node = ea.to;
    const pa = a.poly;
    const pb = b.poly;
    const ta = { x: 0, z: 0, tx: 0, tz: 0 };
    pa.at(pa.length, ta, pa.n - 2);
    const tb = { x: 0, z: 0, tx: 0, tz: 0 };
    pb.at(0, tb, 0);
    const poly = bezier(pa.xs[pa.n - 1], pa.zs[pa.n - 1], ea.ex, ea.ez, pb.xs[0], pb.zs[0], eb.sx, eb.sz);
    const move = this.moveFor(node, ea, eb);
    const ang = Math.atan2(ea.ex * eb.sz - ea.ez * eb.sx, ea.ex * eb.sx + ea.ez * eb.sz);
    const chord = hyp(pb.xs[0] - pa.xs[pa.n - 1], pb.zs[0] - pa.zs[pa.n - 1]);
    const kappa = Math.abs(ang) / Math.max(chord, 2);
    let vmin = Math.min(a.speed, b.speed);
    if (Math.abs(ang) > 0.12) vmin = Math.min(vmin, Math.max(2.6, Math.sqrt(2.2 / Math.max(kappa, 1e-3))));
    if (move.turn === Turn.UTurn) vmin = 2.4;
    const vt = new Float32Array(poly.n).fill(vmin);
    const mid = { x: 0, z: 0, tx: 0, tz: 0 };
    poly.at(poly.length / 2, mid);
    c = {
      id: this.nextLaneId++, road: false, edge: null, idx: -1, poly, length: poly.length, speed: vmin, vtarget: vt, entries: [], vehs: [], car: a.car && b.car,
      move, fromLane: a, toLane: b, turn: move.turn, mx: mid.x, mz: mid.z, vmin, merge: [], touched: -1,
    };
    this.connMap.set(key, c);
    this.laneById.set(c.id, c);
    for (const o of move.lanes) {
      let clash = o.toLane === c.toLane;
      for (let i = 0; i < poly.n - 1 && !clash; i++) {
        for (let j = 0; j < o.poly.n - 1; j++) {
          if (segIntersect(poly.xs[i], poly.zs[i], poly.xs[i + 1], poly.zs[i + 1], o.poly.xs[j], o.poly.zs[j], o.poly.xs[j + 1], o.poly.zs[j + 1]) >= 0) {
            clash = true;
            break;
          }
        }
      }
      if (clash) {
        c.merge.push(o);
        o.merge.push(c);
      }
    }
    move.lanes.push(c);
    return c;
  }

  // ───────────────────────── queries ─────────────────────────

  /** Random road lane near (x,z) (cells overlapping the disc); returns null when there is none. */
  laneNear(x: number, z: number, r: number, rng: Rng, pred?: (l: Lane) => boolean): Lane | null {
    const c = this.laneGrid.cell;
    const cx = Math.floor(x / c);
    const cz = Math.floor(z / c);
    const k = Math.ceil(r / c);
    for (let tries = 0; tries < 12; tries++) {
      const ix = cx + rng.int(2 * k + 1) - k;
      const iz = cz + rng.int(2 * k + 1) - k;
      const list = this.laneGrid.cellList(ix, iz);
      if (list === undefined) continue;
      const lane = this.laneById.get(list[rng.int(list.length)]);
      if (lane === undefined) continue;
      if (pred !== undefined && !pred(lane)) continue;
      return lane;
    }
    return null;
  }

  /** Approximate lane length (m, all lanes) within r of (x,z) split by traffic class into `out` (TRAFFIC_CLASS_COUNT entries). */
  laneLengthByClass(x: number, z: number, r: number, out: Float64Array): void {
    out.fill(0);
    const r2 = r * r;
    const c = this.laneGrid.cell;
    const ix0 = Math.floor((x - r) / c);
    const ix1 = Math.floor((x + r) / c);
    const iz0 = Math.floor((z - r) / c);
    const iz1 = Math.floor((z + r) / c);
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const l = this.laneGrid.cellList(ix, iz);
        if (l === undefined) continue;
        const cx = (ix + 0.5) * c - x;
        const cz = (iz + 0.5) * c - z;
        if (cx * cx + cz * cz >= r2) continue;
        for (let i = 0; i < l.length; i++) {
          const lane = this.laneById.get(l[i]);
          if (lane !== undefined && lane.edge !== null) out[lane.edge.cls] += 15;
        }
      }
    }
  }

  /** Approximate road length (m of lane centreline, all lanes) within r of (x,z). */
  laneLengthWithin(x: number, z: number, r: number): number {
    let chunks = 0;
    const r2 = r * r;
    const seen = new Set<number>();
    void seen;
    const c = this.laneGrid.cell;
    const ix0 = Math.floor((x - r) / c);
    const ix1 = Math.floor((x + r) / c);
    const iz0 = Math.floor((z - r) / c);
    const iz1 = Math.floor((z + r) / c);
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const l = this.laneGrid.cellList(ix, iz);
        if (l === undefined) continue;
        const cx = (ix + 0.5) * c - x;
        const cz = (iz + 0.5) * c - z;
        if (cx * cx + cz * cz < r2) chunks += l.length;
      }
    }
    return chunks * 15;
  }
}

function trimPolyline(xs: number[], zs: number[], t0: number, t1: number): [number[], number[]] {
  const p = new Poly(xs, zs);
  const L = p.length;
  const a = Math.max(0, t0);
  const b = Math.max(a + 0.5, L - t1);
  const ox: number[] = [];
  const oz: number[] = [];
  const pose = { x: 0, z: 0, tx: 0, tz: 0 };
  p.at(a, pose);
  ox.push(pose.x);
  oz.push(pose.z);
  for (let i = 0; i < p.n; i++) {
    if (p.cum[i] > a + 0.3 && p.cum[i] < b - 0.3) {
      ox.push(p.xs[i]);
      oz.push(p.zs[i]);
    }
  }
  p.at(b, pose);
  ox.push(pose.x);
  oz.push(pose.z);
  return [ox, oz];
}

/** Cubic Bezier from (x0,z0) heading (t0x,t0z) to (x1,z1) heading (t1x,t1z), sampled to a polyline. */
export function bezier(x0: number, z0: number, t0x: number, t0z: number, x1: number, z1: number, t1x: number, t1z: number): Poly {
  const d = hyp(x1 - x0, z1 - z0);
  if (d < 0.35) return new Poly([x0, x0 + t0x * 0.35], [z0, z0 + t0z * 0.35]);
  const k = Math.max(1.5, d * 0.38);
  const c1x = x0 + t0x * k;
  const c1z = z0 + t0z * k;
  const c2x = x1 - t1x * k;
  const c2z = z1 - t1z * k;
  const n = Math.max(3, Math.min(14, Math.ceil(d / 1.6)));
  const xs: number[] = [];
  const zs: number[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const u = 1 - t;
    xs.push(u * u * u * x0 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x1);
    zs.push(u * u * u * z0 + 3 * u * u * t * c1z + 3 * u * t * t * c2z + t * t * t * z1);
  }
  return new Poly(xs, zs);
}

export { distToSeg, wrapAngle };
export type { LaneEntry };
