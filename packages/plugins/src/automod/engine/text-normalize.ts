// Text normalization for the word filter. Pure and dependency-free: every step is a single linear pass over a
// bounded string, and no step builds a regular expression from user input, so there is nothing to backtrack on.
//
// The same function is applied to the message text and to each configured filter term, and the two are only ever
// compared in that normalized form. The original text is never replaced: callers keep it for logs and evidence.

/** Longest message text that is normalized; anything beyond is ignored for normalized matching. */
export const MAX_NORMALIZE_INPUT_CHARS = 4000;
/** Hard ceiling on the working string after Unicode compatibility folding (which can expand some characters). */
const MAX_WORKING_CHARS = 8000;

/** What a match is compared against. Boundaries are kept in `spaced` and `squeezed`; `compact` drops separators. */
export interface NormalizedText {
  /** Normalized text with word boundaries kept; runs of 3+ identical characters are shortened to 2. */
  spaced: string;
  /** Same as `spaced`, but runs of 3+ identical characters are shortened to 1 (catches stretched words). */
  squeezed: string;
  /** `squeezed` with separators dropped inside words, punctuation trimmed from token edges and spaced-out single letters joined. Never joins ordinary words. */
  compact: string;
}

export interface NormalizeOptions {
  /** Keep letter case (and skip the case-dependent leetspeak step). */
  caseSensitive?: boolean;
}

// Format and invisible characters (zero-width spaces and joiners, bidi marks, soft hyphen, byte-order mark, word
// joiner), variation selectors, and the few filler characters that render as nothing.
const INVISIBLE_CLASS = /[\p{Cf}\p{Variation_Selector}]/gu;
const INVISIBLE_FILLERS = /\u034F|\u115F|\u1160|\u17B4|\u17B5|\u3164|\uFFA0/gu;
const WHITESPACE_RUN = /\s+/gu;
const HAS_LETTER = /\p{L}/u;
const IS_ALNUM = /^[\p{L}\p{N}]$/u;
const IS_EDGE_PUNCTUATION = /^[\p{P}\p{S}]$/u;
const IS_WORD_CHAR = /^[\p{L}\p{N}\p{M}_]$/u;

// Lookalike Cyrillic and Greek letters, mapped to the Latin letter they imitate. Deliberately small: the aim is
// the lookalikes people actually swap in, not a full confusables table. Terms go through the same map, so a term
// written with these letters still matches the same text.
const HOMOGLYPH_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['\u0430', 'a'],
  ['\u0432', 'b'],
  ['\u0435', 'e'],
  ['\u043A', 'k'],
  ['\u043C', 'm'],
  ['\u043D', 'h'],
  ['\u043E', 'o'],
  ['\u0440', 'p'],
  ['\u0441', 'c'],
  ['\u0442', 't'],
  ['\u0443', 'y'],
  ['\u0445', 'x'],
  ['\u0456', 'i'],
  ['\u0458', 'j'],
  ['\u0455', 's'],
  ['\u04BB', 'h'],
  ['\u0501', 'd'],
  ['\u04CF', 'l'],
  ['\u051B', 'q'],
  ['\u051D', 'w'],
  ['\u03B1', 'a'],
  ['\u03B2', 'b'],
  ['\u03B5', 'e'],
  ['\u03B9', 'i'],
  ['\u03BA', 'k'],
  ['\u03BD', 'v'],
  ['\u03BF', 'o'],
  ['\u03C1', 'p'],
  ['\u03C4', 't'],
  ['\u03C5', 'u'],
  ['\u03C7', 'x'],
  ['\u03B3', 'y'],
  ['\u03B7', 'n'],
  ['\u03C9', 'w'],
];

// Both cases are in the map so a case-sensitive rule keeps the case of the letter it was swapped for. (A
// case-insensitive rule lowercases first, so its uppercase entries are simply never hit.)
const HOMOGLYPHS: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [from, to] of HOMOGLYPH_PAIRS) {
    map.set(from, to);
    map.set(from.toUpperCase(), to.toUpperCase());
  }
  return map;
})();

// Common digit and symbol stand-ins for letters. Only applied inside a token that already contains a letter, so
// plain numbers ("2026", "1337") are never rewritten.
const LEET: Readonly<Record<string, string>> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  $: 's',
};

// Punctuation that is dropped when it sits between two letters or digits ("s.p.a.m" -> "spam") in the compact form.
const INNER_SEPARATORS: ReadonlySet<string> = new Set([
  '.',
  ',',
  '-',
  '_',
  '*',
  '+',
  '~',
  '|',
  "'",
  '`',
  '^',
  '/',
]);

function mapHomoglyphs(text: string): string {
  const out: string[] = [];
  for (const ch of text) out.push(HOMOGLYPHS.get(ch) ?? ch);
  return out.join('');
}

function mapLeet(text: string): string {
  return text
    .split(' ')
    .map((token) => {
      if (!HAS_LETTER.test(token)) return token;
      const out: string[] = [];
      for (const ch of token) out.push(LEET[ch] ?? ch);
      return out.join('');
    })
    .join(' ');
}

/** Shortens every run of 3 or more identical characters to `keep` characters; runs of 1 or 2 are left alone. */
function collapseRuns(text: string, keep: 1 | 2): string {
  const parts: string[] = [];
  let current = '';
  let count = 0;
  for (const ch of text) {
    if (ch === current) {
      count += 1;
      continue;
    }
    if (count > 0) parts.push(count >= 3 ? current.repeat(keep) : current.repeat(count));
    current = ch;
    count = 1;
  }
  if (count > 0) parts.push(count >= 3 ? current.repeat(keep) : current.repeat(count));
  return parts.join('');
}

function isAlnum(ch: string): boolean {
  return ch.length > 0 && IS_ALNUM.test(ch);
}

/** Drops runs of separator punctuation that sit directly between two letters or digits. */
function dropInnerSeparators(text: string): string {
  const chars = Array.from(text);
  const out: string[] = [];
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i] as string;
    if (!INNER_SEPARATORS.has(ch)) {
      out.push(ch);
      i += 1;
      continue;
    }
    let end = i;
    while (end < chars.length && INNER_SEPARATORS.has(chars[end] as string)) end += 1;
    const before = out.length > 0 ? (out[out.length - 1] as string) : '';
    const after = end < chars.length ? (chars[end] as string) : '';
    if (!(isAlnum(before) && isAlnum(after))) {
      for (let k = i; k < end; k += 1) out.push(chars[k] as string);
    }
    i = end;
  }
  return out.join('');
}

/**
 * Drops punctuation and symbols from the start and end of every space-separated token, and tokens that are
 * nothing but punctuation. Separators inside a token are handled by `dropInnerSeparators`. One manual pass per
 * token, no regular expression over the text, so it stays linear.
 */
function trimTokenEdges(text: string): string {
  const out: string[] = [];
  for (const token of text.split(' ')) {
    const chars = Array.from(token);
    let start = 0;
    let end = chars.length;
    while (start < end && IS_EDGE_PUNCTUATION.test(chars[start] as string)) start += 1;
    while (end > start && IS_EDGE_PUNCTUATION.test(chars[end - 1] as string)) end -= 1;
    if (end > start) out.push(chars.slice(start, end).join(''));
  }
  return out.join(' ');
}

function isSingleLetter(token: string): boolean {
  return Array.from(token).length === 1 && HAS_LETTER.test(token);
}

/** Joins runs of 3 or more single-letter tokens ("s p a m" -> "spam"). Ordinary multi-letter words are never joined. */
function joinSpacedLetters(text: string): string {
  const tokens = text.split(' ');
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    let end = i;
    while (end < tokens.length && isSingleLetter(tokens[end] as string)) end += 1;
    if (end - i >= 3) {
      out.push(tokens.slice(i, end).join(''));
      i = end;
    } else {
      out.push(tokens[i] as string);
      i += 1;
    }
  }
  return out.join(' ');
}

/**
 * Normalizes `input` for matching: removes invisible characters, applies Unicode compatibility folding (NFKC),
 * folds case, maps a small set of lookalike letters and common leetspeak, and shortens stretched characters.
 * Input beyond `MAX_NORMALIZE_INPUT_CHARS` is ignored. Never throws, including on unpaired surrogates.
 */
export function normalizeForMatch(input: string, options: NormalizeOptions = {}): NormalizedText {
  const caseSensitive = options.caseSensitive === true;

  let text = input.length > MAX_NORMALIZE_INPUT_CHARS ? input.slice(0, MAX_NORMALIZE_INPUT_CHARS) : input;
  text = text.replace(INVISIBLE_CLASS, '').replace(INVISIBLE_FILLERS, '');
  text = text.normalize('NFKC');
  if (text.length > MAX_WORKING_CHARS) text = text.slice(0, MAX_WORKING_CHARS);
  text = text.replace(WHITESPACE_RUN, ' ').trim();
  if (!caseSensitive) text = text.toLowerCase();
  text = mapHomoglyphs(text);
  if (!caseSensitive) text = mapLeet(text);

  const spaced = collapseRuns(text, 2);
  const squeezed = collapseRuns(text, 1);
  const compact = joinSpacedLetters(trimTokenEdges(dropInnerSeparators(squeezed)));
  return { spaced, squeezed, compact };
}

function lastCodePointBefore(text: string, index: number): string {
  if (index <= 0) return '';
  if (index >= 2) {
    const low = text.charCodeAt(index - 1);
    const high = text.charCodeAt(index - 2);
    if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff)
      return text.slice(index - 2, index);
  }
  return text.slice(index - 1, index);
}

function codePointAt(text: string, index: number): string {
  if (index >= text.length) return '';
  return String.fromCodePoint(text.codePointAt(index) as number);
}

function isWordChar(ch: string): boolean {
  return ch.length > 0 && IS_WORD_CHAR.test(ch);
}

/**
 * True if `needle` occurs in `haystack` with no letter, digit, mark or underscore directly on either side. Unicode
 * aware (unlike a regex `\b`), and a plain `indexOf` loop rather than a regex, so it cannot backtrack.
 */
export function containsWholeWord(haystack: string, needle: string): boolean {
  if (needle.length === 0) return false;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return false;
    if (
      !isWordChar(lastCodePointBefore(haystack, at)) &&
      !isWordChar(codePointAt(haystack, at + needle.length))
    ) {
      return true;
    }
    from = at + 1;
  }
}
