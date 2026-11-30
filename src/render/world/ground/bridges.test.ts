import { describe, expect, it } from 'vitest';
import type { GroundModel } from '../../../world/ground.ts';
import type { RoadData } from '../../../world/schema.ts';
import { GeoBuilder } from './builder.ts';
import { buildBridgesAndTunnels } from './bridges.ts';
import { CLS } from './format.ts';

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
});
