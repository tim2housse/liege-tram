/**
 * Landing page markup and behaviour (French). Pure DOM, no dependency on the simulator.
 * Images: public/landing/<name>-{960,1920}.{webp,jpg} (real captures, dev/app-landing-shots.ts).
 * Optional music: public/assets/audio/music/landing.mp3 (sound toggle, off by default, hidden when the file is absent).
 */
import { BRAND, badgeHTML, wordmarkHTML } from '../brand/brand.ts';

export interface LandingOptions {
  onStart(): Promise<void>;
}

const MUSIC_URL = '/assets/audio/music/landing.mp3';
const REPO_URL = 'https://github.com/eschnou/liege-tram';
const DISCORD_URL = 'https://discord.com/invite/3XPsmCRNE2';

const pic = (name: string, alt: string, cls = '', eager = false) => `<picture class="${cls}">
  <source type="image/webp" srcset="/landing/${name}-960.webp 960w, /landing/${name}-1920.webp 1920w" sizes="100vw">
  <img src="/landing/${name}-1920.jpg" srcset="/landing/${name}-960.jpg 960w, /landing/${name}-1920.jpg 1920w" sizes="100vw" alt="${alt}" ${eager ? 'fetchpriority="high"' : 'fetchpriority="low"'} decoding="async">
</picture>`;

const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>';
const ICON_SOUND_ON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" fill="currentColor"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';
const ICON_SOUND_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z" fill="currentColor"/><path d="M16 9.5l5 5m0-5l-5 5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>';

const FEATURES: { t: string; d: string; icon: string }[] = [
  {
    t: 'Conduite réaliste',
    d: 'Manipulateur traction / freinage, inverseur, pantographe, veille, portes côté quai, signaux et limitations : arrêtez vos 32 m de tram pile sur le repère du quai.',
    icon: '<svg viewBox="0 0 32 32"><rect x="13" y="3" width="6" height="26" rx="3"/><rect x="8" y="11" width="16" height="5" rx="2.5" class="f"/></svg>',
  },
  {
    t: 'Balade automatique',
    d: 'Laissez le tram rouler seul et regardez la ville défiler : piétons, voitures, vélos et autres rames de la ligne vivent autour de vous.',
    icon: '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="12"/><path d="M13 10.5v11l9-5.5z" class="f"/></svg>',
  },
  {
    t: 'Météo et heure',
    d: 'Du soleil de midi à la nuit éclairée par les lampadaires, sous la pluie, l’orage, le brouillard ou la neige — essuie-glace compris.',
    icon: '<svg viewBox="0 0 32 32"><circle cx="12" cy="12" r="5" class="f"/><path d="M10 26a6 6 0 0 1 1-11.9A8 8 0 0 1 26 17a4.5 4.5 0 0 1-1 9z"/></svg>',
  },
  {
    t: 'Six caméras',
    d: 'Cabine de conduite, place voyageur côté fenêtre, poursuite, bord de voie, drone et orbite libre — et un mode photo.',
    icon: '<svg viewBox="0 0 32 32"><rect x="3" y="9" width="19" height="15" rx="3"/><path d="M22 14l7-4v13l-7-4z" class="f"/></svg>',
  },
];

const CONTROLS: [string[], string][] = [
  [['Z', 'S'], 'Manipulateur : traction / freinage'],
  [['X'], 'Point mort'],
  [['A', 'D'], 'Libérer les portes gauche / droite'],
  [['G'], 'Fermer les portes (maintenir)'],
  [['Espace'], 'Veille (si l’assistance est coupée)'],
  [['1', '…', '6'], 'Caméras'],
  [['N'], 'Balade automatique'],
  [['Y'], 'Météo'],
  [['H'], 'Aide complète'],
  [['Échap'], 'Pause et réglages'],
];

export function renderLanding(root: HTMLElement, o: LandingOptions): void {
  const mobile = matchMedia('(pointer: coarse)').matches && Math.min(innerWidth, innerHeight) < 700;
  root.className = 'lp';
  root.innerHTML = `
  <header class="lp-nav">
    <a class="lp-nav-brand" href="#top" aria-label="${BRAND.name}">${wordmarkHTML({ size: 'sm', subtitle: false, badge: true })}</a>
    <nav class="lp-nav-links">
      <a href="#features">Le simulateur</a>
      <a href="#controls">Commandes</a>
      <a href="#config">Configuration</a>
      <button type="button" class="lp-sound" hidden aria-pressed="false" title="Musique">${ICON_SOUND_OFF}<span>Musique</span></button>
    </nav>
  </header>

  <section class="lp-hero" id="top">
    ${pic('avroy', 'Vue depuis la cabine du tram sur la voie engazonnée du boulevard d’Avroy', 'lp-hero-img', true)}
    <div class="lp-hero-shade"></div>
    <div class="lp-hero-content">
      ${wordmarkHTML({ size: 'xl', badge: false })}
      <p class="lp-lede">Prenez les commandes du tram de Liège. Conduisez la ligne T1 de Général Leman, via la Gare des Guillemins, à la Place Saint-Lambert, à travers une ville vivante — de jour comme de nuit, par tous les temps.</p>
      <div class="lp-cta">
        <button type="button" class="lp-start">${ICON_PLAY}<span>Démarrer</span></button>
        <a class="lp-ghost" href="#features">Découvrir</a>
      </div>
      <p class="lp-req">Gratuit, dans le navigateur · Chrome ou Safari sur un ordinateur récent · environ 4 km, 9 arrêts</p>
      <p class="lp-mobile">Ce simulateur a besoin d’un ordinateur (clavier, carte graphique). Revenez depuis un ordinateur pour prendre les commandes.</p>
    </div>
    <a class="lp-scroll" href="#features" aria-label="Défiler">▾</a>
  </section>

  <section class="lp-section lp-features" id="features">
    <div class="lp-wrap">
      <p class="lp-kicker">${badgeHTML()} Ligne T1 · Général Leman → Saint-Lambert</p>
      <h2>Une ligne de tram entière, recréée à l’échelle.</h2>
      <p class="lp-intro">Le CAF Urbos de la ligne T1, ses quais et sa caténaire, la gare de Calatrava, le boulevard d’Avroy et sa voie engazonnée, le pont d’Avroy et la Sauvenière : la ville est reconstruite à partir des données ouvertes, et elle vit autour du tram.</p>
      <div class="lp-grid">
        ${FEATURES.map((f) => `<article class="lp-card"><div class="lp-card-ico">${f.icon}</div><h3>${f.t}</h3><p>${f.d}</p></article>`).join('')}
      </div>
    </div>
  </section>

  <section class="lp-band">
    ${pic('guillemins', 'Le tram devant la gare des Guillemins', 'lp-band-img')}
    <div class="lp-band-text"><h3>Gare des Guillemins</h3><p>Départ sous la voûte de Calatrava, huit arrêts jusqu’au cœur de la ville.</p></div>
  </section>
  <section class="lp-band lp-band-right">
    ${pic('night', 'Le tram la nuit, éclairé par les lampadaires', 'lp-band-img')}
    <div class="lp-band-text"><h3>La nuit tombe</h3><p>Lampadaires, vitrines et fenêtres allumées, phares des voitures : la ville change de visage.</p></div>
  </section>

  <section class="lp-section" id="controls">
    <div class="lp-wrap lp-two">
      <div>
        <h2>Les commandes essentielles</h2>
        <p class="lp-intro">Touches indiquées pour un clavier AZERTY (elles suivent la position physique : <kbd>W</kbd> en QWERTY pour <kbd>Z</kbd>). Une manette est aussi reconnue. L’aide complète s’ouvre en jeu avec <kbd>H</kbd>.</p>
      </div>
      <dl class="lp-keys">
        ${CONTROLS.map(([k, l]) => `<div><dt>${k.map((x) => (x === '…' ? '<span class="lp-dots">–</span>' : `<kbd>${x}</kbd>`)).join('')}</dt><dd>${l}</dd></div>`).join('')}
      </dl>
    </div>
  </section>

  <section class="lp-section lp-config" id="config">
    <div class="lp-wrap lp-two">
      <div>
        <h2>Configuration</h2>
        <p class="lp-intro">Un ordinateur récent avec Chrome ou Safari (WebGL 2). La qualité graphique s’adapte automatiquement à votre machine et se règle dans le menu. Le premier chargement prend un peu de temps : la ville entière est construite dans votre navigateur.</p>
      </div>
      <ul class="lp-list">
        <li><b>Recommandé</b> Mac Apple Silicon ou PC avec carte graphique dédiée</li>
        <li><b>Navigateur</b> Chrome, Edge ou Safari récents</li>
        <li><b>Contrôles</b> clavier et souris, ou manette</li>
        <li><b>Casque VR</b> un mode casque est prévu</li>
      </ul>
    </div>
    <div class="lp-final">
      <button type="button" class="lp-start lp-start-2">${ICON_PLAY}<span>Démarrer</span></button>
    </div>
  </section>

  <footer class="lp-foot">
    <div class="lp-wrap">
      ${wordmarkHTML({ size: 'sm', subtitle: false })}
      <p>Projet indépendant et non officiel, sans lien avec l’OTW / TEC, Tram’Ardent, CAF, la SNCB ni la Ville de Liège. Les noms, logos et livrées appartiennent à leurs propriétaires et ne sont montrés que pour représenter la ligne réelle.</p>
      <p class="lp-links">
        <a href="${REPO_URL}" target="_blank" rel="noopener">Code source (licence MIT)</a>
        <a href="${REPO_URL}/issues" target="_blank" rel="noopener">Signaler un problème</a>
        <a href="${DISCORD_URL}" target="_blank" rel="noopener">Communauté Discord</a>
      </p>
      <p>© 2026 Transcode SRL · <a href="mailto:hello@transcode.be">hello@transcode.be</a></p>
      <p class="lp-credits">Données cartographiques © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">les contributeurs d’OpenStreetMap</a> (ODbL) · Relief LiDAR et orthophotos : Service public de Wallonie (CC BY 4.0, modifiés) · Façades décrites d’après des photos <a href="https://panoramax.xyz" target="_blank" rel="noopener">Panoramax</a> de Mizuna et Eebie (CC BY-SA 4.0) · Personnages : Microsoft Rocketbox (MIT) · Voix, sons et musique générés avec ElevenLabs · <a href="/THIRD-PARTY-NOTICES.txt" target="_blank" rel="noopener">Toutes les licences</a></p>
    </div>
  </footer>
  <div class="lp-curtain"><span>Chargement du simulateur…</span></div>`;

  if (mobile) root.classList.add('is-mobile');

  // ── music (optional asset) ──
  const soundBtn = root.querySelector<HTMLButtonElement>('.lp-sound')!;
  let music: HTMLAudioElement | null = null;
  let playing = false;
  fetch(MUSIC_URL, { method: 'HEAD' })
    .then((r) => {
      if (r.ok && (r.headers.get('content-type') ?? '').startsWith('audio')) soundBtn.hidden = false;
    })
    .catch(() => {});
  const setSound = (on: boolean) => {
    playing = on;
    soundBtn.setAttribute('aria-pressed', String(on));
    soundBtn.innerHTML = `${on ? ICON_SOUND_ON : ICON_SOUND_OFF}<span>Musique</span>`;
    if (on) {
      music ??= Object.assign(new Audio(MUSIC_URL), { loop: true, volume: 0.25 });
      music.volume = 0.25;
      void music.play().catch(() => setSound(false));
    } else music?.pause();
  };
  soundBtn.addEventListener('click', () => setSound(!playing));
  const fadeMusic = () => {
    if (!music || !playing) return;
    const m = music;
    const v0 = m.volume;
    const t0 = performance.now();
    const step = () => {
      const k = Math.min(1, (performance.now() - t0) / 900);
      m.volume = v0 * (1 - k);
      if (k < 1) requestAnimationFrame(step);
      else m.pause();
    };
    step();
  };

  // ── navigation: solid bar once the page has scrolled, current section highlighted ──
  const nav = root.querySelector<HTMLElement>('.lp-nav')!;
  const navLinks = [...root.querySelectorAll<HTMLAnchorElement>('.lp-nav-links a')];
  const navTargets = navLinks.map((a) => root.querySelector<HTMLElement>(a.getAttribute('href')!));
  const onScroll = () => {
    nav.classList.toggle('is-scrolled', scrollY > 24);
    let current = -1;
    for (let i = 0; i < navTargets.length; i++) {
      const t = navTargets[i];
      if (t && t.getBoundingClientRect().top <= innerHeight * 0.4) current = i;
    }
    for (let i = 0; i < navLinks.length; i++) navLinks[i].classList.toggle('is-current', i === current);
  };
  addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // ── start ──
  let started = false;
  const start = async () => {
    if (started) return;
    started = true;
    fadeMusic();
    root.classList.add('is-starting');
    try {
      await o.onStart();
      removeEventListener('scroll', onScroll);
      root.remove();
      scrollTo(0, 0);
    } catch (e) {
      console.error('[landing] simulator failed to load', e);
      started = false;
      root.classList.remove('is-starting');
    }
  };
  for (const b of root.querySelectorAll<HTMLButtonElement>('.lp-start')) b.addEventListener('click', () => void start());
  // prefetch the simulator chunk when the visitor shows intent (hover / focus), not before
  const prefetch = () => void import('../app/main.ts').catch(() => {});
  root.querySelector('.lp-start')?.addEventListener('pointerenter', prefetch, { once: true });
}
