import { describe, expect, it } from 'vitest';
import type { SimEvent, TramControlState } from '../contracts.ts';
import { TramDriver } from '../autopilot/driver.ts';
import { EventBus } from '../events.ts';
import { makeTestWorld } from '../sim/fixtures.ts';
import { createTrackPath } from '../track/path.ts';
import { defaultControls } from '../tram/controls.ts';
import { URBOS_LIEGE } from '../tram/spec.ts';
import { Tram } from '../tram/tram.ts';
import { demandFactor } from './passengers.ts';
import { LineService } from './line-service.ts';
import type { LineServiceOptions } from './line-service.ts';

const DT = 1 / 120;
const ENV = { adhesion: 1, wetness: 0, rain: 0, snow: 0, fog: 0, sunElevation: 0.8 };
const world = makeTestWorld();

function setup(o: { s?: number; seed?: number; tod?: number; powered?: boolean; line?: Partial<LineServiceOptions>; passengers?: number } = {}) {
  const track = createTrackPath(world.tracks[0]);
  const bus = new EventBus();
  const events: SimEvent[] = [];
  bus.onAny((e) => events.push(e));
  const tram = new Tram(URBOS_LIEGE, track, bus, { passengers: o.passengers ?? 60 });
  tram.reset(o.s ?? 150, o.powered ?? true);
  const line = new LineService({ stations: world.stations, track, tram, bus, seed: o.seed ?? 1, ...o.line });
  const driver = new TramDriver(tram, { stops: line.stops, minDwell: 5 });
  const r = {
    track,
    bus,
    events,
    tram,
    line,
    driver,
    tod: o.tod ?? 8,
    t: 0,
    auto(seconds: number, until?: () => boolean) {
      const n = Math.round(seconds / DT);
      for (let i = 0; i < n; i++) {
        driver.mayDepart = line.canDepart;
        tram.step(DT, driver.update(DT, ENV), ENV);
        line.update(DT, r.tod);
        r.t += DT;
        if (until?.()) break;
      }
    },
    manual(seconds: number, c: TramControlState, each?: () => void) {
      const n = Math.round(seconds / DT);
      for (let i = 0; i < n; i++) {
        tram.step(DT, c, ENV);
        line.update(DT, r.tod);
        r.t += DT;
        each?.();
      }
    },
    of<T extends SimEvent['type']>(type: T) {
      return events.filter((e): e is Extract<SimEvent, { type: T }> => e.type === type);
    },
  };
  return r;
}

const manualControls = (over: Partial<TramControlState> = {}): TramControlState => ({
  ...defaultControls(),
  pantographUp: true,
  reverser: 1,
  deadman: true,
  ...over,
});

describe('station sequence', () => {
  const r = setup();
  r.auto(900, () => r.line.view.finished);

  it('keeps a first stop reachable when the tram start is clamped to fit on the track', () => {
    const stations = world.stations.map((station) =>
      station.id === 'st-0'
        ? { ...station, platforms: station.platforms.map((platform) => ({ ...platform, stopS: 3.7 })) }
        : station,
    );
    const start = setup({ s: 3.7, line: { stations } });

    expect(start.tram.state.s).toBeGreaterThan(3.7);
    expect(start.line.currentStop?.id).toBe('st-0');
    start.manual(2, manualControls({ doorRelease: start.line.currentStop!.side }));

    expect(start.line.view.atStop).toBe(true);
    expect(start.of('score').some((event) => event.reason.startsWith('Portes déverrouillées'))).toBe(false);
  });

  it('serves every station of the track and finishes at the terminus', () => {
    expect(r.line.view.finished).toBe(true);
    expect(r.of('stationArrived').map((e) => e.name)).toEqual(['Gare', 'Opéra', 'Pont', 'Saint-Lambert', 'Terminus']);
    expect(r.of('stationDeparted').map((e) => e.stationId)).toEqual(['st-0', 'st-1', 'st-2', 'st-3']);
  });

  it('orders events per station: approach, announcement, arrival, departure, then the next station', () => {
    const idx = (pred: (e: SimEvent) => boolean) => r.events.findIndex(pred);
    for (let i = 1; i < 5; i++) {
      const id = `st-${i}`;
      const a = idx((e) => e.type === 'stationApproach' && e.stationId === id);
      const ann = idx((e) => e.type === 'announcement' && e.text.includes(world.stations[i].name));
      const arr = idx((e) => e.type === 'stationArrived' && e.stationId === id);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(ann).toBeGreaterThan(a);
      expect(arr).toBeGreaterThan(ann);
      if (i < 4) {
        const dep = idx((e) => e.type === 'stationDeparted' && e.stationId === id);
        expect(dep).toBeGreaterThan(arr);
        const next = idx((e) => e.type === 'stationApproach' && e.stationId === `st-${i + 1}`);
        expect(next).toBeGreaterThan(dep);
      }
    }
    const dep0 = idx((e) => e.type === 'stationDeparted' && e.stationId === 'st-0');
    expect(idx((e) => e.type === 'stationArrived' && e.stationId === 'st-0')).toBeLessThan(dep0);
  });

  it('announces "Prochain arrêt : <nom>" and the terminus differently', () => {
    const texts = r.of('announcement').map((e) => e.text);
    expect(texts[0]).toBe('Prochain arrêt : Opéra');
    expect(texts[texts.length - 1]).toMatch(/^Terminus/);
    expect(r.of('announcement').every((e) => e.lang === 'fr')).toBe(true);
  });

  it('reports a small stop error for the autopilot and scores the stops', () => {
    for (const e of r.of('stationArrived')) expect(Math.abs(e.stopError)).toBeLessThan(0.5);
    expect(r.line.score.stops).toBeGreaterThanOrEqual(5 * 5);
    expect(r.line.score.total).toBeGreaterThan(30);
    expect(r.line.score.violations).toBe(0);
    expect(r.of('overspeed')).toHaveLength(0);
    expect(r.of('score').reduce((a, e) => a + e.delta, 0)).toBeCloseTo(r.line.score.total, 6);
  });

  it('announces at a sensible distance before each stop', () => {
    const r2 = setup();
    const dists: number[] = [];
    r2.bus.on('announcement', () => dists.push(r2.line.view.nextStop.distance));
    r2.auto(900, () => r2.line.view.finished);
    expect(dists).toHaveLength(4);
    for (const d of dists) {
      expect(d).toBeLessThanOrEqual(251);
      expect(d).toBeGreaterThan(60);
    }
  });
});

describe('passenger exchange', () => {
  const loads = (seed: number, tod: number) => {
    const r = setup({ seed, tod });
    const series: number[] = [];
    r.auto(900, () => {
      if (Math.round(r.t * 120) % 120 === 0) series.push(r.tram.state.passengers);
      return r.line.view.finished;
    });
    return { series, r };
  };

  it('is deterministic for a given seed and differs between seeds', () => {
    const a = loads(1, 8).series;
    expect(loads(1, 8).series).toEqual(a);
    expect(loads(2, 8).series).not.toEqual(a);
  });

  it('empties the tram at the terminus and keeps the load within capacity', () => {
    const { series, r } = loads(1, 17);
    expect(r.tram.state.passengers).toBe(0);
    expect(Math.max(...series)).toBeLessThanOrEqual(URBOS_LIEGE.maxPassengers);
    expect(Math.max(...series)).toBeGreaterThan(80);
  });

  it('boards many more passengers at the rush hour than at night', () => {
    const boardedTotal = (tod: number) => {
      const r = setup({ tod });
      let b = 0;
      r.bus.on('stationDeparted', () => (b += r.line.view.lastBoarded));
      r.auto(900, () => r.line.view.finished);
      return b;
    };
    expect(demandFactor(8)).toBeGreaterThan(3 * demandFactor(3));
    const peak = boardedTotal(8);
    const night = boardedTotal(3);
    expect(peak).toBeGreaterThan(night * 2);
  });

  it('changes the tram mass as passengers get on and off, and the exchange gates the departure', () => {
    const r = setup({ tod: 8 });
    r.auto(60, () => r.line.view.phase === 'atStation' && r.tram.state.doorsRight.phase === 'open');
    expect(r.line.canDepart).toBe(false);
    expect(r.line.exchanging).toBe(true);
    const m0 = r.tram.totalMass;
    r.auto(60, () => r.line.canDepart);
    expect(r.line.exchanging).toBe(false);
    expect(r.tram.totalMass).not.toBe(m0);
    expect(r.tram.state.passengers).toBe(60 - r.line.view.lastAlighted + r.line.view.lastBoarded);
  });
});

describe('rules', () => {
  it('detects overspeed with tolerance and hysteresis, one event per excursion', () => {
    const track = createTrackPath(world.tracks[0]);
    void track;
    const r = setup({ s: 60 });
    r.tram.setSpeed(0);
    const limit = r.line.profile.limitAt(60); // 50 km/h
    expect(limit).toBeCloseTo(50 / 3.6, 2);
    const hold = (v: number, secs: number) => {
      r.manual(secs, manualControls({ master: 0 }), () => {
        r.tram.setSpeed(v);
        r.tram.state.s = 50;
      });
    };
    hold(limit + 0.6, 2); // within tolerance
    expect(r.of('overspeed')).toHaveLength(0);
    hold(limit + 1.5, 3); // over
    expect(r.of('overspeed')).toHaveLength(1);
    expect(r.of('overspeed')[0].limit).toBeCloseTo(limit, 3);
    expect(r.of('overspeed')[0].speed).toBeGreaterThan(limit + 0.83);
    expect(r.line.view.overspeed).toBe(true);
    hold(limit + 0.5, 3); // still above the limit: no re-arm (hysteresis), no new event
    expect(r.of('overspeed')).toHaveLength(1);
    hold(limit - 1, 1);
    expect(r.line.view.overspeed).toBe(false);
    hold(limit + 1.5, 1); // a new excursion
    expect(r.of('overspeed')).toHaveLength(2);
    expect(r.line.score.rules).toBeLessThan(0);
  });

  it('uses the limit of the most restrictive point of the tram body (tail still in the slow zone)', () => {
    const r = setup({ s: 60 });
    // test track: 15 km/h from s = 270 to 360. With the nose at 365 the tail (45 m back) is still inside it.
    r.tram.state.s = 365;
    r.line.update(DT, 8);
    expect(r.line.view.speedLimit).toBeCloseTo(15 / 3.6, 2);
    r.tram.state.s = 360 + 46;
    r.line.update(DT, 8);
    expect(r.line.view.speedLimit).toBeGreaterThan(40 / 3.6);
  });

  it('flags the wrong door side and does not count the stop until the right side is released', () => {
    const r = setup({ s: 760, powered: true }); // Pont: platform on the left
    r.manual(1, manualControls({ master: -0.3 }));
    r.manual(6, manualControls({ master: -0.3, doorRelease: 'right' }));
    expect(r.of('score').some((e) => e.reason.includes('mauvais côté'))).toBe(true);
    expect(r.of('stationArrived')).toHaveLength(0);
    r.manual(30, manualControls({ master: -0.3, doorRelease: 'both' }));
    expect(r.of('stationArrived')).toHaveLength(1);
    expect(r.of('score').filter((e) => e.reason.includes('mauvais côté'))).toHaveLength(1);
  });

  it('detects a missed stop, penalises it and moves on to the next station', () => {
    const r = setup({ s: 300 });
    r.tram.setSpeed(8);
    r.manual(26, manualControls({ master: 0.12 })); // rolls through Opéra (470) without stopping
    expect(r.of('stationArrived')).toHaveLength(0);
    const missed = r.of('score').filter((e) => e.reason.startsWith('Arrêt manqué'));
    expect(missed).toHaveLength(1);
    expect(missed[0].delta).toBe(-10);
    expect(r.line.view.nextStop.name).toBe('Pont');
    expect(r.line.score.stopsMissed).toBe(1);
  });

  it('penalises releasing the doors away from a platform', () => {
    const r = setup({ s: 600 });
    r.manual(1, manualControls({ master: -0.3 }));
    r.manual(4, manualControls({ master: -0.3, doorRelease: 'left' }));
    expect(r.of('score').filter((e) => e.reason.includes('hors quai'))).toHaveLength(1);
  });

  it('penalises a signal passed at danger reported on the bus, an emergency brake and the penalty brake', () => {
    const r = setup({ s: 600 });
    r.bus.emit({ type: 'signalPassedAtDanger', signalId: 'x' });
    expect(r.line.score.rules).toBe(-20);
    r.tram.setSpeed(8);
    r.manual(1, manualControls({ emergency: true }));
    expect(r.line.score.rules).toBe(-25);
    expect(r.line.score.violations).toBe(2);
  });
});

describe('pantograph rule', () => {
  const penalties = (r: ReturnType<typeof setup>) => r.of('score').filter((e) => e.reason.includes('Pantographe'));

  it('penalises a pantograph raised outside the wire once per episode, not a correctly managed one', () => {
    // main-out: no wire before s = 330; the tram stands at s = 150 on battery
    const r = setup({ s: 150, powered: true });
    expect(r.tram.state.pantograph).toBe(1); // reset(150, powered) puts the arm up: no wire
    expect(r.tram.pantographOffWire).toBe(true);
    r.manual(6, manualControls({ pantographUp: true }));
    expect(penalties(r)).toHaveLength(1);
    expect(penalties(r)[0].delta).toBeLessThan(0);
    expect(r.line.score.rules).toBeLessThan(0);
    r.manual(10, manualControls({ pantographUp: true }));
    expect(penalties(r)).toHaveLength(1); // still the same episode
    r.manual(4, manualControls({ pantographUp: false }));
    expect(r.tram.pantographOffWire).toBe(false);
    r.manual(6, manualControls({ pantographUp: true })); // raises it again off the wire: a new episode
    expect(penalties(r)).toHaveLength(2);
  });

  it('a brief raise does not count, and the autopilot never earns the penalty over the whole line', () => {
    const r = setup({ s: 150, powered: false });
    r.manual(2, manualControls({ pantographUp: true })); // still rising
    r.manual(1, manualControls({ pantographUp: false }));
    expect(penalties(r)).toHaveLength(0);
    const q = setup({ s: 150, powered: false });
    q.auto(900, () => q.line.view.finished);
    expect(penalties(q)).toHaveLength(0);
    expect(q.line.score.violations).toBe(0);
  });
});

describe('HUD view and timetable', () => {
  it('exposes next stop distance, limits and schedule deviation', () => {
    const r = setup();
    r.auto(2); // standing at Gare
    expect(r.line.view.hasNextStop).toBe(true);
    expect(r.line.view.nextStop.name).toBe('Gare');
    r.auto(200, () => r.line.view.nextStop.index === 1 && r.tram.state.s > 200);
    const v = r.line.view;
    expect(v.nextStop.name).toBe('Opéra');
    expect(v.nextStop.distance).toBeCloseTo(470 - r.tram.state.s, 3);
    expect(v.nextStop.scheduledArrival).toBeGreaterThan(40);
    expect(v.speedLimit).toBeCloseTo(70 / 3.6, 2);
    // the slow zone starts at s = 270
    expect(v.nextLimitSpeed).toBeCloseTo(15 / 3.6, 2);
    expect(v.nextLimitDistance).toBeCloseTo(270 - r.tram.state.s, 0);
    expect(Math.abs(v.scheduleDeviation)).toBeLessThan(40);
  });

  it('schedule deviation grows when the tram is held back, but waiting at the service start does not make the run late', () => {
    const r = setup();
    // standing at the first stop: the clock is anchored to the first departure, nothing to be late for
    r.manual(120, manualControls({ master: -0.2 }));
    expect(r.line.view.scheduleDeviation).toBe(0);
    expect(r.line.view.departIn).toBeCloseTo(0, 6);
    // once under way, being held back makes it late
    const r2 = setup();
    r2.auto(120, () => r2.tram.state.s > 260 && r2.tram.state.v > 5);
    expect(r2.tram.state.s).toBeGreaterThan(260);
    r2.manual(120, manualControls({ master: -0.2 }));
    expect(r2.line.view.scheduleDeviation).toBeGreaterThan(60);
    expect(r2.line.view.punctual).toBe(false);
  });

  it('timetable: realistic, strictly increasing run times', () => {
    const r = setup();
    const e = r.line.timetable.entries;
    expect(e).toHaveLength(5);
    for (let i = 1; i < e.length; i++) {
      expect(e[i].arrive).toBeGreaterThan(e[i - 1].depart);
      const leg = r.line.stops[i].s - r.line.stops[i - 1].s;
      const t = e[i].arrive - e[i - 1].depart;
      expect(t).toBeGreaterThan(leg / (70 / 3.6)); // slower than flat out
      expect(t).toBeLessThan(leg / 2.5); // faster than 9 km/h average
      expect(e[i].depart - e[i].arrive).toBeGreaterThanOrEqual(i < 4 ? 20 : 0);
    }
  });

  it('the autopilot keeps the timetable (within a minute) on the whole run', () => {
    const r = setup();
    let worst = 0;
    r.auto(900, () => {
      worst = Math.max(worst, Math.abs(r.line.view.scheduleDeviation));
      return r.line.view.finished;
    });
    expect(worst).toBeLessThan(60);
  });

  it('reset repositions the service on the nearest stop ahead', () => {
    const r = setup();
    r.auto(100);
    r.tram.reset(1050, true);
    r.line.reset();
    expect(r.line.view.nextStop.name).toBe('Saint-Lambert');
    expect(r.line.score.total).toBe(0);
    expect(r.line.view.finished).toBe(false);
  });
});
