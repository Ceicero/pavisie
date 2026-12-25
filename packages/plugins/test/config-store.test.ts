import RedisMock from 'ioredis-mock';
import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { PlatformEvents } from '@pavisie/core';
import { GuildConfigStore, PluginRegistry, defineManifest, definePlugin } from '../src/sdk';
import { createPrismaStub } from '../src/sdk/testing';

const configSchema = z.object({
  enabled: z.boolean().default(true),
  threshold: z.number().default(5),
});

function buildModerationRegistry(): PluginRegistry {
  const manifest = defineManifest({
    id: 'moderation',
    name: 'Moderation',
    description: 'test plugin',
    category: 'moderation',
    version: '0.1.0',
    defaultEnabled: true,
    permissions: [],
    intents: [],
    requiredEnv: [],
    configSchema,
  });
  return new PluginRegistry([definePlugin({ manifest, commands: [] })]);
}

function buildAdminRegistry(): PluginRegistry {
  const manifest = defineManifest({
    id: 'admin',
    name: 'Admin',
    description: 'test plugin',
    category: 'admin',
    version: '0.1.0',
    defaultEnabled: true,
    alwaysEnabled: true,
    permissions: [],
    intents: [],
    requiredEnv: [],
    configSchema: z.object({}).passthrough(),
  });
  return new PluginRegistry([definePlugin({ manifest, commands: [] })]);
}

describe('GuildConfigStore', () => {
  it('getConfig merges stored config over manifest defaults and caches the result', async () => {
    const registry = buildModerationRegistry();
    const redis = new RedisMock();
    const { prisma, calls } = createPrismaStub({
      pluginConfig: { findUnique: async () => ({ config: { threshold: 9 } }) },
    });
    const store = new GuildConfigStore(prisma, redis, registry);

    const config = await store.getConfig('g1', 'moderation');
    expect(config).toEqual({ enabled: true, threshold: 9 });

    const findsBefore = calls.filter((c) => c.model === 'pluginConfig' && c.method === 'findUnique').length;
    await store.getConfig('g1', 'moderation'); // should hit the redis cache, not prisma again
    const findsAfter = calls.filter((c) => c.model === 'pluginConfig' && c.method === 'findUnique').length;
    expect(findsAfter).toBe(findsBefore);
  });

  it('setConfig shallow-merges the patch, persists it, invalidates the cache, and writes an audit entry', async () => {
    const registry = buildModerationRegistry();
    const redis = new RedisMock();
    let stored: Record<string, unknown> | null = null;
    const auditWrites: unknown[] = [];
    const { prisma } = createPrismaStub({
      pluginConfig: {
        findUnique: async () => (stored ? { config: stored } : null),
        upsert: async (...args: unknown[]) => {
          const { create } = args[0] as { create: { config: Record<string, unknown> } };
          stored ??= create.config;
          return { config: stored };
        },
        update: async (...args: unknown[]) => {
          const { data } = args[0] as { data: { config: Record<string, unknown> } };
          stored = data.config;
          return { config: stored };
        },
      },
      auditLog: {
        create: async (...args: unknown[]) => {
          const { data } = args[0] as { data: unknown };
          auditWrites.push(data);
          return data;
        },
      },
    });
    const store = new GuildConfigStore(prisma, redis, registry);

    const updated = await store.setConfig('g1', 'moderation', { threshold: 10 }, { id: 'u1', source: 'bot' });
    expect(updated).toEqual({ enabled: true, threshold: 10 });
    expect(auditWrites).toHaveLength(1);

    const reread = await store.getConfig('g1', 'moderation');
    expect(reread).toEqual({ enabled: true, threshold: 10 });
  });

  it('invalidate(guildId) clears the cache for every registered plugin plus the core guild config cache', async () => {
    const registry = buildModerationRegistry();
    const redis = new RedisMock();
    const { prisma } = createPrismaStub();
    const store = new GuildConfigStore(prisma, redis, registry);

    await store.getConfig('g1', 'moderation');
    await store.getGuildConfig('g1');

    expect(await redis.get('pavisie:cfg:g1:moderation')).not.toBeNull();
    expect(await redis.get('pavisie:guildcfg:g1')).not.toBeNull();

    await store.invalidate('g1');

    expect(await redis.get('pavisie:cfg:g1:moderation')).toBeNull();
    expect(await redis.get('pavisie:guildcfg:g1')).toBeNull();
  });

  it("invalidate(guildId, pluginId) clears only that plugin's cache", async () => {
    const registry = buildModerationRegistry();
    const redis = new RedisMock();
    const { prisma } = createPrismaStub();
    const store = new GuildConfigStore(prisma, redis, registry);

    await store.getConfig('g1', 'moderation');
    await store.getGuildConfig('g1');

    await store.invalidate('g1', 'moderation');

    expect(await redis.get('pavisie:cfg:g1:moderation')).toBeNull();
    expect(await redis.get('pavisie:guildcfg:g1')).not.toBeNull();
  });

  it('isEnabled returns true for alwaysEnabled plugins without touching prisma', async () => {
    const registry = buildAdminRegistry();
    const redis = new RedisMock();
    const { prisma, calls } = createPrismaStub();
    const store = new GuildConfigStore(prisma, redis, registry);

    expect(await store.isEnabled('g1', 'admin')).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('setEnabled refuses alwaysEnabled plugins', async () => {
    const registry = buildAdminRegistry();
    const redis = new RedisMock();
    const { prisma } = createPrismaStub();
    const store = new GuildConfigStore(prisma, redis, registry);

    await expect(store.setEnabled('g1', 'admin', false, { id: 'u1', source: 'bot' })).rejects.toThrow(
      /always enabled/i,
    );
  });

  it('setConfig rejects a patch with an unknown top-level key instead of silently dropping it', async () => {
    const registry = buildModerationRegistry();
    const redis = new RedisMock();
    const { prisma, calls } = createPrismaStub();
    const store = new GuildConfigStore(prisma, redis, registry);

    await expect(
      store.setConfig('g1', 'moderation', { notAField: true }, { id: 'u1', source: 'bot' }),
    ).rejects.toThrow(
      /Unknown config field\(s\): "notAField".*Valid fields for plugin "moderation": enabled, threshold/,
    );
    // Rejected before touching prisma at all — this backstop protects every caller (dashboard routes and bot
    // commands alike), not just the ones that already validate keys themselves.
    expect(calls).toHaveLength(0);
  });

  it('getGuildConfig returns platform defaults when no row exists, without writing one', async () => {
    const registry = buildModerationRegistry();
    const redis = new RedisMock();
    const { prisma, calls } = createPrismaStub({ guildConfig: { findUnique: async () => null } });
    const store = new GuildConfigStore(prisma, redis, registry);

    const config = await store.getGuildConfig('g1');
    expect(config).toMatchObject({ guildId: 'g1', locale: 'en', timezone: 'UTC', fastActions: false });
    expect(
      calls.some((c) => c.model === 'guildConfig' && (c.method === 'create' || c.method === 'upsert')),
    ).toBe(false);
  });
});

describe('GuildConfigStore writes', () => {
  const actor = { id: 'u1', source: 'dashboard' as const };
  const writes: [string, (store: GuildConfigStore) => Promise<unknown>][] = [
    ['setConfig', (store) => store.setConfig('g1', 'moderation', { threshold: 10 }, actor)],
    ['setEnabled', (store) => store.setEnabled('g1', 'moderation', false, actor)],
    ['updateGuildConfig', (store) => store.updateGuildConfig('g1', { locale: 'fr' }, actor)],
  ];

  function setUp(auditCreate: () => Promise<unknown> = async () => ({})) {
    const redis = new RedisMock();
    const del = vi.spyOn(redis, 'del');
    const events = new PlatformEvents();
    const emit = vi.spyOn(events, 'emit');
    const { prisma, calls } = createPrismaStub({
      pluginConfig: { upsert: async () => ({ config: { threshold: 7 } }) },
      guildConfig: {
        findUnique: async () => ({ guildId: 'g1', locale: 'de' }),
        upsert: async () => ({ guildId: 'g1', locale: 'fr' }),
      },
      auditLog: { create: auditCreate },
    });
    return {
      store: new GuildConfigStore(prisma, redis, buildModerationRegistry(), events),
      calls,
      del,
      emit,
    };
  }

  it.each(writes)('%s writes the change and its audit entry in one transaction', async (_name, write) => {
    const { store, calls } = setUp();
    await write(store);

    expect(calls.some((c) => c.model === 'auditLog')).toBe(true);
    expect(calls.filter((c) => !c.inTransaction)).toEqual([]);
  });

  it.each(writes)(
    '%s rejects without announcing a change when the audit write fails',
    async (_name, write) => {
      const { store, del, emit } = setUp(async () => {
        throw new Error('audit down');
      });

      await expect(write(store)).rejects.toThrow('audit down');
      expect(del).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalled();
    },
  );

  it.each(writes)('%s says the change was saved when the cache cannot be cleared', async (_name, write) => {
    const { store, del, emit } = setUp();
    del.mockRejectedValueOnce(new Error('redis down'));

    await expect(write(store)).rejects.toMatchObject({
      status: 503,
      expose: true,
      message: 'Your change was saved, but it may take up to 5 minutes to take effect.',
    });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('setConfig merges over the row it locked, not over an earlier read', async () => {
    const { store, calls } = setUp();
    await store.setConfig('g1', 'moderation', { enabled: false }, actor);

    const methods = calls.filter((c) => c.model === 'pluginConfig').map((c) => c.method);
    expect(methods).toEqual(['upsert', 'update']);
    const update = calls.find((c) => c.model === 'pluginConfig' && c.method === 'update');
    expect(update?.args[0]).toMatchObject({ data: { config: { threshold: 7, enabled: false } } });
  });

  it('updateGuildConfig audits the database row as `before`, even when the cache is out of date', async () => {
    const redis = new RedisMock();
    await redis.set('pavisie:guildcfg:g1', JSON.stringify({ guildId: 'g1', locale: 'stale' }));
    const { prisma, calls } = createPrismaStub({
      guildConfig: {
        findUnique: async () => ({ guildId: 'g1', locale: 'de' }),
        upsert: async () => ({ guildId: 'g1', locale: 'fr' }),
      },
    });
    const store = new GuildConfigStore(prisma, redis, buildModerationRegistry());

    await store.updateGuildConfig('g1', { locale: 'fr' }, actor);
    const audit = calls.find((c) => c.model === 'auditLog');
    expect(audit?.args[0]).toMatchObject({ data: { before: { locale: 'de' }, after: { locale: 'fr' } } });
  });
});
