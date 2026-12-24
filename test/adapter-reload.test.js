import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';

async function listen(t, server) {
  t.after(async () => {
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    await closed;
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

function chunk(content) {
  return `data: ${JSON.stringify({
    id: 'stream', object: 'chat.completion.chunk', model: 'm',
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`;
}

async function fixture(t, configure = () => ({})) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-adapter-reload-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  let held;
  const pending = Promise.withResolvers();
  const finishPending = Promise.withResolvers();
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      const version = req.url.split('/')[1];
      if (version === 'stream') {
        held = res;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk('old start'));
        return;
      }
      if (version === 'pending') {
        pending.resolve();
        await finishPending.promise;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'completion', object: 'chat.completion', model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: version }, finish_reason: 'stop' }],
      }));
    });
  });
  const upstreamUrl = await listen(t, upstream);
  const adapter = (version) => ({ kind: 'http', baseUrl: `${upstreamUrl}/${version}`, apiKey: false, models: ['m'] });
  const file = path.join(dir, 'config.json');
  const startup = { auth: { enabled: false }, adapters: { a: adapter('initial'), steady: adapter('steady') }, ...configure(dir, adapter) };
  const write = (doc) => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  write(startup);
  const cfg = { ...structuredClone(startup), _path: file };
  const logs = [];
  const log = (line) => logs.push(line);
  const gateway = new Gateway(cfg, { log });
  const server = createServer(gateway, cfg, { log });
  const url = await listen(t, server);
  const get = (endpoint) => fetch(`${url}${endpoint}`, { signal: AbortSignal.timeout(5000) });
  const chat = (model, stream = false) => fetch(`${url}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream, temperature: 0, messages: [{ role: 'user', content: 'hello' }] }),
    signal: AbortSignal.timeout(5000),
  });
  return {
    adapter, chat, dir, gateway, get, logs, startup, url, write, pending: pending.promise, finishPending: finishPending.resolve,
    finishStream: () => held.end(`${chunk('old end')}data: [DONE]\n\n`),
  };
}

async function answer(response) {
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body.choices[0].message.content;
}

test('K1: the next model request checks the new verifiedVersion and keeps unchanged adapters', async (t) => {
  const { gateway, get, logs, startup, write } = await fixture(t, (dir, adapter) => {
    const bin = path.join(dir, 'opencode');
    fs.writeFileSync(bin, '#!/bin/sh\nprintf "1.2.3\\n"\n', { mode: 0o700 });
    return {
      adapters: {
        a: { kind: 'cli', bin, models: ['m'], verifiedVersion: '1.2.3' },
        steady: adapter('steady'),
      },
    };
  });
  const a = gateway.adapters.get('a');
  const steady = gateway.adapters.get('steady');
  const list = async () => {
    const res = await get('/v1/models');
    assert.equal(res.status, 200);
    assert.ok((await res.json()).data.some((model) => model.id === 'a/m'));
  };
  await list();
  assert.ok(!logs.some((line) => line.includes('!== verified')));

  startup.adapters.a.verifiedVersion = '1.2.4';
  write(startup);
  await list();
  assert.notEqual(gateway.adapters.get('a'), a);
  assert.equal(gateway.adapters.get('steady'), steady);
  assert.equal(logs.filter((line) => line === 'adapter "a" rebuilt: "verifiedVersion"').length, 1);
  assert.ok(logs.some((line) => line.includes('1.2.3 !== verified 1.2.4')));
});

test('K2: a stream finishes on the old upstream while new requests use the replacement', async (t) => {
  const { adapter, chat, finishStream, startup, write } = await fixture(t, (_dir, adapter) => ({
    adapters: { a: adapter('stream') },
  }));
  const stream = await chat('a/m', true);
  assert.equal(stream.status, 200);

  startup.adapters.a = adapter('new');
  write(startup);
  assert.equal(await answer(await chat('a/m')), 'new');

  finishStream();
  const text = await stream.text();
  assert.match(text, /old start[\s\S]*old end[\s\S]*data: \[DONE\]/);
});

test('K3: a broken block keeps the old adapter and logs one refusal without rejected values', async (t) => {
  const { chat, gateway, logs, startup, write } = await fixture(t);
  const original = gateway.adapters.get('a');
  const invalid = 'https://rejected-url.invalid/v1';
  Object.assign(startup.adapters.a, { loopbackOnly: true, baseUrl: invalid });
  write(startup);

  assert.equal(await answer(await chat('a/m')), 'initial');
  write(startup);
  assert.equal(await answer(await chat('a/m')), 'initial');
  assert.equal(gateway.adapters.get('a'), original);
  assert.deepEqual(logs.filter((line) => line.includes('reload refused')), [
    'adapter "a" reload refused, keeping the previous instance: invalid baseUrl',
  ]);
  assert.ok(!logs.some((line) => line.includes(invalid)));
});

test('K4: SIGHUP rebuilds the changed adapter before another request arrives', { skip: process.platform === 'win32' }, async (t) => {
  const { adapter, chat, gateway, startup, write } = await fixture(t);
  const original = gateway.adapters.get('a');
  startup.adapters.a = adapter('signaled');
  write(startup);

  const signaled = once(process, 'SIGHUP', { signal: AbortSignal.timeout(5000) });
  process.kill(process.pid, 'SIGHUP');
  await signaled;
  assert.notEqual(gateway.adapters.get('a'), original);
  assert.equal(await answer(await chat('a/m')), 'signaled');
});

test('SIGHUP updates prompt caching without replacing the HTTP adapter or its upstream', { skip: process.platform === 'win32' }, async (t) => {
  const upstream = await listen(t, http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'reply', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn',
      content: [{ type: 'text', text: body.includes('cache_control') ? 'cached' : 'uncached' }],
      usage: { input_tokens: 5, output_tokens: 1 },
    }));
  }));
  const { gateway, startup, url, write } = await fixture(t, () => ({
    adapters: { a: { kind: 'http', wire: 'anthropic', baseUrl: upstream, apiKey: false, models: ['m'] } },
  }));
  const original = gateway.adapters.get('a');
  const ask = async () => {
    const res = await fetch(`${url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'a/m', max_tokens: 8, system: 'word '.repeat(4000), messages: [{ role: 'user', content: 'hi' }] }),
      signal: AbortSignal.timeout(5000),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.content[0].text;
  };
  assert.equal(await ask(), 'uncached');
  startup.adapters.a.promptCache = { mode: 'on', ttl: '5m' };
  write(startup);
  const signaled = once(process, 'SIGHUP', { signal: AbortSignal.timeout(5000) });
  process.kill(process.pid, 'SIGHUP');
  await signaled;
  assert.equal(await ask(), 'cached');
  assert.ok(gateway.adapters.get('a') === original, 'a prompt-cache-only reload preserves adapter identity');
});

test('the next request uses the new alias policy and source, including its first catalogue limit', async (t) => {
  const { adapter, chat, dir, gateway, startup, write } = await fixture(t, () => ({
    aliases: { fast: ['a/m'] },
  }));
  assert.equal(await answer(await chat('fast')), 'initial');

  const catalogue = path.join(dir, 'catalogue.json');
  fs.writeFileSync(catalogue, JSON.stringify({
    version: 1, sources: [{ reach: { keysmith: 'newSource' }, limits: { requestsPerMinute: 1 } }],
  }));
  delete startup.adapters.a;
  startup.adapters.newSource = { ...adapter('source'), explicitOnly: true };
  startup.aliases.fast = ['newSource/m'];
  startup.aliasPolicy = { fast: { allowExplicitOnly: true } };
  startup.catalogue = catalogue;
  write(startup);

  assert.equal(await answer(await chat('fast')), 'source');
  assert.equal(gateway.adapters.has('a'), false);
  const limited = await chat('fast');
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error.message, /requests per minute/);
});

test('attaching the first catalogue limits to an existing source ID takes effect on its first request', async (t) => {
  const { chat, dir, gateway, startup, write } = await fixture(t);
  const original = gateway.adapters.get('a');
  const catalogue = path.join(dir, 'catalogue.json');
  fs.writeFileSync(catalogue, JSON.stringify({
    version: 1, sources: [{ reach: { keysmith: 'a' }, limits: { requestsPerMinute: 1 } }],
  }));
  startup.catalogue = catalogue;
  write(startup);

  assert.equal(await answer(await chat('a/m')), 'initial');
  assert.equal(gateway.adapters.get('a'), original);
  const limited = await chat('a/m');
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error.message, /requests per minute/);
});

test('a completion started before reload cannot put an old answer back in the response cache', async (t) => {
  const { adapter, chat, finishPending, get, pending, startup, write } = await fixture(t, (_dir, adapter) => ({
    adapters: { a: adapter('pending') },
    cache: { enabled: true },
  }));
  const first = chat('a/m');
  try {
    await Promise.race([pending, first.then(() => assert.fail('request finished before reload'))]);
    startup.adapters.a = adapter('new');
    write(startup);
    await (await get('/healthz')).text();
  } finally {
    finishPending();
  }
  assert.equal(await answer(await first), 'pending');
  const next = await chat('a/m');
  assert.equal(next.headers.get('x-keysmith-cache'), 'miss');
  assert.equal(await answer(next), 'new');
});
