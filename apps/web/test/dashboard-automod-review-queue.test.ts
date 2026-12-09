import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { AutomodEventDto, AutomodRuleDto } from '@pavisie/types';
import { automodQueryKeys } from '../src/lib/dashboard/automod-queries';

vi.mock('next/navigation', () => ({
  useParams: () => ({ guildId: 'g1' }),
}));

import { ReviewQueueTab } from '../src/components/dashboard/automod/review-queue-tab';

const GUILD = 'g1';
const RULES_ERROR = 'rules failed';
const EVENTS_ERROR = 'events failed';
const RULE_NAME = 'Spam link rule';
const ACTION = 'DELETE_MESSAGE';

const RULES_KEY = automodQueryKeys.rules(GUILD);
const EVENTS_KEY = automodQueryKeys.events(GUILD, { reviewStatus: 'PENDING', limit: 50 });

const ruleFixture: AutomodRuleDto = {
  id: 'rule-1',
  guildId: GUILD,
  name: RULE_NAME,
  type: 'links',
  enabled: true,
  dryRun: false,
  action: ACTION,
  config: {},
  exemptRoleIds: [],
  exemptChannelIds: [],
  exemptUserIds: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
};

const eventFixture: AutomodEventDto = {
  id: 'event-1',
  guildId: GUILD,
  ruleId: 'rule-1',
  userId: 'user-1',
  channelId: 'chan-1',
  action: ACTION,
  dryRun: false,
  reviewStatus: 'PENDING',
  details: {},
  createdAt: '2026-01-01T00:00:00.000Z',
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

function renderTab(setup: (client: QueryClient) => void): string {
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
  setup(client);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(ReviewQueueTab)),
  );
}

describe('automod review queue rules error', () => {
  it('shows one alert above the table, with the action-name fallback, when rules fail and events load', () => {
    const html = renderTab((client) => {
      setQueryError(client, RULES_KEY, new Error(RULES_ERROR));
      client.setQueryData(EVENTS_KEY, { items: [eventFixture], nextCursor: null });
    });
    expect(count(html, 'role="alert"')).toBe(1);
    expect(html).toContain(RULES_ERROR);
    expect(html).toContain('<table');
    expect(html).toContain(ACTION);
    expect(html).not.toContain(RULE_NAME);
  });

  it('shows the rule name and no alert when rules and events both load', () => {
    const html = renderTab((client) => {
      client.setQueryData(RULES_KEY, [ruleFixture]);
      client.setQueryData(EVENTS_KEY, { items: [eventFixture], nextCursor: null });
    });
    expect(count(html, 'role="alert"')).toBe(0);
    expect(html).toContain(RULE_NAME);
    expect(html).toContain('<table');
  });

  it('shows exactly one alert when events fail and rules load', () => {
    const html = renderTab((client) => {
      client.setQueryData(RULES_KEY, [ruleFixture]);
      setQueryError(client, EVENTS_KEY, new Error(EVENTS_ERROR));
    });
    expect(count(html, 'role="alert"')).toBe(1);
    expect(html).toContain(EVENTS_ERROR);
  });

  it('shows exactly one alert when rules and events both fail', () => {
    const html = renderTab((client) => {
      setQueryError(client, RULES_KEY, new Error(RULES_ERROR));
      setQueryError(client, EVENTS_KEY, new Error(EVENTS_ERROR));
    });
    expect(count(html, 'role="alert"')).toBe(1);
    expect(html).toContain(EVENTS_ERROR);
    expect(html).not.toContain(RULES_ERROR);
  });
});
