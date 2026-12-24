/**
 * keysmith's view of keyflip's provider usage panel (src/quota-view.js): `keysmith quota --json`,
 * MCP keysmith_quota and the status page's "Kota" section read a fake keyflipd (an http server on
 * 127.0.0.1 serving /v1/usage and /v1/pace); with keyflipd stopped they give keysmith's own numbers
 * and the reason. routing.respectQuota passes an out source by in aliases and auto/* only.
 * Nothing here talks to a real keyflipd or touches the real config: HOME is a temp folder.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { createMcpServer, createToolRegistry, loadBuiltInTools } from '../src/mcp.js';
import { QuotaHint, cleanRow, keyflipUrl, providerOf, quotaReport, readKeyflip, sourceVerdict } from '../src/quota-view.js';
import { UsageLog, formatUsageTable } from '../src/usage.js';
import { fingerprint } from '../src/redact.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const NOW = Date.parse('2026-12-02T08:00:00Z');
const LATER = '2026-12-02T12:00:00Z';
const cleanups = [];
after(async () => {
  for (const fn of cleanups.reverse()) {
    try {
      await fn();
    } catch {}
  }
});

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-quota-'));
  cleanups.push(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return { root, configFile: path.join(root, 'config.json'), dataDir };
}

const row = (f) => ({ account: 'default', pool: 'default', used: null, left: null, unit: 'pct', resetsAt: null, source: 'keyflip', ageSeconds: 0, state: 'unknown', ...f });

/**
 * keyflip's panel as keyflipd serves it: a Claude account each out, ok and resting, a keysmith source out.
 * `resetsAt` is the windows' reset time; the unit tests pass `now: NOW` and keep LATER, while a test that
 * runs the CLI (real clock) passes a reset time after the real now so the out rows still count.
 */
function panel(resetsAt = LATER) {
  const rows = [
    row({ provider: 'claude', account: 'one', pool: '5h', used: 100, left: 0, resetsAt, source: 'live', state: 'out' }),
    row({ provider: 'claude', account: 'two', pool: '5h', used: 30, left: 70, resetsAt, source: 'live', state: 'ok' }),
    row({ provider: 'groq', account: 'groq', pool: 'requests', used: 100, left: 0, resetsAt, source: 'keysmith', state: 'out' }),
    row({ provider: 'mistral', account: 'mistral', pool: '-', source: 'keysmith', reason: 'the recorded x-ratelimit headers carry no limit' }),
    row({ provider: 'qoder', reason: 'codexbar not installed (brew install steipete/tap/codexbar)', source: 'codexbar' }),
  ];
  return { at: '2026-12-02T07:59:00Z', codexbar: { installed: false }, rows, providers: [{ id: 'claude', label: 'Claude', state: 'out', critical: rows[0] }] };
}
const PACE = { at: '2026-12-02T07:59:00Z', accounts: [{ account: 'one', recommendation: 'rest', reason: 'out' }, { account: 'two', recommendation: 'rest', reason: 'burning fast' }], next: null };

/** A fake keyflipd on 127.0.0.1: `answer(url)` returns [status, body]. */
async function fakeKeyflipd(answer = (u) => (u === '/v1/usage' ? [200, panel()] : u === '/v1/pace' ? [200, PACE] : [404, 'not found'])) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    const [status, body] = answer(req.url);
    res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const close = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
  cleanups.push(close);
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close };
}

/** A port nothing listens on: a server opened, then closed. */
async function closedPort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return `http://127.0.0.1:${port}`;
}

function writeUsage(dataDir) {
  const ts = new Date(Date.now() - 3600_000).toISOString();
  const lines = [
    { ts, adapter: 'groq', model: 'groq/llama', status: 'ok', ms: 100, usage: { input: 10, output: 5 } },
    { ts, adapter: 'groq', model: 'groq/llama', status: 'error', ms: 50, usage: null, error: 'boom' },
    { ts, adapter: 'claude', model: 'claude/sonnet', status: 'ok', ms: 900, usage: { input: 100, output: 40 } },
  ];
  fs.writeFileSync(path.join(dataDir, 'usage.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', { mode: 0o600 });
}

const CFG_ADAPTERS = {
  claude: { kind: 'cli', bin: 'claude', args: ['-p', '{prompt}'], parser: 'raw' },
  groq: { kind: 'http', wire: 'openai', baseUrl: 'https://api.groq.com/openai/v1', apiKey: '{env:GROQ_API_KEY}' },
  mistral: { kind: 'http', wire: 'openai', baseUrl: 'https://api.mistral.ai/v1', apiKey: '{env:MISTRAL_API_KEY}' },
};

/* ------------------------------------------------------------------------ unit */

test('keyflipUrl: the default, an override, and a non-loopback address refused', () => {
  assert.deepEqual(keyflipUrl(null, {}), { url: 'http://127.0.0.1:47821' });
  assert.deepEqual(keyflipUrl({ keyflip: { url: 'http://localhost:5000/x' } }, {}), { url: 'http://localhost:5000' });
  assert.equal(keyflipUrl(null, { KEYSMITH_KEYFLIP_URL: 'http://[::1]:9' }).url, 'http://[::1]:9');
  for (const bad of ['http://10.0.0.2:47821', 'https://127.0.0.1:47821', 'http://u:p@127.0.0.1:1', 'not a url']) {
    const r = keyflipUrl(null, { KEYSMITH_KEYFLIP_URL: bad });
    assert.equal(r.url, null, bad);
    assert.match(r.error, /loopback|not a URL/);
  }
});

test('cleanRow keeps only the panel fields and redacts a secret-shaped value', () => {
  const secret = 'sk-' + 'a'.repeat(40);
  const r = cleanRow({ provider: 'groq', account: 'groq', reason: `key ${secret} failed`, apiKey: secret, used: NaN, extra: { x: 1 } });
  assert.deepEqual(Object.keys(r).sort(), ['account', 'provider', 'reason', 'used']);
  assert.equal(r.used, null);
  assert.doesNotMatch(JSON.stringify(r), /sk-a{40}/);
  assert.equal(cleanRow({ provider: 'x', account: 'someone@example.com' }).account, '<email>');
  assert.equal(cleanRow({ account: 'x' }), null, 'a row without a provider is dropped');
});

test('providerOf: by CLI binary, by host, by quotaProvider; unknown is null', () => {
  assert.equal(providerOf('claude', { kind: 'cli', bin: '/opt/bin/claude' }), 'claude');
  assert.equal(providerOf('agy', { kind: 'cli', bin: 'agy' }), 'antigravity');
  assert.equal(providerOf('kiro-emu', { kind: 'cli', bin: '/opt/kiro/bin/kiro-cli' }), 'kiro');
  assert.equal(providerOf('claude-api', { kind: 'http', baseUrl: 'https://api.anthropic.com/v1' }), 'api');
  assert.equal(providerOf('tokenrouter-2', { kind: 'http', baseUrl: 'https://api.tokenrouter.com/v1' }), 'tokenrouter');
  assert.equal(providerOf('x', { kind: 'cli', bin: 'evren' }), null);
  assert.equal(providerOf('x', { kind: 'cli', bin: 'evren', quotaProvider: 'codex' }), 'codex');
  assert.equal(providerOf('claude', { kind: 'cli', bin: 'claude', quotaProvider: 'none' }), null);
});

test('sourceVerdict: a keysmith source row out skips; a provider skips only when every account is out or resting', () => {
  const view = { ok: true, rows: panel().rows, pace: { accounts: [] } };
  const now = NOW;
  const groq = sourceVerdict('groq', CFG_ADAPTERS.groq, view, { now });
  assert.equal(groq.match, 'source');
  assert.equal(groq.skip, true);
  assert.match(groq.reason, /groq groq requests: out/);
  assert.equal(sourceVerdict('mistral', CFG_ADAPTERS.mistral, view, { now }).skip, false, 'no reading never skips');
  const claude = sourceVerdict('claude', CFG_ADAPTERS.claude, view, { now });
  assert.deepEqual([claude.match, claude.state, claude.skip], ['provider', 'out', false], 'account two is ok');
  const resting = sourceVerdict('claude', CFG_ADAPTERS.claude, { ...view, pace: PACE }, { now });
  assert.equal(resting.skip, true, 'one out, the other resting by pace');
  assert.match(resting.reason, /two: pace says rest/);
  // A window that reset since the reading says nothing about now.
  const after = sourceVerdict('groq', CFG_ADAPTERS.groq, view, { now: Date.parse(LATER) + 1 });
  assert.equal(after.skip, false);
  assert.equal(sourceVerdict('groq', CFG_ADAPTERS.groq, { ok: false, reason: 'down' }, { now }).skip, false);
});

test('sourceVerdict: an out row with no reset time stops counting after STALE_ROW_S; e-mail accounts are not merged', () => {
  const out = (f) => row({ provider: 'groq', account: 'groq', pool: 'requests', used: 100, left: 0, source: 'keysmith', state: 'out', ...f });
  assert.equal(sourceVerdict('groq', CFG_ADAPTERS.groq, { ok: true, rows: [out({ ageSeconds: 60 })] }, { now: NOW }).skip, true);
  assert.equal(sourceVerdict('groq', CFG_ADAPTERS.groq, { ok: true, rows: [out({ ageSeconds: 7200 })] }, { now: NOW }).skip, false);
  // Two Claude accounts named by e-mail print alike (<email>) but are two accounts: one ok keeps the CLI in.
  const rows = [
    row({ provider: 'claude', account: 'first@example.com', pool: '5h', used: 100, left: 0, resetsAt: LATER, state: 'out' }),
    row({ provider: 'claude', account: 'second@example.org', pool: '5h', used: 10, left: 90, resetsAt: LATER, state: 'ok' }),
  ].map(cleanRow);
  assert.deepEqual(rows.map((r) => r.account), ['<email>', '<email>']);
  assert.equal(JSON.stringify(rows).includes('accountKey'), false, 'the grouping key never reaches output');
  assert.equal(sourceVerdict('claude', CFG_ADAPTERS.claude, { ok: true, rows }, { now: NOW }).skip, false);
});

test('readKeyflip does not follow a redirect off loopback', async () => {
  const target = await fakeKeyflipd();
  const redirecting = http.createServer((req, res) => {
    res.writeHead(302, { location: `${target.url}${req.url}` });
    res.end();
  });
  await new Promise((r) => redirecting.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => { redirecting.closeAllConnections?.(); redirecting.close(r); }));
  const r = await readKeyflip({ env: { KEYSMITH_KEYFLIP_URL: `http://127.0.0.1:${redirecting.address().port}` } });
  assert.equal(r.ok, false);
  assert.deepEqual(target.hits, [], 'the redirect target was never asked');
});

/* ------------------------------------------------------------------ reading */

test('readKeyflip against a fake keyflipd: the rows as served, pace, and only GETs', async () => {
  const kf = await fakeKeyflipd();
  const r = await readKeyflip({ env: { KEYSMITH_KEYFLIP_URL: kf.url } });
  assert.equal(r.ok, true);
  assert.equal(r.rows.length, panel().rows.length);
  assert.deepEqual(r.rows[0], panel().rows[0]);
  assert.equal(r.pace.accounts[0].recommendation, 'rest');
  assert.deepEqual(kf.hits.sort(), ['GET /v1/pace', 'GET /v1/usage']);
});

test('readKeyflip with keyflipd stopped, or not serving the panel: ok false with a clear reason', async () => {
  const down = await readKeyflip({ env: { KEYSMITH_KEYFLIP_URL: await closedPort() } });
  assert.equal(down.ok, false);
  assert.match(down.reason, /keyflipd is not running .*keyflip daemon start/);
  const old = await fakeKeyflipd(() => [404, 'not found']);
  const r404 = await readKeyflip({ env: { KEYSMITH_KEYFLIP_URL: old.url } });
  assert.match(r404.reason, /HTTP 404/);
  const junk = await fakeKeyflipd(() => [200, { hello: 1 }]);
  assert.match((await readKeyflip({ env: { KEYSMITH_KEYFLIP_URL: junk.url } })).reason, /did not return keyflip's usage panel/);
  const noPace = await fakeKeyflipd((u) => (u === '/v1/usage' ? [200, panel()] : [500, 'failed']));
  const np = await readKeyflip({ env: { KEYSMITH_KEYFLIP_URL: noPace.url } });
  assert.equal(np.ok, true);
  assert.equal(np.pace, null);
  assert.match(np.paceReason, /\/v1\/pace answered HTTP 500/);
});

test('quotaReport: keyflip rows plus own numbers; keyflipd down keeps own numbers and the reason', () => {
  const stats = { groups: [{ adapter: 'groq', requests: 2, failures: 1, refused: 0, tokens: {}, input: 10, output: 5, unknownUsage: 1 }] };
  const rateLimits = { groq: { captured_at: '2026-12-02T07:00:00Z', remaining_requests: 0, limit_requests: 30, raw_headers: { 'x-ratelimit-limit-requests': '30' } } };
  const credits = [{ adapters: ['kiro'], reading: { used: 500, limit: 1000, ratio: 0.5, resetsOn: '2026-12-31' }, readAt: '2026-12-02T07:00:00Z' }];
  const cfg = { adapters: { ...CFG_ADAPTERS, kiro: { kind: 'cli', bin: 'kiro-cli' } }, routing: { respectQuota: true } };
  const up = quotaReport({ cfg, keyflip: { ok: true, url: 'http://127.0.0.1:1', at: 'x', rows: panel().rows, providers: [], pace: null }, stats, rateLimits, credits, now: NOW });
  assert.equal(up.rows.length, 5);
  const g = up.sources.find((s) => s.source === 'groq');
  assert.deepEqual([g.requests, g.failures, g.tokens.total], [2, 1, 15]);
  assert.deepEqual([g.rateLimit.remainingRequests, g.rateLimit.limitRequests], [0, 30]);
  assert.equal(g.rateLimit.raw_headers, undefined, 'only the parsed fields');
  assert.equal(g.quota.skip, true);
  assert.deepEqual(up.sources.find((s) => s.source === 'kiro').credits, { used: 500, limit: 1000, ratio: 0.5, resetsOn: '2026-12-31', readAt: '2026-12-02T07:00:00Z' });
  const down = quotaReport({ cfg, keyflip: { ok: false, url: 'http://127.0.0.1:1', at: 'x', reason: 'keyflipd is not running' }, stats, rateLimits, now: NOW });
  assert.deepEqual([down.keyflip.ok, down.keyflip.reason, down.rows.length], [false, 'keyflipd is not running', 0]);
  assert.equal(down.sources.find((s) => s.source === 'groq').requests, 2);
  assert.equal(down.sources.find((s) => s.source === 'groq').quota.skip, false);
  const off = quotaReport({ cfg: { adapters: CFG_ADAPTERS }, keyflip: { ok: true, rows: panel().rows }, now: NOW });
  assert.equal(off.sources.find((s) => s.source === 'groq').quota.skip, false, 'respectQuota off: nothing is passed by');
  assert.equal(off.routing.respectQuota, false);
});

/* ------------------------------------------------------------- CLI and MCP */

function runCli(args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('keysmith quota --json: keyflip rows plus per-source numbers; with keyflipd stopped, own numbers and the reason', async () => {
  const sb = sandbox();
  fs.writeFileSync(sb.configFile, JSON.stringify({ host: '127.0.0.1', port: 8787, auth: { enabled: false, keys: [] }, adapters: CFG_ADAPTERS, aliases: {} }), { mode: 0o600 });
  writeUsage(sb.dataDir);
  // The CLI reads the real clock: the windows reset four hours after the real now, so groq is still out.
  const resets = new Date(Date.now() + 4 * 3600_000).toISOString();
  const kf = await fakeKeyflipd((u) => (u === '/v1/usage' ? [200, panel(resets)] : u === '/v1/pace' ? [200, PACE] : [404, 'not found']));
  const env = { PATH: process.env.PATH, HOME: sb.root, KEYSMITH_CONFIG: sb.configFile, KEYSMITH_DATA: sb.dataDir, KEYSMITH_RATELIMITS_FILE: path.join(sb.root, 'rl.json'), KEYSMITH_KEYFLIP_URL: kf.url };
  const up = await runCli(['quota', '--json'], env);
  assert.equal(up.code, 0, up.err);
  const a = JSON.parse(up.out);
  assert.equal(a.keyflip.ok, true);
  assert.deepEqual(a.rows, panel(resets).rows);
  const groq = a.sources.find((s) => s.source === 'groq');
  assert.deepEqual([groq.requests, groq.failures, groq.tokens.total], [2, 1, 15]);
  assert.equal(groq.quota.state, 'out');
  assert.equal(a.sources.find((s) => s.source === 'claude').requests, 1);

  const table = await runCli(['quota'], env);
  assert.equal(table.code, 0, table.err);
  assert.match(table.out, /keyflip panel/);
  assert.match(table.out, /codexbar not installed/);
  assert.match(table.out, /keysmith sources \(last 24 h\)/);

  const downEnv = { ...env, KEYSMITH_KEYFLIP_URL: await closedPort() };
  const down = await runCli(['quota', '--json'], downEnv);
  assert.equal(down.code, 0, down.err);
  const b = JSON.parse(down.out);
  assert.equal(b.keyflip.ok, false);
  assert.match(b.keyflip.reason, /keyflipd is not running/);
  assert.deepEqual(b.rows, []);
  assert.equal(b.sources.find((s) => s.source === 'groq').requests, 2);
  const downTable = await runCli(['quota'], downEnv);
  assert.match(downTable.out, /keyflip panel: not shown — keyflipd is not running/);
});

test('MCP keysmith_quota is read-only and returns the same report, keyflipd up or down', async () => {
  const sb = sandbox();
  fs.writeFileSync(sb.configFile, JSON.stringify({ adapters: CFG_ADAPTERS }), { mode: 0o600 });
  writeUsage(sb.dataDir);
  const before = fs.readFileSync(sb.configFile, 'utf8');
  const reg = createToolRegistry();
  await loadBuiltInTools(reg);
  const def = reg.list().find((t) => t.name === 'keysmith_quota');
  assert.deepEqual(def.annotations, { readOnlyHint: true, destructiveHint: false });
  const kf = await fakeKeyflipd();
  for (const [url, ok] of [[kf.url, true], [await closedPort(), false]]) {
    const replies = [];
    const server = createMcpServer({
      registry: reg,
      configFile: sb.configFile,
      dataDir: sb.dataDir,
      send: (m) => replies.push(m),
      context: { configFile: sb.configFile, dataDir: sb.dataDir, rateLimitsFile: path.join(sb.root, 'rl.json') },
    });
    const prev = process.env.KEYSMITH_KEYFLIP_URL;
    process.env.KEYSMITH_KEYFLIP_URL = url;
    try {
      await server.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
      await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'keysmith_quota', arguments: {} } });
    } finally {
      if (prev === undefined) delete process.env.KEYSMITH_KEYFLIP_URL;
      else process.env.KEYSMITH_KEYFLIP_URL = prev;
    }
    const res = replies.find((m) => m.id === 2).result;
    assert.ok(!res.isError, JSON.stringify(res));
    const body = res.structuredContent;
    assert.equal(body.keyflip.ok, ok);
    assert.equal(body.rows.length, ok ? 5 : 0);
    if (!ok) assert.match(body.keyflip.reason, /keyflipd is not running/);
    assert.equal(body.sources.find((s) => s.source === 'groq').requests, 2);
  }
  assert.equal(fs.readFileSync(sb.configFile, 'utf8'), before, 'the config is untouched');
});

/* ------------------------------------------------------------------ routing */

function textAdapter(id, asked) {
  return {
    id,
    kind: 'cli',
    bin: id,
    env: {},
    priority: 100,
    disabled: false,
    _declared: ['m'],
    creditGuard: null,
    async models() {
      return [{ id: 'm' }];
    },
    async *complete() {
      asked.push(id);
      yield { type: 'delta', text: `${id} answer` };
      yield { type: 'done', finishReason: 'stop' };
    },
  };
}

function routingGateway({ respectQuota, view, extraAdapters = {} }) {
  const asked = [];
  const mk = (id) => textAdapter(id, asked);
  const hint = new QuotaHint({ getCfg: () => gw.cfg, fetchImpl: async () => { throw new Error('no network in this test'); } });
  hint.latest = view;
  hint.latestAt = Date.now();
  hint.good = view;
  hint.goodAt = Date.now();
  const gw = new Gateway(
    {
      adapters: { groq: mk('groq'), mistral: mk('mistral'), clf: mk('clf'), ...extraAdapters },
      aliases: { route: ['groq/m', 'mistral/m'], allout: ['groq/m'], 'two-out': ['groq/m', 'groq2/m'] },
      virtualModels: { 'auto/x': { classifier: 'clf/m', rules: [{ name: 'all', label: 'simple', match: ['.'] }], tiers: { simple: ['groq/m', 'mistral/m'], medium: ['mistral/m'], complex: ['mistral/m'] } } },
      ...(respectQuota === undefined ? {} : { routing: { respectQuota } }),
    },
    { quotaHint: hint, loadProbe: () => ({ loadPerCore: 0.1, cores: 8, memoryPressure: 'normal' }) },
  );
  return { gw, asked };
}

const VIEW = { ok: true, url: 'http://127.0.0.1:1', at: 'x', rows: panel().rows.map((r) => ({ ...r, resetsAt: r.resetsAt ? '2099-01-01T00:00:00Z' : null })), pace: null };
const ask = (gw, model) => gw.collect({ model, messages: [{ role: 'user', content: 'hi' }] });

test('routing.respectQuota on: an alias passes the out source by, the next leg answers, the skip is recorded', async () => {
  const { gw, asked } = routingGateway({ respectQuota: true, view: VIEW });
  const r = await ask(gw, 'route');
  assert.match(r.text, /mistral answer/);
  assert.deepEqual(asked, ['mistral']);
  assert.equal(r.skippedLegs.length, 1);
  assert.deepEqual([r.skippedLegs[0].target, r.skippedLegs[0].reason], ['groq/m', 'quota']);
  assert.match(r.skippedLegs[0].detail, /groq groq requests: out/);
});

test('routing.respectQuota on: an auto/* virtual model passes the out source by too', async () => {
  const { gw, asked } = routingGateway({ respectQuota: true, view: VIEW });
  const r = await ask(gw, 'auto/x');
  assert.match(r.text, /mistral answer/);
  assert.equal(asked.includes('groq'), false);
  assert.equal(r.virtual.chosen, 'mistral/m');
});

test('routing.respectQuota on: route explain shows the leg a real request would pass by', async () => {
  const { gw } = routingGateway({ respectQuota: true, view: VIEW });
  const e = await gw.explainRoute('auto/x', 'hi');
  assert.equal(e.chosen, 'mistral/m');
  assert.deepEqual(e.quotaSkipped.map((q) => q.target), ['groq/m']);
  const off = await routingGateway({ respectQuota: false, view: VIEW }).gw.explainRoute('auto/x', 'hi');
  assert.equal(off.chosen, 'groq/m');
  assert.equal(off.quotaSkipped, undefined);
});

test('routing.respectQuota off (the default) or no panel: nothing is passed by', async () => {
  for (const [respectQuota, view] of [[undefined, VIEW], [false, VIEW], [true, null], [true, { ok: false, reason: 'down' }]]) {
    const { gw, asked } = routingGateway({ respectQuota, view });
    if (!view?.ok) gw.quotaHint.good = null;
    const r = await ask(gw, 'route');
    assert.match(r.text, /groq answer/, `respectQuota ${respectQuota}, view ${JSON.stringify(view?.ok)}`);
    assert.deepEqual(asked, ['groq']);
  }
});

test('routing.respectQuota on: a request naming the source, a one-leg alias, and a route whose every leg is out still ask it', async () => {
  const { gw, asked } = routingGateway({ respectQuota: true, view: VIEW, extraAdapters: { groq2: textAdapter('groq2', []) } });
  assert.match((await ask(gw, 'groq/m')).text, /groq answer/);
  assert.match((await ask(gw, 'allout')).text, /groq answer/);
  assert.deepEqual(asked, ['groq', 'groq']);
  // Both legs out: kept whole.
  gw.quotaHint.good = { ...VIEW, rows: [...VIEW.rows, { ...VIEW.rows[2], account: 'groq2' }] };
  const r = await ask(gw, 'two-out');
  assert.match(r.text, /groq answer/);
  assert.equal((r.skippedLegs || []).length, 0);
});

test('QuotaHint: the routing view waits for keyflipd once, then refreshes in the background; stale reads are not used', async () => {
  let t = NOW;
  let calls = 0;
  const kf = await fakeKeyflipd();
  const hint = new QuotaHint({ getCfg: () => ({ keyflip: { url: kf.url }, routing: { respectQuota: true } }), env: {}, now: () => t, ttlMs: 1000, maxAgeMs: 5000 });
  const orig = hint.refresh.bind(hint);
  hint.refresh = () => { calls++; return orig(); };
  assert.equal(hint.enabled, true);
  assert.equal((await hint.routingView()).ok, true);
  assert.equal(calls, 1);
  await hint.routingView();
  assert.equal(calls, 1, 'within the TTL: no new ask');
  t += 2000;
  await kf.close();
  assert.equal((await hint.routingView()).ok, true, 'the last good read is still used');
  assert.equal(calls, 2);
  await hint.inflight?.catch(() => {});
  t += 10_000;
  assert.equal(await hint.routingView(), null, 'older than maxAge: not used');
});

/* --------------------------------------------------------------- status page */

test('the status page shows a Kota section to an unscoped viewer, keyflipd up or down', async () => {
  const kf = await fakeKeyflipd();
  const KEY = 'ks_' + crypto.randomBytes(24).toString('base64url');
  const SCOPED = 'ks_' + crypto.randomBytes(24).toString('base64url');
  const sb = sandbox();
  for (const [url, expect] of [[kf.url, /<h2>Kota<\/h2>.*codexbar not installed/s], [await closedPort(), /<h2>Kota<\/h2>.*keyflip panel not shown: keyflipd is not running/s]]) {
    const cfg = { auth: { enabled: true, keys: [KEY, { key: SCOPED, label: 'agent', deny: ['groq'] }] }, adapters: {}, aliases: {}, keyflip: { url } };
    const gateway = new Gateway(cfg, { log: () => {}, deferAdapterChecks: true, quotaHint: new QuotaHint({ getCfg: () => cfg, env: {} }) });
    const usage = new UsageLog(path.join(sb.dataDir, 'usage.jsonl'));
    const server = createServer(gateway, cfg, { usage, log: () => {} });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { authorization: `Bearer ${KEY}` } });
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.match(html, expect);
      assert.match(html, /routing\.respectQuota is off/);
      const scoped = await fetch(`http://127.0.0.1:${server.address().port}/`, { headers: { authorization: `Bearer ${SCOPED}` } });
      const scopedHtml = await scoped.text();
      assert.equal(scoped.status, 200);
      assert.match(scopedHtml, /viewing as key/);
      assert.doesNotMatch(scopedHtml, /<h2>Kota<\/h2>/, 'a scoped key does not see the machine-wide panel');
    } finally {
      await new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
    }
  }
});

test('keysmith usage daily caps: a row with no state (an older sidecar) still reads CAPPED when exceeded; state near/out read as before', () => {
  const day = '2026-12-11';
  const row = (over) => ({ day, label: 'ada', requests: 5, perDay: 5, tokens: 0, ...over });
  const lineOf = (d) => formatUsageTable({ rows: [], totals: {} }, { daily: [d] }).split('\n').find((l) => l.includes('ada'));
  assert.match(lineOf(row({ exceeded: true })), /5 \/ 5 requests {2}CAPPED/, 'no state, exceeded: CAPPED, as before state existed');
  assert.match(lineOf(row({ exceeded: false, requests: 4 })), /4 \/ 5 requests {2}ok/, 'no state, not exceeded: ok');
  assert.match(lineOf(row({ state: 'near', requests: 4 })), /4 \/ 5 requests {2}near/);
  assert.match(lineOf(row({ state: 'out', exceeded: true })), /CAPPED/);
});

test('FAB-4812: dailySummary rows name a key by its label only, never by fingerprint; the daily caps table prints the label or #n', () => {
  const A = `ks_FAKE-${crypto.randomUUID()}`;
  const B = `ks_FAKE-${crypto.randomUUID()}`;
  const fpA = fingerprint(A);
  const fpB = fingerprint(B);
  const usage = new UsageLog(path.join(sandbox().dataDir, 'usage.jsonl'));

  const rows = usage.dailySummary([
    { key: A, label: 'ada', perDay: 5 },
    { key: B, perDay: 5 },
  ]);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal('fp' in row, false, 'a daily row carries no fp');
    assert.equal('key' in row, false, 'a daily row carries no key: fp:…');
  }
  const serialized = JSON.stringify(rows);
  assert.doesNotMatch(serialized, /fp:/);
  assert.equal(serialized.includes(fpA), false, 'row list never carries ada fingerprint');
  assert.equal(serialized.includes(fpB), false, 'row list never carries the unlabelled fingerprint');
  assert.equal(rows[0].label, 'ada');
  assert.equal('label' in rows[1], false, 'an unlabelled key has no label field');
  assert.deepEqual([rows[0].requests, rows[0].perDay, rows[1].requests, rows[1].perDay], [0, 5, 0, 5]);

  // A scoped viewer sees only its own key, still by label and without fp.
  const scoped = usage.dailySummary(
    [
      { key: A, label: 'ada', perDay: 5 },
      { key: B, perDay: 5 },
    ],
    { who: { scope: true, fp: fpA } },
  );
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].label, 'ada');
  assert.equal('fp' in scoped[0], false);

  // Empty and bad input: an empty list, and a key with neither cap nor expiry, are not listed.
  assert.deepEqual(usage.dailySummary([]), []);
  assert.deepEqual(usage.dailySummary([{ key: A, label: 'ada' }]), []);

  // The table prints label or #n and never fp:.
  const table = formatUsageTable({ rows: [], totals: {} }, { daily: rows });
  assert.match(table, /ada\s+0 \/ 5 requests {2}ok/);
  assert.match(table, /\(unlabelled #2\) +0 \/ 5 requests {2}ok/);
  assert.doesNotMatch(table, /fp:/);
  assert.equal(table.includes(fpA), false, 'table never carries ada fingerprint');
  assert.equal(table.includes(fpB), false, 'table never carries the unlabelled fingerprint');

  // A fixture row that still carries fp: prints no fp: either.
  const fixture = formatUsageTable({ rows: [], totals: {} }, {
    daily: [{ ...rows[0], fp: 'f00dfeedcafe' }],
  });
  assert.doesNotMatch(fixture, /fp:/);
  assert.doesNotMatch(fixture, /f00dfeedcafe/);
});

test('FAB-4812: keySpendSummary names a key as the daily rows do, by label or by its place in the key list, never by fingerprint', () => {
  const [A, B, C] = Array.from({ length: 3 }, () => `ks_FAKE-${crypto.randomUUID()}`);
  const dir = sandbox().dataDir;
  const file = path.join(dir, 'usage.jsonl');
  const ts = new Date(NOW).toISOString();
  fs.writeFileSync(file, `${JSON.stringify({ ts, key: `fp:${fingerprint(C)}`, adapter: 'up', status: 'ok', cost: { usd: 0.25, basis: 'metered' } })}\n`);
  const usage = new UsageLog(file, { now: () => NOW });
  // B has no budget: C is still the third key, in the spend rows and in the daily ones.
  const keys = [{ key: A, label: 'ada', usdPerMonth: 5, perDay: 5 }, { key: B, perDay: 5 }, { key: C, usdPerMonth: 0.25, perDay: 5 }];
  const noFp = (x) => {
    const text = typeof x === 'string' ? x : JSON.stringify(x);
    assert.doesNotMatch(text, /fp:|"fp"/);
    for (const k of [A, B, C]) assert.equal(text.includes(fingerprint(k)), false, text);
  };

  const spend = usage.keySpendSummary(keys);
  noFp(spend);
  assert.deepEqual(spend.map((s) => [s.kind, s.target, s.label, s.spent, s.exceeded]), [['key', 'ada', 'ada', 0, false], ['key', '(unlabelled #3)', undefined, 0.25, true]]);
  const [own] = usage.keySpendSummary(keys, { who: { scope: true, fp: fingerprint(C) } });
  assert.deepEqual([own.target, own.spent], ['(unlabelled #3)', 0.25], 'a scoped caller still gets its own row');

  const daily = usage.dailySummary(keys);
  noFp(daily);
  const table = formatUsageTable({ rows: [], totals: {} }, { spend, daily });
  noFp(table);
  assert.match(table, /\n {2}key ada +\$0\.00 \/ \$5\.00 {2}ok\n {2}key \(unlabelled #3\) +\$0\.25 \/ \$0\.25 {2}CAPPED\n/);
  assert.match(table, /\n {2}ada .*\n {2}\(unlabelled #2\) .*\n {2}\(unlabelled #3\) /);

  // The same names when the log cannot be read.
  const unread = new UsageLog(path.join(dir, 'other.jsonl'), { now: () => NOW });
  unread._ensureSpendMonth = () => ({ readError: 'EACCES' });
  const failed = unread.keySpendSummary(keys);
  noFp(failed);
  assert.deepEqual(failed.map((s) => [s.target, s.spent, s.exceeded]), [['ada', null, true], ['(unlabelled #3)', null, true]]);
});
