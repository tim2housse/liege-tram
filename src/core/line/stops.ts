/** Stop points of a line on one track, derived from `StationData` platforms. */
import type { StationData } from '../../world/schema.ts';

export interface StopPoint {
  id: string;
  name: string;
  /** Arc-length where the nose must stop. */
  s: number;
  /** Platform side relative to the direction of travel. */
  side: 'left' | 'right';
  /** True for the last stop of the track (terminus of the simulated segment). */
  terminal: boolean;
}

export interface LineStop extends StopPoint {
  /** Position in the sorted list of stops on this track. */
  index: number;
  /** Relative passenger generation / attraction of the station (1 = ordinary stop). */
  importance: number;
  first: boolean;
}

const HUB = /gare|guillemins|saint-lambert|op[eé]ra|centre|h[oô]pital|universit|expo|march[eé]|atlas|place|standard|coronmeuse/i;

/** Heuristic station importance from its name and position (data has no ridership). Deterministic. */
export function stationImportance(name: string, index: number, count: number): number {
  let v = 1;
  if (HUB.test(name)) v += 0.35;
  if (/gare|guillemins|saint-lambert|expo/i.test(name)) v += 0.5;
  if (index === 0 || index === count - 1) v += 0.3;
  return v;
}

/** Platforms of `trackId`, sorted by stop position. `minNoseS` keeps stops reachable when the tram must fit on the track. */
export function collectStops(stations: readonly StationData[], trackId: string, minNoseS = 0): LineStop[] {
  const raw: { id: string; name: string; s: number; side: 'left' | 'right' }[] = [];
  for (const st of stations) {
    for (const p of st.platforms) {
      if (p.trackId === trackId) raw.push({ id: st.id, name: st.name, s: Math.max(p.stopS, minNoseS), side: p.side });
    }
  }
  raw.sort((a, b) => a.s - b.s);
  return raw.map((r, i) => ({
    ...r,
    index: i,
    terminal: i === raw.length - 1,
    first: i === 0,
    importance: stationImportance(r.name, i, raw.length),
  }));
}
