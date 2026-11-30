/**
 * Road traffic: vehicles following the lane graph with IDM car-following, junction priority, signals, tram crossings,
 * pedestrian crossings, bus stops and a handful of incidents. Local by construction: vehicles exist within `radius` of the
 * focus point (the player's tram) and are recycled at its edge.
 */
import { Poly, hyp, wrapAngle } from '../life/geom.ts';
import type { Pose2 } from '../life/geom.ts';
import { Rng } from '../life/rng.ts';
import { CLASS_DENSITY, CLASS_FACTOR_EXP, trafficFactor, wetFactors } from '../life/density.ts';
import { RoadNetwork } from './network.ts';
import { EntryType, Light, TRAFFIC_CLASS_COUNT, Turn } from './types.ts';
import type { DirEdge, Lane, LaneEntry, TramZone } from './types.ts';
import { Incident, KIND_SPECS, Vehicle, VehicleFlag, VehicleKind, wantsHeadlights } from './vehicle.ts';

/** What traffic needs to know about each running tram, refreshed every tick. */
export interface TramRef {
  trackId: string;
  /** index into TrackIndex.tracks */
  trackIdx: number;
  s: number;
  v: number;
  length: number;
}

export interface TrafficEnv {
  time: number;
  focusX: number;
  focusZ: number;
  timeOfDay: number;
  weekday: number;
  rain: number;
  wetness: number;
  daylight: number;
  fog: number;
  snow: number;
  streetLights: boolean;
}

export interface TrafficOptions {
  radius: number;
  maxVehicles: number;
  density: number;
  seed: number;
  incidentRate: number;
}

export interface TrafficStats {
  active: number;
  target: number;
  spawned: number;
  despawned: number;
  exited: number;
  /** vehicles removed by the stuck watchdog */
  unstuck: number;
  /** vehicles removed because they had held up a tram for too long (deadlock breaker, see TramInteraction) */
  evicted: number;
  meanSpeed: number;
  stopped: number;
  incidents: number;
  busStops: number;
}

const BRAKE_COMFORT = 4.0;
const SCAN_MAX = 120;

type ZoneStateFn = (zone: TramZone, trams: readonly TramRef[], time: number) => void;

export class Traffic {
  readonly net: RoadNetwork;
  readonly opts: TrafficOptions;
  readonly pool: Vehicle[] = [];
  /** active vehicles, packed */
  readonly active: Vehicle[] = [];
  readonly stats: TrafficStats = { active: 0, target: 0, spawned: 0, despawned: 0, exited: 0, unstuck: 0, evicted: 0, meanSpeed: 0, stopped: 0, incidents: 0, busStops: 0 };
  /** hook: evaluates a tram zone (set by life/index to consult the signal system) */
  zoneState: ZoneStateFn = () => undefined;
  trams: readonly TramRef[] = [];

  private readonly rng: Rng;
  private free: Vehicle[] = [];
  private touched: Lane[] = [];
  private tickIndex = 0;
  private env: TrafficEnv = { time: 0, focusX: 0, focusZ: 0, timeOfDay: 12, weekday: 2, rain: 0, wetness: 0, daylight: 1, fog: 0, snow: 0, streetLights: false };
  private wet = { speed: 1, gap: 1, decel: 1 };
  private nextId = 1;
  private targetCount = 0;
  /** lane metres, target and actual vehicle counts per traffic class inside the disc */
  private readonly classLen = new Float64Array(TRAFFIC_CLASS_COUNT);
  private readonly classTarget = new Float64Array(TRAFFIC_CLASS_COUNT);
  private readonly classCount = new Int32Array(TRAFFIC_CLASS_COUNT);
  private lengthTimer = 0;
  private laneLength = 0;
  private spawnBudget = 0;
  private readonly pose: Pose2 = { x: 0, z: 0, tx: 0, tz: -1 };
  private readonly pose2: Pose2 = { x: 0, z: 0, tx: 0, tz: -1 };
  private emergencyTimer = 0;
  private busTimer = 0;
  private time = 0;

  constructor(net: RoadNetwork, opts: TrafficOptions) {
    this.net = net;
    this.opts = opts;
    this.rng = new Rng(opts.seed ^ 0x7ba1);
    for (let i = 0; i < opts.maxVehicles + 16; i++) {
      const v = new Vehicle();
      this.pool.push(v);
      this.free.push(v);
    }
  }

  reset(): void {
    for (const v of this.active) this.release(v, false);
    this.active.length = 0;
    for (const l of this.touched) l.vehs.length = 0;
    this.touched.length = 0;
    this.free = this.pool.slice();
    this.stats.spawned = this.stats.despawned = this.stats.exited = this.stats.unstuck = this.stats.evicted = 0;
    this.stats.incidents = 0;
    this.nextId = 1;
    this.tickIndex = 0;
    this.lengthTimer = 0;
  }

  /** Fill the disc with the current target population (call once after construction / teleport). */
  warmup(env: TrafficEnv, trams: readonly TramRef[]): void {
    this.env = env;
    this.time = env.time;
    this.trams = trams;
    this.wet = wetFactors(env.rain, env.wetness);
    this.refreshLaneLength();
    this.lengthTimer = 4;
    this.computeTargets();
    this.initialFill = true;
    this.seedQueues();
    this.countClasses();
    for (let i = 0; i < this.targetCount * 4 && this.active.length < this.targetCount; i++) {
      const c = this.pickDeficitClass();
      if (c < 0) break;
      this.spawnPlatoon(true, c);
      this.countClasses();
    }
    this.initialFill = false;
  }

  /** Target counts per class from the lane length in the disc, the time of day and the density option; scaled down to the budget. */
  private computeTargets(): void {
    const env = this.env;
    const factor = trafficFactor(env.timeOfDay, env.weekday);
    let total = 0;
    for (let c = 0; c < TRAFFIC_CLASS_COUNT; c++) {
      const t = (this.classLen[c] / 1000) * CLASS_DENSITY[c] * Math.pow(factor, CLASS_FACTOR_EXP[c]) * this.opts.density;
      this.classTarget[c] = t;
      total += t;
    }
    const cap = this.opts.maxVehicles;
    if (total > cap) {
      const k = cap / total;
      for (let c = 0; c < TRAFFIC_CLASS_COUNT; c++) this.classTarget[c] *= k;
      total = cap;
    }
    this.targetCount = Math.round(total);
  }

  private refreshLaneLength(): void {
    this.net.laneLengthByClass(this.env.focusX, this.env.focusZ, this.opts.radius, this.classLen);
  }

  private countClasses(): void {
    const cc = this.classCount;
    cc.fill(0);
    const act = this.active;
    for (let i = 0; i < act.length; i++) {
      const l = act[i].lane;
      const e = l.edge ?? l.fromLane?.edge ?? null;
      if (e !== null) cc[e.cls]++;
    }
  }

  /** Random class chosen with probability proportional to its shortfall against the target, -1 when every class is full. */
  private pickDeficitClass(): number {
    let sum = 0;
    for (let c = 0; c < TRAFFIC_CLASS_COUNT; c++) {
      const d = this.classTarget[c] - this.classCount[c];
      if (d > 0.5) sum += d;
    }
    if (sum <= 0) return -1;
    let r = this.rng.next() * sum;
    for (let c = 0; c < TRAFFIC_CLASS_COUNT; c++) {
      const d = this.classTarget[c] - this.classCount[c];
      if (d > 0.5) {
        r -= d;
        if (r <= 0) return c;
      }
    }
    return -1;
  }

  /**
   * Rush-hour queues at the start: stationary vehicles lined up behind the stop line of every approach that is red now.
   * Length grows with the traffic factor and the road class; the disc then fills with moving traffic around them.
   */
  private seedQueues(): void {
    const env = this.env;
    const R = this.opts.radius * 0.9;
    const factor = trafficFactor(env.timeOfDay, env.weekday) * this.opts.density;
    if (factor < 0.2) return;
    const nodes = this.net.nodes;
    const rng = this.rng;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const sig = n.signal;
      if (sig === null) continue;
      if (hyp(n.x - env.focusX, n.z - env.focusZ) > R) continue;
      for (let k = 0; k < n.in.length; k++) {
        const e = n.in[k];
        if (!e.car || e.cls < 2 || sig.light(e.group, env.time) !== Light.Red) continue;
        const base = e.cls >= 3 ? 7 : 3;
        for (let li = 0; li < e.lanes.length; li++) {
          const lane = e.lanes[li];
          const want = Math.round(base * factor * rng.range(0.35, 1.3));
          let s = lane.length - 1.6;
          for (let q = 0; q < want; q++) {
            const kind = this.kindFor(lane, rng);
            if (KIND_SPECS[kind].bike) continue;
            if (!this.spawnOn(lane, kind, s, 0, false, 0.6)) break;
            s -= KIND_SPECS[kind].length + 1.4 + rng.range(0, 1.2);
            if (s < 12) break;
          }
        }
      }
    }
  }

  // ───────────────────────── tick ─────────────────────────

  tick(dt: number, env: TrafficEnv, trams: readonly TramRef[]): void {
    this.env = env;
    this.time = env.time;
    this.trams = trams;
    this.tickIndex++;
    this.wet = wetFactors(env.rain, env.wetness);
    const active = this.active;

    // lane lists
    for (const l of this.touched) l.vehs.length = 0;
    this.touched.length = 0;
    for (let i = 0; i < active.length; i++) {
      const v = active[i];
      v.copyPrev();
      const l = v.lane;
      if (l.touched !== this.tickIndex) {
        l.touched = this.tickIndex;
        this.touched.push(l);
      }
      l.vehs.push(v);
    }
    for (const l of this.touched) {
      const a = l.vehs;
      for (let i = 1; i < a.length; i++) {
        const x = a[i];
        let j = i - 1;
        while (j >= 0 && a[j].s > x.s) {
          a[j + 1] = a[j];
          j--;
        }
        a[j + 1] = x;
      }
      for (let i = 0; i < a.length; i++) a[i].lidx = i;
    }

    this.markYielding();

    // accelerations
    for (let i = 0; i < active.length; i++) this.computeAccel(active[i], dt);
    // integrate
    for (let i = active.length - 1; i >= 0; i--) {
      const v = active[i];
      if (!this.advance(v, dt)) {
        this.release(v, true);
        active[i] = active[active.length - 1];
        active.pop();
      }
    }
    this.population(dt);
    this.updateStats();
    for (let i = 0; i < active.length; i++) this.updatePose(active[i]);
  }

  // ───────────────────────── physics ─────────────────────────

  private markYielding(): void {
    const act = this.active;
    for (let i = 0; i < act.length; i++) {
      const e = act[i];
      if (!e.emergency) continue;
      const lane = e.lane;
      // vehicles on the same lane ahead, and those on the lane that feeds it
      for (let j = e.lidx + 1; j < lane.vehs.length && j < e.lidx + 6; j++) {
        const o = lane.vehs[j];
        if (o.s - e.s < 70) o.yielding = this.tickIndex;
      }
    }
  }

  private idm(v: Vehicle, v0: number, gap: number, vl: number, s0: number, T: number, a: number, b: number): number {
    const dv = v.v - vl;
    const sStar = s0 + Math.max(0, v.v * T + (v.v * dv) / (2 * Math.sqrt(a * b)));
    const r = v.v / Math.max(v0, 0.5);
    const g = gap < 0.1 ? 0.1 : gap;
    return a * (1 - r * r * r * r - (sStar / g) * (sStar / g));
  }

  private desiredSpeed(v: Vehicle): number {
    const lane = v.lane;
    let v0 = Math.min(lane.speed * v.spec.speedFactor * v.v0f * this.wet.speed, v.spec.vmax);
    if (v.spec.bike) v0 = Math.min(v.spec.vmax * v.v0f, Math.max(lane.speed, 3));
    if (v.emergency) v0 = Math.min(Math.max(lane.speed * 1.35, 9), 22);
    const p = lane.poly;
    const i = v.seg;
    const sc = v.s < 0 ? 0 : v.s > lane.length ? lane.length : v.s;
    const i0 = p.seg(sc, i);
    v.seg = i0;
    const l = p.cum[i0 + 1] - p.cum[i0];
    const t = l > 1e-6 ? (sc - p.cum[i0]) / l : 0;
    const vt = lane.vtarget[i0] + (lane.vtarget[i0 + 1] - lane.vtarget[i0]) * t;
    if (lane.road) v0 = Math.min(v0, v.spec.bike ? Math.max(vt, 3.5) : vt * v.v0f);
    else v0 = Math.min(v0, lane.vmin * 1.05);
    if (v.yielding === this.tickIndex) v0 = Math.min(v0, 4);
    return Math.max(v0, 1.0);
  }

  private computeAccel(v: Vehicle, dt: number): void {
    const spec = v.spec;
    const net = this.net;
    const time = this.time;
    v.why = 0;
    if (v.frozenUntil > time) {
      v.a = -9;
      v.flags |= VehicleFlag.Hazard;
      v.why = 7;
      return;
    }
    const a = spec.accel * v.accelF;
    const b = spec.decel * this.wet.decel;
    const T = v.headway * this.wet.gap;
    let v0 = this.desiredSpeed(v);

    let leaderGap = Infinity;
    let leaderSpeed = 0;
    let stopDist = Infinity;
    let stopWhy = 0;
    let stopS0 = 0.8;

    let lane = v.lane;
    let base = -v.s; // distance from my front to the start of `lane`
    let k = 0;
    let junctionDone = false;
    const lookahead = Math.min(SCAN_MAX, 30 + (v.v * v.v) / (2 * 2.0) + v.v * 3);
    // incident stop point
    if (v.incident !== Incident.None && v.incidentZone !== null && v.hold === 0 && lane === v.incidentZone.lane) {
      const d = v.incidentS - v.s;
      if (d > -0.6) {
        if (d < stopDist) {
          stopDist = d;
          stopWhy = 8;
          stopS0 = 0.1;
        }
        if (d < 0.35 && v.v < 0.25) {
          v.hold = time + v.incidentHold;
          v.incidentUntil = v.hold;
        }
      }
    }
    if (v.hold > 0 && v.hold <= time && v.incident !== Incident.None) {
      // the incident is over: carry on, never to be stopped again
      v.incident = Incident.None;
      v.incidentZone = null;
    }
    if (v.hold > time) {
      // standing deliberately (incident)
      v.a = -9;
      v.why = 8;
      v.flags |= VehicleFlag.Hazard;
      return;
    }
    if (v.dwell > 0) {
      v.dwell -= dt;
      v.a = -9;
      v.why = 6;
      if (v.dwell <= 0) {
        v.servedStop = v.dwellStop;
        v.dwellStop = null;
      }
      return;
    }
    for (let hop = 0; hop < 4 && base < lookahead + 10; hop++) {
      // leader on this lane
      const arr = lane.vehs;
      let cand: Vehicle | null = null;
      if (hop === 0) {
        if (v.lidx + 1 < arr.length) cand = arr[v.lidx + 1];
      } else if (arr.length > 0) cand = arr[0];
      if (cand !== null && cand !== v) {
        const gap = base + cand.s - cand.len;
        if (gap < leaderGap) {
          leaderGap = gap;
          leaderSpeed = cand.v;
        }
      }
      // entries
      if (lane.road) {
        const en = lane.entries;
        for (let q = 0; q < en.length; q++) {
          const e = en[q];
          const startS = hop === 0 ? v.s : 0;
          if (e.a - 1.0 < startS - 0.3 && !(e.type === EntryType.Bus)) continue;
          const d = base + e.a - 1.0;
          if (d > lookahead) break;
          if (hop === 0 && e.type === EntryType.Bus && e.a + 2 < v.s) continue;
          const why = this.entryBlocked(e, v, lane, d, hop);
          if (why > 0) {
            let dd = d;
            let s0 = 0.8;
            if (e.type === EntryType.Bus) {
              dd = base + e.a + 2.0;
              s0 = 0.4;
              if (dd < 0) {
                // overshoot: just carry on
                continue;
              }
            }
            if (dd < stopDist) {
              stopDist = dd;
              stopWhy = why;
              stopS0 = s0;
            }
            break;
          }
        }
      }
      // end of lane
      if (lane.road) {
        const tgt = v.route[k];
        if (tgt === undefined) {
          if (v.exitAtEnd) {
            // road ends: simply run off the edge of the world
          }
          break;
        }
        const conn = net.connector(lane, tgt);
        const dEnd = base + lane.length - 0.7;
        if (!junctionDone && dEnd < lookahead + 10) {
          junctionDone = true;
          // turn speed approach
          const vc = Math.max(conn.vmin, 2.0);
          if (v.spec.bike === false || conn.turn !== Turn.Straight) {
            const cap = Math.sqrt(vc * vc + 2 * 1.6 * Math.max(0, dEnd));
            if (cap < v0) v0 = cap;
          }
          if (this.junctionBlocked(v, lane, conn, tgt, dEnd, base + lane.length)) {
            if (dEnd < stopDist) {
              stopDist = dEnd;
              stopWhy = v.why === 3 ? 3 : 2;
              stopS0 = 0.5;
            }
            // first blocked entry must not hide a nearer one: the minimum is already tracked
          }
        }
        base += lane.length;
        lane = conn;
      } else {
        base += lane.length;
        const nxt = lane.toLane;
        if (nxt === null) break;
        lane = nxt;
        k++;
      }
    }
    let acc = this.idm(v, v0, leaderGap, leaderSpeed, spec.gap, T, a, b);
    if (leaderGap < Infinity) v.why = 1;
    if (stopDist < Infinity) {
      const accStop = this.idm(v, v0, stopDist < 0.1 ? 0.1 : stopDist, 0, stopS0, Math.min(T, 1.1), a, b);
      if (accStop < acc) {
        acc = accStop;
        v.why = stopWhy;
      }
      // a stationary virtual leader never leaves a vehicle crawling through a stop line it cannot honour
    }
    // bus stops: begin dwell
    if (stopWhy === 6 && stopDist < 1.6 && v.v < 0.25 && v.dwell <= 0) {
      const stop = this.nearestStop(v);
      if (stop !== null) {
        v.dwellStop = stop;
        v.dwell = 10 + this.rng.range(0, 18);
      }
    }
    v.leaderGap = leaderGap;
    v.leaderSpeed = leaderSpeed;
    if (acc < -9) acc = -9;
    if (acc > a) acc = a;
    v.a = acc;
    if (v.v < 0.1 && acc < 0.05) {
      v.waitTime += dt;
      v.stuckTime += dt;
    } else {
      if (v.v > 0.6) {
        v.stuckTime = 0;
      }
      v.waitTime = 0;
    }
  }

  private nearestStop(v: Vehicle): BusStopRef | null {
    const lane = v.lane;
    for (const e of lane.entries) if (e.type === EntryType.Bus && e.bus !== null && v.servedStop !== e.bus && Math.abs(e.a + 2 - v.s) < 3) return e.bus;
    return null;
  }

  /** Why (>0) the entry forbids passing right now, 0 if free. */
  private entryBlocked(e: LaneEntry, v: Vehicle, lane: Lane, d: number, hop: number): number {
    switch (e.type) {
      case EntryType.Ped:
        return e.ped!.occ > 0 && d > -0.2 ? 5 : 0;
      case EntryType.Bus: {
        if (v.kind !== VehicleKind.Bus && v.kind !== VehicleKind.ArticulatedBus) return 0;
        return v.servedStop === e.bus ? 0 : 6;
      }
      case EntryType.Tram: {
        const z = e.tram!;
        if (v.ignoreZone === z && v.incident !== Incident.None) {
          if (d < -0.2) return 0;
          this.zoneState(z, this.trams, this.time);
          if (z.occupied) return 4;
          const crossingSpeed = Math.max(v.v * 0.7, 3.0);
          const tEnter = Math.max(0, d) / crossingSpeed;
          const tClear = (e.b - e.a + v.len + 2.0) / crossingSpeed + 1.0;
          const incidentDelay = v.incident === Incident.LateTurn ? 0 : v.incidentHold;
          return z.eta < tEnter + incidentDelay + tClear + 1.5 ? 4 : 0;
        }
        if (d < -0.2) return 0; // already inside
        this.zoneState(z, this.trams, this.time);
        if (z.occupied) return 4;
        const comm = d < (v.v * v.v) / (2 * BRAKE_COMFORT) + 0.2;
        const crossingSpeed = Math.max(v.v * 0.7, 3.0);
        const tEnter = Math.max(0, d) / crossingSpeed;
        const tClear = (e.b - e.a + v.len + 2.0) / crossingSpeed + 1.0;
        if (z.eta < tEnter + tClear + 1.5) return 4;
        if (z.light === Light.Red) return comm && v.v > 4 ? 0 : 3;
        if (z.light === Light.Amber) return comm ? 0 : 3;
        // the junction right behind the crossing: do not stop on the rails waiting for its light or its queue
        if (hop === 0 && lane.length - e.b < v.len + 3.0 && v.route.length > 0 && !v.emergency) {
          const sg = lane.edge!.to.signal;
          if (sg !== null && sg.light(lane.edge!.group, this.time) !== Light.Green) return 4;
          const tg = v.route[0];
          const f0 = tg.vehs.length > 0 ? tg.vehs[0] : null;
          if (f0 !== null && f0.v < 2.5 && f0.s - f0.len < v.len + (lane.length - e.b) + 1) return 4;
        }
        // space beyond the crossing for the whole vehicle
        if (hop === 0) {
          const arr = lane.vehs;
          if (v.lidx + 1 < arr.length) {
            const f = arr[v.lidx + 1];
            if (f.s - f.len < e.b + v.len + 1.0 && (f.v < 3 || f.s - f.len < e.b)) return 4;
          }
        }
        return 0;
      }
    }
    return 0;
  }

  private junctionBlocked(v: Vehicle, lane: Lane, conn: Lane, tgt: Lane, dEnd: number, distToConn: number): boolean {
    const edge = lane.edge!;
    const node = edge.to;
    const time = this.time;
    const comm = dEnd < (v.v * v.v) / (2 * BRAKE_COMFORT) + 0.4;
    // arrival bookkeeping for tie-breaks
    if (dEnd < 9 && v.v < 2 && v.lineT < 0) v.lineT = time;
    // signal
    const sig = node.signal;
    if (sig !== null && !v.emergency) {
      const L = sig.light(edge.group, time);
      if (L === Light.Red && !(comm && v.v > 4)) {
        v.why = 3;
        return true;
      }
      if (L === Light.Amber && !comm) {
        v.why = 3;
        return true;
      }
    }
    if (dEnd > 45) return false;
    const move = conn.move!;
    // vehicles inside the junction on conflicting or merging paths
    const cs = move.conflicts;
    for (let i = 0; i < cs.length; i++) {
      const ls = cs[i].lanes;
      for (let j = 0; j < ls.length; j++) if (ls[j].vehs.length > 0) return (v.jwhy = 1), true;
    }
    const mg = conn.merge;
    for (let j = 0; j < mg.length; j++) {
      const c = mg[j];
      if (c.vehs.length > 0) return (v.jwhy = 2), true;
      // equal claim from the other lane of the same approach: first at the line (then lower id) goes first
      const l2 = c.fromLane!;
      if (l2.vehs.length === 0) continue;
      const h = l2.vehs[l2.vehs.length - 1];
      if (h === v || h.route.length === 0 || h.route[0] !== c.toLane) continue;
      const dh = l2.length - h.s;
      if (dh > 14) continue;
      const hFirst = h.lineT >= 0 && (v.lineT < 0 || h.lineT < v.lineT - 0.3 || (Math.abs(h.lineT - v.lineT) <= 0.3 && h.id < v.id));
      if (hFirst || (h.lineT < 0 && v.lineT < 0 && h.id < v.id && dh < dEnd)) return (v.jwhy = 3), true;
    }
    // exit space: the whole vehicle must fit beyond the junction
    const f = tgt.vehs.length > 0 ? tgt.vehs[0] : null;
    if (f !== null) {
      const need = v.waitTime > 25 ? 0.3 : v.waitTime > 12 ? 1.0 + 0.45 * v.len : v.len + 1.2 + (f.v < 3 ? 1.5 : 0);
      if (f.s - f.len < need) return (v.jwhy = 4), true;
    }
    for (let q = 0; q < tgt.entries.length; q++) {
      const e = tgt.entries[q];
      if (e.a > v.len + 6) break;
      if (e.type === EntryType.Ped && e.ped!.occ > 0) return (v.jwhy = 5), true;
      if (e.type === EntryType.Tram) {
        const z = e.tram!;
        this.zoneState(z, this.trams, this.time);
        if (z.occupied || z.light === Light.Red || z.eta < 6) return (v.jwhy = 6), true;
      }
    }
    if (comm || v.emergency) return false;
    // give way to vehicles with priority (or an earlier claim among equals) that are about to enter
    const myEta = dEnd / Math.max(v.v, 1.5);
    const cs2 = move.conflicts;
    const yt = move.yieldTo;
    if (v.waitTime > 14 * v.patience) return false;
    for (let i = 0; i < cs2.length; i++) {
      const m2 = cs2[i];
      const prio = yt.includes(m2);
      if (!prio && m2.yieldTo.includes(move)) continue; // m2 must yield to me
      const ls = m2.from.lanes;
      for (let j = 0; j < ls.length; j++) {
        const l2 = ls[j];
        if (l2.vehs.length === 0) continue;
        const h = l2.vehs[l2.vehs.length - 1];
        if (h === v) continue;
        const dh = l2.length - h.s;
        if (dh > 38 || h.route.length === 0 || h.route[0].edge !== m2.to) continue;
        const s2 = node.signal;
        if (s2 !== null && s2.light(m2.from.group, time) === Light.Red && dh > 2) continue;
        const etaH = h.v < 0.5 ? (dh < 7 ? 0 : 9) : dh / h.v;
        if (etaH > 8) continue;
        if (h.v < 0.5 && (dh >= 7 || h.why === 2 || h.why === 3 || h.why === 4 || h.why === 5)) continue;
        if (!prio) {
          // equals: whoever got to the line first (then lower id) goes first
          const hFirst = h.lineT >= 0 && (v.lineT < 0 || h.lineT < v.lineT - 0.3 || (Math.abs(h.lineT - v.lineT) <= 0.3 && h.id < v.id));
          if (!hFirst && etaH > 0.5) continue;
          if (etaH < myEta + 1.5) return (v.jwhy = 7), true;
          continue;
        }
        // priority approach: an earlier arrival at the line wins ties
        if (h.lineT >= 0 && v.lineT >= 0 && h.lineT > v.lineT + 0.5 && etaH > 1.5 && move.from.rank === m2.from.rank) continue;
        if (etaH < myEta + 3.0) return (v.jwhy = 8), true;
      }
    }
    void distToConn;
    return false;
  }

  private advance(v: Vehicle, dt: number): boolean {
    let acc = v.a;
    let nv = v.v + acc * dt;
    if (nv < 0) {
      nv = 0;
      acc = -v.v / dt;
    }
    let ds = (v.v + nv) * 0.5 * dt;
    if (v.leaderGap < ds + 0.12 && v.leaderGap > -4) {
      ds = Math.max(0, v.leaderGap - 0.12);
      nv = Math.min(nv, v.leaderSpeed);
    }
    v.v = nv;
    v.s += ds;
    // lane transitions (at most two per tick)
    for (let n = 0; n < 3; n++) {
      const lane = v.lane;
      if (v.s <= lane.length) break;
      if (lane.road) {
        const tgt = v.route[0];
        if (tgt === undefined) return false;
        const conn = this.net.connector(lane, tgt);
        v.s -= lane.length;
        v.prev = lane;
        v.lane = conn;
        v.seg = 0;
        v.lineT = -1;
        v.waitTime = 0;
        if (v.ignoreZone !== null && v.ignoreZone.lane === lane) {
          // handled below
        }
      } else {
        const nxt = lane.toLane!;
        v.s -= lane.length;
        v.prev = lane;
        v.lane = nxt;
        v.seg = 0;
        v.route.shift();
        this.extendRoute(v);
        if (v.incident !== Incident.None && v.incidentZone !== null && v.incidentZone.lane !== nxt && v.hold < this.time) {
          v.incident = Incident.None;
          v.incidentZone = null;
        }
        if (v.ignoreZone !== null && v.ignoreZone.lane !== nxt) v.ignoreZone = null;
      }
    }
    // clear ignore flags once the zone is behind
    if (v.ignoreZone !== null && v.lane === v.ignoreZone.lane && v.s > v.ignoreZone.b + v.len + 1) {
      v.ignoreZone = null;
      if (v.incident === Incident.LateTurn) v.incident = Incident.None;
    }
    if (v.incident !== Incident.None && v.incidentZone !== null && v.hold > 0 && v.hold < this.time && v.incidentUntil < this.time) {
      // incident over: release
      v.incidentZone = null;
      v.incident = Incident.None;
    }
    // an incident that never got going (blocked on the way) is abandoned
    if (v.incident !== Incident.None && v.hold === 0 && this.time - v.spawnedAt > 100) {
      v.incident = Incident.None;
      v.incidentZone = null;
      v.ignoreZone = null;
    }
    // watchdog
    if (v.stuckTime > 90 && v.why !== 3 && v.why !== 4 && v.why !== 5 && v.why !== 6 && v.why !== 8) {
      const d = hyp(v.x - this.env.focusX, v.z - this.env.focusZ);
      if (d > 60 || v.stuckTime > 240) {
        this.stats.unstuck++;
        return false;
      }
    }
    // flags
    let f = v.flags & (VehicleFlag.Siren);
    if (v.a < -0.6 || (v.v < 0.35 && v.why !== 0)) f |= VehicleFlag.Brake;
    if (wantsHeadlights(v.kind, v.colour, this.env.daylight, this.env.streetLights, this.env.rain, this.env.snow, this.env.fog)) f |= VehicleFlag.Headlights;
    if (v.emergency) f |= VehicleFlag.Siren;
    if (v.hold > this.time || v.frozenUntil > this.time) f |= VehicleFlag.Hazard | VehicleFlag.Stopped;
    const lane = v.lane;
    if (lane.road) {
      const tgt = v.route[0];
      if (tgt !== undefined && lane.length - v.s < 40 && lane.edge!.to.roads > 0) {
        const conn = this.net.connector(lane, tgt);
        if (conn.turn === Turn.Left) f |= VehicleFlag.IndicatorLeft;
        else if (conn.turn === Turn.Right) f |= VehicleFlag.IndicatorRight;
      }
    } else if (lane.turn === Turn.Left) f |= VehicleFlag.IndicatorLeft;
    else if (lane.turn === Turn.Right) f |= VehicleFlag.IndicatorRight;
    v.flags = f;
    // lateral target
    let lt = v.spec.bike ? (lane.road ? 0.75 : 0) : 0;
    if (v.yielding === this.tickIndex && lane.road) lt = Math.max(lt, 0.9);
    v.latTarget = lt;
    v.lat += Math.max(-0.8 * dt, Math.min(0.8 * dt, v.latTarget - v.lat));
    return true;
  }

  private updatePose(v: Vehicle): void {
    const lane = v.lane;
    const poly = lane.poly;
    const pf = this.pose;
    const pr = this.pose2;
    const sf = v.s < 0 ? 0 : v.s > lane.length ? lane.length : v.s;
    v.seg = poly.at(sf, pf, v.seg);
    const back = v.len * 0.92;
    const sr = v.s - back;
    if (sr >= 0) poly.at(sr, pr, v.seg);
    else if (v.prev !== null && v.prev.length > 0) {
      const pp = v.prev.poly;
      let s2 = v.prev.length + sr;
      if (s2 < 0) s2 = 0;
      pp.at(s2, pr, pp.n - 2);
    } else poly.at(0, pr, 0);
    let dx = pf.x - pr.x;
    let dz = pf.z - pr.z;
    const l = hyp(dx, dz);
    if (l > 0.3) {
      dx /= l;
      dz /= l;
    } else {
      dx = pf.tx;
      dz = pf.tz;
    }
    const cx = (pf.x + pr.x) * 0.5;
    const cz = (pf.z + pr.z) * 0.5;
    v.x = cx + -dz * v.lat;
    v.z = cz + dx * v.lat;
    const yaw = Math.atan2(-dx, -dz);
    // light smoothing of the heading
    v.yaw = v.prevYawInit ? v.yaw + wrapAngle(yaw - v.yaw) * 0.6 : yaw;
    v.prevYawInit = true;
  }

  // ───────────────────────── population ─────────────────────────

  private release(v: Vehicle, recycle: boolean): void {
    v.active = false;
    if (recycle) {
      this.free.push(v);
      this.stats.despawned++;
    }
  }

  private population(dt: number): void {
    const env = this.env;
    const act = this.active;
    const R = this.opts.radius;
    // despawn beyond the disc
    for (let i = act.length - 1; i >= 0; i--) {
      const v = act[i];
      const d = hyp(v.x - env.focusX, v.z - env.focusZ);
      if (d > R * 1.12 && v.incident === Incident.None && !this.inZone(v)) {
        this.release(v, true);
        act[i] = act[act.length - 1];
        act.pop();
      }
    }
    // target counts per class
    this.lengthTimer -= dt;
    if (this.lengthTimer <= 0) {
      this.lengthTimer = 4;
      this.refreshLaneLength();
    }
    this.computeTargets();
    this.countClasses();
    // spawn platoons at the edge of the disc where a class is short of its target
    this.spawnBudget += dt * 8;
    let n = 0;
    while (act.length < this.targetCount && this.spawnBudget >= 1 && n++ < 6) {
      const c = this.pickDeficitClass();
      if (c < 0) break;
      const k = this.spawnPlatoon(false, c);
      this.spawnBudget -= Math.max(1, k);
      if (k > 0) this.countClasses();
    }
    if (this.spawnBudget > 4) this.spawnBudget = 4;
    // over target (a class or the whole): thin out by dropping the farthest vehicle that is out of any special state
    let overClass = -1;
    for (let c = 0; c < TRAFFIC_CLASS_COUNT; c++) if (this.classCount[c] > this.classTarget[c] * 1.3 + 4) overClass = c;
    if (overClass >= 0 || act.length > this.targetCount + 6) {
      let far: Vehicle | null = null;
      let fd = R * 0.7;
      for (let i = 0; i < act.length; i++) {
        const v = act[i];
        if (overClass >= 0) {
          const l = v.lane;
          const e = l.edge ?? l.fromLane?.edge ?? null;
          if (e === null || e.cls !== overClass) continue;
        }
        const d = hyp(v.x - env.focusX, v.z - env.focusZ);
        if (d > fd && v.incident === Incident.None && !this.inZone(v)) {
          fd = d;
          far = v;
        }
      }
      if (far !== null) {
        const i = act.indexOf(far);
        this.release(far, true);
        act[i] = act[act.length - 1];
        act.pop();
      }
    }
    // special vehicles
    const factor = trafficFactor(env.timeOfDay, env.weekday);
    this.emergencyTimer -= dt;
    this.busTimer -= dt;
    if (this.busTimer <= 0 && this.net.busStops.length > 0) {
      this.busTimer = 18 + this.rng.range(0, 20);
      let buses = 0;
      for (const v of act) if (v.kind === VehicleKind.Bus || v.kind === VehicleKind.ArticulatedBus) buses++;
      const cap = Math.min(8, Math.round(5 * factor * this.opts.density) + 1);
      if (buses < cap) this.spawnRandom(false, this.rng.chance(0.3) ? VehicleKind.ArticulatedBus : VehicleKind.Bus);
    }
    if (this.emergencyTimer <= 0) {
      this.emergencyTimer = 400 + this.rng.range(0, 500);
      if (this.opts.density > 0 && this.rng.chance(0.6)) this.spawnRandom(false, VehicleKind.Emergency);
    }
  }

  private inZone(v: Vehicle): boolean {
    const lane = v.lane;
    if (!lane.road) return false;
    for (const e of lane.entries) if (e.type === EntryType.Tram && v.s > e.a - 2 && v.s - v.len < e.b + 2) return true;
    return false;
  }

  private kindFor(lane: Lane, rng: Rng, forced?: number): number {
    if (forced !== undefined) return forced;
    const e = lane.edge!;
    if (!e.car) return rng.chance(0.55) ? VehicleKind.Bicycle : VehicleKind.Scooter;
    const u = rng.next();
    const hub = e.rank >= 5;
    if (u < 0.55) return VehicleKind.Car;
    if (u < 0.7) return VehicleKind.Suv;
    if (u < 0.8) return VehicleKind.Van;
    if (u < 0.86) return hub ? VehicleKind.Taxi : VehicleKind.Car;
    if (u < 0.9 && e.rank >= 3 && e.rank <= 6) return VehicleKind.Truck;
    if (u < 0.96) return rng.chance(0.6) ? VehicleKind.Bicycle : VehicleKind.Scooter;
    return VehicleKind.Car;
  }

  /**
   * Spawns one vehicle on a random lane. `anywhere`: anywhere in the disc (initial fill); otherwise in the outer ring.
   * `cls` restricts the lane to a traffic class (-1: any).
   */
  spawnRandom(anywhere: boolean, forced?: number, cls = -1): Vehicle | null {
    const env = this.env;
    const R = this.opts.radius;
    const rng = this.rng;
    for (let tries = 0; tries < 10; tries++) {
      // best of a few candidate lanes: the emptiest one (fewest vehicles per metre) gets the vehicle, so the ring fills evenly
      let lane: Lane | null = null;
      let best = Infinity;
      const nCand = forced === undefined ? 4 : 1;
      for (let k = 0; k < nCand; k++) {
        const ang = rng.range(0, Math.PI * 2);
        const rad = anywhere && this.initialFill ? R * Math.sqrt(rng.next()) : R * rng.range(0.82, 0.96);
        const x = env.focusX + Math.cos(ang) * rad;
        const z = env.focusZ + Math.sin(ang) * rad;
        const l = this.net.laneNear(x, z, 20, rng, (c) => {
          const e = c.edge!;
          if (cls >= 0 && e.cls !== cls) return false;
          if (forced === VehicleKind.Bus || forced === VehicleKind.ArticulatedBus) return e.car && e.rank >= 4 && e.rank <= 7;
          if (forced === VehicleKind.Emergency) return e.car && e.rank >= 5;
          if (e.weight < 1 && !rng.chance(e.weight)) return false;
          return true;
        });
        if (l === null) continue;
        const occ = (l.vehs.length + 0.3) / l.length;
        if (occ < best) {
          best = occ;
          lane = l;
        }
      }
      if (lane === null) continue;
      const kind = this.kindFor(lane, rng, forced);
      if (this.spawnOn(lane, kind, null)) return this.active[this.active.length - 1];
    }
    return null;
  }

  /**
   * Spawns a platoon (1..4 vehicles, one behind the other at 1-2 s headways) of class `cls`. Returns the number spawned.
   * Arterials get longer platoons than side streets, so the flow arrives in bunches that the signals then turn into queues.
   */
  spawnPlatoon(anywhere: boolean, cls: number): number {
    const lead = this.spawnRandom(anywhere, undefined, cls);
    if (lead === null) return 0;
    const rng = this.rng;
    const maxN = cls >= 3 ? 4 : cls === 2 ? 3 : 2;
    const n = 1 + rng.int(maxN);
    let count = 1;
    const lane = lead.lane;
    if (!lane.road || lead.spec.bike) return 1;
    let sPrev = lead.s - lead.len;
    for (let i = 1; i < n; i++) {
      const kind = this.kindFor(lane, rng);
      const spec = KIND_SPECS[kind];
      if (spec.bike) break;
      const gap = 3 + lead.v * rng.range(0.9, 1.8);
      const s = sPrev - gap;
      if (s < spec.length + 2) break;
      if (!this.spawnOn(lane, kind, s, lead.v, false, 2.5)) break;
      sPrev = s - spec.length;
      count++;
    }
    return count;
  }
  initialFill = false;

  /** Place a vehicle of `kind` on `lane` at s (random free place when s is null). Returns false if there is no room. */
  spawnOn(lane: Lane, kind: number, sIn: number | null, speed?: number, force = false, minGap = 7): boolean {
    if (this.free.length === 0 || this.active.length >= this.opts.maxVehicles + 8) return false;
    const spec = KIND_SPECS[kind];
    const len = spec.length;
    const rng = this.rng;
    if (lane.length < len + 8) return false;
    let s = sIn ?? rng.range(len + 2, lane.length - 6);
    // never on or near a tram crossing, ped crossing, or the junction mouth
    if (!force) {
      for (const e of lane.entries) {
        if (e.type === EntryType.Bus) continue;
        if (s > e.a - 12 - len && s - len < e.b + 6) return false;
      }
    }
    if (lane.length - s < len + 8 && sIn === null) return false;
    for (const o of lane.vehs) if (Math.abs(o.s - s) < (o.len + len) / 2 + minGap) return false;
    // on-lane list may be stale this tick: also check active vehicles on the lane
    for (const o of this.active) if (o.lane === lane && Math.abs(o.s - s) < (o.len + len) / 2 + minGap) return false;
    // not within sight of the focus (visible pop-in) unless filling initially
    const env = this.env;
    const p = this.pose;
    lane.poly.at(s, p);
    const d = hyp(p.x - env.focusX, p.z - env.focusZ);
    if (!force && !this.initialFill && d < this.opts.radius * 0.7) return false;
    if (!force && this.initialFill && d < 25) return false;
    // a long lane near the disc can put the vehicle well outside it: it would be recycled at once
    if (!force && d > this.opts.radius * 1.05) return false;
    const v = this.free.pop()!;
    v.active = true;
    v.id = this.nextId++;
    v.kind = kind;
    v.spec = spec;
    v.len = len;
    v.wid = spec.width;
    v.lane = lane;
    v.prev = null;
    v.s = s;
    v.seg = 0;
    v.v0f = 0.9 + 0.2 * rng.next();
    v.headway = spec.headway * (0.85 + 0.35 * rng.next());
    v.accelF = 0.85 + 0.3 * rng.next();
    v.patience = 0.8 + 0.5 * rng.next();
    v.colour = rng.u32();
    v.flags = 0;
    v.route.length = 0;
    v.planNext = null;
    v.exitAtEnd = false;
    v.waitTime = 0;
    v.stuckTime = 0;
    v.lineT = -1;
    v.dwell = 0;
    v.dwellStop = null;
    v.servedStop = null;
    v.hold = 0;
    v.incident = Incident.None;
    v.incidentZone = null;
    v.incidentS = 0;
    v.incidentHold = 0;
    v.incidentUntil = 0;
    v.ignoreZone = null;
    v.frozenUntil = 0;
    v.spawnedAt = this.time;
    v.yielding = -1;
    v.leaderGap = Infinity;
    v.leaderSpeed = 0;
    v.why = 0;
    v.lat = spec.bike && lane.road ? 0.75 : 0;
    v.latTarget = v.lat;
    v.emergency = kind === VehicleKind.Emergency;
    v.prevYawInit = false;
    v.v = speed ?? Math.min(lane.speed * 0.7, spec.vmax * 0.7);
    v.a = 0;
    this.extendRoute(v);
    this.active.push(v);
    // put into the lane list so later spawns this tick see it
    if (lane.touched !== this.tickIndex) {
      lane.touched = this.tickIndex;
      this.touched.push(lane);
    }
    lane.vehs.push(v);
    this.updatePose(v);
    v.copyPrev();
    this.stats.spawned++;
    return true;
  }

  private focusPull(v: Vehicle, from: DirEdge, o: DirEdge): number {
    const env = this.env;
    const R = this.opts.radius;
    const dFrom = hyp(from.to.x - env.focusX, from.to.z - env.focusZ);
    if (dFrom < R * 0.45) return 1;
    const dTo = hyp(o.to.x - env.focusX, o.to.z - env.focusZ);
    const gain = (dFrom - dTo) / Math.max(o.length, 8);
    const w = Math.min(1, (dFrom - R * 0.45) / (R * 0.45));
    return 1 + Math.max(-0.85, Math.min(1.5, gain)) * w * 0.9;
  }

  private pickEdge(v: Vehicle, edge: DirEdge): DirEdge | null {
    const outs = edge.to.out;
    let sum = 0;
    const ws = this.weights;
    const bike = v.spec.bike;
    const bus = v.kind === VehicleKind.Bus || v.kind === VehicleKind.ArticulatedBus;
    for (let i = 0; i < outs.length; i++) {
      const o = outs[i];
      let w = 0;
      if (o !== edge.rev && (bike || o.car)) {
        w = o.weight;
        const ang = Math.atan2(edge.ex * o.sz - edge.ez * o.sx, edge.ex * o.sx + edge.ez * o.sz);
        const aa = Math.abs(ang);
        w *= aa < 0.45 ? 1.0 : aa < 2.6 ? (ang > 0 ? 0.8 : 0.6) : 0.02;
        if (bike) {
          if (!o.car) w *= 3.5;
          else if (o.rank >= 6) w *= 0.35;
        } else if (bus) {
          if (o.rank < 4) w *= 0.03;
        } else if (v.kind === VehicleKind.Truck && o.rank < 3) w *= 0.2;
        if (o.to.out.length === 0 || (o.to.out.length === 1 && o.to.out[0] === o.rev)) w *= 0.2;
        w *= this.focusPull(v, edge, o);
      }
      ws[i] = w;
      sum += w;
    }
    if (sum <= 0) {
      if (edge.rev !== null && (bike || edge.rev.car)) return edge.rev;
      return null;
    }
    let r = this.rng.next() * sum;
    for (let i = 0; i < outs.length; i++) {
      r -= ws[i];
      if (r <= 0 && ws[i] > 0) return outs[i];
    }
    for (let i = outs.length - 1; i >= 0; i--) if (ws[i] > 0) return outs[i];
    return null;
  }
  private readonly weights = new Float64Array(64);

  private extendRoute(v: Vehicle): void {
    let guard = 0;
    while (v.route.length < 2 && !v.exitAtEnd && guard++ < 4) {
      const last = v.route.length > 0 ? v.route[v.route.length - 1] : v.lane.road ? v.lane : v.lane.toLane!;
      const edge = last.edge!;
      let next = v.planNext;
      v.planNext = null;
      if (next === null || next.from !== edge.to) next = this.pickEdge(v, edge);
      if (next === null) {
        v.exitAtEnd = true;
        break;
      }
      const after = this.pickEdge(v, next);
      v.planNext = after;
      let idx = 0;
      const n = next.lanes.length;
      if (n > 1) {
        if (after === null) idx = this.rng.int(n);
        else {
          const ang = Math.atan2(next.ex * after.sz - next.ez * after.sx, next.ex * after.sx + next.ez * after.sz);
          idx = ang > 0.45 ? 0 : ang < -0.45 ? n - 1 : this.rng.int(n);
        }
      }
      v.route.push(next.lanes[idx]);
    }
  }

  private updateStats(): void {
    const st = this.stats;
    st.active = this.active.length;
    st.target = this.targetCount;
    let sum = 0;
    let stopped = 0;
    for (const v of this.active) {
      sum += v.v;
      if (v.v < 0.3) stopped++;
    }
    st.meanSpeed = this.active.length > 0 ? sum / this.active.length : 0;
    st.stopped = stopped;
  }

  // ───────────────────────── incident helpers (used by the incident director) ─────────────────────────

  /** Vehicles standing or arriving on a lane. */
  vehiclesOn(lane: Lane): Vehicle[] {
    return lane.vehs;
  }

  /**
   * Removes a vehicle that has blocked a tram for too long (a deadlock between the tram and a queue standing on its crossing that
   * no driver could resolve). Returns false when it is not active.
   */
  evict(v: Vehicle): boolean {
    const act = this.active;
    const i = act.indexOf(v);
    if (i < 0) return false;
    const lv = v.lane.vehs;
    const j = lv.indexOf(v);
    if (j >= 0) lv.splice(j, 1);
    this.release(v, true);
    act[i] = act[act.length - 1];
    act.pop();
    this.stats.evicted++;
    return true;
  }

  getVehicle(id: number): Vehicle | null {
    for (const v of this.active) if (v.id === id) return v;
    return null;
  }
}

type BusStopRef = import('./types.ts').BusStop;
export { Poly };
