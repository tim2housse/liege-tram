/**
 * 'landmarks' world part: hand-modelled buildings and monuments that make the place unmistakably Liège, replacing
 * the generic `buildings` for the ids listed in `../landmark-ids.ts`.
 *
 *   guillemins.ts   Gare de Liège-Guillemins (Calatrava vault, undercroft, platforms and canopies) + far version
 *   paradis.ts      Tour Paradis / Tour des Finances (118 m sail-shaped glass tower, mast) + far version
 *   monuments.ts    boulevard d'Avroy: monument Charles Rogier, equestrian Charlemagne, Monument national à la Résistance
 *   opera.ts        Opéra Royal de Wallonie (neoclassical front, colonnade, pediment, the dark 2012 stage box)
 *   lambert.ts      Palais des Princes-Évêques (Place Saint-Lambert façade, wings, roofs, clock turret)
 *   stadium.ts      Stade Maurice-Dufrasne (red exterior, open canopy and seating bowl)
 *
 * Materials (materials.ts) are procedural and driven by the sky uniforms (night lighting, wetness, snow).
 * update(): per landmark, a camera-distance test switching near / far / hidden (no allocation).
 */
import { Group } from 'three';
import type { WorldBuildContext, WorldFrame, WorldPart, WorldPartFactory } from '../types.ts';
import type { BuildEnv, Landmark } from './common.ts';
import { buildGuillemins } from './guillemins.ts';
import { buildParadis } from './paradis.ts';
import { buildMonuments } from './monuments.ts';
import { buildOpera } from './opera.ts';
import { buildLambert } from './lambert.ts';
import { buildStandardStadium } from './stadium.ts';
import { createLandmarkMaterials } from './materials.ts';

const factory: WorldPartFactory = (build: WorldBuildContext): WorldPart => {
  const { ctx, ground, world, sky } = build;
  const q = ctx.quality;
  const cheap = q.tier === 'quest';
  const group = new Group();
  group.name = 'landmarks';
  const mats = createLandmarkMaterials(sky, cheap);
  const trackDist = (x: number, z: number) => ground.corridorDistance(x, z);
  const env: BuildEnv = { ground, world, mats, cheap, shadows: q.shadows, trackDist };

  const list: Landmark[] = [];
  const add = (f: (e: BuildEnv) => Landmark | null) => {
    try {
      const l = f(env);
      if (!l) return;
      list.push(l);
      group.add(l.near);
      if (l.far) {
        l.far.visible = false;
        group.add(l.far);
      }
    } catch (e) {
      console.warn('[landmarks] build failed', e);
    }
  };
  add(buildGuillemins);
  add(buildParadis);
  add(buildOpera);
  add(buildLambert);
  add(buildStandardStadium);
  try {
    for (const l of buildMonuments(env)) add(() => l);
  } catch (e) {
    console.warn('[landmarks] monuments failed', e);
  }

  const draw = q.drawDistance;
  return {
    name: 'landmarks',
    group,
    update(frame: WorldFrame) {
      const c = frame.camera.position;
      for (let i = 0; i < list.length; i++) {
        const l = list[i];
        const d = Math.hypot(c.x - l.center[0], c.y - l.center[1], c.z - l.center[2]);
        const hide = d > Math.min(l.hideFrom, draw * 1.2);
        const useFar = !!l.far && d > l.farFrom;
        l.near.visible = !hide && !useFar;
        if (l.far) l.far.visible = !hide && useFar;
      }
    },
    dispose() {
      group.traverse((o) => {
        const m = o as unknown as { geometry?: { dispose(): void } };
        m.geometry?.dispose();
      });
      mats.dispose();
    },
  };
};

export default factory;
