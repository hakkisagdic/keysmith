import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { createMcpServer, createToolRegistry, loadBuiltInTools } from '../src/mcp.js';
import { noteRateLimits, rateLimitsPath, readRateLimits, resetRateLimitsCache } from '../src/ratelimits.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const cleanups = [];

after(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {}
  }
});

function makeSandbox(prefix = 'ks-ratelimits-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const configFile = path.join(root, 'config.json');
  const dataDir = path.join(root, 'data');
  const rateLimitsDir = path.join(root, 'state');
  const rateLimitsFile = path.join(rateLimitsDir, 'ratelimits.json');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return { root, configFile, dataDir, rateLimitsDir, rateLimitsFile };
}

async function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined || vars[k] === null) delete process.env[k];
    else process.env[k] = vars[k];
  }
  resetRateLimitsCache();
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    resetRateLimitsCache();
  }
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server.address()));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function startFakeUpstream(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {}
      hits.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body, hits);
    });
  });
  const addr = await listen(server);
  cleanups.push(() => closeServer(server));
  return { baseUrl: `http://127.0.0.1:${addr.port}/v1`, hits, server };
}

async function startGateway(cfg) {
  const gateway = new Gateway(cfg, { log: () => {} });
  const server = createServer(gateway, cfg, { log: () => {} });
  const addr = await listen(server);
  cleanups.push(() => closeServer(server));
  return { baseUrl: `http://127.0.0.1:${addr.port}`, gateway, server };
}

function sseChatReply(res, headers, text = 'ok') {
  res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: text } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

test('contract shape, 0600 permissions, no tmp leftover, and raw_headers filtering on chat/completions', async () => {
  const sb = makeSandbox();
  const up = await startFakeUpstream((req, res) => {
    if (req.url.endsWith('/chat/completions')) {
      return sseChatReply(res, {
        'x-ratelimit-limit-requests': '1000',
        'x-ratelimit-remaining-requests': '999',
        'x-ratelimit-reset-requests': '6m0s',
        'x-ratelimit-limit-tokens': '100000',
        'x-ratelimit-remaining-tokens': '99500',
        'x-ratelimit-reset-tokens': '32216s',
        'x-request-id': 'req_123',
        'set-cookie': 'session=secret_cookie_val',
      });
    }
    res.writeHead(404);
    res.end();
  });

  await withEnv({ KEYSMITH_RATELIMITS_FILE: sb.rateLimitsFile }, async () => {
    const gw = await startGateway({
      auth: { enabled: false },
      adapters: {
        evren: { kind: 'http', wire: 'openai', baseUrl: up.baseUrl, apiKey: false, models: ['evren-chat'] },
      },
    });

    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'evren/evren-chat',
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });
    assert.equal(res.status, 200);
    await res.json();

    assert.equal(fs.existsSync(sb.rateLimitsFile), true);
    const stat = fs.statSync(sb.rateLimitsFile);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(sb.rateLimitsDir), ['ratelimits.json']);

    const doc = JSON.parse(fs.readFileSync(sb.rateLimitsFile, 'utf8'));
    assert.deepEqual(Object.keys(doc), ['evren']);
    const entry = doc.evren;
    assert.equal(entry.source, 'evren');
    assert.equal(entry.model, 'evren-chat');
    assert.match(entry.captured_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(entry.limit_requests, 1000);
    assert.equal(entry.remaining_requests, 999);
    assert.equal(entry.reset_requests, '6m0s');
    assert.equal(entry.limit_tokens, 100000);
    assert.equal(entry.remaining_tokens, 99500);
    assert.equal(entry.reset_tokens, '32216s');
    assert.deepEqual(entry.raw_headers, {
      'x-ratelimit-limit-requests': '1000',
      'x-ratelimit-limit-tokens': '100000',
      'x-ratelimit-remaining-requests': '999',
      'x-ratelimit-remaining-tokens': '99500',
      'x-ratelimit-reset-requests': '6m0s',
      'x-ratelimit-reset-tokens': '32216s',
    });
    assert.equal('x-request-id' in entry.raw_headers, false);
    assert.equal('set-cookie' in entry.raw_headers, false);
  });
});

test('429 with retry-after is still recorded on upstream response and via direct noteRateLimits', async () => {
  const sb = makeSandbox();
  const up = await startFakeUpstream((req, res) => {
    res.writeHead(429, {
      'content-type': 'application/json',
      'retry-after': '32216',
      'x-ratelimit-limit-requests': '500',
      'x-ratelimit-remaining-requests': '0',
      'x-ratelimit-reset-requests': '32216s',
    });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  });

  await withEnv({ KEYSMITH_RATELIMITS_FILE: sb.rateLimitsFile }, async () => {
    const gw = await startGateway({
      auth: { enabled: false },
      adapters: {
        evren: { kind: 'http', wire: 'openai', baseUrl: up.baseUrl, apiKey: false },
      },
    });

    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'evren/m1',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });
    assert.equal(res.status, 429);
    await res.text();

    const doc = readRateLimits(sb.rateLimitsFile);
    assert.equal(doc.evren.remaining_requests, 0);
    assert.equal(doc.evren.limit_requests, 500);
    assert.equal(doc.evren.reset_requests, '32216s');
    assert.equal(doc.evren.raw_headers['retry-after'], '32216');

    const ok = noteRateLimits(
      'direct_src',
      'm2',
      new Headers({
        'x-ratelimit-remaining-requests': '0',
        'retry-after': '120',
      }),
    );
    assert.equal(ok, true);
    const doc2 = readRateLimits(sb.rateLimitsFile);
    assert.equal(doc2.direct_src.remaining_requests, 0);
    assert.equal(doc2.direct_src.raw_headers['retry-after'], '120');
  });
});

test('embeddings route (/v1/embeddings) records x-ratelimit-* on 200 and 429', async () => {
  const sb = makeSandbox();
  let mode = 'ok';
  const up = await startFakeUpstream((req, res, body) => {
    if (!req.url.endsWith('/embeddings')) {
      res.writeHead(404);
      return res.end();
    }
    if (mode === '429') {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '32216',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '32216s',
      });
      return res.end(JSON.stringify({ error: { message: 'quota exhausted' } }));
    }
    res.writeHead(200, {
      'content-type': 'application/json',
      'x-ratelimit-limit-requests': '200',
      'x-ratelimit-remaining-requests': '199',
      'x-ratelimit-reset-requests': '1m0s',
      'x-ratelimit-limit-tokens': '50000',
      'x-ratelimit-remaining-tokens': '49900',
      'x-ratelimit-reset-tokens': '1m0s',
    });
    res.end(
      JSON.stringify({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
        model: body.model,
        usage: { prompt_tokens: 10, total_tokens: 10 },
      }),
    );
  });

  await withEnv({ KEYSMITH_RATELIMITS_FILE: sb.rateLimitsFile }, async () => {
    const gw = await startGateway({
      auth: { enabled: false },
      adapters: {
        evren: {
          kind: 'http',
          wire: 'openai',
          baseUrl: up.baseUrl,
          apiKey: false,
          modelMap: { 'embed-alias': 'evren-embed-v1' },
        },
      },
    });

    const r1 = await fetch(`${gw.baseUrl}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'evren/embed-alias', input: 'hello world' }),
    });
    assert.equal(r1.status, 200);
    await r1.json();

    const afterOk = readRateLimits(sb.rateLimitsFile);
    assert.equal(afterOk.evren.source, 'evren');
    assert.equal(afterOk.evren.model, 'evren-embed-v1');
    assert.equal(afterOk.evren.remaining_requests, 199);
    assert.equal(afterOk.evren.remaining_tokens, 49900);

    mode = '429';
    const r2 = await fetch(`${gw.baseUrl}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'evren/embed-alias', input: 'hello again' }),
    });
    assert.equal(r2.status, 429);
    await r2.text();

    const after429 = readRateLimits(sb.rateLimitsFile);
    assert.equal(after429.evren.remaining_requests, 0);
    assert.equal(after429.evren.reset_requests, '32216s');
    assert.equal(after429.evren.raw_headers['retry-after'], '32216');
  });
});

test('tool-relay rawChat and rawMessages record x-ratelimit-* headers', async () => {
  const sb = makeSandbox();
  const oaiUp = await startFakeUpstream((req, res, body) => {
    if (req.url.endsWith('/chat/completions')) {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-ratelimit-limit-requests': '80',
        'x-ratelimit-remaining-requests': '79',
        'x-ratelimit-reset-requests': '10s',
      });
      return res.end(
        JSON.stringify({
          id: 'chatcmpl_1',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
      );
    }
    res.writeHead(404);
    res.end();
  });

  const anthUp = await startFakeUpstream((req, res, body) => {
    if (req.url.endsWith('/messages')) {
      res.writeHead(429, {
        'content-type': 'application/json',
        'retry-after': '45',
        'x-ratelimit-limit-requests': '40',
        'x-ratelimit-remaining-requests': '0',
        'x-ratelimit-reset-requests': '45s',
      });
      return res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'busy' } }));
    }
    res.writeHead(404);
    res.end();
  });

  await withEnv({ KEYSMITH_RATELIMITS_FILE: sb.rateLimitsFile }, async () => {
    const gw = await startGateway({
      auth: { enabled: false },
      adapters: {
        oai_relay: { kind: 'http', wire: 'openai', baseUrl: oaiUp.baseUrl, apiKey: false },
        anth_relay: { kind: 'http', wire: 'anthropic', baseUrl: anthUp.baseUrl, apiKey: false },
      },
    });

    const r1 = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'oai_relay/gpt-x',
        messages: [{ role: 'user', content: 'use tool' }],
        tools: [{ type: 'function', function: { name: 'ping', parameters: { type: 'object', properties: {} } } }],
      }),
    });
    assert.equal(r1.status, 200);
    await r1.json();

    const r2 = await fetch(`${gw.baseUrl}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'anth_relay/claude-x',
        max_tokens: 64,
        messages: [{ role: 'user', content: 'use tool' }],
        tools: [{ name: 'ping', description: 'ping', input_schema: { type: 'object', properties: {} } }],
      }),
    });
    assert.equal(r2.status, 429);
    await r2.text();

    const doc = readRateLimits(sb.rateLimitsFile);
    assert.equal(doc.oai_relay.remaining_requests, 79);
    assert.equal(doc.oai_relay.limit_requests, 80);
    assert.equal(doc.anth_relay.remaining_requests, 0);
    assert.equal(doc.anth_relay.raw_headers['retry-after'], '45');
  });
});

test('no x-ratelimit-* headers leaves file absent or untouched, and absent single header sets null', async () => {
  const sb = makeSandbox();
  let mode = 'no_headers';
  const up = await startFakeUpstream((req, res) => {
    if (mode === 'no_headers') {
      return sseChatReply(res, { 'x-custom': '1' });
    }
    if (mode === 'partial') {
      return sseChatReply(res, { 'x-ratelimit-remaining-requests': '42' });
    }
    res.writeHead(404);
    res.end();
  });

  await withEnv({ KEYSMITH_RATELIMITS_FILE: sb.rateLimitsFile }, async () => {
    const gw = await startGateway({
      auth: { enabled: false },
      adapters: {
        src_a: { kind: 'http', wire: 'openai', baseUrl: up.baseUrl, apiKey: false },
      },
    });

    const r1 = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'src_a/m1', messages: [{ role: 'user', content: '1' }] }),
    });
    assert.equal(r1.status, 200);
    await r1.json();
    assert.equal(fs.existsSync(sb.rateLimitsFile), false);

    mode = 'partial';
    const r2 = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'src_a/m1', messages: [{ role: 'user', content: '2' }] }),
    });
    assert.equal(r2.status, 200);
    await r2.json();

    const beforeRaw = fs.readFileSync(sb.rateLimitsFile, 'utf8');
    const doc = JSON.parse(beforeRaw);
    assert.equal(doc.src_a.remaining_requests, 42);
    assert.equal(doc.src_a.limit_requests, null);
    assert.equal(doc.src_a.reset_requests, null);
    assert.equal(doc.src_a.limit_tokens, null);
    assert.equal(doc.src_a.remaining_tokens, null);
    assert.equal(doc.src_a.reset_tokens, null);

    mode = 'no_headers';
    const r3 = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'src_a/m1', messages: [{ role: 'user', content: '3' }] }),
    });
    assert.equal(r3.status, 200);
    await r3.json();
    assert.equal(fs.readFileSync(sb.rateLimitsFile, 'utf8'), beforeRaw);
  });
});

test('API keys and request/response bodies never appear in ratelimits.json, two sources coexist, and unwritable dir never fails request', async () => {
  const sb = makeSandbox();
  const sentinelKey = ['sk', 'test', 'sentinel', '998877665544'].join('-');
  const sentinelReqBody = 'SENTINEL_REQ_BODY_XYZ_12345';
  const sentinelResBody = 'SENTINEL_RES_BODY_ABC_67890';

  const upA = await startFakeUpstream((req, res) => {
    if (req.url.endsWith('/embeddings')) {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '94',
      });
      return res.end(JSON.stringify({
        object: 'list',
        data: [{ object: 'embedding', index: 0, embedding: [0.1] }],
        model: 'm1',
        usage: { prompt_tokens: 1, total_tokens: 1 },
      }));
    }
    sseChatReply(
      res,
      {
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '95',
        'x-ratelimit-reset-requests': '30s',
      },
      sentinelResBody,
    );
  });
  const upB = await startFakeUpstream((req, res) => {
    sseChatReply(res, {
      'x-ratelimit-limit-requests': '50',
      'x-ratelimit-remaining-requests': '49',
      'x-ratelimit-reset-requests': '10s',
    });
  });

  await withEnv({ KEYSMITH_RATELIMITS_FILE: sb.rateLimitsFile }, async () => {
    const gw = await startGateway({
      auth: { enabled: false },
      adapters: {
        alpha: { kind: 'http', wire: 'openai', baseUrl: upA.baseUrl, apiKey: sentinelKey },
        beta: { kind: 'http', wire: 'openai', baseUrl: upB.baseUrl, apiKey: sentinelKey },
      },
    });

    const ra = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'alpha/m1', messages: [{ role: 'user', content: sentinelReqBody }] }),
    });
    assert.equal(ra.status, 200);
    await ra.json();

    const rb = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'beta/m2', messages: [{ role: 'user', content: 'second' }] }),
    });
    assert.equal(rb.status, 200);
    await rb.json();

    const rawFile = fs.readFileSync(sb.rateLimitsFile, 'utf8');
    assert.equal(rawFile.includes(sentinelKey), false);
    assert.equal(rawFile.includes(sentinelReqBody), false);
    assert.equal(rawFile.includes(sentinelResBody), false);

    const parsed = JSON.parse(rawFile);
    assert.deepEqual(Object.keys(parsed).sort(), ['alpha', 'beta']);
    assert.equal(parsed.alpha.remaining_requests, 95);
    assert.equal(parsed.beta.remaining_requests, 49);
  });

  // Unwritable directory: parent path is an existing regular file.
  const blocker = path.join(sb.root, 'blocker-file');
  fs.writeFileSync(blocker, 'not-a-directory\n', { mode: 0o600 });
  const unwritableTarget = path.join(blocker, 'ratelimits.json');

  await withEnv({ KEYSMITH_RATELIMITS_FILE: unwritableTarget }, async () => {
    const gw = await startGateway({
      auth: { enabled: false },
      adapters: {
        alpha: { kind: 'http', wire: 'openai', baseUrl: upA.baseUrl, apiKey: sentinelKey },
      },
    });
    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'alpha/m1', messages: [{ role: 'user', content: 'ok' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.choices[0].message.content, sentinelResBody);

    const embRes = await fetch(`${gw.baseUrl}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'alpha/m1', input: 'ok' }),
    });
    assert.equal(embRes.status, 200);
    const embBody = await embRes.json();
    assert.deepEqual(embBody.data[0].embedding, [0.1]);
  });
});

test('MCP keysmith_usage, CLI usage, and CLI status expose limits read-only with zero extra upstream requests', async () => {
  const sb = makeSandbox();
  const up = await startFakeUpstream((req, res) => {
    sseChatReply(res, {
      'x-ratelimit-limit-requests': '1000',
      'x-ratelimit-remaining-requests': '987',
      'x-ratelimit-reset-requests': '6m0s',
      'x-ratelimit-limit-tokens': '200000',
      'x-ratelimit-remaining-tokens': '199000',
      'x-ratelimit-reset-tokens': '1h0m0s',
    });
  });

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: false },
    adapters: {
      evren: { kind: 'http', wire: 'openai', baseUrl: up.baseUrl, apiKey: false },
    },
    aliases: {},
  };
  fs.writeFileSync(sb.configFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });

  await withEnv(
    {
      KEYSMITH_RATELIMITS_FILE: sb.rateLimitsFile,
      KEYSMITH_CONFIG: sb.configFile,
      KEYSMITH_DATA: sb.dataDir,
    },
    async () => {
      const gw = await startGateway(cfg);
      const r = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'evren/evren-1', messages: [{ role: 'user', content: 'ping' }] }),
      });
      assert.equal(r.status, 200);
      await r.json();
      assert.equal(up.hits.length, 1);

      const reg = createToolRegistry();
      await loadBuiltInTools(reg);
      const replies = [];
      const mcp = createMcpServer({
        registry: reg,
        configFile: sb.configFile,
        dataDir: sb.dataDir,
        send: (m) => replies.push(m),
      });

      await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'keysmith_usage', arguments: {} } });
      await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'keysmith_usage', arguments: { source: 'evren' } } });

      const full = replies[0].result.structuredContent;
      assert.equal(full.ok, true);
      assert.equal(full.limits.evren.remaining_requests, 987);
      assert.equal(full.limits.evren.limit_requests, 1000);
      const evrenSource = full.sources.find((s) => s.id === 'evren');
      assert.equal(evrenSource.limits.remaining_tokens, 199000);

      const filtered = replies[1].result.structuredContent;
      assert.deepEqual(Object.keys(filtered.limits), ['evren']);

      const cliEnv = {
        ...process.env,
        HOME: sb.root,
        KEYSMITH_CONFIG: sb.configFile,
        KEYSMITH_DATA: sb.dataDir,
        KEYSMITH_RATELIMITS_FILE: sb.rateLimitsFile,
      };
      const usageTable = spawnSync(process.execPath, [CLI, 'usage'], { env: cliEnv, encoding: 'utf8' });
      assert.equal(usageTable.status, 0, usageTable.stderr);
      assert.match(usageTable.stdout, /limits:/);
      assert.match(usageTable.stdout, /evren\s+987\/1000 req/);

      const usageJson = spawnSync(process.execPath, [CLI, 'usage', '--format', 'json'], { env: cliEnv, encoding: 'utf8' });
      assert.equal(usageJson.status, 0, usageJson.stderr);
      const parsedJson = JSON.parse(usageJson.stdout);
      assert.equal(parsedJson.limits.evren.remaining_requests, 987);

      const statusOut = spawnSync(process.execPath, [CLI, 'status'], { env: cliEnv, encoding: 'utf8' });
      assert.equal(statusOut.status, 0, statusOut.stderr);
      assert.match(statusOut.stdout, /limits\s*:\s*evren\s+987\/1000 req/);

      assert.equal(up.hits.length, 1, 'read surfaces must never send upstream requests');
    },
  );
});

test('default rateLimitsPath() honors HOME/.polyctl/keysmith/ratelimits.json when KEYSMITH_RATELIMITS_FILE is unset', async () => {
  await withEnv({ KEYSMITH_RATELIMITS_FILE: null }, () => {
    const p = rateLimitsPath();
    assert.equal(p, path.join(os.homedir(), '.polyctl', 'keysmith', 'ratelimits.json'));
  });
});
