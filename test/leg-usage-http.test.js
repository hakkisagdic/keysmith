/**
 * What an HTTP source says it used, wherever it says it: beside its error or in it, in an error frame, in the middle of a
 * stream, to the classifier, in a batch's results, to `keysmith chat` (FAB-5758). C3 to C27 are the case numbers of the
 * contract's design. A fails first, B is the next leg; every source bills 1000 in and 500 out per million. Fake upstreams
 * and a fake CLI behind a real gateway and server. Each request is read three times: its row, the running counters, and
 * after a restart.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchResults } from '../src/batch.js';
import { discoveredPath, writeDiscovered } from '../src/catalogue.js';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const KEY = 'ks_FAKE_leg_usage_http';
const NOW = Date.parse('2026-10-15T12:00:00Z');
const IDS = ['a', 'b', 'c', 'cli'];
const PRICING = Object.fromEntries(IDS.map((id) => [`${id}/*`, { input: 1000, output: 500 }]));
const WHY = 'FAKE reason';
const BAD = 'a token count was malformed';
const ONLY = 'only a total was reported';
const SILENT = 'no token counts were reported';
let dir, upstream, bin, dataBefore;
let acts = {}; // what each source does; `first`: to its first request alone
let hits = []; // each request: its source, and whether tools came with it
let results = ''; // a batch's results file

/** A report `[input, output, total, more]` in the names of the wire. */
function named(wire, [input, output, total, more]) {
  const names = wire === 'anthropic' ? ['input_tokens', 'output_tokens'] : ['prompt_tokens', 'completion_tokens'];
  return { ...Object.fromEntries([...names, 'total_tokens'].map((k, i) => [k, [input, output, total][i]]).filter(([, n]) => n !== undefined)), ...more };
}

const failure = (usage) => ({ message: 'FAKE failure', usage });

/** A stream of `said`: a text, a report (a list), or an error frame that holds one (`{ fails }`). */
function frames(wire, said, whole) {
  const openai = (x) => (typeof x === 'string' ? { choices: [{ index: 0, delta: { content: x } }] } : Array.isArray(x) ? { choices: [], usage: named(wire, x) } : { error: failure(named(wire, x.fails)) });
  const anthropic = (x) => (typeof x === 'string' ? { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: x } } : Array.isArray(x) ? { type: 'message_delta', delta: {}, usage: named(wire, x) } : { type: 'error', error: failure(named(wire, x.fails)) });
  const out = wire === 'openai'
    ? [...said.map(openai), ...(whole ? [{ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }] : [])]
    : [{ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [] } }, ...said.map(anthropic), ...(whole ? [{ type: 'message_stop' }] : [])];
  return out.map((d) => `data: ${JSON.stringify(d)}\n\n`).join('') + (whole && wire === 'openai' ? 'data: [DONE]\n\n' : '');
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-leg-http-'));
  dataBefore = process.env.KEYSMITH_DATA;
  process.env.KEYSMITH_DATA = path.join(dir, 'data');
  bin = path.join(dir, 'fake-cli.mjs');
  fs.writeFileSync(bin, "console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c', status: 'SUCCESS', response: 'ok', usage: { input_tokens: 6, output_tokens: 2 } } }));\n");
  upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url.endsWith('/results')) return res.end(results);
    const [, id, , end] = req.url.split('/');
    hits.push([id, Boolean(JSON.parse(body).tools)]);
    const { first, ...always } = acts[id];
    acts[id] = always;
    const { status = 200, whole, said = [], cut, silent } = first ?? always;
    if (silent) return; // no answer at all: the gateway's own limit ends it
    if (whole) return res.writeHead(status, { 'content-type': whole.startsWith('event:') ? 'text/event-stream' : 'application/json' }).end(whole);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const text = frames(end === 'messages' ? 'anthropic' : 'openai', said, !cut && !said.some((x) => x.fails));
    if (!cut) return res.end(text);
    res.write(text, () => setTimeout(() => res.destroy(), 20));
  });
  await once(upstream.listen(0, '127.0.0.1'), 'listening');
});

after(async () => {
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  if (dataBefore === undefined) delete process.env.KEYSMITH_DATA;
  else process.env.KEYSMITH_DATA = dataBefore;
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

const source = (id, more) => ({ kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${upstream.address().port}/${id}/v1`, apiKey: false, models: ['m'], timeoutMs: 5000, timeoutRetries: 0, ...more });

/** A running gateway on `file`. `more`: what each HTTP source has beside the default; `wires`: the wire of one of them. */
async function boot({ file = path.join(dir, `usage-${Math.random()}.jsonl`), route = ['a/m', 'b/m'], more, wires = {}, ...cfg } = {}) {
  hits = [];
  const catalogue = `${file}.catalogue.json`;
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: IDS.map((id) => ({ id: `${id}-src`, reach: { keysmith: id }, limits: { tokensPerDay: 1e6 }, models: [{ id: 'm' }] })) }));
  const config = {
    auth: { enabled: true, keys: [{ key: KEY, tokensPerDay: 1e6 }] },
    pricing: PRICING,
    catalogue,
    adapters: {
      ...Object.fromEntries(['a', 'b', 'c'].map((id) => [id, source(id, { ...more, ...(wires[id] ? { wire: wires[id] } : {}) })])),
      cli: { kind: 'cli', bin: process.execPath, args: [bin, '{prompt}'], parser: 'agy-stream-json', costBasis: 'metered' },
    },
    aliases: { route },
    ...cfg,
  };
  const usage = new UsageLog(file, { pricing: PRICING, now: () => NOW });
  const gateway = new Gateway(config, { log: () => {}, usage, now: () => NOW, loadProbe: () => ({ loadPerCore: 0.1, cores: 8, memoryPressure: 'normal' }) });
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
  chat: (stream, more) => ['/v1/chat/completions', { model: 'route', messages, stream, ...(stream ? { stream_options: { include_usage: true } } : {}), ...more }],
  responses: (stream) => ['/v1/responses', { model: 'route', input: 'hi', stream }],
};

/** The last usage a client was told, as [input, output]. */
function told(text) {
  const bodies = text.startsWith('{') ? [text] : text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => l.slice(6));
  const u = bodies.map((b) => JSON.parse(b)).map((d) => d.usage ?? d.response?.usage).filter(Boolean).at(-1);
  return u && [u.prompt_tokens ?? u.input_tokens, u.completion_tokens ?? u.output_tokens];
}

const FIELDS = ['adapter', 'status', 'answered', 'usage', 'usageReason', 'cost', 'own', 'failedLegs'];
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

/** The counters must say `want` now and after a restart. */
async function check(s, want, name) {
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
const none = (reason) => ({ usd: null, basis: 'unpriced', reason });
const end = (adapter, status = 'ok') => ({ adapter, status });
const leg = (id, spent) => ({ kind: 'http', target: `${id}/m`, adapter: id, status: 502, requests: 1, ...spent });
const own = { usage: c(6, 2), cost: paid(0.007) };
const known = { said: ['ok', [6, 2]] };
const TOTAL = { usage: c(0, 0, { unsplit: 40 }), cost: { ...none(ONLY), limitUsd: 0.04 } };
const A25 = { usage: c(20, 5), cost: paid(0.0225) };

/* -------------------------------------------------------------- a refusal's counts */

/** Every place a refusal names what it used in. */
const PLACES = {
  'beside the error': (usage) => ({ status: 502, whole: JSON.stringify({ error: { message: 'FAKE failure' }, usage }) }),
  'in the error': (usage) => ({ status: 502, whole: JSON.stringify({ error: failure(usage) }) }),
  'in a list of one error': (usage) => ({ status: 502, whole: JSON.stringify([{ error: failure(usage) }]) }),
  'in a body that is an event stream': (usage) => ({ status: 502, whole: `event: error\ndata: ${JSON.stringify({ type: 'error', error: failure(usage) })}\n\n` }),
};

// What A reports, its leg, the request's usage and cost, and what counts.
const REFUSALS = {
  'C3, its text is not kept': [[20, 5, , { note: 'FAKE body text' }], A25, { usage: c(26, 7), cost: paid(0.0295) }, { key: 33, tokens: { a: 25, b: 8 }, spend: { a: 0.0225, b: 0.007 } }],
  'C4, only a total': [[, , 40], TOTAL, { usage: c(6, 2, { unsplit: 40 }), cost: paid(0.007) }, { key: 48, tokens: { a: 40, b: 8 }, spend: { a: 0.04, b: 0.007 } }],
  'C5, only a cost': [[, , , { cost: 0.02 }], { usage: c(0, 0), usageReason: SILENT, cost: paid(0.02, { reported: true }) }, { usage: c(6, 2), cost: paid(0.027) }, { key: 8, tokens: { b: 8 }, spend: { a: 0.02, b: 0.007 } }],
  'C25, a malformed count': [[20, -1], { usage: c(20, 0), usageReason: BAD, cost: paid(0.02, { reason: BAD }) }, { usage: c(26, 2), cost: paid(0.027, { partial: true }) }, { key: 28, tokens: { a: 20, b: 8 }, spend: { a: 0.02, b: 0.007 } }],
  'C26, malformed counts and a total': [['x', -1, 40], { ...TOTAL, usageReason: BAD }, { usage: c(6, 2, { unsplit: 40 }), cost: paid(0.007) }, { key: 48, tokens: { a: 40, b: 8 }, spend: { a: 0.04, b: 0.007 } }],
};

for (const [name, [report, failed, whole, counts]] of Object.entries(REFUSALS)) {
  test(`A refuses with counts, B answers (${name}): the row, the counters and the client's usage, wherever A named them`, async () => {
    for (const wire of ['openai', 'anthropic']) {
      const places = { ...Object.fromEntries(Object.entries(PLACES).map(([k, f]) => [k, f(named(wire, report))])), 'in an error frame': { said: [{ fails: report }] } };
      for (const [place, a] of Object.entries(places)) {
        for (const [face, request] of Object.entries(FACES)) {
          for (const stream of [false, true]) {
            const at = `${place}, ${wire}, ${face}, stream=${stream}`;
            acts = { a, b: known };
            const s = await boot({ wires: { a: wire, b: wire }, more: { reportsCost: true } });
            try {
              const r = await s.ask(...request(stream));
              assert.equal(r.status, 200, `${at}: ${r.text}`);
              assert.deepEqual(s.rows().map(part), [{ ...end('b'), ...whole, own, failedLegs: [leg('a', failed)] }], at);
              assert.deepEqual(told(r.text), [6, 2], `${at}: the client reads the answering leg alone`);
              await check(s, counts, at);
            } finally {
              await s.close();
            }
          }
        }
      }
    }
  });
}

test('a cost that a refusal names is read only from a source that is said to report its cost', async () => {
  acts = { a: PLACES['in the error'](named('openai', [20, 5, , { cost: 0.5 }])), b: known };
  for (const [more, cost] of [[{}, paid(0.0225)], [{ reportsCost: true }, paid(0.5, { reported: true })]]) {
    const s = await boot({ more });
    try {
      await s.ask(...FACES.chat(false));
      assert.deepEqual(s.rows()[0].failedLegs, [leg('a', { usage: c(20, 5), cost })]);
    } finally {
      await s.close();
    }
  }
});

/* ------------------------------------------------------------------------ streams */

// The wires, what the stream says, the row, and what counts.
const STREAMS = {
  'counts in the middle': [['openai', 'anthropic'], { said: ['o', [20, 5], 'k'] }, { ...end('b'), ...A25 }, 25, 0.0225],
  'counts at the end': [['openai', 'anthropic'], { said: ['ok', [20, 5]] }, { ...end('b'), ...A25 }, 25, 0.0225],
  'counts named twice are one report': [['openai', 'anthropic'], { said: [[20, 1], 'ok', [20, 5]] }, { ...end('b'), ...A25 }, 25, 0.0225],
  'C27, a total and then its split': [['openai', 'anthropic'], { said: ['ok', [, , 40], [30, 10]] }, { ...end('b'), usage: c(30, 10), cost: paid(0.035) }, 40, 0.035],
  'C17, cut before the end': [['openai', 'anthropic'], { said: ['ok', [25, 1]], cut: true }, { ...end('b', 'error'), answered: true, usage: c(25, 1), cost: paid(0.0255) }, 26, 0.0255],
  'C19, cached and reasoning tokens are parts of the counts': [
    ['openai'],
    { said: ['ok', [100, 20, 120, { prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 8 } }]] },
    { ...end('b'), usage: c(100, 20, { cacheRead: 40, reasoning: 8 }), cost: paid(0.07) }, 120, 0.07,
  ],
  'C20, cached tokens beside the input': [['anthropic'], { said: ['ok', [60, 20, , { cache_read_input_tokens: 40 }]] }, { ...end('b'), usage: c(100, 20, { cacheRead: 40 }), cost: paid(0.07) }, 120, 0.07],
};

for (const [name, [wires, b, row, tokens, usd]] of Object.entries(STREAMS)) {
  test(`a stream, ${name}`, async () => {
    for (const wire of wires) {
      for (const [face, request] of Object.entries(FACES)) {
        for (const stream of [false, true]) {
          const at = `${wire}, ${face}, stream=${stream}`;
          acts = { b };
          const s = await boot({ route: ['b/m'], wires: { b: wire } });
          try {
            await s.ask(...request(stream)).catch((e) => assert.ok(b.cut, e));
            while (!s.rows().length) await new Promise((r) => setTimeout(r, 5));
            assert.deepEqual(s.rows().map(part), [row], at);
            await check(s, { key: tokens, tokens: { b: tokens }, spend: { b: usd } }, at);
          } finally {
            await s.close();
          }
        }
      }
    }
  });
}

/* --------------------------------------------------------------------- classifier */

test("the classifier's report keeps its cost, its reason and a bare total, like any leg's", async () => {
  const marker = [, , , { keysmith_usage: 'unknown', reason: WHY }];
  for (const [name, a, row, tokens, usd] of [
    ['refused, unknown with a cost', PLACES['in the error']({ cost: 0.02 }), { ...end('a', 'error'), usage: null, usageReason: SILENT, cost: paid(0.02, { reported: true }) }, 0, 0.02],
    ['one report known and one unknown', { said: ['simple', [20, 5], marker] }, { ...end('a'), usage: c(20, 5), usageReason: WHY, cost: paid(0.0225, { reason: WHY }) }, 25, 0.0225],
    ['the other way round', { said: ['simple', marker, [20, 5]] }, { ...end('a'), usage: c(20, 5), usageReason: WHY, cost: paid(0.0225, { reason: WHY }) }, 25, 0.0225],
    ['only a total', { said: ['simple', [, , 40]] }, { ...end('a'), ...TOTAL }, 40, 0.04],
  ]) {
    acts = { a, b: known };
    const s = await boot({ more: { reportsCost: true }, virtualModels: { 'auto/text': { classifier: 'a/m', tiers: { simple: ['b/m'], medium: ['b/m'], complex: ['b/m'] } } } });
    try {
      const r = await s.ask(...FACES.chat(false, { model: 'auto/text', messages: [{ role: 'user', content: 'question 1' }] }));
      assert.equal(r.status, 200, r.text);
      await s.gateway.settleClassifierCalls();
      assert.deepEqual(s.rows().filter((x) => x.purpose === 'classifier').map(part), [row], name);
      await check(s, { key: 8, tokens: some({ a: tokens, b: 8 }), spend: { a: usd, b: 0.007 } }, name);
    } finally {
      await s.close();
    }
  }
});

test('a classifier call that a limit of its source refuses here has no usage, and is no request of that source', async () => {
  const catalogue = path.join(dir, 'classifier-catalogue.json');
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: [{ id: 'a-src', reach: { keysmith: 'a' }, limits: { requestsPerDay: 1 }, models: [{ id: 'm' }] }] }));
  acts = { a: { said: ['simple', [20, 5]] }, b: known };
  const s = await boot({ catalogue, virtualModels: { 'auto/text': { classifier: 'a/m', tiers: { simple: ['b/m'], medium: ['b/m'], complex: ['b/m'] } } } });
  try {
    for (let i = 0; i < 2; i++) {
      await s.ask(...FACES.chat(false, { model: 'auto/text', messages: [{ role: 'user', content: `question ${i}` }] }));
      await s.gateway.settleClassifierCalls();
    }
    assert.deepEqual(s.rows().filter((x) => x.purpose === 'classifier').map(part), [{ ...end('a'), ...A25 }, { ...end('a', 'error'), cost: paid(0) }]);
    assert.equal(s.usage.dayRequestsByAdapter().a, 1);
  } finally {
    await s.close();
  }
});

/* --------------------------------------------------------------- requests of a day */

/** A catalogue file of `limits`, by source. */
function limitsFile(limits) {
  const file = path.join(dir, `limits-${Math.random()}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, sources: Object.entries(limits).map(([id, l]) => ({ id: `${id}-src`, reach: { keysmith: id }, limits: l, models: [{ id: 'm' }] })) }));
  return file;
}
const TOOLS = [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }];
const sentTo = (id) => hits.filter(([x]) => x === id).length;

test('a request that modelsOnly, freeOnly or a bad picture refuses here is no request of its source, direct, in an alias or to the classifier, also after a restart', async () => {
  acts = { a: known, b: known, c: known };
  writeDiscovered(discoveredPath(process.env.KEYSMITH_DATA, 'c'), ['m']);
  const config = {
    file: path.join(dir, 'refused-here.jsonl'),
    catalogue: limitsFile({ a: { requestsPerDay: 1 }, b: { requestsPerDay: 5 }, c: { requestsPerDay: 1 } }),
    adapters: { a: source('a', { modelsOnly: true, media: ['image'] }), b: source('b'), c: source('c', { freeOnly: true, models: ['m', 'x'] }) },
    aliases: { named: ['a/x', 'b/m'], free: ['c/x', 'b/m'], picture: ['a/m', 'b/m'] },
    virtualModels: { 'auto/text': { classifier: 'c/x',tiers: { simple: ['b/m'], medium: ['b/m'], complex: ['b/m'] } } },
  };
  const picture = [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,%%%' } }] }];
  const s = await boot(config);
  try {
    for (const [model, more, why] of [['a/x', {}, /not one of the models named/], ['a/x', { tools: TOOLS }, /not one of the models named/], ['c/x', {}, /not on the discovered free list/], ['a/m', { messages: picture }, /is not valid base64/]]) {
      for (const stream of [false, true]) {
        const r = await s.ask(...FACES.chat(stream, { model, ...more }));
        assert.equal(r.status, 400, r.text);
        assert.match(r.text, why);
      }
    }
    assert.deepEqual(hits, []);
    assert.equal(s.rows().length, 8);
    for (const row of s.rows()) assert.deepEqual(part(row), { ...end(row.adapter, 'error'), cost: paid(0) }, 'known to have cost nothing');
    for (const [model, more] of [['named', {}], ['free', {}], ['picture', { messages: picture }]]) {
      const r = await s.ask(...FACES.chat(false, { model, ...more }));
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(part(s.rows().at(-1)), { ...end('b'), ...own }, `${model}: the leg that was not asked is not in the row`);
    }
    assert.equal((await s.ask(...FACES.chat(false, { model: 'auto/text', messages: [{ role: 'user', content: 'question 1' }] }))).status, 200);
    await s.gateway.settleClassifierCalls();
    assert.deepEqual(s.rows().filter((x) => x.purpose === 'classifier').map(part), [{ ...end('c', 'error'), cost: paid(0) }]);
    assert.deepEqual([sentTo('a'), sentTo('b'), sentTo('c')], [0, 4, 0]);
    assert.deepEqual(s.usage.dayRequestsByAdapter(), { b: 4 });
  } finally {
    await s.close();
  }
  const again = await boot(config);
  try {
    for (const [id, count] of [['a', 1], ['b', 5], ['c', 1]]) {
      const r = await again.ask(...FACES.chat(false, { model: `${id}/m` }));
      assert.equal(r.status, 200, `${id}: ${r.text}`);
      assert.equal(again.gateway.catalogue.state.get(id).dayCount, count, id);
      assert.equal((await again.ask(...FACES.chat(false, { model: `${id}/m` }))).status, 402, `${id}: its day is over`);
    }
  } finally {
    await again.close();
  }
});

test('a request sent again after a silent timeout is in the row as a retry, and one that the limits refused then is not', async () => {
  const silent = { silent: true };
  for (const [name, a, requestsPerDay, model, stream, status, retries, day] of [
    ['the second one answers', { first: silent, ...known }, 9, 'a/m', false, 200, 1, { a: 2 }],
    ['the second one answers, streamed', { first: silent, ...known }, 9, 'a/m', true, 200, 1, { a: 2 }],
    ['none answers', silent, 9, 'a/m', false, 504, 1, { a: 2 }],
    ['none answers, and B does', silent, 9, 'route', false, 200, undefined, { a: 2, b: 1 }],
    ['the second one is over the limit', silent, 1, 'a/m', false, 402, undefined, { a: 1 }],
    ['the second one is over the limit, and B answers', silent, 1, 'route', false, 200, undefined, { a: 1, b: 1 }],
  ]) {
    acts = { a, b: known };
    const s = await boot({ catalogue: limitsFile({ a: { requestsPerDay } }), more: { timeoutMs: 600, timeoutRetries: 1 } });
    try {
      const r = await s.ask(...FACES.chat(stream, { model }));
      assert.equal(r.status, status, `${name}: ${r.text}`);
      const [row] = s.rows();
      assert.equal(row.retries, retries, name);
      assert.equal(row.failedLegs?.[0].retries, day.b && day.a > 1 ? 1 : undefined, name);
      assert.deepEqual(s.usage.dayRequestsByAdapter(), day, name);
      assert.equal(sentTo('a'), day.a, name);
      assert.equal(s.gateway.catalogue.state.get('a').dayCount, day.a, `${name}: as the running counter`);
    } finally {
      await s.close();
    }
  }
});

test('native tools that fail and the EMULATE request after them are two requests of the source, one when its limits refuse the second', async () => {
  const answer = { id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"final":"ok"}' }] }], usage: { input_tokens: 6, output_tokens: 2 } };
  for (const [requestsPerDay, status, retries, count] of [[9, 200, 1, 2], [1, 402, undefined, 1]]) {
    acts = { a: { first: { status: 502, whole: JSON.stringify({ error: { message: 'FAKE failure' } }) }, whole: JSON.stringify(answer) } };
    const s = await boot({ catalogue: limitsFile({ a: { requestsPerDay } }), adapters: { a: source('a', { wire: 'uhp', toolMode: 'auto' }) }, aliases: {} });
    try {
      const r = await s.ask(...FACES.chat(false, { model: 'a/m', tools: TOOLS }));
      assert.equal(r.status, status, r.text);
      const [row] = s.rows();
      assert.deepEqual([row.toolMode, row.fallback, row.retries], ['emulate', 'uhp_failed', retries]);
      assert.deepEqual([sentTo('a'), s.usage.dayRequestsByAdapter()], [count, { a: count }]);
    } finally {
      await s.close();
    }
  }
});

/** What an answer on the uhp wire says. */
const says = (reply) => ({ whole: JSON.stringify({ id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] }], usage: { input_tokens: 6, output_tokens: 2 } }) });
const FAKE502 = { status: 502, whole: JSON.stringify({ error: { message: 'FAKE failure' } }) };

test('each leg\'s row has the number of requests that its source was sent, and the day after a restart is their sum', async (t) => {
  const silent = { silent: true };
  const again = { timeoutMs: 400, timeoutRetries: 1 };
  const uhp = (more) => ({ a: source('a', { wire: 'uhp', toolMode: 'emulate', timeoutMs: 60_000, ...more }), b: source('b') });
  const tools = { tools: TOOLS };
  const plain = { model: 'a/m' };
  const limit = (requestsPerDay) => ({ a: { requestsPerDay }, b: { requestsPerDay: 9 }, c: { requestsPerDay: 9 } });
  const chat = (more) => FACES.chat(false, more);
  // name: [what the sources do, the configuration, the request, its status, the row's own count, those of its failed legs, the day]
  const cases = {
    'A is silent, then sends an error before any text, and B answers': [{ a: { first: silent, said: [{ fails: [20, 5] }] }, b: known }, { more: again }, chat(), 200, 1, [2], { a: 2, b: 1 }],
    'A is silent twice, and B once before it answers': [{ a: silent, b: { first: silent, ...known } }, { more: again }, chat(), 200, 2, [2], { a: 2, b: 2 }],
    'silent once, then an answer': [{ a: { first: silent, ...known } }, { more: again }, chat(plain), 200, 2, undefined, { a: 2 }],
    'silent once, and the limits refuse the second': [{ a: silent }, { more: again, limits: limit(1) }, chat(plain), 402, 1, undefined, { a: 1 }],
    'silent once, then an answer that is not the JSON asked for': [{ a: { first: silent, ...known } }, { more: again, structuredOutput: { mode: 'heal' } }, chat({ ...plain, response_format: { type: 'json_object' } }), 502, 2, undefined, { a: 2 }],
    'a tool prompt over maxPromptChars': [{}, { adapters: uhp({ maxPromptChars: 10 }) }, chat({ ...plain, ...tools }), 400, 0, undefined, {}],
    'a tool prompt over maxPromptChars, and B takes the request': [{ b: known }, { adapters: uhp({ maxPromptChars: 10 }) }, chat(tools), 200, 1, undefined, { b: 1 }],
    'B fails, and the tool prompt is over the maxPromptChars of A': [{ b: FAKE502 }, { adapters: uhp({ maxPromptChars: 10 }), route: ['b/m', 'a/m'] }, chat(tools), 400, 0, [1], { b: 1 }],
    'EMULATE asks again': [{ a: { first: says('prose'), ...says('{"final":"ok"}') } }, { adapters: uhp() }, chat({ ...plain, ...tools }), 200, 2, undefined, { a: 2 }],
    'EMULATE asks again, and the limits refuse it': [{ a: says('prose') }, { adapters: uhp(), limits: limit(1) }, chat({ ...plain, ...tools }), 402, 1, undefined, { a: 1 }],
    'native tools fail, then EMULATE asks twice': [{ a: { first: FAKE502, ...says('prose') } }, { adapters: uhp({ toolMode: 'auto' }) }, chat({ ...plain, ...tools }), 502, 3, undefined, { a: 3 }],
    'native tools fail, then EMULATE asks twice, and B answers': [{ a: { first: FAKE502, ...says('prose') }, b: known }, { adapters: uhp({ toolMode: 'auto' }) }, chat(tools), 200, 1, [3], { a: 3, b: 1 }],
    'a relay on the Messages face': [{ a: { whole: '{"id":"m1","type":"message","role":"assistant","content":[{"type":"text","text":"ok"}],"usage":{"input_tokens":6,"output_tokens":2}}' } }, { wires: { a: 'anthropic' } }, ['/v1/messages', { ...plain, max_tokens: 64, messages, tools: [{ name: 'look', input_schema: { type: 'object', properties: {} } }] }], 200, 1, undefined, { a: 1 }],
    'embeddings': [{ a: { whole: '{"data":[],"usage":{"prompt_tokens":6,"total_tokens":6}}' } }, {}, ['/v1/embeddings', { model: 'a/m', input: 'hi' }], 200, 1, undefined, { a: 1 }],
  };
  for (const [name, [does, { limits = limit(9), ...cfg }, request, status, requests, failed, day]] of Object.entries(cases)) {
    await t.test(name, async () => {
      acts = does;
      const s = await boot({ catalogue: limitsFile(limits), ...cfg });
      try {
        const r = await s.ask(...request);
        assert.equal(r.status, status, r.text);
        for (const id of ['a', 'b']) assert.deepEqual([sentTo(id), s.gateway.catalogue.state.get(id)?.dayCount ?? 0], [day[id] ?? 0, day[id] ?? 0], `${id} got them, and the running counter says so`);
        for (const log of [s.usage, new UsageLog(s.file, { now: () => NOW })]) assert.deepEqual(log.dayRequestsByAdapter(), day);
        assert.deepEqual(s.rows().map((row) => [row.requests, row.failedLegs?.map((f) => f.requests)]), [[requests, failed]]);
      } finally {
        await s.close();
      }
    });
  }
});

test('the requests of a classifier and of keysmith chat are in their rows, also behind a virtual model', async () => {
  const again = { timeoutMs: 400, timeoutRetries: 1 };
  const virtualModels = { 'auto/text': { classifier: 'c/m', classifierTimeoutMs: 5000, tiers: { simple: ['a/m'], medium: ['a/m'], complex: ['a/m'] } } };
  const twice = () => ({ a: { first: { silent: true }, ...known }, c: { first: { silent: true }, said: ['simple', [6, 2]] } });
  const sent = () => some({ a: sentTo('a'), c: sentTo('c') });
  acts = twice();
  const s = await boot({ more: again, virtualModels });
  try {
    const r = await s.ask(...FACES.chat(false, { model: 'auto/text' }));
    assert.equal(r.status, 200, r.text);
    await s.gateway.settleClassifierCalls();
    assert.deepEqual([sent(), s.usage.dayRequestsByAdapter()], [{ a: 2, c: 2 }, { a: 2, c: 2 }]);
    for (const [model, flags] of [['a/m', []], ['auto/text', []], ['auto/text', ['--stream']]]) {
      hits = [];
      acts = twice();
      const home = fs.mkdtempSync(path.join(dir, 'chat-'));
      const config = path.join(home, 'config.json');
      fs.writeFileSync(config, JSON.stringify({ port: 8787, auth: { enabled: false, keys: [] }, adapters: { a: source('a', again), c: source('c', again) }, virtualModels }), { mode: 0o600 });
      const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data') };
      const child = spawn(process.execPath, [CLI, 'chat', model, 'hi', ...flags], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (x) => (err += x));
      const [code] = await once(child, 'close');
      assert.equal(code, 0, err);
      assert.equal(sentTo('a'), 2, 'asked again after the silence'); // a busy machine does not ask the classifier
      assert.deepEqual(new UsageLog(path.join(home, 'data', 'usage.jsonl')).dayRequestsByAdapter(), sent(), `keysmith chat ${model} ${flags}`);
    }
  } finally {
    await s.close();
  }
});

/* -------------------------------------------------------------------------- batch */

test("a batch's results: a malformed, a partial, a total-only and a silent one beside a valid one, settled once", async () => {
  const PART = 'only a part of the token counts was reported';
  const succeeded = (id, usage) => ({ custom_id: id, result: { type: 'succeeded', message: { model: 'm', ...(usage ? { usage } : {}) } } });
  const lines = [
    succeeded('valid', { input_tokens: 20, output_tokens: 5 }),
    succeeded('malformed', { input_tokens: 8, output_tokens: -1 }),
    succeeded('one side', { input_tokens: 8 }),
    succeeded('total', { total_tokens: 40 }),
    succeeded('silent'),
    { custom_id: 'errored', result: { type: 'errored', error: { type: 'FAKE' } } },
  ];
  const cfg = { pricing: PRICING, adapters: { b: source('b', { wire: 'anthropic', apiKey: 'FAKE-batch-key-0123456789' }) } };
  const job = (name, more) => ({ name, id: 'mb_FAKE', adapter: 'b', status: 'ended', models: ['m'], requests: lines.length, estimateUsd: 1, input: path.join(dir, `${name}.jsonl`), createdAt: new Date(NOW).toISOString(), ...more });
  results = lines.map((x) => JSON.stringify(x)).join('\n');
  const file = path.join(dir, 'batch-usage.jsonl');
  const usage = new UsageLog(file, { pricing: PRICING, now: () => NOW });
  const local = job('FAKE-local');
  // Half the live price: 500 in, 250 out per million.
  const batch = { batch: true };
  for (let i = 0; i < 2; i++) {
    const { usd } = await fetchResults(cfg, local, { usage });
    assert.equal(usd, 0.01925);
    assert.deepEqual(usage.readAll().map(part), [
      { ...end('b'), usage: c(20, 5), cost: { ...paid(0.01125), ...batch } },
      { ...end('b'), usage: c(8, 0), usageReason: BAD, cost: { ...paid(0.004, { reason: BAD }), ...batch } },
      { ...end('b'), usage: c(8, 0), usageReason: PART, cost: { ...paid(0.004, { reason: PART }), ...batch } },
      { ...end('b'), usage: c(0, 0, { unsplit: 40 }), cost: { ...none(ONLY), limitUsd: 0.02, ...batch } },
      { ...end('b'), usage: null, usageReason: SILENT, cost: { ...none(SILENT), ...batch } },
      { ...end('b', 'error'), usage: c(0, 0), cost: { usd: 0, basis: 'unpriced', ...batch } },
    ], `fetch ${i + 1}`);
    for (const log of [usage, new UsageLog(file, { pricing: PRICING, now: () => NOW })]) assert.equal(log.spendFor({ adapter: 'b' }), 0.03925);
  }
  // A job sent over HTTP is settled whole or not at all: its hold stays, and no row is written.
  for (const bad of lines.slice(1, 5)) {
    results = [lines[0], bad].map((x) => JSON.stringify(x)).join('\n');
    await assert.rejects(fetchResults(cfg, job('FAKE-owned', { owner: 'fp:FAKE', requests: 2 }), { usage }), { message: 'upstream batch results could not be accounted for' }, bad.custom_id);
  }
  assert.equal(usage.readAll().length, lines.length);
});

/* ------------------------------------------------------------------- keysmith chat */

test('keysmith chat: A fails with counts, B answers, and the row is the one the server writes for the same legs', async () => {
  acts = { a: PLACES['in the error'](named('openai', [20, 5])), b: known };
  const s = await boot();
  try {
    await s.ask(...FACES.chat(false));
    const want = { ...end('b'), usage: c(26, 7), cost: paid(0.0295), own, failedLegs: [leg('a', A25)] };
    assert.deepEqual(part(s.rows()[0]), want);
    for (const flags of [[], ['--stream']]) {
      const home = fs.mkdtempSync(path.join(dir, 'chat-'));
      const config = path.join(home, 'config.json');
      fs.writeFileSync(config, JSON.stringify({ port: 8787, auth: { enabled: false, keys: [] }, pricing: PRICING, adapters: { a: source('a'), b: source('b') }, aliases: { route: ['a/m', 'b/m'] } }), { mode: 0o600 });
      const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data') };
      const child = spawn(process.execPath, [CLI, 'chat', 'route', 'hi', ...flags], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (x) => (err += x));
      const [code] = await once(child, 'close');
      assert.equal(code, 0, err);
      const rows = fs.readFileSync(path.join(home, 'data', 'usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.deepEqual(rows.map(part), [want], `keysmith chat ${flags}`);
    }
  } finally {
    await s.close();
  }
});

/* ------------------------------------------------------------------- conservation */

test('a chain of a relay, a translated source and a CLI: the sources add up to what each one reported', async () => {
  const tools = [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }];
  for (const stream of [false, true]) {
    acts = { a: PLACES['in the error'](named('openai', [20, 5])), c: PLACES['in the error'](named('anthropic', [, , 40])) };
    const s = await boot({ route: ['a/m', 'c/m', 'cli/m'], wires: { c: 'anthropic' } });
    try {
      const r = await s.ask(...FACES.chat(stream, { tools, tool_choice: 'none' }));
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(hits, [['a', true], ['c', false]], 'A was sent the request as it came, C a translated one');
      const row = { ...end('cli'), usage: c(26, 7, { unsplit: 40 }), cost: paid(0.0295), own, failedLegs: [leg('a', A25), leg('c', TOTAL)] };
      assert.deepEqual(s.rows().map(part), [row], `stream=${stream}`);
      const tokens = { a: 25, c: 40, cli: 8 };
      const { groups } = s.usage.query({ by: ['adapter'], hours: 24 });
      assert.deepEqual(Object.fromEntries(groups.map((g) => [g.adapter, g.input + g.output + (g.unsplit || 0)])), tokens);
      await check(s, { key: 73, tokens, spend: { a: 0.0225, c: 0.04, cli: 0.007 } }, `stream=${stream}`);
    } finally {
      await s.close();
    }
  }
});
