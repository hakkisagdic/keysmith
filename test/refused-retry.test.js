/**
 * A source that was asked and stayed silent until its time limit, whose next request keysmith itself then
 * refused (its catalogue limit, its closed account): the client gets the refusal, but the timeout is the
 * source's own, for its latency and for its circuit breaker. A silent upstream never answers and the
 * gateway's clock stands still, so nothing here depends on how fast the machine is.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { UsageLog } from '../src/usage.js';

const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);
const COOLDOWN = 30_000;
const messages = [{ role: 'user', content: 'hi' }];
const TOOLS = { face: 'openai', spec: { tools: [{ name: 'look', parameters: { type: 'object', properties: {} } }], choice: { mode: 'auto' } }, messages };
const plays = {};
let dir, upstream;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-refused-retry-'));
  upstream = http.createServer((req, res) => {
    const play = plays[req.url.split('/')[1]];
    play.hits++;
    const reply = play.does.shift();
    req.resume().on('end', () => {
      if (reply) res.writeHead(reply.status, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
});

after(async () => {
  upstream.closeAllConnections();
  await new Promise((r) => upstream.close(r));
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

/** A gateway on one source of its own; `does`: its answers in order, silence once they are used up. `config(id)`: more of the gateway's config. */
function rig({ requestsPerDay = 1, does = [], usage = null, config = () => ({}), ...adapter } = {}) {
  const id = `s${Object.keys(plays).length + 1}`;
  plays[id] = { hits: 0, does };
  const catalogue = path.join(dir, `${id}.json`);
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: [{ id: `${id}-src`, group: 'g', reach: { keysmith: id }, limits: { requestsPerDay }, models: [{ id: 'm' }] }] }));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/${id}/v1`;
  const gateway = new Gateway({
    adapters: { [id]: { kind: 'http', wire: 'openai', baseUrl, apiKey: false, models: ['m'], timeoutMs: 150, timeoutRetries: 1, ...adapter } },
    catalogue,
    routing: { order: 'latency' },
    circuitBreaker: { enabled: true, failureThreshold: 1, cooldownMs: COOLDOWN },
    ...config(id),
  }, { log: () => {}, now: () => NOW, ...(usage ? { usage } : {}) });
  return {
    id,
    gateway,
    hits: () => plays[id].hits,
    ask: (more) => gateway.collect({ model: `${id}/m`, messages, ...more }).then(() => null, (e) => e),
    /** Its latency entry, and what its breaker says. */
    verdict: () => {
      const b = gateway.breakers.snapshot()[0];
      return {
        order: gateway.legLatencySnapshot().legs.map((l) => l.order),
        breaker: b && b.state !== 'closed' ? [b.state, b.lastStatus, b.retryAfterMs] : 'closed',
      };
    },
  };
}

// The timeout's own status, and the breaker's own cooldown: not the refusal's wait, which goes on until midnight.
const COUNTED = { order: [{ held: true }], breaker: ['open', 504, COOLDOWN] };
const NOTHING = { order: [], breaker: 'closed' };

test('silent, and the limits refuse the second request: the timeout counts for its latency and its breaker', async () => {
  const r = rig();
  const e = await r.ask();
  assert.deepEqual([e.status, Boolean(e.localLimit), r.hits()], [429, true, 1], 'the client still gets the refusal');
  assert.deepEqual(r.verdict(), COUNTED);
});

test('silent twice, and the limits refuse the third request', async () => {
  const r = rig({ requestsPerDay: 2, timeoutRetries: 2 });
  assert.ok((await r.ask()).localLimit);
  assert.equal(r.hits(), 2);
  assert.deepEqual(r.verdict(), COUNTED);
});

test('silent, and its account is closed before the second request: the timeout counts', async () => {
  const r = rig({ requestsPerDay: 9 });
  const { catalogue } = r.gateway;
  const admit = catalogue.admit.bind(catalogue);
  catalogue.admit = (...args) => {
    const d = admit(...args);
    catalogue.noteAccountRefusal(r.id, 402); // another request's refusal, while this one is out
    return d;
  };
  const e = await r.ask();
  assert.deepEqual([e.status, e.accountClosed, r.hits()], [402, true, 1]);
  assert.deepEqual(r.verdict(), COUNTED);
});

test('an EMULATE request that stays silent and may not be sent again: the timeout counts', async () => {
  const r = rig({ wire: 'uhp', toolMode: 'emulate' });
  assert.ok((await r.ask({ tools: TOOLS })).localLimit);
  assert.equal(r.hits(), 1);
  assert.deepEqual(r.verdict(), COUNTED);
});

test('native tools that stay silent, and the limits refuse the EMULATE request after them: the timeout counts', async () => {
  const r = rig({ wire: 'uhp', toolMode: 'auto', timeoutRetries: 0 });
  const e = await r.ask({ tools: TOOLS });
  assert.ok(e.localLimit);
  assert.deepEqual([e.toolMode, r.hits()], ['emulate', 1]);
  assert.deepEqual(r.verdict(), COUNTED);
});

test('a refusal without a request before it still counts for nothing', async () => {
  const r = rig();
  assert.equal(r.gateway.catalogue.admit(r.id).ok, true); // the day's one request is gone
  assert.ok((await r.ask()).localLimit);
  assert.equal(r.hits(), 0);
  assert.deepEqual(r.verdict(), NOTHING);
});

test('native tools timed out, EMULATE got an answer it cannot use, and its next request is refused: the source is back, and nothing counts', async () => {
  // The timeout is one the source tells (504): EMULATE asks again only with much of `timeoutMs` left.
  const late = { status: 504, body: { error: { message: 'FAKE timeout' } } };
  const prose = { status: 200, body: { id: 'r1', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'prose' }] }] } };
  const r = rig({ requestsPerDay: 2, wire: 'uhp', toolMode: 'auto', timeoutMs: 60_000, does: [late, prose] });
  assert.ok((await r.ask({ tools: TOOLS })).localLimit);
  assert.equal(r.hits(), 2);
  assert.deepEqual(r.verdict(), NOTHING);
});

/* ------------------------------------------- native tools that fail in another way than by silence */

const native = (more) => rig({ wire: 'uhp', toolMode: 'auto', timeoutRetries: 0, ...more });
const refusal = (status) => ({ status, body: { error: { message: 'FAKE refusal' } } });

for (const status of [401, 402, 429, 500, 503]) {
  test(`native tools answered with a ${status}, and the limits refuse the EMULATE request after them: a failure of the source`, async () => {
    const r = native({ does: [refusal(status)] });
    const e = await r.ask({ tools: TOOLS });
    assert.deepEqual([e.status, Boolean(e.localLimit), r.hits()], [429, true, 1], 'the client still gets the refusal');
    assert.deepEqual(r.verdict(), { order: [{ held: true }], breaker: ['open', status, COOLDOWN] });
  });
}

for (const status of [400, 403, 404, 413, 422]) {
  test(`native tools answered with a ${status}, and the limits refuse the EMULATE request after them: no failure of the source`, async () => {
    const r = native({ does: [refusal(status)] });
    assert.ok((await r.ask({ tools: TOOLS })).localLimit);
    assert.equal(r.hits(), 1);
    assert.equal(r.verdict().breaker, 'closed');
    // And for the order of the legs it is what it is without a second request.
    const alone = rig({ wire: 'uhp', toolMode: 'uhp', timeoutRetries: 0, does: [refusal(status)] });
    await alone.ask({ tools: TOOLS });
    assert.deepEqual(r.verdict(), alone.verdict());
  });
}

test('native tools whose key cannot be read, and the limits refuse the EMULATE request: a failure of the source', async () => {
  const r = native();
  assert.equal(r.gateway.catalogue.admit(r.id).ok, true); // the day's one request is gone
  const adapter = r.gateway.adapters.get(r.id);
  const { authHeaders } = adapter;
  adapter.authHeaders = () => {
    adapter.authHeaders = authHeaders;
    throw Object.assign(new Error('FAKE key cannot be read'), { sourceBroken: true, status: 500 });
  };
  assert.ok((await r.ask({ tools: TOOLS })).localLimit);
  assert.equal(r.hits(), 0);
  assert.equal(r.verdict().breaker[0], 'open');
});

test('native tools answered with a 401, and the EMULATE prompt is over maxPromptChars: a failure of the source', async () => {
  const r = native({ requestsPerDay: 9, maxPromptChars: 10, does: [refusal(401)] });
  assert.match((await r.ask({ tools: TOOLS })).message, /maxPromptChars/);
  assert.equal(r.hits(), 1);
  assert.deepEqual(r.verdict().breaker, ['open', 401, COOLDOWN]);
});

test('a source that only does not know native tools has not failed when the limits refuse EMULATE', async () => {
  const r = native({ does: [{ status: 200, body: { id: 'r1', status: 'completed', metadata: { ignored_fields: ['tools'] }, output: [] } }] });
  assert.ok((await r.ask({ tools: TOOLS })).localLimit);
  assert.equal(r.hits(), 1);
  assert.deepEqual(r.verdict(), NOTHING);
});

/* ---------------------------------------------------------------- the classifier of a virtual model */

/** The usage row of one classifier call to a source that stays silent; `before(r)` runs ahead of it. */
async function classifierRow(before = () => {}) {
  const usage = new UsageLog(path.join(dir, `usage-${Object.keys(plays).length}.jsonl`));
  const r = rig({
    usage,
    config: (id) => ({ virtualModels: { 'auto/x': { classifier: `${id}/m`, classifierTimeoutMs: 15_000, tiers: { simple: [`${id}/m`], medium: [`${id}/m`], complex: [`${id}/m`] } } } }),
  });
  before(r);
  await r.gateway.explainRoute('auto/x', 'FAKE prompt');
  await r.gateway.settleClassifierCalls();
  return { row: usage.tail(1)[0], hits: r.hits() };
}

test('a classifier that stayed silent and may not be asked again: what it used is unknown', async () => {
  const { row, hits } = await classifierRow();
  assert.deepEqual([row.purpose, row.status, row.requests, hits], ['classifier', 'error', 1, 1]);
  assert.deepEqual([row.usage, row.cost?.usd ?? null], [null, null]);
  assert.match(row.usageReason ?? '', /did not answer within its time limit/);
});

test('a classifier that was refused before it was asked at all says nothing of a usage, as before', async () => {
  const { row, hits } = await classifierRow((r) => r.gateway.catalogue.admit(r.id));
  assert.deepEqual([row.purpose, row.requests, hits], ['classifier', 0, 0]);
  assert.deepEqual([row.usage, row.usageReason], [undefined, undefined]);
});
