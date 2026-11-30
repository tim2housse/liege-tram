/**
 * Simulation: composition root of the core. Owns tracks, trams (player + AI), line service, signals, the event bus
 * and the environment (injected), and advances everything at a fixed 120 Hz.
 *
 * Frame loop (app):
 *   sim.update(realDt, controls);          // controls = input.update(dt); ignored while mode = 'ride'
 *   render(sim.player.state, ...) with sim.alpha for interpolation (see `interpolatedS`).
 *
 * Per fixed step the order is: environment (30 Hz) -> drivers/controls -> trams -> collisions -> signals ->
 * line services -> AI turn-back -> extra `systems`. Everything is a pure function of (world, opts, control history),
 * so equal inputs give equal results whatever the frame rate.
 *
 * AI trams live on their own private event buses (`SimTram.bus`) so that their bells, doors and announcements do not
 * leak onto the main bus (audio/HUD); only the player's events use `sim.bus`.
 */
import type { EnvState, IEventBus, ITrackPath, TramControlState, TramSpec } from '../contracts.ts';
import { EventBus } from '../events.ts';
import { TramDriver } from '../autopilot/driver.ts';
import { LineService } from '../line/line-service.ts';
import { collectStops } from '../line/stops.ts';
import type { LineStop } from '../line/stops.ts';
import { SignalSystem } from '../signals/signal-system.ts';
import { createTrackPath } from '../track/path.ts';
import type { TrackPath } from '../track/path.ts';
import { defaultControls } from '../tram/controls.ts';
import { URBOS_LIEGE } from '../tram/spec.ts';
import { Tram } from '../tram/tram.ts';
import type { WorldData } from '../../world/schema.ts';
import { createStubEnv } from './env-stub.ts';
import type { EnvLike } from './env-stub.ts';
import type { SignalAhead } from '../signals/types.ts';

export const STEP = 1 / 120;
/** An AI tram this close behind a standing tram is simply queueing (m, nose to tail). */
const OBSTACLE_TRAM_GAP = 40;
const ENV_STEP = 1 / 30;

export type SimMode = 'drive' | 'ride';

/** Extension point: traffic, pedestrians, ... Registered in `sim.systems`, stepped after the core each fixed step. */
export interface SimSystem {
  step(dt: number, sim: Simulation): void;
  /** Called by `sim.restart()`. */
  reset?(sim: Simulation): void;
}

export interface AiOptions {
  /** Trams running on main-in. Default 2. */
  opposite?: number;
  /** Trams on main-out ahead of the player. Default 0 (the player's track is his own; only oncoming trams run). */
  ahead?: number;
  /** Trams on main-out behind the player (spawned at the start of the track after `headway` if no earlier stop). Default 0. */
  behind?: number;
  /** Seconds between spawns / turn-backs. Default 300. */
  headway?: number;
  /** Seconds an AI tram stays out of sight at a track end before it re-enters. Default 120. */
  turnbackTime?: number;
}

export interface SimulationOptions {
  env?: EnvLike;
  seed?: number;
  mode?: SimMode;
  /** Station index (on main-out) or id where the player starts. Default 0. */
  startStation?: number | string;
  /** Start with the pantograph down and everything off (a real cold start). Default false. */
  coldStart?: boolean;
  passengers?: number;
  ai?: AiOptions | false;
  spec?: TramSpec;
  /** Player track id (default 'main-out'). */
  playerTrack?: string;
  /** Maximum real time consumed by one update (anti spiral of death), s. Default 0.25. */
  maxFrameTime?: number;
  /** Enforce the timetable at stops for the autopilot. Default true. */
  holdForSchedule?: boolean;
}

export interface SimTram {
  readonly id: string;
  readonly role: 'player' | 'ai';
  readonly tram: Tram;
  readonly driver: TramDriver;
  readonly line: LineService;
  readonly bus: IEventBus;
  readonly trackId: string;
  readonly length: number;
  /** AI only: out of sight (turned back at a track end, not yet re-entered). Do not render, ignore for traffic. */
  hidden: boolean;
  /** Nose position at the start of the last fixed step (render interpolation). */
  prevS: number;
  respawnAt: number;
  /** Overlap events involving this tram as the rear one. */
  collisions: number;
  /** AI only: seconds at standstill outside a normal wait (watchdog input). */
  stillFor: number;
  /** AI only: driver phase during the last watchdog step (the wait restarts when it changes). */
  stillPhase: string;
  /** AI only: gap to the tram standing/slow right ahead of this one, m (Infinity when none): a tram is no deadlock to break. */
  tramGap: number;
  /** AI only: how many times the watchdog had to intervene for this tram. */
  unstuck: number;
}

/** Seconds a stopped AI tram may wait before the watchdog steps in, by situation (all far above any normal wait). */
export const WATCHDOG = { dwell: 150, signal: 120, obstacle: 90, other: 45, noPower: 20 } as const;

interface PedCrossing {
  id: string;
  near: number;
  far: number;
}

export class Simulation {
  readonly world: WorldData;
  readonly bus: EventBus;
  readonly env: EnvLike;
  readonly tracks: ReadonlyMap<string, TrackPath>;
  readonly signals: SignalSystem;
  readonly spec: TramSpec;
  readonly trams: SimTram[] = [];
  readonly systems: SimSystem[] = [];
  /** Stop points per track id. */
  readonly stops: ReadonlyMap<string, LineStop[]>;
  readonly seed: number;

  mode: SimMode;
  paused = false;
  timeScale = 1;
  /** Fraction of a fixed step left in the accumulator, [0,1): interpolate render state with it. */
  alpha = 0;
  /** Seconds of simulated time since the last (re)start. */
  time = 0;
  /** Fixed steps executed since the last restart. */
  steps = 0;
  maxFrameTime: number;
  /** Total tram-tram overlaps ever detected (should stay 0 for AI-AI). */
  aiCollisions = 0;
  /** Errors thrown by `systems` (each failing system is removed from `systems` and never stepped again), oldest first. */
  readonly systemFailures: unknown[] = [];
  /** Total interventions of the AI watchdog (an AI tram that stood still for too long); 0 in a healthy run. */
  watchdogInterventions = 0;
  /**
   * Hook for the pedestrian module: are people at this unsignalised crossing? Default: always true for unsignalised
   * pedestrian/cycle crossings (conservative; drivers slow down and ring the bell).
   */
  crossingActivity: (crossingId: string) => boolean = () => true;

  private readonly opts: SimulationOptions;
  private readonly ai: AiOptions;
  private acc = 0;
  private envAcc = 0;
  private readonly signalAhead: SignalAhead = { signalId: '', crossingId: '', stopLine: 0, distance: 0, aspect: 'stop' };
  private readonly pedByTrack = new Map<string, PedCrossing[]>();
  private readonly byId = new Map<string, SimTram>();
  private startIndex = 0;
  private playerTrackId: string;
  private readonly aiOpts: AiOptions | false;
  private defaultPlayerControls: TramControlState = defaultControls();

  constructor(world: WorldData, opts: SimulationOptions = {}) {
    this.world = world;
    this.opts = opts;
    this.seed = opts.seed ?? 1;
    this.mode = opts.mode ?? 'drive';
    this.spec = opts.spec ?? URBOS_LIEGE;
    this.env = opts.env ?? createStubEnv();
    this.bus = new EventBus();
    this.maxFrameTime = opts.maxFrameTime ?? 0.25;
    this.aiOpts = opts.ai ?? {};
    this.ai = this.aiOpts === false ? {} : this.aiOpts;
    this.playerTrackId = opts.playerTrack ?? 'main-out';

    const tracks = new Map<string, TrackPath>();
    for (const t of world.tracks) tracks.set(t.id, createTrackPath(t));
    this.tracks = tracks;
    const stops = new Map<string, LineStop[]>();
    const minNoseS = Math.max(0, ...this.spec.bogieOffsets);
    for (const t of world.tracks) stops.set(t.id, collectStops(world.stations, t.id, minNoseS));
    this.stops = stops;
    this.signals = new SignalSystem(world.crossings, tracks as ReadonlyMap<string, ITrackPath>, { seed: this.seed });
    for (const [id, list] of stops) this.signals.setStops(id, list.map((x) => x.s));

    for (const c of world.crossings) {
      if (c.signalised || c.kind === 'road') continue;
      const tr = tracks.get(c.trackId);
      if (tr === undefined) continue;
      let l = this.pedByTrack.get(c.trackId);
      if (l === undefined) this.pedByTrack.set(c.trackId, (l = []));
      l.push({ id: c.id, near: c.s - c.width / 2, far: c.s + c.width / 2 });
    }
    for (const l of this.pedByTrack.values()) l.sort((a, b) => a.near - b.near);

    if (opts.startStation !== undefined) this.startIndex = this.resolveStation(opts.startStation);
    this.build();
  }

  // ───────────────────────── accessors ─────────────────────────

  get entry(): SimTram {
    return this.trams[0];
  }
  /** The player's tram. */
  get player(): Tram {
    return this.trams[0].tram;
  }
  /** The autopilot driving the player's tram in 'ride' mode. */
  get playerDriver(): TramDriver {
    return this.trams[0].driver;
  }
  /** Line service following the player's tram (HUD: `sim.line.view`). */
  get line(): LineService {
    return this.trams[0].line;
  }
  tramById(id: string): SimTram | undefined {
    return this.byId.get(id);
  }
  get playerTrack(): TrackPath {
    return this.tracks.get(this.playerTrackId)!;
  }

  /** Render helper: nose arc-length interpolated between the last two fixed steps. */
  interpolatedS(t: SimTram): number {
    const s = t.tram.state.s;
    return t.prevS + (s - t.prevS) * this.alpha;
  }

  // ───────────────────────── control ─────────────────────────

  setMode(mode: SimMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    if (mode === 'ride') this.trams[0].driver.reset();
  }

  /**
   * Start over at a station on the selected player track. All AI trams, signals, line service and the clock restart.
   * The environment is not touched.
   */
  restart(station?: number | string, playerTrackId = this.playerTrackId): void {
    if (!this.tracks.has(playerTrackId)) throw new Error(`Simulation: track '${playerTrackId}' not found`);
    const stops = this.stops.get(playerTrackId) ?? [];
    if (stops.length === 0) throw new Error(`Simulation: no stations on track '${playerTrackId}'`);
    const startIndex = station === undefined
      ? Math.min(this.startIndex, stops.length - 1)
      : this.resolveStation(station, playerTrackId);
    this.playerTrackId = playerTrackId;
    this.startIndex = startIndex;
    this.build();
    this.acc = 0;
    this.envAcc = 0;
    this.alpha = 0;
    for (const s of this.systems) s.reset?.(this);
  }

  addSystem(sys: SimSystem): void {
    this.systems.push(sys);
  }

  // ───────────────────────── frame update ─────────────────────────

  update(realDt: number, playerControls: TramControlState = this.defaultPlayerControls): void {
    if (this.paused || !(realDt > 0)) return;
    const dt = Math.min(realDt, this.maxFrameTime) * this.timeScale;
    this.acc += dt;
    const eps = 1e-9;
    while (this.acc >= STEP - eps) {
      this.acc -= STEP;
      this.fixedStep(STEP, playerControls);
    }
    if (this.acc < 0) this.acc = 0;
    this.alpha = this.acc / STEP;
  }

  /** Advance exactly one fixed step regardless of pause (tests, headless runs). */
  fixedStep(h: number, playerControls: TramControlState = this.defaultPlayerControls): void {
    this.time += h;
    this.steps++;
    this.envAcc += h;
    if (this.envAcc >= ENV_STEP - 1e-9) {
      this.env.step(this.envAcc);
      this.envAcc = 0;
    }
    const env = this.env.state;
    const tod = env.timeOfDay;
    const trams = this.trams;

    for (let i = 0; i < trams.length; i++) {
      const t = trams[i];
      t.prevS = t.tram.state.s;
      if (t.hidden) continue;
      let c: TramControlState;
      if (t.role === 'player' && this.mode === 'drive') c = playerControls;
      else {
        this.feedDriver(t);
        c = t.driver.update(h, env);
        if (t.role === 'player') {
          if (playerControls.emergency) c.emergency = true;
          if (playerControls.horn) c.horn = true;
        }
      }
      t.tram.step(h, c, env);
    }

    this.checkCollisions();
    this.watchdog(h);
    this.signals.step(h);
    for (let i = 0; i < trams.length; i++) {
      const t = trams[i];
      if (t.hidden) continue;
      t.line.update(h, tod);
    }
    this.handleTurnback();
    for (let i = 0; i < this.systems.length; i++) {
      try {
        this.systems[i].step(h, this);
      } catch (e) {
        // A failing extension (city life, ...) must not freeze the trams: it is dropped and reported in `systemFailures`.
        this.systemFailures.push(e);
        this.systems.splice(i, 1);
        i--;
      }
    }
  }

  // ───────────────────────── internals ─────────────────────────

  private resolveStation(station: number | string, trackId = this.playerTrackId): number {
    const list = this.stops.get(trackId) ?? [];
    if (typeof station === 'number') return Math.max(0, Math.min(list.length - 1, station));
    const i = list.findIndex((s) => s.id === station);
    if (i < 0) throw new Error(`Simulation: station '${station}' not found on ${trackId}`);
    return i;
  }

  private feedDriver(t: SimTram): void {
    const st = t.tram.state;
    const d = t.driver;
    d.mayDepart = t.line.canDepart;
    // tram in front on the same track
    let gap = Infinity;
    let vo = 0;
    for (let k = 0; k < this.trams.length; k++) {
      const o = this.trams[k];
      if (o === t || o.hidden || o.trackId !== t.trackId) continue;
      const tail = o.tram.state.s - o.length;
      const g = tail - st.s;
      if (g > -1 && g < gap) {
        gap = g;
        vo = o.tram.state.v;
      }
    }
    t.tramGap = gap < 400 && vo < 0.5 ? gap : Infinity;
    if (gap < 400) d.obstacleAhead(gap, vo);
    if (this.signals.nextSignal(t.trackId, st.s, 400, this.signalAhead)) d.signalAhead(this.signalAhead.distance, this.signalAhead.aspect);
    const peds = this.pedByTrack.get(t.trackId);
    if (peds !== undefined) {
      for (let i = 0; i < peds.length; i++) {
        const p = peds[i];
        if (p.far < st.s - 1) continue;
        if (p.near - st.s > 60) break;
        if (this.crossingActivity(p.id)) {
          d.pedestrianCrossingAhead(p.near - st.s, p.far - st.s);
          break;
        }
      }
    }
  }

  /** Detects body overlap between trams on the same track; clamps the rear tram. */
  private checkCollisions(): void {
    const trams = this.trams;
    for (let i = 0; i < trams.length; i++) {
      const a = trams[i];
      if (a.hidden) continue;
      for (let j = i + 1; j < trams.length; j++) {
        const b = trams[j];
        if (b.hidden || a.trackId !== b.trackId) continue;
        const front = a.tram.state.s >= b.tram.state.s ? a : b;
        const rear = front === a ? b : a;
        const overlap = rear.tram.state.s - (front.tram.state.s - front.length);
        if (overlap > 0) {
          const closing = Math.abs(rear.tram.state.v - front.tram.state.v);
          if (rear.collisions === 0 || closing > 0.5) {
            if (rear.role === 'player' || front.role === 'player') this.bus.emit({ type: 'collision', with: 'tram', speed: closing });
            else this.aiCollisions++;
          }
          rear.collisions++;
          rear.tram.state.s = front.tram.state.s - front.length - 0.01;
          rear.tram.state.v = Math.min(rear.tram.state.v, front.tram.state.v);
          if (rear.role === 'player') this.trams[0].line.penalise('rules', -30, 'Collision avec un tram');
        }
      }
    }
  }

  /**
   * AI trams must never wait for ever. A stopped AI tram that is not held by a tram right ahead of it (a human player
   * included: that is traffic, not a fault) is given a generous time per situation; after that the cause is lifted
   * (`driver.unstick()`, passenger exchange / schedule waived, flat battery topped up) and the wait starts over.
   */
  private watchdog(h: number): void {
    const trams = this.trams;
    for (let i = 1; i < trams.length; i++) {
      const t = trams[i];
      if (t.hidden) {
        t.stillFor = 0;
        continue;
      }
      const st = t.tram.state;
      const d = t.driver;
      if (Math.abs(st.v) >= 0.1 || d.phase === 'terminated') {
        t.stillFor = 0;
        continue;
      }
      if (t.tramGap < OBSTACLE_TRAM_GAP && d.phase === 'running') {
        t.stillFor = 0;
        continue;
      }
      if (d.phase !== t.stillPhase) {
        t.stillPhase = d.phase;
        t.stillFor = 0;
      }
      t.stillFor += h;
      let limit: number;
      if (d.phase === 'dwell') limit = WATCHDOG.dwell;
      else if (d.reason === 'signal') limit = WATCHDOG.signal;
      else if (d.reason === 'obstacle') limit = WATCHDOG.obstacle;
      else limit = WATCHDOG.other;
      if (st.powerSource === 'none' && t.stillFor > WATCHDOG.noPower) {
        t.tram.setBattery(0.3);
        t.stillFor = 0;
        t.unstuck++;
        this.watchdogInterventions++;
        continue;
      }
      if (t.stillFor < limit) continue;
      t.stillFor = 0;
      t.unstuck++;
      this.watchdogInterventions++;
      if (d.phase === 'dwell') t.line.forceDeparture();
      d.unstick();
    }
  }

  private spawnS(trackId: string): number {
    const tr = this.tracks.get(trackId)!;
    const list = this.stops.get(trackId) ?? [];
    const minS = Math.max(0, ...this.spec.bogieOffsets);
    const first = list[0];
    return Math.min(tr.length, Math.max(minS, first !== undefined && first.s >= minS ? first.s : minS));
  }

  private spawnFree(t: SimTram, s0: number): boolean {
    for (const o of this.trams) {
      if (o === t || o.hidden || o.trackId !== t.trackId) continue;
      const os = o.tram.state.s;
      if (os > s0 - t.length - 15 && os - o.length < s0 + 40) return false;
    }
    return true;
  }

  private handleTurnback(): void {
    const turn = this.ai.turnbackTime ?? 120;
    for (let i = 1; i < this.trams.length; i++) {
      const t = this.trams[i];
      if (!t.hidden) {
        if (t.driver.atEnd) {
          t.hidden = true;
          t.respawnAt = this.time + turn;
        }
      } else if (this.time >= t.respawnAt) {
        const s0 = this.spawnS(t.trackId);
        if (this.spawnFree(t, s0)) this.place(t, s0, false);
      }
    }
  }

  /** Put a tram on a stop point (or any s), powered, and restart its driver and line service. */
  private place(t: SimTram, s: number, powered: boolean): void {
    // Pantograph up only where there is wire above it (stations on catenary-free sections start on battery).
    t.tram.reset(s, powered);
    if (powered && !t.tram.wireAtPantograph) t.tram.reset(s, false);
    t.driver.reset();
    t.line.reset();
    t.prevS = t.tram.state.s;
    t.hidden = false;
    t.collisions = 0;
    this.signals.syncTram(t.id);
  }

  private makeTram(id: string, role: 'player' | 'ai', trackId: string, bus: IEventBus, seed: number, passengers: number): SimTram {
    const track = this.tracks.get(trackId)!;
    const tram = new Tram(this.spec, track, bus, { seed, passengers });
    const stops = this.stops.get(trackId) ?? [];
    const driver = new TramDriver(tram, { stops, runOutAfterTerminal: role === 'ai' });
    const line = new LineService({
      stations: this.world.stations,
      track,
      tram,
      bus,
      seed,
      holdForSchedule: this.opts.holdForSchedule ?? true,
      announce: role === 'player',
    });
    const length = this.spec.moduleLengths.reduce((a, b) => a + b, 0);
    const entry: SimTram = { id, role, tram, driver, line, bus, trackId, length, hidden: false, prevS: 0, respawnAt: 0, collisions: 0, stillFor: 0, stillPhase: '', tramGap: Infinity, unstuck: 0 };
    return entry;
  }

  private build(): void {
    for (const t of this.trams) t.line.dispose();
    this.trams.length = 0;
    this.byId.clear();
    this.signals.removeAll();
    this.signals.reset();
    this.time = 0;
    this.steps = 0;
    const o = this.opts;
    const playerTrackId = this.playerTrackId;
    const pStops = this.stops.get(playerTrackId) ?? [];
    if (pStops.length === 0) throw new Error(`Simulation: no stations on track '${playerTrackId}'`);
    const startIdx = Math.min(this.startIndex, pStops.length - 1);

    const player = this.makeTram('player', 'player', playerTrackId, this.bus, this.seed, o.passengers ?? Math.round(this.spec.maxPassengers * 0.15));
    this.add(player);
    this.place(player, pStops[startIdx].s, !o.coldStart);

    if (this.aiOpts === false) return;
    const ai = this.ai;
    const headway = ai.headway ?? 300;
    let n = 0;
    const addAi = (trackId: string, stationIdx: number | 'spawn', delay: number) => {
      const stops = this.stops.get(trackId) ?? [];
      const id = `ai-${trackId}-${n}`;
      const t = this.makeTram(id, 'ai', trackId, new EventBus(), this.seed * 131 + 17 * (n + 1), 40 + ((n * 37) % 60));
      n++;
      this.add(t);
      if (stationIdx === 'spawn' || stops[stationIdx] === undefined) {
        t.hidden = true;
        t.respawnAt = delay;
        t.tram.reset(this.spawnS(trackId), false);
      } else {
        this.place(t, stops[stationIdx].s, true);
      }
    };
    // Keep oncoming AI on the track opposite to the player's current direction.
    const oppositeTrackId = playerTrackId === 'main-out' ? 'main-in' : playerTrackId === 'main-in' ? 'main-out' : undefined;
    if (oppositeTrackId && this.tracks.has(oppositeTrackId)) {
      const inStops = this.stops.get(oppositeTrackId) ?? [];
      const nOpp = ai.opposite ?? 2;
      for (let k = 0; k < nOpp && inStops.length > 0; k++) {
        addAi(oppositeTrackId, Math.floor(((k + 1) * inStops.length) / (nOpp + 1)), 0);
      }
    }
    // ahead of the player on the same track
    for (let k = 0; k < (ai.ahead ?? 0); k++) {
      const idx = startIdx + 2 * (k + 1);
      if (idx < pStops.length) addAi(playerTrackId, idx, 0);
    }
    // behind
    for (let k = 0; k < (ai.behind ?? 0); k++) {
      const idx = startIdx - (k + 1);
      if (idx >= 0) addAi(playerTrackId, idx, 0);
      else addAi(playerTrackId, 'spawn', headway * (k + 1));
    }
  }

  private add(t: SimTram): void {
    this.trams.push(t);
    this.byId.set(t.id, t);
    this.signals.addTram(t.id, t.tram, { bus: t.bus });
  }
}
