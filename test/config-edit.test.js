/** K2, K3: `keysmith config`. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { backupFile, knownKeys, takeLock, unknownKeyError } from '../src/config-edit.js';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const GWKEY = 'ks_configedit_FAKE_secret_0123456789abcdefghij';
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

function setup(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cfg-'));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const config = path.join(home, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ port: 8787, auth: { enabled: true, keys: [GWKEY] }, adapters: { a: { kind: 'http', baseUrl: 'http://x/v1', apiKey: '{env:X}' } }, aliases: {}, ...extra }, null, 2) + '\n', { mode: 0o600 });
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data') };
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8' });
  const baks = () => fs.readdirSync(home).filter((f) => f.startsWith('config.json.bak-'));
  return { home, config, run, baks };
}

test('K2: --dry-run prints the difference and writes nothing; set writes a backup, mode 0600', (t) => {
  const { config, run, baks } = setup(t);
  const before = sha(config);
  const dry = run('config', 'set', 'discovery.enabled', 'true', '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /\+ discovery\.enabled: true/);
  assert.equal(sha(config), before);
  assert.equal(baks().length, 0);

  const set = run('config', 'set', 'discovery.enabled', 'true');
  assert.equal(set.status, 0, set.stderr);
  assert.equal(run('config', 'get', 'discovery.enabled').stdout.trim(), 'true');
  assert.equal(baks().length, 1);
  assert.match(baks()[0], /^config\.json\.bak-\d{8}-\d{6}-config$/);
  assert.equal(fs.statSync(config).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(path.dirname(config), baks()[0])).mode & 0o777, 0o600);
  const doc = JSON.parse(fs.readFileSync(config, 'utf8'));
  assert.deepEqual(Object.keys(doc).sort(), ['adapters', 'aliases', 'auth', 'discovery', 'port'], 'nothing the loader merges in is written back');
  assert.equal(run('config', 'set', 'discovery.enabled', 'true').stdout.includes('unchanged'), true);
  assert.equal(baks().length, 1, 'an unchanged value makes no backup');
});

test('K3: an unknown key is refused with the known keys; a wrong type is refused; the file is untouched', (t) => {
  const { config, run, baks } = setup(t);
  const before = sha(config);
  const bad = run('config', 'set', 'foo.bar', '1');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Known keys/);
  assert.match(bad.stderr, /discovery\.enabled/);
  for (const [k, v] of [['port', 'abc'], ['port', '70000'], ['discovery.enabled', 'yes'], ['adapters.a.apiKey', 'x'], ['auth.keys', 'x'], ['limits.spend', '1']]) {
    const r = run('config', 'set', k, v);
    assert.notEqual(r.status, 0, `${k} ${v}`);
  }
  assert.match(run('config', 'set', 'port', 'abc').stderr, /whole number/);
  assert.equal(sha(config), before);
  assert.equal(baks().length, 0);
});

test('config get masks the gateway keys; unset removes; discovery price paths are known keys', (t) => {
  const { config, run } = setup(t);
  const got = run('config', 'get', 'auth.keys');
  assert.equal(got.status, 0);
  assert.ok(!got.stdout.includes(GWKEY) && !got.stderr.includes(GWKEY));
  assert.equal(run('config', 'set', 'discovery.tr.inputPricePath', 'cost.in').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).discovery.tr.inputPricePath, 'cost.in');
  assert.equal(run('config', 'unset', 'discovery.tr.inputPricePath').status, 0);
  assert.equal(run('config', 'get', 'discovery.tr.inputPricePath').status, 1);
  assert.equal(run('config', 'set', 'tunnel.name', 'null').status, 0);
});

test('batch.enabled: set, get, reject non-bool, unset', (t) => {
  const { config, run } = setup(t);
  assert.equal(run('config', 'set', 'batch.enabled', 'true').status, 0);
  assert.equal(run('config', 'get', 'batch.enabled').stdout.trim(), 'true');
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).batch.enabled, true);
  const bad = run('config', 'set', 'batch.enabled', 'maybe');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /true or false/);
  assert.equal(run('config', 'unset', 'batch.enabled').status, 0);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).batch?.enabled, undefined);
});

test('Check 8: structuredOutput.mode config edit, doctor error on invalid mode, and server falls back to off', async (t) => {
  const { home, config, run } = setup(t, { structuredOutput: { mode: 'yes' } });
  const badDoc = run('doctor');
  assert.match(badDoc.stdout + badDoc.stderr, /structuredOutput\.mode must be "off" or "heal".*stays off/);

  const badSet = run('config', 'set', 'structuredOutput.mode', 'yes');
  assert.notEqual(badSet.status, 0);
  assert.match(badSet.stderr, /off \| heal/);

  assert.equal(run('config', 'set', 'structuredOutput.mode', 'heal').status, 0);
  assert.equal(run('config', 'get', 'structuredOutput.mode').stdout.trim(), 'heal');
  const okDoc = run('doctor');
  assert.doesNotMatch(okDoc.stdout + okDoc.stderr, /structured-output healing stays off/);

  // Server with bad structuredOutput logs an error and treats requests as off
  const received = [];
  const rawMalformed = '```json {"a":1,}```';
  const stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = JSON.parse(raw);
      received.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: rawMalformed } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => stub.close(r)));
  const cfg = {
    auth: { enabled: true, keys: [GWKEY] },
    structuredOutput: { mode: 'yes' },
    adapters: { up: { kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${stub.address().port}/v1`, apiKey: false, models: ['m'] } },
    aliases: {},
  };
  const logs = [];
  const server = createServer(new Gateway(cfg), cfg, { usage: new UsageLog(path.join(home, 'usage.jsonl')), log: (m) => logs.push(m) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));

  const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${GWKEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'up/m', messages: [{ role: 'user', content: 'hi' }], response_format: { type: 'json_object' } }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  assert.equal(json.choices[0].message.content, rawMalformed);
  assert.deepEqual(received[0].messages, [{ role: 'user', content: 'hi' }]);
  assert.ok(logs.some((l) => /structuredOutput.*stays off/.test(l)));
});

test('backupFile: a 0644 config gives a 0600 backup from the first moment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-bak-'));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{"a":1}\n', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  const dest = backupFile(file, 'test');
  assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"a":1}\n');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('backupFile: a backup whose write fails throws and leaves no part of a backup', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-bak-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, '{"a":1}\n');
  const write = t.mock.method(fs, 'writeFileSync', (fd) => {
    fs.writeSync(fd, '{"a"');
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });
  assert.throws(() => backupFile(file, 'test'), { code: 'ENOSPC' });
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(dir), ['config.json']);
});

test('keyflip.url: accepts loopback http URLs and rejects invalid values without modifying config or creating backups', (t) => {
  const { config, run, baks } = setup(t);
  const before = sha(config);

  const dryBad = run('config', 'set', 'keyflip.url', 'https://127.0.0.1:47821', '--dry-run');
  assert.notEqual(dryBad.status, 0);
  assert.match(dryBad.stderr, /loopback|not a URL|non-empty string/);
  assert.equal(sha(config), before);
  assert.equal(baks().length, 0);

  const invalid = [
    'not-a-url',
    '',
    '   ',
    'https://127.0.0.1:47821',
    'https://remote.example:47821',
    'http://example.com:47821',
    'http://127.0.0.2:47821',
    'http://user:EXAMPLE@127.0.0.1:47821',
    'http://FAKE@127.0.0.1:47821',
    'http://:EXAMPLE@127.0.0.1:47821',
    'http://@127.0.0.1:47821',
    'http://127.0.0.1:47821\n',
    'ht\ntp://127.0.0.1:47821',
    'http:127.0.0.1:47821',
    'http:///127.0.0.1:47821',
    'http://127.0.0.1:47821\\x',
  ];
  for (const bad of invalid) {
    const r = run('config', 'set', 'keyflip.url', bad);
    assert.notEqual(r.status, 0, `expected rejection for ${JSON.stringify(bad)}`);
    assert.match(r.stderr, /loopback|not a URL|non-empty string/, JSON.stringify(bad));
    assert.ok(!r.stderr.includes('EXAMPLE'), 'stderr must not echo credential');
    assert.ok(!r.stderr.includes('FAKE'), 'stderr must not echo credential');
    assert.equal(sha(config), before, `config changed for ${JSON.stringify(bad)}`);
    assert.equal(baks().length, 0, `backup created for ${JSON.stringify(bad)}`);
  }

  const r1 = run('config', 'set', 'keyflip.url', 'http://127.0.0.1:47821');
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(run('config', 'get', 'keyflip.url').stdout.trim(), 'http://127.0.0.1:47821');
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).keyflip.url, 'http://127.0.0.1:47821');
  assert.equal(baks().length, 1);

  const r1Again = run('config', 'set', 'keyflip.url', 'http://127.0.0.1:47821');
  assert.equal(r1Again.status, 0, r1Again.stderr);
  assert.ok(r1Again.stdout.includes('unchanged'));
  assert.equal(baks().length, 1);

  const r2 = run('config', 'set', 'keyflip.url', 'http://localhost:47821');
  assert.equal(r2.status, 0, r2.stderr);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).keyflip.url, 'http://localhost:47821');
  assert.equal(baks().length, 2);

  const r3 = run('config', 'set', 'keyflip.url', 'http://[::1]:47821');
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).keyflip.url, 'http://[::1]:47821');
  assert.equal(baks().length, 3);

  const shaAfterValid = sha(config);
  const badOverwrite = run('config', 'set', 'keyflip.url', 'https://example.com:47821');
  assert.notEqual(badOverwrite.status, 0);
  assert.equal(sha(config), shaAfterValid);
  assert.equal(baks().length, 3);

  const rUnset = run('config', 'unset', 'keyflip.url');
  assert.equal(rUnset.status, 0, rUnset.stderr);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).keyflip?.url, undefined);
});

test('keyflip.url: pre-existing invalid value in config is still refused on re-set, and can be fixed or unset', (t) => {
  const { config, run, baks } = setup(t, { keyflip: { url: 'https://remote.example:47821' } });
  const before = sha(config);

  const resetBad = run('config', 'set', 'keyflip.url', 'https://remote.example:47821');
  assert.notEqual(resetBad.status, 0);
  assert.match(resetBad.stderr, /loopback|not a URL/);
  assert.equal(sha(config), before);
  assert.equal(baks().length, 0);

  const fix = run('config', 'set', 'keyflip.url', 'http://127.0.0.1:47821');
  assert.equal(fix.status, 0, fix.stderr);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).keyflip.url, 'http://127.0.0.1:47821');

  const unset = run('config', 'unset', 'keyflip.url');
  assert.equal(unset.status, 0, unset.stderr);
  assert.equal(JSON.parse(fs.readFileSync(config, 'utf8')).keyflip?.url, undefined);
});

test('knownKeys and unknownKeyError list discovery.<adapter>.pricingUrl', (t) => {
  assert.ok(knownKeys().includes('discovery.<adapter>.pricingUrl'));
  assert.ok(unknownKeyError('foo.bar').includes('discovery.<adapter>.pricingUrl'));

  const { run } = setup(t);
  const bad = run('config', 'set', 'foo.bar', '1');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /discovery\.<adapter>\.pricingUrl/);
});

test('a stale lock is taken over by one writer at a time, and a new one is never removed for it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-stale-lock-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const lock = path.join(dir, 'c.json.lock');
  const takeover = `${lock}.takeover`;
  const old = new Date(Date.now() - 60_000);
  const leave = (file, at) => { fs.writeFileSync(file, 'x'); if (at) fs.utimesSync(file, at, at); };

  leave(lock, old);
  takeLock(lock);
  assert.equal(fs.readFileSync(lock, 'utf8'), '', 'the new lock, not the one left behind');
  assert.equal(fs.existsSync(takeover), false);
  fs.unlinkSync(lock);

  // Another writer is taking the old lock over right now: this one waits and removes nothing.
  leave(lock, old);
  leave(takeover);
  assert.throws(() => takeLock(lock), /held by another writer/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'x');

  // Both left behind by crashes.
  leave(takeover, old);
  takeLock(lock);
  assert.equal(fs.readFileSync(lock, 'utf8'), '');
  assert.deepEqual(fs.readdirSync(dir), ['c.json.lock']);

  // The lock changed hands between the first look and the takeover: it is looked at again.
  fs.unlinkSync(lock);
  leave(lock, old);
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    const fd = open(file, ...rest);
    if (file === takeover) { fs.unlinkSync(lock); leave(lock); }
    return fd;
  });
  assert.throws(() => takeLock(lock), /held by another writer/);
  assert.equal(fs.readFileSync(lock, 'utf8'), 'x', "the other writer's new lock stays");
});
