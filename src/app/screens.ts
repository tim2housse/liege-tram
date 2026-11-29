/**
 * App-level DOM: loading screen with real progress, fatal error / context-loss screens, short notices (camera,
 * weather, time), the start hint, and the end-of-run summary. Styling in app.css, sharing the UI module's tokens.
 */
import type { ScoreState } from '../core/line/line-service.ts';
import './app.css';
import { wordmarkHTML } from '../brand/brand.ts';

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
};

// ───────────────────────────── loading ─────────────────────────────

export interface LoadingScreen {
  /** Weighted progress: stage name, fraction 0..1 of that stage, detail text. */
  stage(id: string, frac: number, detail?: string): void;
  done(): void;
  readonly root: HTMLElement;
}

const STAGES: { id: string; label: string; w: number }[] = [
  { id: 'gpu', label: 'Carte graphique', w: 3 },
  { id: 'data', label: 'Données de la ville', w: 18 },
  { id: 'sim', label: 'Simulation et circulation', w: 9 },
  { id: 'world', label: 'Construction de la ville', w: 50 },
  { id: 'audio', label: 'Sons', w: 5 },
  { id: 'shaders', label: 'Préparation de l’image', w: 15 },
];

export function createLoadingScreen(parent: HTMLElement): LoadingScreen {
  const root = el('div', 'app-loading lt-ui');
  root.innerHTML = `
    <div class="ld-card">
      <div class="ld-head">${wordmarkHTML({ size: 'md', badge: true })}</div>
      <div class="ld-bar"><div class="ld-fill"></div></div>
      <div class="ld-row"><span class="ld-stage"></span><span class="ld-pct">0 %</span></div>
      <div class="ld-detail"></div>
    </div>`;
  parent.append(root);
  const fill = root.querySelector<HTMLElement>('.ld-fill')!;
  const stageEl = root.querySelector<HTMLElement>('.ld-stage')!;
  const pct = root.querySelector<HTMLElement>('.ld-pct')!;
  const detail = root.querySelector<HTMLElement>('.ld-detail')!;
  const total = STAGES.reduce((a, s) => a + s.w, 0);
  const progress = new Map<string, number>();
  let shown = 0;
  return {
    root,
    stage(id, frac, d) {
      const st = STAGES.find((s) => s.id === id);
      if (!st) return;
      // stages before this one are complete
      for (const s of STAGES) {
        if (s === st) break;
        progress.set(s.id, 1);
      }
      progress.set(id, Math.max(progress.get(id) ?? 0, Math.min(1, frac)));
      let p = 0;
      for (const s of STAGES) p += (progress.get(s.id) ?? 0) * s.w;
      shown = Math.max(shown, p / total);
      fill.style.width = `${(shown * 100).toFixed(1)}%`;
      pct.textContent = `${Math.round(shown * 100)} %`;
      stageEl.textContent = st.label;
      detail.textContent = d ?? '';
    },
    done() {
      fill.style.width = '100%';
      pct.textContent = '100 %';
      root.classList.add('out');
      setTimeout(() => root.remove(), 600);
    },
  };
}

/** Resolve after the browser had a chance to paint (loading progress between synchronous build steps). */
export const nextPaint = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));

// ───────────────────────────── fatal / context loss ─────────────────────────────

export function showFatal(parent: HTMLElement, title: string, message: string, detail?: string): void {
  parent.querySelector('.app-fatal')?.remove();
  const root = el('div', 'app-fatal lt-ui');
  root.innerHTML = `<div class="mn-card ft-card"><h1></h1><p class="ft-msg"></p><pre class="ft-detail"></pre>
    <div class="ft-foot"><button type="button" class="mn-btn primary">Recharger</button></div></div>`;
  root.querySelector('h1')!.textContent = title;
  root.querySelector('.ft-msg')!.textContent = message;
  const pre = root.querySelector<HTMLElement>('.ft-detail')!;
  if (detail) pre.textContent = detail;
  else pre.remove();
  root.querySelector('button')!.addEventListener('click', () => location.reload());
  parent.append(root);
}

// ───────────────────────────── notices ─────────────────────────────

export function createNotice(parent: HTMLElement) {
  const root = el('div', 'app-notice lt-ui');
  parent.append(root);
  let timer = 0;
  return {
    show(text: string, sub = '', ms = 1800) {
      root.innerHTML = '';
      const b = el('div', 'nt-box lt-glass');
      b.append(el('b', '', ''), el('small', '', ''));
      b.querySelector('b')!.textContent = text;
      b.querySelector('small')!.textContent = sub;
      if (!sub) b.querySelector('small')!.remove();
      root.append(b);
      root.classList.add('on');
      clearTimeout(timer);
      timer = window.setTimeout(() => root.classList.remove('on'), ms);
    },
    setVisible(v: boolean) {
      root.style.display = v ? '' : 'none';
    },
    hide() {
      root.classList.remove('on');
    },
  };
}

// ───────────────────────────── end-of-run summary ─────────────────────────────

export interface RunSummary {
  mode: 'drive' | 'ride';
  score: ScoreState;
  originName: string;
  terminalName: string;
  returnTo?: string;
  /** |stop error| per served stop, metres. */
  stopErrors: { name: string; error: number }[];
  /** Seconds late at the terminus (negative = early). */
  lateness: number;
  durationS: number;
  violations: { label: string; count: number }[];
  nearMisses: number;
  passengersCarried: number;
}

export function createSummary(parent: HTMLElement, cb: { onRestart(): void; onReturn(): void; onClose(): void }) {
  const root = el('div', 'app-summary lt-ui');
  parent.append(root);
  let open = false;
  const fmtTime = (s: number) => `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, '0')} s`;
  const signed = (v: number) => (v > 0 ? `+${Math.round(v)}` : v < 0 ? `−${Math.round(-v)}` : '0');
  return {
    get open() {
      return open;
    },
    show(s: RunSummary) {
      open = true;
      const served = s.stopErrors.length;
      const mean = served ? s.stopErrors.reduce((a, b) => a + Math.abs(b.error), 0) / served : 0;
      const best = served ? Math.min(...s.stopErrors.map((x) => Math.abs(x.error))) : 0;
      const late = s.lateness;
      const punct = Math.abs(late) < 30 ? 'À l’heure' : late > 0 ? `${Math.round(late)} s de retard` : `${Math.round(-late)} s d’avance`;
      const viol = s.violations.filter((v) => v.count > 0);
      const grade = s.score.total >= 60 ? 'Excellent service' : s.score.total >= 30 ? 'Bon service' : s.score.total >= 0 ? 'Service correct' : 'Service à revoir';
      root.innerHTML = `
        <div class="mn-card sm-card">
          <header class="mn-head"><div class="mn-badge">T1</div><div>
            <h1 class="mn-title">${s.mode === 'drive' ? 'Terminus · Place Saint-Lambert' : 'Balade terminée · Place Saint-Lambert'}</h1>
            <p class="mn-sub">${s.mode === 'drive' ? grade : 'Conduite automatique'} · ${fmtTime(s.durationS)} de service</p></div>
            <div class="sm-total"><small class="lt-cap">Score</small><b>${signed(s.score.total)}</b></div></header>
          <div class="sm-grid">
            <section class="sm-tile"><h3 class="lt-cap">Ponctualité</h3><b>${punct}</b><small>${signed(s.score.punctuality)} pts</small></section>
            <section class="sm-tile"><h3 class="lt-cap">Précision des arrêts</h3><b>${served ? `${mean.toFixed(1)} m` : '—'}</b><small>${served} arrêt${served > 1 ? 's' : ''} desservi${served > 1 ? 's' : ''}${s.score.stopsMissed ? ` · ${s.score.stopsMissed} manqué${s.score.stopsMissed > 1 ? 's' : ''}` : ''}${served ? ` · meilleur ${best.toFixed(1)} m` : ''} · ${signed(s.score.stops)} pts</small></section>
            <section class="sm-tile"><h3 class="lt-cap">Confort</h3><b>${s.score.comfort >= 0 ? 'Conduite souple' : 'Conduite brusque'}</b><small>${s.nearMisses} quasi-collision${s.nearMisses === 1 ? '' : 's'} · ${signed(s.score.comfort)} pts</small></section>
            <section class="sm-tile"><h3 class="lt-cap">Infractions</h3><b>${viol.length ? viol.reduce((a, v) => a + v.count, 0) : 'Aucune'}</b><small>${viol.length ? viol.map((v) => `${v.label} ×${v.count}`).join(' · ') : 'Règles respectées'} · ${signed(s.score.rules)} pts</small></section>
          </div>
          <div class="sm-stops">${s.stopErrors.map((x) => `<span class="${Math.abs(x.error) < 1 ? 'ok' : Math.abs(x.error) < 3 ? 'mid' : 'bad'}">${x.name}<em>${x.error >= 0 ? '+' : '−'}${Math.abs(x.error).toFixed(1)} m</em></span>`).join('')}</div>
          <footer class="mn-foot"><span class="sm-pax">${s.passengersCarried} voyageurs transportés</span><span class="mn-grow"></span>
            <button type="button" class="mn-btn sm-close">Continuer à regarder</button>
            <button type="button" class="mn-btn sm-restart">Recommencer au départ</button>
            <button type="button" class="mn-btn primary sm-return">Faire le retour</button></footer>
        </div>`;
      root.querySelector('.mn-title')!.textContent = `${s.mode === 'drive' ? 'Terminus' : 'Balade terminée'} · ${s.terminalName}`;
      root.querySelector('.sm-restart')!.textContent = `Recommencer à ${s.originName}`;
      const returnButton = root.querySelector<HTMLButtonElement>('.sm-return')!;
      returnButton.hidden = !s.returnTo;
      if (s.returnTo) returnButton.textContent = `Faire le retour vers ${s.returnTo}`;
      root.querySelector('.sm-restart')!.addEventListener('click', () => cb.onRestart());
      returnButton.addEventListener('click', () => cb.onReturn());
      root.querySelector('.sm-close')!.addEventListener('click', () => cb.onClose());
      root.classList.add('open');
    },
    hide() {
      open = false;
      root.classList.remove('open');
    },
  };
}

// ───────────────────────────── start hint ─────────────────────────────

export function createHint(parent: HTMLElement) {
  const root = el('div', 'app-hint lt-ui');
  parent.append(root);
  let timer = 0;
  return {
    show(html: string, ms = 12000) {
      root.innerHTML = `<div class="lt-glass hn-box">${html}</div>`;
      root.classList.add('on');
      clearTimeout(timer);
      timer = window.setTimeout(() => root.classList.remove('on'), ms);
    },
    hide() {
      root.classList.remove('on');
    },
    setVisible(v: boolean) {
      root.style.display = v ? '' : 'none';
    },
  };
}
