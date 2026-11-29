/**
 * Style classifier: picks a façade grammar per building from its data so that streets read as Liège.
 *
 * Families (what the reference photos show along Général Leman → Saint-Lambert):
 *  - terrace   19th-c. Mosan terraced house: red-brown brick, blue-limestone plinth / sills / keystone lintels /
 *              string courses, tall T-transom windows, wooden cornice, slate roof with dormers, party-wall chimneys.
 *              Variants: painted brick (white / cream / grey), brick with white stone bands (late 19th c.).
 *  - bourgeois boulevard mansion: cream limestone or blue-stone front, balconies with wrought-iron railings on the
 *              piano nobile, bow window, pilasters, stone cornice, slate mansard.
 *  - interwar  1920-40 brick or light render, horizontal windows, flat roof (Sauvenière baths, Petit Paradis).
 *  - slab      1950-75 apartment slab of 8-15 storeys: beige concrete / stone panels or brown brick, ribbon
 *              balconies, brown aluminium joinery, shops below (boulevards d'Avroy and de la Sauvenière).
 *  - modern    1970-2000 mid-rise brick / concrete block, strip windows.
 *  - office    glass curtain wall or concrete grid office block.
 *  - contemporary  white boards / render, irregular square windows (Guillemins quarter).
 *  - church, institutional (schools, public buildings), industrial (sheds, garages), house (suburban).
 */
import type { BuildingData, FacadeMaterial, FacadeSurvey } from '../../../world/schema.ts';
import { MAT } from './mesh.ts';

export type Family = 'terrace' | 'bourgeois' | 'interwar' | 'slab' | 'modern' | 'office' | 'contemporary' | 'church' | 'institutional' | 'industrial' | 'house' | 'shed';
export type WinKind = 0 | 1 | 2 | 3 | 4; // punched, ribbon, curtain, none, arched
export type Lintel = 'flat' | 'keystone' | 'segmental' | 'none';
export type Balcony = 'none' | 'piano' | 'balconnets' | 'ribbon' | 'loggia';
export type Cornice = 'wood' | 'stone' | 'slab' | 'none';

export interface Style {
  family: Family;
  wallMat: number;
  wall: number[]; // sRGB 0..1
  trimMat: number;
  trim: number[];
  plinthMat: number;
  plinth: number[];
  plinthH: number;
  frame: number[]; // window frame colour
  frameIdx: number; // palette index used by the shell shader
  storeyH: number;
  groundH: number;
  bayW: number;
  winW: number;
  winH: number;
  sillH: number;
  win: WinKind;
  lintel: Lintel;
  surround: boolean;
  bands: boolean;
  cornice: Cornice;
  corniceCol: number[];
  balcony: Balcony;
  bow: boolean;
  shopGround: boolean;
  roofMat: number;
  roof: number[];
  dormers: boolean;
  chimneys: boolean;
  door: number[];
  age: number; // 0..1 overall soot / grime
  office: boolean;
  overhang: number;
  /** Exact number of storeys above the ground floor when it was observed (otherwise as many as fit). */
  floors?: number;
}

// ───────────────────────── palettes (sRGB) ─────────────────────────

const hex = (h: number): number[] => [((h >> 16) & 255) / 255, ((h >> 8) & 255) / 255, (h & 255) / 255];

/** Liège brick: dark red-brown, purple-brown, orange-red (Guillemins), sooty. */
const BRICKS = [0x8a4632, 0x7a3c2c, 0x9b5136, 0x6e3a2e, 0xa4562f, 0x84503c, 0x6a3428, 0x93483a, 0x7d4a3a].map(hex);
const BRICK_LIGHT = [0xb07a55, 0xa98263, 0xc0946c].map(hex); // yellowish / 1970s brick
const BRICK_BROWN = [0x5e4236, 0x6b4a3a, 0x54392f].map(hex); // brown 1960s brick
const PAINTS = [0xe9e4d8, 0xece6d6, 0xe0d6bf, 0xd9d4ca, 0xc9c6bd, 0xe4d9b8, 0xd8c7a6, 0xdcd2c4, 0xbfbab0, 0xe2cfc0].map(hex);
const BLUESTONE = [0x6f7479, 0x7a7f83, 0x63686d, 0x858a8c].map(hex);
const LIMESTONE = [0xcfc6b0, 0xd8cfbb, 0xc6bca4, 0xd4ccb8, 0xbdb4a2].map(hex);
const CONCRETE = [0xbab4a7, 0xc4bdae, 0xaaa59b, 0xc9bfa8, 0xb3ab9c, 0x9f9a91].map(hex);
const WHITE_MOD = [0xeeeeea, 0xe8e7e2, 0xf2f1ec, 0xdedcd6].map(hex);
const CURTAIN = [0x4d6a80, 0x3f5a6e, 0x5b7484, 0x445f58, 0x6a7a86, 0x2f4a66].map(hex);
const CLAD = [0x5a5f63, 0x6f7377, 0x46494c, 0x8b8f91].map(hex);

/** Frame palette — index is shared with the shader (FRAME_COLS). */
export const FRAMES = [0xeeeeea, 0x4a3426, 0x3a3d40, 0x6b4a2e, 0x2f4a3a, 0xd9d2c0, 0x7a2f2a, 0x8d9296].map(hex);
const DOORS = [0x2f4a3a, 0x5a2420, 0x3a2a20, 0x1f2a3a, 0x222222, 0x6b4a2e, 0x7a6a50].map(hex);
const SLATE = hex(0x3e4348);
const TILE = [0x8f4a35, 0x7d3f2e, 0x9a5a3c].map(hex);
const ZINC = hex(0x8a9096);
const BITUMEN = hex(0x4a4a4a);
const COPPER = hex(0x5f9a84);

export function pick<T>(arr: readonly T[], r: number): T {
  return arr[Math.min(arr.length - 1, Math.floor(r * arr.length))];
}

/** Deterministic hash of a string → uint32. */
export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  h ^= h >>> 13;
  h = Math.imul(h, 0x5bd1e995);
  h ^= h >>> 15;
  return h >>> 0;
}

/** Small deterministic PRNG (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface ClassifyInput {
  b: BuildingData;
  /** Eaves height above the street (m). */
  height: number;
  area: number;
  /** Length of the longest street-facing edge (m), 0 when none. */
  frontage: number;
  partyEdges: number;
  /** Arc-length of the nearest point of the main track. */
  routeS: number;
  /** Distance to the track (m). */
  trackDist: number;
  /** A 0..1 value shared by buildings of the same ~70 m block (street coherence). */
  block: number;
  seed: number;
}

function parseYear(s?: string): number | null {
  if (!s) return null;
  const m = /(\d{4})/.exec(s);
  if (m) return Number(m[1]);
  const c = /C(\d\d)/.exec(s);
  if (c) return (Number(c[1]) - 1) * 100 + 50;
  return null;
}

const COLOUR_NAMES: Record<string, number> = {
  white: 0xebe8e0, black: 0x3a3a3a, grey: 0x9a9a96, gray: 0x9a9a96, darkblue: 0x34405a, yellow: 0xd9c48a, green: 0x6f8a6a, 'dark brick': 0x6a3a2c,
};

function tagColour(c?: string): number[] | null {
  if (!c) return null;
  if (c.startsWith('#') && c.length === 7) return hex(parseInt(c.slice(1), 16));
  const v = COLOUR_NAMES[c.toLowerCase()];
  return v !== undefined ? hex(v) : null;
}

/**
 * Route zones (main-out arc length): 0-650 Guillemins / rue Paradis, 650-2060 boulevard d'Avroy,
 * 2060-2650 boulevard de la Sauvenière, 2650+ Opéra / centre.
 */
function zone(s: number, d: number): 'guillemins' | 'avroy' | 'sauveniere' | 'centre' | 'city' {
  if (d > 260) return 'city';
  if (s < 650) return 'guillemins';
  if (s < 2060) return 'avroy';
  if (s < 2650) return 'sauveniere';
  return 'centre';
}

export function classify(inp: ClassifyInput): Style {
  const { b, height, area, frontage } = inp;
  const r = rng(inp.seed);
  const blockR = rng(Math.floor(inp.block * 1e9));
  const kind = b.kind;
  const year = parseYear(b.startDate);
  const z = zone(inp.routeS, inp.trackDist);
  const levels = b.levels ?? Math.max(1, Math.round(height / 3.1));
  const roofFlat = b.roof.shape === 'flat';

  let family: Family;
  if (/church|chapel|cathedral|synagogue|monastery|mosque|temple/.test(kind) || b.groundUse === 'amenity=place_of_worship') family = 'church';
  else if (/industrial|warehouse|garage|garages|shed|roof|service|greenhouse|parking|construction|hangar|carport/.test(kind)) family = height > 3.5 || area > 60 ? 'industrial' : 'shed';
  else if (height < 3.6 && area < 60) family = 'shed';
  else if (/school|university|college|government|public|civic|hospital|kindergarten|museum|train_station|dormitory/.test(kind)) family = 'institutional';
  else if (kind === 'office' || kind === 'commercial' || (b.material === 'glass')) family = height > 9 ? 'office' : 'modern';
  else if (height >= 24 || levels >= 8) {
    // tall: mostly 1950-75 slabs; some offices / curtain walls, especially in the centre
    const pOffice = z === 'centre' ? 0.35 : z === 'guillemins' ? 0.2 : 0.12;
    family = r() < pOffice ? 'office' : 'slab';
  } else if (kind === 'house' || kind === 'detached' || kind === 'semidetached_house' || kind === 'bungalow') family = inp.partyEdges > 0 ? 'terrace' : 'house';
  else if (roofFlat && height > 6) {
    const x = r();
    if (z === 'guillemins' && x < 0.35) family = 'contemporary';
    else if (year && year >= 1918 && year < 1945) family = 'interwar';
    else if (height > 15) family = x < 0.6 ? 'slab' : x < 0.8 ? 'modern' : 'office';
    else family = x < 0.3 ? 'interwar' : x < 0.75 ? 'modern' : x < 0.85 ? 'contemporary' : 'terrace';
  } else {
    // pitched-roof ordinary building: the 19th-c. Liège fabric
    const wide = frontage > 10 || area > 260;
    const boulevard = (z === 'avroy' || z === 'sauveniere') && inp.trackDist < 70;
    const pB = boulevard ? 0.5 : z === 'centre' ? 0.22 : 0.12;
    family = r() < pB + (wide ? 0.15 : 0) ? 'bourgeois' : 'terrace';
    if (height < 6.5 && inp.partyEdges === 0 && area < 160) family = 'house';
  }
  if (year !== null) {
    if (year < 1914 && (family === 'modern' || family === 'contemporary' || family === 'slab' || family === 'office')) family = height > 20 ? 'bourgeois' : 'terrace';
    if (year >= 1930 && year < 1945 && family !== 'church' && family !== 'institutional' && family !== 'industrial') family = height > 24 ? 'slab' : 'interwar';
    if (year >= 1990 && (family === 'terrace' || family === 'bourgeois')) family = 'contemporary';
  }
  // a surveyed street front knows better than any guess
  if (b.facade?.family) family = b.facade.family;

  const s: Style = {
    family,
    wallMat: MAT.BRICK,
    wall: pick(BRICKS, r()),
    trimMat: MAT.STONE,
    trim: pick(BLUESTONE, r()),
    plinthMat: MAT.STONE,
    plinth: pick(BLUESTONE, r()),
    plinthH: 0.6 + r() * 0.5,
    frame: FRAMES[0],
    frameIdx: 0,
    storeyH: 3.2,
    groundH: 3.6,
    bayW: 2.0,
    winW: 1.1,
    winH: 2.0,
    sillH: 0.9,
    win: 0,
    lintel: 'keystone',
    surround: false,
    bands: true,
    cornice: 'wood',
    corniceCol: FRAMES[0],
    balcony: 'none',
    bow: false,
    shopGround: false,
    roofMat: MAT.SLATE,
    roof: SLATE,
    dormers: false,
    chimneys: true,
    door: pick(DOORS, r()),
    age: 0.35 + r() * 0.45,
    office: false,
    overhang: 0.35,
  };
  const frameIdx = (i: number) => {
    s.frameIdx = i;
    s.frame = FRAMES[i];
  };
  // white PVC is the most common today; brown alu in the 1970s; dark grey modern; wood in old fronts
  const fr = r();
  frameIdx(fr < 0.55 ? 0 : fr < 0.72 ? 3 : fr < 0.84 ? 1 : fr < 0.93 ? 2 : 4);

  switch (family) {
    case 'terrace': {
      const v = blockR() * 0.5 + r() * 0.5;
      if (v < 0.58) {
        s.wallMat = MAT.BRICK;
        s.wall = pick(BRICKS, r());
      } else if (v < 0.86) {
        s.wallMat = MAT.RENDER; // painted brick / rendered front
        s.wall = pick(PAINTS, r());
        s.trim = r() < 0.5 ? pick(BLUESTONE, r()) : s.wall.map((c) => c * 0.93);
        s.trimMat = r() < 0.5 ? MAT.STONE : MAT.RENDER;
      } else {
        s.wallMat = MAT.BRICK;
        s.wall = pick(BRICKS, r());
        s.trimMat = MAT.LIME; // brick with white stone bands
        s.trim = pick(LIMESTONE, r());
      }
      s.storeyH = 2.9 + r() * 0.6;
      s.groundH = s.storeyH + 0.2 + r() * 0.5;
      s.bayW = 1.7 + r() * 0.5;
      s.winW = 0.95 + r() * 0.25;
      s.winH = Math.min(s.storeyH - 0.9, 1.75 + r() * 0.45);
      s.sillH = 0.75 + r() * 0.2;
      s.lintel = pick(['keystone', 'segmental', 'flat', 'keystone'] as const, r());
      s.bands = r() < 0.7;
      s.cornice = r() < 0.75 ? 'wood' : 'stone';
      s.corniceCol = r() < 0.6 ? FRAMES[0] : r() < 0.5 ? FRAMES[1] : s.trim;
      s.balcony = r() < 0.25 ? 'balconnets' : 'none';
      s.dormers = r() < 0.6;
      s.roofMat = r() < 0.85 ? MAT.SLATE : MAT.TILE;
      s.roof = s.roofMat === MAT.TILE ? pick(TILE, r()) : SLATE;
      break;
    }
    case 'bourgeois': {
      const v = r();
      if (v < 0.45) {
        s.wallMat = MAT.LIME;
        s.wall = pick(LIMESTONE, r());
        s.trimMat = MAT.LIME;
        s.trim = s.wall.map((c) => Math.min(1, c * 1.04));
      } else if (v < 0.65) {
        s.wallMat = MAT.STONE;
        s.wall = pick(BLUESTONE, r()).map((c) => Math.min(1, c * 1.28));
        s.trimMat = MAT.STONE;
        s.trim = pick(BLUESTONE, r());
      } else if (v < 0.85) {
        s.wallMat = MAT.BRICK;
        s.wall = pick(BRICKS, r());
        s.trimMat = MAT.LIME;
        s.trim = pick(LIMESTONE, r());
      } else {
        s.wallMat = MAT.RENDER;
        s.wall = pick(PAINTS, r());
        s.trimMat = MAT.RENDER;
        s.trim = s.wall.map((c) => c * 0.95);
      }
      s.storeyH = 3.3 + r() * 0.6;
      s.groundH = s.storeyH + 0.3 + r() * 0.6;
      s.bayW = 1.9 + r() * 0.5;
      s.winW = 1.1 + r() * 0.25;
      s.winH = Math.min(s.storeyH - 0.9, 2.1 + r() * 0.4);
      s.sillH = 0.6 + r() * 0.3;
      s.lintel = r() < 0.5 ? 'flat' : 'segmental';
      s.surround = true;
      s.bands = true;
      s.cornice = 'stone';
      s.corniceCol = s.trim;
      s.balcony = r() < 0.7 ? 'piano' : 'balconnets';
      s.bow = r() < 0.45;
      s.dormers = r() < 0.7;
      s.roofMat = MAT.SLATE;
      s.roof = SLATE;
      frameIdx(r() < 0.6 ? 0 : 3);
      break;
    }
    case 'interwar': {
      const v = r();
      s.wallMat = v < 0.5 ? MAT.BRICK : MAT.RENDER;
      s.wall = v < 0.5 ? pick(r() < 0.5 ? BRICKS : BRICK_LIGHT, r()) : pick(PAINTS, r());
      s.trimMat = MAT.LIME;
      s.trim = pick(LIMESTONE, r());
      s.storeyH = 3.0 + r() * 0.3;
      s.groundH = 3.4 + r() * 0.6;
      s.bayW = 2.6 + r() * 1.2;
      s.winW = s.bayW * (0.6 + r() * 0.2);
      s.winH = 1.5 + r() * 0.2;
      s.sillH = 0.9;
      s.lintel = 'none';
      s.bands = r() < 0.5;
      s.cornice = 'slab';
      s.corniceCol = s.trim;
      s.balcony = r() < 0.4 ? 'balconnets' : 'none';
      s.chimneys = false;
      s.roofMat = MAT.BITUMEN;
      s.roof = BITUMEN;
      frameIdx(r() < 0.5 ? 0 : 2);
      break;
    }
    case 'slab': {
      const v = r();
      if (v < 0.5) {
        s.wallMat = MAT.CONCRETE;
        s.wall = pick(CONCRETE, r());
      } else if (v < 0.75) {
        s.wallMat = MAT.LIME; // stone panel cladding (Avroy slabs)
        s.wall = pick(LIMESTONE, r()).map((c) => c * 0.97);
      } else if (v < 0.9) {
        s.wallMat = MAT.BRICK;
        s.wall = pick(BRICK_BROWN, r());
      } else {
        s.wallMat = MAT.RENDER;
        s.wall = pick(WHITE_MOD, r());
      }
      s.trimMat = MAT.CONCRETE;
      s.trim = pick(CONCRETE, r());
      s.plinthMat = r() < 0.5 ? MAT.STONE : MAT.CONCRETE;
      s.storeyH = 2.8 + r() * 0.15;
      s.groundH = 3.8 + r() * 1.2;
      s.bayW = 3.0 + r() * 1.4;
      s.winW = s.bayW * (0.72 + r() * 0.2);
      s.winH = 1.55 + r() * 0.5;
      s.sillH = 0.85;
      s.win = r() < 0.55 ? 1 : 0;
      s.lintel = 'none';
      s.bands = false;
      s.cornice = 'slab';
      s.corniceCol = s.trim;
      s.balcony = r() < 0.7 ? 'ribbon' : 'loggia';
      s.chimneys = false;
      s.roofMat = MAT.BITUMEN;
      s.roof = BITUMEN;
      s.shopGround = inp.trackDist < 80 && r() < 0.75;
      frameIdx(r() < 0.55 ? 1 : r() < 0.6 ? 7 : 0);
      s.age = 0.4 + r() * 0.5;
      break;
    }
    case 'modern': {
      const v = r();
      s.wallMat = v < 0.45 ? MAT.BRICK : v < 0.8 ? MAT.CONCRETE : MAT.RENDER;
      s.wall = v < 0.45 ? pick(r() < 0.5 ? BRICK_LIGHT : BRICK_BROWN, r()) : v < 0.8 ? pick(CONCRETE, r()) : pick(PAINTS, r());
      s.trimMat = MAT.CONCRETE;
      s.trim = pick(CONCRETE, r());
      s.plinthMat = MAT.CONCRETE;
      s.storeyH = 2.9 + r() * 0.3;
      s.groundH = 3.4 + r() * 0.8;
      s.bayW = 2.4 + r() * 1.6;
      s.winW = s.bayW * (0.55 + r() * 0.35);
      s.winH = 1.4 + r() * 0.4;
      s.sillH = 0.9;
      s.win = r() < 0.4 ? 1 : 0;
      s.lintel = 'none';
      s.bands = false;
      s.cornice = r() < 0.5 ? 'slab' : 'none';
      s.corniceCol = s.trim;
      s.chimneys = false;
      s.roofMat = roofFlat ? MAT.BITUMEN : MAT.ZINC;
      s.roof = roofFlat ? BITUMEN : ZINC;
      frameIdx(r() < 0.5 ? 1 : 2);
      break;
    }
    case 'office': {
      const v = r();
      s.wallMat = v < 0.6 ? MAT.CURTAIN : MAT.CONCRETE;
      s.wall = v < 0.6 ? pick(CURTAIN, r()) : pick(CONCRETE, r());
      s.trimMat = MAT.CONCRETE;
      s.trim = pick(CONCRETE, r());
      s.plinthMat = MAT.STONE;
      s.storeyH = 3.4 + r() * 0.4;
      s.groundH = 4.2 + r() * 1.0;
      s.bayW = 1.5 + r() * 0.3;
      s.winW = s.bayW * 0.92;
      s.winH = s.storeyH * 0.62;
      s.sillH = 0.8;
      s.win = v < 0.6 ? 2 : 1;
      s.lintel = 'none';
      s.bands = false;
      s.cornice = 'slab';
      s.corniceCol = s.trim;
      s.chimneys = false;
      s.roofMat = MAT.BITUMEN;
      s.roof = BITUMEN;
      s.office = true;
      s.shopGround = inp.trackDist < 60 && r() < 0.4;
      frameIdx(r() < 0.5 ? 7 : 2);
      s.age = 0.2;
      break;
    }
    case 'contemporary': {
      const v = r();
      s.wallMat = v < 0.5 ? MAT.BOARD : v < 0.85 ? MAT.RENDER : MAT.BRICK;
      s.wall = v < 0.85 ? pick(WHITE_MOD, r()) : pick(BRICK_LIGHT, r());
      s.trimMat = MAT.RENDER;
      s.trim = pick(WHITE_MOD, r());
      s.plinthMat = MAT.CONCRETE;
      s.storeyH = 2.9 + r() * 0.2;
      s.groundH = 3.4 + r() * 0.5;
      s.bayW = 2.2 + r() * 1.4;
      s.winW = 1.2 + r() * 1.0;
      s.winH = 1.3 + r() * 0.9;
      s.sillH = 0.5 + r() * 0.4;
      s.win = 0;
      s.lintel = 'none';
      s.bands = false;
      s.cornice = 'none';
      s.chimneys = false;
      s.roofMat = MAT.BITUMEN;
      s.roof = BITUMEN;
      frameIdx(2);
      s.age = 0.1;
      break;
    }
    case 'church': {
      s.wallMat = r() < 0.6 ? MAT.LIME : MAT.BRICK;
      s.wall = s.wallMat === MAT.LIME ? pick(LIMESTONE, r()).map((c) => c * 0.9) : pick(BRICKS, r());
      s.trimMat = MAT.STONE;
      s.storeyH = Math.max(6, height * 0.8);
      s.groundH = 1.0;
      s.bayW = 4.5;
      s.winW = 1.6;
      s.winH = Math.max(3, height * 0.45);
      s.sillH = 2.5;
      s.win = 4;
      s.lintel = 'none';
      s.bands = false;
      s.cornice = 'stone';
      s.corniceCol = s.trim;
      s.chimneys = false;
      s.roofMat = MAT.SLATE;
      frameIdx(2);
      break;
    }
    case 'institutional': {
      const v = r();
      s.wallMat = v < 0.55 ? MAT.BRICK : v < 0.8 ? MAT.LIME : MAT.CONCRETE;
      s.wall = v < 0.55 ? pick(BRICKS, r()) : v < 0.8 ? pick(LIMESTONE, r()) : pick(CONCRETE, r());
      s.trimMat = MAT.LIME;
      s.trim = pick(LIMESTONE, r());
      s.storeyH = 3.6 + r() * 0.6;
      s.groundH = 4.0;
      s.bayW = 2.6 + r() * 0.6;
      s.winW = 1.5 + r() * 0.4;
      s.winH = 2.2 + r() * 0.4;
      s.sillH = 0.9;
      s.lintel = 'flat';
      s.bands = true;
      s.cornice = 'stone';
      s.corniceCol = s.trim;
      s.chimneys = false;
      s.office = true;
      break;
    }
    case 'industrial': {
      const v = r();
      s.wallMat = v < 0.5 ? MAT.CLAD : MAT.BRICK;
      s.wall = v < 0.5 ? pick(CLAD, r()) : pick(BRICKS, r());
      s.trimMat = MAT.CONCRETE;
      s.trim = pick(CONCRETE, r());
      s.plinthMat = MAT.CONCRETE;
      s.plinthH = 0.4;
      s.storeyH = Math.max(3.5, height);
      s.groundH = Math.max(3.5, height);
      s.bayW = 5;
      s.winW = 3;
      s.winH = 0.8;
      s.sillH = Math.max(2.0, height - 1.5);
      s.win = height > 5 ? 1 : 3;
      s.lintel = 'none';
      s.bands = false;
      s.cornice = 'none';
      s.chimneys = false;
      s.roofMat = r() < 0.5 ? MAT.ZINC : MAT.BITUMEN;
      s.roof = s.roofMat === MAT.ZINC ? hex(0x7d8287) : BITUMEN;
      s.overhang = 0.2;
      break;
    }
    case 'house': {
      s.wallMat = r() < 0.75 ? MAT.BRICK : MAT.RENDER;
      s.wall = s.wallMat === MAT.BRICK ? pick([...BRICKS, ...BRICK_LIGHT], r()) : pick(PAINTS, r());
      s.storeyH = 2.8;
      s.groundH = 2.9;
      s.bayW = 2.2 + r() * 0.8;
      s.winW = 1.2 + r() * 0.4;
      s.winH = 1.3;
      s.sillH = 0.9;
      s.lintel = 'flat';
      s.bands = false;
      s.cornice = 'none';
      s.roofMat = r() < 0.6 ? MAT.TILE : MAT.SLATE;
      s.roof = s.roofMat === MAT.TILE ? pick(TILE, r()) : SLATE;
      s.overhang = 0.4;
      break;
    }
    case 'shed': {
      s.wallMat = r() < 0.5 ? MAT.BRICK : MAT.CONCRETE;
      s.wall = s.wallMat === MAT.BRICK ? pick(BRICKS, r()) : pick(CONCRETE, r());
      s.storeyH = 3;
      s.groundH = 3;
      s.win = 3;
      s.bands = false;
      s.cornice = 'none';
      s.chimneys = false;
      s.roofMat = MAT.BITUMEN;
      s.roof = BITUMEN;
      s.plinthH = 0;
      s.overhang = 0.15;
      break;
    }
  }

  // OSM tags win over guesses
  const m = b.material;
  if (m === 'brick') {
    s.wallMat = MAT.BRICK;
    if (s.family !== 'slab' && s.family !== 'modern') s.wall = pick(BRICKS, r());
  } else if (m === 'limestone' || m === 'stone') {
    s.wallMat = MAT.LIME;
    s.wall = pick(LIMESTONE, r());
  } else if (m === 'glass') {
    s.wallMat = MAT.CURTAIN;
    s.wall = pick(CURTAIN, r());
    s.win = 2;
  } else if (m === 'concrete' || m === 'cement_block') {
    s.wallMat = MAT.CONCRETE;
    s.wall = pick(CONCRETE, r());
  } else if (m === 'plaster') {
    s.wallMat = MAT.RENDER;
    s.wall = pick(PAINTS, r());
  } else if (m === 'metal') {
    s.wallMat = MAT.CLAD;
    s.wall = pick(CLAD, r());
  }
  const tc = tagColour(b.colour);
  if (tc) s.wall = tc;
  const rm = b.roof.material;
  if (rm === 'slate') s.roofMat = MAT.SLATE;
  else if (rm === 'roof_tiles') {
    s.roofMat = MAT.TILE;
    s.roof = pick(TILE, r());
  } else if (rm === 'copper') {
    s.roofMat = MAT.COPPER;
    s.roof = COPPER;
  } else if (rm === 'tar_paper' || rm === 'asphalt' || rm === 'concrete') {
    s.roofMat = MAT.BITUMEN;
    s.roof = BITUMEN;
  } else if (rm === 'metal' || rm === 'eternit') {
    s.roofMat = MAT.ZINC;
    s.roof = ZINC;
  }
  if (s.roofMat === MAT.SLATE) s.roof = SLATE;
  const rc = tagColour(b.roof.colour);
  if (rc && s.roofMat !== MAT.SLATE) s.roof = rc;
  // pitched roofs on families that assumed flat
  if (!roofFlat && s.roofMat === MAT.BITUMEN) {
    s.roofMat = r() < 0.6 ? MAT.SLATE : MAT.ZINC;
    s.roof = s.roofMat === MAT.SLATE ? SLATE : ZINC;
  }
  if (roofFlat) {
    s.dormers = false;
    if (s.roofMat !== MAT.COPPER) {
      s.roofMat = MAT.BITUMEN;
      s.roof = BITUMEN;
    }
  }
  // shops on ground floors
  if (b.groundUse && !/place_of_worship|parking|shelter|school|college|university|courthouse|library|social_facility|townhall|police|kindergarten/.test(b.groundUse)) s.shopGround = true;
  if (kind === 'retail' || kind === 'commercial') s.shopGround = true;
  if (s.shopGround) s.groundH = Math.max(s.groundH, 3.6);
  // the eaves cannot be lower than one ground floor
  if (height < s.groundH + 1.5) {
    s.groundH = Math.max(2.4, Math.min(s.groundH, height - 0.6));
  }
  if (b.facade) applySurvey(s, b.facade, height);
  return s;
}

const SURVEY_MAT: Record<FacadeMaterial, number> = {
  brick: MAT.BRICK, bluestone: MAT.STONE, limestone: MAT.LIME, render: MAT.RENDER, concrete: MAT.CONCRETE, glass: MAT.CURTAIN, metal: MAT.CLAD, boards: MAT.BOARD,
};

/** '#rrggbb' → sRGB 0..1, null when malformed. */
export function surveyColour(c?: string): number[] | null {
  return c && /^#[0-9a-fA-F]{6}$/.test(c) ? hex(parseInt(c.slice(1), 16)) : null;
}

function nearestFrame(c: number[]): number {
  let best = 0, bd = Infinity;
  FRAMES.forEach((f, i) => {
    const d = (f[0] - c[0]) ** 2 + (f[1] - c[1]) ** 2 + (f[2] - c[2]) ** 2;
    if (d < bd) (bd = d), (best = i);
  });
  return best;
}

const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));

/**
 * Observed street front over the family defaults: materials and colours as seen, and a storey / bay grid that
 * divides the measured wall (LiDAR height, footprint length) into the observed numbers of floors and bays.
 */
export function applySurvey(s: Style, f: FacadeSurvey, height: number): void {
  const wall = surveyColour(f.wall?.colour);
  if (f.wall) {
    s.wallMat = SURVEY_MAT[f.wall.material] ?? s.wallMat;
    if (wall) s.wall = wall;
    if (f.wall.material === 'glass') s.win = 2;
  }
  const trim = surveyColour(f.trim?.colour);
  if (f.trim) {
    s.trimMat = SURVEY_MAT[f.trim.material] ?? s.trimMat;
    if (trim) s.trim = trim;
  }
  const plinth = surveyColour(f.plinth);
  if (plinth) s.plinth = plinth;
  const frame = surveyColour(f.frame);
  if (frame) {
    s.frameIdx = nearestFrame(frame);
    s.frame = FRAMES[s.frameIdx];
  }
  if (f.cornice) {
    s.cornice = f.cornice.kind;
    s.corniceCol = surveyColour(f.cornice.colour) ?? (f.cornice.kind === 'wood' ? FRAMES[0] : s.trim);
  }
  if (f.bands !== undefined) s.bands = f.bands;
  if (f.balcony) s.balcony = f.balcony;
  if (f.bow !== undefined) s.bow = f.bow;
  if (f.dormers !== undefined) s.dormers = f.dormers && s.roofMat !== MAT.BITUMEN;
  if (f.window) {
    s.win = f.window.kind === 'ribbon' ? 1 : f.window.kind === 'curtain' ? 2 : 0;
    if (f.window.lintel) s.lintel = f.window.lintel;
    if (f.window.surround !== undefined) s.surround = f.window.surround;
  }
  if (f.ground) s.shopGround = f.ground.some((g) => g.type === 'shop');

  // storey grid
  if (f.groundRatio) s.groundH = clamp(f.groundRatio * height, 2.5, 7.5);
  if (f.upperFloors !== undefined) {
    const n = Math.max(0, Math.round(f.upperFloors));
    s.floors = n;
    if (n === 0) s.groundH = Math.max(2.4, height - 0.3);
    else {
      if ((height - s.groundH - 0.3) / n < 2.4) s.groundH = Math.max(2.5, height - 0.3 - n * 2.6);
      s.storeyH = Math.max(1.9, (height - s.groundH - 0.3) / n);
    }
  }
  if (f.bays && f.len > 0) s.bayW = clamp(f.len / Math.max(1, Math.round(f.bays)), 0.9, 14);
  if (f.window?.w) s.winW = clamp(f.window.w, 0.2, 0.96) * s.bayW;
  else s.winW = Math.min(s.winW, s.bayW * 0.9);
  if (f.window?.h) s.winH = clamp(f.window.h * s.storeyH, 0.6, s.storeyH - 0.4);
  else s.winH = Math.min(s.winH, s.storeyH - 0.8);
  s.sillH = Math.max(0.08, Math.min(s.sillH, s.storeyH - s.winH - 0.3));
  if (height < s.groundH + 1.5 && f.upperFloors !== 0) s.groundH = Math.max(2.4, Math.min(s.groundH, height - 0.6));
}
