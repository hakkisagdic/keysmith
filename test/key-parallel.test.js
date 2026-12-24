/**
 * Per-key concurrent metered-POST cap (`parallel`), acceptance checks K1–K4:
 * parsing/fail-closed rules, CLI flags (`key add|scope|list`), streaming concurrency cap,
 * slot cleanup on client abort/upstream error/cache hit, unscoped/global maxConcurrent parity,
 * and live key reload without resetting active in-flight counts.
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
import { UsageLog } from '../src/usage.js';
import { fingerprint, redactKey } from '../src/redact.js';
import { describeParallel, parallelOf, parseKeys, targetDecision } from '../src/keys.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const mint = () => 'ks_' + crypto.randomBytes(24).toString('base64url');

function assertNoKey(text, key, where) {
  assert.ok(!text.includes(key), `${where}: the full key was printed`);
  for (let i = 3; i + 8 <= key.length; i++) {
    assert.ok(!text.includes(key.slice(i, i + 8)), `${where}: 8 characters of a key were printed`);
  }
}

function sandbox(keys, upBaseUrl = 'http://127.0.0.1:1/v1') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-parallel-cli-'));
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
      adapters: {
        up: { kind: 'http', wire: 'openai', baseUrl: upBaseUrl, apiKey: false, models: ['m'] },
      },
      aliases: {},
    }),
    { mode: 0o600 },
  );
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

/**
 * Controllable fake OpenAI-compatible HTTP upstream.
 * Supports gated SSE streams, instant JSON completions, and forced 500 errors.
 */
async function createSlowUpstream(t) {
  const held = [];
  let hits = 0;
  let mode = 'normal'; // 'normal' | 'error'

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      hits++;
      const body = raw ? JSON.parse(raw) : {};
      if (mode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom', type: 'server_error' } }));
        return;
      }
      const lastText = String(body.messages?.at(-1)?.content || '');
      const shouldHold = lastText.startsWith('hold:');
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
                usage: { prompt_tokens: 4, completion_tokens: 2 },
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          }
        };
        if (!shouldHold) {
          finish();
          return;
        }
        let abortedResolve;
        const aborted = new Promise((r) => { abortedResolve = r; });
        res.on('close', () => {
          settled = true;
          abortedResolve();
        });
        held.push({ finish, aborted });
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${hits}`,
          object: 'chat.completion',
          model: body.model || 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      );
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    get hits() { return hits; },
    held,
    setMode(m) { mode = m; },
    releaseAll() {
      for (const h of held) h.finish();
    },
  };
}

async function startGateway(t, { keys, dir, upBaseUrl, cfgPath = null, extraCfg = {} }) {
  const cfg = {
    ...(cfgPath ? { _path: cfgPath } : {}),
    auth: { enabled: true, keys },
    limits: { streamHoldMs: 50, ...(extraCfg.limits || {}) },
    ...(extraCfg.cache ? { cache: extraCfg.cache } : {}),
    adapters: {
      up: { kind: 'http', wire: 'openai', baseUrl: upBaseUrl, apiKey: false, models: ['m'] },
    },
    aliases: {},
  };
  const log = [];
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'));
  const server = createServer(new Gateway(cfg), cfg, { usage, log: (m) => log.push(m) });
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

async function waitFor(fn, timeoutMs = 2000) {
  const start = Date.now();
  while (!(await fn())) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

const say = (content = 'hi', extra = {}) => ({ model: 'up/m', messages: [{ role: 'user', content }], ...extra });

/* ----------------------------------------------------- unit & fail-closed parsing */

test('parallelOf and parseKeys validate 1..256 and fail closed on invalid or duplicate differing entries', () => {
  assert.equal(parallelOf({ key: 'k' }), null);
  assert.equal(parallelOf({ key: 'k', parallel: 1 }), 1);
  assert.equal(parallelOf({ key: 'k', parallel: 256 }), 256);
  assert.equal(describeParallel(null), '');
  assert.equal(describeParallel(4), 'parallel 4');

  for (const bad of [0, -1, 257, 1.5, '2', null, true]) {
    assert.throws(() => parallelOf({ key: 'k', parallel: bad }), /"parallel" must be a whole number from 1 to 256/);
  }

  const badKeys = [0, -1, 257, 1.5, '4', null].map((v, idx) => ({ key: mint(), label: `bad-${idx}`, parallel: v }));
  const parsed = parseKeys(badKeys);
  assert.equal(parsed.issues.length, badKeys.length);
  for (let i = 0; i < badKeys.length; i++) {
    assert.ok(parsed.entries[i].scope?.invalid);
    assert.equal(targetDecision(parsed.entries[i].scope, 'up', ['m']).ok, false);
    assert.ok(parsed.issues[i].includes(`fp:${fingerprint(badKeys[i].key)}`));
    assertNoKey(parsed.issues[i], badKeys[i].key, 'parseKeys invalid parallel');
  }

  const DUP = mint();
  const dup = parseKeys([{ key: DUP, parallel: 1 }, { key: DUP, parallel: 2 }]);
  assert.ok(dup.entries.every((e) => e.scope?.invalid));
  assert.match(dup.issues[0], /different parallel limits/);

  const SAME = mint();
  assert.equal(parseKeys([{ key: SAME, parallel: 3 }, { key: SAME, parallel: 3 }]).issues.length, 0);
});

/* ----------------------------------------------------- CLI add / scope / list */

test('key add and key scope manage --parallel and --no-parallel, and key list prints parallel N', async () => {
  const MAIN = mint();
  const sb = sandbox([MAIN]);
  try {
    const add = sb.run('key', 'add', 'worker', '--parallel', '4');
    assert.equal(add.status, 0, add.stderr);
    const entry = sb.read().auth.keys[1];
    assert.equal(entry.parallel, 4);
    assert.equal(entry.label, 'worker');

    const list1 = sb.run('key', 'list');
    assert.equal(list1.status, 0, list1.stderr);
    const line1 = list1.stdout.trim().split('\n')[1];
    assert.ok(line1.startsWith(redactKey(entry.key)), line1);
    assert.match(line1, /parallel 4/);

    const fp = fingerprint(entry.key);
    assert.equal(sb.run('key', 'scope', `fp:${fp}`, '--parallel', '8').status, 0);
    assert.equal(sb.read().auth.keys[1].parallel, 8);
    assert.match(sb.run('key', 'list').stdout, /parallel 8/);

    assert.equal(sb.run('key', 'scope', `fp:${fp}`, '--clear').status, 0);
    assert.equal(sb.read().auth.keys[1].parallel, 8, '--clear preserves parallel');

    assert.equal(sb.run('key', 'scope', `fp:${fp}`, '--no-parallel', '--no-label').status, 0);
    assert.equal(sb.read().auth.keys[1], entry.key, 'collapses back to bare string when all fields cleared');

    for (const bad of [
      ['--parallel'],
      ['--parallel', '0'],
      ['--parallel', '257'],
      ['--parallel', '1.5'],
      ['--parallel', 'abc'],
      ['--parallel', '2', '--no-parallel'],
      ['--no-parallel=yes'],
    ]) {
      assert.equal(sb.run('key', 'scope', `fp:${fp}`, ...bad).status, 1, bad.join(' '));
    }

    for (const k of [MAIN, entry.key]) assertNoKey(sb.outputs.join('\n'), k, 'CLI output');
  } finally {
    await sb.cleanup();
  }
});

/* ----------------------------------------------------- K1: parallel 1 cap */

test('K1: --parallel 1 lets one stream run, refuses second with 429 Retry-After: 1 and limited usage row excluded from perDay', async (t) => {
  const up = await createSlowUpstream(t);
  const sb = sandbox([]);
  t.after(sb.cleanup);
  const K1 = mint();
  const OTHER = mint();
  const keys = [{ key: K1, label: 'solo', parallel: 1, perDay: 5 }, OTHER];
  const gw = await startGateway(t, { keys, dir: sb.data, upBaseUrl: up.baseUrl });

  const s1 = await openStream(gw.port, K1, say('hold:stream-1'));
  assert.equal(s1.status, 200);
  await s1.firstChunk;

  const r2 = await gw.call(K1, '/v1/chat/completions', say('stream-2', { stream: true }));
  assert.equal(r2.status, 429, r2.text);
  assert.equal(r2.headers.get('retry-after'), '1');
  assert.equal(r2.json().error.type, 'rate_limit_error');
  assert.match(r2.json().error.message, /too many concurrent requests for this key \(parallel=1\)/);
  assertNoKey(r2.text, K1, '429 body');
  assert.ok(!r2.text.includes(fingerprint(K1)));
  assert.ok(!r2.text.includes('solo'));
  assert.equal(up.hits, 1, 'refused request never reaches upstream');

  // Another key without parallel is unaffected while K1's slot is held.
  const otherRes = await gw.call(OTHER, '/v1/chat/completions', say('other'));
  assert.equal(otherRes.status, 200, otherRes.text);

  // Listing routes/models is not blocked by parallel.
  assert.equal((await gw.call(K1, '/v1/models')).status, 200);

  up.releaseAll();
  const done1 = await s1.done;
  assert.equal(done1.status, 200);
  assert.match(done1.raw, /part2/);

  // After completion, slot is free and the next request returns 200.
  const after = await gw.call(K1, '/v1/chat/completions', say('after'));
  assert.equal(after.status, 200, after.text);

  // Refused request wrote status: limited and did not consume perDay (2 ok requests, 1 limited).
  const rows = fs.readFileSync(gw.usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const k1Rows = rows.filter((r) => r.key === `fp:${fingerprint(K1)}`);
  assert.equal(k1Rows.filter((r) => r.status === 'limited').length, 1);
  assert.equal(k1Rows.filter((r) => r.status === 'limited')[0].limit, 'parallel');
  const usageResp = (await gw.call(OTHER, '/v1/keysmith/usage')).json();
  assert.equal(usageResp.daily.find((d) => d.label === 'solo').requests, 2);
});

/* ----------------------------------------------------- K2: cleanup on abort, error, cache hit */

test('K2: client drop mid-stream, upstream error, and response cache hit all release the parallel slot in finally', async (t) => {
  const up = await createSlowUpstream(t);
  const sb = sandbox([]);
  t.after(sb.cleanup);
  const K = mint();
  const gw = await startGateway(t, {
    keys: [{ key: K, label: 'dropper', parallel: 1 }],
    dir: sb.data,
    upBaseUrl: up.baseUrl,
    extraCfg: { cache: { enabled: true } },
  });

  // 1. Client drops first stream mid-way -> upstream sees disconnect -> slot frees -> next request gets 200.
  const s1 = await openStream(gw.port, K, say('hold:drop-me'));
  assert.equal(s1.status, 200);
  await s1.firstChunk;
  s1.abort();
  await s1.done;
  await up.held[0].aborted;

  let next = null;
  await waitFor(async () => {
    const res = await gw.call(K, '/v1/chat/completions', say('after-drop'));
    if (res.status === 200) {
      next = res;
      return true;
    }
    return false;
  });
  assert.equal(next.status, 200);

  // 2. Upstream 500 error (mapped to 502 by gateway) releases slot in finally.
  up.setMode('error');
  const errRes = await gw.call(K, '/v1/chat/completions', say('will-500'));
  assert.equal(errRes.status, 502);
  up.setMode('normal');
  const okAfterErr = await gw.call(K, '/v1/chat/completions', say('after-500'));
  assert.equal(okAfterErr.status, 200, okAfterErr.text);

  // 3. Response cache hit releases slot in finally.
  const cachedPrompt = say('cache-me', { temperature: 0 });
  const c1 = await gw.call(K, '/v1/chat/completions', cachedPrompt);
  assert.equal(c1.status, 200);
  const hitsBefore = up.hits;
  const c2 = await gw.call(K, '/v1/chat/completions', cachedPrompt);
  assert.equal(c2.status, 200);
  assert.equal(c2.headers.get('x-keysmith-cache'), 'hit');
  assert.equal(up.hits, hitsBefore, 'cache hit did not hit upstream');
  const c3 = await gw.call(K, '/v1/chat/completions', say('after-cache-hit'));
  assert.equal(c3.status, 200, c3.text);
});

/* ----------------------------------------------------- K3: unscoped & global maxConcurrent */

test('K3: keys without parallel run concurrently up to global limits.maxConcurrent unchanged', async (t) => {
  const up = await createSlowUpstream(t);
  const sb = sandbox([]);
  t.after(sb.cleanup);
  const K = mint();
  const gw = await startGateway(t, {
    keys: [K],
    dir: sb.data,
    upBaseUrl: up.baseUrl,
    extraCfg: { limits: { maxConcurrent: 2, streamHoldMs: 50 } },
  });

  const s1 = await openStream(gw.port, K, say('hold:g1'));
  await s1.firstChunk;
  const s2 = await openStream(gw.port, K, say('hold:g2'));
  await s2.firstChunk;
  assert.equal(s1.status, 200);
  assert.equal(s2.status, 200);

  const r3 = await gw.call(K, '/v1/chat/completions', say('g3'));
  assert.equal(r3.status, 429);
  assert.match(r3.json().error.message, /maxConcurrent=2/);

  up.releaseAll();
  await Promise.all([s1.done, s2.done]);
});

/* ----------------------------------------------------- K4: live reload without resetting in-flight */

test('K4: key scope --parallel 2 on a running server applies on next request without resetting in-flight counts', async (t) => {
  const up = await createSlowUpstream(t);
  const K = mint();
  const fp = fingerprint(K);
  const sb = sandbox([{ key: K, label: 'live', parallel: 1 }], up.baseUrl);
  t.after(sb.cleanup);

  const gw = await startGateway(t, {
    keys: sb.read().auth.keys,
    dir: sb.data,
    upBaseUrl: up.baseUrl,
    cfgPath: sb.config,
  });

  // Request 1 holds the single parallel=1 slot.
  const s1 = await openStream(gw.port, K, say('hold:inflight-1'));
  assert.equal(s1.status, 200);
  await s1.firstChunk;

  const refusedBefore = await gw.call(K, '/v1/chat/completions', say('refused-at-1'));
  assert.equal(refusedBefore.status, 429);
  assert.match(refusedBefore.json().error.message, /too many concurrent requests for this key \(parallel=1\)/);

  // Raise cap to parallel=2 via CLI while request 1 is still running.
  const sc = sb.run('key', 'scope', `fp:${fp}`, '--parallel', '2');
  assert.equal(sc.status, 0, sc.stderr);

  // Request 2 now gets admitted (count becomes 2 because request 1's slot was preserved across reload).
  const s2 = await openStream(gw.port, K, say('hold:inflight-2'));
  assert.equal(s2.status, 200);
  await s2.firstChunk;

  // Request 3 hits the new parallel=2 cap (proving request 1 was not forgotten on reload).
  const refusedAt2 = await gw.call(K, '/v1/chat/completions', say('refused-at-2'));
  assert.equal(refusedAt2.status, 429, refusedAt2.text);
  assert.match(refusedAt2.json().error.message, /too many concurrent requests for this key \(parallel=2\)/);

  up.releaseAll();
  const [d1, d2] = await Promise.all([s1.done, s2.done]);
  assert.equal(d1.status, 200);
  assert.equal(d2.status, 200);
});
