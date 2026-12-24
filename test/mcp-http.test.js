import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';

import crypto from 'node:crypto';
const fake = (prefix) => `${prefix}-${crypto.randomBytes(12).toString('hex')}`;
const READ_KEY = fake('ks-mcp-read-key');
const ADMIN_KEY = fake('ks-mcp-admin-key');
const PLAIN_KEY = fake('ks-plain-key');
const OTHER_KEY = fake('ks-scoped-nomcp-key');
const ADAPTER_SECRET = 'FAKE-ADAPTER-SECRET-' + crypto.randomBytes(12).toString('hex');

const LOGS = [];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-mcp-http-'));
const configFile = path.join(root, 'config.json');
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.KEYSMITH_DATA = dataDir;
process.env.KEYSMITH_CONFIG = configFile;
delete process.env.KEYSMITH_MCP_HTTP;
after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));

function makeCfg(extra = {}) {
  return {
    _path: configFile,
    auth: {
      enabled: true,
      keys: [
        { key: READ_KEY, label: 'reader', allow: ['mcp'] },
        { key: ADMIN_KEY, label: 'boss', allow: ['mcp'], admin: true },
        { key: PLAIN_KEY, label: 'bare' },
        { key: OTHER_KEY, label: 'other', allow: ['alias:x'] },
      ],
    },
    adapters: { demo: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey: ADAPTER_SECRET } },
    aliases: {},
    limits: { maxRetries: 0 },
    ...extra,
  };
}

async function start(extra) {
  const cfg = makeCfg(extra);
  fs.writeFileSync(configFile, JSON.stringify({ ...cfg, _path: undefined }, null, 2), { mode: 0o600 });
  const gateway = new Gateway(cfg);
  const srv = createServer(gateway, cfg, { log: (m) => LOGS.push(String(m)) });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    close: async () => {
      await gateway.close();
      await new Promise((r) => srv.close(r));
    },
  };
}

async function rpc(base, key, method, params, id = 1) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (key) headers.authorization = `Bearer ${key}`;
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  const text = await r.text();
  return { status: r.status, text, json: text ? JSON.parse(text) : null };
}

const ON = { mcp: { http: true } };

test('mcp http: off by default returns 404, even with a good key', async () => {
  const ks = await start();
  try {
    const r = await rpc(ks.base, ADMIN_KEY, 'ping', {});
    assert.equal(r.status, 404);
  } finally { await ks.close(); }
});

test('mcp http: KEYSMITH_MCP_HTTP=1 turns it on, config false stays off otherwise', async () => {
  process.env.KEYSMITH_MCP_HTTP = '1';
  const ks = await start();
  try {
    assert.equal((await rpc(ks.base, READ_KEY, 'ping', {})).status, 200);
    process.env.KEYSMITH_MCP_HTTP = '0';
    assert.equal((await rpc(ks.base, READ_KEY, 'ping', {})).status, 404);
  } finally { delete process.env.KEYSMITH_MCP_HTTP; await ks.close(); }
});

test('mcp http: no key 401, wrong key 401, key without mcp scope 403 (bare and scoped)', async () => {
  const ks = await start(ON);
  try {
    assert.equal((await rpc(ks.base, null, 'ping', {})).status, 401);
    assert.equal((await rpc(ks.base, 'nope', 'ping', {})).status, 401);
    assert.equal((await rpc(ks.base, PLAIN_KEY, 'ping', {})).status, 403);
    assert.equal((await rpc(ks.base, OTHER_KEY, 'ping', {})).status, 403);
  } finally { await ks.close(); }
});

test('mcp http: read key lists only read tools and calls one', async () => {
  const ks = await start(ON);
  try {
    const init = await rpc(ks.base, READ_KEY, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'keysmith');
    const list = await rpc(ks.base, READ_KEY, 'tools/list', {});
    const names = list.json.result.tools.map((t) => t.name);
    assert.ok(names.includes('keysmith_sources'));
    assert.ok(!names.includes('keysmith_source_disable'));
    assert.ok(!names.includes('keysmith_reload'));
    const call = await rpc(ks.base, READ_KEY, 'tools/call', { name: 'keysmith_sources', arguments: {} });
    assert.equal(call.status, 200);
    assert.notEqual(call.json.result.isError, true);
  } finally { await ks.close(); }
});

test('mcp http: read key is refused a write tool, admin key may call it', async () => {
  const ks = await start(ON);
  try {
    const args = { source: 'demo', confirm: true };
    const refused = await rpc(ks.base, READ_KEY, 'tools/call', { name: 'keysmith_source_disable', arguments: args });
    assert.equal(refused.json.result.isError, true);
    assert.equal(refused.json.result.structuredContent.error, 'forbidden');
    assert.notEqual(JSON.parse(fs.readFileSync(configFile, 'utf8')).adapters.demo.disabled, true);
    const reloadRefused = await rpc(ks.base, READ_KEY, 'tools/call', { name: 'keysmith_reload', arguments: { confirm: true } });
    assert.equal(reloadRefused.json.result.structuredContent.error, 'forbidden');

    const adminList = await rpc(ks.base, ADMIN_KEY, 'tools/list', {});
    assert.ok(adminList.json.result.tools.some((t) => t.name === 'keysmith_source_disable'));
    const ok = await rpc(ks.base, ADMIN_KEY, 'tools/call', { name: 'keysmith_source_disable', arguments: args });
    assert.notEqual(ok.json.result.isError, true);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).adapters.demo.disabled, true);
  } finally { await ks.close(); }
});

test('mcp http: keysmith_test (spends provider quota) is admin only', async () => {
  const ks = await start(ON);
  try {
    const list = await rpc(ks.base, READ_KEY, 'tools/list', {});
    assert.ok(!list.json.result.tools.some((t) => t.name === 'keysmith_test'));
    const refused = await rpc(ks.base, READ_KEY, 'tools/call', { name: 'keysmith_test', arguments: { source: 'demo' } });
    assert.equal(refused.json.result.isError, true);
    assert.equal(refused.json.result.structuredContent.error, 'forbidden');
    const adminList = await rpc(ks.base, ADMIN_KEY, 'tools/list', {});
    assert.ok(adminList.json.result.tools.some((t) => t.name === 'keysmith_test'));
    const ok = await rpc(ks.base, ADMIN_KEY, 'tools/call', { name: 'keysmith_test', arguments: { source: 'demo' } });
    assert.notEqual(ok.json.result.structuredContent?.error, 'forbidden');
  } finally { await ks.close(); }
});

test('mcp http: no secret value in any response', async () => {
  const ks = await start(ON);
  try {
    const seen = [];
    for (const key of [READ_KEY, ADMIN_KEY]) {
      for (const [method, params] of [
        ['tools/list', {}],
        ['tools/call', { name: 'keysmith_sources', arguments: {} }],
        ['tools/call', { name: 'keysmith_status', arguments: {} }],
        ['tools/call', { name: 'keysmith_approved', arguments: {} }],
        ['tools/call', { name: 'keysmith_nonexistent', arguments: {} }],
      ]) seen.push((await rpc(ks.base, key, method, params)).text);
    }
    seen.push((await rpc(ks.base, ADMIN_KEY, 'tools/call', { name: 'keysmith_source_disable', arguments: { source: 'demo', confirm: true } })).text);
    // The configured adapter secret echoed back in an error message (the tool is handed it as a
    // source name, and says "unknown source ...") must come back masked, not as the full value.
    const echo = await rpc(ks.base, ADMIN_KEY, 'tools/call', { name: 'keysmith_source_disable', arguments: { source: ADAPTER_SECRET, confirm: true } });
    assert.match(echo.text, /unknown source/);
    seen.push(echo.text, ...LOGS);
    for (const t of seen) {
      for (const secret of [ADAPTER_SECRET, READ_KEY, ADMIN_KEY, PLAIN_KEY, OTHER_KEY]) assert.ok(!t.includes(secret), 'secret leaked');
    }
  } finally { await ks.close(); }
});

test('mcp http: GET is 405, notification is 202, bad JSON is 400', async () => {
  const ks = await start(ON);
  try {
    const h = { authorization: `Bearer ${READ_KEY}`, 'content-type': 'application/json' };
    assert.equal((await fetch(`${ks.base}/mcp`, { headers: h })).status, 405);
    const n = await fetch(`${ks.base}/mcp`, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    assert.equal(n.status, 202);
    const bad = await fetch(`${ks.base}/mcp`, { method: 'POST', headers: h, body: '{' });
    assert.equal(bad.status, 400);
  } finally { await ks.close(); }
});

test('mcp http: key allow "mcp" is accepted by key scope validation', async () => {
  const { unnamedPatterns } = await import('../src/keys.js');
  assert.deepEqual(unnamedPatterns({ adapters: {} }, ['mcp']), []);
});
