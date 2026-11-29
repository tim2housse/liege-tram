# Tram de Liège — simulator architecture

Goal: the most realistic browser simulator possible of the Liège tram (line T1, CAF Urbos), driven from the
cab through a living city, with day/night and weather. First playable target: one hyper-detailed segment,
**Général Leman → Place Saint-Lambert**, playable in both directions. Targets: Chrome/Safari on Apple Silicon (primary) and Meta Quest
via WebXR (same code, lower quality tier). UI language: French.

## Stack

TypeScript (strict, `erasableSyntaxOnly`: no enums / parameter properties / namespaces), Vite, three.js r187
with `WebGLRenderer` (WebGL2 — chosen over WebGPU because WebXR on Quest is mature there), Web Audio, vitest.
Imports use explicit `.ts` extensions. Node 24 runs `.ts` tools directly (`node tools/x.ts`).

## Layers and the one rule that matters

```
tools/pipeline  ──writes──▶ public/data/*   (offline; open data → engine-agnostic JSON + binaries)
src/world/schema.ts          data contract (pipeline ↔ runtime)
src/core/**                  simulation: NO three.js, NO DOM, NO Web Audio. Pure TS, deterministic fixed step.
src/render/**                three.js views of core state + world data
src/audio/**                 Web Audio, fully procedural (no samples required)
src/input/**                 keyboard / gamepad / XR controllers → TramControlState
src/ui/**                    DOM HUD + menus (desktop). In VR the cab's own displays carry the information.
src/xr/**                    WebXR session, VR cab interaction
src/app/**                   composition root, game loop, modes (orchestrator)
```

`src/core` must stay free of browser and three.js imports: it is what gets reused by a native VR client, by
tests, and by replays. Render/audio/ui only *read* core state and react to `SimEvent`s; they never drive
simulation outcomes. Core runs at a fixed 120 Hz step; render interpolates.

Shared contracts — **read these first, never edit them** (propose changes in your final report):
`src/core/contracts.ts`, `src/world/schema.ts`, `src/render/context.ts`, `src/render/sandbox.ts`.

Coordinate frame everywhere: metres, +X east, +Y up, +Z south (north = −Z). `yaw = 0` faces −Z, positive is
counter-clockwise seen from above. SI units internally; km/h only for display.

## Module ownership (one owner per directory; write only inside what you own)

| Module | Directory | Public entry (`index.ts`) |
|---|---|---|
| Data pipeline | `tools/pipeline/`, `public/data/` | `npm run data` → `public/data/world.json` (+ `.bin`) matching `WorldData` |
| Reference dossier | `docs/reference/` | markdown facts with sources |
| Core track + tram | `src/core/events.ts`, `src/core/track/`, `src/core/tram/` | `EventBus`, `createTrackPath(data)`, `URBOS_LIEGE`, `Tram`, `defaultControls()` |
| Core environment | `src/core/env/` | `Environment` (`state: EnvState`, `step(dt)`, `setTime`, `setWeather`) |
| Sky & weather render | `src/render/env/` | `createSkyEnvironment(ctx)` → `{ update(env, dt), sunLight, uniforms, dispose }` |
| Tram model | `src/render/tram/` | `createTramModel(spec, quality)` → `{ root, cabEye, update(state, controls, env, dt) }` |
| Audio | `src/audio/` | `createAudio()` → `{ resume(), update(dt, frame), onEvent(e), setMasterVolume(v) }` |
| Input | `src/input/` | `createInput(target)` → `{ update(dt): TramControlState, onAction(fn), bindings }` |
| HUD | `src/ui/` | `createHud(root)` → `{ update(view), showHelp(bool) }` |
| World render (later) | `src/render/world/<part>/` | track, ground/roads, buildings, vegetation, furniture, stations, landmarks |
| City life (later) | `src/core/traffic/`, `src/core/peds/`, `src/render/life/` | vehicles, pedestrians, other trams |

Each module also owns `dev/<module>.html` + `dev/<module>.ts` (a sandbox built on `createSandbox()` from
`src/render/sandbox.ts`) and `public/assets/<module>/`.

## Working rules

- A shared Vite dev server is already running on **http://localhost:5173** — do not start another, do not run
  `npm install` (ask for a dependency in your report; three's `three/addons/*` and `postprocessing` are installed).
- Verify, don't assume: `npx tsc --noEmit` (only errors in your own files are yours — other modules are being
  written at the same time), `npx vitest run <your dir>` for core logic, and for anything visible take
  screenshots with `node tools/shot.mjs dev/<module>.html shots/<module>/<name>.png --wait=4000` then **look at
  the PNG** (Read tool) and iterate until it actually looks right. The script fails on console errors.
  `--eval="js"` runs code in the page first (`window.sandbox` exposes renderer/scene/camera/controls); add your
  own `window.<module>` debug hooks for time of day, camera presets, etc.
- Realism bar: physically based materials, real dimensions, real-world colours, no placeholder cubes left in
  what you ship. Prefer geometry + procedural (canvas/shader) textures generated at runtime; CC0 assets
  (Poly Haven, ambientCG) are allowed if small (≤1k textures, jpg/webp, a few MB per module) — list every
  downloaded file with URL and licence in `public/assets/<module>/SOURCES.md`.
- Performance is part of realism: instancing and merged geometry, no per-frame allocation in `update` paths,
  honour `QualitySettings` (`quest` tier must stay cheap: no post-processing, few draw calls, no real-time shadows).
- Everything visible must work for every `EnvState`: noon, dusk, night, rain. Emissive parts (lamps, windows,
  displays) follow `env.streetLights` / `env.windowsLit` / the tram's own controls.
- No git commits (the orchestrator commits). No docs other than what your brief asks for.
- Final report: what you built, the public API as implemented, how you verified it (paths of screenshots worth
  looking at), known gaps, and any contract change you need. Keep it short and factual; say plainly what does
  not work yet.

## World parts (city rendering)

The city is rendered by independent **parts**, each in `src/render/world/<part>/index.ts` default-exporting a
`WorldPartFactory` (contract and conventions: `src/render/world/types.ts` — read every comment). Parts are
discovered and isolated by `src/render/world/index.ts`. Data: `public/data/world.json` (`WorldData`), statistics
via `node tools/pipeline/validate.ts`, top-down debug maps in `shots/data/*.png`.

| Part | Owns | Notes |
|---|---|---|
| `track` | rails, track bed (within 1.6 m of each centreline), turnouts, catenary poles and wires, tram signals, speed boards | catenary only inside `TrackData.catenary` |
| `ground` | terrain, carriageways, kerbs, pavements, markings, plazas, parks, water, bridges, distant backdrop | everything outside the track's strip |
| `buildings` | all `BuildingData` not claimed in `landmark-ids.ts` | façades, roofs, shopfronts, lit windows |
| `vegetation` | `TreeData`, hedges, lawn detail, seasonal leaves | |
| `furniture` | `FurnitureData` except `shelter`, `ticketMachine`, `tramSignal`, `catenaryPole`; street lighting | the ONLY part allowed real `PointLight`/`SpotLight`s (fixed-size pool) |
| `stations` | platforms, shelters, totems, ticket machines, signage, passenger information | |
| `landmarks` | hand-modelled buildings and monuments listed in `landmark-ids.ts` | |
| `life` | vehicles, pedestrians, other trams (views of `src/core/life`) | |
| `massing` | grey context blocks for sandboxes only | never shipped in the app |

**Sandbox**: each part has `dev/world-<part>.html` + `.ts` built on `createWorldSandbox` from
`src/render/world/harness.ts` (read its header: views `cab|chase|side|aerial|walk|orbit`, URL parameters
`s`, `view`, `time`, `day`, `weather`, `q`, `parts`, `massing`, `hold`, `tram`, and `window.world` hooks incl.
`whenReady()`, `stats()`, `cam()`, `teleport()`). The sandbox runs the real simulation on autopilot. Use
`?massing=1` to see your part in context until the neighbouring parts exist, and try `?parts=<yours>,<theirs>`
with the other real parts as they appear on disk. Screenshot recipe:
`node tools/shot.mjs "dev/world-<part>.html?massing=1&view=cab&s=1200&time=15" shots/world-<part>/<name>.png --wait=9000 --eval="window.world.whenReady().then(() => window.world.stats())"`.
The machine is shared by several agents: shots can be slow or interrupted by hot reload — just rerun.

**Rules for every part**
- Ground contact: Y always from `build.ground.heightAt(x, z)`; never from the Y stored in the data (bridges and
  water excepted). Coplanar surfaces stack with `applyLayer`, real steps are real geometry (`DIM`).
- Look at the real place first: `docs/reference/segment-guillemins-saint-lambert.md`, `docs/reference/line.md`
  and the photographs in `docs/reference/photos/` (open them with the Read tool; they show rails in grass,
  catenary poles, platforms, shelters, paving, façades, trees). Fetch more reference photos from Wikimedia Commons
  when you need them (how: `docs/reference/photos/SOURCES.md`). Build what the photographs show, not a generic city.
- The player sees the world mostly from the cab (eye 2.3 m above rail, looking along the track, 0–50 km/h), so
  spend detail within ~40 m of the tracks and at eye level; simplify with distance (`BuildingData.trackDist`,
  distance to `frame.focusPos`), and keep what is beyond `ctx.quality.drawDistance` out of the frame.
- Chunk geometry spatially (merged meshes or instancing per ~150–250 m tile with correct bounding volumes so
  frustum culling works); a few shared materials; textures procedural (canvas/shader) or small CC0 files.
- Budgets when looking along the boulevard from the cab, `high` tier / `quest` tier — draw calls and triangles
  **in view**: track 15 / 150k and 8 / 30k; ground 30 / 300k and 10 / 40k; buildings 60 / 800k and 20 / 80k;
  vegetation 20 / 400k and 8 / 40k; furniture 30 / 200k and 10 / 30k; stations 15 / 100k and 6 / 20k;
  landmarks 20 / 200k and 8 / 30k. Build time at load: a few hundred ms per part; if you need more, precompute
  offline (a script under `tools/bake-<part>/` writing `public/data/<part>.*`) or time-slice, and report it.
- Every `EnvState`: sunny noon, low sun, dusk, night, rain, snow. Ground-like surfaces use
  `build.sky.applyWetness(material, …)`. Night levels (tone-mapped scene, see `src/render/env`): lamp-head
  emissive ≈ 40, lit windows ≈ 1.2 × `env.windowsLit`, signs/displays 2–6; drive them from
  `build.sky.uniforms` so nothing is updated per object per frame. Only `furniture` creates real lights.
- Shadows: near geometry casts and receives; the sun shadow covers ~110 m around the focus, so do not make
  distant chunks cast.
- `update(frame)` must not allocate and should do almost nothing; no per-object JS work per frame.
