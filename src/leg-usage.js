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
 *   costUsdMin              instead of costUsd: the cost some of its runs named, a lower bound of the whole
 *   reason                  a count is missing, and why; redacted, at most 200 characters
 *   cacheInclusive          `true` when the provider's input count held the cache; never stored
 */
import { secretsVersion } from './redact.js';
import { truncate } from './util.js';

const COUNTS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'reasoning', 'unsplit'];
const ALWAYS = new Set(['input', 'output', 'cacheRead', 'cacheWrite']);
const SILENT = 'no token counts were reported';
const NULLS = 'the token counts were null';
const MALFORMED = 'a token count was malformed';
const UNREADABLE = 'the usage report could not be read';
const ONE_SIDE = 'only a part of the token counts was reported';
const ONLY_TOTAL = 'only a total was reported';
const PART_TOTAL = 'some tokens were reported only as a total';
const LATE_COST = 'a cost was named for tokens that were reported before';
const made = new WeakSet(); // the values built here: no other object is taken for one unchecked

const isObject = (x) => x !== null && typeof x === 'object';
const valid = (n) => n >= 0; // false for undefined (not sent) and NaN (malformed)
const finite = (n) => Math.min(n || 0, Number.MAX_VALUE);

/**
 * The reason as it may be printed. A report reads the same few of them from every row of the log, and looking for
 * every registered key in each held the gateway for minutes: what was read is kept until a key comes or goes.
 */
const REASONS = { version: -1, read: new Map() };
function reasonOf(x, otherwise) {
  if (typeof x !== 'string') return otherwise;
  if (REASONS.version !== secretsVersion() || REASONS.read.size >= 500) {
    REASONS.version = secretsVersion();
    REASONS.read.clear();
  }
  let text = REASONS.read.get(x);
  if (text === undefined) {
    text = truncate(x.trim(), 200);
    if (x.length <= 1000) REASONS.read.set(x, text);
  }
  return text || otherwise;
}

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
  if (v.costUsd != null) out.costUsd = finite(roundUsd(v.costUsd));
  else if (v.costUsdMin != null) out.costUsdMin = finite(roundUsd(v.costUsdMin));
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
 * `whole`: the report is a finished answer's, so an input or output count that is not in it is missing, not still to come.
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
  } else if (opts.whole && total === undefined && !(valid(input.n) && valid(output.n))) reason = ONE_SIDE;
  const cacheInclusive = d === DIALECTS.openai && valid(input.n) && !exclusive;
  return make({ input: inTokens, output: outTokens, cacheRead: cacheRead.n, cacheWrite: written, cacheWrite1h: write1h.n, reasoning: reasoning.n, unsplit, costUsd, reason, cacheInclusive });
}

const IN_FRAME = { 'gemini-live': ['usageMetadata'] };

/**
 * The report a provider's frame (or whole body) holds, its error's too, read by `fromProvider` with the same options; null
 * when it holds none. A frame that could not be parsed is given as its text: when that names a report, there is one nobody can read.
 */
export function fromFrame(frame, opts) {
  return safely(() => {
    const places = Object.hasOwn(IN_FRAME, opts?.dialect) ? IN_FRAME[opts.dialect] : ['usage', 'message.usage', 'error.usage'];
    if (typeof frame === 'string') return frame.includes(`"${places[0]}"`) ? unknownUsage(UNREADABLE) : null;
    if (!isObject(frame)) return null;
    return places.reduce((u, place) => mergeReports(u, fromProvider(at(frame, place), opts)), null);
  }, unknownUsage(UNREADABLE));
}

export function unknownUsage(reason, opts) {
  const cost = (k) => safely(() => costNumber(opts?.[k]), undefined);
  return make({ reason: reasonOf(reason, SILENT), costUsd: cost('costUsd'), costUsdMin: cost('costUsdMin') });
}

export function zeroUsage() {
  return make({});
}

/** The door for a canonical object (an adapter event's, `e.usage`): a value as it is, a plain one checked; null stays null. */
export function usageOf(x) {
  if (x == null || made.has(x)) return x ?? null;
  return isObject(x) ? safely(() => checked(x), unknownUsage(UNREADABLE)) : unknownUsage(UNREADABLE);
}

function checked(x) {
  const v = {};
  for (const k of COUNTS) v[k] = count(x[k]);
  const malformed = COUNTS.some((k) => x[k] === null || Number.isNaN(v[k]));
  const costUsd = costNumber(x.costUsd);
  const costUsdMin = costNumber(x.costUsdMin);
  const said = costUsd !== undefined || costUsdMin !== undefined || Object.values(v).some((n) => n !== undefined);
  if (!said && !malformed && !x.reason) return null;
  const silent = !Object.values(v).some((n) => n !== undefined);
  const reason = x.reason ? reasonOf(x.reason, SILENT) : malformed ? MALFORMED : silent ? SILENT : '';
  return make({ ...v, costUsd, costUsdMin, reason, cacheInclusive: x.cacheInclusive === true });
}

/** The value of a `usage` or a `usage_unknown` event; null for any other event. */
export function usageOfEvent(evt) {
  return safely(() => (evt?.type === 'usage' ? usageOf(evt.usage) : evt?.type === 'usage_unknown' ? unknownUsage(evt.reason, evt) : null), unknownUsage(UNREADABLE));
}

/* ----------------------------------------------------------------- combine */

function combine(a, b, f, cost, reason) {
  const v = Object.fromEntries(COUNTS.map((k) => [k, f(a[k] || 0, b[k] || 0)]));
  return { ...v, ...cost, reason, cacheInclusive: a.cacheInclusive || b.cacheInclusive };
}

const both = (m, n, f) => (m === undefined ? n : n === undefined ? m : f(m, n));
const named = (u) => u.costUsd ?? u.costUsdMin;

/** One run's cost out of two reports: the larger. A bound above the named cost contradicts it, and stays a bound. */
function mergedCost(a, b) {
  const costUsd = both(a.costUsd, b.costUsd, Math.max);
  const costUsdMin = both(a.costUsdMin, b.costUsdMin, Math.max);
  return costUsd === undefined || costUsdMin > costUsd ? { costUsdMin } : { costUsd };
}

/** Whether the cost of all of it is known: it was named, or there is nothing to pay for. A silent run is not free. */
const isPriced = (u) => u.costUsd !== undefined || (u.costUsdMin === undefined && !u.reason && tokensOf(u) === 0);

/** The cost of two runs together: whole when both are priced, else what was named is a lower bound. */
function summedCost(a, b) {
  const sum = both(named(a), named(b), (m, n) => m + n);
  return isPriced(a) && isPriced(b) ? { costUsd: sum } : { costUsdMin: sum };
}

/** Whether all that a part cost is booked as it was named: it named it, or it has no tokens that a price table could have priced (a total alone has no price). */
const isBooked = (u) => isPriced(u) || u.input + u.output === 0;

/** What the cost grew by, never more than it did: after tokens that named no cost, the new cost may be theirs, which the table priced, so the bound is 0. */
function grownCost(t, b) {
  if (named(t) === undefined) return {};
  const grown = isBooked(b) ? Math.max(0, roundUsd(named(t) - (named(b) ?? 0))) : 0;
  return t.costUsd !== undefined && isBooked(b) ? { costUsd: grown } : { costUsdMin: grown };
}

/** Two reports of the SAME run: per field the larger; a total that its split follows is counted once; a reason stays. */
export function mergeReports(a, b) {
  const x = usageOf(a);
  const y = usageOf(b);
  if (!x || !y) return x || y;
  const v = combine(x, y, Math.max, mergedCost(x, y), [x.reason, y.reason].filter(Boolean).sort()[0]);
  v.unsplit = Math.max(0, Math.max(tokensOf(x), tokensOf(y)) - v.input - v.output);
  return make(v);
}

/**
 * DIFFERENT runs, models or legs: every count adds, the first reason stays. `costUsd` stays only when every part
 * that has tokens or is unknown named one; beside a part nobody priced, what the others named is `costUsdMin`.
 */
export function sumUsage(a, b) {
  const x = usageOf(a);
  const y = usageOf(b);
  if (!x || !y) return x || y;
  return make(combine(x, y, (m, n) => m + n, summedCost(x, y), x.reason || y.reason));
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
  const cost = grownCost(t, b);
  const left = COUNTS.some((k) => v[k] > 0) || named(cost) > 0;
  const late = !isBooked(b) && named(t) > (named(b) ?? 0) ? LATE_COST : ''; // the table priced those tokens: the cost is marked, not booked again and not dropped
  if (!left && !late && (!t.reason || t.reason === b.reason)) return null;
  return make({ ...v, ...cost, reason: t.reason || late, cacheInclusive: t.cacheInclusive });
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

/** The whole prompt as the provider counted it, cached part included; 0 when it named only a total or nothing. */
export function promptTokensOf(u) {
  return usageOf(u)?.input ?? 0;
}

export function roundUsd(n) {
  return safely(() => Math.round((Number(n) || 0) * 1e9) / 1e9, 0);
}

/** The 1-hour cache write rate: the table's `cacheWrite1h` (0 is a price), else 2x the input rate (Anthropic's list). */
export function cacheWrite1hRate(rates) {
  return safely(() => costNumber(rates.cacheWrite1h) ?? 2 * (Number(rates.input) || 0), 0);
}

function priceParts(usage, rates) {
  const n = (x) => Math.max(0, Number(x) || 0);
  const cacheRead = n(usage?.cacheRead);
  const cacheWrite = n(usage?.cacheWrite);
  const rate = { input: Number(rates.input) || 0, output: Number(rates.output) || 0, cacheRead: Number(rates.cacheRead) || 0, cacheWrite: Number(rates.cacheWrite) || 0, write1h: cacheWrite1hRate(rates) };
  return { cacheRead, cacheWrite, write1h: Math.min(cacheWrite, n(usage?.cacheWrite1h)), rate };
}

export function tokensToUsd(usage, rates) {
  return safely(() => {
    if (!isObject(rates)) return 0;
    const { cacheRead, cacheWrite, write1h, rate } = priceParts(usage, rates);
    const uncached = Math.max(0, (Number(usage?.input) || 0) - cacheRead - cacheWrite);
    return roundUsd((uncached * rate.input + Math.max(0, Number(usage?.output) || 0) * rate.output + cacheRead * rate.cacheRead + (cacheWrite - write1h) * rate.cacheWrite + write1h * rate.write1h) / 1_000_000);
  }, 0);
}

/** What the cache saved at list price: each token read at the cache rate, less the premium of each token written. */
export function cacheSavingsUsd(usage, rates) {
  return safely(() => {
    if (!isObject(rates) || !usage) return 0;
    const { cacheRead, cacheWrite, write1h, rate } = priceParts(usage, rates);
    if (!cacheRead && !cacheWrite) return 0;
    return roundUsd((cacheRead * (rate.input - rate.cacheRead) - (cacheWrite - write1h) * (rate.cacheWrite - rate.input) - write1h * (rate.write1h - rate.input)) / 1_000_000);
  }, 0);
}

export function savingsOf(u, rates) {
  return cacheSavingsUsd(usageOf(u), rates);
}

const UNPRICED = Object.freeze({ usd: null, basis: 'unpriced', reason: 'the leg could not be priced' });

/**
 * A row's `cost` for one leg. `basis`: `metered`, `subscription` or `local`; `rates`: its line of the price table.
 * `partial: true`: `usd` is a lower bound. Some of the leg's runs named a cost the table does not reach, or the
 * table priced token counts that are incomplete (`reason` says why).
 * `limitUsd`: more than `usd`, for the spend limits only. Tokens known only as a total have no price in `usd`; a limit
 * that left them out would never be reached, so it counts them at the dearer of the input and output rates.
 */
export function costOf(u, opts) {
  return safely(() => {
    const { basis = null, rates = null } = opts ?? {};
    const v = usageOf(u);
    if (basis === 'local') return { usd: 0, basis };
    if (basis === 'metered' && v?.costUsd !== undefined) return { usd: v.costUsd, basis, reported: true };
    const onlyTotal = v?.unsplit > 0 && v.input + v.output === 0;
    const reason = v?.reason || (v?.unsplit > 0 ? (onlyTotal ? ONLY_TOTAL : PART_TOTAL) : '');
    const cap = basis === 'metered' ? limitCost(v, rates) : 0;
    const capped = (cost) => (cap > (cost.usd || 0) ? { ...cost, limitUsd: cap } : cost);
    if (basis === 'metered' && v?.costUsdMin !== undefined) {
      const table = isObject(rates) && !onlyTotal && kindOf(v) !== 'unknown' ? tokensToUsd(v, rates) : null;
      const bound = table === null || v.costUsdMin > table;
      return capped({ usd: bound ? v.costUsdMin : table, basis, ...(bound || reason ? { partial: true } : {}), ...(reason ? { reason } : {}) });
    }
    if (kindOf(v) === 'unknown') return { usd: null, basis: 'unpriced', ...(v ? { reason: v.reason } : {}) };
    if (basis === 'subscription') return { usd: 0, basis, ...(isObject(rates) && !onlyTotal ? { listUsd: tokensToUsd(v, rates) } : {}) };
    if (basis !== 'metered') return { usd: 0, basis: 'unpriced' };
    if (onlyTotal) return capped({ usd: null, basis: 'unpriced', reason: ONLY_TOTAL });
    if (!isObject(rates)) return { usd: 0, basis: 'unpriced' };
    return capped({ usd: tokensToUsd(v, rates), basis, ...(reason ? { partial: true, reason } : {}) });
  }, { ...UNPRICED });
}

/** What a value with tokens known only as a total costs at most by these rates, from the cost some of its runs named when that is above the table's; 0 when it has no such tokens, or no rate. */
function limitCost(v, rates) {
  if (!(v?.unsplit > 0) || !isObject(rates)) return 0;
  const { rate } = priceParts(v, rates);
  return roundUsd(Math.max(tokensToUsd(v, rates), v.costUsdMin || 0) + (v.unsplit * Math.max(rate.input, rate.output)) / 1_000_000);
}

/** The dollars a spend limit counts for a leg's stored `cost`. */
export function limitUsd(cost) {
  const n = (x) => (Number.isFinite(x) && x > 0 ? x : 0);
  return safely(() => Math.max(n(cost?.limitUsd), cost?.basis === 'metered' ? n(cost.usd) : 0), 0);
}

/* ------------------------------------------------------------------ answers */

/**
 * A value in the words of an answer: `chat`, `messages` (a whole Message), `messages_start` and `messages_delta` (its
 * stream's frames) or `responses`. An unknown one has the zeros and nulls its clients can read and says so
 * (`keysmith_usage`, the rule in src/protocols.js); so does a bare total on the Messages wire, which has no field for it.
 * Counts that are there are given as they are. `{ unknown: reason }` is taken for an unknown value.
 */
export function responseUsage(u, wire) {
  const write = (x) => answer(x, wire);
  return safely(() => write(typeof u?.unknown === 'string' ? unknownUsage(u.unknown) : usageOf(u)), null) ?? write(unknownUsage(UNREADABLE));
}

function answer(u, wire) {
  if (wire === 'messages_start') return { input_tokens: 0, output_tokens: 0 };
  if (!u && wire === 'messages_delta') return { output_tokens: 0 }; // nothing was said: the one count the frame must have
  const v = u ?? zeroUsage();
  const { input, output, cacheRead, cacheWrite, reasoning = 0 } = v;
  const total = tokensOf(v);
  const unknown = kindOf(v) === 'unknown';
  const mark = (reason) => ({ keysmith_usage: 'unknown', reason });
  if (wire === 'responses') {
    return {
      input_tokens: input,
      input_tokens_details: { cached_tokens: cacheRead, ...(unknown ? {} : { cache_write_tokens: cacheWrite }) },
      output_tokens: output,
      output_tokens_details: { reasoning_tokens: reasoning },
      total_tokens: total,
      ...(unknown ? mark(v.reason) : {}),
    };
  }
  if (wire === 'chat') {
    return { prompt_tokens: input, completion_tokens: output, total_tokens: total, prompt_tokens_details: { cached_tokens: cacheRead }, completion_tokens_details: { reasoning_tokens: reasoning }, ...(unknown ? mark(v.reason) : {}) };
  }
  if (unknown || (v.unsplit > 0 && input + output === 0)) {
    return { input_tokens: wire === 'messages_delta' ? null : 0, cache_creation_input_tokens: null, cache_read_input_tokens: null, output_tokens: 0, ...mark(v.reason || ONLY_TOTAL) };
  }
  // Anthropic counts the uncached input beside the cache's two counts; a provider that named its input with the cache in it keeps its own number.
  const uncached = v.cacheInclusive ? input : Math.max(0, input - cacheRead - cacheWrite);
  return { input_tokens: uncached, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output };
}

/* --------------------------------------------------------------------- row */

/** The counts of a value as a row stores them: no cost, reason or wire mark. */
const stored = (u) => Object.fromEntries(COUNTS.filter((k) => u[k] !== undefined).map((k) => [k, u[k]]));
const marks = (u) => (u.reason ? { usageReason: u.reason } : {});

const unreadRow = () => ({ usage: null, usageReason: UNREADABLE, cost: { ...UNPRICED } });
const USAGE_KEYS = [...COUNTS, 'costUsd', 'costUsdMin'];

/** A leg as a record. A bare usage is taken for a leg that has only that, so it is never read as silence. */
function asLeg(x) {
  if (!isObject(x) || made.has(x) || (!('usage' in x) && USAGE_KEYS.some((k) => k in x))) return { usage: x };
  return x;
}

function priced(price, leg, usage) {
  return safely(() => {
    const cost = typeof price === 'function' ? price(leg, usage) : costOf(usage);
    return cost.usd === null || (Number.isFinite(cost.usd) && cost.usd >= 0) ? cost : null;
  }, null) ?? { ...UNPRICED };
}

/** The request's cost: the final leg's, with what failed legs cost beside it. Unknown when the final leg's is. */
function totalCost(own, failed) {
  if (own.usd === null) return own;
  const add = (costs, k) => costs.reduce((n, c) => roundUsd(n + (c[k] || 0)), 0);
  const metered = [own, ...failed].filter((c) => c.basis === 'metered');
  const lists = [own, ...failed].filter((c) => c.listUsd !== undefined);
  const listUsd = add(lists, 'listUsd');
  const usd = add(metered, 'usd');
  const partial = metered.some((c) => c.partial);
  if (own.basis === 'metered' || usd > 0 || partial) return { usd, basis: 'metered', ...(partial ? { partial } : {}), ...(listUsd > 0 ? { listUsd } : {}), ...(own.reason ? { reason: own.reason } : {}) };
  return lists.length ? { ...own, listUsd } : own;
}

/**
 * The usage part of a row. `own`: the final leg, undefined when it was refused before it was asked; `failed`: the
 * legs before it. Each is a leg record with its `usage`. `price(leg, usage)` gives one leg's cost (costOf).
 */
export function rowFields(legs) {
  return safely(() => (isObject(legs) ? fields(legs.own, legs.failed, legs.price, {}) : null), null) ?? unreadRow();
}

function fields(own, failed, price, identity) {
  const leg = { ...identity, ...asLeg(own) };
  const ran = own !== undefined;
  if (failed != null && !Array.isArray(failed)) throw new TypeError(UNREADABLE); // the callers' unread row
  const several = failed?.length > 0;
  const said = ran ? usageOf(leg.usage) ?? (several ? unknownUsage() : null) : zeroUsage();
  const cost = priced(price, leg, said);
  if (!several) {
    if (!ran) return { cost };
    return { usage: kindOf(said) === 'unknown' ? null : stored(said), ...(said ? marks(said) : {}), cost };
  }
  const legs = failed.map((f) => {
    const x = asLeg(f) ?? {};
    const usage = usageOf(x.usage) ?? unknownUsage();
    const kept = Object.fromEntries(['target', 'kind', 'status', 'failure', 'toolMode', 'fallback', 'retries', 'requests'].filter((k) => x[k] !== undefined).map((k) => [k, x[k]]));
    return { usage, row: { ...kept, adapter: sourceOf(x), ...(x.account ? { account: x.account } : {}), usage: stored(usage), ...marks(usage), cost: priced(price, x, usage) } };
  });
  const counted = [...legs.map((l) => l.usage), ...(ran ? [said] : [])].some((u) => kindOf(u) !== 'unknown');
  const reason = said.reason || (counted ? '' : legs[0].usage.reason);
  return {
    usage: counted ? stored(legs.reduce((sum, l) => sumUsage(sum, l.usage), said)) : null,
    ...(reason ? { usageReason: reason } : {}),
    cost: totalCost(cost, legs.map((l) => l.row.cost)),
    own: { usage: stored(said), ...marks(said), cost },
    failedLegs: legs.map((l) => l.row),
  };
}

const SETTLED = new Set(['_legs', 'usage', 'usageReason', 'own', 'failedLegs', 'cost']);

/** An entry with `_legs: {own, failed}` as the row to store; any other entry unchanged. The entry names the final leg for `price`. */
export function settleRow(entry, opts) {
  return safely(() => {
    if (!isObject(entry)) return entry;
    const legs = safely(() => entry._legs, UNREADABLE);
    if (legs === undefined) return entry;
    const rest = Object.fromEntries(Object.keys(entry).filter((k) => !SETTLED.has(k)).map((k) => [k, entry[k]]));
    const { adapter, model, account, kind } = rest;
    const row = isObject(legs) ? safely(() => fields(legs.own, legs.failed, opts?.price, { adapter, model, account, kind }), null) : null;
    return { ...rest, ...(row ?? unreadRow()) };
  }, entry);
}

/** The source a failed leg names: its adapter, else the adapter part of `adapter/model`. */
function sourceOf(f) {
  if (typeof f?.adapter === 'string' && f.adapter) return f.adapter;
  return (typeof f?.target === 'string' ? f.target.split('/')[0] : '') || null;
}

const severalLegs = (row) => isObject(row) && isObject(row.own);
const failedOf = (row) => (Array.isArray(row.failedLegs) ? row.failedLegs : []);

/** The usage a stored leg or row holds; an old row's `total` is not read, as before. */
function storedUsage(leg) {
  const u = isObject(leg?.usage) ? checked({ ...leg.usage, reason: leg.usageReason || leg.usage.reason }) : null;
  return u ?? unknownUsage(leg?.usageReason);
}

/** What a failed leg's part takes from its request: who asked and how. Time, bytes and plans stay with the final leg. */
const SHARED = ['ts', 'key', 'keyLabel', 'label', 'scope', 'tag', 'client', 'face', 'via', 'stream'];

/** One part per leg of a new row, the final leg last; `[row]` for any other row. A failed leg's part has `failedLeg: true`. */
export function rowParts(row) {
  return safely(() => {
    if (!severalLegs(row)) return [row];
    const { own, failedLegs, usage, usageReason, cost, ...request } = row;
    const shared = Object.fromEntries(SHARED.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]));
    const spent = (x) => ({ usage: x?.usage ?? null, ...(x?.usageReason ? { usageReason: x.usageReason } : {}), cost: x?.cost });
    return [
      ...failedOf(row).map((f) => ({ ...shared, model: f?.target, adapter: sourceOf(f), account: f?.account ?? null, ...(f?.kind ? { kind: f.kind } : {}), status: 'error', legStatus: f?.status, failedLeg: true, ...(f?.requests === undefined ? {} : { requests: f.requests }), ...spent(f) })),
      { ...request, ...spent(own) },
    ];
  }, [row]);
}

/** Frozen counts of a part (or a whole row) for reports and the UI. An old row reads as it always did. */
export function rowCounts(part) {
  const u = safely(() => partUsage(part), unknownUsage(UNREADABLE));
  const { input, output, cacheRead, cacheWrite, unsplit = 0, reason = null } = u;
  return Object.freeze({ input, output, cacheRead, cacheWrite, unsplit, known: !reason, partial: kindOf(u) === 'partial', reason });
}

function partUsage(row) {
  if (!isObject(row)) return unknownUsage(UNREADABLE);
  const noCost = row?.cost?.usd === null;
  const marked = Boolean(row?.usageReason) || noCost;
  // Before `own`, a mark on a row with failed legs meant that the answer's own counts are unknown.
  if (!severalLegs(row) && failedOf(row ?? {}).length && marked) return unknownUsage(row.usageReason);
  const refused = ['limited', 'denied', 'blocked'].includes(row?.status) || row?.scope === 'denied';
  if (row?.usage == null && !row?.usageReason && (refused || (row?.usage === undefined && !noCost))) return zeroUsage();
  return storedUsage(row);
}

/* ------------------------------------------------------------------ limits */

const isHit = (row) => row.cache === 'hit' || row.cache === 'hit-semantic';
const extra = (u) => (Number.isFinite(u.unsplit) && u.unsplit > 0 ? u.unsplit : 0); // no old row has it

function estimate(row) {
  const bytes = (Number.isFinite(row.bytesIn) ? row.bytesIn : 0) + (Number.isFinite(row.bytesOut) ? row.bytesOut : 0);
  return { tokens: Math.max(1, Math.ceil(bytes / 4)), estimated: true };
}

/** A new row's legs as [source or null, tokens], the final one last; `estimated` when that one's are made from bytes. */
function legTokens(row) {
  if (isHit(row) || row.status === 'limited') return { legs: [], answered: true, estimated: false };
  const legs = failedOf(row).map((f) => [sourceOf(f), tokensOf(storedUsage(f))]);
  const answered = row.status === 'ok' || row.answered === true;
  const own = storedUsage(row.own);
  // A cut answer's 0/0 can be the placeholder of its first frame, as in a row of one leg.
  const estimated = answered && (kindOf(own) === 'unknown' || (tokensOf(own) === 0 && row.status !== 'ok'));
  legs.push([row.adapter, estimated ? estimate(row).tokens : tokensOf(own)]);
  return { legs, answered, estimated };
}

/**
 * What a row counts toward a key's daily tokens: `{tokens, estimated}`. Counts when it has them, else an estimate
 * from its bytes (tool-heavy JSON over-counts, the safe direction). A cache hit counts 0.
 */
export function limitTokens(row) {
  return safely(() => {
    if (!isObject(row) || isHit(row)) return { tokens: 0, estimated: false };
    if (severalLegs(row)) {
      const { legs, answered, estimated } = legTokens(row);
      if (row.usage == null && !answered) return estimate(row);
      return { tokens: finite(legs.reduce((n, [, t]) => n + t, 0)), estimated };
    }
    const u = row.usage;
    if (isObject(u) && !u.reason && Number.isFinite(u.input) && Number.isFinite(u.output) && u.input >= 0 && u.output >= 0) {
      const tokens = u.input + u.output + extra(u);
      // A cut answer's first usage frame can carry a placeholder 0/0 (Anthropic's message_start): the start of an
      // answer is not a report of nothing spent. A whole `ok` row's 0/0 is real, and an error row without the
      // `answered` mark (older rows) keeps its real counts.
      if (tokens > 0 || row.status === 'ok' || row.answered !== true) return { tokens, estimated: false };
    }
    return estimate(row);
  }, { tokens: 1, estimated: true });
}

/**
 * What a row counts toward each source, a Map of adapter id to tokens. A new row: each leg on its own source. An
 * old one, when it was answered: a failed leg's counts on the source its target names, the rest on `row.adapter`,
 * never more than the row's own total.
 */
export function limitTokensBySource(row) {
  const out = new Map();
  const add = (id, n) => {
    if (n > 0 && typeof id === 'string' && id) out.set(id, (out.get(id) || 0) + n);
  };
  safely(() => {
    if (!isObject(row) || row.status === 'limited') return;
    if (severalLegs(row)) return legTokens(row).legs.forEach(([id, n]) => add(id, n));
    const counts = (u) => isObject(u) && !u.reason && Number.isFinite(u.input) && Number.isFinite(u.output);
    if (row.status !== 'ok' && row.answered !== true && !counts(row.usage)) return;
    let rest = limitTokens(row).tokens;
    for (const f of failedOf(row)) {
      const id = sourceOf(f);
      if (!id || !counts(f?.usage)) continue;
      const take = Math.min(Math.max(0, f.usage.input + f.usage.output + extra(f.usage)), rest);
      add(id, take);
      rest -= take;
    }
    add(row.adapter, rest);
  }, undefined);
  return out;
}
