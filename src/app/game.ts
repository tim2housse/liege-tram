/**
 * The simulator: composition root and game loop.
 *
 *   boot (main.ts) ─▶ createGame(): GPU tier → renderer → data → environment + simulation + city life → sky, tram
 *   models, world parts → audio → input, HUD, menu → post-processing → shader warm-up ─▶ title menu ─▶ runs
 *
 * One frame (`frame()`):
 *   input.update → catenary feed → sim.update (fixed 120 Hz; steps the environment and city life) → tram models
 *   (interpolated with sim.alpha) → camera rig → precipitation occluders → sky (exposure, shadows) → world parts →
 *   cab mirrors → audio frame + world emitters → HUD → render (post chain or plain).
 * Events: sim.bus → audio, HUD toasts, run bookkeeping, camera head bumps; thunder bearing → sky.
 *
 * Layering for the VR seam (WebXR comes later, in src/xr): everything that is game logic lives in `stepGame()`
 * (simulation, environment, input→controls, audio, HUD state); everything that depends on a flat screen lives in the
 * `Presenter` part (`rig` camera, `post` chain, DOM HUD). An XR session will: add its controller `InputSource` with
 * `input.addSource`, take over the camera (renderer.xr), set `presenter.post = null` and call `game.frame()` from
 * `renderer.setAnimationLoop` — exactly what the desktop loop does here.
 */
import { ACESFilmicToneMapping, HalfFloatType, type Light, WebGLRenderTarget, Matrix4, type PointLight, type SpotLight, PCFShadowMap, PerspectiveCamera, Scene, SRGBColorSpace, Vector2, Vector3, WebGLRenderer, type Object3D } from 'three';
import { createAudio, type AudioEngine, type AudioFrame } from '../audio/index.ts';
import type { QualitySettings, SimEvent, TramControlState, TramState, WeatherKind } from '../core/contracts.ts';
import { Environment } from '../core/env/index.ts';
import { EventBus } from '../core/events.ts';
import { createCityLife, DEFAULT_MAX_PEDESTRIANS, DEFAULT_MAX_VEHICLES, type CityLife } from '../core/life/index.ts';
import { Simulation } from '../core/sim/index.ts';
import type { TrackPath } from '../core/track/index.ts';
import { createInput, type Input, type InputAction } from '../input/index.ts';
import { QUALITY, type RenderContext } from '../render/context.ts';
import { createSkyEnvironment, type PrecipOccluder, type SkyEnvironment } from '../render/env/index.ts';
import { createPostProcessing, type PostProcessing } from '../render/post/index.ts';
import { createTramModel, type TramModel } from '../render/tram/index.ts';
import { createWorld, type World } from '../render/world/index.ts';
import type { WorldBuildContext, WorldFrame } from '../render/world/types.ts';
import { createHud, createMenu, type Hud, type HudLayout, type HudSchedule, type HudView, type Menu, type MenuSettings } from '../ui/index.ts';
import { WEATHER_FR } from '../ui/format.ts';
import { createGroundSampler, type GroundModel } from '../world/ground.ts';
import { applyFacades, loadFacades } from '../world/facades.ts';
import { loadSurface, type SurfaceMap } from '../world/surface.ts';
import type { WorldData } from '../world/schema.ts';
import { CameraRig, CAMERAS, type CameraId } from './cameras.ts';
import { DebugOverlay, type ErrorReporter } from './debug.ts';
import { chooseTier, gpuInfo } from './quality.ts';
import { createHint, createNotice, createSummary, nextPaint, showFatal, type LoadingScreen, type RunSummary } from './screens.ts';
import { isNearMissPenalty, isRulePenalty } from './scoring.ts';
import { saveSettings, WEATHERS, type StoredSettings, type UrlOptions } from './settings.ts';
import { createSoundscape } from './soundscape.ts';
import { createPlaceHints } from './placeHints.ts';
import { FrameProfiler } from './profiler.ts';
import { createCapture } from './capture.ts';
import { LumTrace } from './lumtrace.ts';

type State = 'title' | 'running' | 'paused' | 'summary';

export interface GameDeps {
  root: HTMLElement;
  url: UrlOptions;
  settings: StoredSettings;
  errors: ErrorReporter;
  loading: LoadingScreen;
}

const clamp = (x: number, a: number, b: number) => (x < a ? a : x > b ? b : x);
const hhmm = (t: number) => {
  const m = Math.floor((((t % 24) + 24) % 24) * 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

/** A subsystem that throws in the frame loop is disabled and reported once (no black page, no log flood). */
class Guard {
  readonly failed = new Set<string>();
  private readonly errors: ErrorReporter;
  constructor(errors: ErrorReporter) {
    this.errors = errors;
  }
  run(name: string, fn: () => void): boolean {
    if (this.failed.has(name)) return false;
    try {
      fn();
      return true;
    } catch (e) {
      this.failed.add(name);
      this.errors.report(`${name} (désactivé)`, e);
      return false;
    }
  }
}

async function fetchWithProgress(url: string, onProgress: (frac: number, bytes: number) => void): Promise<ArrayBuffer> {
  const r = await fetch(url);
  if (!r.ok || !r.body) throw new Error(`${url} → HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length')) || 0;
  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  let lastPaint = performance.now();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.byteLength;
    if (performance.now() - lastPaint > 50) {
      lastPaint = performance.now();
      onProgress(total ? got / total : 0.5, got);
    }
  }
  const out = new Uint8Array(got);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  onProgress(1, got);
  return out.buffer;
}

export async function createGame(deps: GameDeps) {
  const { root, url, settings, errors, loading } = deps;
  const t0 = performance.now();
  const timings: Record<string, number> = {};
  const lap = (k: string, t: number) => (timings[k] = Math.round(performance.now() - t));

  // ───────────────────────────── quality tier ─────────────────────────────
  loading.stage('gpu', 0.2, 'Mesure des performances…');
  await nextPaint();
  let tierReason = '';
  let tier = url.quality ?? (settings.qualityPinned ? settings.quality : null);
  let gpuName = '';
  {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2');
    if (!gl) throw new Error('WebGL 2 indisponible');
    const info = gpuInfo(gl);
    gpuName = info.renderer;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    if (!tier) {
      const pick = chooseTier(info);
      tier = pick.tier;
      tierReason = `automatique · ${pick.reason}`;
      settings.autoQuality = { tier, gpu: info.renderer, at: Date.now() };
    } else tierReason = url.quality ? 'paramètre ?q=' : 'choisie dans le menu';
  }
  const quality: QualitySettings = { ...QUALITY[tier] };
  settings.quality = tier;
  saveSettings(settings);
  const usePost = quality.postProcessing && url.post;
  console.info(`[app] quality ${tier} (${tierReason}), post-processing ${usePost ? 'on' : 'off'}`);

  // ───────────────────────────── renderer ─────────────────────────────
  // alpha:false: opaque drawing buffer (vegetation alpha-to-coverage, no page bleeding through); MSAA on the canvas only
  // when there is no post chain (which has its own multisampled HDR target).
  const renderer = new WebGLRenderer({ antialias: !usePost, alpha: false, stencil: false, powerPreference: 'high-performance' });
  const basePixelRatio = Math.min(devicePixelRatio, quality.pixelRatioCap);
  // pixel budget per tier (megapixels): a Retina 2880×1800 canvas is 5.2 MP; an M1 holds ~3 MP with the full chain.
  // Dynamic resolution (adaptResolution) then moves the scale between 0.55 and 1 from the measured frame times.
  const budgetMP: Record<string, number> = { quest: 1.6, low: 1.6, medium: 2.3, high: 3.2, ultra: 6 };
  const canvasMP = (innerWidth * innerHeight * basePixelRatio * basePixelRatio) / 1e6;
  let resScale = clamp(Math.sqrt((budgetMP[tier] ?? 3) / canvasMP), 0.6, 1);
  renderer.setPixelRatio(basePixelRatio * resScale);
  renderer.setSize(innerWidth, innerHeight);
  renderer.outputColorSpace = SRGBColorSpace;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.shadowMap.enabled = quality.shadows;
  renderer.shadowMap.type = PCFShadowMap; // (r187 replaces PCFSoft by PCF at the first shadow render: say so up front, or every warm-up program is the wrong variant)
  renderer.setClearColor(0x0b0d10, 1);
  // count every render of a frame (shadow, mirrors, post passes), reset once per frame in frame()
  renderer.info.autoReset = false;
  const canvas = renderer.domElement;
  canvas.className = 'app-canvas';
  canvas.tabIndex = 0;
  root.prepend(canvas);
  loading.stage('gpu', 1, gpuName);

  // ───────────────────────────── data ─────────────────────────────
  let t = performance.now();
  const jsonBuf = await fetchWithProgress('/data/world.json', (f, b) => loading.stage('data', f * 0.5, `world.json · ${(b / 1e6).toFixed(1)} Mo`));
  const data = JSON.parse(new TextDecoder().decode(jsonBuf)) as WorldData;
  applyFacades(data, await loadFacades('/data/'));
  const terrainBuf = await fetchWithProgress(`/data/${data.terrain.file}`, (f) => loading.stage('data', 0.5 + f * 0.1, 'relief'));
  const need = data.terrain.cols * data.terrain.rows;
  if (terrainBuf.byteLength < need * 4) throw new Error(`terrain: ${terrainBuf.byteLength / 4} échantillons, ${need} attendus`);
  const terrain = new Float32Array(terrainBuf, 0, need);
  // finished-surface map (raised pavements) shared by the parts: build.surface
  let surface: SurfaceMap | undefined;
  try {
    surface = await loadSurface('/data/');
  } catch (e) {
    errors.report('carte des surfaces', e);
  }
  // the ground part's bake (≈ 28 MB): fetched here with progress so that the part's own fetch hits the HTTP cache
  try {
    await fetchWithProgress('/data/ground.json', () => {});
    await fetchWithProgress('/data/ground.bin', (f, b) => loading.stage('data', 0.6 + f * 0.4, `sol · ${(b / 1e6).toFixed(0)} Mo`));
  } catch (e) {
    console.warn('[app] ground bake not prefetched (the ground part will report it):', e);
  }
  lap('data', t);

  // ───────────────────────────── environment, simulation, city life ─────────────────────────────
  t = performance.now();
  loading.stage('sim', 0.1, 'Ligne, signaux, horaires');
  await nextPaint();
  // departure stop: ?start= (index or id) for this session, else the one picked in the menu (remembered)
  let startStation: number | string = url.start ?? settings.startStop ?? 0;
  if (url.mode) settings.mode = url.mode;
  const envBus = new EventBus();
  const env = new Environment({
    bus: envBus,
    seed: 7,
    timeOfDay: url.time ?? settings.timeOfDay,
    dayOfYear: url.day ?? 172,
    weather: url.weather ?? settings.weather,
    timeScale: url.clock ?? 1,
  });
  env.setWeather(url.weather ?? settings.weather, 0);
  const clockScale = url.clock ?? 1;
  const sim = new Simulation(data, {
    env,
    mode: url.mode ?? settings.mode,
    seed: 1,
    startStation,
    coldStart: !settings.assists.autoStart,
    holdForSchedule: true,
    // Owner decision: no AI tram on the player's own track, only oncoming trams on the other one.
    ai: { opposite: 2, ahead: 0, behind: 0 },
  });
  sim.paused = true;
  envBus.onAny((e) => sim.bus.emit(e));
  const tracks = new Map<string, TrackPath>(sim.tracks);
  let playerTrackId = sim.entry.trackId;
  let playerDestination = playerTrackId === 'main-in' ? 'Standard' : 'Coronmeuse';
  let track = sim.playerTrack;
  let lineStops = sim.stops.get(track.id) ?? [];
  {
    const i = typeof startStation === 'number' ? startStation : lineStops.findIndex((x) => x.id === startStation);
    startStation = clamp(i < 0 ? 0 : i, 0, Math.max(0, lineStops.length - 1));
    if (lineStops[startStation]?.terminal) startStation = Math.max(0, startStation - 1);
  }
  const ground: GroundModel = createGroundSampler(data, terrain, tracks.values());
  loading.stage('sim', 0.45, 'Circulation et piétons');
  await nextPaint();
  let life: CityLife | null = null;
  try {
    life = createCityLife(data, sim, {
      radius: tier === 'quest' ? 220 : 320,
      maxVehicles: Math.round(DEFAULT_MAX_VEHICLES * quality.density),
      maxPedestrians: Math.round(DEFAULT_MAX_PEDESTRIANS * quality.density),
    });
  } catch (e) {
    errors.report('vie urbaine', e);
  }
  lap('sim', t);

  // ───────────────────────────── scene, sky, trams ─────────────────────────────
  const scene = new Scene();
  const camera = new PerspectiveCamera(60, innerWidth / innerHeight, 0.1, 4000);
  const ctx: RenderContext = { renderer, scene, camera, quality };
  const sky: SkyEnvironment = createSkyEnvironment(ctx);
  sim.bus.on('thunder', (e) => {
    if (e.bearing !== undefined) sky.setStrikeBearing(e.bearing);
  });
  const tramLength = sim.spec.moduleLengths.reduce((a, b) => a + b, 0);
  const playerModel: TramModel = createTramModel(sim.spec, quality, { variant: 'full', destination: playerDestination, trackYaw: (s) => track.yawAt(s) });
  scene.add(playerModel.root);
  const aiModels = new Map<string, TramModel>();
  // car bodies of the player's tram, for the precipitation occluders
  const bodies: Object3D[] = [];
  for (let i = 0; i < sim.spec.moduleLengths.length; i++) {
    const b = playerModel.root.getObjectByName(`body-${i}`);
    if (b) bodies.push(b);
  }

  // ───────────────────────────── world parts ─────────────────────────────
  t = performance.now();
  const build: WorldBuildContext = { ctx, world: data, tracks, ground, sky, sim, life: life ?? undefined, surface };
  const world: World = await createWorld(build, {
    onPart: async (name, done, total, info) => {
      loading.stage('world', (done + (info ? 0 : 0.15)) / Math.max(1, total), info ? `${name} · ${Math.round(info.buildMs)} ms${info.status !== 'ok' ? ' · ÉCHEC' : ''}` : `${name}…`);
      await nextPaint();
    },
  });
  scene.add(world.group);
  // AI trams: drawn by the 'life' part when it runs (as in the world harness), else cheap tram models here
  const lifeDrawsTrams = world.parts.some((p) => p.name === 'life' && p.status === 'ok');
  if (!lifeDrawsTrams) {
    for (const tr of sim.trams) {
      if (tr.role !== 'ai') continue;
      const path = sim.tracks.get(tr.trackId)!;
      const m = createTramModel(sim.spec, quality, { variant: 'cheap', trackYaw: (s) => path.yawAt(s), destination: tr.trackId === 'main-in' ? 'Standard' : 'Coronmeuse' });
      m.root.visible = false;
      scene.add(m.root);
      aiModels.set(tr.id, m);
    }
  }
  // Real lights (furniture's lamp pool, tram headlights / cab lamp) cost every lit fragment of every material even at
  // intensity 0 (three keeps them in the shader loop): measured 57 → 22 ms for the cab view at 1600×900 on an M1.
  // The furniture part switches its own pool as one block (on while the street lights are lit); every other real light
  // (trams) follows that switch, so there are exactly two light setups — all lights (compiled during loading) and none
  // (compiled during loading too, see the warm-up) — i.e. two shader variants per material. Without a furniture part,
  // the fallback is the old rule: everything off while every light is dark.
  const collectLights = (root: Object3D, out: Light[]) =>
    root.traverse((o) => {
      if ((o as PointLight).isPointLight || (o as SpotLight).isSpotLight) out.push(o as Light);
    });
  const poolLights: Light[] = [];
  const otherLights: Light[] = [];
  for (const p of world.parts) if (p.part) collectLights(p.part.group, p.name === 'furniture' ? poolLights : otherLights);
  collectLights(playerModel.root, otherLights);
  for (const m of aiModels.values()) collectLights(m.root, otherLights);
  let lightsOn = true;
  for (const p of world.parts) if (p.status !== 'ok') errors.report(`partie « ${p.name} »`, p.error ?? 'échec');
  lap('world', t);

  // ───────────────────────────── audio ─────────────────────────────
  t = performance.now();
  loading.stage('audio', 0.2, 'Synthèse des sons');
  await nextPaint();
  let audio: AudioEngine | null = null;
  try {
    audio = createAudio({ masterVolume: url.mute ? 0 : settings.volume, maxSpatialVoices: tier === 'quest' ? 6 : 10 });
  } catch (e) {
    errors.report('audio', e);
  }
  const soundscape = audio ? createSoundscape(audio, sim, life) : null;
  lap('audio', t);

  // ───────────────────────────── input, HUD, menus ─────────────────────────────
  const ui = document.createElement('div');
  ui.className = 'app-ui';
  root.append(ui);
  const input: Input = createInput(canvas, { assists: settings.assists });
  const hud: Hud = createHud(ui, { onHelpClose: () => hud.showHelp(false) });
  hud.setBindings(input.bindings);
  hud.setVisible(false);
  const notice = createNotice(ui);
  const hint = createHint(ui);
  const summary = createSummary(ui, {
    onRestart: () => startRun(),
    onReturn: () => startReturn(),
    onClose: () => {
      summary.hide();
      state = 'running';
      input.setEnabled(true);
    },
  });

  // ───────────────────────────── post-processing, camera rig ─────────────────────────────
  let post: PostProcessing | null = null;
  if (usePost) {
    try {
      // high-density displays need less MSAA (the pixels are small; wires are thin geometry, still covered by 2×)
      const msaa = renderer.getPixelRatio() >= 1.4 ? 2 : 4;
      post = createPostProcessing(renderer, scene, camera, quality, { ao: url.ao ? undefined : false, bloom: url.bloom, msaa });
      post.params.bloomGain = settings.bloom;
    } catch (e) {
      errors.report('post-traitement', e);
      post = null;
    }
  }
  const rig = new CameraRig(camera, canvas, { model: playerModel, ground, drawDistance: quality.drawDistance, tramLength });
  rig.onChange = (_id, label) => notice.show(label, 'Caméra', 1500);

  // ───────────────────────────── state ─────────────────────────────
  let state: State = 'title';
  let photo = false;
  const HUD_LAYOUTS: HudLayout[] = ['full', 'minimal', 'off'];
  const HUD_LABEL: Record<HudLayout, string> = { full: 'Complet', minimal: 'Minimal', off: 'Masqué (alertes seules)' };
  /** Inside the tram the cab's own displays show speed, voltage and doors: the HUD keeps a separate, minimal layout. */
  const insideView = () => rig.current === 'cab' || rig.current === 'saloon';
  const hudLayout = (): HudLayout => (insideView() ? settings.hudInside : settings.hudOutside);
  let timeTarget: number | null = null;
  let pendingQuality: string | null = null;
  const run = {
    stopErrors: [] as { name: string; error: number }[],
    rules: new Map<string, number>(),
    nearMisses: 0,
    passengers: 0,
    finishedShown: false,
  };

  // ───────────────────────────── events ─────────────────────────────
  sim.bus.onAny((e: SimEvent) => {
    if (audio) guard.run('audio.onEvent', () => audio!.onEvent(e));
    if (state !== 'title') guard.run('hud.notify', () => hud.notify(e));
    switch (e.type) {
      case 'stationArrived':
        run.stopErrors.push({ name: e.name, error: e.stopError });
        break;
      case 'stationDeparted':
        run.passengers += sim.line.view.lastBoarded;
        break;
      case 'score':
        if (e.delta < 0 && isNearMissPenalty(e.reason)) run.nearMisses++;
        if (e.delta < 0 && isRulePenalty(e.reason)) {
          const k = e.reason.replace(/\s*\(.*\)\s*$/, '').replace(/\s*:.*$/, '');
          run.rules.set(k, (run.rules.get(k) ?? 0) + 1);
        }
        break;
      case 'railJoint':
      case 'pointsClatter':
        if (e.bogie === 0) rig.bump(e.speed);
        break;
    }
  });

  // ───────────────────────────── menu ─────────────────────────────
  const menu: Menu = createMenu(ui, {
    onStart: (s) => {
      applyMenu(s);
      if (maybeReloadForQuality()) return;
      startRun();
    },
    onResume: () => {
      if (maybeReloadForQuality()) return;
      resume();
    },
    onRestart: () => {
      if (maybeReloadForQuality()) return;
      startRun();
    },
    onChange: (s, k) => applyMenu(s, k),
    onQuit: () => {
      saveSettings(settings);
      location.href = location.pathname;
    },
    onStartStop: (i) => {
      startStation = i;
      settings.startStop = i;
      saveSettings(settings);
    },
  });
  menu.setStops(lineStops.map((x) => ({ name: x.name, disabled: x.terminal })), startStation as number);
  menu.setSettings({ mode: settings.mode, timeOfDay: env.state.timeOfDay, weather: env.state.weather, quality: tier, volume: settings.volume, assists: settings.assists, bloom: settings.bloom });
  menu.setVrAvailable(false);

  function applyMenu(s: MenuSettings, k?: keyof MenuSettings): void {
    if (!k || k === 'timeOfDay') {
      if (Math.abs(s.timeOfDay - env.state.timeOfDay) > 1e-3) {
        env.setTime(s.timeOfDay);
        sky.invalidate();
        timeTarget = null;
      }
      settings.timeOfDay = s.timeOfDay;
    }
    if (!k || k === 'weather') {
      if (s.weather !== env.state.weather) setWeather(s.weather, state === 'title' ? 0 : 6);
      settings.weather = s.weather;
    }
    if (!k || k === 'bloom') {
      settings.bloom = s.bloom;
      if (post) post.params.bloomGain = s.bloom;
    }
    if (!k || k === 'volume') {
      settings.volume = s.volume;
      audio?.setMasterVolume(url.mute ? 0 : s.volume);
    }
    if (!k || k === 'assists') {
      settings.assists = { ...s.assists };
      input.setAssists(s.assists);
    }
    if (!k || k === 'mode') {
      settings.mode = s.mode;
      if (state !== 'title') setMode(s.mode, false);
    }
    if (k === 'quality') {
      settings.quality = s.quality;
      settings.qualityPinned = true;
      pendingQuality = s.quality !== tier ? s.quality : null;
      if (pendingQuality) notice.show('Qualité graphique', 'Appliquée au rechargement de la page', 2600);
    }
    saveSettings(settings);
  }

  function maybeReloadForQuality(): boolean {
    if (!pendingQuality) return false;
    saveSettings(settings);
    const u = new URL(location.href);
    if (u.searchParams.has('q')) u.searchParams.set('q', pendingQuality);
    location.replace(u.toString());
    return true;
  }

  function setWeather(w: WeatherKind, seconds: number): void {
    env.setWeather(w, seconds);
    if (seconds <= 0) {
      // an instant change (menu, automation) starts from a settled ground: no snow left over from a previous choice
      if (w !== 'snow') env.setSnowCover(0);
      sky.invalidate();
    }
  }

  function setMode(mode: 'drive' | 'ride', announce = true): void {
    if (mode === sim.mode) return;
    if (mode === 'drive') {
      // take over from the autopilot without a jolt: same switches as it had
      const d = sim.playerDriver.controls;
      const c = input.controls;
      c.reverser = d.reverser;
      c.pantographUp = d.pantographUp;
      c.headlights = d.headlights;
      c.wiper = d.wiper;
      c.doorRelease = d.doorRelease;
      c.indicators = 0;
      c.cabLight = d.cabLight;
      c.saloonLights = d.saloonLights;
    }
    sim.setMode(mode);
    settings.mode = mode;
    menu.setSettings({ mode });
    saveSettings(settings);
    if (announce) notice.show(mode === 'drive' ? 'Vous avez les commandes' : 'Balade automatique', mode === 'drive' ? 'Conduite manuelle' : 'Le tram roule seul', 2200);
  }

  // ───────────────────────────── run lifecycle ─────────────────────────────
  function catenaryAhead(): boolean {
    const p = sim.player;
    return track.hasCatenaryAt(p.pantographS + Math.max(p.state.v, 2) * 3.5);
  }

  function startRun(): void {
    summary.hide();
    menu.hide();
    sim.restart(startStation, playerTrackId);
    track = sim.playerTrack;
    playerDestination = playerTrackId === 'main-in' ? 'Standard' : 'Coronmeuse';
    playerModel.setDestination(playerDestination);
    place.reset();
    schedAcc = 1; // new LineService: refresh the HUD timetable on the next frame
    life?.followPlayer();
    const e = sim.entry;
    if (!settings.assists.autoStart) {
      // cold cab: pantograph down, everything off (what the assists imply)
      e.tram.reset(e.tram.state.s, false);
      e.prevS = e.tram.state.s;
      sim.signals.syncTram(e.id);
    }
    input.setCatenary(catenaryAhead());
    input.reset();
    if (env.state.daylight < 0.35) input.controls.headlights = 1;
    input.controls.saloonLights = true;
    sim.setMode(settings.mode);
    sim.paused = false;
    run.stopErrors.length = 0;
    run.rules.clear();
    run.nearMisses = 0;
    run.passengers = 0;
    run.finishedShown = false;
    rig.setAutoOrbit(0);
    const cam = (url.camera && CAMERAS.some((c) => c.id === url.camera) ? url.camera : settings.mode === 'drive' ? 'cab' : (settings.camera ?? 'cab')) as CameraId;
    rig.select(cam, true);
    soundscape?.clear();
    state = 'running';
    input.setEnabled(true);
    hud.setLayout(hudLayout());
    hud.setVisible(!photo);
    void audio?.resume();
    env.timeScale = clockScale;
    canvas.focus({ preventScroll: true });
    coachReset();
  }

  function getReturnRoute(trackId = playerTrackId): { trackId: string; stops: typeof lineStops } | null {
    const reverseId = trackId === 'main-out' ? 'main-in' : trackId === 'main-in' ? 'main-out' : null;
    if (!reverseId) return null;
    const stops = sim.stops.get(reverseId);
    const currentStops = sim.stops.get(trackId);
    const terminal = currentStops?.[currentStops.length - 1];
    if (!stops?.length || !terminal || stops[0].id !== terminal.id) return null;
    return { trackId: reverseId, stops };
  }

  function startReturn(): void {
    const route = getReturnRoute();
    if (!route) return;
    playerTrackId = route.trackId;
    lineStops = route.stops;
    startStation = 0;
    settings.startStop = 0;
    saveSettings(settings);
    menu.setStops(lineStops.map((x) => ({ name: x.name, disabled: x.terminal })), 0);
    startRun();
  }

  // ───────────────────────────── contextual hints (state-driven, transient) ─────────────────────────────
  // One short line chosen from the tram's state (standing at a stop with closed doors → release them; exchange over →
  // close them; locked and allowed to leave → master controller…). A hint disappears as soon as its condition is no
  // longer true (e.g. the tram moves), and each one is shown at most ~14 s per occurrence.
  const coachSt = { key: '', shown: 0, acc: 0, runT: 0, done: new Set<string>() };
  // key names as printed on the user's keyboard (AZERTY / QWERTY), from the input module's bindings
  const kbd = (id: string) => `<kbd>${(input.bindings.find((b) => b.id === id)?.keys[0] ?? '?').replace(/</g, '&lt;')}</kbd>`;
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  function coachReset(): void {
    coachSt.key = '';
    coachSt.shown = coachSt.acc = coachSt.runT = 0;
    coachSt.done.clear();
    hint.hide();
  }
  function coachPick(): [string, string] | null {
    if (state !== 'running' || photo) return null;
    const first = coachSt.runT < 25 ? ` · aide ${kbd('help')} · caméras <kbd>1</kbd>–<kbd>6</kbd>` : '';
    if (sim.mode === 'ride') return coachSt.runT < 9 ? ['ride', `<b>Balade automatique</b> — le tram roule seul. Reprendre les commandes ${kbd('ride')}${first}`] : null;
    const p = sim.player.state;
    const lv = sim.line.view;
    if (Math.abs(p.v) > 0.3 || !lv.hasNextStop) return null;
    const ns = lv.nextStop;
    const atStop = lv.phase === 'atStation' || Math.abs(ns.distance) < 3;
    const name = esc(ns.name);
    const ctl = input.controls;
    if (atStop) {
      const doors = ns.side === 'left' ? p.doorsLeft : p.doorsRight;
      const closed = doors.phase === 'closed';
      // standing on the mark before the arrival registers, or arrived with the exchange still to do
      if (closed && (sim.line.exchanging || lv.phase !== 'atStation')) return [`release ${ns.id}`, `<b>${name}</b> — libérez les portes ${kbd(ns.side === 'left' ? 'doorLeft' : 'doorRight')} pour l’échange des voyageurs${first}`];
      if (!closed && sim.line.exchanging) return null;
      if (!p.doorsLocked) return sim.line.canDepart ? [`close ${ns.id}`, `Échange terminé — fermez les portes ${kbd('doorClose')}${first}`] : null;
      if (!sim.line.canDepart) return [`hold ${ns.id}`, `Portes verrouillées — attendez l’heure de départ`];
    }
    if (p.doorsLocked && ctl.master <= 0.02 && ((atStop && lv.phase === 'atStation') || (!atStop && coachSt.runT < 25))) {
      const auto = settings.assists.autoDeadman ? '' : ` · maintenez ${kbd('deadman')} (veille)`;
      const rev = ctl.reverser <= 0 ? `inverseur en avant, puis ` : '';
      return [`go ${ns.id}`, `Prêt au départ — ${rev}manipulateur ${kbd('leverUp')}/${kbd('leverDown')}${auto}${first}`];
    }
    return null;
  }
  function coach(dt: number): void {
    coachSt.runT += dt;
    coachSt.acc += dt;
    if (coachSt.key) coachSt.shown += dt;
    if (coachSt.acc < 0.25) return;
    coachSt.acc = 0;
    const pick = coachPick();
    const k = pick && !coachSt.done.has(pick[0]) ? pick[0] : '';
    if (k !== coachSt.key) {
      coachSt.key = k;
      coachSt.shown = 0;
      if (pick && k) hint.show(pick[1], 14000);
      else hint.hide();
    } else if (k && coachSt.shown > 14) {
      coachSt.done.add(k);
      coachSt.key = '';
      hint.hide();
    }
  }

  function pause(): void {
    if (state !== 'running') return;
    state = 'paused';
    sim.paused = true;
    input.setEnabled(false);
    menu.setSettings({ timeOfDay: env.state.timeOfDay, weather: env.state.weather, mode: sim.mode });
    menu.show('pause');
    hint.hide();
    const ac = audio?.context as AudioContext | undefined;
    if (ac && 'suspend' in ac) void ac.suspend();
  }

  function resume(): void {
    if (state !== 'paused') return;
    menu.hide();
    state = 'running';
    sim.paused = false;
    input.setEnabled(true);
    void audio?.resume();
    canvas.focus({ preventScroll: true });
  }

  function showSummary(): void {
    const sc = sim.line.score;
    const violations = [...run.rules.entries()].map(([label, count]) => ({ label, count }));
    const routeOrigin = lineStops[typeof startStation === 'number' ? startStation : lineStops.findIndex((x) => x.id === startStation)];
    const terminal = lineStops[lineStops.length - 1];
    const returnRoute = getReturnRoute();
    const s: RunSummary = {
      mode: sim.mode,
      score: { ...sc },
      originName: routeOrigin?.name ?? lineStops[0]?.name ?? '',
      terminalName: terminal?.name ?? 'Terminus',
      returnTo: returnRoute ? returnRoute.stops[returnRoute.stops.length - 1].name : undefined,
      stopErrors: run.stopErrors.slice(),
      lateness: sim.line.view.scheduleDeviation,
      durationS: sim.line.view.serviceTime,
      violations,
      nearMisses: run.nearMisses,
      passengersCarried: run.passengers,
    };
    state = 'summary';
    input.setEnabled(false);
    hint.hide();
    summary.show(s);
  }

  // ───────────────────────────── input actions ─────────────────────────────
  input.onAction((a: InputAction) => {
    switch (a.type) {
      case 'pause':
        if (hud.isHelpOpen()) hud.showHelp(false);
        else if (state === 'running') pause();
        else if (state === 'paused') resume();
        break;
      case 'help':
        if (state === 'running' || state === 'paused') {
          hud.setBindings(input.bindings);
          hud.showHelp(!hud.isHelpOpen());
        }
        break;
      case 'camera':
        if (state !== 'running' && state !== 'summary') break;
        if (a.op === 'select') rig.selectIndex(a.index);
        else rig.step(a.op === 'next' ? 1 : -1);
        settings.camera = rig.current;
        saveSettings(settings);
        break;
      case 'look':
        rig.look(a.dx, a.dy);
        break;
      case 'zoom':
        rig.wheel(a.delta);
        break;
      case 'lookReset':
        rig.resetLook();
        break;
      case 'toggleHud':
        if (state === 'title') break;
        {
          // cycle full → minimal → off for the current view class (inside the tram / external cameras), remembered
          const next = HUD_LAYOUTS[(HUD_LAYOUTS.indexOf(hudLayout()) + 1) % HUD_LAYOUTS.length];
          if (insideView()) settings.hudInside = next;
          else settings.hudOutside = next;
          saveSettings(settings);
          hud.setLayout(next);
          notice.show(HUD_LABEL[next], insideView() ? 'Affichage · vues intérieures' : 'Affichage · caméras extérieures', 1600);
        }
        break;
      case 'photoMode':
        photo = !photo;
        hud.setVisible(!photo && state !== 'title');
        notice.setVisible(!photo);
        hint.setVisible(!photo);
        errors.setVisible(!photo);
        debug.setVisible(!photo && url.debug);
        break;
      case 'timeOfDay': {
        const base = timeTarget ?? env.state.timeOfDay;
        timeTarget = base + a.dir * 0.25;
        notice.show(hhmm(timeTarget), 'Heure', 1200);
        break;
      }
      case 'cycleWeather': {
        const next = WEATHERS[(WEATHERS.indexOf(env.state.weather) + 1) % WEATHERS.length];
        setWeather(next, 20);
        settings.weather = next;
        saveSettings(settings);
        notice.show(WEATHER_FR[next], 'Météo (transition 20 s)', 2000);
        break;
      }
      case 'toggleRide':
        if (state === 'running') setMode(sim.mode === 'drive' ? 'ride' : 'drive');
        break;
      case 'restart':
        if (state === 'running' || state === 'summary') startRun();
        break;
      case 'gamepad':
        notice.show(a.connected ? 'Manette connectée' : 'Manette déconnectée', a.name, 2500);
        break;
    }
  });

  // ───────────────────────────── per-frame helpers ─────────────────────────────
  const guard = new Guard(errors);
  const frameW: WorldFrame = { env: env.state, dt: 0, time: 0, camera, focusS: 0, focusPos: new Vector3() };
  const mainOutTrack = tracks.get('main-out');
  const focusSRef = { s: 0, distance: 0, lateral: 0 };
  const hudView: HudView = {
    tram: sim.player.state,
    controls: input.controls,
    env: env.state,
    speedLimitKmh: 50,
    nextStation: { name: '', distance: 0 },
    lineName: 'T1',
    destination: playerDestination,
    clock: '12:00',
    mode: 'drive',
    fps: 60,
  };
  const nextStation = { name: '', distance: 0 };
  const schedule: HudSchedule = {
    arrivalIn: 0, arrivalClock: '', deviation: 0, punctual: true, onTimeTolerance: 30, atPlatform: false, departureIn: 0, departureClock: '',
    minDwellRemaining: 0, departurePermitted: false, departBlocker: 'none', doorsOpen: false, upcoming: [],
  };
  const upcomingPool = Array.from({ length: 4 }, () => ({ name: '', clock: '' }));
  let schedAcc = 1;
  /**
   * Timetable for the HUD, straight from `sim.line.view` (refreshed 4× per second). `sim.line` is re-read on every call:
   * `sim.restart()` creates a new LineService. Clock labels = time of day now + seconds from now.
   */
  function updateSchedule(dt: number): HudSchedule | undefined {
    const lv = sim.line.view;
    if (!lv.hasNextStop) return undefined;
    schedAcc += dt;
    if (schedAcc < 0.25) return schedule;
    schedAcc = 0;
    const scale = Math.max(1e-6, env.timeScale || 1);
    const clockIn = (sec: number) => hhmm(env.state.timeOfDay + (sec * scale) / 3600);
    const ns = lv.nextStop;
    schedule.arrivalIn = ns.arrivalIn;
    schedule.arrivalClock = clockIn(ns.arrivalIn);
    schedule.deviation = lv.scheduleDeviation;
    schedule.punctual = lv.punctual;
    schedule.onTimeTolerance = lv.onTimeTolerance;
    schedule.atPlatform = lv.atPlatform;
    schedule.departureIn = lv.departIn;
    schedule.departureClock = clockIn(lv.departIn);
    schedule.minDwellRemaining = lv.minDwellRemaining;
    schedule.departurePermitted = lv.departPermitted;
    schedule.departBlocker = lv.departBlocker;
    const p = sim.player.state;
    const doors = ns.side === 'left' ? p.doorsLeft : p.doorsRight;
    schedule.doorsOpen = doors.phase !== 'closed';
    schedule.upcoming.length = 0;
    for (let k = 1; k <= upcomingPool.length && k < lv.upcomingCount; k++) {
      const row = lv.upcoming[k];
      const u = upcomingPool[k - 1];
      u.name = row.name;
      u.clock = clockIn(row.arriveIn);
      schedule.upcoming.push(u);
    }
    return schedule;
  }
  const place = createPlaceHints(data);
  /** A simulation system (city life...) that threw was removed by the sim: show it once in the error badge and the console. */
  let failuresReported = 0;
  function reportSimFailures(): void {
    const f = sim.systemFailures;
    while (failuresReported < f.length) errors.report('simulation : système retiré', f[failuresReported++]);
  }
  const audioFrame: AudioFrame = {
    tram: sim.player.state,
    controls: input.controls,
    env: env.state,
    listener: { pos: [0, 0, 0], forward: [0, 0, -1], up: [0, 1, 0], inCab: true },
    surface: 'grass',
    curvature: 0,
  };
  const occluders: PrecipOccluder[] = bodies.map(() => ({ inv: new Matrix4(), half: new Vector3() }));
  const boxM = new Matrix4();
  const tmpV = new Vector3();
  const fwdV = new Vector3();
  const upV = new Vector3();
  let mirrorAcc = 0;
  let fps = 60;
  let frameMsAvg = 16;
  let lastFrame = performance.now();
  let frames = 0;
  let resAcc = 0;
  let resBad = 0;
  let resGood = 0;
  const dynRes = new URLSearchParams(location.search).get('dynres') !== '0';
  /** Fixed frame time while the deterministic capture (capture.ts) drives the frames; null = real time. */
  let fixedDt: number | null = null;
  /** Capture only: HUD presentation mode override, and a tap receiving each frame's audio inputs (offline sound). */
  let hudModeOverride: 'drive' | 'ride' | null = null;
  let audioTap: ((f: AudioFrame, dt: number) => void) | null = null;

  function gateLights(force?: boolean): void {
    let on: boolean;
    if (force !== undefined) {
      on = force;
      for (const l of poolLights) l.visible = on;
    } else if (poolLights.length) on = poolLights[0].visible;
    else {
      on = false;
      for (const l of otherLights) if (l.intensity > 1e-4) on = true;
    }
    if (on === lightsOn && force === undefined) return;
    lightsOn = on;
    for (const l of otherLights) l.visible = on;
  }

  function updateOccluders(): void {
    const fl = sim.spec.floorHeight;
    const hgt = sim.spec.height;
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      const L = sim.spec.moduleLengths[i] ?? 3;
      // body group origin: module centre at floor height; box from rail level to the roof
      boxM.makeTranslation(0, hgt / 2 - fl, 0).premultiply(b.matrixWorld);
      occluders[i].inv.copy(boxM).invert();
      occluders[i].half.set(sim.spec.width / 2 - 0.02, hgt / 2, L / 2 + 0.05);
    }
    sky.setPrecipitationOccluders(occluders);
  }

  function poseTrams(dt: number, controls: TramControlState): void {
    playerModel.update(sim.player.state, controls, env.state, dt);
    playerModel.root.updateMatrixWorld(true);
    for (const [id, m] of aiModels) {
      const tr = sim.tramById(id);
      if (!tr) {
        m.root.visible = false;
        continue;
      }
      m.root.visible = !tr.hidden;
      if (!tr.hidden) m.update(tr.tram.state as TramState, tr.driver.controls, env.state, dt);
    }
  }

  function setResolution(scale: number): void {
    resScale = scale;
    renderer.setPixelRatio(basePixelRatio * scale);
    if (post) post.setSize(innerWidth, innerHeight);
    else renderer.setSize(innerWidth, innerHeight);
  }

  let frameHook: ((cpuMs: number) => void) | null = null;
  // ── profiler (dev hook app.profile): subsystem slots, world parts wrapped ──
  const prof = new FrameProfiler(renderer, () => sky.stats.envUpdates);
  let lumTrace: LumTrace | null = null;
  let mirrorThisFrame = 0;
  const P = {
    sim: prof.slot('input+sim'),
    trams: prof.slot('trams'),
    rig: prof.slot('camera'),
    precip: prof.slot('precip occluders'),
    sky: prof.slot('sky'),
    world: prof.slot('world (all parts)'),
    lights: prof.slot('lights gate'),
    mirrors: prof.slot('mirrors'),
    audio: prof.slot('audio'),
    hud: prof.slot('hud'),
    render: prof.slot('render (CPU submit)'),
  };
  // simulation systems (city life: traffic, pedestrians, parked cars…) timed separately inside 'input+sim'
  sim.systems.forEach((sys, k) => {
    const slot = prof.slot(`sim system ${k}${sys === (life as unknown) ? ' (life)' : ''}`);
    const orig = sys.step.bind(sys);
    sys.step = (dt, sm) => {
      if (!prof.capturing) return orig(dt, sm);
      const t1 = performance.now();
      orig(dt, sm);
      prof.add(slot, performance.now() - t1);
    };
  });
  for (const pi of world.parts) {
    const part = pi.part;
    if (!part?.update) continue;
    const slot = prof.slot(`part:${pi.name}`);
    const orig = part.update.bind(part);
    part.update = (f: WorldFrame) => {
      if (!prof.capturing) return orig(f);
      const t1 = performance.now();
      orig(f);
      prof.add(slot, performance.now() - t1);
    };
  }
  /** Post chain switch (the XR session and the dev tools turn it off; the chain itself stays allocated). */
  let postOn = true;
  let lastResChange = 0;
  let upgradeCooldown = 8000;
  let lastWasUpgrade = false;
  /** Dynamic resolution: drop the render scale when frames are slow, raise it again slowly (with back-off). */
  function adaptResolution(dt: number, ms: number): void {
    if (!dynRes || state !== 'running' || fixedDt !== null) return;
    resAcc += dt;
    if (ms > 24) resBad += dt;
    else if (ms < 17.5) resGood += dt;
    if (resAcc < 2) return;
    const now = performance.now();
    const minScale = Math.max(0.55, 0.75 / basePixelRatio);
    if (resBad > 1.2 && resScale > minScale + 1e-3) {
      if (lastWasUpgrade && now - lastResChange < 10000) upgradeCooldown = Math.min(120000, upgradeCooldown * 2);
      setResolution(Math.max(minScale, resScale - 0.1));
      lastResChange = now;
      lastWasUpgrade = false;
    } else if (resGood > 1.9 && resScale < 1 - 1e-3 && now - lastResChange > upgradeCooldown) {
      setResolution(Math.min(1, resScale + 0.1));
      lastResChange = now;
      lastWasUpgrade = true;
    }
    resAcc = resBad = resGood = 0;
  }

  /** Everything that is game logic (shared with a future XR loop). */
  function stepGame(dt: number): TramControlState {
    const ctl = input.update(dt);
    input.setCatenary(catenaryAhead());
    // smooth time-of-day jumps from the hotkeys (fast clock, the sky follows without a snap)
    if (timeTarget !== null) {
      const cur = env.state.timeOfDay;
      let d = timeTarget - cur;
      if (Math.abs(d) > 12) d -= Math.sign(d) * 24;
      const stepH = Math.sign(d) * Math.min(Math.abs(d), dt * 3);
      env.setTime((cur + stepH + 24) % 24);
      if (Math.abs(d) < 1e-3) timeTarget = null;
    }
    if (state === 'running' || state === 'summary') {
      guard.run('simulation', () => sim.update(dt, ctl));
      reportSimFailures();
    } else {
      // paused / title: the clock stands still but weather transitions still play
      const ts = env.timeScale;
      env.timeScale = 0;
      env.step(dt);
      env.timeScale = ts;
    }
    if (state === 'running' && !run.finishedShown && sim.line.view.finished) {
      run.finishedShown = true;
      showSummary();
    }
    return sim.mode === 'drive' ? ctl : sim.playerDriver.controls;
  }

  /** One full frame. */
  function frame(): void {
    const now = performance.now();
    const realDt = (now - lastFrame) / 1000;
    lastFrame = now;
    const dt = fixedDt ?? clamp(realDt, 0, 0.1);
    frames++;
    const visualDt = state === 'paused' ? 0 : dt;

    renderer.info.reset();
    prof.begin();
    prof.gpuBegin();
    const controls = stepGame(dt);
    prof.lap(P.sim);
    const st = sim.player.state;
    const noseS = Math.min(track.length, sim.interpolatedS(sim.entry));
    const smp = track.sample(Math.max(0, noseS));
    guard.run('tram', () => poseTrams(visualDt, controls));
    prof.lap(P.trams);
    const pose = rig.update({ dt, noseS, state: st, track, curvature: smp.curvature });
    prof.lap(P.rig);
    guard.run('precipitation', updateOccluders);
    sky.setShadowFocus(pose.focus, pose.forward);
    prof.lap(P.precip);
    guard.run('sky', () => sky.update(env.state, dt));
    prof.lap(P.sky);
    frameW.dt = visualDt;
    frameW.time = sim.time;
    if (track.id === 'main-out' || !mainOutTrack) {
      frameW.focusS = noseS;
    } else {
      const nearest = mainOutTrack.nearest(smp.pos[0], smp.pos[2], focusSRef.s, 120, focusSRef);
      if (nearest.distance > 12) mainOutTrack.nearest(smp.pos[0], smp.pos[2], undefined, 40, focusSRef);
      frameW.focusS = focusSRef.s;
    }
    frameW.focusPos.set(smp.pos[0], smp.pos[1], smp.pos[2]);
    world.update(frameW);
    prof.lap(P.world);
    gateLights();
    prof.lap(P.lights);
    // cab rear-view monitors, ~6 Hz per side, only when they can be seen
    if (rig.current === 'cab' && playerModel.renderMirrors) {
      mirrorAcc += dt;
      if (mirrorAcc > 1 / 12) {
        mirrorAcc = 0;
        // reuse this frame's sun shadow map (otherwise every mirror render re-renders it)
        const au = renderer.shadowMap.autoUpdate;
        renderer.shadowMap.autoUpdate = false;
        guard.run('rétroviseurs', () => playerModel.renderMirrors!(renderer, scene));
        mirrorThisFrame = 1;
        renderer.shadowMap.autoUpdate = au;
      }
    }
    prof.lap(P.mirrors);
    // audio
    if (audio && (fixedDt === null || audioTap)) {
      camera.getWorldDirection(fwdV);
      upV.set(0, 1, 0).applyQuaternion(camera.quaternion);
      const L = audioFrame.listener;
      L.pos[0] = camera.position.x;
      L.pos[1] = camera.position.y;
      L.pos[2] = camera.position.z;
      L.forward[0] = fwdV.x;
      L.forward[1] = fwdV.y;
      L.forward[2] = fwdV.z;
      L.up[0] = upV.x;
      L.up[1] = upV.y;
      L.up[2] = upV.z;
      L.inCab = pose.inside;
      audioFrame.tram = st;
      audioFrame.controls = controls;
      audioFrame.surface = track.surfaceAt(Math.max(0, noseS - 5));
      audioFrame.curvature = smp.curvature;
      const hint = place.update(dt, smp.pos[0], smp.pos[2], smp.tangent[0], smp.tangent[2]);
      audioFrame.openness = hint.openness;
      audioFrame.greenery = hint.greenery;
      if (fixedDt !== null) audioTap?.(audioFrame, dt);
      else if (state !== 'paused') {
        guard.run('audio', () => audio!.update(dt, audioFrame));
        guard.run('sons de la ville', () => soundscape?.update(dt, camera.position));
      }
    }
    prof.lap(P.audio);
    // HUD
    if (state !== 'title') {
      const lv = sim.line.view;
      hudView.tram = st;
      hudView.controls = controls;
      hudView.destination = playerDestination;
      hudView.speedLimitKmh = lv.speedLimit * 3.6;
      if (lv.hasNextStop) {
        nextStation.name = lv.nextStop.name;
        nextStation.distance = lv.nextStop.distance;
        hudView.nextStation = nextStation;
      } else hudView.nextStation = undefined;
      hudView.clock = hhmm(env.state.timeOfDay);
      hudView.mode = hudModeOverride ?? sim.mode;
      hudView.fps = Math.round(fps);
      hudView.schedule = updateSchedule(dt);
      hud.setLayout(hudLayout());
      guard.run('hud', () => hud.update(hudView));
      guard.run('aide contextuelle', () => coach(dt));
    }
    prof.lap(P.hud);
    // render
    if (post) {
      // bloom / glare only for light sources in the dark: 0 in daylight, 1 at night (smooth through twilight)
      const dl = env.state.daylight;
      post.params.night = 1 - clamp((dl - 0.02) / 0.3, 0, 1);
    }
    const r0 = performance.now();
    if (post && postOn && !guard.failed.has('post-traitement')) {
      if (!guard.run('post-traitement', () => post!.render(dt))) renderer.render(scene, camera);
    } else renderer.render(scene, camera);
    prof.lap(P.render);
    prof.gpuEnd();
    prof.end();
    if (lumTrace?.capturing) {
      let poolI = 0;
      for (const l of poolLights) poolI += l.visible ? l.intensity : 0;
      const pp = post?.stats;
      lumTrace.capture({
        expo: +renderer.toneMappingExposure.toFixed(4),
        lux: +sky.stats.lux.toFixed(1),
        bloomT: pp ? +pp.bloomThreshold.toFixed(3) : 0,
        bloomI: pp ? +pp.bloomIntensity.toFixed(3) : 0,
        glareI: pp ? +pp.glareIntensity.toFixed(3) : 0,
        res: +resScale.toFixed(2),
        env: sky.stats.envUpdates,
        lights: lightsOn ? 1 : 0,
        poolI: +poolI.toFixed(1),
        lightning: +env.state.lightning.toFixed(3),
        mirror: mirrorThisFrame,
        cam: rig.current,
        s: +st.s.toFixed(1),
        v: +(st.v * 3.6).toFixed(1),
        sunEl: +env.state.sunElevation.toFixed(4),
      });
    }
    mirrorThisFrame = 0;
    const ms = performance.now() - now;
    void r0;
    frameMsAvg += (ms - frameMsAvg) * 0.05;
    if (realDt > 0) fps += (1 / Math.max(realDt, 1e-3) - fps) * 0.05;
    debug.frame(realDt * 1000, dt);
    frameHook?.(ms);
    adaptResolution(dt, realDt * 1000);
  }

  // ───────────────────────────── robustness ─────────────────────────────
  addEventListener('resize', () => {
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(innerWidth, innerHeight);
    post?.setSize(innerWidth, innerHeight);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (state === 'running' && sim.mode === 'drive') pause();
      const ac = audio?.context as AudioContext | undefined;
      if (ac && 'suspend' in ac) void ac.suspend();
    } else {
      lastFrame = performance.now();
      if (state === 'running') void audio?.resume();
    }
  });
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    renderer.setAnimationLoop(null);
    showFatal(root, 'Contexte graphique perdu', 'Le navigateur a réinitialisé la carte graphique (mise en veille, pilote, trop de mémoire). Rechargez la page pour reprendre.');
  });
  const unlockAudio = () => {
    if (state === 'running') void audio?.resume();
  };
  addEventListener('pointerdown', unlockAudio);
  addEventListener('keydown', unlockAudio);

  // ───────────────────────────── debug overlay & hooks ─────────────────────────────
  const debug = new DebugOverlay(
    ui,
    {
      text: () => {
        const info = renderer.info;
        const st = sim.player.state;
        const lv = sim.line.view;
        const ls = life?.stats;
        const size = renderer.getDrawingBufferSize(new Vector2());
        return [
          `qualité ${tier} · ${tierReason}`,
          `écran ${size.x}×${size.y} (pr ${renderer.getPixelRatio().toFixed(2)}, échelle ${resScale.toFixed(2)}) · post ${post ? 'on' : 'off'}`,
          `draws ${info.render.calls} · tris ${(info.render.triangles / 1e6).toFixed(2)} M · géom ${info.memory.geometries} · tex ${info.memory.textures} · prog ${info.programs?.length ?? 0}`,
          `frame ${frameMsAvg.toFixed(1)} ms CPU · ${fps.toFixed(0)} fps`,
          `état ${state} · mode ${sim.mode} · caméra ${rig.current} · t ${sim.time.toFixed(1)} s`,
          `s ${st.s.toFixed(1)} m · v ${(st.v * 3.6).toFixed(1)} km/h · a ${st.a.toFixed(2)} · lim ${(lv.speedLimit * 3.6).toFixed(0)} · ${st.powerSource} ${(st.battery * 100).toFixed(0)} % · panto ${st.pantograph.toFixed(2)}`,
          `ligne ${lv.phase} · arrêt ${lv.hasNextStop ? `${lv.nextStop.name} ${lv.nextStop.distance.toFixed(0)} m` : '—'} · écart ${lv.scheduleDeviation.toFixed(0)} s · score ${sim.line.score.total}`,
          `env ${hhmm(env.state.timeOfDay)} j${env.state.dayOfYear} ${env.state.weather} · jour ${env.state.daylight.toFixed(2)} · pluie ${env.state.rain.toFixed(2)} · expo ${sky.stats.exposure.toFixed(2)} · ${Math.round(sky.stats.lux)} lx`,
          ls ? `ville: ${life!.vehicles.count} véh · ${life!.pedestrians.count} piétons · tick ${ls.tickMs.toFixed(2)} ms` : 'ville: désactivée',
          audio ? `lieu: ouverture ${(audioFrame.openness ?? 0).toFixed(2)} · verdure ${(audioFrame.greenery ?? 0).toFixed(2)}` : '',
          guard.failed.size ? `désactivés: ${[...guard.failed].join(', ')}` : '',
          `watchdog IA: ${sim.watchdogInterventions} intervention${sim.watchdogInterventions > 1 ? 's' : ''}${sim.watchdogInterventions ? ' (!)' : ''}`,
          sim.systemFailures.length ? `SYSTÈMES RETIRÉS (${sim.systemFailures.length}):\n${sim.systemFailures.map((e) => ' ! ' + (e instanceof Error ? `${e.name}: ${e.message}` : String(e))).join('\n')}` : '',
        ].join('\n');
      },
      parts: () => world.parts.map((p) => ({ name: p.name, status: p.status, buildMs: p.buildMs, updateMs: p.updateMs, triangles: p.triangles, drawCalls: p.drawCalls, shadowDrawCalls: p.shadowDrawCalls, error: p.error })),
    },
    url.debug,
  );
  setInterval(() => {
    if (debug.visible) world.measure();
  }, 2000);

  // ───────────────────────────── warm-up and first frames ─────────────────────────────
  t = performance.now();
  loading.stage('shaders', 0.1, 'Compilation des shaders');
  await nextPaint();
  rig.select(url.camera && CAMERAS.some((c) => c.id === url.camera) ? (url.camera as CameraId) : 'orbit', true);
  rig.setAutoOrbit(0.04);
  sky.invalidate();
  for (let i = 0; i < 3; i++) sky.update(env.state, 0.5);
  stepGame(0.016);
  poseTrams(0.016, input.controls);
  rig.update({ dt: 0.016, noseS: sim.entry.tram.state.s, state: sim.player.state, track, curvature: 0 });
  world.update(frameW);
  // Compile every material up front, for BOTH light setups (see gateLights), with every object made visible (nested
  // hidden ones too: LOD levels, rain/snow, light cones, hidden AI trams…), in ONE batch so that the driver compiles in
  // parallel (KHR_parallel_shader_compile): renderer.compile() only issues the programs, then the loading bar follows
  // the programs that are ready (WebGLProgram.isReady() polls COMPLETION_STATUS without blocking).
  {
    const hidden: Object3D[] = [];
    scene.traverse((o) => {
      if (!o.visible) {
        hidden.push(o);
        o.visible = true;
      }
    });
    const lightsWere = lightsOn;
    // The program variant depends on the render target: rendering into a target (post chain, cab monitors) means no tone
    // mapping and linear output, rendering to the canvas means ACES + sRGB. Compile what will actually be drawn.
    const rtProbe = new WebGLRenderTarget(4, 4, { type: HalfFloatType });
    const targets: (WebGLRenderTarget | null)[] = post ? [rtProbe] : [null, rtProbe];
    for (const on of [true, false]) {
      gateLights(on);
      for (const rt of targets) {
        renderer.setRenderTarget(rt);
        try {
          renderer.compile(scene, camera);
        } catch (e) {
          errors.report('compilation', e);
        }
      }
      renderer.setRenderTarget(null);
      loading.stage('shaders', on ? 0.08 : 0.12, 'Compilation des shaders');
      await nextPaint();
    }
    rtProbe.dispose();
    gateLights(lightsWere);
    for (const o of hidden) o.visible = false;
    const progs = () => (renderer.info.programs ?? []) as unknown as { isReady(): boolean }[];
    const tc = performance.now();
    for (;;) {
      const list = progs();
      let ready = 0;
      for (const p of list) if (p.isReady()) ready++;
      loading.stage('shaders', 0.12 + (0.5 * ready) / Math.max(1, list.length), `Compilation des shaders · ${ready} / ${list.length} programmes`);
      if (ready >= list.length || performance.now() - tc > 60000) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    timings.programs = progs().length;
  }
  gateLights();
  loading.stage('shaders', 0.6, 'Premières images');
  await nextPaint();
  for (let i = 0; i < 3; i++) frame();
  lap('shaders', t);
  timings.total = Math.round(performance.now() - t0);
  loading.stage('shaders', 1, '');
  console.info('[app] ready', timings);

  // ───────────────────────────── public hooks (automation, console) ─────────────────────────────
  const api = {
    sim, env, sky, world, renderer, scene, camera, post, rig, input, audio, life, hud, menu, quality, timings, playerModel,
    errors: errors.entries,
    get state() {
      return state;
    },
    startRun,
    pause,
    resume,
    setMode,
    showSummary,
    camera_(id: CameraId) {
      rig.select(id);
      return rig.current;
    },
    setTime(h: number) {
      env.setTime(h);
      sky.invalidate();
      timeTarget = null;
      return env.state.timeOfDay;
    },
    setWeather(w: WeatherKind, seconds = 0) {
      setWeather(w, seconds);
      return w;
    },
    /** Put the player's nose at s (main-out) at speed v. */
    teleport(s: number, v = 0) {
      const e = sim.entry;
      const c = Math.max(0, Math.min(track.length, s));
      e.tram.reset(c, true);
      if (!e.tram.wireAtPantograph) e.tram.reset(c, false);
      e.driver.reset();
      e.line.reset();
      e.prevS = e.tram.state.s;
      sim.signals.syncTram(e.id);
      if (v > 0) e.tram.setSpeed(v);
      life?.followPlayer();
      input.setCatenary(catenaryAhead());
      if (sim.mode === 'drive') {
        input.controls.pantographUp = e.tram.state.pantograph > 0.5;
        input.controls.reverser = 1;
      }
      return e.tram.state.s;
    },
    setResolution,
    /** Frame profiler: capture `seconds` of real frames, resolve with percentiles + the slowest frames' breakdown. */
    profile(seconds = 10): Promise<ReturnType<FrameProfiler['report']>> {
      prof.start(seconds);
      return new Promise((resolve) => {
        setTimeout(() => {
          prof.stop();
          resolve(prof.report());
        }, seconds * 1000);
      });
    },
    profiler: prof,
    /** Luminance trace of the final image, frame by frame, with the renderer state (see lumtrace.ts). */
    lumTrace(seconds = 30): Promise<{ state: Record<string, number | string>[]; samples: unknown[] }> {
      lumTrace ??= new LumTrace(renderer);
      const lt = lumTrace;
      lt.start();
      return new Promise((resolve) => {
        setTimeout(() => {
          lt.poll();
          lt.stop();
          resolve({ state: lt.state.slice(), samples: lt.samples.slice() });
        }, seconds * 1000);
      });
    },
    /** Shader programs created so far (must not grow during play once loading is over). */
    get programCount() {
      return renderer.info.programs?.length ?? 0;
    },
    setPostEnabled(on: boolean) {
      postOn = on;
      return !!post && postOn;
    },
    /**
     * Live measurement over the real animation loop (vsync-paced): wall-clock frame intervals (mean, p50, p95, max) and
     * the CPU time spent inside frame(). Resolves after `seconds`.
     */
    measure(seconds = 4): Promise<Record<string, number>> {
      return new Promise((resolve) => {
        const iv: number[] = [];
        const cpu: number[] = [];
        let last = performance.now();
        const t0 = last;
        const orig = frameHook;
        frameHook = (cpuMs) => {
          const n = performance.now();
          iv.push(n - last);
          cpu.push(cpuMs);
          last = n;
          if (n - t0 > seconds * 1000) {
            frameHook = orig;
            const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(p * a.length))];
            const mean = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
            resolve({ frames: iv.length, meanMs: +mean(iv).toFixed(2), p50Ms: +q(iv, 0.5).toFixed(2), p95Ms: +q(iv, 0.95).toFixed(2), maxMs: +Math.max(...iv).toFixed(1), cpuMeanMs: +mean(cpu).toFixed(2), cpuP95Ms: +q(cpu, 0.95).toFixed(2) });
          }
        };
      });
    },
    /** Synchronous benchmark: n full frames with a GPU sync each, plus per-part draw calls / triangles in view. */
    bench(n = 30) {
      const gl = renderer.getContext();
      const px = new Uint8Array(4);
      for (let i = 0; i < 3; i++) frame();
      const tb = performance.now();
      for (let i = 0; i < n; i++) {
        frame();
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      }
      const frameMs = (performance.now() - tb) / n;
      // CPU only: everything but the render
      const tc = performance.now();
      const saveRender = renderer.render;
      const savePost = post?.render;
      renderer.render = () => {};
      if (post) (post as { render: (dt: number) => void }).render = () => {};
      for (let i = 0; i < n; i++) frame();
      renderer.render = saveRender;
      if (post && savePost) (post as { render: (dt: number) => void }).render = savePost;
      const cpuMs = (performance.now() - tc) / n;
      // main pass (no shadow) total and per part, frustum culled, as the renderer counts them
      const sm = renderer.shadowMap.autoUpdate;
      renderer.shadowMap.autoUpdate = false;
      renderer.info.reset();
      renderer.render(scene, camera);
      const main = { calls: renderer.info.render.calls, triangles: renderer.info.render.triangles };
      const vis = new Map<Object3D, boolean>();
      for (const c of scene.children) vis.set(c, c.visible);
      const perPart: Record<string, { calls: number; triangles: number }> = {};
      const timed = (k: number) => {
        const t1 = performance.now();
        for (let i = 0; i < k; i++) {
          renderer.render(scene, camera);
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
        }
        return (performance.now() - t1) / k;
      };
      const perPartMs: Record<string, number> = {};
      for (const c of scene.children) c.visible = false;
      const emptyMs = timed(8);
      const measureOnly = (name: string, keep: (o: Object3D) => boolean) => {
        for (const c of scene.children) c.visible = keep(c);
        renderer.info.reset();
        renderer.render(scene, camera);
        perPart[name] = { calls: renderer.info.render.calls, triangles: renderer.info.render.triangles };
        perPartMs[name] = +(timed(8) - emptyMs).toFixed(2);
      };
      for (const p of world.parts) {
        if (!p.part) continue;
        const g = p.part.group;
        const others = world.parts.filter((q) => q.part && q.part.group !== g).map((q) => q.part!.group);
        const saved = others.map((o) => o.visible);
        others.forEach((o) => (o.visible = false));
        measureOnly(p.name, (c) => c === world.group);
        others.forEach((o, i) => (o.visible = saved[i]));
      }
      measureOnly('tram (joueur)', (c) => c === playerModel.root);
      measureOnly('trams IA', (c) => [...aiModels.values()].some((m) => m.root === c) && vis.get(c)!);
      measureOnly('ciel + précipitations', (c) => c.name.startsWith('env-'));
      for (const [c, v] of vis) c.visible = v;
      renderer.shadowMap.autoUpdate = sm;
      // full frame with shadows, as counted by the renderer (scene only, no post passes)
      renderer.info.reset();
      renderer.render(scene, camera);
      const withShadow = { calls: renderer.info.render.calls, triangles: renderer.info.render.triangles };
      const size = renderer.getDrawingBufferSize(new Vector2());
      return {
        tier, size: [size.x, size.y], pixelRatio: renderer.getPixelRatio(), post: !!post, camera: rig.current, s: +sim.player.state.s.toFixed(1),
        frameMs: +frameMs.toFixed(2), cpuMs: +cpuMs.toFixed(2), mainPass: main, withShadowPass: withShadow, perPart, perPartMs, emptyMs: +emptyMs.toFixed(2),
        parts: world.parts.map((p) => ({ name: p.name, status: p.status, buildMs: Math.round(p.buildMs), updateMs: +p.updateMs.toFixed(3) })),
        lifeTickMs: life ? +life.stats.tickMs.toFixed(3) : null,
        memory: (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null,
        gpuMemory: { geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures },
      };
    },
    timingsReady: timings,
    /** Deterministic frame capture for the teaser (see capture.ts). */
    capture: createCapture({
      frame,
      setFixedDt: (v) => (fixedDt = v),
      setHudMode: (m) => (hudModeOverride = m),
      setAudioTap: (fn) => (audioTap = fn),
      startLoop: () => {
        lastFrame = performance.now();
        renderer.setAnimationLoop(frame);
      },
      stopLoop: () => renderer.setAnimationLoop(null),
      renderer,
      rig,
      sim,
      track,
      ground,
    }),
  };
  (globalThis as Record<string, unknown>).app = api;

  return {
    api,
    start() {
      loading.done();
      renderer.setAnimationLoop(frame);
      if (url.play) startRun();
      else {
        menu.show('title');
        input.setEnabled(false);
      }
    },
  };
}

