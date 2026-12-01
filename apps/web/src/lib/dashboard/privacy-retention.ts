import type { RetentionPolicyDto } from '@pavisie/types';

export type RetentionDraft = Partial<Omit<RetentionPolicyDto, 'guildId' | 'updatedAt'>>;

/** Fields the API requires as a 1–3650 day integer. Blanks cannot be sent as null. */
export const REQUIRED_RETENTION_KEYS = [
  'logRetentionDays',
  'ticketTranscriptRetentionDays',
  'automodEventRetentionDays',
] as const;

export type RequiredRetentionKey = (typeof REQUIRED_RETENTION_KEYS)[number];

const MIN_DAYS = 1;
const MAX_DAYS = 3650;

export function isRetentionDayValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_DAYS && value <= MAX_DAYS;
}

export function hasRequiredRetentionDays(draft: RetentionDraft): boolean {
  return REQUIRED_RETENTION_KEYS.every((key) => isRetentionDayValue(draft[key]));
}

/**
 * PUT body for `/privacy/retention`.
 * `moderationRetentionDays` may be `null` (indefinite). Required fields are included
 * only when they are integers in range; blanks are omitted so they are never sent as null.
 */
export function toRetentionPatch(draft: RetentionDraft): RetentionDraft {
  const patch: RetentionDraft = {};
  const moderation = draft.moderationRetentionDays;
  if (moderation === null || isRetentionDayValue(moderation)) {
    patch.moderationRetentionDays = moderation;
  }
  for (const key of REQUIRED_RETENTION_KEYS) {
    if (isRetentionDayValue(draft[key])) {
      patch[key] = draft[key];
    }
  }
  return patch;
}
