/**
 * A paused source (FAB-5026): an adapter whose `pauseFile` exists starts no CLI — not the Kiro
 * credit guard's `/usage`, not a request — and the process tree a run started goes with it when
 * the run times out or its client leaves. Every CLI here is a fake that records its start and
 * starts a child of its own; nothing runs a real kiro-cli.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { CreditGuard, RUN_TIMEOUT_MS, STALL_TIMEOUT_MS, runKiroUsage } from '../src/credit-guard.js';
import { waitFor } from './wait-for.js';

const KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const usageOf = (used, limit = 10000) => `Estimated Usage | resets on 2026-12-01 | KIRO POWER\nCredits (${used} of ${limit} covered in plan), ${((used / limit) * 100).toFixed(1)}%\n`;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pause-'));
const WATCHDOG_MS = 30_000;
/** For a test whose own waits (20 s each) should report first. */
const TREE_WATCHDOG_MS = 2 * WATCHDOG_MS;

/**
 * A fake CLI named `kiro-cli`: it appends its argv to `starts.log` on every start. `usage` and
 * `request` pick what it does for a `/usage` run and for anything else: `text` prints an answer,
 * `late` waits for permission to print credits, `hang` starts a child that ignores SIGTERM
 * (like the fake itself) and waits — so only a process-group kill reaches the child.
 */
function fakeKiro(dir, { usage = 'late', request = 'text', text = 'fake answer', credits = usageOf(1000) } = {}) {
  const startLog = path.join(dir, 'starts.log');
  const childPid = path.join(dir, 'child.pid');
  const releaseOutput = path.join(dir, 'release-output');
  const cfg = { startLog, childPid, releaseOutput, usage, request, text, credits };
  const bin = path.join(dir, 'kiro-cli');
  const child = `
const fs = require('node:fs');
const pidFile = process.argv[1];
process.on('SIGTERM', () => {});
fs.writeFileSync(pidFile + '.tmp', String(process.pid));
fs.renameSync(pidFile + '.tmp', pidFile);
setInterval(() => {}, 1000);
`;
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs');
const { spawn } = require('child_process');
const cfg = ${JSON.stringify(cfg)};
fs.appendFileSync(cfg.startLog, process.pid + ' ' + process.argv.slice(2).join(' ') + '\\n');
process.on('SIGTERM', () => {});
const mode = process.argv.includes('/usage') ? cfg.usage : cfg.request;
if (mode === 'hang') {
  spawn(process.execPath, ['-e', ${JSON.stringify(child)}, cfg.childPid], { stdio: 'ignore' });
  setInterval(() => {}, 1000);
} else if (mode === 'late') {
  const gate = setInterval(() => {
    if (!fs.existsSync(cfg.releaseOutput)) return;
    clearInterval(gate);
    process.stdout.write(cfg.credits);
  }, 20);
} else {
  process.stdout.write(cfg.text);
}
`,
    { mode: 0o755 },
  );
  return { bin, startLog, childPid, releaseOutput };
}

const started = (f) => (fs.existsSync(f.startLog) ? fs.readFileSync(f.startLog, 'utf8').trim().split('\n').filter(Boolean) : []);
const childOf = (f) => (fs.existsSync(f.childPid) ? Number(fs.readFileSync(f.childPid, 'utf8')) : null);
const gone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    if (err.code === 'ESRCH') return true;
    throw err;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForChild(f) {
  const pid = await waitFor(() => childOf(f), { message: 'the child installed its SIGTERM handler' });
  assert.ok(!gone(pid), `child ${pid} is alive before stopping the CLI`);
  return pid;
}

function waitForExit(pid) {
  return waitFor(() => gone(pid), { message: `child ${pid} exited` });
}

// Drive the selected deadline explicitly without replacing the real SIGKILL grace timer.
// A deadline the code under test has cleared cannot expire: `expire` fails instead.
function holdDeadline(t, target, method, deadlineMs) {
  const setTimer = target[method];
  const { clearTimeout: clearTimer } = globalThis;
  const handle = {};
  let fire = null;
  let cleared = false;
  const timer = t.mock.method(target, method, function (fn, ms, ...args) {
    if (ms !== deadlineMs) return setTimer.call(this, fn, ms, ...args);
    fire = () => fn(...args);
    return handle;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => {
    if (id === handle) cleared = true;
    else clearTimer(id);
  });
  return {
    expire() {
      assert.equal(typeof fire, 'function', 'the deadline was armed');
      assert.equal(cleared, false, 'the deadline is still armed');
      fire();
    },
    restore: () => timer.mock.restore(),
  };
}

function startUsageWithHeldDeadline(t, fake, dir, options, deadlineMs) {
  const { expire, restore } = holdDeadline(t, globalThis, 'setTimeout', deadlineMs);
  try {
    const pending = runKiroUsage({ id: 'kiro', bin: fake.bin, cwd: dir, args: ['{prompt}'] }, options);
    pending.catch(() => {});
    return { pending, expire };
  } finally {
    restore();
  }
}

/** A gateway with `adapters` in it, its usage log, and a server on a loopback port. */
async function serve(dir, adapters, { guard = null, aliases = {} } = {}) {
  const cfg = { auth: { enabled: true, keys: [KEY] }, adapters: {}, aliases };
  const gateway = new Gateway(cfg, { creditGuard: guard, log: () => {} });
  for (const [id, adapter] of Object.entries(adapters)) gateway.adapters.set(id, adapter);
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'));
  const server = createServer(gateway, cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    gateway,
    usage,
    base,
    post: (route, body, signal) =>
      fetch(base + route, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal }),
    get: (route, signal) => fetch(base + route, { headers: { authorization: `Bearer ${KEY}` }, signal }),
    close: () => new Promise((r) => server.close(r)),
  };
}

function kill(pid) {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

/** Every start of each fake, by group and by pid: a run that was not detached has no group of its own. */
async function cleanup(ctx, fakes = []) {
  for (const f of fakes) {
    const pids = new Set([f.leaderPid, ...started(f).map((l) => Number(l.split(' ')[0]))]);
    for (const pid of pids) {
      if (!pid) continue;
      kill(-pid);
      kill(pid);
    }
    const child = childOf(f);
    if (child) kill(child);
  }
  await ctx?.close?.();
}

test('K1: while the pause file exists the guard starts no kiro-cli, a request is a 403 permission_error with no retry-after, and neither names the path', async () => {
  const dir = tmp();
  const fake = fakeKiro(dir, { usage: 'hang', request: 'hang' });
  const pauseFile = path.join(dir, 'pause');
  fs.writeFileSync(pauseFile, 'sign-in expired\n');
  const adapter = new CliAdapter('kiro', { kind: 'cli', bin: fake.bin, args: ['{prompt}'], cwd: dir, pauseFile, timeoutMs: 2_000 });
  const logs = [];
  const guard = new CreditGuard({ ttlMs: 0, firstWaitMs: 200, log: (m) => logs.push(m) });
  let ctx;
  try {
    assert.equal(await guard.refresh(adapter), null, 'a paused adapter is not read');
    guard.prime([adapter]);
    const stop = guard.keepFresh([adapter], { tickMs: 20 });
    await sleep(120);
    stop();
    assert.equal(started(fake).length, 0, 'the guard started no kiro-cli');
    assert.ok(!logs.some((l) => /kiro credit guard|kiro-cli|usage/i.test(l)), `the guard logged nothing per tick: ${logs.join('\n')}`);

    ctx = await serve(dir, { kiro: adapter }, { guard });
    const res = await ctx.post('/v1/messages', { model: 'kiro/m', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
    const text = await res.text();
    assert.equal(res.status, 403, text);
    assert.equal(JSON.parse(text).error.type, 'permission_error');
    assert.match(text, /paused/i);
    assert.equal(res.headers.get('retry-after'), null, 'a paused source is not a rate limit');
    assert.ok(!text.includes(dir), `the pause file's path stays out of the answer: ${text}`);
    assert.equal(started(fake).length, 0, 'the request started no kiro-cli');
  } finally {
    await cleanup(ctx, [fake]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K2: a route passes the paused leg by (skippedLegs reason "paused") and the next leg answers; the row has no path', async () => {
  const dir = tmp();
  const fake = fakeKiro(dir, { usage: 'hang', request: 'hang' });
  const pauseFile = path.join(dir, 'pause');
  fs.writeFileSync(pauseFile, 'sign-in expired\n');
  const paused = new CliAdapter('kiro', { kind: 'cli', bin: fake.bin, args: ['{prompt}'], cwd: dir, pauseFile, timeoutMs: 2_000 });
  const other = {
    id: 'other',
    kind: 'cli',
    bin: 'other',
    env: {},
    disabled: false,
    creditGuard: null,
    async models() {
      return [{ id: 'm' }];
    },
    async *complete() {
      yield { type: 'delta', text: 'other answer' };
      yield { type: 'done', finishReason: 'stop' };
    },
  };
  let ctx;
  try {
    ctx = await serve(dir, { kiro: paused, other }, { aliases: { route: ['kiro/m', 'other/m'] } });
    const res = await ctx.post('/v1/chat/completions', { model: 'route', messages: [{ role: 'user', content: 'hi' }] });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.match(text, /other answer/);
    const row = ctx.usage.tail(1)[0];
    assert.equal(row.status, 'ok');
    assert.equal(row.skippedLegs.length, 1, JSON.stringify(row));
    const [s] = row.skippedLegs;
    assert.deepEqual([s.target, s.reason], ['kiro/m', 'paused']);
    assert.ok(!JSON.stringify(row).includes(dir), `the row carries no path: ${JSON.stringify(row)}`);
    assert.equal(started(fake).length, 0, 'the paused leg never started its CLI');
  } finally {
    await cleanup(ctx, [fake]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K3: the pause file gone, the next request starts the CLI and answers', { timeout: WATCHDOG_MS }, async (t) => {
  const dir = tmp();
  const fake = fakeKiro(dir, { request: 'text', text: 'unpaused answer' });
  const pauseFile = path.join(dir, 'pause');
  fs.writeFileSync(pauseFile, 'sign-in expired\n');
  const adapter = new CliAdapter('kiro', { kind: 'cli', bin: fake.bin, args: ['{prompt}'], cwd: dir, pauseFile });
  adapter.creditGuard = null;
  let ctx;
  try {
    ctx = await serve(dir, { kiro: adapter });
    let res = await ctx.post('/v1/chat/completions', { model: 'kiro/m', messages: [{ role: 'user', content: 'hi' }] }, t.signal);
    assert.equal(res.status, 403, await res.text());
    assert.equal(started(fake).length, 0);
    fs.rmSync(pauseFile);
    res = await ctx.post('/v1/chat/completions', { model: 'kiro/m', messages: [{ role: 'user', content: 'hi' }] }, t.signal);
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.match(text, /unpaused answer/);
    assert.equal(started(fake).length, 1, 'the CLI started once, after the file went');
  } finally {
    await cleanup(ctx, [fake]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K4: a run that times out takes its child with it', { timeout: TREE_WATCHDOG_MS }, async (t) => {
  const dir = tmp();
  const fake = fakeKiro(dir, { usage: 'hang' });
  try {
    const { expire, pending } = startUsageWithHeldDeadline(t, fake, dir, {
      timeoutMs: 3_000, stallMs: 0, killAfterMs: 100, settleAfterMs: WATCHDOG_MS,
    }, 3_000);
    const pid = await waitForChild(fake);
    expire();
    await Promise.all([assert.rejects(pending, /Kiro \/usage run timeout after 3 s/), waitForExit(pid)]);
  } finally {
    await cleanup(null, [fake]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K5: a request that times out, or whose client leaves, takes the process tree with it', { timeout: TREE_WATCHDOG_MS }, async (t) => {
  for (const how of ['timeout', 'abort']) {
    const dir = tmp();
    const fake = fakeKiro(dir, { request: 'hang' });
    const adapter = new CliAdapter('kiro', { kind: 'cli', bin: fake.bin, args: ['{prompt}'], cwd: dir, timeoutMs: WATCHDOG_MS });
    adapter.creditGuard = null;
    let ctx;
    try {
      ctx = await serve(dir, { kiro: adapter });
      const controller = new AbortController();
      const deadline = how === 'timeout' ? holdDeadline(t, adapter, '_runTimer', WATCHDOG_MS) : null;
      const pending = ctx.gateway.collect({
        model: 'kiro/m',
        messages: [{ role: 'user', content: 'hi' }],
        ...(how === 'abort' ? { signal: controller.signal } : {}),
      });
      pending.catch(() => {});
      const pid = await waitForChild(fake);
      if (deadline) deadline.expire();
      else controller.abort();
      await Promise.all([
        assert.rejects(pending, how === 'timeout' ? /timeout after 30000ms/ : /client disconnected/),
        waitForExit(pid),
      ]);
    } finally {
      await cleanup(ctx, [fake]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('K6: a reading silent at startup can finish; a stalled reading takes its child with it; the defaults are 30 s and 45 s', { timeout: TREE_WATCHDOG_MS }, async (t) => {
  assert.equal(STALL_TIMEOUT_MS, 30_000);
  assert.equal(RUN_TIMEOUT_MS, 45_000);
  const lateDir = tmp();
  const silentDir = tmp();
  const late = fakeKiro(lateDir, { usage: 'late', credits: usageOf(1200) });
  const silent = fakeKiro(silentDir, { usage: 'hang' });
  try {
    const reading = runKiroUsage({ id: 'kiro', bin: late.bin, cwd: lateDir, args: ['{prompt}'] }, {
      onSpawn: (child) => { late.leaderPid = child.pid; },
    });
    reading.catch(() => {});
    await waitFor(() => started(late).length, { message: 'the silent fake started' });
    fs.writeFileSync(late.releaseOutput, '');
    assert.match(await reading, /Credits \(1200 of 10000 covered in plan\)/);

    const { expire, pending } = startUsageWithHeldDeadline(t, silent, silentDir, {
      killAfterMs: 100,
      onSpawn: (child) => { silent.leaderPid = child.pid; },
    }, STALL_TIMEOUT_MS);
    const pid = await waitForChild(silent);
    expire();
    await Promise.all([assert.rejects(pending, /Kiro \/usage stall timeout after 30 s \(no first stdout;/), waitForExit(pid)]);
  } finally {
    await cleanup(null, [late, silent]);
    for (const dir of [lateDir, silentDir]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('K7: a relative pauseFile refuses to load and names the field', () => {
  assert.throws(
    () => new CliAdapter('kiro', { kind: 'cli', bin: 'kiro-cli', args: ['{prompt}'], pauseFile: 'pause' }),
    /pauseFile.*absolute|pauseFile.*~/,
  );
  assert.throws(() => new CliAdapter('kiro', { kind: 'cli', bin: 'kiro-cli', args: ['{prompt}'], pauseFile: 42 }), /pauseFile/);
});

/**
 * A fake CLI that records every start to `starts.log` and prints a JSON model list from
 * `models.json` (or exits 1 while `fail.flag` exists, or prints `version` for `--version`).
 */
function fakeModelCli(dir, { name = 'kiro-cli', models = [], fail = false, version = '1.19.5' } = {}) {
  const startLog = path.join(dir, `${name}.starts.log`);
  const modelsFile = path.join(dir, `${name}.models.json`);
  const failFlag = path.join(dir, `${name}.fail.flag`);
  const cfg = { startLog, modelsFile, failFlag, version };
  const bin = path.join(dir, name);
  const setModels = (list) => fs.writeFileSync(modelsFile, JSON.stringify({ models: list }));
  const setFail = (on) => {
    if (on) fs.writeFileSync(failFlag, 'fail\n');
    else fs.rmSync(failFlag, { force: true });
  };
  setModels(models);
  setFail(fail);
  fs.writeFileSync(
    bin,
    `#!${process.execPath}
const fs = require('fs');
const cfg = ${JSON.stringify(cfg)};
fs.appendFileSync(cfg.startLog, process.pid + ' ' + process.argv.slice(2).join(' ') + '\\n');
if (process.argv.includes('--version')) {
  process.stdout.write(cfg.version + '\\n');
  process.exit(0);
}
if (fs.existsSync(cfg.failFlag)) {
  process.stderr.write('listing failed\\n');
  process.exit(1);
}
process.stdout.write(fs.readFileSync(cfg.modelsFile, 'utf8'));
`,
    { mode: 0o755 },
  );
  return { bin, startLog, setModels, setFail };
}

test('K8: paused with no earlier listing, GET /v1/models starts the CLI 0 times, answers 200 with error (no path leak), and unpausing lists again', async () => {
  const dir = tmp();
  const fake = fakeModelCli(dir, {
    models: [{ model_id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4' }],
  });
  const pauseFile = path.join(dir, 'pause');
  fs.writeFileSync(pauseFile, 'sign-in expired\n');
  const adapter = new CliAdapter('kiro', {
    kind: 'cli',
    bin: fake.bin,
    args: ['{prompt}'],
    cwd: dir,
    pauseFile,
    modelsFrom: { args: ['chat', '--list-models', '--format', 'json'] },
  });
  const other = {
    id: 'other',
    kind: 'cli',
    bin: 'other',
    env: {},
    disabled: false,
    creditGuard: null,
    async models() {
      return [{ id: 'm1' }];
    },
  };
  let ctx;
  try {
    ctx = await serve(dir, { kiro: adapter, other });
    const res = await ctx.get('/v1/models');
    const text = await res.text();
    assert.equal(res.status, 200, text);
    const body = JSON.parse(text);
    assert.ok(body.data.some((m) => m.id === 'other/m1'), text);
    assert.ok(!body.data.some((m) => m.id.startsWith('kiro/')), text);
    assert.ok(Array.isArray(body.keysmith?.errors) && body.keysmith.errors.length > 0, text);
    assert.ok(
      body.keysmith.errors.some((e) => /kiro/.test(e) && /paused/i.test(e) && /pauseFile/.test(e)),
      text,
    );
    assert.ok(!text.includes(dir), `the pause file's path stays out of the answer: ${text}`);
    assert.equal(started(fake).length, 0, 'the paused source started no CLI');

    await assert.rejects(
      () => adapter._listModels(),
      (err) => {
        assert.equal(err.status, 503);
        assert.match(err.message, /paused.*pauseFile/i);
        assert.ok(!err.message.includes(dir), err.message);
        return true;
      },
    );
    assert.equal(started(fake).length, 0, 'direct _listModels started no CLI while paused');

    fs.rmSync(pauseFile);
    const res2 = await ctx.get('/v1/models');
    const text2 = await res2.text();
    assert.equal(res2.status, 200, text2);
    const body2 = JSON.parse(text2);
    assert.equal(body2.keysmith?.errors, undefined, text2);
    assert.ok(body2.data.some((m) => m.id === 'kiro/claude-sonnet-4'), text2);
    assert.equal(started(fake).length, 1, 'the CLI started once after the pause file was removed');
  } finally {
    await cleanup(ctx);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K9: listed once then paused returns the same models without starting the CLI, stays cached for 10 min, and refreshes after unpausing', async () => {
  const dir = tmp();
  const fake = fakeModelCli(dir, {
    models: [
      { model_id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4' },
      { model_id: 'claude-haiku-4' },
    ],
  });
  const pauseFile = path.join(dir, 'pause');
  const adapter = new CliAdapter('kiro', {
    kind: 'cli',
    bin: fake.bin,
    args: ['{prompt}'],
    cwd: dir,
    pauseFile,
    modelsFrom: { args: ['chat', '--list-models', '--format', 'json'] },
  });
  let ctx;
  try {
    ctx = await serve(dir, { kiro: adapter });
    let res = await ctx.get('/v1/models');
    let body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.keysmith?.errors, undefined);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro/claude-haiku-4', 'kiro/claude-sonnet-4']);
    assert.equal(started(fake).length, 1);

    fs.writeFileSync(pauseFile, 'sign-in expired\n');

    // Warm cache while paused.
    res = await ctx.get('/v1/models');
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.keysmith?.errors, undefined);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro/claude-haiku-4', 'kiro/claude-sonnet-4']);
    assert.equal(started(fake).length, 1);

    // Explicit ?refresh=1 clears _modelCache; paused adapter still returns last listing without spawning.
    res = await ctx.get('/v1/models?refresh=1');
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.keysmith?.errors, undefined);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro/claude-haiku-4', 'kiro/claude-sonnet-4']);
    assert.equal(started(fake).length, 1);

    // Expired _modelCache while paused still returns last listing and re-caches for 10 min.
    adapter._modelCache.at = 0;
    res = await ctx.get('/v1/models');
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.keysmith?.errors, undefined);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro/claude-haiku-4', 'kiro/claude-sonnet-4']);
    assert.equal(started(fake).length, 1);
    assert.ok(adapter._modelCache.at > 0, 'paused read refreshes _modelCache timestamp');

    const cat = await adapter.effortCatalogue();
    assert.deepEqual(cat.map((m) => m.id), ['claude-sonnet-4', 'claude-haiku-4']);
    assert.equal(started(fake).length, 1);

    // Unpause with a new model available: cached list stays until refresh, then updates.
    fake.setModels([
      { model_id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4' },
      { model_id: 'claude-haiku-4' },
      { model_id: 'claude-opus-4' },
    ]);
    fs.rmSync(pauseFile);

    res = await ctx.get('/v1/models');
    body = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro/claude-haiku-4', 'kiro/claude-sonnet-4']);
    assert.equal(started(fake).length, 1);

    res = await ctx.get('/v1/models?refresh=1');
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.keysmith?.errors, undefined);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro/claude-haiku-4', 'kiro/claude-opus-4', 'kiro/claude-sonnet-4']);
    assert.equal(started(fake).length, 2);
  } finally {
    await cleanup(ctx);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K10: edge cases — prior failure, failed refresh after success, declared models, effortCatalogue, and paused opencode probe', async () => {
  const dir = tmp();
  const pauseA = path.join(dir, 'pause-a');
  const pauseB = path.join(dir, 'pause-b');
  const pauseC = path.join(dir, 'pause-c');
  const pauseD = path.join(dir, 'pause-d');
  const pauseE = path.join(dir, 'pause-e');
  let ctx;
  try {
    // 10a: prior failure before pause still reports paused 503 error (never empty success) with 0 new spawns.
    const fakeA = fakeModelCli(dir, { name: 'kiro-a', fail: true });
    const adapterA = new CliAdapter('kiro-a', {
      kind: 'cli',
      bin: fakeA.bin,
      args: ['{prompt}'],
      cwd: dir,
      pauseFile: pauseA,
      modelsFrom: { args: ['chat', '--list-models', '--format', 'json'] },
    });
    ctx = await serve(dir, { 'kiro-a': adapterA });
    let res = await ctx.get('/v1/models');
    let body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(started(fakeA).length, 1);
    assert.ok(body.keysmith?.errors?.some((e) => /kiro-a/.test(e)), JSON.stringify(body));

    fs.writeFileSync(pauseA, 'paused\n');
    res = await ctx.get('/v1/models');
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(started(fakeA).length, 1);
    assert.equal(body.data.length, 0);
    assert.ok(body.keysmith?.errors?.some((e) => /kiro-a/.test(e) && /paused.*pauseFile/i.test(e)), JSON.stringify(body));
    await ctx.close();
    ctx = null;

    // 10b: good listing -> failed refresh -> pause preserves earlier good listing without spawning.
    const fakeB = fakeModelCli(dir, { name: 'kiro-b', models: [{ model_id: 'good-model' }] });
    const adapterB = new CliAdapter('kiro-b', {
      kind: 'cli',
      bin: fakeB.bin,
      args: ['{prompt}'],
      cwd: dir,
      pauseFile: pauseB,
      modelsFrom: { args: ['chat', '--list-models', '--format', 'json'] },
    });
    ctx = await serve(dir, { 'kiro-b': adapterB });
    res = await ctx.get('/v1/models');
    body = await res.json();
    assert.equal(started(fakeB).length, 1);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro-b/good-model']);

    fakeB.setFail(true);
    res = await ctx.get('/v1/models?refresh=1');
    body = await res.json();
    assert.equal(started(fakeB).length, 2);
    assert.ok(body.keysmith?.errors?.some((e) => /kiro-b/.test(e)), JSON.stringify(body));

    fs.writeFileSync(pauseB, 'paused\n');
    res = await ctx.get('/v1/models?refresh=1');
    body = await res.json();
    assert.equal(started(fakeB).length, 2);
    assert.equal(body.keysmith?.errors, undefined);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro-b/good-model']);
    await ctx.close();
    ctx = null;

    // 10c: declared models are served as before while paused, with 0 spawns.
    const fakeC = fakeModelCli(dir, { name: 'kiro-c', models: [{ model_id: 'cli-model' }] });
    fs.writeFileSync(pauseC, 'paused\n');
    const adapterC = new CliAdapter('kiro-c', {
      kind: 'cli',
      bin: fakeC.bin,
      args: ['{prompt}'],
      cwd: dir,
      pauseFile: pauseC,
      models: ['declared-1'],
    });
    ctx = await serve(dir, { 'kiro-c': adapterC });
    res = await ctx.get('/v1/models?refresh=1');
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.keysmith?.errors, undefined);
    assert.deepEqual(body.data.map((m) => m.id), ['kiro-c/declared-1']);
    assert.equal(started(fakeC).length, 0);
    await ctx.close();
    ctx = null;

    // 10d: effortCatalogue() with declared models lacking efforts + modelsFrom.
    const fakeD = fakeModelCli(dir, { name: 'kiro-d', models: [{ model_id: 'm-1', efforts: ['low', 'high'] }] });
    fs.writeFileSync(pauseD, 'paused\n');
    const adapterD = new CliAdapter('kiro-d', {
      kind: 'cli',
      bin: fakeD.bin,
      args: ['{prompt}'],
      cwd: dir,
      pauseFile: pauseD,
      models: ['m-1'],
      modelsFrom: { args: ['chat', '--list-models', '--format', 'json'] },
    });
    await assert.rejects(
      () => adapterD.effortCatalogue(),
      (err) => err.status === 503 && /paused.*pauseFile/i.test(err.message),
    );
    assert.equal(started(fakeD).length, 0);

    fs.rmSync(pauseD);
    let cat = await adapterD.effortCatalogue();
    assert.deepEqual(cat.map((m) => m.id), ['m-1']);
    assert.equal(started(fakeD).length, 1);

    fs.writeFileSync(pauseD, 'paused\n');
    adapterD._listedCache.at = 0;
    cat = await adapterD.effortCatalogue();
    await adapterD._listedCacheRefresh;   // the stale list is returned at once; count the starts after the background read ends
    assert.deepEqual(cat.map((m) => m.id), ['m-1']);
    assert.equal(started(fakeD).length, 1);

    // 10e: paused opencode adapter on GET /v1/models spawns neither --version nor models.
    const fakeOcDir = path.join(dir, 'oc');
    fs.mkdirSync(fakeOcDir, { recursive: true });
    const fakeOc = fakeModelCli(fakeOcDir, { name: 'opencode', models: [{ model_id: 'oc-1' }] });
    fs.writeFileSync(pauseE, 'paused\n');
    const adapterE = new CliAdapter('opencode', {
      kind: 'cli',
      bin: fakeOc.bin,
      args: ['{prompt}'],
      cwd: fakeOcDir,
      parser: 'opencode-ndjson',
      pauseFile: pauseE,
      modelsFrom: { args: ['models'] },
    });
    ctx = await serve(dir, { opencode: adapterE });
    res = await ctx.get('/v1/models');
    const textE = await res.text();
    assert.equal(res.status, 200, textE);
    const bodyE = JSON.parse(textE);
    assert.equal(bodyE.data.length, 0);
    assert.ok(bodyE.keysmith?.errors?.some((e) => /opencode/.test(e) && /paused.*pauseFile/i.test(e)), textE);
    assert.equal(started(fakeOc).length, 0, 'paused opencode spawned neither --version nor models');
  } finally {
    await cleanup(ctx);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K11: an empty listing never replaces the last good list, and an empty cache does not answer while paused', async () => {
  const dir = tmp();
  try {
    for (const json of [true, false]) {
      const sub = path.join(dir, json ? 'json' : 'never');
      fs.mkdirSync(sub);
      const fake = fakeModelCli(sub, { models: json ? [{ model_id: 'm-1' }] : [] });
      const pauseFile = path.join(sub, 'pause');
      const adapter = new CliAdapter('kiro', {
        kind: 'cli',
        bin: fake.bin,
        args: ['{prompt}'],
        pauseFile,
        modelsFrom: { args: ['--list-models'] },
      });
      if (json) {
        assert.deepEqual((await adapter.models()).map((m) => m.id), ['m-1']);
        fake.setModels([]);
        adapter._modelCache = null;
        assert.deepEqual((await adapter.models()).map((m) => m.id), ['m-1']);
        fs.writeFileSync(pauseFile, 'paused\n');
        adapter._modelCache = null;   // reach the paused branch of the listing, not the warm cache
        assert.deepEqual((await adapter.models()).map((m) => m.id), ['m-1']);
        assert.equal(started(fake).length, 2);
      } else {
        assert.deepEqual(await adapter.models(), []);
        fs.writeFileSync(pauseFile, 'paused\n');
        await assert.rejects(adapter.models(), /paused/);
        await assert.rejects(adapter.effortCatalogue(), /paused/);
        assert.equal(started(fake).length, 1);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
