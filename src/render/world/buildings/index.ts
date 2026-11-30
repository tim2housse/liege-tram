/**
 * 'buildings' world part: every ordinary building of the city (BuildingData not claimed by `landmark-ids.ts`).
 *
 * LODs
 *  - shell: every building, merged per 480 m super-tile (one draw call each, one uber-material): walls down to the
 *    lowest ground point, procedural painted windows with interior mapping, real roof shapes (gabled ridges parallel to
 *    the street, hipped, mansard, skillion, pyramidal, domes) with eaves overhang, parapets and rooftop plant, party-wall
 *    chimneys. Super-tiles beyond the draw distance are hidden; beyond 60 % of it only tall buildings are drawn.
 *  - near façades: street fronts of buildings within DETAIL_DIST of the track, per 120 m tile, built in background time
 *    slices as the camera approaches (and evicted behind it): recessed windows with frames, sills, lintels, surrounds,
 *    plinth, string courses, cornice, balconies, bow windows, doors, shopfronts with real names, awnings, downpipes,
 *    dormers. While a tile is shown, the shell's street walls of that tile are collapsed in the vertex shader.
 *
 * update(): per-tile distance tests and visibility flags only (no allocation).
 */
import { Frustum, Group, Matrix4, Mesh, Raycaster, Sphere, Vector2 } from 'three';
import type { WorldBuildContext, WorldFrame, WorldPart, WorldPartFactory } from '../types.ts';
import { emitFacades, type FacadeContext } from './facade.ts';
import { createBuildingMaterial, createTileStateTexture } from './material.ts';
import { Mesher } from './mesh.ts';
import { prepareAll, TILE, TILE_COLS, TILE_X0, TILE_Z0, type Prepared } from './prep.ts';
import { emitShell } from './shell.ts';
import { createSignAtlas } from './signs.ts';

const DETAIL_DIST = 75;

interface Tile {
  idx: number;
  cx: number;
  cz: number;
  preps: Prepared[];
  mesh: Mesh | null;
  state: 0 | 1 | 2; // 0 none, 1 queued/building, 2 built
  shown: boolean;
  job: Generator<void, void, void> | null;
  mesher: Mesher | null;
}

interface SuperTile {
  mesh: Mesh;
  sphere: Sphere;
  tall: boolean;
}

const factory: WorldPartFactory = async (build: WorldBuildContext): Promise<WorldPart> => {
  const T0 = performance.now();
  const { world, ground, tracks, ctx, sky } = build;
  const q = ctx.quality;
  const quest = q.tier === 'quest';
  const low = quest || q.tier === 'low';
  const group = new Group();
  group.name = 'buildings';
  const track = tracks.get('main-out') ?? [...tracks.values()][0];

  // ───── analysis
  const guilleminsS = world.stations.find((s) => s.id === 'gare-des-guillemins')?.platforms.find((p) => p.trackId === 'main-out')?.stopS;
  if (guilleminsS === undefined) throw new Error('buildings: Gare des Guillemins is missing from world stations');
  const preps = prepareAll({ buildings: world.buildings, roads: world.roads, areas: world.areas, ground, track, guilleminsS, detailDist: DETAIL_DIST, superTiles: quest ? 2 : 4 });
  const T1 = performance.now();

  // ───── shared resources
  const signNames: string[] = [];
  for (const p of preps) {
    if (!p.detailed) continue;
    if (p.b.shopName) signNames.push(p.b.shopName);
    for (const g of p.b.facade?.ground ?? []) if (g.name) signNames.push(g.name);
  }
  const atlas = createSignAtlas(signNames, quest ? 2 : 4);
  const tileTex = createTileStateTexture();
  const shellMat = createBuildingMaterial(sky, { shell: true, cheap: quest, tileState: tileTex, signAtlas: atlas.texture });
  const detailMat = createBuildingMaterial(sky, { shell: false, cheap: quest, tileState: tileTex, signAtlas: atlas.texture });

  // ───── shell, per super-tile (tall buildings separately so they can stay visible far away)
  const shellMeshers = new Map<string, Mesher>();
  for (const p of preps) {
    const tall = !quest && p.eavesY - p.gStreet > 24;
    const key = `${p.superKey}${tall ? 't' : ''}`;
    let m = shellMeshers.get(key);
    if (!m) shellMeshers.set(key, (m = new Mesher(true, 1 << 15)));
    emitShell(m, p, quest);
  }
  const supers: SuperTile[] = [];
  const shells = new Group();
  shells.name = 'shells';
  for (const [key, m] of shellMeshers) {
    if (m.empty) continue;
    const geo = m.geometry();
    const mesh = new Mesh(geo, shellMat);
    mesh.name = `shell ${key}`;
    mesh.castShadow = q.shadows;
    mesh.receiveShadow = q.shadows;
    mesh.matrixAutoUpdate = false;
    shells.add(mesh);
    supers.push({ mesh, sphere: geo.boundingSphere!.clone(), tall: key.endsWith('t') });
  }
  group.add(shells);
  const T2 = performance.now();

  // ───── near façade tiles
  const tiles: Tile[] = [];
  {
    const byIdx = new Map<number, Tile>();
    for (const p of preps) {
      if (!p.detailed) continue;
      let t = byIdx.get(p.tile);
      if (!t) {
        const tx = p.tile % TILE_COLS, tz = Math.floor(p.tile / TILE_COLS);
        t = { idx: p.tile, cx: TILE_X0 + (tx + 0.5) * TILE, cz: TILE_Z0 + (tz + 0.5) * TILE, preps: [], mesh: null, state: 0, shown: false, job: null, mesher: null };
        byIdx.set(p.tile, t);
        tiles.push(t);
      }
      t.preps.push(p);
    }
  }
  const details = new Group();
  details.name = 'facades';
  group.add(details);
  const fc: FacadeContext = { atlas, lite: quest, heightAt: (x, z) => ground.heightAt(x, z) };
  const R_ON = quest ? 75 : low ? 170 : 240; // tile centre distance (m) at which the near façades are shown
  const R_OFF = R_ON + 40;
  const R_PREFETCH = R_ON + (quest ? 80 : 160);
  const R_EVICT = R_PREFETCH + 200;

  function* tileJob(t: Tile): Generator<void, void, void> {
    const m = new Mesher(false, 1 << 14);
    t.mesher = m;
    for (const p of t.preps) {
      emitFacades(m, p, fc);
      yield;
    }
    if (!m.empty) {
      const mesh = new Mesh(m.geometry(), detailMat);
      mesh.name = `facades ${t.idx}`;
      mesh.castShadow = q.shadows;
      mesh.receiveShadow = q.shadows;
      mesh.matrixAutoUpdate = false;
      mesh.visible = false;
      details.add(mesh);
      t.mesh = mesh;
    }
    t.mesher = null;
    t.state = 2;
  }
  const queue: Tile[] = [];
  const camXZ = { x: 0, z: 0 };
  let building = false;
  let disposed = false;
  let totalBuildMs = 0;
  const pump = () => {
    if (disposed) return;
    const t0 = performance.now();
    while (queue.length && performance.now() - t0 < 7) {
      // nearest queued tile first
      let bi = 0, bd = Infinity;
      for (let i = 0; i < queue.length; i++) {
        const d = (queue[i].cx - camXZ.x) ** 2 + (queue[i].cz - camXZ.z) ** 2;
        if (d < bd) (bd = d), (bi = i);
      }
      const t = queue[bi];
      if (!t.job) t.job = tileJob(t);
      if (t.job.next().done) {
        t.job = null;
        queue.splice(bi, 1);
      }
    }
    totalBuildMs += performance.now() - t0;
    if (queue.length) setTimeout(pump, 0);
    else building = false;
  };
  const enqueue = (t: Tile) => {
    t.state = 1;
    queue.push(t);
    if (!building) {
      building = true;
      setTimeout(pump, 0);
    }
  };

  // initial tiles around the player synchronously so the first frames are complete
  const sp = track.sample(build.sim.entry.tram.state.s).pos;
  camXZ.x = sp[0];
  camXZ.z = sp[2];
  for (const t of tiles) {
    const d = Math.hypot(t.cx - sp[0], t.cz - sp[2]);
    if (d < R_ON + 60) {
      const job = tileJob(t);
      while (!job.next().done);
    }
  }
  const T3 = performance.now();

  const texData = tileTex.image.data as Uint8Array;
  const frustum = new Frustum();
  const pv = new Matrix4();
  const drawDist = q.drawDistance;
  let frameNo = 0;

  const stats = {
    buildings: preps.length,
    detailed: preps.filter((p) => p.detailed).length,
    tiles: tiles.length,
    superTiles: supers.length,
    ms: { prepare: Math.round(T1 - T0), shell: Math.round(T2 - T1), initialFacades: Math.round(T3 - T2), total: Math.round(T3 - T0) },
    shellTriangles: supers.reduce((a, s) => a + (s.mesh.geometry.index!.count / 3), 0),
    builtTiles: () => tiles.filter((t) => t.state === 2).length,
    shownTiles: () => tiles.filter((t) => t.shown).length,
    queued: () => queue.length,
    backgroundBuildMs: () => Math.round(totalBuildMs),
    facadeTriangles: () => tiles.reduce((a, t) => a + (t.mesh ? t.mesh.geometry.index!.count / 3 : 0), 0),
  };
  /** Debug: camera pose on the pavement facing the street front of the k-th detailed building nearest to s. */
  const frontView = (sArc: number, k = 0, dist = 11, eye = 1.7, filter?: (p: Prepared) => boolean) => {
    const c = track.sample(sArc).pos;
    const cands: { p: Prepared; d: number }[] = [];
    for (const p of preps) {
      if (!p.detailed || p.front < 0 || (filter && !filter(p))) continue;
      const e = p.edges[p.front];
      const d = Math.hypot((e.ax + e.bx) / 2 - c[0], (e.az + e.bz) / 2 - c[2]);
      if (d < 150) cands.push({ p, d });
    }
    cands.sort((a, b) => a.d - b.d);
    const p = cands[Math.min(k, cands.length - 1)]?.p;
    if (!p) return null;
    const e = p.edges[p.front];
    const mx = (e.ax + e.bx) / 2, mz = (e.az + e.bz) / 2;
    const px = mx + e.nx * dist, pz = mz + e.nz * dist;
    const gy = ground.heightAt(px, pz);
    return { id: p.b.id, family: p.style.family, kind: p.b.kind, shop: p.b.shopName, use: p.b.groundUse, pos: [px, gy + eye, pz], target: [mx, gy + eye + dist * 0.25, mz] };
  };
  /** Debug: what building surface is under a screen point (NDC). */
  const pick = (x: number, y: number) => {
    const rc = new Raycaster();
    rc.setFromCamera(new Vector2(x, y), ctx.camera);
    const hit = rc.intersectObject(group, true)[0];
    if (!hit || !hit.face) return null;
    const g = (hit.object as Mesh).geometry;
    const i = hit.face.a;
    const am = g.getAttribute('aM'), aw = g.getAttribute('aW'), aw2 = g.getAttribute('aW2'), ac = g.getAttribute('aCol');
    const pt = hit.point;
    let best: Prepared | null = null, bd = Infinity;
    for (const p of preps) {
      const d = Math.hypot(p.cx - pt.x, p.cz - pt.z);
      if (d < bd) (bd = d), (best = p);
    }
    return {
      mesh: hit.object.name, dist: hit.distance, point: [pt.x, pt.y, pt.z], normal: [hit.face.normal.x, hit.face.normal.y, hit.face.normal.z],
      aM: [am.getX(i), am.getY(i), am.getZ(i), am.getW(i)], aW: [aw.getX(i), aw.getY(i), aw.getZ(i), aw.getW(i)], aW2: [aw2.getX(i), aw2.getY(i), aw2.getZ(i), aw2.getW(i)],
      col: [ac.getX(i), ac.getY(i), ac.getZ(i)],
      near: best && { id: best.b.id, family: best.style.family, kind: best.b.kind, h: best.b.height, roof: best.shape, detailed: best.detailed, wallMat: best.style.wallMat },
    };
  };
  (globalThis as Record<string, unknown>).buildings = { stats, preps, tiles, supers, group, R_ON, frontView, pick };
  console.info(`[buildings] ${preps.length} buildings, prepare ${stats.ms.prepare} ms, shell ${stats.ms.shell} ms (${stats.shellTriangles} tris), initial façades ${stats.ms.initialFacades} ms`);

  return {
    name: 'buildings',
    group,
    update(frame: WorldFrame) {
      const cam = frame.camera;
      const cx = cam.position.x, cz = cam.position.z;
      camXZ.x = cx;
      camXZ.z = cz;
      const fx = frame.focusPos.x, fz = frame.focusPos.z;
      // near façade tiles
      let dirty = false;
      for (let i = 0; i < tiles.length; i++) {
        const t = tiles[i];
        const d = Math.hypot(t.cx - cx, t.cz - cz);
        if (t.state === 0 && d < R_PREFETCH) enqueue(t);
        const want = t.shown ? d < R_OFF : d < R_ON;
        const can = want && t.state === 2;
        if (can !== t.shown) {
          t.shown = can;
          if (t.mesh) t.mesh.visible = can;
          texData[t.idx] = can && t.mesh ? 255 : 0;
          dirty = true;
        }
        if (t.state === 2 && d > R_EVICT) {
          if (t.mesh) {
            details.remove(t.mesh);
            t.mesh.geometry.dispose();
            t.mesh = null;
          }
          t.state = 0;
          t.shown = false;
          texData[t.idx] = 0;
          dirty = true;
        }
      }
      if (dirty) tileTex.needsUpdate = true;
      // shell super-tiles: draw distance, frustum (kept when near: shadows), distant shadow casting off
      if ((frameNo++ & 1) === 0 || frame.dt === 0) {
        pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
        frustum.setFromProjectionMatrix(pv);
      }
      for (let i = 0; i < supers.length; i++) {
        const s = supers[i];
        const c = s.sphere.center;
        const d = Math.hypot(c.x - cx, c.z - cz) - s.sphere.radius;
        const df = Math.hypot(c.x - fx, c.z - fz) - s.sphere.radius;
        const inRange = d < (s.tall ? drawDist : drawDist * 0.6);
        s.mesh.visible = inRange && (df < 120 || frustum.intersectsSphere(s.sphere));
        s.mesh.castShadow = q.shadows && df < 150;
      }
    },
    dispose() {
      disposed = true;
      for (const s of supers) s.mesh.geometry.dispose();
      for (const t of tiles) t.mesh?.geometry.dispose();
      shellMat.dispose();
      detailMat.dispose();
      tileTex.dispose();
      atlas.dispose();
    },
  };
};

export default factory;
