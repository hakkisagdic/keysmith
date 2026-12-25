/**
 * A source that answers 200 and then ends its stream with an error before any text: the caller gets an
 * error on every face, streamed or not, never an empty answer. Fake upstreams on this machine only.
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

const WHY = 'FAKE overloaded';
const frame = (data, { event = null, nl = '\n', end = nl + nl } = {}) => `${event ? `event: ${event}${nl}` : ''}data: ${JSON.stringify(data)}${end}`;
const ROLE = frame({ choices: [{ index: 0, delta: { role: 'assistant' } }] });
const START = frame({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [] } }, { event: 'message_start' });

/** Per wire, how the stream goes: what is written, and whether the connection then breaks instead of ending. */
const openai = { error: { message: WHY } };
const anthropic = { type: 'error', error: { type: 'overloaded_error', message: WHY } };
const uhp = { type: 'response.failed', response: { error: { message: WHY } } };
const STREAMS = {
  openai: {
    'an error frame': [frame(openai)],
    'an error frame, then [DONE]': [`${frame(openai)}data: [DONE]\n\n`],
    'a role, then an error frame': [ROLE + frame(openai)],
    'an error frame with CRLF line ends': [frame(openai, { nl: '\r\n' })],
    'an error frame without its blank line': [frame(openai, { end: '' })],
    'a role, then an error frame without its blank line': [ROLE + frame(openai, { end: '\n' })],
    'an error object that is the frame itself': [frame({ object: 'error', message: WHY, code: 503 })],
    'a role, then a broken connection': [ROLE, true],
    'headers, then a broken connection': ['', true],
  },
  anthropic: {
    'an error event': [frame(anthropic, { event: 'error' })],
    'a start, then an error event': [START + frame(anthropic, { event: 'error' })],
    'an error event with CRLF line ends': [frame(anthropic, { event: 'error', nl: '\r\n' })],
    'an error event without its blank line': [START + frame(anthropic, { event: 'error', end: '' })],
    'a start, then a broken connection': [START, true],
    'headers, then a broken connection': ['', true],
  },
  uhp: {
    'a failed event': [frame(uhp)],
    'a failed event with CRLF line ends': [frame(uhp, { nl: '\r\n' })],
    'a failed event without its blank line': [frame(uhp, { end: '' })],
  },
};

const tools = { chat: [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }], messages: [{ name: 'look', input_schema: { type: 'object', properties: {} } }] };
const messages = [{ role: 'user', content: 'hi' }];
/** The faces, and the wire whose answer one relays as it is when the request offers tools. */
const FACES = {
  chat: ['/v1/chat/completions', { messages }],
  messages: ['/v1/messages', { messages, max_tokens: 20 }],
  responses: ['/v1/responses', { input: 'hi' }],
  'chat with tools': ['/v1/chat/completions', { messages, tools: tools.chat }, 'openai'],
  'messages with tools': ['/v1/messages', { messages, max_tokens: 20, tools: tools.messages }, 'anthropic'],
};

let dir, upstream, server, usage, plays;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-stream-error-'));
  upstream = http.createServer((req, res) => {
    req.resume().on('end', () => {
      const [text, breaks] = plays;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (!breaks) return res.end(text);
      res.flushHeaders();
      if (text) res.write(text);
      setTimeout(() => res.destroy(), 20);
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const cfg = { auth: { enabled: false }, adapters: Object.fromEntries(Object.keys(STREAMS).map((wire) => [wire, { kind: 'http', wire, baseUrl, apiKey: false, models: ['m'], timeoutRetries: 0 }])) };
  usage = new UsageLog(path.join(dir, 'usage.jsonl'));
  server = createServer(new Gateway(cfg, { log: () => {}, usage }), cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
});

after(async () => {
  for (const s of [server, upstream]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
});

/** Whether an answer says it failed: its status, or an error in the form of its face. */
function saysError({ status, text }) {
  if (status >= 400) return true;
  const bodies = text.trimStart().startsWith('{') ? [text] : text.split(/\r?\n/).filter((l) => l.startsWith('data: {')).map((l) => l.slice(6));
  return bodies.map((b) => JSON.parse(b)).some((d) => d.error || d.type === 'error' || d.object === 'error' || d.type === 'response.failed' || d.response?.error);
}

for (const [wire, streams] of Object.entries(STREAMS)) {
  for (const [name, play] of Object.entries(streams)) {
    test(`${wire}, ${name}: the caller gets an error, not an empty answer`, async () => {
      const empty = [];
      for (const [face, [url, body, only]] of Object.entries(FACES)) {
        if (only && only !== wire) continue;
        for (const stream of [false, true]) {
          plays = play;
          const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: `${wire}/m`, stream, ...body }) });
          const got = { status: res.status, text: await res.text() };
          const row = usage.tail(1)[0];
          if (!saysError(got) || row.status !== 'error') empty.push(`${face}, stream=${stream}: ${got.status} ${JSON.stringify(got.text.slice(0, 120))}, row ${row.status}`);
        }
      }
      assert.deepEqual(empty, []);
    });
  }
}
