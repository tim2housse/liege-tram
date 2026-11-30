/**
 * Per-building analysis done once at load: ground contact, edge classification (street front / side / party wall /
 * courtyard), street-front direction, roof model, style, LOD tile.
 */
import type { Vec2 } from '../../../core/contracts.ts';
import type { TrackPath } from '../../../core/track/index.ts';
import type { GroundModel } from '../../../world/ground.ts';
import type { BuildingData, RoadData, AreaData } from '../../../world/schema.ts';
import { HAND_MODELLED_BUILDING_IDS, HAND_MODELLED_LANDMARK_IDS } from '../landmark-ids.ts';
import { buildRoof, type RoofModel } from './roof.ts';
import { classify, hashStr, type Style } from './style.ts';

export const EDGE = { FRONT: 0, SIDE: 1, PARTY: 2, BACK: 3 } as const;

export interface Edge {
  ax: number;
  az: number;
  bx: number;
  bz: number;
  len: number;
  /** outward unit normal */
  nx: number;
  nz: number;
  kind: number;
}

export interface Prepared {
  b: BuildingData;
  idx: number;
  seed: number;
  ring: Vec2[];
  holes: Vec2[][];
  cx: number;
  cz: number;
  area: number;
  /** Lowest ground under the footprint (walls extend down to here). */
  gMin: number;
  /** Street level used for storeys. */
  gStreet: number;
  eavesY: number;
  roofH: number;
  shape: string;
  edges: Edge[];
  holeEdges: Edge[];
  front: number; // index of the main street edge or -1
  fnx: number;
  fnz: number;
  roof: RoofModel | null;
  style: Style;
  tile: number;
  superKey: string;
  detailed: boolean;
  routeS: number;
}

// ───────────── geometry helpers ─────────────

export function signedArea(r: Vec2[]): number {
  let a = 0;
  for (let i = 0, n = r.length; i < n; i++) {
    const p = r[i], q = r[(i + 1) % n];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

export function pointInRing(x: number, z: number, r: Vec2[]): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const xi = r[i][0], zi = r[i][1], xj = r[j][0], zj = r[j][1];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

function edgesOf(ring: Vec2[], hole: boolean): Edge[] {
  const a = signedArea(ring);
  // outward = right of travel when CCW (math, x-z), left when CW; holes are reversed
  const s = (a > 0 ? 1 : -1) * (hole ? -1 : 1);
  const out: Edge[] = [];
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    const dx = q[0] - p[0], dz = q[1] - p[1];
    const len = Math.hypot(dx, dz) || 1e-6;
    out.push({ ax: p[0], az: p[1], bx: q[0], bz: q[1], len, nx: (s * dz) / len, nz: (-s * dx) / len, kind: EDGE.SIDE });
  }
  return out;
}

/** Uniform grid of items with axis-aligned bounds. */
class Grid {
  cells = new Map<number, number[]>();
  cell: number;
  constructor(cell: number) {
    this.cell = cell;
  }
  key(i: number, j: number): number {
    return (i + 4096) * 8192 + (j + 4096);
  }
  add(id: number, x0: number, z0: number, x1: number, z1: number): void {
    const c = this.cell;
    for (let i = Math.floor(x0 / c); i <= Math.floor(x1 / c); i++)
      for (let j = Math.floor(z0 / c); j <= Math.floor(z1 / c); j++) {
        const k = this.key(i, j);
        let a = this.cells.get(k);
        if (!a) this.cells.set(k, (a = []));
        a.push(id);
      }
  }
  at(x: number, z: number): number[] | undefined {
    return this.cells.get(this.key(Math.floor(x / this.cell), Math.floor(z / this.cell)));
  }
}

const PROBES = [2, 5, 9, 14, 20, 27];

export const TILE = 120;
export const TILE_X0 = -1500;
export const TILE_Z0 = -3600;
export const TILE_COLS = 64;

export interface PrepContext {
  buildings: BuildingData[];
  roads: RoadData[];
  areas: AreaData[];
  ground: GroundModel;
  track: TrackPath | undefined;
  guilleminsS: number;
  detailDist: number;
  /** Super-tile size in tiles (4 = 480 m). */
  superTiles: number;
}

export function prepareAll(pc: PrepContext): Prepared[] {
  const { buildings, ground } = pc;
  // ── spatial index of footprints
  const bGrid = new Grid(25);
  const rings: Vec2[][] = [];
  const bb = new Float64Array(buildings.length * 4);
  buildings.forEach((b, i) => {
    rings.push(b.footprint);
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const p of b.footprint) {
      x0 = Math.min(x0, p[0]);
      z0 = Math.min(z0, p[1]);
      x1 = Math.max(x1, p[0]);
      z1 = Math.max(z1, p[1]);
    }
    bb[i * 4] = x0;
    bb[i * 4 + 1] = z0;
    bb[i * 4 + 2] = x1;
    bb[i * 4 + 3] = z1;
    bGrid.add(i, x0, z0, x1, z1);
  });
  const insideBuilding = (x: number, z: number, except: number): number => {
    const ids = bGrid.at(x, z);
    if (!ids) return -1;
    for (let k = 0; k < ids.length; k++) {
      const id = ids[k];
      if (id === except || x < bb[id * 4] || z < bb[id * 4 + 1] || x > bb[id * 4 + 2] || z > bb[id * 4 + 3]) continue;
      const b = buildings[id];
      if (b.minHeight && b.minHeight > 2) continue;
      if (pointInRing(x, z, rings[id])) return id;
    }
    return -1;
  };
  // coarse samples of the main track for route zones
  const trackS: number[] = [];
  if (pc.track) for (let sArc = 0; sArc <= pc.track.length; sArc += 10) {
    const q = pc.track.sample(sArc).pos;
    trackS.push(q[0], q[2], sArc);
  }
  // ── spatial index of road segments
  const rGrid = new Grid(30);
  const segs: number[] = []; // ax, az, bx, bz, halfWidth
  for (const r of pc.roads) {
    if (r.tunnel) continue;
    const hw = Math.max(1.5, r.width / 2);
    for (let i = 0; i + 1 < r.points.length; i++) {
      const a = r.points[i], b = r.points[i + 1];
      const id = segs.length / 5;
      segs.push(a[0], a[2], b[0], b[2], hw);
      rGrid.add(id, Math.min(a[0], b[0]) - hw, Math.min(a[2], b[2]) - hw, Math.max(a[0], b[0]) + hw, Math.max(a[2], b[2]) + hw);
    }
  }
  const plazas = pc.areas.filter((a) => a.kind === 'plaza' || a.kind === 'park' || a.kind === 'parking');
  const aGrid = new Grid(50);
  plazas.forEach((a, i) => {
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const p of a.polygon) {
      x0 = Math.min(x0, p[0]);
      z0 = Math.min(z0, p[1]);
      x1 = Math.max(x1, p[0]);
      z1 = Math.max(z1, p[1]);
    }
    aGrid.add(i, x0, z0, x1, z1);
  });
  const onStreet = (x: number, z: number): boolean => {
    const ids = rGrid.at(x, z);
    if (ids)
      for (const id of ids) {
        const ax = segs[id * 5], az = segs[id * 5 + 1], bx = segs[id * 5 + 2], bz = segs[id * 5 + 3], hw = segs[id * 5 + 4];
        const dx = bx - ax, dz = bz - az;
        const l2 = dx * dx + dz * dz || 1e-9;
        let t = ((x - ax) * dx + (z - az) * dz) / l2;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = ax + dx * t - x, ez = az + dz * t - z;
        if (ex * ex + ez * ez < (hw + 1.5) * (hw + 1.5)) return true;
      }
    if (ground.corridorDistance(x, z) < 5) return true;
    return false;
  };
  const inPlaza = (x: number, z: number): boolean => {
    const ids = aGrid.at(x, z);
    if (ids) for (const i of ids) if (pointInRing(x, z, plazas[i].polygon)) return true;
    return false;
  };

  const out: Prepared[] = [];
  for (let idx = 0; idx < buildings.length; idx++) {
    const b = buildings[idx];
    if (b.footprint.length < 3) continue;
    if (HAND_MODELLED_BUILDING_IDS.has(b.id) || (b.landmarkId && HAND_MODELLED_LANDMARK_IDS.has(b.landmarkId))) continue;
    const ring = b.footprint;
    const holes = b.holes ?? [];
    const seed = hashStr(b.id);
    const area = Math.abs(signedArea(ring));
    let cx = 0, cz = 0;
    for (const p of ring) {
      cx += p[0];
      cz += p[1];
    }
    cx /= ring.length;
    cz /= ring.length;
    // ground
    let gMin = Infinity, gSum = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i], q = ring[(i + 1) % ring.length];
      const h = ground.heightAt(p[0], p[1]);
      const hm = ground.heightAt((p[0] + q[0]) / 2, (p[1] + q[1]) / 2);
      gMin = Math.min(gMin, h, hm);
      gSum += h;
    }
    gMin = Math.min(gMin, ground.heightAt(cx, cz));
    const gMean = gSum / ring.length;

    // edges
    const edges = edgesOf(ring, false);
    let partyEdges = 0;
    let bestFront = -1, bestFrontLen = 0;
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      const mx = (e.ax + e.bx) / 2, mz = (e.az + e.bz) / 2;
      if (insideBuilding(mx + e.nx * 0.6, mz + e.nz * 0.6, idx) >= 0) {
        e.kind = EDGE.PARTY;
        partyEdges++;
        continue;
      }
      if (pointInRing(mx + e.nx * 0.6, mz + e.nz * 0.6, ring)) {
        e.kind = EDGE.BACK;
        continue;
      }
      let front = false;
      for (const d of PROBES) {
        const x = mx + e.nx * d, z = mz + e.nz * d;
        if (d > 2 && insideBuilding(x, z, -1) >= 0) break;
        if (onStreet(x, z) || (d >= 5 && inPlaza(x, z))) {
          front = true;
          break;
        }
      }
      if (front) {
        e.kind = EDGE.FRONT;
        if (e.len > bestFrontLen) {
          bestFrontLen = e.len;
          bestFront = i;
        }
      } else e.kind = insideBuilding(mx + e.nx * 5, mz + e.nz * 5, -1) >= 0 ? EDGE.BACK : EDGE.SIDE;
    }
    // reference direction: longest street edge, else longest non-party edge, else longest edge
    let ref = bestFront;
    if (ref < 0) {
      let bl = 0;
      for (let i = 0; i < edges.length; i++) if (edges[i].kind !== EDGE.PARTY && edges[i].len > bl) (bl = edges[i].len), (ref = i);
      if (ref < 0) for (let i = 0; i < edges.length; i++) if (edges[i].len > bl) (bl = edges[i].len), (ref = i);
    }
    const fnx = edges[ref].nx, fnz = edges[ref].nz;
    const holeEdges = holes.flatMap((h) => edgesOf(h, true).map((e) => ((e.kind = EDGE.BACK), e)));

    // heights: eaves altitude = street level + measured height
    const streetEdge = bestFront >= 0 ? edges[bestFront] : null;
    const gStreet = streetEdge ? ground.heightAt((streetEdge.ax + streetEdge.bx) / 2, (streetEdge.az + streetEdge.bz) / 2) : gMean;
    const height = Math.max(2.6, b.height);
    const eavesY = gMean + height;
    let shape: string = b.roof.shape;
    let roofH = b.roof.height;
    if (holes.length && shape !== 'flat') shape = 'flat';
    if (b.kind === 'roof') shape = 'flat';

    let routeS = 0;
    let bestD = Infinity;
    for (let k = 0; k < trackS.length; k += 3) {
      const dx = trackS[k] - cx, dz = trackS[k + 1] - cz;
      const d = dx * dx + dz * dz;
      if (d < bestD) (bestD = d), (routeS = trackS[k + 2]);
    }
    const block = (hashStr(`${Math.floor(cx / 70)},${Math.floor(cz / 70)}`) % 100000) / 100000;
    const style = classify({ b, height: eavesY - gStreet, area, frontage: bestFrontLen, partyEdges, routeS: routeS - pc.guilleminsS, trackDist: b.trackDist, block, seed });
    if (shape === 'gabled' && roofH < 0.6 && style.family !== 'industrial') shape = 'flat';
    if (shape === 'flat') roofH = 0;

    const normals: number[] = [];
    for (const e of edges) normals.push(e.nx, e.nz);
    const roof = buildRoof({
      ring, normals, party: edges.map((e) => e.kind === EDGE.PARTY), shape, roofH, fnx, fnz,
      overhang: style.overhang,
    });
    const tx = Math.floor((cx - TILE_X0) / TILE), tz = Math.floor((cz - TILE_Z0) / TILE);
    const tile = Math.max(0, tz) * TILE_COLS + Math.max(0, Math.min(TILE_COLS - 1, tx));
    out.push({
      b, idx, seed, ring, holes, cx, cz, area, gMin: gMin - 0.4, gStreet, eavesY, roofH, shape, edges, holeEdges,
      front: bestFront, fnx, fnz, roof, style, tile, superKey: `${Math.floor(tx / pc.superTiles)},${Math.floor(tz / pc.superTiles)}`,
      detailed: b.trackDist < pc.detailDist && style.family !== 'shed' && style.family !== 'church' && !b.minHeight && b.kind !== 'roof',
      routeS,
    });
  }
  return out;
}
