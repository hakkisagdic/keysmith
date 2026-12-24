/**
 * What a relayed answer is when its source names no `content-type`: its first bytes say so (src/answer-type.js),
 * for both relays, for the check for a prompt Ollama cut, and for the thought signatures. Whether the client's
 * stream is open before the source speaks is a gate, no waiting time: one gateway opens a stream at once and the
 * source waits for that, the other holds it for longer than a test runs. Fake upstreams only.
 */
import { after, before, beforeEach, test as run } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { ThoughtSignatures } from '../src/thought-signatures.js';
import { UsageLog } from '../src/usage.js';

/** A gateway that waits for what its source sends only later would wait for ever: that is a failure, not a run that hangs. */
const test = (name, fn) => run(name, { timeout: 5_000 }, fn);

function gate() {
  let open;
  const opened = new Promise((r) => (open = r));
  return { open, opened };
}
const data = (d) => `data: ${JSON.stringify(d)}\n\n`;
const messages = [{ role: 'user', content: 'hi' }];
const chatTools = [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }];
const FACES = {
  chat: {
    url: '/v1/chat/completions',
    first: 'chat1',
    route: 'chat',
    body: { messages, tools: chatTools },
    json: JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'WHOLE' }, finish_reason: 'stop' }], usage: { prompt_tokens: 6, completion_tokens: 2 } }),
    sse: data({ id: 'x', choices: [{ index: 0, delta: { content: 'STREAMED' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n',
  },
  messages: {
    url: '/v1/messages',
    first: 'messages1',
    route: 'messages',
    body: { max_tokens: 20, messages, tools: [{ name: 'look', input_schema: { type: 'object', properties: {} } }] },
    json: JSON.stringify({ id: 'x', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'WHOLE' }], stop_reason: 'end_turn', usage: { input_tokens: 6, output_tokens: 2 } }),
    sse: `event: content_block_delta\n${data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'STREAMED' } })}event: message_stop\n${data({ type: 'message_stop' })}`,
  },
};

let dir, upstream, usage;
let plays; // source id -> (res, body) => what it answers
const asked = []; // [source id, body]
const gateways = {}; // `atOnce`: a streamed request's headers go out at once; `never`: not before its answer

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-answer-type-'));
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c)).on('end', () => {
      const id = req.url.split('/')[1];
      if (req.url.includes('/api/')) return res.writeHead(404).end(); // Ollama's own API: nothing is known of the model
      const body = JSON.parse(raw);
      asked.push([id, body]);
      return plays[id](res, body);
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const at = (id, wire, extra = {}) => [id, { kind: 'http', wire, baseUrl: `http://127.0.0.1:${upstream.address().port}/${id}/v1`, apiKey: false, models: ['m'], ...extra }];
  usage = new UsageLog(path.join(dir, 'usage.jsonl'));
  for (const [name, streamHoldMs] of [['atOnce', 0], ['never', 600_000]]) {
    const cfg = {
      auth: { enabled: false },
      limits: { streamHoldMs },
      circuitBreaker: { enabled: true, failureThreshold: 100 },
      adapters: Object.fromEntries([
        at('chat1', 'openai'), at('chat2', 'openai'), at('messages1', 'anthropic'), at('messages2', 'anthropic'),
        at('ollama', 'openai', { ollama: true }), at('signed', 'openai', { thoughtSignatures: true }),
      ]),
      aliases: { chat: ['chat1/m', 'chat2/m'], messages: ['messages1/m', 'messages2/m'] },
    };
    const gateway = new Gateway(cfg, { log: () => {}, usage });
    const server = createServer(gateway, cfg, { usage, log: () => {} });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    gateways[name] = { gateway, server };
  }
});

after(async () => {
  for (const s of [...Object.values(gateways).map((g) => g.server), upstream]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

beforeEach(() => {
  plays = {};
  asked.length = 0;
  for (const { gateway } of Object.values(gateways)) gateway.breakers.reset();
});

/** The answer read to its end; `onOpen` and `onBytes(text)` run when the client has its headers and more of its text. */
async function ask(hold, { url, body }, model, { stream = true, onOpen, onBytes, ...more } = {}) {
  const res = await fetch(`http://127.0.0.1:${gateways[hold].server.address().port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, ...more, model, stream }) });
  onOpen?.();
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    text += decoder.decode(chunk, { stream: true });
    onBytes?.(text);
  }
  return { status: res.status, type: res.headers.get('content-type'), text, row: usage.tail(1)[0] };
}

/** The errors an SSE reader sees: it reads `data:` lines alone. */
const sseErrors = (text) => text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6))).filter((d) => d.error);
const failures = (hold, id) => gateways[hold].gateway.breakers.snapshot().find((s) => s.adapter === id)?.consecutiveFailures ?? 0;

for (const [name, face] of Object.entries(FACES)) {
  // The source waits for the client's open stream with its whole answer, or has sent its headers before it.
  for (const [when, early] of [['its headers too', false], ['its body only', true]]) {
    /** A source that answers in untyped JSON once the client's stream is open. */
    const late = (opened) => async (res) => {
      if (!early) await opened;
      res.writeHead(200);
      res.flushHeaders();
      await opened;
      res.end(face.json);
    };

    test(`${name}: untyped JSON for a stream that is open goes to the next source (${when} after the opening)`, async () => {
      const client = gate();
      plays[face.first] = late(client.opened);
      plays[`${name}2`] = (res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(face.sse);
      const x = await ask('atOnce', face, face.route, { onOpen: client.open });
      assert.match(x.type, /^text\/event-stream/);
      assert.deepEqual(asked.map(([id]) => id), [`${name}1`, `${name}2`]);
      assert.ok(x.text.endsWith(face.sse), x.text);
      assert.doesNotMatch(x.text, /WHOLE/);
      assert.deepEqual([x.row.status, x.row.failedLegs?.map((l) => l.adapter)], ['ok', [face.first]]);
    });

    test(`${name}: without a next source it ends the stream with an error (${when} after the opening)`, async () => {
      plays[face.first] = (res) => res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"down"}}');
      await ask('atOnce', face, `${face.first}/m`);
      assert.equal(failures('atOnce', face.first), 1);
      const client = gate();
      plays[face.first] = late(client.opened);
      const x = await ask('atOnce', face, `${face.first}/m`, { onOpen: client.open });
      assert.equal(sseErrors(x.text).length, 1, x.text);
      assert.match(x.text, /answered without SSE/);
      assert.doesNotMatch(x.text, /WHOLE/);
      assert.equal(x.row.status, 'error');
      assert.equal(failures('atOnce', face.first), 1, 'no success of the source either');
    });
  }

  test(`${name}: untyped JSON is application/json while no headers are out, byte for byte`, async () => {
    const blank = gate();
    plays[face.first] = async (res) => {
      res.writeHead(200);
      res.write('\r\n ');
      await blank.opened;
      res.end(face.json);
    };
    // The blank bytes are with the gateway before the rest is sent: they alone decide nothing, and are not lost.
    const { gateway } = gateways.never;
    const adapter = gateway.adapters.get(face.first);
    const way = name === 'chat' ? 'rawChat' : 'rawMessages';
    const raw = adapter[way];
    adapter[way] = async (...args) => {
      const res = await raw.apply(adapter, args);
      setImmediate(blank.open);
      return res;
    };
    try {
      const x = await ask('never', face, `${face.first}/m`);
      assert.match(x.type, /^application\/json/);
      assert.equal(x.text, `\r\n ${face.json}`);
      assert.deepEqual([x.row.status, x.row.usage.input, x.row.usage.output], ['ok', 6, 2]);
    } finally {
      adapter[way] = raw;
    }
  });

  test(`${name}: an untyped stream is passed on as it comes, a comment at its head included`, async () => {
    const got = gate();
    plays[face.first] = async (res) => {
      res.writeHead(200);
      res.write('\n: hello\n\n');
      await got.opened; // a relay that waited for more would never get it
      res.end(face.sse);
    };
    const x = await ask('never', face, `${face.first}/m`, { onBytes: got.open });
    assert.match(x.type, /^text\/event-stream/);
    assert.equal(x.text, `\n: hello\n\n${face.sse}`);
    assert.equal(x.row.status, 'ok');
  });

  test(`${name}: an untyped answer without a byte in it is what the client asked for`, async () => {
    plays[face.first] = (res) => res.writeHead(200).end();
    assert.match((await ask('never', face, `${face.first}/m`)).type, /^text\/event-stream/);
    assert.match((await ask('never', face, `${face.first}/m`, { stream: false })).type, /^application\/json/);
  });
}

test('a client that leaves while the first bytes are awaited stops the source', async () => {
  const [headers, stopped] = [gate(), gate()];
  plays.chat1 = (res) => {
    res.on('close', stopped.open);
    res.writeHead(200);
    res.write('\n');
    headers.open();
  };
  const left = new AbortController();
  const { port } = gateways.never.server.address();
  const answer = fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', signal: left.signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...FACES.chat.body, model: 'chat1/m', stream: true }) });
  await headers.opened;
  left.abort();
  await assert.rejects(answer, { name: 'AbortError' });
  await stopped.opened;
  assert.equal(failures('never', 'chat1'), 0);
});

/* ------------------------------------------------------------------------ Ollama */

const CUT = { prompt_tokens: 1538, completion_tokens: 3 };
const LONG = [{ role: 'user', content: 'a line of a long text that does not fit the model. '.repeat(900) }];
const usageEvent = (counts) => data({ id: 'x', choices: [], usage: counts });

test('ollama: an untyped stream stays one: its first event is with the client before the second is sent', async () => {
  const got = gate();
  const [first, rest] = [data({ id: 'x', choices: [{ index: 0, delta: { content: 'ONE' } }] }), FACES.chat.sse];
  plays.ollama = async (res) => {
    res.writeHead(200);
    res.write(first);
    await got.opened;
    res.end(rest);
  };
  const x = await ask('never', FACES.chat, 'ollama/m', { onBytes: got.open });
  assert.match(x.type, /^text\/event-stream/);
  assert.equal(x.text, first + rest);
  assert.equal(x.row.status, 'ok');
});

test('ollama: an untyped stream that answers a cut prompt ends with the error', async () => {
  plays.ollama = (res) => {
    res.writeHead(200);
    res.end(data({ id: 'x', choices: [{ index: 0, delta: { content: 'HALF' } }] }) + usageEvent(CUT) + 'data: [DONE]\n\n');
  };
  const x = await ask('never', FACES.chat, 'ollama/m', { messages: LONG });
  assert.match(x.type, /^text\/event-stream/);
  assert.equal(sseErrors(x.text)[0]?.error.code, 'context_length_exceeded', x.text);
  assert.deepEqual([x.row.status, x.row.usage.input], ['error', 1538]);
});

test('ollama: an untyped JSON answer is application/json, asked for as a stream or not', async () => {
  plays.ollama = (res) => {
    res.writeHead(200);
    res.end(FACES.chat.json);
  };
  for (const stream of [true, false]) {
    const x = await ask('never', FACES.chat, 'ollama/m', { stream });
    assert.match(x.type, /^application\/json/);
    assert.equal(x.text, FACES.chat.json);
    assert.equal(x.row.status, 'ok');
  }
});

test('ollama: an untyped JSON answer to a cut prompt is still a 400', async () => {
  plays.ollama = (res) => {
    res.writeHead(200);
    res.end(JSON.stringify({ ...JSON.parse(FACES.chat.json), usage: CUT }));
  };
  for (const stream of [true, false]) {
    const x = await ask('never', FACES.chat, 'ollama/m', { stream, messages: LONG });
    assert.deepEqual([x.status, JSON.parse(x.text).error.code], [400, 'context_length_exceeded']);
  }
});

/* ------------------------------------------------------------- thought signatures */

const call = { id: 'call_1', type: 'function', function: { name: 'look', arguments: '{}' } };
const signed = { ...call, extra_content: { google: { thought_signature: 'SIGNATURE' } } };
const signedJson = JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [signed] }, finish_reason: 'tool_calls' }] });
const signedSse = data({ id: 'x', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [signed] }, finish_reason: 'tool_calls' }] }) + 'data: [DONE]\n\n';

test('the thought signature of an untyped stream is kept, and goes back up with its call', async () => {
  plays.signed = (res, body) => {
    res.writeHead(200);
    res.end(body.messages.length === 1 ? signedSse : FACES.chat.sse);
  };
  const first = await ask('never', FACES.chat, 'signed/m');
  assert.equal(first.text, signedSse);
  await ask('never', FACES.chat, 'signed/m', { messages: [...messages, { role: 'assistant', content: null, tool_calls: [call] }, { role: 'tool', tool_call_id: call.id, content: 'ok' }] });
  assert.equal(asked.at(-1)[1].messages[1].tool_calls[0].extra_content?.google.thought_signature, 'SIGNATURE');
});

test('the observer reads an untyped answer by its first bytes, however it is split', () => {
  for (const [stream, answer] of [[true, `\r\n${signedSse}`], [true, `\r\n${signedJson}`], [false, signedJson]]) {
    const store = new ThoughtSignatures();
    const seen = store.observe(null, { stream });
    for (const byte of new TextEncoder().encode(answer)) seen.push(Uint8Array.of(byte));
    seen.end();
    assert.equal(store.lookup({ id: call.id, name: 'look', args: '{}' }), 'SIGNATURE', answer);
  }
});
