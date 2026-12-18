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

/**
 * A fake CLI named `kiro-cli`: it appends its argv to `starts.log` on every start. `usage` and
 * `request` pick what it does for a `/usage` run and for anything else: `text` prints an answer,
 * `late` stays silent `delayMs` then prints credits, `hang` starts a child that ignores SIGTERM
 * (like the fake itself) and waits — so only a process-group kill reaches the child.
 */
function fakeKiro(dir, { usage = 'late', request = 'text', text = 'fake answer', credits = usageOf(1000), delayMs = 50 } = {}) {
  const startLog = path.join(dir, 'starts.log');
  const childPid = path.join(dir, 'child.pid');
  const cfg = { startLog, childPid, usage, request, text, credits, delayMs };
  const bin = path.join(dir, 'kiro-cli');
  const child = `spawn(process.execPath, ['-e', 'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000);'], { stdio: 'ignore' })`;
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
  const child = ${child};
  fs.writeFileSync(cfg.childPid, String(child.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'late') {
  setTimeout(() => process.stdout.write(cfg.credits), cfg.delayMs);
} else {
  process.stdout.write(cfg.text);
}
`,
    { mode: 0o755 },
  );
  return { bin, startLog, childPid, cfg };
}

const started = (f) => (fs.existsSync(f.startLog) ? fs.readFileSync(f.startLog, 'utf8').trim().split('\n').filter(Boolean) : []);
const childOf = (f) => (fs.existsSync(f.childPid) ? Number(fs.readFileSync(f.childPid, 'utf8')) : null);
const gone = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForChild(f, timeoutMs = 10_000) {
  return waitFor(() => childOf(f), { timeoutMs, message: 'the fake started its child' });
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
    post: (route, body) =>
      fetch(base + route, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    close: () => new Promise((r) => server.close(r)),
  };
}

async function cleanup(ctx, fakes = []) {
  await ctx?.close?.();
  for (const f of fakes) {
    const pid = childOf(f);
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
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

test('K3: the pause file gone, the next request starts the CLI and answers', async () => {
  const dir = tmp();
  const fake = fakeKiro(dir, { request: 'text', text: 'unpaused answer' });
  const pauseFile = path.join(dir, 'pause');
  fs.writeFileSync(pauseFile, 'sign-in expired\n');
  const adapter = new CliAdapter('kiro', { kind: 'cli', bin: fake.bin, args: ['{prompt}'], cwd: dir, pauseFile, timeoutMs: 2_000 });
  adapter.creditGuard = null;
  let ctx;
  try {
    ctx = await serve(dir, { kiro: adapter });
    let res = await ctx.post('/v1/chat/completions', { model: 'kiro/m', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(res.status, 403, await res.text());
    assert.equal(started(fake).length, 0);
    fs.rmSync(pauseFile);
    res = await ctx.post('/v1/chat/completions', { model: 'kiro/m', messages: [{ role: 'user', content: 'hi' }] });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.match(text, /unpaused answer/);
    assert.equal(started(fake).length, 1, 'the CLI started once, after the file went');
  } finally {
    await cleanup(ctx, [fake]);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K4: a run that times out takes its child with it, within the kill wait', async () => {
  const dir = tmp();
  const fake = fakeKiro(dir, { usage: 'hang' });
  try {
    await assert.rejects(
      runKiroUsage({ id: 'kiro', bin: fake.bin, cwd: dir, args: ['{prompt}'] }, { timeoutMs: 3_000, killAfterMs: 100, settleAfterMs: 100 }),
      /timed out after 3000 ms/,
    );
    const pid = await waitForChild(fake);
    await waitFor(() => gone(pid), { timeoutMs: 10_000, message: 'the reading\'s child exited' });
    assert.ok(gone(pid), `child ${pid} is gone`);
  } finally {
    const pid = childOf(fake);
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('K5: a request that times out, or whose client leaves, takes the process tree with it', async () => {
  for (const how of ['timeout', 'abort']) {
    const dir = tmp();
    const fake = fakeKiro(dir, { request: 'hang' });
    const adapter = new CliAdapter('kiro', { kind: 'cli', bin: fake.bin, args: ['{prompt}'], cwd: dir, timeoutMs: 1_500 });
    adapter.creditGuard = null;
    let ctx;
    try {
      ctx = await serve(dir, { kiro: adapter });
      const controller = new AbortController();
      const pending = ctx.gateway.collect({
        model: 'kiro/m',
        messages: [{ role: 'user', content: 'hi' }],
        ...(how === 'abort' ? { signal: controller.signal } : {}),
      });
      const pid = await waitForChild(fake);
      if (how === 'abort') {
        await sleep(30);
        controller.abort();
      }
      await assert.rejects(pending);
      await waitFor(() => gone(pid), { timeoutMs: 10_000, message: `the ${how} run's child exited` });
      assert.ok(gone(pid), `child ${pid} is gone after the ${how}`);
    } finally {
      const pid = childOf(fake);
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      await cleanup(ctx, [fake]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function k6LoadScale() {
  const cores = os.cpus().length || 1;
  const load = os.loadavg()[0];
  return Number.isFinite(load) && load > 0 ? Math.min(4, Math.max(1, load / cores)) : 1;
}

function formatStallWait(ms) {
  return ms >= 1000 && ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

function silentShellFake(dir) {
  const startLog = path.join(dir, 'starts.log');
  const childPid = path.join(dir, 'child.pid');
  const childPidTmp = `${childPid}.tmp`;
  const bin = path.join(dir, 'kiro-cli');
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  fs.writeFileSync(
    bin,
    `#!/bin/sh
trap '' TERM
printf '%s %s\\n' "$$" "$*" >> ${q(startLog)}
/bin/sleep 300 </dev/null >/dev/null 2>&1 &
cpid=$!
printf '%s' "$cpid" > ${q(childPidTmp)}
mv ${q(childPidTmp)} ${q(childPid)}
wait
`,
    { mode: 0o755 },
  );
  return { bin, startLog, childPid };
}

test('K6: a reading silent for a while and then printed is read; one that stays silent is stopped at the stall, its child too; the defaults are 30 s and 45 s', async () => {
  assert.equal(STALL_TIMEOUT_MS, 30_000);
  assert.equal(RUN_TIMEOUT_MS, 45_000);
  const BASE_MS = 1_500;
  const scale = k6LoadScale();
  const lateStallMs = Math.round(BASE_MS * 10 * scale);
  const lateTimeoutMs = lateStallMs * 2;
  const silentStallMs = Math.round(BASE_MS * 2 * scale);
  const silentTimeoutMs = silentStallMs * 4;
  const waitMs = Math.round(BASE_MS * 10 * scale);
  const killAfterMs = Math.round(BASE_MS / 15);
  const settleAfterMs = Math.round(BASE_MS / 15);
  const lateDir = tmp();
  const silentDir = tmp();
  const late = fakeKiro(lateDir, { usage: 'late', delayMs: 500, credits: usageOf(1200) });
  const silent = silentShellFake(silentDir);
  const spawnedPids = [];
  const onSpawn = (child) => {
    if (Number.isInteger(child?.pid) && child.pid > 0) spawnedPids.push(child.pid);
  };
  try {
    const out = await runKiroUsage(
      { id: 'kiro', bin: late.bin, cwd: lateDir, args: ['{prompt}'] },
      { stallMs: lateStallMs, timeoutMs: lateTimeoutMs, killAfterMs, onSpawn },
    );
    assert.match(out, /Credits \(1200 of 10000 covered in plan\)/);
    const silentRun = runKiroUsage(
      { id: 'kiro', bin: silent.bin, cwd: silentDir, args: ['{prompt}'] },
      { stallMs: silentStallMs, timeoutMs: silentTimeoutMs, killAfterMs, settleAfterMs, onSpawn },
    );
    silentRun.catch(() => {});
    const pid = await waitForChild(silent, waitMs);
    await assert.rejects(
      silentRun,
      new RegExp(`no output after ${formatStallWait(silentStallMs)} \\(login prompt\\?\\)`),
    );
    await waitFor(() => gone(pid), { timeoutMs: waitMs, message: 'the stalled reading\'s child exited' });
    assert.ok(gone(pid), `child ${pid} is gone`);
  } finally {
    for (const pid of spawnedPids) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {}
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    for (const [dir, fake] of [[lateDir, late], [silentDir, silent]]) {
      const pid = childOf(fake);
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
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
