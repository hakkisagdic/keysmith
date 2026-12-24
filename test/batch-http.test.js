import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { hashKey } from '../src/keys.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const OWNER = 'test-key-owner';
const OTHER = 'test-key-other';
const ADMIN = 'test-key-admin';
const NO_BUDGET = 'test-key-no-budget';
const DENIED = 'test-key-denied-adapter';
const DUPLICATE = 'test-key-conflicting-entries';
const BATCH = '/v1/batches';
const SUBMIT = '/v1/messages/batches';
const LIVE = '/v1/messages';
const MODEL = 'test-model';
const message = (maxTokens) => ({ model: MODEL, max_tokens: maxTokens, messages: [{ role: 'user', content: 'hello' }] });
const batch = (maxTokens = 1000) => ({
  adapter: 'test-upstream', endpoint: LIVE, capUsd: 2,
  requests: [{ custom_id: 'row-1', method: 'POST', url: LIVE, body: message(maxTokens) }],
});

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

async function fixture(t, { enabled = true, auth = true, budget = 1 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-batch-http-'));
  const original = process.env.KEYSMITH_DATA;
  process.env.KEYSMITH_DATA = dir;
  t.after(() => {
    if (original === undefined) delete process.env.KEYSMITH_DATA;
    else process.env.KEYSMITH_DATA = original;
    return fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {});
  });
  const calls = [];
  const jobs = new Map();
  const upstreamBody = (outputTokens) => ({
    id: 'test-message', type: 'message', role: 'assistant', model: MODEL,
    content: [{ type: 'text', text: 'reply' }], stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: outputTokens },
  });
  let holdLive;
  const upstream = await listen(t, http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    const route = new URL(req.url, 'http://localhost').pathname.slice('/v1'.length);
    const endpoint = `/v1${route}`;
    calls.push({ endpoint, body });
    const json = (value) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.method === 'POST' && endpoint === SUBMIT) {
      const id = `provider-job-${jobs.size + 1}`;
      jobs.set(id, { requests: body.requests, canceled: false });
      return json({ id, processing_status: 'in_progress', request_counts: { processing: body.requests.length } });
    }
    const batchCall = /^\/v1\/messages\/batches\/([^/]+)(\/results|\/cancel)?$/.exec(endpoint);
    if (batchCall && jobs.has(batchCall[1])) {
      const job = jobs.get(batchCall[1]);
      if (batchCall[2] === '/cancel') {
        job.canceled = true;
        return json({ processing_status: 'canceling' });
      }
      if (batchCall[2] === '/results') {
        return res.end(job.requests.map((row) => JSON.stringify({
          custom_id: row.custom_id,
          result: job.canceled ? { type: 'canceled' } : { type: 'succeeded', message: upstreamBody(1000) },
        })).join('\n') + '\n');
      }
      return json({ processing_status: 'ended', request_counts: job.canceled ? { canceled: job.requests.length } : { succeeded: job.requests.length } });
    }
    if (endpoint === LIVE) {
      if (holdLive) await holdLive();
      return json(upstreamBody(1));
    }
    return res.writeHead(404).end('{}');
  }));
  const scoped = (key, usdPerMonth = budget) => ({ key, permissions: ['batch'], usdPerMonth });
  const cfg = {
    ...(enabled ? { batch: { enabled: true } } : {}),
    limits: { fastRefusalSeconds: 0 },
    auth: {
      enabled: auth, allowQueryApiKey: true,
      keys: [
        scoped(OWNER), { keyHash: hashKey(OTHER), permissions: ['batch'], usdPerMonth: budget },
        { key: ADMIN, admin: true, allow: ['batch', 'test-upstream'], usdPerMonth: budget },
        { key: NO_BUDGET, permissions: ['batch'] },
        { ...scoped(DENIED), deny: ['test-upstream'] },
        scoped(DUPLICATE), { key: DUPLICATE, usdPerMonth: budget },
      ],
    },
    adapters: { 'test-upstream': { kind: 'http', wire: 'anthropic', baseUrl: `${upstream}/v1`, models: [MODEL], apiKey: 'test-key-provider' } },
    pricing: { [`test-upstream/${MODEL}`]: { input: 1, output: 1000 } },
  };
  const usage = new UsageLog(undefined, { pricing: cfg.pricing });
  const base = await listen(t, createServer(new Gateway(cfg, { usage }), cfg, { usage }));
  const request = (route, { key = OWNER, method, body } = {}) => fetch(`${base}${route}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5000),
  });
  return {
    request, calls, usage, dir,
    pauseLive() {
      const arrived = Promise.withResolvers();
      const release = Promise.withResolvers();
      holdLive = () => { arrived.resolve(); return release.promise; };
      return { arrived: arrived.promise, release: release.resolve };
    },
  };
}

async function expectStatus(response, expected) {
  const body = await response.text();
  assert.equal(response.status, expected, body);
  return body;
}

test('batch API does not exist with the flag unset', async (t) => {
  const { request, calls } = await fixture(t, { enabled: false });
  await expectStatus(await request(BATCH, { key: null, body: batch() }), 404);
  assert.equal(calls.length, 0);
});

test('batch API remains closed with gateway auth off', async (t) => {
  const { request, calls } = await fixture(t, { auth: false });
  await expectStatus(await request(BATCH, { body: batch() }), 401);
  assert.equal(calls.length, 0);
});

test('batch create requires a header key, explicit permission, an allowed target, and a monthly budget', async (t) => {
  const { request, calls } = await fixture(t);
  await expectStatus(await request(`${BATCH}?api_key=${OWNER}`, { key: null, body: batch() }), 401);
  assert.match(await expectStatus(await request(BATCH, { key: ADMIN, body: batch() }), 403), /batch.*permission/);
  assert.match(await expectStatus(await request(BATCH, { key: NO_BUDGET, body: batch() }), 403), /usdPerMonth/);
  await expectStatus(await request(BATCH, { key: DENIED, body: batch() }), 403);
  await expectStatus(await request(BATCH, { key: DUPLICATE, body: batch() }), 403);
  assert.equal(calls.length, 0);
});

test('batch create validates the per-job cap and rejects requests outside the inline contract', async (t) => {
  const { request, calls } = await fixture(t);
  const { capUsd, ...uncapped } = batch();
  assert.match(await expectStatus(await request(BATCH, { body: uncapped }), 400), /capUsd/);
  await expectStatus(await request(BATCH, { body: { ...batch(), capUsd: 0.01 } }), 400);
  await expectStatus(await request(BATCH, { body: { ...batch(), input_file_id: 'not-a-local-file' } }), 400);
  const row = batch().requests[0];
  await expectStatus(await request(BATCH, { body: { ...batch(), requests: [{ ...row, url: '/v1/responses' }] } }), 400);
  await expectStatus(await request(BATCH, { body: { ...batch(), requests: Array(1001).fill(row) } }), 400);
  const largeRow = { ...row, body: { ...row.body, messages: [{ role: 'user', content: 'x'.repeat(1024 * 1024) }] } };
  await expectStatus(await request(BATCH, { body: { ...batch(), requests: [largeRow] } }), 413);
  assert.equal(calls.length, 0);
});

test('an over-budget batch returns 429 before submitting or keeping a reservation', async (t) => {
  const { request, calls, dir } = await fixture(t, { budget: 0.25 });
  await expectStatus(await request(BATCH, { body: batch() }), 429);
  assert.equal(calls.length, 0);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'batch')), []);
});

test('only the submitting key can operate a job; results settle usage once with no payload files', async (t) => {
  const { request, calls, usage, dir } = await fixture(t);
  const payload = batch();
  const job = JSON.parse(await expectStatus(await request(BATCH, { key: OTHER, body: payload }), 200));
  assert.equal(job.object, 'batch');
  assert.equal(job.status, 'in_progress');
  assert.match(job.id, /^batch_[a-f0-9]{32}$/);
  assert.deepEqual(calls[0].body, { requests: [{ custom_id: 'row-1', params: payload.requests[0].body }] });
  for (const [suffix, method] of [['', 'GET'], ['/results', 'GET'], ['/cancel', 'POST']]) {
    await expectStatus(await request(`${BATCH}/${job.id}${suffix}`, { method }), 404);
  }
  assert.equal(calls.length, 1);

  const status = JSON.parse(await expectStatus(await request(`${BATCH}/${job.id}`, { key: OTHER }), 200));
  assert.equal(status.status, 'completed');
  assert.deepEqual(status.request_counts, { total: 1, completed: 1, failed: 0 });
  for (let i = 0; i < 2; i++) {
    const results = await request(`${BATCH}/${job.id}/results`, { key: OTHER });
    assert.match(results.headers.get('content-type'), /ndjson/);
    const result = JSON.parse(await expectStatus(results, 200));
    assert.equal(result.custom_id, 'row-1');
    assert.equal(result.result.message.content[0].text, 'reply');
  }
  assert.deepEqual(fs.readdirSync(path.join(dir, 'batch')), [`${job.id}.json`]);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'batch', `${job.id}.json`), 'utf8'), /hello|reply|test-key-/);
  const rows = usage.tail(10).filter((row) => row.batch);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, `fp:${hashKey(OTHER).slice(0, 8)}`);
  assert.equal(rows[0].cost.usd, 0.5000005);
});

test('the owner can cancel a submitted batch', async (t) => {
  const { request } = await fixture(t);
  const job = JSON.parse(await expectStatus(await request(BATCH, { body: batch() }), 200));
  const canceled = JSON.parse(await expectStatus(await request(`${BATCH}/${job.id}/cancel`, { method: 'POST' }), 200));
  assert.equal(canceled.status, 'cancelled');
});

test('a pending batch prevents a live over-budget request and settlement still counts', async (t) => {
  const { request, calls } = await fixture(t);
  const job = JSON.parse(await expectStatus(await request(BATCH, { body: batch(1200) }), 200));
  const live = () => request(LIVE, { body: { ...message(500), model: `test-upstream/${MODEL}` } });
  const refused = await live();
  await expectStatus(refused, 402);
  assert.equal(refused.headers.get('retry-after'), null);
  assert.equal(calls.filter((call) => call.endpoint === LIVE).length, 0);

  await expectStatus(await request(`${BATCH}/${job.id}/results`), 200);
  await expectStatus(await request(BATCH, { body: batch(1100) }), 429);
  await expectStatus(await request(LIVE, { body: { ...message(450), model: `test-upstream/${MODEL}` } }), 200);
  assert.equal(calls.filter((call) => call.endpoint === SUBMIT).length, 1);
  assert.equal(calls.filter((call) => call.endpoint === LIVE).length, 1);
});

test('an in-flight live hold prevents batch submission until the request settles', async (t) => {
  const { request, calls, pauseLive } = await fixture(t);
  const gate = pauseLive();
  const live = request(LIVE, { body: { ...message(600), model: `test-upstream/${MODEL}` } });
  try {
    await Promise.race([gate.arrived, live.then((response) => assert.fail(`live request ended before upstream arrival: ${response.status}`))]);
    await expectStatus(await request(BATCH, { body: batch() }), 429);
    assert.equal(calls.filter((call) => call.endpoint === SUBMIT).length, 0);
  } finally {
    gate.release();
  }
  await expectStatus(await live, 200);
  await expectStatus(await request(BATCH, { body: batch() }), 200);
});

test('a live hold survives the UTC month rollover until its request settles', async (t) => {
  const { request, usage, pauseLive } = await fixture(t);
  const now = new Date();
  const rollover = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  usage.now = () => rollover - 1;
  const gate = pauseLive();
  const live = request(LIVE, { body: { ...message(600), model: `test-upstream/${MODEL}` } });
  try {
    await Promise.race([gate.arrived, live.then((response) => assert.fail(`live request ended before upstream arrival: ${response.status}`))]);
    usage.now = () => rollover;
    await expectStatus(await request(BATCH, { body: batch() }), 429);
  } finally {
    gate.release();
  }
  await expectStatus(await live, 200);
  await expectStatus(await request(BATCH, { body: batch() }), 200);
});

test('partial usage settlement retains the hold and retries without counting a row twice', async (t) => {
  const { request, usage, calls } = await fixture(t, { budget: 2 });
  const payload = batch(1200);
  payload.requests.push({ ...payload.requests[0], custom_id: 'row-2' });
  const job = JSON.parse(await expectStatus(await request(BATCH, { body: payload }), 200));
  const results = `${BATCH}/${job.id}/results`;
  const record = usage.record;
  let writes = 0;
  const failure = t.mock.method(usage, 'record', function (row, options) {
    if (options?.requireWrite && ++writes === 2) return false;
    return record.call(this, row, options);
  });
  await expectStatus(await request(results), 503);
  failure.mock.restore();
  const batchRows = () => usage.tail(10).filter((row) => row.batch);
  assert.equal(batchRows().length, 1);

  await expectStatus(await request(BATCH, { body: batch(950) }), 429);
  assert.equal(calls.filter((call) => call.endpoint === SUBMIT).length, 1);
  await expectStatus(await request(results), 200);
  assert.equal(batchRows().length, 2);
  assert.equal(new Set(batchRows().map((row) => row.id)).size, 2);
  await expectStatus(await request(BATCH, { body: batch(950) }), 200);
});
