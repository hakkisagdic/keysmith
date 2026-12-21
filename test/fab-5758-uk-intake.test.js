/**
 * FAB-5758-UK, fix round 3: every path that takes in reported usage from outside keysmith goes
 * through ONE helper (takeReportedUsage, src/reported-usage.js), and a total-only report's total is
 * carried on each of them to the row (`reportedTotal`) and the daily limit (rowTokens / sourceTokens).
 * The contract: a total is never written as output; no run counts 0 unless it really reported 0; a
 * total-only row stays unpriced.
 *
 * The inventory test below lists every place in src/ that reads reported usage and fails when one
 * reads it without the helper. The other tests go through the real path (upstream or CLI -> adapter
 * or relay -> stamp -> UsageLog.record -> rowTokens / sourceTokens / DailyQuota); the HTTP and relay
 * paths of test/relayed-usage.test.js assert the same for 15 request paths.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliAdapter } from '../src/cli-adapter.js';
import { Gateway } from '../src/gateway.js';
import { CLI_PROFILES, HTTP_PROFILES } from '../src/profiles.js';
import { DailyQuota, rowTokens, sourceTokens } from '../src/quota.js';
import { harnessJson } from '../src/parsers.js';
import { fingerprint } from '../src/redact.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { waitFor } from './wait-for.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/* ------------------------------------------------------------------------- the inventory */

/**
 * Every top-level function in src/ that reads reported usage from outside: a provider's answer or
 * error, a relayed frame, an embeddings answer, a Gemini Live frame, a CLI's usage or stats block.
 * Each must call takeReportedUsage.
 */
const INTAKE = {
  'http-adapter.js': ['extractUhpUsage', 'parseOpenaiStream', 'parseAnthropicStream', 'upstreamError'],
  'server.js': ['extractEmbeddingsUsage', 'extractRelayedUsage'],
  'ws-relay.js': ['createUsageTracker'],
  'parsers.js': ['normaliseUsage', 'extractGeminiStatsUsage'],
};
/**
 * The places that read usage and are no intake, each with why. Anything not listed here or in INTAKE
 * that calls normalizeReportedUsage or reads a provider's usage field fails the inventory.
 */
const NOT_INTAKE = {
  'server.js': {
    stamp: 'the canonical re-check of usage an intake already took (a total-only shape becomes reportedTotal here)',
    stampFailedLeg: 'the same re-check for a failed leg',
    usageFromCachedCompletion: "keysmith's own cached answer, not an upstream's report; a cache hit counts 0",
  },
  'usage.js': {
    computeCost: 'pricing re-checks the canonical usage a row already holds',
  },
  'batch.js': {
    resultUsd: 'outside FAB-5758-UK: an Anthropic batch result always carries input_tokens/output_tokens (open point)',
    fetchResults: 'outside FAB-5758-UK: an owner job refuses a result without input_tokens/output_tokens (open point)',
  },
};
/** A provider's usage, as read: a call of the normalizer, or a field of a wire's usage object. */
const READS = /\b(?:normalizeReportedUsage|takeReportedUsage)\(|\.\s*(?:total_tokens|prompt_tokens|input_tokens|output_tokens|completion_tokens|usageMetadata|promptTokenCount|candidatesTokenCount|responseTokenCount|totalTokenCount)\b/;
/** A top-level declaration: a function, a class (its methods are its own), or a const. */
const TOP_LEVEL = /^(?:export\s+)?(?:(?:async\s+)?function\s*\*?\s*|class\s+|(?:const|let)\s+)([A-Za-z_$][\w$]*)/;

function sourceFiles(dir, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((d) => {
    const name = path.join(rel, d.name);
    if (d.isDirectory()) return sourceFiles(dir, name);
    return d.name.endsWith('.js') ? [name] : [];
  });
}

/** `{ file, fn, line, text }` for every read of reported usage in src/, and each function's body. */
export function usageReads(dir = SRC) {
  const reads = [];
  const bodies = new Map();
  for (const file of sourceFiles(dir)) {
    if (file === 'reported-usage.js') continue;
    let fn = null;
    fs.readFileSync(path.join(dir, file), 'utf8').split('\n').forEach((line, i) => {
      const top = line.match(TOP_LEVEL);
      if (top) fn = top[1];
      const key = `${file}#${fn}`;
      bodies.set(key, (bodies.get(key) || '') + line + '\n');
      const code = line.replace(/\/\/.*$/, '');
      if (/^\s*(?:\*|\/\*\*?)/.test(code)) return;
      if (READS.test(code)) reads.push({ file, fn, line: i + 1, text: line.trim() });
    });
  }
  return { reads, bodies };
}

export function inventoryProblems(dir = SRC) {
  const { reads, bodies } = usageReads(dir);
  const problems = [];
  for (const [file, fns] of Object.entries(INTAKE)) {
    for (const fn of fns) {
      const body = bodies.get(`${file}#${fn}`);
      if (!body) problems.push(`${file} ${fn}: the intake function is gone (update the inventory)`);
      else if (!/\btakeReportedUsage\(/.test(body)) problems.push(`${file} ${fn}: reads reported usage without takeReportedUsage`);
      else if (/\bnormalizeReportedUsage\(/.test(body) && !/\{\s*canonical:\s*true\s*\}/.test(body)) {
        problems.push(`${file} ${fn}: calls normalizeReportedUsage on an outside report beside the helper`);
      }
    }
  }
  for (const r of reads) {
    if (INTAKE[r.file]?.includes(r.fn) || NOT_INTAKE[r.file]?.[r.fn]) continue;
    // A parser line that hands a field to normaliseUsage (an intake) reads nothing itself.
    if (r.file === 'parsers.js' && /\bnormaliseUsage\(/.test(r.text)) continue;
    if (/\btakeReportedUsage\(/.test(r.text)) {
      problems.push(`${r.file}:${r.line} (${r.fn}): a new intake through the helper: list it in INTAKE`);
      continue;
    }
    problems.push(`${r.file}:${r.line} (${r.fn}): reads reported usage outside the shared helper: ${r.text.slice(0, 120)}`);
  }
  return problems;
}

test('inventory: every place in src/ that reads reported usage calls the shared helper (takeReportedUsage)', () => {
  assert.deepEqual(inventoryProblems(), []);
  // The inventory is not empty by accident: each listed intake is found, and reads are seen.
  const { reads } = usageReads();
  for (const [file, fns] of Object.entries(INTAKE)) {
    for (const fn of fns) assert.ok(reads.some((r) => r.file === file && r.fn === fn), `${file} ${fn} reads reported usage`);
  }
});

test('inventory: a path that reads reported usage without the helper is caught', () => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-intake-'));
  try {
    for (const file of sourceFiles(SRC)) {
      fs.mkdirSync(path.join(copy, path.dirname(file)), { recursive: true });
      fs.copyFileSync(path.join(SRC, file), path.join(copy, file));
    }
    const edit = (file, from, to) => {
      const p = path.join(copy, file);
      const text = fs.readFileSync(p, 'utf8');
      assert.ok(text.includes(from), `${file} has ${from}`);
      fs.writeFileSync(p, text.replace(from, to));
    };
    // 1. An intake that goes back to the bare normalizer.
    edit('server.js', 'return takeReportedUsage(JSON.parse(rawText)?.usage', 'return normalizeReportedUsage(JSON.parse(rawText)?.usage');
    // 2. A new path that reads a provider's usage by hand.
    fs.appendFileSync(path.join(copy, 'gateway.js'), '\nfunction readTotal(d) {\n  return d.usage?.total_tokens ?? 0;\n}\n');
    const problems = inventoryProblems(copy);
    assert.ok(problems.some((p) => p.startsWith('server.js extractEmbeddingsUsage')), problems.join('\n'));
    assert.ok(problems.some((p) => p.startsWith('gateway.js:') && p.includes('(readTotal)')), problems.join('\n'));
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------------- the real paths */

const STUB = fileURLToPath(new URL('./stubs/agy-emu.mjs', import.meta.url));
const mint = () => 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEY = mint();
const GOOGLE_KEY = 'AIzaSy' + crypto.randomBytes(30).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 33);
const ANSWER = { prompt_tokens: 6, completion_tokens: 2 };
/** Zero placeholders, a cache count and a total: a split with a cache count, not a total-only report. */
const CACHE_SPLIT = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 100, prompt_tokens_details: { cached_tokens: 50 } };
const FAIL_SPLIT = { prompt_tokens: 10, completion_tokens: 5 };
/*
 * Gemini CLI's real `--output-format json` sample (test/fixtures/gemini-cli-json-stats.json, the
 * JsonFormatter fixture of google-gemini/gemini-cli; see test/fab-5758-uk.test.js): `input` 13745 is
 * prompt 24401 - cached 10656. Here `input` is listed before `prompt`, so key order cannot decide.
 */
const GEMINI_REAL = JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-cli-json-stats.json', import.meta.url), 'utf8'));
const GEMINI_INPUT_FIRST = {
  response: 'fixture answer',
  stats: { models: { 'gemini-2.5-pro': { tokens: { input: 13745, prompt: 24401, candidates: 215, total: 24719, cached: 10656, thoughts: 103, tool: 0 } } } },
};

let dir, server, base, gateway, usageLog, upstream, live;
const liveScript = [];

function stubCli(name, printed) {
  const file = path.join(dir, name);
  const text = printed.map((l) => JSON.stringify(l)).join('\n') + '\n';
  fs.writeFileSync(file, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(text)});\n`, { mode: 0o755 });
  return file;
}

/* A minimal RFC 6455 framer for the Gemini Live upstream stub and client (text and close frames). */
function wsFrame(opcode, payload, masked) {
  const data = Buffer.from(payload);
  assert.ok(data.length < 126);
  const head = Buffer.from([0x80 | opcode, (masked ? 0x80 : 0) | data.length]);
  if (!masked) return Buffer.concat([head, data]);
  const mask = crypto.randomBytes(4);
  return Buffer.concat([head, mask, Buffer.from(data.map((b, i) => b ^ mask[i & 3]))]);
}
function wsReader(socket, head, onFrame) {
  let buf = Buffer.from(head || []);
  const parse = () => {
    while (buf.length >= 2) {
      const masked = (buf[1] & 0x80) !== 0;
      const len = buf[1] & 0x7f;
      assert.ok(len < 126);
      const need = 2 + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(2 + (masked ? 4 : 0), need);
      if (masked) payload = Buffer.from(payload.map((b, i) => b ^ buf[2 + (i & 3)]));
      onFrame(buf[0] & 0x0f, payload);
      buf = buf.subarray(need);
    }
  };
  parse();
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    parse();
  });
}
const accept = (key) => crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-fab-5758-uk-intake-'));
  upstream = http.createServer(async (req, res) => {
    const source = req.url.split('/')[1];
    for await (const _ of req);
    if (source === 'failsplit') {
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'fixture failure' }, usage: FAIL_SPLIT }));
    }
    const usage = source === 'cachesplit' ? CACHE_SPLIT : source === 'uhpodd' ? 'fixture' : source === 'uhpnum' ? 7 : ANSWER;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' }], status: 'completed', usage }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const up = `http://127.0.0.1:${upstream.address().port}`;

  // The Gemini Live upstream: after the client's setup frame, the next script's frames, then a wait for close.
  live = http.createServer((req, res) => res.end());
  live.on('upgrade', (req, socket, head) => {
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept(req.headers['sec-websocket-key'])}\r\n\r\n`);
    const frames = liveScript.shift() || [];
    let seen = 0;
    wsReader(socket, head, (opcode) => {
      seen += 1;
      if (opcode === 0x8) {
        socket.end(wsFrame(0x8, Buffer.from([0x03, 0xe8]), false));
      } else if (seen === 1) {
        for (const f of frames) socket.write(wsFrame(0x1, JSON.stringify(f), false));
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((r) => live.listen(0, '127.0.0.1', r));

  const httpAdapter = (id, wire = 'openai') => ({ kind: 'http', wire, baseUrl: `${up}/${id}/v1`, apiKey: false, models: ['m'] });
  const cfg = {
    auth: { enabled: true, keys: [{ key: KEY, label: 'intake', tokensPerDay: 10_000_000 }] },
    limits: { streamHoldMs: 200, streamKeepaliveMs: 0 },
    adapters: {
      cachesplit: httpAdapter('cachesplit'),
      failsplit: httpAdapter('failsplit'),
      answer: httpAdapter('answer'),
      canonical: httpAdapter('answer'),
      uhpodd: httpAdapter('uhpodd', 'uhp'),
      uhpnum: httpAdapter('uhpnum', 'uhp'),
      geminireal: { kind: 'cli', bin: stubCli('geminireal', [GEMINI_REAL]), args: ['{prompt}'], parser: 'harness-json', models: ['m'], cwd: path.join(dir, 'ws-geminireal') },
      geminifirst: { kind: 'cli', bin: stubCli('geminifirst', [GEMINI_INPUT_FIRST]), args: ['{prompt}'], parser: 'harness-json', models: ['m'], cwd: path.join(dir, 'ws-geminifirst') },
      google: {
        ...structuredClone(HTTP_PROFILES.google), profile: 'google',
        baseUrl: `http://127.0.0.1:${live.address().port}/v1beta/openai`, liveUrl: `ws://127.0.0.1:${live.address().port}`,
        apiKey: GOOGLE_KEY, modelsOnly: true, models: ['gemini-live-fixture'],
      },
    },
    aliases: { failfirst: ['failsplit/m', 'answer/m'] },
    pricing: { 'cachesplit/m': { input: 1000, output: 1000, cacheRead: 100 } },
  };
  gateway = new Gateway(cfg, { log: () => {} });
  const p = CLI_PROFILES.agy;
  gateway.adapters.set('agy', new CliAdapter('agy', {
    bin: STUB, args: p.args, emulateArgs: p.emulateArgs, parser: p.parser, cwd: path.join(dir, 'ws-agy'),
    workspaceFiles: p.workspaceFiles, stopAtToolCall: true, toolMode: 'emulate', timeoutMs: 180_000,
  }));
  // A canonical `{ total }` report alone (no zero placeholders), as an adapter's usage event.
  gateway.adapters.get('canonical').complete = async function* () {
    yield { type: 'delta', text: 'fixture answer' };
    yield { type: 'usage', usage: { total: 512 } };
    yield { type: 'done', finishReason: 'stop' };
  };
  usageLog = new UsageLog(path.join(dir, 'usage.jsonl'));
  server = createServer(gateway, cfg, { usage: usageLog, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await gateway.close();
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  await new Promise((r) => live.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

const fp = fingerprint(KEY);
const rows = () => usageLog.readAll().filter((r) => r.key === `fp:${fp}`);

/** One chat completion; the row it wrote as stored, and its tokens seeded from the log alone. */
async function chat(model, { status = 200, extra = {}, endpoint = 'chat/completions' } = {}) {
  const before = rows().length;
  const res = await fetch(`${base}/v1/${endpoint}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], ...extra }),
  });
  const text = await res.text();
  assert.equal(res.status, status, text);
  await waitFor(() => rows().length > before, 'the usage row');
  return rows().at(-1);
}

// A3 (agy, src/ws-relay.js createUsageTracker): Gemini Live turns that report only a total.
test('Gemini Live total-only turns: the daily limit counts the total, the split stays unknown and unpriced (A3)', async () => {
  const session = async (frames) => {
    liveScript.push(frames);
    const before = rows().length;
    const wsKey = crypto.randomBytes(16).toString('base64');
    const socket = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: server.address().port, path: '/v1/live/gemini?model=gemini-live-fixture',
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': wsKey, authorization: `Bearer ${KEY}` },
      });
      req.on('upgrade', (res, sock, head) => {
        let got = 0;
        wsReader(sock, head, (opcode) => {
          if (opcode === 0x1 && ++got === frames.length) sock.write(wsFrame(0x8, Buffer.from([0x03, 0xe8]), true));
        });
        sock.on('error', () => {});
        resolve(sock);
      });
      req.on('response', (res) => reject(new Error(`no upgrade: ${res.statusCode}`)));
      req.on('error', reject);
      req.end();
    });
    socket.write(wsFrame(0x1, JSON.stringify({ setup: { model: 'gemini-live-fixture' } }), true));
    await waitFor(() => rows().length > before, 'the live session row');
    socket.destroy();
    return JSON.parse(JSON.stringify(rows().at(-1)));
  };
  for (const [what, frames, total] of [
    ['zero placeholders beside a total', [{ usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 300 }, serverContent: { turnComplete: true } }], 300],
    ['a total alone', [{ usageMetadata: { totalTokenCount: 200 }, serverContent: { turnComplete: true } }], 200],
    ['a split turn, then a total-only turn', [
      { usageMetadata: { promptTokenCount: 100, responseTokenCount: 40 }, serverContent: { turnComplete: true } },
      { usageMetadata: { totalTokenCount: 60 }, serverContent: { turnComplete: true } },
    ], 200],
  ]) {
    const row = await session(frames);
    assert.equal(row.via, '/v1/live/gemini', what);
    assert.equal(row.reportedTotal, total, `${what}: reportedTotal`);
    assert.deepEqual(rowTokens(row), { tokens: total, estimated: false }, `${what}: rowTokens`);
    assert.deepEqual(sourceTokens(row), new Map([['google', total]]), `${what}: sourceTokens`);
    assert.ok(row.usageReason, `${what}: the split is unknown`);
    assert.equal(row.usage, null, `${what}: no split, so no output`);
    assert.equal(row.cost.usd ?? null, null, `${what}: a total has no price`);
  }
  // DeepSeek P10: a turn without counts after a reported turn: the reported tokens still count.
  const partial = await session([
    { usageMetadata: { promptTokenCount: 100, responseTokenCount: 40 }, serverContent: { turnComplete: true } },
    { usageMetadata: { promptTokenCount: 8, responseTokenCount: -1 }, serverContent: { turnComplete: true } },
  ]);
  assert.equal(partial.reportedTotal, 140, 'the reported turn is kept');
  assert.equal(partial.usage, null, 'the split is unknown');
  assert.deepEqual(rowTokens(partial), { tokens: 140, estimated: false });
  // A split session is still a split (no total, priced as before).
  const split = await session([{ usageMetadata: { promptTokenCount: 120, responseTokenCount: 47 }, serverContent: { turnComplete: true } }]);
  assert.deepEqual(split.usage, { input: 120, output: 47 });
  assert.equal(split.reportedTotal, undefined);
  assert.deepEqual(rowTokens(split), { tokens: 167, estimated: false });
});

// D4 (DeepSeek P6, src/reported-usage.js:34): a canonical `{ total }` alone is a total-only report.
test('a canonical usage event of `{ total }` alone counts its total, unpriced, not the byte estimate (D4)', async () => {
  const row = await chat('canonical/m');
  assert.equal(row.reportedTotal, 512);
  assert.ok(row.usageReason);
  assert.equal(row.cost.usd ?? null, null);
  assert.deepEqual(rowTokens(row), { tokens: 512, estimated: false });
  assert.deepEqual(sourceTokens(row), new Map([['canonical', 512]]));
});

// A4 (agy, src/reported-usage.js:94): zero placeholders beside a cache count are a split.
test('zero input and output beside a cache count is a split, as the canonical check reads it: no stored total, counted and priced from that split (A4)', async () => {
  // Chat goes through the gateway's merge; embeddings and a CLI's parser hand the report to the row as it was read.
  for (const [what, row] of [
    ['chat', await chat('cachesplit/m')],
    ['embeddings', await chat('cachesplit/m', { endpoint: 'embeddings', extra: { input: 'fixture' } })],
  ]) {
    assert.equal(row.usageReason, undefined, `${what}: a known split`);
    assert.equal(Object.hasOwn(row.usage, 'total'), false, `${what}: no total stored beside a split`);
    assert.equal(row.usage.cacheRead, 50, what);
    assert.equal(row.reportedTotal, undefined, what);
    assert.notEqual(row.cost.basis, 'unpriced', `${what}: priced from its split`);
    assert.deepEqual(rowTokens(row), { tokens: row.usage.input + row.usage.output, estimated: false }, `${what}: counted from the split it is priced from`);
  }
  const [usage] = (await Array.fromAsync(harnessJson([JSON.stringify({ type: 'result', result: 'fixture answer', usage: { input_tokens: 0, output_tokens: 0, cached_tokens: 50, total_tokens: 100 } })])))
    .filter((e) => e.type === 'usage').map((e) => e.usage);
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(usage)), 'total'), false, 'a CLI parser: no total stored beside a split');
});

// D1 (DeepSeek P4, src/parsers.js extractGeminiStatsUsage): `prompt` is the input, never `input`.
test('guard: Gemini CLI stats with cached > 0 (the real sample): canonical input is `prompt`, and the daily limit counts the cached tokens (D1)', async () => {
  for (const [model, prompt, output, cached] of [
    ['geminireal/m', 24401 + 20803, 215 + 716, 10656],
    ['geminifirst/m', 24401, 215, 10656],
  ]) {
    const row = await chat(model);
    assert.equal(row.usage.input, prompt, `${model}: input = prompt (the cache included), not input (prompt - cached)`);
    assert.equal(row.usage.cacheRead, cached, model);
    assert.deepEqual(rowTokens(row), { tokens: prompt + output, estimated: false }, model);
  }
});

// D2 (DeepSeek P5, src/quota.js:195): a failed leg's tokens are counted once, in both counts.
test('guard: a fallback row with a failed leg and an answering leg counts each leg exactly once (D2, not a bug)', async () => {
  const row = await chat('failfirst');
  assert.equal(row.adapter, 'answer');
  assert.equal(row.failedLegs.length, 1);
  const failed = FAIL_SPLIT.prompt_tokens + FAIL_SPLIT.completion_tokens;
  const answered = ANSWER.prompt_tokens + ANSWER.completion_tokens;
  assert.deepEqual(rowTokens(row), { tokens: failed + answered, estimated: false }, 'rowTokens');
  assert.deepEqual(sourceTokens(row), new Map([['failsplit', failed], ['answer', answered]]), 'sourceTokens');
  const q = new DailyQuota();
  q.seed({ rowsSince: () => [row] });
  assert.deepEqual(q.tokensToday(fp), { tokens: failed + answered, tokensEstimated: false }, 'the daily count');
});

// D3 (DeepSeek P8, src/tools/emulate.js:235): a failed tool turn's runs are counted once each.
test('guard: a failed EMULATE tool turn counts each run once, not its usage again from the error (D3, not a bug)', async () => {
  const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
  const row = await chat('agy/m', { status: 502, extra: { tools, messages: [{ role: 'user', content: 'Weather? SCENARIO=prose-always' }] } });
  assert.equal(row.status, 'error');
  // The stub's two runs: 1000/20 and 1100/30 (test/stubs/agy-emu.mjs).
  assert.deepEqual(row.usage, { input: 2100, output: 50, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(rowTokens(row), { tokens: 2150, estimated: false });
  assert.deepEqual(sourceTokens(row), new Map([['agy', 2150]]));
});

// D5 (DeepSeek P3, src/http-adapter.js extractUhpUsage): a usage that is no object reads as none.
test('guard: a UHP answer whose usage is not an object is no report and no crash (D5)', async () => {
  for (const model of ['uhpodd/m', 'uhpnum/m']) {
    const row = await chat(model);
    assert.equal(row.status, 'ok', model);
    assert.equal(row.reportedTotal, undefined, model);
    assert.equal(rowTokens(row).estimated, true, `${model}: the byte estimate`);
  }
});
