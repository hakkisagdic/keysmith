/**
 * The paths that pass a provider's answer on as it is (the chat and Messages relays, embeddings), what a source
 * that says nothing costs, and the usage a client reads: every count goes through the one contract (FAB-5758). C3 to C29 are the case numbers of its design.
 * A fails first, B is the next leg; every source bills 1000 in and 500 out per million. Fake upstreams only, behind a
 * real gateway and server. Each request is read three times: its row, the running counters, and after a restart.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import * as L from '../src/leg-usage.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const KEY = 'ks_FAKE_leg_usage_relay';
const NOW = Date.parse('2026-10-15T12:00:00Z');
const IDS = ['a', 'b', 'c'];
const PRICING = Object.fromEntries(IDS.map((id) => [`${id}/*`, { input: 1000, output: 500 }]));
const WHY = 'FAKE reason';
const BAD = 'a token count was malformed';
const ONLY = 'only a total was reported';
const SILENT = 'no token counts were reported';
const UNREAD = 'the usage report could not be read';
let dir, upstream;
let acts = {}; // what each source does
let sent = ''; // the bytes of the last answer

/** A report `[input, output, total, more]` in the names of the wire. */
function named(wire, [input, output, total, more]) {
  const names = wire === 'anthropic' ? ['input_tokens', 'output_tokens'] : ['prompt_tokens', 'completion_tokens'];
  return { ...Object.fromEntries([...names, 'total_tokens'].map((k, i) => [k, [input, output, total][i]]).filter(([, n]) => n !== undefined)), ...more };
}

/** An answer's frames: the text, each report, the end. */
function frames(wire, usages) {
  if (wire === 'openai') return [{ choices: [{ index: 0, delta: { content: 'ok' } }] }, ...usages.map((usage) => ({ choices: [], usage })), { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }].map((d) => `data: ${JSON.stringify(d)}\n\n`).concat('data: [DONE]\n\n');
  return [{ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [] } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }, ...usages.map((usage) => ({ type: 'message_delta', delta: {}, usage })), { type: 'message_stop' }].map((d) => `event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-leg-relay-'));
  upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const [, id, , end] = req.url.split('/');
    const { status = 200, reports = [], body: whole, chunks, cut, hangs } = acts[id];
    if (hangs) return;
    const wire = end === 'messages' ? 'anthropic' : 'openai';
    const usages = reports.map((r) => named(wire, r));
    const usage = usages.length ? { usage: usages.at(-1) } : {};
    if (whole || status !== 200 || !JSON.parse(body).stream) {
      sent = whole ?? JSON.stringify(status !== 200 ? { error: { message: 'FAKE refusal' }, ...usage } : wire === 'openai' ? { id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], ...usage } : { id: 'm1', type: 'message', content: [{ type: 'text', text: 'ok' }], ...usage });
      return res.writeHead(status, { 'content-type': 'application/json' }).end(sent);
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const out = chunks ?? (cut ? frames(wire, usages).slice(0, wire === 'openai' ? -2 : -1) : frames(wire, usages));
    sent = out.join('');
    for (const chunk of out) {
      res.write(chunk);
      await new Promise((r) => setTimeout(r, chunks || cut ? 15 : 0));
    }
    cut ? res.destroy() : res.end();
  });
  await once(upstream.listen(0, '127.0.0.1'), 'listening');
});

after(async () => {
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A running gateway on `file`, its sources on `wire`. `more` is what each source has beside that. */
async function boot({ file = path.join(dir, `usage-${Math.random()}.jsonl`), route = ['a/m', 'b/m'], wire = 'openai', more, perSource = {}, ...cfg } = {}) {
  const catalogue = `${file}.catalogue.json`;
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: IDS.map((id) => ({ id: `${id}-src`, reach: { keysmith: id }, limits: { tokensPerDay: 1e6, ...perSource[id] }, models: [{ id: 'm' }] })) }));
  const config = {
    auth: { enabled: true, keys: [{ key: KEY, tokensPerDay: 1e6 }] },
    pricing: PRICING,
    catalogue,
    adapters: Object.fromEntries(IDS.map((id) => [id, { kind: 'http', wire, baseUrl: `http://127.0.0.1:${upstream.address().port}/${id}/v1`, apiKey: false, models: ['m'], timeoutMs: 400, timeoutRetries: 0, ...more }])),
    aliases: { route },
    ...cfg,
  };
  const usage = new UsageLog(file, { pricing: PRICING, now: () => NOW });
  const gateway = new Gateway(config, { log: () => {}, usage, now: () => NOW });
  const server = createServer(gateway, config, { usage, log: () => {}, now: () => NOW });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const ask = async (url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, text: await res.text() };
  };
  return { file, gateway, usage, ask, rows: () => usage.readAll(), close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const messages = [{ role: 'user', content: 'hi' }];
const FACES = {
  openai: (stream) => ['/v1/chat/completions', { model: 'route', messages, stream, ...(stream ? { stream_options: { include_usage: true } } : {}), tools: [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }] }],
  anthropic: (stream) => ['/v1/messages', { model: 'route', max_tokens: 64, messages, stream, tools: [{ name: 'look', input_schema: { type: 'object', properties: {} } }] }],
};
const TRANSLATED = {
  chat: (stream) => ['/v1/chat/completions', { model: 'route', messages, stream }],
  messages: (stream) => ['/v1/messages', { model: 'route', max_tokens: 64, messages, stream }],
  responses: (stream) => ['/v1/responses', { model: 'route', input: 'hi', stream }],
};

const FIELDS = ['adapter', 'status', 'answered', 'usage', 'usageReason', 'cost', 'own', 'failedLegs', 'cache'];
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
async function check(s, row, { key, tokens = {}, spend = {} }, name) {
  const est = Math.ceil((row.bytesIn + row.bytesOut) / 4);
  const real = (n) => (n === 'est' ? est : n);
  const want = { key: real(key), tokens: Object.fromEntries(Object.entries(tokens).map(([id, n]) => [id, real(n)])), spend };
  assert.deepEqual(await counted(s), want, `${name}: the running counters`);
  const again = await boot({ file: s.file });
  try {
    assert.deepEqual(await counted(again, true), want, `${name}: after a restart`);
  } finally {
    await again.close();
  }
}

const c = (input, output, more) => ({ input, output, cacheRead: 0, cacheWrite: 0, ...more });
const paid = (usd, more) => ({ usd, basis: 'metered', ...(more?.reason ? { partial: true } : {}), ...more });
const none = (reason) => ({ usd: null, basis: 'unpriced', ...(reason ? { reason } : {}) });
const end = (adapter, status = 'ok') => ({ adapter, status });
const leg = (id, usage, cost) => ({ kind: 'http', target: `${id}/m`, adapter: id, status: 502, requests: 1, usage, cost });
const known = { reports: [[6, 2]] };
const own = { usage: c(6, 2), cost: paid(0.007) };

const CASES = {
  C3: [{ a: { status: 502, reports: [[20, 5]] }, b: known }, { ...end('b'), usage: c(26, 7), cost: paid(0.0295), own, failedLegs: [leg('a', c(20, 5), paid(0.0225))] }, { key: 33, tokens: { a: 25, b: 8 }, spend: { a: 0.0225, b: 0.007 } }],
  C4: [{ a: { status: 502, reports: [[, , 40]] }, b: known }, { ...end('b'), usage: c(6, 2, { unsplit: 40 }), cost: paid(0.007), own, failedLegs: [leg('a', c(0, 0, { unsplit: 40 }), { ...none(ONLY), limitUsd: 0.04 })] }, { key: 48, tokens: { a: 40, b: 8 }, spend: { a: 0.04, b: 0.007 } }],
  'C8, a leg that fails alone and says nothing': [{ a: { status: 502 } }, { ...end('a', 'error'), usage: null, cost: none() }, { key: 'est' }, { route: ['a/m'] }],
  'a leg that fails alone and says what it used': [{ a: { status: 502, reports: [[20, 5]] } }, { ...end('a', 'error'), usage: c(20, 5), cost: paid(0.0225) }, { key: 25, tokens: { a: 25 }, spend: { a: 0.0225 } }, { route: ['a/m'] }],
  C20: [{ b: { reports: [[60, 20, , { input_tokens: 60, prompt_tokens: undefined, cache_read_input_tokens: 40 }]] } }, { ...end('b'), usage: c(100, 20, { cacheRead: 40 }), cost: paid(0.07) }, { key: 120, tokens: { b: 120 }, spend: { b: 0.07 } }],
  'C23, an answer without a count': [{ b: {} }, { ...end('b'), usage: null, cost: none() }, { key: 'est', tokens: { b: 'est' } }],
  C24: [{ b: { reports: [[, , 40]] } }, { ...end('b'), usage: c(0, 0, { unsplit: 40 }), cost: { ...none(ONLY), limitUsd: 0.04 } }, { key: 40, tokens: { b: 40 }, spend: { b: 0.04 } }],
  C25: [{ b: { reports: [[8, -1]] } }, { ...end('b'), usage: c(8, 0), usageReason: BAD, cost: paid(0.008, { reason: BAD }) }, { key: 8, tokens: { b: 8 }, spend: { b: 0.008 } }],
  C26: [{ b: { reports: [['x', -1, 40]] } }, { ...end('b'), usage: c(0, 0, { unsplit: 40 }), usageReason: BAD, cost: { ...none(ONLY), limitUsd: 0.04 } }, { key: 40, tokens: { b: 40 }, spend: { b: 0.04 } }],
  C27: [{ b: { reports: [[, , 40], [30, 10]] } }, { ...end('b'), usage: c(30, 10), cost: paid(0.035) }, { key: 40, tokens: { b: 40 }, spend: { b: 0.035 } }],
  'the unknown marker': [{ b: { reports: [[0, 0, 0, { keysmith_usage: 'unknown', reason: WHY }]] } }, { ...end('b'), usage: null, usageReason: WHY, cost: none(WHY) }, { key: 'est', tokens: { b: 'est' } }],
  'C5, the unknown marker with a cost': [{ b: { reports: [[, , , { keysmith_usage: 'unknown', reason: WHY, cost: 0.02 }]] } }, { ...end('b'), usage: null, usageReason: WHY, cost: paid(0.02, { reported: true }) }, { key: 'est', tokens: { b: 'est' }, spend: { b: 0.02 } }, { more: { reportsCost: true } }],
};

for (const [name, [plays, row, counts, cfg]] of Object.entries(CASES)) {
  test(`relay, ${name}: the row, the counters and the bytes the client gets, on both wires, streamed and not`, async () => {
    for (const wire of Object.keys(FACES)) {
      for (const stream of [false, true]) {
        const at = `${wire}, stream=${stream}`;
        acts = plays;
        const s = await boot({ wire, route: plays.a ? ['a/m', 'b/m'] : ['b/m'], ...cfg });
        try {
          const r = await s.ask(...FACES[wire](stream));
          if (row.status === 'ok') assert.deepEqual(r, { status: 200, text: sent }, `${at}: untouched`);
          assert.equal(s.rows().length, 1, at);
          assert.deepEqual(part(s.rows()[0]), row, at);
          await check(s, s.rows()[0], counts, at);
        } finally {
          await s.close();
        }
      }
    }
  });
}

test('relay: a report is read wherever its bytes are cut, after the end too, and one that cannot be read is marked', async () => {
  const text = 'data: {"choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n';
  const usage = 'data: {"choices":[],"usage":{"prompt_tokens":6,"completion_tokens":2}}\n\n';
  const ok = { ...end('b'), usage: c(6, 2), cost: paid(0.007) };
  const unread = { usageReason: UNREAD, cost: paid(0.007, { reason: UNREAD }) };
  for (const [name, chunks, want] of [
    ['a frame in two chunks', [text, usage.slice(0, 30), `${usage.slice(30)}data: [DONE]\n\n`], ok],
    ['after [DONE]', [text, 'data: [DONE]\n\n', usage], ok],
    ['CRLF line ends', [text, usage.replaceAll('\n', '\r\n'), 'data: [DONE]\r\n\r\n'], ok],
    ['one event on two data lines', [text, usage.replace('"usage":', '\ndata: "usage":'), 'data: [DONE]\n\n'], ok],
    ['a broken report beside a good one', [text, usage, 'data: {"choices":[],"usage":{"prompt_tok\n\n', 'data: [DONE]\n\n'], { ...ok, ...unread }],
  ]) {
    acts = { b: { chunks } };
    const s = await boot({ route: ['b/m'] });
    try {
      assert.equal((await s.ask(...FACES.openai(true))).text, chunks.join(''), name);
      assert.deepEqual(part(s.rows()[0]), want, name);
      await check(s, s.rows()[0], { key: 8, tokens: { b: 8 }, spend: { b: 0.007 } }, name);
    } finally {
      await s.close();
    }
  }
});

test('relay, C17: an answer that is cut keeps what it said, and is unknown when it said nothing', async () => {
  for (const wire of Object.keys(FACES)) {
    for (const [reports, want, counts] of [
      [[[25, 1]], { usage: c(25, 1), cost: paid(0.0255) }, { key: 26, tokens: { b: 26 }, spend: { b: 0.0255 } }],
      [[], { usage: null, cost: none() }, { key: 'est', tokens: { b: 'est' } }],
    ]) {
      acts = { b: { reports, cut: true } };
      const s = await boot({ wire, route: ['b/m'] });
      try {
        await s.ask(...FACES[wire](true)).catch(() => {});
        while (!s.rows().length) await new Promise((r) => setTimeout(r, 5));
        assert.deepEqual(part(s.rows()[0]), { ...end('b', 'error'), answered: true, ...want }, wire);
        await check(s, s.rows()[0], counts, wire);
      } finally {
        await s.close();
      }
    }
  }
});

test('relay: over a chain of three sources the counters hold exactly what the fakes reported', async () => {
  for (const wire of Object.keys(FACES)) {
    for (const stream of [false, true]) {
      acts = { a: { status: 502, reports: [[20, 5]] }, b: { status: 503, reports: [[, , 40]] }, c: known };
      const s = await boot({ wire, route: ['a/m', 'b/m', 'c/m'] });
      try {
        await s.ask(...FACES[wire](stream));
        const [row] = s.rows();
        const want = { tokens: { a: 25, b: 40, c: 8 }, spend: { a: 0.0225, b: 0.04, c: 0.007 } };
        assert.deepEqual(Object.fromEntries(L.limitTokensBySource(row)), want.tokens);
        const report = s.usage.query({ by: ['adapter'], hours: 24 });
        assert.deepEqual(Object.fromEntries(report.groups.map((g) => [g.adapter, g.input + g.output + (g.unsplit || 0)])), want.tokens, `${wire}, stream=${stream}`);
        await check(s, row, { key: 73, ...want }, wire);
      } finally {
        await s.close();
      }
    }
  }
});

test('relay and embeddings: a body that is no stream and is cut off in its report is marked, an answer\'s and a refusal\'s', async () => {
  const embeddings = ['/v1/embeddings', { model: 'b/m', input: 'hi' }];
  for (const [wire, request] of [['openai', FACES.openai(false)], ['anthropic', FACES.anthropic(false)], ['openai', embeddings]]) {
    for (const status of [200, 502]) {
      acts = { b: { status, body: '{"id":"c1","choices":[],"usage":{"prompt_tokens":20' } };
      const s = await boot({ wire, route: ['b/m'] });
      const at = `${request[0]}, ${status}`;
      try {
        await s.ask(...request);
        assert.deepEqual(part(s.rows()[0]), { ...end('b', status === 200 ? 'ok' : 'error'), usage: null, usageReason: UNREAD, cost: none(UNREAD) }, at);
        await check(s, s.rows()[0], { key: 'est', ...(status === 200 ? { tokens: { b: 'est' } } : {}) }, at);
      } finally {
        await s.close();
      }
    }
  }
});

test('Messages relay: the input and cache of `message_start` and the output of `message_delta` are one report', async () => {
  const [start, text, ...rest] = frames('anthropic', [{ output_tokens: 20 }]);
  const opened = JSON.parse(start.split('data: ')[1]);
  opened.message.usage = { input_tokens: 20, cache_read_input_tokens: 40, output_tokens: 1 };
  acts = { b: { chunks: [`event: message_start\ndata: ${JSON.stringify(opened)}\n\n`, text, ...rest] } };
  const s = await boot({ wire: 'anthropic', route: ['b/m'] });
  try {
    assert.deepEqual(await s.ask(...FACES.anthropic(true)), { status: 200, text: sent });
    assert.deepEqual(part(s.rows()[0]), { ...end('b'), usage: c(60, 20, { cacheRead: 40 }), cost: paid(0.03) });
    await check(s, s.rows()[0], { key: 80, tokens: { b: 80 }, spend: { b: 0.03 } }, 'message_start');
  } finally {
    await s.close();
  }
});

test('C8 on the translated faces: a source that is asked alone, fails and says nothing is unknown, never free', async () => {
  for (const [face, request] of Object.entries(TRANSLATED)) {
    for (const stream of [false, true]) {
      acts = { b: { status: 502 } };
      const s = await boot({ route: ['b/m'] });
      try {
        assert.equal((await s.ask(...request(stream))).status, 502);
        assert.deepEqual(part(s.rows()[0]), { ...end('b', 'error'), usage: null, cost: none() }, `${face}, stream=${stream}`);
        await check(s, s.rows()[0], { key: 'est' }, face);
        // Refused here, before any source heard of it: known zeros, as before.
        await s.ask(request(stream)[0], { ...request(stream)[1], model: 'FAKE-none/m' });
        assert.deepEqual([s.rows()[1].usage, s.rows()[1].cost.usd], [undefined, 0], face);
      } finally {
        await s.close();
      }
    }
  }
});

test('embeddings: every report, a refusal with counts (C29), and what says nothing', async () => {
  const body = (usage, more) => ({ body: JSON.stringify({ data: [], ...(usage ? { usage } : {}) }), ...more });
  const bad = (usage) => ({ body: JSON.stringify({ error: { message: 'FAKE refusal' }, ...(usage ? { usage } : {}) }), status: 400 });
  for (const [name, act, row, counts] of [
    ['known', body({ prompt_tokens: 20, total_tokens: 20 }), { ...end('b'), usage: c(20, 0), cost: paid(0.02) }, { key: 20, tokens: { b: 20 }, spend: { b: 0.02 } }],
    ['a total only', body({ total_tokens: 40 }), { ...end('b'), usage: c(40, 0), cost: paid(0.04) }, { key: 40, tokens: { b: 40 }, spend: { b: 0.04 } }],
    ['a malformed count and a total', body({ prompt_tokens: -1, total_tokens: 40 }), { ...end('b'), usage: c(40, 0), usageReason: BAD, cost: paid(0.04, { reason: BAD }) }, { key: 40, tokens: { b: 40 }, spend: { b: 0.04 } }],
    ['unknown', body({ keysmith_usage: 'unknown', reason: WHY }), { ...end('b'), usage: null, usageReason: WHY, cost: none(WHY) }, { key: 'est', tokens: { b: 'est' } }],
    ['nothing said', body(), { ...end('b'), usage: null, cost: none() }, { key: 'est', tokens: { b: 'est' } }],
    ['C29 refused with counts', bad({ prompt_tokens: 20, total_tokens: 20 }), { ...end('b', 'error'), usage: c(20, 0), cost: paid(0.02) }, { key: 20, tokens: { b: 20 }, spend: { b: 0.02 } }],
    ['refused, nothing said', bad(), { ...end('b', 'error'), usage: null, cost: none() }, { key: 'est' }],
    ['no answer in time', { hangs: true }, { ...end('b', 'error'), usage: null, cost: none() }, { key: 'est' }],
  ]) {
    acts = { b: act };
    const s = await boot();
    try {
      const r = await s.ask('/v1/embeddings', { model: 'b/m', input: 'hi' });
      if (act.body) assert.deepEqual(r, { status: act.status ?? 200, text: act.body }, name);
      assert.deepEqual(part(s.rows()[0]), row, name);
      await check(s, s.rows()[0], counts, name);
    } finally {
      await s.close();
    }
  }
  acts = { b: body({ prompt_tokens: 20 }) };
  const s = await boot({ perSource: { b: { requestsPerMinute: 1 } } });
  try {
    for (let i = 0; i < 2; i++) await s.ask('/v1/embeddings', { model: 'b/m', input: 'hi' });
    assert.deepEqual(part(s.rows()[1]), { ...end('b', 'error'), cost: paid(0) }, 'a limit of its source refused it here: nothing was asked');
  } finally {
    await s.close();
  }
});

test('C28: a cache hit keeps what is known of the stored answer and counts 0', async () => {
  for (const [reports, usage] of [
    [[[6, 2]], { usage: c(6, 2) }],
    [[[, , 40]], { usage: c(0, 0, { unsplit: 40 }) }],
    [[[0, 0, 0, { keysmith_usage: 'unknown', reason: WHY }]], { usage: null, usageReason: WHY }],
  ]) {
    acts = { b: { reports } };
    const s = await boot({ route: ['b/m'], cache: { enabled: true } });
    try {
      const [url, request] = TRANSLATED.chat(false);
      const first = await s.ask(url, { ...request, temperature: 0 });
      const before = await counted(s);
      const second = await s.ask(url, { ...request, temperature: 0 });
      assert.deepEqual(JSON.parse(second.text).usage, JSON.parse(first.text).usage);
      assert.deepEqual(part(s.rows()[1]), { ...end('b'), ...usage, cost: paid(0), cache: 'hit' });
      assert.deepEqual(await counted(s), before);
    } finally {
      await s.close();
    }
  }
});

test('refused here with the name of its leg: a pause and a spend cap asked nothing, so they cost a known 0', async () => {
  const pauseFile = path.join(dir, 'paused');
  fs.writeFileSync(pauseFile, '');
  for (const [way, act, cfg, first] of [
    ['a pause', known, { more: { kind: 'cli', bin: process.execPath, args: ['-v'], parser: 'raw', pauseFile } }, 0],
    ['a spend cap', known, { limits: { spend: { b: 0.005 } } }, 1],
  ]) {
    for (const [face, request] of Object.entries(TRANSLATED)) {
      acts = { b: act };
      const s = await boot({ ...cfg });
      try {
        const ask = () => s.ask(request(false)[0], { ...request(false)[1], model: 'b/m' });
        for (let i = 0; i < first; i++) await ask();
        const { status } = await ask();
        const row = s.rows()[first];
        assert.deepEqual([status >= 400, row.status, row.usage, row.cost.usd], [true, 'error', undefined, 0], `${way}, ${face}`);
      } finally {
        await s.close();
      }
    }
  }
});

test('answers: each wire says the known, partial, unknown and total-only value whole', () => {
  const chat = (input, output, total, read = 0, why = 0) => ({ prompt_tokens: input, completion_tokens: output, total_tokens: total, prompt_tokens_details: { cached_tokens: read }, completion_tokens_details: { reasoning_tokens: why } });
  const responses = (input, output, total, read = 0, write = 0, why = 0) => ({ input_tokens: input, input_tokens_details: { cached_tokens: read, cache_write_tokens: write }, output_tokens: output, output_tokens_details: { reasoning_tokens: why }, total_tokens: total });
  const anthropic = (input, output, read = 0, write = 0) => ({ input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read, output_tokens: output });
  const mark = (reason) => ({ keysmith_usage: 'unknown', reason });
  const bare = { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 };
  const total = c(0, 0, { unsplit: 40 });
  for (const [name, value, want] of [
    ['known', c(100, 20, { cacheRead: 30, cacheWrite: 10, reasoning: 8 }), [chat(100, 20, 120, 30, 8), anthropic(60, 20, 30, 10), anthropic(60, 20, 30, 10), responses(100, 20, 120, 30, 10, 8)]],
    ['known, the input named with its cache', c(100, 20, { cacheRead: 30, cacheInclusive: true }), [chat(100, 20, 120, 30), anthropic(100, 20, 30), anthropic(100, 20, 30), responses(100, 20, 120, 30)]],
    ['partial', c(8, 0, { reason: BAD }), [chat(8, 0, 8), anthropic(8, 0), anthropic(8, 0), responses(8, 0, 8)]],
    ['a split and more', c(6, 2, { unsplit: 40 }), [chat(6, 2, 48), anthropic(6, 2), anthropic(6, 2), responses(6, 2, 48)]],
    ['unknown', L.unknownUsage(WHY), [{ ...chat(0, 0, 0), ...mark(WHY) }, { ...anthropic(0, 0, null, null), ...mark(WHY) }, { ...anthropic(null, 0, null, null), ...mark(WHY) }, { ...bare, ...mark(WHY) }]],
    ['total only (C24)', total, [chat(0, 0, 40), { ...anthropic(0, 0, null, null), ...mark(ONLY) }, { ...anthropic(null, 0, null, null), ...mark(ONLY) }, responses(0, 0, 40)]],
    ['total only, with a reason (C26)', { ...total, reason: BAD }, [chat(0, 0, 40), { ...anthropic(0, 0, null, null), ...mark(BAD) }, { ...anthropic(null, 0, null, null), ...mark(BAD) }, responses(0, 0, 40)]],
    ['nothing said', null, [chat(0, 0, 0), anthropic(0, 0), { output_tokens: 0 }, responses(0, 0, 0)]],
  ]) {
    ['chat', 'messages', 'messages_delta', 'responses'].forEach((wire, i) => assert.equal(JSON.stringify(L.responseUsage(value, wire)), JSON.stringify(want[i]), `${name}, ${wire}`));
  }
  assert.equal(L.responseUsage({ unknown: '' }, 'chat').reason, SILENT);
});

test('the end of a long stream parses only the events that name a usage or an error, not every one of them', async (t) => {
  for (const wire of Object.keys(FACES)) {
    const line = (d) => (wire === 'openai' ? `data: ${JSON.stringify(d)}\n\n` : `event: ${d.type}\ndata: ${JSON.stringify(d)}\n\n`);
    const piece = wire === 'openai'
      ? { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'FAKEPIECE' } }] } }], usage: null }
      : { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'FAKEPIECE' } };
    const [first, ...rest] = frames(wire, [named(wire, known.reports[0])]);
    acts = { b: { chunks: [first + line(piece).repeat(5000), rest.join('')] } };
    const s = await boot({ wire, route: ['b/m'] });
    const parse = JSON.parse;
    let parsed = 0;
    const spy = t.mock.method(JSON, 'parse', (text, ...more) => {
      if (typeof text === 'string' && text.includes('FAKEPIECE')) parsed += 1;
      return parse(text, ...more);
    });
    try {
      const { text } = await s.ask(...FACES[wire](true));
      assert.equal(text.split('FAKEPIECE').length, 5001, `${wire}: the client gets all of it`);
      spy.mock.restore();
      const [row] = s.rows();
      assert.deepEqual([row.usage.input, row.usage.output], [6, 2], wire);
      assert.ok(parsed < 50, `${wire}: ${parsed} of 5000 pieces parsed`);
    } finally {
      spy.mock.restore();
      await s.close();
    }
  }
});

test('relay: a report spread over several data lines is read whatever ends its lines', async () => {
  for (const nl of ['\n', '\r\n', '\r']) {
    const report = ['{"choices":[],', '"usage":{"prompt_tokens":6,', '"completion_tokens":2}}'].map((l) => `data: ${l}`).join(nl);
    acts = { b: { chunks: [`data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}${nl}${nl}${report}${nl}${nl}data: [DONE]${nl}${nl}`] } };
    const s = await boot({ wire: 'openai', route: ['b/m'] });
    try {
      await s.ask(...FACES.openai(true));
      const { usage } = s.rows()[0];
      assert.deepEqual([usage?.input, usage?.output], [6, 2], JSON.stringify(nl));
    } finally {
      await s.close();
    }
  }
});

test('a client that asked for no usage gets the other events as they came, unparsed, and none of the usage', async (t) => {
  const piece = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'FAKEPIECE' } }] } }] })}\n\n`;
  const [first, ...rest] = frames('openai', [named('openai', known.reports[0])]);
  acts = { b: { chunks: [first + piece.repeat(500), rest.join('')] } };
  const s = await boot({ wire: 'openai', route: ['b/m'] });
  const parse = JSON.parse;
  let parsed = 0;
  const spy = t.mock.method(JSON, 'parse', (text, ...more) => {
    if (typeof text === 'string' && text.includes('FAKEPIECE')) parsed += 1;
    return parse(text, ...more);
  });
  try {
    const [url, body] = FACES.openai(true);
    const { stream_options, ...plain } = body;
    const { text } = await s.ask(url, plain);
    spy.mock.restore();
    assert.equal(text.split(piece).length, 501);
    assert.ok(!text.includes('"usage"'), 'nobody asked for it');
    assert.equal(s.rows()[0].usage.input, 6, 'the row has it');
    assert.ok(parsed < 50, `${parsed} of 500 pieces parsed`);
  } finally {
    spy.mock.restore();
    await s.close();
  }
});

test('an error inside a long stream is still found, by its shape or by the name of its event', async () => {
  for (const [wire, bad] of [['openai', 'data: {"error":{"message":"FAKE broke"}}\n\n'], ['anthropic', 'event: error\ndata: {"type":"error","error":{"message":"FAKE broke"}}\n\n'], ['anthropic', 'event: error\ndata: FAKE broke\n\n']]) {
    acts = { b: { chunks: [frames(wire, [])[0], bad] } };
    const s = await boot({ wire, route: ['b/m'] });
    try {
      await s.ask(...FACES[wire](true));
      assert.match(JSON.stringify(s.rows()[0]), /FAKE broke/, bad);
    } finally {
      await s.close();
    }
  }
});
