import type Redis from 'ioredis';
import { z } from 'zod';
import { AppError, AuditAction, redisKey, ValidationError, type PlatformEvents } from '@pavisie/core';
import {
  writeAudit,
  redactForAudit,
  type GuildConfig,
  type Prisma,
  type PrismaClient,
} from '@pavisie/database';
import type { PluginId } from '@pavisie/types';
import type { PluginRegistry } from './registry';

const CACHE_TTL_SECONDS = 300;

export interface ConfigActor {
  id: string;
  source: 'bot' | 'dashboard' | 'system';
}

/** Per-guild core config (ARCHITECTURE.md §8's `GuildConfig` model, minus id/relation/timestamps). */
export interface GuildConfigData {
  guildId: string;
  locale: string;
  timezone: string;
  adminRoleIds: string[];
  modRoleIds: string[];
  helperRoleIds: string[];
  modLogChannelId: string | null;
  staffChannelId: string | null;
  appealsChannelId: string | null;
  fastActions: boolean;
  dataCollectionEnabled: boolean;
  logMessageContent: boolean;
  dmOnModeration: boolean;
  /** ISO 8601 timestamp, or null if `/setup wizard` has not been completed. */
  setupCompletedAt: string | null;
}

export type GuildConfigPatch = Partial<Omit<GuildConfigData, 'guildId'>>;

/** Platform defaults for every `GuildConfig` field (used by callers implementing "reset to default", e.g. `admin`'s `/config reset`). */
export const DEFAULT_GUILD_CONFIG: Omit<GuildConfigData, 'guildId'> = {
  locale: 'en',
  timezone: 'UTC',
  adminRoleIds: [],
  modRoleIds: [],
  helperRoleIds: [],
  modLogChannelId: null,
  staffChannelId: null,
  appealsChannelId: null,
  fastActions: false,
  dataCollectionEnabled: false,
  logMessageContent: false,
  dmOnModeration: true,
  setupCompletedAt: null,
};

function toGuildConfigData(guildId: string, row: GuildConfig | null): GuildConfigData {
  if (!row) return { guildId, ...DEFAULT_GUILD_CONFIG };
  return {
    guildId: row.guildId,
    locale: row.locale,
    timezone: row.timezone,
    adminRoleIds: row.adminRoleIds,
    modRoleIds: row.modRoleIds,
    helperRoleIds: row.helperRoleIds,
    modLogChannelId: row.modLogChannelId,
    staffChannelId: row.staffChannelId,
    appealsChannelId: row.appealsChannelId,
    fastActions: row.fastActions,
    dataCollectionEnabled: row.dataCollectionEnabled,
    logMessageContent: row.logMessageContent,
    dmOnModeration: row.dmOnModeration,
    setupCompletedAt: row.setupCompletedAt ? row.setupCompletedAt.toISOString() : null,
  };
}

function actorTypeFor(actor: ConfigActor): 'user' | 'system' {
  return actor.source === 'system' ? 'system' : 'user';
}

/**
 * Best-effort extraction of a plugin `configSchema`'s top-level key names. `configSchema` is typed as
 * `z.ZodTypeAny` (see sdk/types.ts) so a manifest is technically free to define it through `.default()` /
 * `.optional()` / `.nullable()` or a `.refine()`/`.transform()` (`ZodEffects`) — unwrap those defensively
 * (mirrors apps/api/src/lib/zod-json-schema.ts's own unwrapping) to reach the underlying `ZodObject`. Returns
 * `null` (never throws) when the schema isn't ultimately a plain object schema, so callers can fall back to
 * permissive behaviour instead of guarding against a shape we don't understand.
 */
export function configSchemaKeys(schema: z.ZodTypeAny): string[] | null {
  let current: z.ZodTypeAny = schema;
  // zod 4: `.default()`/`.prefault()`/`.optional()`/`.nullable()` wrap via `def.innerType`; `.transform()`/`.pipe()`
  // produce a `ZodPipe` whose input side is `def.in` (refinements no longer wrap — they stay the same class).
  for (let depth = 0; depth < 20; depth++) {
    if (
      current instanceof z.ZodDefault ||
      current instanceof z.ZodPrefault ||
      current instanceof z.ZodOptional ||
      current instanceof z.ZodNullable
    ) {
      current = current.def.innerType as z.ZodTypeAny;
    } else if (current instanceof z.ZodPipe) {
      current = current.def.in as z.ZodTypeAny;
    } else {
      break;
    }
  }
  return current instanceof z.ZodObject ? Object.keys(current.shape) : null;
}

/**
 * Throws a 400 {@link ValidationError} naming every top-level key of `patch` that isn't part of `pluginId`'s
 * own `configSchema`. Guards the failure mode that let a wrongly-shaped write (e.g. `{ config: {...} }` instead
 * of the bare config object) come back as a silent no-op 200 — zod objects strip unknown keys by default, so
 * the bad key was dropped, nothing changed, and the junk key still got merged into the stored raw JSON. Checked
 * against the *full* `configSchema` (secret fields included, e.g. `ai`'s `apiKeyEnc`) so a legitimate secret
 * field name is never mistaken for an unknown/typo'd key — callers that need to keep secrets out of a
 * dashboard-facing write (like the generic `/plugins/:pluginId/config` route) still do that themselves via
 * `omitSecretFields` before/after this check, as appropriate for that call site. No-ops when
 * {@link configSchemaKeys} can't determine the schema's shape.
 */
export function assertKnownConfigKeys(
  pluginId: PluginId,
  configSchema: z.ZodTypeAny,
  patch: Record<string, unknown>,
): void {
  const validKeys = configSchemaKeys(configSchema);
  if (!validKeys) return;

  const unknownKeys = Object.keys(patch).filter((key) => !validKeys.includes(key));
  if (unknownKeys.length === 0) return;

  throw new ValidationError(
    `Unknown config field(s): ${unknownKeys.map((key) => `"${key}"`).join(', ')}. Valid fields for plugin "${pluginId}": ${validKeys.join(', ')}.`,
  );
}

/**
 * Reads/writes per-guild plugin config (`PluginConfig`) and enablement (`PluginState`), plus core per-guild
 * config (`GuildConfig`) — with a shared Redis cache layer (ARCHITECTURE.md §7.4). Used by both the bot host
 * and the API so dashboard writes are visible to the bot after cache invalidation.
 */
export class GuildConfigStore {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly redis: Redis,
    private readonly registry: PluginRegistry,
    private readonly events?: PlatformEvents,
  ) {}

  private requirePlugin(pluginId: PluginId) {
    const plugin = this.registry.get(pluginId);
    if (!plugin) {
      throw new Error(`GuildConfigStore: plugin "${pluginId}" is not loaded in the registry.`);
    }
    return plugin;
  }

  private configCacheKey(guildId: string, pluginId: PluginId): string {
    return redisKey('cfg', guildId, pluginId);
  }

  private stateCacheKey(guildId: string, pluginId: PluginId): string {
    return redisKey('plugin', guildId, pluginId);
  }

  private guildConfigCacheKey(guildId: string): string {
    return redisKey('guildcfg', guildId);
  }

  /** Returns this plugin's guild config, merging the stored `PluginConfig` row (if any) over `manifest.defaultConfig`. */
  async getConfig<T = unknown>(guildId: string, pluginId: PluginId): Promise<T> {
    const plugin = this.requirePlugin(pluginId);
    const cacheKey = this.configCacheKey(guildId, pluginId);

    const cached = await this.redis.get(cacheKey);
    if (cached !== null) {
      return JSON.parse(cached) as T;
    }

    const row = await this.prisma.pluginConfig.findUnique({
      where: { guildId_pluginId: { guildId, pluginId } },
    });
    const stored = (row?.config as Record<string, unknown> | undefined) ?? {};
    const effective = plugin.manifest.configSchema.parse({
      ...(plugin.manifest.defaultConfig as Record<string, unknown>),
      ...stored,
    }) as T;

    await this.redis.set(cacheKey, JSON.stringify(effective), 'EX', CACHE_TTL_SECONDS);
    return effective;
  }

  /**
   * Shallow-merges `patch` over the currently stored raw config, validates the result against the plugin's
   * `configSchema`, and persists it together with its audit entry (before/after redacted) in one transaction.
   * Concurrent patches to the same plugin config run one after another, so neither drops the other's top-level fields.
   * Then invalidates the cache and emits `guild.configChanged` if an event bus was provided.
   */
  async setConfig<T = unknown>(
    guildId: string,
    pluginId: PluginId,
    patch: Partial<T>,
    actor: ConfigActor,
  ): Promise<T> {
    const plugin = this.requirePlugin(pluginId);
    // Backstop for every caller of this store (not just the generic dashboard config route, which already
    // checks this itself before redacting secrets) — see `assertKnownConfigKeys`'s doc comment.
    assertKnownConfigKeys(pluginId, plugin.manifest.configSchema, patch as Record<string, unknown>);
    const defaults = plugin.manifest.defaultConfig as Record<string, unknown>;

    const where = { guildId_pluginId: { guildId, pluginId } };
    const afterEffective = await this.prisma.$transaction(async (tx) => {
      // Upserting before reading takes the row lock even when there is no row yet, so a concurrent save waits
      // here and then merges over this one's result. A patch that fails validation below rolls this back.
      const locked = await tx.pluginConfig.upsert({
        where,
        create: { guildId, pluginId, config: {}, version: 1 },
        update: { version: { increment: 1 } },
      });
      const beforeRaw = (locked.config as Record<string, unknown> | null) ?? {};
      const beforeEffective = plugin.manifest.configSchema.parse({ ...defaults, ...beforeRaw });

      const mergedRaw = { ...beforeRaw, ...(patch as Record<string, unknown>) };
      const after = plugin.manifest.configSchema.parse({ ...defaults, ...mergedRaw }) as T;

      await tx.pluginConfig.update({ where, data: { config: mergedRaw as Prisma.InputJsonValue } });
      await writeAudit(tx, {
        guildId,
        actorId: actor.id,
        actorType: actorTypeFor(actor),
        action: AuditAction.PluginConfigUpdate,
        targetType: 'plugin_config',
        targetId: pluginId,
        before: redactForAudit(beforeEffective),
        after: redactForAudit(after),
        source: actor.source,
      });
      return after;
    });

    this.events?.emit('guild.configChanged', { guildId, pluginId, actorId: actor.id, source: actor.source });
    await this.invalidateAfterSave(this.invalidate(guildId, pluginId));

    return afterEffective;
  }

  /** True if `pluginId` is enabled for `guildId`. Always-enabled plugins (per manifest) short-circuit to true. */
  async isEnabled(guildId: string, pluginId: PluginId): Promise<boolean> {
    const plugin = this.requirePlugin(pluginId);
    if (plugin.manifest.alwaysEnabled) return true;

    const cacheKey = this.stateCacheKey(guildId, pluginId);
    const cached = await this.redis.get(cacheKey);
    if (cached !== null) return cached === '1';

    const row = await this.prisma.pluginState.findUnique({
      where: { guildId_pluginId: { guildId, pluginId } },
    });
    const enabled = row ? row.enabled : plugin.manifest.defaultEnabled;

    await this.redis.set(cacheKey, enabled ? '1' : '0', 'EX', CACHE_TTL_SECONDS);
    return enabled;
  }

  /** Sets a plugin's enablement for a guild; refuses always-enabled plugins. Writes `PluginState` and its audit entry in one transaction, and emits `plugin.enabled`/`plugin.disabled`. */
  async setEnabled(guildId: string, pluginId: PluginId, enabled: boolean, actor: ConfigActor): Promise<void> {
    const plugin = this.requirePlugin(pluginId);
    if (plugin.manifest.alwaysEnabled) {
      throw new Error(`Plugin "${pluginId}" is always enabled and cannot be disabled.`);
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.pluginState.upsert({
        where: { guildId_pluginId: { guildId, pluginId } },
        create: { guildId, pluginId, enabled, updatedBy: actor.id },
        update: { enabled, updatedBy: actor.id },
      });
      await writeAudit(tx, {
        guildId,
        actorId: actor.id,
        actorType: actorTypeFor(actor),
        action: enabled ? AuditAction.PluginEnable : AuditAction.PluginDisable,
        targetType: 'plugin',
        targetId: pluginId,
        source: actor.source,
      });
    });

    this.events?.emit(enabled ? 'plugin.enabled' : 'plugin.disabled', {
      guildId,
      pluginId,
      actorId: actor.id,
    });
    await this.invalidateAfterSave(this.invalidate(guildId, pluginId));
  }

  /**
   * Waits for a cache invalidation that follows a committed write. If Redis rejects it, the caller is told the
   * change is saved rather than getting a generic failure: until the cached copy expires, readers can still see
   * the old value.
   */
  private async invalidateAfterSave(invalidation: Promise<unknown>): Promise<void> {
    try {
      await invalidation;
    } catch {
      throw new AppError(
        'config_cache_stale',
        `Your change was saved, but it may take up to ${CACHE_TTL_SECONDS / 60} minutes to take effect.`,
        { status: 503, expose: true },
      );
    }
  }

  /** Deletes cached entries for one plugin in a guild, or (when `pluginId` is omitted) every plugin + the core guild config cache. */
  async invalidate(guildId: string, pluginId?: PluginId): Promise<void> {
    if (pluginId) {
      await this.redis.del(this.configCacheKey(guildId, pluginId), this.stateCacheKey(guildId, pluginId));
      return;
    }

    const keys = [this.guildConfigCacheKey(guildId)];
    for (const plugin of this.registry.list()) {
      keys.push(
        this.configCacheKey(guildId, plugin.manifest.id),
        this.stateCacheKey(guildId, plugin.manifest.id),
      );
    }
    await this.redis.del(...keys);
  }

  /** Returns the guild's core config (`GuildConfig`), or platform defaults if no row exists yet (no write performed). */
  async getGuildConfig(guildId: string): Promise<GuildConfigData> {
    const cacheKey = this.guildConfigCacheKey(guildId);
    const cached = await this.redis.get(cacheKey);
    if (cached !== null) {
      return JSON.parse(cached) as GuildConfigData;
    }

    const row = await this.prisma.guildConfig.findUnique({ where: { guildId } });
    const data = toGuildConfigData(guildId, row);
    await this.redis.set(cacheKey, JSON.stringify(data), 'EX', CACHE_TTL_SECONDS);
    return data;
  }

  /** Upserts `GuildConfig` with `patch` and writes its audit entry in one transaction, then invalidates the cache. */
  async updateGuildConfig(
    guildId: string,
    patch: GuildConfigPatch,
    actor: ConfigActor,
  ): Promise<GuildConfigData> {
    const scalarData: Prisma.GuildConfigUncheckedUpdateInput = {};
    if (patch.locale !== undefined) scalarData.locale = patch.locale;
    if (patch.timezone !== undefined) scalarData.timezone = patch.timezone;
    if (patch.adminRoleIds !== undefined) scalarData.adminRoleIds = patch.adminRoleIds;
    if (patch.modRoleIds !== undefined) scalarData.modRoleIds = patch.modRoleIds;
    if (patch.helperRoleIds !== undefined) scalarData.helperRoleIds = patch.helperRoleIds;
    if (patch.modLogChannelId !== undefined) scalarData.modLogChannelId = patch.modLogChannelId;
    if (patch.staffChannelId !== undefined) scalarData.staffChannelId = patch.staffChannelId;
    if (patch.appealsChannelId !== undefined) scalarData.appealsChannelId = patch.appealsChannelId;
    if (patch.fastActions !== undefined) scalarData.fastActions = patch.fastActions;
    if (patch.dataCollectionEnabled !== undefined)
      scalarData.dataCollectionEnabled = patch.dataCollectionEnabled;
    if (patch.logMessageContent !== undefined) scalarData.logMessageContent = patch.logMessageContent;
    if (patch.dmOnModeration !== undefined) scalarData.dmOnModeration = patch.dmOnModeration;
    if (patch.setupCompletedAt !== undefined) {
      scalarData.setupCompletedAt = patch.setupCompletedAt ? new Date(patch.setupCompletedAt) : null;
    }

    const after = await this.prisma.$transaction(async (tx) => {
      // Read from the database, not the cache, so the audit entry's `before` can't be minutes old.
      const before = toGuildConfigData(guildId, await tx.guildConfig.findUnique({ where: { guildId } }));
      const row = await tx.guildConfig.upsert({
        where: { guildId },
        // scalarData only ever holds plain scalar values (never the wrapped `{ set: ... }` operation form), so it
        // structurally satisfies the unchecked create input too; its declared type is just the (wider) update-input shape.
        create: { guildId, ...scalarData } as Prisma.GuildConfigUncheckedCreateInput,
        update: scalarData,
      });
      const updated = toGuildConfigData(guildId, row);
      await writeAudit(tx, {
        guildId,
        actorId: actor.id,
        actorType: actorTypeFor(actor),
        action: AuditAction.ConfigUpdate,
        targetType: 'guild_config',
        targetId: guildId,
        before: redactForAudit(before),
        after: redactForAudit(updated),
        source: actor.source,
      });
      return updated;
    });

    // 'admin' owns core GuildConfig; there's no plugin-specific pluginId for this change.
    this.events?.emit('guild.configChanged', {
      guildId,
      pluginId: 'admin',
      actorId: actor.id,
      source: actor.source,
    });
    await this.invalidateAfterSave(this.redis.del(this.guildConfigCacheKey(guildId)));

    return after;
  }
}
