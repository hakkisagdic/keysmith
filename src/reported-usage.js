import { redactSecrets } from './redact.js';

const UNKNOWN_COUNTS = 'upstream reported unknown token counts';

function tokenCount(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

const present = (value) => value != null;
const malformed = (value) => present(value) && tokenCount(value) === null;
const CANONICAL_DETAILS = ['cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'total'];

function reportedReason(raw) {
  return typeof raw.reason === 'string' && raw.reason ? redactSecrets(raw.reason) : UNKNOWN_COUNTS;
}

function reportedCostUsd(raw, reportsCost) {
  const cost = raw.cost;
  if (!reportsCost || (typeof cost !== 'number' && !(typeof cost === 'string' && cost.trim()))) return null;
  return tokenCount(Number(cost));
}

function unknownUsage(costUsd, reason) {
  return {
    usage: costUsd === null ? null : { input: null, output: null, costUsd },
    usageReason: reason,
  };
}

/** Keep the cost and the token-count status independent. Canonical usage already includes cache in input. */
export function normalizeReportedUsage(raw, { reportsCost = false, canonical = false, cacheExclusive } = {}) {
  if (canonical) {
    // Legacy CLI events carry a reported total alongside zero placeholders for the split.
    const totalOnly = raw?.total > 0 && raw.input === 0 && raw.output === 0 && !raw.cacheRead && !raw.cacheWrite;
    if (!raw?.reason && tokenCount(raw?.input) !== null && tokenCount(raw?.output) !== null
      && !totalOnly && !CANONICAL_DETAILS.some((field) => malformed(raw[field]))) {
      return { usage: raw, usageReason: null };
    }
    const result = unknownUsage(tokenCount(raw?.costUsd), raw?.reason ? reportedReason(raw) : UNKNOWN_COUNTS);
    // The split stays unknown (no cost from a total), but the total a total-only report spent is carried
    // beside it, as the non-canonical branch does, for the daily token count (src/quota.js).
    return totalOnly && !raw.reason && tokenCount(raw.total) !== null ? { ...result, total: raw.total } : result;
  }
  if (!raw || typeof raw !== 'object') return { usage: null, usageReason: null };
  const costUsd = reportedCostUsd(raw, reportsCost);
  if (raw.keysmith_usage === 'unknown') {
    return unknownUsage(costUsd, reportedReason(raw));
  }

  const inclusiveRead = [
    raw.input_tokens_details?.cached_tokens, raw.prompt_tokens_details?.cached_tokens,
    raw.cached_tokens, raw.cache_read_tokens,
  ];
  const inclusiveWrite = [
    raw.input_tokens_details?.cache_write_tokens, raw.prompt_tokens_details?.cache_creation_tokens, raw.cache_write_tokens,
  ];
  const inputs = [raw.prompt_tokens, raw.input_tokens, raw.input];
  const outputs = [raw.completion_tokens, raw.output_tokens, raw.output];
  const reads = [...inclusiveRead, raw.cache_read_input_tokens, raw.cacheRead];
  const writes = [...inclusiveWrite, raw.cache_creation_input_tokens, raw.cacheWrite];
  const write1h = raw.cache_creation?.ephemeral_1h_input_tokens ?? raw.cacheWrite1h;
  const reasoningCounts = [
    raw.output_tokens_details?.reasoning_tokens, raw.completion_tokens_details?.reasoning_tokens,
    raw.reasoning_tokens, raw.reasoning,
  ];
  const split = [...inputs, ...outputs, ...reads, ...writes];
  if ([...split, raw.cache_creation?.ephemeral_5m_input_tokens, raw.cache_creation?.ephemeral_1h_input_tokens,
    raw.cacheWrite1h, ...reasoningCounts, raw.total_tokens].some(malformed)) {
    return unknownUsage(costUsd, reportedReason(raw));
  }
  if (!split.some(present)) {
    const total = raw.total_tokens;
    const hasReport = [...split, write1h, ...reasoningCounts, total].some((value) => value !== undefined) || raw.reason;
    if (!hasReport && costUsd === null) return { usage: null, usageReason: null };
    const result = unknownUsage(costUsd, reportedReason(raw));
    return total != null ? { ...result, total } : result;
  }

  const cacheRead = reads.find(present) ?? 0;
  const cacheWrite = writes.find(present) ?? 0;
  const reasoning = reasoningCounts.find(present);
  // Anthropic input excludes cache. OpenAI/Responses input already includes it.
  const addCache = cacheExclusive ?? (raw.prompt_tokens == null && ![...inclusiveRead, ...inclusiveWrite].some(present)
    && (raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null));
  const input = (inputs.find(present) ?? 0) + (addCache ? cacheRead + cacheWrite : 0);
  if (tokenCount(input) === null) return unknownUsage(costUsd, reportedReason(raw));
  const usage = { input, output: outputs.find(present) ?? 0, cacheRead, cacheWrite };
  if (costUsd !== null) usage.costUsd = costUsd;
  if (write1h > 0) usage.cacheWrite1h = write1h;
  if (reasoning > 0) usage.reasoning = reasoning;
  if (raw.prompt_tokens != null && !addCache) Object.defineProperty(usage, 'cacheInclusive', { value: true, enumerable: false });
  // A total beside a split is kept hidden (never stored); beside an all-zero split it is the only count the
  // report gives, so it is stored with the row and the daily count reads it (src/quota.js `reportedTokens`).
  if (raw.total_tokens > 0 && usage.input === 0 && usage.output === 0) usage.total = raw.total_tokens;
  else if (raw.total_tokens != null) Object.defineProperty(usage, 'total', { value: raw.total_tokens, enumerable: false });
  return { usage, usageReason: null };
}
