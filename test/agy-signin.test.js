import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { CliAdapter } from '../src/cli-adapter.js';
import { Gateway } from '../src/gateway.js';
import { CLI_PROFILES } from '../src/profiles.js';
import { createServer } from '../src/server.js';
import { emulate } from '../src/tools/emulate.js';
import { UsageLog } from '../src/usage.js';

const stub = fileURLToPath(new URL('./stubs/agy-signin.mjs', import.meta.url));
const messages = [{ role: 'user', content: 'Hello' }];
const agyConfig = (mode, overrides = {}) => ({
  kind: 'cli',
  bin: process.execPath,
  args: [stub, mode],
  parser: CLI_PROFILES.agy.parser,
  timeoutMs: 6_000,
  ...overrides,
});

test('agy completes when an authentication success line spans chunks or the startup byte limit', async (t) => {
  for (const mode of ['split-success', 'boundary-success']) {
    await t.test(mode, async () => {
      const gateway = new Gateway({ adapters: { agy: agyConfig(mode) } }, { log: () => {} });
      try {
        assert.equal((await gateway.collect({ model: 'agy/m', messages })).text, 'Signed in.');
      } finally {
        await gateway.close();
      }
    });
  }
});

test('a raw agy adapter does not return its sign-in prompt as completion text', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ks-agy-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const bin = path.join(dir, 'agy');
  symlinkSync(process.execPath, bin);
  for (const mode of ['prompt', 'prompt-at-eof', 'late-prompt-after-text']) {
    await t.test(mode, async () => {
      const gateway = new Gateway({
        adapters: { agy: agyConfig(mode, { bin, parser: 'raw' }) },
      }, { log: () => {} });
      try {
        const output = [];
        await assert.rejects(async () => {
          for await (const evt of gateway.complete({ model: 'agy/m', messages })) {
            if (evt.type === 'delta') output.push(evt.text);
          }
        }, { status: 401, message: 'agy: sign-in required' });
        assert.deepEqual(output, []);
      } finally {
        await gateway.close();
      }
    });
  }
});

test('agy EMULATE keeps the 401 and does not retry after receiving reply text', async (t) => {
  for (const mode of ['prompt-after-text', 'late-prompt-after-text']) {
    await t.test(mode, async () => {
      const adapter = new CliAdapter('agy', agyConfig(mode));
      const events = [];
      const run = emulate(adapter, {
        model: 'm',
        spec: { tools: [], choice: { mode: 'auto' } },
        messages: [{ role: 'user', text: 'Hello' }],
        minRetryBudgetMs: 0,
      });
      await assert.rejects(async () => {
        for await (const evt of run) events.push(evt);
      }, { status: 401, code: 'cli_sign_in_required', fallbackReason: 'sign-in required' });
      assert.deepEqual(events, []);
    });
  }
});

test('agy reports a sign-in failure instead of ending a partial answer successfully', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ks-agy-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const marker = path.join(dir, 'received');
  const gateway = new Gateway({
    adapters: {
      agy: agyConfig('prompt-after-text', { args: [stub, 'prompt-after-text', marker] }),
      backup: { kind: 'cli', bin: process.execPath, args: [stub, 'fallback'] },
    },
    aliases: { route: ['agy/m', 'backup/m'] },
  }, { log: () => {} });
  try {
    const events = [];
    await assert.rejects(async () => {
      for await (const evt of gateway.complete({ model: 'route', messages })) {
        events.push(evt);
        if (evt.type === 'delta') writeFileSync(marker, '');
        if (evt.type === 'done') break;
      }
    }, { status: 401, code: 'cli_sign_in_required', fallbackReason: 'sign-in required' });
    assert.deepEqual(events.filter((evt) => evt.type === 'delta').map((evt) => evt.text), ['{"final":"Unconfirmed answer."}']);
  } finally {
    await gateway.close();
  }
});

test('agy fails over without emitting a delta when sign-in failure is known before the first delta', async (t) => {
  const gateway = new Gateway({
    adapters: {
      agy: agyConfig('late-prompt-after-text'),
      backup: { kind: 'cli', bin: process.execPath, args: [stub, 'fallback'] },
    },
    aliases: { route: ['agy/m', 'backup/m'] },
  }, { log: () => {} });
  t.after(() => gateway.close());
  const adapter = gateway.adapters.get('agy');
  const spawnStream = adapter._spawnStream.bind(adapter);
  adapter._spawnStream = async (opts) => {
    const run = await spawnStream(opts);
    // Keep stdout readable while forcing close to precede parsing.
    const stdout = run.stdout.pipe(new PassThrough());
    await run.done;
    return { ...run, stdout };
  };

  await assert.rejects(gateway.collect({ model: 'agy/m', messages }), {
    status: 401, code: 'cli_sign_in_required', fallbackReason: 'sign-in required',
  });
  const result = await gateway.collect({ model: 'route', messages });
  assert.equal(result.text, 'Fallback answer.');
  assert.deepEqual(result.failedLegs, [{ target: 'agy/m', adapter: 'agy', kind: 'cli', account: null, costBasis: 'subscription', upstreamModel: 'm', status: 401, failure: 'sign-in required', usage: null }]);
});

test('an agy sign-in prompt fails over in under five seconds and records why without creating a pause file', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ks-agy-'));
  const pauseFile = path.join(dir, 'pause');
  const cfg = {
    auth: { enabled: false },
    adapters: {
      agy: agyConfig('prompt', { pauseFile }),
      backup: { kind: 'cli', bin: process.execPath, args: [stub, 'fallback'] },
    },
    aliases: { route: ['agy/m', 'backup/m'] },
  };
  const log = () => {};
  const gateway = new Gateway(cfg, { log });
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'));
  const server = createServer(gateway, cfg, { usage, log });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await gateway.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const start = performance.now();
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'route', messages }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content.trim(), 'Fallback answer.');
  assert.ok(performance.now() - start < 5_000);
  const usageReason = 'agy reported no token counts for this run (parser agy-stream-json)';
  assert.deepEqual(usage.tail(1)[0].failedLegs, [{ target: 'agy/m', kind: 'cli', adapter: 'agy', status: 401, failure: 'sign-in required', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usageReason, cost: { usd: null, basis: 'unpriced', reason: usageReason } }]);
  assert.equal(existsSync(pauseFile), false);
});

test('a sign-in diagnostic beyond the first 4 KB counts on failure, not on success', async () => {
  const gateway = new Gateway({
    adapters: { failed: agyConfig('late-prompt'), normal: agyConfig('late-prompt-success') },
  }, { log: () => {} });
  try {
    await assert.rejects(gateway.collect({ model: 'failed/m', messages }), { status: 401, message: 'failed: sign-in required' });
    assert.equal((await gateway.collect({ model: 'normal/m', messages })).text, 'Login required is the heading.');
  } finally {
    await gateway.close();
  }
});

test('agy defaults to 45 seconds and a shorter first-event timeout stops the silent process group', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ks-agy-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const marker = path.join(dir, 'child-status');
  assert.equal(new CliAdapter('agy', agyConfig('silent')).firstEventTimeoutMs, 45_000);
  const gateway = new Gateway({
    adapters: { agy: agyConfig('silent', { args: [stub, 'silent', marker], firstEventTimeoutMs: 1_500 }) },
  }, { log: () => {} });
  t.after(() => gateway.close());
  await assert.rejects(gateway.collect({ model: 'agy/m', messages }), { status: 504, message: /no first event after 1500ms/ });
  assert.equal(readFileSync(marker, 'utf8'), 'stopped');
});

test('setting firstEventTimeoutMs to zero disables the agy startup deadline', async () => {
  const gateway = new Gateway({
    adapters: { agy: agyConfig('delayed', { firstEventTimeoutMs: 0 }) },
  }, { log: () => {} });
  try {
    assert.equal(gateway.adapters.get('agy').firstEventTimeoutMs, null);
    assert.equal((await gateway.collect({ model: 'agy/m', messages })).text, 'The delayed answer.');
  } finally {
    await gateway.close();
  }
});
