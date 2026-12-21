/**
 * The provider usage panel seen from keysmith — `keysmith quota`, the MCP tool keysmith_quota and
 * the status page's "Kota" section — and the optional routing hint that uses it.
 *
 * keyflip's daemon (keyflipd) serves its panel on loopback, read-only:
 *   GET /v1/usage  one row per provider × account × pool: used, left, unit, resetsAt, source,
 *                  ageSeconds, state (ok | near | out | unknown), or the reason there is no reading;
 *   GET /v1/pace   per Claude account a recommendation ('take more' | 'normal' | 'slow down' |
 *                  'rest' | 'unknown').
 * keysmith shows keyflip's rows as keyflip gives them, next to its own per-source numbers: requests,
 * failures and tokens from its usage log, the x-ratelimit headers it recorded (ratelimits.js) and
 * the Kiro credit reading (credit-guard.js). When keyflipd does not answer, keysmith's own numbers
 * and the reason. Nothing here writes a file, and no key or key reference ever reaches a row.
 *
 * routing.respectQuota (default false): an alias or an auto/* virtual model passes a leg by when the
 * panel says its source is out — or, for the Claude CLI, every Claude account is out or pace says
 * rest. A request that names an adapter is never refused by this, a source with no reading is never
 * passed by, and a route whose every leg is out keeps them all (the answer is then the provider's own).
 */
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './redact.js';
import { findSecrets } from './secret-guard.js';
import { legFields } from './usage.js';

export const DEFAULT_KEYFLIP_URL = 'http://127.0.0.1:47821';
export const KEYFLIP_TIMEOUT_MS = 1500;
/** How long a panel read is reused before keyflipd is asked again. */
export const QUOTA_TTL_MS = 60_000;
/** The oldest panel read the routing hint still acts on (keyflipd went quiet since). */
export const QUOTA_MAX_AGE_MS = 5 * 60_000;
/** A reading with no reset time older than this (seconds) says nothing about now. */
export const STALE_ROW_S = 3600;
const MAX_ROWS = 500;
const MAX_TEXT = 400;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const ROW_FIELDS = ['provider', 'account', 'pool', 'used', 'left', 'unit', 'resetsAt', 'source', 'ageSeconds', 'state', 'reason'];

// Which keyflip provider a keysmith adapter draws on: by the CLI it runs, or by the host it calls.
// `quotaProvider` on an adapter entry overrides this ("none" opts it out).
const BIN_PROVIDER = {
  claude: 'claude',
  codex: 'codex',
  agy: 'antigravity',
  antigravity: 'antigravity',
  kiro: 'kiro',
  'kiro-cli': 'kiro',
  qoder: 'qoder',
  qodercli: 'qoder',
  opencode: 'opencode',
  gemini: 'gemini',
  cursor: 'cursor',
  'cursor-agent': 'cursor',
  copilot: 'copilot',
  kilo: 'kilo',
  kilocode: 'kilo',
};
const HOST_PROVIDER = [
  [/(^|\.)openrouter\.ai$/, 'openrouter'],
  [/(^|\.)groq\.com$/, 'groq'],
  [/(^|\.)mistral\.ai$/, 'mistral'],
  [/(^|\.)cloudflare\.com$/, 'cloudflare'],
  [/(^|\.)tokenrouter\.com$/, 'tokenrouter'],
  [/(^|\.)kilo\.ai$|(^|\.)kilocode\.ai$/, 'kilo'],
  [/(^|\.)anthropic\.com$/, 'api'],
  [/(^|\.)githubcopilot\.com$/, 'copilot'],
];

const own = (o, k) => Boolean(o && typeof o === 'object' && Object.hasOwn(o, k));
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
/** A string from keyflipd, made safe to print: known keys and key shapes redacted, emails masked, clipped. */
const clip = (s) => {
  let t = redactSecrets(String(s));
  for (const hit of findSecrets(t).reverse()) t = `${t.slice(0, hit.start)}[redacted]${t.slice(hit.end)}`;
  t = t.replace(EMAIL_RE, '<email>');
  const home = os.homedir();
  if (home && home.length > 1) t = t.split(home).join('~');
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 3)}...` : t;
};

/**
 * keyflipd's address: KEYSMITH_KEYFLIP_URL, else `keyflip.url` in the config, else
 * http://127.0.0.1:47821. Loopback over http only: `{ url }` (its origin) or `{ url: null, error }`.
 */
export function keyflipUrl(cfg = null, env = process.env) {
  const raw = String(env?.KEYSMITH_KEYFLIP_URL || (typeof cfg?.keyflip?.url === 'string' ? cfg.keyflip.url : '') || DEFAULT_KEYFLIP_URL).trim();
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { url: null, error: 'keyflip.url is not a URL (it takes http://127.0.0.1:<port>)' };
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (u.protocol !== 'http:' || !LOOPBACK.has(host) || u.username || u.password) {
    return { url: null, error: 'keyflip.url must be a loopback http address (127.0.0.1, localhost or ::1): keysmith reads keyflipd on this machine only' };
  }
  return { url: u.origin };
}

/**
 * A private grouping key for an account name, taken before the name is masked (two accounts that are
 * both e-mail addresses print as `<email>` but stay apart). Not enumerable: it never reaches output.
 */
function withAccountKey(out, rawAccount) {
  if (typeof rawAccount === 'string') {
    Object.defineProperty(out, 'accountKey', { value: crypto.createHash('sha256').update(rawAccount).digest('hex').slice(0, 16), enumerable: false });
  }
  return out;
}

/** One keyflip row, field by field: only the panel's own fields, strings redacted and clipped. */
export function cleanRow(r) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const out = {};
  for (const f of ROW_FIELDS) {
    if (!own(r, f)) continue;
    const v = r[f];
    if (v === null) out[f] = null;
    else if (typeof v === 'number') out[f] = Number.isFinite(v) ? v : null;
    else if (typeof v === 'string') out[f] = clip(v);
  }
  return typeof out.provider === 'string' && out.provider ? withAccountKey(out, r.account) : null;
}

function cleanPace(p) {
  if (!p || typeof p !== 'object') return null;
  const accounts = (Array.isArray(p.accounts) ? p.accounts : [])
    .filter((a) => a && typeof a === 'object' && typeof a.account === 'string')
    .slice(0, 50)
    .map((a) =>
      withAccountKey(
        {
          account: clip(a.account),
          recommendation: typeof a.recommendation === 'string' ? clip(a.recommendation) : 'unknown',
          used: Number.isFinite(a.used) ? a.used : null,
          left: Number.isFinite(a.left) ? a.left : null,
          hoursToReset: Number.isFinite(a.hoursToReset) ? a.hoursToReset : null,
          reason: typeof a.reason === 'string' ? clip(a.reason) : null,
        },
        a.account,
      ),
    );
  const next = p.next && typeof p.next === 'object' && typeof p.next.account === 'string' ? { account: clip(p.next.account), reason: typeof p.next.reason === 'string' ? clip(p.next.reason) : null } : null;
  return { accounts, next };
}

function whyFailed(e, url, timeoutMs) {
  const code = e?.cause?.code || e?.cause?.errors?.[0]?.code || e?.code || '';
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return `keyflipd did not answer on ${url} within ${timeoutMs} ms`;
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EHOSTUNREACH') return `keyflipd is not running (nothing answers on ${url}); start it with \`keyflip daemon start\``;
  if (e?.status === 404) return `${url} answers, but not with keyflip's usage panel (GET /v1/usage: HTTP 404); keyflip needs the provider panel (keyflip quota --all)`;
  if (e?.status) return `keyflipd's GET /v1/usage answered HTTP ${e.status}`;
  return `keyflipd could not be read on ${url}: ${clip(e?.message || e).slice(0, 200)}`;
}

async function getJson(fetchImpl, url, timeoutMs) {
  const res = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return await res.json();
}

/**
 * Ask keyflipd for its panel and pace. Never throws:
 * `{ ok: true, url, at, panelAt, rows, providers, pace, paceReason? }` or `{ ok: false, url, at, reason }`.
 */
export async function readKeyflip({ cfg = null, env = process.env, fetchImpl = globalThis.fetch, timeoutMs = KEYFLIP_TIMEOUT_MS, now = Date.now } = {}) {
  const at = new Date(now()).toISOString();
  const { url, error } = keyflipUrl(cfg, env);
  if (!url) return { ok: false, url: null, at, reason: error };
  if (typeof fetchImpl !== 'function') return { ok: false, url, at, reason: 'this Node has no fetch' };
  const [usage, pace] = await Promise.allSettled([getJson(fetchImpl, `${url}/v1/usage`, timeoutMs), getJson(fetchImpl, `${url}/v1/pace`, timeoutMs)]);
  if (usage.status === 'rejected') return { ok: false, url, at, reason: whyFailed(usage.reason, url, timeoutMs) };
  const panel = usage.value;
  if (!panel || typeof panel !== 'object' || !Array.isArray(panel.rows)) {
    return { ok: false, url, at, reason: `${url}/v1/usage did not return keyflip's usage panel (no rows)` };
  }
  const rows = panel.rows.slice(0, MAX_ROWS).map(cleanRow).filter(Boolean);
  const providers = (Array.isArray(panel.providers) ? panel.providers : [])
    .filter((p) => p && typeof p === 'object' && typeof p.id === 'string')
    .slice(0, 100)
    .map((p) => ({ id: clip(p.id), label: typeof p.label === 'string' ? clip(p.label) : clip(p.id), state: typeof p.state === 'string' ? clip(p.state) : 'unknown' }));
  const out = { ok: true, url, at, panelAt: typeof panel.at === 'string' ? clip(panel.at) : null, rows, providers, pace: null };
  if (pace.status === 'fulfilled') out.pace = cleanPace(pace.value);
  else out.paceReason = whyFailed(pace.reason, url, timeoutMs).replace('/v1/usage', '/v1/pace');
  return out;
}

/** The keyflip provider id a keysmith adapter draws on, or null. */
export function providerOf(id, raw) {
  if (raw && typeof raw.quotaProvider === 'string' && raw.quotaProvider.trim()) {
    const p = raw.quotaProvider.trim();
    return p === 'none' ? null : p;
  }
  if (!raw || typeof raw !== 'object') return null;
  if (raw.kind === 'cli' || (!raw.kind && raw.bin)) {
    const bin = path.basename(String(raw.bin || id || '')).toLowerCase();
    return own(BIN_PROVIDER, bin) ? BIN_PROVIDER[bin] : null;
  }
  if (typeof raw.baseUrl === 'string') {
    let host = '';
    try {
      host = new URL(raw.baseUrl).hostname.toLowerCase();
    } catch {
      return null;
    }
    for (const [re, p] of HOST_PROVIDER) if (re.test(host)) return p;
  }
  return null;
}

const RANK = { unknown: 0, ok: 1, near: 2, rest: 3, out: 4 };
const worse = (a, b) => ((RANK[b] ?? 0) > (RANK[a] ?? 0) ? b : a);

/**
 * A row with a reading that still says something about now: its window has not reset since, and,
 * when it has no reset time, it is no older than STALE_ROW_S (else a source passed by for being out
 * would never be asked again, and its x-ratelimit record never refreshed).
 */
function liveRow(r, nowMs) {
  if (r.used === null || r.used === undefined) return false;
  const reset = r.resetsAt ? Date.parse(r.resetsAt) : NaN;
  if (Number.isFinite(reset)) return reset > nowMs;
  return !(typeof r.ageSeconds === 'number' && r.ageSeconds > STALE_ROW_S);
}

/**
 * What keyflip's panel says about one keysmith source: `{ provider, match, state, skip, reason }`.
 * `match` is "source" (keyflip's rows for this keysmith source id, which keyflip reads from
 * keysmith's x-ratelimit record), "provider" (the provider the source draws on, every account of it)
 * or null. `skip` is true only when every account read says out (or rest); unknown never skips.
 */
export function sourceVerdict(id, raw, view, { now = Date.now() } = {}) {
  const provider = providerOf(id, raw);
  const rows = Array.isArray(view?.rows) ? view.rows : [];
  if (!view?.ok) return { provider, match: null, state: 'unknown', skip: false, reason: view?.reason || 'no panel' };
  const direct = rows.filter((r) => r.source === 'keysmith' && r.account === id);
  if (direct.length) {
    const read = direct.filter((r) => liveRow(r, now));
    if (!read.length) return { provider: direct[0].provider, match: 'source', state: 'unknown', skip: false, reason: direct[0].reason || 'no reading' };
    const out = read.find((r) => r.state === 'out');
    if (out) return { provider: out.provider, match: 'source', state: 'out', skip: true, reason: `${out.provider} ${out.account} ${out.pool}: out${out.resetsAt ? ` until ${out.resetsAt}` : ''}` };
    return { provider: read[0].provider, match: 'source', state: read.reduce((s, r) => worse(s, r.state), 'unknown'), skip: false, reason: null };
  }
  if (!provider) return { provider: null, match: null, state: 'unknown', skip: false, reason: 'no keyflip provider matches this source (set quotaProvider on it)' };
  const mine = rows.filter((r) => r.provider === provider);
  if (!mine.length) return { provider, match: 'provider', state: 'unknown', skip: false, reason: `keyflip's panel has no ${provider} row` };
  const keyOf = (x) => x.accountKey ?? x.account;
  const rest = new Set(
    provider === 'claude' ? (view.pace?.accounts || []).filter((a) => a.recommendation === 'rest').map(keyOf) : [],
  );
  const accounts = new Map();
  for (const r of mine) {
    const k = keyOf(r);
    const a = accounts.get(k) || { name: r.account, state: 'unknown', why: null };
    if (liveRow(r, now)) {
      a.state = worse(a.state, r.state === 'out' ? 'out' : r.state);
      if (r.state === 'out' && !a.why) a.why = `${r.account} ${r.pool}: out${r.resetsAt ? ` until ${r.resetsAt}` : ''}`;
    }
    accounts.set(k, a);
  }
  for (const [k, a] of accounts) {
    if (rest.has(k) && a.state !== 'out') {
      a.state = 'rest';
      a.why = `${a.name}: pace says rest`;
    }
  }
  const all = [...accounts.values()];
  const skip = all.length > 0 && all.every((a) => a.state === 'out' || a.state === 'rest');
  const state = all.reduce((s, a) => worse(s, a.state), 'unknown');
  return {
    provider,
    match: 'provider',
    state,
    skip,
    reason: skip ? `${provider}: every account is out — ${all.map((a) => a.why).filter(Boolean).join('; ')}` : null,
  };
}

/**
 * keysmith's own numbers per source over the last `hours`: requests, failures, tokens (null when
 * no row reported a count), the x-ratelimit headers it recorded and the Kiro credit reading.
 * `stats` is a UsageLog.query({ by: ['adapter'] }) result.
 */
export function ownNumbers({ cfg = null, stats = null, rateLimits = {}, credits = [] } = {}) {
  const adapters = cfg?.adapters && typeof cfg.adapters === 'object' ? cfg.adapters : {};
  const groups = new Map();
  for (const g of stats?.groups || []) if (typeof g.adapter === 'string' && g.adapter) groups.set(g.adapter, g);
  const ids = [...new Set([...Object.keys(adapters), ...groups.keys()])];
  return ids.map((id) => {
    const raw = own(adapters, id) ? adapters[id] : null;
    const g = groups.get(id) || null;
    const rl = own(rateLimits, id) && rateLimits[id] && typeof rateLimits[id] === 'object' ? rateLimits[id] : null;
    const cr = (credits || []).find((s) => Array.isArray(s?.adapters) && s.adapters.includes(id) && s.reading);
    const pick = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' ? clip(v) : null);
    return {
      source: id,
      kind: raw ? String(raw.kind || (raw.bin ? 'cli' : 'http')) : 'unconfigured',
      disabled: Boolean(raw?.disabled),
      requests: g ? g.requests : 0,
      failures: g ? g.failures : 0,
      refused: g ? g.refused || 0 : 0,
      tokens: g ? (g.tokens ? { input: g.input, output: g.output, total: (g.input || 0) + (g.output || 0) + (g.unsplit || 0) } : null) : { input: 0, output: 0, total: 0 },
      unknownUsage: g ? g.unknownUsage || 0 : 0,
      ...legFields(g),
      rateLimit: rl
        ? {
            capturedAt: pick(rl.captured_at),
            remainingRequests: pick(rl.remaining_requests),
            limitRequests: pick(rl.limit_requests),
            resetRequests: pick(rl.reset_requests),
            remainingTokens: pick(rl.remaining_tokens),
            limitTokens: pick(rl.limit_tokens),
            resetTokens: pick(rl.reset_tokens),
          }
        : null,
      credits: cr
        ? {
            used: pick(cr.reading.used),
            limit: pick(cr.reading.limit),
            ratio: pick(cr.reading.ratio),
            resetsOn: pick(cr.reading.resetsOn),
            readAt: pick(cr.readAt),
            ...(cr.stale ? { stale: true } : {}),
          }
        : null,
    };
  });
}

/**
 * The whole view: keyflip's rows (or the reason there are none), keysmith's own numbers per source
 * and, per source, what the panel says about it and whether routing.respectQuota would pass it by.
 */
export function quotaReport({ cfg = null, keyflip, stats = null, hours = 24, rateLimits = {}, credits = [], now = Date.now() } = {}) {
  const respectQuota = cfg?.routing?.respectQuota === true;
  const adapters = cfg?.adapters && typeof cfg.adapters === 'object' ? cfg.adapters : {};
  const sources = ownNumbers({ cfg, stats, rateLimits, credits }).map((s) => {
    const v = sourceVerdict(s.source, own(adapters, s.source) ? adapters[s.source] : null, keyflip, { now });
    return { ...s, quota: { provider: v.provider, match: v.match, state: v.state, skip: respectQuota && v.skip, ...(v.reason ? { reason: v.reason } : {}) } };
  });
  return {
    at: new Date(now).toISOString(),
    keyflip: keyflip?.ok
      ? { ok: true, url: keyflip.url, at: keyflip.at, panelAt: keyflip.panelAt ?? null, ...(keyflip.paceReason ? { paceReason: keyflip.paceReason } : {}) }
      : { ok: false, url: keyflip?.url ?? null, at: keyflip?.at ?? null, reason: keyflip?.reason || 'keyflipd was not asked' },
    rows: keyflip?.ok ? keyflip.rows : [],
    providers: keyflip?.ok ? keyflip.providers : [],
    pace: keyflip?.ok ? keyflip.pace : null,
    windowHours: hours,
    sources,
    routing: { respectQuota },
  };
}

/** Plain-text tables of a quotaReport, for the terminal. */
export function formatQuota(report) {
  const lines = [];
  const table = (head, rows) => {
    const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
    const fmt = (r) => r.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd();
    lines.push(fmt(head), ...rows.map(fmt));
  };
  if (report.keyflip.ok) {
    lines.push(`keyflip panel (${report.keyflip.url}, read ${report.keyflip.panelAt || report.keyflip.at}):`);
    table(
      ['provider', 'account', 'pool', 'used', 'left', 'unit', 'state', 'resets', 'source / reason'],
      report.rows.map((r) => [r.provider, r.account ?? '-', r.pool ?? '-', r.used ?? '-', r.left ?? '-', r.unit ?? '-', r.state ?? '-', r.resetsAt ?? '-', r.used == null ? r.reason || 'no reading' : r.source ?? '-']),
    );
    const rest = (report.pace?.accounts || []).filter((a) => a.recommendation && a.recommendation !== 'unknown');
    if (rest.length) lines.push(`pace: ${rest.map((a) => `${a.account} ${a.recommendation}`).join(', ')}`);
    if (report.keyflip.paceReason) lines.push(`pace: ${report.keyflip.paceReason}`);
  } else {
    lines.push(`keyflip panel: not shown — ${report.keyflip.reason}`);
  }
  lines.push('', `keysmith sources (last ${report.windowHours} h):`);
  table(
    ['source', 'kind', 'req', 'err', 'tokens', 'rate limit', 'credits', 'panel'],
    report.sources.map((s) => [
      `${s.source}${s.disabled ? ' (disabled)' : ''}`,
      s.kind,
      s.requests,
      s.failures,
      s.tokens ? s.tokens.total : 'unknown',
      s.rateLimit ? `${s.rateLimit.remainingRequests ?? '?'}/${s.rateLimit.limitRequests ?? '?'} req, ${s.rateLimit.remainingTokens ?? '?'}/${s.rateLimit.limitTokens ?? '?'} tok` : '-',
      s.credits ? `${s.credits.used ?? '?'}/${s.credits.limit ?? '?'}` : '-',
      s.quota.provider ? `${s.quota.provider}: ${s.quota.state}${s.quota.skip ? ' (passed by in routes)' : ''}` : '-',
    ]),
  );
  lines.push('', `routing.respectQuota: ${report.routing.respectQuota ? 'on — aliases and auto/* pass by a source the panel says is out' : 'off'}`);
  return lines.join('\n');
}

/**
 * keyflip's panel, kept for a minute (QUOTA_TTL_MS) for the status page and the routing hint.
 * `read()` gives the newest answer (asking keyflipd when the last is older than the TTL);
 * `routingView()` gives a successful read no older than QUOTA_MAX_AGE_MS, or null — it waits for
 * keyflipd only the first time, then refreshes in the background so a request never waits on it.
 */
export class QuotaHint {
  constructor({ getCfg = () => null, env = process.env, fetchImpl = null, now = Date.now, ttlMs = QUOTA_TTL_MS, maxAgeMs = QUOTA_MAX_AGE_MS, timeoutMs = KEYFLIP_TIMEOUT_MS, log = () => {} } = {}) {
    this.getCfg = getCfg;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.ttlMs = ttlMs;
    this.maxAgeMs = maxAgeMs;
    this.timeoutMs = timeoutMs;
    this.log = log;
    this.latest = null; // newest answer, ok or not
    this.latestAt = 0;
    this.good = null; // newest ok answer
    this.goodAt = 0;
    this.inflight = null;
  }

  get enabled() {
    return this.getCfg()?.routing?.respectQuota === true;
  }

  refresh() {
    if (this.inflight) return this.inflight;
    this.inflight = readKeyflip({ cfg: this.getCfg(), env: this.env, fetchImpl: this.fetchImpl || globalThis.fetch, timeoutMs: this.timeoutMs, now: this.now })
      .then((r) => {
        const t = this.now();
        if (this.latest?.ok && !r.ok) this.log(`keyflip panel: ${r.reason}`);
        this.latest = r;
        this.latestAt = t;
        if (r.ok) {
          this.good = r;
          this.goodAt = t;
        }
        return r;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  async read() {
    if (this.latest && this.now() - this.latestAt < this.ttlMs) return this.latest;
    return await this.refresh();
  }

  async routingView() {
    if (!this.latest) await this.refresh();
    else if (this.now() - this.latestAt >= this.ttlMs) this.refresh().catch(() => {});
    return this.good && this.now() - this.goodAt <= this.maxAgeMs ? this.good : null;
  }
}

/** The "Kota" section of the status page. `esc` is the page's own HTML escaper. */
export function quotaSectionHtml(report, esc) {
  const cell = (v) => esc(v == null ? '-' : String(v));
  const stateCls = (s) => (s === 'out' || s === 'rest' ? 'bad' : s === 'ok' ? 'ok' : 'muted');
  const panel = report.keyflip.ok
    ? `<table><thead><tr><th>provider</th><th>account</th><th>pool</th><th class="n">used</th><th class="n">left</th><th>unit</th><th>state</th><th>resets</th><th>source / reason</th></tr></thead><tbody>${
        report.rows
          .map((r) => `<tr><td>${cell(r.provider)}</td><td>${cell(r.account)}</td><td class="muted">${cell(r.pool)}</td><td class="n">${cell(r.used)}</td><td class="n">${cell(r.left)}</td><td class="muted">${cell(r.unit)}</td><td class="${stateCls(r.state)}">${cell(r.state)}</td><td class="muted">${cell(r.resetsAt)}</td><td class="muted">${r.used == null ? cell(r.reason || 'no reading') : cell(r.source)}</td></tr>`)
          .join('') || '<tr><td colspan="9" class="muted">keyflip returned no rows</td></tr>'
      }</tbody></table><p class="muted">From keyflipd (${cell(report.keyflip.url)}), read ${cell(report.keyflip.panelAt || report.keyflip.at)}.</p>`
    : `<p class="bad">keyflip panel not shown: ${cell(report.keyflip.reason)}</p>`;
  const own = `<table><thead><tr><th>source</th><th class="n">req ${cell(report.windowHours)}h</th><th class="n">err</th><th class="n">tokens</th><th>rate limit</th><th>credits</th><th>panel</th></tr></thead><tbody>${report.sources
    .map(
      (s) =>
        `<tr><td>${cell(s.source)}${s.disabled ? ' <span class="muted">disabled</span>' : ''}</td><td class="n">${cell(s.requests)}</td><td class="n ${s.failures ? 'bad' : ''}">${cell(s.failures)}</td><td class="n">${s.tokens ? cell(s.tokens.total) : 'unknown'}</td><td class="muted">${
          s.rateLimit ? `${cell(s.rateLimit.remainingRequests ?? '?')}/${cell(s.rateLimit.limitRequests ?? '?')} req · ${cell(s.rateLimit.remainingTokens ?? '?')}/${cell(s.rateLimit.limitTokens ?? '?')} tok` : '-'
        }</td><td class="muted">${s.credits ? `${cell(s.credits.used ?? '?')}/${cell(s.credits.limit ?? '?')}` : '-'}</td><td class="${stateCls(s.quota.state)}">${s.quota.provider ? `${cell(s.quota.provider)}: ${cell(s.quota.state)}${s.quota.skip ? ' (passed by)' : ''}` : '-'}</td></tr>`,
    )
    .join('')}</tbody></table>`;
  return `<h2>Kota</h2>${panel}${own}<p class="muted">routing.respectQuota is ${report.routing.respectQuota ? 'on: aliases and auto/* pass by a source the panel says is out' : 'off'}. <code>keysmith quota --json</code> gives the same.</p>`;
}
