import { LlmError } from './util.js';
import { dataPolicyAllows, dataPolicyRefusal, readDataPolicy } from './data-policy.js';
import { legMetaOf, scopeError } from './gateway.js';
import { adapterReach, targetDecision } from './keys.js';

const MAX_BODY = 32 * 1024 * 1024;
const DECISION_ROUTES = new Set(['/v1/systemone', '/v1/decisions']);

/**
 * Read the raw request body into a Buffer up to MAX_BODY while updating `req._bytesIn`.
 */
async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    req._bytesIn = size;
    if (size > MAX_BODY) throw new LlmError('request body too large', { status: 413 });
    chunks.push(c);
    if (req.method === 'HEAD') break;
  }
  req._bytesIn = size;
  return Buffer.concat(chunks);
}

/**
 * Combine client disconnect abort and upstream timeout into one AbortSignal with listener cleanup.
 */
function requestSignal(req, res, timeoutMs) {
  const ac = new AbortController();
  const onAbort = () => ac.abort(new Error('client disconnected'));
  const onClose = () => {
    if (!res.writableEnded) onAbort();
  };
  req.on('aborted', onAbort);
  res.on('close', onClose);
  const timeout = AbortSignal.timeout(timeoutMs);
  return {
    signal: AbortSignal.any([ac.signal, timeout]),
    cleanup: () => {
      req.off('aborted', onAbort);
      res.off('close', onClose);
    },
  };
}

function safeUpstreamCode(err) {
  const code = err?.cause?.code || err?.code;
  if (typeof code === 'string' && code) return code;
  if (err?.name === 'TimeoutError') return 'timeout';
  return 'unreachable';
}

function noDecisionSourceError(gateway) {
  const disabled = [...(gateway?.adapters?.values?.() || [])].find((a) => a?.kind === 'decision' && a.disabled);
  if (disabled) {
    return new LlmError(`decision source "${disabled.id}" is disabled`, { status: 503, provider: disabled.id });
  }
  for (const a of gateway?.adapters?.values?.() || []) {
    const closed = a?.kind === 'decision' ? gateway.closedError(a) : null;
    if (closed) return closed;
  }
  return new LlmError('no decision source configured (add an ollaya adapter with kind "decision")', {
    status: 503,
    type: 'invalid_request_error',
  });
}

function denyInvisibleScope(scope, sources, model) {
  const first = sources[0];
  const d = targetDecision(scope, first.id, [model || '']);
  throw scopeError(d.reason || `this key may not reach adapter "${first.id}"`, first.id);
}

/**
 * Select the single enabled decision adapter that owns `model`, respecting `scope`.
 */
function selectDecisionSource(gateway, model, scope, dataPolicies) {
  const allSources = gateway.decisionAdapters;
  if (!allSources.length) throw noDecisionSourceError(gateway);

  const owning = model ? allSources.filter((a) => a.ownsModel(model)) : [];
  if (model && !owning.length) {
    // The source that has this model is closed: say so, and never let another source answer in its name.
    for (const a of gateway.adapters?.values?.() || []) {
      if (a?.kind !== 'decision' || a.disabled || !a.ownsModel(model) || !gateway.adapterVisible(a.id, scope)) continue;
      const closed = gateway.closedError(a);
      if (closed) throw closed;
    }
  }
  let chosen;
  if (owning.length === 1) {
    chosen = owning[0];
  } else if (owning.length > 1) {
    const visibleOwning = owning.filter((a) => gateway.adapterVisible(a.id, scope));
    if (scope && !visibleOwning.length) denyInvisibleScope(scope, owning, model);
    const eligible = eligibleDecisionSources(gateway, visibleOwning, dataPolicies);
    if (dataPolicies.length && eligible.length === 1) {
      chosen = eligible[0];
    } else {
      throw new LlmError(
        `model "${model}" is ambiguous across decision sources: ${eligible.map((a) => a.id).join(', ')}`,
        { status: 400, type: 'invalid_request_error' },
      );
    }
  } else {
    const visible = allSources.filter((a) => gateway.adapterVisible(a.id, scope));
    if (scope && !visible.length) denyInvisibleScope(scope, allSources, model);
    const eligible = eligibleDecisionSources(gateway, visible, dataPolicies);
    if (eligible.length === 1 && eligible[0].declaredModels.length === 0) {
      chosen = eligible[0];
    } else if (eligible.length === 1) {
      throw new LlmError(
        `model "${model || '(none)'}" is not in decision source "${eligible[0].id}" declared models`,
        { status: 400, type: 'invalid_request_error' },
      );
    } else {
      throw new LlmError(
        `ambiguous decision source for model "${model || '(none)'}": multiple decision sources enabled (${eligible.map((a) => a.id).join(', ')}); declare distinct models lists`,
        { status: 400, type: 'invalid_request_error' },
      );
    }
  }

  if (scope) {
    const d = targetDecision(scope, chosen.id, [model || '']);
    if (!d.ok) throw scopeError(d.reason, chosen.id);
  }
  if (!dataPolicyAllows(gateway.cfg, chosen.id, dataPolicies)) throw dataPolicyRefusal();
  return chosen;
}

function eligibleDecisionSources(gateway, sources, dataPolicies) {
  if (!dataPolicies.length) return sources;
  const eligible = sources.filter((source) => dataPolicyAllows(gateway.cfg, source.id, dataPolicies));
  if (!eligible.length) throw dataPolicyRefusal();
  return eligible;
}

/**
 * Translation-free pass-through for ollaya's `/v1/systemone` and `/v1/decisions` endpoints.
 * Reads JSON once to extract `model` and `questions.length`, removes any gateway policy field,
 * returns exact response status/content-type/bytes, and logs only measures.
 */
export async function handleDecision(req, res, gateway, { usage = null, scope = null, keyPolicy = null, route = '/v1/decisions' } = {}) {
  if (!DECISION_ROUTES.has(route)) {
    throw new LlmError(`unsupported decision route "${route}"`, { status: 404, type: 'invalid_request_error' });
  }
  const t0 = Date.now();
  const rawBuf = await readRawBody(req);
  if (!rawBuf.length) {
    throw new LlmError('request body must be a valid JSON object', { status: 400, type: 'invalid_request_error' });
  }
  let parsed;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch {
    // Fixed error message: never quote parsed text that may contain sensitive question content.
    throw new LlmError('request body must be a valid JSON object', { status: 400, type: 'invalid_request_error' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new LlmError('request body must be a valid JSON object', { status: 400, type: 'invalid_request_error' });
  }
  if (parsed.model !== undefined && parsed.model !== null && typeof parsed.model !== 'string') {
    throw new LlmError('"model" must be a string', { status: 400, type: 'invalid_request_error' });
  }

  const rawModel = typeof parsed.model === 'string' ? parsed.model.trim() : '';
  const questionCount = Array.isArray(parsed.questions) ? parsed.questions.length : null;
  const meta = { model: rawModel || null, stream: false, t0, done: false, via: route };
  res._keysmith = meta;

  const { body, dataPolicies } = readDataPolicy(parsed, keyPolicy);
  const chosen = selectDecisionSource(gateway, rawModel, scope, dataPolicies);
  if (typeof gateway.checkSpend === 'function') gateway.checkSpend(chosen, rawModel, scope);
  const leg = legMetaOf(chosen, rawModel || '');
  meta.leg = leg;

  const targetUrl = `${chosen.baseUrl}${route}`;
  const headers = {
    'content-type': req.headers['content-type'] || 'application/json',
    ...chosen.authHeaders(),
    ...chosen.headers,
  };
  const { signal, cleanup } = requestSignal(req, res, chosen.timeoutMs);

  let r;
  let respBuf;
  try {
    r = await fetch(targetUrl, { method: 'POST', headers, body: body === parsed ? rawBuf : JSON.stringify(body), signal });
    respBuf = Buffer.from(await r.arrayBuffer());
  } catch (e) {
    meta.done = true;
    usage?.record({
      model: rawModel || null,
      status: 'error',
      httpStatus: 502,
      ms: Date.now() - t0,
      via: route,
      ...(questionCount !== null ? { questions: questionCount } : {}),
      _leg: leg,
    });
    throw new LlmError(`ollaya decision source "${chosen.id}" is unreachable (${safeUpstreamCode(e)})`, {
      status: 502,
      type: 'upstream_error',
      provider: chosen.id,
    });
  } finally {
    cleanup();
  }

  const contentType = r.headers.get('content-type');
  res.writeHead(r.status, contentType ? { 'content-type': contentType } : {});
  res.end(respBuf);
  meta.done = true;

  usage?.record({
    model: rawModel || null,
    status: r.ok ? 'ok' : 'error',
    httpStatus: r.status,
    ms: Date.now() - t0,
    via: route,
    ...(questionCount !== null ? { questions: questionCount } : {}),
    _leg: leg,
  });
}

function filterDecisionModelsBody(respBuf, scope, adapterId) {
  try {
    const parsed = JSON.parse(respBuf.toString('utf8'));
    const allowed = (m) => {
      const id = typeof m === 'string' ? m : m?.id || m?.name || '';
      return id ? targetDecision(scope, adapterId, [id]).ok : false;
    };
    if (Array.isArray(parsed)) {
      return Buffer.from(JSON.stringify(parsed.filter(allowed)), 'utf8');
    }
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.data)) {
        return Buffer.from(JSON.stringify({ ...parsed, data: parsed.data.filter(allowed) }), 'utf8');
      }
      if (Array.isArray(parsed.models)) {
        return Buffer.from(JSON.stringify({ ...parsed, models: parsed.models.filter(allowed) }), 'utf8');
      }
    }
  } catch {}
  return respBuf;
}

/**
 * Scoped pass-through for `GET /v1/keysmith/decision/models` -> `<baseUrl>/v1/models`.
 */
export async function handleDecisionModels(req, res, gateway, { scope = null, keyPolicy = null, url = null } = {}) {
  const allSources = gateway.decisionAdapters;
  if (!allSources.length) throw noDecisionSourceError(gateway);

  const visible = allSources.filter((a) => gateway.adapterVisible(a.id, scope));
  if (scope && !visible.length) denyInvisibleScope(scope, allSources, '');

  const requestedSource = url?.searchParams?.get('adapter') || url?.searchParams?.get('source') || '';
  let target;
  if (requestedSource) {
    target = visible.find((a) => a.id === requestedSource);
    if (!target) {
      const exists = allSources.find((a) => a.id === requestedSource);
      if (exists && scope) denyInvisibleScope(scope, [exists], '');
      throw new LlmError(`unknown decision source "${requestedSource}"`, { status: 404, type: 'not_found_error' });
    }
  } else if (visible.length === 1) {
    target = visible[0];
  } else {
    throw new LlmError(
      `multiple decision sources enabled (${visible.map((a) => a.id).join(', ')}); pass ?adapter=<id>`,
      { status: 400, type: 'invalid_request_error' },
    );
  }

  if (scope) {
    const d = targetDecision(scope, target.id, ['']);
    if (!d.ok && adapterReach(scope, target.id) === 'none') {
      throw scopeError(d.reason, target.id);
    }
  }

  if (keyPolicy && !dataPolicyAllows(gateway.cfg, target.id, [keyPolicy])) throw dataPolicyRefusal();
  const { signal, cleanup } = requestSignal(req, res, target.timeoutMs);
  let r;
  let respBuf;
  try {
    r = await fetch(`${target.baseUrl}/v1/models`, {
      method: 'GET',
      headers: { ...target.authHeaders(), ...target.headers },
      signal,
    });
    respBuf = Buffer.from(await r.arrayBuffer());
  } catch (e) {
    throw new LlmError(`ollaya decision source "${target.id}" is unreachable (${safeUpstreamCode(e)})`, {
      status: 502,
      type: 'upstream_error',
      provider: target.id,
    });
  } finally {
    cleanup();
  }

  let outBuf = respBuf;
  let contentType = r.headers.get('content-type');
  if (r.ok && scope && adapterReach(scope, target.id) === 'some') {
    outBuf = filterDecisionModelsBody(respBuf, scope, target.id);
    if (outBuf !== respBuf) contentType = 'application/json; charset=utf-8';
  }
  res.writeHead(r.status, contentType ? { 'content-type': contentType } : {});
  res.end(outBuf);
}
