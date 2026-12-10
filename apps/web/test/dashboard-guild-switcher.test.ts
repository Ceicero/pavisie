import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { GuildSummary } from '@pavisie/types';
import { queryKeys } from '../src/lib/dashboard/queries';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: () => undefined }),
}));

import { GuildSwitcher, guildSwitcherLabel } from '../src/components/dashboard/guild-switcher';

// The menu's "Try again" item sits in a Radix portal that only mounts while the menu is open, so
// renderToStaticMarkup can't reach it. It's only checked by inspection.

const guilds: GuildSummary[] = [
  { id: 'g1', name: 'Alpha Guild', iconUrl: null, botPresent: true, canManage: true, owner: true },
  { id: 'g2', name: 'Beta Guild', iconUrl: null, botPresent: true, canManage: true, owner: false },
];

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

function renderSwitcher(currentGuildId: string, setup: (client: QueryClient) => void): string {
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
    createElement(QueryClientProvider, { client }, createElement(GuildSwitcher, { currentGuildId })),
  );
}

describe('guildSwitcherLabel', () => {
  it('returns "Something went wrong" when the guild list failed', () => {
    expect(guildSwitcherLabel(undefined, 'g1', true)).toBe('Something went wrong');
    expect(guildSwitcherLabel(guilds, 'g1', true)).toBe('Something went wrong');
  });

  it('error with cached guilds shows the guild name', () => {
    // The component passes `Boolean(error) && !guilds` as hasError, so cached guilds make it false.
    expect(guildSwitcherLabel(guilds, 'g1', false)).toBe('Alpha Guild');
  });

  it('returns the current guild name when loaded', () => {
    expect(guildSwitcherLabel(guilds, 'g2', false)).toBe('Beta Guild');
  });

  it('returns "Select a server" for an unknown guild id', () => {
    expect(guildSwitcherLabel(guilds, 'missing', false)).toBe('Select a server');
  });

  it('returns "Select a server" while loading', () => {
    expect(guildSwitcherLabel(undefined, 'g1', false)).toBe('Select a server');
  });
});

describe('GuildSwitcher trigger', () => {
  it('shows "Something went wrong" in the trigger when the guilds query fails', () => {
    const html = renderSwitcher('g1', (client) => {
      setQueryError(client, queryKeys.guilds, new Error('guilds failed'));
    });
    expect(html).toContain('Something went wrong');
    expect(html).not.toContain('Select a server');
  });

  it('error with cached guilds keeps the guild name in the trigger', () => {
    const html = renderSwitcher('g1', (client) => {
      client.setQueryData(queryKeys.guilds, guilds);
      setQueryErrorKeepingData(client, queryKeys.guilds, new Error('refetch failed'));
    });
    expect(html).toContain('Alpha Guild');
    expect(html).not.toContain('Something went wrong');
  });

  it('shows the current guild name in the trigger when loaded', () => {
    const html = renderSwitcher('g1', (client) => {
      client.setQueryData(queryKeys.guilds, guilds);
    });
    expect(html).toContain('Alpha Guild');
    expect(html).not.toContain('Something went wrong');
  });

  it('shows "Select a server" in the trigger for an unknown guild id', () => {
    const html = renderSwitcher('missing', (client) => {
      client.setQueryData(queryKeys.guilds, guilds);
    });
    expect(html).toContain('Select a server');
    expect(html).not.toContain('Something went wrong');
  });

  it('shows "Select a server" in the trigger while loading', () => {
    const html = renderSwitcher('g1', () => undefined);
    expect(html).toContain('Select a server');
    expect(html).not.toContain('Something went wrong');
  });
});
