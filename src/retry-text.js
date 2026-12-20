import { redactSecrets } from './redact.js';

/**
 * The text patterns opencode 1.19.5 (packages/opencode/src/session/retry.ts, read from the
 * v1.19.5 tag; the installed binary is a compiled bundle) retries an error on, even when the
 * status is not one the ai-sdk calls retryable. Copied as they are in that file, kept here
 * once: server.js checks a 402 body against them before it leaves keysmith, `keysmith doctor`
 * checks a configured adapter id, and test/opencode-retry.js checks an answer the same way.
 * A second copy would let a body and its guard drift apart.
 */
export const CLIENT_RETRYABLE_TEXT = [
  /429|500|502|503|504|524/i,
  /rate increased too quickly|rate limit|rate-limit|rate_limit|too many requests/i,
  /overloaded|service unavailable|service_unavailable|service-unavailable|internal error|internal_error|internal server error|server error|server_error|server-error|provider returned error|provider_returned_error|provider-returned-error/i,
  /terminated|fetch failed|failed to fetch|network[-_\s]error|upstream connect|connection error|connection refused|connection lost|socket connection was closed|socket hang up|reset before headers|getaddrinfo|enotfound|eai_again|econnrefused|econnreset|etimedout/i,
  /^timeout$|\b(?:request|response|connection|network|stream|read) (?:timeout|timed out|time out)\b/i,
  /try your request again|retry your request|resource exhausted|resource_exhausted/i,
  /\btry again (?:later|in\b)|\b(?:currently|temporarily) at capacity\b/i,
];

/** Whether the text matches a pattern opencode 1.19.5 retries an answer on. */
export function matchesClientRetryText(text) {
  const s = String(text ?? '');
  return CLIENT_RETRYABLE_TEXT.some((p) => p.test(s));
}

export function refusalText(value, fallback) {
  const text = redactSecrets(String(value ?? ''));
  return text && !matchesClientRetryText(text) && !matchesClientRetryText(JSON.stringify(text)) ? text : fallback;
}
