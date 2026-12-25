/** What `keysmith doctor` says of a model list, and what its `--probe-models` leaves in the usage log. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './run-cli.js';

async function setup(t, adapters) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-doctor-remarks-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const asked = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const json = (status, v) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.method === 'GET') return json(200, { data: [{ id: 'good' }, { id: 'bad' }] });
    const { model } = JSON.parse(raw);
    asked.push(model);
    if (model === 'bad') return json(400, { error: { message: 'made up: no such model', type: 'invalid_request_error' } });
    return json(200, { id: 'x', object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }], usage: { prompt_tokens: 6, completion_tokens: 1 } });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  const bin = path.join(dir, 'fake-cli');
  fs.writeFileSync(bin, '#!/bin/sh\necho OK\n', { mode: 0o700 });
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ auth: { enabled: false }, adapters: adapters({ baseUrl: `http://127.0.0.1:${server.address().port}/v1`, bin, dir }) }), { mode: 0o600 });
  const data = path.join(dir, 'data');
  const env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  for (const k of ['KEYSMITH_CLOSED_SOURCES', 'KEYSMITH_TEST_TIMEOUT_MS']) delete env[k];
  const rows = () => {
    const file = path.join(data, 'usage.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { asked, rows, run: (...args) => runCli(args, { env }) };
}

test('doctor: a CLI source without a declared model list is a remark, no error', async (t) => {
  const r = await setup(t, ({ bin, dir }) => ({ plain: { kind: 'cli', bin, args: ['{prompt}'], parser: 'raw', cwd: dir } }));
  const x = await r.run('doctor');
  assert.equal(x.status, 0, x.stderr);
  assert.match(x.stdout, /^ {2}· plain +no model list +.*allowed/m);
  assert.doesNotMatch(x.stdout, /✗ plain/);
});

test('doctor: a broken `efforts` entry is named, and its source is still looked at', async (t) => {
  const r = await setup(t, ({ baseUrl }) => ({ web: { kind: 'http', baseUrl, apiKey: false, models: [{ id: 'good', efforts: 'high' }, { id: 'fine', efforts: ['low'] }] } }));
  const x = await r.run('doctor');
  assert.equal(x.status, 0, x.stderr);
  assert.match(x.stdout, /^ {2}! web +efforts warning +adapters\.web\.models "good": efforts must be a list/m);
  assert.doesNotMatch(x.stdout, /"fine"/);
  assert.match(x.stdout, /^ {2}✓ web +ok/m);
});

test('doctor --probe-models: each request it sends has a usage row, answered or refused', async (t) => {
  const r = await setup(t, ({ baseUrl }) => ({ web: { kind: 'http', baseUrl, apiKey: 'FAKE-test-key-0123456789', models: ['good', 'bad'] } }));
  assert.equal((await r.run('doctor')).status, 0);
  assert.deepEqual([r.asked, r.rows()], [[], []], 'without the flag it asks no model');
  const x = await r.run('doctor', '--probe-models');
  assert.equal(x.status, 0, x.stderr);
  assert.deepEqual([...r.asked].sort(), ['bad', 'good']);
  const rows = r.rows();
  assert.deepEqual(rows.map((row) => [row.model, row.status, row.adapter, row.requests, row.client]).sort(), [
    ['web/bad', 'error', 'web', 1, 'keysmith-doctor'],
    ['web/good', 'ok', 'web', 1, 'keysmith-doctor'],
  ]);
  const good = rows.find((row) => row.model === 'web/good');
  assert.deepEqual([good.usage.input, good.usage.output], [6, 1]);
});

test('help says that a running gateway has the probes in its limits only after a restart', async (t) => {
  const r = await setup(t, () => ({}));
  const about = (await r.run('help')).stdout.match(/doctor \[--probe-models\][^\n]*\n((?: {20,}[^\n]*\n)+)/)[1].replace(/\s+/g, ' ');
  assert.match(about, /in the usage log/);
  assert.match(about, /a running gateway counts them in its limits only after a restart/);
  assert.doesNotMatch(about, /like any other/);
});

test('help says that --probe-models sends requests', async (t) => {
  const r = await setup(t, () => ({}));
  const x = await r.run('help');
  assert.match(x.stdout, /doctor \[--probe-models\][^\n]*\n(?: {20,}[^\n]*\n)*? {20,}[^\n]*sends? (?:a|one) real request/);
});
