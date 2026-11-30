import type { Vec2 } from '../contracts.ts';

/** What the pedestrian and traffic systems know about each running (visible) tram, refreshed every tick. */
export interface TramView {
  index: number;
  id: string;
  player: boolean;
  trackIdx: number;
  trackId: string;
  /** nose arc-length */
  s: number;
  v: number;
  length: number;
  /** the bell is ringing (player: bell events, AI: driver) */
  bell: boolean;
  /** the horn is sounding */
  horn: boolean;
}

export interface LifeEnv {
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
  /** street lighting is on (dusk .. dawn) */
  streetLights: boolean;
}

export interface LifeOptions {
  seed?: number;
  /** Agents live within this distance of the focus (the player's tram), metres. Default 320. */
  radius?: number;
  /** Budgets. Defaults: 200 vehicles, 240 pedestrians (`DEFAULT_MAX_*` in index.ts). A headset tier can pass e.g. 40 / 60. */
  maxVehicles?: number;
  maxPedestrians?: number;
  /** Overall density multiplier (default 1) and per-system multipliers. */
  density?: number;
  vehicleDensity?: number;
  pedestrianDensity?: number;
  parkedDensity?: number;
  /** Incidents per minute near the player (default 0.1; 0 disables). */
  incidentRate?: number;
  /** Agent update rate, Hz (default 20). */
  tickHz?: number;
  /** 0 = Monday .. 6 = Sunday; default derived from the environment's dayOfYear. */
  weekday?: number;
  traffic?: boolean;
  pedestrians?: boolean;
}

export type { Vec2 };
