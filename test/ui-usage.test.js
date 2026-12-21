/**
 * Read-only usage, spend-cap and request-log screens on the management panel (/ui/api/usage,
 * /ui/api/log, /ui/api/log.csv). Sends a real request through the gateway to a stub upstream
 * and checks every acceptance criterion (K1-K4) plus subscription labels, spend caps, 100-row
 * pagination, CSV formula-injection guarding and auth/boundary rules.
 */
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { fingerprint } from '../src/redact.js';
import { logJson, usageCsv } from '../src/ui/screens-usage.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const ADMIN = 'ks_FAKE_admin_usage_test_0001';
const fpAdmin = `fp:${fingerprint(ADMIN)}`;
const MODEL = 'claude-sonnet-4-5-20250929';
const TARGET = `claude-api/${MODEL}`;
const SUB_MODEL = 'sub-m1';
const PROMPT_MARKER = 'gizli-benzersiz-dize-9f3c1a';

let dir;
let upstream;
let server;
let port;
let usage;
let cookie;
let csrf;
let origin;

function req(method, p, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json: () => json });
        });
      },
    );
    r.on('error', reject);
    r.end(body);
  });
}

async function sendMarker() {
  return req('POST', '/v1/chat/completions', {
    headers: { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: TARGET, messages: [{ role: 'user', content: `yalnız ${PROMPT_MARKER} burada` }], max_tokens: 16 }),
  });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ui-usage-'));

  upstream = http.createServer((rq, rs) => {
    let raw = '';
    rq.on('data', (c) => (raw += c));
    rq.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({
        id: 'chatcmpl-ui-usage',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'tamam' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

  const pricing = {
    [TARGET]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    [`sub-cli/${SUB_MODEL}`]: { input: 3, output: 15 },
  };
  const cfg = {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: true, keys: [{ key: ADMIN, label: 'yonetici', admin: true }] },
    pricing,
    limits: { spend: { 'claude-api': 25 } },
    adapters: {
      'claude-api': {
        kind: 'http',
        wire: 'openai',
        baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
        apiKey: false,
        costBasis: 'metered',
        models: [MODEL],
      },
      'sub-cli': {
        kind: 'cli',
        bin: 'echo',
        args: ['{prompt}'],
        models: [SUB_MODEL],
      },
    },
  };

  usage = new UsageLog(path.join(dir, 'usage.jsonl'), { pricing });
  // Seed two historical failing rows and one current subscription row.
  for (const ts of ['2026-01-02T10:00:00.000Z', '2026-01-02T10:00:01.000Z']) {
    usage.record({
      ts,
      key: fpAdmin,
      label: 'yonetici',
      model: TARGET,
      adapter: 'claude-api',
      kind: 'http',
      status: 'error',
      ms: 90,
      usage: null,
      error: 'upstream yanıt vermedi',
    });
  }
  usage.record({
    ts: new Date().toISOString(),
    key: fpAdmin,
    label: 'yonetici',
    model: `sub-cli/${SUB_MODEL}`,
    adapter: 'sub-cli',
    kind: 'cli',
    status: 'ok',
    ms: 42,
    usage: { input: 100, output: 50 },
    cost: { usd: 0, basis: 'subscription', listUsd: 0.12 },
  });

  server = createServer(new Gateway(cfg, { log: () => {} }), cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  origin = `http://127.0.0.1:${port}`;

  const loginRes = await req('POST', '/ui/login', {
    headers: { origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: `api_key=${encodeURIComponent(ADMIN)}`,
  });
  assert.equal(loginRes.status, 303);
  cookie = (loginRes.headers['set-cookie'] || [])[0]?.split(';')[0] || null;
  assert.ok(cookie);
  csrf = (await req('GET', '/ui/api/session', { headers: { cookie } })).json().csrf;
  assert.ok(csrf);
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (upstream) await new Promise((r) => upstream.close(r));
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('K1: first request-log row reflects the request just sent, and shell script compiles', async () => {
  const sent = await sendMarker();
  assert.equal(sent.status, 200, sent.text);

  const res = await req('GET', '/ui/api/log', { headers: { cookie } });
  assert.equal(res.status, 200, res.text);
  const log = res.json();
  assert.ok(Array.isArray(log.entries) && log.entries.length > 0);
  const first = log.entries[0];
  assert.equal(first.model, TARGET);
  assert.equal(first.status, 'ok');
  assert.equal(typeof first.ms, 'number');
  assert.equal(first.source, 'claude-api');
  assert.equal(first.key, fpAdmin);

  const html = (await req('GET', '/ui', { headers: { cookie } })).text;
  assert.match(html, /Kullanım/);
  assert.match(html, /İstek günlüğü/);
  assert.match(html, /CSV indir/);
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, 'inline script present');
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));
});

test('K2: status=error leaves only error rows, matching keysmith usage --tail --status error, and bad filters are 400', async () => {
  const res = await req('GET', '/ui/api/log?status=error', { headers: { cookie } });
  assert.equal(res.status, 200, res.text);
  const log = res.json();
  assert.ok(log.entries.length >= 2);
  assert.ok(log.entries.every((r) => r.status === 'error'));
  assert.equal(log.entries.some((r) => r.status === 'ok'), false);

  const cli = spawnSync(
    process.execPath,
    [CLI, 'usage', '--tail', '2000', '--status', 'error', '--format', 'json'],
    {
      env: {
        ...process.env,
        HOME: dir,
        KEYSMITH_DATA: dir,
        KEYSMITH_CONFIG: path.join(dir, 'no-such-config.json'),
        KEYSMITH_RATELIMITS_FILE: path.join(dir, 'ratelimits.json'),
      },
      encoding: 'utf8',
    },
  );
  assert.equal(cli.status, 0, cli.stderr);
  const cliEntries = JSON.parse(cli.stdout).entries;
  assert.equal(log.total, cliEntries.length);
  assert.ok(log.total >= 2);

  for (const q of ['status=bogus', 'key=bad', 'min_cost=-1', 'min_ms=abc']) {
    const bad = await req('GET', `/ui/api/log?${q}`, { headers: { cookie } });
    assert.equal(bad.status, 400, q);
  }
});

test('K3: model tab 24h metered cost total equals GET /v1/keysmith/usage?by=model&hours=24', async () => {
  const apiRes = await req('GET', '/v1/keysmith/usage?by=model&hours=24', {
    headers: { authorization: `Bearer ${ADMIN}` },
  });
  assert.equal(apiRes.status, 200, apiRes.text);
  const api = apiRes.json();

  const panelRes = await req('GET', '/ui/api/usage?by=model&hours=24', { headers: { cookie } });
  assert.equal(panelRes.status, 200, panelRes.text);
  const panel = panelRes.json();

  const groupSum = panel.groups.reduce((s, g) => s + (Number(g.meteredUsd) || 0), 0);
  assert.ok(groupSum > 0);
  assert.equal(Number(panel.totals.meteredUsd.toFixed(8)), Number(api.totals.meteredUsd.toFixed(8)));
  assert.equal(Number(panel.totals.meteredUsd.toFixed(8)), Number(groupSum.toFixed(8)));

  for (const q of ['by=adapter&hours=24', 'by=key&hours=168', 'by=model&hours=720']) {
    const r = await req('GET', `/ui/api/usage?${q}`, { headers: { cookie } });
    assert.equal(r.status, 200, q);
    const p = new URLSearchParams(q);
    assert.equal(r.json().by, p.get('by'));
    assert.equal(r.json().hours, Number(p.get('hours')));
  }
});

test('K4: prompt marker never appears in usage, log, CSV or usage.jsonl, and log rows have no body keys', async () => {
  const sent = await sendMarker();
  assert.equal(sent.status, 200, sent.text);

  const usageRes = await req('GET', '/ui/api/usage?by=model&hours=24', { headers: { cookie } });
  const logRes = await req('GET', '/ui/api/log', { headers: { cookie } });
  const csvRes1 = await req('GET', '/ui/api/log.csv', { headers: { cookie } });
  const csvRes2 = await req('GET', '/ui/api/log?format=csv', { headers: { cookie } });

  for (const r of [usageRes, logRes, csvRes1, csvRes2]) {
    assert.equal(r.status, 200);
    assert.equal(r.text.includes(PROMPT_MARKER), false);
  }
  assert.equal(fs.readFileSync(path.join(dir, 'usage.jsonl'), 'utf8').includes(PROMPT_MARKER), false);

  for (const row of logRes.json().entries) {
    assert.equal(/prompt|messages|content|body/i.test(Object.keys(row).join(' ')), false);
  }
});

test('subscription source says "abonelik" instead of $0.00 in usage and log', async () => {
  const usageRes = await req('GET', '/ui/api/usage?by=adapter&hours=24', { headers: { cookie } });
  assert.equal(usageRes.status, 200);
  const { groups } = usageRes.json();
  const sub = groups.find((g) => g.adapter === 'sub-cli');
  const paid = groups.find((g) => g.adapter === 'claude-api');
  assert.ok(sub, 'sub-cli group exists');
  assert.equal(sub.subscription, true);
  assert.equal(sub.meteredText, 'abonelik');
  assert.ok(paid, 'claude-api group exists');
  assert.equal(paid.subscription, false);
  assert.match(paid.meteredText, /^\$/);

  const logRes = await req('GET', '/ui/api/log', { headers: { cookie } });
  assert.equal(logRes.status, 200);
  const subRow = logRes.json().entries.find((e) => e.source === 'sub-cli');
  assert.ok(subRow);
  assert.equal(subRow.costText, 'abonelik');
});

test('spend caps section carries target, spentText with cap, statusText and resetsText', async () => {
  const res = await req('GET', '/ui/api/usage?by=adapter&hours=24', { headers: { cookie } });
  assert.equal(res.status, 200);
  const cap = res.json().spend.find((s) => s.target === 'claude-api');
  assert.ok(cap, 'claude-api spend cap present');
  assert.equal(cap.cap, 25);
  assert.ok(cap.spentText.includes('$25.00'));
  assert.equal(cap.statusText, 'uygun');
  assert.ok(typeof cap.resetsText === 'string' && cap.resetsText.length > 0);
});

test('logJson paginates at 100 rows per page and clamps out-of-range page numbers', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ui-page-'));
  try {
    const u = new UsageLog(path.join(tmp, 'usage.jsonl'));
    for (let i = 0; i < 105; i++) {
      u.record({
        ts: new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString(),
        key: fpAdmin,
        adapter: 'claude-api',
        model: TARGET,
        status: 'ok',
        ms: 10 + i,
        usage: { input: 1, output: 1 },
        cost: { usd: 0.001, basis: 'metered' },
      });
    }
    const p1 = logJson({ usage: u, params: new URLSearchParams('page=1') });
    assert.equal(p1.status, 200);
    assert.equal(p1.payload.total, 105);
    assert.equal(p1.payload.totalPages, 2);
    assert.equal(p1.payload.pageSize, 100);
    assert.equal(p1.payload.page, 1);
    assert.equal(p1.payload.entries.length, 100);

    const p2 = logJson({ usage: u, params: new URLSearchParams('page=2') });
    assert.equal(p2.payload.page, 2);
    assert.equal(p2.payload.entries.length, 5);

    const clamped = logJson({ usage: u, params: new URLSearchParams('page=99') });
    assert.equal(clamped.payload.page, 2);
    assert.equal(clamped.payload.entries.length, 5);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CSV download has exact columns, headers, row count and formula-injection guard', async () => {
  const logRes = await req('GET', '/ui/api/log?status=error', { headers: { cookie } });
  const csvRes = await req('GET', '/ui/api/log.csv?status=error', { headers: { cookie } });
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers['content-type'], /^text\/csv/);
  assert.match(csvRes.headers['content-disposition'], /attachment/);
  assert.match(csvRes.headers['cache-control'], /no-store/);
  const lines = csvRes.text.trim().split('\n');
  assert.equal(lines[0], 'zaman,anahtar,kaynak,model,takma_ad,durum,gecikme_ms,token,maliyet,onbellek_isabeti');
  assert.equal(lines.length, logRes.json().total + 1);

  const csv = usageCsv([
    {
      ts: '2026-01-01T00:00:00.000Z',
      key: 'fp:aaaaaaaa',
      adapter: '=cmd',
      model: '+model',
      alias: '-alias',
      status: '@ok',
      ms: 1,
      usage: { input: 1, output: 1 },
      cost: { usd: 0, basis: 'metered' },
    },
  ]);
  assert.match(csv, /'=cmd/);
  assert.match(csv, /'\+model/);
  assert.match(csv, /'-alias/);
  assert.match(csv, /'@ok/);
});

test('auth, boundary and read-only enforcement on usage/log endpoints', async () => {
  for (const p of ['/ui/api/usage', '/ui/api/log', '/ui/api/log.csv']) {
    assert.equal((await req('GET', p)).status, 401, p);
    assert.equal((await req('GET', p, { headers: { host: 'evil.example' } })).status, 403, p);
    assert.equal((await req('GET', p, { headers: { 'cf-connecting-ip': '1.2.3.4' } })).status, 404, p);
  }
  for (const p of ['/ui/api/usage', '/ui/api/log']) {
    const r = await req('POST', p, {
      headers: { cookie, origin, 'x-csrf-token': csrf, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(r.status, 404, p);
  }
});
