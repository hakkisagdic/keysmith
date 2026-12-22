/**
 * WebSocket relay for Gemini Live (`GET /v1/live/gemini?model=...`) against a local fake
 * upstream WebSocket server on 127.0.0.1. Zero external dependencies, no real network.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { HttpAdapter } from '../src/http-adapter.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { createUsageTracker } from '../src/ws-relay.js';
import { HTTP_PROFILES } from '../src/profiles.js';
import { waitFor } from './wait-for.js';
import { opencodeRetries } from './opencode-retry.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const KEY_ADMIN = 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEY_SCOPED_DENY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEY_DISABLED = 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEY_EXPIRED = 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEY_LIMITED_MIN = 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEY_LIMITED_DAY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEY_ZERO_DAY = 'ks_' + crypto.randomBytes(24).toString('base64url');
const KEY_LIMITED_TOKENS = 'ks_' + crypto.randomBytes(24).toString('base64url');
const GOOGLE_KEY = 'AIzaSy' + crypto.randomBytes(30).toString('base64url').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 33);
const GOOGLE_KEY_2 = 'AIzaSy' + crypto.randomBytes(30).toString('base64url').replace(/[^A-Za-z0-9]/g, 'y').slice(0, 33);

function assertNoKey(text, key, where) {
  assert.ok(!text.includes(key), `${where}: the full key was printed`);
  for (let i = 4; i + 8 <= key.length; i++) {
    assert.ok(!text.includes(key.slice(i, i + 8)), `${where}: 8 characters of the key were printed`);
  }
}

/* ----------------------------------------------------- independent RFC 6455 test helper */

function computeAccept(key) {
  return crypto.createHash('sha1').update(String(key).trim() + WS_GUID).digest('base64');
}

function makeFrame(opcode, payload = Buffer.alloc(0), { masked = false, fin = true } = {}) {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  const len = data.length;
  let hdrLen = 2;
  if (len >= 126 && len <= 65535) hdrLen += 2;
  else if (len > 65535) hdrLen += 8;
  if (masked) hdrLen += 4;
  const out = Buffer.allocUnsafe(hdrLen + len);
  out[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    out[1] = (masked ? 0x80 : 0) | len;
  } else if (len <= 65535) {
    out[1] = (masked ? 0x80 : 0) | 126;
    out.writeUInt16BE(len, 2);
    off = 4;
  } else {
    out[1] = (masked ? 0x80 : 0) | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    off = 10;
  }
  if (masked) {
    const mask = crypto.randomBytes(4);
    mask.copy(out, off);
    off += 4;
    for (let i = 0; i < len; i++) out[off + i] = data[i] ^ mask[i & 3];
  } else {
    data.copy(out, off);
  }
  return out;
}

function createFrameReader(socket, initialBuf = Buffer.alloc(0), onFrame) {
  let buf = initialBuf && initialBuf.length ? Buffer.from(initialBuf) : Buffer.alloc(0);
  const parse = () => {
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        off = 10;
      }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload = buf.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = buf.subarray(off, off + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      buf = buf.subarray(need);
      onFrame({ fin, opcode, masked, payload });
    }
  };
  if (buf.length) parse();
  socket.on('data', (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    parse();
  });
}

function attachWsSession(socket, head, { clientSide }) {
  const frames = [];
  const messages = [];
  let fragOp = null;
  let fragParts = [];
  let closedInfo = null;
  let socketClosed = false;
  const waiters = [];
  const notify = () => {
    for (const w of waiters.splice(0)) w();
  };
  const wait = (pred, msg = 'ws condition') =>
    waitFor(() => {
      if (pred()) return true;
      return false;
    }, { timeoutMs: 4000, message: msg });

  socket.on('close', () => {
    socketClosed = true;
    notify();
  });
  socket.on('error', () => {});

  createFrameReader(socket, head, (frame) => {
    frames.push(frame);
    if (frame.opcode === 0x8) {
      const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : null;
      const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
      closedInfo = { code, reason };
      notify();
      return;
    }
    if (frame.opcode === 0x9) {
      socket.write(makeFrame(0xA, frame.payload, { masked: clientSide }));
      notify();
      return;
    }
    if (frame.opcode === 0xA) {
      notify();
      return;
    }
    if (frame.opcode === 0x1 || frame.opcode === 0x2) {
      if (frame.fin) {
        messages.push({ opcode: frame.opcode, data: frame.payload });
      } else {
        fragOp = frame.opcode;
        fragParts = [frame.payload];
      }
      notify();
      return;
    }
    if (frame.opcode === 0x0) {
      fragParts.push(frame.payload);
      if (frame.fin) {
        messages.push({ opcode: fragOp ?? 0x1, data: Buffer.concat(fragParts) });
        fragOp = null;
        fragParts = [];
      }
      notify();
    }
  });

  return {
    socket,
    frames,
    messages,
    get closed() {
      return closedInfo;
    },
    get socketClosed() {
      return socketClosed;
    },
    sendText(text, opts = {}) {
      socket.write(makeFrame(0x1, text, { masked: clientSide, ...opts }));
    },
    sendBinary(buf, opts = {}) {
      socket.write(makeFrame(0x2, buf, { masked: clientSide, ...opts }));
    },
    sendPing(payload = 'ping') {
      socket.write(makeFrame(0x9, payload, { masked: clientSide }));
    },
    sendFragmentedText(parts) {
      for (let i = 0; i < parts.length; i++) {
        const opcode = i === 0 ? 0x1 : 0x0;
        const fin = i === parts.length - 1;
        socket.write(makeFrame(opcode, parts[i], { masked: clientSide, fin }));
      }
    },
    sendFragmentedBinary(parts) {
      for (let i = 0; i < parts.length; i++) {
        const opcode = i === 0 ? 0x2 : 0x0;
        const fin = i === parts.length - 1;
        socket.write(makeFrame(opcode, parts[i], { masked: clientSide, fin }));
      }
    },
    sendClose(code = 1000, reason = '') {
      const rBuf = Buffer.from(reason, 'utf8');
      const p = Buffer.allocUnsafe(2 + rBuf.length);
      p.writeUInt16BE(code, 0);
      rBuf.copy(p, 2);
      socket.write(makeFrame(0x8, p, { masked: clientSide }));
    },
    waitMessage: (idx = 0) => wait(() => messages.length > idx, `ws message #${idx}`).then(() => messages[idx]),
    waitFrame: (pred, msg) => wait(() => frames.some(pred), msg).then(() => frames.find(pred)),
    waitClose: () => wait(() => closedInfo !== null || socketClosed, 'ws close frame or socket close').then(() => closedInfo),
    waitSocketClosed: () => wait(() => socketClosed, 'ws socket close'),
  };
}

function wsClientConnect(baseUrl, pathAndQuery, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const wsKey = crypto.randomBytes(16).toString('base64');
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: pathAndQuery,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey,
        ...headers,
      },
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          upgraded: false,
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('upgrade', (res, socket, head) => {
      const expected = computeAccept(wsKey);
      assert.equal(res.statusCode, 101);
      assert.equal(res.headers['sec-websocket-accept'], expected);
      assert.equal(res.headers['sec-websocket-extensions'], undefined, 'relay must not negotiate extensions');
      const conn = attachWsSession(socket, head, { clientSide: true });
      resolve({ upgraded: true, status: 101, headers: res.headers, conn });
    });
    req.on('error', reject);
    req.end();
  });
}

/* --------------------------------------------------------------- stub upstream */

let stubServer;
let stubPort;
let seenUpgrades = [];
let nextStubBehavior = null;

function createStubUpstream() {
  const srv = http.createServer((req, res) => {
    res.writeHead(404);
    res.end('http not used');
  });
  srv.on('upgrade', (req, socket, head) => {
    socket.allowHalfOpen = false;
    const wsKey = req.headers['sec-websocket-key'];
    const accept = computeAccept(wsKey);
    const connRecord = { url: req.url, headers: { ...req.headers }, conn: null };
    seenUpgrades.push(connRecord);

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        '\r\n',
    );
    const conn = attachWsSession(socket, head, { clientSide: false });
    connRecord.conn = conn;
    const handler = nextStubBehavior;
    nextStubBehavior = null;
    if (handler) handler(conn, connRecord);
  });
  return srv;
}

/* --------------------------------------------------------------- gateway setup */

let dir;
let server;
let base;
let usageFile;
let usage;
let gateway;
const logs = [];

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-ws-relay-'));
  stubServer = createStubUpstream();
  await new Promise((r) => stubServer.listen(0, '127.0.0.1', r));
  stubPort = stubServer.address().port;

  usageFile = path.join(dir, 'usage.jsonl');
  usage = new UsageLog(usageFile);

  const cfg = {
    auth: {
      enabled: true,
      allowQueryApiKey: true, // test (g) verifies WS still refuses ?api_key=
      keys: [
        { key: KEY_ADMIN, label: 'admin' },
        { key: KEY_SCOPED_DENY, label: 'no-gem-live', deny: ['google/gemini-blocked-by-scope'] },
        { key: KEY_DISABLED, label: 'disabled', disabled: true },
        { key: KEY_EXPIRED, label: 'expired', expires: '2020-01-01T00:00:00Z' },
        { key: KEY_LIMITED_MIN, label: 'rpm1', perMinute: 1 },
        { key: KEY_LIMITED_DAY, label: 'rpd1', perDay: 1 },
        { key: KEY_ZERO_DAY, perDay: 0 },
        { key: KEY_LIMITED_TOKENS, label: 'tpd500', tokensPerDay: 500 },
      ],
    },
    adapters: {
      'google-disabled': {
        ...structuredClone(HTTP_PROFILES.google),
        baseUrl: `http://127.0.0.1:${stubPort}/v1beta/openai`,
        liveUrl: `ws://127.0.0.1:${stubPort}`,
        apiKey: GOOGLE_KEY_2,
        disabled: true,
      },
      google: {
        ...structuredClone(HTTP_PROFILES.google),
        profile: 'google',
        baseUrl: `http://127.0.0.1:${stubPort}/v1beta/openai`,
        liveUrl: `ws://127.0.0.1:${stubPort}`,
        apiKey: GOOGLE_KEY,
        modelsOnly: true,
        models: ['gemini-2.0-flash-live-001', 'gemini-blocked-by-scope'],
      },
    },
  };

  gateway = new Gateway(cfg, { log: (m) => logs.push(m), usage });
  server = createServer(gateway, cfg, { usage, log: (m) => logs.push(m), now: () => new Date(2026, 11, 15, 12).getTime() });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => stubServer.close(r));
  await gateway?.close?.();
  fs.rmSync(dir, { recursive: true, force: true });
});

function readUsageRows() {
  if (!fs.existsSync(usageFile)) return [];
  return fs
    .readFileSync(usageFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/* ----------------------------------------------------------------------- tests */

test('google profile declares live wss endpoint and HttpAdapter enforces ws:// loopback-only liveUrl', () => {
  assert.deepEqual(HTTP_PROFILES.google.live, {
    url: 'wss://generativelanguage.googleapis.com',
    path: '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
  });
  assert.throws(
    () =>
      new HttpAdapter('g-bad', {
        ...structuredClone(HTTP_PROFILES.google),
        apiKey: GOOGLE_KEY,
        liveUrl: 'ws://generativelanguage.googleapis.com',
      }),
    /loopback/i,
  );
  const okLoopback = new HttpAdapter('g-ok', {
    ...structuredClone(HTTP_PROFILES.google),
    apiKey: GOOGLE_KEY,
    liveUrl: 'ws://127.0.0.1:9999',
  });
  assert.equal(okLoopback.liveUrl, 'ws://127.0.0.1:9999');
});

test('(a) key injection: upstream receives x-goog-api-key only, never keysmith key or query secret, and drops extensions', async () => {
  const beforeUpgrades = seenUpgrades.length;
  nextStubBehavior = (conn) => {
    conn.waitMessage(0).then(() => {
      conn.sendText(JSON.stringify({ setupComplete: {} }));
    });
  };

  const r = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: {
      Authorization: `Bearer ${KEY_ADMIN}`,
      'Sec-WebSocket-Extensions': 'permessage-deflate; client_max_window_bits',
    },
  });
  assert.equal(r.upgraded, true);
  r.conn.sendText(JSON.stringify({ setup: { model: 'models/gemini-2.0-flash-live-001' } }));
  const reply = await r.conn.waitMessage(0);
  assert.deepEqual(JSON.parse(reply.data.toString('utf8')), { setupComplete: {} });

  assert.equal(seenUpgrades.length, beforeUpgrades + 1);
  const up = seenUpgrades.at(-1);
  assert.equal(up.url, '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
  assert.equal(up.headers['x-goog-api-key'], GOOGLE_KEY);
  assert.equal(up.headers.authorization, undefined);
  assert.equal(up.headers['x-api-key'], undefined);
  assert.equal(up.headers['sec-websocket-extensions'], undefined);
  assert.equal(up.conn.frames[0].masked, true, 'frames forwarded upstream from client must remain masked');

  r.conn.sendClose(1000, 'done');
  await r.conn.waitSocketClosed();
});

test('(b) unapproved ?model= is 403 before upgrade, models/ prefix is stripped, and mismatched/bad setup closes 1008 without contacting stub', async () => {
  const beforeUpgrades = seenUpgrades.length;
  const beforeRows = readUsageRows().length;

  const badModel = await wsClientConnect(base, '/v1/live/gemini?model=gemini-unapproved', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(badModel.upgraded, false);
  assert.equal(badModel.status, 403);
  assert.equal(seenUpgrades.length, beforeUpgrades);

  const rowsAfterBad = readUsageRows();
  assert.equal(rowsAfterBad.length, beforeRows + 1);
  assert.equal(rowsAfterBad.at(-1).status, 'refused');

  // Mismatched setup.model after ?model=models/gemini-2.0-flash-live-001
  const mismatch = await wsClientConnect(base, '/v1/live/gemini?model=models/gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(mismatch.upgraded, true);
  mismatch.conn.sendText(JSON.stringify({ setup: { model: 'models/gemini-other' } }));
  const closeMismatch = await mismatch.conn.waitClose();
  assert.equal(closeMismatch?.code, 1008);
  assert.match(closeMismatch.reason, /setup\.model gemini-other does not match \?model=gemini-2\.0-flash-live-001/);
  await mismatch.conn.waitSocketClosed();
  assert.equal(seenUpgrades.length, beforeUpgrades);

  // Non-JSON first message -> 1008
  const nonJson = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(nonJson.upgraded, true);
  nonJson.conn.sendText('not json');
  const closeNonJson = await nonJson.conn.waitClose();
  assert.equal(closeNonJson?.code, 1008);
  await nonJson.conn.waitSocketClosed();
  assert.equal(seenUpgrades.length, beforeUpgrades);

  // Missing setup.model -> 1008
  const noSetupModel = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(noSetupModel.upgraded, true);
  noSetupModel.conn.sendText(JSON.stringify({ setup: {} }));
  const closeNoSetup = await noSetupModel.conn.waitClose();
  assert.equal(closeNoSetup?.code, 1008);
  await noSetupModel.conn.waitSocketClosed();
  assert.equal(seenUpgrades.length, beforeUpgrades);
});

test('(b2) Google-shaped /ws/...BidiGenerateContent path is rejected with 404', async () => {
  const beforeUpgrades = seenUpgrades.length;
  const r = await wsClientConnect(
    base,
    '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?model=gemini-2.0-flash-live-001',
    { headers: { Authorization: `Bearer ${KEY_ADMIN}` } },
  );
  assert.equal(r.upgraded, false);
  assert.equal(r.status, 404);
  assert.equal(seenUpgrades.length, beforeUpgrades);
});

test('(c) bidirectional relay, fragmented setup + ping, exact bytes, per-turn usageMetadata accounting, and unknown usage when absent', async () => {
  const beforeRows = readUsageRows().length;
  const binPayload = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01]);

  nextStubBehavior = async (conn) => {
    const setupMsg = await conn.waitMessage(0);
    assert.deepEqual(JSON.parse(setupMsg.data.toString('utf8')), { setup: { model: 'gemini-2.0-flash-live-001' } });
    conn.sendText(JSON.stringify({ setupComplete: {} }));
    // Turn 1: two usageMetadata frames (keep last: 100 / 40) then turnComplete
    conn.sendText(JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'hi' }] } }, usageMetadata: { promptTokenCount: 50, responseTokenCount: 10 } }));
    conn.sendText(JSON.stringify({ usageMetadata: { promptTokenCount: 100, responseTokenCount: 40 }, serverContent: { turnComplete: true } }));
    // Turn 2: candidatesTokenCount fallback (250 / 60) + binary frame
    conn.sendText(JSON.stringify({ serverContent: { turnComplete: true }, usageMetadata: { promptTokenCount: 250, candidatesTokenCount: 60 } }));
    conn.sendBinary(binPayload);
  };

  const r = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(r.upgraded, true);

  // Send ping during setup phase and fragmented setup frame
  r.conn.sendPing('hello-ping');
  const pong = await r.conn.waitFrame((f) => f.opcode === 0xA, 'pong');
  assert.equal(pong.payload.toString('utf8'), 'hello-ping');

  const setupJson = JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } });
  r.conn.sendFragmentedText([setupJson.slice(0, 15), setupJson.slice(15)]);

  const m0 = await r.conn.waitMessage(0);
  const m1 = await r.conn.waitMessage(1);
  const m2 = await r.conn.waitMessage(2);
  const m3 = await r.conn.waitMessage(3);
  const m4 = await r.conn.waitMessage(4);
  assert.deepEqual(JSON.parse(m0.data.toString('utf8')), { setupComplete: {} });
  assert.equal(m1.opcode, 0x1);
  assert.equal(m2.opcode, 0x1);
  assert.equal(m3.opcode, 0x1);
  assert.equal(m4.opcode, 0x2);
  assert.deepEqual(m4.data, binPayload);

  r.conn.sendClose(1000, 'bye');
  await r.conn.waitClose();
  await r.conn.waitSocketClosed();

  await waitFor(() => readUsageRows().length === beforeRows + 1, 'usage row written');
  const row = readUsageRows().at(-1);
  assert.equal(row.status, 'ok');
  assert.equal(row.route, '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
  assert.equal(row.source, 'google');
  assert.equal(row.model, 'gemini-2.0-flash-live-001');
  assert.ok(row.ms >= 0);
  assert.ok(row.bytesIn > 0);
  assert.ok(row.bytesOut > 0);
  assert.deepEqual(row.usage, { input: 350, output: 100, cacheRead: 0, cacheWrite: 0 });

  // Second session with NO usageMetadata -> usage stays null (unknown)
  nextStubBehavior = async (conn) => {
    await conn.waitMessage(0);
    conn.sendText(JSON.stringify({ setupComplete: {} }));
  };
  const r2 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { 'x-api-key': KEY_ADMIN },
  });
  assert.equal(r2.upgraded, true);
  r2.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));
  await r2.conn.waitMessage(0);
  r2.conn.sendClose(1000);
  await r2.conn.waitSocketClosed();
  await waitFor(() => readUsageRows().length === beforeRows + 2, 'second usage row written');
  const row2 = readUsageRows().at(-1);
  assert.equal(row2.status, 'ok');
  assert.equal(row2.usage, null);
});

test('(d) client drops mid-session: upstream closes promptly and one client_gone usage row is written', async () => {
  const beforeRows = readUsageRows().length;
  let stubConn;
  nextStubBehavior = async (conn) => {
    stubConn = conn;
    await conn.waitMessage(0);
    conn.sendText(JSON.stringify({ setupComplete: {} }));
  };

  const r = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(r.upgraded, true);
  r.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));
  await r.conn.waitMessage(0);

  r.conn.socket.destroy();
  await stubConn.waitSocketClosed();
  await waitFor(() => readUsageRows().length === beforeRows + 1, 'client_gone row written');
  const row = readUsageRows().at(-1);
  assert.equal(row.status, 'client_gone');
});

test('(e) upstream drops mid-session: client receives close 1011 and one upstream_error usage row is written', async () => {
  const beforeRows = readUsageRows().length;
  nextStubBehavior = async (conn) => {
    await conn.waitMessage(0);
    conn.sendText(JSON.stringify({ setupComplete: {} }));
    setTimeout(() => conn.socket.destroy(), 30);
  };

  const r = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(r.upgraded, true);
  r.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));
  await r.conn.waitMessage(0);

  const closeInfo = await r.conn.waitClose();
  assert.equal(closeInfo?.code, 1011);
  await r.conn.waitSocketClosed();
  await waitFor(() => readUsageRows().length === beforeRows + 1, 'upstream_error row written');
  const row = readUsageRows().at(-1);
  assert.equal(row.status, 'upstream_error');
});

test('(f) non-direct loopback (x-forwarded-for / cf-connecting-ip) is refused with 403 before upgrade', async () => {
  const beforeUpgrades = seenUpgrades.length;
  const r1 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}`, 'x-forwarded-for': '203.0.113.5' },
  });
  assert.equal(r1.upgraded, false);
  assert.equal(r1.status, 403);

  const r2 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}`, 'cf-connecting-ip': '203.0.113.5' },
  });
  assert.equal(r2.upgraded, false);
  assert.equal(r2.status, 403);
  assert.equal(seenUpgrades.length, beforeUpgrades);
});

test('(g) missing, wrong, or query-string keysmith key is refused with 401 before upgrade', async () => {
  const beforeUpgrades = seenUpgrades.length;
  const noKey = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001');
  assert.equal(noKey.upgraded, false);
  assert.equal(noKey.status, 401);

  const wrongKey = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: 'Bearer ks_wrongwrongwrongwrongwrongwrong' },
  });
  assert.equal(wrongKey.upgraded, false);
  assert.equal(wrongKey.status, 401);

  const queryKey = await wsClientConnect(base, `/v1/live/gemini?model=gemini-2.0-flash-live-001&api_key=${KEY_ADMIN}`);
  assert.equal(queryKey.upgraded, false);
  assert.equal(queryKey.status, 401);

  assert.equal(seenUpgrades.length, beforeUpgrades);
});

test('(h) missing or empty ?model= query parameter returns 400 before upgrade', async () => {
  const beforeUpgrades = seenUpgrades.length;
  for (const p of ['/v1/live/gemini', '/v1/live/gemini?model=', '/v1/live/gemini?model=models/']) {
    const r = await wsClientConnect(base, p, { headers: { Authorization: `Bearer ${KEY_ADMIN}` } });
    assert.equal(r.upgraded, false);
    assert.equal(r.status, 400, `expected 400 for ${p}`);
  }
  assert.equal(seenUpgrades.length, beforeUpgrades);
});

test('a zero daily key cap refuses a WebSocket upgrade without a retry or a cap in the body', async () => {
  const beforeUpgrades = seenUpgrades.length;
  const r = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ZERO_DAY}` },
  });
  assert.equal(r.upgraded, false);
  assert.equal(r.status, 402);
  assert.equal(r.headers['retry-after'], undefined);
  assert.equal(r.headers['x-keysmith-limit'], '0 requests/day');
  assert.equal(JSON.parse(r.body).error.type, 'quota_exceeded_error');
  assert.doesNotMatch(r.body, /\d/);
  assert.equal(opencodeRetries(r.status, r.body), false);
  assert.equal(seenUpgrades.length, beforeUpgrades);
});

test('key scope deny, disabled, expired, perMinute, and perDay limits are enforced before upgrade', async () => {
  const beforeUpgrades = seenUpgrades.length;

  const denied = await wsClientConnect(base, '/v1/live/gemini?model=gemini-blocked-by-scope', {
    headers: { Authorization: `Bearer ${KEY_SCOPED_DENY}` },
  });
  assert.equal(denied.upgraded, false);
  assert.equal(denied.status, 403);

  const disabled = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_DISABLED}` },
  });
  assert.equal(disabled.upgraded, false);
  assert.equal(disabled.status, 403);

  const expired = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_EXPIRED}` },
  });
  assert.equal(expired.upgraded, false);
  assert.equal(expired.status, 401);

  assert.equal(seenUpgrades.length, beforeUpgrades);

  // perMinute: 1 -> first session succeeds, second returns 429
  nextStubBehavior = async (conn) => {
    await conn.waitMessage(0);
    conn.sendText(JSON.stringify({ setupComplete: {} }));
  };
  const m1 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_LIMITED_MIN}` },
  });
  assert.equal(m1.upgraded, true);
  m1.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));
  await m1.conn.waitMessage(0);
  m1.conn.sendClose(1000);
  await m1.conn.waitSocketClosed();

  const m2 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_LIMITED_MIN}` },
  });
  assert.equal(m2.upgraded, false);
  assert.equal(m2.status, 429);
  assert.ok(m2.headers['retry-after']);

  // perDay: 1 -> first session succeeds, second returns 402
  nextStubBehavior = async (conn) => {
    await conn.waitMessage(0);
    conn.sendText(JSON.stringify({ setupComplete: {} }));
  };
  const d1 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_LIMITED_DAY}` },
  });
  assert.equal(d1.upgraded, true);
  d1.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));
  await d1.conn.waitMessage(0);
  d1.conn.sendClose(1000);
  await d1.conn.waitSocketClosed();

  const d2 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_LIMITED_DAY}` },
  });
  assert.equal(d2.upgraded, false);
  assert.equal(d2.status, 402);
  assert.equal(d2.headers['retry-after'], undefined);
});

test('binary upstream frames: usageMetadata populates usage row and key token count uses real value', async () => {
  const beforeRows = readUsageRows().length;
  const audioChunk = Buffer.alloc(8192);
  for (let i = 0; i < audioChunk.length; i += 4) {
    audioChunk[i] = 0x00;
    audioChunk[i + 1] = 0x01;
    audioChunk[i + 2] = 0xde;
    audioChunk[i + 3] = 0xad;
  }
  const setupCompleteBuf = Buffer.from(JSON.stringify({ setupComplete: {} }), 'utf8');
  const usageBuf1 = Buffer.from(
    JSON.stringify({
      usageMetadata: { promptTokenCount: 120, responseTokenCount: 47 },
      serverContent: { turnComplete: true },
    }),
    'utf8',
  );

  nextStubBehavior = async (conn) => {
    await conn.waitMessage(0);
    conn.sendBinary(setupCompleteBuf);
    conn.sendBinary(audioChunk);
    conn.sendBinary(usageBuf1);
  };

  const r1 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_LIMITED_TOKENS}` },
  });
  assert.equal(r1.upgraded, true);
  r1.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));

  const m0 = await r1.conn.waitMessage(0);
  const m1 = await r1.conn.waitMessage(1);
  const m2 = await r1.conn.waitMessage(2);
  assert.equal(m0.opcode, 0x2);
  assert.equal(Buffer.compare(m0.data, setupCompleteBuf), 0);
  assert.equal(m1.opcode, 0x2);
  assert.equal(Buffer.compare(m1.data, audioChunk), 0);
  assert.equal(m2.opcode, 0x2);
  assert.equal(Buffer.compare(m2.data, usageBuf1), 0);

  r1.conn.sendClose(1000, 'done');
  await r1.conn.waitClose();
  await r1.conn.waitSocketClosed();

  await waitFor(() => readUsageRows().length === beforeRows + 1, 'binary usage row 1 written');
  const row1 = readUsageRows().at(-1);
  assert.equal(row1.status, 'ok');
  assert.deepEqual(row1.usage, { input: 120, output: 47, cacheRead: 0, cacheWrite: 0 });

  const usageRes1 = await fetch(`${base}/v1/keysmith/usage`, {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(usageRes1.status, 200);
  const usageJson1 = await usageRes1.json();
  const d1 = usageJson1.daily.find((x) => x.label === 'tpd500');
  assert.ok(d1, 'tpd500 entry present in daily usage');
  assert.equal(d1.tokens, 167);
  assert.equal(d1.tokensEstimated, false);

  // Session 2 is admitted (167 < 500; byte estimate of 8192B audio would have exceeded 500)
  // and pushes cumulative tokens to 567 >= 500.
  const usageBuf2 = Buffer.from(
    JSON.stringify({
      usageMetadata: { promptTokenCount: 300, responseTokenCount: 100 },
      serverContent: { turnComplete: true },
    }),
    'utf8',
  );
  nextStubBehavior = async (conn) => {
    await conn.waitMessage(0);
    conn.sendBinary(setupCompleteBuf);
    conn.sendBinary(usageBuf2);
  };

  const r2 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_LIMITED_TOKENS}` },
  });
  assert.equal(r2.upgraded, true);
  r2.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));
  await r2.conn.waitMessage(0);
  await r2.conn.waitMessage(1);
  r2.conn.sendClose(1000, 'done');
  await r2.conn.waitClose();
  await r2.conn.waitSocketClosed();

  await waitFor(() => readUsageRows().length === beforeRows + 2, 'binary usage row 2 written');
  const row2 = readUsageRows().at(-1);
  assert.equal(row2.status, 'ok');
  assert.deepEqual(row2.usage, { input: 300, output: 100, cacheRead: 0, cacheWrite: 0 });

  const usageRes2 = await fetch(`${base}/v1/keysmith/usage`, {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(usageRes2.status, 200);
  const usageJson2 = await usageRes2.json();
  const d2 = usageJson2.daily.find((x) => x.label === 'tpd500');
  assert.equal(d2.tokens, 567);
  assert.equal(d2.tokensEstimated, false);

  // Session 3 is refused because real token count reached 567 >= 500.
  const r3 = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_LIMITED_TOKENS}` },
  });
  assert.equal(r3.upgraded, false);
  assert.equal(r3.status, 402);
  assert.equal(r3.headers['retry-after'], undefined);
  assert.equal(r3.headers['x-keysmith-limit'], '500 tokens/day');
  assert.equal(opencodeRetries(r3.status, r3.body), false);
});

test('fragmented binary upstream frames: usageMetadata across continuation frames is read and relayed byte-for-byte', async () => {
  const beforeRows = readUsageRows().length;
  const setupCompleteBuf = Buffer.from(JSON.stringify({ setupComplete: {} }), 'utf8');
  const turn1 = Buffer.from(
    JSON.stringify({
      usageMetadata: { promptTokenCount: 80, responseTokenCount: 35 },
      serverContent: { turnComplete: true },
    }),
    'utf8',
  );
  const turn2 = Buffer.from(
    JSON.stringify({
      usageMetadata: { promptTokenCount: 20, responseTokenCount: 15 },
      serverContent: { turnComplete: true },
    }),
    'utf8',
  );
  const turn2WithLeadWs = Buffer.concat([Buffer.from('  ', 'utf8'), turn2]);

  nextStubBehavior = async (conn) => {
    await conn.waitMessage(0);
    conn.sendBinary(setupCompleteBuf);
    conn.sendFragmentedBinary([turn1.subarray(0, 24), turn1.subarray(24)]);
    conn.sendFragmentedBinary([Buffer.from('  ', 'utf8'), turn2.subarray(0, 20), turn2.subarray(20)]);
  };

  const r = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(r.upgraded, true);
  r.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));

  const m0 = await r.conn.waitMessage(0);
  const m1 = await r.conn.waitMessage(1);
  const m2 = await r.conn.waitMessage(2);
  assert.equal(m0.opcode, 0x2);
  assert.equal(Buffer.compare(m0.data, setupCompleteBuf), 0);
  assert.equal(m1.opcode, 0x2);
  assert.equal(Buffer.compare(m1.data, turn1), 0);
  assert.equal(m2.opcode, 0x2);
  assert.equal(Buffer.compare(m2.data, turn2WithLeadWs), 0);

  assert.ok(r.conn.frames.some((f) => f.opcode === 0x2 && f.fin === false));
  assert.ok(r.conn.frames.some((f) => f.opcode === 0x0 && f.fin === true));

  r.conn.sendClose(1000, 'bye');
  await r.conn.waitClose();
  await r.conn.waitSocketClosed();

  await waitFor(() => readUsageRows().length === beforeRows + 1, 'fragmented binary usage row written');
  const row = readUsageRows().at(-1);
  assert.equal(row.status, 'ok');
  assert.deepEqual(row.usage, { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 });
});

test('large non-JSON binary frames are relayed unchanged and do not break later usage reading', async () => {
  const beforeRows = readUsageRows().length;
  const setupCompleteBuf = Buffer.from(JSON.stringify({ setupComplete: {} }), 'utf8');
  const largeBin = Buffer.alloc(2 * 1024 * 1024 + 4096, 0xab);
  largeBin[0] = 0xde;
  largeBin[largeBin.length - 1] = 0xef;
  const badBraceBin = Buffer.from([0x7b, 0xff, 0x00, 0xfe, 0x01]);
  const fragAudioA = Buffer.alloc(64 * 1024, 0xcc);
  const fragAudioB = Buffer.alloc(64 * 1024, 0xdd);
  const fragAudio = Buffer.concat([fragAudioA, fragAudioB]);
  const fragOverflowA = Buffer.concat([Buffer.from('{', 'utf8'), Buffer.alloc(1024 * 1024 + 1024, 0x61)]);
  const fragOverflowB = Buffer.alloc(1024 * 1024 + 1024, 0x62);
  const fragOverflow = Buffer.concat([fragOverflowA, fragOverflowB]);
  const validBinUsage = Buffer.from(
    JSON.stringify({
      usageMetadata: { promptTokenCount: 90, responseTokenCount: 30 },
      serverContent: { turnComplete: true },
    }),
    'utf8',
  );
  const validTextUsage = JSON.stringify({
    usageMetadata: { promptTokenCount: 10, responseTokenCount: 5 },
    serverContent: { turnComplete: true },
  });

  nextStubBehavior = async (conn) => {
    await conn.waitMessage(0);
    conn.sendBinary(setupCompleteBuf);
    conn.sendBinary(largeBin);
    conn.sendBinary(badBraceBin);
    conn.sendFragmentedBinary([fragAudioA, fragAudioB]);
    conn.sendFragmentedBinary([fragOverflowA, fragOverflowB]);
    conn.sendBinary(validBinUsage);
    conn.sendText(validTextUsage);
  };

  const r = await wsClientConnect(base, '/v1/live/gemini?model=gemini-2.0-flash-live-001', {
    headers: { Authorization: `Bearer ${KEY_ADMIN}` },
  });
  assert.equal(r.upgraded, true);
  r.conn.sendText(JSON.stringify({ setup: { model: 'gemini-2.0-flash-live-001' } }));

  const m0 = await r.conn.waitMessage(0);
  const m1 = await r.conn.waitMessage(1);
  const m2 = await r.conn.waitMessage(2);
  const m3 = await r.conn.waitMessage(3);
  const m4 = await r.conn.waitMessage(4);
  const m5 = await r.conn.waitMessage(5);
  const m6 = await r.conn.waitMessage(6);

  assert.equal(m0.opcode, 0x2);
  assert.equal(Buffer.compare(m0.data, setupCompleteBuf), 0);
  assert.equal(m1.opcode, 0x2);
  assert.equal(Buffer.compare(m1.data, largeBin), 0);
  assert.equal(m2.opcode, 0x2);
  assert.equal(Buffer.compare(m2.data, badBraceBin), 0);
  assert.equal(m3.opcode, 0x2);
  assert.equal(Buffer.compare(m3.data, fragAudio), 0);
  assert.equal(m4.opcode, 0x2);
  assert.equal(Buffer.compare(m4.data, fragOverflow), 0);
  assert.equal(m5.opcode, 0x2);
  assert.equal(Buffer.compare(m5.data, validBinUsage), 0);
  assert.equal(m6.opcode, 0x1);
  assert.equal(m6.data.toString('utf8'), validTextUsage);

  r.conn.sendClose(1000, 'bye');
  await r.conn.waitClose();
  await r.conn.waitSocketClosed();

  await waitFor(() => readUsageRows().length === beforeRows + 1, 'large binary relay usage row written');
  const row = readUsageRows().at(-1);
  assert.equal(row.status, 'ok');
  assert.deepEqual(row.usage, { input: 100, output: 35, cacheRead: 0, cacheWrite: 0 });
});

test('(i) no provider key, keysmith key, or query string ever appears in logs or usage.jsonl', () => {
  const logText = logs.join('\n');
  const usageText = fs.existsSync(usageFile) ? fs.readFileSync(usageFile, 'utf8') : '';
  for (const secret of [GOOGLE_KEY, GOOGLE_KEY_2, KEY_ADMIN, KEY_SCOPED_DENY, KEY_DISABLED, KEY_EXPIRED, KEY_LIMITED_MIN, KEY_LIMITED_DAY, KEY_LIMITED_TOKENS]) {
    assertNoKey(logText, secret, 'server logs');
    assertNoKey(usageText, secret, 'usage.jsonl');
  }
  assert.ok(!logText.includes('?model='), 'server logs must not log query strings');
  assert.ok(!logText.includes('api_key='), 'server logs must not log api_key query strings');
});

test('K10 (round 6): the live usage row names the model the stub received, and a scoped key at a $0 cap is refused before any connection', async (t) => {
  const local = [];
  const wsRig = async (cfg) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-ws-k10-'));
    const file = path.join(d, 'usage.jsonl');
    const u = new UsageLog(file, { now: () => Date.parse('2026-12-15T12:00:00Z') });
    const g = new Gateway(cfg, { usage: u, log: () => {} });
    const s = createServer(g, cfg, { usage: u, log: () => {} });
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    local.push(async () => {
      await new Promise((r) => s.close(r));
      await g.close?.();
      fs.rmSync(d, { recursive: true, force: true });
    });
    return {
      base: `http://127.0.0.1:${s.address().port}`,
      rows: () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [],
    };
  };
  t.after(async () => { for (const fn of local.reverse()) await fn(); });

  const priced = { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1, cacheWrite1h: 2 };
  const KEY_LIVE = 'ks_' + crypto.randomBytes(24).toString('base64url');
  const KEY_SCOPED = 'ks_' + crypto.randomBytes(24).toString('base64url');
  const googleLive = { ...structuredClone(HTTP_PROFILES.google), profile: 'google', baseUrl: `http://127.0.0.1:${stubPort}/v1beta/openai`, liveUrl: `ws://127.0.0.1:${stubPort}` };

  const live = await wsRig({
    auth: { enabled: true, keys: [{ key: KEY_LIVE, label: 'live' }] },
    adapters: { livep: { ...googleLive, apiKey: crypto.randomBytes(12).toString('hex'), modelMap: { 'live-client-priced': 'mapped-unpriced' } } },
    limits: { spend: { livep: 5 } },
    pricing: { 'livep/live-client-priced': priced },
  });

  let received = null;
  nextStubBehavior = async (conn) => {
    const setup = await conn.waitMessage(0);
    received = JSON.parse(setup.data.toString('utf8'));
    conn.sendText(JSON.stringify({ setupComplete: {} }));
  };
  const sent = await wsClientConnect(live.base, '/v1/live/gemini?model=live-client-priced', { headers: { Authorization: `Bearer ${KEY_LIVE}` } });
  assert.equal(sent.upgraded, true);
  sent.conn.sendText(JSON.stringify({ setup: { model: 'live-client-priced' } }));
  assert.deepEqual(JSON.parse((await sent.conn.waitMessage(0)).data.toString('utf8')), { setupComplete: {} });
  sent.conn.sendClose(1000, 'done');
  await sent.conn.waitSocketClosed();
  await waitFor(() => live.rows().length === 1, 'the live usage row');
  const row = live.rows().at(-1);
  assert.equal(row.model, 'live-client-priced');
  assert.equal(row.model, received.setup.model, 'the row names the model the stub received');
  assert.notEqual(row.model, 'mapped-unpriced', 'the map target did not name the row');

  const beforeUpgrades = seenUpgrades.length;
  const zero = await wsRig({
    auth: { enabled: true, keys: [{ key: KEY_SCOPED, label: 'scoped', allow: ['livezero'] }] },
    adapters: { livezero: { ...googleLive, apiKey: crypto.randomBytes(12).toString('hex') } },
    limits: { spend: { livezero: 0 } },
    pricing: { 'livezero/live-zero-client': priced },
  });
  const refused = await wsClientConnect(zero.base, '/v1/live/gemini?model=live-zero-client', { headers: { Authorization: `Bearer ${KEY_SCOPED}` } });
  assert.equal(refused.upgraded, false);
  assert.equal(refused.status, 402);
  assert.equal(refused.headers['retry-after'], undefined);
  assert.equal(refused.headers['x-keysmith-limit'], undefined);
  assert.match(JSON.parse(refused.body).error.message, /spend cap reached for adapter "livezero"/);
  assert.doesNotMatch(refused.body, /spent \$/);
  assert.equal(seenUpgrades.length, beforeUpgrades, 'the stub saw no connection');
});

test('FAB-5758: each turn of a session is counted once, whatever its report holds', () => {
  const c = (input, output, more) => ({ input, output, cacheRead: 0, cacheWrite: 0, ...more });
  const done = { serverContent: { turnComplete: true } };
  const answer = { serverContent: { modelTurn: { parts: [{ text: 'ok' }] } } };
  const cut = { serverContent: { interrupted: true } };
  const call = { toolCall: { functionCalls: [] } };
  const says = (promptTokenCount, responseTokenCount, more) => ({ usageMetadata: { promptTokenCount, responseTokenCount, ...more } });
  const total = { usageMetadata: { totalTokenCount: 30 } };
  const silent = 'a turn reported no token counts';
  const around = 'a turn reported tokens before and after a tool call';
  for (const [name, frames, want] of [
    ['two turns, the second with only a total', [says(100, 40), done, total, done], c(100, 40, { unsplit: 30 })],
    ['a total, then its split in the same turn', [total, says(20, 10), done], c(20, 10)],
    ['a report that comes after its turn', [done, says(100, 40), done, says(250, 60)], c(350, 100)],
    ['thoughts and the cache', [says(10, 5, { thoughtsTokenCount: 3, cachedContentTokenCount: 4 }), done], c(10, 8, { cacheRead: 4, reasoning: 3 })],
    ['a malformed report between two good ones', [says(100, 40), done, says(8, -1), done, says(250, 60), done], c(358, 100, { reason: 'a token count was malformed' })],
    ['a silent turn beside a counted one', [answer, says(100, 40), done, answer, done], c(100, 40, { reason: silent })],
    ['a turn that is cut before its report', [answer, says(100, 40), done, answer], c(100, 40, { reason: silent })],
    ['a report that comes after its turn, then an answer', [answer, done, says(100, 40), answer, says(250, 60), done], c(350, 100)],
    ['the same before a smaller one that calls a tool', [answer, done, says(100, 40), call, says(50, 20), done], c(150, 60)],
    ['an interrupted turn that is never said to be complete', [answer, says(100, 40), cut, answer, says(150, 50), done], c(250, 90)],
    ['an interrupted turn, its end and its report after it', [answer, cut, says(100, 40), done, answer, says(150, 50), done], c(250, 90)],
    ['an interrupted turn that did not report', [answer, cut, answer, says(150, 50), done], c(150, 50, { reason: silent })],
    ['a turn that reports on both sides of a tool call', [call, says(100, 40), answer, says(150, 50), done], c(150, 50, { reason: around })],
    ['the same around a call that was cancelled', [answer, says(100, 40), call, { toolCallCancellation: { ids: ['1'] } }, answer, says(150, 50), done], c(150, 50, { reason: around })],
    ['a tool call in a turn that reports once', [answer, call, answer, says(90, 30), says(150, 50), done], c(150, 50)],
    ['a tool call before the first of several reports', [answer, call, answer, says(90, 30), answer, says(150, 50), done], c(150, 50)],
    ['an interruption when nothing is being answered', [answer, says(100, 40), done, cut, done, answer, says(150, 50), done], c(250, 90, { reason: silent })],
    ['no report at all', [answer, done], null],
  ]) {
    const tracker = createUsageTracker();
    for (const frame of [null, 'FAKE', ...frames]) tracker.onMessage(frame);
    assert.deepEqual(tracker.finalize(), want, name);
  }
});

test('FAB-5758: a session is in its row and on its counters once; one that never reached its source cost nothing', async () => {
  const key = 'ks_FAKE_ws_usage';
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-ws-usage-'));
  const file = path.join(d, 'usage.jsonl');
  const now = Date.parse('2026-12-15T12:00:00Z');
  const pricing = { 'live/*': { input: 1000, output: 500 } };
  const cfg = {
    auth: { enabled: true, keys: [{ key, label: 'live', tokensPerDay: 1e6 }] },
    pricing,
    adapters: { live: { ...structuredClone(HTTP_PROFILES.google), profile: 'google', baseUrl: `http://127.0.0.1:${stubPort}/v1beta/openai`, liveUrl: `ws://127.0.0.1:${stubPort}`, apiKey: 'FAKE-live' } },
  };
  const start = async () => {
    const log = new UsageLog(file, { pricing, now: () => now });
    const g = new Gateway(cfg, { usage: log, log: () => {}, now: () => now });
    const s = createServer(g, cfg, { usage: log, log: () => {}, now: () => now });
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${s.address().port}`;
    const tokens = async () => (await (await fetch(`${url}/v1/keysmith/usage`, { headers: { authorization: `Bearer ${key}` } })).json()).daily[0].tokens;
    return { log, url, tokens, close: async () => { s.closeAllConnections(); await new Promise((r) => s.close(r)); await g.close?.(); } };
  };
  const first = await start();
  try {
    nextStubBehavior = async (conn) => {
      await conn.waitMessage(0);
      conn.sendText(JSON.stringify({ usageMetadata: { promptTokenCount: 100, responseTokenCount: 40 }, serverContent: { turnComplete: true } }));
      conn.sendText('{"usageMetadata": FAKE');
      conn.sendText(JSON.stringify({ usageMetadata: { totalTokenCount: 30 }, serverContent: { turnComplete: true } }));
    };
    const r = await wsClientConnect(first.url, '/v1/live/gemini?model=m', { headers: { Authorization: `Bearer ${key}` } });
    r.conn.sendText(JSON.stringify({ setup: { model: 'm' } }));
    await r.conn.waitMessage(2);
    r.conn.sendClose(1000, 'bye');
    await r.conn.waitSocketClosed();
    await waitFor(() => first.log.readAll().length === 1, 'the row of the session');
    const [row] = first.log.readAll();
    const reason = 'the usage report could not be read';
    assert.deepEqual([row.usage, row.usageReason, row.cost], [{ input: 100, output: 40, cacheRead: 0, cacheWrite: 0, unsplit: 30 }, reason, { usd: 0.12, basis: 'metered', partial: true, limitUsd: 0.15, reason }]);
    assert.deepEqual([await first.tokens(), first.log.spendFor({ adapter: 'live' })], [170, 0.15]);

    // The client says goodbye before its setup is whole: the source was never asked.
    const early = await wsClientConnect(first.url, '/v1/live/gemini?model=m', { headers: { Authorization: `Bearer ${key}` } });
    early.conn.sendClose(1000, 'bye');
    await early.conn.waitSocketClosed();
    await waitFor(() => first.log.readAll().length === 2, 'the row of the second session');
    const gone = first.log.readAll()[1];
    assert.deepEqual([gone.usage, gone.cost], [{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { usd: 0, basis: 'metered' }]);
  } finally {
    await first.close();
  }
  const second = await start();
  try {
    assert.deepEqual([await second.tokens(), second.log.spendFor({ adapter: 'live' })], [170, 0.15], 'after a restart');
  } finally {
    await second.close();
    fs.rmSync(d, { recursive: true, force: true });
  }
});
