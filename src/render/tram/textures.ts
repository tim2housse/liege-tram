/**
 * Canvas-generated textures: the shared interior atlas (floor, seat moquettes, ceiling, vents, labels…),
 * the per-instance display canvas (LED destination signs, saloon information screen, fleet number) and the
 * cab instrument displays.
 */
import { CanvasTexture, LinearMipmapLinearFilter, SRGBColorSpace, type Texture } from 'three';
import type { Rect } from './geom.ts';

type Ctx = CanvasRenderingContext2D;

function canvas(w: number, h: number): [HTMLCanvasElement, Ctx] {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d');
  if (!g) throw new Error('2d canvas unavailable');
  return [c, g];
}

/** Canvas-fraction rect (x0, y0, x1, y1 from top-left) → UV rect. */
function uvr(x0: number, y0: number, x1: number, y1: number): Rect {
  return [x0, 1 - y1, x1, 1 - y0];
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

// ───────────────────────── interior atlas ─────────────────────────

export const LABELS = [
  'PORTES G', 'PORTES D', 'FERMETURE', 'GONG', 'SABLE', 'PANTO', 'FEUX', 'ESSUIE-GL.',
  'CLIGNO G', 'CLIGNO D', 'DÉTRESSE', 'ÉCL. SALLE', 'ÉCL. CABINE', 'FREIN RAIL', 'KLAXON', 'URGENCE',
  'AR  0  AV', '0   1   2', 'VEILLE', 'DÉBLOCAGE', 'ESSAI LAMPES', 'RADIO', 'CAMÉRAS', 'FREIN PARC',
  'DÉFAUT', 'PORTES', 'BATTERIE', 'LIGNE', 'TRACTION', 'FREIN', 'PANTO ▲▼', 'ARRÊT DEM.',
] as const;
export type LabelName = (typeof LABELS)[number];

const LAB_COLS = 4, LAB_ROWS = 8;
const LAB = { x0: 0.0, y0: 0.03, x1: 0.5, y1: 0.25 };

export const ATLAS = {
  white: uvr(0.006, 0.006, 0.024, 0.024),
  floor: uvr(0, 0.5, 0.5, 1),
  seatRed: uvr(0.5, 0.5, 0.75, 0.75),
  seatNavy: uvr(0.75, 0.5, 1, 0.75),
  seatGrey: uvr(0.5, 0.75, 0.75, 1),
  desk: uvr(0.75, 0.75, 1, 1),
  ceiling: uvr(0, 0.25, 0.5, 0.5),
  vent: uvr(0.5, 0.25, 1, 0.3125),
  yellow: uvr(0.5, 0.3125, 1, 0.375),
  sticker: uvr(0.5, 0.375, 0.625, 0.5),
  moduleNo: uvr(0.625, 0.375, 0.75, 0.4375),
  doorBtn: uvr(0.75, 0.375, 0.8125, 0.4375),
  gangway: uvr(0.8125, 0.375, 1, 0.5),
  label(name: LabelName): Rect {
    const i = LABELS.indexOf(name);
    const c = i % LAB_COLS, r = Math.floor(i / LAB_COLS);
    const w = (LAB.x1 - LAB.x0) / LAB_COLS, h = (LAB.y1 - LAB.y0) / LAB_ROWS;
    return uvr(LAB.x0 + c * w, LAB.y0 + r * h, LAB.x0 + (c + 1) * w, LAB.y0 + (r + 1) * h);
  },
};

function moquette(g: Ctx, x: number, y: number, w: number, h: number, bg: string, line: string, seed: number): void {
  g.fillStyle = bg;
  g.fillRect(x, y, w, h);
  const r = rng(seed);
  // woven noise
  const img = g.getImageData(x, y, w, h);
  for (let i = 0; i < img.data.length; i += 4) {
    const n = (r() - 0.5) * 18;
    img.data[i] += n;
    img.data[i + 1] += n;
    img.data[i + 2] += n;
  }
  g.putImageData(img, x, y);
  // the Liège moquette: long sweeping curved lines
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  g.strokeStyle = line;
  g.lineWidth = Math.max(1.5, w / 110);
  for (let k = 0; k < 9; k++) {
    g.beginPath();
    const sx = x + r() * w, sy = y - h * 0.1;
    g.moveTo(sx, sy);
    g.bezierCurveTo(x + r() * w * 1.4 - w * 0.2, y + h * 0.35, x + r() * w * 1.4 - w * 0.2, y + h * 0.7, x + r() * w, y + h * 1.1);
    g.stroke();
  }
  g.restore();
}

let atlasCache: { size: number; tex: CanvasTexture } | null = null;

export function interiorAtlas(size: number): Texture {
  if (atlasCache && atlasCache.size === size) return atlasCache.tex;
  const S = size;
  const [c, g] = canvas(S, S);
  const r = rng(7);
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, S, S);

  // floor: grey-brown wood-look laminate (0..0.5, 0.5..1) representing 1.2 m × 1.2 m
  {
    const x0 = 0, y0 = S * 0.5, w = S * 0.5, h = S * 0.5;
    const planks = 8;
    for (let p = 0; p < planks; p++) {
      const px = x0 + (p * w) / planks;
      let y = y0 - r() * h;
      while (y < y0 + h) {
        const len = h * (0.45 + r() * 0.5);
        const base = 92 + r() * 22;
        g.fillStyle = `rgb(${base + 8},${base},${base - 10})`;
        g.fillRect(px, y, w / planks, len);
        // grain
        for (let k = 0; k < 26; k++) {
          const gx = px + r() * (w / planks);
          g.strokeStyle = `rgba(${40 + r() * 30},${35 + r() * 25},${30},${0.12 + r() * 0.18})`;
          g.lineWidth = 0.6 + r() * 1.2;
          g.beginPath();
          g.moveTo(gx, Math.max(y, y0));
          g.bezierCurveTo(gx + (r() - 0.5) * 6, y + len * 0.3, gx + (r() - 0.5) * 6, y + len * 0.6, gx + (r() - 0.5) * 4, Math.min(y + len, y0 + h));
          g.stroke();
        }
        g.fillStyle = 'rgba(30,26,22,0.55)';
        g.fillRect(px, y + len - 1, w / planks, 2);
        y += len;
      }
      g.fillStyle = 'rgba(30,26,22,0.6)';
      g.fillRect(px, y0, 1.5, h);
    }
  }
  // seat moquettes
  moquette(g, S * 0.5, S * 0.5, S * 0.25, S * 0.25, '#c8262b', 'rgba(110,10,16,0.55)', 11);
  moquette(g, S * 0.75, S * 0.5, S * 0.25, S * 0.25, '#30344a', 'rgba(205,210,225,0.55)', 12);
  moquette(g, S * 0.5, S * 0.75, S * 0.25, S * 0.25, '#a9adb4', 'rgba(40,44,60,0.7)', 13);
  // cab desk plastic: dark grey with fine grain
  {
    const x0 = S * 0.75, y0 = S * 0.75, w = S * 0.25, h = S * 0.25;
    g.fillStyle = '#ffffff';
    g.fillRect(x0, y0, w, h);
    const img = g.getImageData(x0, y0, w, h);
    for (let i = 0; i < img.data.length; i += 4) {
      const n = 225 + (r() - 0.5) * 30;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = n;
    }
    g.putImageData(img, x0, y0);
  }
  // ceiling: white panel with fine curved decorative lines
  {
    const x0 = 0, y0 = S * 0.25, w = S * 0.5, h = S * 0.25;
    g.fillStyle = '#f4f4f2';
    g.fillRect(x0, y0, w, h);
    g.save();
    g.beginPath();
    g.rect(x0, y0, w, h);
    g.clip();
    for (let k = 0; k < 14; k++) {
      g.strokeStyle = k % 5 === 0 ? 'rgba(120,170,60,0.55)' : 'rgba(120,124,130,0.45)';
      g.lineWidth = Math.max(1, S / 1400);
      g.beginPath();
      g.moveTo(x0 - 10, y0 + r() * h);
      g.bezierCurveTo(x0 + w * 0.3, y0 + r() * h, x0 + w * 0.7, y0 + r() * h, x0 + w + 10, y0 + r() * h);
      g.stroke();
    }
    g.restore();
  }
  // vent grille: perforated
  {
    const x0 = S * 0.5, y0 = S * 0.25, w = S * 0.5, h = S * 0.0625;
    g.fillStyle = '#eceded';
    g.fillRect(x0, y0, w, h);
    g.fillStyle = '#2b2d30';
    const step = Math.max(4, S / 256);
    for (let yy = y0 + step; yy < y0 + h - step / 2; yy += step)
      for (let xx = x0 + step + ((yy / step) % 2) * step * 0.5; xx < x0 + w - step / 2; xx += step) {
        g.beginPath();
        g.arc(xx, yy, step * 0.28, 0, Math.PI * 2);
        g.fill();
      }
  }
  // yellow ribbed threshold
  {
    const x0 = S * 0.5, y0 = S * 0.3125, w = S * 0.5, h = S * 0.0625;
    g.fillStyle = '#e9b80c';
    g.fillRect(x0, y0, w, h);
    for (let k = 0; k < 40; k++) {
      g.fillStyle = k % 2 ? 'rgba(120,80,0,0.35)' : 'rgba(255,240,150,0.25)';
      g.fillRect(x0, y0 + (k * h) / 40, w, h / 80);
    }
  }
  // camera / capacity sticker
  {
    const x0 = S * 0.5, y0 = S * 0.375, w = S * 0.125, h = S * 0.125;
    g.fillStyle = '#ffffff';
    g.fillRect(x0, y0, w, h);
    g.strokeStyle = '#333';
    g.lineWidth = 2;
    g.strokeRect(x0 + 4, y0 + 4, w - 8, h * 0.55);
    g.fillStyle = '#c0282d';
    g.beginPath();
    g.arc(x0 + w * 0.45, y0 + h * 0.3, w * 0.12, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#222';
    g.font = `bold ${Math.round(w * 0.07)}px sans-serif`;
    g.fillText('SURVEILLANCE', x0 + 8, y0 + h * 0.68);
    g.fillText('PAR CAMÉRA', x0 + 8, y0 + h * 0.76);
    g.font = `${Math.round(w * 0.065)}px sans-serif`;
    g.fillText('Places assises : 62', x0 + 4, y0 + h * 0.88);
    g.fillText('Places debout : 372', x0 + 4, y0 + h * 0.97);
  }
  // door push button (green ring, pictogram)
  {
    const x0 = S * 0.75, y0 = S * 0.375, w = S * 0.0625;
    g.fillStyle = '#d9dadc';
    g.fillRect(x0, y0, w, w);
    g.fillStyle = '#1d1f22';
    g.beginPath();
    g.arc(x0 + w / 2, y0 + w / 2, w * 0.42, 0, Math.PI * 2);
    g.fill();
    g.strokeStyle = '#3fbf4f';
    g.lineWidth = w * 0.07;
    g.beginPath();
    g.arc(x0 + w / 2, y0 + w / 2, w * 0.36, 0, Math.PI * 2);
    g.stroke();
    g.fillStyle = '#ffffff';
    g.fillRect(x0 + w * 0.36, y0 + w * 0.32, w * 0.1, w * 0.36);
    g.fillRect(x0 + w * 0.54, y0 + w * 0.32, w * 0.1, w * 0.36);
  }
  // gangway rubber ribs
  {
    const x0 = S * 0.8125, y0 = S * 0.375, w = S * 0.1875, h = S * 0.125;
    for (let k = 0; k < 16; k++) {
      g.fillStyle = k % 2 ? '#141516' : '#26282a';
      g.fillRect(x0 + (k * w) / 16, y0, w / 16, h);
    }
  }
  // labels: light text on dark grey plate
  {
    const lw = ((LAB.x1 - LAB.x0) * S) / LAB_COLS, lh = ((LAB.y1 - LAB.y0) * S) / LAB_ROWS;
    for (let i = 0; i < LABELS.length; i++) {
      const cx = LAB.x0 * S + (i % LAB_COLS) * lw, cy = LAB.y0 * S + Math.floor(i / LAB_COLS) * lh;
      g.fillStyle = '#2a2c30';
      g.fillRect(cx, cy, lw, lh);
      g.fillStyle = '#f2f2f2';
      g.font = `600 ${Math.round(lh * 0.5)}px "Helvetica Neue", Arial, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(LABELS[i], cx + lw / 2, cy + lh * 0.54, lw * 0.92);
    }
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
  }
  const tex = new CanvasTexture(c);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  tex.minFilter = LinearMipmapLinearFilter;
  atlasCache = { size, tex };
  return tex;
}

// ───────────────────────── per-instance display canvas ─────────────────────────

export const DISP = {
  front: uvr(0, 0, 1, 0.125),
  side: uvr(0, 0.125, 0.5, 0.25),
  fleet: uvr(0.5, 0.125, 0.75, 0.25),
  module: uvr(0.75, 0.125, 1, 0.25),
  pis: uvr(0, 0.25, 1, 0.55),
  rear: uvr(0, 0.75, 0.5, 0.875),
  /** livery lettering (transparent background) */
  tec: uvr(0, 0.56, 0.5, 0.74),
  caf: uvr(0.5, 0.56, 0.75, 0.65),
  fleetSide: uvr(0.5, 0.66, 0.85, 0.74),
};

/** TEC wordmark as plain lettering: bold italic red letters crossed by a yellow bar. */
function drawTec(g: Ctx, x: number, y: number, w: number, h: number): void {
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  const fs = h * 0.9;
  g.font = `italic 900 ${fs}px "Arial Black", "Helvetica Neue", Arial, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const cx = x + w * 0.53, cy = y + h * 0.53;
  const tw = Math.min(g.measureText('TEC').width, w * 0.8);
  g.fillStyle = '#e42a3c';
  g.fillText('TEC', cx, cy, w * 0.8);
  // yellow bar through the middle, longer than the word
  g.fillStyle = '#f5c400';
  const bh = h * 0.13;
  g.fillRect(cx - tw * 0.62, cy - bh * 0.4, tw * 1.2, bh);
  g.restore();
}

/** Dot-matrix LED rendering of `text` into the box (x, y, w, h) of `g`. */
function ledText(g: Ctx, text: string, x: number, y: number, w: number, h: number, rows: number, color: string, bold = true): void {
  g.fillStyle = '#050505';
  g.fillRect(x, y, w, h);
  const cols = Math.round((rows * w) / h);
  const [, s] = canvas(cols, rows);
  s.fillStyle = '#000';
  s.fillRect(0, 0, cols, rows);
  s.fillStyle = '#fff';
  s.font = `${bold ? 'bold ' : ''}${rows - 2}px Arial, sans-serif`;
  s.textBaseline = 'middle';
  s.textAlign = 'center';
  s.fillText(text, cols / 2, rows / 2 + 0.5, cols - 2);
  const d = s.getImageData(0, 0, cols, rows).data;
  const px = w / cols, py = h / rows;
  for (let j = 0; j < rows; j++)
    for (let i = 0; i < cols; i++) {
      const v = d[(j * cols + i) * 4];
      g.fillStyle = v > 110 ? color : 'rgba(60,40,10,0.35)';
      g.beginPath();
      g.arc(x + (i + 0.5) * px, y + (j + 0.5) * py, Math.min(px, py) * 0.42, 0, Math.PI * 2);
      g.fill();
    }
}

export interface DisplayText {
  line: string;
  destination: string;
  fleet: string;
  nextStops: string[];
}

export function displayCanvas(size: number, t: DisplayText): CanvasTexture {
  const W = size, H = size;
  const [c, g] = canvas(W, H);
  g.clearRect(0, 0, W, H);
  const amber = '#ffb21c';
  ledText(g, `${t.line}  ${t.destination}`, 0, 0, W, H * 0.125, 18, amber);
  ledText(g, `${t.line} ${t.destination}`, 0, H * 0.125, W * 0.5, H * 0.125, 16, amber);
  ledText(g, `${t.line}`, 0, H * 0.75, W * 0.5, H * 0.125, 16, amber);
  // fleet number (white vinyl on transparent)
  g.clearRect(W * 0.5, H * 0.125, W * 0.25, H * 0.125);
  g.fillStyle = '#f4f4f4';
  g.font = `bold ${Math.round(H * 0.08)}px "Helvetica Neue", Arial, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(t.fleet, W * 0.625, H * 0.1875);
  // livery lettering
  g.clearRect(0, H * 0.56, W, H * 0.18);
  drawTec(g, 0, H * 0.56, W * 0.5, H * 0.18);
  g.fillStyle = '#ffffff';
  g.font = `italic 900 ${Math.round(H * 0.075)}px "Arial Black", "Helvetica Neue", Arial, sans-serif`;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('CAF', W * 0.625, H * 0.605, W * 0.22);
  g.font = `bold ${Math.round(H * 0.07)}px "Helvetica Neue", Arial, sans-serif`;
  g.fillText(t.fleet, W * 0.675, H * 0.7, W * 0.33);
  // module number plate (interior, black on white)
  g.fillStyle = '#ffffff';
  g.fillRect(W * 0.75, H * 0.125, W * 0.25, H * 0.125);
  g.fillStyle = '#111';
  g.font = `bold ${Math.round(H * 0.05)}px Arial, sans-serif`;
  g.fillText(t.fleet, W * 0.875, H * 0.16);
  g.fillText('C1', W * 0.875, H * 0.22);
  // passenger information screen (stretched LCD, like the TEC layout)
  {
    const x0 = 0, y0 = H * 0.25, w = W, h = H * 0.3;
    g.fillStyle = '#eef3fb';
    g.fillRect(x0, y0, w, h);
    g.textAlign = 'left';
    g.textBaseline = 'alphabetic';
    // line badge
    g.fillStyle = '#d7262e';
    g.beginPath();
    g.moveTo(x0 + w * 0.02, y0 + h * 0.06);
    g.lineTo(x0 + w * 0.085, y0 + h * 0.06);
    g.lineTo(x0 + w * 0.02, y0 + h * 0.2);
    g.fill();
    g.fillStyle = '#f6c400';
    g.fillRect(x0 + w * 0.035, y0 + h * 0.09, w * 0.045, h * 0.1);
    g.fillStyle = '#111';
    g.font = `bold ${Math.round(h * 0.075)}px Arial, sans-serif`;
    g.fillText(t.line, x0 + w * 0.042, y0 + h * 0.17);
    g.fillStyle = '#555';
    g.font = `${Math.round(h * 0.04)}px Arial, sans-serif`;
    g.fillText('Destination', x0 + w * 0.1, y0 + h * 0.1);
    g.fillStyle = '#111';
    g.font = `bold ${Math.round(h * 0.085)}px Arial, sans-serif`;
    g.fillText(t.destination, x0 + w * 0.1, y0 + h * 0.19);
    const stops = t.nextStops.slice(0, 6);
    for (let i = 0; i < stops.length; i++) {
      const yy = y0 + h * (0.32 + i * 0.11);
      g.fillStyle = '#e1b800';
      g.beginPath();
      g.arc(x0 + w * 0.115, yy - h * 0.025, h * 0.018, 0, Math.PI * 2);
      g.fill();
      if (i < stops.length - 1) g.fillRect(x0 + w * 0.113, yy - h * 0.02, w * 0.004, h * 0.11);
      g.fillStyle = '#666';
      g.font = `${Math.round(h * 0.04)}px Arial, sans-serif`;
      g.fillText(`${2 + i * 2} min`, x0 + w * 0.035, yy);
      g.fillStyle = '#111';
      g.font = `${i === 0 ? 'bold ' : ''}${Math.round(h * (i === 0 ? 0.07 : 0.058))}px Arial, sans-serif`;
      g.fillText(stops[i], x0 + w * 0.14, yy);
    }
    // right panel
    g.strokeStyle = '#e1b800';
    g.lineWidth = 3;
    g.strokeRect(x0 + w * 0.6, y0 + h * 0.06, w * 0.38, h * 0.86);
    g.fillStyle = '#e1b800';
    g.fillRect(x0 + w * 0.88, y0 + h * 0.06, w * 0.1, h * 0.1);
    g.fillStyle = '#111';
    g.font = `bold ${Math.round(h * 0.06)}px Arial, sans-serif`;
    g.fillText('12:34', x0 + w * 0.893, y0 + h * 0.135);
    g.fillStyle = '#222';
    g.font = `bold ${Math.round(h * 0.075)}px Arial, sans-serif`;
    g.textAlign = 'center';
    g.fillText('Prochain arrêt', x0 + w * 0.79, y0 + h * 0.42);
    g.font = `bold ${Math.round(h * 0.1)}px Arial, sans-serif`;
    g.fillStyle = '#c8262b';
    g.fillText(stops[0] ?? '', x0 + w * 0.79, y0 + h * 0.58, w * 0.36);
    g.textAlign = 'left';
  }
  const tex = new CanvasTexture(c);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

export function updateDisplayDestination(texture: CanvasTexture, line: string, destination: string): void {
  const image = texture.image;
  if (!(image instanceof HTMLCanvasElement)) throw new Error('destination display texture is not a canvas');
  const g = image.getContext('2d');
  if (!g) throw new Error('2d canvas unavailable');
  const W = image.width, H = image.height;
  const amber = '#ffb21c';
  g.clearRect(0, 0, W, H * 0.25);
  ledText(g, `${line}  ${destination}`, 0, 0, W, H * 0.125, 18, amber);
  ledText(g, `${line} ${destination}`, 0, H * 0.125, W * 0.5, H * 0.125, 16, amber);
  const y0 = H * 0.25, h = H * 0.3;
  g.fillStyle = '#eef3fb';
  g.fillRect(W * 0.09, y0 + h * 0.12, W * 0.48, h * 0.1);
  g.fillStyle = '#111';
  g.font = `bold ${Math.round(h * 0.085)}px Arial, sans-serif`;
  g.textAlign = 'left';
  g.textBaseline = 'alphabetic';
  g.fillText(destination, W * 0.1, y0 + h * 0.19, W * 0.48);
  texture.needsUpdate = true;
}

// ───────────────────────── cab instrument displays ─────────────────────────

export const CABDISP = {
  main: uvr(0, 0, 0.5, 0.75),
  aux: uvr(0.5, 0, 1, 0.75),
  camL: uvr(0, 0.75, 0.5, 1),
  camR: uvr(0.5, 0.75, 1, 1),
};

export interface CabReadout {
  speedKmh: number;
  traction: number; // -1..1 effort (negative = brake)
  setpoint: number; // master controller
  lineVoltage: number;
  pantograph: number;
  reverser: number;
  doorsL: string;
  doorsR: string;
  doorsLocked: boolean;
  vigilance: number;
  emergency: boolean;
  sanding: boolean;
  trackBrake: boolean;
  headlights: number;
  wiper: number;
  indicators: number;
  blink: boolean;
  odometer: number;
  passengers: number;
  clock: string;
  /** Where traction power comes from (`TramState.powerSource`). */
  powerSource: 'line' | 'battery' | 'none';
  /** Traction battery state of charge, 0..1. */
  battery: number;
}

export class CabScreens {
  readonly canvas: HTMLCanvasElement;
  readonly tex: CanvasTexture;
  private g: Ctx;
  private W: number;
  private H: number;
  constructor(size: number) {
    const [c, g] = canvas(size, size / 2);
    this.canvas = c;
    this.g = g;
    this.W = size;
    this.H = size / 2;
    this.tex = new CanvasTexture(c);
    this.tex.colorSpace = SRGBColorSpace;
    this.tex.anisotropy = 8;
    this.drawCams();
  }

  private drawCams(): void {
    const g = this.g, W = this.W, H = this.H;
    for (let k = 0; k < 2; k++) {
      const x0 = k * W * 0.5, y0 = H * 0.75, w = W * 0.5, h = H * 0.25;
      const grd = g.createLinearGradient(0, y0, 0, y0 + h);
      grd.addColorStop(0, '#7f8c99');
      grd.addColorStop(0.55, '#a5adb3');
      grd.addColorStop(0.56, '#5c5f60');
      grd.addColorStop(1, '#3c3e3f');
      g.fillStyle = grd;
      g.fillRect(x0, y0, w, h);
      // tram side receding
      g.fillStyle = '#0d0e10';
      g.beginPath();
      if (k === 0) {
        g.moveTo(x0 + w, y0 + h * 0.1);
        g.lineTo(x0 + w * 0.55, y0 + h * 0.42);
        g.lineTo(x0 + w * 0.55, y0 + h * 0.6);
        g.lineTo(x0 + w, y0 + h * 0.98);
      } else {
        g.moveTo(x0, y0 + h * 0.1);
        g.lineTo(x0 + w * 0.45, y0 + h * 0.42);
        g.lineTo(x0 + w * 0.45, y0 + h * 0.6);
        g.lineTo(x0, y0 + h * 0.98);
      }
      g.fill();
      g.fillStyle = '#ffffff';
      g.font = `${Math.round(h * 0.11)}px monospace`;
      g.fillText(k === 0 ? 'CAM G' : 'CAM D', x0 + 8, y0 + h * 0.14);
    }
  }

  draw(r: CabReadout): void {
    const g = this.g, W = this.W, H = this.H;
    const u = W / 1024; // unit scale
    // ── main screen ──
    {
      const x0 = 0, y0 = 0, w = W * 0.5, h = H * 0.75;
      g.fillStyle = '#0b1220';
      g.fillRect(x0, y0, w, h);
      // header bar
      g.fillStyle = '#16233a';
      g.fillRect(x0, y0, w, 34 * u);
      g.fillStyle = '#cfe3ff';
      g.font = `${20 * u}px Arial, sans-serif`;
      g.textBaseline = 'middle';
      g.fillText('T1  ' + r.clock, x0 + 10 * u, y0 + 17 * u);
      g.textAlign = 'right';
      g.fillText(r.reverser > 0 ? 'AV' : r.reverser < 0 ? 'AR' : 'N', x0 + w - 12 * u, y0 + 17 * u);
      g.textAlign = 'left';
      // speed arc
      const cx = x0 + 150 * u, cy = y0 + 200 * u, R = 118 * u;
      const a0 = Math.PI * 0.75, a1 = Math.PI * 2.25;
      g.lineWidth = 14 * u;
      g.strokeStyle = '#26324a';
      g.beginPath();
      g.arc(cx, cy, R, a0, a1);
      g.stroke();
      const vmax = 80;
      const fs = Math.min(1, r.speedKmh / vmax);
      g.strokeStyle = r.speedKmh > 70 ? '#ff4d3a' : '#3fd0ff';
      g.beginPath();
      g.arc(cx, cy, R, a0, a0 + (a1 - a0) * fs);
      g.stroke();
      // ticks
      g.strokeStyle = '#9fb3d1';
      g.lineWidth = 2 * u;
      g.fillStyle = '#9fb3d1';
      g.font = `${15 * u}px Arial, sans-serif`;
      g.textAlign = 'center';
      for (let s = 0; s <= vmax; s += 10) {
        const a = a0 + ((a1 - a0) * s) / vmax;
        g.beginPath();
        g.moveTo(cx + Math.cos(a) * (R - 12 * u), cy + Math.sin(a) * (R - 12 * u));
        g.lineTo(cx + Math.cos(a) * (R - 24 * u), cy + Math.sin(a) * (R - 24 * u));
        g.stroke();
        g.fillText(String(s), cx + Math.cos(a) * (R - 40 * u), cy + Math.sin(a) * (R - 40 * u));
      }
      g.fillStyle = '#ffffff';
      g.font = `bold ${64 * u}px Arial, sans-serif`;
      g.fillText(String(Math.round(r.speedKmh)), cx, cy + 4 * u);
      g.font = `${18 * u}px Arial, sans-serif`;
      g.fillStyle = '#9fb3d1';
      g.fillText('km/h', cx, cy + 46 * u);
      // effort bar (traction up green, brake down orange)
      const bx = x0 + 330 * u, by = y0 + 60 * u, bw = 46 * u, bh = 260 * u, mid = by + bh / 2;
      g.fillStyle = '#16233a';
      g.fillRect(bx, by, bw, bh);
      const tf = Math.max(-1, Math.min(1, r.traction));
      g.fillStyle = tf >= 0 ? '#38d26b' : '#ff9a2e';
      if (tf >= 0) g.fillRect(bx + 4 * u, mid - (bh / 2 - 4 * u) * tf, bw - 8 * u, (bh / 2 - 4 * u) * tf);
      else g.fillRect(bx + 4 * u, mid, bw - 8 * u, (bh / 2 - 4 * u) * -tf);
      // setpoint marker
      const sp = Math.max(-1, Math.min(1, r.setpoint));
      g.fillStyle = '#ffffff';
      g.fillRect(bx - 8 * u, mid - (bh / 2) * sp - 2 * u, bw + 16 * u, 4 * u);
      g.fillStyle = '#cfe3ff';
      g.font = `${15 * u}px Arial, sans-serif`;
      g.fillText('T', bx + bw / 2, by - 10 * u);
      g.fillText('F', bx + bw / 2, by + bh + 14 * u);
      g.fillRect(bx - 4 * u, mid - 1, bw + 8 * u, 2);
      // right column readouts
      g.textAlign = 'left';
      g.font = `${17 * u}px Arial, sans-serif`;
      const rx = x0 + 400 * u;
      const lines: [string, string, string][] = [
        ['Ligne', r.lineVoltage > 0 ? `${Math.round(r.lineVoltage)} V` : '—', r.lineVoltage > 500 ? '#38d26b' : '#ff9a2e'],
        ['Panto', r.pantograph > 0.95 ? 'HAUT' : r.pantograph > 0.05 ? '…' : 'BAS', '#cfe3ff'],
        ['Mode', r.powerSource === 'line' ? 'LIGNE' : r.powerSource === 'battery' ? 'BATTERIE' : 'AUCUN', r.powerSource === 'line' ? '#38d26b' : r.powerSource === 'battery' ? '#ffd23a' : '#ff3b30'],
        ['Batterie', `${Math.round(r.battery * 100)} %`, r.battery < 0.2 ? '#ff3b30' : r.battery < 0.4 ? '#ffd23a' : '#cfe3ff'],
      ];
      for (let i = 0; i < lines.length; i++) {
        g.fillStyle = '#7f93b3';
        g.fillText(lines[i][0], rx, y0 + (70 + i * 62) * u);
        g.fillStyle = lines[i][2];
        g.font = `bold ${21 * u}px Arial, sans-serif`;
        g.fillText(lines[i][1], rx, y0 + (94 + i * 62) * u);
        g.font = `${17 * u}px Arial, sans-serif`;
      }
      // battery charge bar under the readout (battery row is the 4th)
      {
        const bw2 = 118 * u, bh2 = 9 * u, bx2 = rx, by2 = y0 + (94 + 3 * 62 + 17) * u;
        g.fillStyle = '#16233a';
        g.fillRect(bx2, by2, bw2, bh2);
        const soc = Math.max(0, Math.min(1, r.battery));
        g.fillStyle = soc < 0.2 ? '#ff3b30' : soc < 0.4 ? '#ffd23a' : '#38d26b';
        g.fillRect(bx2, by2, bw2 * soc, bh2);
        g.fillStyle = r.powerSource === 'battery' ? '#ffd23a' : '#5d6f8c';
        g.fillRect(bx2 + bw2 * 0.2 - u, by2 - 2 * u, 2 * u, bh2 + 4 * u);
      }
      // status strip
      const flags: [string, boolean, string][] = [
        ['URG', r.emergency, '#ff3b30'],
        ['VEILLE', r.vigilance > 0, r.vigilance > 1 ? '#ff3b30' : '#ffd23a'],
        ['SABLE', r.sanding, '#ffd23a'],
        ['PATINS', r.trackBrake, '#ff9a2e'],
        ['PORTES', !r.doorsLocked, '#ffd23a'],
      ];
      for (let i = 0; i < flags.length; i++) {
        const fx = x0 + 8 * u + i * 100 * u, fy = y0 + h - 42 * u;
        g.fillStyle = flags[i][1] ? flags[i][2] : '#1b2638';
        g.fillRect(fx, fy, 92 * u, 32 * u);
        g.fillStyle = flags[i][1] ? '#000' : '#5d6f8c';
        g.font = `bold ${15 * u}px Arial, sans-serif`;
        g.textAlign = 'center';
        g.fillText(flags[i][0], fx + 46 * u, fy + 17 * u);
      }
      g.textAlign = 'left';
    }
    // ── aux screen: doors, diagnostics ──
    {
      const x0 = W * 0.5, y0 = 0, w = W * 0.5, h = H * 0.75;
      g.fillStyle = '#0b1220';
      g.fillRect(x0, y0, w, h);
      g.fillStyle = '#16233a';
      g.fillRect(x0, y0, w, 34 * u);
      g.fillStyle = '#cfe3ff';
      g.font = `${20 * u}px Arial, sans-serif`;
      g.fillText('PORTES  ·  DIAGNOSTIC', x0 + 10 * u, y0 + 17 * u);
      // tram outline with doors
      const tx = x0 + 30 * u, ty = y0 + 90 * u, tw = w - 60 * u, th = 70 * u;
      g.strokeStyle = '#9fb3d1';
      g.lineWidth = 2 * u;
      g.beginPath();
      g.moveTo(tx + 30 * u, ty);
      g.lineTo(tx + tw, ty);
      g.lineTo(tx + tw, ty + th);
      g.lineTo(tx + 30 * u, ty + th);
      g.quadraticCurveTo(tx - 4 * u, ty + th / 2, tx + 30 * u, ty);
      g.stroke();
      const doorCol = (p: string) => (p === 'closed' ? '#38d26b' : p === 'released' ? '#3fd0ff' : p === 'warning' ? '#ff3b30' : '#ffd23a');
      const dx = [0.1, 0.27, 0.37, 0.53, 0.63, 0.79, 0.89, 0.97];
      for (let i = 0; i < 8; i++) {
        const px = tx + dx[i] * tw - 16 * u;
        g.fillStyle = doorCol(r.doorsL);
        g.fillRect(px, ty - 9 * u, 30 * u, 12 * u);
        g.fillStyle = doorCol(r.doorsR);
        g.fillRect(px, ty + th - 3 * u, 30 * u, 12 * u);
      }
      g.fillStyle = '#7f93b3';
      g.font = `${15 * u}px Arial, sans-serif`;
      g.fillText('G', tx - 18 * u, ty + 2 * u);
      g.fillText('D', tx - 18 * u, ty + th + 4 * u);
      g.font = `${18 * u}px Arial, sans-serif`;
      const rows: [string, string][] = [
        ['Portes gauche', r.doorsL],
        ['Portes droite', r.doorsR],
        ['Verrouillage', r.doorsLocked ? 'OK' : 'NON'],
        ['Feux', ['Veilleuses', 'Croisement', 'Route'][r.headlights] ?? '-'],
        ['Essuie-glace', ['Arrêt', 'Lent', 'Rapide'][r.wiper] ?? '-'],
        ['Voyageurs', String(r.passengers)],
        ['Compteur', `${(r.odometer / 1000).toFixed(1)} km`],
      ];
      for (let i = 0; i < rows.length; i++) {
        g.fillStyle = '#7f93b3';
        g.fillText(rows[i][0], x0 + 24 * u, y0 + (210 + i * 24) * u);
        g.fillStyle = '#e8f0ff';
        g.fillText(rows[i][1], x0 + 250 * u, y0 + (210 + i * 24) * u);
      }
      // indicator arrows
      const blinkL = r.blink && (r.indicators === -1 || r.indicators === 2);
      const blinkR = r.blink && (r.indicators === 1 || r.indicators === 2);
      g.fillStyle = blinkL ? '#38d26b' : '#1b2638';
      g.beginPath();
      g.moveTo(x0 + 380 * u, y0 + 230 * u);
      g.lineTo(x0 + 420 * u, y0 + 205 * u);
      g.lineTo(x0 + 420 * u, y0 + 255 * u);
      g.fill();
      g.fillStyle = blinkR ? '#38d26b' : '#1b2638';
      g.beginPath();
      g.moveTo(x0 + 490 * u, y0 + 230 * u);
      g.lineTo(x0 + 450 * u, y0 + 205 * u);
      g.lineTo(x0 + 450 * u, y0 + 255 * u);
      g.fill();
    }
    g.textBaseline = 'alphabetic';
    this.tex.needsUpdate = true;
  }
}
