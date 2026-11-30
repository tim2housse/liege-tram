/**
 * World part 'life': the bodies of src/core/life (road vehicles, parked cars, pedestrians, cyclists), the other
 * trams of the simulation, and passengers inside the player's tram.
 *
 * Draw calls: one BatchedMesh for every vehicle (all body types × 3 LODs, per-instance paint / lights / wheels in a
 * float data texture), one transparent BatchedMesh for the windows of near cars (their cabin and a seated crowd driver show
 * through; vehicleBody.ts / vehicleMat.ts), the crowd (people/: baked Microsoft Rocketbox characters, GPU-skinned from a bone texture,
 * all characters × 3 LODs + hand-held props in one BatchedMesh, plus one instanced mesh of contact shadows), one
 * BatchedMesh for the accessories (dog, pram, wheelchair, suitcase — and the procedural stand-in figures used until the
 * people assets have loaded, or if they are missing), one instanced mesh of additive light pools, plus the cheap tram
 * models of the AI trams. People assets load lazily after the world is built (`lifeRender.peopleReady()`).
 * `update` writes the instance matrices and data texels straight from the simulation's typed arrays (interpolated
 * with `life.blend(sim.alpha)`); per-agent render state (wheel angle, gait phase, appearance) lives in fixed typed
 * arrays indexed by id (no allocation per frame).
 *
 * Debug: `window.lifeRender.stats()` (instances per LOD, triangles in the camera frustum, update cost), `lineup({ what:
 * 'cast' | 'figures' | 'vehicles', … })`, `crowdFill(v)` (street-light fill on people); dev/world-life.ts `window.people`.
 */
import { BatchedMesh, Frustum, Group, Matrix4, Sphere, type BufferGeometry, type Material } from 'three';
import { PedFlag, PedKind, PedState, VehicleFlag, VehicleKind, type CityLife } from '../../../core/life/index.ts';
import type { WorldBuildContext, WorldFrame, WorldPart, WorldPartFactory } from '../types.ts';
import { carPaint, lookFor, newLook, srgbToLinear, umbrellaColour, type Look } from './appearance.ts';
import { createVehicleAtlas, DISPLAY_COUNT, PLATE_COUNT } from './atlas.ts';
import { hash01 } from './geo.ts';
import { buildPedGeometries, OPT } from './pedGeo.ts';
import { createPedMaterials, cycleLength, GEST, MODE } from './pedMat.ts';
import { RoadElevationSampler } from './roadElevation.ts';
import { createBlobs, createPools } from './pools.ts';
import { InstanceData } from './shaderUtil.ts';
import { FIG_TEXELS, writeAccessory, writeFigurePose, type FigureIn } from './pose.ts';
import { SurfaceLift } from './surface.ts';
import { OtherTrams, passengerSpots } from './trams.ts';
import { ARTIC, buildVehicleGeometries, SCOOTER, VLODS, VT, VT_COUNT, wheelInfo } from './vehicleGeo.ts';
import { BODY_SPECS, bodyParamTexture, busSeats, frontZ } from './vehicleBody.ts';
import { createVehicleMaterial, createVehicleDepthMaterial, createVehicleGlassMaterial } from './vehicleMat.ts';
import { loadPeople } from './people/assets.ts';
import { ACT, Crowd, HOLD, POOL, type PersonIn } from './people/crowd.ts';
import { createCrowdMaterials, CROWD_TEXELS } from './people/material.ts';

const SLOT_BITS = 11;
const SLOTS = 1 << SLOT_BITS; // per-agent state table size (ids hashed by their low bits)
const TAU = Math.PI * 2;

const wrap = (a: number) => a - Math.round(a / TAU) * TAU;
const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);

/** Scratch rotation (Ry(yaw)·Rx(pitch)·Rz(roll)) written into a Matrix4 with translation. */
function pose(m: Matrix4, x: number, y: number, z: number, yaw: number, pitch: number, roll: number): Matrix4 {
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
  const a0x = cy, a0y = 0, a0z = -sy;
  const a1x = sy * sp, a1y = cp, a1z = cy * sp;
  const e = m.elements;
  e[0] = cr * a0x + sr * a1x; e[1] = cr * a0y + sr * a1y; e[2] = cr * a0z + sr * a1z; e[3] = 0;
  e[4] = -sr * a0x + cr * a1x; e[5] = -sr * a0y + cr * a1y; e[6] = -sr * a0z + cr * a1z; e[7] = 0;
  e[8] = sy * cp; e[9] = -sp; e[10] = cy * cp; e[11] = 0;
  e[12] = x; e[13] = y; e[14] = z; e[15] = 1;
  return m;
}


interface Batched {
  mesh: BatchedMesh;
  /** geometry ids in the BatchedMesh */
  ids: number[];
  tris: number[];
  radius: number[];
  /** per instance: current geometry id or -1 when hidden */
  cur: Int16Array;
}

function makeBatched(name: string, geos: BufferGeometry[], instances: number, material: Material): Batched {
  let nv = 0, ni = 0;
  for (const g of geos) {
    nv += g.getAttribute('position').count;
    ni += g.getIndex()!.count;
  }
  const mesh = new BatchedMesh(Math.max(1, instances), nv, ni, material);
  mesh.name = name;
  const ids = geos.map((g) => mesh.addGeometry(g));
  for (let i = 0; i < instances; i++) {
    const id = mesh.addInstance(ids[0]);
    mesh.setVisibleAt(id, false);
  }
  mesh.frustumCulled = false;
  mesh.perObjectFrustumCulled = true;
  mesh.sortObjects = false;
  return {
    mesh, ids,
    tris: geos.map((g) => g.getIndex()!.count / 3),
    radius: geos.map((g) => g.boundingSphere?.radius ?? 5),
    cur: new Int16Array(Math.max(1, instances)).fill(-1),
  };
}

function show(b: Batched, inst: number, geo: number): void {
  if (b.cur[inst] === geo) return;
  if (b.cur[inst] < 0) b.mesh.setVisibleAt(inst, true);
  b.mesh.setGeometryIdAt(inst, b.ids[geo]);
  b.cur[inst] = geo;
}
function hide(b: Batched, inst: number): void {
  if (b.cur[inst] < 0) return;
  b.mesh.setVisibleAt(inst, false);
  b.cur[inst] = -1;
}

// ───────────────────────── vehicles: type, paint ─────────────────────────

function vehicleType(kind: number, colour: number): number {
  switch (kind) {
    case VehicleKind.Car: {
      const u = hash01(colour, 7);
      return u < 0.17 ? VT.city : u < 0.5 ? VT.hatch : u < 0.65 ? VT.saloon : u < 0.8 ? VT.estate : u < 0.9 ? VT.mpv : VT.suv;
    }
    case VehicleKind.Suv: return VT.suv;
    case VehicleKind.Van: return hash01(colour, 7) < 0.4 ? VT.cityVan : VT.van;
    case VehicleKind.Taxi: return VT.taxi;
    case VehicleKind.Bus: return VT.bus;
    case VehicleKind.ArticulatedBus: return VT.articF;
    case VehicleKind.Truck: return VT.truck;
    case VehicleKind.Bicycle: return VT.bicycle;
    case VehicleKind.Scooter: return VT.scooter;
    case VehicleKind.Emergency: return VT.ambulance;
    default: return VT.hatch;
  }
}

const paintTmp = { rgb: 0, metal: 0 };
/** paint (sRGB hex), metalness, secondary colour, variant for a body type */
function vehicleColours(type: number, colour: number, out: { paint: number; metal: number; c2: number; variant: number }): void {
  const u = hash01(colour, 11);
  out.variant = Math.floor(hash01(colour, 13) * DISPLAY_COUNT);
  out.c2 = 0x18191b;
  carPaint(colour, paintTmp);
  out.paint = paintTmp.rgb;
  out.metal = paintTmp.metal;
  switch (type) {
    case VT.van:
    case VT.cityVan:
      if (u < 0.55) { out.paint = 0xeceeec; out.metal = 0.05; } else if (u < 0.68) { out.paint = 0xa9adb2; out.metal = 0.8; }
      break;
    case VT.taxi:
      out.paint = u < 0.5 ? 0x0e0f11 : u < 0.75 ? 0x3a3c40 : 0xe9eae8;
      out.metal = 0.5;
      break;
    case VT.truck:
      if (u < 0.6) { out.paint = 0xeceeec; out.metal = 0.05; }
      out.c2 = hash01(colour, 17) < 0.75 ? 0xe6e7e4 : 0x9da3a8;
      break;
    case VT.bus:
    case VT.articF:
    case VT.articR:
      // TEC-like: yellow body, light grey lower band, roof and pods
      out.paint = 0xf2b705;
      out.metal = 0.0;
      out.c2 = 0xd5d8d9;
      break;
    case VT.bicycle:
      out.paint = [0x1a1c20, 0x2b4a7a, 0xb02a22, 0xe8e6e0, 0x3a6a3a, 0x7a7e84, 0x0e0f11, 0xd8b030][Math.floor(u * 8)];
      out.metal = 0.3;
      break;
    case VT.scooter:
      out.paint = u < 0.5 ? 0x1f8a78 : u < 0.8 ? 0x2a2c30 : 0xd8d8d4;
      out.metal = 0.2;
      break;
    case VT.ambulance:
      // variant 0 ambulance (yellow, green chequer), 1 police (white, blue/yellow chequer)
      out.variant = u < 0.6 ? 0 : 1;
      out.paint = out.variant === 0 ? 0xf2d21b : 0xf2f2ef;
      out.metal = 0.05;
      break;
  }
}

// ───────────────────────── factory ─────────────────────────

const factory: WorldPartFactory = async (build: WorldBuildContext): Promise<WorldPart> => {
  const { ctx, sim, ground, sky, world, tracks } = build;
  const life: CityLife | undefined = build.life;
  const quality = ctx.quality;
  const quest = quality.tier === 'quest';
  const shadows = quality.shadows;
  const group = new Group();
  group.name = 'life';
  const env = sky.uniforms;
  const disposables: { dispose(): void }[] = [];
  const tBuild0 = performance.now();

  // ── walking surface
  // Y of walking surfaces: ground.heightAt + pavement offset (shared SurfaceMap when the harness provides one,
  // else the ground bake) + platform tops (stations' rule). All Y sampling goes through surf.lift().
  const surf = new SurfaceLift();
  surf.addPlatforms(world, tracks, ground);
  const surfaceMap = (build as { surface?: { offsetAt(x: number, z: number): number } }).surface;
  if (surfaceMap && typeof surfaceMap.offsetAt === 'function') surf.useSurfaceMap((x, z) => surfaceMap.offsetAt(x, z));
  else if (life) await surf.loadKerbs();
  const tSurf = performance.now();
  const roadElevation = new RoadElevationSampler(world.roads, ground);

  // ── capacities
  const vCap = life ? life.vehicles.id.length : 0;
  const pCap = life ? life.pedestrians.id.length : 0;
  const parkCap = life ? (quest ? 40 : 240) : 0;
  const paxCap = quest ? 18 : 60;
  const vInstances = vCap * 2 + parkCap; // body + articulated trailer per moving vehicle, parked
  const pRider0 = pCap * 2; // pedestrians: body + accessory
  const pPax0 = pRider0 + vCap;
  const pInstances = pPax0 + paxCap;

  // ── vehicles
  const vData = new InstanceData(Math.max(1, vInstances));
  const atlas = createVehicleAtlas();
  disposables.push(atlas, vData.texture);
  const vGeo = buildVehicleGeometries();
  const bodyTex = bodyParamTexture(VT_COUNT);
  const matOpts = { data: vData, atlas, env, bodyTex, quest };
  const vMat = createVehicleMaterial(matOpts);
  const vDepth = createVehicleDepthMaterial(vData);
  // geometry index = type * VLODS + lod
  const vGeoList: BufferGeometry[] = [];
  for (let t = 0; t < VT_COUNT; t++) for (let l = 0; l < VLODS; l++) vGeoList.push(vGeo.geo[t][l]);
  const V = life ? makeBatched('vehicles', vGeoList, vInstances, vMat) : null;
  if (V) {
    V.mesh.castShadow = shadows;
    V.mesh.receiveShadow = shadows;
    V.mesh.customDepthMaterial = vDepth;
    group.add(V.mesh);
  }
  disposables.push(vMat, vDepth, bodyTex);
  for (const g of new Set(vGeoList)) disposables.push(g);
  // windows of near cars (transparent, instance k mirrors body instance k); none on quest (opaque faked windows)
  const glassIdx = new Int8Array(VT_COUNT).fill(-1);
  const gGeoList: BufferGeometry[] = [];
  vGeo.glass.forEach((g, t) => {
    if (g) {
      glassIdx[t] = gGeoList.length;
      gGeoList.push(g);
    }
  });
  const gMat = createVehicleGlassMaterial(matOpts);
  const G = life && !quest ? makeBatched('vehicle-glass', gGeoList, vInstances, gMat) : null;
  if (G) {
    G.mesh.sortObjects = true;
    G.mesh.renderOrder = 1;
    group.add(G.mesh);
  }
  disposables.push(gMat);
  for (const g of gGeoList) disposables.push(g);
  /** body instance `inst` drawn at level `lod` with pose M: sync its window instance */
  function glassAt(inst: number, type: number, lod: number, m: Matrix4): void {
    if (!G) return;
    if (lod === 0 && glassIdx[type] >= 0) {
      G.mesh.setMatrixAt(inst, m);
      show(G, inst, glassIdx[type]);
    } else hide(G, inst);
  }

  // ── figures
  const pData = new InstanceData(Math.max(1, pInstances), FIG_TEXELS);
  disposables.push(pData.texture);
  const pGeo = buildPedGeometries();
  const pMats = createPedMaterials(pData, env);
  disposables.push(pMats.material, pMats.depth);
  // geometry index: 0..2 human LOD, 3..4 dog, 5 pram, 6 wheelchair, 7 suitcase
  const G_HUMAN = 0, G_DOG = 3, G_PRAM = 5, G_CHAIR = 6, G_CASE = 7;
  const pGeoList = [...pGeo.human, ...pGeo.dog, pGeo.pram, pGeo.wheelchair, pGeo.suitcase];
  for (const g of pGeoList) disposables.push(g);
  const P = makeBatched('figures', pGeoList, pInstances, pMats.material);
  P.mesh.castShadow = shadows;
  P.mesh.receiveShadow = shadows;
  P.mesh.customDepthMaterial = pMats.depth;
  group.add(P.mesh);

  // ── crowd: real people (baked Rocketbox characters), loaded lazily; the procedural figures stand in until then
  // + seated passengers of the near buses (front sections), first come first served
  const busPaxCap = life && !quest ? 28 : 0;
  const crowdCap = pCap + vCap + paxCap + busPaxCap;
  const iBus0 = pCap + vCap + paxCap;
  const seatsOf: (number[][] | null)[] = [];
  for (let t = 0; t < VT_COUNT; t++) seatsOf.push(BODY_SPECS[t]?.bus && t !== VT.articR ? busSeats(BODY_SPECS[t]) : null);
  let busPaxUsed = 0;
  /** passengers on the seats of bus `id` drawn at pose (cx, y, cz, yaw) */
  function busPassengers(c: Crowd, id: number, type: number, cx: number, y: number, cz: number, yaw: number, d2: number): void {
    const seats = seatsOf[type];
    if (!seats) return;
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    for (let k = 0; k < seats.length && busPaxUsed < busPaxCap; k++) {
      if (hash01(id, 60 + k) > 0.42) continue;
      const lx = seats[k][0], ly = seats[k][1], lz = seats[k][2];
      pin.key = 0x40000000 + ((id & 0xffff) << 6) + k; pin.slot = 3300 + busPaxUsed; pin.seed = (id * 31 + k * 7919) >>> 0; pin.pool = POOL.passenger;
      pin.act = ACT.sit; pin.hold = HOLD.none; pin.v = 0; pin.phase = 0; pin.d2 = d2; pin.backpack = false; pin.umbrella = 0; pin.char = -1;
      c.person(iBus0 + busPaxUsed, pin, cx + lx * cy + lz * sy, y + ly, cz - lx * sy + lz * cy, yaw);
      busPaxUsed++;
    }
  }
  const crowdData = new InstanceData(Math.max(1, crowdCap * 3), CROWD_TEXELS);
  disposables.push(crowdData.texture);
  let crowd: Crowd | null = null;
  let crowdUniforms: Record<string, import('three').IUniform> | null = null;
  let disposed = false;
  // `globalThis.LIFE_PEOPLE = false` before the part is built keeps the procedural figures (A/B measurements)
  const wantPeople = (globalThis as { LIFE_PEOPLE?: boolean }).LIFE_PEOPLE !== false;
  const crowdLoad = (wantPeople ? loadPeople(quest, ctx.renderer.capabilities.getMaxAnisotropy()) : Promise.reject(new Error('disabled')))
    .then((A) => {
      if (disposed) {
        A.dispose();
        return;
      }
      const msaa = (ctx.renderer.getContext().getContextAttributes()?.antialias ?? false) && !quest;
      const cm = createCrowdMaterials(crowdData, A.bones, A.atlas, env, A.manifest.bones.length, msaa);
      crowdUniforms = cm.uniforms;
      const c = new Crowd(A, crowdCap, crowdData, cm.material, quest);
      c.mesh.castShadow = shadows;
      c.mesh.receiveShadow = shadows;
      c.mesh.customDepthMaterial = cm.depth;
      group.add(c.mesh, c.blobs);
      disposables.push(cm.material, cm.depth, c, A);
      crowd = c;
    })
    .catch((e: unknown) => console.warn('life: people assets unavailable, keeping procedural figures', e));
  const pin: PersonIn = { key: 0, slot: 0, seed: 0, pool: 0, act: 0, hold: 0, v: 0, phase: 0, d2: 0, backpack: false, umbrella: 0, char: -1, dist: -1 };
  const iRider0 = pCap, iPax0 = pCap + vCap;
  const poolOf = (kind: number) =>
    kind === PedKind.Child ? POOL.child : kind === PedKind.Elderly ? POOL.elderly : kind === PedKind.Jogger ? POOL.jogger : kind === PedKind.Student ? POOL.student : POOL.adult;

  // ── light pools
  const pools = life ? createPools(vCap, { ...env, uFogDensity: env.uFogDensity }) : null;
  if (pools) {
    group.add(pools);
    disposables.push(pools.geometry, pools.material as Material);
  }
  const poolAttr = pools ? (pools.geometry.getAttribute('iPool') as import('three').InstancedBufferAttribute) : null;
  const blobs = life ? createBlobs(vInstances) : null;
  if (blobs) {
    blobs.count = vInstances;
    group.add(blobs);
    disposables.push(blobs.geometry, blobs.material as Material);
  }
  const blobArr = blobs ? blobs.instanceMatrix.array as Float32Array : null;
  /** contact shadow under vehicle instance `inst`, from its pose matrix M (w = 0 hides it) */
  function blob(inst: number, m: Matrix4, w: number, l: number): void {
    if (!blobArr) return;
    const o = inst * 16, e = m.elements;
    for (let k = 0; k < 16; k++) blobArr[o + k] = e[k];
    for (let k = 0; k < 3; k++) {
      blobArr[o + k] *= w;
      blobArr[o + 8 + k] *= l;
    }
    blobArr[o + 13] += 0.02;
  }

  // ── other trams and passengers
  const trams = new OtherTrams(sim, quality, group);
  const spots = passengerSpots(sim, quality);
  const paxLooks: Look[] = [];
  const cold0 = coldness(sim.env.state.dayOfYear, sim.env.state.timeOfDay);
  for (let k = 0; k < Math.min(paxCap, spots.length); k++) {
    const u = hash01(k, 99);
    paxLooks.push(lookFor(9000 + k * 13, u < 0.12 ? PedKind.Elderly : u < 0.3 ? PedKind.Student : u < 0.35 ? PedKind.Child : PedKind.Adult, cold0, newLook()));
  }

  // ── per-agent state (vehicles)
  const vs = {
    owner: new Int32Array(SLOTS).fill(-1),
    type: new Uint8Array(SLOTS),
    paint: new Float32Array(SLOTS * 3),
    c2: new Float32Array(SLOTS * 3),
    metal: new Float32Array(SLOTS),
    plate: new Uint8Array(SLOTS),
    variant: new Uint8Array(SLOTS),
    occ: new Uint8Array(SLOTS),
    blink: new Float32Array(SLOTS),
    roll: new Float32Array(SLOTS),
    steer: new Float32Array(SLOTS),
    pitch: new Float32Array(SLOTS),
    broll: new Float32Array(SLOTS),
    lastYaw: new Float32Array(SLOTS),
    lastSpeed: new Float32Array(SLOTS),
    acc: new Float32Array(SLOTS),
    yawRate: new Float32Array(SLOTS),
    trailer: new Float32Array(SLOTS),
    lastX: new Float32Array(SLOTS),
    lastZ: new Float32Array(SLOTS),
    dist: new Float32Array(SLOTS),
    // rider look (bicycles / scooters)
    rLook: [] as Look[],
  };
  for (let i = 0; i < SLOTS; i++) vs.rLook.push(newLook());
  // ── per-agent state (pedestrians)
  const ps = {
    owner: new Int32Array(SLOTS).fill(-1),
    look: [] as Look[],
    umb: new Float32Array(SLOTS),
    phase: new Float32Array(SLOTS),
    dogPhase: new Float32Array(SLOTS),
    dist: new Float32Array(SLOTS),
    lastX: new Float32Array(SLOTS),
    lastZ: new Float32Array(SLOTS),
    v: new Float32Array(SLOTS),
    dogS: new Float32Array(SLOTS),
  };
  for (let i = 0; i < SLOTS; i++) ps.look.push(newLook());

  const colTmp = { paint: 0, metal: 0, c2: 0, variant: 0 };
  const lin = new Float32Array(3);
  const M = new Matrix4();
  let cold = cold0;

  function initVehicleSlot(s: number, id: number, kind: number, colour: number): void {
    vs.owner[s] = id;
    const type = vehicleType(kind, colour);
    vs.type[s] = type;
    vehicleColours(type, colour, colTmp);
    srgbToLinear(colTmp.paint, vs.paint, s * 3);
    srgbToLinear(colTmp.c2, vs.c2, s * 3);
    vs.metal[s] = colTmp.metal;
    vs.variant[s] = colTmp.variant;
    vs.plate[s] = Math.floor(hash01(id, 5) * PLATE_COUNT);
    vs.occ[s] = (hash01(id, 6) < 0.3 ? 1 : 0) + (hash01(id, 8) < 0.2 ? 2 : 0);
    vs.blink[s] = hash01(id, 9);
    vs.roll[s] = hash01(id, 10) * TAU;
    vs.steer[s] = 0;
    vs.pitch[s] = 0;
    vs.broll[s] = 0;
    vs.acc[s] = 0;
    vs.yawRate[s] = 0;
    vs.dist[s] = hash01(id, 12) * 10;
    vs.lastYaw[s] = NaN;
    if (type === VT.bicycle || type === VT.scooter) lookFor((id * 2654435761) >>> 0, PedKind.Adult, cold, vs.rLook[s]);
  }

  function writeVehicleData(inst: number, s: number, flags: number): void {
    vData.set(inst, 0, vs.paint[s * 3], vs.paint[s * 3 + 1], vs.paint[s * 3 + 2], flags);
    vData.set(inst, 1, vs.roll[s], vs.steer[s], vs.pitch[s], vs.broll[s]);
    vData.set(inst, 2, vs.plate[s], vs.variant[s], vs.blink[s], vs.metal[s]);
    const two = vs.type[s] === VT.bicycle || vs.type[s] === VT.scooter;
    vData.set(inst, 3, vs.c2[s * 3], vs.c2[s * 3 + 1], vs.c2[s * 3 + 2], (two ? 1 : 0) + 2 * vs.occ[s]);
  }

  const figIn: FigureIn = { phase: 0, speed: 0, mode: 0, gest: 0, opts: 0, hS: 1, wS: 1, extra: 0, t: 0, skin: 0, hair: 0, top: 0, bottom: 0, shoes: 0, accent: 0, outer: 0, lowerLeg: 0 };
  let timeNow = 0;
  function writeFigure(inst: number, look: Look, phase: number, speed: number, mode: number, gest: number, opts: number, extra: number, seed: number, accent: number): void {
    const f = figIn;
    f.phase = phase; f.speed = speed; f.mode = mode; f.gest = gest; f.opts = opts; f.hS = look.hS; f.wS = look.wS; f.extra = extra;
    f.t = timeNow + seed * 61;
    f.skin = look.skin; f.hair = look.hair; f.top = look.top; f.bottom = look.bottom; f.shoes = look.shoes; f.accent = accent; f.outer = look.outer; f.lowerLeg = look.lowerLeg;
    writeFigurePose(pData.data, inst, f);
  }

  // ── parked vehicles (re-selected around the focus every few seconds)
  let parkFX = Infinity, parkFZ = Infinity, parkTimer = 0;
  const parkType = new Uint8Array(Math.max(1, parkCap));
  const parkX = new Float32Array(Math.max(1, parkCap)), parkZ = new Float32Array(Math.max(1, parkCap));
  function refreshParked(fx: number, fz: number): void {
    if (!life || !V) return;
    const pk = life.parked;
    let R = quest ? 110 : 230;
    let n = 0;
    for (let pass = 0; pass < 3; pass++) {
      n = 0;
      const R2 = R * R;
      for (let i = 0; i < pk.count; i++) {
        if (!pk.active[i]) continue;
        const dx = pk.x[i] - fx, dz = pk.z[i] - fz;
        if (dx * dx + dz * dz < R2) n++;
      }
      if (n <= parkCap) break;
      R *= Math.sqrt(parkCap / n) * 0.97;
    }
    const R2 = R * R;
    let k = 0;
    for (let i = 0; i < pk.count && k < parkCap; i++) {
      if (!pk.active[i]) continue;
      const x = pk.x[i], z = pk.z[i];
      const dx = x - fx, dz = z - fz;
      if (dx * dx + dz * dz >= R2) continue;
      const inst = vCap * 2 + k;
      const type = vehicleType(pk.kind[i], pk.colour[i]);
      const yaw = pk.yaw[i];
      const wb = wheelInfo(type).wb;
      const fxw = -Math.sin(yaw) * wb * 0.5, fzw = -Math.cos(yaw) * wb * 0.5;
      const yf = roadElevation.heightAt(x + fxw, z + fzw, yaw, ground.heightAt(x + fxw, z + fzw));
      const yr = roadElevation.heightAt(x - fxw, z - fzw, yaw, ground.heightAt(x - fxw, z - fzw));
      pose(M, x, (yf + yr) * 0.5, z, yaw, Math.atan2(yf - yr, Math.max(wb, 0.5)), 0);
      V.mesh.setMatrixAt(inst, M);
      blob(inst, M, pk.width[i] + 0.45, pk.length[i] + 0.6);
      vehicleColours(type, pk.colour[i], colTmp);
      srgbToLinear(colTmp.paint, lin, 0);
      vData.set(inst, 0, lin[0], lin[1], lin[2], VehicleFlag.Stopped);
      vData.set(inst, 1, hash01(i, 3) * TAU, 0, 0, 0);
      vData.set(inst, 2, Math.floor(hash01(i, 5) * PLATE_COUNT), colTmp.variant, 0, colTmp.metal);
      srgbToLinear(colTmp.c2, lin, 0);
      // parked: nobody inside (occupancy bit 4 = no driver)
      vData.set(inst, 3, lin[0], lin[1], lin[2], 2 * 4);
      parkType[k] = type;
      parkX[k] = x;
      parkZ[k] = z;
      const lod = vLod((x - camPos.x) ** 2 + (z - camPos.z) ** 2);
      show(V, inst, type * VLODS + lod);
      glassAt(inst, type, lod, M);
      k++;
    }
    for (; k < parkCap; k++) {
      hide(V, vCap * 2 + k);
      if (G) hide(G, vCap * 2 + k);
      blob(vCap * 2 + k, M, 0, 0);
    }
    parkedShown = Math.min(parkCap, n);
  }
  let parkedShown = 0;

  // ── stats
  const frustum = new Frustum();
  const sph = new Sphere();
  const projView = new Matrix4();
  const counters = { vehicles: 0, vehNear: 0, trailers: 0, parked: 0, figures: 0, lod: [0, 0, 0], accessories: 0, riders: 0, drivers: 0, passengers: 0 };
  let updateMs = 0;
  let lastCamera: import('three').PerspectiveCamera | null = null;
  function inViewTris(b: Batched, camera: import('three').PerspectiveCamera): { instances: number; triangles: number } {
    projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projView);
    let n = 0, tris = 0;
    const tmp = new Matrix4();
    for (let i = 0; i < b.cur.length; i++) {
      const g = b.cur[i];
      if (g < 0) continue;
      b.mesh.getMatrixAt(i, tmp);
      sph.center.setFromMatrixPosition(tmp);
      sph.radius = b.radius[g];
      if (!frustum.intersectsSphere(sph)) continue;
      n++;
      tris += b.tris[g];
    }
    return { instances: n, triangles: tris };
  }
  function crowdInView(c: Crowd, camera: import('three').PerspectiveCamera): { instances: number; triangles: number } {
    projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(projView);
    const tmp = new Matrix4();
    return c.triangles((i) => {
      c.mesh.getMatrixAt(i, tmp);
      sph.center.setFromMatrixPosition(tmp);
      sph.center.y += 0.9;
      sph.radius = 1.2;
      return frustum.intersectsSphere(sph);
    });
  }
  const debug = {
    /** resolves when the people assets are loaded (or failed) */
    peopleReady: () => crowdLoad.then(() => !!crowd),
    crowd: () => crowd,
    /** street-light fill on people at night (irradiance scale, default 1) */
    crowdFill(v: number) {
      if (crowdUniforms) crowdUniforms.uLampFill.value = v;
      return v;
    },
    stats() {
      const cam = lastCamera;
      const v = V && cam ? inViewTris(V, cam) : { instances: 0, triangles: 0 };
      const vg = G && cam ? inViewTris(G, cam) : { instances: 0, triangles: 0 };
      const p = cam ? inViewTris(P, cam) : { instances: 0, triangles: 0 };
      const cr = crowd && cam ? crowdInView(crowd, cam) : null;
      return {
        counters: { ...counters, lod: [...counters.lod], crowd: crowd ? { ...crowd.counters, lod: [...crowd.counters.lod] } : 'loading' },
        inView: { vehicles: v, vehicleGlass: vg, figures: p, crowd: cr, aiTramsVisible: trams.visibleCount() },
        updateMs: +updateMs.toFixed(3),
        buildMs: Math.round(tBuild1 - tBuild0),
        surfaceMs: Math.round(tSurf - tBuild0),
        surface: { kerbTriangles: surf.kerbTriangles, platformCells: surf.platformCells, tiles: surf.tileCount, source: surf.source },
        capacities: { vehicles: vCap, parked: parkCap, pedestrians: pCap, passengers: paxCap, instancesV: vInstances, instancesP: pInstances },
      };
    },
    life,
    data: () => ({ v: vData, p: pData }),
    lift: (x: number, z: number) => surf.lift(x, z),
    /**
     * Static line-up for close-up checks (replaces the simulated agents until `lineup(null)`):
     * lineup({ x, z, yaw, what: 'figures' | 'vehicles', flags, speed }) — figures walk on the spot at `speed`.
     */
    lineup(o: { x: number; z: number; yaw?: number; what?: 'figures' | 'vehicles' | 'cast'; flags?: number; speed?: number; spacing?: number; clip?: string; only?: number; turn?: number; lod?: number; seed?: number; paint?: number; metal?: number; empty?: boolean; list?: PosedVehicle[] } | null) {
      lineup = o ? { x: o.x, z: o.z, yaw: o.yaw ?? 0, what: o.what ?? 'figures', flags: o.flags ?? 0, speed: o.speed ?? 1.3, t: 0, spacing: o.spacing ?? 0.95, clip: o.clip ?? 'idle', only: o.only ?? -1, turn: o.turn ?? 0, lod: o.lod ?? -1, seed: o.seed ?? -1, paint: o.paint ?? -1, metal: o.metal ?? 0.5, empty: o.empty ?? false, list: o.list ?? null } : null;
      return lineup ? 'on' : 'off';
    },
    /** freeze the line-up clock at t seconds (null: run again) */
    lineupTime(t: number | null) {
      lineupFrozen = t;
      return t;
    },
  };
  (globalThis as Record<string, unknown>).lifeRender = debug;

  // ───────────────────────── per frame ─────────────────────────
  const camPos = { x: 0, y: 0, z: 0 };
  // vehicles: near level (cabin, cut windows, drivers) / mid / far
  const vNear2 = quest ? -1 : 26 ** 2;
  const vMid2 = (quest ? 40 : 70) ** 2;
  const vLod = (d2: number) => (d2 < vNear2 ? 0 : d2 < vMid2 ? 1 : 2);
  const vMax2 = 520 ** 2;
  const p0Dist2 = quest ? -1 : 17 ** 2;
  const p1Dist2 = (quest ? 22 : 60) ** 2;
  const pMax2 = (quest ? 160 : 300) ** 2;

  type PosedVehicle = { type: number; x: number; z: number; yaw: number; seed?: number; flags?: number; empty?: boolean };
  let lineup: { x: number; z: number; yaw: number; what: 'figures' | 'vehicles' | 'cast'; flags: number; speed: number; t: number; spacing: number; clip: string; only: number; turn: number; lod: number; seed: number; paint: number; metal: number; empty: boolean; list: PosedVehicle[] | null } | null = null;
  const lineLook = newLook();
  let lineupFrozen: number | null = null;
  function renderLineup(dt: number): void {
    const L = lineup!;
    if (lineupFrozen !== null) L.t = lineupFrozen;
    else L.t += dt;
    for (let i = 0; i < P.cur.length; i++) hide(P, i);
    if (V) for (let i = 0; i < V.cur.length; i++) hide(V, i);
    if (G) for (let i = 0; i < G.cur.length; i++) hide(G, i);
    if (blobs) {
      for (let i = 0; i < vInstances; i++) blob(i, M, 0, 0);
      blobs.instanceMatrix.needsUpdate = true;
    }
    const rx = Math.cos(L.yaw), rz = -Math.sin(L.yaw);
    const at = (k: number, sp: number) => [L.x + rx * k * sp, L.z + rz * k * sp] as const;
    if (crowd) {
      crowd.begin(timeNow, dt);
      crowd.hideAll();
    }
    if (crowd && L.what !== 'vehicles') {
      lineupCrowd(crowd, L, at);
    } else if (L.what === 'figures') {
      const list: [number, number, number, number][] = [
        // kind, mode, gesture, accessory geometry (-1 none)
        [PedKind.Adult, MODE.walk, 0, -1], [PedKind.Adult, MODE.walk, 0, -1], [PedKind.Child, MODE.walk, 0, -1], [PedKind.Elderly, MODE.walk, 0, -1],
        [PedKind.Jogger, MODE.run, 0, -1], [PedKind.DogWalker, MODE.walk, GEST.leash, G_DOG], [PedKind.Pram, MODE.walk, GEST.push, G_PRAM],
        [PedKind.Wheelchair, MODE.wheelchair, 0, G_CHAIR], [PedKind.Suitcase, MODE.walk, GEST.suitcase, G_CASE], [PedKind.Student, MODE.walk, 0, -1],
        [PedKind.Adult, MODE.walk, GEST.umbrella, -1], [PedKind.Adult, MODE.idle, GEST.phone, -1], [PedKind.Adult, MODE.idle, 0, -1],
        [PedKind.Adult, MODE.sit, 0, -1], [PedKind.Adult, MODE.cycle, 0, -2], [PedKind.Adult, MODE.scooter, 0, -3], [PedKind.Adult, MODE.stumble, 0, -1],
      ];
      list.forEach(([kind, mode, g, acc], k) => {
        const [x, z] = at(k - list.length / 2, 1.7);
        lookFor(1000 + k * 7919, kind, cold, lineLook);
        let gest = lineLook.gest | g;
        let opts = lineLook.opts;
        let accent = lineLook.accent;
        if (g & GEST.umbrella) { opts |= 1 << OPT.umbrella; accent = umbrellaColour(5); }
        if (g & GEST.phone) opts |= 1 << OPT.phone;
        const run = mode === MODE.run;
        const v = mode === MODE.walk || mode === MODE.stumble ? (kind === PedKind.Elderly ? 0.95 : kind === PedKind.Child ? 1.1 : L.speed) : run ? 3.0 : mode === MODE.cycle ? 4.5 : 0;
        const ph = mode === MODE.cycle ? (L.t * v) / 5.6 : (L.t * v) / cycleLength(v, lineLook.hS, run);
        const y = ground.heightAt(x, z) + surf.lift(x, z);
        pose(M, x, y, z, L.yaw, 0, 0);
        P.mesh.setMatrixAt(k, M);
        writeFigure(k, lineLook, mode === MODE.wheelchair ? L.t * 1.0 : ph - Math.floor(ph), v, mode, gest, opts, mode === MODE.sit ? 0.45 : mode === MODE.wheelchair ? 0.5 : 0, hash01(k, 1), accent);
        show(P, k, G_HUMAN + (k % 1 === 0 ? 0 : 0));
        const ia = list.length + k;
        if (acc >= 0) {
          const hS = lineLook.hS;
          const fx = -Math.sin(L.yaw), fz = -Math.cos(L.yaw);
          let ax = x, az = z;
          if (acc === G_DOG) { ax = x + rx * (-0.24 * hS - 0.42) - fx * (-0.36 * hS - 0.62); az = z + rz * (-0.24 * hS - 0.42) - fz * (-0.36 * hS - 0.62); }
          if (acc === G_PRAM) { ax = x + fx * (0.4 * hS + 0.38); az = z + fz * (0.4 * hS + 0.38); }
          if (acc === G_CASE) { ax = x - fx * (0.19 * hS + 0.47) + rx * 0.26 * hS; az = z - fz * (0.19 * hS + 0.47) + rz * 0.26 * hS; }
          pose(M, ax, ground.heightAt(ax, az) + surf.lift(ax, az), az, L.yaw, 0, 0);
          P.mesh.setMatrixAt(ia, M);
          if (acc === G_DOG) {
            writeAccessory(pData.data, ia, MODE.dog, ((L.t * v) / 0.95) % 1, v, 0.3, 1, 0x6a4a2a, 0xd8c8a8, 0, 0xb02a22);
          } else {
            writeAccessory(pData.data, ia, MODE.object, L.t * v, v, 0, 1, 0, 0, acc === G_PRAM ? 0x1d2a44 : 0x1a1b1e, acc === G_CASE ? 0x8a1c22 : 0x222222);
          }
          show(P, ia, acc);
        }
        if (acc <= -2 && V) {
          const type = acc === -2 ? VT.bicycle : VT.scooter;
          const s = SLOTS - 1 - k;
          initVehicleSlot(s, 777000 + k, type === VT.bicycle ? VehicleKind.Bicycle : VehicleKind.Scooter, 12345 + k);
          vs.roll[s] = -(L.t * v) / wheelInfo(type).R;
          pose(M, x, roadElevation.heightAt(x, z, L.yaw, ground.heightAt(x, z)), z, L.yaw, 0, 0);
          V.mesh.setMatrixAt(k, M);
          writeVehicleData(k, s, L.flags);
          show(V, k, type * VLODS);
        }
      });
    } else if (V && L.list) {
      // posed vehicles (dev: queues, parked rows): { type, x, z, yaw, seed?, flags?, empty? }
      L.list.forEach((e, k) => {
        const t = e.type;
        const sl = SLOTS - 1 - k;
        initVehicleSlot(sl, 556000 + k * 7, VehicleKind.Car, e.seed ?? 900 + k * 131);
        vs.type[sl] = t;
        if (e.empty) vs.occ[sl] = 4;
        const y = roadElevation.heightAt(e.x, e.z, e.yaw, ground.heightAt(e.x, e.z));
        pose(M, e.x, y, e.z, e.yaw, 0, 0);
        V.mesh.setMatrixAt(k, M);
        writeVehicleData(k, sl, e.flags ?? L.flags);
        show(V, k, t * VLODS + vLod((e.x - camPos.x) ** 2 + (e.z - camPos.z) ** 2));
        glassAt(k, t, V.cur[k] % VLODS, M);
        blob(k, M, (BODY_SPECS[t]?.W ?? 2.5) + 0.45, vGeo.length[t] + 0.6);
        const sp = BODY_SPECS[t];
        if (crowd && sp && sp.seatY > 0 && !e.empty && V.cur[k] % VLODS === 0) {
          const lx = sp.driverX ?? -0.37, lz = sp.zFS + frontZ(sp) + 0.05, cyw = Math.cos(e.yaw), syw = Math.sin(e.yaw);
          pin.key = 0x31000000 + k; pin.slot = 2048 + 900 + k; pin.seed = 4000 + k * 77; pin.pool = POOL.adult;
          pin.act = ACT.sit; pin.hold = HOLD.none; pin.v = 0; pin.phase = 0; pin.d2 = (e.x - camPos.x) ** 2 + (e.z - camPos.z) ** 2;
          pin.backpack = false; pin.umbrella = 0; pin.char = -1;
          crowd.person(iRider0 + k, pin, e.x + lx * cyw + lz * syw, y + sp.seatY, e.z - lx * syw + lz * cyw, e.yaw);
        }
      });
    } else if (V) {
      let off = 0;
      const vlod = L.lod >= 0 ? L.lod : 0;
      for (let t = 0; t < VT_COUNT; t++) {
        if (t === VT.articR) continue;
        if (L.only >= 0 && t !== L.only) continue;
        const w = t === VT.bicycle || t === VT.scooter ? 1.2 : t >= VT.truck && t <= VT.articF ? 3.4 : 2.6;
        off += w / 2;
        const [x, z] = L.only >= 0 ? at(0, 0) : at(off, 1);
        off += w / 2 + 0.6;
        const s = SLOTS - 1 - t;
        const kind = t === VT.bus ? VehicleKind.Bus : t === VT.articF ? VehicleKind.ArticulatedBus : t === VT.truck ? VehicleKind.Truck : t === VT.van || t === VT.cityVan ? VehicleKind.Van : t === VT.taxi ? VehicleKind.Taxi : t === VT.ambulance ? VehicleKind.Emergency : t === VT.suv ? VehicleKind.Suv : t === VT.bicycle ? VehicleKind.Bicycle : t === VT.scooter ? VehicleKind.Scooter : VehicleKind.Car;
        initVehicleSlot(s, 555000 + t * 3, kind, L.seed >= 0 ? L.seed : 4242 + t * 977);
        vs.type[s] = t;
        if (L.paint >= 0) {
          srgbToLinear(L.paint, vs.paint, s * 3);
          vs.metal[s] = L.metal;
        }
        if (L.empty) vs.occ[s] = 4;
        vs.roll[s] = -(L.t * L.speed) / wheelInfo(t).R;
        const len = vGeo.length[t];
        const fx = -Math.sin(L.yaw), fz = -Math.cos(L.yaw);
        const cx = x + fx * (len / 2), cz = z + fz * (len / 2);
        pose(M, cx, ground.heightAt(cx, cz), cz, L.yaw, 0, 0);
        V.mesh.setMatrixAt(t, M);
        writeVehicleData(t, s, L.flags);
        show(V, t, t * VLODS + vlod);
        glassAt(t, t, vlod, M);
        if (t !== VT.bicycle && t !== VT.scooter) blob(t, M, (BODY_SPECS[t]?.W ?? 2.5) + 0.45, len + 0.6);
        if (crowd && vlod === 0 && BODY_SPECS[t] && BODY_SPECS[t].seatY > 0 && !L.empty) {
          const sp = BODY_SPECS[t];
          const lx = sp.driverX ?? -0.37, lz = sp.zFS + frontZ(sp) + 0.05;
          const cyw = Math.cos(L.yaw), syw = Math.sin(L.yaw);
          pin.key = 0x30000000 + t; pin.slot = 2048 + t; pin.seed = 777 + t * 31; pin.pool = POOL.adult;
          pin.act = ACT.sit; pin.hold = HOLD.none; pin.v = 0; pin.phase = 0; pin.d2 = 0; pin.backpack = false; pin.umbrella = 0; pin.char = -1;
          crowd.person(iRider0 + t, pin, cx + lx * cyw + lz * syw, ground.heightAt(cx, cz) + sp.seatY, cz - lx * syw + lz * cyw, L.yaw);
          busPaxUsed = 0;
          if (sp.bus) busPassengers(crowd, 555000 + t * 3, t, cx, ground.heightAt(cx, cz), cz, L.yaw, 0);
        }
        if (t === VT.articF) {
          const tcx = cx - fx * (ARTIC.front / 2 + ARTIC.rear / 2 - 0.15), tcz = cz - fz * (ARTIC.front / 2 + ARTIC.rear / 2 - 0.15);
          pose(M, tcx, ground.heightAt(tcx, tcz), tcz, L.yaw, 0, 0);
          V.mesh.setMatrixAt(VT_COUNT, M);
          writeVehicleData(VT_COUNT, s, L.flags);
          show(V, VT_COUNT, VT.articR * VLODS + vlod);
          glassAt(VT_COUNT, VT.articR, vlod, M);
        }
        if (t === VT.bicycle || t === VT.scooter) {
          pose(M, cx, ground.heightAt(cx, cz), cz, L.yaw, 0, 0);
          P.mesh.setMatrixAt(t, M);
          lookFor(31 + t, PedKind.Adult, cold, lineLook);
          const ph = (L.t * L.speed) / 5.6;
          writeFigure(t, lineLook, ph - Math.floor(ph), L.speed, t === VT.bicycle ? MODE.cycle : MODE.scooter, 0, lineLook.opts & ~(1 << OPT.coat), 0, 0.5, lineLook.accent);
          show(P, t, G_HUMAN);
        }
      }
    }
    vData.texture.needsUpdate = true;
    pData.texture.needsUpdate = true;
    crowd?.end();
  }

  /** Line-up of the real people: 'cast' = every character once; 'figures' = every activity and prop. */
  function lineupCrowd(c: Crowd, L: NonNullable<typeof lineup>, at: (k: number, sp: number) => readonly [number, number]): void {
    const fx = -Math.sin(L.yaw), fz = -Math.cos(L.yaw);
    const cam = lastCamera;
    const d2of = (x: number, z: number) => (cam ? (x - cam.position.x) ** 2 + (z - cam.position.z) ** 2 : 0);
    const put = (k: number, x: number, z: number, o: Partial<PersonIn>, yaw = L.yaw) => {
      pin.key = 880000 + k; pin.slot = 3600 + k; pin.seed = 1000 + k * 7919; pin.pool = POOL.adult; pin.act = ACT.stand; pin.hold = HOLD.none;
      pin.v = 0; pin.phase = 0; pin.backpack = false; pin.umbrella = umbrellaColour(5); pin.char = -1; pin.dist = -1;
      Object.assign(pin, o);
      pin.d2 = L.lod >= 0 ? [0, 30 * 30, 100 * 100][L.lod] : d2of(x, z);
      const seated = pin.act === ACT.sit || pin.act === ACT.wheel;
      const y = ground.heightAt(x, z) + surf.lift(x, z) + (seated ? (pin.act === ACT.wheel ? 0.51 : 0.47) : pin.act === ACT.scooter ? SCOOTER.deckY : 0);
      c.person(k, pin, x, y, z, yaw);
      pin.dist = -1;
    };
    const walkClip = L.clip === 'walk' || L.clip === 'run';
    const move = walkClip ? L.t * L.speed : 0;
    if (L.what === 'cast') {
      const n = c.characters;
      const py = L.yaw + L.turn;
      const mx = -Math.sin(py) * move, mz = -Math.cos(py) * move;
      for (let k = 0; k < n; k++) {
        if (L.only >= 0 && k !== L.only) continue;
        let [x, z] = L.only >= 0 ? at(0, 0) : at(k - (n - 1) / 2, L.spacing);
        x += mx;
        z += mz;
        const act = L.clip === 'run' ? ACT.run : walkClip ? ACT.walk : L.clip === 'sit' ? ACT.sit : L.clip === 'rail' ? ACT.rail : ACT.stand;
        put(k, x, z, { char: k, seed: 4242 + k, act, v: walkClip ? L.speed : 0, dist: walkClip ? move : -1, hold: L.clip === 'phone' ? HOLD.phone : L.clip === 'umbrella' ? HOLD.umbrella : HOLD.none }, py);
      }
      return;
    }
    type Row = [pool: number, act: number, hold: number, acc: number, v: number, backpack?: boolean];
    const list: Row[] = [
      [POOL.adult, ACT.walk, HOLD.none, -1, 1.25], [POOL.adult, ACT.walk, HOLD.none, -1, 1.6], [POOL.child, ACT.walk, HOLD.none, -1, 1.1], [POOL.elderly, ACT.walk, HOLD.none, -1, 0.95],
      [POOL.jogger, ACT.run, HOLD.none, -1, 2.8], [POOL.adult, ACT.walk, HOLD.leash, G_DOG, 1.2], [POOL.adult, ACT.walk, HOLD.pram, G_PRAM, 1.1],
      [POOL.adult, ACT.wheel, HOLD.none, G_CHAIR, 0.8], [POOL.adult, ACT.walk, HOLD.suitcase, G_CASE, 1.25], [POOL.student, ACT.walk, HOLD.none, -1, 1.3, true],
      [POOL.adult, ACT.walk, HOLD.umbrella, -1, 1.2], [POOL.adult, ACT.stand, HOLD.phone, -1, 0], [POOL.adult, ACT.stand, HOLD.none, -1, 0],
      [POOL.adult, ACT.sit, HOLD.none, -1, 0], [POOL.rider, ACT.cycle, HOLD.none, -2, 4.5], [POOL.rider, ACT.scooter, HOLD.none, -3, 4], [POOL.adult, ACT.rail, HOLD.none, -1, 0],
    ];
    const rx2 = Math.cos(L.yaw), rz2 = -Math.sin(L.yaw);
    list.forEach(([pool, act, hold, acc, v, bp], k) => {
      const [x, z] = at(k - list.length / 2, 1.7);
      const crank = (L.t * v) / 5.6;
      put(k, x, z, { pool, act, hold, v: act === ACT.cycle || act === ACT.scooter ? 0 : v, backpack: !!bp, phase: act === ACT.cycle ? crank : L.t * v });
      const sc = c.scaleOf(3600 + k);
      const ia = list.length + k;
      if (acc >= 0) {
        let ax = x, az = z;
        if (acc === G_DOG) {
          const lx = -0.27 * sc - 0.42, lz = -0.26 * sc - 0.62;
          ax = x + rx2 * lx - fx * lz;
          az = z + rz2 * lx - fz * lz;
        }
        if (acc === G_PRAM) { ax = x + fx * (0.42 * sc + 0.38); az = z + fz * (0.42 * sc + 0.38); }
        if (acc === G_CASE) { ax = x - fx * (0.2 * sc + 0.47) + rx2 * 0.3 * sc; az = z - fz * (0.2 * sc + 0.47) + rz2 * 0.3 * sc; }
        pose(M, ax, ground.heightAt(ax, az) + surf.lift(ax, az), az, L.yaw, 0, 0);
        P.mesh.setMatrixAt(ia, M);
        if (acc === G_DOG) writeAccessory(pData.data, ia, MODE.dog, ((L.t * v) / 0.95) % 1, v, 0.3, 1, 0x6a4a2a, 0xd8c8a8, 0, 0xb02a22);
        else writeAccessory(pData.data, ia, MODE.object, L.t * v, v, 0, 1, 0, 0, acc === G_PRAM ? 0x22252b : 0x1a1b1e, acc === G_CASE ? 0x2a2c30 : 0x222222);
        show(P, ia, acc);
      }
      if (acc <= -2 && V) {
        const type = acc === -2 ? VT.bicycle : VT.scooter;
        const sl = SLOTS - 1 - k;
        initVehicleSlot(sl, 777000 + k, type === VT.bicycle ? VehicleKind.Bicycle : VehicleKind.Scooter, 12345 + k);
        vs.roll[sl] = -(L.t * v) / wheelInfo(type).R;
        pose(M, x, roadElevation.heightAt(x, z, L.yaw, ground.heightAt(x, z)), z, L.yaw, 0, 0);
        V.mesh.setMatrixAt(k, M);
        writeVehicleData(k, sl, L.flags);
        show(V, k, type * VLODS);
      }
    });
  }

  function update(frame: WorldFrame): void {
    if (lineup) {
      lastCamera = frame.camera;
      camPos.x = frame.camera.position.x;
      camPos.y = frame.camera.position.y;
      camPos.z = frame.camera.position.z;
      timeNow = frame.time;
      renderLineup(Math.min(0.1, frame.dt));
      trams.update(frame.env, frame.dt, frame.camera, quest ? 350 : 700);
      return;
    }
    const t0 = performance.now();
    timeNow = frame.time;
    const cam = frame.camera;
    lastCamera = cam;
    camPos.x = cam.position.x;
    camPos.y = cam.position.y;
    camPos.z = cam.position.z;
    const dt = Math.min(0.1, Math.max(0, frame.dt)) * sim.timeScale;
    const idt = dt > 1e-5 ? 1 / dt : 0;
    const es = frame.env;
    cold = coldness(es.dayOfYear, es.timeOfDay);
    counters.vehicles = counters.vehNear = counters.trailers = counters.figures = counters.accessories = counters.riders = counters.drivers = counters.passengers = 0;
    counters.lod[0] = counters.lod[1] = counters.lod[2] = 0;
    crowd?.begin(frame.time, dt);
    busPaxUsed = 0;

    if (life && V) {
      const b = life.blend(sim.alpha);
      const VB = life.vehicles;
      const n = VB.count;
      // ───── moving vehicles
      for (let i = 0; i < vCap; i++) {
        const inst = i, instT = vCap + i, instR = pRider0 + i;
        if (i >= n) {
          hide(V, inst);
          hide(V, instT);
          if (G) {
            hide(G, inst);
            hide(G, instT);
          }
          hide(P, instR);
          crowd?.hide(iRider0 + i);
          blob(inst, M, 0, 0);
          blob(instT, M, 0, 0);
          if (poolAttr) poolAttr.setXYZW(i, 0, 0, 0, 0);
          continue;
        }
        const id = VB.id[i];
        const s = id & (SLOTS - 1);
        if (vs.owner[s] !== id) initVehicleSlot(s, id, VB.kind[i], VB.colour[i]);
        const type = vs.type[s];
        const x = VB.px[i] + (VB.x[i] - VB.px[i]) * b;
        const z = VB.pz[i] + (VB.z[i] - VB.pz[i]) * b;
        const yaw = VB.pyaw[i] + wrap(VB.yaw[i] - VB.pyaw[i]) * b;
        const speed = VB.speed[i];
        const flags = VB.flags[i];
        const dxc = x - camPos.x, dzc = z - camPos.z;
        const d2 = dxc * dxc + dzc * dzc;
        // dynamics (per-agent state)
        if (Number.isNaN(vs.lastYaw[s]) || Math.abs(x - vs.lastX[s]) + Math.abs(z - vs.lastZ[s]) > 12) {
          vs.lastYaw[s] = yaw;
          vs.lastSpeed[s] = speed;
          vs.trailer[s] = yaw;
          vs.yawRate[s] = 0;
        }
        const wi = wheelInfo(type);
        const yr = wrap(yaw - vs.lastYaw[s]) * idt;
        vs.yawRate[s] += (yr - vs.yawRate[s]) * Math.min(1, dt * 6);
        const acc = (speed - vs.lastSpeed[s]) * idt;
        vs.acc[s] += (acc - vs.acc[s]) * Math.min(1, dt * 4);
        vs.lastYaw[s] = yaw;
        vs.lastSpeed[s] = speed;
        vs.lastX[s] = x;
        vs.lastZ[s] = z;
        vs.roll[s] = (vs.roll[s] - (speed * dt) / wi.R) % TAU;
        vs.dist[s] += speed * dt;
        const steerT = clamp(Math.atan((wi.wb * vs.yawRate[s]) / Math.max(speed, 1.5)), -0.6, 0.6);
        vs.steer[s] += (steerT - vs.steer[s]) * Math.min(1, dt * 5);
        const two = type === VT.bicycle || type === VT.scooter;
        const heavy = type === VT.bus || type === VT.articF || type === VT.truck;
        vs.pitch[s] += (clamp(vs.acc[s] * (heavy ? 0.004 : 0.007), -0.035, 0.03) - vs.pitch[s]) * Math.min(1, dt * 5);
        const lat = speed * vs.yawRate[s];
        const brollT = two ? clamp(Math.atan(lat / 9.81), -0.45, 0.45) : clamp(-lat * (heavy ? 0.004 : 0.008), -0.05, 0.05);
        vs.broll[s] += (brollT - vs.broll[s]) * Math.min(1, dt * 4);
        if (d2 > vMax2) {
          hide(V, inst);
          hide(V, instT);
          if (G) {
            hide(G, inst);
            hide(G, instT);
          }
          hide(P, instR);
          crowd?.hide(iRider0 + i);
          blob(inst, M, 0, 0);
          blob(instT, M, 0, 0);
          if (poolAttr) poolAttr.setXYZW(i, 0, 0, 0, 0);
          continue;
        }
        const lod = vLod(d2);
        const near = lod === 0;
        const fxs = -Math.sin(yaw), fzs = -Math.cos(yaw);
        let cx = x, cz = z, L = VB.length[i];
        if (type === VT.articF) {
          // front section ahead of the vehicle centre
          const off = 9 - ARTIC.front / 2;
          cx = x + fxs * off;
          cz = z + fzs * off;
          L = ARTIC.front;
        }
        const half = two ? 0 : wi.wb * 0.5;
        let y: number, slope = 0;
        if (two) y = roadElevation.heightAt(cx, cz, yaw, ground.heightAt(cx, cz));
        else {
          const yf = roadElevation.heightAt(
            cx + fxs * half, cz + fzs * half, yaw, ground.heightAt(cx + fxs * half, cz + fzs * half),
          );
          const yb = roadElevation.heightAt(
            cx - fxs * half, cz - fzs * half, yaw, ground.heightAt(cx - fxs * half, cz - fzs * half),
          );
          y = (yf + yb) * 0.5;
          slope = Math.atan2(yf - yb, Math.max(0.5, wi.wb));
        }
        pose(M, cx, y, cz, yaw, slope, 0);
        V.mesh.setMatrixAt(inst, M);
        glassAt(inst, type, lod, M);
        blob(inst, M, VB.width[i] + (two ? 0.15 : 0.45), L + (two ? 0.1 : 0.6));
        writeVehicleData(inst, s, flags);
        show(V, inst, type * VLODS + lod);
        counters.vehicles++;
        if (near) counters.vehNear++;
        // articulated trailer: kinematic hitch model
        if (type === VT.articF) {
          const hx = cx - fxs * (ARTIC.hitchFromFront - ARTIC.front / 2), hz = cz - fzs * (ARTIC.hitchFromFront - ARTIC.front / 2);
          const Lt = 5.0;
          vs.trailer[s] += ((speed * dt) / Lt) * Math.sin(wrap(yaw - vs.trailer[s]));
          const ty = vs.trailer[s];
          const tfx = -Math.sin(ty), tfz = -Math.cos(ty);
          const tcx = hx - tfx * (ARTIC.rear / 2 + 0.35), tcz = hz - tfz * (ARTIC.rear / 2 + 0.35);
          const yt = roadElevation.heightAt(tcx, tcz, ty, ground.heightAt(tcx, tcz));
          pose(M, tcx, yt, tcz, ty, 0, 0);
          V.mesh.setMatrixAt(instT, M);
          glassAt(instT, VT.articR, lod, M);
          blob(instT, M, 3.0, ARTIC.rear + 0.5);
          writeVehicleData(instT, s, flags);
          show(V, instT, VT.articR * VLODS + lod);
          counters.trailers++;
        } else {
          hide(V, instT);
          if (G) hide(G, instT);
          blob(instT, M, 0, 0);
        }
        // light pool
        if (poolAttr) {
          const stopped = (flags & VehicleFlag.Stopped) !== 0;
          const hl = (flags & VehicleFlag.Headlights) !== 0 && !stopped ? (two ? 0.35 : 1) : 0;
          const tail = (flags & VehicleFlag.Headlights) !== 0 && !stopped ? ((flags & VehicleFlag.Brake) !== 0 ? 1 : 0.35) : 0;
          poolAttr.setXYZW(i, hl, two ? 0 : tail, L * 0.5, VB.width[i] * 0.5);
          pools!.setMatrixAt(i, pose(M, cx, y + 0.03, cz, yaw, slope, 0));
        }
        // rider
        if (two && crowd) {
          hide(P, instR);
          const bike = type === VT.bicycle;
          pin.key = 0x10000000 + id; pin.slot = 2048 + (id & 1023); pin.seed = (id * 2654435761) >>> 0; pin.pool = POOL.rider;
          pin.act = bike ? ACT.cycle : ACT.scooter; pin.hold = HOLD.none; pin.v = speed; pin.phase = vs.dist[s] / 5.6; pin.d2 = d2;
          pin.backpack = hash01(id, 14) < 0.3; pin.umbrella = 0; pin.char = -1;
          crowd.person(iRider0 + i, pin, x, y + (bike ? 0 : SCOOTER.deckY), z, yaw, vs.broll[s]);
          counters.riders++;
        } else if (two) {
          const look = vs.rLook[s];
          pose(M, x, y, z, yaw, slope, vs.broll[s]);
          P.mesh.setMatrixAt(instR, M);
          const bike = type === VT.bicycle;
          const crank = bike ? vs.dist[s] / 5.6 : 0;
          writeFigure(instR, look, crank - Math.floor(crank), speed, bike ? MODE.cycle : MODE.scooter, look.gest & GEST.shortSleeves, look.opts & ~((1 << OPT.coat) | (1 << OPT.skirt) | (1 << OPT.handbag)), 0, hash01(id, 2), look.accent);
          show(P, instR, G_HUMAN + (d2 < p0Dist2 ? 0 : d2 < p1Dist2 ? 1 : 2));
          counters.riders++;
        } else if (crowd && near && BODY_SPECS[type] && BODY_SPECS[type].seatY > 0) {
          // driver (left-hand drive), seen through the cut windows of the near level
          hide(P, instR);
          const sp = BODY_SPECS[type];
          const lx = sp.driverX ?? -0.37, lz = sp.zFS + frontZ(sp) + 0.05;
          const cy = Math.cos(yaw), sy = Math.sin(yaw);
          pin.key = 0x30000000 + id; pin.slot = 2048 + (id & 1023); pin.seed = (id * 2246822519) >>> 0; pin.pool = POOL.adult;
          pin.act = ACT.sit; pin.hold = HOLD.none; pin.v = 0; pin.phase = 0; pin.d2 = d2;
          pin.backpack = false; pin.umbrella = 0; pin.char = -1;
          crowd.person(iRider0 + i, pin, cx + lx * cy + lz * sy, y + sp.seatY, cz - lx * sy + lz * cy, yaw);
          counters.drivers++;
          if (sp.bus) busPassengers(crowd, id, type, cx, y, cz, yaw, d2);
        } else {
          hide(P, instR);
          crowd?.hide(iRider0 + i);
        }
      }
      if (blobs) blobs.instanceMatrix.needsUpdate = true;
      if (pools) {
        pools.count = Math.min(n, vCap);
        pools.instanceMatrix.needsUpdate = true;
        poolAttr!.needsUpdate = true;
      }
      // ───── parked
      parkTimer -= frame.dt;
      const fdx = frame.focusPos.x - parkFX, fdz = frame.focusPos.z - parkFZ;
      if (parkTimer <= 0 || fdx * fdx + fdz * fdz > 40 * 40) {
        parkTimer = 3;
        parkFX = frame.focusPos.x;
        parkFZ = frame.focusPos.z;
        refreshParked(parkFX, parkFZ);
      } else {
        // level of detail of the parked cars follows the camera every frame (matrices stay)
        for (let k = 0; k < parkedShown; k++) {
          const inst = vCap * 2 + k;
          const lod = vLod((parkX[k] - camPos.x) ** 2 + (parkZ[k] - camPos.z) ** 2);
          const g = parkType[k] * VLODS + lod;
          if (V.cur[inst] === g) continue;
          show(V, inst, g);
          if (G) {
            if (lod === 0 && glassIdx[parkType[k]] >= 0) {
              V.mesh.getMatrixAt(inst, M);
              glassAt(inst, parkType[k], 0, M);
            } else hide(G, inst);
          }
        }
      }
      counters.parked = parkedShown;

      // ───── pedestrians
      const PB = life.pedestrians;
      const m = PB.count;
      for (let i = 0; i < pCap; i++) {
        const inst = i, instA = pCap + i;
        if (i >= m) {
          hide(P, inst);
          hide(P, instA);
          crowd?.hide(inst);
          continue;
        }
        const id = PB.id[i];
        const s = id & (SLOTS - 1);
        const kind = PB.kind[i];
        const look = ps.look[s];
        const x = PB.px[i] + (PB.x[i] - PB.px[i]) * b;
        const z = PB.pz[i] + (PB.z[i] - PB.pz[i]) * b;
        const yaw = PB.pyaw[i] + wrap(PB.yaw[i] - PB.pyaw[i]) * b;
        if (ps.owner[s] !== id || Math.abs(x - ps.lastX[s]) + Math.abs(z - ps.lastZ[s]) > 6) {
          if (ps.owner[s] !== id) {
            ps.owner[s] = id;
            lookFor(PB.seed[i], kind, cold, look);
            ps.umb[s] = umbrellaColour(PB.seed[i]);
            ps.dogS[s] = 0.88 + 0.22 * hash01(PB.seed[i], 40);
          }
          // core phase = one FULL gait cycle (two steps) per stride, the same convention as cycleLength() / the figure poses (fract(ph), fract(ph + 0.5)); only the initial value is taken from it, afterwards the renderer integrates its own clock
          ps.phase[s] = PB.phase[i];
          ps.dogPhase[s] = hash01(id, 3);
          ps.dist[s] = 0;
          ps.v[s] = PB.speed[i];
          ps.lastX[s] = x;
          ps.lastZ[s] = z;
        }
        // actual speed from the interpolated motion (feet must not slide), lightly smoothed
        const mv = Math.hypot(x - ps.lastX[s], z - ps.lastZ[s]);
        ps.lastX[s] = x;
        ps.lastZ[s] = z;
        if (dt > 1e-5) ps.v[s] += (Math.min(mv * idt, 6) - ps.v[s]) * Math.min(1, dt * 10);
        const v = ps.v[s];
        const dxc = x - camPos.x, dzc = z - camPos.z;
        const d2 = dxc * dxc + dzc * dzc;
        if (d2 > pMax2) {
          hide(P, inst);
          hide(P, instA);
          crowd?.hide(inst);
          continue;
        }
        const state = PB.state[i];
        const flags = PB.flags[i];
        let mode: number = MODE.walk;
        if (kind === PedKind.Wheelchair) mode = MODE.wheelchair;
        else if (state === PedState.Stumbling) mode = MODE.stumble;
        else if (state === PedState.Running || (kind === PedKind.Jogger && v > 1.9)) mode = MODE.run;
        else if (v < 0.12) mode = MODE.idle;
        const run = mode === MODE.run;
        let gest = look.gest;
        let opts = look.opts;
        if (kind === PedKind.Pram) gest |= GEST.push;
        else if (kind === PedKind.DogWalker) gest |= GEST.leash;
        else if (kind === PedKind.Suitcase) gest |= GEST.suitcase;
        const handsBusy = kind === PedKind.Pram || kind === PedKind.Suitcase || kind === PedKind.Wheelchair || run;
        let accent = look.accent;
        if ((flags & PedFlag.Umbrella) !== 0 && !handsBusy) {
          gest |= GEST.umbrella;
          opts |= 1 << OPT.umbrella;
          accent = ps.umb[s];
        } else if ((flags & PedFlag.Phone) !== 0 && !handsBusy && mode !== MODE.stumble) {
          gest |= GEST.phone;
          opts |= 1 << OPT.phone;
        }
        if ((flags & PedFlag.Bag) !== 0) opts |= 1 << OPT.shoulderBag;
        if ((gest & GEST.umbrella) !== 0) opts &= ~((1 << OPT.handbag) * 0);
        // gait phase
        if (mode === MODE.wheelchair) ps.phase[s] += (v * dt) / 1.4;
        else ps.phase[s] += (v * dt) / cycleLength(v, look.hS, run);
        ps.phase[s] -= Math.floor(ps.phase[s]);
        ps.dist[s] = (ps.dist[s] + v * dt) % 1000;
        const y = ground.heightAt(x, z) + surf.lift(x, z);
        const lod = d2 < p0Dist2 ? 0 : d2 < p1Dist2 ? 1 : 2;
        let hS = look.hS;
        if (crowd) {
          hide(P, inst);
          pin.key = id; pin.slot = id & 2047; pin.seed = PB.seed[i]; pin.pool = poolOf(kind);
          pin.act = kind === PedKind.Wheelchair ? ACT.wheel : mode === MODE.run ? ACT.run : ACT.walk;
          pin.hold = kind === PedKind.Pram ? HOLD.pram : kind === PedKind.Suitcase ? HOLD.suitcase : kind === PedKind.DogWalker ? HOLD.leash
            : (gest & GEST.umbrella) !== 0 ? HOLD.umbrella : (gest & GEST.phone) !== 0 ? HOLD.phone : HOLD.none;
          pin.v = v; pin.phase = ps.dist[s]; pin.d2 = d2; pin.umbrella = ps.umb[s]; pin.char = -1;
          pin.backpack = kind !== PedKind.Jogger && ((opts & (1 << OPT.backpack)) !== 0 || ((flags & PedFlag.Bag) !== 0 && hash01(id, 15) < 0.5));
          crowd.person(inst, pin, x, y + (kind === PedKind.Wheelchair ? 0.51 : 0), z, yaw);
          hS = crowd.scaleOf(pin.slot);
        } else {
          pose(M, x, y, z, yaw, 0, 0);
          P.mesh.setMatrixAt(inst, M);
          const extra = mode === MODE.wheelchair ? 0.5 : 0;
          writeFigure(inst, look, mode === MODE.wheelchair ? ps.dist[s] : ps.phase[s], v, mode, gest, opts, extra, hash01(id, 1), accent);
          show(P, inst, G_HUMAN + lod);
        }
        counters.figures++;
        counters.lod[lod]++;
        // accessory (positions follow the hands of the baked holds when the crowd is drawn)
        const real = crowd !== null;
        const fx = -Math.sin(yaw), fz = -Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
        let ax = 0, az = 0, geo = -1;
        if (kind === PedKind.DogWalker) {
          const ds = ps.dogS[s];
          // dog ahead-left, leash end (0.42, 0.86, 0.62) of the dog model at the walker's left hand
          const lx = real ? -0.27 * hS - 0.42 * ds : -0.24 * hS - 0.42 * ds, lz = real ? -0.26 * hS - 0.62 * ds : -0.36 * hS - 0.62 * ds;
          ax = x + rx * lx - fx * lz;
          az = z + rz * lx - fz * lz;
          ps.dogPhase[s] = (ps.dogPhase[s] + (v * dt) / (0.95 * ds)) % 1;
          pose(M, ax, ground.heightAt(ax, az) + surf.lift(ax, az), az, yaw, 0, 0);
          P.mesh.setMatrixAt(instA, M);
          const fur = DOG_FUR[Math.floor(hash01(id, 21) * DOG_FUR.length)];
          writeAccessory(pData.data, instA, MODE.dog, ps.dogPhase[s], v, hash01(id, 22), ds, fur[0], fur[1], 0, 0xb02a22);
          geo = G_DOG + (d2 < p1Dist2 ? 0 : 1);
        } else if (kind === PedKind.Pram) {
          const d = (real ? 0.42 : 0.4) * hS + 0.38;
          ax = x + fx * d;
          az = z + fz * d;
          geo = G_PRAM;
        } else if (kind === PedKind.Wheelchair) {
          ax = x;
          az = z;
          geo = G_CHAIR;
        } else if (kind === PedKind.Suitcase) {
          const back = (real ? 0.2 : 0.19) * hS + 0.47, side = (real ? 0.3 : 0.26) * hS;
          ax = x - fx * back + rx * side;
          az = z - fz * back + rz * side;
          geo = G_CASE;
        }
        if (geo >= 0 && geo !== G_DOG && geo !== G_DOG + 1) {
          pose(M, ax, ground.heightAt(ax, az) + surf.lift(ax, az), az, yaw, 0, 0);
          P.mesh.setMatrixAt(instA, M);
          const fab = geo === G_PRAM ? PRAM_FABRIC[Math.floor(hash01(id, 23) * PRAM_FABRIC.length)] : geo === G_CHAIR ? 0x1a1b1e : 0;
          writeAccessory(pData.data, instA, MODE.object, ps.dist[s], v, 0, 1, 0, 0, fab, geo === G_CASE ? look.accent : 0x222222);
        }
        if (geo >= 0) {
          show(P, instA, geo);
          counters.accessories++;
        } else hide(P, instA);
      }
    }

    // ───── passengers in the player's tram
    const pl = sim.trams[0];
    const st = pl?.tram.state;
    let nPax = 0;
    if (st && spots.length) {
      const m0 = st.modules[0];
      const dx = m0.pos[0] - camPos.x, dz = m0.pos[2] - camPos.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < 140 * 140) nPax = Math.min(paxLooks.length, Math.max(0, Math.round(st.passengers)));
      const lod = d2 < 14 * 14 && !quest ? 0 : d2 < 45 * 45 ? 1 : 2;
      for (let k = 0; k < paxCap; k++) {
        const inst = pPax0 + k;
        if (k >= nPax) {
          hide(P, inst);
          crowd?.hide(iPax0 + k);
          continue;
        }
        const sp = spots[k];
        const mp = st.modules[sp.m];
        if (!mp) {
          hide(P, inst);
          crowd?.hide(iPax0 + k);
          continue;
        }
        // module rotation R = Ry(yaw)·Rx(pitch)·Rz(roll); spot at R·local + pos, facing R·Ry(spotYaw)
        pose(M, mp.pos[0], mp.pos[1], mp.pos[2], mp.yaw, mp.pitch, mp.roll);
        const e = M.elements;
        const lx = sp.x, ly = sp.y, lz = sp.z;
        const wx = e[12] + e[0] * lx + e[4] * ly + e[8] * lz;
        const wy = e[13] + e[1] * lx + e[5] * ly + e[9] * lz;
        const wz = e[14] + e[2] * lx + e[6] * ly + e[10] * lz;
        const cs = Math.cos(sp.yaw), ss = Math.sin(sp.yaw);
        const c0x = e[0], c0y = e[1], c0z = e[2], c2x = e[8], c2y = e[9], c2z = e[10];
        e[0] = cs * c0x - ss * c2x; e[1] = cs * c0y - ss * c2y; e[2] = cs * c0z - ss * c2z;
        e[8] = ss * c0x + cs * c2x; e[9] = ss * c0y + cs * c2y; e[10] = ss * c0z + cs * c2z;
        e[12] = wx; e[13] = wy; e[14] = wz;
        if (crowd) {
          hide(P, inst);
          pin.key = 0x20000000 + k; pin.slot = 3072 + k; pin.seed = 9000 + k * 13; pin.pool = POOL.passenger;
          pin.act = sp.seated ? ACT.sit : sp.pole ? ACT.rail : ACT.stand; pin.hold = !sp.seated && hash01(k, 78) < 0.2 ? HOLD.phone : HOLD.none;
          pin.v = 0; pin.phase = 0; pin.d2 = (wx - camPos.x) ** 2 + (wz - camPos.z) ** 2; pin.backpack = hash01(k, 79) < 0.15; pin.umbrella = 0; pin.char = -1;
          crowd.person(iPax0 + k, pin, wx, wy + (sp.seated ? 0.47 : 0), wz, mp.yaw + sp.yaw);
          continue;
        }
        P.mesh.setMatrixAt(inst, M);
        const look = paxLooks[k];
        const gest = (look.gest & (GEST.elder | GEST.shortSleeves)) | (sp.pole ? GEST.pole : 0);
        writeFigure(inst, look, 0, 0, sp.seated ? MODE.sit : MODE.idle, gest, look.opts & ~(1 << OPT.umbrella), 0.47, hash01(k, 77), look.accent);
        show(P, inst, G_HUMAN + lod);
      }
    } else
      for (let k = 0; k < paxCap; k++) {
        hide(P, pPax0 + k);
        crowd?.hide(iPax0 + k);
      }
    counters.passengers = nPax;
    if (crowd) for (let k = busPaxUsed; k < busPaxCap; k++) crowd.hide(iBus0 + k);
    crowd?.end();

    vData.texture.needsUpdate = true;
    pData.texture.needsUpdate = true;
    // ───── other trams
    trams.update(frame.env, frame.dt, frame.camera, quest ? 350 : 700);
    updateMs += (performance.now() - t0 - updateMs) * 0.05;
  }

  const tBuild1 = performance.now();
  return {
    name: 'life',
    group,
    update,
    dispose() {
      disposed = true;
      trams.dispose();
      V?.mesh.dispose();
      P.mesh.dispose();
      for (const d of disposables) d.dispose();
      if ((globalThis as Record<string, unknown>).lifeRender === debug) delete (globalThis as Record<string, unknown>).lifeRender;
    },
  };
};

const DOG_FUR: [number, number][] = [
  [0x3a2a1e, 0x1a120c], [0xc8a070, 0x8a6a40], [0x151515, 0x2a2a2a], [0xe8e2d6, 0xb8b0a0], [0x6a4a2a, 0xd8c8a8], [0x8a8a8a, 0x3a3a3a], [0xb07a3a, 0xf0e0c8],
];
const PRAM_FABRIC = [0x22252b, 0x1d2a44, 0x4a4d52, 0x5a3a3a, 0x2f3a2f, 0x8a8c90];

/** 0 warm .. 1 cold, from the date (Liège climate) and the hour. */
function coldness(dayOfYear: number, hour: number): number {
  const seasonal = 0.5 + 0.5 * Math.cos(((dayOfYear - 15) / 365) * TAU); // 1 mid-January, 0 mid-July
  const diurnal = 0.12 * Math.cos(((hour - 15) / 24) * TAU);
  return clamp(seasonal - diurnal, 0, 1);
}

export default factory;
