/**
 * Buildings that are hand-modelled by the `landmarks` part and must therefore be skipped by the generic
 * `buildings` part. OWNED BY THE ORCHESTRATOR / the landmarks author. Match on BuildingData.landmarkId or id.
 */
export const HAND_MODELLED_LANDMARK_IDS: ReadonlySet<string> = new Set<string>([
  'lm-w43683048', // Liège-Guillemins (roof outline w43683048)
  'lm-w368951511', // Tour des Finances / Tour Paradis
  'lm-w55801871', // Opéra Royal de Wallonie
  'lm-r557864', // Palais des Princes-Évêques (r557864 + neo-Gothic west wing w55616460)
]);
export const STANDARD_STADIUM_BUILDING_IDS: ReadonlySet<string> = new Set<string>([
  'w147548064', // Stade Maurice-Dufrasne: east stand
  'w147548068', // Stade Maurice-Dufrasne: main stand
]);
export const HAND_MODELLED_BUILDING_IDS: ReadonlySet<string> = new Set<string>([
  'w549525400', // Guillemins station complex outline (train_station, 27.7 m block) — replaced by the vault + undercroft
  ...STANDARD_STADIUM_BUILDING_IDS,
]);

/**
 * Statue nodes (FurnitureData kind 'statue', matched by name) that the `landmarks` part models by hand; the
 * `furniture` part should skip them so they are not drawn twice (it does not read this set yet).
 */
export const HAND_MODELLED_STATUE_NAMES: ReadonlySet<string> = new Set<string>([
  'Charles Rogier',
  'Résistance armée',
  'Résistance intellectuelle',
]);
