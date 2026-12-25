/**
 * Ollama answers a prompt longer than the model's context with a 200, having dropped a part of it
 * (FAB-4896): a request that does not fit is refused before it is sent, an answer to a cut prompt is
 * an error, and a model is loaded only when the owner's check allows it. Against a fake Ollama.
 */
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { resolveBreakerConfig } from '../src/circuit-breaker.js';
import { Gateway } from '../src/gateway.js';
import { HttpAdapter } from '../src/http-adapter.js';
import { OllamaContext, checkModelCheck, contextOf, digitsPerToken, estimateTokens, isOllama, looksCut, requestSize } from '../src/ollama-context.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { waitFor } from './wait-for.js';

const LIMIT = 4096;
const HALF = 4 + (LIMIT - 4) / 2; // what Ollama leaves of a prompt it cut
const TR = 'Davacı vekili dilekçesinde müvekkilinin haksız olarak işten çıkarıldığını, alacaklarının ödenmediğini belirtmiştir. ';
const LONG = TR.repeat(200); // about 9,000 tokens
const NEAR = TR.repeat(66); // about 85% of the limit on the safe side
const tools = [{ type: 'function', function: { name: 'look', description: 'look', parameters: { type: 'object', properties: {} } } }];

let dir, ollama, server, base, usageFile, gateway;
let state; // what the fake Ollama says
const asked = [];

const user = (content) => [{ role: 'user', content }];
const rows = () => (fs.existsSync(usageFile) ? fs.readFileSync(usageFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const chats = (id) => asked.filter((x) => x === `${id} /v1/chat/completions`).length;

/** An executable that answers like the owner's check: `body` is shell, `$1` the model. */
function script(name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\necho "$@" >> "${file}.asked"\n${body}\n`, { mode: 0o755 });
  return { argv: [file], asked: () => (fs.existsSync(`${file}.asked`) ? fs.readFileSync(`${file}.asked`, 'utf8').trim().split('\n') : []) };
}

/** A model as `/api/ps` lists it. */
const loadedWith = (context_length) => [{ name: 'm:latest', context_length }];

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ollama-'));
  usageFile = path.join(dir, 'usage.jsonl');
  ollama = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const [, id, ...rest] = req.url.split('/');
      const route = `/${rest.join('/')}`;
      asked.push(`${id} ${route}`);
      const json = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (route === '/api/show') return state.show ? json(200, state.show) : json(404, { error: 'model not found' });
      if (route === '/api/ps') return json(200, { models: state.loaded });
      const usage = { prompt_tokens: state.promptTokens, completion_tokens: 3, total_tokens: state.promptTokens + 3 };
      if (!JSON.parse(raw).stream) return json(200, { id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: state.answer }, finish_reason: 'stop' }], usage });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (extra) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', ...extra })}\n\n`;
      const all = chunk({ choices: [{ index: 0, delta: { content: state.answer }, finish_reason: null }] }) + chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + chunk({ choices: [], usage }) + 'data: [DONE]\n\n';
      // Cut in the middle of an event: the relay must put it together again.
      res.write(all.slice(0, -60));
      setImmediate(() => res.end(all.slice(-60)));
    });
  });
  await new Promise((r) => ollama.listen(0, '127.0.0.1', r));
  const at = (id) => ({ kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${ollama.address().port}/${id}/v1`, apiKey: false });
  const cfg = {
    auth: { enabled: false },
    structuredOutput: { mode: 'heal' },
    adapters: { ollama: at('ollama'), other: at('other') },
    aliases: { pair: ['ollama/m', 'other/m'] },
    virtualModels: { 'auto/x': { classifier: 'other/m', tiers: { simple: ['ollama/m', 'other/m'], medium: ['ollama/m', 'other/m'], complex: ['ollama/m', 'other/m'] } } },
  };
  const usage = new UsageLog(usageFile);
  gateway = new Gateway(cfg, { log: () => {}, usage });
  server = createServer(gateway, cfg, { usage, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const s of [server, ollama]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  asked.length = 0;
  state = { show: { parameters: `num_ctx                        ${LIMIT}\nstop "<|im_end|>"`, model_info: { 'general.architecture': 'qwen35', 'qwen35.context_length': 262144 } }, loaded: [], promptTokens: 12, answer: 'ANSWER' };
  gateway.adapters.get('ollama').ollama.contexts.clear();
});

async function chat(body, route = '/v1/chat/completions') {
  const before = rows().length;
  const res = await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'ollama/m', ...body }) });
  const text = await res.text();
  await waitFor(() => rows().length > before, { message: 'a usage row' });
  return { status: res.status, text, row: rows().at(-1) };
}

for (const [face, extra] of [['plain', {}], ['with tools', { tools }]]) {
  for (const stream of [false, true]) {
    const name = `${face}, ${stream ? 'streamed' : 'whole'}`;

    test(`K1 ${name}: a request over the model's context is a 400 and Ollama never sees it`, async () => {
      const r = await chat({ messages: user(LONG), stream, ...extra });
      assert.equal(r.status, 400, r.text);
      const { error } = JSON.parse(r.text);
      assert.equal(error.code, 'context_length_exceeded');
      assert.match(error.message, /context of 4096 tokens, and this request needs about \d{4,}/);
      assert.ok(!error.message.includes('Davacı'), 'the request is not quoted');
      assert.equal(chats('ollama'), 0);
    });

    test(`K1 ${name}: a request under it is answered as before`, async () => {
      const r = await chat({ messages: user('merhaba'), max_tokens: 50, stream, ...extra });
      assert.equal(r.status, 200, r.text);
      assert.match(r.text, /ANSWER/);
      if (stream) assert.match(r.text, /data: \[DONE\]\n\n$/);
      assert.doesNotMatch(r.text, /"error"/);
      assert.equal(chats('ollama'), 1);
      assert.equal(r.row.status, 'ok');
    });

    test(`K2 ${name}: an answer to a prompt Ollama cut is no success`, async () => {
      state.show = null; // its context is not known, so the request goes out
      state.promptTokens = 1538;
      const r = await chat({ messages: user(LONG), stream, ...extra });
      assert.match(r.text, /read only 1538 tokens of a longer prompt/);
      if (!stream) assert.deepEqual([r.status, JSON.parse(r.text).error.code], [400, 'context_length_exceeded']);
      assert.equal(r.row.usage?.input, 1538, 'what it did read is counted');
      assert.equal(r.row.status, 'error');
      assert.equal(chats('ollama'), 1);
    });

    test(`K2 ${name}: near the limit, the half window a cut leaves is no success either`, async () => {
      state.promptTokens = HALF;
      const r = await chat({ messages: user(NEAR), stream, ...extra });
      assert.match(r.text, new RegExp(`read only ${HALF} tokens`));
      assert.equal(r.row.status, 'error');
    });
  }
}

test('K2: prompts Ollama cut do not stop it for everyone, whichever way they came', async () => {
  const { breakers } = gateway;
  const off = breakers.config;
  breakers.configure(resolveBreakerConfig({ enabled: true, failureThreshold: 100, stopAfter: 2 }));
  try {
    state.show = null;
    state.promptTokens = 1538;
    for (const extra of [{ tools, stream: true }, { tools }, { stream: true }, { response_format: { type: 'json_object' } }]) {
      for (let i = 0; i < 3; i++) assert.match((await chat({ messages: user(LONG), ...extra })).text, /read only 1538 tokens of a longer prompt/);
    }
    assert.equal(chats('ollama'), 12);
    assert.deepEqual(breakers.snapshot().filter((x) => x.consecutiveFailures), []);
  } finally {
    breakers.reset();
    breakers.configure(off);
  }
});

test('K1: max_tokens is no part of the prompt: a short request with a high cap is answered here', async () => {
  for (const extra of [{}, { tools }]) {
    for (const model of ['ollama/m', 'pair']) {
      asked.length = 0;
      const r = await chat({ model, messages: user('merhaba'), max_tokens: LIMIT, ...extra });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual([chats('ollama'), chats('other')], [1, 0], 'no other source is asked');
    }
  }
  const r = await chat({ messages: user('merhaba'), max_tokens: LIMIT * 2 }, '/v1/messages');
  assert.equal(r.status, 200, r.text);
});

test('K1: a context that cannot be read again is still the one known', async () => {
  await chat({ messages: user('a') });
  state.show = null;
  for (let i = 0; i < 2; i++) {
    const r = await chat({ messages: user(LONG) });
    assert.equal(r.status, 400, r.text);
    assert.match(r.text, /context of 4096 tokens/);
  }
  assert.equal(chats('ollama'), 1);
});

test('K1: thinking in earlier answers and digits a tokenizer takes in threes do not refuse a request', async () => {
  state.promptTokens = 1000;
  const think = [...user('a'), { role: 'assistant', content: `<think>${LONG}</think>b`, reasoning_content: LONG }, ...user('c')];
  assert.equal((await chat({ messages: think, tools })).status, 200);
  const numbers = { messages: user('1234567890\n'.repeat(500)) }; // about 5,000 tokens for Qwen, 2,250 for Llama 3
  assert.equal((await chat(numbers)).status, 400);
  state.show.model_info['tokenizer.ggml.pre'] = 'llama-bpe';
  assert.equal((await chat(numbers)).status, 200, 'read again before the refusal');
});

test('K1: the next leg of an alias or a virtual model answers what this one cannot hold', async () => {
  for (const model of ['pair', 'auto/x']) {
    for (const extra of [{}, { tools }]) {
      state.promptTokens = 9000;
      const r = await chat({ model, messages: user(LONG), ...extra });
      assert.equal(r.status, 200, `${model}: ${r.text}`);
      assert.match(r.text, /ANSWER/);
    }
  }
  assert.equal(chats('ollama'), 0);
  assert.equal(gateway.breakers.snapshot?.().ollama?.failures || 0, 0);
});

test('K2: a cut answer nobody has seen yet sends a virtual model to its next leg', async () => {
  state.show = null;
  state.promptTokens = 1538;
  state.answer = '{"ok":true}';
  const r = await chat({ model: 'auto/x', messages: user(LONG), response_format: { type: 'json_object' } });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([chats('ollama'), JSON.parse(r.text).choices[0].message.content], [1, '{"ok":true}']);
  const alone = await chat({ messages: user(LONG), response_format: { type: 'json_object' } });
  assert.deepEqual([alone.status, JSON.parse(alone.text).error.code], [400, 'context_length_exceeded']);
});

test('K1: a refusal reads the context again first, so a model made longer is not refused for ten minutes', async () => {
  await chat({ messages: user('a') });
  state.show = { parameters: `num_ctx ${LIMIT * 8}` };
  state.promptTokens = 9000;
  const r = await chat({ messages: user(LONG) });
  assert.equal(r.status, 200, r.text);
  assert.equal(asked.filter((x) => x.endsWith('/api/show')).length, 2);
});

test('K4: a source that is not Ollama is sent the same request, and asked nothing else', async () => {
  state.promptTokens = 1538;
  const r = await chat({ model: 'other/m', messages: user(LONG) });
  assert.equal(r.status, 200);
  assert.deepEqual(asked, ['other /v1/chat/completions']);
});

test('the context is read once and kept', async () => {
  await chat({ messages: user('a') });
  await chat({ messages: user('b') });
  assert.equal(asked.filter((x) => x.endsWith('/api/show')).length, 1);
});

/** The guard alone, with its check's times short. */
const guard = (modelCheck, more = {}) => new OllamaContext('ollama', { root: `http://127.0.0.1:${ollama.address().port}/guard`, modelCheck, checkRetryMs: 5, ...more });
const small = { messages: user('merhaba') };

test('K3: a check that says no is a 503 with its reason, and a yes lets the request through', async () => {
  const no = script('no', 'echo "qwen: swap would grow"; exit 1');
  await assert.rejects(guard(no.argv).admit('m', small), (e) => e.status === 503 && /cannot load it now: qwen: swap would grow/.test(e.message));
  assert.deepEqual(no.asked(), ['m'], 'asked once, the model as its last argument');
  const yes = script('yes', 'exit 0');
  const g = guard([...yes.argv, 'model-check']);
  assert.ok(await g.admit('m', small));
  assert.ok(await g.admit('m', small));
  assert.deepEqual(yes.asked(), ['model-check m'], 'a yes holds while the model loads');
});

test('K3: not measurable is asked once more, then a 503', async () => {
  const never = script('never', 'echo "Ollama did not answer"; exit 3');
  await assert.rejects(guard(never.argv).admit('m', small), (e) => e.status === 503 && /Ollama did not answer/.test(e.message));
  assert.equal(never.asked().length, 2);
  const second = script('second', '[ -e "$0.once" ] && exit 0; touch "$0.once"; exit 3');
  assert.ok(await guard(second.argv).admit('m', small));
  const slow = script('slow', 'sleep 30');
  await assert.rejects(guard(slow.argv, { checkTimeoutMs: 100 }).admit('m', small), (e) => e.status === 503 && /no answer in 0.1 s/.test(e.message));
});

test('K3: no check, a check that is not there, or a model already loaded: as before', async () => {
  assert.ok(await guard(null).admit('m', small));
  assert.ok(await guard([path.join(dir, 'missing')]).admit('m', small));
  const no = script('no-loaded', 'exit 1');
  state.loaded = loadedWith(LIMIT);
  assert.ok(await guard(no.argv).admit('m', small));
  assert.deepEqual(no.asked(), []);
  state.loaded = loadedWith(2048); // loaded shorter: Ollama loads it again
  await assert.rejects(guard(no.argv).admit('m', small), { status: 503 });
});

test('K3: requests that wait for the same model share one check, and a client that left stops waiting', async () => {
  const once = script('once', 'sleep 0.3; exit 0');
  const g = guard(once.argv);
  const gone = new AbortController();
  const left = g.admit('m', small, { signal: gone.signal });
  const all = Promise.all([g.admit('m', small), g.admit('m', small)]);
  setTimeout(() => gone.abort(new Error('client disconnected')), 50);
  await assert.rejects(left, /client disconnected/);
  await all;
  assert.equal(once.asked().length, 1);
});

test('a refusal made here is no failure of the source, and costs nothing', async () => {
  await assert.rejects(guard(null).admit('m', { messages: user(LONG) }), (e) => e.notAsked && e.localFailure && e.code === 'context_length_exceeded');
});

test('contextOf reads num_ctx, never over what the model has', () => {
  assert.equal(contextOf({ parameters: 'stop "a"\nnum_ctx   24576' }), 24576);
  assert.equal(contextOf({ parameters: 'num_ctx 99999', model_info: { 'general.architecture': 'g', 'g.context_length': 8192 } }), 8192);
  for (const none of [null, {}, { parameters: 'num_ctx_x 5' }, { parameters: '' }]) assert.equal(contextOf(none), null);
});

const law = 'Davacı vekili dava dilekçesinde özetle; müvekkilinin davalı işyerinde çalıştığını, iş sözleşmesinin haksız olarak feshedildiğini, kıdem ve ihbar tazminatları ile ödenmeyen fazla çalışma ücretlerinin tahsilini talep etmiştir. Mahkemece yapılan yargılama sonucunda bilirkişi raporuna itibar edilerek davanın kısmen kabulüne karar verilmiştir. ';

test('estimateTokens: between nine tenths and one and a half times the real count', () => {
  const samples = [
    // [text, its tokens with cl100k_base, a digit counted as one]
    [law, 132],
    [law.toLocaleUpperCase('tr'), 212],
    ['Ollama answers a prompt longer than the context of the model with a success, and says so only in its own log. '.repeat(5), 131],
    [JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ id: i, name: `item ${i}`, ok: true }))), 782],
    [Buffer.from(law).toString('base64'), 336],
    [Buffer.from(law).toString('hex'), 734],
    ['1234567890'.repeat(10), 100],
    ['重要な情報は必ず冒頭に置いてください。'.repeat(5), 95],
    ['Истец обратился в суд с иском о взыскании задолженности. '.repeat(5), 136],
    [`${'─'.repeat(80)}\n`.repeat(20), 220],
    ['a b c d e f g h '.repeat(20), 161],
    ['    if (ready) {\n      return next(value);\n    }\n'.repeat(20), 260],
  ];
  for (const [text, real] of samples) {
    const share = estimateTokens(text) / real;
    assert.ok(share >= 0.9 && share <= 1.5, `${share.toFixed(2)} for ${text.slice(0, 40)}`);
  }
});

test('requestSize: tools count, an image is no text, and thinking is not sure to be read', () => {
  const at = (content, more) => requestSize({ messages: user(content), ...more }).needs;
  assert.ok(at('a', { tools }) > at('a') + 5);
  const image = at([{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${'A'.repeat(100_000)}` } }]);
  assert.ok(image > 256 && image < 300, String(image));
  const said = (content) => requestSize({ messages: [{ role: 'assistant', content }] });
  assert.deepEqual([said(`<think>${LONG}</think>merhaba`).text, said(`<think>${LONG}</think>merhaba`).atLeast], [said('merhaba').text, said('merhaba').atLeast]);
  assert.equal(said(`<think>${LONG}</think>merhaba`).needs, said('merhaba').needs);
  assert.ok(said(`<think>${LONG}</think>merhaba`).most > said(LONG).needs - 100);
});

test('digitsPerToken: one, unless the tokenizer is known to take three', () => {
  const of = (pre) => digitsPerToken({ model_info: { 'tokenizer.ggml.pre': pre } });
  assert.deepEqual([of('llama-bpe'), of('gpt-4o'), of('qwen2'), of(undefined), digitsPerToken(null)], [3, 3, 1, 1, 1]);
  assert.deepEqual([estimateTokens('1234567890', 3), estimateTokens('1234567890')], [4, 10]);
});

test('looksCut: an ordinary count is never one', () => {
  const size = requestSize({ messages: user(NEAR) });
  for (const n of [HALF - 40, HALF + 40, 3000, size.needs]) assert.equal(looksCut(n, size, LIMIT), false, String(n));
  assert.equal(looksCut(HALF, size, LIMIT), true);
  assert.equal(looksCut(HALF, requestSize(small), LIMIT), false, 'far from the limit');
  const long = requestSize({ messages: user(LONG) });
  for (const n of [0, undefined, NaN]) assert.equal(looksCut(n, long), false);
  assert.deepEqual([looksCut(1538, long, 3072), looksCut(1538, long, 32768)], [true, false], 'a text that fits was not cut, however few tokens it is');
});

test('K2: the context the model is loaded with decides, and rows of dashes are few tokens', async () => {
  state.show = null;
  const g = guard(null);
  const cut = async (content, tokens) => Boolean(await g.cut('m', await g.admit('m', { messages: user(content) }), { input: tokens }));
  const middle = TR.repeat(100);
  state.loaded = loadedWith(3072);
  assert.equal(await cut(middle, 1538), true);
  state.loaded = loadedWith(32768);
  assert.equal(await cut(middle, 1538), false);
  state.loaded = [];
  assert.equal(await cut(middle, 1300), true, 'not known: fewer than any tokenizer finds');
  assert.equal(await cut(`${'-'.repeat(120)}\n`.repeat(300), 1200), false);
});

test('K3: a check cannot hold a request for longer than its source may take', async () => {
  const slow = script('holds', 'sleep 1; exit 0');
  const t0 = Date.now();
  await assert.rejects(guard(slow.argv).admit('m', small, { waitMs: 100 }), (e) => e.status === 503 && e.localFailure && /did not end in 0.1 s/.test(e.message));
  assert.ok(Date.now() - t0 < 900);
});

test('K3: at its time limit the check ends with what it started, and its reason is not lost', async () => {
  const pidFile = path.join(dir, 'child.pid');
  const parent = script('parent', `sleep 30 & echo $! > "${pidFile}"; wait`);
  await assert.rejects(guard(parent.argv, { checkTimeoutMs: 300 }).admit('m', small), { status: 503 });
  const alive = () => {
    try {
      process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0);
      return !/^\S+ \(.*\) Z/.test(fs.existsSync('/proc/self/stat') ? fs.readFileSync(`/proc/${fs.readFileSync(pidFile, 'utf8').trim()}/stat`, 'utf8') : '');
    } catch {
      return false;
    }
  };
  await waitFor(() => !alive(), { message: 'the child of the check to end' });
  const leaves = script('leaves', 'sleep 5 & echo "swap would grow"; exit 1');
  const t0 = Date.now();
  await assert.rejects(guard(leaves.argv).admit('m', small), /swap would grow/);
  assert.ok(Date.now() - t0 < 4000, 'a process it left behind does not hold the request');
});

test('K3: a check that could not be started is a 503 here, never a crash or a failure of the source', async () => {
  // An argument longer than the system takes: spawn fails for a reason other than a missing command.
  await assert.rejects(guard(['/bin/sh', '-c', 'exit 0', 'x'.repeat(4_000_000)]).admit('m', small), (e) => e.status === 503 && e.localFailure);
  const never = script('never-asked', 'exit 1');
  assert.equal(await guard(never.argv).admit('m'.repeat(300), small), null, 'no model has such a name');
  assert.deepEqual(never.asked(), []);
});

test('which sources are Ollama, and what modelCheck may be', () => {
  const at = (baseUrl) => ({ baseUrl });
  assert.ok(isOllama('ollama', at('http://10.0.0.5:9999/v1')) && isOllama('ollama-local') && isOllama('box', at('http://127.0.0.1:11434/v1')) && isOllama('box', { ollama: true }));
  assert.ok(!isOllama('ollaya', at('http://127.0.0.1:11435')) && !isOllama('ollama', { ollama: false }) && !isOllama('x', at('https://api.example.com:11434/v1')) && !isOllama('x'));
  assert.deepEqual(checkModelCheck('x', ['a', 'b']), ['a', 'b']);
  for (const bad of [[], [''], {}, 5, [1]]) assert.throws(() => checkModelCheck('x', bad), /modelCheck must be a command/);
  assert.throws(() => new HttpAdapter('groq', { baseUrl: 'https://api.example.com/v1', modelCheck: ['a'] }), /not Ollama/);
});

test('K2: a cut that shows only after text went out names its code in the error frame of every face', async (t) => {
  const code = 'context_length_exceeded';
  const frames = (text) => text.split('\n').filter((l) => l.startsWith('data: {')).map((l) => JSON.parse(l.slice(6)));
  const input = LONG;
  const faces = {
    chat: ['/v1/chat/completions', { messages: user(input) }, (f) => [f.error?.code]],
    messages: ['/v1/messages', { messages: user(input), max_tokens: 9 }, (f) => [f.type === 'error' && f.error.code]],
    responses: ['/v1/responses', { input, store: false }, (f) => [f.type === 'error' && f.code, f.type === 'response.failed' && f.response.error.code]],
    'responses with tools': ['/v1/responses', { input, store: false, tools: [{ type: 'function', name: 'look', parameters: { type: 'object', properties: {} } }] }, (f) => [f.type === 'error' && f.code, f.type === 'response.failed' && f.response.error.code]],
  };
  for (const [face, [route, body, codes]] of Object.entries(faces)) {
    state.show = null;
    state.promptTokens = 1538;
    gateway.adapters.get('ollama').ollama.contexts.clear();
    // No HTTP source on this wire takes a Responses request's tools: the engine's events are given.
    const engine = body.tools && t.mock.method(gateway, 'complete', async function* () {
      yield { type: 'delta', text: 'ANSWER' };
      yield { type: 'error', message: 'read only 1538 tokens', code };
    });
    const r = await chat({ stream: true, ...body }, route);
    engine?.mock.restore();
    assert.match(r.text, /read only 1538 tokens/, face);
    assert.deepEqual(frames(r.text).flatMap(codes).filter(Boolean), face.startsWith('responses') ? [code, code] : [code], face);
    assert.match(r.text, /ANSWER/, `${face}: the text went out before`);
  }
});
