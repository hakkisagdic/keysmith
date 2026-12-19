import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

const COST = 0.02;
const ERROR = { error: { message: 'fixture refusal' } };
const ANSWER = { choices: [{ message: { role: 'assistant', content: 'fixture answer' }, finish_reason: 'stop' }] };
const CHAT_TOOLS = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
const MESSAGE_TOOLS = [{ name: 'lookup', input_schema: { type: 'object' } }];
const CHAT_RELAY = { tools: CHAT_TOOLS, stream: true, stream_options: { include_usage: true } };
const frame = (data) => `data: ${JSON.stringify(data)}\n\n`;

async function fixture(t, report) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relayed-usage-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const start = async (server) => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    return `http://127.0.0.1:${server.address().port}`;
  };
  const upstream = await start(http.createServer(async (req, res) => {
    const source = req.url.split('/')[1];
    for await (const chunk of req) void chunk;
    if (source === 'refusal') {
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ...ERROR, usage: report }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (source === 'invalid-failure') {
      return res.end(frame({ type: 'message_start', message: { usage: report } }) + frame({ type: 'error', ...ERROR }));
    }
    if (source === 'messages') {
      return res.end(frame({ type: 'message_start', message: { usage: report } }) + frame({ type: 'message_stop' }));
    }
    const usageFrame = frame({ usage: source === 'answer' ? { prompt_tokens: 8, completion_tokens: 2 } : report });
    res.write(frame(ANSWER) + usageFrame);
    if (source !== 'broken-chat') res.end('data: [DONE]\n\n');
  }));
  const cfg = {
    auth: { enabled: false },
    adapters: Object.fromEntries(['chat', 'broken-chat', 'messages', 'refusal', 'invalid-failure', 'answer'].map((id) => [id, {
      kind: 'http', wire: ['messages', 'invalid-failure'].includes(id) ? 'anthropic' : 'openai',
      baseUrl: `${upstream}/${id}/v1`, apiKey: false, models: ['m'], reportsCost: true,
      ...(id === 'broken-chat' ? { streamIdleMs: 200 } : {}),
    }])),
    aliases: { fallback: ['refusal/m', 'answer/m'], malformed: ['invalid-failure/m', 'answer/m'] },
    pricing: { 'invalid-failure/m': { input: 1000, output: 1000 } },
  };
  const file = path.join(dir, 'usage.jsonl');
  const now = () => Date.parse('2026-12-05T12:00:00Z');
  const usage = new UsageLog(file, { now });
  const base = await start(createServer(new Gateway(cfg, { usage, now }), cfg, { usage, now }));
  const request = async (model, { messages = false, ...extra } = {}) => {
    const res = await fetch(`${base}/v1/${messages ? 'messages' : 'chat/completions'}`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 64, messages: [{ role: 'user', content: 'fixture prompt' }], ...extra }),
    });
    const body = await res.text();
    return { status: res.status, mode: res.headers.get('x-keysmith-mode'), body };
  };
  return { request, usage, reopen: () => new UsageLog(file, { now }) };
}

const cases = [
  ['explicit unknown', { keysmith_usage: 'unknown', reason: 'fixture counts unavailable', cost: COST }],
  ['cost only', { cost: COST }],
  ['malformed split counts', { prompt_tokens: '42', completion_tokens: -1, total_tokens: 40, cost: COST }],
  ['total only', { total_tokens: 40 }],
];
const paths = [
  ['translated chat', 'chat/m', {}, 'chat', 200, 'ok'],
  ['chat passthrough', 'chat/m', CHAT_RELAY, 'chat', 200, 'ok'],
  ['broken chat passthrough', 'broken-chat/m', CHAT_RELAY, 'broken-chat', 200, 'error'],
  ['Messages passthrough', 'messages/m', { messages: true, tools: MESSAGE_TOOLS, stream: true }, 'messages', 200, 'ok'],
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
          assert.deepEqual(
            [leg.usage, Boolean(leg.usageReason), leg.cost.reported ?? false, reopen().spendFor({ adapter: source })],
            [model === 'fallback' ? { input: 0, output: 0 } : null, true, 'cost' in report, report.cost ?? 0],
          );
        });
      }
    });
  }
});

test('a failed leg with invalid canonical counts cannot be priced from those counts', async (t) => {
  const { request, usage } = await fixture(t, { input_tokens: 8, output_tokens: -1 });
  assert.equal((await request('malformed')).status, 200);
  const [failed] = usage.readAll()[0].failedLegs;
  assert.ok(failed.usageReason);
  assert.deepEqual(failed.usage, { input: 0, output: 0 });
  assert.deepEqual(failed.cost, { usd: 0, basis: 'unpriced' });
});
