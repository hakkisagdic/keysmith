/**
 * The stop of the circuit breaker (`stopAfter`, FAB-5836): a source that failed N times in a row is
 * not asked again, whoever asks, until one probe answers; it is kept in a file and told to the
 * `notify` command. The clock is injected; the upstreams are HTTP servers of this file, so "not
 * asked" is counted at their sockets, and the notify commands are small scripts in a temporary
 * directory. Without the stop the first request past the Nth reaches the source again (the
 * breaker's last resort), so each "not asked" below fails on the breaker alone.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CircuitBreakerRegistry, isCliRequestFault, isOddModelName, resolveBreakerConfig, stoppedSourceError } from '../src/circuit-breaker.js';
import { Gateway } from '../src/gateway.js';
import { Notifier, resolveNotifyConfig } from '../src/notify.js';
import { getParser } from '../src/parsers.js';
import { createServer } from '../src/server.js';
import { StoppedSources, clearStopped } from '../src/stopped-sources.js';
import { UsageLog } from '../src/usage.js';
import { opencodeRetries } from './opencode-retry.js';
import { runCli } from './run-cli.js';
import { waitFor } from './wait-for.js';

delete process.env.KEYSMITH_CLOSED_SOURCES;

const HOUR = 3_600_000;
const START = Date.UTC(2027, 0, 31, 10, 0, 0);
const STOP = { enabled: true, failureThreshold: 100, stopAfter: 3, stopMs: 2 * HOUR, stopMaxMs: 6 * HOUR };
const KEYS = { owner: 'made-up-key-of-the-owner-0001', night: 'made-up-key-of-the-night-0002' };
const CANARY = 'canary-text-that-must-stay-here';

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-stop-'));
  // Retried, and never thrown: a child or a late log line may still write here, and an `after` that throws keeps
  // the later ones (the server's close) from running, so the file would never end. A folder left behind is harmless.
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  return dir;
}

/* ---- the registry alone */

function registry(circuitBreaker = STOP, { adapters = null, file = null, clock = { t: START } } = {}) {
  const config = resolveBreakerConfig(circuitBreaker, adapters);
  assert.equal(config.error, null);
  const events = [];
  const logs = [];
  const reg = new CircuitBreakerRegistry({ config, now: () => clock.t, log: (m) => logs.push(m), file: file && new StoppedSources({ file }), onEvent: (e) => events.push(e) });
  const send = (id = 'a') => reg.check(id);
  const fail = (id = 'a', status = 503) => {
    const v = send(id);
    if (v.allow) reg.recordFailure(id, { status, ticket: v.ticket });
    return v.allow;
  };
  return { reg, clock, events, logs, send, fail };
}

test('exactly N failures in a row stop it; N-1 and a success do not', () => {
  const { reg, events, fail, send } = registry();
  fail();
  fail();
  reg.recordSuccess('a', send().ticket);
  fail();
  fail();
  assert.equal(reg.peek('a').blocked, false, 'the count started again after the success');
  assert.deepEqual(events, []);
  fail();
  assert.deepEqual([reg.peek('a').state, reg.peek('a').retryAfterMs], ['stopped', 2 * HOUR]);
  assert.deepEqual(events, [{ event: 'source_stopped', adapter: 'a', failures: 3, lastStatus: 503, until: '2027-01-31T12:00:00Z' }]);
  reg.force('a');
  assert.equal(send().allow, false, 'the last resort of an open breaker does not reach a stopped source');
});

test('stopAfter and failureThreshold: one count, whichever comes first', () => {
  const lower = registry({ ...STOP, failureThreshold: 10 });
  for (let i = 0; i < 3; i++) lower.fail();
  assert.equal(lower.reg.snapshot()[0].state, 'stopped', 'stopped although the breaker never opened');

  const higher = registry({ ...STOP, failureThreshold: 1, cooldownMs: 1000, stopAfter: 3 });
  higher.fail();
  assert.equal(higher.reg.snapshot()[0].state, 'open');
  assert.equal(higher.fail(), false, 'in its cooldown');
  higher.clock.t += 1000;
  assert.equal(higher.fail(), true);
  higher.clock.t += 1000;
  assert.equal(higher.fail(), true);
  assert.equal(higher.reg.snapshot()[0].state, 'stopped', 'the failing probes of the open breaker led to the stop');
});

test('a probe: one at a time, a failure doubles the pause up to stopMaxMs, a success opens; one notice each', () => {
  const { reg, clock, events, fail, send } = registry();
  for (let i = 0; i < 3; i++) fail();
  for (const pause of [4, 6, 6]) {
    clock.t = reg.peek('a').endsAt - 1;
    assert.equal(send().allow, false);
    clock.t += 1;
    const probe = send();
    assert.equal(probe.allow, true);
    for (let i = 0; i < 5; i++) assert.equal(send().allow, false, 'the probe is out');
    reg.recordFailure('a', { status: 502, ticket: probe.ticket });
    assert.equal(reg.peek('a').retryAfterMs, pause * HOUR);
  }
  assert.equal(events.length, 1, 'a failed probe is the same stop');
  clock.t += 6 * HOUR;
  const left = send();
  reg.release('a', left.ticket);
  const probe = send();
  assert.equal(probe.allow, true, 'a probe whose client left frees its place');
  reg.recordSuccess('a', probe.ticket);
  assert.equal(send().allow, true);
  assert.deepEqual(events.slice(1), [{ event: 'source_recovered', adapter: 'a', failures: 6, lastStatus: 502, until: null }]);
  fail();
  fail();
  assert.equal(events.length, 2, 'the count starts at 0 again');
});

test('requests sent before the stop: late failures change nothing, a late success does not open it', () => {
  const { reg, clock, events, send } = registry();
  const sent = Array.from({ length: 12 }, () => send().ticket);
  for (const ticket of sent.slice(0, 3)) reg.recordFailure('a', { status: 503, ticket });
  const until = reg.peek('a').endsAt;
  clock.t += 60_000;
  for (const ticket of sent.slice(3, 8)) reg.recordFailure('a', { status: 503, ticket });
  reg.recordSuccess('a', sent[8]);
  reg.release('a', sent[9]);
  assert.deepEqual([reg.peek('a').state, reg.peek('a').endsAt, events.length], ['stopped', until, 1]);
  // While the probe is out an old request neither frees its place nor speaks for it.
  clock.t = until;
  const probe = send();
  reg.release('a', sent[9]);
  reg.recordFailure('a', { status: 503, ticket: sent[10] });
  assert.equal(send().allow, false);
  reg.recordSuccess('a', probe.ticket);
  // And after the recovery an old failure is not the first of a new count.
  reg.recordFailure('a', { status: 503, ticket: sent[11] });
  assert.equal(reg.snapshot()[0].consecutiveFailures, 0);
  assert.equal(events.length, 2);
});

test('settings: off by default, 0 is off, an override wins, a bad value names its field', () => {
  const plain = registry({ enabled: true, failureThreshold: 1000 });
  for (let i = 0; i < 50; i++) plain.fail();
  assert.equal(plain.reg.peek('a').blocked, false);
  assert.ok(!('stopAfter' in plain.reg.snapshot()[0]));
  const own = registry(STOP, { adapters: { a: { circuitBreaker: { stopAfter: 0 } }, b: { circuitBreaker: { stopAfter: 1 } } } });
  for (let i = 0; i < 5; i++) own.fail('a');
  own.fail('b');
  assert.deepEqual(own.reg.snapshot().map((x) => [x.adapter, x.state]), [['a', 'closed'], ['b', 'stopped']]);
  assert.deepEqual([own.reg.config.stopMs, own.reg.config.stopMaxMs], [2 * HOUR, 6 * HOUR]);
  assert.equal(resolveBreakerConfig({ stopAfter: 10 }).stopMaxMs, 24 * HOUR);
  assert.equal(resolveBreakerConfig({ stopMs: 48 * HOUR }).stopMaxMs, 48 * HOUR, 'the default limit gives way');
  assert.equal(resolveBreakerConfig({ stopMaxMs: HOUR }).stopMs, HOUR);
  for (const [raw, field] of [
    [{ stopAfter: 1.5 }, 'circuitBreaker.stopAfter'], [{ stopAfter: '10' }, 'circuitBreaker.stopAfter'], [{ stopAfter: -1 }, 'circuitBreaker.stopAfter'],
    [{ stopMs: 0 }, 'circuitBreaker.stopMs'], [{ stopMaxMs: 1e12 }, 'circuitBreaker.stopMaxMs'], [{ stopMs: 10, stopMaxMs: 5 }, 'stopMaxMs must not be below stopMs'],
  ]) {
    const r = resolveBreakerConfig({ enabled: true, ...raw });
    assert.equal(r.enabled, false);
    assert.ok(r.error.includes(field), r.error);
  }
});

test('a CLI that fails over the request (a wrong model, a prompt too long) does not count; over itself it does', () => {
  for (const m of [
    'codex: The \'gpt-nonexistent\' model is not supported when using Codex with a ChatGPT account.', 'opencode: Model not found: nope/none',
    'There\'s an issue with the selected model (nope). It may not exist or you may not have access to it.', 'cli exited 1: error: unknown model "x"',
    'claude: Prompt is too long', 'cli exited 126: /bin/sh: Argument list too long', '{"type":"error","status":400,"error":{"message":"bad"}}',
    'model x is not currently supported',
    // Claude Code tells the provider's status in its text; it says more than the words around it
    'API Error: 400 {"type":"error","error":{"message":"input is currently too long"}}', 'API Error: 403 {"type":"error"}', 'claude: API Error: 413 request too large',
  ]) assert.equal(isCliRequestFault(m), true, m);
  for (const m of ['kiro: internal error', 'agy: ERROR — RESOURCE_EXHAUSTED: quota reached', 'You have exhausted your quota on this model.', 'cli exited 1: no output', 'model x is not available right now', 'model x is temporarily not found',
    'the model is currently overloaded', 'model x: at capacity, model not found', 'API Error: 401 bad key', 'API Error: 500 {"type":"error"}', 'API Error: 529 overloaded', '', null]) {
    assert.equal(isCliRequestFault(m), false, String(m));
  }
});

test('a model name that could pass for the source\'s own words is told apart', () => {
  const arn = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude-sonnet-4-5-20250929-v1:0';
  for (const n of ['temporary-x', 'currently-x', 'capacity/overload-7b', 'metadata-x', 'a b', 'a\nb', `a${' '.repeat(100)}b`, 'x'.repeat(61), arn, '"x"']) assert.equal(isOddModelName(n), true, n);
  for (const n of ['', undefined, 'gpt-6-astra-xhigh', 'accounts/fireworks/models/deepseek-v4p1', 'anthropic.claude-sonnet-4-5-v1:0', 'claude-opus-5-6[1m]', 'not', 'model']) assert.equal(isOddModelName(n), false, String(n));
  for (const m of ['model temporary-x not found', 'The model a b is overloaded', '{"error":"model_not_found","model":"capacity-x"}']) assert.equal(isCliRequestFault(m, true), true, m);
  for (const m of ['fetch failed', 'modelscope: fetch failed', 'error: internal error', 'error: quota reached']) assert.equal(isCliRequestFault(m, true), false, `${m}: it names no model`);
  for (const m of ['error: model not not found', 'error: model model not found', `There's an issue with the selected model (${'x'.repeat(60)}). It may not exist or you may not have access to it.`]) assert.equal(isCliRequestFault(m), true, m);
  assert.equal(isCliRequestFault(`Model ${arn} is currently overloaded`), false, 'a listed one is judged by the text');
  // a source chooses this text, and an HTTP one can make it as long as it likes
  const before = process.cpuUsage();
  for (const m of [`model${' '.repeat(1e6)}`, `model ${'model '.repeat(2e5)}`, `API Error${' '.repeat(1e6)}`, `"status"${' '.repeat(1e6)}`]) { isCliRequestFault(m); isOddModelName(m); }
  assert.ok(process.cpuUsage(before).user < 500_000, 'linear');
});

test('the stop file: 0600, atomic, read after a restart, broken is never fatal and keeps what is known', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'stopped-sources.json');
  const one = registry(STOP, { file });
  for (let i = 0; i < 3; i++) one.fail();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['stopped-sources.json'], 'no temp file and no lock is left');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), {
    stopped: { a: { failures: 3, lastStatus: 503, at: '2027-01-31T10:00:00.000Z', until: '2027-01-31T12:00:00.000Z', pauseMs: 2 * HOUR } },
  });

  const two = registry(STOP, { file, clock: one.clock });
  assert.equal(two.send().allow, false, 'stopped from the first request after the restart');
  assert.deepEqual(two.events, [], 'and not told again');
  one.clock.t += 2 * HOUR;
  assert.equal(two.fail(), true, 'the probe');
  assert.equal(registry(STOP, { file, clock: one.clock }).reg.peek('a').retryAfterMs, 4 * HOUR, 'the longer pause is kept too');

  fs.writeFileSync(file, `{"stopped": ${CANARY}`);
  assert.equal(two.send().allow, false, 'a running gateway keeps the stop it knows');
  const three = registry(STOP, { file, clock: one.clock });
  assert.equal(three.send().allow, true, 'a new one starts without it');
  assert.equal(three.logs.filter((m) => m.includes('stop file: it is not valid JSON')).length, 1);
  assert.ok(!three.logs.join().includes(CANARY));
  // The next write replaces it, after a copy, with every stop this gateway knows.
  for (let i = 0; i < 3; i++) two.fail('b');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file)).stopped).sort(), ['a', 'b']);
  assert.equal(two.reg.peek('a').blocked, true);
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes('.bak-') && n.endsWith('-broken')).length, 1);

  // Entries that are no stop are broken too, and a directory in its place.
  fs.writeFileSync(file, '{"stopped": {"a": {"until": "soon"}}}');
  assert.equal(new StoppedSources({ file }).read().problem, 'an entry in it is not a stopped source');
  fs.rmSync(file);
  fs.mkdirSync(file);
  const four = registry(STOP, { file, clock: one.clock });
  for (let i = 0; i < 3; i++) four.fail();
  assert.equal(four.send().allow, false, 'stopped in memory when it cannot be written');
  assert.equal(four.logs.filter((m) => m.includes('cannot be written')).length, 1);
});

test('opened from outside, reset, or switched off: the stop is gone at once, in the file too', (t) => {
  const file = path.join(tmp(t), 'stopped-sources.json');
  const { reg, fail, send, events } = registry(STOP, { file });
  const stop = () => { for (let i = 0; i < 3; i++) fail(); assert.equal(send().allow, false); };
  const entries = () => Object.keys(JSON.parse(fs.readFileSync(file)).stopped);
  stop();
  assert.equal(clearStopped(file, 'a').result, true);
  assert.equal(send().allow, true);
  stop();
  assert.equal(reg.reset('a'), 1);
  assert.deepEqual([send().allow, entries()], [true, []]);
  stop();
  reg.configure(resolveBreakerConfig({ ...STOP, stopAfter: 0 }));
  assert.deepEqual([send().allow, entries()], [true, []]);
  reg.configure(resolveBreakerConfig(STOP));
  assert.equal(send().allow, true, 'switched on again it does not come back');
  assert.ok(events.every((e) => e.event === 'source_stopped'), 'opened by hand is no recovery');
});

test('an opening that could not be written holds all the same, and is written with the next change', (t) => {
  const file = path.join(tmp(t), 'stopped-sources.json');
  const { reg, fail, send, logs } = registry(STOP, { file });
  const entries = () => Object.keys(JSON.parse(fs.readFileSync(file)).stopped);
  for (let i = 0; i < 3; i++) fail('a');
  const full = t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('made up'), { code: 'ENOSPC' }); });
  assert.equal(reg.reset('a'), 1);
  full.mock.restore();
  assert.ok(logs.some((m) => /cannot be written \(ENOSPC\)/.test(m)));
  assert.deepEqual(entries(), ['a']);
  // Another process changes the file, which still has the old stop in it.
  const doc = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ stopped: { ...doc.stopped, c: doc.stopped.a } }));
  assert.equal(send('c').allow, false);
  assert.equal(send('a').allow, true, 'opened stays opened');
  for (let i = 0; i < 3; i++) fail('b');
  assert.deepEqual(entries().sort(), ['b', 'c']);
  assert.equal(send('a').allow, true);
});

test('a stop in the file holds from the reload that switches the stop on for its source', (t) => {
  const file = path.join(tmp(t), 'stopped-sources.json');
  const one = registry(STOP, { file });
  for (let i = 0; i < 3; i++) one.fail('a');
  const two = registry(STOP, { file, adapters: { a: { circuitBreaker: { stopAfter: 0 } } } });
  assert.equal(two.send('a').allow, true);
  two.reg.configure(resolveBreakerConfig(STOP));
  assert.equal(two.send('a').allow, false, 'as `keysmith closed` says');
});

test('a stop file another writer holds keeps no request waiting, and is written once it is free', async (t) => {
  const file = path.join(tmp(t), 'stopped-sources.json');
  const { reg, fail, send, logs } = registry(STOP, { file });
  fs.writeFileSync(`${file}.lock`, '');
  const t0 = Date.now();
  for (const id of ['a', 'b']) for (let i = 0; i < 3; i++) fail(id);
  reg.reset('b');
  assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0} ms: a lock is waited for up to 3 s, three times here`);
  assert.deepEqual([send('a').allow, send('b').allow, fs.existsSync(file)], [false, true, false]);
  assert.equal(logs.filter((m) => m.includes('another writer holds it')).length, 1);
  fs.unlinkSync(`${file}.lock`);
  const doc = await waitFor(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file)));
  assert.deepEqual(Object.keys(doc.stopped), ['a']);
});

test('a stop taken out of the file while its delayed write waits is not written back', async (t) => {
  const file = path.join(tmp(t), 'stopped-sources.json');
  const { reg, clock, fail, send } = registry(STOP, { file });
  for (let i = 0; i < 3; i++) fail();
  clock.t += 2 * HOUR;
  // `keysmith open` holds the lock while the probe fails, and takes the entry out.
  fs.writeFileSync(`${file}.lock`, '');
  assert.equal(fail(), true, 'the probe');
  assert.deepEqual([...reg.unsaved], ['a'], 'its longer pause waits to be written');
  fs.writeFileSync(file, '{"stopped":{}}');
  fs.unlinkSync(`${file}.lock`);
  await waitFor(() => reg.unsaved.size === 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { stopped: {} });
  assert.equal(send().allow, true);
});

test('no pause ends later than stopMaxMs from now: a clock set back, a date written by hand, a long retry-after', (t) => {
  const file = path.join(tmp(t), 'stopped-sources.json');
  const saved = () => JSON.parse(fs.readFileSync(file)).stopped.a.until;
  const { reg, clock, fail, send } = registry(STOP, { file, clock: { t: START + 365 * 24 * HOUR } });
  for (let i = 0; i < 3; i++) fail();
  clock.t = START;
  assert.deepEqual([send().allow, reg.peek('a').retryAfterMs, saved()], [false, 6 * HOUR, '2027-01-31T16:00:00.000Z']);
  clock.t += 6 * HOUR;
  assert.equal(send().allow, true, 'the probe');

  fs.writeFileSync(file, JSON.stringify({ stopped: { a: { failures: 3, lastStatus: 503, at: '2027-01-31T10:00:00Z', until: '2099-01-01T00:00:00Z', pauseMs: HOUR } } }));
  const byHand = { t: START };
  assert.equal(registry(STOP, { file, clock: byHand }).reg.peek('a').retryAfterMs, 6 * HOUR);
  byHand.t += 5 * HOUR;
  assert.equal(registry(STOP, { file, clock: byHand }).reg.peek('a').retryAfterMs, HOUR, 'a restart does not begin it anew');

  const long = registry();
  for (let i = 0; i < 3; i++) long.reg.recordFailure('a', { status: 429, retryAfterMs: 20 * HOUR, ticket: long.send().ticket });
  assert.deepEqual([long.reg.peek('a').retryAfterMs, long.events[0].until], [6 * HOUR, '2027-01-31T16:00:00Z'], 'and the notice says the same');
});

test('a caller that keeps asking is told once a day for each caller and source, after 20 within an hour', () => {
  const { reg, clock, events, fail } = registry({ ...STOP, stopMs: 100 * HOUR, stopMaxMs: 100 * HOUR });
  const night = { caller: 'night-job', label: 'night-job' };
  reg.noteRefused('a', night);
  for (let i = 0; i < 3; i++) fail();
  events.length = 0;
  for (let i = 0; i < 30; i++) {
    reg.noteRefused('a', night);
    clock.t += 4 * 60_000;
  }
  assert.deepEqual(events, [], '15 an hour is not 20');
  clock.t += HOUR;
  for (let i = 0; i < 19; i++) reg.noteRefused('a', night);
  reg.noteRefused('a', { caller: 'other', label: 'other' });
  assert.deepEqual(events, []);
  for (let i = 0; i < 100; i++) reg.noteRefused('a', night);
  assert.equal(events.length, 1);
  assert.deepEqual([events[0].event, events[0].label, events[0].count], ['caller_keeps_asking', 'night-job', 20]);
  clock.t += 24 * HOUR;
  for (let i = 0; i < 20; i++) reg.noteRefused('a', night);
  assert.equal(events.length, 2, 'again a day later');
});

test('the refusal is one no SDK and not opencode asks again on, whatever the source is called', () => {
  for (const [id, v] of [['a', {}], ['gpt-500', {}], ['a', { probing: true, retryAfterMs: 60_000 }], ['a', { failures: 500 }]]) {
    const e = stoppedSourceError(id, { failures: 10, endsAt: START + 2 * HOUR, ...v }, START);
    assert.equal(opencodeRetries(e.status, JSON.stringify({ message: e.message, type: e.type, code: e.code })), false, e.message);
    assert.ok(![401, 402, 403].includes(e.status));
  }
  const e = stoppedSourceError('a', { failures: 10, endsAt: START + 2 * HOUR }, START);
  assert.equal(e.message, 'adapter "a" is stopped after 10 failures in a row: it is not asked before 2027-01-31T12:00:00Z; keysmith open a opens it at once');
  assert.equal(e.retryAfter, 7200);
});

/* ---- through the gateway */

/** A server for `ids`: `mode[id]` is a status to fail with, 'ok', 'cut' (an error inside the stream), `{ error }` (that error inside a 200, on the route's own wire), `{ text }` (that answer) or a promise of one of them. */
async function upstream(t) {
  const hits = {};
  const looks = {};
  const left = {};
  const sent = {};
  const mode = {};
  const srv = http.createServer(async (req, res) => {
    const id = req.url.split('/')[1];
    let raw = '';
    for await (const c of req) raw += c;
    if (req.method === 'GET') { // doctor reads the model list
      looks[id] = (looks[id] || 0) + 1;
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'm' }] }));
    }
    res.on('close', () => { if (!res.writableEnded) left[id] = (left[id] || 0) + 1; });
    hits[id] = (hits[id] || 0) + 1;
    sent[id] = { auth: req.headers.authorization, raw };
    const m = (await mode[id]) ?? 'ok';
    if (typeof m === 'number') return res.writeHead(m, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: CANARY } }));
    if (m.error) {
      if (!JSON.parse(raw).stream) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(m));
      const data = req.url.endsWith('/responses') ? { type: 'response.failed', response: m } : req.url.endsWith('/messages') ? { type: 'error', ...m } : m;
      return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`${data.type === 'error' ? 'event: error\n' : ''}data: ${JSON.stringify(data)}\n\n`);
    }
    if (req.url.endsWith('/embeddings')) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ embedding: [1] }], usage: { prompt_tokens: 1 } }));
    if (!JSON.parse(raw).stream) {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: m.text ?? `from ${id}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: m.text ?? `from ${id}` }, finish_reason: m === 'cut' ? null : 'stop' }] })}\n\n`);
    res.end(m === 'cut' ? `data: ${JSON.stringify({ error: { message: 'upstream broke' } })}\n\n` : 'data: [DONE]\n\n');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }));
  return { root: `http://127.0.0.1:${srv.address().port}`, hits, looks, left, sent, mode };
}

/** A gateway on a config file: sources `a` and `b`, the alias `route` over both, two keys, a notify command that appends its stdin to a file. */
async function rig(t, { circuitBreaker = STOP, notify, more = () => ({}) } = {}) {
  const up = await upstream(t);
  const dir = tmp(t);
  const clock = { t: START };
  const now = () => clock.t;
  const told = path.join(dir, 'told.jsonl');
  const script = path.join(dir, 'notify.cjs');
  fs.writeFileSync(script, 'const fs = require("node:fs"); fs.appendFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), env: Object.keys(process.env), line: fs.readFileSync(0, "utf8") }) + "\\n");');
  const source = (id) => ({ kind: 'http', wire: 'openai', baseUrl: `${up.root}/${id}/v1`, apiKey: `made-up-upstream-key-${id}`, models: ['m'] });
  const doc = {
    auth: { enabled: true, keys: [KEYS.owner, { key: KEYS.night, label: 'night-job' }] },
    limits: { streamHoldMs: 250 },
    adapters: { a: source('a'), b: source('b') },
    aliases: { route: ['a/m', 'b/m'], both: ['a/m', 'a/m2'], homely: { legs: ['a/m'], localOnly: true } },
    circuitBreaker,
    notify: notify === undefined ? { command: [process.execPath, script, told] } : notify,
    ...more(dir, source),
  };
  const config = path.join(dir, 'config.json');
  const write = (next) => {
    fs.writeFileSync(`${config}.tmp`, JSON.stringify(next));
    fs.renameSync(`${config}.tmp`, config);
  };
  write(doc);
  const logs = [];
  const boot = async () => {
    const cfg = { ...structuredClone(doc), _path: config };
    const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { now });
    const gateway = new Gateway(cfg, { now, log: (m) => logs.push(m), usage });
    const server = createServer(gateway, cfg, { usage, log: (m) => logs.push(m), now });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
    t.after(close);
    return { gateway, usage, close, base: `http://127.0.0.1:${server.address().port}` };
  };
  let live = await boot();
  const call = async (route, { body, key = KEYS.owner, method = body ? 'POST' : 'GET', signal } = {}) => {
    const res = await fetch(live.base + route, { method, signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, json };
  };
  const ask = (model = 'a/m', opts = {}) => call('/v1/chat/completions', { ...opts, body: { model, messages: [{ role: 'user', content: CANARY }], ...opts.body } });
  return {
    up, dir, clock, doc, config, write, logs, call, ask,
    file: path.join(dir, 'stopped-sources.json'),
    get gateway() { return live.gateway; },
    get usage() { return live.usage; },
    get base() { return live.base; },
    restart: async () => { await live.close(); live = await boot(); },
    stop: async () => { up.mode.a = 503; for (let i = 0; i < 3; i++) await ask(); },
    notices: () => (fs.existsSync(told) ? fs.readFileSync(told, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []),
    env: { ...process.env, HOME: dir, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(dir, 'data') },
  };
}

test('a stopped source is not asked by a request that names it, or by a route with nobody else; the answer says why', async (t) => {
  // `a` without a key, so that it can be the leg of a local-only alias.
  const r = await rig(t, { more: (dir, source) => ({ adapters: { a: { ...source('a'), apiKey: undefined }, b: source('b') } }) });
  await r.stop();
  assert.equal(r.up.hits.a, 3);
  for (const [model, body] of [['a/m', {}], ['a/m', { stream: true }], ['both', {}], ['homely', {}], ['a/m', { tools: [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }] }]]) {
    const x = await r.ask(model, { body });
    assert.equal(x.status, 424, `${model}: ${x.text}`);
    assert.equal(x.headers.get('retry-after'), '7200');
    assert.equal(x.json.error.code, 'source_stopped');
    assert.match(x.json.error.message, /adapter "a" is stopped after 3 failures in a row: it is not asked before 2027-01-31T12:00:00Z; keysmith open a opens it at once/);
    assert.equal(opencodeRetries(x.status, x.text), false);
  }
  const claude = await r.call('/v1/messages', { body: { model: 'a/m', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] } });
  assert.deepEqual([claude.status, claude.json.type], [424, 'error']);
  assert.equal((await r.call('/v1/embeddings', { body: { model: 'a/m', input: 'x' } })).status, 424);
  assert.equal(r.up.hits.a, 3, 'not one more request reached it');
});

test('an alias falls to its next leg while a leg is stopped; the row says source_stopped', async (t) => {
  const r = await rig(t);
  await r.stop();
  const x = await r.ask('route');
  assert.equal(x.json.choices[0].message.content, 'from b');
  assert.equal(r.up.hits.a, 3);
  const [row] = r.usage.tail(1);
  assert.deepEqual(row.skippedLegs.map((s) => [s.target, s.reason, s.retryAfterMs]), [['a/m', 'source_stopped', 2 * HOUR]]);
  // The other leg merely open is still the last resort, the stopped one is not.
  r.gateway.breakers.configure(resolveBreakerConfig(STOP, { b: { circuitBreaker: { failureThreshold: 1, stopAfter: 0 } } }));
  r.up.mode.b = 503;
  await r.ask('route');
  await r.ask('route');
  assert.deepEqual([r.up.hits.a, r.up.hits.b], [3, 3]);
});

test('one probe after the pause: a failure doubles it, a streamed success opens the source, in the file too', async (t) => {
  const r = await rig(t);
  await r.stop();
  r.clock.t += 2 * HOUR;
  assert.equal((await r.ask()).status, 503, 'the probe, answered as the source answered');
  assert.equal((await r.ask()).headers.get('retry-after'), String(4 * 3600));
  assert.equal(r.up.hits.a, 4);
  r.clock.t += 4 * HOUR;
  const held = Promise.withResolvers();
  r.up.mode.a = held.promise;
  const probe = r.ask('a/m', { body: { stream: true } });
  await waitFor(() => r.up.hits.a === 5);
  const during = await r.ask();
  assert.deepEqual([during.status, during.headers.get('retry-after')], [424, '60']);
  assert.match(during.json.error.message, /one request is asking it now/);
  held.resolve('ok');
  assert.match((await probe).text, /from a/);
  r.up.mode.a = 'ok';
  assert.equal((await r.ask()).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(r.file)).stopped, {});
  const events = await waitFor(() => r.notices().length === 2 && r.notices().map((n) => JSON.parse(n.line).event));
  assert.deepEqual(events.sort(), ['source_recovered', 'source_stopped']);
});

test('a streamed success resets the count; an error inside a relayed answer counts', async (t) => {
  const r = await rig(t);
  for (let i = 0; i < 4; i++) {
    r.up.mode.a = 503;
    await r.ask();
    await r.ask();
    r.up.mode.a = 'ok';
    assert.equal((await r.ask('a/m', { body: { stream: true } })).status, 200);
  }
  assert.equal(r.up.hits.a, 12, 'never three in a row');
  r.up.mode.a = 'cut';
  const tools = [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }];
  for (let i = 0; i < 4; i++) await r.ask('a/m', { body: { stream: true, tools } });
  assert.equal(r.up.hits.a, 15);
});

test('many requests in flight: one stop, one notice, no longer pause', async (t) => {
  const r = await rig(t);
  const held = Promise.withResolvers();
  r.up.mode.a = held.promise;
  const all = Array.from({ length: 10 }, () => r.ask());
  await waitFor(() => r.up.hits.a === 10);
  held.resolve(503);
  await Promise.all(all);
  assert.equal(r.gateway.breakers.peek('a').endsAt, START + 2 * HOUR);
  await waitFor(() => r.notices().length);
  await r.ask();
  assert.equal(r.notices().length, 1);
  assert.equal(r.up.hits.a, 10);
});

test('what does not count: a 4xx, a client that leaves, what keysmith refuses itself', async (t) => {
  const r = await rig(t, {
    more: (dir) => {
      const catalogue = path.join(dir, 'catalogue.json');
      fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: [{ id: 'b-src', reach: { keysmith: 'b' }, limits: { requestsPerMinute: 1 }, models: [{ id: 'm', tier: 'free' }] }] }));
      return { catalogue };
    },
  });
  for (const code of [400, 403, 404, 422]) {
    r.up.mode.a = code;
    for (let i = 0; i < 4; i++) await r.ask();
  }
  assert.equal(r.up.hits.a, 16);
  const held = Promise.withResolvers();
  r.up.mode.a = held.promise;
  for (let i = 1; i <= 4; i++) {
    const c = new AbortController();
    const gone = r.ask('a/m', { signal: c.signal }).catch(() => 'gone');
    await waitFor(() => r.up.hits.a === 16 + i);
    c.abort();
    assert.equal(await gone, 'gone');
    await waitFor(() => r.up.left.a === i); // keysmith saw it and let go of the source
  }
  held.resolve(503);
  for (let i = 0; i < 6; i++) await r.ask('b/m');
  assert.equal(r.up.hits.b, 1, 'the catalogue refused the other five');
  assert.deepEqual(r.gateway.breakers.snapshot().filter((x) => x.consecutiveFailures), []);
});

test('a CLI: internal error and quota stop it, a model it does not have does not', async (t) => {
  const LISTED = `listed-${'y'.repeat(80)}`;
  const IN_ALIAS = `alias-${'z'.repeat(80)}`;
  const r = await rig(t, {
    more: (dir, source) => {
      const bin = path.join(dir, 'fake-cli');
      fs.writeFileSync(bin, '#!/bin/sh\necho "$0 $1" >> "$(dirname "$0")/runs"\ncase "$1" in nope|*-x|"a temporary b") echo "error: model $1 not found" >&2;; qqq*) echo "The $1 model is not supported" >&2;; quota) echo "error: quota reached" >&2;; *) echo "error: internal error" >&2;; esac\nexit 1\n', { mode: 0o700 });
      return { adapters: { a: source('a'), b: source('b'), cli: { kind: 'cli', bin, args: ['{model}'], parser: 'raw', cwd: dir, models: ['m', 'nope', 'quota', LISTED] } }, aliases: { long: [`cli/${IN_ALIAS}`] } };
    },
  });
  const runs = () => fs.readFileSync(path.join(r.dir, 'runs'), 'utf8').trim().split('\n').length;
  const names = ['nope', 'nope', 'currently-x', 'currently-x', 'metadata-x', 'metadata-x', 'a temporary b', 'a temporary b', 'q'.repeat(400), 'q'.repeat(400)];
  for (const m of names) assert.equal((await r.ask(`cli/${m}`)).status, 502, m);
  assert.equal(runs(), 10, 'ten in a row, and each was asked');
  await r.ask(`cli/${LISTED}`); // odd names, but the owner's: their failures count
  await r.ask('long');
  await r.ask('cli/quota');
  assert.equal((await r.ask('cli/m')).status, 424);
  assert.equal(runs(), 13, 'no process is started for a stopped CLI');
});

/** How many failures in a row `id` has now. */
const failuresOf = (r, id) => r.gateway.breakers.snapshot().find((x) => x.adapter === id)?.consecutiveFailures ?? 0;

test('a long name the source lists itself: a source that is down is stopped, also when that list is old or was never read', async (t) => {
  const name = 'hf.co/some-one/A-Model-Distill-32B-With-A-Very-Long-Name-GGUF:Q4_K_M';
  assert.equal(isOddModelName(name), true);
  const r = await rig(t, {
    more: (dir, source) => {
      const { models, ...unlisted } = source('a');
      return { adapters: { a: unlisted, 'modelscope-down': { ...unlisted, baseUrl: 'http://127.0.0.1:1/v1' }, b: source('b') } };
    },
  });
  for (let i = 0; i < 3; i++) assert.equal((await r.ask(`modelscope-down/${name}`)).status, 502);
  assert.equal((await r.ask(`modelscope-down/${name}`)).status, 424, 'no answer at all');
  r.up.mode.a = { error: { message: `Model ${name} is currently overloaded` } };
  await r.ask(`a/${name}`);
  assert.equal(failuresOf(r, 'a'), 0, 'a name nobody lists');
  r.gateway.adapters.get('a')._modelCache = { list: [{ id: name }], at: 0 };
  for (let i = 0; i < 3; i++) await r.ask(`a/${name}`);
  assert.equal((await r.ask(`a/${name}`)).status, 424, 'told by the source');
});

const TOOLS = [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }];

test('an error inside a 200 answer counts as the same one with a status would, on every way to a source', async (t) => {
  const r = await rig(t, {
    more: (dir, source) => ({
      structuredOutput: { mode: 'heal' },
      adapters: { a: source('a'), b: source('b'), ant: { ...source('ant'), wire: 'anthropic' }, uhp: { ...source('uhp'), wire: 'uhp', toolMode: 'uhp' }, emu: { ...source('emu'), wire: 'uhp', toolMode: 'emulate' } },
    }),
  });
  const messages = [{ role: 'user', content: 'hi' }];
  const ways = {
    'a relay': ['a', () => r.ask('a/m', { body: { tools: TOOLS } })],
    'a streamed relay': ['a', () => r.ask('a/m', { body: { tools: TOOLS, stream: true } })],
    'a Messages relay': ['ant', () => r.call('/v1/messages', { body: { model: 'ant/m', max_tokens: 5, stream: true, messages, tools: [{ name: 'look', input_schema: { type: 'object' } }] } })],
    'a plain answer': ['a', () => r.ask()],
    'structured output': ['a', () => r.ask('a/m', { body: { response_format: { type: 'json_object' } } })],
    'native UHP tools': ['uhp', () => r.ask('uhp/m', { body: { tools: TOOLS } })],
    'emulated tools': ['emu', () => r.ask('emu/m', { body: { tools: TOOLS } })],
  };
  for (const [way, [id, send]] of Object.entries(ways)) {
    for (const [error, counts, beside] of [
      [{ type: 'invalid_request_error', code: 'context_length_exceeded', message: 'this prompt is longer than the context' }, false],
      [{ code: 404, message: 'no endpoint has it' }, false],
      [{ code: 403, message: 'not for this model' }, false],
      [{ code: 401, message: 'this key was refused' }, true],
      [{ type: 'invalid_request_error', code: 'model_not_found', message: 'The model `nope` does not exist' }, false],
      [{ code: 503, message: 'no worker is free' }, true],
      [{ type: 'overloaded_error', message: 'busy' }, true],
      // The number stands beside the error.
      ['this request was refused', false, { status: 400 }],
      [{ message: 'this request was refused' }, false, { code: 422 }],
      [true, false, { status: 413, message: 'this request is too large' }],
      ['no worker is free', true, { status: 503 }],
    ]) {
      r.gateway.breakers.reset();
      r.up.mode[id] = { error, ...beside };
      const before = r.up.hits[id] || 0;
      for (let i = 0; i < 2; i++) await send();
      assert.equal(r.up.hits[id], before + 2, way);
      assert.equal(failuresOf(r, id), counts ? 2 : 0, `${way}: ${JSON.stringify(error)}`);
    }
  }
});

test('a request fault told inside a 200 answer: its status and the route\'s next leg are as they were without the breaker', async (t) => {
  for (const circuitBreaker of [{ enabled: false }, STOP]) {
    const r = await rig(t, {
      circuitBreaker,
      more: (dir, source) => ({
        structuredOutput: { mode: 'heal' },
        adapters: { a: source('a'), b: source('b'), uhp: { ...source('uhp'), wire: 'uhp', toolMode: 'uhp' }, emu: { ...source('emu'), wire: 'uhp', toolMode: 'emulate' } },
        virtualModels: { 'auto/x': { classifier: 'b/m', rules: [{ match: 'canary', label: 'simple' }], tiers: { simple: ['a/m', 'b/m'], medium: ['b/m'], complex: ['b/m'] } } },
      }),
    });
    for (const id of ['a', 'uhp', 'emu']) r.up.mode[id] = { error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: 'this prompt is longer than the context' } };
    r.up.mode.b = { text: '{"from":"b"}' };
    const structured = { body: { response_format: { type: 'json_object' } } };
    for (let i = 0; i < 4; i++) {
      const x = await r.ask('auto/x', structured);
      assert.equal(x.status, 200, x.text);
      assert.equal(x.json.choices[0].message.content, '{"from":"b"}');
    }
    assert.equal(r.up.hits.a, 4, 'asked each time, and passed on each time');
    assert.equal((await r.ask('a/m', structured)).status, 502);
    assert.equal((await r.ask('uhp/m', { body: { tools: TOOLS } })).status, 502);
    assert.equal((await r.ask('emu/m', { body: { tools: TOOLS } })).status, 502);
    assert.equal((await r.ask('a/m')).status, 400, 'a plain answer');
    assert.deepEqual(r.gateway.breakers.snapshot().filter((x) => x.consecutiveFailures), []);
  }
});

test('a CLI that tells the provider\'s status counts by it, on stdout and on stderr; its answer stays a 502', async (t) => {
  const counts = { 400: false, 403: false, 404: false, 413: false, 422: false, 401: true, 402: true, 408: true, 429: true, 500: true, 503: true };
  const r = await rig(t, {
    more: (dir, source) => {
      const bin = path.join(dir, 'fake-opencode');
      fs.writeFileSync(bin, `#!/bin/sh
case "$1" in
stderr) echo "Error: OpenCode's free tier can only be used from within OpenCode." >&2; exec sleep 60;;
late-*) echo '{"type":"text","part":{"id":"p1","text":"half an answer"}}';;
esac
echo '{"type":"error","error":{"name":"APIError","data":{"message":"made up","statusCode":'"\${1#late-}"'}}}'
exit 1
`, { mode: 0o700 });
      const cli = { kind: 'cli', bin, args: ['{model}'], parser: 'opencode-ndjson', cwd: dir, models: ['stderr', ...Object.keys(counts).flatMap((s) => [s, `late-${s}`])] };
      return { adapters: { a: source('a'), b: source('b'), oc: cli, emu: { ...cli, toolMode: 'emulate' } } };
    },
  });
  const check = async (id, model, body, counted) => {
    r.gateway.breakers.reset();
    for (let i = 0; i < 2; i++) assert.equal((await r.ask(`${id}/${model}`, { body })).status, 502, `${id}/${model}`);
    assert.equal(failuresOf(r, id), counted ? 2 : 0, `${id}/${model}`);
  };
  for (const [status, counted] of Object.entries(counts)) {
    await check('oc', status, {}, counted);
    await check('oc', `late-${status}`, {}, counted);
    await check('emu', status, { tools: TOOLS }, counted);
  }
  await check('oc', 'stderr', {}, false);
  await check('emu', 'stderr', { tools: TOOLS }, false);
});

test('the parsers that are told the provider\'s status pass it on', async () => {
  const errorOf = async (parser, line) => {
    for await (const e of getParser(parser)((async function* () { yield JSON.stringify(line); })())) if (e.type === 'error') return e.upstreamStatus;
  };
  const body = JSON.stringify({ type: 'error', status: 403, error: { message: 'made up' } });
  assert.equal(await errorOf('codex-json', { type: 'turn.failed', error: { message: body } }), 403);
  assert.equal(await errorOf('codex-json', { type: 'error', message: body }), 403);
  assert.equal(await errorOf('codex-json', { type: 'error', message: 'Reconnecting... 1/5' }), undefined);
  assert.equal(await errorOf('harness-json', { type: 'error', error: { data: { message: 'made up', statusCode: 404 } } }), 404);
  assert.equal(await errorOf('opencode-ndjson', { type: 'error', error: { data: { message: 'made up', statusCode: 200 } } }), undefined);
});

test('a request longer than a command line is a 400 of its own and no failure of the CLI, nor of its probe', async (t) => {
  const r = await rig(t, {
    more: (dir, source) => {
      const bin = path.join(dir, 'fake-cli');
      fs.writeFileSync(bin, '#!/bin/sh\necho run >> "$(dirname "$0")/runs"\n[ -e "$(dirname "$0")/bad" ] && exit 1\necho fine\n', { mode: 0o700 });
      return { adapters: { a: source('a'), b: source('b'), cli: { kind: 'cli', bin, args: ['{prompt}'], parser: 'raw', cwd: dir, models: ['m'] } }, aliases: { long: ['cli/m', 'b/m'] } };
    },
  });
  // Only the prompt is held to maxPromptChars; the system text goes to the command line unmeasured.
  const messages = [{ role: 'system', content: 'x'.repeat(4_000_000) }, { role: 'user', content: 'hi' }];
  for (let i = 0; i < 5; i++) {
    const x = await r.ask('cli/m', { body: { messages } });
    assert.equal(x.status, 400, x.text.slice(0, 300));
    assert.match(x.json.error.message, /longer than a command line can carry \(E2BIG\)/);
    assert.equal(x.json.error.code, 'context_length_exceeded');
  }
  assert.equal((await r.ask('long', { body: { messages } })).json.choices[0].message.content, 'from b');
  assert.equal(failuresOf(r, 'cli'), 0);
  assert.equal(fs.existsSync(path.join(r.dir, 'runs')), false);

  fs.writeFileSync(path.join(r.dir, 'bad'), '');
  for (let i = 0; i < 3; i++) await r.ask('cli/m');
  r.clock.t += 2 * HOUR;
  assert.equal((await r.ask('cli/m', { body: { messages } })).status, 400, 'it was the probe');
  fs.rmSync(path.join(r.dir, 'bad'));
  assert.equal((await r.ask('cli/m')).status, 200, 'and neither made the pause longer nor kept the probe\'s place');
});

test('an environment too long for any process is a failure of the CLI\'s own setup: no request is told that it is too long', async (t) => {
  const r = await rig(t, {
    more: (dir, source) => {
      const bin = path.join(dir, 'fake-cli');
      fs.writeFileSync(bin, '#!/bin/sh\necho fine\n', { mode: 0o700 });
      return { adapters: { a: source('a'), b: source('b'), cli: { kind: 'cli', bin, args: ['{prompt}'], parser: 'raw', cwd: dir, models: ['m'], env: { FAKE_LONG: 'x'.repeat(4_000_000) } } }, aliases: { long: ['cli/m', 'b/m'] } };
    },
  });
  for (let i = 1; i <= 2; i++) {
    const x = await r.ask('cli/m');
    assert.equal(x.status, 500, x.text.slice(0, 300));
    assert.match(x.json.error.message, /the environment of fake-cli is longer than a process can be given \(E2BIG\)/);
    assert.ok(x.text.length < 1000, 'the value is not in it');
    assert.equal(x.json.error.code, null);
    assert.equal(failuresOf(r, 'cli'), i);
  }
  assert.equal((await r.ask('long')).json.choices[0].message.content, 'from b');
});

test('a client that leaves in the middle of an answer is no failure, whatever the stopped CLI says last', async (t) => {
  const r = await rig(t, {
    more: (dir, source) => {
      const bin = path.join(dir, 'fake-codex');
      const say = (o) => `echo '${JSON.stringify(o)}'\n`;
      fs.writeFileSync(bin, `#!/bin/sh\n${say({ type: 'item.completed', item: { type: 'agent_message', text: 'half an answer' } })}${say({ type: 'error', message: 'Reconnecting... 1/5' })}[ "$1" = drop ] && exit 1\nexec sleep 60\n`, { mode: 0o700 });
      return { adapters: { a: source('a'), b: source('b'), cli: { kind: 'cli', bin, args: ['{model}'], parser: 'codex-json', cwd: dir, models: ['m', 'drop'] } } };
    },
  });
  // Told when the leg is over: the breaker has heard of it by then, or never will.
  let over = 0;
  const leg = r.gateway._leg.bind(r.gateway);
  r.gateway._leg = async function* (...args) {
    try { yield* leg(...args); } finally { over++; }
  };
  for (let i = 1; i <= 4; i++) {
    const c = new AbortController();
    const res = await fetch(`${r.base}/v1/chat/completions`, { method: 'POST', signal: c.signal, headers: { authorization: `Bearer ${KEYS.owner}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'cli/m', stream: true, messages: [{ role: 'user', content: 'hi' }] }) });
    assert.equal(res.status, 200, 'not stopped');
    let text = '';
    const reader = res.body.getReader();
    while (!text.includes('half an answer')) text += new TextDecoder().decode((await reader.read()).value);
    c.abort();
    await waitFor(() => over === i);
  }
  assert.equal(failuresOf(r, 'cli'), 0);
  await r.ask('cli/drop', { body: { stream: true } });
  assert.equal(failuresOf(r, 'cli'), 1, 'the same words with the client still there are the CLI\'s');
});

test('a reply that fits no tool does not count, and no reply at all does', async (t) => {
  const r = await rig(t, {
    more: (dir, source) => {
      const bin = path.join(dir, 'fake-cli');
      fs.writeFileSync(bin, '#!/bin/sh\n[ "$1" = mute ] || echo "no JSON at all"\n', { mode: 0o700 });
      return { adapters: { a: source('a'), b: source('b'), emu: { kind: 'cli', bin, args: ['{model}'], parser: 'raw', cwd: dir, models: ['m', 'mute'], toolMode: 'emulate' } } };
    },
  });
  for (let i = 0; i < 4; i++) assert.equal((await r.ask('emu/m', { body: { tools: TOOLS } })).status, 502);
  assert.equal(failuresOf(r, 'emu'), 0);
  await r.ask('emu/mute', { body: { tools: TOOLS } });
  assert.equal(failuresOf(r, 'emu'), 1, 'a CLI that says nothing at all did not answer');
});

/** The `source_stopped` notice of `id`, once it came. */
const stopNotice = (r, id) => waitFor(() => r.notices().map((n) => JSON.parse(n.line)).find((e) => e.event === 'source_stopped' && e.adapter === id));

/** Sources whose own setup cannot work: a CLI that is not there, a CLI and an HTTP source whose key cannot be read. */
const brokenSetup = (dir, source) => {
  const cli = { kind: 'cli', bin: process.execPath, args: ['--version'], parser: 'raw', cwd: dir, models: ['m'], toolMode: 'emulate' };
  const unread = '{env:KEYSMITH_TEST_EXAMPLE_NOT_SET}';
  return {
    adapters: { a: source('a'), b: source('b'), gone: { ...cli, bin: path.join(dir, 'gone') }, secret: { ...cli, env: { EXAMPLE_KEY: unread } }, nokey: { ...source('nokey'), apiKey: unread } },
    aliases: { spare: ['nokey/m', 'nokey/m2', 'b/m'] },
    virtualModels: { 'auto/x': { classifier: 'b/m', tiers: { simple: ['nokey/m', 'b/m'], medium: ['nokey/m', 'b/m'], complex: ['nokey/m', 'b/m'] } } },
  };
};

for (const [what, id, status] of [['a CLI that is not on PATH', 'gone', 503], ['a CLI whose secret does not resolve', 'secret', 500], ['an HTTP source whose key does not resolve', 'nokey', 503]]) {
  test(`${what} stops and is told, although keysmith notices it before asking`, async (t) => {
    const r = await rig(t, { more: brokenSetup });
    for (const body of [{}, { stream: true }, { tools: TOOLS }]) assert.notEqual((await r.ask(`${id}/m`, { body })).status, 424);
    const x = await r.ask(`${id}/m`);
    assert.deepEqual([x.status, x.json.error.code], [424, 'source_stopped'], x.text);
    assert.deepEqual(await stopNotice(r, id), { event: 'source_stopped', adapter: id, failures: 3, lastStatus: status, until: '2027-01-31T12:00:00Z' });
    r.clock.t += 2 * HOUR;
    const probe = await r.ask(`${id}/m`);
    assert.equal(probe.status, status, probe.text);
    assert.equal((await r.ask(`${id}/m`)).headers.get('retry-after'), String(4 * 3600), 'it was the probe');
  });
}

test('an HTTP source whose key does not resolve: once for each request, on every face and route; it recovers with its key', async (t) => {
  const r = await rig(t, { circuitBreaker: { ...STOP, stopAfter: 7 }, more: brokenSetup });
  const messages = [{ role: 'user', content: 'hi' }];
  assert.equal((await r.call('/v1/messages/count_tokens', { body: { model: 'nokey/m', messages } })).status, 503);
  assert.equal(failuresOf(r, 'nokey'), 0, 'count_tokens is not counted');
  await r.call('/v1/messages', { body: { model: 'nokey/m', max_tokens: 5, messages } });
  await r.call('/v1/responses', { body: { model: 'nokey/m', input: 'hi' } });
  assert.equal(failuresOf(r, 'nokey'), 2);
  for (const [model, body] of [['spare', {}], ['spare', { stream: true }], ['auto/x', {}]]) {
    const before = failuresOf(r, 'nokey');
    assert.match((await r.ask(model, { body })).text, /from b/);
    assert.equal(failuresOf(r, 'nokey'), before + 1, model);
  }
  await r.ask('nokey/m');
  await r.ask('nokey/m');
  assert.equal((await r.ask('nokey/m')).status, 424);
  assert.match((await r.ask('spare')).text, /from b/);

  r.write({ ...r.doc, adapters: { ...r.doc.adapters, nokey: { ...r.doc.adapters.nokey, apiKey: 'made-up-upstream-key-new' } } });
  assert.equal((await r.ask('nokey/m')).status, 424, 'stopped until its probe, as any other');
  r.clock.t += 2 * HOUR;
  assert.equal((await r.ask('nokey/m')).status, 200);
  assert.equal(failuresOf(r, 'nokey'), 0);
});

for (const code of [401, 402]) {
  test(`a provider that answers ${code} ten times in a row is stopped and told, whichever way it is asked`, async (t) => {
    const r = await rig(t, { circuitBreaker: { ...STOP, stopAfter: 10 } });
    r.up.mode.a = code;
    // A 401 or 402 to the caller's own words: what the caller sent as a key goes nowhere.
    const ways = [{}, { stream: true }, { tools: TOOLS }, { tools: TOOLS, stream: true }, { api_key: 'made-up-key-of-the-caller' }];
    for (let i = 0; i < 10; i++) {
      assert.notEqual((await r.ask('a/m', { body: ways[i % ways.length] })).status, 424);
      assert.equal(r.up.sent.a.auth, 'Bearer made-up-upstream-key-a');
      assert.ok(!r.up.sent.a.raw.includes('made-up-key-of-the-caller'));
    }
    assert.equal((await r.ask()).status, 424);
    assert.equal(r.up.hits.a, 10);
    assert.deepEqual(await stopNotice(r, 'a'), { event: 'source_stopped', adapter: 'a', failures: 10, lastStatus: code, until: '2027-01-31T12:00:00Z' });
  });
}

test('a 401 opens the breaker at failureThreshold too, and a route goes on to its next leg', async (t) => {
  const r = await rig(t, { circuitBreaker: { enabled: true, failureThreshold: 2 } });
  r.up.mode.a = 401;
  for (let i = 0; i < 4; i++) assert.equal((await r.ask('route')).json.choices[0].message.content, 'from b');
  assert.equal(r.up.hits.a, 2);
});

test('a 402 that closes the account in the catalogue counts once, not again for each request that was out', async (t) => {
  const r = await rig(t, {
    more: (dir) => {
      const catalogue = path.join(dir, 'catalogue.json');
      const entry = (id) => ({ id: `${id}-src`, reach: { keysmith: id }, group: `${id}-account`, models: [{ id: 'm', tier: 'free' }] });
      fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: [entry('a'), entry('b')] }));
      return { catalogue };
    },
  });
  for (const [id, body] of [['a', {}], ['b', { tools: TOOLS }]]) {
    const held = Promise.withResolvers();
    r.up.mode[id] = held.promise;
    const all = Array.from({ length: 5 }, () => r.ask(`${id}/m`, { body }));
    await waitFor(() => r.up.hits[id] === 5);
    held.resolve(402);
    await Promise.all(all);
    for (let i = 0; i < 4; i++) assert.equal((await r.ask(`${id}/m`, { body })).status, 402, 'refused by the catalogue');
    assert.deepEqual([r.up.hits[id], failuresOf(r, id)], [5, 1]);
  }
});

test('a CLI that asks for a sign-in counts; one that renews its own sign-in and answers does not', async (t) => {
  const r = await rig(t, {
    more: (dir, source) => {
      const bin = path.join(dir, 'agy');
      fs.writeFileSync(bin, '#!/bin/sh\nif [ "$1" = out ]; then echo "Please sign in to continue" >&2; exit 1; fi\necho "HTTP 401 Unauthorized: token expired, renewing it" >&2\necho fine\n', { mode: 0o700 });
      return { adapters: { a: source('a'), b: source('b'), cli: { kind: 'cli', bin, args: ['{model}'], parser: 'raw', cwd: dir, models: ['m', 'out'] } } };
    },
  });
  for (let i = 0; i < 4; i++) assert.equal((await r.ask('cli/m')).status, 200);
  assert.equal(failuresOf(r, 'cli'), 0);
  for (let i = 0; i < 3; i++) assert.equal((await r.ask('cli/out')).status, 401);
  assert.equal((await r.ask('cli/out')).status, 424);
});

test('an embedding with the caller\'s own key for the provider is no probe: neither its 401 nor its answer counts', async (t) => {
  const r = await rig(t);
  await r.stop();
  r.clock.t += 2 * HOUR;
  const embed = (more) => r.call('/v1/embeddings', { body: { model: 'a/m', input: 'x', ...more } });
  const own = { api_key: 'made-up-key-of-the-caller' };
  r.up.mode.a = 401;
  assert.equal((await embed(own)).status, 401);
  assert.ok(r.up.sent.a.raw.includes(own.api_key), 'this one does go up');
  assert.equal(failuresOf(r, 'a'), 3);
  r.up.mode.a = 'ok';
  assert.equal((await embed(own)).status, 200);
  assert.equal(r.gateway.breakers.peek('a').state, 'stopped', 'nor does it open the source');
  r.up.mode.a = 401;
  assert.equal((await embed()).status, 401);
  assert.equal((await embed()).status, 424, 'the source\'s own key was refused: the probe failed');
});

test('embeddings can be the probe', async (t) => {
  const r = await rig(t);
  await r.stop();
  r.clock.t += 2 * HOUR;
  const embed = () => r.call('/v1/embeddings', { body: { model: 'a/m', input: 'x' } });
  assert.equal((await embed()).status, 503);
  assert.equal((await embed()).status, 424, 'its failure was the probe\'s');
  r.clock.t += 4 * HOUR;
  r.up.mode.a = 'ok';
  assert.equal((await embed()).status, 200);
  assert.equal((await r.ask()).status, 200);
});

test('count_tokens, a batch, a live session and a classifier call do not reach a stopped source either', async (t) => {
  const batchKey = 'made-up-key-for-batches-0003';
  const r = await rig(t, {
    more: (dir, source) => {
      const gem = source('gem');
      return {
        auth: { enabled: true, keys: [KEYS.owner, { key: batchKey, permissions: ['batch'], usdPerMonth: 5 }] },
        batch: { enabled: true },
        adapters: { a: { ...source('a'), wire: 'anthropic' }, b: source('b'), gem: { ...gem, profile: 'google', live: { url: gem.baseUrl.replace('http', 'ws'), path: '/live' }, liveUrl: gem.baseUrl.replace('http', 'ws') } },
        virtualModels: { 'auto/x': { classifier: 'a/m', tiers: { simple: ['b/m'], medium: ['b/m'], complex: ['b/m'] } } },
      };
    },
  });
  r.clock.t = Date.now(); // `batch submit` runs in another process, on the real clock
  await r.stop();
  r.up.mode.gem = 503;
  for (let i = 0; i < 3; i++) await r.ask('gem/m');
  assert.deepEqual([r.up.hits.a, r.up.hits.gem], [3, 3]);
  const messages = [{ role: 'user', content: 'hi' }];
  assert.equal((await r.call('/v1/messages/count_tokens', { body: { model: 'a/m', messages } })).status, 424);
  const batch = { adapter: 'a', endpoint: '/v1/messages', capUsd: 1, requests: [{ custom_id: 'r1', method: 'POST', url: '/v1/messages', body: { model: 'm', max_tokens: 5, messages } }] };
  const sent = await r.call('/v1/batches', { key: batchKey, body: batch });
  assert.deepEqual([sent.status, sent.json.error.code], [424, 'source_stopped'], sent.text);
  const file = path.join(r.dir, 'in.jsonl');
  fs.writeFileSync(file, `${JSON.stringify({ custom_id: 'r1', params: { model: 'm', max_tokens: 5, messages } })}\n`);
  const cli = await runCli(['batch', 'submit', file, '--adapter', 'a', '--name', 'one', '--cap-usd', '1'], { env: r.env });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /adapter "a" is stopped after 3 failures in a row/);
  const live = await new Promise((resolve, reject) => {
    const req = http.request(`${r.base}/v1/live/gemini?model=m`, { headers: { authorization: `Bearer ${KEYS.owner}`, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.from('EXAMPLE-ws-key-1').toString('base64') } });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('upgrade', (res, socket) => { socket.destroy(); resolve(101); });
    req.on('error', reject);
    req.end();
  });
  assert.equal(live, 424);
  assert.equal((await r.ask('auto/x')).json.choices[0].message.content, 'from b', 'routed without its classifier');
  assert.deepEqual([r.up.hits.a, r.up.hits.gem], [3, 3]);
});

test('a restart keeps the stop; breakers lists it; reset opens it without a restart', async (t) => {
  const r = await rig(t);
  await r.stop();
  await r.restart();
  assert.equal((await r.ask()).status, 424);
  assert.equal(r.up.hits.a, 3);
  const [row] = (await r.call('/v1/keysmith/breakers')).json.breakers;
  assert.deepEqual([row.adapter, row.state, row.consecutiveFailures, row.stopAfter, row.stoppedAt, row.stoppedUntil, row.retryAfterMs, row.lastStatus], ['a', 'stopped', 3, 3, '2027-01-31T10:00:00Z', '2027-01-31T12:00:00Z', 2 * HOUR, 503]);
  r.up.mode.a = 'ok';
  assert.equal((await r.call('/v1/keysmith/breakers/reset?adapter=a', { method: 'POST' })).json.reset, 1);
  assert.equal((await r.ask()).status, 200);
  await r.restart();
  assert.equal((await r.ask()).status, 200);
});

test('a reload turns the stop off and on, and a bad value keeps the previous one', async (t) => {
  const r = await rig(t);
  await r.stop();
  r.write({ ...r.doc, circuitBreaker: { ...STOP, stopAfter: 'ten' } });
  assert.equal((await r.ask()).status, 424);
  assert.ok(r.logs.some((m) => /circuitBreaker reload refused, keeping the previous value: .*stopAfter/.test(m)));
  r.write({ ...r.doc, circuitBreaker: { ...STOP, stopAfter: 0 } });
  for (let i = 0; i < 5; i++) assert.equal((await r.ask()).status, 503);
  assert.equal(r.up.hits.a, 8, 'asked every time');
  r.write({ ...r.doc, circuitBreaker: { enabled: false }, adapters: { ...r.doc.adapters, a: { ...r.doc.adapters.a, circuitBreaker: { enabled: true, stopAfter: 1 } } } });
  await r.ask();
  assert.equal((await r.ask()).status, 424, 'an adapter\'s own setting');
});

/* ---- the notice */

test('the notice: one JSON line on stdin, nothing of it in argv or the environment, no secret and no text', async (t) => {
  process.env.MADE_UP_PROVIDER_KEY = CANARY;
  t.after(() => delete process.env.MADE_UP_PROVIDER_KEY);
  const r = await rig(t);
  await r.stop();
  for (let i = 0; i < 25; i++) await r.ask('a/m', { key: KEYS.night });
  for (let i = 0; i < 25; i++) await r.ask('a/m');
  const all = await waitFor(() => r.notices().length >= 3 && r.notices());
  for (const n of all) {
    assert.deepEqual(n.argv, []);
    assert.ok(!n.env.includes('MADE_UP_PROVIDER_KEY'));
    assert.match(n.line, /^\{[^\n]*\}\n$/);
    for (const secret of [CANARY, ...Object.values(KEYS), 'made-up-upstream-key']) assert.ok(!JSON.stringify(n).includes(secret));
  }
  const until = '2027-01-31T12:00:00Z';
  assert.deepEqual(all.map((n) => JSON.parse(n.line)).sort((x, y) => (x.label || '').localeCompare(y.label || '') || x.event.localeCompare(y.event)), [
    { event: 'caller_keeps_asking', adapter: 'a', failures: 3, lastStatus: 503, until, count: 20 },
    { event: 'source_stopped', adapter: 'a', failures: 3, lastStatus: 503, until },
    { event: 'caller_keeps_asking', adapter: 'a', failures: 3, lastStatus: 503, until, label: 'night-job', count: 20 },
  ]);
});

test('a notify command that is missing, fails or hangs: no request waits for it, one log line', async (t) => {
  const dir = tmp(t);
  const pidFile = path.join(dir, 'pid');
  const hang = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
  const event = { event: 'source_stopped', adapter: 'a', failures: 3, lastStatus: null, until: null };
  for (const [command, why, timeoutMs] of [
    [[path.join(dir, 'nobody-here'), CANARY], /could not be run \(ENOENT\)/, 10_000],
    [[process.execPath, '-e', 'process.exit(3)'], /ended with exit code 3/, 10_000],
    [[process.execPath, '-e', hang], /did not finish in 1500 ms and was stopped/, 1500],
  ]) {
    const logs = [];
    const n = new Notifier({ getCfg: () => ({ command, timeoutMs }), log: (m) => logs.push(m) });
    n.send(event);
    assert.deepEqual(logs, [], 'send returns before anything is started');
    await waitFor(() => logs.length);
    assert.match(logs[0], why);
    assert.ok(!logs[0].includes(CANARY) && !logs[0].includes(dir));
    if (timeoutMs === 10_000) {
      let ended = 0;
      const run = n._run.bind(n);
      n._run = (...a) => { run(...a); ended++; };
      n.send(event);
      await waitFor(() => ended);
    }
    assert.equal(logs.length, 1);
  }
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } });

  const r = await rig(t, { notify: { command: [path.join(dir, 'nobody-here')] } });
  await r.stop();
  assert.equal((await r.ask()).status, 424);
  assert.equal((await r.ask('b/m')).status, 200);
  await waitFor(() => r.logs.some((m) => m.includes('notify: the command could not be run')));
  for (const [raw, ok] of [[undefined, true], [{ command: ['x'] }, true], [{ command: 'x y' }, false], [{ command: [] }, false], [{ command: ['~/x'] }, false], [{ command: ['x'], timeoutMs: 0 }, false], [{ command: ['x'], shell: true }, false]]) {
    assert.equal(!resolveNotifyConfig(raw).error, ok, JSON.stringify(raw));
  }
});

/* ---- the CLI */

test('CLI: open ends a stop that only the running gateway knows, since its file could not be written', async (t) => {
  const r = await rig(t);
  const { renameSync } = fs;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === r.file) throw Object.assign(new Error('made up'), { code: 'ENOSPC' });
    return renameSync(from, to);
  });
  await r.stop();
  assert.deepEqual([(await r.ask()).status, fs.existsSync(r.file)], [424, false]);
  const open = () => runCli(['open', 'a'], { env: r.env });
  assert.equal((await open()).status, 1, 'no gateway is known to run');
  assert.equal((await r.ask()).status, 424);
  fs.mkdirSync(r.env.KEYSMITH_DATA, { recursive: true });
  fs.writeFileSync(path.join(r.env.KEYSMITH_DATA, 'keysmith.pid'), JSON.stringify({ pid: process.pid, port: Number(new URL(r.base).port), config: r.config }));
  r.up.mode.a = 'ok';
  const x = await open();
  assert.deepEqual([x.status, x.stderr], [0, '']);
  assert.match(x.stdout, /^a is not stopped any more/);
  assert.equal((await r.ask()).status, 200);
  assert.equal((await open()).status, 1, 'nothing left to open');
});

test('CLI: open while the stop file cannot be written: the running gateway asks again, and it says whether a restart stops it', async (t) => {
  for (const gatewayWrites of [true, false]) {
    const r = await rig(t);
    r.clock.t = Date.now(); // the CLI reads the real clock
    await r.stop();
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(r.file, 'utf8')).stopped), ['a']);
    r.up.mode.a = 'ok';
    fs.mkdirSync(r.env.KEYSMITH_DATA, { recursive: true });
    fs.writeFileSync(path.join(r.env.KEYSMITH_DATA, 'keysmith.pid'), JSON.stringify({ pid: process.pid, port: Number(new URL(r.base).port), config: r.config }));
    const full = path.join(r.dir, 'full-disk.cjs');
    fs.writeFileSync(full, "const fs = require('node:fs'); const { renameSync } = fs; fs.renameSync = (from, to) => { if (to.endsWith('stopped-sources.json')) throw Object.assign(new Error('made up'), { code: 'ENOSPC' }); return renameSync(from, to); };");
    const { renameSync } = fs;
    const mocked = gatewayWrites ? null : t.mock.method(fs, 'renameSync', (from, to) => {
      if (to === r.file) throw Object.assign(new Error('made up'), { code: 'ENOSPC' });
      return renameSync(from, to);
    });
    const x = await runCli(['open', 'a'], { env: { ...r.env, NODE_OPTIONS: `--require=${full}` } });
    mocked?.mock.restore();
    const left = Object.keys(JSON.parse(fs.readFileSync(r.file, 'utf8')).stopped);
    if (gatewayWrites) {
      assert.deepEqual([x.status, x.stderr, left], [0, '', []], 'the gateway took it out of the file itself');
      assert.match(x.stdout, /^a is not stopped any more/);
    } else {
      assert.deepEqual([x.status, x.stdout, left], [1, '', ['a']]);
      assert.match(x.stderr, /the running gateway asks a again, but a restart stops it again: .*stopped-sources\.json could not be written \(ENOSPC\)/);
    }
    assert.equal((await r.ask()).status, 200);
  }
});

test('CLI: open while no new file can be made in the folder: it says what the running gateway did', async (t) => {
  for (const [gatewayWrites, closed] of [[true, false], [false, false], [true, true], [false, true]]) {
    const r = await rig(t);
    r.clock.t = Date.now(); // the CLI reads the real clock
    await r.stop();
    r.up.mode.a = 'ok';
    if (closed) fs.writeFileSync(path.join(r.dir, 'closed-sources.json'), JSON.stringify({ closed: { a: { at: new Date().toISOString() } } }));
    fs.mkdirSync(r.env.KEYSMITH_DATA, { recursive: true });
    fs.writeFileSync(path.join(r.env.KEYSMITH_DATA, 'keysmith.pid'), JSON.stringify({ pid: process.pid, port: Number(new URL(r.base).port), config: r.config }));
    const noNewFile = path.join(r.dir, 'no-new-file.cjs');
    fs.writeFileSync(noNewFile, "const fs = require('node:fs'); const { openSync } = fs; fs.openSync = (file, ...rest) => { if (String(file).endsWith('.json.lock')) throw Object.assign(new Error('made up: ' + file), { code: 'EROFS' }); return openSync(file, ...rest); };");
    const { openSync } = fs;
    const mocked = gatewayWrites ? null : t.mock.method(fs, 'openSync', (file, ...rest) => {
      if (file === `${r.file}.lock`) throw Object.assign(new Error('made up'), { code: 'EROFS' });
      return openSync(file, ...rest);
    });
    const x = await runCli(['open', 'a'], { env: { ...r.env, NODE_OPTIONS: `--require=${noNewFile}` } });
    mocked?.mock.restore();
    const name = `the gateway ${gatewayWrites ? 'can' : 'cannot'} write, ${closed ? 'closed too' : 'only stopped'}`;
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(r.file, 'utf8')).stopped), gatewayWrites ? [] : ['a'], name);
    if (closed) {
      assert.deepEqual([x.status, x.stdout], [1, ''], name);
      assert.match(x.stderr, gatewayWrites ? /the stop of a has ended/ : /the running gateway ended the stop of a, but a restart stops it again: .*stopped-sources\.json could not be written \(EROFS\)/, name);
      assert.doesNotMatch(x.stderr, /still stopped/, name);
      assert.match(x.stderr, /a is still closed: .*closed-sources\.json could not be written \(EROFS\)/, name);
      continue;
    }
    if (gatewayWrites) {
      assert.deepEqual([x.status, x.stderr], [0, ''], 'the shutoff file does not hold it: nothing is left to do');
      assert.match(x.stdout, /^a is not stopped any more/);
    } else {
      assert.deepEqual([x.status, x.stdout], [1, ''], name);
      assert.match(x.stderr, /the running gateway asks a again, but a restart stops it again: .*stopped-sources\.json could not be written \(EROFS\)/);
    }
    assert.equal((await r.ask()).status, 200, name);
  }
});

test('CLI: closed, status and doctor show a stop apart from a close; open reaches the running gateway; config set', async (t) => {
  const r = await rig(t);
  r.clock.t = Date.now(); // the CLI reads the real clock
  await r.stop();
  const run = (...args) => runCli(args, { env: r.env });
  await run('close', 'b');
  let x = await run('closed');
  assert.match(x.stdout, /^a {2}stopped after 3 failures in a row \(last status 503\), not asked before \S+Z — keysmith open a asks it again now$/m);
  assert.match(x.stdout, /^b {2}since /m);
  x = await run('status');
  assert.match(x.stdout, /^stopped : a {2}stopped after 3/m);
  assert.match(x.stdout, /^closed {2}: b/m);
  assert.match(x.stdout, /breaker : on — 100 failures open an adapter for 30 s, 3 in a row stop it for 7200 s, up to 21600 s/);
  x = await run('doctor');
  assert.match(x.stdout, /✗ a +stopped +after 3 failures in a row, not asked before \S+Z — keysmith open a/);
  assert.deepEqual([r.up.hits.a, r.up.looks.a], [3, undefined], 'doctor does not ask it either');

  r.up.mode.a = 'ok';
  x = await run('open', 'a');
  assert.deepEqual([x.status, x.stderr], [0, '']);
  assert.match(x.stdout, /^a is not stopped any more/);
  assert.equal((await r.ask()).status, 200, 'without a restart');
  assert.equal((await run('open', 'a')).status, 1, 'nothing left to open');

  fs.writeFileSync(r.file, '{');
  x = await run('doctor');
  assert.match(x.stdout, /stop file +unreadable .*stopped-sources\.json: it is not valid JSON/);
  x = await run('open', 'b');
  assert.equal(x.status, 0, 'a broken stop file does not keep the shutoff file from being changed');
  assert.match(x.stderr, /stopped-sources\.json is broken/);
  assert.equal((await run('open', 'a', '--force')).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(r.file)), { stopped: {} });

  assert.equal((await run('config', 'set', 'circuitBreaker.stopAfter', '10')).status, 0);
  assert.equal((await run('config', 'set', 'circuitBreaker.stopAfter', 'many')).status, 1);
  x = await run('config', 'set', 'circuitBreaker.stopMs', String(7 * HOUR));
  assert.equal(x.status, 1, 'above stopMaxMs: saved, it would turn the breaker off');
  assert.match(x.stderr, /stopMaxMs \(21600000\) must not be below circuitBreaker\.stopMs \(25200000\)/);
  assert.equal((await run('set', 'a', 'circuitBreaker', '{"stopAfter":5,"stopMs":60000}')).status, 0);
  const saved = JSON.parse(fs.readFileSync(r.config));
  assert.deepEqual([saved.circuitBreaker.stopAfter, saved.adapters.a.circuitBreaker], [10, { stopAfter: 5, stopMs: 60000 }]);
});
