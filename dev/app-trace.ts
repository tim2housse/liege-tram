/**
 * Temporal-artefact hunt: autopilot runs with a per-frame luminance trace of the final image (window.app.lumTrace) and
 * the renderer state of every frame; writes JSON + a PNG plot per run and lists the frame-to-frame jumps.
 *
 *   node dev/app-trace.ts [--out=shots/app/trace] [--secs=60] [--runs=noon-cab,dusk-cab,...] [--q=high] [--extra=glare=0]
 *
 * Plot rows (time → right): mean / top-third / bottom-third display luma, p95, clipped fraction, exposure, bloom and
 * glare intensity, env-map rebuild ticks (red), real-lights switch, mirror renders, lightning, dynamic resolution.
 */
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const opt = Object.fromEntries(process.argv.slice(2).filter((a) => a.startsWith('--')).map((a) => a.replace(/^--/, '').split(/=(.*)/s).slice(0, 2)));
const out = opt.out ?? 'shots/app/trace';
const secs = Number(opt.secs ?? 60);
mkdirSync(out, { recursive: true });
const TIMES: Record<string, number> = { noon: 13, morning: 6.6, evening: 20.6, dusk: 21.6, night: 23.3 };
const runs = (opt.runs ?? 'noon-cab,noon-chase,dusk-cab,dusk-chase,night-cab,night-chase').split(',');

const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist', '--autoplay-policy=no-user-gesture-required'] });
const summary: string[] = [];

for (const run of runs) {
  const [tn, cam] = run.split('-');
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  await page.routeWebSocket(/.*/, () => {});
  await page.addInitScript(() => {
    if (location.origin !== 'http://localhost:5173') return;
    localStorage.removeItem('liege-tram.settings.v1');
    localStorage.removeItem('liege-tram.settings.v2');
    localStorage.removeItem('liege-tram.settings.v3');
  });
  page.on('pageerror', (e) => console.log('PAGEERR', String(e)));
  const q = `play=1&mode=ride&q=${opt.q ?? 'high'}&time=${TIMES[tn]}&weather=${opt.weather ?? 'clear'}&cam=${cam}&clock=1${opt.extra ? `&${opt.extra}` : ''}`;
  await page.goto(`http://localhost:5173/index.html?${q}`, { waitUntil: 'load' });
  await page.waitForFunction(() => (window as unknown as { app?: { state: string } }).app?.state === 'running', null, { timeout: 120000, polling: 250 });
  if (opt.js) await page.evaluate(opt.js);
  // Keep the capture at the same place after moving the simulated route origin to Standard.
  const s = opt.s === undefined ? await page.evaluate(() => {
    const stop = (window as unknown as { app: { sim: { stops: Map<string, { id: string; s: number }[]> } } }).app.sim.stops.get('main-out')!.find((x) => x.id === 'gare-des-guillemins')!;
    return stop.s + 1600 - 203.2;
  }) : Number(opt.s);
  await page.evaluate(`window.app.teleport(${s}, 10)`);
  await page.waitForTimeout(2500);
  const res = (await page.evaluate(`window.app.lumTrace(${secs})`)) as { state: Record<string, number | string>[]; samples: ({ mean: number; p50: number; p95: number; clip: number; top: number; bottom: number } | null)[] };
  await page.close();
  const rows = res.state.map((st, i) => ({ ...st, ...(res.samples[i] ?? {}) })) as Record<string, number>[];
  writeFileSync(`${out}/${run}.json`, JSON.stringify(rows));
  // where the blips are (cells of 64×36): a coarse 8×4 histogram, top row first
  const hist = Array.from({ length: 4 }, () => new Array(8).fill(0));
  for (const r of rows) if ((r.spark ?? 0) > 0 && r.sparkX >= 0) hist[Math.min(3, Math.floor(r.sparkY / 9))][Math.floor(r.sparkX / 8)]++;
  console.log(`  blip locations (8×4 grid, top row first):\n${hist.map((h) => '   ' + h.map((n) => String(n).padStart(4)).join('')).join('\n')}`);
  // jumps: frame-to-frame change of mean luma > 4 (of 255) or of the top third > 6
  const jumps: string[] = [];
  let prev: (typeof rows)[number] | null = null;
  for (const r of rows) {
    const m = (r as { mean?: number }).mean;
    if (m === undefined) continue;
    if (prev && (prev as { mean?: number }).mean !== undefined) {
      const dm = m - (prev as { mean: number }).mean;
      const dt = (r as { top: number }).top - (prev as { top: number }).top;
      if (Math.abs(dm) > 4 || Math.abs(dt) > 6) jumps.push(`t=${r.t}ms s=${r.s} Δmean ${dm.toFixed(1)} Δtop ${dt.toFixed(1)} expo ${r.expo} env ${r.env} lights ${r.lights} mirror ${r.mirror} res ${r.res} lightning ${r.lightning}`);
    }
    prev = r;
  }
  const valid = rows.filter((r) => (r as { mean?: number }).mean !== undefined) as unknown as { mean: number; expo: number; env: number }[];
  const means = valid.map((r) => r.mean);
  const expos = valid.map((r) => r.expo);
  const sparks = rows.filter((r) => (r.spark ?? 0) >= 1).length;
  const sparkCells = rows.reduce((a, r) => a + (r.spark ?? 0), 0);
  const sparkP99 = rows.map((r) => r.sparkMax ?? 0).sort((a, b) => a - b)[Math.floor(rows.length * 0.99)] ?? 0;
  const line = `${run}: flash frames ${sparks} (cells ${sparkCells}), blip p99 ${sparkP99.toFixed(0)}, frames ${rows.length}, sampled ${valid.length}, mean luma ${Math.min(...means).toFixed(0)}–${Math.max(...means).toFixed(0)}, exposure ${Math.min(...expos).toFixed(3)}–${Math.max(...expos).toFixed(3)}, env rebuilds ${valid.length ? valid[valid.length - 1].env - valid[0].env : 0}, jumps ${jumps.length}`;
  console.log(line);
  for (const j of jumps.slice(0, 25)) console.log('   ', j);
  summary.push(line, ...jumps.slice(0, 60).map((j) => `    ${j}`));
  const py = `import json, sys
from PIL import Image, ImageDraw
rows = json.load(open(sys.argv[1]))
W, H = 1800, 900
im = Image.new('RGB', (W, H), (14, 16, 20)); d = ImageDraw.Draw(im)
n = len(rows); T = max(1, rows[-1]['t'])
def X(t): return 60 + (W - 80) * t / T
lanes = [('mean', 0, 255, (240, 240, 240)), ('top', 0, 255, (120, 180, 255)), ('bottom', 0, 255, (255, 190, 120)), ('p95', 0, 255, (200, 200, 120)),
         ('clip', 0, 0.2, (255, 80, 80)), ('spark', 0, 6, (255, 60, 60)), ('sparkMax', 0, 150, (255, 120, 60)), ('expo', 0.9, 3.3, (120, 255, 160)), ('bloomI', 0, 1, (255, 120, 255)), ('glareI', 0, 1.2, (180, 120, 255)),
         ('lights', 0, 1, (255, 220, 0)), ('res', 0.5, 1, (0, 200, 255)), ('lightning', 0, 1, (255, 255, 255)), ('v', 0, 60, (150, 150, 150))]
top = {'mean': 0, 'top': 0, 'bottom': 0, 'p95': 0}
y0 = 30; LH = 230
for i, (k, lo, hi, col) in enumerate(lanes):
    if k in top: base, h = y0 + LH, LH
    else:
        j = i - 4; base, h = y0 + LH + 30 + (j + 1) * 52, 44
        d.text((4, base - h), k, fill=col)
    pts = [(X(r['t']), base - h * (min(hi, max(lo, r[k])) - lo) / (hi - lo)) for r in rows if k in r and isinstance(r[k], (int, float))]
    if len(pts) > 1: d.line(pts, fill=col, width=1)
d.text((4, 10), sys.argv[3] + '  (mean white, top blue, bottom orange, p95 yellow; red ticks = env-map rebuild, green = mirror)', fill=(220, 220, 220))
pe = None
for r in rows:
    if pe is not None and r.get('env', pe) != pe: d.line([(X(r['t']), y0), (X(r['t']), y0 + LH)], fill=(255, 40, 40))
    pe = r.get('env')
im.save(sys.argv[2])`;
  execFileSync('python3', ['-I', '-c', py, `${out}/${run}.json`, `${out}/${run}.png`, `${run} ${opt.extra ?? ''}`]);
}
writeFileSync(`${out}/summary.txt`, summary.join('\n') + '\n');
await browser.close();
