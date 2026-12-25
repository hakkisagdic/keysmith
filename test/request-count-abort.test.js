/**
 * The count of requests a source was sent (`sent.requests`, and the day and minute counts of its catalogue
 * limits): a request whose caller had left before anything was sent is in none of them. No network but a
 * server of this file.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { CatalogueLimiter } from '../src/catalogue.js';
import { Gateway } from '../src/gateway.js';
import { HttpAdapter } from '../src/http-adapter.js';

const messages = [{ role: 'user', content: 'hi' }];
let upstream;
let hits = 0;

before(async () => {
  upstream = http.createServer((req, res) => {
    hits++;
    req.resume().on('end', () => res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
});

after(() => new Promise((r) => { upstream.closeAllConnections(); upstream.close(r); }));

/** Each way a request goes up, run to its end. */
const WAYS = {
  'a translated answer': ['openai', async (a, opts) => { for await (const evt of a.complete({ model: 'm', messages, ...opts })) void evt; }],
  'the chat relay': ['openai', async (a, opts) => (await a.rawChat({ model: 'm', messages, stream: true }, opts)).text()],
  'the Messages relay': ['anthropic', async (a, opts) => (await a.rawMessages({ model: 'm', messages, max_tokens: 5 }, opts)).text()],
};

for (const [name, [wire, ask]] of Object.entries(WAYS)) {
  test(`${name}: a request aborted before it was sent is not counted, one that was sent is`, async () => {
    const adapter = new HttpAdapter('a', { wire, baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: false, models: ['m'] });
    const entry = { limits: { requestsPerMinute: 5, requestsPerDay: 5 }, models: new Map() };
    adapter.limiter = new CatalogueLimiter({ catalogue: { get: () => new Map([['a', entry]]) } });
    const counts = () => { const s = adapter.limiter._st('a'); return [s.minute.length, s.dayCount]; };
    hits = 0;

    const sent = { requests: 0 };
    const gone = new AbortController();
    gone.abort(new Error('client disconnected'));
    await assert.rejects(ask(adapter, { signal: gone.signal, sent }), /client disconnected/);
    assert.deepEqual([sent.requests, counts(), hits], [0, [0, 0], 0]);

    await ask(adapter, { signal: new AbortController().signal, sent });
    assert.deepEqual([sent.requests, counts(), hits], [1, [1, 1], 1]);
  });
}

/** A peer that takes the connection and never says a word of TLS: the connection stays one that is being set up. */
async function mutePeer(t, onConnection) {
  const sockets = new Set();
  const peer = net.createServer((socket) => {
    sockets.add(socket.on('error', () => {}));
    onConnection();
  });
  await new Promise((r) => peer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => {
    for (const s of sockets) s.destroy();
    peer.close(r);
  }));
  return `https://127.0.0.1:${peer.address().port}/v1`;
}

for (const [name, [wire, ask]] of Object.entries(WAYS)) {
  /** An adapter with a day's limit, and all that is counted of it. */
  const counted = (baseUrl, more = {}) => {
    const adapter = new HttpAdapter('a', { wire, baseUrl, apiKey: false, models: ['m'], ...more });
    const entry = { limits: { requestsPerMinute: 5, requestsPerDay: 5 }, models: new Map() };
    adapter.limiter = new CatalogueLimiter({ catalogue: { get: () => new Map([['a', entry]]) } });
    const sent = { requests: 0 };
    return { adapter, sent, counts: () => { const s = adapter.limiter._st('a'); return [sent.requests, s.minute.length, s.dayCount]; } };
  };

  test(`${name}: a request aborted while its connection was being set up never left, and is not counted`, async (t) => {
    const gone = new AbortController();
    const { adapter, sent, counts } = counted(await mutePeer(t, () => gone.abort(new Error('client disconnected'))));
    await assert.rejects(ask(adapter, { signal: gone.signal, sent }), /client disconnected/);
    assert.deepEqual(counts(), [0, 0, 0]);
  });

  test(`${name}: a request aborted after it had left is counted`, async (t) => {
    const gone = new AbortController();
    const silent = http.createServer((req) => req.resume().on('end', () => gone.abort(new Error('client disconnected'))));
    await new Promise((r) => silent.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => {
      silent.closeAllConnections();
      silent.close(r);
    }));
    const { adapter, sent, counts } = counted(`http://127.0.0.1:${silent.address().port}/v1`);
    await assert.rejects(ask(adapter, { signal: gone.signal, sent }), /client disconnected/);
    assert.deepEqual(counts(), [1, 1, 1]);
  });

  test(`${name}: a source that lets the time limit pass while the connection is set up is counted as asked`, async (t) => {
    const { adapter, sent, counts } = counted(await mutePeer(t, () => {}), { timeoutMs: 150, timeoutRetries: 0 });
    await assert.rejects(ask(adapter, { signal: new AbortController().signal, sent }), /timeout after 150ms/);
    assert.deepEqual(counts(), [1, 1, 1]);
  });
}

test('a request sent again with a new key after a 401 is counted, and taken back when its caller leaves before it left', async (t) => {
  const gone = new AbortController();
  const url = `${await mutePeer(t, () => gone.abort(new Error('client disconnected')))}/chat/completions`;
  const adapter = new HttpAdapter('a', { wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', _apiKey: 'old', models: ['m'] });
  const entry = { limits: { requestsPerMinute: 5, requestsPerDay: 5 }, models: new Map() };
  adapter.limiter = new CatalogueLimiter({ catalogue: { get: () => new Map([['a', entry]]) } });
  adapter.renewKey = async () => {
    adapter.takeKey('new', adapter.headers);
    return 'new';
  };
  // The first answer is a stub, so that only the second request waits for its connection.
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const keys = [];
  globalThis.fetch = (u, o) => {
    keys.push(o.headers.authorization);
    return keys.length === 1 ? Promise.resolve(new Response('{}', { status: 401 })) : real(u, o);
  };
  const sent = { requests: 0 };
  const e = await adapter._meteredFetch(url, { method: 'POST', headers: () => adapter.authHeaders(), body: '{}', signal: gone.signal }, { sent, caller: gone.signal }).then(() => null, (err) => err);
  assert.match(e.message, /client disconnected/);
  assert.equal(e.notAsked, undefined, 'the source answered the first request');
  assert.deepEqual(keys, ['Bearer old', 'Bearer new']);
  const s = adapter.limiter._st('a');
  assert.deepEqual([sent.requests, s.minute.length, s.dayCount], [1, 1, 1]);
});

test('the gateway: a caller that leaves while the connection is set up leaves no leg that was asked, and no failure', async (t) => {
  const gone = new AbortController();
  const baseUrl = await mutePeer(t, () => gone.abort(new Error('client disconnected')));
  const gateway = new Gateway({
    adapters: { a: { kind: 'http', wire: 'openai', baseUrl, apiKey: false, models: ['m'] } },
    circuitBreaker: { enabled: true, failureThreshold: 1 },
  }, { log: () => {} });
  const e = await gateway.collect({ model: 'a/m', messages, signal: gone.signal }).then(() => null, (err) => err);
  assert.deepEqual([e.legs.asked, e.legs.last.requests], [false, 0]);
  assert.equal(gateway.breakers.snapshot().some((b) => b.consecutiveFailures), false);
  assert.deepEqual(gateway.legLatencySnapshot().legs, []);
});
