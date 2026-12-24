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

/** A gateway on one source of its own; `does`: its answers in order, silence once they are used up. */
function rig({ requestsPerDay = 1, does = [], ...adapter } = {}) {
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
  }, { log: () => {}, now: () => NOW });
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
