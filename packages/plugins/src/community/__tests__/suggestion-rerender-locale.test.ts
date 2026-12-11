import { describe, expect, it, vi } from 'vitest';
import type { Suggestion } from '@pavisie/database';
import { createTestContext } from '../../sdk/testing';
import { registerPluginLocales, type PluginContext } from '../../sdk';
import { syncSuggestionMessage } from '../actions';
import en from '../locales/en.json';

/** Real English catalog, plus a test-only locale for the public suggestion embed. */
const communityT = registerPluginLocales('community', {
  en,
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

interface PostedEmbed {
  data: {
    title?: string | null;
    fields?: { name: string; value: string }[];
  };
}

const suggestion = {
  id: 's1',
  guildId: 'guild-1',
  number: 12,
  authorId: 'user-1',
  channelId: 'ch1',
  messageId: 'msg1',
  content: 'add cats',
  status: 'PENDING',
  staffNote: null,
  threadId: null,
  upvotes: 4,
  downvotes: 1,
  deletedAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
} as Suggestion;

/**
 * Opens the suggestions channel the way `syncSuggestionMessage` does. `attachGuild` controls whether the
 * channel carries a guild (and therefore a `preferredLocale`) when the embed is re-rendered.
 */
function harness(preferredLocale: string | null) {
  const edit = vi.fn(async (_payload: { embeds: PostedEmbed[] }) => undefined);
  const channel: {
    id: string;
    type: number;
    isTextBased: () => boolean;
    permissionsFor: () => { has: () => boolean };
    messages: { fetch: () => Promise<{ edit: typeof edit }> };
    guild?: { preferredLocale: string };
  } = {
    id: 'ch1',
    type: 0,
    isTextBased: () => true,
    permissionsFor: () => ({ has: () => true }),
    messages: { fetch: async () => ({ edit }) },
  };
  const guild = {
    id: 'guild-1',
    preferredLocale: preferredLocale ?? 'en-US',
    members: { me: { id: 'bot' } },
    channels: { fetch: async () => channel },
  };
  if (preferredLocale !== null) channel.guild = guild;

  const base = createTestContext({ overrides: { t: communityT } });
  const ctx: PluginContext = {
    ...base.ctx,
    client: {
      guilds: { fetch: async () => guild },
    } as unknown as PluginContext['client'],
  };
  return { ctx, edit };
}

function editedEmbed(edit: ReturnType<typeof harness>['edit']): PostedEmbed {
  return edit.mock.calls[0][0].embeds[0];
}

describe('suggestion re-render locale', () => {
  it('edits the embed in the guild preferred locale', async () => {
    const { ctx, edit } = harness('xx-ES');
    await syncSuggestionMessage(ctx, suggestion);

    const embed = editedEmbed(edit);
    expect(embed.data.title).toBe('Sugerencia #12');
    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Autor', 'Estado', 'Votos']);
    expect(embed.data.fields?.[1]?.value).toBe('🕗 Pendiente');
    expect(communityT('suggestions.embedVotes', { up: 4, down: 1 }, 'en')).toBe('👍 4 · 👎 1');
    expect(embed.data.fields?.[2]?.value).toBe('👍 4 · 👎 1');
  });

  it('keeps the English embed when the server locale is en-US', async () => {
    const { ctx, edit } = harness('en-US');
    await syncSuggestionMessage(ctx, suggestion);

    const embed = editedEmbed(edit);
    expect(communityT('suggestions.embedTitle', { number: 12 }, 'en')).toBe('Suggestion #12');
    expect(embed.data.title).toBe('Suggestion #12');
    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Author', 'Status', 'Votes']);
    expect(embed.data.fields?.map((field) => field.value)).toEqual([
      '<@user-1>',
      '🕗 Pending',
      '👍 4 · 👎 1',
    ]);
  });

  it('falls back to the English embed when the channel has no guild', async () => {
    const { ctx, edit } = harness(null);
    await syncSuggestionMessage(ctx, suggestion);

    const embed = editedEmbed(edit);
    expect(embed.data.title).toBe('Suggestion #12');
    expect(embed.data.fields?.map((field) => field.name)).toEqual(['Author', 'Status', 'Votes']);
    expect(embed.data.fields?.[1]?.value).toBe('🕗 Pending');
    expect(embed.data.fields?.[2]?.value).toBe('👍 4 · 👎 1');
  });
});
