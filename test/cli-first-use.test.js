/**
 * What a first hour with the CLI showed (22 Dec 2026): advice that did not work, a removal that
 * left aliases dead without a word, and a help page shorter than the command's own usage.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { runCli } from './run-cli.js';
import { startPanel } from './ui-helpers.js';
import { UsageLog, matchPrice, formatUsageTable } from '../src/usage.js';
import { usageCsv } from '../src/ui/screens-usage.js';

function sandbox(t, cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-first-use-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ auth: { enabled: false }, ...cfg }), { mode: 0o600 });
  const env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: file, KEYSMITH_DATA: path.join(dir, 'data') };
  return { dir, file, env, run: (...a) => runCli(a, { env }) };
}
const source = (models) => ({ kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', wire: 'openai', apiKey: 'literal-test-value', models });

test('an unpriced alias is reported under the name a price can be set for', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-first-use-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const log = new UsageLog(path.join(dir, 'usage.jsonl'));
  const row = { status: 'ok', kind: 'http', model: 'fast', usage: { input: 10, output: 5 }, ms: 5, cost: { basis: 'unpriced' } };
  log.record({ ...row, adapter: 'acme', upstreamModel: 'big-1' });
  log.record({ ...row, adapter: 'acme', upstreamModel: 'big-1' });
  log.record({ ...row, adapter: 'other', upstreamModel: 'vendor/big-2' });
  log.record({ ...row, adapter: 'acme', model: 'acme/big-3', upstreamModel: 'big-3' });
  for (const by of [['model'], ['day']]) {
    const report = log.query({ by });
    const fast = report.models.find((m) => m.model === 'fast');
    assert.deepEqual(fast.unpricedAs, ['acme/big-1', 'other/vendor/big-2']);
    for (const name of fast.unpricedAs) {
      const [adapter, ...m] = name.split('/');
      assert.ok(matchPrice({ [name]: { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 1 } }, adapter, 'fast', { upstreamModel: m.join('/') }), `${name} prices the row`);
    }
    const text = formatUsageTable(report);
    assert.match(text, /fast \(3\) as acme\/big-1, other\/vendor\/big-2/);
    assert.match(text, /acme\/big-3 \(1\)(?! as)/);
  }
});

test('an old CLI row that keeps no list price is not advised a price that is there already', (t) => {
  const s = sandbox(t, {});
  const file = path.join(s.dir, 'usage.jsonl');
  const row = { status: 'ok', kind: 'cli', adapter: 'agent', usage: { input: 1_000_000, output: 0 }, ms: 5, cost: { usd: 0, basis: 'subscription' } };
  const log = new UsageLog(file);
  log.record({ ...row, model: 'agent/new-1' });
  log.record({ ...row, model: 'agent/new-2' });
  assert.match(formatUsageTable(log.query({ by: ['model'] })), /keysmith price set`\): agent\/new-1 \(1\), agent\/new-2 \(1\)/);
  for (const by of [['model'], ['day']]) {
    const report = new UsageLog(file, { pricing: { 'agent/new-1': { input: 3, output: 1 } } }).query({ by });
    assert.equal(report.unpricedRequests, 2, 'both still have no dollars');
    assert.match(formatUsageTable(report), /keysmith price set`\): agent\/new-2 \(1\)/);
  }
});

test('the log keeps the name a row was asked under, also when the alias is gone', () => {
  const csv = usageCsv([
    { ts: '2026-12-22T10:00:00.000Z', status: 'ok', model: 'fast', adapter: 'second', upstreamModel: 'm2' },
    { ts: '2026-12-22T10:00:00.000Z', status: 'ok', model: 'second/m2', adapter: 'second', upstreamModel: 'm2-full' },
    { ts: '2026-12-22T10:00:00.000Z', status: 'ok', model: 'm2', adapter: 'second', upstreamModel: 'm2' },
    { ts: '2026-12-22T10:00:00.000Z', status: 'ok', model: 'second', adapter: 'second', upstreamModel: 'm2' },
  ]);
  const [head, ...lines] = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((l) => l.split(',').map((v) => v.replaceAll('"', '')));
  const at = (name) => head.indexOf(name);
  assert.ok(at('model') >= 0 && at('takma_ad') >= 0, head.join());
  assert.deepEqual(lines.map((l) => [l[at('model')], l[at('takma_ad')]]), [['m2', 'fast'], ['second/m2', ''], ['m2', ''], ['m2', '']]);
});

/** An OpenAI-wire upstream: the key "bad" gets a 401, any other 1000 tokens in (900 of them read from the cache) and 10 out. */
async function upstream(t) {
  const server = http.createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    if (req.headers.authorization === 'Bearer bad') return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"message":"bad key"}}');
    const usage = { prompt_tokens: 1000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 900 } };
    if (JSON.parse(text || '{}').stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`);
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const at = (apiKey) => ({ kind: 'http', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, wire: 'openai', apiKey, models: ['m1', 'm2'] });
  return { adapters: { first: at('bad'), second: at('fine') }, aliases: { fast: ['first/m1', 'second/m2'] } };
}
const rowsOf = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('`chat` on an alias logs the source that answered, the model it was sent and the leg that failed', async (t) => {
  const s = sandbox(t, await upstream(t));
  assert.equal((await s.run('chat', 'fast', 'a')).status, 0);
  assert.equal((await s.run('chat', '--stream', 'fast', 'a')).status, 0, '--stream takes no value');
  assert.equal((await s.run('chat', 'first/m1', 'a')).status, 1);
  const rows = rowsOf(path.join(s.dir, 'data', 'usage.jsonl'));
  assert.equal(rows.length, 3);
  for (const row of rows.slice(0, 2)) {
    assert.deepEqual([row.model, row.adapter, row.upstreamModel, row.status, row.usage.input], ['fast', 'second', 'm2', 'ok', 1000]);
    assert.deepEqual(row.failedLegs.map((l) => [l.target, l.status]), [['first/m1', 401]]);
  }
  assert.deepEqual([rows[2].adapter, rows[2].status, 'upstreamModel' in rows[2]], ['first', 'error', false]);
  assert.match((await s.run('usage')).stdout, /fast \(2\) as second\/m2/);
  assert.match((await s.run('doctor')).stdout, /price fast .*keysmith price set second\/m2\)/);
});

test('a served alias row carries the model it was sent, so its cache use is priced', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-first-use-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const usageFile = path.join(dir, 'usage.jsonl');
  const panel = await startPanel(t, { keys: ['ks_first-use-test-key'], ...(await upstream(t)), usageFile });
  for (const model of ['fast', 'second/m2']) {
    const r = await panel.req('POST', '/v1/chat/completions', { headers: { authorization: 'Bearer ks_first-use-test-key', 'content-type': 'application/json' }, body: JSON.stringify({ model, messages: [{ role: 'user', content: 'a' }] }) });
    assert.equal(r.status, 200, r.text);
  }
  const rows = rowsOf(usageFile);
  assert.deepEqual(rows.map((r) => [r.model, r.adapter, r.upstreamModel]), [['fast', 'second', 'm2'], ['second/m2', 'second', undefined]]);
  const pricing = { 'second/m2': { input: 1, output: 1, cacheRead: 0.1, cacheWrite5m: 1 } };
  const priced = new UsageLog(path.join(dir, 'priced.jsonl'), { pricing });
  const { cost, ...fast } = rows[0];
  priced.record({ ...fast, cost: { usd: 0.0002, basis: 'metered' } });
  const m = priced.query({ by: ['model'] }).models.find((x) => x.model === 'fast');
  assert.equal(m.unpricedRequests, 0);
  assert.ok(m.cacheSavingsUsd > 0);
});

test('remove names the aliases that still point at the adapter, and the alias list marks the leg', async (t) => {
  const s = sandbox(t, {
    adapters: { acme: source(['m']), other: source(['m']) },
    aliases: { fast: ['acme/m', 'other/m'], solo: ['acme/m'], fine: ['other/m'] },
  });
  const r = await s.run('remove', 'acme');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /removed "acme"/);
  const all = r.stdout + r.stderr;
  assert.match(all, /alias "fast" still names acme\/m.*keysmith alias fast --drop acme\/m/);
  assert.match(all, /alias "solo" still names acme\/m.*keysmith alias solo --delete/);
  assert.doesNotMatch(all, /"fine"/);
  const list = (await s.run('alias')).stdout.split('\n');
  assert.match(list.find((l) => l.startsWith('fast')), /no adapter named "acme"/);
  assert.doesNotMatch(list.find((l) => l.startsWith('fine')), /no adapter/);
  // The advice works as printed.
  assert.equal((await s.run('alias', 'fast', '--drop', 'acme/m')).status, 0);
  assert.equal((await s.run('alias', 'solo', '--delete')).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')).aliases, { fast: ['other/m'], fine: ['other/m'] });
});

test('`add --help` shows the flags and the examples that a bare `add` shows', async (t) => {
  const s = sandbox(t, { adapters: {} });
  const help = await s.run('add', '--help');
  assert.equal(help.status, 0);
  for (const want of ['--as', '--key', '--base-url', 'keysmith add custom', 'keysmith add http']) assert.ok(help.stdout.includes(want), want);
  const bare = await s.run('add');
  assert.ok(bare.stdout.includes('keysmith add custom'));
});

test('with no adapter attached, doctor says what to do next', async (t) => {
  const s = sandbox(t, { adapters: {} });
  assert.match((await s.run('doctor')).stdout, /no adapter attached.*keysmith add <profile>/);
});
