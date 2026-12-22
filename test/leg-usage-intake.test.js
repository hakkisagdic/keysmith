/**
 * Three ways a run's real spend was lost before it reached the daily limit and the price (FAB-5758): Goose's
 * `total_tokens` was taken for output tokens, Goose's `total_tokens: 0` for a run that cost nothing, and the usage
 * in the body of an upstream's refusal (the gateway's 502) was dropped. No CLI, no provider: a stub CLI prints
 * Goose's stream, a stub upstream refuses with its usage.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { HttpAdapter } from '../src/http-adapter.js';
import { harnessJson } from '../src/parsers.js';
import { limitTokens, usageOfEvent } from '../src/leg-usage.js';

const KEY = 'ks_test_intake_0000000000000000000';
let dir, server, base, gateway, usageLog, upstream;

async function* lines(list) {
  for (const l of list) yield JSON.stringify(l);
}
async function all(gen) {
  const out = [];
  for await (const e of gen) out.push(e);
  return out;
}

const gooseRun = (total) => [
  { type: 'message', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Goose answer' }] } },
  { type: 'complete', total_tokens: total },
];

function stubCli(name, out) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(out.map((l) => JSON.stringify(l)).join('\n'))} + '\\n');\n`, { mode: 0o755 });
  return file;
}

/** The body an upstream refuses with: its error, and the usage of the run it spent before failing. */
const REFUSAL = { error: { message: 'upstream model crashed mid-answer' }, usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } };

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-intake-'));
  upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify(REFUSAL));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const cfg = {
    auth: { enabled: true, keys: [KEY] },
    limits: { streamHoldMs: 200, streamKeepaliveMs: 0 },
    adapters: {
      goose512: { kind: 'cli', bin: stubCli('goose512', gooseRun(512)), args: ['{prompt}'], parser: 'harness-json', models: ['m'], cwd: path.join(dir, 'ws-512') },
      goose0: { kind: 'cli', bin: stubCli('goose0', gooseRun(0)), args: ['{prompt}'], parser: 'harness-json', models: ['m'], cwd: path.join(dir, 'ws-0') },
      refuses: { kind: 'http', baseUrl: `http://127.0.0.1:${upstream.address().port}`, apiKey: false, models: ['m'] },
    },
  };
  gateway = new Gateway(cfg, { log: () => {} });
  usageLog = new UsageLog(path.join(dir, 'usage.jsonl'));
  server = createServer(gateway, cfg, { usage: usageLog, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await gateway.close();
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

async function ask(model) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  return { status: res.status, body: await res.text(), row: usageLog.tail(1)[0] };
}

test('Goose: total_tokens is a total, not output tokens — the row has no output it never reported, and the limit counts the whole total', async () => {
  const events = await all(harnessJson(lines(gooseRun(512))));
  const said = usageOfEvent(events.find((e) => e.type === 'usage'));
  assert.equal(said.output, 0, 'no output count was reported');
  assert.equal(said.input + said.output + said.unsplit, 512, 'the total stays whole');

  const { status, row } = await ask('goose512/m');
  assert.equal(status, 200);
  assert.equal(row.usage.output, 0, 'the row holds no output Goose never reported');
  assert.equal(row.usage.unsplit, 512, 'the total is kept as a total');
  assert.deepEqual(limitTokens(row), { tokens: 512, estimated: false });
});

test('Goose: total_tokens 0 is no report of a free run — the row says the counts are unknown, and the limit counts its bytes, never 0', async () => {
  const events = await all(harnessJson(lines(gooseRun(0))));
  assert.equal(events.find((e) => e.type === 'usage'), undefined, 'an agent run cannot cost 0 tokens: no usage event');

  const { status, row } = await ask('goose0/m');
  assert.equal(status, 200);
  assert.equal(row.usage, null);
  assert.match(row.usageReason, /goose0 reported no token counts/);
  const counted = limitTokens(row);
  assert.equal(counted.estimated, true);
  assert.ok(counted.tokens > 0, 'never 0');
});

test('an upstream refusal (502) keeps the usage its body reported: on the error, on the row and in the limit', async () => {
  const a = new HttpAdapter('refuses', { baseUrl: `http://127.0.0.1:${upstream.address().port}`, apiKey: false });
  const err = await all(a.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }] })).then(() => null, (e) => e);
  assert.ok(err, 'the refusal throws');
  assert.equal(err.status, 502);
  assert.deepEqual([err.usage?.input, err.usage?.output], [120, 30]);

  const { status, row } = await ask('refuses/m');
  assert.equal(status, 502);
  assert.deepEqual(row.usage, { input: 120, output: 30, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(limitTokens(row), { tokens: 150, estimated: false });
});

test('an upstream refusal whose counts cannot be read keeps the cost it named, and why there are no counts', async (t) => {
  const refusing = http.createServer((req, res) => {
    req.resume();
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: REFUSAL.error, usage: { prompt_tokens: -1, completion_tokens: -1, cost: 0.02 } }));
  });
  await new Promise((r) => refusing.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => refusing.close(r)));
  const refusal = (cfg) => {
    const a = new HttpAdapter('refuses', { baseUrl: `http://127.0.0.1:${refusing.address().port}`, apiKey: false, ...cfg });
    return all(a.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }] })).then(() => null, (e) => e);
  };
  const paid = (await refusal({ reportsCost: true })).usage;
  assert.equal(paid?.costUsd, 0.02);
  assert.ok(paid.reason, 'the counts are unknown, with the reason');
  const free = (await refusal({})).usage;
  assert.ok(free?.reason);
  assert.equal(free.costUsd, undefined, 'a source that is not trusted with its cost names none');
});

test('every wire keeps the cost its source names, and a UHP refusal of the tools field keeps why its counts are missing', async (t) => {
  let reply;
  const source = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': reply.json ? 'application/json' : 'text/event-stream' });
    res.end(reply.json ? JSON.stringify(reply.json) : reply.events.map((d) => `data: ${JSON.stringify(d)}\n\n`).join(''));
  });
  await new Promise((r) => source.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => source.close(r)));
  const run = async (wire, answer, tools) => {
    reply = answer;
    const a = new HttpAdapter('named', { wire, baseUrl: `http://127.0.0.1:${source.address().port}/v1`, apiKey: false, reportsCost: true });
    const seen = [];
    try {
      for await (const e of a.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }], ...(tools ? { tools } : {}) })) seen.push(e);
    } catch (e) {
      return e.usage;
    }
    return usageOfEvent(seen.findLast((e) => e.type === 'usage' || e.type === 'usage_unknown'));
  };
  const usage = { input_tokens: 6, output_tokens: 2, cost: 0.02 };
  const response = { id: 'r1', status: 'completed', output: [], usage };
  for (const [name, wire, answer] of [
    ['a UHP stream', 'uhp', { events: [{ type: 'response.completed', response }] }],
    ['a UHP body', 'uhp', { json: response }],
    ['a failed UHP stream', 'uhp', { events: [{ type: 'response.failed', response: { ...response, status: 'failed', error: { message: 'FAKE' } } }] }],
    ['an Anthropic stream', 'anthropic', { events: [{ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage }, { type: 'message_stop' }] }],
  ]) {
    const said = await run(wire, answer);
    assert.deepEqual([said?.input, said?.output, said?.costUsd], [6, 2, 0.02], name);
  }
  const ignored = { id: 'r1', metadata: { ignored_fields: ['tools'] }, usage: { input_tokens: -1, output_tokens: -1, cost: 0.02 } };
  const tools = [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }];
  for (const answer of [{ events: [{ type: 'response.created', response: ignored }] }, { json: ignored }]) {
    const said = await run('uhp', answer, tools);
    assert.equal(said?.costUsd, 0.02);
    assert.ok(said.reason);
  }
});

/** A gateway of its own with one metered source that reports only a total, `total` tokens a run. */
async function meteredOnTotal(t, { adapter, spend, usdPerMonth }) {
  const home = fs.mkdtempSync(path.join(dir, 'spend-'));
  const pricing = { 'paid/m': { input: 100, output: 1000 } }; // USD per 1M tokens: 512 tokens are at most 0.512 USD
  const cfg = {
    auth: { enabled: true, keys: [{ key: KEY, ...(usdPerMonth ? { usdPerMonth } : {}) }] },
    limits: { streamHoldMs: 200, streamKeepaliveMs: 0, ...(spend ? { spend } : {}) },
    adapters: { paid: { ...adapter, costBasis: 'metered', models: ['m'] } },
    pricing,
  };
  const file = path.join(home, 'usage.jsonl');
  const usage = new UsageLog(file, { pricing });
  const gw = new Gateway(cfg, { log: () => {} });
  const srv = createServer(gw, cfg, { usage, log: () => {} });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await gw.close();
    await new Promise((r) => srv.close(r));
  });
  const send = async () => {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'paid/m', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await res.text();
    return res.status;
  };
  return { send, usage, reread: () => new UsageLog(file, { pricing }) };
}

const goosePaid = () => ({ kind: 'cli', bin: stubCli('goose-paid', gooseRun(512)), args: ['{prompt}'], parser: 'harness-json', cwd: path.join(dir, 'ws-paid') });

test('a metered source that reports only a total reaches its monthly spend cap: the total counts at the dearer rate, the report leaves it unpriced', async (t) => {
  const { send, usage, reread } = await meteredOnTotal(t, { adapter: goosePaid(), spend: { paid: 0.5 } });
  assert.equal(await send(), 200);
  const { cost } = usage.tail(1)[0];
  assert.deepEqual([cost.usd, cost.basis, cost.limitUsd], [null, 'unpriced', 0.512]);
  assert.equal(await send(), 402, 'the cap of 0.5 USD is reached');
  assert.equal(reread().checkSpendCap({ paid: 0.5 }, { id: 'paid' })?.spent, 0.512, 'read back from the log after a restart');
});

test("a metered source that reports only a total reaches the key's monthly budget, over HTTP as well", async (t) => {
  const answers = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { total_tokens: 512 } }));
  });
  await new Promise((r) => answers.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => answers.close(r)));
  for (const adapter of [goosePaid(), { kind: 'http', baseUrl: `http://127.0.0.1:${answers.address().port}`, apiKey: false }]) {
    const { send } = await meteredOnTotal(t, { adapter, usdPerMonth: 0.5 });
    assert.deepEqual([await send(), await send()], [200, 402], adapter.kind);
  }
});

test('counts a provider sends as text are the numbers they say, on every wire: never joined into a larger one', async (t) => {
  const said = { openai: { prompt_tokens: '100', completion_tokens: 5, prompt_tokens_details: { cached_tokens: '40' } }, uhp: { input_tokens: '100', output_tokens: 5, cache_read_input_tokens: '40', cache_creation_input_tokens: 0 }, anthropic: { input_tokens: '100', output_tokens: 5, cache_read_input_tokens: '40', cache_creation_input_tokens: 0 } };
  const body = {
    openai: (usage) => ({ choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage }),
    uhp: (usage) => ({ id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }], usage }),
    anthropic: (usage) => ({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage }),
  };
  let answer;
  const source = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  await new Promise((r) => source.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { source.closeAllConnections(); source.close(r); }));
  for (const [wire, input] of [['openai', 100], ['uhp', 140], ['anthropic', 140]]) {
    answer = body[wire](said[wire]);
    const a = new HttpAdapter('texty', { wire, baseUrl: `http://127.0.0.1:${source.address().port}`, apiKey: false });
    const events = await all(a.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }] }));
    const usage = usageOfEvent(events.find((e) => e.type === 'usage'));
    assert.deepEqual([usage?.input, usage?.output, usage?.cacheRead], [input, 5, 40], wire);
  }
});
