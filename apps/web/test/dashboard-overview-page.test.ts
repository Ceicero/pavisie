import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { GuildOverviewDto } from '@pavisie/types';

vi.mock('next/navigation', () => ({
  useParams: () => ({ guildId: 'g1' }),
  useRouter: () => ({ replace: () => undefined }),
  usePathname: () => '/dashboard/g1',
  useSearchParams: () => new URLSearchParams(),
}));

import GuildOverviewPage from '../src/app/dashboard/[guildId]/page';
import { queryKeys } from '../src/lib/dashboard/queries';

const GUILD = 'g1';
const OVERVIEW_KEY = queryKeys.guild(GUILD);
const OVERVIEW_ERROR = 'overview failed';

const overviewFixture = {
  guild: {
    id: GUILD,
    name: 'Cached Guild',
    iconUrl: null,
    memberCount: 42,
    ownerId: null,
    joinedAt: null,
    botPresent: true,
    canManage: true,
    owner: false,
  },
  config: {},
  stats: { memberCount: 42, pluginsEnabled: 1, openTickets: 3, moderationCasesLast7d: 5 },
  plugins: [],
  setupIncomplete: false,
  setupIssues: [],
  pluginCount: 0,
  pluginsEnabled: 1,
} as unknown as GuildOverviewDto;

function setQueryError(client: QueryClient, error: Error): void {
  client.getQueryCache().build(client, { queryKey: OVERVIEW_KEY }).setState({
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
  client.getQueryCache().find({ queryKey: OVERVIEW_KEY })?.setState({
    status: 'error',
    fetchStatus: 'idle',
    error,
    errorUpdateCount: 1,
    errorUpdatedAt: Date.now(),
    fetchFailureCount: 1,
    fetchFailureReason: error,
  });
}

function renderPage(setup: (client: QueryClient) => void): string {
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
    createElement(QueryClientProvider, { client }, createElement(GuildOverviewPage)),
  );
}

describe('overview page error states', () => {
  it('keeps the cached overview and shows no error when a refetch fails', () => {
    const html = renderPage((client) => {
      client.setQueryData(OVERVIEW_KEY, overviewFixture);
      setQueryErrorKeepingData(client, new Error(OVERVIEW_ERROR));
    });
    expect(html).toContain('Cached Guild');
    expect(html).toContain('Members');
    expect(html).toContain('Open tickets');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain(OVERVIEW_ERROR);
    expect(html).not.toContain('Try again');
  });

  it('shows ErrorState with Try again when the overview fails with no data', () => {
    const html = renderPage((client) => {
      setQueryError(client, new Error(OVERVIEW_ERROR));
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain(OVERVIEW_ERROR);
    expect(html).toContain('Try again');
    expect(html).not.toContain('Cached Guild');
  });

  it('renders the overview when cached data loads with no error', () => {
    const html = renderPage((client) => {
      client.setQueryData(OVERVIEW_KEY, overviewFixture);
    });
    expect(html).toContain('Cached Guild');
    expect(html).toContain('Members');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain('Try again');
  });
});
