/**
 * Captures for the landing page (public/landing/): real frames of the simulator in photo mode (no HUD), 1920×1080,
 * then encoded to JPEG + WebP at 1920 and 960 px wide with python3/PIL.
 *
 *   node dev/app-landing-shots.ts [names...]     names: avroy guillemins night (default: all)
 */
import { chromium } from 'playwright';
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const want = process.argv.slice(2);
const tmp = 'shots/app/landing-raw';
mkdirSync(tmp, { recursive: true });
mkdirSync('public/landing', { recursive: true });
const browser = await chromium.launch({ headless: true, args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
await page.routeWebSocket(/.*/, () => {});
await page.addInitScript(() => {
  if (location.origin !== 'http://localhost:5173') return;
  localStorage.removeItem('liege-tram.settings.v1');
  localStorage.removeItem('liege-tram.settings.v2');
  localStorage.removeItem('liege-tram.settings.v3');
});
page.on('pageerror', (e) => console.log('PAGEERR', String(e)));
await page.goto('http://localhost:5173/index.html?direct=1&q=ultra&time=14&weather=partlyCloudy&mode=ride&play=1&cam=cab&dynres=0&mute=1', { waitUntil: 'load' });
await page.waitForFunction(() => (window as unknown as { app?: { state: string } }).app?.state === 'running', null, { timeout: 120000, polling: 250 });
await page.keyboard.press('KeyM'); // photo mode: no HUD
const ev = (js: string) => page.evaluate(js);
const oldS = (s: number) => `(app.sim.stops.get('main-out').find((x) => x.id === 'gare-des-guillemins').s + (${s} - 203.2))`;
const shots: [string, string, number][] = [
  // name, setup, settle ms
  ['avroy', `(app.setTime(15.2), app.setWeather('partlyCloudy', 0), app.camera_('cab'), app.teleport(${oldS(1330)}, 9), 0)`, 3500],
  ['guillemins', `(app.setTime(18.4), app.setWeather('clear', 0), app.teleport(${process.env.GS ?? oldS(262)}, 0), app.sim.timeScale = 0, app.camera_('chase'), app.rig.look(${process.env.GLX ?? 1300}, ${process.env.GLY ?? 40}), app.rig.wheel(${process.env.GW ?? 260}), 0)`, 3500],
  ['night', `(app.rig.resetLook(), app.sim.timeScale = 1, app.setTime(23.2), app.setWeather('clear', 0), app.camera_('chase'), app.teleport(${oldS(2240)}, 5), 0)`, 11000],
];
for (const [name, js, ms] of shots) {
  if (want.length && !want.includes(name)) continue;
  await ev(js.replace(/app\./g, 'window.app.'));
  await page.waitForTimeout(ms);
  await page.screenshot({ path: `${tmp}/${name}.png` });
  console.log('shot', name);
}
await browser.close();
const py = `import sys, os
from PIL import Image
src, dst = sys.argv[1], sys.argv[2]
for f in sys.argv[3:]:
    p = os.path.join(src, f + '.png')
    if not os.path.exists(p): continue
    im = Image.open(p).convert('RGB')
    for w in (1920, 960):
        r = im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)
        r.save(os.path.join(dst, f'{f}-{w}.jpg'), quality=82, optimize=True, progressive=True)
        r.save(os.path.join(dst, f'{f}-{w}.webp'), quality=78, method=6)
print('encoded')`;
console.log(execFileSync('python3', ['-I', '-c', py, tmp, 'public/landing', 'avroy', 'guillemins', 'night']).toString());
