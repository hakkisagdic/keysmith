/**
 * keysmith MCP over Streamable HTTP (`POST /mcp`), stateless, JSON responses only.
 *
 * The same tool registry and the same redaction as the stdio server (src/mcp.js); what differs is
 * who may call: the server (src/server.js) checks the client key, then this handler decides by
 * the key's scope (keys.js scopeAllowsMcp) and admin flag. Read tools need a key that names `mcp`
 * in `allow`; write and reload tools (`write: true`) and `keysmith_test` (it calls the provider) need an `admin` key on top.
 *
 * Off unless `mcp.http: true` in the config or KEYSMITH_MCP_HTTP=1 in the environment.
 */
import { PROTOCOL_VERSIONS } from './bridge/mcp.js';
import { createMcpServer, defaultRegistry, INVALID_REQUEST, loadBuiltInTools, PARSE_ERROR } from './mcp.js';
import { redactSecrets } from './redact.js';

// Read tools that still reach the upstream provider and spend its quota: admin keys only.
const ADMIN_ONLY_READ_TOOLS = new Set(['keysmith_test']);
const MAX_MCP_BODY = 1024 * 1024;

export function mcpHttpEnabled(cfg, env = process.env) {
  const v = String(env?.KEYSMITH_MCP_HTTP ?? '').trim().toLowerCase();
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  return cfg?.mcp?.http === true;
}

function reply(res, status, payload, headers = {}) {
  const body = payload === undefined ? '' : redactSecrets(JSON.stringify(payload));
  res.writeHead(status, {
    ...(payload === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }),
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function rpcError(code, message) {
  return { jsonrpc: '2.0', id: null, error: { code, message } };
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_MCP_BODY) return { tooLarge: true };
    chunks.push(c);
  }
  return { text: Buffer.concat(chunks).toString('utf8') };
}

/**
 * `createMcpHttpHandler({ configFile, cfg })` returns `async (req, res, who)`; `who` is the
 * identified key from server.js (`{ scope, admin, ... }`), already authenticated.
 */
export function createMcpHttpHandler({ configFile = null, cfg = null } = {}) {
  let loaded = null;
  const ensureTools = () => (loaded ??= loadBuiltInTools(defaultRegistry));
  const toolAllowedFor = ({ admin, requireDataPolicy }) => (tool) => {
    if (!tool) return false;
    if (ADMIN_ONLY_READ_TOOLS.has(tool.name)) return Boolean(admin && !requireDataPolicy);
    return admin || !tool.write;
  };

  return async function handleMcp(req, res, who) {
    const allowedOrigins = Array.isArray(cfg?.mcp?.allowedOrigins) ? cfg.mcp.allowedOrigins : null;
    const origin = req.headers.origin;
    if (allowedOrigins && typeof origin === 'string' && !allowedOrigins.includes(origin)) {
      return reply(res, 403, rpcError(INVALID_REQUEST, 'origin not allowed'));
    }
    if (req.method !== 'POST') {
      // No server-initiated stream and no sessions: GET (SSE) and DELETE (end session) are not offered.
      return reply(res, 405, rpcError(INVALID_REQUEST, 'use POST'), { allow: 'POST' });
    }
    const proto = req.headers['mcp-protocol-version'];
    if (typeof proto === 'string' && proto && !PROTOCOL_VERSIONS.includes(proto)) {
      return reply(res, 400, rpcError(INVALID_REQUEST, `unsupported MCP-Protocol-Version: ${proto.slice(0, 32)}`));
    }
    const body = await readBody(req);
    if (body.tooLarge) return reply(res, 413, rpcError(INVALID_REQUEST, 'request body too large'));
    let parsed;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      return reply(res, 400, rpcError(PARSE_ERROR, 'invalid JSON'));
    }
    await ensureTools();

    const out = [];
    const server = createMcpServer({
      registry: defaultRegistry,
      configFile,
      send: (m) => out.push(m),
      toolAllowed: toolAllowedFor(who),
    });
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    if (!messages.length) return reply(res, 400, rpcError(INVALID_REQUEST, 'empty batch'));
    for (const m of messages) await server.handle(m);

    // Only notifications or responses came in: nothing to answer (spec: 202 Accepted, no body).
    if (!out.length) return reply(res, 202, undefined);
    return reply(res, 200, Array.isArray(parsed) ? out : out[0]);
  };
}
