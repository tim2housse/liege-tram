/**
 * 'stations' world part: the thirteen tram stops of the segment (platforms, shelters, totems, information, equipment).
 * See docs/ARCHITECTURE.md "World parts". Draw calls per station: paving, tactile, solid, glass, atlas, display
 * (both platforms of a stop are merged); everything is merged per station, so frustum culling works per stop.
 */
import {
  CanvasTexture, DoubleSide, Group, Mesh, MeshStandardMaterial, Vector3, type BufferGeometry, type Material, type Texture,
} from 'three';
import type { Vec3 } from '../../../core/contracts.ts';
import type { StationData } from '../../../world/schema.ts';
import { DIM, LAYER, applyLayer, type WorldBuildContext, type WorldFrame, type WorldPart, type WorldPartFactory } from '../types.ts';
import { computeArrivals, fmtClock, fmtEta, type Arrival } from './arrivals.ts';
import { Frame, Mesher } from './mesher.ts';
import { EDGE_IN, KERB_W, TACTILE_W, analysePlatform, buildPlatform, guidanceStrip, type PlatformGeo } from './platform.ts';
import {
  ST, bin, cctvMast, hoop, lampColumn, loudspeaker, shelter, stele, ticketMachine, totem, validator, type Buckets,
} from './props.ts';
import {
  ATLAS_H, ATLAS_W, atlasRects, atlasTexture, createDisplayCanvas, fallbackLine, makeGlass, makePaving, makeTactile, paintAtlas, rng,
  type DisplayPainter, type LineInfo, type PavingKind,
} from './textures.ts';
import { finishedGround } from '../../../world/surface.ts';

interface Character {
  note: string;
  paving: PavingKind;
  lampH: number;
  hoops: number;
}
const DEFAULT_CHAR: Character = { note: '', paving: 'slabs', lampH: 5.4, hoops: 2 };
const CHARACTER: Record<string, Character> = {
  'gare-des-guillemins': { note: 'Correspondance trains SNCB / TGV · Esplanade', paving: 'setts', lampH: 8.0, hoops: 6 },
  'petit-paradis': { note: 'Esplanade Simone Veil · Rue Paradis', paving: 'slabs', lampH: 6.5, hoops: 3 },
  'general-leman': { ...DEFAULT_CHAR, note: 'Place du Général Leman · section sur batterie jusqu’à Blonden' },
  blonden: { note: 'Avenue Blonden · Parc d’Avroy', paving: 'pavers', lampH: 5.4, hoops: 3 },
  charlemagne: { note: 'Parc d’Avroy · statue de Charlemagne', paving: 'slabs', lampH: 5.4, hoops: 4 },
  'pont-d-avroy': { note: 'Rue Pont d’Avroy · Rue Saint-Gilles', paving: 'setts', lampH: 5.4, hoops: 3 },
  sauveniere: { note: 'Le Carré · Place Xavier Neujean', paving: 'pavers', lampH: 5.4, hoops: 4 },
  opera: { note: 'Opéra Royal de Wallonie · Place de l’Opéra', paving: 'slabs', lampH: 5.4, hoops: 2 },
  'place-saint-lambert': { note: 'Place Saint-Lambert · centre piéton', paving: 'setts', lampH: 5.4, hoops: 3 },
};

/** Shared shader patch: per-vertex (glow, roughness, metalness) and night emission driven by the sky uniforms. */
function patchSurf(m: MeshStandardMaterial, mode: 'solid' | 'atlas' | 'display', uniforms: WorldBuildContext['sky']['uniforms']): void {
  m.customProgramCacheKey = () => `stationsSurf-${mode}`;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uStreetLights = uniforms.uStreetLights;
    sh.uniforms.uNight = uniforms.uNight;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 aSurf;\nvarying vec3 vSurf;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvSurf = aSurf;');
    let emissive = '';
    if (mode === 'solid') emissive = 'totalEmissiveRadiance += diffuseColor.rgb * vSurf.x * uStreetLights;';
    else if (mode === 'atlas') emissive = 'totalEmissiveRadiance *= uStreetLights * 0.5;';
    else emissive = 'totalEmissiveRadiance *= 0.9 + 4.5 * uNight;';
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSurf;\nuniform float uStreetLights;\nuniform float uNight;')
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = vSurf.y;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = vSurf.z;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>\n${emissive}`);
  };
}

async function loadLine(): Promise<LineInfo> {
  try {
    const r = await fetch('/data/line.json');
    if (!r.ok) throw new Error(String(r.status));
    const j = (await r.json()) as {
      stations: { id: string; name: string }[];
      branches: { id: string; stationIds: string[] }[];
    };
    const byId = new Map(j.stations.map((s) => [s.id, s]));
    const pick = (ids: string[]) => ids.map((i) => byId.get(i)).filter((s): s is { id: string; name: string } => !!s);
    const trunk = j.branches.find((b) => b.id === 'trunk');
    if (!trunk) throw new Error('no trunk');
    const others = j.branches.filter((b) => b.id !== 'trunk').map((b) => pick(b.stationIds.slice(1)));
    return { trunk: pick(trunk.stationIds), branches: others };
  } catch {
    return fallbackLine();
  }
}

interface PlatformRec {
  geo: PlatformGeo;
  slot: number;
  keys: string;
}
interface StationRec {
  st: StationData;
  group: Group;
  centre: Vector3;
  platforms: PlatformRec[];
  display: DisplayPainter;
  meshes: Mesh[];
  casters: Mesh[];
  visible: boolean;
  casting: boolean;
}

const factory: WorldPartFactory = async (build: WorldBuildContext): Promise<WorldPart> => {
  // ramps, outer walls and off-platform equipment meet the finished surface (raised pavements: + DIM.kerb)
  build = { ...build, ground: finishedGround(build.ground, build.surface) };
  const { ctx, world, tracks, ground, sky, sim } = build;
  const quest = ctx.quality.tier === 'quest';
  const aniso = quest ? 2 : Math.min(8, ctx.renderer.capabilities.getMaxAnisotropy());
  const group = new Group();
  group.name = 'stations';
  const disposables: { dispose(): void }[] = [];
  const own = <T extends { dispose(): void }>(o: T): T => (disposables.push(o), o);

  const line = await loadLine();

  // ───────────── shared materials ─────────────
  const solidMat = own(new MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0 }));
  patchSurf(solidMat, 'solid', sky.uniforms);
  sky.applyWetness(solidMat, { porosity: 0.35, puddles: false });

  const glassTex = own(makeGlass(aniso));
  const glassMat = own(new MeshStandardMaterial({ map: glassTex, transparent: true, side: DoubleSide, depthWrite: false, roughness: 0.04, metalness: 0, envMapIntensity: 1.4 }));

  const pavSize = quest ? 256 : 512;
  const pavings = new Map<PavingKind, MeshStandardMaterial>();
  const pavingMat = (k: PavingKind): MeshStandardMaterial => {
    let m = pavings.get(k);
    if (!m) {
      const t = makePaving(k, k === 'slabs' ? pavSize * (quest ? 1 : 2) : pavSize, aniso);
      own(t.map);
      own(t.bump);
      m = own(new MeshStandardMaterial({ map: t.map, bumpMap: t.bump, bumpScale: k === 'setts' ? 1.6 : 0.8, roughness: 0.85, metalness: 0 }));
      patchSurf(m, 'solid', sky.uniforms);
      sky.applyWetness(m, { porosity: 0.5, puddles: true, puddleScale: 3.2 });
      pavings.set(k, m);
    }
    return m;
  };
  const tact = makeTactile(quest ? 128 : 256, aniso);
  own(tact.map);
  own(tact.bump);
  const tactileMat = own(new MeshStandardMaterial({ map: tact.map, bumpMap: tact.bump, bumpScale: 2.0, roughness: 0.7, metalness: 0 }));
  patchSurf(tactileMat, 'solid', sky.uniforms);
  applyLayer(tactileMat, LAYER.decal);
  sky.applyWetness(tactileMat, { porosity: 0.4, puddles: false });

  const rects = atlasRects();
  const atlasScale = quest ? 0.5 : 1;

  // ───────────── stations ─────────────
  const recs: StationRec[] = [];
  const claimedTicket = new Set<number>();
  const ticketIdx: number[] = [];
  world.furniture.forEach((f, i) => {
    if (f.kind === 'ticketMachine') ticketIdx.push(i);
  });

  interface Pending {
    st: StationData;
    ch: Character;
    centre: Vector3;
    M: { paving: Mesher; tactile: Mesher; solid: Mesher; glass: Mesher; atlas: Mesher; display: Mesher };
    B: Buckets;
    platforms: PlatformRec[];
  }
  const pending: Pending[] = [];

  // phase 1: platforms and their equipment
  for (const st of world.stations) {
    const ch = CHARACTER[st.id] ?? DEFAULT_CHAR;
    const centre = new Vector3();
    let cnt = 0;
    for (const pl of st.platforms) for (const p of pl.polygon) {
      centre.x += p[0];
      centre.z += p[1];
      cnt++;
    }
    centre.x /= cnt;
    centre.z /= cnt;
    centre.y = ground.heightAt(centre.x, centre.z);

    const M = { paving: new Mesher(), tactile: new Mesher(), solid: new Mesher(), glass: new Mesher(), atlas: new Mesher(), display: new Mesher() };
    const B: Buckets = { solid: M.solid, glass: M.glass, atlas: M.atlas, display: M.display, quest, rects, dispSlot: 0, dispSlots: st.platforms.length };
    const rnd = rng(0x9e3779b9 ^ st.id.length * 7919 ^ st.name.charCodeAt(0));
    const platforms: PlatformRec[] = [];

    st.platforms.forEach((pl, slot) => {
      const track = tracks.get(pl.trackId);
      if (!track) return;
      // the platform top meets the tram's floor/sill (spec.floorHeight, 0.35) rather than the data's rounded 0.30 m
      // Orchestrator decision: platform top = DIM.platform (0.32 m): the real line has a 35 cm floor and a step of at most 3 cm.
      const h = Math.abs(pl.height - DIM.platform) < 0.1 ? DIM.platform : pl.height;
      const geo = analysePlatform(track, pl.trackId, pl.polygon, pl.stopS, pl.side, h);
      platforms.push({ geo, slot, keys: '' });
      B.dispSlot = slot;
      const lights = layoutPlatform(geo, ch, B, rnd, world.furniture, ticketIdx, claimedTicket, quest ? null : M.tactile);
      const glowAt = (x: number, z: number): number => {
        let g = 0;
        for (const l of lights) {
          const dx = x - l.x, dz = z - l.z;
          const q = 1 - (dx * dx + dz * dz) / (l.r * l.r);
          if (q > 0) g += l.k * q * q;
        }
        return Math.min(g, 1.1);
      };
      buildPlatform(geo, ground, { paving: M.paving, tactile: M.tactile, solid: M.solid }, ch.paving, glowAt, quest);
    });
    pending.push({ st, ch, centre, M, B, platforms });
  }

  // phase 2: data furniture off the platforms (bus shelters, other ticket machines) joins the nearest stop's buckets
  {
    const tmp = { s: 0, distance: 0, lateral: 0 };
    const place = (x: number, z: number): Frame | null => {
      let best: { id: string; s: number; d: number; lat: number } | null = null;
      for (const [id, tr] of tracks) {
        const nn = tr.nearest(x, z, undefined, undefined, tmp);
        if (!best || nn.distance < best.d) best = { id, s: nn.s, d: nn.distance, lat: nn.lateral };
      }
      if (!best || best.d > 70) return null;
      const tr = tracks.get(best.id)!;
      const sp = tr.sample(best.s);
      const th = new Vector3(sp.tangent[0], 0, sp.tangent[2]).normalize();
      const left = best.lat > 0;
      const t = left ? th.clone().negate() : th;
      const n = left ? new Vector3(th.z, 0, -th.x) : new Vector3(-th.z, 0, th.x);
      return new Frame(new Vector3(x, ground.heightAt(x, z), z), t, n, new Vector3(0, 1, 0));
    };
    world.furniture.forEach((f, i) => {
      if ((f.kind !== 'shelter' && f.kind !== 'ticketMachine') || claimedTicket.has(i)) return;
      let best: Pending | null = null;
      let bd = 200 * 200;
      for (const p of pending) {
        const d2 = (p.centre.x - f.pos[0]) ** 2 + (p.centre.z - f.pos[2]) ** 2;
        if (d2 < bd) {
          bd = d2;
          best = p;
        }
      }
      if (!best) return;
      const F = place(f.pos[0], f.pos[2]);
      if (!F) return;
      best.B.dispSlot = 0;
      if (f.kind === 'shelter') shelter(best.B, F, { L: 4.2, D: 1.2, panelEnd: '-a', named: false });
      else ticketMachine(best.B, F);
    });
  }

  // phase 3: textures, materials, meshes
  for (const { st, ch, centre, M, platforms } of pending) {
    const sg = new Group();
    sg.name = `station ${st.name}`;
    const ac = document.createElement('canvas');
    ac.width = Math.round(ATLAS_W * atlasScale);
    ac.height = Math.round(ATLAS_H * atlasScale);
    paintAtlas(ac, { name: st.name, world, centre: [centre.x, centre.z], line, note: ch.note });
    const atlasTex: CanvasTexture = own(atlasTexture(ac, aniso));
    const display = createDisplayCanvas(Math.max(1, st.platforms.length), aniso);
    own(display.texture);
    const atlasMat = own(new MeshStandardMaterial({ map: atlasTex, emissiveMap: atlasTex, emissive: 0xffffff, roughness: 0.55, metalness: 0 }));
    patchSurf(atlasMat, 'atlas', sky.uniforms);
    const dispMat = own(new MeshStandardMaterial({ map: display.texture, emissiveMap: display.texture, emissive: 0xffffff, roughness: 0.3, metalness: 0 }));
    patchSurf(dispMat, 'display', sky.uniforms);

    const meshes: Mesh[] = [];
    const casters: Mesh[] = [];
    const add = (name: string, m: Mesher, mat: Material, cast: boolean, receive: boolean) => {
      if (m.empty) return;
      const geo: BufferGeometry = own(m.geometry());
      const mesh = new Mesh(geo, mat);
      mesh.name = `${st.name} ${name}`;
      mesh.castShadow = false;
      mesh.receiveShadow = ctx.quality.shadows && receive;
      if (cast) casters.push(mesh);
      meshes.push(mesh);
      sg.add(mesh);
      if (name === 'glass') mesh.renderOrder = 2;
    };
    add('paving', M.paving, pavingMat(ch.paving), false, true);
    add('tactile', M.tactile, tactileMat, false, true);
    add('solid', M.solid, solidMat, true, true);
    add('atlas', M.atlas, atlasMat, true, true);
    add('display', M.display, dispMat, false, false);
    add('glass', M.glass, glassMat, false, false);

    group.add(sg);
    recs.push({ st, group: sg, centre, platforms, display, meshes, casters, visible: true, casting: false });
  }

  // ───────────── real-time displays ─────────────
  const arr: Arrival[] = [];
  function refreshDisplays(rec: StationRec, tod: number): void {
    for (const p of rec.platforms) {
      computeArrivals(sim, p.geo.trackId, p.geo.stopS, arr);
      const rows: [string, string][] = arr.slice(0, 2).map((a) => [`T1 ${a.dest}`.slice(0, 15), fmtEta(a)]);
      rows.push(['Bon voyage', fmtClock(tod)]);
      const key = rows.map((r) => r[0] + '|' + r[1]).join('/');
      if (key === p.keys) continue;
      p.keys = key;
      rec.display.paint(p.slot, rows);
    }
  }
  for (const rec of recs) refreshDisplays(rec, sim.env.state.timeOfDay);

  // dev hook: window.stations.cam('opera', 0, {s:-20, lat:6, up:1.7}, {s:-5, lat:2, up:1.2}, 60)
  (globalThis as Record<string, unknown>).stations = {
    recs,
    point(id: string, plat: number, s: number, lat: number, up: number): Vec3 {
      const r = recs.find((x) => x.st.id === id)!;
      const g = r.platforms[plat].geo;
      const p = g.pointAt(g.stopS + s, lat, new Vector3());
      return [p.x, p.y - g.h + up, p.z];
    },
  };

  // ───────────── update ─────────────
  let acc = 0;
  const showDist = quest ? 230 : Math.min(ctx.quality.drawDistance, 1200);
  const shadowDist = 170;
  return {
    name: 'stations',
    group,
    update(frame: WorldFrame) {
      const f = frame.focusPos;
      let near = false;
      for (const r of recs) {
        const dx = r.centre.x - f.x, dz = r.centre.z - f.z;
        const d2 = dx * dx + dz * dz;
        const vis = d2 < showDist * showDist;
        if (vis !== r.visible) {
          r.visible = vis;
          r.group.visible = vis;
        }
        const cast = ctx.quality.shadows && d2 < shadowDist * shadowDist;
        if (cast !== r.casting) {
          r.casting = cast;
          for (const m of r.casters) m.castShadow = cast;
        }
        if (d2 < 400 * 400) near = true;
      }
      acc += frame.dt;
      if (acc < 0.4 || !near) return;
      acc = 0;
      for (const r of recs) {
        const dx = r.centre.x - f.x, dz = r.centre.z - f.z;
        if (dx * dx + dz * dz < 400 * 400) refreshDisplays(r, frame.env.timeOfDay);
      }
    },
    dispose() {
      for (const d of disposables) d.dispose();
      for (const m of pavings.values()) m.dispose();
    },
  };
};

export default factory;

// ───────────────────────────── layout ─────────────────────────────

function layoutPlatform(
  geo: PlatformGeo, ch: Character, B: Buckets, rnd: () => number,
  furniture: { kind: string; pos: Vec3; tags?: Record<string, string> }[], ticketIdx: number[], claimed: Set<number>, tactile: Mesher | null,
): { x: number; z: number; r: number; k: number }[] {
  const lights: { x: number; z: number; r: number; k: number }[] = [];
  const tmpv = new Vector3();
  const { uA, uB, dOut } = geo;
  const len = uB - uA;
  const width = dOut - EDGE_IN;
  const two = len > 55;
  const L = two ? 9 : 7.5;
  const D = Math.min(1.35, width - 1.75);
  const front = dOut - D;
  const centres = two ? [uA + len * 0.27, uA + len * 0.73] : [uA + len * (0.42 + rnd() * 0.1)];
  const occupied: [number, number][] = [];
  const free = (s: number, hw: number) => occupied.every(([a, b]) => s + hw < a || s - hw > b);
  const take = (s: number, hw: number) => occupied.push([s - hw, s + hw]);
  const lat = dOut - 0.5;
  const at = (s: number, l: number) => geo.frameAt(s, l);

  centres.forEach((cs, i) => {
    take(cs, L / 2 + 0.3);
    shelter(B, at(cs, front), { L, D, panelEnd: '-a', named: true });
    for (const da of [-L * 0.3, 0, L * 0.3]) {
      geo.pointAt(cs + da, front + D * 0.45, tmpv);
      lights.push({ x: tmpv.x, z: tmpv.z, r: 3.4, k: 0.25 });
    }
    if (tactile) guidanceStrip(geo, tactile, cs - L / 2 + 1.3, front - 0.05);
    // totem in front of the name panel, information stele after the shelter
    const ts = cs - L / 2 - 1.8;
    totem(B, at(ts, lat));
    take(ts, 0.4);
    if (i === 0) {
      const ss = cs + L / 2 + 1.5;
      stele(B, at(ss, lat));
      take(ss, 0.45);
    }
  });

  // ticket machine: position from the data when it lies on the platform, else beside the first stele
  let tm: number | null = null;
  const nn = { s: 0, distance: 0, lateral: 0 };
  for (const i of ticketIdx) {
    const f = furniture[i];
    if (claimed.has(i)) continue;
    geo.track.nearest(f.pos[0], f.pos[2], undefined, undefined, nn);
    const l = -nn.lateral * geo.side;
    if (nn.s > uA + 1 && nn.s < uB - 1 && l > EDGE_IN && l < dOut + 0.8 && free(nn.s, 0.5)) {
      tm = nn.s;
      claimed.add(i);
      break;
    }
  }
  if (tm === null) {
    for (let s = centres[0] + L / 2 + 3.2; s < uB - 1; s += 1) {
      if (free(s, 0.5)) {
        tm = s;
        break;
      }
    }
  }
  if (tm !== null) {
    take(tm, 0.5);
    const F = at(tm, dOut - 0.45).rotated(0);
    ticketMachine(B, F);
  }
  // validators near the totems
  centres.forEach((cs) => {
    for (const s of [cs - L / 2 - 3.4]) if (free(s, 0.3)) {
      validator(B, at(s, EDGE_IN + KERB_W + TACTILE_W + 0.75));
      take(s, 0.3);
    }
  });
  // bins either side of the shelter
  centres.forEach((cs) => {
    for (const s of [cs + L / 2 + 0.55, cs - L / 2 - 0.7]) if (free(s, 0.3)) {
      bin(B, at(s, dOut - 0.4));
      take(s, 0.3);
    }
  });
  // lighting columns, about every 15 m, clear of the shelters
  const nL = Math.max(2, Math.round(len / 15) + 1);
  let speakers = 0;
  for (let i = 0; i < nL; i++) {
    let s = uA + 1.2 + ((len - 2.4) * i) / (nL - 1);
    if (!free(s, 0.5)) {
      // slide along to the nearest free spot
      let found = false;
      for (let d = 0.6; d < 6 && !found; d += 0.6) for (const sg of [1, -1]) if (!found && free(s + sg * d, 0.5) && s + sg * d > uA && s + sg * d < uB) {
        s += sg * d;
        found = true;
      }
      if (!found) continue;
    }
    take(s, 0.5);
    const F = at(s, dOut - 0.55);
    lampColumn(B, F, ch.lampH);
    geo.pointAt(s, dOut - 1.2, tmpv);
    lights.push({ x: tmpv.x, z: tmpv.z, r: Math.min(7, ch.lampH * 1.1), k: 0.5 });
    if (speakers < 2) {
      loudspeaker(B, F, 3.3, speakers === 0 ? 1 : -1);
      speakers++;
    }
  }
  // CCTV mast near the far end
  {
    const s = uB - 3.5;
    if (free(s, 0.4)) {
      cctvMast(B, at(s, dOut - 0.35), 1);
      take(s, 0.4);
    }
  }
  // bicycle hoops at the ends
  if (!B.quest || ch.hoops > 4) {
    const n = Math.min(ch.hoops, B.quest ? 2 : 8);
    for (let i = 0; i < n; i++) {
      const s = i % 2 === 0 ? uA + 0.4 + Math.floor(i / 2) * 0.9 : uB - 0.4 - Math.floor(i / 2) * 0.9;
      if (free(s, 0.4)) hoop(B, at(s, dOut - 0.45));
    }
  }
  return lights;
}
