/** Pipeline parameters (CLI: --from=..., --to=..., --corridor=500, ...). */
export interface Config {
  /** Station names as in OSM (stop_position name). */
  from: string;
  to: string;
  /** Detailed corridor half-width around the tracks, metres. */
  corridor: number;
  /** Tall buildings (> tallMin m) are kept out to this distance. */
  skyline: number;
  tallMin: number;
  /** Run-in / run-out beyond the end stations, metres. */
  runout: number;
  /** Terrain: margin around the segment bbox and cell size. */
  terrainMargin: number;
  terrainCell: number;
  /** Explicit route relations (otherwise chosen automatically among the T1 relations). */
  outRel?: number;
  inRel?: number;
  /** All route relations of the line (overview). */
  lineRelations: number[];
  /** Gaussian sigma (m) for alignment smoothing. */
  smoothSigma: number;
  /** DSM crown detection band half-width around the tracks (0 = off). */
  crownBand: number;
  crownStep: number;
  ortho: boolean;
  orthoService: string;
  orthoPx: number;
  lidarConcurrency: number;
  outDir: string;
}

export const DEFAULTS: Config = {
  from: 'Général Leman',
  to: 'Place Saint-Lambert',
  corridor: 500,
  skyline: 1500,
  tallMin: 25,
  runout: 200,
  terrainMargin: 1700,
  terrainCell: 20,
  lineRelations: [18173312, 18173310, 18173313, 18173311, 18173307, 18173306, 19000741, 19000740, 21294643],
  smoothSigma: 4,
  crownBand: 35,
  crownStep: 2.5,
  ortho: true,
  orthoService: 'IMAGERIE/ORTHO_2025_PRINTEMPS',
  orthoPx: 3072,
  lidarConcurrency: 12,
  outDir: 'public/data',
};

export function parseArgs(argv: string[]): Config {
  const cfg: Config = { ...DEFAULTS };
  for (const a of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(a);
    if (!m) continue;
    const k = m[1].replace(/-([a-z])/g, (_, c: string) => c.toUpperCase()) as keyof Config;
    const v = m[2] ?? 'true';
    if (!(k in DEFAULTS) && k !== 'outRel' && k !== 'inRel') {
      console.warn(`unknown option --${m[1]}`);
      continue;
    }
    const cur = (DEFAULTS as unknown as Record<string, unknown>)[k];
    let val: unknown = v;
    if (k === 'lineRelations') val = v.split(',').map(Number);
    else if (typeof cur === 'number' || k === 'outRel' || k === 'inRel') val = Number(v);
    else if (typeof cur === 'boolean') val = v !== 'false' && v !== '0';
    (cfg as unknown as Record<string, unknown>)[k] = val;
  }
  return cfg;
}
