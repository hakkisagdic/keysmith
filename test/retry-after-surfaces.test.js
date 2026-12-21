/**
 * FAB-5758: keysmith's own short refusal (a source's cooldown, an open circuit breaker) names its
 * wait in `Retry-After`, in whole seconds, on every face and wire, streamed or not, with tools or
 * without. A long refusal (FAB-4872, FAB-4890) stays a 402 with no `Retry-After`.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';

const KEY = 'ks_FAKE_retry_after_surfaces';
const WIRES = ['openai', 'anthropic', 'uhp', 'traycer'];
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

let dir, upstream, prevData, gateway, server, base, hits;
let reply = { status: 429, headers: {} };
const clock = { t: Date.parse('2026-11-16T10:00:00Z') };

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-retry-after-'));
  prevData = process.env.KEYSMITH_DATA;
  process.env.KEYSMITH_DATA = dir;
  hits = 0;
  upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (req.method === 'POST') hits++; // not a model list
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
      res.end(JSON.stringify({ error: { message: 'slow down' } }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const ids = [...WIRES, 'local', 'daily'];
  const catalogue = path.join(dir, 'catalogue.json');
  fs.writeFileSync(catalogue, JSON.stringify({
    version: 1,
    sources: ids.map((id) => ({
      id: `${id}-src`, reach: { keysmith: id }, limits: id === 'daily' ? { requestsPerDay: 1 } : { requestsPerMinute: 1000 }, models: [{ id: 'm', tier: 'free' }],
    })),
  }));
  const cfg = {
    auth: { enabled: true, keys: [KEY] },
    catalogue,
    adapters: Object.fromEntries(ids.map((id) => [id, {
      kind: 'http', wire: WIRES.includes(id) ? id : 'openai', baseUrl: `http://127.0.0.1:${upstream.address().port}/${id}/v1`,
    }])),
    aliases: {
      'only-local': { legs: ['local/m'], localOnly: true },
      'only-daily': { legs: ['daily/m'], localOnly: true },
      'with-tools': ['openai/m', 'anthropic/m'],
    },
    circuitBreaker: { enabled: true, failureThreshold: 1, cooldownMs: 41_500 },
  };
  gateway = new Gateway(cfg, { log: () => {}, now: () => clock.t });
  server = createServer(gateway, cfg, { log: () => {}, now: () => clock.t });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  if (prevData === undefined) delete process.env.KEYSMITH_DATA;
  else process.env.KEYSMITH_DATA = prevData;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function post(route, body) {
  const res = await fetch(base + route, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, retryAfter: res.headers.get('retry-after'), type: res.headers.get('content-type'), text: await res.text() };
}

const schema = { type: 'object', properties: {} };
const FACES = {
  '/v1/chat/completions': (tools) => ({ messages: [{ role: 'user', content: 'hi' }], ...(tools ? { tools: [{ type: 'function', function: { name: 'look', parameters: schema } }] } : {}) }),
  '/v1/messages': (tools) => ({ max_tokens: 9, messages: [{ role: 'user', content: 'hi' }], ...(tools ? { tools: [{ name: 'look', input_schema: schema }] } : {}) }),
  '/v1/responses': (tools) => ({ input: 'hi', ...(tools ? { tools: [{ type: 'function', name: 'look', parameters: schema }] } : {}) }),
};
// The wires a face hands tools to; any other answers 400 before a source is asked.
const TOOL_WIRES = { '/v1/chat/completions': ['openai', 'uhp', 'traycer'], '/v1/messages': ['anthropic', 'uhp', 'traycer'], '/v1/responses': ['uhp', 'traycer'] };

/** Starts the cooldown 37.4 s before it ends, on a fresh clock and closed breakers. */
function cool(id, seconds = 60) {
  clock.t += 3_600_000;
  gateway.breakers.reset(null);
  gateway.catalogue.noteUpstream429(id, String(seconds));
  clock.t += (seconds - 37.4) * 1000;
}

function assertWait(r, status, seconds, label) {
  assert.equal(r.status, status, `${label}: ${r.text}`);
  assert.equal(r.retryAfter, seconds, `${label}: retry-after`);
  assert.match(r.type, /application\/json/, `${label}: refused before a stream began`);
}

for (const [route, body] of Object.entries(FACES)) {
  for (const wire of WIRES) {
    for (const tools of [false, true]) {
      if (tools && !TOOL_WIRES[route].includes(wire)) continue;
      test(`${route} on the ${wire} wire${tools ? ' with tools' : ''}: a source cooling down answers 429 with Retry-After`, async () => {
        for (const stream of [false, true]) {
          cool(wire);
          const before = hits;
          const label = stream ? 'streamed' : 'whole';
          assertWait(await post(route, { model: `${wire}/m`, stream, ...body(tools) }), 429, '38', label);
          assert.equal(hits, before, `${label}: the upstream was not asked`);
        }
      });
    }
  }

  test(`${route}: a local-only alias whose source is cooling down answers 503 with Retry-After`, async () => {
    for (const stream of [false, true]) {
      cool('local');
      const r = await post(route, { model: 'only-local', stream, ...body(false) });
      assertWait(r, 503, '38', stream ? 'streamed' : 'whole');
      assert.match(r.text, /local_only_no_leg/);
    }
  });
}

test('embeddings and a request with media: a source cooling down answers 429 with Retry-After', async () => {
  cool('openai');
  assertWait(await post('/v1/embeddings', { model: 'openai/m', input: 'hi' }), 429, '38', 'embeddings');
  cool('openai');
  const content = [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PIXEL}` } }];
  assertWait(await post('/v1/chat/completions', { model: 'openai/m', messages: [{ role: 'user', content }] }), 429, '38', 'media');
});

test('an upstream 429 to an emulated tool request keeps its status and wait, and the next request is refused here with the rest of it', async () => {
  clock.t += 3_600_000;
  gateway.breakers.reset(null);
  reply = { status: 429, headers: { 'retry-after': '50' } };
  const body = { model: 'traycer/m', ...FACES['/v1/chat/completions'](true) };
  assertWait(await post('/v1/chat/completions', body), 429, '50', 'the upstream refusal');
  clock.t += 8_600;
  gateway.breakers.reset(null);
  const before = hits;
  assertWait(await post('/v1/chat/completions', body), 429, '42', 'the refusal here');
  assert.equal(hits, before);
});

test('an open circuit breaker answers 503 with Retry-After rounded up', async () => {
  clock.t += 3_600_000;
  gateway.breakers.reset(null);
  gateway.breakers.recordFailure('openai', { status: 503 });
  // The other leg cannot carry the tools, so the open one is passed by and its wait is the answer.
  assertWait(await post('/v1/chat/completions', { model: 'with-tools', ...FACES['/v1/chat/completions'](true) }), 503, '42', 'breaker');
});

test('a long refusal names no wait: a spent day is a 402, and its local-only route a 503, both without Retry-After', async () => {
  clock.t += 3_600_000;
  gateway.breakers.reset(null);
  gateway.catalogue.admit('daily');
  const plain = await post('/v1/chat/completions', { model: 'daily/m', ...FACES['/v1/chat/completions'](false) });
  assertWait(plain, 402, null, 'a spent day');
  gateway.breakers.reset(null);
  assertWait(await post('/v1/chat/completions', { model: 'only-daily', ...FACES['/v1/chat/completions'](false) }), 503, null, 'local-only');
});
