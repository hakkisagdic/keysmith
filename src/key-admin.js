// Key administration as pure functions over a configuration document. The CLI (`keysmith key …`)
// and the management panel both call these, so there is one rule set. Nothing here writes to a
// terminal or touches a file, except applyKeyChange (the one file-writing helper, for the panel).
//
// Every function takes the document and returns `{ doc, result, warnings }`; `doc` is a copy and
// the input is never mutated. Validation failures throw KeyAdminError with the text the CLI prints.
import fs from 'node:fs';
import path from 'node:path';
import { newUniqueApiKey, aliasLegs } from './config.js';
import { backupFile, writeJsonAtomic } from './config-edit.js';
import { own as gatewayOwn } from './gateway.js';
import {
  compileScope, describeParallel, describePerDay, describePerMinute, describeScope, describeTokensPerDay, describeUsdPerMonth, entryFp, hashKey,
  isKeyExpired, MAX_GLOB_WILDCARDS, globWildcards, parseKeys, parsePattern, requestDecision, unnamedPatterns,
} from './keys.js';

export class KeyAdminError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KeyAdminError';
  }
}

const fail = (msg) => {
  throw new KeyAdminError(msg);
};

const legAdapterOf = (leg) => {
  const s = String(leg);
  const i = s.indexOf('/');
  return i < 0 ? s : s.slice(0, i);
};
const legModelOf = (leg) => {
  const s = String(leg);
  const i = s.indexOf('/');
  return i < 0 ? '' : s.slice(i + 1);
};

const LABEL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

/** A key entry's scope, caps, expiry and disabled state: `deny: claude-api · 300 requests/day`. */
export function describeKey(e, opts = {}) {
  const exp = e.expires ? ` · ${isKeyExpired(e.expires) ? `expired (${e.expires})` : `expires ${e.expires}`}` : '';
  const usd = e.usdPerMonth != null ? ` · ${describeUsdPerMonth(e.usdPerMonth, opts?.monthSpend)}` : '';
  return `${describeScope(e.scope)}${e.perDay != null ? ` · ${describePerDay(e.perDay)}` : ''}${e.tokensPerDay != null ? ` · ${describeTokensPerDay(e.tokensPerDay)}` : ''}${e.perMinute != null ? ` · ${describePerMinute(e.perMinute)}` : ''}${e.parallel != null ? ` · ${describeParallel(e.parallel)}` : ''}${usd}${exp}${e.disabled ? ' · disabled' : ''}${e.admin ? ' · admin (panel)' : ''}${e.hashed ? ' · hashed (sha256)' : ''}`;
}

/** A private copy of `doc` with `auth.keys` guaranteed to be a list. */
function working(doc) {
  const next = structuredClone(doc ?? {});
  next.auth = next.auth || { enabled: true, keys: [] };
  if (next.auth.keys == null) next.auth.keys = [];
  if (!Array.isArray(next.auth.keys)) fail('auth.keys is not a list — fix it by hand first');
  return next;
}

function checkLabel(doc, label, ownFp) {
  if (typeof label !== 'string' || !LABEL.test(label) || /^ks_/i.test(label)) {
    fail('a key label is 1–32 letters, digits, ".", "_" or "-", starting with a letter or digit, and not ks_… (a label is printed; a key never is)');
  }
  const taken = parseKeys(doc.auth.keys).entries.find((e) => e.label === label && e.fp !== ownFp);
  if (taken) fail(`key fp:${taken.fp} is labelled "${label}" already — a label names one key`);
}

/**
 * Every pattern has to parse, and name something this config has. `allowUnknown` saves unknown
 * ones anyway (with a warning). Warnings come back in the order they were found.
 */
function checkScopePatterns(doc, patterns, field, { allowUnknown, force }, warnings) {
  const parsed = [];
  for (const raw of patterns) {
    if (typeof raw === 'string' && globWildcards(raw) > MAX_GLOB_WILDCARDS) {
      fail(`--${field}: pattern ${JSON.stringify(raw)} has more than ${MAX_GLOB_WILDCARDS} wildcards (\`*\`); use fewer`);
    }
    try {
      parsed.push({ raw, pattern: parsePattern(raw) });
    } catch (e) {
      fail(`--${field}: ${e.message}`);
    }
  }
  const problems = unnamedPatterns(doc, patterns);
  if (problems.length) {
    if (!allowUnknown) {
      fail(
        `not saved: --${field} ${problems.join('; ')}.\n  adapters: ${Object.keys(doc.adapters || {}).join(', ') || 'none'}\n  aliases : ${Object.keys(doc.aliases || {}).join(', ') || 'none'}\n  A ${field === 'deny' ? 'deny pattern that names nothing keeps nothing out' : 'pattern that names nothing lets nothing in'}; --allow-unknown saves it anyway${force ? ' (--force only replaces the --out file)' : ''}.`,
      );
    }
    for (const p of problems) warnings.push({ stderr: true, message: `! --${field} ${p} — saved anyway (--allow-unknown)` });
  }
  if (field === 'allow') {
    const compiled = compileScope({ allow: patterns });
    const warnedAliases = new Set();
    for (const { raw, pattern } of parsed) {
      if (pattern.kind !== 'alias') continue;
      for (const alias of Object.keys(doc.aliases || {})) {
        if (!pattern.re.test(alias) || warnedAliases.has(alias)) continue;
        const legs = aliasLegs(doc, alias);
        if (!legs.length) continue;
        const reachable = legs.some((leg) => {
          const id = legAdapterOf(leg);
          const model = legModelOf(leg);
          return requestDecision(compiled, id, gatewayOwn(doc.adapters, id) ? doc.adapters[id] : null, model).ok;
        });
        if (!reachable) {
          warnedAliases.add(alias);
          warnings.push({ stderr: true, message: `! --allow "${raw}": alias "${alias}" also checks each leg against --allow, and none of its legs (${legs.join(', ')}) is in --allow yet` });
        }
      }
    }
  }
  if (field === 'deny') {
    for (const { raw, pattern } of parsed) {
      if (pattern.kind === 'glob' && pattern.glob.includes('/') && !pattern.glob.includes('*')) {
        warnings.push({ stderr: true, message: `! --deny "${raw}" is an exact-model deny: dated snapshots, effort suffixes or model variants may not match it — consider a wildcard such as "${raw}*" or denying the whole adapter` });
      }
    }
  }
}

/**
 * The stdout lines that follow a write: what a zero cap or a past expiry does, and what a cap
 * counts. `!` lines are also returned as warnings. `lines` keeps the order the CLI prints.
 */
function limitLines({ allow, perDay, tokensPerDay, perMinute, usdPerMonth, expires, disabled }, warnings) {
  const lines = [];
  const warnLine = (s) => {
    lines.push(s);
    warnings.push({ stderr: false, message: s });
  };
  if (allow && !allow.length) warnLine('! an empty --allow: this key reaches nothing');
  if (perDay === 0) warnLine('! --per-day 0: every request of this key is refused (429) until the cap is raised or lifted');
  if (perDay !== undefined) lines.push('  the cap counts every request this key makes in a local calendar day — each face, adapter and alias, failures included — and starts again at local midnight');
  if (tokensPerDay === 0) warnLine('! --tokens-per-day 0: every request of this key is refused (429) until the cap is raised or lifted');
  if (tokensPerDay !== undefined) lines.push('  the cap counts the tokens this key spends in a local calendar day (reported, else estimated from bytes; cache hits are free) and starts again at local midnight; a request already running may overshoot it by its own size');
  if (perMinute === 0) warnLine('! --per-minute 0: every request of this key is refused (429) until the limit is raised or lifted');
  if (usdPerMonth !== undefined) lines.push('  the budget counts metered USD this key spends across every adapter and account per UTC calendar month (unpriced rows add nothing) and resets on the 1st of the next UTC month');
  if (expires !== undefined && isKeyExpired(expires)) warnLine(`! --expires ${expires} is already in the past: every request of this key is refused (401)`);
  if (disabled) warnLine('! --disable: every request of this key is refused (403) until --enable is run');
  return lines;
}

/**
 * Add a key. `hash` stores only the SHA-256 `keyHash`. The new key's value is returned once in
 * `result.secret` and appears nowhere in `doc` unless `hash` is false (then it is the entry itself,
 * as it always was). Throws KeyAdminError.
 */
export function addKey(doc, opts = {}) {
  const { label, allow, deny, perDay, tokensPerDay, perMinute, parallel, usdPerMonth, expires, hash, disabled, admin, allowUnknown, force } = opts;
  const next = working(doc);
  const warnings = [];
  if (label !== undefined) checkLabel(next, label, null);
  if (allow) checkScopePatterns(next, allow, 'allow', { allowUnknown, force }, warnings);
  if (deny) checkScopePatterns(next, deny, 'deny', { allowUnknown, force }, warnings);
  const secret = newUniqueApiKey(next.auth.keys.map(entryFp).filter(Boolean));
  const extra = {
    ...(label !== undefined ? { label } : {}),
    ...(allow ? { allow } : {}),
    ...(deny ? { deny } : {}),
    ...(perDay !== undefined ? { perDay } : {}),
    ...(tokensPerDay !== undefined ? { tokensPerDay } : {}),
    ...(perMinute !== undefined ? { perMinute } : {}),
    ...(parallel !== undefined ? { parallel } : {}),
    ...(usdPerMonth !== undefined ? { usdPerMonth } : {}),
    ...(expires !== undefined ? { expires } : {}),
    ...(disabled ? { disabled: true } : {}),
    ...(admin ? { admin: true } : {}),
  };
  const asObject = !!hash || Object.keys(extra).length > 0;
  const entry = hash ? { keyHash: hashKey(secret), ...extra } : asObject ? { key: secret, ...extra } : secret;
  const parsed = parseKeys([entry]);
  if (parsed.issues.length) fail(`not added: ${parsed.issues[0]}`);
  next.auth.keys.push(entry);
  const parsedEntry = parsed.entries[0];
  const lines = limitLines({ allow, perDay, tokensPerDay, perMinute, usdPerMonth, expires, disabled }, warnings);
  return {
    doc: next,
    result: {
      secret,
      entry,
      fp: parsedEntry.fp,
      parsed: parsedEntry,
      hashed: !!hash,
      describe: typeof entry === 'object' ? `  ${entry.label ? `label ${entry.label} · ` : ''}${describeKey(parsedEntry)}` : null,
      lines,
    },
    warnings,
  };
}

/** The one entry `fp` names; throws when none or several do. */
export function findKey(doc, fp) {
  const keys = working(doc).auth.keys;
  const at = keys.map((x, i) => (entryFp(x) === fp ? i : -1)).filter((i) => i >= 0);
  if (!at.length) fail(`no key matched fp:${fp} — \`keysmith key list\` shows each key's fingerprint`);
  if (at.length > 1) fail(`fp:${fp} matches ${at.length} entries — \`keysmith key list\` says which; leave one`);
  return at[0];
}

/**
 * Change what key `fp` may reach and its limits. `changes`: label, noLabel, allow, deny, noAllow,
 * noDeny, clear, perDay, noPerDay, tokensPerDay, noTokensPerDay, perMinute, noPerMinute, parallel,
 * noParallel, usdPerMonth, noUsdPerMonth, expires, noExpires, disable, enable, allowUnknown, force.
 * Numbers and the normalised expiry come in parsed; flag text is the caller's.
 */
export function scopeKey(doc, fp, changes = {}) {
  const c = changes;
  const next = working(doc);
  const i = findKey(next, fp);
  const cur = next.auth.keys[i];
  const warnings = [];
  if (c.tokensPerDay !== undefined && c.noTokensPerDay) fail('--tokens-per-day sets the token cap, --no-tokens-per-day lifts it: one of them');
  if (c.perDay !== undefined && c.noPerDay) fail('--per-day sets the daily cap, --no-per-day lifts it: one of them');
  if (c.parallel !== undefined && c.noParallel) fail('--parallel sets the concurrent-request cap, --no-parallel lifts it: one of them');
  if (c.usdPerMonth !== undefined && c.noUsdPerMonth) fail('--usd-per-month sets the monthly budget, --no-usd-per-month lifts it: one of them');
  if (c.allow && (c.noAllow || c.clear)) fail('--allow sets the allow-list, --no-allow and --clear drop it: one of them');
  if (c.deny && (c.noDeny || c.clear)) fail('--deny sets the deny-list, --no-deny and --clear drop it: one of them');
  if (c.label === true) fail('--label takes a name');
  if (c.allow) checkScopePatterns(next, c.allow, 'allow', c, warnings);
  if (c.deny) checkScopePatterns(next, c.deny, 'deny', c, warnings);
  const e = typeof cur === 'string' ? { key: cur } : { ...cur };
  if (c.label !== undefined) {
    checkLabel(next, c.label, fp);
    e.label = c.label;
  }
  if (c.noLabel) delete e.label;
  if (c.clear || c.noAllow) delete e.allow;
  if (c.clear || c.noDeny) delete e.deny;
  if (c.allow) e.allow = c.allow;
  if (c.deny) e.deny = c.deny;
  if (c.noPerDay) delete e.perDay;
  if (c.perDay !== undefined) e.perDay = c.perDay;
  if (c.noTokensPerDay) delete e.tokensPerDay;
  if (c.tokensPerDay !== undefined) e.tokensPerDay = c.tokensPerDay;
  if (c.noPerMinute) delete e.perMinute;
  if (c.perMinute !== undefined) e.perMinute = c.perMinute;
  if (c.noParallel) delete e.parallel;
  if (c.parallel !== undefined) e.parallel = c.parallel;
  if (c.noUsdPerMonth) delete e.usdPerMonth;
  if (c.usdPerMonth !== undefined) e.usdPerMonth = c.usdPerMonth;
  if (c.noExpires) delete e.expires;
  if (c.expires !== undefined) e.expires = c.expires;
  if (c.enable) delete e.disabled;
  if (c.disable) e.disabled = true;
  // Back to a bare string when nothing but the key is left: the form every reader knows.
  const entry = Object.keys(e).length === 1 && Object.hasOwn(e, 'key') ? e.key : e;
  const parsed = parseKeys([entry]);
  if (parsed.issues.length) fail(`not saved: ${parsed.issues[0]}`);
  next.auth.keys[i] = entry;
  const parsedEntry = parsed.entries[0];
  const lines = limitLines({ allow: c.allow, perDay: c.perDay, tokensPerDay: c.tokensPerDay, perMinute: c.perMinute, usdPerMonth: c.usdPerMonth, expires: c.expires, disabled: c.disable }, warnings);
  // The key's own form changed: a script that reads it with jq has to know.
  const objectNow = i === 0 && typeof entry === 'object' && typeof cur === 'string';
  if (objectNow) lines.push('  auth.keys[0] is an object now: a script that reads the key with jq takes .auth.keys[0] | .key? // .');
  return {
    doc: next,
    result: {
      index: i,
      entry,
      fp,
      parsed: parsedEntry,
      describe: `fp:${fp}${parsedEntry.label ? ` (${parsedEntry.label})` : ''}: ${describeKey(parsedEntry)}`,
      objectNow,
      lines,
    },
    warnings,
  };
}

/** Remove every entry with fingerprint `fp`. No match: `doc` comes back unchanged, `result.removed` empty. */
export function revokeKey(doc, fp) {
  const next = working(doc);
  const before = next.auth.keys.length;
  const removed = next.auth.keys.filter((x) => entryFp(x) === fp);
  next.auth.keys = next.auth.keys.filter((x) => !removed.includes(x));
  return { doc: removed.length ? next : structuredClone(doc ?? {}), result: { removed, before, after: next.auth.keys.length }, warnings: [] };
}

/** Suspend (true) or restore (false) key `fp`. */
export function setDisabled(doc, fp, disabled) {
  return scopeKey(doc, fp, disabled ? { disable: true } : { enable: true });
}

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 3_000;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function takeLock(lock) {
  const t0 = Date.now();
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', 0o600));
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(lock);
      } catch { /* gone already */ }
      if (Date.now() - t0 > LOCK_WAIT_MS) throw new KeyAdminError(`${path.basename(lock)} is held by another writer — try again`);
      sleepSync(25);
    }
  }
}

/**
 * Read `file` (JSON), run `fn(doc)` → `{ doc, result, warnings }`, and write `doc` back: under a
 * lock, with an optional backup (`backup: true`), atomically, 0600. `signal()` runs only after
 * the write. If `fn` throws, the file is untouched and no lock is left.
 */
export function applyKeyChange(file, fn, { backup = false, signal } = {}) {
  const lock = `${file}.lock`;
  takeLock(lock);
  let res;
  let backupPath = null;
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    res = fn(doc);
    if (backup) backupPath = backupFile(file);
    writeJsonAtomic(file, res.doc);
  } finally {
    try { fs.unlinkSync(lock); } catch { /* already gone */ }
  }
  const signalled = typeof signal === 'function' ? !!signal() : false;
  return { ...res, backup: backupPath, signalled };
}
