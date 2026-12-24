import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPanel } from './ui-helpers.js';
import { applyKeyChange, revokeKey } from '../src/key-admin.js';

const ADMIN = 'ks_admin_test_key_0001';
const ADMIN2 = 'ks_admin_test_key_0002';
const base = () => ({
  adapters: { 'claude-api': {}, agy: {} },
  aliases: {},
  auth: { enabled: true, keys: [{ key: ADMIN, label: 'yonetici', admin: true }, { key: 'ks_plain_test_key_0003', label: 'siradan' }] },
});

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-uikeys-'));
  t.after(() => fs.promises.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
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
  // What src/cli.js does for `keysmith key revoke fp:…`: the panel's locked write (without signalling a gateway).
  applyKeyChange(cliFile, (doc) => revokeKey(doc, fp), { backup: true });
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

// Opens a write, sends the headers, runs `between`, then finishes the body.
function slowWrite(p, route, body, between, cookie = p.cookie, csrf = p.csrf) {
  return new Promise((resolve, reject) => {
    const r = http.request({
      host: '127.0.0.1', port: p.port, method: 'POST', path: route,
      headers: { host: `127.0.0.1:${p.port}`, cookie, 'x-csrf-token': csrf, origin: p.origin, 'content-type': 'application/json' },
    }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    r.on('error', reject);
    r.flushHeaders();
    new Promise((ok) => setTimeout(ok, 100)).then(between).then(() => r.end(JSON.stringify(body)), reject);
  });
}

test('S1: a session logged out while its body is still arriving writes nothing', async (t) => {
  const p = await panel(t);
  const before = fs.readFileSync(p.file, 'utf8');
  const r = await slowWrite(p, '/ui/api/keys', { label: 'gec' }, () => p.post('/ui/api/logout', {}));
  assert.equal(r.status, 401);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
});

test('S1b: an admin disabled while its body is still arriving writes nothing', async (t) => {
  const doc = base();
  doc.auth.keys.push({ key: ADMIN2, label: 'yonetici2', admin: true });
  const p = await panel(t, doc);
  const second = await p.login(ADMIN2);
  const csrf2 = (await p.req('GET', '/ui/api/session', { headers: { cookie: second.cookie } })).json().csrf;
  const fp2 = (await p.list()).keys.find((k) => k.label === 'yonetici2').fp;
  const r = await slowWrite(p, '/ui/api/keys/scope', { fp: fp2, perDay: 3 }, async () => {
    const d = await p.req('POST', '/ui/api/keys/disable', {
      headers: { cookie: second.cookie, 'x-csrf-token': csrf2, origin: p.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ fp: (await p.list()).keys.find((k) => k.label === 'yonetici').fp, disabled: true }),
    });
    assert.equal(d.status, 200);
  });
  assert.equal(r.status, 401);
  assert.equal(p.disk().auth.keys.find((k) => k.label === 'yonetici2').perDay, undefined);
});

const auditLines = (p) => (fs.existsSync(path.join(p.dir, 'ui-audit.jsonl')) ? fs.readFileSync(path.join(p.dir, 'ui-audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean) : []);

test('S5: the session key removed on disk while the body arrives writes nothing and issues no secret', async (t) => {
  const p = await panel(t);
  const auditBefore = auditLines(p).length;
  const r = await slowWrite(p, '/ui/api/keys', { label: 'gec' }, () => {
    const d = p.disk();
    d.auth.keys = d.auth.keys.filter((k) => k.label !== 'yonetici');
    fs.writeFileSync(p.file, JSON.stringify(d, null, 2), { mode: 0o600 });
  });
  assert.equal(r.status, 401);
  assert.ok(!r.text.includes('secret'));
  assert.ok(!p.disk().auth.keys.some((k) => k.label === 'gec'));
  assert.equal(auditLines(p).length, auditBefore);
});

test('S5b: the session key disabled on disk while the body arrives cannot revoke another key', async (t) => {
  const p = await panel(t);
  const plain = (await p.list()).keys.find((k) => k.label === 'siradan').fp;
  const r = await slowWrite(p, '/ui/api/keys/revoke', { fp: plain, confirm: true, confirmFp: plain }, () => {
    const d = p.disk();
    d.auth.keys.find((k) => k.label === 'yonetici').disabled = true;
    fs.writeFileSync(p.file, JSON.stringify(d, null, 2), { mode: 0o600 });
  });
  assert.equal(r.status, 401);
  assert.ok(p.disk().auth.keys.some((k) => k.label === 'siradan'));
});

test('S2: a past expiry cannot take the last admin; a revoked admin cannot expire the other', async (t) => {
  const doc = base();
  doc.auth.keys.push({ key: ADMIN2, label: 'yonetici2', admin: true });
  const p = await panel(t, doc);
  const keys = (await p.list()).keys;
  const a = keys.find((k) => k.label === 'yonetici').fp;
  const b = keys.find((k) => k.label === 'yonetici2').fp;
  const second = await p.login(ADMIN2);
  const csrf2 = (await p.req('GET', '/ui/api/session', { headers: { cookie: second.cookie } })).json().csrf;
  // B's request is in flight while A revokes B; the body then finishes.
  const r = await slowWrite(p, '/ui/api/keys/scope', { fp: a, expires: '2000-01-01' }, async () => {
    assert.equal((await p.post('/ui/api/keys/revoke', { fp: b, confirm: true, confirmFp: b })).status, 200);
  }, second.cookie, csrf2);
  assert.equal(r.status, 401);
  assert.equal(p.disk().auth.keys.find((k) => k.label === 'yonetici').expires, undefined);
  assert.equal((await p.list()).keys.find((k) => k.fp === a).expired, false);
  // The last active admin (this session's own key) cannot be expired either.
  const own = await p.post('/ui/api/keys/scope', { fp: a, expires: '2000-01-01' });
  assert.equal(own.status, 400);
  assert.equal(p.disk().auth.keys.find((k) => k.label === 'yonetici').expires, undefined);
  // A plain key may be expired.
  const plain = (await p.list()).keys.find((k) => k.label === 'siradan').fp;
  assert.equal((await p.post('/ui/api/keys/scope', { fp: plain, expires: '2000-01-01' })).status, 200);
});

test('S2b: requireActiveSelf refuses a session key revoked on disk while its request is in flight, and the file stays', async (t) => {
  const doc = base();
  doc.auth.keys.push({ key: ADMIN2, label: 'yonetici2', admin: true });
  const p = await panel(t, doc);
  const keys = (await p.list()).keys;
  const a = keys.find((k) => k.label === 'yonetici').fp;
  const b = keys.find((k) => k.label === 'yonetici2').fp;
  const second = await p.login(ADMIN2);
  const csrf2 = (await p.req('GET', '/ui/api/session', { headers: { cookie: second.cookie } })).json().csrf;
  let before;
  // An external writer revokes B on disk while B's request body is in flight: the session was
  // checked when it logged in, so B is still the session here. applyKeyChange then reads the
  // document without B, and requireActiveSelf refuses the write because B is no longer an active
  // admin. The document on disk is not rewritten.
  const r = await slowWrite(p, '/ui/api/keys/scope', { fp: a, expires: '2000-01-01' }, () => {
    fs.writeFileSync(p.file, JSON.stringify(revokeKey(p.disk(), b).doc, null, 2));
    before = fs.readFileSync(p.file, 'utf8');
  }, second.cookie, csrf2);
  assert.equal(r.status, 401);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
});

test('S3: a symlinked audit file is not followed; an existing audit file becomes 0600', async (t) => {
  const p = await panel(t);
  const target = path.join(p.dir, 'target.txt');
  fs.writeFileSync(target, 'untouched');
  const audit = path.join(p.dir, 'ui-audit.jsonl');
  fs.symlinkSync(target, audit);
  const r = await p.post('/ui/api/keys', { label: 'bir' });
  assert.equal(r.status, 200);
  assert.equal(r.json().audited, false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'untouched');
  fs.unlinkSync(audit);
  fs.writeFileSync(audit, '', { mode: 0o644 });
  fs.chmodSync(audit, 0o644);
  assert.equal((await p.post('/ui/api/keys', { label: 'iki' })).json().audited, true);
  assert.equal(fs.statSync(audit).mode & 0o777, 0o600);
});

test('S4: a key write that is not application/json is 415 and changes nothing', async (t) => {
  const p = await panel(t);
  const before = fs.readFileSync(p.file, 'utf8');
  const r = await p.post('/ui/api/keys', { label: 'x' }, { headers: { 'content-type': 'text/plain' } });
  assert.equal(r.status, 415);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
  assert.equal((await p.post('/ui/api/keys', { label: 'y' }, { headers: { 'content-type': 'application/json; charset=utf-8' } })).status, 200);
  assert.notEqual(fs.readFileSync(p.file, 'utf8'), before);
});
