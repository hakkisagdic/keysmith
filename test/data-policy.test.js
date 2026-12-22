import './own-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { Gateway } from '../src/gateway.js';
import { hashKey } from '../src/keys.js';
import { createServer } from '../src/server.js';

const chat = '/v1/chat/completions';
const messages = [{ role: 'user', content: 'test prompt' }];
const policy = { trainsOnData: false, retentionDays: 7, region: 'eu' };

async function listen(t, server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function fixture(t, { allowUnknown = false } = {}) {
  const calls = [];
  const upstream = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const source = req.url.split('/')[1];
    calls.push({ source, body });
    const send = (status, payload) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    if (source === 'retry') return send(503, { error: { message: 'temporarily unavailable' } });
    if (source === 'decision') return send(200, { decisions: [] });
    if (req.url.endsWith('/count_tokens')) return send(200, { input_tokens: 2 });
    if (req.url.endsWith('/embeddings')) return send(200, { data: [{ embedding: [1] }] });
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: source }, finish_reason: 'stop' }] })}\n\n`);
      return res.end('data: [DONE]\n\n');
    }
    return send(200, { choices: [{ message: { content: source }, finish_reason: 'stop' }] });
  }));
  const unrestricted = randomUUID();
  const restricted = randomUUID();
  const invalid = randomUUID();
  const duplicate = randomUUID();
  const source = (id, dataPolicy, wire = 'openai') => ({
    kind: 'http', wire, baseUrl: `${upstream}/${id}/v1`, apiKey: false, models: ['model'],
    ...(dataPolicy === undefined ? {} : { dataPolicy }),
  });
  const cfg = {
    auth: { enabled: true, keys: [
      unrestricted,
      { keyHash: hashKey(restricted), permissions: ['batch'], requireDataPolicy: { trainsOnData: false } },
      { key: invalid, requireDataPolicy: {} },
      duplicate, { keyHash: hashKey(duplicate), requireDataPolicy: policy },
    ] },
    batch: { enabled: true },
    routing: { allowUnknownDataPolicy: allowUnknown },
    adapters: {
      training: source('training', { ...policy, trainsOnData: true }),
      unknown: source('unknown'),
      distant: source('distant', { ...policy, region: 'us' }),
      long: source('long', { ...policy, retentionDays: 8 }),
      retry: { ...source('retry', policy), retries: 0 },
      private: source('private', policy),
      counter: source('counter', { ...policy, trainsOnData: true }, 'anthropic'),
      decision: { kind: 'decision', baseUrl: `${upstream}/decision`, apiKey: false, models: ['decision-model'], dataPolicy: policy },
    },
    aliases: {
      mixed: ['training/model', 'unknown/model', 'distant/model', 'long/model', 'retry/model', 'private/model'],
    },
    virtualModels: {
      'auto/test': {
        classifier: 'training/model',
        tiers: { simple: ['training/model'], medium: ['private/model'], complex: ['long/model'] },
        rules: [{ match: 'complex example', label: 'complex' }],
      },
    },
  };
  const base = await listen(t, createServer(new Gateway(cfg), cfg));
  const request = (route, body, key = unrestricted) => fetch(base + route, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  return { request, calls, restricted, invalid, duplicate };
}

async function refused(response) {
  assert.equal(response.status, 403);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.equal((await response.json()).error.code, 'policy_unsatisfied');
}

test('request and key requirements both hold before ordered alias failover', async (t) => {
  const { request, calls, restricted } = await fixture(t);
  const response = await request(chat, {
    model: 'mixed', messages, requireDataPolicy: { retentionDays: 7, region: 'eu' },
  }, restricted);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, 'private');
  assert.deepEqual([...new Set(calls.map(({ source }) => source))], ['retry', 'private']);
  assert.ok(calls.every(({ body }) => !Object.hasOwn(body, 'requireDataPolicy')));
});

test('virtual policy routing uses only the default tier or a local rule, even on a streaming refusal', async (t) => {
  const { request, calls, restricted } = await fixture(t);
  await refused(await request(chat, {
    model: 'auto/test', messages, stream: true, requireDataPolicy: { region: 'us' },
  }, restricted));
  assert.equal(calls.length, 0);
  const response = await request(chat, {
    model: 'auto/test', messages, requireDataPolicy: policy,
  });
  assert.equal(response.status, 200);
  await response.json();
  const ruled = await request(chat, {
    model: 'auto/test', messages: [{ role: 'user', content: 'complex example' }],
    requireDataPolicy: { ...policy, retentionDays: 8 },
  });
  assert.equal(ruled.status, 200);
  await ruled.json();
  assert.deepEqual(calls.map(({ source }) => source), ['private', 'long']);
});

test('only an operator opt-in admits an unknown label, never a known mismatch or a contradiction', async (t) => {
  const { request, calls, restricted } = await fixture(t, { allowUnknown: true });
  const body = { model: 'unknown/model', messages, requireDataPolicy: policy };
  const response = await request(chat, body);
  assert.equal(response.status, 200);
  await response.json();
  await refused(await request(chat, { ...body, model: 'training/model' }));
  await refused(await request(chat, { ...body, requireDataPolicy: { trainsOnData: true } }, restricted));
  assert.deepEqual(calls.map(({ source }) => source), ['unknown']);
});

test('malformed requirements and a duplicate key with conflicting policies fail closed', async (t) => {
  const { request, calls, invalid, duplicate } = await fixture(t);
  for (const requireDataPolicy of [{}, { trainsOnData: 'false' }, { retentionDays: -1 }, { allowUnknown: true }]) {
    assert.equal((await request(chat, { model: 'training/model', messages, requireDataPolicy })).status, 400);
  }
  for (const key of [invalid, duplicate]) {
    assert.equal((await request(chat, { model: 'training/model', messages }, key)).status, 403);
  }
  assert.equal(calls.length, 0);
});

test('provider-bound paths reject ineligible sources before dispatch', async (t) => {
  const { request, calls, restricted } = await fixture(t);
  const checks = [
    ['/v1/messages', { model: 'counter/model', messages, stream: true }, restricted],
    ['/v1/responses', { model: 'training/model', input: 'test', stream: true, tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }] }, restricted],
    ['/v1/messages/count_tokens', { model: 'counter/model', messages }, restricted],
    ['/v1/embeddings', { model: 'training/model', input: 'test' }, restricted],
    ['/v1/systemone', { model: 'decision-model', requireDataPolicy: { region: 'us' } }],
    ['/v1/batches', { adapter: 'counter' }, restricted],
  ];
  for (const [route, body, key] of checks) await t.test(route, async () => refused(await request(route, body, key)));
  assert.equal(calls.length, 0);
});

test('matching decisions remove the gateway-only field before forwarding', async (t) => {
  const { request, calls } = await fixture(t);
  const body = { model: 'decision-model', questions: ['test'] };
  const response = await request('/v1/decisions', { ...body, requireDataPolicy: policy });
  assert.equal(response.status, 200);
  await response.json();
  assert.deepEqual(calls, [{ source: 'decision', body }]);
});
