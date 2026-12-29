// The secrets in a CLI source's `env` are read when a run starts: which config entry they are for by then.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import './own-data.js';
import { agyDriver } from '../src/bridge/agy.js';
import { opencodeDriver } from '../src/bridge/clis.js';
import { bridgeEnv } from '../src/bridge/proc.js';
import { loadConfig } from '../src/config.js';
import { runKiroUsage } from '../src/credit-guard.js';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';

const [FIRST, SECOND, THIRD] = ['tok-cli-env-first-0001', 'tok-cli-env-second-0002', 'tok-cli-env-third-0003'];

/** A gateway that follows a config file with one CLI source, `tool`, which notes the address and the key each run is given. */
async function fixture(t, { secret = (key) => `{file:${key}}` } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-cli-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }));
  const [config, key, ran, bin] = ['config.json', 'key', 'ran', 'tool'].map((n) => path.join(dir, n));
  fs.writeFileSync(bin, `#!/bin/sh\necho "$ADDR $KEY" >> '${ran}'\necho hi\n`, { mode: 0o700 });
  const entry = { kind: 'cli', bin, args: ['{prompt}'], models: ['m'], cwd: path.join(dir, 'work'), env: { ADDR: 'A', KEY: secret(key, config) } };
  const moved = { ...entry, env: { ...entry.env, ADDR: 'B' } };
  const save = (adapters) => fs.writeFileSync(config, typeof adapters === 'string' ? adapters : JSON.stringify({ auth: { enabled: false }, adapters }));
  const write = (value) => fs.writeFileSync(key, value);
  write(FIRST);
  save({ tool: entry });
  const cfg = loadConfig({ path: config });
  const logs = [];
  const gateway = new Gateway(cfg, { log: (m) => logs.push(m) });
  const server = createServer(gateway, cfg, { log: (m) => logs.push(m) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await gateway.close();
    for (const s of [FIRST, SECOND, THIRD]) assert.ok(!logs.join('\n').includes(s), 'no key in the log');
  });
  const chat = (model = 'tool/m') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      let text = '';
      res.on('data', (d) => (text += d)).on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject).end(JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }));
  });
  /** What the runs since the last call were given. */
  const runs = () => {
    const lines = fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim().split('\n') : [];
    fs.rmSync(ran, { force: true });
    return lines;
  };
  return { chat, config, dir, entry, gateway, key, moved, runs, save, write };
}

test('a changed key is read by the next run, and a refused or unreadable config does not stop a source whose key stands', async (t) => {
  const { chat, entry, runs, save, write } = await fixture(t);
  // Refused before the source ran at all, then after it did.
  save({ tool: { ...entry, toolMode: 'nowhere' } });
  assert.equal((await chat()).status, 200);
  save({ tool: entry });
  write(SECOND);
  assert.equal((await chat()).status, 200);
  assert.deepEqual(runs(), [`A ${FIRST}`, `A ${SECOND}`]);
  for (const config of [{ tool: { ...entry, toolMode: 'nowhere' } }, '{"adapters": {', '{"auth":{"enabled":false},"adapters":[]}']) {
    save(config);
    assert.equal((await chat()).status, 200);
    write(SECOND); // written again, the same key
    assert.equal((await chat()).status, 200);
    assert.deepEqual(runs(), [`A ${SECOND}`, `A ${SECOND}`]);
  }
});

test('a key that changed while the newest config entry is not in use starts no run of the old one', async (t) => {
  const { chat, entry, key, moved, runs, save, write } = await fixture(t);
  const newest = {
    'the key file is given to another source': { tool: { ...entry, toolMode: 'nowhere' }, second: moved },
    'a new address and a field that is refused': { tool: { ...moved, toolMode: 'nowhere' } },
    'a config that is not JSON': '{"adapters": {',
  };
  for (const [name, config] of Object.entries(newest)) {
    write(FIRST);
    save({ tool: entry });
    assert.equal((await chat()).status, 200);
    runs();
    save(config);
    write(SECOND);
    const refused = await chat();
    assert.equal(refused.status, 503, name);
    assert.match(refused.text, /correct the config/);
    assert.ok(!refused.text.includes(SECOND) && !refused.text.includes(key));
    if (config.second) assert.equal((await chat('second/m')).status, 200);
    assert.deepEqual(runs(), config.second ? [`B ${SECOND}`] : [], name);
    save({ tool: moved });
    assert.equal((await chat()).status, 200);
    assert.deepEqual(runs(), [`B ${SECOND}`], name);
  }
});

test('a run that waited while its source got a new entry is not started with the new key, whichever way it starts', async (t) => {
  const { entry, gateway, moved, runs, save, write } = await fixture(t);
  const old = gateway.adapters.get('tool');
  const run = async () => {
    for await (const _ of old.complete({ model: 'm', messages: [{ role: 'user', content: 'hello' }] })) { /* to its end */ }
  };
  await run();
  save({ tool: moved });
  await run();
  assert.deepEqual(runs(), [`A ${FIRST}`, `A ${FIRST}`], 'the key it was given before is still its own');
  write(SECOND);
  await assert.rejects(run, /correct the config|config entry/);
  assert.throws(() => bridgeEnv(old), /config entry/);
  assert.deepEqual(runs(), []);
  assert.equal(bridgeEnv(gateway.adapters.get('tool')).KEY, SECOND);
  save({ tool: entry });
  gateway.syncConfig();
  assert.throws(() => bridgeEnv(old), /config entry/, 'an instance that was replaced does not come back');
});

test('a key from a command: the same one goes on, a new one waits for the config, also when the command itself saves it', async (t) => {
  const { chat, config, entry, key, moved, runs, save, write } = await fixture(t, {
    secret: (file, cfg) => `{exec:[ -e '${cfg}.next' ] && mv '${cfg}.next' '${cfg}' && printf ${THIRD} > '${file}'; cat '${file}'}`,
  });
  assert.equal((await chat()).status, 200);
  save('{');
  assert.equal((await chat()).status, 200);
  write(SECOND);
  assert.equal((await chat()).status, 503);
  assert.deepEqual(runs(), [`A ${FIRST}`, `A ${FIRST}`]);
  save({ tool: entry });
  assert.equal((await chat()).status, 200);
  assert.deepEqual(runs(), [`A ${SECOND}`]);

  fs.writeFileSync(`${config}.next`, JSON.stringify({ auth: { enabled: false }, adapters: { tool: moved } }));
  assert.equal((await chat()).status, 503);
  assert.equal(fs.readFileSync(key, 'utf8'), THIRD);
  assert.equal((await chat()).status, 200);
  assert.deepEqual(runs(), [`B ${THIRD}`]);
});

test('a key written while the one before it is read counts as changed', async (t) => {
  const { chat, key, runs, save, write } = await fixture(t);
  const read = fs.readFileSync;
  const spy = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    const text = read(file, ...rest);
    if (file === key) write(SECOND);
    return text;
  });
  assert.equal((await chat()).status, 200);
  spy.mock.restore();
  save('{');
  assert.equal((await chat()).status, 503);
  assert.deepEqual(runs(), [`A ${FIRST}`]);
});

test('a key renewed while the config stood goes on after it broke, also when nothing ran in between', async (t) => {
  const { chat, gateway, runs, save, write } = await fixture(t);
  assert.equal((await chat()).status, 200);
  write(SECOND);
  gateway.refreshKeys(); // what a request for any other source does
  save('{');
  assert.equal((await chat()).status, 200);
  assert.deepEqual(runs(), [`A ${FIRST}`, `A ${SECOND}`]);
  write(THIRD);
  gateway.refreshKeys();
  assert.equal((await chat()).status, 503);
});

test('a command that never ran for its entry says so, and not that its secret changed', async (t) => {
  const { chat, save } = await fixture(t, { secret: (file) => `{exec:cat '${file}'}` });
  save('{');
  const { status, text } = await chat();
  assert.equal(status, 503);
  assert.match(text, /comes from a command that has not run for this entry yet/);
  assert.doesNotMatch(text, /changed/);
});

test('a refused run writes no workspace file of its old entry', async (t) => {
  const { dir, entry, gateway, moved, save, write } = await fixture(t);
  const file = path.join(dir, 'work', 'conf.json');
  save({ tool: { ...entry, workspaceFiles: { 'conf.json': 'A' } } });
  gateway.syncConfig();
  const old = gateway.adapters.get('tool');
  save({ tool: { ...moved, workspaceFiles: { 'conf.json': 'B' } } });
  gateway.syncConfig();
  write(SECOND);
  gateway.adapters.get('tool')._ensureCwd();
  assert.equal(fs.readFileSync(file, 'utf8'), 'B');
  await assert.rejects(async () => {
    for await (const _ of old.complete({ model: 'm', messages: [{ role: 'user', content: 'hello' }], sessionKey: 'k' })) { /* to its end */ }
  }, /config entry/);
  assert.throws(() => old._spawn({ args: [], timeoutMs: 1000 }), /config entry/);
  const session = { rid: 'r1', limits: { sessionMaxMs: 1000 }, server: 'ks1' };
  await assert.rejects(agyDriver.spawn(Object.assign(Object.create(old), { bridge: { args: ['{agent}'] } }), { session, model: 'm', prompt: 'p' }), /config entry/);
  await assert.rejects(runKiroUsage(old), /config entry/);
  old._sessionScratchDir('k');
  assert.equal(fs.readFileSync(file, 'utf8'), 'B');
});

test('a start is not ended by the check of a CLI whose secret cannot be told to be its own', async (t) => {
  const { gateway, save, write } = await fixture(t);
  const tool = gateway.adapters.get('tool');
  tool.verifiedVersion = '1.0.0';
  tool.checkWorkspaceFiles = () => ({ stale: ['a'], missing: [], warning: 'workspaceFiles out of date' });
  save('{');
  write(SECOND);
  const warnings = await gateway.checkAdapters();
  assert.match(warnings.join('\n'), /adapter "tool": could not be checked/);
  assert.match(warnings.join('\n'), /adapter "tool": workspaceFiles out of date/, 'what was found before it is said too');
});

test('the files of an opencode bridge session go when it ends, also after its entry was replaced', async (t) => {
  const { gateway, moved, save, write } = await fixture(t);
  const old = Object.assign(gateway.adapters.get('tool'), { bridge: { driver: 'opencode', args: ['{agent}'] } });
  const session = { rid: 'r1', server: 'ks1', env: {}, limits: { toolResultTimeoutMs: 1000, sessionMaxMs: 1000 } };
  const { files } = opencodeDriver.plan(old, { session, model: 'm', prompt: 'p' });
  for (const { file, content } of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  save({ tool: moved });
  gateway.syncConfig();
  write(SECOND);
  opencodeDriver.cleanup(old, session);
  assert.deepEqual(files.map(({ file }) => fs.existsSync(file)), [false]);
});
