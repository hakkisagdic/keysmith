import crypto from 'node:crypto';
import { parseDataPolicyRequirement } from './data-policy.js';
import { fingerprint } from './redact.js';

/**
 * Gateway keys, and what each one may reach.
 *
 * `auth.keys` holds a bare key — the form every keysmith before scopes wrote, and still the
 * form of a key nobody scoped: it reaches every adapter and every alias — or an object:
 *
 *   { "key": "ks_…", "label": "ada", "allow": ["agy", "alias:argon"], "deny": ["claude-api"] }
 *
 * A pattern is one of:
 *
 *   claude-api               an adapter id: every model of that adapter
 *   agy/*  google/gemini-3.8-*   a glob over `adapter/model`; `*` is any run of characters, `/` included
 *   alias:argon  alias:*     an alias, by name (a glob too)
 *
 * No `allow` means everything that is not denied; an `allow` list means only what it names.
 * `deny` wins over `allow`. An alias is two checks: the key may name the alias, and then each
 * leg is checked on its own — a leg outside the scope is skipped, never run, and the request
 * is refused (403) only when no leg is left. So an alias that later gains a `claude-api` leg
 * still cannot take a key that is denied `claude-api` there.
 *
 * An entry may also carry a daily cap (`"perDay": 300`, counted per local calendar day), a
 * daily token cap (`"tokensPerDay": 200000`), a rolling 60-second limit (`"perMinute": 30`), a
 * per-key concurrent metered-POST limit (`"parallel": 4`, 1..256), a monthly metered USD budget
 * (`"usdPerMonth": 25.00`, > 0, up to 2 decimals, max 100000), an ISO expiry date or date-time
 * (`"expires": "2027-01-31"` or `"2027-01-31T00:00:00Z"`, where a date alone means `00:00` UTC),
 * a suspend switch (`"disabled": true`, refusing requests with 403 without deleting the key),
 * and `requireDataPolicy`, which constrains the sources that may receive a model request.
 * None of these are part of the scope: a key with limits and no lists is still unscoped, and
 * `key scope --clear` leaves them where they are.
 *
 * Fails closed: an entry with a field keysmith does not know (`"alow"` would otherwise read as
 * "no allow list"), a list that is not a list of patterns, a cap or limit that is not valid,
 * a malformed `expires`, `requireDataPolicy` or non-boolean `disabled`, or the same key twice with
 * two different scopes, caps, limits, expiries, disabled states or data policies, leaves that key reaching
 * nothing until the config is fixed — and says so in `doctor`, on the status page and in
 * `keysmith key list`. Nothing here ever puts a key in a message: a key is named by its
 * fingerprint.
 */

const ENTRY_FIELDS = new Set(['key', 'keyHash', 'label', 'allow', 'deny', 'permissions', 'perDay', 'tokensPerDay', 'perMinute', 'parallel', 'usdPerMonth', 'expires', 'disabled', 'admin', 'requireDataPolicy']);

/** A key string out of an `auth.keys` entry, or null. */
export function keyOf(entry) {
  if (typeof entry === 'string') return entry || null;
  if (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.key === 'string' && entry.key) return entry.key;
  return null;
}

export function scopeAllowsBatch(scope) {
  return !scope?.invalid && scope?.permissions?.includes('batch') === true;
}

/** SHA-256 hex digest of a key string. */
export function hashKey(key) {
  return crypto.createHash('sha256').update(String(key || '')).digest('hex');
}

/** A SHA-256 hex digest out of an `auth.keys` entry (`{ keyHash }`), or null. */
export function keyHashOf(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry) && typeof entry.keyHash === 'string') {
    const h = entry.keyHash.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(h)) return h;
  }
  return null;
}

/** Fingerprint of an `auth.keys` entry (plaintext or hashed), or null. */
export function entryFp(entry) {
  const k = keyOf(entry);
  if (k) return fingerprint(k);
  const h = keyHashOf(entry);
  if (h) return h.slice(0, 8);
  return null;
}

/** Every key string in an `auth.keys` list, entries of either form. */
export function keyStrings(list) {
  return (Array.isArray(list) ? list : []).map(keyOf).filter(Boolean);
}

/**
 * Whether a config's auth is on: only literal `false` disables auth.
 * Any other value (`true`, `undefined`, `0`, `null`, `""`), or an empty/malformed key list,
 * keeps auth on (failing closed rather than opening a keyless gateway).
 */
export function authEnabled(cfg) {
  return cfg?.auth?.enabled !== false;
}

function normaliseModelPart(m) {
  return String(m ?? '')
    .trim()
    .split('/')
    .filter((seg) => seg && seg !== '.')
    .join('/')
    .toLowerCase();
}

export function parsePattern(raw) {
  if (typeof raw !== 'string' || !raw || /\s/.test(raw)) throw new Error(`not a scope pattern: ${JSON.stringify(raw)} — an adapter id, an adapter/model glob or alias:<name>`);
  if (raw.startsWith('alias:')) {
    const glob = raw.slice('alias:'.length);
    if (!glob) throw new Error('"alias:" names an alias, e.g. alias:argon');
    return { text: raw, kind: 'alias', glob, re: globRe(glob) };
  }
  if (raw.includes('/') || raw.includes('*')) {
    const slash = raw.indexOf('/');
    const normGlob = slash >= 0
      ? `${raw.slice(0, slash)}/${normaliseModelPart(raw.slice(slash + 1))}`
      : raw.toLowerCase();
    return { text: raw, kind: 'glob', glob: raw, re: globRe(raw), normRe: globRe(normGlob) };
  }
  return { text: raw, kind: 'adapter', id: raw };
}

/** Most wildcards (runs of `*` count once) a scope pattern may have when it is written. */
export const MAX_GLOB_WILDCARDS = 8;

export function globWildcards(glob) {
  return glob.replace(/\*+/g, '*').split('*').length - 1;
}

/**
 * Linear-time glob matcher: `*` matches any run of characters (newlines too), everything else is
 * literal. Same answers as the anchored regex it replaces. Returns an object with `test(name)`.
 */
function globRe(glob) {
  const parts = glob.split('*');
  const first = parts[0];
  const last = parts[parts.length - 1];
  const middle = parts.slice(1, -1).filter(Boolean);
  if (parts.length === 1) return { test: (name) => name === glob };
  return {
    test(name) {
      name = String(name);
      if (name.length < first.length + last.length) return false;
      if (!name.startsWith(first) || !name.endsWith(last)) return false;
      let pos = first.length;
      const end = name.length - last.length;
      for (const m of middle) {
        const at = name.indexOf(m, pos);
        if (at < 0 || at + m.length > end) return false;
        pos = at + m.length;
      }
      return true;
    },
  };
}

/** Some string that starts with `prefix` matches `glob`. */
export function globCanStartWith(glob, prefix) {
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === '*') return true;
    if (i >= prefix.length) return true;
    if (glob[i] !== prefix[i]) return false;
  }
  return glob.length >= prefix.length;
}

/** Every string that starts with `prefix` matches `glob`. */
function globCoversAll(p, prefix) {
  return p.glob.endsWith('*') && p.re.test(prefix);
}

function patternList(value, field) {
  if (!Array.isArray(value)) throw new Error(`"${field}" must be a list of patterns, e.g. ["agy", "alias:argon"]`);
  return value.map((v) => parsePattern(v));
}

/**
 * The scope an `auth.keys` entry carries: null when it carries none (a bare key, or an object
 * with neither list nor permissions), otherwise a compiled scope.
 * Throws on what cannot be read; parseKeys turns that into a scope that reaches nothing.
 */
export function compileScope(entry) {
  if (typeof entry === 'string') return null;
  for (const field of Object.keys(entry)) {
    if (!ENTRY_FIELDS.has(field)) throw new Error(`unknown field "${field}" (a key entry has ${[...ENTRY_FIELDS].join(', ')})`);
  }
  if (entry.label != null && typeof entry.label !== 'string') throw new Error('"label" must be a string');
  perDayOf(entry);
  tokensPerDayOf(entry);
  perMinuteOf(entry);
  parallelOf(entry);
  usdPerMonthOf(entry);
  expiresOf(entry);
  disabledOf(entry);
  adminOf(entry);
  const allow = entry.allow === undefined ? null : patternList(entry.allow, 'allow');
  const deny = entry.deny === undefined ? [] : patternList(entry.deny, 'deny');
  const permissions = entry.permissions === undefined ? [] : entry.permissions;
  if (!Array.isArray(permissions) || permissions.some((p) => p !== 'batch')) {
    throw new Error('"permissions" must be a list of supported permissions ("batch")');
  }
  if (!allow && !deny.length && !permissions.length) return null;
  return { allow, deny, ...(permissions.length ? { permissions: ['batch'] } : {}), invalid: null };
}

const NOTHING = (why) => ({ allow: [], deny: [], invalid: why });

/**
 * The daily cap an `auth.keys` entry carries: a whole number of requests (0 refuses every one),
 * or null for none. Throws on anything else — `"300"`, `-1`, `1.5` — which parseKeys turns into
 * a key that reaches nothing: a cap that cannot be read must not read as "no cap".
 */
export function perDayOf(entry) {
  if (!entry || typeof entry !== 'object' || entry.perDay === undefined) return null;
  const n = entry.perDay;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`"perDay" must be a whole number of requests, e.g. 300 (got ${JSON.stringify(n)})`);
  return n;
}

/** One line for a cap: `300 requests/day`, or '' for none. */
export function describePerDay(perDay) {
  return perDay == null ? '' : `${perDay} request${perDay === 1 ? '' : 's'}/day`;
}

/**
 * The daily token cap an `auth.keys` entry carries: a whole number of tokens (0 refuses every
 * request), or null for none. Throws on anything else so parseKeys fails closed.
 */
export function tokensPerDayOf(entry) {
  if (!entry || typeof entry !== 'object' || entry.tokensPerDay === undefined) return null;
  const n = entry.tokensPerDay;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`"tokensPerDay" must be a whole number of tokens, e.g. 200000 (got ${JSON.stringify(n)})`);
  return n;
}

/** One line for a token cap: `200000 tokens/day`, or '' for none. */
export function describeTokensPerDay(tokensPerDay) {
  return tokensPerDay == null ? '' : `${tokensPerDay} token${tokensPerDay === 1 ? '' : 's'}/day`;
}

/**
 * The rolling 60-second request limit an `auth.keys` entry carries: a whole number of requests
 * (0 refuses every one), or null for none. Throws on anything else so parseKeys fails closed.
 */
export function perMinuteOf(entry) {
  if (!entry || typeof entry !== 'object' || entry.perMinute === undefined) return null;
  const n = entry.perMinute;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`"perMinute" must be a whole number of requests, e.g. 30 (got ${JSON.stringify(n)})`);
  return n;
}

/** One line for a per-minute limit: `30 requests/minute`, or '' for none. */
export function describePerMinute(perMinute) {
  return perMinute == null ? '' : `${perMinute} request${perMinute === 1 ? '' : 's'}/minute`;
}

/**
 * The concurrent metered-POST cap an `auth.keys` entry carries: a whole number from 1 to 256,
 * or null for none. Throws on anything else so parseKeys fails closed.
 */
export function parallelOf(entry) {
  if (!entry || typeof entry !== 'object' || entry.parallel === undefined) return null;
  const n = entry.parallel;
  if (!Number.isSafeInteger(n) || n < 1 || n > 256) {
    throw new Error(`"parallel" must be a whole number from 1 to 256, e.g. 4 (got ${JSON.stringify(n)})`);
  }
  return n;
}

/** One line for a concurrency cap: `parallel 4`, or '' for none. */
export function describeParallel(parallel) {
  return parallel == null ? '' : `parallel ${parallel}`;
}

function fmtUsdAmount(n) {
  const v = Number(n) || 0;
  const fixed6 = v.toFixed(6).replace(/0+$/, '');
  const [, dec = ''] = fixed6.split('.');
  return `$${dec.length <= 2 ? v.toFixed(2) : fixed6}`;
}

/**
 * The monthly USD budget an `auth.keys` entry carries: a number > 0 with at most 2 decimals,
 * up to 100000, or null for none. Throws on anything else so parseKeys fails closed.
 */
export function usdPerMonthOf(entry) {
  if (!entry || typeof entry !== 'object' || entry.usdPerMonth === undefined) return null;
  const n = entry.usdPerMonth;
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0 || n > 100_000) {
    throw new Error(`"usdPerMonth" must be a positive number up to 100000 with at most 2 decimals, e.g. 25.00 (got ${JSON.stringify(n)})`);
  }
  const cents = Math.round(n * 100);
  if (cents < 1 || cents > 10_000_000 || Math.abs(n * 100 - cents) > 1e-7) {
    throw new Error(`"usdPerMonth" must have at most 2 decimal places, e.g. 25.00 (got ${JSON.stringify(n)})`);
  }
  return cents / 100;
}

/** One line for a monthly USD budget: `$25.00/month` or `$4.20 / $25.00/month`, or '' for none. */
export function describeUsdPerMonth(usdPerMonth, monthSpend = undefined) {
  if (usdPerMonth == null) return '';
  const capStr = `$${Number(usdPerMonth).toFixed(2)}/month`;
  if (monthSpend === undefined) return capStr;
  if (monthSpend == null || monthSpend.error || monthSpend.spent == null) return `unreadable / ${capStr}`;
  return `${fmtUsdAmount(monthSpend.spent)} / ${capStr}`;
}

const ISO_EXPIRES_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2}))?)?$/;

/**
 * The expiry an `auth.keys` entry carries: an ISO date (`YYYY-MM-DD`, treated as 00:00 UTC) or
 * full ISO date-time, or null for none. Throws on anything else (`"tomorrow"`, invalid calendar
 * dates, non-strings) so parseKeys fails closed.
 */
export function expiresOf(entry) {
  if (!entry || typeof entry !== 'object' || entry.expires === undefined) return null;
  const raw = entry.expires;
  if (typeof raw !== 'string') {
    throw new Error(`"expires" must be an ISO date or date-time, e.g. "2027-01-31" or "2027-01-31T00:00:00Z" (got ${JSON.stringify(raw)})`);
  }
  const m = ISO_EXPIRES_RE.exec(raw);
  if (!m) {
    throw new Error(`"expires" must be an ISO date or date-time, e.g. "2027-01-31" or "2027-01-31T00:00:00Z" (got ${JSON.stringify(raw)})`);
  }
  const [, ys, mos, ds, hs, mis, ss, , ohs, omis] = m;
  const [y, mo, d] = [Number(ys), Number(mos), Number(ds)];
  const cal = new Date(0);
  cal.setUTCFullYear(y, mo - 1, d);
  if (cal.getUTCFullYear() !== y || cal.getUTCMonth() !== mo - 1 || cal.getUTCDate() !== d) {
    throw new Error(`"expires" is not a valid calendar date: ${JSON.stringify(raw)}`);
  }
  if (hs !== undefined) {
    const [h, mi, s] = [Number(hs), Number(mis), ss !== undefined ? Number(ss) : 0];
    if (h > 23 || mi > 59 || s > 59) {
      throw new Error(`"expires" has an out-of-range time: ${JSON.stringify(raw)}`);
    }
  }
  if (ohs !== undefined && (Number(ohs) > 23 || Number(omis) > 59)) {
    throw new Error(`"expires" has an out-of-range UTC offset: ${JSON.stringify(raw)}`);
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) {
    throw new Error(`"expires" must be an ISO date or date-time, e.g. "2027-01-31" or "2027-01-31T00:00:00Z" (got ${JSON.stringify(raw)})`);
  }
  return raw;
}

/** Whether a validated ISO `expires` string is at or past `now` (ms). */
export function isKeyExpired(expires, now = Date.now()) {
  if (typeof expires !== 'string' || !expires) return false;
  const ms = Date.parse(expires);
  return Number.isFinite(ms) && now >= ms;
}

/** Whether an `auth.keys` entry is disabled (`true` / `false`); throws on non-booleans. */
export function disabledOf(entry) {
  if (!entry || typeof entry !== 'object' || entry.disabled === undefined) return false;
  if (typeof entry.disabled !== 'boolean') {
    throw new Error(`"disabled" must be a boolean, true or false (got ${JSON.stringify(entry.disabled)})`);
  }
  return entry.disabled;
}

/** Whether an `auth.keys` entry may use the management panel's write endpoints (`admin: true`); throws on non-booleans. */
export function adminOf(entry) {
  if (!entry || typeof entry !== 'object' || entry.admin === undefined) return false;
  if (typeof entry.admin !== 'boolean') throw new Error(`"admin" must be a boolean, true or false (got ${JSON.stringify(entry.admin)})`);
  return entry.admin;
}

/**
 * `auth.keys` as the gateway uses it:
 * `{ entries: [{ key, keyHash, hashed, label, fp, scope, perDay, tokensPerDay, perMinute, parallel, usdPerMonth, expires, disabled, admin, requireDataPolicy }], issues }`.
 * An entry with no usable key is left out (and named in `issues`); one whose scope or limits cannot
 * be read stays in — it authenticates, so its client hears a 403 that says why, not a 401 — with
 * a scope that reaches nothing.
 */
export function parseKeys(list) {
  const entries = [];
  const issues = [];
  if (list != null && !Array.isArray(list)) {
    issues.push('auth.keys is not a list — no key opens this gateway');
    return { entries, issues };
  }
  for (const [i, item] of (list || []).entries()) {
    const key = keyOf(item);
    const keyHash = key ? null : keyHashOf(item);
    if (!key && !keyHash) {
      issues.push(`auth.keys[${i}] holds no key — ignored`);
      continue;
    }
    const fp = key ? fingerprint(key) : keyHash.slice(0, 8);
    const hashed = !key && !!keyHash;
    const label = item && typeof item === 'object' && typeof item.label === 'string' ? item.label : null;
    let scope;
    let perDay = null;
    let tokensPerDay = null;
    let perMinute = null;
    let parallel = null;
    let usdPerMonth = null;
    let expires = null;
    let disabled = false;
    let admin = false;
    let requireDataPolicy = null;
    try {
      if (item && typeof item === 'object' && item.key != null && item.keyHash != null) {
        const h = keyHashOf(item);
        if (!h || hashKey(key) !== h) throw new Error('"key" and "keyHash" do not match');
      }
      requireDataPolicy = Object.hasOwn(item, 'requireDataPolicy') ? parseDataPolicyRequirement(item.requireDataPolicy) : null;
      scope = compileScope(item);
      perDay = perDayOf(item);
      tokensPerDay = tokensPerDayOf(item);
      perMinute = perMinuteOf(item);
      parallel = parallelOf(item);
      usdPerMonth = usdPerMonthOf(item);
      expires = expiresOf(item);
      disabled = disabledOf(item);
      admin = adminOf(item);
    } catch (e) {
      scope = NOTHING(e.message);
      issues.push(`key fp:${fp}${label ? ` (${label})` : ''}: ${e.message} — it reaches nothing until that is fixed`);
    }
    if (scope && typeof scope === 'object') {
      Object.defineProperty(scope, '_fp', { value: fp, enumerable: false, configurable: true });
    }
    entries.push({ key: key || null, keyHash: keyHash || null, hashed, label, fp, scope, perDay, tokensPerDay, perMinute, parallel, usdPerMonth, expires, disabled, admin, requireDataPolicy });
  }
  // The same key twice: the gateway would match the first entry, and a hand edit that adds an
  // less restricted copy above a more restricted one would quietly widen it.
  const byKey = new Map();
  for (const e of entries) {
    const id = e.key ? hashKey(e.key) : e.keyHash;
    byKey.set(id, [...(byKey.get(id) || []), e]);
  }
  for (const [, same] of byKey) {
    if (same.length < 2) continue;
    const scopes = new Set(same.map((e) => JSON.stringify(scopeText(e.scope))));
    const caps = new Set(same.map((e) => e.perDay));
    const tcaps = new Set(same.map((e) => e.tokensPerDay));
    const rpms = new Set(same.map((e) => e.perMinute));
    const parallels = new Set(same.map((e) => e.parallel));
    const usdCaps = new Set(same.map((e) => e.usdPerMonth));
    const expiries = new Set(same.map((e) => e.expires));
    const disableds = new Set(same.map((e) => e.disabled));
    const admins = new Set(same.map((e) => e.admin));
    const policies = new Set(same.map((e) => JSON.stringify(e.requireDataPolicy)));
    if (scopes.size < 2 && caps.size < 2 && tcaps.size < 2 && rpms.size < 2 && parallels.size < 2 && usdCaps.size < 2 && expiries.size < 2 && disableds.size < 2 && admins.size < 2 && policies.size < 2) continue;
    const what =
      scopes.size > 1
        ? 'different scopes'
        : caps.size > 1
          ? 'different daily caps'
          : tcaps.size > 1
            ? 'different token caps'
            : rpms.size > 1
              ? 'different per-minute limits'
              : parallels.size > 1
                ? 'different parallel limits'
                : usdCaps.size > 1
                  ? 'different monthly USD caps'
                  : expiries.size > 1
                    ? 'different expiry dates'
                    : disableds.size > 1
                      ? 'different disabled states'
                      : admins.size > 1
                        ? 'different admin flags'
                        : 'different data policy requirements';
    for (const e of same) {
      e.scope = NOTHING(`listed ${same.length} times with ${what}`);
      e.usdPerMonth = null;
      e.disabled = false;
      e.admin = false;
      e.expires = null;
    }
    issues.push(`key fp:${same[0].fp} is listed ${same.length} times with ${what} — it reaches nothing until one entry is left`);
  }
  return { entries, issues };
}

const OK = Object.freeze({ ok: true });
const no = (reason) => ({ ok: false, reason });

function invalidReason(scope) {
  return `the scope of this key is invalid in the config (${scope.invalid}), so it reaches nothing until that is fixed`;
}

/**
 * May a key with `scope` reach adapter `adapterId` for `models` — the model as requested and,
 * when the adapter's `modelMap` rewrites it, as sent upstream? An adapter-id pattern takes
 * every model of the adapter; a glob has to hold for every form (and any form it matches is
 * enough for a deny), so a mapped name never carries a request past a model it names.
 *
 * `spellings` are other names the upstream answers to for the same model (`models/gemini-4-argon`
 * for Google's `gemini-4-argon`, see modelSpellings): a deny that matches any of them holds. They
 * are not held to the allow-list — a name the key was not given is refused, not widened.
 *
 * A request that names no model (and whose adapter has no `defaultModel`) leaves the choice to
 * the upstream. A key that may reach only part of the adapter cannot vouch for that choice, so
 * it is refused: it names the model.
 */
export function targetDecision(scope, adapterId, models = [''], { spellings = [] } = {}) {
  if (!scope) return OK;
  if (scope.invalid) return no(invalidReason(scope));
  const forms = [...new Set(models.map((m) => `${adapterId}/${m ?? ''}`))];
  const allModels = [...models, ...spellings];
  const denyForms = [...new Set([
    ...allModels.map((m) => `${adapterId}/${m ?? ''}`),
    ...allModels.map((m) => `${adapterId}/${normaliseModelPart(m)}`),
  ])];
  const hits = (p, form) => (p.kind === 'adapter' ? p.id === adapterId : p.kind === 'glob' ? p.re.test(form) : false);
  const hitsDeny = (p, form) => (p.kind === 'adapter' ? p.id === adapterId : p.kind === 'glob' ? (p.re.test(form) || (p.normRe ? p.normRe.test(form) : false)) : false);
  for (const p of scope.deny) {
    if (denyForms.some((f) => hitsDeny(p, f))) return no(`this key may not reach adapter "${adapterId}": its scope denies ${p.text}`);
  }
  if (scope.allow && !forms.every((f) => scope.allow.some((p) => hits(p, f)))) {
    return no(`this key may not reach adapter "${adapterId}": ${forms[0]} is not in its allow-list`);
  }
  if (models.some((m) => !m) && adapterReach(scope, adapterId) === 'some') {
    return no(`this key may reach only some models of adapter "${adapterId}", so its request names one (${adapterId}/<model>) — with none, the upstream would pick`);
  }
  return OK;
}

/**
 * targetDecision for one request: `model` as asked for (`''` for the adapter's own) of the
 * adapter `adapterId` — `adapter` a loaded adapter or its config entry, null when there is none —
 * checked in every form and spelling modelForms and modelSpellings know of. What the gateway,
 * the model listing and `key who-can` decide a target by.
 */
export function requestDecision(scope, adapterId, adapter, model) {
  if (!scope) return OK;
  const models = modelForms(adapter, model);
  return targetDecision(scope, adapterId, models, { spellings: modelSpellings(adapter, models) });
}

/** May a key with `scope` name alias `name`? (Its legs are checked one by one after this.) */
export function aliasDecision(scope, name) {
  if (!scope) return OK;
  if (scope.invalid) return no(invalidReason(scope));
  for (const p of scope.deny) {
    if (p.kind === 'alias' && p.re.test(name)) return no(`this key may not use alias "${name}": its scope denies ${p.text}`);
  }
  if (scope.allow && !scope.allow.some((p) => p.kind === 'alias' && p.re.test(name))) {
    return no(`this key may not use alias "${name}": alias:${name} is not in its allow-list`);
  }
  return OK;
}

/**
 * May a key with `scope` name virtual model `name` (e.g. `auto/text`, `auto/vision`)?
 * Concrete targets in the virtual model's tiers are checked separately at routing time.
 */
export function virtualDecision(scope, name) {
  if (!scope) return OK;
  if (scope.invalid) return no(invalidReason(scope));
  const slash = String(name).indexOf('/');
  const head = slash > 0 ? String(name).slice(0, slash) : String(name);
  const hits = (p) => {
    if (p.kind === 'glob') return p.re.test(name) || (p.normRe ? p.normRe.test(name) : false);
    if (p.kind === 'adapter') return p.id === name || p.id === head;
    if (p.kind === 'alias') return p.re.test(name);
    return false;
  };
  for (const p of scope.deny) {
    if (hits(p)) return no(`this key may not use virtual model "${name}": its scope denies ${p.text}`);
  }
  if (scope.allow && !scope.allow.some(hits)) {
    return no(`this key may not use virtual model "${name}": ${name} is not in its allow-list`);
  }
  return OK;
}

/**
 * How much of adapter `id` a key with `scope` can reach: 'all', 'some' (a model glob lets part
 * of it through, or keeps part of it out) or 'none'. What `who-can`, the model listing and the
 * routes endpoint go by; a request is decided by targetDecision, model by model.
 */
export function adapterReach(scope, id) {
  if (!scope) return 'all';
  if (scope.invalid) return 'none';
  const prefix = `${id}/`;
  const touches = (p) => (p.kind === 'adapter' ? p.id === id : p.kind === 'glob' && globCanStartWith(p.glob, prefix));
  const covers = (p) => (p.kind === 'adapter' ? p.id === id : p.kind === 'glob' && globCoversAll(p, prefix));
  const denies = scope.deny.filter(touches);
  if (denies.some(covers)) return 'none';
  const allowAll = !scope.allow || scope.allow.some(covers);
  if (!allowAll && !scope.allow.some(touches)) return 'none';
  return allowAll && !denies.length ? 'all' : 'some';
}

/** The scope as written, or `null` for an unscoped key. */
export function scopeText(scope) {
  if (!scope) return null;
  if (scope.invalid) return { invalid: scope.invalid };
  return {
    ...(scope.allow ? { allow: scope.allow.map((p) => p.text) } : {}),
    ...(scope.deny.length ? { deny: scope.deny.map((p) => p.text) } : {}),
    ...(scope.permissions?.length ? { permissions: [...scope.permissions] } : {}),
  };
}

/** One line: `unscoped — every adapter and alias`, `allow: agy, alias:argon · deny: claude-api`. */
export function describeScope(scope) {
  if (!scope) return 'unscoped — every adapter and alias';
  if (scope.invalid) return `INVALID (${scope.invalid}) — reaches nothing`;
  const parts = [];
  if (scope.allow) parts.push(scope.allow.length ? `allow: ${scope.allow.map((p) => p.text).join(', ')}` : 'allow: (nothing)');
  if (scope.deny.length) parts.push(`deny: ${scope.deny.map((p) => p.text).join(', ')}`);
  if (scope.permissions?.length) parts.push(`permissions: ${scope.permissions.join(', ')}`);
  return parts.join(' · ');
}

/**
 * The model forms a scope is checked against for one request: the model as requested — or the
 * adapter's `defaultModel` when the request named none — and what `modelMap` sends upstream
 * instead. `adapter` is a loaded adapter or its config entry (both spell these fields alike).
 */
export function modelForms(adapter, model) {
  const asked = model || adapter?.defaultModel || '';
  const map = adapter?.modelMap;
  const mapped = map && typeof map === 'object' && Object.hasOwn(map, asked) ? map[asked] : null;
  return typeof mapped === 'string' && mapped !== asked ? [asked, mapped] : [asked];
}

/**
 * The other names an upstream answers to for `models`, as far as keysmith knows them: with a
 * `stripModelPrefix` (Google's `models/`), the id without the prefix and with it. A request for
 * `google/models/gemini-4-argon` is a request for `gemini-4-argon`, and a deny of
 * `google/gemini-4-*` keeps it out. Anything else an upstream treats as the same model — a dated
 * snapshot and its undated alias, say — keysmith cannot know: a glob is matched against the id
 * as written, so a credit is kept out by denying the adapter, or by an allow-list.
 */
export function modelSpellings(adapter, models) {
  const prefix = typeof adapter?.stripModelPrefix === 'string' && adapter.stripModelPrefix ? adapter.stripModelPrefix : null;
  if (!prefix) return [];
  const out = new Set();
  for (const m of models) {
    if (typeof m !== 'string' || !m) continue;
    let bare = m;
    while (bare.startsWith(prefix)) bare = bare.slice(prefix.length);
    out.add(bare);
    out.add(prefix + bare);
  }
  for (const m of models) out.delete(m);
  return [...out];
}

/* ------------------------------------------------- patterns that name nothing configured */

const loose = (s) => String(s).toLowerCase().replace(/_/g, '-');

/** A configured name that `name` misses only by case or `_`/`-`, or null. */
function nearName(name, names) {
  if (!name || name.includes('*')) return null;
  return names.find((n) => n !== name && loose(n) === loose(name)) ?? null;
}

const hint = (wrote, near) => (near ? ` — did you mean ${near}? (a pattern is matched as written: ${wrote} ≠ ${near})` : '');

/**
 * Of `patterns` (as written in a key entry), the ones that name nothing this config has, one
 * line each: an adapter id no adapter has, a glob no configured adapter's models can match, an
 * alias pattern no alias matches. A name that differs from a configured one only by case or
 * `_`/`-` gets a hint (`Claude-API ≠ claude-api`). A deny pattern that names nothing keeps
 * nothing out — the mistake a scope exists to prevent. Not a failure: a pattern may name an
 * adapter that is added later. A pattern that does not parse is not here; compileScope refuses it.
 */
/** The reserved scope name that lets a key reach the remote MCP endpoint (`--allow mcp`). */
export const MCP_SCOPE = 'mcp';

/**
 * Whether `name` (an adapter id, or a virtual model name or its part before the first `/`) is
 * the reserved `mcp`. The scope pattern `mcp` opens /mcp, and the same pattern names an adapter
 * `mcp` and the virtual models `mcp` and `mcp/*`: a key allowed to reach one would reach the
 * other. So no adapter and no virtual model may carry the name; the gateway refuses to load them.
 */
export function isReservedMcpName(name) {
  const s = String(name ?? '');
  const slash = s.indexOf('/');
  return (slash > 0 ? s.slice(0, slash) : s) === MCP_SCOPE;
}

/** Why a name is refused, the same words at every door (config load, `adapter add`, the MCP write tools). */
export const RESERVED_MCP_REASON = `"${MCP_SCOPE}" is reserved: the scope "mcp" lets a key reach the /mcp endpoint, so no adapter or virtual model may be named "mcp" (or "mcp/…"); rename it`;

/** Whether a compiled scope names `mcp` explicitly in its allow list and not in its deny list. */
export function scopeAllowsMcp(scope) {
  if (!scope || scope.invalid || !scope.allow) return false;
  const named = (p) => p.kind === 'adapter' && p.id === MCP_SCOPE;
  return scope.allow.some(named) && !scope.deny.some(named);
}

export function unnamedPatterns(cfg, patterns) {
  const adapters = Object.keys(cfg?.adapters || {});
  const aliases = Object.keys(cfg?.aliases || {});
  const virtuals = Object.keys(cfg?.virtualModels || {});
  const problems = [];
  for (const raw of patterns || []) {
    let p;
    try {
      p = parsePattern(raw);
    } catch {
      continue;
    }
    if (p.kind === 'adapter') {
      if (p.id === MCP_SCOPE) continue; // reserved: lets a key reach /mcp (scopeAllowsMcp)
      if (Object.hasOwn(cfg?.adapters || {}, p.id)) continue;
      if (virtuals.some((v) => v === p.id || v.startsWith(`${p.id}/`))) continue;
      if (Object.hasOwn(cfg?.aliases || {}, p.id)) problems.push(`"${p.id}" is an alias, not an adapter — alias:${p.id} names it`);
      else problems.push(`"${p.id}" names no configured adapter${hint(p.id, nearName(p.id, adapters))}`);
    } else if (p.kind === 'glob') {
      if (adapters.some((id) => globCanStartWith(p.glob, `${id}/`))) continue;
      if (virtuals.some((v) => p.re.test(v))) continue;
      const slash = p.glob.indexOf('/');
      const head = slash > 0 ? p.glob.slice(0, slash) : p.glob;
      const near = nearName(head, adapters);
      problems.push(`"${p.text}" matches no configured adapter${near ? hint(head, near) : ''}`);
    } else if (!aliases.some((a) => p.re.test(a))) {
      const near = nearName(p.glob, aliases);
      problems.push(`"${p.text}" matches no configured alias${near ? hint(p.text, `alias:${near}`) : ''}`);
    }
  }
  return problems;
}

/**
 * For parsed `entries` (parseKeys), every pattern a readable scope holds that names nothing
 * configured: `[{ fp, label, field, problem, message }]`. What `serve`, `doctor`, `key list`
 * and the status page warn about — a hand-edited entry never went through the check `key add`
 * and `key scope` make, and `deny: ["Claude-API"]` would otherwise keep nothing out unsaid.
 */
export function scopeWarnings(cfg, entries) {
  const out = [];
  for (const e of entries || []) {
    if (!e.scope || e.scope.invalid) continue;
    for (const [field, list] of [['allow', e.scope.allow || []], ['deny', e.scope.deny]]) {
      for (const problem of unnamedPatterns(cfg, list.map((p) => p.text))) {
        const effect = field === 'deny' ? 'a deny pattern that names nothing keeps nothing out' : 'an allow pattern that names nothing lets nothing in';
        out.push({ fp: e.fp, label: e.label, field, problem, message: `key fp:${e.fp}${e.label ? ` (${e.label})` : ''}: ${field} ${problem} — ${effect}` });
      }
    }
  }
  return out;
}
