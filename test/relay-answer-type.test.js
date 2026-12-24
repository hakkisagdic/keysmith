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
import { AnthropicStream, OpenaiChatStream } from '../src/tools/faces.js';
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
    way: 'rawChat',
    none: 'none',
    body: { messages, tools: chatTools },
    json: JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'WHOLE' }, finish_reason: 'stop' }], usage: { prompt_tokens: 6, completion_tokens: 2 } }),
    sse: data({ id: 'x', choices: [{ index: 0, delta: { content: 'STREAMED' }, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n',
  },
  messages: {
    url: '/v1/messages',
    first: 'messages1',
    route: 'messages',
    way: 'rawMessages',
    none: { type: 'none' },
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
      aliases: {
        chat: ['chat1/m', 'chat2/m'],
        messages: ['messages1/m', 'messages2/m'],
        // The second is on the other wire: it cannot be relayed, and the face writes its text.
        chatText: ['chat1/m', 'messages2/m'],
        messagesText: ['messages1/m', 'chat2/m'],
      },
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
  const raw = [];
  const decoder = new TextDecoder();
  for await (const chunk of res.body ?? []) { // a 204 has none
    raw.push(chunk);
    text += decoder.decode(chunk, { stream: true });
    onBytes?.(text);
  }
  return { status: res.status, type: res.headers.get('content-type'), text, raw: Buffer.concat(raw).toString('latin1'), row: usage.tail(1)[0] };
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

  test(`${name}: not streamed, an untyped answer is JSON for the client and passed on as it is, whatever it holds`, async () => {
    for (const body of ['', '<html>no</html>', ': hello\n\n', face.json]) {
      plays[face.first] = (res) => res.writeHead(200).end(body);
      const x = await ask('never', face, `${face.first}/m`, { stream: false });
      assert.match(x.type, /^application\/json/);
      assert.deepEqual([x.status, x.text, x.row.status], [200, body, 'ok']);
    }
  });
}

/* ------------------------------------------------- answers that are no stream, or one without an event */

const SSE_TYPE = { 'content-type': 'text/event-stream' };
const NO_EVENT = [
  ['an empty body', ''],
  ['blank lines only', '\r\n\n \n'],
  ['a byte order mark only', '\uFEFF'],
  ['HTML', '<html><body>data: no</body></html>'],
  ['plain text', 'upstream connect error'],
  ['text after blank lines', '\n\nupstream connect error'],
  ['a JSON string', '"overloaded"'],
  ['a word that starts as a field name', 'database: down\n\n'],
  ['the start of a field name', 'dat'],
  ['a field name after a space', ' data: {}\n\n'],
  ['a field name alone', 'data'],
  // `begun`: a stream by its start or its type, so passed on as it comes: only its end shows that nothing was in it.
  ['a comment only', ': hello\n\n', { begun: true }],
  ['a comment cut in its line', '\n: hel', { begun: true }],
  ['fields without data', 'retry: 10\nevent: x\n', { begun: true }],
  ['a stream by its type, empty', '', { begun: true, head: SSE_TYPE }],
  ['a stream by its type, a comment only', ': hello\n\n', { begun: true, head: SSE_TYPE }],
];

for (const [name, face] of Object.entries(FACES)) {
  for (const [what, body, { begun = false, head = {} } = {}] of NO_EVENT) {
    for (const hold of ['atOnce', 'never']) {
      const open = hold === 'atOnce';
      const when = open ? 'in an open stream' : 'before the headers';
      /** A source with that answer, once the client's stream is open where it opens first. */
      const play = (client) => async (res) => {
        if (open) await client.opened;
        res.writeHead(200, head).end(body);
      };

      test(`${name}, ${when}: ${what} goes to the next source`, async () => {
        const client = gate();
        plays[face.first] = play(client);
        plays[`${name}2`] = (res) => res.writeHead(200, SSE_TYPE).end(face.sse);
        const x = await ask(hold, face, face.route, { onOpen: client.open });
        assert.match(x.type, /^text\/event-stream/);
        assert.deepEqual(asked.map(([id]) => id), [`${name}1`, `${name}2`]);
        // What went before is ended by a blank line, or the first event would belong to its last line.
        if (open || begun) assert.ok(x.text.endsWith(`\n\n${face.sse}`), x.text);
        else assert.equal(x.text, face.sse);
        assert.deepEqual(sseErrors(x.text), []);
        assert.deepEqual([x.row.status, x.row.failedLegs?.map((l) => l.adapter)], ['ok', [face.first]]);
      });

      test(`${name}, ${when}: ${what} is an error without a next source, and no success of its own`, async () => {
        plays[face.first] = (res) => res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"down"}}');
        await ask(hold, face, `${face.first}/m`);
        assert.equal(failures(hold, face.first), 1);
        const client = gate();
        plays[face.first] = play(client);
        const x = await ask(hold, face, `${face.first}/m`, { onOpen: client.open });
        if (open || begun) assert.equal(sseErrors(x.text).length, 1, x.text);
        else assert.deepEqual([x.status, !!JSON.parse(x.text).error], [502, true]);
        assert.equal(x.row.status, 'error');
        assert.equal(failures(hold, face.first), 1);
      });
    }
  }

  test(`${name}: after a stream of comments the next source can also be one that answers in text`, async () => {
    const other = name === 'chat' ? 'messages' : 'chat';
    plays[face.first] = (res) => res.writeHead(200).end(': hello\n\n');
    plays[`${other}2`] = (res) => res.writeHead(200, SSE_TYPE).end(FACES[other].sse);
    const x = await ask('never', face, `${name}Text`, { tool_choice: face.none });
    assert.ok(x.text.startsWith(': hello\n\n'), x.text);
    assert.match(x.text, /STREAMED/);
    assert.match(x.text, name === 'chat' ? /data: \[DONE\]\n\n$/ : /"message_stop"\}\n\n$/);
    assert.deepEqual([x.row.status, x.row.failedLegs?.map((l) => l.adapter)], ['ok', [face.first]]);
  });

  test(`${name}: an error in plain JSON where a stream was announced reaches the client as an error event`, async () => {
    plays[face.first] = (res) => res.writeHead(200, SSE_TYPE).end('{"error":{"message":"no room left","code":503}}');
    const x = await ask('never', face, `${face.first}/m`);
    assert.match(sseErrors(x.text)[0]?.error.message ?? '', /no room left/, x.text);
    assert.equal(x.row.status, 'error');
    assert.equal(failures('never', face.first), 1, 'the source named its own failure');
  });

  // Google wraps its errors in an array.
  const wrapped = (error) => JSON.stringify([{ error }], null, 2);

  test(`${name}: an error in a JSON array where a stream was announced reaches the client with its reason`, async () => {
    plays[face.first] = (res) => res.writeHead(200, SSE_TYPE).end(wrapped({ message: 'no room left', code: 503 }));
    const x = await ask('never', face, `${face.first}/m`);
    assert.match(sseErrors(x.text)[0]?.error.message ?? '', /no room left/, x.text);
    assert.equal(x.row.status, 'error');
    assert.equal(failures('never', face.first), 1, 'the source named its own failure');
    // One that is the request's own fault is no failure of the source, in an array as without one.
    plays[face.first] = (res) => res.writeHead(200, SSE_TYPE).end(wrapped({ message: 'bad schema', code: 400 }));
    const y = await ask('never', face, `${face.first}/m`);
    assert.match(sseErrors(y.text)[0]?.error.message ?? '', /bad schema/, y.text);
    assert.equal(failures('never', face.first), 1);
  });

  for (const [what, head, stream] of [['announced as a stream, not asked for as one', SSE_TYPE, false], ['untyped, asked for as a stream', {}, true], ['typed as JSON', { 'content-type': 'application/json' }, false]]) {
    test(`${name}: an error in a JSON array, ${what}, is an error in the usage row and for the breaker`, async () => {
      const body = wrapped({ message: 'no room left', code: 503 });
      plays[face.first] = (res) => res.writeHead(200, head).end(body);
      const x = await ask('never', face, `${face.first}/m`, { stream });
      assert.equal(x.text, body, 'the client has it byte for byte');
      assert.equal(x.row.status, 'error');
      assert.match(x.row.error, /no room left/);
      assert.equal(failures('never', face.first), 1);
    });
  }

  test(`${name}: a JSON array without an error is an answer`, async () => {
    plays[face.first] = (res) => res.writeHead(200, { 'content-type': 'application/json' }).end(`[${face.json}]`);
    const x = await ask('never', face, `${face.first}/m`, { stream: false });
    assert.deepEqual([x.text, x.row.status], [`[${face.json}]`, 'ok']);
  });

  for (const status of [204, 205, 304]) {
    for (const [what, head] of [['typed as a stream', SSE_TYPE], ['untyped', {}]]) {
      test(`${name}: a ${status}, ${what}, is passed on as it is and is no failure of its source`, async () => {
        for (const stream of [true, false]) {
          plays[face.first] = (res) => res.writeHead(status, head).end();
          plays[`${name}2`] = (res) => res.writeHead(200, SSE_TYPE).end(face.sse); // not to be asked
          asked.length = 0;
          const x = await ask('never', face, face.route, { stream });
          assert.deepEqual([x.status, x.type, x.text], [status, head['content-type'] ?? null, '']);
          assert.deepEqual([x.row.status, asked.length, failures('never', face.first)], ['ok', 1, 0]);
        }
      });
    }

    test(`${name}: a ${status} cannot be passed on in an open stream: the next source is asked, and it is no failure either`, async () => {
      let client = gate();
      plays[face.first] = async (res) => {
        await client.opened;
        res.writeHead(status, SSE_TYPE).end();
      };
      plays[`${name}2`] = (res) => res.writeHead(200, SSE_TYPE).end(face.sse);
      const x = await ask('atOnce', face, face.route, { onOpen: client.open });
      assert.ok(x.text.endsWith(face.sse), x.text);
      assert.deepEqual([sseErrors(x.text), x.row.status, failures('atOnce', face.first)], [[], 'ok', 0]);
      client = gate();
      const alone = await ask('atOnce', face, `${face.first}/m`, { onOpen: client.open });
      assert.equal(sseErrors(alone.text).length, 1, alone.text);
      assert.match(alone.text, new RegExp(`answered ${status}`));
      assert.deepEqual([alone.row.status, failures('atOnce', face.first)], ['error', 0]);
    });
  }

  for (const [what, head] of [['untyped', {}], ['typed', { 'content-type': 'application/json' }]]) {
    test(`${name}: what ${what} JSON dropped in an open stream used is unknown, not zero`, async () => {
      let client = gate();
      plays[face.first] = async (res) => {
        await client.opened;
        res.writeHead(200, head).end(face.json);
      };
      const x = await ask('atOnce', face, `${face.first}/m`, { onOpen: client.open });
      assert.match(x.text, /answered without SSE/);
      assert.deepEqual([x.row.status, x.row.requests, x.row.usage], ['error', 1, null]);
      assert.match(x.row.usageReason, /was not read/);
      // Beside the next source's answer it is as unknown: the reason says so in the row of a failed leg.
      plays[`${name}2`] = (res) => res.writeHead(200, SSE_TYPE).end(face.sse);
      client = gate();
      const y = await ask('atOnce', face, face.route, { onOpen: client.open });
      assert.equal(y.row.status, 'ok');
      assert.match(y.row.failedLegs[0].usageReason, /was not read/);
    });
  }

  /** The first source's answer in exactly these pieces, one a read; an Error breaks it off there. */
  async function inPieces(hold, pieces, { head = {}, ...more } = {}) {
    const client = gate();
    const adapter = gateways[hold].gateway.adapters.get(face.first);
    const raw = adapter[face.way];
    adapter[face.way] = async () => {
      if (hold === 'atOnce') await client.opened;
      const left = [...pieces];
      const body = new ReadableStream({
        pull(out) {
          const next = left.shift();
          if (next instanceof Error) out.error(next);
          else if (next === undefined) out.close();
          else out.enqueue(next);
        },
      });
      return new Response(body, { headers: head });
    };
    try {
      // The usage is the client's own wish, so that nothing is taken out of the answer: it is passed on byte for byte.
      return await ask(hold, face, `${face.first}/m`, { onOpen: client.open, ...(name === 'chat' ? { stream_options: { include_usage: true } } : {}), ...more });
    } finally {
      adapter[face.way] = raw;
    }
  }
  const bytes = (text) => [...Buffer.from(text)].map((b) => Uint8Array.of(b));
  const latin1 = (text) => Buffer.from(text).toString('latin1');

  for (const [what, start] of [
    ['a field name', ''],
    ['blank lines and a field name', '\r\n\n\r'],
    ['a comment', ': hello\r\n\r\n'],
    ['the field "id"', 'id\n'],
    ['the field "retry"', 'retry: 10\n\n'],
    ['a byte order mark', '\uFEFF'],
    ['a byte order mark, a blank line and a comment', '\uFEFF\n: hello\n\n'],
  ]) {
    test(`${name}: an untyped stream that starts with ${what}, byte by byte, is a stream`, async () => {
      const pieces = bytes(start + face.sse);
      const before = await inPieces('never', pieces);
      assert.match(before.type, /^text\/event-stream/);
      assert.equal(before.raw, latin1(start + face.sse));
      const open = await inPieces('atOnce', pieces);
      assert.equal(open.raw, `: stream open\n\n${latin1(start.replace('\uFEFF', '') + face.sse)}`);
      assert.deepEqual([before.row.status, open.row.status], ['ok', 'ok']);
    });
  }

  for (const [what, head] of [['an untyped', {}], ['a typed', SSE_TYPE]]) {
    test(`${name}: the byte order mark of ${what} answer is not put into the middle of an open stream`, async () => {
      const mark = Buffer.from('\uFEFF');
      for (const pieces of [[Buffer.from(`\uFEFF${face.sse}`)], [mark, Buffer.from(face.sse)], [mark.subarray(0, 1), mark.subarray(1), Buffer.from(face.sse)]]) {
        const x = await inPieces('atOnce', pieces, { head });
        assert.equal(x.raw, `: stream open\n\n${face.sse}`);
      }
    });
  }

  test(`${name}: untyped JSON after a byte order mark in pieces is JSON`, async () => {
    const x = await inPieces('never', bytes(`\uFEFF\n${face.json}`));
    assert.match(x.type, /^application\/json/);
    assert.equal(x.raw, latin1(`\uFEFF\n${face.json}`));
  });

  test(`${name}: an answer that breaks off before its first event ends with the error event, as one that breaks later`, async () => {
    for (const hold of ['never', 'atOnce']) {
      for (const start of ['', '\n', 'dat', ': hello\n\n']) {
        const x = await inPieces(hold, [...bytes(start), new Error('cut off')]);
        assert.match(x.type, /^text\/event-stream/);
        assert.match(sseErrors(x.text)[0]?.error.message ?? '', /cut off/, x.text);
        assert.equal(x.row.status, 'error');
      }
    }
  });

  for (const hold of ['never', 'atOnce']) {
    // Blank lines decide nothing and are kept until something does; a comment is with the client at once.
    for (const [what, sign, seen] of [['comments', ': wait\n\n', true], ['blank lines', '\n', false]]) {
      test(`${name}, ${hold === 'never' ? 'before the headers' : 'in an open stream'}: ${what} for a long time, then events, are streamed`, async () => {
        const [client, event] = [gate(), gate()];
        const signs = [gate(), gate(), gate()];
        plays[face.first] = async (res) => {
          if (hold === 'atOnce') await client.opened;
          res.writeHead(200);
          for (const s of signs) {
            res.write(sign);
            if (seen) await s.opened; // the client has it before the next one is sent
          }
          res.write(data({ first: true }));
          await event.opened; // and the first event before the second
          res.end(face.sse);
        };
        const x = await ask(hold, face, `${face.first}/m`, {
          onOpen: client.open,
          onBytes(text) {
            if (seen) for (const s of signs.slice(0, text.split(sign).length - 1)) s.open();
            if (text.includes('"first"')) event.open();
          },
        });
        assert.ok(x.text.endsWith(sign.repeat(3) + data({ first: true }) + face.sse), x.text);
        assert.equal(x.row.status, 'ok');
      });
    }
  }
}

test('a stream given back by a leg that put no event in it has its keepalives and its face again', () => {
  for (const Face of [OpenaiChatStream, AnthropicStream]) {
    const written = [];
    const ticks = new Set();
    const timers = { setInterval: (fn) => (ticks.add(fn), fn), clearInterval: (fn) => ticks.delete(fn) };
    const face = new Face({ write: (s) => written.push(s), end() {}, once() {} }, { id: 'x', model: 'm', lazy: true, timers });
    face.open();
    face.detach();
    assert.equal(ticks.size, 0);
    face.attach();
    assert.equal(ticks.size, 1);
    for (const tick of ticks) tick();
    assert.deepEqual(written, [': keepalive\n\n']);
    face.fail('down');
    assert.match(written.join(''), /down/);
    assert.equal(ticks.size, 0);
  }
});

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

test('ollama: an untyped answer that is neither a stream nor JSON is an error for a stream, and passed on otherwise', async () => {
  for (const body of ['', '<html>no</html>', 'upstream connect error']) {
    plays.ollama = (res) => res.writeHead(200).end(body);
    const x = await ask('never', FACES.chat, 'ollama/m');
    assert.deepEqual([x.status, !!JSON.parse(x.text).error, x.row.status], [502, true, 'error']);
    const whole = await ask('never', FACES.chat, 'ollama/m', { stream: false });
    assert.deepEqual([whole.status, whole.text, whole.row.status], [200, body, 'ok']);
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
  for (const [stream, answer] of [[true, signedSse], [true, `\r\n${signedSse}`], [true, `\uFEFF: hello\n\n${signedSse}`], [true, `\r\n${signedJson}`], [false, signedJson]]) {
    const store = new ThoughtSignatures();
    const seen = store.observe(null, { stream });
    for (const byte of new TextEncoder().encode(answer)) seen.push(Uint8Array.of(byte));
    seen.end();
    assert.equal(store.lookup({ id: call.id, name: 'look', args: '{}' }), 'SIGNATURE', answer);
  }
});
