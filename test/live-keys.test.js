// A key that changes while the gateway runs, and a source whose model list fails for a moment: Traycer
// writes a new token to its credentials file every so often, and `traycer/*` went missing each time.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import './own-data.js';
import { batchAdapter } from '../src/batch.js';
import { configMoved, loadConfig, saveConfig } from '../src/config.js';
import { Gateway, LEG_SOURCE } from '../src/gateway.js';
import { HttpAdapter } from '../src/http-adapter.js';
import { registerTools } from '../src/mcp-read.js';
import { readRateLimits, resetRateLimitsCache } from '../src/ratelimits.js';
import { createServer, noteLeg } from '../src/server.js';
import { sourcesJson, statusJson } from '../src/ui/screens-read.js';
import { markCredentials, sameCredentials } from '../src/util.js';

let sourceTest;
registerTools((tool) => tool.name === 'keysmith_test' && (sourceTest = tool.handler));

const TOKENS = ['tok-live-keys-first-0001', 'tok-live-keys-second-0002', 'tok-live-keys-third-0003'];
const [FIRST, SECOND, THIRD] = TOKENS;

async function listen(t, server) {
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

/**
 * A gateway with one source, `traycer`, whose key is in `credentials` under a home folder of its own, as
 * Traycer's client keeps it. `up.accepts` is the token the provider takes now, `up.list` how its model
 * list answers (`ok`, `down`, `hang`, `nolist`). `renews`: what `traycer whoami` puts in the file; without
 * it the program is not there.
 */
async function fixture(t, { token = FIRST, renews = undefined, renewSeconds = 0, adapter = {}, config = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-keys-'));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = oldHome;
    return fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
  });
  const credentials = path.join(home, '.traycer', 'cli', 'credentials');
  fs.mkdirSync(path.join(home, '.traycer', 'cli', 'bin'), { recursive: true });
  const write = (value) => {
    fs.writeFileSync(`${credentials}.tmp`, JSON.stringify({ token: value, refreshToken: 'r' }), { mode: 0o600 });
    fs.renameSync(`${credentials}.tmp`, credentials);
  };
  if (token) write(token);
  const runs = path.join(home, 'runs');
  if (renews !== undefined) {
    fs.writeFileSync(
      path.join(home, '.traycer', 'cli', 'bin', 'traycer'),
      `#!/bin/sh\necho "$@" >> '${runs}'\nsleep ${renewSeconds}\n${renews ? `printf '{"token":"${renews}"}' > '${credentials}.new' && mv '${credentials}.new' '${credentials}'` : 'exit 1'}\n`,
      { mode: 0o700 },
    );
  }
  const up = { accepts: token, list: 'ok', models: ['gpt-6', 'claude-x'], seen: [], heard: [], lists: 0, chats: 0 };
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const isList = req.url.endsWith('/models');
      up[isList ? 'lists' : 'chats']++;
      up.seen.push(req.headers.authorization);
      up.heard.push(req.headers);
      if (!isList && up.silent) return up.silent(); // no answer at all
      if (isList && up.list === 'hang') return req.socket.destroy();
      if (isList && up.list === 'down') return res.writeHead(503).end('{}');
      const refused = req.headers.authorization !== `Bearer ${up.accepts}`;
      if (refused) up.onRefusal?.();
      if (refused) return res.writeHead(401).end('{"error":{"message":"invalid token"}}');
      if (!isList && up.onChat) {
        up.onChat();
        up.credit = true;
        if (up.next) up.accepts = up.next;
        return res.writeHead(up.refusal ?? 402).end('{"error":{"message":"You have no inference credits."}}');
      }
      if (!isList && up.credit === false) return res.writeHead(402).end('{"error":{"message":"You have no inference credits."}}');
      res.writeHead(200, { 'content-type': isList ? 'application/json' : 'text/event-stream' });
      if (isList) return res.end(JSON.stringify(up.list === 'nolist' ? { message: 'try again' } : { data: up.models.map((id) => ({ id, provider: 'meta' })) }));
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  const cfg = {
    auth: { enabled: false },
    ...config,
    adapters: { traycer: { kind: 'http', wire: 'traycer', baseUrl: await listen(t, upstream), apiKey: '{json:~/.traycer/cli/credentials#token}', ...adapter } },
  };
  const logs = [];
  const clock = { now: Date.now() };
  const gateway = new Gateway(cfg, { log: (m) => logs.push(m), now: () => clock.now });
  const url = await listen(t, createServer(gateway, cfg, { log: (m) => logs.push(m) }));
  const models = async (query = '') => {
    const body = await (await fetch(`${url}/v1/models${query}`)).json();
    return { ids: body.data.map((m) => m.id), data: body.data, errors: body.keysmith?.errors || [] };
  };
  const chat = async (model = 'traycer/gpt-6') => {
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }),
    });
    return { status: res.status, body: await res.json() };
  };
  t.after(() => {
    const said = logs.join('\n');
    for (const secret of TOKENS) assert.ok(!said.includes(secret), 'no token in the log');
  });
  const ran = () => (fs.existsSync(runs) ? fs.readFileSync(runs, 'utf8').trim().split('\n') : []);
  return { cfg, chat, clock, credentials, gateway, logs, models, ran, up, url, write };
}

const ALL = ['traycer/claude-x', 'traycer/gpt-6'];

test('a token renewed in its file is sent from the next request on, without a restart', async (t) => {
  const { chat, gateway, logs, models, up, write } = await fixture(t);
  assert.equal((await chat()).status, 200);
  const adapter = gateway.adapters.get('traycer');

  write(SECOND);
  up.accepts = SECOND;
  const answer = await chat();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(up.seen.at(-1), `Bearer ${SECOND}`);
  assert.deepEqual((await models()).ids, ALL);
  assert.equal(gateway.adapters.get('traycer'), adapter, 'the source keeps its state: no new instance');
  assert.equal(logs.filter((l) => /"traycer".*key changed/.test(l)).length, 1);
});

test('a source that did not load for want of its file loads when the file is there', async (t) => {
  const { chat, gateway, models, up, write } = await fixture(t, { token: null });
  assert.match(gateway.loadError('traycer'), /no credentials/);
  assert.equal((await chat()).status, 503);

  up.accepts = SECOND;
  write(SECOND);
  assert.deepEqual(await models().then((m) => [m.ids, m.errors]), [ALL, []]);
  assert.equal(gateway.loadError('traycer'), undefined);
  assert.equal((await chat()).status, 200);
});

test('a credentials file that is gone or half written keeps the key in use', async (t) => {
  const { chat, credentials, logs, up, write } = await fixture(t);
  fs.writeFileSync(credentials, `{"token": "${SECOND}`);
  assert.equal((await chat()).status, 200);
  fs.unlinkSync(credentials);
  assert.equal((await chat()).status, 200);
  assert.ok(up.seen.every((a) => a === `Bearer ${FIRST}`));
  assert.ok(logs.some((l) => /"traycer".*what is in use stays/.test(l)));
  write(THIRD);
  up.accepts = THIRD;
  assert.equal((await chat()).status, 200);
});

for (const list of ['hang', 'down', 'nolist']) {
  test(`one failed model list (${list}) does not take the models away: they are marked, and the reason is said`, async (t) => {
    const { gateway, models, up } = await fixture(t);
    assert.deepEqual((await models()).ids, ALL);

    up.list = list;
    const failed = await models('?refresh');
    assert.deepEqual(failed.ids, ALL);
    assert.ok(failed.data.every((m) => m.keysmith.stale?.since && m.keysmith.stale.reason), 'each is marked as an old reading');
    assert.equal(failed.errors.length, 1);
    assert.match(failed.errors[0], /^traycer: /);

    // The source is not asked again on every poll while it is down.
    const asked = up.lists;
    assert.deepEqual((await models()).ids, ALL);
    assert.equal(up.lists, asked);

    up.list = 'ok';
    up.models = ['gpt-6'];
    const back = await models('?refresh');
    assert.deepEqual([back.ids, back.errors], [['traycer/gpt-6'], []]);
    assert.ok(!back.data[0].keysmith.stale);
    assert.deepEqual(gateway.adapters.get('traycer').lastModels().list.map((m) => m.id), ['gpt-6']);
  });
}

test('a list the provider empties is empty: only a failure falls back to the last one', async (t) => {
  const { models, up } = await fixture(t);
  await models();
  up.models = [];
  assert.deepEqual(await models('?refresh').then((m) => [m.ids, m.errors]), [[], []]);
});

test('a refused sign-in is shown with what to do, by the model list and the panel, until a key works', async (t) => {
  const { cfg, chat, gateway, models, up, write } = await fixture(t, { renews: '' });
  const startedAt = Date.now();
  const health = () => sourcesJson({ gateway, cfg }).sources[0].health;
  const accountErrors = () => statusJson({ gateway, cfg, usage: null, startedAt }).accountErrors;
  await models();
  assert.equal(health().state, 'ok');

  up.accepts = SECOND;
  const refused = await models('?refresh');
  assert.deepEqual(refused.ids, ALL);
  assert.match(refused.errors[0], /returned 401.*sign in again \(traycer login\)/);
  assert.equal(health().state, 'login-refused');
  assert.match(health().detail, /girişi reddedildi, yeniden giriş gerekli.*traycer login/);
  assert.deepEqual(accountErrors(), [{ adapter: 'traycer', why: health().detail }]);
  assert.equal((await chat()).status, 401);

  write(SECOND);
  assert.equal((await chat()).status, 200);
  assert.equal(health().state, 'ok');
  assert.deepEqual(accountErrors(), []);
});

test('a source that lists its models and answers 402 to every request says so until it answers one', async (t) => {
  const { cfg, chat, gateway, models, up } = await fixture(t);
  const health = () => sourcesJson({ gateway, cfg }).sources[0].health;
  up.credit = false;
  assert.deepEqual((await models()).errors, []);
  assert.notEqual((await chat()).status, 200);
  const listed = await models('?refresh');
  assert.deepEqual(listed.ids, ALL);
  assert.match(listed.errors[0], /^traycer: listed, but .*402.*credit/);
  assert.equal(health().state, 'no-credit');
  assert.match(health().detail, /kredi ya da ödeme istiyor/);
  assert.equal(statusJson({ gateway, cfg, usage: null, startedAt: Date.now() }).accountErrors.length, 1);

  up.credit = true;
  assert.equal((await chat()).status, 200);
  assert.deepEqual((await models()).errors, []);
  assert.equal(health().state, 'ok');
});

test('a token that ran out is renewed by its own client, and the request goes on', async (t) => {
  const { chat, ran, up } = await fixture(t, { renews: SECOND, config: { circuitBreaker: { enabled: true, stopAfter: 1 } } });
  assert.equal((await chat()).status, 200);
  up.accepts = SECOND;
  const answers = await Promise.all([chat(), chat(), chat()]);
  assert.deepEqual(answers.map((a) => a.status), [200, 200, 200]);
  assert.deepEqual(ran(), ['whoami'], 'one run for all that wait');
});

test('a client that cannot renew the token is not run for every request', async (t) => {
  const { chat, clock, ran, up } = await fixture(t, { renews: '' });
  up.accepts = SECOND;
  for (let i = 0; i < 3; i++) assert.equal((await chat()).status, 401);
  assert.equal(ran().length, 1);
  clock.now += 5 * 60_000;
  await chat();
  assert.equal(ran().length, 2);
});

test('no program is run for a key that is not in Traycer’s own file', async (t) => {
  const { chat, credentials, ran, up } = await fixture(t, { renews: SECOND, adapter: { apiKey: '{json:~/.traycer/cli/../cli/credentials#token}' } });
  assert.ok(fs.existsSync(credentials));
  up.accepts = SECOND;
  assert.equal((await chat()).status, 401);
  assert.deepEqual(ran(), []);
});

test('a source stopped over a refused key is asked again as soon as the key changed', async (t) => {
  const { chat, gateway, up, write } = await fixture(t, { config: { circuitBreaker: { enabled: true, stopAfter: 2 } } });
  up.accepts = SECOND;
  assert.equal((await chat()).status, 401);
  assert.equal((await chat()).status, 401);
  assert.equal((await chat()).status, 424);
  assert.equal(gateway.breakers.peek('traycer').blocked, true);

  // A new key that is refused too: one probe, then stopped again.
  write(THIRD);
  assert.equal((await chat()).status, 401);
  assert.equal((await chat()).status, 424);

  write(SECOND);
  assert.equal((await chat()).status, 200);
  assert.equal(gateway.breakers.peek('traycer').state, 'closed');
});

test('a source stopped over its own outage stays stopped when its key changes', async (t) => {
  const { gateway, models, write } = await fixture(t, { config: { circuitBreaker: { enabled: true, stopAfter: 1 } } });
  gateway.breakers.recordFailure('traycer', { status: 502 });
  write(SECOND);
  await models();
  assert.equal(gateway.breakers.peek('traycer').blocked, true);
});

test('a source stopped because its file was missing is asked when it loads', async (t) => {
  const { chat, up, write } = await fixture(t, { token: null, config: { circuitBreaker: { enabled: true, stopAfter: 1 } } });
  assert.equal((await chat()).status, 503);
  assert.equal((await chat()).status, 424);
  up.accepts = FIRST;
  write(FIRST);
  assert.equal((await chat()).status, 200);
});

for (const renews of [SECOND, '']) {
  test(`doctor asks a source whose token ran out ${renews ? 'again after its client renewed it' : 'and says how to sign in again'}`, async (t) => {
    const { cfg, ran, up } = await fixture(t, { renews });
    up.accepts = SECOND;
    const file = path.join(process.env.HOME, 'config.json');
    fs.writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 });
    const env = { ...process.env, KEYSMITH_CONFIG: file, KEYSMITH_DATA: path.join(process.env.HOME, 'data') };
    const child = spawn(process.execPath, [new URL('../src/cli.js', import.meta.url).pathname, 'doctor'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (said += d));
    await once(child, 'close');
    assert.match(said, renews ? /✓ traycer\s+ok/ : /✗ traycer\s+unauthorized\s+HTTP 401 .*sign in again \(traycer login\)/);
    assert.deepEqual(ran(), ['whoami']);
    for (const secret of TOKENS) assert.ok(!said.includes(secret));
  });
}

/* what the first review found */

test('a header file that is empty or gone leaves the header in use, and a new value is taken', async (t) => {
  const org = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-org-')), 'org-id');
  t.after(() => fs.rmSync(path.dirname(org), { recursive: true, force: true }));
  fs.writeFileSync(org, 'org-one');
  const { chat, gateway, logs, up } = await fixture(t, { adapter: { headers: { 'x-org': `{file:${org}}`, 'x-fixed': 'same' } } });
  const sent = () => gateway.adapters.get('traycer').headers;
  assert.equal((await chat()).status, 200);
  fs.writeFileSync(org, '');
  await chat();
  assert.deepEqual(sent(), { 'x-org': 'org-one', 'x-fixed': 'same' });
  fs.unlinkSync(org);
  await chat();
  assert.deepEqual(sent(), { 'x-org': 'org-one', 'x-fixed': 'same' });
  assert.ok(logs.some((l) => /gives nothing \(header x-org\), what is in use stays/.test(l)));
  assert.ok(!logs.some((l) => /the new one is in use/.test(l)));
  fs.writeFileSync(org, 'org-two');
  await chat();
  assert.deepEqual(sent(), { 'x-org': 'org-two', 'x-fixed': 'same' });
  assert.ok(up.heard.at(-1)['x-org'] === 'org-two');
});

test('a token in the environment does not take the place of the one in use when the file goes', async (t) => {
  process.env.KS_LIVE_KEYS_TOKEN = THIRD;
  t.after(() => delete process.env.KS_LIVE_KEYS_TOKEN);
  const { chat, credentials, up } = await fixture(t, { adapter: { apiKeyEnv: 'KS_LIVE_KEYS_TOKEN' } });
  fs.unlinkSync(credentials);
  assert.equal((await chat()).status, 200);
  assert.equal(up.seen.at(-1), `Bearer ${FIRST}`);
});

test('no {exec:} command runs because a file changed, for a loaded source or one that waits', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-exec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [ran, org, late] = ['ran', 'org', 'late'].map((f) => path.join(dir, f));
  fs.writeFileSync(org, 'org-one');
  const exec = `{exec:echo x >> '${ran}'; echo ${FIRST}}`;
  const { chat, gateway } = await fixture(t, { adapter: { apiKey: exec, headers: { 'x-org': `{file:${org}}` } } });
  const runs = () => fs.readFileSync(ran, 'utf8').trim().split('\n').length;
  assert.equal(runs(), 1);
  fs.writeFileSync(org, 'org-two');
  assert.equal((await chat()).status, 200);
  assert.equal(gateway.adapters.get('traycer').headers['x-org'], 'org-two');
  assert.equal(runs(), 1);

  const waits = { ...gateway.cfg.adapters.traycer, apiKey: `{file:${late}}`, headers: { 'x-org': exec } };
  gateway.reloadRouting({ ...gateway.cfg, adapters: { ...gateway.cfg.adapters, waits } });
  assert.match(gateway.loadError('waits'), /./);
  const before = runs();
  fs.writeFileSync(late, SECOND);
  gateway.refreshKeys();
  assert.equal(runs(), before);
  assert.equal(gateway.adapters.has('waits'), false);
});

test('a source that waits for its key loads from the newest config entry, never an older address', async (t) => {
  const { gateway, write } = await fixture(t, { token: null });
  const old = gateway.cfg.adapters.traycer;
  const next = { ...old, baseUrl: 'http://127.0.0.1:9/new', circuitBreaker: { enabled: true, stopAfter: 7 } };
  gateway.reloadRouting({ ...gateway.cfg, adapters: { traycer: next } });
  assert.equal(gateway.adapters.has('traycer'), false);
  write(SECOND);
  gateway.refreshKeys();
  assert.equal(gateway.adapters.get('traycer').baseUrl, next.baseUrl);
  assert.deepEqual(gateway.cfg.adapters.traycer, next);
  assert.equal(gateway.breakers.settingsFor('traycer').stopAfter, 7);
});

test('a config entry that names another key file is taken when that file comes; the instance in use keeps its key until then', async (t) => {
  const { credentials, gateway, write } = await fixture(t);
  const other = `${credentials}.other`;
  const old = gateway.adapters.get('traycer');
  const next = { ...gateway.cfg.adapters.traycer, apiKey: `{file:${other}}` };
  const reload = (entry) => gateway.reloadRouting({ ...gateway.cfg, adapters: { traycer: entry } });
  const before = gateway.cfg.adapters.traycer;
  reload(next);
  write(SECOND);
  gateway.refreshKeys();
  assert.equal(gateway.adapters.get('traycer'), old);
  assert.equal(old._apiKey, FIRST);
  fs.writeFileSync(other, THIRD);
  gateway.refreshKeys();
  assert.equal(gateway.adapters.get('traycer')._apiKey, THIRD);

  // An entry that was taken back does not come alive later, nor does one that was removed.
  const late = `${credentials}.late`;
  const inUse = gateway.cfg.adapters.traycer;
  reload({ ...before, apiKey: `{file:${late}}` });
  reload(inUse);
  fs.writeFileSync(late, FIRST);
  gateway.refreshKeys();
  assert.equal(gateway.adapters.get('traycer')._apiKey, THIRD);
  gateway.reloadRouting({ ...gateway.cfg, adapters: {} });
  fs.writeFileSync(other, FIRST);
  gateway.refreshKeys();
  assert.equal(gateway.adapters.size, 0);
});

test('a refused config entry without a key file holds the key in use only until it is taken back', async (t) => {
  const { gateway, write } = await fixture(t);
  const entry = gateway.cfg.adapters.traycer;
  gateway.reloadRouting({ ...gateway.cfg, adapters: { traycer: { ...entry, apiKey: '{env:KS_LIVE_KEYS_NOT_SET}' } } });
  write(SECOND);
  gateway.refreshKeys();
  assert.equal(gateway.adapters.get('traycer')._apiKey, FIRST);
  // A changed promptCache alone keeps the instance: it goes on following its file.
  gateway.reloadRouting({ ...gateway.cfg, adapters: { traycer: { ...entry, promptCache: { mode: 'on' } } } });
  gateway.refreshKeys();
  assert.equal(gateway.adapters.get('traycer')._apiKey, SECOND);
});

test('the request asked again after a 401 carries the headers that changed with the key', async (t) => {
  const org = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-org-')), 'org-id');
  t.after(() => fs.rmSync(path.dirname(org), { recursive: true, force: true }));
  fs.writeFileSync(org, 'org-one');
  const { chat, up, write } = await fixture(t, { adapter: { headers: { 'x-org': `{file:${org}}` } } });
  await chat();
  up.accepts = SECOND;
  // Both files change while the request is on its way.
  up.onRefusal = () => {
    fs.writeFileSync(org, 'org-two');
    write(SECOND);
  };
  assert.equal((await chat()).status, 200);
  assert.deepEqual(up.heard.slice(-2).map((h) => [h.authorization, h['x-org']]), [[`Bearer ${FIRST}`, 'org-one'], [`Bearer ${SECOND}`, 'org-two']]);
});

test('a renewal that takes long holds neither the model list nor a client that left', async (t) => {
  const { gateway, models, ran, up } = await fixture(t, { renews: SECOND, renewSeconds: 5 });
  await models();
  up.accepts = SECOND;
  const adapter = gateway.adapters.get('traycer');
  const sent = { requests: 0 };
  const gone = new AbortController();
  const asked = adapter._meteredFetch(adapter.route('/x'), { method: 'POST', headers: () => adapter.authHeaders(), signal: gone.signal }, { sent });
  const t0 = Date.now();
  while (!ran().length) await new Promise((r) => setTimeout(r, 10));
  gone.abort(new Error('client left'));
  await assert.rejects(asked, /client left/);
  assert.equal(sent.requests, 1, 'the request that was never sent is not counted');
  const listed = await models('?refresh');
  assert.ok(Date.now() - t0 < 4_800, 'the list came before the renewal ended');
  assert.deepEqual(listed.ids, ALL);
  assert.match(listed.errors[0], /401/);
  // The renewal went on alone, and its key is taken.
  await gateway._renewals.values().next().value.done;
  assert.deepEqual((await models()).errors, []);
  assert.equal(adapter._apiKey, SECOND);
});

/** A config file on disk that the gateway's server follows, and a second upstream that notes the keys it is sent. */
async function withConfigFile(t) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-cfg-')), 'config.json');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const f = await fixture(t, { config: { _path: file } });
  const save = (entry) => fs.writeFileSync(file, typeof entry === 'string' ? entry : JSON.stringify({ auth: { enabled: false }, adapters: { traycer: entry } }));
  const entry = f.cfg.adapters.traycer;
  const heard = [];
  const other = await listen(t, http.createServer((req, res) => {
    heard.push(req.headers.authorization);
    req.resume().on('end', () => {
      const list = req.url.endsWith('/models');
      res.writeHead(200, { 'content-type': list ? 'application/json' : 'text/event-stream' });
      res.end(list ? '{"data":[{"id":"gpt-6","provider":"meta"}]}' : `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  }));
  save(entry);
  await f.chat();
  return { ...f, entry, heard, moved: { ...entry, baseUrl: other }, save };
}
const bearer = (key) => `Bearer ${key}`;

test('a new address and its key, written while a request is on its way: each address hears its own key only', async (t) => {
  for (const secondRequest of [true, false]) {
    await t.test(secondRequest ? 'another request comes in between' : 'no other request', async (t) => {
      const { chat, heard, moved, save, up, write } = await withConfigFile(t);
      up.accepts = 'none';
      let other;
      up.onRefusal = () => {
        up.onRefusal = null;
        save(moved);
        write(SECOND);
        if (secondRequest) other = chat();
      };
      assert.equal((await chat()).status, 401);
      if (secondRequest) assert.equal((await other).status, 200);
      assert.equal((await chat()).status, 200);
      assert.deepEqual([...new Set(up.seen)], [bearer(FIRST)]);
      assert.deepEqual([...new Set(heard)], [bearer(SECOND)]);
    });
  }
});

test('while the newest config entry is refused or cannot be read, the instance in use takes no key meant for another address', async (t) => {
  const { chat, entry, gateway, heard, logs, moved, save, up, write } = await withConfigFile(t);
  const states = {
    'an entry with a new address and a bad field': { ...moved, streamUsage: 'yes' },
    'an entry without an address': { ...moved, baseUrl: undefined },
    'a config that is not JSON': '{"adapters": {"traycer"',
    'adapters that are no object': '{"auth":{"enabled":false},"adapters":[]}',
  };
  for (const [name, state] of Object.entries(states)) {
    write(FIRST);
    save(entry);
    await chat();
    save(state);
    write(SECOND);
    for (let i = 0; i < 2; i++) await chat();
    assert.deepEqual([...new Set(up.seen)], [bearer(FIRST)], name);
  }
  assert.equal(gateway.adapters.get('traycer')._apiKey, FIRST);
  assert.ok(logs.filter((l) => /a file of its key changed/.test(l)).length <= 4, 'said once per change, not per request');

  // An entry that is refused for another field holds it too. Each key is taken once its entry is whole.
  up.accepts = SECOND;
  save({ ...entry, streamUsage: 'yes' });
  write(SECOND);
  assert.equal((await chat()).status, 401);
  save(entry);
  assert.equal((await chat()).status, 200);
  save({ ...moved, streamUsage: 'yes' });
  write(THIRD);
  await chat();
  save(moved);
  assert.equal((await chat()).status, 200);
  assert.deepEqual([...new Set(up.seen)], [bearer(FIRST), bearer(SECOND)]);
  assert.deepEqual([...new Set(heard)], [bearer(THIRD)]);
});

test('an instance that was replaced or removed is given no newer key', async (t) => {
  const { gateway, write } = await fixture(t);
  const old = gateway.adapters.get('traycer');
  write(SECOND);
  assert.equal(await old.renewKey(FIRST), SECOND);
  gateway.reloadRouting({ ...gateway.cfg, adapters: { traycer: { ...gateway.cfg.adapters.traycer, baseUrl: 'http://127.0.0.1:9/new' } } });
  write(THIRD);
  for (const refused of [FIRST, SECOND]) assert.equal(await old.renewKey(refused), null);
  assert.equal(old._apiKey, SECOND);
  assert.equal(gateway.adapters.get('traycer')._apiKey, THIRD);
});

test('answers kept from the old address go when a waiting entry with a new one loads', async (t) => {
  const { credentials, gateway } = await fixture(t);
  let changed = 0;
  gateway.onSourceLoaded = () => changed++;
  const other = `${credentials}.other`;
  gateway.reloadRouting({ ...gateway.cfg, adapters: { traycer: { ...gateway.cfg.adapters.traycer, baseUrl: 'http://127.0.0.1:9/new', apiKey: `{file:${other}}` } } });
  fs.writeFileSync(other, SECOND);
  gateway.refreshKeys();
  assert.equal(gateway.adapters.get('traycer').baseUrl, 'http://127.0.0.1:9/new');
  assert.equal(changed, 1);
});

/** The fixture's config file with more than one source in it. */
const several = (adapters) => JSON.stringify({ auth: { enabled: false }, adapters });

test('a key file that the config now gives to another source goes to that source only', async (t) => {
  const { chat, credentials, entry, heard, moved, save, up, write } = await withConfigFile(t);
  const dotenv = `${credentials}.env`;
  const changes = {
    'another file, not there yet': [entry, { ...entry, apiKey: `{file:${credentials}.missing}` }, entry.apiKey, write],
    'another name in the same store': [
      { ...entry, apiKey: `{dotenv:${dotenv}#ONE}` },
      { ...entry, apiKey: `{dotenv:${dotenv}#TWO}` },
      `{dotenv:${dotenv}#ONE}`,
      (value) => fs.writeFileSync(dotenv, `ONE=${value}\n`),
    ],
    'the account it is for, with a field that is refused': [entry, { ...entry, headers: { 'x-org': 'two' }, streamUsage: 'yes' }, entry.apiKey, write],
  };
  for (const [name, [before, after, reference, put]] of Object.entries(changes)) {
    await t.test(name, async () => {
      put(FIRST);
      save(before);
      assert.equal((await chat()).status, 200);
      up.seen.length = heard.length = 0;
      save(several({ traycer: after, second: { ...moved, apiKey: reference } }));
      put(SECOND);
      for (let i = 0; i < 2; i++) await chat();
      assert.equal((await chat('second/gpt-6')).status, 200);
      assert.deepEqual([...new Set(up.seen)], [bearer(FIRST)]);
      assert.deepEqual([...new Set(heard)], [bearer(SECOND)]);
    });
  }
});

/**
 * Sources of which one's key comes from a command, and that command saves a new config (`traycer` at the
 * second upstream) and its key: what a save does that falls into the seconds such a command takes.
 */
async function savedMeanwhile(t, { first }) {
  const f = await withConfigFile(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-saved-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [ran, next, key] = ['ran', 'next.json', 'key.json'].map((n) => path.join(dir, n));
  const slow = { ...f.moved, apiKey: `{exec:echo x >> '${ran}'; [ -e '${next}' ] && mv '${next}' '${f.cfg._path}' && mv '${key}' '${f.credentials}'; echo tok-slow}` };
  const sources = (traycer) => several(first ? { slow, traycer } : { traycer, slow });
  fs.writeFileSync(next, sources(f.moved));
  fs.writeFileSync(key, JSON.stringify({ token: SECOND }));
  f.up.seen.length = f.heard.length = 0;
  const heardApart = () => {
    assert.deepEqual([...new Set(f.up.seen)].filter((h) => h !== bearer(FIRST)), []);
    assert.deepEqual([...new Set(f.heard)], [bearer(SECOND)]);
  };
  return { ...f, heardApart, ran: () => fs.readFileSync(ran, 'utf8').trim().split('\n').length, sources };
}
const ask = async (url, model = 'traycer/gpt-6') => {
  const res = await fetch(`${url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }] }) });
  await res.text();
  return res.status;
};

for (const first of [true, false]) {
  const when = first ? 'before' : 'after';
  test(`a config saved while the gateway starts, ${when} a source was built, is read before the first request`, async (t) => {
    const { cfg, entry, heardApart, ran, save, sources } = await savedMeanwhile(t, { first });
    save(sources(entry));
    const started = loadConfig({ path: cfg._path });
    const url = await listen(t, createServer(new Gateway(started), started));
    assert.equal(await ask(url), 200);
    heardApart();
    assert.ok(ran() <= 2, 'the command is not run for every request');
  });

  test(`a config saved while another one is taken, ${when} a source was built, is read before the request goes on`, async (t) => {
    const { chat, entry, heardApart, save, sources } = await savedMeanwhile(t, { first });
    save(sources({ ...entry, contextWindow: 1000 }));
    assert.equal((await chat()).status, 200);
    heardApart();
  });
}

test('a config that a command behind a key saves: the new address is used at once, and what was read for the old entry is not', async (t) => {
  const { cfg, chat, credentials, entry, heard, moved, save, up, write } = await withConfigFile(t);
  const next = `${cfg._path}.next`;
  const ran = `${credentials}.ran`;
  const saves = { ...moved, apiKey: `{exec:[ -e '${next}' ] && mv '${next}' '${cfg._path}'; echo tok-slow}` };
  const counts = { ...moved, apiKey: `{exec:echo x >> '${ran}'; echo tok-slow}` };
  const swapped = () => fs.writeFileSync(next, several({ saves, traycer: moved }));

  // The address alone changes, the key does not.
  swapped();
  up.seen.length = heard.length = 0;
  save(several({ saves, traycer: entry }));
  assert.equal((await chat()).status, 200);
  assert.deepEqual([up.seen, [...new Set(heard)]], [[], [bearer(FIRST)]]);

  // Without a server to read the new one, nothing is built from the old one, and no further command runs.
  swapped();
  save(several({ saves, traycer: entry, counts }));
  const gateway = new Gateway(loadConfig({ path: cfg._path }));
  assert.equal(gateway.adapters.size, 0);
  for (const id of ['saves', 'traycer', 'counts']) assert.match(gateway.loadError(id), /config changed/);
  assert.equal(fs.existsSync(ran), false);

  // One that saves the config each time it runs: the config is never the newest, so no changed key is taken.
  const restless = { ...moved, apiKey: `{exec:echo ' ' >> '${cfg._path}'; echo tok-slow}` };
  save(several({ traycer: entry }));
  await chat();
  up.seen.length = 0;
  save(several({ traycer: entry, restless }));
  write(SECOND);
  await chat();
  assert.deepEqual([...new Set(up.seen)], [bearer(FIRST)]);
});

test('a config saved between the look at its file and the read shows as a change', async (t) => {
  const { cfg, moved, save } = await withConfigFile(t);
  const read = fs.readFileSync;
  const spy = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    const text = read(file, ...rest);
    if (file === cfg._path) save(moved);
    return text;
  });
  const loaded = loadConfig({ path: cfg._path });
  spy.mock.restore();
  assert.equal(configMoved(loaded), true);
  assert.equal(configMoved(loadConfig({ path: cfg._path })), false);
});

test('a config that changes after it was looked at: neither the source in use nor one that waits takes the key that came with it', async (t) => {
  const { chat, credentials, entry, gateway, heard, moved, save, up, write } = await withConfigFile(t);
  const look = gateway.syncConfig;
  const onceAfterLook = (then) => {
    gateway.syncConfig = () => {
      const known = look();
      gateway.syncConfig = look;
      then();
      return known;
    };
  };
  write(SECOND);
  onceAfterLook(() => (save(moved), write(THIRD)));
  await chat();
  await chat();
  assert.deepEqual([...new Set(up.seen)], [bearer(FIRST), bearer(SECOND)]);
  assert.deepEqual([...new Set(heard)], [bearer(THIRD)]);

  up.seen.length = heard.length = 0;
  const late = `${credentials}.late`;
  save({ ...entry, apiKey: `{file:${late}}` });
  await chat();
  fs.writeFileSync(late, SECOND);
  onceAfterLook(() => {
    save({ ...moved, apiKey: `{file:${late}}` });
    fs.writeFileSync(late, FIRST);
  });
  await chat();
  await chat();
  assert.deepEqual(up.seen, []);
  assert.deepEqual([...new Set(heard)], [bearer(THIRD), bearer(FIRST)]);
});

test('without a server, a gateway takes a changed key only while its config file stands', async (t) => {
  const { cfg, entry, moved, save, write } = await withConfigFile(t);
  const gateway = new Gateway(loadConfig({ path: cfg._path }));
  const adapter = gateway.adapters.get('traycer');
  write(SECOND);
  assert.equal(await adapter.renewKey(FIRST), SECOND);
  save(moved);
  write(THIRD);
  assert.equal(await adapter.renewKey(SECOND), null);
  assert.equal(adapter._apiKey, SECOND);

  // What this process saved itself is the config it holds.
  save(entry);
  const own = loadConfig({ path: cfg._path });
  own.port = 9999;
  saveConfig(own);
  assert.equal(configMoved(own), false);
  assert.ok(!fs.readFileSync(cfg._path, 'utf8').includes('_stamp'));
  assert.equal(new Gateway(own).adapters.get('traycer')._apiKey, THIRD);
});

test('a key read by a command goes nowhere when the config changed meanwhile: batch, discover, the source test', async (t) => {
  const { cfg, entry, moved, save, up } = await withConfigFile(t);
  const next = `${cfg._path}.next`;
  const swap = `{exec:mv '${next}' '${cfg._path}'; echo ${SECOND}}`;
  const ready = (raw) => {
    save(JSON.stringify({ auth: { enabled: false }, discovery: { enabled: true }, adapters: { traycer: { ...entry, apiKey: swap, ...raw } } }));
    fs.writeFileSync(next, several({ traycer: moved }));
    up.seen.length = 0;
  };
  ready({ wire: 'anthropic' });
  assert.throws(() => batchAdapter(loadConfig({ path: cfg._path }), 'traycer'), /config changed/);

  ready();
  const tested = await sourceTest({ source: 'traycer' }, { configFile: cfg._path });
  assert.match(JSON.stringify(tested), /config changed/);
  assert.deepEqual(up.seen, []);

  ready({ wire: 'openai' });
  const child = spawn(process.execPath, [new URL('../src/cli.js', import.meta.url).pathname, 'discover', 'traycer'], { env: { ...process.env, KEYSMITH_CONFIG: cfg._path, KEYSMITH_DATA: path.dirname(cfg._path) } });
  let said = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (said += d));
  assert.notEqual((await once(child, 'exit'))[0], 0);
  assert.match(said, /config changed/);
  assert.deepEqual(up.seen, []);
});

test('a key that is held back is said where the refused sign-in is shown', async (t) => {
  const { chat, entry, gateway, models, save, up, write } = await withConfigFile(t);
  save({ ...entry, streamUsage: 'yes' });
  write(SECOND);
  up.accepts = SECOND;
  assert.equal((await chat()).status, 401);
  assert.match((await models('?refresh')).errors.join('\n'), /newer key .* config/);
  assert.match(JSON.stringify(statusJson({ gateway, cfg: gateway.cfg, startedAt: Date.now() })), /ayar/);
  save(entry);
  assert.equal((await chat()).status, 200);
  assert.deepEqual((await models('?refresh')).errors, []);
  assert.doesNotMatch(gateway.adapters.get('traycer').signInHint, /config/);
});

/**
 * Every way a request reaches an HTTP source: the source's wire, and what the client asks. The address, the
 * key and the headers of one request come from one state of its source, whatever changes while it is on its way.
 */
const text = [{ role: 'user', content: 'hello' }];
const WAYS = {
  'a translated answer': ['openai', '/v1/chat/completions', { messages: text }],
  'a translated answer, streamed': ['openai', '/v1/chat/completions', { messages: text, stream: true }],
  'a chat relay with tools': ['openai', '/v1/chat/completions', { messages: text, tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] }],
  'a chat relay with tools, streamed': ['openai', '/v1/chat/completions', { messages: text, stream: true, tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] }],
  'a Messages relay': ['anthropic', '/v1/messages', { max_tokens: 9, messages: text, tools: [{ name: 'f', input_schema: { type: 'object' } }] }],
  'a Messages relay, streamed': ['anthropic', '/v1/messages', { max_tokens: 9, stream: true, messages: text, tools: [{ name: 'f', input_schema: { type: 'object' } }] }],
  'a translated Anthropic answer': ['anthropic', '/v1/chat/completions', { messages: text }],
  responses: ['uhp', '/v1/responses', { input: 'hello' }],
  'Traycer’s own wire': ['traycer', '/v1/chat/completions', { messages: text }],
  embeddings: ['openai', '/v1/embeddings', { input: 'hello' }],
  'the model list': ['openai', '/v1/models?refresh', null],
};
/** `[key, account header]` of the requests an upstream heard. */
const setsOf = (heard) => heard.map((h) => [h['x-api-key'] ?? h.authorization?.replace('Bearer ', ''), h['x-org']]);

async function twoFiles(t, { wire, org = 'org-one', ...rest }) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-sets-')), 'org');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  if (org) fs.writeFileSync(file, org);
  const f = await fixture(t, { adapter: { wire, headers: { 'x-org': `{file:${file}}` }, ...rest } });
  const go = async (route, body, model = 'traycer/gpt-6') => {
    const res = await fetch(f.url + route, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, ...body }) });
    await res.text();
  };
  return { ...f, file, go, writeOrg: (value) => fs.writeFileSync(file, value) };
}

for (const [way, [wire, route, body]] of Object.entries(WAYS)) {
  test(`${way}: a request asked again carries the key and the headers of one state of its source`, async (t) => {
    const changes = {
      'the header, then the key, each seen on its own': ['org-one', ({ gateway, write, writeOrg }) => {
        writeOrg('org-two');
        gateway.refreshKeys();
        write(SECOND);
      }],
      'the header twice, then the key': ['org-one', ({ gateway, write, writeOrg }) => {
        for (const org of ['org-1.5', 'org-two']) {
          writeOrg(org);
          gateway.refreshKeys();
        }
        write(SECOND);
      }],
      'a header whose file was not there before': [null, ({ write, writeOrg }) => {
        writeOrg('org-two');
        write(SECOND);
      }],
      'both seen before the refusal arrives': ['org-one', ({ gateway, write, writeOrg }) => {
        writeOrg('org-two');
        write(SECOND);
        gateway.refreshKeys();
      }],
    };
    for (const [name, [org, change]] of Object.entries(changes)) {
      await t.test(name, async (t) => {
        const f = await twoFiles(t, { wire, org });
        await f.models();
        f.up.heard.length = 0;
        f.up.accepts = SECOND;
        f.up.onRefusal = () => {
          f.up.onRefusal = null;
          change(f);
        };
        await f.go(route, body);
        assert.deepEqual(setsOf(f.up.heard), [[FIRST, org ?? undefined], [SECOND, 'org-two']]);
      });
    }
  });
}

test('a request asked again because the source was silent carries one state of it too', async (t) => {
  const f = await twoFiles(t, { wire: 'openai', timeoutMs: 300, timeoutRetries: 1 });
  await f.models();
  f.up.heard.length = 0;
  f.up.silent = () => {
    f.up.silent = null;
    f.writeOrg('org-two');
    f.gateway.refreshKeys();
    f.write(SECOND);
    f.gateway.refreshKeys();
    f.up.accepts = SECOND;
  };
  await f.go('/v1/chat/completions', { messages: text });
  assert.deepEqual(setsOf(f.up.heard), [[FIRST, 'org-one'], [SECOND, 'org-two']]);
});

test('a request that goes on to a second source sends each address its own key and headers, also when that source moves meanwhile', async (t) => {
  for (const moves of [false, true]) {
    await t.test(moves ? 'the second source moves' : 'its key changes', async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-legs-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const put = (name, value) => fs.writeFileSync(path.join(dir, name), value);
      const heard = { a: [], b: [], c: [] };
      let onFirst;
      const urls = {};
      for (const id of Object.keys(heard)) {
        urls[id] = await listen(t, http.createServer((req, res) => {
          req.resume().on('end', () => {
            if (req.url.endsWith('/models')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"m"}]}');
            heard[id].push(req.headers);
            if (id === 'a') {
              onFirst();
              return res.writeHead(500).end('{}');
            }
            if (id === 'b' && req.headers.authorization === 'Bearer b-1') return res.writeHead(401).end('{}');
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
          });
        }));
      }
      for (const id of ['a', 'b']) {
        put(`${id}-key`, `${id}-1`);
        put(`${id}-org`, `${id}-org-1`);
      }
      const source = (id, url) => ({ kind: 'http', wire: 'openai', baseUrl: url, apiKey: `{file:${path.join(dir, `${id}-key`)}}`, headers: { 'x-org': `{file:${path.join(dir, `${id}-org`)}}` } });
      const file = path.join(dir, 'config.json');
      const save = (b) => fs.writeFileSync(file, JSON.stringify({ auth: { enabled: false }, adapters: { a: source('a', urls.a), b: source('b', b) }, aliases: { both: ['a/m', 'b/m'] } }));
      save(urls.b);
      const cfg = loadConfig({ path: file });
      const url = await listen(t, createServer(new Gateway(cfg), cfg));
      onFirst = () => {
        if (moves) save(urls.c);
        put('b-org', 'b-org-2');
        if (moves) put('b-key', 'c-1');
        else put('b-key', 'b-2');
      };
      await ask(url, 'both');
      await ask(url, 'both');
      const unique = (list) => [...new Set(setsOf(list).map(String))];
      assert.deepEqual(unique(heard.a), ['a-1,a-org-1']);
      assert.deepEqual(unique(heard.b), moves ? ['b-1,b-org-1'] : ['b-1,b-org-1', 'b-2,b-org-2']);
      assert.deepEqual(unique(heard.c), moves ? ['c-1,b-org-2'] : []);
    });
  }
});

test('a source whose own headers name another credential is not asked again over its key', async (t) => {
  const { chat, ran, up } = await fixture(t, { renews: SECOND, adapter: { headers: { authorization: 'Bearer of-its-own' } } });
  assert.equal((await chat()).status, 401);
  assert.equal(up.chats, 1);
  assert.deepEqual(ran(), []);
});

test('a 402 for the old key, after the source got another one, is asked again with that one and holds nothing back', async (t) => {
  for (const what of ['key', 'header']) {
    await t.test(`another ${what}`, async (t) => {
      const f = await twoFiles(t, { wire: 'openai' });
      f.gateway.breakers.configure({ ...f.gateway.breakers.config, enabled: true, stopAfter: 1 });
      await f.models();
      f.up.heard.length = 0;
      f.up.credit = false;
      f.up.onChat = () => {
        f.up.onChat = null;
        if (what === 'key') {
          f.write(SECOND);
          f.up.next = SECOND;
        } else f.writeOrg('org-two');
        f.gateway.refreshKeys();
      };
      assert.equal((await f.chat()).status, 200);
      assert.deepEqual(setsOf(f.up.heard), [[FIRST, 'org-one'], what === 'key' ? [SECOND, 'org-one'] : [FIRST, 'org-two']]);
      assert.equal(f.gateway.adapters.get('traycer').outOfCredit, null);
      assert.equal((await f.chat()).status, 200);
      // One for the key in use stands, and is not asked again.
      f.up.credit = false;
      f.up.heard.length = 0;
      assert.equal((await f.chat()).status, 502);
      assert.equal(f.up.heard.length, 1);
    });
  }
});

for (const refusal of [401, 402, 403, 429]) {
  test(`a ${refusal} for the old credential is asked again with the new one, also when a header alone holds it`, async (t) => {
    const f = await fixture(t);
    const inHeader = { wire: 'openai', apiKey: false, headers: { authorization: '{file:~/bearer}' } };
    for (const [name, entry, put] of [
      ['key', { wire: 'openai' }, (value) => f.write(value)],
      ['header', inHeader, (value) => fs.writeFileSync(path.join(process.env.HOME, 'bearer'), `Bearer ${value}`)],
    ]) {
      put(FIRST);
      f.gateway.reloadRouting({ ...f.gateway.cfg, adapters: { traycer: { ...f.cfg.adapters.traycer, apiKey: '{json:~/.traycer/cli/credentials#token}', headers: {}, ...entry } } });
      Object.assign(f.up, { accepts: FIRST, refusal, seen: [] });
      f.up.onChat = () => {
        f.up.onChat = null;
        put(SECOND);
        f.up.next = SECOND;
        f.gateway.refreshKeys();
      };
      assert.equal((await f.chat()).status, 200, name);
      assert.deepEqual(f.up.seen, [`Bearer ${FIRST}`, `Bearer ${SECOND}`], name);
    }
  });
}

/** A catalogue that closes `traycer` over a refused account, for the fixture's config. */
function catalogueOf(t) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-catalogue-')), 'catalogue.json');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, sources: [{ id: 'traycer', reach: { keysmith: 'traycer' }, group: 'g', limits: {}, models: [] }] }));
  return file;
}
const reload = ({ gateway }, change) => gateway.reloadRouting({ ...gateway.cfg, adapters: { traycer: { ...gateway.cfg.adapters.traycer, ...change } } });

test('a key changed in the config itself opens a source that was closed or stopped over the account of the old one', async (t) => {
  for (const [name, config] of [['closed', { catalogue: catalogueOf(t) }], ['stopped', { circuitBreaker: { enabled: true, stopAfter: 1 } }]]) {
    await t.test(name, async (t) => {
      const f = await fixture(t, { config, adapter: { apiKey: FIRST } });
      f.up.credit = false;
      await f.chat();
      f.up.credit = true;
      const { chats } = f.up;
      reload(f, { timeoutMs: 9_000 });
      assert.notEqual((await f.chat()).status, 200);
      assert.equal(f.up.chats, chats, 'the same account: refused here');
      f.up.accepts = SECOND;
      reload(f, { apiKey: SECOND });
      assert.equal((await f.chat()).status, 200);
    });
  }
});

test('an outage outlasts another key in the config, not another address', async (t) => {
  const f = await fixture(t, { config: { circuitBreaker: { enabled: true, stopAfter: 1 } } });
  f.gateway.breakers.recordFailure('traycer', { status: 502 });
  reload(f, { apiKey: SECOND });
  assert.equal(f.gateway.breakers.peek('traycer').blocked, true);
  reload(f, { baseUrl: 'http://127.0.0.1:9/new' });
  assert.equal(f.gateway.breakers.peek('traycer').blocked, false);
});

test('a source refused over its account is asked again when its header, or a CLI\'s env, is another one in the config', async (t) => {
  const f = await fixture(t, { config: { circuitBreaker: { enabled: true, stopAfter: 1 } } });
  const { breakers } = f.gateway;
  const cli = { kind: 'cli', bin: 'sh', args: ['-c', 'echo hi'], models: ['m'], env: { ORG: 'one' } };
  for (const [entry, same, other] of [[{ headers: { 'x-org': 'one' } }, { timeoutMs: 9_000 }, { headers: { 'x-org': 'two' } }], [cli, { timeoutMs: 9_000 }, { env: { ORG: 'two' } }]]) {
    f.gateway.reloadRouting({ ...f.gateway.cfg, adapters: { traycer: entry === cli ? cli : { ...f.cfg.adapters.traycer, ...entry } } });
    breakers.reset('traycer');
    breakers.recordFailure('traycer', { status: 402 });
    reload(f, same);
    assert.equal(breakers.peek('traycer').blocked, true, JSON.stringify(entry));
    // A probe that is out with the instance before is never asked again with the new account.
    f.clock.now += 3 * 3_600_000;
    const { ticket } = breakers.check('traycer');
    reload(f, other);
    assert.equal(breakers.peek('traycer').blocked, false, JSON.stringify(entry));
    breakers.recordSuccess('traycer', ticket);
    assert.equal(breakers.peek('traycer').stopped, true);
  }
});

test('a refusal that arrives after its source was built anew over another account holds nothing back', async (t) => {
  for (const [name, config] of [['catalogue', { catalogue: catalogueOf(t) }], ['breaker', { circuitBreaker: { enabled: true, stopAfter: 1 } }]]) {
    for (const [change, status] of [[{ apiKey: SECOND }, 200], [{ timeoutMs: 9_000 }, 'refused']]) {
      await t.test(`${name}, ${Object.keys(change)[0]}`, async (t) => {
        const f = await fixture(t, { config, adapter: { apiKey: FIRST } });
        f.up.onChat = () => {
          f.up.onChat = null;
          f.up.next = change.apiKey;
          reload(f, change);
        };
        assert.notEqual((await f.chat()).status, 200);
        const { chats } = f.up;
        const next = await f.chat();
        if (status === 200) assert.equal(next.status, 200);
        else assert.equal(f.up.chats, chats, 'the same account: refused here');
      });
    }
  }
});

test('a probe whose key changed on its way opens the source with the new one at once; one that fails counts for nothing', async (t) => {
  const f = await fixture(t, { config: { circuitBreaker: { enabled: true, stopAfter: 1 } } });
  const { breakers } = f.gateway;
  f.up.accepts = SECOND;
  assert.equal((await f.chat()).status, 401);
  f.clock.now += 3 * 3_600_000;
  f.up.onRefusal = () => {
    f.up.onRefusal = null;
    f.write(SECOND);
    f.gateway.refreshKeys();
  };
  assert.equal((await f.chat()).status, 200);
  assert.equal(breakers.peek('traycer').state, 'closed');

  breakers.recordFailure('traycer', { status: 401 });
  f.clock.now += 3 * 3_600_000;
  const { ticket } = breakers.check('traycer');
  breakers.keyChanged('traycer');
  breakers.recordFailure('traycer', { status: 401, ticket });
  assert.equal(breakers.peek('traycer').blocked, false, 'the next request is the probe of the new key');
  const later = breakers.check('traycer').ticket;
  breakers.recordSuccess('traycer', ticket);
  assert.equal(breakers.peek('traycer').stopped, true, 'an older probe says nothing once a newer one is out');
  breakers.recordSuccess('traycer', later);
  assert.equal(breakers.peek('traycer').state, 'closed');
});

test('a source that the catalogue closed is asked again when a waiting entry of it loads', async (t) => {
  const f = await fixture(t, { config: { catalogue: catalogueOf(t) } });
  f.up.credit = false;
  await f.chat();
  f.up.credit = true;
  const other = `${f.credentials}.other`;
  reload(f, { apiKey: `{file:${other}}` });
  assert.equal((await f.chat()).status, 402);
  f.up.accepts = SECOND;
  fs.writeFileSync(other, SECOND);
  assert.equal((await f.chat()).status, 200);
});

test('a config that another writer changes right after it was saved shows as a change', async (t) => {
  const { cfg, save } = await withConfigFile(t);
  const loaded = loadConfig({ path: cfg._path });
  saveConfig(loaded);
  assert.equal(configMoved(loaded), false);
  const { renameSync } = fs;
  t.after(() => { fs.renameSync = renameSync; });
  fs.renameSync = (from, to) => {
    renameSync(from, to);
    fs.appendFileSync(to, '\n');
  };
  saveConfig(loaded);
  fs.renameSync = renameSync;
  assert.equal(configMoved(loaded), true);
  assert.ok(save);
});

test('a new key opens a source that the catalogue closed over the account of the old one', async (t) => {
  const { chat, up, write } = await fixture(t, { config: { catalogue: catalogueOf(t) } });
  up.credit = false;
  assert.notEqual((await chat()).status, 200);
  up.credit = true;
  const { chats } = up;
  assert.equal((await chat()).status, 402);
  assert.equal(up.chats, chats, 'refused here');
  up.accepts = SECOND;
  write(SECOND);
  assert.equal((await chat()).status, 200);
});

test('a config that breaks while the gateway starts keeps out only the sources whose key is read then', async (t) => {
  const { cfg, credentials, entry, moved, save } = await withConfigFile(t);
  const breaks = { ...moved, apiKey: `{exec:echo '{' > '${cfg._path}'; echo tok-slow}` };
  const cli = { kind: 'cli', bin: 'sh', args: ['-c', 'echo hi'], models: ['m'], env: { KEY: entry.apiKey } };
  process.env.KS_LIVE_OWN = 'from-the-environment';
  t.after(() => { delete process.env.KS_LIVE_OWN; });
  const fromEnv = { ...cli, env: { KEY: '{env:KS_LIVE_OWN}' } };
  save(several({ breaks, traycer: entry, literal: { ...entry, apiKey: 'sk-of-its-own' }, open: { ...entry, apiKey: false }, cli, fromEnv }));
  const gateway = new Gateway(loadConfig({ path: cfg._path }));
  assert.deepEqual([...gateway.adapters.keys()], ['literal', 'open', 'cli', 'fromEnv']);
  // What the CLI's key file holds now may be for another entry.
  assert.throws(() => gateway.adapters.get('cli')._resolvedEnv(), /config entry/);
  assert.deepEqual(gateway.adapters.get('fromEnv')._resolvedEnv(), { KEY: 'from-the-environment' });
  assert.ok(fs.existsSync(credentials));
});

test('a config written in place with its size and its mtime kept is another one', async (t) => {
  const { cfg, entry, save } = await withConfigFile(t);
  save({ ...entry, contextWindow: 1000 });
  const at = new Date(1_700_000_000_000); // a whole number of ms, which can be put back exactly
  fs.utimesSync(cfg._path, at, at);
  const loaded = loadConfig({ path: cfg._path });
  const { size, mtimeMs } = fs.statSync(cfg._path);
  await new Promise((r) => setTimeout(r, 20));
  save({ ...entry, contextWindow: 2000 });
  fs.utimesSync(cfg._path, at, at);
  assert.deepEqual([fs.statSync(cfg._path).size, fs.statSync(cfg._path).mtimeMs], [size, mtimeMs]);
  assert.equal(configMoved(loaded), true);
});

test('a late 429 after another account, address, key or header never cools down the new source', async (t) => {
  const okStream = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
  const otherUp = await listen(t, http.createServer((req, res) => {
    req.resume().on('end', () => {
      if (req.url.endsWith('/models')) return res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"gpt-6"}]}');
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(okStream);
    });
  }));
  const chatReq = async (url) => {
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'traycer/gpt-6', messages: [{ role: 'user', content: 'hi' }] }),
    });
    return { status: res.status, body: await res.json() };
  };

  // Replaced over another account or address via config reload: old 429 must not pause the new instance; same account still does.
  for (const [label, change, expectStatus] of [
    ['another key', { apiKey: SECOND }, 200],
    ['another address', { baseUrl: otherUp }, 200],
    ['same account', { timeoutMs: 9_000 }, 429],
  ]) {
    await t.test(`rebuilt (${label})`, async (t) => {
      let chats = 0;
      let onFirst = null;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          chats++;
          if (onFirst) {
            const fn = onFirst;
            onFirst = null;
            fn();
            return res.writeHead(429, { 'retry-after': '60' }).end('{"error":{"message":"rate limit exceeded"}}');
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(okStream);
        });
      }));
      const cfg = {
        auth: { enabled: false },
        catalogue: catalogueOf(t),
        adapters: { traycer: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: FIRST } },
      };
      const gateway = new Gateway(cfg);
      const url = await listen(t, createServer(gateway, cfg));
      onFirst = () => reload({ gateway }, change);
      assert.equal((await chatReq(url)).status, 429);
      const before = chats;
      const next = await chatReq(url);
      assert.equal(next.status, expectStatus);
      if (expectStatus === 429) assert.equal(chats, before, 'same account is cooled down locally');
    });
  }

  // takeKey changes key or headers while the retry of a 429 is on its way: max one retry, and no cooldown for the newest credentials.
  for (const what of ['key', 'header']) {
    await t.test(`takeKey during retry (${what})`, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-429-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const keyFile = path.join(dir, 'key');
      const orgFile = path.join(dir, 'org');
      fs.writeFileSync(keyFile, FIRST);
      fs.writeFileSync(orgFile, 'org-one');
      let calls = 0;
      let gateway;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          calls++;
          if (calls === 1) {
            if (what === 'key') fs.writeFileSync(keyFile, SECOND);
            else fs.writeFileSync(orgFile, 'org-two');
            gateway.refreshKeys();
            return res.writeHead(429, { 'retry-after': '60' }).end('{"error":{"message":"rate limit exceeded"}}');
          }
          if (calls === 2) {
            if (what === 'key') fs.writeFileSync(keyFile, THIRD);
            else fs.writeFileSync(orgFile, 'org-three');
            gateway.refreshKeys();
            return res.writeHead(429, { 'retry-after': '60' }).end('{"error":{"message":"rate limit exceeded"}}');
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' }).end(okStream);
        });
      }));
      const cfg = {
        auth: { enabled: false },
        catalogue: catalogueOf(t),
        adapters: { traycer: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: `{file:${keyFile}}`, headers: { 'x-org': `{file:${orgFile}}` } } },
      };
      gateway = new Gateway(cfg);
      const url = await listen(t, createServer(gateway, cfg));
      assert.equal((await chatReq(url)).status, 429);
      assert.equal(calls, 2, 'at most one retry per request');
      assert.equal((await chatReq(url)).status, 200, 'new credentials are not paused by the stale retry 429');
    });
  }

  // Static headers (no retry): takeKey changing key or headers while the request is in flight skips noteUpstream429.
  for (const what of ['key', 'header']) {
    await t.test(`takeKey during static-header request (${what})`, async (t) => {
      let noted = 0;
      let adapter;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          if (what === 'key') adapter.takeKey(SECOND, adapter.headers);
          else adapter.takeKey(adapter._apiKey, { 'x-org': 'org-two' });
          res.writeHead(429, { 'retry-after': '60' }).end('{}');
        });
      }));
      adapter = new HttpAdapter('a', { wire: 'openai', baseUrl: upUrl, _apiKey: FIRST, headers: { 'x-org': 'org-one' } });
      adapter.limiter = { admit: () => ({ ok: true }), noteUpstream429: () => { noted++; } };
      const res = await adapter._meteredFetch(`${upUrl}/x`, { headers: { ...adapter.authHeaders(), ...adapter.headers } });
      assert.equal(res.status, 429);
      assert.equal(noted, 0);
    });
  }
});

test('a 401 retries when headers changed or renewKey is absent, and stale retries never mark loginRefused or outOfCredit', async (t) => {
  // 401 with own key set, renewKey present, and only headers changed via takeKey while the request was on its way.
  await t.test('401 retries when only headers changed', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-hdr401-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const orgFile = path.join(dir, 'org');
    fs.writeFileSync(orgFile, 'org-one');
    const seen = [];
    let gateway;
    const upUrl = await listen(t, http.createServer((req, res) => {
      req.resume().on('end', () => {
        seen.push([req.headers.authorization, req.headers['x-org']]);
        if (req.headers['x-org'] !== 'org-two') {
          fs.writeFileSync(orgFile, 'org-two');
          gateway.refreshKeys();
          return res.writeHead(401).end('{"error":{"message":"wrong org"}}');
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
      });
    }));
    const cfg = { auth: { enabled: false }, adapters: { a: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: FIRST, headers: { 'x-org': `{file:${orgFile}}` } } } };
    gateway = new Gateway(cfg);
    const url = await listen(t, createServer(gateway, cfg));
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'a/m', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, [[`Bearer ${FIRST}`, 'org-one'], [`Bearer ${FIRST}`, 'org-two']]);
    assert.equal(gateway.adapters.get('a').loginRefused, null);
  });

  // 401 with own key set and renewKey null: retries when key or headers changed via takeKey.
  for (const what of ['key', 'header']) {
    await t.test(`401 with renewKey null (${what})`, async (t) => {
      const seen = [];
      let adapter;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          seen.push([req.headers.authorization, req.headers['x-org']]);
          if (seen.length === 1) {
            if (what === 'key') adapter.takeKey(SECOND, adapter.headers);
            else adapter.takeKey(adapter._apiKey, { 'x-org': 'org-two' });
            return res.writeHead(401).end('{}');
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        });
      }));
      adapter = new HttpAdapter('a', { wire: 'openai', baseUrl: upUrl, _apiKey: FIRST, headers: { 'x-org': 'org-one' } });
      assert.equal(adapter.renewKey, null);
      const res = await adapter._fetchWithKey(`${upUrl}/x`, { headers: () => ({ ...adapter.authHeaders(), ...adapter.headers }) });
      assert.equal(res.status, 200);
      assert.deepEqual(seen, [[`Bearer ${FIRST}`, 'org-one'], what === 'key' ? [`Bearer ${SECOND}`, 'org-one'] : [`Bearer ${FIRST}`, 'org-two']]);
      assert.equal(adapter.loginRefused, null);
    });
  }

  // Key or headers change while the retry is on its way: max one retry, neither loginRefused nor outOfCredit recorded for the new ones.
  for (const status of [401, 402]) {
    for (const what of ['key', 'header']) {
      await t.test(`stale retry ${status} (${what})`, async (t) => {
        const seen = [];
        let adapter;
        const upUrl = await listen(t, http.createServer((req, res) => {
          req.resume().on('end', () => {
            seen.push([req.headers.authorization, req.headers['x-org']]);
            if (seen.length === 1) {
              if (what === 'key') adapter.takeKey(SECOND, adapter.headers);
              else adapter.takeKey(adapter._apiKey, { 'x-org': 'org-two' });
            } else if (seen.length === 2) {
              if (what === 'key') adapter.takeKey(THIRD, adapter.headers);
              else adapter.takeKey(adapter._apiKey, { 'x-org': 'org-three' });
            }
            res.writeHead(status).end('{}');
          });
        }));
        adapter = new HttpAdapter('a', { wire: 'openai', baseUrl: upUrl, _apiKey: FIRST, headers: { 'x-org': 'org-one' } });
        const res = await adapter._meteredFetch(`${upUrl}/x`, { headers: () => ({ ...adapter.authHeaders(), ...adapter.headers }) });
        assert.equal(res.status, status);
        assert.equal(seen.length, 2, 'never more than one retry per request');
        assert.equal(adapter.loginRefused, null, 'loginRefused must not be recorded for newer credentials');
        assert.equal(adapter.outOfCredit, null, 'outOfCredit must not be recorded for newer credentials');
      });
    }
  }
});

test('a 401 when only headers changed via takeKey skips the renewer and retries once with the new headers', async (t) => {
  let renewCalls = 0;
  const seen = [];
  let adapter;
  const upUrl = await listen(t, http.createServer((req, res) => {
    req.resume().on('end', () => {
      seen.push([req.headers.authorization, req.headers['x-org']]);
      if (seen.length === 1) {
        adapter.takeKey(adapter._apiKey, { 'x-org': 'org-two' });
        return res.writeHead(401).end('{"error":{"message":"wrong org"}}');
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    });
  }));
  adapter = new HttpAdapter('a', { wire: 'openai', baseUrl: upUrl, _apiKey: FIRST, headers: { 'x-org': 'org-one' } });
  adapter.renewKey = async () => {
    renewCalls++;
    return null;
  };
  const res = await adapter._fetchWithKey(`${upUrl}/x`, { headers: () => ({ ...adapter.authHeaders(), ...adapter.headers }) });
  assert.equal(res.status, 200);
  assert.equal(renewCalls, 0, 'renewKey must not run when headers already changed');
  assert.deepEqual(seen, [[`Bearer ${FIRST}`, 'org-one'], [`Bearer ${FIRST}`, 'org-two']]);

  // Same end-to-end with a real Traycer renewer configured: header-only change does not spawn `traycer whoami`.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-hdr-norenew-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const orgFile = path.join(dir, 'org');
  fs.writeFileSync(orgFile, 'org-one');
  const f = await fixture(t, { renews: SECOND, adapter: { headers: { 'x-org': `{file:${orgFile}}` } } });
  await f.models();
  f.up.heard.length = 0;
  let firstAttempt = true;
  f.up.onRefusal = () => {
    if (!firstAttempt) return;
    firstAttempt = false;
    fs.writeFileSync(orgFile, 'org-two');
    f.gateway.refreshKeys();
    f.up.accepts = FIRST;
  };
  f.up.accepts = 'force-first-401';
  const r = await f.chat();
  assert.equal(r.status, 200);
  assert.deepEqual(f.ran(), [], 'external renewer must not run when headers already changed');
  assert.deepEqual(f.up.heard.slice(-2).map((h) => h['x-org']), ['org-one', 'org-two']);
});

test('rawCountTokens retries once on 401/402/403/429 after key or header change and skips stale rate-limit notes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-ct-'));
  const prevRl = process.env.KEYSMITH_RATELIMITS_FILE;
  const rlFile = path.join(dir, 'ratelimits.json');
  process.env.KEYSMITH_RATELIMITS_FILE = rlFile;
  resetRateLimitsCache();
  t.after(() => {
    if (prevRl === undefined) delete process.env.KEYSMITH_RATELIMITS_FILE;
    else process.env.KEYSMITH_RATELIMITS_FILE = prevRl;
    resetRateLimitsCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const status of [401, 402, 403, 429]) {
    for (const what of ['key', 'header']) {
      await t.test(`retry ${status} (${what})`, async (t) => {
        const keyFile = path.join(dir, `key-${status}-${what}`);
        const orgFile = path.join(dir, `org-${status}-${what}`);
        fs.writeFileSync(keyFile, FIRST);
        fs.writeFileSync(orgFile, 'org-one');
        const seen = [];
        let gateway;
        const upUrl = await listen(t, http.createServer((req, res) => {
          req.resume().on('end', () => {
            seen.push([req.headers['x-api-key'], req.headers['x-org']]);
            if (seen.length === 1) {
              if (what === 'key') fs.writeFileSync(keyFile, SECOND);
              else fs.writeFileSync(orgFile, 'org-two');
              gateway.refreshKeys();
              return res.writeHead(status, { 'x-ratelimit-remaining-requests': '0' }).end('{"error":{"message":"stale"}}');
            }
            res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '99' }).end('{"input_tokens":7}');
          });
        }));
        const cfg = {
          auth: { enabled: false },
          adapters: { ct: { kind: 'http', wire: 'anthropic', baseUrl: upUrl, apiKey: `{file:${keyFile}}`, headers: { 'x-org': `{file:${orgFile}}` }, models: ['m'] } },
        };
        gateway = new Gateway(cfg, { log: () => {} });
        const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
        const res = await fetch(`${url}/v1/messages/count_tokens`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'ct/m', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 200);
        assert.deepEqual(seen, [[FIRST, 'org-one'], what === 'key' ? [SECOND, 'org-one'] : [FIRST, 'org-two']]);
        assert.equal(readRateLimits(rlFile).ct?.remaining_requests, 99);
      });
    }
  }

  // Adapter replaced while count_tokens is in flight: no retry and no rate-limit note recorded.
  await t.test('replaced adapter skips noteRateLimits on count_tokens', async (t) => {
    const rlReplaced = path.join(dir, 'ratelimits-replaced.json');
    process.env.KEYSMITH_RATELIMITS_FILE = rlReplaced;
    resetRateLimitsCache();
    let gateway;
    let calls = 0;
    const upUrl = await listen(t, http.createServer((req, res) => {
      req.resume().on('end', () => {
        calls++;
        gateway.reloadRouting({ ...gateway.cfg, adapters: { ct: { ...gateway.cfg.adapters.ct, apiKey: SECOND } } });
        res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '1' }).end('{"input_tokens":5}');
      });
    }));
    const cfg = {
      auth: { enabled: false },
      adapters: { ct: { kind: 'http', wire: 'anthropic', baseUrl: upUrl, apiKey: FIRST, models: ['m'] } },
    };
    gateway = new Gateway(cfg, { log: () => {} });
    const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
    const res = await fetch(`${url}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'ct/m', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 200);
    assert.equal(calls, 1);
    assert.equal(readRateLimits(rlReplaced).ct, undefined, 'stale count_tokens must not write rate-limit notes');
  });
});

/** Shared table helper for testing the one rule across all answer kinds and all credential changes. */
async function tableRig(t, { answer, change, handlerMode = 'chat', seedBreaker = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-table-'));
  const prevRl = process.env.KEYSMITH_RATELIMITS_FILE;
  const rlFile = path.join(dir, 'ratelimits.json');
  process.env.KEYSMITH_RATELIMITS_FILE = rlFile;
  resetRateLimitsCache();
  t.after(() => {
    if (prevRl === undefined) delete process.env.KEYSMITH_RATELIMITS_FILE;
    else process.env.KEYSMITH_RATELIMITS_FILE = prevRl;
    resetRateLimitsCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const keyFile = path.join(dir, 'key');
  const orgFile = path.join(dir, 'org');
  const catFile = path.join(dir, 'catalogue.json');
  fs.writeFileSync(keyFile, FIRST);
  fs.writeFileSync(orgFile, 'org-one');
  fs.writeFileSync(catFile, JSON.stringify({
    version: 1,
    sources: [{ id: 'src', reach: { keysmith: 'src' }, group: 'g', limits: { requestsPerMinute: 100 }, models: [] }],
  }));

  const errorBody = (code) => {
    if (code === 402) return JSON.stringify({ error: { message: 'You have no inference credits.' } });
    if (code === 403) return JSON.stringify({ error: { message: 'Account suspended: insufficient balance.' } });
    if (code === 429) return JSON.stringify({ error: { message: 'You exceeded your current quota, please check your plan and billing details.' } });
    return JSON.stringify({ error: { message: `upstream ${code}` } });
  };
  const okSse = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`;
  const okModels = JSON.stringify({ data: [{ id: 'm' }] });
  const rlHeaders = (remaining) => ({
    'x-ratelimit-limit-requests': '100',
    'x-ratelimit-remaining-requests': String(remaining),
  });

  let gateway;
  let calls = 0;
  let clock = Date.now();
  let adapterAfterChange = null;
  let releaseBody = null;

  const rotate = (what, keyVal, orgVal) => {
    if (what === 'key') {
      fs.writeFileSync(keyFile, keyVal);
      gateway.refreshKeys();
    } else if (what === 'header') {
      fs.writeFileSync(orgFile, orgVal);
      gateway.refreshKeys();
    } else if (what === 'replaced') {
      gateway.reloadRouting({ ...gateway.cfg, adapters: { src: { ...gateway.cfg.adapters.src, apiKey: keyVal } } });
    } else if (what === 'removed') {
      gateway.reloadRouting({ ...gateway.cfg, adapters: {} });
    }
    adapterAfterChange = gateway.adapters.get('src') || null;
    if (answer === 200 && seedBreaker) {
      // Seed shared state on the NEW credentials so a stale 200 proves it does NOT clear or close any of it.
      if (adapterAfterChange) {
        adapterAfterChange.loginRefused = { at: clock, status: 401 };
        adapterAfterChange.outOfCredit = { at: clock, status: 402 };
        adapterAfterChange._modelsFailed = { at: clock, err: new Error('new-cred-models-failed') };
      }
      if (what !== 'removed') {
        gateway.breakers.recordFailure('src', { status: 500, ticket: gateway.breakers.check('src').ticket });
      }
    }
  };

  const writeAnswer = (req, res, kind, { holdBody = false } = {}) => {
    const isModels = req.url.endsWith('/models');
    if (kind === 'network') {
      if (holdBody) {
        res.writeHead(200, { 'content-type': isModels ? 'application/json' : 'text/event-stream', ...rlHeaders(11) });
        res.flushHeaders();
        releaseBody = () => req.socket.destroy();
        return;
      }
      return req.socket.destroy();
    }
    if (kind === 200) {
      res.writeHead(200, { 'content-type': isModels ? 'application/json' : 'text/event-stream', ...rlHeaders(11) });
      if (holdBody) {
        res.flushHeaders();
        releaseBody = () => res.end(isModels ? okModels : okSse);
        return;
      }
      return res.end(isModels ? okModels : okSse);
    }
    const headers = { 'content-type': 'application/json', ...rlHeaders(0), ...(kind === 429 ? { 'retry-after': '60' } : {}) };
    res.writeHead(kind, headers);
    if (holdBody) {
      res.flushHeaders();
      releaseBody = () => res.end(errorBody(kind));
      return;
    }
    res.end(errorBody(kind));
  };

  const upUrl = await listen(t, http.createServer((req, res) => {
    req.resume().on('end', () => {
      calls++;
      if (change === 'none') return writeAnswer(req, res, answer);
      if (change === 'during-retry') {
        if (calls === 1) {
          rotate('key', SECOND, 'org-two');
          return res.writeHead(401, { 'content-type': 'application/json' }).end(errorBody(401));
        }
        rotate('key', THIRD, 'org-three');
        return writeAnswer(req, res, answer);
      }
      if (change === 'during-body') {
        writeAnswer(req, res, answer, { holdBody: true });
        return;
      }
      // change is 'key', 'header', or 'replaced'
      if (calls === 1) {
        rotate(change, SECOND, 'org-two');
        return writeAnswer(req, res, answer);
      }
      // For key/header in-flight on 401/402/403/429, _fetchWithKey retries once with new credentials:
      // on the retry, answer 200 (the new credentials work!) so we verify the first stale refusal changed nothing.
      return writeAnswer(req, res, 200);
    });
  }));

  if (change === 'during-body') {
    // Event-ordered body hold: wait until fetch() resolves headers (while credentials are still FIRST),
    // then rotate credentials the moment the body read starts and release the upstream body.
    const realFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = realFetch; });
    globalThis.fetch = async (u, o) => {
      const res = await realFetch(u, o);
      if (String(u).startsWith(upUrl) && releaseBody) {
        const trigger = () => {
          const finish = releaseBody;
          if (!finish) return;
          releaseBody = null;
          rotate('key', SECOND, 'org-two');
          finish();
        };
        const origText = res.text.bind(res);
        const origJson = res.json.bind(res);
        res.text = () => {
          trigger();
          return origText();
        };
        res.json = () => {
          trigger();
          return origJson();
        };
        if (res.body && typeof res.body.pipeThrough === 'function') {
          const origPipe = res.body.pipeThrough.bind(res.body);
          res.body.pipeThrough = (...args) => {
            trigger();
            return origPipe(...args);
          };
        }
        if (res.body && typeof res.body.getReader === 'function') {
          const origGetReader = res.body.getReader.bind(res.body);
          res.body.getReader = (...args) => {
            const reader = origGetReader(...args);
            const origRead = reader.read.bind(reader);
            reader.read = () => {
              trigger();
              return origRead();
            };
            return reader;
          };
        }
      }
      return res;
    };
  }

  const cfg = {
    auth: { enabled: false },
    catalogue: catFile,
    circuitBreaker: { enabled: true, failureThreshold: 1, cooldownMs: 60_000, stopAfter: 1, stopMs: 60_000 },
    adapters: {
      src: {
        kind: 'http',
        wire: 'openai',
        baseUrl: upUrl,
        apiKey: `{file:${keyFile}}`,
        headers: { 'x-org': `{file:${orgFile}}` },
        timeoutRetries: 0,
        ...(handlerMode === 'models' ? {} : { models: ['m'] }),
      },
    },
  };
  gateway = new Gateway(cfg, { log: () => {}, now: () => clock });
  const url = await listen(t, createServer(gateway, cfg, { log: () => {}, now: () => clock }));
  const chat = async (extra = {}) => {
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'src/m', messages: [{ role: 'user', content: 'hi' }], ...extra }),
    });
    return { status: res.status, text: await res.text() };
  };
  const models = async () => gateway.adapters.get('src').models();
  const state = () => {
    const a = gateway.adapters.get('src') || null;
    const b = gateway.breakers.peek('src');
    const snap = gateway.breakers.snapshot().find((x) => x.adapter === 'src') || null;
    const rl = readRateLimits(rlFile).src || null;
    const cat = gateway.catalogue.state.get('src') || null;
    const legLatency = gateway.legLatencySnapshot().legs.find((x) => x.target === 'src/m') || null;
    return {
      adapter: a,
      breakerState: b.state,
      breakerStopped: !!b.stopped,
      breakerFailures: snap?.consecutiveFailures ?? 0,
      loginRefused: a?.loginRefused ?? null,
      outOfCredit: a?.outOfCredit ?? null,
      cooldownUntil: cat?.cooldownUntil ?? 0,
      groupClosedUntil: gateway.catalogue.groupClosedUntil('src'),
      dayTokens: cat?.dayTokens ?? 0,
      rateLimits: rl,
      modelsFailed: a?._modelsFailed ?? null,
      legLatency,
    };
  };
  return { chat, models, state, gateway, getCalls: () => calls, rlFile };
}

test('table: every answer x every credential change leaves NO shared state of the new credentials changed', async (t) => {
  const answers = [200, 401, 402, 403, 429, 500, 'network'];
  const changes = ['key', 'header', 'replaced', 'removed', 'during-retry', 'during-body'];
  const retriedStatuses = new Set([401, 402, 403, 429]);

  for (const answer of answers) {
    for (const change of changes) {
      await t.test(`chat: answer=${answer}, change=${change}`, async (t) => {
        const retriedWithNew = (change === 'key' || change === 'header') && retriedStatuses.has(answer);
        const rig = await tableRig(t, { answer, change, seedBreaker: !retriedWithNew });
        const r = await rig.chat();
        const s = rig.state();
        if (retriedWithNew) {
          // Single retry succeeded with the new credentials: caller got 200 and old refusal left no error state.
          assert.equal(r.status, 200);
          assert.equal(rig.getCalls(), 2);
          assert.equal(s.breakerState, 'closed');
          assert.equal(s.breakerStopped, false);
          assert.equal(s.breakerFailures, 0);
          assert.equal(s.loginRefused, null);
          assert.equal(s.outOfCredit, null);
          assert.equal(s.cooldownUntil, 0);
          assert.equal(s.groupClosedUntil, 0);
          assert.equal(s.dayTokens, 15, 'only the new credentials tokens are counted');
          assert.equal(s.rateLimits?.remaining_requests, 11, 'only the new credentials rate-limit headers are recorded');
          assert.notEqual(s.legLatency, null, 'new credentials answer records leg latency');
        } else if (answer === 200) {
          assert.equal(r.status, 200);
          if (change !== 'removed') {
            assert.equal(s.breakerStopped, true, 'stale 200 must not close/recover new credentials breaker');
            assert.notEqual(s.loginRefused, null, 'stale 200 must not clear new credentials loginRefused');
            assert.notEqual(s.outOfCredit, null, 'stale 200 must not clear new credentials outOfCredit');
            assert.notEqual(s.modelsFailed, null, 'stale 200 must not clear new credentials _modelsFailed');
          }
          assert.equal(s.dayTokens, 0, 'stale 200 must not charge limiter tokens');
          assert.equal(s.legLatency, null, 'stale 200 must not record leg latency');
          if (change !== 'during-body') {
            assert.equal(s.rateLimits, null, 'stale 200 must not write rate-limit notes');
          }
        } else {
          assert.notEqual(r.status, 200, 'stale failure goes to caller as it is');
          assert.equal(s.breakerState, 'closed', 'no breaker failure or open');
          assert.equal(s.breakerStopped, false, 'no breaker stop');
          assert.equal(s.breakerFailures, 0, 'no breaker failure count');
          assert.equal(s.loginRefused, null, 'no loginRefused');
          assert.equal(s.outOfCredit, null, 'no outOfCredit');
          assert.equal(s.cooldownUntil, 0, 'no limiter pause');
          assert.equal(s.groupClosedUntil, 0, 'no catalogue refusal');
          assert.equal(s.dayTokens, 0, 'no limiter tokens');
          assert.equal(s.legLatency, null, 'stale failure must not record leg latency');
          if (!(change === 'during-body' && answer === 'network')) {
            assert.equal(s.rateLimits, null, 'no rate-limit notes');
          }
          assert.equal(s.modelsFailed, null, 'no _modelsFailed');
        }
      });

      // _listModels() throws immediately on non-ok headers without reading an error body, so during-body applies only when a body is read (200 / mid-body network drop).
      if (change === 'during-body' && answer !== 200 && answer !== 'network') continue;
      await t.test(`models: answer=${answer}, change=${change}`, async (t) => {
        const retriedWithNew = (change === 'key' || change === 'header') && retriedStatuses.has(answer);
        const rig = await tableRig(t, { answer, change, handlerMode: 'models', seedBreaker: !retriedWithNew });
        if (retriedWithNew || answer === 200) {
          const list = await rig.models();
          assert.equal(list.length, 1);
          const s = rig.state();
          if (answer === 200) {
            if (change !== 'removed') {
              assert.notEqual(s.modelsFailed, null, 'stale 200 models() must not clear _modelsFailed of new credentials');
            }
          } else {
            assert.equal(s.modelsFailed, null);
            assert.equal(s.loginRefused, null);
          }
        } else {
          await assert.rejects(rig.models());
          const s = rig.state();
          assert.equal(s.modelsFailed, null, 'stale models() failure must not set _modelsFailed');
          assert.equal(s.loginRefused, null, 'stale models() 401 must not set loginRefused');
        }
      });
    }
  }

  // Static-header request with in-flight key or header change (no retry): stale refusal goes to caller and changes nothing.
  for (const answer of [200, 401, 402, 403, 429, 500, 'network']) {
    for (const what of ['key', 'header']) {
      await t.test(`static-headers: answer=${answer}, change=${what}`, async (t) => {
        let adapter;
        let noted429 = 0;
        const upUrl = await listen(t, http.createServer((req, res) => {
          req.resume().on('end', () => {
            if (what === 'key') adapter.takeKey(SECOND, adapter.headers);
            else adapter.takeKey(adapter._apiKey, { 'x-org': 'org-two' });
            if (answer === 'network') return req.socket.destroy();
            if (answer === 200) {
              adapter.loginRefused = { at: 1, status: 401 };
              adapter.outOfCredit = { at: 1, status: 402 };
              return res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
            }
            res.writeHead(answer, { 'content-type': 'application/json', ...(answer === 429 ? { 'retry-after': '60' } : {}) }).end('{}');
          });
        }));
        adapter = new HttpAdapter('a', { wire: 'openai', baseUrl: upUrl, _apiKey: FIRST, headers: { 'x-org': 'org-one' } });
        adapter.limiter = { admit: () => ({ ok: true }), noteUpstream429: () => { noted429++; } };
        const req = () => adapter._meteredFetch(`${upUrl}/x`, { headers: { ...adapter.authHeaders(), ...adapter.headers } });
        if (answer === 'network') {
          await assert.rejects(req);
          assert.equal(adapter.loginRefused, null);
          assert.equal(adapter.outOfCredit, null);
          assert.equal(noted429, 0);
        } else {
          const res = await req();
          assert.equal(res.status, answer);
          if (answer === 200) {
            assert.notEqual(adapter.loginRefused, null, 'stale 200 must not clear loginRefused');
            assert.notEqual(adapter.outOfCredit, null, 'stale 200 must not clear outOfCredit');
          } else {
            assert.equal(adapter.loginRefused, null);
            assert.equal(adapter.outOfCredit, null);
            assert.equal(noted429, 0);
          }
        }
      });
    }
  }

  // Relays (rawChat, rawMessages) and embeddings: stale answer after in-place key rotation during retry changes no shared state.
  for (const [label, route, wire, body] of [
    ['rawChat', '/v1/chat/completions', 'openai', { model: 'src/m', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] }],
    ['rawMessages', '/v1/messages', 'anthropic', { model: 'src/m', max_tokens: 9, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'f', input_schema: { type: 'object' } }] }],
    ['embeddings', '/v1/embeddings', 'openai', { model: 'src/m', input: 'hi' }],
  ]) {
    await t.test(`stale 402 during retry on ${label} changes no shared state`, async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-relay-'));
      const prevRl = process.env.KEYSMITH_RATELIMITS_FILE;
      const rlFile = path.join(dir, 'ratelimits.json');
      process.env.KEYSMITH_RATELIMITS_FILE = rlFile;
      resetRateLimitsCache();
      t.after(() => {
        if (prevRl === undefined) delete process.env.KEYSMITH_RATELIMITS_FILE;
        else process.env.KEYSMITH_RATELIMITS_FILE = prevRl;
        resetRateLimitsCache();
        fs.rmSync(dir, { recursive: true, force: true });
      });
      const keyFile = path.join(dir, 'key');
      const catFile = path.join(dir, 'catalogue.json');
      fs.writeFileSync(keyFile, FIRST);
      fs.writeFileSync(catFile, JSON.stringify({ version: 1, sources: [{ id: 'src', reach: { keysmith: 'src' }, group: 'g', limits: { requestsPerMinute: 100 }, models: [] }] }));
      let gateway;
      let calls = 0;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          calls++;
          if (calls === 1) {
            fs.writeFileSync(keyFile, SECOND);
            gateway.refreshKeys();
            return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"bad key"}}');
          }
          fs.writeFileSync(keyFile, THIRD);
          gateway.refreshKeys();
          res.writeHead(402, { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '0' }).end('{"error":{"message":"You have no inference credits."}}');
        });
      }));
      const cfg = {
        auth: { enabled: false },
        catalogue: catFile,
        circuitBreaker: { enabled: true, failureThreshold: 1, stopAfter: 1 },
        adapters: { src: { kind: 'http', wire, baseUrl: upUrl, apiKey: `{file:${keyFile}}`, models: ['m'] } },
      };
      gateway = new Gateway(cfg, { log: () => {} });
      const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
      const res = await fetch(`${url}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(res.status, 402);
      assert.equal(calls, 2);
      const a = gateway.adapters.get('src');
      assert.equal(a.outOfCredit, null, `${label}: no outOfCredit`);
      assert.equal(gateway.catalogue.groupClosedUntil('src'), 0, `${label}: no catalogue refusal`);
      assert.equal(gateway.breakers.peek('src').state, 'closed', `${label}: no breaker failure`);
      assert.equal(readRateLimits(rlFile).src, undefined, `${label}: no rate-limit note`);
    });
  }
});

test('table: without a credential change, every answer still has its normal shared-state effect', async (t) => {
  for (const answer of [200, 401, 402, 403, 429, 500, 'network']) {
    await t.test(`chat without change: answer=${answer}`, async (t) => {
      const rig = await tableRig(t, { answer, change: 'none' });
      const a = rig.gateway.adapters.get('src');
      if (answer === 200) {
        a.loginRefused = { at: 1, status: 401 };
        a.outOfCredit = { at: 1, status: 402 };
        rig.gateway.breakers.recordFailure('src', { status: 500, ticket: rig.gateway.breakers.check('src').ticket });
        // Advance past pause so the 200 request probes and closes the breaker.
        rig.gateway.breakers.states.get('src').openUntil = 0;
        rig.gateway.breakers.states.get('src').stop.until = 0;
      }
      const r = await rig.chat();
      const s = rig.state();
      if (answer === 200) {
        assert.equal(r.status, 200);
        assert.equal(s.breakerState, 'closed');
        assert.equal(s.breakerStopped, false);
        assert.equal(s.loginRefused, null);
        assert.equal(s.outOfCredit, null);
        assert.equal(s.rateLimits?.remaining_requests, 11);
        assert.equal(s.dayTokens, 15);
        assert.notEqual(s.legLatency, null);
      } else if (answer === 401) {
        assert.equal(r.status, 401);
        assert.notEqual(s.loginRefused, null);
        assert.equal(s.breakerStopped, true);
        assert.equal(s.rateLimits?.remaining_requests, 0);
      } else if (answer === 402) {
        assert.equal(r.status, 402);
        assert.notEqual(s.outOfCredit, null);
        assert.ok(s.groupClosedUntil > 0);
        assert.equal(s.breakerStopped, true);
        assert.equal(s.rateLimits?.remaining_requests, 0);
      } else if (answer === 403) {
        assert.equal(r.status, 403);
        assert.ok(s.groupClosedUntil > 0);
        assert.equal(s.breakerState, 'closed', '403 does not count as breaker failure');
        assert.equal(s.rateLimits?.remaining_requests, 0);
      } else if (answer === 429) {
        assert.equal(r.status, 429);
        assert.ok(s.cooldownUntil > 0);
        assert.ok(s.groupClosedUntil > 0);
        assert.equal(s.breakerStopped, true);
        assert.equal(s.rateLimits?.remaining_requests, 0);
      } else if (answer === 500) {
        assert.equal(r.status, 502);
        assert.equal(s.breakerStopped, true);
        assert.equal(s.rateLimits?.remaining_requests, 0);
      } else if (answer === 'network') {
        assert.equal(r.status, 502);
        assert.equal(s.breakerStopped, true);
      }
    });

    await t.test(`models without change: answer=${answer}`, async (t) => {
      const rig = await tableRig(t, { answer, change: 'none', handlerMode: 'models' });
      const a = rig.gateway.adapters.get('src');
      if (answer === 200) {
        a._modelsFailed = { at: 1, err: new Error('prior') };
        const list = await rig.models();
        assert.equal(list.length, 1);
        assert.equal(a._modelsFailed, null);
      } else {
        await assert.rejects(rig.models());
        assert.notEqual(a._modelsFailed, null, `answer=${answer} records _modelsFailed`);
        if (answer === 401) assert.notEqual(a.loginRefused, null);
      }
    });
  }
});

test('mark at source: wrapped response body marks read errors (text, arrayBuffer, json, stream), keeps metadata/cancel/backpressure/abort, and protects refuseCutRelay', async (t) => {
  for (const mode of ['text', 'arrayBuffer', 'json', 'stream']) {
    await t.test(`body dropped mid-read (${mode}) carries old credentials mark`, async (t) => {
      let drop;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json', 'x-custom': 'kept' });
          res.write('{"partial":');
          drop = () => req.socket.destroy();
        });
      }));
      const adapter = new HttpAdapter('a', { wire: 'openai', baseUrl: upUrl, _apiKey: FIRST, headers: { 'x-org': 'org-one' } });
      const res = await adapter._fetchWithKey(`${upUrl}/v1/data`, { headers: () => ({ ...adapter.authHeaders(), ...adapter.headers }) });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-custom'), 'kept');
      assert.equal(res.url, `${upUrl}/v1/data`);
      adapter.takeKey(SECOND, adapter.headers);
      let caught = null;
      try {
        const reading = mode === 'stream'
          ? (async () => { for await (const _ of res.body) {} })()
          : res[mode]();
        setTimeout(() => drop?.(), 10);
        await reading;
      } catch (e) {
        caught = e;
      }
      assert.notEqual(caught, null, `${mode} must reject on mid-body drop`);
      assert.equal(sameCredentials(adapter, caught), false, `${mode} error must carry old credentials mark`);
    });
  }

  await t.test('cancel propagates upstream, backpressure stays lazy, and abort keeps behavior with mark', async (t) => {
    let upstreamCancelled = false;
    let pulls = 0;
    const adapter = new HttpAdapter('a', { wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', _apiKey: FIRST });
    const makeStream = () => new ReadableStream(
      {
        pull(c) {
          pulls++;
          if (pulls <= 4) c.enqueue(new Uint8Array([pulls]));
          else c.close();
        },
        cancel() {
          upstreamCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const res = await adapter._fetchWithKey('http://127.0.0.1:9/v1/x', { headers: () => adapter.authHeaders() }, {
      send: async () => new Response(makeStream(), { status: 200, statusText: 'OK', headers: { 'x-k': 'v' } }),
    });
    assert.equal(res.statusText, 'OK');
    assert.equal(res.headers.get('x-k'), 'v');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pulls, 0, 'wrapped body must not eagerly pull upstream before consumer reads');
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.deepEqual([...first.value], [1]);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(pulls, 1, 'backpressure must hold upstream to one pulled chunk');
    await reader.cancel('done');
    assert.equal(upstreamCancelled, true, 'cancelling wrapped body must cancel upstream body');

    // Aborted mid-body request still rejects with abort reason and carries credentials mark.
    const upUrl = await listen(t, http.createServer((req, res) => {
      req.resume().on('end', () => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('start');
      });
    }));
    const ac = new AbortController();
    const res2 = await adapter._fetchWithKey(`${upUrl}/hang`, { headers: () => adapter.authHeaders(), signal: ac.signal });
    adapter.takeKey(SECOND, adapter.headers);
    const reading = res2.text();
    setTimeout(() => ac.abort(new Error('stopped mid-body')), 15);
    const err = await reading.then(() => null, (e) => e);
    assert.notEqual(err, null);
    assert.match(err.message, /stopped mid-body/);
    assert.equal(sameCredentials(adapter, err), false, 'mid-body abort error must carry old credentials mark');
  });

  await t.test('non-streaming refuseCutRelay arrayBuffer mid-body drop after takeKey does not trip new breaker', async (t) => {
    let dropBody;
    const upUrl = await listen(t, http.createServer((req, res) => {
      req.resume().on('end', () => {
        if (req.url === '/api/show') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ model_info: { 'llama.context_length': 8192 } }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"id":"x","choices":[{"message":{"content":"half');
        dropBody = () => req.socket.destroy();
      });
    }));
    const cfg = {
      auth: { enabled: false },
      circuitBreaker: { enabled: true, failureThreshold: 1, stopAfter: 1 },
      adapters: {
        ollama: { kind: 'http', wire: 'openai', baseUrl: `${upUrl}/v1`, apiKey: FIRST, models: ['m'], modelCheck: false },
      },
    };
    const gateway = new Gateway(cfg, { log: () => {} });
    const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
    const adapter = gateway.adapters.get('ollama');
    const reqP = fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'ollama/m',
        stream: false,
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
      }),
    });
    while (!dropBody) await new Promise((r) => setTimeout(r, 5));
    adapter.takeKey(SECOND, adapter.headers);
    dropBody();
    const res = await reqP;
    assert.notEqual(res.status, 200);
    assert.equal(gateway.breakers.peek('ollama').state, 'closed', 'mid-body arrayBuffer drop in refuseCutRelay must not trip new credentials breaker');
    assert.equal(!!gateway.breakers.peek('ollama').stopped, false);
  });
});

test('strict mode: KEYSMITH_STRICT_CREDENTIALS=1 throws naming caller on unmarked attempt objects, allows no-attempt calls', async (t) => {
  const prev = process.env.KEYSMITH_STRICT_CREDENTIALS;
  t.after(() => {
    if (prev === undefined) delete process.env.KEYSMITH_STRICT_CREDENTIALS;
    else process.env.KEYSMITH_STRICT_CREDENTIALS = prev;
  });
  const adapter = new HttpAdapter('strict-src', { wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', _apiKey: FIRST });
  function namedCallerCheck() {
    return sameCredentials(adapter, { ok: true });
  }
  process.env.KEYSMITH_STRICT_CREDENTIALS = '1';
  assert.throws(namedCallerCheck, /namedCallerCheck/, 'strict mode must throw and name the caller');
  assert.equal(sameCredentials(adapter), true, 'calls without an attempt stay allowed');
  assert.equal(sameCredentials(adapter, markCredentials({ ok: true }, adapter.credentials)), true, 'marked attempt passes');
  assert.equal(sameCredentials({ id: 'cli' }, { ok: true }), true, 'non-numeric credentials adapter is allowed');
  delete process.env.KEYSMITH_STRICT_CREDENTIALS;
  assert.equal(namedCallerCheck(), true, 'without env var it behaves as before');
});

test('emulated tool call ended early on tool event keeps old credentials mark, emulateRun marks abortError outcome, and takeKey resets _uhpToolsIgnored', async (t) => {
  await t.test('early-stopped emulated tool call does not close new credentials breaker', async (t) => {
    const upUrl = await listen(t, http.createServer((req, res) => {
      req.resume().on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '{"final":"stale-ok"}' })}\n\n`);
        // Keep stream open so emulate.js run.stop() aborts HttpAdapter.complete mid-stream (no `done` event).
      });
    }));
    const cfg = {
      auth: { enabled: false },
      circuitBreaker: { enabled: true, failureThreshold: 1, stopAfter: 1 },
      adapters: {
        u: { kind: 'http', wire: 'uhp', toolMode: 'emulate', baseUrl: `${upUrl}/responses`, apiKey: FIRST, models: ['m'] },
      },
    };
    const gateway = new Gateway(cfg, { log: () => {} });
    // Stop 'u' before the request and let its pause expire so this emulated request is the half-open probe.
    gateway.breakers.recordFailure('u', { status: 500, ticket: gateway.breakers.check('u').ticket });
    gateway.breakers.states.get('u').openUntil = 0;
    gateway.breakers.states.get('u').stop.until = 0;
    const adapter = gateway.adapters.get('u');
    adapter.stopAtToolCall = true;
    const origComplete = adapter.complete.bind(adapter);
    adapter.complete = async function* (opts) {
      for await (const evt of origComplete(opts)) {
        yield evt;
        if (evt.type === 'delta') {
          adapter.takeKey(SECOND, adapter.headers);
          yield { type: 'tool', name: 'bash' };
        }
      }
    };
    const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'u/m',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
      }),
    });
    assert.equal(res.status, 200);
    assert.equal(gateway.breakers.peek('u').stopped, true, 'early-stopped stale emulated answer must not close new credentials breaker');
  });

  await t.test('emulateRun copies credentials mark onto abortError outcome and takeKey clears _uhpToolsIgnored', async (t) => {
    const upUrl = await listen(t, http.createServer((req, res) => {
      req.resume().on('end', () => {
        res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":{"message":"boom"}}');
      });
    }));
    const adapter = new HttpAdapter('u', { wire: 'uhp', toolMode: 'auto', baseUrl: `${upUrl}/responses`, _apiKey: FIRST, models: ['m'] });
    adapter._uhpToolsIgnored = true;
    const run = adapter.emulateRun({ text: 'hi', model: 'm' });
    for await (const _ of run.events) {}
    const outcome = await run.done;
    assert.ok(outcome.abortError);
    adapter.takeKey(SECOND, adapter.headers);
    assert.equal(adapter._uhpToolsIgnored, false, 'takeKey must clear _uhpToolsIgnored');
    assert.equal(sameCredentials(adapter, outcome), false, 'emulateRun abortError outcome must carry attempt credentials mark');
  });
});

test('single in-flight request picks up key or header file changed on disk on 401/402/403/429 with at most one retry and no renewer', async (t) => {
  for (const status of [401, 402, 403, 429]) {
    for (const what of ['key', 'header']) {
      await t.test(`disk change during single request: status=${status}, what=${what}`, async (t) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-disk1-'));
        const prevRl = process.env.KEYSMITH_RATELIMITS_FILE;
        const rlFile = path.join(dir, 'ratelimits.json');
        process.env.KEYSMITH_RATELIMITS_FILE = rlFile;
        resetRateLimitsCache();
        t.after(() => {
          if (prevRl === undefined) delete process.env.KEYSMITH_RATELIMITS_FILE;
          else process.env.KEYSMITH_RATELIMITS_FILE = prevRl;
          resetRateLimitsCache();
          fs.rmSync(dir, { recursive: true, force: true });
        });
        const keyFile = path.join(dir, 'key');
        const orgFile = path.join(dir, 'org');
        const catFile = path.join(dir, 'catalogue.json');
        fs.writeFileSync(keyFile, FIRST);
        fs.writeFileSync(orgFile, 'org-one');
        fs.writeFileSync(catFile, JSON.stringify({
          version: 1,
          sources: [{ id: 'src', reach: { keysmith: 'src' }, group: 'g', limits: { requestsPerMinute: 100 }, models: [] }],
        }));
        const seen = [];
        let renewRuns = 0;
        const upUrl = await listen(t, http.createServer((req, res) => {
          req.resume().on('end', () => {
            seen.push([req.headers.authorization, req.headers['x-org']]);
            if (seen.length === 1) {
              // Change file on disk ONLY — no concurrent request calls gateway.refreshKeys()!
              if (what === 'key') fs.writeFileSync(keyFile, SECOND);
              else fs.writeFileSync(orgFile, 'org-two');
              return res.writeHead(status, {
                'content-type': 'application/json',
                'x-ratelimit-remaining-requests': '0',
                ...(status === 429 ? { 'retry-after': '60' } : {}),
              }).end('{"error":{"message":"You exceeded your current quota / credit"}}');
            }
            res.writeHead(200, { 'content-type': 'text/event-stream', 'x-ratelimit-remaining-requests': '88' });
            res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
          });
        }));
        const cfg = {
          auth: { enabled: false },
          catalogue: catFile,
          circuitBreaker: { enabled: true, failureThreshold: 1, stopAfter: 1 },
          adapters: {
            src: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: `{file:${keyFile}}`, headers: { 'x-org': `{file:${orgFile}}` }, models: ['m'] },
          },
        };
        const gateway = new Gateway(cfg, { log: () => {} });
        const adapter = gateway.adapters.get('src');
        const origRenew = adapter.renewKey;
        adapter.renewKey = async (...args) => {
          renewRuns++;
          return origRenew(...args);
        };
        const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
        const res = await fetch(`${url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'src/m', messages: [{ role: 'user', content: 'hi' }] }),
        });
        assert.equal(res.status, 200);
        assert.equal(renewRuns, 0, 'external renewer must not run when disk file already changed');
        assert.deepEqual(seen, [
          [`Bearer ${FIRST}`, 'org-one'],
          what === 'key' ? [`Bearer ${SECOND}`, 'org-one'] : [`Bearer ${FIRST}`, 'org-two'],
        ]);
        assert.equal(adapter.loginRefused, null);
        assert.equal(adapter.outOfCredit, null);
        assert.equal(gateway.breakers.peek('src').state, 'closed');
        assert.equal(gateway.catalogue.groupClosedUntil('src'), 0);
        assert.equal(gateway.catalogue.state.get('src')?.cooldownUntil ?? 0, 0);
        assert.equal(readRateLimits(rlFile).src?.remaining_requests, 88);
      });
    }
  }

  await t.test('401 with key only in header file retries once on disk change and never retries twice', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-hdr-only-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const authFile = path.join(dir, 'auth');
    fs.writeFileSync(authFile, `Bearer ${FIRST}`);
    const seen = [];
    const upUrl = await listen(t, http.createServer((req, res) => {
      req.resume().on('end', () => {
        seen.push(req.headers.authorization);
        if (seen.length === 1) fs.writeFileSync(authFile, `Bearer ${SECOND}`);
        else if (seen.length === 2) fs.writeFileSync(authFile, `Bearer ${THIRD}`);
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"bad"}}');
      });
    }));
    const cfg = {
      auth: { enabled: false },
      adapters: {
        src: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: false, headers: { authorization: `{file:${authFile}}` }, models: ['m'] },
      },
    };
    const gateway = new Gateway(cfg, { log: () => {} });
    const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
    const res = await fetch(`${url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'src/m', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(res.status, 401);
    assert.deepEqual(seen, [`Bearer ${FIRST}`, `Bearer ${SECOND}`], 'at most one retry when disk file changes again');
  });
});

test('classifier usage: stale-credentials classifier answer charges no limiter tokens; fresh one still charges', async (t) => {
  for (const rotate of [true, false]) {
    await t.test(rotate ? 'rotated in flight -> 0 tokens charged' : 'no rotation -> tokens charged', async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-clf-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const keyFile = path.join(dir, 'key');
      const catFile = path.join(dir, 'catalogue.json');
      fs.writeFileSync(keyFile, FIRST);
      fs.writeFileSync(catFile, JSON.stringify({
        version: 1,
        sources: [{ id: 'clf', reach: { keysmith: 'clf' }, limits: { tokensPerDay: 100_000 }, models: [] }],
      }));
      let gateway;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          if (rotate && req.headers.authorization === `Bearer ${FIRST}`) {
            fs.writeFileSync(keyFile, SECOND);
            gateway.refreshKeys();
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'simple' }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } })}\n\ndata: [DONE]\n\n`);
        });
      }));
      const workerUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
        });
      }));
      const cfg = {
        auth: { enabled: false },
        catalogue: catFile,
        adapters: {
          clf: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: `{file:${keyFile}}`, models: ['c'] },
          work: { kind: 'http', wire: 'openai', baseUrl: workerUrl, apiKey: FIRST, models: ['w'] },
        },
        virtualModels: {
          auto: {
            classifier: 'clf/c',
            tiers: { simple: ['work/w'], medium: ['work/w'], complex: ['work/w'] },
          },
        },
      };
      gateway = new Gateway(cfg, { log: () => {} });
      const res = await gateway.collect({ model: 'auto', messages: [{ role: 'user', content: 'hello world' }] });
      assert.equal(res.text, 'done');
      await gateway.settleClassifierCalls();
      const st = gateway.catalogue.state.get('clf');
      assert.equal(st?.dayTokens ?? 0, rotate ? 0 : 50);
    });
  }
});

test('leg latency: stale stream answer, stream error event, and relay answer record nothing in legLatency', async (t) => {
  for (const kind of ['stream-200', 'stream-error', 'relay-200']) {
    await t.test(kind, async (t) => {
      let gateway;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          const adapter = gateway.adapters.get('src');
          adapter.takeKey(SECOND, adapter.headers);
          if (kind === 'stream-error') {
            res.writeHead(200, { 'content-type': 'text/event-stream' });
            return res.end(`data: ${JSON.stringify({ error: { message: 'rate limit', code: 429 } })}\n\n`);
          }
          if (kind === 'relay-200') {
            res.writeHead(200, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ id: 'c1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
          }
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
        });
      }));
      const cfg = {
        auth: { enabled: false },
        adapters: { src: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: FIRST, models: ['m'] } },
      };
      gateway = new Gateway(cfg, { log: () => {} });
      const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
      await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'src/m',
          messages: [{ role: 'user', content: 'hi' }],
          ...(kind === 'relay-200' ? { tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] } : {}),
        }),
      });
      assert.deepEqual(gateway.legLatencySnapshot().legs, [], `${kind}: stale answer must not record leg latency`);
    });
  }
});

test('embeddings: mid-body drop/timeout after takeKey and removed/replaced adapter leave shared state untouched', async (t) => {
  for (const mode of ['drop', 'timeout']) {
    await t.test(`embeddings mid-body ${mode} after takeKey does not re-stop or trip new credentials probe`, async (t) => {
      let drop;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '0' });
          res.write('{"data":[{"embedding":[');
          drop = () => req.socket.destroy();
        });
      }));
      const cfg = {
        auth: { enabled: false },
        circuitBreaker: { enabled: true, failureThreshold: 1, cooldownMs: 60_000, stopAfter: 1, stopMs: 60_000 },
        adapters: {
          emb: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: FIRST, models: ['e'], timeoutMs: mode === 'timeout' ? 80 : 5_000 },
        },
      };
      let clock = Date.now();
      const gateway = new Gateway(cfg, { log: () => {}, now: () => clock });
      // Stop the adapter, advance past pause so this embeddings request becomes a probe.
      gateway.breakers.recordFailure('emb', { status: 500, ticket: gateway.breakers.check('emb').ticket });
      clock += 61_000;
      const url = await listen(t, createServer(gateway, cfg, { log: () => {}, now: () => clock }));
      const adapter = gateway.adapters.get('emb');
      const reqP = fetch(`${url}/v1/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'emb/e', input: 'hi' }),
      });
      while (!drop) await new Promise((r) => setTimeout(r, 5));
      // Rotate key while body is being read: a stale mid-body failure must only release the probe,
      // never call recordFailure and re-stop/block the new credentials for another stopMs.
      adapter.takeKey(SECOND, adapter.headers);
      if (mode === 'drop') drop();
      const res = await reqP;
      assert.notEqual(res.status, 200);
      assert.equal(gateway.breakers.peek('emb').blocked, false, `embeddings mid-body ${mode} must not re-stop new credentials`);
    });
  }

  await t.test('embeddings after adapter removed or replaced changes no rate limits, catalogue, or breaker', async (t) => {
    for (const action of ['removed', 'replaced']) {
      await t.test(action, async (t) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-emb-'));
        const prevRl = process.env.KEYSMITH_RATELIMITS_FILE;
        const rlFile = path.join(dir, 'ratelimits.json');
        process.env.KEYSMITH_RATELIMITS_FILE = rlFile;
        resetRateLimitsCache();
        t.after(() => {
          if (prevRl === undefined) delete process.env.KEYSMITH_RATELIMITS_FILE;
          else process.env.KEYSMITH_RATELIMITS_FILE = prevRl;
          resetRateLimitsCache();
          fs.rmSync(dir, { recursive: true, force: true });
        });
        const catFile = path.join(dir, 'catalogue.json');
        fs.writeFileSync(catFile, JSON.stringify({
          version: 1,
          sources: [{ id: 'emb', reach: { keysmith: 'emb' }, group: 'g', limits: { requestsPerMinute: 100 }, models: [] }],
        }));
        let gateway;
        const upUrl = await listen(t, http.createServer((req, res) => {
          req.resume().on('end', () => {
            if (action === 'removed') gateway.reloadRouting({ ...gateway.cfg, adapters: {} });
            else gateway.reloadRouting({ ...gateway.cfg, adapters: { emb: { ...gateway.cfg.adapters.emb, apiKey: SECOND } } });
            res.writeHead(200, { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '2' });
            res.end(JSON.stringify({ data: [{ embedding: [0.1] }], usage: { prompt_tokens: 25, total_tokens: 25 } }));
          });
        }));
        const cfg = {
          auth: { enabled: false },
          catalogue: catFile,
          adapters: { emb: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: FIRST, models: ['e'] } },
        };
        gateway = new Gateway(cfg, { log: () => {} });
        const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
        const res = await fetch(`${url}/v1/embeddings`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'emb/e', input: 'hi' }),
        });
        assert.equal(res.status, 200);
        assert.equal(readRateLimits(rlFile).emb, undefined, `${action}: stale embeddings must not write rate limits`);
        assert.equal(gateway.catalogue.state.get('emb')?.dayTokens ?? 0, 0, `${action}: stale embeddings must not charge limiter tokens`);
      });
    }
  });
});

test('adapter removed on reload counts as left and adding the same id again starts clean', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-rem-'));
  const prevRl = process.env.KEYSMITH_RATELIMITS_FILE;
  const rlFile = path.join(dir, 'ratelimits.json');
  process.env.KEYSMITH_RATELIMITS_FILE = rlFile;
  resetRateLimitsCache();
  t.after(() => {
    if (prevRl === undefined) delete process.env.KEYSMITH_RATELIMITS_FILE;
    else process.env.KEYSMITH_RATELIMITS_FILE = prevRl;
    resetRateLimitsCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const catFile = path.join(dir, 'catalogue.json');
  fs.writeFileSync(catFile, JSON.stringify({
    version: 1,
    sources: [{ id: 'src', reach: { keysmith: 'src' }, group: 'g', limits: { requestsPerMinute: 100 }, models: [] }],
  }));

  let releaseLate;
  let mode = 'normal';
  const upUrl = await listen(t, http.createServer((req, res) => {
    req.resume().on('end', () => {
      if (mode === 'hold-fail') {
        releaseLate = () => {
          res.writeHead(402, { 'content-type': 'application/json', 'x-ratelimit-remaining-requests': '0' });
          res.end('{"error":{"message":"You have no inference credits."}}');
        };
        return;
      }
      if (mode === 'fail-dirty') {
        res.writeHead(402, { 'content-type': 'application/json' });
        return res.end('{"error":{"message":"You have no inference credits."}}');
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  }));
  const entry = { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: FIRST, models: ['m'] };
  const cfg = {
    auth: { enabled: false },
    catalogue: catFile,
    circuitBreaker: { enabled: true, failureThreshold: 1, cooldownMs: 60_000, stopAfter: 1, stopMs: 60_000 },
    adapters: { src: entry },
  };
  const gateway = new Gateway(cfg, { log: () => {} });
  const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
  const chat = () => fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'src/m', messages: [{ role: 'user', content: 'hi' }] }),
  });

  // 1. Seed dirty state (stopped breaker, closed catalogue group, leg latency failure), remove, and re-add: starts clean.
  mode = 'fail-dirty';
  assert.equal((await chat()).status, 402);
  assert.equal(gateway.breakers.peek('src').stopped, true);
  assert.ok(gateway.catalogue.groupClosedUntil('src') > 0);
  assert.equal(gateway.legLatencySnapshot().legs.length, 1);

  const firstAdapter = gateway.adapters.get('src');
  gateway.reloadRouting({ ...gateway.cfg, adapters: {} });
  assert.equal(firstAdapter.accountLeft(), true, 'removed adapter must count as left');

  // Re-add the same id (even with the same key): must start clean!
  gateway.reloadRouting({ ...gateway.cfg, adapters: { src: entry } });
  assert.equal(firstAdapter.accountLeft(), true, 'removed adapter stays left even after same id is re-added with same key');
  assert.equal(gateway.breakers.peek('src').state, 'closed', 're-added adapter starts with closed breaker');
  assert.equal(!!gateway.breakers.peek('src').stopped, false, 're-added adapter starts not stopped');
  assert.equal(gateway.catalogue.groupClosedUntil('src'), 0, 're-added adapter starts with open catalogue group');
  assert.equal(gateway.catalogue.state.get('src')?.cooldownUntil ?? 0, 0, 're-added adapter starts without cooldown');
  assert.deepEqual(gateway.legLatencySnapshot().legs, [], 're-added adapter starts with clean legLatency');

  // 2. Late 402 from a removed adapter arriving AFTER the same id was added back changes NOTHING on the new adapter.
  const secondAdapter = gateway.adapters.get('src');
  mode = 'hold-fail';
  const inflight = chat();
  while (!releaseLate) await new Promise((r) => setTimeout(r, 5));
  gateway.reloadRouting({ ...gateway.cfg, adapters: {} });
  assert.equal(secondAdapter.accountLeft(), true);
  gateway.reloadRouting({ ...gateway.cfg, adapters: { src: entry } });
  releaseLate();
  assert.equal((await inflight).status, 402);
  assert.equal(gateway.breakers.peek('src').state, 'closed');
  assert.equal(!!gateway.breakers.peek('src').stopped, false);
  assert.equal(gateway.catalogue.groupClosedUntil('src'), 0);
  assert.equal(readRateLimits(rlFile).src, undefined);
  assert.deepEqual(gateway.legLatencySnapshot().legs, []);

  // The re-added adapter serves requests normally.
  mode = 'normal';
  assert.equal((await chat()).status, 200);
});

test('a tool request passed through: an answer to the old key counts no tokens for the new one, a fresh one does', async (t) => {
  for (const stale of [true, false]) {
    await t.test(stale ? 'stale' : 'fresh', async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-live-relay-'));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const catFile = path.join(dir, 'catalogue.json');
      fs.writeFileSync(catFile, JSON.stringify({
        version: 1,
        sources: [{ id: 'src', reach: { keysmith: 'src' }, group: 'g', limits: { tokensPerDay: 100_000 }, models: [] }],
      }));
      let gateway;
      const upUrl = await listen(t, http.createServer((req, res) => {
        req.resume().on('end', () => {
          if (stale) gateway.adapters.get('src').takeKey(SECOND, gateway.adapters.get('src').headers);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }));
        });
      }));
      const cfg = {
        auth: { enabled: false },
        catalogue: catFile,
        adapters: { src: { kind: 'http', wire: 'openai', baseUrl: upUrl, apiKey: FIRST, models: ['m'] } },
      };
      gateway = new Gateway(cfg, { log: () => {} });
      const url = await listen(t, createServer(gateway, cfg, { log: () => {} }));
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'src/m', messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-keysmith-mode'), 'passthrough');
      await res.text();
      assert.equal(gateway.catalogue.state.get('src')?.dayTokens ?? 0, stale ? 0 : 25);
    });
  }
});

test('a leg that follows another one takes over its place whole', () => {
  const meta = {};
  const a = { id: 'a' };
  const b = { id: 'b' };
  const attempt = {};
  noteLeg(meta, { type: 'leg', leg: { adapter: 'a' }, [LEG_SOURCE]: { adapter: a, attempt } });
  assert.deepEqual([meta.adapter, meta.attempt], [a, attempt]);
  noteLeg(meta, { type: 'leg', leg: { adapter: 'b' }, [LEG_SOURCE]: { adapter: b, attempt: null } });
  assert.deepEqual([meta.adapter, meta.attempt], [b, null]);
  noteLeg(meta, { type: 'leg', leg: { adapter: 'c' } });
  assert.deepEqual([meta.adapter, meta.attempt], [null, null]);
});
