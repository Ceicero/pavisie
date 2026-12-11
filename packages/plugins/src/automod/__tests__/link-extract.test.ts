import { describe, expect, it } from 'vitest';
import {
  MAX_EMBED_FIELDS,
  MAX_EMBED_TEXT_CHARS,
  MAX_EMBEDS,
  capEmbedTexts,
  collectEmbedTexts,
  embedSignature,
  extractAllHostnames,
  extractAllInviteCodes,
  linkSources,
} from '../engine/link-extract';

describe('collectEmbedTexts', () => {
  it('returns nothing for no embeds', () => {
    expect(collectEmbedTexts(undefined)).toEqual([]);
    expect(collectEmbedTexts(null)).toEqual([]);
    expect(collectEmbedTexts([])).toEqual([]);
  });

  it('reads the title, description, url, author, fields and footer of each embed', () => {
    const [text] = collectEmbedTexts([
      {
        title: 'A title',
        description: 'A description',
        url: 'https://example.com/page',
        author: { name: 'An author', url: 'https://example.com/author' },
        fields: [{ name: 'Field name', value: 'Field value' }],
        footer: { text: 'A footer' },
      },
    ]);
    for (const part of [
      'A title',
      'A description',
      'https://example.com/page',
      'An author',
      'https://example.com/author',
      'Field name',
      'Field value',
      'A footer',
    ]) {
      expect(text).toContain(part);
    }
  });

  it('skips empty and missing parts and returns one entry per non-empty embed', () => {
    const texts = collectEmbedTexts([{ title: null, description: '' }, { title: 'kept' }, {}]);
    expect(texts).toEqual(['kept']);
  });

  it('reads at most the first MAX_EMBEDS embeds', () => {
    const embeds = Array.from({ length: MAX_EMBEDS + 5 }, (_, i) => ({ title: `embed-${i}` }));
    const texts = collectEmbedTexts(embeds);
    expect(texts).toHaveLength(MAX_EMBEDS);
    expect(texts.at(-1)).toBe(`embed-${MAX_EMBEDS - 1}`);
  });

  it('reads at most MAX_EMBED_FIELDS fields per embed', () => {
    const fields = Array.from({ length: MAX_EMBED_FIELDS + 5 }, (_, i) => ({
      name: `n${i}`,
      value: `v${i}`,
    }));
    const [text] = collectEmbedTexts([{ fields }]);
    expect(text).toContain(`v${MAX_EMBED_FIELDS - 1}`);
    expect(text).not.toContain(`n${MAX_EMBED_FIELDS}\n`);
    expect(text).not.toContain(`v${MAX_EMBED_FIELDS}`);
  });

  it('keeps at most MAX_EMBED_TEXT_CHARS characters across all embeds', () => {
    const big = 'x'.repeat(5000);
    const texts = collectEmbedTexts([{ description: big }, { description: big }, { description: big }]);
    expect(texts.join('').length).toBe(MAX_EMBED_TEXT_CHARS);
    expect(texts).toHaveLength(2);
  });
});

describe('capEmbedTexts', () => {
  it('re-applies the caps to texts that were built elsewhere', () => {
    const many = Array.from({ length: 30 }, (_, i) => `t${i}`);
    expect(capEmbedTexts(many)).toHaveLength(MAX_EMBEDS);
    expect(capEmbedTexts(['y'.repeat(20_000)])[0]).toHaveLength(MAX_EMBED_TEXT_CHARS);
    expect(capEmbedTexts(undefined)).toEqual([]);
  });
});

describe('embedSignature', () => {
  it('is equal for equal embeds and different when the text changes', () => {
    expect(embedSignature([{ title: 'a' }])).toBe(embedSignature([{ title: 'a' }]));
    expect(embedSignature([{ title: 'a' }])).not.toBe(embedSignature([{ title: 'b' }]));
    expect(embedSignature([])).toBe(embedSignature(undefined));
  });
});

describe('extractAllHostnames / extractAllInviteCodes', () => {
  it('finds links in the message text and in embeds', () => {
    const message = {
      content: 'look https://one.example/a',
      embedTexts: ['preview of https://two.example/b'],
    };
    expect(extractAllHostnames(message)).toEqual(['one.example', 'two.example']);
  });

  it('lists a link that appears in both the text and an embed once', () => {
    const message = {
      content: 'https://same.example/a and https://same.example/b',
      embedTexts: ['https://same.example/c'],
    };
    expect(extractAllHostnames(message)).toEqual(['same.example']);
  });

  it('finds invite codes in embeds and lists each code once', () => {
    const message = {
      content: 'discord.gg/abc123',
      embedTexts: ['discord.gg/abc123 and discord.com/invite/xyz789'],
    };
    expect(extractAllInviteCodes(message)).toEqual(['abc123', 'xyz789']);
  });

  it('works for a message without embed texts', () => {
    expect(extractAllHostnames({ content: 'no links' })).toEqual([]);
    expect(extractAllInviteCodes({ content: 'no invites' })).toEqual([]);
  });

  it('ignores embed text beyond the caps even if a caller passes more', () => {
    const embedTexts = Array.from({ length: 12 }, (_, i) => `https://host${i}.example/`);
    expect(extractAllHostnames({ content: '', embedTexts })).toHaveLength(MAX_EMBEDS);
    expect(linkSources({ content: 'c', embedTexts }).length).toBe(1 + MAX_EMBEDS);
  });
});
