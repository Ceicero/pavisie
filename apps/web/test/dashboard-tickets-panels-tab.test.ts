import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { TicketPanelDto } from '@pavisie/types/tickets';
import { ticketsQueryKeys } from '../src/lib/dashboard/tickets-queries';
import { TicketsPanelsTab } from '../src/components/dashboard/tickets/panels-tab';

const GUILD = 'g1';
const KEY = ticketsQueryKeys.panels(GUILD);
const LIST_ERROR = 'ticket panels failed';

const panelFixture: TicketPanelDto = {
  id: 'panel-1',
  guildId: GUILD,
  channelId: 'channel-1',
  messageId: null,
  title: 'Cached support panel',
  description: 'Open a ticket to reach the cached staff team',
  buttonLabel: 'Open ticket',
  categoryId: null,
  supportRoleIds: [],
  mode: 'CHANNEL',
  intakeForm: null,
  slaMinutes: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
};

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
  client.setQueryData(ticketsQueryKeys.settings(GUILD), {});
  setup(client);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(TicketsPanelsTab, { guildId: GUILD })),
  );
}

describe('TicketsPanelsTab error states', () => {
  it('keeps cached ticket panels and shows no error when a refetch fails', () => {
    const html = renderTab((client) => {
      client.setQueryData(KEY, [panelFixture]);
      setQueryErrorKeepingData(client, new Error(LIST_ERROR));
    });
    expect(html).toContain(panelFixture.title);
    expect(html).toContain(panelFixture.description);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain(LIST_ERROR);
    expect(html).not.toContain('Try again');
  });

  it('shows ErrorState with Try again when ticket panels fail with no data', () => {
    const html = renderTab((client) => {
      setQueryError(client, new Error(LIST_ERROR));
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain(LIST_ERROR);
    expect(html).toContain('Try again');
    expect(html).not.toContain(panelFixture.title);
  });

  it('renders the panels when cached data loads with no error', () => {
    const html = renderTab((client) => {
      client.setQueryData(KEY, [panelFixture]);
    });
    expect(html).toContain(panelFixture.title);
    expect(html).toContain(panelFixture.description);
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Try again');
  });
});
