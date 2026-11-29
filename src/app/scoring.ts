const RULE_PENALTY_REASON = /vitesse|signal|portes|urgence|veille|pantographe|départ|heurt/i;

export function isNearMissPenalty(reason: string): boolean {
  return /^quasi-collision$/i.test(reason);
}

export function isRulePenalty(reason: string): boolean {
  return RULE_PENALTY_REASON.test(reason) || /^collision\b/i.test(reason);
}
