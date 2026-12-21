import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type {
  IntegrationConnectionDetailDto,
  IntegrationProviderInfoDto,
} from '@pavisie/types/integrations';
import { integrationsQueryKeys } from '../src/lib/dashboard/integrations-queries';

vi.mock('next/navigation', () => ({
  useParams: () => ({ guildId: 'g1' }),
  useRouter: () => ({ replace: () => undefined }),
  usePathname: () => '/dashboard/g1/integrations',
  useSearchParams: () => new URLSearchParams(),
}));

import IntegrationsPage from '../src/app/dashboard/[guildId]/integrations/page';

const GUILD = 'g1';
const PROVIDERS_ERROR = 'providers failed';
const CONNECTIONS_ERROR = 'connections failed';

const providerFixture: IntegrationProviderInfoDto = {
  id: 'twitch',
  name: 'Twitch',
  kind: 'oauth',
  available: true,
  missingEnv: [],
  supportsAlerts: true,
};

const connectionFixture: IntegrationConnectionDetailDto = {
  id: 'conn-1',
  guildId: GUILD,
  provider: 'twitch',
  status: 'connected',
  externalAccountId: null,
  externalAccountName: 'twitch-account',
  scopes: [],
  connectedByUserId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  label: null,
  target: null,
  channelId: null,
  roleId: null,
  template: null,
  lastSyncAt: null,
  lastError: null,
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

function seedSideQueries(client: QueryClient): void {
  client.setQueryData(integrationsQueryKeys.alerts(GUILD), []);
  client.setQueryData(integrationsQueryKeys.live(GUILD), []);
  client.setQueryData(integrationsQueryKeys.inboundWebhooks(GUILD), []);
  client.setQueryData(integrationsQueryKeys.outboundWebhooks(GUILD), []);
  client.setQueryData(integrationsQueryKeys.twitchChatLinks(GUILD), { channels: [] });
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
  seedSideQueries(client);
  setup?.(client);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(IntegrationsPage)),
  );
}

describe('integrations page connections error states', () => {
  it('shows one ErrorState and no grid when connections fail and providers load', () => {
    const html = renderPage((client) => {
      client.setQueryData(integrationsQueryKeys.providers(GUILD), [providerFixture]);
      setQueryError(client, integrationsQueryKeys.connections(GUILD), new Error(CONNECTIONS_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(1);
    expect(count(html, CONNECTIONS_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(1);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain(PROVIDERS_ERROR);
    expect(html).not.toContain('>Twitch<');
    expect(html).not.toContain('Connect');
  });

  it('shows one ErrorState with the providers error when providers and connections both fail', () => {
    const html = renderPage((client) => {
      setQueryError(client, integrationsQueryKeys.providers(GUILD), new Error(PROVIDERS_ERROR));
      setQueryError(client, integrationsQueryKeys.connections(GUILD), new Error(CONNECTIONS_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(1);
    expect(count(html, 'Try again')).toBe(1);
    expect(count(html, PROVIDERS_ERROR)).toBe(1);
    expect(html).not.toContain(CONNECTIONS_ERROR);
    expect(html).not.toContain('>Twitch<');
  });

  it('shows the provider cards when providers and connections both succeed', () => {
    const html = renderPage((client) => {
      client.setQueryData(integrationsQueryKeys.providers(GUILD), [providerFixture]);
      client.setQueryData(integrationsQueryKeys.connections(GUILD), [connectionFixture]);
    });
    expect(html).toContain('Twitch');
    expect(html).toContain('twitch-account');
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
  });
});

import { ProviderCard, watchCountLabel } from '../src/components/dashboard/integrations/provider-card';
import { AlertsList } from '../src/components/dashboard/integrations/alerts-list';

const ALERTS_ERROR = 'alerts failed';
const ALERTS_KEY = integrationsQueryKeys.alerts(GUILD);
const alertWatchFixture: IntegrationConnectionDetailDto = { ...connectionFixture, id: 'watch-1' };

function setQueryErrorKeepingData(client: QueryClient, queryKey: readonly unknown[], error: Error): void {
  client.getQueryCache().find({ queryKey })?.setState({
    status: 'error',
    fetchStatus: 'idle',
    error,
    errorUpdateCount: 1,
    errorUpdatedAt: Date.now(),
    fetchFailureCount: 1,
    fetchFailureReason: error,
  });
}

function seedProviders(client: QueryClient): void {
  client.setQueryData(integrationsQueryKeys.providers(GUILD), [providerFixture]);
  client.setQueryData(integrationsQueryKeys.connections(GUILD), []);
}

describe('watchCountLabel', () => {
  it('returns "Something went wrong" when the count is unavailable', () => {
    expect(watchCountLabel(undefined, true)).toBe('Something went wrong');
    expect(watchCountLabel(3, true)).toBe('Something went wrong');
  });

  it('returns the existing count text otherwise', () => {
    expect(watchCountLabel(undefined, false)).toBe('0 watches');
    expect(watchCountLabel(0, false)).toBe('0 watches');
    expect(watchCountLabel(1, false)).toBe('1 watch');
    expect(watchCountLabel(2, false)).toBe('2 watches');
  });
});

describe('integrations page alerts error states', () => {
  it('shows "Something went wrong" instead of "0 watches", plus one retry-only "Try again", when alerts fail with no data', () => {
    const html = renderPage((client) => {
      seedProviders(client);
      setQueryError(client, ALERTS_KEY, new Error(ALERTS_ERROR));
    });
    expect(html).toContain('Twitch');
    expect(html).toContain('Something went wrong');
    expect(html).not.toContain('0 watches');
    // Providers card retry button plus the AlertsList ErrorState retry on the default Alerts tab.
    expect(count(html, 'Try again')).toBe(2);
    expect(html).toContain('Add watch');
  });

  it('keeps the real watch counts and shows no retry when a refetch fails but alerts are cached', () => {
    const html = renderPage((client) => {
      seedProviders(client);
      client.setQueryData(ALERTS_KEY, [alertWatchFixture, { ...alertWatchFixture, id: 'watch-2' }]);
      setQueryErrorKeepingData(client, ALERTS_KEY, new Error(ALERTS_ERROR));
    });
    expect(html).toContain('2 watches');
    // The Providers card keeps its count, and the AlertsList on the default Alerts tab keeps its cached
    // rows, so neither shows an error or a retry.
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain(ALERTS_ERROR);
    expect(html).not.toContain('Try again');
    expect(html).toContain('Remove');
  });

  it('still shows "0 watches" when alerts load with no watches', () => {
    const html = renderPage((client) => {
      seedProviders(client);
      client.setQueryData(ALERTS_KEY, []);
    });
    expect(html).toContain('0 watches');
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
  });

  it('shows only the existing ErrorState, with no alerts retry row, when providers fail and alerts fail', () => {
    const html = renderPage((client) => {
      setQueryError(client, integrationsQueryKeys.providers(GUILD), new Error(PROVIDERS_ERROR));
      client.setQueryData(integrationsQueryKeys.connections(GUILD), []);
      setQueryError(client, ALERTS_KEY, new Error(ALERTS_ERROR));
    });
    expect(count(html, PROVIDERS_ERROR)).toBe(1);
    // Providers ErrorState retry plus the AlertsList retry; no extra retry row because the grid is not rendered.
    expect(count(html, 'Try again')).toBe(2);
    expect(html).not.toContain('>Twitch<');
  });

  it('ProviderCard shows "Something went wrong" and keeps "Add watch" when the watch count is unavailable', () => {
    const html = renderToStaticMarkup(
      createElement(ProviderCard, {
        provider: providerFixture,
        watchCountUnavailable: true,
        onAddWatch: () => undefined,
      }),
    );
    expect(html).toContain('Something went wrong');
    expect(html).not.toContain('watches');
    expect(html).toContain('Add watch');
  });
});

describe('AlertsList cached data on refetch error', () => {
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
      createElement(QueryClientProvider, { client }, createElement(AlertsList, { guildId: GUILD })),
    );
  }

  it('keeps the cached alert rows and shows no ErrorState when a refetch fails', () => {
    const html = renderList((client) => {
      client.setQueryData(ALERTS_KEY, [{ ...alertWatchFixture, target: 'cached-target' }]);
      setQueryErrorKeepingData(client, ALERTS_KEY, new Error(ALERTS_ERROR));
    });
    expect(html).toContain('cached-target');
    expect(html).toContain('Remove');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain(ALERTS_ERROR);
    expect(html).not.toContain('Try again');
  });

  it('still shows ErrorState with Try again when alerts fail with no data', () => {
    const html = renderList((client) => {
      setQueryError(client, ALERTS_KEY, new Error(ALERTS_ERROR));
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain(ALERTS_ERROR);
    expect(html).toContain('Try again');
    expect(html).not.toContain('Remove');
  });
});
