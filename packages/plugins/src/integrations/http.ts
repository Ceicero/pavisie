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
