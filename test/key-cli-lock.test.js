/**
 * `keysmith key revoke` writes through src/key-admin.js's applyKeyChange, so it takes the same
 * `<config>.lock` the panel does and reads the document again under it (FAB-3958). These tests
 * use a temporary HOME, config and data directory; no real config or running gateway is touched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './run-cli.js';
import { entryFp } from '../src/keys.js';

const KEY_A = 'FAKE-cli-lock-a';
const KEY_B = 'FAKE-cli-lock-b';
const KEY_EXTRA = 'FAKE-cli-lock-extra';

function sandbox(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-key-lock-'));
  const config = path.join(home, '.config', 'keysmith', 'config.json');
  const data = path.join(home, '.local', 'share', 'keysmith');
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  fs.writeFileSync(config, JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: true, keys: [{ key: KEY_A, label: 'a' }, { key: KEY_B, label: 'b' }] },
    adapters: {},
    aliases: {},
  }, null, 2), { mode: 0o600 });
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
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
  const extra = KEY_EXTRA;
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

test('a CLI key add writes nothing while the lock is held and keeps a change another writer made while it waited', async (t) => {
  const sb = sandbox(t);
  const before = fs.readFileSync(sb.config);
  fs.writeFileSync(sb.lock(), '', { mode: 0o600 });

  const pending = runCli(['key', 'add', 'gecici'], { env: sb.env });
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(fs.readFileSync(sb.config), before, 'no key was written while the lock was held');
  const d = sb.read();
  d.auth.keys.push({ key: KEY_EXTRA, label: 'd' });
  fs.writeFileSync(sb.config, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.unlinkSync(sb.lock());

  const r = await pending;
  assert.equal(r.status, 0, r.stderr);
  const after = sb.read().auth.keys;
  assert.ok(after.some((e) => e.label === 'gecici'), 'the added key is there');
  assert.ok(after.some((e) => entryFp(e) === entryFp({ key: KEY_EXTRA })), 'the key written while the CLI waited survived');
});

test('a CLI key scope writes nothing while the lock is held and keeps a change another writer made while it waited', async (t) => {
  const sb = sandbox(t);
  const fpB = entryFp(sb.read().auth.keys[1]);
  const before = fs.readFileSync(sb.config);
  fs.writeFileSync(sb.lock(), '', { mode: 0o600 });

  const pending = runCli(['key', 'scope', `fp:${fpB}`, '--disable'], { env: sb.env });
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(fs.readFileSync(sb.config), before, 'the scope was not written while the lock was held');
  const d = sb.read();
  d.auth.keys.push({ key: KEY_EXTRA, label: 'd' });
  fs.writeFileSync(sb.config, JSON.stringify(d, null, 2), { mode: 0o600 });
  fs.unlinkSync(sb.lock());

  const r = await pending;
  assert.equal(r.status, 0, r.stderr);
  const after = sb.read().auth.keys;
  assert.equal(after.find((e) => entryFp(e) === fpB).disabled, true, 'the key is disabled');
  assert.ok(after.some((e) => entryFp(e) === entryFp({ key: KEY_EXTRA })), 'the key written while the CLI waited survived');
});

test('`keysmith alias` waits for the config lock too, and keeps what another writer changed meanwhile', async (t) => {
  const sb = sandbox(t);
  const doc = sb.read();
  doc.adapters = { a: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, models: ['m', 'n'] } };
  doc.aliases = { route: ['a/m'] };
  fs.writeFileSync(sb.config, JSON.stringify(doc));
  fs.writeFileSync(sb.lock(), '', { mode: 0o600 });

  const pending = runCli(['alias', 'route', '--append', 'a/n'], { env: sb.env });
  await new Promise((r) => setTimeout(r, 1200));
  doc.aliases.other = ['a/n'];
  fs.writeFileSync(sb.config, JSON.stringify(doc));
  fs.unlinkSync(sb.lock());

  const r = await pending;
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /alias "route": a\/m {2}→ {2}a\/n/);
  assert.deepEqual(sb.read().aliases, { route: ['a/m', 'a/n'], other: ['a/n'] });

  fs.writeFileSync(sb.lock(), '', { mode: 0o600 });
  const before = fs.readFileSync(sb.config, 'utf8');
  const held = await runCli(['alias', 'route', '--delete'], { env: sb.env });
  assert.equal(held.status, 1);
  assert.match(held.stderr, /held by another writer/);
  assert.equal(fs.readFileSync(sb.config, 'utf8'), before);
});
