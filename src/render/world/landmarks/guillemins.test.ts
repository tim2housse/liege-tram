import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { WorldData } from '../../../world/schema.ts';
import { guilleminsCentre } from './guillemins.ts';

const world = JSON.parse(readFileSync('public/data/world.json', 'utf8')) as WorldData;

describe('Guillemins landmark placement', () => {
  it('anchors the hand-built station beside its OSM outline in the generated world frame', () => {
    const outline = world.landmarks.find((landmark) => landmark.id === 'lm-w43683048');
    if (!outline) throw new Error('Missing OSM outline landmark for Liège-Guillemins');

    const [x, z] = guilleminsCentre(world);
    expect(Math.hypot(x - outline.pos[0], z - outline.pos[2])).toBeLessThan(60);
  });
});
