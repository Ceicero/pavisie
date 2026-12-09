import { describe, expect, it } from 'vitest';
import type { ModerationCase } from '@pavisie/database';
import { toModerationCaseDto } from '../src/lib/dto';

function caseRow(metadata: ModerationCase['metadata']): ModerationCase {
  return {
    id: 'case1',
    guildId: '666666666666666666',
    caseNumber: 3,
    type: 'ROLE_ADD',
    targetId: '444444444444444444',
    moderatorId: '555555555555555555',
    reason: null,
    evidenceUrls: [],
    durationMs: 60_000,
    expiresAt: new Date('2026-01-01T00:01:00Z'),
    expiredAt: new Date('2026-01-01T00:00:01Z'),
    dmSent: false,
    metadata,
    source: 'BOT',
    automodRuleId: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:01Z'),
    deletedAt: null,
  };
}

describe('toModerationCaseDto: notApplied', () => {
  it('is true when the metadata says the action was not applied', () => {
    const dto = toModerationCaseDto(caseRow({ enforcerMute: true, roleId: 'r1', notApplied: true }));
    expect(dto.notApplied).toBe(true);
    expect(dto.expiredAt).toBe('2026-01-01T00:00:01.000Z');
  });

  it('is false for an ordinary case, a false flag and empty or null metadata', () => {
    expect(toModerationCaseDto(caseRow({ enforcerMute: true, roleId: 'r1' })).notApplied).toBe(false);
    expect(toModerationCaseDto(caseRow({ notApplied: false })).notApplied).toBe(false);
    expect(toModerationCaseDto(caseRow({})).notApplied).toBe(false);
    expect(toModerationCaseDto(caseRow(null)).notApplied).toBe(false);
  });
});
