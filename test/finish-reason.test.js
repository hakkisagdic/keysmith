/**
 * An answer the provider cut (at its output limit, or by a content filter) is said to be cut on
 * every translated face, streamed or not: chat `length` / `content_filter`, Messages `max_tokens`
 * / `refusal`, Responses `status: "incomplete"` with `incomplete_details.reason`. Its usage row
 * says why, and neither response cache stores it. A normal end and a tool-call end are as before.
 *
 * And the relays' usage row: an error event inside a 200 stream is an `error` row with the
 * provider's message (redacted), while the client gets the upstream's bytes unchanged.
 *
 * One stub upstream on three wires (openai, anthropic, uhp); the request's `case:<name>` marker
 * picks the answer. Nothing spends a token.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
// The provider key the openai- and anthropic-wire legs send: an upstream may quote it in an error.
const UPSTREAM_KEY = 'sk-' + crypto.randomBytes(30).toString('base64url');

const HALF = 'half an ans';

/** What each case answers: text, and the stop reason on each wire. */
const CASES = {
  'cut-empty': { text: '', openai: 'length', anthropic: 'max_tokens', uhp: 'max_output_tokens' },
  'cut-half': { text: HALF, openai: 'length', anthropic: 'max_tokens', uhp: 'max_output_tokens' },
  filter: { text: 'part', openai: 'content_filter', anthropic: 'refusal', uhp: 'content_filter' },
  normal: { text: 'whole answer', openai: 'stop', anthropic: 'end_turn', uhp: null },
  'odd-reason': { text: 'odd', openai: 'eos_unknown', anthropic: 'pause_turn', uhp: null },
};

let upstream;
let server;
let base;
let usage;
let dir;
const hits = { n: 0 };
const wrote = new Map(); // case -> the exact bytes the stub wrote for it (the relays' check)

const caseOf = (raw) => /case:([a-z0-9-]+)/.exec(raw)?.[1] || 'normal';
const sse = (obj, event = null) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(obj)}\n\n`;

function openaiAnswer(c, res, stream, json) {
  const k = CASES[c] || CASES.normal;
  if (json) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: k.text }, finish_reason: k.openai }], usage: { prompt_tokens: 3, completion_tokens: 7 } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (k.text) res.write(sse({ choices: [{ index: 0, delta: { role: 'assistant', content: k.text } }] }));
  res.write(sse({ choices: [{ index: 0, delta: {}, finish_reason: k.openai }], usage: { prompt_tokens: 3, completion_tokens: 7 } }));
  res.end('data: [DONE]\n\n');
  void stream;
}

function anthropicAnswer(c, res, json) {
  const k = CASES[c] || CASES.normal;
  if (json) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ id: 'msg_up', type: 'message', role: 'assistant', content: k.text ? [{ type: 'text', text: k.text }] : [], stop_reason: k.anthropic, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 7 } }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(sse({ type: 'message_start', message: { id: 'msg_up', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 0 } } }, 'message_start'));
  if (k.text) res.write(sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: k.text } }, 'content_block_delta'));
  res.write(sse({ type: 'message_delta', delta: { stop_reason: k.anthropic, stop_sequence: null }, usage: { output_tokens: 7 } }, 'message_delta'));
  res.end(sse({ type: 'message_stop' }, 'message_stop'));
}

function uhpAnswer(c, res, json) {
  const k = CASES[c.replace(/^tool-/, '')] || CASES.normal;
  const calls = c.startsWith('tool') ? [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'noop', arguments: '{}' }] : [];
  const resp = {
    id: 'resp_up',
    status: k.uhp ? 'incomplete' : 'completed',
    incomplete_details: k.uhp ? { reason: k.uhp } : null,
    output: [...(k.text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: k.text }] }] : []), ...calls],
    usage: { input_tokens: 3, output_tokens: 7, total_tokens: 10 },
  };
  if (json) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(resp));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(sse({ type: 'response.created', response: { id: 'resp_up', status: 'in_progress' } }));
  if (k.text) res.write(sse({ type: 'response.output_text.delta', delta: k.text }));
  res.end(sse({ type: k.uhp ? 'response.incomplete' : 'response.completed', response: resp }));
}

/** The relays: a 200 stream with an error event inside it, and one whose text only says "error". */
function relayAnswer(c, wire, res) {
  let bytes;
  if (wire === 'openai') {
    bytes =
      c === 'err-in-200'
        ? sse({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Look' } }] }) +
          sse({ error: { code: 'deepseek_dsml_parse_failure', message: `DSML parse failed near ${UPSTREAM_KEY}` } }) +
          'data: [DONE]\n\n'
        : sse({ choices: [{ index: 0, delta: { role: 'assistant', content: 'an error happened in your code' } }] }) +
          sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
          'data: [DONE]\n\n';
  } else {
    const start = sse({ type: 'message_start', message: { id: 'msg_up', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 3, output_tokens: 0 } } }, 'message_start');
    bytes =
      c === 'err-in-200'
        ? start + sse({ type: 'error', error: { type: 'api_error', message: `stream broke, key ${UPSTREAM_KEY}` } }, 'error')
        : start +
          sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start') +
          sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'type: error is fine' } }, 'content_block_delta') +
          sse({ type: 'content_block_stop', index: 0 }, 'content_block_stop') +
          sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }, 'message_delta') +
          sse({ type: 'message_stop' }, 'message_stop');
  }
  wrote.set(`${wire}:${c}`, bytes);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.end(bytes);
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-finish-'));
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (ch) => (raw += ch));
    req.on('end', () => {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ object: 'list', data: [{ id: 'm', object: 'model' }] }));
      }
      hits.n++;
      const c = caseOf(raw);
      const json = c.startsWith('json-');
      const name = json ? c.slice(5) : c;
      if (name === 'err-in-200' || name === 'word-error') return relayAnswer(name, req.url.startsWith('/oai/') ? 'openai' : 'anthropic', res);
      if (req.url.startsWith('/oai/')) return openaiAnswer(name, res, true, json);
      if (req.url.startsWith('/ant/')) return anthropicAnswer(name, res, json);
      if (req.url.startsWith('/uhp/')) return uhpAnswer(name, res, json);
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${upstream.address().port}`;
  const cfg = {
    auth: { enabled: true, keys: [KEY] },
    cache: { enabled: true, ttlSeconds: 3600, maxEntries: 50, semantic: { enabled: true } },
    adapters: {
      oai: { kind: 'http', wire: 'openai', baseUrl: `${root}/oai/v1`, apiKey: UPSTREAM_KEY, models: ['m'] },
      ant: { kind: 'http', wire: 'anthropic', baseUrl: `${root}/ant/v1`, apiKey: UPSTREAM_KEY, models: ['m'] },
      uhp: { kind: 'http', wire: 'uhp', baseUrl: `${root}/uhp/v1`, apiKey: false, models: ['m'] },
    },
  };
  usage = new UsageLog(path.join(dir, 'usage.jsonl'));
  server = createServer(new Gateway(cfg), cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

async function post(route, body, headers = {}) {
  const res = await fetch(base + route, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  if (text.trim().startsWith('{')) json = JSON.parse(text);
  return { status: res.status, text, json, cache: res.headers.get('x-keysmith-cache') };
}

/** SSE frames as [{ event, data }], `data` parsed when it is JSON. */
function frames(text) {
  const out = [];
  for (const block of text.split(/\n\n/)) {
    let event = null;
    let data = null;
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data = line.slice(5).trim();
    }
    if (data === null) continue;
    let parsed = data;
    try {
      parsed = JSON.parse(data);
    } catch {}
    out.push({ event, data: parsed });
  }
  return out;
}

const lastRow = () => usage.tail(1)[0];

const FACES = {
  chat: (model, c, stream, extra = {}) => post('/v1/chat/completions', { model, stream, messages: [{ role: 'user', content: `case:${c}` }], ...extra }),
  messages: (model, c, stream, extra = {}) => post('/v1/messages', { model, stream, max_tokens: 64, messages: [{ role: 'user', content: `case:${c}` }], ...extra }),
  responses: (model, c, stream, extra = {}) => post('/v1/responses', { model, stream, input: `case:${c}`, ...extra }),
};

/** How a face's answer ended: [reason, text]. */
function ending(face, r, stream) {
  assert.equal(r.status, 200, r.text.slice(0, 400));
  if (face === 'chat') {
    if (!stream) return [r.json.choices[0].finish_reason, r.json.choices[0].message.content];
    const chunks = frames(r.text).map((f) => f.data).filter((d) => d && typeof d === 'object' && d.choices?.length);
    const closing = chunks.filter((d) => d.choices[0].finish_reason != null);
    assert.equal(closing.length, 1, 'one closing chunk');
    return [closing[0].choices[0].finish_reason, chunks.map((d) => d.choices[0].delta?.content || '').join('')];
  }
  if (face === 'messages') {
    if (!stream) return [r.json.stop_reason, r.json.content.filter((b) => b.type === 'text').map((b) => b.text).join('')];
    const fs2 = frames(r.text);
    const delta = fs2.filter((f) => f.event === 'message_delta');
    assert.equal(delta.length, 1, 'one message_delta');
    const text = fs2.filter((f) => f.event === 'content_block_delta').map((f) => f.data.delta.text || '').join('');
    return [delta[0].data.delta.stop_reason, text];
  }
  const resp = stream ? lastResponseEvent(r.text) : r.json;
  const text = resp.output.filter((i) => i.type === 'message').flatMap((i) => i.content).map((p) => p.text).join('');
  return [resp.status === 'incomplete' ? `incomplete:${resp.incomplete_details?.reason}` : `${resp.status}:${JSON.stringify(resp.incomplete_details ?? null)}`, text];
}

function lastResponseEvent(text) {
  const fs2 = frames(text);
  const ends = fs2.filter((f) => ['response.completed', 'response.incomplete', 'response.failed'].includes(f.event));
  assert.equal(ends.length, 1, `one closing response event: ${ends.map((e) => e.event)}`);
  assert.equal(ends[0].data.response.status, ends[0].event.slice('response.'.length), 'the event names the status');
  return ends[0].data.response;
}

const EXPECT = {
  length: { chat: 'length', messages: 'max_tokens', responses: 'incomplete:max_output_tokens' },
  content_filter: { chat: 'content_filter', messages: 'refusal', responses: 'incomplete:content_filter' },
  stop: { chat: 'stop', messages: 'end_turn', responses: 'completed:null' },
};

async function cutMatrix(model, upstreamCases, reason) {
  for (const face of Object.keys(FACES)) {
    for (const stream of [false, true]) {
      for (const c of upstreamCases) {
        const before = usage.tail(1000).length;
        const r = await FACES[face](model, c, stream);
        const [got, text] = ending(face, r, stream);
        const where = `${model} ${face} stream=${stream} ${c}`;
        assert.equal(got, EXPECT[reason][face], where);
        assert.equal(text, CASES[c.replace(/^json-/, '')].text, `${where}: the text as it came`);
        assert.equal(usage.tail(1000).length, before + 1, `${where}: one row`);
        const row = lastRow();
        assert.equal(row.status, 'ok', `${where}: row status`);
        if (reason === 'stop') assert.ok(!('finishReason' in row), `${where}: no finishReason on a normal end`);
        else assert.equal(row.finishReason, reason, `${where}: row finishReason`);
      }
    }
  }
}

test('K1: an openai upstream that ends with length is cut on every face, streamed or not, with no text or half a text', async () => {
  await cutMatrix('oai/m', ['cut-empty', 'cut-half', 'json-cut-half'], 'length');
});

test('K1b: content_filter on the openai wire is content_filter, refusal, incomplete content_filter', async () => {
  await cutMatrix('oai/m', ['filter'], 'content_filter');
});

test('K2: an anthropic upstream that ends with max_tokens is cut on every face, streamed or not', async () => {
  await cutMatrix('ant/m', ['cut-empty', 'cut-half', 'json-cut-half'], 'length');
  await cutMatrix('ant/m', ['filter'], 'content_filter');
});

test('K2b: a UHP upstream whose response is incomplete is cut on every face, with its reason', async () => {
  await cutMatrix('uhp/m', ['cut-empty', 'cut-half', 'json-cut-half'], 'length');
  await cutMatrix('uhp/m', ['filter', 'json-filter'], 'content_filter');
});

test('K2c: a stop reason keysmith does not know is a normal end, and the row has no reason', async () => {
  await cutMatrix('oai/m', ['odd-reason'], 'stop');
  await cutMatrix('ant/m', ['odd-reason'], 'stop');
});

test('K3: a cut answer is stored in neither cache; a finished one is', async () => {
  for (const model of ['oai/m', 'ant/m']) {
    for (const c of ['cut-half', 'cut-empty', 'filter']) {
      const body = { model, temperature: 0, messages: [{ role: 'user', content: `case:${c} ${model}` }] };
      const n = hits.n;
      const a = await post('/v1/chat/completions', body);
      const b = await post('/v1/chat/completions', body);
      // A near-identical prompt: the semantic cache would answer it if the cut answer were stored.
      const s = await post('/v1/chat/completions', { ...body, messages: [{ role: 'user', content: `case:${c} ${model}!` }] });
      for (const r of [a, b, s]) {
        assert.equal(r.status, 200, r.text.slice(0, 300));
        assert.equal(r.cache, null, `${model} ${c}: no cache header`);
        assert.notEqual(r.json.choices[0].finish_reason, 'stop');
      }
      assert.equal(hits.n, n + 3, `${model} ${c}: every request reached the upstream`);
    }
  }
  const body = { model: 'oai/m', temperature: 0, messages: [{ role: 'user', content: 'case:normal cache-check' }] };
  const n = hits.n;
  assert.equal((await post('/v1/chat/completions', body)).cache, 'miss');
  assert.equal((await post('/v1/chat/completions', body)).cache, 'hit');
  assert.equal(hits.n, n + 1, 'the finished answer was served from the cache');
});

/* ------------------------------------------------------------------ K4: bytes as before */

const norm = (s) =>
  s
    .replace(/"(chatcmpl|resp|msg)_[A-Za-z0-9_-]+"/g, '"$1_ID"')
    .replace(/"(id|call_id)":"(chatcmpl|resp|msg|fc|call)[A-Za-z0-9_-]*"/g, '"$1":"$2_ID"')
    .replace(/"(created|created_at)":\d+/g, '"$1":0');

test('K4: a normal end is byte for byte as before on every face', async () => {
  const chat = await FACES.chat('oai/m', 'normal', false);
  assert.equal(
    norm(chat.text),
    '{"id":"chatcmpl_ID","object":"chat.completion","created":0,"model":"oai/m","choices":[{"index":0,"message":{"role":"assistant","content":"whole answer","refusal":null,"annotations":[]},"logprobs":null,"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":7,"total_tokens":10,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}',
  );
  const chatS = await FACES.chat('oai/m', 'normal', true);
  const closing = frames(chatS.text).filter((f) => f.data?.choices?.[0]?.finish_reason);
  assert.equal(norm(JSON.stringify(closing[0].data)), '{"id":"chatcmpl_ID","object":"chat.completion.chunk","created":0,"model":"oai/m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}');
  assert.ok(chatS.text.endsWith('data: [DONE]\n\n'));

  const msg = await FACES.messages('oai/m', 'normal', false);
  assert.equal(
    norm(msg.text),
    '{"id":"msg_ID","type":"message","role":"assistant","model":"oai/m","content":[{"type":"text","text":"whole answer"}],"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":3,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":7}}',
  );
  const msgS = await FACES.messages('oai/m', 'normal', true);
  const md = frames(msgS.text).find((f) => f.event === 'message_delta');
  assert.equal(JSON.stringify(md.data), '{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"input_tokens":3,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":7}}');

  const resp = await FACES.responses('oai/m', 'normal', false);
  assert.equal(
    norm(resp.text),
    '{"id":"resp_ID","object":"response","created_at":0,"status":"completed","model":"oai/m","output":[{"id":"msg_ID","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"whole answer","annotations":[]}]}],"output_text":"whole answer","usage":{"input_tokens":3,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":0},"output_tokens":7,"output_tokens_details":{"reasoning_tokens":0},"total_tokens":10}}',
  );
  const respS = await FACES.responses('oai/m', 'normal', true);
  const evs = frames(respS.text).map((f) => f.event);
  assert.ok(evs.includes('response.completed') && !evs.includes('response.incomplete'));
  const done = frames(respS.text).find((f) => f.event === 'response.completed').data.response;
  assert.equal(done.status, 'completed');
  assert.equal(done.incomplete_details, null);
  assert.equal(done.output[0].status, 'completed');
});

test('K4b: a tool-call end keeps tool_calls / tool_use / completed, also when the upstream cut it', async () => {
  for (const c of ['tool-normal', 'tool-cut-half']) {
    // The tool engine's request carries the tool's description: the case marker rides there.
    const description = `case:${c}`;
    const tools = [{ type: 'function', function: { name: 'noop', description, parameters: { type: 'object', properties: {} } } }];
    const atools = [{ name: 'noop', description, input_schema: { type: 'object', properties: {} } }];
    const rtools = [{ type: 'function', name: 'noop', description, parameters: { type: 'object', properties: {} } }];
    for (const stream of [false, true]) {
      const chat = await FACES.chat('uhp/m', c, stream, { tools });
      assert.equal(ending('chat', chat, stream)[0], 'tool_calls', `chat ${c} ${stream}`);
      assert.ok(!('finishReason' in lastRow()), `chat ${c} ${stream}: a tool-call end is a normal end`);
      const msg = await FACES.messages('uhp/m', c, stream, { tools: atools });
      assert.equal(ending('messages', msg, stream)[0], 'tool_use', `messages ${c} ${stream}`);
      const resp = await FACES.responses('uhp/m', c, stream, { tools: rtools });
      assert.equal(ending('responses', resp, stream)[0], 'completed:null', `responses ${c} ${stream}`);
      if (!stream) assert.equal(resp.json.output.at(-1).type, 'function_call');
    }
  }
});

/* ------------------------------------------------------------------ K6: the relays' row */

test('K6: an error event inside a 200 tool stream makes the relay row an error; the client gets the upstream bytes unchanged', async () => {
  const tools = [{ type: 'function', function: { name: 'noop', parameters: { type: 'object', properties: {} } } }];
  const atools = [{ name: 'noop', input_schema: { type: 'object', properties: {} } }];
  const legs = [
    ['openai', () => post('/v1/chat/completions', { model: 'oai/m', stream: true, stream_options: { include_usage: true }, tools, messages: [{ role: 'user', content: 'case:err-in-200' }] }), /deepseek_dsml_parse_failure/],
    ['anthropic', () => post('/v1/messages', { model: 'ant/m', stream: true, max_tokens: 64, tools: atools, messages: [{ role: 'user', content: 'case:err-in-200' }] }), /stream broke/],
  ];
  for (const [wire, call, msg] of legs) {
    const r = await call();
    assert.equal(r.status, 200);
    assert.equal(r.text, wrote.get(`${wire}:err-in-200`), `${wire}: the client got the upstream's bytes`);
    const row = lastRow();
    assert.equal(row.toolMode, 'passthrough', wire);
    assert.equal(row.status, 'error', `${wire}: row status`);
    assert.equal(row.answered, true, `${wire}: answered`);
    assert.match(row.error, msg, `${wire}: the provider's message`);
    assert.ok(!JSON.stringify(row).includes(UPSTREAM_KEY), `${wire}: the quoted key is not in the row`);
    assert.ok(!JSON.stringify(row).includes(UPSTREAM_KEY.slice(3, 20)), `${wire}: no piece of the key in the row`);
  }
  // Without include_usage keysmith adds it upstream and strips it again: an error frame passes untouched.
  const r = await post('/v1/chat/completions', { model: 'oai/m', stream: true, tools, messages: [{ role: 'user', content: 'case:err-in-200' }] });
  assert.equal(r.text, wrote.get('openai:err-in-200'));
  assert.equal(lastRow().status, 'error');

  const words = [
    ['openai', () => post('/v1/chat/completions', { model: 'oai/m', stream: true, stream_options: { include_usage: true }, tools, messages: [{ role: 'user', content: 'case:word-error' }] })],
    ['anthropic', () => post('/v1/messages', { model: 'ant/m', stream: true, max_tokens: 64, tools: atools, messages: [{ role: 'user', content: 'case:word-error' }] })],
  ];
  for (const [wire, call] of words) {
    const w = await call();
    assert.equal(w.text, wrote.get(`${wire}:word-error`), `${wire}: bytes unchanged`);
    const row = lastRow();
    assert.equal(row.status, 'ok', `${wire}: a text that says "error" is an ok row`);
    assert.ok(!('error' in row) && !('answered' in row), `${wire}: no error fields`);
  }
});
