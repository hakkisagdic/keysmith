/**
 * Every leg a request asked is in its row once, under its own source, and counts there alone (FAB-5758). C1 to C32 are
 * the case numbers of the contract's design. A fails first, B is the next leg; every source bills 1000 in and 500 out
 * per million. Fake upstreams and a fake CLI behind a real gateway and server. Each request is read three times: its
 * row, the running counters, and the counters of a gateway started on the same file.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { LlmError } from '../src/util.js';

const KEY = 'ks_FAKE_leg_usage_gateway';
const NOW = Date.parse('2026-10-15T12:00:00Z');
const IDS = ['a', 'b', 'c', 'cli'];
const PRICING = Object.fromEntries(IDS.map((id) => [`${id}/*`, { input: 1000, output: 500 }]));
let dir, upstream, bin, env;
let acts = {}; // what each source does: one act, or a list with one act per call
let hits = [];

/** The frames of an answer: `text`, then `usage` as the provider names it, then an end, an error (`fails`) or a cut. */
function frames(wire, { text, usage, fails }) {
  const uhp = wire === 'responses';
  const fake = { message: 'FAKE failure' };
  const end = { id: 'r1', status: fails ? 'failed' : 'completed', ...(fails ? { error: fake } : {}), ...(usage ? { usage } : {}) };
  const out = uhp
    ? [{ type: 'response.created', response: { id: 'r1', status: 'in_progress' } }, text && { type: 'response.output_text.delta', delta: text }, { type: `response.${end.status}`, response: end }]
    : [text && { choices: [{ index: 0, delta: { role: 'assistant', content: text } }] }, usage && { choices: [], usage }, fails ? { error: fake } : { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }];
  return out.filter(Boolean).map((d) => `data: ${JSON.stringify(d)}\n\n`);
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-leg-gateway-'));
  env = { KEYSMITH_DATA: process.env.KEYSMITH_DATA, FAKE_KEY_A: process.env.FAKE_KEY_A };
  Object.assign(process.env, { KEYSMITH_DATA: dir, FAKE_KEY_A: 'FAKE-a' });
  bin = path.join(dir, 'fake-cli.mjs');
  // Answers 'ok'; asked to DENY it is refused a tool on its first run, and with SILENT it counts nothing on the second.
  fs.writeFileSync(bin, `const p = process.argv.at(-1);
const deny = p.includes('DENY') && !p.startsWith('AGAIN');
const usage = p.includes('ZEROS') ? { input_tokens: 0, output_tokens: 0 } : p.includes('DENY') ? { input_tokens: 20, output_tokens: 5 } : { input_tokens: 6, output_tokens: 2 };
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c', status: 'SUCCESS', response: deny ? '' : 'ok', ...(p.startsWith('AGAIN') && p.includes('SILENT') ? {} : { usage }), ...(deny ? { denied_actions: [{ action: 'run' }] } : {}) } }));
`);
  upstream = http.createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    const [, id, , wire] = req.url.split('/');
    hits.push(id);
    const act = [acts[id]].flat()[Math.min(hits.filter((h) => h === id).length, [acts[id]].flat().length) - 1];
    if (act.hangs) return;
    if (act.status) return res.writeHead(act.status, { 'content-type': 'application/json' }).end('{"error":{"message":"FAKE refusal"}}');
    res.writeHead(200, { 'content-type': 'text/event-stream', ...(act.id ? { 'x-request-id': act.id } : {}) });
    const out = frames(wire, act);
    if (!act.cut) return res.end(out.join('') + 'data: [DONE]\n\n');
    res.write(out.slice(0, -1).join(''), () => setTimeout(() => res.destroy(), 20));
  });
  await once(upstream.listen(0, '127.0.0.1'), 'listening');
});

after(async () => {
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  for (const [k, v] of Object.entries(env)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A source that is played in the process, asked once: `throws` (an LlmError with what it spent on it) or `plays` its events. */
function play(adapter, { throws, plays }) {
  const fail = () => { throw Object.assign(new LlmError('FAKE refusal', { status: throws.status }), throws); };
  adapter.complete = async function* (opts) {
    if (opts.sent) opts.sent.requests++;
    if (throws) fail();
    for (const x of plays) typeof x === 'function' ? await x(opts) : yield x;
  };
  if (throws) {
    adapter.rawChat = async (body, { sent }) => {
      sent.requests++;
      fail();
    };
  }
}

/** A running gateway on `file`. `perSource`: the catalogue limits of a source; `cfg`: what else its configuration has. */
async function boot({ file = path.join(dir, `usage-${Math.random()}.jsonl`), route = ['a/m', 'b/m'], perSource = {}, key = {}, adapters = {}, ...cfg } = {}) {
  hits = [];
  const catalogue = `${file}.catalogue.json`;
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: IDS.map((id) => ({ id: `${id}-src`, reach: { keysmith: id }, limits: { tokensPerDay: 1e6, ...perSource[id] }, models: [{ id: 'm' }] })) }));
  const source = (id, more) => ({ kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${upstream.address().port}/${id}/v1`, apiKey: false, models: ['m', 'n'], timeoutMs: 300, timeoutRetries: 0, ...more });
  const config = {
    auth: { enabled: true, keys: [{ key: KEY, tokensPerDay: 1e6, ...key }] },
    pricing: PRICING,
    catalogue,
    adapters: {
      a: source('a', { wire: 'uhp', toolMode: 'uhp', apiKey: '{env:FAKE_KEY_A}' }),
      b: source('b'),
      c: source('c'),
      cli: { kind: 'cli', bin: process.execPath, args: [bin, '{prompt}'], parser: 'agy-stream-json', costBasis: 'metered', toolDenialRetry: 'AGAIN' },
      ...adapters,
    },
    aliases: { route },
    ...cfg,
  };
  const usage = new UsageLog(file, { pricing: PRICING, now: () => NOW });
  const gateway = new Gateway(config, { log: () => {}, usage, now: () => NOW });
  for (const [id, act] of Object.entries(acts)) if (act.throws || act.plays) play(gateway.adapters.get(id), act);
  const server = createServer(gateway, config, { usage, log: () => {}, now: () => NOW });
  const sockets = [];
  server.on('connection', (socket) => sockets.push(socket));
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const ask = async (url, body, signal) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body), signal });
    return { status: res.status, text: await res.text() };
  };
  const rows = () => usage.readAll();
  return { file, gateway, usage, ask, rows, sockets, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const TOOLS = [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }];
const messages = [{ role: 'user', content: 'hi' }];
const FACES = {
  chat: (stream, more) => ['/v1/chat/completions', { model: 'route', messages, stream, ...(stream ? { stream_options: { include_usage: true } } : {}), ...more }],
  messages: (stream) => ['/v1/messages', { model: 'route', max_tokens: 64, messages, stream }],
  responses: (stream) => ['/v1/responses', { model: 'route', input: 'hi', stream }],
  'chat with tools': (stream) => FACES.chat(stream, { tools: TOOLS }),
};

/** The last usage a client was told, as [input, output]. */
function told(text) {
  const bodies = text.startsWith('{') ? [text] : text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => l.slice(6));
  const u = bodies.map((b) => JSON.parse(b)).map((d) => d.usage ?? d.response?.usage).filter(Boolean).at(-1);
  return u && [u.prompt_tokens ?? u.input_tokens ?? 0, u.completion_tokens ?? u.output_tokens ?? 0];
}

const FIELDS = ['adapter', 'status', 'answered', 'retries', 'usage', 'usageReason', 'cost', 'own', 'failedLegs'];
const part = (row) => Object.fromEntries(FIELDS.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]));
const some = (o) => Object.fromEntries(Object.entries(o).filter(([, n]) => n));

/** What has counted toward the limits: the key's tokens, and tokens and spend per source. `seeded`: as a start reads the file. */
async function counted({ gateway, usage, ask }, seeded = false) {
  const { catalogue } = gateway;
  const day = (id) => (seeded ? catalogue._dayTokens(id, catalogue._st(id), NOW) : catalogue.state.get(id)?.dayTokens);
  return {
    key: JSON.parse((await ask('/v1/keysmith/usage')).text).daily[0].tokens,
    tokens: some(Object.fromEntries(IDS.map((id) => [id, day(id)]))),
    spend: some(Object.fromEntries(IDS.map((id) => [id, usage.spendFor({ adapter: id })]))),
  };
}

/** The counters must say `want` now and after a restart. 'est' is the estimate of the row's bytes. */
async function check(s, row, want, name) {
  const est = Math.ceil((row.bytesIn + row.bytesOut) / 4);
  const real = (n) => (n === 'est' ? est : n === 'est+25' ? est + 25 : n);
  const expected = { key: real(want.key), tokens: Object.fromEntries(Object.entries(want.tokens).map(([id, n]) => [id, real(n)])), spend: want.spend };
  assert.deepEqual(await counted(s), expected, `${name}: the running counters`);
  const again = await boot({ file: s.file });
  try {
    assert.deepEqual(await counted(again, true), expected, `${name}: after a restart`);
  } finally {
    await again.close();
  }
}

const SILENT = 'no token counts were reported';
const WHY = 'FAKE reason';
const c = (input, output, more) => ({ input, output, cacheRead: 0, cacheWrite: 0, ...more });
/** A cost by the price table; one with a `reason` came from incomplete counts, so it is a lower bound. */
const paid = (usd, more) => ({ usd, basis: 'metered', ...(more?.reason ? { partial: true } : {}), ...more });
const silent = (reason = SILENT) => ({ usage: c(0, 0), usageReason: reason, cost: { usd: null, basis: 'unpriced', reason } });
const A = { target: 'a/m', kind: 'http', adapter: 'a', account: 'FAKE_KEY_A', status: 502, requests: 1 };
const A25 = { ...A, usage: c(20, 5), cost: paid(0.0225) };
const B8 = { usage: c(6, 2), cost: paid(0.007) };
const ANSWERS = { text: 'ok', usage: { prompt_tokens: 6, completion_tokens: 2 } };
const FAILS = { fails: true, usage: { input_tokens: 20, output_tokens: 5 } };
const end = (adapter, status) => ({ adapter, status });
const onB = { key: 8, tokens: { b: 8 }, spend: { b: 0.007 } };
const onA = { key: 25, tokens: { a: 25 }, spend: { a: 0.0225 } };
const onBoth = { key: 33, tokens: { a: 25, b: 8 }, spend: { a: 0.0225, b: 0.007 } };

// `row`: the part of the row the contract names; `told`: the usage the client reads; `http`: the status it gets.
const CASES = {
  C1: { a: ANSWERS, b: ANSWERS, route: ['b/m'], row: { ...end('b', 'ok'), ...B8 }, ...onB, told: [6, 2] },
  'C2, C30': { a: { status: 502 }, b: ANSWERS, row: { ...end('b', 'ok'), ...B8, own: B8, failedLegs: [{ ...A, ...silent() }] }, ...onB, told: [6, 2] },
  C3: { a: FAILS, b: ANSWERS, row: { ...end('b', 'ok'), usage: c(26, 7), cost: paid(0.0295), own: B8, failedLegs: [A25] }, ...onBoth, told: [6, 2] },
  C4: {
    a: { fails: true, usage: { total_tokens: 40 } }, b: ANSWERS, told: [6, 2],
    row: { ...end('b', 'ok'), usage: c(6, 2, { unsplit: 40 }), cost: paid(0.007), own: B8, failedLegs: [{ ...A, usage: c(0, 0, { unsplit: 40 }), cost: { usd: null, basis: 'unpriced', reason: 'only a total was reported', limitUsd: 0.04 } }] },
    key: 48, tokens: { a: 40, b: 8 }, spend: { a: 0.04, b: 0.007 },
  },
  C5: {
    a: { throws: { status: 502, usage: { input: 0, output: 0, reason: WHY, costUsd: 0.02 } } }, b: ANSWERS, told: [6, 2],
    row: { ...end('b', 'ok'), usage: c(6, 2), cost: paid(0.027), own: B8, failedLegs: [{ ...A, usage: c(0, 0), usageReason: WHY, cost: paid(0.02, { reported: true }) }] },
    ...onB, spend: { a: 0.02, b: 0.007 },
  },
  C6: { a: FAILS, b: { text: 'ok' }, row: { ...end('b', 'ok'), ...silent(), usage: c(20, 5), own: silent(), failedLegs: [A25] }, ...onA, key: 'est+25', tokens: { a: 25, b: 'est' } },
  C7: { a: FAILS, b: { status: 400 }, row: { ...end('b', 'error'), ...silent(), usage: c(20, 5), own: silent(), failedLegs: [A25] }, ...onA },
  C8: { a: { status: 502 }, b: { status: 502 }, http: 502, row: { ...end('b', 'error'), ...silent(), usage: null, own: silent(), failedLegs: [{ ...A, ...silent() }] }, key: 'est', tokens: {}, spend: {} },
  C9: {
    a: { throws: { status: 429, usage: { input: 20, output: 5 } } }, b: { throws: { status: 400, usage: { input: 6, output: 2 } } }, http: 429,
    row: { ...end('b', 'error'), usage: c(26, 7), cost: paid(0.0295), own: B8, failedLegs: [{ ...A25, status: 429 }] }, ...onBoth,
  },
  C12: {
    a: FAILS, b: ANSWERS, route: ['a/m', 'a/n', 'b/m'], told: [6, 2],
    row: { ...end('b', 'ok'), usage: c(46, 12), cost: paid(0.052), own: B8, failedLegs: [A25, { ...A25, target: 'a/n' }] },
    key: 58, tokens: { a: 50, b: 8 }, spend: { a: 0.045, b: 0.007 },
  },
  C16: { a: { hangs: true }, b: ANSWERS, row: { ...end('b', 'ok'), ...B8, own: B8, failedLegs: [{ ...A, status: 504, ...silent() }] }, ...onB, told: [6, 2] },
  C21: { a: ANSWERS, b: { text: 'ok', usage: { prompt_tokens: 0, completion_tokens: 0 } }, route: ['b/m'], row: { ...end('b', 'ok'), usage: c(0, 0), cost: paid(0) }, key: 0, tokens: {}, spend: {}, told: [0, 0] },
  C23: { a: ANSWERS, b: { text: 'ok' }, route: ['b/m'], faces: ['chat', 'messages', 'responses'], row: { ...end('b', 'ok'), usage: null, cost: { usd: null, basis: 'unpriced' } }, key: 'est', tokens: { b: 'est' }, spend: {} },
};

for (const [name, { a, b, route, faces = Object.keys(FACES), http: status, row: want, told: usage, ...counts }] of Object.entries(CASES)) {
  test(`${name}: the row, the counters and the client's usage, on every face, streamed and not`, async () => {
    for (const face of faces) {
      for (const stream of [false, true]) {
        const at = `${face}, stream=${stream}`;
        acts = { a, b };
        const s = await boot({ route });
        try {
          const r = await s.ask(...FACES[face](stream));
          if (status) assert.equal(r.status, status, `${at}: ${r.text}`);
          const rows = s.rows();
          assert.equal(rows.length, 1, at);
          // A takes tools through a tool engine, whose name its leg keeps.
          const failedLegs = want.failedLegs?.map((f) => (face === 'chat with tools' ? { ...f, toolMode: 'uhp' } : f));
          assert.deepEqual(part(rows[0]), { ...want, ...(failedLegs ? { failedLegs } : {}) }, at);
          if (usage) assert.deepEqual(told(r.text), usage, `${at}: the client reads the answering leg alone`);
          await check(s, rows[0], counts, at);
        } finally {
          await s.close();
        }
      }
    }
  });
}

test('C10, C11, C22: a CLI asked twice in one leg is one leg; a silent second run marks it, and all zeros say nothing', async () => {
  const gap = 'cli reported no token counts for this run (parser agy-stream-json)';
  for (const [prompt, want, counts] of [
    ['DENY', { retries: 1, usage: c(40, 10), cost: paid(0.045) }, { key: 50, tokens: { cli: 50 }, spend: { cli: 0.045 } }],
    ['DENY SILENT', { retries: 1, usage: c(20, 5), usageReason: gap, cost: paid(0.0225, { reason: gap }) }, { key: 25, tokens: { cli: 25 }, spend: { cli: 0.0225 } }],
    ['ZEROS', { ...silent(gap), usage: null }, { key: 'est', tokens: { cli: 'est' }, spend: {} }],
  ]) {
    for (const stream of [false, true]) {
      acts = {};
      const s = await boot({ route: ['cli/m'] });
      try {
        await s.ask(...FACES.chat(stream, { messages: [{ role: 'user', content: prompt }] }));
        assert.deepEqual(part(s.rows()[0]), { ...end('cli', 'ok'), ...want }, `${prompt}, stream=${stream}`);
        await check(s, s.rows()[0], counts, prompt);
      } finally {
        await s.close();
      }
    }
  }
});

test('every way to ask a leg puts its failure on the one list, in order, and the sources add up to what they reported', async () => {
  const called = [...messages, { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'look', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'call_1', content: 'done' }];
  const B503 = { target: 'b/m', kind: 'http', adapter: 'b', status: 503, requests: 1, ...silent() };
  const ways = {
    'plain completions': [{}, {}],
    'a tool history (relay, then a completion)': [{ messages: called }, {}],
    'tools (relay, then an engine)': [{ tools: TOOLS }, { toolMode: 'uhp' }],
  };
  for (const [way, [body, mode]] of Object.entries(ways)) {
    for (const stream of [false, true]) {
      acts = { a: FAILS, b: { status: 503 }, c: ANSWERS };
      const s = await boot({ route: ['b/m', 'a/m', 'c/m'] });
      try {
        await s.ask(...FACES.chat(stream, body));
        assert.deepEqual(part(s.rows()[0]), { ...end('c', 'ok'), usage: c(26, 7), cost: paid(0.0295), own: B8, failedLegs: [B503, { ...A25, ...mode }] }, way);
        await check(s, s.rows()[0], { key: 33, tokens: { a: 25, c: 8 }, spend: { a: 0.0225, c: 0.007 } }, way);
      } finally {
        await s.close();
      }
    }
  }
  // tool_choice none: after the walk over the engines, the rest of the route answers in text.
  acts = { a: FAILS };
  const s = await boot({ route: ['a/m', 'cli/m'] });
  try {
    await s.ask(...FACES.chat(false, { tools: TOOLS, tool_choice: 'none' }));
    const [row] = s.rows();
    assert.deepEqual([row.adapter, row.own, row.failedLegs.map((f) => [f.target, f.usage])], ['cli', B8, [['a/m', c(20, 5)]]]);
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------- the states of one leg */

const usage = (input, output) => ({ type: 'usage', usage: { input, output, cacheRead: 0, cacheWrite: 0 } });
const unknown = { type: 'usage_unknown', reason: WHY };
const text = { type: 'delta', text: 'ok' };
const done = { type: 'done', finishReason: 'stop' };
const fails = (more) => () => { throw Object.assign(new LlmError('FAKE failure', { status: 502 }), more); };
const started = { answered: true };
let client; // the request a script can walk away from

/** The client goes away; the source fails when it hears of it, as an adapter does. */
const leaves = (more) => async ({ signal }) => {
  client.abort();
  if (!signal.aborted) await once(signal, 'abort');
  fails(more)();
};

const late = { input: 20, output: 5 };
const STATES = {
  'asked, two reports, then an error: one report, the larger': [[usage(20, 1), usage(20, 5), fails()], { failedLegs: [A25] }, onBoth],
  'asked, an unknown marker, then an error': [[unknown, fails()], { failedLegs: [{ ...A, ...silent(WHY) }] }, onB],
  'asked, the client leaves (C14)': [[usage(20, 0), leaves()], { ...end('a', 'error'), usage: c(20, 0), cost: paid(0.02) }, { key: 20, tokens: { a: 20 }, spend: { a: 0.02 } }],
  'answering, reports merge to the larger': [[text, usage(20, 1), usage(20, 5), done], { ...end('a', 'ok'), usage: c(20, 5), cost: paid(0.0225) }, onA],
  'answering, an unknown marker beside a report': [[text, usage(20, 5), unknown, done], { ...end('a', 'ok'), usage: c(20, 5), usageReason: WHY, cost: paid(0.0225, { reason: WHY }) }, onA],
  'answering, then an error (C17)': [[text, usage(25, 1), fails(started)], { ...end('a', 'error'), ...started, usage: c(25, 1), cost: paid(0.0255) }, { key: 26, tokens: { a: 26 }, spend: { a: 0.0255 } }],
  'answering, the client leaves after the 0/0 of a first frame (C15)': [[text, usage(0, 0), leaves(started)], { ...end('a', 'error'), ...started, usage: c(0, 0), cost: paid(0) }, { key: 'est', tokens: { a: 'est' }, spend: {} }],
  'closed, a late change of its report': [[{ type: 'usage', usage: late }, fails()], { failedLegs: [A25] }, onBoth, [() => { late.input = 999; }, text, usage(6, 2), done]],
};

for (const [name, [plays, want, counts, next = [text, usage(6, 2), done]]] of Object.entries(STATES)) {
  test(`the states of a leg: ${name}`, async () => {
    for (const stream of [false, true]) {
      late.input = 20;
      acts = { a: { plays }, b: { plays: next } };
      client = new AbortController();
      const s = await boot();
      try {
        await s.ask(...FACES.chat(stream), client.signal).catch((e) => assert.ok(client.signal.aborted, e));
        while (!s.rows().length) await new Promise((r) => setTimeout(r, 5));
        const answered = { ...end('b', 'ok'), usage: counts === onB ? c(6, 2) : c(26, 7), cost: paid(counts === onB ? 0.007 : 0.0295), own: B8 };
        assert.deepEqual(part(s.rows()[0]), want.failedLegs ? { ...answered, ...want } : want, `stream=${stream}`);
        await check(s, s.rows()[0], counts, `stream=${stream}`);
      } finally {
        await s.close();
      }
    }
  });
}

test('not asked: a leg that keysmith passes by or refuses itself is no failed leg (C30)', async () => {
  const pauseFile = path.join(dir, 'paused');
  fs.writeFileSync(pauseFile, '');
  const ways = {
    'the minute limit of its source': { perSource: { a: { requestsPerMinute: 1 } } },
    'its spend cap': { limits: { spend: { a: 0.001 } } },
    'an open breaker': { circuitBreaker: { enabled: true, failureThreshold: 1, cooldownMs: 60_000 }, skipped: 'circuit_open', first: { status: 502 } },
    'its pause file': { adapters: { a: { kind: 'cli', bin: process.execPath, args: [bin, '{prompt}'], pauseFile } }, skipped: 'paused', faces: ['chat'] },
  };
  for (const [way, { skipped, first = ANSWERS, faces = ['chat', 'chat with tools'], ...cfg }] of Object.entries(ways)) {
    acts = { a: { ...first, usage: { input_tokens: 6, output_tokens: 2 } }, b: ANSWERS };
    const s = await boot(cfg);
    try {
      await s.ask(...FACES.chat(false, { model: 'a/m' }));
      for (const face of faces) {
        await s.ask(...FACES[face](false));
        const row = s.rows().at(-1);
        assert.deepEqual([part(row), row.skippedLegs?.map((x) => x.reason)], [{ ...end('b', 'ok'), ...B8 }, skipped && [skipped]], `${way}, ${face}`);
      }
    } finally {
      await s.close();
    }
  }
});

test('not asked: the client leaves after a leg failed and before the next one is asked', async () => {
  for (const face of Object.keys(FACES)) {
    for (const stream of [false, true]) {
      acts = { a: FAILS, b: ANSWERS };
      const gone = new AbortController();
      const s = await boot();
      try {
        s.gateway.adapters.get('b').creditGuard = true;
        s.gateway.creditGuard = { check: async () => { gone.abort(); if (!s.sockets[0].destroyed) await once(s.sockets[0], 'close'); return { ok: true }; } };
        await s.ask(...FACES[face](stream), gone.signal).catch(() => {});
        while (!s.rows().length) await new Promise((r) => setTimeout(r, 5));
        const leg = face === 'chat with tools' ? { ...A25, toolMode: 'uhp' } : A25;
        const row = { ...end('b', 'error'), usage: c(20, 5), cost: paid(0.0225), own: { usage: c(0, 0), cost: paid(0) }, failedLegs: [leg] };
        assert.deepEqual([part(s.rows()[0]), hits], [row, ['a']], `${face}, stream=${stream}`);
        await check(s, s.rows()[0], onA, face);
      } finally {
        await s.close();
      }
    }
  }
});

test('not asked: the client leaves while its request waits for a free CLI process', async () => {
  const cli = { kind: 'cli', bin: process.execPath, args: [bin, '{prompt}'], emulateArgs: [bin, '{prompt}'], parser: 'agy-stream-json', costBasis: 'metered', toolMode: 'emulate', cwd: path.join(dir, 'cli-cwd'), maxConcurrent: 1 };
  for (const face of Object.keys(FACES)) {
    for (const stream of [false, true]) {
      for (const route of [['cli/m'], ['a/m', 'cli/m']]) {
        acts = { a: FAILS };
        const gone = new AbortController();
        const s = await boot({ route, adapters: { cli } });
        const at = `${face}, stream=${stream}, ${route}`;
        try {
          const adapter = s.gateway.adapters.get('cli');
          const free = await adapter.acquire();
          const asked = s.ask(...FACES[face](stream), gone.signal).catch(() => {});
          while (!adapter._sem.waiters.length) await new Promise((r) => setTimeout(r, 5));
          gone.abort();
          if (!s.sockets[0].destroyed) await once(s.sockets[0], 'close');
          free();
          await asked;
          while (!s.rows().length) await new Promise((r) => setTimeout(r, 5));
          const leg = face === 'chat with tools' ? { ...A25, toolMode: 'uhp' } : A25;
          const behind = { usage: c(20, 5), cost: paid(0.0225), own: { usage: c(0, 0), cost: paid(0) }, failedLegs: [leg] };
          assert.deepEqual(part(s.rows()[0]), { ...end('cli', 'error'), ...(route.length > 1 ? behind : { cost: paid(0) }) }, at);
          if (route.length > 1) await check(s, s.rows()[0], onA, at);
        } finally {
          await s.close();
        }
      }
    }
  }
});

test('C32: a request that ends on a refusal made here keeps what the failed leg spent, and known zeros for the last one', async () => {
  for (const face of Object.keys(FACES)) {
    for (const stream of [false, true]) {
      acts = { a: FAILS, b: ANSWERS };
      const s = await boot({ limits: { spend: { b: 0.005 } } });
      try {
        await s.ask(...FACES.chat(false, { model: 'b/m' }));
        const r = await s.ask(...FACES[face](stream));
        assert.match(r.text, /spend cap/, 'the client gets the refusal of B');
        const leg = face === 'chat with tools' ? { ...A25, toolMode: 'uhp' } : A25;
        assert.deepEqual(part(s.rows()[1]), { ...end('b', 'error'), usage: c(20, 5), cost: paid(0.0225), own: { usage: c(0, 0), cost: paid(0) }, failedLegs: [leg] }, `${face}, stream=${stream}`);
        await check(s, s.rows()[1], onBoth, face);
      } finally {
        await s.close();
      }
    }
  }
});

test("a daily limit and a spend cap refuse the source whose failed legs reached them, and a key's limit counts every leg", async () => {
  const caps = {
    'the daily limit of a source': { perSource: { a: { tokensPerDay: 25 }, b: { tokensPerDay: 25 } } },
    'the spend cap of a source': { limits: { spend: { a: 0.02, b: 0.02 } } },
    'the spend cap of an account': { limits: { spend: { FAKE_KEY_A: 0.02, b: 0.02 } } },
    'the daily limit of the key': { key: { tokensPerDay: 33 } },
  };
  for (const [cap, cfg] of Object.entries(caps)) {
    acts = { a: FAILS, b: ANSWERS };
    const s = await boot(cfg);
    let again;
    try {
      const first = await s.ask(...FACES.chat(false));
      assert.equal(first.status, 200, first.text);
      again = await boot({ ...cfg, file: s.file });
      for (const now of [s, again]) {
        hits = [];
        const { status } = await now.ask(...FACES.chat(false, cfg.key ? { model: 'c/m' } : {}));
        assert.deepEqual([status, hits], cfg.key ? [402, []] : [200, ['b']], `${cap}, ${now === s ? 'running' : 'after a restart'}`);
      }
    } finally {
      await s.close();
      await again?.close();
    }
  }
});

test('an answer that is cut without counts is unknown, alone and behind a failed leg (C17)', async () => {
  const cut = { ...end('b', 'error'), answered: true };
  const ways = [
    [['b/m'], { ...cut, usage: null, cost: { usd: null, basis: 'unpriced' } }, { key: 'est', tokens: { b: 'est' }, spend: {} }],
    [['a/m', 'b/m'], { ...cut, ...silent(), usage: c(20, 5), own: silent(), failedLegs: [A25] }, { key: 'est+25', tokens: { a: 25, b: 'est' }, spend: onA.spend }],
  ];
  for (const face of ['chat', 'messages', 'responses']) {
    for (const [route, row, counts] of ways) {
      for (const stream of [false, true]) {
        acts = { a: FAILS, b: { text: 'ok', cut: true } };
        const s = await boot({ route });
        try {
          await s.ask(...FACES[face](stream)).catch(() => {});
          while (!s.rows().length) await new Promise((done) => setTimeout(done, 5));
          const at = `${face}, ${route}, stream=${stream}`;
          assert.deepEqual(part(s.rows()[0]), row, at);
          await check(s, s.rows()[0], counts, at);
        } finally {
          await s.close();
        }
      }
    }
  }
});

test("a row names its own leg's upstream id, never a failed leg's", async () => {
  for (const id of [undefined, 'FAKE-id-b']) {
    for (const stream of [false, true]) {
      acts = { b: { ...FAILS, id: 'FAKE-id-failed' }, c: { ...ANSWERS, id } };
      const s = await boot({ route: ['b/m', 'c/m'] });
      try {
        await s.ask(...FACES.chat(stream));
        const [row] = s.rows();
        assert.deepEqual([row.adapter, row.upstreamId, row.failedLegs.map((f) => f.adapter)], ['c', id, ['b']], `stream=${stream}`);
      } finally {
        await s.close();
      }
    }
  }
});

test("the classifier's row keeps a partial report, and its source counts what the row says", async () => {
  acts = {};
  const s = await boot();
  try {
    const meter = s.gateway._classifierMeter({ name: 'auto', classifier: 'b/m', classifierLeg: { model: 'm' } }, s.gateway.adapters.get('b'), null);
    const bad = 'a token count was malformed';
    for (const [used, more, want, tokens] of [
      [{ input: 8, output: -1 }, { status: 'ok' }, { status: 'ok', usage: c(8, 0), usageReason: bad, cost: paid(0.008, { reason: bad }) }, 8],
      [null, { status: 'error' }, { status: 'error', ...silent('the classifier reported no token counts'), usage: null }, 8],
      [null, { status: 'limited' }, { status: 'limited', usage: null, cost: paid(0) }, 8],
    ]) {
      meter.record({ usage: used, ms: 1, classifyMs: 1, reason: 'FAKE', ...more });
      assert.deepEqual(part(s.rows().at(-1)), { adapter: 'b', ...want });
      assert.equal(s.gateway.catalogue.state.get('b').dayTokens, tokens);
    }
  } finally {
    await s.close();
  }
});
