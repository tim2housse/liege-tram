import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Vec2 } from '../../src/core/contracts.ts';
import { LocalFrame, fromLambert2008, haversine, toLambert2008, toLambert72 } from './geo.ts';
import { ensureCCW, resample, signedAreaCCW } from './geom.ts';
import { OsmIndex } from './osm.ts';
import { isSurfaceRoad } from './streets.ts';
import { curvature3, equaliseSpacing, minRadius, projectS, smoothTrack, spacingProfile, stitchRoute } from './tracks.ts';
import { cumulative } from './geom.ts';
import { buildZones, harmoniseProfiles, zoneAt } from './speedzones.ts';

describe('surface-road classification', () => {
  it('keeps ordinary surface roads and explicit building passages', () => {
    expect(isSurfaceRoad({ highway: 'residential' })).toBe(true);
    expect(isSurfaceRoad({ highway: 'service', tunnel: 'no' })).toBe(true);
    expect(isSurfaceRoad({ highway: 'service', tunnel: 'building_passage' })).toBe(true);
  });

  it('excludes explicitly tagged underground tunnels and locations', () => {
    expect(isSurfaceRoad({ highway: 'primary', tunnel: 'yes' })).toBe(false);
    expect(isSurfaceRoad({ highway: 'service', tunnel: 'culvert' })).toBe(false);
    expect(isSurfaceRoad({ highway: 'secondary', location: 'underground' })).toBe(false);
    // Layer alone does not prove that a road is underground (e.g. a surface underpass).
    expect(isSurfaceRoad({ highway: 'tertiary', layer: '-1' })).toBe(true);
    expect(isSurfaceRoad({ highway: 'tertiary', tunnel: 'yes', layer: '-2' })).toBe(false);
  });

  it('retains bridges and elevated surface roads', () => {
    expect(isSurfaceRoad({ highway: 'primary', bridge: 'yes', layer: '1' })).toBe(true);
    expect(isSurfaceRoad({ highway: 'residential', layer: '0' })).toBe(true);
  });
});

describe('projections', () => {
  // Reference values from the SPW GeometryServer (Utilities/Geometry/GeometryServer/project), 2026-11-12.
  it('Lambert 2008 matches the Walloon geometry service to < 1 mm', () => {
    const [e, n] = toLambert2008(50.6245, 5.5667);
    expect(e).toBeCloseTo(734763.575, 2);
    expect(n).toBeCloseTo(646677.823, 2);
    const [e2, n2] = toLambert2008(50.6455, 5.5735);
    expect(e2).toBeCloseTo(735206.467, 2);
    expect(n2).toBeCloseTo(649021.273, 2);
    const ll = fromLambert2008(e2, n2);
    expect(ll.lat).toBeCloseTo(50.6455, 8);
    expect(ll.lon).toBeCloseTo(5.5735, 8);
  });
  it('Lambert 72 matches the Walloon geometry service to < 1 cm', () => {
    const [x, y] = toLambert72(50.6245, 5.5667);
    expect(Math.abs(x - 234761.795)).toBeLessThan(0.01);
    expect(Math.abs(y - 146667.124)).toBeLessThan(0.01);
  });
  it('local frame: +X east, +Z south, distances consistent with Lambert 2008', () => {
    const f = new LocalFrame(50.6245, 5.5667);
    const [x, z] = f.toXZ(50.6455, 5.5735);
    expect(x).toBeGreaterThan(0); // east
    expect(z).toBeLessThan(0); // north = −Z
    const d = Math.hypot(x, z);
    const [e1, n1] = toLambert2008(50.6245, 5.5667);
    const [e2, n2] = toLambert2008(50.6455, 5.5735);
    // LCC scale factor near 50.6° N is ≈ 0.99993; compare to 0.05 %.
    expect(Math.abs(d - Math.hypot(e2 - e1, n2 - n1)) / d).toBeLessThan(5e-4);
    expect(Math.abs(d - haversine({ lat: 50.6245, lon: 5.5667 }, { lat: 50.6455, lon: 5.5735 })) / d).toBeLessThan(2e-3);
    const back = f.toLatLon(x, z);
    expect(back.lat).toBeCloseTo(50.6455, 8);
    expect(back.lon).toBeCloseTo(5.5735, 8);
  });
  it('ring orientation: CCW seen from above is positive', () => {
    // east, then north (−Z), then west: counter-clockwise on a north-up map.
    const r: Vec2[] = [[0, 0], [10, 0], [10, -10], [0, -10]];
    expect(signedAreaCCW(r)).toBeGreaterThan(0);
    expect(signedAreaCCW(ensureCCW([...r].reverse()))).toBeGreaterThan(0);
  });
});

function fakeIndex(): OsmIndex {
  // Two ways, the second drawn backwards, forming an L with a 90° corner at (lat0+0.001, lon0).
  const lat0 = 50.62;
  const lon0 = 5.57;
  const nodes = [
    { id: 1, lat: lat0, lon: lon0 },
    { id: 2, lat: lat0 + 0.0005, lon: lon0 },
    { id: 3, lat: lat0 + 0.001, lon: lon0 },
    { id: 4, lat: lat0 + 0.001, lon: lon0 + 0.0008 },
    { id: 5, lat: lat0 + 0.001, lon: lon0 + 0.0016 },
  ];
  return new OsmIndex().add({
    elements: [
      ...nodes.map((n) => ({ type: 'node' as const, ...n, tags: n.id === 1 ? { name: 'A' } : n.id === 5 ? { name: 'B' } : undefined })),
      { type: 'way', id: 10, nodes: [1, 2, 3], tags: { railway: 'tram' } },
      { type: 'way', id: 11, nodes: [5, 4, 3], tags: { railway: 'tram' } },
      {
        type: 'relation',
        id: 100,
        tags: { type: 'route' },
        members: [
          { type: 'node', ref: 1, role: 'stop' },
          { type: 'way', ref: 10, role: '' },
          { type: 'way', ref: 11, role: '' },
          { type: 'node', ref: 5, role: 'stop' },
        ],
      },
    ],
  });
}

describe('track stitching and smoothing', () => {
  it('stitches ways in relation order, reversing as needed', () => {
    const idx = fakeIndex();
    const f = new LocalFrame(50.62, 5.57);
    const r = stitchRoute(idx, idx.rels.get(100)!, f);
    expect(r.nodeIds).toEqual([1, 2, 3, 4, 5]);
    expect(r.stops.map((s) => s.name)).toEqual(['A', 'B']);
    expect(r.stops[1].s).toBeCloseTo(r.s[r.s.length - 1], 6);
    expect(r.edgeWay).toEqual([10, 10, 11, 11]);
  });

  it('smoothing removes the kink, keeps the geometry close and yields a tram-like radius', () => {
    const idx = fakeIndex();
    const f = new LocalFrame(50.62, 5.57);
    const r = stitchRoute(idx, idx.rels.get(100)!, f);
    const sm = smoothTrack(r.pts, 4);
    const cum = cumulative(sm);
    // ~1 m spacing
    for (let i = 1; i < sm.length; i++) expect(Math.abs(cum[i] - cum[i - 1] - 1)).toBeLessThan(0.05);
    // a raw 90° corner becomes a curve; with σ = 4 m the minimum radius stays above 4 m (≈ 1.2 σ) and the curve is a right turn
    const mr = minRadius(sm);
    expect(mr.r).toBeGreaterThan(4);
    const k = curvature3(sm, 3);
    expect(k[mr.i]).toBeLessThan(0); // going north then east = right turn = negative curvature
    // corner cut is bounded
    const corner = r.pts[2];
    expect(projectS(sm, cum, corner).d).toBeLessThan(4);
    // straight parts untouched
    expect(projectS(sm, cum, r.pts[0]).d).toBeLessThan(0.05);
  });

  it('curvature of a sampled circle is 1/R with left-turn positive', () => {
    const R = 30;
    // Counter-clockwise seen from above (x = R cos t, z = −R sin t) is a left turn.
    const pts: Vec2[] = Array.from({ length: 60 }, (_, i) => [R * Math.cos(i / R), -R * Math.sin(i / R)]);
    const k = curvature3(pts, 3);
    expect(k[30]).toBeCloseTo(1 / R, 3);
  });

  it('equalises the spacing of jittery parallel tracks', () => {
    const a: Vec2[] = resample([[0, 0], [0, -400]], 1);
    // In-track 3.3 m to the west (left of a northbound track), with ±0.25 m jitter, running south.
    const b: Vec2[] = resample(
      Array.from({ length: 41 }, (_, i) => [-3.3 + (i % 2 ? 0.25 : -0.25), -400 + i * 10] as Vec2),
      1,
    );
    const before = spacingProfile(a, b).lat.slice(50, 350);
    const eq = equaliseSpacing(a, b);
    const after = spacingProfile(eq.a, eq.b).lat.slice(50, 350);
    const spread = (v: number[]) => Math.max(...v) - Math.min(...v);
    expect(before[0]).toBeGreaterThan(0); // b on the left of a
    expect(spread(after)).toBeLessThan(spread(before) * 0.3);
    expect(Math.abs(after.reduce((x, y) => x + y, 0) / after.length - 3.3)).toBeLessThan(0.05);
  });

  it('keeps opposing tram tracks at least 3 m apart', () => {
    const a: Vec2[] = resample([[0, 0], [0, -400]], 1);
    const b: Vec2[] = resample([[-2.8, -400], [-2.8, 0]], 1);
    const eq = equaliseSpacing(a, b);
    const gaps = spacingProfile(eq.a, eq.b).lat.slice(50, 350);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(2.99);
    expect(Math.max(...a.map((p, i) => Math.hypot(eq.a[i][0] - p[0], eq.a[i][1] - p[1])))).toBeLessThanOrEqual(0.201);
  });
});

describe('speed-limit zones', () => {
  const flat = (n: number, v: number) => new Array<number>(n).fill(v);
  const input = (length: number, base: number[]): import('./speedzones.ts').ZoneInput => ({
    length,
    base,
    curve: flat(length, Infinity),
    street: flat(length, 0),
    platforms: [],
  });

  it('merges 40/50 flip-flops shorter than 150 m into one zone', () => {
    const base = [...flat(300, 50), ...flat(60, 40), ...flat(90, 50), ...flat(80, 40), ...flat(400, 50)];
    const z = buildZones(input(base.length, base));
    expect(z).toEqual([{ s0: 0, s1: base.length, kmh: 50 }]);
  });

  it('keeps genuinely low limits and curve zones, with a margin before and after the curve', () => {
    const length = 1000;
    const curve = flat(length, Infinity);
    for (let g = 500; g < 540; g++) curve[g] = 20;
    const base = flat(length, 50);
    for (let g = 100; g < 160; g++) base[g] = 15; // pedestrian zone / station: stays
    const z = buildZones({ length, base, curve, street: flat(length, 0), platforms: [] });
    expect(z.some((q) => q.kmh === 15 && q.s0 <= 100 && q.s1 >= 160)).toBe(true);
    const c = z.find((q) => q.kmh === 20)!;
    expect(c).toBeDefined();
    expect(c.s0).toBeLessThanOrEqual(500 - 10);
    expect(c.s1).toBeGreaterThanOrEqual(540 + 10);
    // no zone shorter than 40 m anywhere
    for (const q of z) expect(q.s1 - q.s0).toBeGreaterThanOrEqual(40);
  });

  it('keeps boundaries clear of platforms: the lower limit extends over the platform', () => {
    const length = 1000;
    const base = [...flat(500, 50), ...flat(500, 30)];
    const z = buildZones({ length, base, curve: flat(length, Infinity), street: flat(length, 0), platforms: [{ s0: 470, s1: 515 }] });
    const b = z.find((q) => q.kmh === 30)!;
    expect(b.s0).toBeLessThanOrEqual(470 - 20 + 1);
  });

  it('both tracks of a double track agree at the same place', () => {
    const length = 800;
    const a = input(length, flat(length, 50));
    const b = input(length, flat(length, 50));
    for (let g = 300; g < 380; g++) a.curve[g] = 25;
    // b runs the other way: cell g of a faces cell length-1-g of b
    const map = Array.from({ length }, (_, g) => length - 1 - g);
    harmoniseProfiles(a, b, map, map);
    const [za, zb] = [buildZones(a), buildZones(b)];
    for (let g = 0; g < length; g += 5) expect(zoneAt(za, g)).toBe(zoneAt(zb, length - 1 - g));
    expect(za.some((q) => q.kmh === 25)).toBe(true);
  });

  it('the generated world has realistic zones: few, none under 40 m, tracks consistent', () => {
    const file = new URL('../../public/data/world.json', import.meta.url);
    if (!existsSync(file)) return;
    const w = JSON.parse(readFileSync(file, 'utf8')) as { tracks: { id: string; points: [number, number, number][]; speedLimits: { s0: number; s1: number; kmh: number }[] }[] };
    for (const t of w.tracks) {
      expect(t.speedLimits.length).toBeLessThan(25);
      for (const z of t.speedLimits) expect(z.s1 - z.s0).toBeGreaterThanOrEqual(40);
      // no two neighbours with the same limit
      for (let i = 1; i < t.speedLimits.length; i++) expect(t.speedLimits[i].kmh).not.toBe(t.speedLimits[i - 1].kmh);
    }
    const [A, B] = w.tracks;
    const cum = (t: typeof A) => t.points.reduce<number[]>((c, p, i) => (i === 0 ? [0] : [...c, c[i - 1] + Math.hypot(p[0] - t.points[i - 1][0], p[2] - t.points[i - 1][2])]), []);
    const cA = cum(A);
    const cB = cum(B);
    const lim = (t: typeof A, s: number) => t.speedLimits.find((z) => s >= z.s0 && s < z.s1)?.kmh;
    let n = 0;
    let bad = 0;
    for (let i = 0; i < A.points.length; i += 5) {
      let best = Infinity;
      let bj = 0;
      for (let j = 0; j < B.points.length; j += 2) {
        const d = Math.hypot(B.points[j][0] - A.points[i][0], B.points[j][2] - A.points[i][2]);
        if (d < best) {
          best = d;
          bj = j;
        }
      }
      if (best > 9) continue;
      n++;
      if (lim(A, cA[i]) !== lim(B, cB[bj])) bad++;
    }
    expect(n).toBeGreaterThan(300);
    expect(bad / n).toBeLessThan(0.03);
  });
});
