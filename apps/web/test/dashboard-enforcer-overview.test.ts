import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { EnforcerSettingsDto, PluginSummary } from '@pavisie/types';
import { queryKeys } from '../src/lib/dashboard/queries';
import { enforcerQueryKeys } from '../src/lib/dashboard/enforcer-queries';
import { OverviewTab } from '../src/components/dashboard/enforcer/overview-tab';

const GUILD = 'g1';
const PLUGINS_ERROR = 'plugins failed';
const SETTINGS_ERROR = 'settings failed';

const settingsFixture: EnforcerSettingsDto = {
  ledgerChannelId: 'chan-ledger',
  ledgerVisibility: 'staff',
  flagChannelId: 'chan-flag',
  muteRoleId: 'role-mute',
  captureContext: true,
  contextBefore: 3,
  contextAfter: 3,
  excerptMaxChars: 200,
  autoFlagEnabled: true,
  exemptStaff: true,
  aiAssist: false,
  dmOnAction: false,
  defaultTimeoutMinutes: 10,
  defaultMuteMinutes: null,
  requireReasonOn: ['ban'],
  allowedDecisions: ['warn', 'timeout', 'mute', 'kick', 'ban', 'dismiss'],
  banDeleteMessageSeconds: 0,
};

function plugin(id: PluginSummary['id'], enabled = true): PluginSummary {
  return {
    id,
    name: id,
    description: '',
    category: 'moderation',
    version: '1.0.0',
    enabled,
    defaultEnabled: false,
    alwaysEnabled: false,
    available: true,
    privacyNotes: id === 'enforcer' ? ['Flags are visible to staff.'] : [],
    permissions: [],
    privilegedIntents: [],
  };
}

const pluginsFixture: PluginSummary[] = [plugin('enforcer'), plugin('moderation')];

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

function renderTab(setup?: (client: QueryClient) => void): string {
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
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(OverviewTab, { guildId: GUILD })),
  );
}

describe('enforcer overview settings error states', () => {
  it('shows one ErrorState and no skeleton when settings fail and plugins loaded', () => {
    const html = renderTab((client) => {
      client.setQueryData(queryKeys.plugins(GUILD), pluginsFixture);
      setQueryError(client, enforcerQueryKeys.settings(GUILD), new Error(SETTINGS_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(1);
    expect(count(html, SETTINGS_ERROR)).toBe(1);
    expect(count(html, 'Try again')).toBe(1);
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('animate-pulse');
    expect(html).not.toContain('Setup status');
    expect(html).not.toContain(PLUGINS_ERROR);
  });

  it('shows the skeleton while settings are loading and plugins loaded', () => {
    const html = renderTab((client) => {
      client.setQueryData(queryKeys.plugins(GUILD), pluginsFixture);
      setQueryPending(client, enforcerQueryKeys.settings(GUILD));
    });
    expect(html).toContain('animate-pulse');
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
    expect(html).not.toContain('Setup status');
    expect(html).not.toContain(SETTINGS_ERROR);
  });

  it('shows the setup status when plugins and settings succeed', () => {
    const html = renderTab((client) => {
      client.setQueryData(queryKeys.plugins(GUILD), pluginsFixture);
      client.setQueryData(enforcerQueryKeys.settings(GUILD), settingsFixture);
    });
    expect(html).toContain('Setup status');
    expect(html).toContain('Enforcer enabled');
    expect(html).toContain('Ledger channel configured');
    expect(html).toContain('Visibility: staff');
    expect(html).not.toContain('Something went wrong');
    expect(html).not.toContain('Try again');
    expect(html).not.toContain('animate-pulse');
  });

  it('shows one ErrorState, not two, when plugins and settings both fail', () => {
    const html = renderTab((client) => {
      setQueryError(client, queryKeys.plugins(GUILD), new Error(PLUGINS_ERROR));
      setQueryError(client, enforcerQueryKeys.settings(GUILD), new Error(SETTINGS_ERROR));
    });
    expect(count(html, 'Something went wrong')).toBe(1);
    expect(count(html, 'Try again')).toBe(1);
    expect(count(html, PLUGINS_ERROR)).toBe(1);
    expect(html).not.toContain(SETTINGS_ERROR);
    expect(html).not.toContain('animate-pulse');
    expect(html).not.toContain('Setup status');
  });
});
