/**
 * The findings of the readings of 19 December (FAB-5769): what a failed leg says of its usage, what
 * a failed route carries, and a usage row that can neither lose tokens nor break its request.
 * CLIs are one-line node scripts and upstreams local servers: nothing here spends a token.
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
import { getParser } from '../src/parsers.js';
import { emulate } from '../src/tools/emulate.js';
import { createUsageTracker } from '../src/ws-relay.js';

const KEY = 'ks_FAKE_usage_findings';
const LONG = `no counts today, ${'x'.repeat(3000)}`;

let dir, upstream, prevData;

const frames = (...objs) => objs.map((o) => `data: ${typeof o === 'string' ? o : JSON.stringify(o)}\n\n`).join('');
const text = (content) => ({ choices: [{ index: 0, delta: { content } }] });
const unknown = (reason) => ({ choices: [], usage: { keysmith_usage: 'unknown', reason } });

/** What the upstream streams, by the model it is asked for. */
const REPLIES = {
  ok: frames(text('fine'), { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 3 } }, '[DONE]'),
  'unknown-then-error': frames(unknown('the counter is off'), { error: { message: 'boom' } }),
  'long-reason': frames(text('fine'), unknown(LONG), '[DONE]'),
  medium: frames(text('medium'), '[DONE]'),
};

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-findings-'));
  prevData = process.env.KEYSMITH_DATA;
  process.env.KEYSMITH_DATA = dir;
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(REPLIES[JSON.parse(raw).model]);
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
});

after(async () => {
  await new Promise((r) => upstream.close(r));
  if (prevData === undefined) delete process.env.KEYSMITH_DATA;
  else process.env.KEYSMITH_DATA = prevData;
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A CLI that prints these JSON lines and exits with `code`. */
const cli = (lines, code = 0) => ({
  kind: 'cli',
  bin: process.execPath,
  args: ['-e', `process.stdout.write(${JSON.stringify(lines.map((l) => JSON.stringify(l) + '\n').join(''))}); process.exitCode = ${code};`],
  parser: 'harness-json',
});
const say = (t) => ({ type: 'message.delta', text: t });

async function boot(t, { aliases = {}, virtualModels, keyCaps = {} } = {}) {
  const cfg = {
    auth: { enabled: true, keys: [{ key: KEY, label: 'k', ...keyCaps }] },
    adapters: {
      up: { kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, apiKey: false },
      broken: cli([], 1),
      late: cli([say('half an answer'), { type: 'error', message: 'the session broke' }], 1),
      total: cli([say('fine'), { type: 'result', usage: { total_tokens: 900 } }]),
      off: { ...cli([]), disabled: true },
    },
    aliases,
    ...(virtualModels ? { virtualModels } : {}),
  };
  const file = path.join(dir, `usage-${Math.random().toString(36).slice(2)}.jsonl`);
  const usage = new UsageLog(file);
  const logs = [];
  const log = (m) => logs.push(String(m));
  const gateway = new Gateway(cfg, { log, usage });
  const server = createServer(gateway, cfg, { usage, log });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    await gateway.close();
  });
  const chat = async (model, extra = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], ...extra }),
    });
    return { status: res.status, text: await res.text() };
  };
  const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { gateway, chat, rows, logs };
}

test('1: a local-only route that failed says why its last leg has no counts', async (t) => {
  const s = await boot(t, { aliases: { here: { legs: ['up/unknown-then-error'], localOnly: true } } });
  const r = await s.chat('here');
  assert.equal(r.status, 503, r.text);
  const row = s.rows().at(-1);
  assert.deepEqual([row.status, row.usage, row.usageReason], ['error', null, 'the counter is off']);
});

test('2: a leg that ran and failed without counts is among the failed legs, with the reason', async (t) => {
  const s = await boot(t, { aliases: { two: ['broken/m', 'up/ok'] } });
  for (const stream of [false, true]) {
    assert.equal((await s.chat('two', { stream })).status, 200);
    const row = s.rows().at(-1);
    const reason = 'broken reported no token counts for this run (parser harness-json)';
    assert.deepEqual(row.failedLegs, [{ target: 'broken/m', kind: 'cli', status: 502, adapter: 'broken', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usageReason: reason, cost: { usd: null, basis: 'unpriced', reason } }]);
    assert.deepEqual([row.status, row.usage.input, row.usage.output, row.usageReason], ['ok', 7, 3, undefined], 'the answering leg keeps its own counts');
  }
});

test('4: an answer that broke carries the legs before it, and its virtual route is not ok', async (t) => {
  const s = await boot(t, {
    virtualModels: { 'auto/text': { classifier: 'up/medium', tiers: Object.fromEntries(['simple', 'medium', 'complex'].map((k) => [k, ['off/m', 'broken/m', 'late/m']])) } },
  });
  const seen = [];
  const opts = { model: 'auto/text', messages: [{ role: 'user', content: 'hi' }] };
  const err = await s.gateway.collect({ ...opts, onVirtual: (v) => seen.push(v.status) }).then(() => null, (e) => e);
  assert.match(err?.message ?? '', /the session broke/);
  assert.deepEqual(err.legs?.failed.map((f) => f.target), ['broken/m']);
  assert.deepEqual(err.skippedLegs?.map((x) => x.target), ['off/m']);
  assert.equal(err.virtualRoute.status, 'error');
  assert.equal(seen.at(-1), 'error');
  await s.gateway.collect(opts).catch(() => {});
  assert.equal(s.rows().at(-1).status, 'error', 'the row the gateway writes itself');
  assert.equal((await s.chat('auto/text')).status, 502);
  assert.deepEqual(s.rows().at(-1).failedLegs?.map((f) => f.target), ['broken/m'], 'the row of the request');
});

test('9: tokens a CLI names only as a total count toward the key\'s daily tokens', async (t) => {
  const s = await boot(t, { keyCaps: { tokensPerDay: 800 } });
  assert.equal((await s.chat('total/m')).status, 200);
  assert.equal(s.rows().at(-1).usage.unsplit, 900);
  const refused = await s.chat('total/m');
  assert.ok([402, 429].includes(refused.status), refused.text);
  assert.match(refused.text, /daily cap on tokens/);
});

test('11: a usage row that cannot be made never changes the answer', async (t) => {
  const s = await boot(t);
  s.gateway.resolveLegMeta = () => {
    throw new TypeError('no leg');
  };
  const r = await s.chat('nobody/m');
  assert.equal(r.status, 404, r.text);
  assert.ok(s.logs.some((l) => /usage row not written: no leg/.test(l)), s.logs.join('\n'));
});

test('a usage row that cannot be written still counts toward the key\'s daily tokens', async (t) => {
  const s = await boot(t, { keyCaps: { tokensPerDay: 800 } });
  s.gateway.usage.record = () => {
    throw new Error('disk full');
  };
  assert.equal((await s.chat('total/m')).status, 200, 'the answer does not depend on its row');
  assert.ok(s.logs.some((l) => /usage row not written: disk full/.test(l)), s.logs.join('\n'));
  const refused = await s.chat('total/m');
  assert.ok([402, 429].includes(refused.status), refused.text);
  assert.match(refused.text, /daily cap on tokens/);
});

test('12: a provider\'s reason for missing counts is cut before it is written', async (t) => {
  const s = await boot(t);
  assert.equal((await s.chat('up/long-reason')).status, 200);
  const relayed = await s.chat('up/long-reason', { stream: true, tools: [{ type: 'function', function: { name: 'look', parameters: { type: 'object', properties: {} } } }] });
  assert.equal(relayed.status, 200);
  for (const row of s.rows()) {
    assert.match(row.usageReason, /^no counts today, x+…$/);
    assert.equal(row.usageReason.length, 200);
    assert.ok(JSON.stringify(row).length < 1500, 'nowhere else in the row either');
  }
  assert.equal(s.rows().length, 2);
});

/* ---------------------------------------------------- one emulated run, its events and end given */

async function run(events, outcome, { stop = () => true, ...extra } = {}) {
  const adapter = {
    id: 'fake', maxPromptChars: 1e6, timeoutMs: 60_000, ready() {}, acquire: async () => () => {}, ...extra,
    emulateRun: async () => ({ events: (async function* () { yield* events; })(), stop, done: Promise.resolve(outcome) }),
  };
  const spec = { tools: [{ name: 'look', parameters: { type: 'object', properties: {} } }], choice: { mode: 'auto' }, parallel: true, unsupported: [] };
  const out = [];
  try {
    for await (const e of emulate(adapter, { spec, messages: [{ role: 'user', text: 'hi' }] })) out.push(e);
    return { out, error: null };
  } catch (error) {
    return { out, error };
  }
}
const reply = { type: 'delta', text: JSON.stringify({ final: 'done' }) };
const ran = { type: 'tool', name: 'bash', errorType: 'executed' };

test('5: a tool call seen after the timeout had stopped the run is that timeout, a retriable 504', async () => {
  const opencode = { _ownsOpencodeWorkspace: true, stopAtToolCall: 'always' };
  const late = await run([ran], { code: -1, killed: true, stderr: '(timeout after 60000ms)' }, { ...opencode, stop: () => false });
  assert.deepEqual([late.error?.status, late.error?.retriable], [504, true], late.error?.message);
  assert.match(late.error.message, /timeout after 60000ms/);
  // Stopped here, or seen after a stop of ours: the call itself is still the failure.
  let stops = 0;
  const denied = { type: 'tool', name: 'read', errorType: 'DeniedError' };
  for (const events of [[ran], [reply, denied, ran]]) {
    stops = 0;
    const own = await run(events, { code: -1, killed: true, stderr: '(stopped)' }, { ...opencode, stop: () => ++stops === 1 });
    assert.equal(own.error?.status, 502);
    assert.match(own.error.message, /unexpected tool outcome: executed/);
  }
});

test('6: a CLI that reports an error after a readable reply, and exits 0, has failed', async () => {
  const r = await run([reply, { type: 'error', message: 'the plan ran out' }], { code: 0, killed: false, stderr: '' });
  assert.equal(r.error?.status, 502);
  assert.match(r.error.message, /the plan ran out/);
  assert.deepEqual(r.out, [], 'nothing of the reply went out');
  const refused = await run([reply, { type: 'error', message: 'refused', code: 'tool_denied' }], { code: 0, killed: false, stderr: '' });
  assert.equal(refused.error, null, 'a tool the CLI refused is no failure of its reply');
});

/* ------------------------------------------------------------- findings the code already met */

const parse = async (parser, lines) => {
  const out = [];
  for await (const e of getParser(parser)((async function* () { for (const l of lines) yield JSON.stringify(l); })())) out.push(e);
  return out;
};

test('3, 8, 10: a refused tool beside text is no error, prompt goes before input, a bare total leaves the session\'s counts', async () => {
  const agy = await parse('agy-stream-json', [
    { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'an answer' } },
    { event: 'result', result: { status: 'SUCCESS', response: 'an answer', denied_actions: [{ action: 'command' }] } },
  ]);
  assert.deepEqual(agy.map((e) => e.type), ['delta', 'done']);
  const gemini = await parse('harness-json', [{ response: 'x', stats: { models: { m: { tokens: { prompt: 100, input: 60, cached: 40, candidates: 10 } } } } }]);
  assert.deepEqual(gemini.find((e) => e.type === 'usage').usage, { input: 100, output: 10, cacheRead: 40, cacheWrite: 0 });
  const live = createUsageTracker();
  live.onMessage({ usageMetadata: { promptTokenCount: 10, responseTokenCount: 4 } });
  live.onMessage({ usageMetadata: { totalTokenCount: 14 }, serverContent: { turnComplete: true } });
  live.onMessage({ usageMetadata: { totalTokenCount: 5 }, serverContent: { turnComplete: true } });
  assert.deepEqual(live.finalize(), { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, unsplit: 5 }, 'a turn known only as a total is counted beside the others');
});
