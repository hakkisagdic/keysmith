/**
 * FAB-5504: five findings of the FAB-4891 reading of `keysmith batch submit`, and the small notes
 * beside them. Every case runs the real CLI in its own data folder against a local stub upstream;
 * a preloaded clock fixes the time, and can turn it at the moment the batch folder is listed (the
 * scan of the earlier jobs), so a decision that reads the clock twice is caught at a boundary.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fmtUsd } from '../src/usage.js';
import { armExitWatchdog } from './exit-watchdog.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const cleanups = [];
const children = new Map();
after(async () => {
  armExitWatchdog({ label: 'batch-bulgular.test.js' });
  const running = [...children.entries()];
  for (const [c] of running) {
    if (c.exitCode === null && c.signalCode === null) {
      try { c.kill('SIGKILL'); } catch {}
    }
  }
  await Promise.all(running.map(([, closed]) => closed));
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.promises.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  return d;
}

// KS_TEST_NOW moves the clock; KS_TEST_FLIP moves it again when the batch folder is first listed.
const CLOCK = path.join(tmpDir('ks-bulgu-clock-'), 'clock.mjs');
fs.writeFileSync(CLOCK, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const D = Date;
let off = process.env.KS_TEST_NOW ? D.parse(process.env.KS_TEST_NOW) - D.now() : 0;
globalThis.Date = class extends D {
  constructor(...a) { if (a.length) super(...a); else super(D.now() + off); }
  static now() { return D.now() + off; }
};
const flip = process.env.KS_TEST_FLIP;
if (flip) {
  const read = fs.readdirSync;
  let done = false;
  fs.readdirSync = (p, ...a) => {
    if (!done && String(p).endsWith('/batch')) { done = true; off = D.parse(flip) - D.now(); }
    return read(p, ...a);
  };
  syncBuiltinESMExports();
}
`);

/** A stub Message Batches endpoint. `answer(req)` may return { status, delayMs }; the default is a taken job. */
async function upstream(answer = null) {
  let posts = 0;
  const sockets = new Set();
  const timers = new Set();
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', async () => {
      if (req.method === 'POST' && /\/messages\/batches$/.test(req.url)) posts++;
      const a = (answer && (await answer(req))) || null;
      if (a?.delayMs) await new Promise((r) => {
        const t = setTimeout(() => { timers.delete(t); r(); }, a.delayMs);
        timers.add(t);
      });
      if (a?.status) {
        res.writeHead(a.status, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'stub upstream refused' } }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'mb_FAKE_taken', processing_status: 'in_progress', request_counts: {} }));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((resolve) => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    server.close(finish);
    for (const socket of sockets) socket.destroy();
    server.closeAllConnections?.();
  }));
  return { port: server.address().port, posts: () => posts };
}

const LINE = { custom_id: 'r1', params: { model: 'claude-opus-5-5', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] } };

function docFor(port, extra = {}) {
  return {
    auth: { enabled: false },
    batch: { enabled: true },
    adapters: { bpay: { kind: 'http', wire: 'anthropic', baseUrl: `http://127.0.0.1:${port}/bpay/v1`, apiKey: 'FAKE-batch-key-0000' } },
    ...extra,
  };
}

function sandbox(doc) {
  const home = tmpDir('ks-bulgu-');
  const config = path.join(home, 'config.json');
  const data = path.join(home, 'data');
  const dir = path.join(data, 'batch');
  fs.writeFileSync(config, JSON.stringify({ host: '127.0.0.1', port: 0, ...doc }), { mode: 0o600 });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const input = path.join(home, 'in.jsonl');
  fs.writeFileSync(input, JSON.stringify(LINE) + '\n');
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data, TZ: 'UTC', NODE_OPTIONS: `--import=${CLOCK}` };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KS_TEST_NOW', 'KS_TEST_FLIP']) delete env[k];
  const put = (name, value) => fs.writeFileSync(path.join(dir, name.endsWith('.json') ? name : `${name}.json`), typeof value === 'string' ? value : JSON.stringify(value));
  const run = (clock, ...args) => new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, 'batch', 'submit', input, '--adapter', 'bpay', '--cap-usd', '5', ...args], {
      env: { ...env, ...(clock.now ? { KS_TEST_NOW: clock.now } : {}), ...(clock.flip ? { KS_TEST_FLIP: clock.flip } : {}) },
    });
    let all = '';
    c.stdout.on('data', (d) => (all += d));
    c.stderr.on('data', (d) => (all += d));
    let closed;
    children.set(c, new Promise((r) => { closed = r; }));
    c.on('close', (status) => {
      children.delete(c);
      closed();
      resolve({ status, all });
    });
  });
  const submit = (clock = {}, ...args) => run(clock, '--name', 'new', ...args);
  const wrote = (name = 'new') => fs.existsSync(path.join(dir, `${name}.json`));
  const log = (rows) => fs.writeFileSync(path.join(data, 'usage.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  return { home, data, dir, put, run, submit, wrote, log };
}

let estimateCache = null;
async function estimateOf(port) {
  if (estimateCache != null) return estimateCache;
  const b = sandbox(docFor(port));
  const r = await b.run({}, '--name', 'probe', '--dry-run');
  assert.equal(r.status, 0, r.all);
  const m = r.all.match(/estimate \$([0-9.]+) of cap/);
  assert.ok(m, r.all);
  estimateCache = Number(m[1]);
  assert.ok(estimateCache > 0);
  return estimateCache;
}

const job = (estimate, extra = {}) => ({
  name: 'held', adapter: 'bpay', requests: 1, estimateUsd: estimate, status: 'in_progress', usageRecorded: false, createdAt: '2026-11-15T10:00:00.000Z', id: 'mb_FAKE_held', ...extra,
});

/** A key in the config (a value made now, marked FAKE) and the fingerprint job files carry. */
function capKey(fields) {
  const ref = `FAKE-${crypto.randomUUID()}`;
  const fp = `fp:${crypto.createHash('sha256').update(ref).digest('hex').slice(0, 8)}`;
  return { fp, auth: { enabled: true, keys: [{ key: ref, label: 'capped', ...fields }] } };
}

/** Room for one estimate and not for two, in whole cents (a key's cap holds cents). */
function centsRoom(estimate) {
  const room = Math.floor(estimate * 2 * 100) / 100;
  assert.ok(room >= estimate && room < 2 * estimate, `room ${room}, estimate ${estimate}`);
  return room;
}

async function expectHeld(b, up, clock, label, { args = [], held = null } = {}) {
  const before = up.posts();
  const r = await b.submit(clock, ...args);
  assert.notEqual(r.status, 0, `${label}: ${r.all}`);
  if (held != null) assert.ok(r.all.includes(`held by earlier batches ${fmtUsd(held)}`), `${label}: ${r.all}`);
  assert.equal(up.posts() - before, 0, `${label}: nothing was sent`);
  assert.equal(b.wrote(), false, `${label}: no job file is left`);
  return r;
}

async function expectSent(b, up, clock, label, args = []) {
  const before = up.posts();
  const r = await b.submit(clock, ...args);
  assert.equal(r.status, 0, `${label}: ${r.all}`);
  assert.equal(up.posts() - before, 1, `${label}: sent once`);
  return r;
}

const MID_NOVEMBER = { now: '2026-11-15T12:00:00.000Z' };

test('B1: an unclear job is held for 24 hours from the end of its send, not from before it', async () => {
  const up = await upstream();
  const estimate = await estimateOf(up.port);
  const cap = Number((estimate * 1.5).toFixed(6));
  const faces = [
    { name: 'monthly cap', limits: { spend: { bpay: cap } } },
    { name: 'windowed cap', limits: { spend: { bpay: { usd: cap, since: '2026-11-01', until: '2026-12-01' } } } },
  ];
  for (const face of faces) {
    for (const status of ['unanswered', 'submitting']) {
      // Reserved two days before the month, the answer seen a minute later: it may have been taken
      // after midnight and billed until just after the month began.
      const b = sandbox(docFor(up.port, { limits: face.limits }));
      b.put('held', job(estimate, { status, id: null, createdAt: '2026-10-30T23:59:30.000Z', sentAt: '2026-10-30T23:59:31.000Z', answeredAt: '2026-10-31T00:00:30.000Z', timeoutMs: 120_000 }));
      await expectHeld(b, up, MID_NOVEMBER, `${face.name}, ${status}, answer after midnight`, { held: estimate });

      // A file written before the send times were kept: its own date plus a send's timeout.
      const old = sandbox(docFor(up.port, { limits: face.limits }));
      old.put('held', job(estimate, { status, id: null, createdAt: '2026-10-30T23:59:30.000Z' }));
      await expectHeld(old, up, MID_NOVEMBER, `${face.name}, ${status}, no send times`, { held: estimate });

      // Ended well before the 24 hours ran into the month: let go.
      const done = sandbox(docFor(up.port, { limits: face.limits }));
      done.put('held', job(estimate, { status, id: null, createdAt: '2026-10-30T23:40:00.000Z', sentAt: '2026-10-30T23:40:01.000Z', answeredAt: '2026-10-30T23:41:00.000Z', timeoutMs: 120_000 }));
      await expectSent(done, up, MID_NOVEMBER, `${face.name}, ${status}, ended before the 24 hours reached the month`);
    }
  }
});

test('B1b: a submit keeps when its send began (on disk before the upstream hears it) and when its answer came', async () => {
  let seen = null;
  let box = null;
  const up = await upstream(async () => {
    try { seen = JSON.parse(fs.readFileSync(path.join(box.dir, 'new.json'), 'utf8')); } catch { seen = 'no job file'; }
    return { status: 502, delayMs: 400 };
  });
  const estimate = await estimateOf(up.port);
  box = sandbox(docFor(up.port, { limits: { spend: { bpay: Number((estimate * 1.5).toFixed(6)) } } }));
  const r = await box.submit();
  assert.notEqual(r.status, 0, r.all);
  assert.match(r.all, /has no clear answer/);
  assert.match(r.all, /held for 24 hours from the end of this send and then until the month \(or a cap's window\) in which they end is over/);
  assert.equal(typeof seen, 'object', `the job file was on disk during the send: ${seen}`);
  assert.equal(seen.status, 'submitting');
  assert.ok(Date.parse(seen.sentAt) >= Date.parse(seen.createdAt), `sentAt ${seen.sentAt} is kept before the send`);
  assert.equal(seen.timeoutMs, 120_000, 'the send timeout is kept');
  const after = JSON.parse(fs.readFileSync(path.join(box.dir, 'new.json'), 'utf8'));
  assert.equal(after.status, 'unanswered');
  assert.ok(Date.parse(after.answeredAt) - Date.parse(after.sentAt) >= 350, `answeredAt ${after.answeredAt} is when the 502 came, after ${after.sentAt}`);
  assert.equal(up.posts(), 1);
});

test('B2: the held jobs and the usage log of a key cap are judged on the clock the job is dated with', async () => {
  const up = await upstream();
  const estimate = await estimateOf(up.port);
  const room = centsRoom(estimate);
  // Dated in the last seconds of October; the earlier jobs are listed after midnight.
  const boundary = { now: '2026-10-31T23:59:50.000Z', flip: '2026-11-01T00:00:05.000Z' };
  const cases = [
    {
      name: 'a job held in October (its 24 hours end before November)',
      seed: (b, fp) => b.put('held', job(estimate, { key: fp, status: 'unanswered', id: null, createdAt: '2026-10-30T23:50:00.000Z', answeredAt: '2026-10-30T23:50:05.000Z', timeoutMs: 1000 })),
      held: estimate,
    },
    {
      name: 'spend in the October log',
      seed: (b, fp) => b.log([{ ts: '2026-10-31T12:00:00.000Z', face: 'chat', adapter: 'bpay', key: fp, status: 'ok', cost: { usd: estimate, basis: 'metered' } }]),
      held: 0,
    },
  ];
  for (const c of cases) {
    const k = capKey({ usdPerMonth: room });
    const b = sandbox(docFor(up.port, { auth: k.auth }));
    c.seed(b, k.fp);
    const r = await expectHeld(b, up, boundary, `key cap, ${c.name}`, { args: ['--key', 'capped'] });
    assert.match(r.all, /monthly spend cap/, r.all);
    if (c.held) assert.ok(r.all.includes(`held by earlier batches ${fmtUsd(c.held)}`), r.all);
  }
  // The same turn of the clock under a source's monthly cap.
  const b = sandbox(docFor(up.port, { limits: { spend: { bpay: Number((estimate * 1.5).toFixed(6)) } } }));
  cases[0].seed(b, null);
  await expectHeld(b, up, boundary, 'source cap, a job held in October', { held: estimate });
});

test('B3: a key\'s daily cap counts the day the job is dated with, even when the day turns during the scan', async () => {
  const up = await upstream();
  await estimateOf(up.port);
  const boundary = { now: '2026-11-10T23:59:50.000Z', flip: '2026-11-11T00:00:05.000Z' };
  const cases = [
    { name: 'a job of the same day', seed: (b, fp) => b.put('held', job(0.01, { key: fp, createdAt: '2026-11-10T20:00:00.000Z' })), held: true },
    { name: 'a request of the same day in the log', seed: (b, fp) => b.log([{ ts: '2026-11-10T22:00:00.000Z', face: 'chat', adapter: 'bpay', key: fp, status: 'ok', model: 'claude-opus-5-5' }]), held: true },
    { name: 'a job of the day before', seed: (b, fp) => b.put('held', job(0.01, { key: fp, createdAt: '2026-11-09T20:00:00.000Z' })), held: false },
  ];
  for (const c of cases) {
    const k = capKey({ perDay: 1 });
    const b = sandbox(docFor(up.port, { auth: k.auth }));
    c.seed(b, k.fp);
    if (c.held) {
      const r = await expectHeld(b, up, boundary, c.name, { args: ['--key', 'capped'] });
      assert.match(r.all, /daily cap of 1/, `${c.name}: ${r.all}`);
    } else {
      await expectSent(b, up, boundary, c.name, ['--key', 'capped']);
      const mine = JSON.parse(fs.readFileSync(path.join(b.dir, 'new.json'), 'utf8'));
      assert.equal(mine.createdAt.slice(0, 10), '2026-11-10', 'the job is dated on the clock it was judged with');
    }
  }
});

test('B4: a job that says its usage is recorded but has no upstream id refuses the submit', async () => {
  const up = await upstream();
  const estimate = await estimateOf(up.port);
  const limits = { spend: { bpay: Number((estimate * 1.5).toFixed(6)) } };
  const damaged = [
    ['unanswered, recorded, no id', { status: 'unanswered', id: null, usageRecorded: true }, /usageRecorded is true but the job has no upstream id/],
    ['submitting, recorded, no id', { status: 'submitting', id: null, usageRecorded: true }, /usageRecorded is true but the job has no upstream id/],
    ['in progress, recorded, id missing', { status: 'in_progress', id: undefined, usageRecorded: true }, /usageRecorded is true but the job has no upstream id/],
    ['an empty id', { id: '' }, /id is empty/],
    ['an id that is not text', { id: 7 }, /id is not text/],
    ['a sentAt in words', { sentAt: 'soon' }, /sentAt is not a date/],
    ['an answeredAt cut short', { answeredAt: '2026-1' }, /answeredAt is not a date/],
    ['a timeout of 0', { timeoutMs: 0 }, /timeoutMs is not a duration/],
    ['a key that is no fingerprint', { key: 'capped' }, /key is not a key fingerprint/],
    ['an empty key', { key: '' }, /key is not a key fingerprint/],
    ['a padded adapter', { adapter: ' bpay' }, /adapter is not a name/],
  ];
  for (const [name, extra, field] of damaged) {
    const b = sandbox(docFor(up.port, { limits }));
    b.put('held', JSON.parse(JSON.stringify(job(estimate, extra))));
    const r = await expectHeld(b, up, MID_NOVEMBER, name);
    assert.match(r.all, /held\.json is not a batch job \(/, `${name}: ${r.all}`);
    assert.match(r.all, field, `${name}: ${r.all}`);
  }
  // A job whose results were fetched (an id, recorded) holds nothing.
  const fetched = sandbox(docFor(up.port, { limits }));
  fetched.put('held', job(estimate, { status: 'ended', usageRecorded: true }));
  await expectSent(fetched, up, MID_NOVEMBER, 'ended and recorded');
});

test('B5: an empty account is refused, and an account that cannot be told refuses an account cap', async () => {
  const up = await upstream();
  const estimate = await estimateOf(up.port);
  const doc = () => {
    const d = docFor(up.port, { limits: { spend: { accounts: { 'acct-x': Number((estimate * 1.5).toFixed(6)) } } } });
    d.adapters.bpay.account = 'acct-x';
    d.adapters.bother = { ...d.adapters.bpay, account: 'acct-y' };
    return d;
  };
  for (const [name, account, field] of [['empty', '', /account is empty/], ['blank', '   ', /account is empty/], ['padded', ' acct-x', /account has spaces around it/]]) {
    const b = sandbox(doc());
    b.put('held', job(estimate, { adapter: 'bother', account }));
    const r = await expectHeld(b, up, MID_NOVEMBER, `${name} account`);
    assert.match(r.all, /held\.json is not a batch job \(/, `${name}: ${r.all}`);
    assert.match(r.all, field, `${name}: ${r.all}`);
  }
  const lost = sandbox(doc());
  const noAccount = job(estimate, { adapter: 'gone' });
  delete noAccount.account;
  lost.put('held', noAccount);
  const r = await expectHeld(lost, up, MID_NOVEMBER, 'no account and no adapter');
  assert.match(r.all, /keeps no account and its adapter "gone" is not in the config/, r.all);

  const counted = sandbox(doc());
  counted.put('held', job(estimate, { adapter: 'gone', account: 'acct-x' }));
  await expectHeld(counted, up, MID_NOVEMBER, 'the account named in the file', { held: estimate });

  const throughAdapter = sandbox(doc());
  throughAdapter.put('held', job(estimate)); // no account field: read through its adapter, bpay -> acct-x
  await expectHeld(throughAdapter, up, MID_NOVEMBER, 'the account of its adapter', { held: estimate });

  const none = sandbox(doc());
  none.put('held', job(estimate, { adapter: 'gone', account: null })); // written as "no account"
  await expectSent(none, up, MID_NOVEMBER, 'a job kept with no account');
});

test('B6: a dry run counts a job named "null", and a file no submit can name is not read as a job', async () => {
  const up = await upstream();
  const estimate = await estimateOf(up.port);
  const limits = { spend: { bpay: Number((estimate * 1.5).toFixed(6)) } };
  const dry = sandbox(docFor(up.port, { limits }));
  dry.put('null', job(estimate, { name: 'null' }));
  const r = await dry.submit(MID_NOVEMBER, '--dry-run');
  assert.notEqual(r.status, 0, r.all);
  assert.ok(r.all.includes(`held by earlier batches ${fmtUsd(estimate)}`), r.all);

  const meta = sandbox(docFor(up.port, { limits }));
  meta.put('.metadata.json', '{"not":"a job"}');
  await expectSent(meta, up, MID_NOVEMBER, 'a dot file beside the jobs');
});
