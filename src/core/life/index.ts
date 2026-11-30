/**
 * City life: road traffic and pedestrians around the player's tram, plus everything that makes them interact with trams.
 *
 *   const life = createCityLife(world, sim, { radius: 320, maxVehicles: 200, maxPedestrians: 240 });
 *   // registered with sim.addSystem(life) already; read life.vehicles / life.pedestrians / life.parked every frame.
 *
 * Rendering contract (structure-of-arrays, packed 0..count-1, ids stable for the life of an agent, y is not provided):
 *   VehicleBuffers:    id, x, z, yaw, speed, kind (VehicleKind), colour (random u32 seed), flags (VehicleFlag bits),
 *                      length, width, and px/pz/pyaw = pose one agent tick ago for interpolation.
 *   PedestrianBuffers: id, x, z, yaw, speed, kind (PedKind), seed (appearance), phase (walk cycle: 1.0 = one full gait cycle = TWO steps, advancing by distance / stride length;
 *                      stride = 1.4 m for an adult at 1.3 m/s, shorter for children/elderly, ~2 m at 3 m/s, ~2.7 m running; fract() is delivered),
 *                      state (PedState), flags (PedFlag bits: umbrella ...), group (leader id), px/pz/pyaw.
 *   ParkedBuffers:     static list; `active[i]` follows the time of day.
 * Agents are updated at `tickHz` (20 Hz): interpolate with `life.blend(sim.alpha)` -> t in [0,1] between (px,pz,pyaw) and (x,z,yaw).
 */
import type { Simulation, SimSystem } from '../sim/index.ts';
import { STEP } from '../sim/index.ts';
import type { WorldData } from '../../world/schema.ts';
import { Traffic } from '../traffic/traffic.ts';
import type { TramRef, TrafficStats } from '../traffic/traffic.ts';
import { RoadNetwork } from '../traffic/network.ts';
import { buildParked, parkedOccupancy } from '../traffic/parking.ts';
import type { ParkedBuffers } from '../traffic/parking.ts';
import { Light } from '../traffic/types.ts';
import type { TramZone } from '../traffic/types.ts';
import { Incident, VehicleFlag, VehicleKind, KIND_SPECS, wantsHeadlights } from '../traffic/vehicle.ts';
import type { IncidentKind } from '../traffic/vehicle.ts';
import { WalkGraph } from '../peds/network.ts';
import { Pedestrians } from '../peds/peds.ts';
import type { PedStats } from '../peds/peds.ts';
import { PedFlag, PedKind, PedState } from '../peds/ped.ts';
import { weekdayOf, isWeekend } from './density.ts';
import { IncidentDirector } from './incidents.ts';
import type { IncidentInfo } from './incidents.ts';
import { TramInteraction } from './interaction.ts';
import type { InteractionStats } from './interaction.ts';
import { TrackIndex } from './trackIndex.ts';
import type { LifeEnv, LifeOptions, TramView } from './types.ts';

export { VehicleKind, VehicleFlag, Incident, PedKind, PedState, PedFlag, KIND_SPECS };
export type { LifeOptions, ParkedBuffers, IncidentKind };

export interface VehicleBuffers {
  /** number of valid entries */
  count: number;
  id: Int32Array;
  x: Float32Array;
  z: Float32Array;
  yaw: Float32Array;
  speed: Float32Array;
  kind: Uint8Array;
  colour: Uint32Array;
  flags: Uint8Array;
  length: Float32Array;
  width: Float32Array;
  px: Float32Array;
  pz: Float32Array;
  pyaw: Float32Array;
}

export interface PedestrianBuffers {
  count: number;
  id: Int32Array;
  x: Float32Array;
  z: Float32Array;
  yaw: Float32Array;
  speed: Float32Array;
  kind: Uint8Array;
  seed: Uint32Array;
  phase: Float32Array;
  state: Uint8Array;
  flags: Uint8Array;
  group: Int32Array;
  px: Float32Array;
  pz: Float32Array;
  pyaw: Float32Array;
}

export interface LifeStats {
  vehicles: TrafficStats;
  pedestrians: PedStats;
  interaction: InteractionStats;
  parked: number;
  /** mean CPU time of one agent tick, ms, and of the whole system per simulated second */
  tickMs: number;
  msPerSimSecond: number;
  ticks: number;
  incidentsStaged: number;
}

export interface CityLife extends SimSystem {
  readonly vehicles: VehicleBuffers;
  readonly pedestrians: PedestrianBuffers;
  readonly parked: ParkedBuffers;
  readonly stats: LifeStats;
  readonly options: Required<Pick<LifeOptions, 'radius' | 'maxVehicles' | 'maxPedestrians' | 'tickHz'>> & { density: number };
  /** Interpolation factor in [0,1] for render at `simAlpha` (= `sim.alpha`) between the previous and current agent pose. */
  blend(simAlpha: number): number;
  /** Centre of the simulated disc (the player's tram unless overridden). */
  readonly focus: { x: number; z: number };
  /** Override the disc centre (dev tools), null to follow the player's tram again. The disc is re-populated. */
  setFocus(x: number, z: number): void;
  followPlayer(): void;
  /** Stage an incident now ahead of the player's tram. Returns false when no suitable place exists. */
  forceIncident(kind: IncidentKind): boolean;
  readonly incidents: readonly IncidentInfo[];
  /** Fill the disc with the current target population (done automatically at creation and on restart). */
  warmup(): void;
  /** Running totals for passenger exchange at platforms (for tests and the HUD). */
  readonly platformVisits: readonly { station: string; trackId: string; tramId: string; alight: number; board: number; boarded: number; alightSpawned: number; time: number; partial: boolean }[];
  /** Static geometry for debug views and tests. */
  readonly debug: { net: RoadNetwork; walk: WalkGraph; traffic: Traffic; peds: Pedestrians; tracks: TrackIndex; interaction: TramInteraction };
  /** Track-bed riders (staged cyclists) are included in `vehicles`; this is the number currently active. */
  dispose(): void;
}

/** Default agent budgets (`LifeOptions`): callers that scale them by a quality tier should multiply these, not hard-code numbers. */
export const DEFAULT_MAX_VEHICLES = 200;
export const DEFAULT_MAX_PEDESTRIANS = 240;

const lightOf = (s: string): Light | -1 => (s === 'green' ? Light.Green : s === 'amber' ? Light.Amber : s === 'red' ? Light.Red : -1);

export function createCityLife(world: WorldData, sim: Simulation, opts: LifeOptions = {}): CityLife {
  const radius = opts.radius ?? 320;
  const maxVehicles = opts.maxVehicles ?? DEFAULT_MAX_VEHICLES;
  const maxPeds = opts.maxPedestrians ?? DEFAULT_MAX_PEDESTRIANS;
  const tickHz = Math.max(5, Math.min(60, opts.tickHz ?? 20));
  const tickDt = 1 / tickHz;
  const seed = opts.seed ?? sim.seed ?? 1;
  const density = opts.density ?? 1;
  const enableTraffic = opts.traffic !== false;
  const enablePeds = opts.pedestrians !== false;
  const incidentRate = opts.incidentRate ?? 0.1;

  const tracks = new TrackIndex(sim.tracks.values());
  const trackIdxById = new Map<string, number>();
  tracks.tracks.forEach((t, i) => trackIdxById.set(t.id, i));

  const net = new RoadNetwork(world, tracks, seed);
  const walk = new WalkGraph(world, net, tracks);
  const traffic = new Traffic(net, { radius, maxVehicles, density: density * (opts.vehicleDensity ?? 1), seed, incidentRate });
  const peds = new Pedestrians(walk, sim, { radius, maxPeds, density: density * (opts.pedestrianDensity ?? 1), seed });
  const interaction = new TramInteraction(sim, tracks, traffic, peds);
  const director = new IncidentDirector(sim, tracks, traffic, interaction, incidentRate, seed);
  const parked = buildParked(net, world.areas, opts.parkedDensity ?? 1, seed);

  const vCap = maxVehicles + 40;
  const pCap = maxPeds + 40;
  const vehicles: VehicleBuffers = {
    count: 0,
    id: new Int32Array(vCap), x: new Float32Array(vCap), z: new Float32Array(vCap), yaw: new Float32Array(vCap), speed: new Float32Array(vCap),
    kind: new Uint8Array(vCap), colour: new Uint32Array(vCap), flags: new Uint8Array(vCap), length: new Float32Array(vCap), width: new Float32Array(vCap),
    px: new Float32Array(vCap), pz: new Float32Array(vCap), pyaw: new Float32Array(vCap),
  };
  const pedestrians: PedestrianBuffers = {
    count: 0,
    id: new Int32Array(pCap), x: new Float32Array(pCap), z: new Float32Array(pCap), yaw: new Float32Array(pCap), speed: new Float32Array(pCap),
    kind: new Uint8Array(pCap), seed: new Uint32Array(pCap), phase: new Float32Array(pCap), state: new Uint8Array(pCap), flags: new Uint8Array(pCap),
    group: new Int32Array(pCap), px: new Float32Array(pCap), pz: new Float32Array(pCap), pyaw: new Float32Array(pCap),
  };

  const stats: LifeStats = {
    vehicles: traffic.stats, pedestrians: peds.stats, interaction: interaction.stats, parked: parked.count, tickMs: 0, msPerSimSecond: 0, ticks: 0, incidentsStaged: 0,
  };
  const focus = { x: 0, z: 0 };
  let focusOverride = false;
  let acc = 0;
  let tickIndex = 0;
  let bellPlayer = false;
  let hornPlayer = false;
  let parkedTimer = 0;
  let cpuAcc = 0;
  let cpuTime = 0;
  const views: TramView[] = [];
  const refs: TramRef[] = [];
  const env: LifeEnv = { time: 0, focusX: 0, focusZ: 0, timeOfDay: 12, weekday: 2, rain: 0, wetness: 0, daylight: 1, fog: 0, snow: 0, streetLights: false };
  const platformVisits: { station: string; trackId: string; tramId: string; alight: number; board: number; boarded: number; alightSpawned: number; time: number; partial: boolean }[] = [];

  const offBell = sim.bus.on('bell', (e) => {
    bellPlayer = e.on;
  });
  const offHorn = sim.bus.on('horn', (e) => {
    hornPlayer = e.on;
  });

  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : 0);

  function refreshEnv(): void {
    const es = sim.env.state;
    env.time = sim.time;
    env.timeOfDay = es.timeOfDay;
    env.weekday = opts.weekday ?? weekdayOf(es.dayOfYear);
    env.rain = es.rain;
    env.wetness = es.wetness;
    env.daylight = es.daylight;
    env.fog = es.fog;
    env.snow = es.snow;
    env.streetLights = es.streetLights;
    env.focusX = focus.x;
    env.focusZ = focus.z;
  }

  /** The disc follows the middle of the player's tram (unless overridden); must run before anything reads `focus`. */
  function refreshFocus(): void {
    if (focusOverride || sim.trams.length === 0) return;
    const t = sim.trams[0];
    const idx = trackIdxById.get(t.trackId);
    if (idx === undefined) return;
    const p = tracks.tracks[idx].path.sample(Math.max(0, t.tram.state.s - t.length * 0.5)).pos;
    focus.x = p[0];
    focus.z = p[2];
  }

  function refreshViews(): void {
    views.length = 0;
    refs.length = 0;
    for (let i = 0; i < sim.trams.length; i++) {
      const t = sim.trams[i];
      if (t.hidden) continue;
      const idx = trackIdxById.get(t.trackId);
      if (idx === undefined) continue;
      const st = t.tram.state;
      const player = t.role === 'player';
      // trams far outside the simulated disc have no agents around them: skip them (the player's tram is always kept)
      if (t.role !== 'player') {
        const q = tracks.tracks[idx].path.sample(Math.max(0, st.s - t.length * 0.5)).pos;
        const dx = q[0] - focus.x;
        const dz = q[2] - focus.z;
        if (dx * dx + dz * dz > (radius + 120) * (radius + 120)) continue;
      }
      const tv: TramView = {
        index: i, id: t.id, player, trackIdx: idx, trackId: t.trackId, s: st.s, v: st.v, length: t.length,
        bell: player ? bellPlayer || t.driver.controls.bell : t.driver.controls.bell,
        horn: player ? hornPlayer || t.driver.controls.horn : t.driver.controls.horn,
      };
      views.push(tv);
      refs.push({ trackId: t.trackId, trackIdx: idx, s: st.s, v: st.v, length: t.length });
    }
  }

  // tram zones: light, occupancy and arrival time, cached per tick
  traffic.zoneState = (zone: TramZone, trams: readonly TramRef[], _time: number) => {
    if (zone.tick === tickIndex) return;
    zone.tick = tickIndex;
    let light: Light | -1 = -1;
    let occupied = false;
    let eta = Infinity;
    const sig = sim.signals;
    for (const id of zone.crossingIds) {
      if (!sig.hasCrossing(id)) continue;
      const rs = sig.roadState(id);
      if (rs.controlled) light = lightOf(rs.vehicle);
      if (rs.tramOccupied) occupied = true;
    }
    for (const tm of zone.tracks) {
      for (const tr of trams) {
        if (tr.trackIdx !== tm.track) continue;
        const nose = tr.s;
        const tail = nose - tr.length;
        if (nose > tm.s - 4.2 && tail < tm.s + 4.2) occupied = true;
        else if (nose < tm.s) {
          const d = tm.s - 4.2 - nose;
          if (d < 260) eta = Math.min(eta, d / Math.max(tr.v, 2.5));
        }
      }
    }
    zone.light = light;
    zone.occupied = occupied;
    zone.eta = eta;
  };

  sim.crossingActivity = (id: string) => peds.crossingActive(id);

  function fillBuffers(): void {
    const act = traffic.active;
    let n = 0;
    for (let i = 0; i < act.length && n < vCap; i++) {
      const v = act[i];
      vehicles.id[n] = v.id;
      vehicles.x[n] = v.x;
      vehicles.z[n] = v.z;
      vehicles.yaw[n] = v.yaw;
      vehicles.speed[n] = v.v;
      vehicles.kind[n] = v.kind;
      vehicles.colour[n] = v.colour;
      vehicles.flags[n] = v.flags;
      vehicles.length[n] = v.len;
      vehicles.width[n] = v.wid;
      vehicles.px[n] = v.px;
      vehicles.pz[n] = v.pz;
      vehicles.pyaw[n] = v.pyaw;
      n++;
    }
    for (const r of interaction.riders) {
      if (n >= vCap) break;
      vehicles.id[n] = 1_000_000 + r.id;
      vehicles.x[n] = r.x;
      vehicles.z[n] = r.z;
      vehicles.yaw[n] = r.yaw;
      vehicles.speed[n] = r.v;
      vehicles.kind[n] = VehicleKind.Bicycle;
      vehicles.colour[n] = (r.id * 2654435761) >>> 0;
      vehicles.flags[n] = wantsHeadlights(VehicleKind.Bicycle, vehicles.colour[n], env.daylight, env.streetLights, env.rain, env.snow, env.fog) ? VehicleFlag.Headlights : 0;
      vehicles.length[n] = 1.8;
      vehicles.width[n] = 0.6;
      vehicles.px[n] = r.px;
      vehicles.pz[n] = r.pz;
      vehicles.pyaw[n] = r.pyaw;
      n++;
    }
    vehicles.count = n;
    const pa = peds.active;
    let m = 0;
    for (let i = 0; i < pa.length && m < pCap; i++) {
      const p = pa[i];
      if (!p.active) continue;
      pedestrians.id[m] = p.id;
      pedestrians.x[m] = p.x;
      pedestrians.z[m] = p.z;
      pedestrians.yaw[m] = p.yaw;
      pedestrians.speed[m] = p.speed;
      pedestrians.kind[m] = p.kind;
      pedestrians.seed[m] = p.seed;
      pedestrians.phase[m] = p.phase - Math.floor(p.phase);
      pedestrians.state[m] = p.state;
      pedestrians.flags[m] = p.flags;
      pedestrians.group[m] = p.leader !== null ? p.leaderId : p.id;
      pedestrians.px[m] = p.px;
      pedestrians.pz[m] = p.pz;
      pedestrians.pyaw[m] = p.pyaw;
      m++;
    }
    pedestrians.count = m;
  }

  function updateParked(): void {
    const occ = parkedOccupancy(env.timeOfDay, isWeekend(env.weekday));
    for (let i = 0; i < parked.count; i++) parked.active[i] = parked.u[i] < occ ? 1 : 0;
  }

  function tick(): void {
    const t0 = now();
    tickIndex++;
    refreshFocus();
    refreshEnv();
    refreshViews();
    if (enableTraffic) traffic.tick(tickDt, env, refs);
    interaction.updateRiders(tickDt, env.time);
    if (enablePeds) peds.tick(tickDt, env, views, traffic.active);
    interaction.scan(tickDt, views, env.time);
    director.step(tickDt, env.time, views);
    parkedTimer -= tickDt;
    if (parkedTimer <= 0) {
      parkedTimer = 30;
      updateParked();
    }
    fillBuffers();
    for (const pl of peds.platforms) {
      while (pl.visits.length > 0) {
        const v = pl.visits.shift()!;
        platformVisits.push({ station: pl.info.name, trackId: pl.info.trackId, ...v });
        if (platformVisits.length > 400) platformVisits.shift();
      }
    }
    stats.ticks++;
    stats.incidentsStaged = traffic.stats.incidents;
    const dt = now() - t0;
    cpuAcc += dt;
    stats.tickMs = stats.tickMs * 0.95 + dt * 0.05;
  }

  function warmup(): void {
    tickIndex++;
    refreshFocus();
    refreshEnv();
    refreshViews();
    if (enableTraffic) traffic.warmup(env, refs);
    if (enablePeds) peds.warmup(env, views, traffic.active);
    updateParked();
    parkedTimer = 30;
    fillBuffers();
  }

  const life: CityLife = {
    vehicles,
    pedestrians,
    parked,
    stats,
    options: { radius, maxVehicles, maxPedestrians: maxPeds, tickHz, density },
    focus,
    incidents: director.log,
    platformVisits,
    debug: { net, walk, traffic, peds, tracks, interaction },
    blend(simAlpha: number): number {
      const b = (acc + simAlpha * STEP) / tickDt;
      return b < 0 ? 0 : b > 1 ? 1 : b;
    },
    setFocus(x: number, z: number): void {
      focusOverride = true;
      focus.x = x;
      focus.z = z;
      traffic.reset();
      peds.reset();
      interaction.reset();
      warmup();
    },
    followPlayer(): void {
      focusOverride = false;
      traffic.reset();
      peds.reset();
      warmup();
    },
    forceIncident(kind: IncidentKind): boolean {
      return director.force(kind, sim.time, views.find((v) => v.player));
    },
    warmup,
    step(dt: number): void {
      const t0 = now();
      acc += dt;
      if (enablePeds || enableTraffic) interaction.feed();
      let ticks = 0;
      while (acc >= tickDt - 1e-9 && ticks < 4) {
        acc -= tickDt;
        tick();
        ticks++;
      }
      if (acc > tickDt) acc = 0;
      cpuTime += dt;
      if (cpuTime >= 5) {
        stats.msPerSimSecond = (cpuAcc / cpuTime) * 1;
        cpuAcc = 0;
        cpuTime = 0;
      }
    },
    reset(): void {
      traffic.reset();
      peds.reset();
      interaction.reset();
      director.reset();
      platformVisits.length = 0;
      acc = 0;
      bellPlayer = false;
      hornPlayer = false;
      focusOverride = false;
      stats.ticks = 0;
      warmup();
    },
    dispose(): void {
      offBell();
      offHorn();
      const i = sim.systems.indexOf(life);
      if (i >= 0) sim.systems.splice(i, 1);
      sim.crossingActivity = () => true;
    },
  };
  sim.addSystem(life);
  warmup();
  return life;
}

export { TrackIndex, RoadNetwork, WalkGraph, Traffic, Pedestrians, TramInteraction, IncidentDirector };
export type { TramView, LifeEnv };
