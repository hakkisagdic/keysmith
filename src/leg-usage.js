/**
 * What ONE leg used (one source, one request, every run the adapter made for it), as one frozen value, and
 * the only functions that build, add and read it. `null` in place of a value: nothing was said. `undefined`:
 * no leg ran. No function here throws; a report that cannot be read is an unknown one, never a zero.
 *
 *   input, output           always; every token charged, the cache's included in `input`
 *   cacheRead, cacheWrite   always; parts of `input` (`cacheWrite1h`, when there is one, of `cacheWrite`)
 *   reasoning               information only, in no count
 *   unsplit                 tokens known only as a total, IN ADDITION to input + output
 *   costUsd                 the provider's own cost; 0 is a real zero
 *   reason                  a count is missing, and why; redacted, at most 200 characters
 *   cacheInclusive          `true` when the provider's input count held the cache; never stored
 */
import { truncate } from './util.js';

const COUNTS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'unsplit'];
const ALWAYS = new Set(['input', 'output', 'cacheRead', 'cacheWrite']);
const SILENT = 'no token counts were reported';
const NULLS = 'the token counts were null';
const MALFORMED = 'a token count was malformed';
const UNREADABLE = 'the usage report could not be read';
const made = new WeakSet(); // the values built here: no other object is taken for one unchecked

const isObject = (x) => x !== null && typeof x === 'object';
const valid = (n) => n >= 0; // false for undefined (not sent) and NaN (malformed)
const finite = (n) => Math.min(n || 0, Number.MAX_VALUE);
const reasonOf = (x, otherwise) => (typeof x === 'string' && truncate(x.trim(), 200)) || otherwise;

function safely(fn, otherwise) {
  try {
    return fn();
  } catch {
    return otherwise;
  }
}

function make(v) {
  const out = {};
  for (const k of COUNTS) {
    const n = k === 'cacheWrite1h' ? Math.min(finite(v[k]), out.cacheWrite) : finite(v[k]);
    if (n > 0 || ALWAYS.has(k)) out[k] = n;
  }
  if (v.costUsd != null) out.costUsd = finite(v.costUsd);
  if (v.reason) out.reason = reasonOf(v.reason, SILENT);
  if (v.cacheInclusive) out.cacheInclusive = true;
  made.add(Object.freeze(out));
  return out;
}

/** One count: undefined when it was not sent, NaN when it is no count. */
function count(x) {
  if (x == null) return undefined;
  const n = typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : x;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : NaN;
}

/** A cost the provider named, or undefined: a number >= 0, also as text (`"4.2e-5"`). */
function costNumber(x) {
  const n = typeof x === 'string' && /^\d+(\.\d+)?(e[+-]?\d+)?$/i.test(x) ? Number(x) : x;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/* ------------------------------------------------------------------- build */

const HARNESS = {
  cli: true,
  input: ['inputTokens', 'input_tokens', 'prompt_tokens', 'input', 'tokensIn'],
  output: ['outputTokens', 'output_tokens', 'completion_tokens', 'output', 'tokensOut'],
  cacheRead: ['cacheReadTokens', 'cache_read_input_tokens', 'cache_read_tokens', 'cached_tokens', 'cached_input_tokens', 'cached', 'cacheReads', 'cacheRead', 'cache.read'],
  cacheWrite: ['cacheWriteTokens', 'cache_creation_input_tokens', 'cache_write_tokens', 'cacheWrites', 'cacheWrite', 'cache.write'],
  reasoning: ['reasoning_output_tokens', 'reasoningTokens', 'reasoning_tokens', 'thoughts'],
  total: ['total', 'total_tokens'],
};

/**
 * The names each provider uses, in the order they are asked. `cli`: an all-zero report says nothing, because an
 * agent run cannot cost 0 tokens. `exclusive`: the input count leaves the cache out. `thoughts`: the reasoning
 * count stands beside the output count, not in it. `tool`: tool-use prompts, billed as input beside the prompt count.
 */
const DIALECTS = {
  openai: {
    input: ['prompt_tokens', 'input_tokens', 'input'],
    output: ['completion_tokens', 'output_tokens', 'output'],
    cacheRead: ['input_tokens_details.cached_tokens', 'prompt_tokens_details.cached_tokens', 'cached_tokens', 'cache_read_tokens', 'cacheRead', 'cache_read_input_tokens'],
    cacheWrite: ['input_tokens_details.cache_write_tokens', 'prompt_tokens_details.cache_creation_tokens', 'cache_write_tokens', 'cacheWrite', 'cache_creation_input_tokens'],
    cacheWrite1h: ['cache_creation.ephemeral_1h_input_tokens'],
    reasoning: ['output_tokens_details.reasoning_tokens', 'completion_tokens_details.reasoning_tokens', 'reasoning_tokens'],
    total: ['total_tokens', 'total'],
  },
  anthropic: {
    exclusive: true,
    input: ['input_tokens'],
    output: ['output_tokens'],
    cacheRead: ['cache_read_input_tokens'],
    cacheWrite: ['cache_creation_input_tokens'],
    cacheWrite1h: ['cache_creation.ephemeral_1h_input_tokens'],
    total: ['total_tokens'],
  },
  harness: HARNESS,
  'harness-exclusive': { ...HARNESS, exclusive: true },
  'gemini-stats': { cli: true, thoughts: true, input: ['prompt', 'input'], output: ['candidates', 'output'], cacheRead: ['cached'], reasoning: ['thoughts'], tool: ['tool'], total: ['total'] },
  'gemini-live': {
    thoughts: true,
    input: ['promptTokenCount'],
    output: ['responseTokenCount', 'candidatesTokenCount'],
    cacheRead: ['cachedContentTokenCount'],
    reasoning: ['thoughtsTokenCount'],
    tool: ['toolUsePromptTokenCount'],
    total: ['totalTokenCount'],
  },
};

const at = (raw, key) => key.split('.').reduce((o, k) => o?.[k], raw);

/** The first of `keys` that was sent, and its count. A cache name with 0 does not hide a later one that has tokens. */
function first(raw, keys = [], skipZero = false) {
  let n;
  for (const key of keys) {
    const found = count(at(raw, key));
    if (found === undefined) continue;
    if (found !== 0 || !skipZero) return { key, n: found };
    n = 0;
  }
  return { key: null, n };
}

/**
 * A provider's own usage object (for `gemini-stats` one model's `tokens`, for `gemini-live` the
 * `usageMetadata`) as a value, or null when it says nothing. The only reader of provider field names.
 */
export function fromProvider(raw, opts) {
  return safely(() => read(raw, opts), unknownUsage(UNREADABLE));
}

function read(raw, opts) {
  const d = Object.hasOwn(DIALECTS, opts?.dialect) ? DIALECTS[opts.dialect] : null;
  if (raw == null || (d?.cli && !isObject(raw))) return null; // a parser tries many fields of a line: a word in one is no report
  if (!d || !isObject(raw)) return unknownUsage(UNREADABLE);
  const input = first(raw, d.input);
  const output = first(raw, d.output);
  const cacheRead = first(raw, d.cacheRead, true);
  const cacheWrite = first(raw, d.cacheWrite, true);
  const write1h = first(raw, d.cacheWrite1h, true);
  const reasoning = first(raw, d.reasoning, true);
  const written = Math.max(cacheWrite.n || 0, write1h.n || 0);
  const cache = (cacheRead.n || 0) + written;
  // Anthropic's cache names beside `input_tokens` mean its uncached count, unless a cache detail says otherwise.
  const anthropicCache = [count(raw.cache_read_input_tokens), count(raw.cache_creation_input_tokens), write1h.n].some((n) => n > 0 || Number.isNaN(n));
  const noDetail = [null, 'cache_read_input_tokens'].includes(cacheRead.key) && [null, 'cache_creation_input_tokens'].includes(cacheWrite.key);
  const beside = d === DIALECTS.openai && input.key !== 'prompt_tokens' && anthropicCache && noDetail;
  const exclusive = d.exclusive || beside;
  // Without a readable input count the cache is the part of it that is known.
  let inTokens = valid(input.n) ? input.n + (exclusive ? cache : 0) : cache;
  const thoughts = d.thoughts && output.key !== 'output' ? reasoning.n : 0;
  const outTokens = (output.n || 0) + (thoughts || 0);
  const split = valid(input.n) && valid(output.n) && input.n + output.n > 0;
  const tool = first(raw, d.tool).n;
  // Beside a whole split the total says nothing new, unless a count that adds to the split is there or malformed.
  const lost = [tool, thoughts, ...(exclusive ? [cacheRead.n, cacheWrite.n, write1h.n] : [])].some(Number.isNaN);
  const total = split && !(tool > 0) && !lost ? undefined : first(raw, d.total).n;
  // Tool prompts are added as far as the total leaves room for them; a total below the other counts proves nothing.
  const room = total - inTokens - outTokens;
  inTokens += room >= 0 ? Math.min(tool || 0, room) : tool || 0;
  const unsplit = Math.max(0, (total || 0) - inTokens - outTokens);
  const costUsd = opts.reportsCost ? costNumber(raw.cost) : undefined;
  const said = [input.n, output.n, total].some(valid) || inTokens > 0 || outTokens > 0;
  const malformed = [input.n, output.n, cacheRead.n, cacheWrite.n, write1h.n, reasoning.n, tool, total].some(Number.isNaN);
  let reason = '';
  if (raw.keysmith_usage === 'unknown') reason = reasonOf(raw.reason, SILENT);
  else if (malformed) reason = MALFORMED;
  else if (!said) {
    const nulls = [...d.input, ...d.output, ...d.total].some((key) => at(raw, key) === null);
    reason = reasonOf(raw.reason, nulls ? NULLS : costUsd !== undefined ? SILENT : '');
    if (!reason) return null;
  } else if (d.cli && inTokens + outTokens + unsplit === 0) {
    if (costUsd === undefined) return null;
    reason = SILENT;
  }
  const cacheInclusive = d === DIALECTS.openai && valid(input.n) && !exclusive;
  return make({ input: inTokens, output: outTokens, cacheRead: cacheRead.n, cacheWrite: written, cacheWrite1h: write1h.n, reasoning: reasoning.n, unsplit, costUsd, reason, cacheInclusive });
}

export function unknownUsage(reason, opts) {
  return make({ reason: reasonOf(reason, SILENT), costUsd: safely(() => costNumber(opts?.costUsd), undefined) });
}

export function zeroUsage() {
  return make({});
}

/** The door for a canonical object (an adapter event's, `e.usage`): a value as it is, a plain one checked; null stays null. */
export function usageOf(x) {
  if (x == null || made.has(x)) return x ?? null;
  return isObject(x) ? safely(() => checked(x, true), unknownUsage(UNREADABLE)) : unknownUsage(UNREADABLE);
}

function checked(x, withTotal) {
  const v = {};
  for (const k of COUNTS) v[k] = count(x[k]);
  const nan = COUNTS.some((k) => x[k] === null || Number.isNaN(v[k]));
  if (withTotal && !v.input && !v.output) v.unsplit = v.unsplit || (count(x.total) ?? v.unsplit); // removed in slice 6
  const costUsd = costNumber(x.costUsd);
  const malformed = nan || Number.isNaN(v.unsplit);
  const said = costUsd !== undefined || Object.values(v).some((n) => n !== undefined);
  if (!said && !malformed && !x.reason) return null;
  const silent = !Object.values(v).some((n) => n !== undefined);
  const reason = x.reason ? reasonOf(x.reason, SILENT) : malformed ? MALFORMED : silent ? SILENT : '';
  return make({ ...v, costUsd, reason, cacheInclusive: x.cacheInclusive === true });
}

/** The value of a `usage` or a `usage_unknown` event; null for any other event. */
export function usageOfEvent(evt) {
  return safely(() => (evt?.type === 'usage' ? usageOf(evt.usage) : evt?.type === 'usage_unknown' ? unknownUsage(evt.reason, evt) : null), unknownUsage(UNREADABLE));
}

/* ----------------------------------------------------------------- combine */

function combine(a, b, f, costUsd, reason) {
  const v = Object.fromEntries(COUNTS.map((k) => [k, f(a[k] || 0, b[k] || 0)]));
  return { ...v, costUsd, reason, cacheInclusive: a.cacheInclusive || b.cacheInclusive };
}

const bothCosts = (a, b, f) => (a.costUsd === undefined ? b.costUsd : b.costUsd === undefined ? a.costUsd : f(a.costUsd, b.costUsd));

/** Two reports of the SAME run: per field the larger; a total that its split follows is counted once; a reason stays. */
export function mergeReports(a, b) {
  const x = usageOf(a);
  const y = usageOf(b);
  if (!x || !y) return x || y;
  const v = combine(x, y, Math.max, bothCosts(x, y, Math.max), [x.reason, y.reason].filter(Boolean).sort()[0]);
  v.unsplit = Math.max(0, Math.max(tokensOf(x), tokensOf(y)) - v.input - v.output);
  return make(v);
}

/**
 * DIFFERENT runs, models or legs: every count adds, the first reason stays. The cost stays only when every part
 * with tokens named one: a sum that holds a part nobody priced has no reported cost.
 */
export function sumUsage(a, b) {
  const x = usageOf(a);
  const y = usageOf(b);
  if (!x || !y) return x || y;
  const add = (m, n) => m + n;
  const unpriced = [x, y].some((u) => tokensOf(u) > 0 && u.costUsd === undefined);
  return make(combine(x, y, add, unpriced ? undefined : bothCosts(x, y, add), x.reason || y.reason));
}

/** What a running total added since `before`; null when nothing. A total that was split since (or the reverse) adds nothing. */
export function lessUsage(total, before) {
  const t = usageOf(total);
  const b = usageOf(before);
  if (!t || !b) return t;
  const more = (k) => Math.max(0, (t[k] || 0) - (b[k] || 0));
  const gone = (k) => Math.max(0, (b[k] || 0) - (t[k] || 0));
  const v = Object.fromEntries(COUNTS.map((k) => [k, more(k)]));
  v.input = Math.max(0, more('input') - gone('unsplit'));
  v.output = Math.max(0, more('output') - Math.max(0, gone('unsplit') - more('input')));
  v.unsplit = Math.max(0, more('unsplit') - gone('input') - gone('output'));
  if (gone('unsplit') > 0) {
    // Tokens taken off above take their cache and reasoning with them: both are parts of what is left.
    v.cacheRead = Math.min(v.cacheRead, v.input);
    v.cacheWrite = Math.min(v.cacheWrite, v.input - v.cacheRead);
    v.cacheWrite1h = Math.min(v.cacheWrite1h, v.cacheWrite);
    v.reasoning = Math.min(v.reasoning, v.output);
  }
  const left = COUNTS.some((k) => v[k] > 0) || more('costUsd') > 0;
  if (!left && (!t.reason || t.reason === b.reason)) return null;
  return make({ ...v, costUsd: t.costUsd === undefined ? undefined : more('costUsd'), reason: t.reason, cacheInclusive: t.cacheInclusive });
}

/* -------------------------------------------------------------------- read */

/** `known`, `partial` (some counts and a reason) or `unknown` (no count, or nothing said). */
export function kindOf(u) {
  const v = usageOf(u);
  if (!v) return 'unknown';
  return !v.reason ? 'known' : tokensOf(v) > 0 ? 'partial' : 'unknown';
}

export function tokensOf(u) {
  const v = usageOf(u);
  return v ? finite(v.input + v.output + (v.unsplit || 0)) : 0;
}
