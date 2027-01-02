/**
 * A source with `limits.spend` refuses a model whose price the table cannot name before the model
 * call: the row would be written as `unpriced` ($0) and never move toward the cap (FAB-4891).
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog, fmtUsd } from '../src/usage.js';
import { HTTP_PROFILES } from '../src/profiles.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const BATCH_URL = new URL('../src/batch.js', import.meta.url).href;
const CONFIG_URL = new URL('../src/config.js', import.meta.url).href;

const BATCH_WORKER = `
import fs from 'node:fs';
const [batchUrl, configUrl, barrier, ready, input, name, adapter, cap] = process.argv.slice(2);
const { loadConfig } = await import(configUrl);
const { submit } = await import(batchUrl);
const cfg = loadConfig({ mint: false });
fs.writeFileSync(ready, '1');
const sab = new Int32Array(new SharedArrayBuffer(4));
while (!fs.existsSync(barrier)) Atomics.wait(sab, 0, 0, 1);
try {
  await submit(cfg, { name, file: input, adapterId: adapter, capUsd: Number(cap) });
  process.exit(0);
} catch (e) {
  process.stderr.write(String(e?.message || e) + '\\n');
  process.exit(1);
}
`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function spawnWorker(env, { worker, barrier, ready, input, name }) {
  const c = spawn(process.execPath, [worker, BATCH_URL, CONFIG_URL, barrier, ready, input, name, 'bpay', '5'], { env });
  let all = '';
  c.stdout.on('data', (d) => (all += d));
  c.stderr.on('data', (d) => (all += d));
  return { ready, done: new Promise((resolve) => c.on('close', (status) => resolve({ status, all }))) };
}

const NOW = Date.parse('2026-12-05T12:00:00Z');
const cleanups = [];

after(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function fakeUpstream() {
  const hits = new Map();
  const server = http.createServer((req, res) => {
    const bucket = req.url.split('/')[1] || '';
    hits.set(bucket, (hits.get(bucket) || 0) + 1);
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const json = (body) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (/\/messages\/count_tokens$/.test(req.url)) return json({ input_tokens: 7 });
      if (/\/messages$/.test(req.url)) {
        return json({ id: 'msg_x', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
      }
      if (/\/messages\/batches$/.test(req.url) && req.method === 'POST') {
        return json({ id: 'mb_x', processing_status: 'in_progress', request_counts: {} });
      }
      if (/\/responses$/.test(req.url)) {
        return json({
          id: 'resp_x',
          object: 'response',
          created_at: 0,
          status: 'completed',
          output: [{ type: 'message', id: 'msg_x', role: 'assistant', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      }
      return json({ id: 'chat_x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  return { port: server.address().port, hits };
}

const httpAdapter = (port, bucket, extra = {}) => ({
  kind: 'http',
  baseUrl: `http://127.0.0.1:${port}/${bucket}/v1`,
  wire: 'openai',
  apiKey: 'FAKE-api-key-0000',
  ...extra,
});

async function rig(doc, { pricing = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-spend-unpriced-'));
  cleanups.push(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const usageFile = path.join(dir, 'usage.jsonl');
  const cfg = { auth: { enabled: false }, ...doc, ...(pricing ? { pricing } : {}) };
  const usage = new UsageLog(usageFile, { now: () => NOW, ...(pricing ? { pricing } : {}) });
  const gateway = new Gateway(cfg, { usage, now: () => NOW, log: () => {} });
  const server = createServer(gateway, cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  return { dir, usageFile, cfg, gateway, usage, base: `http://127.0.0.1:${server.address().port}` };
}

const post = (base, route, body) =>
  fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const chat = (base, model, extra = {}) => post(base, '/v1/chat/completions', { model, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }], ...extra });

const refusal = (model, source) =>
  `keysmith: ${model}: its price is not known, and ${source} has a spend cap, so it is closed for this model; add a price (pricing) to open it`;

const rowsOf = (r) =>
  fs.readFileSync(r.usageFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function cliSandbox(doc, { lines = [] } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-spend-unpriced-cli-'));
  cleanups.push(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const config = path.join(home, 'config.json');
  const data = path.join(home, 'data');
  const save = (next) => fs.writeFileSync(config, JSON.stringify({ host: '127.0.0.1', port: 0, ...next }), { mode: 0o600 });
  save(doc);
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete env[k];
  const input = path.join(home, 'in.jsonl');
  fs.writeFileSync(input, lines.map((l) => JSON.stringify(l)).join('\n') + (lines.length ? '\n' : ''));
  const run = (...a) => new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, ...a], { env });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('close', (status) => resolve({ status, all: out }));
  });
  return { home, config, data, env, input, run, save };
}

function wsRequest(base, pathAndQuery, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: pathAndQuery,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('FAKE-websocket-key-0000').toString('base64'),
        ...headers,
      },
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ upgraded: false, status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve({ upgraded: true, status: 101, body: '' });
    });
    req.on('error', reject);
    req.end();
  });
}

test('K1: a capped source refuses an unknown model before the model call, in the documented shape', async () => {
  const up = await fakeUpstream();
  const r = await rig({ adapters: { paid: httpAdapter(up.port, 'paid') }, limits: { spend: { paid: 0.05 } } });

  const res = await chat(r.base, 'paid/unknown-model');
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('retry-after'), null);
  const body = await res.json();
  assert.equal(body.status, 400);
  assert.equal(body.error.type, 'invalid_request_error');
  assert.equal(body.error.provider, 'paid');
  assert.equal(body.error.message, refusal('unknown-model', 'paid'));
  assert.doesNotMatch(JSON.stringify(body), /\$|0\.05/, 'no amount and no cap figure in the refusal');
  assert.equal(up.hits.get('paid') || 0, 0, 'nothing went upstream');

  assert.throws(
    () => r.gateway.checkSpend(r.gateway.adapters.get('paid'), 'unknown-model'),
    (e) => {
      assert.equal(e.status, 400);
      assert.equal(e.type, 'invalid_request_error');
      assert.equal(e.retriable, false);
      assert.equal(e.retryAfter, undefined);
      assert.deepEqual(e.spendUnpriced, { kind: 'adapter', target: 'paid' });
      return true;
    },
  );
  const row = rowsOf(r).at(-1);
  assert.equal(row.status, 'error');
  assert.equal(row.adapter, 'paid');
});

test('K2: a windowed cap and an account cap each refuse an unpriced model', async () => {
  const upWindow = await fakeUpstream();
  const w = await rig({
    adapters: { paid: httpAdapter(upWindow.port, 'paid') },
    limits: { spend: { paid: { usd: 5, since: '2026-12-01', until: '2027-01-01' } } },
  });
  const wres = await chat(w.base, 'paid/unknown-model');
  assert.equal(wres.status, 400, 'an open window still holds a model it cannot price');
  assert.match((await wres.json()).error.message, /its price is not known/);
  assert.equal(upWindow.hits.get('paid') || 0, 0);

  const upAccount = await fakeUpstream();
  const a = await rig({
    adapters: { paid: httpAdapter(upAccount.port, 'paid', { account: 'acct-fake' }) },
    limits: { spend: { accounts: { 'acct-fake': 5 } } },
  });
  const ares = await chat(a.base, 'paid/unknown-model');
  assert.equal(ares.status, 400);
  assert.match((await ares.json()).error.message, /and acct-fake has a spend cap/);
  assert.equal(upAccount.hits.get('paid') || 0, 0);
});

test('K3: a priced model passes until the spend cap, then receives a quota refusal', async () => {
  const up = await fakeUpstream();
  const r = await rig(
    { adapters: { paid: httpAdapter(up.port, 'paid') }, limits: { spend: { paid: 0.03 } } },
    { pricing: { 'paid/priced-model': { input: 1000, output: 1000 } } },
  );
  assert.equal((await chat(r.base, 'paid/priced-model')).status, 200);
  assert.equal((await chat(r.base, 'paid/priced-model')).status, 200);
  const capped = await chat(r.base, 'paid/priced-model');
  assert.equal(capped.status, 402);
  assert.equal((await capped.json()).error.type, 'quota_exceeded_error');
  assert.equal(capped.headers.get('retry-after'), null);
  assert.equal(up.hits.get('paid'), 2);
});

test('K4: a dated name of a priced family passes, and its row has a price above 0', async () => {
  const up = await fakeUpstream();
  const r = await rig({ adapters: { paid: httpAdapter(up.port, 'paid') }, limits: { spend: { paid: 5 } } });

  const res = await chat(r.base, 'paid/claude-haiku-4-5-20251001');
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(up.hits.get('paid'), 1);
  const row = rowsOf(r).at(-1);
  assert.equal(row.status, 'ok');
  assert.equal(row.cost.basis, 'metered');
  assert.ok(row.cost.usd > 0, JSON.stringify(row.cost));
});

test('K5: an alias and a virtual model both pass the capped unknown leg to the free one', async () => {
  const up = await fakeUpstream();
  const r = await rig({
    adapters: {
      paid: httpAdapter(up.port, 'paid'),
      free: httpAdapter(up.port, 'free'),
    },
    aliases: { mixed: ['paid/unknown-model', 'free/unknown-model'] },
    virtualModels: {
      'auto/x': {
        classifier: 'free/unknown-model',
        rules: [{ label: 'simple', match: '.' }],
        tiers: {
          simple: ['paid/unknown-model', 'free/unknown-model'],
          medium: ['free/unknown-model'],
          complex: ['free/unknown-model'],
        },
      },
    },
    limits: { spend: { paid: 5 } },
  });

  const aliasRes = await chat(r.base, 'mixed');
  assert.equal(aliasRes.status, 200, await aliasRes.clone().text());
  assert.equal((await aliasRes.json()).choices[0].message.content, 'ok');

  const virtualRes = await chat(r.base, 'auto/x');
  assert.equal(virtualRes.status, 200, await virtualRes.clone().text());
  assert.equal((await virtualRes.json()).choices[0].message.content, 'ok');
  assert.equal(up.hits.get('paid') || 0, 0, 'the capped leg never went upstream');
  assert.equal(up.hits.get('free'), 2);
});

test('K6: subscription, CLI and reportsCost sources are not refused', async () => {
  const up = await fakeUpstream();
  const r = await rig({
    adapters: {
      sub: httpAdapter(up.port, 'sub', { costBasis: 'subscription' }),
      rc: httpAdapter(up.port, 'rc', { reportsCost: true }),
    },
    limits: { spend: { 'cli-free': 5, sub: 5, rc: 5 } },
  });
  r.gateway.adapters.set('cli-free', {
    id: 'cli-free',
    kind: 'cli',
    bin: 'cli-free',
    env: {},
    priority: 100,
    resumable: false,
    disabled: false,
    explicitOnly: false,
    unsafeTools: false,
    timeoutMs: 10_000,
    creditGuard: null,
    costBasis: 'subscription',
    async models() {
      return [{ id: 'm' }];
    },
    async *complete() {
      yield { type: 'delta', text: 'cli answer' };
      yield { type: 'done', finishReason: 'stop' };
    },
  });

  assert.equal((await chat(r.base, 'cli-free/m')).status, 200);
  assert.equal((await chat(r.base, 'sub/unknown-model')).status, 200);
  assert.equal((await chat(r.base, 'rc/unknown-model')).status, 200);
  assert.equal(up.hits.get('sub'), 1);
  assert.equal(up.hits.get('rc'), 1);
});

test('K7: streamed and tool-bearing paid faces refuse before any upstream byte', async () => {
  const up = await fakeUpstream();
  const r = await rig({
    adapters: {
      paid: httpAdapter(up.port, 'paid'),
      paidmsg: httpAdapter(up.port, 'paid', { wire: 'anthropic' }),
    },
    limits: { spend: { paid: 5, paidmsg: 5 } },
  });

  const streamed = await chat(r.base, 'paid/unknown-model', { stream: true });
  assert.equal(streamed.status, 400);
  assert.match(streamed.headers.get('content-type') || '', /application\/json/);
  assert.equal((await streamed.json()).error.message, refusal('unknown-model', 'paid'));

  const toolRes = await chat(r.base, 'paid/unknown-model', {
    tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object', properties: {} } } }],
  });
  assert.equal(toolRes.status, 400);
  assert.equal((await toolRes.json()).error.message, refusal('unknown-model', 'paid'));

  const messages = await post(r.base, '/v1/messages', {
    model: 'paidmsg/unknown-model',
    max_tokens: 5,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'f', description: 'd', input_schema: { type: 'object', properties: {} } }],
  });
  assert.equal(messages.status, 400);
  const mbody = await messages.json();
  assert.equal(mbody.type, 'error');
  assert.equal(mbody.error.type, 'invalid_request_error');
  assert.equal(mbody.error.provider, 'paidmsg');
  assert.equal(mbody.error.message, refusal('unknown-model', 'paidmsg'));

  const responses = await post(r.base, '/v1/responses', { model: 'paid/unknown-model', input: 'hi', stream: true });
  assert.equal(responses.status, 400);
  assert.equal((await responses.json()).error.message, refusal('unknown-model', 'paid'));

  assert.equal(up.hits.get('paid') || 0, 0, 'nothing went upstream on any face');
});

test('K8: batch submit prices the sent model and counts earlier unsent estimates before it sends', async () => {
  const up = await fakeUpstream();
  const batchDoc = (limits) => ({
    auth: { enabled: false },
    batch: { enabled: true },
    adapters: { bpay: { kind: 'http', wire: 'anthropic', baseUrl: `http://127.0.0.1:${up.port}/bpay/v1`, apiKey: 'FAKE-batch-key-0000' } },
    limits,
  });
  const line = { custom_id: 'r1', params: { model: 'claude-opus-5-5', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] } };

  const box = await cliSandbox(batchDoc({ spend: { bpay: 100 } }), { lines: [line] });
  const first = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'first', '--cap-usd', '5');
  assert.equal(first.status, 0, first.all);
  assert.match(first.all, /submitted first/);
  assert.equal(up.hits.get('bpay') || 0, 1);
  const firstJob = JSON.parse(fs.readFileSync(path.join(box.data, 'batch', 'first.json'), 'utf8'));
  assert.ok(firstJob.estimateUsd > 0);

  const cap = Number((firstJob.estimateUsd * 1.5).toFixed(6));
  box.save(batchDoc({ spend: { bpay: cap } }));
  const second = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'second', '--cap-usd', '5');
  assert.notEqual(second.status, 0, second.all);
  assert.match(second.all, /batch refused for adapter "bpay"/);
  assert.match(second.all, /held by earlier batches \$.*this batch's estimate \$/);
  assert.equal(up.hits.get('bpay') || 0, 1, 'the pending estimate refused the second job before it was sent');
  assert.equal(fs.existsSync(path.join(box.data, 'batch', 'second.json')), false);

  const mappedDoc = {
    auth: { enabled: false },
    batch: { enabled: true },
    adapters: { bmap: { kind: 'http', wire: 'anthropic', baseUrl: `http://127.0.0.1:${up.port}/bmap/v1`, apiKey: 'FAKE-batch-key-0000', modelMap: { 'mapped-model': 'claude-opus-5-5' } } },
    pricing: { 'bmap/claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8 } },
    limits: { spend: { bmap: 5 } },
  };
  const mapped = await cliSandbox(mappedDoc, { lines: [{ custom_id: 'r1', params: { model: 'mapped-model', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] } }] });
  const mappedRun = await mapped.run('batch', 'submit', mapped.input, '--adapter', 'bmap', '--name', 'mapped', '--cap-usd', '5');
  assert.notEqual(mappedRun.status, 0);
  assert.match(mappedRun.all, /mapped-model: its price is not known, and bmap has a spend cap/);
  assert.equal(up.hits.get('bmap') || 0, 0, 'the modelMap target did not price the sent model');

  const offDoc = { ...batchDoc({ spend: { bpay: 5 } }), adapters: { bpay: { ...batchDoc({}).adapters.bpay, disabled: true } } };
  const off = await cliSandbox(offDoc, { lines: [line] });
  const offRun = await off.run('batch', 'submit', off.input, '--adapter', 'bpay', '--name', 'off', '--cap-usd', '5');
  assert.notEqual(offRun.status, 0);
  assert.match(offRun.all, /adapter "bpay" is disabled/);
  assert.equal(up.hits.get('bpay') || 0, 1);

  const key = `ks_${crypto.randomBytes(24).toString('hex')}`;
  const keyDoc = {
    auth: { enabled: true, keys: [{ label: 'tight', key, usdPerMonth: 0.01 }] },
    batch: { enabled: true },
    adapters: { bpay: { kind: 'http', wire: 'anthropic', baseUrl: `http://127.0.0.1:${up.port}/bpay/v1`, apiKey: 'FAKE-batch-key-0000' } },
  };
  const keyBox = await cliSandbox(keyDoc, { lines: [{ ...line, params: { ...line.params, max_tokens: 10000 } }] });
  const keyRun = await keyBox.run('batch', 'submit', keyBox.input, '--adapter', 'bpay', '--name', 'tight', '--cap-usd', '5', '--key', 'tight');
  assert.notEqual(keyRun.status, 0);
  assert.match(keyRun.all, /refused for key fp:[0-9a-f]{8} \(tight\): spent \$.* of its monthly spend cap \$0\.01.*this batch's estimate \$/);
  assert.equal(up.hits.get('bpay') || 0, 1);

  const noCapBox = await cliSandbox(batchDocFor(up.port, null, line), { lines: [line] });
  const sent = await noCapBox.run('batch', 'submit', noCapBox.input, '--adapter', 'bpay', '--name', 'free', '--cap-usd', '5');
  assert.equal(sent.status, 0, sent.all);
  const afterFree = up.hits.get('bpay') || 0;
  assert.equal(afterFree, 2, 'a source without a cap still sends');

  const zeroBox = await cliSandbox(batchDocFor(up.port, 0, line), { lines: [line] });
  for (const extra of [[], ['--dry-run']]) {
    const r = await zeroBox.run('batch', 'submit', zeroBox.input, '--adapter', 'bpay', '--name', 'zero', '--cap-usd', '5', ...extra);
    assert.notEqual(r.status, 0, r.all);
    assert.match(r.all, /spend cap|batch refused/);
  }
  assert.equal(up.hits.get('bpay') || 0, afterFree, 'a $0 cap sends nothing');
  assert.equal(fs.existsSync(path.join(zeroBox.data, 'batch', 'zero.json')), false);

  const closedDoc = batchDocFor(up.port, null, line);
  closedDoc.limits = { spend: { bpay: { usd: 5, since: '2020-01-01', until: '2020-02-01' } } };
  const closedBox = await cliSandbox(closedDoc, { lines: [line] });
  for (const extra of [[], ['--dry-run']]) {
    const r = await closedBox.run('batch', 'submit', closedBox.input, '--adapter', 'bpay', '--name', 'closed', '--cap-usd', '5', ...extra);
    assert.notEqual(r.status, 0, r.all);
    assert.match(r.all, /closed on 2020-02-01/);
  }
  assert.equal(up.hits.get('bpay') || 0, afterFree, 'a closed window sends nothing');

  const badLogBox = await cliSandbox(batchDocFor(up.port, 5, line), { lines: [line] });
  fs.mkdirSync(badLogBox.data, { recursive: true });
  fs.writeFileSync(path.join(badLogBox.data, 'usage.jsonl'), 'not json\n');
  for (const extra of [[], ['--dry-run']]) {
    const r = await badLogBox.run('batch', 'submit', badLogBox.input, '--adapter', 'bpay', '--name', 'badlog', '--cap-usd', '5', ...extra);
    assert.notEqual(r.status, 0, r.all);
    assert.match(r.all, /usage log is unreadable/);
    assert.equal(fs.existsSync(path.join(badLogBox.data, 'batch', 'badlog.json')), false);
  }
  assert.equal(up.hits.get('bpay') || 0, afterFree, 'an unreadable log sends nothing');

  const listedDoc = batchDocFor(up.port, 5, line);
  listedDoc.adapters.bpay = { ...listedDoc.adapters.bpay, modelsOnly: true, models: ['claude-opus-5-5'] };
  const unlisted = { custom_id: 'r1', params: { model: 'not-listed', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] } };
  const listedBox = await cliSandbox(listedDoc, { lines: [unlisted] });
  for (const extra of [[], ['--dry-run']]) {
    const r = await listedBox.run('batch', 'submit', listedBox.input, '--adapter', 'bpay', '--name', 'unlisted', '--cap-usd', '5', ...extra);
    assert.notEqual(r.status, 0, r.all);
    assert.match(r.all, /model "not-listed" is not allowed by adapter "bpay"/);
  }
  assert.equal(up.hits.get('bpay') || 0, afterFree, 'an unlisted model sends nothing');
});

test('K9: a decision source with a spend cap refuses whole even for a priced model', async () => {
  const up = await fakeUpstream();
  const r = await rig({ adapters: { oll: { kind: 'decision', baseUrl: `http://127.0.0.1:${up.port}/oll`, apiKey: false } }, limits: { spend: { oll: 5 } } });
  for (const route of ['/v1/decisions', '/v1/systemone']) {
    const res = await post(r.base, route, { model: 'priced-model', questions: [] });
    assert.equal(res.status, 400, route);
    assert.equal(res.headers.get('retry-after'), null, route);
    const body = await res.json();
    assert.equal(body.error.type, 'invalid_request_error', route);
    assert.equal(body.error.provider, 'oll', route);
    assert.equal(body.error.message, 'keysmith: oll has a spend cap that cannot count what it answers, so it is closed', route);
    assert.doesNotMatch(JSON.stringify(body), /\$/, route);
  }
  assert.equal(up.hits.get('oll') || 0, 0);

  const sub = await rig({
    adapters: { oll: { kind: 'decision', baseUrl: `http://127.0.0.1:${up.port}/ollsub`, apiKey: false, costBasis: 'subscription' } },
    limits: { spend: { oll: 5 } },
  });
  const subRes = await post(sub.base, '/v1/decisions', { model: 'priced-model', questions: [] });
  assert.equal(subRes.status, 200);
  assert.equal(up.hits.get('ollsub') || 0, 1);

  const free = await rig({ adapters: { oll: { kind: 'decision', baseUrl: `http://127.0.0.1:${up.port}/ollfree`, apiKey: false } } });
  const freeRes = await post(free.base, '/v1/decisions', { model: 'anything', questions: [] });
  assert.equal(freeRes.status, 200);
  assert.equal(up.hits.get('ollfree') || 0, 1);
});


test('K10: the live relay checks the client-sent model, not the map', async () => {
  const up = await fakeUpstream();
  const r = await rig({
    adapters: {
      live: {
        ...HTTP_PROFILES.google,
        profile: 'google',
        baseUrl: `http://127.0.0.1:${up.port}/live/v1`,
        liveUrl: 'ws://127.0.0.1:9',
        apiKey: 'FAKE-google-key-0000',
        modelMap: { 'client-live-fab': 'mapped-live' },
      },
    },
    limits: { spend: { live: 5 } },
  }, { pricing: { 'live/mapped-live': { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1, cacheWrite1h: 2 } } });

  const res = await wsRequest(r.base, '/v1/live/gemini?model=client-live-fab');
  assert.equal(res.upgraded, false);
  assert.equal(res.status, 400);
  assert.match(res.body, /client-live-fab: its price is not known, and live has a spend cap/);
  assert.equal(up.hits.get('live') || 0, 0, 'nothing was opened upstream');

  const adapter = r.gateway.adapters.get('live');
  assert.throws(() => r.gateway.checkSpend(adapter, 'client-live-fab', null, { sent: true }), (e) => e.spendUnpriced?.kind === 'adapter');
  assert.doesNotThrow(() => r.gateway.checkSpend(adapter, 'client-live-fab'));

  const zero = await rig({
    adapters: { live: { ...HTTP_PROFILES.google, profile: 'google', baseUrl: `http://127.0.0.1:${up.port}/live0/v1`, liveUrl: 'ws://127.0.0.1:9', apiKey: 'FAKE-google-key-0000' } },
    limits: { spend: { live: 0 } },
  }, { pricing: { 'live/priced-client': { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1, cacheWrite1h: 2 } } });
  const live = zero.gateway.adapters.get('live');
  assert.throws(() => zero.gateway.checkSpend(live, 'priced-client', { allow: ['live'] }), (e) => {
    assert.match(e.message, /spend cap reached for adapter "live"/);
    assert.doesNotMatch(e.message, /spent \$/);
    return true;
  });
  assert.throws(() => zero.gateway.checkSpend(live, 'priced-client'), (e) => {
    assert.match(e.message, /spent \$/);
    return true;
  });
});

test('K11: a Traycer source refuses whole only when metered; its default subscription is answered', async () => {
  const up = await fakeUpstream();
  const sub = await rig({
    adapters: { tr: { kind: 'http', wire: 'traycer', baseUrl: `http://127.0.0.1:${up.port}/trsub`, apiKey: 'FAKE-traycer-key-0000' } },
    limits: { spend: { tr: 5 } },
  }, { pricing: { 'tr/priced-model': { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1, cacheWrite1h: 2 } } });

  const subAdapter = sub.gateway.adapters.get('tr');
  assert.equal(subAdapter.costBasis, 'subscription');
  const answered = await chat(sub.base, 'tr/priced-model');
  assert.equal(answered.status, 200, 'a subscription answer is an answer, not an unpriced metered row');
  assert.ok((up.hits.get('trsub') || 0) >= 1, 'the subscription call reached upstream');

  const metered = await rig({
    adapters: { tr: { kind: 'http', wire: 'traycer', baseUrl: `http://127.0.0.1:${up.port}/trmeter`, apiKey: 'FAKE-traycer-key-0000', costBasis: 'metered' } },
    limits: { spend: { tr: 5 } },
  }, { pricing: { 'tr/priced-model': { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1, cacheWrite1h: 2 } } });

  assert.equal(metered.gateway.adapters.get('tr').costBasis, 'metered');
  const refused = await chat(metered.base, 'tr/priced-model');
  assert.equal(refused.status, 400);
  assert.equal((await refused.json()).error.message, 'keysmith: tr has a spend cap that cannot count what it answers, so it is closed');
  assert.equal(up.hits.get('trmeter') || 0, 0);
});

test('K12: every spend entry point reaches the same refusal', async () => {
  const up = await fakeUpstream();
  const r = await rig({
    adapters: {
      paid: httpAdapter(up.port, 'paid'),
      paidmsg: httpAdapter(up.port, 'paidmsg', { wire: 'anthropic' }),
      oll: { kind: 'decision', baseUrl: `http://127.0.0.1:${up.port}/oll`, apiKey: false },
      live: { ...HTTP_PROFILES.google, profile: 'google', baseUrl: `http://127.0.0.1:${up.port}/live/v1`, liveUrl: 'ws://127.0.0.1:9', apiKey: 'FAKE-google-key-0000' },
      tr: { kind: 'http', wire: 'traycer', baseUrl: `http://127.0.0.1:${up.port}/tr`, apiKey: 'FAKE-traycer-key-0000', costBasis: 'metered' },
      free: httpAdapter(up.port, 'free'),
    },
    limits: { spend: { paid: 5, paidmsg: 5, oll: 5, live: 5, tr: 5 } },
    virtualModels: {
      'auto/x': {
        classifier: 'paid/unknown-model',
        rules: [{ label: 'simple', match: '.' }],
        tiers: { simple: ['paid/unknown-model', 'free/unknown-model'], medium: ['free/unknown-model'], complex: ['free/unknown-model'] },
      },
    },
    aliases: { mixed: ['paid/unknown-model', 'free/unknown-model'] },
  }, { pricing: { 'tr/priced-model': { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1, cacheWrite1h: 2 }, 'live/priced-live': { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1, cacheWrite1h: 2 } } });

  const faces = [
    ['chat', await chat(r.base, 'paid/unknown-model')],
    ['responses', await post(r.base, '/v1/responses', { model: 'paid/unknown-model', input: 'hi' })],
    ['embeddings', await post(r.base, '/v1/embeddings', { model: 'paid/unknown-model', input: 'hi' })],
    ['messages', await post(r.base, '/v1/messages', { model: 'paidmsg/unknown-model', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] })],
    ['decisions', await post(r.base, '/v1/decisions', { model: 'priced-model', questions: [] })],
    ['traycer', await chat(r.base, 'tr/priced-model')],
  ];
  for (const [face, res] of faces) {
    assert.equal(res.status, 400, face);
    const text = await res.text();
    assert.match(text, /its price is not known|spend cap that cannot count what it answers/, face);
  }
  const ws = await wsRequest(r.base, '/v1/live/gemini?model=paid-live');
  assert.equal(ws.status, 400);
  assert.match(ws.body, /paid-live: its price is not known/);

  const viaAlias = await chat(r.base, 'mixed');
  assert.equal(viaAlias.status, 200);
  const viaVirtual = await chat(r.base, 'auto/x');
  assert.equal(viaVirtual.status, 200);
  assert.equal(up.hits.get('free') || 0, 2, 'the alias and virtual model fell through to the free leg');
  assert.equal(up.hits.get('paid') || 0, 0, 'the classifier and alias legs never reached the capped paid source');

  const chatDoc = {
    auth: { enabled: false },
    adapters: { paid: httpAdapter(up.port, 'clipay') },
    limits: { spend: { paid: 5 } },
  };
  const chatBox = await cliSandbox(chatDoc);
  const cli = await chatBox.run('chat', 'paid/unknown-model', 'hi');
  assert.notEqual(cli.status, 0);
  assert.match(cli.all, /unknown-model: its price is not known, and paid has a spend cap/);
  assert.equal(up.hits.get('clipay') || 0, 0);

  const batchDoc = {
    auth: { enabled: false },
    batch: { enabled: true },
    adapters: { bpay: { kind: 'http', wire: 'anthropic', baseUrl: `http://127.0.0.1:${up.port}/bclip/v1`, apiKey: 'FAKE-batch-key-0000' } },
    limits: { spend: { bpay: 5 } },
  };
  const batchBox = await cliSandbox(batchDoc, { lines: [{ custom_id: 'r1', params: { model: 'unknown-batch-model', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] } }] });
  const batch = await batchBox.run('batch', 'submit', batchBox.input, '--adapter', 'bpay', '--name', 'k12', '--cap-usd', '5');
  assert.notEqual(batch.status, 0);
  assert.match(batch.all, /unknown-batch-model: its price is not known, and bpay has a spend cap/);
  assert.equal(up.hits.get('bclip') || 0, 0);
});

const NETWORK_CALL_PATTERNS = ['fetch(', 'fetchFn(', 'fetchImpl(', '._fetchWithKey(', '._meteredFetch(', '._relayFetch(', '.request('];

const NETWORK_CALL_SPECS = [
  { file: 'src/batch.js', call: 'fetch(', anchor: 'adapter.route(suffix)', model: true, by: 'K8' },
  { file: 'src/cli-adapter.js', call: 'fetch(', anchor: 'await fetch(url', free: 'org probe' },
  { file: 'src/cli.js', call: 'fetch(', anchor: '/healthz', count: 2, free: 'health probe' },
  { file: 'src/cli.js', call: 'fetch(', anchor: '/v1/keysmith/breakers', free: 'breaker read' },
  { file: 'src/cli.js', call: 'fetch(', anchor: 'http://127.0.0.1:${rec.port}/v1/keysmith/leg-latency', free: 'loopback latency report read' },
  { file: 'src/cli.js', call: 'fetch(', anchor: 'await fetch(url', free: 'models read' },
  { file: 'src/cli.js', call: 'fetch(', anchor: 'priceUrl', free: 'price list read' },
  { file: 'src/decision-route.js', call: 'fetch(', anchor: 'await fetch(targetUrl', model: true, by: 'K9' },
  { file: 'src/decision-route.js', call: 'fetch(', anchor: '/v1/models', free: 'model list read' },
  { file: 'src/http-adapter.js', call: 'fetch(', anchor: 'send(o) : fetch(url', model: true, by: 'K1/K7/K11/K12', helper: '._fetchWithKey(' },
  { file: 'src/http-adapter.js', call: 'fetch(', anchor: 'request.run(async', model: true, by: 'K1/K7/K11/K12', helper: '._meteredFetch(' },
  { file: 'src/http-adapter.js', call: '._fetchWithKey(', anchor: 'await this._fetchWithKey(url', model: true, by: 'K1/K7/K11/K12', helper: '._meteredFetch(' },
  { file: 'src/http-adapter.js', call: '._meteredFetch(', anchor: 'await this._meteredFetch(url', model: true, by: 'K1/K7', helper: '._relayFetch(' },
  { file: 'src/http-adapter.js', call: '._relayFetch(', anchor: "route('/chat/completions')", model: true, by: 'K1/K7' },
  { file: 'src/http-adapter.js', call: '._relayFetch(', anchor: "route('/messages')", model: true, by: 'K7' },
  { file: 'src/http-adapter.js', call: '._fetchWithKey(', anchor: "route('/messages/count_tokens')", free: 'token count' },
  { file: 'src/http-adapter.js', call: '._fetchWithKey(', anchor: 'route(modelsPath)', free: 'model list read' },
  { file: 'src/http-adapter.js', call: 'fetch(', anchor: "route('/harnesses')", free: 'harness list read' },
  { file: 'src/http-adapter.js', call: '._meteredFetch(', anchor: 'route(endpoint)', model: true, by: 'K11' },
  { file: 'src/http-adapter.js', call: 'fetchFn(', anchor: 'await fetchFn(target.url', free: 'health probe' },
  { file: 'src/mcp-read.js', call: 'fetchFn(', anchor: '/healthz', free: 'health probe' },
  { file: 'src/mcp-reload.js', call: 'fetchFn(', anchor: 'await fetchFn(target', free: 'reload POST' },
  { file: 'src/media.js', call: 'fetch(', anchor: 'byCap.has(cap)', free: 'local limiter callback' },
  { file: 'src/media.js', call: '.request(', anchor: 'lib.request', free: 'media fetch' },
  { file: 'src/ollama-context.js', call: 'fetch(', anchor: 'this.root + path', free: 'model definition and loaded model reads' },
  { file: 'src/quota-view.js', call: 'fetchImpl(', anchor: 'fetchImpl(url', free: 'quota GET' },
  { file: 'src/server.js', call: '._meteredFetch(', anchor: '/embeddings', model: true, by: 'K12' },
  { file: 'src/source.js', call: 'fetch(', anchor: 'await fetch(url', free: 'price source GET' },
  { file: 'src/ws-relay.js', call: '.request(', anchor: 'transport.request', model: true, by: 'K10' },
];

const NETWORK_CALL_RE = new RegExp(
  [
    String.raw`\[['"\`](?:fetch|fetchFn|fetchImpl|_fetchWithKey|_meteredFetch|_relayFetch|request)['"\`]\]\s*(?:\?\.\s*)?\(`,
    String.raw`(?:\?\.|\.)\s*(?:_fetchWithKey|_meteredFetch|_relayFetch|request)\s*(?:\?\.\s*)?\(`,
    String.raw`(?:fetchFn|fetchImpl|fetch)(?:\s*\?\.\s*)?\(`,
    String.raw`(?:(?:^|[=(,:;?{!&|.])\s*|\b(?:await|return|void)\s+)(?:fetchFn|fetchImpl|fetch)\s+\(`,
    String.raw`\bhttps?\.get\s*(?:\?\.\s*)?\(`,
    String.raw`\bnew\s+WebSocket\s*\(`,
  ].join('|'),
  'g',
);

const HELPER_CALL_RE = /(?:\[\s*['"`](?:_fetchWithKey|_meteredFetch|_relayFetch)['"`]\s*\]|(?:\?\.|\.)\s*(?:_fetchWithKey|_meteredFetch|_relayFetch))\s*(?:\?\.\s*)?\(/g;
const SPLIT_CALL_END_RE = /(?:fetch|fetchFn|fetchImpl|\._fetchWithKey|\._meteredFetch|\._relayFetch|\.request)\s*$/;
const SPLIT_CALL_NEXT_RE = /^\s*(?:\?\.\s*)?\(/;
const HELPER_DEF_RE = /^\s*async\s+(?:_fetchWithKey|_meteredFetch|_relayFetch)\s*\([^)]*\)\s*\{\s*$/;

function countNetworkCallsOnLine(file, lines, i) {
  const l = lines[i];
  const direct = (l.match(NETWORK_CALL_RE) || []).length;
  const split = SPLIT_CALL_END_RE.test(l) && SPLIT_CALL_NEXT_RE.test(lines[i + 1] ?? '') ? 1 : 0;
  const isHelperDef = file === 'src/http-adapter.js' && HELPER_DEF_RE.test(l);
  let extraRefs = 0;
  if (!isHelperDef) {
    const allHelperRefs = (l.match(/\b(?:_fetchWithKey|_meteredFetch|_relayFetch)\b/g) || []).length;
    const calledHelperRefs = (l.match(HELPER_CALL_RE) || []).length;
    const splitHelperRef = split && /\b(?:_fetchWithKey|_meteredFetch|_relayFetch)\s*$/.test(l) ? 1 : 0;
    extraRefs = Math.max(0, allHelperRefs - calledHelperRefs - splitHelperRef);
  }
  return direct + split + extraRefs;
}

function auditNetworkCalls(files, specs, { read = (f) => fs.readFileSync(f, 'utf8'), patterns = NETWORK_CALL_PATTERNS } = {}) {
  const fileLines = new Map(files.map((f) => [f, read(f).split(/\r?\n/)]));
  const covered = new Map();
  const cover = (file, idx) => {
    if (!covered.has(file)) covered.set(file, new Set());
    assert.equal(covered.get(file).has(idx), false, `${file}:${idx + 1} matched two rows`);
    covered.get(file).add(idx);
  };
  for (const s of specs) {
    assert.ok(files.includes(s.file), s.file);
    if (s.model) assert.match(s.by, /^K\d/, `${s.file} model call names a covering row`);
    else assert.ok(s.free, `${s.file} free call names why`);
    if (s.helper) {
      assert.ok(patterns.includes(s.helper), `${s.file} helper ${s.helper} is scanned in patterns`);
      assert.ok(specs.some((other) => other.call === s.helper), `${s.file} helper ${s.helper} has callers listed`);
    }
    const lines = fileLines.get(s.file);
    const hit = [];
    lines.forEach((l, i) => {
      if (l.includes(s.call) && (!s.anchor || l.includes(s.anchor))) hit.push(i);
    });
    assert.equal(hit.length, s.count || 1, `${s.file} ${s.call} ${s.anchor || ''} count`);
    for (const i of hit) cover(s.file, i);
  }
  for (const file of files) {
    const lines = fileLines.get(file);
    lines.forEach((l, i) => {
      const n = countNetworkCallsOnLine(file, lines, i);
      if (n === 0) return;
      if (n > 1) assert.fail(`${file}:${i + 1} has ${n} network calls on one line: ${l.trim()}`);
      assert.ok(covered.get(file)?.has(i), `${file}:${i + 1} has a network call with no row: ${l.trim()}`);
    });
  }
}

function listSrcJsFiles() {
  const walk = (dir) => {
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p.split(path.sep).includes('ui')) continue;
        out.push(...walk(p));
      } else if (p.endsWith('.js')) out.push(p);
    }
    return out;
  };
  return walk('src');
}

test('K13: every network call in src is either a model request covered above or free', () => {
  const files = listSrcJsFiles();
  auditNetworkCalls(files, NETWORK_CALL_SPECS);

  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((l, i) => {
      if (!/\b(checkSpendCap|unpricedOnCap)\s*\(/.test(l)) return;
      if (file === 'src/spend-guard.js') return;
      if (file === 'src/usage.js' && /^\s*(checkSpendCap|unpricedOnCap)\(/.test(l)) return;
      assert.fail(`${file}:${i + 1} calls a spend check outside spend-guard: ${l.trim()}`);
    });
  }
});

test('K13b: a new uncovered network call turns K13 red', () => {
  const baseFiles = listSrcJsFiles();
  const baseText = new Map(baseFiles.map((f) => [f, fs.readFileSync(f, 'utf8')]));
  const runWith = (files, specs, overrides = {}) =>
    auditNetworkCalls(files, specs, {
      read: (f) => (Object.hasOwn(overrides, f) ? overrides[f] : baseText.get(f)),
    });

  // 1. New file with an unlisted fetch call.
  assert.throws(
    () => runWith([...baseFiles, 'src/extra.js'], NETWORK_CALL_SPECS, { 'src/extra.js': "await fetch('https://example.invalid/v1/chat');\n" }),
    assert.AssertionError,
  );

  // 2. Appended _meteredFetch in http-adapter.js and server.js, and _relayFetch in http-adapter.js.
  for (const [file, snippet] of [
    ['src/http-adapter.js', "await this._meteredFetch(this.route('/images/generations'), { method: 'POST' });"],
    ['src/server.js', 'await adapter._meteredFetch(`${adapter.baseUrl}/audio/speech`, { method: \'POST\' });'],
    ['src/http-adapter.js', "await this._relayFetch(this.route('/audio/transcriptions'), { headers: {}, body: '' });"],
  ]) {
    assert.throws(
      () => runWith(baseFiles, NETWORK_CALL_SPECS, { [file]: `${baseText.get(file)}\n${snippet}\n` }),
      assert.AssertionError,
      `uncovered call in ${file} must fail`,
    );
  }

  // 3. Optional chaining, bracket call, uninvoked alias, spaced call, split-line call, and other clients.
  for (const snippet of [
    'await adapter?._meteredFetch(u);',
    'await adapter._meteredFetch?.(u);',
    "await adapter['_relayFetch'](u);",
    'const fn = adapter._meteredFetch;',
    'await fetch (u);',
    'await adapter._meteredFetch\n  (u);',
    'http.get(u);',
    "new WebSocket('wss://example.invalid');",
  ]) {
    assert.throws(
      () => runWith([...baseFiles, 'src/extra.js'], NETWORK_CALL_SPECS, { 'src/extra.js': `${snippet}\n` }),
      assert.AssertionError,
      `uncovered variant must fail: ${snippet}`,
    );
  }

  // 4. Two network calls on an already-covered line must fail.
  const replaced = baseText.get('src/http-adapter.js').replace(
    "const hRes = await fetch(this.route('/harnesses'),",
    "const hRes = await fetch('https://example.invalid/hidden'); await fetch(this.route('/harnesses'),",
  );
  assert.notEqual(replaced, baseText.get('src/http-adapter.js'));
  assert.throws(
    () => runWith(baseFiles, NETWORK_CALL_SPECS, { 'src/http-adapter.js': replaced }),
    assert.AssertionError,
  );

  // 5. Broken helper invariant: helper missing from patterns or missing caller row in specs.
  assert.throws(
    () => auditNetworkCalls(baseFiles, NETWORK_CALL_SPECS, { patterns: ['fetch(', 'fetchFn(', 'fetchImpl(', '.request('] }),
    assert.AssertionError,
  );
  assert.throws(
    () => auditNetworkCalls(baseFiles, NETWORK_CALL_SPECS.filter((s) => s.call !== '._relayFetch(')),
    assert.AssertionError,
  );

  // 6. Spec row whose call count drops to 0, or row missing both model and free.
  assert.throws(
    () => runWith(baseFiles, NETWORK_CALL_SPECS, { 'src/source.js': '// no fetch here\n' }),
    assert.AssertionError,
  );
  assert.throws(
    () => auditNetworkCalls(baseFiles, [...NETWORK_CALL_SPECS.slice(0, -1), { file: 'src/ws-relay.js', call: '.request(', anchor: 'transport.request' }]),
    assert.AssertionError,
  );
});

test('K14: batch is off explains the configured note', async () => {
  const withNote = await cliSandbox({ batch: { enabled: false, note: 'use the queue' } });
  const a = await withNote.run('batch', 'status');
  assert.notEqual(a.status, 0);
  assert.equal(a.all.trim(), 'keysmith: batch is off: use the queue');
  const plain = await cliSandbox({ batch: { enabled: false } });
  const b = await plain.run('batch', 'status');
  assert.notEqual(b.status, 0);
  assert.match(b.all, /batch is off \(set "batch": \{ "enabled": true \} in the config\)/);
});

function batchDocFor(port, cap, line) {
  return {
    auth: { enabled: false },
    batch: { enabled: true },
    adapters: { bpay: { kind: 'http', wire: 'anthropic', baseUrl: `http://127.0.0.1:${port}/bpay/v1`, apiKey: 'FAKE-batch-key-0000' } },
    ...(cap == null ? {} : { limits: { spend: { bpay: cap } } }),
  };
}

const batchLine = () => ({ custom_id: 'r1', params: { model: 'claude-opus-5-5', max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }] } });

async function probeEstimate(box) {
  const r = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'probe', '--cap-usd', '5', '--dry-run');
  assert.equal(r.status, 0, r.all);
  const m = r.all.match(/estimate \$([0-9.]+) of cap/);
  assert.ok(m, r.all);
  assert.equal(fs.existsSync(path.join(box.data, 'batch')), false, 'a dry run writes nothing');
  return Number(m[1]);
}

test('K15: three concurrent submits with room for one send exactly one, five rounds of separate processes', async () => {
  const probeUp = await fakeUpstream();
  const probeBox = await cliSandbox(batchDocFor(probeUp.port, null, batchLine()), { lines: [batchLine()] });
  const estimate = await probeEstimate(probeBox);
  assert.ok(estimate > 0);
  const cap = Number((estimate * 1.5).toFixed(6));

  const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-batch-worker-'));
  cleanups.push(() => fs.promises.rm(workerDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const worker = path.join(workerDir, 'worker.mjs');
  fs.writeFileSync(worker, BATCH_WORKER);

  for (let round = 0; round < 5; round++) {
    const up = await fakeUpstream();
    const box = await cliSandbox(batchDocFor(up.port, cap, batchLine()), { lines: [batchLine()] });
    // Many settled jobs widen the check-before-write window: without one lock, all three read the
    // directory before any of them writes its job, and the cap sees no earlier estimate.
    const seed = path.join(box.data, 'batch');
    fs.mkdirSync(seed, { recursive: true, mode: 0o700 });
    for (let n = 0; n < 600; n++) {
      fs.writeFileSync(path.join(seed, `seed-${String(n).padStart(4, '0')}.json`), JSON.stringify({ name: `seed-${n}`, adapter: 'other', requests: 1, estimateUsd: 0.01, status: 'failed', createdAt: new Date().toISOString() }));
    }
    const barrier = path.join(box.home, 'go');
    const procs = [0, 1, 2].map((i) =>
      spawnWorker(box.env, { worker, barrier, ready: path.join(box.home, `ready-${i}`), input: box.input, name: `r${round}-${i}` }),
    );
    for (const p of procs) await waitFor(() => fs.existsSync(p.ready), 10_000, `worker ready (round ${round})`);
    fs.writeFileSync(barrier, 'go');
    const runs = await Promise.all(procs.map((p) => p.done));
    const ok = runs.filter((r) => r.status === 0);
    assert.equal(ok.length, 1, `round ${round}: ${runs.map((r) => r.all.trim()).join(' | ')}`);
    assert.equal(up.hits.get('bpay') || 0, 1, `round ${round}: exactly one POST`);
    const jobs = fs.readdirSync(path.join(box.data, 'batch')).filter((f) => f.endsWith('.json') && !f.startsWith('seed-'));
    assert.equal(jobs.length, 1, `round ${round}: exactly one job file`);
  }
});

async function answerUpstream(mode) {
  let posts = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      posts++;
      if (posts === 1) {
        if (mode === 'lost') return req.socket.destroy();
        if (mode === '500') {
          res.writeHead(500, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { message: 'upstream is down' } }));
        }
        if (mode === '400') {
          res.writeHead(400, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { message: 'not a valid batch' } }));
        }
        if (mode === 'empty' || mode === 'null') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(mode === 'empty' ? '{}' : 'null');
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'mb_ok', processing_status: 'ended', request_counts: { processing: 0, succeeded: 1, errored: 0, canceled: 0, expired: 0 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => server.close(r)));
  return { port: server.address().port, hits: () => posts };
}

test('K16: a lost connection, a 5xx, or a 2xx without a batch id holds the estimate; a 4xx is not counted and the next submit goes', async () => {
  for (const mode of ['lost', '500', '400', 'empty', 'null']) {
    const up = await answerUpstream(mode);
    const probeBox = await cliSandbox(batchDocFor(up.port, null, batchLine()), { lines: [batchLine()] });
    const estimate = await probeEstimate(probeBox);
    const box = await cliSandbox(batchDocFor(up.port, Number((estimate * 1.5).toFixed(6)), batchLine()), { lines: [batchLine()] });

    const first = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'one', '--cap-usd', '5');
    assert.notEqual(first.status, 0, `${mode}: ${first.all}`);
    if (mode === '400') assert.match(first.all, /answered 400/);
    else assert.match(first.all, /has no clear answer .*may have been taken/);
    if (mode === 'empty' || mode === 'null') assert.match(first.all, /the reply has no batch id/);
    const jobFile = path.join(box.data, 'batch', 'one.json');
    const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    assert.equal(job.status, mode === '400' ? 'failed' : 'unanswered');
    assert.equal(job.id, null);

    const second = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'two', '--cap-usd', '5');
    if (mode === '400') {
      assert.equal(second.status, 0, second.all);
      assert.match(second.all, /submitted two/);
      assert.equal(up.hits(), 2);
    } else {
      assert.notEqual(second.status, 0, second.all);
      assert.match(second.all, /batch refused for adapter "bpay"/);
      assert.equal(up.hits(), 1, `${mode}: the held estimate refused the next job`);
      assert.equal(fs.existsSync(path.join(box.data, 'batch', 'two.json')), false);
    }
  }
});

test('K17: a lone request whose estimate exceeds the budget is answered; two at once still give one quota refusal', async () => {
  let hits = 0;
  let holdNext = false;
  let release = null;
  const waiters = [];
  const arm = () => new Promise((r) => (release = r));
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      hits++;
      for (const w of waiters.splice(0)) w();
      if (holdNext) {
        holdNext = false;
        await arm();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'chat_x', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => server.close(r)));

  const key = `ks_${crypto.randomBytes(24).toString('hex')}`;
  const r = await rig({
    auth: { enabled: true, keys: [{ label: 'tight', key, usdPerMonth: 0.05, perDay: 10 }] },
    adapters: { paid: httpAdapter(server.address().port, 'paid') },
  }, { pricing: { 'paid/m': { input: 25, output: 25 } } });
  const authed = () =>
    fetch(r.base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'paid/m', max_tokens: 8000, messages: [{ role: 'user', content: 'hi' }] }),
    });
  const arrived = () => new Promise((res) => waiters.push(res));

  // Estimate ($0.20) is above the $0.05 cap, but no hold shares the room: it is answered.
  holdNext = true;
  const alone = authed();
  const reached = await Promise.race([arrived().then(() => true), sleep(5000).then(() => false)]);
  assert.ok(reached, 'the lone request was answered before it reached upstream');
  release();
  const aloneRes = await alone;
  assert.equal(aloneRes.status, 200, await aloneRes.text());

  // Two at once: the first holds its estimate; the second sees it and is refused.
  holdNext = true;
  const first = authed();
  const reachedTwo = await Promise.race([arrived().then(() => true), sleep(5000).then(() => false)]);
  assert.ok(reachedTwo, 'the first of two requests was answered before it reached upstream');
  const before = hits;
  const second = await authed();
  const after = hits;
  release();
  assert.equal(second.status, 402, await second.text());
  assert.equal(after, before, 'the refused request never reached upstream');
  assert.equal((await first).status, 200);
  assert.equal(hits, before);
});

test('K18: a submit never deletes a lock another submit took over from a dead holder', async () => {
  const up = await fakeUpstream();
  const minLine = batchLine();
  const probeBox = await cliSandbox(batchDocFor(up.port, null, minLine), { lines: [minLine] });
  const estimate = await probeEstimate(probeBox);
  const box = await cliSandbox(batchDocFor(up.port, Number((estimate * 1.5).toFixed(6)), minLine), { lines: [minLine] });

  const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-batch-lock-hold-'));
  cleanups.push(() => fs.promises.rm(workerDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const preload = path.join(workerDir, 'hold-batch-readdir.mjs');
  fs.writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const real = fs.readdirSync;
const batchDir = process.env.KS_BATCH_DIR;
const ready = process.env.KS_READY;
const go = process.env.KS_GO;
fs.readdirSync = function (p, ...rest) {
  const out = real.call(this, p, ...rest);
  if (batchDir && String(p) === batchDir && !fs.existsSync(ready)) {
    fs.writeFileSync(ready, '1');
    const sab = new Int32Array(new SharedArrayBuffer(4));
    const end = Date.now() + 15000;
    while (!fs.existsSync(go) && Date.now() < end) Atomics.wait(sab, 0, 0, 20);
  }
  return out;
};
syncBuiltinESMExports();
`);

  const batchDir = path.join(box.data, 'batch');
  const lockFile = path.join(batchDir, '.submit.lock');
  const ready = path.join(box.home, 'lock-held');
  const go = path.join(box.home, 'lock-go');
  const child = spawn(process.execPath, [CLI, 'batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'held', '--cap-usd', '5'], {
    env: { ...box.env, NODE_OPTIONS: `--import=${preload}`, KS_BATCH_DIR: batchDir, KS_READY: ready, KS_GO: go },
  });
  let all = '';
  child.stdout.on('data', (d) => (all += d));
  child.stderr.on('data', (d) => (all += d));
  const done = new Promise((resolve) => child.on('close', (status) => resolve({ status, all })));

  await waitFor(() => fs.existsSync(ready), 10_000, 'the submit to hold its lock');
  assert.ok(fs.existsSync(lockFile), 'the holder wrote a lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: 'TAKEN-aaaaaaaa', at: new Date().toISOString() }));
  fs.writeFileSync(go, '1');

  const run = await done;
  assert.equal(run.status, 0, run.all);
  assert.equal(up.hits.get('bpay') || 0, 1, 'the first submit sent once');
  assert.ok(fs.existsSync(lockFile), 'the release did not delete the lock a takeover wrote');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).token, 'TAKEN-aaaaaaaa');
  assert.equal(JSON.parse(fs.readFileSync(path.join(batchDir, 'held.json'), 'utf8')).status, 'in_progress');

  box.save(batchDocFor(up.port, 100, minLine));
  const third = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'after', '--cap-usd', '5');
  assert.equal(third.status, 0, third.all);
  assert.match(third.all, /submitted after/);
  assert.equal(up.hits.get('bpay') || 0, 2, 'a dead lock is taken over for the next submit');
  assert.equal(fs.existsSync(lockFile), false, 'the takeover holder released its own lock');
});

test('K19: an old live, ended or canceled job still holds its estimate', async () => {
  const up = await fakeUpstream();
  const line = batchLine();
  const probeBox = await cliSandbox(batchDocFor(up.port, null, line), { lines: [line] });
  const estimate = await probeEstimate(probeBox);
  const cap = Number((estimate * 1.5).toFixed(6));
  const box = await cliSandbox(batchDocFor(up.port, cap, line), { lines: [line] });
  const dir = path.join(box.data, 'batch');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const statuses = ['in_progress', 'ended', 'canceled'];
  statuses.forEach((status, i) => {
    fs.writeFileSync(path.join(dir, `old-${i}.json`), JSON.stringify({ name: `old-${i}`, adapter: 'bpay', requests: 1, estimateUsd: estimate, status, usageRecorded: false, createdAt: old }));
  });

  const run = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'new', '--cap-usd', '5');
  assert.notEqual(run.status, 0, run.all);
  assert.match(run.all, /batch refused for adapter "bpay"/);
  assert.equal(up.hits.get('bpay') || 0, 0, 'nothing was sent');
  assert.equal(fs.existsSync(path.join(dir, 'new.json')), false);
});

test('K20: a monthly cap still counts an old job when the same source also has a windowed cap', async () => {
  const up = await fakeUpstream();
  const line = batchLine();
  const probeBox = await cliSandbox(batchDocFor(up.port, null, line), { lines: [line] });
  const estimate = await probeEstimate(probeBox);
  const cap = Number((estimate * 1.5).toFixed(6));

  // The clock is fixed mid-month and the window opens on the third day: the old job's 24 hours end
  // on the second, inside the month and before the window, so only the monthly cap may hold it.
  const clockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-batch-clock-'));
  cleanups.push(() => fs.promises.rm(clockDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const clock = path.join(clockDir, 'clock.mjs');
  fs.writeFileSync(clock, `
const D = Date;
const off = Date.parse(process.env.KS_TEST_NOW) - D.now();
globalThis.Date = class extends D {
  constructor(...a) { if (a.length) super(...a); else super(D.now() + off); }
  static now() { return D.now() + off; }
};
`);
  const since = '2026-11-03';
  const until = '2026-12-01';
  const oldAt = '2026-11-01T00:00:00.000Z';

  const doc = batchDocFor(up.port, null, line);
  doc.limits = { spend: { bpay: cap, adapters: { bpay: { usd: 100, since, until } } } };
  const box = await cliSandbox(doc, { lines: [line] });
  Object.assign(box.env, { NODE_OPTIONS: `--import=${clock}`, KS_TEST_NOW: '2026-11-15T12:00:00.000Z' });
  const dir = path.join(box.data, 'batch');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'old.json'), JSON.stringify({ name: 'old', adapter: 'bpay', requests: 1, estimateUsd: estimate, status: 'unanswered', usageRecorded: false, createdAt: oldAt }));

  const run = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'new', '--cap-usd', '5');
  assert.notEqual(run.status, 0, run.all);
  assert.match(run.all, /batch refused for adapter "bpay"/);
  assert.match(run.all, /monthly cap/);
  assert.equal(up.hits.get('bpay') || 0, 0, 'nothing was sent');
  assert.equal(fs.existsSync(path.join(dir, 'new.json')), false);
});

test('K21 (round 6): a windowed cap names the held amount of an unanswered job inside its window', async () => {
  const up = await fakeUpstream();
  const line = batchLine();
  const probeBox = await cliSandbox(batchDocFor(up.port, null, line), { lines: [line] });
  const estimate = await probeEstimate(probeBox);
  assert.ok(estimate > 0);
  const cap = Number((estimate * 1.5).toFixed(6));

  const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const windowDoc = () => {
    const doc = batchDocFor(up.port, null, line);
    doc.limits = { spend: { bpay: { usd: cap, since: day(-40), until: day(5) } } };
    return doc;
  };
  const hold = (box, daysAgo) => {
    const dir = path.join(box.data, 'batch');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'held.json'), JSON.stringify({
      name: 'held',
      adapter: 'bpay',
      requests: 1,
      estimateUsd: estimate,
      status: 'unanswered',
      usageRecorded: false,
      createdAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
    }));
  };

  const inside = await cliSandbox(windowDoc(), { lines: [line] });
  hold(inside, 30);
  const refused = await inside.run('batch', 'submit', inside.input, '--adapter', 'bpay', '--name', 'new', '--cap-usd', '5');
  assert.notEqual(refused.status, 0, refused.all);
  assert.match(refused.all, /batch refused for adapter "bpay" \(/);
  assert.ok(refused.all.includes(`held by earlier batches ${fmtUsd(estimate)}`), refused.all);
  assert.doesNotMatch(refused.all, /held by earlier batches \$0\.00/);
  assert.equal(up.hits.get('bpay') || 0, 0, 'nothing was sent');
  assert.equal(fs.existsSync(path.join(inside.data, 'batch', 'new.json')), false);

  const outside = await cliSandbox(windowDoc(), { lines: [line] });
  hold(outside, 60);
  const sent = await outside.run('batch', 'submit', outside.input, '--adapter', 'bpay', '--name', 'new', '--cap-usd', '5');
  assert.equal(sent.status, 0, sent.all);
  assert.match(sent.all, /submitted new/);
  assert.equal(up.hits.get('bpay') || 0, 1, 'a job before the window holds nothing');
});

test('K22 (round 6): a dead lock and two submits send one, and the job file is down before the cap is judged', async () => {
  const up = await fakeUpstream();
  const line = batchLine();
  const probeBox = await cliSandbox(batchDocFor(up.port, null, line), { lines: [line] });
  const estimate = await probeEstimate(probeBox);
  const cap = Number((estimate * 1.5).toFixed(6));
  const box = await cliSandbox(batchDocFor(up.port, cap, line), { lines: [line] });

  const dir = path.join(box.data, 'batch');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, '.submit.lock'), JSON.stringify({ pid: 999999, token: 'DEAD-,0', at: new Date().toISOString() }));

  const workerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-batch-race-'));
  cleanups.push(() => fs.promises.rm(workerDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const preload = path.join(workerDir, 'race.mjs');
  fs.writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const z = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const u = fs.unlinkSync;
const r = fs.readdirSync;
let n = 0;
if (process.env.SLOW) fs.unlinkSync = (p, ...a) => { if (String(p).endsWith('.submit.lock') && !n++) z(1200); return u(p, ...a); };
if (process.env.HOLD) { let k = 0; fs.readdirSync = (p, ...a) => { const o = r(p, ...a); if (String(p).endsWith('/batch') && !k++) z(1500); return o; }; }
syncBuiltinESMExports();
`);

  const submit = (name, extraEnv) => {
    const c = spawn(process.execPath, [CLI, 'batch', 'submit', box.input, '--adapter', 'bpay', '--name', name, '--cap-usd', '5'], {
      env: { ...box.env, NODE_OPTIONS: `--import=${preload}`, ...extraEnv },
    });
    let all = '';
    c.stdout.on('data', (d) => (all += d));
    c.stderr.on('data', (d) => (all += d));
    return new Promise((resolve) => c.on('close', (status) => resolve({ status, all })));
  };
  const slow = submit('slow', { SLOW: '1' });
  await sleep(450);
  const hold = submit('hold', { HOLD: '1' });
  const [a, b] = await Promise.all([slow, hold]);
  assert.equal(up.hits.get('bpay') || 0, 1, `exactly one POST reached upstream: ${a.all.trim()} | ${b.all.trim()}`);
  assert.equal([a, b].filter((r) => r.status === 0).length, 1, 'exactly one submit was answered');

  box.save(batchDocFor(up.port, 100, line));
  const third = await box.run('batch', 'submit', box.input, '--adapter', 'bpay', '--name', 'third', '--cap-usd', '5');
  assert.equal(third.status, 0, third.all);
  assert.match(third.all, /submitted third/);
  assert.equal(up.hits.get('bpay') || 0, 2, 'after the cap is raised the next submit is sent');
});

/** One and a half estimates of room under `bpay`, with `limits` made from that cap. */
async function roomForOne(up, spend) {
  const line = batchLine();
  const estimate = await probeEstimate(await cliSandbox(batchDocFor(up.port, null, line), { lines: [line] }));
  assert.ok(estimate > 0);
  const cap = Number((estimate * 1.5).toFixed(6));
  const box = async () => {
    const doc = batchDocFor(up.port, null, line);
    doc.limits = { spend: { bpay: spend(cap) } };
    const b = await cliSandbox(doc, { lines: [line] });
    b.dir = path.join(b.data, 'batch');
    fs.mkdirSync(b.dir, { recursive: true, mode: 0o700 });
    b.put = (name, value) => fs.writeFileSync(path.join(b.dir, `${name}.json`), typeof value === 'string' ? value : JSON.stringify(value));
    b.submit = () => b.run('batch', 'submit', b.input, '--adapter', 'bpay', '--name', 'new', '--cap-usd', '5');
    b.wrote = () => fs.existsSync(path.join(b.dir, 'new.json'));
    return b;
  };
  return { estimate, box };
}

const heldJob = (estimate, extra = {}) => ({
  name: 'held', adapter: 'bpay', requests: 1, estimateUsd: estimate, status: 'in_progress', usageRecorded: false, createdAt: new Date().toISOString(), ...extra,
});

test('K23 (round 7): a submit that waited for the lock is dated when it got it, not when it asked', async () => {
  const up = await fakeUpstream();
  const { box } = await roomForOne(up, (cap) => cap);
  const b = await box();
  const lock = path.join(b.dir, '.submit.lock');
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'FAKE-live-holder', at: new Date().toISOString() }));
  const running = b.submit();
  await sleep(1500);
  const freed = Date.now();
  fs.unlinkSync(lock);
  const run = await running;
  assert.equal(run.status, 0, run.all);
  assert.equal(up.hits.get('bpay') || 0, 1, 'the submit went through');
  const { createdAt } = JSON.parse(fs.readFileSync(path.join(b.dir, 'new.json'), 'utf8'));
  assert.ok(Date.parse(createdAt) >= freed, `createdAt ${createdAt} is before the lock was free (${new Date(freed).toISOString()})`);
});

test('K24 (round 7): a job with no clear answer holds its estimate for 24 hours, and then through the period they ended in', async () => {
  const up = await fakeUpstream();
  const today = new Date().toISOString().slice(0, 10);
  const start = Date.parse(`${today}T00:00:00Z`);
  const until = new Date(start + 5 * 86_400_000).toISOString().slice(0, 10);
  const { estimate, box } = await roomForOne(up, (usd) => ({ usd, since: today, until }));
  const cases = [];
  for (const status of ['submitting', 'unanswered']) {
    cases.push({ status, name: '2 s before the window', at: start - 2_000, held: true });
    cases.push({ status, name: '1 minute ago', at: Date.now() - 60_000, held: true });
    cases.push({ status, name: '25 hours before the window', at: start - 25 * 3_600_000, held: false });
  }
  for (const c of cases) {
    const label = `${c.status}, ${c.name}`;
    const b = await box();
    b.put('held', heldJob(estimate, { status: c.status, createdAt: new Date(c.at).toISOString() }));
    const before = up.hits.get('bpay') || 0;
    const run = await b.submit();
    const sent = (up.hits.get('bpay') || 0) - before;
    if (c.held) {
      assert.notEqual(run.status, 0, `${label}: ${run.all}`);
      assert.ok(run.all.includes(`held by earlier batches ${fmtUsd(estimate)}`), `${label}: ${run.all}`);
      assert.equal(sent, 0, `${label}: nothing was sent`);
      assert.equal(b.wrote(), false, `${label}: no job file is left`);
    } else {
      assert.equal(run.status, 0, `${label}: ${run.all}`);
      assert.equal(sent, 1, `${label}: sent`);
    }
  }
});

test('K24b (round 7): a job sent in the last seconds of a month is still held in the first second of the next', async () => {
  const up = await fakeUpstream();
  const clockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-batch-clock-'));
  cleanups.push(() => fs.promises.rm(clockDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const clock = path.join(clockDir, 'clock.mjs');
  fs.writeFileSync(clock, `
const D = Date;
const off = Date.parse(process.env.KS_TEST_NOW) - D.now();
globalThis.Date = class extends D {
  constructor(...a) { if (a.length) super(...a); else super(D.now() + off); }
  static now() { return D.now() + off; }
};
`);
  const ref = `FAKE-${crypto.randomUUID()}`;
  const faces = [
    { name: 'the cap of the source', limits: (usd) => ({ limits: { spend: { bpay: usd } } }), args: [] },
    { name: 'the cap of the key', limits: (usd) => ({ auth: { enabled: true, keys: [{ key: ref, label: 'capped', usdPerMonth: usd }] } }), args: ['--key', 'capped'] },
  ];
  const { estimate, box } = await roomForOne(up, () => 100);
  // A key's cap holds whole cents: the room is for one job and not for two.
  const room = Math.floor(estimate * 2 * 100) / 100;
  assert.ok(room >= estimate && room < 2 * estimate, `room ${room}, estimate ${estimate}`);
  const held = { createdAt: '2026-10-31T23:59:58.000Z', key: `fp:${crypto.createHash('sha256').update(ref).digest('hex').slice(0, 8)}` };
  const times = [
    { now: '2026-11-01T00:00:01.000Z', held: true },
    { now: '2026-11-30T23:59:00.000Z', held: true },
    { now: '2026-12-01T00:00:01.000Z', held: false },
  ];
  for (const face of faces) {
    for (const status of ['submitting', 'unanswered']) {
      for (const t of times) {
        const label = `${face.name}, ${status}, at ${t.now}`;
        const b = await box();
        b.save({ ...batchDocFor(up.port, null), ...face.limits(room) });
        b.put('held', heldJob(estimate, { ...held, status }));
        Object.assign(b.env, { NODE_OPTIONS: `--import=${clock}`, KS_TEST_NOW: t.now });
        const before = up.hits.get('bpay') || 0;
        const run = await b.run('batch', 'submit', b.input, '--adapter', 'bpay', '--name', 'new', '--cap-usd', '5', ...face.args);
        const sent = (up.hits.get('bpay') || 0) - before;
        if (t.held) {
          assert.notEqual(run.status, 0, `${label}: ${run.all}`);
          assert.ok(run.all.includes(`held by earlier batches ${fmtUsd(estimate)}`), `${label}: ${run.all}`);
        } else {
          assert.equal(run.status, 0, `${label}: ${run.all}`);
        }
        assert.equal(sent, t.held ? 0 : 1, label);
      }
    }
  }
});

test('K25 (round 7): a job file that is JSON but not a job refuses the submit, naming the file and the field', async () => {
  const up = await fakeUpstream();
  const { estimate, box } = await roomForOne(up, (cap) => cap);
  // A failed job holds nothing, so only its shape can refuse the submit.
  const right = heldJob(estimate, { status: 'failed' });
  const without = (field) => Object.fromEntries(Object.entries(right).filter(([k]) => k !== field));
  const damaged = [
    ['an empty object', '{}', /adapter/],
    ['an array', '[]', /object/],
    ['null', 'null', /object/],
    ['a string', '"x"', /object/],
    ['no adapter', without('adapter'), /adapter/],
    ['an empty adapter', { ...right, adapter: '' }, /adapter/],
    ['an unknown status', { ...right, status: 'done' }, /status/],
    ['no estimate', without('estimateUsd'), /estimateUsd/],
    ['an estimate in text', { ...right, estimateUsd: '8' }, /estimateUsd/],
    ['an estimate below 0', { ...right, estimateUsd: -1 }, /estimateUsd/],
    ['an empty estimate', { ...right, estimateUsd: null }, /estimateUsd/],
    ['no requests', without('requests'), /requests/],
    ['0 requests', { ...right, requests: 0 }, /requests/],
    ['no createdAt', without('createdAt'), /createdAt/],
    ['a createdAt in words', { ...right, createdAt: 'yesterday' }, /createdAt/],
    ['a cut createdAt', { ...right, createdAt: '2026-1' }, /createdAt/],
    ['usageRecorded in text', { ...right, usageRecorded: 'no' }, /usageRecorded/],
    ['a key that is not text', { ...right, key: 7 }, /key/],
    ['an account that is not text', { ...right, account: {} }, /account/],
  ];
  for (const [name, value, field] of damaged) {
    const b = await box();
    b.put('held', value);
    const run = await b.submit();
    assert.notEqual(run.status, 0, `${name}: ${run.all}`);
    assert.match(run.all, /held\.json is not a batch job \(/, `${name}: the file is named`);
    assert.match(/is not a batch job \(([^)]*)\)/.exec(run.all)[1], field, `${name}: the field is named`);
    assert.match(run.all, /repair or remove/, name);
    assert.equal(up.hits.get('bpay') || 0, 0, `${name}: nothing was sent`);
    assert.equal(b.wrote(), false, `${name}: no job file is left`);
  }
  // A file is told apart by its own name: one that says it is the new job is counted all the same.
  const posing = await box();
  posing.put('held', heldJob(estimate, { name: 'new' }));
  const refused = await posing.submit();
  assert.notEqual(refused.status, 0, refused.all);
  assert.ok(refused.all.includes(`held by earlier batches ${fmtUsd(estimate)}`), refused.all);
  assert.equal(up.hits.get('bpay') || 0, 0, 'nothing was sent');

  const old = await box();
  old.put('held', right); // as written before the account was kept in the file
  const run = await old.submit();
  assert.equal(run.status, 0, run.all);
  assert.equal(up.hits.get('bpay') || 0, 1, 'a right failed job holds nothing');
});

test('K26 (round 7): a batch folder that cannot be listed refuses the submit', { skip: process.getuid?.() === 0 ? 'root reads every folder' : false }, async () => {
  const up = await fakeUpstream();
  const { estimate, box } = await roomForOne(up, (cap) => cap);
  const b = await box();
  b.put('held', heldJob(estimate));
  fs.chmodSync(b.dir, 0o300);
  let run;
  try { run = await b.submit(); } finally { fs.chmodSync(b.dir, 0o700); }
  assert.notEqual(run.status, 0, run.all);
  assert.match(run.all, /batch folder \S+batch is unreadable \(EACCES\): a spend cap cannot be counted/);
  assert.equal(up.hits.get('bpay') || 0, 0, 'nothing was sent');
  assert.equal(b.wrote(), false, 'no job file is left');
});

test('K12 (round 6): a spend cap and a price decide every HTTP face the same way', async () => {
  const up = await fakeUpstream();
  const priced = { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1, cacheWrite1h: 2 };
  const adapters = () => ({
    paid: httpAdapter(up.port, 'paid'),
    paidmsg: httpAdapter(up.port, 'paidmsg', { wire: 'anthropic' }),
    paydec: { kind: 'decision', baseUrl: `http://127.0.0.1:${up.port}/paydec`, apiKey: false },
  });
  const faces = [
    { name: 'chat', adapter: 'paid', route: '/v1/chat/completions', body: (m) => ({ model: `paid/${m}`, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }) },
    { name: 'chat streamed', adapter: 'paid', route: '/v1/chat/completions', body: (m) => ({ model: `paid/${m}`, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }], stream: true }) },
    { name: 'chat tools', adapter: 'paid', route: '/v1/chat/completions', body: (m) => ({ model: `paid/${m}`, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object', properties: {} } } }] }) },
    { name: 'messages', adapter: 'paidmsg', route: '/v1/messages', body: (m) => ({ model: `paidmsg/${m}`, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }) },
    { name: 'messages streamed', adapter: 'paidmsg', route: '/v1/messages', body: (m) => ({ model: `paidmsg/${m}`, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }], stream: true }) },
    { name: 'messages tools', adapter: 'paidmsg', route: '/v1/messages', body: (m) => ({ model: `paidmsg/${m}`, max_tokens: 5, messages: [{ role: 'user', content: 'hi' }], tools: [{ name: 'f', description: 'd', input_schema: { type: 'object', properties: {} } }] }) },
    { name: 'responses', adapter: 'paid', route: '/v1/responses', body: (m) => ({ model: `paid/${m}`, input: 'hi' }) },
    { name: 'responses streamed', adapter: 'paid', route: '/v1/responses', body: (m) => ({ model: `paid/${m}`, input: 'hi', stream: true }) },
    { name: 'embeddings', adapter: 'paid', route: '/v1/embeddings', body: (m) => ({ model: `paid/${m}`, input: 'hi' }) },
    { name: 'decisions', adapter: 'paydec', route: '/v1/decisions', body: (m) => ({ model: m, questions: [] }) },
    { name: 'systemone', adapter: 'paydec', route: '/v1/systemone', body: (m) => ({ model: m, questions: [] }) },
  ];
  const cases = [
    { name: 'cap 0 with a priced model', limits: { spend: { paid: 0, paidmsg: 0, paydec: 0 } }, model: 'priced', status: { paid: 402, paidmsg: 402, paydec: 400 } },
    { name: 'room with an unpriced model', limits: { spend: { paid: 5, paidmsg: 5, paydec: 5 } }, model: 'unpriced', status: { paid: 400, paidmsg: 400, paydec: 400 } },
    { name: 'no cap', limits: null, model: 'unpriced', status: { paid: 200, paidmsg: 200, paydec: 200 } },
  ];

  for (const c of cases) {
    const doc = { adapters: adapters() };
    if (c.limits) doc.limits = c.limits;
    const r = await rig(doc, { pricing: { 'paid/priced': priced, 'paidmsg/priced': priced } });
    for (const f of faces) {
      const before = up.hits.get(f.adapter) || 0;
      const res = await post(r.base, f.route, f.body(c.model));
      await res.text();
      assert.equal(res.status, c.status[f.adapter], `${c.name}: ${f.name}`);
      const delta = (up.hits.get(f.adapter) || 0) - before;
      assert.equal(delta, c.status[f.adapter] === 200 ? 1 : 0, `${c.name}: ${f.name} ${c.status[f.adapter] === 200 ? 'sent exactly one' : 'sent nothing'}`);
    }
  }
});
