import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startPanel } from './ui-helpers.js';

const ADMIN = 'ks_admin_test_key_0001';
const keys = [{ key: ADMIN, label: 'yonetici', admin: true }];
const adapters = {
  'kilo-gateway': { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-secret-do-not-leak', costBasis: 'metered', models: ['kilo/auto'], health: { path: '/models' }, headers: { 'X-Org': 'org-private-123' } },
  local: { kind: 'cli', bin: 'echo', args: ['{prompt}'], models: ['m1'] },
  off: { kind: 'cli', bin: 'echo', args: ['{prompt}'], disabled: true },
};

async function login(t) {
  const p = await startPanel(t, { keys, adapters });
  const { cookie } = await p.login(ADMIN);
  return { p, get: (path) => p.req('GET', path, { headers: { cookie } }) };
}

test('sources: paid sources carry the flag, health path is shown, no secrets leave', async (t) => {
  const { get } = await login(t);
  const res = await get('/ui/api/sources');
  assert.equal(res.status, 200);
  const { sources } = res.json();
  const byId = Object.fromEntries(sources.map((s) => [s.id, s]));
  assert.equal(byId['kilo-gateway'].paid, true);
  assert.equal(byId['kilo-gateway'].costBasis, 'metered');
  assert.equal(byId['kilo-gateway'].health.path, '/models');
  assert.deepEqual(byId['kilo-gateway'].models, ['kilo/auto']);
  assert.equal(byId.local.paid, false);
  assert.equal(byId.local.costBasis, 'subscription');
  assert.equal(byId.local.enabled, true);
  assert.equal(byId.off.enabled, false);
  assert.equal(byId.off.health.state, 'disabled');
  assert.ok(!res.text.includes('sk-secret-do-not-leak'));
  assert.ok(!res.text.includes('org-private-123'));
});

test('status: counters and lists, and no prompt text field', async (t) => {
  const { get } = await login(t);
  const res = await get('/ui/api/status');
  assert.equal(res.status, 200);
  const d = res.json();
  for (const k of ['uptimeS', 'requests24h', 'failures24h', 'tokensIn', 'tokensOut']) assert.equal(typeof d[k], 'number', k);
  assert.ok(Array.isArray(d.breakers));
  assert.ok(Array.isArray(d.loadErrors));
  assert.equal(d.responseCache, null);
  assert.ok(!/prompt|messages|content/i.test(Object.keys(d).join(' ')));
});

test('the shell page renders the paid badge text and loads no external resource', async (t) => {
  const { get } = await login(t);
  const html = (await get('/ui')).text;
  assert.ok(html.includes('ÜCRETLİ'));
  assert.ok(!/<(script|link|img)[^>]+(src|href)=["']https?:/i.test(html));
});
