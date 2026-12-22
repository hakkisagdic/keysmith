/**
 * Three ways a run's real spend was lost before it reached the daily limit and the price (FAB-5758): Goose's
 * `total_tokens` was taken for output tokens, Goose's `total_tokens: 0` for a run that cost nothing, and the usage
 * in the body of an upstream's refusal (the gateway's 502) was dropped. No CLI, no provider: a stub CLI prints
 * Goose's stream, a stub upstream refuses with its usage.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { HttpAdapter } from '../src/http-adapter.js';
import { harnessJson } from '../src/parsers.js';
import { limitTokens, usageOfEvent } from '../src/leg-usage.js';

const KEY = 'ks_test_intake_0000000000000000000';
let dir, server, base, gateway, usageLog, upstream;

async function* lines(list) {
  for (const l of list) yield JSON.stringify(l);
}
async function all(gen) {
  const out = [];
  for await (const e of gen) out.push(e);
  return out;
}

const gooseRun = (total) => [
  { type: 'message', message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Goose answer' }] } },
  { type: 'complete', total_tokens: total },
];

function stubCli(name, out) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(out.map((l) => JSON.stringify(l)).join('\n'))} + '\\n');\n`, { mode: 0o755 });
  return file;
}

/** The body an upstream refuses with: its error, and the usage of the run it spent before failing. */
const REFUSAL = { error: { message: 'upstream model crashed mid-answer' }, usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } };

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-intake-'));
  upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify(REFUSAL));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const cfg = {
    auth: { enabled: true, keys: [KEY] },
    limits: { streamHoldMs: 200, streamKeepaliveMs: 0 },
    adapters: {
      goose512: { kind: 'cli', bin: stubCli('goose512', gooseRun(512)), args: ['{prompt}'], parser: 'harness-json', models: ['m'], cwd: path.join(dir, 'ws-512') },
      goose0: { kind: 'cli', bin: stubCli('goose0', gooseRun(0)), args: ['{prompt}'], parser: 'harness-json', models: ['m'], cwd: path.join(dir, 'ws-0') },
      refuses: { kind: 'http', baseUrl: `http://127.0.0.1:${upstream.address().port}`, apiKey: false, models: ['m'] },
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

async function ask(model) {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  return { status: res.status, body: await res.text(), row: usageLog.tail(1)[0] };
}

test('Goose: total_tokens is a total, not output tokens — the row has no output it never reported, and the limit counts the whole total', async () => {
  const events = await all(harnessJson(lines(gooseRun(512))));
  const said = usageOfEvent(events.find((e) => e.type === 'usage'));
  assert.equal(said.output, 0, 'no output count was reported');
  assert.equal(said.input + said.output + said.unsplit, 512, 'the total stays whole');

  const { status, row } = await ask('goose512/m');
  assert.equal(status, 200);
  assert.equal(row.usage.output, 0, 'the row holds no output Goose never reported');
  assert.equal(row.usage.unsplit, 512, 'the total is kept as a total');
  assert.deepEqual(limitTokens(row), { tokens: 512, estimated: false });
});

test('Goose: total_tokens 0 is no report of a free run — the row says the counts are unknown, and the limit counts its bytes, never 0', async () => {
  const events = await all(harnessJson(lines(gooseRun(0))));
  assert.equal(events.find((e) => e.type === 'usage'), undefined, 'an agent run cannot cost 0 tokens: no usage event');

  const { status, row } = await ask('goose0/m');
  assert.equal(status, 200);
  assert.equal(row.usage, null);
  assert.match(row.usageReason, /goose0 reported no token counts/);
  const counted = limitTokens(row);
  assert.equal(counted.estimated, true);
  assert.ok(counted.tokens > 0, 'never 0');
});

test('an upstream refusal (502) keeps the usage its body reported: on the error, on the row and in the limit', async () => {
  const a = new HttpAdapter('refuses', { baseUrl: `http://127.0.0.1:${upstream.address().port}`, apiKey: false });
  const err = await all(a.complete({ model: 'm', messages: [{ role: 'user', content: 'x' }] })).then(() => null, (e) => e);
  assert.ok(err, 'the refusal throws');
  assert.equal(err.status, 502);
  assert.deepEqual([err.usage?.input, err.usage?.output], [120, 30]);

  const { status, row } = await ask('refuses/m');
  assert.equal(status, 502);
  assert.deepEqual(row.usage, { input: 120, output: 30, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(limitTokens(row), { tokens: 150, estimated: false });
});
