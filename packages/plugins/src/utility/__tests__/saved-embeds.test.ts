import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutocompleteInteraction, ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { EMBED_LIMITS } from '@pavisie/core';
import {
  parseCustomId,
  PendingStore,
  type AutocompleteContext,
  type CommandContext,
  type ComponentContext,
  type ComponentHandler,
  type PluginContext,
} from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import { command as embedCommand } from '../commands/embed';
import { embedBuilderComponents } from '../components/embed-builder';
import type { EmbedBuilderPayload } from '../embed-payload';
import { configSchema, type UtilityConfig } from '../manifest';
import {
  SAVED_EMBED_MAX,
  findSavedEmbed,
  isValidSavedEmbedName,
  normalizeSavedEmbedName,
  removeSavedEmbed,
  savedEmbedSchema,
  savedEmbedsSchema,
  upsertSavedEmbed,
  type SavedEmbed,
} from '../saved-embeds';
import en from '../locales/en.json';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]) },
  lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));

const USER_ID = '123456789012345678';
const GUILD_ID = 'guild-1';

function realT(key: string, vars?: Record<string, string | number>): string {
  const parts = key.split('.');
  let node: unknown = en;
  for (const part of parts) {
    if (node && typeof node === 'object' && part in (node as Record<string, unknown>)) {
      node = (node as Record<string, unknown>)[part];
    } else {
      return key;
    }
  }
  if (typeof node !== 'string') return key;
  let out = node;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      out = out.replaceAll(`{${k}}`, String(v));
    }
  }
  return out;
}

function validEmbed(overrides: Partial<SavedEmbed> = {}): SavedEmbed {
  return savedEmbedSchema.parse({
    name: 'welcome',
    title: 'Hello',
    description: 'World',
    ...overrides,
  });
}

function filledList(count: number): SavedEmbed[] {
  return Array.from({ length: count }, (_, i) => validEmbed({ name: `embed-${i}`, title: `Title ${i}` }));
}

describe('savedEmbedSchema & savedEmbedsSchema', () => {
  it('accepts a valid embed and normalizes the name', () => {
    const parsed = savedEmbedSchema.parse({
      name: '  Welcome_1 ',
      title: '  Hello  ',
      description: 'World',
      colorHex: '#5865F2',
      imageUrl: 'https://example.com/banner.png',
      footer: 'Footer',
    });
    expect(parsed).toMatchObject({
      name: 'welcome_1',
      title: 'Hello',
      description: 'World',
      colorHex: '#5865F2',
      imageUrl: 'https://example.com/banner.png',
      footer: 'Footer',
    });
  });

  it('transforms blank optional fields to undefined', () => {
    const parsed = savedEmbedSchema.parse({
      name: 'blank-fields',
      title: 'Keep',
      description: '   ',
      colorHex: '',
      imageUrl: '  ',
      footer: '',
    });
    expect(parsed.title).toBe('Keep');
    expect(parsed.description).toBeUndefined();
    expect(parsed.colorHex).toBeUndefined();
    expect(parsed.imageUrl).toBeUndefined();
    expect(parsed.footer).toBeUndefined();
  });

  it('rejects an invalid name', () => {
    expect(savedEmbedSchema.safeParse({ name: '-bad', title: 'T' }).success).toBe(false);
    expect(savedEmbedSchema.safeParse({ name: 'has space', title: 'T' }).success).toBe(false);
    expect(savedEmbedSchema.safeParse({ name: 'x'.repeat(33), title: 'T' }).success).toBe(false);
    expect(isValidSavedEmbedName('Welcome')).toBe(false);
    expect(normalizeSavedEmbedName('  Welcome ')).toBe('welcome');
  });

  it('rejects oversized title, description, and footer', () => {
    expect(
      savedEmbedSchema.safeParse({ name: 'ok', title: 'x'.repeat(EMBED_LIMITS.title + 1) }).success,
    ).toBe(false);
    expect(
      savedEmbedSchema.safeParse({
        name: 'ok',
        description: 'y'.repeat(EMBED_LIMITS.description + 1),
      }).success,
    ).toBe(false);
    expect(
      savedEmbedSchema.safeParse({ name: 'ok', footer: 'z'.repeat(EMBED_LIMITS.footer + 1) }).success,
    ).toBe(false);
  });

  it('rejects an invalid hex color', () => {
    expect(savedEmbedSchema.safeParse({ name: 'ok', title: 'T', colorHex: 'not-a-color' }).success).toBe(
      false,
    );
    expect(savedEmbedSchema.safeParse({ name: 'ok', title: 'T', colorHex: '#12345' }).success).toBe(false);
  });

  it('rejects non-http(s) image URLs', () => {
    expect(
      savedEmbedSchema.safeParse({ name: 'ok', title: 'T', imageUrl: 'javascript:alert(1)' }).success,
    ).toBe(false);
    expect(
      savedEmbedSchema.safeParse({ name: 'ok', title: 'T', imageUrl: 'ftp://example.com/x.png' }).success,
    ).toBe(false);
  });

  it('rejects an empty embed with no visible fields', () => {
    expect(savedEmbedSchema.safeParse({ name: 'ok' }).success).toBe(false);
    expect(savedEmbedSchema.safeParse({ name: 'ok', colorHex: '#ffffff' }).success).toBe(false);
  });

  it('rejects unknown keys because the object is strict', () => {
    expect(savedEmbedSchema.safeParse({ name: 'ok', title: 'T', extra: true }).success).toBe(false);
  });

  it('enforces the max 25 cap and defaults to an empty list', () => {
    expect(savedEmbedsSchema.parse(undefined)).toEqual([]);
    expect(savedEmbedsSchema.safeParse(filledList(SAVED_EMBED_MAX)).success).toBe(true);
    expect(savedEmbedsSchema.safeParse(filledList(SAVED_EMBED_MAX + 1)).success).toBe(false);
    expect(configSchema.parse({}).savedEmbeds).toEqual([]);
  });
});

describe('upsertSavedEmbed, removeSavedEmbed, findSavedEmbed', () => {
  const payload: EmbedBuilderPayload = { title: 'Hello {user}', description: 'Body' };

  it('creates a new saved embed', () => {
    const result = upsertSavedEmbed([], 'Welcome', payload);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.updated).toBe(false);
    expect(result.entry).toMatchObject({ name: 'welcome', title: 'Hello {user}', description: 'Body' });
    expect(result.next).toHaveLength(1);
    expect(findSavedEmbed(result.next, 'WELCOME')?.name).toBe('welcome');
  });

  it('overwrites an existing name in place without exceeding the cap', () => {
    const list = filledList(SAVED_EMBED_MAX);
    const result = upsertSavedEmbed(list, 'embed-3', { title: 'Replaced' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.updated).toBe(true);
    expect(result.next).toHaveLength(SAVED_EMBED_MAX);
    expect(result.next[3]?.title).toBe('Replaced');
    expect(result.next[3]?.name).toBe('embed-3');
  });

  it('rejects a 26th distinct name with limit', () => {
    const result = upsertSavedEmbed(filledList(SAVED_EMBED_MAX), 'brand-new', payload);
    expect(result).toEqual({ ok: false, error: 'limit' });
  });

  it('rejects an invalid name with badName', () => {
    expect(upsertSavedEmbed([], 'Nope!', payload)).toEqual({ ok: false, error: 'badName' });
    expect(upsertSavedEmbed([], '   ', payload)).toEqual({ ok: false, error: 'badName' });
  });

  it('rejects an empty payload with empty', () => {
    expect(upsertSavedEmbed([], 'ok', {})).toEqual({ ok: false, error: 'empty' });
    expect(upsertSavedEmbed([], 'ok', { colorHex: '#ffffff' })).toEqual({ ok: false, error: 'empty' });
  });

  it('removes an existing embed and leaves a missing name unchanged', () => {
    const list = [validEmbed({ name: 'keep' }), validEmbed({ name: 'drop', title: 'Gone' })];
    const removed = removeSavedEmbed(list, ' DROP ');
    expect(removed.removed).toBe(true);
    expect(removed.next.map((entry) => entry.name)).toEqual(['keep']);

    const missing = removeSavedEmbed(list, 'absent');
    expect(missing.removed).toBe(false);
    expect(missing.next).toEqual(list);
    expect(findSavedEmbed(list, 'missing')).toBeUndefined();
  });
});

function component(action: string): ComponentHandler {
  const found = embedBuilderComponents.find((handler) => handler.action === action);
  if (!found) throw new Error(`missing component ${action}`);
  return found;
}

interface OutgoingMessage {
  content?: string;
  embeds?: EmbedBuilder[];
  components?: { toJSON: () => { components: { custom_id?: string; label?: string }[] } }[];
  ephemeral?: boolean;
}

function utilityConfig(overrides: Partial<UtilityConfig> = {}): UtilityConfig {
  return configSchema.parse({ embedBuilderStaffOnly: false, ...overrides });
}

async function runComponent(
  handler: ComponentHandler,
  interaction: Record<string, unknown>,
  args: string[],
  ctx: PluginContext,
): Promise<void> {
  await handler.handler({
    interaction,
    ctx,
    guildId: GUILD_ID,
    staffLevel: 'helper',
    locale: 'en-US',
    t: realT,
    config: async <T>() => ({}) as T,
    args,
  } as unknown as ComponentContext);
}

describe('embed-save button + embed-save-modal submit', () => {
  let ctx: PluginContext;
  let setConfig: ReturnType<typeof vi.fn>;
  let savedEmbeds: SavedEmbed[];

  beforeEach(() => {
    savedEmbeds = [];
    setConfig = vi.fn(async (_guildId: string, patch: Partial<UtilityConfig>) => {
      savedEmbeds = patch.savedEmbeds ?? savedEmbeds;
      return utilityConfig({ savedEmbeds });
    });
    const created = createTestContext({
      config: utilityConfig({ savedEmbeds }),
      overrides: {
        getConfig: (async () => utilityConfig({ savedEmbeds })) as PluginContext['getConfig'],
        setConfig: setConfig as unknown as PluginContext['setConfig'],
      },
    });
    ctx = created.ctx;
  });

  async function storeDraft(payload: EmbedBuilderPayload): Promise<string> {
    return new PendingStore(ctx.redis).put(payload, 600);
  }

  it('shows a name modal when the pending draft exists', async () => {
    const pendingId = await storeDraft({ title: 'Hi {user}' });
    const showModal = vi.fn(async (_modal: { toJSON: () => unknown }) => undefined);
    await runComponent(
      component('embed-save'),
      { showModal, reply: vi.fn(), user: { id: USER_ID } },
      [USER_ID, pendingId],
      ctx,
    );
    const modal = showModal.mock.calls[0]?.[0];
    if (!modal) throw new Error('expected the save modal');
    const json = JSON.stringify(modal.toJSON());
    expect(json).toContain('Save embed');
    expect(json).toContain('Embed name (a-z, 0-9, - or _)');
    expect(json).toContain('embed-save-modal');
  });

  it('replies expired when the save button draft is gone', async () => {
    const reply = vi.fn(async (_message: OutgoingMessage) => undefined);
    await runComponent(
      component('embed-save'),
      { showModal: vi.fn(), reply, user: { id: USER_ID } },
      [USER_ID, 'missing-pending'],
      ctx,
    );
    expect(reply.mock.calls[0]?.[0]).toMatchObject({
      content: realT('embed.expired'),
      ephemeral: true,
    });
  });

  it('saves a draft via setConfig and preserves {user} template tokens', async () => {
    const pendingId = await storeDraft({ title: 'Hi {user}', description: '{server}' });
    const reply = vi.fn(async (_message: OutgoingMessage) => undefined);
    await runComponent(
      component('embed-save-modal'),
      {
        fields: { getTextInputValue: () => 'Welcome' },
        reply,
        user: { id: USER_ID },
      },
      [USER_ID, pendingId],
      ctx,
    );

    expect(setConfig).toHaveBeenCalledTimes(1);
    const patch = setConfig.mock.calls[0]?.[1] as Partial<UtilityConfig>;
    expect(patch.savedEmbeds).toEqual([
      expect.objectContaining({ name: 'welcome', title: 'Hi {user}', description: '{server}' }),
    ]);
    const message = reply.mock.calls[0]?.[0];
    expect(message?.ephemeral).toBe(true);
    expect(message?.embeds?.[0]?.data.description).toContain('Saved embed `welcome`');
  });

  it('updates an existing name', async () => {
    savedEmbeds = [validEmbed({ name: 'welcome', title: 'Old' })];
    const pendingId = await storeDraft({ title: 'New title' });
    const reply = vi.fn(async (_message: OutgoingMessage) => undefined);
    await runComponent(
      component('embed-save-modal'),
      {
        fields: { getTextInputValue: () => 'welcome' },
        reply,
        user: { id: USER_ID },
      },
      [USER_ID, pendingId],
      ctx,
    );
    const patch = setConfig.mock.calls[0]?.[1] as Partial<UtilityConfig>;
    expect(patch.savedEmbeds).toHaveLength(1);
    expect(patch.savedEmbeds?.[0]?.title).toBe('New title');
    expect(reply.mock.calls[0]?.[0]?.embeds?.[0]?.data.description).toContain(
      'Updated saved embed `welcome`',
    );
  });

  it('rejects a bad name', async () => {
    const pendingId = await storeDraft({ title: 'Hi' });
    const reply = vi.fn(async (_message: OutgoingMessage) => undefined);
    await runComponent(
      component('embed-save-modal'),
      {
        fields: { getTextInputValue: () => 'Nope!' },
        reply,
        user: { id: USER_ID },
      },
      [USER_ID, pendingId],
      ctx,
    );
    expect(setConfig).not.toHaveBeenCalled();
    expect(reply.mock.calls[0]?.[0]?.embeds?.[0]?.data.description).toContain(realT('embed.badName'));
  });

  it('rejects saving past the limit', async () => {
    savedEmbeds = filledList(SAVED_EMBED_MAX);
    const pendingId = await storeDraft({ title: 'Hi' });
    const reply = vi.fn(async (_message: OutgoingMessage) => undefined);
    await runComponent(
      component('embed-save-modal'),
      {
        fields: { getTextInputValue: () => 'brand-new' },
        reply,
        user: { id: USER_ID },
      },
      [USER_ID, pendingId],
      ctx,
    );
    expect(setConfig).not.toHaveBeenCalled();
    expect(reply.mock.calls[0]?.[0]?.embeds?.[0]?.data.description).toContain(
      realT('embed.limit', { max: SAVED_EMBED_MAX }),
    );
  });

  it('replies expired when the save modal draft is gone', async () => {
    const reply = vi.fn(async (_message: OutgoingMessage) => undefined);
    await runComponent(
      component('embed-save-modal'),
      {
        fields: { getTextInputValue: () => 'welcome' },
        reply,
        user: { id: USER_ID },
      },
      [USER_ID, 'expired-id'],
      ctx,
    );
    expect(setConfig).not.toHaveBeenCalled();
    expect(reply.mock.calls[0]?.[0]).toMatchObject({
      content: realT('embed.expired'),
      ephemeral: true,
    });
  });
});

function commandContext(opts: {
  sub: string;
  name?: string;
  config: UtilityConfig;
  ctx: PluginContext;
  staffLevel?: CommandContext['staffLevel'];
}): { c: CommandContext; replies: OutgoingMessage[]; setConfig: ReturnType<typeof vi.fn> } {
  const replies: OutgoingMessage[] = [];
  const interaction = {
    user: { id: USER_ID, username: 'Ada', tag: 'Ada#1000' },
    guild: { name: 'Northwind', memberCount: 42 },
    options: {
      getSubcommand: () => opts.sub,
      getString: (name: string) => (name === 'name' ? (opts.name ?? null) : null),
    },
    reply: vi.fn(async (payload: OutgoingMessage) => {
      replies.push(payload);
    }),
    showModal: vi.fn(async () => undefined),
  };

  const c: CommandContext = {
    interaction: interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx: opts.ctx,
    guildId: GUILD_ID,
    staffLevel: opts.staffLevel ?? 'helper',
    locale: 'en-US' as never,
    t: realT,
    config: async <T>() => opts.config as T,
  };
  return { c, replies, setConfig: opts.ctx.setConfig as unknown as ReturnType<typeof vi.fn> };
}

describe('/embed list, load, delete, and autocomplete', () => {
  it('lists an empty saved-embed collection', async () => {
    const { ctx } = createTestContext({ config: utilityConfig() });
    const { c, replies } = commandContext({ sub: 'list', config: utilityConfig(), ctx });
    await embedCommand.execute(c);
    expect(replies[0]?.ephemeral).toBe(true);
    expect(replies[0]?.embeds?.[0]?.data.title).toBe('Saved embeds (0)');
    expect(replies[0]?.embeds?.[0]?.data.description).toBe(realT('embed.listEmpty'));
  });

  it('lists populated saved embeds with name and preview', async () => {
    const config = utilityConfig({
      savedEmbeds: [
        validEmbed({ name: 'welcome', title: 'Hello there' }),
        validEmbed({ name: 'rules', title: undefined, description: 'Read the rules' }),
      ],
    });
    const { ctx } = createTestContext({ config });
    const { c, replies } = commandContext({ sub: 'list', config, ctx });
    await embedCommand.execute(c);
    expect(replies[0]?.embeds?.[0]?.data.title).toBe('Saved embeds (2)');
    const body = replies[0]?.embeds?.[0]?.data.description ?? '';
    expect(body).toContain('`welcome`');
    expect(body).toContain('Hello there');
    expect(body).toContain('`rules`');
    expect(body).toContain('Read the rules');
  });

  it('loads a saved embed into the live preview and keeps raw {user} tokens pending', async () => {
    const config = utilityConfig({
      savedEmbeds: [validEmbed({ name: 'welcome', title: 'Hi {user}', description: 'Body' })],
    });
    const { ctx } = createTestContext({ config });
    const { c, replies } = commandContext({ sub: 'load', name: 'Welcome', config, ctx });
    await embedCommand.execute(c);

    const message = replies[0];
    expect(message?.ephemeral).toBe(true);
    expect(message?.embeds?.[0]?.data.title).toBe('Hi Ada');
    const rows = message?.components?.map((row) => row.toJSON().components) ?? [];
    const labels = rows.flatMap((components) => components.map((item) => item.label).filter(Boolean));
    expect(labels).toEqual(expect.arrayContaining(['Edit', 'Import JSON', 'Save']));
    expect(rows[0]?.[0]?.custom_id).toContain('embed-channel');

    const pendingId = parseCustomId(rows[0]?.[0]?.custom_id ?? '').args[1] ?? '';
    const stored = await new PendingStore(ctx.redis).peek<EmbedBuilderPayload>(pendingId);
    expect(stored?.title).toBe('Hi {user}');
  });

  it('replies notFound when load misses', async () => {
    const { ctx } = createTestContext({ config: utilityConfig() });
    const { c, replies } = commandContext({
      sub: 'load',
      name: ' Missing ',
      config: utilityConfig(),
      ctx,
    });
    await embedCommand.execute(c);
    expect(replies[0]?.embeds?.[0]?.data.description).toContain(realT('embed.notFound', { name: 'missing' }));
  });

  it('deletes a saved embed via setConfig', async () => {
    const config = utilityConfig({
      savedEmbeds: [validEmbed({ name: 'welcome' }), validEmbed({ name: 'rules', title: 'Rules' })],
    });
    const setConfig = vi.fn(async (_guildId: string, _patch: Partial<UtilityConfig>) => config);
    const { ctx } = createTestContext({
      config,
      overrides: { setConfig: setConfig as unknown as PluginContext['setConfig'] },
    });
    const { c, replies } = commandContext({ sub: 'delete', name: 'Welcome', config, ctx });
    await embedCommand.execute(c);
    expect(setConfig).toHaveBeenCalledTimes(1);
    expect(setConfig.mock.calls[0]?.[1]).toEqual({
      savedEmbeds: [expect.objectContaining({ name: 'rules' })],
    });
    expect(replies[0]?.embeds?.[0]?.data.description).toContain(realT('embed.deleted', { name: 'welcome' }));
  });

  it('replies notFound when delete misses', async () => {
    const setConfig = vi.fn(async (_guildId: string, _patch: Partial<UtilityConfig>) => utilityConfig());
    const { ctx } = createTestContext({
      config: utilityConfig(),
      overrides: { setConfig: setConfig as unknown as PluginContext['setConfig'] },
    });
    const { c, replies } = commandContext({
      sub: 'delete',
      name: 'gone',
      config: utilityConfig(),
      ctx,
    });
    await embedCommand.execute(c);
    expect(setConfig).not.toHaveBeenCalled();
    expect(replies[0]?.embeds?.[0]?.data.description).toContain(realT('embed.notFound', { name: 'gone' }));
  });

  it('filters autocomplete choices by name or title', async () => {
    const config = utilityConfig({
      savedEmbeds: [
        validEmbed({ name: 'welcome', title: 'Hello crew' }),
        validEmbed({ name: 'rules', title: 'Server rules' }),
        validEmbed({ name: 'faq', title: 'Questions' }),
      ],
    });
    const respond = vi.fn(async (_choices: { name: string; value: string }[]) => undefined);
    const { ctx } = createTestContext({ config });
    const c: AutocompleteContext = {
      interaction: {
        options: { getFocused: () => ({ name: 'name', value: 'RULE' }) },
        respond,
      } as unknown as AutocompleteInteraction<'cached'>,
      ctx,
      guildId: GUILD_ID,
      staffLevel: 'helper',
      locale: 'en-US' as never,
      t: realT,
      config: async <T>() => config as T,
    };
    await embedCommand.autocomplete?.(c);
    expect(respond).toHaveBeenCalledWith([{ name: 'rules', value: 'rules' }]);

    respond.mockClear();
    (c.interaction.options.getFocused as unknown as () => { name: string; value: string }) = () => ({
      name: 'name',
      value: 'hello',
    });
    await embedCommand.autocomplete?.(c);
    expect(respond).toHaveBeenCalledWith([{ name: 'welcome', value: 'welcome' }]);
  });
});
