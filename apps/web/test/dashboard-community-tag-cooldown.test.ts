import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { queryKeys } from '../src/lib/dashboard/queries';
import {
  TagCooldownCard,
  buildTagCooldownPatch,
  parseTriggerCooldown,
  type CommunityTagsConfig,
} from '../src/components/dashboard/community/tag-cooldown-card';

const GUILD = 'g1';
const CONFIG_KEY = queryKeys.pluginConfig(GUILD, 'community');

const tags: CommunityTagsConfig['tags'] = {
  enabled: true,
  maxTags: 40,
  triggerCooldownSeconds: 20,
  triggersEnabled: true,
};

function renderCard(setup: (client: QueryClient) => void): string {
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
    createElement(QueryClientProvider, { client }, createElement(TagCooldownCard, { guildId: GUILD })),
  );
}

describe('parseTriggerCooldown', () => {
  it('accepts whole numbers from 1 to 3600', () => {
    expect(parseTriggerCooldown('1')).toBe(1);
    expect(parseTriggerCooldown('15')).toBe(15);
    expect(parseTriggerCooldown(' 3600 ')).toBe(3600);
  });

  it('rejects 0, 3601, fractions, blanks, and non-numeric input', () => {
    for (const raw of ['0', '3601', '1.5', '', '   ', 'abc', '-5', '1e2']) {
      expect(parseTriggerCooldown(raw)).toBeNull();
    }
  });
});

describe('buildTagCooldownPatch', () => {
  it('changes only triggerCooldownSeconds and keeps the other tags keys', () => {
    expect(buildTagCooldownPatch(tags, 45)).toEqual({
      tags: { enabled: true, maxTags: 40, triggerCooldownSeconds: 45, triggersEnabled: true },
    });
    expect(tags.triggerCooldownSeconds).toBe(20);
  });
});

describe('TagCooldownCard', () => {
  it('shows the saved cooldown in the input with the approved label', () => {
    const html = renderCard((client) => {
      client.setQueryData(CONFIG_KEY, { config: { tags }, schema: {} });
    });
    expect(html).toContain('Auto-responder cooldown (seconds)');
    expect(html).toContain('value="20"');
    expect(html).toContain('Save changes');
    expect(html).not.toContain('Something went wrong');
  });

  it('shows ErrorState when the config fails to load', () => {
    const html = renderCard((client) => {
      client.getQueryCache().build(client, { queryKey: CONFIG_KEY }).setState({
        status: 'error',
        fetchStatus: 'idle',
        data: undefined,
        error: new Error('config failed'),
        errorUpdateCount: 1,
        errorUpdatedAt: Date.now(),
        fetchFailureCount: 1,
        fetchFailureReason: new Error('config failed'),
      });
    });
    expect(html).toContain('role="alert"');
    expect(html).toContain('config failed');
    expect(html).toContain('Try again');
    expect(html).not.toContain('Auto-responder cooldown (seconds)');
  });
});
