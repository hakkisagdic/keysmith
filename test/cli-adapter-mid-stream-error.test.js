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
    process.exitCode = 1;
  `);
  const response = await chat(false);
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.match(body.error.message, /CLI failed/);
});

function scriptedCli(lines, tail = '', cfg = {}) {
  const output = lines.map((line) => JSON.stringify(line)).join('\n') + '\n';
  return new CliAdapter('fake', {
    bin: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(output)});\n${tail}`],
    parser: 'cmd-ndjson',
    timeoutMs,
    ...cfg,
  });
}

const textDelta = (delta) => ({ type: 'event', event: { type: 'text_delta', delta } });
const toolEvent = { type: 'event', event: { type: 'tool_queued', toolName: 'manage_task' } };
const hang = 'setInterval(() => {}, 1000);';

function controlTimeout(adapter) {
  let expire;
  adapter._runTimer = (fire) => {
    expire = fire;
    return setTimeout(fire, timeoutMs);
  };
  return () => expire();
}

test('draining a CLI stream preserves the timeout-rewritten parser error without a second failure', async () => {
  const adapter = scriptedCli([
    { type: 'item.completed', item: { type: 'agent_message', text: partial } },
    { type: 'error', message: 'Reconnecting... 1/5' },
  ], hang, { parser: 'codex-json' });
  const expire = controlTimeout(adapter);
  const events = [];
  for await (const evt of adapter.complete({ model: 'm', messages })) {
    events.push(evt);
    if (evt.type === 'delta') expire();
  }
  assert.equal(events.find((evt) => evt.type === 'delta')?.text, partial);
  const errors = events.filter((evt) => evt.type === 'error');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 504);
  assert.match(errors[0].message, /timeout after 5000ms.*last error.*Reconnecting/);
  assert.ok(!events.some((evt) => evt.type === 'done'));
});

test('a CLI parser error does not emit a successful finish even on exit zero', async () => {
  const adapter = scriptedCli([textDelta(partial), { type: 'result', subtype: 'error', error: 'CLI failed' }]);
  const events = [];
  for await (const evt of adapter.complete({ model: 'm', messages })) events.push(evt);
  assert.deepEqual(events.filter((evt) => ['delta', 'error', 'done'].includes(evt.type)), [
    { type: 'delta', text: partial },
    { type: 'error', message: 'cmd: error — CLI failed' },
  ]);
});

test('a CLI that traps SIGTERM and exits zero still fails after a timeout', async () => {
  const adapter = scriptedCli([], `
    process.on('SIGTERM', () => {
      console.error('caught SIGTERM; exiting zero');
      process.exit(0);
    });
    console.log(JSON.stringify(${JSON.stringify(textDelta(partial))}));
    ${hang}
  `);
  const expire = controlTimeout(adapter);
  const stream = adapter.complete({ model: 'm', messages });
  assert.deepEqual((await stream.next()).value, { type: 'delta', text: partial });
  expire();
  await assert.rejects(async () => {
    for await (const evt of stream) void evt;
  }, { status: 504, retriable: true, message: /caught SIGTERM; exiting zero[\s\S]*timeout after 5000ms/ });
});

test('a client disconnect after CLI text is not a retriable timeout', async () => {
  const adapter = scriptedCli([textDelta(partial)], hang);
  const client = new AbortController();
  const stream = adapter.complete({ model: 'm', messages, signal: client.signal });
  assert.deepEqual((await stream.next()).value, { type: 'delta', text: partial });
  client.abort();
  await assert.rejects(async () => {
    for await (const evt of stream) void evt;
  }, { status: 499, retriable: false, message: /client disconnected/ });
});

const emulateOptions = {
  model: 'm',
  spec: { tools: [], choice: { mode: 'auto' } },
  messages: [{ role: 'user', text: 'Hello' }],
};

for (const [name, lines, tail, message] of [
  ['a parser error after valid JSON', [textDelta('{"final":"answer"}'), { type: 'result', subtype: 'error', error: 'CLI failed' }], '', /CLI failed/],
  ['a non-zero exit after truncated JSON', [textDelta('{"final":')], "console.error('CLI exited early'); process.exitCode = 1;", /exited 1: CLI exited early/],
]) {
  test(`emulation rejects ${name} without retrying`, async () => {
    const adapter = scriptedCli(lines, tail);
    const events = [];
    await assert.rejects(async () => {
      for await (const evt of emulate(adapter, emulateOptions)) events.push(evt);
    }, { status: 502, message });
    assert.deepEqual(events, []);
  });
}

test('emulation rejects a timeout that won the race with a buffered tool event', async () => {
  const adapter = scriptedCli([textDelta('{"final":"answer"}'), toolEvent], hang, { stopAtToolCall: true });
  const expire = controlTimeout(adapter);
  const emulateRun = adapter.emulateRun.bind(adapter);
  adapter.emulateRun = async (opts) => {
    const run = await emulateRun(opts);
    return { ...run, events: (async function* () {
      for await (const evt of run.events) {
        if (evt.type === 'tool') expire();
        yield evt;
      }
    })() };
  };
  const events = [];
  await assert.rejects(async () => {
    for await (const evt of emulate(adapter, emulateOptions)) events.push(evt);
  }, { status: 504, retriable: true, message: /timeout after/ });
  assert.deepEqual(events, []);
});

test('emulation preserves a non-retriable OpenCode refusal instead of calling it a timeout', async () => {
  const adapter = new CliAdapter('fake', {
    bin: process.execPath,
    args: ['-e', `console.error('can only be used from within OpenCode'); setInterval(() => {}, 1000);`],
    parser: 'opencode-ndjson',
    timeoutMs,
  });
  await assert.rejects(async () => {
    for await (const evt of emulate(adapter, emulateOptions)) void evt;
  }, { status: 502, provider: 'fake', retriable: false, message: /free tier can only be used from within OpenCode/ });
});
