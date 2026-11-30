/**
 * Binary format shared by the offline bake (tools/bake-ground) and the runtime ground part. Pure TS, no three.js.
 *
 * public/data/ground.json  — GroundBakeMeta (chunks, block grid, statistics)
 * public/data/ground.bin   — concatenated little-endian sections referenced by byte offsets in the meta.
 *
 * The ground surface is a PLANAR PARTITION of the plane into pieces (carriageway, kerb top, pavement, plaza, lawn, …)
 * that never overlap, so the part never relies on polygon offsets for its own surfaces. Every piece is clipped into
 * the triangles of a regular height lattice (cell size per 20 m block, see `BLOCK`), so that at runtime every vertex
 * gets y = PL(x, z) (+ kerb height when raised), where PL is the piecewise-linear interpolation of
 * `ground.heightAt` sampled on that lattice: all pieces lie EXACTLY on one continuous surface (no cracks, no
 * z-fighting), and real height steps (kerbs, quay walls) are explicit vertical faces.
 */

/** Surface classes (vertex attribute `surf.x`). Keep in sync with the shader tables in surfaceMaterial.ts. */
export const CLS = {
  bg: 0, // urban ground not otherwise mapped (courtyards, verges): orthophoto-tinted
  asphalt: 1, // carriageway asphalt
  roadSetts: 2, // carriageway in granite setts
  roadPavers: 3, // carriageway in concrete pavers
  roadConcrete: 4, // carriageway concrete
  gutter: 5, // gutter strip along the kerb (two rows of setts / concrete)
  kerbTop: 6, // top of the kerbstone (raised)
  pavement: 7, // raised pavement (sidewalk)
  footAsphalt: 8, // asphalt footway / path
  gravel: 9, // fine gravel / compacted park path
  dirt: 10, // ground, dirt, construction
  pavers: 11, // small concrete pavers (esplanades, paving_stones)
  setts: 12, // pedestrian setts
  slabs: 13, // granite / concrete slabs (squares)
  cycle: 14, // red cycle track
  lawn: 15, // parks, grass, gardens
  forest: 16, // woodland floor
  resGrass: 17, // tram reservation: grass
  resConcrete: 18, // tram reservation: concrete
  resSetts: 19, // tram reservation: setts
  parking: 20, // parking area asphalt
  paint: 21, // white road marking
  trackBase: 22, // under the track strip (covered by the track part)
  kerbFace: 23, // vertical kerb face (runtime)
  wall: 24, // quay walls, bridge sides, parapets, piers (runtime)
  steps: 25, // steps (tread pattern)
  pitch: 26, // sports pitch / playground
  dark: 27, // tunnel mouths (runtime)
  ballast: 28, // railway land
  bridge: 29, // cast-concrete bridge sides and parapets (runtime)
} as const;
export type SurfaceClass = (typeof CLS)[keyof typeof CLS];
export const CLASS_COUNT = 30;

/** Vertex flag bits (vertex attribute `surf.y` high bits are NOT used: flags are stored separately in the bake). */
export const FLAG = { raised: 1 } as const;

/** Height of raised pieces above the lattice surface, metres (DIM.kerb). */
export const KERB = 0.12;

/** Block = 20 m square aligned with the terrain grid. Block kinds and their lattice cell size per LOD. */
export const BLOCK = 20;
export const BLOCK_KIND = { far: 0, medium: 1, fine: 2, mediumWater: 3, near: 4 } as const;
/** Whether a block of this kind carries the detailed partition in the given LOD (else: plain far terrain). */
export function blockInLod(kind: number, lod: LodName): boolean {
  void lod;
  return kind === BLOCK_KIND.near || kind === BLOCK_KIND.fine || kind === BLOCK_KIND.mediumWater;
}
/** Lattice cell size of a block kind in a LOD. */
export function cellSize(kind: number, lod: LodName): number {
  const l = LODS[lod];
  return kind === BLOCK_KIND.near ? l.near : kind === BLOCK_KIND.fine ? l.fine : kind === BLOCK_KIND.far ? l.far : l.medium;
}
export const LODS = {
  high: { near: 5, fine: 10, medium: 20, far: 20 },
  quest: { near: 10, fine: 20, medium: 20, far: 20 },
} as const;
export type LodName = keyof typeof LODS;

/** Detail chunk edge length, metres (multiple of BLOCK). */
export const CHUNK = 400;

export interface ChunkSection {
  /** Byte offsets / counts into ground.bin. */
  vOff: number; // vertices: count × VERTEX_BYTES
  vCount: number;
  iOff: number; // Uint32 indices
  iCount: number;
  fOff: number; // kerb / wall faces: count × FACE_BYTES
  fCount: number;
}

export interface ChunkMeta {
  /** Chunk origin (north-west corner) in world metres. */
  x0: number;
  z0: number;
  lod: Record<LodName, ChunkSection>;
}

export interface GroundBakeMeta {
  version: 1;
  /** world.meta.generatedAt of the data this was baked from (stale check). */
  source: string;
  bakedAt: string;
  /** Block grid: origin = terrain origin, `cols × rows` blocks, kinds in ground.bin at `blocksOff` (Uint8). */
  blocks: { x0: number; z0: number; cols: number; rows: number; off: number };
  chunks: ChunkMeta[];
  /** Water bodies (index into world.areas order of water polygons) with their surface level. */
  water: { id: string; level: number }[];
  stats: Record<string, number>;
}

/**
 * Vertex record (16 bytes): x, z as Uint16 (chunk-relative, CHUNK / 65535 m units), u, v as Float32 pattern
 * coordinates in metres (road frame: along / across; else rotated world), then Uint8 class, Uint8 flags,
 * Uint8 kerbDist (0..255 → 0..5.1 m, distance to the nearest kerb line), Uint8 halfWidth (road half width, 0.1 m units).
 */
export const VERTEX_BYTES = 16;
export const XZ_SCALE = CHUNK / 65535;
export const KD_SCALE = 0.02;
export const HW_SCALE = 0.1;

/**
 * Vertical face record (20 bytes): x0, z0, x1, z1 Float32 world metres; then Uint8 kind (0 = kerb: from lattice to
 * lattice + KERB; 1 = quay: from water level to lattice), Uint8 extra (quay: water body index & 255), Uint16 pad.
 * Seen from the low side, the face is wound so that its front faces left of (x0,z0)→(x1,z1)... see runtime.
 */
export const FACE_BYTES = 20;
export const FACE_KIND = { kerb: 0, quay: 1 } as const;
