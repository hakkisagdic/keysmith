/**
 * FAB-4910: a request that carries tools must be held to the catalogue limits too, on the
 * translated path and on both verbatim relays (openai chat, anthropic messages). Stub upstreams
 * count their hits; nothing here reaches a real provider.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer, finalRefusal } from '../src/server.js';
import { accountClosedError } from '../src/catalogue.js';
import { UsageLog } from '../src/usage.js';
import { HTTP_PROFILES } from '../src/profiles.js';
import { rowTokens } from '../src/quota.js';
import { opencodeRetries } from './opencode-retry.js';

const UPSTREAM_KEY = 'sk-ant-api03-' + crypto.randomBytes(24).toString('base64url');
const GATEWAY_KEY = 'ks_FAKE_relay_limits_gateway';

let dir, upstream, prevData, hits, tokenPair, closeDelay, upstreamStatus;
let replies, gate, embedTokens, hangs, streamCuts, usageCuts, noUsage;

const OPENAI_NO_TOOLS = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  model: 'm1',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
};

function openaiAnswer(stream) {
  const usage = { prompt_tokens: tokenPair.input, completion_tokens: tokenPair.output, total_tokens: tokenPair.input + tokenPair.output };
  if (!stream) return JSON.stringify({ ...OPENAI_NO_TOOLS, usage });
  return [
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] })}`,
    `data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
}

function anthropicAnswer(stream) {
  const input = tokenPair.input;
  const output = tokenPair.output;
  if (!stream) {
    return JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'm1',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: input, output_tokens: output },
    });
  }
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', role: 'assistant', usage: { input_tokens: input, output_tokens: 0 } } })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } })}`,
    `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: output } })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
    '',
  ].join('\n\n');
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-relay-limits-'));
  prevData = process.env.KEYSMITH_DATA;
  process.env.KEYSMITH_DATA = dir;
  hits = [];
  tokenPair = { input: 3, output: 2 };
  closeDelay = 0;
  upstreamStatus = 200;
  replies = {};
  embedTokens = 600;
  hangs = new Set();
  streamCuts = new Set();
  usageCuts = new Map();
  noUsage = new Set();
  gate = null;
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      hits.push(req.url);
      const body = raw ? JSON.parse(raw) : {};
      const prefix = (/^\/([^/]+)\//.exec(req.url) || [])[1] || '';
      const isMessages = /\/messages$/.test(req.url);
      const isEmbeddings = /\/embeddings$/.test(req.url);
      const reply = isMessages ? anthropicAnswer(!!body.stream) : openaiAnswer(!!body.stream);
      const type = isMessages && body.stream ? 'text/event-stream' : 'application/json';
      const send = () => {
        if (hangs.has(prefix)) {
          const timer = setTimeout(() => res.destroy(), 500);
          timer.unref?.();
          return;
        }
        if (streamCuts.has(prefix)) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (isMessages) {
            res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_1', role: 'assistant', usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`);
            res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial answer' } })}\n\n`);
          } else {
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'partial' } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: ' answer' } }] })}\n\n`);
          }
          const timer = setTimeout(() => res.destroy(), 10);
          timer.unref?.();
          return;
        }
        if (usageCuts.has(prefix)) {
          const n = usageCuts.get(prefix);
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [], usage: { prompt_tokens: n, completion_tokens: 0, total_tokens: n } })}\n\n`);
          const timer = setTimeout(() => res.destroy(), 10);
          timer.unref?.();
          return;
        }
        if (noUsage.has(prefix)) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
          res.end('data: [DONE]\n\n');
          return;
        }
        const custom = replies[prefix];
        if (custom) {
          res.writeHead(custom.status, { 'content-type': 'application/json', ...(custom.headers || {}) });
          res.end(JSON.stringify(custom.body || { error: { type: 'account_error', message: 'refused' } }));
          return;
        }
        if (upstreamStatus !== 200) {
          res.writeHead(upstreamStatus, { 'content-type': 'application/json', 'retry-after': '30' });
          res.end(JSON.stringify({ error: { type: 'rate_limit_error', message: 'slow down' } }));
          return;
        }
        if (isEmbeddings) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }], usage: { prompt_tokens: embedTokens, total_tokens: embedTokens } }));
          return;
        }
        res.writeHead(200, { 'content-type': type });
        res.end(reply);
      };
      if (gate) gate.promise.then(send, send);
      else if (closeDelay) setTimeout(send, closeDelay);
      else send();
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
});

after(async () => {
  await new Promise((r) => upstream.close(r));
  if (prevData === undefined) delete process.env.KEYSMITH_DATA;
  else process.env.KEYSMITH_DATA = prevData;
  fs.rmSync(dir, { recursive: true, force: true });
});

function writeCatalogue(sources) {
  const file = path.join(dir, `catalogue-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      sources: sources.map((s) => ({
        id: `${s.adapter}-src`,
        reach: { keysmith: s.adapter },
        ...(s.group ? { group: s.group } : {}),
        limits: s.limits || {},
        models: [{ id: 'm1', tier: 'free' }],
      })),
    }),
  );
  return file;
}

function adapter(profile, prefix, extra = {}) {
  return {
    ...structuredClone(HTTP_PROFILES[profile]),
    baseUrl: `http://127.0.0.1:${upstream.address().port}/${prefix}/v1`,
    apiKey: UPSTREAM_KEY,
    ...extra,
  };
}

async function boot({ adapters, catalogue, aliases = {}, extra = {}, captureLog = false, usageOn = true, file: usageFile = null } = {}) {
  hits = [];
  const logLines = [];
  const logFn = captureLog ? (m) => logLines.push(String(m)) : () => {};
  tokenPair = { input: 3, output: 2 };
  upstreamStatus = 200;
  replies = {};
  hangs = new Set();
  streamCuts = new Set();
  usageCuts = new Map();
  noUsage = new Set();
  gate = null;
  embedTokens = 600;
  const clock = { t: Date.parse('2026-11-16T10:00:00Z') };
  const cfg = {
    auth: { enabled: true, keys: [GATEWAY_KEY] },
    ...(catalogue ? { catalogue } : {}),
    adapters: adapters || { a: adapter('tokenrouter', 'a') },
    aliases,
    ...extra,
  };
  const file = usageFile || path.join(dir, `usage-${Math.random().toString(36).slice(2)}.jsonl`);
  const usageLog = usageOn ? new UsageLog(file, { now: () => clock.t }) : null;
  const gateway = new Gateway(cfg, { log: logFn, usage: usageLog, now: () => clock.t });
  const server = createServer(gateway, cfg, { usage: usageLog, log: logFn, now: () => clock.t });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (route, body) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { authorization: `Bearer ${GATEWAY_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };
  const rows = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const hitsFor = (prefix) => hits.filter((u) => u.startsWith(`/${prefix}/`)).length;
  return { clock, gateway, post, rows, hitsFor, logLines, file, close: () => new Promise((r) => server.close(r)) };
}

function answeredRow(row) {
  return (
    row.status === 'ok' ||
    row.answered === true ||
    (row.usage && typeof row.usage === 'object' && !row.usage.reason && Number.isFinite(row.usage.input) && Number.isFinite(row.usage.output))
  );
}

function deferredGate() {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
}

const openaiTools = [{ type: 'function', function: { name: 'look', description: 'look', parameters: { type: 'object', properties: {} } } }];
const anthropicTools = [{ name: 'look', description: 'look', input_schema: { type: 'object', properties: {} } }];

const chatBody = (model, { tools = false, stream = false } = {}) => ({
  model,
  messages: [{ role: 'user', content: 'hi' }],
  stream,
  ...(tools ? { tools: openaiTools } : {}),
});
const messagesBody = (model, { tools = false, stream = false } = {}) => ({
  model,
  max_tokens: 64,
  messages: [{ role: 'user', content: 'hi' }],
  stream,
  ...(tools ? { tools: anthropicTools } : {}),
});
const responsesBody = (model, { tools = false, stream = false } = {}) => ({
  model,
  input: 'hi',
  stream,
  ...(tools ? { tools: openaiTools } : {}),
});

test('K1: requests with tools stop at the source minute limit and answer 429 with a short retry-after', async () => {
  const s = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: { requestsPerMinute: 2 } }]) });
  try {
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true })));
    assert.equal(s.hitsFor('a'), 2, 'only the first two reach the upstream');
    assert.deepEqual(results.slice(0, 2).map((r) => r.status), [200, 200]);
    for (const r of results.slice(2)) {
      assert.equal(r.status, 429, r.text);
      const wait = Number(r.headers.get('retry-after'));
      assert.ok(wait >= 1 && wait <= 60, `retry-after ${wait}`);
    }
  } finally {
    await s.close();
  }
});

test('K2: an alias passes a tool request to its next leg when the first is at its limit, streamed and not', async () => {
  const s = await boot({
    adapters: { a: adapter('tokenrouter', 'a', { priority: 1 }), b: adapter('tokenrouter', 'b', { priority: 2 }) },
    catalogue: writeCatalogue([{ adapter: 'a', limits: { requestsPerMinute: 1 } }]),
    aliases: { fast: ['a/m1', 'b/m1'] },
  });
  try {
    assert.equal((await s.post('/v1/chat/completions', chatBody('a/m1'))).status, 200);
    assert.equal(s.hitsFor('a'), 1);
    const plain = await s.post('/v1/chat/completions', chatBody('fast', { tools: true }));
    assert.equal(plain.status, 200, plain.text);
    assert.equal(s.hitsFor('a'), 1, 'the limited first leg is not asked again');
    assert.equal(s.hitsFor('b'), 1);
    const streamed = await s.post('/v1/chat/completions', chatBody('fast', { tools: true, stream: true }));
    assert.equal(streamed.status, 200, streamed.text);
    assert.equal(s.hitsFor('a'), 1);
    assert.equal(s.hitsFor('b'), 2);
  } finally {
    await s.close();
  }
});

test('K3: tokens from tool answers spend the source day and the next request is a 402 without retry-after', async () => {
  const s = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 1000 } }]) });
  try {
    tokenPair = { input: 600, output: 0 };
    assert.equal((await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }))).status, 200);
    assert.equal((await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }))).status, 200);
    const third = await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }));
    assert.equal(third.status, 402, third.text);
    assert.equal(third.headers.get('retry-after'), null);
    assert.equal(third.headers.get('x-keysmith-limit'), '1000 tokens/day');
    assert.equal(s.hitsFor('a'), 2);
    const rowSum = s.rows().filter((r) => r.adapter === 'a' && answeredRow(r)).reduce((n, r) => n + rowTokens(r).tokens, 0);
    assert.equal(rowSum, 1200);
    assert.equal(s.gateway.catalogue.state.get('a').dayTokens, rowSum);
  } finally {
    await s.close();
  }
});

test('K4: the Anthropic relay is held to the same source limits', async () => {
  const s = await boot({ adapters: { a: adapter('anthropic', 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: { requestsPerMinute: 2 } }]) });
  try {
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await s.post('/v1/messages', messagesBody('a/m1', { tools: true })));
    assert.equal(s.hitsFor('a'), 2);
    assert.deepEqual(results.slice(0, 2).map((r) => r.status), [200, 200]);
    for (const r of results.slice(2)) {
      assert.equal(r.status, 429, r.text);
      const wait = Number(r.headers.get('retry-after'));
      assert.ok(wait >= 1 && wait <= 60, `retry-after ${wait}`);
    }
  } finally {
    await s.close();
  }
  const t = await boot({ adapters: { a: adapter('anthropic', 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 1000 } }]) });
  try {
    tokenPair = { input: 600, output: 0 };
    assert.equal((await t.post('/v1/messages', messagesBody('a/m1', { tools: true }))).status, 200);
    assert.equal((await t.post('/v1/messages', messagesBody('a/m1', { tools: true }))).status, 200);
    const third = await t.post('/v1/messages', messagesBody('a/m1', { tools: true }));
    assert.equal(third.status, 402, third.text);
    assert.equal(third.headers.get('retry-after'), null);
    assert.equal(t.hitsFor('a'), 2);
    const rowSum = t.rows().filter((r) => r.adapter === 'a' && answeredRow(r)).reduce((n, r) => n + rowTokens(r).tokens, 0);
    assert.equal(rowSum, 1200);
    assert.equal(t.gateway.catalogue.state.get('a').dayTokens, rowSum);
  } finally {
    await t.close();
  }
});

test('K5: one request is one admit and one token note on every path, translated included', async () => {
  const s = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: {} }]) });
  try {
    const limiter = s.gateway.catalogue;
    let admits = 0;
    let notes = 0;
    const admit = limiter.admit.bind(limiter);
    const noteTokens = limiter.noteTokens.bind(limiter);
    limiter.admit = (id) => {
      admits += 1;
      return admit(id);
    };
    limiter.noteTokens = (id, n) => {
      notes += 1;
      return noteTokens(id, n);
    };
    const before1 = { admits, notes };
    assert.equal((await s.post('/v1/chat/completions', chatBody('a/m1'))).status, 200);
    assert.equal(admits - before1.admits, 1, 'translated: one admit');
    assert.equal(notes - before1.notes, 1, 'translated: tokens once');
    const before2 = { admits, notes };
    assert.equal((await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }))).status, 200);
    assert.equal(admits - before2.admits, 1, 'tools relay: one admit');
    assert.equal(notes - before2.notes, 1, 'tools relay: tokens once');
  } finally {
    await s.close();
  }
});

test('K6: a source without limits behaves as before and relayed bytes are unchanged', async () => {
  const s = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: {} }]) });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }))).status, 200);
    assert.equal(s.hitsFor('a'), 5);
    const expected = JSON.stringify({ ...OPENAI_NO_TOOLS, usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
    const r = await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }));
    assert.equal(r.text, expected, 'the relayed answer is byte for byte the upstream body');
  } finally {
    await s.close();
  }
});

test('K7: an upstream 429 on a relay cools the source down just as it does on the translated path', async () => {
  const s = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: { requestsPerDay: 10 } }]) });
  try {
    upstreamStatus = 429;
    const first = await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }));
    assert.equal(first.status, 429, first.text);
    assert.equal(s.hitsFor('a'), 1);
    upstreamStatus = 200;
    const refused = await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }));
    assert.equal(refused.status, 429, refused.text);
    assert.ok(Number(refused.headers.get('retry-after')) >= 1);
    assert.equal(s.hitsFor('a'), 1, 'the cooling source is not asked again');
    s.clock.t += 31_000;
    const after = await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }));
    assert.equal(after.status, 200, after.text);
    assert.equal(s.hitsFor('a'), 2);
  } finally {
    await s.close();
  }
});

test('K8: the source limits hold on every face that may carry tools, streamed or not (the matrix)', async () => {
  const paths = [
    { name: 'openai chat', route: '/v1/chat/completions', body: chatBody, profile: 'tokenrouter', toolsRefused: false },
    { name: 'anthropic messages', route: '/v1/messages', body: messagesBody, profile: 'anthropic', toolsRefused: false },
    { name: 'openai responses', route: '/v1/responses', body: responsesBody, profile: 'tokenrouter', toolsRefused: true },
    { name: 'anthropic wire on chat', route: '/v1/chat/completions', body: chatBody, profile: 'anthropic', toolsRefused: true },
    { name: 'openai wire on messages', route: '/v1/messages', body: messagesBody, profile: 'tokenrouter', toolsRefused: true },
  ];
  const limits = [
    { name: 'rpm', limits: { requestsPerMinute: 2 }, attempts: 4, hits: 2, status: 429, retry: true },
    { name: 'rpd', limits: { requestsPerDay: 2 }, attempts: 4, hits: 2, status: 402, retry: false },
    { name: 'tpd', limits: { tokensPerDay: 1000 }, pair: { input: 600, output: 0 }, attempts: 3, hits: 2, status: 402, retry: false },
  ];
  for (const p of paths) {
    for (const limit of limits) {
      for (const tools of [false, true]) {
        for (const stream of [false, true]) {
          const label = `${p.name} / ${limit.name} / tools=${tools} / stream=${stream}`;
          const s = await boot({ adapters: { a: adapter(p.profile, 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: limit.limits }]) });
          try {
            if (limit.pair) tokenPair = limit.pair;
            const body = p.body('a/m1', { tools, stream });
            if (p.toolsRefused && tools) {
              const r = await s.post(p.route, body);
              assert.equal(r.status, 400, `${label}: ${r.text}`);
              assert.equal(s.hitsFor('a'), 0, `${label}: the upstream is never asked`);
              continue;
            }
            const results = [];
            for (let i = 0; i < limit.attempts; i++) results.push(await s.post(p.route, body));
            assert.equal(s.hitsFor('a'), limit.hits, `${label}: upstream hits`);
            assert.deepEqual(results.slice(0, limit.hits).map((r) => r.status), Array(limit.hits).fill(200), `${label}: allowed`);
            for (const r of results.slice(limit.hits)) {
              assert.equal(r.status, limit.status, `${label}: ${r.text}`);
              if (limit.retry) {
                const wait = Number(r.headers.get('retry-after'));
                assert.ok(wait >= 1 && wait <= 60, `${label}: retry-after ${wait}`);
              } else {
                assert.equal(r.headers.get('retry-after'), null, `${label}: no retry-after`);
              }
            }
          } finally {
            await s.close();
          }
        }
      }
    }
  }
});

const groupAdapters = () => ({
  a: adapter('tokenrouter', 'a', { priority: 1 }),
  b: adapter('tokenrouter', 'b', { priority: 2 }),
  c: adapter('tokenrouter', 'c', { priority: 3 }),
});

const groupCatalogue = () =>
  writeCatalogue([
    { adapter: 'a', group: 'g1', limits: {} },
    { adapter: 'b', group: 'g1', limits: {} },
    { adapter: 'c', limits: {} },
  ]);

const accountRefused = (status, message = 'account closed') => ({
  status,
  body: { error: { type: 'account_error', message } },
});

test('R1: classifier tokens spend the source day, so the tenth request asks it only three times', async () => {
  const s = await boot({
    adapters: { b: adapter('tokenrouter', 'b'), c: adapter('tokenrouter', 'c') },
    catalogue: writeCatalogue([{ adapter: 'c', limits: { tokensPerDay: 6000 } }]),
    extra: {
      virtualModels: {
        'auto/limits': {
          classifier: 'c/m1',
          tiers: { simple: ['b/m1'], medium: ['b/m1'], complex: ['b/m1'] },
        },
      },
    },
  });
  try {
    tokenPair = { input: 1500, output: 500 };
    const statuses = [];
    for (let i = 0; i < 10; i++) {
      const r = await s.post('/v1/chat/completions', {
        model: 'auto/limits',
        messages: [{ role: 'user', content: `question ${i}` }],
      });
      statuses.push(r.status);
      await s.gateway.settleClassifierCalls();
    }
    assert.deepEqual(statuses, Array(10).fill(200), 'every request is answered by the fallback tier');
    assert.equal(s.hitsFor('c'), 3, '6000 tokens/day at 2000 a classifier call: three asks');
    assert.equal(s.hitsFor('b'), 10, 'the requests after that are labelled medium unasked');
    const rowSum = s.rows().filter((row) => row.adapter === 'c' && answeredRow(row)).reduce((n, row) => n + rowTokens(row).tokens, 0);
    assert.equal(s.gateway.catalogue.state.get('c').dayTokens, rowSum, 'the refused classifier calls add no tokens');
    assert.equal(rowSum, 6000);
  } finally {
    await s.close();
  }
});

test('R2: embeddings go through the source door (minute and day limits) like the other routes', async () => {
  const s = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: { requestsPerMinute: 2 } }]) });
  try {
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await s.post('/v1/embeddings', { model: 'a/m1', input: `text ${i}` }));
    assert.equal(s.hitsFor('a'), 2, 'only the first two embeddings reach the upstream');
    assert.deepEqual(results.slice(0, 2).map((r) => r.status), [200, 200]);
    for (const r of results.slice(2)) {
      assert.equal(r.status, 429, r.text);
      const wait = Number(r.headers.get('retry-after'));
      assert.ok(wait >= 1 && wait <= 60, `retry-after ${wait}`);
    }
  } finally {
    await s.close();
  }
  const t = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 1000 } }]) });
  try {
    embedTokens = 600;
    assert.equal((await t.post('/v1/embeddings', { model: 'a/m1', input: 'x' })).status, 200);
    assert.equal((await t.post('/v1/embeddings', { model: 'a/m1', input: 'y' })).status, 200);
    const third = await t.post('/v1/embeddings', { model: 'a/m1', input: 'z' });
    assert.equal(third.status, 402, third.text);
    assert.equal(third.headers.get('retry-after'), null);
    assert.equal(t.hitsFor('a'), 2, 'embeddings are refused before the upstream answers');
  } finally {
    await t.close();
  }
});

test('R3: an upstream 429 passes through a limit-less relay/embeddings source without closing it; a source with limits closes', async () => {
  const s = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: {} }]) });
  try {
    upstreamStatus = 429;
    const first = await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }));
    assert.equal(first.status, 429, first.text);
    assert.equal(s.hitsFor('a'), 1);
    upstreamStatus = 200;
    const second = await s.post('/v1/chat/completions', chatBody('a/m1', { tools: true }));
    assert.equal(second.status, 200, second.text);
    assert.equal(s.hitsFor('a'), 2, 'a source without limits is not held by the upstream 429');
  } finally {
    await s.close();
  }
  const e = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: {} }]) });
  try {
    upstreamStatus = 429;
    assert.equal((await e.post('/v1/embeddings', { model: 'a/m1', input: 'x' })).status, 429);
    upstreamStatus = 200;
    assert.equal((await e.post('/v1/embeddings', { model: 'a/m1', input: 'y' })).status, 200);
    assert.equal(e.hitsFor('a'), 2, 'embeddings on a limit-less source go upstream again');
  } finally {
    await e.close();
  }
  const l = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: { requestsPerDay: 10 } }]) });
  try {
    upstreamStatus = 429;
    assert.equal((await l.post('/v1/chat/completions', chatBody('a/m1', { tools: true }))).status, 429);
    upstreamStatus = 200;
    const refused = await l.post('/v1/chat/completions', chatBody('a/m1', { tools: true }));
    assert.equal(refused.status, 429, refused.text);
    assert.ok(Number(refused.headers.get('retry-after')) >= 1);
    assert.equal(l.hitsFor('a'), 1, 'a source with limits closes after the upstream 429');
  } finally {
    await l.close();
  }
  const ar = await boot({ adapters: { a: adapter('anthropic', 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: {} }]) });
  try {
    upstreamStatus = 429;
    assert.equal((await ar.post('/v1/messages', messagesBody('a/m1', { tools: true }))).status, 429);
    upstreamStatus = 200;
    assert.equal((await ar.post('/v1/messages', messagesBody('a/m1', { tools: true }))).status, 200);
    assert.equal(ar.hitsFor('a'), 2, 'the Anthropic relay on a limit-less source is not held by the upstream 429');
  } finally {
    await ar.close();
  }
  const al = await boot({ adapters: { a: adapter('anthropic', 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: { requestsPerDay: 10 } }]) });
  try {
    upstreamStatus = 429;
    assert.equal((await al.post('/v1/messages', messagesBody('a/m1', { tools: true }))).status, 429);
    upstreamStatus = 200;
    const refused = await al.post('/v1/messages', messagesBody('a/m1', { tools: true }));
    assert.equal(refused.status, 429, refused.text);
    assert.ok(Number(refused.headers.get('retry-after')) >= 1);
    assert.equal(al.hitsFor('a'), 1, 'the Anthropic relay on a source with limits closes after the upstream 429');
  } finally {
    await al.close();
  }
  const tr = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: {} }]) });
  try {
    upstreamStatus = 429;
    assert.equal((await tr.post('/v1/chat/completions', chatBody('a/m1'))).status, 429);
    upstreamStatus = 200;
    assert.equal((await tr.post('/v1/chat/completions', chatBody('a/m1'))).status, 429);
    assert.equal(tr.hitsFor('a'), 1, 'the translated path closes as today, limits or not');
  } finally {
    await tr.close();
  }
});

test('R4: a request admitted before midnight and answered after it counts once in the new day', async () => {
  const s = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 10_000 } }]) });
  try {
    tokenPair = { input: 600, output: 0 };
    s.clock.t = new Date(2026, 10, 16, 23, 59, 50).getTime();
    gate = deferredGate();
    const pending = s.post('/v1/chat/completions', chatBody('a/m1'));
    while (s.hitsFor('a') === 0) await new Promise((r) => setTimeout(r, 5));
    s.clock.t = new Date(2026, 10, 17, 0, 0, 5).getTime();
    gate.resolve();
    gate = null;
    const r = await pending;
    assert.equal(r.status, 200, r.text);
    const rowSum = s.rows().filter((row) => row.adapter === 'a' && answeredRow(row)).reduce((n, row) => n + rowTokens(row).tokens, 0);
    assert.equal(rowSum, 600, 'the answer is one row of the new day');
    assert.equal(s.gateway.catalogue.state.get('a').dayTokens, rowSum, 'the new day seeds without double-counting the row that just crossed midnight');
  } finally {
    await s.close();
  }
});

test('R5: an account refusal closes its group for the walk; no leg left answers 402 without retry-after', async () => {
  const statuses = [
    { name: '402', reply: accountRefused(402) },
    { name: '403', reply: accountRefused(403) },
    { name: 'quota 429', reply: accountRefused(429, 'billing quota exhausted') },
  ];
  for (const status of statuses) {
    for (const tools of [false, true]) {
      for (const stream of [false, true]) {
        const label = `${status.name} / tools=${tools} / stream=${stream}`;
        const s = await boot({ adapters: groupAdapters(), catalogue: groupCatalogue(), aliases: { grp: ['a/m1', 'b/m1', 'c/m1'] } });
        try {
          replies = { a: status.reply };
          const r = await s.post('/v1/chat/completions', chatBody('grp', { tools, stream }));
          assert.equal(r.status, 200, `${label}: ${r.text}`);
          assert.equal(s.hitsFor('a'), 1, `${label}: the refused leg was asked once`);
          assert.equal(s.hitsFor('b'), 0, `${label}: the rest of the group is passed by after the refusal`);
          assert.equal(s.hitsFor('c'), 1, `${label}: a leg outside the group answers`);
          const later = await s.post('/v1/chat/completions', chatBody('grp', { tools, stream }));
          assert.equal(later.status, 200, `${label}: later request ${later.text}`);
          assert.equal(s.hitsFor('a'), 1, `${label}: a later alias request makes no new hit on one`);
          assert.equal(s.hitsFor('b'), 0, `${label}: a later alias request makes no new hit on two`);
          assert.equal(s.hitsFor('c'), 2, `${label}: the open leg answers again`);
        } finally {
          await s.close();
        }
      }
    }
  }

  for (const form of ['seconds', 'date']) {
    const s = await boot({ adapters: groupAdapters(), catalogue: groupCatalogue(), aliases: { grp: ['a/m1', 'b/m1', 'c/m1'] } });
    try {
      const retryAfter = form === 'seconds' ? '30' : new Date(s.clock.t + 30_000).toUTCString();
      replies = { a: { status: 402, headers: { 'retry-after': retryAfter }, body: { error: { type: 'account_error', message: 'account closed' } } } };
      assert.equal((await s.post('/v1/chat/completions', chatBody('grp'))).status, 200);
      assert.equal(s.hitsFor('a'), 1);
      replies = {};
      s.clock.t += 31_000;
      const again = await s.post('/v1/chat/completions', chatBody('grp'));
      assert.equal(again.status, 200, `${form} retry-after: ${again.text}`);
      assert.equal(s.hitsFor('a'), 2, `${form} retry-after: one is asked again after it passes`);
      assert.equal(s.hitsFor('c'), 1, `${form} retry-after: the open leg is not asked once one answers`);
    } finally {
      await s.close();
    }
  }

  const logged = await boot({ adapters: groupAdapters(), catalogue: groupCatalogue(), aliases: { grp: ['a/m1', 'b/m1', 'c/m1'] }, captureLog: true });
  try {
    replies = { a: accountRefused(429, 'billing quota exhausted') };
    assert.equal((await logged.post('/v1/chat/completions', chatBody('grp'))).status, 200);
    assert.equal((await logged.post('/v1/chat/completions', chatBody('grp'))).status, 200);
    const closing = logged.logLines.filter((line) => /catalogue: source .* closed after an account refusal/.test(line));
    assert.equal(closing.length, 1, 'one closing line');
    for (const line of closing) assert.doesNotMatch(line, /billing|quota exhausted|account closed/i, 'the closing line never holds the provider\'s text');
  } finally {
    await logged.close();
  }

  const failures = [
    { name: 'overload 429', reply: { status: 429, body: { error: { type: 'rate_limit_error', message: 'cache-only admission rejected a cold, unavailable, or overloaded request' } } } },
    { name: '503', reply: { status: 503, body: { error: { type: 'upstream_error', message: 'unavailable' } } } },
    { name: 'timeout', hang: true },
  ];
  for (const failure of failures) {
    const s = await boot({
      adapters: { a: adapter('tokenrouter', 'a', { timeoutMs: 50 }), b: adapter('tokenrouter', 'b') },
      catalogue: groupCatalogue(),
      aliases: { pair: ['a/m1', 'b/m1'] },
    });
    try {
      if (failure.hang) hangs.add('a');
      else replies = { a: failure.reply };
      const r = await s.post('/v1/chat/completions', chatBody('pair', { tools: true }));
      assert.equal(r.status, 200, `${failure.name}: ${r.text}`);
      assert.equal(s.hitsFor('a'), 1, `${failure.name}: the first leg was asked`);
      assert.equal(s.hitsFor('b'), 1, `${failure.name}: the next leg answers`);
    } finally {
      await s.close();
    }
  }

  const noGroupCases = [
    ...statuses,
    ...failures,
  ];
  for (const failure of noGroupCases) {
    for (const tools of [false, true]) {
      const s = await boot({
        adapters: { a: adapter('tokenrouter', 'a', { timeoutMs: 50 }), b: adapter('tokenrouter', 'b') },
        catalogue: writeCatalogue([{ adapter: 'a', limits: {} }, { adapter: 'b', limits: {} }]),
        aliases: { pair: ['a/m1', 'b/m1'] },
      });
      try {
        if (failure.hang) hangs.add('a');
        else replies = { a: failure.reply };
        const r = await s.post('/v1/chat/completions', chatBody('pair', { tools }));
        assert.equal(r.status, 200, `${failure.name} without group / tools=${tools}: ${r.text}`);
        assert.ok(s.hitsFor('a') >= 1, `${failure.name} without group / tools=${tools}: the first leg was asked`);
        assert.equal(s.hitsFor('b'), 1, `${failure.name} without group / tools=${tools}: the next leg answers as today`);
      } finally {
        await s.close();
      }
    }
  }

  const empty = await boot({
    adapters: groupAdapters(),
    catalogue: groupCatalogue(),
    aliases: { pair: ['a/m1', 'b/m1'] },
  });
  try {
    replies = { a: { status: 402, headers: { 'retry-after': '30' }, body: { error: { type: 'account_error', message: 'account closed' } } } };
    const r = await empty.post('/v1/chat/completions', chatBody('pair'));
    assert.equal(r.status, 402, r.text);
    assert.equal(r.headers.get('retry-after'), null, 'a spent account answers as a spent day does');
    assert.equal(empty.hitsFor('a'), 1);
    assert.equal(empty.hitsFor('b'), 0);
  } finally {
    await empty.close();
  }

  const faces = [
    { name: 'chat plain', profile: 'tokenrouter', route: '/v1/chat/completions', body: (m) => chatBody(m) },
    { name: 'chat streamed', profile: 'tokenrouter', route: '/v1/chat/completions', body: (m) => chatBody(m, { stream: true }) },
    { name: 'chat tools', profile: 'tokenrouter', route: '/v1/chat/completions', body: (m) => chatBody(m, { tools: true }) },
    { name: 'messages plain', profile: 'anthropic', route: '/v1/messages', body: (m) => messagesBody(m) },
    { name: 'messages tools', profile: 'anthropic', route: '/v1/messages', body: (m) => messagesBody(m, { tools: true }) },
    { name: 'responses', profile: 'tokenrouter', route: '/v1/responses', body: (m) => responsesBody(m) },
    { name: 'embeddings', profile: 'tokenrouter', route: '/v1/embeddings', body: (m) => ({ model: m, input: 'x' }) },
  ];
  for (const face of faces) {
    const s = await boot({
      adapters: { a: adapter(face.profile, 'a'), b: adapter(face.profile, 'b') },
      catalogue: groupCatalogue(),
    });
    try {
      replies = { a: accountRefused(403) };
      const first = await s.post(face.route, face.body('a/m1'));
      assert.equal(first.status, 403, `${face.name}: first keeps the provider's status: ${first.text}`);
      assert.equal(s.hitsFor('a'), 1, `${face.name}: the first request is sent`);
      const second = await s.post(face.route, face.body('a/m1'));
      assert.equal(second.status, 402, `${face.name}: second is refused locally: ${second.text}`);
      assert.equal(second.headers.get('retry-after'), null, `${face.name}: no retry-after`);
      assert.equal(s.hitsFor('a'), 1, `${face.name}: nothing is sent`);
      const other = await s.post(face.route, face.body('b/m1'));
      assert.equal(other.status, 200, `${face.name}: another source of the group is served: ${other.text}`);
      assert.equal(s.hitsFor('b'), 1, `${face.name}: the other source answered`);
    } finally {
      await s.close();
    }
  }
});

test('R6: a classifier account refusal closes its group, so the request walks past its closed legs', async () => {
  const statuses = [
    { name: '402', reply: accountRefused(402) },
    { name: '403', reply: accountRefused(403) },
    { name: 'quota 429', reply: accountRefused(429, 'billing quota exhausted') },
  ];
  for (const status of statuses) {
    const s = await boot({
      adapters: groupAdapters(),
      catalogue: groupCatalogue(),
      extra: {
        virtualModels: {
          'auto/limits': {
            classifier: 'a/m1',
            tiers: { simple: ['c/m1'], medium: ['a/m1', 'b/m1', 'c/m1'], complex: ['c/m1'] },
          },
        },
      },
    });
    try {
      replies = { a: status.reply };
      const r = await s.post('/v1/chat/completions', {
        model: 'auto/limits',
        messages: [{ role: 'user', content: 'question' }],
      });
      assert.equal(r.status, 200, `${status.name}: the request is answered past the closed legs: ${r.text}`);
      assert.equal(s.hitsFor('a'), 1, `${status.name}: only the classifier asked the refused account`);
      assert.equal(s.hitsFor('b'), 0, `${status.name}: the rest of the group is passed by`);
      assert.equal(s.hitsFor('c'), 1, `${status.name}: the open leg answers`);
      await s.gateway.settleClassifierCalls();
      const rows = s.rows();
      assert.ok(rows.some((row) => row.purpose === 'classifier' && row.adapter === 'a' && row.status === 'error'), `${status.name}: the refusal is written to its row`);
      assert.equal(s.gateway.catalogue.state.get('a').dayTokens, 0, `${status.name}: a refused classifier call adds no tokens`);
    } finally {
      await s.close();
    }
  }
});

test('R7: a classifier whose group is closed is not asked, so the request is labelled medium unasked', async () => {
  const boots = (catalogue, classifier = 'b/m1') =>
    boot({
      adapters: groupAdapters(),
      catalogue,
      extra: {
        virtualModels: {
          'auto/limits': { classifier, tiers: { simple: ['a/m1'], medium: ['a/m1', 'b/m1', 'c/m1'], complex: ['a/m1'] } },
        },
      },
    });
  const ask = (s, text, extra = {}) =>
    s.post('/v1/chat/completions', { model: 'auto/limits', messages: [{ role: 'user', content: text }], ...extra });
  const classifierRows = (s, id) => s.rows().filter((row) => row.purpose === 'classifier' && row.adapter === id);

  const requests = [
    { name: 'plain', extra: {} },
    { name: 'streamed', extra: { stream: true } },
    { name: 'tools', extra: { tools: openaiTools } },
  ];
  for (const refusal of [accountRefused(402), accountRefused(403), accountRefused(429, 'billing quota exhausted')]) {
    for (const req of requests) {
      const label = `${refusal.status} ${req.name}`;
      const s = await boots(groupCatalogue());
      try {
        replies = { a: refusal };
        await s.post('/v1/chat/completions', chatBody('a/m1'));
        assert.equal(s.hitsFor('a'), 1, `${label}: a direct request met the refusal`);
        const r = await ask(s, `question ${req.name}`, req.extra);
        await s.gateway.settleClassifierCalls();
        assert.equal(r.status, 200, `${label}: ${r.text}`);
        assert.equal(s.hitsFor('b'), 0, `${label}: the closed group's other account is not asked, as a classifier either`);
        assert.equal(s.hitsFor('a'), 1, `${label}: nor is the refusing one`);
        assert.equal(s.hitsFor('c'), 1, `${label}: the open leg of the medium tier answers`);
        assert.equal(classifierRows(s, 'b').length, 0, `${label}: no classifier row for a call that was not made`);
      } finally {
        await s.close();
      }
    }
  }

  // The closing ends with its retry-after: the classifier is asked again.
  const ends = await boots(groupCatalogue());
  try {
    replies = { a: { ...accountRefused(403), headers: { 'retry-after': '30' } } };
    await ends.post('/v1/chat/completions', chatBody('a/m1'));
    ends.clock.t += 29_000;
    const route = await ends.gateway.routeVirtual('auto/limits', { prompt: 'still closed' });
    assert.equal(route.label, 'medium');
    assert.match(route.baseReason, /^classifier_unavailable/);
    assert.equal(ends.hitsFor('b'), 0, 'closed until the retry-after');
    ends.clock.t += 2_000;
    await ends.gateway.routeVirtual('auto/limits', { prompt: 'open again' });
    await ends.gateway.settleClassifierCalls();
    assert.equal(ends.hitsFor('b'), 1, 'asked again once it is over');
  } finally {
    await ends.close();
  }

  // Controls: a classifier outside the closed group, and sources without a group, are asked as before.
  const controls = [
    { name: 'outside the group', catalogue: groupCatalogue(), classifier: 'c/m1', id: 'c' },
    { name: 'no group', catalogue: writeCatalogue(['a', 'b', 'c'].map((id) => ({ adapter: id, limits: {} }))), classifier: 'b/m1', id: 'b' },
    { name: 'no catalogue', catalogue: undefined, classifier: 'b/m1', id: 'b' },
  ];
  for (const c of controls) {
    const s = await boots(c.catalogue, c.classifier);
    try {
      replies = { a: accountRefused(403) };
      await s.post('/v1/chat/completions', chatBody('a/m1'));
      await s.gateway.routeVirtual('auto/limits', { prompt: 'question' });
      await s.gateway.settleClassifierCalls();
      assert.equal(s.hitsFor(c.id), 1, `${c.name}: the classifier is asked`);
    } finally {
      await s.close();
    }
  }
});

test('S1: a row counts when the provider answered; a refusal before it counts nothing', async () => {
  const relayFaces = [
    { name: 'chat relay', adapters: { a: adapter('tokenrouter', 'a') }, route: '/v1/chat/completions', body: (m) => chatBody(m, { tools: true, stream: true }) },
    { name: 'messages relay', adapters: { a: adapter('anthropic', 'a') }, route: '/v1/messages', body: (m) => messagesBody(m, { tools: true, stream: true }) },
  ];
  for (const face of relayFaces) {
    const s = await boot({ adapters: face.adapters, catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 100_000 } }]) });
    try {
      streamCuts.add('a');
      await s.post(face.route, face.body('a/m1'));
      const row = s.rows().at(-1);
      assert.equal(row.status, 'error', `${face.name}: the cut answer is an error row`);
      assert.equal(row.answered, true, `${face.name}: the row carries the mark that an answer had begun`);
      const n = rowTokens(row).tokens;
      assert.ok(n > 0, `${face.name}: the cut answer is an estimate, not zero`);
      assert.equal(s.gateway.catalogue.state.get('a').dayTokens, n, `${face.name}: the day counts the row's estimate`);
      assert.equal(s.gateway.catalogue.state.get('a').monthTokens, n, `${face.name}: the month counts the row's estimate`);
    } finally {
      await s.close();
    }
  }

  const faces = [
    { name: 'chat', profile: 'tokenrouter', route: '/v1/chat/completions', body: (m) => chatBody(m) },
    { name: 'messages', profile: 'anthropic', route: '/v1/messages', body: (m) => messagesBody(m) },
    { name: 'responses', profile: 'tokenrouter', route: '/v1/responses', body: (m) => responsesBody(m) },
  ];
  for (const face of faces) {
    for (const status of [402, 403, 429]) {
      const s = await boot({ adapters: { a: adapter(face.profile, 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 100_000 } }]) });
      try {
        replies = { a: { status, body: { error: { type: 'account_error', message: 'refused' } } } };
        const r = await s.post(face.route, face.body('a/m1'));
        assert.notEqual(r.status, 200, `${face.name} ${status}: refused`);
        assert.equal(s.rows().at(-1).status, 'error', `${face.name} ${status}: the row is an error`);
        assert.equal(s.gateway.catalogue.state.get('a').dayTokens, 0, `${face.name} ${status}: a refused row adds no day tokens`);
        assert.equal(s.gateway.catalogue.state.get('a').monthTokens, 0, `${face.name} ${status}: a refused row adds no month tokens`);
      } finally {
        await s.close();
      }
    }

    const s = await boot({ adapters: { a: adapter(face.profile, 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 5 } }]) });
    try {
      tokenPair = { input: 5, output: 0 };
      const first = await s.post(face.route, face.body('a/m1'));
      assert.equal(first.status, 200, `${face.name} local: first answer ${first.text}`);
      const spent = s.gateway.catalogue.state.get('a').dayTokens;
      assert.equal(spent, 5, `${face.name} local: the answer spends the day`);
      const second = await s.post(face.route, face.body('a/m1'));
      assert.notEqual(second.status, 200, `${face.name} local: the second is refused`);
      assert.equal(s.hitsFor('a'), 1, `${face.name} local: the refusal is local`);
      assert.equal(s.gateway.catalogue.state.get('a').dayTokens, spent, `${face.name} local: the local refusal adds no day tokens`);
      assert.equal(s.gateway.catalogue.state.get('a').monthTokens, spent, `${face.name} local: the local refusal adds no month tokens`);
    } finally {
      await s.close();
    }
  }
});

test('S2: every source is charged the tokens its own leg spent, live and after a restart', async () => {
  const adapters = {
    a: adapter('tokenrouter', 'a'),
    b: adapter('tokenrouter', 'b'),
    c: adapter('tokenrouter', 'c'),
    d: adapter('tokenrouter', 'd'),
  };
  const catalogue = writeCatalogue([
    { adapter: 'a', limits: {} },
    { adapter: 'b', limits: {} },
    { adapter: 'c', limits: {} },
    { adapter: 'd', limits: {} },
  ]);
  const aliases = { pair: ['a/m1', 'b/m1'] };
  const s = await boot({ adapters, catalogue, aliases });
  try {
    tokenPair = { input: 5, output: 0 };
    usageCuts.set('a', 600);
    const r = await s.post('/v1/chat/completions', chatBody('pair'));
    assert.equal(r.status, 200, r.text);
    const row = s.rows().at(-1);
    assert.equal(row.adapter, 'b', 'the answering leg owns the row');
    assert.equal(row.failedLegs.length, 1, 'the failed leg rides on the row');
    assert.equal(row.failedLegs[0].target, 'a/m1');
    assert.equal(row.failedLegs[0].usage.input, 600, 'the failed leg reports its own tokens');
    assert.equal(s.gateway.catalogue.state.get('a').dayTokens, 600, 'the failed leg is charged to its source');
    assert.equal(s.gateway.catalogue.state.get('b').dayTokens, 5, 'the answer is charged to its source, not the failed leg\'s');

    streamCuts.add('c');
    await s.post('/v1/chat/completions', chatBody('c/m1', { tools: true, stream: true }));
    const cutRow = s.rows().at(-1);
    assert.equal(cutRow.status, 'error');
    assert.equal(cutRow.answered, true);
    const cutTokens = rowTokens(cutRow).tokens;
    assert.equal(s.gateway.catalogue.state.get('c').dayTokens, cutTokens, 'a cut relay is charged its estimate');

    noUsage.add('d');
    const ok = await s.post('/v1/chat/completions', chatBody('d/m1'));
    assert.equal(ok.status, 200, ok.text);
    const okRow = s.rows().at(-1);
    assert.equal(okRow.status, 'ok');
    assert.equal(okRow.usage, null, 'the answer reports no token counts');
    const okTokens = rowTokens(okRow).tokens;
    assert.ok(okTokens > 0);
    assert.equal(s.gateway.catalogue.state.get('d').dayTokens, okTokens, 'an ok row without counts is charged its estimate');

    const live = {};
    for (const id of ['a', 'b', 'c', 'd']) {
      const st = s.gateway.catalogue.state.get(id);
      live[id] = { day: st.dayTokens, month: st.monthTokens };
    }

    const restarted = await boot({ adapters, catalogue, aliases, file: s.file });
    try {
      for (const id of ['a', 'b', 'c', 'd']) {
        const st = restarted.gateway.catalogue._st(id);
        assert.equal(restarted.gateway.catalogue._dayTokens(id, st, restarted.clock.t), live[id].day, `restart: ${id} keeps its day tokens`);
        assert.equal(restarted.gateway.catalogue._monthTokens(id, st, restarted.clock.t), live[id].month, `restart: ${id} keeps its month tokens`);
      }
    } finally {
      await restarted.close();
    }
  } finally {
    await s.close();
  }
});

test('S3: the source limits count with usage off, classifier refusal and plain answer alike', async () => {
  const s = await boot({
    adapters: groupAdapters(),
    catalogue: groupCatalogue(),
    usageOn: false,
    extra: {
      virtualModels: {
        'auto/limits': {
          classifier: 'a/m1',
          tiers: { simple: ['c/m1'], medium: ['a/m1', 'b/m1', 'c/m1'], complex: ['c/m1'] },
        },
      },
    },
  });
  try {
    replies = { a: accountRefused(402) };
    const r = await s.post('/v1/chat/completions', {
      model: 'auto/limits',
      messages: [{ role: 'user', content: 'question' }],
    });
    assert.equal(r.status, 200, `usage off: the request is answered past the closed legs: ${r.text}`);
    assert.equal(s.hitsFor('a'), 1, 'usage off: only the classifier asked the refused account');
    assert.equal(s.hitsFor('b'), 0, 'usage off: the rest of the group is passed by');
    assert.equal(s.hitsFor('c'), 1, 'usage off: the open leg answers');
    await s.gateway.settleClassifierCalls();
  } finally {
    await s.close();
  }

  const plain = await boot({ catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 5 } }]), usageOn: false });
  try {
    tokenPair = { input: 5, output: 0 };
    const first = await plain.post('/v1/chat/completions', chatBody('a/m1'));
    assert.equal(first.status, 200, first.text);
    assert.equal(plain.gateway.catalogue.state.get('a').dayTokens, 5, 'usage off: the plain answer still spends the source day');
    const second = await plain.post('/v1/chat/completions', chatBody('a/m1'));
    assert.notEqual(second.status, 200, 'usage off: the spent day still refuses');
    assert.equal(plain.hitsFor('a'), 1, 'usage off: the second request is refused locally');
  } finally {
    await plain.close();
  }
});

test('S4: a grouped source keeps its upstream 402 on the translated faces; an ungrouped one stays 502', async () => {
  const faces = [
    { name: 'chat', profile: 'tokenrouter', route: '/v1/chat/completions', body: (m) => chatBody(m) },
    { name: 'messages', profile: 'anthropic', route: '/v1/messages', body: (m) => messagesBody(m) },
    { name: 'responses', profile: 'tokenrouter', route: '/v1/responses', body: (m) => responsesBody(m) },
  ];
  for (const face of faces) {
    for (const grouped of [true, false]) {
      const catalogue = grouped
        ? writeCatalogue([{ adapter: 'a', group: 'g1', limits: {} }])
        : writeCatalogue([{ adapter: 'a', limits: {} }]);
      const s = await boot({ adapters: { a: adapter(face.profile, 'a') }, catalogue });
      try {
        replies = { a: { ...accountRefused(402), headers: { 'retry-after': '30' } } };
        const r = await s.post(face.route, face.body('a/m1'));
        assert.equal(r.status, grouped ? 402 : 502, `${face.name} grouped=${grouped}: ${r.text}`);
        if (grouped) {
          assert.match(r.text, /quota_exceeded_error/, `${face.name}: the refusal names the quota`);
          assert.equal(r.headers.get('retry-after'), null, `${face.name}: the account refusal drops retry-after`);
        }
      } finally {
        await s.close();
      }
    }
  }
});

test('S5: a refused group in tool history is answered as a spent account, and an outside leg still answers', async () => {
  const adapters = {
    a: adapter('anthropic', 'a'),
    b: adapter('anthropic', 'b'),
    c: adapter('anthropic', 'c'),
  };
  const historyBody = (model) => ({
    model,
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'look', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'done' },
    ],
  });
  const cases = [
    { name: 'pair', alias: ['a/m1', 'b/m1'], status: 402 },
    { name: 'trio', alias: ['a/m1', 'b/m1', 'c/m1'], status: 200 },
  ];
  for (const c of cases) {
    const s = await boot({ adapters, catalogue: groupCatalogue(), aliases: { [c.name]: c.alias } });
    try {
      replies = { a: accountRefused(402) };
      const r = await s.post('/v1/chat/completions', historyBody(c.name));
      assert.equal(r.status, c.status, `${c.name}: ${r.text}`);
      assert.equal(s.hitsFor('a'), 1, `${c.name}: the refused leg was asked once`);
      assert.equal(s.hitsFor('b'), 0, `${c.name}: the rest of the group is passed by`);
      if (c.status === 402) {
        assert.match(r.text, /no other source of its group answers/, `${c.name}: the answer is the spent-account one`);
        assert.equal(r.headers.get('retry-after'), null);
      } else {
        assert.equal(s.hitsFor('c'), 1, `${c.name}: the open leg answers`);
      }
    } finally {
      await s.close();
    }
  }
});

test('T1: a cut answer whose usage is a 0/0 placeholder counts its bytes, live and after a restart', async () => {
  const faces = [
    { name: 'chat through an anthropic-wire source', route: '/v1/chat/completions', body: (m) => chatBody(m, { stream: true }) },
    { name: 'Anthropic relay', route: '/v1/messages', body: (m) => messagesBody(m, { tools: true, stream: true }) },
  ];
  for (const face of faces) {
    const catalogue = writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 100_000 } }]);
    const s = await boot({ adapters: { a: adapter('anthropic', 'a') }, catalogue });
    try {
      streamCuts.add('a');
      await s.post(face.route, face.body('a/m1'));
      const row = s.rows().at(-1);
      assert.equal(row.status, 'error', `${face.name}: the cut answer is an error row`);
      assert.equal(row.answered, true, `${face.name}: the row marks that an answer had begun`);
      assert.ok(row.usage && row.usage.input === 0 && row.usage.output === 0, `${face.name}: the row keeps the 0/0 placeholder usage`);
      const byteEstimate = Math.max(1, Math.ceil(((row.bytesIn || 0) + (row.bytesOut || 0)) / 4));
      assert.equal(s.gateway.catalogue.state.get('a').dayTokens, byteEstimate, `${face.name}: the day counts the row's byte estimate`);
      assert.equal(s.gateway.catalogue.state.get('a').monthTokens, byteEstimate, `${face.name}: the month counts the row's byte estimate`);
      const restarted = await boot({ adapters: { a: adapter('anthropic', 'a') }, catalogue, file: s.file });
      try {
        const st = restarted.gateway.catalogue._st('a');
        assert.equal(restarted.gateway.catalogue._dayTokens('a', st, restarted.clock.t), byteEstimate, `${face.name}: a restart starts at the same day count`);
        assert.equal(restarted.gateway.catalogue._monthTokens('a', st, restarted.clock.t), byteEstimate, `${face.name}: a restart starts at the same month count`);
      } finally {
        await restarted.close();
      }
    } finally {
      await s.close();
    }
  }

  for (const stream of [false, true]) {
    const s = await boot({ adapters: { a: adapter('anthropic', 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: { tokensPerDay: 100_000 } }]) });
    try {
      tokenPair = { input: 0, output: 0 };
      const r = await s.post('/v1/messages', messagesBody('a/m1', { tools: true, stream }));
      assert.equal(r.status, 200, `whole 0/0 stream=${stream}: ${r.text}`);
      const row = s.rows().at(-1);
      assert.equal(row.status, 'ok', `whole 0/0 stream=${stream}: the answer is whole`);
      assert.equal(s.gateway.catalogue.state.get('a').dayTokens, 0, `whole 0/0 stream=${stream}: a whole answer with 0/0 counts 0`);
    } finally {
      await s.close();
    }
  }
});

test('T2: a whole Anthropic relay answer with 0/0 usage keeps its usage in the row, not null', async () => {
  for (const stream of [false, true]) {
    const s = await boot({ adapters: { a: adapter('anthropic', 'a') }, catalogue: writeCatalogue([{ adapter: 'a', limits: {} }]) });
    try {
      tokenPair = { input: 0, output: 0 };
      const r = await s.post('/v1/messages', messagesBody('a/m1', { tools: true, stream }));
      assert.equal(r.status, 200, `stream=${stream}: ${r.text}`);
      const row = s.rows().at(-1);
      assert.equal(row.status, 'ok', `stream=${stream}: the answer is whole`);
      assert.ok(row.usage && typeof row.usage === 'object', `stream=${stream}: the row keeps a usage object`);
      assert.equal(row.usage.input, 0, `stream=${stream}: input is the provider's 0`);
      assert.equal(row.usage.output, 0, `stream=${stream}: output is the provider's 0`);
      assert.ok(!row.usage.reason, `stream=${stream}: the usage is not an unknown marker`);
      assert.equal(row.cost?.usd, 0, `stream=${stream}: a 0/0 answer costs 0, not unpriced`);
    } finally {
      await s.close();
    }
  }
});

test('T3: a passing 429/503 survives the closing of a group behind it', async () => {
  const shapes = [
    { name: 'chat plain', profile: 'tokenrouter', route: '/v1/chat/completions', body: (m) => chatBody(m) },
    { name: 'chat tools', profile: 'tokenrouter', route: '/v1/chat/completions', body: (m) => chatBody(m, { tools: true }) },
    {
      name: 'chat tool history',
      profile: 'anthropic',
      route: '/v1/chat/completions',
      body: (m) => ({
        model: m,
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'look', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'call_1', content: 'done' },
        ],
      }),
    },
    { name: 'messages plain', profile: 'anthropic', route: '/v1/messages', body: (m) => messagesBody(m) },
    { name: 'messages tools', profile: 'anthropic', route: '/v1/messages', body: (m) => messagesBody(m, { tools: true }) },
    {
      name: 'messages tool history',
      profile: 'anthropic',
      route: '/v1/messages',
      body: (m) => ({
        model: m,
        max_tokens: 64,
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'look', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'call_1', content: 'done' },
        ],
      }),
    },
  ];
  const cases = [
    { name: '503', reply: { status: 503, headers: { 'retry-after': '5' }, body: { error: { type: 'upstream_error', message: 'unavailable' } } } },
    { name: '500', reply: { status: 500, body: { error: { type: 'upstream_error', message: 'broken' } } } },
  ];
  for (const shape of shapes) {
    for (const c of cases) {
      const s = await boot({
        adapters: {
          a: adapter(shape.profile, 'a'),
          b: adapter(shape.profile, 'b'),
          c: adapter(shape.profile, 'c'),
        },
        catalogue: groupCatalogue(),
        aliases: { trio: ['c/m1', 'a/m1', 'b/m1'] },
      });
      try {
        replies = { c: c.reply, a: accountRefused(403) };
        const label = `${shape.name} / c ${c.name}`;
        const first = await s.post(shape.route, shape.body('trio'));
        const second = await s.post(shape.route, shape.body('trio'));
        if (c.name === '503') {
          for (const [which, r] of [['first', first], ['next', second]]) {
            assert.equal(r.status, 503, `${label} ${which}: ${r.text}`);
            assert.equal(r.headers.get('retry-after'), '5', `${label} ${which}: the passing 503 keeps its retry-after`);
          }
        } else {
          for (const [which, r] of [['first', first], ['next', second]]) {
            assert.equal(r.status, 402, `${label} ${which}: ${r.text}`);
            assert.equal(r.headers.get('retry-after'), null, `${label} ${which}: the account refusal has no retry-after`);
            assert.match(r.text, /no other source of its group answers/, `${label} ${which}: the spent-account answer`);
          }
        }
        assert.equal(s.hitsFor('c'), 2, `${label}: c is asked on both requests`);
        assert.equal(s.hitsFor('a'), 1, `${label}: a is asked once, then closed`);
        assert.equal(s.hitsFor('b'), 0, `${label}: the rest of a's group is passed by`);
      } finally {
        await s.close();
      }
    }
  }
});

/** A closed account answered by source `id`: its first refusal, the closed source, then its group; plain, streamed, with tools. */
async function accountRefusals(id, other) {
  const s = await boot({
    adapters: { [id]: adapter('tokenrouter', 'a'), [other]: adapter('tokenrouter', 'b') },
    catalogue: writeCatalogue([{ adapter: id, group: 'g1' }, { adapter: other, group: 'g1' }]),
    aliases: { pair: [`${id}/m1`, `${other}/m1`] },
  });
  const answers = [];
  try {
    replies = { a: accountRefused(402), b: accountRefused(402) };
    for (const [where, model] of [['first refusal', `${id}/m1`], ['closed source', `${id}/m1`], ['group', 'pair']]) {
      for (const stream of [false, true]) {
        for (const tools of [false, true]) {
          if (where === 'first refusal') s.gateway.catalogue.state.clear();
          const r = await s.post('/v1/chat/completions', chatBody(model, { stream, tools }));
          answers.push({ where, label: `${id} ${where} stream=${stream} tools=${tools}`, row: s.rows().at(-1), ...r });
        }
      }
    }
    assert.equal(s.hitsFor('a'), 4, 'only the first refusals reached the provider');
    return answers;
  } finally {
    await s.close();
  }
}

test('a closed account is a 402 that no client retries, whatever the source is called', async () => {
  for (const [id, other] of [['rate-limit', 'x429'], ['x429', 'rate-limit']]) {
    for (const r of await accountRefusals(id, other)) {
      assert.equal(r.status, 402, `${r.label}: ${r.text}`);
      assert.equal(r.headers.get('retry-after'), null, r.label);
      assert.equal(opencodeRetries(r.status, r.text), false, `${r.label}: ${r.text}`);
      assert.match(JSON.parse(r.text).error.message, /^keysmith: this source\b/, r.label);
      assert.match(r.row.error, /^(rate-limit|x429)\b/, `${r.label}: the usage log keeps the source's name`);
    }
  }
});

test('a closed account of an ordinary source is answered with its name, as before', async () => {
  const messages = {
    'first refusal': 'plain 402: account closed',
    'closed source': "plain: the provider refused this source's account; this source is closed",
    group: "other: the provider refused this source's account; no other source of its group answers",
  };
  for (const r of await accountRefusals('plain', 'other')) {
    assert.equal(r.status, 402, r.label);
    const { error } = JSON.parse(r.text);
    assert.equal(error.message, `keysmith: ${messages[r.where]}`, r.label);
    assert.equal(error.provider, r.where === 'group' ? 'other' : 'plain', r.label);
  }
});

test('finalRefusal hides only the name of a closed account, and keeps its marks', () => {
  for (const own of [true, false]) {
    const plain = accountClosedError('plain', { own });
    assert.equal(finalRefusal(plain), plain, 'an ordinary name: the same error');
    const err = Object.assign(accountClosedError('rate-limit', { own }), { accountClosedGroup: true, noRetryAfter: true });
    const out = finalRefusal(err);
    assert.equal(out.message, err.message.replace('rate-limit', 'this source'));
    assert.deepEqual([out.status, out.type, out.provider, out.accountClosed, out.accountClosedGroup, out.noRetryAfter], [402, 'quota_exceeded_error', null, true, true, true]);
    assert.match(err.message, /^rate-limit: /, 'the error itself keeps its name');
    assert.equal(err.provider, 'rate-limit');
  }
});
