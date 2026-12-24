/**
 * An error inside a translated stream whose data has no `type` (a proxy's own error, or one that says so in the
 * `event:` line only): on the Anthropic and the UHP wire it is the error that the same event with the field is.
 * No network but a server of this file.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Gateway } from '../src/gateway.js';

const messages = [{ role: 'user', content: 'hi' }];
const data = (d) => `data: ${typeof d === 'string' ? d : JSON.stringify(d)}\n\n`;
const WIRES = {
  anthropic: {
    start: data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'HALF' } }),
    end: data({ type: 'message_stop' }),
  },
  uhp: {
    start: data({ type: 'response.output_text.delta', delta: 'HALF' }),
    end: data({ type: 'response.completed', response: { id: 'r1', status: 'completed', output: [] } }),
  },
};
let upstream, answer, gateway;

before(async () => {
  upstream = http.createServer((req, res) => {
    req.resume().on('end', () => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(answer));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  gateway = new Gateway({
    adapters: Object.fromEntries(Object.keys(WIRES).map((wire) => [wire, { kind: 'http', wire, baseUrl, apiKey: false, models: ['m'] }])),
    circuitBreaker: { enabled: true, failureThreshold: 100 },
  }, { log: () => {} });
});

after(() => new Promise((r) => { upstream.closeAllConnections(); upstream.close(r); }));

/** What the adapter makes of a stream. */
async function eventsOf(wire, text) {
  answer = text;
  const events = [];
  for await (const evt of gateway.adapters.get(wire).complete({ model: 'm', messages })) events.push(evt);
  return events;
}

for (const [wire, { start, end }] of Object.entries(WIRES)) {
  const error = { type: 'overloaded_error', message: 'FAKE overloaded', code: 529 };
  const typed = data({ type: 'error', error });
  for (const [what, frame] of [
    ['an `error` and no `type`', data({ error })],
    ['the same under `event: error`', `event: error\n${data({ error })}`],
    ['the error itself under `event: error`', `event: error\n${data({ message: error.message, code: error.code })}`],
  ]) {
    test(`${wire}: a frame with ${what} ends the stream as one with the field does`, async () => {
      for (const [before, behind] of [['', ''], [start, ''], [start, end]]) {
        const events = await eventsOf(wire, before + frame + behind);
        assert.deepEqual(events, await eventsOf(wire, before + typed + behind));
        assert.match(events.find((e) => e.type === 'error')?.message ?? '', /FAKE overloaded/);
      }
    });
  }

  test(`${wire}: an error in words, as text or as JSON, is told in its own words`, async () => {
    for (const frame of [`event: error\n${data('FAKE overloaded')}`, `event: error\n${data('"FAKE overloaded"')}`, data({ error: 'FAKE overloaded' })]) {
      assert.equal((await eventsOf(wire, start + frame)).find((e) => e.type === 'error')?.message, 'FAKE overloaded', frame);
    }
  });

  test(`${wire}: such an error is a failure for the caller and for the source`, async () => {
    gateway.breakers.reset();
    answer = data({ error });
    await assert.rejects(gateway.collect({ model: `${wire}/m`, messages }), /FAKE overloaded/);
    assert.equal(gateway.breakers.snapshot().find((b) => b.adapter === wire)?.consecutiveFailures, 1);
  });

  test(`${wire}: a frame without a type that holds no error is passed over as before`, async () => {
    for (const frame of [data({ error: null }), data({ note: 'an "error" in words' }), data('null'), data('not JSON'), 'event: ping\ndata: {}\n\n']) {
      const events = await eventsOf(wire, start + frame + end);
      assert.deepEqual(events, await eventsOf(wire, start + end), frame);
    }
  });
}
