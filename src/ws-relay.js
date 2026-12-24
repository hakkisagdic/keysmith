import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { dataPolicyAllows } from './data-policy.js';
import { HTTP_PROFILES, httpProfileFor } from './profiles.js';
import { isKeyExpired, requestDecision } from './keys.js';
import { redactSecrets, registerSecrets } from './redact.js';
import { hostOf } from './usage.js';
import { fromFrame, mergeReports, sumUsage, unknownUsage, zeroUsage } from './leg-usage.js';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const LIVE_UPGRADE_PATH = '/v1/live/gemini';

const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const MAX_SETUP_BYTES = 1024 * 1024;
const MAX_USAGE_JSON_BYTES = 2 * 1024 * 1024;
const CLOSE_GRACE_MS = 200;
const REJECT_DESTROY_MS = 250;
const CLOSED_CHECK_MS = 1_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const RESERVED_CLOSE_CODES = new Set([1005, 1006, 1015]);

/**
 * Compute RFC 6455 `Sec-WebSocket-Accept` from a client `Sec-WebSocket-Key`.
 */
export function wsAccept(key) {
  return crypto
    .createHash('sha1')
    .update(String(key ?? '').trim() + WS_GUID)
    .digest('base64');
}

function validWireCloseCode(code) {
  return Number.isInteger(code) && code >= 1000 && code <= 4999 && !RESERVED_CLOSE_CODES.has(code);
}

function isNormalClose(code) {
  return code === null || code === 1000 || code === 1001;
}

/**
 * Encode an RFC 6455 Close frame payload: 2-byte big-endian code plus UTF-8 reason
 * redacted and truncated to at most 123 bytes without splitting multi-byte sequences.
 */
export function encodeClosePayload(code = 1000, reason = '') {
  const wireCode = validWireCloseCode(code) ? code : 1000;
  const safeReason = redactSecrets(String(reason || ''));
  let reasonBuf = Buffer.from(safeReason, 'utf8');
  if (reasonBuf.length > 123) {
    let end = 123;
    while (end > 0 && (reasonBuf[end] & 0xc0) === 0x80) end--;
    reasonBuf = reasonBuf.subarray(0, end);
  }
  const out = Buffer.allocUnsafe(2 + reasonBuf.length);
  out.writeUInt16BE(wireCode, 0);
  reasonBuf.copy(out, 2);
  return out;
}

/**
 * Encode one RFC 6455 WebSocket frame.
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0), { masked = false, fin = true } = {}) {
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

/**
 * Incremental O(N) RFC 6455 frame parser. Supports stopping mid-chunk when `onFrame`
 * returns `false` and draining unparsed trailing bytes for pipelined handoff.
 */
export class WsFrameParser {
  constructor() {
    this._buf = Buffer.alloc(0);
  }

  push(chunk, onFrame) {
    if (chunk && chunk.length) {
      this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : Buffer.from(chunk);
    }
    const buf = this._buf;
    let pos = 0;

    while (pos + 2 <= buf.length) {
      const b0 = buf[pos];
      const b1 = buf[pos + 1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      if (rsv !== 0) {
        const err = new Error('unsupported WebSocket RSV bits');
        err.wsCloseCode = 1002;
        throw err;
      }
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let hdrEnd = pos + 2;

      if (payloadLen === 126) {
        if (hdrEnd + 2 > buf.length) break;
        payloadLen = buf.readUInt16BE(hdrEnd);
        hdrEnd += 2;
      } else if (payloadLen === 127) {
        if (hdrEnd + 8 > buf.length) break;
        if ((buf[hdrEnd] & 0x80) !== 0) {
          const err = new Error('invalid 64-bit WebSocket payload length');
          err.wsCloseCode = 1002;
          throw err;
        }
        const bigLen = buf.readBigUInt64BE(hdrEnd);
        if (bigLen > BigInt(MAX_FRAME_BYTES)) {
          const err = new Error('WebSocket frame too large');
          err.wsCloseCode = 1009;
          throw err;
        }
        payloadLen = Number(bigLen);
        hdrEnd += 8;
      }

      if (payloadLen > MAX_FRAME_BYTES) {
        const err = new Error('WebSocket frame too large');
        err.wsCloseCode = 1009;
        throw err;
      }

      if (opcode >= 0x8 && (!fin || payloadLen > 125)) {
        const err = new Error('invalid WebSocket control frame');
        err.wsCloseCode = 1002;
        throw err;
      }

      const maskLen = masked ? 4 : 0;
      const frameEnd = hdrEnd + maskLen + payloadLen;
      if (frameEnd > buf.length) break;

      const rawFrame = Buffer.from(buf.subarray(pos, frameEnd));
      const maskOff = hdrEnd;
      const payloadOff = hdrEnd + maskLen;
      const frame = {
        fin,
        rsv,
        opcode,
        masked,
        payloadLen,
        rawFrame,
        getPayload() {
          if (!masked) return Buffer.from(buf.subarray(payloadOff, frameEnd));
          const mask = buf.subarray(maskOff, maskOff + 4);
          const out = Buffer.allocUnsafe(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            out[i] = buf[payloadOff + i] ^ mask[i & 3];
          }
          return out;
        },
      };

      pos = frameEnd;
      if (onFrame(frame) === false) break;
    }

    this._buf = pos < buf.length ? Buffer.from(buf.subarray(pos)) : Buffer.alloc(0);
  }

  drainRemainder() {
    const rest = this._buf;
    this._buf = Buffer.alloc(0);
    return rest;
  }
}

/**
 * Validate a live WebSocket upstream URL (`wss://` always; `ws://` only for loopback).
 */
export function parseLiveUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'live URL is missing' };
  }
  const trimmed = rawUrl.trim();
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'live URL is invalid' };
  }
  if (u.protocol !== 'wss:' && u.protocol !== 'ws:') {
    return { ok: false, reason: 'live URL must use wss:// or ws://' };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (u.protocol === 'ws:' && !LOOPBACK_HOSTS.has(host)) {
    return { ok: false, reason: 'plain ws:// live URL is only allowed for loopback hosts' };
  }
  const isTls = u.protocol === 'wss:';
  const port = u.port ? Number(u.port) : isTls ? 443 : 80;
  return {
    ok: true,
    url: trimmed,
    isTls,
    hostname: u.hostname.replace(/^\[|\]$/g, ''),
    port,
    pathname: u.pathname,
    hostHeader: u.host,
  };
}

/**
 * Resolve the first enabled HTTP adapter in source order whose profile is `google`
 * and which declares a live WebSocket endpoint.
 */
export function findGoogleLiveSource(gateway, cfg) {
  const entries = gateway?.adapters?.entries?.();
  if (!entries) return null;
  for (const [id, adapter] of entries) {
    if (!adapter || adapter.disabled === true || adapter.kind !== 'http' || gateway.closedError?.(adapter)) continue;
    const raw = cfg?.adapters && Object.hasOwn(cfg.adapters, id) ? cfg.adapters[id] : null;
    const inferred = httpProfileFor(id, { ...raw, baseUrl: adapter.baseUrl });
    const isGoogle =
      adapter.profile === 'google' ||
      raw?.profile === 'google' ||
      inferred === HTTP_PROFILES.google ||
      (adapter.live && adapter.live.path === HTTP_PROFILES.google.live.path);
    if (!isGoogle) continue;
    if (adapter.live === false || raw?.live === false) continue;

    const liveDecl = adapter.live || raw?.live || inferred?.live || null;
    const liveUrl = adapter.liveUrl || raw?.liveUrl || liveDecl?.url || null;
    const livePath = liveDecl?.path || null;
    if (!liveUrl || !livePath) continue;

    return {
      id,
      adapter,
      liveUrl,
      livePath,
      parsedUrl: parseLiveUrl(liveUrl),
    };
  }
  return null;
}

/**
 * What a Gemini Live session used: each turn's reports together, the turns added up. Null when none reported; a turn
 * that did not, beside one that did, leaves the sum marked. A turn ends at `turnComplete`, or when it was `interrupted`
 * and the next one begins; a report that comes after the end of a turn that gave none is that turn's. Google does not
 * say whether a report after a tool call holds the tokens of the one before it: the larger stands, and is marked.
 */
export function createUsageTracker() {
  let session = null;
  let silent = false; // a turn before `turn` gave no report
  let turn = null; // the last turn: { usage, state: 'running' | 'interrupted' | 'complete', called, apart }
  const close = () => {
    if (!turn) return;
    session = sumUsage(session, turn.usage);
    silent ||= !turn.usage;
    turn = null;
  };
  return {
    onMessage(obj) {
      const said = fromFrame(obj, { dialect: 'gemini-live' });
      const { modelTurn, turnComplete, interrupted } = obj?.serverContent || {};
      const begins = !!(modelTurn || obj?.toolCall);
      const next = begins ? turn?.state !== 'running' : turn?.state === 'complete' && (turnComplete || (said && turn.usage));
      if (next) close();
      if (!turn && !begins && !turnComplete && !said) return;
      turn ??= { usage: null, state: 'running' };
      if (begins) {
        turn.apart ||= !!(turn.called && turn.usage); // the model went on after a tool call, and had reported before
        turn.called = !!obj.toolCall;
      }
      turn.usage = mergeReports(turn.usage, said);
      if (said && turn.apart) turn.usage = mergeReports(turn.usage, unknownUsage('a turn reported tokens before and after a tool call'));
      if (turnComplete) turn.state = 'complete';
      else if (interrupted && turn.state === 'running') turn.state = 'interrupted';
    },
    finalize() {
      close();
      return session && silent ? sumUsage(session, unknownUsage('a turn reported no token counts')) : session;
    },
  };
}

function rejectUpgrade(socket, status, message, extraHeaders = {}, type = null) {
  if (socket.destroyed) return;
  const reason = http.STATUS_CODES[status] || 'Error';
  const body = redactSecrets(String(message || reason));
  const payloadBody = type ? JSON.stringify({ error: { message: body, type } }) : body;
  const bodyBuf = Buffer.from(payloadBody, 'utf8');
  const lines = [
    `HTTP/1.1 ${status} ${reason}`,
    `Content-Type: ${type ? 'application/json' : 'text/plain'}; charset=utf-8`,
    `Content-Length: ${bodyBuf.length}`,
    'Connection: close',
  ];
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) lines.push(`${k}: ${v}`);
  }
  const head = Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'utf8');
  const payload = Buffer.concat([head, bodyBuf]);

  let fallback = null;
  socket.once('close', () => {
    if (fallback) {
      clearTimeout(fallback);
      fallback = null;
    }
  });
  try {
    socket.resume();
    socket.end(payload);
  } catch {
    try { socket.destroy(); } catch {}
    return;
  }
  fallback = setTimeout(() => {
    fallback = null;
    if (!socket.destroyed) socket.destroy();
  }, REJECT_DESTROY_MS);
  fallback.unref?.();
}

function stripModelsPrefix(raw) {
  const s = String(raw || '').trim();
  return s.startsWith('models/') ? s.slice('models/'.length) : s;
}

function joinUpstreamPath(basePath, livePath) {
  const a = String(basePath || '').replace(/\/+$/, '');
  const b = String(livePath || '').startsWith('/') ? String(livePath) : `/${livePath}`;
  return (a === '/' ? '' : a) + b;
}

function parseCloseFrame(payload) {
  if (!payload || payload.length < 2) return null;
  return payload.readUInt16BE(0);
}

/**
 * Attach the Gemini Live WebSocket relay to `server`'s `'upgrade'` event.
 */
export function attachWsRelay(server, deps) {
  const {
    gateway,
    cfg,
    log,
    now,
    reloadKeys,
    getAuth,
    identify,
    isDirectLoopback,
    meter,
    finalizeRefusal,
    makeStamped,
    record,
  } = deps;

  const activeSessions = new Set();

  function rejectRefusal(socket, thrown, scope) {
    const err = finalizeRefusal(thrown, scope, false);
    const headers = {};
    if (err.limitHeader) headers['x-keysmith-limit'] = String(err.limitHeader);
    if (err.retryAfter != null && !err.noRetryAfter) headers['Retry-After'] = String(err.retryAfter);
    const type = err.type === 'quota_exceeded_error' ? err.type : null;
    return rejectUpgrade(socket, err.status || 429, err.message, headers, type);
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    reloadKeys(false);

    let url;
    try {
      url = new URL(req.url, 'http://internal');
    } catch {
      return rejectUpgrade(socket, 400, 'malformed request target');
    }
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (!isDirectLoopback(req)) {
      return rejectUpgrade(socket, 403, 'WebSocket live relay is loopback-only');
    }
    if (pathname !== LIVE_UPGRADE_PATH) {
      return rejectUpgrade(socket, 404, 'not found');
    }
    if (req.method !== 'GET') {
      return rejectUpgrade(socket, 405, 'method not allowed');
    }

    const { authOn, keys } = getAuth();
    // Never accept query-string keys (`?api_key=`) on WebSocket upgrade even if enabled for HTTP.
    const who = identify(req, keys, url, authOn, null);
    if (who === null) {
      return rejectUpgrade(socket, 401, 'missing or invalid API key');
    }

    if (who.fp && (who.disabled || isKeyExpired(who.expires, now()))) {
      const earlyStamped = makeStamped(who, req, null, pathname);
      try {
        meter(who, pathname, earlyStamped, req);
      } catch (err) {
        return rejectUpgrade(socket, err.status || 403, err.message);
      }
    }

    const model = stripModelsPrefix(url.searchParams.get('model') || '');
    if (!model) {
      return rejectUpgrade(socket, 400, 'missing required ?model= query parameter');
    }

    const found = findGoogleLiveSource(gateway, cfg);
    if (!found) {
      return rejectUpgrade(socket, 503, 'no enabled google live source available');
    }
    if (!found.parsedUrl.ok) {
      return rejectUpgrade(socket, 503, found.parsedUrl.reason);
    }
    registerSecrets([found.adapter._apiKey]);

    const stamped = makeStamped(who, req, null, pathname);
    let recorded = false;
    const recordSession = (status, { ms, bytesIn, bytesOut, tokens }) => {
      if (recorded) return;
      recorded = true;
      const upstreamModel = model;
      const host = hostOf(found.liveUrl);
      const account = found.adapter.account ?? null;
      const costBasis = found.adapter.costBasis || 'metered';
      record(stamped, {
        route: found.livePath,
        via: LIVE_UPGRADE_PATH,
        face: 'ws',
        source: found.id,
        adapter: found.id,
        kind: 'http',
        ...(host ? { host } : {}),
        account,
        model,
        status,
        ms,
        bytesIn,
        bytesOut,
        usage: tokens,
        _leg: {
          adapter: found.id,
          kind: 'http',
          host,
          account,
          model,
          upstreamModel,
          costBasis,
        },
        client: req.headers['user-agent'],
      });
    };

    try {
      found.adapter.assertModelAllowed(model, model);
    } catch {
      recordSession('refused', { ms: 0, bytesIn: 0, bytesOut: 0, tokens: zeroUsage() });
      return rejectUpgrade(socket, 403, `model "${model}" is not allowed`);
    }

    const scopeDec = requestDecision(who.scope, found.id, found.adapter, model);
    if (!scopeDec.ok) {
      recordSession('refused', { ms: 0, bytesIn: 0, bytesOut: 0, tokens: zeroUsage() });
      return rejectUpgrade(socket, 403, scopeDec.reason || 'forbidden by key scope');
    }
    if (who.requireDataPolicy && !dataPolicyAllows(cfg, found.id, [who.requireDataPolicy])) {
      return rejectUpgrade(socket, 403, 'policy_unsatisfied: no eligible source satisfies requireDataPolicy');
    }

    try {
      const stopped = gateway.stoppedError?.(found.adapter);
      if (stopped) throw stopped;
      gateway.checkSpend(found.adapter, model, who.scope, { sent: true });
    } catch (err) {
      if (err?.stoppedAdapter) gateway.breakers.noteRefused(err.stoppedAdapter, { caller: who.label || who.fp || '', label: who.label });
      recordSession('refused', { ms: 0, bytesIn: 0, bytesOut: 0, tokens: zeroUsage() });
      return rejectRefusal(socket, err, who.scope);
    }

    const upgradeHdr = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = typeof req.headers['sec-websocket-key'] === 'string' ? req.headers['sec-websocket-key'].trim() : '';
    if (upgradeHdr !== 'websocket' || !wsKey) {
      return rejectUpgrade(socket, 400, 'invalid WebSocket upgrade headers');
    }

    try {
      meter(who, pathname, stamped, req);
    } catch (err) {
      return rejectRefusal(socket, err, who.scope);
    }

    // Terminate client WebSocket handshake; never negotiate extensions.
    const accept = wsAccept(wsKey);
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          '\r\n',
      );
    } catch {
      recordSession('client_gone', { ms: 0, bytesIn: 0, bytesOut: 0, tokens: zeroUsage() });
      try { socket.destroy(); } catch {}
      return;
    }

    socket.allowHalfOpen = false;
    socket.setTimeout(0);
    socket.setNoDelay(true);

    runSession({
      clientSocket: socket,
      clientHead: head,
      found,
      model,
      now,
      log,
      recordSession,
      activeSessions,
      isClosed: () => Boolean(gateway.closedError?.(found.adapter)),
    });
  });

  return {
    closeAll() {
      for (const closeFn of [...activeSessions]) {
        try { closeFn(); } catch {}
      }
    },
  };
}

function runSession({ clientSocket, clientHead, found, model, now, log, recordSession, activeSessions, isClosed }) {
  const t0 = now();
  const usageTracker = createUsageTracker();
  const timers = new Set();

  let bytesIn = 0;
  let bytesOut = 0;
  let finalized = false;
  let asked = false; // the setup went to the source: before that a session costs nothing
  let phase = 'setup'; // 'setup' | 'connecting' | 'relay' | 'closed'
  let upReq = null;
  let upSocket = null;
  let clientClosed = clientSocket.destroyed;
  let upstreamClosed = false;
  let clientSentClose = false;
  let clientCloseCode = null;
  let upstreamSentClose = false;
  let upstreamCloseCode = null;

  const addTimer = (fn, ms) => {
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    timers.add(t);
    return t;
  };

  const clearTimer = (t) => {
    if (!t) return;
    clearTimeout(t);
    timers.delete(t);
  };

  const clearAllTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers.clear();
  };

  const finalize = (status) => {
    if (finalized) return;
    finalized = true;
    clearInterval(closedCheck);
    phase = 'closed';
    activeSessions.delete(forceClose);
    const ms = Math.max(0, Math.round(now() - t0));
    const tokens = asked ? usageTracker.finalize() : zeroUsage();
    log(`ws ${LIVE_UPGRADE_PATH} -> ${found.id} (${status}, ${ms}ms)`);
    recordSession(status, { ms, bytesIn, bytesOut, tokens });
    if (clientClosed && (upstreamClosed || !upSocket)) {
      clearAllTimers();
    }
  };

  const graceEndSocket = (sock, closeCode = null, reason = '', masked = false) => {
    if (!sock || sock.destroyed) return;
    try {
      if (sock.writable) {
        if (closeCode !== null) {
          sock.write(encodeFrame(0x8, encodeClosePayload(closeCode, reason), { masked }));
        }
        sock.end();
      }
    } catch {}
    addTimer(() => {
      if (!sock.destroyed) sock.destroy();
    }, CLOSE_GRACE_MS);
  };

  const forceClose = () => {
    if (upReq) {
      try { upReq.destroy(); } catch {}
      upReq = null;
    }
    if (!clientClosed) {
      graceEndSocket(clientSocket, 1001, 'server closing', false);
    }
    if (upSocket && !upstreamClosed) {
      graceEndSocket(upSocket, 1001, 'server closing', true);
    }
    finalize('ok');
  };
  activeSessions.add(forceClose);
  // A live session spends for as long as it is open: closing its source ends it.
  const closedCheck = setInterval(() => isClosed() && forceClose(), CLOSED_CHECK_MS);
  closedCheck.unref();

  const clientParser = new WsFrameParser();
  const heldRawFrames = [];
  const setupChunks = [];
  let setupPayloadBytes = 0;
  let setupFragOpcode = null;
  let setupPaused = false;

  const closeSetupInvalid = (code, reason, status = 'refused') => {
    phase = 'closed';
    graceEndSocket(clientSocket, code, reason, false);
    finalize(status);
  };

  const onClientCloseEarly = () => {
    clientClosed = true;
    if (phase === 'setup') {
      finalize(clientSentClose && isNormalClose(clientCloseCode) ? 'ok' : 'client_gone');
      return;
    }
    if (phase === 'connecting') {
      if (upReq) {
        try { upReq.destroy(); } catch {}
        upReq = null;
      }
      finalize('client_gone');
    }
  };

  const onClientSetupData = (chunk) => {
    if (phase !== 'setup') return;
    try {
      clientParser.push(chunk, (frame) => {
        if (!frame.masked) {
          closeSetupInvalid(1002, 'client frames must be masked', 'client_gone');
          return false;
        }
        if (frame.opcode === 0x9) {
          if (clientSocket.writable) {
            clientSocket.write(encodeFrame(0xA, frame.getPayload(), { masked: false }));
          }
          return true;
        }
        if (frame.opcode === 0xA) {
          return true;
        }
        if (frame.opcode === 0x8) {
          clientSentClose = true;
          clientCloseCode = parseCloseFrame(frame.getPayload());
          const st = isNormalClose(clientCloseCode) ? 'ok' : 'client_gone';
          closeSetupInvalid(clientCloseCode ?? 1000, '', st);
          return false;
        }
        if (frame.opcode === 0x1 || frame.opcode === 0x2) {
          if (setupFragOpcode !== null) {
            closeSetupInvalid(1002, 'unexpected new data frame during fragmented message', 'client_gone');
            return false;
          }
          if (!frame.fin) setupFragOpcode = frame.opcode;
        } else if (frame.opcode === 0x0) {
          if (setupFragOpcode === null) {
            closeSetupInvalid(1002, 'unexpected continuation frame', 'client_gone');
            return false;
          }
        } else {
          closeSetupInvalid(1002, 'unknown WebSocket opcode', 'client_gone');
          return false;
        }

        setupPayloadBytes += frame.payloadLen;
        if (setupPayloadBytes > MAX_SETUP_BYTES) {
          closeSetupInvalid(1009, 'setup message too large', 'refused');
          return false;
        }
        heldRawFrames.push(frame.rawFrame);
        setupChunks.push(frame.getPayload());

        if (frame.fin) {
          setupFragOpcode = null;
          setupPaused = true;
          clientSocket.pause();
          clientSocket.off('data', onClientSetupData);
          handleSetupComplete();
          return false;
        }
        return true;
      });
    } catch (err) {
      closeSetupInvalid(err.wsCloseCode || 1002, err.message, 'client_gone');
    }
  };

  function handleSetupComplete() {
    let parsed;
    try {
      parsed = JSON.parse(Buffer.concat(setupChunks).toString('utf8'));
    } catch {
      return closeSetupInvalid(1008, 'first message must be JSON with setup.model', 'refused');
    }
    if (parsed && (Object.hasOwn(parsed, 'requireDataPolicy') || (parsed.setup && Object.hasOwn(parsed.setup, 'requireDataPolicy')))) {
      return closeSetupInvalid(1008, 'use a key with requireDataPolicy for Live WebSocket requests', 'refused');
    }
    const rawSetupModel = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.setup?.model === 'string'
      ? parsed.setup.model.trim()
      : '';
    const setupModel = stripModelsPrefix(rawSetupModel);
    if (!setupModel) {
      return closeSetupInvalid(1008, 'first message must be JSON with setup.model', 'refused');
    }
    if (setupModel !== model) {
      return closeSetupInvalid(1008, `setup.model ${setupModel} does not match ?model=${model}`, 'refused');
    }
    connectUpstream();
  }

  function connectUpstream() {
    if (clientClosed || finalized) {
      finalize('client_gone');
      return;
    }
    phase = 'connecting';
    const { isTls, hostname, port, pathname: basePath, hostHeader } = found.parsedUrl;
    const reqPath = joinUpstreamPath(basePath, found.livePath);
    const upWsKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = wsAccept(upWsKey);

    const headers = {
      Host: hostHeader,
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': upWsKey,
    };
    if (found.adapter._apiKey) {
      headers['x-goog-api-key'] = found.adapter._apiKey;
    }

    const transport = isTls ? https : http;
    upReq = transport.request({
      hostname,
      port,
      path: reqPath,
      method: 'GET',
      headers,
    });

    const handshakeTimeoutMs = Math.min(Number(found.adapter.timeoutMs) || 30_000, 30_000);
    const handshakeTimer = addTimer(() => {
      if (phase !== 'connecting') return;
      try { upReq?.destroy(new Error('upstream handshake timeout')); } catch {}
      graceEndSocket(clientSocket, 1011, 'upstream handshake timeout', false);
      finalize('upstream_error');
    }, handshakeTimeoutMs);

    upReq.on('response', (res) => {
      clearTimer(handshakeTimer);
      res.resume();
      try { res.destroy(); } catch {}
      if (phase !== 'connecting') return;
      graceEndSocket(clientSocket, 1011, 'upstream handshake failed', false);
      finalize('upstream_error');
    });

    upReq.on('error', () => {
      clearTimer(handshakeTimer);
      if (phase !== 'connecting') return;
      graceEndSocket(clientSocket, 1011, 'upstream error', false);
      finalize('upstream_error');
    });

    upReq.on('upgrade', (upRes, sock, upHead) => {
      clearTimer(handshakeTimer);
      upReq = null;
      upSocket = sock;
      upSocket.on('error', () => {});

      if (clientClosed || finalized) {
        try { upSocket.destroy(); } catch {}
        upstreamClosed = true;
        finalize('client_gone');
        return;
      }

      const upUpgrade = String(upRes.headers.upgrade || '').toLowerCase();
      const upAccept = upRes.headers['sec-websocket-accept'];
      const hasExt = Boolean(upRes.headers['sec-websocket-extensions']);
      if (upRes.statusCode !== 101 || upUpgrade !== 'websocket' || upAccept !== expectedAccept || hasExt) {
        try { upSocket.destroy(); } catch {}
        upstreamClosed = true;
        graceEndSocket(clientSocket, 1011, 'upstream handshake invalid', false);
        finalize('upstream_error');
        return;
      }

      upSocket.setTimeout(0);
      upSocket.setNoDelay(true);
      startRelay(upHead);
    });

    upReq.end();
  }

  function startRelay(upHead) {
    phase = 'relay';
    asked = true;
    clientSocket.off('close', onClientCloseEarly);
    clientSocket.off('error', onClientCloseEarly);

    // Send the held setup frame(s) to upstream first.
    for (const raw of heldRawFrames) {
      if (upSocket.writable) upSocket.write(raw);
    }
    bytesIn += setupPayloadBytes;
    heldRawFrames.length = 0;

    upSocket.on('drain', () => {
      if (!clientClosed && !clientSocket.destroyed) clientSocket.resume();
    });
    clientSocket.on('drain', () => {
      if (upSocket && !upstreamClosed && !upSocket.destroyed) upSocket.resume();
    });

    const upParser = new WsFrameParser();
    const relayClientParser = new WsFrameParser();

    let upFragBytes = 0;
    let upFragChunks = [];
    let upFragActive = false;
    let upFragSkip = false;
    let upFragLeadingChecked = false;

    const resetUpFrag = () => {
      upFragBytes = 0;
      upFragChunks = [];
      upFragActive = false;
      upFragSkip = false;
      upFragLeadingChecked = false;
    };

    const firstNonWsByte = (buf) => {
      for (let i = 0; i < buf.length; i++) {
        const b = buf[i];
        if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return b;
      }
      return -1;
    };

    const inspectUsageBuffer = (buf) => {
      if (firstNonWsByte(buf) !== 0x7b) return; // fast check for '{'
      let obj = buf.toString('utf8');
      try {
        obj = JSON.parse(obj);
      } catch {} // stays text: the tracker marks a report that cannot be read
      usageTracker.onMessage(obj);
    };

    const onUpData = (chunk) => {
      if (finalized) return;
      try {
        upParser.push(chunk, (frame) => {
          if (clientSocket.writable) {
            const ok = clientSocket.write(frame.rawFrame);
            if (!ok && !upSocket.destroyed) upSocket.pause();
          }

          if (frame.opcode === 0x8) {
            upstreamSentClose = true;
            upstreamCloseCode = parseCloseFrame(frame.getPayload());
            addTimer(() => {
              if (!clientClosed && !clientSocket.destroyed) clientSocket.destroy();
            }, CLOSE_GRACE_MS);
            return true;
          }

          if (frame.opcode === 0x1 || frame.opcode === 0x2 || frame.opcode === 0x0) {
            bytesOut += frame.payloadLen;
            if (frame.opcode === 0x1 || frame.opcode === 0x2) {
              resetUpFrag();
              if (frame.fin) {
                if (frame.payloadLen <= MAX_USAGE_JSON_BYTES) inspectUsageBuffer(frame.getPayload());
              } else {
                upFragActive = true;
                if (frame.payloadLen <= MAX_USAGE_JSON_BYTES) {
                  const payload = frame.getPayload();
                  const lead = firstNonWsByte(payload);
                  if (lead !== -1) {
                    upFragLeadingChecked = true;
                    if (lead !== 0x7b) upFragSkip = true;
                  }
                  if (!upFragSkip) {
                    upFragBytes = frame.payloadLen;
                    upFragChunks = [payload];
                  }
                } else {
                  upFragSkip = true;
                }
              }
            } else if (frame.opcode === 0x0 && upFragActive) {
              if (!upFragSkip) {
                upFragBytes += frame.payloadLen;
                if (upFragBytes <= MAX_USAGE_JSON_BYTES) {
                  const payload = frame.getPayload();
                  if (!upFragLeadingChecked) {
                    const lead = firstNonWsByte(payload);
                    if (lead !== -1) {
                      upFragLeadingChecked = true;
                      if (lead !== 0x7b) {
                        upFragSkip = true;
                        upFragChunks = [];
                      }
                    }
                  }
                  if (!upFragSkip) {
                    upFragChunks.push(payload);
                  }
                } else {
                  upFragSkip = true;
                  upFragChunks = [];
                }
              }
              if (frame.fin) {
                if (!upFragSkip && upFragChunks.length) {
                  inspectUsageBuffer(Buffer.concat(upFragChunks));
                }
                resetUpFrag();
              }
            }
          }
          return true;
        });
      } catch {
        try { upSocket.destroy(); } catch {}
        graceEndSocket(clientSocket, 1011, 'upstream protocol error', false);
        finalize('upstream_error');
      }
    };

    const onRelayClientData = (chunk) => {
      if (finalized) return;
      try {
        relayClientParser.push(chunk, (frame) => {
          if (!frame.masked) {
            graceEndSocket(clientSocket, 1002, 'client frames must be masked', false);
            graceEndSocket(upSocket, 1002, 'client frames must be masked', true);
            finalize('client_gone');
            return false;
          }
          if (upSocket.writable) {
            const ok = upSocket.write(frame.rawFrame);
            if (!ok && !clientSocket.destroyed) clientSocket.pause();
          }
          if (frame.opcode === 0x8) {
            clientSentClose = true;
            clientCloseCode = parseCloseFrame(frame.getPayload());
            addTimer(() => {
              if (!upstreamClosed && !upSocket.destroyed) upSocket.destroy();
            }, CLOSE_GRACE_MS);
            return true;
          }
          if (frame.opcode === 0x1 || frame.opcode === 0x2 || frame.opcode === 0x0) {
            bytesIn += frame.payloadLen;
          }
          return true;
        });
      } catch (err) {
        graceEndSocket(clientSocket, err.wsCloseCode || 1002, err.message, false);
        graceEndSocket(upSocket, 1002, 'client protocol error', true);
        finalize('client_gone');
      }
    };

    const onClientEnd = () => {
      clientClosed = true;
      if (clientSentClose && isNormalClose(clientCloseCode)) {
        graceEndSocket(upSocket, upstreamSentClose ? null : 1000, '', true);
        finalize('ok');
      } else if (upstreamSentClose && isNormalClose(upstreamCloseCode)) {
        graceEndSocket(upSocket, null);
        finalize('ok');
      } else if (upstreamSentClose) {
        graceEndSocket(upSocket, null);
        finalize('upstream_error');
      } else {
        graceEndSocket(upSocket, 1001, 'client disconnected', true);
        finalize('client_gone');
      }
    };

    const onUpstreamEnd = () => {
      upstreamClosed = true;
      if (upstreamSentClose && isNormalClose(upstreamCloseCode)) {
        graceEndSocket(clientSocket, clientSentClose ? null : 1000, '', false);
        finalize('ok');
      } else if (clientSentClose && isNormalClose(clientCloseCode)) {
        graceEndSocket(clientSocket, null);
        finalize('ok');
      } else if (upstreamSentClose) {
        graceEndSocket(clientSocket, clientSentClose ? null : (upstreamCloseCode ?? 1011), '', false);
        finalize('upstream_error');
      } else if (clientSentClose) {
        graceEndSocket(clientSocket, null);
        finalize('client_gone');
      } else {
        graceEndSocket(clientSocket, 1011, 'upstream disconnected', false);
        finalize('upstream_error');
      }
    };

    upSocket.on('data', onUpData);
    upSocket.once('close', onUpstreamEnd);
    upSocket.once('error', onUpstreamEnd);

    clientSocket.on('data', onRelayClientData);
    clientSocket.once('close', onClientEnd);
    clientSocket.once('error', onClientEnd);

    if (upHead && upHead.length) onUpData(upHead);
    const remainder = clientParser.drainRemainder();
    if (remainder.length) onRelayClientData(remainder);
    if (setupPaused && !clientClosed && !clientSocket.destroyed) {
      setupPaused = false;
      clientSocket.resume();
    }
  }

  clientSocket.on('data', onClientSetupData);
  clientSocket.once('close', onClientCloseEarly);
  clientSocket.once('error', onClientCloseEarly);

  if (clientHead && clientHead.length) {
    onClientSetupData(clientHead);
  }
}
