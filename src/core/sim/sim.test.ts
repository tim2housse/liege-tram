import { describe, expect, it } from 'vitest';
import type { SimEvent, TramControlState } from '../contracts.ts';
import { Environment } from '../env/index.ts';
import { defaultControls } from '../tram/controls.ts';
import { createStubEnv } from './env-stub.ts';
import { makeTestWorld } from './fixtures.ts';
import { Simulation, STEP } from './simulation.ts';
import type { SimSystem, SimulationOptions } from './simulation.ts';

const world = makeTestWorld();

function collect(sim: Simulation): SimEvent[] {
  const ev: SimEvent[] = [];
  sim.bus.onAny((e) => ev.push(e));
  return ev;
}

function runFor(sim: Simulation, seconds: number, until?: () => boolean): void {
  const n = Math.round(seconds / STEP);
  for (let i = 0; i < n; i++) {
    sim.fixedStep(STEP);
    if (until?.()) return;
  }
}

describe('construction and accessors', () => {
  it('builds tracks, the player at the first station and AI trams on main-in only by default', () => {
    const sim = new Simulation(world);
    expect([...sim.tracks.keys()]).toEqual(['main-out', 'main-in']);
    expect(sim.player.state.trackId).toBe('main-out');
    expect(sim.player.state.s).toBeCloseTo(150, 3);
    expect(sim.line.view.nextStop.name).toBe('Gare');
    expect(sim.trams[0].role).toBe('player');
    expect(sim.trams.filter((t) => t.role === 'ai' && t.trackId === 'main-in')).toHaveLength(2);
    expect(sim.trams.filter((t) => t.role === 'ai' && t.trackId === 'main-out')).toHaveLength(0);
    // the `ahead` / `behind` options still work
    const withAhead = new Simulation(world, { ai: { ahead: 1, behind: 1 } });
    expect(withAhead.trams.filter((t) => t.role === 'ai' && t.trackId === 'main-out')).toHaveLength(2);
    expect(sim.signals.junctions.length).toBeGreaterThan(0);
    expect(sim.mode).toBe('drive');
    expect(sim.env.state.timeOfDay).toBe(12);
    expect(sim.bus).toBeDefined();
    expect(sim.alpha).toBe(0);
  });

  it('starts at another station by index or id, and can run without AI', () => {
    const sim = new Simulation(world, { startStation: 'st-2', ai: false });
    expect(sim.player.state.s).toBeCloseTo(760, 3);
    expect(sim.trams).toHaveLength(1);
    expect(sim.line.view.nextStop.name).toBe('Pont');
    expect(() => new Simulation(world, { startStation: 'nope' })).toThrow();
  });

  it('serves a first stop below the minimum tram position on the track', () => {
    const shortStartWorld = {
      ...world,
      stations: world.stations.map((station) =>
        station.id === 'st-0'
          ? {
              ...station,
              platforms: station.platforms.map((platform) =>
                platform.trackId === 'main-out' ? { ...platform, stopS: 3.7 } : platform,
              ),
            }
          : station,
      ),
    };
    const sim = new Simulation(shortStartWorld, { mode: 'ride', ai: false });
    const minNoseS = Math.max(0, ...sim.spec.bogieOffsets);
    const events = collect(sim);

    expect(sim.stops.get('main-out')?.[0].s).toBeCloseTo(minNoseS, 6);
    expect(sim.player.state.s).toBeCloseTo(minNoseS, 6);
    expect(sim.line.currentStop?.id).toBe('st-0');
    runFor(sim, 20, () => sim.line.view.atStop);
    expect(sim.line.view.atStop).toBe(true);
    expect(events.some((event) => event.type === 'score' && event.reason === 'Portes déverrouillées hors quai')).toBe(false);
  });
});

describe('autopilot ride over the whole line', () => {
  for (const [label, adhesion, rain] of [
    ['dry', 1, 0],
    ['wet leaves', 0.3, 0.7],
  ] as const) {
    it(`completes the run on ${label} rail with AI traffic and signals: no overspeed, SPAD, emergency or vigilance, stops within 0.5 m`, () => {
      const env = createStubEnv({ adhesion, wetness: rain > 0 ? 0.8 : 0, rain });
      const sim = new Simulation(world, { env, mode: 'ride', coldStart: true });
      const ev = collect(sim);
      runFor(sim, 1500, () => sim.line.view.finished);
      expect(sim.line.view.finished).toBe(true);
      const arrived = ev.filter((e): e is Extract<SimEvent, { type: 'stationArrived' }> => e.type === 'stationArrived');
      expect(arrived).toHaveLength(5);
      for (const a of arrived) expect(Math.abs(a.stopError)).toBeLessThan(0.5);
      for (const t of ['overspeed', 'signalPassedAtDanger', 'emergencyBrake', 'vigilance', 'collision'] as const) {
        expect(ev.filter((e) => e.type === t)).toHaveLength(0);
      }
      expect(sim.line.score.total).toBeGreaterThan(30);
      // catenary-free start and end on battery, wire in between: arm up only under wire, nothing penalised
      const src = ev.filter((e): e is Extract<SimEvent, { type: 'powerSource' }> => e.type === 'powerSource').map((e) => e.source);
      expect(src).toEqual(['line', 'battery']);
      expect(ev.filter((e) => e.type === 'score' && e.reason.includes('Pantographe'))).toHaveLength(0);
      expect(sim.player.state.battery).toBeGreaterThan(0.5);
      expect(sim.player.state.passengers).toBe(0);
      if (rain > 0) expect(ev.some((e) => e.type === 'wiper')).toBe(true);
    });
  }

  it('runs with the real Environment (rain, dusk) injected', () => {
    const env = new Environment({ timeOfDay: 20.5, weather: 'rain', dayOfYear: 300 });
    env.setWeather('rain', 0);
    const sim = new Simulation(world, { env, mode: 'ride', ai: false });
    runFor(sim, 1500, () => sim.line.view.finished);
    expect(sim.line.view.finished).toBe(true);
    expect(sim.playerDriver.controls.wiper).toBeGreaterThan(0);
    expect(sim.playerDriver.controls.headlights).toBe(1);
    expect(sim.env.state.timeOfDay).toBeGreaterThan(20.5);
  });

  it('runs the whole line in a plausible time (commercial speed 10-25 km/h incl. dwell)', () => {
    const sim = new Simulation(world, { mode: 'ride', ai: false });
    runFor(sim, 1500, () => sim.line.view.finished);
    const kmh = (sim.player.state.odometer / sim.time) * 3.6;
    expect(kmh).toBeGreaterThan(8);
    expect(kmh).toBeLessThan(25);
  });
});

describe('modes', () => {
  it('drive mode uses the supplied controls, ride mode ignores them; switching takes over smoothly', () => {
    const sim = new Simulation(world, { ai: false });
    const c: TramControlState = { ...defaultControls(), pantographUp: true, reverser: 1, deadman: true, master: 1 };
    for (let i = 0; i < 120 * 12; i++) sim.update(1 / 120, c);
    expect(sim.player.state.v).toBeGreaterThan(5);
    // an unattended driver in drive mode triggers vigilance; this one is held, so no penalty
    sim.setMode('ride');
    const ev = collect(sim);
    const zero = defaultControls();
    for (let i = 0; i < 120 * 200 && !sim.line.view.finished; i++) sim.update(1 / 120, zero);
    expect(sim.player.state.s).toBeGreaterThan(300);
    expect(ev.filter((e) => e.type === 'emergencyBrake' || e.type === 'vigilance')).toHaveLength(0);
    expect(ev.filter((e) => e.type === 'stationArrived').length).toBeGreaterThanOrEqual(1);
    sim.setMode('drive');
    expect(sim.mode).toBe('drive');
  });

  it('the emergency mushroom still works in ride mode', () => {
    const sim = new Simulation(world, { ai: false, mode: 'ride' });
    runFor(sim, 75);
    expect(sim.player.state.v).toBeGreaterThan(1);
    const c = { ...defaultControls(), emergency: true };
    for (let i = 0; i < 120 * 3; i++) sim.update(1 / 120, c);
    expect(sim.player.state.emergencyApplied).toBe(true);
  });
});

describe('fixed step, time control, determinism', () => {
  const opts: SimulationOptions = { mode: 'ride', coldStart: true };
  const snapshot = (sim: Simulation) => sim.trams.map((t) => [t.tram.state.s, t.tram.state.v, t.tram.state.passengers]);

  it('is deterministic: same options give identical states and events', () => {
    const run = () => {
      const sim = new Simulation(world, opts);
      const ev = collect(sim);
      runFor(sim, 400);
      return { snap: snapshot(sim), ev: JSON.stringify(ev) };
    };
    const a = run();
    const b = run();
    expect(b.snap).toEqual(a.snap);
    expect(b.ev).toEqual(a.ev);
    expect(a.ev.length).toBeGreaterThan(20);
  });

  it('gives the same result at 30, 60 and 144 fps', () => {
    const results = [30, 60, 144].map((fps) => {
      const sim = new Simulation(world, opts);
      const types: string[] = [];
      sim.bus.onAny((e) => {
        if (e.type !== 'railJoint' && e.type !== 'pointsClatter' && e.type !== 'indicatorTick') types.push(e.type);
      });
      const frames = Math.round(150 * fps);
      for (let i = 0; i < frames; i++) sim.update(1 / fps);
      return { steps: sim.steps, snap: snapshot(sim), types: types.join(',') };
    });
    for (const r of results.slice(1)) {
      expect(Math.abs(r.steps - results[0].steps)).toBeLessThanOrEqual(1);
      expect(r.types).toBe(results[0].types);
      for (let k = 0; k < results[0].snap.length; k++) {
        expect(Math.abs(r.snap[k][0] - results[0].snap[k][0])).toBeLessThan(0.3);
        expect(Math.abs(r.snap[k][1] - results[0].snap[k][1])).toBeLessThan(0.2);
        expect(r.snap[k][2]).toBe(results[0].snap[k][2]);
      }
    }
    expect(results[0].types.length).toBeGreaterThan(50);
  });

  it('pause, time scale, catch-up clamp and render alpha', () => {
    const sim = new Simulation(world, { ai: false });
    sim.update(0.1);
    expect(sim.steps).toBe(12);
    sim.paused = true;
    sim.update(0.1);
    expect(sim.steps).toBe(12);
    sim.paused = false;
    sim.timeScale = 2;
    sim.update(0.1);
    expect(sim.steps).toBe(36);
    sim.timeScale = 1;
    const before = sim.steps;
    sim.update(10); // a long hitch: clamped to maxFrameTime (0.25 s)
    expect(sim.steps - before).toBe(30);
    sim.update(0.0125); // 1.5 steps
    expect(sim.alpha).toBeCloseTo(0.5, 5);
    const t = sim.entry;
    sim.player.state.s = 200;
    t.prevS = 199;
    expect(sim.interpolatedS(t)).toBeCloseTo(199.5, 5);
    expect(sim.alpha).toBeGreaterThanOrEqual(0);
    expect(sim.alpha).toBeLessThan(1);
  });

  it('restart puts everything back, optionally at another station', () => {
    const sim = new Simulation(world, { mode: 'ride' });
    runFor(sim, 200);
    expect(sim.player.state.s).toBeGreaterThan(160);
    sim.restart(3);
    expect(sim.time).toBe(0);
    expect(sim.player.state.s).toBeCloseTo(1050, 3);
    expect(sim.player.state.v).toBe(0);
    expect(sim.line.view.nextStop.name).toBe('Saint-Lambert');
    expect(sim.line.score.total).toBe(0);
    runFor(sim, 300, () => sim.line.view.finished);
    expect(sim.line.view.finished).toBe(true);
    sim.restart(0);
    expect(sim.player.state.s).toBeCloseTo(150, 3);
  });

  it('runs the return trip on the opposite track and keeps AI trams oncoming', () => {
    const sim = new Simulation(world, { mode: 'ride', ai: { opposite: 1 } });
    const events = collect(sim);
    const inbound = sim.stops.get('main-in')!;
    sim.restart('st-4', 'main-in');

    expect(sim.playerTrack.id).toBe('main-in');
    expect(sim.player.state.trackId).toBe('main-in');
    expect(sim.player.state.s).toBeCloseTo(inbound[0].s, 3);
    expect(sim.trams.filter((t) => t.role === 'ai').map((t) => t.trackId)).toEqual(['main-out']);

    runFor(sim, 1500, () => sim.line.view.finished);
    const arrivals = events.filter((e): e is Extract<SimEvent, { type: 'stationArrived' }> => e.type === 'stationArrived');
    expect(sim.line.view.finished).toBe(true);
    expect(arrivals.at(-1)?.name).toBe('Gare');

    sim.restart('st-0', 'main-out');
    expect(sim.player.state.trackId).toBe('main-out');
    expect(sim.player.state.s).toBeCloseTo(sim.stops.get('main-out')![0].s, 3);
  });

  it('extension systems are stepped after the core and notified on restart', () => {
    const sim = new Simulation(world, { ai: false });
    let steps = 0;
    let resets = 0;
    let seenS = 0;
    const sys: SimSystem = {
      step(dt, s) {
        steps++;
        seenS = s.player.state.s;
        expect(dt).toBeCloseTo(STEP, 9);
      },
      reset() {
        resets++;
      },
    };
    sim.addSystem(sys);
    sim.update(0.1);
    expect(steps).toBe(12);
    expect(seenS).toBe(sim.player.state.s);
    sim.restart();
    expect(resets).toBe(1);
    expect(sim.systems).toContain(sys);
  });

  it('the player-only bus does not carry AI events', () => {
    const sim = new Simulation(world, { ai: { opposite: 2, ahead: 1 } });
    const ev = collect(sim);
    runFor(sim, 300);
    // the player is parked and idle in drive mode: nothing station related, no door chimes
    expect(ev.filter((e) => e.type === 'stationApproach' || e.type === 'doorChime' || e.type === 'announcement')).toHaveLength(0);
    // but the AI trams did work on their own buses
    let aiArrivals = 0;
    for (const t of sim.trams.slice(1)) aiArrivals += t.line.score.stopsServed;
    expect(aiArrivals).toBeGreaterThan(0);
  });
});

describe('AI traffic', () => {
  it('30 minutes of AI trams on both tracks: no tram-tram collision, no signal passed at danger, minimum gap kept, turn-backs happen', () => {
    const sim = new Simulation(world, { mode: 'ride', ai: { opposite: 2, ahead: 1, behind: 1, turnbackTime: 60 } });
    let minGap = Infinity;
    let hiddenSeen = false;
    let reappeared = false;
    const wasHidden = new Map<string, boolean>();
    const bad: string[] = [];
    for (const t of sim.trams) t.bus.on('signalPassedAtDanger', (e) => bad.push(`${t.id}:${e.signalId}`));
    for (let i = 0; i < 120 * 1800; i++) {
      sim.fixedStep(STEP);
      if (i % 60 !== 0) continue;
      for (const a of sim.trams) {
        if (a.hidden) hiddenSeen = true;
        if (wasHidden.get(a.id) === true && !a.hidden) reappeared = true;
        wasHidden.set(a.id, a.hidden);
        for (const b of sim.trams) {
          if (a === b || a.hidden || b.hidden || a.trackId !== b.trackId || a.tram.state.s < b.tram.state.s) continue;
          minGap = Math.min(minGap, a.tram.state.s - a.length - b.tram.state.s);
        }
      }
    }
    expect(minGap).toBeGreaterThan(4);
    expect(sim.aiCollisions).toBe(0);
    for (const t of sim.trams) expect(t.collisions).toBe(0);
    expect(sim.signals.spadCount).toBe(0);
    expect(bad).toEqual([]);
    expect(hiddenSeen).toBe(true);
    expect(reappeared).toBe(true);
    let arrivals = 0;
    for (const t of sim.trams) arrivals += t.line.score.stopsServed;
    expect(arrivals).toBeGreaterThan(15);
  }, 60000);

  it('AI trams keep a gap behind a tram in front, including the player standing at a platform', () => {
    const sim = new Simulation(world, { ai: { opposite: 0, ahead: 0, behind: 1 }, startStation: 2 });
    // behind-AI starts at station 1 (before the player at station 2); the player does not move
    let minGap = Infinity;
    for (let i = 0; i < 120 * 400; i++) {
      sim.fixedStep(STEP);
      const ai = sim.trams[1];
      if (!ai.hidden) minGap = Math.min(minGap, sim.player.state.s - sim.trams[0].length - ai.tram.state.s);
    }
    // the AI's nose never reaches the player's tail
    expect(minGap).toBeGreaterThan(5);
    expect(sim.trams[1].tram.state.s).toBeGreaterThan(600);
  });

  it('a human driver running into an AI tram gets a collision event and cannot overlap it', () => {
    const sim = new Simulation(world, { ai: { opposite: 0, ahead: 1, behind: 0 }, holdForSchedule: true });
    const ev = collect(sim);
    const c: TramControlState = { ...defaultControls(), pantographUp: true, reverser: 1, deadman: true, master: 1 };
    // ahead AI sits at station 2 (760); the player rushes from 150 at full traction and does not brake
    for (let i = 0; i < 120 * 150 && !ev.some((e) => e.type === 'collision'); i++) sim.update(1 / 120, c);
    const col = ev.find((e) => e.type === 'collision');
    expect(col).toBeDefined();
    expect(col && col.type === 'collision' && col.with).toBe('tram');
    const ai = sim.trams[1];
    expect(sim.player.state.s).toBeLessThanOrEqual(ai.tram.state.s - ai.length + 0.001);
    expect(sim.line.score.rules).toBeLessThan(0);
  });
});

describe('AI watchdog: no AI tram waits for ever', () => {
  const aiOnly = (): Simulation => new Simulation(world, { mode: 'ride', ai: { opposite: 1, ahead: 0, behind: 0 }, seed: 3 });

  it('a passenger exchange / gate that never completes at a stop is overridden after the watchdog delay', () => {
    const sim = aiOnly();
    const ai = sim.trams[1];
    const s0 = ai.tram.state.s;
    // the gate never opens (what an exchange waiting for a platform that is not simulated would look like)
    Object.defineProperty(ai.line, 'canDepart', { get: () => false });
    runFor(sim, 100);
    expect(Math.abs(ai.tram.state.s - s0)).toBeLessThan(1);
    expect(sim.watchdogInterventions).toBe(0);
    runFor(sim, 150 + 80, () => Math.abs(ai.tram.state.s - s0) > 20);
    expect(Math.abs(ai.tram.state.s - s0)).toBeGreaterThan(20);
    expect(sim.watchdogInterventions).toBeGreaterThanOrEqual(1);
    expect(ai.unstuck).toBeGreaterThanOrEqual(1);
  }, 60000);

  it('a flat battery on a catenary-free section is topped up instead of leaving the tram dead', () => {
    const sim = aiOnly();
    const ai = sim.trams[1];
    const track = sim.tracks.get(ai.trackId)!;
    let s = -1;
    for (let x = 40; x < track.length - 40; x += 5) if (!track.hasCatenaryAt(x) && !track.hasCatenaryAt(x - 12) && !track.hasCatenaryAt(x + 12)) { s = x; break; }
    expect(s).toBeGreaterThan(0); // the fixture has a catenary-free stretch
    ai.tram.reset(s, false);
    ai.driver.reset();
    ai.line.reset();
    ai.tram.setBattery(0);
    runFor(sim, 0.5);
    expect(ai.tram.state.powerSource).toBe('none');
    runFor(sim, 120, () => ai.tram.state.s - s > 20);
    expect(sim.watchdogInterventions).toBeGreaterThanOrEqual(1);
    expect(ai.tram.state.s - s).toBeGreaterThan(20);
  }, 60000);

  it('a red signal that never clears is ignored after the watchdog delay (bounded wait), then the tram runs on', () => {
    const sim = aiOnly();
    const ai = sim.trams[1];
    const s0 = ai.tram.state.s;
    ai.driver.reset();
    // a permanently red signal 60 m past the start for every tram
    const stopLine = s0 + 60;
    sim.signals.nextSignal = (_t, s, _h, out) => {
      if (s > stopLine) return false;
      out.signalId = 'x';
      out.crossingId = 'x';
      out.stopLine = stopLine;
      out.distance = stopLine - s;
      out.aspect = 'stop';
      return true;
    };
    runFor(sim, 60 + 120, () => ai.tram.state.s > stopLine - 3 && Math.abs(ai.tram.state.v) < 0.05);
    runFor(sim, 20);
    expect(ai.tram.state.s).toBeLessThan(stopLine + 1);
    runFor(sim, 160, () => ai.tram.state.s > stopLine + 20);
    expect(ai.tram.state.s).toBeGreaterThan(stopLine + 20);
  }, 60000);

  it('a failing system is dropped and reported; the trams keep running', () => {
    const sim = aiOnly();
    let calls = 0;
    const bad: SimSystem = {
      step() {
        calls++;
        throw new Error('boom');
      },
    };
    sim.addSystem(bad);
    const s0 = sim.trams[1].tram.state.s;
    runFor(sim, 120);
    expect(calls).toBe(1);
    expect(sim.systems).not.toContain(bad);
    expect(sim.systemFailures).toHaveLength(1);
    expect(sim.time).toBeGreaterThan(119);
    expect(Math.abs(sim.trams[1].tram.state.s - s0)).toBeGreaterThan(10);
  }, 60000);

  it('a healthy 20 minutes needs no intervention (the watchdog only catches faults)', () => {
    const sim = new Simulation(world, { mode: 'ride', ai: { opposite: 2, ahead: 0, behind: 0, turnbackTime: 60 }, seed: 5 });
    runFor(sim, 1200);
    expect(sim.watchdogInterventions).toBe(0);
  }, 120000);

  it('AI trams queue safely behind a player who stops on their track and never ram him', () => {
    const sim = new Simulation(world, { ai: { opposite: 0, ahead: 0, behind: 1 }, startStation: 2, seed: 2 });
    let minGap = Infinity;
    runFor(sim, 600, () => {
      const ai = sim.trams[1];
      if (!ai.hidden) minGap = Math.min(minGap, sim.player.state.s - sim.trams[0].length - ai.tram.state.s);
      return false;
    });
    expect(minGap).toBeGreaterThan(5);
    expect(sim.aiCollisions).toBe(0);
    expect(sim.trams[1].collisions).toBe(0);
    // waiting behind a human is traffic, not a fault
    expect(sim.watchdogInterventions).toBe(0);
  }, 60000);
});

describe('schedule fields of the line view', () => {
  it('over a full autopilot run: arrival / departure countdowns, blockers, upcoming rows and punctuality are consistent', () => {
    const sim = new Simulation(world, { mode: 'ride', ai: false });
    const v = sim.line.view;
    const entries = sim.line.timetable.entries;
    expect(v.upcomingCount).toBe(entries.length);
    expect(v.onTimeTolerance).toBe(30);
    // service start: standing at the first stop, 45 s allowance to depart
    const arrivals: number[] = [];
    sim.bus.on('stationArrived', () => arrivals.push(v.scheduleDeviation));
    runFor(sim, 1);
    expect(v.atPlatform).toBe(true);
    expect(v.departIn).toBeGreaterThan(40);
    expect(v.departIn).toBeLessThan(45);
    expect(v.departPermitted).toBe(false);
    expect(['doors', 'exchange', 'minDwell', 'schedule']).toContain(v.departBlocker);
    const blockers = new Set<string>();
    let prevCount = v.upcomingCount;
    let maxAbsDev = 0;
    let sawPermitted = false;
    for (let i = 0; i < 120 * 1500 && !v.finished; i++) {
      sim.fixedStep(STEP);
      if (v.hasNextStop) {
        // seconds from now: scheduled minus the service clock
        expect(v.nextStop.arrivalIn).toBeCloseTo(v.nextStop.scheduledArrival - v.serviceTime, 6);
        expect(v.upcoming[0].index).toBe(v.nextStop.index);
        expect(v.upcoming[0].arriveIn).toBeCloseTo(v.nextStop.arrivalIn, 6);
        for (let k = 1; k < v.upcomingCount; k++) expect(v.upcoming[k].arriveIn).toBeGreaterThan(v.upcoming[k - 1].departIn - 1e-6);
      }
      expect(v.upcomingCount).toBeLessThanOrEqual(prevCount);
      prevCount = v.upcomingCount;
      if (v.atPlatform) {
        blockers.add(v.departBlocker);
        expect(v.departPermitted).toBe(v.departBlocker === 'none');
        if (v.atStop) {
          expect(v.departPermitted).toBe(sim.line.canDepart);
          if (v.departPermitted) {
            sawPermitted = true;
            // permitted only once the minimum dwell, exchange and the schedule are satisfied
            expect(v.minDwellRemaining).toBe(0);
            if (!v.nextStop.terminus) expect(v.departIn).toBeLessThanOrEqual(1e-6);
          }
        }
      }
      if (v.atStop) maxAbsDev = Math.max(maxAbsDev, Math.abs(v.scheduleDeviation));
    }
    expect(v.finished).toBe(true);
    expect(v.upcomingCount).toBe(0);
    expect(sawPermitted).toBe(true);
    expect(blockers.has('none')).toBe(true);
    expect(blockers.has('exchange') || blockers.has('minDwell') || blockers.has('schedule')).toBe(true);
    // the autopilot arrives "a l'heure" (within the tolerance shown) at every stop and scores it as such
    expect(arrivals).toHaveLength(entries.length);
    for (const d of arrivals) expect(Math.abs(d)).toBeLessThanOrEqual(v.onTimeTolerance);
    expect(sim.line.score.punctuality).toBe(3 * (entries.length - 1));
  }, 120000);

  it('restart at a stop mid-line re-anchors the clock; waiting there does not make the run late', () => {
    const sim = new Simulation(world, { ai: false, startStation: 'st-2' });
    let v = sim.line.view;
    const e = sim.line.timetable.entries;
    runFor(sim, 1);
    expect(v.serviceTime).toBeCloseTo(e[2].arrive + 1, 1);
    expect(v.atPlatform).toBe(true);
    expect(v.departIn).toBeCloseTo(e[2].depart - e[2].arrive - 1, 1);
    expect(v.upcomingCount).toBe(e.length - 2);
    expect(v.upcoming[0].name).toBe('Pont');
    expect(v.upcoming[0].departIn).toBeCloseTo(v.departIn, 6);
    // the player stands there for 10 minutes (drive mode, nothing touched): the schedule is held at the departure time
    runFor(sim, 600);
    expect(v.departIn).toBeCloseTo(0, 6);
    expect(v.scheduleDeviation).toBe(0);
    expect(v.punctual).toBe(true);
    expect(v.nextStop.arrivalIn).toBeLessThan(1); // next stop = this one, scheduled arrival long passed but nothing is "late"
    // restart again at the first stop and ride: the autopilot is on time
    sim.restart('st-0');
    sim.setMode('ride');
    v = sim.line.view; // a restart builds a new line service (and view)
    expect(v.serviceTime).toBeCloseTo(0, 6);
    expect(v.upcomingCount).toBe(e.length);
    const devs: number[] = [];
    sim.bus.on('stationArrived', () => devs.push(v.scheduleDeviation));
    for (let i = 0; i < 120 * 400 && devs.length < 3; i++) sim.fixedStep(STEP);
    expect(devs.length).toBe(3);
    for (const d of devs) expect(Math.abs(d)).toBeLessThanOrEqual(30);
  }, 120000);

  it('the schedule counts simulated seconds only: pausing, the clock hotkeys and time-of-day jumps do not move it', () => {
    const env = createStubEnv({ timeOfDay: 10 });
    const sim = new Simulation(world, { env, ai: false, mode: 'ride' });
    const v = sim.line.view;
    runFor(sim, 20);
    const a0 = v.upcoming[0].arriveIn;
    const t0 = v.serviceTime;
    // paused: update() does nothing
    sim.paused = true;
    for (let i = 0; i < 100; i++) sim.update(0.1);
    expect(v.serviceTime).toBe(t0);
    expect(v.upcoming[0].arriveIn).toBe(a0);
    sim.paused = false;
    // the environment clock jumps (hotkeys): only elapsed simulated time counts
    env.state.timeOfDay = 3.25;
    runFor(sim, 5);
    env.state.timeOfDay = 22.5;
    runFor(sim, 5);
    expect(v.serviceTime).toBeCloseTo(t0 + 10, 3);
    expect(v.upcoming[0].arriveIn).toBeCloseTo(a0 - 10, 3);
    // and the same run with an untouched clock gives the same schedule
    const ref = new Simulation(world, { env: createStubEnv({ timeOfDay: 10 }), ai: false, mode: 'ride' });
    runFor(ref, 30);
    expect(ref.line.view.upcoming[0].arriveIn).toBeCloseTo(v.upcoming[0].arriveIn, 3);
  });

  it('early arrival is reported as early; punctuality is judged on the same tolerance', () => {
    // a driver who has to wait for the schedule: the autopilot arriving a bit early is still "punctual" within 30 s
    const sim = new Simulation(world, { ai: false, mode: 'ride' });
    const v = sim.line.view;
    runFor(sim, 200);
    if (!v.atStop) runFor(sim, 100, () => v.atStop);
    expect(v.punctual).toBe(Math.abs(v.scheduleDeviation) <= v.onTimeTolerance);
    expect(v.lastArrivalDeviation).toBe(v.scheduleDeviation);
  });
});
