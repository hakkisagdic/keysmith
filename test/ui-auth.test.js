import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startPanel } from './ui-helpers.js';
import { parseKeys } from '../src/keys.js';

const ADMIN = 'ks_admin_test_key_0001';
const PLAIN = 'ks_plain_test_key_0002';
const keys = [{ key: ADMIN, label: 'yonetici', admin: true }, { key: PLAIN, label: 'siradan' }];

test('K1: /ui/api/sources without login is 401', async (t) => {
  const p = await startPanel(t, { keys });
  assert.equal((await p.req('GET', '/ui/api/sources')).status, 401);
  assert.equal((await p.req('GET', '/ui/api/status')).status, 401);
});

test('K2: a foreign Host is 403, tunnel headers are 404', async (t) => {
  const p = await startPanel(t, { keys });
  assert.equal((await p.req('GET', '/ui/api/sources', { headers: { host: 'evil.example' } })).status, 403);
  assert.equal((await p.req('GET', '/ui/api/sources', { headers: { host: 'localhost.evil.example' } })).status, 403);
  for (const h of ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for']) {
    assert.equal((await p.req('GET', '/ui/api/sources', { headers: { [h]: '1.2.3.4' } })).status, 404, h);
  }
  for (const host of ['localhost', 'localhost:8787', '[::1]:8787', '127.0.0.1']) {
    assert.equal((await p.req('GET', '/ui/api/sources', { headers: { host } })).status, 401, host);
  }
});

test('K3: a non-admin key is refused at login (403), an admin key gets the cookie', async (t) => {
  const p = await startPanel(t, { keys });
  const plain = await p.login(PLAIN);
  assert.equal(plain.res.status, 403);
  assert.equal(plain.cookie, null);
  assert.equal((await p.login('ks_wrong')).res.status, 401);
  const ok = await p.login(ADMIN);
  assert.equal(ok.res.status, 303);
  const flags = ok.res.headers['set-cookie'][0];
  assert.match(flags, /^keysmith_ui=/);
  assert.match(flags, /HttpOnly/);
  assert.match(flags, /SameSite=Strict/);
  assert.match(flags, /Path=\/ui(;|$)/);
  assert.match(flags, /Max-Age=1800/);
  const shell = await p.req('GET', '/ui', { headers: { cookie: ok.cookie } });
  assert.equal(shell.status, 200);
  assert.match(shell.headers['content-security-policy'], /default-src 'self'/);
  assert.equal((await p.req('GET', '/ui/api/sources', { headers: { cookie: ok.cookie } })).status, 200);
});

test('login from a foreign Origin is 403', async (t) => {
  const p = await startPanel(t, { keys });
  const res = await p.req('POST', '/ui/login', { headers: { origin: 'http://evil.example', 'content-type': 'application/x-www-form-urlencoded' }, body: `api_key=${ADMIN}` });
  assert.equal(res.status, 403);
  assert.equal(res.headers['set-cookie'], undefined);
});

test('K4: a POST with a foreign Origin or without the CSRF token is 403', async (t) => {
  const p = await startPanel(t, { keys });
  const { cookie } = await p.login(ADMIN);
  const { csrf } = (await p.req('GET', '/ui/api/session', { headers: { cookie } })).json();
  assert.ok(csrf);
  const post = (headers) => p.req('POST', '/ui/api/logout', { headers: { cookie, ...headers } });
  assert.equal((await post({ origin: 'http://evil.example', 'x-csrf-token': csrf })).status, 403);
  assert.equal((await post({ 'x-csrf-token': csrf })).status, 403, 'no Origin');
  assert.equal((await post({ origin: p.origin })).status, 403, 'no token');
  assert.equal((await post({ origin: p.origin, 'x-csrf-token': 'wrong' })).status, 403);
  assert.equal((await p.req('GET', '/ui/api/status', { headers: { cookie } })).status, 200, 'still logged in');
  assert.equal((await post({ origin: p.origin, 'x-csrf-token': csrf })).status, 200);
  assert.equal((await p.req('GET', '/ui/api/status', { headers: { cookie } })).status, 401, 'session gone after logout');
});

test('the admin flag must be a boolean and a duplicate key cannot disagree on it', () => {
  const bad = parseKeys([{ key: 'ks_a', admin: 'yes' }]);
  assert.match(bad.issues[0], /"admin" must be a boolean/);
  const dup = parseKeys([{ key: 'ks_a', admin: true }, { key: 'ks_a' }]);
  assert.match(dup.issues.at(-1), /different admin flags/);
  assert.equal(dup.entries.every((e) => !e.admin), true);
  assert.equal(parseKeys([{ key: 'ks_a', admin: true }]).entries[0].admin, true);
});
