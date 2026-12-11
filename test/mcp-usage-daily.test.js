/**
 * FAB-4781: the `daily` block this item added to the keysmith_usage and keysmith_quota MCP reports names each key by
 * its label only. The shared UsageLog.dailySummary still carries `fp` and `key: "fp:…"` for the
 * CLI and the status page, so the MCP tool maps them out; a key with no label shows
 * `(unlabelled key)`. Nothing here talks to a real gateway or a real config: HOME is a temp folder.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpServer, createToolRegistry, loadBuiltInTools } from '../src/mcp.js';
import { UsageLog } from '../src/usage.js';
import { fingerprint } from '../src/redact.js';

const cleanups = [];
after(() => {
  for (const fn of cleanups.reverse()) {
    try {
      fn();
    } catch {}
  }
});

// Marked FAKE on purpose: these keys only ever exist in this temp config.
const KEY = 'ks_FAKE-EXAMPLE-' + crypto.randomBytes(12).toString('base64url');
const UNLABELLED = 'ks_FAKE-EXAMPLE-' + crypto.randomBytes(12).toString('base64url');
const NOW = new Date(2026, 11, 11, 12, 0, 0).getTime();

for (const tool of ['keysmith_usage', 'keysmith_quota']) test(`${tool} daily names keys by label and never by fingerprint`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-mcp-daily-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const configFile = path.join(root, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      auth: { enabled: true, keys: [{ key: KEY, label: 'ada', perDay: 5 }, { key: UNLABELLED, perDay: 2 }] },
      adapters: {},
      aliases: {},
    }),
    { mode: 0o600 },
  );

  const usage = new UsageLog(path.join(dataDir, 'usage.jsonl'), { now: () => NOW });
  const ts = new Date(NOW - 60_000).toISOString();
  for (let i = 0; i < 4; i++) usage.record({ ts, adapter: 'up', model: 'up/m', status: 'ok', key: `fp:${fingerprint(KEY)}` });
  for (let i = 0; i < 2; i++) usage.record({ ts, adapter: 'up', model: 'up/m', status: 'ok', key: `fp:${fingerprint(UNLABELLED)}` });

  const reg = createToolRegistry();
  await loadBuiltInTools(reg);
  const replies = [];
  // keyflipd is never asked: its fetch fails, and keysmith_quota reports its own numbers.
  const noKeyflipd = async () => { throw new Error('no keyflipd in this test'); };
  const server = createMcpServer({ registry: reg, configFile, dataDir, send: (m) => replies.push(m), context: { now: () => NOW, fetch: noKeyflipd } });
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: {} } });

  const body = replies.find((m) => m.id === 1).result.structuredContent;
  assert.equal(body.ok, true, JSON.stringify(body));
  assert.equal(body.daily.length, 2);
  const byLabel = Object.fromEntries(body.daily.map((d) => [d.label, d]));
  assert.equal(byLabel.ada.requests, 4);
  assert.equal(byLabel.ada.cap, 5);
  assert.equal(byLabel.ada.state, 'near', '80 % of the cap reads near');
  assert.equal(byLabel['(unlabelled key)'].state, 'out', 'at its cap reads out');

  const text = JSON.stringify(body);
  for (const k of [KEY, UNLABELLED]) assert.ok(!text.includes(k), 'no key in the report');
  for (const fp of [fingerprint(KEY), fingerprint(UNLABELLED)]) assert.ok(!text.includes(fp), 'no fingerprint in the report');
  for (const d of body.daily) {
    assert.equal('fp' in d, false, 'the daily block carries no fp field');
    assert.equal('key' in d, false, 'the daily block carries no key: fp:… field');
  }
});
