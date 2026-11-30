/**
 * Persisted user settings (localStorage) and URL overrides.
 *
 * URL parameters (all optional, override the saved settings for this session only):
 *   ?q=quest|low|medium|high|ultra   quality tier (skips the automatic choice)
 *   ?mode=drive|ride  ?time=<hours>  ?weather=<WeatherKind>  ?day=<1..365>  ?clock=<sim s per real s, default 1>
 *   ?play=1           skip the title menu (start immediately; automation)   ?cam=cab|saloon|chase|trackside|drone|orbit
 *   ?start=<stop index or id>   restart station          ?debug=1   dev overlay      ?post=0  no post-processing
 *   ?ao=0 ?bloom=0    disable one effect                 ?mute=1    master volume 0
 */
import type { QualityTier, WeatherKind } from '../core/contracts.ts';
import type { HudLayout, MenuSettings } from '../ui/index.ts';

const KEY = 'liege-tram.settings.v3';
const LEGACY_KEYS = [
  { key: 'liege-tram.settings.v2', startOffset: 4, stopCount: 9 },
  { key: 'liege-tram.settings.v1', startOffset: 5, stopCount: 8 },
] as const;

export interface StoredSettings extends MenuSettings {
  /** True once the user picked a quality tier in the menu (otherwise the automatic choice is used). */
  qualityPinned: boolean;
  /** Last automatic choice, with the GPU it was measured on. */
  autoQuality?: { tier: QualityTier; gpu: string; at: number };
  camera?: string;
  /** HUD layout per view class (Tab cycles the current one): inside the tram (cab, saloon) / external cameras. */
  hudInside: HudLayout;
  hudOutside: HudLayout;
  /** Stop index the run starts / restarts from (pause and title menus). */
  startStop: number;
}

const LAYOUTS: HudLayout[] = ['full', 'minimal', 'off'];

export const WEATHERS: WeatherKind[] = ['clear', 'partlyCloudy', 'overcast', 'drizzle', 'rain', 'storm', 'fog', 'snow'];
const TIERS: QualityTier[] = ['quest', 'low', 'medium', 'high', 'ultra'];

export const DEFAULTS: StoredSettings = {
  mode: 'drive',
  timeOfDay: 12.5,
  weather: 'clear',
  quality: 'high',
  volume: 0.8,
  bloom: 1,
  assists: { autoDeadman: true, autoStart: true, autoPantograph: true, simplifiedDoors: false },
  qualityPinned: false,
  hudInside: 'minimal',
  hudOutside: 'full',
  startStop: 0,
};

export function loadSettings(): StoredSettings {
  let s: StoredSettings = structuredClone(DEFAULTS);
  let migrated = false;
  try {
    const current = localStorage.getItem(KEY);
    const legacy = current === null
      ? LEGACY_KEYS.map((version) => ({ ...version, raw: localStorage.getItem(version.key) })).find((version) => version.raw !== null)
      : undefined;
    const raw = current ?? legacy?.raw ?? null;
    if (raw) {
      const p = JSON.parse(raw) as Partial<StoredSettings>;
      s = { ...s, ...p, assists: { ...s.assists, ...(p.assists ?? {}) } };
      if (legacy) {
        const previousStop = typeof p.startStop === 'number' && Number.isInteger(p.startStop) && p.startStop >= 0 && p.startStop < legacy.stopCount
          ? p.startStop
          : 0;
        s.startStop = previousStop + legacy.startOffset;
        migrated = true;
      }
    }
  } catch {
    /* private mode / corrupted: defaults */
  }
  if (!WEATHERS.includes(s.weather)) s.weather = 'clear';
  if (!TIERS.includes(s.quality)) s.quality = 'high';
  if (!(s.timeOfDay >= 0 && s.timeOfDay < 24)) s.timeOfDay = DEFAULTS.timeOfDay;
  if (!(s.volume >= 0 && s.volume <= 1)) s.volume = DEFAULTS.volume;
  if (s.mode !== 'drive' && s.mode !== 'ride') s.mode = 'drive';
  if (!(s.bloom >= 0 && s.bloom <= 2)) s.bloom = 1;
  if (!LAYOUTS.includes(s.hudInside)) s.hudInside = DEFAULTS.hudInside;
  if (!LAYOUTS.includes(s.hudOutside)) s.hudOutside = DEFAULTS.hudOutside;
  if (!(Number.isInteger(s.startStop) && s.startStop >= 0 && s.startStop < 32)) s.startStop = 0;
  if (migrated) saveSettings(s);
  return s;
}

export function saveSettings(s: StoredSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* ignore */
  }
}

export interface UrlOptions {
  quality: QualityTier | null;
  mode: 'drive' | 'ride' | null;
  time: number | null;
  day: number | null;
  clock: number | null;
  weather: WeatherKind | null;
  play: boolean;
  camera: string | null;
  start: string | number | null;
  debug: boolean;
  post: boolean;
  ao: boolean;
  bloom: boolean;
  mute: boolean;
}

export function urlOptions(): UrlOptions {
  const p = new URLSearchParams(location.search);
  const num = (k: string): number | null => (p.has(k) && p.get(k) !== '' && Number.isFinite(Number(p.get(k))) ? Number(p.get(k)) : null);
  const q = p.get('q') as QualityTier | null;
  const w = p.get('weather') as WeatherKind | null;
  const m = p.get('mode');
  const st = p.get('start');
  return {
    quality: q && TIERS.includes(q) ? q : null,
    mode: m === 'drive' || m === 'ride' ? m : null,
    time: num('time'),
    day: num('day'),
    clock: num('clock'),
    weather: w && WEATHERS.includes(w) ? w : null,
    play: p.get('play') === '1',
    camera: p.get('cam'),
    start: st === null ? null : Number.isFinite(Number(st)) ? Number(st) : st,
    debug: p.get('debug') === '1',
    post: p.get('post') !== '0',
    ao: p.get('ao') !== '0',
    bloom: p.get('bloom') !== '0',
    mute: p.get('mute') === '1',
  };
}
