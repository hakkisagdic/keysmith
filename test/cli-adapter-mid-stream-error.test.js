import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CliAdapter } from '../src/cli-adapter.js';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { emulate } from '../src/tools/emulate.js';

const messages = [{ role: 'user', content: 'Hello' }];
const partial = 'Partial answer';
const timeoutMs = 5_000;
const timeoutMessage = /timeout after 5000ms/;
const quiet = { log: () => {} };

async function startChat(t, script) {
  const cfg = {
    auth: { enabled: false },
    adapters: { fake: { kind: 'cli', bin: process.execPath, args: ['-e', script], parser: 'cmd-ndjson', timeoutMs } },
  };
  const gateway = new Gateway(cfg, quiet);
  const server = createServer(gateway, cfg, quiet);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await gateway.close();
  });
  return {
    adapter: gateway.adapters.get('fake'),
    chat: (stream) => fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'fake/m', messages, stream }),
      signal: AbortSignal.timeout(10_000),
    }),
  };
}

async function timeOutAfterText(t, { earlyDone = false } = {}) {
  const lines = [{ type: 'event', event: { type: 'text_delta', delta: partial } }];
  if (earlyDone) lines.push({ type: 'result', subtype: 'success' });
  const { adapter, chat } = await startChat(t, `
    process.stdout.write(${JSON.stringify(lines.map((line) => JSON.stringify(line)).join('\n') + '\n')});
    setInterval(() => {}, 1000);
  `);
  let expire;
  adapter._runTimer = (fire) => {
    expire = fire;
    return setTimeout(fire, timeoutMs);
  };
  const complete = adapter.complete.bind(adapter);
  let emitted = false;
  adapter.complete = async function* (opts) {
    for await (const evt of complete(opts)) {
      yield evt;
      if (evt.type === 'delta') {
        emitted = true;
        expire();
      }
    }
  };
  return { chat, emitted: () => emitted };
}

test('non-streaming chat rejects a CLI timeout after collecting text', async (t) => {
  const { chat, emitted } = await timeOutAfterText(t);
  const response = await chat(false);
  const body = await response.json();
  assert.equal(emitted(), true);
  assert.equal(response.status, 504);
  assert.match(body.error.message, timeoutMessage);
  assert.equal(body.choices, undefined);
});

test('streaming chat sends an error after text even when the CLI printed a result', async (t) => {
  const { chat } = await timeOutAfterText(t, { earlyDone: true });
  const response = await chat(true);
  assert.equal(response.status, 200);
  const frames = (await response.text()).split('\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)));
  const textIndex = frames.findIndex((frame) => frame.choices?.[0]?.delta?.content === partial);
  const errorIndex = frames.findIndex((frame) => timeoutMessage.test(frame.error?.message));
  assert.ok(textIndex >= 0);
  assert.ok(errorIndex > textIndex);
  assert.ok(!frames.some((frame) => frame.choices?.[0]?.finish_reason === 'stop'));
});

test('non-streaming chat rejects a parser error after collecting CLI text', async (t) => {
  const { chat } = await startChat(t, `
    console.log(JSON.stringify({ type: 'event', event: { type: 'text_delta', delta: ${JSON.stringify(partial)} } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'error', error: 'CLI failed' }));
  `);
  const response = await chat(false);
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.match(body.error.message, /CLI failed/);
});

test('emulation preserves a non-retriable OpenCode refusal instead of calling it a timeout', async () => {
  const adapter = new CliAdapter('fake', {
    bin: process.execPath,
    args: ['-e', `console.error('can only be used from within OpenCode'); setInterval(() => {}, 1000);`],
    parser: 'opencode-ndjson',
    timeoutMs,
  });
  await assert.rejects(async () => {
    for await (const evt of emulate(adapter, {
      model: 'm',
      spec: { tools: [], choice: { mode: 'auto' } },
      messages: [{ role: 'user', text: 'Hello' }],
    })) void evt;
  }, { status: 502, provider: 'fake', retriable: false, message: /free tier can only be used from within OpenCode/ });
});
