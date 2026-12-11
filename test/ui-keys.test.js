import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPanel } from './ui-helpers.js';
import { loadConfig, saveConfig } from '../src/config.js';
import { revokeKey } from '../src/key-admin.js';

const ADMIN = 'ks_admin_test_key_0001';
const ADMIN2 = 'ks_admin_test_key_0002';
const base = () => ({
  adapters: { 'claude-api': {}, agy: {} },
  aliases: {},
  auth: { enabled: true, keys: [{ key: ADMIN, label: 'yonetici', admin: true }, { key: 'ks_plain_test_key_0003', label: 'siradan' }] },
});

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-uikeys-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

async function panel(t, doc = base()) {
  const dir = tmpDir(t);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(doc, null, 2), { mode: 0o600 });
  const p = await startPanel(t, { keys: doc.auth.keys, adapters: doc.adapters, aliases: doc.aliases, configFile: file });
  const { cookie } = await p.login(ADMIN);
  const csrf = (await p.req('GET', '/ui/api/session', { headers: { cookie } })).json().csrf;
  const post = (route, body, { headers = {}, raw } = {}) => p.req('POST', route, {
    headers: { cookie, 'x-csrf-token': csrf, origin: p.origin, 'content-type': 'application/json', ...headers },
    body: raw ?? JSON.stringify(body),
  });
  const list = async () => (await p.req('GET', '/ui/api/keys', { headers: { cookie } })).json();
  const gw = (key, method = 'GET', route = '/v1/models') => p.req(method, route, { headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : null });
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { ...p, dir, file, cookie, csrf, post, list, gw, disk };
}

test('K1: a new key shows its value once, only fp afterwards, and the file never holds it', async (t) => {
  const p = await panel(t);
  const r = await p.post('/ui/api/keys', { label: 'deneme' });
  assert.equal(r.status, 200);
  assert.match(r.headers['cache-control'], /no-store/);
  const made = r.json();
  assert.match(made.secret, /^ks_/);
  assert.match(made.fp, /^[0-9a-f]{8}$/);
  const row = (await p.list()).keys.find((k) => k.fp === made.fp);
  assert.equal(row.label, 'deneme');
  assert.equal(row.hashed, true);
  const text = fs.readFileSync(p.file, 'utf8');
  assert.equal(text.split(made.secret).length - 1, 0);
  assert.ok(p.disk().auth.keys.some((k) => k.keyHash && k.label === 'deneme' && !k.key));
  assert.ok(fs.readdirSync(p.dir).some((f) => f.includes('.bak-')), 'a backup was taken');
});

test('K2: the new key opens /v1/models, and stops at once after a panel revoke (no restart)', async (t) => {
  const p = await panel(t);
  const made = (await p.post('/ui/api/keys', { label: 'deneme' })).json();
  assert.equal((await p.gw(made.secret)).status, 200);
  const rv = await p.post('/ui/api/keys/revoke', { fp: made.fp, confirm: true, confirmFp: `fp:${made.fp}` });
  assert.equal(rv.status, 200);
  assert.equal((await p.gw(made.secret)).status, 401);
});

test('K3: perMinute 2 refuses the third request in the minute with 429', async (t) => {
  const p = await panel(t);
  const made = (await p.post('/ui/api/keys', { label: 'dakika', perMinute: 2 })).json();
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await p.gw(made.secret, 'POST', '/v1/chat/completions')).status);
  assert.notEqual(codes[0], 429);
  assert.notEqual(codes[1], 429);
  assert.equal(codes[2], 429);
});

test('K4: a panel revoke and `key revoke` leave an identical auth.keys', async (t) => {
  const doc = base();
  doc.auth.keys.push({ keyHash: 'a'.repeat(64), label: 'hedef' });
  const p = await panel(t, doc);
  const cliFile = path.join(tmpDir(t), 'config.json');
  fs.writeFileSync(cliFile, JSON.stringify(doc, null, 2), { mode: 0o600 });
  const fp = 'aaaaaaaa';
  assert.equal((await p.post('/ui/api/keys/revoke', { fp, confirm: true, confirmFp: fp })).status, 200);
  // What src/cli.js does for `keysmith key revoke fp:…` (without signalling a gateway).
  const cfg = loadConfig({ path: cliFile, mint: false });
  saveConfig(revokeKey(cfg, fp).doc);
  assert.deepEqual(p.disk().auth.keys, JSON.parse(fs.readFileSync(cliFile, 'utf8')).auth.keys);
  assert.equal(p.disk().auth.keys.length, 2);
});

test('K4b: revoke needs the checkbox and the retyped fingerprint', async (t) => {
  const p = await panel(t);
  const made = (await p.post('/ui/api/keys', { label: 'x' })).json();
  const before = fs.readFileSync(p.file, 'utf8');
  assert.equal((await p.post('/ui/api/keys/revoke', { fp: made.fp })).status, 400);
  assert.equal((await p.post('/ui/api/keys/revoke', { fp: made.fp, confirm: true, confirmFp: '00000000' })).status, 400);
  assert.equal((await p.post('/ui/api/keys/revoke', { fp: made.fp, confirm: false, confirmFp: made.fp })).status, 400);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
});

test('K5/K8: the last admin and a session\'s own key cannot be revoked or disabled; the file stays', async (t) => {
  const p = await panel(t);
  const me = (await p.req('GET', '/ui/api/session', { headers: { cookie: p.cookie } })).json().fp;
  const before = fs.readFileSync(p.file, 'utf8');
  for (const [route, body] of [
    ['/ui/api/keys/revoke', { fp: me, confirm: true, confirmFp: me }],
    ['/ui/api/keys/disable', { fp: me, disabled: true }],
  ]) {
    const r = await p.post(route, body);
    assert.equal(r.status, 400, route);
    assert.ok(r.json().error);
  }
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
});

test('K5: with a second admin, the other admin may go; then the remaining one is the last', async (t) => {
  const doc = base();
  doc.auth.keys.push({ key: ADMIN2, label: 'yonetici2', admin: true });
  const p = await panel(t, doc);
  const other = (await p.list()).keys.find((k) => k.label === 'yonetici2').fp;
  assert.equal((await p.post('/ui/api/keys/revoke', { fp: other, confirm: true, confirmFp: other })).status, 200);
  assert.equal((await p.list()).keys.filter((k) => k.admin).length, 1);
  // The only admin left is the session's own key.
  const me = (await p.list()).keys.find((k) => k.admin).fp;
  assert.equal((await p.post('/ui/api/keys/revoke', { fp: me, confirm: true, confirmFp: me })).status, 400);
});

test('K5b: a disabled admin does not count as a working admin', async (t) => {
  const doc = base();
  doc.auth.keys.push({ key: ADMIN2, label: 'yonetici2', admin: true, disabled: true });
  const p = await panel(t, doc);
  const dead = (await p.list()).keys.find((k) => k.label === 'yonetici2').fp;
  // The disabled admin is not "the last": revoking it is fine, the active one stays.
  assert.equal((await p.post('/ui/api/keys/revoke', { fp: dead, confirm: true, confirmFp: dead })).status, 200);
});

test('K6: no session or no CSRF token on a write is 401/403 and the file does not change', async (t) => {
  const p = await panel(t);
  const before = fs.readFileSync(p.file, 'utf8');
  const routes = ['/ui/api/keys', '/ui/api/keys/scope', '/ui/api/keys/disable', '/ui/api/keys/revoke'];
  for (const route of routes) {
    const anon = await p.req('POST', route, { headers: { origin: p.origin, 'content-type': 'application/json' }, body: '{"label":"a"}' });
    assert.equal(anon.status, 401, route);
    const noCsrf = await p.req('POST', route, { headers: { cookie: p.cookie, origin: p.origin, 'content-type': 'application/json' }, body: '{"label":"a"}' });
    assert.equal(noCsrf.status, 403, route);
    const badCsrf = await p.req('POST', route, { headers: { cookie: p.cookie, origin: p.origin, 'x-csrf-token': 'nope', 'content-type': 'application/json' }, body: '{"label":"a"}' });
    assert.equal(badCsrf.status, 403, route);
    const foreign = await p.post(route, { label: 'a' }, { headers: { origin: 'http://evil.example' } });
    assert.equal(foreign.status, 403, route);
  }
  assert.equal((await p.login('ks_plain_test_key_0003')).res.status, 403);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
});

test('K7: no key value and no keyHash in the list, the page or the audit line', async (t) => {
  const p = await panel(t);
  const made = (await p.post('/ui/api/keys', { label: 'deneme' })).json();
  const hash = p.disk().auth.keys.find((k) => k.keyHash).keyHash;
  const listRes = await p.req('GET', '/ui/api/keys', { headers: { cookie: p.cookie } });
  const page = await p.req('GET', '/ui', { headers: { cookie: p.cookie } });
  for (const body of [listRes.text, page.text]) {
    assert.ok(!/ks_[A-Za-z0-9_]/.test(body), 'no ks_ value');
    assert.ok(!body.includes(hash) && !/keyHash/.test(body), 'no hash');
    assert.ok(!body.includes(ADMIN) && !body.includes(made.secret));
  }
  assert.match(listRes.text, /"fp":"/);
  const audit = fs.readFileSync(path.join(p.dir, 'ui-audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(audit.length, 1);
  assert.deepEqual(Object.keys(audit[0]), ['schema', 'ts', 'kind', 'fp']);
  assert.equal(audit[0].schema, 'arsenal-kayit/1');
  assert.equal(audit[0].kind, 'key.add');
  assert.equal(audit[0].fp, made.fp);
  assert.ok(!fs.readFileSync(path.join(p.dir, 'ui-audit.jsonl'), 'utf8').includes(made.secret));
  assert.match(page.text, /Anahtarlar/);
  assert.ok(!/salt okunur/.test(page.text));
});

test('K9: disable gives 403, enable gives 200 again, without a restart', async (t) => {
  const p = await panel(t);
  const made = (await p.post('/ui/api/keys', { label: 'deneme' })).json();
  assert.equal((await p.gw(made.secret)).status, 200);
  assert.equal((await p.post('/ui/api/keys/disable', { fp: made.fp, disabled: true })).status, 200);
  assert.equal((await p.gw(made.secret)).status, 403);
  assert.equal((await p.list()).keys.find((k) => k.fp === made.fp).disabled, true);
  assert.equal((await p.post('/ui/api/keys/disable', { fp: made.fp, disabled: false })).status, 200);
  assert.equal((await p.gw(made.secret)).status, 200);
});

test('scope: sets and lifts patterns, limits and expiry; bad input is 400 and changes nothing', async (t) => {
  const p = await panel(t);
  const made = (await p.post('/ui/api/keys', { label: 'kapsam', allow: ['claude-api'], perDay: 5 })).json();
  const get = async () => (await p.list()).keys.find((k) => k.fp === made.fp);
  assert.deepEqual((await get()).allow, ['claude-api']);
  assert.equal((await get()).perDay, 5);
  let r = await p.post('/ui/api/keys/scope', { fp: made.fp, allow: null, deny: ['agy'], perDay: null, tokensPerDay: 1000, perMinute: 7, expires: '2999-01-31' });
  assert.equal(r.status, 200);
  const k = await get();
  assert.equal(k.allow, null);
  assert.deepEqual(k.deny, ['agy']);
  assert.equal(k.perDay, null);
  assert.equal(k.tokensPerDay, 1000);
  assert.equal(k.perMinute, 7);
  assert.equal(k.expires, '2999-01-31');
  assert.equal(k.expired, false);
  const before = fs.readFileSync(p.file, 'utf8');
  for (const body of [{ fp: made.fp, allow: ['nope-source'] }, { fp: made.fp, perDay: -1 }, { fp: made.fp, perDay: 1.5 }, { fp: made.fp, expires: 'yarın' }, { fp: 'zzzz' }, { fp: '12345678' }]) {
    r = await p.post('/ui/api/keys/scope', body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal((await p.post('/ui/api/keys', { label: 'deneme', allow: ['nope-source'] })).status, 400);
  assert.equal((await p.post('/ui/api/keys', { label: 'a b' })).status, 400);
  assert.equal((await p.post('/ui/api/keys', {})).status, 400);
  assert.equal((await p.post('/ui/api/keys', null, { raw: '{bad' })).status, 400);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
  const kinds = fs.readFileSync(path.join(p.dir, 'ui-audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).kind);
  assert.deepEqual(kinds, ['key.add', 'key.scope']);
});

test('the list carries scope, limits, badges, today\'s use and the choices; it never creates an admin key', async (t) => {
  const p = await panel(t);
  await p.post('/ui/api/keys', { label: 'eski', expires: '2000-01-01', admin: true });
  const j = await p.list();
  assert.equal(j.canWrite, true);
  assert.deepEqual(j.choices.adapters, ['claude-api', 'agy']);
  const old = j.keys.find((k) => k.label === 'eski');
  assert.equal(old.expired, true);
  assert.equal(old.admin, false);
  assert.deepEqual(old.today, { requests: 0, refused: 0 });
  assert.equal(j.keys.find((k) => k.label === 'yonetici').admin, true);
  assert.equal(j.keys.find((k) => k.label === 'yonetici').self, true);
  assert.ok(j.keys.every((k) => !('key' in k) && !('keyHash' in k)));
});

test('two writes at once both land', async (t) => {
  const p = await panel(t);
  const [a, b] = await Promise.all([p.post('/ui/api/keys', { label: 'bir' }), p.post('/ui/api/keys', { label: 'iki' })]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(p.disk().auth.keys.map((k) => k.label).sort(), ['bir', 'iki', 'siradan', 'yonetici']);
  assert.ok(!fs.existsSync(`${p.file}.lock`));
});

test('without a config file the panel lists but does not write', async (t) => {
  const p = await startPanel(t, { keys: base().auth.keys });
  const { cookie } = await p.login(ADMIN);
  const csrf = (await p.req('GET', '/ui/api/session', { headers: { cookie } })).json().csrf;
  assert.equal((await p.req('GET', '/ui/api/keys', { headers: { cookie } })).json().canWrite, false);
  const r = await p.req('POST', '/ui/api/keys', { headers: { cookie, 'x-csrf-token': csrf, origin: p.origin, 'content-type': 'application/json' }, body: '{"label":"a"}' });
  assert.equal(r.status, 409);
});
