/**
 * CAF Urbos (TEC Liège T1) tram model. Public entry: createTramModel(spec, quality, opts).
 * See docs in the module files: body.ts (shell), interior.ts (saloon), cab.ts (driver's cab), running.ts
 * (bogies, pantograph, bellows), rain.ts (windscreen water + wipers), far.ts + lod.ts (cheap-variant levels of detail).
 *
 * Variants:
 *  - 'full' (player): per-module meshes, cab rig, rain, mirrors, real headlight SpotLights / cab PointLight.
 *  - 'cheap' (AI trams): `root` is a TramLod (three.js LOD) with two levels, chosen by the renderer from the rendering
 *    camera's distance to the vehicle axis (default 70 m, ±4 % hysteresis; `opts.farDistance`), before the shadow
 *    pass. All modules share one Skeleton (bones = module bodies, pantograph links, bellows ends), so:
 *      mid level = one SkinnedMesh per material for the whole tram (6 draw calls; bellows, pantograph and parked
 *                  wipers merged into the plastic mesh, dark cab proxy behind the windscreens);
 *      far level = one SkinnedMesh (1 draw call): low-poly loft with the livery baked into vertex colours and
 *                  emissive lamps / lit windows driven by the same per-tram lamp uniforms.
 *    The cheap variant has NO real lights (emissive only): a varying number of lights recompiles every lit material.
 */
import { Bone, type BufferGeometry, Color, Group, Matrix4, PointLight, type Material, Mesh, Object3D, PerspectiveCamera, type Scene, Skeleton, SkinnedMesh, Sphere, SpotLight, type WebGLRenderer, WebGLRenderTarget } from 'three';
import type { EnvState, QualitySettings, TramControlState, TramSpec, TramState } from '../../core/contracts.ts';
import { archArc, buildShell, flipBuckets, GAP, layoutModules, makeProfile, type ModuleLayout, type Profile } from './body.ts';
import { LIV, NOSE } from './livery.ts';
import { Buckets } from './geom.ts';
import { LAMP, PANEL } from './lamps.ts';
import {
  applyWetness,
  createUniforms,
  createWipeTexture,
  disposeInstanceMaterials,
  instanceMaterials,
  type InstanceMaterials,
  liveryDepthMaterial,
  sharedMaterials,
  type SharedMaterials,
  type TramUniforms,
} from './materials.ts';
import { CabScreens, DISP, displayCanvas, interiorAtlas, updateDisplayDestination, type CabReadout } from './textures.ts';
import { buildInterior } from './interior.ts';
import { buildCabProxy, buildCabStatic, buildFront, buildSideMarkers, createCabRig, type CabRig } from './cab.ts';
import { Bellows, bellowsSkinGeometry, bogieIntoBuckets, buildBogie, buildRoof, Pantograph, pantographGeometry, type BogieRig } from './running.ts';
import { boneLayout, buildFarGeometry, farMaterial } from './far.ts';
import { mergeSkinned, type SkinPart, TramLod } from './lod.ts';
import { RainScreen } from './rain.ts';

export interface TramModelOptions {
  /** 'full' = player tram (interior, cab, rain); 'cheap' = exterior-only for passing trams. */
  variant?: 'full' | 'cheap';
  line?: string;
  destination?: string;
  fleetNumber?: string;
  nextStops?: string[];
  /** Contact wire height above rail, m. */
  wireHeight?: number;
  /**
   * Cheap variant: distance (m, from the camera to the vehicle axis) beyond which the far level of detail (one draw
   * call) replaces the mid level. Default 70; ≤ 0 keeps the mid level. Ignored by the full variant.
   */
  farDistance?: number;
  /**
   * Optional: track heading (yaw, same convention as ModulePose.yaw) at arc length s, used to turn the bogies under
   * the bodies in curves. Without it the bogie yaw is estimated from the module poses.
   */
  trackYaw?: (s: number) => number;
}

export interface TramModel {
  root: Object3D;
  cabEye: Object3D;
  setDestination(destination: string): void;
  update(state: TramState, controls: TramControlState, env: EnvState, dt: number): void;
  dispose(): void;
  /** Optional: render the two rear-view camera monitors (call at a low rate, e.g. 10 Hz). Full variant only. */
  renderMirrors?(renderer: WebGLRenderer, scene: Scene): void;
  /** Debug/inspection info. */
  readonly info: { variant: 'full' | 'cheap'; modules: number; meshes: number };
  /**
   * Cheap variant only: level-of-detail state, switched automatically by the renderer from the rendering camera
   * (0 = mid: one skinned mesh per material; 1 = far: one skinned mesh). `force` ≥ 0 pins a level (debug).
   */
  readonly lod?: { readonly level: number; readonly distance: number; farDistance: number; force: number };
}

type MatKey = 'black' | 'silver' | 'glass' | 'screen' | 'plastic' | 'metal' | 'interior' | 'stainless' | 'lamp' | 'display' | 'decal' | 'cabDisplay';

// ───────── geometry cache (shared between instances) ─────────
interface ModuleGeo {
  parts: [MatKey, BufferGeometry][];
}
interface GeoSet {
  profile: Profile;
  layouts: ModuleLayout[];
  /** full variant: per-module parts (empty for the cheap variant) */
  modules: ModuleGeo[];
  /** cheap variant: mid level, one skinned geometry per material for the whole tram (bones: far.ts boneLayout) */
  skinned: [MatKey, BufferGeometry][];
  /** cheap variant: far level, one skinned geometry */
  far: BufferGeometry | null;
  users: number;
}
const geoCache = new Map<string, GeoSet>();

function geoKey(spec: TramSpec, q: QualitySettings, variant: string): string {
  return [spec.name, spec.moduleLengths.join(','), spec.bogieOffsets.join(','), spec.width, spec.height, spec.floorHeight, q.tier, variant].join('|');
}

function getGeometry(spec: TramSpec, q: QualitySettings, variant: 'full' | 'cheap'): GeoSet {
  const key = geoKey(spec, q, variant);
  let g = geoCache.get(key);
  if (g) {
    g.users++;
    return g;
  }
  const cheap = variant === 'cheap' || q.tier === 'quest';
  const profile = makeProfile(spec, variant === 'cheap' ? { ...q, tier: 'quest' } : q);
  const layouts = layoutModules(spec, profile);
  const modules: ModuleGeo[] = layouts.map((lay) => {
    const end = lay.flipped ? 1 : 0;
    const B: Buckets = buildShell(profile, lay, { lining: variant === 'full', end, cheap });
    buildInterior(profile, lay, B, { variant, cheap, spec });
    if (lay.kind === 'cab') {
      buildFront(profile, lay, B, { cheap, end });
      if (variant === 'full') buildCabStatic(profile, lay, B, { cheap, end });
      else {
        // dark cab behind the windscreen + the parked wiper baked into the plastic parts
        buildCabProxy(profile, lay, B);
        const rs = new RainScreen(profile, lay, null, sharedMaterials(q).plastic, true);
        B.get('plastic').add((rs.root.children[0] as Mesh).geometry, null, { color: [0.04, 0.04, 0.04] });
      }
    }
    buildSideMarkers(profile, lay, B);
    if (variant === 'cheap') for (const b of lay.bogies) bogieIntoBuckets(spec, b.motored, B, lay.flipped ? -b.z : b.z);
    buildRoof(profile, lay, B, { cheap, spec });
    if (lay.flipped) flipBuckets(B);
    if (variant === 'cheap') {
      // fewer materials for distant trams
      const mergeInto = (from: string, to: string) => {
        const b = B.map.get(from);
        if (!b) return;
        B.get(to).merge(b, null);
        B.map.delete(from);
      };
      mergeInto('screen', 'glass');
      mergeInto('metal', 'plastic');
      B.map.delete('decal');
    }
    const parts: [MatKey, BufferGeometry][] = [];
    for (const [k, b] of B.map) if (b.idx.length) parts.push([k as MatKey, b.build()]);
    return { parts };
  });
  let skinned: [MatKey, BufferGeometry][] = [];
  let far: BufferGeometry | null = null;
  let mods = modules;
  if (variant === 'cheap') {
    // whole tram per material in one skinned geometry: modules, pantograph links and bellows are bones
    const bl = boneLayout(layouts.length);
    const byKey = new Map<MatKey, SkinPart[]>();
    const push = (k: MatKey, part: SkinPart) => {
      let l = byKey.get(k);
      if (!l) byKey.set(k, (l = []));
      l.push(part);
    };
    modules.forEach((m, i) => m.parts.forEach(([k, g2]) => push(k, { geo: g2, bone: i })));
    const pg = pantographGeometry(true);
    [pg.base, pg.lower, pg.upper, pg.head].forEach((g2, k) => push('plastic', { geo: g2, bone: bl.panto + k }));
    const bel = bellowsSkinGeometry(profile, layouts, true, bl.joint);
    push('plastic', { geo: bel, bone: null });
    skinned = [...byKey].map(([k, parts]) => [k, mergeSkinned(parts)] as [MatKey, BufferGeometry]);
    for (const m of modules) for (const [, g2] of m.parts) g2.dispose();
    bel.dispose();
    mods = [];
    far = buildFarGeometry(profile, layouts);
  }
  g = { profile, layouts, modules: mods, skinned, far, users: 1 };
  geoCache.set(key, g);
  return g;
}

function releaseGeometry(spec: TramSpec, q: QualitySettings, variant: string): void {
  const key = geoKey(spec, q, variant);
  const g = geoCache.get(key);
  if (!g) return;
  if (--g.users > 0) return;
  for (const m of g.modules) for (const [, geo] of m.parts) geo.dispose();
  for (const [, geo] of g.skinned) geo.dispose();
  g.far?.dispose();
  geoCache.delete(key);
}

// ───────── model ─────────

const ROLL_H = 0.55; // roll centre height above the floor-level module origin, m
/** Default switch distance of the cheap variant to its far level of detail, m (camera to vehicle axis). */
const FAR_DISTANCE = 70;

/** Heading along the vehicle (distance x from the nose), interpolated between module headings at their centres. */
function headingAlong(state: TramState, x: number, moduleX: readonly number[]): number {
  const ms = state.modules;
  if (!moduleX.length || moduleX.length !== ms.length) return ms[0]?.yaw ?? 0;
  let i = 0;
  while (i < ms.length - 2 && x > moduleX[i + 1]) i++;
  const t = Math.max(0, Math.min(1, (x - moduleX[i]) / (moduleX[i + 1] - moduleX[i] || 1)));
  let d = ms[i + 1].yaw - ms[i].yaw;
  d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
  return ms[i].yaw + d * t;
}

const DEFAULT_STOPS = ['Pont d\'Avroy', 'Opéra', 'Place Saint-Lambert', 'Féronstrée', 'Pont Maghin', 'Coronmeuse'];

export function createTramModel(spec: TramSpec, quality: QualitySettings, opts: TramModelOptions = {}): TramModel {
  const variant = opts.variant ?? 'full';
  const full = variant === 'full';
  const cheap = !full || quality.tier === 'quest';
  const geo = getGeometry(spec, quality, variant);
  const { profile, layouts } = geo;
  const lv = profile.lv;
  const FL = spec.floorHeight;
  const moduleX: number[] = [];
  {
    let acc = 0;
    for (const L of spec.moduleLengths) {
      moduleX.push(acc + L / 2);
      acc += L;
    }
  }
  void NOSE;

  const texSize = Math.min(2048, quality.textureSize);
  const wipeTex = createWipeTexture(128, 64);
  const U: TramUniforms = createUniforms(0, wipeTex);
  U.uFloorY.value = lv.FL;
  let destination = opts.destination ?? 'Coronmeuse';
  const displayTex = displayCanvas(Math.min(1024, texSize), {
    line: opts.line ?? 'T1',
    destination,
    fleet: opts.fleetNumber ?? '5103',
    nextStops: opts.nextStops ?? DEFAULT_STOPS,
  });
  const screens = full ? new CabScreens(Math.min(1024, texSize)) : null;
  U.uLogo.value = displayTex;
  U.uLogoTec.value.set(...DISP.tec);
  U.uLogoCaf.value.set(...DISP.caf);
  U.uLogoFleet.value.set(...DISP.fleetSide);
  {
    // lateral arch-centre distance at the mask (small TEC, CAF) and at the cap grille row
    const r = { s: 0, x: 0, y: 0, nx: 0, ny: 0, b: 0 };
    let yG = LIV.capY;
    for (const d of profile.dense) if (d.s <= profile.sCap - 0.2) yG = d.y;
    void r;
    U.uLivW.value.set(archArc(profile, 1.08), archArc(profile, yG));
  }
  const S: SharedMaterials = sharedMaterials(quality);
  const M: InstanceMaterials = instanceMaterials(quality, U, {
    interior: interiorAtlas(full ? texSize : Math.min(512, texSize)),
    display: displayTex,
    cabDisplay: screens ? screens.tex : null,
  });
  const matFor = (k: MatKey): Material => {
    switch (k) {
      case 'silver':
        return S.silver;
      case 'plastic':
        return S.plastic;
      case 'metal':
        return S.metal;
      case 'cabDisplay':
        return M.cabDisplay ?? M.display;
      default:
        return M[k];
    }
  };

  const lod = full ? null : new TramLod(opts.farDistance ?? FAR_DISTANCE);
  const root: Object3D = lod ?? new Group();
  root.name = `tram-${variant}`;
  /** cheap variant: skeleton bones in boneLayout order (modules, pantograph links, bellows ends) */
  const bl = boneLayout(layouts.length);
  const bones: Bone[] = [];
  /** module pose groups (on the track) and, inside, the swaying/leaning car bodies */
  const moduleGroups: Group[] = [];
  const bodyGroups: Group[] = [];
  const bodyMats: Matrix4[] = [];
  let meshes = 0;
  const depthMat = liveryDepthMaterial();
  layouts.forEach((lay, i) => {
    const g = new Group();
    g.name = `module-${i}`;
    g.rotation.order = 'YXZ';
    const sw = new Group();
    sw.name = `body-${i}`;
    g.add(sw);
    const body = new Group();
    body.position.y = -FL;
    sw.add(body);
    bodyGroups.push(sw);
    bodyMats.push(new Matrix4());
    if (!full) {
      const bone = new Bone();
      bone.position.y = -FL;
      sw.add(bone);
      bones[i] = bone;
    }
    for (const [k, bg] of full ? geo.modules[i].parts : []) {
      const mesh = new Mesh(bg, matFor(k));
      mesh.name = k;
      const opaque = k !== 'glass' && k !== 'screen' && k !== 'decal';
      mesh.castShadow = quality.shadows && opaque && k !== 'lamp' && k !== 'display';
      mesh.receiveShadow = quality.shadows && opaque;
      if (k === 'glass' || k === 'screen') mesh.renderOrder = 2;
      if (k === 'black' || k === 'interior') mesh.customDepthMaterial = depthMat;
      body.add(mesh);
      meshes++;
    }
    root.add(g);
    moduleGroups.push(g);
  });

  // running gear
  const bogies: BogieRig[] = [];
  /** per bogie: module index, local z (tram frame), offset from the nose */
  const bogieInfo: { m: number; z: number; x: number; single: boolean }[] = [];
  layouts.forEach((lay, i) => {
    if (!full) return;
    for (const b of lay.bogies) {
      const rig = buildBogie(spec, b.motored, cheap, S);
      rig.root.position.set(0, -FL, b.z);
      moduleGroups[i].add(rig.root);
      bogies.push(rig);
      bogieInfo.push({ m: i, z: b.z, x: spec.bogieOffsets[b.index], single: lay.bogies.length === 1 });
      meshes += rig.meshes;
    }
  });
  // photos: single-arm pantograph on the first long passenger module, near its rear end
  const pantoModule = layouts.findIndex((l) => l.kind === 'long');
  const pm = pantoModule >= 0 ? pantoModule : 0;
  const panto = new Pantograph(profile, S, cheap, opts.wireHeight ?? 5.9, !full);
  panto.root.position.set(0, -FL, layouts[pm].L / 2 - 1.55);
  bodyGroups[pm].add(panto.root);
  const bellows = full ? new Bellows(profile, layouts, S.plastic, cheap) : null;
  if (bellows) {
    root.add(bellows.mesh);
    meshes += 5;
  }

  // ── cheap variant: skinned mid level (one mesh per material) + far level (one mesh), switched by TramLod ──
  let skeleton: Skeleton | null = null;
  let farMat: Material | null = null;
  /** root-local bounding sphere shared by the skinned meshes (bind-pose bounds are meaningless) */
  const sphere = new Sphere();
  if (lod) {
    panto.bones.forEach((b, k) => (bones[bl.panto + k] = b));
    for (let j = 0; j < layouts.length - 1; j++) {
      const a = new Bone(), b = new Bone();
      a.position.set(0, -FL, layouts[j].L / 2 - GAP);
      b.position.set(0, -FL, -layouts[j + 1].L / 2 + GAP);
      bodyGroups[j].add(a);
      bodyGroups[j + 1].add(b);
      bones[bl.joint(j, 0)] = a;
      bones[bl.joint(j, 1)] = b;
    }
    skeleton = new Skeleton(bones, bones.map(() => new Matrix4()));
    const ident = new Matrix4();
    const depthSk = liveryDepthMaterial(true);
    const mid = new Group();
    mid.name = 'lod-mid';
    for (const [k, bg] of geo.skinned) {
      const mesh = new SkinnedMesh(bg, matFor(k));
      mesh.name = k;
      mesh.bind(skeleton, ident);
      mesh.boundingSphere = sphere;
      const opaque = k !== 'glass' && k !== 'screen' && k !== 'decal';
      mesh.castShadow = quality.shadows && opaque && k !== 'lamp' && k !== 'display';
      mesh.receiveShadow = quality.shadows && opaque;
      if (k === 'glass') mesh.renderOrder = 2;
      if (k === 'black' || k === 'interior') mesh.customDepthMaterial = depthSk;
      mid.add(mesh);
      meshes++;
    }
    farMat = farMaterial(U);
    const farMesh = new SkinnedMesh(geo.far ?? undefined, farMat);
    farMesh.name = 'lod-far';
    farMesh.bind(skeleton, ident);
    farMesh.boundingSphere = sphere;
    farMesh.castShadow = quality.shadows;
    farMesh.receiveShadow = quality.shadows;
    meshes++;
    lod.addLevel(mid, 0);
    lod.addLevel(farMesh, Math.max(1, lod.farDistance));
  }

  // cab rig (moving parts: master controller, wipers, displays) — full variant: front cab is the driver's.
  let cab: CabRig | null = null;
  let rain: RainScreen | null = null;
  const cabEye = new Object3D();
  cabEye.name = 'cabEye';
  {
    const lay0 = layouts[0];
    cab = full ? createCabRig(profile, lay0, { interior: M.interior, stainless: M.stainless, lamp: M.lamp, plastic: S.plastic, metal: S.metal }, cheap) : null;
    if (cab) {
      cab.root.position.y = -FL;
      bodyGroups[0].add(cab.root);
      meshes += cab.meshes;
      cabEye.position.set(cab.eye.x, cab.eye.y - FL, cab.eye.z);
    } else cabEye.position.set(0, 1.82 - FL, -lay0.L / 2 + 1.32);
    bodyGroups[0].add(cabEye);
    rain = full ? new RainScreen(profile, lay0, wipeTex, S.plastic, cheap) : null;
    if (rain) {
      rain.root.position.y = -FL;
      bodyGroups[0].add(rain.root);
      meshes += rain.meshes;
    }
    // rear cab wiper (parked, not animated); the cheap variant has both wipers baked into its plastic mesh
    if (full) {
      const rainRear = new RainScreen(profile, lay0, null, S.plastic, true);
      rainRear.root.position.y = -FL;
      rainRear.root.rotation.y = Math.PI;
      bodyGroups[layouts.length - 1].add(rainRear.root);
      meshes += rainRear.meshes;
    }
  }

  // headlight spot lights (leading end only) within the dynamic light budget — player tram only: AI trams come and go
  // from view, and a changing number of lights in the scene recompiles every lit material (cheap = emissive only)
  const nSpots = full ? Math.max(0, Math.min(2, quality.maxDynamicLights - 1)) : 0;
  const spots: SpotLight[] = [];
  for (let k = 0; k < nSpots; k++) {
    const s = new SpotLight(0xfff4e6, 0, 70, 0.42, 0.55, 1.6);
    s.castShadow = false;
    const tgt = new Object3D();
    s.target = tgt;
    spots.push(s);
  }
  let spotEnd = -1;
  const placeSpots = (end: number) => {
    if (end === spotEnd) return;
    spotEnd = end;
    const g = bodyGroups[end === 0 ? 0 : layouts.length - 1];
    const L = layouts[end === 0 ? 0 : layouts.length - 1].L;
    const dir = end === 0 ? -1 : 1;
    spots.forEach((s, k) => {
      const x = nSpots === 1 ? 0 : k === 0 ? -0.75 : 0.75;
      s.position.set(x, 1.12 - FL, dir * (L / 2 - 0.3));
      s.target.position.set(x * 1.3, -FL, dir * (L / 2 + 22));
      g.add(s);
      g.add(s.target);
    });
  };
  if (nSpots) placeSpots(0);

  // cab ceiling light (real light only when the budget is generous)
  let cabLamp: PointLight | null = null;
  if (full && cab && quality.maxDynamicLights >= 8) {
    cabLamp = new PointLight(0xfff2e0, 0, 3.5, 2);
    cabLamp.position.set(0, lv.roof - 0.5 - FL, cab.eye.z + 0.35);
    bodyGroups[0].add(cabLamp);
  }

  // mirror cameras (rear-view camera pods → cab monitors)
  let mirrorRT: WebGLRenderTarget[] = [];
  const mirrorCams: PerspectiveCamera[] = [];
  if (full && cab) {
    for (let k = 0; k < 2; k++) {
      const cam = new PerspectiveCamera(38, 4 / 3, 0.3, 300);
      const side = k === 0 ? -1 : 1;
      cam.position.set(side * (lv.W + 0.1), lv.winTop + 0.25 - FL, -layouts[0].L / 2 + 2.05);
      cam.rotation.set(-0.08, side < 0 ? -2.95 : 2.95, 0);
      cam.rotation.order = 'YXZ';
      cam.rotation.set(-0.08, side < 0 ? Math.PI - 0.12 : -Math.PI + 0.12, 0);
      bodyGroups[0].add(cam);
      mirrorCams.push(cam);
    }
  }

  // ───────── per-frame state ─────────
  const lampCol = U.uLamp.value;
  const C_WHITE = new Color(1, 0.96, 0.9);
  const C_LED = new Color(1.0, 0.97, 0.92);
  const C_RED = new Color(1, 0.01, 0.02);
  const C_AMBER = new Color(1, 0.42, 0.02);
  const C_GREEN = new Color(0.15, 1, 0.25);
  const C_PANEL = new Color(0.02, 1, 0.12);
  const C_PANEL_R = new Color(1, 0.03, 0.01);
  const C_PANEL_Y = new Color(1, 0.55, 0.02);
  let t = 0;
  let blinkPhase = 0;
  let screenTimer = 0;
  let wheelAngle = 0;
  const readout: CabReadout = {
    speedKmh: 0, traction: 0, setpoint: 0, lineVoltage: 0, pantograph: 0, reverser: 0, doorsL: 'closed', doorsR: 'closed', doorsLocked: true,
    vigilance: 0, emergency: false, sanding: false, trackBrake: false, headlights: 0, wiper: 0, indicators: 0, blink: false, odometer: 0, passengers: 0, clock: '12:00', powerSource: 'line', battery: 1,
  };

  const setLamp = (id: number, c: Color, k: number) => {
    lampCol[id].setRGB(c.r * k, c.g * k, c.b * k);
  };
  const pl = (k: number, on: boolean, c: Color = C_PANEL) => setLamp(LAMP.panel(k), c, on ? 0.9 : 0);

  function update(state: TramState, controls: TramControlState, env: EnvState, dt: number): void {
    t += dt;
    U.uTime.value = t;
    // module poses
    const n = Math.min(moduleGroups.length, state.modules.length);
    // body sway (state.sway > 0 = displaced to the left) and lean about a roll centre near the bogie top
    const sway = state.sway;
    const lean = sway * 0.55;
    for (let i = 0; i < n; i++) {
      const p = state.modules[i];
      const g = moduleGroups[i];
      g.position.set(p.pos[0], p.pos[1], p.pos[2]);
      g.rotation.set(p.pitch, p.yaw, p.roll);
      g.updateMatrix();
      const b = bodyGroups[i];
      b.rotation.z = lean;
      b.position.set(-sway + Math.sin(lean) * ROLL_H, (1 - Math.cos(lean)) * ROLL_H, 0);
      b.updateMatrix();
      bodyMats[i].multiplyMatrices(g.matrix, b.matrix);
    }
    bellows?.update(bodyMats);
    if (lod && n > 0) {
      const a = state.modules[0].pos, b = state.modules[n - 1].pos;
      lod.axisA.set(a[0], a[1], a[2]);
      lod.axisB.set(b[0], b[1], b[2]);
      sphere.center.set((a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + 1.8, (a[2] + b[2]) / 2);
      sphere.radius = lod.axisA.distanceTo(lod.axisB) / 2 + layouts[0].L / 2 + 3;
    }
    // bogie yaw relative to the body: track heading at the bogie minus the module heading
    for (let k = 0; k < bogies.length; k++) {
      const bi = bogieInfo[k];
      const m = state.modules[bi.m];
      if (!m) continue;
      let yaw: number;
      if (opts.trackYaw && state.bogies.length > k) yaw = opts.trackYaw(state.bogies[k]);
      // without track access: a module standing on a single bogie is aligned with the track at that bogie (core
      // articulation model), so only multi-bogie modules show a relative yaw
      else yaw = bi.single ? m.yaw : headingAlong(state, bi.x, moduleX);
      let d = yaw - m.yaw;
      d -= Math.round(d / (Math.PI * 2)) * Math.PI * 2;
      bogies[k].root.rotation.y = Math.max(-0.25, Math.min(0.25, d));
    }
    // wheels
    wheelAngle += (state.v * dt) / (spec.wheelDiameter / 2);
    wheelAngle %= Math.PI * 2;
    for (const b of bogies) b.setWheelAngle(-wheelAngle);
    // doors
    U.uDoor.value.set(state.doorsLeft.open, state.doorsRight.open);
    // pantograph
    panto.set(state.pantograph);

    // ── lights ──
    // natural light level from the environment (smooth through twilight, dimmed by heavy overcast): dark inside < 0.35
    const night = env.daylight < 0.35 ? 1 : 0;
    const dirn = controls.reverser !== 0 ? controls.reverser : state.v < -0.05 ? -1 : 1;
    const lead = dirn >= 0 ? 0 : 1, trail = 1 - lead;
    const braking = state.brakeForce > 2000 || controls.master < -0.05 || state.emergencyApplied;
    const head = controls.headlights;
    for (let r = 0; r < 2; r++) {
      setLamp(LAMP.head(lead, r), C_WHITE, head === 0 ? 2 : head === 1 ? 14 : 16);
      setLamp(LAMP.main(lead, r), C_WHITE, head === 2 ? 20 : 0);
      setLamp(LAMP.head(trail, r), C_WHITE, 0);
      setLamp(LAMP.main(trail, r), C_WHITE, 0);
    }
    // LED corner lines: white at the leading end, red at the trailing end (brighter when braking)
    setLamp(LAMP.strip(lead), C_LED, 2.2);
    setLamp(LAMP.strip(trail), C_RED, braking ? 4.5 : 1.6);
    setLamp(LAMP.tail(lead), C_RED, 0);
    setLamp(LAMP.tail(trail), C_RED, braking ? 9 : 3.5);
    blinkPhase = (blinkPhase + dt * 1.5) % 1;
    const blink = blinkPhase < 0.5;
    // indicators follow the vehicle's own flash cycle (the same one the relay click is tied to)
    const indL = state.indicatorLit && (controls.indicators === -1 || controls.indicators === 2);
    const indR = state.indicatorLit && (controls.indicators === 1 || controls.indicators === 2);
    for (let e = 0; e < 2; e++) {
      setLamp(LAMP.ind(e, 0), C_AMBER, indL ? 8 : 0);
      setLamp(LAMP.ind(e, 1), C_AMBER, indR ? 8 : 0);
    }
    setLamp(LAMP.sideInd(0), C_AMBER, indL ? 6 : 0);
    setLamp(LAMP.sideInd(1), C_AMBER, indR ? 6 : 0);
    const relL = controls.doorRelease === 'left' || controls.doorRelease === 'both';
    const relR = controls.doorRelease === 'right' || controls.doorRelease === 'both';
    const doorBtnL = relL && state.v === 0 ? 3 : 0, doorBtnR = relR && state.v === 0 ? 3 : 0;
    setLamp(LAMP.doorBtn(0), C_GREEN, doorBtnL);
    setLamp(LAMP.doorBtn(1), C_GREEN, doorBtnR);
    const warnL = state.doorsLeft.phase === 'warning' || state.doorsLeft.phase === 'closing' || state.doorsLeft.phase === 'opening';
    const warnR = state.doorsRight.phase === 'warning' || state.doorsRight.phase === 'closing' || state.doorsRight.phase === 'opening';
    setLamp(LAMP.doorWarn(0), C_AMBER, warnL && blink ? 6 : 0);
    setLamp(LAMP.doorWarn(1), C_AMBER, warnR && blink ? 6 : 0);
    const sal = controls.saloonLights ? 1 : 0;
    setLamp(LAMP.saloon, C_WHITE, sal * 3.2);
    setLamp(LAMP.cabDome, C_WHITE, controls.cabLight ? 3 : 0);
    const dayK = night ? 2.6 : 0.22;
    U.uSaloon.value.setRGB(0.42 * sal * dayK, 0.43 * sal * dayK, 0.45 * sal * dayK);
    const cl = controls.cabLight ? (night ? 1.6 : 0.1) : 0;
    if (cabLamp) cabLamp.intensity = controls.cabLight ? (night ? 1.2 : 0.4) : 0;
    U.uCab.value.setRGB(cl, cl * 0.97, cl * 0.92);
    // panel lamps
    pl(PANEL.doorL, relL);
    pl(PANEL.doorR, relR);
    pl(PANEL.doorClose, controls.doorClose, C_PANEL_Y);
    pl(PANEL.bell, controls.bell, C_PANEL_Y);
    pl(PANEL.sand, state.sanding, C_PANEL_Y);
    pl(PANEL.pantoUp, state.pantograph > 0.98);
    pl(PANEL.headlights, head > 0);
    pl(PANEL.wiper, controls.wiper > 0);
    pl(PANEL.indL, indL);
    pl(PANEL.indR, indR);
    pl(PANEL.hazard, controls.indicators === 2 && state.indicatorLit, C_PANEL_R);
    pl(PANEL.saloon, controls.saloonLights);
    pl(PANEL.cab, controls.cabLight);
    pl(PANEL.trackBrake, state.trackBrakeApplied, C_PANEL_Y);
    pl(PANEL.horn, controls.horn, C_PANEL_Y);
    pl(PANEL.emergency, state.emergencyApplied, C_PANEL_R);
    pl(PANEL.fault, state.vigilance > 1 || state.slip > 0.5, C_PANEL_R);
    pl(PANEL.doorsOk, state.doorsLocked);
    pl(PANEL.line, state.powerSource === 'line');
    pl(PANEL.vigilance, state.vigilance > 0 && blink, C_PANEL_R);
    pl(PANEL.battery, state.powerSource !== 'line', state.powerSource === 'none' ? C_PANEL_R : C_PANEL_Y);
    pl(PANEL.parkBrake, state.holdingBrake, C_PANEL_Y);
    pl(PANEL.stopReq, false, C_PANEL_Y);
    pl(PANEL.reverser, controls.reverser !== 0);

    if (spots.length) {
      placeSpots(lead);
      const k = head === 0 ? 0 : head === 1 ? 1 : 1.9;
      for (const s of spots) {
        s.intensity = ((k * 120) / spots.length) * (night ? 1 : 0.6);
        s.angle = head === 2 ? 0.34 : 0.48;
      }
    }

    // display brightness (dimmer at night) & wetness
    const dispK = night ? 0.85 : 1.6;
    M.display.color.setScalar(dispK);
    if (M.cabDisplay) M.cabDisplay.color.setScalar(night ? 0.7 : 1.25);
    applyWetness(S, M, env.wetness);
    U.uRain.value = env.rain;
    // drops refract the sky: follow the daylight continuously (a fixed day value lit them like frost at dusk in rain)
    const dl = Math.min(1, Math.max(0, (env.daylight - 0.03) / 0.6));
    const sky = 0.03 + 0.32 * dl * dl * (3 - 2 * dl);
    U.uDropTint.value.setRGB(sky, sky * 1.02, sky * 1.08);

    // cab & rain
    if (cab) cab.update(controls, state, dt);
    if (rain) rain.update(controls.wiper, env.rain, state.v, dt);

    if (screens) {
      screenTimer -= dt;
      if (screenTimer <= 0) {
        screenTimer = 0.1;
        readout.speedKmh = Math.abs(state.v) * 3.6;
        readout.traction = state.tractionForce > 0 ? state.tractionForce / spec.maxTractiveEffort : -(Math.abs(Math.min(0, state.tractionForce)) + state.brakeForce) / (spec.maxTractiveEffort);
        readout.setpoint = controls.master;
        readout.lineVoltage = state.lineVoltage;
        readout.pantograph = state.pantograph;
        readout.reverser = controls.reverser;
        readout.doorsL = state.doorsLeft.phase;
        readout.doorsR = state.doorsRight.phase;
        readout.doorsLocked = state.doorsLocked;
        readout.vigilance = state.vigilance;
        readout.emergency = state.emergencyApplied;
        readout.sanding = state.sanding;
        readout.trackBrake = state.trackBrakeApplied;
        readout.headlights = controls.headlights;
        readout.wiper = controls.wiper;
        readout.indicators = controls.indicators;
        readout.blink = state.indicatorLit;
        readout.odometer = state.odometer;
        readout.passengers = state.passengers;
        readout.powerSource = state.powerSource;
        readout.battery = state.battery;
        const h = Math.floor(env.timeOfDay), mi = Math.floor((env.timeOfDay - h) * 60);
        readout.clock = (h < 10 ? '0' : '') + h + ':' + (mi < 10 ? '0' : '') + mi;
        screens.draw(readout);
      }
    }
  }

  let mirrorIdx = 0;
  function renderMirrors(renderer: WebGLRenderer, scene: Scene): void {
    if (!cab || !mirrorCams.length) return;
    if (!mirrorRT.length) {
      mirrorRT = [new WebGLRenderTarget(320, 240), new WebGLRenderTarget(320, 240)];
      cab.setMirrorTextures(mirrorRT[0].texture, mirrorRT[1].texture);
    }
    // one camera per call, alternating
    const k = mirrorIdx++ % 2;
    const prev = renderer.getRenderTarget();
    const xr = renderer.xr.enabled;
    renderer.xr.enabled = false;
    cabEye.visible = true;
    renderer.setRenderTarget(mirrorRT[k]);
    renderer.render(scene, mirrorCams[k]);
    renderer.setRenderTarget(prev);
    renderer.xr.enabled = xr;
  }

  function dispose(): void {
    root.removeFromParent();
    disposeInstanceMaterials(M);
    displayTex.dispose();
    wipeTex.dispose();
    screens?.tex.dispose();
    for (const r of mirrorRT) r.dispose();
    bellows?.dispose();
    skeleton?.dispose();
    farMat?.dispose();
    cab?.dispose();
    rain?.dispose();
    releaseGeometry(spec, quality, variant);
  }

  function setDestination(next: string): void {
    if (next === destination) return;
    destination = next;
    updateDisplayDestination(displayTex, opts.line ?? 'T1', destination);
  }

  return {
    root,
    cabEye,
    setDestination,
    update,
    dispose,
    renderMirrors: full ? renderMirrors : undefined,
    info: { variant, modules: layouts.length, meshes },
    lod: lod ?? undefined,
  };
}

export { URBOS_LIEGE } from '../../core/tram/spec.ts';
