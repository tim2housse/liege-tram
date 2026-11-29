/**
 * Offline data pipeline: OSM (Overpass) + Walloon LiDAR → public/data/world.json (+ terrain.bin, ortho.jpg,
 * line.json, debug*.svg).
 *
 *   node tools/pipeline/build.ts [--from="Général Leman"] [--to="Place Saint-Lambert"] [--corridor=500]
 *                                [--skyline=1500] [--runout=200] [--terrain-cell=20] [--ortho=false] ...
 *
 * Every network response is cached under tools/pipeline/.cache/, so reruns are offline and deterministic.
 */
import { mkdirSync, statSync } from 'node:fs';
import { writeAtomic } from './fetch.ts';
import { join, resolve } from 'node:path';
import type { Vec2 } from '../../src/core/contracts.ts';
import type { LandmarkData, WorldData } from '../../src/world/schema.ts';
import { buildBuildings } from './buildings.ts';
import { parseArgs } from './config.ts';
import type { Ctx } from './context.ts';
import { fetchCorridor, fetchSkyline, llBox } from './corridor.ts';
import { writeDebugSvgs } from './debugsvg.ts';
import { Elevation } from './elev.ts';
import { bboxOf, PolylineDistance, r2 } from './geom.ts';
import { buildLineOverview } from './lineview.ts';
import { buildSegment, fetchLine } from './routes.ts';
import { buildAreas, buildFurniture, buildRoads } from './streets.ts';
import { buildTerrain, fetchOrtho, fillTramWorks, writeTerrain } from './terrain.ts';
import { buildCrossings, buildStations, buildTrackData, railProfiles, refineSpeedLimits } from './trackattrs.ts';
import { minRadius } from './tracks.ts';
import { buildTrees } from './trees.ts';

const t0 = Date.now();
const step = (s: string) => console.log(`\n[${((Date.now() - t0) / 1000).toFixed(0)} s] ${s}`);

const cfg = parseArgs(process.argv.slice(2));
const outDir = resolve(import.meta.dirname, '../..', cfg.outDir);
mkdirSync(outDir, { recursive: true });
console.log(`segment: ${cfg.from} → ${cfg.to}, corridor ${cfg.corridor} m, skyline ${cfg.skyline} m`);

step('line routes (Overpass)');
const lineIdx = await fetchLine(cfg);

step('track alignment');
const seg = buildSegment(lineIdx, cfg);
const { frame } = seg;
for (const t of [seg.out, seg.in]) {
  const mr = minRadius(t.pts);
  console.log(`  ${t.id}: ${t.cum[t.cum.length - 1].toFixed(1)} m, ${t.pts.length} pts, min radius ${mr.r.toFixed(1)} m at s=${mr.i}`);
}

step('elevation services');
const elev = new Elevation(frame, cfg.lidarConcurrency);
await elev.init();
const originAlt = r2((await elev.ground([[0, 0]]))[0]);
console.log(`  origin ${seg.origin.lat}, ${seg.origin.lon}, alt ${originAlt} m (TAW) — LiDAR ${elev.lidar ? 'OK' : 'UNAVAILABLE'}`);

const trackLines = [seg.out.pts, seg.in.pts];
const tb = bboxOf(trackLines.flat());

step('terrain');
const trackDist = new PolylineDistance(trackLines);
const grid = await buildTerrain(cfg, elev, tb);

step('corridor OSM (Overpass)');
const corridor = await fetchCorridor(llBox(frame, trackLines.flat(), cfg.corridor + 60));
console.log(`  ${corridor.nodes.size} nodes, ${corridor.ways.size} ways, ${corridor.rels.size} relations`);
const skyline = await fetchSkyline(llBox(frame, trackLines.flat(), cfg.skyline + 20));
console.log(`  skyline: ${skyline.ways.size} ways, ${skyline.rels.size} relations`);

const attribution = new Set<string>([
  '© OpenStreetMap contributors (ODbL), via Overpass API',
  elev.lidar
    ? 'Relief de la Wallonie — MNT/MNS 2021-2022 (LiDAR 0.5 m) © SPW, Géoportail de la Wallonie'
    : 'Terrain Tiles (Mapzen terrarium) on AWS Open Data',
]);
const ctx: Ctx = {
  cfg,
  frame,
  elev,
  originAlt,
  trackLines,
  trackDist,
  grid,
  corridor,
  bbox: { minX: r2(tb.minX - cfg.corridor), minZ: r2(tb.minZ - cfg.corridor), maxX: r2(tb.maxX + cfg.corridor), maxZ: r2(tb.maxZ + cfg.corridor) },
  attribution,
};

step('rail profiles, tram-works pit filling');
const rails = await railProfiles(ctx, seg.out, seg.in, lineIdx);
{
  // Nearest rail point (both tracks, every 4 m) → rail level reference for the terrain grid.
  const railPts: { x: number; z: number; y: number }[] = [];
  for (const [t, ys] of [[seg.out, rails.out], [seg.in, rails.in]] as const)
    for (let i = 0; i < t.pts.length; i += 4) railPts.push({ x: t.pts[i][0], z: t.pts[i][1], y: ys[i] });
  fillTramWorks(grid, (p) => {
    let best = Infinity;
    let y = 0;
    for (const q of railPts) {
      const d = (q.x - p[0]) ** 2 + (q.z - p[1]) ** 2;
      if (d < best) {
        best = d;
        y = q.y;
      }
    }
    return { y, d: Math.sqrt(best) };
  });
}

step('roads, areas, furniture');
const roads = await buildRoads(ctx);
const areas = buildAreas(ctx);
let furniture = await buildFurniture(ctx);
console.log(`  ${roads.length} roads, ${areas.length} areas, ${furniture.length} furniture`);

step('buildings (LiDAR heights)');
const { buildings, landmarks } = await buildBuildings(ctx, skyline);

step('trees');
const { trees, stats: treeStats } = await buildTrees(ctx, buildings);
console.log(`  ${trees.length} trees`, treeStats);

step('track attributes, stations, crossings');
const tracks = [await buildTrackData(ctx, seg.out, lineIdx, roads, rails.out), await buildTrackData(ctx, seg.in, lineIdx, roads, rails.in)];
refineSpeedLimits(tracks);
const stations = buildStations(ctx, lineIdx, tracks, cfg.from, cfg.to);
const crossings = buildCrossings(ctx, tracks, roads);

// Catenary poles only where there is overhead wire.
furniture = furniture.filter((f) => {
  if (f.kind !== 'catenaryPole') return true;
  const p: Vec2 = [f.pos[0], f.pos[2]];
  return tracks.some((t) => {
    let best = Infinity;
    let bs = 0;
    t.seg.pts.forEach((q, i) => {
      const d = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (d < best) {
        best = d;
        bs = t.seg.cum[i];
      }
    });
    return best < 15 && (t.data.catenary ?? []).some((r) => bs >= r.s0 - 5 && bs <= r.s1 + 5);
  });
});

// Non-building landmarks (monuments, statues, fountains, churches mapped as nodes) with wikidata.
const lmIds = new Set(landmarks.map((l) => l.wikidata).filter(Boolean));
for (const n of corridor.nodes.values()) {
  const t = n.tags;
  if (!t?.wikidata || !t.name || lmIds.has(t.wikidata)) continue;
  if (!(t.historic || t.tourism === 'artwork' || t.tourism === 'attraction' || t.amenity === 'place_of_worship' || t.amenity === 'theatre' || t.amenity === 'fountain' || t.man_made)) continue;
  const p = frame.toXZ(n.lat, n.lon);
  if (ctx.trackDist.dist(p, cfg.corridor + 50) > cfg.corridor) continue;
  const lm: LandmarkData = {
    id: `lm-n${n.id}`,
    name: t.name,
    kind: t.historic ?? t.tourism ?? t.amenity ?? t.man_made ?? 'monument',
    pos: [r2(p[0]), r2(grid.at(p[0], p[1]) - originAlt), r2(p[1])],
    wikidata: t.wikidata,
  };
  const alt = (t.alt_name ?? t.official_name)?.split(';')[0];
  if (alt && alt !== t.name) lm.altName = alt;
  landmarks.push(lm);
  lmIds.add(t.wikidata);
}

step('terrain output');
const terrain = writeTerrain(grid, originAlt, outDir);
if (cfg.ortho) {
  const o = await fetchOrtho(cfg, frame, grid, outDir);
  if (o) {
    terrain.orthophoto = o;
    attribution.add(`Orthophotos ${cfg.orthoService.replace('IMAGERIE/', '')} © SPW, Géoportail de la Wallonie`);
  }
}

const world: WorldData = {
  meta: {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    origin: { lat: seg.origin.lat, lon: seg.origin.lon, alt: originAlt },
    segment: { from: cfg.from, to: cfg.to },
    bbox: ctx.bbox,
    attribution: [...attribution],
  },
  tracks: tracks.map((t) => t.data),
  stations,
  buildings,
  roads: roads.map(({ xz, tags, wayId, ...r }) => r),
  areas,
  trees,
  furniture,
  crossings,
  landmarks,
  terrain,
};
const file = join(outDir, 'world.json');
writeAtomic(file, JSON.stringify(world));
console.log(`\nwrote ${file} (${(statSync(file).size / 1e6).toFixed(2)} MB)`);

const segNames = stations.map((s) => s.name);
const line = buildLineOverview(lineIdx, frame, cfg.lineRelations, world.meta.origin, cfg.from, cfg.to, segNames);
writeAtomic(join(outDir, 'line.json'), JSON.stringify(line));
console.log(`wrote line.json (${line.stations.length} stations, ${line.routes.length} routes)`);

writeDebugSvgs(world, outDir);
console.log(`wrote debug SVGs`);
console.log(`LiDAR: DTM ${JSON.stringify(elev.dtm.stats)}, DSM ${JSON.stringify(elev.dsm.stats)}`);
step('done — run `node tools/pipeline/validate.ts` for checks and statistics');
