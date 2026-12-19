/**
 * FAB-5758-UK: no run is written to the daily limit as 0 tokens unless it reported 0.
 *  - A harness that reports only a total (Goose's `{type:'complete', total_tokens}`, or zero
 *    placeholders beside a total) is not output tokens and has no price. The row keeps the total
 *    (`usage.total` unstamped, `reportedTotal` beside the unknown split through the server's stamp, on
 *    the row and on a failed leg) and the daily limit counts it; a total of 0, or none, is the byte estimate.
 *  - A fallback row whose terminal leg was refused before answering counts that leg as nothing, in
 *    rowTokens and in sourceTokens alike.
 *  - Gemini CLI's `stats.models[*].tokens.input` is `prompt - cached` (uiTelemetry.ts); `prompt` is the
 *    whole input, the cache included, and it is what keysmith's canonical `input` means.
 * Through the real path: stub CLIs print each stream, the server stamps and records the row, and the
 * key's daily count (live, and seeded again from the log after a restart) is read back.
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
import { DailyQuota, rowTokens, sourceTokens } from '../src/quota.js';
import { fingerprint } from '../src/redact.js';
import { harnessJson } from '../src/parsers.js';

/*
 * A real Gemini CLI `--output-format json` object with cache reads: the JsonFormatter fixture of
 * google-gemini/gemini-cli, packages/core/src/output/json-formatter.test.ts ("should format the
 * response as JSON with stats"), file commit 2f0c7518ad3f0e23d9660406d940bdcf73da04d5. No Gemini CLI is
 * installed on the machine this was written on, so the sample is upstream's, unchanged (nothing
 * personal in it). gemini-2.5-pro: prompt 24401 = input 13745 + cached 10656.
 */
const GEMINI = JSON.parse(fs.readFileSync(new URL('./fixtures/gemini-cli-json-stats.json', import.meta.url), 'utf8'));
const GEMINI_PROMPT = 24401 + 20803;
const GEMINI_OUTPUT = 215 + 716;
const GEMINI_CACHED = 10656;

const mint = () => 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEYS = {
  reader: mint(), goose: mint(), goose0: mint(), goosenone: mint(), gemini: mint(), zeros: mint(),
  totalhttp: mint(), failtotal: mint(), goosefailtotal: mint(), refusedlast: mint(),
};
const CAPPED = ['goose', 'goose0', 'goosenone', 'gemini', 'zeros', 'totalhttp', 'failtotal', 'goosefailtotal', 'refusedlast'];
/** Zero placeholders beside a positive total: the split is "nothing", the total is what was spent. */
const ZEROS = { type: 'result', usage: { input_tokens: 0, output_tokens: 0, total_tokens: 512 } };
/** An OpenAI-compatible upstream's total-only usage: zero placeholders and a total. */
const HTTP_TOTAL = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 512 };
const HTTP_ANSWER = { prompt_tokens: 6, completion_tokens: 2 };
const GOOSE_TEXT = [
  { type: 'message', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Goose answer' }] } },
];

let dir, server, base, gateway, usageLog, upstream;

async function* lines(list) {
  for (const l of list) yield typeof l === 'string' ? l : JSON.stringify(l);
}
async function all(gen) {
  const out = [];
  for await (const e of gen) out.push(e);
  return out;
}

function stubCli(name, printed, code = 0) {
  const file = path.join(dir, name);
  const text = printed.map((l) => JSON.stringify(l)).join('\n') + '\n';
  const exit = code ? `process.stderr.write('fixture failure\\n');\nprocess.exitCode = ${code};\n` : '';
  fs.writeFileSync(file, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(text)});\n${exit}`, { mode: 0o755 });
  return file;
}

const cli = (name, printed, code = 0) => ({
  kind: 'cli', bin: stubCli(name, printed, code), args: ['{prompt}'], parser: 'harness-json', models: ['m'], cwd: path.join(dir, `ws-${name}`),
});

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-fab-5758-uk-'));
  // A fake OpenAI-compatible upstream: `total` answers with a total-only usage, `fail` fails with one,
  // `answer` answers with a split, `refuse` refuses before answering and reports nothing.
  upstream = http.createServer(async (req, res) => {
    const source = req.url.split('/')[1];
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { stream } = JSON.parse(raw || '{}');
    if (source === 'fail' || source === 'refuse') {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fixture failure' }, ...(source === 'fail' ? { usage: HTTP_TOTAL } : {}) }));
      return;
    }
    const usage = source === 'total' ? HTTP_TOTAL : HTTP_ANSWER;
    const answer = { choices: [{ index: 0, message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' }], usage };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const frames = [
      { choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture answer' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      { choices: [], usage },
    ];
    res.end(frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const up = `http://127.0.0.1:${upstream.address().port}`;
  const httpAdapter = (id) => ({ kind: 'http', wire: 'openai', baseUrl: `${up}/${id}/v1`, apiKey: false, models: ['m'] });
  const cfg = {
    auth: { enabled: true, keys: [KEYS.reader, ...CAPPED.map((id) => ({ key: KEYS[id], label: id, tokensPerDay: 10_000_000 }))] },
    limits: { streamHoldMs: 200, streamKeepaliveMs: 0 },
    adapters: {
      goose: cli('goose', [...GOOSE_TEXT, { type: 'complete', total_tokens: 512 }]),
      goose0: cli('goose0', [...GOOSE_TEXT, { type: 'complete', total_tokens: 0 }]),
      goosenone: cli('goosenone', [...GOOSE_TEXT, { type: 'complete' }]),
      // One line, as the harness-json parser reads a run's stdout line by line.
      gemini: cli('gemini', [GEMINI]),
      zeros: cli('zeros', [...GOOSE_TEXT, ZEROS]),
      // Goose reports its total, then fails before any answer: a failed total-only CLI leg.
      goosefail: cli('goosefail', [{ type: 'complete', total_tokens: 512 }], 1),
      total: httpAdapter('total'),
      fail: httpAdapter('fail'),
      answer: httpAdapter('answer'),
      refuse: httpAdapter('refuse'),
    },
    aliases: {
      totalhttp: ['total/m'], failtotal: ['fail/m', 'answer/m'], goosefailtotal: ['goosefail/m', 'answer/m'], refusedlast: ['fail/m', 'refuse/m'],
    },
  };
  gateway = new Gateway(cfg, { log: () => {} });
  usageLog = new UsageLog(path.join(dir, 'usage.jsonl'));
  server = createServer(gateway, cfg, { usage: usageLog, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await gateway.close();
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * One chat completion as key `id` to model `model` (adapter `id` by default); the row it wrote and the
 * key's daily count, live and re-seeded.
 */
async function run(id, { model = `${id}/m`, status = 200 } = {}) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEYS[id]}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  assert.equal(res.status, status, text);
  const fp = fingerprint(KEYS[id]);
  const row = usageLog.tail(20).filter((r) => r.key === `fp:${fp}`).at(-1);
  assert.ok(row, `a row for ${id}`);
  const u = await (await fetch(`${base}/v1/keysmith/usage`, { headers: { authorization: `Bearer ${KEYS.reader}` } })).json();
  const live = u.daily.find((x) => x.fp === fp);
  const seeded = new DailyQuota();
  seeded.seed(new UsageLog(usageLog.file));
  return { row, stored: JSON.parse(JSON.stringify(row)), live: { tokens: live.tokens, estimated: live.tokensEstimated }, seeded: seeded.tokensToday(fp) };
}

test('Goose total-only: the parser does not turn the total into output tokens', async () => {
  const usage = (await all(harnessJson(lines([...GOOSE_TEXT, { type: 'complete', total_tokens: 512 }])))).find((e) => e.type === 'usage')?.usage;
  assert.ok(usage, 'a usage event');
  assert.notEqual(usage.output, 512, 'the total is not output');
  assert.equal(usage.total, 512, 'the total is kept');
  const zero = (await all(harnessJson(lines([...GOOSE_TEXT, { type: 'complete', total_tokens: 0 }])))).filter((e) => e.type === 'usage');
  assert.deepEqual(zero, [], 'a total of 0 reports nothing: no usage event');
});

/*
 * Through the server the stamp (src/server.js `stamp`, the canonical check of src/reported-usage.js)
 * calls a total-only report's split unknown (`usage: null`, a `usageReason`, no price) and keeps the
 * total beside it (`reportedTotal`): the daily limit counts the 512, not the byte estimate, never 0.
 */
function assertTotalOnlyRow({ row, stored, live, seeded }, what) {
  assert.deepEqual(live, { tokens: 512, estimated: false }, `${what}: the live daily count`);
  assert.deepEqual(seeded, { tokens: 512, tokensEstimated: false }, `${what}: the daily count after a restart`);
  assert.deepEqual(rowTokens(row), { tokens: 512, estimated: false }, `${what}: the stamped row`);
  assert.deepEqual(rowTokens(stored), { tokens: 512, estimated: false }, `${what}: the row as stored`);
  assert.equal(stored.reportedTotal, 512, `${what}: the stored row keeps the total`);
  assert.notEqual(row.usage?.output, 512, `${what}: the recorded row does not say output 512`);
  assert.ok(row.usageReason, `${what}: the split is unknown`);
  assert.equal(row.cost?.usd ?? null, null, `${what}: a total has no price`);
}

test('Goose total-only through the server: the row is not output 512, has no price, and counts 512 against the daily limit', async () => {
  assertTotalOnlyRow(await run('goose'), 'goose');
});

// Finding 1 (agy, src/server.js stamp): the real HTTP path, a fake OpenAI-compatible upstream.
test('HTTP upstream total-only through the server: the daily limit counts 512, nothing dropped, no byte estimate', async () => {
  assertTotalOnlyRow(await run('totalhttp', { model: 'totalhttp' }), 'http');
});

// Finding 2 (agy, src/server.js stampFailedLeg): a failed leg's total-only report.
test('a failed total-only leg counts its total in rowTokens and sourceTokens, live and after a restart', async () => {
  for (const [id, failed] of [['goosefailtotal', 'goosefail'], ['failtotal', 'fail']]) {
    const { row, stored, live, seeded } = await run(id, { model: id });
    assert.equal(row.adapter, 'answer', `${id}: the answering leg`);
    assert.equal(row.failedLegs?.length, 1, `${id}: one failed leg`);
    const tokens = 512 + HTTP_ANSWER.prompt_tokens + HTTP_ANSWER.completion_tokens;
    assert.deepEqual(rowTokens(stored), { tokens, estimated: false }, `${id}: rowTokens`);
    assert.deepEqual(sourceTokens(stored), new Map([[failed, 512], ['answer', 8]]), `${id}: sourceTokens`);
    assert.deepEqual(live, { tokens, estimated: false }, `${id}: the live daily count`);
    assert.deepEqual(seeded, { tokens, tokensEstimated: false }, `${id}: the daily count after a restart`);
    const [leg] = stored.failedLegs;
    assert.equal(leg.adapter, failed);
    assert.ok(leg.usageReason, `${id}: the failed leg's split is unknown`);
    assert.notEqual(leg.usage?.output, 512, `${id}: the failed leg is not output 512`);
    assert.equal(leg.cost.basis, 'unpriced', `${id}: a total has no price`);
    assert.equal(leg.reportedTotal, 512, `${id}: the failed leg keeps its total`);
  }
});

// Finding 3 (agy, src/parsers.js normaliseUsage): zero placeholders beside a positive total.
test('zero placeholders beside a total: the total survives to the stored row and the daily count, unstamped and through the server', async () => {
  const { row, seeded } = await recordUnstamped([...GOOSE_TEXT, ZEROS], 'c3c3c3c3');
  assert.deepEqual(seeded, { tokens: 512, tokensEstimated: false }, 'unstamped: the daily count after a restart');
  assert.deepEqual(rowTokens(row), { tokens: 512, estimated: false }, 'unstamped: the stored row');
  assert.equal(row.usage?.total, 512, 'the stored row keeps the total');
  const usage = (await all(harnessJson(lines([...GOOSE_TEXT, ZEROS])))).find((e) => e.type === 'usage')?.usage;
  assert.ok(usage, 'a usage event');
  assert.notEqual(usage.output, 512, 'the total is not output');
  assert.equal(JSON.parse(JSON.stringify(usage)).total, 512, 'the total is stored with the usage');
  assertTotalOnlyRow(await run('zeros'), 'zeros through the server');
});

// Finding 4 (agy, src/quota.js rowTokens): a terminal leg refused before answering counts nothing in both.
test('a fallback row whose terminal leg was refused before answering: rowTokens equals the sum of sourceTokens', async () => {
  const row = {
    status: 'error', adapter: 'b', bytesIn: 400, bytesOut: 400, ownUsage: null, usage: { input: 10, output: 5 },
    failedLegs: [{ target: 'a/m', adapter: 'a', status: 502, usage: { input: 10, output: 5 } }],
  };
  const sum = (m) => [...m.values()].reduce((n, x) => n + x, 0);
  assert.deepEqual(rowTokens(row), { tokens: 15, estimated: false }, 'the refused terminal leg adds no byte estimate');
  assert.equal(sum(sourceTokens(row)), rowTokens(row).tokens, 'the per-source sum equals the row total');
  // The same row through the server: a failed total-only leg, then a terminal leg refused before answering.
  const { row: served, stored, live, seeded } = await run('refusedlast', { model: 'refusedlast', status: 502 });
  assert.equal(served.status, 'error');
  assert.notEqual(served.answered, true, 'the terminal leg did not answer');
  assert.equal(served.failedLegs?.length, 1, 'one failed leg before the terminal one');
  assert.deepEqual(rowTokens(stored), { tokens: 512, estimated: false }, 'rowTokens: the failed leg\'s total only');
  assert.equal(sum(sourceTokens(stored)), 512, 'the per-source sum equals the row total');
  assert.deepEqual(live, { tokens: 512, estimated: false }, 'the live daily count');
  assert.deepEqual(seeded, { tokens: 512, tokensEstimated: false }, 'the daily count after a restart');
});

/** A run's parser usage written as `keysmith chat` writes it: UsageLog.record, no server stamp. */
async function recordUnstamped(stream, key) {
  const usage = (await all(harnessJson(lines(stream)))).find((e) => e.type === 'usage')?.usage ?? null;
  const log = new UsageLog(path.join(dir, `unstamped-${key}.jsonl`));
  log.record({ key: `fp:${key}`, model: 'goose/m', adapter: 'goose', kind: 'cli', status: 'ok', usage, bytesIn: 40, bytesOut: 40 });
  const row = log.tail(1)[0];
  const q = new DailyQuota();
  q.seed(new UsageLog(log.file));
  return { row, seeded: q.tokensToday(key) };
}

test('Goose total-only written without the server\'s stamp: the daily limit counts the reported total (512), not 0', async () => {
  const { row, seeded } = await recordUnstamped([...GOOSE_TEXT, { type: 'complete', total_tokens: 512 }], 'a1a1a1a1');
  assert.notEqual(row.usage?.output, 512, 'the recorded row does not say output 512');
  assert.deepEqual(rowTokens(row), { tokens: 512, estimated: false });
  assert.deepEqual(seeded, { tokens: 512, tokensEstimated: false });
  const zero = await recordUnstamped([...GOOSE_TEXT, { type: 'complete', total_tokens: 0 }], 'b2b2b2b2');
  assert.deepEqual(zero.seeded, { tokens: 20, tokensEstimated: true }, 'a total of 0: the byte estimate');
});

test('Goose total-only, total 0 or none: the byte estimate, never 0', async () => {
  for (const id of ['goose0', 'goosenone']) {
    const { row, stored, live, seeded } = await run(id);
    const estimate = Math.max(1, Math.ceil(((row.bytesIn || 0) + (row.bytesOut || 0)) / 4));
    assert.ok(estimate > 0);
    assert.deepEqual(rowTokens(row), { tokens: estimate, estimated: true }, `${id}: the stamped row`);
    assert.deepEqual(rowTokens(stored), { tokens: estimate, estimated: true }, `${id}: the row as stored`);
    assert.deepEqual(live, { tokens: estimate, estimated: true }, `${id}: the live daily count`);
    assert.deepEqual(seeded, { tokens: estimate, tokensEstimated: true }, `${id}: the daily count after a restart`);
  }
});

test('rowTokens: a total-only usage counts its total; a total of 0 is the estimate; a reported 0/0 and a cache hit stay 0', () => {
  assert.deepEqual(rowTokens({ status: 'ok', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 512 }, bytesIn: 40, bytesOut: 40 }), { tokens: 512, estimated: false });
  assert.deepEqual(rowTokens({ status: 'ok', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, bytesIn: 40, bytesOut: 40 }), { tokens: 20, estimated: true });
  assert.deepEqual(rowTokens({ status: 'ok', usage: { input: 0, output: 0 }, bytesIn: 40, bytesOut: 40 }), { tokens: 0, estimated: false }, 'a reported 0/0 is a real 0');
  assert.deepEqual(rowTokens({ status: 'ok', usage: { input: 30, output: 12 }, bytesIn: 40 }), { tokens: 42, estimated: false });
  assert.deepEqual(rowTokens({ cache: 'hit', usage: { input: 0, output: 0, total: 512 } }), { tokens: 0, estimated: false }, 'a cache hit costs 0');
  // A provider's hidden total (never stored) changes nothing: the live row and the stored row count alike.
  const hidden = (usage, total) => Object.defineProperty(usage, 'total', { value: total, enumerable: false });
  assert.deepEqual(rowTokens({ status: 'ok', usage: hidden({ input: 30, output: 12, cacheRead: 0, cacheWrite: 0 }, 99) }), { tokens: 42, estimated: false });
  assert.deepEqual(rowTokens({ status: 'ok', usage: hidden({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0), bytesIn: 40 }), { tokens: 0, estimated: false });
});

test('Gemini CLI stats.models: canonical input is `prompt` (the cache included), and the daily limit counts the cached tokens', async () => {
  const usage = (await all(harnessJson(lines([GEMINI])))).find((e) => e.type === 'usage')?.usage;
  assert.equal(usage.input, GEMINI_PROMPT, 'input = prompt, not input (prompt - cached)');
  assert.equal(usage.output, GEMINI_OUTPUT);
  assert.equal(usage.cacheRead, GEMINI_CACHED);

  const { row, stored, live, seeded } = await run('gemini');
  assert.equal(row.usage.input, GEMINI_PROMPT, 'the recorded row\'s input');
  assert.equal(row.usage.cacheRead, GEMINI_CACHED);
  const tokens = GEMINI_PROMPT + GEMINI_OUTPUT;
  assert.deepEqual(rowTokens(stored), { tokens, estimated: false });
  assert.deepEqual(live, { tokens, estimated: false }, 'the live daily count includes the cached tokens');
  assert.deepEqual(seeded, { tokens, tokensEstimated: false });
});
