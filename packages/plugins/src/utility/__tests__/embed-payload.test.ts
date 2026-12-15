import { PermissionFlagsBits, type EmbedBuilder } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import { EMBED_LIMITS } from '@pavisie/core';
import { parseCustomId, type ComponentContext, type ComponentHandler, type PluginContext } from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import { embedBuilderComponents } from '../components/embed-builder';
import {
  embedPayloadFromJson,
  EmbedPayloadError,
  isPayloadEmpty,
  parseColorHex,
  sanitizeEmbedPayload,
} from '../embed-payload';
import en from '../locales/en.json';

describe('parseColorHex', () => {
  it('parses "#RRGGBB" and bare "RRGGBB"', () => {
    expect(parseColorHex('#5865F2')).toBe(0x5865f2);
    expect(parseColorHex('5865F2')).toBe(0x5865f2);
  });

  it('returns undefined for empty/undefined input', () => {
    expect(parseColorHex(undefined)).toBeUndefined();
    expect(parseColorHex(null)).toBeUndefined();
    expect(parseColorHex('')).toBeUndefined();
    expect(parseColorHex('   ')).toBeUndefined();
  });

  it('throws for an invalid hex string', () => {
    expect(() => parseColorHex('not-a-color')).toThrow(EmbedPayloadError);
    expect(() => parseColorHex('#12345')).toThrow(EmbedPayloadError);
    expect(() => parseColorHex('#gggggg')).toThrow(EmbedPayloadError);
  });
});

describe('sanitizeEmbedPayload', () => {
  it('trims whitespace and drops empty fields', () => {
    const payload = sanitizeEmbedPayload({
      title: '  Hello  ',
      description: '',
      footer: null,
      imageUrl: undefined,
      colorHex: '  ',
    });
    expect(payload.title).toBe('Hello');
    expect(payload.description).toBeUndefined();
    expect(payload.footer).toBeUndefined();
    expect(payload.imageUrl).toBeUndefined();
    expect(payload.colorHex).toBeUndefined();
  });

  it('strips @everyone/@here and mention syntax from text fields', () => {
    const payload = sanitizeEmbedPayload({
      title: 'Hey @everyone',
      description: 'Ping <@123456789012345678> and <@&98765432109876543>',
    });
    expect(payload.title).not.toContain('@everyone');
    expect(payload.description).not.toContain('<@123456789012345678>');
  });

  it('truncates text fields to Discord embed limits', () => {
    const payload = sanitizeEmbedPayload({
      title: 'x'.repeat(500),
      description: 'y'.repeat(5000),
      footer: 'z'.repeat(3000),
    });
    expect(payload.title!.length).toBeLessThanOrEqual(EMBED_LIMITS.title);
    expect(payload.description!.length).toBeLessThanOrEqual(EMBED_LIMITS.description);
    expect(payload.footer!.length).toBeLessThanOrEqual(EMBED_LIMITS.footer);
  });

  it('throws for an invalid color hex', () => {
    expect(() => sanitizeEmbedPayload({ colorHex: 'not-a-color' })).toThrow(EmbedPayloadError);
  });
});

describe('isPayloadEmpty', () => {
  it('is true when nothing is set', () => {
    expect(isPayloadEmpty({})).toBe(true);
    expect(isPayloadEmpty({ colorHex: '#ffffff' })).toBe(true); // color alone isn't a visible embed
  });

  it('is false when any visible field is set', () => {
    expect(isPayloadEmpty({ title: 'x' })).toBe(false);
    expect(isPayloadEmpty({ description: 'x' })).toBe(false);
    expect(isPayloadEmpty({ imageUrl: 'https://example.com/x.png' })).toBe(false);
    expect(isPayloadEmpty({ footer: 'x' })).toBe(false);
  });
});

describe('embedPayloadFromJson', () => {
  it('accepts the flat plugin shape', () => {
    const payload = embedPayloadFromJson(
      JSON.stringify({
        title: 'T',
        description: 'D',
        colorHex: '#ff0000',
        imageUrl: 'https://example.com/i.png',
        footer: 'F',
      }),
    );
    expect(payload).toMatchObject({
      title: 'T',
      description: 'D',
      colorHex: '#ff0000',
      imageUrl: 'https://example.com/i.png',
      footer: 'F',
    });
  });

  it('accepts a standard Discord embed JSON shape (numeric color, nested image/footer)', () => {
    const payload = embedPayloadFromJson(
      JSON.stringify({
        title: 'T',
        color: 0x00ff00,
        image: { url: 'https://example.com/i.png' },
        footer: { text: 'F' },
      }),
    );
    expect(payload.title).toBe('T');
    expect(payload.colorHex).toBe('#00ff00');
    expect(payload.imageUrl).toBe('https://example.com/i.png');
    expect(payload.footer).toBe('F');
  });

  it('sanitizes imported text the same way as manual input', () => {
    const payload = embedPayloadFromJson(JSON.stringify({ title: 'Hey @everyone' }));
    expect(payload.title).not.toContain('@everyone');
  });

  it('throws EmbedPayloadError for invalid JSON', () => {
    expect(() => embedPayloadFromJson('{ not json')).toThrow(EmbedPayloadError);
  });

  it('throws EmbedPayloadError for a JSON array or primitive', () => {
    expect(() => embedPayloadFromJson('[1,2,3]')).toThrow(EmbedPayloadError);
    expect(() => embedPayloadFromJson('"just a string"')).toThrow(EmbedPayloadError);
  });

  it('throws EmbedPayloadError when a known field has the wrong type', () => {
    expect(() => embedPayloadFromJson(JSON.stringify({ title: 12345 }))).toThrow(EmbedPayloadError);
  });
});

const USER_ID = '123456789012345678';
const CHANNEL_ID = '223456789012345678';
const VARIABLES_HINT =
  'You can use {user}, {user.tag}, {user.id}, {server}, {memberCount}, and {mention} in the title, description, and footer.';

interface OutgoingMessage {
  content?: string;
  embeds?: EmbedBuilder[];
  components?: { toJSON: () => { components: { custom_id?: string }[] } }[];
  allowedMentions?: { parse?: string[]; users?: string[]; roles?: string[] };
  ephemeral?: boolean;
}

interface Actor {
  id: string;
  username: string;
  tag: string;
}

interface GuildLike {
  name: string;
  memberCount: number;
  channels?: { fetch: (id: string) => Promise<unknown> };
}

function component(action: string): ComponentHandler {
  const found = embedBuilderComponents.find((handler) => handler.action === action);
  if (!found) throw new Error(`missing component ${action}`);
  return found;
}

function embedData(message: OutgoingMessage | undefined) {
  const json = message?.embeds?.[0]?.toJSON();
  if (!json) throw new Error('expected an embed');
  return json;
}

function expectPingsBlocked(message: OutgoingMessage | undefined): void {
  expect(message?.allowedMentions).toEqual({ parse: [] });
  expect(message?.allowedMentions).not.toHaveProperty('users');
  expect(message?.allowedMentions).not.toHaveProperty('roles');
}

function textChannel() {
  const send = vi.fn(async (_payload: OutgoingMessage) => ({ id: 'message-1' }));
  const channel = {
    id: CHANNEL_ID,
    isTextBased: () => true,
    send,
    guild: { members: { me: { id: 'bot-1' } } },
    permissionsFor: () => ({ bitfield: PermissionFlagsBits.Administrator }),
  };
  return { channel, send };
}

async function runHandler(
  handler: ComponentHandler,
  interaction: Record<string, unknown>,
  args: string[],
  ctx: PluginContext,
): Promise<void> {
  await handler.handler({
    interaction,
    ctx,
    guildId: 'guild-1',
    staffLevel: 'member',
    locale: 'en-US',
    t: (key: string) => {
      const bundle = en as unknown as Record<string, Record<string, string>>;
      const [group, name] = key.split('.');
      return bundle[group]?.[name] ?? key;
    },
    config: async <T>() => ({}) as T,
    args,
  } as unknown as ComponentContext);
}

async function preview(input: {
  fields: Record<string, string>;
  user?: Actor;
  guild?: GuildLike;
}): Promise<{ message: OutgoingMessage; user: Actor; guild: GuildLike; ctx: PluginContext }> {
  const user = input.user ?? { id: USER_ID, username: 'Ada', tag: 'Ada#1000' };
  const guild = input.guild ?? { name: 'Northwind', memberCount: 42 };
  const reply = vi.fn(async (_message: OutgoingMessage) => undefined);
  const { ctx } = createTestContext();
  await runHandler(
    component('embed-modal'),
    {
      fields: { getTextInputValue: (id: string) => input.fields[id] ?? '' },
      reply,
      user,
      guild,
    },
    [user.id],
    ctx,
  );
  const message = reply.mock.calls[0]?.[0];
  if (!message) throw new Error('expected a preview reply');
  return { message, user, guild, ctx };
}

function pendingIdOf(message: OutgoingMessage): string {
  const customId = message.components?.[0]?.toJSON().components[0]?.custom_id;
  if (!customId) throw new Error('preview did not include a channel select');
  return parseCustomId(customId).args[1] ?? '';
}

describe('embed builder template variables', () => {
  it('lists the supported variables, including camelCase {memberCount}, on the preview', async () => {
    const copy = (en.embed as Record<string, string>).variables;
    expect(copy).toBe(VARIABLES_HINT);
    expect(copy).toContain('{memberCount}');
    expect(copy).not.toContain('{membercount}');

    const { message } = await preview({
      fields: {
        title: 'Hi {user}',
        description: '{server} has {memberCount} members. {unknown} {membercount}',
        footer: '{user.tag} ({user.id})',
        colorHex: '#5865F2',
      },
    });

    expect(message.ephemeral).toBe(true);
    expect(message.content).toBe(VARIABLES_HINT);
    const embed = embedData(message);
    expect(embed.title).toBe('Hi Ada');
    expect(embed.description).toBe('Northwind has 42 members. {unknown} {membercount}');
    expect(embed.footer?.text).toBe('Ada#1000 (123456789012345678)');
    expect(embed.color).toBe(0x5865f2);
    expectPingsBlocked(message);
  });

  it('keeps the stored draft unrendered so editing still shows the tokens', async () => {
    const template = `${'y'.repeat(2040)}{server}`;
    const guild = { name: 'S'.repeat(100), memberCount: 42 };
    const { message, user, ctx } = await preview({ fields: { footer: template }, guild });

    const rendered = embedData(message).footer?.text ?? '';
    expect(rendered.length).toBeLessThanOrEqual(EMBED_LIMITS.footer);
    expect(rendered.startsWith('y'.repeat(2040))).toBe(true);
    expect(rendered).toContain('S');
    expect(rendered).not.toContain('{server}');
    expectPingsBlocked(message);

    const showModal = vi.fn(async (_modal: { toJSON: () => unknown }) => undefined);
    await runHandler(
      component('embed-edit'),
      { showModal, update: vi.fn(), user, guild },
      [user.id, pendingIdOf(message)],
      ctx,
    );
    const modal = showModal.mock.calls[0]?.[0];
    if (!modal) throw new Error('expected the edit modal');
    expect(JSON.stringify(modal.toJSON())).toContain(template);
  });

  it('renders the same variables when the embed is sent', async () => {
    const { message, user, guild, ctx } = await preview({
      fields: {
        title: 'Hi {user}',
        description: '{server} / {memberCount} / {notAVar}',
        footer: '{user.tag}',
      },
    });
    const { channel, send } = textChannel();
    const update = vi.fn(async (_message: OutgoingMessage) => undefined);
    await runHandler(
      component('embed-channel'),
      {
        values: [CHANNEL_ID],
        user,
        guild: { ...guild, channels: { fetch: async () => channel } },
        update,
        message: { components: [] },
      },
      [user.id, pendingIdOf(message)],
      ctx,
    );

    const sent = send.mock.calls[0]?.[0];
    expect(embedData(sent).title).toBe('Hi Ada');
    expect(embedData(sent).description).toBe('Northwind / 42 / {notAVar}');
    expect(embedData(sent).footer?.text).toBe('Ada#1000');
    expectPingsBlocked(sent);
    expectPingsBlocked(update.mock.calls[0]?.[0]);
  });

  it('renders {mention} and blocks every ping, including the author', async () => {
    const { message, user, guild, ctx } = await preview({
      fields: { title: '{mention}', description: 'hey {mention} @everyone <@999888777666555444>' },
    });
    const previewEmbed = embedData(message);
    expect(previewEmbed.title).toBe(`<@${USER_ID}>`);
    expect(previewEmbed.description).toBe(`hey <@${USER_ID}> [mention] [mention]`);
    expectPingsBlocked(message);

    const { channel, send } = textChannel();
    await runHandler(
      component('embed-channel'),
      {
        values: [CHANNEL_ID],
        user,
        guild: { ...guild, channels: { fetch: async () => channel } },
        update: vi.fn(async () => undefined),
        message: { components: [] },
      },
      [user.id, pendingIdOf(message)],
      ctx,
    );
    const sent = send.mock.calls[0]?.[0];
    expect(embedData(sent).title).toBe(`<@${USER_ID}>`);
    expect(embedData(sent).description).toBe(`hey <@${USER_ID}> [mention] [mention]`);
    expectPingsBlocked(sent);
  });

  it('strips mentions that variable values introduce, after rendering', async () => {
    const { message } = await preview({
      fields: { title: '{user}', description: '{server}' },
      user: { id: USER_ID, username: 'Ada @everyone', tag: 'Ada#1000' },
      guild: { name: 'Northwind <@999888777666555444>', memberCount: 3 },
    });
    const embed = embedData(message);
    expect(embed.title).toBe('Ada [mention]');
    expect(embed.description).toBe('Northwind [mention]');
    expect(embed.title).not.toContain('@everyone');
    expect(embed.description).not.toContain('<@999888777666555444>');
  });
});
