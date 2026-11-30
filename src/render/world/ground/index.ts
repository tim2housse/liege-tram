/**
 * World part 'ground': terrain, carriageways, kerbs, pavements, markings, plazas, parks, water, bridges, backdrop.
 *
 * Near the route the surface is the planar partition baked offline by tools/bake-ground (public/data/ground.*):
 * every piece (asphalt, gutter, kerb top, pavement, zebra bar, lawn, …) lies exactly on one piecewise-linear lattice
 * surface PL(x, z) sampled from `ground.heightAt` (lattice.ts), raised pavements are lifted by DIM.kerb and joined by
 * real vertical kerb faces, water bodies are holes with quay walls down to the water level. Everything farther is a
 * 20 m terrain mesh on the same lattice (orthophoto-coloured), then a horizon ring out to ~16 km. One shared
 * "uber" material (surfaceMaterial.ts) draws all ground surfaces: one draw call per 400 m detail chunk and per
 * 1.2 km far chunk, plus one for water and one for bridges, retaining walls and tunnels.
 */
import {
  BufferAttribute, BufferGeometry, DataTexture, Group, Mesh, SRGBColorSpace, ShapeUtils, TextureLoader, Uint8BufferAttribute, Vector2, Vector3,
  LinearMipmapLinearFilter, Box3, Sphere, type Texture,
} from 'three';
import type { Vec2 } from '../../../core/contracts.ts';
import { DIM, LAYER, applyLayer, type WorldBuildContext, type WorldFrame, type WorldPart, type WorldPartFactory } from '../types.ts';
import { GeoBuilder } from './builder.ts';
import { buildBridgesAndTunnels, buildRailwayCrossingBridge, type WaterBody } from './bridges.ts';
import { buildTrackRetainingWalls, exposeRetainingWallGround } from './retainingWalls.ts';
import {
  BLOCK, blockInLod, CHUNK, CLS, FACE_BYTES, FACE_KIND, FLAG, KERB, LODS, VERTEX_BYTES, XZ_SCALE, type GroundBakeMeta, type LodName,
} from './format.ts';
import { Lattice } from './lattice.ts';
import { createSurfaceMaterial } from './surfaceMaterial.ts';
import { createGroundTextures } from './textures.ts';
import { createWaterMaterial } from './waterMaterial.ts';

const FAR_CHUNK = 1200;

async function loadTexture(url: string): Promise<Texture | null> {
  try {
    const t = await new TextureLoader().loadAsync(url);
    t.colorSpace = SRGBColorSpace;
    t.minFilter = LinearMipmapLinearFilter;
    t.anisotropy = 4;
    return t;
  } catch {
    return null;
  }
}

const factory: WorldPartFactory = async (build: WorldBuildContext): Promise<WorldPart> => {
  const t0 = performance.now();
  const { ctx, world, ground, sky } = build;
  const tier = ctx.quality.tier;
  const quest = tier === 'quest' || tier === 'low';
  const TILE_SIZE = quest ? 200 : 400;
  const lodName: LodName = quest ? 'quest' : 'high';
  const group = new Group();
  group.name = 'ground';
  const disposables: { dispose(): void }[] = [];
  const own = <T extends { dispose(): void }>(o: T): T => (disposables.push(o), o);
  const T = world.terrain;

  // ───── bake + orthophoto
  const base = '/data/';
  const [metaRes, binRes, ortho] = await Promise.all([
    fetch(`${base}ground.json`),
    fetch(`${base}ground.bin`),
    T.orthophoto ? loadTexture(`${base}${T.orthophoto}`) : Promise.resolve(null),
  ]);
  if (!metaRes.ok || !binRes.ok) throw new Error('ground: public/data/ground.json/.bin missing — run `node tools/bake-ground/bake.ts`');
  const meta = (await metaRes.json()) as GroundBakeMeta;
  const bin = await binRes.arrayBuffer();
  if (meta.source !== world.meta.generatedAt) console.warn('[ground] ground.bin was baked from older world data: re-run node tools/bake-ground/bake.ts');
  const tLoad = performance.now();
  const orthoTex = ortho ?? own(new DataTexture(new Uint8Array([110, 110, 105, 255]), 1, 1));
  if (ortho) own(ortho);
  const orthoRect: [number, number, number, number] = [T.originX, T.originZ, (T.cols - 1) * T.cellSize, (T.rows - 1) * T.cellSize];

  // ───── materials
  const tex = createGroundTextures(ctx.renderer, quest ? 512 : 1024);
  own(tex);
  const surfMat = own(createSurfaceMaterial({ albedo: tex.albedo, detail: tex.detail, ortho: orthoTex, orthoRect, quest }));
  sky.applyWetness(surfMat, { porosity: 0.85, puddleScale: 6 });
  applyLayer(surfMat, LAYER.terrain);
  const deckMat = own(surfMat.clone());
  deckMat.onBeforeCompile = surfMat.onBeforeCompile;
  deckMat.customProgramCacheKey = surfMat.customProgramCacheKey;
  applyLayer(deckMat, LAYER.road);
  const waterMat = own(createWaterMaterial({ uTime: sky.uniforms.uTime, uRain: sky.uniforms.uRain, uWind: sky.uniforms.uWind }));

  // ───── lattice
  const kinds = new Uint8Array(bin, meta.blocks.off, meta.blocks.cols * meta.blocks.rows);
  const lat = new Lattice(exposeRetainingWallGround(ground), meta.blocks, kinds, LODS[lodName]);
  const shadows = ctx.quality.shadows;

  // ───── water bodies (levels: baked estimate, kept below every bank point)
  const waterAreas = world.areas.filter((a) => a.kind === 'water');
  const waterBodies: WaterBody[] = waterAreas.map((a, k) => {
    let lvl = meta.water[k]?.level ?? -5;
    const ring = a.polygon;
    let minEdge = Infinity;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i], q = ring[(i + 1) % ring.length];
      const n = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 4));
      for (let s = 0; s < n; s++) minEdge = Math.min(minEdge, lat.heightAt(p[0] + ((q[0] - p[0]) * s) / n, p[1] + ((q[1] - p[1]) * s) / n));
    }
    lvl = Math.max(lvl - 1.5, Math.min(lvl, minEdge - 0.12));
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const p of ring) {
      minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minZ = Math.min(minZ, p[1]); maxZ = Math.max(maxZ, p[1]);
    }
    return { ring, level: lvl, box: [minX, minZ, maxX, maxZ] };
  });

  // ───── terrain: ONE dynamically indexed mesh holding the 20 m far terrain (fine + 40 m coarse version of each
  // 1.2 km chunk) and a 20 m stand-in for every detail chunk; `compose()` picks the index ranges by distance.
  const fcell = LODS[lodName].far;
  if (fcell !== BLOCK) throw new Error('ground: far cell must equal BLOCK');
  const TB = new GeoBuilder();
  const Wl = meta.blocks.cols + 1;
  const vRaw = new Map<number, number>();
  const vForced = new Map<number, number>();
  const nrmF = new Float32Array(3);
  const tv = (gi: number, gj: number, forced: number | null = null): number => {
    const key = gj * Wl + gi;
    const map = forced === null ? vRaw : vForced;
    let v = map.get(key);
    if (v === undefined) {
      const x = meta.blocks.x0 + gi * fcell, z = meta.blocks.z0 + gj * fcell;
      lat.normalAt(x, z, nrmF, 0);
      v = TB.v(x, forced ?? lat.H(fcell, gi, gj), z, nrmF[0], nrmF[1], nrmF[2], x, z, CLS.bg);
      map.set(key, v);
    }
    return v;
  };
  type Range = [number, number];
  const cellTris = (a: number, b1: number, c1: number, d: number) => {
    TB.tri(a, b1, c1, 0, 1, 0);
    TB.tri(a, c1, d, 0, 1, 0);
  };
  const buildFill = (x0: number, z0: number, size: number): Range | null => {
    const start = TB.idx.length;
    const bi0 = Math.round((x0 - meta.blocks.x0) / BLOCK), bj0 = Math.round((z0 - meta.blocks.z0) / BLOCK);
    for (let bj = bj0; bj < Math.min(meta.blocks.rows, bj0 + size / BLOCK); bj++)
      for (let bi = bi0; bi < Math.min(meta.blocks.cols, bi0 + size / BLOCK); bi++) {
        if (!blockInLod(lat.kindOfBlock(bi, bj), lodName)) continue;
        cellTris(tv(bi, bj), tv(bi + 1, bj), tv(bi + 1, bj + 1), tv(bi, bj + 1));
      }
    return TB.idx.length > start ? [start, TB.idx.length - start] : null;
  };

  // ───── detail chunks
  interface ChunkMesh { mesh: Mesh; fill: [number, number] | null; cx: number; cz: number; r: number }
  const farParts: { fine: [number, number]; coarse: [number, number] | null; cx: number; cz: number; r: number }[] = [];
  const chunkMeshes: ChunkMesh[] = [];
  let triDetail = 0;
  const nrm = new Float32Array(3);
  const tmpV = new Vector3();
  for (const c of meta.chunks) {
    const s = c.lod[lodName];
    if (!s || s.vCount === 0) continue;
    const nV = s.vCount, nF = s.fCount;
    const total = nV + nF * 4;
    const pos = new Float32Array(total * 3);
    const nor = new Float32Array(total * 3);
    const pat = new Float32Array(total * 2);
    const surf = new Uint8Array(total * 4);
    const dv = new DataView(bin, s.vOff, nV * VERTEX_BYTES);
    for (let k = 0; k < nV; k++) {
      const o = k * VERTEX_BYTES;
      const x = c.x0 + dv.getUint16(o, true) * XZ_SCALE;
      const z = c.z0 + dv.getUint16(o + 2, true) * XZ_SCALE;
      const flags = dv.getUint8(o + 13);
      pos[k * 3] = x;
      pos[k * 3 + 1] = lat.heightAt(x, z) + (flags & FLAG.raised ? KERB : 0);
      pos[k * 3 + 2] = z;
      lat.normalAt(x, z, nor, k * 3);
      pat[k * 2] = dv.getFloat32(o + 4, true);
      pat[k * 2 + 1] = dv.getFloat32(o + 8, true);
      surf[k * 4] = dv.getUint8(o + 12);
      surf[k * 4 + 1] = flags;
      surf[k * 4 + 2] = dv.getUint8(o + 14);
      surf[k * 4 + 3] = dv.getUint8(o + 15);
    }
    const idxBake = new Uint32Array(bin, s.iOff, s.iCount);
    const idx = new Uint32Array(s.iCount + nF * 6);
    idx.set(idxBake);
    let ni = s.iCount;
    // vertical faces
    const fv = new DataView(bin, s.fOff, nF * FACE_BYTES);
    let vk = nV;
    for (let f = 0; f < nF; f++) {
      const o = f * FACE_BYTES;
      const ax = fv.getFloat32(o, true), az = fv.getFloat32(o + 4, true), bx = fv.getFloat32(o + 8, true), bz = fv.getFloat32(o + 12, true);
      const kind = fv.getUint8(o + 16), extra = fv.getUint8(o + 17);
      const dx = bx - ax, dz = bz - az;
      const L = Math.hypot(dx, dz);
      if (L < 1e-4) continue;
      let nx: number, nz: number, ya0: number, ya1: number, yb0: number, yb1: number, cls: number;
      const pa = lat.heightAt(ax, az), pb = lat.heightAt(bx, bz);
      if (kind === FACE_KIND.kerb) {
        nx = dz / L; nz = -dx / L; // the low side (raised region lies on the left of a→b)
        ya0 = pa; ya1 = pa + KERB; yb0 = pb; yb1 = pb + KERB;
        cls = CLS.kerbFace;
      } else {
        const lvl = waterBodies[extra]?.level ?? pa - 3;
        nx = -dz / L; nz = dx / L; // towards the water (water interior on the left)
        ya0 = lvl - 0.6; yb0 = lvl - 0.6;
        ya1 = Math.max(pa, lvl + 0.02); yb1 = Math.max(pb, lvl + 0.02);
        cls = CLS.wall;
      }
      const u0 = ax * -nz + az * nx, u1 = bx * -nz + bz * nx;
      const put = (x: number, y: number, z: number, u: number) => {
        pos[vk * 3] = x; pos[vk * 3 + 1] = y; pos[vk * 3 + 2] = z;
        nor[vk * 3] = nx; nor[vk * 3 + 1] = 0; nor[vk * 3 + 2] = nz;
        pat[vk * 2] = u; pat[vk * 2 + 1] = y;
        surf[vk * 4] = cls; surf[vk * 4 + 1] = 0; surf[vk * 4 + 2] = 255; surf[vk * 4 + 3] = 0;
        return vk++;
      };
      const a0 = put(ax, ya0, az, u0), b0 = put(bx, yb0, bz, u1), b1 = put(bx, yb1, bz, u1), a1 = put(ax, ya1, az, u0);
      // triangle (a0, b0, b1): normal = (b0-a0) × (b1-a0)
      const ux = bx - ax, uy = yb0 - ya0, uz = bz - az;
      const wx = bx - ax, wy = yb1 - ya0, wz = bz - az;
      const tnx = uy * wz - uz * wy, tnz = ux * wy - uy * wx;
      if (tnx * nx + tnz * nz >= 0) {
        idx[ni++] = a0; idx[ni++] = b0; idx[ni++] = b1;
        idx[ni++] = a0; idx[ni++] = b1; idx[ni++] = a1;
      } else {
        idx[ni++] = a0; idx[ni++] = b1; idx[ni++] = b0;
        idx[ni++] = a0; idx[ni++] = a1; idx[ni++] = b1;
      }
    }
    // shared vertex attributes, one index buffer per tile (tile size TILE_SIZE: LOD and culling granularity)
    const aPos = new BufferAttribute(pos.subarray(0, vk * 3), 3);
    const aNor = new BufferAttribute(nor.subarray(0, vk * 3), 3);
    const aPat = new BufferAttribute(pat.subarray(0, vk * 2), 2);
    const aSurf = new Uint8BufferAttribute(surf.subarray(0, vk * 4), 4);
    const nt = CHUNK / TILE_SIZE;
    const counts = new Uint32Array(nt * nt);
    const tileOf = new Uint8Array(ni / 3);
    for (let t = 0; t < ni; t += 3) {
      const a = idx[t], b = idx[t + 1], c2 = idx[t + 2];
      const x = (pos[a * 3] + pos[b * 3] + pos[c2 * 3]) / 3, z = (pos[a * 3 + 2] + pos[b * 3 + 2] + pos[c2 * 3 + 2]) / 3;
      const ti = Math.min(nt - 1, Math.max(0, Math.floor((x - c.x0) / TILE_SIZE)));
      const tj = Math.min(nt - 1, Math.max(0, Math.floor((z - c.z0) / TILE_SIZE)));
      const k = tj * nt + ti;
      tileOf[t / 3] = k;
      counts[k] += 3;
    }
    for (let k = 0; k < nt * nt; k++) {
      if (!counts[k]) continue;
      const ix = new Uint32Array(counts[k]);
      let o = 0;
      for (let t = 0; t < ni; t += 3) if (tileOf[t / 3] === k) { ix[o++] = idx[t]; ix[o++] = idx[t + 1]; ix[o++] = idx[t + 2]; }
      const g = new BufferGeometry();
      g.setAttribute('position', aPos);
      g.setAttribute('normal', aNor);
      g.setAttribute('pat', aPat);
      g.setAttribute('surf', aSurf);
      g.setIndex(new BufferAttribute(ix, 1));
      // bounds of this tile only (the position attribute is shared by the whole chunk)
      const bb = new Box3();
      for (let q = 0; q < ix.length; q++) bb.expandByPoint(tmpV.fromArray(pos, ix[q] * 3));
      g.boundingBox = bb;
      g.boundingSphere = bb.getBoundingSphere(new Sphere());
      own(g);
      const mesh = new Mesh(g, surfMat);
      const tx0 = c.x0 + (k % nt) * TILE_SIZE, tz0 = c.z0 + Math.floor(k / nt) * TILE_SIZE;
      mesh.name = `ground ${tx0},${tz0}`;
      mesh.receiveShadow = shadows;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
      triDetail += counts[k] / 3;
      const bs = g.boundingSphere!;
      chunkMeshes.push({ mesh, fill: buildFill(tx0, tz0, TILE_SIZE), cx: bs.center.x, cz: bs.center.z, r: bs.radius });
    }
  }
  const tDetail = performance.now();

  // ───── far terrain: 20 m lattice over every 'far' block, 1.2 km chunks, each also in a 40 m version (used beyond
  // ~0.5 km): 40 m cells only where a 4 x 4 block neighbourhood is far terrain and not on the chunk border, and the
  // 20 m vertices on the edges of 40 m cells are put on those edges, so neither version has cracks.
  const fc = fcell;
  const bpf = FAR_CHUNK / BLOCK;
  let triFar = 0;
  const isFar = (bi: number, bj: number) => !blockInLod(lat.kindOfBlock(bi, bj), lodName);
  const buildFar = (ci: number, cj: number, coarse: boolean): Range | null => {
    const start = TB.idx.length;
    const W = Wl;
    const bi0 = ci * bpf, bj0 = cj * bpf, bi1 = Math.min(meta.blocks.cols, bi0 + bpf), bj1 = Math.min(meta.blocks.rows, bj0 + bpf);
    const F = quest ? 4 : 2; // coarse cell = F x F blocks
    const big = new Set<number>();
    if (coarse)
      for (let bj = Math.ceil((bj0 + 1) / F) * F; bj + F < bj1; bj += F)
        for (let bi = Math.ceil((bi0 + 1) / F) * F; bi + F < bi1; bi += F) {
          let ok = true;
          for (let j = bj - 1; j <= bj + F && ok; j++) for (let i = bi - 1; i <= bi + F && ok; i++) if (!isFar(i, j)) ok = false;
          if (ok) big.add(bj * W + bi);
        }
    const fl = (v: number) => v - (((v % F) + F) % F);
    const bigAt = (bi: number, bj: number) => big.has(fl(bj) * W + fl(bi));
    const vert = (gi: number, gj: number) => {
      if (coarse) {
        const mi = gi % F, mj = gj % F;
        if (mi !== 0 && mj === 0 && (bigAt(gi, gj) || bigAt(gi, gj - F))) {
          const a0 = gi - mi;
          return tv(gi, gj, lat.H(fc, a0, gj) + (lat.H(fc, a0 + F, gj) - lat.H(fc, a0, gj)) * (mi / F));
        }
        if (mj !== 0 && mi === 0 && (bigAt(gi, gj) || bigAt(gi - F, gj))) {
          const a0 = gj - mj;
          return tv(gi, gj, lat.H(fc, gi, a0) + (lat.H(fc, gi, a0 + F) - lat.H(fc, gi, a0)) * (mj / F));
        }
      }
      return tv(gi, gj);
    };
    for (let bj = bj0; bj < bj1; bj++)
      for (let bi = bi0; bi < bi1; bi++) {
        if (!isFar(bi, bj)) continue;
        if (coarse && bigAt(bi, bj)) {
          if (bi % F || bj % F) continue;
          cellTris(vert(bi, bj), vert(bi + F, bj), vert(bi + F, bj + F), vert(bi, bj + F));
          continue;
        }
        cellTris(vert(bi, bj), vert(bi + 1, bj), vert(bi + 1, bj + 1), vert(bi, bj + 1));
      }
    if (TB.idx.length === start) return null;
    if (!coarse) triFar += (TB.idx.length - start) / 3;
    return [start, TB.idx.length - start];
  };
  for (let cj = 0; cj < Math.ceil(meta.blocks.rows / bpf); cj++) {
    for (let ci = 0; ci < Math.ceil(meta.blocks.cols / bpf); ci++) {
      const fine = buildFar(ci, cj, false);
      if (!fine) continue;
      const coarse = buildFar(ci, cj, true);
      const cx = meta.blocks.x0 + (ci + 0.5) * FAR_CHUNK, cz = meta.blocks.z0 + (cj + 0.5) * FAR_CHUNK;
      farParts.push({ fine, coarse, cx, cz, r: FAR_CHUNK * 0.7072 });
    }
  }
  // the dynamic terrain mesh
  const allIdx = new Uint32Array(TB.idx);
  const terrainGeo = own(TB.geometry());
  const liveIdx = new Uint32Array(allIdx.length);
  terrainGeo.setIndex(new BufferAttribute(liveIdx, 1));
  const terrainMesh = new Mesh(terrainGeo, surfMat);
  terrainMesh.name = 'terrain';
  terrainMesh.frustumCulled = false;
  terrainMesh.receiveShadow = shadows;
  terrainMesh.matrixAutoUpdate = false;
  group.add(terrainMesh);
  const sel = new Uint8Array(farParts.length + chunkMeshes.length); // 0 none, 1 fine/fill, 2 coarse
  const prevSel = new Uint8Array(sel.length).fill(255);
  terrainGeo.setDrawRange(0, 0);
  group.userData.terrainStats = () => {
    const o: string[] = [];
    farParts.forEach((f, i) => { if (sel[i]) o.push(`far${i}${sel[i] === 2 ? 'c' : 'f'}:${((sel[i] === 2 ? f.coarse! : f.fine)[1] / 3) | 0}`); });
    let fills = 0;
    chunkMeshes.forEach((c, i) => { if (sel[farParts.length + i] && c.fill) fills += c.fill[1] / 3; });
    return `${o.join(' ')} fills:${fills | 0}`;
  };
  const compose = () => {
    let n = 0;
    for (let i = 0; i < farParts.length; i++) {
      const r = sel[i] === 1 ? farParts[i].fine : sel[i] === 2 ? farParts[i].coarse : null;
      if (r) { liveIdx.set(allIdx.subarray(r[0], r[0] + r[1]), n); n += r[1]; }
    }
    for (let i = 0; i < chunkMeshes.length; i++) {
      const r = sel[farParts.length + i] === 1 ? chunkMeshes[i].fill : null;
      if (r) { liveIdx.set(allIdx.subarray(r[0], r[0] + r[1]), n); n += r[1]; }
    }
    terrainGeo.setDrawRange(0, n);
    const ia = terrainGeo.index!;
    ia.clearUpdateRanges();
    ia.addUpdateRange(0, Math.max(1, n));
    ia.needsUpdate = true;
  };

  // ───── horizon ring (beyond the far plane on quest)
  if (!quest) {
    const b = new GeoBuilder();
    const x0 = meta.blocks.x0, z0 = meta.blocks.z0, x1 = x0 + meta.blocks.cols * BLOCK, z1 = z0 + meta.blocks.rows * BLOCK;
    const cxm = (x0 + x1) / 2, czm = (z0 + z1) / 2;
    const border: [number, number][] = [];
    const step = fc;
    for (let x = x0; x < x1; x += step) border.push([x, z0]);
    for (let z = z0; z < z1; z += step) border.push([x1, z]);
    for (let x = x1; x > x0; x -= step) border.push([x, z1]);
    for (let z = z1; z > z0; z -= step) border.push([x0, z]);
    const N = border.length;
    const ringD = [0, 150, 500];
    const outerD = [1500, 4000, 9000, 16000];
    const coarse = 12;
    const hBorder = border.map((p) => lat.heightAt(p[0], p[1]));
    // smoothed border heights
    const smooth = hBorder.map((_, i) => {
      let s = 0;
      for (let k = -12; k <= 12; k++) s += hBorder[(i + k + N) % N];
      return s / 25;
    });
    const plateau = (ang: number) => 135 + 35 * Math.sin(ang * 3 + 0.7) + 20 * Math.sin(ang * 7 + 2.1) + (Math.cos(ang) > 0 ? 15 : 0);
    const point = (i: number, d: number) => {
      const p = border[i % N];
      const vx = p[0] - cxm, vz = p[1] - czm;
      const r = Math.hypot(vx, vz);
      const ang = Math.atan2(vz, vx);
      const x = cxm + (vx * (r + d)) / r, z = czm + (vz * (r + d)) / r;
      const t = Math.min(1, d / 2500);
      const sm = t * t * (3 - 2 * t);
      const base = d === 0 ? hBorder[i % N] : smooth[i % N];
      const y = base + (plateau(ang) - base) * sm - (d * d) / (2 * 6.371e6) + (d > 0 ? 6 * Math.sin(x * 0.004) * Math.cos(z * 0.0037) * sm : 0);
      return [x, y, z] as const;
    };
    const rows: number[][] = [];
    for (const d of ringD) {
      const row: number[] = [];
      for (let i = 0; i <= N; i++) {
        const [x, y, z] = point(i, d);
        row.push(b.v(x, y, z, 0, 1, 0, x, z, CLS.bg));
      }
      rows.push(row);
    }
    for (const d of outerD) {
      const row: number[] = [];
      for (let i = 0; i <= N; i += coarse) {
        const [x, y, z] = point(Math.min(i, N), d);
        row.push(b.v(x, y, z, 0, 1, 0, x, z, CLS.bg));
      }
      if (row.length && (N % coarse) !== 0) {
        const [x, y, z] = point(N, d);
        row.push(b.v(x, y, z, 0, 1, 0, x, z, CLS.bg));
      }
      rows.push(row);
    }
    const stitch = (A: number[], B: number[]) => {
      // fan-stitch rows of different density (both span the full loop)
      let i = 0, j = 0;
      while (i < A.length - 1 || j < B.length - 1) {
        const ta = (i + 1) / (A.length - 1), tb = (j + 1) / (B.length - 1);
        if (j >= B.length - 1 || (i < A.length - 1 && ta <= tb)) {
          b.tri(A[i], A[i + 1], B[j], 0, 1, 0);
          i++;
        } else {
          b.tri(A[i], B[j + 1], B[j], 0, 1, 0);
          j++;
        }
      }
    };
    for (let k = 0; k + 1 < rows.length; k++) stitch(rows[k], rows[k + 1]);
    // recompute normals of the ring from the faces
    const g = b.geometry();
    g.computeVertexNormals();
    own(g);
    const mesh = new Mesh(g, surfMat);
    mesh.name = 'horizon';
    mesh.matrixAutoUpdate = false;
    group.add(mesh);
  }

  // ───── water surfaces
  {
    const b = new GeoBuilder();
    waterAreas.forEach((a, k) => {
      const lvl = waterBodies[k].level;
      const contour = a.polygon.map((p) => new Vector2(p[0], p[1]));
      const holes = (a.holes ?? []).map((h) => h.map((p) => new Vector2(p[0], p[1])));
      const tris = ShapeUtils.triangulateShape(contour, holes);
      const all: Vec2[] = [...a.polygon, ...(a.holes ?? []).flat()];
      const baseV = b.count;
      for (const p of all) b.v(p[0], lvl, p[1], 0, 1, 0, p[0], p[1], 0);
      for (const t of tris) b.tri(baseV + t[0], baseV + t[1], baseV + t[2], 0, 1, 0);
    });
    if (b.idx.length) {
      const g = own(b.geometry());
      g.deleteAttribute('pat');
      g.deleteAttribute('surf');
      const mesh = new Mesh(g, waterMat);
      mesh.name = 'water';
      mesh.receiveShadow = shadows;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
    }
  }

  // ───── bridges and tunnel portals
  let bridgeStats = { bridges: 0, portals: 0, railwayBridge: 0, retainingWalls: 0 };
  {
    const b = new GeoBuilder();
    const tpts: number[] = [];
    for (const tr of build.tracks.values()) for (let s0 = 0; s0 <= tr.length; s0 += 10) { const q = tr.sample(s0).pos; tpts.push(q[0], q[2]); }
    const nearRoute = (x: number, z: number) => {
      for (let i = 0; i < tpts.length; i += 2) if ((tpts[i] - x) ** 2 + (tpts[i + 1] - z) ** 2 < 150 * 150) return true;
      return false;
    };
    const mainOut = build.tracks.get('main-out');
    if (!mainOut) throw new Error('ground: main-out track is required to place the railway crossing bridge');
    const railwayBridge = buildRailwayCrossingBridge(b, mainOut, ground, quest ? nearRoute : undefined);
    bridgeStats = {
      ...buildBridgesAndTunnels(b, world.roads, ground, waterBodies, quest ? nearRoute : undefined),
      railwayBridge: railwayBridge ? 1 : 0,
      retainingWalls: buildTrackRetainingWalls(b, build.tracks.values(), ground, quest ? nearRoute : undefined),
    };
    if (b.idx.length) {
      const g = own(b.geometry());
      const mesh = new Mesh(g, deckMat);
      mesh.name = 'bridges';
      mesh.castShadow = shadows;
      mesh.receiveShadow = shadows;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
    }
  }
  const tEnd = performance.now();
  const info = {
    loadMs: Math.round(tLoad - t0),
    detailMs: Math.round(tDetail - tLoad),
    totalMs: Math.round(tEnd - t0),
    heightAtCalls: lat.rawCalls,
    trianglesDetail: triDetail,
    trianglesFar: triFar,
    chunks: chunkMeshes.length,
    ...bridgeStats,
    lod: lodName,
  };
  console.info('[ground] built', JSON.stringify(info));
  group.userData.info = info;
  void DIM;

  // ───── distance culling (cheap; only matters when drawDistance < camera.far)
  const drawDist = ctx.quality.drawDistance;
  const lodDist = quest ? 0 : 380;
  const camPos = new Vector3();
  let frameNo = 0;
  return {
    name: 'ground',
    group,
    update(frame: WorldFrame) {
      if ((frameNo++ & 7) !== 0) return;
      frame.camera.getWorldPosition(camPos);
      for (let i = 0; i < farParts.length; i++) {
        const f = farParts[i];
        const d = Math.hypot(f.cx - camPos.x, f.cz - camPos.z) - f.r;
        const v = d >= (quest ? 1000 : drawDist) ? 0 : f.coarse !== null && d > (quest ? 0 : 350) ? 2 : 1;
        sel[i] = v;
      }
      for (let i = 0; i < chunkMeshes.length; i++) {
        const c = chunkMeshes[i];
        const d = Math.hypot(c.cx - camPos.x, c.cz - camPos.z) - c.r;
        const inRange = d < drawDist;
        const det = inRange && d < lodDist;
        c.mesh.visible = det;
        const v = inRange && !det ? 1 : 0;
        sel[farParts.length + i] = v;
      }
      let changed = false;
      for (let i = 0; i < sel.length; i++) if (sel[i] !== prevSel[i]) { changed = true; prevSel[i] = sel[i]; }
      if (changed) compose();
    },
    dispose() {
      for (const d of disposables) d.dispose();
    },
  };
};

export default factory;
