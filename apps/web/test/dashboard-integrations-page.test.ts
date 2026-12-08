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
