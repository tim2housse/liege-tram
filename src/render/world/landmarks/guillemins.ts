/**
 * Gare de Liège-Guillemins (Santiago Calatrava, 2009), modelled from photographs (Commons: "Exterior of
 * Liège-Guillemins train station", aerial from Cointe) and placed on the OSM roof outline (w43683048).
 *
 * The vault is a family of 39 transverse steel ribs (one every 5.26 m over 200 m of the station axis). Each rib, in
 * its own vertical plane across the tracks, is
 *     hill-side brim tip  →  hill knee  →  arched vault over the platforms (crest ≈ 35 m)  →  city knee  →  city brim tip
 * The brims are cantilevered wings rising outwards (the "casquettes"), the knees are the two long low arches seen
 * from the esplanade (the "lower arch" under the visor). The height of every control line follows the longitudinal
 * arch e(t) (cos), so the ends come down low and the wing tips nearly touch the ground at the four corners. The plan
 * outline (lens shaped, 160 m wide at mid-length) is fitted to the OSM outline. Glazing covers the whole top surface.
 * Below: the white concrete undercroft (hall glazing, fascia, monumental stairs) and the raised track deck with five
 * platforms, plus the five long platform canopies running south-east out of the vault.
 */
import { Group } from 'three';
import { Batch, clamp, lerp, type BuildEnv, type Landmark } from './common.ts';
import { masKind, MAS } from './materials.ts';
import type { Mesher, V3 } from './mesher.ts';
import type { WorldData } from '../../../world/schema.ts';

// station frame: t along the tracks (south-east positive), n across (city side / north-east positive)
const TX0 = 0.666, TZ0 = 0.746;
const TL = Math.hypot(TX0, TZ0);
const TX = TX0 / TL, TZ = TZ0 / TL;
const NX = TZ, NZ = -TX;
// Preserve the original hand-fit: the model origin is west and north of the OSM roof centroid.
const OSM_ALIGNMENT = { dx: -34.57, dz: -33.91 };

const RIBS = 39;
const HALF = 100;
const SPACING = (2 * HALF) / (RIBS - 1);
/** Platform centre lines (n) and their south-east canopy ends (t), from the OSM outline. */
const PLATFORMS: [number, number][] = [[-36, 258], [-21.2, 258], [-7.5, 306], [7.3, 306], [22.2, 308]];

export function buildGuillemins(env: BuildEnv): Landmark {
  const { ground, mats, cheap } = env;
  const [cx, cz] = guilleminsCentre(env.world);
  const W = (t: number, n: number, y: number): V3 => [cx + TX * t + NX * n, y, cz + TZ * t + NZ * n];
  const gh = (t: number, n: number) => ground.heightAt(cx + TX * t + NX * n, cz + TZ * t + NZ * n);
  const y0 = gh(0, 95); // esplanade level in front of the station
  const yD = y0 + 5.0; // track deck (rail level)

  // ───── control lines
  const eS = (t: number, k: number) => Math.max(0, Math.cos((Math.PI / 2) * Math.pow(Math.min(1, Math.abs(t) / 108), k)));
  const e = (t: number) => eS(t, 1.3);
  const eT = (t: number) => eS(t, 1.8); // the wing tips stay high longer and drop near the corners
  const nC = (t: number) => 38 + 47 * Math.pow(Math.max(0, Math.cos(((Math.PI / 2) * (t - 4)) / 106)), 1.3);
  const nH = (t: number) => -(36 + 37 * Math.pow(Math.max(0, Math.cos(((Math.PI / 2) * (t - 3)) / 105)), 1.6));
  const nKc = (t: number) => 0.5 * nC(t);
  const nKh = (t: number) => 0.6 * nH(t);
  const yCr = (t: number) => y0 + 11 + 24 * Math.pow(e(t), 0.85);
  const yKc = (t: number) => y0 + 9 + 13 * e(t);
  const yTc = (t: number) => y0 + 5 + 26 * eT(t);
  const yKh = (t: number) => y0 + 14 + 16 * e(t); // hill-side ridge arch
  const yTh = (t: number) => Math.max(y0 + 14 + 5 * e(t), gh(t, nH(t)) + 7); // low eave along the hill road

  const Kb = cheap ? 6 : 12; // segments per brim
  const Kv = cheap ? 12 : 26; // segments over the vault
  const J = 2 * Kb + Kv;

  interface RibPt { n: number; y: number; d: number; zone: 0 | 1 | 2 }
  const ribPoint = (t: number, j: number): RibPt => {
    let n: number, y: number, d: number;
    let zone: 0 | 1 | 2;
    if (j <= Kb) {
      const s = 1 - j / Kb;
      n = lerp(nKh(t), nH(t), s);
      y = yKh(t) + (yTh(t) - yKh(t)) * Math.pow(s, 1.6);
      d = lerp(1.6, 0.5, s);
      zone = 0;
    } else if (j <= Kb + Kv) {
      const s = (j - Kb) / Kv;
      n = lerp(nKh(t), nKc(t), s);
      const B = yCr(t) - 0.5 * (yKh(t) + yKc(t));
      y = lerp(yKh(t), yKc(t), s) + B * Math.pow(Math.sin(Math.PI * s), 0.28);
      d = 0.9 + 1.3 * (1 - Math.pow(Math.sin(Math.PI * s), 0.5));
      zone = 1;
    } else {
      const s = (j - Kb - Kv) / Kb;
      n = lerp(nKc(t), nC(t), s);
      y = yKc(t) + (yTc(t) - yKc(t)) * Math.pow(s, 1.7);
      d = lerp(2.2, 0.35, Math.pow(s, 0.8));
      zone = 2;
    }
    y = Math.max(y, gh(t, n) + 2.5);
    return { n, y, d, zone };
  };

  const ribT = (i: number) => -HALF + i * SPACING;
  // precompute the rib grid
  const R: RibPt[][] = [];
  for (let i = 0; i < RIBS; i++) {
    const row: RibPt[] = [];
    for (let j = 0; j <= J; j++) row.push(ribPoint(ribT(i), j));
    R.push(row);
  }
  const arc: number[][] = R.map((row, i) => {
    const t = ribT(i);
    const out = [0];
    for (let j = 1; j <= J; j++) out.push(out[j - 1] + Math.hypot(row[j].n - row[j - 1].n, row[j].y - row[j - 1].y));
    void t;
    return out;
  });

  const near = new Batch();
  const far = new Batch();
  const steel = near.get(mats.steel);
  const glass = near.get(mats.glass);
  const conc = near.get(mats.masonry);
  const win = near.get(mats.windows);
  steel.color(0xf3f2ee, 1);

  // ───── glazing (top surface), one grid per zone so the interior-glow mask differs
  const glassGrid = (m: Mesher, step: number, ribStep: number) => {
    const zones: [number, number, number][] = [[0, Kb, 0.35], [Kb, Kb + Kv, 1], [Kb + Kv, J, 0.35]];
    for (const [j0, j1, hall] of zones) {
      m.color(0xffffff, hall);
      const nu = Math.floor((RIBS - 1) / ribStep);
      const nv = Math.ceil((j1 - j0) / step);
      m.grid(
        nu,
        nv,
        (iu, iv, o) => {
          const i = Math.min(RIBS - 1, iu * ribStep);
          const j = Math.min(j1, j0 + iv * step);
          const p = R[i][j];
          const w = W(ribT(i), p.n, p.y);
          o[0] = w[0]; o[1] = w[1]; o[2] = w[2];
        },
        false,
        (iu, iv) => {
          const i = Math.min(RIBS - 1, iu * ribStep);
          const j = Math.min(j1, j0 + iv * step);
          return [ribT(i) + HALF, arc[i][j]];
        },
      );
    }
  };
  glassGrid(glass, 1, 1);

  // ───── ribs: tapered blades hanging under the glass (+ a lighter secondary rib in every bay)
  const emitRib = (t: number, row: { n: number; y: number; d: number }[], hw: number, depthScale: number) => {
    const top: V3[] = [], bot: V3[] = [];
    for (const p of row) {
      top.push(W(t, p.n, p.y - 0.06));
      bot.push(W(t, p.n, p.y - 0.06 - p.d * depthScale));
    }
    const off = (p: V3, s: number): V3 => [p[0] + TX * hw * s, p[1], p[2] + TZ * hw * s];
    for (let j = 0; j < row.length - 1; j++) {
      const a = top[j], b = top[j + 1], c = bot[j + 1], d = bot[j];
      steel.quad(off(d, -1), off(c, -1), off(b, -1), off(a, -1)); // side −t
      steel.quad(off(a, 1), off(b, 1), off(c, 1), off(d, 1)); // side +t
      steel.quad(off(d, 1), off(c, 1), off(c, -1), off(d, -1)); // underside
    }
    for (const j of [0, row.length - 1]) {
      const a = top[j], d = bot[j];
      steel.quad(off(a, -1), off(a, 1), off(d, 1), off(d, -1), 1, j === 0);
    }
  };
  for (let i = 0; i < RIBS; i++) emitRib(ribT(i), R[i], 0.3, 1);
  if (!cheap) for (let i = 0; i < RIBS - 1; i++) {
    const row = R[i].map((p, j) => ({ n: (p.n + R[i + 1][j].n) / 2, y: (p.y + R[i + 1][j].y) / 2 - 0.02, d: 0.5 * (p.d + R[i + 1][j].d) / 2 }));
    emitRib(ribT(i) + SPACING / 2, row, 0.14, 1);
  }

  // ───── longitudinal members: purlins under the glass, the two knee arches, the two edge tubes
  const lineAt = (j: number, dy: number, ext = false): V3[] => {
    const pts: V3[] = [];
    for (let i = 0; i < RIBS; i++) {
      const p = R[i][j];
      pts.push(W(ribT(i), p.n, p.y + dy * (typeof dy === 'number' ? 1 : 1)));
    }
    if (ext) {
      // the wing tips run down to the ground beyond the end ribs (corner supports)
      for (const s of [-1, 1]) {
        const i = s < 0 ? 0 : RIBS - 1;
        const p = R[i][j];
        // continue the edge's slope and ease it down to a footing ~16 m beyond the end rib
        const q = R[s < 0 ? 1 : RIBS - 2][j];
        const slope = (p.y - q.y) / SPACING; // height change per metre going outwards
        const ext: V3[] = [];
        const L = 16;
        const gEnd = gh(s * (HALF + L), p.n + (p.n > 0 ? 2 : -2)) - 0.3;
        for (let k = 1; k <= 6; k++) {
          const f = k / 6;
          // cubic Hermite from (p.y, slope) to (gEnd, 0)
          const h00 = 2 * f ** 3 - 3 * f ** 2 + 1, h10 = f ** 3 - 2 * f ** 2 + f, h01 = -2 * f ** 3 + 3 * f ** 2;
          const y = h00 * p.y + h10 * slope * L + h01 * gEnd;
          ext.push(W(s * (HALF + L * f), p.n + (p.n > 0 ? 2 : -2) * f, Math.max(gEnd, y)));
        }
        if (s < 0) pts.unshift(...ext.reverse());
        else pts.push(...ext);
      }
    }
    return pts;
  };
  for (let j = 2; j < J - 1; j += cheap ? 4 : 2) {
    if (j === Kb || j === Kb + Kv) continue;
    steel.tube(lineAt(j, -0.18), 0.11, 4);
  }
  for (const j of [Kb, Kb + Kv]) {
    // knee arches: big flattened tube under the ribs
    const pts: V3[] = [];
    for (let i = 0; i < RIBS; i++) {
      const p = R[i][j];
      pts.push(W(ribT(i), p.n, p.y - p.d * 0.75));
    }
    steel.tube(pts, 1.35, cheap ? 8 : 12, true, 0.7);
    // end supports: tapered legs from the arch ends down to the deck
    for (const i of [0, RIBS - 1]) {
      const p = R[i][j];
      const s = i === 0 ? -1 : 1;
      const top = W(ribT(i), p.n, p.y - p.d * 0.75);
      const bot = W(ribT(i) + s * 3.5, p.n, yD);
      steel.tube([top, [lerp(top[0], bot[0], 0.5), lerp(top[1], bot[1], 0.5), lerp(top[2], bot[2], 0.5)], bot], (k) => [1.3, 1.1, 0.8][k], 10, true);
    }
  }
  // glazed screen hanging under the city-side arch, down to the deck parapet (seen under the visor from the esplanade)
  {
    const j = Kb + Kv;
    win.color(0x9aa4a8, 1);
    for (let i = 0; i < RIBS - 1; i++) {
      const pa = R[i][j], pb = R[i + 1][j];
      const ta = ribT(i), tb = ribT(i + 1);
      const na = Math.min(pa.n, 39.5), nb = Math.min(pb.n, 39.5);
      const ya = pa.y - pa.d * 0.75 - 1.0, yb = pb.y - pb.d * 0.75 - 1.0;
      const ba = Math.max(yD, gh(ta, na) + 0.1) + 1.1, bb = Math.max(yD, gh(tb, nb) + 0.1) + 1.1;
      if (ya < ba + 1 || yb < bb + 1) continue;
      const A = W(ta, na, ba), B = W(tb, nb, bb), C = W(tb, nb, yb), D = W(ta, na, ya);
      const base = win.vertexCount;
      win.vert(A[0], A[1], A[2], NX, 0, NZ, ta + HALF, ba);
      win.vert(B[0], B[1], B[2], NX, 0, NZ, tb + HALF, bb);
      win.vert(C[0], C[1], C[2], NX, 0, NZ, tb + HALF, yb);
      win.vert(D[0], D[1], D[2], NX, 0, NZ, ta + HALF, ya);
      win.tri(base, base + 2, base + 1);
      win.tri(base, base + 3, base + 2);
      // mullion posts
      if (i % 2 === 0) steel.tube([[A[0], ba, A[2]], [D[0], ya, D[2]]], 0.12, 4);
    }
  }
  steel.tube(lineAt(0, 0, true), 0.55, cheap ? 8 : 12, true);
  steel.tube(lineAt(J, 0, true), 0.6, cheap ? 8 : 12, true);

  // ───── deck, platforms, undercroft
  const nDc = 40, nDh = -48;
  const deckY = (t: number, n: number) => Math.max(yD, gh(t, n) + 0.1);
  conc.color(0x6d655c, masKind(MAS.railbed));
  {
    const nu = cheap ? 17 : 34, nv = cheap ? 11 : 22;
    conc.grid(
      nu,
      nv,
      (iu, iv, o) => {
        const t = lerp(-HALF - 2, HALF + 2, iu / nu), n = lerp(nDh, nDc, iv / nv);
        const w = W(t, n, deckY(t, n));
        o[0] = w[0]; o[1] = w[1]; o[2] = w[2];
      },
      false,
      (iu, iv) => [lerp(-HALF - 2, HALF + 2, iu / nu), lerp(nDh, nDc, iv / nv)],
    );
  }
  // platforms (under the vault and out under their canopies)
  for (const [np, tEnd] of PLATFORMS) {
    const segs: [number, number][] = [[-HALF + 1, HALF + 2]];
    for (let t = HALF + 2; t < tEnd; t += 16) segs.push([t, Math.min(tEnd, t + 16)]);
    for (const [ta, tb] of segs) {
      let top = -1e9;
      for (let t = ta; t <= tb; t += 4) for (const dn of [-3.2, 0, 3.2]) top = Math.max(top, ta < HALF ? deckY(t, np + dn) : gh(t, np + dn));
      top += 0.76;
      const tm = (ta + tb) / 2;
      const c = W(tm, np, 0);
      const base = top - 1.6;
      conc.color(0xb9b6ae, masKind(MAS.platform));
      conc.box([c[0], (top + base) / 2, c[2]], [TX, 0, TZ], [0, 1, 0], [NX, 0, NZ], (tb - ta) / 2, (top - base) / 2, 3.2, true);
      // yellow-white safety strips along both edges
      conc.color(0xe8e4d6, masKind(MAS.platform));
      for (const s of [-1, 1]) {
        const q = W(tm, np + s * 2.9, 0);
        conc.box([q[0], top + 0.005, q[2]], [TX, 0, TZ], [0, 1, 0], [NX, 0, NZ], (tb - ta) / 2, 0.01, 0.15, true);
      }
      // canopy outside the vault: thin white roof on a central row of columns
      if (ta >= HALF) {
        const cy = top + 4.6;
        // gently arched shell, 7.6 m wide, on a central spine
        steel.grid(1, cheap ? 4 : 8, (iu, iv, o) => {
          const dn = -3.8 + (7.6 * iv) / (cheap ? 4 : 8);
          const w = W(iu ? tb + 0.01 : ta - 0.01, np + dn, cy + 0.55 * (1 - (dn / 3.8) ** 2));
          o[0] = w[0]; o[1] = w[1]; o[2] = w[2];
        });
        steel.box([c[0], cy + 0.15, c[2]], [TX, 0, TZ], [0, 1, 0], [NX, 0, NZ], (tb - ta) / 2 + 0.01, 0.45, 0.4);
        // fishbone ribs under the canopy
        if (!cheap) for (let t = ta + 1; t < tb; t += 2.6) for (const s of [-1, 1]) {
          const a = W(t, np, cy - 0.4), b = W(t, np + s * 3.5, cy - 0.12);
          steel.tube([a, b], 0.06, 4);
        }
        const col = W(tm, np, 0);
        steel.tube([[col[0], top, col[2]], [col[0], cy - 0.5, col[2]]], 0.22, 8);
      }
    }
  }
  // city-side fascia (deck edge) with the hall glazing and white columns below
  {
    const t0 = -HALF + 2, t1 = HALF;
    conc.color(0xeceae4, masKind(MAS.concrete, true));
    const step = 9;
    for (let t = t0; t < t1; t += step) {
      const ta = t, tb = Math.min(t1, t + step);
      const tm = (ta + tb) / 2;
      const gA = gh(ta, nDc + 1), gB = gh(tb, nDc + 1);
      const gmin = Math.min(gA, gB) - 0.4;
      // fascia band
      const f = W(tm, nDc + 0.4, 0);
      conc.box([f[0], yD + 0.0, f[2]], [TX, 0, TZ], [0, 1, 0], [NX, 0, NZ], (tb - ta) / 2 + 0.02, 1.25, 0.45);
      // parapet glass rail on top: thin steel line
      // column
      const cpt = W(ta, nDc + 0.2, 0);
      if (yD - 1.25 > gA + 0.5) conc.box([cpt[0], (gA - 0.3 + yD - 1.25) / 2, cpt[2]], [TX, 0, TZ], [0, 1, 0], [NX, 0, NZ], 0.55, (yD - 1.25 - gA + 0.3) / 2, 0.55, true);
      // hall glazing set back under the deck
      const ytop = yD - 1.25;
      if (ytop > gmin + 0.5) {
        win.color(0x8899a0, 1);
        const a = W(ta, nDc - 1.5, gmin), b = W(tb, nDc - 1.5, gmin);
        win.quad([a[0], gA - 0.3, a[2]], [b[0], gB - 0.3, b[2]], [b[0], ytop, b[2]], [a[0], ytop, a[2]], 1, true);
      }
      // soffit between glazing and fascia
      const s0 = W(ta, nDc - 1.5, ytop), s1 = W(tb, nDc - 1.5, ytop), s2 = W(tb, nDc + 0.4, ytop), s3 = W(ta, nDc + 0.4, ytop);
      conc.quad(s0, s1, s2, s3, 1, true);
    }
    // hill-side retaining wall where the deck is above the terrain
    conc.color(0xd9d6cf, masKind(MAS.concrete));
    for (let t = t0; t < t1; t += 12) {
      const tb = Math.min(t1, t + 12);
      const a = W(t, nDh, 0), b = W(tb, nDh, 0);
      const ya = deckY(t, nDh), yb = deckY(tb, nDh);
      const ga = gh(t, nDh - 1) - 0.5, gb = gh(tb, nDh - 1) - 0.5;
      if (Math.max(ya - ga, yb - gb) > 0.3) conc.quad([a[0], ga, a[2]], [b[0], gb, b[2]], [b[0], yb, b[2]], [a[0], ya, a[2]], 1, false);
    }
    // end walls of the deck (track portals)
    for (const s of [-1, 1]) {
      const t = s * (HALF + 2);
      for (let n = nDh; n < nDc; n += 8) {
        const nb = Math.min(nDc, n + 8);
        const a = W(t, n, 0), b = W(t, nb, 0);
        const ga = gh(t + s * 1.5, n) - 0.5, gb = gh(t + s * 1.5, nb) - 0.5;
        conc.quad([a[0], ga, a[2]], [b[0], gb, b[2]], [b[0], deckY(t, nb), b[2]], [a[0], deckY(t, n), a[2]], 1, s < 0);
      }
    }
  }
  // monumental stairs from the esplanade up to the deck (city side), white concrete
  const stairs = (ta: number, tb: number) => {
    const gFoot = gh((ta + tb) / 2, nDc + 10);
    const rise = 0.16, run = 0.36;
    const nSteps = Math.max(1, Math.ceil((yD - gFoot) / rise));
    conc.color(0xe6e3dc, masKind(MAS.concrete, true));
    for (let k = 0; k < nSteps; k++) {
      const top = yD - k * rise;
      const nA = nDc + 0.85 + k * run, nB = nA + run;
      const c = W((ta + tb) / 2, (nA + nB) / 2, 0);
      const bottom = Math.min(gFoot, top - rise) - 0.3;
      conc.box([c[0], (top + bottom) / 2, c[2]], [TX, 0, TZ], [0, 1, 0], [NX, 0, NZ], (tb - ta) / 2, (top - bottom) / 2, run / 2, true);
    }
    // cheek walls
    for (const t of [ta - 0.4, tb + 0.4]) {
      const a = W(t, nDc + 0.85, 0), b = W(t, nDc + 0.85 + nSteps * run, 0);
      conc.box([(a[0] + b[0]) / 2, (yD + 1.0 + gFoot) / 2 - 0.2, (a[2] + b[2]) / 2], [NX, 0, NZ], [0, 1, 0], [TX, 0, TZ], (nSteps * run) / 2, (yD + 1.0 - gFoot) / 2 + 0.2, 0.4, true);
    }
  };
  stairs(-74, -40);
  stairs(-8, 8);
  stairs(62, 84);

  const nearG = near.build('guillemins', { cast: env.shadows, receive: env.shadows, noCast: new Set([mats.windows]) });

  // ───── far version: coarse glazing with the ribs painted in, arches, deck
  const fg = far.get(mats.glassFar);
  {
    const zones: [number, number, number][] = [[0, Kb, 0.35], [Kb, Kb + Kv, 1], [Kb + Kv, J, 0.35]];
    const ribStep = 2;
    for (const [j0, j1, hall] of zones) {
      fg.color(0xffffff, hall);
      const nu = Math.floor((RIBS - 1) / ribStep);
      const step = cheap ? 3 : 2;
      const nv = Math.ceil((j1 - j0) / step);
      fg.grid(
        nu,
        nv,
        (iu, iv, o) => {
          const i = Math.min(RIBS - 1, iu * ribStep);
          const j = Math.min(j1, j0 + iv * step);
          const p = R[i][j];
          const w = W(ribT(i), p.n, p.y);
          o[0] = w[0]; o[1] = w[1]; o[2] = w[2];
        },
        false,
        (iu, iv) => [ribT(Math.min(RIBS - 1, iu * ribStep)) + HALF, arc[Math.min(RIBS - 1, iu * ribStep)][Math.min(j1, j0 + iv * step)]],
      );
    }
  }
  const fs = far.get(mats.steel);
  fs.color(0xf3f2ee, 1);
  const thin = (pts: V3[]) => pts.filter((_, k) => k % 2 === 0 || k === pts.length - 1);
  fs.tube(thin(lineAt(0, 0, true)), 0.8, 5);
  fs.tube(thin(lineAt(J, 0, true)), 0.8, 5);
  for (const j of [Kb, Kb + Kv]) {
    const pts: V3[] = [];
    for (let i = 0; i < RIBS; i += 2) pts.push(W(ribT(i), R[i][j].n, R[i][j].y - R[i][j].d * 0.75));
    fs.tube(pts, 1.2, 5);
  }
  const fc = far.get(mats.masonry);
  fc.color(0x6d655c, masKind(MAS.railbed));
  fc.grid(8, 4, (iu, iv, o) => {
    const t = lerp(-HALF - 2, HALF + 2, iu / 8), n = lerp(nDh, nDc, iv / 4);
    const w = W(t, n, deckY(t, n) + 0.3);
    o[0] = w[0]; o[1] = w[1]; o[2] = w[2];
  });
  fc.color(0xeceae4, masKind(MAS.concrete, true));
  for (const [np, tEnd] of PLATFORMS) {
    const ta = HALF + 2, tb = tEnd;
    const c = W((ta + tb) / 2, np, 0);
    const top = gh((ta + tb) / 2, np) + 0.76 + 4.6;
    fc.box([c[0], top, c[2]], [TX, 0, TZ], [0, 1, 0], [NX, 0, NZ], (tb - ta) / 2, 0.25, 3.6, true);
  }
  {
    const a = W(-HALF, nDc, 0), b = W(HALF, nDc, 0);
    fc.quad([a[0], y0 - 0.5, a[2]], [b[0], y0 - 0.5, b[2]], [b[0], yD + 1.2, b[2]], [a[0], yD + 1.2, a[2]], 1, true);
  }
  const farG = far.build('guillemins-far', { cast: false, receive: false });

  const center = W(0, 0, y0 + 18);
  return { name: 'guillemins', center, near: nearG, far: farG, farFrom: cheap ? 260 : 750, hideFrom: Infinity };
}

export function guilleminsCentre(world: Pick<WorldData, 'landmarks'>): [number, number] {
  const anchor = world.landmarks.find((landmark) => landmark.id === 'lm-w43683048');
  if (!anchor) throw new Error('Missing OSM outline landmark for Liège-Guillemins (lm-w43683048)');
  return [anchor.pos[0] + OSM_ALIGNMENT.dx, anchor.pos[2] + OSM_ALIGNMENT.dz];
}
void clamp;
void Group;
