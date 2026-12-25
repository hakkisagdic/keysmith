/** routing.whenBusy "next": two requests at once go to two accounts of one CLI; the paid API answers only a failure. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { freeLegFirst, legLoad, resolveWhenBusy } from '../src/leg-busy.js';
import { CLI_PROFILES } from '../src/profiles.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { Semaphore, firstSlot } from '../src/util.js';
import { HANG_GUARD_MS, runCli } from './run-cli.js';

const BRIDGE_STUB = fileURLToPath(new URL('./stubs/cli-bridge.mjs', import.meta.url));
let dir;
let api;
let apiCalls = 0;

/** Claude Code as far as a text answer goes: notes the account it runs on, waits for `go` (or `go-<account>`), then answers or says its limit is spent. */
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const account = path.basename(process.env.CLAUDE_CONFIG_DIR), dir = process.env.FAKE_DIR;
fs.appendFileSync(path.join(dir, 'starts'), account + '\\n');
const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
const usage = { input_tokens: 3, output_tokens: 1 };
const poll = setInterval(() => {
  if (!fs.existsSync(path.join(dir, 'go')) && !fs.existsSync(path.join(dir, 'go-' + account))) return;
  clearInterval(poll);
  if (fs.existsSync(path.join(dir, 'spent-' + account))) {
    say({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit \\u00b7 resets 3am", usage });
    process.exit(1);
  }
  say({ type: 'assistant', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: account }], usage } });
  say({ type: 'result', subtype: 'success', is_error: false, result: account, session_id: 'sess-' + account, usage });
}, 10);
`;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ksbusy-'));
  fs.writeFileSync(path.join(dir, 'claude'), FAKE, { mode: 0o755 });
  api = http.createServer((req, res) => {
    apiCalls++;
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id: 'msg_api', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'api' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } }));
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
});
after(async () => {
  await new Promise((r) => api.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

const until = async (ok, what) => {
  const end = Date.now() + HANG_GUARD_MS;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`never happened: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** What `promise` gives, or a failure that says what never came. */
const settled = async (promise, what) => {
  let done = false;
  const end = () => { done = true; };
  promise.then(end, end);
  await until(() => done, what);
  return promise;
};

/** A gateway with `accounts` Claude Code sources and the API behind them, as docs/adapters.md writes the pool. `fields` are each account's. */
async function pool(t, { whenBusy, accounts = 2, spent = [], maxConcurrent = 1, paused = [], fields = {}, circuitBreaker = null } = {}) {
  const at = fs.mkdtempSync(path.join(dir, 'pool-'));
  const ids = Array.from({ length: accounts }, (_, i) => `claude-${i + 1}`);
  const pause = (id) => fs.writeFileSync(path.join(at, `pause-${id}`), '');
  for (const id of spent) fs.writeFileSync(path.join(at, `spent-${id}`), '');
  for (const id of paused) pause(id);
  const cfg = {
    auth: { enabled: false },
    ...(circuitBreaker ? { circuitBreaker } : {}),
    adapters: {
      ...Object.fromEntries(ids.map((id) => [id, {
        ...structuredClone(CLI_PROFILES.claude),
        bin: path.join(dir, 'claude'),
        cwd: path.join(at, `ws-${id}`),
        env: { CLAUDE_CONFIG_DIR: path.join(at, id), FAKE_DIR: at },
        models: ['m'],
        maxConcurrent,
        timeoutMs: HANG_GUARD_MS,
        pauseFile: path.join(at, `pause-${id}`),
        ...fields,
      }])),
      'claude-api': { kind: 'http', wire: 'anthropic', baseUrl: `http://127.0.0.1:${api.address().port}/v1`, apiKey: false, models: ['m'] },
    },
    aliases: { 'claude-pool': [...ids.map((id) => `${id}/m`), 'claude-api/m'] },
    aliasPolicy: { 'claude-pool': { allowExplicitOnly: true } },
    ...(whenBusy ? { routing: { whenBusy } } : {}),
  };
  const gateway = new Gateway(cfg, { log: () => {}, loadProbe: () => ({ loadPerCore: 0, memoryPressure: 'normal' }) });
  const server = createServer(gateway, cfg, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    fs.writeFileSync(path.join(at, 'go'), '');
    await gateway.close();
    await new Promise((r) => server.close(r));
  });
  apiCalls = 0;
  return {
    gateway,
    ask: async (extra = {}, signal = undefined) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
        method: 'POST',
        signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-pool', max_tokens: 50, messages: [{ role: 'user', content: 'hello' }], ...extra }),
      });
      const body = await res.json();
      return body.content ? body.content.map((c) => c.text).join('') : `${res.status} ${JSON.stringify(body)}`;
    },
    starts: () => (fs.existsSync(path.join(at, 'starts')) ? fs.readFileSync(path.join(at, 'starts'), 'utf8').trim().split('\n') : []),
    go: (id) => fs.writeFileSync(path.join(at, id ? `go-${id}` : 'go'), ''),
    hold: (id) => fs.rmSync(path.join(at, `go-${id}`)),
    pause,
    taken: (id) => gateway.adapters.get(id).slots.taken,
  };
}

test('by default, and with "wait", a second request waits for the first account', async (t) => {
  for (const whenBusy of [undefined, 'wait']) {
    const p = await pool(t, { whenBusy });
    const answers = [p.ask(), p.ask()];
    await until(() => p.taken('claude-1') === 2 && p.starts().length === 1, 'both on claude-1');
    assert.equal(p.taken('claude-2'), 0);
    p.go();
    assert.deepEqual(await Promise.all(answers), ['claude-1', 'claude-1']);
    assert.equal(apiCalls, 0);
  }
});

test('"next": two requests at once run on two accounts at the same time', async (t) => {
  const p = await pool(t, { whenBusy: 'next' });
  const answers = [p.ask(), p.ask()];
  await until(() => p.starts().length === 2, 'two runs at once');
  assert.deepEqual(p.starts().sort(), ['claude-1', 'claude-2']);
  p.go();
  assert.deepEqual((await Promise.all(answers)).sort(), ['claude-1', 'claude-2']);
  assert.equal(apiCalls, 0);
  assert.equal(await p.ask(), 'claude-1', 'with both free the declared order holds');
});

test('"next": with every account busy a request waits, it does not go to the API', async (t) => {
  const p = await pool(t, { whenBusy: 'next' });
  const answers = Array.from({ length: 4 }, () => p.ask());
  await until(() => p.starts().length === 2 && p.taken('claude-1') === 3 && p.taken('claude-2') === 3, 'two that run, two in both lines');
  assert.equal(apiCalls, 0);
  p.go();
  assert.deepEqual((await Promise.all(answers)).sort(), ['claude-1', 'claude-1', 'claude-2', 'claude-2']);
  assert.equal(apiCalls, 0);
});

test('"next": a request that found every account busy runs on the one that is free first', async (t) => {
  const p = await pool(t, { whenBusy: 'next' });
  const answers = [p.ask(), p.ask()];
  await until(() => p.starts().length === 2, 'two runs at once');
  answers.push(p.ask());
  await until(() => p.taken('claude-1') === 2, 'the third waits');
  p.go('claude-2');
  assert.equal(await answers[2], 'claude-2', 'claude-1 is still at work');
  assert.deepEqual([p.taken('claude-1'), p.taken('claude-2')], [1, 0], 'and it left the line of claude-1');
  p.go();
  assert.deepEqual((await Promise.all(answers)).sort(), ['claude-1', 'claude-2', 'claude-2']);
  assert.equal(apiCalls, 0);
});

test('"next": a client that leaves while every account is busy leaves every line, and one that waits when keysmith stops is told so', async (t) => {
  const p = await pool(t, { whenBusy: 'next' });
  const answers = [p.ask(), p.ask()];
  await until(() => p.starts().length === 2, 'two runs at once');
  const gone = new AbortController();
  const left = p.ask({}, gone.signal).catch((e) => e.name);
  await until(() => p.taken('claude-1') === 2 && p.taken('claude-2') === 2, 'the third waits');
  gone.abort();
  assert.equal(await left, 'AbortError');
  await until(() => p.taken('claude-1') === 1 && p.taken('claude-2') === 1, 'nobody in line, with both still at work');
  const late = p.ask();
  await until(() => p.taken('claude-1') === 2, 'the fourth waits');
  await p.gateway.close();
  assert.match(await late, /^503 .*keysmith is stopping/);
  p.go();
  assert.deepEqual((await Promise.all(answers)).sort(), ['claude-1', 'claude-2'], 'what runs is not cut off');
  assert.deepEqual([p.taken('claude-1'), p.taken('claude-2'), p.starts().length, apiCalls], [0, 0, 2, 0]);
});

test('"next": the slot of an account that is passed by is free again before the next one is asked', async (t) => {
  const p = await pool(t, { whenBusy: 'next', paused: ['claude-1'] });
  const answers = [p.ask(), p.ask()];
  await until(() => p.taken('claude-2') === 2, 'both on claude-2');
  assert.equal(p.taken('claude-1'), 0);
  p.go();
  assert.deepEqual(await Promise.all(answers), ['claude-2', 'claude-2']);
  assert.deepEqual([p.taken('claude-1'), p.taken('claude-2')], [0, 0]);
});

const tool = (name) => ({ name, input_schema: { type: 'object', properties: {} } });

for (const [what, fields, extra] of [
  ['a server tool', {}, { tools: [{ type: 'web_search_20250305', name: 'web_search' }] }],
  ['tools, with toolMode off', { toolMode: 'off' }, { tools: [tool('one')] }],
  ['more tools than maxTools', { maxTools: 1 }, { tools: [tool('one'), tool('two')] }],
  ['a call that has to be made, with toolMode mcp', { toolMode: 'mcp' }, { tools: [tool('one')], tool_choice: { type: 'any' } }],
]) {
  test(`"next": a request no account can take waits for none of them: ${what}`, async (t) => {
    const p = await pool(t, { whenBusy: 'next', fields });
    const answers = [p.ask(), p.ask()];
    await until(() => p.starts().length === 2, 'two runs at once');
    assert.equal(await settled(p.ask(extra), 'the answer of the API'), 'api');
    assert.deepEqual([p.taken('claude-1'), p.taken('claude-2'), p.starts().length, apiCalls], [1, 1, 2, 1], 'with both accounts still at work');
    p.go();
    assert.deepEqual((await Promise.all(answers)).sort(), ['claude-1', 'claude-2']);
  });
}

for (const [what, shut] of [
  ['paused', (p, id) => p.pause(id)],
  ['shut by the circuit breaker', (p, id) => p.gateway.breakers.recordFailure(id, { status: 503 })],
]) {
  test(`"next": a request waits for no account that is ${what}`, async (t) => {
    const p = await pool(t, { whenBusy: 'next', circuitBreaker: { enabled: true, failureThreshold: 1, cooldownMs: 3_600_000 } });
    const answers = [p.ask(), p.ask()];
    await until(() => p.starts().length === 2, 'two runs at once');
    shut(p, 'claude-1');
    const third = p.ask();
    await until(() => p.taken('claude-2') === 2, 'the third waits for the other account');
    assert.equal(p.taken('claude-1'), 1, 'and only for that one');
    shut(p, 'claude-2');
    assert.equal(await settled(p.ask(), 'the answer of the API'), 'api');
    assert.deepEqual([p.taken('claude-1'), p.taken('claude-2'), p.starts().length, apiCalls], [1, 2, 2, 1], 'with both accounts still at work');
    p.go();
    await Promise.all([...answers, third]);
  });
}

for (const [what, fields, extra, account] of [
  ['one its CLI does not keep binds a request to no account', {}, {}, 'claude-2'],
  ['one its CLI keeps is waited for', { persistSessions: true }, {}, 'claude-1'],
  ['a request with tools resumes none, so it waits for none', { persistSessions: true }, { tools: [tool('one')], tool_choice: { type: 'none' } }, 'claude-2'],
]) {
  test(`"next", x-keysmith-session: ${what}`, async (t) => {
    const p = await pool(t, { whenBusy: 'next', fields });
    p.go('claude-1');
    assert.equal(await p.ask({ session: 'S' }), 'claude-1');
    p.hold('claude-1');
    const busy = p.ask();
    await until(() => p.starts().length === 2, 'claude-1 at work again');
    assert.equal(p.starts()[1], 'claude-1');
    const second = p.ask({ session: 'S', ...extra });
    await until(() => p.taken(account) === (account === 'claude-1' ? 2 : 1), `the second turn on ${account}`);
    p.go();
    assert.deepEqual(await Promise.all([busy, second]), ['claude-1', account]);
    assert.equal(apiCalls, 0);
  });
}

test('"next": an account whose limit is spent hands over to the next account, and the API answers only when none is left', async (t) => {
  const one = await pool(t, { whenBusy: 'next', spent: ['claude-1'] });
  one.go();
  assert.equal(await one.ask(), 'claude-2');
  assert.deepEqual(one.starts(), ['claude-1', 'claude-2']);
  assert.equal(apiCalls, 0);

  const all = await pool(t, { whenBusy: 'next', spent: ['claude-1', 'claude-2'] });
  all.go();
  assert.equal(await all.ask(), 'api');
  assert.deepEqual(all.starts(), ['claude-1', 'claude-2']);
  assert.equal(apiCalls, 1);
});

test('"next": a request that fails over goes to the account that is free then', async (t) => {
  const p = await pool(t, { whenBusy: 'next', accounts: 3, spent: ['claude-1'] });
  // claude-1 and claude-2 are asked; when claude-1 refuses, claude-3 is free and claude-2 is not.
  const answers = [p.ask(), p.ask()];
  await until(() => p.starts().length === 2, 'two runs at once');
  p.go('claude-1');
  await until(() => p.starts().length === 3, 'the next account');
  assert.equal(p.starts()[2], 'claude-3');
  p.go();
  assert.deepEqual((await Promise.all(answers)).sort(), ['claude-2', 'claude-3']);
  assert.equal(apiCalls, 0);
});

/* ---------------------------------------------------- what stays where it is: adapters without a process */

/** A gateway over stub sources: each answers with its id once `release()` is called. */
function stubs(ids, cfg = {}, fields = {}) {
  let open;
  const gate = new Promise((r) => (open = r));
  const slots = Object.fromEntries(ids.map((id) => [id, new Semaphore(fields[id]?.max ?? 1)]));
  const load = Object.defineProperties({}, Object.fromEntries(ids.map((id) => [id, { enumerable: true, get: () => slots[id].taken }])));
  const adapters = Object.fromEntries(ids.map((id) => [id, {
    kind: 'cli', id, models: async () => [{ id: 'm' }],
    ...(id.startsWith('api') ? { kind: 'http' } : { slots: slots[id] }),
    complete: async function* ({ resume, signal }) {
      const release = await slots[id].acquire(signal);
      try {
        await gate;
        yield { type: 'session', id: resume?.id || `s-${id}` };
        yield { type: 'delta', text: id };
        yield { type: 'done' };
      } finally { release(); }
    },
  }]));
  const gateway = new Gateway({ ...cfg, adapters, routing: { whenBusy: 'next' } }, { loadProbe: () => ({ loadPerCore: 0, memoryPressure: 'normal' }) });
  const ask = async (model, extra = {}) => (await gateway.collect({ model, messages: [{ role: 'user', content: 'hello' }], ...extra })).text;
  return { gateway, slots, load, ask, release: () => open() };
}

test('"next" never changes the model, the tier or a request that names its source', async () => {
  const s = stubs(['a', 'b'], { aliases: { mixed: ['a/m', 'b/other'], same: ['a/m', 'b/m'] } });
  const held = [s.ask('a/m'), s.ask('a/m'), s.ask('mixed')];
  await until(() => s.load.a === 3, 'three on a');
  held.push(s.ask('same'));
  await until(() => s.load.b === 1, 'one on b');
  s.release();
  assert.deepEqual(await Promise.all(held), ['a', 'a', 'a', 'b']);
});

test('"next" leaves a leg that names no model where it is: two CLIs\' defaults are not one model', async () => {
  const s = stubs(['a', 'b'], { aliases: { bare: ['a', 'b'] } });
  const held = [s.ask('bare'), s.ask('bare')];
  await until(() => s.load.a + s.load.b === 2, 'both asked');
  s.release();
  assert.deepEqual(await Promise.all(held), ['a', 'a']);
});

test('"next" fills the slots of an account before it moves on', async () => {
  const s = stubs(['a', 'b'], { aliases: { pool: ['a/m', 'b/m'] } }, { a: { max: 2 } });
  const held = [s.ask('pool'), s.ask('pool'), s.ask('pool')];
  await until(() => s.load.a + s.load.b === 3, 'three asked');
  assert.deepEqual([s.load.a, s.load.b], [2, 1]);
  s.release();
  await Promise.all(held);
});

test('"next": the line is fair: who came first is first, whether it asked for the pool or for one account', async () => {
  const s = stubs(['a', 'b'], { aliases: { pool: ['a/m', 'b/m'] } });
  const [endA, endB] = await Promise.all([s.slots.a.acquire(), s.slots.b.acquire()]);
  const order = [];
  s.release();
  const held = [['pool', '1'], ['b/m', '2'], ['pool', '3']].map(async ([model, n], i) => {
    await until(() => s.load.b === 1 + i, `${i} in line before it`);
    order.push(`${n}:${await s.ask(model)}`);
  });
  await until(() => s.load.b === 4 && s.load.a === 3, 'three in line');
  endB();
  await Promise.all(held);
  assert.deepEqual(order, ['1:b', '2:b', '3:b']);
  endA();
  assert.deepEqual({ ...s.load }, { a: 0, b: 0 });
});

for (const [what, refuse] of [
  ['held back by the credit guard', ({ gateway }) => {
    for (const id of ['a', 'b']) gateway.adapters.get(id).creditGuard = { kind: 'kiro', threshold: 0.9 };
    gateway.creditGuard = { check: async () => ({ ok: false, ratio: 1, threshold: 0.9, detail: 'a made-up reading' }) };
  }],
  ['over its spend cap', ({ gateway }) => {
    const over = { usd: 1, since: '2026-01-01', until: '2026-02-01' };
    gateway.cfg.limits = { spend: { a: over, b: over } };
    gateway.usage = new UsageLog(path.join(fs.mkdtempSync(path.join(dir, 'usage-')), 'usage.jsonl'));
  }],
]) {
  test(`"next": a request waits for no account that is ${what}`, async () => {
    const s = stubs(['a', 'b', 'api'], { aliases: { pool: ['a/m', 'b/m', 'api/m'] } });
    refuse(s);
    const ends = await Promise.all([s.slots.a.acquire(), s.slots.b.acquire()]);
    s.release();
    assert.equal(await settled(s.ask('pool'), 'the answer of the API'), 'api');
    assert.deepEqual([s.load.a, s.load.b], [1, 1], 'with both accounts still at work');
    for (const end of ends) end();
  });
}

test('firstSlot: one slot, one owner, and no line kept', async () => {
  const [a, b] = [new Semaphore(1), new Semaphore(1)];
  const owner = () => new AbortController();
  const x = owner();
  assert.equal(await firstSlot([a, b], x.signal), 0);
  const endB = await b.acquire();
  const [y, z] = [owner(), owner()];
  const [first, second] = [firstSlot([a, b], y.signal), firstSlot([a, b], z.signal)];
  const plain = a.acquire();
  // One end: the first in line has the slot at once, so nobody finds it free in between, and stands in no other line.
  a.drop(x.signal);
  assert.deepEqual([a.active, a.taken, b.taken], [1, 3, 2]);
  assert.equal(await first, 0);
  y.abort();
  assert.equal(a.active, 1, 'a slot that is its own is given back by drop or by who took it, not by the abort');
  z.abort();
  assert.equal(await second, -1);
  assert.deepEqual([a.taken, b.taken], [2, 1]);
  const endA = await a.acquire(y.signal);
  a.drop(y.signal);
  assert.equal(a.active, 1, 'taken by its owner: nothing left to give back');
  endA();
  assert.equal(a.active, 1, 'the plain waiter has it, from that moment on');
  (await plain)();
  endB();
  const stop = AbortSignal.abort();
  assert.equal(await firstSlot([a, b], owner().signal, stop), 0, 'a free slot is given');
  assert.equal(await firstSlot([a], owner().signal, stop), -1, 'nobody waits after the stop');
  assert.deepEqual([a.taken, b.taken], [1, 0]);
});

test('"next": a virtual model tier is such a pool too', async () => {
  const s = stubs(['cls', 'a', 'b', 'api'], {
    virtualModels: { 'auto/x': { classifier: 'cls/m', tiers: { simple: ['a/m', 'b/m', 'api/m'], medium: ['api/m'], complex: ['api/m'] }, rules: [{ name: 'all', label: 'simple', maxChars: 1000 }] } },
  });
  const held = [s.ask('auto/x'), s.ask('auto/x')];
  await until(() => s.load.a + s.load.b === 2, 'two asked');
  assert.deepEqual([s.load.a, s.load.b], [1, 1]);
  s.release();
  assert.deepEqual((await Promise.all(held)).sort(), ['a', 'b']);
});

test('freeLegFirst: the holder goes first even when it is busy, and only inside the pool', () => {
  const load = { a: 1, b: 0, c: 2, z: 0 };
  const order = (first, from = 0) => {
    const chain = ['a', 'b', 'c', 'z'];
    freeLegFirst(chain, from, { poolOf: (l) => (l === 'z' ? null : 'p'), loadOf: (l) => load[l], first });
    return chain.join('');
  };
  assert.equal(order(null), 'bacz');
  assert.equal(order('c'), 'cabz');
  assert.equal(order('z'), 'bacz');
  assert.equal(order(null, 2), 'abcz');
  assert.equal(order(null, 3), 'abcz');
});

test('legLoad: a free slot is a free slot, unless a tool result will come back for it', () => {
  assert.equal(legLoad({ taken: 0, max: 1 }), 0);
  assert.equal(legLoad({ taken: 1, max: 2 }), 0);
  assert.equal(legLoad({ taken: 3, max: 2, awaited: 5 }), 1.5);
  assert.equal(legLoad({ taken: 0, max: 2, awaited: 1 }), 0, 'one stays for it');
  const [one, two] = [1, 2].map((awaited) => legLoad({ taken: 0, max: 1, awaited }));
  assert.ok(0 < one && one < two && two < 1);
});

/** Two Claude Code sources over the MCP bridge (the real one, with a stub CLI) as one model, and a third outside it that answers in text and keeps its sessions. */
async function bridgePool(t) {
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'ksbb-'));
  t.after(() => fs.rmSync(at, { recursive: true, force: true }));
  const p = CLI_PROFILES.claude;
  const account = (id) => ({
    ...structuredClone(p),
    bin: BRIDGE_STUB,
    cwd: path.join(at, id),
    toolMode: 'mcp',
    bridge: { ...p.bridge, readyTimeoutMs: HANG_GUARD_MS, toolResultTimeoutMs: HANG_GUARD_MS },
    env: { STUB_CLI: 'claude', CLI_BRIDGE_LOG: path.join(at, `${id}.jsonl`), HOME: at },
    timeoutMs: HANG_GUARD_MS,
    versionProbeTimeoutMs: HANG_GUARD_MS,
    models: ['m'],
  });
  const cfg = {
    limits: { bridge: { socket: path.join(at, 'b.sock'), maxSessions: 2, maxSessionsPerKey: 2 } },
    adapters: { one: account('one'), two: account('two'), other: { ...account('other'), toolMode: 'off', persistSessions: true } },
    aliases: { pool: ['one/m', 'two/m'] },
    aliasPolicy: { pool: { allowExplicitOnly: true } },
    routing: { whenBusy: 'next' },
  };
  const gateway = new Gateway(cfg, { log: () => {}, loadProbe: () => ({ loadPerCore: 0, memoryPressure: 'normal' }) });
  const server = createServer(gateway, { ...cfg, auth: { enabled: false } }, { log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await gateway.close();
    await new Promise((r) => server.close(r));
  });
  const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }];
  const ask = async (messages, signal = undefined, extra = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'pool', tools, messages, ...extra }) });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).choices[0].message;
  };
  const starts = (id) => {
    const f = path.join(at, `${id}.jsonl`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('"event":"start"')).length : 0;
  };
  /** A conversation up to the call its model makes, with that call's result as its last message. */
  const upToCall = async (n, scenario = 'one-call') => {
    const history = [{ role: 'user', content: `SCENARIO=${scenario} #${n}` }];
    const m = await ask(history);
    assert.equal(m.tool_calls.length, 1);
    history.push(m, { role: 'tool', tool_call_id: m.tool_calls[0].id, content: `sunny ${n}` });
    return history;
  };
  return { gateway, ask, upToCall, starts };
}

test('"next": the results of a tool call go back to the account that made it, though another is free', async (t) => {
  const { ask, upToCall, starts } = await bridgePool(t);
  const conversations = await Promise.all([1, 2].map((n) => upToCall(n)));
  assert.deepEqual([starts('one'), starts('two')], [1, 1], 'two conversations, two accounts');
  // One after the other: when the second comes, the account of the first is free again.
  for (const [n, history] of conversations.entries()) assert.match((await ask(history)).content, new RegExp(`sunny ${n + 1}`));
  assert.deepEqual([starts('one'), starts('two')], [1, 1], 'no conversation started again on another account');
});

test('"next": the results of a tool call go back to their account also when the same x-keysmith-session had a text turn elsewhere', async (t) => {
  const { gateway, ask, upToCall, starts } = await bridgePool(t);
  const [first, second] = [await upToCall(1), await upToCall(2)];
  assert.deepEqual([starts('one'), starts('two')], [1, 1], 'two conversations, two accounts');
  await ask([{ role: 'user', content: 'hello' }], undefined, { model: 'other/m', tools: undefined, session: 'S' });
  assert.deepEqual([...gateway.sessions.values()].map((s) => s.target), ['other/m']);
  assert.match((await ask(first)).content, /sunny 1/, 'account one is free again');
  assert.match((await ask(second, undefined, { session: 'S' })).content, /sunny 2/);
  assert.deepEqual([starts('one'), starts('two')], [1, 1], 'no conversation started again on another account');
});

test('"next": a new conversation leaves the account that waits for a tool result to that result', async (t) => {
  const { gateway, ask, upToCall, starts } = await bridgePool(t);
  const first = await upToCall(1);
  assert.deepEqual([starts('one'), gateway.adapters.get('one').slots.taken], [1, 0], 'its session waits, and holds no slot');
  const second = await upToCall(2, 'hang-after-call');
  assert.deepEqual([starts('one'), starts('two')], [1, 1]);
  const gone = new AbortController();
  const hangs = ask(second, gone.signal).catch((e) => e.name);
  await until(() => gateway.adapters.get('two').slots.taken === 1, 'the second at work');
  assert.match((await ask(first)).content, /sunny 1/, 'answered while the second conversation is at work');
  gone.abort();
  assert.equal(await hangs, 'AbortError');
});

test('a value that is neither is the default, named by doctor and refused by config set', async (t) => {
  assert.deepEqual(resolveWhenBusy({}), { whenBusy: 'wait', error: null });
  assert.equal(resolveWhenBusy({ routing: { whenBusy: 'spill' } }).whenBusy, 'wait');
  const at = fs.mkdtempSync(path.join(os.tmpdir(), 'ksbc-'));
  t.after(() => fs.rmSync(at, { recursive: true, force: true }));
  const file = path.join(at, 'config.json');
  const write = (routing) => fs.writeFileSync(file, JSON.stringify({ auth: { enabled: false }, adapters: {}, routing }), { mode: 0o600 });
  const env = { PATH: process.env.PATH, HOME: at, KEYSMITH_CONFIG: file, KEYSMITH_DATA: at };
  write({});
  assert.match((await runCli(['config', 'set', 'routing.whenBusy', 'spill'], { env })).stderr, /routing\.whenBusy takes wait \| next/);
  assert.equal((await runCli(['config', 'set', 'routing.whenBusy', 'next'], { env })).status, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).routing.whenBusy, 'next');
  write({ whenBusy: 'spill' });
  assert.match((await runCli(['doctor'], { env })).stdout, /config error.*routing\.whenBusy must be "wait" or "next"/);
});
