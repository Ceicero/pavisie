import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  hasRequiredRetentionDays,
  REQUIRED_RETENTION_KEYS,
  toRetentionPatch,
} from '../src/lib/dashboard/privacy-retention';

const PAGE = join(dirname(fileURLToPath(import.meta.url)), '../src/app/dashboard/[guildId]/privacy/page.tsx');

const COMPLETE = {
  logRetentionDays: 90,
  ticketTranscriptRetentionDays: 90,
  automodEventRetentionDays: 90,
};

describe('toRetentionPatch', () => {
  it('omits null, missing, and out-of-range values for required fields', () => {
    expect(
      toRetentionPatch({
        logRetentionDays: null,
        ticketTranscriptRetentionDays: 0,
        automodEventRetentionDays: 1.5,
        auditLogRetentionDays: 365,
      }),
    ).toEqual({});
    expect(toRetentionPatch({ logRetentionDays: 30 })).toEqual({ logRetentionDays: 30 });
    expect(
      toRetentionPatch({
        ...COMPLETE,
        ticketTranscriptRetentionDays: null,
      }),
    ).toEqual({ logRetentionDays: 90, automodEventRetentionDays: 90 });
  });

  it('includes a valid integer for each required field', () => {
    expect(toRetentionPatch({ ...COMPLETE, logRetentionDays: 1, automodEventRetentionDays: 3650 })).toEqual({
      logRetentionDays: 1,
      ticketTranscriptRetentionDays: 90,
      automodEventRetentionDays: 3650,
    });
  });

  it('includes moderationRetentionDays when it is null (indefinite) or a valid integer', () => {
    expect(toRetentionPatch({ ...COMPLETE, moderationRetentionDays: null })).toEqual({
      ...COMPLETE,
      moderationRetentionDays: null,
    });
    expect(toRetentionPatch({ ...COMPLETE, moderationRetentionDays: 30 })).toEqual({
      ...COMPLETE,
      moderationRetentionDays: 30,
    });
  });
});

describe('hasRequiredRetentionDays', () => {
  it('is false if any required field is null, missing, zero, or not an integer in range', () => {
    expect(hasRequiredRetentionDays({})).toBe(false);
    expect(hasRequiredRetentionDays({ ...COMPLETE, logRetentionDays: null })).toBe(false);
    expect(hasRequiredRetentionDays({ ...COMPLETE, ticketTranscriptRetentionDays: undefined })).toBe(false);
    expect(hasRequiredRetentionDays({ ...COMPLETE, automodEventRetentionDays: 0 })).toBe(false);
    expect(hasRequiredRetentionDays({ ...COMPLETE, logRetentionDays: 1.5 })).toBe(false);
    expect(hasRequiredRetentionDays({ ...COMPLETE, ticketTranscriptRetentionDays: 3651 })).toBe(false);
  });

  it('is true when all required fields are integers between 1 and 3650', () => {
    expect(hasRequiredRetentionDays(COMPLETE)).toBe(true);
    expect(
      hasRequiredRetentionDays({
        ...COMPLETE,
        logRetentionDays: 1,
        automodEventRetentionDays: 3650,
        moderationRetentionDays: null,
      }),
    ).toBe(true);
  });
});

function fieldBlock(src: string, key: string): string {
  const start = src.indexOf(`key: '${key}'`);
  expect(start, key).toBeGreaterThanOrEqual(0);
  const fromBrace = src.lastIndexOf('{', start);
  const end = src.indexOf('},', start);
  return src.slice(fromBrace, end + 2);
}

describe('privacy page — Indefinite placeholder', () => {
  it('uses the Indefinite placeholder only on the moderation field', () => {
    const src = readFileSync(PAGE, 'utf8');
    const placeholders = src.match(/['"]Indefinite['"]/g) ?? [];
    expect(placeholders).toHaveLength(1);
    expect(src).toContain("placeholder={field.required ? undefined : 'Indefinite'}");
    expect(src).toContain('required={field.required}');
    expect(src).toContain('disabled={updateRetention.isPending || !hasRequiredRetentionDays(draft)}');

    const moderation = fieldBlock(src, 'moderationRetentionDays');
    expect(moderation).toContain('Leave blank to keep indefinitely.');
    expect(moderation).not.toContain('required: true');

    for (const key of REQUIRED_RETENTION_KEYS) {
      expect(fieldBlock(src, key)).toContain('required: true');
    }
  });
});
