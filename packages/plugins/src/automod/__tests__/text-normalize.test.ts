import { describe, expect, it } from 'vitest';
import { MAX_NORMALIZE_INPUT_CHARS, containsWholeWord, normalizeForMatch } from '../engine/text-normalize';

const spaced = (input: string, caseSensitive = false) => normalizeForMatch(input, { caseSensitive }).spaced;

describe('normalizeForMatch', () => {
  it('removes zero-width and other invisible characters', () => {
    expect(spaced('b\u200Ba\u200Cd\u200Dw\u2060o\uFEFFr\u00ADd')).toBe('badword');
    expect(spaced('ba\uFE0Fd\u034Fword')).toBe('badword');
    expect(spaced('\u200B\u200C\u200D')).toBe('');
  });

  it('folds fullwidth and styled letters with NFKC', () => {
    expect(spaced('\uFF53\uFF50\uFF41\uFF4D')).toBe('spam');
    expect(spaced('\u{1D42C}\u{1D429}\u{1D41A}\u{1D426}')).toBe('spam');
    expect(spaced('\u24E2\u24DF\u24D0\u24DC')).toBe('spam');
  });

  it('folds case, unless the rule is case sensitive', () => {
    expect(spaced('SpAm')).toBe('spam');
    expect(spaced('SpAm', true)).toBe('SpAm');
  });

  it('maps Cyrillic and Greek lookalikes to Latin letters', () => {
    expect(spaced('sp\u0430m')).toBe('spam');
    expect(spaced('sp\u03B1m')).toBe('spam');
    expect(spaced('\u0455p\u0430m')).toBe('spam');
    // Case is kept for a case-sensitive rule: a Cyrillic capital becomes the Latin capital, not a lowercase letter.
    expect(spaced('SP\u0410M', true)).toBe('SPAM');
    expect(spaced('SP\u0410M')).toBe('spam');
  });

  it('maps common leetspeak, but only inside tokens that contain a letter', () => {
    expect(spaced('sp4m')).toBe('spam');
    expect(spaced('h3ll0')).toBe('hello');
    expect(spaced('$p@m')).toBe('spam');
    expect(spaced('1337')).toBe('1337');
    expect(spaced('call 123 2026')).toBe('call 123 2026');
    expect(spaced('3.14 100%')).toBe('3.14 100%');
  });

  it('skips leetspeak for a case-sensitive rule', () => {
    expect(spaced('sp4m', true)).toBe('sp4m');
  });

  it('shortens stretched characters but leaves ordinary double letters', () => {
    const stretched = normalizeForMatch('spaaaaam');
    expect(stretched.spaced).toBe('spaam');
    expect(stretched.squeezed).toBe('spam');
    expect(normalizeForMatch('book keeper').spaced).toBe('book keeper');
    expect(normalizeForMatch('book keeper').squeezed).toBe('book keeper');
    expect(normalizeForMatch('cooool').spaced).toBe('cool');
  });

  it('drops separators inside words and joins spaced-out letters in the compact form only', () => {
    expect(normalizeForMatch('s.p.a.m').compact).toBe('spam');
    expect(normalizeForMatch('s-p_a*m').compact).toBe('spam');
    expect(normalizeForMatch('s p a m').compact).toBe('spam');
    expect(normalizeForMatch('s.p.a.m').spaced).toBe('s.p.a.m');
    expect(normalizeForMatch('s p a m').spaced).toBe('s p a m');
  });

  it('trims punctuation and symbols from the edges of tokens in the compact form only', () => {
    expect(normalizeForMatch('b.a.d.w.o.r.d.').compact).toBe('badword');
    expect(normalizeForMatch('(b.a.d.w.o.r.d)').compact).toBe('badword');
    expect(normalizeForMatch('b a d w o r d?').compact).toBe('badword');
    expect(normalizeForMatch('"b a d w o r d"').compact).toBe('badword');
    expect(normalizeForMatch('!b a d w o r d').compact).toBe('badword');
    expect(normalizeForMatch('hello, world!').compact).toBe('hello world');
    // The other two forms keep the text as written.
    expect(normalizeForMatch('hello, world!').spaced).toBe('hello, world!');
    expect(normalizeForMatch('hello, world!').squeezed).toBe('hello, world!');
  });

  it('drops tokens that are only punctuation and keeps punctuation inside a token', () => {
    expect(normalizeForMatch('a ... b').compact).toBe('a b');
    expect(normalizeForMatch('!!! ???').compact).toBe('');
    expect(normalizeForMatch('wait...what').compact).toBe('waitwhat');
    expect(normalizeForMatch('2026-12-11').compact).toBe('20261211');
    expect(normalizeForMatch('hello!').compact).toBe('hello');
  });

  it('trims edges on a long run of punctuation without slowing down', () => {
    const start = Date.now();
    const hostile = `${'!'.repeat(3000)}a${'?'.repeat(3000)} ${'.'.repeat(3000)}`;
    normalizeForMatch(hostile);
    normalizeForMatch(`${'a '.repeat(1500)}${'!'.repeat(1000)}`);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('never joins ordinary words or short runs of single letters', () => {
    expect(normalizeForMatch('has so').compact).toBe('has so');
    expect(normalizeForMatch('this is a test').compact).toBe('this is a test');
    expect(normalizeForMatch('plan a b').compact).toBe('plan a b');
    expect(normalizeForMatch('end. Start').compact).toBe('end start');
    expect(normalizeForMatch('wait...what').compact).toBe('waitwhat');
  });

  it('collapses whitespace and trims', () => {
    expect(spaced('  two \n\t words\u3000here  ')).toBe('two words here');
  });

  it('is stable when run on its own output', () => {
    for (const sample of [
      'sp4m h3ll0',
      'b\u200Ba\u200Cd',
      '\uFF53\uFF50\uFF41\uFF4D!!!',
      'a b c d e',
      'x...y',
    ]) {
      const once = normalizeForMatch(sample);
      expect(normalizeForMatch(once.spaced).spaced).toBe(once.spaced);
    }
  });

  it('never throws on unpaired surrogates or empty input', () => {
    expect(() => normalizeForMatch('\uD800abc\uDC00')).not.toThrow();
    expect(normalizeForMatch('').spaced).toBe('');
  });

  it('bounds its input and output', () => {
    const huge = 'a'.repeat(100_000);
    const out = normalizeForMatch(huge);
    expect(out.spaced.length).toBeLessThanOrEqual(MAX_NORMALIZE_INPUT_CHARS);
    // Characters that expand under NFKC cannot blow the working string up either.
    const expanding = normalizeForMatch('\uFDFA'.repeat(MAX_NORMALIZE_INPUT_CHARS));
    expect(expanding.spaced.length).toBeLessThanOrEqual(MAX_NORMALIZE_INPUT_CHARS * 2);
  });

  it('stays fast on inputs built to be slow for backtracking implementations', () => {
    const size = MAX_NORMALIZE_INPUT_CHARS;
    const inputs = [
      '.'.repeat(size),
      'a.'.repeat(size / 2),
      ' a'.repeat(size / 2),
      'a'.repeat(size),
      '4'.repeat(size) + 'a',
      '\u200B'.repeat(size),
      'a\u200B'.repeat(size / 2),
    ];
    const start = Date.now();
    for (const input of inputs) normalizeForMatch(input);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('containsWholeWord', () => {
  it('matches at the start, middle and end', () => {
    expect(containsWholeWord('spam', 'spam')).toBe(true);
    expect(containsWholeWord('spam here', 'spam')).toBe(true);
    expect(containsWholeWord('here spam here', 'spam')).toBe(true);
    expect(containsWholeWord('here spam', 'spam')).toBe(true);
    expect(containsWholeWord('spam, please', 'spam')).toBe(true);
  });

  it('does not match inside a longer word', () => {
    expect(containsWholeWord('spammer', 'spam')).toBe(false);
    expect(containsWholeWord('antispam', 'spam')).toBe(false);
    expect(containsWholeWord('spam_bot', 'spam')).toBe(false);
    expect(containsWholeWord('spam2', 'spam')).toBe(false);
  });

  it('treats non-ASCII letters as part of a word', () => {
    expect(containsWholeWord('\u00E9spam', 'spam')).toBe(false);
    expect(containsWholeWord('spam\u00E9', 'spam')).toBe(false);
    expect(containsWholeWord('spam\u0301', 'spam')).toBe(false);
    expect(containsWholeWord('\u{1D400}spam', 'spam')).toBe(false);
  });

  it('keeps looking after a failed first occurrence', () => {
    expect(containsWholeWord('spammer spam', 'spam')).toBe(true);
    expect(containsWholeWord('aaaaaaaa', 'aa')).toBe(false);
  });

  it('handles terms with punctuation and phrases', () => {
    expect(containsWholeWord('see a.b now', 'a.b')).toBe(true);
    expect(containsWholeWord('see axb now', 'a.b')).toBe(false);
    expect(containsWholeWord('say two words now', 'two words')).toBe(true);
  });

  it('never matches an empty term', () => {
    expect(containsWholeWord('anything', '')).toBe(false);
  });
});
