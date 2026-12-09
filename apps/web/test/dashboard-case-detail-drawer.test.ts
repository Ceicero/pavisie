import { describe, expect, it } from 'vitest';
import { caseExpirySuffix } from '../src/components/dashboard/moderation/case-detail-drawer';

const EXPIRED_AT = '2026-01-02T00:00:00.000Z';

describe('caseExpirySuffix', () => {
  it('shows (not confirmed) when notApplied is true and expiredAt is set', () => {
    expect(caseExpirySuffix(EXPIRED_AT, true)).toBe(' (not confirmed)');
  });

  it('keeps (already applied) when notApplied is false and expiredAt is set', () => {
    expect(caseExpirySuffix(EXPIRED_AT, false)).toBe(' (already applied)');
  });

  it('keeps (already applied) when notApplied is missing and expiredAt is set', () => {
    expect(caseExpirySuffix(EXPIRED_AT, undefined)).toBe(' (already applied)');
  });

  it('shows neither suffix when expiredAt is null', () => {
    expect(caseExpirySuffix(null, true)).toBe('');
    expect(caseExpirySuffix(null, false)).toBe('');
  });
});
