import { describe, expect, it } from 'vitest';
import { isNearMissPenalty, isRulePenalty } from './scoring.ts';

describe('isRulePenalty', () => {
  it('does not classify a near miss as a rules infraction', () => {
    expect(isRulePenalty('Quasi-collision')).toBe(false);
  });

  it('keeps actual collisions and driving-rule penalties in the infraction summary', () => {
    expect(isRulePenalty('Collision avec un piéton')).toBe(true);
    expect(isRulePenalty('Excès de vitesse')).toBe(true);
  });
});

describe('isNearMissPenalty', () => {
  it('recognizes the near-miss score event', () => {
    expect(isNearMissPenalty('Quasi-collision')).toBe(true);
    expect(isNearMissPenalty('Collision avec un piéton')).toBe(false);
  });
});
