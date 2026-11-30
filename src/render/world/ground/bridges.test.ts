import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createTrackPath, type TrackPath } from '../../../core/track/index.ts';
import type { GroundModel } from '../../../world/ground.ts';
import { createGroundSampler } from '../../../world/ground.ts';
import type { RoadData, WorldData } from '../../../world/schema.ts';
import { DIM } from '../types.ts';
import { GeoBuilder } from './builder.ts';
import { buildBridgesAndTunnels } from './bridges.ts';
import { CLS } from './format.ts';

const hasWorldData = existsSync('public/data/world.json') && existsSync('public/data/terrain.bin');
const real = hasWorldData
  ? (() => {
      const world = JSON.parse(readFileSync('public/data/world.json', 'utf8')) as WorldData;
      const b = readFileSync('public/data/terrain.bin');
      const terrain = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
      const tracks = new Map<string, TrackPath>(world.tracks.map((t) => [t.id, createTrackPath(t)]));
      return { world, ground: createGroundSampler(world, terrain, tracks) };
    })()
  : null;

const ground: GroundModel = {
  heightAt: () => 0,
  normalAt: (_x, _z, out: [number, number, number] = [0, 1, 0]) => out,
  terrainAt: () => 0,
  corridorDistance: () => Infinity,
};

describe('bridge elevation', () => {
  it('uses the stored bridge profile above terrain and preserves its intermediate grade', () => {
    const road: RoadData = {
      id: 'raised-bridge',
      kind: 'residential',
      points: [[0, 10, 0], [10, 14, 0], [20, 12, 0]],
      width: 6,
      lanes: 1,
      oneway: false,
      bridge: true,
    };
    const geometry = new GeoBuilder();

    expect(buildBridgesAndTunnels(geometry, [road], ground, []).bridges).toBe(1);
    const deckY: number[] = [];
    for (let i = 0; i < geometry.count; i++) {
      if (geometry.surf[i * 4] === CLS.asphalt && Math.abs(geometry.pos[i * 3] - 10) < 1e-6) {
        deckY.push(geometry.pos[i * 3 + 1]);
      }
    }
    expect(deckY).toHaveLength(2);
    expect(deckY[0]).toBeCloseTo(14, 6);
    expect(deckY[1]).toBeCloseTo(14, 6);
  });

  it.skipIf(!real)('keeps the Pont des Modeleurs deck clear of the overhead wire', () => {
    const { world, ground } = real!;
    const bridge = world.roads.find((road) => road.id === 'w101048846');
    if (!bridge) throw new Error('Pont des Modeleurs bridge data is missing');

    let crossingIndex = 0;
    let crossingDistance = Infinity;
    for (let i = 0; i < bridge.points.length; i++) {
      const point = bridge.points[i];
      const distance = ground.corridorDistance(point[0], point[2]);
      if (distance < crossingDistance) {
        crossingIndex = i;
        crossingDistance = distance;
      }
    }

    const crossing = bridge.points[crossingIndex];
    let crossingS = 0;
    for (let i = 1; i <= crossingIndex; i++) {
      const a = bridge.points[i - 1], b = bridge.points[i];
      crossingS += Math.hypot(b[0] - a[0], b[2] - a[2]);
    }
    const middle = bridge.points[bridge.points.length >> 1];
    const geometry = new GeoBuilder();

    const built = buildBridgesAndTunnels(
      geometry,
      world.roads,
      ground,
      [],
      (x, z) => Math.hypot(x - middle[0], z - middle[2]) < 0.1,
    );
    expect(built.bridges).toBe(1);

    const underside: number[] = [];
    for (let i = 0; i < geometry.count; i++) {
      if (
        geometry.surf[i * 4] === CLS.bridge
        && geometry.nor[i * 3 + 1] === -1
        && Math.abs(geometry.pat[i * 2] - crossingS) < 1e-4
      ) underside.push(geometry.pos[i * 3 + 1]);
    }
    expect(underside.length).toBeGreaterThan(0);
    expect(Math.min(...underside)).toBeGreaterThanOrEqual(
      ground.heightAt(crossing[0], crossing[2]) + DIM.wireHeight + 0.39,
    );
  });
});
