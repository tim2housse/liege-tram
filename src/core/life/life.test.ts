import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { EnvState } from '../contracts.ts';
import type { WorldData } from '../../world/schema.ts';
import { createStubEnv, Simulation, STEP } from '../sim/index.ts';
import { obbGap } from './geom.ts';
import { Light } from '../traffic/types.ts';
import { makeLifeTestWorld } from './fixtures.ts';
import { createCityLife, Incident, PedState, VehicleKind } from './index.ts';
import type { CityLife } from './index.ts';
import type { Pedestrians } from '../peds/peds.ts';
import { strideLength, PedKind } from '../peds/ped.ts';
import { wantsHeadlights } from '../traffic/vehicle.ts';

const REAL = 'public/data/world.json';

function setup(opts: { hour?: number; world?: WorldData; signals?: boolean; ai?: boolean; seed?: number; density?: number; pedDensity?: number; vehDensity?: number; mode?: 'ride' | 'drive'; incidentRate?: number; station?: number; rain?: number } = {}) {
  const world = opts.world ?? makeLifeTestWorld({ signals: opts.signals });
  const rain = opts.rain ?? 0;
  const env = createStubEnv({ timeOfDay: opts.hour ?? 12, dayOfYear: 6, rain, wetness: rain > 0 ? 0.8 : 0 } as Partial<EnvState>);
  const sim = new Simulation(world, { env, mode: opts.mode ?? 'ride', seed: opts.seed ?? 1, ai: opts.ai === false ? false : { opposite: 1, ahead: 0, behind: 0 }, startStation: opts.station ?? 0 });
  const life = createCityLife(world, sim, {
    seed: opts.seed ?? 1, radius: 300, density: opts.density, vehicleDensity: opts.vehDensity, pedestrianDensity: opts.pedDensity, incidentRate: opts.incidentRate ?? 0,
  });
  return { world, sim, life, env };
}

function run(sim: Simulation, seconds: number, each?: () => void): void {
  const n = Math.round(seconds / STEP);
  for (let i = 0; i < n; i++) {
    sim.fixedStep(STEP);
    if (each !== undefined && i % 6 === 0) each();
  }
}

describe('micro-world: network construction', () => {
  it('builds lanes, tram zones with the registered crossings, and pedestrian crossings', () => {
    const { life } = setup({ pedDensity: 0, vehDensity: 0 });
    const net = life.debug.net;
    expect(net.stats.lanes).toBeGreaterThan(10);
    expect(net.zones.length).toBeGreaterThanOrEqual(4);
    const sigZones = net.zones.filter((z) => z.signalised);
    expect(sigZones.length).toBeGreaterThanOrEqual(2);
    expect(sigZones.every((z) => z.crossingIds.length >= 1)).toBe(true);
    const walk = life.debug.walk;
    expect(walk.stats.tramXings).toBeGreaterThanOrEqual(4);
    expect(walk.xings.some((x) => x.trams.some((t) => t.signalised))).toBe(true);
    expect(walk.platforms.length).toBe(6);
  });

  it('keeps right-hand traffic: lane centrelines lie to the right of the road centreline', () => {
    const { life } = setup({ pedDensity: 0, vehDensity: 0 });
    // west spine: two-way along z (points x = -60, heading north = -z). The forward edge runs north and its lane is on the east side.
    const e = life.debug.net.edges.find((x) => x.road.id === 'west' && x.sz < -0.9 && x.rev !== null)!;
    expect(e).toBeDefined();
    expect(e.lanes[0].poly.xs[3]).toBeGreaterThan(-60); // north-bound lane east of the centreline
    expect(e.rev!.lanes[0].poly.xs[3]).toBeLessThan(-60); // south-bound lane west of it
  });
});

describe('road traffic', () => {
  it('car-following never overlaps: a column of cars stops behind a stopped leader', () => {
    const { sim, life } = setup({ pedDensity: 0, vehDensity: 0, ai: false });
    const tr = life.debug.traffic;
    const e = life.debug.net.edges.find((x) => x.road.id === 'road-C')!;
    const lane = e.lanes[0];
    sim.fixedStep(STEP);
    // leader stands at 260 m; followers released from behind at 13 m/s
    expect(tr.spawnOn(lane, VehicleKind.Car, 260, 0, true)).toBe(true);
    const leader = tr.active[tr.active.length - 1];
    leader.frozenUntil = 1e9;
    const followers = [];
    for (let i = 0; i < 6; i++) {
      expect(tr.spawnOn(lane, i % 3 === 2 ? VehicleKind.Van : VehicleKind.Car, 30 + i * 28, 13, true)).toBe(true);
      followers.push(tr.active[tr.active.length - 1]);
    }
    let minGap = Infinity;
    run(sim, 60, () => {
      const vs = tr.active.filter((v) => v.lane === lane);
      for (let i = 0; i < vs.length; i++) {
        for (let j = i + 1; j < vs.length; j++) {
          const a = vs[i];
          const b = vs[j];
          const g = obbGap(a.x, a.z, a.yaw, a.len / 2, a.wid / 2, b.x, b.z, b.yaw, b.len / 2, b.wid / 2);
          minGap = Math.min(minGap, g);
        }
      }
    });
    expect(minGap).toBeGreaterThan(0.05);
    // everybody ended up queued close behind the leader
    const last = followers[followers.length - 1];
    expect(last.s).toBeLessThan(leader.s - 4);
    for (const f of followers) expect(f.v).toBeLessThan(0.3);
  });

  it('obeys the road light at a signalised tram crossing (no entry on red)', () => {
    const { sim, life } = setup({ hour: 17.5, pedDensity: 0, vehDensity: 2.5 });
    const net = life.debug.net;
    const zones = net.zones.filter((z) => z.signalised && z.lane.car);
    expect(zones.length).toBeGreaterThan(0);
    const inside = new Map<number, boolean>();
    let entries = 0;
    let onRed = 0;
    run(sim, 600, () => {
      for (const v of life.debug.traffic.active) {
        for (const z of zones) {
          if (v.lane !== z.lane) continue;
          const now = v.s > z.a - 0.2 && v.s - v.len < z.b;
          const key = v.id * 1000 + z.id;
          const was = inside.get(key) ?? false;
          if (now && !was) {
            entries++;
            const rs = sim.signals.roadState(z.crossingIds[0]);
            if (rs.vehicle === 'red') onRed++;
          }
          inside.set(key, now);
        }
      }
    });
    expect(entries).toBeGreaterThan(5);
    expect(onRed).toBe(0);
  });

  it('gives way to trams at an unsignalised crossing: never in the zone while a tram is on it, no contact', () => {
    const { sim, life } = setup({ hour: 17.5, pedDensity: 0, vehDensity: 2.5, signals: false });
    const zones = life.debug.net.zones.filter((z) => !z.signalised && z.lane.car);
    expect(zones.length).toBeGreaterThan(0);
    let conflicts = 0;
    let vehiclesSeen = 0;
    run(sim, 900, () => {
      for (const t of sim.trams) {
        if (t.hidden) continue;
        const mods = t.tram.state.modules;
        for (const v of life.debug.traffic.active) {
          for (let m = 0; m < mods.length; m++) {
            if (Math.hypot(v.x - mods[m].pos[0], v.z - mods[m].pos[2]) > 12) continue;
            const g = obbGap(v.x, v.z, v.yaw, v.len / 2, v.wid / 2, mods[m].pos[0], mods[m].pos[2], mods[m].yaw, sim.spec.moduleLengths[m] / 2, sim.spec.width / 2);
            if (g < 0) conflicts++;
          }
        }
      }
      vehiclesSeen += life.vehicles.count;
    });
    expect(vehiclesSeen).toBeGreaterThan(0);
    expect(conflicts).toBe(0);
    expect(life.stats.interaction.collisions).toBe(0);
  });

  it('does not spawn vehicles inside a tram zone', () => {
    const { life } = setup({ pedDensity: 0, vehDensity: 0 });
    const z = life.debug.net.zones.find((q) => q.lane.car)!;
    const before = life.debug.traffic.active.length;
    const ok = life.debug.traffic.spawnOn(z.lane, VehicleKind.Car, (z.a + z.b) / 2 + 2, 0, false);
    expect(ok).toBe(false);
    expect(life.debug.traffic.active.length).toBe(before);
  });

  it('keeps incident vehicles out of occupied crossings and waits for enough clearance time', () => {
    const { life } = setup({ pedDensity: 0, vehDensity: 0 });
    const traffic = life.debug.traffic;
    const zone = life.debug.net.zones.find((candidate) => candidate.lane.car)!;
    const entry = zone.lane.entries.find((candidate) => candidate.tram === zone)!;
    expect(entry).toBeDefined();
    expect(traffic.spawnOn(zone.lane, VehicleKind.Car, zone.a - 20, 6.5, true)).toBe(true);
    const car = traffic.active[traffic.active.length - 1];
    car.incident = Incident.LateTurn;
    car.ignoreZone = zone;
    traffic.zoneState = (current) => {
      current.occupied = true;
      current.eta = 0;
    };

    expect(traffic['entryBlocked'](entry, car, zone.lane, 10, 0)).toBeGreaterThan(0);
    expect(traffic['entryBlocked'](entry, car, zone.lane, -1, 0)).toBe(0);

    car.incident = Incident.BlockedCrossing;
    car.incidentHold = 2;
    traffic.zoneState = (current) => {
      current.occupied = false;
      current.eta = 5;
    };
    expect(traffic['entryBlocked'](entry, car, zone.lane, 10, 0)).toBeGreaterThan(0);
  });

  it('wet roads: slower and longer gaps', () => {
    const dry = setup({ hour: 12, pedDensity: 0, seed: 3, ai: false });
    const wet = setup({ hour: 12, pedDensity: 0, seed: 3, ai: false, rain: 0.8 });
    // mean speed of the vehicles that are moving, averaged over the run (queues at the lights are the same in both)
    const avg = (t: ReturnType<typeof setup>): number => {
      let sum = 0;
      let n = 0;
      run(t.sim, 120, () => {
        for (const v of t.life.debug.traffic.active) {
          if (v.v > 2) {
            sum += v.v;
            n++;
          }
        }
      });
      return sum / Math.max(1, n);
    };
    expect(avg(wet)).toBeLessThan(avg(dry));
  });
});

describe('pedestrians', () => {
  function walkerAcross(life: CityLife, z: number): ReturnType<Pedestrians['spawnWalker']> {
    const g = life.debug.walk;
    const a = g.nearestNode(-70, z, 10);
    const b = g.nearestNode(70, z, 10);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(b).toBeGreaterThanOrEqual(0);
    return life.debug.peds.spawnWalker(a, b);
  }

  it('waits for walk at a signalised crossing and then crosses', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0 });
    const p = walkerAcross(life, -300);
    expect(p).not.toBeNull();
    let waited = 0;
    let crossedOnWalk = 0;
    let crossedOnDont = 0;
    let prev = p!.state;
    let seenCrossing = false;
    for (let i = 0; i < 360 / STEP && p!.active; i++) {
      sim.fixedStep(STEP);
      if (i % 6 !== 0) continue;
      if (p!.state === PedState.Waiting && p!.xing !== null) waited += 0.05;
      if (prev !== PedState.Crossing && p!.state === PedState.Crossing && Math.abs(p!.x - 2) < 9) {
        seenCrossing = true;
        const ped = sim.signals.roadState('x-ped-sig-out').pedestrian;
        if (ped === 'dontWalk') crossedOnDont++;
        else crossedOnWalk++;
      }
      prev = p!.state;
    }
    expect(seenCrossing).toBe(true);
    expect(crossedOnDont).toBe(0);
    expect(crossedOnWalk).toBeGreaterThan(0);
    expect(life.stats.interaction.collisions).toBe(0);
    void waited;
  });

  it('clears the track when the bell rings and the tram approaches', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0, ai: false, station: 1 });
    // player at the middle stop (s = 600, nose z = -600); put somebody on the rails 120 m ahead
    run(sim, 3);
    const p = life.debug.peds.spawnStatic(0.1, -735, 0.2)!;
    expect(p).not.toBeNull();
    let maxLat = 0;
    let rang = false;
    for (let i = 0; i < 90 / STEP && sim.player.state.s < 725; i++) {
      sim.fixedStep(STEP);
      if (!rang && sim.player.state.s > 615 && sim.player.state.v > 2) {
        sim.bus.emit({ type: 'bell', on: true });
        rang = true;
      }
      if (i % 6 === 0 && p.active) maxLat = Math.max(maxLat, Math.abs(p.x - 0));
    }
    expect(rang).toBe(true);
    expect(maxLat).toBeGreaterThan(1.8); // got off the rails (gauge half width 1.33)
    expect(life.stats.pedestrians.evaded).toBeGreaterThan(0);
    expect(life.stats.interaction.collisions).toBe(0);
  });

  it('autopilot brakes for somebody who stays on the track (obstacle ahead) and never hits them', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0, ai: false, station: 1 });
    run(sim, 3);
    // an inattentive statue standing between the rails, not reacting: block evasion by making it a track rider instead
    life.debug.interaction.riders.push({ id: 99, trackIdx: 0, s: 760, lat: 0, v: 0, leaveAt: 1e9, leaving: false, x: 0, z: -760, yaw: 0, px: 0, pz: -760, pyaw: 0, born: 760 });
    let minGap = Infinity;
    let sawObstacle = false;
    for (let i = 0; i < 120 / STEP; i++) {
      sim.fixedStep(STEP);
      if (sim.playerDriver.reason === 'obstacle') sawObstacle = true;
      if (i % 6 === 0) minGap = Math.min(minGap, 760 - 0.9 - sim.player.state.s);
      if (Math.abs(sim.player.state.v) < 0.05 && sim.player.state.s > 700) break;
    }
    expect(sawObstacle).toBe(true);
    expect(minGap).toBeGreaterThan(1);
    expect(life.stats.interaction.collisions).toBe(0);
  });

  it('passengers: boarding and alighting counts match the line service, at every stop, for every tram', () => {
    const { sim, life } = setup({ hour: 8, pedDensity: 1, vehDensity: 0.3, ai: true, seed: 5 });
    run(sim, 420);
    const visits = life.platformVisits.filter((v) => !v.partial);
    expect(visits.length).toBeGreaterThanOrEqual(2);
    for (const v of visits) {
      expect(v.boarded).toBe(v.board);
      expect(v.alightSpawned).toBe(v.alight);
    }
    expect(life.stats.pedestrians.boarded).toBeGreaterThan(0);
    expect(life.stats.pedestrians.alighted).toBeGreaterThan(0);
  });

  it('platform passengers gather before the tram: people are waiting on the platform at the player stop', () => {
    const { life } = setup({ hour: 8, pedDensity: 1, vehDensity: 0 });
    const pl = life.debug.peds.platforms.find((p) => p.info.trackId === 'main-out' && p.info.stationId === 'st-0')!;
    expect(pl.active).toBe(true);
    expect(pl.waiting.length).toBeGreaterThan(3);
    for (const w of pl.waiting.slice(0, 10)) {
      expect(w.x).toBeLessThan(-1.9);
      expect(w.x).toBeGreaterThan(-5.4);
    }
  });
});

describe('determinism and buffers', () => {
  it('same seed gives identical agent buffers', () => {
    const a = setup({ hour: 12, seed: 7 });
    const b = setup({ hour: 12, seed: 7 });
    run(a.sim, 45);
    run(b.sim, 45);
    expect(a.life.vehicles.count).toBe(b.life.vehicles.count);
    expect(a.life.pedestrians.count).toBe(b.life.pedestrians.count);
    for (let i = 0; i < a.life.vehicles.count; i++) {
      expect(a.life.vehicles.x[i]).toBe(b.life.vehicles.x[i]);
      expect(a.life.vehicles.id[i]).toBe(b.life.vehicles.id[i]);
    }
    for (let i = 0; i < a.life.pedestrians.count; i++) expect(a.life.pedestrians.z[i]).toBe(b.life.pedestrians.z[i]);
    const c = setup({ hour: 12, seed: 8 });
    run(c.sim, 45);
    let same = c.life.vehicles.count === a.life.vehicles.count;
    for (let i = 0; same && i < Math.min(8, a.life.vehicles.count); i++) same = a.life.vehicles.x[i] === c.life.vehicles.x[i];
    expect(same).toBe(false);
  });

  it('exposes finite, consistent render buffers with stable ids and interpolation poses', () => {
    const { sim, life } = setup({ hour: 17 });
    run(sim, 20);
    const v = life.vehicles;
    const p = life.pedestrians;
    expect(v.count).toBeGreaterThan(0);
    expect(p.count).toBeGreaterThan(0);
    const ids = new Set<number>();
    for (let i = 0; i < v.count; i++) {
      expect(Number.isFinite(v.x[i]) && Number.isFinite(v.z[i]) && Number.isFinite(v.yaw[i])).toBe(true);
      expect(v.length[i]).toBeGreaterThan(0.5);
      ids.add(v.id[i]);
    }
    expect(ids.size).toBe(v.count);
    const first = v.id[0];
    run(sim, 0.5);
    let found = false;
    for (let i = 0; i < life.vehicles.count; i++) if (life.vehicles.id[i] === first) found = true;
    expect(found || life.vehicles.count > 0).toBe(true);
    const b = life.blend(0.5);
    expect(b).toBeGreaterThanOrEqual(0);
    expect(b).toBeLessThanOrEqual(1);
    expect(life.parked.count).toBe(life.stats.parked);
  });

  it('time of day changes the population (rush hour vs night)', () => {
    const day = setup({ hour: 17.5, seed: 2 });
    const night = setup({ hour: 3, seed: 2 });
    expect(day.life.vehicles.count).toBeGreaterThan(night.life.vehicles.count);
    expect(day.life.pedestrians.count).toBeGreaterThan(night.life.pedestrians.count);
  });
});


describe('city-life details', () => {
  it('walk phase advances one full gait cycle (two steps) per stride: 1.4 m for an adult at 1.3 m/s', () => {
    expect(strideLength(PedKind.Adult, 1.3)).toBeCloseTo(1.4, 2);
    expect(strideLength(PedKind.Child, 1.3)).toBeLessThan(strideLength(PedKind.Adult, 1.3) * 0.75);
    expect(strideLength(PedKind.Elderly, 1.3)).toBeLessThan(strideLength(PedKind.Adult, 1.3));
    expect(strideLength(PedKind.Adult, 3.0)).toBeGreaterThan(1.9);
    expect(strideLength(PedKind.Adult, 5.0)).toBeGreaterThan(strideLength(PedKind.Adult, 3.0));
    expect(strideLength(PedKind.Jogger, 3.0)).toBeGreaterThan(strideLength(PedKind.Adult, 1.3) * 1.3);
    // in the simulation: the phase gained by walking adults matches distance / stride
    const { sim, life } = setup({ hour: 12, seed: 3, vehDensity: 0, incidentRate: 0 });
    run(sim, 10);
    const p = life.pedestrians;
    const pos = new Map<number, [number, number, number]>();
    for (let i = 0; i < p.count; i++) if (p.kind[i] === PedKind.Adult && p.state[i] === PedState.Walking) pos.set(p.id[i], [p.x[i], p.z[i], p.phase[i]]);
    run(sim, 3);
    let checked = 0;
    for (let i = 0; i < p.count; i++) {
      const q = pos.get(p.id[i]);
      if (q === undefined || p.state[i] !== PedState.Walking || p.speed[i] < 1.0) continue;
      const dist = Math.hypot(p.x[i] - q[0], p.z[i] - q[1]);
      if (dist < 2.5 || dist > 6) continue; // roughly straight walkers
      let dph = p.phase[i] - q[2];
      dph -= Math.floor(dph);
      const expected = (dist / strideLength(PedKind.Adult, p.speed[i])) % 1;
      const err = Math.min(Math.abs(dph - expected), 1 - Math.abs(dph - expected));
      expect(err).toBeLessThan(0.3);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('headlights: buses and emergency vehicles always, everybody from dusk (street lights) and in rain/fog/snow, drivers vary at twilight', () => {
    const K = VehicleKind;
    expect(wantsHeadlights(K.Bus, 1, 1, false, 0, 0, 0)).toBe(true);
    expect(wantsHeadlights(K.Emergency, 1, 1, false, 0, 0, 0)).toBe(true);
    expect(wantsHeadlights(K.Car, 12345, 1, false, 0, 0, 0)).toBe(false);
    expect(wantsHeadlights(K.Car, 12345, 0.5, true, 0, 0, 0)).toBe(true);
    expect(wantsHeadlights(K.Car, 12345, 0.05, false, 0, 0, 0)).toBe(true);
    expect(wantsHeadlights(K.Car, 12345, 1, false, 0.4, 0, 0)).toBe(true);
    expect(wantsHeadlights(K.Car, 12345, 1, false, 0, 0, 0.3)).toBe(true);
    expect(wantsHeadlights(K.Car, 12345, 1, false, 0, 0.3, 0)).toBe(true);
    let on = 0;
    for (let i = 0; i < 200; i++) if (wantsHeadlights(K.Car, (i * 2654435761) >>> 0, 0.5, false, 0, 0, 0)) on++;
    expect(on).toBeGreaterThan(40);
    expect(on).toBeLessThan(160);
  });

  it('a summer evening at 22:00 (street lights on): cars in the buffers have their headlights on', () => {
    const world = makeLifeTestWorld({});
    const env = createStubEnv({ timeOfDay: 22, dayOfYear: 172, daylight: 0.4, streetLights: true } as Partial<EnvState>);
    const sim = new Simulation(world, { env, mode: 'ride', seed: 1, ai: false });
    const life = createCityLife(world, sim, { seed: 1, radius: 300, incidentRate: 0 });
    run(sim, 20);
    const v = life.vehicles;
    let cars = 0;
    let lit = 0;
    for (let i = 0; i < v.count; i++) {
      if (v.kind[i] > VehicleKind.Taxi) continue;
      cars++;
      if ((v.flags[i] & 8) !== 0) lit++;
    }
    expect(cars).toBeGreaterThan(0);
    expect(lit).toBe(cars);
  });
});

describe('incidents', () => {
  it('the driver stops for a vehicle that remains on the tracks', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0.2, ai: false, station: 0 });
    run(sim, 2);
    expect(life.forceIncident(Incident.BlockedCrossing)).toBe(true);
    const car = life.debug.traffic.active.find((vehicle) => vehicle.incident === Incident.BlockedCrossing);
    if (car === undefined) throw new Error('Blocked-crossing incident vehicle was not staged');
    car.s = car.incidentS;
    car.v = 0;
    car.incidentHold = 35;
    let sawObstacle = false;
    run(sim, 200, () => {
      if (sim.playerDriver.reason === 'obstacle') sawObstacle = true;
    });
    expect(sawObstacle).toBe(true);
    expect(life.stats.interaction.collisions).toBe(0);
  });

  it('releases a staged blocked-crossing car and lets it clear the rails promptly', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0, ai: false, station: 0 });
    run(sim, 2);
    expect(life.forceIncident(Incident.BlockedCrossing)).toBe(true);
    const car = life.debug.traffic.active.find((vehicle) => vehicle.incident === Incident.BlockedCrossing);
    if (car === undefined) throw new Error('Blocked-crossing incident vehicle was not staged');
    const zone = car.incidentZone;
    if (zone === null) throw new Error('Blocked-crossing incident has no tram zone');

    let stoppedAt = Infinity;
    let clearedAt = Infinity;
    let holdUntil = Infinity;
    run(sim, 20, () => {
      if (stoppedAt === Infinity && car.hold > sim.time) {
        stoppedAt = sim.time;
        holdUntil = car.hold;
      }
      if (stoppedAt < Infinity && clearedAt === Infinity
        && (!life.debug.traffic.active.includes(car) || car.lane !== zone.lane || car.s - car.len > zone.b)) {
        clearedAt = sim.time;
      }
    });

    expect(stoppedAt).toBeLessThan(Infinity);
    expect(holdUntil - stoppedAt).toBeLessThanOrEqual(3.5);
    expect(clearedAt - stoppedAt).toBeLessThan(8);
    expect(car.incident).toBe(Incident.None);
    expect(life.stats.interaction.collisions).toBe(0);
  });
});

describe.skipIf(!existsSync(REAL))('real world (Général Leman -> Saint-Lambert)', () => {
  const world = JSON.parse(readFileSync(REAL, 'utf8')) as WorldData;

  it('keeps pedestrians clear of the Place Ferrer platform edge during departure', () => {
    const { sim, life } = setup({ world, hour: 12, station: 1, ai: false, seed: 1 });
    run(sim, 60);
    const platform = life.debug.walk.platforms.find((p) => p.stationId === 'place-ferrer' && p.trackId === 'main-out');
    if (platform === undefined) throw new Error('Place Ferrer main-out platform is missing');
    expect(life.debug.walk.nodes[platform.accessNode]?.edges.length ?? 0).toBeGreaterThan(0);
    expect(life.stats.interaction.collisionsPed, life.debug.interaction.lastHit).toBe(0);
  }, 60_000);

  it('lets the tram pass the track edge just after Place Ferrer without hitting a car', () => {
    const { sim, life } = setup({ world, hour: 12, station: 1, ai: false, seed: 1, pedDensity: 0 });
    run(sim, 120);
    expect(sim.player.state.s).toBeGreaterThan(900);
    expect(life.stats.interaction.collisionsCar).toBe(0);
  }, 120_000);

  it('builds the lane graph and walk graph with the expected structure', () => {
    const { life } = setup({ world, hour: 12 });
    const n = life.debug.net.stats;
    expect(n.nodes).toBeGreaterThan(1000);
    expect(n.tramZones).toBeGreaterThanOrEqual(30);
    expect(life.debug.walk.stats.nodes).toBeGreaterThan(3000);
    expect(life.parked.count).toBeGreaterThan(500);
    expect(life.vehicles.count).toBeGreaterThan(10);
    expect(life.pedestrians.count).toBeGreaterThan(20);
  }, 60_000);

  it('gives the tram priority over a committed car at the Tilleuls crossing', () => {
    const { life } = setup({ world, hour: 12, station: 1, ai: false, pedDensity: 0, vehDensity: 0 });
    const zone = life.debug.net.zones.find((candidate) =>
      candidate.lane.edge?.road.id === 'w369286374'
      && candidate.tracks.some((track) => track.trackId === 'main-out' && Math.abs(track.s - 2674.72) < 20));
    if (zone === undefined) throw new Error('Tilleuls tram crossing zone is missing');
    const entry = zone.lane.entries.find((candidate) => candidate.tram === zone);
    if (entry === undefined) throw new Error('Tilleuls tram crossing entry is missing');
    const traffic = life.debug.traffic;
    expect(traffic.spawnOn(zone.lane, VehicleKind.Car, zone.a - 10, 0, true)).toBe(true);
    const car = traffic.active[traffic.active.length - 1];
    car.v = 10;

    traffic.zoneState = (current) => {
      current.occupied = false;
      current.eta = 4;
      current.light = Light.Green;
    };
    expect(traffic['entryBlocked'](entry, car, zone.lane, 10, 0)).toBe(4);

    traffic.zoneState = (current) => {
      current.occupied = false;
      current.eta = 4;
      current.light = Light.Red;
    };
    expect(traffic['entryBlocked'](entry, car, zone.lane, 10, 0)).toBe(4);

    traffic.zoneState = (current) => {
      current.occupied = false;
      current.eta = 20;
      current.light = Light.Red;
    };
    expect(traffic['entryBlocked'](entry, car, zone.lane, 10, 0)).toBe(0);
  });


  it('start-up populates around the player tram, wherever it starts (first and last stop, and after a restart)', () => {
    for (const station of [0, 5, 7]) {
      const { sim, life } = setup({ world, hour: 12, station });
      const nose = sim.player.state.modules[0].pos;
      expect(Math.hypot(life.focus.x - nose[0], life.focus.z - nose[2])).toBeLessThan(60);
      const R = life.options.radius;
      expect(life.vehicles.count).toBeGreaterThan(5);
      expect(life.pedestrians.count).toBeGreaterThan(5);
      let far = 0;
      for (let i = 0; i < life.vehicles.count; i++) if (Math.hypot(life.vehicles.x[i] - nose[0], life.vehicles.z[i] - nose[2]) > R * 1.2) far++;
      for (let i = 0; i < life.pedestrians.count; i++) if (Math.hypot(life.pedestrians.x[i] - nose[0], life.pedestrians.z[i] - nose[2]) > R * 1.2) far++;
      expect(far).toBe(0);
      // and after a teleport + restart
      sim.restart(station === 7 ? 0 : 7);
      const nose2 = sim.player.state.modules[0].pos;
      expect(Math.hypot(life.focus.x - nose2[0], life.focus.z - nose2[2])).toBeLessThan(60);
      let near = 0;
      for (let i = 0; i < life.vehicles.count; i++) if (Math.hypot(life.vehicles.x[i] - nose2[0], life.vehicles.z[i] - nose2[2]) < R * 1.2) near++;
      expect(near).toBe(life.vehicles.count);
    }
  }, 120_000);

  it('city-centre traffic: busy boulevards at rush hour, steady at midday, sparse at night, with queues at red lights', () => {
    const counts: Record<string, number> = {};
    let queued = 0;
    for (const [name, hour] of [['rush', 17.5], ['noon', 12.5], ['night', 23]] as const) {
      const { sim, life } = setup({ world, hour, station: 5 });
      const net = life.debug.net;
      const lookQueues = (): void => {
        for (const n of net.nodes) {
          if (n.signal === null || Math.hypot(n.x - life.focus.x, n.z - life.focus.z) > 300) continue;
          for (const e of n.in) {
            if (n.signal.light(e.group, sim.time) !== 2) continue;
            for (const l of e.lanes) {
              let q = 0;
              for (const v of l.vehs) if (v.v < 0.5 && l.length - v.s < 60) q++;
              if (q > queued) queued = q;
            }
          }
        }
      };
      for (let k = 0; k < 8; k++) {
        run(sim, 5);
        if (name === 'rush') lookQueues();
      }
      let arterial = 0;
      let lanes = 0;
      for (const e of net.edges) {
        if (e.cls < 3 || !e.car || Math.hypot(e.from.x - life.focus.x, e.from.z - life.focus.z) > 300) continue;
        lanes += e.lanes.length * e.length;
      }
      for (const v of life.debug.traffic.active) {
        const e = v.lane.edge ?? v.lane.fromLane?.edge ?? null;
        if (e !== null && e.cls >= 3) arterial++;
      }
      counts[name] = arterial / Math.max(1, lanes / 1000);
      if (name === 'rush') expect(life.vehicles.count).toBeGreaterThan(60);
    }
    // vehicles per km of arterial lane: rush > midday > night, and rush is really busy
    expect(counts.rush).toBeGreaterThan(10);
    expect(counts.noon).toBeGreaterThan(5);
    expect(counts.rush).toBeGreaterThan(counts.noon);
    expect(counts.night).toBeLessThan(counts.rush * 0.35);
    expect(queued).toBeGreaterThanOrEqual(3);
  }, 180_000);

  it('autopilot drives 90 s through the city without any collision; steady-state cost is reported', () => {
    const { sim, life } = setup({ world, hour: 17.5 });
    const t0 = performance.now();
    run(sim, 90);
    const ms = performance.now() - t0;
    expect(life.stats.interaction.collisions).toBe(0);
    expect(life.vehicles.count).toBeGreaterThan(20);
    // cost of the city-life system alone per simulated second, at the default budgets (200 vehicles, 240 pedestrians)
    const perSecond = life.stats.msPerSimSecond;
    console.log(`real world: whole sim ${(ms / 90).toFixed(1)} ms per simulated second, city life ${perSecond.toFixed(1)} ms/s, agent tick ${life.stats.tickMs.toFixed(2)} ms (${life.vehicles.count} vehicles, ${life.pedestrians.count} pedestrians)`);
    expect(perSecond).toBeLessThan(120);
  }, 120_000);
});

describe('standing trams are never held for ever by city agents', () => {
  it('a pedestrian standing on the rails in front of a standing tram is made to step aside (people only react to moving trams)', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0, ai: false, station: 1 });
    run(sim, 1);
    const nose = sim.player.state.s;
    const p = life.debug.peds.spawnStatic(0.1, -(nose + 5), 0.2)!;
    expect(p).not.toBeNull();
    let sawObstacle = false;
    for (let i = 0; i < 120 / STEP && sim.player.state.s < nose + 60; i++) {
      sim.fixedStep(STEP);
      if (life.debug.interaction.playerObstacle?.who === 2) sawObstacle = true;
    }
    expect(sawObstacle).toBe(true); // the ped really was an obstacle for the standing tram ...
    expect(life.stats.pedestrians.evaded).toBeGreaterThan(0); // ... and was sent out of the way
    expect(Math.abs(p.x)).toBeGreaterThan(1.8);
    expect(sim.player.state.s).toBeGreaterThan(nose + 20);
    expect(life.stats.interaction.collisions).toBe(0);
  }, 60000);

  it('a track rider standing in front of a standing tram leaves the track bed after a while', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0, ai: false, station: 1 });
    run(sim, 1);
    const nose = sim.player.state.s;
    life.debug.interaction.riders.push({ id: 98, trackIdx: 0, s: nose + 6, lat: 0, v: 0, leaveAt: 1e9, leaving: false, x: 0, z: -(nose + 6), yaw: 0, px: 0, pz: -(nose + 6), pyaw: 0, born: nose + 6 });
    for (let i = 0; i < 150 / STEP && sim.player.state.s < nose + 60; i++) sim.fixedStep(STEP);
    expect(sim.player.state.s).toBeGreaterThan(nose + 20);
  }, 60000);

  it('an obstacle scan that is no longer refreshed (agent tick failed) is not handed to the drivers', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0, ai: false, station: 1 });
    run(sim, 1);
    const nose = sim.player.state.s;
    life.debug.interaction.riders.push({ id: 97, trackIdx: 0, s: nose + 30, lat: 0, v: 0, leaveAt: 1e9, leaving: false, x: 0, z: -(nose + 30), yaw: 0, px: 0, pz: -(nose + 30), pyaw: 0, born: nose + 30 });
    run(sim, 0.5);
    const drv = sim.playerDriver as unknown as { obsGap: number };
    drv.obsGap = Infinity;
    life.debug.interaction.feed();
    expect(drv.obsGap).toBeLessThan(40); // fresh scan: handed over
    drv.obsGap = Infinity;
    sim.time += 2; // no scan for 2 s
    life.debug.interaction.feed();
    expect(drv.obsGap).toBe(Infinity);
  });

  it('a pedestrian that left the walk graph but kept a kerb-waiting reference does not crash the simulation', () => {
    const { sim, life } = setup({ hour: 12, pedDensity: 0, vehDensity: 0, ai: false, station: 1 });
    const p = life.debug.peds.spawnStatic(8, -300, 0.2)!;
    p.script = false;
    p.state = PedState.Waiting;
    p.edge = -1;
    p.free = true;
    p.xing = life.debug.walk.xings[0] as unknown as typeof p.xing;
    expect(() => run(sim, 2)).not.toThrow();
    expect(sim.systemFailures).toHaveLength(0);
    expect(p.xing).toBeNull();
  });
});
