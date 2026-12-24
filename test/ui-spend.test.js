/**
 * The panel's spend-cap write path (/ui/api/spend, /ui/api/spend/clear): the same rules as
 * `keysmith spend set|clear` (src/spend-admin.js), behind the panel's login, Origin, CSRF and
 * JSON checks. A lowering is free; raising a cap, setting one where none was and clearing one
 * need `confirm: true`. Temp config and temp data dir only; nothing here touches a real gateway.
 */
import './own-data.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPanel } from './ui-helpers.js';
import { listSpend } from '../src/spend-admin.js';

const ADMIN = 'ks_admin_test_key_0001';
const ADMIN2 = 'ks_admin_test_key_0002';

const base = () => ({
  adapters: { 'kilo-gateway': {}, other: {} },
  aliases: {},
  auth: {
    enabled: true,
    keys: [
      { key: ADMIN, label: 'yonetici', admin: true },
      { key: ADMIN2, label: 'yonetici2', admin: true },
    ],
  },
});

function tmpDir(t, prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.promises.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  return d;
}

/** Point the writer's record line (`<data>/admin.jsonl`) at a temp dir, and put it back. */
function useDataDir(t) {
  const d = tmpDir(t, 'ks-uispend-data-');
  const prev = process.env.KEYSMITH_DATA;
  process.env.KEYSMITH_DATA = d;
  t.after(() => {
    if (prev === undefined) delete process.env.KEYSMITH_DATA;
    else process.env.KEYSMITH_DATA = prev;
  });
  return d;
}

const adminRows = (dataDir) => {
  const file = path.join(dataDir, 'admin.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
};

async function panel(t, doc = base(), { usageFile = null } = {}) {
  const dir = tmpDir(t, 'ks-uispend-');
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(doc, null, 2), { mode: 0o600 });
  const p = await startPanel(t, { keys: doc.auth.keys, adapters: doc.adapters, aliases: doc.aliases, configFile: file, usageFile });
  const { cookie } = await p.login(ADMIN);
  const csrf = (await p.req('GET', '/ui/api/session', { headers: { cookie } })).json().csrf;
  const post = (route, body, { headers = {}, raw } = {}) => p.req('POST', route, {
    headers: { cookie, 'x-csrf-token': csrf, origin: p.origin, 'content-type': 'application/json', ...headers },
    body: raw ?? JSON.stringify(body),
  });
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { ...p, dir, file, cookie, csrf, post, disk };
}

test('K2: the panel sets a cap to 5 through the CLI path: list shows 5, a backup exists, one spend.set row', async (t) => {
  const dataDir = useDataDir(t);
  const p = await panel(t);
  const r = await p.post('/ui/api/spend', { source: 'kilo-gateway', usd: 5, confirm: true });
  assert.equal(r.status, 200, r.text);
  const body = r.json();
  assert.equal(body.ok, true);
  assert.equal(body.recorded, true);
  assert.deepEqual(listSpend(p.disk()), [{ source: 'kilo-gateway', usd: 5 }]);
  assert.ok(fs.readdirSync(p.dir).some((f) => f.startsWith('config.json.bak-')), 'a config backup was taken');
  const rows = adminRows(dataDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'spend.set');
  assert.equal(rows[0].adapter, 'kilo-gateway');
  assert.equal(rows[0].cost_usd, 5);
});

test('K5b: a first cap needs confirm; without it nothing is written or recorded', async (t) => {
  const dataDir = useDataDir(t);
  const p = await panel(t);
  const before = fs.readFileSync(p.file, 'utf8');

  const refused = await p.post('/ui/api/spend', { source: 'kilo-gateway', usd: 5 });
  assert.equal(refused.status, 409, refused.text);
  assert.ok(refused.json().error);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before, 'the config on disk is unchanged');
  assert.deepEqual(adminRows(dataDir), [], 'no admin.jsonl row');
  assert.ok(!fs.readdirSync(p.dir).some((f) => f.startsWith('config.json.bak-')), 'no backup on a refused first cap');

  const ok = await p.post('/ui/api/spend', { source: 'kilo-gateway', usd: 5, confirm: true });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(listSpend(p.disk()), [{ source: 'kilo-gateway', usd: 5 }]);
  assert.equal(adminRows(dataDir).length, 1);
});

test('K5: raising needs confirm; lowering is free; clearing needs confirm', async (t) => {
  const doc = base();
  doc.limits = { spend: { adapters: { 'kilo-gateway': 5 } } };
  const p = await panel(t, doc);
  const before = fs.readFileSync(p.file, 'utf8');

  const raised = await p.post('/ui/api/spend', { source: 'kilo-gateway', usd: 10 });
  assert.equal(raised.status, 409);
  assert.ok(raised.json().error);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);

  const ok = await p.post('/ui/api/spend', { source: 'kilo-gateway', usd: 10, confirm: true });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(listSpend(p.disk()), [{ source: 'kilo-gateway', usd: 10 }]);

  const lowered = await p.post('/ui/api/spend', { source: 'kilo-gateway', usd: 4 });
  assert.equal(lowered.status, 200, lowered.text);
  assert.deepEqual(listSpend(p.disk()), [{ source: 'kilo-gateway', usd: 4 }]);

  const snapshot = fs.readFileSync(p.file, 'utf8');
  const cleared = await p.post('/ui/api/spend/clear', { source: 'kilo-gateway' });
  assert.equal(cleared.status, 409);
  assert.ok(cleared.json().error);
  assert.equal(fs.readFileSync(p.file, 'utf8'), snapshot);

  const gone = await p.post('/ui/api/spend/clear', { source: 'kilo-gateway', confirm: true });
  assert.equal(gone.status, 200, gone.text);
  assert.deepEqual(listSpend(p.disk()), []);
});

test('K6: no CSRF, a foreign Origin, a GET and a revoked session never write', async (t) => {
  const doc = base();
  doc.limits = { spend: { adapters: { 'kilo-gateway': 5 } } };
  const p = await panel(t, doc);
  const before = fs.readFileSync(p.file, 'utf8');

  const noCsrf = await p.req('POST', '/ui/api/spend', {
    headers: { cookie: p.cookie, origin: p.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'kilo-gateway', usd: 9, confirm: true }),
  });
  assert.equal(noCsrf.status, 403);

  const foreign = await p.post('/ui/api/spend', { source: 'kilo-gateway', usd: 9, confirm: true }, { headers: { origin: 'http://evil.example' } });
  assert.equal(foreign.status, 403);

  for (const route of ['/ui/api/spend', '/ui/api/spend/clear']) {
    const got = await p.req('GET', route, { headers: { cookie: p.cookie } });
    assert.equal(got.status, 405, route);
  }
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);

  const second = await p.login(ADMIN2);
  const csrf2 = (await p.req('GET', '/ui/api/session', { headers: { cookie: second.cookie } })).json().csrf;
  const me = (await p.req('GET', '/ui/api/keys', { headers: { cookie: p.cookie } })).json().keys.find((k) => k.label === 'yonetici').fp;
  const revoked = await p.req('POST', '/ui/api/keys/revoke', {
    headers: { cookie: second.cookie, 'x-csrf-token': csrf2, origin: p.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ fp: me, confirm: true, confirmFp: `fp:${me}` }),
  });
  assert.equal(revoked.status, 200, revoked.text);
  const afterRevoke = fs.readFileSync(p.file, 'utf8');

  const dead = await p.post('/ui/api/spend', { source: 'kilo-gateway', usd: 9, confirm: true });
  assert.ok([401, 403].includes(dead.status), `dead session: ${dead.status}`);
  assert.equal(fs.readFileSync(p.file, 'utf8'), afterRevoke);
});

test('K7: lowering under this month\'s spend says the source stops at once; an unknown source is 400', async (t) => {
  const usageDir = tmpDir(t, 'ks-uispend-usage-');
  const usageFile = path.join(usageDir, 'usage.jsonl');
  fs.writeFileSync(usageFile, `${JSON.stringify({
    ts: new Date().toISOString(),
    adapter: 'other',
    kind: 'http',
    model: 'other/m1',
    status: 'ok',
    ms: 1,
    cost: { usd: 5, basis: 'metered' },
  })}\n`, { mode: 0o600 });

  const doc = base();
  doc.limits = { spend: { adapters: { other: 50 } } };
  const p = await panel(t, doc, { usageFile });

  const lowered = await p.post('/ui/api/spend', { source: 'other', usd: 2 });
  assert.equal(lowered.status, 200, lowered.text);
  assert.ok(lowered.json().warnings.some((w) => w.includes('bu kaynak hemen durur')), lowered.text);
  assert.deepEqual(listSpend(p.disk()), [{ source: 'other', usd: 2 }]);

  const before = fs.readFileSync(p.file, 'utf8');
  const unknown = await p.post('/ui/api/spend', { source: 'yok-boyle', usd: 5, confirm: true });
  assert.equal(unknown.status, 400);
  assert.ok(unknown.json().error);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);

  const unknownNoConfirm = await p.post('/ui/api/spend', { source: 'yok-boyle', usd: 5 });
  assert.equal(unknownNoConfirm.status, 400, 'an unknown source is 400 even before the confirm check');
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);

  const badAmount = await p.post('/ui/api/spend', { source: 'other', usd: -1, confirm: true });
  assert.equal(badAmount.status, 400);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before);
});
