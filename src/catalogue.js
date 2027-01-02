/**
 * Catalogue-aware limits: a small, optional JSON file names, per adapter, how many requests a
 * minute / day and tokens a month a source allows. Pure and offline: nothing here touches the
 * network, and nothing runs unless `cfg.catalogue` (a file path) is set.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expand } from './config.js';
import { LlmError } from './util.js';
import { utcMonth, nextMonthStartUtc } from './usage.js';
import { dayKey, dayOf, nextMidnight, sourceTokens, SourceDailyQuota } from './quota.js';

const DEFAULT_COOLDOWN_SEC = 60;
const DEFAULT_PRICE_PATHS = { inputPricePath: 'pricing.prompt', outputPricePath: 'pricing.completion' };

/** Resolved settings: catalogue file path (or null) and per-adapter discovery options. */
export function catalogueSettings(cfg) {
  const raw = cfg && typeof cfg.catalogue === 'string' && cfg.catalogue.trim() ? cfg.catalogue.trim() : null;
  const d = (cfg && cfg.discovery && typeof cfg.discovery === 'object') ? cfg.discovery : {};
  const discovery = { enabled: d.enabled === true };
  for (const [id, v] of Object.entries(d)) {
    if (id === 'enabled' || !v || typeof v !== 'object') continue;
    discovery[id] = { ...DEFAULT_PRICE_PATHS, ...pick(v, ['inputPricePath', 'outputPricePath', 'pricingUrl']) };
  }
  return { path: raw ? expand(raw) : null, discovery };
}

function pick(o, keys) {
  const out = {};
  for (const k of keys) if (typeof o[k] === 'string' && o[k]) out[k] = o[k];
  return out;
}

const posInt = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : null);

const hasLimits = (entry) => Boolean(entry && Object.values(entry.limits).some((v) => Number.isFinite(v) && v > 0));

const text = (v) => (typeof v === 'string' ? v.trim() : '');

function isDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().startsWith(v);
}

/**
 * Where a source's limits come from: `{ url, read }`, the provider's document and the day it was
 * read, or `{ estimate: true, by, read }`, a guess, who made it and when. Either may carry a
 * `note`, e.g. how the day boundary was measured. Throws on any other shape, never quoting it.
 */
function parseLimitsSource(v) {
  const o = v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  if (!o || (o.url !== undefined) === (o.estimate !== undefined)) {
    throw new Error('limitsSource must be { url, read } or { estimate: true, by, read }');
  }
  if (!isDate(o.read)) throw new Error('limitsSource.read must be a date, YYYY-MM-DD');
  if (o.note !== undefined && !text(o.note)) throw new Error('limitsSource.note must be text');
  const rest = { read: o.read, ...(o.note !== undefined ? { note: text(o.note) } : {}) };
  if (o.estimate !== undefined) {
    if (o.estimate !== true || !text(o.by)) throw new Error('limitsSource must say "estimate": true and "by", who estimated it');
    return { estimate: true, by: text(o.by), ...rest };
  }
  const url = URL.canParse(o.url) ? new URL(o.url) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('limitsSource.url must be an http(s) address without a login in it');
  }
  return { url: url.href, ...rest };
}

function parseDayBoundary(v) {
  if (v !== 'utc' && v !== 'local') throw new Error('dayBoundary must be "utc" or "local"');
  return v;
}

function normalise(doc, problem = () => {}) {
  const sources = new Map();
  if (!doc || typeof doc !== 'object' || doc.version !== 1 || !Array.isArray(doc.sources)) {
    throw new Error('expected { version: 1, sources: [...] }');
  }
  for (const s of doc.sources) {
    const id = s?.reach?.keysmith;
    if (typeof id !== 'string' || !id) continue;
    const l = s.limits || {};
    // A wrong shape is named and left out; the limits themselves still hold.
    const optional = (key, parse, missing) => {
      if (s[key] === undefined) return missing;
      try { return parse(s[key]); } catch (e) { problem(`source ${JSON.stringify(id)}: ${e.message}`); return missing; }
    };
    const models = new Map();
    for (const m of Array.isArray(s.models) ? s.models : []) {
      if (m && typeof m.id === 'string') models.set(m.id, typeof m.tier === 'string' ? m.tier : null);
    }
    sources.set(id, {
      source: typeof s.id === 'string' ? s.id : id,
      group: typeof s.group === 'string' && s.group ? s.group : null,
      limits: {
        requestsPerMinute: posInt(l.requestsPerMinute),
        requestsPerDay: posInt(l.requestsPerDay),
        tokensPerDay: posInt(l.tokensPerDay),
        tokensPerMonth: posInt(l.tokensPerMonth),
      },
      limitsSource: optional('limitsSource', parseLimitsSource, null),
      dayBoundary: optional('dayBoundary', parseDayBoundary, 'local'),
      models,
    });
  }
  return sources;
}

/** A reader that re-reads the file when its mtime changes. `get()` returns a Map(adapterId -> entry). */
export function loadCatalogue(file, { log = (m) => console.warn(m) } = {}) {
  let mtime = null;
  let cached = new Map();
  let warnedFor = null;
  return {
    cached: () => cached,
    get() {
      if (!file) return cached;
      let st;
      try { st = fs.statSync(file); } catch {
        if (warnedFor !== 'missing') { warnedFor = 'missing'; log(`catalogue: cannot read ${path.basename(file)}; ignoring it`); }
        mtime = null; cached = new Map();
        return cached;
      }
      const stamp = `${st.mtimeMs}:${st.size}`;
      if (stamp === mtime) return cached;
      mtime = stamp;
      try {
        cached = normalise(JSON.parse(fs.readFileSync(file, 'utf8')), (m) => log(`catalogue: ${path.basename(file)}: ${m}; ignoring that field`));
        warnedFor = null;
      } catch (e) {
        cached = new Map();
        if (warnedFor !== stamp) { warnedFor = stamp; log(`catalogue: ${path.basename(file)} is invalid (${e.message}); ignoring it`); }
      }
      return cached;
    },
  };
}

/** For doctor: each source with limits, its provider's day and where the limits come from. */
export function catalogueLimitLines(sources) {
  const lines = [];
  const units = { requestsPerMinute: 'requests/min', requestsPerDay: 'requests/day', tokensPerDay: 'tokens/day', tokensPerMonth: 'tokens/month' };
  for (const [id, entry] of sources) {
    if (!hasLimits(entry)) continue;
    const { limits, limitsSource: from, dayBoundary } = entry;
    const parts = [Object.entries(units).filter(([k]) => limits[k]).map(([k, unit]) => `${limits[k]} ${unit}`).join(', ')];
    if (limits.requestsPerDay || limits.tokensPerDay) parts.push(`${dayBoundary === 'utc' ? 'UTC' : 'local'} day`);
    if (!from) parts.push('no limitsSource: nothing says where these limits come from');
    else parts.push(from.estimate ? `estimate by ${from.by}, ${from.read}` : `${from.url} (read ${from.read})`);
    if (from?.note) parts.push(from.note);
    lines.push({ mark: from ? '·' : '!', text: `${id}: ${parts.join(' · ')}` });
  }
  return lines;
}

/**
 * A `retry-after` as an absolute stamp: seconds from now, or the HTTP date the provider sent.
 * A date in the past or a value that cannot be read is null (the caller's own default applies).
 */
function retryAfterUntil(value, t) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (Number.isFinite(n) && n > 0) return t + Math.ceil(n * 1000);
  const date = Date.parse(String(value));
  return Number.isFinite(date) && date > t ? date : null;
}

export class CatalogueLimiter {
  constructor({ catalogue, now = () => Date.now(), seedMonthTokens = () => 0, seedDayTokens = () => 0, seedDayRequests = () => 0, log = () => {} } = {}) {
    this.catalogue = catalogue;
    this.now = now;
    this.seedMonthTokens = seedMonthTokens;
    this.seedDayTokens = seedDayTokens;
    this.seedDayRequests = seedDayRequests;
    this.log = log;
    this.state = new Map();
  }

  reportDailyQuota(usage, log) {
    this.catalogue.get();
    this.dailyQuota = new SourceDailyQuota({ usage, log, now: this.now });
    return this.dailyQuota;
  }

  _st(id) {
    let s = this.state.get(id);
    if (!s) {
      s = { minute: [], day: null, dayCount: 0, daySeeded: false, tokenDay: null, dayTokens: 0, month: null, monthTokens: 0, cooldownUntil: 0, accountClosedUntil: 0 };
      this.state.set(id, s);
    }
    return s;
  }

  /**
   * `{ ok: true }` or `{ ok: false, retryAfter, why }`. An admitted request is counted; a refused one is not.
   * `cooldownNeedsLimits` keeps a source without catalogue limits from being held by an upstream 429
   * (the language relay and embeddings): only a source that names a limit may be refused there.
   */
  admit(adapterId, { cooldownNeedsLimits = false } = {}) {
    const entry = this.catalogue.get().get(adapterId);
    const t = this.now();
    const s = this._st(adapterId);
    // A source the provider refused the account of is closed for every path, its own too:
    // the request is answered locally before anything goes upstream. A direct request to
    // another source of the same group is served as today (only this source closed itself).
    if (entry && s.accountClosedUntil > t) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((s.accountClosedUntil - t) / 1000)), why: 'closed after the provider refused this source account', accountClosed: true };
    }
    if (s.cooldownUntil > t && !(cooldownNeedsLimits && !hasLimits(entry))) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((s.cooldownUntil - t) / 1000)), why: 'cooling down after the upstream refused' }; // no "429" in the text: opencode retries on it
    }
    if (!entry) return { ok: true };
    const { requestsPerMinute: rpm, requestsPerDay: rpd, tokensPerDay: tpd, tokensPerMonth: tpm } = entry.limits;
    s.minute = s.minute.filter((x) => x > t - 60000);
    if (rpm && s.minute.length >= rpm) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((s.minute[0] + 60000 - t) / 1000)), why: `${rpm} requests per minute`, perMinute: true };
    }
    const boundary = entry.dayBoundary;
    const day = dayOf(t, boundary);
    if (s.day !== day) {
      s.daySeeded = s.day !== null; // a later day starts at 0: this process counted every request of it
      s.day = day;
      s.dayCount = 0;
    }
    if (rpd && !s.daySeeded) {
      // The limit is read for the first time since a start: today's requests before it are in the usage log's
      // rows, and so are the finished ones counted here since, when the limit was set only now.
      s.daySeeded = true;
      let seed = 0;
      try { seed = Number(this.seedDayRequests(adapterId, boundary)) || 0; } catch { seed = 0; }
      s.dayCount = Math.max(s.dayCount, seed);
    }
    if (rpd && s.dayCount >= rpd) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((nextMidnight(t, boundary) - t) / 1000)), why: 'requests per day', limit: `${rpd} requests/day` };
    }
    if (tpd && this._dayTokens(adapterId, s, t, boundary) >= tpd) {
      return { ok: false, retryAfter: Math.max(1, Math.ceil((nextMidnight(t, boundary) - t) / 1000)), why: 'tokens per day', limit: `${tpd} tokens/day` };
    }
    if (tpm) {
      const used = this._monthTokens(adapterId, s, t);
      if (used >= tpm) {
        const reset = Date.parse(nextMonthStartUtc(utcMonth(t)));
        return { ok: false, retryAfter: Math.max(1, Math.ceil((reset - t) / 1000)), why: 'tokens per month', limit: `${tpm} tokens/month` };
      }
    }
    s.minute.push(t);
    s.dayCount += 1;
    this.dailyQuota?.note(adapterId, 'requests', s.dayCount, t, entry);
    return { ok: true, counted: { t, day } };
  }

  /**
   * Take back what `admit` counted for a request that never left (`admitted`: what it returned), from the day it
   * was counted on. The daily view holds the present day only, so once that day is over it is not told: told with
   * the old time, it dropped the rows that other sources have of the new day.
   */
  takeBack(adapterId, admitted) {
    if (!admitted?.counted) return;
    const { t, day } = admitted.counted;
    const s = this._st(adapterId);
    const i = s.minute.indexOf(t);
    if (i >= 0) s.minute.splice(i, 1);
    if (s.day !== day || s.dayCount < 1) return; // its day is over
    s.dayCount -= 1;
    const entry = this.catalogue.get().get(adapterId);
    const now = this.now();
    if (dayOf(now, entry?.dayBoundary) === day) this.dailyQuota?.note(adapterId, 'requests', s.dayCount, now, entry);
  }

  _monthTokens(id, s, t) {
    const m = utcMonth(t);
    if (s.month !== m) {
      s.month = m;
      let seed = 0;
      try { seed = Number(this.seedMonthTokens(id)) || 0; } catch { seed = 0; }
      s.monthTokens = seed;
    }
    return s.monthTokens;
  }

  /**
   * Today's tokens (the source's own day, as requestsPerDay counts it); a restart, or a changed
   * `dayBoundary`, re-seeds from the usage log's rows.
   */
  _dayTokens(id, s, t, boundary) {
    const d = dayKey(t, boundary);
    if (s.tokenDay !== d) {
      s.tokenDay = d;
      let seed = 0;
      try { seed = Number(this.seedDayTokens(id, boundary)) || 0; } catch { seed = 0; }
      s.dayTokens = seed;
      this.dailyQuota?.note(id, 'tokens', seed, t, null, boundary);
    }
    return s.dayTokens;
  }

  noteTokens(adapterId, n) {
    if (!Number.isFinite(n) || n <= 0) return;
    const s = this._st(adapterId);
    const t = this.now();
    const entry = this.catalogue.cached?.().get(adapterId);
    this._dayTokens(adapterId, s, t, entry?.dayBoundary);
    s.dayTokens += n;
    this._monthTokens(adapterId, s, this.now());
    s.monthTokens += n;
    this.dailyQuota?.note(adapterId, 'tokens', s.dayTokens, t, entry);
  }

  noteUpstream429(adapterId, retryAfterSec, { onlyWithLimits = false } = {}) {
    if (onlyWithLimits && !hasLimits(this.catalogue.get().get(adapterId))) return;
    this._st(adapterId).cooldownUntil = retryAfterUntil(retryAfterSec, this.now()) ?? this.now() + DEFAULT_COOLDOWN_SEC * 1000;
  }

  /**
   * The provider refused the account itself (402/403, or a 429 that names quota/billing). Close the
   * source's group until the retry-after, else until the source's midnight. Returns the until stamp, or 0 when
   * the source has no group (it is served as today). The log line carries source/status/until only.
   */
  noteAccountRefusal(adapterId, status, retryAfterSec) {
    const entry = this.catalogue.get().get(adapterId);
    if (!entry || !entry.group) return 0;
    const t = this.now();
    const until = retryAfterUntil(retryAfterSec, t) ?? nextMidnight(t, entry.dayBoundary);
    const s = this._st(adapterId);
    const wasOpen = s.accountClosedUntil <= t;
    if (until > s.accountClosedUntil) s.accountClosedUntil = until;
    if (wasOpen) {
      try { this.log(`catalogue: source ${adapterId} closed after an account refusal (${Number(status) || 'unknown'}) until ${new Date(s.accountClosedUntil).toISOString()}`); } catch {}
    }
    return s.accountClosedUntil;
  }

  /** The source has another key: what its provider refused or paused the old account for no longer holds it back. */
  accountChanged(adapterId) {
    const s = this.state.get(adapterId);
    if (!s) return;
    const t = this.now();
    const had = s.accountClosedUntil > t || s.cooldownUntil > t;
    s.accountClosedUntil = 0;
    s.cooldownUntil = 0;
    if (had) try { this.log(`catalogue: source ${adapterId} has a new key, it is asked again`); } catch {}
  }

  /** The open group refusal of `adapterId`'s group as a stamp, or 0 when the group is open. */
  groupClosedUntil(adapterId) {
    const entry = this.catalogue.get().get(adapterId);
    if (!entry || !entry.group) return 0;
    const t = this.now();
    let until = 0;
    for (const [id, e] of this.catalogue.get()) {
      if (e.group !== entry.group) continue;
      const s = this.state.get(id);
      if (s && s.accountClosedUntil > until) until = s.accountClosedUntil;
    }
    return until > t ? until : 0;
  }

  /** `{ source, tier }` for a model the catalogue knows, else null. */
  info(adapterId, model) {
    const entry = this.catalogue.get().get(adapterId);
    if (!entry || !entry.models.has(model)) return null;
    const tier = entry.models.get(model);
    return tier ? { source: entry.source, tier } : { source: entry.source };
  }
}

/** The local refusal, shaped like an upstream 429. The message names the adapter and limit, never a key. */
export function catalogueLimitError(adapterId, d) {
  const err = new LlmError(`${adapterId}: local limit reached (${d.why}); retry in ${d.retryAfter} s`, {
    status: 429, type: 'rate_limit_error', provider: adapterId, retriable: true,
  });
  err.retryAfter = String(d.retryAfter);
  // The cap number is answered in a header, never in the text: opencode retries a body that
  // carries 429/500/502/503/504/524, so a 5000 requests/day cap in the message would make it try again.
  if (d.limit) err.limitHeader = d.limit;
  // Kept a 429 here so an alias falls through to its next leg (isFallthroughError). Only the
  // answer the client finally gets turns a long wait into a refusal it does not retry (server.js).
  err.localLimit = { adapterId, why: d.why, perMinute: d.perMinute };
  return err;
}

/**
 * Count a finished row against its source's catalogue limits, by the one rule the server funnel and
 * the classifier meter share: a refused (-limited) row counts nothing, an answered one always does.
 * Returns the tokens counted (0 when the row does not count).
 */
export function noteSourceTokens(catalogue, row) {
  if (!catalogue || !row || typeof row !== 'object') return 0;
  let total = 0;
  for (const [id, n] of sourceTokens(row)) {
    if (!id || !(n > 0)) continue;
    catalogue.noteTokens(id, n);
    total += n;
  }
  return total;
}

/** 402/403 is the provider refusing the account; a 429 only when its text names quota/billing. */
export function isAccountRefusal(status, bodyText) {
  const s = Number(status);
  if (s === 402 || s === 403) return true;
  if (s === 429) return /quota|billing|balance|credit/i.test(String(bodyText || ''));
  return false;
}

/**
 * The client answer when a group has no leg left: the shape a spent day has today (402, no
 * retry-after), never the provider's text. Also returned when a leg closed its group and the walk
 * found nothing else.
 */
export function accountClosedError(adapterId, { own = false } = {}) {
  const message = own
    ? `${adapterId}: the provider refused this source's account; this source is closed`
    : `${adapterId}: the provider refused this source's account; no other source of its group answers`;
  const err = new LlmError(message, {
    status: 402, type: 'quota_exceeded_error', provider: adapterId,
  });
  err.accountClosed = true;
  return err;
}

export function discoveredPath(dataDir, adapterId) {
  return path.join(dataDir, 'discovered', `${adapterId}.json`);
}

const discoveredCache = new Map();

/** A Set of discovered ids, or null when the file is missing or unreadable. Re-read on mtime change. */
export function readDiscovered(file) {
  let st;
  try { st = fs.statSync(file); } catch { discoveredCache.delete(file); return null; }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const hit = discoveredCache.get(file);
  if (hit && hit.stamp === stamp) return hit.set;
  let set = null;
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ids = Array.isArray(doc) ? doc : doc?.ids;
    if (Array.isArray(ids)) set = new Set(ids.filter((x) => typeof x === 'string'));
  } catch { set = null; }
  discoveredCache.set(file, { stamp, set });
  return set;
}

/**
 * Ids that are free in a NewAPI-style public price table (`{ data: [{ model_name, quota_type,
 * model_price, model_ratio }], tiered_pricing: { <model>: … } }`): a model counts only when
 * quota_type, model_price and model_ratio are all present and zero and it has no tiered entry.
 * A completion ratio multiplies model_ratio, so zero there is zero out. Anything missing,
 * unreadable or not numeric is not free.
 */
export function freeModelsFromPriceTable(body) {
  const rows = Array.isArray(body?.data) ? body.data : [];
  const tiered = body?.tiered_pricing && typeof body.tiered_pricing === 'object' ? body.tiered_pricing : {};
  const out = [];
  for (const m of rows) {
    if (!m || typeof m.model_name !== 'string' || !m.model_name) continue;
    if (m.quota_type !== 0 || m.model_price !== 0 || m.model_ratio !== 0) continue;
    if (Object.hasOwn(tiered, m.model_name)) continue;
    if (!out.includes(m.model_name)) out.push(m.model_name);
  }
  return out;
}

/** `source` is a host and path only: never a query, never a credential. */
export function writeDiscovered(file, ids, meta = null) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, ids: [...ids], ...(meta ? { source: meta.source, at: meta.at } : {}) }, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function at(obj, dotted) {
  let v = obj;
  for (const k of String(dotted).split('.')) {
    if (v == null || typeof v !== 'object') return undefined;
    v = v[k];
  }
  return v;
}

const isZero = (v) => (typeof v === 'number' && v === 0) || (typeof v === 'string' && /^\s*0+(\.0+)?\s*$/.test(v));

/** Ids whose input and output price are both zero. A missing price field never counts as free. */
export function freeModels(list, { inputPricePath, outputPricePath } = DEFAULT_PRICE_PATHS) {
  const arr = Array.isArray(list) ? list : (Array.isArray(list?.data) ? list.data : []);
  const out = [];
  for (const m of arr) {
    if (!m || typeof m.id !== 'string') continue;
    if (isZero(at(m, inputPricePath)) && isZero(at(m, outputPricePath))) out.push(m.id);
  }
  return out;
}
