/**
 * Local-only alias chains (`localOnly: true` / `--local-only`):
 *   K1: CLI refuses non-local legs (remote HTTP, CLI adapters, keyed or priced adapters) with exit code 3.
 *   K2: Failover tries only local legs in order, returns `local_only_no_leg` when all local legs fail, and never calls paid/remote legs.
 *   K3: Usage rows carry `tag: "local-only"` and `cost.usd === 0`, queryable via `keysmith usage --tag local-only`.
 *   K4: `route explain` shows `localOnly` and skipped legs without calling any upstream.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { HANG_GUARD_MS } from './run-cli.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function makeCliSandbox(t, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-local-only-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const config = path.join(root, 'config.json');
  const data = path.join(root, 'data');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const baseCfg = {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: false, keys: [] },
    adapters: {
      ollama: {
        kind: 'http',
        wire: 'openai',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: false,
      },
      'local-router': {
        kind: 'http',
        wire: 'openai',
        baseUrl: 'http://localhost:8080/v1',
        apiKey: false,
      },
      'ipv6-local': {
        kind: 'http',
        wire: 'openai',
        baseUrl: 'http://[::1]:11435/v1',
        apiKey: false,
      },
      openai: {
        kind: 'http',
        wire: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: false,
      },
      'local-keyed': {
        kind: 'http',
        wire: 'openai',
        baseUrl: 'http://127.0.0.1:19999/v1',
        apiKey: 'sk-local-secret-test',
      },
      'local-priced': {
        kind: 'http',
        wire: 'openai',
        baseUrl: 'http://127.0.0.1:19998/v1',
        apiKey: false,
      },
      harnessrouter: {
        kind: 'http',
        wire: 'uhp',
        baseUrl: 'http://127.0.0.1:8000/api/harness/v1',
        apiKey: false,
      },
      claude: {
        kind: 'cli',
        bin: 'claude',
        args: ['{prompt}'],
      },
    },
    pricing: {
      'local-priced/*': { input: 1.5, output: 3.0 },
    },
    aliases: {},
    ...extra,
  };
  fs.writeFileSync(config, JSON.stringify(baseCfg, null, 2) + '\n', { mode: 0o600 });
  const env = { ...process.env, HOME: root, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: HANG_GUARD_MS });
    return { ...r, all: `${r.stdout}${r.stderr}` };
  };
  const read = () => JSON.parse(fs.readFileSync(config, 'utf8'));
  return { root, config, data, env, run, read };
}

async function startFakeUpstream(t, handler) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      handler(req, res, body);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });
  const port = server.address().port;
  return { server, port, url: `http://127.0.0.1:${port}/v1` };
}

test('K1: --local-only rejects remote HTTP, CLI, keyed, and priced legs with exit 3 and accepts loopback 0-cost keyless HTTP legs', (t) => {
  const sb = makeCliSandbox(t);

  // Remote HTTP leg -> exit 3
  const remoteRes = sb.run('alias', 'local-triage', 'openai/gpt-5', '--local-only');
  assert.equal(remoteRes.status, 3, remoteRes.all);
  assert.match(remoteRes.stderr, /openai\/gpt-5/);
  assert.match(remoteRes.stderr, /loopback|remote|local/i);
  assert.equal(sb.read().aliases['local-triage'], undefined);

  // CLI leg -> exit 3
  const cliRes = sb.run('alias', 'local-triage', 'claude/claude-sonnet-4-6', '--local-only');
  assert.equal(cliRes.status, 3, cliRes.all);
  assert.match(cliRes.stderr, /claude\/claude-sonnet-4-6/);
  assert.match(cliRes.stderr, /CLI/i);
  assert.equal(sb.read().aliases['local-triage'], undefined);

  // Keyed loopback HTTP leg -> exit 3
  const keyedRes = sb.run('alias', 'local-triage', 'local-keyed/m1', '--local-only');
  assert.equal(keyedRes.status, 3, keyedRes.all);
  assert.match(keyedRes.stderr, /local-keyed\/m1/);
  assert.match(keyedRes.stderr, /API key|key/i);
  assert.equal(sb.read().aliases['local-triage'], undefined);

  // Priced loopback HTTP leg -> exit 3
  const pricedRes = sb.run('alias', 'local-triage', 'local-priced/m1', '--local-only');
  assert.equal(pricedRes.status, 3, pricedRes.all);
  assert.match(pricedRes.stderr, /local-priced\/m1/);
  assert.match(pricedRes.stderr, /pric/i);
  assert.equal(sb.read().aliases['local-triage'], undefined);

  // --force does NOT bypass --local-only validation
  const forcedRemote = sb.run('alias', 'local-triage', 'openai/gpt-5', '--local-only', '--force');
  assert.equal(forcedRemote.status, 3, forcedRemote.all);
  assert.equal(sb.read().aliases['local-triage'], undefined);

  // Valid loopback 0-cost keyless HTTP legs (127.0.0.1, localhost, ::1) -> exit 0
  const okRes = sb.run('alias', 'local-triage', 'ollama/m1', 'local-router/m2', 'ipv6-local/m3', '--local-only');
  assert.equal(okRes.status, 0, okRes.all);
  const cfg = sb.read();
  assert.deepEqual(cfg.aliases['local-triage'], ['ollama/m1', 'local-router/m2', 'ipv6-local/m3']);
  assert.equal(cfg.aliasPolicy?.['local-triage']?.localOnly, true);

  // Listing and showing indicate [local-only]
  const shown = sb.run('alias', 'local-triage');
  assert.equal(shown.status, 0, shown.all);
  assert.match(shown.stdout, /\[local-only\]/);

  const listed = sb.run('alias');
  assert.equal(listed.status, 0, listed.all);
  assert.match(listed.stdout, /local-triage.*\[local-only\]/);

  // Appending a remote leg onto an existing localOnly alias -> exit 3 without mutating config
  const appendRemote = sb.run('alias', 'local-triage', '--append', 'openai/gpt-5');
  assert.equal(appendRemote.status, 3, appendRemote.all);
  assert.match(appendRemote.stderr, /openai\/gpt-5/);
  assert.deepEqual(sb.read().aliases['local-triage'], ['ollama/m1', 'local-router/m2', 'ipv6-local/m3']);
});

test('K2: local-only alias fails over across local servers, returns local_only_no_leg when all local legs fail, and never calls paid server', async (t) => {
  const status = { local1: 200, local2: 200, paid: 200 };
  const calls = [];

  const mkHandler = (name) => (req, res, body) => {
    calls.push({ name, url: req.url, model: body.model });
    const st = status[name];
    if (st !== 200) {
      res.writeHead(st, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `${name} down (${st})`, type: 'upstream_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: `chat-${name}`,
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: `from:${name}:${body.model}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
      }),
    );
  };

  const u1 = await startFakeUpstream(t, mkHandler('local1'));
  const u2 = await startFakeUpstream(t, mkHandler('local2'));
  const uPaid = await startFakeUpstream(t, mkHandler('paid'));

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: false, keys: [] },
    adapters: {
      local1: { kind: 'http', wire: 'openai', baseUrl: u1.url, apiKey: false },
      local2: { kind: 'http', wire: 'openai', baseUrl: u2.url, apiKey: false },
      paid: { kind: 'http', wire: 'openai', baseUrl: uPaid.url, apiKey: 'sk-paid-secret' },
    },
    pricing: {
      'paid/*': { input: 5, output: 15 },
    },
    aliases: {
      // Two local legs (no paid leg in chain)
      'local-triage': ['local1/m1', 'local2/m2'],
      // Hand-edited config with a 3rd paid leg: runtime must skip paid/m3 and never call uPaid
      'local-with-hand-edited-paid': ['local1/m1', 'local2/m2', 'paid/m3'],
      // Hand-edited object alias form
      'local-obj': { legs: ['local1/m1', 'local2/m2'], localOnly: true },
      // Normal (non-localOnly) alias keeps existing failover into paid
      normal: ['local1/m1', 'paid/m3'],
    },
    aliasPolicy: {
      'local-triage': { localOnly: true },
      'local-with-hand-edited-paid': { localOnly: true },
    },
  };

  const gw = new Gateway(cfg, { log: () => {} });
  const srv = createServer(gw, cfg, { log: () => {} });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  const base = `http://127.0.0.1:${srv.address().port}`;

  // 1) local1 up -> answers from local1
  const r1 = await gw.collect({ model: 'local-triage', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r1.text, 'from:local1:m1');

  // 2) local1 fails -> fails over to local2
  status.local1 = 503;
  const r2 = await gw.collect({ model: 'local-triage', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r2.text, 'from:local2:m2');

  // Object form works identically
  const rObj = await gw.collect({ model: 'local-obj', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(rObj.text, 'from:local2:m2');
  assert.equal(calls.some((c) => c.name === 'paid'), false);

  // 3) Both local1 and local2 fail -> local_only_no_leg; paid server NEVER called
  status.local2 = 502;
  await assert.rejects(
    () => gw.collect({ model: 'local-triage', messages: [{ role: 'user', content: 'hi' }] }),
    (e) => {
      assert.equal(e.status, 503);
      assert.equal(e.type, 'local_only_no_leg');
      assert.equal(e.code, 'local_only_no_leg');
      assert.match(e.message, /local_only_no_leg/);
      return true;
    },
  );
  await assert.rejects(
    () => gw.collect({ model: 'local-with-hand-edited-paid', messages: [{ role: 'user', content: 'hi' }] }),
    (e) => {
      assert.equal(e.status, 503);
      assert.equal(e.type, 'local_only_no_leg');
      assert.equal(e.code, 'local_only_no_leg');
      return true;
    },
  );
  assert.equal(calls.some((c) => c.name === 'paid'), false, 'paid adapter must never receive a request from a localOnly alias');

  // HTTP /v1/chat/completions returns 503 with local_only_no_leg
  const httpFail = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'local-triage', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(httpFail.status, 503);
  const failBody = await httpFail.json();
  assert.equal(failBody.error?.type, 'local_only_no_leg');
  assert.equal(failBody.error?.code, 'local_only_no_leg');
  assert.equal(calls.some((c) => c.name === 'paid'), false);

  // 4) Non-localOnly alias continues falling over to paid unchanged
  const rNormal = await gw.collect({ model: 'normal', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(rNormal.text, 'from:paid:m3');
  assert.equal(calls.filter((c) => c.name === 'paid').length, 1);
});

test('K3: local-only alias requests write tag "local-only" and cost 0, readable via keysmith usage --tag local-only', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-local-usage-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const dataDir = path.join(root, 'data');
  const configPath = path.join(root, 'config.json');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let failLocal = false;
  const u1 = await startFakeUpstream(t, (req, res, body) => {
    if (failLocal) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'local busy', type: 'upstream_error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chat-ok',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'triage: ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
      }),
    );
  });

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: false, keys: [] },
    adapters: {
      ollama: { kind: 'http', wire: 'openai', baseUrl: u1.url, apiKey: false },
    },
    aliases: {
      'local-triage': ['ollama/m1'],
    },
    aliasPolicy: {
      'local-triage': { localOnly: true },
    },
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });

  const usageFile = path.join(dataDir, 'usage.jsonl');
  const usage = new UsageLog(usageFile);
  const gw = new Gateway(cfg, { usage, log: () => {} });
  const srv = createServer(gw, cfg, { usage, log: () => {} });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    srv.closeAllConnections?.();
    srv.close();
  });
  const base = `http://127.0.0.1:${srv.address().port}`;

  // Successful request
  const resOk = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'local-triage', messages: [{ role: 'user', content: 'triage' }] }),
  });
  assert.equal(resOk.status, 200);

  // Failing request (local_only_no_leg)
  failLocal = true;
  const resErr = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'local-triage', messages: [{ role: 'user', content: 'triage' }] }),
  });
  assert.equal(resErr.status, 503);

  const lines = fs
    .readFileSync(usageFile, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  for (const row of lines) {
    assert.equal(row.model, 'local-triage');
    assert.equal(row.tag, 'local-only');
    assert.equal(row.cost?.usd, 0);
  }
  assert.equal(lines[0].status, 'ok');
  assert.equal(lines[1].status, 'error');

  // CLI `keysmith usage --tail 20 --tag local-only --format json`
  const env = { ...process.env, HOME: root, KEYSMITH_CONFIG: configPath, KEYSMITH_DATA: dataDir };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete env[k];
  const cli = spawnSync(process.execPath, [CLI, 'usage', '--tail', '20', '--tag', 'local-only', '--format', 'json'], {
    env,
    encoding: 'utf8',
    timeout: HANG_GUARD_MS,
  });
  assert.equal(cli.status, 0, cli.stderr);
  const report = JSON.parse(cli.stdout);
  assert.equal(report.entries.length, 2);
  assert.ok(report.entries.every((e) => e.tag === 'local-only' && e.cost?.usd === 0));
  assert.equal(report.meteredUsd, 0);
  assert.equal(report.unpricedRequests, 0);
});

test('K4: keysmith route explain shows localOnly and skipped legs without calling any upstream', async (t) => {
  let hits = 0;
  const u1 = await startFakeUpstream(t, (req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });

  const sb = makeCliSandbox(t, {
    adapters: {
      ollama: { kind: 'http', wire: 'openai', baseUrl: u1.url, apiKey: false },
      'local-router': { kind: 'http', wire: 'openai', baseUrl: 'http://localhost:8080/v1', apiKey: false },
      openai: { kind: 'http', wire: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: false },
      claude: { kind: 'cli', bin: 'claude', args: ['{prompt}'] },
    },
    aliases: {
      'local-triage': ['ollama/m1', 'local-router/m2', 'openai/gpt-5', 'claude/sonnet'],
      'all-bad-local': ['openai/gpt-5', 'claude/sonnet'],
    },
    aliasPolicy: {
      'local-triage': { localOnly: true },
      'all-bad-local': { localOnly: true },
    },
  });

  const cfg = sb.read();
  const gw = new Gateway(cfg, { log: () => {} });

  // Gateway API explainRoute
  const explained = await gw.explainRoute('local-triage', 'triage this issue');
  assert.equal(explained.dryRun, true);
  assert.equal(explained.alias, 'local-triage');
  assert.equal(explained.localOnly, true);
  assert.equal(explained.chosen, 'ollama/m1');
  assert.deepEqual(explained.fallbacks, ['local-router/m2']);
  assert.equal(explained.skippedLegs.length, 2);
  assert.equal(explained.skippedLegs[0].target, 'openai/gpt-5');
  assert.equal(explained.skippedLegs[1].target, 'claude/sonnet');
  assert.equal(hits, 0, 'explainRoute must not call upstream');

  // All-skipped localOnly alias reports local_only_no_leg
  const allBad = await gw.explainRoute('all-bad-local', 'triage this issue');
  assert.equal(allBad.localOnly, true);
  assert.equal(allBad.chosen, null);
  assert.equal(allBad.error, 'local_only_no_leg');
  assert.equal(allBad.skippedLegs.length, 2);

  // CLI text output
  const txt = sb.run('route', 'explain', 'local-triage', 'triage this issue');
  assert.equal(txt.status, 0, txt.all);
  assert.match(txt.stdout, /localOnly:\s*true/);
  assert.match(txt.stdout, /ollama\/m1/);
  assert.match(txt.stdout, /openai\/gpt-5/);
  assert.match(txt.stdout, /claude\/sonnet/);
  assert.equal(hits, 0);

  // CLI --json output
  const js = sb.run('route', 'explain', 'local-triage', 'triage this issue', '--json');
  assert.equal(js.status, 0, js.all);
  const parsed = JSON.parse(js.stdout);
  assert.equal(parsed.localOnly, true);
  assert.equal(parsed.chosen, 'ollama/m1');
  assert.deepEqual(parsed.fallbacks, ['local-router/m2']);
  assert.equal(parsed.skippedLegs.length, 2);
  assert.equal(hits, 0);
});

test('K5: --local-only rejects known forwarding profile (harnessrouter), keeps local-router & local inference profiles, and documents first-hop limit', async (t) => {
  const sb = makeCliSandbox(t, {
    adapters: {
      ollama: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: false },
      lmstudio: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:1234/v1', apiKey: false },
      llamacpp: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: false },
      vllm: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: false },
      'local-router': { kind: 'http', wire: 'openai', baseUrl: 'http://localhost:8080/v1', apiKey: false },
      harnessrouter: { kind: 'http', wire: 'uhp', baseUrl: 'http://127.0.0.1:8000/api/harness/v1', apiKey: false },
    },
  });

  // 1) Known forwarding profile (harnessrouter) -> exit 3, stderr names forwarding profile & first hop, config untouched
  const hrRes = sb.run('alias', 'x', 'harnessrouter/m', '--local-only');
  assert.equal(hrRes.status, 3, hrRes.all);
  assert.match(hrRes.stderr, /forwarding profile/i);
  assert.match(hrRes.stderr, /drop --local-only|local inference server/i, 'refusal names the next step');
  assert.match(hrRes.stderr, /first hop/i);
  assert.equal(sb.read().aliases.x, undefined);

  // 2) Custom-named loopback router remains allowed -> exit 0
  const lrRes = sb.run('alias', 'x', 'local-router/m', '--local-only');
  assert.equal(lrRes.status, 0, lrRes.all);
  assert.deepEqual(sb.read().aliases.x, ['local-router/m']);

  // 3) Built-in local inference profiles remain allowed -> exit 0
  const localRes = sb.run(
    'alias',
    'local-infer',
    'ollama/m1',
    'lmstudio/m2',
    'llamacpp/m3',
    'vllm/m4',
    '--local-only',
  );
  assert.equal(localRes.status, 0, localRes.all);
  assert.deepEqual(sb.read().aliases['local-infer'], ['ollama/m1', 'lmstudio/m2', 'llamacpp/m3', 'vllm/m4']);

  // 4) Gateway runtime rejects hand-edited localOnly alias pointing to harnessrouter without hitting upstream
  let hits = 0;
  const fakeHr = await startFakeUpstream(t, (req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  const gwCfg = {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: false, keys: [] },
    adapters: {
      harnessrouter: { kind: 'http', wire: 'uhp', baseUrl: fakeHr.url, apiKey: false },
    },
    aliases: {
      'hr-local': ['harnessrouter/m'],
    },
    aliasPolicy: {
      'hr-local': { localOnly: true },
    },
  };
  const gw = new Gateway(gwCfg, { log: () => {} });
  assert.ok(
    (gw.aliasIssues['hr-local'] || []).some((issue) => /forwarding profile/i.test(issue)),
    `expected aliasIssues to flag forwarding profile, got ${JSON.stringify(gw.aliasIssues)}`,
  );
  const explained = await gw.explainRoute('hr-local', 'hello');
  assert.equal(explained.chosen, null);
  assert.equal(explained.error, 'local_only_no_leg');
  assert.equal(explained.skippedLegs.length, 1);
  assert.match(explained.skippedLegs[0].reason, /forwarding profile/i);
  await assert.rejects(
    () => gw.collect({ model: 'hr-local', messages: [{ role: 'user', content: 'hi' }] }),
    (e) => e.status === 503 && e.code === 'local_only_no_leg',
  );
  assert.equal(hits, 0, 'gateway must never call a forwarding profile under localOnly');

  // 5) README documents the first-hop boundary under "Local-only aliases"
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const sectionMatch = readme.match(/### Local-only aliases[^\n]*\n([\s\S]*?)(?:\n### |\n## |$)/);
  assert.ok(sectionMatch, 'README.md must have a "Local-only aliases" section');
  assert.match(sectionMatch[1], /first hop/);
});
