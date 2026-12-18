import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServerConfig, writeServerConfig, DEFAULT_MODELS } from '../deploy/server/server-config.js';
import { hashKey, parseKeys } from '../src/keys.js';
import { loadConfig } from '../src/config.js';

const CLIENT = 'ks_FAKE-client-key-0000000000000';
const base = { TOKENROUTER_API_KEY: 'tr-FAKE-0001', KEYSMITH_CLIENT_KEY_WARP: CLIENT };

test('only the two tokenrouter http sources, keys as references, client key hashed', () => {
  const { config } = buildServerConfig({ ...base, TOKENROUTER_API_KEY_2: 'tr-FAKE-0002' }, { dataDir: '/d' });
  assert.deepEqual(Object.keys(config.adapters), ['tokenrouter', 'tokenrouter-2']);
  for (const a of Object.values(config.adapters)) {
    assert.equal(a.kind, 'http');
    assert.equal(a.freeOnly, true);
    assert.deepEqual(a.models, DEFAULT_MODELS);
  }
  assert.equal(config.adapters.tokenrouter.apiKey, '{env:TOKENROUTER_API_KEY}');
  assert.equal(config.adapters['tokenrouter-2'].apiKey, '{env:TOKENROUTER_API_KEY_2}');
  const text = JSON.stringify(config);
  assert.ok(!text.includes('tr-FAKE') && !text.includes(CLIENT));
  assert.ok(!/security find-generic-password|exec:/.test(text));
  assert.equal(config.auth.keys[0].keyHash, hashKey(CLIENT));
  assert.equal(config.auth.keys[0].label, 'warp');
  assert.equal(config.auth.keys[0].usdPerMonth, 0.01);
  assert.equal(config.auth.keys[0].perDay, 200);
});

test('second source is left out when its key is not set; models and limits come from env', () => {
  const { config } = buildServerConfig({ ...base, KEYSMITH_TOKENROUTER_MODELS: 'a/b, c/d', KEYSMITH_WARP_PER_DAY: '50', PORT: '9000' }, { dataDir: '/d' });
  assert.deepEqual(Object.keys(config.adapters), ['tokenrouter']);
  assert.deepEqual(config.adapters.tokenrouter.models, ['a/b', 'c/d']);
  assert.equal(config.auth.keys[0].perDay, 50);
  assert.equal(config.port, 9000);
});

test('refuses to start without a source, without a client key, or with a short key', () => {
  assert.throws(() => buildServerConfig({ KEYSMITH_CLIENT_KEY_WARP: CLIENT }, { dataDir: '/d' }), /TOKENROUTER_API_KEY/);
  assert.throws(() => buildServerConfig({ TOKENROUTER_API_KEY: 'x' }, { dataDir: '/d' }), /KEYSMITH_CLIENT_KEY_WARP/);
  assert.throws(() => buildServerConfig({ ...base, KEYSMITH_CLIENT_KEY_WARP: 'short' }, { dataDir: '/d' }), /at least/);
  assert.throws(() => buildServerConfig({ ...base, KEYSMITH_WARP_PER_DAY: 'x' }, { dataDir: '/d' }), /positive integer/);
});

test('written config loads in keysmith with valid key scopes and a seeded free list', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-srvcfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...base, KEYSMITH_CONFIG: path.join(dir, 'c', 'config.json'), KEYSMITH_DATA: path.join(dir, 'd') };
  const file = writeServerConfig(env);
  const cfg = loadConfig({ path: file, mint: false });
  assert.equal(cfg.host, '0.0.0.0');
  assert.deepEqual(Object.keys(cfg.adapters), ['tokenrouter']);
  assert.equal(parseKeys(cfg.auth.keys).issues.length, 0);
  const free = JSON.parse(fs.readFileSync(path.join(dir, 'd', 'discovered', 'tokenrouter.json'), 'utf8'));
  assert.deepEqual(free.ids, DEFAULT_MODELS);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
