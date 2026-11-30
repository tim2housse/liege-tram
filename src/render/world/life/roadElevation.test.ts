import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createTrackPath, type TrackPath } from '../../../core/track/index.ts';
import { createGroundSampler } from '../../../world/ground.ts';
import type { RoadData, WorldData } from '../../../world/schema.ts';
import { RoadElevationSampler } from './roadElevation.ts';

const hasWorldData = existsSync('public/data/world.json') && existsSync('public/data/terrain.bin');
const real = hasWorldData
  ? (() => {
      const world = JSON.parse(readFileSync('public/data/world.json', 'utf8')) as WorldData;
      const bytes = readFileSync('public/data/terrain.bin');
      const terrain = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      const tracks = new Map<string, TrackPath>(world.tracks.map((track) => [track.id, createTrackPath(track)]));
      return { world, ground: createGroundSampler(world, terrain, tracks), tracks };
    })()
  : null;

const flatGround = { heightAt: () => 0 };

const elevatedRoad: RoadData = {
  id: 'raised-road',
  kind: 'residential',
  points: [[-10, 8, 0], [10, 12, 0]],
  width: 6,
  lanes: 2,
  oneway: false,
  bridge: true,
  layer: 1,
};

const untaggedElevatedRoad: RoadData = {
  ...elevatedRoad,
  id: 'untagged-elevated-road',
  bridge: false,
  layer: undefined,
};

describe('road elevation rendering', () => {
  it('keeps vehicles on an elevated bridge deck instead of placing them on terrain', () => {
    const surface = new RoadElevationSampler([elevatedRoad], flatGround);

    expect(surface.heightAt(0, 1, Math.PI / 2, 0)).toBeCloseTo(10, 6);
  });

  it('does not lift traffic crossing underneath a bridge in the other direction', () => {
    const surface = new RoadElevationSampler([elevatedRoad], flatGround);

    expect(surface.heightAt(0, 1, 0, 2)).toBe(2);
  });

  it('recognizes an elevated road from its profile even when OSM has no bridge or layer tag', () => {
    const surface = new RoadElevationSampler([untaggedElevatedRoad], flatGround);

    expect(surface.heightAt(0, 1, Math.PI / 2, 0)).toBeCloseTo(10, 6);
    expect(surface.heightAt(0, 1, 0, 2)).toBe(2);
  });

  it.skipIf(!real)('keeps vehicles on the untagged service road above the tram cutting near Général Leman', () => {
    const { world, ground, tracks } = real!;
    const road = world.roads.find((item) => item.id === 'w1159903874');
    const track = tracks.get('main-out');
    if (road === undefined || track === undefined) throw new Error('Mapped service road or main-out track is missing');

    const tram = track.sample(2855).pos;
    let bestDistance = Infinity;
    let x = 0, z = 0, y = 0, yaw = 0;
    for (let i = 1; i < road.points.length; i++) {
      const a = road.points[i - 1], b = road.points[i];
      const dx = b[0] - a[0], dz = b[2] - a[2];
      const t = Math.max(0, Math.min(1, ((tram[0] - a[0]) * dx + (tram[2] - a[2]) * dz) / (dx * dx + dz * dz || 1)));
      const px = a[0] + dx * t, pz = a[2] + dz * t;
      const distance = Math.hypot(tram[0] - px, tram[2] - pz);
      if (distance >= bestDistance) continue;
      bestDistance = distance;
      x = px;
      z = pz;
      y = a[1] + (b[1] - a[1]) * t;
      yaw = Math.atan2(-dx, -dz);
    }

    const fallback = ground.heightAt(x, z);
    const surface = new RoadElevationSampler(world.roads, ground);
    expect(road.bridge).toBeFalsy();
    expect(road.layer).toBeUndefined();
    expect(bestDistance).toBeLessThan(3);
    expect(y - fallback).toBeGreaterThan(2);
    expect(surface.heightAt(x, z, yaw, fallback)).toBeCloseTo(y, 1);
    expect(surface.heightAt(x, z, yaw + Math.PI / 2, fallback)).toBe(fallback);
  });
});
