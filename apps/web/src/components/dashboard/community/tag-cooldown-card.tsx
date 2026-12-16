'use client';

import * as React from 'react';
import {
  Button,
  Card,
  CardContent,
  FormField,
  Input,
  Skeleton,
  useToast,
} from '@pavisie/ui';
import { ApiClientError } from '@/lib/dashboard/api';
import { usePluginConfig, useUpdatePluginConfig } from '@/lib/dashboard/queries';
import { ErrorState } from '../error-state';

/** Mirrors `tags` in `packages/plugins/src/community/manifest.ts`'s `configSchema` (hand-kept in sync; the dashboard doesn't depend on `@pavisie/plugins`). */
export interface CommunityTagsConfig {
  tags: {
    enabled: boolean;
    maxTags: number;
    triggerCooldownSeconds: number;
    triggersEnabled: boolean;
  };
}

export const TRIGGER_COOLDOWN_MIN = 1;
export const TRIGGER_COOLDOWN_MAX = 3600;
export const TRIGGER_COOLDOWN_INVALID =
  'Auto-responder cooldown must be a whole number of seconds between 1 and 3600.';

/** Parses the cooldown input. Returns the whole number of seconds, or null when it is blank, not whole, or outside 1-3600. */
export function parseTriggerCooldown(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const value = Number(trimmed);
  if (value < TRIGGER_COOLDOWN_MIN || value > TRIGGER_COOLDOWN_MAX) return null;
  return value;
}

/** Builds the config patch, keeping every other `tags` key, because the API replaces the whole `tags` object. */
export function buildTagCooldownPatch(
  tags: CommunityTagsConfig['tags'],
  triggerCooldownSeconds: number,
): CommunityTagsConfig {
  return { tags: { ...tags, triggerCooldownSeconds } };
}

/** Community → Tags: the per-tag auto-responder cooldown (`tags.triggerCooldownSeconds`). */
export function TagCooldownCard({ guildId }: { guildId: string }) {
  const { data, isLoading, error, refetch } = usePluginConfig<CommunityTagsConfig>(guildId, 'community');
  const update = useUpdatePluginConfig<CommunityTagsConfig>(guildId, 'community');
  const { toast } = useToast();
  // null means "not edited yet", so the saved value shows on first render (including SSR) without an effect.
  const [draft, setDraft] = React.useState<string | null>(null);

  const saved = data?.config.tags?.triggerCooldownSeconds;
  const value = draft ?? (saved !== undefined ? String(saved) : '');
  const parsed = parseTriggerCooldown(value);
  const invalid = value.trim() !== '' && parsed === null;

  function handleSave() {
    if (parsed === null || !data?.config.tags) return;
    update.mutate(buildTagCooldownPatch(data.config.tags, parsed), {
      onSuccess: () => toast({ title: 'Configuration saved', variant: 'success' }),
      onError: (err) =>
        toast({
          title: 'Could not save',
          description: err instanceof ApiClientError ? err.message : 'Please try again.',
          variant: 'destructive',
        }),
    });
  }

  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        {error ? (
          <ErrorState error={error} onRetry={() => refetch()} />
        ) : isLoading || !data ? (
          <Skeleton className="h-16 w-full" />
        ) : (
          <>
            <FormField
              label="Auto-responder cooldown (seconds)"
              htmlFor="tag-cooldown"
              error={invalid ? TRIGGER_COOLDOWN_INVALID : undefined}
            >
              <Input
                id="tag-cooldown"
                type="number"
                min={TRIGGER_COOLDOWN_MIN}
                max={TRIGGER_COOLDOWN_MAX}
                step={1}
                value={value}
                onChange={(e) => setDraft(e.target.value)}
                disabled={update.isPending}
              />
            </FormField>
            <div className="flex justify-end">
              <Button
                onClick={handleSave}
                disabled={update.isPending || parsed === null || parsed === data.config.tags.triggerCooldownSeconds}
              >
                {update.isPending ? 'Saving…' : 'Save changes'}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
