// Collects the text of a message's embeds and the links and invite codes found across the message. Pure and
// discord.js-free, like the rest of the engine: `normalize.ts` feeds it plain embed data and the evaluators read
// the result. Everything is bounded, so a message full of large embeds costs a fixed amount of work.
import { extractInviteCodes, extractLinkHostnames, uniqueInOrder } from './text-utils';

/** Most embeds read from one message. */
export const MAX_EMBEDS = 10;
/** Most fields read from one embed. */
export const MAX_EMBED_FIELDS = 25;
/** Most characters of embed text kept for one message, across all of its embeds. */
export const MAX_EMBED_TEXT_CHARS = 8000;

/** The parts of an embed that are read. Both discord.js `Embed` and API embed payloads satisfy it. */
export interface EmbedLike {
  title?: string | null;
  description?: string | null;
  url?: string | null;
  author?: { name?: string | null; url?: string | null } | null;
  footer?: { text?: string | null } | null;
  fields?: readonly { name?: string | null; value?: string | null }[] | null;
}

/** The slice of a message `link-extract` reads. */
export interface LinkSourceMessage {
  content: string;
  embedTexts?: readonly string[];
}

function embedToText(embed: EmbedLike): string {
  const parts: (string | null | undefined)[] = [
    embed.title,
    embed.description,
    embed.url,
    embed.author?.name,
    embed.author?.url,
  ];
  for (const field of (embed.fields ?? []).slice(0, MAX_EMBED_FIELDS)) {
    parts.push(field.name, field.value);
  }
  parts.push(embed.footer?.text);
  return parts.filter((p): p is string => typeof p === 'string' && p.length > 0).join('\n');
}

/** Applies the embed-count and total-length caps to already-built embed texts. */
export function capEmbedTexts(texts: readonly string[] | undefined): string[] {
  const out: string[] = [];
  let remaining = MAX_EMBED_TEXT_CHARS;
  for (const text of (texts ?? []).slice(0, MAX_EMBEDS)) {
    if (remaining <= 0) break;
    if (text.length === 0) continue;
    const kept = text.length > remaining ? text.slice(0, remaining) : text;
    out.push(kept);
    remaining -= kept.length;
  }
  return out;
}

/** One text per embed, capped at `MAX_EMBEDS` embeds, `MAX_EMBED_FIELDS` fields each and `MAX_EMBED_TEXT_CHARS` characters in all. */
export function collectEmbedTexts(embeds: readonly EmbedLike[] | null | undefined): string[] {
  if (!embeds || embeds.length === 0) return [];
  return capEmbedTexts(embeds.slice(0, MAX_EMBEDS).map(embedToText));
}

/** A stable fingerprint of a message's embed text, used to tell whether its embeds changed. */
export function embedSignature(embeds: readonly EmbedLike[] | null | undefined): string {
  return collectEmbedTexts(embeds).join('\u0000');
}

/** The message text followed by its (capped) embed texts: every place links are looked for. */
export function linkSources(message: LinkSourceMessage): string[] {
  return [message.content, ...capEmbedTexts(message.embedTexts)];
}

/** Every link hostname in the message text and embeds, each listed once, in order of first appearance. */
export function extractAllHostnames(message: LinkSourceMessage): string[] {
  return uniqueInOrder(linkSources(message).flatMap((text) => extractLinkHostnames(text)));
}

/** Every invite code in the message text and embeds, each listed once, in order of first appearance. */
export function extractAllInviteCodes(message: LinkSourceMessage): string[] {
  return uniqueInOrder(linkSources(message).flatMap((text) => extractInviteCodes(text)));
}
