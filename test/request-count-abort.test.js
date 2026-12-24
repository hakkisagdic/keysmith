/**
 * The count of requests a source was sent (`sent.requests`, and the day and minute counts of its catalogue
 * limits): a request whose caller had left before anything was sent is in none of them. No network but a
 * server of this file.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { CatalogueLimiter } from '../src/catalogue.js';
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
