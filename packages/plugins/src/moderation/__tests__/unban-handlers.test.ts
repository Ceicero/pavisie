import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ButtonInteraction, ChatInputCommandInteraction, EmbedBuilder } from 'discord.js';
import { PermissionsBitField } from 'discord.js';
import { redisKey } from '@pavisie/core';
import type { CommandContext, ComponentContext, PluginContext } from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import { command as modCommand } from '../commands/mod';
import { appealComponents } from '../components/appeal';
import { ModerationServiceImpl, UNBAN_RECORD_PENDING } from '../service';
import { GUILD_ID, createCasePrisma } from './fakes';

const MODERATOR_ID = '555555555555555555';
const TARGET_ID = '666666666666666666';
const LEASE_KEY = redisKey('moderation', 'ban-lease', GUILD_ID, TARGET_ID);

const appealUnbanHandler = appealComponents.find((h) => h.action === 'appeal-unban')!;

interface Payload {
  embeds?: EmbedBuilder[];
  content?: string;
  components?: unknown[];
  ephemeral?: boolean;
}

/** Records the order of interaction acknowledgements and Discord ban removals. */
function buildWorld() {
  const events: string[] = [];
  const { prisma } = createCasePrisma();
  const guild = {
    id: GUILD_ID,
    name: 'Test Guild',
    members: { me: { id: 'bot', permissions: new PermissionsBitField(PermissionsBitField.All) } },
    bans: {
      remove: vi.fn(async () => {
        events.push('bans.remove');
      }),
    },
  };
  const client = {
    user: { id: 'bot' },
    guilds: { fetch: async () => guild, cache: new Map([[GUILD_ID, guild]]) },
    users: { fetch: async () => Promise.reject(new Error('unknown user')) },
  } as unknown as PluginContext['client'];

  const { ctx, services } = createTestContext({ config: {}, overrides: { prisma, client } as never });
  services.register('moderation', new ModerationServiceImpl(ctx) as never);
  return { ctx, guild, events };
}

/**
 * Enforces discord.js acknowledgement rules: reply/deferReply/update/deferUpdate after an acknowledgement throw,
 * editReply/followUp before one throws.
 */
function ackState(events: string[]) {
  const state = { replied: false, deferred: false };
  const assertFresh = (): void => {
    if (state.replied || state.deferred) throw new Error('InteractionAlreadyReplied');
  };
  const assertAcked = (): void => {
    if (!state.replied && !state.deferred) throw new Error('InteractionNotReplied');
  };
  return { state, assertFresh, assertAcked, events };
}

function fakeUnbanCommandInteraction(events: string[]) {
  const { state, assertFresh, assertAcked } = ackState(events);
  const replies: Payload[] = [];
  const edits: Payload[] = [];
  const interaction = {
    user: { id: MODERATOR_ID },
    guild: undefined as unknown,
    get replied() {
      return state.replied;
    },
    get deferred() {
      return state.deferred;
    },
    options: {
      getSubcommandGroup: () => null,
      getSubcommand: () => 'unban',
      getString: (name: string) => (name === 'user-id' ? TARGET_ID : null),
    },
    reply: vi.fn(async (payload: Payload) => {
      assertFresh();
      state.replied = true;
      events.push('reply');
      replies.push(payload);
    }),
    deferReply: vi.fn(async (_opts?: Payload) => {
      assertFresh();
      state.deferred = true;
      events.push('deferReply');
    }),
    editReply: vi.fn(async (payload: Payload) => {
      assertAcked();
      events.push('editReply');
      edits.push(payload);
    }),
    followUp: vi.fn(async () => {
      assertAcked();
    }),
  };
  return { interaction, replies, edits };
}

function fakeAppealButton(events: string[]) {
  const { state, assertFresh, assertAcked } = ackState(events);
  const updates: Payload[] = [];
  const edits: Payload[] = [];
  const interaction = {
    isButton: () => true,
    user: { id: MODERATOR_ID },
    message: { content: 'Appeal from <@666666666666666666>' },
    get replied() {
      return state.replied;
    },
    get deferred() {
      return state.deferred;
    },
    update: vi.fn(async (payload: Payload) => {
      assertFresh();
      state.replied = true;
      events.push('update');
      updates.push(payload);
    }),
    deferUpdate: vi.fn(async () => {
      assertFresh();
      state.deferred = true;
      events.push('deferUpdate');
    }),
    editReply: vi.fn(async (payload: Payload) => {
      assertAcked();
      events.push('editReply');
      edits.push(payload);
    }),
  };
  return { interaction, updates, edits };
}

function buildCommand() {
  const world = buildWorld();
  const fake = fakeUnbanCommandInteraction(world.events);
  fake.interaction.guild = world.guild;
  const c: CommandContext = {
    interaction: fake.interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx: world.ctx,
    guildId: GUILD_ID,
    staffLevel: 'moderator',
    locale: 'en-US' as never,
    t: (key: string) => key,
    config: async <T>() => ({}) as T,
  };
  return { ...world, ...fake, c };
}

beforeEach(async () => {
  // ioredis-mock shares one in-memory server across instances in the process.
  await createTestContext().redis.flushall();
});

describe('/mod unban acknowledgement', () => {
  it('defers (ephemeral) before removing the Discord ban and delivers the case via editReply', async () => {
    const { c, interaction, replies, edits, events, guild } = buildCommand();

    await modCommand.execute(c);

    expect(interaction.deferReply).toHaveBeenCalledWith({ ephemeral: true });
    expect(guild.bans.remove).toHaveBeenCalledTimes(1);
    expect(events.indexOf('deferReply')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('deferReply')).toBeLessThan(events.indexOf('bans.remove'));
    expect(replies).toHaveLength(0);
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(edits).toHaveLength(1);
    expect(edits[0]?.embeds).toHaveLength(1);
  });

  it('rejects with ban_lease_busy after deferring when the member lease stays busy', async () => {
    const { c, interaction, guild } = buildCommand();
    await c.ctx.redis.set(LEASE_KEY, 'someone-else', 'PX', 15_000);

    await expect(modCommand.execute(c)).rejects.toMatchObject({ code: 'ban_lease_busy' });

    // The router can only followUp (not reply) once the interaction is acknowledged.
    expect(interaction.deferred).toBe(true);
    expect(interaction.deferReply).toHaveBeenCalledTimes(1);
    await expect(interaction.followUp()).resolves.toBeUndefined();
    expect(guild.bans.remove).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(await c.ctx.redis.get(LEASE_KEY)).toBe('someone-else');
  }, 10_000);
});

describe('appeal-unban button acknowledgement', () => {
  it('defers the update before removing the ban, then edits the message with no components', async () => {
    const world = buildWorld();
    const { interaction, updates, edits } = fakeAppealButton(world.events);
    (world.ctx.prisma as unknown as { moderationAppeal: unknown }).moderationAppeal = {
      findUnique: async () => ({ id: 'appeal-1', guildId: GUILD_ID, userId: TARGET_ID }),
    };
    const c: ComponentContext<ButtonInteraction<'cached'>> = {
      interaction: interaction as unknown as ButtonInteraction<'cached'>,
      ctx: world.ctx,
      guildId: GUILD_ID,
      staffLevel: 'moderator',
      locale: 'en-US' as never,
      t: (key: string) => key,
      config: async <T>() => ({}) as T,
      args: ['appeal-1'],
    };

    await appealUnbanHandler.handler(c as never);

    expect(world.guild.bans.remove).toHaveBeenCalledTimes(1);
    expect(world.events.indexOf('deferUpdate')).toBeGreaterThanOrEqual(0);
    expect(world.events.indexOf('deferUpdate')).toBeLessThan(world.events.indexOf('bans.remove'));
    expect(updates).toHaveLength(0);
    expect(interaction.update).not.toHaveBeenCalled();
    expect(edits).toHaveLength(1);
    expect(edits[0]?.components).toEqual([]);
    expect(edits[0]?.content).toContain('Unbanned by');
  });

  it('still removes the button when the ban was lifted but its case could not be saved yet', async () => {
    const world = buildWorld();
    const { interaction, edits } = fakeAppealButton(world.events);
    const prisma = world.ctx.prisma as unknown as Record<string, unknown>;
    prisma.moderationAppeal = {
      findUnique: async () => ({ id: 'appeal-1', guildId: GUILD_ID, userId: TARGET_ID }),
    };
    prisma.$transaction = async () => {
      throw new Error('database unavailable');
    };
    const c = {
      interaction,
      ctx: world.ctx,
      guildId: GUILD_ID,
      staffLevel: 'moderator',
      t: (key: string) => key,
      args: ['appeal-1'],
    };

    await expect(appealUnbanHandler.handler(c as never)).rejects.toMatchObject({
      code: UNBAN_RECORD_PENDING,
    });

    expect(edits).toHaveLength(1);
    expect(edits[0]?.components).toEqual([]);
    expect(edits[0]?.content).toContain('Unbanned by');
  });
});
