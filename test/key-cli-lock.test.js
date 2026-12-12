/**
 * `keysmith key revoke` writes through src/key-admin.js's applyKeyChange, so it takes the same
 * `<config>.lock` the panel does and reads the document again under it (FAB-3958). These tests
 * use a temporary HOME, config and data directory; no real config or running gateway is touched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './run-cli.js';
import { entryFp } from '../src/keys.js';

// Built at run time so the test source holds no secret-looking literal.
const mint = () => ['ks', '_', crypto.randomBytes(24).toString('base64url')].join('');

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-key-lock-'));
  const config = path.join(home, '.config', 'keysmith', 'config.json');
  const data = path.join(home, '.local', 'share', 'keysmith');
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  fs.writeFileSync(config, JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: true, keys: [{ key: mint(), label: 'a' }, { key: mint(), label: 'b' }] },
    adapters: {},
    aliases: {},
  }, null, 2), { mode: 0o600 });
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return {
    config,
    env,
    read: () => JSON.parse(fs.readFileSync(config, 'utf8')),
    lock: () => `${config}.lock`,
  };
}

test('a CLI revoke waits for the config lock and keeps a change another writer made while it waited', async (t) => {
  const sb = sandbox(t);
  const keys = sb.read().auth.keys;
  const fpB = entryFp(keys[1]);
  const extra = mint();
  fs.writeFileSync(sb.lock(), '', { mode: 0o600 });

  const pending = runCli(['key', 'revoke', `fp:${fpB}`], { env: sb.env });
  // While the CLI waits on the lock, another writer finishes and adds a key.
  await new Promise((r) => setTimeout(r, 150));
  const d = sb.read();
  d.auth.keys.push({ key: extra, label: 'd' });
  fs.writeFileSync(sb.config, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.unlinkSync(sb.lock());

  const r = await pending;
  assert.equal(r.status, 0, r.stderr);
  const after = sb.read().auth.keys;
  assert.ok(!after.some((e) => entryFp(e) === fpB), 'the revoked key is gone');
  assert.ok(after.some((e) => entryFp(e) === entryFp({ key: extra })), 'the key written while the CLI waited survived');
});

test('a CLI revoke reports the held lock and changes nothing when it cannot take it', async (t) => {
  const sb = sandbox(t);
  const fpB = entryFp(sb.read().auth.keys[1]);
  const before = fs.readFileSync(sb.config);
  fs.writeFileSync(sb.lock(), '', { mode: 0o600 });

  const r = await runCli(['key', 'revoke', `fp:${fpB}`], { env: sb.env });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /config\.json\.lock is held by another writer — try again/);
  assert.deepEqual(fs.readFileSync(sb.config), before, 'nothing was written without the lock');
  assert.equal(fs.existsSync(sb.lock()), true, 'the other writer\'s lock was left alone');
});
