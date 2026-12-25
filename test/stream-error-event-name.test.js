/**
 * An error inside a translated stream (Anthropic and UHP wire): the event's name `error` decides that it is one,
 * whatever `type` its data carries, and an error whose text stands beside the type or in place of the error object
 * is told in that text. No network but a server of this file.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Gateway } from '../src/gateway.js';

const messages = [{ role: 'user', content: 'hi' }];
const data = (d) => `data: ${JSON.stringify(d)}\n\n`;
const named = (d) => `event: error\n${data(d)}`;
const delta = {
  anthropic: (text) => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
  uhp: (text) => ({ type: 'response.output_text.delta', delta: text }),
};
const last = {
  anthropic: { type: 'message_stop' },
  uhp: { type: 'response.completed', response: { id: 'r1', status: 'completed', output: [] } },
};
const WIRES = Object.keys(delta);
let upstream, answer, gateway;

before(async () => {
  upstream = http.createServer((req, res) => {
    req.resume().on('end', () => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(answer));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  gateway = new Gateway({
    adapters: Object.fromEntries(WIRES.map((wire) => [wire, { kind: 'http', wire, baseUrl, apiKey: false, models: ['m'] }])),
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
const errorOf = async (wire, text) => (await eventsOf(wire, text)).find((e) => e.type === 'error');

for (const wire of WIRES) {
  const start = data(delta[wire]('HALF'));
  const end = data(last[wire]);
  const error = { type: 'overloaded_error', message: 'FAKE overloaded' };

  test(`${wire}: \`event: error\` whose data is the error itself, with the error's own type, ends the stream as the wire's own error does`, async () => {
    for (const [ahead, behind] of [['', ''], [start, ''], [start, end]]) {
      const events = await eventsOf(wire, ahead + named(error) + behind);
      assert.deepEqual(events, await eventsOf(wire, ahead + named({ type: 'error', error }) + behind));
      assert.equal(events.find((e) => e.type === 'error')?.message, 'FAKE overloaded');
    }
  });

  test(`${wire}: such an error is a failure of the source, before and after some text, and one for the caller who has no text`, async () => {
    const failures = () => gateway.breakers.snapshot().find((b) => b.adapter === wire)?.consecutiveFailures;
    gateway.breakers.reset();
    answer = named(error);
    await assert.rejects(gateway.collect({ model: `${wire}/m`, messages }), /FAKE overloaded/);
    assert.equal(failures(), 1);
    answer = start + named(error);
    assert.equal((await gateway.collect({ model: `${wire}/m`, messages })).text, 'HALF');
    assert.equal(failures(), 2);
  });

  test(`${wire}: \`event: error\` decides also over the type of another event`, async () => {
    for (const d of [delta[wire]('FAKE text'), last[wire], { type: 'ping' }]) {
      const events = await eventsOf(wire, start + named(d) + end);
      assert.deepEqual(events.filter((e) => e.type === 'delta').map((e) => e.text), ['HALF'], JSON.stringify(d));
      assert.ok(events.some((e) => e.type === 'error'), JSON.stringify(d));
    }
  });

  test(`${wire}: an error with a type and its text in \`error\` or in \`message\` is told in that text`, async () => {
    for (const d of [{ type: 'error', error: 'FAKE no room left' }, { type: 'error', message: 'FAKE no room left' }]) {
      for (const frame of [data(d), named(d)]) assert.equal((await errorOf(wire, start + frame))?.message, 'FAKE no room left', frame);
    }
  });

  test(`${wire}: what stands beside such a text says whose fault it is`, async () => {
    const e = await errorOf(wire, data({ type: 'error', code: 'context_length_exceeded', message: 'FAKE too long' }));
    assert.deepEqual([e.message, e.requestFault], ['FAKE too long', true]);
    const busy = await errorOf(wire, data({ type: 'error', status: 529, message: 'FAKE busy' }));
    assert.deepEqual([busy.message, busy.requestFault, busy.upstreamStatus], ['FAKE busy', undefined, 529]);
  });

  test(`${wire}: the number of an error counts also when it stands beside it, and one in the error goes first`, async () => {
    const message = 'FAKE refused';
    for (const [d, requestFault, upstreamStatus] of [
      [{ error: message, status: 400 }, true, 400],
      [{ error: message, code: 413 }, true, 413],
      [{ error: { type: 'api_error', message }, status: 422 }, true, 422],
      [{ error: 400, message }, true, 400],
      [{ error: message, status: 529 }, undefined, 529],
      [{ error: { code: 529, message }, status: 400 }, undefined, 529],
      [{ error: { type: 'invalid_request_error', message }, status: 200 }, true, undefined], // the status of the answer
      [{ error: { type: 'invalid_request_error', message }, code: 'invalid_api_key' }, undefined, undefined],
    ]) {
      for (const frame of [data(d), data({ type: 'error', ...d }), named(d)]) {
        const e = await errorOf(wire, start + frame);
        assert.deepEqual([e?.message, e?.requestFault, e?.upstreamStatus], [message, requestFault, upstreamStatus], frame);
      }
    }
  });

  test(`${wire}: a fault of the request whose number stands beside the error is a 400 and no failure of the source`, async () => {
    gateway.breakers.reset();
    answer = data({ type: 'error', error: 'FAKE request refused', status: 400 });
    await assert.rejects(gateway.collect({ model: `${wire}/m`, messages }), (e) => e.status === 400 && /FAKE request refused/.test(e.message));
    assert.equal(gateway.breakers.snapshot().find((b) => b.adapter === wire)?.consecutiveFailures ?? 0, 0);
  });

  test(`${wire}: an error that is only flagged is told in the message beside it`, async () => {
    for (const frame of [data({ type: 'error', error: true, message: 'FAKE no room left' }), named({ error: true, message: 'FAKE no room left' })]) {
      assert.equal((await errorOf(wire, start + frame))?.message, 'FAKE no room left', frame);
    }
  });
}

test('uhp: a `response.failed` with its error in words, the number in the response or beside it', async () => {
  const response = { id: 'r1', status: 'failed', error: 'FAKE refused' };
  for (const d of [{ response: { ...response, code: 400 } }, { response, status: 400 }, { error: 'FAKE refused', status: 400 }]) {
    const e = await errorOf('uhp', data({ type: 'response.failed', ...d }));
    assert.deepEqual([e?.message, e?.requestFault, e?.upstreamStatus], ['FAKE refused', true, 400], JSON.stringify(d));
  }
});

test('uhp: a `response.failed` under `event: error` keeps the reason it has in its response, as does one with a type of its own', async () => {
  const failed = { type: 'response.failed', response: { id: 'r1', status: 'failed', error: { code: 'server_error', message: 'FAKE failed' } } };
  assert.equal((await errorOf('uhp', named(failed)))?.message, 'FAKE failed');
  assert.equal((await errorOf('uhp', named({ ...failed, type: 'server_error' })))?.message, 'FAKE failed');
});
