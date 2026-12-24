import { randomUUID } from 'node:crypto';
import { BatchError, cancel, fetchResults, loadJob, refresh, submit } from './batch.js';
import { scopeAllowsBatch } from './keys.js';
import { dataPolicyAllows, dataPolicyRefusal } from './data-policy.js';
import { redactSecrets } from './redact.js';
import { LlmError } from './util.js';

const MAX_BODY = 1024 * 1024;
const MAX_ROWS = 1000;
const MAX_RESULTS = 32 * 1024 * 1024;
const ENDPOINT = '/v1/messages';
const STATUSES = {
  submitting: 'validating', in_progress: 'in_progress', canceling: 'cancelling',
  ended: 'completed', expired: 'expired', canceled: 'cancelled', failed: 'failed', unanswered: 'failed',
};

export const isBatchRoute = (route) => route === '/v1/batches' || route.startsWith('/v1/batches/');

const invalid = (message) => new LlmError(message, { status: 400, type: 'invalid_request_error' });
const forbidden = (message) => new LlmError(message, { status: 403, type: 'permission_error' });
const notFound = () => new LlmError('batch not found', { status: 404, type: 'not_found_error' });

function batchObject(job) {
  const counts = job.counts;
  const count = (name) => Number.isSafeInteger(counts?.[name]) && counts[name] >= 0 ? counts[name] : 0;
  return {
    id: job.name,
    object: 'batch',
    endpoint: ENDPOINT,
    completion_window: '24h',
    created_at: Math.floor(Date.parse(job.createdAt) / 1000),
    status: STATUSES[job.status],
    request_counts: {
      total: job.requests,
      completed: count('succeeded'),
      failed: count('errored') + count('expired') + count('canceled'),
    },
    ...(job.status === 'unanswered' ? { errors: { data: [{ code: 'unconfirmed', message: 'The provider may have accepted this batch; its estimated spend is still held.' }] } } : {}),
  };
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (value, fields) => isObject(value) && Object.keys(value).every((key) => fields.includes(key));
const isText = (value) => typeof value === 'string' || (Array.isArray(value) && value.length > 0 &&
  value.every((block) => only(block, ['type', 'text']) && block.type === 'text' && typeof block.text === 'string'));

function requestRows(body, guard) {
  if (!Array.isArray(body.requests) || !body.requests.length || body.requests.length > MAX_ROWS) {
    throw invalid(`requests must contain 1 to ${MAX_ROWS} rows`);
  }
  return body.requests.map((row) => {
    if (!only(row, ['custom_id', 'method', 'url', 'body']) || row.method !== 'POST' || row.url !== ENDPOINT) {
      throw invalid(`each row must target POST ${ENDPOINT}`);
    }
    const p = row.body;
    // Media and provider-hosted tools have costs the batch token estimate cannot account for.
    if (!only(p, ['model', 'max_tokens', 'messages', 'system', 'temperature', 'top_p', 'top_k', 'stop_sequences']) ||
      (p.system !== undefined && !isText(p.system)) || !Array.isArray(p.messages) ||
      p.messages.some((m) => !only(m, ['role', 'content']) || !['user', 'assistant'].includes(m.role) || !isText(m.content))) {
      throw invalid('batch rows accept text-only Messages bodies without tools');
    }
    return { custom_id: row.custom_id, params: guard(p) };
  });
}

export function createBatchHandler({ cfg, gateway, usage, now, readJson, guard, json, send }) {
  const busy = new Set();
  const adapterFor = (id) => {
    const adapter = gateway.adapters.get(id);
    if (adapter?.kind !== 'http' || adapter.wire !== 'anthropic' || adapter.disabled) {
      throw invalid('adapter must name an enabled Anthropic-wire batch adapter');
    }
    return adapter;
  };
  return async function handleBatch(req, res, route, key) {
    if (!scopeAllowsBatch(key.scope)) throw forbidden('this key needs the "batch" permission');
    let newId;
    try {
      if (route === '/v1/batches' && req.method === 'POST') {
        if (key.requireDataPolicy) throw dataPolicyRefusal('batch submission does not support requireDataPolicy');
        if (key.usdPerMonth == null) throw forbidden('batch submission requires a configured usdPerMonth budget');
        const body = await readJson(req, MAX_BODY).catch((error) => {
          if (error instanceof LlmError && error.status === 400) throw invalid('request body is not valid JSON');
          throw error;
        });
        if (!isObject(body) || !Number.isFinite(body.capUsd) || body.capUsd <= 0) {
          throw invalid('capUsd is required and must be a positive number');
        }
        if (!only(body, ['adapter', 'endpoint', 'completion_window', 'capUsd', 'requests']) ||
          body.endpoint !== ENDPOINT || (body.completion_window !== undefined && body.completion_window !== '24h')) {
          throw invalid(`submit inline requests with endpoint ${ENDPOINT} and a 24h completion window`);
        }
        const adapter = adapterFor(body.adapter);
        const closed = gateway.closedError(adapter) || gateway.stoppedError(adapter);
        if (closed) throw closed;
        const requests = requestRows(body, guard);
        newId = `batch_${randomUUID().replaceAll('-', '')}`;
        const job = await submit(cfg, {
          name: newId, adapterId: adapter.id, capUsd: body.capUsd, inline: { key, requests, usage, adapter, now },
        });
        return json(res, 200, batchObject(job));
      }

      const match = /^\/v1\/batches\/(batch_[0-9a-f]{32})(?:\/(results|cancel))?$/.exec(route);
      if (!match) throw notFound();
      const [, name, action] = match;
      if (req.method !== (action === 'cancel' ? 'POST' : 'GET')) throw notFound();
      let job;
      try { job = loadJob(name); } catch (error) {
        if (!(error instanceof BatchError)) throw error;
        throw notFound();
      }
      if (!job || job.owner !== key.caller || job.name !== name) throw notFound();
      // Concurrent status and cancel must not overwrite the job after results settle its hold.
      if (busy.has(name)) throw new LlmError('batch already has an operation in progress', { status: 409 });
      busy.add(name);
      try {
        const adapter = adapterFor(job.adapter);
        if (key.requireDataPolicy && !dataPolicyAllows(cfg, adapter.id, [key.requireDataPolicy])) throw dataPolicyRefusal();
        if (action === 'results') {
          const result = await fetchResults(cfg, job, { usage, adapter, maxBytes: MAX_RESULTS });
          return send(res, 200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' }, redactSecrets(result.text));
        }
        return json(res, 200, batchObject(await (action === 'cancel' ? cancel(cfg, job, adapter) : refresh(cfg, job, adapter))));
      } finally {
        busy.delete(name);
      }
    } catch (error) {
      if (error instanceof LlmError) throw error;
      if (error instanceof BatchError) {
        if (error.status === 502) {
          const message = newId ? `upstream did not confirm batch ${newId}; check its status before retrying` : 'upstream batch operation failed';
          throw new LlmError(message, { status: 502, type: 'upstream_error' });
        }
        if (error.status === 503) throw new LlmError('batch accounting is unavailable', { status: 503 });
        if (error.status === 403) throw forbidden('this key may not use the requested adapter or model');
        if (error.status === 429) throw new LlmError('the batch would exceed a spend or request limit', { status: 429, type: 'rate_limit_error' });
        throw new LlmError(error.message, { status: error.status, type: 'invalid_request_error' });
      }
      throw new LlmError('batch operation failed', { status: 500, type: 'internal_error' });
    }
  };
}
