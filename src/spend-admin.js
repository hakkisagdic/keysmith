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
import { parseSpendCaps, parseSpendWindow, roundUsd } from './usage.js';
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

function spendCfgOf(e) {
  const raw = e.holder[e.key];
  return e.shape === 'nested' ? { [e.via]: { [e.key]: raw } } : { [e.key]: raw };
}

/** What the reader (parseSpendCaps) makes of this one location: `{ cap, window? }`, or null when it ignores it. */
function parsedAt(at, source) {
  if (!at) return null;
  return parseSpendCaps(spendCfgOf(at), { [source]: {} }).find((c) => c.kind === 'adapter' && c.target === source) ?? null;
}

function classify(spend, source) {
  const all = locate(spend, source);
  const real = all.filter((p) => parsedAt(p, source) != null);
  return { real, ignored: all.filter((p) => !real.includes(p)) };
}

function ignoredWarnings(ignored) {
  return ignored.map((p) => ({ stderr: true, message: `! ${p.path} is ignored by the gateway (not a valid cap): remove it by hand` }));
}

/**
 * The one place of `source`'s cap, plus the ignored entries next to it. A source with several real caps is refused,
 * since the gateway applies all of them. With none real, `at` is the first ignored entry (or null).
 */
function locateOne(spend, source) {
  const { real, ignored } = classify(spend, source);
  if (real.length > 1) fail(`${source} has ${real.length} spend caps in the config (${real.map((p) => p.path).join(', ')}): keep one by hand first`);
  const at = real[0] ?? ignored[0] ?? null;
  return { at, warnings: ignoredWarnings(ignored.filter((p) => p !== at)) };
}

/** Keep each usage reading associated with its config location, not just its source. */
export function spendEntryRows(doc, source, usage) {
  const spend = doc?.limits?.spend;
  const rows = new Map();
  if (!isObj(spend)) return rows;
  for (const at of locate(spend, source)) {
    const row = usage.spendSummary(spendCfgOf(at), { adapters: doc.adapters }).find((r) => r.kind === 'adapter' && r.target === source);
    if (row) rows.set(at.path, row);
  }
  return rows;
}

/** The usage summary uses the gateway's window status, including refusals outside the window. */
export function spendRoom(row) {
  if (row?.error || !Number.isFinite(row?.spent)) return null;
  if (row.exceeded) return 0;
  const room = roundUsd(roundUsd(row.cap) - row.spent);
  return Number.isFinite(room) ? Math.max(0, room) : null;
}

/**
 * The default uses the caps before the edit. An explicit location does not need a spend reading.
 */
function chooseEntry(real, source, { entry = null, spend = null } = {}) {
  if (entry != null) {
    if (entry !== 'adapters' && entry !== 'top') fail('--entry takes adapters or top');
    const label = entry === 'adapters' ? 'limits.spend.adapters' : 'a top-level limits.spend';
    const matches = real.filter((p) => entry === 'adapters' ? p.via === 'adapters' : p.shape === 'flat');
    if (!matches.length) fail(`${source} has no ${label} entry (found ${real.map((p) => p.path).join(', ') || 'none'})`);
    if (matches.length > 1) fail(`${source} has ${matches.length} ${entry} spend caps (${matches.map((p) => p.path).join(', ')}): keep one by hand first`);
    return matches[0];
  }
  if (real.length <= 1) return real[0] ?? null;
  if (real.length > 2) fail(`${source} has ${real.length} spend caps in the config (${real.map((p) => p.path).join(', ')}): choose one with --entry adapters|top`);
  const [first, second] = real.map((p) => {
    const row = spend?.get(p.path);
    const room = spendRoom(row);
    if (room == null) {
      const reason = row?.windowStatus === 'invalid' ? 'its window is invalid' : 'its spend could not be read';
      fail(`cannot determine the room for ${p.path}: ${reason}; pass --entry adapters|top`);
    }
    return room;
  });
  if (first === second) fail(`${real[0].path} and ${real[1].path} allow the same spend now; pass --entry adapters|top`);
  return real[first < second ? 0 : 1];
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

/**
 * Set a cap in place, or create it under `limits.spend.adapters`. Readings in `spend` are
 * keyed by config path so two entries for the same source can use different usage windows.
 */
export function setSpend(doc, source, usd, { entry = null, spend = null, since, until } = {}) {
  checkSource(doc, source);
  const amount = parseUsd(usd);
  const next = working(doc);
  const spendCfg = next.limits.spend;
  const { real, ignored } = classify(spendCfg, source);
  const at = chooseEntry(real, source, { entry, spend }) ?? ignored[0] ?? null;
  const warnings = ignoredWarnings(ignored.filter((p) => p !== at));
  const was = parsedAt(at, source)?.cap ?? null;
  const cur = at?.holder[at.key];
  let win = null;
  if (since !== undefined || until !== undefined) {
    const start = since === undefined ? cur?.since : since;
    const end = until === undefined ? cur?.until : until;
    if (start == null || end == null) fail('creating a window needs both --since and --until');
    win = parseSpendWindow(start, end);
    if (win.invalid) fail('a window needs valid UTC days (YYYY-MM-DD), with --until after --since');
  }
  if (at) {
    if (isObj(cur) || win) {
      const nextVal = isObj(cur) ? { ...cur } : {};
      for (const k of ['cap', 'limit']) delete nextVal[k];
      nextVal.usd = amount;
      if (win) {
        if (since !== undefined) nextVal.since = win.since;
        if (until !== undefined) nextVal.until = win.until;
      }
      at.holder[at.key] = nextVal;
    } else {
      at.holder[at.key] = amount;
    }
  } else {
    if (spendCfg.adapters == null) spendCfg.adapters = {};
    if (!isObj(spendCfg.adapters)) fail('limits.spend.adapters in the config is not an object — fix it by hand first');
    spendCfg.adapters[source] = win ? { usd: amount, since: win.since, until: win.until } : amount;
  }
  const changedPath = at?.path ?? `limits.spend.adapters.${source}`;
  if (!at || at.via === 'adapters') {
    warnings.push({ stderr: true, message: `! ${changedPath} is rewritten by machine-admin's keysmith_promo_tavan.py: a change here may be replaced by the next promo sync` });
  }
  const others = real.filter((p) => p !== at).map((p) => p.path);
  if (amount === 0) warnings.push({ stderr: true, message: `! cap 0: every metered request to ${source} is refused (429) until the cap is raised or cleared` });
  return { doc: next, result: { source, usd: amount, was, path: changedPath, others }, warnings };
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
