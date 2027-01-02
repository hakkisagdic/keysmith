/** taskClasses: a label (`x-keysmith-tag`) picks the model and the effort of a request, on every face, from one table. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { applyTaskClass, resolveTaskClasses } from '../src/task-class.js';
import { UsageLog } from '../src/usage.js';
import { runCli } from './run-cli.js';

const KEY = 'ks_test_class_00000000000000000000';
const NARROW = 'ks_test_class_narrow_0000000000000';
const messages = [{ role: 'user', content: 'hello' }];
/** The table of docs/adapters.md, on fake sources. */
const taskClasses = {
  classify: { model: 'cheap', effort: 'none' },
  summarize: { model: 'cheap', effort: 'low' },
  translate: { model: 'cheap', effort: 'low' },
  'review-light': { model: 'claude/mid', effort: 'medium' },
  'review-strict': { model: 'claude/big', effort: 'high' },
  code: { model: 'code', effort: 'medium' },
  plan: { model: 'claude/big', effort: 'xhigh' },
  judge: { model: 'claude/mid' },
};
let dir, upstream, gateway, server, base, usageLog, cfg;
const got = [];

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-class-'));
  upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || '{}'); // doctor asks with a GET
    got.push({ url: req.url, body });
    if (body.stream && !req.url.endsWith('/messages')) {
      res.setHeader('content-type', 'text/event-stream');
      return res.end('data: {"id":"c","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/count_tokens')) return res.end('{"input_tokens":7}');
    res.end(JSON.stringify(req.url.endsWith('/messages')
      ? { id: 'm', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } }
      : { id: 'c', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  cfg = {
    auth: { enabled: true, keys: [KEY, { key: NARROW, allow: ['small/*', 'alias:cheap'] }] },
    adapters: {
      small: { kind: 'http', wire: 'openai', baseUrl, apiKey: false, models: ['s', 'c'], modelParams: { c: { reasoning_effort: 'high', top_p: 0.5 } } },
      claude: { kind: 'http', wire: 'anthropic', baseUrl, apiKey: false, models: ['mid', 'big'], modelParams: { mid: { output_config: { format: { type: 'json_schema' } } } } },
    },
    cache: { enabled: true },
    aliases: { cheap: ['small/s'], code: ['small/c'] },
    taskClasses,
  };
  gateway = new Gateway(cfg, { log: () => {} });
  usageLog = new UsageLog(path.join(dir, 'usage.jsonl'));
  server = createServer(gateway, cfg, { usage: usageLog, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await gateway.close();
  await new Promise((r) => server.close(r));
  await new Promise((r) => upstream.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

async function ask(route, tag, body, key = KEY, headers = {}) {
  got.length = 0;
  const res = await fetch(base + route, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(tag ? { 'x-keysmith-tag': tag } : {}), ...headers }, body: JSON.stringify(body) });
  return { status: res.status, taskClass: res.headers.get('x-keysmith-class'), text: await res.text(), sent: got.map((g) => g.body) };
}
const effortOf = (b) => b.reasoning_effort ?? b.output_config?.effort ?? null;

test('every class of the table reaches its model at its effort, whatever model the client named', async () => {
  const models = { cheap: 's', code: 'c', 'claude/mid': 'mid', 'claude/big': 'big' };
  for (const [name, c] of Object.entries(taskClasses)) {
    const r = await ask('/v1/chat/completions', name, { model: 'small/other', messages });
    assert.equal(r.status, 200, `${name}: ${r.text}`);
    assert.equal(r.taskClass, name);
    assert.deepEqual(r.sent.map((b) => [b.model, effortOf(b)]), [[models[c.model], c.effort ?? null]], name);
    const row = usageLog.tail(1)[0];
    assert.equal(row.tag, name);
    assert.deepEqual(row.taskClass, { name, ...(c.effort ? { effort: c.effort } : {}) });
    assert.equal(row.model, c.model);
  }
});

test('the Messages and the Responses face carry the effort in their own spelling; count_tokens takes the model only', async () => {
  const m = await ask('/v1/messages', 'review-strict', { model: 'x', max_tokens: 50, output_config: { format: { type: 'json_schema', schema: {} } }, tools: [{ name: 't', input_schema: { type: 'object' } }], messages });
  assert.equal(m.status, 200, m.text);
  assert.equal(m.sent[0].model, 'big');
  assert.deepEqual(m.sent[0].output_config, { format: { type: 'json_schema', schema: {} }, effort: 'high' });
  const r = await ask('/v1/responses', 'summarize', { model: 'x', input: 'hello' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.sent.map((b) => [b.model, effortOf(b)]), [['s', 'low']]);
  const c = await ask('/v1/messages/count_tokens', 'plan', { model: 'x', messages });
  assert.equal(c.text, '{"input_tokens":7}');
  assert.equal(c.sent[0].model, 'big');
  assert.equal(c.sent[0].output_config, undefined);
});

test('an effort the request chose itself stays', async () => {
  assert.equal(effortOf((await ask('/v1/chat/completions', 'summarize', { model: 'x', reasoning_effort: 'high', messages })).sent[0]), 'high');
  assert.equal(effortOf((await ask('/v1/messages', 'plan', { model: 'x', max_tokens: 5, output_config: { effort: 'low' }, messages })).sent[0]), 'low');
  for (const body of [{ reasoning: { effort: 'high' } }, { google: { thinking_config: { thinking_budget: 0 } } }, { extra_body: { google: { thinking_config: {} } } }]) {
    assert.equal('reasoning_effort' in applyTaskClass(body, 'summarize', cfg, 'openai').body, false, JSON.stringify(body));
  }
  assert.deepEqual(applyTaskClass({ reasoning: { summary: 'auto' } }, 'summarize', cfg, 'responses').body.reasoning, { summary: 'auto', effort: 'low' });
});

test('a thinking budget, or thinking switched off, gets no effort of the class beside it', async () => {
  const tools = [{ type: 'function', function: { name: 't', parameters: { type: 'object', properties: {} } } }];
  for (const own of [{ reasoning: { max_tokens: 2000 } }, { reasoning: { enabled: false } }, { thinking: { type: 'disabled' } }]) {
    const r = await ask('/v1/chat/completions', 'summarize', { model: 'x', messages, tools, ...own });
    assert.equal(r.status, 200, r.text);
    const [[field, value]] = Object.entries(own);
    assert.deepEqual([r.sent[0].model, r.sent[0].reasoning_effort, r.sent[0][field]], ['s', undefined, value]);
    assert.deepEqual(usageLog.tail(1)[0].taskClass, { name: 'summarize' });
  }
  const off = { model: 'x', max_tokens: 5, thinking: { type: 'disabled' }, messages, tools: [{ name: 't', input_schema: { type: 'object' } }] };
  assert.deepEqual((await ask('/v1/messages', 'plan', off)).sent[0].output_config, undefined);
  assert.deepEqual((await ask('/v1/messages', 'review-strict', off)).sent[0].output_config, { effort: 'high' });
});

test('the class wins over modelParams, with tools and without; a request of no class keeps the effort of modelParams', async () => {
  const tools = [{ type: 'function', function: { name: 't', parameters: { type: 'object', properties: {} } } }];
  for (const extra of [{}, { tools }]) {
    const r = await ask('/v1/chat/completions', 'code', { model: 'x', messages, ...extra });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.sent[0].model, r.sent[0].reasoning_effort, r.sent[0].top_p], ['c', 'medium', 0.5]);
  }
  const plain = await ask('/v1/chat/completions', null, { model: 'small/c', reasoning_effort: 'low', messages });
  assert.equal(plain.sent[0].reasoning_effort, 'high', 'as before: keysmith writes the body of a plain completion');
});

test('a streamed agent step with tools (opencode, a header per model): the class\'s model and effort go upstream, tools as they came', async () => {
  const tools = [{ type: 'function', function: { name: 'edit', parameters: { type: 'object', properties: { file: { type: 'string' } } } } }];
  const r = await ask('/v1/chat/completions', 'code', { model: 'code', stream: true, stream_options: { include_usage: true }, tools, tool_choice: 'auto', messages });
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /data: /);
  assert.deepEqual([r.sent[0].model, r.sent[0].reasoning_effort, r.sent[0].stream, r.sent[0].tools], ['c', 'medium', true, tools]);
});

test('no label, a label that is no class, a label that names an object\'s own property: the request as it came', async () => {
  for (const tag of [null, 'nightly', 'constructor', '__proto__', 'not a label']) {
    const r = await ask('/v1/chat/completions', tag, { model: 'small/s', messages });
    assert.equal(r.status, 200);
    assert.equal(r.taskClass, null);
    assert.deepEqual([r.sent[0].model, effortOf(r.sent[0])], ['s', null]);
    assert.equal('taskClass' in usageLog.tail(1)[0], false);
  }
  const body = { model: 'm' };
  assert.equal(applyTaskClass(body, 'code', {}, 'openai').body, body);
});

test('an answer kept from a request without a class is not given to one with it, nor the other way round', async () => {
  for (const [first, second] of [[null, 'summarize'], ['summarize', null]]) {
    const body = { model: 'cheap', temperature: 0, messages: [{ role: 'user', content: `after ${first}` }], reasoning_effort: 'low' };
    assert.equal(effortOf((await ask('/v1/chat/completions', first, body)).sent[0]), first && 'low');
    assert.equal(effortOf((await ask('/v1/chat/completions', second, body)).sent[0] ?? {}), second && 'low');
    assert.deepEqual((await ask('/v1/chat/completions', second, body)).sent, [], 'its own answer is kept');
  }
});

test('a harness id or a backend beside the tag does not change the class\'s model', async () => {
  for (const [route, extra] of [['/v1/chat/completions', { messages }], ['/v1/messages', { max_tokens: 9, messages }], ['/v1/messages/count_tokens', { messages }], ['/v1/responses', { input: 'hello' }]]) {
    for (const [body, headers] of [[{}, { 'x-harness-id': 'small' }], [{ metadata: { harness_id: 'small' } }, {}], [{ backend: 'small' }, {}]]) {
      const r = await ask(route, 'plan', { model: 'any', ...extra, ...body }, KEY, headers);
      assert.equal(r.status, 200, r.text);
      assert.deepEqual([r.taskClass, r.sent[0].model], ['plan', 'big'], `${route} ${JSON.stringify([body, headers])}`);
    }
    // A bare name is the one a backend would be put before.
    if (route.includes('chat')) assert.equal((await ask(route, 'summarize', { model: 'any', ...extra, backend: 'claude' })).sent[0].model, 's');
  }
});

test('an effort on the Messages face takes no other field of output_config out of modelParams', async () => {
  for (const tools of [undefined, [{ name: 'f', input_schema: { type: 'object' } }]]) {
    const r = await ask('/v1/messages', 'review-light', { model: 'any', max_tokens: 9, messages, tools });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.sent[0].output_config, { format: { type: 'json_schema' }, effort: 'medium' });
  }
  const own = await ask('/v1/messages', null, { model: 'claude/mid', max_tokens: 9, messages, output_config: { format: { type: 'mine' } }, tools: [{ name: 'f', input_schema: { type: 'object' } }] });
  assert.deepEqual(own.sent[0].output_config, { format: { type: 'mine' } }, 'the client\'s own field wins');
});

test('a key reaches a class only when its scope reaches the class\'s model', async () => {
  assert.equal((await ask('/v1/chat/completions', 'summarize', { model: 'claude/big', messages }, NARROW)).status, 200);
  const r = await ask('/v1/chat/completions', 'plan', { model: 'small/s', messages }, NARROW);
  assert.equal(r.status, 403);
  assert.deepEqual(r.sent, []);
});

test('an entry that is not what it must be is left out and named', () => {
  const { classes, errors } = resolveTaskClasses({ taskClasses: { ok: { model: ' a ', note: 'n' }, 'two words': { model: 'a' }, list: [], bare: {}, eff: { model: 'a', effort: 'very high' }, typo: { model: 'a', efort: 'low' } } });
  assert.deepEqual([...classes], [['ok', { model: 'a', effort: null }]]);
  assert.equal(errors.length, 5);
  assert.match(errors.join('\n'), /"typo": unknown field "efort"/);
  assert.match(resolveTaskClasses({ taskClasses: [] }).errors[0], /must be an object/);
  assert.deepEqual(resolveTaskClasses({}), { classes: new Map(), errors: [] });
});

test('the CLI: route classes, route explain --tag, doctor', async () => {
  const file = path.join(dir, 'config.json');
  const env = { PATH: process.env.PATH, HOME: dir, KEYSMITH_CONFIG: file, KEYSMITH_DATA: dir };
  const write = (extra) => fs.writeFileSync(file, JSON.stringify({ ...cfg, auth: { enabled: false }, taskClasses: { ...taskClasses, ...extra } }), { mode: 0o600 });
  write({});
  const list = await runCli(['route', 'classes'], { env });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^plan +claude\/big +xhigh$/m);
  assert.deepEqual(JSON.parse((await runCli(['route', 'classes', '--json'], { env })).stdout).classes.code, { model: 'code', effort: 'medium' });
  for (const [name, c] of Object.entries(taskClasses)) {
    const e = await runCli(['route', 'explain', '--tag', name, 'fix', 'the', 'parser'], { env });
    assert.match(e.stdout, new RegExp(`^class: +${name}  \\(model ${c.model}, effort ${c.effort || "the request's, or none"}\\)$`, 'm'), e.stderr);
    assert.match(e.stdout, /^prompt: +"fix the parser"$/m);
    assert.match(e.stdout, new RegExp(`^chosen: +${{ cheap: 'small/s', code: 'small/c' }[c.model] || c.model}$`, 'm'));
  }
  const none = await runCli(['route', 'explain', '--tag', 'nightly', 'x'], { env });
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /no task class "nightly": classify, summarize/);
  write({ lost: { model: 'nowhere/m' }, bad: { model: '' } });
  const doctor = (await runCli(['doctor'], { env })).stdout;
  assert.match(doctor, /config error.*taskClasses "bad": model must name/);
  assert.match(doctor, /task class warning.*taskClasses "lost".*nowhere/);
  assert.doesNotMatch(doctor, /task class note/);

  // A source that answers only who names it: the table is what names it, and that is said.
  const claude = { ...cfg.adapters.claude, explicitOnly: true };
  fs.writeFileSync(file, JSON.stringify({ ...cfg, auth: { enabled: false }, adapters: { ...cfg.adapters, claude }, aliases: { ...cfg.aliases, pool: ['claude/big'] }, aliasPolicy: { pool: { allowExplicitOnly: true } }, taskClasses: { ...taskClasses, pooled: { model: 'pool' } } }), { mode: 0o600 });
  const said = (await runCli(['doctor'], { env })).stdout;
  assert.match(said, /task class note.*taskClasses "plan": claude is explicit-only/);
  assert.doesNotMatch(said, /task class note.*"code"/);
  assert.doesNotMatch(said, /taskClasses "pooled"/, 'its alias opted in');
  assert.match((await runCli(['route', 'explain', '--tag', 'plan', 'x'], { env })).stdout, /^chosen: +claude\/big  \(explicit-only/m);
  assert.match((await runCli(['route', 'explain', '--tag', 'code', 'x'], { env })).stdout, /^chosen: +small\/c$/m);
});

test('a non-local harness id beside a task class tag is not forwarded upstream on chat, messages, or responses', async (t) => {
  const seen = [];
  const uhpUp = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(raw || '{}') });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })}\n\n` +
      `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 2, output_tokens: 1 } } })}\n\n`,
    );
  });
  await new Promise((r) => uhpUp.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { uhpUp.closeAllConnections?.(); uhpUp.close(r); }));
  const uhpCfg = {
    auth: { enabled: false },
    adapters: {
      fed: { kind: 'http', wire: 'uhp', baseUrl: `http://127.0.0.1:${uhpUp.address().port}/v1`, apiKey: false, models: ['m'] },
    },
    taskClasses: { routed: { model: 'fed/m' } },
  };
  const gw = new Gateway(uhpCfg, { log: () => {} });
  const srv = createServer(gw, uhpCfg, { log: () => {} });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(async () => {
    await gw.close();
    await new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); });
  });
  const url = `http://127.0.0.1:${srv.address().port}`;
  const call = async (route, tag, body, headers = {}) => {
    seen.length = 0;
    const res = await fetch(url + route, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(tag ? { 'x-keysmith-tag': tag } : {}), ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text), sent: seen[0] };
  };

  // Baseline without a task class: a non-local harness id IS forwarded upstream to UHP.
  const baseline = await call('/v1/chat/completions', null, { model: 'fed/m', messages }, { 'x-harness-id': 'remote-harness' });
  assert.equal(baseline.status, 200, baseline.text);
  assert.equal(baseline.sent.body.metadata?.harness_id, 'remote-harness');

  // With a task class tag: caller's harness id (header or metadata) is NOT forwarded upstream on chat, messages, or responses.
  for (const [route, baseBody] of [
    ['/v1/chat/completions', { model: 'any', messages }],
    ['/v1/messages', { model: 'any', max_tokens: 9, messages }],
    ['/v1/responses', { model: 'any', input: 'hello' }],
    ['/v1/responses', { model: 'any', input: 'hello', tools: [{ type: 'function', name: 'f', parameters: { type: 'object', properties: {} } }] }],
  ]) {
    for (const [extraBody, extraHeaders] of [
      [{}, { 'x-harness-id': 'remote-harness' }],
      [{ metadata: { harness_id: 'remote-harness' } }, {}],
    ]) {
      const r = await call(route, 'routed', { ...baseBody, ...extraBody }, extraHeaders);
      assert.equal(r.status, 200, `${route}: ${r.text}`);
      assert.equal(r.sent.body.metadata?.harness_id, undefined, `${route} ${JSON.stringify([extraBody, extraHeaders])} must not forward harness_id`);
    }
  }

  // Responses with previous_response_id carrying a stored harnessId: a follow-up with a task class still drops it.
  const first = await call('/v1/responses', null, { model: 'fed/m', input: 'turn 1' }, { 'x-harness-id': 'remote-harness' });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.sent.body.metadata?.harness_id, 'remote-harness');
  const follow = await call('/v1/responses', 'routed', { model: 'any', previous_response_id: first.json.id, input: 'turn 2' });
  assert.equal(follow.status, 200, follow.text);
  assert.equal(follow.sent.body.metadata?.harness_id, undefined, 'previous_response_id harnessId must not leak upstream under a task class');
});
