import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { dataDir } from './config.js';
import { CLAUDE_PRICING, PRICE_SOURCE } from './prices.js';
import { FILE_MODE, ensurePrivateDir, openPrivateLog } from './logfiles.js';
import { fingerprint, redactSecrets } from './redact.js';
import { capState, dayKey, dayOf, nextMidnight, rowTokens, sourceTokens, startOfDay } from './quota.js';
import { formatRateLimitLines } from './ratelimits.js';
import { costOf, limitUsd, mergeReports, roundUsd, rowCounts, rowParts, savingsOf, settleRow, tokensOf, tokensToUsd, unknownUsage, usageOf, zeroUsage } from './leg-usage.js';

export { cacheSavingsUsd, cacheWrite1hRate, roundUsd, tokensToUsd } from './leg-usage.js';

/**
 * Append-only JSONL usage & audit log.
 *
 * Keeps: timestamp, model, adapter, kind (http|cli), upstream host (for HTTP, no path or
 * query), credential account name (never its secret value), face
 * (chat|messages|responses|embeddings), status, duration ms, token counts
 * (input, output, cacheRead, cacheWrite), cost ({usd, basis, listUsd?, limitUsd?}), bytesIn/bytesOut,
 * upstreamId, client tag (x-keysmith-tag), stream flag, user-agent, key fingerprint + label +
 * scope decision, and tool/retry marks.
 * Never keeps: the key, the prompt, the answer, a header or the request URL.
 *
 * One file per UTC calendar month: the active month is written to `usage.jsonl` (the
 * documented path) so `tail -F ~/.local/share/keysmith/usage.jsonl` keeps working across
 * runs and month rollovers; when a new UTC month begins, the previous month's `usage.jsonl`
 * is rolled over to `usage.jsonl.YYYY-MM` and nothing is ever deleted.
 */

/**
 * Default price table (USD per 1,000,000 tokens). The rates and where they were read are in
 * `prices.js`; entries a config's `pricing` names replace these.
 */
export const DEFAULT_PRICING = CLAUDE_PRICING;
export { PRICE_SOURCE };

export const USAGE_DIMENSIONS = ['key', 'label', 'adapter', 'model', 'account', 'tag', 'day', 'client'];
export const TAIL_RING_MAX = 2000;
export const TAIL_RING_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_ADAPTERS_SEEN = 1000;

const TAG_RE = /^[A-Za-z0-9._-]{1,40}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const SAFE_SERVICE_RE = /^[A-Za-z0-9._@-]{1,128}$/;
const EXEC_HMAC_ACCOUNT_RE = /^[\w.+-]+:[0-9a-f]{12}$/;
const CHUNK_BYTES = 64 * 1024;
const MAX_DISTINCT_MODELS = 1000;
const MAX_DISTINCT_GROUPS = 5000;
const MAX_TABLE_GROUPS = 500;
const MAX_CELLS_PER_DAY = 2000;
const MAX_CELLS_PER_HOUR = 500;
const MAX_TOTAL_DAY_CELLS = 20_000;
const MAX_DAYS_IN_MEMORY = 400;
const MAX_HOURS_IN_MEMORY = 49;
const MAX_DIM_CHARS = 200;
const MAX_UNLOGGED_EVENTS = 2000;
const SPEND_RETRY_BACKOFF_MS = 5_000;

/**
 * Fixed log-spaced latency histogram upper bounds (ms): 1 ms resolution up to 100 ms, then 50
 * log-spaced buckets per decade up to 1,000,000 ms (~4.7% step width, with exact boundaries at
 * 100, 1,000, 10,000, 30,000, 60,000, 100,000 and 1,000,000 ms).
 */
export const LATENCY_BOUNDS = (() => {
  const set = new Set();
  for (let ms = 0; ms <= 100; ms++) set.add(ms);
  for (let k = 100; k <= 300; k++) set.add(Math.round(10 ** (k / 50)));
  set.add(30_000);
  set.add(60_000);
  return [...set].sort((a, b) => a - b);
})();

function histBucketIndex(ms) {
  const v = Math.max(0, Math.round(Number(ms) || 0));
  let lo = 0;
  let hi = LATENCY_BOUNDS.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (LATENCY_BOUNDS[mid] < v) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function histPercentile(hist, q) {
  let total = 0;
  for (let i = 0; i < hist.length; i++) total += hist[i];
  if (total === 0) return 0;
  const target = Math.max(1, Math.ceil(q * total));
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc >= target) return LATENCY_BOUNDS[i];
  }
  return LATENCY_BOUNDS[LATENCY_BOUNDS.length - 1];
}

const MAX_PRICE_NAMES = 5;

/** The name a price entry matches for this row: its source and the model it sent. None for an old alias row, which does not say. */
function priceName(row) {
  if (row.adapter && row.upstreamModel) return capDim(`${row.adapter}/${row.upstreamModel}`);
  return row.model && splitTargetModel(row.model).adapter === row.adapter ? capDim(row.model) : null;
}

/** `{ upstreamModel }` for the row of a source that was asked under another name (an alias), so that the row still finds its price; else nothing. */
export function sentModel(row, leg) {
  const sent = leg?.upstreamModel || leg?.model;
  if (!sent || !leg.adapter || leg.adapter === 'virtual' || leg.adapter !== row?.adapter) return {};
  if (row.upstreamModel !== undefined || ['limited', 'denied', 'blocked'].includes(row.status)) return {};
  const asked = splitTargetModel(row.model);
  return asked.adapter === row.adapter && asked.model === sent ? {} : { upstreamModel: sent };
}

/** Adds price names to a bucket; the first few are enough to act on. */
function addNames(b, names) {
  for (const name of names) {
    if (!name) continue;
    b.unpricedAs ??= new Set();
    if (b.unpricedAs.size < MAX_PRICE_NAMES) b.unpricedAs.add(name);
  }
}

/** The unpriced requests of a report's model that a price still has to be set for. */
export function needsPrice(m) {
  return (m.unpricedRequests || 0) - (m.pricedLater || 0);
}

/** ` as source/model` for a model asked for under another name (an alias), else nothing. */
export function unpricedNames(m) {
  const names = (m.unpricedAs || []).filter((n) => n !== m.model);
  return names.length ? ` as ${names.join(', ')}` : '';
}

function capDim(val) {
  if (typeof val !== 'string') return val ?? null;
  if (val.length <= MAX_DIM_CHARS) return val;
  return `${val.slice(0, MAX_DIM_CHARS)}…[truncated]`;
}

/** Validate an `x-keysmith-tag` request header value; null when absent or invalid. */
export function parseTag(raw) {
  if (typeof raw !== 'string') return null;
  return TAG_RE.test(raw) ? raw : null;
}

/** The upstream host alone (no scheme, no path, no query) for an HTTP adapter's `baseUrl`. */
export function hostOf(baseUrl) {
  if (!baseUrl || typeof baseUrl !== 'string') return null;
  try {
    return new URL(baseUrl).host || null;
  } catch {
    return null;
  }
}

/**
 * Which credential an adapter spent — named from config only, never from CLI output or secret
 * command arguments, never by running the command, and never valued:
 *  - explicit `cfg.account` -> that name
 *  - `{exec:/usr/bin/security find-generic-password ... -s NAME ...}` (string or argv) -> `NAME`
 *  - other `{exec:...}`     -> `<program basename>:<first 12 hex of HMAC-SHA256 of normalized argv>`
 *                              (or `exec:<hmac12>` when a wrapper has an unknown flag)
 *  - `{env:NAME}`           -> `NAME`
 *  - `{file:PATH}`          -> `path.basename(PATH)`
 *  - any other `{...}` ref  -> `"exec"` with no text from it
 *  - literal key / none     -> `null`
 *
 * Note:
 *  - Object/argv `{exec: [...]}` forms are supported here for callers that resolve the key
 *    themselves (`resolveSecret` in `config.js` accepts string references only).
 *  - The HMAC key is stored in `dataDir()` (`<dataDir>/account-hmac.key`); because the launchd
 *    service runs without `$KEYSMITH_DATA`/`$XDG_DATA_HOME`, setting those variables in a shell
 *    selects a different data directory and key from the launchd agent.
 */
export function credentialAccount(cfg, opts = null) {
  const normOpts =
    Buffer.isBuffer(opts) || typeof opts === 'string'
      ? { hmacKey: opts }
      : opts && typeof opts === 'object'
        ? { hmacKey: opts.hmacKey ?? null, dataDir: opts.dataDir ?? null }
        : {};
  if (typeof cfg === 'string') return credentialAccount({ apiKey: cfg }, normOpts);
  if (Array.isArray(cfg)) return execServiceName(cfg, normOpts);
  if (!cfg || typeof cfg !== 'object') return null;
  if (typeof cfg.account === 'string' && cfg.account.trim()) return cfg.account.trim();
  const ref = cfg._rawKeyRef ?? cfg.apiKey ?? cfg.key ?? (Object.hasOwn(cfg, 'exec') ? { exec: cfg.exec } : null);
  if (ref && typeof ref === 'object') {
    if (Array.isArray(ref)) return execServiceName(ref, normOpts);
    if (Object.hasOwn(ref, 'exec')) return execServiceName(ref.exec, normOpts);
    return null;
  }
  if (typeof ref === 'string') {
    const m = ref.match(/^\{(\w+):([\s\S]*)\}$/);
    if (m) {
      const [, kind, rawArg] = m;
      const arg = rawArg.trim();
      if (kind === 'env') return arg || null;
      if (kind === 'file') return path.basename(arg) || null;
      if (kind === 'exec') return execServiceName(arg, normOpts);
      return 'exec';
    }
  }
  if (typeof cfg.apiKeyEnv === 'string' && cfg.apiKeyEnv.trim()) return cfg.apiKeyEnv.trim();
  return null;
}

export const ACCOUNT_HMAC_KEY_FILE = 'account-hmac.key';
const _hmacKeyCache = new Map();
const _execUsageScanCache = new Map();

function formatHmacKeyError(keyFile, err) {
  if (err && err._isHmacKeyError) return err;
  const code = err?.code || 'EINVAL';
  const detail = err?.message ? err.message : String(code);
  const msg = detail.includes(keyFile)
    ? `${detail}${detail.includes(code) ? '' : ` (${code})`}`
    : `account HMAC key ${keyFile}: ${code} (${detail})`;
  const wrapped = new Error(msg);
  wrapped.code = code;
  wrapped.keyFile = keyFile;
  wrapped._isHmacKeyError = true;
  return wrapped;
}

function readExistingHmacKey(keyFile) {
  let fd = null;
  try {
    fd = fs.openSync(keyFile, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      const err = new Error(`account HMAC key ${keyFile} is not a regular file`);
      err.code = st.isDirectory() ? 'EISDIR' : 'EINVAL';
      throw err;
    }
    if (st.size < 32) {
      const err = new Error(`account HMAC key ${keyFile}: EINVAL (file is ${st.size} bytes, expected at least 32)`);
      err.code = 'EINVAL';
      throw err;
    }
    if ((st.mode & 0o077) !== 0) {
      try { fs.fchmodSync(fd, FILE_MODE); } catch {}
    }
    const buf = Buffer.alloc(32);
    const bytesRead = fs.readSync(fd, buf, 0, 32, 0);
    if (bytesRead < 32) {
      const err = new Error(`account HMAC key ${keyFile}: EINVAL (read ${bytesRead} bytes, expected 32)`);
      err.code = 'EINVAL';
      throw err;
    }
    return buf;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Return the per-install 32-byte HMAC key stored at `<dataDir>/account-hmac.key` (mode 0600,
 * created atomically on first use when missing, loaded once per process and cached in memory,
 * never overwritten if invalid/truncated, and never failing open silently).
 */
export function accountHmacKey(dir = null) {
  const targetDir = path.resolve(dir || dataDir());
  const keyFile = path.join(targetDir, ACCOUNT_HMAC_KEY_FILE);
  const cached = _hmacKeyCache.get(keyFile);
  if (cached) return cached;

  try {
    const existing = readExistingHmacKey(keyFile);
    _hmacKeyCache.set(keyFile, existing);
    return existing;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw formatHmacKeyError(keyFile, err);
    }
  }

  try {
    ensurePrivateDir(targetDir);
    const fresh = crypto.randomBytes(32);
    const tmp = path.join(targetDir, `.${ACCOUNT_HMAC_KEY_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    let created = false;
    try {
      fs.writeFileSync(tmp, fresh, { mode: FILE_MODE });
      try { fs.chmodSync(tmp, FILE_MODE); } catch {}
      try {
        fs.linkSync(tmp, keyFile);
        created = true;
      } catch (linkErr) {
        if (linkErr && linkErr.code === 'EEXIST') {
          created = false;
        } else if (
          linkErr &&
          (linkErr.code === 'ENOTSUP' ||
            linkErr.code === 'EOPNOTSUPP' ||
            linkErr.code === 'EPERM' ||
            linkErr.code === 'EXDEV' ||
            linkErr.code === 'ENOSYS' ||
            linkErr.code === 'EINVAL')
        ) {
          let cfd = null;
          try {
            cfd = fs.openSync(keyFile, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, FILE_MODE);
            try { fs.fchmodSync(cfd, FILE_MODE); } catch {}
            const written = fs.writeSync(cfd, fresh, 0, 32, 0);
            if (written < 32) {
              const wErr = new Error(`short write (${written} of 32 bytes)`);
              wErr.code = 'EIO';
              throw wErr;
            }
            created = true;
          } catch (exclErr) {
            if (!exclErr || exclErr.code !== 'EEXIST') throw exclErr;
            created = false;
          } finally {
            if (cfd !== null) {
              try { fs.closeSync(cfd); } catch {}
            }
          }
        } else {
          throw linkErr;
        }
      }
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }

    const finalKey = created ? fresh : readExistingHmacKey(keyFile);
    _hmacKeyCache.set(keyFile, finalKey);
    return finalKey;
  } catch (err) {
    throw formatHmacKeyError(keyFile, err);
  }
}

function resolveHmacKey(hmacKey = null, dir = null) {
  if (Buffer.isBuffer(hmacKey) && hmacKey.length > 0) return hmacKey;
  if (typeof hmacKey === 'string' && hmacKey.length > 0) {
    return /^[0-9a-fA-F]{64}$/.test(hmacKey) ? Buffer.from(hmacKey, 'hex') : Buffer.from(hmacKey, 'utf8');
  }
  return accountHmacKey(dir);
}

const SECURITY_VALUE_FLAGS = new Set([
  '-a', '-c', '-C', '-D', '-G', '-j', '-l', '-p', '-k',
  '--account', '--label', '--kind', '--creator', '--type',
]);

function execServiceName(cmd, opts = {}) {
  const segments = tokenizeExecSegments(cmd);
  if (!segments.length) return 'exec';

  // 1) macOS keychain (`security find-generic-password` / `find-internet-password`):
  // extract `-s <service>` only (regardless of argument order or presence of `-a` / `-w`),
  // provided no wrapper with unknown flag arity preceded the command.
  // With no `-s`, fall back to rule 2 (never `-l` or `-a`).
  if (!segments.some((s) => s.unknownWrapper)) {
    for (const seg of segments) {
      const tokens = seg.cmdTokens;
      if (tokens[0] === 'security' && (tokens.includes('find-generic-password') || tokens.includes('find-internet-password'))) {
        const svc = extractSecurityFlag(tokens, '-s', '--service');
        if (svc && SAFE_SERVICE_RE.test(svc)) return svc;
      }
    }
  }

  // 2) Every other exec reference: `<program basename>:<first 12 hex of HMAC-SHA256 of normalized argv>`
  // (or `exec:<hmac12>` if an unknown wrapper flag stopped program derivation) — no argument text at all.
  const normalized = segments.map((s) => s.hmacTokens.join('\x00')).join('\x1e');
  const key = resolveHmacKey(opts?.hmacKey, opts?.dataDir);
  const digest = crypto.createHmac('sha256', key).update(normalized).digest('hex').slice(0, 12);
  if (segments.some((s) => s.unknownWrapper)) return `exec:${digest}`;
  const rawProg = segments[0].cmdTokens[0] || '';
  const prog = rawProg.replace(/[^A-Za-z0-9._+-]/g, '');
  if (!prog) return `exec:${digest}`;
  return `${prog}:${digest}`;
}

function extractSecurityFlag(tokens, shortFlag, longFlag) {
  const shortChar = shortFlag.slice(1);
  const combinedRe = new RegExp(`^-[wgqvi]*${shortChar}[wgqvi]*$`);
  const attachedRe = new RegExp(`^-[wgqvi]*${shortChar}(.+)$`);
  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok === 'find-generic-password' || tok === 'find-internet-password') continue;
    if (tok === shortFlag || tok === longFlag || combinedRe.test(tok)) {
      const next = tokens[i + 1];
      if (next && !next.startsWith('-')) return next.trim();
      continue;
    }
    if (tok.startsWith(`${longFlag}=`)) {
      return tok.slice(longFlag.length + 1).trim();
    }
    if (tok.startsWith(`${shortFlag}=`)) {
      return tok.slice(shortFlag.length + 1).trim();
    }
    const attached = tok.match(attachedRe);
    if (attached && !tok.startsWith('--')) {
      return attached[1].trim();
    }
    if ((SECURITY_VALUE_FLAGS.has(tok) || SECURITY_VALUE_FLAGS.has(tok.toLowerCase())) && tokens[i + 1] && !tokens[i + 1].startsWith('-')) {
      i++;
    }
  }
  return '';
}

export function isExecCredentialAdapter(raw) {
  if (!raw || typeof raw !== 'object') return false;
  if (typeof raw.account === 'string' && raw.account.trim()) return false;
  const ref = raw._rawKeyRef ?? raw.apiKey ?? raw.key ?? (Object.hasOwn(raw, 'exec') ? { exec: raw.exec } : null);
  if (ref && typeof ref === 'object') {
    return Array.isArray(ref) || Object.hasOwn(ref, 'exec');
  }
  if (typeof ref === 'string') {
    return /^\{exec:[\s\S]*\}$/.test(ref);
  }
  return false;
}

/**
 * Warnings emitted by `keysmith doctor` and once at startup when:
 * - `limits.spend` or recent usage rows are keyed on `"exec"`, or
 * - `limits.spend` has a `<program>:<hmac12>` target that no configured adapter derives
 *   (e.g. `account-hmac.key` was replaced or `dataDir` moved).
 */
export function execAccountMigrationWarnings(cfg, usage = null, { checkDisk = false, hmacKey = null, dataDir: dir = null } = {}) {
  const caps = parseSpendCaps(cfg?.limits?.spend, cfg?.adapters);
  const hasExecCap = caps.some((c) => c.target === 'exec' && c.kind !== 'adapter');
  const hasExecUsage = !!usage?.hasExecAccountUsage?.({ checkDisk });

  const named = [];
  const allAccounts = new Set();
  for (const [id, raw] of Object.entries(cfg?.adapters || {})) {
    if (!raw || typeof raw !== 'object') continue;
    let acct = '';
    try {
      acct = credentialAccount(raw, { hmacKey, dataDir: dir });
    } catch {
      continue;
    }
    if (acct) allAccounts.add(acct);
    if (isExecCredentialAdapter(raw) && acct && acct !== 'exec') {
      named.push(`${acct} (adapter ${id})`);
    }
  }

  const out = [];
  if (hasExecCap || hasExecUsage) {
    const what =
      hasExecCap && hasExecUsage
        ? 'limits.spend cap and recent usage rows are keyed on account "exec"'
        : hasExecCap
          ? 'limits.spend cap is keyed on account "exec"'
          : 'recent usage rows are keyed on account "exec"';
    const targetHint = named.length
      ? `use ${named.join(', ')} instead`
      : 'use the keychain service (-s <service>) or <program>:<hmac12> account names instead';
    out.push(`exec account migration: ${what}, which no longer matches {exec:...} credentials — ${targetHint}`);
  }

  const staleHmacTargets = [];
  for (const c of caps) {
    if (c.kind === 'adapter' || !c.target) continue;
    if (EXEC_HMAC_ACCOUNT_RE.test(c.target) && !allAccounts.has(c.target) && !staleHmacTargets.includes(c.target)) {
      staleHmacTargets.push(c.target);
    }
  }
  if (staleHmacTargets.length) {
    const targetHint = named.length
      ? `current exec account(s): ${named.join(', ')}`
      : 'no configured adapter derives that account name';
    out.push(
      `limits.spend cap target ${staleHmacTargets.map((t) => `"${t}"`).join(', ')} looks like an exec HMAC account (<program>:<hmac12>) that no configured adapter derives (HMAC key changed or adapter removed) — ${targetHint}`
    );
  }
  return out;
}

const WRAPPER_ZERO_ARG_FLAGS = {
  env: new Set(['-i', '--ignore-environment', '-0', '--null']),
  sudo: new Set(['-A', '-b', '-E', '-e', '-H', '-i', '-K', '-k', '-N', '-n', '-P', '-S', '-s']),
  command: new Set(['-p']),
  exec: new Set(['-c', '-l']),
  nohup: new Set(),
  nice: new Set(),
};

const WRAPPER_ONE_ARG_FLAGS = {
  env: new Set(['-u', '--unset', '-C', '--chdir']),
  sudo: new Set(['-u', '--user']),
  command: new Set(),
  exec: new Set(['-a']),
  nohup: new Set(),
  nice: new Set(['-n', '--adjustment']),
};

const WRAPPER_EQ_PREFIXES = {
  env: ['--unset=', '--chdir='],
  sudo: ['--user='],
  command: [],
  exec: [],
  nohup: [],
  nice: ['--adjustment='],
};

function tokenizeExecSegments(cmd, depth = 0) {
  if (depth > 3 || cmd == null) return [];
  let rawSegments = [];
  if (Array.isArray(cmd)) {
    const toks = cmd.map((x) => String(x ?? '').trim()).filter(Boolean);
    if (toks.length) rawSegments.push(toks);
  } else if (typeof cmd === 'string') {
    const trimmed = cmd.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return tokenizeExecSegments(parsed, depth + 1);
      } catch {}
    }
    rawSegments = splitShellSegments(trimmed);
  } else {
    return [];
  }

  const out = [];
  for (const seg of rawSegments) {
    out.push(...unwrapExecSegment(seg, depth));
  }
  return out;
}

function unwrapExecSegment(tokens, depth = 0) {
  if (!tokens.length) return [];
  const envVars = [];
  let i = 0;

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      envVars.push(t);
      i++;
      continue;
    }
    const base = path.basename(t);
    if (Object.hasOwn(WRAPPER_ZERO_ARG_FLAGS, base)) {
      const wrapperIdx = i;
      i++;
      const zeroFlags = WRAPPER_ZERO_ARG_FLAGS[base];
      const oneFlags = WRAPPER_ONE_ARG_FLAGS[base];
      const eqPrefixes = WRAPPER_EQ_PREFIXES[base];
      let unknownFlag = false;
      while (i < tokens.length && tokens[i].startsWith('-') && tokens[i] !== '-') {
        const flag = tokens[i];
        if (flag === '--') {
          i++;
          break;
        }
        if (zeroFlags.has(flag) || eqPrefixes.some((p) => flag.startsWith(p))) {
          i++;
          continue;
        }
        if (oneFlags.has(flag)) {
          if (i + 1 < tokens.length) {
            i += 2;
            continue;
          }
          unknownFlag = true;
          break;
        }
        unknownFlag = true;
        break;
      }
      if (unknownFlag || i >= tokens.length) {
        const rem = tokens.slice(wrapperIdx);
        if (rem.length) rem[0] = path.basename(rem[0]);
        return [
          {
            unknownWrapper: true,
            envVars,
            cmdTokens: [],
            hmacTokens: [...envVars, ...rem],
          },
        ];
      }
      continue;
    }
    break;
  }

  if (i >= tokens.length) {
    return [
      {
        unknownWrapper: true,
        envVars,
        cmdTokens: [],
        hmacTokens: [...envVars],
      },
    ];
  }

  const rest = tokens.slice(i);
  rest[0] = path.basename(rest[0]);
  const bin = rest[0];

  if (bin === 'sh' || bin === 'bash' || bin === 'zsh' || bin === 'dash' || bin === 'ksh') {
    if (rest.length >= 3 && /^-[a-z]*c$/i.test(rest[1]) && typeof rest[2] === 'string' && depth < 3) {
      const inner = tokenizeExecSegments(rest[2], depth + 1);
      if (inner.length) {
        if (envVars.length) {
          inner[0] = {
            ...inner[0],
            envVars: [...envVars, ...inner[0].envVars],
            hmacTokens: [...envVars, ...inner[0].hmacTokens],
          };
        }
        if (rest.length > 3) {
          const lastIdx = inner.length - 1;
          inner[lastIdx] = {
            ...inner[lastIdx],
            hmacTokens: [...inner[lastIdx].hmacTokens, ...rest.slice(3)],
          };
        }
        return inner;
      }
    }
    if (rest.length >= 2 && rest[1].startsWith('-') && !/^-[a-z]*c$/i.test(rest[1])) {
      return [
        {
          unknownWrapper: true,
          envVars,
          cmdTokens: [],
          hmacTokens: [...envVars, ...rest],
        },
      ];
    }
  }

  return [
    {
      unknownWrapper: false,
      envVars,
      cmdTokens: rest,
      hmacTokens: [...envVars, ...rest],
    },
  ];
}

function splitShellSegments(str) {
  const segments = [];
  let curTokens = [];
  let cur = '';
  let quote = null;
  let tokenStarted = false;

  const pushToken = () => {
    if (tokenStarted || cur.length > 0) {
      curTokens.push(cur);
      cur = '';
      tokenStarted = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (curTokens.length) {
      segments.push(curTokens);
      curTokens = [];
    }
  };

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < str.length) {
        cur += str[++i];
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < str.length) {
      cur += str[++i];
      tokenStarted = true;
      continue;
    }
    if (ch === '|' || ch === ';' || ch === '\n') {
      if (ch === '|' && str[i + 1] === '|') i++;
      pushSegment();
      continue;
    }
    if (ch === '&' && str[i + 1] === '&') {
      i++;
      pushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    cur += ch;
    tokenStarted = true;
  }
  pushSegment();
  return segments;
}

function globToRegExp(glob) {
  const escaped = String(glob).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function splitPricePattern(pattern) {
  const s = String(pattern || '').trim();
  const i = s.indexOf('/');
  if (i < 0) return ['*', s];
  return [s.slice(0, i) || '*', s.slice(i + 1) || '*'];
}

function sameDefaultRate(pattern, rates) {
  const def = DEFAULT_PRICING[pattern];
  if (!def || !rates || typeof rates !== 'object') return false;
  return (
    Number(def.input) === Number(rates.input) &&
    Number(def.output) === Number(rates.output) &&
    Number(def.cacheRead) === Number(rates.cacheRead) &&
    Number(def.cacheWrite) === Number(rates.cacheWrite) &&
    (def.cacheWrite1h == null || Number(def.cacheWrite1h) === Number(rates.cacheWrite1h)) &&
    (def.batchFactor == null || Number(def.batchFactor) === Number(rates.batchFactor))
  );
}

function patternScore(pattern, isCustom) {
  const [aGlob, mGlob] = splitPricePattern(pattern);
  const aExact = !aGlob.includes('*') ? 2 : aGlob === '*' ? 0 : 1;
  const mExact = !mGlob.includes('*') ? 2 : mGlob === '*' ? 0 : 1;
  const literalLen = (aGlob + mGlob).replace(/\*/g, '').length;
  return (isCustom ? 100_000 : 0) + aExact * 10_000 + mExact * 1_000 + literalLen;
}

export function mergedPriceEntries(pricing) {
  const merged = { ...DEFAULT_PRICING, ...(pricing && typeof pricing === 'object' ? pricing : {}) };
  const list = [];
  for (const [pattern, rates] of Object.entries(merged)) {
    if (rates == null || rates === false) {
      list.push({ pattern, rates: null, score: patternScore(pattern, true) });
      continue;
    }
    if (typeof rates !== 'object' || Array.isArray(rates)) continue;
    const isCustom = !sameDefaultRate(pattern, rates);
    list.push({ pattern, rates, score: patternScore(pattern, isCustom) });
  }
  return list.sort((a, b) => b.score - a.score);
}

/**
 * `mergedPriceEntries` with its globs compiled, built once per price table. Every row of a report is priced:
 * sorting the table and compiling its globs for each row held the gateway for minutes after a restart.
 * A table is told by its content, so an entry changed in place counts at once.
 */
function priceTable(pricing) {
  const custom = pricing && typeof pricing === 'object' ? pricing : null;
  const text = custom ? JSON.stringify(custom) : '';
  if (PRICE_TABLE.text !== text) {
    PRICE_TABLE.list = mergedPriceEntries(custom).map(({ pattern, rates }) => {
      const [aGlob, mGlob] = splitPricePattern(pattern);
      return { aGlob, aRe: globToRegExp(aGlob), mRe: globToRegExp(mGlob), rates: rates && { ...rates } };
    });
    PRICE_TABLE.text = text;
  }
  return PRICE_TABLE.list;
}
const PRICE_TABLE = { text: null, list: [] };

/**
 * Run `pass`, which prices many rows by `pricing` without a pause: the table is read once at its start, and a
 * model once found is not looked up again. Telling the table by its content for each row took minutes on a long
 * log with many prices. Nothing can change the table meanwhile, and nothing is kept after it.
 */
function pricedOnce(pricing, pass) {
  const outer = PASS;
  PASS = { pricing, table: priceTable(pricing), found: new Map() };
  try {
    return pass();
  } finally {
    PASS = outer;
  }
}
let PASS = null;

function splitTargetModel(model) {
  const s = String(model || '');
  const i = s.indexOf('/');
  return i < 0 ? { adapter: null, model: s } : { adapter: s.slice(0, i), model: s.slice(i + 1) };
}

/**
 * Find the price entry for `(adapter, model)`.
 * When `anyAdapter` is true (used to look up a CLI model's list price), if no entry matches
 * `adapter/model` directly, any entry whose model glob matches `model` is used.
 * `namedOnly` leaves out the entries for every adapter, such as the built-in list prices.
 */
export function matchPrice(pricing, adapter, model, opts = {}) {
  if (!PASS || PASS.pricing !== pricing) return findPrice(priceTable(pricing), adapter, model, opts);
  const asked = JSON.stringify([adapter, model, opts.upstreamModel, opts.anyAdapter, opts.namedOnly]);
  let rates = PASS.found.get(asked);
  if (rates === undefined) PASS.found.set(asked, (rates = findPrice(PASS.table, adapter, model, opts)));
  return rates;
}

function findPrice(table, adapter, model, { upstreamModel = null, anyAdapter = false, namedOnly = false }) {
  const parsed = splitTargetModel(model);
  const adapterId = adapter || parsed.adapter || '';
  const rawCandidates = [upstreamModel, parsed.model, String(model || '')].filter(Boolean);
  for (const c of [...rawCandidates]) {
    const lastSlash = c.lastIndexOf('/');
    if (lastSlash >= 0 && lastSlash + 1 < c.length) rawCandidates.push(c.slice(lastSlash + 1));
  }
  const candidates = [...new Set(rawCandidates)];

  for (const { aGlob, aRe, mRe, rates } of table) {
    if (namedOnly && aGlob === '*') continue;
    if (aRe.test(adapterId) && candidates.some((c) => mRe.test(c))) return rates;
  }
  if (anyAdapter) {
    for (const { mRe, rates } of table) {
      if (candidates.some((c) => mRe.test(c))) return rates;
    }
  }
  return null;
}

/** The rates of every price entry written for `adapterId` itself, whatever the model; not those for every adapter. */
export function pricesNaming(pricing, adapterId) {
  return mergedPriceEntries(pricing)
    .filter(({ pattern }) => {
      const [aGlob] = splitPricePattern(pattern);
      return aGlob !== '*' && globToRegExp(aGlob).test(adapterId);
    })
    .map(({ rates }) => rates);
}

/** The Batch API share of the list price: the entry's `batchFactor` (0 to 1), else 0.5. */
export function batchFactorOf(rates) {
  const f = Number(rates?.batchFactor);
  return Number.isFinite(f) && f > 0 && f <= 1 ? f : 0.5;
}

export function fmtUsd(n) {
  if (n == null || !Number.isFinite(Number(n))) return 'unreadable';
  const v = Number(n) || 0;
  const fixed6 = v.toFixed(6).replace(/0+$/, '');
  const [, dec = ''] = fixed6.split('.');
  return `$${dec.length <= 2 ? v.toFixed(2) : fixed6}`;
}

/**
 * A usage line's `cost`: picks the basis and the line of the price table, and `costOf` (src/leg-usage.js) prices
 * by them. `usage: null`, or a reason (`usageReason`, `reason`) without counts: `{ usd: null, basis: "unpriced", reason? }`.
 * A subscription takes any adapter's rate for that model, as its list price; a metered source only its own.
 */
export function computeCost(opts = {}) {
  const { usage, usageReason = null, reason = null, adapter = null, model = null, upstreamModel = null, kind = null, costBasis = null, pricing = null } = opts || {};
  const why = usageReason || reason;
  const basis = costBasis || (kind === 'cli' ? 'subscription' : kind === 'http' ? 'metered' : null);
  const said = why ? mergeReports(usage, unknownUsage(String(why))) : usage === null ? null : (usageOf(usage) ?? zeroUsage());
  return costOf(said, { basis, rates: basis ? matchPrice(pricing, adapter, model, { upstreamModel, anyAdapter: basis === 'subscription' }) : null });
}

/** The report of an entry that record() stores without counts: it has a reason, no cost, or a null. */
function isEntryUnknown(e) {
  if (e.status === 'limited' || e.status === 'denied' || e.status === 'blocked' || e.scope === 'denied') return false;
  return Boolean(e.usageReason) || e.cost?.usd === null || e.usage === null || Boolean(usageOf(e.usage)?.reason);
}

/**
 * Whether a row's leg (`rowParts`) is a request that its source's catalogue limits let through. Only an HTTP source's
 * requests are held to them; a cached answer, a batch, a live session and a run outside keysmith are not. A leg that
 * keysmith refused before its source was asked has no usage, or known zeros behind a failed leg.
 */
function passedLimits(leg) {
  if ((leg.kind && leg.kind !== 'http') || leg.batch || ['external', 'ws'].includes(leg.face) || /^hit/.test(leg.cache || '')) return false;
  if (['limited', 'denied', 'blocked'].includes(leg.status)) return false;
  return leg.failedLeg === true || leg.status === 'ok' || leg.answered === true || leg.usage === null || Boolean(leg.usageReason) || tokensOf(leg.usage) > 0;
}

/** A log line read for the time from `since` on: `{ row }` when it is of that time, `{ end: true }` when it ends the walk (rowsSince). */
function rowSince(line, since) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return { end: false };
  }
  const t = Date.parse(row?.ts || '');
  if (!Number.isFinite(t)) return { end: false };
  if (t >= since) return { row, end: false };
  return { end: !(t >= since - 24 * 3_600_000 || row.face === 'external' || row.batch === true) };
}

function addSourceTokens(totals, row) {
  for (const [id, n] of sourceTokens(row)) if (id && n > 0) totals[id] = (totals[id] || 0) + n;
}

function addSourceRequests(totals, row) {
  const retries = (x) => (x?.retries > 0 ? x.retries : 0);
  const legs = rowParts(row);
  const failed = legs.length > 1 ? row.failedLegs.map(retries) : [];
  failed.push(Math.max(0, retries(row) - failed.reduce((n, x) => n + x, 0))); // a row's `retries` are those of all its legs
  legs.forEach((leg, i) => {
    const written = leg?.face !== 'external' && !leg?.batch && Number.isInteger(leg?.requests);
    const n = written ? leg.requests : passedLimits(leg) ? 1 + failed[i] : 0;
    if (leg?.adapter && n > 0) totals[leg.adapter] = (totals[leg.adapter] || 0) + n;
  });
}

/** What a group counts of failed legs, and of tokens known only as a total; `reportedCosts` is for its own use. */
const NO_LEGS = { failedLegs: 0, failedLegsUnknown: 0, unpricedLegs: 0, lowerBoundCosts: 0, unsplit: 0, reportedCosts: 0 };

/** The fields of a group, or of a report's total, that are there only when above 0. */
export function legFields(b) {
  return Object.fromEntries(['failedLegs', 'failedLegsUnknown', 'unpricedLegs', 'lowerBoundCosts', 'unsplit'].filter((k) => b?.[k] > 0).map((k) => [k, b[k]]));
}

/** UTC month string (`YYYY-MM`) for a timestamp or Date. */
export function utcMonth(ts = new Date()) {
  const iso = typeof ts === 'string' ? ts : (ts instanceof Date ? ts : new Date(ts)).toISOString();
  return iso.slice(0, 7);
}

/** ISO timestamp (`YYYY-MM-01T00:00:00Z`) when the given UTC month (`YYYY-MM`) resets. */
export function nextMonthStartUtc(month) {
  const m = String(month || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) {
    const now = new Date();
    const y = now.getUTCMonth() === 11 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
    const nextM = now.getUTCMonth() === 11 ? 1 : now.getUTCMonth() + 2;
    return `${String(y).padStart(4, '0')}-${String(nextM).padStart(2, '0')}-01T00:00:00Z`;
  }
  let y = Number(m[1]);
  let mo = Number(m[2]) + 1;
  if (mo > 12) {
    y += 1;
    mo = 1;
  }
  return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-01T00:00:00Z`;
}

const SPEND_WINDOW_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A spend cap's window: `since` and `until`, UTC days (`YYYY-MM-DD`). The cap is then one total
 * over [since 00:00Z, until 00:00Z) — `until` is the first day it no longer covers — instead of a
 * monthly one, and it refuses outside that window: before `since` it has not opened, from `until`
 * on it has closed (a promotional grant that expires, whose spend would fall on paid credit after
 * it). `{ since, until, sinceMs, untilMs }`, or `{ invalid }` saying what is wrong — a cap with an
 * invalid window refuses every request (it never turns into no cap at all).
 */
export function parseSpendWindow(since, until) {
  const day = (v) => {
    const t = typeof v === 'string' ? v.trim() : '';
    if (!SPEND_WINDOW_DAY_RE.test(t)) return NaN;
    const ms = Date.parse(`${t}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === t ? ms : NaN;
  };
  const sinceMs = day(since);
  const untilMs = day(until);
  const said = (v) => (v === undefined ? 'none' : String(JSON.stringify(v)).slice(0, 40));
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs)) {
    return { invalid: `a windowed cap takes both since and until as UTC days (YYYY-MM-DD) — got since ${said(since)}, until ${said(until)}` };
  }
  if (untilMs <= sinceMs) return { invalid: `until (${until.trim()}) must be a day after since (${since.trim()})` };
  return { since: since.trim(), until: until.trim(), sinceMs, untilMs };
}

/** The kind ('adapter' or 'account') in which cap `c` holds for this source, or null when it does not. */
function capKindFor(c, adapterId, account) {
  if (c.kind === 'adapter') return adapterId && c.target === adapterId ? 'adapter' : null;
  if (c.kind === 'account') return account && c.target === account ? 'account' : null;
  if (c.kind === 'any') {
    if (adapterId && c.target === adapterId) return 'adapter';
    if (account && c.target === account) return 'account';
  }
  return null;
}

/**
 * Normalize `limits.spend` from config into `[{ kind: 'adapter'|'account'|'any', target, cap,
 * window? }]`. Accepts flat `{ anthropic: 20, ANTHROPIC_API_KEY: 50 }`, prefixed `adapter:id` /
 * `account:name`, or nested `{ adapters: { ... }, accounts: { ... } }`; a cap is a number or
 * `{ usd }`, monthly, or `{ usd, since, until }`, one total over that window (parseSpendWindow).
 * `null`, `false`, and `""` mean no cap.
 */
export function parseSpendCaps(spendCfg, adaptersCfg = null) {
  if (!spendCfg || typeof spendCfg !== 'object' || Array.isArray(spendCfg)) return [];
  const out = [];
  const addCap = (kind, target, raw) => {
    const obj = typeof raw === 'object' && raw !== null;
    const val = obj ? (raw.usd ?? raw.cap ?? raw.limit) : raw;
    if (val == null || typeof val === 'boolean' || (typeof val === 'string' && !val.trim())) return;
    const cap = Number(val);
    if (!target || !Number.isFinite(cap) || cap < 0) return;
    const entry = { kind, target: String(target), cap };
    if (obj && (raw.since != null || raw.until != null)) entry.window = parseSpendWindow(raw.since, raw.until);
    out.push(entry);
  };
  for (const [k, v] of Object.entries(spendCfg)) {
    if ((k === 'adapters' || k === 'adapter' || k === 'byAdapter') && v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [id, cap] of Object.entries(v)) addCap('adapter', id.trim(), cap);
    } else if ((k === 'accounts' || k === 'account' || k === 'byAccount') && v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [acct, cap] of Object.entries(v)) addCap('account', acct.trim(), cap);
    } else if (k.startsWith('adapter:')) {
      addCap('adapter', k.slice(8).trim(), v);
    } else if (k.startsWith('account:')) {
      addCap('account', k.slice(8).trim(), v);
    } else {
      const target = k.trim();
      const isKnownAdapter = !!(adaptersCfg && typeof adaptersCfg === 'object' && Object.hasOwn(adaptersCfg, target));
      addCap(isKnownAdapter ? 'adapter' : 'any', target, v);
    }
  }
  return out;
}

/** What a windowed cap says of its window, for the usage table and the status page. */
function windowOf(c) {
  return c.window.invalid ? { invalid: c.window.invalid } : { since: c.window.since, until: c.window.until };
}

/** A windowed cap's state in a word or two, with its window: `ok (total 2026-11-12 … 2026-12-09, until excluded)`. */
export function windowCapLabel(s) {
  const w = s.window || {};
  if (w.invalid) return `INVALID WINDOW (${w.invalid})`;
  const span = `total ${w.since} … ${w.until}, until excluded`;
  const word = { open: 'ok', spent: 'CAPPED', 'not open': 'NOT OPEN', closed: 'CLOSED', unreadable: `UNREADABLE (${s.error})` }[s.windowStatus] || (s.exceeded ? 'CAPPED' : 'ok');
  return `${word} (${span})`;
}

function emptySpendBuckets() {
  return { byAdapter: new Map(), byAccount: new Map(), byKey: new Map(), byKeyAdapter: new Map(), byKeyAccount: new Map() };
}

/** `usd` of metered spend onto `b`'s per-adapter, per-account and per-key maps. */
function addSpendTo(b, { adapter, account, key, usd }) {
  if (adapter) b.byAdapter.set(adapter, roundUsd((b.byAdapter.get(adapter) || 0) + usd));
  if (account) b.byAccount.set(account, roundUsd((b.byAccount.get(account) || 0) + usd));
  if (typeof key === 'string' && key) {
    b.byKey.set(key, roundUsd((b.byKey.get(key) || 0) + usd));
    if (adapter) {
      let ka = b.byKeyAdapter.get(key);
      if (!ka) b.byKeyAdapter.set(key, (ka = new Map()));
      ka.set(adapter, roundUsd((ka.get(adapter) || 0) + usd));
    }
    if (account) {
      let kac = b.byKeyAccount.get(key);
      if (!kac) b.byKeyAccount.set(key, (kac = new Map()));
      kac.set(account, roundUsd((kac.get(account) || 0) + usd));
    }
  }
}

function redactDeep(v) {
  if (typeof v === 'string') return redactSecrets(v);
  if (Array.isArray(v)) return v.map(redactDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (val !== undefined) out[k] = redactDeep(val);
    }
    return out;
  }
  return v;
}

export function parseBy(by) {
  if (by == null || by === '' || by === false) return ['model'];
  const raw = Array.isArray(by) ? by : [by];
  const dims = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(`--by takes one or two of: ${USAGE_DIMENSIONS.join(', ')}`);
    for (const part of item.split(',')) {
      const d = part.trim();
      if (d && !dims.includes(d)) dims.push(d);
    }
  }
  if (!dims.length) return ['model'];
  if (dims.length > 2) throw new Error(`--by takes one or two dimensions (got ${dims.length}: ${dims.join(', ')})`);
  for (const d of dims) {
    if (!USAGE_DIMENSIONS.includes(d)) {
      throw new Error(`unknown --by dimension "${d}" — choose one or two of: ${USAGE_DIMENSIONS.join(', ')}`);
    }
  }
  return dims;
}

/**
 * Parse a `--since` or `--until` bound into epoch ms.
 * Dates (`YYYY-MM-DD`, `YYYY-MM`) are interpreted in UTC and are always inclusive:
 * `--since YYYY-MM-DD` starts at `00:00:00.000Z`, `--until YYYY-MM-DD` ends at `23:59:59.999Z`.
 */
export function parseTimeBound(raw, { isUntil = false, now = Date.now() } = {}) {
  if (raw == null || raw === '' || raw === false) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw).trim();
  if (!s) return null;
  const dur = s.match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/i);
  if (dur) {
    const n = Number(dur[1]);
    const unit = dur[2].toLowerCase();
    const mult = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[unit];
    return now - n * mult;
  }
  if (MONTH_RE.test(s)) {
    if (!isUntil) return Date.parse(`${s}-01T00:00:00.000Z`);
    return Date.parse(nextMonthStartUtc(s)) - 1;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const start = Date.parse(`${s}T00:00:00.000Z`);
    if (Number.isNaN(start)) throw new Error(`invalid date "${s}"`);
    if (!isUntil) return start;
    return Date.parse(`${s}T23:59:59.999Z`);
  }
  const parsed = Date.parse(s);
  if (Number.isNaN(parsed)) {
    throw new Error(`invalid time bound "${s}" — use a date (YYYY-MM-DD, ISO-8601) or duration (e.g. 7d, 24h)`);
  }
  return parsed;
}

function dimensionValue(entry, dim) {
  switch (dim) {
    case 'key':
      return capDim(entry.key ?? null);
    case 'label':
      return capDim(entry.label ?? null);
    case 'adapter':
      return capDim(entry.adapter ?? splitTargetModel(entry.model).adapter ?? null);
    case 'model':
      return capDim(entry.model ?? null);
    case 'account':
      return capDim(entry.account ?? null);
    case 'tag':
      return capDim(entry.tag ?? null);
    case 'day':
      return typeof entry.ts === 'string' && entry.ts.length >= 10 ? entry.ts.slice(0, 10) : null;
    case 'client':
      return capDim(entry.client ?? null);
    default:
      return null;
  }
}

/**
 * Stream a file line by line in 64 KiB Buffer chunks, never reading the whole file into a single
 * string (avoiding V8's string-length limit on large monthly logs).
 */
function forEachLine(file, onLine, { startOffset = 0, onError = null } = {}) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    if (st.isDirectory()) {
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${file}'`), { code: 'EISDIR' });
    }
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let pos = Math.max(0, startOffset);
    let carry = '';
    while (pos < st.size) {
      const toRead = Math.min(CHUNK_BYTES, st.size - pos);
      const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const chunkStr = carry + decoder.write(buf.subarray(0, bytesRead));
      let start = 0;
      let nl = chunkStr.indexOf('\n', start);
      while (nl !== -1) {
        const line = chunkStr.slice(start, nl).trim();
        if (line && onLine(line) === false) {
          return { ok: true, ino: st.ino, size: pos, mtimeMs: st.mtimeMs, stopped: true };
        }
        start = nl + 1;
        nl = chunkStr.indexOf('\n', start);
      }
      carry = chunkStr.slice(start);
    }
    const rest = carry + decoder.end();
    if (rest.trim()) onLine(rest.trim());
    return { ok: true, ino: st.ino, size: pos, mtimeMs: st.mtimeMs, whole: rest === '' }; // `whole`: it ends with a line's end
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { ok: true, ino: 0, size: 0, mtimeMs: 0, missing: true };
    }
    onError?.(err, file);
    return { ok: false, error: err };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Walk a file's lines backwards from EOF in 64 KiB Buffer chunks. Stops immediately when
 * `onLine(line)` returns `false`. Tells what file it read, as forEachLine does.
 */
function readLinesReverse(file, onLine, { onError = null } = {}) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const st = fs.fstatSync(fd);
    if (st.isDirectory()) {
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${file}'`), { code: 'EISDIR' });
    }
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pos = st.size;
    const read = { ok: true, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, whole: true };
    let remainder = Buffer.alloc(0);
    while (pos > 0) {
      const toRead = Math.min(CHUNK_BYTES, pos);
      pos -= toRead;
      const bytesRead = fs.readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      if (pos + toRead === st.size) read.whole = buf[bytesRead - 1] === 0x0a;
      const combined = remainder.length
        ? Buffer.concat([buf.subarray(0, bytesRead), remainder])
        : Buffer.from(buf.subarray(0, bytesRead));
      let end = combined.length;
      for (let i = combined.length - 1; i >= 0; i--) {
        if (combined[i] === 0x0a) {
          if (end > i + 1) {
            const line = combined.subarray(i + 1, end).toString('utf8').trim();
            if (line && onLine(line) === false) return read;
          }
          end = i;
        }
      }
      remainder = combined.subarray(0, end);
    }
    if (remainder.length > 0) {
      const line = remainder.toString('utf8').trim();
      if (line) onLine(line);
    }
    return read;
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, missing: true };
    onError?.(err, file);
    return { ok: false, error: err };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/** Append `srcFile` to `destFile` in 64 KiB chunks without loading `srcFile` into one string. */
function copyAppendSync(srcFile, destFile) {
  let rfd = null;
  let wfd = null;
  try {
    rfd = fs.openSync(srcFile, 'r');
    const st = fs.fstatSync(rfd);
    if (st.size === 0) return;
    wfd = openPrivateLog(destFile);
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let pos = 0;
    let lastByte = 0x0a;
    while (pos < st.size) {
      const n = fs.readSync(rfd, buf, 0, Math.min(CHUNK_BYTES, st.size - pos), pos);
      if (n <= 0) break;
      lastByte = buf[n - 1];
      fs.writeSync(wfd, buf, 0, n);
      pos += n;
    }
    if (lastByte !== 0x0a) fs.writeSync(wfd, '\n');
  } finally {
    if (rfd !== null) try { fs.closeSync(rfd); } catch {}
    if (wfd !== null) try { fs.closeSync(wfd); } catch {}
  }
}

function safeStat(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function maxWidth(items, fn, min = 0) {
  let max = min;
  for (let i = 0; i < items.length; i++) {
    const w = fn(items[i]);
    if (w > max) max = w;
  }
  return max;
}

function externalCount(e) {
  const n = Math.floor(Number(e.requests));
  return Number.isFinite(n) && n > 0 ? n : 1;
}

const EXTERNAL_FIELD_MAX = 128;
const clip = (v) => (typeof v === 'string' ? v.slice(0, EXTERNAL_FIELD_MAX) : v);
const num = (v) => (Number.isFinite(Number(v)) && v !== '' && v !== null && v !== undefined ? Number(v) : null);

/** Statuses written on a usage row (`stamp()` / `record()` in server.js). */
export const RECENT_STATUSES = ['ok', 'error', 'limited', 'blocked', 'denied'];

const ENTRY_FILTER_KEYS = ['status', 'tag', 'key', 'model', 'route', 'minCostUsd', 'minMs'];

/**
 * A non-negative decimal (`0`, `0.5`, `10`), or null. Blank, signed and exponent forms are rejected
 * so a query value like `abc` cannot become a number.
 */
export function parseFilterNumber(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!/^(?:\d+\.\d+|\d+)$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Priced USD on a row, or null when it has no price: `cost` missing, `usd` not a finite number,
 * or `basis: "unpriced"`. A subscription row's `usd: 0` is a price of zero, not a missing price.
 */
function pricedUsd(row) {
  const cost = row?.cost;
  if (!cost || typeof cost !== 'object') return null;
  if (cost.basis === 'unpriced') return null;
  if (typeof cost.usd !== 'number' || !Number.isFinite(cost.usd)) return null;
  return cost.usd;
}

/**
 * Request path for a usage row: `via` when `stamp()` stored a path (`/v1/messages`, `/v1/responses`,
 * `/v1/embeddings`, or a refusal's `route`), otherwise derived from `face` (`/v1/chat/completions`
 * omits `via`, and verbatim tool relays write `via: "passthrough"` with `face`).
 */
function rowRoute(row) {
  if (typeof row?.via === 'string' && row.via.startsWith('/')) return row.via;
  if (row?.face === 'chat') return '/v1/chat/completions';
  if (row?.face === 'messages') return '/v1/messages';
  if (row?.face === 'responses') return '/v1/responses';
  if (row?.face === 'embeddings') return '/v1/embeddings';
  return typeof row?.via === 'string' ? row.via : null;
}

/**
 * A predicate for recent usage rows, or null when `spec` names nothing and `viewer` is not a
 * function. `spec` keys are `status`, `tag`, `key` (`fp:` + 8 hex), `model`, `route` (matched
 * against the row's request path from `via` or `face`), `minCostUsd` and `minMs`. Any other key
 * throws. The predicate ANDs with `viewer` (a scoped key's `usageFilterFor`), and never replaces
 * it. When `minCostUsd` is set, a row with no price fails and `predicate.unpriced` counts how
 * many such rows the scan saw after the viewer and the other fields had matched.
 */
export function entryFilter(spec, viewer = null) {
  if (spec == null) return typeof viewer === 'function' ? viewer : null;
  if (typeof spec !== 'object' || Array.isArray(spec)) throw new Error('unknown filter');
  for (const name of Object.keys(spec)) {
    if (!ENTRY_FILTER_KEYS.includes(name)) throw new Error(`unknown filter "${name}"`);
  }
  const active = {};
  if (spec.status !== undefined && spec.status !== null) {
    if (!RECENT_STATUSES.includes(spec.status)) throw new Error(`status must be one of: ${RECENT_STATUSES.join(', ')}`);
    active.status = spec.status;
  }
  if (spec.tag !== undefined && spec.tag !== null) {
    if (parseTag(spec.tag) !== spec.tag) throw new Error('tag must be 1–40 characters of letters, digits, ".", "_" or "-"');
    active.tag = spec.tag;
  }
  if (spec.key !== undefined && spec.key !== null) {
    const m = /^fp:([0-9a-fA-F]{8})$/.exec(String(spec.key));
    if (!m) throw new Error('key must be fp:<8 hex>');
    active.key = `fp:${m[1].toLowerCase()}`;
  }
  if (spec.model !== undefined && spec.model !== null) {
    if (typeof spec.model !== 'string' || !spec.model || spec.model.length > 400) throw new Error('model must be a model name');
    active.model = spec.model;
  }
  if (spec.route !== undefined && spec.route !== null) {
    if (typeof spec.route !== 'string' || !spec.route || spec.route.length > 400) throw new Error('route must be a request path');
    active.route = spec.route;
  }
  if (spec.minCostUsd !== undefined && spec.minCostUsd !== null) {
    if (typeof spec.minCostUsd !== 'number' || !Number.isFinite(spec.minCostUsd) || spec.minCostUsd < 0) {
      throw new Error('minCostUsd must be a number of USD, 0 or more');
    }
    active.minCostUsd = spec.minCostUsd;
  }
  if (spec.minMs !== undefined && spec.minMs !== null) {
    if (typeof spec.minMs !== 'number' || !Number.isFinite(spec.minMs) || spec.minMs < 0) {
      throw new Error('minMs must be a number of milliseconds, 0 or more');
    }
    active.minMs = spec.minMs;
  }
  const viewerFn = typeof viewer === 'function' ? viewer : null;
  if (!Object.keys(active).length) return viewerFn;
  const seen = { unpriced: 0 };
  const pred = (row) => {
    if (viewerFn && !viewerFn(row)) return false;
    if (active.status !== undefined && row?.status !== active.status) return false;
    if (active.tag !== undefined && row?.tag !== active.tag) return false;
    if (active.key !== undefined && row?.key !== active.key) return false;
    if (active.model !== undefined && row?.model !== active.model) return false;
    if (active.route !== undefined && rowRoute(row) !== active.route && row?.via !== active.route) return false;
    if (active.minMs !== undefined && (typeof row?.ms !== 'number' || !Number.isFinite(row.ms) || row.ms < active.minMs)) return false;
    if (active.minCostUsd !== undefined) {
      const usd = pricedUsd(row);
      if (usd === null) {
        seen.unpriced += 1;
        return false;
      }
      if (usd < active.minCostUsd) return false;
    }
    return true;
  };
  if (active.minCostUsd !== undefined) Object.defineProperty(pred, 'unpriced', { get() { return seen.unpriced; } });
  return pred;
}

/** One warning per process when the usage log cannot be appended. */
let usageLogWriteWarned = false;

/** Let a test expect that one-per-process warning again. */
export function _resetUsageWarningForTests() {
  usageLogWriteWarned = false;
}

function warnUsageLogNotWritten(err) {
  if (usageLogWriteWarned) return;
  usageLogWriteWarned = true;
  const raw = typeof err?.code === 'string' ? err.code : '';
  // The code only: a message or a path can carry the row or a key.
  const code = /^[A-Z][A-Z0-9_]{0,31}$/.test(raw) ? raw : 'unknown';
  console.error(`keysmith: usage log not written (${code}): spend caps count this request in memory only`);
}

export class UsageLog {
  /** `now`: the clock a row's `ts` is read from (ms or Date), injectable for a test. */
  constructor(file = null, { pricing = null, now = null, log = null } = {}) {
    this.file = file || path.join(dataDir(), 'usage.jsonl');
    this.enabled = true;
    this.pricing = pricing;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.log = typeof log === 'function' ? log : null;
    this._currentMonth = null;
    this._spendState = null;
    this._reservedByKey = new Map();
    this._pastSpend = new Map(); // month -> spend state of a month before the current one (windowed caps)
    this._dailyState = null;
    this._readErrors = new Map(); // file -> public message (no directory path or username)
    this._fileRanges = new Map(); // file -> { ino, size, firstMs, lastMs }
    this._dayAggregates = null; // Map<YYYY-MM-DD, { day, startMs, endMs, cells: Map }>
    this._hourAggregates = null; // Map<YYYY-MM-DDTHH, { hour, day, startMs, endMs, cells: Map }>
    this._dayFiles = new Map(); // file -> { ino, offset }
    this._totalDayCells = 0;
    this._daysEvicted = false;
    this._tailRing = null; // last TAIL_RING_MAX rows / TAIL_RING_MAX_BYTES bytes (oldest first)
    this._tailRingBytes = 0;
    this._tailFile = null; // { file, ino, offset }
    this._unloggedEvents = []; // timestamped unlogged refusals & failures (up to MAX_UNLOGGED_EVENTS)
    this._sourceTotals = new Map(); // `${what}:${since}` -> { totals, files: Map(file -> what was read of it) }
  }

  _nowDate() {
    const d = this.now();
    return d instanceof Date ? d : new Date(d);
  }

  _monthOfFile(file, fallbackMonth = null) {
    const base = path.basename(this.file);
    const name = path.basename(file);
    if (name.startsWith(`${base}.`)) {
      const suffix = name.slice(base.length + 1);
      if (MONTH_RE.test(suffix)) return suffix;
    }
    const m = name.match(/(\d{4}-(?:0[1-9]|1[0-2]))/);
    if (m) return m[1];
    return fallbackMonth || this._currentMonth || utcMonth(this._nowDate());
  }

  _formatPublicReadError(err, file, fallbackMonth = null) {
    const m = this._monthOfFile(file, fallbackMonth);
    const reason = err?.code
      ? String(err.code)
      : err?.message === 'file contains no valid JSON lines'
        ? 'invalid JSON'
        : 'read_error';
    return `usage log ${path.basename(file)} (${m}) is unreadable (${reason})`;
  }

  _logReadError(err, file, fallbackMonth = null) {
    const m = this._monthOfFile(file, fallbackMonth);
    const detail = err?.code ? `${err.code}: ${err.message || err.code}` : String(err?.message || err);
    this.log?.(`usage: usage log ${file} (${m}) is unreadable: ${detail}`);
  }

  _noteReadError(err, file, fallbackMonth = null) {
    const msg = this._formatPublicReadError(err, file, fallbackMonth);
    const prev = this._readErrors.get(file);
    this._readErrors.set(file, msg);
    if (prev !== msg) this._logReadError(err, file, fallbackMonth);
    return msg;
  }

  _clearReadError(file) {
    this._readErrors.delete(file);
  }

  /**
   * Check every monthly usage log file for readability without parsing whole files: opens each
   * file and checks its first non-empty line (at most one 64 KiB chunk). Logs the full path to
   * the server's log and returns path-free public error strings for `doctor`, `status`, and `/status`.
   */
  checkReadable() {
    const currentFiles = new Set(this.files());
    for (const k of this._readErrors.keys()) {
      if (!currentFiles.has(k)) this._readErrors.delete(k);
    }
    for (const f of currentFiles) {
      const m = this._monthOfFile(f);
      let totalLines = 0;
      let validLines = 0;
      const res = forEachLine(
        f,
        (line) => {
          totalLines++;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              validLines++;
              return false;
            }
          } catch {}
          return false;
        },
        { onError: (err, file) => this._noteReadError(err, file, m) },
      );
      if (res.ok && !res.missing) {
        if (totalLines > 0 && validLines === 0) {
          this._noteReadError(new Error('file contains no valid JSON lines'), f, m);
        } else {
          this._clearReadError(f);
        }
      }
    }
    return [...this._readErrors.values()];
  }

  readErrors() {
    return [...this._readErrors.values()];
  }

  /**
   * Seed the in-memory month-to-date metered spend state when explicitly requested.
   */
  seedSpend({ log = null } = {}) {
    if (typeof log === 'function') this.log = log;
    this._ensureSpendMonth(utcMonth(this._nowDate()));
  }

  /**
   * Discover the UTC month (`YYYY-MM`) of `this.file` if it already exists on disk.
   */
  _detectFileMonth() {
    if (this._currentMonth) return this._currentMonth;
    if (!fs.existsSync(this.file)) return null;
    readLinesReverse(this.file, (line) => {
      try {
        const parsed = JSON.parse(line);
        if (typeof parsed?.ts === 'string' && MONTH_RE.test(parsed.ts.slice(0, 7))) {
          this._currentMonth = parsed.ts.slice(0, 7);
          return false;
        }
      } catch {}
      return true;
    });
    return this._currentMonth;
  }

  /**
   * Archive path for a closed UTC calendar month `YYYY-MM`: `usage.jsonl.YYYY-MM`.
   * The active month stays at `usage.jsonl` so `tail -F` on the documented path keeps working.
   */
  monthFile(month) {
    return `${this.file}.${month}`;
  }

  /**
   * Roll `this.file` over to `usage.jsonl.<prevMonth>` when a new UTC month starts.
   * Atomic rename (`fs.renameSync`) so the closed month is never duplicated even if the process
   * dies mid-turn, and `tail -F` on `usage.jsonl` follows the new file automatically.
   */
  _rollover(prevMonth, nextMonth) {
    const archive = this.monthFile(prevMonth);
    const prevRange = this._fileRanges.get(this.file);
    try {
      if (fs.existsSync(this.file)) {
        if (!fs.existsSync(archive)) {
          fs.renameSync(this.file, archive);
          if (prevRange) {
            this._fileRanges.set(archive, prevRange);
          }
        } else {
          copyAppendSync(this.file, archive);
          fs.unlinkSync(this.file);
          this._fileRanges.delete(archive);
        }
      }
    } catch {}
    this._fileRanges.delete(this.file);
    this._dayFiles.delete(this.file);
    this._currentMonth = nextMonth;
    // The closed month's spend stays known to a windowed cap that spans the turn, unread again.
    if (this._spendState?.month === prevMonth && !this._spendState.readError) this._keepPastSpend(this._spendState);
    this._spendState = this._emptySpendState(nextMonth);
  }

  _emptySpendState(month) {
    return {
      month,
      ...emptySpendBuckets(),
      byDay: new Map(), // YYYY-MM-DD -> emptySpendBuckets(): what a windowed cap sums
      reservedByAdapter: new Map(),
      reservedByAccount: new Map(),
      adaptersSeen: new Set(),
      accountsSeen: new Set(),
      readError: null,
      retryAt: 0,
    };
  }

  hasExecAccountUsage({ checkDisk = false } = {}) {
    if (this._spendState?.byAccount?.has('exec') || this._spendState?.accountsSeen?.has('exec')) return true;
    if (this._tailRing?.some((r) => r?.account === 'exec')) return true;
    if (!checkDisk) return false;
    if (this._hasExecUsageDisk !== undefined) return this._hasExecUsageDisk;
    const m = utcMonth(this._nowDate().getTime());
    if (this._spendState && this._spendState.month === m && !this._spendState.readError) {
      this._hasExecUsageDisk = false;
      return false;
    }
    const candidates = [...new Set([this.monthFile(m), this.file].filter(Boolean))];
    const cachePath = this.file ? path.join(path.dirname(this.file), '.usage-exec-scan.json') : null;
    let diskCache = null;
    let diskDirty = false;
    const loadDiskCache = () => {
      if (diskCache !== null) return diskCache;
      diskCache = {};
      if (!cachePath) return diskCache;
      try {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (parsed && typeof parsed === 'object') diskCache = parsed;
      } catch {}
      return diskCache;
    };

    let found = false;
    for (const f of candidates) {
      try {
        let st;
        try {
          st = fs.statSync(f);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        const mem = _execUsageScanCache.get(f);
        if (mem && mem.size === st.size && mem.mtimeMs === st.mtimeMs && mem.hasExec === false) {
          continue;
        }
        const dc = loadDiskCache()[f];
        if (dc && dc.size === st.size && dc.mtimeMs === st.mtimeMs && dc.hasExec === false) {
          _execUsageScanCache.set(f, { size: st.size, mtimeMs: st.mtimeMs, hasExec: false });
          continue;
        }
        let fileFound = false;
        forEachLine(f, (line) => {
          if (!line.includes('"exec"')) return true;
          try {
            const e = JSON.parse(line);
            if (e?.account === 'exec' || (Array.isArray(e?.failedLegs) && e.failedLegs.some((fl) => fl?.account === 'exec'))) {
              fileFound = true;
              return false;
            }
          } catch {}
          return true;
        });
        if (fileFound) {
          found = true;
          _execUsageScanCache.delete(f);
          if (diskCache && Object.hasOwn(diskCache, f)) {
            delete diskCache[f];
            diskDirty = true;
          }
          break;
        }
        const entry = { size: st.size, mtimeMs: st.mtimeMs, hasExec: false };
        _execUsageScanCache.set(f, entry);
        loadDiskCache()[f] = entry;
        diskDirty = true;
      } catch {}
    }
    if (diskDirty && cachePath && diskCache) {
      try {
        fs.writeFileSync(cachePath, JSON.stringify(diskCache), { mode: FILE_MODE });
      } catch {}
    }
    this._hasExecUsageDisk = found;
    return found;
  }

  _addMeteredSpend(state, { adapter, account, key, usd, day = null }) {
    if (!(usd > 0)) return;
    if (adapter) {
      const seenAdapter = typeof adapter === 'string' ? capDim(adapter) : null;
      if (seenAdapter && (state.adaptersSeen.has(seenAdapter) || state.adaptersSeen.size < MAX_ADAPTERS_SEEN)) {
        state.adaptersSeen.add(seenAdapter);
      }
    }
    addSpendTo(state, { adapter, account, key, usd });
    if (typeof day === 'string' && day && state.byDay) {
      let b = state.byDay.get(day);
      if (!b) state.byDay.set(day, (b = emptySpendBuckets()));
      addSpendTo(b, { adapter, account, key, usd });
    }
  }

  _addRowToSpendState(state, e) {
    if (!state || !e || typeof e.ts !== 'string' || e.ts.slice(0, 7) !== state.month) return;
    for (const part of rowParts(e)) this._addPartToSpendState(state, part);
  }

  /** One leg of a row (rowParts), or a whole row written before rows had `own`: its total less its failed legs' cost. */
  _addPartToSpendState(state, e) {
    const rawAdapter = e.adapter ?? splitTargetModel(e.model).adapter;
    const seenAdapter = typeof rawAdapter === 'string' && rawAdapter ? capDim(rawAdapter) : null;
    if (seenAdapter && (state.adaptersSeen.has(seenAdapter) || state.adaptersSeen.size < MAX_ADAPTERS_SEEN)) {
      state.adaptersSeen.add(seenAdapter);
    }
    if (typeof e.account === 'string' && e.account && (state.accountsSeen.has(e.account) || state.accountsSeen.size < MAX_ADAPTERS_SEEN)) {
      state.accountsSeen.add(capDim(e.account));
    }
    let failedMeteredUsd = 0;
    if (Array.isArray(e.failedLegs)) {
      for (const f of e.failedLegs) {
        if (typeof f?.account === 'string' && f.account && (state.accountsSeen.has(f.account) || state.accountsSeen.size < MAX_ADAPTERS_SEEN)) {
          state.accountsSeen.add(capDim(f.account));
        }
        const fAdapter = f?.adapter ?? splitTargetModel(f?.target).adapter;
        if (f?.cost?.basis === 'metered' && f.cost.usd > 0) {
          const fUsd = Number(f.cost.usd) || 0;
          failedMeteredUsd = roundUsd(failedMeteredUsd + fUsd);
          this._addMeteredSpend(state, {
            adapter: fAdapter,
            account: f.account || null,
            key: e.key,
            usd: fUsd,
            day: e.ts.slice(0, 10),
          });
        }
      }
    }
    const ownUsd = roundUsd(Math.max(0, limitUsd(e.cost) - failedMeteredUsd));
    this._addMeteredSpend(state, {
      adapter: rawAdapter,
      account: e.account || null,
      key: e.key,
      usd: ownUsd,
      day: e.ts.slice(0, 10),
    });
  }

  /**
   * Build or return the in-memory metered spend state for `month`.
   * Built lazily on first use and when the UTC month turns, and updated in memory on each
   * `record()`. Its error comes only from its own builds, and a failed build is retried on a
   * later check after `SPEND_RETRY_BACKOFF_MS` rather than held to the month turn.
   */
  _ensureSpendMonth(month = null) {
    const nowMs = this._nowDate().getTime();
    const m = month || utcMonth(nowMs);
    if (this._spendState && this._spendState.month === m) {
      if (!this._spendState.readError || nowMs < (this._spendState.retryAt || 0)) {
        return this._spendState;
      }
    }
    // An earlier month's state (no row since the month turned, so no rollover yet) stays known.
    if (this._spendState && this._spendState.month < m && !this._spendState.readError) this._keepPastSpend(this._spendState);
    this._spendState = this._buildSpendState(m, nowMs);
    return this._spendState;
  }

  /**
   * The spend state of `month` for a windowed cap, leaving the current month's (`_spendState`)
   * alone: the current month's is `_ensureSpendMonth`'s; an earlier one is read once from its
   * files and kept (a closed month only changes by a late row record() adds to it), a failed read
   * tried again after SPEND_RETRY_BACKOFF_MS.
   */
  _spendStateOf(month) {
    const nowMs = this._nowDate().getTime();
    if (month === utcMonth(nowMs)) return this._ensureSpendMonth(month);
    if (this._spendState && this._spendState.month === month && !this._spendState.readError) return this._spendState;
    const kept = this._pastSpend.get(month);
    if (kept && (!kept.readError || nowMs < (kept.retryAt || 0))) return kept;
    const state = this._buildSpendState(month, nowMs);
    this._keepPastSpend(state);
    return state;
  }

  _keepPastSpend(state) {
    this._pastSpend.delete(state.month);
    this._pastSpend.set(state.month, state);
    while (this._pastSpend.size > 24) this._pastSpend.delete(this._pastSpend.keys().next().value);
  }

  /** `month`'s metered spend, read from its archive and the active file. */
  _buildSpendState(m, nowMs) {
    const state = this._emptySpendState(m);
    const candidates = [];
    const archived = this.monthFile(m);
    if (fs.existsSync(archived)) candidates.push(archived);
    if (fs.existsSync(this.file)) candidates.push(this.file);

    for (const f of candidates) {
      let totalLines = 0;
      let validLines = 0;
      let firstMs = null;
      let lastMs = null;
      const res = forEachLine(
        f,
        (line) => {
          totalLines++;
          try {
            const e = JSON.parse(line);
            if (e && typeof e === 'object' && !Array.isArray(e)) {
              validLines++;
              const t = Date.parse(e.ts || '');
              if (Number.isFinite(t)) {
                if (firstMs == null || t < firstMs) firstMs = t;
                if (lastMs == null || t > lastMs) lastMs = t;
              }
              this._addRowToSpendState(state, e);
            }
          } catch {}
        },
        {
          onError: (err, file) => {
            state.readError = this._noteReadError(err, file, m);
            state.retryAt = nowMs + SPEND_RETRY_BACKOFF_MS;
          },
        },
      );
      if (res.ok && !res.missing) {
        if (totalLines > 0 && validLines === 0) {
          state.readError = this._noteReadError(new Error('file contains no valid JSON lines'), f, m);
          state.retryAt = nowMs + SPEND_RETRY_BACKOFF_MS;
        } else {
          this._clearReadError(f);
          if (firstMs != null && lastMs != null) {
            this._fileRanges.set(f, { ino: res.ino, size: res.size, firstMs, lastMs });
          }
        }
      }
    }
    return state;
  }

  /**
   * Metered spend of `target` (`kind` 'adapter' or 'account') inside windowed cap `c`'s window,
   * now: `{ spent, reserved, own, error, retryAfter }` — `spent` from the rows of the window's days
   * (in every month it spans), `reserved` what requests in flight hold while the window is open,
   * `own` the part of `spent` that `key` made. `error` when a month's log is unreadable.
   */
  _windowSpend(c, kind, { key = null } = {}) {
    const w = c.window;
    const nowMs = this._nowDate().getTime();
    let spent = 0;
    let own = 0;
    const last = Math.min(w.untilMs - 1, nowMs);
    if (last >= w.sinceMs) {
      const lastMonth = utcMonth(last);
      for (let m = utcMonth(w.sinceMs); m <= lastMonth; m = nextMonthStartUtc(m).slice(0, 7)) {
        const state = this._spendStateOf(m);
        if (state.readError) return { spent: null, reserved: 0, own: null, error: state.readError, retryAfter: Math.max(1, Math.ceil(SPEND_RETRY_BACKOFF_MS / 1000)) };
        for (const [day, b] of state.byDay) {
          if (day < w.since || day >= w.until) continue;
          spent += (kind === 'adapter' ? b.byAdapter : b.byAccount).get(c.target) || 0;
          if (key) own += (kind === 'adapter' ? b.byKeyAdapter : b.byKeyAccount).get(key)?.get(c.target) || 0;
        }
      }
    }
    let reserved = 0;
    if (nowMs >= w.sinceMs && nowMs < w.untilMs) {
      const state = this._spendStateOf(utcMonth(nowMs));
      if (!state.readError) reserved = (kind === 'adapter' ? state.reservedByAdapter : state.reservedByAccount).get(c.target) || 0;
    }
    return { spent: roundUsd(spent), reserved: roundUsd(reserved), own: roundUsd(own), error: null };
  }

  /**
   * Where windowed cap `c` stands for `target` now: `{ status, spent, effective, … }` — status
   * 'invalid' (its window is not one), 'unreadable', 'not open' (before since), 'closed' (from
   * until on), 'spent' (the window's spend, in flight included, at or over the cap) or 'open'.
   */
  _windowCapStatus(c, kind, { key = null, extra = 0 } = {}) {
    const w = c.window;
    if (w.invalid) return { status: 'invalid', spent: null, effective: null, error: w.invalid, retryAfter: 60 };
    const nowMs = this._nowDate().getTime();
    const r = this._windowSpend(c, kind, { key });
    if (r.error) return { status: 'unreadable', spent: null, effective: null, error: r.error, retryAfter: r.retryAfter };
    const add = Math.max(0, Number(extra) || 0);
    const effective = roundUsd(r.spent + r.reserved + add);
    const base = { spent: r.spent, own: r.own, effective, reserved: r.reserved };
    if (nowMs < w.sinceMs) return { ...base, status: 'not open', retryAfter: Math.max(1, Math.ceil((w.sinceMs - nowMs) / 1000)) };
    if (nowMs >= w.untilMs) return { ...base, status: 'closed', retryAfter: 3600 };
    const settled = roundUsd(r.spent + r.reserved);
    const over = add > 0
      ? Math.round(effective * 1e9) > Math.round(c.cap * 1e9)
      : Math.round(settled * 1e9) >= Math.round(c.cap * 1e9);
    if (over) return { ...base, status: 'spent', retryAfter: 3600 };
    return { ...base, status: 'open' };
  }

  _dailySidecarFile() {
    return path.join(path.dirname(this.file), `.${path.basename(this.file)}.daily`);
  }

  _sourceQuotaSidecarFile() {
    return path.join(path.dirname(this.file), `.${path.basename(this.file)}.source-quota`);
  }

  /** Every stored source row, each with the day it counts (`dayKey`); the caller drops past ones. */
  sourceQuotaSnapshot() {
    try {
      const snapshot = JSON.parse(fs.readFileSync(this._sourceQuotaSidecarFile(), 'utf8'));
      if (Array.isArray(snapshot.sources)) {
        return new Map(snapshot.sources
          .filter((row) => Array.isArray(row) && typeof row[0] === 'string' && row[1] && typeof row[1] === 'object')
          .map(([id, row]) => [id, { day: snapshot.day, ...row }])); // a row of an older file has no day of its own
      }
    } catch {}
    return new Map();
  }

  /** Store operational counters separately so they never become billable or historical usage rows. */
  async writeSourceQuotaSnapshot(day, sources) {
    const file = this._sourceQuotaSidecarFile();
    const tmp = `${file}.${crypto.randomUUID()}.tmp`;
    const snapshot = redactSecrets(JSON.stringify({ day, sources: [...sources] })) + '\n';
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await fs.promises.writeFile(tmp, snapshot, { mode: FILE_MODE, flag: 'wx' });
      await fs.promises.rename(tmp, file);
    } catch (err) {
      await fs.promises.unlink(tmp).catch(() => {});
      throw err;
    }
  }

  sourceDailySummary(catalogue) {
    const now = this._nowDate().getTime();
    const snapshot = this.sourceQuotaSnapshot();
    const meter = (used, limit) => limit > 0 ? { used, limit, percent: used * 100 / limit } : null;
    const requestSeeds = {}; // by day boundary, as the next
    const tokenSeeds = {};
    const rows = [];
    for (const [adapter, { source, limits, limitsSource, dayBoundary }] of catalogue) {
      const { requestsPerDay, tokensPerDay } = limits;
      if (!requestsPerDay && !tokensPerDay) continue;
      const stored = snapshot.get(adapter);
      const counts = stored?.day === dayKey(now, dayBoundary) ? stored : null;
      // Before its first use, the limiter would seed both counters from today's usage rows.
      const requestSeed = requestsPerDay && counts?.requests == null ? (requestSeeds[dayBoundary] ??= this.dayRequestsByAdapter(dayBoundary)) : null;
      const tokenSeed = tokensPerDay && counts?.tokens == null ? (tokenSeeds[dayBoundary] ??= this.dayTokensByAdapter(dayBoundary)) : null;
      const seeded = (seed) => (Object.hasOwn(seed ?? {}, adapter) ? seed[adapter] : 0);
      const requests = meter(counts?.requests ?? seeded(requestSeed), requestsPerDay);
      const tokens = meter(counts?.tokens ?? seeded(tokenSeed), tokensPerDay);
      const day = dayOf(now, dayBoundary);
      const resetsAt = new Date(nextMidnight(now, dayBoundary)).toISOString();
      rows.push({ source, adapter, day, ...(dayBoundary === 'utc' ? { dayBoundary } : {}), resetsAt, ...(limitsSource ? { limitsSource } : {}), ...(requests ? { requests } : {}), ...(tokens ? { tokens } : {}) });
    }
    return rows;
  }

  _readDailySidecar(day = null) {
    const p = this._dailySidecarFile();
    try {
      if (!fs.existsSync(p)) return null;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return null;
      if (day !== null && parsed.day !== day) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  _writeDailySidecar(state) {
    const p = this._dailySidecarFile();
    try {
      const fd = openPrivateLog(p);
      try {
        const payload = JSON.stringify({
          day: state.day,
          utcDay: state.utcDay,
          counts: Object.fromEntries(state.counts),
          refused: Object.fromEntries(state.refused),
          unloggedFailures: Object.fromEntries(state.unloggedFailures),
          labels: Object.fromEntries(state.labels),
          events: this._unloggedEvents,
        }) + '\n';
        fs.ftruncateSync(fd, 0);
        fs.writeSync(fd, payload, 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
  }

  _recordUnloggedEvent({ ts, key, label = null, tag = null, client = null, status = 'limited', count = 1 }) {
    const n = Math.max(1, Number(count) || 1);
    const k = capDim(key);
    const lbl = capDim(label);
    const tg = capDim(tag);
    const cl = capDim(client);
    const hour = typeof ts === 'string' ? ts.slice(0, 13) : '';
    let target = null;
    const last = this._unloggedEvents.length ? this._unloggedEvents[this._unloggedEvents.length - 1] : null;
    if (
      last &&
      last.key === k &&
      (last.label ?? null) === (lbl ?? null) &&
      (last.tag ?? null) === (tg ?? null) &&
      (last.client ?? null) === (cl ?? null) &&
      last.status === status &&
      (last.ts === ts || (this._unloggedEvents.length >= MAX_UNLOGGED_EVENTS && typeof last.ts === 'string' && last.ts.slice(0, 13) === hour))
    ) {
      target = last;
      target.count += n;
    } else if (this._unloggedEvents.length >= MAX_UNLOGGED_EVENTS) {
      target = this._unloggedEvents.find(
        (ev) =>
          typeof ev.ts === 'string' &&
          ev.ts.slice(0, 13) === hour &&
          ev.key === k &&
          (ev.label ?? null) === (lbl ?? null) &&
          (ev.tag ?? null) === (tg ?? null) &&
          (ev.client ?? null) === (cl ?? null) &&
          ev.status === status,
      );
      if (target) {
        target.count += n;
      }
    }
    if (!target) {
      if (this._unloggedEvents.length >= MAX_UNLOGGED_EVENTS) {
        this._unloggedEvents.shift();
      }
      target = {
        id: `${ts}|${k}|${status}|${this._unloggedEvents.length}`,
        ts,
        key: k,
        ...(lbl ? { label: lbl } : {}),
        adapter: null,
        model: null,
        account: null,
        ...(tg ? { tag: tg } : {}),
        ...(cl ? { client: cl } : {}),
        status,
        ms: 0,
        count: n,
      };
      Object.defineProperty(target, '_appliedCount', { value: 0, writable: true, enumerable: false, configurable: true });
      this._unloggedEvents.push(target);
    }
    if (this._dayAggregates) {
      this._addRowToDayAggregates(target, n);
      target._appliedCount = (target._appliedCount || 0) + n;
    }
  }

  _syncSidecarUnloggedEvents(sidecar = null) {
    const parsed = sidecar || this._readDailySidecar(null);
    if (parsed && Array.isArray(parsed.events)) {
      for (const raw of parsed.events) {
        if (!raw || typeof raw !== 'object' || typeof raw.ts !== 'string' || typeof raw.key !== 'string') continue;
        const count = Math.max(1, Number(raw.count) || 1);
        const existing = raw.id ? this._unloggedEvents.find((e) => e.id === raw.id) : null;
        if (existing) {
          if (count > existing.count) existing.count = count;
        } else {
          if (this._unloggedEvents.length >= MAX_UNLOGGED_EVENTS) this._unloggedEvents.shift();
          const clone = { ...raw, count };
          Object.defineProperty(clone, '_appliedCount', { value: 0, writable: true, enumerable: false, configurable: true });
          this._unloggedEvents.push(clone);
        }
      }
    }
    if (this._dayAggregates) {
      for (const ev of this._unloggedEvents) {
        const delta = (ev.count || 0) - (ev._appliedCount || 0);
        if (delta > 0) {
          this._addRowToDayAggregates(ev, delta);
          ev._appliedCount = ev.count;
        }
      }
    }
  }

  /**
   * Record a key's live daily request and refusal counts from `DailyQuota` as they happen
   * (including the 2nd..Nth refusal of the day that leaves no JSONL row, and admitted requests
   * before their body is read), so `/status`, `/v1/keysmith/usage`, and `keysmith usage` show
   * the same numbers everywhere.
   */
  noteDaily(fp, todayCounts, now = null, { label = null, client = null, tag = null, extraRefusal = null } = {}) {
    if (!fp || !todayCounts) return;
    const nowMs = now != null ? (now instanceof Date ? now.getTime() : Number(now)) : this._nowDate().getTime();
    const state = this._ensureDailyState(nowMs);
    state.fromQuota = true;
    if (typeof label === 'string' && label) state.labels.set(fp, label);
    const reqs = Number(todayCounts.requests) || 0;
    const refs = Number(todayCounts.refused) || 0;
    const prevRefs = state.refused.get(fp) || 0;
    state.counts.set(fp, Math.max(state.counts.get(fp) || 0, reqs));
    state.refused.set(fp, Math.max(prevRefs, refs));
    let deltaRefused = 0;
    if (extraRefusal === true) {
      deltaRefused = Math.max(1, refs - prevRefs);
    } else if (extraRefusal === null) {
      const accounted = (state.rowRefused.get(fp) || 0) + (state.extraRefusedByFp.get(fp) || 0);
      deltaRefused = Math.max(0, refs - accounted);
    }
    if (deltaRefused > 0) {
      state.extraRefusedByFp.set(fp, (state.extraRefusedByFp.get(fp) || 0) + deltaRefused);
      this._recordUnloggedEvent({
        ts: new Date(nowMs).toISOString(),
        key: `fp:${fp}`,
        label: label || state.labels.get(fp) || null,
        tag,
        client,
        status: 'limited',
        count: deltaRefused,
      });
    }
    this._writeDailySidecar(state);
  }

  /** Decrement a key's live daily request count when a post-meter check (e.g. concurrent key budget) refuses it. */
  unnoteDaily(fp, now = null) {
    if (!fp) return;
    const nowMs = now != null ? (now instanceof Date ? now.getTime() : Number(now)) : this._nowDate().getTime();
    const state = this._ensureDailyState(nowMs);
    const cur = state.counts.get(fp) || 0;
    if (cur > 0) state.counts.set(fp, cur - 1);
    this._writeDailySidecar(state);
  }

  /**
   * Record an admitted metered request that failed before `track()` could write a JSONL row
   * (e.g. a malformed JSON body or invalid query parameter), so `groups` and `daily` report
   * the same count.
   */
  noteUnloggedFailure(fp, now = null, { label = null, client = null, tag = null } = {}) {
    if (!fp) return;
    const nowMs = now != null ? (now instanceof Date ? now.getTime() : Number(now)) : this._nowDate().getTime();
    const state = this._ensureDailyState(nowMs);
    if (typeof label === 'string' && label) state.labels.set(fp, label);
    state.unloggedFailures.set(fp, (state.unloggedFailures.get(fp) || 0) + 1);
    this._recordUnloggedEvent({
      ts: new Date(nowMs).toISOString(),
      key: `fp:${fp}`,
      label: label || state.labels.get(fp) || null,
      tag,
      client,
      status: 'error',
      count: 1,
    });
    this._writeDailySidecar(state);
  }

  _ensureDailyState(nowMs) {
    const day = dayOf(nowMs);
    const utcDay = new Date(nowMs).toISOString().slice(0, 10);
    if (!this._dailyState || this._dailyState.day !== day) {
      const state = {
        day,
        utcDay,
        startMs: startOfDay(nowMs),
        counts: new Map(),
        refused: new Map(),
        rowCounts: new Map(),
        rowRefused: new Map(),
        tokens: new Map(),
        tokensEstimated: new Set(),
        extraRefusedByFp: new Map(),
        unloggedFailures: new Map(),
        labels: new Map(),
        fromQuota: false,
      };
      for (const row of this.rowsSince(state.startMs)) {
        this._addRowToDailyState(state, row);
      }
      this._dailyState = state;
    } else {
      this._dailyState.utcDay = utcDay;
    }
    const sidecar = this._readDailySidecar(day);
    if (sidecar) {
      this._dailyState.fromQuota = true;
      if (sidecar.counts && typeof sidecar.counts === 'object') {
        for (const [fp, n] of Object.entries(sidecar.counts)) {
          if (typeof n === 'number' && Number.isFinite(n)) {
            this._dailyState.counts.set(fp, Math.max(this._dailyState.counts.get(fp) || 0, n));
          }
        }
      }
      if (sidecar.refused && typeof sidecar.refused === 'object') {
        for (const [fp, n] of Object.entries(sidecar.refused)) {
          if (typeof n === 'number' && Number.isFinite(n)) {
            this._dailyState.refused.set(fp, Math.max(this._dailyState.refused.get(fp) || 0, n));
          }
        }
      }
      if (sidecar.unloggedFailures && typeof sidecar.unloggedFailures === 'object') {
        for (const [fp, n] of Object.entries(sidecar.unloggedFailures)) {
          if (typeof n === 'number' && Number.isFinite(n)) {
            this._dailyState.unloggedFailures.set(fp, Math.max(this._dailyState.unloggedFailures.get(fp) || 0, n));
          }
        }
      }
      if (sidecar.labels && typeof sidecar.labels === 'object') {
        for (const [fp, lbl] of Object.entries(sidecar.labels)) {
          if (typeof lbl === 'string' && lbl && !this._dailyState.labels.has(fp)) {
            this._dailyState.labels.set(fp, lbl);
          }
        }
      }
      this._syncSidecarUnloggedEvents(sidecar);
    }
    return this._dailyState;
  }

  _addRowToDailyState(state, row) {
    if (!state || typeof row?.key !== 'string' || !row.key.startsWith('fp:')) return;
    const t = Date.parse(row.ts || '');
    if (Number.isFinite(t) && t < state.startMs) return;
    const fp = row.key.slice(3);
    if (typeof row.label === 'string' && row.label) state.labels.set(fp, row.label);
    if (row.status === 'limited') {
      state.rowRefused.set(fp, (state.rowRefused.get(fp) || 0) + 1);
      if (!state.fromQuota) state.refused.set(fp, (state.refused.get(fp) || 0) + 1);
    } else {
      state.rowCounts.set(fp, (state.rowCounts.get(fp) || 0) + 1);
      const r = rowTokens(row);
      state.tokens.set(fp, (state.tokens.get(fp) || 0) + r.tokens);
      if (r.estimated) state.tokensEstimated.add(fp);
      if (!state.fromQuota) state.counts.set(fp, (state.counts.get(fp) || 0) + 1);
    }
  }

  _noteFileTimestamp(file, rowMs, st = null) {
    if (!Number.isFinite(rowMs)) return;
    const stat = st || safeStat(file);
    if (!stat) return;
    const prev = this._fileRanges.get(file);
    if (prev && prev.ino === stat.ino) {
      prev.size = stat.size;
      prev.firstMs = prev.firstMs == null ? rowMs : Math.min(prev.firstMs, rowMs);
      prev.lastMs = prev.lastMs == null ? rowMs : Math.max(prev.lastMs, rowMs);
    } else {
      this._fileRanges.set(file, { ino: stat.ino, size: stat.size, firstMs: rowMs, lastMs: rowMs });
    }
  }

  /**
   * Record one run that happened outside keysmith (a CLI or tool the owner drove by hand), as a
   * single appended line. Returns { written, reason, failed }: `failed` when the row could not be
   * appended, so the caller can keep the run elsewhere. With `id`, the same id is written once
   * (a lock file serialises two writers); a changed `accepted` on a known id adds an `amends` row.
   */
  recordExternal(entry = {}) {
    const source = clip(String(entry.source ?? ''));
    if (!source) throw new Error('usage record: --source is required');
    const row = { ts: typeof entry.ts === 'string' && entry.ts ? entry.ts : this._nowDate().toISOString(), face: 'external', adapter: source, source, status: 'ok' };
    for (const k of ['model', 'tag', 'id']) if (entry[k] !== undefined && entry[k] !== null && entry[k] !== '') row[k] = clip(String(entry[k]));
    const req = num(entry.requests);
    row.requests = req && req > 0 ? Math.floor(req) : 1;
    const credits = num(entry.credits);
    if (credits !== null) row.credits = credits;
    row.usage = usageOf({ input: num(entry.input) ?? 0, output: num(entry.output) ?? 0 });
    const ms = num(entry.ms);
    if (ms !== null) row.ms = ms;
    const hasAccepted = entry.accepted !== undefined && entry.accepted !== null && entry.accepted !== '';
    if (hasAccepted) row.accepted = entry.accepted === true || entry.accepted === 'true' || entry.accepted === '1' || entry.accepted === 1;
    const append = (r, extra) => (this.record(r, { requireWrite: true }) ? { written: true, ...extra } : { written: false, failed: true, reason: 'not written' });
    if (!row.id) return append(row);
    const lock = path.join(path.dirname(this.file), 'usage-record.lock');
    const release = acquireLock(lock);
    try {
      const prior = this._externalRowsWithId(row.id, utcMonth(row.ts));
      if (prior.length) {
        const last = [...prior].reverse().find((r) => r.accepted !== undefined);
        if (hasAccepted && (!last || last.accepted !== row.accepted)) {
          return append({ ts: row.ts, face: 'external', adapter: source, source, id: row.id, requests: 1, status: 'ok', amends: true, accepted: row.accepted, usage: zeroUsage() }, { amended: true });
        }
        return { written: false, reason: 'already recorded' };
      }
      return append(row);
    } finally {
      release();
    }
  }

  _externalRowsWithId(id, month) {
    const needle = JSON.stringify(id);
    const out = [];
    for (const f of new Set([this.monthFile(month), this.file])) {
      let text;
      try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.includes(needle) || !line.includes('"external"')) continue;
        try { const r = JSON.parse(line); if (r.face === 'external' && r.id === id) out.push(r); } catch {}
      }
    }
    return out;
  }

  /**
   * This UTC month's tokens per source: every counted row split by the source of each leg
   * (sourceTokens), the same rule the live funnel counts by, so a restart seeds the same
   * numbers. Rows without a known count add their estimate.
   */
  monthTokensByAdapter() {
    return this._totalsSince('tokens', Date.parse(`${utcMonth(this._nowDate())}-01T00:00:00.000Z`), addSourceTokens);
  }

  /** Today's tokens per source, as `monthTokensByAdapter` counts the month; `boundary`: `local` or `utc` day. */
  dayTokensByAdapter(boundary = 'local') {
    return this._totalsSince('tokens', startOfDay(this._nowDate().getTime(), boundary), addSourceTokens);
  }

  /**
   * Today's requests per source that its catalogue limits let through: the `requests` that each leg wrote down. A leg
   * of an older row has none: one that was asked (`passedLimits`) counts once and with its retries. The `requests` of
   * an external run are not keysmith's, and those of a batch are lines of its file, which the limits never see.
   */
  dayRequestsByAdapter(boundary = 'local') {
    return this._totalsSince('requests', startOfDay(this._nowDate().getTime(), boundary), addSourceRequests);
  }

  /**
   * The sums `add(totals, row)` makes of every row since `since`, by source. One walk of the log answers for all
   * sources: the catalogue asks once per source, and a walk for each held the gateway after a start. The sums are
   * kept while the files they came from are the same ones; what was appended since is read and added, and anything
   * else (a file replaced, rewritten, shortened, new or gone, a failed read) means a new walk.
   */
  _totalsSince(what, since, add) {
    const id = `${what}:${since}`;
    let kept = this._sourceTotals.get(id);
    this._sourceTotals.delete(id);
    if (!kept || !this._catchUp(kept, since, add)) {
      const totals = {};
      kept = { totals, files: this._walkSince(since, (row) => add(totals, row)) };
    }
    if (kept.files) this._sourceTotals.set(id, kept);
    // The month's tokens, and the tokens and requests of a local and of a UTC day; older periods go first.
    while (this._sourceTotals.size > 5) this._sourceTotals.delete(this._sourceTotals.keys().next().value);
    return { ...kept.totals };
  }

  /** Add to `kept` the rows its files got since they were read; false when that does not make it whole. */
  _catchUp({ totals, files }, since, add) {
    let known = 0;
    for (const f of this.files()) {
      const st = safeStat(f);
      const read = files.get(f);
      if (!read && (!st || st.isDirectory() || st.size === 0)) continue;
      if (!read || st?.ino !== read.ino || st.size < read.size) return false;
      known++;
      if (st.size === read.size) {
        if (st.mtimeMs !== read.mtimeMs) return false;
        continue;
      }
      if (!read.whole) return false; // its last line was still being written
      let ended = false;
      const more = forEachLine(f, (line) => {
        const { row, end } = rowSince(line, since);
        if (row) add(totals, row);
        ended = end;
        return !end;
      }, { startOffset: read.size });
      // A row that ends a walk hides those before it: only a new walk leaves them out.
      if (ended || !more.ok || more.ino !== read.ino) return false;
      files.set(f, more);
    }
    return known === files.size;
  }

  /** Read settled row IDs without assuming that retries append in timestamp order. */
  batchUsageIds(tag, month) {
    const ids = new Set();
    const needle = JSON.stringify(tag);
    for (const file of new Set([this.monthFile(month), this.file])) {
      const read = forEachLine(file, (line) => {
        if (!line.includes(needle)) return;
        try {
          const row = JSON.parse(line);
          if (row?.batch === true && row.tag === tag) ids.add(row.id);
        } catch {}
      });
      if (!read.ok && !read.missing) return null;
    }
    return ids;
  }

  /**
   * The row to store for an entry. Its legs (`_legs`) are settled by the contract, and so is one leg's report that
   * holds more than the counts a row stores (a reason, a bare total, the provider's own cost). A settled row (`own`)
   * stays as it is.
   */
  _settled(entry) {
    const { _leg, ...row } = entry ?? {};
    Object.assign(row, sentModel(row, _leg));
    const failed = row._legs?.failed;
    const isFailed = (leg) => Array.isArray(failed) && failed.some((f) => f === leg || (f && f === leg.usage)); // a leg, or its bare usage
    const meta = (leg) => (isFailed(leg) ? null : _leg); // `_leg` describes the final leg alone
    const price = (leg, usage) => computeCost({
      usage,
      adapter: leg.adapter ?? splitTargetModel(leg.target).adapter,
      model: leg.target ?? leg.model,
      upstreamModel: leg.upstreamModel ?? (meta(leg)?.upstreamModel || meta(leg)?.model || null),
      kind: leg.kind,
      costBasis: leg.costBasis ?? (meta(leg)?.costBasis || null),
      pricing: this.pricing,
    });
    if (row._legs !== undefined) return settleRow(row, { price }); // `_legs` that is no object is an unread row
    if (row.own) return row;
    // A provider's own words: cut and redacted as the contract does it.
    if (row.usageReason) row.usageReason = unknownUsage(String(row.usageReason)).reason;
    const said = row.usageReason && row.usage ? mergeReports(row.usage, unknownUsage(row.usageReason)) : usageOf(row.usage);
    if (said && ['reason', 'unsplit', 'cacheInclusive', 'costUsd', 'costUsdMin'].some((k) => said[k] !== undefined)) {
      return settleRow({ ...row, _legs: { own: { usage: said } } }, { price: (leg, usage) => row.cost || price(leg, usage) });
    }
    const unknown = isEntryUnknown(row);
    if (unknown) row.usage = null;
    if (!row.cost && (row.kind || row.adapter || row.model)) {
      row.cost = row.usageReason ? computeCost({ usage: null, reason: row.usageReason }) : price(row, unknown ? null : row.usage ?? zeroUsage());
    }
    return row;
  }

  record(entry, { requireWrite = false } = {}) {
    try {
      const ts = typeof entry?.ts === 'string' && entry.ts ? entry.ts : this._nowDate().toISOString();
      const month = utcMonth(ts);
      const withCost = this._settled(entry);
      const clean = redactDeep({ ts, ...withCost });
      const line = redactSecrets(JSON.stringify(clean)) + '\n';

      // The append can fail after the request has already succeeded. Spend still
      // moves in memory; file offsets move only when this write produced a stat.
      let targetFile = this.file;
      let st = null;
      let writeError = null;
      try {
        const curMonth = this._detectFileMonth();
        if (!curMonth) {
          this._currentMonth = month;
          if (!this._spendState) this._spendState = this._emptySpendState(month);
        } else if (month > curMonth) {
          this._rollover(curMonth, month);
        } else if (month < curMonth) {
          targetFile = this.monthFile(month);
        }

        const fd = openPrivateLog(targetFile);
        try {
          fs.writeSync(fd, line);
          try { st = fs.fstatSync(fd); } catch {}
        } finally {
          fs.closeSync(fd);
        }
      } catch (err) {
        writeError = err;
        st = null;
      }

      if (writeError) {
        if (requireWrite) return false;
        warnUsageLogNotWritten(writeError);
      }

      const rowMs = Date.parse(ts);
      if (st) this._noteFileTimestamp(targetFile, rowMs, st);

      if (this._spendState && this._spendState.month === month && !this._spendState.readError) {
        this._addRowToSpendState(this._spendState, clean);
      } else if (this._pastSpend.has(month) && !this._pastSpend.get(month).readError) {
        this._addRowToSpendState(this._pastSpend.get(month), clean);
      }
      if (this._dailyState && Number.isFinite(rowMs) && dayOf(rowMs) === this._dailyState.day) {
        this._addRowToDailyState(this._dailyState, clean);
      }
      if (this._dayAggregates) {
        this._addRowToDayAggregates(clean);
        if (st) this._dayFiles.set(targetFile, { ino: st.ino, offset: st.size });
      }
      if (this._tailRing) {
        this._pushTailRing(clean, Buffer.byteLength(line, 'utf8'));
        if (st && targetFile === this.file) {
          this._tailFile = { file: this.file, ino: st.ino, offset: st.size };
        }
      }
      if (requireWrite) return true;
    } catch {
      // Usage logging must never break a completion.
      if (requireWrite) return false;
    }
  }

  /**
   * Every log file across all recorded months, oldest month first, ending with `this.file`.
   */
  files() {
    const dir = path.dirname(this.file);
    const base = path.basename(this.file);
    const ext = path.extname(base);
    const stem = ext ? base.slice(0, -ext.length) : base;
    if (!fs.existsSync(dir)) return fs.existsSync(this.file) ? [this.file] : [];
    const monthly = [];
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return fs.existsSync(this.file) ? [this.file] : [];
    }
    const dotPrefix = `${base}.`;
    const dashRe = new RegExp(`^${stem.replace(/[.+?^${}()|[\]\\]/g, '\\$&')}[.-](\\d{4}-(?:0[1-9]|1[0-2]))${ext.replace(/[.+?^${}()|[\]\\]/g, '\\$&')}$`);
    for (const name of names) {
      if (name === base || name.startsWith('.')) continue;
      let m = null;
      if (name.startsWith(dotPrefix)) {
        const suffix = name.slice(dotPrefix.length);
        if (MONTH_RE.test(suffix)) m = suffix;
      } else {
        const match = name.match(dashRe);
        if (match) m = match[1];
      }
      if (m) monthly.push({ month: m, file: path.join(dir, name) });
    }
    monthly.sort((a, b) => a.month.localeCompare(b.month) || a.file.localeCompare(b.file));
    const result = monthly.map((x) => x.file);
    if (fs.existsSync(this.file)) result.push(this.file);
    return result;
  }

  /**
   * First and last row timestamp (`firstMs`, `lastMs`) of `file`, learned once from the file's
   * head and tail (one 64 KiB chunk each) and cached in memory by `(ino, size)`. Never trusts the
   * file's name for its time range, so an upgraded single-file log that rolled over with several
   * months inside it is still chosen for every month it holds.
   */
  _fileRange(file) {
    const st = safeStat(file);
    if (!st || st.isDirectory() || st.size === 0) {
      return { ino: st?.ino || 0, size: 0, firstMs: null, lastMs: null };
    }
    const cached = this._fileRanges.get(file);
    if (cached && cached.ino === st.ino && cached.size === st.size) {
      return cached;
    }
    let firstMs = cached && cached.ino === st.ino && cached.size <= st.size ? cached.firstMs : null;
    let lastMs = null;
    if (firstMs == null) {
      forEachLine(file, (line) => {
        try {
          const t = Date.parse(JSON.parse(line)?.ts || '');
          if (Number.isFinite(t)) {
            firstMs = t;
            return false;
          }
        } catch {}
        return true;
      });
    }
    readLinesReverse(file, (line) => {
      try {
        const t = Date.parse(JSON.parse(line)?.ts || '');
        if (Number.isFinite(t)) {
          lastMs = t;
          return false;
        }
      } catch {}
      return true;
    });
    if (firstMs != null && lastMs != null && firstMs > lastMs) {
      const tmp = firstMs;
      firstMs = lastMs;
      lastMs = tmp;
    }
    const entry = { ino: st.ino, size: st.size, firstMs, lastMs };
    this._fileRanges.set(file, entry);
    return entry;
  }

  /**
   * Read the whole log across every calendar month, in chronological order (streamed line by line).
   */
  readAll(filter = null) {
    const out = [];
    for (const f of this.files()) {
      forEachLine(
        f,
        (line) => {
          try {
            const e = JSON.parse(line);
            if (!filter || filter(e)) out.push(e);
          } catch {}
        },
        { onError: (err, file) => this._logReadError(err, file) },
      );
    }
    out.sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')));
    return out;
  }

  _pushTailRing(e, rawBytes = null) {
    if (!this._tailRing) return;
    const bytes = rawBytes != null ? rawBytes : Buffer.byteLength(JSON.stringify(e), 'utf8') + 1;
    Object.defineProperty(e, '_bytes', { value: bytes, enumerable: false, configurable: true });
    this._tailRing.push(e);
    this._tailRingBytes += bytes;
    while (this._tailRing.length > TAIL_RING_MAX || (this._tailRingBytes > TAIL_RING_MAX_BYTES && this._tailRing.length > 1)) {
      const removed = this._tailRing.shift();
      this._tailRingBytes = Math.max(0, this._tailRingBytes - (removed?._bytes || 0));
    }
  }

  _ensureTailRing() {
    if (!this._tailRing) {
      const allFiles = this.files();
      const newestFirst = [];
      let totalBytes = 0;
      for (let i = allFiles.length - 1; i >= 0 && newestFirst.length < TAIL_RING_MAX && totalBytes < TAIL_RING_MAX_BYTES; i--) {
        readLinesReverse(
          allFiles[i],
          (line) => {
            try {
              const e = JSON.parse(line);
              if (e && typeof e === 'object' && !Array.isArray(e)) {
                const bytes = Buffer.byteLength(line, 'utf8') + 1;
                if (newestFirst.length > 0 && totalBytes + bytes > TAIL_RING_MAX_BYTES) return false;
                Object.defineProperty(e, '_bytes', { value: bytes, enumerable: false, configurable: true });
                newestFirst.push(e);
                totalBytes += bytes;
                if (newestFirst.length >= TAIL_RING_MAX || totalBytes >= TAIL_RING_MAX_BYTES) return false;
              }
            } catch {}
            return true;
          },
          { onError: (err, f) => this._logReadError(err, f) },
        );
      }
      this._tailRing = newestFirst.reverse();
      this._tailRingBytes = totalBytes;
      const st = safeStat(this.file);
      this._tailFile = st && !st.isDirectory() ? { file: this.file, ino: st.ino, offset: st.size } : null;
      return this._tailRing;
    }

    const st = safeStat(this.file);
    if (st && !st.isDirectory()) {
      const prev = this._tailFile;
      if (!prev || prev.ino !== st.ino || st.size > prev.offset) {
        const startOffset = prev && prev.ino === st.ino && st.size >= prev.offset ? prev.offset : 0;
        const res = forEachLine(
          this.file,
          (line) => {
            try {
              const e = JSON.parse(line);
              if (e && typeof e === 'object' && !Array.isArray(e)) {
                this._pushTailRing(e, Buffer.byteLength(line, 'utf8') + 1);
              }
            } catch {}
          },
          { startOffset, onError: (err, f) => this._logReadError(err, f) },
        );
        if (res.ok && !res.missing) {
          this._tailFile = { file: this.file, ino: res.ino, offset: res.size };
        }
      }
    }
    return this._tailRing;
  }

  /**
   * Last `n` matching entries from the bounded in-memory ring (`TAIL_RING_MAX` = 2,000), newest
   * first, filled lazily once on first use and updated as each line is written.
   */
  tail(n = TAIL_RING_MAX, filter = null) {
    const limit = Math.max(0, Math.min(Number(n) || 0, TAIL_RING_MAX));
    if (!limit) return [];
    const ring = this._ensureTailRing();
    const out = [];
    for (let i = ring.length - 1; i >= 0 && out.length < limit; i--) {
      const e = ring[i];
      if (!filter || filter(e)) {
        out.push(e);
      }
    }
    return out;
  }

  /**
   * Every row whose time is at or after `since` (ms), in the order written — what the daily caps rebuild
   * their counts from at start (quota.js). Walks each file backwards in 64 KiB chunks. One older row does
   * not end that: a row can be written late, with an earlier `ts`, behind rows of today. The gateway stamps
   * its own rows as it writes them, so one of those from more than 24 hours before `since` ends it. A row of
   * an external run or a batch never does, since its `ts` can be of any day; nor is a file passed by for the
   * time of its last row, which can be such a one.
   */
  rowsSince(since) {
    const rows = [];
    this._walkSince(since, (row) => rows.push(row));
    return rows.reverse();
  }

  /** rowsSince's walk, newest row first, without keeping the rows. What was read of each file, or null when one could not be. */
  _walkSince(since, onRow) {
    const files = new Map();
    let failed = false;
    for (const f of this.files().reverse()) {
      if (this._fileRange(f).size === 0) continue;
      const read = readLinesReverse(
        f,
        (line) => {
          const { row, end } = rowSince(line, since);
          if (row) onRow(row);
          return !end;
        },
        { onError: (err, file) => this._logReadError(err, file) },
      );
      if (read.ok && !read.missing) files.set(f, read);
      else failed = true;
    }
    return failed ? null : files;
  }

  /**
   * Recorded metered spend (USD) in a UTC calendar month (`YYYY-MM`) for an adapter, an
   * account, or either (`target`), read from the in-memory month state.
   */
  spendFor({ adapter = null, account = null, target = null, key = null, month = null } = {}) {
    const m = month || utcMonth(this._nowDate());
    const state = this._ensureSpendMonth(m);
    if (state.readError) return Number.POSITIVE_INFINITY;
    if (key) {
      if (adapter) return state.byKeyAdapter.get(key)?.get(adapter) || 0;
      if (account) return state.byKeyAccount.get(key)?.get(account) || 0;
      if (target) {
        return roundUsd((state.byKeyAdapter.get(key)?.get(target) || 0) + (state.byKeyAccount.get(key)?.get(target) || 0));
      }
      return state.byKey.get(key) || 0;
    }
    if (adapter) return state.byAdapter.get(adapter) || 0;
    if (account) return state.byAccount.get(account) || 0;
    if (target) return roundUsd((state.byAdapter.get(target) || 0) + (state.byAccount.get(target) || 0));
    let total = 0;
    for (const v of state.byAdapter.values()) total += v;
    return roundUsd(total);
  }

  /**
   * Check whether `adapter` (`{ id, account }`) has reached any configured monthly spend cap
   * in `spendCfg`. Reads the in-memory month spend; fails closed when the month's log is unreadable.
   */
  checkSpendCap(spendCfg, adapter, { adaptersCfg = null, month = null, extraUsd = 0, extraUsdFor = null } = {}) {
    if (!spendCfg || !adapter) return null;
    const caps = parseSpendCaps(spendCfg, adaptersCfg);
    if (!caps.length) return null;
    const m = month || utcMonth(this._nowDate());
    const resetAt = nextMonthStartUtc(m);
    const adapterId = adapter.id || adapter.adapter || null;
    const account = adapter.account || null;
    const state = this._ensureSpendMonth(m);
    const extraFor = (kind, target, window) => {
      if (typeof extraUsdFor === 'function') return Math.max(0, Number(extraUsdFor(kind, target, window)) || 0);
      if (extraUsdFor && (extraUsdFor.kind !== kind || extraUsdFor.target !== target)) return 0;
      return Math.max(0, Number(extraUsd) || 0);
    };

    for (const c of caps) {
      const kind = capKindFor(c, adapterId, account);
      if (!kind) continue;
      const extra = extraFor(kind, c.target, c.window || null);
      if (c.window) {
        const w = this._windowCapStatus(c, kind, { extra });
        if (w.status === 'open') continue;
        return {
          kind,
          target: c.target,
          cap: c.cap,
          spent: w.effective,
          ...(extra > 0 ? { extra } : {}),
          window: windowOf(c),
          windowStatus: w.status,
          ...(w.error ? { error: w.error } : {}),
          retryAfter: w.retryAfter,
          month: null,
          resetAt: null,
        };
      }
      if (state.readError) {
        return {
          kind,
          target: c.target,
          cap: c.cap,
          spent: null,
          error: state.readError,
          retryAfter: Math.max(1, Math.ceil(SPEND_RETRY_BACKOFF_MS / 1000)),
          month: m,
          resetAt,
        };
      }
      const spent =
        kind === 'adapter'
          ? state.byAdapter.get(c.target) || 0
          : kind === 'account'
            ? state.byAccount.get(c.target) || 0
            : roundUsd((state.byAdapter.get(c.target) || 0) + (state.byAccount.get(c.target) || 0));
      const reserved =
        kind === 'adapter'
          ? state.reservedByAdapter.get(c.target) || 0
          : kind === 'account'
            ? state.reservedByAccount.get(c.target) || 0
            : roundUsd((state.reservedByAdapter.get(c.target) || 0) + (state.reservedByAccount.get(c.target) || 0));
      const effective = roundUsd(spent + reserved);
      // A job that fits exactly is not over: only an excess refuses. Without `extra` the
      // request is refused as soon as the log's spend reaches the cap.
      const overNow = Math.round(effective * 1e9) >= Math.round(c.cap * 1e9);
      const overWithExtra = extra > 0 && Math.round(roundUsd(effective + extra) * 1e9) > Math.round(c.cap * 1e9);
      if (overNow || overWithExtra) {
        const total = roundUsd(effective + extra);
        return { kind, target: c.target, cap: c.cap, spent: total, ...(extra > 0 ? { extra } : {}), month: m, resetAt };
      }
    }
    return null;
  }

  /**
   * The cap that cannot count this request: `adapter` has an entry in `limits.spend` (monthly,
   * windowed, by adapter or by account), it is paid by the token, its provider does not report
   * each answer's cost, and the model that leaves the gateway has no price in the table. Such a
   * request is written as `unpriced` ($0), so it would never move the spend toward the cap.
   * Returns `{ kind, target }` of the first cap that holds, or null when the request may go on.
   */
  unpricedOnCap(spendCfg, adapter, { adaptersCfg = null, model = null, upstreamModel = null } = {}) {
    if (!spendCfg || !adapter) return null;
    const decision = adapter.kind === 'decision' && adapter.costBasis !== 'subscription';
    // A traycer HTTP source answers on its subscription by default: that is an answer, not a
    // priced row. Only a metered traycer source has a cap that cannot count it.
    const traycer = adapter.kind === 'http' && adapter.wire === 'traycer' && adapter.costBasis !== 'subscription';
    const whole = decision || traycer;
    if (!whole && (adapter.kind !== 'http' || adapter.costBasis === 'subscription' || adapter.reportsCost === true)) return null;
    const adapterId = adapter.id || adapter.adapter || null;
    const account = adapter.account || null;
    let held = null;
    for (const c of parseSpendCaps(spendCfg, adaptersCfg)) {
      const kind = capKindFor(c, adapterId, account);
      if (kind) {
        held = { kind, target: c.target };
        break;
      }
    }
    if (!held) return null;
    if (whole) return { ...held, whole: decision ? 'decision' : 'traycer' };
    // The name that goes upstream decides, never the one the client asked for.
    const sent = String(upstreamModel || model || '');
    return matchPrice(this.pricing, adapterId, sent, { upstreamModel: sent, anyAdapter: false }) ? null : held;
  }

  /**
   * Reserve estimated in-flight metered spend for `adapter` (`{ id, account, kind, costBasis }`)
   * while a request is executing so concurrent requests cannot overshoot `limits.spend`.
   * Returns an idempotent `release()` function to call in `finally`.
   */
  reserveSpend(spendCfg, adapter, { adaptersCfg = null, model = null, upstreamModel = null, inputTokens = 1, outputTokens = 256, month = null } = {}) {
    if (!spendCfg || !adapter) return () => {};
    if (adapter.costBasis === 'subscription') return () => {};
    const caps = parseSpendCaps(spendCfg, adaptersCfg);
    if (!caps.length) return () => {};
    const m = month || utcMonth(this._nowDate());
    const state = this._ensureSpendMonth(m);
    if (state.readError) return () => {};
    const adapterId = adapter.id || adapter.adapter || null;
    const account = adapter.account || null;
    const rates = matchPrice(this.pricing, adapterId, model, { upstreamModel, anyAdapter: false });
    const estIn = Number.isFinite(Number(inputTokens)) && Number(inputTokens) >= 0 ? Math.max(1, Number(inputTokens)) : 1;
    const estOut = Number.isFinite(Number(outputTokens)) && Number(outputTokens) >= 0 ? Number(outputTokens) : 256;
    const est = rates
      ? Math.max(tokensToUsd({ input: estIn, output: estOut }, rates), 1e-6)
      : 0;
    if (!(est > 0)) return () => {};
    if (adapterId) {
      state.reservedByAdapter.set(adapterId, roundUsd((state.reservedByAdapter.get(adapterId) || 0) + est));
    }
    if (account) {
      state.reservedByAccount.set(account, roundUsd((state.reservedByAccount.get(account) || 0) + est));
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (adapterId) {
        const next = roundUsd((state.reservedByAdapter.get(adapterId) || 0) - est);
        if (next > 0) state.reservedByAdapter.set(adapterId, next);
        else state.reservedByAdapter.delete(adapterId);
      }
      if (account) {
        const next = roundUsd((state.reservedByAccount.get(account) || 0) - est);
        if (next > 0) state.reservedByAccount.set(account, next);
        else state.reservedByAccount.delete(account);
      }
    };
  }

  /** Estimate metered USD cost for an adapter call (0 for unpriced or subscription adapters). */
  estimateSpendUsd(adapter, { model = null, upstreamModel = null, inputTokens = 1, outputTokens = 256 } = {}) {
    if (!adapter || adapter.costBasis === 'subscription' || adapter.kind === 'cli') return 0;
    const adapterId = adapter.id || adapter.adapter || null;
    const rates = matchPrice(this.pricing, adapterId, model, { upstreamModel, anyAdapter: false });
    if (!rates) return 0;
    const estIn = Number.isFinite(Number(inputTokens)) && Number(inputTokens) >= 0 ? Math.max(1, Number(inputTokens)) : 1;
    const estOut = Number.isFinite(Number(outputTokens)) && Number(outputTokens) >= 0 ? Number(outputTokens) : 256;
    return Math.max(tokensToUsd({ input: estIn, output: estOut }, rates), 1e-6);
  }

  /**
   * Check whether key `fp` has reached its monthly `usdPerMonth` budget (including in-flight holds).
   * Returns null when allowed, or a refusal descriptor when spent or unreadable.
   */
  checkKeySpendCap(fp, cap, { extraUsd = 0, pendingUsd = 0, month = null, strict = false } = {}) {
    if (!fp || cap == null) return null;
    const key = String(fp).startsWith('fp:') ? String(fp) : `fp:${fp}`;
    const nowMs = this._nowDate().getTime();
    const m = month || utcMonth(nowMs);
    const resetAt = nextMonthStartUtc(m);
    const state = this._ensureSpendMonth(m);
    if (state.readError) {
      return {
        key,
        fp: key.slice(3),
        cap,
        spent: null,
        reserved: 0,
        error: state.readError,
        retryAfter: Math.max(1, Math.ceil(SPEND_RETRY_BACKOFF_MS / 1000)),
        month: m,
        resetAt,
      };
    }
    const spent = state.byKey.get(key) || 0;
    const reserved = roundUsd((this._reservedByKey.get(key) || 0) + pendingUsd);
    const effective = roundUsd(spent + reserved);
    const extra = Number(extraUsd) > 0 ? Number(extraUsd) : 0;
    const overNow = Math.round(effective * 1e9) >= Math.round(cap * 1e9);
    // Requests only count the estimate when it shares the room with another hold (a lone request
    // is answered: its own reservation is not a second one). Batch jobs ask for the strict
    // reading: a job that would not fit next to what is already spent is refused.
    const overWithExtra = extra > 0 && Math.round(roundUsd(effective + extra) * 1e9) > Math.round(cap * 1e9);
    const overWithConcurrent = reserved > 0 && overWithExtra;
    if (overNow || (strict ? overWithExtra : overWithConcurrent)) {
      const retryAfter = Math.max(1, Math.ceil((Date.parse(resetAt) - nowMs) / 1000));
      return { key, fp: key.slice(3), cap, spent, reserved, effective, month: m, resetAt, retryAfter };
    }
    return null;
  }

  /**
   * Reserve estimated in-flight metered spend for key `fp` while a request executes.
   * The charge is recorded at completion, so the hold survives a UTC month rollover.
   * Returns an idempotent `release()` function to call in `finally`.
   */
  reserveKeySpend(fp, estUsd) {
    if (!fp || !(estUsd > 0)) return () => {};
    const key = String(fp).startsWith('fp:') ? String(fp) : `fp:${fp}`;
    const est = roundUsd(estUsd);
    const holds = this._reservedByKey;
    holds.set(key, roundUsd((holds.get(key) || 0) + est));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = roundUsd((holds.get(key) || 0) - est);
      if (next > 0) holds.set(key, next);
      else holds.delete(key);
    };
  }

  /** Month-to-date metered spend and active hold for a single key fingerprint. */
  keyMonthSpend(fp, { month = null } = {}) {
    const key = String(fp).startsWith('fp:') ? String(fp) : `fp:${fp}`;
    const m = month || utcMonth(this._nowDate());
    const resetAt = nextMonthStartUtc(m);
    const state = this._ensureSpendMonth(m);
    if (state.readError) {
      return { spent: null, reserved: 0, month: m, resetAt, error: state.readError };
    }
    return {
      spent: state.byKey.get(key) || 0,
      reserved: this._reservedByKey.get(key) || 0,
      month: m,
      resetAt,
      error: null,
    };
  }

  /**
   * Status of every configured per-key `usdPerMonth` budget for the current UTC month. A row names its key as
   * the daily rows do, by `target` (keyName) and `label`: no fingerprint, neither as `fp` nor in the target.
   */
  keySpendSummary(keys = [], { who = null, month = null } = {}) {
    if (!Array.isArray(keys) || !keys.length) return [];
    const listed = [];
    for (const [i, item] of keys.entries()) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (item.scope?.invalid) continue;
      if (typeof item.usdPerMonth !== 'number' || !Number.isFinite(item.usdPerMonth) || item.usdPerMonth <= 0) continue;
      const fp = typeof item.fp === 'string' && item.fp ? item.fp : typeof item.key === 'string' && item.key ? fingerprint(item.key) : null;
      if (!fp) continue;
      if (who?.scope && who.fp && fp !== who.fp) continue;
      listed.push({
        fp,
        label: typeof item.label === 'string' && item.label ? item.label : null,
        position: i + 1,
        cap: item.usdPerMonth,
      });
    }
    if (!listed.length) return [];
    const m = month || utcMonth(this._nowDate());
    const resetAt = nextMonthStartUtc(m);
    const state = this._ensureSpendMonth(m);
    return listed.map((k) => {
      const target = keyName(k);
      if (state.readError) {
        return {
          kind: 'key',
          target,
          ...(k.label ? { label: k.label } : {}),
          spent: null,
          cap: k.cap,
          exceeded: true,
          error: state.readError,
          month: m,
          resetAt,
        };
      }
      const key = `fp:${k.fp}`;
      const spent = roundUsd((state.byKey.get(key) || 0) + (this._reservedByKey.get(key) || 0));
      const remaining = roundUsd(Math.max(0, k.cap - spent));
      const exceeded = Math.round(spent * 1e9) >= Math.round(k.cap * 1e9);
      return {
        kind: 'key',
        target,
        ...(k.label ? { label: k.label } : {}),
        spent,
        cap: k.cap,
        remaining,
        exceeded,
        month: m,
        resetAt,
      };
    });
  }

  /**
   * Status of every configured spend cap for the current UTC month, taken from the in-memory
   * month spend state. For a scoped key (`callerKey`), reports only `exceeded` and its own
   * `spent` — never totals or remaining across keys.
   */
  spendSummary(spendCfg, { adapters = null, month = null, callerKey = null } = {}) {
    const caps = parseSpendCaps(spendCfg, adapters);
    if (!caps.length) return [];
    const m = month || utcMonth(this._nowDate());
    const resetAt = nextMonthStartUtc(m);
    const state = this._ensureSpendMonth(m);

    return caps.map((c) => {
      let kind = c.kind;
      if (kind === 'any') {
        const isAdapter = (adapters && Object.hasOwn(adapters, c.target)) || state.adaptersSeen.has(capDim(c.target));
        kind = isAdapter ? 'adapter' : 'account';
      }
      if (c.window) {
        const w = this._windowCapStatus(c, kind, { key: callerKey });
        const exceeded = w.status !== 'open';
        const out = { kind, target: c.target, spent: callerKey ? w.own ?? null : w.spent, cap: c.cap };
        if (!callerKey) out.remaining = w.spent == null ? 0 : roundUsd(Math.max(0, c.cap - w.spent));
        return {
          ...out,
          exceeded,
          ...(w.error ? { error: w.error } : {}),
          window: windowOf(c),
          windowStatus: w.status,
          month: null,
          resetAt: null,
        };
      }
      if (state.readError) {
        if (callerKey) {
          return {
            kind,
            target: c.target,
            spent: null,
            cap: c.cap,
            exceeded: true,
            error: state.readError,
            month: m,
            resetAt,
          };
        }
        return {
          kind,
          target: c.target,
          spent: null,
          cap: c.cap,
          remaining: 0,
          exceeded: true,
          error: state.readError,
          month: m,
          resetAt,
        };
      }
      const totalSpent =
        kind === 'adapter' ? state.byAdapter.get(c.target) || 0 : state.byAccount.get(c.target) || 0;
      const exceeded = Math.round(totalSpent * 1e9) >= Math.round(c.cap * 1e9);
      if (callerKey) {
        const ownSpent =
          kind === 'adapter'
            ? state.byKeyAdapter.get(callerKey)?.get(c.target) || 0
            : state.byKeyAccount.get(callerKey)?.get(c.target) || 0;
        return {
          kind,
          target: c.target,
          spent: ownSpent,
          cap: c.cap,
          exceeded,
          month: m,
          resetAt,
        };
      }
      const remaining = roundUsd(Math.max(0, c.cap - totalSpent));
      return {
        kind,
        target: c.target,
        spent: totalSpent,
        cap: c.cap,
        remaining,
        exceeded,
        month: m,
        resetAt,
      };
    });
  }

  /**
   * Status of every configured per-key limit (`perDay`, `perMinute`, `expires`, `disabled` on
   * `auth.keys` entries) for the current local calendar day, counted consistently across
   * `/status`, `/v1/keysmith/usage`, and `keysmith usage`.
   *
   * A row names a key by its `label`, or, when the config entry has none, by its `position` in the
   * list (1 for the first); it carries neither `fp` nor `key`. The fingerprint stays internal: the
   * quota and daily-state lookups below still use it.
   */
  dailySummary(keys = [], { who = null, quota = null, now = null } = {}) {
    if (!Array.isArray(keys) || !keys.length) return [];
    const nowMs = now != null ? (now instanceof Date ? now.getTime() : Number(now)) : this._nowDate().getTime();
    const listed = [];
    for (const [i, item] of keys.entries()) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      if (item.scope?.invalid) continue;
      const hasPerDay = Number.isSafeInteger(item.perDay) && item.perDay >= 0;
      const hasPerMinute = Number.isSafeInteger(item.perMinute) && item.perMinute >= 0;
      const hasTokens = Number.isSafeInteger(item.tokensPerDay) && item.tokensPerDay >= 0;
      const expMs = typeof item.expires === 'string' && item.expires ? Date.parse(item.expires) : NaN;
      const hasExpires = Number.isFinite(expMs);
      const hasDisabled = item.disabled === true;
      if (!hasPerDay && !hasTokens && !hasPerMinute && !hasExpires && !hasDisabled) continue;
      const fp = typeof item.fp === 'string' && item.fp ? item.fp : typeof item.key === 'string' && item.key ? fingerprint(item.key) : null;
      if (!fp) continue;
      if (who?.scope && who.fp && fp !== who.fp) continue;
      listed.push({
        fp,
        label: typeof item.label === 'string' && item.label ? item.label : null,
        position: i + 1,
        perDay: hasPerDay ? item.perDay : null,
        tokensPerDay: hasTokens ? item.tokensPerDay : null,
        perMinute: hasPerMinute ? item.perMinute : null,
        expires: hasExpires ? item.expires : null,
        expired: hasExpires && nowMs >= expMs,
        disabled: hasDisabled,
      });
    }
    if (!listed.length) return [];

    const day = dayOf(nowMs);
    const resetAt = new Date(nextMidnight(nowMs)).toISOString();
    const state = this._ensureDailyState(nowMs);

    return listed.map((c) => {
      const qToday = quota ? quota.today(c.fp) : null;
      const qTokens = quota?.tokensToday ? quota.tokensToday(c.fp) : null;
      const requests = Math.max(state.counts.get(c.fp) || 0, qToday?.requests || 0);
      const refused = Math.max(state.refused.get(c.fp) || 0, qToday?.refused || 0);
      const hasCap = c.perDay != null;
      const tokens = c.tokensPerDay != null ? Math.max(state.tokens.get(c.fp) || 0, qTokens?.tokens || 0) : null;
      const requestState = capState(requests, c.perDay);
      const tokenState = capState(tokens, c.tokensPerDay);
      // The worse of the two caps: the usage report says `near` from 80 % and `out` at the cap.
      const capNow = requestState === 'out' || tokenState === 'out' ? 'out' : requestState === 'near' || tokenState === 'near' ? 'near' : 'ok';
      return {
        ...(c.label ? { label: c.label } : { position: c.position }),
        requests,
        cap: hasCap ? c.perDay : null,
        perDay: hasCap ? c.perDay : null,
        remaining: hasCap ? Math.max(0, c.perDay - requests) : null,
        refused,
        exceeded: hasCap ? requests >= c.perDay : false,
        state: capNow,
        ...(c.tokensPerDay != null
          ? {
              tokens,
              tokensEstimated: state.tokensEstimated.has(c.fp) || Boolean(qTokens?.tokensEstimated),
              tokensPerDay: c.tokensPerDay,
              tokensState: tokenState,
            }
          : {}),
        ...(c.perMinute != null ? { perMinute: c.perMinute } : {}),
        ...(c.expires ? { expires: c.expires, expired: c.expired } : {}),
        ...(c.disabled ? { disabled: true } : {}),
        day,
        resetAt,
      };
    });
  }

  _candidateFiles(sinceMs, untilMs) {
    const allFiles = this.files();
    if (sinceMs == null && untilMs == null) return allFiles;
    return allFiles.filter((f) => {
      const r = this._fileRange(f);
      if (r.size === 0) return false;
      if (sinceMs != null && Number.isFinite(sinceMs) && r.lastMs != null && r.lastMs < sinceMs) return false;
      if (untilMs != null && Number.isFinite(untilMs) && r.firstMs != null && r.firstMs > untilMs) return false;
      return true;
    });
  }

  /**
   * Lazily build and maintain bounded per-day (`_dayAggregates`) and per-hour (`_hourAggregates`,
   * last 48 hours) aggregates in memory so `/v1/keysmith/usage` and `/status` never re-parse
   * month files on the request path.
   */
  _ensureDayAggregates() {
    if (!this._dayAggregates) {
      this._dayAggregates = new Map();
      this._hourAggregates = new Map();
      this._dayFiles = new Map();
      this._totalDayCells = 0;
      this._daysEvicted = false;
      for (const ev of this._unloggedEvents) ev._appliedCount = 0;
      for (const f of this.files()) {
        let firstMs = null;
        let lastMs = null;
        const res = forEachLine(
          f,
          (line) => {
            try {
              const e = JSON.parse(line);
              if (e && typeof e === 'object' && !Array.isArray(e)) {
                const t = Date.parse(e.ts || '');
                if (Number.isFinite(t)) {
                  if (firstMs == null || t < firstMs) firstMs = t;
                  if (lastMs == null || t > lastMs) lastMs = t;
                }
                this._addRowToDayAggregates(e);
              }
            } catch {}
          },
          { onError: (err, file) => this._logReadError(err, file) },
        );
        if (res.ok && !res.missing) {
          this._dayFiles.set(f, { ino: res.ino, offset: res.size });
          if (firstMs != null && lastMs != null) {
            this._fileRanges.set(f, { ino: res.ino, size: res.size, firstMs, lastMs });
          }
        }
      }
      this._syncSidecarUnloggedEvents();
      return this._dayAggregates;
    }

    // If `this.file` grew on disk outside `this.record()` (e.g. a second writer in a test),
    // read only the appended tail from the last seen offset.
    const st = safeStat(this.file);
    if (st && !st.isDirectory()) {
      const prev = this._dayFiles.get(this.file);
      if (!prev || prev.ino !== st.ino || st.size > prev.offset) {
        const startOffset = prev && prev.ino === st.ino && st.size >= prev.offset ? prev.offset : 0;
        const res = forEachLine(
          this.file,
          (line) => {
            try {
              const e = JSON.parse(line);
              if (e && typeof e === 'object' && !Array.isArray(e)) {
                const t = Date.parse(e.ts || '');
                this._noteFileTimestamp(this.file, t);
                this._addRowToDayAggregates(e);
              }
            } catch {}
          },
          { startOffset, onError: (err, file) => this._logReadError(err, file) },
        );
        if (res.ok && !res.missing) {
          this._dayFiles.set(this.file, { ino: res.ino, offset: res.size });
        }
      }
    }
    this._syncSidecarUnloggedEvents();
    return this._dayAggregates;
  }

  _addRowToDayAggregates(e, count = 1) {
    if (!this._dayAggregates || !e || typeof e.ts !== 'string' || e.ts.length < 10) return;
    for (const part of rowParts(e)) this._addPartToDayAggregates(part, count);
  }

  _addPartToDayAggregates(e, count) {
    if (e.face === 'external') {
      if (e.amends) return;
      count = externalCount(e);
    }
    const day = e.ts.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return;

    const key = capDim(e.key ?? null);
    const label = capDim(e.label ?? null);
    const adapter = capDim(e.adapter ?? splitTargetModel(e.model).adapter ?? null);
    const model = capDim(e.model ?? null);
    const account = capDim(e.account ?? null);
    const tag = capDim(e.tag ?? null);
    const client = capDim(e.client ?? null);
    const isLimited = e.status === 'limited';
    const cellKey = JSON.stringify([key, label, adapter, model, account, tag, client, isLimited ? 1 : 0]);

    let dayEntry = this._dayAggregates.get(day);
    if (!dayEntry) {
      if (this._dayAggregates.size >= MAX_DAYS_IN_MEMORY) {
        let earliestDay = null;
        for (const k of this._dayAggregates.keys()) {
          if (earliestDay === null || k < earliestDay) earliestDay = k;
        }
        if (earliestDay !== null && day < earliestDay) {
          this._daysEvicted = true;
          dayEntry = null;
        }
      }
      if (!dayEntry && (this._dayAggregates.size < MAX_DAYS_IN_MEMORY || !this._daysEvicted || day >= [...this._dayAggregates.keys()].sort()[0])) {
        const startMs = Date.parse(`${day}T00:00:00.000Z`);
        if (!Number.isNaN(startMs)) {
          dayEntry = {
            day,
            startMs,
            endMs: Date.parse(`${day}T23:59:59.999Z`),
            cells: new Map(),
          };
          this._dayAggregates.set(day, dayEntry);
          if (this._dayAggregates.size > MAX_DAYS_IN_MEMORY) {
            const sortedDays = [...this._dayAggregates.keys()].sort();
            while (this._dayAggregates.size > MAX_DAYS_IN_MEMORY && sortedDays.length) {
              const evictedKey = sortedDays.shift();
              const evicted = this._dayAggregates.get(evictedKey);
              if (evicted) {
                this._totalDayCells = Math.max(0, this._totalDayCells - evicted.cells.size);
                this._dayAggregates.delete(evictedKey);
                this._daysEvicted = true;
              }
            }
          }
        }
      }
    }

    if (dayEntry) {
      let cell = dayEntry.cells.get(cellKey);
      if (!cell) {
        if (dayEntry.cells.size >= MAX_CELLS_PER_DAY * 2) {
          this._compactDayCells(dayEntry, MAX_CELLS_PER_DAY, true);
        }
        cell = this._newCell({ day, key, label, adapter, model, account, tag, client, isLimited });
        dayEntry.cells.set(cellKey, cell);
        this._totalDayCells++;
        if (this._totalDayCells > MAX_TOTAL_DAY_CELLS) {
          this._enforceTotalCellBound();
        }
      }
      this._addPartToBucket(cell, e, count);
    }

    if (this._hourAggregates && e.ts.length >= 13) {
      const hour = e.ts.slice(0, 13);
      if (/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour)) {
        let hourEntry = this._hourAggregates.get(hour);
        if (!hourEntry) {
          const startMs = Date.parse(`${hour}:00:00.000Z`);
          if (!Number.isNaN(startMs)) {
            let skipOldHour = false;
            if (this._hourAggregates.size >= MAX_HOURS_IN_MEMORY) {
              let earliestHour = null;
              for (const k of this._hourAggregates.keys()) {
                if (earliestHour === null || k < earliestHour) earliestHour = k;
              }
              if (earliestHour !== null && hour < earliestHour) skipOldHour = true;
            }
            if (!skipOldHour) {
              hourEntry = {
                hour,
                day,
                startMs,
                endMs: startMs + 3_600_000 - 1,
                cells: new Map(),
              };
              this._hourAggregates.set(hour, hourEntry);
              if (this._hourAggregates.size > MAX_HOURS_IN_MEMORY) {
                const sortedHours = [...this._hourAggregates.keys()].sort();
                while (this._hourAggregates.size > MAX_HOURS_IN_MEMORY && sortedHours.length) {
                  this._hourAggregates.delete(sortedHours.shift());
                }
              }
            }
          }
        }
        if (hourEntry) {
          let hCell = hourEntry.cells.get(cellKey);
          if (!hCell) {
            if (hourEntry.cells.size >= MAX_CELLS_PER_HOUR * 2) {
              this._compactDayCells(hourEntry, MAX_CELLS_PER_HOUR, false);
            }
            hCell = this._newCell({ day, key, label, adapter, model, account, tag, client, isLimited });
            hourEntry.cells.set(cellKey, hCell);
          }
          this._addPartToBucket(hCell, e, count);
        }
      }
    }
  }

  _newCell({ day, key, label, adapter, model, account, tag, client, isLimited }) {
    return {
      day,
      key,
      label,
      adapter,
      model,
      account,
      tag,
      client,
      isLimited,
      sampleEntry: {
        ts: `${day}T00:00:00.000Z`,
        key,
        label,
        adapter,
        model,
        account,
        tag,
        client,
        status: isLimited ? 'limited' : 'ok',
      },
      requests: 0,
      failures: 0,
      refused: 0,
      denied: 0,
      blocked: 0,
      unknownUsage: 0,
      knownUsage: 0,
      ...NO_LEGS,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      savingsUsd: 0,
      unpricedRequests: 0,
      planRequests: 0,
      planTokens: 0,
      planSavingsUsd: 0,
      meteredUsd: 0,
      listUsd: 0,
      msTotal: 0,
      hist: new Uint32Array(LATENCY_BOUNDS.length),
    };
  }

  /**
   * A dry-run row's `cachePlan` ({breakpoints, estTokens}), priced as an ESTIMATE: the planned
   * tokens read at the cache rate instead of the input rate, once. Null without a plan.
   */
  _rowPlan(row) {
    const p = row?.cachePlan;
    const tokens = Number(p?.estTokens) || 0;
    if (!p || !(Number(p.breakpoints) > 0) || tokens <= 0) return null;
    const rates = matchPrice(this.pricing, row.adapter, row.model, { upstreamModel: row.upstreamModel || null, anyAdapter: true });
    const usd = rates ? roundUsd((tokens * ((Number(rates.input) || 0) - (Number(rates.cacheRead) || 0))) / 1_000_000) : 0;
    return { tokens, usd };
  }

  /** What the cache saved on one row at list price (price table: this log's, then the default), 0 without cache use. */
  _rowSavings(row) {
    const { cacheRead, cacheWrite } = rowCounts(row);
    if (!cacheRead && !cacheWrite) return 0;
    return savingsOf(row.usage, matchPrice(this.pricing, row.adapter, row.model, { upstreamModel: row.upstreamModel || null, anyAdapter: true }));
  }

  /**
   * A row's cost for a report. A row written as `unpriced` before the price table had its model is
   * priced now from its own token counts, read as rowCounts reads them (the log is not rewritten); one still
   * without a price, or without a single count that can be read, keeps the cost it has.
   */
  _rowCost(row) {
    const c = row?.cost;
    const { input, output, unsplit, known, partial } = rowCounts(row);
    if (!c || !row.usage || (!known && !partial)) return c;
    if (unsplit > 0 && input + output === 0) return c; // no rate prices a bare total
    if (c.basis !== 'unpriced' && !(c.basis === 'subscription' && typeof c.listUsd !== 'number')) return c;
    const rates = matchPrice(this.pricing, row.adapter, row.model, { upstreamModel: row.upstreamModel || null, anyAdapter: c.basis === 'subscription' });
    if (!rates || row.face === 'external' || row.kind !== 'http') return c;
    const counts = usageOf(row.usage); // never the raw counts: a negative one would lower the cost
    if (c.basis === 'subscription') return { ...c, listUsd: tokensToUsd(counts, rates) };
    return { usd: tokensToUsd(counts, rates), basis: 'metered', ...(partial || unsplit > 0 || c.partial ? { partial: true } : {}) };
  }

  /**
   * 1 when a row with known tokens has no price: its cost is "unpriced" (not zero dollars). Either the
   * row was written as `unpriced`, or it used the cache and the price table has no entry, so no saving can be told.
   */
  _rowUnpriced(row, cost) {
    const { input, output, cacheRead, cacheWrite, unsplit } = rowCounts(row);
    if (!(input > 0 || output > 0 || cacheRead > 0 || unsplit > 0)) return 0;
    if (row.face === 'external') return 0;
    if (cost?.basis === 'unpriced') return 1;
    if (cost?.basis === 'subscription' && typeof cost.listUsd !== 'number') return 1;
    if (cacheRead || cacheWrite) {
      const rates = matchPrice(this.pricing, row.adapter, row.model, { upstreamModel: row.upstreamModel || null, anyAdapter: true });
      if (!rates) return 1;
    }
    return 0;
  }

  /** Whether the price table has an entry for this row today. */
  _hasPrice(row, cost) {
    return Boolean(matchPrice(this.pricing, row.adapter, row.model, { upstreamModel: row.upstreamModel || null, anyAdapter: cost?.basis === 'subscription' }));
  }

  /** One part of a row (rowParts) into a cell or a bucket. Only the final leg is a request; a failed one adds what it spent. */
  _addPartToBucket(b, e, count = 1) {
    const n = Math.max(1, Number(count) || 1);
    if (e.status === 'limited') {
      b.refused += n;
      return;
    }
    const { input, output, cacheRead, cacheWrite, unsplit, known, partial } = rowCounts(e);
    if (e.failedLeg) {
      b.failedLegs += n;
      if (!known && !partial) b.failedLegsUnknown += n;
    } else {
      b.requests += n;
      const plan = this._rowPlan(e);
      if (plan) {
        b.planRequests += n;
        b.planTokens += plan.tokens * n;
        b.planSavingsUsd = roundUsd(b.planSavingsUsd + plan.usd * n);
      }
      if (e.status !== 'ok') b.failures += n;
      if (e.status === 'denied' || e.scope === 'denied') b.denied += n;
      if (e.status === 'blocked' || e.guard === 'blocked') b.blocked += n;
      if (!known) b.unknownUsage += n;
      const ms = Number(e.ms) || 0;
      b.msTotal += ms * n;
      b.hist[histBucketIndex(ms)] += n;
    }
    const addCost = (cost) => {
      if (cost?.basis === 'metered' && typeof cost.usd === 'number') b.meteredUsd = roundUsd(b.meteredUsd + cost.usd * n);
      if (typeof cost?.listUsd === 'number') b.listUsd = roundUsd(b.listUsd + cost.listUsd * n);
    };
    const cost = this._rowCost(e);
    if (this._rowUnpriced(e, cost)) {
      b[e.failedLeg ? 'unpricedLegs' : 'unpricedRequests'] += n;
      // A row that stays unpriced though its price is there by now (a CLI's old row) needs no advice to set one.
      if (!e.failedLeg && this._hasPrice(e, cost)) b.pricedLater = (b.pricedLater || 0) + n;
      else if (!e.failedLeg) addNames(b, [priceName(e)]);
    }
    if (cost?.partial) b.lowerBoundCosts += n; // its dollars are in the sum, so the sum is a lower bound too
    if (known || partial) {
      b.knownUsage += n;
      b.input += input * n;
      b.output += output * n;
      b.cacheRead += cacheRead * n;
      b.cacheWrite += cacheWrite * n;
      b.unsplit += unsplit * n;
      b.savingsUsd = roundUsd(b.savingsUsd + this._rowSavings(e) * n);
      addCost(cost);
    } else {
      if (e.cost?.reported || e.cost?.partial) {
        b.reportedCosts += n;
        addCost(e.cost);
      }
      if (Array.isArray(e.failedLegs)) for (const f of e.failedLegs) addCost(f?.cost); // a row without `own`
    }
  }

  _enforceTotalCellBound() {
    for (const dayEntry of this._dayAggregates.values()) {
      if (dayEntry.cells.size > MAX_CELLS_PER_DAY) {
        this._compactDayCells(dayEntry, MAX_CELLS_PER_DAY, true);
      }
    }
    if (this._totalDayCells <= MAX_TOTAL_DAY_CELLS) return;
    const sortedDays = [...this._dayAggregates.keys()].sort();
    while (this._totalDayCells > MAX_TOTAL_DAY_CELLS && sortedDays.length > 1) {
      const oldest = sortedDays.shift();
      const evicted = this._dayAggregates.get(oldest);
      if (evicted) {
        this._totalDayCells = Math.max(0, this._totalDayCells - evicted.cells.size);
        this._dayAggregates.delete(oldest);
        this._daysEvicted = true;
      }
    }
  }

  _compactDayCells(entryHolder, maxCells = MAX_CELLS_PER_DAY, trackTotal = true) {
    const beforeSize = entryHolder.cells.size;
    const entries = [...entryHolder.cells.entries()];
    if (entries.length <= maxCells) return;
    entries.sort(([, a], [, b]) => (b.meteredUsd + b.listUsd) - (a.meteredUsd + a.listUsd) || b.requests - a.requests || b.refused - a.refused);
    const keepCount = maxCells - 1;
    const nextCells = new Map();
    for (let i = 0; i < keepCount; i++) {
      nextCells.set(entries[i][0], entries[i][1]);
    }
    for (let i = keepCount; i < entries.length; i++) {
      const c = entries[i][1];
      const ovKey = JSON.stringify([c.key, c.label, c.adapter, '(other)', c.account, null, null, c.isLimited ? 1 : 0]);
      let ov = nextCells.get(ovKey);
      if (!ov) {
        ov = this._newCell({
          day: entryHolder.day,
          key: c.key,
          label: c.label,
          adapter: c.adapter,
          model: '(other)',
          account: c.account,
          tag: null,
          client: null,
          isLimited: c.isLimited,
        });
        nextCells.set(ovKey, ov);
      }
      this._mergeBuckets(ov, c);
      ov.denied += c.denied;
    }
    entryHolder.cells = nextCells;
    if (trackTotal) {
      this._totalDayCells = Math.max(0, this._totalDayCells - (beforeSize - nextCells.size));
    }
  }

  _newAggregateState(dims) {
    const newBucket = (dimValues) => ({
      dimValues,
      requests: 0,
      failures: 0,
      refused: 0,
      denied: 0,
      blocked: 0,
      unknownUsage: 0,
      knownUsage: 0,
      ...NO_LEGS,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      savingsUsd: 0,
      unpricedRequests: 0,
      planRequests: 0,
      planTokens: 0,
      planSavingsUsd: 0,
      meteredUsd: 0,
      listUsd: 0,
      msTotal: 0,
      hist: new Uint32Array(LATENCY_BOUNDS.length),
    });
    return {
      dims,
      newBucket,
      groupMap: new Map(),
      modelMap: new Map(),
      keyMap: new Map(),
      totalBucket: newBucket([]),
    };
  }

  _mergeBuckets(dst, src) {
    dst.requests += src.requests;
    dst.failures += src.failures;
    dst.refused += src.refused || 0;
    dst.blocked = (dst.blocked || 0) + (src.blocked || 0);
    dst.unknownUsage += src.unknownUsage || 0;
    dst.knownUsage += src.knownUsage || 0;
    for (const k of Object.keys(NO_LEGS)) dst[k] += src[k] || 0;
    dst.input += src.input;
    dst.output += src.output;
    dst.cacheRead += src.cacheRead;
    dst.cacheWrite += src.cacheWrite;
    dst.savingsUsd = roundUsd((dst.savingsUsd || 0) + (src.savingsUsd || 0));
    dst.unpricedRequests = (dst.unpricedRequests || 0) + (src.unpricedRequests || 0);
    if (src.pricedLater) dst.pricedLater = (dst.pricedLater || 0) + src.pricedLater;
    if (src.unpricedAs) addNames(dst, src.unpricedAs);
    dst.planRequests = (dst.planRequests || 0) + (src.planRequests || 0);
    dst.planTokens = (dst.planTokens || 0) + (src.planTokens || 0);
    dst.planSavingsUsd = roundUsd((dst.planSavingsUsd || 0) + (src.planSavingsUsd || 0));
    dst.meteredUsd = roundUsd(dst.meteredUsd + src.meteredUsd);
    dst.listUsd = roundUsd(dst.listUsd + src.listUsd);
    dst.msTotal += src.msTotal;
    if (src.hist) {
      for (let i = 0; i < dst.hist.length; i++) {
        dst.hist[i] += src.hist[i];
      }
    }
  }

  /**
   * Keep the top `maxCount - 1` buckets by total spend (`meteredUsd + listUsd`) and then
   * `requests`, folding all remaining buckets into the `"(other)"` bucket (New 10).
   */
  _compactBucketMap(map, maxCount, overflowVals, newBucket) {
    if (map.size <= maxCount) return;
    const overflowKey = JSON.stringify(overflowVals);
    let overflowBucket = map.get(overflowKey) || null;
    if (overflowBucket) map.delete(overflowKey);

    const entries = [...map.entries()];
    entries.sort(([, a], [, b]) => (b.meteredUsd + b.listUsd) - (a.meteredUsd + a.listUsd) || b.requests - a.requests || b.refused - a.refused);
    const keepCount = Math.max(1, maxCount - 1);
    map.clear();
    for (let i = 0; i < entries.length; i++) {
      const [k, b] = entries[i];
      if (i < keepCount) {
        map.set(k, b);
      } else {
        if (!overflowBucket) overflowBucket = newBucket(overflowVals);
        this._mergeBuckets(overflowBucket, b);
      }
    }
    if (overflowBucket) {
      map.set(overflowKey, overflowBucket);
    }
  }

  _addCellToAggregate(agg, cell) {
    this._mergeBuckets(agg.totalBucket, cell);

    const cellDimValue = (d) => {
      switch (d) {
        case 'key': return cell.key;
        case 'label': return cell.label;
        case 'adapter': return cell.adapter;
        case 'model': return cell.model;
        case 'account': return cell.account;
        case 'tag': return cell.tag;
        case 'day': return cell.day;
        case 'client': return cell.client;
        default: return null;
      }
    };

    if (cell.requests > 0 || cell.refused > 0 || cell.failedLegs > 0) {
      const vals = agg.dims.map(cellDimValue);
      const rawKey = JSON.stringify(vals);
      let gBucket = agg.groupMap.get(rawKey);
      if (!gBucket) {
        if (agg.groupMap.size >= MAX_DISTINCT_GROUPS * 2) {
          this._compactBucketMap(
            agg.groupMap,
            MAX_DISTINCT_GROUPS,
            agg.dims.map((_, i) => (i === 0 ? '(other)' : null)),
            agg.newBucket,
          );
        }
        gBucket = agg.newBucket(vals);
        agg.groupMap.set(rawKey, gBucket);
      }
      this._mergeBuckets(gBucket, cell);
    }

    if (cell.requests > 0 || cell.model) {
      const mName = cell.model || 'unknown';
      const mKey = JSON.stringify([mName]);
      let mBucket = agg.modelMap.get(mKey);
      if (!mBucket) {
        if (agg.modelMap.size >= MAX_DISTINCT_MODELS * 2) {
          this._compactBucketMap(agg.modelMap, MAX_DISTINCT_MODELS, ['(other)'], agg.newBucket);
        }
        mBucket = agg.newBucket([mName]);
        agg.modelMap.set(mKey, mBucket);
      }
      this._mergeBuckets(mBucket, cell);
    }

    if (cell.key) {
      const kRow = agg.keyMap.get(cell.key) || { key: cell.key, ...(cell.label ? { label: cell.label } : {}), requests: 0, denied: 0, refused: 0 };
      if (cell.label && !kRow.label) kRow.label = cell.label;
      kRow.requests += cell.requests;
      kRow.denied += cell.denied;
      kRow.refused += cell.refused || 0;
      agg.keyMap.set(cell.key, kRow);
    }
  }

  _addEntryToAggregate(agg, e, count = 1) {
    if (e && e.face === 'external') {
      if (e.amends) return;
      count = externalCount(e);
    }
    const n = Math.max(1, Number(count) || Number(e?.count) || 1);
    const isLimited = e.status === 'limited';
    this._addPartToBucket(agg.totalBucket, e, n);

    {
      const vals = agg.dims.map((d) => dimensionValue(e, d));
      const rawKey = JSON.stringify(vals);
      let gBucket = agg.groupMap.get(rawKey);
      if (!gBucket) {
        if (agg.groupMap.size >= MAX_DISTINCT_GROUPS * 2) {
          this._compactBucketMap(
            agg.groupMap,
            MAX_DISTINCT_GROUPS,
            agg.dims.map((_, i) => (i === 0 ? '(other)' : null)),
            agg.newBucket,
          );
        }
        gBucket = agg.newBucket(vals);
        agg.groupMap.set(rawKey, gBucket);
      }
      this._addPartToBucket(gBucket, e, n);
    }

    if (!isLimited || e.model) {
      const mName = capDim(e.model || 'unknown');
      const mKey = JSON.stringify([mName]);
      let mBucket = agg.modelMap.get(mKey);
      if (!mBucket) {
        if (agg.modelMap.size >= MAX_DISTINCT_MODELS * 2) {
          this._compactBucketMap(agg.modelMap, MAX_DISTINCT_MODELS, ['(other)'], agg.newBucket);
        }
        mBucket = agg.newBucket([mName]);
        agg.modelMap.set(mKey, mBucket);
      }
      this._addPartToBucket(mBucket, e, n);
    }

    if (e.key) {
      const kKey = capDim(e.key);
      const kLabel = capDim(e.label ?? null);
      const kRow = agg.keyMap.get(kKey) || { key: kKey, ...(kLabel ? { label: kLabel } : {}), requests: 0, denied: 0, refused: 0 };
      if (kLabel && !kRow.label) kRow.label = kLabel;
      if (isLimited) {
        kRow.refused += n;
      } else if (!e.failedLeg) {
        kRow.requests += n;
        if (e.status === 'denied' || e.scope === 'denied') kRow.denied += n;
      }
      agg.keyMap.set(kKey, kRow);
    }
  }

  _finalizeAggregate(agg, { sinceMs = null, untilMs = null, hours = null, granularity = null, roundedToWholeHours = false, roundedToWholeDays = false } = {}) {
    const dims = agg.dims;
    if (agg.groupMap.size > MAX_DISTINCT_GROUPS) {
      this._compactBucketMap(
        agg.groupMap,
        MAX_DISTINCT_GROUPS,
        dims.map((_, i) => (i === 0 ? '(other)' : null)),
        agg.newBucket,
      );
    }
    if (agg.modelMap.size > MAX_DISTINCT_MODELS) {
      this._compactBucketMap(agg.modelMap, MAX_DISTINCT_MODELS, ['(other)'], agg.newBucket);
    }

    const finalizeBucket = (b, extra = {}) => {
      const p50 = histPercentile(b.hist, 0.5);
      const p95 = histPercentile(b.hist, 0.95);
      const unknownUsage = b.unknownUsage || 0;
      const allUnknown = unknownUsage + b.failedLegsUnknown > 0 && b.knownUsage === 0;
      const input = allUnknown ? null : b.input;
      const output = allUnknown ? null : b.output;
      const cacheRead = allUnknown ? null : b.cacheRead;
      const cacheWrite = allUnknown ? null : b.cacheWrite;
      const meteredUsd = allUnknown && !b.reportedCosts ? null : roundUsd(b.meteredUsd);
      const listUsd = allUnknown ? null : roundUsd(b.listUsd);
      return {
        ...extra,
        requests: b.requests,
        failures: b.failures,
        refused: b.refused || 0,
        ...(b.blocked ? { blocked: b.blocked } : {}),
        unknownUsage,
        ...legFields(b),
        input,
        output,
        cacheRead,
        cacheWrite,
        cacheShare: allUnknown || !input ? null : Math.round((cacheRead / input) * 1000) / 1000,
        cacheSavingsUsd: allUnknown ? null : roundUsd(b.savingsUsd || 0),
        unpricedRequests: b.unpricedRequests || 0,
        ...(b.planRequests ? { cachePlanRequests: b.planRequests, cachePlanTokens: b.planTokens, cachePlanSavingsUsd: roundUsd(b.planSavingsUsd || 0) } : {}),
        tokensIn: input,
        tokensOut: output,
        tokens: allUnknown ? null : { input, output, cacheRead, cacheWrite },
        meteredUsd,
        listUsd,
        p50,
        p95,
        p50Ms: p50,
        p95Ms: p95,
        msTotal: b.msTotal,
      };
    };

    const isOtherGroup = (g) => g.group === '(other)' || g[dims[0]] === '(other)';
    const groups = [...agg.groupMap.values()]
      .map((b) => {
        const dimFields = {};
        for (let i = 0; i < dims.length; i++) dimFields[dims[i]] = b.dimValues[i];
        const groupLabel = b.dimValues.map((v) => v ?? '-').join('/');
        return finalizeBucket(b, { group: groupLabel, ...dimFields });
      })
      .sort((a, b) => isOtherGroup(a) - isOtherGroup(b) || b.requests - a.requests || (b.meteredUsd + b.listUsd) - (a.meteredUsd + a.listUsd) || b.refused - a.refused || String(a.group).localeCompare(String(b.group)));

    const models = [...agg.modelMap.values()]
      .map((b) => {
        const m = finalizeBucket(b, { model: b.dimValues[0] });
        return { ...m, ...(b.pricedLater ? { pricedLater: b.pricedLater } : {}), ...(b.unpricedAs ? { unpricedAs: [...b.unpricedAs].sort() } : {}) };
      })
      .sort((a, b) => (a.model === '(other)' ? 1 : 0) - (b.model === '(other)' ? 1 : 0) || b.requests - a.requests || (b.meteredUsd + b.listUsd) - (a.meteredUsd + a.listUsd));

    const keys = [...agg.keyMap.values()].sort((a, b) => b.requests - a.requests || (b.refused || 0) - (a.refused || 0));
    const totals = finalizeBucket(agg.totalBucket);

    return {
      ...(hours != null ? { windowHours: Number(hours) } : {}),
      ...(granularity ? { granularity } : {}),
      ...(roundedToWholeHours ? { roundedToWholeHours: true } : {}),
      ...(roundedToWholeDays ? { roundedToWholeDays: true } : {}),
      by: dims,
      since: sinceMs != null ? new Date(sinceMs).toISOString() : null,
      until: untilMs != null ? new Date(untilMs).toISOString() : null,
      requests: totals.requests,
      failures: totals.failures,
      refused: totals.refused,
      ...(totals.blocked ? { blocked: totals.blocked } : {}),
      unknownUsage: totals.unknownUsage,
      ...legFields(totals),
      unpricedRequests: totals.unpricedRequests,
      input: totals.input,
      output: totals.output,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      cacheShare: totals.cacheShare,
      cacheSavingsUsd: totals.cacheSavingsUsd,
      tokensIn: totals.tokensIn,
      tokensOut: totals.tokensOut,
      tokens: totals.tokens,
      meteredUsd: totals.meteredUsd,
      listUsd: totals.listUsd,
      p50: totals.p50,
      p95: totals.p95,
      p50Ms: totals.p50Ms,
      p95Ms: totals.p95Ms,
      groups,
      totals,
      models,
      keys,
    };
  }

  /**
   * Audit statistics over the log.
   * - When `fromDays: true` (used by `/v1/keysmith/usage` and the status page):
   *   - For windows of 48 hours or less (`hours <= 48`), answers from the in-memory hourly cells
   *     (`_hourAggregates`, `granularity: "hour"`, `roundedToWholeHours: true`).
   *   - Otherwise answers from the bounded in-memory per-day aggregates (`_dayAggregates`,
   *     `granularity: "day"`, `roundedToWholeDays: true`), reporting the earliest kept day in
   *     `since` whenever older days have aged out of memory.
   * - When `fromDays: false` (used by `keysmith usage` on the command line), streams the candidate
   *   log files whose `[firstMs, lastMs]` range overlaps `[sinceMs, untilMs]`.
   */
  query(opts = {}) {
    return pricedOnce(this.pricing, () => this._query(opts));
  }

  _query({ by = ['model'], since = null, until = null, hours = null, filter = null, now = null, fromDays = false }) {
    const dims = parseBy(by);
    const nowMs = now != null ? (now instanceof Date ? now.getTime() : Number(now)) : this._nowDate().getTime();
    const rawSinceMs =
      since != null
        ? parseTimeBound(since, { isUntil: false, now: nowMs })
        : hours != null && Number.isFinite(Number(hours))
          ? nowMs - Number(hours) * 3_600_000
          : null;
    const rawUntilMs = until != null ? parseTimeBound(until, { isUntil: true, now: nowMs }) : null;

    if (fromDays) {
      const daysMap = this._ensureDayAggregates();
      const useHours =
        hours != null &&
        Number.isFinite(Number(hours)) &&
        Number(hours) > 0 &&
        Number(hours) <= 48 &&
        since == null &&
        until == null &&
        this._hourAggregates != null;

      if (useHours) {
        const sinceMs = Math.floor(rawSinceMs / 3_600_000) * 3_600_000;
        const agg = this._newAggregateState(dims);
        for (const hourEntry of this._hourAggregates.values()) {
          if (hourEntry.endMs < sinceMs) continue;
          if (hourEntry.cells.size > MAX_CELLS_PER_HOUR) this._compactDayCells(hourEntry, MAX_CELLS_PER_HOUR, false);
          for (const cell of hourEntry.cells.values()) {
            if (filter && !filter(cell.sampleEntry)) continue;
            this._addCellToAggregate(agg, cell);
          }
        }
        return this._finalizeAggregate(agg, {
          sinceMs,
          untilMs: null,
          hours,
          granularity: 'hour',
          roundedToWholeHours: true,
        });
      }

      let sinceMs = null;
      if (rawSinceMs != null && Number.isFinite(rawSinceMs)) {
        const d = new Date(rawSinceMs);
        sinceMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0);
      }
      let untilMs = null;
      if (rawUntilMs != null && Number.isFinite(rawUntilMs)) {
        const d = new Date(rawUntilMs);
        untilMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 23, 59, 59, 999);
      }
      if (this._daysEvicted && daysMap.size > 0) {
        let earliestDayMs = null;
        for (const de of daysMap.values()) {
          if (earliestDayMs == null || de.startMs < earliestDayMs) earliestDayMs = de.startMs;
        }
        if (earliestDayMs != null && (sinceMs == null || sinceMs < earliestDayMs)) {
          sinceMs = earliestDayMs;
        }
      }
      const agg = this._newAggregateState(dims);
      for (const dayEntry of daysMap.values()) {
        if (sinceMs != null && dayEntry.endMs < sinceMs) continue;
        if (untilMs != null && dayEntry.startMs > untilMs) continue;
        if (dayEntry.cells.size > MAX_CELLS_PER_DAY) this._compactDayCells(dayEntry, MAX_CELLS_PER_DAY, true);
        for (const cell of dayEntry.cells.values()) {
          if (filter && !filter(cell.sampleEntry)) continue;
          this._addCellToAggregate(agg, cell);
        }
      }
      return this._finalizeAggregate(agg, {
        sinceMs,
        untilMs,
        hours,
        granularity: 'day',
        roundedToWholeDays: true,
      });
    }

    const candidateFiles = this._candidateFiles(rawSinceMs, rawUntilMs);
    const agg = this._newAggregateState(dims);
    for (const f of candidateFiles) {
      let firstMs = null;
      let lastMs = null;
      const res = forEachLine(
        f,
        (line) => {
          try {
            const e = JSON.parse(line);
            const t = Date.parse(e?.ts || '');
            if (Number.isFinite(t)) {
              if (firstMs == null || t < firstMs) firstMs = t;
              if (lastMs == null || t > lastMs) lastMs = t;
            }
            if (rawSinceMs != null || rawUntilMs != null) {
              if (Number.isNaN(t)) return;
              if (rawSinceMs != null && t < rawSinceMs) return;
              if (rawUntilMs != null && t > rawUntilMs) return;
            }
            for (const part of rowParts(e)) {
              if (!filter || filter(part)) this._addEntryToAggregate(agg, part);
            }
          } catch {}
        },
        { onError: (err, file) => this._logReadError(err, file) },
      );
      if (res.ok && !res.missing && firstMs != null && lastMs != null) {
        this._fileRanges.set(f, { ino: res.ino, size: res.size, firstMs, lastMs });
      }
    }
    this._syncSidecarUnloggedEvents();
    for (const ev of this._unloggedEvents) {
      const t = Date.parse(ev?.ts || '');
      if (filter && !filter(ev)) continue;
      if (rawSinceMs != null || rawUntilMs != null) {
        if (Number.isNaN(t)) continue;
        if (rawSinceMs != null && t < rawSinceMs) continue;
        if (rawUntilMs != null && t > rawUntilMs) continue;
      }
      this._addEntryToAggregate(agg, ev, ev.count);
    }
    return this._finalizeAggregate(agg, { sinceMs: rawSinceMs, untilMs: rawUntilMs, hours });
  }

  /**
   * Summarise usage over a window (default 24h for statusPage; pass null for all time),
   * answered from the in-memory per-day aggregates.
   */
  summarize(sinceMs = 24 * 3600_000, filter = null) {
    const nowMs = this._nowDate().getTime();
    if (sinceMs == null) return this.query({ by: ['model'], filter, now: nowMs, fromDays: true });
    const hours = Math.round(sinceMs / 3600_000);
    return this.query({ by: ['model'], hours, filter, now: nowMs, fromDays: true });
  }
}

/**
 * Format a CSV cell value, neutralising spreadsheet formula prefixes (`=`, `+`, `-`, `@`,
 * tab, CR) on non-numeric strings so client-controlled fields (User-Agent, model, tag)
 * cannot inject formulas into `--format csv`.
 */
function csvCell(v) {
  if (v == null) return '';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  let s = String(v);
  if (/^[\s\t\r\n]*[=+\-@]|^[\t\r]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function formatUsageCsv(report) {
  const dims = report.by || ['model'];
  const header = [...dims, 'requests', 'failures', 'input', 'output', 'cacheRead', 'cacheWrite', 'meteredUsd', 'listUsd', 'p50Ms', 'p95Ms'];
  const t = report.totals || report;
  const more = Object.keys(legFields(t)); // columns at the end, only when the report has them
  const lines = [[...header, ...more].join(',')];
  for (const g of report.groups || []) {
    const dimCols = dims.map((d) => csvCell(g[d] ?? ''));
    lines.push(
      [
        ...dimCols,
        g.requests,
        g.failures,
        g.input,
        g.output,
        g.cacheRead,
        g.cacheWrite,
        g.meteredUsd,
        g.listUsd,
        g.p50Ms,
        g.p95Ms,
        ...more.map((k) => g[k] ?? 0),
      ].join(','),
    );
  }
  const totalCols = dims.map((_, i) => (i === 0 ? 'total' : ''));
  lines.push(
    [
      ...totalCols,
      t.requests,
      t.failures,
      t.input,
      t.output,
      t.cacheRead,
      t.cacheWrite,
      t.meteredUsd,
      t.listUsd,
      t.p50Ms,
      t.p95Ms,
      ...more.map((k) => t[k]),
    ].join(','),
  );
  return lines.join('\n');
}

/** How a report names a configured key: its label, else its place in the key list. Never its fingerprint. */
function keyName({ label, position }) {
  return label || `(unlabelled #${position})`;
}

export function formatUsageTable(report, { spend = [], daily = [], sourceDaily = [], limits = null } = {}) {
  const dims = report.by || ['model'];
  const t = report.totals || report;
  const lines = [];
  const fmtTok = (n) => (n == null ? 'unknown' : String(n));
  const fmtCellTok = (n) => (n == null ? '-' : String(n));
  const fmtBucketUsd = (n, cell = false) => (n == null ? (cell ? '-' : 'unknown') : fmtUsd(n));
  // A bucket whose priced spend is nothing but has unpriced rows says so; mixed ones carry a '*', a lower bound a '>='.
  const cellUsd = (n, b) => {
    const base = `${b?.lowerBoundCosts && n != null ? '>=' : ''}${fmtBucketUsd(n, true)}`;
    if (!b?.unpricedRequests && !b?.unpricedLegs) return base;
    return !n && !b.lowerBoundCosts ? 'unpriced' : `${base}*`;
  };
  const blkNote = t.blocked ? `, ${t.blocked} blocked` : '';
  const unkNote = t.unknownUsage ? `, ${t.unknownUsage} unknown usage` : '';
  const unpNote = t.unpricedRequests ? ` + ${t.unpricedRequests} unpriced request(s), not counted` : '';
  const legNotes = [t.failedLegsUnknown ? `${t.failedLegsUnknown} without token counts` : '', t.unpricedLegs ? `${t.unpricedLegs} unpriced, not counted in metered` : ''].filter(Boolean);
  lines.push(
    `requests: ${t.requests} (${t.failures} failed${blkNote}${unkNote}) · tokens: ${fmtTok(t.input)} in / ${fmtTok(t.output)} out / ${fmtTok(t.cacheRead)} cache read / ${fmtTok(t.cacheWrite)} cache write${t.cacheRead || t.cacheWrite ? ` (cache read share ${t.cacheShare == null ? 'unknown' : `${(t.cacheShare * 100).toFixed(1)}%`}, saved at list price ${fmtBucketUsd(t.cacheSavingsUsd)}${unpNote})` : ''} · metered: ${t.lowerBoundCosts ? 'at least ' : ''}${fmtBucketUsd(t.meteredUsd)}${unpNote} · list-equiv: ${fmtBucketUsd(t.listUsd)} · duration: p50 ${t.p50Ms}ms / p95 ${t.p95Ms}ms`,
  );
  if (t.failedLegs) {
    lines.push(`failed legs, each counted under its own source and in no request count: ${t.failedLegs}${legNotes.length ? ` (${legNotes.join('; ')})` : ''}`);
  }
  if (t.unsplit) {
    lines.push(`tokens reported only as a total, in neither in nor out: ${t.unsplit} (${(report.groups || []).filter((g) => g.unsplit).map((g) => `${g.group} ${g.unsplit}`).join(', ')})`);
  }
  if (t.cachePlanRequests) {
    lines.push(`cache dry-run (ESTIMATE, not spent or saved): ${t.cachePlanRequests} request(s) would have cached ~${t.cachePlanTokens} tokens; estimated saving at list price if each request were reused once, write premium not subtracted ${fmtUsd(t.cachePlanSavingsUsd)}`);
  }
  const unpricedModels = (report.models || []).filter((m) => needsPrice(m) > 0);
  if (unpricedModels.length) {
    lines.push(`unpriced (no entry in the price table: tokens are counted, no dollars; add one with \`keysmith price set\`): ${unpricedModels.map((m) => `${m.model} (${needsPrice(m)})${unpricedNames(m)}`).join(', ')}`);
  }
  const allGroups = report.groups || [];
  const groups = allGroups.length > MAX_TABLE_GROUPS ? allGroups.slice(0, MAX_TABLE_GROUPS) : allGroups;
  if (groups.length) {
    lines.push('');
    const widths = dims.map((d) => maxWidth(groups, (g) => String(g[d] ?? '-').length, Math.max(d.length, 5)));
    const headDims = dims.map((d, i) => d.padEnd(widths[i])).join('  ');
    lines.push(
      `  ${headDims}  ${'req'.padStart(5)}  ${'fail'.padStart(4)}  ${'in'.padStart(9)}  ${'out'.padStart(9)}  ${'cache r'.padStart(9)}  ${'cache w'.padStart(9)}  ${'metered'.padStart(9)}  ${'list'.padStart(9)}  ${'p50'.padStart(7)}  ${'p95'.padStart(7)}`,
    );
    for (const g of groups) {
      const cols = dims.map((d, i) => String(g[d] ?? '-').padEnd(widths[i])).join('  ');
      lines.push(
        `  ${cols}  ${String(g.requests).padStart(5)}  ${String(g.failures).padStart(4)}  ${fmtCellTok(g.input).padStart(9)}  ${fmtCellTok(g.output).padStart(9)}  ${fmtCellTok(g.cacheRead).padStart(9)}  ${fmtCellTok(g.cacheWrite).padStart(9)}  ${cellUsd(g.meteredUsd, g).padStart(9)}  ${fmtBucketUsd(g.listUsd, true).padStart(9)}  ${(g.p50Ms + 'ms').padStart(7)}  ${(g.p95Ms + 'ms').padStart(7)}`,
      );
    }
    if (allGroups.length > groups.length) {
      lines.push(`  … (${allGroups.length - groups.length} more groups omitted)`);
    }
    const totalDims = dims.map((_, i) => (i === 0 ? 'total' : '').padEnd(widths[i])).join('  ');
    lines.push(
      `  ${totalDims}  ${String(t.requests).padStart(5)}  ${String(t.failures).padStart(4)}  ${fmtCellTok(t.input).padStart(9)}  ${fmtCellTok(t.output).padStart(9)}  ${fmtCellTok(t.cacheRead).padStart(9)}  ${fmtCellTok(t.cacheWrite).padStart(9)}  ${cellUsd(t.meteredUsd, t).padStart(9)}  ${fmtBucketUsd(t.listUsd, true).padStart(9)}  ${(t.p50Ms + 'ms').padStart(7)}  ${(t.p95Ms + 'ms').padStart(7)}`,
    );
  }
  if (spend && spend.length) {
    lines.push('');
    const monthly = spend.find((s) => !s.window);
    lines.push(monthly ? `spend caps (${monthly.month}, resets ${monthly.resetAt}):` : 'spend caps:');
    const w = maxWidth(spend, (s) => `${s.kind} ${s.target}`.length, 8);
    for (const s of spend) {
      const status = s.window ? windowCapLabel(s) : s.error ? `UNREADABLE (${s.error})` : s.exceeded ? 'CAPPED' : 'ok';
      lines.push(`  ${`${s.kind} ${s.target}`.padEnd(w)}  ${s.spent == null ? '?' : fmtUsd(s.spent)} / ${fmtUsd(s.cap)}  ${status}`);
    }
  }
  if (daily && daily.length) {
    lines.push('');
    lines.push(`daily caps (${daily[0].day}, resets at local midnight):`);
    const names = daily.map((d, i) => keyName({ label: d.label, position: d.position ?? i + 1 }));
    const w = Math.max(8, ...names.map((s) => s.length));
    for (let i = 0; i < daily.length; i++) {
      const d = daily[i];
      const ref = d.refused ? ` (${d.refused} refused)` : '';
      const reqText = d.perDay != null ? `${d.requests} / ${d.perDay} requests${ref}` : `${d.requests} requests${ref}`;
      const tokText = d.tokensPerDay != null ? `${d.tokens} / ${d.tokensPerDay} tokens` : '';
      const flags = [d.disabled && 'disabled', d.expired && 'expired'].filter(Boolean);
      // A row without `state` (an older sidecar, a fixture) reads the way it did before: `exceeded`.
      const state = d.state ?? (d.exceeded ? 'out' : 'ok');
      const status = flags.length ? flags.join(', ') : state === 'out' ? 'CAPPED' : state === 'near' ? 'near' : 'ok';
      const extra = [
        d.perMinute != null ? `${d.perMinute}/min` : '',
        d.expires ? (d.expired ? `(${d.expires})` : `expires ${d.expires}`) : '',
      ].filter(Boolean).join(' · ');
      lines.push(`  ${names[i].padEnd(w)}  ${[reqText, tokText].filter(Boolean).join(' · ')}  ${status}${extra ? ` · ${extra}` : ''}`);
    }
  }
  if (sourceDaily.length) {
    const local = sourceDaily.find((r) => r.dayBoundary !== 'utc');
    lines.push('', local ? `source daily caps (${local.day}, resets at local midnight):` : 'source daily caps:');
    for (const { source, adapter, requests, tokens, day, dayBoundary, resetsAt } of sourceDaily) {
      const name = source === adapter ? source : `${source} (${adapter})`;
      const parts = [];
      if (requests) parts.push(`${requests.used} / ${requests.limit} requests (${requests.percent.toFixed(1)}%)`);
      if (tokens) parts.push(`${tokens.used} / ${tokens.limit} tokens (${tokens.percent.toFixed(1)}%)`);
      if (dayBoundary === 'utc') parts.push(`UTC day ${day}, resets ${resetsAt}`);
      lines.push(`  ${name}  ${parts.join(' · ')}`);
    }
  }
  const limitLines = formatRateLimitLines(limits);
  if (limitLines.length) {
    lines.push('');
    lines.push('limits:');
    for (const l of limitLines) lines.push(`  ${l}`);
  }
  return lines.join('\n');
}

/** Take `file` with O_EXCL, retrying 2 s; a lock older than 10 s is stale. Returns the release. */
function acquireLock(file) {
  ensurePrivateDir(path.dirname(file));
  const end = Date.now() + 2000;
  for (;;) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.closeSync(fd);
      return () => { try { fs.unlinkSync(file); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(file).mtimeMs > 10000) { fs.unlinkSync(file); continue; } } catch {}
      if (Date.now() > end) throw new Error('usage record: could not take the lock');
      const t = Date.now() + 20; while (Date.now() < t) { /* brief spin */ }
    }
  }
}
