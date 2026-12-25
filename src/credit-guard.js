import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expand } from './config.js';
import { adapterPaused, stopGroup, which } from './cli-adapter.js';
import { redactSecrets } from './redact.js';
import { LlmError, truncate } from './util.js';

/**
 * The Kiro credit guard. Kiro reports no token counts, so a spend cap (limits.spend) never sees
 * what a kiro leg spends: the plan's own meter is read instead — `kiro-cli chat --no-interactive
 * --trust-tools= [--agent <the adapter's>] /usage` prints `Credits (X of Y covered in plan)` — and
 * an adapter whose plan is at or over its threshold (`creditGuardThreshold` on the adapter, 0.90
 * by default; any number above 0, or "off": past 1 it runs into Kiro's overage) is unavailable: a route passes it
 * by (the reason in the usage row's `skippedLegs`), a request that names it is a 429 whose
 * retry-after is at most five minutes.
 *
 * The reading is cached for ten minutes and `/usage` runs at most once per ten minutes per Kiro
 * login (the adapter's binary and environment: `kiro` and `kiro-emu` share one plan, and one
 * reading), whatever comes of it — across processes too: an attempt is written to `statePath`
 * before it runs, and the file is read again before the next one is decided, so the gateway and
 * `keysmith doctor` never both run it inside the ten minutes. `serve` keeps the reading fresh in
 * the background (keepFresh), so a request never waits for one; only the very first reading of a
 * login (none kept, none failed yet) is waited for, at most `firstWaitMs`.
 *
 * The meter only climbs inside a plan period, so a reading is a lower bound until the plan
 * resets: a reading at or over the threshold keeps the adapter held back even when the readings
 * after it fail (a timeout, a login prompt, another version's wording) — stale, and said so by
 * doctor and status — until the plan resets. A failure with no reading of this period never
 * blocks: the adapter stays available, and the failure is logged.
 *
 * A reading that hangs until it is stopped is what a sign-in that waits for its owner looks like, and
 * every one starts a kiro-cli that hangs again. After STALLS_BEFORE_WIDER in a row the next readings of
 * that login are an hour, then six hours apart, until one comes back (with or without an answer) or the
 * adapter is paused (`pauseFile`). `keysmith doctor` reads at the ten-minute rate all along.
 */

export const CREDIT_GUARD_TTL_MS = 10 * 60_000;
export const DEFAULT_CREDIT_THRESHOLD = 0.9;
/** Fewer hung readings in a row than this are a loaded machine, not a sign-in: the interval stays the TTL. */
export const STALLS_BEFORE_WIDER = 3;
// The interval after that many hung readings, then after one more and every later one, in TTLs: 1 h, 6 h.
const WIDER_TTLS = [6, 36];
/**
 * There is no highest threshold. Past 1 the adapter runs into Kiro's overage (credits billed beyond
 * the plan, `Credits (11200 of 10000 covered in plan)`), which the account's overage setting pays
 * for; 1.12 holds the adapter back at 112%, 3 at 300%, "off" never. Kiro's own overage limit still
 * applies: not holding the adapter back does not stop Kiro refusing.
 */
/**
 * The longest retry-after (seconds) of a request that names a held-back adapter. The plan's reset
 * can be weeks away, and a client that honours a retry-after that long stops for weeks: the
 * threshold may be raised, the plan topped up or reset in the meantime, and the guard reads the
 * plan every ten minutes, so the client is told to look again in five.
 */
export const CREDIT_GUARD_MAX_RETRY_AFTER_S = 300;
/**
 * The argv of a reading, before the adapter's agent: headless, trusting no tool, on the v2 engine.
 * kiro-cli 2.x made the v3 agent (KAS) its default engine, which has no local `/usage` (it takes it for a
 * prompt and hangs past the stall timeout), so from 4 Dec 2026 no
 * reading succeeded, every Kiro figure went stale and the factory's idle-fill dispatcher skipped the Kiro
 * pool. `--v2` ("the pre-3.0 default") answers `/usage` locally, in about 7 s, with no model call.
 */
export const KIRO_USAGE_ARGS = ['chat', '--v2', '--no-interactive', '--trust-tools=', '/usage'];
const FIRST_WAIT_MS = 10_000;
// A reading's first output can take ~15 s on a loaded machine (a tool-less agent's start-up on
// top of kiro-cli's own); 10 s stopped healthy readings. A stall is silent past this, and the
// whole run is capped a little later — both stop the process tree (cli-adapter stopGroup).
export const STALL_TIMEOUT_MS = 30_000;
export const RUN_TIMEOUT_MS = 45_000;
// SIGTERM first, SIGKILL this long after (the adapter's own runs do the same, cli-adapter stopGroup()).
const KILL_AFTER_MS = 5_000;
// A reading that names no reset date is taken as this period's for at most this long.
const PERIOD_MS = 32 * 24 * 3_600_000;
// How often keepFresh looks: refresh() itself decides whether a reading is due (once per TTL).
const KEEP_FRESH_TICK_MS = 60_000;

/** `s` without terminal escapes: CSI (colours, cursor), OSC (titles, links) and lone ESC pairs. */
export function stripAnsi(s) {
  return String(s ?? '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/[\u001b\u009b][[\]()#;?]*(?:\d{1,4}(?:;\d{0,4})*)?[0-9A-ORZcf-nqry=><~]/g, '')
    .replace(/\u001b[@-_]/g, '');
}

function number(s) {
  const n = Number(String(s).replace(/,/g, ''));
  return Number.isFinite(n) ? n : NaN;
}

/**
 * What `kiro-cli chat --no-interactive /usage` says of the plan (kiro-cli 2.27.1):
 *
 *   Estimated Usage | resets on 2026-12-01 | KIRO POWER
 *   Credits (1524.71 of 10000 covered in plan), 15.2%
 *
 * `{ used, limit, ratio, resetsOn }`, or null when the output has no such line (a login prompt,
 * an error, another version's wording): never a guess.
 */
export function parseKiroUsage(text) {
  const s = stripAnsi(text);
  const m = s.match(/Credits\s*\(\s*([\d][\d,]*(?:\.\d+)?)\s+of\s+([\d][\d,]*(?:\.\d+)?)\s+covered\s+in\s+plan\s*\)/i);
  if (!m) return null;
  const used = number(m[1]);
  const limit = number(m[2]);
  if (!Number.isFinite(used) || !Number.isFinite(limit) || used < 0 || limit <= 0) return null;
  const resetsOn = s.match(/resets\s+on\s+(\d{4}-\d{2}-\d{2})/i)?.[1] || null;
  return { used, limit, ratio: used / limit, resetsOn };
}

/** Whether a reading is at or over `threshold`: `{ blocked, ratio, threshold }`. */
export function evaluateCredits(reading, threshold = DEFAULT_CREDIT_THRESHOLD) {
  if (!reading || !Number.isFinite(reading.ratio)) return { blocked: false, ratio: null, threshold };
  if (threshold === null) return { blocked: false, ratio: reading.ratio, threshold }; // guard off: never held back
  return { blocked: reading.ratio >= threshold, ratio: reading.ratio, threshold };
}

/** Whether `bin` is Kiro's CLI: the one binary whose `/usage` the guard can read. */
export function isKiroBin(bin) {
  return /^kiro-cli(?:\.exe)?$/i.test(String(bin || '').split(/[\\/]/).pop());
}

/**
 * A CLI entry's credit guard, at load: `{ kind: 'kiro', threshold }` (`{ kind: 'kiro', threshold: null, off: true }` when
 * `creditGuardThreshold` is "off": the meter is still read, nothing is held back) for an entry that runs
 * kiro-cli (whatever its id: `kiro`, `kiro-emu`), null otherwise. `creditGuardThreshold` is a
 * share of the plan, any finite number above 0 (1: held back once the plan is
 * spent; 1.12: at 112%, into the overage; 3: at 300%) or the exact string "off"; any other value is a load error, and so is the key on
 * an entry that does not run kiro-cli (it would guard nothing, and say nothing about it).
 */
export function checkCreditGuard(id, cfg, bin) {
  const raw = cfg?.creditGuardThreshold;
  const kiro = isKiroBin(bin);
  if (raw !== undefined && raw !== null) {
    const off = raw === 'off';
    if (!off && (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0)) {
      throw new Error(`adapter "${id}": creditGuardThreshold must be a share of the plan above 0 (0.9 holds the adapter back at 90% of its credits, 1.12 at 112%, into Kiro's overage, 3 at 300%) or "off" (never held back) — got ${JSON.stringify(raw)?.slice(0, 40)}`);
    }
    if (!kiro) throw new Error(`adapter "${id}": creditGuardThreshold guards a Kiro plan, and this entry does not run kiro-cli (bin ${JSON.stringify(String(bin)).slice(0, 80)})`);
  }
  if (!kiro) return null;
  if (raw === 'off') return { kind: 'kiro', threshold: null, off: true };
  return { kind: 'kiro', threshold: typeof raw === 'number' ? raw : DEFAULT_CREDIT_THRESHOLD };
}

/**
 * The argv of `adapter`'s reading: KIRO_USAGE_ARGS with the agent its own runs use (`--agent
 * keysmith-text`: no tools, no MCP server started) before `/usage`, so a kiro-cli that ever took
 * `/usage` for a prompt would answer it with that agent, trusting no tool.
 */
export function kiroUsageArgs(adapter) {
  const flat = [adapter?.args, adapter?.emulateArgs].flat(Infinity).filter((a) => typeof a === 'string');
  let agent = null;
  for (let i = 0; i < flat.length; i++) {
    if (flat[i] === '--agent') agent = flat[i + 1];
    else if (flat[i].startsWith('--agent=')) agent = flat[i].slice('--agent='.length);
    if (agent !== null) break;
  }
  const usable = typeof agent === 'string' && /^\w[\w.-]{0,63}$/.test(agent);
  const [chat, engine, headless, trust, usage] = KIRO_USAGE_ARGS;
  return [chat, engine, headless, trust, ...(usable ? ['--agent', agent] : []), usage];
}

/**
 * `/usage`'s output for `adapter`, run the way its own runs are: its binary, environment and
 * workspace. A run past `timeoutMs` is stopped the way the adapter stops its own — SIGTERM, then
 * SIGKILL `killAfterMs` later — and the promise settles at the latest a moment after that, whether
 * or not the child ever exits.
 */
const SAFE_GUARD_ENV_KEYS = new Set([
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'PWD', 'OLDPWD', 'SHELL', 'USER', 'LOGNAME',
  'TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'HOSTNAME',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'NODE_ENV',
]);

function resolveKiroBin(adapter) {
  const raw = String(adapter?.bin || '');
  if (!raw) return { raw: '', expanded: '', found: null };
  return { raw, expanded: expand(raw), found: which(raw) };
}

function scrubGuardText(text, adapter, safePath = '') {
  if (!text) return '';
  let out = redactSecrets(String(text));
  out = out.replace(/(\bBearer\s+)[^\s"'`]+/gi, '$1[REDACTED]');
  out = out.replace(/(https?:\/\/[^:\s/@]+:)[^@\s/]+@/gi, '$1[REDACTED]@');
  if (typeof adapter?.apiKey === 'string' && adapter.apiKey.length >= 6) {
    out = out.split(adapter.apiKey).join('[REDACTED]');
  }
  const env = adapter?.env;
  if (env && typeof env === 'object') {
    const vals = [];
    for (const [k, v] of Object.entries(env)) {
      if (typeof v !== 'string' || v.length < 6 || SAFE_GUARD_ENV_KEYS.has(k)) continue;
      if (safePath && (v === safePath || safePath.startsWith(`${v}/`))) continue;
      vals.push(v);
    }
    vals.sort((a, b) => b.length - a.length);
    for (const v of vals) out = out.split(v).join('[REDACTED]');
  }
  return redactSecrets(out);
}

function firstDiagnosticLine(stderr, stdout, adapter, safePath) {
  const src = stripAnsi(stderr || '') || stripAnsi(stdout || '');
  const line = src
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  return line ? truncate(scrubGuardText(line, adapter, safePath), 160) : '';
}

/** What a reading that came too late may only mean. */
const LOAD_HINT = 'possible slow start under machine load';

function formatWait(ms) {
  return ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

/** An error of a reading that had to be stopped: it hung, where a failure that came back by itself did not. */
function hungError(message) {
  return Object.assign(new Error(message), { hung: true });
}

export function runKiroUsage(
  adapter,
  { timeoutMs = RUN_TIMEOUT_MS, stallMs = STALL_TIMEOUT_MS, killAfterMs = KILL_AFTER_MS, settleAfterMs = 2_000, spawnImpl = spawn, onSpawn = null } = {},
) {
  return new Promise((resolve, reject) => {
    const resolved = resolveKiroBin(adapter);
    const binToSpawn = resolved.found || resolved.expanded;
    const lookedAt = resolved.expanded || resolved.raw || '(empty)';
    const binName = path.basename(resolved.expanded || resolved.raw) || resolved.raw || 'kiro-cli';
    const notFoundErr = () => new Error(scrubGuardText(`${binName} not found (looked at ${lookedAt})`, adapter, lookedAt));
    if (!binToSpawn || (spawnImpl === spawn && !resolved.found)) {
      return reject(notFoundErr());
    }
    const secrets = adapter._resolvedEnv?.(); // before any file is written, as for a run (cli-adapter.js _spawn)
    try {
      adapter._ensureCwd?.();
    } catch {}
    let cwd = adapter.cwd;
    try {
      if (!cwd || !fs.statSync(cwd).isDirectory()) cwd = os.homedir();
    } catch {
      cwd = os.homedir();
    }
    const env = typeof adapter._childEnv === 'function' ? adapter._childEnv(cwd, secrets) : process.env;
    let child;
    try {
      child = spawnImpl(binToSpawn, kiroUsageArgs(adapter), { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return reject(e?.code === 'ENOENT' ? notFoundErr() : new Error(scrubGuardText(e?.message || String(e), adapter, lookedAt)));
    }
    if (typeof onSpawn === 'function') {
      try {
        onSpawn(child);
      } catch {}
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let stallMsg = '';
    let settled = false;
    const timers = new Set();
    let stallTimer = null;
    const addTimer = (t) => {
      timers.add(t);
      return t;
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      fn(value);
    };
    const why = () => (stderr ? `: ${truncate(scrubGuardText(stripAnsi(stderr), adapter, lookedAt), 160)}` : '');
    const runTimeoutMsg = `Kiro /usage run timeout after ${formatWait(timeoutMs)} (${LOAD_HINT})`;
    const armStall = () => {
      if (!(stallMs > 0 && stallMs < timeoutMs)) return;
      if (stallTimer) {
        clearTimeout(stallTimer);
        timers.delete(stallTimer);
      }
      stallTimer = addTimer(
        setTimeout(() => {
          if (settled || timedOut || stallMsg) return;
          const diag = firstDiagnosticLine(stderr, stdout, adapter, lookedAt);
          stallMsg = `Kiro /usage stall timeout after ${formatWait(stallMs)} (${stdout ? 'no new stdout' : 'no first stdout'}; ${LOAD_HINT})${diag ? `: ${diag}` : ''}`;
          stopGroup(child, { killGraceMs: killAfterMs });
          addTimer(setTimeout(() => settle(reject, hungError(stallMsg)), killAfterMs + settleAfterMs));
        }, stallMs),
      );
    };
    child.stdout?.on('data', (d) => {
      if (stdout.length < 1 << 20) stdout += d;
      armStall();
    });
    child.stderr?.on('data', (d) => {
      if (stderr.length < 1 << 16) stderr += d;
    });
    armStall();
    addTimer(
      setTimeout(() => {
        if (settled || stallMsg) return;
        timedOut = true;
        stopGroup(child, { killGraceMs: killAfterMs });
        // A child that outlives SIGKILL (or a grandchild holding its pipes) never pins a reading. Counted from the
        // SIGTERM, as SIGKILL is: from the spawn, a late SIGTERM on a loaded machine would end the reading before SIGKILL.
        addTimer(setTimeout(() => settle(reject, hungError(`${runTimeoutMsg}, and kiro-cli did not exit when stopped`)), killAfterMs + settleAfterMs));
      }, timeoutMs),
    );
    child.on('error', (e) => settle(reject, e?.code === 'ENOENT' ? notFoundErr() : new Error(scrubGuardText(e?.message || String(e), adapter, lookedAt))));
    child.on('close', (code, signal) => {
      if (stallMsg) return settle(reject, hungError(stallMsg));
      if (timedOut) return settle(reject, hungError(`${runTimeoutMsg}${why()}`));
      if (code !== 0) return settle(reject, new Error(`exited ${code ?? signal}${why()}`));
      settle(resolve, stdout);
    });
  });
}

/** When the plan period of `reading` (taken at `at`) ends: its reset date, else PERIOD_MS after it was read. */
function periodEnd(reading, at) {
  const reset = reading?.resetsOn ? Date.parse(`${reading.resetsOn}T00:00:00Z`) : NaN;
  return Number.isFinite(reset) ? reset : at + PERIOD_MS;
}

/**
 * What one login's state says of an adapter at `threshold`, now: `{ state, stale, ratio }` —
 * state 'held back' (a reading of this period at or over the threshold, however many readings
 * after it failed), 'ok', or 'unknown' (no reading, or one from before the plan reset); stale
 * when the newest attempt failed after the reading it goes by. One rule for check(), doctor,
 * status and /v1/keysmith/routes.
 */
export function guardState({ reading, at, error, lastAttemptAt }, threshold, now) {
  const stale = !!(error && lastAttemptAt > at);
  if (!reading) return { state: 'unknown', stale, ratio: null, why: error || 'no reading yet' };
  if (now >= periodEnd(reading, at) && at < periodEnd(reading, at)) {
    return { state: 'unknown', stale, ratio: null, why: reading.resetsOn ? `the reading is from before the plan reset on ${reading.resetsOn}` : 'the reading is from an earlier plan period' };
  }
  const v = evaluateCredits(reading, threshold);
  return { state: v.blocked ? 'held back' : 'ok', stale, ratio: v.ratio };
}

export class CreditGuard {
  /**
   * `run(adapter)`: `/usage`'s output (runKiroUsage; a fixture in tests). `statePath`: where the
   * readings are kept between processes (null: in memory only). `firstWaitMs`: how long a request
   * waits for the first reading of a login nothing is known of (a reading takes kiro-cli ~8 s; the
   * gateway asks for it at start, so a request rarely waits at all). `runDeadlineMs`: a reading
   * not back by then is a failure, whatever `run` is still doing.
   */
  constructor({ run = runKiroUsage, now = Date.now, ttlMs = CREDIT_GUARD_TTL_MS, firstWaitMs = FIRST_WAIT_MS, runDeadlineMs = RUN_TIMEOUT_MS + KILL_AFTER_MS + 5_000, statePath = null, log = () => {} } = {}) {
    this.run = run;
    this.now = now;
    this.ttlMs = ttlMs;
    this.firstWaitMs = firstWaitMs;
    this.runDeadlineMs = runDeadlineMs;
    this.statePath = statePath;
    this.log = log;
    this.entries = new Map(); // login key -> { bin, adapters, reading, at, error, lastAttemptAt, stalls, stallsAt, inflight, said, paused }
    this._fileStamp = null; // the state file as last read or written: inode, mtime and size
    this._sync({ force: true });
  }

  /** One Kiro login: the binary and the environment the adapter runs it with (a hash of it). */
  keyOf(adapter) {
    const resolved = resolveKiroBin(adapter);
    const bin = resolved.found || resolved.expanded || String(adapter?.bin || '');
    const env = Object.entries(adapter.env || {}).sort(([a], [b]) => (a < b ? -1 : 1));
    const h = createHash('sha256').update(JSON.stringify(env)).digest('hex').slice(0, 12);
    return `${bin}#${h}`;
  }

  _entry(adapter) {
    const resolved = resolveKiroBin(adapter);
    const bin = resolved.found || resolved.expanded || String(adapter?.bin || '');
    const key = this.keyOf(adapter);
    let e = this.entries.get(key);
    if (!e) {
      e = { bin, adapters: [], reading: null, at: 0, error: null, lastAttemptAt: 0, stalls: 0, stallsAt: 0, inflight: null, said: {}, paused: new Set() };
      this.entries.set(key, e);
    }
    if (adapter.id && !e.adapters.includes(adapter.id)) e.adapters.push(adapter.id);
    return e;
  }

  /** How long after an attempt the next one of login `e` is due: the TTL, wider once its readings keep hanging. */
  _interval(e) {
    const wider = e.stalls - STALLS_BEFORE_WIDER;
    return wider < 0 ? this.ttlMs : this.ttlMs * WIDER_TTLS[Math.min(wider, WIDER_TTLS.length - 1)];
  }

  /** The hung readings in a row of login `e`, and when that was last known (another process keeps the newer). */
  _setStalls(e, stalls) {
    e.stalls = stalls;
    e.stallsAt = this.now();
  }

  /**
   * A reading of `adapter`'s plan when the cached one is older than the TTL and no attempt — this
   * process's or another's, by the state file — started inside its interval: the promise, or null.
   * `asked`: someone asked for it now (doctor), so hung readings before it do not put it off past the TTL.
   */
  refresh(adapter, { asked = false } = {}) {
    // A paused source has no sign-in to read: no attempt, no state write, and (every keepFresh
    // tick) no log line. The gateway still holds its requests back through _heldBack.
    // A pause that starts is its owner's answer to a hung sign-in: after it the readings are a TTL apart again.
    const e = this._entry(adapter);
    if (adapterPaused(adapter)) {
      if (!e.paused.has(adapter.id)) {
        e.paused.add(adapter.id);
        if (e.stalls) {
          this._setStalls(e, 0);
          this._save();
        }
      }
      return null;
    }
    e.paused.delete(adapter.id);
    if (e.inflight) return e.inflight;
    this._sync();
    const now = this.now();
    if (e.reading && now - e.at < this.ttlMs) return null;
    if (e.lastAttemptAt && now - e.lastAttemptAt < (asked ? this.ttlMs : this._interval(e))) return null;
    e.lastAttemptAt = now;
    // Said before it runs: another process that looks now leaves this attempt to this one.
    this._save();
    let deadline;
    const late = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(hungError(`Kiro /usage gave no answer after ${formatWait(this.runDeadlineMs)} (${LOAD_HINT})`)), this.runDeadlineMs);
      // A real reading's child keeps the process alive while it runs; this timer never does.
      deadline.unref?.();
    });
    e.inflight = (async () => {
      try {
        const out = await Promise.race([this.run(adapter), late]);
        const reading = parseKiroUsage(out);
        if (!reading) throw new Error('no "Credits (X of Y covered in plan)" line in its output');
        e.reading = reading;
        e.at = this.now();
        e.error = null;
        this._setStalls(e, 0);
      } catch (err) {
        this._setStalls(e, err?.hung ? e.stalls + 1 : 0);
        e.error = truncate(err?.message || String(err), 200);
        const g = guardState(e, adapter.creditGuard?.off ? null : adapter.creditGuard?.threshold ?? DEFAULT_CREDIT_THRESHOLD, this.now());
        const kept = g.state === 'unknown' ? 'not held back' : `going by the reading of ${minutes(this.now() - e.at)} ago (${describeReading(e.reading)}${g.state === 'held back' ? ', held back' : ''}) until one succeeds`;
        this.log(`kiro credit guard: reading the plan of ${e.adapters.join(', ') || adapter.id} (kiro-cli ${kiroUsageArgs(adapter).join(' ')}) failed: ${e.error} — ${kept}; the next reading is in ${Math.round(this._interval(e) / 60_000)} min${e.stalls >= STALLS_BEFORE_WIDER ? `: ${e.stalls} in a row hung, so its sign-in may be waiting for you (keysmith doctor reads it sooner)` : ''}`);
      } finally {
        clearTimeout(deadline);
        e.inflight = null;
        this._save();
      }
    })();
    return e.inflight;
  }

  /** Readings for every guarded adapter, now (the gateway's start): none waits on them. */
  prime(adapters) {
    for (const a of adapters) if (a?.creditGuard && !a.disabled) this.refresh(a)?.catch(() => {});
  }

  /**
   * Keeps every guarded adapter's reading fresh while the gateway runs, so no request — a
   * failover leg least of all — waits for one: a look now and every `tickMs`, refresh() deciding
   * whether a reading is due (once per TTL per login). `adapters`: a list, or a function that
   * gives the current one (a config reload changes it). The timer never holds the process open.
   * Returns the function that stops it.
   */
  keepFresh(adapters, { tickMs = KEEP_FRESH_TICK_MS } = {}) {
    const list = typeof adapters === 'function' ? adapters : () => adapters;
    const tick = () => {
      try {
        this.prime(list() || []);
      } catch {}
    };
    tick();
    const timer = setInterval(tick, Math.max(10, tickMs));
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /**
   * Whether `adapter` may be asked now: `{ ok: true, … }`, or `{ ok: false, reading, ratio,
   * threshold, detail }` when its plan is at or over its threshold. Only the first reading of a
   * login nothing is known of is waited for (at most `firstWaitMs`); any reading, however old, is
   * answered on while the next one comes. No reading of this period is ok (logged).
   */
  async check(adapter) {
    const guard = adapter?.creditGuard;
    if (!guard) return { ok: true };
    const off = guard.off === true || guard.threshold === null;
    const e = this._entry(adapter);
    const pending = this.refresh(adapter);
    if (pending && !e.reading && !e.error) {
      let timer;
      await Promise.race([pending.catch(() => {}), new Promise((r) => (timer = setTimeout(r, this.firstWaitMs)))]);
      clearTimeout(timer);
    }
    const now = this.now();
    const g = guardState(e, off ? null : guard.threshold, now);
    if (off) return { ok: true, off: true, ...(e.reading ? { reading: e.reading } : {}), ratio: g.ratio };
    if (g.state === 'unknown') return { ok: true, unknown: true, error: g.why, threshold: guard.threshold };
    const said = e.said[adapter.id] ?? null;
    const blocked = g.state === 'held back';
    if (said !== g.state && (said !== null || blocked)) {
      this.log(`kiro credit guard: ${adapter.id} ${blocked ? 'held back' : 'available again'} — ${describeReading(e.reading)}, threshold ${pct(guard.threshold)}${g.stale ? ` (read ${minutes(now - e.at)} ago; the newest reading failed)` : ''}`);
    }
    e.said[adapter.id] = g.state;
    const staleMarks = g.stale ? { stale: true, error: e.error } : {};
    if (!blocked) return { ok: true, reading: e.reading, ratio: g.ratio, threshold: guard.threshold, ...staleMarks };
    return {
      ok: false,
      reading: e.reading,
      ratio: g.ratio,
      threshold: guard.threshold,
      ageMs: Math.max(0, now - e.at),
      ...staleMarks,
      detail: `Kiro plan at ${describeReading(e.reading)}, at or over this adapter's creditGuardThreshold of ${pct(guard.threshold)}${g.stale ? ` — read ${minutes(now - e.at)} ago, and the newest reading failed (${truncate(e.error, 100)}): the meter only climbs until the plan resets, so it stays held back` : ''}`,
    };
  }

  /** What the guard knows, per login, for doctor, status and /v1/keysmith/routes: no secrets in it. */
  snapshot() {
    this._sync();
    const now = this.now();
    return [...this.entries.values()].map((e) => ({
      bin: e.bin,
      adapters: [...e.adapters],
      reading: e.reading ? { ...e.reading } : null,
      readAt: e.at ? new Date(e.at).toISOString() : null,
      ageMs: e.at ? Math.max(0, now - e.at) : null,
      // Whether the reading is of the plan's current period (false: from before its reset).
      currentPeriod: e.reading ? guardState(e, 1, now).state !== 'unknown' : null,
      error: e.error,
      // The newest attempt failed after the reading: it is gone by until one succeeds.
      stale: !!(e.error && e.lastAttemptAt > e.at),
      inflight: !!e.inflight,
      lastAttemptAt: e.lastAttemptAt ? new Date(e.lastAttemptAt).toISOString() : null,
      nextReadingAt: e.lastAttemptAt ? new Date(Math.max(e.lastAttemptAt, e.at) + this._interval(e)).toISOString() : null,
      // Readings in a row that hung, once they have widened the interval.
      ...(e.stalls >= STALLS_BEFORE_WIDER ? { stalls: e.stalls } : {}),
    }));
  }

  /** The state file's logins, or null when there is none to read. */
  _readFile() {
    if (!this.statePath) return null;
    try {
      const data = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return data?.logins && typeof data.logins === 'object' ? data.logins : null;
    } catch {
      return null;
    }
  }

  _stamp() {
    try {
      const st = fs.statSync(this.statePath);
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  _stampIsRacy(stamp) {
    const mtimeMs = Number(String(stamp).split(':')[1]);
    return !Number.isFinite(mtimeMs) || Date.now() - mtimeMs < 2_000;
  }

  /**
   * What other processes kept in the state file since this one last looked, merged in: per login
   * the newer reading (by when it was read) and the newer attempt (with its error). `force` reads
   * the file even when it looks unchanged.
   */
  _sync({ force = false } = {}) {
    if (!this.statePath) return;
    const stamp = this._stamp();
    if (!stamp) return;
    // An unchanged stamp is only trusted once the file is a little old. On Linux a write takes the
    // kernel's coarse clock (a few ms) and a rewrite reuses a just-freed inode, so two writes in the
    // same tick, of the same size, carry the same stamp ("racily clean", as git calls it): inside
    // that window the file is read again.
    if (!force && stamp === this._fileStamp && !this._stampIsRacy(stamp)) return;
    const logins = this._readFile();
    this._fileStamp = stamp;
    if (!logins) return;
    for (const [key, s] of Object.entries(logins)) {
      if (!s || typeof s !== 'object') continue;
      const reading = s.reading && Number.isFinite(s.reading.used) && Number.isFinite(s.reading.limit) && s.reading.limit > 0 ? { used: s.reading.used, limit: s.reading.limit, ratio: s.reading.used / s.reading.limit, resetsOn: s.reading.resetsOn || null } : null;
      const at = Number(s.at) || 0;
      const lastAttemptAt = Number(s.lastAttemptAt) || 0;
      const error = typeof s.error === 'string' ? s.error : null;
      const stalls = Number.isSafeInteger(s.stalls) && s.stalls > 0 ? s.stalls : 0;
      const stallsAt = Number(s.stallsAt) || 0;
      const adapters = Array.isArray(s.adapters) ? s.adapters.filter((a) => typeof a === 'string') : [];
      let e = this.entries.get(key);
      if (!e) {
        this.entries.set(key, { bin: String(s.bin || ''), adapters, reading, at, error, lastAttemptAt, stalls, stallsAt, inflight: null, said: {}, paused: new Set() });
        continue;
      }
      for (const a of adapters) if (!e.adapters.includes(a)) e.adapters.push(a);
      if (reading && at > e.at) {
        e.reading = reading;
        e.at = at;
      }
      if (lastAttemptAt > e.lastAttemptAt) {
        e.lastAttemptAt = lastAttemptAt;
        e.error = error;
      }
      if (stallsAt > e.stallsAt) {
        e.stalls = stalls;
        e.stallsAt = stallsAt;
      }
    }
  }

  _save() {
    if (!this.statePath) return;
    // Another process's newer reading or attempt is merged in first, never written over.
    this._sync({ force: true });
    const logins = {};
    for (const [key, e] of this.entries) logins[key] = { bin: e.bin, adapters: e.adapters, reading: e.reading, at: e.at, error: e.error, lastAttemptAt: e.lastAttemptAt, ...(e.stallsAt ? { stalls: e.stalls, stallsAt: e.stallsAt } : {}) };
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, logins }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
      this._fileStamp = this._stamp();
    } catch (err) {
      this.log(`kiro credit guard: could not keep its reading in ${this.statePath}: ${err.message}`);
    }
  }
}

function minutes(ms) {
  const m = Math.round(Math.max(0, ms) / 60_000);
  return m < 90 ? `${m} min` : `${Math.round(m / 60)} h`;
}

/** The state file's readings without a guard: for `keysmith status`, which runs nothing. */
export function readCreditState(statePath, { now = Date.now(), ttlMs = CREDIT_GUARD_TTL_MS } = {}) {
  const g = new CreditGuard({ statePath, now: () => now, ttlMs, run: async () => '' });
  return g.snapshot();
}

/**
 * The 429 a request that names a held-back adapter gets (the spend cap's status and type). Its
 * retry-after is the time to the plan's reset, at most CREDIT_GUARD_MAX_RETRY_AFTER_S: the message
 * still names the reset date.
 */
export function creditGuardError(adapter, verdict, now = Date.now()) {
  const reset = verdict.reading?.resetsOn ? Date.parse(`${verdict.reading.resetsOn}T00:00:00Z`) : NaN;
  const err = new LlmError(
    `${adapter.id}: held back by the kiro credit guard — ${verdict.detail}${verdict.reading?.resetsOn ? ` (the plan resets on ${verdict.reading.resetsOn})` : ''}. Another leg answers inside a route; raise creditGuardThreshold on "${adapter.id}" to use it anyway`,
    { status: 429, type: 'rate_limit_error', provider: adapter.id },
  );
  const untilReset = Number.isFinite(reset) && reset > now ? Math.ceil((reset - now) / 1000) : Math.ceil(CREDIT_GUARD_TTL_MS / 1000);
  err.retryAfter = Math.max(1, Math.min(CREDIT_GUARD_MAX_RETRY_AFTER_S, untilReset));
  err.creditGuard = true;
  return err;
}

export function describeReading(r) {
  if (!r) return 'no reading';
  return `${fmtCredits(r.used)} of ${fmtCredits(r.limit)} credits (${pct(r.ratio)})`;
}

function fmtCredits(n) {
  return Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function pct(f) {
  if (f === null) return 'off';
  return `${(Number(f) * 100).toFixed(1).replace(/\.0$/, '')}%`;
}
