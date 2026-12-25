// Pure saved-embed validation and list helpers for `/embed` (kept free of discord.js so guild plugin
// config stays bounded and the rules are directly unit-testable).
import { EMBED_LIMITS } from '@pavisie/core';
import { z } from 'zod';
import { isPayloadEmpty, type EmbedBuilderPayload } from './embed-payload';

/** Saved embed names: 1..32 chars, lowercase `[a-z0-9]` first, then `[a-z0-9_-]`. */
export const SAVED_EMBED_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Hard cap per guild so `UtilityConfig.savedEmbeds` stays bounded. */
export const SAVED_EMBED_MAX = 25;

/** Trim + lowercase a raw name as typed by a user (validation happens separately against `SAVED_EMBED_NAME_RE`). */
export function normalizeSavedEmbedName(raw: string): string {
  return raw.trim().toLowerCase();
}

/** True when `name` (already normalized) is a valid saved embed name. */
export function isValidSavedEmbedName(name: string): boolean {
  return SAVED_EMBED_NAME_RE.test(name);
}

const optionalTrimmed = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value ? value : undefined));

const optionalColorHex = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value ? value : undefined))
  .pipe(
    z
      .string()
      .regex(/^#?[0-9a-fA-F]{6}$/)
      .optional(),
  );

const optionalImageUrl = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value ? value : undefined))
  .pipe(
    z
      .string()
      .url()
      .max(500)
      .refine((url) => /^https?:\/\//i.test(url), 'Image URL must be http(s).')
      .optional(),
  );

/** Strict schema for one saved embed stored in guild plugin config. */
export const savedEmbedSchema = z
  .object({
    name: z.string().trim().toLowerCase().regex(SAVED_EMBED_NAME_RE),
    title: optionalTrimmed(EMBED_LIMITS.title),
    description: optionalTrimmed(EMBED_LIMITS.description),
    colorHex: optionalColorHex,
    imageUrl: optionalImageUrl,
    footer: optionalTrimmed(EMBED_LIMITS.footer),
  })
  .strict()
  .refine((embed) => Boolean(embed.title || embed.description || embed.imageUrl || embed.footer), {
    message: 'Saved embed must have at least one visible field.',
  });

export const savedEmbedsSchema = z.array(savedEmbedSchema).max(SAVED_EMBED_MAX).default([]);

export type SavedEmbed = z.infer<typeof savedEmbedSchema>;

function payloadToSavedEmbed(name: string, payload: EmbedBuilderPayload): SavedEmbed | undefined {
  const parsed = savedEmbedSchema.safeParse({
    name,
    title: payload.title,
    description: payload.description,
    colorHex: payload.colorHex,
    imageUrl: payload.imageUrl,
    footer: payload.footer,
  });
  return parsed.success ? parsed.data : undefined;
}

/** Finds a saved embed by raw (un-normalized) name. */
export function findSavedEmbed(list: readonly SavedEmbed[], rawName: string): SavedEmbed | undefined {
  const name = normalizeSavedEmbedName(rawName);
  return list.find((entry) => entry.name === name);
}

/**
 * Inserts or replaces a saved embed. Rejects invalid names, empty payloads, and a 26th distinct name.
 * An existing name is replaced in place so the list length stays the same.
 */
export function upsertSavedEmbed(
  list: readonly SavedEmbed[],
  rawName: string,
  payload: EmbedBuilderPayload,
):
  | { ok: true; next: SavedEmbed[]; updated: boolean; entry: SavedEmbed }
  | { ok: false; error: 'badName' | 'empty' | 'limit' } {
  const name = normalizeSavedEmbedName(rawName);
  if (!isValidSavedEmbedName(name)) {
    return { ok: false, error: 'badName' };
  }
  if (isPayloadEmpty(payload)) {
    return { ok: false, error: 'empty' };
  }

  const entry = payloadToSavedEmbed(name, payload);
  if (!entry) {
    return { ok: false, error: 'empty' };
  }

  const index = list.findIndex((item) => item.name === name);
  if (index >= 0) {
    const next = list.map((item, i) => (i === index ? entry : item));
    return { ok: true, next, updated: true, entry };
  }
  if (list.length >= SAVED_EMBED_MAX) {
    return { ok: false, error: 'limit' };
  }
  return { ok: true, next: [...list, entry], updated: false, entry };
}

/** Removes a saved embed by raw name. Missing names leave the list unchanged. */
export function removeSavedEmbed(
  list: readonly SavedEmbed[],
  rawName: string,
): { removed: boolean; next: SavedEmbed[] } {
  const name = normalizeSavedEmbedName(rawName);
  const next = list.filter((entry) => entry.name !== name);
  return { removed: next.length !== list.length, next };
}
