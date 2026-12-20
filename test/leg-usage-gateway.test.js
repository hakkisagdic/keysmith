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

/** A source that is played in the process: `throws` (an LlmError with what it spent on it) or `plays` its events. */
function play(adapter, { throws, plays }) {
  const fail = () => { throw Object.assign(new LlmError('FAKE refusal', { status: throws.status }), throws); };
  adapter.complete = async function* (opts) {
    if (throws) fail();
    for (const x of plays) typeof x === 'function' ? await x(opts) : yield x;
  };
  if (throws) adapter.rawChat = async () => fail();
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
const paid = (usd, more) => ({ usd, basis: 'metered', ...more });
const silent = (reason = SILENT) => ({ usage: c(0, 0), usageReason: reason, cost: { usd: null, basis: 'unpriced', reason } });
const A = { target: 'a/m', adapter: 'a', account: 'FAKE_KEY_A', status: 502 };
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
  C3: { a: FAILS, b: ANSWERS, row: { ...end('b', 'ok'), usage: c(26, 7), cost: paid(0.0295), own: B8, failedLegs: [A25] }, ...onBoth, told: [6, 2] },
  C4: {
    a: { fails: true, usage: { total_tokens: 40 } }, b: ANSWERS, told: [6, 2],
    row: { ...end('b', 'ok'), usage: c(6, 2, { unsplit: 40 }), cost: paid(0.007), own: B8, failedLegs: [{ ...A, usage: c(0, 0, { unsplit: 40 }), cost: { usd: null, basis: 'unpriced', reason: 'only a total was reported' } }] },
    key: 48, tokens: { a: 40, b: 8 }, spend: { b: 0.007 },
  },
  C5: {
    a: { throws: { status: 502, usage: { input: 0, output: 0, reason: WHY, costUsd: 0.02 } } }, b: ANSWERS, told: [6, 2], faces: ['chat', 'messages', 'responses'], // an engine drops the reason until D5
    row: { ...end('b', 'ok'), usage: c(6, 2), cost: paid(0.027), own: B8, failedLegs: [{ ...A, usage: c(0, 0), usageReason: WHY, cost: paid(0.02, { reported: true }) }] },
    ...onB, spend: { a: 0.02, b: 0.007 },
  },
  C6: { a: FAILS, b: { text: 'ok' }, row: { ...end('b', 'ok'), ...silent(), usage: c(20, 5), own: silent(), failedLegs: [A25] }, ...onA, key: 'est+25', tokens: { a: 25, b: 'est' } },
  C12: {
    a: FAILS, b: ANSWERS, route: ['a/m', 'a/n', 'b/m'], told: [6, 2],
    row: { ...end('b', 'ok'), usage: c(46, 12), cost: paid(0.052), own: B8, failedLegs: [A25, { ...A25, target: 'a/n' }] },
    key: 58, tokens: { a: 50, b: 8 }, spend: { a: 0.045, b: 0.007 },
  },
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

test('an answer that is cut without counts is unknown, alone and behind a failed leg (C17)', async () => {
  const cut = { ...end('b', 'error'), answered: true };
  const ways = [
    [['b/m'], { ...cut, usage: null, cost: { usd: null, basis: 'unpriced' } }, { key: 'est', tokens: { b: 'est' }, spend: {} }],
    [['a/m', 'b/m'], { ...cut, ...silent(), usage: c(20, 5), own: silent(), failedLegs: [A25] }, { key: 'est+25', tokens: { a: 25, b: 'est' }, spend: onA.spend }, [true]],
  ];
  for (const face of ['chat', 'messages', 'responses']) {
    for (const [route, row, counts, streams = [false, true]] of ways) {
      for (const stream of streams) {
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
