/** routing.whenBusy "next": two requests at once go to two accounts of one CLI; the paid API answers only a failure. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { freeLegFirst, resolveWhenBusy } from '../src/leg-busy.js';
import { CLI_PROFILES } from '../src/profiles.js';
import { createServer } from '../src/server.js';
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
  say({ type: 'result', subtype: 'success', is_error: false, result: account, usage });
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

/** A gateway with `accounts` Claude Code sources and the API behind them, as docs/adapters.md writes the pool. */
async function pool(t, { whenBusy, accounts = 2, spent = [], maxConcurrent = 1 } = {}) {
  const at = fs.mkdtempSync(path.join(dir, 'pool-'));
  const ids = Array.from({ length: accounts }, (_, i) => `claude-${i + 1}`);
  for (const id of spent) fs.writeFileSync(path.join(at, `spent-${id}`), '');
  const cfg = {
    auth: { enabled: false },
    adapters: {
      ...Object.fromEntries(ids.map((id) => [id, {
        ...structuredClone(CLI_PROFILES.claude),
        bin: path.join(dir, 'claude'),
        cwd: path.join(at, `ws-${id}`),
        env: { CLAUDE_CONFIG_DIR: path.join(at, id), FAKE_DIR: at },
        models: ['m'],
        maxConcurrent,
        timeoutMs: HANG_GUARD_MS,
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
    ask: async (extra = {}) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'claude-pool', max_tokens: 50, messages: [{ role: 'user', content: 'hello' }], ...extra }),
      });
      const body = await res.json();
      return body.content ? body.content.map((c) => c.text).join('') : `${res.status} ${JSON.stringify(body)}`;
    },
    starts: () => (fs.existsSync(path.join(at, 'starts')) ? fs.readFileSync(path.join(at, 'starts'), 'utf8').trim().split('\n') : []),
    go: (id) => fs.writeFileSync(path.join(at, id ? `go-${id}` : 'go'), ''),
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

test('"next": with every account busy a request waits for the least loaded one, it does not go to the API', async (t) => {
  const p = await pool(t, { whenBusy: 'next' });
  const answers = Array.from({ length: 4 }, () => p.ask());
  await until(() => p.taken('claude-1') + p.taken('claude-2') === 4, 'four on the pool');
  assert.equal(p.taken('claude-1'), 2);
  assert.equal(apiCalls, 0);
  p.go();
  assert.deepEqual((await Promise.all(answers)).sort(), ['claude-1', 'claude-1', 'claude-2', 'claude-2']);
  assert.equal(apiCalls, 0);
});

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
  const load = Object.fromEntries(ids.map((id) => [id, 0]));
  const adapters = Object.fromEntries(ids.map((id) => [id, {
    kind: 'cli', id, models: async () => [{ id: 'm' }],
    ...(id.startsWith('api') ? { kind: 'http' } : { get slots() { return { taken: load[id], max: fields[id]?.max ?? 1 }; } }),
    complete: async function* ({ resume }) {
      load[id]++;
      try {
        await gate;
        yield { type: 'session', id: resume?.id || `s-${id}` };
        yield { type: 'delta', text: id };
        yield { type: 'done' };
      } finally { load[id]--; }
    },
  }]));
  const gateway = new Gateway({ ...cfg, adapters, routing: { whenBusy: 'next' } }, { loadProbe: () => ({ loadPerCore: 0, memoryPressure: 'normal' }) });
  const ask = async (model, extra = {}) => (await gateway.collect({ model, messages: [{ role: 'user', content: 'hello' }], ...extra })).text;
  return { gateway, load, ask, release: () => open() };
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
  assert.deepEqual(s.load, { a: 2, b: 1 });
  s.release();
  await Promise.all(held);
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

test('"next": the results of a tool call go back to the account that made it, though another is free', async (t) => {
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
    adapters: { one: account('one'), two: account('two') },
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
  const ask = async (messages) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'pool', tools, messages }) });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text).choices[0].message;
  };
  const starts = (id) => {
    const f = path.join(at, `${id}.jsonl`);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('"event":"start"')).length : 0;
  };
  const conversations = await Promise.all([1, 2].map(async (n) => {
    const history = [{ role: 'user', content: `SCENARIO=one-call #${n}` }];
    const m = await ask(history);
    assert.equal(m.tool_calls.length, 1);
    history.push(m, { role: 'tool', tool_call_id: m.tool_calls[0].id, content: `sunny ${n}` });
    return history;
  }));
  assert.deepEqual([starts('one'), starts('two')], [1, 1], 'two conversations, two accounts');
  // One after the other: when the second comes, the account of the first is free again.
  for (const [n, history] of conversations.entries()) assert.match((await ask(history)).content, new RegExp(`sunny ${n + 1}`));
  assert.deepEqual([starts('one'), starts('two')], [1, 1], 'no conversation started again on another account');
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
