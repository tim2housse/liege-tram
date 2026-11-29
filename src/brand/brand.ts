/**
 * Brand: the "Liège Tram Simulator" wordmark and the T1 line badge (secondary mark), as plain HTML + CSS (no three.js,
 * no images, no TEC / CAF artwork) so that the landing page, the loading screen, the title menu and — later — the
 * teaser video can share it.
 *
 *   wordmarkHTML({ size: 'xl' | 'lg' | 'md' | 'sm', subtitle?: string, badge?: boolean })
 *   badgeHTML()
 *
 * Styling: brand.css (`.brand-*` classes, sized in em: set font-size on a parent to scale).
 */
import './brand.css';

export const BRAND = {
  name: 'Liège Tram Simulator',
  subtitle: 'Ligne T1 · Général Leman → Place Saint-Lambert',
  /** Brand red (the line colour of the badge) and the accent of the rail stripe. */
  red: '#e2232f',
  gold: '#f2b84b',
};

export interface WordmarkOptions {
  size?: 'xl' | 'lg' | 'md' | 'sm';
  subtitle?: string | false;
  badge?: boolean;
}

/** Secondary mark: the T1 line badge (rounded square, white on red). */
export function badgeHTML(label = 'T1'): string {
  return `<span class="brand-badge" aria-hidden="true">${label}</span>`;
}

/**
 * Wordmark: "LIÈGE" set wide above a heavy italic "TRAM SIMULATOR", underlined by two converging rails (an SVG
 * perspective track), optional T1 badge on the left and a subtitle line under it.
 */
export function wordmarkHTML(o: WordmarkOptions = {}): string {
  const size = o.size ?? 'lg';
  const sub = o.subtitle === false ? '' : (o.subtitle ?? BRAND.subtitle);
  return `<div class="brand-wordmark brand-${size}" role="img" aria-label="${BRAND.name}">
  ${o.badge ? badgeHTML() : ''}
  <div class="brand-text">
    <span class="brand-city">Liège</span>
    <span class="brand-name">Tram<span class="brand-sim">Simulator</span></span>
    <svg class="brand-rails" viewBox="0 0 400 14" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 13 L400 4" /><path d="M0 4 L400 1" />
      <g class="brand-sleepers">${Array.from({ length: 24 }, (_, i) => {
        const x = 6 + i * 16.6;
        const yTop = 4 - (x / 400) * 3;
        const yBot = 13 - (x / 400) * 9;
        return `<path d="M${x.toFixed(1)} ${yTop.toFixed(2)} L${(x - 2).toFixed(1)} ${yBot.toFixed(2)}" />`;
      }).join('')}</g>
    </svg>
    ${sub ? `<span class="brand-sub">${sub}</span>` : ''}
  </div>
</div>`;
}
