/**
 * POST /v1/messages/count_tokens passthrough (FAB-1915):
 * verbatim forwarding to the first HTTP leg on the anthropic wire, scope/guard/rate-limit checks,
 * no 4xx failover, 5xx/network failover, and zero token/cost usage rows.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { pickCountTokensFields } from '../src/http-adapter.js';

const KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const SCOPED_KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const MINUTE_KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const DAY_KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const UPSTREAM_KEY_1 = 'sk-ant-api03-' + crypto.randomBytes(24).toString('base64url');
const UPSTREAM_KEY_2 = 'sk-ant-api03-' + crypto.randomBytes(24).toString('base64url');

const seen1 = []; // { url, headers, body }
const seen2 = []; // { url, headers, body }

function makeStub(seen, { label }) {
  return (req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ url: req.url, headers: req.headers, body });
      if (!req.url.endsWith('/messages/count_tokens')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return res.end('{}');
      }
      if (body.model === 'bad-req') {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `${label}: bad model input` } }));
      }
      if (body.model === 'overloaded') {
        res.writeHead(503, { 'content-type': 'application/json', 'retry-after': '5' });
        return res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `${label}: temporarily unavailable` } }));
      }
      const tokens = label === 'stub2' ? 99 : 42;
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ input_tokens: tokens }));
    });
  };
}

let dir, upstream1, upstream2, deadPort, server, base, usage;
const log = [];

const ECHO = `#!/usr/bin/env node
process.stdout.write('echo');
`;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-count-tokens-'));
  const echoBin = path.join(dir, 'echo-cli');
  fs.writeFileSync(echoBin, ECHO, { mode: 0o755 });

  upstream1 = http.createServer(makeStub(seen1, { label: 'stub1' }));
  upstream2 = http.createServer(makeStub(seen2, { label: 'stub2' }));
  const dead = http.createServer(() => {});
  await new Promise((r) => upstream1.listen(0, '127.0.0.1', r));
  await new Promise((r) => upstream2.listen(0, '127.0.0.1', r));
  await new Promise((r) => dead.listen(0, '127.0.0.1', r));
  deadPort = dead.address().port;
  await new Promise((r) => dead.close(r));

  const cfg = {
    auth: {
      enabled: true,
      keys: [
        { key: KEY, label: 'admin' },
        { key: SCOPED_KEY, label: 'scoped-openai', allow: ['oai/*'] },
        { key: MINUTE_KEY, label: 'min-limited', perMinute: 2 },
        { key: DAY_KEY, label: 'day-limited', perDay: 2 },
      ],
    },
    adapters: {
      claude1: {
        kind: 'http',
        wire: 'anthropic',
        baseUrl: `http://127.0.0.1:${upstream1.address().port}/v1`,
        apiKey: UPSTREAM_KEY_1,
        models: ['sonnet', 'bad-req', 'overloaded'],
        modelMap: { sonnet: 'claude-sonnet-4-6' },
      },
      claude2: {
        kind: 'http',
        wire: 'anthropic',
        baseUrl: `http://127.0.0.1:${upstream2.address().port}/v1`,
        apiKey: UPSTREAM_KEY_2,
        models: ['sonnet', 'overloaded'],
        modelMap: { sonnet: 'claude-sonnet-4-6-backup' },
      },
      deadanth: {
        kind: 'http',
        wire: 'anthropic',
        baseUrl: `http://127.0.0.1:${deadPort}/v1`,
        apiKey: UPSTREAM_KEY_1,
        models: ['sonnet'],
      },
      oai: {
        kind: 'http',
        wire: 'openai',
        baseUrl: `http://127.0.0.1:${upstream1.address().port}/v1`,
        apiKey: false,
        models: ['gpt-x'],
      },
      echo: {
        kind: 'cli',
        bin: echoBin,
        args: ['{prompt}'],
        parser: 'raw',
        models: ['x'],
        timeoutMs: 5_000,
      },
    },
    aliases: {
      'mixed-pass': ['echo/x', 'oai/gpt-x', 'claude1/sonnet'],
      'no-count': ['echo/x', 'oai/gpt-x'],
      'two-anth-bad': ['claude1/bad-req', 'claude2/sonnet'],
      'two-anth-503': ['claude1/overloaded', 'claude2/sonnet'],
      'dead-then-ok': ['deadanth/sonnet', 'claude2/sonnet'],
    },
  };

  usage = new UsageLog(path.join(dir, 'usage.jsonl'));
  const gateway = new Gateway(cfg, { log: (m) => log.push(m) });
  server = createServer(gateway, cfg, { usage, log: (m) => log.push(m) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream1.close(r));
  await new Promise((r) => upstream2.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

async function postCount(body, { key = KEY, headers = {}, targetBase = base } = {}) {
  const res = await fetch(`${targetBase}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: {
      'x-api-key': key,
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

test('pickCountTokensFields: keeps only the 6 count_tokens fields and drops generation/relay extras', () => {
  const full = {
    model: 'claude-sonnet-4-6',
    messages: [{ role: 'user', content: 'hi' }],
    system: 'be brief',
    tools: [{ name: 'Read', input_schema: { type: 'object' } }],
    tool_choice: { type: 'auto' },
    thinking: { type: 'enabled', budget_tokens: 1024 },
    max_tokens: 512,
    stream: true,
    temperature: 0.5,
    metadata: { user_id: 'u1' },
    mcp_servers: [{ url: 'https://example.invalid' }],
    extra_key: 123,
  };
  assert.deepEqual(
    Object.keys(pickCountTokensFields(full)).sort(),
    ['messages', 'model', 'system', 'thinking', 'tool_choice', 'tools'],
  );
  assert.deepEqual(pickCountTokensFields(null), {});
  assert.deepEqual(pickCountTokensFields([]), {});
});

test('(a) happy path passthrough: mapped upstream model, adapter x-api-key, anthropic headers, allowed fields only, verbatim response', async () => {
  seen1.length = 0;
  const tools = [{ name: 'Read', description: 'Read file', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }];
  const payload = {
    model: 'claude1/sonnet',
    messages: [{ role: 'user', content: 'hello' }],
    system: 'concise',
    tools,
    tool_choice: { type: 'auto' },
    thinking: { type: 'enabled', budget_tokens: 1024 },
    max_tokens: 256,
    stream: false,
    temperature: 0.2,
    metadata: { user_id: 'u1' },
    mcp_servers: [{ url: 'https://example.invalid' }],
  };
  const r = await postCount(payload, {
    headers: { 'anthropic-beta': 'interleaved-thinking-2025-05-14,oauth-2025-04-20' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('x-keysmith-mode'), 'passthrough');
  assert.match(r.headers.get('content-type') || '', /^application\/json/);
  assert.equal(r.text, JSON.stringify({ input_tokens: 42 }));

  assert.equal(seen1.length, 1);
  const [up] = seen1;
  assert.equal(up.url, '/v1/messages/count_tokens');
  assert.equal(up.headers['x-api-key'], UPSTREAM_KEY_1);
  assert.notEqual(up.headers['x-api-key'], KEY);
  assert.equal(up.headers['anthropic-version'], '2023-06-01');
  assert.equal(up.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14');
  assert.equal(up.body.model, 'claude-sonnet-4-6');
  assert.deepEqual(up.body.messages, payload.messages);
  assert.equal(up.body.system, 'concise');
  assert.deepEqual(up.body.tools, tools);
  assert.deepEqual(up.body.tool_choice, payload.tool_choice);
  assert.deepEqual(up.body.thinking, payload.thinking);
  for (const dropped of ['max_tokens', 'stream', 'temperature', 'metadata', 'mcp_servers']) {
    assert.equal(dropped in up.body, false, `${dropped} must be dropped`);
  }
});

test('(b) CLI-only, openai-wire-only, and mixed alias leg selection', async () => {
  seen1.length = 0;
  for (const model of ['echo/x', 'oai/gpt-x', 'no-count']) {
    const r = await postCount({ model, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 400, `${model}: ${r.text}`);
    assert.equal(r.json?.type, 'error');
    assert.equal(r.json?.error?.type, 'invalid_request_error');
    assert.match(r.json?.error?.message || '', /no leg of .+ can count tokens: count_tokens needs an HTTP source on the anthropic wire/);
  }
  assert.equal(seen1.length, 0, 'stub must never be called when no anthropic HTTP leg exists');

  // Mixed alias [echo/x, oai/gpt-x, claude1/sonnet] skips echo and oai and hits claude1.
  const ok = await postCount({ model: 'mixed-pass', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.headers.get('x-keysmith-mode'), 'passthrough');
  assert.equal(ok.json?.input_tokens, 42);
  assert.equal(seen1.length, 1);
  assert.equal(seen1[0].body.model, 'claude-sonnet-4-6');
});

test('(c) scoped key that may not reach the model is refused with 403 and stub is never called', async () => {
  seen1.length = 0;
  const r = await postCount({ model: 'claude1/sonnet', messages: [{ role: 'user', content: 'hi' }] }, { key: SCOPED_KEY });
  assert.equal(r.status, 403, r.text);
  assert.equal(r.json?.type, 'error');
  assert.equal(r.json?.error?.type, 'permission_error');
  assert.equal(seen1.length, 0);

  const aliasR = await postCount({ model: 'mixed-pass', messages: [{ role: 'user', content: 'hi' }] }, { key: SCOPED_KEY });
  assert.equal(aliasR.status, 403, aliasR.text);
  assert.equal(aliasR.json?.type, 'error');
  assert.equal(seen1.length, 0);
});

test('(d) upstream 400 is passed on as 400 and NO second leg is tried', async () => {
  seen1.length = 0;
  seen2.length = 0;
  const r = await postCount({ model: 'two-anth-bad', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 400, r.text);
  assert.equal(r.json?.type, 'error');
  assert.match(r.json?.error?.message || '', /claude1 400/);
  assert.equal(seen1.length, 1);
  assert.equal(seen2.length, 0, 'second leg must not be tried after 4xx');
});

test('(e) upstream 503 and network error fail over to the second anthropic-wire leg; all-503 returns 503', async () => {
  seen1.length = 0;
  seen2.length = 0;
  const r503 = await postCount({ model: 'two-anth-503', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r503.status, 200, r503.text);
  assert.equal(r503.json?.input_tokens, 99);
  assert.equal(seen1.length, 1);
  assert.equal(seen2.length, 1);
  assert.equal(seen2[0].body.model, 'claude-sonnet-4-6-backup');

  seen2.length = 0;
  const rNet = await postCount({ model: 'dead-then-ok', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(rNet.status, 200, rNet.text);
  assert.equal(rNet.json?.input_tokens, 99);
  assert.equal(seen2.length, 1);

  const rAll503 = await postCount({ model: 'claude1/overloaded', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(rAll503.status, 503, rAll503.text);
  assert.equal(rAll503.json?.type, 'error');
});

test('(f) no usage row with tokens is written for count_tokens requests', () => {
  const rows = usage.tail(100);
  const withTokens = rows.filter((row) => row.usage && (row.usage.input > 0 || row.usage.output > 0 || row.usage.cacheRead > 0 || row.usage.cacheWrite > 0));
  assert.equal(withTokens.length, 0, `unexpected usage rows with tokens: ${JSON.stringify(withTokens)}`);
  const ctRows = rows.filter((row) => row.via === '/v1/messages/count_tokens' || row.route === '/v1/messages/count_tokens');
  assert.equal(ctRows.length, 0, 'count_tokens should not record token/cost usage rows');
});

test('body validation: missing/invalid model or messages returns 400 invalid_request_error without calling stub', async () => {
  seen1.length = 0;
  for (const bad of [
    { messages: [{ role: 'user', content: 'hi' }] },
    { model: 123, messages: [{ role: 'user', content: 'hi' }] },
    { model: '', messages: [{ role: 'user', content: 'hi' }] },
    { model: 'claude1/sonnet' },
    { model: 'claude1/sonnet', messages: 'not-an-array' },
  ]) {
    const r = await postCount(bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.json?.type, 'error');
    assert.equal(r.json?.error?.type, 'invalid_request_error');
  }
  assert.equal(seen1.length, 0);
});

test('secret guard: blocks secrets in block mode and masks secrets in mask mode', async () => {
  const fakeAwsKey = 'AKIA' + 'IOSFODNN7EXAMPLE';
  const msgWithSecret = [{ role: 'user', content: `key=${fakeAwsKey}` }];

  const startGuarded = async (mode) => {
    const subDir = fs.mkdtempSync(path.join(dir, `guard-${mode}-`));
    const cfg = {
      auth: { enabled: true, keys: [KEY] },
      guard: { secrets: mode },
      adapters: {
        claude1: {
          kind: 'http',
          wire: 'anthropic',
          baseUrl: `http://127.0.0.1:${upstream1.address().port}/v1`,
          apiKey: UPSTREAM_KEY_1,
          models: ['sonnet'],
        },
      },
    };
    const u = new UsageLog(path.join(subDir, 'usage.jsonl'));
    const srv = createServer(new Gateway(cfg), cfg, { usage: u, log: () => {} });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return { srv, base: `http://127.0.0.1:${srv.address().port}` };
  };

  const blockGw = await startGuarded('block');
  try {
    seen1.length = 0;
    const r = await postCount({ model: 'claude1/sonnet', messages: msgWithSecret }, { targetBase: blockGw.base });
    assert.equal(r.status, 400, r.text);
    assert.equal(r.json?.type, 'error');
    assert.equal(r.json?.error?.type, 'invalid_request_error');
    assert.match(r.json?.error?.message || '', /aws-access-key/);
    assert.equal(seen1.length, 0, 'blocked request must not reach stub');
  } finally {
    await new Promise((r) => blockGw.srv.close(r));
  }

  const maskGw = await startGuarded('mask');
  try {
    seen1.length = 0;
    const r = await postCount({ model: 'claude1/sonnet', messages: msgWithSecret }, { targetBase: maskGw.base });
    assert.equal(r.status, 200, r.text);
    assert.equal(seen1.length, 1);
    assert.equal(seen1[0].body.messages[0].content, 'key=[REDACTED:aws-access-key]');
    assert.ok(!JSON.stringify(seen1[0].body).includes(fakeAwsKey));
  } finally {
    await new Promise((r) => maskGw.srv.close(r));
  }
});

test('per-key perMinute and perDay limits count count_tokens requests and refuse the 3rd request (429 per minute, 402 a day)', async () => {
  seen1.length = 0;
  for (const key of [MINUTE_KEY, DAY_KEY]) {
    for (let i = 0; i < 2; i++) {
      const ok = await postCount({ model: 'claude1/sonnet', messages: [{ role: 'user', content: 'hi' }] }, { key });
      assert.equal(ok.status, 200, ok.text);
    }
    const callsBefore = seen1.length;
    const refused = await postCount({ model: 'claude1/sonnet', messages: [{ role: 'user', content: 'hi' }] }, { key });
    // The per-minute limit waits seconds: 429. The daily cap waits until local midnight: past
    // fastRefusalSeconds (300 s, so every time but the day's last 5 minutes) a 402 no client retries.
    const midnight = new Date(); midnight.setHours(24, 0, 0, 0);
    const long = key === DAY_KEY && midnight.getTime() - Date.now() > 300_000;
    assert.equal(refused.status, long ? 402 : 429, refused.text);
    assert.equal(refused.json?.type, 'error');
    assert.equal(refused.json?.error?.type, long ? 'quota_exceeded_error' : 'rate_limit_error');
    assert.equal(seen1.length, callsBefore, 'rate-limited request must not reach stub');
  }
});
