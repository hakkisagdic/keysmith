/**
 * A streamed request that offers tools is relayed verbatim, and timed like any other stream
 * (FAB-4892): `timeoutMs` until the first byte, `streamIdleMs` of silence between bytes,
 * `streamMaxMs` in all. Against a fake upstream with short limits; nothing here spends a token.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { HTTP_PROFILES } from '../src/profiles.js';
import { UsageLog } from '../src/usage.js';
import { waitFor } from './wait-for.js';

// A loaded machine can stall between timers: every time is multiplied by the gate's factor (FAB-4125).
const SCALE = Math.max(1, Number(process.env.FAB_TEST_SLOW || process.env.FAB_TIMEOUT_SCALE) || 1);
const ms = (n) => Math.round(n * SCALE);
const BUDGET = ms(600);
const IDLE = ms(300);
const MAX = ms(1500);
const STEP = ms(100);

const GATEWAY_KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const UPSTREAM_KEY = `FAKE-${crypto.randomUUID()}`;

let dir, upstream, server, base, usageFile;
let script = null; // what the fake upstream does with the next requests: (req, res, body) => {}
const asked = [];

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
const sse = (res) => res.writeHead(200, { 'content-type': 'text/event-stream' });

/** Write `frame(i)` every `STEP`, `n` times, then call `end`. */
function drip(res, n, frame, end = () => {}) {
  let i = 0;
  const t = setInterval(() => {
    if (i < n) return void res.write(frame(i++));
    clearInterval(t);
    end();
  }, STEP);
  res.on('close', () => clearInterval(t));
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-relay-timeout-'));
  usageFile = path.join(dir, 'usage.jsonl');
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const id = req.url.split('/')[1];
      asked.push(id);
      script(req, res, JSON.parse(raw));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const at = (id) => `http://127.0.0.1:${upstream.address().port}/${id}/v1`;
  const limits = { timeoutMs: BUDGET, streamIdleMs: IDLE, streamMaxMs: MAX, timeoutRetries: 0 };
  const cfg = {
    auth: { enabled: true, keys: [GATEWAY_KEY] },
    adapters: {
      chat: { ...structuredClone(HTTP_PROFILES.tokenrouter), baseUrl: at('chat'), apiKey: UPSTREAM_KEY, ...limits },
      quiet: { ...structuredClone(HTTP_PROFILES.tokenrouter), baseUrl: at('quiet'), apiKey: UPSTREAM_KEY, ...limits, streamUsage: false },
      next: { ...structuredClone(HTTP_PROFILES.tokenrouter), baseUrl: at('next'), apiKey: UPSTREAM_KEY, ...limits },
      msg: { kind: 'http', wire: 'anthropic', baseUrl: at('msg'), apiKey: UPSTREAM_KEY, ...limits },
    },
    aliases: { pair: ['chat/m1', 'next/m1'] },
    virtualModels: Object.fromEntries(['chat', 'msg'].map((id) => [`auto/${id}`, { classifier: 'next/m1', classifierTimeoutMs: BUDGET, tiers: { simple: [`${id}/m1`], medium: [`${id}/m1`], complex: [`${id}/m1`] } }])),
  };
  const usage = new UsageLog(usageFile);
  const gateway = new Gateway(cfg, { log: () => {}, usage });
  server = createServer(gateway, cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  upstream.closeAllConnections();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

const tools = [{ type: 'function', function: { name: 'look', description: 'look', parameters: { type: 'object', properties: {} } } }];
const FACES = {
  chat: {
    route: '/v1/chat/completions',
    body: (model, stream) => ({ model, stream, messages: [{ role: 'user', content: 'hi' }], tools }),
    thinking: (i) => chunk({ reasoning_content: `step ${i}` }),
    answer: chunk({ content: 'the whole answer' }) + chunk({}, 'stop') + 'data: [DONE]\n\n',
    end: /data: \[DONE\]\n\n$/,
    errorEvent: /\n\ndata: (\{"error":.*\})\n\ndata: \[DONE\]\n\n$/,
  },
  msg: {
    route: '/v1/messages',
    body: (model, stream) => ({ model, stream, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'look', description: 'look', input_schema: { type: 'object', properties: {} } }] }),
    thinking: (i) => event('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: `step ${i}` } }),
    answer: event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'the whole answer' } }) + event('message_stop', {}),
    end: /event: message_stop\ndata: .*\n\n$/,
    errorEvent: /\n\nevent: error\ndata: (\{"type":"error",.*\})\n\n$/,
  },
};
FACES.quiet = FACES.chat;

// An answer nothing cuts fails the test instead of hanging it.
async function ask(id, { stream = true, model = `${id}/m1`, signal = AbortSignal.timeout(4 * MAX) } = {}) {
  const before = rows().length;
  const t0 = Date.now();
  const res = await fetch(base + FACES[id].route, {
    method: 'POST',
    headers: { authorization: `Bearer ${GATEWAY_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(FACES[id].body(model, stream)),
    signal,
  });
  const text = await res.text();
  const took = Date.now() - t0;
  await waitFor(() => rows().length > before, { message: 'a usage row' });
  return { status: res.status, text, took, row: rows().at(-1) };
}
const rows = () => (fs.existsSync(usageFile) ? fs.readFileSync(usageFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** The client reads an error in the wire's own form, and the row says which limit cut the answer. */
function assertCut(r, id, limit, milliseconds) {
  assert.equal(r.status, 200, r.text);
  const m = FACES[id].errorEvent.exec(r.text);
  assert.ok(m, `${id}: the stream ends with an error event: ${JSON.stringify(r.text.slice(-300))}`);
  const said = `timeout after ${milliseconds}ms (${limit} limit)`;
  assert.ok(JSON.parse(m[1]).error.message.includes(said), m[1]);
  assert.equal(r.row.status, 'error');
  assert.ok(r.row.error.includes(said), r.row.error);
}

for (const id of ['chat', 'msg']) {
  test(`K1/K6 ${id}: a streamed tool request that keeps thinking past timeoutMs is answered to its end`, async () => {
    const steps = Math.ceil((2 * BUDGET) / STEP);
    script = (req, res) => {
      sse(res);
      drip(res, steps, FACES[id].thinking, () => res.end(FACES[id].answer));
    };
    const r = await ask(id);
    assert.ok(r.took > BUDGET, `the answer took ${r.took} ms, past ${BUDGET}`);
    assert.match(r.text, /the whole answer/);
    assert.match(r.text, FACES[id].end);
    assert.equal(r.row.status, 'ok', r.row.error);
  });

  test(`K2/K6 ${id}: silence past streamIdleMs after the answer began is cut, and the client is told`, async () => {
    script = (req, res) => {
      sse(res);
      res.write(FACES[id].thinking(0));
    };
    const r = await ask(id);
    assertCut(r, id, 'idle', IDLE);
    assert.equal(r.row.answered, true, 'the provider had begun to answer: the row counts');
    assert.ok(r.took < BUDGET, `cut by the silence, not by the budget (${r.took} ms)`);
  });

  test(`K2b ${id}: an answer cut in the middle of a frame still ends with an error the client can read`, async () => {
    script = (req, res) => {
      sse(res);
      res.write(FACES[id].thinking(0) + FACES[id].thinking(1).slice(0, -20));
    };
    assertCut(await ask(id), id, 'idle', IDLE);
  });

  test(`K2e ${id}: a connection left open after the answer's last event adds nothing to it, and the row is ok`, async () => {
    script = (req, res) => {
      sse(res);
      res.write(FACES[id].answer);
    };
    const r = await ask(id);
    assert.equal(r.text, FACES[id].answer);
    assert.equal(r.row.status, 'ok', r.row.error);
  });

  test(`K3 ${id}: no answer at all before timeoutMs is a 504 that names the budget`, async () => {
    script = () => {};
    const r = await ask(id);
    assert.equal(r.status, 504, r.text);
    assert.ok(r.text.includes(`timeout after ${BUDGET}ms (budget limit)`), r.text);
  });

  test(`K3b ${id}: headers and then nothing is cut by the budget, with an error event`, async () => {
    script = (req, res) => {
      sse(res);
      res.flushHeaders();
    };
    const r = await ask(id);
    assertCut(r, id, 'budget', BUDGET);
    assert.notEqual(r.row.answered, true);
  });

  test(`K4 ${id}: an answer that never ends is cut at streamMaxMs`, async () => {
    script = (req, res) => {
      sse(res);
      drip(res, Infinity, FACES[id].thinking);
    };
    const r = await ask(id);
    assertCut(r, id, 'max', MAX);
    assert.ok(r.took >= MAX - STEP, `${r.took} ms`);
  });

  test(`K5 ${id}: a request that is not streamed keeps timeoutMs for the whole answer`, async () => {
    script = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      drip(res, Infinity, () => ' ');
    };
    const r = await ask(id, { stream: false });
    assert.ok(r.took >= BUDGET - STEP && r.took < MAX, `${r.took} ms`);
    assert.doesNotMatch(r.text, /error|DONE/, 'no stream frame is written into a JSON answer');
    assert.equal(r.row.status, 'error');
    assert.match(r.row.error, /timeout/);
  });

  test(`K5b ${id}: a refusal whose body never comes, or never ends, is given up on`, async () => {
    for (const part of ['', '{"error":']) {
      script = (req, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.flushHeaders();
        if (part) res.write(part);
      };
      const r = await ask(id);
      assert.equal(r.status, 500, r.text);
      assert.ok(r.took < MAX, `${r.took} ms after ${JSON.stringify(part)}`);
    }
  });

  test(`K7 ${id}: a client that leaves stops the upstream's answer`, async () => {
    const gone = new AbortController();
    let stopped = null;
    script = (req, res) => {
      res.on('close', () => (stopped = { finished: res.writableFinished }));
      sse(res);
      drip(res, Infinity, FACES[id].thinking);
      setTimeout(() => gone.abort(), 2 * STEP);
    };
    const t0 = Date.now();
    await assert.rejects(ask(id, { signal: gone.signal }), { name: 'AbortError' });
    await waitFor(() => stopped, { message: 'the upstream request is closed' });
    assert.deepEqual(stopped, { finished: false });
    assert.ok(Date.now() - t0 < BUDGET, 'before any limit of ours would have cut it');
  });
}

for (const id of ['chat', 'msg']) {
  test(`K7c ${id}: a client that left before the leg's turn came sends it nothing`, async () => {
    const gone = new AbortController();
    script = (req) => {
      if (req.url.startsWith('/next/')) gone.abort(); // the classifier is asked first, and never answers
    };
    asked.length = 0;
    const before = rows().length;
    await assert.rejects(ask(id, { model: `auto/${id}`, signal: gone.signal }), { name: 'AbortError' });
    await waitFor(() => rows().slice(before).some((r) => r.virtual === `auto/${id}` && r.purpose !== 'classifier'), { message: 'the request has its row' });
    assert.deepEqual(asked, ['next']);
  });
}

test('K2c: a source whose stream asks for no usage is cut the same way', async () => {
  script = (req, res) => {
    sse(res);
    res.write(FACES.chat.thinking(0) + FACES.chat.thinking(1).slice(0, -20));
  };
  assertCut(await ask('quiet'), 'quiet', 'idle', IDLE);
});

test('K2d: an upstream that answers a streamed request in JSON and goes silent gets no stream frame', async () => {
  script = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"choices":[');
  };
  const r = await ask('chat');
  assert.equal(r.text, '{"choices":[');
  assert.equal(r.row.status, 'error');
  assert.ok(r.row.error.includes('(idle limit)'), r.row.error);
});

test('K7b: a client that leaves before the first leg answered does not send the request to the next leg', async () => {
  const gone = new AbortController();
  let stopped = false;
  script = (req, res) => {
    res.on('close', () => (stopped = true));
    setTimeout(() => gone.abort(), STEP);
  };
  asked.length = 0;
  await assert.rejects(ask('chat', { model: 'pair', signal: gone.signal }), { name: 'AbortError' });
  await waitFor(() => stopped, { message: 'the upstream request is closed' });
  await new Promise((r) => setTimeout(r, 2 * STEP));
  assert.deepEqual(asked, ['chat']);
});

test('K3c: a silent first leg hands the request to the next leg', async () => {
  script = (req, res) => {
    if (req.url.startsWith('/chat/')) return;
    sse(res);
    res.end(FACES.chat.answer);
  };
  asked.length = 0;
  const r = await ask('chat', { model: 'pair' });
  assert.deepEqual(asked, ['chat', 'next']);
  assert.match(r.text, /the whole answer/);
});
