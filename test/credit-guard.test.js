/**
 * The Kiro credit guard (src/credit-guard.js): the `/usage` parser, the threshold, the ten-minute
 * cache and rate limit, a failed reading that never blocks, and the gateway passing a held-back
 * leg by (a route) or answering a 429 (a request that names it). Every reading here is a fixture:
 * nothing runs kiro-cli, nothing spends a credit.
 */
import { after, before, test } from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { CliAdapter } from '../src/cli-adapter.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import {
  CREDIT_GUARD_MAX_RETRY_AFTER_S,
  CREDIT_GUARD_TTL_MS,
  CreditGuard,
  DEFAULT_CREDIT_THRESHOLD,
  STALL_TIMEOUT_MS,
  checkCreditGuard,
  creditGuardError,
  evaluateCredits,
  isKiroBin,
  kiroUsageArgs,
  parseKiroUsage,
  readCreditState,
  runKiroUsage,
  stripAnsi,
} from '../src/credit-guard.js';
import { creditGuardLines, creditGuardRows } from '../src/failover-report.js';
import { HttpAdapter } from '../src/http-adapter.js';
import { waitFor } from './wait-for.js';

/** What kiro-cli 2.27.1 printed for `chat --no-interactive /usage` (not a TTY: no colours). */
const LIVE = "Estimated Usage | resets on 2026-12-01 | KIRO POWER\nCredits (1524.71 of 10000 covered in plan), 15.2%\nYour plan is managed by your organization's administrator.\n";
const usageOf = (used, limit = 10000) => `Estimated Usage | resets on 2026-12-01 | KIRO POWER\nCredits (${used} of ${limit} covered in plan), ${((used / limit) * 100).toFixed(1)}%\n`;
/** The same on a terminal: bold, colours, a hidden cursor, a hyperlink. */
const COLOURED = '\u001b[?25l\u001b[1mEstimated Usage\u001b[0m | resets on \u001b[38;5;141m2026-12-01\u001b[0m | KIRO POWER\n\u001b[32mCredits\u001b[39m (\u001b[1m9,512.30\u001b[22m of \u001b[1m10,000\u001b[22m covered in plan), 95.1%\n\u001b]8;;https://kiro.dev\u0007kiro.dev\u001b]8;;\u0007\n';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* --------------------------------------------------------------------------- parser */

test('parseKiroUsage: the live output, its terminal form, thousands separators — and never a guess', () => {
  assert.deepEqual(parseKiroUsage(LIVE), { used: 1524.71, limit: 10000, ratio: 0.152471, resetsOn: '2026-12-01' });
  const c = parseKiroUsage(COLOURED);
  assert.deepEqual([c.used, c.limit, c.resetsOn], [9512.3, 10000, '2026-12-01']);
  assert.ok(Math.abs(c.ratio - 0.95123) < 1e-9);
  assert.equal(parseKiroUsage('Credits (10000 of 10000 covered in plan), 100%').ratio, 1);
  assert.equal(parseKiroUsage('Credits (12000.5 of 10000 covered in plan)').ratio, 1.20005, 'overage reads as over the plan');
  assert.equal(parseKiroUsage('credits ( 7 of 10 COVERED IN PLAN )').ratio, 0.7, 'case and spacing');
  for (const bad of ['', 'Error: you are not logged in. Run kiro-cli login', 'Credits (x of 10000 covered in plan)', 'Credits (5 of 0 covered in plan)', 'Credits (5 of 10000)', null, undefined]) {
    assert.equal(parseKiroUsage(bad), null, JSON.stringify(bad));
  }
  assert.equal(parseKiroUsage('Credits (5 of 10 covered in plan)').resetsOn, null, 'no reset date said: none made up');
});

test('stripAnsi: CSI, OSC and lone escapes go, the text stays', () => {
  assert.equal(stripAnsi('\u001b[1m\u001b[38;5;12mbold\u001b[0m'), 'bold');
  assert.equal(stripAnsi('\u001b]8;;https://x\u0007link\u001b]8;;\u0007'), 'link');
  assert.equal(stripAnsi('\u001b[?25lhidden\u001b[?25h'), 'hidden');
  assert.equal(stripAnsi('plain (1 of 2)'), 'plain (1 of 2)');
});

/* ------------------------------------------------------------------------ threshold */

test('evaluateCredits: at or over the threshold is held back, under it is not; no reading never is', () => {
  assert.equal(DEFAULT_CREDIT_THRESHOLD, 0.9);
  assert.deepEqual(evaluateCredits(parseKiroUsage(usageOf(8999)), 0.9), { blocked: false, ratio: 0.8999, threshold: 0.9 });
  assert.equal(evaluateCredits(parseKiroUsage(usageOf(9000)), 0.9).blocked, true, 'at it');
  assert.equal(evaluateCredits(parseKiroUsage(usageOf(9500)), 0.9).blocked, true);
  assert.equal(evaluateCredits(parseKiroUsage(usageOf(9500)), 0.97).blocked, false, 'the adapter\'s own threshold');
  assert.equal(evaluateCredits(parseKiroUsage(usageOf(10000)), 1).blocked, true, '1: only once the plan is spent');
  // Past 1, into Kiro's overage: 1.12 holds the adapter back at 112% of the plan, not before.
  assert.equal(evaluateCredits(parseKiroUsage(usageOf(10000)), 1.12).blocked, false, 'the plan spent, the overage allowed');
  assert.equal(evaluateCredits(parseKiroUsage(usageOf(11199)), 1.12).blocked, false);
  assert.equal(evaluateCredits(parseKiroUsage(usageOf(11200)), 1.12).blocked, true, 'at 112%');
  assert.equal(evaluateCredits(parseKiroUsage(usageOf(12000)), 1.12).blocked, true);
  assert.deepEqual(evaluateCredits(null, 0.9), { blocked: false, ratio: null, threshold: 0.9 });
});

test('checkCreditGuard: every kiro-cli entry is guarded at 0.9 unless it says otherwise; a bad threshold, or one on another CLI, is a load error', () => {
  assert.deepEqual(checkCreditGuard('kiro', {}, '/Users/x/.local/bin/kiro-cli'), { kind: 'kiro', threshold: 0.9 });
  assert.deepEqual(checkCreditGuard('kiro-emu', { creditGuardThreshold: 0.75 }, 'kiro-cli'), { kind: 'kiro', threshold: 0.75 });
  assert.deepEqual(checkCreditGuard('k', { creditGuardThreshold: 1 }, 'kiro-cli'), { kind: 'kiro', threshold: 1 });
  // Into the overage, with no upper bound.
  assert.deepEqual(checkCreditGuard('kiro', { creditGuardThreshold: 1.12 }, 'kiro-cli'), { kind: 'kiro', threshold: 1.12 });
  assert.deepEqual(checkCreditGuard('kiro', { creditGuardThreshold: 1.25 }, 'kiro-cli'), { kind: 'kiro', threshold: 1.25 });
  assert.deepEqual(checkCreditGuard('kiro', { creditGuardThreshold: 3 }, 'kiro-cli'), { kind: 'kiro', threshold: 3 });
  assert.deepEqual(checkCreditGuard('kiro', { creditGuardThreshold: 100 }, 'kiro-cli'), { kind: 'kiro', threshold: 100 });
  assert.deepEqual(checkCreditGuard('kiro', { creditGuardThreshold: 'off' }, 'kiro-cli'), { kind: 'kiro', threshold: null, off: true });
  assert.equal(checkCreditGuard('agy', {}, '/usr/local/bin/agy'), null);
  for (const bad of [0, -0.1, -1, Infinity, '0.9', '1.12', 'abc', 'OFF ', 'Off', NaN, true, false]) {
    assert.throws(() => checkCreditGuard('kiro', { creditGuardThreshold: bad }, 'kiro-cli'), /creditGuardThreshold must be a share of the plan above 0 \(0\.9 holds the adapter back at 90% of its credits, 1\.12 at 112%/, String(bad));
  }
  assert.throws(() => checkCreditGuard('agy', { creditGuardThreshold: 0.9 }, 'agy'), /does not run kiro-cli/);
  assert.equal(isKiroBin('C:\\tools\\kiro-cli.exe'), true);
  assert.equal(isKiroBin('kiro-cli-wrapper'), false);
  // The adapter carries it, both of the owner's kinds.
  const kiro = new CliAdapter('kiro', { kind: 'cli', bin: '/opt/kiro/bin/kiro-cli', args: ['{prompt}'] });
  const emu = new CliAdapter('kiro-emu', { kind: 'cli', bin: '/opt/kiro/bin/kiro-cli', args: ['{prompt}'], cwd: path.join(os.tmpdir(), 'ks-cg-emu'), toolMode: 'emulate', creditGuardThreshold: 0.8 });
  assert.deepEqual([kiro.creditGuard, emu.creditGuard], [{ kind: 'kiro', threshold: 0.9 }, { kind: 'kiro', threshold: 0.8 }]);
  assert.throws(() => new CliAdapter('k', { kind: 'cli', bin: 'kiro-cli', creditGuardThreshold: -2 }), /creditGuardThreshold/);
  // An HTTP upstream has no Kiro plan: the key is a load error there too, never a silent no-op.
  assert.throws(() => new HttpAdapter('okhttp', { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', creditGuardThreshold: 0.5 }), /adapter "okhttp": creditGuardThreshold guards a Kiro plan, read through kiro-cli — an HTTP upstream has none/);
  assert.equal(new HttpAdapter('okhttp', { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1' }).creditGuard, null);
});

test('kiroUsageArgs: the v2 engine, because the v3 default has no local /usage and every reading stalled (4 Dec 2026)', () => {
  assert.equal(kiroUsageArgs({ args: [] })[1], '--v2');
  assert.ok(kiroUsageArgs({ args: [] }).indexOf('--v2') < kiroUsageArgs({ args: [] }).indexOf('/usage'));
});

test('kiroUsageArgs: headless, trusting no tool, with the agent the adapter\'s own runs use', () => {
  const live = ['chat', '--v2', '--no-interactive', '--trust-tools=', '--agent', 'keysmith-text', '--output-format', 'stream-json', ['--model', '{model}'], '--', '{prompt}'];
  assert.deepEqual(kiroUsageArgs({ args: live }), ['chat', '--v2', '--no-interactive', '--trust-tools=', '--agent', 'keysmith-text', '/usage']);
  assert.deepEqual(kiroUsageArgs({ args: ['chat', '--agent=mine', '{prompt}'] }), ['chat', '--v2', '--no-interactive', '--trust-tools=', '--agent', 'mine', '/usage']);
  assert.deepEqual(kiroUsageArgs({ args: ['{prompt}'], emulateArgs: ['chat', '--agent', 'keysmith-text'] }), ['chat', '--v2', '--no-interactive', '--trust-tools=', '--agent', 'keysmith-text', '/usage']);
  for (const args of [['{prompt}'], ['--agent', '{model}'], ['--agent', '--trust-all-tools'], ['--agent']]) {
    assert.deepEqual(kiroUsageArgs({ args }), ['chat', '--v2', '--no-interactive', '--trust-tools=', '/usage'], JSON.stringify(args));
  }
});

test('runKiroUsage: the adapter\'s binary, workspace and agent; a run past its timeout is stopped with SIGTERM, then SIGKILL, and settles', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-run-'));
  try {
    const argvLog = path.join(dir, 'argv.log');
    const ok = path.join(dir, 'kiro-ok');
    fs.writeFileSync(ok, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\nprocess.stdout.write(${JSON.stringify(LIVE)});\n`, { mode: 0o755 });
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws);
    const out = await runKiroUsage({ id: 'kiro', bin: ok, cwd: ws, args: ['chat', '--agent', 'keysmith-text', '{prompt}'] });
    assert.equal(parseKiroUsage(out).used, 1524.71);
    const seen = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
    assert.deepEqual(seen.argv, ['chat', '--v2', '--no-interactive', '--trust-tools=', '--agent', 'keysmith-text', '/usage']);
    assert.equal(fs.realpathSync(seen.cwd), fs.realpathSync(ws));
    // A kiro-cli that ignores SIGTERM (a stand-in child: a real one's start-up time on a loaded
    // machine would decide whether it got to ignore it). SIGKILL ends it; the reading is a timeout.
    const fake = ({ diesOn }) => {
      const signals = [];
      const spawnImpl = () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = (sig) => {
          signals.push({ sig, at: Date.now() });
          if (sig === diesOn) setImmediate(() => child.emit('close', null, sig));
          return true;
        };
        return child;
      };
      return { signals, spawnImpl };
    };
    const timeoutMs = 100;
    const killAfterMs = 100;
    let f = fake({ diesOn: 'SIGKILL' });
    const t0 = Date.now();
    await assert.rejects(runKiroUsage({ id: 'kiro', bin: 'kiro-cli', cwd: ws }, { timeoutMs, killAfterMs, spawnImpl: f.spawnImpl }), /^Error: Kiro \/usage run timeout after 100 ms \(possible slow start under machine load\)$/);
    assert.deepEqual(f.signals.map((s) => s.sig), ['SIGTERM', 'SIGKILL']);
    // Both timers run from the spawn, and a timer never fires early: a lower bound from t0 holds on a
    // loaded machine. The SIGTERM-to-SIGKILL gap does not: a late SIGTERM timer shrinks it.
    assert.ok(f.signals[1].at - t0 >= timeoutMs + killAfterMs - 10, `SIGKILL only after timeoutMs + killAfterMs (${f.signals[1].at - t0} ms)`);
    // One that outlives SIGKILL too (a grandchild holding its pipes): settled anyway, never pinned.
    f = fake({ diesOn: null });
    const tPin = Date.now();
    await assert.rejects(runKiroUsage({ id: 'kiro', bin: 'kiro-cli', cwd: ws }, { timeoutMs: 50, killAfterMs: 50, settleAfterMs: 50, spawnImpl: f.spawnImpl }), /^Error: Kiro \/usage run timeout after 50 ms \(possible slow start under machine load\), and kiro-cli did not exit when stopped$/);
    assert.deepEqual(f.signals.map((s) => s.sig), ['SIGTERM', 'SIGKILL']);
    // settled, never pinned: a pinned run never returns, so any finite bound catches it; 10 s leaves room for a loaded machine
    assert.ok(Date.now() - tPin < 10_000);
    // The machine stalls past all three waits: SIGTERM is late, and SIGKILL still comes before the reading ends.
    f = fake({ diesOn: null });
    const late = runKiroUsage({ id: 'kiro', bin: 'kiro-cli', cwd: ws }, { timeoutMs: 50, killAfterMs: 50, settleAfterMs: 50, spawnImpl: f.spawnImpl });
    for (const until = Date.now() + 170; Date.now() < until; );
    await assert.rejects(late, /did not exit when stopped$/);
    assert.deepEqual(f.signals.map((s) => s.sig), ['SIGTERM', 'SIGKILL']);
    // A child that exits on SIGTERM gets no SIGKILL.
    f = fake({ diesOn: 'SIGTERM' });
    await assert.rejects(runKiroUsage({ id: 'kiro', bin: 'kiro-cli', cwd: ws }, { timeoutMs: 30, killAfterMs: 200, spawnImpl: f.spawnImpl }), /run timeout after 30 ms/);
    // wait past killAfterMs: the close on SIGTERM must have cleared the SIGKILL timer, not just run before it
    await sleep(250);
    assert.deepEqual(f.signals.map((s) => s.sig), ['SIGTERM']);
    await assert.rejects(runKiroUsage({ id: 'kiro', bin: path.join(dir, 'missing') }), /not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------ cache and rate limit */

/** A guard on a hand-moved clock, its `/usage` a fixture that counts its runs. */
function rig({ outputs = [usageOf(1000)], firstWaitMs = 50, statePath = null } = {}) {
  let t = Date.parse('2026-11-12T10:00:00Z');
  const runs = [];
  const logs = [];
  const guard = new CreditGuard({
    now: () => t,
    firstWaitMs,
    statePath,
    log: (m) => logs.push(m),
    run: async (adapter) => {
      runs.push(adapter.id);
      const out = outputs[Math.min(runs.length - 1, outputs.length - 1)];
      if (out instanceof Error) throw out;
      if (typeof out === 'function') return out();
      return out;
    },
  });
  return { guard, runs, logs, advance: (ms) => (t += ms), now: () => t };
}
const kiroLike = (id, threshold = 0.9, extra = {}) => ({ id, kind: 'cli', bin: '/opt/kiro/bin/kiro-cli', env: {}, creditGuard: { kind: 'kiro', threshold }, ...extra });

test('CreditGuard: one /usage per ten minutes per Kiro login, whatever asks; the reading is cached for ten minutes', async () => {
  const { guard, runs, advance } = rig({ outputs: [usageOf(1000), usageOf(9600)] });
  const kiro = kiroLike('kiro');
  const emu = kiroLike('kiro-emu');
  assert.equal((await guard.check(kiro)).ok, true);
  assert.equal((await guard.check(emu)).ok, true, 'kiro-emu shares the login, and the reading');
  assert.equal((await guard.check(kiro)).ok, true);
  assert.deepEqual(runs, ['kiro'], 'one run for both adapters');
  advance(CREDIT_GUARD_TTL_MS - 1);
  await guard.check(kiro);
  assert.equal(runs.length, 1, 'inside ten minutes: the cache');
  advance(1);
  // Stale: a new reading starts; this request is answered on the one it has, not made to wait.
  const v = await guard.check(kiro);
  assert.equal(v.ok, true);
  assert.equal(runs.length, 2);
  await sleep(0);
  const after = await guard.check(emu);
  assert.equal(after.ok, false, 'the new reading (96%) holds both back');
  assert.match(after.detail, /9,600 of 10,000 credits \(96%\), at or over this adapter's creditGuardThreshold of 90%/);
  assert.equal(runs.length, 2);
  const snap = guard.snapshot();
  assert.equal(snap.length, 1);
  assert.deepEqual(snap[0].adapters, ['kiro', 'kiro-emu']);
  assert.equal(snap[0].reading.used, 9600);
  // Another login (another environment) is another plan, and another reading.
  await guard.check(kiroLike('kiro-work', 0.9, { env: { HOME: '/Users/work' } }));
  assert.equal(runs.length, 3);
});

test('CreditGuard: a reading that fails with none before it never blocks — logged, and not retried inside ten minutes', async () => {
  const { guard, runs, logs, advance } = rig({ outputs: [new Error('exited 1: not logged in'), 'Welcome to Kiro! (no usage line)', usageOf(9900)] });
  const kiro = kiroLike('kiro');
  let v = await guard.check(kiro);
  assert.deepEqual([v.ok, v.unknown], [true, true]);
  assert.match(v.error, /not logged in/);
  assert.ok(logs.some((l) => /kiro credit guard: reading the plan of kiro .* failed: exited 1: not logged in — not held back/.test(l)), logs.join('\n'));
  advance(5 * 60_000);
  await guard.check(kiro);
  assert.equal(runs.length, 1, 'a failure counts as the run of its ten minutes');
  advance(5 * 60_000);
  v = await guard.check(kiro);
  assert.equal(runs.length, 2);
  assert.equal(v.ok, true, 'output with no credits line: not a reading, not a block');
  await sleep(0); // not waited for: an attempt of this login already failed
  assert.ok(logs.some((l) => /no "Credits \(X of Y covered in plan\)" line/.test(l)));
  advance(CREDIT_GUARD_TTL_MS);
  v = await guard.check(kiro);
  assert.equal(runs.length, 3);
  assert.equal(v.ok, true, 'answered at once, not after the reading: none of this login ever succeeded');
  await sleep(0);
  v = await guard.check(kiro);
  assert.equal(v.ok, false, 'a good reading at 99% holds it back');
});

test('CreditGuard: a held-back plan stays held back when the readings after it fail or change their wording — the meter only climbs until the plan resets', async () => {
  for (const failure of [new Error('timed out after 30000 ms'), 'Welcome to Kiro 3! Usage: 99%']) {
    const { guard, runs, logs, advance } = rig({ outputs: [usageOf(9600), failure, failure, usageOf(200)] });
    const kiro = kiroLike('kiro');
    assert.equal((await guard.check(kiro)).ok, false);
    // 11 minutes on, the re-read fails: still held back, while it runs and after it failed.
    advance(11 * 60_000);
    let v = await guard.check(kiro);
    assert.equal(v.ok, false, 'held back while the re-read runs');
    await sleep(0);
    advance(60_000);
    v = await guard.check(kiro);
    assert.equal(runs.length, 2);
    assert.equal(v.ok, false, `held back after a failed re-read (${failure})`);
    assert.equal(v.stale, true);
    assert.match(v.detail, /9,600 of 10,000 credits \(96%\).* — read 12 min ago, and the newest reading failed \(.+\): the meter only climbs until the plan resets, so it stays held back/);
    assert.ok(logs.some((l) => /failed: .* — going by the reading of 1[12] min ago \(9,600 of 10,000 credits \(96%\), held back\) until one succeeds/.test(l)), logs.join('\n'));
    // A second failure ten minutes on: still held back.
    advance(CREDIT_GUARD_TTL_MS);
    await guard.check(kiro);
    await sleep(0);
    assert.equal((await guard.check(kiro)).ok, false);
    assert.equal(runs.length, 3);
    const [snap] = guard.snapshot();
    assert.deepEqual([snap.stale, snap.currentPeriod, snap.reading.used], [true, true, 9600]);
    // The next reading that succeeds is gone by again (here the plan was raised).
    advance(CREDIT_GUARD_TTL_MS);
    await guard.check(kiro);
    await sleep(0);
    v = await guard.check(kiro);
    assert.deepEqual([v.ok, v.stale, v.reading.used], [true, undefined, 200]);
  }
  // Under the threshold, a failed re-read goes by the reading before it too: ok, and stale.
  const { guard, advance } = rig({ outputs: [usageOf(5000), new Error('exited 1')] });
  assert.equal((await guard.check(kiroLike('kiro'))).ok, true);
  advance(CREDIT_GUARD_TTL_MS);
  await guard.check(kiroLike('kiro'));
  await sleep(0);
  const v = await guard.check(kiroLike('kiro'));
  assert.deepEqual([v.ok, v.stale, v.reading.used], [true, true, 5000]);
});

test('CreditGuard: a first reading is waited for at most firstWaitMs; an adapter with no guard is never read', async () => {
  let release;
  let released = false;
  const { guard, runs } = rig({
    outputs: [() => new Promise((r) => (release = (out) => { released = true; r(out); }))],
    firstWaitMs: 30,
  });
  let settled = false;
  const v = await guard.check(kiroLike('kiro')).then((res) => {
    settled = true;
    return res;
  });
  assert.equal(settled, true, 'check resolved before the pending reading released');
  assert.equal(released, false, 'pending reading still unreleased');
  assert.equal(guard.snapshot()[0].inflight, true, 'first reading still in flight');
  assert.deepEqual([v.ok, v.unknown, v.error], [true, true, 'no reading yet']);
  release(usageOf(9950));
  await sleep(0);
  assert.equal((await guard.check(kiroLike('kiro'))).ok, false);
  assert.equal(runs.length, 1);
  assert.deepEqual(await guard.check({ id: 'agy', kind: 'cli', bin: 'agy', creditGuard: null }), { ok: true });
  assert.equal(runs.length, 1);
});

test('CreditGuard: no request waits for a reading it has one of, however old — nor for one of a login whose readings keep failing; one from before the plan reset never blocks after it', async () => {
  // Two hours on, a new reading is slow to come: the request is answered at once, on the old one.
  let releaseA;
  let releasedA = false;
  const a = rig({
    outputs: [usageOf(9900), () => new Promise((r) => (releaseA = (out) => { releasedA = true; r(out); }))],
    firstWaitMs: 5_000,
  });
  assert.equal((await a.guard.check(kiroLike('kiro'))).ok, false);
  a.advance(2 * 60 * 60_000);
  let settledA = false;
  const pendingA = a.guard.check(kiroLike('kiro')).then((res) => {
    settledA = true;
    return res;
  });
  await Promise.resolve();
  assert.equal(settledA, true, 'no wait: resolved before pending reading or firstWaitMs');
  assert.equal(releasedA, false, 'pending reading still unreleased');
  assert.equal(a.guard.snapshot()[0].inflight, true, 'refresh still in flight');
  let v = await pendingA;
  assert.equal(v.ok, false, 'a held-back reading stays held back while the next one comes');
  releaseA(usageOf(100));
  await sleep(0);
  v = await a.guard.check(kiroLike('kiro'));
  assert.deepEqual([v.ok, v.reading.used], [true, 100]);
  // Under the threshold and 70 minutes old: answered on at once too.
  let releaseB;
  let releasedB = false;
  const b = rig({
    outputs: [usageOf(5000), () => new Promise((r) => (releaseB = (out) => { releasedB = true; r(out); }))],
    firstWaitMs: 5_000,
  });
  assert.equal((await b.guard.check(kiroLike('kiro'))).ok, true);
  b.advance(70 * 60_000);
  let settledB = false;
  const pendingB = b.guard.check(kiroLike('kiro')).then((res) => {
    settledB = true;
    return res;
  });
  await Promise.resolve();
  assert.equal(settledB, true, 'no wait: resolved before pending reading or firstWaitMs');
  assert.equal(releasedB, false, 'pending reading still unreleased');
  assert.equal(b.guard.snapshot()[0].inflight, true, 'refresh still in flight');
  v = await pendingB;
  assert.deepEqual([v.ok, v.reading.used], [true, 5000]);
  releaseB(usageOf(5000));
  await sleep(0);
  // No reading ever parsed: the first attempt is waited for, the ones after it are not.
  let releaseC;
  let releasedC = false;
  const c = rig({
    outputs: ['no credits line', () => new Promise((r) => (releaseC = (out) => { releasedC = true; r(out); }))],
    firstWaitMs: 5_000,
  });
  assert.equal((await c.guard.check(kiroLike('kiro'))).ok, true);
  c.advance(CREDIT_GUARD_TTL_MS);
  let settledC = false;
  const pendingC = c.guard.check(kiroLike('kiro')).then((res) => {
    settledC = true;
    return res;
  });
  await Promise.resolve();
  assert.equal(settledC, true, 'no second wait: resolved before pending reading or firstWaitMs');
  assert.equal(releasedC, false, 'pending reading still unreleased');
  assert.equal(c.guard.snapshot()[0].inflight, true, 'refresh still in flight');
  v = await pendingC;
  assert.deepEqual([v.ok, v.unknown], [true, true]);
  releaseC('no credits line');
  await sleep(0);
  // The plan reset (2026-12-01) since the 99% reading, and the new reading is slow to come.
  const d = rig({ outputs: [usageOf(9900), () => new Promise(() => {})], firstWaitMs: 20 });
  assert.equal((await d.guard.check(kiroLike('kiro'))).ok, false);
  d.advance(Date.parse('2026-12-01T00:30:00Z') - d.now());
  v = await d.guard.check(kiroLike('kiro'));
  assert.deepEqual([v.ok, v.unknown], [true, true]);
  assert.match(v.error, /from before the plan reset on 2026-12-01/);
  assert.equal(d.guard.snapshot()[0].currentPeriod, false);
});

test('CreditGuard: a reading that never comes back is given up on at runDeadlineMs — it never pins the guard', async () => {
  let t = Date.parse('2026-11-12T10:00:00Z');
  const runs = [];
  const logs = [];
  const guard = new CreditGuard({ now: () => t, firstWaitMs: 20, runDeadlineMs: 60, log: (m) => logs.push(m), run: async () => (runs.push(1), runs.length === 1 ? new Promise(() => {}) : usageOf(9500)) });
  const kiro = kiroLike('kiro');
  assert.equal((await guard.check(kiro)).ok, true, 'the first reading is waited for at most firstWaitMs');
  assert.equal(guard.snapshot()[0].inflight, true);
  await sleep(120);
  const [s] = guard.snapshot();
  assert.deepEqual([s.inflight, s.error], [false, 'Kiro /usage gave no answer after 60 ms (possible slow start under machine load)']);
  assert.ok(logs.some((l) => /failed: Kiro \/usage gave no answer after 60 ms \(possible slow start under machine load\) — not held back/.test(l)), logs.join('\n'));
  // Ten minutes on, the next attempt runs and holds the adapter back.
  t += CREDIT_GUARD_TTL_MS;
  await guard.refresh(kiro);
  assert.equal(runs.length, 2);
  assert.equal((await guard.check(kiro)).ok, false);
});

test('CreditGuard: hung readings in a row widen the interval to 1 h, then 6 h; one that comes back closes it (FAB-5026)', async () => {
  const hung = Object.assign(new Error('Kiro /usage stall timeout after 30 s'), { hung: true });
  const MIN = 60_000;
  const { guard, runs, logs, advance } = rig({ outputs: [hung, hung, hung, hung, hung, usageOf(1000), hung, new Error('exited 1: not logged in'), hung, usageOf(1000)] });
  const kiro = kiroLike('kiro');
  // Reads once `min` minutes have passed since the last attempt, and not a minute before.
  const readsAfter = async (min) => {
    const n = runs.length;
    advance((min - 1) * MIN);
    assert.equal(guard.refresh(kiro), null, `not before ${min} min (after ${n} runs)`);
    advance(MIN);
    await guard.refresh(kiro);
    assert.equal(runs.length, n + 1, `at ${min} min (after ${n} runs)`);
  };
  await guard.refresh(kiro);
  await readsAfter(10);
  assert.equal(guard.snapshot()[0].stalls, undefined, 'two may be a loaded machine');
  await readsAfter(10);
  const [s] = guard.snapshot();
  assert.deepEqual([s.stalls, Date.parse(s.nextReadingAt) - Date.parse(s.lastAttemptAt)], [3, 60 * MIN]);
  assert.match(logs.at(-1), /the next reading is in 60 min: 3 in a row hung/);
  const [line] = creditGuardLines(creditGuardRows([s], { adapters: new Map([['kiro', kiro]]) }));
  assert.match(line.text, /3 readings in a row hung, so its sign-in may be waiting for you/);
  await readsAfter(60);
  await readsAfter(360);
  await readsAfter(360); // the sixth: it succeeds
  assert.equal(guard.snapshot()[0].reading.used, 1000);
  await readsAfter(10); // hangs
  await readsAfter(10); // comes back with an error: not a hang, so the row of hangs ends
  await readsAfter(10); // hangs
  await readsAfter(10);
  assert.equal(guard.snapshot()[0].stalls, undefined);
});

test('CreditGuard: the wider interval holds across a restart and another process; doctor may still read, and a pause ends it (FAB-5026)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-hung-'));
  try {
    const statePath = path.join(dir, 'credit-guard.json');
    const pauseFile = path.join(dir, 'pause');
    let t = Date.parse('2026-11-12T10:00:00Z');
    const runs = [];
    let out = () => { throw Object.assign(new Error('stall timeout'), { hung: true }); };
    const make = (who) => new CreditGuard({ now: () => t, statePath, firstWaitMs: 5, run: async () => (runs.push(who), out()) });
    const kiro = kiroLike('kiro', 0.9, { pauseFile });
    const other = make('other'); // open all along: it learns of the hangs from the file
    const gateway = make('gateway');
    for (let i = 0; i < 3; i++, t += CREDIT_GUARD_TTL_MS) await gateway.refresh(kiro);
    assert.equal(make('restarted').refresh(kiro), null, 'a restart does not start another one that hangs');
    assert.equal(other.refresh(kiro), null);
    assert.equal(readCreditState(statePath, { now: t })[0].stalls, 3);
    await make('doctor').refresh(kiro, { asked: true });
    assert.deepEqual(runs, ['gateway', 'gateway', 'gateway', 'doctor']);

    // The owner pauses the source, signs in, and lifts the pause: back to the TTL.
    fs.writeFileSync(pauseFile, '');
    t += CREDIT_GUARD_TTL_MS;
    assert.equal(gateway.refresh(kiro), null, 'paused');
    fs.rmSync(pauseFile);
    out = () => usageOf(1000);
    await gateway.refresh(kiro);
    assert.equal(runs.length, 5);
    assert.equal(other.snapshot()[0].reading.used, 1000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CreditGuard: keepFresh reads each guarded login in the background every TTL, with no request, and stops', async () => {
  const { guard, runs, advance } = rig({ outputs: [usageOf(1000), usageOf(9500)] });
  const kiro = kiroLike('kiro');
  const off = kiroLike('kiro-off', 0.9, { disabled: true, env: { HOME: '/x' } });
  const stop = guard.keepFresh(() => [kiro, off, { id: 'agy', creditGuard: null }], { tickMs: 15 });
  try {
    await sleep(30);
    assert.deepEqual(runs, ['kiro'], 'read at once; a disabled or unguarded adapter never');
    await sleep(40);
    assert.equal(runs.length, 1, 'inside the TTL: no second reading');
    advance(CREDIT_GUARD_TTL_MS);
    await sleep(40);
    assert.equal(runs.length, 2, 'the TTL passed: read again, no request asked');
    assert.equal(guard.snapshot()[0].reading.used, 9500);
  } finally {
    stop();
  }
  advance(CREDIT_GUARD_TTL_MS);
  await sleep(40);
  assert.equal(runs.length, 2, 'stopped');
});

test('CreditGuard: one /usage per ten minutes per login across processes — an attempt is in the file before it runs, and the file is read before the next', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-x-'));
  try {
    const statePath = path.join(dir, 'credit-guard.json');
    let t = Date.parse('2026-11-12T10:00:00Z');
    const runs = [];
    let release;
    const make = (who) => new CreditGuard({ now: () => t, statePath, firstWaitMs: 5, run: async () => (runs.push(`${who}@+${Math.round((t - Date.parse('2026-11-12T10:00:00Z')) / 60_000)}`), who === 'gateway' && runs.length === 1 ? new Promise((r) => (release = r)) : usageOf(4000)) });
    const gateway = make('gateway');
    const kiro = kiroLike('kiro');
    const prime = gateway.refresh(kiro); // the gateway's start: in flight
    const doctor = make('doctor');
    assert.equal(doctor.refresh(kiro), null, 'doctor sees the gateway\'s attempt in flight: none of its own');
    release(usageOf(3000));
    await prime;
    // Doctor at +11 min reads (the gateway's reading is past the TTL); the gateway at +12 does not.
    t += 11 * 60_000;
    await doctor.refresh(kiro);
    t += 60_000;
    assert.equal(gateway.refresh(kiro), null, 'doctor read a minute ago');
    assert.deepEqual(runs, ['gateway@+0', 'doctor@+11']);
    // The gateway goes by doctor's newer reading, and its next save keeps it.
    assert.equal((await gateway.check(kiro)).reading.used, 4000);
    gateway._save();
    const [s] = readCreditState(statePath, { now: t });
    assert.equal(s.reading.used, 4000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CreditGuard: a state file rewritten inside the file clock\'s tick (same inode, mtime and size, as on Linux) is still read', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-racy-'));
  try {
    const statePath = path.join(dir, 'credit-guard.json');
    const t = Date.parse('2026-11-12T10:00:00Z');
    const mk = (used) => new CreditGuard({ now: () => t, statePath, run: async () => usageOf(used) });
    const a = mk(3000);
    const b = mk(4000);
    const kiro = kiroLike('kiro');
    await a.refresh(kiro);
    await b.refresh(kiro); // b saw a's attempt: runs nothing, but has read the file
    const [key] = [...a.entries.keys()];
    // Another process rewrites the reading; the stamp a took of the file does not change.
    const doc = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    doc.logins[key].reading = { used: 4000, limit: doc.logins[key].reading.limit, resetsOn: null };
    doc.logins[key].at = t + 1;
    fs.writeFileSync(statePath, JSON.stringify(doc, null, 2));
    const frozen = `${fs.statSync(statePath).ino}:${Date.now()}:1`;
    a._stamp = () => frozen;
    a._fileStamp = frozen;
    a._sync();
    assert.equal(a.entries.get(key).reading.used, 4000, 'a file this young is read again even when its stamp looks unchanged');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CreditGuard: with a state file the reading outlives the process — a restart inside ten minutes runs nothing; status reads it without a guard', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-'));
  try {
    const statePath = path.join(dir, 'credit-guard.json');
    const a = rig({ outputs: [usageOf(9300)], statePath });
    assert.equal((await a.guard.check(kiroLike('kiro'))).ok, false);
    assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
    const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(saved.version, 1);
    assert.doesNotMatch(JSON.stringify(saved), /env|HOME/, 'the login is a hash of its environment, never the environment');
    const b = rig({ outputs: [usageOf(100)], statePath });
    assert.equal((await b.guard.check(kiroLike('kiro'))).ok, false, 'the kept reading, still fresh');
    assert.equal(b.runs.length, 0);
    const [s] = readCreditState(statePath, { now: a.now() + 60_000 });
    assert.deepEqual([s.reading.used, s.adapters, s.ageMs], [9300, ['kiro'], 60_000]);
    assert.deepEqual(readCreditState(path.join(dir, 'missing.json')), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('creditGuardError: a 429 rate_limit_error that names the adapter, the plan and the threshold, retry-after at the plan\'s reset', () => {
  const now = Date.parse('2026-11-12T10:00:00Z');
  const reading = parseKiroUsage(usageOf(9500));
  const err = creditGuardError({ id: 'kiro' }, { reading, ratio: reading.ratio, threshold: 0.9, detail: 'Kiro plan at 9,500 of 10,000 credits (95%), at or over this adapter\'s creditGuardThreshold of 90%' }, now);
  assert.equal(err.status, 429);
  assert.equal(err.type, 'rate_limit_error');
  assert.equal(err.provider, 'kiro');
  assert.match(err.message, /^kiro: held back by the kiro credit guard — Kiro plan at 9,500 of 10,000 credits \(95%\).*\(the plan resets on 2026-12-01\)/);
  // The reset is 19 days away: a client is told to look again in five minutes, never in 19 days.
  assert.equal(CREDIT_GUARD_MAX_RETRY_AFTER_S, 300);
  assert.equal(err.retryAfter, 300);
});

test('creditGuardError: retry-after is the time to the reset when that is under five minutes, five minutes when no reset is named', () => {
  const reset = Date.parse('2026-12-01T00:00:00Z');
  const reading = parseKiroUsage(usageOf(11300));
  const verdict = { reading, ratio: reading.ratio, threshold: 1.12, detail: 'Kiro plan at 11,300 of 10,000 credits (113%), at or over this adapter\'s creditGuardThreshold of 112%' };
  assert.equal(creditGuardError({ id: 'kiro' }, verdict, reset - 42_000).retryAfter, 42, 'resets in 42 s');
  assert.equal(creditGuardError({ id: 'kiro' }, verdict, reset - 300_000).retryAfter, 300);
  assert.equal(creditGuardError({ id: 'kiro' }, verdict, reset - 301_000).retryAfter, 300);
  assert.equal(creditGuardError({ id: 'kiro' }, verdict, reset - 400).retryAfter, 1, 'never 0');
  // No reset date read (or one already past): the next reading, capped the same way.
  const noDate = { ...verdict, reading: { ...reading, resetsOn: null } };
  assert.equal(creditGuardError({ id: 'kiro' }, noDate, reset).retryAfter, 300);
  assert.equal(creditGuardError({ id: 'kiro' }, verdict, reset + 1000).retryAfter, 300, 'a reset already past');
  assert.match(creditGuardError({ id: 'kiro' }, verdict, reset - 42_000).message, /11,300 of 10,000 credits \(113%\).*creditGuardThreshold of 112%/);
});

/* ---------------------------------------------------------------- through the gateway */

/** A CLI stand-in that answers in text, and counts what it was asked. */
function textAdapter(id, extra = {}) {
  const asked = [];
  return {
    asked,
    adapter: {
      id,
      kind: 'cli',
      bin: id === 'kiro' || id === 'kiro-emu' ? '/opt/kiro/bin/kiro-cli' : id,
      env: {},
      priority: 100,
      resumeArgs: null,
      resumable: false,
      disabled: false,
      explicitOnly: false,
      unsafeTools: false,
      timeoutMs: 10_000,
      _modelCache: null,
      creditGuard: null,
      async models() {
        return [{ id: 'm' }];
      },
      async *complete({ model }) {
        asked.push(model);
        yield { type: 'delta', text: `${id} answer` };
        yield { type: 'done', finishReason: 'stop' };
      },
      ...extra,
    },
  };
}

let dir, server, base, gateway, usageLog, plan, gwNow;
const KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const log = [];
const kiro = textAdapter('kiro', { creditGuard: { kind: 'kiro', threshold: 0.9 } });
const other = textAdapter('other');

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-gw-'));
  plan = usageOf(9600);
  gwNow = Date.now();
  const cfg = { auth: { enabled: true, keys: [KEY] }, limits: { streamHoldMs: 200, streamKeepaliveMs: 60 }, adapters: {}, aliases: { route: ['kiro/m', 'other/m'], kiroonly: ['kiro/m'] } };
  const guard = new CreditGuard({ run: async () => (plan instanceof Error ? Promise.reject(plan) : plan), now: () => gwNow, firstWaitMs: 200, ttlMs: 0, log: (m) => log.push(m) });
  gateway = new Gateway(cfg, { log: (m) => log.push(m), creditGuard: guard });
  gateway.adapters.set('kiro', kiro.adapter);
  gateway.adapters.set('other', other.adapter);
  usageLog = new UsageLog(path.join(dir, 'usage.jsonl'));
  server = createServer(gateway, cfg, { usage: usageLog, log: (m) => log.push(m) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

async function post(route, body) {
  const res = await fetch(base + route, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, headers: res.headers, text: await res.text() };
}
const lastRow = () => usageLog.tail(1)[0];
/** The plan says `out` from now on: read it (this guard's TTL is 0, so every check also reads again, in the background). */
async function planSays(out) {
  plan = out;
  gwNow += 1;
  await gateway.creditGuard.refresh(kiro.adapter);
}

test('a route passes a held-back kiro leg by and the next leg answers; the row says which leg, why, and at what share of the plan', async () => {
  plan = usageOf(9600); // the first reading: the request waits for it (firstWaitMs)
  const before = kiro.asked.length;
  for (const [route, body] of [
    ['/v1/chat/completions', { model: 'route', messages: [{ role: 'user', content: 'hi' }] }],
    ['/v1/chat/completions', { model: 'route', stream: true, messages: [{ role: 'user', content: 'hi' }] }],
    ['/v1/messages', { model: 'route', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }],
  ]) {
    const r = await post(route, body);
    assert.equal(r.status, 200, r.text);
    assert.match(r.text, /other answer/);
    const row = lastRow();
    assert.equal(row.status, 'ok');
    assert.equal(row.skippedLegs.length, 1, JSON.stringify(row));
    const [s] = row.skippedLegs;
    assert.deepEqual([s.target, s.reason, s.ratio, s.threshold], ['kiro/m', 'credit_guard', 0.96, 0.9]);
    assert.match(s.detail, /9,600 of 10,000 credits \(96%\)/);
  }
  assert.equal(kiro.asked.length, before, 'kiro was never run');
  assert.ok(log.some((l) => /kiro\/m passed by \(credit_guard\)/.test(l)));
  const res = await gateway.collect({ model: 'route', messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(res.skippedLegs.map((x) => x.reason), ['credit_guard']);
});

test('a request that names a held-back kiro leg is a 429 that says why; under the threshold, or with no reading, kiro answers', async () => {
  await planSays(usageOf(9600));
  let r = await post('/v1/messages', { model: 'kiro/m', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 429, r.text);
  const body = JSON.parse(r.text);
  assert.equal(body.type, 'error', 'the Anthropic error shape');
  assert.equal(body.error.type, 'rate_limit_error');
  assert.match(body.error.message, /kiro: held back by the kiro credit guard — Kiro plan at 9,600 of 10,000 credits \(96%\), at or over this adapter's creditGuardThreshold of 90%/);
  const retryAfter = Number(r.headers.get('retry-after'));
  assert.ok(retryAfter > 0 && retryAfter <= 300, `retry-after ${retryAfter}: at most five minutes, however far the plan's reset is`);
  assert.deepEqual(lastRow().skippedLegs.map((x) => x.reason), ['credit_guard']);
  // An alias of kiro alone: the same 429.
  r = await post('/v1/chat/completions', { model: 'kiroonly', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 429, r.text);
  // Under the threshold: kiro answers, and nothing is passed by.
  await planSays(usageOf(8999));
  r = await post('/v1/chat/completions', { model: 'route', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /kiro answer/);
  assert.equal('skippedLegs' in lastRow(), false);
  // The reading fails after one under the threshold: kiro goes by that one, and answers.
  await planSays(new Error('exited 1: kiro-cli is not logged in'));
  r = await post('/v1/chat/completions', { model: 'kiro/m', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /kiro answer/);
  assert.ok(log.some((l) => /kiro credit guard: reading the plan of kiro .*not logged in — going by the reading of 0 min ago \(8,999 of 10,000 credits/.test(l)), log.join('\n'));
  // Over the threshold, then the reading fails (a /usage timeout while a batch loads kiro-cli):
  // still a 429, and a route still passes kiro by — the meter only climbs until the plan resets.
  await planSays(usageOf(9600));
  await planSays(new Error('timed out after 30000 ms'));
  const askedBefore = kiro.asked.length;
  r = await post('/v1/messages', { model: 'kiro/m', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 429, r.text);
  assert.match(JSON.parse(r.text).error.message, /9,600 of 10,000 credits \(96%\).*the newest reading failed \(timed out after 30000 ms\)/);
  r = await post('/v1/chat/completions', { model: 'route', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /other answer/);
  assert.deepEqual(lastRow().skippedLegs.map((x) => x.reason), ['credit_guard']);
  const res = await gateway.collect({ model: 'route', messages: [{ role: 'user', content: 'hi' }] });
  assert.match(res.text, /other answer/);
  assert.equal(kiro.asked.length, askedBefore, 'kiro was never run');
});

test('a virtual model\'s classifier under the credit guard is not asked while its plan is held back: the request is labelled medium', async () => {
  const clfAsked = [];
  const mk = (id, extra = {}) => ({
    id,
    kind: 'cli',
    bin: id.startsWith('kiro') ? '/opt/kiro/bin/kiro-cli' : id,
    env: {},
    priority: 10,
    disabled: false,
    _declared: ['m'],
    creditGuard: null,
    async models() {
      return [{ id: 'm' }];
    },
    async *complete(opts) {
      if (id === 'kiro-clf') clfAsked.push(opts);
      yield { type: 'delta', text: id === 'kiro-clf' ? 'complex' : `${id} answer` };
      yield { type: 'done', finishReason: 'stop' };
    },
    ...extra,
  });
  let out = usageOf(9700);
  const guard = new CreditGuard({ run: async () => out, firstWaitMs: 200, ttlMs: 0 });
  const gw = new Gateway(
    {
      adapters: { 'kiro-clf': mk('kiro-clf', { creditGuard: { kind: 'kiro', threshold: 0.9 } }), easy: mk('easy'), mid: mk('mid'), hard: mk('hard') },
      virtualModels: { 'auto/x': { classifier: 'kiro-clf/m', tiers: { simple: ['easy/m'], medium: ['mid/m'], complex: ['hard/m'] } } },
    },
    { creditGuard: guard, loadProbe: () => ({ loadPerCore: 0.1, cores: 8, memoryPressure: 'normal' }) },
  );
  let r = await gw.collect({ model: 'auto/x', messages: [{ role: 'user', content: 'a hard question' }] });
  assert.equal(clfAsked.length, 0, 'the held-back classifier was not run');
  assert.equal(r.virtual.label, 'medium');
  assert.match(r.virtual.reason, /classifier_unavailable/);
  assert.match(r.text, /mid answer/);
  // Under the threshold, it classifies again.
  out = usageOf(1000);
  await guard.refresh(gw.adapters.get('kiro-clf'));
  r = await gw.collect({ model: 'auto/x', messages: [{ role: 'user', content: 'another hard question' }] });
  assert.equal(clfAsked.length, 1);
  assert.equal(r.virtual.label, 'complex');
  assert.match(r.text, /hard answer/);
});

test('runKiroUsage and CreditGuard expand ~ in bin, run stub in temp HOME, and parse credits', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-tilde-'));
  try {
    process.env.HOME = tmpHome;
    const binDir = path.join(tmpHome, 'local-bin');
    fs.mkdirSync(binDir, { recursive: true });
    const binPath = path.join(binDir, 'kiro-cli');
    fs.writeFileSync(
      binPath,
      "#!/bin/sh\nprintf '%s\\n' 'Estimated Usage | resets on 2026-12-01 | KIRO POWER' 'Credits (1250 of 10000 covered in plan), 12.5%'\n",
      { mode: 0o755 },
    );
    const adapter = new CliAdapter('kiro-tilde', { bin: '~/local-bin/kiro-cli', cwd: tmpHome });
    const statePath = path.join(tmpHome, 'credits.json');
    const guard = new CreditGuard({ statePath, ttlMs: 0, firstWaitMs: 500 });
    assert.ok(guard.keyOf(adapter).startsWith(`${binPath}#`), 'keyOf uses expanded binary path');
    await guard.refresh(adapter);
    const entry = guard.entries.get(guard.keyOf(adapter));
    assert.ok(entry, 'guard entry should exist');
    assert.equal(entry.bin, binPath);
    assert.equal(entry.error, null);
    assert.equal(entry.reading.used, 1250);
    assert.equal(entry.reading.limit, 10000);
  } finally {
    process.env.HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('CreditGuard fails fast on missing expanded binary without leaking env values and records error in state file', async () => {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-missing-'));
  const secretVal = 'sec_FAKE_env_val_987654';
  try {
    process.env.HOME = tmpHome;
    const missingExpanded = path.join(tmpHome, 'missing-dir', 'kiro-cli');
    const statePath = path.join(tmpHome, 'credits.json');
    const adapter = {
      id: 'kiro-miss',
      bin: '~/missing-dir/kiro-cli',
      cwd: tmpHome,
      env: { HOME: tmpHome, CUSTOM_SECRET_TOKEN: secretVal },
    };
    const guard = new CreditGuard({ statePath, ttlMs: 0 });
    const timeoutMs = 30_000;
    const t0 = Date.now();
    await assert.rejects(
      () => runKiroUsage(adapter, { timeoutMs }),
      (e) => {
        assert.match(e.message, /kiro-cli not found/);
        assert.ok(e.message.includes(`looked at ${missingExpanded}`), `expected expanded path in: ${e.message}`);
        assert.ok(!e.message.includes(secretVal), 'env secret must not leak');
        return true;
      },
    );
    await guard.refresh(adapter);
    const entry = guard.entries.get(guard.keyOf(adapter));
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < timeoutMs / 2, `expected failure before timeoutMs/2 (${timeoutMs / 2} ms), got ${elapsed} ms`);
    assert.ok(entry.error.includes('not found'));
    assert.ok(entry.error.includes(missingExpanded));
    assert.ok(!entry.error.includes(secretVal));
    const state = readCreditState(statePath);
    const saved = Array.isArray(state) ? state.find((x) => x.bin === missingExpanded) : null;
    assert.ok(saved?.error?.includes(missingExpanded), `expected expanded path in saved state error, got: ${JSON.stringify(state)}`);
    assert.ok(!saved?.error?.includes(secretVal));
  } finally {
    process.env.HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

for (const [name, firstOutput, expected] of [
  ['no first output', '', /stall timeout after 30 s \(no first stdout; possible slow start under machine load\)/],
  ['silence after first output', 'Starting Kiro\n', /stall timeout after 30 s \(no new stdout; possible slow start under machine load\)/],
]) {
  test(`runKiroUsage reports a stall timeout with ${name}`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    let stopped = false;
    child.kill = () => {
      stopped = true;
      setImmediate(() => child.emit('close', null, 'SIGTERM'));
    };
    const pending = runKiroUsage({ bin: 'fake-kiro' }, { spawnImpl: () => child });
    pending.catch(() => {});
    if (firstOutput) {
      // Part of the wait is gone when the output comes: only a re-armed timer gives it all back.
      t.mock.timers.tick(STALL_TIMEOUT_MS / 3);
      child.stdout.emit('data', firstOutput);
    }
    t.mock.timers.tick(STALL_TIMEOUT_MS - 1);
    assert.equal(stopped, false, 'the full stall time has not passed since the last output');
    t.mock.timers.tick(1);
    await assert.rejects(pending, expected);
  });
}

test('runKiroUsage fails at ~stallMs with scrubbed first stderr line on login prompt hang and on silent hang', async () => {
  assert.equal(STALL_TIMEOUT_MS, 30_000);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cg-stall-'));
  const bearerSecret = 'tok_FAKE_prompt_12345';
  const pids = [];
  const closes = [];
  const pidGone = (pid) => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return e?.code === 'ESRCH';
    }
  };
  try {
    const promptBin = path.join(tmpDir, 'kiro-prompt');
    fs.writeFileSync(
      promptBin,
      `#!/bin/sh\nprintf '%s\\n' "Please open https://example.com/login Bearer ${bearerSecret}" "second ignored line" >&2\nexec /bin/sleep 30\n`,
      { mode: 0o755 },
    );
    const silentBin = path.join(tmpDir, 'kiro-silent');
    fs.writeFileSync(
      silentBin,
      `#!/bin/sh\nexec /bin/sleep 30\n`,
      { mode: 0o755 },
    );

    // Fast deterministic stall check via fake spawnImpl (independent of OS shell startup load).
    await assert.rejects(
      () =>
        runKiroUsage(
          { bin: 'fake-kiro', cwd: tmpDir, env: {} },
          {
            timeoutMs: 30_000,
            stallMs: 60,
            killAfterMs: 100,
            settleAfterMs: 100,
            spawnImpl: () => {
              const child = new EventEmitter();
              child.stdout = new EventEmitter();
              child.stderr = new EventEmitter();
              child.kill = () => child.emit('close', null, 'SIGTERM');
              queueMicrotask(() => child.stderr.emit('data', `Please open https://example.com/login Bearer ${bearerSecret}\nsecond ignored line\n`));
              return child;
            },
          },
        ),
      (e) => {
        assert.match(e.message, /stall timeout after 60 ms \(no first stdout;/);
        assert.equal(e.hung, true, 'the guard counts it as a hung reading');
        assert.ok(e.message.includes('Please open https://example.com/login Bearer [REDACTED]'), `unexpected: ${e.message}`);
        assert.ok(!e.message.includes(bearerSecret), 'Bearer token in prompt must be scrubbed');
        assert.ok(!e.message.includes('second ignored line'), 'only first stderr line is kept');
        return true;
      },
    );

    const timeoutMs = 30_000;
    const promptStallMs = 1200;
    const silentStallMs = 200;
    const EARLY_MS = 5; // a timer may fire a moment before the clock says so
    let t0 = Date.now();
    await assert.rejects(
      () =>
        runKiroUsage(
          { bin: promptBin, cwd: tmpDir, env: {} },
          {
            timeoutMs,
            stallMs: promptStallMs,
            killAfterMs: 200,
            settleAfterMs: 200,
            onSpawn: (c) => {
              if (c?.pid) pids.push(c.pid);
              closes.push(new Promise((r) => c.once('close', r)));
              const deadline = Date.now() + 10_000;
              const iv = setInterval(() => {
                if (Date.now() < deadline && c.stdout && !c.stdout.destroyed && !c.stdout.readableEnded) {
                  c.stdout.push(' ');
                } else {
                  clearInterval(iv);
                }
              }, 200);
              iv.unref?.();
              const stop = () => clearInterval(iv);
              c.stderr.once('data', () => {
                stop();
                t0 = Date.now();
                if (c.stdout && !c.stdout.destroyed && !c.stdout.readableEnded) c.stdout.push(' ');
              });
              c.once('close', stop);
            },
          },
        ),
      (e) => {
        assert.match(e.message, /stall timeout after 1200 ms/);
        assert.ok(e.message.includes('Please open https://example.com/login Bearer [REDACTED]'), `unexpected: ${e.message}`);
        assert.ok(!e.message.includes(bearerSecret), 'Bearer token in prompt must be scrubbed');
        assert.ok(!e.message.includes('second ignored line'), 'only first stderr line is kept');
        return true;
      },
    );
    const elapsed1 = Date.now() - t0;
    assert.ok(elapsed1 >= promptStallMs - EARLY_MS && elapsed1 < timeoutMs, `login prompt hang took ${elapsed1} ms (expected [${promptStallMs}, ${timeoutMs}))`);

    let t1 = Date.now();
    await assert.rejects(
      () =>
        runKiroUsage(
          { bin: silentBin, cwd: tmpDir, env: {} },
          {
            timeoutMs,
            stallMs: silentStallMs,
            killAfterMs: 200,
            settleAfterMs: 200,
            onSpawn: (c) => {
              t1 = Date.now();
              if (c?.pid) pids.push(c.pid);
              closes.push(new Promise((r) => c.once('close', r)));
            },
          },
        ),
      (e) => {
        assert.match(e.message, /stall timeout after 200 ms \(no first stdout;/);
        return true;
      },
    );
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 >= silentStallMs - EARLY_MS && elapsed2 < timeoutMs, `silent hang took ${elapsed2} ms (expected [${silentStallMs}, ${timeoutMs}))`);

    await Promise.all(closes);
    await waitFor(() => pids.every(pidGone), { message: 'stalled children exited' });
    for (const pid of pids) {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `stalled child ${pid} should have exited`);
    }
  } finally {
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
