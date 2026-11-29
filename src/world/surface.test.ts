import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import type { WorldData } from './schema.ts';
import { EMPTY_SURFACE, SURFACE, SURFACE_KERB, decodeSurface, finishedGround, gunzip } from './surface.ts';

const have = existsSync('public/data/surface.bin') && existsSync('public/data/world.json');
const real = have
  ? (() => {
      const b = gunzipSync(readFileSync('public/data/surface.bin'));
      const map = decodeSurface(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));
      const world = JSON.parse(readFileSync('public/data/world.json', 'utf8')) as WorldData;
      return { map, world };
    })()
  : null;

function stopS(world: WorldData, id: string): number {
  return world.stations.find((station) => station.id === id)!.platforms.find((platform) => platform.trackId === 'main-out')!.stopS;
}

function avroyS(world: WorldData): number {
  return (stopS(world, 'blonden') + stopS(world, 'charlemagne')) / 2;
}

/** Point at `d` metres to the right-hand normal (−tz, tx) of main-out at chainage s (~1 m spacing). */
function across(world: WorldData, s: number, d: number): [number, number] {
  const pts = world.tracks.find((t) => t.id === 'main-out')!.points;
  const i = Math.round(s);
  const p = pts[i], q = pts[i + 5];
  const tx = q[0] - p[0], tz = q[2] - p[2];
  const L = Math.hypot(tx, tz);
  return [p[0] + (-tz / L) * d, p[2] + (tx / L) * d];
}

describe.skipIf(!real)('surface map on the real data', () => {
  const { map, world } = real!;

  it('Boulevard d’Avroy: carriageway at ground level, raised pavement beyond it', () => {
    const s = avroyS(world);
    const [cx, cz] = across(world, s, 8);
    expect(map.classAt(cx, cz)).toBe(SURFACE.carriageway);
    expect(map.offsetAt(cx, cz)).toBe(0);
    expect(map.isDrivable(cx, cz)).toBe(true);
    expect(map.isWalkable(cx, cz)).toBe(false);
    const [px, pz] = across(world, s, 12);
    expect(map.classAt(px, pz)).toBe(SURFACE.pavement);
    expect(map.offsetAt(px, pz)).toBeCloseTo(SURFACE_KERB, 6);
    expect(map.isWalkable(px, pz)).toBe(true);
    expect(map.isDrivable(px, pz)).toBe(false);
  });

  it('the track strip is track, not walkable, at ground level', () => {
    const [x, z] = across(world, avroyS(world), 0);
    expect(map.classAt(x, z)).toBe(SURFACE.track);
    expect(map.offsetAt(x, z)).toBe(0);
    expect(map.isWalkable(x, z)).toBe(false);
  });

  it('the Guillemins esplanade is a pedestrian area at ground level', () => {
    const [x, z] = across(world, stopS(world, 'gare-des-guillemins'), -8);
    expect(map.classAt(x, z)).toBe(SURFACE.pedestrian);
    expect(map.offsetAt(x, z)).toBe(0);
    expect(map.isWalkable(x, z)).toBe(true);
  });

  it('defaults outside the raster', () => {
    expect(map.classAt(-1800, -3900)).toBe(SURFACE.unknown);
    expect(map.offsetAt(-1800, -3900)).toBe(0);
    expect(map.isWalkable(-1800, -3900)).toBe(true);
    expect(map.isDrivable(-1800, -3900)).toBe(false);
    expect(map.classAt(1e6, -1e6)).toBe(SURFACE.unknown);
  });

  it('raised cells exist and are pavement or cycle tracks only', () => {
    const pts = world.tracks.find((t) => t.id === 'main-out')!.points;
    const s = Math.round(avroyS(world));
    const p = pts[s - 200], q = pts[s + 200];
    const minX = Math.min(p[0], q[0]) - 150, maxX = Math.max(p[0], q[0]) + 150;
    const minZ = Math.min(p[2], q[2]) - 150, maxZ = Math.max(p[2], q[2]) + 150;
    let raised = 0;
    for (let z = minZ; z < maxZ; z += 1.3)
      for (let x = minX; x < maxX; x += 1.3)
        if (map.offsetAt(x, z) > 0) {
          raised++;
          expect([SURFACE.pavement, SURFACE.cycle]).toContain(map.classAt(x, z));
        }
    expect(raised).toBeGreaterThan(1000);
  });

  it('finishedGround adds the offset to heightAt and passes the rest through', () => {
    const g = { heightAt: (_x: number, _z: number) => 10, normalAt: () => [0, 1, 0] };
    const f = finishedGround(g, map);
    const [px, pz] = across(world, avroyS(world), 12);
    expect(f.heightAt(px, pz)).toBeCloseTo(10 + SURFACE_KERB, 6);
    expect(f.normalAt).toBe(g.normalAt);
    expect(finishedGround(g, undefined)).toBe(g);
  });
});

describe('surface map helpers', () => {
  it('EMPTY_SURFACE is ground level everywhere', () => {
    expect(EMPTY_SURFACE.offsetAt(0, 0)).toBe(0);
    expect(EMPTY_SURFACE.classAt(0, 0)).toBe(SURFACE.unknown);
  });
  it.skipIf(!have)('gunzip (DecompressionStream) matches zlib', async () => {
    const raw = readFileSync('public/data/surface.bin');
    const a = new Uint8Array(await gunzip(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)));
    const b = gunzipSync(raw);
    expect(a.length).toBe(b.length);
    expect(Buffer.compare(Buffer.from(a), b)).toBe(0);
  });
});
