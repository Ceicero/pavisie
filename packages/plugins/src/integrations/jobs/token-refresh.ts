import type { PluginJob } from '../../sdk';
import { providerIdFromEnum } from '../providers';
import { isProviderOutage } from '../http';
import { refreshOAuthToken, type OAuthRefreshableProviderId } from '../providers/oauth-tokens';

const WINDOW_MS = 30 * 60 * 1000; // refresh anything expiring within the next 30 minutes

function isRefreshableProvider(id: string | undefined): id is OAuthRefreshableProviderId {
  return id === 'google_calendar' || id === 'microsoft_calendar' || id === 'instagram';
}

/** Every `OAuthToken` row expiring within `WINDOW_MS`, joined to its `IntegrationConnection` for the provider tag. */
export function selectTokensDueForRefresh<T extends { expiresAt: Date | null }>(
  tokens: T[],
  now: Date,
  windowMs = WINDOW_MS,
): T[] {
  return tokens.filter((t) => t.expiresAt !== null && t.expiresAt.getTime() - now.getTime() < windowMs);
}

/** Proactively refreshes OAuth tokens expiring soon (ARCHITECTURE.md's integrations connector spec: "refresh
 * job 'integrations:token-refresh' every 10 min for tokens expiring within 30 min"). Runs across every guild. */
export const tokenRefreshJob: PluginJob = {
  name: 'token-refresh',
  repeat: { pattern: '*/10 * * * *' },
  concurrency: 1,
  async processor(ctx) {
    const now = new Date();
    const candidates = await ctx.prisma.oAuthToken.findMany({
      where: {
        expiresAt: { not: null, lt: new Date(now.getTime() + WINDOW_MS) },
        connection: { deletedAt: null, status: { not: 'DISCONNECTED' } },
      },
      include: { connection: true },
    });

    const due = selectTokensDueForRefresh(candidates, now);

    for (const token of due) {
      const providerId = providerIdFromEnum(token.connection.provider);
      if (!isRefreshableProvider(providerId)) continue;

      let refreshed: string | null;
      try {
        refreshed = await refreshOAuthToken(ctx, providerId, token);
      } catch (err) {
        // One connection's failure must not keep the tokens after it from being refreshed before they expire.
        const fields = { err, connectionId: token.connectionId, provider: providerId };
        if (isProviderOutage(err)) {
          ctx.logger.warn(
            fields,
            'integrations: provider unavailable for token refresh; will retry next run',
          );
        } else {
          ctx.logger.error(fields, 'integrations: token refresh threw');
        }
        continue;
      }
      if (!refreshed) {
        await ctx.prisma.integrationConnection
          .update({
            where: { id: token.connectionId },
            data: {
              status: 'ERROR',
              lastError: 'Token refresh failed — reconnect this integration from the dashboard.',
            },
          })
          .catch(() => undefined);
        ctx.logger.warn(
          { connectionId: token.connectionId, provider: providerId },
          'integrations: token refresh failed',
        );
      }
    }
  },
};
