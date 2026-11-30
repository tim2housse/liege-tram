/**
 * Trackside signalling: tram signals at signalised crossings, speed boards where the limit changes, stop-position
 * boards at platforms, pantograph boards at the ends of the overhead wire. Geometry goes into the per-chunk hardware
 * builders (uber material); sign faces sample a canvas atlas; signal lenses read `uAspect`.
 *
 * Tram signal (photo "Traffic light for trams in Liege 2026 BE-WLG.jpg", Belgian white-bar code): grey aluminium
 * backboard, three black round lenses with hooded visors, LED matrices: top = horizontal bar (stop), middle = dot
 * (transition, flashing), bottom = vertical bar (proceed); a white-LED detector unit on top, a white reflective number
 * plate ("SI 12") below, on a grey round post right of the track at the stop line.
 */
import { CanvasTexture, LinearMipmapLinearFilter, SRGBColorSpace, type Texture } from 'three';
import type { TramAspect } from '../../../core/signals/index.ts';
import { stopLineS } from '../../../core/signals/index.ts';
import type { TrackPath } from '../../../core/track/index.ts';
import type { GroundModel } from '../../../world/ground.ts';
import type { WorldData } from '../../../world/schema.ts';
import type { Builder } from './builder.ts';
import { SURF } from './builder.ts';
import { CHUNK_LEN, distToPolygon, standHeight } from './layout.ts';
import { MAX_SIGNALS } from './material.ts';

const POLE = [0.323, 0.341, 0.366];
const CELLS = 16;
const CELL_PX = 128;

export interface SignalInstance {
  track: string;
  crossings: string[];
  s: number;
  /** Head centre (world). */
  head: [number, number, number];
}

export interface SignsInfo {
  signals: SignalInstance[];
  speedBoards: number;
  stopBoards: number;
}

// ───────────────────────── atlas ─────────────────────────

export class SignAtlas {
  readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private next = 0;
  private readonly keys = new Map<string, number>();
  texture: Texture | null = null;
  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.width = this.canvas.height = CELLS * CELL_PX;
    this.ctx = this.canvas.getContext('2d')!;
    this.ctx.fillStyle = '#808080';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }
  /** uv rectangle [u0, v0, u1, v1] of a cell drawn once per key. */
  cell(key: string, draw: (g: CanvasRenderingContext2D, w: number, h: number) => void): number[] {
    let i = this.keys.get(key);
    if (i === undefined) {
      if (this.next >= CELLS * CELLS) {
        throw new Error(
          `SignAtlas capacity exceeded (${CELLS * CELLS} unique signs)`,
        );
      }
      i = this.next++;
      this.keys.set(key, i);
      const x = (i % CELLS) * CELL_PX, y = Math.floor(i / CELLS) * CELL_PX;
      const g = this.ctx;
      g.save();
      g.translate(x, y);
      g.beginPath();
      g.rect(0, 0, CELL_PX, CELL_PX);
      g.clip();
      draw(g, CELL_PX, CELL_PX);
      g.restore();
    }
    const x = (i % CELLS) / CELLS, y = Math.floor(i / CELLS) / CELLS;
    const m = 2 / (CELLS * CELL_PX);
    // canvas y down → texture v up (flipY true)
    return [x + m, 1 - (y + 1 / CELLS) + m, x + 1 / CELLS - m, 1 - y - m];
  }
  finish(anisotropy: number): Texture {
    const t = new CanvasTexture(this.canvas);
    t.colorSpace = SRGBColorSpace;
    t.anisotropy = anisotropy;
    t.minFilter = LinearMipmapLinearFilter;
    this.texture = t;
    return t;
  }
}

const font = (px: number, weight = 700) => `${weight} ${px}px "DIN Alternate", "Arial Narrow", Arial, Helvetica, sans-serif`;

function drawSpeed(kmh: number) {
  return (g: CanvasRenderingContext2D, w: number, h: number) => {
    g.fillStyle = '#f4f4f0';
    g.fillRect(0, 0, w, h);
    g.lineWidth = 9;
    g.strokeStyle = '#111';
    g.strokeRect(8, 8, w - 16, h - 16);
    g.fillStyle = '#111';
    g.font = font(kmh >= 100 ? 52 : 78);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(String(kmh), w / 2, h / 2 + 4);
  };
}

function drawStop(g: CanvasRenderingContext2D, w: number, h: number): void {
  g.fillStyle = '#f2c200';
  g.fillRect(0, 0, w, h);
  g.lineWidth = 6;
  g.strokeStyle = '#111';
  g.strokeRect(6, 6, w - 12, h - 12);
  g.fillStyle = '#111';
  // stylised tram front
  g.fillRect(w * 0.3, h * 0.12, w * 0.4, h * 0.5);
  g.fillStyle = '#f2c200';
  g.fillRect(w * 0.36, h * 0.18, w * 0.28, h * 0.2);
  g.fillStyle = '#111';
  g.font = font(30);
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('ARRÊT', w / 2, h * 0.8);
}

function drawPanto(up: boolean) {
  return (g: CanvasRenderingContext2D, w: number, h: number) => {
    g.fillStyle = '#1d4f9c';
    g.fillRect(0, 0, w, h);
    g.lineWidth = 5;
    g.strokeStyle = '#fff';
    g.strokeRect(6, 6, w - 12, h - 12);
    g.strokeStyle = '#fff';
    g.lineWidth = 7;
    g.lineCap = 'round';
    // roof line
    g.beginPath();
    g.moveTo(w * 0.18, h * 0.82);
    g.lineTo(w * 0.82, h * 0.82);
    g.stroke();
    // pantograph: raised diamond or folded
    g.beginPath();
    if (up) {
      g.moveTo(w * 0.5, h * 0.82);
      g.lineTo(w * 0.36, h * 0.52);
      g.lineTo(w * 0.5, h * 0.24);
      g.moveTo(w * 0.32, h * 0.24);
      g.lineTo(w * 0.68, h * 0.24);
    } else {
      g.moveTo(w * 0.34, h * 0.78);
      g.lineTo(w * 0.66, h * 0.68);
      g.moveTo(w * 0.62, h * 0.62);
      g.lineTo(w * 0.7, h * 0.74);
    }
    g.stroke();
    if (!up) {
      // wire end bar
      g.lineWidth = 6;
      g.beginPath();
      g.moveTo(w * 0.2, h * 0.2);
      g.lineTo(w * 0.8, h * 0.2);
      g.stroke();
    }
  };
}

function drawPlate(text: string) {
  return (g: CanvasRenderingContext2D, w: number, h: number) => {
    g.fillStyle = '#f2f2ee';
    g.fillRect(0, 0, w, h);
    g.lineWidth = 6;
    g.strokeStyle = '#222';
    g.strokeRect(5, 5, w - 10, h - 10);
    g.fillStyle = '#111';
    g.font = font(54);
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, w / 2, h / 2 + 3);
  };
}

// ───────────────────────── placement helpers ─────────────────────────

interface Frame {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  lx: number;
  lz: number;
}
function frameAt(tr: TrackPath, s: number): Frame {
  const sp = tr.sample(s);
  const h = Math.hypot(sp.tangent[0], sp.tangent[2]) || 1;
  const tx = sp.tangent[0] / h, tz = sp.tangent[2] / h;
  return { x: sp.pos[0], y: sp.pos[1], z: sp.pos[2], tx, tz, lx: tz, lz: -tx };
}

export function buildSigns(
  world: WorldData,
  tracks: Map<string, TrackPath>,
  ground: GroundModel,
  quest: boolean,
  atlas: SignAtlas,
  hard: (chunk: number) => Builder,
  refS: (track: string, s: number) => number,
): SignsInfo {
  const signals: SignalInstance[] = [];
  const platforms = world.stations.flatMap((st) => st.platforms.map((p) => p.polygon));
  const onPlatform = (x: number, z: number) => platforms.some((poly) => distToPolygon(x, z, poly) < 0.25);
  const crossingsOn = (id: string) => world.crossings.filter((c) => c.trackId === id);
  const inCrossing = (id: string, s: number) => crossingsOn(id).some((c) => Math.abs(s - c.s) < c.width / 2 + 1.0);
  /** Right-hand side position for a post (lateral −2.0, or behind a platform edge). */
  const postSpot = (id: string, s: number) => {
    const tr = tracks.get(id)!;
    const f = frameAt(tr, s);
    let lat = -2.0;
    let x = f.x + f.lx * lat, z = f.z + f.lz * lat;
    // on a platform: stand on it, 0.45 m behind the edge (platform edges are ~1.4 m from the centreline)
    if (onPlatform(x, z)) {
      lat = -1.85;
      x = f.x + f.lx * lat;
      z = f.z + f.lz * lat;
    }
    return { f, x, z, base: standHeight(ground, world, x, z) };
  };

  // ── tram signals ──
  let plateNo = 1;
  for (const id of tracks.keys()) {
    const list = crossingsOn(id)
      .filter((c) => c.signalised)
      .map((c) => ({ c, sl: stopLineS(c) }))
      .sort((a, b) => a.sl - b.sl);
    let cur: SignalInstance | null = null;
    for (const { c, sl } of list) {
      if (cur && sl - cur.s < 14) {
        cur.crossings.push(c.id);
        continue;
      }
      if (sl < 2 || signals.length >= MAX_SIGNALS) continue;
      cur = { track: id, crossings: [c.id], s: sl, head: [0, 0, 0] };
      signals.push(cur);
    }
  }
  signals.forEach((sg, i) => {
    const tr = tracks.get(sg.track)!;
    const { f, x, z, base } = postSpot(sg.track, sg.s);
    const b = hard(Math.floor(refS(sg.track, sg.s) / CHUNK_LEN));
    const fwd = [-f.tx, 0, -f.tz]; // the face looks at the approaching tram
    const right = [-f.tz, 0, f.tx]; // viewer's right
    const up = [0, 1, 0];
    const railY = f.y;
    const hc = Math.max(base + 2.75, railY + 3.1); // head centre
    const sides = quest ? 8 : 12;
    sg.head = [x + fwd[0] * 0.09, hc + 0.05, z + fwd[2] * 0.09];
    // post (not magnified)
    b.hard(POLE[0], POLE[1], POLE[2], 0.45, 0.5);
    b.tube(x, base, z, x, hc + 0.75, z, 0.06, 0.055, sides, false, true);
    // everything from here on belongs to the head (magnified with distance)
    b.tag = i + 1;
    // backboard (grey aluminium) and housing
    const hx = x + fwd[0] * 0.09, hz = z + fwd[2] * 0.09;
    b.hard(0.2, 0.205, 0.21, 0.5, 0.4);
    b.box(hx, hc, hz, right, 0.19, up, 0.55, 0.06);
    // lenses (black bezel), visors, LED faces
    for (let k = 0; k < 3; k++) {
      const ly = hc + 0.34 - k * 0.34;
      const cx = hx + fwd[0] * 0.065, cz = hz + fwd[2] * 0.065;
      b.hard(0.012, 0.012, 0.013, 0.55, 0);
      b.tube(cx, ly, cz, cx + fwd[0] * 0.02, ly, cz + fwd[2] * 0.02, 0.15, 0.15, sides, false, true);
      // hood: a half tube open at the bottom
      if (!quest) visor(b, cx + fwd[0] * 0.02, ly, cz + fwd[2] * 0.02, fwd, right, 0.155, 0.2);
      b.s = SURF.lamp;
      b.color(1, 1, 1).misc4(i, k, 0, 0);
      b.rect(cx + fwd[0] * 0.022, ly, cz + fwd[2] * 0.022, right, 0.135, up, 0.135, [-1, -1], [1, 1]);
    }
    // white-LED detector unit on top
    const ty = hc + 0.55 + 0.12;
    b.hard(0.02, 0.02, 0.022, 0.5, 0.2);
    b.box(hx + fwd[0] * 0.02, ty, hz + fwd[2] * 0.02, right, 0.16, up, 0.11, 0.08);
    b.s = SURF.lamp;
    b.color(1, 1, 1).misc4(i, 3, 0, 0);
    b.rect(hx + fwd[0] * 0.101, ty, hz + fwd[2] * 0.101, right, 0.13, up, 0.08, [-1, -1], [1, 1]);
    // number plate
    const label = `SI${String(plateNo++).padStart(2, '0')}`;
    const uv = atlas.cell(`plate-${label}`, drawPlate(label));
    const py = hc - 0.55 - 0.13;
    b.hard(0.6, 0.6, 0.6, 0.5, 0.3);
    b.box(x + fwd[0] * 0.065, py, z + fwd[2] * 0.065, right, 0.2, up, 0.085, 0.01);
    b.s = SURF.sign;
    b.color(1, 1, 1).misc4(0, 0, 0, 0);
    b.rect(x + fwd[0] * 0.077, py, z + fwd[2] * 0.077, right, 0.19, up, 0.075, [uv[0], uv[1] + (uv[3] - uv[1]) * 0.3], [uv[2], uv[3] - (uv[3] - uv[1]) * 0.3]);
    b.tag = 0;
    void tr;
  });

  // ── speed boards ──
  let speedBoards = 0;
  for (const td of world.tracks) {
    const tr = tracks.get(td.id);
    if (!tr) continue;
    const lim = [...td.speedLimits].sort((a, b) => a.s0 - b.s0);
    for (let i = 1; i < lim.length; i++) {
      const a = lim[i - 1], c = lim[i];
      if (a.kmh === c.kmh) continue;
      if (c.s1 - c.s0 < 25) continue; // too short to sign
      let s = c.s0 - (c.kmh < a.kmh ? 6 : 0);
      for (let k = 0; k < 12 && (inCrossing(td.id, s) || nearSignal(signals, td.id, s)); k++) s -= 2;
      if (s < 3 || s > tr.length - 3) continue;
      board(hard, refS, td.id, s, postSpot, atlas.cell(`v${c.kmh}`, drawSpeed(c.kmh)), quest, 0.23);
      speedBoards++;
    }
  }

  // ── stop-position boards (nose stop point, platform side) ──
  let stopBoards = 0;
  const stopUv = atlas.cell('stop', drawStop);
  for (const st of world.stations) for (const p of st.platforms) {
    if (!tracks.has(p.trackId)) continue;
    board(hard, refS, p.trackId, p.stopS + 1.0, postSpot, stopUv, quest, 0.2, 2.25);
    stopBoards++;
  }
  return { signals, speedBoards, stopBoards };
}

function nearSignal(signals: SignalInstance[], id: string, s: number): boolean {
  return signals.some((g) => g.track === id && Math.abs(g.s - s) < 3);
}

/** Square board on a thin post, right of the track, facing the approaching tram. */
export function board(
  hard: (chunk: number) => Builder,
  refS: (track: string, s: number) => number,
  id: string,
  s: number,
  spot: (id: string, s: number) => { f: Frame; x: number; z: number; base: number },
  uv: number[],
  quest: boolean,
  half: number,
  height = 2.45,
): void {
  const { f, x, z, base } = spot(id, s);
  const b = hard(Math.floor(refS(id, s) / CHUNK_LEN));
  const fwd = [-f.tx, 0, -f.tz];
  const right = [-f.tz, 0, f.tx];
  const up = [0, 1, 0];
  const cy = base + height;
  b.hard(POLE[0], POLE[1], POLE[2], 0.45, 0.5);
  b.tube(x, base, z, x, cy + half * 0.6, z, 0.035, 0.035, quest ? 6 : 8, false, true);
  b.hard(0.55, 0.56, 0.57, 0.4, 0.6);
  b.box(x + fwd[0] * 0.05, cy, z + fwd[2] * 0.05, right, half + 0.01, up, half + 0.01, 0.012);
  b.s = SURF.sign;
  b.color(1, 1, 1).misc4(0, 0, 0, 0);
  b.rect(x + fwd[0] * 0.063, cy, z + fwd[2] * 0.063, right, half, up, half, [uv[0], uv[1]], [uv[2], uv[3]]);
}

/** Half-tube hood over a lens, open at the bottom, projecting `depth` along fwd. */
function visor(b: Builder, cx: number, cy: number, cz: number, fwd: number[], right: number[], r: number, depth: number): void {
  b.hard(0.015, 0.015, 0.016, 0.6, 0);
  const n = 8;
  const base = b.count;
  for (let i = 0; i <= n; i++) {
    const a = (i / n) * Math.PI; // 0..pi over the top
    const ox = Math.cos(a), oy = Math.sin(a);
    const px = cx + right[0] * ox * r, py = cy + oy * r, pz = cz + right[2] * ox * r;
    const nx = right[0] * ox, ny = oy, nz = right[2] * ox;
    b.v(px, py, pz, nx, ny, nz);
    b.v(px + fwd[0] * depth, py - 0.02, pz + fwd[2] * depth, nx, ny, nz);
  }
  for (let i = 0; i < n; i++) {
    const a = base + i * 2;
    // both faces (thin shell)
    b.tri(a, a + 1, a + 3);
    b.tri(a, a + 3, a + 2);
    b.tri(a, a + 3, a + 1);
    b.tri(a, a + 2, a + 3);
  }
}

/** Most restrictive aspect over the crossings a signal protects: 0 stop, 1 transition, 2 proceed. */
export function aspectCode(a: TramAspect): number {
  return a === 'stop' ? 0 : a === 'transition' ? 1 : 2;
}

/** Pantograph boards before the wire ends / after the wire starts. */
export function buildPantoBoards(
  ends: { track: string; s: number; kind: 'start' | 'end' }[],
  tracks: Map<string, TrackPath>,
  ground: GroundModel,
  world: WorldData,
  atlas: SignAtlas,
  hard: (chunk: number) => Builder,
  refS: (track: string, s: number) => number,
  quest: boolean,
): number {
  let n = 0;
  const spot = (id: string, s: number) => {
    const f = frameAt(tracks.get(id)!, s);
    const x = f.x + f.lx * -2.0, z = f.z + f.lz * -2.0;
    return { f, x, z, base: standHeight(ground, world, x, z) };
  };
  for (const e of ends) {
    const tr = tracks.get(e.track)!;
    const s = e.kind === 'end' ? e.s - 45 : e.s + 12;
    if (s < 3 || s > tr.length - 3) continue;
    board(hard, refS, e.track, s, spot, atlas.cell(e.kind === 'end' ? 'panto-down' : 'panto-up', drawPanto(e.kind === 'start')), quest, 0.25, 2.6);
    n++;
  }
  return n;
}
