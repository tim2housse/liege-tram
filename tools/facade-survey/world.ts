/**
 * Shared loading for the façade survey tools: the committed world data analysed with the SAME code as the renderer
 * (`prepareAll`), so building ids, edge indices, street-front classification and the current procedural style are
 * exactly what the game draws.
 */
import { readFileSync } from 'node:fs';
import { createTrackPath, type TrackPath } from '../../src/core/track/index.ts';
import { prepareAll, type Prepared } from '../../src/render/world/buildings/prep.ts';
import { createGroundSampler, type GroundModel } from '../../src/world/ground.ts';
import type { WorldData } from '../../src/world/schema.ts';
import { LocalFrame } from '../pipeline/geo.ts';

export const CACHE = 'tools/facade-survey/.cache';
/** Same value as DETAIL_DIST in src/render/world/buildings/index.ts. */
export const DETAIL_DIST = 75;

export interface SurveyWorld {
  world: WorldData;
  ground: GroundModel;
  track: TrackPath;
  tracks: TrackPath[];
  preps: Prepared[];
  frame: LocalFrame;
}

export function loadSurveyWorld(dir = 'public/data'): SurveyWorld {
  const world = JSON.parse(readFileSync(`${dir}/world.json`, 'utf8')) as WorldData;
  const buf = readFileSync(`${dir}/${world.terrain.file}`);
  const terrain = new Float32Array(buf.buffer, buf.byteOffset, world.terrain.cols * world.terrain.rows);
  const tracks = world.tracks.map((t) => createTrackPath(t));
  const ground = createGroundSampler(world, terrain, tracks);
  const track = tracks.find((t) => t.id === 'main-out') ?? tracks[0];
  const guilleminsS = world.stations.find((s) => s.id === 'gare-des-guillemins')?.platforms.find((p) => p.trackId === 'main-out')?.stopS;
  if (guilleminsS === undefined) throw new Error('facade survey: Gare des Guillemins is missing from world stations');
  const preps = prepareAll({ buildings: world.buildings, roads: world.roads, areas: world.areas, ground, track, guilleminsS, detailDist: DETAIL_DIST, superTiles: 4 });
  return { world, ground, track, tracks, preps, frame: new LocalFrame(world.meta.origin.lat, world.meta.origin.lon) };
}
