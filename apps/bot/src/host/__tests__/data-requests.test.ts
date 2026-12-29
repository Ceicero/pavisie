import { describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import type Redis from 'ioredis';
import { z } from 'zod';
import type { PrismaClient } from '@pavisie/database';
import { GuildConfigStore, PluginRegistry, type Plugin } from '@pavisie/plugins/sdk';
import {
  collectGuildExport,
  processDelete,
  processExport,
  redactSecrets,
  type DataRequestJobData,
  type DataRequestsWorkerDeps,
} from '../data-requests';

function fakeJob(data: DataRequestJobData): Job<DataRequestJobData> {
  return { data } as unknown as Job<DataRequestJobData>;
}

describe('redactSecrets', () => {
  it('replaces secret-shaped keys with a placeholder, recursively, without touching other fields', () => {
    const input = {
      id: 'g1',
      apiKeyEnc: 'v1:abc123',
      nested: { secretEnc: 'v1:def456', accessToken: 'tok', ok: 'keep-me' },
      list: [{ refreshToken: 'r1', name: 'keep' }],
    };
    const result = redactSecrets(input) as typeof input;
    expect(result.apiKeyEnc).toBe('[redacted]');
    expect(result.nested.secretEnc).toBe('[redacted]');
    expect(result.nested.accessToken).toBe('[redacted]');
    expect(result.nested.ok).toBe('keep-me');
    expect((result.list[0] as Record<string, unknown>).refreshToken).toBe('[redacted]');
    expect((result.list[0] as Record<string, unknown>).name).toBe('keep');
    expect(result.id).toBe('g1');
  });
});

function fakePrismaForExport(overrides: Record<string, unknown> = {}): PrismaClient {
  const empty = { findMany: async () => [], findUnique: async () => null };
  return {
    guild: { findUnique: async () => ({ id: 'g1', name: 'Test Guild' }) },
    guildConfig: { findUnique: async () => ({ guildId: 'g1' }) },
    pluginConfig: empty,
    pluginState: empty,
    moderationCase: empty,
    moderationWarning: empty,
    moderationNote: empty,
    moderationAppeal: empty,
    automodRule: empty,
    automodEvent: empty,
    ticket: empty,
    rolePanel: empty,
    levelProfile: empty,
    enforcerPolicy: empty,
    enforcerRecord: empty,
    auditLog: empty,
    birthday: empty,
    gameAccountLink: empty,
    gameStatSnapshot: empty,
    dataRequest: { update: vi.fn(async () => ({})), updateMany: vi.fn(async () => ({ count: 1 })) },
    dataExportBlob: { upsert: vi.fn(async () => ({})) },
    ...overrides,
  } as unknown as PrismaClient;
}

describe('collectGuildExport', () => {
  it('never leaks a plugin config secret field in the exported JSON', async () => {
    const prisma = fakePrismaForExport({
      pluginConfig: {
        findMany: async () => [{ pluginId: 'ai', config: { apiKeyEnc: 'v1:super-secret', model: 'gpt-4o' } }],
      },
    });

    const data = await collectGuildExport(prisma, 'g1');
    const serialized = JSON.stringify(data);
    expect(serialized).not.toContain('super-secret');
    expect(serialized).toContain('gpt-4o');
  });

  it('includes member-shared birthdays as month/day only', async () => {
    const prisma = fakePrismaForExport({
      birthday: { findMany: async () => [{ userId: 'u1', month: 3, day: 4 }] },
    });

    const data = await collectGuildExport(prisma, 'g1');
    expect(data.birthdays).toEqual([{ userId: 'u1', month: 3, day: 4 }]);
    expect(JSON.stringify(data.birthdays)).not.toContain('year');
  });

  it('includes linked game accounts and stat snapshots (gamestats plugin)', async () => {
    const prisma = fakePrismaForExport({
      gameAccountLink: {
        findMany: async () => [
          { userId: 'u1', provider: 'STEAM', externalId: '76561198000000000', externalName: 'Player' },
        ],
      },
      gameStatSnapshot: {
        findMany: async () => [
          { userId: 'u1', game: 'dbd', stats: { escapes: 3 }, fetchedAt: new Date(0), lastError: null },
        ],
      },
    });

    const data = await collectGuildExport(prisma, 'g1');
    expect(data.gamestats).toMatchObject({
      accountLinks: [{ userId: 'u1', provider: 'STEAM', externalId: '76561198000000000' }],
      statSnapshots: [{ userId: 'u1', game: 'dbd', stats: { escapes: 3 } }],
    });
  });
});

describe('processExport', () => {
  it('marks the request RUNNING, stores the blob, and marks it DONE with a resultUrl', async () => {
    const updateCalls: unknown[] = [];
    const upsertCalls: unknown[] = [];
    const prisma = fakePrismaForExport({
      dataRequest: {
        update: vi.fn(async (args: unknown) => updateCalls.push(args)),
        updateMany: vi.fn(async (args: unknown) => {
          updateCalls.push(args);
          return { count: 1 };
        }),
      },
      dataExportBlob: { upsert: vi.fn(async (args: unknown) => upsertCalls.push(args)) },
    });

    await processExport(prisma, fakeJob({ requestId: 'req-1', guildId: 'g1', requestedBy: 'user-1' }));

    expect((updateCalls[0] as any).data.status).toBe('RUNNING');
    expect((upsertCalls[0] as any).create.requestId).toBe('req-1');
    const finalUpdate = updateCalls[updateCalls.length - 1] as any;
    expect(finalUpdate.data.status).toBe('DONE');
    expect(finalUpdate.data.resultUrl).toContain('req-1');
    expect(finalUpdate.data.completedAt).toBeInstanceOf(Date);
  });

  it('does not export for a request the API already marked FAILED', async () => {
    const upsert = vi.fn(async () => ({}));
    const update = vi.fn(async () => ({}));
    const prisma = fakePrismaForExport({
      dataRequest: {
        update,
        updateMany: vi.fn(async () => ({ count: 0 })),
        findUnique: vi.fn(async () => ({ id: 'req-1', status: 'FAILED' })),
      },
      dataExportBlob: { upsert },
    });

    await processExport(prisma, fakeJob({ requestId: 'req-1', guildId: 'g1', requestedBy: 'user-1' }));

    expect(upsert).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});

describe('processDelete', () => {
  /** `requestStatus` is the stored request's status; `null` means the row no longer exists. */
  function harness(requestStatus: string | null = 'PENDING') {
    const before = { id: 'g1', name: 'Test Guild', iconHash: null, ownerId: 'owner-1', memberCount: 5 };
    const guildDeleteCalls: unknown[] = [];
    const dataRequestCreateCalls: unknown[] = [];
    const updateCalls: unknown[] = [];

    const prisma = {
      guild: {
        findUnique: vi.fn(async () => before),
        delete: vi.fn(async (args: unknown) => guildDeleteCalls.push(args)),
        upsert: vi.fn(async () => ({ id: 'g1' })),
        update: vi.fn(async () => ({ id: 'g1' })),
      },
      guildConfig: { upsert: vi.fn(async () => ({})) },
      dataRetentionPolicy: { upsert: vi.fn(async () => ({})) },
      dataRequest: {
        update: vi.fn(async (args: unknown) => updateCalls.push(args)),
        updateMany: vi.fn(async (args: { where: { status: { not: string } } }) => {
          updateCalls.push(args);
          return { count: requestStatus !== null && requestStatus !== args.where.status.not ? 1 : 0 };
        }),
        findUnique: vi.fn(async () => (requestStatus ? { id: 'req-1', status: requestStatus } : null)),
        create: vi.fn(async (args: unknown) => {
          dataRequestCreateCalls.push(args);
          return { id: 'req-2' };
        }),
      },
    } as unknown as PrismaClient;

    return { prisma, before, guildDeleteCalls, dataRequestCreateCalls, updateCalls };
  }

  it('deletes the guild (cascading everything), re-creates a minimal shell, and records a new completed request', async () => {
    const { prisma, guildDeleteCalls, dataRequestCreateCalls, updateCalls } = harness();
    const client = { guilds: { fetch: vi.fn(async () => ({ id: 'g1' })) } } as any;
    const deps: DataRequestsWorkerDeps = {
      prisma,
      client,
      configStore: { invalidate: vi.fn(async () => undefined) },
      connection: {} as any,
      logger: { error: vi.fn() } as any,
    };

    await processDelete(deps, fakeJob({ requestId: 'req-1', guildId: 'g1', requestedBy: 'user-1' }));

    expect(guildDeleteCalls).toHaveLength(1);
    expect((updateCalls[0] as any).data.status).toBe('RUNNING');
    expect(dataRequestCreateCalls).toHaveLength(1);
    expect((dataRequestCreateCalls[0] as any).data).toMatchObject({
      guildId: 'g1',
      type: 'DELETE',
      status: 'DONE',
      requestedBy: 'user-1',
    });
  });

  function depsFor(
    prisma: PrismaClient,
    configStore: DataRequestsWorkerDeps['configStore'] = { invalidate: vi.fn(async () => undefined) },
  ): DataRequestsWorkerDeps {
    return {
      prisma,
      configStore,
      client: { guilds: { fetch: vi.fn(async () => ({ id: 'g1' })) } } as any,
      connection: {} as any,
      logger: { error: vi.fn(), warn: vi.fn() } as any,
    };
  }
  const deleteJob = () => fakeJob({ requestId: 'req-1', guildId: 'g1', requestedBy: 'user-1' });

  /** A real config store over an in-memory Redis, reading the `embeds` a guild has saved from `rows` (the "database"). */
  function cachedStore(rows: { embeds: string[] }) {
    const prisma = {
      pluginConfig: { findUnique: async () => ({ config: { embeds: rows.embeds } }) },
      guildConfig: { findUnique: async () => null },
    } as unknown as PrismaClient;
    const plugin = {
      manifest: {
        id: 'utility',
        name: 'Utility',
        configSchema: z.object({ embeds: z.array(z.string()) }),
        defaultConfig: { embeds: [] },
      },
      commands: [],
    } as unknown as Plugin;
    const entries = new Map<string, string>();
    const redis = {
      get: async (key: string) => entries.get(key) ?? null,
      set: async (key: string, value: string) => entries.set(key, value),
      del: async (...keys: string[]) => keys.forEach((key) => entries.delete(key)),
    } as unknown as Redis;
    return new GuildConfigStore(prisma, redis, new PluginRegistry([plugin]));
  }

  it('stops serving the deleted settings before the guild can be saved to again', async () => {
    const { prisma } = harness();
    const rows = { embeds: ['old'] };
    const store = cachedStore(rows);
    (prisma.guild.delete as any) = vi.fn(async () => {
      await store.getConfig('g1', 'utility'); // cached right up to the delete
      rows.embeds = [];
    });
    let seenWhenRecreated: unknown;
    (prisma.guild.upsert as any) = vi.fn(async () => {
      seenWhenRecreated = await store.getConfig('g1', 'utility');
      return { id: 'g1' };
    });

    await processDelete(depsFor(prisma, store), deleteJob());

    expect(seenWhenRecreated).toEqual({ embeds: [] });
    expect(await store.getConfig('g1', 'utility')).toEqual({ embeds: [] });
  });

  it('drops old settings cached by a read that finishes while the guild is being re-created', async () => {
    const { prisma } = harness();
    const rows = { embeds: ['old'] };
    const store = cachedStore(rows);
    (prisma.guild.upsert as any) = vi.fn(async () => {
      await store.getConfig('g1', 'utility');
      rows.embeds = [];
      return { id: 'g1' };
    });

    await processDelete(depsFor(prisma, store), deleteJob());

    expect(await store.getConfig('g1', 'utility')).toEqual({ embeds: [] });
  });

  it('clears the config cache even when re-creating the guild fails after the delete', async () => {
    const { prisma } = harness();
    (prisma.guild.upsert as any) = vi.fn(async () => {
      throw new Error('database down');
    });
    const configStore = { invalidate: vi.fn(async () => undefined) };

    await expect(processDelete(depsFor(prisma, configStore), deleteJob())).rejects.toThrow('database down');

    expect(configStore.invalidate).toHaveBeenLastCalledWith('g1');
  });

  it('still records the delete as done, and logs, when the config cache cannot be cleared', async () => {
    const { prisma, dataRequestCreateCalls } = harness();
    const deps = depsFor(prisma, {
      invalidate: vi.fn(async () => {
        throw new Error('redis down');
      }),
    });

    await processDelete(deps, deleteJob());

    expect(dataRequestCreateCalls).toHaveLength(1);
    expect(deps.logger.error).toHaveBeenCalled();
  });

  it('deletes nothing when the API already told the admin the request failed', async () => {
    const { prisma, guildDeleteCalls, dataRequestCreateCalls } = harness('FAILED');

    await processDelete(depsFor(prisma), deleteJob());

    expect(guildDeleteCalls).toHaveLength(0);
    expect(dataRequestCreateCalls).toHaveLength(0);
  });

  it('still finishes a re-run whose request row the cascade already removed', async () => {
    const { prisma, dataRequestCreateCalls } = harness(null);

    await processDelete(depsFor(prisma), deleteJob());

    expect(dataRequestCreateCalls).toHaveLength(1);
  });

  it('deletes nothing when the request status cannot be read', async () => {
    const { prisma, guildDeleteCalls } = harness();
    (prisma.dataRequest.updateMany as any) = vi.fn(async () => {
      throw new Error('database down');
    });

    await expect(processDelete(depsFor(prisma), deleteJob())).rejects.toThrow('database down');

    expect(guildDeleteCalls).toHaveLength(0);
  });

  it('marks the request FAILED (does not delete) when the guild is already gone', async () => {
    const { prisma, guildDeleteCalls, updateCalls } = harness();
    (prisma.guild.findUnique as any) = vi.fn(async () => null);
    const client = { guilds: { fetch: vi.fn(async () => null) } } as any;
    const deps: DataRequestsWorkerDeps = {
      prisma,
      client,
      configStore: { invalidate: vi.fn(async () => undefined) },
      connection: {} as any,
      logger: { error: vi.fn() } as any,
    };

    await processDelete(
      deps,
      fakeJob({ requestId: 'req-1', guildId: 'missing-guild', requestedBy: 'user-1' }),
    );

    expect(guildDeleteCalls).toHaveLength(0);
    expect((updateCalls[0] as any).data.status).toBe('FAILED');
  });
});
