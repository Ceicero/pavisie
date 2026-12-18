'use client';

import * as React from 'react';
import type { WelcomeGoodbyeDto } from '@pavisie/types/roles';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmbedPreview,
  FormField,
  Input,
  Skeleton,
  Switch,
  Textarea,
  useToast,
} from '@pavisie/ui';
import {
  useGoodbyeConfig,
  useTestGoodbye,
  useTestWelcome,
  useUpdateGoodbyeConfig,
  useUpdateWelcomeConfig,
  useWelcomeConfig,
  type WelcomeGoodbyePatch,
} from '@/lib/dashboard/roles-queries';
import { DiscordChannelSelect } from '../discord-selects';
import { ErrorState } from '../error-state';
import { ApiClientError } from '@/lib/dashboard/api';

export const IMAGE_URL_NOT_ALLOWED = 'That image URL is not allowed.';

/** Reads `embed.image.url` from a stored welcome/goodbye embed. Returns '' when there is no usable image URL. */
export function welcomeEmbedImageUrl(embed: Record<string, unknown> | null | undefined): string {
  const image = embed?.image;
  if (!image || typeof image !== 'object') return '';
  const url = (image as { url?: unknown }).url;
  return typeof url === 'string' ? url : '';
}

function isPrivateIpv4(host: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/**
 * Client-side check for the embed image URL: blank is allowed (no image); otherwise it must be an http(s) URL
 * whose host is not localhost, a private/loopback IP, or a bare hostname. The bot still runs its own public-URL
 * check when the image is set from Discord.
 */
export function isAllowedImageUrl(raw: string): boolean {
  const value = raw.trim();
  if (value === '') return true;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return false;
  }
  if (isPrivateIpv4(host)) return false;
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return false;
  if (!host.includes('.') && !host.includes(':')) return false;
  return true;
}

/**
 * Builds the embed to save from the editor fields, keeping any other stored embed keys. The image is written as
 * `image: { url }`, or removed when the field is cleared. Returns null when nothing is set.
 */
export function buildWelcomeEmbed(args: {
  existing: Record<string, unknown> | null | undefined;
  title: string;
  description: string;
  color: string;
  footer: string;
  imageUrl: string;
}): Record<string, unknown> | null {
  const { existing, title, description, color, footer } = args;
  const imageUrl = args.imageUrl.trim();
  const rest: Record<string, unknown> = { ...(existing ?? {}) };
  delete rest.title;
  delete rest.description;
  delete rest.color;
  delete rest.footer;
  delete rest.image;
  const hasContent = Boolean(title || description || imageUrl || footer);
  if (!hasContent && Object.keys(rest).length === 0) return null;
  return {
    ...rest,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    color,
    ...(footer ? { footer: { text: footer } } : {}),
    ...(imageUrl ? { image: { url: imageUrl } } : {}),
  };
}

/** Normalizes the welcome DM message for saving: blank or whitespace-only becomes null, other text is kept as typed. */
export function normalizeWelcomeDmMessage(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return raw;
}

const VARS_HINT = 'Vars: {user} {user.tag} {user.id} {server} {memberCount} {mention}';

interface SectionEditorProps {
  guildId: string;
  label: string;
  data: WelcomeGoodbyeDto | undefined;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
  onSave: (patch: WelcomeGoodbyePatch) => void;
  saving: boolean;
  onTest: (channelId?: string) => void;
  testing: boolean;
  /** Show the separate welcome DM message field. Welcome only; goodbye has no separate DM text. */
  showDmMessage?: boolean;
}

function SectionEditor({
  guildId,
  label,
  data,
  isLoading,
  error,
  onRetry,
  onSave,
  saving,
  onTest,
  testing,
  showDmMessage = false,
}: SectionEditorProps) {
  const [draft, setDraft] = React.useState<WelcomeGoodbyeDto | null>(null);
  const [embedTitle, setEmbedTitle] = React.useState('');
  const [embedDescription, setEmbedDescription] = React.useState('');
  const [embedColor, setEmbedColor] = React.useState('#e5e5e5');
  const [embedFooter, setEmbedFooter] = React.useState('');
  const [embedImage, setEmbedImage] = React.useState('');

  React.useEffect(() => {
    if (!data) return;
    setDraft(data);
    const embed = (data.embed ?? {}) as {
      title?: string;
      description?: string;
      color?: string;
      footer?: { text?: string };
    };
    setEmbedTitle(embed.title ?? '');
    setEmbedDescription(embed.description ?? '');
    setEmbedColor(embed.color ?? '#e5e5e5');
    setEmbedFooter(embed.footer?.text ?? '');
    setEmbedImage(welcomeEmbedImageUrl(data.embed));
  }, [data]);

  if (error) return <ErrorState error={error} onRetry={onRetry} />;
  if (isLoading || !draft) return <Skeleton className="h-72 w-full" />;

  const hasEmbed = Boolean(embedTitle || embedDescription || embedImage.trim() || embedFooter);
  const imageInvalid = !isAllowedImageUrl(embedImage);
  const previewVars = {
    user: 'ExampleUser',
    'user.tag': 'ExampleUser',
    server: 'Your Server',
    memberCount: '128',
  };
  const renderVars = (s: string) =>
    s.replace(/\{(\w+(\.\w+)?)\}/g, (m, key) => (previewVars as Record<string, string>)[key] ?? m);

  function handleSave() {
    onSave({
      enabled: draft!.enabled,
      channelId: draft!.channelId,
      message: draft!.message,
      dm: draft!.dm,
      ...(showDmMessage ? { dmMessage: normalizeWelcomeDmMessage(draft!.dmMessage) } : {}),
      embed: buildWelcomeEmbed({
        existing: draft!.embed,
        title: embedTitle,
        description: embedDescription,
        color: embedColor,
        footer: embedFooter,
        imageUrl: embedImage,
      }),
    });
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader>
          <CardTitle>{label}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between rounded-md border border-border p-3">
            <p className="text-sm font-medium">Enabled</p>
            <Switch
              aria-label={`Enabled: ${label}`}
              checked={draft.enabled}
              onCheckedChange={(v) => setDraft((p) => ({ ...p!, enabled: v }))}
            />
          </div>

          <FormField label="Channel">
            <DiscordChannelSelect
              guildId={guildId}
              value={draft.channelId}
              onChange={(v) => setDraft((p) => ({ ...p!, channelId: v }))}
            />
          </FormField>

          <FormField label="Message" hint={VARS_HINT}>
            <Textarea
              value={draft.message ?? ''}
              onChange={(e) => setDraft((p) => ({ ...p!, message: e.target.value || null }))}
              rows={3}
              maxLength={2000}
            />
          </FormField>

          <div className="flex items-center justify-between rounded-md border border-border p-3">
            <p className="text-sm font-medium">Also DM the member</p>
            <Switch
              aria-label="Also DM the member"
              checked={draft.dm}
              onCheckedChange={(v) => setDraft((p) => ({ ...p!, dm: v }))}
            />
          </div>

          {showDmMessage ? (
            <FormField label="DM message" hint={`Leave blank to use the channel message. ${VARS_HINT}`}>
              <Textarea
                value={draft.dmMessage ?? ''}
                onChange={(e) => setDraft((p) => ({ ...p!, dmMessage: e.target.value || null }))}
                rows={3}
                maxLength={2000}
              />
            </FormField>
          ) : null}

          <div className="space-y-3 rounded-md border border-border p-3">
            <p className="text-sm font-medium">Embed (optional)</p>
            <FormField label="Title">
              <Input value={embedTitle} onChange={(e) => setEmbedTitle(e.target.value)} maxLength={256} />
            </FormField>
            <FormField label="Description" hint={VARS_HINT}>
              <Textarea
                value={embedDescription}
                onChange={(e) => setEmbedDescription(e.target.value)}
                rows={2}
                maxLength={2000}
              />
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Color">
                <Input
                  type="color"
                  value={embedColor}
                  onChange={(e) => setEmbedColor(e.target.value)}
                  className="h-9 w-full"
                />
              </FormField>
              <FormField label="Footer">
                <Input value={embedFooter} onChange={(e) => setEmbedFooter(e.target.value)} maxLength={256} />
              </FormField>
            </div>
            <FormField
              label="Image URL"
              hint="Public http(s) URL"
              error={imageInvalid ? IMAGE_URL_NOT_ALLOWED : undefined}
            >
              <Input
                value={embedImage}
                onChange={(e) => setEmbedImage(e.target.value)}
              />
            </FormField>
          </div>

          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => onTest(draft.channelId ?? undefined)} disabled={testing}>
              {testing ? 'Sending…' : 'Send test'}
            </Button>
            <Button onClick={handleSave} disabled={saving || imageInvalid}>
              {saving ? 'Saving…' : 'Save changes'}
            </Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Live preview</CardTitle>
        </CardHeader>
        <CardContent>
          <EmbedPreview
            content={draft.message ? renderVars(draft.message) : undefined}
            embed={
              hasEmbed
                ? {
                    title: embedTitle ? renderVars(embedTitle) : undefined,
                    description: embedDescription ? renderVars(embedDescription) : undefined,
                    color: embedColor,
                    footer: embedFooter ? { text: embedFooter } : undefined,
                    imageUrl: embedImage.trim() && !imageInvalid ? embedImage.trim() : undefined,
                  }
                : { description: '_Nothing configured yet._' }
            }
          />
        </CardContent>
      </Card>
    </div>
  );
}

export function WelcomeGoodbyeTab({ guildId }: { guildId: string }) {
  const welcome = useWelcomeConfig(guildId);
  const goodbye = useGoodbyeConfig(guildId);
  const updateWelcome = useUpdateWelcomeConfig(guildId);
  const updateGoodbye = useUpdateGoodbyeConfig(guildId);
  const testWelcome = useTestWelcome(guildId);
  const testGoodbye = useTestGoodbye(guildId);
  const { toast } = useToast();

  return (
    <div className="space-y-8">
      <SectionEditor
        guildId={guildId}
        label="Welcome message"
        showDmMessage
        data={welcome.data}
        isLoading={welcome.isLoading}
        error={welcome.error}
        onRetry={() => welcome.refetch()}
        saving={updateWelcome.isPending}
        testing={testWelcome.isPending}
        onSave={(patch) =>
          updateWelcome.mutate(patch, {
            onSuccess: () => toast({ title: 'Welcome message saved', variant: 'success' }),
            onError: (err) =>
              toast({
                title: 'Could not save',
                description: err instanceof ApiClientError ? err.message : undefined,
                variant: 'destructive',
              }),
          })
        }
        onTest={(channelId) =>
          testWelcome.mutate(channelId, {
            onSuccess: () => toast({ title: 'Test queued', variant: 'success' }),
            onError: (err) =>
              toast({
                title: 'Could not send test',
                description: err instanceof ApiClientError ? err.message : undefined,
                variant: 'destructive',
              }),
          })
        }
      />

      <SectionEditor
        guildId={guildId}
        label="Goodbye message"
        data={goodbye.data}
        isLoading={goodbye.isLoading}
        error={goodbye.error}
        onRetry={() => goodbye.refetch()}
        saving={updateGoodbye.isPending}
        testing={testGoodbye.isPending}
        onSave={(patch) =>
          updateGoodbye.mutate(patch, {
            onSuccess: () => toast({ title: 'Goodbye message saved', variant: 'success' }),
            onError: (err) =>
              toast({
                title: 'Could not save',
                description: err instanceof ApiClientError ? err.message : undefined,
                variant: 'destructive',
              }),
          })
        }
        onTest={(channelId) =>
          testGoodbye.mutate(channelId, {
            onSuccess: () => toast({ title: 'Test queued', variant: 'success' }),
            onError: (err) =>
              toast({
                title: 'Could not send test',
                description: err instanceof ApiClientError ? err.message : undefined,
                variant: 'destructive',
              }),
          })
        }
      />
    </div>
  );
}
