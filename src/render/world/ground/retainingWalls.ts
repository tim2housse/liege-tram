import type { TrackPath } from '../../../core/track/index.ts';
import { BLEND, type GroundModel } from '../../../world/ground.ts';
import { GeoBuilder } from './builder.ts';
import { CLS } from './format.ts';

const WALL_THRESHOLD = 0.45;
const WALL_THICKNESS = 0.18;
const SAMPLE_STEP = 4;
const WALL_GROUND_BLEND = 0.15;

export function exposeRetainingWallGround(ground: GroundModel): GroundModel {
  return {
    ...ground,
    heightAt(x, z) {
      const height = ground.heightAt(x, z);
      const distance = ground.corridorDistance(x, z);
      if (distance <= BLEND.full || distance >= BLEND.end) return height;

      const terrain = ground.terrainAt(x, z);
      const drop = height - terrain;
      const t = Math.max(0, Math.min(1, (drop - WALL_THRESHOLD) / WALL_GROUND_BLEND));
      const blend = t * t * (3 - 2 * t);
      return height + (terrain - height) * blend;
    },
  };
}

interface WallPoint {
  x: number;
  z: number;
  nx: number;
  nz: number;
  bottom: number;
  top: number;
  s: number;
}

function wallPoint(track: TrackPath, s: number, side: number, ground: GroundModel): WallPoint | null {
  const sample = track.sample(s);
  const [x, , z] = sample.pos;
  const [tx, , tz] = sample.tangent;
  const length = Math.hypot(tx, tz) || 1;
  const nx = (tz / length) * side;
  const nz = (-tx / length) * side;
  const wx = x + nx * BLEND.full;
  const wz = z + nz * BLEND.full;
  if (ground.corridorDistance(wx, wz) < BLEND.full - 0.8) return null;

  const top = ground.heightAt(wx, wz);
  const bottom = ground.terrainAt(wx, wz);
  if (top - bottom < WALL_THRESHOLD) return null;
  return { x: wx, z: wz, nx, nz, bottom, top, s };
}

function addWallSpan(g: GeoBuilder, a: WallPoint, b: WallPoint): void {
  const half = WALL_THICKNESS / 2;
  const vertex = (p: WallPoint, side: number, y: number, nx = p.nx * side, ny = 0, nz = p.nz * side) =>
    g.v(p.x + p.nx * half * side, y, p.z + p.nz * half * side, nx, ny, nz, p.s, y, CLS.wall);

  const front = [vertex(a, 1, a.bottom), vertex(b, 1, b.bottom), vertex(b, 1, b.top), vertex(a, 1, a.top)];
  g.quad(front[0], front[1], front[2], front[3], a.nx, 0, a.nz);
  const back = [vertex(a, -1, a.bottom), vertex(b, -1, b.bottom), vertex(b, -1, b.top), vertex(a, -1, a.top)];
  g.quad(back[0], back[1], back[2], back[3], -a.nx, 0, -a.nz);

  const cap = [
    vertex(a, 1, a.top, 0, 1, 0), vertex(b, 1, b.top, 0, 1, 0),
    vertex(b, -1, b.top, 0, 1, 0), vertex(a, -1, a.top, 0, 1, 0),
  ];
  g.quad(cap[0], cap[1], cap[2], cap[3], 0, 1, 0);
}

export function buildTrackRetainingWalls(
  g: GeoBuilder,
  tracks: Iterable<TrackPath>,
  ground: GroundModel,
  keep: (x: number, z: number) => boolean = () => true,
): number {
  let spans = 0;
  for (const track of tracks) {
    for (const side of [-1, 1]) {
      let previous: WallPoint | null = null;
      const sampleCount = Math.ceil(track.length / SAMPLE_STEP);
      for (let i = 0; i <= sampleCount; i++) {
        const s = Math.min(track.length, i * SAMPLE_STEP);
        const current = wallPoint(track, s, side, ground);
        if (current && previous && keep(current.x, current.z) && keep(previous.x, previous.z)) {
          addWallSpan(g, previous, current);
          spans++;
        }
        previous = current && keep(current.x, current.z) ? current : null;
      }
    }
  }
  return spans;
}
