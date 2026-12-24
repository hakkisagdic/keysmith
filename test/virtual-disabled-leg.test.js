/**
 * `keysmith disable <source>` on a source a virtual model uses (FAB-5026): the config still loads, the
 * leg is passed by at request time as an alias passes one, and the running gateway is told at once.
 * The CLI runs in a sandboxed HOME as test/config-edit.test.js does; the gateway and its upstreams
 * are real HTTP servers, so a source that is "never asked" is counted at its socket.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Gateway } from '../src/gateway.js';
import { loadConfig } from '../src/config.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { runCli } from './run-cli.js';

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', r));
const close = (server) => new Promise((r) => (server.closeAllConnections?.(), server.close(r)));

/** An OpenAI-wire upstream that answers every request with `reply(model)` and counts them. */
async function upstream(t, reply) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push(body.model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'c1',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: reply(body.model) }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      );
    });
  });
  await listen(server);
  t.after(() => close(server));
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

const httpAdapter = (up, models) => ({ kind: 'http', baseUrl: up.baseUrl, wire: 'openai', apiKey: false, models });

/**
 * A sandboxed HOME with a config of three sources (a, b, clf; d when `withD`), one virtual model and
 * one alias. `classifies` is what the classifier source answers; `tiers` is the virtual model's.
 */
async function setup(t, { classifies = 'medium', tiers, aliases = {}, withD = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-vdis-'));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const up = {
    a: await upstream(t, (m) => `a:${m}`),
    b: await upstream(t, (m) => `b:${m}`),
    d: await upstream(t, (m) => `d:${m}`),
    clf: await upstream(t, () => classifies),
  };
  const config = path.join(home, 'config.json');
  const doc = {
    port: 8787,
    auth: { enabled: false },
    adapters: {
      a: httpAdapter(up.a, ['m1']),
      b: httpAdapter(up.b, ['m1']),
      ...(withD ? { d: httpAdapter(up.d, ['m1']) } : {}),
      clf: httpAdapter(up.clf, ['c1']),
    },
    aliases,
    virtualModels: { 'auto/text': { classifier: 'clf/c1', tiers } },
  };
  fs.writeFileSync(config, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
  const data = path.join(home, 'data');
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  const run = (...args) => runCli(args, { env });

  /** The gateway a restart would build from the file as it is now, and a server on it. */
  async function serve() {
    const usageFile = path.join(home, 'usage.jsonl');
    const usage = new UsageLog(usageFile);
    const cfg = loadConfig({ path: config });
    const gateway = new Gateway(cfg, { usage, log: () => {} });
    const server = createServer(gateway, cfg, { usage, log: () => {} });
    await listen(server);
    t.after(() => close(server));
    const base = `http://127.0.0.1:${server.address().port}`;
    const rows = () => (fs.existsSync(usageFile) ? fs.readFileSync(usageFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const chat = async (model) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
      });
      return { status: res.status, body: await res.json() };
    };
    return { gateway, base, chat, rows };
  }
  return { home, config, data, up, run, serve };
}

const ALL = (legs) => ({ simple: legs, medium: legs, complex: legs });

test('K1: `keysmith disable b` with a virtual model on legs a and b: the config loads, a answers, b is never asked', async (t) => {
  const s = await setup(t, { tiers: ALL(['a/m1', 'b/m1']) });
  const r = await s.run('disable', 'b');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(s.config, 'utf8')).adapters.b.disabled, true);
  const { chat } = await s.serve(); // throws "adapter b is disabled" while the load check refuses a disabled leg
  const ans = await chat('auto/text');
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.body.choices[0].message.content, 'a:m1');
  assert.deepEqual(s.up.b.seen, [], 'b is never asked');
});

test('K2: the first leg disabled: the second answers, and the usage row names the skip as an alias does', async (t) => {
  const s = await setup(t, { tiers: ALL(['b/m1', 'a/m1']), aliases: { al: ['b/m1', 'a/m1'] } });
  assert.equal((await s.run('disable', 'b')).status, 0);
  const { chat, rows } = await s.serve();
  const ans = await chat('auto/text');
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.body.choices[0].message.content, 'a:m1');
  assert.deepEqual(s.up.b.seen, []);
  const row = rows().find((x) => x.virtual === 'auto/text' && x.purpose !== 'classifier');
  assert.ok(row, 'a row for the routed request');
  assert.deepEqual(row.skippedLegs, [{ target: 'b/m1', reason: 'adapter "b" is disabled' }]);
  // The text is the one `keysmith route explain` gives an alias for the same leg.
  const { gateway } = await s.serve();
  const explained = await gateway.explainRoute('al', 'hi');
  assert.deepEqual(explained.skippedLegs.map((x) => x.reason), [row.skippedLegs[0].reason]);
});

test('K2b: a streamed request passes the disabled leg by and names it too', async (t) => {
  const s = await setup(t, { tiers: ALL(['b/m1', 'a/m1']) });
  assert.equal((await s.run('disable', 'b')).status, 0);
  const { base, rows } = await s.serve();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'auto/text', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  assert.match(text, /a:m1/);
  assert.deepEqual(s.up.b.seen, []);
  const row = rows().find((x) => x.virtual === 'auto/text' && x.purpose !== 'classifier');
  assert.deepEqual(row.skippedLegs, [{ target: 'b/m1', reason: 'adapter "b" is disabled' }]);
});

test('K3: the classifier source disabled: the request is labelled medium and the classifier is asked 0 times', async (t) => {
  const s = await setup(t, { classifies: 'simple', tiers: { simple: ['b/m1'], medium: ['a/m1'], complex: ['a/m1'] } });
  assert.equal((await s.run('disable', 'clf')).status, 0);
  const { chat, rows } = await s.serve();
  const ans = await chat('auto/text');
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(ans.body.choices[0].message.content, 'a:m1', 'medium, not the simple tier the classifier would have said');
  assert.deepEqual(s.up.clf.seen, [], '0 requests to the classifier');
  const row = rows().find((x) => x.virtual === 'auto/text' && x.purpose !== 'classifier');
  assert.equal(row.label, 'medium');
});

test('K4: every leg of a tier disabled: the config loads and the request is refused with the text an alias gives', async (t) => {
  const s = await setup(t, {
    classifies: 'complex',
    withD: true,
    tiers: { simple: ['a/m1'], medium: ['a/m1'], complex: ['b/m1', 'd/m1'] },
    aliases: { al: ['b/m1', 'd/m1'] },
  });
  assert.equal((await s.run('disable', 'b')).status, 0);
  assert.equal((await s.run('disable', 'd')).status, 0);
  const { chat } = await s.serve();
  const refused = await chat('auto/text');
  const alias = await chat('al');
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.equal(refused.status, alias.status);
  assert.equal(refused.body.error.message, alias.body.error.message);
  assert.match(refused.body.error.message, /adapter "b" is disabled/);
  assert.deepEqual([...s.up.b.seen, ...s.up.d.seen], []);
  // One leg in the tier is the same refusal.
  const one = await setup(t, { classifies: 'complex', tiers: { simple: ['a/m1'], medium: ['a/m1'], complex: ['b/m1'] } });
  assert.equal((await one.run('disable', 'b')).status, 0);
  const refusedOne = await (await one.serve()).chat('auto/text');
  assert.equal(refusedOne.status, 503);
  assert.match(refusedOne.body.error.message, /adapter "b" is disabled/);
});

test('K5: `keysmith disable` beside a running gateway does not say it restarts, and the next request to the source is refused', async (t) => {
  const s = await setup(t, { tiers: ALL(['a/m1', 'b/m1']) });
  const { chat } = await s.serve();
  assert.equal((await chat('b/m1')).status, 200, 'b answers before it is disabled');
  // A pid file whose process is alive: a process this test starts and stops by its own PID.
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  t.after(() => new Promise((r) => (holder.exitCode !== null ? r() : (holder.once('exit', r), holder.kill('SIGTERM')))));
  fs.mkdirSync(s.data, { recursive: true });
  fs.writeFileSync(path.join(s.data, 'keysmith.pid'), JSON.stringify({ pid: holder.pid, port: 8787, config: s.config, at: new Date().toISOString() }));

  const off = await s.run('disable', 'b');
  assert.equal(off.status, 0, off.stderr);
  assert.ok(!/restarts|kickstart|keysmith start/.test(off.stdout + off.stderr), `the text says it takes effect on a restart: ${off.stdout}`);
  assert.match(off.stdout, /picks up adapters\.b\.disabled|picks up b\.disabled/);
  const refused = await chat('b/m1');
  assert.equal(refused.status, 503, JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /adapter "b" is disabled/);
  assert.equal((await chat('auto/text')).body.choices[0].message.content, 'a:m1', 'the virtual model goes on by a');

  const on = await s.run('enable', 'b');
  assert.match(on.stdout, /picks up b\.disabled automatically on the next request/);
  const unset = await s.run('set', 'b', 'disabled', '--unset');
  assert.match(unset.stdout, /picks up b\.disabled automatically on the next request/);
});

test('K6: an unknown adapter in a tier still stops the load', async (t) => {
  const s = await setup(t, { tiers: ALL(['a/m1', 'b/m1']) });
  const doc = JSON.parse(fs.readFileSync(s.config, 'utf8'));
  const withTier = (leg) => ({ ...doc, virtualModels: { 'auto/text': { classifier: 'clf/c1', tiers: ALL(['a/m1', leg]) } } });
  assert.throws(() => new Gateway(withTier('nosuch/m1'), { log: () => {} }), /no adapter named "nosuch"/);
});

test('K6b: a model a disabled adapter does not declare still stops the load', async (t) => {
  const s = await setup(t, { tiers: ALL(['a/m1', 'b/m1']) });
  assert.equal((await s.run('disable', 'b')).status, 0);
  const doc = JSON.parse(fs.readFileSync(s.config, 'utf8'));
  const withTier = (leg) => ({ ...doc, virtualModels: { 'auto/text': { classifier: 'clf/c1', tiers: ALL(['a/m1', leg]) } } });
  assert.throws(() => new Gateway(withTier('b/not-declared'), { log: () => {} }), /"not-declared" is not among b's declared models/);
});
