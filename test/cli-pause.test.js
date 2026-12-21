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
