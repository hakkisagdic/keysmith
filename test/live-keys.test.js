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
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { sourcesJson, statusJson } from '../src/ui/screens-read.js';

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
      if (isList && up.list === 'hang') return req.socket.destroy();
      if (isList && up.list === 'down') return res.writeHead(503).end('{}');
      const refused = req.headers.authorization !== `Bearer ${up.accepts}`;
      if (refused) up.onRefusal?.();
      if (refused) return res.writeHead(401).end('{"error":{"message":"invalid token"}}');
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

test('a config entry that names another key file is taken when that file comes; the instance in use follows its own until then', async (t) => {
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
  assert.equal(old._apiKey, SECOND);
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

test('a refused config entry without a key file does not stop the watch on the file in use', async (t) => {
  const { gateway, write } = await fixture(t);
  gateway.reloadRouting({ ...gateway.cfg, adapters: { traycer: { ...gateway.cfg.adapters.traycer, apiKey: '{env:KS_LIVE_KEYS_NOT_SET}' } } });
  write(SECOND);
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
  const asked = adapter._meteredFetch(adapter.route('/x'), { method: 'POST', headers: adapter.authHeaders(), signal: gone.signal }, { sent });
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

  // The address in use, with a field that is still refused: its key is taken. So is it once the entry is whole.
  save({ ...entry, streamUsage: 'yes' });
  up.accepts = SECOND;
  write(SECOND);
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
