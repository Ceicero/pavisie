import { describe, expect, it } from 'vitest';
import { isCaseNotApplied } from '../not-applied';

describe('isCaseNotApplied', () => {
  it('is true when metadata.notApplied is true', () => {
    expect(isCaseNotApplied({ enforcerMute: true, roleId: 'r1', notApplied: true })).toBe(true);
  });

  it('is false when metadata.notApplied is false', () => {
    expect(isCaseNotApplied({ notApplied: false })).toBe(false);
  });

  it('is false for a truthy non-true value', () => {
    expect(isCaseNotApplied({ notApplied: 'true' })).toBe(false);
    expect(isCaseNotApplied({ notApplied: 1 })).toBe(false);
  });

  it('is false when the key is missing', () => {
    expect(isCaseNotApplied({ enforcerMute: true, roleId: 'r1' })).toBe(false);
    expect(isCaseNotApplied({})).toBe(false);
  });

  it('is false for null, undefined and non-objects', () => {
    expect(isCaseNotApplied(null)).toBe(false);
    expect(isCaseNotApplied(undefined)).toBe(false);
    expect(isCaseNotApplied('notApplied')).toBe(false);
    expect(isCaseNotApplied(true)).toBe(false);
    expect(isCaseNotApplied(42)).toBe(false);
  });
});
