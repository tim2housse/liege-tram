/**
 * End-to-end drive of the real app (index.html) through Playwright, with real GPU rendering (same flags as
 * tools/shot.mjs) against the shared dev server on :5173.
 *
 *   node dev/app-e2e.ts [scenario ...] [--out=shots/app] [--size=1600x900] [--dpr=1] [--q=high]
 *
 * Scenarios (default: all): landing, title, extension, drive, views, hud, dusk, night, rain, weather, summary, matrix, perf
 * (index.html with any URL parameter skips the landing page: every scenario but 'landing' enters directly.)
 * Every console error / page error fails the run (listed at the end). Screenshots go to --out.
 */
import { chromium, type Page } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const opt = Object.fromEntries(args.filter((a) => a.startsWith('--')).map((a) => a.replace(/^--/, '').split(/=(.*)/s).slice(0, 2)));
const scenarios = args.filter((a) => !a.startsWith('--'));
const want = (s: string) => scenarios.length === 0 || scenarios.includes(s);
const out = opt.out ?? 'shots/app';
const [W, H] = (opt.size ?? '1600x900').split('x').map(Number);
const dpr = Number(opt.dpr ?? 1);
const BASE = 'http://localhost:5173/index.html';
mkdirSync(out, { recursive: true });

const errors: string[] = [];
const log: string[] = [];
const note = (s: string) => {
  console.log(s);
  log.push(s);
};

const browser = await chromium.launch({
  headless: true,
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-unsafe-webgpu', '--autoplay-policy=no-user-gesture-required'],
});

/** Other agents edit files while we drive: never let Vite's HMR reload the page under the test. */
async function noHmr(page: Page): Promise<void> {
  await page.addInitScript(() => {
    if (location.origin !== 'http://localhost:5173') return;
    localStorage.removeItem('liege-tram.settings.v1');
    localStorage.removeItem('liege-tram.settings.v2');
    localStorage.removeItem('liege-tram.settings.v3');
  });
  await page.routeWebSocket(/.*/, () => {
    /* swallow: the Vite client sees a silent socket */
  });
}

async function open(query: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: dpr });
  await noHmr(page);
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`[${query}] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`[${query}] ${String(e)}`));
  const t0 = Date.now();
  await page.goto(`${BASE}?${query}`, { waitUntil: 'load' });
  await page.waitForFunction(() => (window as unknown as { app?: { state: string } }).app?.state !== undefined, null, { timeout: 120_000, polling: 250 });
  const timings = await page.evaluate(() => (window as unknown as { app: { timings: unknown } }).app.timings);
  note(`opened ?${query} in ${Date.now() - t0} ms · app timings ${JSON.stringify(timings)}`);
  return page;
}

const shot = async (page: Page, name: string) => {
  await page.screenshot({ path: `${out}/${name}.png` });
  note(`  shot ${out}/${name}.png`);
};
const ev = <T>(page: Page, js: string): Promise<T> => page.evaluate(js) as Promise<T>;
const appState = (page: Page) =>
  ev<{ state: string; s: number; v: number; doors: string; next: string; dist: number; panto: number; src: string; score: number; mode: string; cam: string }>(
    page,
    `(() => { const a = window.app, st = a.sim.player.state, lv = a.sim.line.view; return { state: a.state, s: +st.s.toFixed(1), v: +(st.v*3.6).toFixed(1), doors: st.doorsRight.phase, next: lv.hasNextStop ? lv.nextStop.name : '-', dist: lv.hasNextStop ? +lv.nextStop.distance.toFixed(1) : 0, panto: +st.pantograph.toFixed(2), src: st.powerSource, score: a.sim.line.score.total, mode: a.sim.mode, cam: a.rig.current }; })()`,
  );
const stopS = (page: Page, id: string) => ev<number>(page, `window.app.sim.stops.get('main-out').find((s) => s.id === '${id}').s`);
const legacyS = async (page: Page, s: number) => (await stopS(page, 'gare-des-guillemins')) + s - 203.2;
const teleportLegacy = async (page: Page, s: number, v: number) => ev(page, `window.app.teleport(${await legacyS(page, s)}, ${v})`);
const hold = async (page: Page, key: string, ms: number) => {
  await page.keyboard.down(key);
  await page.waitForTimeout(ms);
  await page.keyboard.up(key);
};
const tap = async (page: Page, key: string) => {
  await page.keyboard.press(key);
  await page.waitForTimeout(120);
};
/** Settle the frame (sky adaptation, streaming, AO/bloom) before a screenshot. */
const settle = (page: Page, ms = 1500) => page.waitForTimeout(ms);

/** Drive with the master controller toward a stop `distance` metres ahead: accelerate, coast, brake to the mark. */
async function driveToStop(page: Page, target: string): Promise<void> {
  const t0 = Date.now();
  let phase = 'accel';
  while (Date.now() - t0 < 180_000) {
    const s = await appState(page);
    const v = s.v / 3.6;
    // until the target is the next stop (still standing at the previous one), the distance to brake for is far away
    const d = s.next === target ? s.dist : 1e4;
    const brakeDist = (v * v) / (2 * 0.9) + v * 1.2; // comfortable 0.9 m/s² plus reaction
    if (s.next === '-' || (s.next === target && d < 1.2 && v < 0.3)) break;
    if (d - brakeDist < 4 || d < 3) {
      if (phase !== 'brake') {
        phase = 'brake';
        await tap(page, 'KeyX');
      }
      // proportional braking by holding S briefly
      const need = v > 0.1 ? (v * v) / (2 * Math.max(0.5, d - 0.6)) : 0;
      if (need > 0.7) await hold(page, 'KeyS', 140);
      else if (need < 0.4 && v > 1.5) await hold(page, 'KeyW', 60);
      else await page.waitForTimeout(100);
      if (v < 0.05 && d > 2) {
        // stopped short: creep
        await tap(page, 'KeyX');
        await hold(page, 'KeyW', 400);
        phase = 'creep';
      }
    } else if (v < 11.5) {
      if (phase !== 'accel') {
        phase = 'accel';
        await tap(page, 'KeyX');
      }
      await hold(page, 'KeyW', 250);
    } else {
      if (phase !== 'coast') {
        phase = 'coast';
        await tap(page, 'KeyX');
      }
      await page.waitForTimeout(200);
    }
  }
  // hold the brake at standstill
  await tap(page, 'KeyC');
  const s = await appState(page);
  note(`  → ${target}: stopped at ${s.dist} m from the mark (${s.next}), ${((Date.now() - t0) / 1000).toFixed(0)} s real time`);
}

// ───────────────────────────── scenarios ─────────────────────────────

if (want('landing')) {
  // landing page → Démarrer → loading → title menu (wordmark) → run → pause: stop picker, restart there → Quitter
  const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: dpr });
  await noHmr(page);
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`[landing] ${m.text()}`);
  });
  page.on('pageerror', (e) => errors.push(`[landing] ${String(e)}`));
  await page.goto(BASE.replace('index.html', ''), { waitUntil: 'networkidle' });
  const heavy = await ev<number>(page, `performance.getEntriesByType('resource').filter((r) => /three|world\\.json|ground\\.bin/.test(r.name)).length`);
  note(`  landing: heavy requests before Démarrer: ${heavy}`);
  await shot(page, '00-landing');
  const t0 = Date.now();
  await page.click('.lp-start');
  await page.waitForFunction(() => (window as unknown as { app?: { state: string } }).app?.state === 'title', null, { timeout: 120_000, polling: 250 });
  note(`  landing → title menu in ${Date.now() - t0} ms`);
  await settle(page, 1500);
  await shot(page, '01-title');
  await page.click('text=Commencer la conduite');
  await settle(page, 2500);
  await tap(page, 'Escape');
  await settle(page, 600);
  await page.click('.mn-stop:has-text("Pont d\'Avroy")');
  await shot(page, '04-pause-menu-stop-picker');
  await page.click('text=Recommencer à Pont d\'Avroy');
  await settle(page, 3000);
  const st = await appState(page);
  note(`  restarted at Pont d'Avroy: ${JSON.stringify(st)}`);
  const pontDAvroyS = await stopS(page, 'pont-d-avroy');
  if (Math.abs(st.s - pontDAvroyS) > 40) errors.push(`[landing] restart at Pont d'Avroy put the tram at s=${st.s}, expected ${pontDAvroyS}`);
  await shot(page, '04b-restart-pont-d-avroy');
  await tap(page, 'Escape');
  await settle(page, 400);
  await page.click('.mn-btn.quit');
  await page.waitForSelector('.lp-start', { timeout: 30_000 });
  note('  Quitter → back on the landing page');
  await ev(page, `localStorage.removeItem('liege-tram.settings.v1'); localStorage.removeItem('liege-tram.settings.v2'); localStorage.removeItem('liege-tram.settings.v3')`); // the stop picker and HUD choices persist
  await page.close();
}

if (want('hud')) {
  // view-aware HUD layouts: cab = minimal, chase = full, Tab cycles the current class (remembered)
  const page = await open('time=14&weather=partlyCloudy&mode=drive&play=1&cam=cab');
  await settle(page, 4000);
  await shot(page, '16-hud-cab-minimal-at-stop');
  await tap(page, 'Digit3');
  await settle(page, 1200);
  await shot(page, '17-hud-chase-full-timetable');
  await tap(page, 'Digit1');
  await tap(page, 'Tab');
  await settle(page, 600);
  const l1 = await ev<string>(page, 'window.app.hud.layout');
  await shot(page, '18-hud-cab-off');
  await tap(page, 'Tab');
  const l2 = await ev<string>(page, 'window.app.hud.layout');
  await tap(page, 'Digit3');
  await settle(page, 300);
  const l3 = await ev<string>(page, 'window.app.hud.layout');
  note(`  HUD layouts: cab after Tab ${l1}, after Tab again ${l2}, chase ${l3}`);
  if (l1 !== 'off' || l2 !== 'full' || l3 !== 'full') errors.push(`[hud] unexpected layout cycle ${l1}/${l2}/${l3}`);
  const saved = await ev<string>(page, `localStorage.getItem('liege-tram.settings.v3')`);
  note(`  remembered: ${saved.match(/"hud\w+":"\w+"/g)?.join(' ')}`);
  await ev(page, `localStorage.removeItem('liege-tram.settings.v1'); localStorage.removeItem('liege-tram.settings.v2'); localStorage.removeItem('liege-tram.settings.v3')`);
  await page.close();
}

if (want('title')) {
  const page = await open('time=12.5&weather=clear');
  await settle(page, 2500);
  const stops = await page.locator('.mn-stop').allTextContents();
  if (!stops.some((s) => s.includes('Standard')) || !stops.some((s) => s.includes('Gare des Guillemins'))) {
    errors.push(`[title] start-stop picker is missing Standard or Guillemins`);
  }
  await shot(page, '01-title');
  await page.close();
}

if (want('extension')) {
  const page = await open('time=12.5&weather=clear&mode=ride&play=1&start=standard');
  await settle(page, 2500);
  const route = await ev<{ first: string; outEnd: string; returnStart: string; returnEnd: string; reversedStops: boolean; wireAtStandard: boolean; wireAtGuillemins: boolean; wireAtBlonden: boolean }>(
    page,
    `(() => { const a = window.app, out = a.sim.stops.get('main-out'), back = a.sim.stops.get('main-in'); const st = out.find((s) => s.id === 'standard'), gu = out.find((s) => s.id === 'gare-des-guillemins'), bl = out.find((s) => s.id === 'blonden'); return { first: out[0].id, outEnd: out[out.length - 1].id, returnStart: back[0].id, returnEnd: back[back.length - 1].id, reversedStops: out.length === back.length && out.every((s, i) => s.id === back[back.length - 1 - i].id), wireAtStandard: a.sim.playerTrack.hasCatenaryAt(st.s), wireAtGuillemins: a.sim.playerTrack.hasCatenaryAt(gu.s + 50), wireAtBlonden: a.sim.playerTrack.hasCatenaryAt(bl.s) }; })()`,
  );
  note(`  Standard extension: ${JSON.stringify(route)}`);
  if (route.first !== 'standard' || route.outEnd !== 'place-saint-lambert' || route.returnStart !== 'place-saint-lambert' || route.returnEnd !== 'standard' || !route.reversedStops || !route.wireAtStandard || route.wireAtGuillemins || !route.wireAtBlonden) {
    errors.push(`[extension] wrong endpoint, return path, or battery/catenary section: ${JSON.stringify(route)}`);
  }
  await shot(page, '01b-standard-extension');
  const guilleminsS = await stopS(page, 'gare-des-guillemins');
  await ev(page, `window.app.teleport(${guilleminsS + 50}, 0)`);
  const battery = await ev<{ source: string; panto: number }>(page, '({ source: window.app.sim.player.state.powerSource, panto: window.app.sim.player.state.pantograph })');
  if (battery.source !== 'battery' || battery.panto >= 0.1) errors.push(`[extension] battery section not active beyond Guillemins: ${JSON.stringify(battery)}`);
  await page.close();
}

if (want('drive')) {
  const page = await open('time=12.5&weather=clear&mode=drive&start=gare-des-guillemins');
  await page.click('text=Commencer la conduite');
  await settle(page, 3000);
  await shot(page, '02-cab-departure-noon');
  note(`  state ${JSON.stringify(await appState(page))}`);
  // serve Guillemins: release right doors, wait for the exchange, close, depart
  await tap(page, 'KeyD');
  await page.waitForTimeout(6000);
  await shot(page, '03-guillemins-doors-open');
  for (let i = 0; i < 20; i++) {
    const ex = await ev<number>(page, 'window.app.sim.line.view.exchangeRemaining');
    if (ex <= 0) break;
    await page.waitForTimeout(1000);
  }
  await hold(page, 'KeyG', 1500);
  await page.waitForTimeout(4000);
  note(`  after closing: ${JSON.stringify(await appState(page))}`);
  await tap(page, 'Escape');
  await settle(page, 800);
  await shot(page, '04-pause-menu');
  await tap(page, 'Escape');
  await page.waitForTimeout(500);
  await driveToStop(page, 'Petit Paradis');
  await shot(page, '05-arrival-petit-paradis');
  await tap(page, 'KeyD');
  await page.waitForTimeout(7000);
  await shot(page, '06-petit-paradis-doors-open');
  await tap(page, 'Digit2');
  await settle(page, 2000);
  await shot(page, '07-saloon-window-seat');
  await tap(page, 'Digit3');
  await settle(page, 2000);
  await shot(page, '08-chase-at-stop');
  note(`  final ${JSON.stringify(await appState(page))}`);
  await page.close();
}

if (want('views')) {
  const page = await open('time=14&weather=partlyCloudy&mode=ride&play=1');
  await teleportLegacy(page, 1300, 10);
  await settle(page, 4000);
  await tap(page, 'Digit1');
  await settle(page, 2000);
  await shot(page, '10-cab-avroy-grass');
  await tap(page, 'Digit3');
  await settle(page, 1500);
  await shot(page, '11-chase-avroy');
  await tap(page, 'Digit5');
  await settle(page, 2500);
  await shot(page, '12-drone-avroy');
  await tap(page, 'Digit4');
  await settle(page, 3000);
  await shot(page, '13-trackside');
  await tap(page, 'Digit6');
  await settle(page, 2000);
  await shot(page, '14-orbit');
  await tap(page, 'KeyM');
  await settle(page, 500);
  await shot(page, '15-photo-mode');
  await tap(page, 'KeyM');
  // take control back from the autopilot
  await tap(page, 'KeyN');
  await page.waitForTimeout(800);
  note(`  after N: ${JSON.stringify(await appState(page))}`);
  await page.close();
}

if (want('dusk')) {
  const page = await open('time=21.3&weather=clear&mode=ride&play=1');
  await teleportLegacy(page, 1500, 9);
  await settle(page, 5000);
  await shot(page, '20-cab-dusk');
  await tap(page, 'Digit3');
  await settle(page, 2000);
  await shot(page, '21-chase-dusk');
  await page.close();
}

if (want('night')) {
  const page = await open('time=23.4&weather=clear&mode=ride&play=1');
  await teleportLegacy(page, 2300, 9);
  await settle(page, 5000);
  await shot(page, '22-cab-night');
  await tap(page, 'Digit6');
  await settle(page, 2500);
  await shot(page, '23-orbit-night');
  await page.close();
}

if (want('rain')) {
  const page = await open('time=23&weather=rain&mode=ride&play=1');
  await teleportLegacy(page, 1700, 8);
  await settle(page, 6000);
  await shot(page, '24-cab-rain-night');
  await tap(page, 'Digit2');
  await settle(page, 2500);
  await shot(page, '25-saloon-rain-night');
  await tap(page, 'Digit3');
  await settle(page, 2000);
  await shot(page, '26-chase-rain-night');
  await page.close();
}

if (want('weather')) {
  const page = await open('time=12.5&weather=clear&mode=ride&play=1');
  await teleportLegacy(page, 1000, 9);
  await settle(page, 3000);
  for (let i = 0; i < 4; i++) await tap(page, 'KeyY'); // clear → … → rain (20 s transition)
  for (let i = 0; i < 8; i++) await tap(page, 'Period'); // +2 h
  await page.waitForTimeout(22000);
  await shot(page, '27-weather-and-time-hotkeys');
  note(`  env ${JSON.stringify(await ev(page, '({w: window.app.env.state.weather, rain: +window.app.env.state.rain.toFixed(2), t: +window.app.env.state.timeOfDay.toFixed(2)})'))}`);
  await page.close();
}

if (want('summary')) {
  // drive the last leg ourselves: Opéra → Place Saint-Lambert, serve the terminus, get the summary
  const page = await open('time=16&weather=overcast&mode=drive&play=1');
  await teleportLegacy(page, 2850, 0);
  await settle(page, 2000);
  await tap(page, 'KeyX');
  await driveToStop(page, 'Place Saint-Lambert');
  await tap(page, 'KeyD');
  await shot(page, '30-saint-lambert-arrival');
  for (let i = 0; i < 60; i++) {
    const ex = await ev<{ ex: number; phase: string; doors: string }>(page, '({ex: window.app.sim.line.view.exchangeRemaining, phase: window.app.sim.line.view.phase, doors: window.app.sim.player.state.doorsRight.phase})');
    if (ex.doors === 'open' && ex.ex <= 0) break;
    await page.waitForTimeout(1000);
  }
  await hold(page, 'KeyG', 1500);
  for (let i = 0; i < 20; i++) {
    if ((await ev<string>(page, 'window.app.state')) === 'summary') break;
    await page.waitForTimeout(500);
  }
  await settle(page, 800);
  await shot(page, '31-summary');
  note(`  state ${await ev<string>(page, 'window.app.state')}`);
  const returnText = await ev<string>(page, `document.querySelector('.sm-return')?.textContent?.trim() ?? ''`);
  if (!returnText.includes('Standard')) errors.push(`[summary] return button does not target Standard: ${returnText}`);
  await page.click('.sm-return');
  await page.waitForFunction(() => (window as unknown as { app?: { state: string } }).app?.state === 'running', null, { timeout: 30_000 });
  const returnTrack = await ev<string>(page, 'window.app.sim.entry.trackId');
  if (returnTrack !== 'main-in') errors.push(`[summary] return did not switch to the reverse track: ${returnTrack}`);
  await page.close();
}

if (want('matrix')) {
  // weather × time of day, from the cab and from the chase camera, at one place on Boulevard d'Avroy; contact sheets
  const page = await open('q=high&time=12.5&weather=clear&mode=ride&play=1&cam=cab&dynres=0');
  // (cut to the rain-at-night defect and its neighbours: machine-load rule; `--full` for all 36 cells)
  const full = opt.full !== undefined;
  const times: [string, number][] = full ? [['noon', 12.5], ['dusk', 21.6], ['night', 23.3]] : [['dusk', 21.6], ['night', 23.3]];
  const weathers = full ? ['clear', 'overcast', 'rain', 'storm', 'fog', 'snow'] : ['clear', 'rain', 'storm'];
  const cells: string[] = [];
  for (const cam of full ? ['cab', 'chase'] : ['cab', 'chase']) {
    await ev(page, `window.app.camera_('${cam}')`);
    for (const [tn, h] of times)
      for (const w of weathers) {
        if (!full && cam === 'chase' && (tn !== 'night' || w === 'storm')) continue;
        await teleportLegacy(page, 1690, 8);
        await ev(page, `(window.app.setTime(${h}), window.app.setWeather('${w}', 0), 0)`);
        await settle(page, 3200);
        const name = `m-${cam}-${tn}-${w}`;
        await shot(page, name);
        const st = await ev<Record<string, unknown>>(page, `({ expo: +window.app.sky.stats.exposure.toFixed(2), wiper: window.app.sim.playerDriver.controls.wiper, rain: +window.app.env.state.rain.toFixed(2), wet: +window.app.env.state.wetness.toFixed(2), programs: window.app.programCount })`);
        note(`    ${name} ${JSON.stringify(st)}`);
        cells.push(`${out}/${name}.png`);
      }
  }
  await page.close();
  // contact sheets (python3 + PIL): one per camera, rows = time of day, columns = weather
  const { execFileSync } = await import('node:child_process');
  {
    const cam = 'all';
    const files = cells;
    const py = `import sys
from PIL import Image, ImageDraw
files = sys.argv[2:]
W, H, C = 400, 225, 3 if len(files) < 12 else 6
sheet = Image.new('RGB', (C * W, ((len(files) + C - 1) // C) * (H + 18)), (16, 18, 22))
d = ImageDraw.Draw(sheet)
for i, f in enumerate(files):
    im = Image.open(f).convert('RGB').resize((W, H), Image.LANCZOS)
    x, y = (i % C) * W, (i // C) * (H + 18)
    sheet.paste(im, (x, y + 18))
    d.text((x + 6, y + 3), f.split('/')[-1][2:-4], fill=(230, 230, 230))
sheet.save(sys.argv[1])`;
    execFileSync('python3', ['-I', '-c', py, `${out}/matrix-${cam}.png`, ...files]);
    note(`  contact sheet ${out}/matrix-${cam}.png`);
  }
}

if (want('perf')) {
  const results: unknown[] = [];
  const sizes: [string, number, number, number][] = opt.perfsizes
    ? (JSON.parse(opt.perfsizes) as [string, number, number, number][])
    : [
        ['high', 1600, 900, 1],
      ];
  for (const [q, w, h, d] of sizes) {
    const page = await browser.newPage({ viewport: { width: w, height: h }, deviceScaleFactor: d });
    await noHmr(page);
    page.on('console', (m) => {
      if (m.type() === 'error') errors.push(`[perf ${q}] ${m.text()}`);
    });
    const t0 = Date.now();
    await page.goto(`${BASE}?q=${q}&time=14&weather=clear&mode=ride&play=1&dynres=0&cam=cab${opt.perfq ? `&${opt.perfq}` : ""}`, { waitUntil: 'load' });
    await page.waitForFunction(() => (window as unknown as { app?: { state: string } }).app?.state === 'running', null, { timeout: 120_000, polling: 250 });
    const loadMs = Date.now() - t0;
    // one 30 s autopilot capture (machine-load rule): leaving Guillemins, then along the Boulevard d'Avroy
    await teleportLegacy(page, 1250, 10);
    await page.waitForTimeout(3000);
    const prof = await ev<Record<string, unknown>>(page, `window.app.profile(${Number(opt.perfsecs ?? 30)})`);
    const r = await ev<Record<string, unknown>>(page, 'window.app.bench(10)');
    results.push({ q, size: `${w}x${h}@${d}`, where: 'autopilot Avroy', loadMs, programs: await ev<number>(page, 'window.app.programCount'), profile: prof, mainPass: r.mainPass, withShadowPass: r.withShadowPass, perPart: r.perPart });
    note(`  perf ${q} ${w}x${h}@${d}: frame interval ${JSON.stringify(prof.interval)} · cpu ${JSON.stringify(prof.cpu)} · programs created during capture ${prof.programsCreated} · main pass ${JSON.stringify(r.mainPass)}`);
    await page.screenshot({ path: `${out}/perf-${q}-${w}x${h}@${d}.png` });
    await page.close();
  }
  writeFileSync(`${out}/perf.json`, JSON.stringify(results, null, 2));
  note(`  wrote ${out}/perf.json`);
}

await browser.close();
writeFileSync(`${out}/e2e-log.txt`, log.join('\n') + '\n\nERRORS:\n' + errors.join('\n'));
if (errors.length) {
  console.error(`console errors (${errors.length}):\n${errors.slice(0, 30).join('\n')}`);
  process.exit(1);
}
console.log('e2e ok');
