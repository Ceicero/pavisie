import { describe, expect, it } from 'vitest';
import {
  evaluateMessageRule,
  evaluateJoinRule,
  testRuleWithText,
  MemoryWindowStore,
  type NormalizedJoin,
  type NormalizedMessage,
} from '../engine';
import type { AutomodRuleConfig } from '../schemas';

const BASE_MESSAGE: NormalizedMessage = {
  guildId: 'g1',
  channelId: 'c1',
  messageId: 'm1',
  authorId: 'u1',
  authorBot: false,
  content: 'hello world',
  userMentionCount: 0,
  roleMentionCount: 0,
  everyoneMentioned: false,
  attachments: [],
  channelNsfw: false,
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

function msg(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return { ...BASE_MESSAGE, ...overrides };
}

const BASE_JOIN: NormalizedJoin = {
  guildId: 'g1',
  userId: 'u1',
  userBot: false,
  accountCreatedAt: new Date('2020-01-01T00:00:00Z'),
  joinedAt: new Date('2026-01-01T00:00:00Z'),
};

function join(overrides: Partial<NormalizedJoin> = {}): NormalizedJoin {
  return { ...BASE_JOIN, ...overrides };
}

describe('MESSAGE_FREQUENCY', () => {
  const config: AutomodRuleConfig = { type: 'MESSAGE_FREQUENCY', maxMessages: 3, windowSeconds: 10 };

  it('does not match under the limit', async () => {
    const windowStore = new MemoryWindowStore();
    for (let i = 0; i < 3; i += 1) {
      const result = await evaluateMessageRule(config, { message: msg({ messageId: `m${i}` }), windowStore });
      expect(result.matched).toBe(false);
    }
  });

  it('matches once the limit is exceeded within the window', async () => {
    const windowStore = new MemoryWindowStore();
    let last;
    for (let i = 0; i < 4; i += 1) {
      last = await evaluateMessageRule(config, { message: msg({ messageId: `m${i}` }), windowStore });
    }
    expect(last?.matched).toBe(true);
  });

  it('says the allowance is exclusive, so "3" cannot be read as a trigger point', async () => {
    const windowStore = new MemoryWindowStore();
    let last;
    for (let i = 0; i < 4; i += 1) {
      last = await evaluateMessageRule(config, { message: msg({ messageId: `m${i}` }), windowStore });
    }
    expect(last?.reason).toContain('flags above 3');
  });

  it('is per-author (a different user is not affected)', async () => {
    const windowStore = new MemoryWindowStore();
    for (let i = 0; i < 4; i += 1) {
      await evaluateMessageRule(config, {
        message: msg({ authorId: 'u1', messageId: `a${i}` }),
        windowStore,
      });
    }
    const result = await evaluateMessageRule(config, {
      message: msg({ authorId: 'u2', messageId: 'b0' }),
      windowStore,
    });
    expect(result.matched).toBe(false);
  });
});

describe('DUPLICATE_MESSAGES', () => {
  const config: AutomodRuleConfig = { type: 'DUPLICATE_MESSAGES', maxDuplicates: 3, windowSeconds: 60 };

  it('ignores empty content', async () => {
    const windowStore = new MemoryWindowStore();
    const result = await evaluateMessageRule(config, { message: msg({ content: '   ' }), windowStore });
    expect(result.matched).toBe(false);
  });

  it('matches after the same content repeats maxDuplicates times', async () => {
    const windowStore = new MemoryWindowStore();
    let last;
    for (let i = 0; i < 3; i += 1) {
      last = await evaluateMessageRule(config, {
        message: msg({ content: 'spam spam spam', messageId: `m${i}` }),
        windowStore,
      });
    }
    expect(last?.matched).toBe(true);
  });

  it('is case/whitespace-normalized', async () => {
    const windowStore = new MemoryWindowStore();
    const variants = ['SPAM', 'spam', '  spam  '];
    let last;
    for (const [i, content] of variants.entries()) {
      last = await evaluateMessageRule(config, {
        message: msg({ content, messageId: `m${i}` }),
        windowStore,
      });
    }
    expect(last?.matched).toBe(true);
  });

  it('does not confuse two different messages', async () => {
    const windowStore = new MemoryWindowStore();
    await evaluateMessageRule(config, { message: msg({ content: 'aaa', messageId: 'm0' }), windowStore });
    await evaluateMessageRule(config, { message: msg({ content: 'bbb', messageId: 'm1' }), windowStore });
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'ccc', messageId: 'm2' }),
      windowStore,
    });
    expect(result.matched).toBe(false);
  });
});

describe('MENTION_SPAM', () => {
  const config: AutomodRuleConfig = { type: 'MENTION_SPAM', maxMentions: 5, includeRoleMentions: true };

  it('does not match below the threshold', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ userMentionCount: 2 }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('matches at/above the threshold combining users + roles', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ userMentionCount: 3, roleMentionCount: 2 }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('ignores role mentions when includeRoleMentions is false', async () => {
    const cfg: AutomodRuleConfig = { ...config, includeRoleMentions: false };
    const result = await evaluateMessageRule(cfg, {
      message: msg({ userMentionCount: 2, roleMentionCount: 10 }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('says the threshold is inclusive, so "5" cannot be read as an allowance', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ userMentionCount: 5 }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
    expect(result.reason).toContain('flags at 5 or more');
  });

  it('counts @everyone as one mention', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ userMentionCount: 4, everyoneMentioned: true }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });
});

describe('INVITE_LINKS', () => {
  const config: AutomodRuleConfig = {
    type: 'INVITE_LINKS',
    allowOwnServerInvites: true,
    allowedInviteCodes: ['allowed123'],
  };

  it('does not match content with no invites', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'just talking' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('matches an invite not on the allow list', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'join us discord.gg/evilcode' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match an allowed invite code', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'discord.gg/allowed123' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('matches an invite that appears only in an embed', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'look at this', embedTexts: ['Join discord.gg/embedcode now'] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
    expect(result.evidence?.blockedCodes).toBe('embedcode');
  });

  it('does not match an allowed invite code found in an embed', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'x', embedTexts: ['discord.com/invite/allowed123'] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('counts an invite that appears in both the text and an embed once', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'discord.gg/evilcode', embedTexts: ['discord.gg/evilcode'] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
    expect(result.evidence).toEqual({ blockedCodes: 'evilcode', totalInvitesFound: 1 });
  });

  it('ignores embed text beyond the cap on the number of embeds', async () => {
    const embedTexts = [...Array.from({ length: 10 }, () => 'nothing here'), 'discord.gg/lateinvite'];
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'x', embedTexts }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('does not match when there are no embeds and no invites', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'plain', embedTexts: [] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });
});

describe('SCAM_LINKS', () => {
  const config: AutomodRuleConfig = { type: 'SCAM_LINKS', useBuiltInList: true, blockedDomains: [] };

  it('matches a built-in scam domain', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'check this out https://dlscord.com/free' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
    expect(result.evidence?.matchedDomain).toBe('dlscord.com');
  });

  it('matches a built-in bait phrase even without a link', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'hey! free nitro for everyone!' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match an unrelated link', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'see https://example.com/page' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('matches an admin-added custom domain even when the built-in list is off', async () => {
    const cfg: AutomodRuleConfig = {
      type: 'SCAM_LINKS',
      useBuiltInList: false,
      blockedDomains: ['scam-example.com'],
    };
    const result = await evaluateMessageRule(cfg, {
      message: msg({ content: 'https://scam-example.com/x' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('matches a scam domain that appears only in an embed', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'cool', embedTexts: ['Title\nhttps://dlscord.com/free'] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
    expect(result.evidence?.matchedDomain).toBe('dlscord.com');
  });

  it('matches a bait phrase that appears only in an embed', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'check this', embedTexts: ['Get your free nitro today'] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match an unrelated embed link', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'see', embedTexts: ['https://example.com/page'] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('keeps bait-phrase matching off in embeds when the built-in list is off', async () => {
    const cfg: AutomodRuleConfig = { type: 'SCAM_LINKS', useBuiltInList: false, blockedDomains: [] };
    const result = await evaluateMessageRule(cfg, {
      message: msg({ content: 'x', embedTexts: ['free nitro at https://dlscord.com'] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('lists every matched host, one per line, and keeps the first as the matched domain', async () => {
    const cfg: AutomodRuleConfig = {
      type: 'SCAM_LINKS',
      useBuiltInList: false,
      blockedDomains: ['one-listed.example', 'two-listed.example'],
    };
    const result = await evaluateMessageRule(cfg, {
      message: msg({
        content: 'https://ok.example https://one-listed.example/a https://two-listed.example/b',
        embedTexts: ['https://one-listed.example/c'],
      }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
    expect(result.evidence?.matchedDomain).toBe('one-listed.example');
    expect(result.evidence?.matchedDomains).toBe('one-listed.example\ntwo-listed.example');
  });

  it('reports a link found in both the text and an embed once', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'https://dlscord.com/a', embedTexts: ['https://dlscord.com/a'] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
    expect(result.evidence?.matchedDomain).toBe('dlscord.com');
  });
});

describe('embed text and the other message rules', () => {
  it('is not read by the word filter, regex filter or caps rule', async () => {
    const embedTexts = ['BADWORD BADWORD ALL CAPS ALL CAPS ALL CAPS'];
    const store = new MemoryWindowStore();
    const word: AutomodRuleConfig = {
      type: 'WORD_FILTER',
      words: ['badword'],
      wholeWord: true,
      caseSensitive: false,
    };
    const regex: AutomodRuleConfig = { type: 'REGEX_FILTER', pattern: 'badword', flags: 'i' };
    expect(
      (await evaluateMessageRule(word, { message: msg({ content: 'hi', embedTexts }), windowStore: store }))
        .matched,
    ).toBe(false);
    expect(
      (await evaluateMessageRule(regex, { message: msg({ content: 'hi', embedTexts }), windowStore: store }))
        .matched,
    ).toBe(false);
  });

  it('can be supplied to testRuleWithText for the link rules', async () => {
    const cfg: AutomodRuleConfig = { type: 'SCAM_LINKS', useBuiltInList: true, blockedDomains: [] };
    const result = await testRuleWithText(cfg, 'nothing in the text', {
      embedTexts: ['https://dlscord.com/x'],
    });
    expect(result.matched).toBe(true);
    expect((await testRuleWithText(cfg, 'nothing in the text')).matched).toBe(false);
  });
});

describe('REGEX_FILTER', () => {
  const config: AutomodRuleConfig = { type: 'REGEX_FILTER', pattern: '\\bbadword\\b', flags: 'i' };

  it('matches the pattern', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'this has a BADWORD in it' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match unrelated text', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'perfectly fine message' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('degrades to no-match instead of throwing on an invalid stored pattern', async () => {
    const cfg = { ...config, pattern: '(' } as AutomodRuleConfig;
    const result = await evaluateMessageRule(cfg, {
      message: msg({ content: 'anything' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });
});

describe('WORD_FILTER', () => {
  it('gives the same answers when one rule config is reused across many messages', async () => {
    // The compiled matchers are kept per config object, so reuse must not leak state between messages.
    const config: AutomodRuleConfig = {
      type: 'WORD_FILTER',
      words: ['spam', 'two words', 'a.b'],
      wholeWord: true,
      caseSensitive: false,
    };
    const run = async (content: string) =>
      evaluateMessageRule(config, { message: msg({ content }), windowStore: new MemoryWindowStore() });

    for (let pass = 0; pass < 3; pass += 1) {
      expect((await run('this is SPAM here')).evidence).toEqual({ matchedWord: 'spam' });
      expect((await run('spammer central')).matched).toBe(false);
      expect((await run('Two Words in a row')).evidence).toEqual({ matchedWord: 'two words' });
      // The dot is literal: "a.b" is listed, "axb" is not.
      expect((await run('see a.b now')).matched).toBe(true);
      expect((await run('see axb now')).matched).toBe(false);
    }
  });

  it('reports the first listed word that matches', async () => {
    const config: AutomodRuleConfig = {
      type: 'WORD_FILTER',
      words: ['second', 'first'],
      wholeWord: false,
      caseSensitive: false,
    };
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'first and second' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.evidence).toEqual({ matchedWord: 'second' });
  });

  it('treats an edited rule as a new config, never serving the old word list', async () => {
    const before: AutomodRuleConfig = {
      type: 'WORD_FILTER',
      words: ['old'],
      wholeWord: true,
      caseSensitive: false,
    };
    const after: AutomodRuleConfig = { ...before, words: ['new'] };
    const run = async (config: AutomodRuleConfig, content: string) =>
      (await evaluateMessageRule(config, { message: msg({ content }), windowStore: new MemoryWindowStore() }))
        .matched;

    expect(await run(before, 'an old word')).toBe(true);
    expect(await run(after, 'an old word')).toBe(false);
    expect(await run(after, 'a new word')).toBe(true);
  });

  it('matches a whole-word, case-insensitive hit', async () => {
    const config: AutomodRuleConfig = {
      type: 'WORD_FILTER',
      words: ['spam'],
      wholeWord: true,
      caseSensitive: false,
    };
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'this is SPAM here' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('whole-word mode does not match a substring', async () => {
    const config: AutomodRuleConfig = {
      type: 'WORD_FILTER',
      words: ['spam'],
      wholeWord: true,
      caseSensitive: false,
    };
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'spammer central' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('non-whole-word mode matches a substring', async () => {
    const config: AutomodRuleConfig = {
      type: 'WORD_FILTER',
      words: ['spam'],
      wholeWord: false,
      caseSensitive: false,
    };
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'spammer central' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('case-sensitive mode respects case', async () => {
    const config: AutomodRuleConfig = {
      type: 'WORD_FILTER',
      words: ['SPAM'],
      wholeWord: false,
      caseSensitive: true,
    };
    const lower = await evaluateMessageRule(config, {
      message: msg({ content: 'spam' }),
      windowStore: new MemoryWindowStore(),
    });
    const upper = await evaluateMessageRule(config, {
      message: msg({ content: 'SPAM' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(lower.matched).toBe(false);
    expect(upper.matched).toBe(true);
  });
});

describe('WORD_FILTER — text normalization', () => {
  const rule = (words: string[], overrides: Partial<{ wholeWord: boolean; caseSensitive: boolean }> = {}) =>
    ({
      type: 'WORD_FILTER',
      words,
      wholeWord: true,
      caseSensitive: false,
      ...overrides,
    }) as AutomodRuleConfig;
  const run = (config: AutomodRuleConfig, content: string) =>
    evaluateMessageRule(config, { message: msg({ content }), windowStore: new MemoryWindowStore() });

  it('matches text hidden with zero-width and other invisible characters', async () => {
    const config = rule(['badword']);
    expect((await run(config, 'a b\u200Ba\u200Cd\u200Dw\u2060o\uFEFFr\u00ADd here')).matched).toBe(true);
    expect((await run(config, 'ba\uFE0Fdword')).matched).toBe(true);
  });

  it('matches fullwidth and styled Unicode letters', async () => {
    const config = rule(['badword']);
    expect((await run(config, '\uFF42\uFF41\uFF44\uFF57\uFF4F\uFF52\uFF44')).matched).toBe(true);
    expect((await run(config, '\u{1D41B}\u{1D41A}\u{1D41D}word')).matched).toBe(true);
  });

  it('matches Cyrillic and Greek lookalike letters', async () => {
    const config = rule(['badword']);
    expect((await run(config, 'b\u0430dw\u043Erd')).matched).toBe(true);
    expect((await run(config, 'b\u03B1dw\u03BFrd')).matched).toBe(true);
  });

  it('matches common leetspeak', async () => {
    const config = rule(['badword']);
    expect((await run(config, 'b4dw0rd')).matched).toBe(true);
    expect((await run(config, 'B@DW0RD')).matched).toBe(true);
  });

  it('matches stretched words, including words with a real double letter', async () => {
    expect((await run(rule(['badword']), 'baaaaadword')).matched).toBe(true);
    expect((await run(rule(['cool']), 'so cooooool')).matched).toBe(true);
    expect((await run(rule(['ass']), 'assssss')).matched).toBe(true);
  });

  it('matches a term written with lookalikes or leetspeak, because the term is normalized the same way', async () => {
    expect((await run(rule(['b4dw0rd']), 'a badword here')).matched).toBe(true);
    expect((await run(rule(['b\u0430dword']), 'a badword here')).matched).toBe(true);
    expect((await run(rule(['b4dw0rd']), 'a b\u0430dw\u043Erd here')).matched).toBe(true);
  });

  it('matches separated letters in a substring rule', async () => {
    const config = rule(['badword'], { wholeWord: false });
    expect((await run(config, 'b.a.d.w.o.r.d')).matched).toBe(true);
    expect((await run(config, 'b-a_d*w+o~r|d')).matched).toBe(true);
    expect((await run(config, 'b a d w o r d')).matched).toBe(true);
    expect((await run(config, 'xx badw\u200Bord xx')).matched).toBe(true);
  });

  it('keeps the original text and the configured term in the evidence', async () => {
    const config = rule(['BadWord']);
    const content = 'b\u200Ba\u200Cdw0rd';
    const message = msg({ content });
    const result = await evaluateMessageRule(config, { message, windowStore: new MemoryWindowStore() });
    expect(result.matched).toBe(true);
    expect(result.evidence).toEqual({ matchedWord: 'BadWord' });
    // The message handed to the filter is never rewritten.
    expect(message.content).toBe(content);
    expect(JSON.stringify(result)).not.toContain('badw0rd');
  });

  it('does not match a whole-word term inside a longer word', async () => {
    const config = rule(['ass']);
    expect((await run(config, 'a class act')).matched).toBe(false);
    expect((await run(config, 'assassin')).matched).toBe(false);
    expect((await run(config, 'passing')).matched).toBe(false);
    expect((await run(config, 'badwords')).matched).toBe(false);
  });

  it('does not let stretching or leetspeak turn a short term into a common word', async () => {
    expect((await run(rule(['ass']), 'as')).matched).toBe(false);
    expect((await run(rule(['ass']), 'a s s')).matched).toBe(false);
    expect((await run(rule(['cool']), 'col')).matched).toBe(false);
    expect((await run(rule(['leet']), '1337')).matched).toBe(false);
    expect((await run(rule(['spam']), 'sp4')).matched).toBe(false);
  });

  it('does not join ordinary words or merge across sentences in a substring rule', async () => {
    const config = rule(['ass'], { wholeWord: false });
    expect((await run(config, 'has so much')).matched).toBe(false);
    expect((await run(config, 'this is a test')).matched).toBe(false);
    expect((await run(config, 'a b')).matched).toBe(false);
    // A joined compact form shorter than three characters is not matched on its own.
    expect((await run(rule(['a.b'], { wholeWord: false }), 'ab')).matched).toBe(false);
  });

  it('does not strip accents, so accented words in other languages stay distinct', async () => {
    expect((await run(rule(['cafe']), 'un caf\u00E9')).matched).toBe(false);
  });

  it('leaves plain numbers alone', async () => {
    expect((await run(rule(['2026']), 'in 2026 we')).matched).toBe(true);
    expect((await run(rule(['3.14']), 'pi is 3.14')).matched).toBe(true);
    expect((await run(rule(['1337']), 'room 7331')).matched).toBe(false);
  });

  it('keeps case-sensitive rules case-sensitive', async () => {
    const config = rule(['BADWORD'], { caseSensitive: true });
    expect((await run(config, 'badword')).matched).toBe(false);
    expect((await run(config, 'B4DWORD')).matched).toBe(false);
    expect((await run(config, 'BADWORD')).matched).toBe(true);
    // A lookalike capital still counts as that capital, and invisible characters are still removed.
    expect((await run(config, 'B\u0410DWORD')).matched).toBe(true);
    expect((await run(config, 'BAD\u200BWORD')).matched).toBe(true);
  });

  it('still matches a term made of digits as a substring of a longer token', async () => {
    // Leetspeak would rewrite the digits in "x420y"; the text as written is checked first.
    expect((await run(rule(['420'], { wholeWord: false }), 'x420y')).matched).toBe(true);
  });

  it('does not change the regex filter, which keeps matching the text as written', async () => {
    const config = { type: 'REGEX_FILTER', pattern: 'badword', flags: 'i' } as AutomodRuleConfig;
    expect((await run(config, 'badword')).matched).toBe(true);
    expect((await run(config, 'bad\u200Bword')).matched).toBe(false);
  });

  it('does not change duplicate detection, which keeps its own text handling', async () => {
    const config = { type: 'DUPLICATE_MESSAGES', maxDuplicates: 2, windowSeconds: 60 } as AutomodRuleConfig;
    const store = new MemoryWindowStore();
    const send = (content: string) =>
      evaluateMessageRule(config, { message: msg({ content }), windowStore: store });
    await send('same words');
    expect((await send('same w\u200Bords')).matched).toBe(false);
    expect((await send('SAME  words')).matched).toBe(true);
  });

  it('stays fast with a full word list and a long, hostile message', async () => {
    const words = Array.from({ length: 500 }, (_, i) => `term${i}x${'y'.repeat(50)}`);
    for (const wholeWord of [true, false]) {
      const config = rule(words, { wholeWord });
      const messages = ['a.'.repeat(1000), ' a'.repeat(1000), 'y'.repeat(2000), 'term1x'.repeat(300)];
      const start = Date.now();
      for (const content of messages) {
        expect((await run(config, content)).matched).toBe(false);
      }
      expect(Date.now() - start).toBeLessThan(2000);
    }
  });
});

describe('WORD_FILTER — whole-word compact matching', () => {
  const rule = (words: string[], overrides: Partial<{ wholeWord: boolean; caseSensitive: boolean }> = {}) =>
    ({
      type: 'WORD_FILTER',
      words,
      wholeWord: true,
      caseSensitive: false,
      ...overrides,
    }) as AutomodRuleConfig;
  const run = (config: AutomodRuleConfig, content: string) =>
    evaluateMessageRule(config, { message: msg({ content }), windowStore: new MemoryWindowStore() });

  it('matches spaced-out single letters that spell the whole term', async () => {
    const config = rule(['badword']);
    expect((await run(config, 'b a d w o r d')).matched).toBe(true);
    expect((await run(config, 'hey b a d w o r d there')).matched).toBe(true);
  });

  it('matches single letters separated by punctuation that spell the whole term', async () => {
    const config = rule(['badword']);
    expect((await run(config, 'b.a.d.w.o.r.d')).matched).toBe(true);
    expect((await run(config, 'b-a-d-w-o-r-d')).matched).toBe(true);
  });

  it('matches a spaced-out four-letter term, the minimum length', async () => {
    expect((await run(rule(['spam']), 's p a m')).matched).toBe(true);
  });

  it('reports the configured term as evidence and leaves the message text alone', async () => {
    const message = msg({ content: 'b a d w o r d' });
    const result = await evaluateMessageRule(rule(['BadWord']), {
      message,
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
    expect(result.evidence).toEqual({ matchedWord: 'BadWord' });
    expect(message.content).toBe('b a d w o r d');
  });

  it('does not match a three-letter term written as spaced-out letters', async () => {
    expect((await run(rule(['ass']), 'a s s')).matched).toBe(false);
    expect((await run(rule(['ass']), 'a.s.s')).matched).toBe(false);
  });

  it('does not match when an extra letter is joined at the start or end', async () => {
    const config = rule(['badword']);
    expect((await run(config, 'x b a d w o r d')).matched).toBe(false);
    expect((await run(config, 'b a d w o r d x')).matched).toBe(false);
    expect((await run(config, 'x.b.a.d.w.o.r.d')).matched).toBe(false);
  });

  it('does not match a plural or other longer form of the term', async () => {
    const config = rule(['badword']);
    expect((await run(config, 'b a d w o r d s')).matched).toBe(false);
    expect((await run(config, 'b.a.d.w.o.r.d.s')).matched).toBe(false);
    expect((await run(config, 'b a d w o r ds')).matched).toBe(false);
  });

  it('keeps case-sensitive whole-word rules case-sensitive for spaced-out letters', async () => {
    const config = rule(['BADWORD'], { caseSensitive: true });
    expect((await run(config, 'B A D W O R D')).matched).toBe(true);
    expect((await run(config, 'b a d w o r d')).matched).toBe(false);
    expect((await run(config, 'B a d w o r d')).matched).toBe(false);
  });

  it('does not join ordinary words in a whole-word rule', async () => {
    expect((await run(rule(['hasso']), 'has so much')).matched).toBe(false);
    expect((await run(rule(['badword']), 'bad word')).matched).toBe(false);
  });

  it('matches the whole term when punctuation is attached to the edges of its tokens', async () => {
    const config = rule(['badword']);
    expect((await run(config, 'b-a-d-w-o-r-d!')).matched).toBe(true);
    expect((await run(config, 'b.a.d.w.o.r.d.')).matched).toBe(true);
    expect((await run(config, '(b.a.d.w.o.r.d)')).matched).toBe(true);
    expect((await run(config, 'b a d w o r d?')).matched).toBe(true);
    expect((await run(config, '"b a d w o r d"')).matched).toBe(true);
    expect((await run(config, 'well, b a d w o r d.')).matched).toBe(true);
  });

  it('matches in a substring rule when punctuation follows the letters', async () => {
    expect((await run(rule(['badword'], { wholeWord: false }), 'b a d w o r d!')).matched).toBe(true);
  });

  it('still matches the plain term followed by punctuation', async () => {
    expect((await run(rule(['badword']), 'badword!')).matched).toBe(true);
  });

  it('does not match a three-letter term or a longer form once edge punctuation is ignored', async () => {
    expect((await run(rule(['ass']), 'a s s!')).matched).toBe(false);
    expect((await run(rule(['badword']), 'b a d w o r d s!')).matched).toBe(false);
    expect((await run(rule(['badword']), 'x b a d w o r d!')).matched).toBe(false);
    expect((await run(rule(['badword']), 'b a d w o r d x.')).matched).toBe(false);
  });

  it('does not match on punctuation alone, or when words are only separated by punctuation', async () => {
    expect((await run(rule(['badword']), '!!! ??? ...')).matched).toBe(false);
    expect((await run(rule(['hasso']), 'has. so!')).matched).toBe(false);
    expect((await run(rule(['badword']), 'bad, word!')).matched).toBe(false);
  });

  it('keeps case-sensitive rules case-sensitive when punctuation is ignored', async () => {
    const config = rule(['BADWORD'], { caseSensitive: true });
    expect((await run(config, 'B A D W O R D!')).matched).toBe(true);
    expect((await run(config, 'b a d w o r d!')).matched).toBe(false);
  });

  it('pins the legacy whole-word boundary behavior next to non-ASCII letters', async () => {
    const config = rule(['spam']);
    expect((await run(config, '\u00E9spam')).matched).toBe(true);
    expect((await run(config, 'spam\u00E9')).matched).toBe(true);
  });

  it('pins substring matching of a digit-only term inside a longer token', async () => {
    expect((await run(rule(['420'], { wholeWord: false }), 'x420y')).matched).toBe(true);
  });
});

describe('CAPS', () => {
  const config: AutomodRuleConfig = { type: 'CAPS', minLength: 5, maxCapsPercent: 70 };

  it('ignores short messages', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'HI' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('matches mostly-uppercase long messages', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'THIS IS SHOUTING AT YOU' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match normal-case long messages', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'this is a perfectly normal sentence' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });
});

describe('REPEATED_CHARS', () => {
  const config: AutomodRuleConfig = { type: 'REPEATED_CHARS', maxRepeats: 5 };

  it('matches a long run of the same character', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'nooooooo way' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match short runs', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'wow really cool' }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });
});

describe('ATTACHMENTS', () => {
  it('matches a blocked extension', async () => {
    const config: AutomodRuleConfig = {
      type: 'ATTACHMENTS',
      blockedExtensions: ['exe'],
      maxAttachments: undefined,
    };
    const result = await evaluateMessageRule(config, {
      message: msg({ attachments: [{ filename: 'virus.exe' }] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('matches too many attachments', async () => {
    const config: AutomodRuleConfig = { type: 'ATTACHMENTS', blockedExtensions: [], maxAttachments: 1 };
    const result = await evaluateMessageRule(config, {
      message: msg({ attachments: [{ filename: 'a.png' }, { filename: 'b.png' }] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match a clean attachment under the limit', async () => {
    const config: AutomodRuleConfig = { type: 'ATTACHMENTS', blockedExtensions: ['exe'], maxAttachments: 5 };
    const result = await evaluateMessageRule(config, {
      message: msg({ attachments: [{ filename: 'photo.png' }] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('does not match a message with no attachments', async () => {
    const config: AutomodRuleConfig = { type: 'ATTACHMENTS', blockedExtensions: ['exe'], maxAttachments: 0 };
    const result = await evaluateMessageRule(config, {
      message: msg({ attachments: [] }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });
});

describe('NSFW_ENFORCEMENT', () => {
  const config: AutomodRuleConfig = {
    type: 'NSFW_ENFORCEMENT',
    requireNsfwChannelForKeywords: ['nsfw-word'],
  };

  it('matches a keyword outside an NSFW channel', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'contains nsfw-word here', channelNsfw: false }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match inside an NSFW channel', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: 'contains nsfw-word here', channelNsfw: true }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });

  it('is a no-op (not a crash) when content is unavailable', async () => {
    const result = await evaluateMessageRule(config, {
      message: msg({ content: '', channelNsfw: false }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });
});

describe('ACCOUNT_AGE', () => {
  it('matches an account younger than the minimum', async () => {
    const config: AutomodRuleConfig = { type: 'ACCOUNT_AGE', minAccountAgeHours: 24 };
    const result = await evaluateJoinRule(config, {
      join: join({
        accountCreatedAt: new Date('2026-01-01T00:00:00Z'),
        joinedAt: new Date('2026-01-01T01:00:00Z'),
      }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(true);
  });

  it('does not match an older account', async () => {
    const config: AutomodRuleConfig = { type: 'ACCOUNT_AGE', minAccountAgeHours: 24 };
    const result = await evaluateJoinRule(config, {
      join: join({
        accountCreatedAt: new Date('2020-01-01T00:00:00Z'),
        joinedAt: new Date('2026-01-01T00:00:00Z'),
      }),
      windowStore: new MemoryWindowStore(),
    });
    expect(result.matched).toBe(false);
  });
});

describe('RAID_DETECTION', () => {
  const config: AutomodRuleConfig = { type: 'RAID_DETECTION', joinBurstCount: 3, joinBurstWindowSeconds: 30 };

  it('does not match a slow trickle of joins', async () => {
    const windowStore = new MemoryWindowStore();
    const result = await evaluateJoinRule(config, { join: join({ userId: 'only-one' }), windowStore });
    expect(result.matched).toBe(false);
  });

  it('matches once enough joins land within the window', async () => {
    const windowStore = new MemoryWindowStore();
    let last;
    for (let i = 0; i < 3; i += 1) {
      last = await evaluateJoinRule(config, { join: join({ userId: `raider${i}` }), windowStore });
    }
    expect(last?.matched).toBe(true);
  });
});

describe('testRuleWithText', () => {
  it('runs a message-based rule type', async () => {
    const config: AutomodRuleConfig = { type: 'CAPS', minLength: 5, maxCapsPercent: 50 };
    const result = await testRuleWithText(config, 'THIS IS LOUD');
    expect(result.matched).toBe(true);
  });

  it('refuses to test a join-based rule type with sample text', async () => {
    const config: AutomodRuleConfig = { type: 'ACCOUNT_AGE', minAccountAgeHours: 24 };
    const result = await testRuleWithText(config, 'anything');
    expect(result.matched).toBe(false);
    expect(result.reason).toMatch(/member joins/);
  });
});
