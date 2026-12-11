import { describe, expect, it, vi } from 'vitest';
import type { ChatInputCommandInteraction } from 'discord.js';
import { registerPluginLocales, type CommandContext } from '../../sdk';
import { createTestContext } from '../../sdk/testing';
import { configSchema } from '../manifest';
import { command as suggestCommand } from '../commands/suggest';
import en from '../locales/en.json';

/** Real catalog: English plus a test-only server locale and a distinct invoking-user locale. */
const communityT = registerPluginLocales('community', {
  en,
  fr: {
    suggestions: { embedTitle: 'Proposition #{number}' },
    suggest: { submitted: 'Proposition #{number} envoyée dans {channel}. Merci !' },
  },
  xx: {
    suggestions: {
      embedTitle: 'Sugerencia #{number}',
      embedAuthor: 'Autor',
      embedStatus: 'Estado',
      embedVotesName: 'Votos',
      statusPending: '🕗 Pendiente',
      statusApproved: '✅ Aprobada',
      statusDenied: '❌ Denegada',
      statusImplemented: '🚀 Implementada',
      statusConsidering: '🤔 En estudio',
    },
  },
});

/** Bound the way the command router binds `c.t`: the invoking user's locale, with no locale override. */
const userT: CommandContext['t'] = (key, vars) => communityT(key, vars, 'fr');

interface PostedEmbed {
  data: {
    title?: string | null;
    description?: string | null;
    fields?: { name: string; value: string }[];
  };
}

const USER_REPLY = '✅ Proposition #12 envoyée dans <#ch1>. Merci !';

function harness(guildLocale: string) {
  const startThread = vi.fn(async () => ({ id: 'thread-1' }));
  const send = vi.fn(async (_payload: { embeds: PostedEmbed[] }) => ({
    id: 'msg-1',
    thread: null,
    startThread,
  }));
  const reply = vi.fn(async (_payload: { ephemeral?: boolean; embeds: PostedEmbed[] }) => undefined);
  const channel = {
    id: 'ch1',
    type: 0,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send,
    messages: { delete: vi.fn(async () => undefined) },
  };
  const guild = {
    id: 'guild-1',
    channels: { fetch: async (id: string) => (id === 'ch1' ? channel : null) },
    members: { me: { id: 'bot' } },
  };
  const config = configSchema.parse({ suggestions: { channelId: 'ch1', threads: true } });
  const { ctx } = createTestContext({
    config,
    prismaOverrides: {
      suggestion: {
        aggregate: async () => ({ _max: { number: 11 } }),
        create: async () => ({
          id: 's1',
          guildId: 'guild-1',
          number: 12,
          authorId: 'user-1',
          channelId: 'ch1',
          messageId: null,
          content: 'add cats',
          status: 'PENDING',
          staffNote: null,
          threadId: null,
          upvotes: 0,
          downvotes: 0,
          deletedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        }),
        update: async () => ({}),
      },
    },
    overrides: { t: communityT },
  });
  const interaction = {
    user: { id: 'user-1' },
    guild,
    locale: 'fr-FR',
    guildLocale,
    options: {
      getString: (name: string) => (name === 'text' ? 'add cats' : null),
    },
    reply,
  };
  const c: CommandContext = {
    interaction: interaction as unknown as ChatInputCommandInteraction<'cached'>,
    ctx,
    guildId: 'guild-1',
    staffLevel: 'admin',
    locale: 'fr-FR' as never,
    t: userT,
    config: async <T>() => config as T,
  };
  return { c, startThread, send, reply };
}

describe('suggestion thread names', () => {
  it('names the thread and embed from the English catalog when the server locale is en-US', async () => {
    const { c, startThread, send, reply } = harness('en-US');
    await suggestCommand.execute(c);
    expect(communityT('suggestions.embedTitle', { number: 12 }, 'en')).toBe('Suggestion #12');
    expect(startThread).toHaveBeenCalledWith({ name: 'Suggestion #12', autoArchiveDuration: 1440 });

    const embed = send.mock.calls[0][0].embeds[0];
    expect(embed.data.title).toBe('Suggestion #12');
    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Author', 'Status', 'Votes']);
    expect(embed.data.fields?.map((field) => field.value)).toEqual(['<@user-1>', '🕗 Pending', '👍 0 · 👎 0']);
    expect(reply.mock.calls[0][0]).toMatchObject({ ephemeral: true });
    expect(reply.mock.calls[0][0].embeds[0].data.description).toBe(USER_REPLY);
  });

  it('renders the embed and thread in the server locale, not the invoking user locale', async () => {
    const { c, startThread, send, reply } = harness('xx-ES');
    await suggestCommand.execute(c);
    expect(userT('suggestions.embedTitle', { number: 12 })).toBe('Proposition #12');
    expect(startThread).toHaveBeenCalledWith({ name: 'Sugerencia #12', autoArchiveDuration: 1440 });

    const embed = send.mock.calls[0][0].embeds[0];
    expect(embed.data.title).toBe('Sugerencia #12');
    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Autor', 'Estado', 'Votos']);
    expect(embed.data.fields?.[1]?.value).toBe('🕗 Pendiente');
    expect(reply.mock.calls[0][0]).toMatchObject({ ephemeral: true });
    expect(reply.mock.calls[0][0].embeds[0].data.description).toBe(USER_REPLY);
  });
});
