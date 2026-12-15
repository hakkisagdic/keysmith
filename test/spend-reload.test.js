/**
 * Live config reload for `limits.spend` and `adapters.<id>.disabled: true` on the next request,
 * without restarting the gateway.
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
import { runCli } from './run-cli.js';

let dir, upstream, server, gateway, baseGw, cfgFile, cfg;
const logs = [];
const nowMs = Date.parse('2026-12-08T12:00:00Z');

let mtimeBump = 1;
function writeConfig(doc) {
  fs.writeFileSync(cfgFile, JSON.stringify(doc));
  const t = new Date(Date.now() + mtimeBump++ * 2000);
  fs.utimesSync(cfgFile, t, t);
}

async function chat(model) {
  const res = await fetch(`${baseGw}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const body = await res.json();
  return { status: res.status, body, headers: res.headers };
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-spend-reload-'));
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const parsed = raw ? JSON.parse(raw) : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          model: parsed.model || 'm1',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      );
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;

  cfgFile = path.join(dir, 'config.json');
  cfg = {
    auth: { enabled: false },
    _path: cfgFile,
    adapters: {
      a: { kind: 'http', baseUrl, wire: 'openai', apiKey: 'literal-test-a', models: ['m1'] },
      b: { kind: 'http', baseUrl, wire: 'openai', apiKey: 'literal-test-b', models: ['m1'], disabled: true },
    },
    limits: {
      spend: {
        adapters: { a: 10 },
      },
    },
  };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));

  const usageFile = path.join(dir, 'usage.jsonl');
  fs.writeFileSync(
    usageFile,
    JSON.stringify({
      ts: '2026-12-08T10:00:00.000Z',
      adapter: 'a',
      kind: 'http',
      model: 'a/m1',
      status: 'ok',
      ms: 10,
      cost: { usd: 5, basis: 'metered' },
    }) + '\n',
    { mode: 0o600 },
  );

  const usage = new UsageLog(usageFile, { now: () => nowMs });
  gateway = new Gateway(cfg, { usage, now: () => nowMs, log: (m) => logs.push(m) });
  server = createServer(gateway, cfg, { usage, now: () => nowMs, log: (m) => logs.push(m) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  baseGw = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

function docWith({ spend = cfg.limits.spend, aDisabled = false, bDisabled = true } = {}) {
  return {
    auth: { enabled: false },
    adapters: {
      a: { ...cfg.adapters.a, ...(aDisabled ? { disabled: true } : { disabled: false }) },
      b: { ...cfg.adapters.b, ...(bDisabled ? { disabled: true } : { disabled: false }) },
    },
    limits: { spend },
  };
}

test('lowered cap refuses the next request without a restart, and raised cap lets it through', async () => {
  const initial = await chat('a/m1');
  assert.equal(initial.status, 200);

  const beforeDrop = logs.length;
  writeConfig(docWith({ spend: { adapters: { a: 5 } } }));
  const dropped = await chat('a/m1');
  assert.equal(dropped.status, 402);
  assert.equal(dropped.headers.get('x-keysmith-limit'), '5.00 USD/month');
  assert.match(dropped.body.error.message, /spend cap reached for adapter "a"/);
  const dropLogs = logs.slice(beforeDrop);
  assert.ok(
    dropLogs.some((l) => /limits\.spend reloaded:/.test(l) && /\ba\b/.test(l)),
    `expected reload log naming adapter "a", got: ${JSON.stringify(dropLogs)}`,
  );

  const beforeRaise = logs.length;
  writeConfig(docWith({ spend: { adapters: { a: 20 } } }));
  const raised = await chat('a/m1');
  assert.equal(raised.status, 200);
  const raiseLogs = logs.slice(beforeRaise);
  assert.ok(
    raiseLogs.some((l) => /limits\.spend reloaded:/.test(l) && /\ba\b/.test(l)),
    `expected reload log naming adapter "a", got: ${JSON.stringify(raiseLogs)}`,
  );
});

test('unparseable window or invalid cap keeps the previous cap and logs the reason', async () => {
  writeConfig(docWith({ spend: { adapters: { a: 5 } } }));
  assert.equal((await chat('a/m1')).status, 402);

  const beforeBadWindow = logs.length;
  writeConfig(docWith({ spend: { adapters: { a: { usd: 100, since: 'not-a-date', until: '2026-12-10' } } } }));
  const afterBadWindow = await chat('a/m1');
  assert.equal(afterBadWindow.status, 402);
  assert.equal(afterBadWindow.headers.get('x-keysmith-limit'), '5.00 USD/month', 'previous $5 cap stays in force');
  const winLogs = logs.slice(beforeBadWindow);
  assert.ok(
    winLogs.some((l) => /limits\.spend reload refused/.test(l) && /since|YYYY-MM-DD/.test(l)),
    `expected refused log naming invalid since/window, got: ${JSON.stringify(winLogs)}`,
  );

  const beforeBadCap = logs.length;
  writeConfig(docWith({ spend: { adapters: { a: { usd: -1 } } } }));
  const afterBadCap = await chat('a/m1');
  assert.equal(afterBadCap.status, 402);
  assert.equal(afterBadCap.headers.get('x-keysmith-limit'), '5.00 USD/month', 'previous $5 cap stays in force');
  const badCapLogs = logs.slice(beforeBadCap);
  assert.ok(
    badCapLogs.some((l) => /limits\.spend reload refused/.test(l)),
    `expected refused log for negative usd, got: ${JSON.stringify(badCapLogs)}`,
  );

  const beforeBadShape = logs.length;
  writeConfig(docWith({ spend: 'bad' }));
  const afterBadShape = await chat('a/m1');
  assert.equal(afterBadShape.status, 402);
  assert.equal(afterBadShape.headers.get('x-keysmith-limit'), '5.00 USD/month', 'previous $5 cap stays in force');
  const badShapeLogs = logs.slice(beforeBadShape);
  assert.ok(
    badShapeLogs.some((l) => /limits\.spend reload refused/.test(l) && /object/.test(l)),
    `expected refused log for non-object spend, got: ${JSON.stringify(badShapeLogs)}`,
  );
});

test('disabled: true stops the adapter on the next request; disabled: false does not re-enable', async () => {
  // Confirm b (disabled at start) is refused, and a with cap 20 is open.
  const bStart = await chat('b/m1');
  assert.equal(bStart.status, 503);
  assert.match(bStart.body.error.message, /adapter "b" is disabled/);

  writeConfig(docWith({ spend: { adapters: { a: 20 } }, aDisabled: false, bDisabled: true }));
  assert.equal((await chat('a/m1')).status, 200);

  // Set a disabled: true on disk -> next request to a is refused as disabled with one log line.
  const beforeDisable = logs.length;
  writeConfig(docWith({ spend: { adapters: { a: 20 } }, aDisabled: true, bDisabled: true }));
  const aStopped = await chat('a/m1');
  assert.equal(aStopped.status, 503);
  assert.match(aStopped.body.error.message, /adapter "a" is disabled/);
  const disableLogs = logs.slice(beforeDisable);
  assert.equal(
    disableLogs.filter((l) => /adapter "a" disabled via config reload/.test(l)).length,
    1,
    `expected one disable log line for a, got: ${JSON.stringify(disableLogs)}`,
  );

  // Setting disabled: false on disk for b (disabled at start) and a (disabled via reload) does not serve either.
  writeConfig(docWith({ spend: { adapters: { a: 20 } }, aDisabled: false, bDisabled: false }));
  const bStillOff = await chat('b/m1');
  assert.equal(bStillOff.status, 503);
  assert.match(bStillOff.body.error.message, /adapter "b" is disabled/);

  const aStillOff = await chat('a/m1');
  assert.equal(aStillOff.status, 503);
  assert.match(aStillOff.body.error.message, /adapter "a" is disabled/);
});

test('status notice and README list limits.spend and disabling an adapter as live-reloaded', async () => {
  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-spend-cli-'));
  try {
    const cliCfg = path.join(cliDir, 'config.json');
    const cliData = path.join(cliDir, 'data');
    fs.mkdirSync(cliData, { recursive: true, mode: 0o700 });
    fs.writeFileSync(cliCfg, JSON.stringify({ auth: { enabled: false }, adapters: {}, limits: { spend: {} } }));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(cliCfg, future, future);
    fs.writeFileSync(
      path.join(cliData, 'keysmith.pid'),
      JSON.stringify({ pid: process.pid, port: 9, at: new Date(Date.now() - 60_000).toISOString() }),
      { mode: 0o600 },
    );
    const env = { ...process.env, HOME: cliDir, KEYSMITH_CONFIG: cliCfg, KEYSMITH_DATA: cliData };
    for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete env[k];
    const res = await runCli(['status'], { env });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const out = res.stdout + res.stderr;
    assert.match(out, /limits\.spend.*disabling an adapter.*reload automatically on the next request/);
  } finally {
    fs.rmSync(cliDir, { recursive: true, force: true });
  }

  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const para = readme.match(/A running gateway checks `config\.json`[\s\S]*?reload[\s\S]*?automatically on the next request/);
  assert.ok(para, 'expected reload-automatically paragraph in README.md');
  assert.match(para[0], /limits\.spend/);
  assert.match(para[0], /disabling an adapter/);
});
