/**
 * Bridges (decks, cornices, parapets, piers) for roads flagged `bridge`, and tunnel portals (dark mouths in a
 * concrete headwall) where a `tunnel` road meets the open road network. Deck heights: ends that join the open
 * network take `ground.heightAt`; ends that only join other bridge ways are solved by length-weighted averaging along
 * the bridge chain (so multi-way bridges do not dip to the river in the middle).
 */
import type { ITrackPath, Vec2 } from '../../../core/contracts.ts';
import type { GroundModel } from '../../../world/ground.ts';
import type { RoadData } from '../../../world/schema.ts';
import { DIM } from '../types.ts';
import { GeoBuilder } from './builder.ts';
import { CLS } from './format.ts';

const key = (x: number, z: number) => `${Math.round(x * 20)},${Math.round(z * 20)}`;
const smoothstep = (t: number): number => {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
};
const WIRE_CLEARANCE = 0.4;

export interface WaterBody { ring: Vec2[]; level: number; box: [number, number, number, number] }

function inRing(x: number, z: number, r: Vec2[]): boolean {
  let c = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const a = r[i], b = r[j];
    if (a[1] > z !== b[1] > z && x < ((b[0] - a[0]) * (z - a[1])) / (b[1] - a[1]) + a[0]) c = !c;
  }
  return c;
}

/** Oriented prism along a→b (2D), half width w, bottom/top heights at each end. */
export function box(g: GeoBuilder, ax: number, az: number, bx: number, bz: number, w: number, y0a: number, y1a: number, y0b: number, y1b: number, cls: number, bottom = false): void {
  const dx = bx - ax, dz = bz - az;
  const L = Math.hypot(dx, dz);
  if (L < 1e-3) return;
  const tx = dx / L, tz = dz / L;
  const nx = -tz, nz = tx;
  const P = [
    [ax + nx * w, az + nz * w], [bx + nx * w, bz + nz * w], [bx - nx * w, bz - nz * w], [ax - nx * w, az - nz * w],
  ];
  const yb = [y0a, y0b, y0b, y0a], yt = [y1a, y1b, y1b, y1a];
  const along = [0, L, L, 0];
  // sides: (0,1) +n, (2,3) -n, (1,2) +t end, (3,0) -t end
  const side = (i: number, j: number, fx: number, fz: number, u0: number, u1: number) => {
    const a = g.v(P[i][0], yb[i], P[i][1], fx, 0, fz, u0, yb[i], cls);
    const b = g.v(P[j][0], yb[j], P[j][1], fx, 0, fz, u1, yb[j], cls);
    const c = g.v(P[j][0], yt[j], P[j][1], fx, 0, fz, u1, yt[j], cls);
    const d = g.v(P[i][0], yt[i], P[i][1], fx, 0, fz, u0, yt[i], cls);
    g.quad(a, b, c, d, fx, 0, fz);
  };
  side(0, 1, nx, nz, 0, L);
  side(2, 3, -nx, -nz, L, 0);
  side(1, 2, tx, tz, 0, 2 * w);
  side(3, 0, -tx, -tz, 0, 2 * w);
  const top = P.map((p, k) => g.v(p[0], yt[k], p[1], 0, 1, 0, along[k], k < 2 ? w : -w, cls));
  g.quad(top[0], top[1], top[2], top[3], 0, 1, 0);
  if (bottom) {
    const bot = P.map((p, k) => g.v(p[0], yb[k], p[1], 0, -1, 0, along[k], k < 2 ? w : -w, cls));
    g.quad(bot[0], bot[1], bot[2], bot[3], 0, -1, 0);
  }
}

/** SNCB L37/L37A cross the lowered tram corridor just before Général Leman (OSM omits bridge tags here). */
export function buildRailwayCrossingBridge(
  g: GeoBuilder,
  track: ITrackPath,
  ground: GroundModel,
  keep: (x: number, z: number) => boolean = () => true,
): boolean {
  const crossingS = 2838;
  const halfLength = 34;
  const halfWidth = 22;
  const center = track.sample(crossingS).pos;
  if (!keep(center[0], center[2])) return false;

  const axisLength = Math.hypot(0.69, 0.72);
  const tx = 0.69 / axisLength, tz = 0.72 / axisLength;
  const nx = -tz, nz = tx;
  const clearance = center[1] + DIM.wireHeight + WIRE_CLEARANCE;
  const underside = Math.max(clearance, ground.terrainAt(center[0], center[2]) + 0.35);
  const deckTop = underside + 1.25;
  const ax = center[0] - tx * halfLength, az = center[2] - tz * halfLength;
  const bx = center[0] + tx * halfLength, bz = center[2] + tz * halfLength;

  box(g, ax, az, bx, bz, halfWidth, underside, deckTop, underside, deckTop, CLS.bridge, true);
  for (const offset of [-14.25, -4.75, 4.75, 14.25]) {
    const ox = nx * offset, oz = nz * offset;
    box(g, ax + ox, az + oz, bx + ox, bz + oz, 2.1, deckTop, deckTop + 0.12, deckTop, deckTop + 0.12, CLS.ballast);
    for (let s = -halfLength + 1; s < halfLength; s += 1.8) {
      const x = center[0] + tx * s + ox, z = center[2] + tz * s + oz;
      box(
        g,
        x - nx * 1.05, z - nz * 1.05,
        x + nx * 1.05, z + nz * 1.05,
        0.12, deckTop + 0.12, deckTop + 0.18, deckTop + 0.12, deckTop + 0.18,
        CLS.bridge,
      );
    }
    for (const rail of [-0.7175, 0.7175]) {
      const rx = nx * (offset + rail), rz = nz * (offset + rail);
      box(
        g,
        ax + rx, az + rz, bx + rx, bz + rz,
        0.07, deckTop + 0.12, deckTop + 0.25, deckTop + 0.12, deckTop + 0.25,
        CLS.asphalt,
      );
    }
  }

  for (const side of [-1, 1]) {
    const edgeX = center[0] + nx * side * (halfWidth - 0.5);
    const edgeZ = center[2] + nz * side * (halfWidth - 0.5);
    box(
      g,
      edgeX - tx * halfLength, edgeZ - tz * halfLength,
      edgeX + tx * halfLength, edgeZ + tz * halfLength,
      0.25, deckTop + 0.06, deckTop + 1.05, deckTop + 0.06, deckTop + 1.05,
      CLS.bridge,
    );
  }

  for (const along of [-1, 1]) {
    for (const across of [-1, 1]) {
      const x = center[0] + tx * along * halfLength * 0.68 + nx * across * (halfWidth - 3.5);
      const z = center[2] + tz * along * halfLength * 0.68 + nz * across * (halfWidth - 3.5);
      if (ground.corridorDistance(x, z) < DIM.trackOwnHalfWidth + 2.5) continue;
      const base = ground.heightAt(x, z);
      if (base >= underside - 0.5) continue;
      box(
        g,
        x - tx * 1.2, z - tz * 1.2,
        x + tx * 1.2, z + tz * 1.2,
        1.2, base, underside, base, underside,
        CLS.bridge,
      );
    }
  }
  return true;
}

export function buildBridgesAndTunnels(g: GeoBuilder, roads: RoadData[], ground: GroundModel, water: WaterBody[], keep: (x: number, z: number) => boolean = () => true): { bridges: number; portals: number } {
  const openKeys = new Set<string>();
  for (const r of roads) if (!r.bridge && !r.tunnel) for (const p of r.points) openKeys.add(key(p[0], p[2]));
  const waterBelow = (x: number, z: number): number | null => {
    for (const w of water) if (x >= w.box[0] && x <= w.box[2] && z >= w.box[1] && z <= w.box[3] && inRing(x, z, w.ring)) return w.level;
    return null;
  };

  // ── bridge node heights
  const br = roads.filter((r) => r.bridge && !r.tunnel && r.points.length >= 2);
  const nodes = new Map<string, { x: number; z: number; y: number; fixed: boolean; nb: { k: string; L: number }[] }>();
  const lens = br.map((r) => {
    let L = 0;
    for (let i = 1; i < r.points.length; i++) L += Math.hypot(r.points[i][0] - r.points[i - 1][0], r.points[i][2] - r.points[i - 1][2]);
    return L;
  });
  br.forEach((r, i) => {
    const a = r.points[0], b = r.points[r.points.length - 1];
    const ka = key(a[0], a[2]), kb = key(b[0], b[2]);
    for (const [k, p] of [[ka, a], [kb, b]] as const) if (!nodes.has(k)) nodes.set(k, { x: p[0], z: p[2], y: p[1], fixed: false, nb: [] });
    nodes.get(ka)!.nb.push({ k: kb, L: lens[i] });
    nodes.get(kb)!.nb.push({ k: ka, L: lens[i] });
  });
  for (const [k, n] of nodes) {
    if (openKeys.has(k)) {
      n.fixed = true;
      n.y = ground.heightAt(n.x, n.z);
    } else if (n.nb.length <= 1) {
      n.fixed = true;
    }
  }
  const free = [...nodes.values()].filter((n) => !n.fixed);
  const fixed = [...nodes.values()].filter((n) => n.fixed);
  const fixedMean = fixed.length > 0
    ? fixed.reduce((s, n) => s + n.y / fixed.length, 0)
    : [...nodes.values()].reduce((s, n) => s + n.y / nodes.size, 0);
  for (const n of free) n.y = fixedMean;
  for (let it = 0; it < 200; it++) {
    for (const n of free) {
      let sw = 0, sy = 0;
      for (const e of n.nb) {
        const w = 1 / Math.max(1, e.L);
        sw += w;
        sy += w * nodes.get(e.k)!.y;
      }
      if (sw > 0) n.y = sy / sw;
    }
  }

  let bridges = 0;
  br.forEach((r, i) => {
    const a = r.points[0], b = r.points[r.points.length - 1];
    const ya = nodes.get(key(a[0], a[2]))!.y, yb = nodes.get(key(b[0], b[2]))!.y;
    const L = lens[i];
    if (L < 1) return;
    const mid = r.points[r.points.length >> 1];
    if (!keep(mid[0], mid[2])) return;
    bridges++;
    const carriage = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service)/.test(r.kind);
    const hw = Math.max(0.8, r.width / 2) + (carriage ? 0.3 : 0.1);
    const thick = Math.min(1.8, 0.55 + L * 0.006);
    const topCls = carriage ? CLS.asphalt : r.kind === 'cycleway' ? CLS.cycle : CLS.pavers;
    const bridgeFace = CLS.bridge;
    const camber = L > 60 ? Math.min(1.0, L / 200) : 0;
    // Bridge elevations may follow terrain in the data; upper layers need a continuous profile above the contact wire.
    const elevatedOverTrack = r.layer === undefined || r.layer > 0;
    const maxStep = elevatedOverTrack ? 4 : 8;
    const profileS = new Float64Array(r.points.length);
    for (let k = 1; k < r.points.length; k++) {
      const p = r.points[k], q = r.points[k - 1];
      profileS[k] = profileS[k - 1] + Math.hypot(p[0] - q[0], p[2] - q[2]);
    }
    const profileYAt = (ss: number): number => {
      let i = 1;
      while (i < profileS.length - 1 && profileS[i] < ss) i++;
      const a = r.points[i - 1], b = r.points[i];
      const span = profileS[i] - profileS[i - 1];
      const t = span > 1e-6 ? (ss - profileS[i - 1]) / span : 0;
      return a[1] + (b[1] - a[1]) * t;
    };
    const sourceYa = profileYAt(0), sourceYb = profileYAt(L);
    // densify
    const pts: { x: number; z: number; s: number }[] = [];
    let s = 0;
    for (let k = 0; k < r.points.length; k++) {
      const p = r.points[k];
      if (k > 0) {
        const q = r.points[k - 1];
        const seg = Math.hypot(p[0] - q[0], p[2] - q[2]);
        const n = Math.max(1, Math.ceil(seg / maxStep));
        for (let m = 1; m <= n; m++) pts.push({ x: q[0] + ((p[0] - q[0]) * m) / n, z: q[2] + ((p[2] - q[2]) * m) / n, s: s + (seg * m) / n });
        s += seg;
      } else pts.push({ x: p[0], z: p[2], s: 0 });
    }
    const yAt = (ss: number) => {
      const t = ss / L;
      const endCorrection = (ya - sourceYa) * (1 - t) + (yb - sourceYb) * t;
      return profileYAt(ss) + endCorrection + 4 * camber * t * (1 - t);
    };
    const clearanceRanges: { s0: number; s1: number; lift: number }[] = [];
    if (elevatedOverTrack) {
      const trackRadius = hw + DIM.trackOwnHalfWidth;
      let range: { s0: number; s1: number; lift: number } | null = null;
      const flushRange = () => {
        if (range) clearanceRanges.push(range);
        range = null;
      };
      for (const p of pts) {
        if (ground.corridorDistance(p.x, p.z) > trackRadius) {
          flushRange();
          continue;
        }
        const requiredTop = ground.heightAt(p.x, p.z) + DIM.wireHeight + WIRE_CLEARANCE + thick;
        const lift = Math.max(0, requiredTop - yAt(p.s));
        if (range && p.s - range.s1 <= maxStep * 1.5) {
          range.s1 = p.s;
          range.lift = Math.max(range.lift, lift);
        } else {
          flushRange();
          range = { s0: p.s, s1: p.s, lift };
        }
      }
      flushRange();
    }
    const deckYAt = (ss: number): number => {
      let lift = 0;
      for (const range of clearanceRanges) {
        const ramp = ss < range.s0
          ? (range.s0 > 0 ? smoothstep(ss / range.s0) : 1)
          : ss > range.s1
            ? (L > range.s1 ? smoothstep((L - ss) / (L - range.s1)) : 1)
            : 1;
        lift = Math.max(lift, range.lift * ramp);
      }
      return yAt(ss) + lift;
    };
    // deck: top, cornices, sides, underside
    let prev: number[] | null = null;
    for (let k = 0; k < pts.length; k++) {
      const p = pts[k];
      const q = pts[Math.min(pts.length - 1, k + 1)], o = pts[Math.max(0, k - 1)];
      const tx0 = q.x - o.x, tz0 = q.z - o.z;
      const tl = Math.hypot(tx0, tz0) || 1;
      const nx = -tz0 / tl, nz = tx0 / tl;
      const y = deckYAt(p.s);
      const cur = [
        g.v(p.x + nx * hw, y, p.z + nz * hw, 0, 1, 0, p.s, hw, topCls, 0, 255, Math.round(hw * 10)),
        g.v(p.x - nx * hw, y, p.z - nz * hw, 0, 1, 0, p.s, -hw, topCls, 0, 255, Math.round(hw * 10)),
        g.v(p.x + nx * hw, y - thick, p.z + nz * hw, nx, 0, nz, p.s, y - thick, bridgeFace),
        g.v(p.x + nx * hw, y + 0.02, p.z + nz * hw, nx, 0, nz, p.s, y, bridgeFace),
        g.v(p.x - nx * hw, y - thick, p.z - nz * hw, -nx, 0, -nz, p.s, y - thick, bridgeFace),
        g.v(p.x - nx * hw, y + 0.02, p.z - nz * hw, -nx, 0, -nz, p.s, y, bridgeFace),
        g.v(p.x + nx * hw, y - thick, p.z + nz * hw, 0, -1, 0, p.s, hw, bridgeFace),
        g.v(p.x - nx * hw, y - thick, p.z - nz * hw, 0, -1, 0, p.s, -hw, bridgeFace),
      ];
      if (prev) {
        g.quad(prev[0], cur[0], cur[1], prev[1], 0, 1, 0);
        g.quad(prev[2], cur[2], cur[3], prev[3], nx, 0, nz);
        g.quad(prev[4], cur[4], cur[5], prev[5], -nx, 0, -nz);
        g.quad(prev[6], cur[6], cur[7], prev[7], 0, -1, 0);
      }
      prev = cur;
    }
    // parapets: continuous strips (inner face, top, outer face) on both edges
    {
      const pw = carriage ? 0.36 : 0.12;
      const ph = carriage ? 1.0 : 1.1;
      for (const sgn of [1, -1]) {
        let prev: number[] | null = null;
        for (let k = 0; k < pts.length; k++) {
          const p = pts[k];
          const q = pts[Math.min(pts.length - 1, k + 1)], o = pts[Math.max(0, k - 1)];
          const tl = Math.hypot(q.x - o.x, q.z - o.z) || 1;
          const nx = (-(q.z - o.z) / tl) * sgn, nz = ((q.x - o.x) / tl) * sgn; // outward
          const y = deckYAt(p.s);
          const ox = p.x + nx * hw, oz = p.z + nz * hw, ix = p.x + nx * (hw - pw), iz = p.z + nz * (hw - pw);
          const cur = [
            g.v(ix, y, iz, -nx, 0, -nz, p.s, y, bridgeFace), g.v(ix, y + ph, iz, -nx, 0, -nz, p.s, y + ph, bridgeFace),
            g.v(ix, y + ph, iz, 0, 1, 0, p.s, 0, bridgeFace), g.v(ox, y + ph, oz, 0, 1, 0, p.s, pw, bridgeFace),
            g.v(ox, y + ph, oz, nx, 0, nz, p.s, y + ph, bridgeFace), g.v(ox, y - 0.05, oz, nx, 0, nz, p.s, y, bridgeFace),
          ];
          if (prev) {
            g.quad(prev[0], cur[0], cur[1], prev[1], -nx, 0, -nz);
            g.quad(prev[2], cur[2], cur[3], prev[3], 0, 1, 0);
            g.quad(prev[4], cur[4], cur[5], prev[5], nx, 0, nz);
          }
          prev = cur;
        }
      }
    }
    if (L > 25) {
      const n = Math.floor(L / 32);
      for (let m = 1; m <= n; m++) {
        const ss = (L * m) / (n + 1);
        let k = 0;
        while (k < pts.length - 2 && pts[k + 1].s < ss) k++;
        const p = pts[k], q = pts[k + 1];
        const t = (ss - p.s) / Math.max(1e-6, q.s - p.s);
        const x = p.x + (q.x - p.x) * t, z = p.z + (q.z - p.z) * t;
        const top = deckYAt(ss) - thick;
        const wl = waterBelow(x, z);
        const bottom = wl !== null ? wl - 1.5 : ground.heightAt(x, z) - 0.3;
        if (top - bottom < 2.5) continue;
        const tl = Math.hypot(q.x - p.x, q.z - p.z) || 1;
        const tx = (q.x - p.x) / tl, tz = (q.z - p.z) / tl;
        // pier: a wall across the deck, 1.4 m thick
        const nx = -tz, nz = tx;
        const half = hw * 0.75;
        box(g, x - nx * half, z - nz * half, x + nx * half, z + nz * half, 0.7, bottom, top, bottom, top, bridgeFace);
      }
    }
  });

  // ── tunnel portals
  let portals = 0;
  for (const r of roads) {
    if (!r.tunnel || r.points.length < 2) continue;
    for (const end of [0, r.points.length - 1]) {
      const p = r.points[end];
      if (!openKeys.has(key(p[0], p[2])) || !keep(p[0], p[2])) continue;
      const q = r.points[end === 0 ? 1 : r.points.length - 2];
      const L = Math.hypot(q[0] - p[0], q[2] - p[2]);
      if (L < 0.5) continue;
      const dx = (q[0] - p[0]) / L, dz = (q[2] - p[2]) / L; // into the tunnel
      const nx = -dz, nz = dx;
      // only where the ground really rises over the tunnel (a cutting or a hillside), never on the flattened corridor
      if (ground.corridorDistance(p[0], p[2]) < 45) continue;
      if (ground.heightAt(p[0] + dx * 18, p[2] + dz * 18) - ground.heightAt(p[0], p[2]) < 2.5) continue;
      const carriage = /^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service)/.test(r.kind);
      const half = Math.max(1.0, r.width / 2) + 0.3;
      const hgt = carriage ? 4.7 : 2.7;
      const y = ground.heightAt(p[0], p[2]);
      const jamb = 1.0;
      const depth = 0.8;
      // headwall jambs and lintel
      for (const sgn of [1, -1]) {
        const cx = p[0] + nx * (half + jamb / 2) * sgn, cz = p[2] + nz * (half + jamb / 2) * sgn;
        box(g, cx - dx * depth / 2, cz - dz * depth / 2, cx + dx * depth / 2, cz + dz * depth / 2, jamb / 2, y - 0.5, y + hgt + 1.2, y - 0.5, y + hgt + 1.2, CLS.wall);
      }
      const lx = p[0], lz = p[2];
      box(g, lx - nx * (half + jamb), lz - nz * (half + jamb), lx + nx * (half + jamb), lz + nz * (half + jamb), depth / 2, y + hgt, y + hgt + 1.2, y + hgt, y + hgt + 1.2, CLS.wall);
      // dark mouth: inner walls, ceiling and a back plane 14 m in
      const D = 14;
      const ex = p[0] + dx * D, ez = p[2] + dz * D;
      const quadIn = (ax: number, az: number, bx: number, bz: number, y0: number, y1: number, fx: number, fy: number, fz: number) => {
        const a = g.v(ax, y0, az, fx, fy, fz, 0, 0, CLS.dark);
        const b = g.v(bx, y0, bz, fx, fy, fz, 1, 0, CLS.dark);
        const c = g.v(bx, y1, bz, fx, fy, fz, 1, 1, CLS.dark);
        const d = g.v(ax, y1, az, fx, fy, fz, 0, 1, CLS.dark);
        g.quad(a, b, c, d, fx, fy, fz);
      };
      for (const sgn of [1, -1]) quadIn(p[0] + nx * half * sgn, p[2] + nz * half * sgn, ex + nx * half * sgn, ez + nz * half * sgn, y - 0.3, y + hgt, -nx * sgn, 0, -nz * sgn);
      quadIn(ex + nx * half, ez + nz * half, ex - nx * half, ez - nz * half, y - 0.3, y + hgt, -dx, 0, -dz);
      {
        const a = g.v(p[0] + nx * half, y + hgt, p[2] + nz * half, 0, -1, 0, 0, 0, CLS.dark);
        const b = g.v(ex + nx * half, y + hgt, ez + nz * half, 0, -1, 0, 0, 0, CLS.dark);
        const c = g.v(ex - nx * half, y + hgt, ez - nz * half, 0, -1, 0, 0, 0, CLS.dark);
        const d = g.v(p[0] - nx * half, y + hgt, p[2] - nz * half, 0, -1, 0, 0, 0, CLS.dark);
        g.quad(a, b, c, d, 0, -1, 0);
        const fa = g.v(p[0] + nx * half, y - 0.02, p[2] + nz * half, 0, 1, 0, 0, 0, CLS.dark);
        const fb = g.v(ex + nx * half, y - 0.02, ez + nz * half, 0, 1, 0, 0, 0, CLS.dark);
        const fc = g.v(ex - nx * half, y - 0.02, ez - nz * half, 0, 1, 0, 0, 0, CLS.dark);
        const fd = g.v(p[0] - nx * half, y - 0.02, p[2] - nz * half, 0, 1, 0, 0, 0, CLS.dark);
        g.quad(fa, fb, fc, fd, 0, 1, 0);
      }
      portals++;
    }
  }
  return { bridges, portals };
}
