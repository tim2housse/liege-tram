/**
 * Track alignment: stitch the ways of a route relation into one ordered centreline, clip it around the
 * segment, smooth it into a drivable alignment (1 m spacing, gradual curvature) and equalise the spacing
 * between parallel tracks.
 */
import type { Vec2 } from '../../src/core/contracts.ts';
import type { OsmIndex, OsmRelation, OsmWay, Tags } from './osm.ts';
import type { LocalFrame } from './geo.ts';
import { cumulative, gaussian1D, median, pointAt, resample, segDist, wrapPi } from './geom.ts';

export interface RawRoute {
  relId: number;
  /** Ordered node ids along the route (consecutive duplicates removed). */
  nodeIds: number[];
  pts: Vec2[];
  /** Arc-length of every vertex. */
  s: number[];
  /** Way id of the edge starting at vertex i (length = pts.length − 1). */
  edgeWay: number[];
  /** Stops in route order: name, node id, arc-length. */
  stops: { name: string; nodeId: number; s: number; platformWay?: number }[];
}

/** Ordered track ways of a PTv2 route relation, oriented and stitched by shared end nodes. */
export function stitchRoute(idx: OsmIndex, rel: OsmRelation, frame: LocalFrame): RawRoute {
  const wayMembers = rel.members.filter((m) => m.type === 'way' && (m.role === '' || m.role === 'forward' || m.role === 'backward'));
  const ways = wayMembers.map((m) => idx.ways.get(m.ref)).filter((w): w is OsmWay => !!w);
  if (!ways.length) throw new Error(`relation ${rel.id} has no track ways`);
  const nodeIds: number[] = [];
  const edgeWay: number[] = [];
  let gaps = 0;
  for (let k = 0; k < ways.length; k++) {
    let seq = [...ways[k].nodes];
    if (k === 0) {
      // Orient the first way so that its end touches the second way.
      const nxt = ways[1];
      if (nxt) {
        const e = seq[seq.length - 1];
        if (e !== nxt.nodes[0] && e !== nxt.nodes[nxt.nodes.length - 1]) seq.reverse();
      }
    } else {
      const last = nodeIds[nodeIds.length - 1];
      if (seq[0] === last) {
        /* ok */
      } else if (seq[seq.length - 1] === last) seq.reverse();
      else {
        // Not connected end-to-end: pick the orientation whose start is closest to `last`.
        const pl = idx.nodes.get(last)!;
        const a = idx.nodes.get(seq[0])!;
        const b = idx.nodes.get(seq[seq.length - 1])!;
        const da = (a.lat - pl.lat) ** 2 + (a.lon - pl.lon) ** 2;
        const db = (b.lat - pl.lat) ** 2 + (b.lon - pl.lon) ** 2;
        if (db < da) seq.reverse();
        gaps++;
      }
    }
    for (const id of seq) {
      if (nodeIds.length && nodeIds[nodeIds.length - 1] === id) continue;
      if (nodeIds.length) edgeWay.push(ways[k].id);
      nodeIds.push(id);
    }
  }
  if (gaps) console.warn(`  relation ${rel.id}: ${gaps} stitching gap(s) bridged`);
  const pts = nodeIds.map((id) => {
    const n = idx.nodes.get(id)!;
    return frame.toXZ(n.lat, n.lon);
  });
  const s = cumulative(pts);
  // Stops: stop / stop_entry_only / stop_exit_only nodes, with the platform that follows each stop.
  const stops: RawRoute['stops'] = [];
  const pos = new Map<number, number>();
  nodeIds.forEach((id, i) => pos.set(id, i));
  for (let i = 0; i < rel.members.length; i++) {
    const m = rel.members[i];
    if (m.type !== 'node' || !m.role.startsWith('stop')) continue;
    const n = idx.nodes.get(m.ref);
    if (!n) continue;
    const plat = rel.members[i + 1]?.role.startsWith('platform') ? rel.members[i + 1].ref : undefined;
    let sv: number;
    const vi = pos.get(m.ref);
    if (vi !== undefined) sv = s[vi];
    else sv = projectS(pts, s, frame.toXZ(n.lat, n.lon)).s;
    stops.push({ name: n.tags?.name ?? `stop ${m.ref}`, nodeId: m.ref, s: sv, platformWay: plat });
  }
  return { relId: rel.id, nodeIds, pts, s, edgeWay, stops };
}

/** Project a point on a polyline: arc-length, distance, signed lateral offset (positive = left). */
export function projectS(pts: Vec2[], cum: number[], p: Vec2, hint?: { s0: number; s1: number }) {
  let best = { s: 0, d: Infinity, lat: 0, i: 0 };
  for (let i = 1; i < pts.length; i++) {
    if (hint && (cum[i] < hint.s0 || cum[i - 1] > hint.s1)) continue;
    const a = pts[i - 1];
    const b = pts[i];
    const r = segDist(p, a, b);
    if (r.d < best.d) {
      const tx = b[0] - a[0];
      const tz = b[1] - a[1];
      // Left of travel direction, seen from above (+Z south): left normal of (tx, tz) is (tz, −tx).
      const cross = (p[0] - a[0]) * tz - (p[1] - a[1]) * tx;
      best = { s: cum[i - 1] + r.t * (cum[i] - cum[i - 1]), d: r.d, lat: Math.sign(cross) * r.d, i: i - 1 };
    }
  }
  return best;
}

/** Left unit normal of a direction (tx, tz) in the x/z frame with +Z south. */
export function leftNormal(tx: number, tz: number): Vec2 {
  const l = Math.hypot(tx, tz) || 1;
  return [tz / l, -tx / l];
}

export function tangents(pts: Vec2[]): Vec2[] {
  return pts.map((_, i) => {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    return [(b[0] - a[0]) / l, (b[1] - a[1]) / l] as Vec2;
  });
}

/** Signed curvature (1/m, positive = turning left) at each vertex of a uniformly-spaced polyline. */
export function curvatures(pts: Vec2[], span = 2): number[] {
  const n = pts.length;
  return pts.map((_, i) => {
    const i0 = Math.max(0, i - span);
    const i1 = Math.min(n - 1, i + span);
    if (i1 - i0 < 2) return 0;
    const a = pts[i0];
    const b = pts[i];
    const c = pts[i1];
    const h1 = Math.atan2(b[1] - a[1], b[0] - a[0]);
    const h2 = Math.atan2(c[1] - b[1], c[0] - b[0]);
    const L = (Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.hypot(c[0] - b[0], c[1] - b[1])) / 2;
    // atan2 in x/z with +Z south: increasing angle = clockwise seen from above (right turn). Negate.
    return -wrapPi(h2 - h1) / (L || 1);
  });
}

/** Gaussian-smooth a polyline (already resampled at ~1 m) with linear extrapolation at both ends. */
export function smoothPolyline(pts: Vec2[], sigma: number): Vec2[] {
  if (pts.length < 3 || sigma <= 0) return pts;
  const pad = Math.ceil(sigma * 3);
  const n = pts.length;
  const ext: Vec2[] = [];
  for (let k = pad; k >= 1; k--) {
    const q = pts[Math.min(n - 1, k)];
    ext.push([2 * pts[0][0] - q[0], 2 * pts[0][1] - q[1]]);
  }
  ext.push(...pts);
  for (let k = 1; k <= pad; k++) {
    const q = pts[Math.max(0, n - 1 - k)];
    ext.push([2 * pts[n - 1][0] - q[0], 2 * pts[n - 1][1] - q[1]]);
  }
  const xs = gaussian1D(ext.map((p) => p[0]), sigma);
  const zs = gaussian1D(ext.map((p) => p[1]), sigma);
  return pts.map((_, i) => [xs[i + pad], zs[i + pad]] as Vec2);
}

/**
 * Smooth with a spatially-variable sigma (per point), e.g. stronger where the raw OSM geometry is
 * jagged, weaker in tight curves to avoid cutting corners.
 */
export function smoothVariable(pts: Vec2[], sigmaAt: (i: number) => number): Vec2[] {
  const n = pts.length;
  const out: Vec2[] = [];
  for (let i = 0; i < n; i++) {
    const sg = sigmaAt(i);
    if (sg < 0.3) {
      out.push(pts[i]);
      continue;
    }
    const R = Math.ceil(sg * 3);
    let sx = 0;
    let sz = 0;
    let ws = 0;
    for (let k = -R; k <= R; k++) {
      let j = i + k;
      let p: Vec2;
      if (j < 0) {
        const q = pts[Math.min(n - 1, -j)];
        p = [2 * pts[0][0] - q[0], 2 * pts[0][1] - q[1]];
      } else if (j >= n) {
        const q = pts[Math.max(0, 2 * (n - 1) - j)];
        p = [2 * pts[n - 1][0] - q[0], 2 * pts[n - 1][1] - q[1]];
      } else p = pts[j];
      const w = Math.exp(-(k * k) / (2 * sg * sg));
      sx += p[0] * w;
      sz += p[1] * w;
      ws += w;
    }
    out.push([sx / ws, sz / ws]);
  }
  return out;
}

export interface SmoothReport {
  maxDeviation: number;
  meanDeviation: number;
  minRadius: number;
  minRadiusAt: number;
}

/** Full smoothing pipeline for one track: resample at 1 m, Gaussian smoothing, resample. */
export function smoothTrack(raw: Vec2[], sigma = 4): Vec2[] {
  let p = resample(raw, 0.5);
  // Two passes: a light one removes vertex kinks, then the main one shapes transition curves.
  p = smoothPolyline(p, 2 * 2);
  p = smoothPolyline(p, sigma * 2);
  return resample(p, 1);
}

export function deviation(a: Vec2[], ref: Vec2[]): { max: number; mean: number } {
  const cum = cumulative(ref);
  let max = 0;
  let sum = 0;
  let last = 0;
  for (const p of a) {
    const r = projectS(ref, cum, p, { s0: last - 50, s1: last + 80 });
    last = r.s;
    max = Math.max(max, r.d);
    sum += r.d;
  }
  return { max, mean: sum / a.length };
}

/** Minimum radius over a polyline (from curvature with a ±span-point stencil). */
export function minRadius(pts: Vec2[], span = 3): { r: number; i: number } {
  const k = curvature3(pts, span);
  let best = { r: Infinity, i: 0 };
  k.forEach((v, i) => {
    const r = 1 / Math.max(1e-9, Math.abs(v));
    if (r < best.r) best = { r, i };
  });
  return best;
}

/** Lateral spacing profile from track a to track b (positive = b is on the left of a). */
export function spacingProfile(a: Vec2[], b: Vec2[]): { lat: number[]; sb: number[]; parallel: boolean[] } {
  const cb = cumulative(b);
  const ta = tangents(a);
  const tb = tangents(b);
  const lat: number[] = [];
  const sb: number[] = [];
  const parallel: boolean[] = [];
  let hint: { s0: number; s1: number } | undefined;
  for (let i = 0; i < a.length; i++) {
    const r = projectS(b, cb, a[i], hint);
    if (hint && r.d > 30) {
      // Lost the hint window; global search.
      const g = projectS(b, cb, a[i]);
      Object.assign(r, g);
    }
    hint = { s0: r.s - 60, s1: r.s + 60 };
    lat.push(r.lat);
    sb.push(r.s);
    const j = Math.min(tb.length - 1, r.i);
    const dot = Math.abs(ta[i][0] * tb[j][0] + ta[i][1] * tb[j][1]);
    // Projections onto the other track's end points are not lateral offsets.
    const atEnd = r.s < 1 || r.s > cb[cb.length - 1] - 1;
    parallel.push(!atEnd && dot > Math.cos((12 * Math.PI) / 180) && r.d < 9);
  }
  return { lat, sb, parallel };
}

/** Way tags at raw arc-length s. */
export function tagsAt(idx: OsmIndex, raw: RawRoute, s: number): Tags {
  let lo = 0;
  let hi = raw.s.length - 1;
  while (hi - lo > 1) {
    const m = (lo + hi) >> 1;
    if (raw.s[m] <= s) lo = m;
    else hi = m;
  }
  const wid = raw.edgeWay[Math.min(lo, raw.edgeWay.length - 1)];
  return idx.ways.get(wid)?.tags ?? {};
}

export { median, pointAt };

// ───────────── Segment construction ─────────────

/** Cut a polyline between two arc-lengths (interpolating the end points). */
export function clipPolyline(pts: Vec2[], cum: number[], s0: number, s1: number): Vec2[] {
  s0 = Math.max(0, s0);
  s1 = Math.min(cum[cum.length - 1], s1);
  const out: Vec2[] = [pointAt(pts, cum, s0)];
  for (let i = 0; i < pts.length; i++) if (cum[i] > s0 + 1e-6 && cum[i] < s1 - 1e-6) out.push(pts[i]);
  out.push(pointAt(pts, cum, s1));
  return out;
}

export interface SegmentTrack {
  id: 'main-out' | 'main-in';
  raw: RawRoute;
  /** Raw arc-length range used. */
  rawS0: number;
  rawS1: number;
  /** Smoothed horizontal alignment at 1 m spacing. */
  pts: Vec2[];
  cum: number[];
  /** Raw route arc-length for each smoothed point (for tag lookup). */
  rawS: number[];
}

/**
 * Lateral spacing equalisation: where the two tracks run parallel (< 9 m apart, < 12° apart), each
 * track is moved by half the difference between the measured spacing and a heavily smoothed spacing
 * profile (at least 3.2 m), so that the gap is steady while the shared centreline is untouched.
 */
export function equaliseSpacing(a: Vec2[], b: Vec2[], sigma = 30): { a: Vec2[]; b: Vec2[]; before: number[]; after: number[] } {
  const maxShift = 0.2;
  const fix = (p: Vec2[], q: Vec2[]) => {
    const prof = spacingProfile(p, q);
    const valid = prof.parallel.map((v, i) => v && prof.lat[i] > 2 && prof.lat[i] < 9);
    // Median pre-filter then Gaussian, only over valid points (normalised convolution).
    const med = prof.lat.map((_, i) => {
      const w: number[] = [];
      for (let k = -10; k <= 10; k++) if (valid[i + k]) w.push(prof.lat[i + k]);
      return w.length ? median(w) : prof.lat[i];
    });
    const num = gaussian1D(med.map((v, i) => (valid[i] ? v : 0)), sigma);
    const den = gaussian1D(valid.map((v) => (v ? 1 : 0)), sigma);
    const target = num.map((v, i) => Math.max(3.2, den[i] > 1e-3 ? v / den[i] : prof.lat[i]));
    // Weight ramps in over the edges of parallel runs.
    const mask = gaussian1D(valid.map((v) => (v ? 1 : 0)), 6).map((v, i) => (valid[i] ? Math.min(1, Math.max(0, (v - 0.5) * 2)) : 0));
    const tg = tangents(p);
    const out = p.map((pt, i) => {
      const n = leftNormal(tg[i][0], tg[i][1]);
      const d = Math.max(-maxShift, Math.min(maxShift, ((prof.lat[i] - target[i]) / 2) * mask[i]));
      return [pt[0] + n[0] * d, pt[1] + n[1] * d] as Vec2;
    });
    return { out, lat: prof.lat, valid };
  };
  const fa = fix(a, b);
  const fb = fix(b, a);
  const after = spacingProfile(fa.out, fb.out).lat.map((v, i) => (fa.valid[i] ? v : NaN));
  return { a: smoothPolyline(fa.out, 2), b: smoothPolyline(fb.out, 2), before: fa.lat.map((v, i) => (fa.valid[i] ? v : NaN)), after };
}

/** Build a smoothed segment track from a raw route between raw arc-lengths s0..s1. */
export function buildSegmentTrack(id: SegmentTrack['id'], raw: RawRoute, s0: number, s1: number, sigma: number): SegmentTrack {
  const extra = 60; // smooth beyond the ends, then trim, so the end treatment does not distort the alignment
  const e0 = Math.max(0, s0 - extra);
  const e1 = Math.min(raw.s[raw.s.length - 1], s1 + extra);
  const clipped = clipPolyline(raw.pts, raw.s, e0, e1);
  const sm = smoothTrack(clipped, sigma);
  const smCum = cumulative(sm);
  // Trim: find smoothed arc-lengths corresponding to raw s0/s1.
  const cs = cumulative(clipped);
  const a = projectS(sm, smCum, pointAt(clipped, cs, s0 - e0)).s;
  const b = projectS(sm, smCum, pointAt(clipped, cs, s1 - e0)).s;
  const pts = resample(clipPolyline(sm, smCum, a, b), 1);
  return { id, raw, rawS0: s0, rawS1: s1, pts, cum: cumulative(pts), rawS: [] };
}

/** Recompute cum + raw arc-length mapping after geometry edits. */
export function finaliseTrack(t: SegmentTrack) {
  t.pts = resample(t.pts, 1);
  t.cum = cumulative(t.pts);
  let hint = { s0: t.rawS0 - 80, s1: t.rawS0 + 80 };
  t.rawS = t.pts.map((p) => {
    const r = projectS(t.raw.pts, t.raw.s, p, hint);
    hint = { s0: r.s - 40, s1: r.s + 60 };
    return r.s;
  });
}

/** Circumradius-based curvature with a ±span stencil, edge-safe (positive = left). */
export function curvature3(pts: Vec2[], span = 3): number[] {
  const n = pts.length;
  return pts.map((_, i) => {
    let i0 = i - span;
    let i1 = i + span;
    if (i0 < 0) {
      i1 -= i0;
      i0 = 0;
    }
    if (i1 > n - 1) {
      i0 -= i1 - (n - 1);
      i1 = n - 1;
    }
    i0 = Math.max(0, i0);
    const im = (i0 + i1) >> 1;
    if (i1 - i0 < 2) return 0;
    const a = pts[i0];
    const b = pts[im];
    const c = pts[i1];
    const ab = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const bc = Math.hypot(c[0] - b[0], c[1] - b[1]);
    const ca = Math.hypot(a[0] - c[0], a[1] - c[1]);
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    // cross > 0 in x/z (+Z south) means clockwise seen from above = right turn.
    return (-2 * cross) / (ab * bc * ca || 1);
  });
}
