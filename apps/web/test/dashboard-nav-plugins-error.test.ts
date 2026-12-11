import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { PluginSummary } from '@pavisie/types';
import { queryKeys } from '../src/lib/dashboard/queries';

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard/g1',
}));

import { AppSidebar } from '../src/components/dashboard/app-sidebar';
import { DashboardTabStrip } from '../src/components/dashboard/dashboard-tab-strip';

// The sidebar has no collapsed or icon-only state: packages/ui Sidebar is a fixed `lg:w-64` column on
// desktop and a Sheet on mobile, so there is no collapsed rendering to test.

const GUILD = 'g1';
const PLUGINS_KEY = queryKeys.plugins(GUILD);

function plugin(id: string, enabled: boolean): PluginSummary {
  return {
    id,
    name: id,
    description: '',
    category: 'moderation',
    version: '1.0.0',
    enabled,
    defaultEnabled: true,
  } as PluginSummary;
}

const loadedPlugins: PluginSummary[] = [plugin('automod', false), plugin('moderation', true)];

function setQueryError(client: QueryClient, queryKey: readonly unknown[], error: Error, keepData = false): void {
  const query = client.getQueryCache().build(client, { queryKey });
  query.setState({
    status: 'error',
    fetchStatus: 'idle',
    ...(keepData ? {} : { data: undefined }),
    error,
    errorUpdateCount: 1,
    errorUpdatedAt: Date.now(),
    fetchFailureCount: 1,
    fetchFailureReason: error,
  });
}

function render(Component: typeof AppSidebar | typeof DashboardTabStrip, setup: (client: QueryClient) => void) {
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
  const props =
    Component === AppSidebar
      ? { guildId: GUILD, mobileOpen: false, onMobileOpenChange: () => undefined }
      : { guildId: GUILD };
  return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Component as never, props as never)));
}

for (const [name, Component] of [
  ['sidebar', AppSidebar],
  ['tab strip', DashboardTabStrip],
] as const) {
  describe(`${name} plugins error`, () => {
    it('shows the error row and no "Off" badge when plugins fail with no data', () => {
      const html = render(Component, (client) => {
        setQueryError(client, PLUGINS_KEY, new Error('plugins failed'));
      });
      expect(html).toContain('role="status"');
      expect(html).toContain('Something went wrong');
      expect(html).toContain('Try again');
      expect(html).not.toContain('>Off<');
    });

    it('shows "Off" and no error row when plugins load with one disabled plugin', () => {
      const html = render(Component, (client) => {
        client.setQueryData(PLUGINS_KEY, loadedPlugins);
      });
      expect(html).toContain('>Off<');
      expect(html).not.toContain('Something went wrong');
      expect(html).not.toContain('Try again');
    });

    it('keeps "Off" and shows no error row when a refetch fails but plugins are cached', () => {
      const html = render(Component, (client) => {
        client.setQueryData(PLUGINS_KEY, loadedPlugins);
        setQueryError(client, PLUGINS_KEY, new Error('refetch failed'), true);
      });
      expect(html).toContain('>Off<');
      expect(html).not.toContain('Something went wrong');
      expect(html).not.toContain('Try again');
    });

    it('shows no error row while plugins are loading', () => {
      const html = render(Component, () => undefined);
      expect(html).not.toContain('Something went wrong');
      expect(html).not.toContain('Try again');
      expect(html).not.toContain('>Off<');
    });
  });
}
