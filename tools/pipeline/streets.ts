/** Roads (all highway=*), areas (parks, water, plazas, …) and street furniture. */
import type { Vec2, Vec3 } from '../../src/core/contracts.ts';
import type { AreaData, FurnitureData, RoadData } from '../../src/world/schema.ts';
import type { Ctx } from './context.ts';
import { fixGround, maxspeedKmh, num } from './context.ts';
import { area, cleanRing, closeOpen, ensureCCW, ensureCW, r2, rv2, signedAreaCCW } from './geom.ts';
import { polygonsOf, type OsmWay, type Tags } from './osm.ts';

const SKIP_HIGHWAY = /^(proposed|abandoned|razed|disused|platform|elevator|bus_stop|services|rest_area|emergency_bay|construction|traffic_island|corridor)$/;

/**
 * Surface-road policy: underground ways are not drivable surface geometry.
 * Explicit underground location tagging is also respected. A negative OSM
 * layer alone is not sufficient: roads can pass beneath bridges while remaining
 * at surface level. building_passage is retained because it is not subterranean.
 */
export function isSurfaceRoad(t: Tags): boolean {
  const tunnel = !!t.tunnel && t.tunnel !== 'no' && t.tunnel !== 'building_passage';
  return !tunnel && t.location !== 'underground';
}

const LANES_DEFAULT: Record<string, number> = {
  motorway: 2, trunk: 2, primary: 2, secondary: 2, tertiary: 2, unclassified: 2, residential: 2,
  motorway_link: 1, trunk_link: 1, primary_link: 1, secondary_link: 1, tertiary_link: 1,
  living_street: 1, service: 1, track: 1, busway: 1,
};

function defaultWidth(kind: string, lanes: number, t: Tags): number {
  switch (kind) {
    case 'footway':
      return t.footway === 'sidewalk' ? 2.0 : t.footway === 'crossing' ? 3.0 : 2.0;
    case 'path':
      return 1.5;
    case 'cycleway':
      return t.oneway === 'yes' ? 1.6 : 2.4;
    case 'steps':
      return 2.0;
    case 'pedestrian':
      return 6;
    case 'bridleway':
      return 2;
    case 'track':
      return 3;
    case 'service':
      return t.service === 'parking_aisle' ? 5 : t.service === 'driveway' ? 3 : 4.5;
    case 'living_street':
      return 5;
    default:
      return lanes * (/^(motorway|trunk)/.test(kind) ? 3.5 : 3.1) + (/^(primary|secondary|trunk)$/.test(kind) ? 0.6 : 0.3);
  }
}

/** Split a polyline into runs whose points are within `maxD` of the tracks (keeps one point beyond). */
function clipRuns(pts: Vec2[], ok: boolean[]): Vec2[][] {
  const runs: Vec2[][] = [];
  let cur: Vec2[] = [];
  for (let i = 0; i < pts.length; i++) {
    if (ok[i] || ok[i - 1] || ok[i + 1]) cur.push(pts[i]);
    else if (cur.length) {
      if (cur.length >= 2) runs.push(cur);
      cur = [];
    }
  }
  if (cur.length >= 2) runs.push(cur);
  return runs;
}

function densify(pts: Vec2[], maxSeg: number): Vec2[] {
  const out: Vec2[] = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / maxSeg);
    for (let k = 1; k <= n; k++) out.push([a[0] + ((b[0] - a[0]) * k) / n, a[1] + ((b[1] - a[1]) * k) / n]);
  }
  return out;
}

export interface RoadInternal extends RoadData {
  /** Plain 2D polyline (for crossings). */
  xz: Vec2[];
  tags: Tags;
  wayId: number;
}

export async function buildRoads(ctx: Ctx): Promise<RoadInternal[]> {
  const { corridor: idx, frame, cfg } = ctx;
  const ways: OsmWay[] = [];
  for (const w of idx.ways.values()) {
    const t = w.tags;
    if (!t?.highway || SKIP_HIGHWAY.test(t.highway)) continue;
    if (!isSurfaceRoad(t)) continue; // underground roads must not enter the surface traffic graph
    if (t.area === 'yes') continue; // pedestrian areas → areas
    ways.push(w);
  }
  const pre: { w: OsmWay; run: Vec2[]; part: number }[] = [];
  for (const w of ways) {
    const pts = idx.wayXZ(w, frame);
    if (pts.length < 2) continue;
    const ok = pts.map((p) => ctx.trackDist.dist(p, cfg.corridor + 100) <= cfg.corridor + 40);
    clipRuns(pts, ok).forEach((run, k) => pre.push({ w, run: densify(run, 10), part: k }));
  }
  // Ground heights.
  const allPts = pre.flatMap((p) => p.run);
  const h = await ctx.elev.ground(allPts, 'roads');
  let o = 0;
  const roads: RoadInternal[] = [];
  for (const { w, run, part } of pre) {
    const t = w.tags!;
    let ys = Array.from(h.subarray(o, o + run.length));
    o += run.length;
    // Fill NaN from the terrain grid.
    ys = ys.map((y, i) => fixGround(ctx, run[i], y));
    const elevated = t.bridge && t.bridge !== 'no';
    const under = t.tunnel && t.tunnel !== 'no' && t.tunnel !== 'building_passage';
    if ((elevated || under) && ys.length > 2) {
      const y0 = ys[0];
      const y1 = ys[ys.length - 1];
      const L = run.length - 1;
      ys = ys.map((_, i) => y0 + ((y1 - y0) * i) / L);
    } else if (ys.length > 4) {
      // Fill pits < 50 m (construction trenches in the 2021–22 DTM), then a 3-point median.
      ys = closeOpen(ys, 2, 0);
      ys = ys.map((_, i) => {
        const w3 = [ys[i - 1], ys[i], ys[i + 1]].filter((v) => v !== undefined).sort((a, b) => a - b);
        return w3[w3.length >> 1];
      });
    }
    const kind = t.highway;
    const lanes = num(t.lanes) ?? LANES_DEFAULT[kind] ?? 1;
    const width = num(t.width) ?? num(t['est_width']) ?? defaultWidth(kind, lanes, t);
    let pts3: Vec3[] = run.map((p, i) => [r2(p[0]), r2(ys[i] - ctx.originAlt), r2(p[1])]);
    let xz = run;
    let oneway = t.oneway === 'yes' || t.oneway === '1' || t.oneway === 'true' || t.junction === 'roundabout' || /^motorway/.test(kind);
    if (t.oneway === '-1') {
      pts3 = pts3.reverse();
      xz = [...run].reverse();
      oneway = true;
    }
    const r: RoadInternal = {
      id: `w${w.id}${part ? '_' + part : ''}`,
      kind,
      points: pts3,
      width: r2(width),
      lanes,
      oneway,
      xz,
      tags: t,
      wayId: w.id,
    };
    if (t.name) r.name = t.name;
    if (t.surface) r.surface = t.surface;
    const ms = maxspeedKmh(t);
    if (ms) r.maxSpeedKmh = ms;
    const sw = t.sidewalk ?? (t['sidewalk:both'] ? 'both' : undefined);
    if (sw) r.sidewalk = sw === 'both' ? 'both' : sw === 'left' ? 'left' : sw === 'right' ? 'right' : sw === 'no' || sw === 'none' || sw === 'separate' ? 'none' : undefined;
    if (!r.sidewalk) delete r.sidewalk;
    if (elevated) r.bridge = true;
    if (under) r.tunnel = true;
    const layer = num(t.layer);
    if (layer) r.layer = layer;
    roads.push(r);
  }
  return roads;
}

// ───────────── Areas ─────────────

function areaKind(t: Tags): AreaData['kind'] | undefined {
  if (t.natural === 'water' || t.waterway === 'riverbank' || t.landuse === 'basin' || t.landuse === 'reservoir' || t.leisure === 'swimming_pool' && t.location !== 'indoor') return 'water';
  if (t.leisure === 'park' || t.leisure === 'dog_park') return 'park';
  if (t.leisure === 'garden' || t.landuse === 'allotments') return 'garden';
  if (t.leisure === 'pitch' || t.leisure === 'playground' || t.leisure === 'sports_centre' && t.building === undefined || t.leisure === 'track') return 'pitch';
  if (t.landuse === 'forest' || t.natural === 'wood') return 'forest';
  if (t.landuse === 'cemetery' || t.amenity === 'grave_yard') return 'cemetery';
  if (t.landuse === 'construction' || t.construction && !t.highway && !t.building) return 'construction';
  if (t.landuse === 'railway') return 'railway';
  if (t.amenity === 'parking' && (t.parking === undefined || t.parking === 'surface' || t.parking === 'street_side' || t.parking === 'lane')) return 'parking';
  if (
    t.landuse === 'grass' || t.landuse === 'meadow' || t.landuse === 'village_green' || t.landuse === 'recreation_ground' ||
    t.natural === 'grassland' || t.natural === 'scrub' || t.natural === 'heath' || t.leisure === 'common' || t.landuse === 'flowerbed' || t.landuse === 'orchard'
  )
    return 'grass';
  if (
    t.place === 'square' ||
    ((t.highway === 'pedestrian' || t.highway === 'footway' || t.highway === 'service' && t.area === 'yes') && (t.area === 'yes' || t.type === 'multipolygon')) ||
    t['area:highway'] === 'pedestrian' || t['area:highway'] === 'footway' || t.amenity === 'marketplace' || t.leisure === 'plaza' || t.man_made === 'pier'
  )
    return 'plaza';
  return undefined;
}

/** Sutherland–Hodgman clip of a ring against an axis-aligned rectangle. */
export function clipRingRect(ring: Vec2[], b: { minX: number; minZ: number; maxX: number; maxZ: number }): Vec2[] {
  let pts = ring;
  const edges: [(p: Vec2) => boolean, (a: Vec2, c: Vec2) => Vec2][] = [
    [(p) => p[0] >= b.minX, (a, c) => [b.minX, a[1] + ((c[1] - a[1]) * (b.minX - a[0])) / (c[0] - a[0])]],
    [(p) => p[0] <= b.maxX, (a, c) => [b.maxX, a[1] + ((c[1] - a[1]) * (b.maxX - a[0])) / (c[0] - a[0])]],
    [(p) => p[1] >= b.minZ, (a, c) => [a[0] + ((c[0] - a[0]) * (b.minZ - a[1])) / (c[1] - a[1]), b.minZ]],
    [(p) => p[1] <= b.maxZ, (a, c) => [a[0] + ((c[0] - a[0]) * (b.maxZ - a[1])) / (c[1] - a[1]), b.maxZ]],
  ];
  for (const [inside, cut] of edges) {
    const out: Vec2[] = [];
    for (let i = 0; i < pts.length; i++) {
      const cur = pts[i];
      const prev = pts[(i + pts.length - 1) % pts.length];
      const ci = inside(cur);
      const pi = inside(prev);
      if (ci) {
        if (!pi) out.push(cut(prev, cur));
        out.push(cur);
      } else if (pi) out.push(cut(prev, cur));
    }
    pts = out;
    if (pts.length < 3) return [];
  }
  return pts;
}

export function buildAreas(ctx: Ctx): AreaData[] {
  const polys = polygonsOf(ctx.corridor, ctx.frame, (t) => !!areaKind(t) && !t.building);
  const b = ctx.bbox;
  const out: AreaData[] = [];
  for (const p of polys) {
    const kind = areaKind(p.tags)!;
    const outer = cleanRing(clipRingRect(p.outer, b), 0.05, 0.02);
    if (outer.length < 3) continue;
    const ring = ensureCCW(outer);
    if (area(ring) < 2) continue;
    const holes = p.holes
      .map((h) => cleanRing(clipRingRect(h, b), 0.05, 0.02))
      .filter((h) => h.length >= 3 && area(h) > 1)
      .map(ensureCW);
    const a: AreaData = { id: p.id, kind, polygon: ring.map(rv2) };
    if (holes.length) a.holes = holes.map((h) => h.map(rv2));
    if (p.tags.name) a.name = p.tags.name;
    out.push(a);
  }
  // Big areas first so small ones draw on top.
  out.sort((x, y) => area(y.polygon) - area(x.polygon));
  return out;
}

// ───────────── Furniture ─────────────

function furnitureKind(t: Tags): FurnitureData['kind'] | undefined {
  if (t.highway === 'street_lamp') return 'streetLamp';
  if (t.railway === 'signal' || (t['railway:signal:main'] && t.railway !== 'level_crossing')) return 'tramSignal';
  if (t.highway === 'traffic_signals' || t.crossing === 'traffic_signals' && t.highway === 'crossing') return 'trafficSignal';
  if (t.amenity === 'bench' || t.leisure === 'picnic_table') return 'bench';
  if (t.barrier === 'bollard') return 'bollard';
  if (t.amenity === 'waste_basket' || t.amenity === 'waste_disposal' || t.amenity === 'recycling' && t.recycling_type === 'container') return 'wasteBasket';
  if (t.amenity === 'bicycle_parking' || t.amenity === 'bicycle_rental') return 'bicycleParking';
  if (t.highway === 'bus_stop' || (t.public_transport === 'platform' && t.bus === 'yes')) return 'busStop';
  if (t.amenity === 'shelter') return 'shelter';
  if (t.amenity === 'fountain' || t.amenity === 'drinking_water') return 'fountain';
  if ((t.historic === 'memorial' || t.historic === 'monument' || t.tourism === 'artwork') && /statue|sculpture|bust/.test(`${t.memorial ?? ''} ${t.artwork_type ?? ''} ${t.historic}`)) return 'statue';
  if (t.historic === 'monument' || t.historic === 'memorial' && t.memorial !== 'plaque' && t.memorial !== 'stolperstein') return 'statue';
  if (t.amenity === 'post_box') return 'postBox';
  if (t.advertising === 'column') return 'advertColumn';
  if (t.vending === 'public_transport_tickets' || t.amenity === 'vending_machine' && /ticket/.test(t.vending ?? '')) return 'ticketMachine';
  if (t.power === 'catenary_mast' || t.railway === 'catenary_mast') return 'catenaryPole';
  if (t.man_made === 'flagpole') return 'flagpole';
  if (t.shop === 'kiosk' || t.amenity === 'kiosk') return 'kiosk';
  if (t.emergency === 'fire_hydrant') return 'hydrant';
  return undefined;
}

const KEEP_TAGS = /^(name|ref|direction|support|lamp_type|lamp_mount|light:count|highway|crossing|railway|railway:signal:.*|traffic_signals|traffic_signals:direction|backrest|material|colour|memorial|artwork_type|subject|shelter|bench|bin|height|operator)$/;

/** Compass degrees / cardinal → yaw (0 = north, positive counter-clockwise from above). */
function directionYaw(v: string | undefined): number | undefined {
  if (!v) return undefined;
  const card: Record<string, number> = { N: 0, NNE: 22.5, NE: 45, ENE: 67.5, E: 90, ESE: 112.5, SE: 135, SSE: 157.5, S: 180, SSW: 202.5, SW: 225, WSW: 247.5, W: 270, WNW: 292.5, NW: 315, NNW: 337.5 };
  const d = card[v.toUpperCase()] ?? (/^\d+(\.\d+)?$/.test(v) ? Number(v) : undefined);
  if (d === undefined) return undefined;
  let yaw = (-d * Math.PI) / 180;
  while (yaw <= -Math.PI) yaw += 2 * Math.PI;
  return Math.round(yaw * 1000) / 1000;
}

export async function buildFurniture(ctx: Ctx): Promise<FurnitureData[]> {
  const { corridor: idx, frame, cfg } = ctx;
  // Node → (way tangent) lookup for signals with direction=forward/backward.
  const nodeWays = new Map<number, OsmWay[]>();
  for (const w of idx.ways.values()) {
    if (!w.tags?.highway && !w.tags?.railway) continue;
    for (const n of w.nodes) {
      const l = nodeWays.get(n);
      if (l) l.push(w);
      else nodeWays.set(n, [w]);
    }
  }
  const items: { kind: FurnitureData['kind']; p: Vec2; t: Tags; id: number }[] = [];
  for (const n of idx.nodes.values()) {
    const t = n.tags;
    if (!t) continue;
    const kind = furnitureKind(t);
    if (!kind) continue;
    const p = frame.toXZ(n.lat, n.lon);
    const td = ctx.trackDist.dist(p, cfg.corridor + 50);
    if (td > cfg.corridor) continue;
    // Railway signals belong to the main-line railway unless they stand beside our tram tracks.
    if (kind === 'tramSignal' && td > 8) continue;
    items.push({ kind, p, t, id: n.id });
  }
  const h = await ctx.elev.ground(items.map((i) => i.p), 'furniture');
  return items.map((it, k) => {
    const y = fixGround(ctx, it.p, h[k]);
    const f: FurnitureData = { kind: it.kind, pos: [r2(it.p[0]), r2(y - ctx.originAlt), r2(it.p[1])] };
    let yaw = directionYaw(it.t.direction ?? it.t['camera:direction']);
    const dirRel = it.t.direction ?? it.t['traffic_signals:direction'] ?? it.t['railway:signal:direction'];
    if (yaw === undefined && (dirRel === 'forward' || dirRel === 'backward')) {
      const w = nodeWays.get(it.id)?.[0];
      if (w) {
        const i = w.nodes.indexOf(it.id);
        const a = idx.nodes.get(w.nodes[Math.max(0, i - 1)]);
        const b = idx.nodes.get(w.nodes[Math.min(w.nodes.length - 1, i + 1)]);
        if (a && b && a !== b) {
          const pa = frame.toXZ(a.lat, a.lon);
          const pb = frame.toXZ(b.lat, b.lon);
          // Travel heading of the way; the signal faces oncoming traffic (opposite to travel).
          let dx = pb[0] - pa[0];
          let dz = pb[1] - pa[1];
          if (dirRel === 'backward') {
            dx = -dx;
            dz = -dz;
          }
          // Facing vector = −travel. yaw: 0 faces −Z; facing (fx, fz) → yaw = atan2(−fx, −fz).
          yaw = Math.round(Math.atan2(dx, dz) * 1000) / 1000;
        }
      }
    }
    if (yaw !== undefined) f.yaw = yaw;
    if (it.t.name) f.name = it.t.name;
    const tags: Record<string, string> = {};
    for (const [k, v] of Object.entries(it.t)) if (KEEP_TAGS.test(k) && k !== 'name') tags[k] = v;
    if (Object.keys(tags).length) f.tags = tags;
    return f;
  });
}

export { signedAreaCCW };
