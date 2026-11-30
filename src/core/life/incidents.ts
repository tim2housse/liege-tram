/**
 * Incidents that matter to a tram driver: a car left standing on the tracks by a queue, a delivery van stopped too close to
 * the rails, a car turning across the tracks late, a cyclist riding along the track bed.
 * All of them are staged ahead of the player's tram, out of its stopping distance, and end by themselves.
 */
import type { Simulation } from '../sim/index.ts';
import { Rng } from './rng.ts';
import type { TramInteraction, TrackRider } from './interaction.ts';
import type { TrackIndex } from './trackIndex.ts';
import type { TramView } from './types.ts';
import type { Traffic } from '../traffic/traffic.ts';
import type { TramZone } from '../traffic/types.ts';
import { Incident, VehicleKind } from '../traffic/vehicle.ts';
import type { IncidentKind } from '../traffic/vehicle.ts';

export interface IncidentInfo {
  kind: IncidentKind;
  name: string;
  x: number;
  z: number;
  /** simulated time at which it was staged */
  t: number;
  until: number;
}

export const INCIDENT_NAMES: Record<number, string> = {
  [Incident.BlockedCrossing]: 'car stopped on the tracks',
  [Incident.VanTooClose]: 'van too close to the track',
  [Incident.LateTurn]: 'car crossing late',
  [Incident.TrackCyclist]: 'cyclist on the track bed',
};

export class IncidentDirector {
  readonly log: IncidentInfo[] = [];
  private readonly rng: Rng;
  private timer: number;
  private pending: { kind: IncidentKind; until: number } | null = null;
  private riderId = 1;
  private readonly sim: Simulation;
  private readonly traffic: Traffic;
  private readonly tracks: TrackIndex;
  private readonly inter: TramInteraction;
  private readonly rate: number;

  constructor(sim: Simulation, tracks: TrackIndex, traffic: Traffic, inter: TramInteraction, rate: number, seed: number) {
    this.sim = sim;
    this.traffic = traffic;
    this.tracks = tracks;
    this.inter = inter;
    this.rate = rate;
    this.rng = new Rng(seed ^ 0x1c1d);
    this.timer = rate > 0 ? 40 + this.rng.range(0, 60 / rate) : Infinity;
  }

  reset(): void {
    this.log.length = 0;
    this.pending = null;
    this.timer = this.rate > 0 ? 40 + this.rng.range(0, 60 / this.rate) : Infinity;
  }

  /** Stage an incident now (dev hook, tests). Returns false when nothing suitable exists ahead of the player. */
  force(kind: IncidentKind, time: number, player: TramView | undefined): boolean {
    if (player === undefined) return false;
    return this.stage(kind, time, player, true);
  }

  step(dt: number, time: number, trams: readonly TramView[]): void {
    const player = trams.find((t) => t.player);
    if (player === undefined) return;
    if (this.pending !== null) {
      if (time > this.pending.until || this.stage(this.pending.kind, time, player, false)) this.pending = null;
    }
    this.timer -= dt;
    if (this.timer > 0 || this.rate <= 0) return;
    this.timer = (60 / this.rate) * this.rng.range(0.6, 1.4);
    const kinds: IncidentKind[] = [Incident.BlockedCrossing, Incident.VanTooClose, Incident.LateTurn, Incident.TrackCyclist, Incident.LateTurn];
    const kind = kinds[this.rng.int(kinds.length)];
    if (!this.stage(kind, time, player, false)) this.pending = { kind, until: time + 60 };
  }

  private zonesAhead(player: TramView, min: number, max: number): TramZone[] {
    const out: TramZone[] = [];
    for (const z of this.traffic.net.zones) {
      if (!z.lane.car) continue;
      for (const tm of z.tracks) {
        if (tm.track !== player.trackIdx) continue;
        const ahead = tm.s - player.s;
        if (ahead >= min && ahead <= max) {
          out.push(z);
          break;
        }
      }
    }
    return out;
  }

  private stage(kind: IncidentKind, time: number, player: TramView, immediate: boolean): boolean {
    const rng = this.rng;
    const brake = (player.v * player.v) / (2 * 1.0);
    const min = Math.max(70, brake * 1.6 + 40);
    if (kind === Incident.TrackCyclist) return this.stageCyclist(time, player, min);
    const zs = this.zonesAhead(player, immediate ? 60 : min, 420);
    if (zs.length === 0) return false;
    const zone = zs[rng.int(zs.length)];
    const lane = zone.lane;
    if (kind === Incident.LateTurn) {
      // wait for a vehicle already on its way to the crossing, with a tram a little too close
      for (const v of lane.vehs) {
        if (v.incident !== Incident.None || v.v < 2.5 || v.spec.bike) continue;
        const d = zone.a - v.s;
        if (d < 10 || d > 45) continue;
        const tClear = (zone.b - zone.a + v.len + 2.0) / Math.max(v.v + 1.0, 3.0) + 1.0;
        let eta = Infinity;
        for (const tm of zone.tracks) for (const tv of [player]) if (tv.trackIdx === tm.track) eta = Math.min(eta, (tm.s - 4 - tv.s) / Math.max(tv.v, 2.5));
        if (eta > tClear + 0.2 && eta < tClear + 1.5 + (immediate ? 3 : 0)) {
          v.incident = Incident.LateTurn;
          v.ignoreZone = zone;
          this.note(kind, zone.x, zone.z, time, time + 12);
          return true;
        }
      }
      return false;
    }
    // stopped-vehicle incidents: bring a vehicle to the crossing from a safe distance
    const kindV = kind === Incident.VanTooClose ? (rng.chance(0.5) ? VehicleKind.Van : VehicleKind.Truck) : rng.chance(0.2) ? VehicleKind.Suv : VehicleKind.Car;
    const sSpawn = Math.max(3, zone.a - rng.range(34, 60));
    if (zone.a - sSpawn < 12) return false;
    if (!this.traffic.spawnOn(lane, kindV, sSpawn, 6.5, true)) return false;
    const v = this.traffic.active[this.traffic.active.length - 1];
    v.incident = kind;
    v.incidentZone = zone;
    v.ignoreZone = zone;
    if (kind === Incident.BlockedCrossing) {
      v.incidentS = (zone.a + zone.b) / 2 + v.len / 2;
      v.incidentHold = 1.5 + rng.range(0, 2);
    } else {
      v.incidentS = zone.a + 1.1;
      v.incidentHold = 25 + rng.range(0, 35);
    }
    this.traffic.stats.incidents++;
    this.note(kind, zone.x, zone.z, time, time + 90);
    return true;
  }

  private stageCyclist(time: number, player: TramView, min: number): boolean {
    const tg = this.tracks.tracks[player.trackIdx];
    const rng = this.rng;
    for (let tries = 0; tries < 12; tries++) {
      const s = player.s + rng.range(Math.max(120, min), Math.max(220, min + 100));
      if (s > tg.path.length - 150) continue;
      const surf = tg.path.surfaceAt(s);
      if (surf !== 'grass' && surf !== 'ballast') continue;
      if (tg.path.surfaceAt(s + 120) !== surf) continue;
      const r: TrackRider = {
        id: this.riderId++, trackIdx: player.trackIdx, s, lat: rng.range(-0.35, 0.35), v: rng.range(4.2, 6.2), leaveAt: rng.range(140, 320), leaving: false,
        x: 0, z: 0, yaw: 0, px: 0, pz: 0, pyaw: 0, born: s,
      };
      const pt = tg.path.offsetPoint(s, r.lat, 0);
      r.x = r.px = pt[0];
      r.z = r.pz = pt[2];
      r.yaw = r.pyaw = tg.path.yawAt(s);
      this.inter.riders.push(r);
      this.note(Incident.TrackCyclist, r.x, r.z, time, time + 80);
      return true;
    }
    return false;
  }

  private note(kind: IncidentKind, x: number, z: number, t: number, until: number): void {
    this.log.push({ kind, name: INCIDENT_NAMES[kind] ?? 'incident', x, z, t, until });
    if (this.log.length > 40) this.log.shift();
  }
}
