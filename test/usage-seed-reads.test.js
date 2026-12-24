/**
 * The limiter's seeds (month tokens, day tokens, day requests per source) come from the usage log. One
 * read serves every source: what is read must not grow with the number of adapters or keys, and the
 * numbers must be those of a walk of the whole log for each question, which is what they were before.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { limitTokensBySource, rowParts } from '../src/leg-usage.js';
import { startOfDay } from '../src/quota.js';

const NOW = Date.parse('2026-12-24T15:00:00Z');
const HOUR = 3_600_000;

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** `n` made-up rows over the 30 days before NOW, in the monthly files a gateway would have left. */
function writeLog(dir, n, sources) {
  const files = new Map();
  for (let i = 0; i < n; i++) {
    const ts = new Date(NOW - 30 * 24 * HOUR + Math.floor((i * (30 * 24 * HOUR - 60_000)) / n)).toISOString();
    const name = ts.startsWith('2026-12') ? 'usage.jsonl' : `usage.jsonl.${ts.slice(0, 7)}`;
    if (!files.has(name)) files.set(name, []);
    files.get(name).push(JSON.stringify(madeUpRow(ts, i, sources)));
  }
  for (const [name, lines] of files) fs.writeFileSync(path.join(dir, name), `${lines.join('\n')}\n`);
  return path.join(dir, 'usage.jsonl');
}

/** Every shape of row the seeds tell apart, in turn. */
function madeUpRow(ts, i, sources) {
  const adapter = sources[i % sources.length];
  const other = sources[(i + 1) % sources.length];
  const usage = { input: 100 + (i % 50), output: i % 20, cacheRead: 0, cacheWrite: 0 };
  const row = { ts, key: `fp:${String(i % 29).padStart(8, '0')}`, account: `acct${i % 5}`, adapter, kind: 'http', model: `${adapter}/m`, status: 'ok', usage };
  const failed = { target: `${other}/m`, adapter: other, kind: 'http', status: 502, usage: { input: 7, output: 0 } };
  switch (i % 11) {
    case 1: return { ...row, requests: 2 };
    case 2: return { ...row, retries: 1 };
    case 3: return { ...row, requests: 1, failedLegs: [{ ...failed, requests: 2 }], own: { usage } }; // each leg named
    case 4: return { ...row, failedLegs: [failed] }; // written before rows had `own`
    case 5: return { ...row, status: 'limited', usage: null };
    case 6: return { ...row, status: 'error', usage: null };
    case 7: return { ...row, face: 'external', requests: 5 };
    case 8: return { ...row, face: 'batch', batch: true, requests: 1 };
    case 9: return { ...row, usage: null, usageReason: 'made up', bytesIn: 400, bytesOut: 40 };
    case 10: return { ...row, cache: 'hit' };
    default: return row;
  }
}

/** `passedLimits` of src/usage.js, for the legs that madeUpRow writes. */
function passed(leg) {
  if ((leg.kind && leg.kind !== 'http') || leg.batch || leg.face === 'external' || /^hit/.test(leg.cache || '')) return false;
  if (leg.status === 'limited') return false;
  return leg.failedLeg === true || leg.status === 'ok' || leg.usage === null;
}

/** The three questions as they were answered before: a walk of the log for each one. */
function byWalk(file, now = NOW) {
  const log = new UsageLog(file, { now: () => now });
  const tokens = (since) => {
    const out = {};
    for (const row of log.rowsSince(since)) for (const [id, n] of limitTokensBySource(row)) if (id && n > 0) out[id] = (out[id] || 0) + n;
    return out;
  };
  const requests = (since) => {
    const out = {};
    const retries = (x) => (x?.retries > 0 ? x.retries : 0);
    for (const row of log.rowsSince(since)) {
      const legs = rowParts(row);
      const failed = legs.length > 1 ? row.failedLegs.map(retries) : [];
      failed.push(Math.max(0, retries(row) - failed.reduce((n, x) => n + x, 0)));
      legs.forEach((leg, i) => {
        const written = leg?.face !== 'external' && !leg?.batch && Number.isInteger(leg?.requests);
        const n = written ? leg.requests : passed(leg) ? 1 + failed[i] : 0;
        if (leg?.adapter && n > 0) out[leg.adapter] = (out[leg.adapter] || 0) + n;
      });
    }
    return out;
  };
  const month = Date.parse(`${new Date(now).toISOString().slice(0, 7)}-01T00:00:00Z`);
  const [local, utc] = [startOfDay(now), startOfDay(now, 'utc')];
  return { month: tokens(month), dayTokens: [tokens(local), tokens(utc)], dayRequests: [requests(local), requests(utc)] };
}

const answers = (log) => ({
  month: log.monthTokensByAdapter(),
  dayTokens: [log.dayTokensByAdapter(), log.dayTokensByAdapter('utc')],
  dayRequests: [log.dayRequestsByAdapter(), log.dayRequestsByAdapter('utc')],
});

/** Bytes read from usage files while `fn` runs, however they are opened. */
async function bytesRead(t, fn) {
  const { openSync, readSync, closeSync } = fs;
  const watched = new Set();
  let bytes = 0;
  const mocks = [
    t.mock.method(fs, 'openSync', (file, ...rest) => {
      const fd = openSync(file, ...rest);
      if (path.basename(String(file)).startsWith('usage.jsonl')) watched.add(fd);
      return fd;
    }),
    t.mock.method(fs, 'readSync', (fd, ...rest) => {
      const n = readSync(fd, ...rest);
      if (watched.has(fd)) bytes += n;
      return n;
    }),
    t.mock.method(fs, 'closeSync', (fd) => {
      watched.delete(fd);
      return closeSync(fd);
    }),
  ];
  try {
    await fn();
  } finally {
    for (const m of mocks) m.mock.restore();
  }
  return bytes;
}

const names = (n) => Array.from({ length: n }, (_, i) => `src${i}`);

test('the seeds are those of a walk of the log for each question, for every shape of row', (t) => {
  const file = writeLog(tmp(t), 3300, names(7));
  const log = new UsageLog(file, { now: () => NOW });
  const want = byWalk(file);
  assert.equal(Object.keys(want.month).length, 7);
  assert.ok(Object.keys(want.dayRequests[0]).length > 0);
  assert.deepEqual(answers(log), want);
  assert.deepEqual(answers(log), want, 'asked again');
});

test('the seeds follow every way the log can change', (t) => {
  const dir = tmp(t);
  const file = writeLog(dir, 1100, names(4));
  const clock = { t: NOW };
  const log = new UsageLog(file, { now: () => clock.t });
  const row = (ts, more) => ({ ts: new Date(ts).toISOString(), adapter: 'src1', kind: 'http', model: 'src1/m', status: 'ok', usage: { input: 1000, output: 1 }, ...more });
  const same = (what) => assert.deepEqual(answers(log), byWalk(file, clock.t), what);
  same('at start');
  log.record(row(NOW));
  same('a row of this process');
  fs.appendFileSync(file, `${JSON.stringify(row(NOW, { adapter: 'new' }))}\n${JSON.stringify(row(NOW))}\n`);
  assert.equal(log.monthTokensByAdapter().new, 1001);
  same('rows of another process');
  const line = JSON.stringify(row(NOW, { adapter: 'torn' }));
  fs.appendFileSync(file, line.slice(0, 40));
  same('half a line');
  fs.appendFileSync(file, `${line.slice(40)}\n`);
  assert.equal(log.monthTokensByAdapter().torn, 1001);
  same('its other half');
  fs.appendFileSync(file, 'not json\n');
  same('a line that is not JSON');
  log.record(row(NOW - 60 * HOUR, { face: 'external', source: 'src1' }));
  log.record(row(NOW - 60 * HOUR, { face: 'batch', batch: true }));
  same('a late row of an external run and of a batch');
  log.record(row(NOW - 60 * HOUR));
  same("a gateway row of days ago, which ends a day's walk");
  log.record(row(NOW));
  same('and a row after it');
  log.record(row(Date.parse('2026-11-30T23:00:00Z')));
  same('a late row in the closed month');
  const text = fs.readFileSync(file, 'utf8').split('\n');
  fs.writeFileSync(file, `${text.slice(0, -40).join('\n')}\n`);
  same('a shorter file');
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(row(NOW))}\n`);
  fs.renameSync(`${file}.tmp`, file);
  same('another file in its place');
  fs.unlinkSync(`${file}.2026-11`);
  same('a removed month');
  clock.t = Date.parse('2026-12-25T15:00:00Z');
  same('the next day');
  clock.t = Date.parse('2027-01-01T00:30:00Z');
  same('the next month, before its first row');
  log.record(row(clock.t));
  assert.ok(fs.existsSync(`${file}.2026-12`));
  same('and after it');
  fs.unlinkSync(file);
  same('no file');
});

test('a changed answer does not change the kept one', (t) => {
  const file = writeLog(tmp(t), 220, names(3));
  const log = new UsageLog(file, { now: () => NOW });
  const got = log.monthTokensByAdapter();
  got.src0 = -1;
  assert.deepEqual(log.monthTokensByAdapter(), byWalk(file).month);
});

/** A gateway over a made-up log, one request to each source, each with a key of its own; the bytes it read. */
async function serveEach(t, { sources, keys, rows }) {
  const dir = tmp(t);
  const ids = names(sources);
  const file = writeLog(dir, rows, ids);
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => upstream.close(r)));
  const catalogue = path.join(dir, 'catalogue.json');
  // Half of the sources have limits. What every source spent is counted all the same.
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: ids.filter((_, i) => i % 2 === 0).map((id, i) => ({
    id, reach: { keysmith: id }, dayBoundary: i % 2 ? 'utc' : 'local', models: [],
    limits: { requestsPerDay: 1e9, tokensPerDay: 1e12, tokensPerMonth: 1e12 },
  })) }));
  const secrets = Array.from({ length: keys }, (_, i) => `ks_FAKEseedkey_${String(i).padStart(4, '0')}_0123456789abcdef`);
  const cfg = {
    auth: { enabled: true, keys: secrets.map((key) => ({ key, allow: ['src*'], perDay: 1e6, tokensPerDay: 1e12, usdPerMonth: 1e5 })) },
    catalogue,
    adapters: Object.fromEntries(ids.map((id) => [id, { kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: false, models: ['m'] }])),
  };
  let last;
  let ms;
  const bytes = await bytesRead(t, async () => {
    const usage = new UsageLog(file, { now: () => NOW });
    const gateway = new Gateway(cfg, { usage, now: () => NOW });
    const server = createServer(gateway, cfg, { usage, now: () => NOW });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const t0 = performance.now();
    try {
      for (let i = 0; i < Math.max(sources, keys); i++) {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${secrets[i % keys]}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: `${ids[i % sources]}/m`, messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 200, await res.text());
      }
      ms = performance.now() - t0;
      last = Object.fromEntries(ids.map((id) => [id, gateway.catalogue.state.get(id).monthTokens]));
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
  assert.deepEqual(last, byWalk(file).month, 'the limiter counts what the log holds');
  const size = fs.readdirSync(dir).filter((f) => f.startsWith('usage.jsonl')).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
  t.diagnostic(`${sources} sources, ${keys} keys: ${(bytes / size).toFixed(2)} times the log read, requests ${ms.toFixed(0)} ms`);
  return bytes / size;
}

test('what a gateway reads of the log does not grow with its adapters or its keys', async (t) => {
  const rows = 12_000;
  const few = await serveEach(t, { sources: 2, keys: 2, rows });
  const adapters = await serveEach(t, { sources: 20, keys: 2, rows });
  const keys = await serveEach(t, { sources: 2, keys: 29, rows });
  // Rows of these requests and the ends of the files are read again: a part of a log, never one more of it.
  assert.ok(adapters < few + 0.5, `20 adapters read ${adapters.toFixed(2)} logs, 2 read ${few.toFixed(2)}`);
  assert.ok(keys < few + 0.5, `29 keys read ${keys.toFixed(2)} logs, 2 read ${few.toFixed(2)}`);
});
