import type { z } from 'zod';
import type { wordFilterConfigSchema } from '../../schemas';
import { containsWholeWord, normalizeForMatch, type NormalizedText } from '../text-normalize';
import { escapeRegExp } from '../text-utils';
import { NO_MATCH, type MessageEvaluator } from '../types';

type Config = z.infer<typeof wordFilterConfigSchema>;

/** A compact form shorter than this is not matched on its own: two letters joined together match far too much. */
const MIN_COMPACT_NEEDLE_CHARS = 3;

/**
 * A whole-word rule only matches the compact form for terms at least this long, so short terms keep their
 * existing behavior.
 */
const MIN_COMPACT_WHOLE_WORD_CHARS = 4;

interface CompiledWord {
  /** The word exactly as configured — what a match reports as evidence. */
  word: string;
  /** The word as it is compared: lowercased unless the rule is case-sensitive. */
  needle: string;
  /** Whole-word matcher, or `null` for a plain substring rule. Never global/sticky, so `test` keeps no state. */
  pattern: RegExp | null;
  /** The word run through the same normalization as message text, or `null` if nothing is left of it. */
  normalizedNeedle: string | null;
  /** The normalized word with separators dropped, for substring rules only. */
  compactNeedle: string | null;
  /** The normalized word in compact form, for whole-word rules only; `null` when the term is too short. */
  compactWholeWordNeedle: string | null;
}

// Compiled once per config object instead of once per message. A whole-word rule used to build one RegExp per
// listed word for every message it saw — 200 compiles per message for a 200-word list — which was the largest
// single CPU cost of evaluating a message. The service keeps each rule's parsed config alive between messages,
// so the same object comes back here; a config that is edited arrives as a new object and is compiled afresh.
// The normalized form of every term is cached with it, so normalization of the word list also happens once.
const compiledByConfig = new WeakMap<Config, CompiledWord[]>();

function compile(config: Config): CompiledWord[] {
  const cached = compiledByConfig.get(config);
  if (cached) return cached;

  const compiled = config.words.map((word) => {
    const needle = config.caseSensitive ? word : word.toLowerCase();
    const normalized = normalizeForMatch(word, { caseSensitive: config.caseSensitive });
    return {
      word,
      needle,
      pattern: config.wholeWord
        ? new RegExp(`\\b${escapeRegExp(needle)}\\b`, config.caseSensitive ? '' : 'i')
        : null,
      normalizedNeedle: normalized.spaced.length > 0 ? normalized.spaced : null,
      compactNeedle:
        !config.wholeWord && normalized.compact.length >= MIN_COMPACT_NEEDLE_CHARS
          ? normalized.compact
          : null,
      compactWholeWordNeedle:
        config.wholeWord && normalized.compact.length >= MIN_COMPACT_WHOLE_WORD_CHARS
          ? normalized.compact
          : null,
    };
  });
  compiledByConfig.set(config, compiled);
  return compiled;
}

/** Matches a term against normalized message text. Only ever compares text and term that went through the same steps. */
function matchesNormalized(word: CompiledWord, text: NormalizedText, wholeWord: boolean): boolean {
  if (word.normalizedNeedle !== null) {
    if (wholeWord) {
      if (containsWholeWord(text.spaced, word.normalizedNeedle)) return true;
      if (containsWholeWord(text.squeezed, word.normalizedNeedle)) return true;
    } else {
      if (text.spaced.includes(word.normalizedNeedle)) return true;
      if (text.squeezed.includes(word.normalizedNeedle)) return true;
    }
  }
  if (wholeWord) {
    // Only a whole space-separated token that equals the term counts, so a longer joined token never matches.
    return (
      word.compactWholeWordNeedle !== null && text.compact.split(' ').includes(word.compactWholeWordNeedle)
    );
  }
  return word.compactNeedle !== null && text.compact.includes(word.compactNeedle);
}

/**
 * Flags messages containing any of a configured word/phrase list. Requires the Message Content intent.
 *
 * Each term is first checked against the message text as written, exactly as before. If that finds nothing, the
 * message and the term are both normalized the same way (invisible characters, Unicode folding, case, common
 * lookalikes and leetspeak, stretched characters) and compared again. The original text is never replaced: the
 * stored message, logs and the reported evidence all keep the text and the term as written.
 */
export const evaluateWordFilter: MessageEvaluator<Config> = async ({ message }, config) => {
  const content = config.caseSensitive ? message.content : message.content.toLowerCase();
  let normalizedText: NormalizedText | undefined;

  for (const word of compile(config)) {
    let found = word.pattern ? word.pattern.test(content) : content.includes(word.needle);

    if (!found) {
      normalizedText ??= normalizeForMatch(message.content, { caseSensitive: config.caseSensitive });
      found = matchesNormalized(word, normalizedText, config.wholeWord);
    }

    if (found) {
      return {
        matched: true,
        reason: `Message contains a filtered word/phrase.`,
        evidence: { matchedWord: word.word },
      };
    }
  }

  return NO_MATCH;
};
