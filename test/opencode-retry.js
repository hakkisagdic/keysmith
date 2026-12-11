/**
 * The retry rules of the clients in front of keysmith's coders, written down so the tests can
 * check an answer against them (FAB-4781). Not a test file: it runs no test of its own.
 *
 * - The ai-sdk: APICallError.isRetryable is true for 408, 409, 429 and every status >= 500; its
 *   call retries those twice by itself.
 * - opencode 1.19.5, packages/opencode/src/session/retry.ts (read from the v1.19.5 tag; the
 *   installed binary is a compiled bundle): an API error is retried when the ai-sdk calls it
 *   retryable, when its status is >= 500, or when its message or response body matches one of
 *   RETRYABLE_MESSAGE_PATTERNS below (copied as they are in that file). A retry-after header is
 *   slept on in full; without one it backs off 2, 4, 8, 16, 32 s, at most 5 times.
 */
export const SDK_RETRYABLE = (status) => status === 408 || status === 409 || status === 429 || status >= 500;

export const OPENCODE_RETRYABLE_TEXT = [
  /429|500|502|503|504|524/i,
  /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i,
  /try your request again|retry your request|resource exhausted|resource_exhausted/i,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i,
];

/** Whether opencode 1.19.5 would try the answer `status` with body `body` again. */
export function opencodeRetries(status, body) {
  if (SDK_RETRYABLE(status)) return true;
  return OPENCODE_RETRYABLE_TEXT.some((p) => p.test(String(body)));
}

/**
 * The quoted parts of the landing kit's patterns (its lib is outside this repo): a quota text ends
 * the job "deepseek exit quota" (exit 6); an auth text (and 401/403) makes it hold the key.
 */
export const KIT_QUOTA = /local limit reached|daily (cap|limit)/i;
export const KIT_AUTH = /\b401\b|\b403\b|unauthori[sz]ed|invalid (api )?key|authentication/i;
