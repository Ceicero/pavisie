import { AlertTriangle, MessageCircle } from 'lucide-react';
import { Button, EmptyState } from '@pavisie/ui';
import { ApiClientError } from '@/lib/dashboard/api';
import { supportServerUrl } from '@/lib/site';

export interface ErrorStateProps {
  error: unknown;
  onRetry?: () => void;
  title?: string;
}

/** Standard error display for a failed query, with a human message and an optional retry button. Renders with `role="alert"` instead of EmptyState's default `role="status"`. */
export function ErrorState({ error, onRetry, title = 'Something went wrong' }: ErrorStateProps) {
  const forbidden =
    error instanceof ApiClientError && error.status === 403 && error.code === 'permission_denied';
  const description = forbidden
    ? undefined
    : error instanceof ApiClientError
      ? error.message
      : error instanceof Error
        ? error.message
        : 'An unexpected error occurred.';
  const retry = forbidden ? undefined : onRetry;
  const support = supportServerUrl();
  const hasAction = Boolean(retry) || Boolean(support);

  return (
    <EmptyState
      role="alert"
      icon={<AlertTriangle aria-hidden="true" />}
      title={forbidden && error instanceof ApiClientError ? error.message : title}
      description={description}
      action={
        hasAction ? (
          <div className="flex flex-wrap items-center justify-center gap-2">
            {retry ? (
              <Button variant="outline" onClick={retry}>
                Try again
              </Button>
            ) : null}
            {support ? (
              <Button variant="ghost" asChild>
                <a href={support} target="_blank" rel="noopener noreferrer">
                  <MessageCircle className="h-4 w-4" />
                  Get help on Discord
                </a>
              </Button>
            ) : null}
          </div>
        ) : undefined
      }
    />
  );
}
