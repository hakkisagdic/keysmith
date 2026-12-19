import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const DAILY_TOKENS = { prompt_tokens: 20, completion_tokens: 5 };
const ANSWER_TOKENS = { prompt_tokens: 6, completion_tokens: 2, cost: 0.003 };
const ERROR = { error: { message: 'fixture failure' } };
const ANSWER = { choices: [{ message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' }] };

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fallback-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = async (server) => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const hits = [];
  const upstream = await start(http.createServer(async (req, res) => {
    const source = req.url.split('/')[1];
    hits.push(source);
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { stream } = JSON.parse(raw);
    if (source === 'unknown' || source === 'paid' || source === 'backoff') {
      res.writeHead(source === 'backoff' ? 429 : 502, { 'content-type': 'application/json' });
      res.end(JSON.stringify(source === 'unknown' ? ERROR : { ...ERROR, usage: { cost: 0.02, keysmith_usage: 'unknown' } }));
      return;
    }
    const reply = { ...ANSWER, ...(source === 'answer' ? { usage: ANSWER_TOKENS } : {}) };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let events = [reply];
    if (source === 'daily') events = [{ usage: DAILY_TOKENS }, ERROR];
    if (source === 'sse-paid') events = [{ ...ERROR, usage: { cost: 0.02, keysmith_usage: 'unknown' } }];
    res.end(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');
  }));
  const sources = ['daily', 'unknown', 'paid', 'backoff', 'answer', 'unmetered-answer', 'sse-paid'];
  const catalogue = path.join(dir, 'catalogue.json');
  fs.writeFileSync(catalogue, JSON.stringify({
    version: 1,
    sources: ['daily', 'unmetered-answer'].map((id) => ({
      id, reach: { keysmith: id }, limits: { tokensPerDay: id === 'daily' ? 25 : 1 },
    })),
  }));
  const cfg = {
    auth: { enabled: false },
    catalogue,
    adapters: Object.fromEntries(sources.map((id) => [id, {
      kind: 'http', wire: 'openai', baseUrl: `${upstream}/${id}/v1`, apiKey: false,
      reportsCost: true, models: ['m'],
    }])),
    aliases: {
      mixed: ['unknown/m', 'daily/m', 'answer/m'],
      dailyroute: ['daily/m', 'unmetered-answer/m'],
      paidroute: ['paid/m', 'answer/m'],
      failedroute: ['backoff/m', 'daily/m'],
      sseroute: ['sse-paid/m', 'answer/m'],
    },
    limits: { spend: { paid: 0.02, answer: 0.01 } },
  };
  const usageFile = path.join(dir, 'usage.jsonl');
  const now = () => NOW;
  const usage = new UsageLog(usageFile, { now });
  const gateway = new Gateway(cfg, { usage, now });
  const base = await start(createServer(gateway, cfg, { usage, now }));
  const chat = async (model, extra = {}) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'fixture prompt' }], ...extra }),
    });
    return { status: res.status, body: await res.json() };
  };
  return { chat, hits, usage, reopen: () => new UsageLog(usageFile, { now }) };
}

test('a fallback row and its source groups distinguish failed, unknown and answering usage', async (t) => {
  const { chat, usage } = await fixture(t);
  const { status, body } = await chat('mixed');
  assert.equal(status, 200);
  assert.equal(body.usage.total_tokens, 8);
  const [row] = usage.readAll();
  assert.equal(row.adapter, 'answer');
  assert.equal(row.status, 'ok');
  assert.deepEqual([row.ownUsage?.input, row.ownUsage?.output, row.ownCost?.usd], [6, 2, 0.003]);
  assert.deepEqual(row.failedLegs.map((leg) => [
    leg.adapter, leg.status, leg.usage.input, leg.usage.output, leg.cost.usd, Boolean(leg.usageReason),
  ]), [
    ['unknown', 502, 0, 0, 0, true],
    ['daily', 502, 20, 5, 0, false],
  ]);
  for (const options of [{}, { fromDays: true }, { fromDays: true, hours: 24 }]) {
    const report = usage.query({ by: ['adapter'], ...options });
    const bySource = Object.fromEntries(report.groups.map((g) => [g.adapter, [g.requests, g.failures, g.input, g.output, g.meteredUsd]]));
    assert.equal(report.requests, 1);
    assert.deepEqual(bySource, { unknown: [1, 1, null, null, null], daily: [1, 1, 20, 5, 0], answer: [1, 0, 6, 2, 0.003] });
  }
});

test('an earlier backoff stays on the wire while the error row names the last source', async (t) => {
  const { chat, hits, usage } = await fixture(t);
  assert.equal((await chat('failedroute')).status, 429);
  assert.deepEqual(hits, ['backoff', 'daily']);
  const [row] = usage.readAll();
  assert.deepEqual([row.adapter, row.status, row.ownUsage.input, row.ownUsage.output], ['daily', 'error', 20, 5]);
  assert.deepEqual(row.failedLegs.map((leg) => [leg.adapter, leg.status, leg.cost.usd]), [['backoff', 429, 0.02]]);
});

test('the daily limiter and restart seed count the failed source and the unknown answer separately', async (t) => {
  const { chat, hits, reopen } = await fixture(t);
  assert.equal((await chat('dailyroute')).status, 200);
  const counted = reopen().dayTokensByAdapter();
  assert.equal(counted.daily, 25);
  assert.ok(counted['unmetered-answer'] >= 1);
  for (const source of ['daily', 'unmetered-answer']) {
    const refusal = await chat(`${source}/m`);
    assert.match(refusal.body.error.message, /local limit reached \(tokens per day\)/);
  }
  assert.deepEqual(hits, ['daily', 'unmetered-answer']);
});

test('a relay failure with reported cost but no tokens fills only its own spend cap', async (t) => {
  const { chat, hits, usage, reopen } = await fixture(t);
  const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
  assert.equal((await chat('paidroute', { tools })).status, 200);
  const paidGroup = usage.query({ by: ['adapter'], fromDays: true }).groups.find((g) => g.adapter === 'paid');
  assert.deepEqual([paidGroup.input, paidGroup.meteredUsd], [null, 0.02]);
  assert.equal((await chat('paid/m', { tools })).status, 429);
  assert.equal((await chat('answer/m')).status, 200);
  assert.deepEqual(hits, ['paid', 'answer', 'answer']);
  const [row] = usage.readAll();
  const [failed] = row.failedLegs;
  assert.deepEqual([failed.usage.input, failed.usage.output, Boolean(failed.usageReason)], [0, 0, true]);
  assert.deepEqual(failed.cost, { usd: 0.02, basis: 'metered', reported: true });
  const rebuilt = reopen();
  assert.equal(rebuilt.checkSpendCap({ paid: 0.02 }, { id: 'paid' }).spent, 0.02);
  assert.equal(rebuilt.checkSpendCap({ answer: 0.006 }, { id: 'answer' }).spent, 0.006);
});

test('an SSE error can report spend even when its token counts are unknown', async (t) => {
  const { chat, reopen } = await fixture(t);
  const { status, body } = await chat('sseroute');
  assert.equal(status, 200);
  assert.equal(body.usage.total_tokens, 8);
  assert.equal(reopen().spendFor({ adapter: 'sse-paid' }), 0.02);
});
