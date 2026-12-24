/**
 * FAB-4796: where a source's limits come from (`limitsSource`) and whose midnight its daily
 * counters start at (`dayBoundary`). The clock is fake and TZ is set per test; HOME, config and
 * data are temp folders.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CatalogueLimiter, catalogueLimitError, loadCatalogue } from '../src/catalogue.js';
import { Gateway } from '../src/gateway.js';
import { SourceDailyQuota } from '../src/quota.js';
import { finalRefusal } from '../src/server.js';
import { UsageLog, formatUsageTable } from '../src/usage.js';
import { runCli } from './run-cli.js';

const EAST = 'Europe/Istanbul'; // UTC+3 all year: UTC midnight is 03:00 local
const WEST = 'America/Los_Angeles'; // UTC-8 in winter: UTC midnight is 16:00 local
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-boundary-'));
const envBefore = { TZ: process.env.TZ, KEYSMITH_DATA: process.env.KEYSMITH_DATA };
process.env.KEYSMITH_DATA = path.join(root, 'data');
after(() => {
  for (const [k, v] of Object.entries(envBefore)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  fs.rmSync(root, { recursive: true, force: true });
});

let n = 0;
const file = (name) => { const d = path.join(root, `t${n++}`); fs.mkdirSync(d, { recursive: true }); return path.join(d, name); };
const ms = (iso) => Date.parse(iso);
const source = (id, limits, extra = {}) => ({ id, reach: { keysmith: id }, limits, models: [], ...extra });
function catalogue(...sources) {
  const f = file('catalogue.json');
  fs.writeFileSync(f, JSON.stringify({ version: 1, sources }));
  return f;
}
function limiter(at, f, extra = {}) {
  const clock = { t: ms(at) };
  return { clock, l: new CatalogueLimiter({ catalogue: loadCatalogue(f, { log: () => {} }), now: () => clock.t, ...extra }) };
}
const DOC = { url: 'https://docs.example.com/limits', read: '2026-12-22' };
const GUESS = { estimate: true, by: 'the operator', read: '2026-12-22' };

test('the reader takes limitsSource and dayBoundary, and works the same without them', () => {
  const logs = [];
  const got = loadCatalogue(catalogue(
    source('bare', { requestsPerDay: 5 }),
    source('doc', { requestsPerDay: 5 }, { limitsSource: { ...DOC, note: 'reset measured at 00:00 UTC' }, dayBoundary: 'utc' }),
    source('guess', { requestsPerDay: 5 }, { limitsSource: GUESS, dayBoundary: 'local' }),
  ), { log: (m) => logs.push(m) }).get();
  assert.deepEqual([got.get('bare').limitsSource, got.get('bare').dayBoundary], [null, 'local']);
  assert.deepEqual([got.get('doc').limitsSource, got.get('doc').dayBoundary], [{ ...DOC, note: 'reset measured at 00:00 UTC' }, 'utc']);
  assert.deepEqual([got.get('guess').limitsSource, got.get('guess').dayBoundary], [GUESS, 'local']);
  assert.deepEqual(logs, []);
});

test('a wrong shape is named once, never quoted, and the limits still hold', () => {
  for (const [bad, says] of [
    [{ limitsSource: 'estimate-xyz' }, /limitsSource must be \{ url, read \} or/],
    [{ limitsSource: null }, /limitsSource must be/],
    [{ limitsSource: [DOC] }, /limitsSource must be/],
    [{ limitsSource: { read: '2026-12-22' } }, /limitsSource must be/],
    [{ limitsSource: { ...DOC, ...GUESS } }, /limitsSource must be/],
    [{ limitsSource: { url: DOC.url } }, /limitsSource\.read must be a date/],
    [{ limitsSource: { ...DOC, read: '2026-02-30' } }, /limitsSource\.read must be a date/],
    [{ limitsSource: { ...DOC, url: 'xyz' } }, /limitsSource\.url must be/],
    [{ limitsSource: { ...DOC, url: 'https://user:xyz@example.com/' } }, /limitsSource\.url must be/],
    [{ limitsSource: { ...GUESS, estimate: 'xyz' } }, /"estimate": true and "by"/],
    [{ limitsSource: { estimate: true, read: '2026-12-22' } }, /"estimate": true and "by"/],
    [{ limitsSource: { ...DOC, note: 5 } }, /limitsSource\.note must be text/],
    [{ dayBoundary: 'xyz' }, /dayBoundary must be "utc" or "local"/],
  ]) {
    const logs = [];
    const reader = loadCatalogue(catalogue(source('src', { requestsPerDay: 5 }, bad), source('next', { requestsPerDay: 7 })), { log: (m) => logs.push(m) });
    reader.get();
    const got = reader.get();
    assert.equal(logs.length, 1, JSON.stringify(bad));
    assert.match(logs[0], says);
    assert.match(logs[0], /^catalogue: catalogue\.json: source "src": /);
    assert.doesNotMatch(logs[0], /xyz/);
    const { limits, limitsSource, dayBoundary } = got.get('src');
    assert.deepEqual([limits.requestsPerDay, limitsSource, dayBoundary], [5, null, 'local']);
    assert.equal(got.get('next').limits.requestsPerDay, 7);
  }
});

for (const [tz, utcMidnight, localMidnight, resets] of [
  [EAST, '2026-12-22T00:00:00Z', '2026-12-22T21:00:00Z', '03:00 local'],
  [WEST, '2026-12-22T00:00:00Z', '2026-12-22T08:00:00Z', '16:00 local'],
]) {
  test(`${tz}: each source's daily limits reset at its own midnight, side by side`, () => {
    process.env.TZ = tz;
    for (const spend of ['requestsPerDay', 'tokensPerDay']) {
      const f = catalogue(source('u', { [spend]: 1 }, { dayBoundary: 'utc' }), source('l', { [spend]: 1 }, { dayBoundary: 'local' }), source('d', { [spend]: 1 }));
      const { l, clock } = limiter('2026-12-21T23:00:00Z', f);
      const use = () => ['u', 'l', 'd'].map((id) => {
        const r = l.admit(id);
        if (r.ok) l.noteTokens(id, 1);
        return r.ok || r.retryAfter;
      });
      const until = (iso) => (ms(iso) - clock.t) / 1000;
      assert.deepEqual(use(), [true, true, true]);
      clock.t = ms(utcMidnight) - 1000;
      const u = l.admit('u');
      assert.equal(u.retryAfter, 1);
      assert.deepEqual(use(), [1, until(localMidnight), until(localMidnight)]);
      const refused = finalRefusal(catalogueLimitError('u', u), { now: clock.t, fastRefusalSeconds: 0 });
      assert.match(refused.message, new RegExp(`resets at ${resets}$`));
      clock.t = ms(utcMidnight);
      assert.deepEqual(use(), [true, until(localMidnight), until(localMidnight)]);
      clock.t = ms(localMidnight) - 1000;
      assert.deepEqual(use(), [until('2026-12-23T00:00:00Z'), 1, 1]);
      clock.t = ms(localMidnight);
      assert.deepEqual(use(), [until('2026-12-23T00:00:00Z'), true, true]);
    }
  });
}

test('a DST change moves the local reset only: a UTC day is always 24 h', () => {
  process.env.TZ = WEST;
  const f = catalogue(source('u', { requestsPerDay: 1 }, { dayBoundary: 'utc' }), source('l', { requestsPerDay: 1 }));
  for (const [localStart, hours] of [['2026-11-01T07:00:00Z', 25], ['2026-03-08T08:00:00Z', 23]]) {
    const { l, clock } = limiter(localStart, f);
    for (const id of ['u', 'l']) l.admit(id);
    assert.equal(l.admit('l').retryAfter, hours * 3600);
    clock.t = ms(`${localStart.slice(0, 10)}T00:00:00Z`) + 24 * 3600_000;
    assert.equal(l.admit('u').ok, true);
    assert.equal(l.admit('u').retryAfter, 24 * 3600);
  }
});

test('an account refusal closes the group until the source\'s own midnight', () => {
  process.env.TZ = EAST;
  const { l } = limiter('2026-12-21T22:00:00Z', catalogue(source('u', {}, { group: 'g', dayBoundary: 'utc' }), source('l', {}, { group: 'h' })));
  assert.equal(l.noteAccountRefusal('u', 402), ms('2026-12-22T00:00:00Z'));
  assert.equal(l.noteAccountRefusal('l', 402), ms('2026-12-22T21:00:00Z'));
});

for (const [tz, now, rows, want] of [
  // 01:00 local on the 22nd, still the 21st in UTC.
  [EAST, '2026-12-21T22:00:00Z', [['2026-12-20T23:30:00Z', 1], ['2026-12-21T00:00:00Z', 10], ['2026-12-21T20:59:59Z', 100], ['2026-12-21T21:00:00Z', 1000]], { u: 1110, l: 1000 }],
  // 17:00 local on 31 December, already January in UTC: the local day spans two monthly files.
  [WEST, '2027-01-01T01:00:00Z', [['2026-12-31T07:59:59Z', 1], ['2026-12-31T08:00:00Z', 10], ['2026-12-31T23:59:59Z', 100], ['2027-01-01T00:00:00Z', 1000]], { u: 1000, l: 1110 }],
]) {
  test(`${tz}: after a restart the day's tokens are counted from the log's rows since the source's midnight`, () => {
    process.env.TZ = tz;
    const log = file('usage.jsonl');
    const clock = { t: 0 };
    const writer = new UsageLog(log, { now: () => clock.t });
    for (const [ts, input] of rows) {
      clock.t = ms(ts);
      for (const adapter of ['u', 'l']) writer.record({ adapter, model: `${adapter}/m`, status: 'ok', usage: { input, output: 0 } });
    }
    clock.t = ms(now);
    for (const [spare, ok] of [[0, false], [1, true]]) {
      const f = catalogue(source('u', { tokensPerDay: want.u + spare }, { dayBoundary: 'utc' }), source('l', { tokensPerDay: want.l + spare }));
      const usage = new UsageLog(log, { now: () => clock.t });
      const gw = new Gateway({ adapters: {}, catalogue: f }, { log: () => {}, usage, now: () => clock.t });
      const summary = usage.sourceDailySummary(gw.catalogue.catalogue.get());
      assert.deepEqual(Object.fromEntries(summary.map((r) => [r.adapter, r.tokens.used])), want);
      for (const id of ['u', 'l']) {
        assert.equal(gw.catalogue.admit(id).ok, ok, id);
        assert.equal(gw.catalogue.state.get(id).dayTokens, want[id]);
      }
    }
  });
}

test('after a restart the day\'s requests are counted from the legs the log says were asked, and an unreadable log counts none', () => {
  process.env.TZ = EAST;
  const log = file('usage.jsonl');
  const clock = { t: ms('2026-12-21T20:59:00Z') }; // 23:59 local on the 21st
  const writer = new UsageLog(log, { now: () => clock.t });
  const row = (more) => writer.record({ adapter: 'l', model: 'l/m', kind: 'http', status: 'ok', usage: { input: 1, output: 1 }, ...more });
  row(); // yesterday's here, today's in UTC
  clock.t = ms('2026-12-21T21:00:00Z');
  row();
  row({ status: 'error', usage: null }); // asked, and named no counts
  row({ status: 'error', usage: undefined }); // refused here
  row({ status: 'limited', usage: null });
  row({ cache: 'hit' });
  row({ face: 'batch', batch: true, requests: 1 }); // as batch.js writes it
  row({ face: 'external' });
  row({ kind: 'cli' });
  row({ retries: 1 }); // two requests
  row({ usage: undefined, _legs: { own: { usage: { input: 1, output: 1 } }, failed: [{ target: 'u/m', adapter: 'u', kind: 'http', status: 502 }] } });
  row({ status: 'error', usage: undefined, _legs: { own: undefined, failed: [{ target: 'u/m', adapter: 'u', kind: 'http', status: 502 }] } }); // its last leg was refused here
  const want = { u: 2, l: 5 };
  assert.deepEqual(writer.dayRequestsByAdapter(), want);
  assert.deepEqual(writer.dayRequestsByAdapter('utc'), { u: 2, l: 6 });
  const f = catalogue(source('u', { requestsPerDay: 3 }), source('l', { requestsPerDay: 6 }));
  const usage = new UsageLog(log, { now: () => clock.t });
  const gw = new Gateway({ adapters: {}, catalogue: f }, { log: () => {}, usage, now: () => clock.t });
  assert.deepEqual(Object.fromEntries(usage.sourceDailySummary(gw.catalogue.catalogue.get()).map((r) => [r.adapter, r.requests.used])), want);
  for (const id of ['u', 'l']) assert.deepEqual([gw.catalogue.admit(id).ok, gw.catalogue.admit(id).ok], [true, false], id);
  const { l } = limiter('2026-12-22T10:00:00Z', f, { seedDayRequests: () => { throw new Error('FAKE unreadable log'); } });
  assert.deepEqual([1, 2, 3, 4].map(() => l.admit('u').ok), [true, true, true, false]);
});

test('a row that says how many requests each leg was sent is counted by that alone, an older row by its retries, and an external run not at all', () => {
  process.env.TZ = EAST;
  const usage = new UsageLog(file('usage.jsonl'), { now: () => ms('2026-12-21T21:00:00Z') });
  const day = (more) => {
    const before = usage.dayRequestsByAdapter();
    usage.record({ adapter: 'l', model: 'l/m', kind: 'http', status: 'ok', usage: { input: 1, output: 1 }, ...more });
    const after = usage.dayRequestsByAdapter();
    return ['u', 'l'].map((id) => (after[id] || 0) - (before[id] || 0));
  };
  const legs = (failed, own = { usage: { input: 1, output: 1 } }) => ({ usage: undefined, _legs: { own, failed: [{ target: 'u/m', adapter: 'u', kind: 'http', status: 502, ...failed }] } });
  assert.deepEqual(day({ requests: 2 }), [0, 2]);
  assert.deepEqual(day({ requests: 1, retries: 3 }), [0, 1]);
  assert.deepEqual(day({ requests: 0, status: 'error', usage: null }), [0, 0], 'refused here, and nobody marked it');
  assert.deepEqual(day({ requests: 1, retries: 1, ...legs({ requests: 2 }) }), [2, 1]);
  assert.deepEqual(day({ requests: 2, retries: 1, ...legs({ requests: 2, retries: 1 }) }), [2, 2]);
  assert.deepEqual(day({ requests: 0, status: 'error', ...legs({ requests: 1 }, undefined) }), [1, 0]);
  assert.deepEqual(day({ retries: 1 }), [0, 2], 'older');
  assert.deepEqual(day({ retries: 3, ...legs({ retries: 1 }) }), [2, 3], 'older, with a failed leg');
  assert.deepEqual(day({ face: 'external', requests: 40 }), [0, 0]);
});

test('the day\'s requests are read from the log only for a source with requestsPerDay, also when it is set while the gateway runs', () => {
  process.env.TZ = EAST;
  const read = [];
  const f = catalogue(source('s', { tokensPerDay: 60 }));
  const { l, clock } = limiter('2026-12-22T10:00:00Z', f, { seedDayRequests: (id) => { read.push(id); return 4; } });
  assert.equal(l.admit('s').ok, true);
  assert.deepEqual(read, []);
  fs.writeFileSync(f, JSON.stringify({ version: 1, sources: [source('s', { tokensPerDay: 60, requestsPerDay: 6 })] }));
  assert.deepEqual([1, 2, 3].map(() => l.admit('s').ok), [true, true, false], 'the log has 4, the one of this process among them');
  clock.t = ms('2026-12-22T21:00:00Z');
  assert.equal(l.admit('s').ok, true);
  assert.equal(l.state.get('s').dayCount, 1);
  assert.deepEqual(read, ['s'], 'read once');
});

test('rows that another process writes meanwhile are in a running gateway\'s day only after a restart', () => {
  process.env.TZ = EAST;
  const now = () => ms('2026-12-22T10:00:00Z');
  const log = file('usage.jsonl');
  const f = catalogue(source('s', { requestsPerDay: 3 }));
  const start = () => new Gateway({ adapters: {}, catalogue: f }, { log: () => {}, usage: new UsageLog(log, { now }), now }).catalogue;
  const running = start();
  assert.equal(running.admit('s').ok, true);
  const doctor = new UsageLog(log, { now });
  for (let i = 0; i < 3; i++) doctor.record({ adapter: 's', model: 's/m', kind: 'http', status: 'ok', requests: 1, client: 'keysmith-doctor', usage: { input: 1, output: 1 } });
  assert.deepEqual([running.admit('s').ok, running.state.get('s').dayCount], [true, 2]);
  assert.equal(start().admit('s').ok, false);
});

test('a dayBoundary edited while the gateway runs counts the tokens again from the log', () => {
  process.env.TZ = EAST;
  const f = catalogue(source('s', { tokensPerDay: 60 }));
  const { l } = limiter('2026-12-22T10:00:00Z', f, { seedDayTokens: (id, boundary) => (boundary === 'utc' ? 5 : 40) });
  l.noteTokens('s', 10);
  assert.equal(l.admit('s').ok, true);
  assert.equal(l.state.get('s').dayTokens, 50);
  fs.writeFileSync(f, JSON.stringify({ version: 1, sources: [source('s', { tokensPerDay: 60 }, { dayBoundary: 'utc' })] }));
  assert.equal(l.admit('s').ok, true);
  assert.equal(l.state.get('s').dayTokens, 5);
  assert.equal(l.state.get('s').dayCount, 2, 'the request count is kept');
});

test('the quota view and its warnings follow each source\'s day, also across a restart', async () => {
  process.env.TZ = EAST;
  const f = catalogue(source('u', { requestsPerDay: 2 }, { dayBoundary: 'utc', limitsSource: DOC }), source('l', { requestsPerDay: 2 }));
  const clock = { t: ms('2026-12-21T20:00:00Z') }; // 23:00 local
  const usage = new UsageLog(file('usage.jsonl'), { now: () => clock.t });
  let warnings = [];
  let l;
  const start = () => {
    l = new CatalogueLimiter({ catalogue: loadCatalogue(f, { log: () => {} }), now: () => clock.t });
    l.reportDailyQuota(usage, (m) => warnings.push(m));
  };
  const spend = async () => {
    for (const id of ['u', 'l']) { l.admit(id); l.admit(id); }
    await l.dailyQuota.flush();
    const out = warnings;
    warnings = [];
    return out;
  };
  const view = () => usage.sourceDailySummary(loadCatalogue(f).get()).map((r) => [r.adapter, r.day, r.requests.used, r.resetsAt]);
  const capped = (id, reset) => `source "${id}" is at its daily cap: 2 of 2 requests used (resets ${reset}.000Z)`;

  start();
  assert.deepEqual(await spend(), [capped('u', '2026-12-22T00:00:00'), capped('l', '2026-12-21T21:00:00')]);
  // 00:30 local: the local source starts over; the UTC one is still on the 21st.
  clock.t = ms('2026-12-21T21:30:00Z');
  assert.deepEqual(view(), [['u', '2026-12-21', 2, '2026-12-22T00:00:00.000Z'], ['l', '2026-12-22', 0, '2026-12-22T21:00:00.000Z']]);
  const table = formatUsageTable(usage.query({ by: ['model'] }), { sourceDaily: usage.sourceDailySummary(loadCatalogue(f).get()) });
  assert.match(table, /source daily caps \(2026-12-22, resets at local midnight\):\n {2}u {2}2 \/ 2 requests \(100\.0%\) · UTC day 2026-12-21, resets 2026-12-22T00:00:00\.000Z\n {2}l {2}0 \/ 2 requests \(0\.0%\)$/m);
  start(); // a restart: only the local source's warning is due again
  assert.deepEqual(await spend(), [capped('l', '2026-12-22T21:00:00')]);
  // 03:30 local: now the UTC source starts over, the local one does not.
  clock.t = ms('2026-12-22T00:30:00Z');
  assert.deepEqual(view().map((r) => r.slice(0, 3)), [['u', '2026-12-22', 0], ['l', '2026-12-22', 2]]);
  assert.deepEqual(await spend(), [capped('u', '2026-12-23T00:00:00')]);
  assert.deepEqual(usage.sourceDailySummary(loadCatalogue(f).get())[0].limitsSource, DOC);
});

test('a quota file written before rows had their own day is still read as local days', () => {
  process.env.TZ = EAST;
  const log = file('usage.jsonl');
  const usage = new UsageLog(log, { now: () => ms('2026-12-22T10:00:00Z') });
  const got = (day) => {
    fs.writeFileSync(path.join(path.dirname(log), '.usage.jsonl.source-quota'), JSON.stringify({ day, sources: [['l', { requests: 3 }]] }));
    return usage.sourceDailySummary(loadCatalogue(catalogue(source('l', { requestsPerDay: 9 }))).get())[0].requests.used;
  };
  assert.equal(got('2026-12-22'), 3);
  assert.equal(got('2026-12-21'), 0);
});

test('doctor shows where each source\'s limits come from, and which sources say nothing', async () => {
  const home = path.dirname(file('x'));
  const config = path.join(home, 'config.json');
  const env = { ...process.env, HOME: home, TZ: EAST, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data') };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete env[k];
  fs.writeFileSync(config, JSON.stringify({
    auth: { enabled: false }, adapters: {},
    catalogue: catalogue(
      source('doc', { requestsPerMinute: 20, requestsPerDay: 5000 }, { limitsSource: DOC, dayBoundary: 'utc' }),
      source('guess', { tokensPerDay: 9 }, { limitsSource: { ...GUESS, note: 'half of what was seen' } }),
      source('bare', { tokensPerMonth: 9 }),
      source('wrong', { requestsPerDay: 9 }, { dayBoundary: 'UTC', limitsSource: DOC }),
      source('unlimited', {}),
    ),
  }), { mode: 0o600 });
  const r = await runCli(['doctor'], { env });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /· doc: 20 requests\/min, 5000 requests\/day · UTC day · https:\/\/docs\.example\.com\/limits \(read 2026-12-22\)\n/);
  assert.match(r.stdout, /· guess: 9 tokens\/day · local day · estimate by the operator, 2026-12-22 · half of what was seen\n/);
  assert.match(r.stdout, /! bare: 9 tokens\/month · no limitsSource/);
  assert.match(r.stdout, /✗ catalogue: catalogue\.json: source "wrong": dayBoundary must be "utc" or "local"/);
  assert.doesNotMatch(r.stdout, /unlimited/);
});

test('a source nobody asks any more leaves the saved view at its own midnight, though the one that asks is on the same day', async () => {
  process.env.TZ = EAST;
  const clock = { t: ms('2026-12-21T22:00:00Z') }; // 01:00 local on the 22nd; the UTC day is still the 21st
  const quota = new SourceDailyQuota({ log: () => {}, now: () => clock.t });
  const u = { source: 'u', limits: {}, dayBoundary: 'utc' };
  const l = { source: 'l', limits: {} };
  quota.note('u', 'requests', 1, clock.t, u);
  quota.note('l', 'requests', 1, clock.t, l);
  clock.t = ms('2026-12-22T01:00:00Z'); // past UTC midnight; the local day has not changed
  quota.note('l', 'requests', 2, clock.t, l);
  assert.deepEqual([...quota.sources.keys()], ['l']);
  quota.note('u', 'requests', 1, clock.t, u);
  assert.equal(quota.sources.get('u').day, '2026-12-22Z');
});
