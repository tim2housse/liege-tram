/**
 * Stations sandbox. Chainage is measured from the generated main-out track start and changes when the segment origin changes.
 * Use a current stop's `s` value when setting the `s` query parameter.
 */
import { createWorldSandbox } from '../src/render/world/harness.ts';
import stations from '../src/render/world/stations/index.ts';

void createWorldSandbox({ parts: [], extraParts: [stations] }).then((sb) => {
  // the massing part draws its own magenta platforms: hide them, ours are the real ones
  sb.world.group.traverse((o) => {
    if ((o as { isMesh?: boolean }).isMesh && o.name === 'stations') o.visible = false;
  });
});
