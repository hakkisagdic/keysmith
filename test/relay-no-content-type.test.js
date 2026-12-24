/**
 * A verbatim relay of a source that names no `content-type`: how its answer ends follows what the client was
 * promised (its own header), not the header the source left out. The connection breaks once the gateway has
 * the source's headers, or once the client has its first bytes: gates, no waiting times. Fake upstreams only.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

function gate() {
  let open;
  const opened = new Promise((r) => (open = r));
  return { open, opened };
}
const data = (d) => `data: ${JSON.stringify(d)}\n\n`;
const messages = [{ role: 'user', content: 'hi' }];
const FACES = {
  chat: {
    url: '/v1/chat/completions',
    body: { model: 'openai/m', messages, tools: [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }] },
    part: data({ id: 'x', choices: [{ index: 0, delta: { content: 'part' } }] }),
    end: 'data: [DONE]\n\n',
  },
  messages: {
    url: '/v1/messages',
    body: { model: 'anthropic/m', max_tokens: 20, messages, tools: [{ name: 'look', input_schema: { type: 'object', properties: {} } }] },
    part: `event: content_block_delta\n${data({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'part' } })}`,
    end: `event: message_stop\n${data({ type: 'message_stop' })}`,
  },
};

let dir, upstream, server, usage;
let play; // `start`: awaited before the headers; `text`; `breaks`: awaited before the connection is cut; `onHeaders`

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-no-type-'));
  upstream = http.createServer((req, res) => {
    req.resume().on('end', async () => {
      await play.start;
      res.writeHead(200);
      res.flushHeaders();
      if (play.text) res.write(play.text);
      if (!play.breaks) return res.end();
      await play.breaks;
      res.destroy();
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const cfg = {
    auth: { enabled: false },
    limits: { streamHoldMs: 250 },
    adapters: Object.fromEntries(['openai', 'anthropic'].map((wire) => [wire, { kind: 'http', wire, baseUrl, apiKey: false, models: ['m'] }])),
  };
  usage = new UsageLog(path.join(dir, 'usage.jsonl'));
  const gateway = new Gateway(cfg, { log: () => {}, usage });
  for (const [id, way] of [['openai', 'rawChat'], ['anthropic', 'rawMessages']]) {
    const adapter = gateway.adapters.get(id);
    const raw = adapter[way].bind(adapter);
    adapter[way] = async (...args) => {
      const res = await raw(...args);
      assert.equal(res.headers.get('content-type'), null);
      play.onHeaders?.();
      return res;
    };
  }
  server = createServer(gateway, cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});

after(async () => {
  for (const s of [server, upstream]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

/** The answer, read to its end; `onOpen` and `onBytes` run when the client has its headers and its first bytes. */
async function ask({ url, body }, stream, { onOpen, onBytes } = {}) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, stream }) });
  onOpen?.();
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of res.body) {
    text += decoder.decode(chunk, { stream: true });
    onBytes?.();
  }
  return { type: res.headers.get('content-type'), text, row: usage.tail(1)[0] };
}

/** The errors an SSE reader sees: it reads `data:` lines alone. */
const sseErrors = (text) => text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6))).filter((d) => d.error);

for (const [name, face] of Object.entries(FACES)) {
  test(`${name}, streamed: a connection that breaks before the first byte ends with an SSE error`, async () => {
    const headers = gate();
    play = { breaks: headers.opened, onHeaders: headers.open };
    const x = await ask(face, true);
    assert.match(x.type, /^text\/event-stream/);
    assert.equal(sseErrors(x.text).length, 1, x.text);
    assert.equal(x.row.status, 'error');
  });

  test(`${name}, streamed: one that breaks after a few bytes does too`, async () => {
    const bytes = gate();
    play = { text: face.part, breaks: bytes.opened };
    const x = await ask(face, true, { onBytes: bytes.open });
    assert.ok(x.text.startsWith(face.part), x.text);
    assert.equal(sseErrors(x.text).length, 1, x.text);
    assert.deepEqual([x.row.status, x.row.answered], ['error', true]);
  });

  test(`${name}, streamed: one that breaks after the stream's last event broke nothing`, async () => {
    const bytes = gate();
    play = { text: face.part + face.end, breaks: bytes.opened };
    const x = await ask(face, true, { onBytes: bytes.open });
    assert.deepEqual([x.text, x.row.status], [face.part + face.end, 'ok']);
  });

  test(`${name}, not streamed: the client is promised JSON, and a broken answer is a JSON error`, async () => {
    const headers = gate();
    play = { breaks: headers.opened, onHeaders: headers.open };
    const x = await ask(face, false);
    assert.match(x.type, /^application\/json/);
    assert.ok(JSON.parse(x.text).error, x.text);
    assert.equal(x.row.status, 'error');
  });

  test(`${name}: an answer that comes once the held stream is open carries on in it`, async () => {
    const opened = gate();
    play = { start: opened.opened, text: face.part + face.end };
    const x = await ask(face, true, { onOpen: opened.open });
    assert.match(x.type, /^text\/event-stream/);
    assert.ok(x.text.endsWith(face.part + face.end), x.text);
    assert.deepEqual([sseErrors(x.text), x.row.status], [[], 'ok']);
  });
}

test('chat, streamed: the usage that keysmith asked for, not the client, is not passed on', async () => {
  const { part, end } = FACES.chat;
  play = { text: part + data({ id: 'x', choices: [], usage: { prompt_tokens: 6, completion_tokens: 2 } }) + end };
  const x = await ask(FACES.chat, true);
  assert.equal(x.text, part + end);
  assert.deepEqual([x.row.usage.input, x.row.usage.output], [6, 2]);
});
