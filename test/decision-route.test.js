/** Acceptance checks K1-K6 for the ollaya `kind: 'decision'` pass-through routes. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Gateway, checkAdapter } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { getProfile } from '../src/profiles.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const mint = () => 'ks_' + crypto.randomBytes(24).toString('base64url');

let tmpRoot;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-decision-'));
});

after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

async function startFakeServer(t, handler) {
  const hits = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const rec = { method: req.method, url: req.url, headers: { ...req.headers }, rawBody };
      hits.push(rec);
      handler(req, res, rawBody, rec);
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  return {
    baseUrl: `http://127.0.0.1:${srv.address().port}`,
    hits,
    close: () => new Promise((r) => srv.close(r)),
  };
}

async function getClosedLoopbackUrl() {
  const srv = http.createServer((_req, res) => res.end());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  await new Promise((r) => srv.close(r));
  return `http://127.0.0.1:${port}`;
}

async function startGateway(t, cfg, { now = () => Date.now() } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'gw-'));
  const usageFile = path.join(dir, 'usage.jsonl');
  const usage = new UsageLog(usageFile, { now });
  const logs = [];
  const gateway = new Gateway(cfg, { log: (m) => logs.push(m), usage, now });
  const server = createServer(gateway, cfg, { usage, log: (m) => logs.push(m), now });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  return {
    dir,
    usageFile,
    usage,
    logs,
    gateway,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
  };
}

test('K1: /v1/systemone and /v1/decisions pass request and response bytes, status, and content-type unchanged', async (t) => {
  const gwKey = mint();
  let nextResp = { status: 200, contentType: 'application/json; charset=utf-8', body: Buffer.from('{}') };
  const fakeOllaya = await startFakeServer(t, (_req, res) => {
    res.writeHead(nextResp.status, { 'content-type': nextResp.contentType });
    res.end(nextResp.body);
  });

  const gw = await startGateway(t, {
    auth: { enabled: true, keys: [gwKey] },
    adapters: {
      ollaya: { kind: 'decision', baseUrl: fakeOllaya.baseUrl, apiKey: false, priority: 50 },
    },
    aliases: {},
  });

  // Deliberately non-canonical JSON spacing, key order, and unicode
  const reqPayload1 = Buffer.from(
    '{\n  "z_extra" : "kept-verbatim",\n  "model": "laya-2",\n  "questions": [ { "text": "Türkçe soru — öçşğüı?", "options": ["A", "B"] }, { "text": "Second?", "options": ["X", "Y"] } ]\n}\n',
    'utf8',
  );
  const respBuf1 = Buffer.from('{\n  "id":"dec_01",  "probs":[0.81,0.19],\n  "note": "raw-utf8-✓"\n}', 'utf8');
  nextResp = { status: 200, contentType: 'application/vnd.ollaya.decision+json; charset=utf-8', body: respBuf1 };

  const r1 = await fetch(`${gw.baseUrl}/v1/systemone`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
    body: reqPayload1,
  });
  const gotBuf1 = Buffer.from(await r1.arrayBuffer());
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('content-type'), 'application/vnd.ollaya.decision+json; charset=utf-8');
  assert.equal(Buffer.compare(gotBuf1, respBuf1), 0);
  assert.equal(fakeOllaya.hits.length, 1);
  assert.equal(fakeOllaya.hits[0].url, '/v1/systemone');
  assert.equal(Buffer.compare(fakeOllaya.hits[0].rawBody, reqPayload1), 0);

  // /v1/decisions including non-2xx upstream status & body byte-for-byte
  const reqPayload2 = Buffer.from('{"model":"clef-1",   "questions":[{"text":"Q1"}] }', 'utf8');
  const respBuf2 = Buffer.from('{"error":"unprocessable_decision","detail":"bad option weight"}', 'utf8');
  nextResp = { status: 422, contentType: 'application/problem+json', body: respBuf2 };

  const r2 = await fetch(`${gw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
    body: reqPayload2,
  });
  const gotBuf2 = Buffer.from(await r2.arrayBuffer());
  assert.equal(r2.status, 422);
  assert.equal(r2.headers.get('content-type'), 'application/problem+json');
  assert.equal(Buffer.compare(gotBuf2, respBuf2), 0);
  assert.equal(fakeOllaya.hits.length, 2);
  assert.equal(fakeOllaya.hits[1].url, '/v1/decisions');
  assert.equal(Buffer.compare(fakeOllaya.hits[1].rawBody, reqPayload2), 0);
});

test('K2: usage rows record only measures (time, model, ms, status, via, question count) and never body/options/probabilities', async (t) => {
  const gwKey = mint();
  const reqMarker = 'MARKER_SECRET_QUESTION_TEXT_9911';
  const optMarker = 'MARKER_OPTION_TEXT_8822';
  const respMarker = 'MARKER_PROBABILITY_PAYLOAD_7733';
  const fakeOllaya = await startFakeServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ answer: respMarker, probabilities: [0.123456789, 0.876543211] }));
  });

  const gw = await startGateway(t, {
    auth: { enabled: true, keys: [gwKey] },
    adapters: {
      ollaya: { kind: 'decision', baseUrl: fakeOllaya.baseUrl, apiKey: false, priority: 50 },
    },
    aliases: {},
  });

  const r1 = await fetch(`${gw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'laya-small',
      questions: [
        { text: reqMarker, options: [optMarker, 'B'] },
        { text: 'Second question', options: ['C', 'D'] },
        { text: 'Third question', options: ['E', 'F'] },
      ],
    }),
  });
  assert.equal(r1.status, 200);

  // Request without a questions array -> question count omitted
  const r2 = await fetch(`${gw.baseUrl}/v1/systemone`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-small', prompt: reqMarker }),
  });
  assert.equal(r2.status, 200);

  const lines = fs.readFileSync(gw.usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);

  const [row1, row2] = lines;
  assert.equal(typeof row1.ts, 'string');
  assert.equal(row1.model, 'laya-small');
  assert.equal(typeof row1.ms, 'number');
  assert.equal(row1.status, 'ok');
  assert.equal(row1.httpStatus, 200);
  assert.equal(row1.via, '/v1/decisions');
  assert.equal(row1.questions, 3);

  assert.equal(row2.model, 'laya-small');
  assert.equal(row2.via, '/v1/systemone');
  assert.equal(row2.httpStatus, 200);
  assert.equal('questions' in row2, false);

  for (const row of lines) {
    const s = JSON.stringify(row);
    assert.equal(s.includes(reqMarker), false, 'usage row leaked request question text');
    assert.equal(s.includes(optMarker), false, 'usage row leaked option text');
    assert.equal(s.includes(respMarker), false, 'usage row leaked response text');
    for (const p of ['0.123456789', '0.876543211']) assert.equal(s.includes(p), false, 'usage row leaked probabilities');
    assert.equal('probabilities' in row, false, 'usage row carries a probabilities key');
  }
});

test('K3: closed source returns 502 naming ollaya; chat on decision adapter returns 400 and skips in aliases', async (t) => {
  const gwKey = mint();
  const deadUrl = await getClosedLoopbackUrl();
  const chatUp = await startFakeServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        model: 'm1',
        choices: [{ index: 0, message: { role: 'assistant', content: 'from-chat-leg' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    );
  });

  const gw = await startGateway(t, {
    auth: { enabled: true, keys: [gwKey] },
    adapters: {
      ollaya: { kind: 'decision', baseUrl: deadUrl, apiKey: false, priority: 50, models: ['laya-1'] },
      chat: { kind: 'http', wire: 'openai', baseUrl: `${chatUp.baseUrl}/v1`, apiKey: false, models: ['m1'] },
    },
    aliases: {
      mixed: ['ollaya/laya-1', 'chat/m1'],
    },
  });

  for (const route of ['/v1/systemone', '/v1/decisions']) {
    const r = await fetch(`${gw.baseUrl}${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
    });
    assert.equal(r.status, 502, `${route} expected 502`);
    const body = await r.text();
    assert.match(body, /ollaya/i, `${route} 502 body must name ollaya`);
  }

  for (const model of ['ollaya/laya-1', 'ollaya', 'laya-1']) {
    const r = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], stream: false }),
    });
    assert.equal(r.status, 400, `chat with ${model} expected 400`);
    const body = await r.json();
    assert.match(body.error.message, /ollaya serves decisions, not chat completions; use \/v1\/decisions or \/v1\/systemone/);
  }

  // Alias with ollaya leg: reported in aliasIssues and skipped during failover
  assert.ok(Array.isArray(gw.gateway.aliasIssues.mixed) && gw.gateway.aliasIssues.mixed.length > 0);
  const aliasRes = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${gwKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'mixed', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  });
  assert.equal(aliasRes.status, 200);
  const aliasJson = await aliasRes.json();
  assert.equal(aliasJson.choices[0].message.content, 'from-chat-leg');
});

test('K4: scope enforcement, perDay/perMinute metering, unscoped access, and multi-source disambiguation', async (t) => {
  const unscopedKey = mint();
  const allowChatOnlyKey = mint();
  const denyOllayaKey = mint();
  const cappedDayKey = mint();
  const cappedMinKey = mint();
  const allowOllayaKey = mint();

  const ollayaA = await startFakeServer(t, (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'laya-1' }] }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ source: 'A', choice: 0 }));
  });
  const chatUp = await startFakeServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }));
  });

  const gw = await startGateway(t, {
    auth: {
      enabled: true,
      keys: [
        unscopedKey,
        { key: allowChatOnlyKey, label: 'chat-only', allow: ['chat'] },
        { key: denyOllayaKey, label: 'no-ollaya', deny: ['ollaya'] },
        { key: cappedDayKey, label: 'day-1', perDay: 1 },
        { key: cappedMinKey, label: 'min-1', perMinute: 1 },
        { key: allowOllayaKey, label: 'ollaya-ok', allow: ['ollaya'] },
      ],
    },
    adapters: {
      ollaya: { kind: 'decision', baseUrl: ollayaA.baseUrl, apiKey: false, priority: 50 },
      chat: { kind: 'http', wire: 'openai', baseUrl: `${chatUp.baseUrl}/v1`, apiKey: false, models: ['m1'] },
    },
    aliases: {},
  }, { now: () => new Date(2026, 9, 20, 12, 0, 0).getTime() }); // noon local: midnight is hours away

  for (const deniedKey of [allowChatOnlyKey, denyOllayaKey]) {
    const rDec = await fetch(`${gw.baseUrl}/v1/decisions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${deniedKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
    });
    assert.equal(rDec.status, 403);
    const jDec = await rDec.json();
    assert.equal(jDec.error.type, 'permission_error');
    assert.match(jDec.error.message, /ollaya/);

    const rSys = await fetch(`${gw.baseUrl}/v1/systemone`, {
      method: 'POST',
      headers: { authorization: `Bearer ${deniedKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
    });
    assert.equal(rSys.status, 403);

    const rMod = await fetch(`${gw.baseUrl}/v1/keysmith/decision/models`, {
      headers: { authorization: `Bearer ${deniedKey}` },
    });
    assert.equal(rMod.status, 403);
  }
  assert.equal(ollayaA.hits.length, 0, 'denied keys must never reach ollaya');

  // Allowed scoped key succeeds
  const rAllowed = await fetch(`${gw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${allowOllayaKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
  });
  assert.equal(rAllowed.status, 200);

  // perDay: 1 -> 1st succeeds, 2nd gets 402 (no retry-after: midnight is hours away)
  const d1 = await fetch(`${gw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cappedDayKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
  });
  assert.equal(d1.status, 200);
  const d2 = await fetch(`${gw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cappedDayKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
  });
  assert.equal(d2.status, 402);
  assert.equal(d2.headers.get('retry-after'), null, 'a daily cap hours from midnight: 402 with no retry-after');

  // perMinute: 1 -> 1st succeeds, 2nd gets 429
  const m1 = await fetch(`${gw.baseUrl}/v1/systemone`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cappedMinKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
  });
  assert.equal(m1.status, 200);
  const m2 = await fetch(`${gw.baseUrl}/v1/systemone`, {
    method: 'POST',
    headers: { authorization: `Bearer ${cappedMinKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
  });
  assert.equal(m2.status, 429);

  // Unscoped key works on both decision and chat routes
  const uDec = await fetch(`${gw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${unscopedKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
  });
  assert.equal(uDec.status, 200);
  const uChat = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${unscopedKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'chat/m1', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  });
  assert.equal(uChat.status, 200);

  // Two decision sources: ambiguous without models vs distinct with models
  const ollayaB = await startFakeServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ source: 'B', choice: 1 }));
  });
  const ambigGw = await startGateway(t, {
    auth: { enabled: true, keys: [unscopedKey] },
    adapters: {
      ollaya1: { kind: 'decision', baseUrl: ollayaA.baseUrl, apiKey: false },
      ollaya2: { kind: 'decision', baseUrl: ollayaB.baseUrl, apiKey: false },
    },
    aliases: {},
  });
  const ambigRes = await fetch(`${ambigGw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${unscopedKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
  });
  assert.equal(ambigRes.status, 400);
  assert.match(await ambigRes.text(), /ollaya1.*ollaya2|ambiguous/i);

  const multiGw = await startGateway(t, {
    auth: { enabled: true, keys: [unscopedKey] },
    adapters: {
      ollaya1: { kind: 'decision', baseUrl: ollayaA.baseUrl, apiKey: false, models: ['laya-1'] },
      ollaya2: { kind: 'decision', baseUrl: ollayaB.baseUrl, apiKey: false, models: ['clef-1'] },
    },
    aliases: {},
  });
  const rA = await fetch(`${multiGw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${unscopedKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'laya-1', questions: [{ text: 'q' }] }),
  });
  assert.equal((await rA.json()).source, 'A');
  const rB = await fetch(`${multiGw.baseUrl}/v1/decisions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${unscopedKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'clef-1', questions: [{ text: 'q' }] }),
  });
  assert.equal((await rB.json()).source, 'B');
});

test('K5: GET /v1/models is identical with and without ollaya; GET /v1/keysmith/decision/models forwards ollaya list unchanged', async (t) => {
  const gwKey = mint();
  const chatUp = await startFakeServer(t, (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-test' }] }));
    }
    res.writeHead(404);
    res.end();
  });
  const modelsBuf = Buffer.from('{\n  "object": "list",\n  "data": [ { "id": "laya-2", "family": "laya" }, { "id": "clef-1", "family": "clef" } ]\n}', 'utf8');
  const fakeOllaya = await startFakeServer(t, (req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      return res.end(modelsBuf);
    }
    res.writeHead(404);
    res.end();
  });

  const gwWithout = await startGateway(t, {
    auth: { enabled: true, keys: [gwKey] },
    adapters: {
      chat: { kind: 'http', wire: 'openai', baseUrl: `${chatUp.baseUrl}/v1`, apiKey: false },
    },
    aliases: {},
  });
  const gwWith = await startGateway(t, {
    auth: { enabled: true, keys: [gwKey] },
    adapters: {
      chat: { kind: 'http', wire: 'openai', baseUrl: `${chatUp.baseUrl}/v1`, apiKey: false },
      ollaya: { kind: 'decision', baseUrl: fakeOllaya.baseUrl, apiKey: false, priority: 50 },
    },
    aliases: {},
  });

  const mWithout = await (await fetch(`${gwWithout.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${gwKey}` } })).json();
  const mWith = await (await fetch(`${gwWith.baseUrl}/v1/models`, { headers: { authorization: `Bearer ${gwKey}` } })).json();
  assert.deepEqual(mWith, mWithout);
  assert.equal(fakeOllaya.hits.length, 0, '/v1/models must not probe ollaya');

  const dRes = await fetch(`${gwWith.baseUrl}/v1/keysmith/decision/models`, {
    headers: { authorization: `Bearer ${gwKey}` },
  });
  const dBuf = Buffer.from(await dRes.arrayBuffer());
  assert.equal(dRes.status, 200);
  assert.equal(dRes.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(Buffer.compare(dBuf, modelsBuf), 0);
  assert.equal(fakeOllaya.hits.length, 1);
  assert.equal(fakeOllaya.hits[0].url, '/v1/models');
});

test('K6: kind: decision profile loads, doctor and status list it without probing it as a chat source', async (t) => {
  const prof = getProfile('ollaya');
  assert.ok(prof, 'ollaya profile exists');
  assert.equal(prof.kind, 'decision');
  assert.equal(prof.baseUrl, 'http://127.0.0.1:11435');
  assert.equal(prof.apiKey, false);
  assert.equal(prof.priority, 50);
  const constructed = checkAdapter('ollaya', prof);
  assert.equal(constructed.kind, 'decision');

  const fakeOllaya = await startFakeServer(t, (_req, res) => {
    res.writeHead(500);
    res.end('should not be probed');
  });

  const home = fs.mkdtempSync(path.join(tmpRoot, 'cli-home-'));
  const cfgPath = path.join(home, 'config.json');
  const dataPath = path.join(home, 'data');
  fs.mkdirSync(dataPath, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      host: '127.0.0.1',
      port: 0,
      auth: { enabled: true, keys: [mint()] },
      adapters: {
        ollaya: { kind: 'decision', baseUrl: fakeOllaya.baseUrl, apiKey: false, priority: 50, models: ['laya-1'] },
      },
      aliases: {},
    }),
    { mode: 0o600 },
  );
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: cfgPath, KEYSMITH_DATA: dataPath };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];

  const doc = spawnSync(process.execPath, [CLI, 'doctor'], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(doc.status, 0, `${doc.stdout}${doc.stderr}`);
  assert.match(doc.stdout, /ollaya/);
  assert.match(doc.stdout, /ok/);
  assert.equal(fakeOllaya.hits.length, 0, 'doctor must not probe decision adapter as chat source');

  const st = spawnSync(process.execPath, [CLI, 'status'], { env, encoding: 'utf8', timeout: 20_000 });
  assert.equal(st.status, 0, `${st.stdout}${st.stderr}`);
  assert.match(st.stdout, /ollaya/);
  assert.equal(fakeOllaya.hits.length, 0);
});
