import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { DataRequestDto, RetentionPolicyDto } from '@pavisie/types';
import { queryKeys } from '../src/lib/dashboard/queries';

vi.mock('next/navigation', () => ({
  useParams: () => ({ guildId: 'g1' }),
}));

import PrivacyPage from '../src/app/dashboard/[guildId]/privacy/page';

const GUILD = 'g1';
const RETENTION_ERROR = 'retention failed';
const REQUESTS_ERROR = 'requests failed';

const retentionFixture: RetentionPolicyDto = {
  guildId: GUILD,
  moderationRetentionDays: null,
  logRetentionDays: 90,
  ticketTranscriptRetentionDays: 90,
  automodEventRetentionDays: 90,
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const requestFixture: DataRequestDto = {
  id: 'req-1',
  guildId: GUILD,
  type: 'export',
  status: 'completed',
  requestedByUserId: 'u1',
  resultUrl: 'https://example.com/export.json',
  createdAt: '2026-01-01T00:00:00.000Z',
  completedAt: '2026-01-01T00:01:00.000Z',
};

function emptyRequests() {
  return { items: [] as DataRequestDto[], nextCursor: null };
}

function requestsEnvelope(items: DataRequestDto[]) {
  return { items, nextCursor: null };
}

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
  setup?.(client);
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(PrivacyPage)));
}

describe('privacy page data-request error states', () => {
  it('shows only the requests ErrorState when requests fail and retention loaded', () => {
    const html = renderPage((client) => {
      client.setQueryData(queryKeys.retention(GUILD), retentionFixture);
      setQueryError(client, queryKeys.dataRequests(GUILD), new Error(REQUESTS_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(1);
    expect(count(html, REQUESTS_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(1);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain(RETENTION_ERROR);
    expect(html).not.toContain('No requests yet');
    expect(html).toContain('Export server data');
    expect(html).toContain('Request export');
    expect(html).toContain('Delete all server data');
  });

  it('shows two ErrorStates, not three, when retention and requests both fail', () => {
    const html = renderPage((client) => {
      setQueryError(client, queryKeys.retention(GUILD), new Error(RETENTION_ERROR));
      setQueryError(client, queryKeys.dataRequests(GUILD), new Error(REQUESTS_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(2);
    expect(count(html, RETENTION_ERROR)).toBe(1);
    expect(count(html, REQUESTS_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(2);
    expect(html).not.toContain('No requests yet');
    expect(html).toContain('Export server data');
    expect(html).toContain('Delete all server data');
  });

  it('shows EmptyState when requests succeed empty and retention loaded', () => {
    const html = renderPage((client) => {
      client.setQueryData(queryKeys.retention(GUILD), retentionFixture);
      client.setQueryData(queryKeys.dataRequests(GUILD), emptyRequests());
    });
    expect(html).toContain('No requests yet');
    expect(html).toContain('Export and deletion requests will show up here.');
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
  });

  it('shows the request list when requests have items', () => {
    const html = renderPage((client) => {
      client.setQueryData(queryKeys.retention(GUILD), retentionFixture);
      client.setQueryData(queryKeys.dataRequests(GUILD), requestsEnvelope([requestFixture]));
    });
    expect(html).toContain('Download');
    expect(html).toContain('completed');
    expect(html).toContain('https://example.com/export.json');
    expect(html).not.toContain('No requests yet');
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
  });

  it('does not render ErrorState or EmptyState while requests are loading and retention loaded', () => {
    const html = renderPage((client) => {
      client.setQueryData(queryKeys.retention(GUILD), retentionFixture);
      setQueryPending(client, queryKeys.dataRequests(GUILD));
    });
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
    expect(html).not.toContain(REQUESTS_ERROR);
    expect(html).not.toContain('No requests yet');
    expect(html).toContain('Request export');
  });
});
