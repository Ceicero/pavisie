import { describe, expect, it } from 'vitest';
import type { Guild, User } from 'discord.js';
import {
  TAG_NAME_RE,
  TAG_RESPONSE_DELIMITER,
  isValidTagName,
  matchesTrigger,
  normalizeTagName,
  parseStoredTagEmbed,
  pickTagResponse,
  renderTag,
  splitTagResponses,
  tagBodySchema,
  tagTemplateVars,
  tagTriggerCooldownKey,
  tagTriggersCacheKey,
} from '../tags';
import type { TemplateVars } from '../../roles/engine';

const vars: TemplateVars = {
  user: 'brandon',
  'user.tag': 'brandon#0',
  'user.id': '123',
  server: 'Pavisie HQ',
  memberCount: 42,
  mention: '<@123>',
};

const invoker = { id: '123', username: 'brandon', tag: 'brandon#0' } as User;
const guild = { name: 'Pavisie HQ', memberCount: 42 } as Guild;

describe('tag names', () => {
  it('accepts lowercase letters, digits, dashes and underscores up to 32 chars', () => {
    for (const ok of ['rules', 'lfg', 'how-to_verify', 'a', '0tag', 'x'.repeat(32)]) {
      expect(TAG_NAME_RE.test(ok), ok).toBe(true);
    }
  });

  it('rejects uppercase, spaces, leading punctuation, and > 32 chars', () => {
    for (const bad of ['Rules', 'my tag', '-lead', '_lead', '', 'x'.repeat(33), 'tag!']) {
      expect(isValidTagName(bad), bad).toBe(false);
    }
  });

  it('normalizeTagName trims and lowercases', () => {
    expect(normalizeTagName('  Rules ')).toBe('rules');
  });
});

describe('matchesTrigger', () => {
  it('EXACT matches the whole message, case-insensitive and trimmed', () => {
    const tag = { triggerMode: 'EXACT' as const, trigger: 'How do I verify' };
    expect(matchesTrigger('  how do i VERIFY ', tag)).toBe(true);
    expect(matchesTrigger('how do i verify?', tag)).toBe(false);
    expect(matchesTrigger('so how do i verify', tag)).toBe(false);
  });

  it('CONTAINS matches only as a whole word/phrase', () => {
    const tag = { triggerMode: 'CONTAINS' as const, trigger: 'verify' };
    expect(matchesTrigger('hey, how do I verify?', tag)).toBe(true);
    expect(matchesTrigger('VERIFY', tag)).toBe(true);
    expect(matchesTrigger('the verifying process', tag)).toBe(false);
    expect(matchesTrigger('unverify me', tag)).toBe(false);
  });

  it('CONTAINS escapes regex specials in the trigger', () => {
    const tag = { triggerMode: 'CONTAINS' as const, trigger: 'c++ (beta).*' };
    expect(matchesTrigger('is c++ (beta).* out yet', tag)).toBe(true);
    expect(matchesTrigger('is cxx (beta) x out yet', tag)).toBe(false);
  });

  it('STARTS_WITH requires the phrase at the start followed by end or a non-word char', () => {
    const tag = { triggerMode: 'STARTS_WITH' as const, trigger: '!rules' };
    expect(matchesTrigger('!rules', tag)).toBe(true);
    expect(matchesTrigger('!Rules please', tag)).toBe(true);
    expect(matchesTrigger('!rulesx', tag)).toBe(false);
    expect(matchesTrigger('please !rules', tag)).toBe(false);
  });

  it('truncates input to 2000 chars before matching', () => {
    const tag = { triggerMode: 'CONTAINS' as const, trigger: 'needle' };
    const long = `${'a '.repeat(1100)}needle`;
    expect(long.length).toBeGreaterThan(2000);
    expect(matchesTrigger(long, tag)).toBe(false);
    expect(matchesTrigger(`needle ${'a '.repeat(1100)}`, tag)).toBe(true);
  });

  it('never matches NONE mode or an empty trigger', () => {
    expect(matchesTrigger('anything', { triggerMode: 'NONE', trigger: 'anything' })).toBe(false);
    expect(matchesTrigger('anything', { triggerMode: 'EXACT', trigger: '' })).toBe(false);
    expect(matchesTrigger('', { triggerMode: 'EXACT', trigger: 'x' })).toBe(false);
  });
});

describe('splitTagResponses', () => {
  it('exports the ||| delimiter used to separate random variants', () => {
    expect(TAG_RESPONSE_DELIMITER).toBe('|||');
  });

  it('returns a single-variant string unchanged, including Discord ||spoiler|| markdown', () => {
    expect(splitTagResponses('Read the rules')).toEqual(['Read the rules']);
    expect(splitTagResponses('hello ||secret|| world')).toEqual(['hello ||secret|| world']);
    expect(splitTagResponses('||only spoiler||')).toEqual(['||only spoiler||']);
  });

  it('splits on |||, trims segments, and drops blank segments around the delimiter', () => {
    expect(splitTagResponses('alpha|||beta|||gamma')).toEqual(['alpha', 'beta', 'gamma']);
    expect(splitTagResponses('  alpha  |||  beta  ')).toEqual(['alpha', 'beta']);
    expect(splitTagResponses('alpha|||   |||beta')).toEqual(['alpha', 'beta']);
    expect(splitTagResponses('|||alpha|||beta|||')).toEqual(['alpha', 'beta']);
  });

  it('keeps the original string when fewer than two non-empty variants remain', () => {
    expect(splitTagResponses('hello|||')).toEqual(['hello|||']);
    expect(splitTagResponses('|||hello')).toEqual(['|||hello']);
    expect(splitTagResponses('hello|||   ')).toEqual(['hello|||   ']);
    expect(splitTagResponses('|||')).toEqual(['|||']);
  });
});

describe('pickTagResponse', () => {
  const multi = 'first|||middle|||last';

  it('selects the first, middle, and last variant from injected rng values', () => {
    expect(pickTagResponse(multi, () => 0)).toBe('first');
    expect(pickTagResponse(multi, () => 0.4)).toBe('middle');
    expect(pickTagResponse(multi, () => 0.99)).toBe('last');
  });

  it('clamps rng values at and beyond the unit interval onto a valid variant', () => {
    expect(pickTagResponse(multi, () => -0.5)).toBe('first');
    expect(pickTagResponse(multi, () => 1)).toBe('last');
    expect(pickTagResponse(multi, () => 1.7)).toBe('last');
  });

  it('returns a single-variant tag unchanged, including trailing ||| and ||spoiler|| markdown', () => {
    expect(pickTagResponse('plain text', () => 0.9)).toBe('plain text');
    expect(pickTagResponse('hello|||', () => 0)).toBe('hello|||');
    expect(pickTagResponse('see ||spoiler|| here', () => 0.5)).toBe('see ||spoiler|| here');
  });
});

describe('renderTag', () => {
  it('substitutes the fixed variable set and leaves unknown tokens literal', () => {
    const rendered = renderTag(
      { content: 'Read {server} rules, {user}. {unknown} {process.env}', embed: null },
      vars,
    );
    expect(rendered.content).toBe('Read Pavisie HQ rules, brandon. {unknown} {process.env}');
    expect(rendered.embeds).toBeUndefined();
  });

  it('always sets allowedMentions.parse = [] and only whitelists the invoker when {mention} is used', () => {
    const plain = renderTag({ content: '@everyone hi', embed: null }, vars, '123');
    expect(plain.allowedMentions).toEqual({ parse: [] });

    const withMention = renderTag({ content: 'hi {mention}', embed: null }, vars, '123');
    expect(withMention.content).toBe('hi <@123>');
    expect(withMention.allowedMentions).toEqual({ parse: [], users: ['123'] });

    const noInvoker = renderTag({ content: 'hi {mention}', embed: null }, vars);
    expect(noInvoker.allowedMentions).toEqual({ parse: [] });
  });

  it('builds a sanitised embed from the stored payload', () => {
    const rendered = renderTag(
      {
        content: null,
        embed: {
          title: 'Welcome to {server}',
          description: 'Hey @everyone, {user} joined. <@&999>',
          colorHex: '#5865F2',
          footer: 'members: {memberCount}',
          imageUrl: 'https://example.com/a.png',
        },
      },
      vars,
    );
    expect(rendered.content).toBeUndefined();
    expect(rendered.embeds).toHaveLength(1);
    const json = rendered.embeds![0].toJSON();
    expect(json.title).toBe('Welcome to Pavisie HQ');
    expect(json.description).toBe('Hey [mention], brandon joined. [mention]');
    expect(json.footer?.text).toBe('members: 42');
    expect(json.color).toBe(0x5865f2);
    expect(json.image?.url).toBe('https://example.com/a.png');
    expect(rendered.allowedMentions).toEqual({ parse: [] });
  });

  it('ignores an empty or malformed stored embed', () => {
    expect(parseStoredTagEmbed(null)).toBeUndefined();
    expect(parseStoredTagEmbed('nope')).toBeUndefined();
    expect(parseStoredTagEmbed({ colorHex: '#ffffff' })).toBeUndefined();
    expect(parseStoredTagEmbed({ title: 5 })).toBeUndefined();
    expect(parseStoredTagEmbed({ title: 'ok' })).toEqual({ title: 'ok' });
  });

  it('substitutes {args} in plain text and embed title, description, and footer', () => {
    const withArgs = tagTemplateVars(invoker, guild, 'from-show');
    const rendered = renderTag(
      {
        content: 'plain {args}',
        embed: {
          title: 'Title {args}',
          description: 'Desc {args}',
          footer: 'Foot {args}',
        },
      },
      withArgs,
    );
    expect(rendered.content).toBe('plain from-show');
    expect(rendered.embeds).toHaveLength(1);
    const json = rendered.embeds![0].toJSON();
    expect(json.title).toBe('Title from-show');
    expect(json.description).toBe('Desc from-show');
    expect(json.footer?.text).toBe('Foot from-show');
  });

  it('renders omitted, null, or whitespace-only args as empty and never leaks {args}', () => {
    for (const args of [undefined, null, '', '   ', '\t\n'] as const) {
      const built = tagTemplateVars(invoker, guild, args);
      expect(built.args).toBe('');
      const rendered = renderTag({ content: 'hello {args}!', embed: null }, built);
      expect(rendered.content).toBe('hello !');
      expect(rendered.content).not.toContain('{args}');
    }
  });

  it('does not set content when an {args}-only tag renders empty', () => {
    const rendered = renderTag({ content: '{args}', embed: null }, tagTemplateVars(invoker, guild));
    expect(rendered.content).toBeUndefined();
    expect(rendered.embeds).toBeUndefined();
  });

  it('does not re-expand tokens that appear inside args', () => {
    const built = tagTemplateVars(invoker, guild, '{mention} and {user}');
    const rendered = renderTag({ content: 'got {args}', embed: null }, built, '123');
    expect(rendered.content).toBe('got {mention} and {user}');
    expect(rendered.content).not.toContain('<@123>');
    expect(rendered.content).not.toContain('brandon');
    expect(rendered.allowedMentions).toEqual({ parse: [] });
  });

  it('keeps allowedMentions.parse empty when args contain mention-like text', () => {
    for (const payload of ['@everyone', '@here', '<@&999>', '<@456>']) {
      const rendered = renderTag(
        { content: 'ping {args}', embed: null },
        tagTemplateVars(invoker, guild, payload),
        '123',
      );
      expect(rendered.content).toBe(`ping ${payload}`);
      expect(rendered.allowedMentions.parse).toEqual([]);
      expect(rendered.allowedMentions.users).toBeUndefined();
      expect(rendered.allowedMentions.roles).toBeUndefined();
      expect(rendered.allowedMentions).toEqual({ parse: [] });
    }
  });

  it('picks a random variant before the {mention} check so allowedMentions follow the chosen text', () => {
    const tag = { content: 'hi {mention}|||plain hello', embed: null };

    const withMention = renderTag(tag, vars, '123', { rng: () => 0 });
    expect(withMention.content).toBe('hi <@123>');
    expect(withMention.allowedMentions).toEqual({ parse: [], users: ['123'] });

    const withoutMention = renderTag(tag, vars, '123', { rng: () => 0.9 });
    expect(withoutMention.content).toBe('plain hello');
    expect(withoutMention.allowedMentions).toEqual({ parse: [] });
  });

  it('substitutes {args} and other variables inside the chosen variant', () => {
    const built = tagTemplateVars(invoker, guild, 'from-show');
    const rendered = renderTag(
      { content: 'plain hello|||said {args} to {user} on {server}', embed: null },
      built,
      '123',
      { rng: () => 0.9 },
    );
    expect(rendered.content).toBe('said from-show to brandon on Pavisie HQ');
  });

  it('omits content when the chosen {args}-only variant renders empty', () => {
    const rendered = renderTag(
      { content: 'hello there|||{args}', embed: null },
      tagTemplateVars(invoker, guild),
      '123',
      { rng: () => 0.9 },
    );
    expect(rendered.content).toBeUndefined();
    expect(rendered.embeds).toBeUndefined();
  });
});

describe('tagTemplateVars', () => {
  it('includes trimmed args and defaults missing args to an empty string', () => {
    expect(tagTemplateVars(invoker, guild, '  extra  ').args).toBe('extra');
    expect(tagTemplateVars(invoker, guild).args).toBe('');
    expect(tagTemplateVars(invoker, guild, null).args).toBe('');
  });
});

describe('tagBodySchema', () => {
  it('normalises the name and accepts a plain-content tag', () => {
    const parsed = tagBodySchema.parse({ name: '  Rules ', content: 'Read the rules' });
    expect(parsed).toMatchObject({
      name: 'rules',
      content: 'Read the rules',
      triggerMode: 'NONE',
      triggerChannelIds: [],
      staffOnly: false,
    });
    expect(parsed.embed).toBeUndefined();
    expect(parsed.trigger).toBeUndefined();
  });

  it('rejects an invalid name', () => {
    expect(tagBodySchema.safeParse({ name: 'Bad Name', content: 'x' }).success).toBe(false);
    expect(tagBodySchema.safeParse({ name: '-x', content: 'x' }).success).toBe(false);
  });

  it('requires content or a non-empty embed', () => {
    expect(tagBodySchema.safeParse({ name: 'x' }).success).toBe(false);
    expect(tagBodySchema.safeParse({ name: 'x', content: '   ' }).success).toBe(false);
    expect(tagBodySchema.safeParse({ name: 'x', embed: { colorHex: '#ffffff' } }).success).toBe(false);
    expect(tagBodySchema.safeParse({ name: 'x', embed: { title: 'Hi' } }).success).toBe(true);
  });

  it('requires a trigger phrase (>= 2 chars) iff triggerMode != NONE', () => {
    expect(tagBodySchema.safeParse({ name: 'x', content: 'y', triggerMode: 'CONTAINS' }).success).toBe(false);
    expect(
      tagBodySchema.safeParse({ name: 'x', content: 'y', triggerMode: 'CONTAINS', trigger: 'a' }).success,
    ).toBe(false);
    expect(
      tagBodySchema.safeParse({ name: 'x', content: 'y', triggerMode: 'CONTAINS', trigger: 'ab' }).success,
    ).toBe(true);
    // A phrase with NONE is tolerated (kept for later) but never matched.
    expect(
      tagBodySchema.safeParse({ name: 'x', content: 'y', triggerMode: 'NONE', trigger: 'zz' }).success,
    ).toBe(true);
  });

  it('caps content at 2000 chars and validates embed color / image URL', () => {
    expect(tagBodySchema.safeParse({ name: 'x', content: 'a'.repeat(2001) }).success).toBe(false);
    expect(tagBodySchema.safeParse({ name: 'x', embed: { title: 't', colorHex: 'red' } }).success).toBe(
      false,
    );
    expect(
      tagBodySchema.safeParse({ name: 'x', embed: { title: 't', imageUrl: 'ftp://example.com/x.png' } })
        .success,
    ).toBe(false);
    expect(
      tagBodySchema.safeParse({ name: 'x', embed: { title: 't', imageUrl: 'https://example.com/x.png' } })
        .success,
    ).toBe(true);
  });
});

describe('redis keys', () => {
  it('builds namespaced keys', () => {
    expect(tagTriggersCacheKey('g1')).toMatch(/community:tag-triggers:g1$/);
    expect(tagTriggerCooldownKey('g1', 't1')).toMatch(/community:tag-cd:g1:t1$/);
  });
});
