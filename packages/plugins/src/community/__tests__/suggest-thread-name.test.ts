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
  fr: { suggestions: { embedTitle: 'Proposition #{number}' } },
  xx: { suggestions: { embedTitle: 'Sugerencia #{number}' } },
});

/** Bound the way the command router binds `c.t`: the invoking user's locale, with no locale override. */
const userT: CommandContext['t'] = (key, vars) => communityT(key, vars, 'fr');

function harness(guildLocale: string) {
  const startThread = vi.fn(async () => ({ id: 'thread-1' }));
  const channel = {
    id: 'ch1',
    type: 0,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    send: vi.fn(async () => ({ id: 'msg-1', thread: null, startThread })),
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
    reply: vi.fn(async () => undefined),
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
  return { c, startThread };
}

describe('suggestion thread names', () => {
  it('names the thread from the English catalog when the server locale is en-US', async () => {
    const { c, startThread } = harness('en-US');
    await suggestCommand.execute(c);
    expect(communityT('suggestions.embedTitle', { number: 12 }, 'en')).toBe('Suggestion #12');
    expect(startThread).toHaveBeenCalledWith({ name: 'Suggestion #12', autoArchiveDuration: 1440 });
  });

  it('names the thread in the server locale, not the invoking user locale', async () => {
    const { c, startThread } = harness('xx-ES');
    await suggestCommand.execute(c);
    expect(userT('suggestions.embedTitle', { number: 12 })).toBe('Proposition #12');
    expect(startThread).toHaveBeenCalledWith({ name: 'Sugerencia #12', autoArchiveDuration: 1440 });
  });
});
