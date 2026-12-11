// Spend-cap administration as pure functions over a configuration document. `keysmith spend …`
// calls these (and the management panel will), so there is one rule set. Nothing here prints
// or signals; applySpendChange is the one file-writing helper (backup, lock, atomic write),
// and recordSpendChange appends one audit line.
//
// A cap is `limits.spend` → `adapters.<id>`: a monthly metered USD number, or `{ usd, since, until }`
// for a windowed one. Older hand-written shapes (flat `<id>`, `adapter:<id>`) are kept where they are.
import fs from 'node:fs';
import path from 'node:path';
import { applyKeyChange, KeyAdminError } from './key-admin.js';
import { parseSpendCaps } from './usage.js';
import { dataDir } from './paths.js';
import { openPrivateLog } from './logfiles.js';

export class SpendAdminError extends KeyAdminError {
  constructor(message) {
    super(message);
    this.name = 'SpendAdminError';
  }
}

const fail = (msg) => {
  throw new SpendAdminError(msg);
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A USD amount from CLI text or a number: finite and 0 or more. Throws SpendAdminError. */
export function parseUsd(raw) {
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  if (!/^\d+(\.\d+)?$/.test(text)) fail(`"${typeof raw === 'string' ? raw : String(raw)}" is not an amount of USD: use a number of 0 or more, such as 10 or 7.5`);
  const n = Number(text);
  if (!Number.isFinite(n)) fail(`"${text}" is not an amount of USD`);
  return n;
}

function working(doc) {
  const next = structuredClone(doc ?? {});
  if (next.limits == null) next.limits = {};
  if (!isObj(next.limits)) fail('limits in the config is not an object — fix it by hand first');
  if (next.limits.spend == null) next.limits.spend = {};
  if (!isObj(next.limits.spend)) fail('limits.spend in the config is not an object — fix it by hand first');
  return next;
}

function checkSource(doc, source) {
  if (['__proto__', 'constructor', 'prototype'].includes(source)) fail(`"${source}" cannot be a spend source name`);
  if (typeof source !== 'string' || !source || !isObj(doc?.adapters) || !Object.hasOwn(doc.adapters, source)) {
    fail(`unknown source "${source ?? ''}" — a cap names a configured adapter.\n  adapters: ${Object.keys(doc?.adapters || {}).join(', ') || 'none'}`);
  }
}

/** Every place `source`'s cap is written in the `limits.spend` object: `[{ holder, key, path }]`. */
function locate(spend, source) {
  const found = [];
  const nested = ['adapters', 'adapter', 'byAdapter'];
  const reserved = ['accounts', 'account', 'byAccount'];
  // Same trimming as parseSpendCaps: a key matches when its trimmed form is the source; the raw key is kept for writing.
  for (const n of nested) {
    if (!isObj(spend[n])) continue;
    for (const k of Object.keys(spend[n])) {
      if (k.trim() === source) found.push({ holder: spend[n], key: k, path: `limits.spend.${n}.${k}`, shape: 'nested', via: n });
    }
  }
  for (const k of Object.keys(spend)) {
    if (nested.includes(k) && isObj(spend[k])) continue;
    if (reserved.includes(k) && isObj(spend[k])) continue;
    if (k.startsWith('adapter:') ? k.slice(8).trim() === source : !k.startsWith('account:') && k.trim() === source) {
      found.push({ holder: spend, key: k, path: `limits.spend.${k}`, shape: 'flat' });
    }
  }
  return found;
}

/** True when the reader (parseSpendCaps) yields a cap for this one location. */
function readsAsCap(at, source) {
  const one = at.shape === 'nested' ? { [at.via]: { [at.key]: at.holder[at.key] } } : { [at.key]: at.holder[at.key] };
  return parseSpendCaps(one, { [source]: {} }).some((c) => c.kind === 'adapter' && c.target === source);
}

/**
 * The one place of `source`'s cap, plus the ignored entries next to it. A source with several real caps is refused,
 * since the gateway applies all of them. With none real, `at` is the first ignored entry (or null).
 */
function locateOne(spend, source) {
  const all = locate(spend, source);
  const real = all.filter((p) => readsAsCap(p, source));
  const ignored = all.filter((p) => !real.includes(p));
  if (real.length > 1) fail(`${source} has ${real.length} spend caps in the config (${real.map((p) => p.path).join(', ')}): keep one by hand first`);
  const at = real[0] ?? ignored[0] ?? null;
  const rest = ignored.filter((p) => p !== at);
  const warnings = rest.map((p) => ({ stderr: true, message: `! ${p.path} is ignored by the gateway (not a valid cap): remove it by hand` }));
  return { at, warnings };
}

/** The adapter caps of `doc`: `[{ source, usd, window? }]`. */
export function listSpend(doc) {
  const caps = parseSpendCaps(doc?.limits?.spend, doc?.adapters).filter((c) => c.kind === 'adapter');
  const count = (t) => caps.filter((c) => c.target === t).length;
  return caps.map((c) => ({ source: c.target, usd: c.cap, ...(count(c.target) > 1 ? { caps: count(c.target) } : {}), ...(c.window ? { window: c.window.invalid ? { invalid: c.window.invalid } : { since: c.window.since, until: c.window.until } } : {}) }));
}

/** The cap `source` has now, in USD, or null. */
export function capOf(doc, source) {
  return listSpend(doc).find((c) => c.source === source)?.usd ?? null;
}

/** Set `source`'s monthly cap to `usd` (a window, when it has one, is kept). */
export function setSpend(doc, source, usd) {
  checkSource(doc, source);
  const amount = parseUsd(usd);
  const next = working(doc);
  const spend = next.limits.spend;
  const was = capOf(doc, source);
  const { at, warnings } = locateOne(spend, source);
  if (at) {
    const cur = at.holder[at.key];
    at.holder[at.key] = isObj(cur) ? { ...cur, usd: amount } : amount;
    if (isObj(cur)) for (const k of ['cap', 'limit']) delete at.holder[at.key][k];
  } else {
    if (spend.adapters == null) spend.adapters = {};
    if (!isObj(spend.adapters)) fail('limits.spend.adapters in the config is not an object — fix it by hand first');
    spend.adapters[source] = amount;
  }
  if (amount === 0) warnings.push({ stderr: true, message: `! cap 0: every metered request to ${source} is refused (429) until the cap is raised or cleared` });
  return { doc: next, result: { source, usd: amount, was }, warnings };
}

/** Remove `source`'s cap. No cap there: the document comes back unchanged and `result.removed` is false. */
export function clearSpend(doc, source) {
  checkSource(doc, source);
  const was = capOf(doc, source);
  const next = structuredClone(doc);
  const spend = next.limits?.spend;
  const { at, warnings } = isObj(spend) ? locateOne(spend, source) : { at: null, warnings: [] };
  if (!at) return { doc: next, result: { source, usd: null, was, removed: false }, warnings: [] };
  delete at.holder[at.key];
  return { doc: next, result: { source, usd: null, was, removed: true }, warnings };
}

/** Read the config file, run `fn(doc)` and write it back: backup first, lock, atomic, 0600. */
export function applySpendChange(file, fn, opts = {}) {
  return applyKeyChange(file, fn, { backup: true, ...opts });
}

/** Append one line `{ ts, kind: 'spend.set'|'spend.clear', adapter, cost_usd }` to `<data>/admin.jsonl` (0600). */
export function recordSpendChange({ kind, source, usd }, { file = path.join(dataDir(), 'admin.jsonl'), now = () => new Date() } = {}) {
  const line = JSON.stringify({ ts: now().toISOString(), kind, adapter: source, cost_usd: usd });
  const fd = openPrivateLog(file);
  try {
    fs.writeSync(fd, `${line}\n`);
  } finally {
    fs.closeSync(fd);
  }
  return file;
}
