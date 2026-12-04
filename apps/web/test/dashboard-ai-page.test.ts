import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { AiSettingsDto, AiUsageSummaryDto } from '@pavisie/types/ai';
import { aiQueryKeys } from '../src/lib/dashboard/ai-queries';
import { queryKeys } from '../src/lib/dashboard/queries';

vi.mock('next/navigation', () => ({
  useParams: () => ({ guildId: 'g1' }),
}));

import AiPage from '../src/app/dashboard/[guildId]/ai/page';

const GUILD = 'g1';
const SETTINGS_ERROR = 'settings failed';
const USAGE_ERROR = 'usage failed';
const PLUGINS_ERROR = 'plugins failed';

const settingsFixture: AiSettingsDto = {
  guildId: GUILD,
  provider: 'openai',
  model: 'gpt-4.1-mini',
  baseUrl: null,
  hasKey: true,
  allowEnvKeys: false,
  allowedChannelIds: [],
  userCooldownSeconds: 10,
  dailyTokenBudget: 100000,
  perUserDailyTokenBudget: 10000,
  chat: {
    enabled: true,
    channelIds: [],
    persona: null,
    historyMessages: 4,
    maxReplyChars: 1000,
  },
};

const usageFixture: AiUsageSummaryDto = {
  guildId: GUILD,
  rangeDays: 30,
  totalRequests: 0,
  totalPromptTokens: 0,
  totalCompletionTokens: 0,
  dailyTokenBudget: 100000,
  perUserDailyTokenBudget: 10000,
  daily: [],
  topCommands: [],
};

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

function setQueryError(client: QueryClient, queryKey: readonly unknown[], error: Error): void {
  client.getQueryCache().build(client, { queryKey }).setState({
    status: 'error',
    fetchStatus: 'idle',
    data: undefined,
    error,
    errorUpdateCount: 1,
    errorUpdatedAt: Date.now(),
    fetchFailureCount: 1,
    fetchFailureReason: error,
  });
}

function setQueryPending(client: QueryClient, queryKey: readonly unknown[]): void {
  client.getQueryCache().build(client, { queryKey }).setState({
    status: 'pending',
    fetchStatus: 'fetching',
    data: undefined,
  });
}

function renderPage(setup?: (client: QueryClient) => void): string {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        retryOnMount: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        staleTime: Infinity,
      },
    },
  });
  client.setQueryData(queryKeys.plugins(GUILD), []);
  client.setQueryData(queryKeys.discordChannels(GUILD), []);
  setup?.(client);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(AiPage)));
}

describe('AI page error states', () => {
  it('shows the settings error once when settings fail, and does not mount MentionChatForm', () => {
    const html = renderPage((client) => {
      setQueryError(client, aiQueryKeys.settings(GUILD), new Error(SETTINGS_ERROR));
      client.setQueryData(aiQueryKeys.usage(GUILD, 30), usageFixture);
    });
    expect(count(html, 'Something went wrong')).toBe(1);
    expect(count(html, SETTINGS_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(1);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain(USAGE_ERROR);
    expect(html).not.toContain('Enable mention chat');
    expect(html).not.toContain('Environment-key fallback');
    expect(html).toContain('Mention chat');
    expect(html).toContain('The bot only replies when @mentioned in these channels');
  });

  it('shows only the usage ErrorState when usage fails and settings loaded', () => {
    const html = renderPage((client) => {
      client.setQueryData(aiQueryKeys.settings(GUILD), settingsFixture);
      setQueryError(client, aiQueryKeys.usage(GUILD, 30), new Error(USAGE_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(1);
    expect(count(html, USAGE_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(1);
    expect(html).not.toContain(SETTINGS_ERROR);
    expect(html).toContain('Enable mention chat');
    expect(html).toContain('Environment-key fallback');
    expect(html).toContain('role="alert"');
  });

  it('shows two ErrorStates, not three, when settings and usage both fail', () => {
    const html = renderPage((client) => {
      setQueryError(client, aiQueryKeys.settings(GUILD), new Error(SETTINGS_ERROR));
      setQueryError(client, aiQueryKeys.usage(GUILD, 30), new Error(USAGE_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(2);
    expect(count(html, SETTINGS_ERROR)).toBe(1);
    expect(count(html, USAGE_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(2);
    expect(html).not.toContain('Enable mention chat');
    expect(html).not.toContain('Environment-key fallback');
  });

  it('does not render ErrorState while settings and usage are loading', () => {
    const html = renderPage((client) => {
      setQueryPending(client, aiQueryKeys.settings(GUILD));
      setQueryPending(client, aiQueryKeys.usage(GUILD, 30));
    });
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
    expect(html).not.toContain(SETTINGS_ERROR);
    expect(html).not.toContain(USAGE_ERROR);
    expect(html).not.toContain('Enable mention chat');
  });

  it('does not render ErrorState when settings and usage succeed', () => {
    const html = renderPage((client) => {
      client.setQueryData(aiQueryKeys.settings(GUILD), settingsFixture);
      client.setQueryData(aiQueryKeys.usage(GUILD, 30), usageFixture);
    });
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
    expect(html).toContain('Enable mention chat');
    expect(html).toContain('Environment-key fallback');
  });

  it('shows only the plugins ErrorState when plugins fail and settings and usage loaded', () => {
    const html = renderPage((client) => {
      setQueryError(client, queryKeys.plugins(GUILD), new Error(PLUGINS_ERROR));
      client.setQueryData(aiQueryKeys.settings(GUILD), settingsFixture);
      client.setQueryData(aiQueryKeys.usage(GUILD, 30), usageFixture);
    });
    expect(count(html, 'Something went wrong')).toBe(1);
    expect(count(html, PLUGINS_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(1);
    expect(html).not.toContain(SETTINGS_ERROR);
    expect(html).not.toContain(USAGE_ERROR);
    expect(html).not.toContain('Toggle AI assistant');
    expect(html).toContain('Enable mention chat');
    expect(html).toContain('Environment-key fallback');
    expect(html).toContain('role="alert"');
  });

  it('shows three ErrorStates, not four, when plugins, settings, and usage all fail', () => {
    const html = renderPage((client) => {
      setQueryError(client, queryKeys.plugins(GUILD), new Error(PLUGINS_ERROR));
      setQueryError(client, aiQueryKeys.settings(GUILD), new Error(SETTINGS_ERROR));
      setQueryError(client, aiQueryKeys.usage(GUILD, 30), new Error(USAGE_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(3);
    expect(count(html, PLUGINS_ERROR)).toBe(1);
    expect(count(html, SETTINGS_ERROR)).toBe(1);
    expect(count(html, USAGE_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(3);
    expect(html).not.toContain('Toggle AI assistant');
    expect(html).not.toContain('Enable mention chat');
    expect(html).not.toContain('Environment-key fallback');
  });

  it('does not render ErrorState or the toggle while plugins are loading and settings and usage succeed', () => {
    const html = renderPage((client) => {
      setQueryPending(client, queryKeys.plugins(GUILD));
      client.setQueryData(aiQueryKeys.settings(GUILD), settingsFixture);
      client.setQueryData(aiQueryKeys.usage(GUILD, 30), usageFixture);
    });
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
    expect(html).not.toContain(PLUGINS_ERROR);
    expect(html).not.toContain('Toggle AI assistant');
    expect(html).toContain('Enable mention chat');
    expect(html).toContain('Environment-key fallback');
  });
});
