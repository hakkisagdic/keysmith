/**
 * Everything that reads a usage row (the limits, the spend caps, the reports, the request log) reads each leg of a
 * row under its own source, and an old row exactly as before (FAB-5758). C1 to C32 are the case numbers of the
 * contract's design. A fails first, B is the next leg; both bill 1000 in and 500 out per million. Rows are made by hand.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageLog, computeCost, formatUsageCsv, formatUsageTable } from '../src/usage.js';
import { DailyQuota, rowTokens, sourceTokens } from '../src/quota.js';
import { CatalogueLimiter, noteSourceTokens } from '../src/catalogue.js';
import { createMcpServer, createToolRegistry, loadBuiltInTools } from '../src/mcp.js';
import { ownNumbers } from '../src/quota-view.js';
import { logRow, usageCsv, usageJson } from '../src/ui/screens-usage.js';

const PRICING = { 'a/*': { input: 1000, output: 500, cacheRead: 100, cacheWrite: 1250 }, 'b/*': { input: 1000, output: 500, cacheRead: 100, cacheWrite: 1250 } };
const TS = '2026-10-15T11:30:00.000Z';
const NOW = Date.parse('2026-10-15T12:00:00.000Z');
const LATER = Date.parse('2026-12-02T12:00:00.000Z');
const KEY = 'fp:0000fa4e';
const OLD_ROWS = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'usage-old-rows.json'), 'utf8'));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-leg-readers-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const stamped = (row) => ({ ts: TS, key: KEY, ...row });
const open = (dir, now = NOW) => new UsageLog(path.join(dir, 'usage.jsonl'), { pricing: PRICING, now: () => now });

/** A log opened on a file that already holds `rows`, as after a restart. `file`: the closed month's name. */
function reopened(rows, { file = 'usage.jsonl', now = NOW } = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'r-'));
  fs.writeFileSync(path.join(dir, file), rows.map((r) => `${JSON.stringify(stamped(r))}\n`).join(''));
  return open(dir, now);
}

/** A log that was open, with its spend and its cells built, when each row was recorded. */
function live(rows) {
  const log = open(fs.mkdtempSync(path.join(root, 'l-')));
  log.spendFor({ adapter: 'a' });
  log.query({ fromDays: true });
  for (const r of rows) log.record(stamped(r));
  return log;
}

const FIELDS = ['requests', 'failures', 'refused', 'blocked', 'failedLegs', 'failedLegsUnknown', 'unknownUsage', 'input', 'output', 'cacheRead', 'cacheWrite', 'unsplit', 'meteredUsd', 'listUsd', 'unpricedRequests', 'unpricedLegs', 'lowerBoundCosts', 'cacheSavingsUsd', 'cachePlanTokens', 'msTotal'];
const bucket = (b) => Object.fromEntries(FIELDS.filter((k) => b[k] !== 0 && b[k] !== undefined).map((k) => [k, b[k]]));

function report(log, args) {
  const r = log.query({ by: ['adapter'], ...args });
  return { groups: Object.fromEntries(r.groups.map((g) => [g.adapter, bucket(g)])), total: bucket(r.totals) };
}

const nonzero = (o) => Object.fromEntries(Object.entries(o).filter(([, n]) => n !== 0));

/** What a log counts toward the limits and the spend caps. */
function limits(log) {
  const quota = new DailyQuota({ now: () => NOW });
  quota.seed(log);
  const { tokens, tokensEstimated } = quota.tokensToday(KEY.slice(3));
  return {
    key: [tokens, tokensEstimated],
    sources: log.dayTokensByAdapter(),
    spend: nonzero(Object.fromEntries([['a', { adapter: 'a' }], ['b', { adapter: 'b' }], ['ACC_A', { account: 'ACC_A' }], ['ACC_B', { account: 'ACC_B' }], ['key', { key: KEY }]].map(([k, q]) => [k, log.spendFor(q)]))),
  };
}

const numbers = (log) => ({ ...limits(log), ...report(log, {}) });

const screen = (row) => {
  const { tokensIn, tokensOut, tokensText, costText, cacheText } = logRow(row);
  return [tokensIn, tokensOut, tokensText, costText, cacheText];
};

/* ---------------------------------------------------------------- old rows */

const NOTHING = { input: null, output: null, cacheRead: null, cacheWrite: null, meteredUsd: null, listUsd: null, cacheSavingsUsd: null };

/** What main (7ca9657) says of each old row: the key's tokens, tokens per source, spend, the report by adapter, the log screen. */
const OLD_NUMBERS = {
  'plain': [[8, false], { b: 8 }, { b: 0.007, ACC_B: 0.007, key: 0.007 }, { b: { requests: 1, input: 6, output: 2, meteredUsd: 0.007, msTotal: 9 } }, [6, 2, '6 / 2', '$0.007', '—']],
  'known zero': [[0, false], {}, {}, { b: { requests: 1, msTotal: 9 } }, [0, 0, '0 / 0', '$0.00', '—']],
  'usage null, with a reason': [[200, true], { b: 200 }, {}, { b: { ...NOTHING, requests: 1, unknownUsage: 1, msTotal: 9 } }, [null, null, '—', 'fiyatsız', '—']],
  'usage null, no reason': [[200, true], { b: 200 }, {}, { b: { ...NOTHING, requests: 1, unknownUsage: 1, msTotal: 9 } }, [null, null, '—', 'fiyatsız', '—']],
  'no usage, error': [[200, true], {}, {}, { b: { requests: 1, failures: 1, msTotal: 9 } }, [null, null, '—', 'bilinmiyor', '—']],
  'no usage, no cost, ok': [[200, true], { b: 200 }, {}, { b: { requests: 1, msTotal: 9 } }, [null, null, '—', 'bilinmiyor', '—']],
  'a total beside zeros': [[0, false], {}, {}, { b: { requests: 1, msTotal: 9 } }, [0, 0, '0 / 0', '$0.00', '—']],
  'a failed leg without cost': [[33, false], { cli: 25, b: 8 }, { b: 0.007, ACC_B: 0.007, key: 0.007 }, { b: { requests: 1, input: 26, output: 7, meteredUsd: 0.007, msTotal: 9 } }, [26, 7, '26 / 7', '$0.007', '—']],
  'a failed leg with cost': [[33, false], { a: 25, b: 8 }, { a: 0.0225, b: 0.007, ACC_A: 0.0225, ACC_B: 0.007, key: 0.0295 }, { b: { requests: 1, input: 26, output: 7, meteredUsd: 0.0295, msTotal: 9 } }, [26, 7, '26 / 7', '$0.0295', '—']],
  'a failed leg with its own adapter': [[33, false], { a: 25, b: 8 }, { a: 0.0225, b: 0.007, ACC_A: 0.0225, ACC_B: 0.007, key: 0.0295 }, { b: { requests: 1, input: 26, output: 7, meteredUsd: 0.0295, msTotal: 9 } }, [26, 7, '26 / 7', '$0.0295', '—']],
  'a failed leg larger than the row': [[8, false], { a: 8 }, { b: 0.007, ACC_B: 0.007, key: 0.007 }, { b: { requests: 1, input: 6, output: 2, meteredUsd: 0.007, msTotal: 9 } }, [6, 2, '6 / 2', '$0.007', '—']],
  'a failed leg without usage': [[8, false], { b: 8 }, { b: 0.007, ACC_B: 0.007, key: 0.007 }, { b: { requests: 1, input: 6, output: 2, meteredUsd: 0.007, msTotal: 9 } }, [6, 2, '6 / 2', '$0.007', '—']],
  'a failed leg with a list price': [[33, false], { cli: 33 }, {}, { cli: { requests: 1, input: 26, output: 7, listUsd: 0.0295, msTotal: 9 } }, [26, 7, '26 / 7', 'abonelik', '—']],
  'a reason beside the counts of a failed leg': [[25, false], { a: 25 }, { a: 0.0225, ACC_A: 0.0225, key: 0.0225 }, { cli: { ...NOTHING, requests: 1, unknownUsage: 1, msTotal: 9 } }, [20, 5, '20 / 5', 'fiyatsız', '—']],
  'refused after a paid failed leg': [[25, false], { a: 25 }, { a: 0.0225, ACC_A: 0.0225, key: 0.0225 }, { b: { requests: 1, failures: 1, input: 20, output: 5, meteredUsd: 0.0225, msTotal: 9 } }, [20, 5, '20 / 5', '$0.0225', '—']],
  'both counts null': [[200, true], { b: 200 }, {}, { b: { ...NOTHING, requests: 1, unknownUsage: 1, msTotal: 9 } }, [null, null, '? / ?', 'fiyatsız', '—']],
  'a cut answer with 0/0': [[200, true], { b: 200 }, {}, { b: { requests: 1, failures: 1, msTotal: 9 } }, [0, 0, '0 / 0', '$0.00', '—']],
  'an error with counts': [[8, false], { b: 8 }, { b: 0.007, ACC_B: 0.007, key: 0.007 }, { b: { requests: 1, failures: 1, input: 6, output: 2, meteredUsd: 0.007, msTotal: 9 } }, [6, 2, '6 / 2', '$0.007', '—']],
  'a cache hit': [[0, false], {}, {}, { b: { requests: 1, input: 6, output: 2, msTotal: 9 } }, [6, 2, '6 / 2', '$0.00', 'isabet']],
  'a semantic hit without usage': [[0, false], {}, {}, { b: { requests: 1, msTotal: 9 } }, [null, null, '—', 'bilinmiyor', '—']],
  'limited': [[0, false], {}, {}, { b: { refused: 1 } }, [0, 0, '0 / 0', '$0.00', '—']],
  'denied': [[200, true], {}, {}, { b: { requests: 1, failures: 1, msTotal: 9 } }, [null, null, '—', 'bilinmiyor', '—']],
  'blocked': [[0, false], {}, {}, { b: { requests: 1, failures: 1, blocked: 1, msTotal: 9 } }, [0, 0, '0 / 0', '$0.00', '—']],
  'external': [[10, false], { cli: 10 }, {}, { cli: { requests: 3, input: 27, output: 3, msTotal: 27 } }, [9, 1, '9 / 1', 'bilinmiyor', '—']],
  'external, amends': [[0, false], {}, {}, {}, [0, 0, '0 / 0', 'bilinmiyor', '—']],
  'batch with a cache': [[110, false], { b: 110 }, { b: 0.0245, ACC_B: 0.0245, key: 0.0245 }, { b: { requests: 1, input: 100, output: 10, cacheRead: 40, cacheWrite: 20, meteredUsd: 0.0245, cacheSavingsUsd: 0.02725, msTotal: 9 } }, [100, 10, '100 / 10', '$0.0245', '40.0%']],
  'cache, no rate for the model': [[110, false], { c: 110 }, {}, { c: { requests: 1, input: 100, output: 10, cacheRead: 40, unpricedRequests: 1, cacheSavingsUsd: 0.036, msTotal: 9 } }, [100, 10, '100 / 10', 'fiyatsız', '40.0%']],
  'written before the rate was known': [[8, false], { b: 8 }, {}, { b: { requests: 1, input: 6, output: 2, meteredUsd: 0.007, msTotal: 9 } }, [6, 2, '6 / 2', 'fiyatsız', '—']],
  'subscription with a list price': [[8, false], { cli: 8 }, {}, { cli: { requests: 1, input: 6, output: 2, listUsd: 0.007, msTotal: 9 } }, [6, 2, '6 / 2', 'abonelik', '—']],
  'subscription without one': [[8, false], { cli: 8 }, {}, { cli: { requests: 1, input: 6, output: 2, unpricedRequests: 1, msTotal: 9 } }, [6, 2, '6 / 2', 'abonelik', '—']],
  'http subscription, list price found later': [[8, false], { b: 8 }, {}, { b: { requests: 1, input: 6, output: 2, listUsd: 0.007, msTotal: 9 } }, [6, 2, '6 / 2', 'abonelik', '—']],
  "the provider's own cost": [[8, false], { b: 8 }, { b: 0.02, ACC_B: 0.02, key: 0.02 }, { b: { requests: 1, input: 6, output: 2, meteredUsd: 0.02, msTotal: 9 } }, [6, 2, '6 / 2', '$0.02', '—']],
  'a cache plan': [[8, false], { b: 8 }, { b: 0.007, ACC_B: 0.007, key: 0.007 }, { b: { requests: 1, input: 6, output: 2, meteredUsd: 0.007, cachePlanTokens: 1000, msTotal: 9 } }, [6, 2, '6 / 2', '$0.007', '—']],
  'no bytes and no adapter': [[8, false], {}, {}, { b: { requests: 1, input: 6, output: 2 } }, [6, 2, '6 / 2', 'bilinmiyor', '—']],
};
const OLD_HEAD = 'requests: 34 (6 failed, 1 blocked, 4 unknown usage) \u00b7 tokens: 423 in / 80 out / 80 cache read / 20 cache write (cache read share 18.9%, saved at list price $0.06325 + 2 unpriced request(s), not counted) \u00b7 metered: $0.1975 + 2 unpriced request(s), not counted \u00b7 list-equiv: $0.0435 \u00b7 duration: p50 9ms / p95 9ms';

test('C31: every old row gives the numbers of main in the limits, the spend, the reports and the request log', () => {
  assert.deepEqual(OLD_ROWS.map((o) => o.name), Object.keys(OLD_NUMBERS));
  for (const { name, row } of OLD_ROWS) {
    const [key, sources, spend, groups, shown] = OLD_NUMBERS[name];
    const total = Object.values(groups)[0] ?? {};
    const log = reopened([row]);
    assert.deepEqual(numbers(log), { key, sources, spend, groups, total }, name);
    assert.deepEqual(report(log, { fromDays: true }), { groups, total }, `${name}: from the cells`);
    assert.deepEqual(screen(row), shown, `${name}: the request log`);
  }
  const all = reopened(OLD_ROWS.map((o) => o.row)).query({ by: ['adapter'] });
  assert.equal(formatUsageTable(all).split('\n')[0], OLD_HEAD);
  assert.equal(formatUsageCsv(all).split('\n')[0], 'adapter,requests,failures,input,output,cacheRead,cacheWrite,meteredUsd,listUsd,p50Ms,p95Ms');
});

/* ---------------------------------------------------------------- new rows */

const c = (input, output, more = {}) => ({ input, output, cacheRead: 0, cacheWrite: 0, ...more });
const Z = c(0, 0);
const WHY = 'FAKE reason';
const mark = { usageReason: WHY };
const metered = (usd) => ({ usd, basis: 'metered' });
const unpriced = (reason) => ({ usd: null, basis: 'unpriced', reason });
const ONLY = { ...unpriced('only a total was reported'), limitUsd: 0.04 }; // 40 tokens at the dearer rate, for the spend limits alone
const END = { model: 'alias', status: 'ok', ms: 9, adapter: 'b', account: 'ACC_B', kind: 'http', bytesIn: 400, bytesOut: 400 };
const failed = (usage, cost, more = {}) => ({ target: 'a/m', kind: 'http', status: 502, adapter: 'a', account: 'ACC_A', usage, ...more, cost });
const A25 = failed(c(20, 5), metered(0.0225));
const B8 = { usage: c(6, 2), cost: metered(0.007) };
const BNONE = { usage: Z, ...mark, cost: unpriced(WHY) };
const row = (usage, cost, own, failedLegs, more = {}) => ({ ...END, ...more, usage, cost, own, failedLegs });
const ERR = { status: 'error' };

const spentA = { a: 0.0225, ACC_A: 0.0225 };
const spentB = { b: 0.007, ACC_B: 0.007 };

// the row, the key's tokens (estimated?), tokens per source, spend
const CASES = {
  C1: [{ ...END, usage: c(6, 2), cost: metered(0.007) }, [8, false], { b: 8 }, { ...spentB, key: 0.007 }],
  C2: [row(c(6, 2), metered(0.007), B8, [failed(Z, unpriced(WHY), mark)]), [8, false], { b: 8 }, { ...spentB, key: 0.007 }],
  C3: [row(c(26, 7), metered(0.0295), B8, [A25]), [33, false], { a: 25, b: 8 }, { ...spentA, ...spentB, key: 0.0295 }],
  C4: [row(c(6, 2, { unsplit: 40 }), metered(0.007), B8, [failed(c(0, 0, { unsplit: 40 }), ONLY)]), [48, false], { a: 40, b: 8 }, { a: 0.04, ACC_A: 0.04, ...spentB, key: 0.047 }],
  C5: [row(c(6, 2), metered(0.027), B8, [failed(Z, { ...metered(0.02), reported: true }, mark)]), [8, false], { b: 8 }, { a: 0.02, ACC_A: 0.02, ...spentB, key: 0.027 }],
  'C5, a single leg': [{ ...END, usage: null, ...mark, cost: { ...metered(0.02), reported: true } }, [200, true], { b: 200 }, { b: 0.02, ACC_B: 0.02, key: 0.02 }],
  C6: [row(c(20, 5), unpriced(WHY), BNONE, [A25], mark), [225, true], { a: 25, b: 200 }, { ...spentA, key: 0.0225 }],
  C7: [row(c(20, 5), unpriced(WHY), BNONE, [A25], { ...mark, ...ERR }), [25, false], { a: 25 }, { ...spentA, key: 0.0225 }],
  C8: [row(null, unpriced(WHY), BNONE, [failed(Z, unpriced(WHY), mark)], { ...mark, ...ERR }), [200, true], {}, {}],
  C9: [row(c(26, 7), metered(0.0295), B8, [{ ...A25, status: 429 }], ERR), [33, false], { a: 25, b: 8 }, { ...spentA, ...spentB, key: 0.0295 }],
  C12: [row(c(46, 12), metered(0.052), B8, [A25, A25]), [58, false], { a: 50, b: 8 }, { a: 0.045, ACC_A: 0.045, ...spentB, key: 0.052 }],
  C24: [{ ...END, usage: c(0, 0, { unsplit: 40 }), cost: ONLY }, [40, false], { b: 40 }, { b: 0.04, ACC_B: 0.04, key: 0.04 }],
  C25: [{ ...END, usage: c(8, 0), ...mark, cost: { ...metered(0.008), reason: WHY } }, [8, false], { b: 8 }, { b: 0.008, ACC_B: 0.008, key: 0.008 }],
  'a lower bound, the counts unknown': [{ ...END, usage: null, ...mark, cost: { ...metered(0.02), partial: true, reason: WHY } }, [200, true], { b: 200 }, { b: 0.02, ACC_B: 0.02, key: 0.02 }],
  C32: [row(c(20, 5), metered(0.0225), { usage: Z, cost: metered(0) }, [A25], ERR), [25, false], { a: 25 }, { ...spentA, key: 0.0225 }],
};

test('each leg of a new row counts on its own source, key and account, live and after a restart', () => {
  for (const [name, [r, key, sources, spend]] of Object.entries(CASES)) {
    const log = live([r]);
    assert.deepEqual(limits(log), { key, sources, spend }, `${name}: live`);
    assert.deepEqual(limits(reopened([r])), { key, sources, spend }, `${name}: reopened`);
    assert.deepEqual(log.readAll(), [stamped(r)], `${name}: a settled row is stored as it is`);
  }
});

test("a daily limit and a spend cap on A are reached by A's failed legs alone, and refuse A, not B", () => {
  const rows = [CASES.C3[0], CASES.C3[0]]; // A 50 tokens and $0.045, B 16 and $0.014
  const limits = { tokensPerDay: 50 };
  const limiter = (log) => new CatalogueLimiter({ catalogue: { get: () => new Map([['a', { limits }], ['b', { limits }]]) }, now: () => NOW, seedDayTokens: (id) => log?.dayTokensByAdapter()[id] });
  const running = limiter(null);
  assert.equal(running.admit('a').ok, true);
  for (const r of rows) noteSourceTokens(running, stamped(r));
  for (const l of [running, limiter(reopened(rows))]) {
    const refused = l.admit('a');
    assert.deepEqual([refused.ok, refused.limit, l.admit('b').ok], [false, '50 tokens/day', true]);
  }
  for (const log of [live(rows), reopened(rows)]) {
    const cap = (id) => log.checkSpendCap({ adapter: { a: 0.045, b: 0.045 } }, { id });
    assert.deepEqual([cap('a')?.spent, cap('b')], [0.045, null]);
  }
});

/* ------------------------------------------------------------------ record */

test('record() prices each leg of an entry and stores the row of the contract', () => {
  const log = live([]);
  const a = (usage, more = {}) => ({ target: 'a/m', adapter: 'a', account: 'ACC_A', kind: 'http', status: 502, usage, ...more });
  const none = { ...Z, ...{ reason: WHY } };
  const pairs = [['C2', c(6, 2), a(none)], ['C3', c(6, 2), a(c(20, 5))], ['C4', c(6, 2), a(c(0, 0, { unsplit: 40 }))], ['C5', c(6, 2), a({ ...none, costUsd: 0.02 })], ['C6', none, a(c(20, 5))], ['C32', undefined, a(c(20, 5))]];
  for (const [name, own, leg] of pairs) {
    const { usage, usageReason, cost, own: _own, failedLegs, ...request } = CASES[name][0];
    log.record(stamped({ ...request, _leg: { upstreamModel: 'm', costBasis: 'metered' }, _legs: { own: own && { usage: own }, failed: [leg] } }));
    assert.deepEqual(log.readAll().at(-1), stamped(name === 'C32' ? { ...CASES.C32[0], own: { usage: Z, cost: metered(0) } } : CASES[name][0]), name);
  }
});

test('record() keeps a partial report, and a bare total, of an entry that has one leg', () => {
  const bad = 'a token count was malformed';
  const partial = { usage: c(8, 0), usageReason: WHY, cost: { ...metered(0.008), partial: true, reason: WHY } };
  const total = { usage: c(0, 0, { unsplit: 40 }), cost: ONLY };
  const ENTRIES = [
    ['the reason in the usage', { usage: { ...c(8, 0), reason: WHY } }, partial, 8],
    ['the reason beside it', { usage: c(8, 0), usageReason: WHY }, partial, 8],
    ['a negative count', { usage: c(8, -1) }, { usage: c(8, 0), usageReason: bad, cost: { ...metered(0.008), partial: true, reason: bad } }, 8],
    ['a bare total', { usage: c(0, 0, { unsplit: 40 }) }, total, 40],
    ['a bare total under its old name', { usage: c(0, 0, { total: 40 }) }, total, 40],
    ['no count, its own cost', { usage: { ...Z, reason: WHY, costUsd: 0.02 } }, { usage: null, ...mark, cost: { ...metered(0.02), reported: true } }, 200],
    ['its own cost, the reason beside it', { usage: { ...Z, costUsd: 0.02 }, usageReason: WHY }, { usage: null, ...mark, cost: { ...metered(0.02), reported: true } }, 200],
    ['no count', { usage: { ...Z, reason: WHY } }, { usage: null, ...mark, cost: unpriced(WHY) }, 200],
    ['nothing said, the reason beside it', { usage: null, usageReason: WHY }, { usage: null, ...mark, cost: unpriced(WHY) }, 200],
    ['a full split', { usage: c(6, 2) }, { usage: c(6, 2), cost: metered(0.007) }, 8],
  ];
  for (const [name, entry, want, tokens] of ENTRIES) {
    const log = live([{ ...END, model: 'b/m', ...entry }]);
    const [stored] = log.readAll();
    assert.deepEqual(stored, stamped({ ...END, model: 'b/m', ...want }), name);
    assert.equal(rowTokens(stored).tokens, tokens, name);
    assert.deepEqual([...sourceTokens(stored)], [['b', tokens]], name);
    assert.deepEqual(numbers(log), numbers(reopened([stored])), `${name}: the same after a restart`);
  }
});

test('record() keeps a partial report and a bare total of the final leg beside failed legs that said nothing', () => {
  const said = 'no token counts were reported';
  const { kind: _kind, ...silent } = failed(Z, unpriced(said), { usageReason: said });
  for (const [usage, more, own, tokens] of [
    [c(8, 0), mark, { usage: c(8, 0), ...mark, cost: { ...metered(0.008), partial: true, reason: WHY } }, 8],
    [c(0, 0, { total: 40 }), {}, { usage: c(0, 0, { unsplit: 40 }), cost: ONLY }, 40],
  ]) {
    const legs = { own: { usage: { ...usage, reason: more.usageReason } }, failed: [{ target: 'a/m', adapter: 'a', account: 'ACC_A', status: 502 }] };
    const [stored] = live([{ ...END, _legs: legs }]).readAll();
    assert.deepEqual(stored, stamped({ ...END, ...own, own, failedLegs: [silent] }));
    assert.deepEqual([...sourceTokens(stored)], [['b', tokens]]);
  }
});

test('record() keeps the reason that only the report of the final leg named, beside failed legs', () => {
  const leg = { target: 'a/m', adapter: 'a', account: 'ACC_A', status: 502 };
  const own = { usage: { ...Z, reason: WHY } };
  for (const failed of [leg, { ...leg, usage: c(20, 5) }]) {
    const [stored] = live([{ ...END, _legs: { own, failed: [failed] } }]).readAll();
    assert.deepEqual([stored.usageReason, stored.cost], [WHY, unpriced(WHY)]);
  }
});

test("a failed leg that names no source is never priced as the final leg's", () => {
  for (const [costBasis, kind, usage] of [['subscription', 'http', c(20, 5)], ['metered', 'cli', c(20, 5, { costUsd: 0.5 })]]) {
    for (const leg of [{ status: 502, kind, usage }, usage]) {
      const [stored] = live([{ ...END, _leg: { upstreamModel: 'm', costBasis }, _legs: { own: { usage: c(6, 2) }, failed: [leg] } }]).readAll();
      const want = leg === usage ? { usd: 0, basis: 'unpriced' } : kind === 'cli' ? { usd: 0, basis: 'subscription' } : { usd: 0, basis: 'unpriced' };
      assert.deepEqual(stored.failedLegs[0].cost, want, `${costBasis}, ${leg === usage ? 'a bare usage' : 'a leg'}`);
    }
  }
});

test('record() writes an entry whose legs cannot be read as unknown, never as a cost of 0', () => {
  for (const _legs of [null, 'FAKE', { own: { usage: c(6, 2) }, failed: 'FAKE' }]) {
    const [stored] = live([{ ...END, usage: c(6, 2), _legs }]).readAll();
    assert.deepEqual([stored.usage, typeof stored.usageReason, stored.cost.usd, '_legs' in stored], [null, 'string', null, false]);
  }
});

test('a request whose cost is null still counts what its failed leg cost toward the cap', () => {
  const [entry] = CASES.C6;
  for (const log of [live([entry]), reopened([entry])]) {
    assert.equal(log.readAll()[0].cost.usd, null);
    assert.equal(log.checkSpendCap({ a: 0.0225 }, { id: 'a', kind: 'http' })?.spent, 0.0225);
  }
});

test('computeCost prices by the contract', () => {
  const at = (usage, more = {}) => computeCost({ usage, adapter: 'b', model: 'b/m', kind: 'http', pricing: PRICING, ...more });
  assert.deepEqual(at(c(6, 2)), metered(0.007));
  assert.deepEqual(at(undefined), metered(0));
  assert.deepEqual(at(null), { usd: null, basis: 'unpriced' });
  assert.deepEqual(at(null, { usageReason: WHY }), unpriced(WHY));
  assert.deepEqual(at(c(8, 0), { usageReason: WHY }), { ...metered(0.008), partial: true, reason: WHY });
  assert.deepEqual(at(c(0, 0, { unsplit: 40 })), ONLY);
  assert.deepEqual(at(c(6, 2), { kind: 'cli' }), { usd: 0, basis: 'subscription', listUsd: 0.007 });
  assert.deepEqual(at(c(6, 2), { adapter: 'nobody' }), { usd: 0, basis: 'unpriced' });
});

/* ----------------------------------------------------------------- reports */

const gA = { failedLegs: 1, input: 20, output: 5, meteredUsd: 0.0225 };
const gB = { requests: 1, input: 6, output: 2, meteredUsd: 0.007, msTotal: 9 };
const gNone = { requests: 1, unknownUsage: 1, ...NOTHING, msTotal: 9 };
const GROUPS = {
  C1: { b: gB },
  C2: { a: { failedLegs: 1, failedLegsUnknown: 1, ...NOTHING }, b: gB },
  C3: { a: gA, b: gB },
  C4: { a: { failedLegs: 1, unsplit: 40, unpricedLegs: 1 }, b: gB },
  C5: { a: { failedLegs: 1, failedLegsUnknown: 1, ...NOTHING, meteredUsd: 0.02 }, b: gB },
  'C5, a single leg': { b: { ...gNone, meteredUsd: 0.02 } },
  C6: { a: gA, b: gNone },
  C7: { a: gA, b: { ...gNone, failures: 1 } },
  C8: { a: { failedLegs: 1, failedLegsUnknown: 1, ...NOTHING }, b: { ...gNone, failures: 1 } },
  C9: { a: gA, b: { ...gB, failures: 1 } },
  C12: { a: { failedLegs: 2, input: 40, output: 10, meteredUsd: 0.045 }, b: gB },
  C24: { b: { requests: 1, unsplit: 40, unpricedRequests: 1, msTotal: 9 } },
  C25: { b: { requests: 1, unknownUsage: 1, input: 8, meteredUsd: 0.008, msTotal: 9 } },
  'a lower bound, the counts unknown': { b: { ...gNone, meteredUsd: 0.02, lowerBoundCosts: 1 } },
  C32: { a: gA, b: { requests: 1, failures: 1, msTotal: 9 } },
};

/** The total of a report: the sum of its groups, null where no group has a number. */
function sumOf(groups) {
  const out = {};
  for (const g of Object.values(groups)) for (const [k, n] of Object.entries(g)) out[k] = n === null ? (out[k] ?? null) : Math.round(((out[k] ?? 0) + n) * 1e9) / 1e9;
  const counted = Object.values(groups).some((g) => g.input !== null);
  return Object.fromEntries(Object.entries(out).map(([k, n]) => [k, n === null && counted ? 0 : n]).filter(([, n]) => n !== 0));
}

test('the report puts each leg of a new row in its own group, live and after a restart', () => {
  for (const [name, groups] of Object.entries(GROUPS)) {
    const want = { groups, total: sumOf(groups) };
    assert.equal(want.total.requests, 1, `${name}: one row is one request`);
    for (const log of [live([CASES[name][0]]), reopened([CASES[name][0]])]) assert.deepEqual(report(log, {}), want, name);
  }
  assert.deepEqual(Object.keys(GROUPS), Object.keys(CASES));
});

test('the open month, a closed month and the hour query give the same numbers', () => {
  const rows = Object.values(CASES).map(([r]) => r);
  const want = report(reopened(rows), {});
  assert.equal(want.total.requests, rows.length);
  assert.equal(want.groups.a.failedLegs, 11);
  const closed = reopened(rows, { file: 'usage.jsonl.2026-10', now: LATER });
  for (const [name, log, args] of [['cells', reopened(rows), { fromDays: true }], ['hours', reopened(rows), { fromDays: true, hours: 24 }], ['hours, live', live(rows), { fromDays: true, hours: 24 }], ['closed', closed, { since: '2026-10-01', until: '2026-10-31' }], ['closed cells', closed, { fromDays: true, since: '2026-10-01', until: '2026-10-31' }]]) {
    assert.deepEqual(report(log, args), want, name);
  }
  const spend = (log, month) => ['a', 'b'].map((adapter) => log.spendFor({ adapter, month }));
  assert.deepEqual(spend(closed, '2026-10'), spend(live(rows), null));
});

test('a filter finds what a source spent as a failed leg, and no request twice', () => {
  for (const log of [reopened([CASES.C3[0]]), live([CASES.C3[0]])]) {
    for (const fromDays of [false, true]) {
      const on = (filter, by = ['adapter']) => report(log, { by, filter, fromDays });
      assert.deepEqual(on((e) => e.adapter === 'a'), { groups: { a: gA }, total: gA });
      assert.deepEqual(on((e) => e.adapter === 'b'), { groups: { b: gB }, total: gB });
      assert.equal(on((e) => e.key === KEY).total.requests, 1);
      const { groups, keys } = log.query({ by: ['model', 'account'], fromDays });
      assert.deepEqual(Object.fromEntries(groups.map((g) => [g.group, bucket(g)])), { 'a/m/ACC_A': gA, 'alias/ACC_B': gB });
      assert.deepEqual(keys, [{ key: KEY, requests: 1, denied: 0, refused: 0 }]);
    }
  }
});

/* ----------------------------------------------------------------- screens */

test('a cost that is only a lower bound counts in the cap and the report, and reads as at least that much', () => {
  const r = { ...END, usage: c(26, 7), cost: { ...metered(0.02), partial: true } };
  const want = { b: { requests: 1, input: 26, output: 7, meteredUsd: 0.02, lowerBoundCosts: 1, msTotal: 9 } };
  for (const log of [live([r]), reopened([r])]) {
    assert.equal(log.spendFor({ adapter: 'b' }), 0.02);
    for (const fromDays of [false, true]) assert.deepEqual(report(log, { fromDays }), { groups: want, total: want.b });
    assert.equal(usageJson({ usage: log, now: () => NOW }).groups[0].meteredText, 'en az $0.02');
  }
  assert.deepEqual(screen(r), [26, 7, '26 / 7', 'en az $0.02', '—']);
  const mixed = reopened([r, CASES.C1[0], CASES.C24[0]]); // with an exact cost, and a request without a price
  assert.equal(usageJson({ usage: mixed, now: () => NOW }).totals.meteredText, 'en az $0.027*');
  const table = formatUsageTable(mixed.query({ by: ['adapter'] }));
  assert.match(table, / · metered: at least \$0\.027 \+ 1 unpriced request\(s\), not counted · /);
  assert.match(table, / >=\$0\.027\* /);
});

test('repricing incomplete token counts adds a lower bound, not an unpriced request', () => {
  for (const fields of [mark, { usage: c(8, 0, { unsplit: 40 }) }]) {
    const log = reopened([{ ...END, usage: c(8, 0), cost: unpriced(WHY), ...fields }]);
    for (const fromDays of [false, true]) {
      const { meteredUsd, lowerBoundCosts, unpricedRequests } = log.query({ fromDays }).totals;
      assert.deepEqual({ meteredUsd, lowerBoundCosts, unpricedRequests }, {
        meteredUsd: 0.008, lowerBoundCosts: 1, unpricedRequests: 0,
      });
    }
  }
});

test('a recorded answer with incomplete counts is at least its price in the report and on the screen', () => {
  for (const usage of [{ ...c(8, 0), reason: WHY }, c(8, 0, { unsplit: 40 })]) {
    const log = live([{ ...END, usage }]);
    for (const fromDays of [false, true]) {
      const { meteredUsd, lowerBoundCosts } = log.query({ fromDays }).totals;
      assert.deepEqual({ meteredUsd, lowerBoundCosts }, { meteredUsd: 0.008, lowerBoundCosts: 1 });
    }
    assert.equal(usageJson({ usage: log, now: () => NOW }).totals.meteredText, 'en az $0.008');
  }
});

test('repricing an old row reads its counts, never the raw numbers', () => {
  const old = (usage, cost = { usd: 0, basis: 'unpriced' }) => reopened([{ ...END, model: 'b/m', usage, cost }]);
  const spent = (log, fromDays) => {
    const { meteredUsd, listUsd, lowerBoundCosts } = log.query({ fromDays }).totals;
    return [meteredUsd, listUsd, lowerBoundCosts ?? 0];
  };
  for (const fromDays of [false, true]) {
    assert.deepEqual(spent(old(c(8, -20)), fromDays), [0.008, 0, 1], 'not 0.008 less 0.01');
    assert.deepEqual(spent(old(c(-8, 4)), fromDays), [0.002, 0, 1]);
    assert.deepEqual(spent(old(c(-8, -20)), fromDays), [null, null, 0], 'no count can be read: it stays unpriced');
    assert.deepEqual(spent(old(c(8, -20), { usd: 0, basis: 'subscription' }), fromDays), [0, 0.008, 0]);
    assert.deepEqual(spent(old(c(6, 2)), fromDays), [0.007, 0, 0]);
  }
});

test('a failed leg keeps its kind, so a price added later reaches it too', () => {
  const leg = { target: 'a/m', kind: 'http', status: 502, usage: c(20, 5) };
  const dir = fs.mkdtempSync(path.join(root, 'k-'));
  const file = path.join(dir, 'usage.jsonl');
  new UsageLog(file, { pricing: { 'a/*': null }, now: () => NOW }).record(stamped({ ...END, usage: undefined, _legs: { own: { usage: c(6, 2) }, failed: [leg] } }));
  const [stored] = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(stored.failedLegs[0].kind, 'http');
  assert.equal(stored.failedLegs[0].cost.basis, 'unpriced');
  const { groups } = report(open(dir), {});
  assert.deepEqual([groups.a.meteredUsd, groups.a.unpricedLegs, groups.b.meteredUsd], [0.0225, undefined, 0.007]);
});

test('on purpose: a negative count of an old row reads as 0 and one null leaves the other count, both marked', () => {
  const old = (usage, cost) => ({ ...END, model: 'b/m', usage, cost });
  const part = (more) => ({ b: { requests: 1, unknownUsage: 1, ...more, msTotal: 9 } });
  const ROWS = [
    [old(c(8, -1), metered(0.008)), part({ input: 8, meteredUsd: 0.008 }), [8, null, '8 / ?', '$0.008', '—']],
    [old({ input: 3, output: null }, { usd: null, basis: 'unpriced' }), part({ input: 3, meteredUsd: 0.003, lowerBoundCosts: 1 }), [3, null, '3 / ?', 'fiyatsız', '—']],
  ];
  for (const [r, groups, shown] of ROWS) {
    const log = reopened([r]);
    for (const fromDays of [false, true]) assert.deepEqual(report(log, { fromDays }), { groups, total: groups.b });
    assert.deepEqual(limits(log).key, [200, true], 'the limit keeps its estimate, as before');
    assert.deepEqual(screen(r), shown);
  }
});

test('the request log shows a bare total, and the reports name failed legs only when there are some', () => {
  assert.deepEqual(screen(CASES.C24[0]), [null, null, '40 toplam', 'fiyatsız', '—']);
  assert.deepEqual(screen(CASES.C4[0]), [6, 2, '6 / 2 + 40 toplam', '$0.007', '—']);
  assert.deepEqual(screen(CASES.C8[0]), [null, null, '—', 'fiyatsız', '—']);
  assert.deepEqual(screen(CASES.C25[0]), [8, null, '8 / ?', '$0.008', '—']);
  assert.match(usageCsv([CASES.C24[0]]), /,9,40 toplam,fiyatsız,/);
  assert.match(usageCsv([CASES.C4[0]]), /,9,6\/2 \+ 40 toplam,/);
  const bound = reopened([CASES['a lower bound, the counts unknown'][0]]);
  assert.equal(usageJson({ usage: bound, now: () => NOW }).totals.meteredText, 'en az $0.02');
  const all = reopened([CASES.C2[0], CASES.C4[0]]);
  const page = usageJson({ usage: all, now: () => NOW });
  assert.deepEqual([page.totals.failedLegs, page.totals.failedLegsUnknown, page.totals.unsplit], [2, 1, 40]);
  const a = page.groups.find((g) => g.adapter === 'a');
  assert.deepEqual([a.requests, a.unpricedRequests, a.unpricedLegs, a.meteredText], [0, 0, 1, 'fiyatsız'], 'a failed leg is no request, also when it has no price');
  assert.equal(page.totals.meteredText, '$0.014*');
  const r = all.query({ by: ['adapter'] });
  assert.match(formatUsageTable(r), /\nfailed legs, [^\n]*: 2 \(1 without token counts; 1 unpriced, not counted in metered\)\ntokens reported only as a total, in neither in nor out: 40 \(a 40\)/);
  assert.equal(formatUsageCsv(r).split('\n')[0].split(',p95Ms')[1], ',failedLegs,failedLegsUnknown,unpricedLegs,unsplit');
  for (const line of formatUsageCsv(r).split('\n')) assert.equal(line.split(',').length, 15, line);
  const plain = reopened([CASES.C1[0]]).query({ by: ['adapter'] });
  for (const b of [plain, plain.totals, plain.groups[0]]) assert.deepEqual(Object.keys(b).filter((k) => /failedLegs|Legs$|unsplit|reported/.test(k)), []);
});

test('the MCP report passes the new fields on, and its total holds the tokens known only as one', async () => {
  const dir = path.dirname(reopened([CASES.C2[0], CASES.C4[0]]).file);
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ adapters: {}, aliases: {} }));
  const registry = createToolRegistry();
  await loadBuiltInTools(registry);
  const replies = [];
  const server = createMcpServer({ registry, configFile, dataDir: dir, send: (m) => replies.push(m), context: { now: () => NOW } });
  const ask = async (args) => {
    await server.handle({ jsonrpc: '2.0', id: replies.length, method: 'tools/call', params: { name: 'keysmith_usage', arguments: args } });
    const { totals, sources } = replies.at(-1).result.structuredContent;
    return [totals, sources.find((s) => s.id === 'a')].map(({ requests, failedLegs, failedLegsUnknown, unsplit, tokens }) => [requests, failedLegs, failedLegsUnknown, unsplit, tokens.total]);
  };
  assert.deepEqual(await ask({}), [[2, 2, 1, 40, 56], [0, 2, 1, 40, 40]]);
  assert.deepEqual(await ask({ source: 'a' }), [[0, 2, 1, 40, 40], [0, 2, 1, 40, 40]]);
});

test('keysmith_quota counts the tokens known only as a total', () => {
  const stats = reopened([CASES.C4[0], CASES.C24[0]]).query({ by: ['adapter'] });
  const of = Object.fromEntries(ownNumbers({ stats }).map((s) => [s.source, [s.requests, s.tokens, s.failedLegs, s.unpricedLegs, s.unsplit]]));
  assert.deepEqual(of, { a: [0, { input: 0, output: 0, total: 40 }, 1, 1, 40], b: [2, { input: 6, output: 2, total: 48 }, undefined, undefined, 40] });
});
