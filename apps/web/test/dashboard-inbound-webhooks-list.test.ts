import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { WebhookEndpointDetailDto } from '@pavisie/types/integrations';
import { integrationsQueryKeys } from '../src/lib/dashboard/integrations-queries';
import { InboundWebhooksList } from '../src/components/dashboard/integrations/inbound-webhooks-list';

const GUILD = 'g1';
const KEY = integrationsQueryKeys.inboundWebhooks(GUILD);
const LIST_ERROR = 'inbound webhooks failed';

const hookFixture = {
  id: 'hook-1',
  name: 'cached-github-hook',
  provider: 'github',
  events: [],
  channelId: null,
  failureCount: 0,
  lastDeliveryAt: null,
  requireTimestamp: false,
  active: true,
} as unknown as WebhookEndpointDetailDto;

function setQueryError(client: QueryClient, error: Error): void {
  client.getQueryCache().build(client, { queryKey: KEY }).setState({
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

function setQueryErrorKeepingData(client: QueryClient, error: Error): void {
  client.getQueryCache().find({ queryKey: KEY })?.setState({
    status: 'error',
    fetchStatus: 'idle',
    error,
    errorUpdateCount: 1,
    errorUpdatedAt: Date.now(),
    fetchFailureCount: 1,
    fetchFailureReason: error,
  });
}

function renderList(setup: (client: QueryClient) => void): string {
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
    createElement(QueryClientProvider, { client }, createElement(InboundWebhooksList, { guildId: GUILD })),
  );
}

describe('InboundWebhooksList error states', () => {
  it('keeps cached webhooks and shows no error when a refetch fails', () => {
    const html = renderList((client) => {
      client.setQueryData(KEY, [hookFixture]);
      setQueryErrorKeepingData(client, new Error(LIST_ERROR));
    });
    expect(html).toContain('cached-github-hook');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain(LIST_ERROR);
    expect(html).not.toContain('Try again');
  });

  it('shows ErrorState with Try again when inbound webhooks fail with no data', () => {
    const html = renderList((client) => {
      setQueryError(client, new Error(LIST_ERROR));
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain(LIST_ERROR);
    expect(html).toContain('Try again');
    expect(html).not.toContain('cached-github-hook');
  });

  it('renders the list when cached data loads with no error', () => {
    const html = renderList((client) => {
      client.setQueryData(KEY, [hookFixture]);
    });
    expect(html).toContain('cached-github-hook');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Try again');
  });
});
