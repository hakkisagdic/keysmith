/**
 * Daily request caps: how many requests each gateway key made today, and whether one more fits.
 *
 * A key entry's `perDay` (keys.js) caps the requests it may make in one local calendar day. A
 * request is counted once, when it is let in — before its body is read, before any adapter or
 * alias leg is chosen — so an alias that fails over, a CLI that is asked again, a tool route
 * that walks three legs, a stream and an embedding are each one request, and a request that
 * fails is one too. Over the cap the gateway answers 429 with a `retry-after` up to the next
 * local midnight, when every count starts again at 0.
 *
 * Counts live in memory and are rebuilt at start from usage.jsonl: a request writes one usage
 * row, stamped with its key's fingerprint, so today's rows are today's requests. (A request
 * refused before it was read — a body that is not JSON — costs nothing upstream and leaves no
 * row: it is counted while the gateway runs, not after a restart.) Refusals over the cap are
 * counted apart and never count toward it.
 *
 * Every key is counted, capped or not — the status page shows today's requests per key — and
 * only a key with a cap is ever refused. Nothing here holds or prints a key: keys are counted by
 * fingerprint.
 */
export class DailyQuota {
  /** `now`: the clock (ms), injectable so a test can cross midnight. */
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.day = dayOf(this.now());
    this.counts = new Map(); // fp -> requests let in today
    this.refused = new Map(); // fp -> requests refused today, over the cap
    this.tokens = new Map(); // fp -> tokens spent today (reported, or estimated from bytes)
    this.estimated = new Set(); // fps with at least one estimated row today
    this.warned = new Map(); // `${kind}:${fp}` -> { near, out }: cap states already reported today
  }

  /** Start again at 0 when the local day changed since the last look. */
  _roll(t = this.now()) {
    const d = dayOf(t);
    if (d === this.day) return t;
    this.day = d;
    this.counts.clear();
    this.refused.clear();
    this.tokens.clear();
    this.estimated.clear();
    this.warned.clear();
    return t;
  }

  /**
   * The cap state key `fp` first reached today for `kind` (`requests` or `tokens`) with `used`
   * of `cap`: `[]`, `['near']` at 80 % or `['out']` at 100 %. Each state is reported at most once
   * per key per local day, so a key that jumps from under 80 % to over the cap says just `out`.
   * The caller writes the line, because only it knows the key's label and log sink.
   */
  noticeThreshold(fp, kind, used, cap) {
    this._roll();
    if (cap == null) return [];
    const key = `${kind}:${fp}`;
    const seen = this.warned.get(key) || { near: false, out: false };
    const reached = [];
    const state = capState(used, cap);
    if (state === 'near' && !seen.near) {
      seen.near = true;
      reached.push('near');
    }
    if (state === 'out' && !seen.out) {
      seen.out = true;
      reached.push('out');
    }
    this.warned.set(key, seen);
    return reached;
  }

  /**
   * Today's counts out of a UsageLog: one per row stamped with a key (`key: "fp:…"`) written
   * since local midnight, the cap's own refusals (`status: "limited"`) left out.
   */
  seed(usage) {
    const t = this._roll();
    if (!usage?.rowsSince) return;
    for (const row of usage.rowsSince(startOfDay(t))) {
      if (typeof row.key !== 'string' || !row.key.startsWith('fp:') || row.status === 'limited') continue;
      const fp = row.key.slice(3);
      this.counts.set(fp, (this.counts.get(fp) || 0) + 1);
      const r = rowTokens(row);
      this.addTokens(fp, r.tokens, r.estimated);
    }
  }

  /** Add `n` tokens to key `fp`'s count for today; `estimated` marks a count made from bytes. */
  addTokens(fp, n, estimated = false) {
    this._roll();
    if (!Number.isFinite(n) || n < 0) return;
    this.tokens.set(fp, (this.tokens.get(fp) || 0) + n);
    if (estimated && n > 0) this.estimated.add(fp);
  }

  /**
   * The token cap's check, without counting a request: `{ ok: true }` when key `fp` is under
   * `tokensPerDay` (or has none), else `{ ok: false, tokens, tokensPerDay, retryAfter, first }`.
   * A request already in flight may overshoot the cap by its own size: tokens are known only
   * after the answer, so the cap refuses the NEXT request once the day's tokens reached it.
   */
  admitTokens(fp, tokensPerDay = null) {
    const t = this._roll();
    const tokens = this.tokens.get(fp) || 0;
    if (tokensPerDay == null || tokens < tokensPerDay) return { ok: true, tokens };
    const refused = (this.refused.get(fp) || 0) + 1;
    this.refused.set(fp, refused);
    return { ok: false, tokens, tokensPerDay, retryAfter: Math.max(1, Math.ceil((nextMidnight(t) - t) / 1000)), first: refused === 1 };
  }

  /**
   * Let one request of key `fp` in, or not. Without a cap (`perDay` null) it is always let in
   * and counted. `{ ok: true, count }`, or `{ ok: false, count, perDay, retryAfter, first }` —
   * `retryAfter` the whole seconds to the next local midnight, `first` true for the day's first
   * refusal of that key.
   */
  admit(fp, perDay = null) {
    const t = this._roll();
    const count = this.counts.get(fp) || 0;
    if (perDay != null && count >= perDay) {
      const refused = (this.refused.get(fp) || 0) + 1;
      this.refused.set(fp, refused);
      return { ok: false, count, perDay, retryAfter: Math.max(1, Math.ceil((nextMidnight(t) - t) / 1000)), first: refused === 1 };
    }
    this.counts.set(fp, count + 1);
    return { ok: true, count: count + 1 };
  }

  /** `{ requests, refused }` of key `fp` today. */
  today(fp) {
    this._roll();
    return { requests: this.counts.get(fp) || 0, refused: this.refused.get(fp) || 0 };
  }

  /** `{ tokens, tokensEstimated }` of key `fp` today (kept apart from `today`, whose shape others compare). */
  tokensToday(fp) {
    this._roll();
    return { tokens: this.tokens.get(fp) || 0, tokensEstimated: this.estimated.has(fp) };
  }
}

function reportedTokens(usage, reason) {
  if (reason || usage?.reason || !Number.isFinite(usage?.input) || !Number.isFinite(usage?.output) || usage.input < 0 || usage.output < 0) {
    return null;
  }
  // A harness that reports only a total (Goose's `complete.total_tokens`) leaves input and output at 0
  // and stores the total beside them (src/parsers.js): the total is what the run spent, and a total of
  // 0 reports nothing. Only a stored `total` counts: a total kept as a hidden (non-enumerable) property
  // is never written to the log, so the live count and the count seeded from the log agree.
  if (usage.input === 0 && usage.output === 0 && Object.prototype.propertyIsEnumerable.call(usage, 'total')) {
    return Number.isFinite(usage.total) && usage.total > 0 ? usage.total : null;
  }
  return usage.input + usage.output;
}

/**
 * The total a total-only report spent, kept beside an unknown (unpriced) split by the server's stamp
 * (`reportedTotal`, src/server.js): it counts against the daily limit; a total of 0 or none reports nothing.
 */
function keptTotal(n) {
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The tokens a row's own (terminal) leg reported: its counts, else the total its stamp kept. */
function ownReported(row, usage) {
  return reportedTokens(usage, row.usageReason) ?? keptTotal(row.reportedTotal);
}

function reportedLegTokens(leg) {
  return reportedTokens(leg?.usage, leg?.usageReason) ?? keptTotal(leg?.reportedTotal) ?? 0;
}

/**
 * Whether a fallback row's own (terminal) leg counts: it answered (`ok`, the `answered` mark) or
 * reported tokens. A terminal leg refused before answering counts nothing; rowTokens and
 * sourceTokens share this rule, so a row's per-source split adds up to its total.
 */
function ownLegCounts(row) {
  return row.status === 'ok' || row.answered === true || ownReported(row, row.ownUsage) > 0;
}

/**
 * What one usage row spent, in tokens: `usage.input + usage.output` when the row reports both as
 * numbers; the stored `usage.total` of a total-only report (input and output 0, a total beside them),
 * or the `reportedTotal` the server's stamp keeps beside a total-only report's unknown split;
 * a fallback row's terminal leg refused before answering counts nothing (as in sourceTokens);
 * otherwise (usage null, absent or unknown, a total-only report without a total above 0)
 * `max(1, ceil((bytesIn + bytesOut) / 4))`, marked `estimated`. A cache hit costs 0. Bytes
 * over-count tool-heavy JSON, the safe direction.
 */
export function rowTokens(row) {
  if (!row || typeof row !== 'object') return { tokens: 0, estimated: false };
  if (Object.hasOwn(row, 'ownUsage')) {
    const own = ownLegCounts(row) ? requestTokens(row, row.ownUsage) : { tokens: 0, estimated: false };
    return {
      tokens: own.tokens + (Array.isArray(row.failedLegs) ? row.failedLegs : []).reduce((n, leg) => n + reportedLegTokens(leg), 0),
      estimated: own.estimated,
    };
  }
  return requestTokens(row, row.usage);
}

function requestTokens(row, u) {
  if (row.cache === 'hit' || row.cache === 'hit-semantic') return { tokens: 0, estimated: false };
  const tokens = ownReported(row, u);
  if (tokens !== null) {
    // A cut answer's first usage frame can carry a placeholder 0/0 (Anthropic's message_start):
    // the start of an answer is not a report of nothing spent. A whole `ok` row's 0/0 is real,
    // and an error row without the `answered` mark (older rows) keeps its real counts.
    if (tokens > 0 || row.status === 'ok' || row.answered !== true) return { tokens, estimated: false };
  }
  const bytes = (Number.isFinite(row.bytesIn) ? row.bytesIn : 0) + (Number.isFinite(row.bytesOut) ? row.bytesOut : 0);
  return { tokens: Math.max(1, Math.ceil(bytes / 4)), estimated: true };
}

/**
 * What one row spent per source, as a Map of adapter id to tokens. A row counts when it was
 * answered: `ok`, real token counts, or the adapter's `answered` mark (an answer had begun);
 * a `limited`/refused-before-answer row, and a cache hit, count nothing. A failed leg's own
 * usage is charged to the source named by its target, the rest to `row.adapter`; the split
 * never adds more than the row's own total, so nothing is counted twice. Used by the live
 * funnel (catalogue.noteSourceTokens) and by the restart seeds (usage.dayTokensByAdapter).
 */
export function sourceTokens(row) {
  const out = new Map();
  if (!row || typeof row !== 'object' || row.status === 'limited') return out;
  if (Object.hasOwn(row, 'ownUsage')) {
    const add = (id, tokens) => {
      if (id && tokens > 0) out.set(id, (out.get(id) || 0) + tokens);
    };
    for (const leg of Array.isArray(row.failedLegs) ? row.failedLegs : []) add(failedLegSource(leg), reportedLegTokens(leg));
    if (ownLegCounts(row)) add(row.adapter, requestTokens(row, row.ownUsage).tokens);
    return out;
  }
  const answered =
    row.status === 'ok' ||
    row.answered === true ||
    ownReported(row, row.usage) !== null;
  if (!answered) return out;
  const total = rowTokens(row).tokens;
  if (!(total > 0)) return out;
  let rest = total;
  for (const f of Array.isArray(row.failedLegs) ? row.failedLegs : []) {
    if (!(rest > 0)) break;
    const n = reportedLegTokens(f);
    if (!(n > 0)) continue;
    const id = failedLegSource(f);
    if (!id) continue;
    const take = Math.min(n, rest);
    out.set(id, (out.get(id) || 0) + take);
    rest -= take;
  }
  if (rest > 0 && typeof row.adapter === 'string' && row.adapter) {
    out.set(row.adapter, (out.get(row.adapter) || 0) + rest);
  }
  return out;
}

/** The source a failed leg names: its recorded adapter, else the adapter part of `adapter/model`. */
function failedLegSource(f) {
  if (typeof f?.adapter === 'string' && f.adapter) return f.adapter;
  const target = typeof f?.target === 'string' ? f.target : '';
  const slash = target.indexOf('/');
  return (slash < 0 ? target : target.slice(0, slash)) || null;
}

/**
 * How much of a daily cap is used: `out` at or over it, `near` at 80 % or more, else `ok`.
 * No cap (`null`) is always `ok`; `cap: 0` refuses everything, so it is `out` from the start.
 */
export function capState(used, cap) {
  if (cap == null) return 'ok';
  const n = Number(used) || 0;
  if (n >= cap) return 'out';
  if (cap > 0 && n >= Math.ceil(cap * 0.8)) return 'near';
  return 'ok';
}

/** Observes source counters without altering what the catalogue limiter admits. */
export class SourceDailyQuota {
  constructor({ usage, log, now }) {
    this.usage = usage;
    this.log = log;
    this.day = dayOf(now());
    this.sources = usage?.sourceQuotaSnapshot?.(this.day) ?? new Map();
    this.lines = [];
    // Only warnings survive a restart. The limiter resets request counts and seeds tokens lazily.
    for (const row of this.sources.values()) {
      delete row.requests;
      delete row.tokens;
    }
    if (this.sources.size) this._publish();
  }

  note(id, kind, used, t, entry = null) {
    const day = dayOf(t);
    if (this.day !== day) {
      this.day = day;
      this.sources.clear();
    }
    const row = this.sources.get(id) ?? {};
    if (row[kind] === used) return;
    row[kind] = used;
    this.sources.set(id, row);
    const cap = entry?.limits[`${kind}PerDay`];
    const state = cap ? capState(used, cap) : 'ok';
    const bit = state === 'near' ? 1 : state === 'out' ? 2 : 0;
    const warnings = `${kind}Warnings`;
    if (bit && !(row[warnings] & bit)) {
      row[warnings] = (row[warnings] || 0) | bit;
      const threshold = state === 'near' ? '80% of ' : '';
      const reset = new Date(nextMidnight(t)).toISOString();
      this.lines.push(`source ${JSON.stringify(entry.source)} is at ${threshold}its daily cap: ${used} of ${cap} ${kind} used (resets ${reset})`);
    }
    this._publish();
  }

  _publish() {
    if (!this.usage?.writeSourceQuotaSnapshot && !this.lines.length) return;
    this.dirty = true;
    // Coalesce counter updates. Persist the warning marker before emitting its line.
    this.pending ??= new Promise((resolve) => setImmediate(resolve)).then(async () => {
      while (this.dirty) {
        this.dirty = false;
        const lines = this.lines.splice(0);
        try { await this.usage?.writeSourceQuotaSnapshot?.(this.day, this.sources); } catch {}
        for (const line of lines) {
          try { this.log(line); } catch {}
        }
      }
      this.pending = null;
    });
  }

  flush() {
    return this.pending;
  }
}

/** The local calendar day of `t` (ms), `2026-10-20`. */
export function dayOf(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Local midnight at the start of the day of `t`, in ms. */
export function startOfDay(t) {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** The next local midnight after `t`, in ms (a DST day is 23 or 25 hours long, and so is this). */
export function nextMidnight(t) {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
}

/**
 * The refusal's reason: names the cap and when it resets, never the key (not even its
 * fingerprint) and never the cap's number (a body with 429/500/502/503/504/524 in it makes
 * opencode retry). The number travels in the `x-keysmith-limit` header (server.js).
 */
export function overCapMessage({ retryAfter }) {
  const minutes = Math.max(1, Math.ceil(retryAfter / 60));
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  const wait = h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
  return `this key's daily cap on requests is used up for today; it resets at local midnight, in ${wait} (retry-after: ${retryAfter} s)`;
}

/** The token cap's refusal reason: names the cap and when it resets, never the key or its number. */
export function overTokensMessage({ retryAfter }) {
  const minutes = Math.max(1, Math.ceil(retryAfter / 60));
  const [h, m] = [Math.floor(minutes / 60), minutes % 60];
  const wait = h ? `${h} h${m ? ` ${m} min` : ''}` : `${m} min`;
  return `this key's daily cap on tokens is used up for today; it resets at local midnight, in ${wait} (retry-after: ${retryAfter} s)`;
}

/**
 * Rolling 60-second request limiter (`perMinute` on an `auth.keys` entry), keyed by fingerprint.
 * Admitted requests record their timestamp; refused requests are never counted toward the limit.
 */
export class MinuteLimiter {
  /** `now`: the clock (ms), injectable so a test can advance 61 s. */
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.windows = new Map(); // fp -> ms timestamps of requests let in within the last 60 s
    this.lastLoggedAt = new Map(); // fp -> ms timestamp of last first-in-minute refusal
  }

  _prune(fp, t) {
    const cur = this.windows.get(fp);
    if (!cur || !cur.length) return [];
    const cutoff = t - 60_000;
    if (cur[0] > cutoff) return cur;
    const next = cur.filter((x) => x > cutoff);
    if (next.length) this.windows.set(fp, next);
    else this.windows.delete(fp);
    return next;
  }

  /**
   * Let one request of key `fp` in, or refuse it when `perMinute` requests were already let in
   * during the last 60 s. `{ ok: true, count }` or `{ ok: false, count, perMinute, retryAfter, first }`.
   */
  admit(fp, perMinute = null) {
    const t = this.now();
    const hits = this._prune(fp, t);
    if (perMinute != null && hits.length >= perMinute) {
      const unblockAt = perMinute === 0 ? t + 60_000 : hits[hits.length - perMinute] + 60_000;
      const retryAfter = Math.min(60, Math.max(1, Math.ceil((unblockAt - t) / 1000)));
      const prevLog = this.lastLoggedAt.get(fp);
      const first = prevLog === undefined || t - prevLog >= 60_000;
      if (first) this.lastLoggedAt.set(fp, t);
      return { ok: false, count: hits.length, perMinute, retryAfter, first };
    }
    hits.push(t);
    this.windows.set(fp, hits);
    return { ok: true, count: hits.length };
  }

  /** Undo the most recent admission of `fp` when a later limit (`perDay`) refuses the request. */
  unadmit(fp) {
    const hits = this.windows.get(fp);
    if (!hits || !hits.length) return;
    hits.pop();
    if (!hits.length) this.windows.delete(fp);
  }
}

/** The per-minute refusal's reason: names the limit and retry-after, never the key. */
export function overMinuteMessage({ perMinute, retryAfter }) {
  return `this key's per-minute limit of ${perMinute} request${perMinute === 1 ? '' : 's'}/minute is reached; try again in ${retryAfter} s (retry-after: ${retryAfter} s)`;
}
