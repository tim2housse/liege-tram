import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSettings } from './settings.ts';

describe('loadSettings', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['liege-tram.settings.v1', 7],
    ['liege-tram.settings.v2', 6],
  ])('preserves the selected stop when migrating %s settings to the Standard route', (key, expectedStop) => {
    const values = new Map([[key, JSON.stringify({ startStop: 2, mode: 'ride' })]]);
    const storage: Storage = {
      get length() {
        return values.size;
      },
      clear: () => values.clear(),
      getItem: (key) => values.get(key) ?? null,
      key: (index) => [...values.keys()][index] ?? null,
      removeItem: (key) => values.delete(key),
      setItem: (key, value) => values.set(key, value),
    };
    vi.stubGlobal('localStorage', storage);

    const settings = loadSettings();

    expect(settings.startStop).toBe(expectedStop);
    expect(settings.mode).toBe('ride');
    expect(JSON.parse(values.get('liege-tram.settings.v3')!).startStop).toBe(expectedStop);
  });
});
