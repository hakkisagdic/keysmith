import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliAdapter } from '../src/cli-adapter.js';
import { Gateway } from '../src/gateway.js';
import { CLI_PROFILES } from '../src/profiles.js';
import { createServer } from '../src/server.js';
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
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'agy');
  symlinkSync(process.execPath, bin);
  for (const mode of ['prompt', 'prompt-at-eof']) {
    await t.test(mode, async () => {
      const gateway = new Gateway({
        adapters: { agy: agyConfig(mode, { bin, parser: 'raw' }) },
      }, { log: () => {} });
      try {
        await assert.rejects(gateway.collect({ model: 'agy/m', messages }), { status: 401, message: 'agy: sign-in required' });
      } finally {
        await gateway.close();
      }
    });
  }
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
  assert.deepEqual(usage.tail(1)[0].failedLegs, [{ target: 'agy/m', status: 401, failure: 'sign-in required' }]);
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
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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
