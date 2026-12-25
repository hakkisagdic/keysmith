/**
 * A request that is too long for a CLI source says `context_length_exceeded` on every face, with and without tools:
 * in the 400, and, when it is refused only after the stream was opened, in the error frame of the stream. The CLI
 * is a small script of this file; no request here gets as far as starting it.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { HANG_GUARD_MS } from './run-cli.js';

const KEY = 'ks_FAKE_cli_too_long_code';
const CODE = 'context_length_exceeded';
const look = { name: 'look', description: 'FAKE tool' };
const schema = { type: 'object', properties: {} };
/** Each face: its route, a request of it, and the codes that the error frames of a stream say. */
const FACES = {
  chat: {
    route: '/v1/chat/completions',
    body: (system, user, tools) => ({ messages: [{ role: 'system', content: system }, { role: 'user', content: user }], ...(tools ? { tools: [{ type: 'function', function: { ...look, parameters: schema } }] } : {}) }),
    codes: (frames) => frames.filter((f) => f.error).map((f) => f.error.code),
    said: [CODE],
  },
  messages: {
    route: '/v1/messages',
    body: (system, user, tools) => ({ max_tokens: 64, system, messages: [{ role: 'user', content: user }], ...(tools ? { tools: [{ ...look, input_schema: schema }] } : {}) }),
    codes: (frames) => frames.filter((f) => f.type === 'error').map((f) => f.error.code),
    said: [CODE],
  },
  responses: {
    route: '/v1/responses',
    body: (system, user, tools) => ({ store: false, instructions: system, input: user, ...(tools ? { tools: [{ type: 'function', ...look, parameters: schema }] } : {}) }),
    codes: (frames) => frames.flatMap((f) => (f.type === 'error' ? [f.code] : f.type === 'response.failed' ? [f.response.error.code] : [])),
    said: [CODE, CODE], // the `error` event and response.failed
  },
};
let dir, gateway;
const servers = {}; // `opens` opens a stream at once, `waits` holds it until the answer is known

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-too-long-'));
  const bin = path.join(dir, 'fake-cli');
  fs.writeFileSync(bin, '#!/bin/sh\necho fine\n', { mode: 0o700 });
  const cli = (maxPromptChars) => ({ kind: 'cli', bin, args: ['{prompt}'], parser: 'raw', cwd: path.join(dir, 'ws'), models: ['m'], toolMode: 'emulate', maxConcurrent: 1, maxPromptChars });
  const cfg = { auth: { enabled: true, keys: [KEY] }, adapters: { short: cli(400), line: cli(5_000_000) } };
  gateway = new Gateway(cfg, { log: () => {} });
  for (const [name, streamHoldMs] of [['opens', 0], ['waits', 600_000]]) {
    servers[name] = createServer(gateway, { ...cfg, limits: { streamHoldMs } }, { log: () => {} });
    await new Promise((r) => servers[name].listen(0, '127.0.0.1', r));
  }
});

after(async () => {
  await gateway.close();
  for (const server of Object.values(servers)) await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = (server, route, body) => fetch(`http://127.0.0.1:${servers[server].address().port}${route}`, {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(HANG_GUARD_MS),
});

for (const [face, { route, body, codes, said }] of Object.entries(FACES)) {
  for (const tools of [false, true]) {
    const what = `${face}, ${tools ? 'with' : 'without'} tools`;

    test(`${what}: a prompt over maxPromptChars is a 400 with the code, streamed or not`, async () => {
      for (const stream of [false, true]) {
        const res = await post('waits', route, { model: 'short/m', stream, ...body('FAKE system', 'x'.repeat(500), tools) });
        const text = await res.text();
        assert.equal(res.status, 400, text);
        const { type, code, message } = JSON.parse(text).error;
        assert.match(message, /over maxPromptChars=400/);
        assert.deepEqual([type, code], ['invalid_request_error', CODE]);
      }
    });

    test(`${what}: a request that no command line can carry, refused after its stream was opened, says the code in the stream`, async () => {
      // The one process slot is taken, so the request waits for it with its stream open and is refused after that.
      const release = await gateway.adapters.get('line').acquire();
      let res;
      try {
        res = await post('opens', route, { model: 'line/m', stream: true, ...body('x'.repeat(4_000_000), 'hi', tools) });
      } finally {
        release();
      }
      const text = await res.text();
      assert.equal(res.status, 200, text);
      assert.match(text, /longer than a command line can carry \(E2BIG\)/);
      const frames = text.split('\n').filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]').map((l) => JSON.parse(l.slice(6)));
      assert.deepEqual(codes(frames), said, text);
    });
  }
}
