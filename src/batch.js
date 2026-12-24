/**
 * Batch jobs: work that can wait, sent to an upstream's Message Batches API (anthropic wire
 * only) at half the live price.
 *
 * Facts below were read from Anthropic's documentation on 2026-11-17 (batch-processing,
 * prompt-caching), not from memory:
 *  - POST {base}/messages/batches { requests: [{ custom_id, params }] }; at most 100,000
 *    requests or 256 MB; max_tokens >= 1 (0, cache pre-warming, is not allowed in a batch);
 *  - GET {base}/messages/batches/{id}: processing_status in_progress | canceling | ended,
 *    request_counts { processing, succeeded, errored, canceled, expired };
 *  - GET {base}/messages/batches/{id}/results: one JSON line per request, result.type is
 *    succeeded | errored | canceled | expired; only `succeeded` is billed; results stay 29 days;
 *  - POST {base}/messages/batches/{id}/cancel;
 *  - every token is billed at 50% of the live price, cache hits are best-effort and the
 *    discounts stack; a 1-hour cache write costs 2x the base input rate;
 *  - nothing is said about promotional credit: the first small job shows it (usage rows
 *    carry the real cost either way).
 * Everything is off unless `batch.enabled` is true in the config.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './config.js';
import { HttpAdapter } from './http-adapter.js';
import { prepareAdapter } from './gateway.js';
import { isKeyExpired, parseKeys, requestDecision } from './keys.js';
import { matchPrice, batchFactorOf, cacheWrite1hRate, roundUsd, fmtUsd, UsageLog, credentialAccount, utcMonth, parseSpendCaps } from './usage.js';
import { ClosedSources } from './closed-sources.js';
import { CircuitBreakerRegistry, resolveBreakerConfig, stoppedSourceError } from './circuit-breaker.js';
import { StoppedSources, stoppedSourcesFile } from './stopped-sources.js';
import { headerSecrets, redactSecrets, registerSecrets } from './redact.js';
import { spendRefusal, spendCapMessage, windowCapMessage } from './spend-guard.js';

export const MAX_REQUESTS = 100_000;
export const MAX_BYTES = 256 * 1024 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;
export const BATCH_FACTOR = 0.5;
const CHARS_PER_TOKEN = 3.5; // pessimistic on purpose: an estimate below the truth lets a cap be passed
const TERMINAL = new Set(['ended', 'expired', 'canceled']);
const JOB_STATUSES = new Set(['submitting', 'unanswered', 'in_progress', 'canceling', 'failed', ...TERMINAL]);
const BATCH_RUN_MS = 24 * 3_600_000; // the longest an upstream works on a batch it took
const SEND_TIMEOUT_MS = 120_000; // a send's own timeout when the adapter names none
const KEY_FP = /^fp:[0-9a-f]{8}$/;

/** How long one call to the upstream may take: the adapter's `timeoutMs`, or two minutes. */
function sendTimeoutMs(adapter) {
  const t = Number(adapter?.timeoutMs);
  return Number.isFinite(t) && t > 0 ? Math.ceil(t) : SEND_TIMEOUT_MS;
}

export class BatchError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function batchEnabled(cfg) {
  return cfg?.batch?.enabled === true;
}

export function batchDir() {
  return path.join(dataDir(), 'batch');
}

const safeName = (name) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(String(name || ''));
const jobFile = (name) => path.join(batchDir(), `${name}.json`);

export function loadJob(name) {
  if (!safeName(name)) throw new BatchError(`"${name}" is not a job name (letters, digits, . _ -; at most 64)`);
  try {
    return JSON.parse(fs.readFileSync(jobFile(name), 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') throw new BatchError(`no batch job "${name}"`, 404);
    throw new BatchError(`batch job "${name}" is unreadable: ${e.code || e.message}`);
  }
}

export function listJobs() {
  let names = [];
  try { names = fs.readdirSync(batchDir()).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)); } catch { return []; }
  const jobs = [];
  for (const n of names.sort()) {
    try { jobs.push(loadJob(n)); } catch { /* skip unreadable */ }
  }
  return jobs;
}

function saveJob(job, { exclusive = false } = {}) {
  fs.mkdirSync(batchDir(), { recursive: true, mode: 0o700 });
  const file = jobFile(job.name);
  if (exclusive) {
    fs.writeFileSync(file, JSON.stringify(job, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  } else {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(job, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
}

/** Parse the input JSONL: { custom_id, params: { model, max_tokens, messages, ... } } per line. */
export function readRequests(file) {
  let stat;
  try { stat = fs.statSync(file); } catch (e) { throw new BatchError(`${file}: ${e.code || e.message}`); }
  if (stat.size > MAX_BYTES) throw new BatchError(`${file} is ${stat.size} bytes: a batch holds at most ${MAX_BYTES} (256 MB)`);
  const rows = fs.readFileSync(file, 'utf8').split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    const at = `${file} line ${i + 1}`;
    try { return [{ row: JSON.parse(line), at }]; } catch { throw new BatchError(`${at}: not JSON`); }
  });
  return validateRequests(rows, file);
}

function validateRequests(rows, source) {
  if (!rows.length) throw new BatchError(`${source} holds no request`);
  if (rows.length > MAX_REQUESTS) throw new BatchError(`${source} holds ${rows.length} requests: a batch holds at most ${MAX_REQUESTS}`);
  const seen = new Set();
  return rows.map(({ row: r, at }) => {
    if (!r || typeof r !== 'object' || typeof r.custom_id !== 'string' || !r.custom_id) throw new BatchError(`${at}: custom_id (a string) is required`);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(r.custom_id)) throw new BatchError(`${at}: custom_id must match [a-zA-Z0-9_-]{1,64}`);
    if (seen.has(r.custom_id)) throw new BatchError(`${at}: custom_id "${r.custom_id}" is used twice`);
    seen.add(r.custom_id);
    const p = r.params;
    if (!p || typeof p !== 'object' || typeof p.model !== 'string' || !p.model) throw new BatchError(`${at}: params.model is required`);
    if (!Array.isArray(p.messages) || !p.messages.length) throw new BatchError(`${at}: params.messages is required`);
    if (!Number.isInteger(p.max_tokens) || p.max_tokens < 1) throw new BatchError(`${at}: params.max_tokens must be a whole number of at least 1 (0 is not allowed in a batch)`);
    return { custom_id: r.custom_id, params: p };
  });
}

/** The fewest tokens a cache entry needs, by model (prompt-caching docs, 2026-12-22); unknown models get the highest. */
export function cacheMinTokens(model) {
  const m = String(model || '');
  if (/(fable|mythos-5|opus-5|sonnet-5[-.][56]|haiku-5[-.]5)/.test(m)) return 512;
  if (/(opus-4-7|opus-4\.7)/.test(m)) return 2048;
  if (/(opus-4-8|sonnet-5|sonnet-4|opus-4-1|opus-4\.8)/.test(m) && !/haiku/.test(m)) return 1024;
  return 4096;
}

const hasCacheControl = (v) => JSON.stringify(v).includes('"cache_control"');
const tokensOf = (v) => Math.ceil(JSON.stringify(v ?? '').length / CHARS_PER_TOKEN);

/**
 * `--cache`: mark the system prompt once, 1-hour TTL, only where it is long enough to be cached
 * and nothing in the request carries a mark already. Returns the (possibly new) request and
 * the tokens it expects to write.
 */
export function withCache(req) {
  const p = req.params;
  if (p.system == null || hasCacheControl(p)) return { req, cachedTokens: 0 };
  if (tokensOf(p.system) < cacheMinTokens(p.model)) return { req, cachedTokens: 0 };
  const blocks = typeof p.system === 'string' ? [{ type: 'text', text: p.system }] : p.system.map((b) => ({ ...b }));
  if (!blocks.length) return { req, cachedTokens: 0 };
  blocks[blocks.length - 1].cache_control = { type: 'ephemeral', ttl: '1h' };
  return { req: { ...req, params: { ...p, system: blocks } }, cachedTokens: tokensOf(p.system) };
}

export function halfRates(rates) {
  const out = {};
  const f = batchFactorOf(rates);
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) out[k] = (Number(rates[k]) || 0) * f;
  out.cacheWrite1h = cacheWrite1hRate(rates) * f;
  return out;
}

/**
 * The most a batch can cost, before it is sent: every input token at the batch input rate
 * (a cached system prompt at the 1-hour write rate), every request answering with its
 * full max_tokens. Cache reads would only lower it.
 */
export function estimateUsd(requests, pricing, adapter, cachedTokens = new Map()) {
  let usd = 0;
  for (const r of requests) {
    const p = r.params;
    const rates = matchPrice(pricing, adapter.id, p.model, { upstreamModel: p.model });
    if (!rates) throw new BatchError(`no price for ${adapter.id}/${p.model} in the price table: a cap cannot be checked without one (add it under "pricing")`);
    const half = halfRates(rates);
    const total = tokensOf({ system: p.system, messages: p.messages, tools: p.tools });
    // A cache_control the user wrote is billed as a write (2x at most) and we cannot tell how much it
    // covers: every input token of that request is counted at the highest write rate.
    const ownMark = !cachedTokens.has(r.custom_id) && hasCacheControl(p);
    const cached = ownMark ? total : Math.min(total, cachedTokens.get(r.custom_id) || 0);
    usd += ((total - cached) * half.input + cached * half.cacheWrite1h + p.max_tokens * half.output) / 1_000_000;
  }
  return roundUsd(usd);
}

/** Cost of one succeeded result at half the live price, 1-hour cache writes at the table's 1-hour rate (2x input without one). */
export function resultUsd(usage, rates) {
  const u = usage || {};
  const half = halfRates(rates);
  const cacheRead = Number(u.cache_read_input_tokens) || 0;
  const write = Number(u.cache_creation_input_tokens) || 0;
  const write1h = Math.min(write, Number(u.cache_creation?.ephemeral_1h_input_tokens) || 0);
  const write5m = write - write1h;
  const input = Number(u.input_tokens) || 0;
  const usd =
    (input * half.input + (Number(u.output_tokens) || 0) * half.output + cacheRead * half.cacheRead + write5m * half.cacheWrite + write1h * half.cacheWrite1h) /
    1_000_000;
  return roundUsd(usd);
}

/** The adapter an id names, only when it can run a batch. */
export function batchAdapter(cfg, id) {
  const raw = Object.hasOwn(cfg.adapters ?? {}, id) ? cfg.adapters[id] : null;
  if (!raw || typeof raw !== 'object') throw new BatchError(`no adapter "${id}"`);
  if (raw.kind === 'cli' || raw.bin || raw.wire !== 'anthropic') {
    throw new BatchError(`adapter "${id}" has no batch interface: only an adapter on the anthropic wire can take a batch (Gemini and OpenAI batches are not built)`);
  }
  let prepared;
  try { prepared = prepareAdapter(id, raw); } catch (e) { throw new BatchError(`adapter "${id}": ${e.message}`); }
  registerSecrets([prepared._apiKey]);
  registerSecrets(headerSecrets(prepared.headers));
  registerSecrets(headerSecrets(prepared.mediaHeaders));
  return new HttpAdapter(id, prepared);
}

/** The key entry `--key` names (fp:<8 hex>, the 8 hex, or its label), or null when none was given. */
export function callerKey(cfg, ref) {
  if (ref == null || ref === true || ref === '') return null;
  const { entries } = parseKeys(cfg.auth?.keys);
  const s = String(ref);
  const m = s.match(/^(?:fp:)?([0-9a-fA-F]{8})$/);
  const hit = entries.filter((e) => (m && e.fp === m[1].toLowerCase()) || (e.label && e.label === s));
  if (hit.length !== 1) throw new BatchError(`--key "${s}" names ${hit.length ? 'more than one key' : 'no key'}: use fp:<8 hex> or a label from \`keysmith key list\``);
  return hit[0];
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * One write at a time in the batch directory: a job's estimate must be counted and the job file
 * written as one step across processes, or two submits can each think the room is theirs. A live
 * holder is waited for; a dead one (or an unreadable lock older than 30 s) is taken over. After
 * 30 s the submit refuses and sends nothing.
 */
function acquireBatchLock(dir, wait = true) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, '.submit.lock');
  const started = Date.now();
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      const token = crypto.randomBytes(16).toString('hex');
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() })); } finally { fs.closeSync(fd); }
      return () => {
        // Only the holder may remove the lock: a taken-over (dead) lock belongs to the new holder.
        let holder = null;
        try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* gone or torn */ }
        if (holder && holder.token && holder.token !== token) return;
        try { fs.unlinkSync(file); } catch { /* already gone */ }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder = null;
      try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* unreadable or torn */ }
      let live = false;
      if (holder && Number.isInteger(holder.pid) && holder.pid > 0) {
        live = pidAlive(holder.pid);
      } else {
        try { live = Date.now() - fs.statSync(file).mtimeMs < 30_000; } catch { live = false; }
      }
      if (!live) {
        try { fs.unlinkSync(file); } catch { /* someone else took it over */ }
        continue;
      }
      if (!wait) throw new BatchError('the batch lock is held by another submit', 503);
      if (Date.now() - started > 30_000) throw new BatchError('the batch lock is held by another submit (waited 30 s): nothing was sent, try again');
      sleepSync(50);
    }
  }
}

/**
 * The credential account a job spends. An empty, blank or padded name matches no cap and is
 * refused, never read as "none" and never replaced by the adapter's. A file that keeps no
 * account (written before the field existed) is read through its adapter; when that adapter is
 * gone too, the account cannot be told and the cap is not counted without it.
 */
function jobAccountOf(cfg, job) {
  if (typeof job?.account === 'string') {
    if (!job.account.trim() || job.account !== job.account.trim()) {
      throw new BatchError(`batch job "${job.name}" has an empty or padded account: a spend cap cannot be counted, repair or remove the file`);
    }
    return job.account;
  }
  const raw = cfg?.adapters?.[job?.adapter] ?? null;
  if (raw && typeof raw === 'object') return credentialAccount(raw);
  if (job?.account === undefined) {
    throw new BatchError(`batch job "${job?.name}" keeps no account and its adapter "${job?.adapter}" is not in the config: an account's spend cap cannot be counted, repair or remove the file`);
  }
  return null;
}

/** Cap kind ('adapter'|'account'|null) that holds for `adapter`; the same rule `checkSpendCap` uses. */
function capKindFor(c, adapterId, account) {
  if (c.kind === 'adapter') return adapterId && c.target === adapterId ? 'adapter' : null;
  if (c.kind === 'account') return account && c.target === account ? 'account' : null;
  if (c.kind === 'any') {
    if (adapterId && c.target === adapterId) return 'adapter';
    if (account && c.target === account) return 'account';
  }
  return null;
}

function spendCapReaches(cfg, adapter) {
  const adapterId = adapter?.id || null;
  const account = adapter?.account || null;
  return parseSpendCaps(cfg?.limits?.spend, cfg?.adapters).some((c) => capKindFor(c, adapterId, account));
}

/** When the period one cap counts over began: its own window, or the current UTC month. */
function capSince(window, nowMs) {
  if (window && !window.invalid && Number.isFinite(window.sinceMs)) return window.sinceMs;
  return Date.parse(`${utcMonth(nowMs)}-01T00:00:00Z`);
}

/** The key's requests on the local day of `nowMs`: the usage log and the jobs not in it yet, read on one clock. */
function todaysRequests(fp, jobs, nowMs) {
  const day = new Date(nowMs);
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).toISOString();
  const startMs = Date.parse(start);
  let n = 0;
  try {
    const groups = new UsageLog(undefined, { now: () => nowMs }).query({ by: ['key'], since: start, now: nowMs }).groups || [];
    n = groups.filter((g) => g.key === `fp:${fp}`).reduce((a, g) => a + (g.requests || 0), 0);
  } catch { /* no log yet */ }
  for (const j of jobs) {
    // A 4xx is not taken; every other unfinished job is not in the log yet: count it.
    if (j.key === `fp:${fp}` && j.status !== 'failed' && !j.usageRecorded && Date.parse(j.createdAt) >= startMs) n += j.requests;
  }
  return n;
}

/** Earlier jobs whose cost is not in the usage log yet, and that did not fail: an estimate still to come.
 *  A `submitting`/`unanswered` job may have been taken, and a batch runs for up to 24 hours, so its
 *  cost can fall after the period it was sent in: it is held for 24 hours from the latest moment
 *  the upstream could have taken it (see latestTakenMs) and then until the month (or window) they
 *  ended in is over, so it is let go only when they ended before this period began. Any older
 *  live, ended or canceled job still holds its estimate wherever it falls: it may have been billed
 *  and its results are not in the log.
 */
function pendingBatchUsd(match, { jobs, sinceMs }) {
  let usd = 0;
  for (const j of jobs) {
    if (j.usageRecorded || j.status === 'failed' || !match(j)) continue;
    if ((j.status === 'submitting' || j.status === 'unanswered') && latestTakenMs(j) + BATCH_RUN_MS < sinceMs) continue;
    const v = Number(j.estimateUsd);
    if (Number.isFinite(v) && v > 0) usd += v;
  }
  return roundUsd(usd);
}

export function pendingKeyBatchUsd(fp, nowMs, jobs = strictJobs()) {
  return pendingBatchUsd((j) => j.key === `fp:${fp}`, { jobs, sinceMs: capSince(null, nowMs) });
}

/** The latest moment the upstream could have taken a job that has no clear answer: the last time
 * the file names (reserved, sent, answer seen), plus the send's own timeout, since a request
 * still in flight (or a 502 from a proxy whose backend went on) can be taken after it. Never a
 * moment before the send ended.
 */
function latestTakenMs(j) {
  const times = [j.createdAt, j.sentAt, j.answeredAt].filter((t) => t != null).map((t) => Date.parse(t));
  const margin = Number.isInteger(j.timeoutMs) && j.timeoutMs > 0 ? j.timeoutMs : SEND_TIMEOUT_MS;
  return Math.max(...times) + margin;
}

const isIsoDate = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) && Number.isFinite(Date.parse(v));

/** What is wrong with a parsed job file as far as a cap reads it, or null. */
function jobFault(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return 'it is not an object';
  if (typeof j.adapter !== 'string' || !j.adapter.trim() || j.adapter !== j.adapter.trim()) return 'adapter is not a name';
  if (!JOB_STATUSES.has(j.status)) return 'status is unknown';
  if (!Number.isFinite(j.estimateUsd) || j.estimateUsd < 0) return 'estimateUsd is not an amount';
  if (!Number.isInteger(j.requests) || j.requests < 1) return 'requests is not a count';
  if (!isIsoDate(j.createdAt)) return 'createdAt is not a date';
  for (const k of ['sentAt', 'answeredAt']) if (j[k] != null && !isIsoDate(j[k])) return `${k} is not a date`;
  if (j.timeoutMs != null && (!Number.isInteger(j.timeoutMs) || j.timeoutMs < 1)) return 'timeoutMs is not a duration';
  if (j.usageRecorded != null && typeof j.usageRecorded !== 'boolean') return 'usageRecorded is not true or false';
  for (const k of ['key', 'account', 'id']) if (j[k] != null && typeof j[k] !== 'string') return `${k} is not text`;
  if (j.key != null && !KEY_FP.test(j.key)) return 'key is not a key fingerprint (fp:<8 hex>)';
  if (j.account != null && !j.account.trim()) return 'account is empty';
  // A cap names an account trimmed (credentialAccount): a padded one would match no cap.
  if (j.account != null && j.account !== j.account.trim()) return 'account has spaces around it';
  if (j.id != null && !j.id.trim()) return 'id is empty';
  // Results are fetched by the upstream id: a job without one cannot have its usage recorded.
  if (j.usageRecorded === true && j.id == null) return 'usageRecorded is true but the job has no upstream id';
  return null;
}

/** Read every job file but `except`'s; under a cap one that cannot be counted is refused, never skipped in silence. */
function strictJobs(except = null) {
  const dir = batchDir();
  let names = [];
  try {
    // A name no submit can give (`.metadata.json`) is not a job file; every other one is read.
    names = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && safeName(f.slice(0, -5)) && !(except != null && f === `${except}.json`));
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new BatchError(`batch folder ${dir} is unreadable (${e.code || e.message}): a spend cap cannot be counted`, 503);
  }
  const jobs = [];
  for (const f of names.sort()) {
    const file = path.join(dir, f);
    let job;
    try {
      job = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new BatchError(`batch job file ${file} is unreadable (${e.code || e.message}): a spend cap cannot be counted`, 503);
    }
    const fault = jobFault(job);
    if (fault) throw new BatchError(`batch job file ${file} is not a batch job (${fault}): a spend cap cannot be counted, repair or remove the file`, 503);
    jobs.push(job);
  }
  return jobs;
}

class HttpCallError extends BatchError {
  constructor(message, status) {
    super(message, 502);
    this.httpStatus = status;
  }
}

async function call(adapter, method, suffix, body, maxBytes = null) {
  const headers = { ...(adapter.headers || {}), ...adapter.authHeaders(), accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res;
  try {
    res = await fetch(adapter.route(suffix), {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      redirect: maxBytes == null ? 'follow' : 'error', signal: AbortSignal.timeout(sendTimeoutMs(adapter)),
    });
  } catch (e) {
    throw new BatchError(`${adapter.id}: ${method} ${suffix}: ${e.message}`, 502);
  }
  const text = maxBytes == null ? await res.text() : await boundedText(res, maxBytes);
  if (!res.ok) throw new HttpCallError(`${adapter.id}: ${method} ${suffix} answered ${res.status}: ${redactSecrets(text.slice(0, 300))}`, res.status);
  return text;
}

async function boundedText(res, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body || []) {
    size += chunk.length;
    if (size > maxBytes) throw new BatchError('upstream batch response is too large', 502);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

/** "spent … of …, held by earlier batches …, this batch's estimate …": every part a cap counts. */
function capRefusalMessage(refusal, estimate, scope) {
  const c = refusal.capped;
  if (scope) return refusal.message;
  const extra = Number(c.extra) || 0;
  const held = Math.max(0, roundUsd(extra - estimate));
  const settled = Math.max(0, roundUsd((Number(c.spent) || 0) - extra));
  const who = `${c.kind} "${c.target}"`;
  if (c.window) {
    if (c.windowStatus !== 'spent') return windowCapMessage(c, null);
    const w = c.window || {};
    return `batch refused for ${who} (${fmtUsd(c.cap)} in total from ${w.since} until ${w.until}): spent ${fmtUsd(settled)}, held by earlier batches ${fmtUsd(held)}, this batch's estimate ${fmtUsd(estimate)}`;
  }
  if (c.error) return spendCapMessage(c, null);
  return `batch refused for ${who}: spent ${fmtUsd(settled)} of ${fmtUsd(c.cap)} monthly cap in ${c.month} (resets ${c.resetAt}), held by earlier batches ${fmtUsd(held)}, this batch's estimate ${fmtUsd(estimate)}`;
}

/** Check everything and, if it all holds, send. Nothing leaves this process before the last check. */
export async function submit(cfg, { name, file, adapterId, capUsd, keyRef = null, cache = false, dryRun = false, inline = null }) {
  if (!batchEnabled(cfg)) throw new BatchError('batch is off (set batch.enabled to true in the config)');
  if (!safeName(name)) throw new BatchError(`"${name}" is not a job name (letters, digits, . _ -; at most 64)`);
  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new BatchError('--cap-usd is required and must be above 0');
  const adapter = inline?.adapter ?? batchAdapter(cfg, adapterId);
  if (cfg.adapters?.[adapterId]?.disabled) throw new BatchError(`adapter "${adapterId}" is disabled`);
  // A batch is always money, so a shutoff file that cannot be read refuses it too.
  const closed = new ClosedSources({ cfg }).why(adapterId, () => true);
  if (closed) throw new BatchError(`adapter "${adapterId}" ${closed}`, 403);
  // The gateway asked its own breaker before this; from the CLI the stop file says what it stopped.
  const breaker = inline ? null : new CircuitBreakerRegistry({ config: resolveBreakerConfig(cfg.circuitBreaker, cfg.adapters), file: new StoppedSources({ file: stoppedSourcesFile(cfg) }) }).peek(adapterId);
  if (breaker?.stopped && breaker.blocked) throw new BatchError(stoppedSourceError(adapterId, breaker).message, 424);
  if (!adapter._apiKey) throw new BatchError(`adapter "${adapterId}" has no credentials`);
  let requests = inline
    ? validateRequests(inline.requests.map((row, i) => ({ row, at: `request ${i + 1}` })), 'batch')
    : readRequests(file);
  const key = inline?.key ?? callerKey(cfg, keyRef);
  if (key) {
    if (key.disabled) {
      throw new BatchError(`refused for key fp:${key.fp}${key.label ? ` (${key.label})` : ''}: key is disabled`);
    }
    if (isKeyExpired(key.expires)) {
      throw new BatchError(`refused for key fp:${key.fp}${key.label ? ` (${key.label})` : ''}: key expired (${key.expires})`);
    }
    for (const model of new Set(requests.map((r) => r.params.model))) {
      const d = requestDecision(key.scope, adapterId, adapter, model);
      if (!d.ok) throw new BatchError(`refused for key fp:${key.fp}${key.label ? ` (${key.label})` : ''}: ${d.reason}`, 403);
    }
  }
  const models = [...new Set(requests.map((r) => r.params.model))];
  for (const model of models) {
    try {
      adapter.assertModelAllowed(model, model);
    } catch {
      throw new BatchError(`refused: model "${model}" is not allowed by adapter "${adapterId}"`);
    }
  }
  const cached = new Map();
  if (cache) {
    requests = requests.map((r) => {
      const w = withCache(r);
      if (w.cachedTokens) cached.set(r.custom_id, w.cachedTokens);
      return w.req;
    });
  }
  // The price is checked before an estimate can be made: a model the table cannot name is a
  // closed door on a capped source (a cap refusal itself is repeated with the full parts below).
  const preUsage = new UsageLog(undefined, { pricing: cfg.pricing });
  for (const model of models) {
    const refusal = spendRefusal(cfg, preUsage, adapter, model, { lookupModel: model, scope: key?.scope || null });
    if (refusal && refusal.kind !== 'cap') throw new BatchError(refusal.message);
  }
  const estimate = estimateUsd(requests, cfg.pricing, adapter, cached);
  if (estimate > capUsd) {
    throw new BatchError(`refused: the estimate ${fmtUsd(estimate)} is above the cap ${fmtUsd(capUsd)} (nothing was sent)`);
  }
  const body = { requests };
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BYTES) throw new BatchError('the batch would be over 256 MB');
  const job = {
    name, adapter: adapterId, account: adapter.account || null,
    ...(inline ? { owner: key.caller } : { input: path.resolve(file) }),
    key: key ? `fp:${key.fp}` : null, label: key?.label || null,
    requests: requests.length, models: [...new Set(requests.map((r) => r.params.model))], cache: !!cache,
    estimateUsd: estimate, capUsd, status: 'submitting', createdAt: null, id: null, timeoutMs: sendTimeoutMs(adapter),
  };
  const needsLock = spendCapReaches(cfg, adapter) || (key && (key.perDay != null || key.usdPerMonth != null));
  // `nowMs` is the one clock reading of the decision: the job's date, its day for the daily cap,
  // the month (or window) the held jobs are judged in and the usage log's period are all read from it.
  const decide = ({ jobs, write, nowMs }) => {
    // A scoped key is not told the spent amount or what other jobs hold.
    if (key?.perDay != null && todaysRequests(key.fp, jobs, nowMs) + requests.length > key.perDay) {
      throw new BatchError(`refused for key fp:${key.fp}: ${requests.length} more requests would pass its daily cap of ${key.perDay}`, 429);
    }
    const spendUsage = new UsageLog(undefined, { pricing: cfg.pricing, now: () => nowMs });
    const pendingFor = (kind, target, window) => {
      const match = kind === 'adapter'
        ? (j) => j.adapter === target
        : (j) => jobAccountOf(cfg, j) === target;
      return pendingBatchUsd(match, { jobs, sinceMs: capSince(window, nowMs) });
    };
    const refuse = () => {
      for (const model of models) {
        const refusal = spendRefusal(cfg, spendUsage, adapter, model, {
          lookupModel: model,
          scope: key?.scope || null,
          extraUsdFor: (kind, target, window) => roundUsd(pendingFor(kind, target, window) + estimate),
        });
        if (!refusal) continue;
        throw new BatchError(refusal.kind === 'cap' ? capRefusalMessage(refusal, estimate, key?.scope || null) : refusal.message, refusal.kind === 'cap' ? 429 : 400);
      }
    };
    refuse();
    if (key?.usdPerMonth != null) {
      const queued = pendingKeyBatchUsd(key.fp, nowMs, jobs);
      const keyUsage = inline?.usage ?? spendUsage;
      const capped = keyUsage.checkKeySpendCap(key.fp, key.usdPerMonth, {
        pendingUsd: queued, extraUsd: estimate, month: utcMonth(nowMs), strict: true,
      });
      if (capped) {
        const who = `key fp:${key.fp}${key.label ? ` (${key.label})` : ''}`;
        if (key.scope) {
          throw new BatchError(`refused for ${who}: the estimate ${fmtUsd(estimate)} would pass its monthly spend cap of ${fmtUsd(key.usdPerMonth)}`, 429);
        }
        if (capped.error) {
          throw new BatchError(`refused for ${who}: the usage log is unreadable (${capped.error}), so its monthly spend cap of ${fmtUsd(key.usdPerMonth)} cannot be counted`);
        }
        throw new BatchError(
          `refused for ${who}: spent ${fmtUsd(capped.spent)} of its monthly spend cap ${fmtUsd(key.usdPerMonth)} (resets ${capped.resetAt}), held by earlier batches ${fmtUsd(queued)}, this batch's estimate ${fmtUsd(estimate)}`,
        );
      }
    }
    if (write) {
      // The job file is written under the lock and exclusively: it is the reservation, and a name
      // sends once, however many times it is asked.
      try { saveJob(write, { exclusive: true }); } catch (e) {
        if (e.code === 'EEXIST') throw new BatchError(`job "${name}" exists already (nothing was sent): pick another name`);
        throw e;
      }
    }
  };
  if (needsLock) {
    const release = acquireBatchLock(batchDir(), !inline);
    let wrote = false;
    const nowMs = (inline?.now ?? Date.now)(); // after the wait for the lock, not before it, and read once
    job.createdAt = new Date(nowMs).toISOString();
    try {
      // The job file is the reservation: it goes down before the checks decide, so a concurrent
      // submit (or a submit after a takeover) already sees this estimate in its own count.
      if (!dryRun) {
        try { saveJob(job, { exclusive: true }); wrote = true; } catch (e) {
          if (e.code === 'EEXIST') throw new BatchError(`job "${name}" exists already (nothing was sent): pick another name`);
          throw e;
        }
      }
      decide({ jobs: strictJobs(wrote ? name : null), write: null, nowMs });
    } catch (e) {
      if (wrote) { try { fs.unlinkSync(jobFile(name)); } catch { /* best effort */ } }
      throw e;
    } finally {
      release();
    }
  } else {
    const nowMs = Date.now();
    job.createdAt = new Date(nowMs).toISOString();
    decide({ jobs: [], write: dryRun ? null : job, nowMs });
  }
  if (dryRun) return { ...job, status: 'dry-run', dryRun: true };
  // The send's start is on disk before a byte leaves: a submit that dies in flight still says when
  // the upstream may have taken the job (see latestTakenMs).
  job.sentAt = new Date().toISOString();
  saveJob(job);
  let reply;
  try {
    reply = JSON.parse(await call(adapter, 'POST', '/messages/batches', body, inline ? MAX_METADATA_BYTES : null));
    // A 2xx without a batch id is not a clear answer: the job may have been taken.
    if (!reply || typeof reply !== 'object' || Array.isArray(reply) || typeof reply.id !== 'string' || !reply.id) {
      throw new Error('the reply has no batch id');
    }
  } catch (e) {
    job.answeredAt = new Date().toISOString();
    if (Number.isInteger(e.httpStatus) && e.httpStatus >= 400 && e.httpStatus < 500) {
      job.status = 'failed';
      if (!inline) job.error = redactSecrets(e.message);
      saveJob(job);
      throw e;
    }
    // No clear answer (lost connection, timeout, 5xx, or a 2xx that cannot be read): it may have
    // been taken, so it keeps its estimate held (see pendingBatchUsd).
    job.status = 'unanswered';
    if (!inline) job.error = redactSecrets(e.message);
    saveJob(job);
    if (inline) throw new BatchError('upstream did not confirm batch submission', 502);
    throw new BatchError(
      `job "${name}" has no clear answer (${job.error}): it may have been taken and its estimate ${fmtUsd(estimate)} is held for 24 hours from the end of this send and then until the month (or a cap's window) in which they end is over; check \`keysmith batch status ${name}\` before sending another`,
      502,
    );
  }
  job.id = reply.id;
  job.status = reply.processing_status === 'ended' ? 'ended' : 'in_progress';
  job.counts = reply.request_counts || null;
  job.polledAt = new Date().toISOString();
  saveJob(job);
  return job;
}

/** Ask the upstream where a job stands and keep it. */
export async function refresh(cfg, job, adapter = null) {
  if (TERMINAL.has(job.status) || job.status === 'failed' || !job.id) return job;
  adapter ??= batchAdapter(cfg, job.adapter);
  const r = JSON.parse(await call(adapter, 'GET', `/messages/batches/${encodeURIComponent(job.id)}`, undefined, job.owner ? MAX_METADATA_BYTES : null));
  job.counts = r.request_counts || job.counts;
  job.polledAt = new Date().toISOString();
  if (r.processing_status === 'ended') {
    const c = job.counts || {};
    job.status = job.cancelRequested ? 'canceled' : (c.expired > 0 && !c.succeeded && !c.errored) ? 'expired' : 'ended';
  } else {
    job.status = r.processing_status === 'canceling' ? 'canceling' : 'in_progress';
  }
  saveJob(job);
  return job;
}

export async function cancel(cfg, job, adapter = null) {
  if (!job.id) throw new BatchError(`job "${job.name}" has no upstream id`, 409);
  if (TERMINAL.has(job.status)) throw new BatchError(`job "${job.name}" is ${job.status} already`, 409);
  adapter ??= batchAdapter(cfg, job.adapter);
  await call(adapter, 'POST', `/messages/batches/${encodeURIComponent(job.id)}/cancel`, undefined, job.owner ? MAX_METADATA_BYTES : null);
  job.cancelRequested = true;
  job.status = 'canceling';
  saveJob(job);
  return refresh(cfg, job, adapter);
}

/** Write one usage row per result. Only a local file submission stores a results file. */
export async function fetchResults(cfg, job, { usage = null, adapter = null, maxBytes = null } = {}) {
  await refresh(cfg, job, adapter);
  if (!job.id) throw new BatchError(`job "${job.name}" has no upstream id: there are no results to fetch (its estimate is held)`, 409);
  if (!TERMINAL.has(job.status)) throw new BatchError(`job "${job.name}" is ${job.status}: results come when it has ended`, 409);
  adapter ??= batchAdapter(cfg, job.adapter);
  const text = await call(adapter, 'GET', `/messages/batches/${encodeURIComponent(job.id)}/results`, undefined, maxBytes);
  const lines = text.split('\n').filter((l) => l.trim());
  const written = [];
  let usd = 0;
  const rows = [];
  const seen = new Set();
  const incomplete = () => new BatchError('upstream batch results could not be accounted for', 502);
  for (const line of lines) {
    let r;
    try { r = JSON.parse(line); } catch {
      if (job.owner) throw incomplete();
      continue;
    }
    const type = r?.result?.type;
    const ok = type === 'succeeded';
    if (job.owner) {
      if (!['succeeded', 'errored', 'canceled', 'expired'].includes(type) || typeof r.custom_id !== 'string' || seen.has(r.custom_id)) throw incomplete();
      seen.add(r.custom_id);
    }
    written.push(JSON.stringify(ok ? r : { ...r, failed: true }));
    const msg = ok ? r.result.message : null;
    const u = msg?.usage || {};
    const model = msg?.model || null;
    const rates = ok ? matchPrice(cfg.pricing, job.adapter, model || job.models[0], { upstreamModel: model }) : null;
    const cost = ok ? (rates ? resultUsd(u, rates) : null) : 0;
    if (job.owner && ok && (!Number.isFinite(cost) ||
      ![u.input_tokens, u.output_tokens, u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0].every((n) => Number.isSafeInteger(n) && n >= 0))) throw incomplete();
    if (cost) usd += cost;
    const cr = Number(u.cache_read_input_tokens) || 0;
    const cw = Number(u.cache_creation_input_tokens) || 0;
    rows.push({
      id: job.owner ? `${job.name}:${crypto.createHash('sha256').update(r.custom_id).digest('hex')}` : null,
      row: {
        face: 'batch', batch: true, adapter: job.adapter, kind: 'http', model, ...(job.key ? { key: job.key } : {}), ...(job.label ? { label: job.label } : {}),
        ...(job.account ? { account: job.account } : {}),
        tag: `batch/${job.name}`.slice(0, 128), requests: 1, status: ok ? 'ok' : type === 'errored' ? 'error' : type || 'error',
        usage: { input: (Number(u.input_tokens) || 0) + cr + cw, output: Number(u.output_tokens) || 0, cacheRead: cr, cacheWrite: cw },
        cost: { usd: cost, basis: ok && rates ? 'metered' : 'unpriced', batch: true },
      },
    });
  }
  if (job.owner && rows.length !== job.requests) throw incomplete();
  const contents = written.join('\n') + (written.length ? '\n' : '');
  const out = job.owner ? null : job.input.replace(/(\.jsonl)?$/, '') + '.results.jsonl';
  if (out) {
    const tmp = `${out}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, contents, { mode: 0o600 });
    fs.renameSync(tmp, out);
    job.resultsFile = out;
  }
  if (!job.usageRecorded) {
    const log = usage ?? new UsageLog(undefined, { pricing: cfg.pricing });
    if (job.owner) settleHttpResults(job, log, rows);
    else for (const { row } of rows) log.record(row);
    job.usageRecorded = true;
  }
  job.actualUsd = roundUsd(usd);
  saveJob(job);
  return { job, file: out, ...(job.owner ? { text: contents } : {}), count: written.length, usd: job.actualUsd };
}

function settleHttpResults(job, log, rows) {
  let recorded = new Set();
  // Persist the settlement timestamp before appending so a retry can recognize partially written rows.
  if (job.settlingAt) {
    recorded = log.batchUsageIds(`batch/${job.name}`, utcMonth(job.settlingAt));
    if (!recorded) throw new BatchError('could not read batch usage', 503);
  } else {
    job.settlingAt = new Date().toISOString();
    saveJob(job);
  }
  for (const { id, row } of rows) {
    if (!recorded.has(id) && !log.record({ ...row, id, ts: job.settlingAt }, { requireWrite: true })) {
      throw new BatchError('could not write batch usage', 503);
    }
  }
}

export function describeJob(j) {
  const c = j.counts || {};
  const counts = j.counts ? `  succeeded ${c.succeeded ?? 0}, errored ${c.errored ?? 0}, expired ${c.expired ?? 0}, canceled ${c.canceled ?? 0}, processing ${c.processing ?? 0}` : '';
  const noId = !j.id
    ? j.status === 'unanswered'
      ? '  no upstream id: it may have been taken, its estimate is held'
      : j.status === 'failed'
        ? '  failed before an answer: not taken, not counted'
        : '  no upstream id yet'
    : '';
  return `${j.name}  ${j.status}  ${j.adapter}  ${j.requests} requests  estimate ${fmtUsd(j.estimateUsd)} (cap ${fmtUsd(j.capUsd)})${j.actualUsd != null ? `  actual ${fmtUsd(j.actualUsd)}` : ''}${counts}${noId}`;
}
