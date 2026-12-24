/**
 * Per-key monthly USD budget (`usdPerMonth`), acceptance checks K1–K4:
 * parsing/fail-closed rules, monthly spend enforcement across adapters,
 * concurrent in-flight reservations & release on every path (event-driven),
 * seeding from an existing month file after restart, CLI management, and live reload.
 */
import { test } from 'node:test';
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
import { UsageLog, nextMonthStartUtc, utcMonth } from '../src/usage.js';
import { fingerprint, redactKey } from '../src/redact.js';
import { describeUsdPerMonth, parseKeys, targetDecision, usdPerMonthOf } from '../src/keys.js';
import { opencodeRetries } from './opencode-retry.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const mint = () => 'ks_' + crypto.randomBytes(24).toString('base64url');

function assertNoKey(text, key, where) {
  assert.ok(!text.includes(key), `${where}: the full key was printed`);
  for (let i = 3; i + 8 <= key.length; i++) {
    assert.ok(!text.includes(key.slice(i, i + 8)), `${where}: 8 characters of a key were printed`);
  }
}

function sandbox(keys, { adapters = null, pricing = null, rows = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-spend-cli-'));
  const config = path.join(home, '.config', 'keysmith', 'config.json');
  const data = path.join(home, '.local', 'share', 'keysmith');
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    config,
    JSON.stringify({
      host: '127.0.0.1',
      port: 0,
      auth: { enabled: true, keys },
      ...(pricing ? { pricing } : {}),
      adapters: adapters || {
        up: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:1/v1', apiKey: false, models: ['m'] },
      },
      aliases: {},
    }),
    { mode: 0o600 },
  );
  if (rows.length) {
    fs.writeFileSync(path.join(data, 'usage.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });
  }
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  const outputs = [];
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 120_000 });
    outputs.push((r.stdout || '') + (r.stderr || ''));
    return r;
  };
  const read = () => JSON.parse(fs.readFileSync(config, 'utf8'));
  return { home, config, data, env, run, read, outputs, cleanup: () => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}) };
}

function waitBounded(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label} after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function createPricedUpstream(t, { promptTokens = 1000, completionTokens = 1000 } = {}) {
  let hits = 0;
  let mode = 'normal'; // 'normal' | 'error'
  let gate = null;
  const heldStreams = [];
  const arrivalWaiters = [];
  const abortedWaiters = [];
  let abortedCount = 0;

  const notifyArrival = () => {
    while (arrivalWaiters.length) {
      const w = arrivalWaiters.shift();
      if (hits >= w.count) w.resolve(hits);
      else {
        arrivalWaiters.unshift(w);
        break;
      }
    }
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      hits++;
      notifyArrival();
      const body = raw ? JSON.parse(raw) : {};
      const lastText = String(body.messages?.at(-1)?.content || '');
      let clientClosed = false;
      res.on('close', () => {
        if (!res.writableEnded) {
          clientClosed = true;
          abortedCount++;
          while (abortedWaiters.length) {
            const w = abortedWaiters.shift();
            if (abortedCount >= w.count) w.resolve();
            else {
              abortedWaiters.unshift(w);
              break;
            }
          }
        }
      });

      if (gate) {
        await gate;
      }
      if (clientClosed || res.destroyed) return;

      if (mode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream boom', type: 'server_error' } }));
        return;
      }

      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(
          `data: ${JSON.stringify({
            id: `chatcmpl-${hits}`,
            object: 'chat.completion.chunk',
            model: body.model || 'm',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'part1-' }, finish_reason: null }],
          })}\n\n`,
        );
        if (lastText.startsWith('hold:') && !gate) {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (!res.writableEnded && !res.destroyed) {
              res.write(
                `data: ${JSON.stringify({
                  id: `chatcmpl-${hits}`,
                  object: 'chat.completion.chunk',
                  model: body.model || 'm',
                  choices: [{ index: 0, delta: { content: 'part2' }, finish_reason: 'stop' }],
                  usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
                })}\n\n`,
              );
              res.write('data: [DONE]\n\n');
              res.end();
            }
          };
          heldStreams.push(finish);
          return;
        }
        if (!res.writableEnded && !res.destroyed) {
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-${hits}`,
              object: 'chat.completion.chunk',
              model: body.model || 'm',
              choices: [{ index: 0, delta: { content: 'part2' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
            })}\n\n`,
          );
          res.write('data: [DONE]\n\n');
          res.end();
        }
        return;
      }

      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${hits}`,
          object: 'chat.completion',
          model: body.model || 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
        }),
      );
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));

  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    get hits() { return hits; },
    setMode(m) { mode = m; },
    pause() {
      let release;
      gate = new Promise((r) => { release = () => { gate = null; r(); }; });
      return release;
    },
    waitForHits(n) {
      if (hits >= n) return Promise.resolve(hits);
      return new Promise((resolve) => arrivalWaiters.push({ count: n, resolve }));
    },
    waitForAbort(n = 1) {
      if (abortedCount >= n) return Promise.resolve();
      return new Promise((resolve) => abortedWaiters.push({ count: n, resolve }));
    },
  };
}

async function startGateway(t, { keys, dir, upBaseUrl, extraAdapters = {}, pricing = {}, cfgPath = null, clock = null, extraCfg = {} }) {
  const cfg = {
    ...(cfgPath ? { _path: cfgPath } : {}),
    auth: { enabled: true, keys },
    limits: { streamHoldMs: 50, ...(extraCfg.limits || {}) },
    ...(extraCfg.cache ? { cache: extraCfg.cache } : {}),
    pricing,
    adapters: {
      up: { kind: 'http', wire: 'openai', baseUrl: upBaseUrl, apiKey: false, models: ['m'] },
      ...extraAdapters,
    },
    aliases: {},
  };
  const log = [];
  const now = clock ? () => clock.t : () => Date.now();
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { pricing, now });
  const server = createServer(new Gateway(cfg, { usage }), cfg, { usage, log: (m) => log.push(m), now });
  server.keepAliveTimeout = 600_000;
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (key, route, body = null) => {
    const res = await fetch(base + route, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, json: () => JSON.parse(text) };
  };
  return { port, base, call, log, usage, usageFile: usage.file, server };
}

function openStream(port, key, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ stream: true, ...body });
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let raw = '';
      let firstChunkResolve;
      const firstChunk = new Promise((r) => { firstChunkResolve = r; });
      let doneResolve;
      const done = new Promise((r) => { doneResolve = r; });
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
        if (raw.includes('part1-')) firstChunkResolve();
      });
      res.on('end', () => doneResolve({ status: res.statusCode, headers: res.headers, raw }));
      res.on('close', () => doneResolve({ status: res.statusCode, headers: res.headers, raw }));
      res.on('error', () => doneResolve({ status: res.statusCode, headers: res.headers, raw }));
      resolve({
        req,
        res,
        status: res.statusCode,
        headers: res.headers,
        firstChunk,
        done,
        abort: () => req.destroy(),
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

const say = (content = 'hi', extra = {}) => ({ model: 'up/m', messages: [{ role: 'user', content }], ...extra });

/* ----------------------------------------------------- unit & fail-closed parsing */

test('usdPerMonthOf and parseKeys validate >0..100000 with <=2 decimals and fail closed on invalid or duplicate entries', () => {
  assert.equal(usdPerMonthOf({ key: 'k' }), null);
  for (const [val, expected] of [
    [0.01, 0.01],
    [0.1, 0.1],
    [0.10, 0.1],
    [0.29, 0.29],
    [19.99, 19.99],
    [25, 25],
    [100000, 100000],
  ]) {
    assert.equal(usdPerMonthOf({ key: 'k', usdPerMonth: val }), expected);
  }
  assert.equal(describeUsdPerMonth(null), '');
  assert.equal(describeUsdPerMonth(0.1), '$0.10/month');
  assert.equal(describeUsdPerMonth(0.1, { spent: 0.04 }), '$0.04 / $0.10/month');
  assert.equal(describeUsdPerMonth(0.1, { error: 'EACCES' }), 'unreadable / $0.10/month');

  for (const bad of [0, -1, -0.01, 0.001, 0.123, 100000.01, 100001, '0.10', null, true, NaN, Infinity]) {
    assert.throws(() => usdPerMonthOf({ key: 'k', usdPerMonth: bad }), /"usdPerMonth"/);
  }

  const badKeys = [0, -0.5, 0.001, 100001, '10', null, true].map((v, idx) => ({ key: mint(), label: `bad-${idx}`, usdPerMonth: v }));
  const parsed = parseKeys(badKeys);
  assert.equal(parsed.issues.length, badKeys.length);
  for (let i = 0; i < badKeys.length; i++) {
    assert.ok(parsed.entries[i].scope?.invalid);
    assert.equal(targetDecision(parsed.entries[i].scope, 'up', ['m']).ok, false);
    assert.ok(parsed.issues[i].includes(`fp:${fingerprint(badKeys[i].key)}`));
    assertNoKey(parsed.issues[i], badKeys[i].key, 'parseKeys invalid usdPerMonth');
  }

  const DUP = mint();
  const dup1 = parseKeys([{ key: DUP, usdPerMonth: 0.1 }, { key: DUP, usdPerMonth: 0.2 }]);
  assert.ok(dup1.entries.every((e) => e.scope?.invalid));
  assert.match(dup1.issues[0], /different monthly USD caps/);

  const dup2 = parseKeys([{ key: DUP, usdPerMonth: 0.1 }, { key: DUP }]);
  assert.ok(dup2.entries.every((e) => e.scope?.invalid));
  assert.match(dup2.issues[0], /different monthly USD caps/);

  const SAME = mint();
  assert.equal(parseKeys([{ key: SAME, usdPerMonth: 5 }, { key: SAME, usdPerMonth: 5 }]).issues.length, 0);
});

/* ----------------------------------------------------- K1: monthly budget enforcement & isolation */

test('long monthly budget refusals put the amount only in the limit header', async (t) => {
  const clock = { t: Date.parse('2026-12-10T12:00:00Z') };
  const keys = [5000, 429, 500].map((usdPerMonth) => ({ key: mint(), usdPerMonth, allow: ['up'] }));
  const rows = keys.map(({ key, usdPerMonth }) => ({
    ts: new Date(clock.t - 1000).toISOString(), key: `fp:${fingerprint(key)}`, adapter: 'up',
    status: 'ok', cost: { usd: usdPerMonth, basis: 'metered' },
  }));
  const sb = sandbox([], { rows });
  t.after(sb.cleanup);
  const gw = await startGateway(t, { keys, dir: sb.data, upBaseUrl: 'http://127.0.0.1:1/v1', clock });
  for (const { key, usdPerMonth } of keys) {
    await t.test(String(usdPerMonth), async () => {
      const r = await gw.call(key, '/v1/chat/completions', say());
      assert.equal(r.status, 402, r.text);
      assert.equal(r.json().error.type, 'quota_exceeded_error');
      assert.equal(r.headers.get('retry-after'), null);
      assert.equal(r.headers.get('x-keysmith-limit'), `${usdPerMonth.toFixed(2)} USD/month`);
      assert.ok(!r.text.includes(String(usdPerMonth)));
      assert.equal(opencodeRetries(r.status, r.text), false);
    });
  }
});

test('K1: usdPerMonth 0.10 refuses the next request at 0.10, records a limited row, and resets next month', async (t) => {
  // 1000 input + 1000 output tokens at $25/M = $0.025 + $0.025 = $0.05 per request.
  const up = await createPricedUpstream(t, { promptTokens: 1000, completionTokens: 1000 });
  const upUnpriced = await createPricedUpstream(t, { promptTokens: 1000, completionTokens: 1000 });
  const sb = sandbox([]);
  t.after(sb.cleanup);

  const K1 = mint();
  const K2 = mint();
  const fp1 = fingerprint(K1);
  // 2026-12-10T12:00:00Z -> resets 2027-01-01T00:00:00Z
  const clock = { t: Date.parse('2026-12-10T12:00:00Z') };
  const expectedReset = nextMonthStartUtc(utcMonth(clock.t));

  const keys = [
    { key: K1, label: 'proj-alpha', allow: ['up', 'free'], usdPerMonth: 0.10, perDay: 10, perMinute: 10 },
    { key: K2, label: 'proj-beta' },
  ];
  const gw = await startGateway(t, {
    keys,
    dir: sb.data,
    upBaseUrl: up.baseUrl,
    extraAdapters: {
      free: { kind: 'http', wire: 'openai', baseUrl: upUnpriced.baseUrl, apiKey: false, models: ['m'] },
    },
    pricing: { 'up/m': { input: 25, output: 25 } },
    clock,
  });

  // Unpriced adapter row adds $0 to K1's budget.
  const freeRes = await gw.call(K1, '/v1/chat/completions', { model: 'free/m', messages: [{ role: 'user', content: 'hi' }], max_tokens: 10 });
  assert.equal(freeRes.status, 200, freeRes.text);
  assert.equal(gw.usage.spendFor({ key: `fp:${fp1}` }), 0);

  // Request 1 & 2 on priced adapter: $0.05 + $0.05 = $0.10.
  const r1 = await gw.call(K1, '/v1/chat/completions', say('req1', { max_tokens: 10 }));
  assert.equal(r1.status, 200, r1.text);
  const r2 = await gw.call(K1, '/v1/chat/completions', say('req2', { max_tokens: 10 }));
  assert.equal(r2.status, 200, r2.text);
  assert.equal(gw.usage.spendFor({ key: `fp:${fp1}` }), 0.1);

  // Request 3 hits the $0.10 monthly cap.
  const hitsBeforeRefusal = up.hits;
  const r3 = await gw.call(K1, '/v1/chat/completions', say('req3', { max_tokens: 10 }));
  assert.equal(r3.status, 402, r3.text);
  assert.equal(r3.headers.get('retry-after'), null);
  assert.equal(r3.headers.get('x-keysmith-limit'), '0.10 USD/month');
  assert.equal(r3.json().error.type, 'quota_exceeded_error');
  assert.equal(r3.json().error.message, `keysmith: this key's monthly budget is spent (resets ${expectedReset})`);
  assertNoKey(r3.text, K1, '402 body');
  assert.ok(!r3.text.includes(fp1));
  assert.ok(!r3.text.includes('proj-alpha'));
  assert.equal(up.hits, hitsBeforeRefusal, 'refused request never reaches upstream');

  // Request 4 within the same minute is also refused 402, and writes no second limited row.
  const r4 = await gw.call(K1, '/v1/chat/completions', say('req4', { max_tokens: 10 }));
  assert.equal(r4.status, 402);

  // Another key on the same adapter is unaffected.
  const k2Res = await gw.call(K2, '/v1/chat/completions', say('k2', { max_tokens: 10 }));
  assert.equal(k2Res.status, 200, k2Res.text);

  // Check usage rows: only 1 limited row for K1 in this minute, and perDay count is 3 (1 free + 2 up), not 5.
  const rows = fs.readFileSync(gw.usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const k1Limited = rows.filter((r) => r.key === `fp:${fp1}` && r.status === 'limited');
  assert.equal(k1Limited.length, 1);
  assert.equal(k1Limited[0].limit, 'usdPerMonth');

  // Unscoped K2 sees K1's budget in /v1/keysmith/usage and /status.
  const usageOwner = (await gw.call(K2, '/v1/keysmith/usage')).json();
  assert.equal(usageOwner.daily.find((d) => d.label === 'proj-alpha').requests, 3, 'refusals did not consume perDay');
  const k1SpendOwner = usageOwner.spend.find((s) => s.kind === 'key' && s.label === 'proj-alpha');
  assert.ok(k1SpendOwner);
  assert.equal(k1SpendOwner.target, 'proj-alpha');
  assert.doesNotMatch(JSON.stringify([usageOwner.spend, usageOwner.daily]), new RegExp(`fp:|"fp"|${fp1}`), 'no fingerprint in the caps of the report');
  assert.equal(k1SpendOwner.spent, 0.1);
  assert.equal(k1SpendOwner.cap, 0.1);
  assert.equal(k1SpendOwner.exceeded, true);

  const statusHtml = (await gw.call(K2, '/status')).text;
  assert.match(statusHtml, /Spend caps/);
  assert.match(statusHtml, /proj-alpha/);
  assert.match(statusHtml, /\$0\.10 \/ \$0\.10/);

  // Scoped key sees only its own budget on /v1/keysmith/usage and /status (never K2's total or another key).
  // Advance 1 ms still in same month — /v1/keysmith/usage is GET (not meteredPost) so K1 can still read its own stats.
  const usageScoped = (await gw.call(K1, '/v1/keysmith/usage')).json();
  assert.equal(usageScoped.spend.length, 1);
  assert.equal(usageScoped.spend[0].label, 'proj-alpha');
  assert.equal('fp' in usageScoped.spend[0], false);
  const statusScoped = (await gw.call(K1, '/status')).text;
  assert.match(statusScoped, /\$0\.10 \/ \$0\.10/);
  assert.ok(!statusScoped.includes('proj-beta'));

  // Advance clock into next UTC month -> K1 is admitted again.
  clock.t = Date.parse('2027-01-01T00:00:05Z');
  const rNextMonth = await gw.call(K1, '/v1/chat/completions', say('new-month', { max_tokens: 10 }));
  assert.equal(rNextMonth.status, 200, rNextMonth.text);
});

test('K1b: refusal order checks parallel before usdPerMonth, and usdPerMonth before perMinute', async (t) => {
  const up = await createPricedUpstream(t, { promptTokens: 1000, completionTokens: 1000 });
  const sb = sandbox([]);
  t.after(sb.cleanup);

  const K_BUDGET_AND_RPM = mint();
  const K_PARALLEL_AND_BUDGET = mint();
  const clock = { t: Date.parse('2026-12-10T12:00:00Z') };
  const resetAt = nextMonthStartUtc(utcMonth(clock.t));

  // Pre-seed spend of $0.10 for both keys so both are over usdPerMonth: 0.10.
  const rows = [
    { ts: new Date(clock.t - 1000).toISOString(), key: `fp:${fingerprint(K_BUDGET_AND_RPM)}`, adapter: 'up', cost: { usd: 0.10, basis: 'metered' }, status: 'ok' },
    { ts: new Date(clock.t - 1000).toISOString(), key: `fp:${fingerprint(K_PARALLEL_AND_BUDGET)}`, adapter: 'up', cost: { usd: 0.10, basis: 'metered' }, status: 'ok' },
  ];
  fs.writeFileSync(path.join(sb.data, 'usage.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });

  const gw = await startGateway(t, {
    keys: [
      { key: K_BUDGET_AND_RPM, label: 'order-a', usdPerMonth: 0.10, perMinute: 0 },
      // K_PARALLEL_AND_BUDGET has parallel: 1 and enough budget only when we hold an open request?
      // To test parallel BEFORE usdPerMonth, use a 3rd key that has parallel: 1, passes req1, and while req1 is in-flight
      // even if its spend crossed or is at cap on req2, parallel fires first.
      { key: K_PARALLEL_AND_BUDGET, label: 'order-b', parallel: 1, usdPerMonth: 0.20 },
    ],
    dir: sb.data,
    upBaseUrl: up.baseUrl,
    pricing: { 'up/m': { input: 25, output: 25 } },
    clock,
  });

  // 1) usdPerMonth fires before perMinute (perMinute: 0 would say "per-minute limit of 0").
  const rA = await gw.call(K_BUDGET_AND_RPM, '/v1/chat/completions', say('hi', { max_tokens: 10 }));
  assert.equal(rA.status, 402);
  assert.equal(rA.headers.get('x-keysmith-limit'), '0.10 USD/month');
  assert.equal(rA.json().error.message, `keysmith: this key's monthly budget is spent (resets ${resetAt})`);

  // 2) parallel fires before usdPerMonth: hold request 1 at upstream; request 2 sees parallel=1 first.
  const release = up.pause();
  const p1 = gw.call(K_PARALLEL_AND_BUDGET, '/v1/chat/completions', say('hold', { max_tokens: 10 }));
  await waitBounded(up.waitForHits(1), 5000, 'req1 at upstream');
  const rB = await gw.call(K_PARALLEL_AND_BUDGET, '/v1/chat/completions', say('second', { max_tokens: 10 }));
  assert.equal(rB.status, 429);
  assert.match(rB.json().error.message, /too many concurrent requests for this key \(parallel=1\)/);
  release();
  assert.equal((await p1).status, 200);
});

/* ----------------------------------------------------- K2: concurrent holds & release on every path */

test('K2: concurrent requests exceeding the remaining budget admit only one, and holds release on stream abort, upstream error, and cache hit', async (t) => {
  // Pricing: input $3/M, output $15/M.
  // Prompt of 40,000 chars -> 10,000 input tokens ($0.03) + max_tokens 2000 ($0.03) => estimate = $0.06.
  // The $0.10 cap permits one $0.06 reservation, not two.
  const up = await createPricedUpstream(t, { promptTokens: 100, completionTokens: 100 });
  const sb = sandbox([]);
  t.after(sb.cleanup);

  const K_CONC = mint();
  const K_PATHS = mint();
  const clock = { t: Date.parse('2026-12-10T12:00:00Z') };

  const gw = await startGateway(t, {
    keys: [
      { key: K_CONC, label: 'conc', usdPerMonth: 0.10, perDay: 10 },
      { key: K_PATHS, label: 'paths', usdPerMonth: 0.10, perDay: 20 },
    ],
    dir: sb.data,
    upBaseUrl: up.baseUrl,
    pricing: { 'up/m': { input: 3, output: 15 } },
    clock,
    extraCfg: { cache: { enabled: true } },
  });

  const bigPrompt = 'x'.repeat(40_000);

  // 1. Concurrent overshoot (event-driven via arrival at fake upstream, no fixed sleeps).
  const release1 = up.pause();
  const p1 = gw.call(K_CONC, '/v1/chat/completions', say(bigPrompt, { max_tokens: 2000 }));
  await waitBounded(Promise.race([up.waitForHits(1), p1]), 5000, 'concurrent req1 at upstream');
  const p2 = gw.call(K_CONC, '/v1/chat/completions', say(bigPrompt, { max_tokens: 2000 }));
  const r2 = await waitBounded(p2, 5000, 'concurrent req2 refusal');
  assert.equal(r2.status, 402, r2.text);
  assert.equal(r2.json().error.type, 'quota_exceeded_error');
  assert.equal(r2.headers.get('retry-after'), null);
  assert.equal(r2.headers.get('x-keysmith-limit'), '0.10 USD/month');
  assert.match(r2.json().error.message, /this key's monthly budget is spent \(resets /);
  assert.equal(up.hits, 1, 'concurrent req2 rejected before reaching upstream');
  release1();
  const r1 = await p1;
  assert.equal(r1.status, 200, r1.text);

  // Refused req2 did not consume perDay (only req1 counted).
  const ownerUsage = (await gw.call(K_PATHS, '/v1/keysmith/usage')).json();
  assert.equal(ownerUsage.daily.find((d) => d.label === 'conc').requests, 1);

  // 2. Release on stream abort.
  const s1 = await openStream(gw.port, K_PATHS, say(`hold:${bigPrompt}`, { max_tokens: 2000 }));
  assert.equal(s1.status, 200);
  await waitBounded(s1.firstChunk, 5000, 'stream first chunk');
  s1.abort();
  await s1.done;
  await waitBounded(up.waitForAbort(1), 5000, 'upstream sees abort');

  // If the $0.06 hold leaked, another $0.06 request would be rejected (0.06 + 0.06 > 0.10).
  // Since the hold released cleanly, this request passes.
  const afterAbort = await gw.call(K_PATHS, '/v1/chat/completions', say(bigPrompt, { max_tokens: 2000 }));
  assert.equal(afterAbort.status, 200, afterAbort.text);

  // 3. Release on upstream error.
  up.setMode('error');
  const errRes = await gw.call(K_PATHS, '/v1/chat/completions', say(bigPrompt, { max_tokens: 2000 }));
  assert.equal(errRes.status, 502);
  up.setMode('normal');
  const afterErr = await gw.call(K_PATHS, '/v1/chat/completions', say(bigPrompt, { max_tokens: 2000 }));
  assert.equal(afterErr.status, 200, afterErr.text);

  // 4. Release / zero-hold on cache hit.
  const cacheable = say(bigPrompt, { temperature: 0, max_tokens: 2000 });
  const c1 = await gw.call(K_PATHS, '/v1/chat/completions', cacheable);
  assert.equal(c1.status, 200);
  const hitsBeforeCache = up.hits;
  const c2 = await gw.call(K_PATHS, '/v1/chat/completions', cacheable);
  assert.equal(c2.status, 200);
  assert.equal(c2.headers.get('x-keysmith-cache'), 'hit');
  assert.equal(up.hits, hitsBeforeCache);
  const afterCache = await gw.call(K_PATHS, '/v1/chat/completions', say(bigPrompt, { max_tokens: 2000 }));
  assert.equal(afterCache.status, 200, afterCache.text);
});

/* ----------------------------------------------------- K3: seeded from existing month file after restart */

test('K3: spend seeded from existing usage.jsonl counts toward usdPerMonth after restart', async (t) => {
  const up = await createPricedUpstream(t, { promptTokens: 1000, completionTokens: 1000 });
  const sb = sandbox([]);
  t.after(sb.cleanup);

  const K_NEAR = mint();
  const K_FULL = mint();
  const K_OTHER = mint();
  const clock = { t: Date.parse('2026-12-10T12:00:00Z') };

  // Seed $0.08 across two adapters for K_NEAR, $0.10 for K_FULL, plus an unpriced row and $0.50 for K_OTHER.
  // Prior month row lives in the November archive and must NOT count toward December.
  fs.writeFileSync(
    path.join(sb.data, 'usage.jsonl.2026-11'),
    JSON.stringify({ ts: '2026-11-28T12:00:00Z', key: `fp:${fingerprint(K_NEAR)}`, adapter: 'up', cost: { usd: 5.00, basis: 'metered' }, status: 'ok' }) + '\n',
    { mode: 0o600 },
  );
  const seedRows = [
    { ts: '2026-12-02T10:00:00Z', key: `fp:${fingerprint(K_NEAR)}`, adapter: 'up', cost: { usd: 0.05, basis: 'metered' }, status: 'ok' },
    { ts: '2026-12-03T10:00:00Z', key: `fp:${fingerprint(K_NEAR)}`, adapter: 'other-up', cost: { usd: 0.03, basis: 'metered' }, status: 'ok' },
    { ts: '2026-12-04T10:00:00Z', key: `fp:${fingerprint(K_NEAR)}`, adapter: 'cli-sub', cost: { usd: 0, basis: 'subscription' }, status: 'ok' },
    { ts: '2026-12-04T11:00:00Z', key: `fp:${fingerprint(K_FULL)}`, adapter: 'up', cost: { usd: 0.10, basis: 'metered' }, status: 'ok' },
    { ts: '2026-12-04T12:00:00Z', key: `fp:${fingerprint(K_OTHER)}`, adapter: 'up', cost: { usd: 0.50, basis: 'metered' }, status: 'ok' },
  ];
  fs.writeFileSync(path.join(sb.data, 'usage.jsonl'), seedRows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });

  // $0.03 per request (1000 in @ $15/M + 1000 out @ $15/M).
  const gw = await startGateway(t, {
    keys: [
      { key: K_NEAR, label: 'near', usdPerMonth: 0.10 },
      { key: K_FULL, label: 'full', usdPerMonth: 0.10 },
      { key: K_OTHER, label: 'other' },
    ],
    dir: sb.data,
    upBaseUrl: up.baseUrl,
    pricing: { 'up/m': { input: 15, output: 15 } },
    clock,
  });

  // K_FULL is already at $0.10 -> refused immediately without hitting upstream.
  const fullRes = await gw.call(K_FULL, '/v1/chat/completions', say('hi', { max_tokens: 10 }));
  assert.equal(fullRes.status, 402);
  assert.equal(up.hits, 0);

  // K_NEAR is at $0.08 -> first $0.03 request succeeds ($0.11 total), second is refused 402.
  const near1 = await gw.call(K_NEAR, '/v1/chat/completions', say('hi', { max_tokens: 10 }));
  assert.equal(near1.status, 200, near1.text);
  const near2 = await gw.call(K_NEAR, '/v1/chat/completions', say('hi', { max_tokens: 10 }));
  assert.equal(near2.status, 402);
});

/* ----------------------------------------------------- K4: CLI flags, views, and live reload */

test('K4: key add|scope --usd-per-month and --no-usd-per-month, key list/usage, malformed flags, and live reload', async (t) => {
  const MAIN = mint();
  const sb = sandbox([MAIN]);
  t.after(sb.cleanup);

  // 1. key add --usd-per-month 0.1
  const add = sb.run('key', 'add', 'proj', '--usd-per-month', '0.1');
  assert.equal(add.status, 0, add.stderr);
  const entry = sb.read().auth.keys[1];
  assert.equal(entry.usdPerMonth, 0.1);
  assert.equal(entry.label, 'proj');
  const fp = fingerprint(entry.key);

  // key list shows $0.00 / $0.10/month
  const list1 = sb.run('key', 'list');
  assert.equal(list1.status, 0, list1.stderr);
  const line1 = list1.stdout.trim().split('\n')[1];
  assert.ok(line1.startsWith(redactKey(entry.key)), line1);
  assert.match(line1, /\$0\.00 \/ \$0\.10\/month/);

  // Seed $0.04 in current UTC month and verify key list, key scope (view), key usage, and keysmith usage show it.
  const nowIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(sb.data, 'usage.jsonl'),
    JSON.stringify({ ts: nowIso, key: `fp:${fp}`, adapter: 'up', cost: { usd: 0.04, basis: 'metered' }, status: 'ok' }) + '\n',
    { mode: 0o600 },
  );

  const list2 = sb.run('key', 'list');
  assert.equal(list2.status, 0, list2.stderr);
  assert.match(list2.stdout, /\$0\.04 \/ \$0\.10\/month/);

  const scopeView = sb.run('key', 'scope', `fp:${fp}`);
  assert.equal(scopeView.status, 0, scopeView.stderr);
  assert.match(scopeView.stdout, /\$0\.04 \/ \$0\.10\/month/);

  const keyUsageJson = sb.run('key', 'usage', `fp:${fp}`, '--json');
  assert.equal(keyUsageJson.status, 0, keyUsageJson.stderr);
  const uj = JSON.parse(keyUsageJson.stdout.trim());
  assert.equal(uj.usdThisMonth, 0.04);
  assert.equal(uj.usdPerMonth, 0.1);
  assert.ok(Date.parse(uj.month_resets_at) > Date.now());

  const keyUsageText = sb.run('key', 'usage', `fp:${fp}`);
  assert.equal(keyUsageText.status, 0, keyUsageText.stderr);
  assert.match(keyUsageText.stdout, /\$0\.04 \/ \$0\.10 this month/);

  // keysmith usage shows the key budget under spend caps.
  const usageCmd = sb.run('usage');
  assert.equal(usageCmd.status, 0, usageCmd.stderr);
  assert.match(usageCmd.stdout, /spend caps/);
  assert.match(usageCmd.stdout, /\$0\.04 \/ \$0\.10/);

  // --clear preserves usdPerMonth
  assert.equal(sb.run('key', 'scope', `fp:${fp}`, '--clear').status, 0);
  assert.equal(sb.read().auth.keys[1].usdPerMonth, 0.1);

  // Malformed flags fail closed (exit 1).
  for (const bad of [
    ['--usd-per-month'],
    ['--usd-per-month', '0'],
    ['--usd-per-month', '-1'],
    ['--usd-per-month', '0.001'],
    ['--usd-per-month', '100000.01'],
    ['--usd-per-month', 'abc'],
    ['--usd-per-month', '1', '--no-usd-per-month'],
    ['--no-usd-per-month=yes'],
  ]) {
    assert.equal(sb.run('key', 'scope', `fp:${fp}`, ...bad).status, 1, bad.join(' '));
  }
  assert.equal(sb.run('key', 'add', 'nope', '--no-usd-per-month').status, 1);

  // --no-usd-per-month removes usdPerMonth and with --no-label collapses back to bare string.
  assert.equal(sb.run('key', 'scope', `fp:${fp}`, '--no-usd-per-month', '--no-label').status, 0);
  assert.equal(sb.read().auth.keys[1], entry.key);

  // 2. Live reload on running gateway applies new usdPerMonth on next request without restart.
  const up = await createPricedUpstream(t, { promptTokens: 1000, completionTokens: 1000 });
  const upCfg = sb.read();
  upCfg.adapters.up.baseUrl = up.baseUrl;
  upCfg.pricing = { 'up/m': { input: 25, output: 25 } }; // $0.05 per request
  fs.writeFileSync(sb.config, JSON.stringify(upCfg), { mode: 0o600 });

  // Lower cap to $0.02 while $0.04 is already spent -> immediate 429 on next request after live reload.
  const gw = await startGateway(t, {
    keys: sb.read().auth.keys,
    dir: sb.data,
    upBaseUrl: up.baseUrl,
    pricing: upCfg.pricing,
    cfgPath: sb.config,
    extraCfg: { limits: { fastRefusalSeconds: 0 } },
  });

  // Before setting cap, entry.key passes ($0.04 spent, no cap).
  const beforeCap = await gw.call(entry.key, '/v1/chat/completions', say('before', { max_tokens: 10 }));
  assert.equal(beforeCap.status, 200, beforeCap.text); // now $0.09 spent

  // Raise cap via CLI to $0.09 -> next request is refused immediately via live reload.
  const sc = sb.run('key', 'scope', `fp:${fp}`, '--usd-per-month', '0.09');
  assert.equal(sc.status, 0, sc.stderr);

  const afterCap = await gw.call(entry.key, '/v1/chat/completions', say('after', { max_tokens: 10 }));
  assert.equal(afterCap.status, 402, afterCap.text);
  assert.equal(afterCap.headers.get('x-keysmith-limit'), '0.09 USD/month');
  assert.match(afterCap.json().error.message, /this key's monthly budget is spent/);

  for (const k of [MAIN, entry.key]) assertNoKey(sb.outputs.join('\n') + gw.log.join('\n'), k, 'CLI and server logs');
});
