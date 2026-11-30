import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../../../core/contracts.ts';
import { createTrackPath, makeStraightTrack } from '../../../core/track/index.ts';
import type { GroundModel } from '../../../world/ground.ts';
import { GeoBuilder } from './builder.ts';
import { buildTrackRetainingWalls, exposeRetainingWallGround } from './retainingWalls.ts';

function groundModel(drop: number, distance = 12): GroundModel {
  return {
    heightAt: () => 0,
    normalAt: (_x: number, _z: number, out: Vec3 = [0, 1, 0]) => out,
    terrainAt: (x) => (x < 0 ? -drop : 0),
    corridorDistance: () => distance,
  };
}

describe('buildTrackRetainingWalls', () => {
  it('exposes lower terrain beyond the flattened corridor where a retaining wall separates levels', () => {
    const ground = exposeRetainingWallGround(groundModel(0.8, 13));

    expect(ground.heightAt(-1, 0)).toBe(-0.8);
    expect(ground.heightAt(1, 0)).toBe(0);
    expect(exposeRetainingWallGround(groundModel(0.8)).heightAt(-1, 0)).toBe(0);
  });

  it('builds a wall only along the lower side of an elevated track', () => {
    const geometry = new GeoBuilder();
    const track = createTrackPath(makeStraightTrack(80));

    const spans = buildTrackRetainingWalls(geometry, [track], groundModel(0.8));

    expect(spans).toBeGreaterThan(0);
    expect(geometry.idx.length).toBe(spans * 18);
    expect(Math.max(...geometry.pos.filter((_, i) => i % 3 === 0))).toBeLessThan(0);
    expect(Math.min(...geometry.pos.filter((_, i) => i % 3 === 1))).toBe(-0.8);
  });

  it('omits a retaining wall where the height difference is too small', () => {
    const geometry = new GeoBuilder();
    const track = createTrackPath(makeStraightTrack(80));

    const spans = buildTrackRetainingWalls(geometry, [track], groundModel(0.2));

    expect(spans).toBe(0);
    expect(geometry.idx).toHaveLength(0);
  });
});
