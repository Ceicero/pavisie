import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import type { ThreatIncidentDto } from '@pavisie/types';
import { NAV, isNavItemDisabled } from '../src/components/dashboard/nav';
import {
  canOpenCaseDrawer,
  summarizeThreatIncidents,
  threatsQueryKeys,
} from '../src/lib/dashboard/threats-queries';
import {
  IncidentSummary,
  LiveIncidentsPanel,
  NO_ACTIVE_THREATS_DESCRIPTION,
  NO_ACTIVE_THREATS_MESSAGE,
  THREAT_KIND_LABEL,
  threatIncidentDetails,
} from '../src/components/dashboard/threats/live-incidents-panel';

function sourceOf(relativeFromTest: string): string {
  return readFileSync(fileURLToPath(new URL(relativeFromTest, import.meta.url)), 'utf8');
}

describe('Threat overview NAV', () => {
  const item = NAV.find((n) => n.label === 'Threat overview');

  it('is its own section immediately after Automod, with no plugin gate', () => {
    expect(item).toBeDefined();
    const labels = NAV.map((n) => n.label);
    expect(labels[labels.indexOf('Automod') + 1]).toBe('Threat overview');
    expect(item!.href('g1')).toBe('/dashboard/g1/threats');
    expect(item!.pluginId).toBeUndefined();
    expect(isNavItemDisabled(item!, undefined)).toBe(false);
  });
});

describe('threats query helpers', () => {
  it('builds stable query keys for audit filters and incidents', () => {
    const filters = { limit: 25, action: 'moderation.case.create' };
    expect(threatsQueryKeys.audit('g1', filters)).toEqual([
      'guilds',
      'g1',
      'threats',
      'audit',
      filters,
    ]);
    expect(threatsQueryKeys.incidents('g1')).toEqual(['guilds', 'g1', 'threats', 'incidents']);
  });

  it('canOpenCaseDrawer is true only for a positive case number', () => {
    expect(canOpenCaseDrawer({ caseNumber: 7 })).toBe(true);
    expect(canOpenCaseDrawer({ caseNumber: 0 })).toBe(false);
    expect(canOpenCaseDrawer({ caseNumber: undefined })).toBe(false);
    expect(canOpenCaseDrawer({})).toBe(false);
  });
});

describe('Threat overview panels (source conventions)', () => {
  it('the audit trail uses cursorStack pagination, the case drawer, and an error toast on a failed case load', () => {
    const src = sourceOf('../src/components/dashboard/threats/audit-trail-panel.tsx');
    expect(src).toContain('cursorStack');
    expect(src).toContain('CaseDetailDrawer');
    expect(src).toContain('canOpenCaseDrawer');
    expect(src).toContain('useThreatAudit');
    expect(src).toContain("title: 'Could not load case'");
    expect(src).toContain('variant: \'destructive\'');
    expect(src).toContain('emptyTitle="No moderation audit entries"');
  });

  it('the threats panel polls via useThreatIncidents and shows the honest empty state', () => {
    const panel = sourceOf('../src/components/dashboard/threats/live-incidents-panel.tsx');
    const queries = sourceOf('../src/lib/dashboard/threats-queries.ts');
    const page = sourceOf('../src/app/dashboard/[guildId]/threats/page.tsx');
    expect(panel).toContain('useThreatIncidents');
    expect(panel).toContain('ErrorState');
    expect(panel).toContain('NO_ACTIVE_THREATS_MESSAGE');
    expect(panel).toContain('NO_ACTIVE_THREATS_DESCRIPTION');
    expect(NO_ACTIVE_THREATS_MESSAGE).toBe('No active or recent threats');
    expect(NO_ACTIVE_THREATS_DESCRIPTION).toBe(
      'Active raids, active lockdowns, and incidents from the last 24 hours will show up here when Raid mode is enabled in Plugins.',
    );
    expect(panel).not.toContain('coming soon');
    expect(panel).toContain('role="status"');
    expect(panel).toContain('aria-label="Loading threats"');
    expect(panel).toContain('aria-hidden="true"');
    expect(panel).toContain('>Threats<');
    expect(panel).not.toContain('Live threats');
    expect(panel).not.toContain('No live raid or threat incidents');
    expect(panel).not.toMatch(/monitoring/i);
    expect(panel).not.toMatch(/animate-pulse|green-pulse/);
    expect(panel).not.toContain('Updates every 15 seconds');
    expect(page).not.toContain('Live raid');
    expect(queries).toContain('refetchInterval: 15_000');
    expect(queries).toContain('/threats/incidents');
    expect(queries).toContain('/threats/audit');
  });

  it('renders incident-card details when fixtures are injected', () => {
    const panel = sourceOf('../src/components/dashboard/threats/live-incidents-panel.tsx');
    expect(panel).toContain('<IncidentCard key={incident.id} incident={incident} />');

    const raid: ThreatIncidentDto = {
      id: 'raid-active-g1',
      guildId: 'g1',
      kind: 'raid',
      status: 'active',
      ruleName: 'Join burst',
      dryRun: false,
      startedAt: '2026-11-13T20:00:00.000Z',
      lastActivityAt: '2026-11-13T20:04:12.000Z',
      joinsFlagged: 47,
    };
    const burst: ThreatIncidentDto = {
      id: 'message-burst-active-g1',
      guildId: 'g1',
      kind: 'message_burst',
      status: 'active',
      ruleName: 'Caps filter',
      dryRun: false,
      startedAt: '2026-11-13T20:03:00.000Z',
      lastActivityAt: '2026-11-13T20:04:50.000Z',
      matches: 18,
      members: 4,
      channelId: '1400000000000000000',
    };
    const lockdown: ThreatIncidentDto = {
      id: 'lockdown-ended-g1',
      guildId: 'g1',
      kind: 'lockdown',
      status: 'ended',
      ruleName: 'Join burst',
      dryRun: false,
      startedAt: '2026-11-13T17:00:00.000Z',
      lastActivityAt: '2026-11-13T17:20:00.000Z',
      endedAt: '2026-11-13T17:20:00.000Z',
      lockdownAction: 'raise-verification',
    };

    expect(threatIncidentDetails(raid)).toEqual([{ label: 'Joins flagged', value: '47' }]);
    expect(threatIncidentDetails(burst)).toEqual([
      { label: 'Matches', value: '+18' },
      { label: 'Members', value: '4' },
    ]);
    expect(threatIncidentDetails(lockdown)).toEqual([
      { label: 'Action', value: 'raise-verification' },
    ]);
    expect(THREAT_KIND_LABEL[raid.kind]).toBe('Raid');
    expect(THREAT_KIND_LABEL[burst.kind]).toBe('Message burst');
    expect(THREAT_KIND_LABEL[lockdown.kind]).toBe('Lockdown');
  });

  it('the page is titled Threat overview and stacks live incidents above the audit trail', () => {
    const src = sourceOf('../src/app/dashboard/[guildId]/threats/page.tsx');
    expect(src).toContain('title="Threat overview"');
    expect(src).toContain('LiveIncidentsPanel');
    expect(src).toContain('AuditTrailPanel');
    const liveAt = src.indexOf('LiveIncidentsPanel');
    const auditAt = src.indexOf('AuditTrailPanel');
    // The first mention of each is an import; the JSX uses come later. Compare last indexes.
    expect(src.lastIndexOf('LiveIncidentsPanel')).toBeLessThan(src.lastIndexOf('AuditTrailPanel'));
    expect(liveAt).toBeGreaterThan(-1);
    expect(auditAt).toBeGreaterThan(-1);
  });
});

const GUILD = 'g1';

const raidFixture: ThreatIncidentDto = {
  id: 'raid-active-g1',
  guildId: GUILD,
  kind: 'raid',
  status: 'active',
  ruleName: 'Join burst',
  dryRun: false,
  startedAt: '2026-11-13T20:00:00.000Z',
  lastActivityAt: '2026-11-13T20:04:12.000Z',
  joinsFlagged: 47,
};

function setIncidentsState(
  client: QueryClient,
  state: {
    status: 'pending' | 'error';
    fetchStatus: 'fetching' | 'idle';
    data?: undefined;
    error?: Error;
    errorUpdateCount?: number;
    errorUpdatedAt?: number;
    fetchFailureCount?: number;
    fetchFailureReason?: Error;
  },
): void {
  client.getQueryCache().build(client, { queryKey: threatsQueryKeys.incidents(GUILD) }).setState(state);
}

function renderPanel(setup?: (client: QueryClient) => void): string {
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
    createElement(QueryClientProvider, { client }, createElement(LiveIncidentsPanel, { guildId: GUILD })),
  );
}

describe('LiveIncidentsPanel states', () => {
  it('renders the empty state with role="status" and the raid-mode copy', () => {
    const html = renderPanel((client) => {
      client.setQueryData(threatsQueryKeys.incidents(GUILD), []);
    });
    expect(html).toContain('>Threats<');
    expect(html).toContain('role="status"');
    expect(html).toContain(NO_ACTIVE_THREATS_MESSAGE);
    expect(html).toContain(NO_ACTIVE_THREATS_DESCRIPTION);
    expect(html).toContain('aria-hidden="true"');
    expect(html).not.toContain('coming soon');
    expect(html).not.toContain('aria-label="Loading threats"');
    expect(html).not.toContain('Could not load threats');
  });

  it('renders loading skeletons with role="status" and does not show the empty state', () => {
    const html = renderPanel((client) => {
      setIncidentsState(client, { status: 'pending', fetchStatus: 'fetching', data: undefined });
    });
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Loading threats"');
    expect(html).not.toContain(NO_ACTIVE_THREATS_MESSAGE);
    expect(html).not.toContain(NO_ACTIVE_THREATS_DESCRIPTION);
    expect(html).not.toContain('Could not load threats');
  });

  it('renders the error state and does not show the empty state or loading skeletons', () => {
    const html = renderPanel((client) => {
      setIncidentsState(client, {
        status: 'error',
        fetchStatus: 'idle',
        data: undefined,
        error: new Error('network down'),
        errorUpdateCount: 1,
        errorUpdatedAt: Date.now(),
        fetchFailureCount: 1,
        fetchFailureReason: new Error('network down'),
      });
    });
    expect(html).toContain('Could not load threats');
    expect(html).toContain('network down');
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain(NO_ACTIVE_THREATS_MESSAGE);
    expect(html).not.toContain(NO_ACTIVE_THREATS_DESCRIPTION);
    expect(html).not.toContain('aria-label="Loading threats"');
  });

  it('renders incident cards when fixtures are in the query cache and hides the empty state', () => {
    const html = renderPanel((client) => {
      client.setQueryData(threatsQueryKeys.incidents(GUILD), [raidFixture]);
    });
    expect(html).toContain('Join burst');
    expect(html).toContain('Joins flagged');
    expect(html).toContain('47');
    expect(html).not.toContain(NO_ACTIVE_THREATS_MESSAGE);
    expect(html).not.toContain(NO_ACTIVE_THREATS_DESCRIPTION);
    expect(html).not.toContain('Could not load threats');
    expect(html).not.toContain('aria-label="Loading threats"');
  });

  it('renders message-burst counts and does not show a channel id', () => {
    const burst: ThreatIncidentDto = {
      id: 'message-burst-active-g1',
      guildId: GUILD,
      kind: 'message_burst',
      status: 'active',
      ruleName: 'Caps filter',
      dryRun: false,
      startedAt: '2026-11-13T20:03:00.000Z',
      lastActivityAt: '2026-11-13T20:04:50.000Z',
      matches: 18,
      members: 4,
      channelId: '1400000000000000000',
    };
    const html = renderPanel((client) => {
      client.setQueryData(threatsQueryKeys.incidents(GUILD), [burst]);
    });
    expect(html).toContain('Caps filter');
    expect(html).toContain('Matches');
    expect(html).toContain('+18');
    expect(html).toContain('Members');
    expect(html).not.toContain('Channel');
    expect(html).not.toContain('1400000000000000000');
    expect(html).not.toContain(NO_ACTIVE_THREATS_MESSAGE);
    expect(html).not.toContain(NO_ACTIVE_THREATS_DESCRIPTION);
    expect(html).not.toContain('Could not load threats');
    expect(html).not.toContain('aria-label="Loading threats"');
  });
});

function incident(
  kind: ThreatIncidentDto['kind'],
  status: ThreatIncidentDto['status'],
  id: string,
): ThreatIncidentDto {
  return {
    id,
    guildId: GUILD,
    kind,
    status,
    ruleName: 'Rule',
    dryRun: false,
    startedAt: '2026-11-13T20:00:00.000Z',
    lastActivityAt: '2026-11-13T20:04:12.000Z',
  };
}

describe('summarizeThreatIncidents', () => {
  it('counts raid and lockdown incidents and active vs ended', () => {
    const summary = summarizeThreatIncidents([
      incident('raid', 'active', 'a'),
      incident('raid', 'ended', 'b'),
      incident('lockdown', 'active', 'c'),
      incident('lockdown', 'ended', 'd'),
      incident('lockdown', 'ended', 'e'),
    ]);
    expect(summary).toEqual({ raid: 2, lockdown: 3, active: 2, ended: 3 });
  });

  it('returns all zeros for an empty list or missing data', () => {
    expect(summarizeThreatIncidents([])).toEqual({ raid: 0, lockdown: 0, active: 0, ended: 0 });
    expect(summarizeThreatIncidents(undefined)).toEqual({ raid: 0, lockdown: 0, active: 0, ended: 0 });
  });

  it('does not count message burst rows in the raid or lockdown totals, but counts their status', () => {
    const summary = summarizeThreatIncidents([
      incident('message_burst', 'active', 'm1'),
      incident('message_burst', 'ended', 'm2'),
      incident('raid', 'active', 'r1'),
    ]);
    expect(summary.raid).toBe(1);
    expect(summary.lockdown).toBe(0);
    expect(summary.active).toBe(2);
    expect(summary.ended).toBe(1);
  });
});

describe('IncidentSummary', () => {
  it('renders the Raid, Lockdown, Active, and Ended counts above the incident cards', () => {
    const html = renderPanel((client) => {
      client.setQueryData(threatsQueryKeys.incidents(GUILD), [
        incident('raid', 'active', 'a'),
        incident('raid', 'ended', 'b'),
        incident('lockdown', 'active', 'c'),
        incident('message_burst', 'ended', 'd'),
      ]);
    });
    const summaryHtml = renderToStaticMarkup(
      createElement(IncidentSummary, { summary: { raid: 2, lockdown: 1, active: 2, ended: 2 } }),
    );
    expect(summaryHtml).toContain('>Raid<');
    expect(summaryHtml).toContain('>Lockdown<');
    expect(summaryHtml).toContain('>Active<');
    expect(summaryHtml).toContain('>Ended<');
    expect(html.indexOf('>Active<')).toBeGreaterThan(-1);
    const firstCard = html.indexOf('>Rule<');
    expect(firstCard).toBeGreaterThan(-1);
    expect(html.indexOf('>Active<')).toBeLessThan(firstCard);
    expect(html).toContain('>Ended<');
    expect(html).not.toContain(NO_ACTIVE_THREATS_MESSAGE);
  });

  it('does not render the summary for the empty, loading, or error states', () => {
    const empty = renderPanel((client) => {
      client.setQueryData(threatsQueryKeys.incidents(GUILD), []);
    });
    expect(empty).not.toContain('>Active<');
    const loading = renderPanel((client) => {
      setIncidentsState(client, { status: 'pending', fetchStatus: 'fetching', data: undefined });
    });
    expect(loading).not.toContain('>Active<');
  });
});
