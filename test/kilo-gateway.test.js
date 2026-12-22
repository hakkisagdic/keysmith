/** The kilo-gateway profile: a paid, explicit-only source; its organization header comes from a reference; usage.cost is the cost. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Gateway, prepareAdapter } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog, computeCost } from '../src/usage.js';
import { HTTP_PROFILES, getProfile, SOURCE_FACTS } from '../src/profiles.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const GATEWAY_KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
// Made up per run: the tests never carry a real organization id.
const ORG = crypto.randomUUID();
const HEADER = 'X-KiloCode-OrganizationId';

test('profile shape: openai wire, the gateway URL, metered, explicit-only, health on /models', () => {
  const p = getProfile('kilo-gateway');
  assert.equal(p.kind, 'http');
  assert.equal(p.wire, 'openai');
  assert.equal(p.baseUrl, 'https://api.kilo.ai/api/gateway');
  assert.equal(p.costBasis, 'metered');
  assert.equal(p.explicitOnly, true);
  assert.equal(p.reportsCost, true);
  assert.deepEqual(p.health, { path: '/models', method: 'GET' });
  assert.match(p.apiKey, /^\{env:[A-Z_]+\}$/);
  assert.equal(SOURCE_FACTS['kilo-gateway'].spendCapUsd, 25);
});

test('nothing private in the profile: the header is a reference, no id, no key, no uuid', () => {
  const text = JSON.stringify([HTTP_PROFILES['kilo-gateway'], SOURCE_FACTS['kilo-gateway']]);
  assert.equal(HTTP_PROFILES['kilo-gateway'].headers[HEADER], '{env:KILOCODE_ORG_ID}');
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text), 'a uuid-shaped value is in the profile');
  assert.ok(!/\b(sk|eyJ)[-_A-Za-z0-9]{16,}/.test(text), 'a key-shaped value is in the profile');
  // and none of the repo's tracked sources or docs carries one named by the owner's setup
  const src = fs.readFileSync(fileURLToPath(new URL('../src/profiles.js', import.meta.url)), 'utf8');
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i.test(src.slice(src.indexOf("'kilo-gateway'"), src.indexOf("'kilo-gateway'") + 1500)));
});

test('the header value is read from the environment, from a file, and left off when unset', () => {
  const prev = process.env.KILOCODE_ORG_ID;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-kilo-'));
  try {
    const raw = { ...structuredClone(HTTP_PROFILES['kilo-gateway']), apiKey: 'FAKE-literal-test-key-0000' };
    delete process.env.KILOCODE_ORG_ID;
    assert.deepEqual(prepareAdapter('kilo-gateway', raw).headers, {}, 'unset reference: no header');
    process.env.KILOCODE_ORG_ID = ORG;
    assert.equal(prepareAdapter('kilo-gateway', raw).headers[HEADER], ORG);
    delete process.env.KILOCODE_ORG_ID;
    const f = path.join(dir, 'org');
    fs.writeFileSync(f, ORG + '\n', { mode: 0o600 });
    const viaFile = prepareAdapter('kilo-gateway', { ...raw, headers: { [HEADER]: `{file:${f}}`, 'x-plain': 'kept' } });
    assert.equal(viaFile.headers[HEADER], ORG);
    assert.equal(viaFile.headers['x-plain'], 'kept', 'a plain header is untouched');
  } finally {
    if (prev === undefined) delete process.env.KILOCODE_ORG_ID; else process.env.KILOCODE_ORG_ID = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('computeCost takes a reported cost on a metered leg, and only there', () => {
  const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, costUsd: 0.000006 };
  assert.deepEqual(computeCost({ usage, kind: 'http', costBasis: 'metered' }), { usd: 0.000006, basis: 'metered', reported: true });
  assert.equal(computeCost({ usage, kind: 'http', costBasis: 'subscription' }).usd, 0);
});

/* ------------------------------------------------------------- through the gateway */

let dir, upstream, server, base, usageFile;
const seen = [];

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-kilo-gw-'));
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ url: req.url, org: req.headers[HEADER.toLowerCase()], auth: req.headers.authorization });
      if (req.url.endsWith('/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'vendor/cheap-model' }] }));
      }
      const body = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9, cost: 0.000042 } }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  fs.writeFileSync(path.join(dir, 'org'), ORG, { mode: 0o600 });
  const cfg = {
    auth: { enabled: true, keys: [GATEWAY_KEY] },
    adapters: {
      'kilo-gateway': { ...structuredClone(HTTP_PROFILES['kilo-gateway']), baseUrl: `http://127.0.0.1:${upstream.address().port}/api/gateway`, apiKey: 'FAKE-kilo-test-key-0123456789', headers: { [HEADER]: `{file:${path.join(dir, 'org')}}` } },
    },
    aliases: { fast: ['kilo-gateway/vendor/cheap-model'] },
  };
  usageFile = path.join(dir, 'usage.jsonl');
  const gateway = new Gateway(cfg, { log: () => {} });
  server = createServer(gateway, cfg, { usage: new UsageLog(usageFile), log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

const chat = (model) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${GATEWAY_KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }) });

test('an explicit request carries the org header and is costed from usage.cost', async () => {
  const res = await chat('kilo-gateway/vendor/cheap-model');
  assert.equal(res.status, 200, await res.clone().text());
  const call = seen.filter((s) => s.url.endsWith('/chat/completions')).at(-1);
  assert.equal(call.org, ORG);
  const rows = fs.readFileSync(usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const row = rows.at(-1);
  assert.equal(row.cost.usd, 0.000042);
  assert.equal(row.cost.basis, 'metered');
});

test('it is in no alias: an alias naming it is skipped (explicit-only)', async () => {
  const res = await chat('fast');
  assert.notEqual(res.status, 200);
});

test('source enable writes references only, a 25 USD cap, no catalogue row', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-kilo-cli-'));
  try {
    const config = path.join(home, 'config.json');
    fs.writeFileSync(config, JSON.stringify({ port: 8787, auth: { enabled: false, keys: [] }, adapters: {} }), { mode: 0o600 });
    const stub = path.join(home, 'security.sh');
    fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const orgFile = path.join(home, 'org-id');
    fs.writeFileSync(orgFile, ORG, { mode: 0o600 });
    const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data'), KEYSMITH_SECURITY_BIN: stub };
    const r = spawnSync(process.execPath, [CLI, 'source', 'enable', 'kilo-gateway', '--key-ref', 'svc-kilo', '--model', 'vendor/cheap-model', '--models-url', 'http://127.0.0.1:9/none', '--header-ref', `{file:${orgFile}}`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    const text = fs.readFileSync(config, 'utf8');
    const c = JSON.parse(text);
    assert.equal(c.limits.spend.adapters['kilo-gateway'], 25);
    assert.equal(c.adapters['kilo-gateway'].explicitOnly, true);
    assert.equal(c.adapters['kilo-gateway'].headers[HEADER], `{file:${orgFile}}`);
    assert.ok(!text.includes(ORG), 'the org id value is not in the config, only its reference');
    assert.ok(!r.stdout.includes(ORG) && !r.stderr.includes(ORG));
    assert.equal(c.catalogue, undefined);
    assert.deepEqual(c.aliases ?? {}, {});
    const bad = spawnSync(process.execPath, [CLI, 'source', 'enable', 'kilo-gateway', '--as', 'k2', '--key-ref', 'svc-kilo', '--model', 'vendor/cheap-model', '--header-ref', ORG], { env, encoding: 'utf8' });
    assert.notEqual(bad.status, 0, 'a bare value is refused as --header-ref');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
