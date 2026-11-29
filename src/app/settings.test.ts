import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadSettings } from './settings.ts';

describe('loadSettings', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('preserves the selected stop when migrating settings to the expanded route', () => {
    const values = new Map([['liege-tram.settings.v1', JSON.stringify({ startStop: 2, mode: 'ride' })]]);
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

    expect(settings.startStop).toBe(3);
    expect(settings.mode).toBe('ride');
    expect(JSON.parse(values.get('liege-tram.settings.v2')!).startStop).toBe(3);
  });
});
