import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startPanel } from './ui-helpers.js';
import { createMcpServer, createToolRegistry, loadBuiltInTools } from '../src/mcp.js';

const ADMIN = 'ks_panel_fixture_admin_001';
const MEMBER = 'ks_panel_fixture_member_001';
const TOGGLE = '/ui/api/sources/toggle';
const MODELS = '/ui/api/sources/models';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

const base = () => ({
  auth: { enabled: true, keys: [{ key: ADMIN, admin: true }, { key: MEMBER }] },
  adapters: {
    ollama: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, models: [{ id: 'local', contextWindow: 4096 }] },
    'kilo-gateway': {
      kind: 'http', baseUrl: 'https://upstream.invalid/v1', apiKey: '{env:TEST_PROVIDER_KEY}',
      costBasis: 'metered', explicitOnly: true, disabled: true, models: ['provider/model'],
    },
  },
  aliases: { local: ['ollama/local'] },
});

async function panel(t, doc = base()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sources-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(doc), { mode: 0o600 });
  const p = await startPanel(t, { keys: doc.auth.keys, adapters: doc.adapters, aliases: doc.aliases, configFile: file });
  const { cookie } = await p.login(ADMIN);
  const csrf = (await p.req('GET', '/ui/api/session', { headers: { cookie } })).json().csrf;
  const get = (url) => p.req('GET', url, { headers: { cookie } });
  return {
    ...p,
    file,
    get,
    post: (url, body, headers = {}) => p.req('POST', url, {
      headers: { cookie, 'x-csrf-token': csrf, origin: p.origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    row: async (id) => (await get('/ui/api/sources')).json().sources.find((s) => s.id === id),
    cli: (cmd) => execFileSync(process.execPath, [CLI, cmd], {
      encoding: 'utf8', env: { ...process.env, KEYSMITH_CONFIG: file, KEYSMITH_DATA: dir },
    }),
    disk: () => fs.readFileSync(file, 'utf8'),
    backups: () => fs.readdirSync(dir).filter((f) => f.startsWith('config.json.bak-')).map((f) => path.join(dir, f)),
    audit: () => {
      const log = path.join(dir, 'ui-audit.jsonl');
      return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    },
  };
}

test('Ollama on/off and approved models persist with backups and audit rows', async (t) => {
  const p = await panel(t);
  const before = p.disk();
  const row = await p.row('ollama');
  assert.equal(row.paid, false);
  assert.equal(row.canEditModels, true);

  assert.equal((await p.post(TOGGLE, { source: 'ollama', enabled: false })).status, 200);
  assert.equal((await p.row('ollama')).enabled, false);
  assert.match(p.cli('adapters'), /^ {2}ollama +http.* · disabled$/m);
  const [firstBackup] = p.backups();
  assert.equal(fs.readFileSync(firstBackup, 'utf8'), before);
  assert.equal(fs.statSync(firstBackup).mode & 0o777, 0o600);

  assert.equal((await p.post(TOGGLE, { source: 'ollama', enabled: true })).status, 200);
  assert.equal((await p.row('ollama')).enabled, true);
  assert.doesNotMatch(p.cli('adapters'), /^ {2}ollama +http.* · disabled$/m);

  assert.equal((await p.post(MODELS, { source: 'ollama', models: ['local', 'another'] })).status, 200);
  assert.deepEqual((await p.row('ollama')).models, ['local', 'another']);
  const saved = JSON.parse(p.disk()).adapters.ollama;
  assert.equal(saved.modelsOnly, true);
  assert.deepEqual(saved.models[0], { id: 'local', contextWindow: 4096 });
  assert.equal(p.backups().length, 3);
  assert.deepEqual(p.audit().map(({ kind, adapter }) => [kind, adapter]), [
    ['source.disable', 'ollama'], ['source.enable', 'ollama'], ['source.models', 'ollama'],
  ]);
});

test('enabling a paid source requires the exact typed name and does not add an alias leg', async (t) => {
  const p = await panel(t);
  const before = p.disk();
  const row = await p.row('kilo-gateway');
  assert.equal(row.paid, true);
  assert.equal(row.defaultCap, 25);
  assert.equal(row.monthlyCap, null);

  for (const confirmation of [{ confirm: true }, { confirmSource: 'KILO-GATEWAY' }]) {
    const denied = await p.post(TOGGLE, { source: 'kilo-gateway', enabled: true, ...confirmation });
    assert.equal(denied.status, 409);
    assert.match(denied.json().error, /kaynak adını/);
  }
  assert.equal(p.disk(), before);
  assert.deepEqual(p.backups(), []);
  assert.deepEqual(p.audit(), []);

  const enabled = await p.post(TOGGLE, { source: 'kilo-gateway', enabled: true, confirmSource: 'kilo-gateway' });
  assert.equal(enabled.status, 200);
  assert.equal((await p.row('kilo-gateway')).enabled, true);
  assert.equal(JSON.parse(p.disk()).adapters['kilo-gateway'].explicitOnly, true);
  assert.doesNotMatch(p.cli('aliases'), /kilo-gateway/);
});

test('MCP enable also rejects a paid flag without the typed source name', async (t) => {
  const doc = base();
  doc.adapters.other = { ...doc.adapters.ollama, paid: true, disabled: true };
  const p = await panel(t, doc);
  const before = p.disk();
  const registry = createToolRegistry();
  await loadBuiltInTools(registry);
  const replies = [];
  const server = createMcpServer({ registry, configFile: p.file, send: (reply) => replies.push(reply) });
  await server.handle({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'keysmith_source_enable', arguments: { source: 'other', confirm: true } },
  });
  assert.equal(replies[0].result.structuredContent.code, 'confirm_source');
  assert.equal(p.disk(), before);
  assert.deepEqual(p.backups(), []);
});

test('a failed write keeps the previous state and the panel does not expose credentials', async (t) => {
  const doc = base();
  const fakeKey = 'dummy_provider_credential_fixture';
  doc.adapters.broken = { kind: 'http', apiKey: fakeKey, models: ['old'], disabled: false };
  doc.adapters['env-source'] = { ...doc.adapters.ollama, apiKeyEnv: 'TEST_FALLBACK_KEY' };
  const p = await panel(t, doc);
  const before = p.disk();

  const failed = await p.post(MODELS, { source: 'broken', models: ['new'] });
  assert.equal(failed.status, 500);
  assert.match(failed.json().error, /yazılamadı/);
  assert.equal(p.disk(), before);
  assert.deepEqual((await p.row('broken')).models, ['old']);
  assert.deepEqual(p.backups(), []);
  assert.deepEqual(p.audit(), []);

  const list = await p.get('/ui/api/sources');
  const html = await p.get('/ui');
  assert.equal(list.json().sources.find((s) => s.id === 'kilo-gateway').keyRef, 'TEST_PROVIDER_KEY');
  assert.equal(list.json().sources.find((s) => s.id === 'env-source').keyRef, 'TEST_FALLBACK_KEY');
  assert.equal(list.json().sources.find((s) => s.id === 'broken').keyRef, null);
  for (const { text } of [failed, list, html]) {
    assert.ok(!text.includes(fakeKey) && !text.includes(ADMIN) && !text.includes(p.file));
  }
});

test('source writes require an admin session and the panel’s Origin and CSRF checks', async (t) => {
  const p = await panel(t);
  const before = p.disk();
  const body = { source: 'ollama', enabled: false };
  assert.equal((await p.login(MEMBER)).res.status, 403);
  assert.equal((await p.post(TOGGLE, body, { cookie: '' })).status, 401);
  assert.equal((await p.post(MODELS, { source: 'ollama', models: ['new'] }, { cookie: '' })).status, 401);
  assert.equal((await p.post(TOGGLE, body, { 'x-csrf-token': '' })).status, 403);
  assert.equal((await p.post(TOGGLE, body, { origin: 'http://example.invalid' })).status, 403);
  assert.equal((await p.get(TOGGLE)).status, 405);
  assert.equal(p.disk(), before);
  assert.deepEqual(p.backups(), []);
});
