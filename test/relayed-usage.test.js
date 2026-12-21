import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { rowTokens, sourceTokens } from '../src/quota.js';
import { normalizeReportedUsage } from '../src/reported-usage.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const COST = 0.02;
const ERROR = { error: { message: 'fixture refusal' } };
const ANSWER = { choices: [{ message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' }] };
const CHAT_TOOLS = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
const MESSAGE_TOOLS = [{ name: 'lookup', input_schema: { type: 'object' } }];
const CHAT_RELAY = { tools: CHAT_TOOLS, stream: true, stream_options: { include_usage: true } };
const frame = (data) => `data: ${JSON.stringify(data)}\n\n`;

async function fixture(t, report, { reportsCost = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relayed-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = async (server) => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const upstream = await start(http.createServer(async (req, res) => {
    const source = req.url.split('/')[1];
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const sent = JSON.parse(raw);
    if (source === 'refusal' || source === 'anthropic-refusal') {
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...ERROR, usage: report }));
    }
    if (source === 'uhp-json' || source === 'embeddings' || (!sent.stream && ['chat', 'messages'].includes(source))) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...ANSWER, status: 'completed', usage: report }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (source === 'invalid-failure') {
      return res.end(frame({ type: 'message_start', message: { usage: report } }) + frame({ type: 'error', ...ERROR }));
    }
    if (source === 'messages') {
      return res.end(frame({ type: 'message_start', message: { usage: report } }) + frame({ type: 'message_stop' }));
    }
    if (source === 'anthropic-delta') {
      return res.end(frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: report }) + frame({ type: 'message_stop' }));
    }
    if (source === 'anthropic-message') {
      return res.end(frame({ type: 'message', content: [{ type: 'text', text: 'fixture answer' }], usage: report }));
    }
    if (source === 'uhp' || source === 'traycer') {
      return res.end(frame({ type: 'response.completed', response: { status: 'completed', usage: report } }));
    }
    if (source === 'tools-ignored') {
      return res.end(frame({ type: 'response.created', response: { metadata: { ignored_fields: ['tools'] }, usage: report } }));
    }
    if (source === 'local-failure') return res.end(frame(ANSWER) + 'data: [DONE]\n\n');
    if (source === 'structured-answer') {
      return res.end(frame({ choices: [{ delta: { content: '{"ok":true}' } }] }) + 'data: [DONE]\n\n');
    }
    const usageFrame = frame({ usage: source === 'answer' ? { prompt_tokens: 8, completion_tokens: 2 } : report });
    res.write(frame(ANSWER) + usageFrame);
    if (source !== 'broken-chat') res.end('data: [DONE]\n\n');
  }));
  const cfg = {
    auth: { enabled: false },
    adapters: Object.fromEntries(['chat', 'broken-chat', 'messages', 'anthropic-delta', 'anthropic-message', 'refusal', 'anthropic-refusal', 'invalid-failure', 'answer', 'uhp', 'uhp-json', 'traycer', 'tools-ignored', 'embeddings', 'local-failure', 'structured-answer'].map((id) => [id, {
      kind: 'http',
      wire: id === 'traycer' ? 'traycer'
        : ['uhp', 'uhp-json', 'tools-ignored'].includes(id) ? 'uhp'
          : ['messages', 'anthropic-delta', 'anthropic-message', 'anthropic-refusal', 'invalid-failure'].includes(id) ? 'anthropic' : 'openai',
      baseUrl: `${upstream}/${id}/v1`, apiKey: false, models: [id === 'traycer' ? 'gpt-fixture' : 'm'], reportsCost,
      ...(id === 'traycer' ? { costBasis: 'metered' } : {}),
      ...(id === 'broken-chat' ? { streamIdleMs: 200 } : {}),
    }])),
    aliases: {
      fallback: ['refusal/m', 'answer/m'],
      malformed: ['invalid-failure/m', 'answer/m'],
      'all-failed': ['refusal/m', 'anthropic-refusal/m'],
      'structured-fallback': ['invalid-failure/m', 'structured-answer/m'],
      'local-fallback': ['local-failure/m', 'structured-answer/m'],
      'ignored-fallback': ['tools-ignored/m', 'answer/m'],
    },
    structuredOutput: { mode: 'heal' },
    pricing: Object.fromEntries(['anthropic-refusal', 'invalid-failure', 'messages', 'embeddings'].map((id) => [`${id}/m`, { input: 1000, output: 1000 }])),
  };
  const file = path.join(dir, 'usage.jsonl');
  const now = () => Date.parse('2026-12-05T12:00:00Z');
  const usage = new UsageLog(file, { now });
  const gateway = new Gateway(cfg, { usage, now });
  const base = await start(createServer(gateway, cfg, { usage, now }));
  const request = async (model, { messages = false, endpoint = messages ? 'messages' : 'chat/completions', ...extra } = {}) => {
    const res = await fetch(`${base}/v1/${endpoint}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: 'fixture prompt' }], ...extra }),
    });
    const body = await res.text();
    return { status: res.status, mode: res.headers.get('x-keysmith-mode'), body };
  };
  return { request, usage, gateway, reopen: () => new UsageLog(file, { now }) };
}

const cases = [
  ['explicit unknown', { keysmith_usage: 'unknown', reason: 'fixture counts unavailable', cost: COST }],
  ['cost only', { cost: COST }],
  ['malformed split counts', { prompt_tokens: '42', completion_tokens: -1, total_tokens: 40, cost: COST }],
  ['negative output with valid input', { input_tokens: 8, output_tokens: -1 }],
  ['negative output with valid input and cost', { prompt_tokens: 10, completion_tokens: -1, cost: COST }],
  ['string input with valid output', { prompt_tokens: '42', completion_tokens: 5 }],
  ['total only', { total_tokens: 40 }],
];
const paths = [
  ['translated chat', 'chat/m', {}, 'chat', 200, 'ok'],
  ['chat passthrough', 'chat/m', CHAT_RELAY, 'chat', 200, 'ok'],
  ['chat JSON passthrough', 'chat/m', { tools: CHAT_TOOLS }, 'chat', 200, 'ok'],
  ['broken chat passthrough', 'broken-chat/m', CHAT_RELAY, 'broken-chat', 200, 'error'],
  ['Messages passthrough', 'messages/m', { messages: true, tools: MESSAGE_TOOLS, stream: true }, 'messages', 200, 'ok'],
  ['Messages JSON passthrough', 'messages/m', { messages: true, tools: MESSAGE_TOOLS }, 'messages', 200, 'ok'],
  ['translated Anthropic start', 'messages/m', { messages: true }, 'messages', 200, 'ok'],
  ['translated Anthropic delta', 'anthropic-delta/m', { messages: true }, 'anthropic-delta', 200, 'ok'],
  ['translated Anthropic message', 'anthropic-message/m', { messages: true }, 'anthropic-message', 200, 'ok'],
  ['UHP SSE', 'uhp/m', {}, 'uhp', 200, 'ok'],
  ['UHP JSON replay', 'uhp-json/m', {}, 'uhp-json', 200, 'ok'],
  ['Traycer Responses', 'traycer/gpt-fixture', {}, 'traycer', 200, 'ok'],
  ['embeddings', 'embeddings/m', { endpoint: 'embeddings', input: 'fixture' }, 'embeddings', 200, 'ok'],
  ['terminal HTTP error', 'refusal/m', {}, 'refusal', 502, 'error'],
  ['failed fallback leg', 'fallback', {}, 'refusal', 200, 'ok'],
];

test('unknown usage has the same token and cost semantics on each request path', async (t) => {
  for (const [name, model, options, source, status, rowStatus] of paths) {
    await t.test(name, async (t) => {
      for (const [label, report] of cases) {
        await t.test(label, async (t) => {
          const { request, usage, reopen } = await fixture(t, report);
          const reply = await request(model, options);
          assert.equal(reply.status, status);
          if (options.tools) {
            assert.equal(reply.mode, 'passthrough');
            assert.ok(reply.body.includes(JSON.stringify(report)), 'relay leaves upstream usage bytes unchanged');
          }
          const [row] = usage.readAll();
          assert.equal(row.status, rowStatus);
          const leg = model === 'fallback' ? row.failedLegs[0] : row;
          assert.equal(leg.adapter, source);
          if (report.reason) assert.equal(leg.usageReason, report.reason);
          assert.deepEqual(
            [leg.usage, Boolean(leg.usageReason), leg.cost.reported ?? false, reopen().spendFor({ adapter: source })],
            [model === 'fallback' ? { input: 0, output: 0 } : null, true, 'cost' in report, report.cost ?? 0],
          );
          // FAB-5758-UK: a total-only report's total reaches the row on every path (and only that case
          // has one): the split stays unknown and unpriced, the daily limit counts the total.
          const total = label === 'total only' ? report.total_tokens : undefined;
          assert.equal(leg.reportedTotal, total, 'reportedTotal');
          if (total !== undefined) {
            assert.equal(leg.cost.basis, 'unpriced', 'a total has no price');
            const answer = model === 'fallback' ? 10 : 0;
            assert.deepEqual(rowTokens(row), { tokens: total + answer, estimated: false }, 'rowTokens');
            assert.deepEqual(sourceTokens(row), new Map(model === 'fallback' ? [[source, total], ['answer', answer]] : [[source, total]]), 'sourceTokens');
          }
        });
      }
    });
  }
});

test('terminal Anthropic usage with an invalid output count is not priced', async (t) => {
  for (const [model, options, adapter, status] of [
    ['anthropic-refusal/m', { messages: true }, 'anthropic-refusal', 502],
    ['all-failed', { messages: true }, 'anthropic-refusal', 502],
    ['messages/m', { messages: true }, 'messages', 200],
  ]) {
    await t.test(model, async (t) => {
      const { request, usage, reopen } = await fixture(t, { input_tokens: 8, output_tokens: -1 });
      assert.equal((await request(model, options)).status, status);
      const [row] = usage.readAll();
      assert.equal(row.adapter, adapter);
      assert.equal((row.ownCost ?? row.cost).basis, 'unpriced');
      assert.equal(reopen().spendFor({ adapter }), 0);
      assert.ok(row.usageReason);
    });
  }
});

test('a malformed canonical terminal event cannot bypass usage normalization', async (t) => {
  const { gateway, request, usage } = await fixture(t, null);
  gateway.adapters.get('messages').complete = async function* () {
    yield { type: 'delta', text: 'fixture answer' };
    yield { type: 'usage', usage: { input: 8, output: -1 } };
    yield { type: 'done', finishReason: 'stop' };
  };
  assert.equal((await request('messages/m', { messages: true })).status, 200);
  const [row] = usage.readAll();
  assert.equal(row.usage, null);
  assert.equal(row.cost.basis, 'unpriced');
});

test('canonical usage rejects malformed optional cache counts and preserves valid cost', () => {
  for (const cache of [{ cacheRead: -1 }, { cacheWrite: '7' }, { cacheWrite1h: Infinity }]) {
    const result = normalizeReportedUsage({ input: 8, output: 2, costUsd: COST, ...cache }, { canonical: true });
    assert.ok(result.usageReason);
    assert.deepEqual(result.usage, { input: null, output: null, costUsd: COST });
  }
});

test('quota ignores token counts on rows and legs explicitly marked unknown', () => {
  const unknown = { usage: { input: 20, output: 5 }, usageReason: 'fixture counts unavailable' };
  const row = { status: 'ok', bytesIn: 16, adapter: 'answer', ...unknown, failedLegs: [{ adapter: 'prior', ...unknown }] };
  assert.deepEqual(rowTokens(row), { tokens: 4, estimated: true });
  assert.deepEqual(sourceTokens(row), new Map([['answer', 4]]));
  assert.deepEqual(sourceTokens({ status: 'error', adapter: 'answer', ...unknown }), new Map());
});

const JSON_FORMAT = { response_format: { type: 'json_object' } };

test('plain and structured SSE failures preserve their reported unknown reason and cost', async (t) => {
  for (const [model, options] of [['malformed', {}], ['structured-fallback', JSON_FORMAT]]) {
    await t.test(model, async (t) => {
      const reason = 'fixture counts unavailable';
      const { request, usage, reopen } = await fixture(t, { keysmith_usage: 'unknown', reason, cost: COST });
      assert.equal((await request(model, options)).status, 200);
      const [failed] = usage.readAll()[0].failedLegs;
      assert.equal(failed.usageReason, reason);
      assert.equal(reopen().spendFor({ adapter: 'invalid-failure' }), COST);
    });
  }
});

test('a gateway-side structured-output rejection without usage is not a failed spend leg', async (t) => {
  const { request, usage } = await fixture(t, null);
  assert.equal((await request('local-fallback', JSON_FORMAT)).status, 200);
  const [row] = usage.readAll();
  assert.equal(row.adapter, 'structured-answer');
  assert.equal(row.failedLegs, undefined);
});

test('a UHP tools-ignored refusal retains the unknown usage reason and spend', async (t) => {
  const reason = 'fixture counts unavailable';
  const { request, usage, reopen } = await fixture(t, { keysmith_usage: 'unknown', reason, cost: COST });
  assert.equal((await request('ignored-fallback', { tools: CHAT_TOOLS })).status, 200);
  const [failed] = usage.readAll()[0].failedLegs;
  assert.equal(failed.usageReason, reason);
  assert.equal(reopen().spendFor({ adapter: 'tools-ignored' }), COST);
});

test('translated Anthropic and Responses wires do not trust an unconfigured provider cost', async (t) => {
  const { request, usage } = await fixture(t, { input_tokens: 8, output_tokens: 2, cost: COST }, { reportsCost: false });
  for (const model of ['messages/m', 'uhp/m', 'traycer/gpt-fixture']) {
    assert.equal((await request(model)).status, 200);
  }
  assert.deepEqual(usage.readAll().map((r) => [r.usage.input, r.usage.output, r.cost.reported]), Array(3).fill([8, 2, undefined]));
});

test('a failed leg with invalid canonical counts cannot be priced from those counts', async (t) => {
  const { request, usage } = await fixture(t, { input_tokens: 8, output_tokens: -1 });
  assert.equal((await request('malformed')).status, 200);
  const [failed] = usage.readAll()[0].failedLegs;
  assert.ok(failed.usageReason);
  assert.deepEqual(failed.usage, { input: 0, output: 0 });
  assert.deepEqual(failed.cost, { usd: 0, basis: 'unpriced' });
});
