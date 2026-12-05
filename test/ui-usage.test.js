/**
 * The read-only usage, spend and request-log screens (src/ui/screens-usage.js on src/ui/shell.js).
 * A real request goes through the gateway to a stub upstream, then every acceptance check reads
 * the same data the screen reads: `GET /v1/keysmith/usage` and the usage log. The prompt marker
 * is never written to the log, so it must not reach the screen or the CSV.
 */
import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { fingerprint } from '../src/redact.js';
import { renderUsageRoute, renderUsageScreen, usageCsv } from '../src/ui/screens-usage.js';
import { escapeHtml } from '../src/ui/shell.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const mint = () => 'k' + 's_' + crypto.randomBytes(24).toString('base64url');
const MAIN = mint();
const fpMain = `fp:${fingerprint(MAIN)}`;
const MODEL = 'claude-sonnet-4-5-20250929';
const TARGET = `claude-api/${MODEL}`;
const PROMPT_MARKER = 'gizli-benzersiz-dize-9f3c1a';

let dir, upstream, server, base, usage;

function sse(res, body) {
  const answer = 'tamam';
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({
      id: 'chatcmpl-ui',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: answer } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

before(async () => {
  const prevData = process.env.KEYSMITH_DATA;
  const prevConfig = process.env.KEYSMITH_CONFIG;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ui-usage-'));
  process.env.KEYSMITH_DATA = dir;
  process.env.KEYSMITH_CONFIG = path.join(dir, 'no-such-config.json');
  after(() => {
    if (prevData === undefined) delete process.env.KEYSMITH_DATA;
    else process.env.KEYSMITH_DATA = prevData;
    if (prevConfig === undefined) delete process.env.KEYSMITH_CONFIG;
    else process.env.KEYSMITH_CONFIG = prevConfig;
  });

  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
      sse(res, body);
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

  const pricing = { [`claude-api/${MODEL}`]: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
  const cfg = {
    auth: { enabled: true, keys: [MAIN] },
    pricing,
    adapters: {
      'claude-api': {
        kind: 'http',
        wire: 'openai',
        baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
        apiKey: false,
        costBasis: 'metered',
        models: [MODEL],
      },
    },
  };
  usage = new UsageLog(path.join(dir, 'usage.jsonl'), { pricing });
  // Two old failing rows, so the request-log filters have something the live request cannot hide.
  for (const ts of ['2026-01-02T10:00:00.000Z', '2026-01-02T10:00:01.000Z']) {
    usage.record({
      ts,
      key: fpMain,
      label: 'ana',
      model: TARGET,
      adapter: 'claude-api',
      kind: 'http',
      status: 'error',
      ms: 90,
      usage: null,
      error: 'upstream yanıt vermedi',
    });
  }
  server = createServer(new Gateway(cfg, { log: () => {} }), cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (upstream) await new Promise((r) => upstream.close(r));
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

async function get(key, route) {
  const res = await fetch(base + route, { headers: { authorization: `Bearer ${key}` } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, text, json };
}

async function sendMarker() {
  const res = await fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${MAIN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: TARGET, messages: [{ role: 'user', content: `yalnız ${PROMPT_MARKER} burada` }], max_tokens: 16 }),
  });
  const text = await res.text();
  return { status: res.status, text };
}

function route(query) {
  return renderUsageRoute({ url: `http://panel.local/usage?${query}`, usage, cfg: { adapters: { 'claude-api': { kind: 'http' } } } });
}

function firstLogRow(html) {
  const m = /<tr class="log-row"[^>]*>/.exec(html);
  return m ? m[0] : '';
}

test('K1 the first request-log row is the request just sent: its model, status and latency', async () => {
  const sent = await sendMarker();
  assert.equal(sent.status, 200, sent.text);

  const page = route('tab=model&hours=24');
  assert.equal(page.status, 200, page.body);
  const row = firstLogRow(page.body);
  assert.match(row, new RegExp(`data-model="${escapeHtml(escapeHtml(TARGET))}"`));
  assert.match(row, /data-status="ok"/);
  assert.match(row, /data-ms="\d+"/);
  assert.match(page.body, /İstek günlüğü/);
});

test('K2 status=error leaves only failing rows, and the count matches `keysmith usage --tail --status error`', () => {
  const page = route('tab=model&hours=24&status=error');
  assert.equal(page.status, 200, page.body);
  assert.equal(page.body.includes('data-status="ok"'), false, 'an ok row slipped into the error filter');

  const cli = spawnSync(process.execPath, [CLI, 'usage', '--tail', '2000', '--status', 'error', '--format', 'json'], {
    env: { ...process.env, KEYSMITH_DATA: dir, KEYSMITH_CONFIG: path.join(dir, 'no-such-config.json') },
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, cli.stderr);
  const cliEntries = JSON.parse(cli.stdout).entries;
  const count = Number(/data-entry-count="(\d+)"/.exec(page.body)?.[1]);
  assert.equal(count, cliEntries.length);
  assert.ok(count >= 2, 'the two seeded error rows are there');
});

test('K3 the model tab\'s 24h cost total equals the by=model endpoint total', async () => {
  const api = await get(MAIN, '/v1/keysmith/usage?by=model&hours=24');
  assert.equal(api.status, 200, api.text);
  const groupSum = api.json.groups.reduce((sum, g) => sum + (Number(g.meteredUsd) || 0), 0);
  assert.ok(groupSum > 0, 'the sent request is priced');
  assert.equal(Number(api.json.totals.meteredUsd.toFixed(8)), Number(groupSum.toFixed(8)));

  const page = route('tab=model&hours=24');
  const shown = Number(/data-metered-usd="([^"]*)"/.exec(page.body)?.[1]);
  assert.equal(Number(shown.toFixed(8)), Number(groupSum.toFixed(8)));
});

test('K4 the prompt marker is in no screen row, no CSV cell and no usage log line', async () => {
  await sendMarker();
  const screen = route('tab=model&hours=24');
  const csv = route('tab=model&hours=24&format=csv');
  assert.equal(screen.status, 200, screen.body);
  assert.equal(csv.status, 200, csv.body);
  assert.equal(screen.body.includes(PROMPT_MARKER), false);
  assert.equal(csv.body.includes(PROMPT_MARKER), false);
  assert.equal(fs.readFileSync(path.join(dir, 'usage.jsonl'), 'utf8').includes(PROMPT_MARKER), false);
});

test('CSV has the log columns and one line per filtered row', () => {
  const page = route('tab=model&hours=24&status=error');
  const csv = route('tab=model&hours=24&status=error&format=csv');
  const count = Number(/data-entry-count="(\d+)"/.exec(page.body)?.[1]);
  const lines = csv.body.trim().split('\n');
  assert.equal(lines[0], 'zaman,anahtar,kaynak,model,takma_ad,durum,gecikme_ms,token,maliyet,onbellek_isabeti');
  assert.equal(lines.length, count + 1);
});

test('a subscription source says "abonelik", never $0.00, and a metered one keeps its dollars', () => {
  const data = {
    groups: [
      { adapter: 'abone', requests: 3, failures: 0, input: 10, output: 5, meteredUsd: 0, listUsd: 1.5, p50Ms: 10, p95Ms: 20 },
      { adapter: 'ucretli', requests: 1, failures: 1, input: 2, output: 1, meteredUsd: 0.25, listUsd: 0.25, p50Ms: 5, p95Ms: 9 },
    ],
    totals: { requests: 4, failures: 1, input: 12, output: 6, meteredUsd: 0.25, listUsd: 1.75, p50Ms: 10, p95Ms: 20 },
  };
  const html = renderUsageScreen({ data, entries: [], view: { tab: 'adapter', hours: 24 }, adapters: { abone: { kind: 'cli' }, ucretli: { kind: 'http' } } });
  assert.match(html, /abone[\s\S]*?abonelik/);
  assert.match(html, /ucretli[\s\S]*?\$0\.25/);
});

test('a CSV cell cannot start a spreadsheet formula', () => {
  const row = {
    ts: '2026-01-01T00:00:00.000Z',
    key: 'fp:aaaaaaaa',
    adapter: '=cmd',
    model: '+model',
    status: 'ok',
    ms: 1,
    usage: { input: 1, output: 1 },
    cost: { usd: 0, basis: 'metered' },
  };
  const csv = usageCsv([row]);
  assert.match(csv, /'=cmd/);
  assert.match(csv, /'\+model/);
});
