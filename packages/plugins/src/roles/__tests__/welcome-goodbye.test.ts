import { ChannelType, type Guild } from 'discord.js';
import { describe, expect, it } from 'vitest';
import type { CommandContext, ComponentContext } from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import { command as goodbyeCommand } from '../commands/goodbye';
import { command as welcomeCommand } from '../commands/welcome';
import { buildSectionExecute } from '../commands/welcome-goodbye-shared';
import { welcomeEmbedModalHandler } from '../components/embed-modal';
import { formatEmbedColorHex, normalizeEmbedColor, normalizeStoredEmbed } from '../engine';
import { memberLeaveHandler } from '../events/member-leave';
import { configSchema, type RolesConfig, type WelcomeGoodbyeConfig } from '../manifest';
import { deliverWelcomeGoodbye, renderWelcomeGoodbye } from '../service';

const guild = { name: 'Pavisie', memberCount: 42 } as unknown as Guild;
const member = { id: 'u1', user: { tag: 'alex', username: 'alex' } };

function welcomeSection(patch: Partial<WelcomeGoodbyeConfig>): WelcomeGoodbyeConfig {
  return {
    enabled: true,
    channelId: 'c1',
    message: null,
    embed: null,
    dm: false,
    dmMessage: null,
    ...patch,
  } as WelcomeGoodbyeConfig;
}

const PUBLIC_IMAGE = 'https://1.1.1.1/welcome.png';
const PUBLIC_HTTP_IMAGE = 'http://8.8.8.8/banner.png';

function subcommandOptionNames(data: { toJSON: () => unknown }, subcommand: string): string[] {
  const json = data.toJSON() as {
    options?: { name: string; options?: { name: string }[] }[];
  };
  const sub = json.options?.find((option) => option.name === subcommand);
  return (sub?.options ?? []).map((option) => option.name);
}

async function submitWelcomeEmbed(fields: Record<string, string>) {
  let saved: Partial<RolesConfig> | undefined;
  const replies: { embeds?: { toJSON: () => { description?: string } }[] }[] = [];
  const ctx = {
    setConfig: (<T>(_guildId: string, patch: Partial<T>) => {
      saved = patch as Partial<RolesConfig>;
      return Promise.resolve(patch as T);
    }) as never,
    audit: async () => undefined,
  };
  const c = {
    ctx,
    guildId: 'g1',
    interaction: {
      user: { id: 'u1' },
      fields: { getTextInputValue: (id: string) => fields[id] ?? '' },
      reply: (payload: { embeds?: { toJSON: () => { description?: string } }[] }) => {
        replies.push(payload);
        return Promise.resolve(undefined);
      },
    },
    config: () => Promise.resolve({ welcome: welcomeSection({}) }),
  } as unknown as ComponentContext;

  await welcomeEmbedModalHandler.handler(c);
  return { saved, replies };
}

async function runSet(
  section: 'welcome' | 'goodbye',
  options: { message?: string | null; dm?: boolean | null; dm_message?: string | null },
  current?: Partial<WelcomeGoodbyeConfig>,
) {
  let saved: Partial<RolesConfig> | undefined;
  const replies: { embeds?: { toJSON: () => { description?: string } }[] }[] = [];
  const ctx = {
    setConfig: (<T>(_guildId: string, patch: Partial<T>) => {
      saved = patch as Partial<RolesConfig>;
      return Promise.resolve(patch as T);
    }) as never,
    audit: async () => undefined,
  };
  const c = {
    ctx,
    guildId: 'g1',
    interaction: {
      user: { id: 'u1' },
      options: {
        getSubcommand: () => 'set',
        getChannel: () => null,
        getString: (name: string) => {
          if (name === 'message') return options.message ?? null;
          if (name === 'dm_message') return options.dm_message ?? null;
          return null;
        },
        getBoolean: (name: string) => (name === 'dm' ? (options.dm ?? null) : null),
      },
      reply: (payload: { embeds?: { toJSON: () => { description?: string } }[] }) => {
        replies.push(payload);
        return Promise.resolve(undefined);
      },
    },
    config: () =>
      Promise.resolve({
        welcome: welcomeSection(section === 'welcome' ? (current ?? {}) : {}),
        goodbye: welcomeSection(section === 'goodbye' ? (current ?? {}) : {}),
      }),
  } as unknown as CommandContext;

  await buildSectionExecute(section)(c);
  return { saved, replies };
}

async function captureDelivery(
  section: WelcomeGoodbyeConfig,
  options?: {
    /** Pass `null` when there is no welcome channel. Omitted records `channel.send`. */
    channel?: null;
    /** `returns-null` / `send-rejects` simulate a failed DM. */
    fetchUser?: 'returns-null' | 'send-rejects';
  },
) {
  const channelSends: unknown[] = [];
  const dmSends: unknown[] = [];
  let fetchUserCalls = 0;
  const result = await deliverWelcomeGoodbye({
    ctx: { logger: { warn: () => undefined } } as never,
    guild,
    channel: (options?.channel === null
      ? null
      : {
          send: (payload: unknown) => {
            channelSends.push(payload);
            return Promise.resolve();
          },
        }) as never,
    member,
    section,
    fetchUser: async () => {
      fetchUserCalls += 1;
      if (options?.fetchUser === 'returns-null') return null;
      return {
        send: (payload: unknown) => {
          if (options?.fetchUser === 'send-rejects') {
            return Promise.reject(new Error('Cannot send messages to this user'));
          }
          dmSends.push(payload);
          return Promise.resolve();
        },
      };
    },
  });
  return { result, channelSends, dmSends, fetchUserCalls };
}

describe('embed colour normalisation', () => {
  it('converts a stored #rrggbb string into the integer Discord requires', () => {
    expect(normalizeEmbedColor('#5865f2')).toBe(0x5865f2);
    expect(normalizeEmbedColor('5865F2')).toBe(0x5865f2);
    expect(normalizeEmbedColor('  #e5e5e5 ')).toBe(0xe5e5e5);
  });

  it('passes an already-integer colour through and rejects out-of-range or junk values', () => {
    expect(normalizeEmbedColor(0x5865f2)).toBe(0x5865f2);
    expect(normalizeEmbedColor(-1)).toBeUndefined();
    expect(normalizeEmbedColor(0x1000000)).toBeUndefined();
    expect(normalizeEmbedColor('blurple')).toBeUndefined();
    expect(normalizeEmbedColor(null)).toBeUndefined();
    expect(normalizeEmbedColor(undefined)).toBeUndefined();
  });

  it('drops an unusable colour from the embed rather than sending it', () => {
    expect(normalizeStoredEmbed({ title: 'Hi', color: 'nope' })).toEqual({ title: 'Hi' });
    expect(normalizeStoredEmbed({ title: 'Hi' })).toEqual({ title: 'Hi' });
  });

  it('formats a stored colour back into hex for the modal prefill', () => {
    expect(formatEmbedColorHex(0x5865f2)).toBe('#5865f2');
    expect(formatEmbedColorHex('#5865f2')).toBe('#5865f2');
    expect(formatEmbedColorHex(0x0000ff)).toBe('#0000ff');
    expect(formatEmbedColorHex(undefined)).toBe('');
  });
});

describe('renderWelcomeGoodbye', () => {
  it('converts a legacy hex-string colour so Discord does not reject the message', () => {
    const rendered = renderWelcomeGoodbye(
      welcomeSection({ embed: { title: 'Welcome!', description: 'Hey {mention}', color: '#5865f2' } }),
      member,
      guild,
    );

    expect(rendered?.embed).toEqual({
      title: 'Welcome!',
      description: 'Hey <@u1>',
      color: 0x5865f2,
    });
  });

  it('leaves an integer colour and the rest of the embed untouched', () => {
    const rendered = renderWelcomeGoodbye(
      welcomeSection({
        embed: { title: 'Bye {user}', color: 0xe5e5e5, footer: { text: '{memberCount} members' } },
      }),
      member,
      guild,
    );

    expect(rendered?.embed).toEqual({
      title: 'Bye alex',
      color: 0xe5e5e5,
      footer: { text: '42 members' },
    });
  });
});

describe('/welcome embed modal', () => {
  it('stores the colour as an integer', async () => {
    let saved: Partial<RolesConfig> | undefined;
    const { ctx } = createTestContext({
      overrides: {
        setConfig: (<T>(_guildId: string, patch: Partial<T>) => {
          saved = patch as Partial<RolesConfig>;
          return Promise.resolve(patch as T);
        }) as never,
      },
    });

    const fields: Record<string, string> = {
      title: 'Welcome!',
      description: 'Hey {mention}',
      color: '#5865f2',
      footer: 'pavisie',
    };
    const c = {
      ctx,
      guildId: 'g1',
      interaction: {
        user: { id: 'u1' },
        fields: { getTextInputValue: (id: string) => fields[id] ?? '' },
        reply: () => Promise.resolve(undefined),
      },
      config: () => Promise.resolve({ welcome: welcomeSection({}) }),
    } as unknown as ComponentContext;

    await welcomeEmbedModalHandler.handler(c);

    expect(saved?.welcome?.embed).toEqual({
      title: 'Welcome!',
      description: 'Hey {mention}',
      color: 0x5865f2,
      footer: { text: 'pavisie' },
    });
  });

  it('re-opens the form pre-filled from a saved embed (footer stored as { text })', async () => {
    type TextInputJson = { custom_id: string; value?: string };
    const shown: TextInputJson[] = [];
    const { ctx } = createTestContext();
    const c = {
      ctx,
      guildId: 'g1',
      interaction: {
        user: { id: 'u1' },
        options: { getSubcommand: () => 'embed' },
        showModal: (modal: { toJSON: () => { components: { components: TextInputJson[] }[] } }) => {
          for (const row of modal.toJSON().components) shown.push(row.components[0]);
          return Promise.resolve(undefined);
        },
      },
      config: () =>
        Promise.resolve({
          welcome: welcomeSection({
            embed: { title: 'Hi', color: 0x5865f2, footer: { text: 'pavisie' } },
          }),
        }),
    } as unknown as CommandContext;

    await buildSectionExecute('welcome')(c);

    const byId = Object.fromEntries(shown.map((input) => [input.custom_id, input.value]));
    expect(byId.footer).toBe('pavisie');
    expect(byId.color).toBe('#5865f2');
    expect(byId.title).toBe('Hi');
  });

  it('re-opens the form for a guild whose stored colour is still a hex string', async () => {
    let opened = false;
    const { ctx } = createTestContext();
    const c = {
      ctx,
      guildId: 'g1',
      interaction: {
        user: { id: 'u1' },
        options: { getSubcommand: () => 'embed' },
        showModal: () => {
          opened = true;
          return Promise.resolve(undefined);
        },
      },
      config: () =>
        Promise.resolve({
          welcome: welcomeSection({ embed: { title: 'Hi', color: '#5865f2', footer: { text: 'x' } } }),
        }),
    } as unknown as CommandContext;

    await buildSectionExecute('welcome')(c);

    expect(opened).toBe(true);
  });

  it('stores a public image URL and prefills it from embed.image.url', async () => {
    const { saved } = await submitWelcomeEmbed({
      title: 'Welcome!',
      description: 'Hey {mention}',
      color: '#5865f2',
      footer: 'pavisie',
      image: `  ${PUBLIC_IMAGE}  `,
    });

    expect(saved?.welcome?.embed).toEqual({
      title: 'Welcome!',
      description: 'Hey {mention}',
      color: 0x5865f2,
      footer: { text: 'pavisie' },
      image: { url: PUBLIC_IMAGE },
    });

    type TextInputJson = { custom_id: string; value?: string };
    const shown: TextInputJson[] = [];
    const c = {
      ctx: {},
      guildId: 'g1',
      interaction: {
        user: { id: 'u1' },
        options: { getSubcommand: () => 'embed' },
        showModal: (modal: { toJSON: () => { components: { components: TextInputJson[] }[] } }) => {
          for (const row of modal.toJSON().components) shown.push(row.components[0]);
          return Promise.resolve(undefined);
        },
      },
      config: () =>
        Promise.resolve({
          welcome: welcomeSection({
            embed: saved?.welcome?.embed as Record<string, unknown>,
          }),
        }),
    } as unknown as CommandContext;

    await buildSectionExecute('welcome')(c);

    const byId = Object.fromEntries(shown.map((input) => [input.custom_id, input.value]));
    expect(byId.image).toBe(PUBLIC_IMAGE);
    expect(shown.map((input) => input.custom_id)).toEqual([
      'title',
      'description',
      'color',
      'footer',
      'image',
    ]);
  });

  it('stores a public http image URL', async () => {
    const { saved } = await submitWelcomeEmbed({
      title: 'Welcome!',
      image: PUBLIC_HTTP_IMAGE,
    });

    expect(saved?.welcome?.embed).toEqual({
      title: 'Welcome!',
      image: { url: PUBLIC_HTTP_IMAGE },
    });
  });

  it('rejects an image URL that is not a public http(s) URL and does not save', async () => {
    const { saved, replies } = await submitWelcomeEmbed({
      title: 'Welcome!',
      description: 'Hey',
      image: 'https://127.0.0.1/secret.png',
    });

    expect(saved).toBeUndefined();
    expect(replies[0]?.embeds?.[0]?.toJSON().description ?? '').toMatch(/image url/i);
  });

  it('omits the image when the field is blank', async () => {
    const { saved } = await submitWelcomeEmbed({
      title: 'Welcome!',
      image: '   ',
    });

    expect(saved?.welcome?.embed).toEqual({ title: 'Welcome!' });
  });
});

describe('welcome embed image rendering', () => {
  it('keeps embed.image.url when the stored embed is rendered', () => {
    const rendered = renderWelcomeGoodbye(
      welcomeSection({
        embed: {
          title: 'Welcome {user}',
          color: '#5865f2',
          image: { url: PUBLIC_IMAGE },
        },
      }),
      member,
      guild,
    );

    expect(rendered?.embed).toEqual({
      title: 'Welcome alex',
      color: 0x5865f2,
      image: { url: PUBLIC_IMAGE },
    });
    expect(
      normalizeStoredEmbed({
        title: 'Welcome alex',
        color: '#5865f2',
        image: { url: PUBLIC_IMAGE },
      }),
    ).toEqual({
      title: 'Welcome alex',
      color: 0x5865f2,
      image: { url: PUBLIC_IMAGE },
    });
  });
});

describe('welcome dmMessage', () => {
  it('defaults to null and rejects more than 2000 characters', () => {
    expect(configSchema.parse({}).welcome.dmMessage).toBeNull();
    expect(configSchema.parse({}).goodbye.dmMessage).toBeNull();
    expect(configSchema.safeParse({ welcome: { dmMessage: 'hi {user}' } }).success).toBe(true);
    expect(configSchema.safeParse({ welcome: { dmMessage: 'x'.repeat(2001) } }).success).toBe(false);
  });

  it('saves dm_message on /welcome set without changing the channel message', async () => {
    const { saved } = await runSet(
      'welcome',
      { dm_message: 'Hey {mention}, welcome to {server}' },
      { message: 'Hello {user}', dm: true },
    );

    expect(saved?.welcome).toMatchObject({
      enabled: true,
      message: 'Hello {user}',
      dm: true,
      dmMessage: 'Hey {mention}, welcome to {server}',
    });
  });

  it('clears dmMessage when /welcome set is given an empty dm_message', async () => {
    const { saved } = await runSet(
      'welcome',
      { dm_message: '   ' },
      { message: 'Hello {user}', dmMessage: 'old' },
    );

    expect(saved?.welcome).toMatchObject({
      message: 'Hello {user}',
      dmMessage: null,
    });
  });

  it('DMs the rendered dmMessage and leaves the channel post unchanged', async () => {
    const { channelSends, dmSends } = await captureDelivery(
      welcomeSection({
        message: 'Hello {user}',
        dm: true,
        dmMessage: 'Hey {mention}, welcome to {server} ({memberCount})',
        embed: { title: 'Welcome {user}', image: { url: PUBLIC_IMAGE } },
      }),
    );

    expect(channelSends).toEqual([
      {
        content: 'Hello alex',
        embeds: [{ title: 'Welcome alex', image: { url: PUBLIC_IMAGE } }],
      },
    ]);
    expect(dmSends).toEqual([{ content: 'Hey <@u1>, welcome to Pavisie (42)' }]);
  });

  it('DMs the same payload as the channel post when dmMessage is null', async () => {
    const { channelSends, dmSends } = await captureDelivery(
      welcomeSection({
        message: 'Hello {user}',
        dm: true,
        dmMessage: null,
        embed: { title: 'Welcome {user}', image: { url: PUBLIC_IMAGE } },
      }),
    );

    expect(channelSends).toHaveLength(1);
    expect(dmSends).toEqual(channelSends);
  });

  it('adds dm_message to /welcome set and not to /goodbye set', () => {
    expect(subcommandOptionNames(welcomeCommand.data, 'set')).toContain('dm_message');
    expect(subcommandOptionNames(goodbyeCommand.data, 'set')).not.toContain('dm_message');
    expect(subcommandOptionNames(goodbyeCommand.data, 'set')).toEqual(
      expect.arrayContaining(['channel', 'message', 'dm']),
    );
  });

  it('does not store dm_message from /goodbye set', async () => {
    const { saved } = await runSet('goodbye', { message: 'Bye {user}', dm_message: 'should not save' });

    expect(saved?.goodbye).toMatchObject({ message: 'Bye {user}', dmMessage: null });
    expect(saved?.goodbye?.dmMessage).not.toBe('should not save');
  });
});

describe('goodbye dmMessage config guard', () => {
  it('rejects a non-null string on goodbye.dmMessage', () => {
    expect(configSchema.safeParse({ goodbye: { dmMessage: 'bye' } }).success).toBe(false);
  });

  it('parses null or omitted goodbye.dmMessage to null', () => {
    expect(configSchema.parse({ goodbye: { dmMessage: null } }).goodbye.dmMessage).toBeNull();
    expect(configSchema.parse({}).goodbye.dmMessage).toBeNull();
  });

  it('still accepts a welcome.dmMessage string', () => {
    expect(configSchema.parse({ welcome: { dmMessage: 'hi' } }).welcome.dmMessage).toBe('hi');
  });
});

async function runMemberLeave(goodbye: Record<string, unknown>) {
  const channelSends: unknown[] = [];
  const dmSends: unknown[] = [];
  const channel = {
    id: 'c1',
    type: ChannelType.GuildText,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: (payload: unknown) => {
      channelSends.push(payload);
      return Promise.resolve();
    },
  };
  const user = {
    tag: 'alex',
    username: 'alex',
    send: (payload: unknown) => {
      dmSends.push(payload);
      return Promise.resolve();
    },
  };
  const guild = {
    id: 'g1',
    name: 'Pavisie',
    memberCount: 42,
    members: { me: { id: 'bot-1' } },
    channels: {
      fetch: async (id: string) => (id === 'c1' ? channel : null),
    },
  };
  const member = {
    id: 'u1',
    guild,
    user,
    partial: true,
  };
  const base = configSchema.parse({});
  const { ctx } = createTestContext({
    config: {
      ...base,
      goodbye: {
        ...base.goodbye,
        ...goodbye,
      },
    },
  });
  await memberLeaveHandler.handler(ctx, member as never);
  return { channelSends, dmSends };
}

describe('memberLeaveHandler goodbye dmMessage', () => {
  it('ignores a forced goodbye.dmMessage and DMs the channel payload when one is set', async () => {
    const { channelSends, dmSends } = await runMemberLeave({
      enabled: true,
      channelId: 'c1',
      message: 'Bye {user}',
      dm: true,
      dmMessage: 'custom bye',
    });

    expect(channelSends).toEqual([{ content: 'Bye alex', embeds: [] }]);
    expect(dmSends).toEqual(channelSends);
    expect(dmSends).not.toEqual([{ content: 'custom bye' }]);
  });

  it('skips the goodbye DM when a forced dmMessage is set and there is no channel payload', async () => {
    const { channelSends, dmSends } = await runMemberLeave({
      enabled: true,
      channelId: null,
      message: null,
      embed: null,
      dm: true,
      dmMessage: 'custom bye',
    });

    expect(channelSends).toEqual([]);
    expect(dmSends).toEqual([]);
  });
});

describe('deliverWelcomeGoodbye DM-only', () => {
  const dmOnly = welcomeSection({
    dm: true,
    dmMessage: 'Hey {mention}, welcome to {server} ({memberCount})',
  });
  const renderedDm = { content: 'Hey <@u1>, welcome to Pavisie (42)' };

  it('DMs the rendered dmMessage and reports sent false when there is no channel', async () => {
    const { result, dmSends, channelSends, fetchUserCalls } = await captureDelivery(dmOnly, {
      channel: null,
    });

    expect(result).toEqual({ sent: false, dmSent: true });
    expect(dmSends).toEqual([renderedDm]);
    expect(channelSends).toEqual([]);
    expect(fetchUserCalls).toBe(1);
  });

  it('DMs the rendered dmMessage and does not post to the channel when only dmMessage is set', async () => {
    const { result, dmSends, channelSends } = await captureDelivery(dmOnly);

    expect(channelSends).toEqual([]);
    expect(dmSends).toEqual([renderedDm]);
    expect(result).toEqual({ sent: false, dmSent: true });
  });

  it('does not call fetchUser when dm is on and nothing is configured', async () => {
    const { result, channelSends, dmSends, fetchUserCalls } = await captureDelivery(
      welcomeSection({ dm: true }),
    );

    expect(fetchUserCalls).toBe(0);
    expect(dmSends).toEqual([]);
    expect(channelSends).toEqual([]);
    expect(result.sent).toBe(false);
    expect(result.dmSent).toBeUndefined();
  });

  it('does not call fetchUser when dm is off even if dmMessage is set', async () => {
    const { result, channelSends, dmSends, fetchUserCalls } = await captureDelivery(
      welcomeSection({ dm: false, dmMessage: 'Hey {mention}, welcome to {server}' }),
    );

    expect(fetchUserCalls).toBe(0);
    expect(dmSends).toEqual([]);
    expect(channelSends).toEqual([]);
    expect(result.sent).toBe(false);
    expect(result.dmSent).toBeUndefined();
  });

  it('sends nothing when the section is disabled even if dmMessage is set', async () => {
    const { result, channelSends, dmSends, fetchUserCalls } = await captureDelivery(
      welcomeSection({
        enabled: false,
        dm: true,
        dmMessage: 'Hey {user}',
        message: 'Hello {user}',
      }),
    );

    expect(fetchUserCalls).toBe(0);
    expect(dmSends).toEqual([]);
    expect(channelSends).toEqual([]);
    expect(result.sent).toBe(false);
    expect(result.dmSent).toBeUndefined();
  });

  it('resolves with dmSent false when the DM send rejects and does not throw', async () => {
    const { result, dmSends } = await captureDelivery(welcomeSection({ dm: true, dmMessage: 'Hey {user}' }), {
      channel: null,
      fetchUser: 'send-rejects',
    });

    expect(result).toEqual({ sent: false, dmSent: false });
    expect(dmSends).toEqual([]);
  });

  it('resolves with dmSent false when fetchUser returns null and does not throw', async () => {
    const { result } = await captureDelivery(welcomeSection({ dm: true, dmMessage: 'Hey {user}' }), {
      channel: null,
      fetchUser: 'returns-null',
    });

    expect(result).toEqual({ sent: false, dmSent: false });
  });
});

describe('deliverWelcomeGoodbye when fetchUser rejects', () => {
  const SECRET = 'Bot welcome-dm-token-must-not-be-logged';
  const USER_ID = '999888777666555444';

  function rejectingFetch(err: unknown) {
    return async () => {
      throw err;
    };
  }

  async function deliverWithWarnLog(input: {
    section: WelcomeGoodbyeConfig;
    channel: { send: (payload: unknown) => Promise<unknown> } | null;
    err: unknown;
  }) {
    const warnings: unknown[][] = [];
    const result = await deliverWelcomeGoodbye({
      ctx: {
        logger: {
          warn: (...args: unknown[]) => {
            warnings.push(args);
          },
        },
      } as never,
      guild: { id: 'g-welcome', name: guild.name, memberCount: guild.memberCount } as Guild,
      channel: input.channel as never,
      member,
      section: input.section,
      fetchUser: rejectingFetch(input.err),
    });
    return { result, warnings };
  }

  it('keeps a successful channel post and logs only the error message and guild id', async () => {
    const err = Object.assign(new Error('Unknown User'), {
      token: SECRET,
      request: { headers: { authorization: SECRET }, url: `https://discord.com/api/users/${USER_ID}` },
    });
    const channelSends: unknown[] = [];
    const { result, warnings } = await deliverWithWarnLog({
      section: welcomeSection({ message: 'Hello {user}', dm: true, dmMessage: 'Hey {user}' }),
      channel: {
        send: (payload: unknown) => {
          channelSends.push(payload);
          return Promise.resolve();
        },
      },
      err,
    });

    expect(result).toEqual({ sent: true, dmSent: false });
    expect(channelSends).toEqual([{ content: 'Hello alex', embeds: [] }]);
    expect(warnings).toEqual([
      [{ err: 'Unknown User', guildId: 'g-welcome' }, 'roles: failed to fetch user for welcome/goodbye DM'],
    ]);
    const serialized = JSON.stringify(warnings);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(USER_ID);
    expect(serialized).not.toContain('authorization');
    expect(serialized).not.toContain('stack');
  });

  it('resolves dm-only delivery with dmSent false when fetchUser rejects a non-Error', async () => {
    const leaked = { token: SECRET, userId: USER_ID, message: 'lookup failed' };
    const { result, warnings } = await deliverWithWarnLog({
      section: welcomeSection({ dm: true, dmMessage: 'Hey {mention}' }),
      channel: null,
      err: leaked,
    });

    expect(result).toEqual({ sent: false, dmSent: false });
    expect(warnings).toEqual([
      [{ err: String(leaked), guildId: 'g-welcome' }, 'roles: failed to fetch user for welcome/goodbye DM'],
    ]);
    const serialized = JSON.stringify(warnings);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(USER_ID);
    expect(serialized).not.toContain('lookup failed');
  });
});
