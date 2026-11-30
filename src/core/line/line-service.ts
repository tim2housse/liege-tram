/**
 * LineService: follows ONE tram along ONE track and produces what a passenger service involves.
 *
 * Events (on the bus given at construction): stationApproach + announcement, stationArrived, stationDeparted,
 * overspeed, score. Per station the order is always
 *   [score: missedStop] | stationApproach, announcement -> stationArrived -> (score...) -> stationDeparted.
 *
 * Conventions
 *  - `stopError` = nose position minus stop point, metres: positive = overran the mark, negative = stopped short.
 *  - A stop counts as "at the platform" when the nose is within [-ARRIVE_BEFORE, +ARRIVE_AFTER] of the stop point,
 *    the tram is at standstill and the platform-side doors have been released. Passing the window without that is a
 *    missed stop.
 *  - Speed limit: see `SpeedProfile` (nose enters => applies, tail leaves => stops applying).
 *
 * `update(dt, timeOfDay)` is allocation-free except for emitted events. `view` is a preallocated read-only object
 * updated in place for the HUD.
 *
 * Schedule (what the driver is shown)
 *  - The timetable (`Timetable`) is a list of offsets, in seconds, on the SERVICE CLOCK `t`. `t` only advances by the
 *    simulation's own `dt`: pausing the simulation, changing the time of day or the clock speed of the environment never
 *    moves a scheduled time relative to "now". Everything in `view` is therefore expressed as "seconds from now"
 *    (scheduled time minus `t`) or as a deviation in seconds: nothing depends on the wall clock or on `timeOfDay`.
 *  - Re-anchoring: when the service (re)starts with the tram standing at a platform, the service clock is set to that stop's
 *    scheduled arrival and is held at its scheduled departure until the tram has left once ("service start"): standing
 *    there for minutes (menu, doors, passengers) does not make the whole run late. Starting between stops sets the clock
 *    to what the timetable expects at that position.
 *  - Punctuality: arriving within +-`PUNCTUAL_TOLERANCE` s of the shown arrival time is "a l'heure" (the same numbers drive
 *    `view.punctual`, the score and the HUD).
 */
import type { IEventBus, ITrackPath } from '../contracts.ts';
import type { Tram } from '../tram/tram.ts';
import { mulberry32 } from '../tram/ride.ts';
import { exchangeDuration, exchangeVolumes, hashSeed } from './passengers.ts';
import { SpeedProfile } from './speedProfile.ts';
import { collectStops } from './stops.ts';
import type { LineStop } from './stops.ts';
import { Timetable } from './timetable.ts';
import type { TimetableOptions } from './timetable.ts';
import type { StationData } from '../../world/schema.ts';

export const ARRIVE_BEFORE = 25;
export const ARRIVE_AFTER = 8;
/** Overspeed trips above limit + this (m/s), and re-arms below limit + OVERSPEED_OFF. */
export const OVERSPEED_ON = 0.83;
export const OVERSPEED_OFF = 0.1;
/** Seconds a raised pantograph may stay under no wire before it is penalised. */
export const OFF_WIRE_GRACE = 1.5;
/** Arriving within this many seconds of the scheduled time (early or late) is on time. */
export const PUNCTUAL_TOLERANCE = 30;

export type LinePhase = 'running' | 'approaching' | 'atStation' | 'finished';

export interface StopView {
  id: string;
  name: string;
  index: number;
  /** Metres from the nose to the stop point (negative once passed). */
  distance: number;
  side: 'left' | 'right';
  terminus: boolean;
  /** Scheduled arrival, seconds on the service clock (`LineView.serviceTime`); prefer `arrivalIn`. */
  scheduledArrival: number;
  /** Scheduled arrival minus now, seconds: > 0 still to come, < 0 the scheduled time has passed. */
  arrivalIn: number;
}

/** One row of the timetable panel: a stop of the run that is not behind the tram yet (or the one it stands at). */
export interface UpcomingStop {
  id: string;
  name: string;
  index: number;
  terminus: boolean;
  /** Scheduled arrival minus now, seconds (negative: the tram should already be there). */
  arriveIn: number;
  /** Scheduled departure minus now, seconds (negative: overdue). For the terminus equal to `arriveIn`. */
  departIn: number;
  /** True for the first row when the tram stands at this stop (`LineView.atStop`). */
  current: boolean;
}

/** Why departure is not allowed yet (first applicable, in this order). */
export type DepartBlocker = 'none' | 'doors' | 'exchange' | 'minDwell' | 'schedule';

export interface ScoreState {
  total: number;
  punctuality: number;
  stops: number;
  comfort: number;
  rules: number;
  /** Counters. */
  stopsServed: number;
  stopsMissed: number;
  overspeeds: number;
  violations: number;
}

export interface LineView {
  phase: LinePhase;
  hasNextStop: boolean;
  nextStop: StopView;
  /** The stop the tram is standing at, when phase = 'atStation'. */
  atStop: boolean;
  /** Line speed limit applying to the tram now, m/s. */
  speedLimit: number;
  /** Next change of the limit ahead; `nextLimitDistance` is Infinity when there is none within 800 m. */
  nextLimitSpeed: number;
  nextLimitDistance: number;
  /**
   * Seconds, positive = late, negative = early. Standing at a stop: the deviation at which the tram arrived (or, after the
   * doors closed and it started moving, at which it left). Running: actual service time minus the time the timetable
   * expects at the tram's present position (a continuous value, shown as "en retard / en avance").
   */
  scheduleDeviation: number;
  /** Deviation of the last arrival at a stop, seconds (positive = late); 0 before the first arrival of the run. */
  lastArrivalDeviation: number;
  /** True when |scheduleDeviation| <= `onTimeTolerance`: what the HUD calls "a l'heure" and the score rewards. */
  punctual: boolean;
  /** Tolerance for `punctual`, seconds (= PUNCTUAL_TOLERANCE). */
  onTimeTolerance: number;
  /** Seconds on the service clock (advances with simulated time only; re-anchored on restart). */
  serviceTime: number;
  /**
   * True while the nose is within the platform window of the next stop ([-8 m, +25 m] of the stop point) and the tram is
   * (almost) at standstill: the "departure" fields below apply. `atStop` (doors released, tram registered as arrived) implies it.
   */
  atPlatform: boolean;
  /**
   * Scheduled departure of the stop the tram stands at, minus now, seconds. Negative once overdue. 0 unless `atPlatform`.
   * At service start it counts down from the first allowance (then stays at 0: the clock is held, see the header).
   */
  departIn: number;
  /** Seconds the doors must still stay open at least (minimum dwell), 0 when satisfied or not at a stop. */
  minDwellRemaining: number;
  /**
   * May the tram leave now? Only meaningful while `atPlatform`; true otherwise. Equals `LineService.canDepart` once the
   * tram has arrived; before that it only checks the schedule and says 'doors' (release the platform-side doors first).
   */
  departPermitted: boolean;
  /** First reason why `departPermitted` is false ('none' when it is true). */
  departBlocker: DepartBlocker;
  /** Remaining stops of the run, nearest first, `upcomingCount` valid rows (preallocated, updated in place). */
  upcoming: UpcomingStop[];
  upcomingCount: number;
  overspeed: boolean;
  /** Estimated seconds until the passenger exchange is complete while at a station. */
  exchangeRemaining: number;
  /** Passengers who got off / on at the last station. */
  lastAlighted: number;
  lastBoarded: number;
  finished: boolean;
}

export interface LineServiceOptions {
  stations: readonly StationData[];
  track: ITrackPath;
  tram: Tram;
  bus: IEventBus;
  seed?: number;
  /** Enforce the timetable: `canDepart` is false until the scheduled departure time. Default true. */
  holdForSchedule?: boolean;
  /** Minimum time the doors stay open, s. */
  minOpenTime?: number;
  timetable?: Partial<TimetableOptions>;
  /** Emit announcements (set false for silent AI trams that share a bus). Default true. */
  announce?: boolean;
}

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);
const isOpenish = (p: string) => p === 'released' || p === 'opening' || p === 'open' || p === 'warning';

export class LineService {
  readonly stops: LineStop[];
  readonly timetable: Timetable;
  readonly profile: SpeedProfile;
  readonly score: ScoreState;
  readonly view: LineView;
  readonly track: ITrackPath;

  private readonly tram: Tram;
  private readonly bus: IEventBus;
  private readonly seed: number;
  private readonly holdForSchedule: boolean;
  private readonly minOpenTime: number;
  private readonly announce: boolean;
  private readonly unsubscribe: () => void;

  private t = 0;
  private idx = 0;
  private atStation = false;
  private announced = false;
  private visit = 0;
  private finished = false;
  private arrivalDev = 0;
  private lastArrDev = 0;
  /** Service start: the clock is held at the scheduled departure of the stop the run started at until the first departure. */
  private anchored = false;
  /** Departure forced by a supervisor (AI watchdog): the exchange is over and the schedule is waived for this visit. */
  private waived = false;
  // exchange
  private exchStarted = false;
  private exchDone = false;
  private exchTimer = 0;
  private exchDuration = 0;
  private alightTotal = 0;
  private boardTotal = 0;
  private load0 = 0;
  private alightedNow = 0;
  private boardedNow = 0;
  private openTimer = 0;
  private wrongSideFlag = false;
  private offPlatformFlag = false;
  // rules
  private offWireTime = 0;
  private offWirePenalised = false;
  private over = false;
  private overLast = 0;
  private overT = -1e9;
  private prevEmergency = false;
  private prevVigilance = 0;
  // comfort (per leg)
  private movingTime = 0;
  private harshTime = 0;
  private limitScanT = 0;

  constructor(o: LineServiceOptions) {
    this.track = o.track;
    this.tram = o.tram;
    this.bus = o.bus;
    this.seed = o.seed ?? 1;
    this.holdForSchedule = o.holdForSchedule ?? true;
    this.minOpenTime = o.minOpenTime ?? 8;
    this.announce = o.announce ?? true;
    const minNoseS = Math.max(0, ...o.tram.spec.bogieOffsets);
    this.stops = collectStops(o.stations, o.track.id, minNoseS);
    const bodyLength = o.tram.spec.moduleLengths.reduce((a, b) => a + b, 0);
    this.profile = SpeedProfile.of(o.track, bodyLength);
    this.timetable = new Timetable(this.stops, o.track, { bodyLength, ...o.timetable });
    this.score = { total: 0, punctuality: 0, stops: 0, comfort: 0, rules: 0, stopsServed: 0, stopsMissed: 0, overspeeds: 0, violations: 0 };
    const sv = (): StopView => ({ id: '', name: '', index: -1, distance: Infinity, side: 'right', terminus: false, scheduledArrival: 0, arrivalIn: 0 });
    const upcoming: UpcomingStop[] = this.stops.map((st) => ({ id: st.id, name: st.name, index: st.index, terminus: st.terminal, arriveIn: 0, departIn: 0, current: false }));
    this.view = {
      phase: 'running',
      hasNextStop: false,
      nextStop: sv(),
      atStop: false,
      speedLimit: 0,
      nextLimitSpeed: 0,
      nextLimitDistance: Infinity,
      scheduleDeviation: 0,
      lastArrivalDeviation: 0,
      punctual: true,
      onTimeTolerance: PUNCTUAL_TOLERANCE,
      serviceTime: 0,
      atPlatform: false,
      departIn: 0,
      minDwellRemaining: 0,
      departPermitted: true,
      departBlocker: 'none',
      upcoming,
      upcomingCount: 0,
      overspeed: false,
      exchangeRemaining: 0,
      lastAlighted: 0,
      lastBoarded: 0,
      finished: false,
    };
    this.unsubscribe = o.bus.on('signalPassedAtDanger', () => this.penalise('rules', -20, 'Signal franchi à l\'arrêt'));
    this.reset();
  }

  dispose(): void {
    this.unsubscribe();
  }

  /** The stop currently served or next to serve, or undefined past the last one. */
  get currentStop(): LineStop | undefined {
    return this.stops[this.idx];
  }

  get stopIndex(): number {
    return this.idx;
  }

  /** True once the passenger exchange is over and the schedule (if enforced) allows leaving. */
  get canDepart(): boolean {
    if (!this.atStation) return true;
    if (!this.exchDone) return false;
    if (this.openTimer < this.minOpenTime) return false;
    if (this.holdForSchedule && !this.waived && this.t < this.timetable.entries[this.idx].depart) return false;
    return true;
  }

  /**
   * Supervisor override (AI watchdog, never the player): end the passenger exchange and waive the schedule for the visit in
   * progress so that the tram can leave.
   */
  forceDeparture(): void {
    if (!this.atStation) return;
    this.exchStarted = true;
    this.exchDone = true;
    this.waived = true;
    if (this.openTimer < this.minOpenTime) this.openTimer = this.minOpenTime;
  }

  /** Doors must stay open: passengers are still getting on or off. */
  get exchanging(): boolean {
    return this.atStation && !this.exchDone;
  }

  /** Restart the service (after the tram was teleported or the simulation restarted). */
  reset(): void {
    this.t = 0;
    this.finished = false;
    this.atStation = false;
    this.announced = false;
    this.visit = 0;
    this.exchStarted = false;
    this.exchDone = false;
    this.exchTimer = 0;
    this.openTimer = 0;
    this.wrongSideFlag = false;
    this.offPlatformFlag = false;
    this.over = false;
    this.overT = -1e9;
    this.movingTime = 0;
    this.harshTime = 0;
    this.limitScanT = 0;
    this.arrivalDev = 0;
    this.lastArrDev = 0;
    this.anchored = false;
    this.waived = false;
    const st = this.tram.state;
    this.prevEmergency = st.emergencyApplied;
    this.prevVigilance = st.vigilance;
    this.offWireTime = 0;
    this.offWirePenalised = false;
    const sc = this.score;
    sc.total = sc.punctuality = sc.stops = sc.comfort = sc.rules = 0;
    sc.stopsServed = sc.stopsMissed = sc.overspeeds = sc.violations = 0;
    this.idx = 0;
    while (this.idx < this.stops.length && this.stops[this.idx].s < st.s - ARRIVE_AFTER) this.idx++;
    // Standing at a platform at start: no approach announcement for it.
    if (this.idx < this.stops.length && Math.abs(this.stops[this.idx].s - st.s) <= ARRIVE_BEFORE) this.announced = true;
    this.finished = this.idx >= this.stops.length;
    // Service clock: standing at a platform = on time for that stop; otherwise on time for the position.
    if (!this.finished) {
      if (this.announced) {
        this.t = this.timetable.entries[this.idx].arrive;
        this.anchored = true;
      } else if (this.idx > 0) this.t = this.timetable.expectedTime(this.idx, st.s);
    }
    this.view.lastAlighted = this.view.lastBoarded = 0;
    this.refreshView(0, true);
  }

  /** Apply a score delta from outside (collision, ...). */
  penalise(kind: 'rules' | 'comfort' | 'stops' | 'punctuality', delta: number, reason: string): void {
    if (delta === 0) return;
    this.score[kind] += delta;
    this.score.total += delta;
    if (delta < 0 && kind === 'rules') this.score.violations++;
    this.bus.emit({ type: 'score', reason, delta });
  }

  update(dt: number, timeOfDay: number): void {
    if (!(dt > 0)) return;
    this.t += dt;
    if (this.anchored) {
      const hold = this.timetable.entries[this.idx]?.depart;
      if (hold !== undefined && this.t > hold) this.t = hold;
    }
    const st = this.tram.state;
    this.checkRules(dt);
    if (!this.finished) this.station(dt, timeOfDay);
    this.refreshView(dt, false);
    void st;
  }

  // ─────────────────────────────────────────────────────────────────────────

  private checkRules(dt: number): void {
    const st = this.tram.state;
    const av = Math.abs(st.v);
    // overspeed with tolerance and hysteresis
    const lim = this.profile.limitAt(st.s);
    const excess = st.v - lim;
    if (!this.over) {
      if (excess > OVERSPEED_ON) {
        this.over = true;
        this.overLast = excess;
        this.overT = this.t;
        this.score.overspeeds++;
        this.bus.emit({ type: 'overspeed', limit: lim, speed: st.v });
        const kmh = excess * 3.6;
        this.penalise('rules', -Math.min(10, 2 + 0.5 * kmh), `Excès de vitesse (${Math.round(st.v * 3.6)} km/h pour ${Math.round(lim * 3.6)})`);
      }
    } else if (excess < OVERSPEED_OFF) {
      this.over = false;
    } else if (excess > this.overLast + 0.55 && this.t - this.overT > 3) {
      this.overLast = excess;
      this.overT = this.t;
      this.bus.emit({ type: 'overspeed', limit: lim, speed: st.v });
      this.penalise('rules', -1, 'Excès de vitesse aggravé');
    }
    // emergency brake / vigilance penalty (rising edges)
    if (st.emergencyApplied && !this.prevEmergency) this.penalise('rules', -5, 'Freinage d\'urgence');
    this.prevEmergency = st.emergencyApplied;
    if (st.vigilance === 2 && this.prevVigilance !== 2) this.penalise('rules', -5, 'Veille automatique : freinage de pénalité');
    this.prevVigilance = st.vigilance;
    // pantograph raised with no wire above it (catenary-free section, or run off the end of the wire)
    if (this.tram.pantographOffWire) {
      this.offWireTime += dt;
      if (this.offWireTime >= OFF_WIRE_GRACE && !this.offWirePenalised) {
        this.offWirePenalised = true;
        this.penalise('rules', -3, 'Pantographe levé hors caténaire');
      }
    } else {
      this.offWireTime = 0;
      this.offWirePenalised = false;
    }
    // comfort accounting while moving
    if (av > 1) {
      this.movingTime += dt;
      if (Math.abs(st.jerk) > 1.6 || Math.abs(st.a) > 1.45) this.harshTime += dt;
    }
  }

  private station(dt: number, timeOfDay: number): void {
    const tram = this.tram;
    const st = tram.state;
    const stop = this.stops[this.idx];
    const dist = stop.s - st.s;
    const av = Math.abs(st.v);
    const sideDoors = stop.side === 'left' ? st.doorsLeft : st.doorsRight;
    const otherDoors = stop.side === 'left' ? st.doorsRight : st.doorsLeft;

    if (!this.atStation) {
      const leg = this.idx > 0 ? stop.s - this.stops[this.idx - 1].s : 400;
      const annDist = Math.min(250, 0.75 * leg);
      if (!this.announced && dist <= annDist) this.emitApproach(stop);
      const inWindow = dist <= ARRIVE_BEFORE && dist >= -ARRIVE_AFTER;
      if (!isOpenish(otherDoors.phase)) this.wrongSideFlag = false;
      else if (av < 0.1 && inWindow && !this.wrongSideFlag) {
        this.wrongSideFlag = true;
        this.penalise('rules', -5, 'Portes déverrouillées du mauvais côté');
      }
      if (av < 0.05 && inWindow && isOpenish(sideDoors.phase) && sideDoors.phase !== 'warning') {
        this.arrive(stop, timeOfDay);
      } else if (dist < -ARRIVE_AFTER) {
        this.missed(stop);
      } else if (av < 0.1 && (isOpenish(st.doorsLeft.phase) || isOpenish(st.doorsRight.phase))) {
        // doors released away from any platform window
        if (!this.offPlatformFlag && !this.atAnyPlatform(st.s)) {
          this.offPlatformFlag = true;
          this.penalise('rules', -3, 'Portes déverrouillées hors quai');
        }
      }
      if (!isOpenish(st.doorsLeft.phase) && !isOpenish(st.doorsRight.phase)) this.offPlatformFlag = false;
      return;
    }

    // ── at the platform ──
    if (!isOpenish(otherDoors.phase)) this.wrongSideFlag = false;
    else if (!this.wrongSideFlag) {
      this.wrongSideFlag = true;
      this.penalise('rules', -5, 'Portes déverrouillées du mauvais côté');
    }
    if (sideDoors.phase === 'open' || (sideDoors.phase === 'opening' && sideDoors.open > 0.6)) {
      this.openTimer += dt;
      if (!this.exchStarted) this.startExchange(stop, timeOfDay);
      if (!this.exchDone) this.advanceExchange(dt);
    }
    this.view.exchangeRemaining = this.exchStarted && !this.exchDone ? Math.max(0, this.exchDuration - this.exchTimer) : 0;
    // terminus: service is over once everybody is out and the doors are shut again
    if (stop.terminal && this.exchDone && st.doorsLocked) {
      this.finished = true;
      this.atStation = false;
      this.idx++;
      return;
    }
    // departure: moving away with doors locked
    if (av > 0.3 || st.s - stop.s > ARRIVE_AFTER) this.depart(stop);
  }

  private emitApproach(stop: LineStop): void {
    this.announced = true;
    this.bus.emit({ type: 'stationApproach', stationId: stop.id, name: stop.name });
    if (this.announce) {
      const text = stop.terminal ? `Terminus : ${stop.name}. Tous les voyageurs descendent.` : `Prochain arrêt : ${stop.name}`;
      this.bus.emit({ type: 'announcement', text, lang: 'fr' });
    }
  }

  private atAnyPlatform(s: number): boolean {
    for (let i = 0; i < this.stops.length; i++) {
      const d = this.stops[i].s - s;
      if (d <= ARRIVE_BEFORE && d >= -ARRIVE_AFTER) return true;
    }
    return false;
  }

  private arrive(stop: LineStop, _timeOfDay: number): void {
    const st = this.tram.state;
    if (!this.announced) this.emitApproach(stop);
    this.atStation = true;
    this.visit++;
    this.exchStarted = false;
    this.exchDone = false;
    this.exchTimer = 0;
    this.openTimer = 0;
    this.waived = false;
    const err = st.s - stop.s;
    this.bus.emit({ type: 'stationArrived', stationId: stop.id, name: stop.name, stopError: err });
    this.score.stopsServed++;
    // stop accuracy
    const ae = Math.abs(err);
    const stopScore = ae <= 0.5 ? 5 : ae <= 1 ? 3 : ae <= 2 ? 1 : ae <= 5 ? 0 : -2;
    this.penalise('stops', stopScore, ae <= 0.5 ? 'Arrêt précis' : ae <= 5 ? `Arrêt à ${err >= 0 ? '+' : ''}${err.toFixed(1)} m` : `Arrêt mal placé (${err.toFixed(1)} m)`);
    // punctuality (the stop the run started at is the start of service: nothing to be late for)
    const entry = this.timetable.entries[this.idx];
    this.arrivalDev = this.anchored ? 0 : this.t - entry.arrive;
    this.lastArrDev = this.arrivalDev;
    if (!stop.first && !this.anchored) {
      const d = this.arrivalDev;
      const ad = Math.abs(d);
      const p = ad <= PUNCTUAL_TOLERANCE ? 3 : d < 0 ? 1 : d <= 90 ? 1 : d <= 180 ? -1 : -3;
      this.penalise('punctuality', p, ad <= PUNCTUAL_TOLERANCE ? 'Ponctualité' : d < 0 ? `En avance de ${Math.round(-d)} s` : `Retard de ${Math.round(d)} s`);
      // comfort over the leg just run
      if (this.movingTime > 5) {
        const frac = this.harshTime / this.movingTime;
        const c = Math.round(clamp(3 - 25 * frac, -5, 3));
        this.penalise('comfort', c, c >= 2 ? 'Conduite souple' : c < 0 ? 'Conduite brusque' : 'Confort');
      }
    }
    this.movingTime = 0;
    this.harshTime = 0;
  }

  private missed(stop: LineStop): void {
    this.score.stopsMissed++;
    this.penalise('stops', -10, `Arrêt manqué : ${stop.name}`);
    this.advance();
  }

  private depart(stop: LineStop): void {
    this.bus.emit({ type: 'stationDeparted', stationId: stop.id });
    const entry = this.timetable.entries[this.idx];
    if (this.t < entry.depart - 3 && !stop.terminal && !this.waived) this.penalise('rules', -2, 'Départ avant l\'heure');
    this.arrivalDev = this.anchored ? 0 : this.t - entry.depart;
    this.anchored = false;
    this.waived = false;
    this.atStation = false;
    this.exchStarted = false;
    this.view.exchangeRemaining = 0;
    this.advance();
  }

  private advance(): void {
    this.idx++;
    this.anchored = false;
    this.announced = false;
    this.atStation = false;
    this.offPlatformFlag = false;
    if (this.idx >= this.stops.length) this.finished = true;
  }

  // ── passenger exchange ──

  private startExchange(stop: LineStop, timeOfDay: number): void {
    const tram = this.tram;
    this.exchStarted = true;
    const rng = mulberry32(hashSeed(this.seed, stop.index, this.visit, Math.floor(timeOfDay * 4)));
    const ex = exchangeVolumes(rng, {
      load: tram.state.passengers,
      capacity: tram.spec.maxPassengers,
      importance: stop.importance,
      timeOfDay,
      terminal: stop.terminal,
      first: stop.first,
    });
    this.alightTotal = ex.alight;
    this.boardTotal = ex.board;
    this.load0 = tram.state.passengers;
    this.alightedNow = 0;
    this.boardedNow = 0;
    this.exchDuration = exchangeDuration(ex.alight, ex.board, tram.spec.doorsPerSide);
    this.exchTimer = 0;
    this.view.lastAlighted = ex.alight;
    this.view.lastBoarded = ex.board;
    if (ex.alight + ex.board === 0) this.exchDone = true;
  }

  private advanceExchange(dt: number): void {
    this.exchTimer += dt;
    const p = clamp(this.exchTimer / this.exchDuration, 0, 1);
    // alighting first (0..65 %), boarding overlaps from 25 % to 100 %
    const pa = clamp(p / 0.65, 0, 1);
    const pb = clamp((p - 0.25) / 0.75, 0, 1);
    const a = Math.floor(this.alightTotal * pa + 1e-9);
    const b = Math.floor(this.boardTotal * pb + 1e-9);
    if (a !== this.alightedNow || b !== this.boardedNow) {
      this.alightedNow = a;
      this.boardedNow = b;
      this.tram.setPassengers(this.load0 - a + b);
    }
    if (p >= 1) {
      this.exchDone = true;
      this.tram.setPassengers(this.load0 - this.alightTotal + this.boardTotal);
    }
  }

  /** Departure and timetable fields of the view (see `LineView`). */
  private refreshSchedule(): void {
    const v = this.view;
    const entries = this.timetable.entries;
    const t = this.t;
    const stop = this.stops[this.idx];
    const live = stop !== undefined && !this.finished;
    // timetable panel
    let n = 0;
    if (live) {
      for (let i = this.idx; i < this.stops.length; i++, n++) {
        const row = v.upcoming[n];
        const sp = this.stops[i];
        row.id = sp.id;
        row.name = sp.name;
        row.index = sp.index;
        row.terminus = sp.terminal;
        row.arriveIn = entries[i].arrive - t;
        row.departIn = entries[i].depart - t;
        row.current = n === 0 && this.atStation;
      }
    }
    v.upcomingCount = n;
    if (!live) {
      v.atPlatform = false;
      v.departIn = 0;
      v.minDwellRemaining = 0;
      v.departPermitted = true;
      v.departBlocker = 'none';
      return;
    }
    const st = this.tram.state;
    const dist = stop.s - st.s;
    const atPlatform = this.atStation || (dist <= ARRIVE_BEFORE && dist >= -ARRIVE_AFTER && Math.abs(st.v) < 0.5);
    v.atPlatform = atPlatform;
    if (!atPlatform) {
      v.departIn = 0;
      v.minDwellRemaining = 0;
      v.departPermitted = true;
      v.departBlocker = 'none';
      return;
    }
    const e = entries[this.idx];
    v.departIn = e.depart - t;
    v.minDwellRemaining = this.atStation ? Math.max(0, this.minOpenTime - this.openTimer) : 0;
    const scheduleOk = !this.holdForSchedule || this.waived || t >= e.depart;
    let blocker: DepartBlocker = 'none';
    if (!this.atStation) blocker = 'doors';
    else if (!this.exchStarted) blocker = 'doors';
    else if (!this.exchDone) blocker = 'exchange';
    else if (this.openTimer < this.minOpenTime) blocker = 'minDwell';
    else if (!scheduleOk) blocker = 'schedule';
    if (blocker === 'none' && !this.atStation && !scheduleOk) blocker = 'schedule';
    v.departBlocker = blocker;
    v.departPermitted = blocker === 'none';
  }

  // ── HUD view ──

  private refreshView(dt: number, force: boolean): void {
    const v = this.view;
    const st = this.tram.state;
    v.serviceTime = this.t;
    v.finished = this.finished;
    v.overspeed = this.over;
    v.speedLimit = this.profile.limitAt(st.s);
    v.atStop = this.atStation;
    const stop = this.stops[this.idx];
    v.hasNextStop = stop !== undefined && !this.finished;
    if (v.hasNextStop) {
      const n = v.nextStop;
      n.id = stop.id;
      n.name = stop.name;
      n.index = stop.index;
      n.distance = stop.s - st.s;
      n.side = stop.side;
      n.terminus = stop.terminal;
      n.scheduledArrival = this.timetable.entries[this.idx].arrive;
      n.arrivalIn = n.scheduledArrival - this.t;
    }
    v.phase = this.finished ? 'finished' : this.atStation ? 'atStation' : v.hasNextStop && v.nextStop.distance < 150 ? 'approaching' : 'running';
    // schedule deviation
    if (this.atStation) v.scheduleDeviation = this.arrivalDev;
    else if (this.anchored) v.scheduleDeviation = 0; // service start: the clock is held at the first departure
    else if (v.hasNextStop && this.idx > 0) v.scheduleDeviation = this.t - this.timetable.expectedTime(this.idx, st.s);
    else if (this.idx === 0) v.scheduleDeviation = this.anchored ? 0 : Math.max(0, this.t - this.timetable.entries[0].depart);
    v.lastArrivalDeviation = this.lastArrDev;
    v.punctual = Math.abs(v.scheduleDeviation) <= PUNCTUAL_TOLERANCE;
    this.refreshSchedule();
    // upcoming limit, ~4 Hz
    this.limitScanT -= dt;
    if (force || this.limitScanT <= 0) {
      this.limitScanT = 0.25;
      const prof = this.profile;
      const cur = v.speedLimit;
      v.nextLimitDistance = Infinity;
      v.nextLimitSpeed = cur;
      const i0 = Math.floor(st.s / prof.step);
      const i1 = Math.min(prof.count - 1, i0 + 800);
      for (let i = i0 + 1; i <= i1; i++) {
        if (Math.abs(prof.limit[i] - cur) > 0.3) {
          v.nextLimitDistance = i * prof.step - st.s;
          v.nextLimitSpeed = prof.limit[i];
          break;
        }
      }
    } else if (v.nextLimitDistance !== Infinity) {
      // keep the cached distance fresh between scans
      v.nextLimitDistance = Math.max(0, v.nextLimitDistance - Math.max(0, st.v) * dt);
    }
  }
}
