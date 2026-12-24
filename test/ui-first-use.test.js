/** The first visit to the panel: who can sign in, what a screen shows when the gateway is gone, and a key that is there. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './run-cli.js';
import { openPage } from './ui-dom.js';
import { startPanel } from './ui-helpers.js';

const ADMIN = 'ks_panel_first_admin_001';
const MEMBER = 'ks_panel_first_member_001';

test('`keysmith ui` says when no key can sign in, and how to make one', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ui-first-'));
  const stub = http.createServer((req, res) => res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}'));
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => {
    stub.close();
    return fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {});
  });
  const file = path.join(dir, 'config.json');
  const env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: file, KEYSMITH_DATA: dir };
  const { port } = stub.address();
  const url = `http://127.0.0.1:${port}/ui`;
  fs.writeFileSync(path.join(dir, 'keysmith.pid'), JSON.stringify({ pid: process.pid, port, at: new Date().toISOString() }), { mode: 0o600 });
  const ui = async (auth, ...args) => {
    fs.writeFileSync(file, JSON.stringify({ port, auth, adapters: {} }), { mode: 0o600 });
    const r = await runCli(['ui', ...args], { env });
    assert.equal(r.status, 0, r.stderr);
    return [r.stdout.trim(), r.stderr];
  };
  for (const keys of [[MEMBER], [MEMBER, { key: ADMIN, admin: true, disabled: true }], [MEMBER, { key: ADMIN, admin: true, expires: '2020-01-01' }]]) {
    const [out, err] = await ui({ enabled: true, keys });
    assert.equal(out, url, 'stdout stays the URL alone');
    assert.match(err, /keysmith key add panel --admin --reveal/);
  }
  assert.match((await ui({ enabled: false, keys: [] }))[1], /auth is off/);
  assert.deepEqual(await ui({ enabled: true, keys: [MEMBER, { key: ADMIN, admin: true }] }), [url, '']);
  assert.equal((await ui({ enabled: true, keys: [MEMBER] }, '--json'))[1], '');
});

const setup = (t, adapters = {}) => startPanel(t, { keys: [{ key: ADMIN, admin: true }, MEMBER], adapters });

test('a key that is not an admin key is told the command that makes one', async (t) => {
  const panel = await setup(t);
  const { res } = await panel.login(MEMBER);
  assert.equal(res.status, 403);
  assert.match(res.text, /keysmith key add panel --admin --reveal/);
});

test('a screen that cannot be loaded says so, and comes back when the gateway does', async (t) => {
  const panel = await setup(t);
  const { cookie } = await panel.login(ADMIN);
  let down = false;
  const page = await openPage({ ...panel, req: (...a) => (down ? Promise.reject(new Error('fetch failed')) : panel.req(...a)) }, cookie);
  await page.open('sources');
  down = true;
  for (const view of ['status', 'sources', 'routes', 'keys', 'usage', 'log']) {
    await page.open(view);
    assert.match(page.main.textContent, /Ekran yüklenemedi/, view);
  }
  down = false;
  await page.open('status');
  assert.doesNotMatch(page.main.textContent, /yüklenemedi/);
  assert.match(page.main.textContent, /Çalışma süresi/);
});

test('a gateway that goes away right after the page was served: the page says so, and a tab works again once it is back', async (t) => {
  const panel = await setup(t);
  for (const broken of [() => Promise.reject(new Error('fetch failed')), async () => ({ status: 503, json: () => ({ error: 'busy' }) })]) {
    const { cookie } = await panel.login(ADMIN);
    let down = true;
    const sent = [];
    const page = await openPage({ ...panel, req: (method, url, o) => {
      sent.push([url, o.headers['x-csrf-token']]);
      return down && url !== '/ui' ? broken() : panel.req(method, url, o);
    } }, cookie);
    assert.match(page.main.textContent, /Ekran yüklenemedi/);
    down = false;
    await page.open('status');
    assert.match(page.main.textContent, /Çalışma süresi/);
    page.logout.click();
    await page.settle();
    assert.ok(sent.at(-1)[0] === '/ui/api/logout' && sent.at(-1)[1], 'what it posts carries the token');
  }
});

test('one session question at a time, and a sign-out pressed before it is answered goes out with the token', async (t) => {
  const panel = await setup(t);
  const { cookie } = await panel.login(ADMIN);
  const asked = [];
  let answer;
  const held = new Promise((r) => { answer = r; });
  const page = await openPage({ ...panel, req: async (method, url, o) => {
    asked.push([url, o.headers['x-csrf-token']]);
    if (url === '/ui/api/session') await held;
    return panel.req(method, url, o);
  } }, cookie, { wait: false });
  page.click('keys');
  page.logout.click();
  assert.deepEqual(asked.map(([url]) => url), ['/ui', '/ui/api/session']);
  answer();
  await page.settle();
  assert.equal(asked.filter(([url]) => url === '/ui/api/session').length, 1);
  assert.ok(asked.find(([url]) => url === '/ui/api/logout')?.[1], 'signed out, with the token');
});

test('a source with a key whose name is not shown does not look keyless, and the key stays hidden', async (t) => {
  const at = (apiKey) => ({ kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey, models: ['m'] });
  const panel = await setup(t, { literal: at('literal-provider-value'), named: at('{env:SOME_KEY}'), open: at(false) });
  const { cookie } = await panel.login(ADMIN);
  const page = await openPage(panel, cookie);
  await page.open('sources');
  const cell = (id) => page.main.all('tr').find((r) => r.children[0].textContent.startsWith(id)).children[6].textContent;
  assert.deepEqual([cell('literal'), cell('named'), cell('open')], ['var, adı yok', 'SOME_KEY', '—']);
  assert.doesNotMatch((await panel.req('GET', '/ui/api/sources', { headers: { cookie } })).text, /literal-provider-value/);
});
