/** Upper bound on one provider request, response body included. Must stay below the 15s refresh-lock TTL in
 * `twitch-chat/helix.ts` and `twitch-chat/broadcaster-token.ts`, so a stalled refresh ends before another process
 * can take the lock and refresh the same token. */
export const PROVIDER_TIMEOUT_MS = 10_000;

/** For requests where giving up on a slow success costs more than waiting: a chat message or an EventSub
 * subscription Twitch did accept would be sent or created again, and speech arrives as one whole mp3. */
export const PROVIDER_WRITE_TIMEOUT_MS = 30_000;

/**
 * `fetch` with a time limit, for every call to an external provider (Twitch, YouTube, Reddit, calendars, ...).
 * Node's own limit is about 5 minutes of silence, and poll jobs work through connections one at a time, so without
 * this a single stalled response holds up that provider's alerts for every server.
 *
 * The limit also covers reading the body: `res.json()` rejects too if the provider stalls half-way through.
 * Rejects with a `TimeoutError`, which callers handle like any other network failure.
 */
export function providerFetch(
  url: string,
  init: Omit<RequestInit, 'signal'> = {},
  timeoutMs = PROVIDER_TIMEOUT_MS,
): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.name === 'TimeoutError';
}

/** Thrown for a provider response that says the provider is having trouble, not that the request was wrong. */
export class ProviderUnavailableError extends Error {
  override readonly name = 'ProviderUnavailableError';

  constructor(readonly status: number) {
    super(`The provider answered HTTP ${status}.`);
  }
}

/** True for statuses that ask the caller to try again later: request timeout, rate limit, any server error. */
export function isOutageStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/** The messages Node's `fetch` uses for a network-level failure before the response (DNS, refused or reset
 * connection, TLS) and while reading its body. Other `TypeError`s, such as an unparseable URL, are our own bugs. */
const NETWORK_FAILURE_MESSAGES: ReadonlySet<string> = new Set(['fetch failed', 'terminated']);

/** True when a provider request failed because the provider was slow, unreachable or unwell. That says nothing
 * about the connection's credentials or settings, so callers should try again later rather than ask for a fix. */
export function isProviderOutage(err: unknown): boolean {
  return (
    isTimeoutError(err) ||
    err instanceof ProviderUnavailableError ||
    (err instanceof TypeError && NETWORK_FAILURE_MESSAGES.has(err.message))
  );
}
