/**
 * FAB-5758-UK: no run is written to the daily limit as 0 tokens unless it reported 0.
 *  - A harness that reports only a total (Goose's `{type:'complete', total_tokens}`) is not output
 *    tokens. A row that stores the total counts it; through the server the stamp drops it and the row
 *    counts the byte estimate (see below); a total of 0, or none, is the byte estimate.
 *  - Gemini CLI's `stats.models[*].tokens.input` is `prompt - cached` (uiTelemetry.ts); `prompt` is the
 *    whole input, the cache included, and it is what keysmith's canonical `input` means.
 * Through the real path: stub CLIs print each stream, the server stamps and records the row, and the
 * key's daily count (live, and seeded again from the log after a restart) is read back.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { DailyQuota, rowTokens } from '../src/quota.js';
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
const KEYS = { reader: mint(), goose: mint(), goose0: mint(), goosenone: mint(), gemini: mint() };
const GOOSE_TEXT = [
  { type: 'message', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Goose answer' }] } },
];

let dir, server, base, gateway, usageLog;

async function* lines(list) {
  for (const l of list) yield typeof l === 'string' ? l : JSON.stringify(l);
}
async function all(gen) {
  const out = [];
  for await (const e of gen) out.push(e);
  return out;
}

function stubCli(name, printed) {
  const file = path.join(dir, name);
  const text = printed.map((l) => JSON.stringify(l)).join('\n') + '\n';
  fs.writeFileSync(file, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(text)});\n`, { mode: 0o755 });
  return file;
}

const cli = (name, printed) => ({
  kind: 'cli', bin: stubCli(name, printed), args: ['{prompt}'], parser: 'harness-json', models: ['m'], cwd: path.join(dir, `ws-${name}`),
});

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-fab-5758-uk-'));
  const cfg = {
    auth: { enabled: true, keys: [KEYS.reader, ...['goose', 'goose0', 'goosenone', 'gemini'].map((id) => ({ key: KEYS[id], label: id, tokensPerDay: 10_000_000 }))] },
    limits: { streamHoldMs: 200, streamKeepaliveMs: 0 },
    adapters: {
      goose: cli('goose', [...GOOSE_TEXT, { type: 'complete', total_tokens: 512 }]),
      goose0: cli('goose0', [...GOOSE_TEXT, { type: 'complete', total_tokens: 0 }]),
      goosenone: cli('goosenone', [...GOOSE_TEXT, { type: 'complete' }]),
      // One line, as the harness-json parser reads a run's stdout line by line.
      gemini: cli('gemini', [GEMINI]),
    },
    aliases: {},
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
  fs.rmSync(dir, { recursive: true, force: true });
});

/** One chat completion as key `id` to adapter `id`; the row it wrote and the key's daily count, live and re-seeded. */
async function run(id) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEYS[id]}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: `${id}/m`, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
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
 * calls a total-only report unknown and writes the row with `usage: null` and a `usageReason`: the
 * total is not in the row, so the daily limit counts the byte estimate, never 0. Counting the 512
 * itself on this path needs the stamp to keep the total, outside this slice's files.
 */
test('Goose total-only through the server: the row is not output 512 and counts against the daily limit, never 0', async () => {
  const { row, stored, live, seeded } = await run('goose');
  assert.notEqual(row.usage?.output, 512, 'the recorded row does not say output 512');
  assert.ok(row.usageReason, 'the split is unknown');
  const estimate = Math.max(1, Math.ceil(((row.bytesIn || 0) + (row.bytesOut || 0)) / 4));
  assert.deepEqual(rowTokens(row), { tokens: estimate, estimated: true }, 'the stamped row');
  assert.deepEqual(rowTokens(stored), { tokens: estimate, estimated: true }, 'the row as stored');
  assert.deepEqual(live, { tokens: estimate, estimated: true }, 'the live daily count');
  assert.deepEqual(seeded, { tokens: estimate, tokensEstimated: true }, 'the daily count after a restart');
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
