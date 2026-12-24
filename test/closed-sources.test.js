/**
 * The shutoff file (src/closed-sources.js, FAB-5751): a source or a route named in it is refused on
 * every path whatever the config says, and one that is broken refuses every source that can spend
 * money. The upstreams are real HTTP servers, so "never asked" is counted at their sockets; the
 * config, the shutoff file and the data directory are temporary, and so is HOME for the CLI.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway, canSpend, checkLocalOnlyLeg } from '../src/gateway.js';
import { sourceCostBasis, sourceFacts } from '../src/mcp-write.js';
import { submit } from '../src/batch.js';
import { ClosedSources, closeSource, openSource } from '../src/closed-sources.js';
import { parseKeys } from '../src/keys.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { runCli } from './run-cli.js';
import { waitFor } from './wait-for.js';

delete process.env.KEYSMITH_CLOSED_SOURCES;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const USER = [{ role: 'user', content: 'hello' }];
const TOOL = { type: 'object', properties: {} };

async function listen(t, server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (server.closeAllConnections(), server.close(r))));
  return `http://127.0.0.1:${server.address().port}`;
}

/** Every wire keysmith speaks to, answering with `name`; `hits` holds the path of each request that came. */
async function upstream(t, name) {
  const hits = [];
  const live = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    hits.push(req.url);
    const body = raw ? JSON.parse(raw) : {};
    const json = (v) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url.endsWith('/models')) return json({ data: [{ id: 'm' }] });
    if (req.url.endsWith('/count_tokens')) return json({ input_tokens: 3 });
    if (req.url.endsWith('/batches')) return json({ id: 'b1', processing_status: 'in_progress', request_counts: { processing: 1 } });
    if (req.url.endsWith('/embeddings')) return json({ data: [{ embedding: [1] }], usage: { prompt_tokens: 1 } });
    if (req.url.endsWith('/decisions')) return json({ by: name });
    if (req.url.endsWith('/messages')) {
      if (!body.stream) return json({ id: 'm1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: name }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const evt = (type, v) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...v })}\n\n`);
      evt('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'm', content: [], usage: { input_tokens: 1, output_tokens: 0 } } });
      evt('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      evt('content_block_delta', { index: 0, delta: { type: 'text_delta', text: name } });
      evt('content_block_stop', { index: 0 });
      evt('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
      evt('message_stop', {});
      return res.end();
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      return res.end(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { content: name }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    }
    return json({ id: 'c', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: name }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  server.on('upgrade', (req, socket) => {
    hits.push(req.url);
    live.push(socket.resume());
    socket.on('end', () => socket.destroy());
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + WS_GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  return { hits, live, url: await listen(t, server) };
}

/**
 * A running gateway: `paid` and `spare` (openai wire, a key), `claude` (anthropic wire, a key),
 * `local` (a keyless loopback server), `cli` (a CLI), `judge` (a decision runtime with a key).
 */
async function setup(t, { extra = () => ({}) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-closed-'));
  const data = process.env.KEYSMITH_DATA;
  process.env.KEYSMITH_DATA = path.join(dir, 'data');
  t.after(() => {
    if (data === undefined) delete process.env.KEYSMITH_DATA;
    else process.env.KEYSMITH_DATA = data;
    return fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {});
  });
  const up = {};
  for (const n of ['paid', 'spare', 'claude', 'local', 'judge']) up[n] = await upstream(t, n);
  const http_ = (n, more) => ({ kind: 'http', wire: 'openai', baseUrl: `${up[n].url}/v1`, models: ['m'], ...more });
  const bin = path.join(dir, 'fake-cli');
  fs.writeFileSync(bin, '#!/bin/sh\necho cli\n', { mode: 0o700 });
  const doc = {
    auth: { enabled: false },
    adapters: {
      paid: http_('paid', { apiKey: 'test-key-paid', costBasis: 'subscription' }),
      spare: http_('spare', { apiKey: 'test-key-spare' }),
      claude: http_('claude', { wire: 'anthropic', apiKey: 'test-key-claude' }),
      local: http_('local', { apiKey: false }),
      cli: { kind: 'cli', bin, args: ['{prompt}'], parser: 'raw', cwd: dir, models: ['m'] },
      judge: { kind: 'decision', baseUrl: up.judge.url, apiKey: 'test-key-judge', models: ['j'] },
    },
    aliases: { chain: ['paid/m', 'spare/m'], only: ['paid/m'], homely: ['local/m'] },
    pricing: { 'claude/m': { input: 1, output: 1 } },
    batch: { enabled: true },
    ...extra(up),
  };
  const config = path.join(dir, 'config.json');
  const file = path.join(dir, 'closed-sources.json');
  fs.writeFileSync(config, JSON.stringify(doc));
  const cfg = { ...structuredClone(doc), _path: config };
  const logs = [];
  const log = (m) => logs.push(m);
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { pricing: cfg.pricing });
  const gateway = new Gateway(cfg, { log, usage });
  const base = await listen(t, createServer(gateway, cfg, { log, usage }));
  const post = async (route, body) => {
    const res = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  const chat = (model, more = {}) => post('/v1/chat/completions', { model, messages: USER, ...more });
  const get = async (route) => (await fetch(`${base}${route}`, { signal: AbortSignal.timeout(10_000) })).text();
  const write = (text) => fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify({ closed: Object.fromEntries(text.map((n) => [n, {}])) }));
  return { dir, up, cfg, config, file, gateway, logs, base, post, chat, get, write };
}

/** One refusal's shape: the name, a 403 no client retries, and nothing about where the file is. */
function assertClosed(r, name, dir) {
  assert.equal(r.status, 403, r.text);
  assert.match(r.text, new RegExp(`\\\\"${name}\\\\" is closed`));
  assert.equal(r.headers.get('retry-after'), null);
  assert.ok(!r.text.includes(dir) && !r.text.includes('closed-sources.json'), r.text);
}

const PATHS = [
  ['chat', '/v1/chat/completions', { messages: USER }],
  ['chat, streamed', '/v1/chat/completions', { messages: USER, stream: true }],
  ['chat with tools (relay)', '/v1/chat/completions', { messages: USER, tools: [{ type: 'function', function: { name: 'f', parameters: TOOL } }] }],
  ['chat with tools, streamed', '/v1/chat/completions', { messages: USER, stream: true, tools: [{ type: 'function', function: { name: 'f', parameters: TOOL } }] }],
  ['chat with tool history', '/v1/chat/completions', { messages: [...USER, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'c1', content: 'x' }] }],
  ['messages', '/v1/messages', { messages: USER, max_tokens: 9 }],
  ['messages, streamed', '/v1/messages', { messages: USER, max_tokens: 9, stream: true }],
  ['messages with tools', '/v1/messages', { messages: USER, max_tokens: 9, tools: [{ name: 'f', input_schema: TOOL }] }, 'claude'],
  ['count_tokens', '/v1/messages/count_tokens', { messages: USER }, 'claude'],
  ['responses', '/v1/responses', { input: 'hello' }],
  ['responses, streamed', '/v1/responses', { input: 'hello', stream: true }],
  ['embeddings', '/v1/embeddings', { input: 'hello' }],
];

test('no shutoff file: every path reaches its source', async (t) => {
  const { up, post, chat } = await setup(t);
  for (const [label, route, body, source = 'paid'] of PATHS) {
    const before = up[source].hits.length;
    const r = await post(route, { model: `${source}/m`, ...body });
    assert.equal(r.status, 200, `${label}: ${r.text}`);
    assert.equal(up[source].hits.length, before + 1, label);
  }
  assert.equal((await post('/v1/decisions', { model: 'j', questions: [] })).status, 200);
  assert.match((await chat('cli/m')).text, /cli/);
  assert.match((await chat('chain')).text, /paid/);
});

test('a source in the file is refused on every path, with 0 requests to it', async (t) => {
  const { up, post, get, write, dir, gateway } = await setup(t);
  write(['paid', 'claude', 'judge']);
  for (const [label, route, body, source = 'paid'] of PATHS) {
    const r = await post(route, { model: `${source}/m`, ...body });
    assert.equal(r.status, 403, `${label}: ${r.text}`);
    assertClosed(r, source, dir);
  }
  assertClosed(await post('/v1/chat/completions', { model: 'only', messages: USER }), 'paid', dir);
  assertClosed(await post('/v1/decisions', { model: 'j', questions: [] }), 'judge', dir);
  // Listing models asks the providers for their lists: a closed one is not asked.
  await get('/v1/models?refresh');
  assert.deepEqual([...up.paid.hits, ...up.claude.hits, ...up.judge.hits], []);
  assert.throws(() => gateway.reserveSpend(gateway.adapters.get('paid'), 'm'), /is closed/, 'the last check before a source is asked');
  const routes = JSON.parse(await get('/v1/keysmith/routes'));
  assert.deepEqual(routes.closed, { problem: null, adapters: ['paid', 'claude', 'judge'], routes: [] });
  assert.match(await get('/status'), /paid<\/b>.*?<span class="pill">closed<\/span>/);
});

test('a scoped key sees only the closed names of its own scope, and not what is wrong with the file', async (t) => {
  const mint = () => `ks_${crypto.randomBytes(24).toString('base64url')}`;
  const [full, scoped] = [mint(), mint()];
  const keys = [full, { key: scoped, allow: ['spare', 'alias:homely'] }];
  const { gateway, write, base } = await setup(t, { extra: () => ({ auth: { enabled: true, keys } }) });
  const { scope } = parseKeys(keys).entries.find((e) => e.key === scoped);
  const status = async (key) => (await fetch(`${base}/status`, { headers: { authorization: `Bearer ${key}` } })).text();

  write(['paid', 'spare', 'chain', 'homely']);
  assert.deepEqual(gateway.closedNow(), { problem: null, adapters: ['paid', 'spare'], routes: ['chain', 'homely'] });
  assert.deepEqual(gateway.closedNow(scope), { problem: null, adapters: ['spare'], routes: ['homely'] });
  assert.match(await status(scoped), /spare<\/b>.*?<span class="pill">closed<\/span>/);
  write(['paid', 'chain']);
  assert.equal(gateway.closedNow(scope), null);

  write('{');
  assert.deepEqual(gateway.closedNow(scope).adapters, ['spare']);
  assert.match(await status(full), /shutoff file: it is not valid JSON/);
  assert.doesNotMatch(await status(scoped), /shutoff file/);
});

test('a source disabled in the config is refused for embeddings too, like the other paths', async (t) => {
  const { up, gateway, post } = await setup(t);
  gateway.adapters.get('paid').disabled = true;
  const r = await post('/v1/embeddings', { model: 'paid/m', input: 'hello' });
  assert.equal(r.status, 503, r.text);
  assert.match(r.text, /is disabled/);
  assert.equal(up.paid.hits.length, 0);
});

test('a closed leg is passed by and the next one answers, plain, streamed and with tools', async (t) => {
  const { up, chat, write } = await setup(t);
  write(['paid']);
  for (const more of [{}, { stream: true }, { tools: [{ type: 'function', function: { name: 'f', parameters: TOOL } }] }]) {
    const r = await chat('chain', more);
    assert.equal(r.status, 200, r.text);
    assert.match(r.text, /spare/);
  }
  assert.equal(up.paid.hits.length, 0);
  assert.equal(up.spare.hits.length, 3);
});

test('an alias in the file is refused by its name; its sources still answer when named', async (t) => {
  const { up, chat, post, write, dir } = await setup(t);
  write(['chain']);
  assertClosed(await chat('chain'), 'chain', dir);
  assertClosed(await chat('chain', { stream: true }), 'chain', dir);
  assertClosed(await post('/v1/messages', { model: 'chain', messages: USER, max_tokens: 9 }), 'chain', dir);
  assert.equal(up.paid.hits.length + up.spare.hits.length, 0);
  assert.equal((await chat('paid/m')).status, 200);
});

test('a closed virtual model asks nobody, a closed classifier is not asked, a closed tier leg is passed by', async (t) => {
  const { up, chat, post, write, dir } = await setup(t, {
    extra: () => ({ virtualModels: { 'auto/x': { classifier: 'claude/m', tiers: { simple: ['paid/m'], medium: ['paid/m', 'spare/m'], complex: ['spare/m'] } } } }),
  });
  write(['auto/x']);
  assertClosed(await chat('auto/x'), 'auto/x', dir);
  assertClosed(await post('/v1/messages', { model: 'auto/x', messages: USER, max_tokens: 9 }), 'auto/x', dir);
  assert.equal(up.claude.hits.length, 0, 'the classifier was not asked either');
  write(['claude', 'paid']);
  const r = await chat('auto/x');
  assert.equal(r.status, 200, r.text);
  assert.match(r.text, /spare/);
  assert.deepEqual([up.claude.hits.length, up.paid.hits.length], [0, 0]);
});

test('a source closed while a request walks its route is not asked', async (t) => {
  const { up, chat, write, gateway } = await setup(t);
  const first = gateway.adapters.get('paid');
  first.complete = async function* () { write(['spare']); throw new Error('the first leg failed'); };
  const r = await chat('chain');
  assert.notEqual(r.status, 200, r.text);
  assert.equal(up.spare.hits.length, 0);
});

test('batch submit is refused for a closed source and for a broken file; nothing is sent', async (t) => {
  const { up, cfg, dir, write } = await setup(t);
  const file = path.join(dir, 'in.jsonl');
  fs.writeFileSync(file, JSON.stringify({ custom_id: 'r1', params: { model: 'm', max_tokens: 5, messages: USER } }) + '\n');
  const send = (name) => submit(cfg, { name, file, adapterId: 'claude', capUsd: 1 });
  write(['claude']);
  await assert.rejects(send('one'), (e) => e.status === 403 && /adapter "claude" is closed/.test(e.message));
  write('{"closed": {');
  await assert.rejects(send('two'), /adapter "claude" is closed: the shutoff file cannot be read/);
  assert.equal(up.claude.hits.length, 0);
  write([]);
  assert.equal((await send('three')).status, 'in_progress');
  assert.equal(up.claude.hits.length, 1);
});

test('batch HTTP: submit is refused, and a batch already sent can still be looked at and cancelled', async (t) => {
  const key = 'test-key-client';
  const { up, base, write } = await setup(t, { extra: () => ({ auth: { enabled: true, keys: [{ key, permissions: ['batch'], usdPerMonth: 5 }] } }) });
  const call = (route, body) => fetch(`${base}${route}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const batch = { adapter: 'claude', endpoint: '/v1/messages', capUsd: 1, requests: [{ custom_id: 'r1', method: 'POST', url: '/v1/messages', body: { model: 'm', max_tokens: 5, messages: USER } }] };
  const sent = await (await call('/v1/batches', batch)).json();
  assert.ok(sent.id, JSON.stringify(sent));
  write(['claude']);
  const refused = await call('/v1/batches', batch);
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /is closed/);
  assert.equal(up.claude.hits.filter((u) => u.endsWith('/batches')).length, 1);
  await call(`/v1/batches/${sent.id}/cancel`, {});
  assert.ok(up.claude.hits.some((u) => u.endsWith('/b1/cancel')), 'a cancel starts no spend');
});

for (const [what, text] of [
  ['half JSON', '{"closed": {"paid": {'],
  ['an empty file', ''],
  ['a list', '["paid"]'],
  ['null', 'null'],
  ['no "closed"', '{}'],
  ['"closed" of the wrong type', '{"closed": ["paid"]}'],
  ['an entry of the wrong type', '{"closed": {"paid": true}}'],
]) {
  test(`a broken file (${what}): sources that can spend are refused, a CLI and a local server answer`, async (t) => {
    const { up, chat, post, write, dir, logs } = await setup(t);
    write(text);
    assertClosed(await chat('paid/m'), 'paid', dir);
    assertClosed(await chat('chain', { stream: true }), 'paid', dir);
    assertClosed(await post('/v1/messages', { model: 'claude/m', messages: USER, max_tokens: 9 }), 'claude', dir);
    assertClosed(await post('/v1/decisions', { model: 'j', questions: [] }), 'judge', dir);
    assert.deepEqual([...up.paid.hits, ...up.spare.hits, ...up.claude.hits, ...up.judge.hits], []);
    assert.match((await chat('cli/m')).text, /cli/);
    assert.match((await chat('homely')).text, /local/);
    const said = logs.filter((l) => l.startsWith('! shutoff file'));
    assert.equal(said.length, 1, 'said once, however many requests it refused');
    assert.ok(!said[0].includes('"paid"') && !said[0].includes(dir), said[0]);
  });
}

test('an unreadable file (a directory in its place) is broken, not absent', async (t) => {
  const { chat, file, dir, up } = await setup(t);
  fs.mkdirSync(file);
  assertClosed(await chat('paid/m'), 'paid', dir);
  fs.rmdirSync(file);
  fs.symlinkSync(path.join(dir, 'nowhere'), file);
  assertClosed(await chat('paid/m'), 'paid', dir);
  assert.equal(up.paid.hits.length, 0);
});

test('a name closed before the file broke stays closed, a CLI too', async (t) => {
  const { chat, write, dir, logs } = await setup(t);
  write(['cli']);
  assertClosed(await chat('cli/m'), 'cli', dir);
  write('{');
  assertClosed(await chat('cli/m'), 'cli', dir);
  write([]);
  assert.equal((await chat('cli/m')).status, 200);
  assert.ok(logs.some((l) => /nothing is closed/.test(l)));
});

test('the config breaks while the gateway runs: the shutoff file still acts, and the breakage is logged', async (t) => {
  const { up, chat, config, write, logs, dir } = await setup(t);
  const good = JSON.parse(fs.readFileSync(config, 'utf8'));
  for (const broken of ['{"adapters": {', 'null', '[]', '"text"', '7']) {
    fs.writeFileSync(config, broken);
    write([]);
    const before = logs.length;
    assert.equal((await chat('paid/m')).status, 200, 'the last good config stays in use');
    assert.equal((await chat('paid/m')).status, 200);
    assert.equal(logs.slice(before).filter((l) => l.startsWith('auth.keys reload failed')).length, 1, `${broken}: ${logs.slice(before)}`);
    const hits = up.paid.hits.length;
    write(['paid']);
    assertClosed(await chat('paid/m'), 'paid', dir);
    assert.equal(up.paid.hits.length, hits);
  }
  write([]);
  // A refused config must not count as read: the good one that follows can have the same size and mtime.
  for (const [i, broken] of ['null', '[]', '7', '"text"', '{"adapters": {'].entries()) {
    const next = JSON.stringify({ ...good, aliases: { ...good.aliases, [`fresh${i}`]: ['paid/m'] } });
    const at = new Date(Date.UTC(2026, 0, 1 + i));
    const put = (text) => {
      fs.writeFileSync(config, text);
      fs.utimesSync(config, at, at);
      const { size, mtimeMs, ino } = fs.statSync(config);
      return { size, mtimeMs, ino };
    };
    const stamp = put(broken + ' '.repeat(Buffer.byteLength(next) - Buffer.byteLength(broken))); // the same size in bytes
    const before = logs.length;
    assert.equal((await chat('paid/m')).status, 200, 'the last good config stays in use');
    assert.equal(logs.slice(before).filter((l) => l.startsWith('auth.keys reload failed')).length, 1, `${broken}: ${logs.slice(before)}`);
    assert.deepEqual(put(next), stamp, 'the two files cannot be told apart by their stamp');
    const r = await chat(`fresh${i}`);
    assert.equal(r.status, 200, `after ${broken}: ${r.text}`);
  }
  assert.ok(logs.some((l) => l.includes('not a JSON object')));
});

test('a change is picked up by the next request, both ways', async (t) => {
  const { chat, file, dir } = await setup(t);
  assert.equal((await chat('paid/m')).status, 200);
  closeSource(file, 'paid', { reason: 'test' });
  assertClosed(await chat('paid/m'), 'paid', dir);
  openSource(file, 'paid');
  assert.equal((await chat('paid/m')).status, 200);
  closeSource(file, 'paid');
  fs.unlinkSync(file);
  assert.equal((await chat('paid/m')).status, 200);
});

test('live WebSocket relay: a closed source is not connected to, and closing it ends an open session', async (t) => {
  const { up, base, write } = await setup(t, {
    extra: (u) => ({ adapters: { gem: { kind: 'http', profile: 'google', wire: 'openai', baseUrl: `${u.paid.url}/v1`, live: { url: u.paid.url.replace('http', 'ws'), path: '/live' }, liveUrl: u.paid.url.replace('http', 'ws'), apiKey: 'test-key-gem', models: ['m'] } } }),
  });
  const connect = () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/v1/live/gemini?model=m`);
    const ended = new Promise((r) => { ws.onclose = r; });
    const opened = new Promise((r) => { ws.onopen = () => r(true); ws.onerror = () => r(false); });
    return { ws, opened, ended };
  };
  write(['gem']);
  assert.equal(await connect().opened, false);
  assert.equal(up.paid.hits.length, 0);
  write([]);
  const s = connect();
  assert.equal(await s.opened, true);
  s.ws.send(JSON.stringify({ setup: { model: 'models/m' } }));
  await waitFor(() => up.paid.live.length === 1);
  write(['gem']);
  await s.ended;
  await waitFor(() => up.paid.live[0].destroyed);
});

test('canSpend: decided by what a source is and where it sends, not by what the config says it costs', () => {
  const adapters = {
    remote: { kind: 'http', baseUrl: 'https://api.example.com/v1', apiKey: false, costBasis: 'free' },
    sub: { kind: 'http', baseUrl: 'https://api.example.com/v1', apiKey: 'test-key', costBasis: 'subscription', freeOnly: true },
    keyed: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-key', costBasis: 'subscription' },
    relay: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, relays: true },
    uhp: { kind: 'http', wire: 'uhp', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false },
    local: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false },
    cli: { kind: 'cli', bin: 'x', args: ['{prompt}'], parser: 'raw' },
    judge: { kind: 'decision', baseUrl: 'http://127.0.0.1:9', apiKey: false, models: ['j'] },
    farJudge: { kind: 'decision', baseUrl: 'https://judge.example.com', apiKey: false, models: ['j2'] },
  };
  const gateway = new Gateway({ adapters });
  const risky = Object.keys(adapters).filter((id) => canSpend(gateway.cfg, gateway.adapters.get(id)));
  assert.deepEqual(risky, ['remote', 'sub', 'keyed', 'relay', 'uhp', 'farJudge']);
});

test('canSpend: a source the config marks as paid can spend, a CLI and a local server too', () => {
  const local = { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, models: ['m'] };
  const cli = { kind: 'cli', bin: 'x', args: ['{prompt}'], parser: 'raw', models: ['m'] };
  const judge = { kind: 'decision', baseUrl: 'http://127.0.0.1:9', apiKey: false, models: ['j'] };
  const spends = (raw, pricing) => {
    const gateway = new Gateway({ adapters: { it: raw }, ...(pricing ? { pricing } : {}) });
    return canSpend(gateway.cfg, gateway.adapters.get('it'));
  };
  for (const raw of [local, cli, judge]) {
    assert.equal(spends(raw), false, `${raw.kind}, unmarked`);
    assert.equal(spends(raw, { '*/m': { input: 1, output: 1 }, 'it/m': { input: 0, output: 0 }, 'other/m': { input: 1, output: 1 } }), false, `${raw.kind}, priced only elsewhere`);
    for (const mark of [{ paid: true }, { reportsCost: true }, { costBasis: 'paid' }, { costBasis: 'metered' }]) {
      assert.equal(spends({ ...raw, ...mark }), true, `${raw.kind} ${JSON.stringify(mark)}`);
    }
    assert.equal(spends(raw, { 'it/m': { input: 0, output: 2 } }), true, `${raw.kind}, a price of its own`);
  }
  assert.equal(spends({ ...local, models: [{ id: 'm', pricing: { input: 1, output: 1 } }] }), true, 'a price in its models');
});

test('canSpend: a keyless loopback decision runtime that forwards can spend, like an HTTP source', () => {
  const judge = { kind: 'decision', baseUrl: 'http://127.0.0.1:9', apiKey: false, models: ['j'] };
  const spends = (id, more = {}) => {
    const gateway = new Gateway({ adapters: { [id]: { ...judge, ...more } } });
    return canSpend(gateway.cfg, gateway.adapters.get(id));
  };
  assert.equal(spends('judge'), false, 'one that does not forward');
  assert.equal(spends('judge', { relays: true }), true, 'relays: true');
  assert.equal(spends('judge', { wire: 'uhp' }), true, 'the uhp wire');
  assert.equal(spends('judge', { wire: 'traycer' }), true, 'the traycer wire');
  assert.equal(spends('harnessrouter'), true, 'a profile known to forward');
});

test('canSpend: paid by its id or by its profile is paid, whichever the other names', () => {
  const spends = (id, profile) => {
    const gateway = new Gateway({ adapters: { [id]: { kind: 'http', profile, baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, models: ['m'] } } });
    return canSpend(gateway.cfg, gateway.adapters.get(id));
  };
  assert.equal(spends('groq', 'mistral'), false, 'neither is paid');
  assert.equal(spends('groq', 'kilo-gateway'), true, 'the profile is paid');
  assert.equal(spends('kilo-gateway', 'groq'), true, 'the id is paid');
});

test('a broken file closes a keyless loopback decision runtime that forwards', async (t) => {
  const { up, post, write, dir } = await setup(t, {
    extra: (u) => ({ adapters: Object.fromEntries([['relay', { relays: true }], ['plain', {}]].map(([id, more]) => [id, { kind: 'decision', baseUrl: u.judge.url, apiKey: false, models: [`${id}-j`], ...more }])), aliases: {} }),
  });
  const decide = (id) => post('/v1/decisions', { model: `${id}-j`, questions: [] });
  assert.equal((await decide('relay')).status, 200);
  write('{');
  const before = up.judge.hits.length;
  assertClosed(await decide('relay'), 'relay', dir);
  assert.equal(up.judge.hits.length, before);
  assert.equal((await decide('plain')).status, 200);
});

test('a closed decision source is named even when another one takes any model', async (t) => {
  const { up, post, write, dir } = await setup(t, {
    extra: (u) => ({ adapters: Object.fromEntries([['shut', { models: ['shut-j'] }], ['any', { models: [] }]].map(([id, more]) => [id, { kind: 'decision', baseUrl: u.judge.url, apiKey: false, ...more }])), aliases: {} }),
  });
  write(JSON.stringify({ closed: { shut: { reason: 'test' } } }));
  const before = up.judge.hits.length;
  assertClosed(await post('/v1/decisions', { model: 'shut-j', questions: [] }), 'shut', dir);
  assert.equal(up.judge.hits.length, before, 'no other source answers in its name');
});

test('a closed decision source that has the model is named, not another one that is switched off', async (t) => {
  const { post, write, dir } = await setup(t, {
    extra: (u) => ({ adapters: Object.fromEntries([['off', { models: ['off-j'], disabled: true }], ['shut', { models: ['shut-j'] }]].map(([id, more]) => [id, { kind: 'decision', baseUrl: u.judge.url, apiKey: false, ...more }])), aliases: {} }),
  });
  write(JSON.stringify({ closed: { shut: { reason: 'test' } } }));
  assertClosed(await post('/v1/decisions', { model: 'shut-j', questions: [] }), 'shut', dir);
});

test('canSpend: a local server\'s id at the address of a forwarding gateway can spend, at its own it cannot', () => {
  const spends = (baseUrl, id = 'ollama') => {
    const gateway = new Gateway({ adapters: { [id]: { kind: 'http', baseUrl, apiKey: false, models: ['m'] } } });
    return canSpend(gateway.cfg, gateway.adapters.get(id));
  };
  for (const url of ['http://127.0.0.1:4000/v1', 'http://localhost:4000', 'http://127.0.0.1:8000/api/harness/v1']) {
    assert.equal(spends(url), true, url);
    assert.equal(spends(url, 'mine'), true, `${url}, a name of the user's own`);
  }
  for (const url of ['http://127.0.0.1:11434/v1', 'http://127.0.0.1:8000/v1', 'http://localhost:8080/v1']) assert.equal(spends(url), false, url);
});

test('a broken file closes a keyless loopback relay the config marks as paid', async (t) => {
  const { up, chat, write, dir } = await setup(t, {
    extra: (u) => ({ adapters: Object.fromEntries([['relay', { paid: true }], ['plain', {}]].map(([id, more]) => [id, { kind: 'http', wire: 'openai', baseUrl: `${u.local.url}/v1`, apiKey: false, models: ['m'], ...more }])), aliases: {} }),
  });
  assert.equal((await chat('relay/m')).status, 200);
  write('{');
  const before = up.local.hits.length;
  assertClosed(await chat('relay/m'), 'relay', dir);
  assert.equal(up.local.hits.length, before);
  assert.equal((await chat('plain/m')).status, 200);
});

test('the writer: atomic, 0600, keeps other entries, refuses a broken file unless forced', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-closed-w-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const file = path.join(dir, 'conf', 'closed-sources.json');
  const names = () => [...new ClosedSources({ file }).read().closed.keys()];
  closeSource(file, 'a', { reason: 'first', now: 0 });
  closeSource(file, '__proto__');
  closeSource(file, 'a', { now: 5 });
  assert.deepEqual(names(), ['a', '__proto__']);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)).closed.a, { at: '1970-01-01T00:00:00.000Z', reason: 'first' });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(openSource(file, 'nope').result, false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['closed-sources.json'], 'no temp file and no lock is left');

  const broken = '{"closed": {"a": {}';
  fs.writeFileSync(file, broken);
  assert.throws(() => closeSource(file, 'b'), /broken.*--force/s);
  assert.throws(() => openSource(file, 'a'), /broken/);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['closed-sources.json']);
  const forced = closeSource(file, 'b', { force: true });
  assert.equal(forced.replaced, true);
  assert.equal(fs.readFileSync(forced.backup, 'utf8'), broken);
  assert.deepEqual(names(), ['b']);
});

test('CLI: close, closed, open; status and doctor show it; closing works while the config is broken', async (t) => {
  const { up, dir, config, file } = await setup(t);
  const env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(dir, 'data') };
  const run = (...args) => runCli(args, { env });
  let r = await run('close', 'paid', '--reason', 'over budget');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match((await run('closed')).stdout, /^paid {2}since .* {2}over budget/);
  assert.match((await run('status')).stdout, /closed {2}: paid/);
  assert.match((await run('adapters')).stdout, /paid .*· closed/);
  r = await run('doctor');
  assert.match(r.stdout, /· paid +closed +by the shutoff file/);
  assert.equal(up.paid.hits.length, 0, 'doctor does not probe it');
  assert.match((await run('close', 'typo')).stderr, /no source, alias or virtual model named "typo"/);
  assert.equal((await run('open', 'typo')).status, 0);
  assert.equal((await run('open', 'typo')).status, 1);
  assert.equal((await run('close')).status, 1);

  fs.writeFileSync(config, '{');
  assert.equal((await run('close', 'spare')).status, 0);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file)).closed), ['paid', 'spare']);

  fs.writeFileSync(file, '{');
  r = await run('closed');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /broken/);
  fs.writeFileSync(config, JSON.stringify({ auth: { enabled: false }, adapters: { paid: { kind: 'http', baseUrl: `${up.paid.url}/v1`, apiKey: false } } }));
  assert.match((await run('adapters')).stdout, /closed-sources\.json is broken: it is not valid JSON\. Every source that can spend money is refused/);
  assert.equal((await run('close', 'paid')).status, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{');
  r = await run('close', 'paid', '--force');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /entries it held are lost/);
});

test('a source whose entry names a forwarding profile can spend and is not local, whatever its id', () => {
  const at = { kind: 'http', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: false, models: ['m'] };
  const of = (id, profile) => {
    const gateway = new Gateway({ adapters: { [id]: { ...at, ...(profile ? { profile } : {}) } } }, { log: () => {} });
    return [canSpend(gateway.cfg, gateway.adapters.get(id)), checkLocalOnlyLeg(gateway.cfg, `${id}/m`).ok];
  };
  assert.deepEqual(of('here'), [false, true]);
  assert.deepEqual(of('here', 'harnessrouter'), [true, false]);
  assert.deepEqual(of('ollama', 'harnessrouter'), [true, false], 'behind the id of a local server too');
  assert.deepEqual(of('harnessrouter', 'ollama'), [true, false]);
  assert.deepEqual(of('here', 'ollama'), [false, true]);
});

test('a server on this machine that the config marks as paid is no leg of a local-only alias', () => {
  const ok = (more) => checkLocalOnlyLeg({ adapters: { here: { kind: 'http', baseUrl: 'http://127.0.0.1:8000/v1', apiKey: false, models: ['m'], ...more } } }, 'here/m').ok;
  assert.equal(ok({}), true);
  for (const more of [{ paid: true }, { costBasis: 'metered' }, { costBasis: 'paid' }, { reportsCost: true }, { profile: 'kilo-gateway' }]) assert.equal(ok(more), false, JSON.stringify(more));
});

test('the panel and the write tools call a source paid when its profile is, whatever its id is known for', () => {
  const entry = (profile) => ({ kind: 'http', baseUrl: 'https://api.example.test/v1', costBasis: 'free', profile });
  assert.equal(sourceCostBasis('groq', entry('kilo-gateway'), {}), 'metered');
  assert.equal(sourceFacts('groq', entry('kilo-gateway')).spendCapUsd, 25);
  assert.equal(sourceCostBasis('groq', entry('mistral'), {}), 'free');
  assert.equal(sourceCostBasis('groq', entry(undefined), {}), 'free');
});
