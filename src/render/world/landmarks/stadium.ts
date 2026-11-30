/**
 * Stade Maurice-Dufrasne at Sclessin: a standalone bowl, not generic building shells.
 * The OSM stand footprints and pitch determine its position, orientation and overall size.
 */
import type { Vec2 } from '../../../core/contracts.ts';
import { STANDARD_STADIUM_BUILDING_IDS } from '../landmark-ids.ts';
import { Batch, type BuildEnv, type Landmark } from './common.ts';
import { masKind, MAS } from './materials.ts';
import { Mesher } from './mesher.ts';

function centre(points: Vec2[]): Vec2 {
  let x = 0, z = 0;
  for (const p of points) {
    x += p[0] / points.length;
    z += p[1] / points.length;
  }
  return [x, z];
}

function stadiumRing(cx: number, cz: number, ux: number, uz: number, vx: number, vz: number, rx: number, rz: number, power: number, segments: number): Vec2[] {
  const points: Vec2[] = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const c = Math.sign(Math.cos(a)) * Math.pow(Math.abs(Math.cos(a)), 2 / power);
    const s = Math.sign(Math.sin(a)) * Math.pow(Math.abs(Math.sin(a)), 2 / power);
    points.push([cx + ux * rx * c + vx * rz * s, cz + uz * rx * c + vz * rz * s]);
  }
  return points;
}

function ringSurface(m: Mesher, inner: Vec2[], outer: Vec2[], yInner: number, yOuter: number): void {
  for (let i = 0; i < inner.length; i++) {
    const j = (i + 1) % inner.length;
    m.quad(
      [inner[i][0], yInner, inner[i][1]],
      [outer[i][0], yOuter, outer[i][1]],
      [outer[j][0], yOuter, outer[j][1]],
      [inner[j][0], yInner, inner[j][1]],
      1,
      true,
    );
  }
}

function facadeBand(m: Mesher, ring: Vec2[], groundY: number[], bottom: number, top: number): void {
  for (let i = 0; i < ring.length; i++) {
    const j = (i + 1) % ring.length;
    m.quad(
      [ring[i][0], groundY[i] + bottom, ring[i][1]],
      [ring[j][0], groundY[j] + bottom, ring[j][1]],
      [ring[j][0], groundY[j] + top, ring[j][1]],
      [ring[i][0], groundY[i] + top, ring[i][1]],
      1,
      true,
    );
  }
}

function riser(m: Mesher, ring: Vec2[], bottom: number, top: number): void {
  for (let i = 0; i < ring.length; i++) {
    const j = (i + 1) % ring.length;
    m.quad(
      [ring[i][0], bottom, ring[i][1]],
      [ring[j][0], bottom, ring[j][1]],
      [ring[j][0], top, ring[j][1]],
      [ring[i][0], top, ring[i][1]],
      1,
      true,
    );
  }
}

export function buildStandardStadium(env: BuildEnv): Landmark | null {
  const { ground, mats, world, cheap } = env;
  const stands = world.buildings.filter((b) => STANDARD_STADIUM_BUILDING_IDS.has(b.id));
  if (!stands.length) return null;
  if (stands.length !== STANDARD_STADIUM_BUILDING_IDS.size) throw new Error('Stade Maurice-Dufrasne is missing a mapped stand');

  const standPoints = stands.flatMap((b) => b.footprint);
  const roughCentre = centre(standPoints);
  let pitch: (typeof world.areas)[number] | undefined;
  let pitchDistance = Infinity;
  for (const area of world.areas) {
    if (area.kind !== 'pitch') continue;
    const c = centre(area.polygon);
    const d = Math.hypot(c[0] - roughCentre[0], c[1] - roughCentre[1]);
    if (d < pitchDistance) {
      pitch = area;
      pitchDistance = d;
    }
  }
  if (!pitch) throw new Error('Stade Maurice-Dufrasne pitch is missing from world data');

  const [cx, cz] = centre(pitch.polygon);
  const p0 = pitch.polygon[0], p1 = pitch.polygon[1], p2 = pitch.polygon[2];
  const uw = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  if (uw < 1 || pitch.polygon.length < 4) throw new Error('Stade Maurice-Dufrasne pitch geometry is invalid');
  const ux = (p1[0] - p0[0]) / uw, uz = (p1[1] - p0[1]) / uw;
  let vx = -uz, vz = ux;
  if ((p2[0] - p1[0]) * vx + (p2[1] - p1[1]) * vz < 0) {
    vx = -vx;
    vz = -vz;
  }
  const project = (p: Vec2): Vec2 => [(p[0] - cx) * ux + (p[1] - cz) * uz, (p[0] - cx) * vx + (p[1] - cz) * vz];
  const pitchLocal = pitch.polygon.map(project);
  const standLocal = standPoints.map(project);
  const halfWidth = Math.max(...pitchLocal.map((p) => Math.abs(p[0])));
  const halfLength = Math.max(...pitchLocal.map((p) => Math.abs(p[1])));
  const radiusX = Math.max(...standLocal.map((p) => Math.abs(p[0])), halfWidth * 1.8) + 2;
  const radiusZ = Math.max(...standLocal.map((p) => Math.abs(p[1])), halfLength * 1.7) + 2;
  const height = Math.max(...stands.map((b) => b.height));
  const baseY = ground.heightAt(cx, cz);
  const segments = cheap ? 32 : 64;
  const outer = stadiumRing(cx, cz, ux, uz, vx, vz, radiusX, radiusZ, 5, segments);
  const outerGround = outer.map((p) => ground.heightAt(p[0], p[1]));
  const roofY = baseY + height;
  const batch = new Batch();

  const shell = batch.get(mats.masonry);
  shell.color(0x55595b, masKind(MAS.concrete));
  facadeBand(shell, outer, outerGround, 0, 3.2);
  let level = 3.2;
  while (level < height - 2.5) {
    const glass0 = level + 2.8;
    const glass1 = Math.min(level + 3.65, height - 2.2);
    shell.color(0xd71920, masKind(MAS.render));
    facadeBand(shell, outer, outerGround, level, glass0);
    if (glass1 > glass0) {
      const windows = batch.get(mats.windows);
      windows.color(0x26323b, 0.12);
      facadeBand(windows, outer, outerGround, glass0, glass1);
    }
    shell.color(0xd71920, masKind(MAS.render));
    facadeBand(shell, outer, outerGround, glass1, Math.min(level + 4.0, height - 2.2));
    level += 4.0;
  }
  shell.color(0xc9c9c4, masKind(MAS.concrete));
  facadeBand(shell, outer, outerGround, height - 2.2, height - 1.8);

  const rows = cheap ? 14 : 18;
  const seatInnerX = Math.min(halfWidth * 1.42, radiusX * 0.7);
  const seatInnerZ = Math.min(halfLength * 1.42, radiusZ * 0.7);
  const seatOuterX = radiusX * 0.98;
  const seatOuterZ = radiusZ * 0.98;
  const firstSeatY = baseY + 1.6;
  const lastSeatY = baseY + height - 7;
  const rise = (lastSeatY - firstSeatY) / rows;
  const seats = batch.get(mats.masonry);
  const seatColours = [0xd71920, 0x9e1721, 0xcac7c0, 0x36393b];
  for (let row = 0; row < rows; row++) {
    const t0 = row / rows, t1 = (row + 1) / rows;
    const power0 = 2.4 + t0 * 2.6, power1 = 2.4 + t1 * 2.6;
    const inner = stadiumRing(cx, cz, ux, uz, vx, vz, seatInnerX + (seatOuterX - seatInnerX) * t0, seatInnerZ + (seatOuterZ - seatInnerZ) * t0, power0, segments);
    const outerRow = stadiumRing(cx, cz, ux, uz, vx, vz, seatInnerX + (seatOuterX - seatInnerX) * t1, seatInnerZ + (seatOuterZ - seatInnerZ) * t1, power1, segments);
    const y0 = firstSeatY + row * rise;
    const y1 = y0 + rise;
    const concrete = row % 4 === 2;
    seats.color(seatColours[row % seatColours.length], masKind(concrete ? MAS.concrete : MAS.render));
    ringSurface(seats, inner, outerRow, y0, y1);
    seats.color(0x45484a, masKind(MAS.concrete));
    riser(seats, outerRow, y0, y1);
  }

  const steel = batch.get(mats.steel);
  const canopyInner = stadiumRing(cx, cz, ux, uz, vx, vz, radiusX * 0.68, radiusZ * 0.68, 5, segments);
  steel.color(0xc8cccf, 0.18);
  ringSurface(steel, canopyInner, outer, roofY, roofY);
  const beamStep = Math.max(2, Math.floor(segments / (cheap ? 8 : 16)));
  steel.color(0xe5e4de, 0.35);
  for (let i = 0; i < segments; i += beamStep) {
    const a = canopyInner[i], b = outer[i];
    const mid: Vec2 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    steel.limb(
      [[a[0], roofY - 1.3, a[1]], [mid[0], roofY - 0.65, mid[1]], [b[0], roofY - 0.1, b[1]]],
      0.2,
      0.1,
      cheap ? 5 : 7,
    );
  }

  for (const i of [Math.floor(segments / 8), Math.floor(3 * segments / 8), Math.floor(5 * segments / 8), Math.floor(7 * segments / 8)]) {
    const p = outer[i];
    steel.limb([[p[0], roofY - 0.5, p[1]], [p[0], roofY + 7, p[1]]], 0.16, 0.1, cheap ? 5 : 7);
    steel.limb([[p[0] - ux * 1.4, roofY + 6.5, p[1] - uz * 1.4], [p[0] + ux * 1.4, roofY + 6.5, p[1] + uz * 1.4]], 0.08, 0.08, cheap ? 5 : 7);
  }

  const near = batch.build('stade-maurice-dufrasne', { cast: env.shadows, receive: env.shadows, noCast: new Set([mats.windows]) });
  return {
    name: 'stade-maurice-dufrasne',
    center: [cx, baseY + height / 2, cz],
    near,
    far: null,
    farFrom: Infinity,
    hideFrom: cheap ? 1200 : 2200,
  };
}
