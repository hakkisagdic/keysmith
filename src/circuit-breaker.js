/**
 * Per-adapter circuit breaker.
 *
 * Failover asks a dead provider again on every request and pays its timeout each time. The
 * breaker remembers consecutive upstream failures per adapter (the upstream source, not the
 * model): after `failureThreshold` of them the adapter is passed by for `cooldownMs`, then ONE
 * probe request is let through (half-open) and the breaker closes again when it succeeds.
 *
 * `stopAfter` consecutive failures STOP the adapter, for hours and not seconds. An open breaker is
 * a preference: a route with nobody else to ask still asks (`force`). A stop is a refusal: nothing
 * is sent until `stopMs` is over, then one probe; each failed probe doubles the pause up to
 * `stopMaxMs`. Both count the same failures in one counter, so either may come first: a stop below
 * `failureThreshold` skips the short cooldown, one above it is reached by the open breaker's failing
 * probes. A stop is kept in a file (src/stopped-sources.js), so a restart does not forget it, and is
 * told to `onEvent` once, as is the recovery.
 *
 * The clock is injectable. Nothing here is a key, a header or an upstream error body: a state holds
 * counters, timestamps and the last failure's status number.
 *
 * Off unless `circuitBreaker.enabled` is true (or an adapter's own `circuitBreaker.enabled`), and
 * without a `stopAfter` above 0 nothing is ever stopped. A value that does not validate is a doctor
 * error and the breaker stays off (`resolveBreakerConfig`), the way the response cache does.
 */
import { refusalText } from './retry-text.js';
import { LlmError } from './util.js';

const HOUR_MS = 3_600_000;

export const BREAKER_DEFAULTS = Object.freeze({ enabled: false, failureThreshold: 3, cooldownMs: 30_000, stopAfter: 0, stopMs: 2 * HOUR_MS, stopMaxMs: 24 * HOUR_MS });

const FIELDS = Object.keys(BREAKER_DEFAULTS);
const MAX_COOLDOWN_MS = 24 * HOUR_MS;
const MAX_STOP_MS = 30 * 24 * HOUR_MS;
/** A probe of a stopped source that never reported is given up on after this at the earliest: a CLI may run for many minutes. */
const STOP_PROBE_MS = HOUR_MS;
/** `caller_keeps_asking`: this many refused requests within an hour, told at most once a day. */
const ASKING = { count: 20, withinMs: HOUR_MS, everyMs: 24 * HOUR_MS };
/** How soon a change of the stop file is tried again while another writer holds it. */
const SAVE_AGAIN_MS = 500;

function whole(n) {
  return Number.isInteger(n) && n >= 1 && n <= Number.MAX_SAFE_INTEGER;
}

function checkBlock(raw, where, errors) {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push(`${where} must be an object, e.g. {"enabled": true, "failureThreshold": 3, "cooldownMs": 30000}`);
    return;
  }
  if (Object.hasOwn(raw, 'enabled') && typeof raw.enabled !== 'boolean') errors.push(`${where}.enabled must be true or false`);
  if (Object.hasOwn(raw, 'failureThreshold') && !whole(raw.failureThreshold)) errors.push(`${where}.failureThreshold must be a whole number, 1 or more`);
  if (Object.hasOwn(raw, 'cooldownMs') && !(whole(raw.cooldownMs) && raw.cooldownMs <= MAX_COOLDOWN_MS)) errors.push(`${where}.cooldownMs must be a whole number of milliseconds, 1 to ${MAX_COOLDOWN_MS}`);
  if (Object.hasOwn(raw, 'stopAfter') && !(raw.stopAfter === 0 || whole(raw.stopAfter))) errors.push(`${where}.stopAfter must be a whole number, 1 or more, or 0 for never`);
  for (const k of ['stopMs', 'stopMaxMs']) {
    if (Object.hasOwn(raw, k) && !(whole(raw[k]) && raw[k] <= MAX_STOP_MS)) errors.push(`${where}.${k} must be a whole number of milliseconds, 1 to ${MAX_STOP_MS}`);
  }
  if (raw.stopMaxMs < raw.stopMs) errors.push(`${where}.stopMaxMs must not be below stopMs`);
  for (const k of Object.keys(raw)) if (!FIELDS.includes(k)) errors.push(`${where} has an unknown field "${k}"`);
}

/** `raw` over `base`, field by field. A block that names one of `stopMs` and `stopMaxMs` moves the other to fit it. */
function settings(raw, base) {
  const s = {};
  for (const k of FIELDS) s[k] = Object.hasOwn(raw, k) ? raw[k] : base[k];
  if (Object.hasOwn(raw, 'stopMs')) s.stopMaxMs = Math.max(s.stopMs, s.stopMaxMs);
  else s.stopMs = Math.min(s.stopMs, s.stopMaxMs);
  return s;
}

/**
 * `circuitBreaker` from config (and each adapter's own override in `adapters.<id>.circuitBreaker`).
 * Absent is the default: off, no error. Any bad value is `{ enabled: false, adapters: {}, error }`:
 * the breaker stays off for every adapter and doctor prints `error`.
 */
export function resolveBreakerConfig(raw, adaptersCfg = null) {
  const off = { ...BREAKER_DEFAULTS, enabled: false, adapters: {} };
  const errors = [];
  if (raw != null) checkBlock(raw, 'circuitBreaker', errors);
  const overrides = {};
  if (adaptersCfg && typeof adaptersCfg === 'object') {
    for (const [id, a] of Object.entries(adaptersCfg)) {
      if (!a || typeof a !== 'object' || !Object.hasOwn(a, 'circuitBreaker')) continue;
      checkBlock(a.circuitBreaker, `adapters.${id}.circuitBreaker`, errors);
      overrides[id] = a.circuitBreaker;
    }
  }
  if (errors.length) return { ...off, error: `${errors.join('; ')} — circuit breaker stays off` };
  const base = settings(raw && typeof raw === 'object' ? raw : {}, BREAKER_DEFAULTS);
  const adapters = {};
  for (const [id, o] of Object.entries(overrides)) adapters[id] = settings(o, base);
  return { ...base, adapters, error: null };
}

/** The settings of `id` when `config` (resolveBreakerConfig's) can stop it, else null. */
export function stopSettings(config, id) {
  const s = config.adapters?.[id] || config;
  return s.enabled === true && s.stopAfter > 0 ? s : null;
}

/** Account-level statuses that say nothing about the source once its credentials change. */
const ACCOUNT_STATUSES = [401, 402, 403, 429];

/**
 * Whether a status the source answered with is a failure of its own: it could not answer, or it refused
 * the source's own key (401) or account (402), which fails for every caller. Not a 403: providers also
 * use it for one model or one text.
 */
export function countsAsFailure(status) {
  if (typeof status !== 'number') return true; // no status: a network error or a timeout
  return status >= 500 || [401, 402, 408, 429].includes(status);
}

/**
 * Whether a source failed over the request and not over itself, read off its text. A CLI that does not
 * tell the provider's status (`upstreamStatus`), and an error without a number inside a 200 answer, has
 * none: whatever it says ("internal error", "quota reached", a model it does not have) becomes a 502, or
 * a 504 when keysmith's clock stopped it. An HTTP source answers a wrong model name or a prompt too long
 * with a 4xx, which never counts; these must not either, or one misconfigured caller would stop the
 * source for everyone. What is not known counts.
 */
const REQUEST_FAULT_TEXTS = [
  /\b(?:unknown|invalid|unsupported|unrecogni[sz]ed|nonexistent|no such) model\b/i,
  /model[_\s]?not[_\s]?found/i,
  /\bmodel\b(?! metadata)[^\n]{0,160}\b(?:does not exist|may not exist|not found|is not supported|is not available|is not recogni[sz]ed)\b/i,
  /prompt is too long|context_length_exceeded|maximum context length/i,
  /argument list too long|\bE2BIG\b/i,
];
/** The provider's 4xx, told inside the text: Claude Code's `API Error: 400 {…}`, an error body in JSON. It says more than the words around it. */
const TOLD_IN_TEXT = /\bAPI Error:?\s*(?:400|403|404|413|422)\b|"status"\s*:\s*(?:400|403|404|413|422)\b/i;
/** What a source says of itself while it cannot answer: next to one of these, "model x is not available" is an outage. */
const OUTAGE_TEXT = /temporar|currently|right now|at the moment|capacity|overload/i;
/**
 * Whether a model name could pass for the source's own words in an error that repeats it: it holds a word
 * the patterns here look for, or characters or a length that keep them from matching. The caller chose it.
 */
export function isOddModelName(name) {
  const text = String(name ?? '');
  return !/^[\w.:/@+[\]-]{0,60}$/.test(text) || OUTAGE_TEXT.test(text) || /metadata/i.test(text);
}
/** A longer name that nothing here lists never counts: the text of an error is cut at 300 characters, and behind such a name nothing of the source's own words is left. */
export const MAX_MODEL_NAME = 200;
/**
 * `oddModel`: the request asked for a name that is odd (`isOddModelName`) and that nothing here lists. A text
 * about a model then says nothing of the source; one that names none ("fetch failed") is judged as ever.
 */
export function isCliRequestFault(message, oddModel = false) {
  const text = String(message ?? '').slice(0, 4000).replace(/\bnot currently (?=supported\b)/gi, 'not ');
  if (TOLD_IN_TEXT.test(text) || (oddModel && /\bmodels?(?![a-z])/i.test(text))) return true;
  return !OUTAGE_TEXT.test(text) && REQUEST_FAULT_TEXTS.some((p) => p.test(text));
}

/** What marks an error as keysmith's own refusal or failure. */
const FAILED_HERE = ['spendCap', 'spendUnpriced', 'scopeDenied', 'clientError', 'toolsNotCarried', 'localFailure', 'localLimit', 'accountClosed', 'notAsked'];

/** Whether a leg failed in keysmith and not at its source: it says nothing of the source, neither its health nor its speed. */
export function failedHere(err) {
  return !err?.sourceBroken && FAILED_HERE.some((k) => err?.[k]);
}

/**
 * The failure that speaks for a leg's source: the error itself, or, when keysmith refused the request that
 * should have followed a failed one (a timeout, native tools the source refused), that failure
 * (`sourceError`). The client gets the refusal; the source was asked and failed before it.
 */
export const sourceFailure = (err) => err?.sourceError ?? err;

/** The status a failed leg counts with: the provider's own when it gave one, else the error's, else null. */
export function failureStatus(err) {
  return [err?.upstreamStatus, err?.status].find((n) => typeof n === 'number') ?? null;
}

/**
 * Whether a leg failed because of its SOURCE: the one place that says what counts. Not when the client
 * had left (`clientLeft`: what a source says while it is being stopped is not its own), not when
 * keysmith refused before the source was asked, not when the request is at fault. A 500 or a 503 that no
 * provider answered with is keysmith's: a workspace file it cannot write, a bridge that is full. The
 * exception is marked where it is thrown (`sourceBroken`): a source whose own setup cannot work, a CLI
 * not on PATH or a key or secret that cannot be read. A failed CLI run is a 502 or a 504, or a 401 when
 * the CLI asks for a sign-in. `oddModel`: see `isCliRequestFault`.
 */
export function isSourceFailure(err, clientLeft = false, oddModel = false) {
  if (clientLeft) return false;
  if (err?.sourceBroken) return true;
  // `invalidOutput`: an answer came and could not be used. `requestFault`: the request's fault (`eventError`).
  if (failedHere(err) || err?.invalidOutput || err?.requestFault) return false;
  const status = failureStatus(err);
  const told = typeof err?.upstreamStatus === 'number';
  if (!told && (status === 500 || status === 503 || (status === 502 && isCliRequestFault(err.message, oddModel)))) return false;
  return countsAsFailure(status);
}

/** `retry-after` (seconds, or an HTTP date) as milliseconds from `nowMs`, or 0. */
export function retryAfterMs(value, nowMs = Date.now()) {
  if (value == null || value === '') return 0;
  const n = Number(value);
  if (Number.isFinite(n)) return Math.max(0, Math.round(n * 1000));
  const t = Date.parse(String(value));
  return Number.isFinite(t) ? Math.max(0, t - nowMs) : 0;
}

/** `2027-01-31T10:00:00Z`, rounded up to the second: no fraction, whose digits a client could read as a status. */
export function stopTime(ms) {
  return new Date(Math.ceil(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/**
 * The answer to a request for a stopped adapter (`v`: what `check` or `peek` said of it): 424.
 *
 * The Anthropic and OpenAI SDKs and the ai-sdk retry 408, 409, 429 and every 5xx by themselves, at
 * once or after a `retry-after` of up to a minute, so any of those would bring back the hammering the
 * stop is there to end. 401 and 403 are not retried, but clients read them as a bad key and give up
 * the gateway with every other source on it, and 402 as a bill to pay. 424 (a dependency failed) is
 * retried by none of them. `retry-after` still says the real wait, for a script that reads it, and
 * the text keeps clear of the words opencode retries any status on (src/retry-text.js).
 */
export function stoppedSourceError(id, v, nowMs = Date.now()) {
  const name = refusalText(id, null);
  const when = v.probing ? 'one request is asking it now whether it is back' : `it is not asked before ${stopTime(v.endsAt)}`;
  const err = new LlmError(
    `${name ? `adapter "${name}"` : 'this source'} is stopped after ${refusalText(v.failures, 'many')} failures in a row: ${when}; ${name ? `keysmith open ${name}` : 'keysmith open, with its name,'} opens it at once`,
    { status: 424, type: 'upstream_error', provider: name, code: 'source_stopped' },
  );
  err.retryAfter = Math.max(1, Math.ceil((v.probing ? v.retryAfterMs : v.endsAt - nowMs) / 1000));
  err.stoppedAdapter = id;
  return err;
}

export class CircuitBreakerRegistry {
  /**
   * @param {object} opts
   * @param {object} [opts.config] the output of resolveBreakerConfig
   * @param {() => number} [opts.now] clock in ms
   * @param {(m: string) => void} [opts.log]
   * @param {(m: string) => void} [opts.warn] where a stop, its end and a broken stop file are said; `log` without one
   * @param {object} [opts.file] where stops are kept (StoppedSources); in memory without one
   * @param {(event: object) => void} [opts.onEvent] told of a stop, a recovery and a caller that keeps asking
   */
  constructor({ config = null, now = null, log = () => {}, warn = log, file = null, onEvent = () => {} } = {}) {
    this.config = config || resolveBreakerConfig(null);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.log = log;
    this.warn = warn;
    this.file = file;
    this.onEvent = onEvent;
    this.states = new Map();
    // Raised each time an adapter is stopped, recovers or is opened: see `_isLate`.
    this.epochs = new Map();
    this.probes = 0;
    this.asking = new Map();
    // The adapters whose stop, or its end, is not in the file yet: for these the file is out of date.
    this.unsaved = new Set();
    this._sync();
  }

  /** Take over a reloaded config. A stop that the new settings no longer make is lifted, in the file too. */
  configure(config) {
    this._sync();
    this.config = config;
    for (const [id, s] of [...this.states]) {
      if (!s.stop || stopSettings(config, id)) continue;
      this._lift(id);
      this.warn(`circuit breaker: ${id} is not stopped any more: stopAfter is off`);
    }
    // The same file says more now when an adapter's stop was switched on.
    this._sync(true);
  }

  /** The settings in force for `id`, or null when its breaker is off. */
  settingsFor(id) {
    const s = this.config.adapters?.[id] || this.config;
    return s.enabled === true ? s : null;
  }

  /** True when any adapter's breaker may be on: the walks skip every hook otherwise. */
  get active() {
    return this.config.enabled === true || Object.values(this.config.adapters || {}).some((s) => s.enabled === true);
  }

  _state(id) {
    let s = this.states.get(id);
    if (!s) {
      s = { state: 'closed', failures: 0, openUntil: 0, probe: false, probeId: 0, oldProbe: 0, probeAt: 0, lastFailureAt: 0, lastStatus: null, trips: 0, stop: null };
      this.states.set(id, s);
    }
    return s;
  }

  /** How long a probe that says nothing holds its place. */
  _probeMs(s, set) {
    return s.stop ? Math.max(set.stopMs, STOP_PROBE_MS) : Math.max(set.cooldownMs, 30_000) * 2;
  }

  _probeStale(s, set) {
    return s.probe && this.now() - s.probeAt >= this._probeMs(s, set);
  }

  /* ---- the stop: its file, its start and its end */

  /**
   * Bring the states in line with the file when it changed: a stop in it that is not known here (a
   * restart, another process) holds, and one that was written and is gone was opened (`keysmith
   * open`). A file that cannot be read changes nothing. `again`: look at an unchanged one too.
   */
  _sync(again = false) {
    if (!this.file || !(this.config.stopAfter > 0 || Object.values(this.config.adapters || {}).some((s) => s.stopAfter > 0))) return;
    const read = this.file.read();
    if (read === this._read && !again) return;
    const was = this._read;
    this._read = read;
    if (read.problem) {
      if (read.problem !== was?.problem) this.warn(`! stop file: ${read.problem}; the stops in it are not known, and it is replaced (a copy is kept) at the next stop`);
      return;
    }
    for (const [id, e] of read.stopped) {
      if (!stopSettings(this.config, id) || this.unsaved.has(id)) continue;
      const s = this._state(id);
      if (!s.stop) {
        this._bump(id);
        this.log(`circuit breaker: ${id} is stopped (from the stop file)`);
      } else if (!s.stop.persisted || s.stop.until === e.until) continue;
      Object.assign(s, { state: 'open', failures: e.failures, lastStatus: e.lastStatus, openUntil: e.until, probe: false, probeId: 0, oldProbe: 0, stop: { at: e.at, until: e.until, pauseMs: e.pauseMs, persisted: true } });
    }
    for (const [id, s] of [...this.states]) {
      if (!s.stop?.persisted || read.stopped.has(id)) continue;
      this.states.delete(id);
      this._bump(id);
      this.warn(`circuit breaker: ${id} was opened`);
    }
  }

  /**
   * Write `id`'s stop, or its end, and whatever an earlier write could not. Until a write succeeds what
   * is known here holds over what the file says. A file another writer holds is not waited for, since
   * every request would wait too: it is tried again soon. One that cannot be written is logged, and
   * tried again at the next change. The file is looked at first: a stop taken out of it meanwhile
   * (`keysmith open`) is not written back.
   */
  _save(id = null) {
    if (!this.file) return;
    if (id !== null) this.unsaved.add(id);
    this._sync();
    const entry = (s) => (s?.stop ? { failures: s.failures, lastStatus: s.lastStatus, at: s.stop.at, until: s.stop.until, pauseMs: s.stop.pauseMs } : null);
    const changes = new Map([...this.unsaved].map((k) => [k, entry(this.states.get(k))]));
    // A broken file is replaced by this write: every stop known here goes into the new one.
    if (this.file.read().problem) for (const [k, s] of this.states) if (s.stop) changes.set(k, entry(s));
    try {
      this.file.put(changes);
      for (const [k, e] of changes) if (e) this.states.get(k).stop.persisted = true;
      this.unsaved.clear();
      this._saveFailed = false;
    } catch (e) {
      if (!this._saveFailed) this.warn(`! stop file: ${e.lockHeld ? 'another writer holds it; what changed is written as soon as it is free' : `it cannot be written (${e.code || 'unknown error'}); a restart forgets what changed`}`);
      this._saveFailed = true;
      if (e.lockHeld && !this._saveAgain) {
        this._saveAgain = setTimeout(() => {
          this._saveAgain = null;
          if (this.unsaved.size) this._save();
        }, SAVE_AGAIN_MS);
        this._saveAgain.unref();
      }
    }
  }

  _bump(id) {
    this.epochs.set(id, (this.epochs.get(id) || 0) + 1);
  }

  _stop(id, s, set, t, ra) {
    s.trips++;
    s.stop = { at: t, until: t + Math.min(set.stopMaxMs, Math.max(set.stopMs, ra)), pauseMs: set.stopMs, persisted: false };
    s.state = 'open';
    s.openUntil = s.stop.until;
    s.probe = false;
    s.probeId = 0;
    s.oldProbe = 0;
    this._bump(id);
    this._save(id);
    this.warn(`! circuit breaker: ${id} is stopped after ${s.failures} failure(s) in a row${s.lastStatus ? ` (last status ${s.lastStatus})` : ''}: not asked before ${stopTime(s.stop.until)}, unless keysmith open ${id}`);
    this._tell('source_stopped', id, s);
  }

  /** End a stop without a word: opened by hand, or switched off. */
  _lift(id) {
    this.states.delete(id);
    this._bump(id);
    this._save(id);
  }

  _tell(event, id, s, more = {}) {
    this.onEvent({ event, adapter: id, failures: s.failures, lastStatus: s.lastStatus, until: event === 'source_recovered' ? null : stopTime(s.stop.until), ...more });
  }

  /**
   * Whether an outcome belongs to a request sent before the adapter's last stop, recovery or opening
   * (`ticket`: what `check` gave the request). With many requests in flight the Nth failure stops the
   * adapter while others are still out. Their failures are the same outage: they neither lengthen the
   * pause nor stop it again. Their successes do not open it either: they were sent before the failures
   * that stopped it, so they say nothing newer than those did. While it is stopped only the probe's
   * own outcome counts, and only until another probe takes its place.
   */
  _isLate(id, s, ticket) {
    if (s?.stop) return !ticket?.probe || ticket.probe !== s.probeId;
    return !!ticket && ticket.epoch !== (this.epochs.get(id) || 0);
  }

  /**
   * What `peek` says of a stopped adapter: blocked until its pause is over, and while its one probe is
   * out. A pause that ends more than `stopMaxMs` from now (the clock was set back, the file was edited by
   * hand) is cut to that, in the file too: a restart would begin it anew.
   */
  _peekStop(id, s, set) {
    const t = this.now();
    if (s.stop.until > t + set.stopMaxMs) {
      s.stop.until = s.openUntil = t + set.stopMaxMs;
      this._save(id);
    }
    const v = { enabled: true, stopped: true, state: 'stopped', failures: s.failures };
    if (t < s.stop.until) return { ...v, blocked: true, retryAfterMs: s.stop.until - t, endsAt: s.stop.until };
    if (s.probe && !this._probeStale(s, set)) return { ...v, blocked: true, probing: true, retryAfterMs: 60_000, endsAt: s.probeAt + this._probeMs(s, set) };
    return { ...v, blocked: false, retryAfterMs: 0, endsAt: 0 };
  }

  /**
   * Without changing anything but a pause that is too long: `{ blocked, state, retryAfterMs, endsAt }`.
   * `blocked` is true while the adapter is in cooldown, or half-open with a probe already out; `stopped`
   * marks a stop.
   */
  peek(id) {
    const set = this.settingsFor(id);
    if (!set) return { enabled: false, blocked: false, state: 'closed', retryAfterMs: 0, endsAt: 0 };
    if (set.stopAfter) this._sync();
    const s = this.states.get(id);
    if (!s || s.state === 'closed') return { enabled: true, blocked: false, state: 'closed', retryAfterMs: 0, endsAt: 0 };
    if (s.stop) return this._peekStop(id, s, set);
    const t = this.now();
    if (s.state === 'open' && t < s.openUntil) return { enabled: true, blocked: true, state: 'open', retryAfterMs: s.openUntil - t, endsAt: s.openUntil };
    if (s.probe && !this._probeStale(s, set)) {
      const endsAt = s.probeAt + this._probeMs(s, set);
      return { enabled: true, blocked: true, state: 'half-open', retryAfterMs: Math.max(0, endsAt - t), endsAt };
    }
    return { enabled: true, blocked: false, state: 'half-open', retryAfterMs: 0, endsAt: 0 };
  }

  /**
   * May a request be sent to `id` now? Synchronous, so two concurrent callers cannot both become
   * the half-open probe: the first takes the probe flag, the second is told no. The `ticket` goes
   * back with the request's outcome (`_isLate`).
   */
  check(id) {
    const p = this.peek(id);
    const ticket = { epoch: this.epochs.get(id) || 0, probe: 0 };
    if (!p.enabled || p.blocked) return { allow: !p.enabled, ...p, ticket };
    const s = this.states.get(id);
    if (s && s.state !== 'closed') {
      if (s.stop || s.state === 'open') this.log(`circuit breaker: ${id} ${s.stop ? 'was stopped' : 'half-open'}, sending one probe`);
      s.state = 'half-open';
      s.probe = true;
      s.probeAt = this.now();
      s.probeId = ticket.probe = ++this.probes;
      s.oldProbe = 0;
      return { allow: true, enabled: true, blocked: false, state: 'half-open', retryAfterMs: 0, endsAt: 0, probe: true, ticket };
    }
    return { allow: true, ...p, ticket };
  }

  /** Send to `id` although it is blocked (the route's last resort): it becomes the probe. Never a stopped one. */
  force(id, ticket = null) {
    if (!this.settingsFor(id)) return;
    const s = this.states.get(id);
    if (!s || s.state === 'closed' || s.stop) return;
    s.state = 'half-open';
    s.probe = true;
    s.probeAt = this.now();
    s.probeId = ticket ? (ticket.probe = ++this.probes) : 0;
    s.oldProbe = 0;
  }

  /** The request sent to `id` ended in a way that says nothing (aborted, a client error): free the probe. */
  release(id, ticket = null) {
    const s = this.states.get(id);
    // probeId stays: a leg frees its probe first and reports its failure right after.
    if (s && !this._isLate(id, s, ticket) && !(s.probeId && ticket && ticket.probe !== s.probeId)) s.probe = false;
  }

  recordSuccess(id, ticket = null) {
    if (!this.settingsFor(id)) return;
    this._sync();
    const s = this.states.get(id);
    // A probe that was out when the key changed may have been asked again with the new one, so its answer opens the source.
    const oldProbe = !!s && s.state !== 'closed' && !!s.oldProbe && ticket?.probe === s.oldProbe;
    if (!s || (this._isLate(id, s, ticket) && !oldProbe)) return;
    if (s.stop) {
      this.warn(`circuit breaker: ${id} answered its probe and is asked again`);
      this._tell('source_recovered', id, s);
      s.stop = null;
      this._bump(id);
      this._save(id);
    } else if (s.state !== 'closed') {
      this.log(`circuit breaker: ${id} closed again`);
      this._bump(id);
    }
    s.state = 'closed';
    s.failures = 0;
    s.openUntil = 0;
    s.probe = false;
    s.probeId = 0;
    s.oldProbe = 0;
  }

  /**
   * One counted failure. `retryAfterMs` (a 429's) lengthens the cooldown: it is
   * max(cooldownMs, retryAfterMs), never shorter than the configured one.
   */
  recordFailure(id, { status = null, retryAfterMs: ra = 0, ticket = null } = {}) {
    const set = this.settingsFor(id);
    if (!set) return;
    this._sync();
    if (this._isLate(id, this.states.get(id), ticket)) return;
    const s = this._state(id);
    const t = this.now();
    s.oldProbe = 0;
    s.lastFailureAt = t;
    s.lastStatus = typeof status === 'number' ? status : null;
    const asked = Math.min(MAX_COOLDOWN_MS, Number.isFinite(ra) ? ra : 0);
    if (s.stop) {
      // The probe failed: still stopped, for twice as long. The same outage, so no second notice.
      s.failures++;
      s.stop.pauseMs = Math.min(set.stopMaxMs, s.stop.pauseMs * 2);
      s.stop.until = s.openUntil = t + Math.min(set.stopMaxMs, Math.max(s.stop.pauseMs, asked));
      s.state = 'open';
      s.probe = false;
      s.probeId = 0;
      this._save(id);
      this.warn(`circuit breaker: ${id} failed its probe${s.lastStatus ? ` (status ${s.lastStatus})` : ''}, stopped until ${stopTime(s.stop.until)}`);
      return;
    }
    const cooldown = Math.max(set.cooldownMs, asked);
    const wasClosed = s.state === 'closed';
    // With stopAfter the count goes on while the breaker is open: its failing probes lead to the stop.
    if (wasClosed || set.stopAfter) s.failures++;
    if (set.stopAfter && s.failures >= set.stopAfter) return this._stop(id, s, set, t, asked);
    if (wasClosed && s.failures < set.failureThreshold) return;
    // Closed and over the threshold, or a probe (or a late request) failing: (re)open.
    s.state = 'open';
    s.openUntil = Math.max(s.openUntil, t + cooldown);
    s.probe = false;
    if (wasClosed) s.trips++;
    this.log(`circuit breaker: ${id} open for ${Math.round(cooldown / 1000)} s after ${s.failures} failure(s)${s.lastStatus ? ` (last status ${s.lastStatus})` : ''}`);
  }

  /**
   * A caller was refused because `id` is stopped. One that goes on (ASKING.count refusals within an
   * hour) is told to `onEvent`, once a day for each `caller` and adapter. Kept in memory.
   */
  noteRefused(id, { caller = '', label = null } = {}) {
    const s = this.states.get(id);
    if (!s?.stop) return;
    const t = this.now();
    const key = JSON.stringify([id, caller]);
    const a = this.asking.get(key) || { times: [], toldAt: -Infinity };
    a.times = [...a.times.filter((x) => t - x < ASKING.withinMs), t].slice(-ASKING.count);
    this.asking.set(key, a);
    if (a.times.length < ASKING.count || t - a.toldAt < ASKING.everyMs) return;
    a.toldAt = t;
    this._tell('caller_keeps_asking', id, s, { ...(label ? { label } : {}), count: a.times.length });
  }

  /**
   * `id` has other credentials: answers of before are late from now on, partial failures counted from
   * account statuses (401, 402, 403, 429) are forgotten, an open breaker or a stop that such a status
   * made (or `anyStatus`: its key could not be read, or its address changed) ends its pause so the next
   * request is its probe, and any earlier saved `oldProbe` can no longer close or recover anything.
   * Failures that say nothing about the account (5xx, network) keep what they did. `rebuilt`: the source
   * is another instance now, so a probe that is out is never asked again with the new key.
   */
  keyChanged(id, { anyStatus = false, rebuilt = false } = {}) {
    this._sync();
    this._bump(id);
    const s = this.states.get(id);
    if (!s) return;
    const prevProbe = s.probe && !rebuilt ? s.probeId : 0;
    s.oldProbe = 0;
    if (!(anyStatus || ACCOUNT_STATUSES.includes(s.lastStatus))) {
      s.probe = false;
      s.probeId = 0;
      if (s.state === 'half-open' && this.now() < s.openUntil) s.state = 'open';
      return;
    }
    if (s.state === 'closed') {
      s.failures = 0;
      s.lastStatus = null;
      s.lastFailureAt = 0;
      return;
    }
    s.openUntil = this.now();
    // The adapter retries a request at most once, so only a probe currently in flight on this same instance
    // (not after a rebuild or a second key change) may still answer with the new credentials and close the breaker.
    s.oldProbe = prevProbe;
    s.probe = false; // one that is out was sent with the old key: how it fails says nothing of the new one
    s.probeId = 0;
    if (!s.stop) return;
    s.stop.until = s.openUntil;
    this._save(id);
    this.log(`circuit breaker: ${id} has a new key, the next request is its probe`);
  }

  /** State per adapter that has one: names, counters and times only (no error text). */
  snapshot() {
    this._sync();
    const out = [];
    for (const [id, s] of this.states) {
      const set = this.settingsFor(id);
      if (!set) continue;
      const p = this.peek(id);
      out.push({
        adapter: id,
        state: s.stop ? 'stopped' : s.state === 'open' && !p.blocked ? 'half-open' : s.state,
        consecutiveFailures: s.failures,
        failureThreshold: set.failureThreshold,
        cooldownMs: set.cooldownMs,
        retryAfterMs: p.state === 'open' || (s.stop && !p.probing) ? p.retryAfterMs : 0,
        probeInFlight: s.probe,
        trips: s.trips,
        lastFailureAt: s.lastFailureAt ? new Date(s.lastFailureAt).toISOString() : null,
        lastStatus: s.lastStatus,
        ...(set.stopAfter ? { stopAfter: set.stopAfter, stoppedAt: s.stop?.at ? stopTime(s.stop.at) : null, stoppedUntil: s.stop ? stopTime(s.stop.until) : null } : {}),
      });
    }
    return out.sort((a, b) => a.adapter.localeCompare(b.adapter));
  }

  /** Close one adapter's breaker (or every one), a stop included; returns how many were not closed. */
  reset(id = null) {
    this._sync();
    let n = 0;
    let bumped = false;
    for (const [k, s] of [...this.states]) {
      if (id && k !== id) continue;
      if (s.state !== 'closed') n++;
      if (s.stop) this._lift(k);
      else {
        this.states.delete(k);
        this._bump(k);
      }
      if (k === id) bumped = true;
    }
    if (id && !bumped) this._bump(id);
    return n;
  }
}
