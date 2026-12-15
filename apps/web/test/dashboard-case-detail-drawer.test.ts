import { describe, expect, it } from 'vitest';
import { caseExpirySuffix, caseSectionState } from '../src/components/dashboard/moderation/case-detail-drawer';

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

// The drawer content renders inside a Radix Sheet portal, which is empty under renderToStaticMarkup, so the
// inline "Something went wrong" / "Try again" row in each section is checked by inspection. These tests cover
// the exported pure helper that decides which state each section shows.
describe('caseSectionState', () => {
  it("returns 'loading' while the section query is loading", () => {
    expect(caseSectionState(true, null, undefined)).toBe('loading');
  });

  it("returns 'error' when the query failed with no data, instead of an empty list", () => {
    expect(caseSectionState(false, new Error('warnings failed'), undefined)).toBe('error');
  });

  it("returns 'ready' when a refetch failed but data is cached", () => {
    expect(caseSectionState(false, new Error('refetch failed'), { items: [] })).toBe('ready');
  });

  it("returns 'ready' when loaded, including an empty list so a real \"None.\" still shows", () => {
    expect(caseSectionState(false, null, { items: [] })).toBe('ready');
    expect(caseSectionState(false, null, { items: [{ id: 'w1' }] })).toBe('ready');
  });
});
