const UNKNOWN_COUNTS = 'upstream reported unknown token counts';

function tokenCount(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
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
export function normalizeReportedUsage(raw, { reportsCost = false, canonical = false } = {}) {
  if (canonical) {
    if (!raw?.reason && tokenCount(raw?.input) !== null && tokenCount(raw?.output) !== null) {
      return { usage: raw, usageReason: null };
    }
    return unknownUsage(tokenCount(raw?.costUsd), 'the failed source did not report token counts');
  }
  if (!raw || typeof raw !== 'object') return { usage: null, usageReason: null };
  const costUsd = reportedCostUsd(raw, reportsCost);
  if (raw.keysmith_usage === 'unknown') {
    return unknownUsage(costUsd, typeof raw.reason === 'string' && raw.reason ? raw.reason : UNKNOWN_COUNTS);
  }

  const inputValue = raw.input_tokens ?? raw.input;
  const outputValue = raw.completion_tokens ?? raw.output_tokens ?? raw.output;
  const readValue = raw.prompt_tokens_details?.cached_tokens ?? raw.cached_tokens ?? raw.cache_read_input_tokens ?? raw.cacheRead;
  const writeValue = raw.prompt_tokens_details?.cache_creation_tokens ?? raw.cache_creation_input_tokens ?? raw.cacheWrite;
  const prompt = tokenCount(raw.prompt_tokens);
  const rawInput = prompt ?? tokenCount(inputValue);
  const output = tokenCount(outputValue);
  const cacheRead = tokenCount(readValue);
  const cacheWrite = tokenCount(writeValue);
  if ([rawInput, output, cacheRead, cacheWrite].every((value) => value === null)) {
    const hasReport = [raw.prompt_tokens, inputValue, outputValue, readValue, writeValue, raw.total_tokens].some((value) => value != null);
    return hasReport || costUsd !== null ? unknownUsage(costUsd, UNKNOWN_COUNTS) : { usage: null, usageReason: null };
  }

  // Anthropic input excludes cache; OpenAI prompt_tokens already includes it.
  const addCache = prompt === null && (raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null);
  const input = (rawInput ?? 0) + (addCache ? (cacheRead ?? 0) + (cacheWrite ?? 0) : 0);
  if (tokenCount(input) === null) return unknownUsage(costUsd, UNKNOWN_COUNTS);
  const usage = { input, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 };
  if (costUsd !== null) usage.costUsd = costUsd;
  const cacheWrite1h = tokenCount(raw.cache_creation?.ephemeral_1h_input_tokens);
  if (cacheWrite1h > 0) usage.cacheWrite1h = cacheWrite1h;
  if (prompt !== null) Object.defineProperty(usage, 'cacheInclusive', { value: true, enumerable: false });
  const total = tokenCount(raw.total_tokens);
  if (total !== null) Object.defineProperty(usage, 'total', { value: total, enumerable: false });
  return { usage, usageReason: null };
}
