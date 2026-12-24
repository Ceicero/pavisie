// Tag rendering (spec CG-02). Tags are plain text and/or a flat embed rendered with the welcome engine's fixed,
// non-recursive `renderTemplate` variable set — `{user}`, `{user.tag}`, `{user.id}`, `{server}`,
// `{memberCount}`, `{mention}`, `{args}` — and nothing else is ever evaluated. Pure trigger/name/schema logic lives in
// `./tag-schemas.ts` (discord.js-free so the API can import it); this module adds the discord.js `EmbedBuilder`
// side and is what the bot's command/event code uses.
import { EmbedBuilder, type Guild, type MessageMentionOptions, type User } from 'discord.js';
import { EMBED_LIMITS, sanitizeEmbedText, truncate } from '@pavisie/core';
import { renderTemplate, type TemplateVars } from '../roles/engine';
import { parseColorHex } from '../utility/embed-payload';
import { isTagEmbedEmpty, tagEmbedSchema, type TagEmbedInput } from './tag-schemas';

export * from './tag-schemas';

export interface RenderableTag {
  content: string | null | undefined;
  embed: unknown;
}

export interface RenderedTag {
  content?: string;
  embeds?: EmbedBuilder[];
  allowedMentions: MessageMentionOptions;
}

/** Tag template variables, including optional `/tag show` `args` text. */
export interface TagTemplateVars extends TemplateVars {
  args: string;
}

/** Delimiter that separates random response variants in a tag's stored content. */
export const TAG_RESPONSE_DELIMITER = '|||';

/**
 * Splits tag content into random-response variants. A string without `|||` is returned as a single
 * variant so Discord `||spoiler||` markdown stays intact. Blank segments around `|||` are dropped;
 * if fewer than two non-empty variants remain, the original string is returned unchanged.
 */
export function splitTagResponses(content: string): string[] {
  if (!content.includes(TAG_RESPONSE_DELIMITER)) {
    return [content];
  }
  const variants = content
    .split(TAG_RESPONSE_DELIMITER)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (variants.length < 2) {
    return [content];
  }
  return variants;
}

/** Picks one response variant. Single-variant tags (including malformed `|||`) pass through unchanged. */
export function pickTagResponse(content: string, rng: () => number = Math.random): string {
  const variants = splitTagResponses(content);
  if (variants.length <= 1) {
    return variants[0] ?? content;
  }
  const r = rng();
  const idx = Math.min(variants.length - 1, Math.max(0, Math.floor(r * variants.length)));
  return variants[idx]!;
}

/** Builds the fixed template variable set for a tag invoked by (or triggered by a message from) `user` in `guild`. */
export function tagTemplateVars(user: User, guild: Guild, args?: string | null): TagTemplateVars {
  return {
    user: user.username,
    'user.tag': user.tag,
    'user.id': user.id,
    server: guild.name,
    memberCount: guild.memberCount,
    mention: `<@${user.id}>`,
    args: args?.trim() ?? '',
  };
}

/** Coerces the stored `Tag.embed` JSON into a validated flat embed payload (or `undefined` if absent/invalid/empty). */
export function parseStoredTagEmbed(raw: unknown): TagEmbedInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const parsed = tagEmbedSchema.safeParse(raw);
  if (!parsed.success || isTagEmbedEmpty(parsed.data)) return undefined;
  return parsed.data;
}

/**
 * Renders a tag for sending: template tokens substituted (unknown tokens stay literal), embed text fields
 * mention-stripped via `sanitizeEmbedText`, and `allowedMentions.parse = []` always — the only mention a tag
 * can ever produce is the invoker's own `{mention}` (explicitly whitelisted via `users: [invokerId]`); never
 * `@everyone`/`@here`/roles.
 */
export function renderTag(
  tag: RenderableTag,
  vars: TemplateVars & { args?: string },
  invokerId?: string,
  options?: { rng?: () => number },
): RenderedTag {
  const chosenContent =
    typeof tag.content === 'string' && tag.content.trim().length > 0
      ? pickTagResponse(tag.content, options?.rng)
      : undefined;
  // Only plain-text content can ping; embed text is mention-stripped by `sanitizeEmbedText` below anyway.
  // Check the chosen variant so a sibling variant with `{mention}` does not whitelist the invoker.
  const usesMention = typeof chosenContent === 'string' && chosenContent.includes('{mention}');
  const allowedMentions: MessageMentionOptions =
    invokerId && usesMention ? { parse: [], users: [invokerId] } : { parse: [] };

  const out: RenderedTag = { allowedMentions };

  if (typeof chosenContent === 'string') {
    const renderedContent = renderTemplate(chosenContent, vars);
    if (renderedContent.trim().length > 0) {
      out.content = truncate(renderedContent, 2000);
    }
  }

  const embedPayload = parseStoredTagEmbed(tag.embed);
  if (embedPayload) {
    const embed = new EmbedBuilder();
    if (embedPayload.title) {
      embed.setTitle(sanitizeEmbedText(renderTemplate(embedPayload.title, vars), EMBED_LIMITS.title));
    }
    if (embedPayload.description) {
      embed.setDescription(
        sanitizeEmbedText(renderTemplate(embedPayload.description, vars), EMBED_LIMITS.description),
      );
    }
    if (embedPayload.footer) {
      embed.setFooter({
        text: sanitizeEmbedText(renderTemplate(embedPayload.footer, vars), EMBED_LIMITS.footer),
      });
    }
    if (embedPayload.imageUrl) {
      embed.setImage(embedPayload.imageUrl);
    }
    try {
      const color = parseColorHex(embedPayload.colorHex);
      if (color !== undefined) embed.setColor(color);
    } catch {
      // Stored color is malformed (should not happen — validated on write); render without a color.
    }
    out.embeds = [embed];
  }

  return out;
}
