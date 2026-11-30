import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from './redact.js';

let cachedPath = null;
let cachedMap = new Map();

/**
 * Path to the recorded upstream rate-limit snapshots.
 * Defaults to `~/.polyctl/keysmith/ratelimits.json`, overridden by `KEYSMITH_RATELIMITS_FILE`.
 */
export function rateLimitsPath() {
  const override = (process.env.KEYSMITH_RATELIMITS_FILE || '').trim();
  return override || path.join(os.homedir(), '.polyctl', 'keysmith', 'ratelimits.json');
}

/** Clear the in-process rate-limit cache (used by tests across env changes). */
export function resetRateLimitsCache() {
  cachedPath = null;
  cachedMap.clear();
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function iterHeaders(headers) {
  if (!headers || typeof headers !== 'object') return [];
  if (typeof headers.entries === 'function') {
    return Array.from(headers.entries());
  }
  if (typeof headers.forEach === 'function') {
    const pairs = [];
    headers.forEach((value, key) => pairs.push([key, value]));
    return pairs;
  }
  return Object.entries(headers).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]);
}

function parseHeaderValue(raw) {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : s;
  }
  return s;
}

function readDiskObject(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isPlainObject(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (isPlainObject(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeJsonAtomic(file, doc) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

/**
 * Record `x-ratelimit-*` headers (plus `retry-after` on 429) from an upstream response.
 * No-op when no `x-ratelimit-*` header is present. Never throws into the request path.
 */
export function noteRateLimits(sourceId, model, headers, opts = {}) {
  try {
    if (typeof sourceId !== 'string' || !sourceId.trim() || !headers || typeof headers !== 'object') {
      return false;
    }
    const id = sourceId.trim();
    const collected = {};
    let hasRateLimit = false;
    const includeRetryAfter = opts?.status === 429 || opts?.status === undefined;

    for (const [rawKey, rawVal] of iterHeaders(headers)) {
      if (rawKey == null || rawVal == null) continue;
      const name = String(rawKey).trim().toLowerCase();
      if (!name) continue;
      if (name.startsWith('x-ratelimit-')) {
        hasRateLimit = true;
        collected[name] = redactSecrets(String(rawVal).trim());
      } else if (includeRetryAfter && name === 'retry-after') {
        collected[name] = redactSecrets(String(rawVal).trim());
      }
    }

    if (!hasRateLimit) return false;

    const raw_headers = {};
    for (const k of Object.keys(collected).sort()) {
      raw_headers[k] = collected[k];
    }

    const cleanModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const nowMs = typeof opts?.now === 'function' ? opts.now() : Date.now();
    const entry = {
      source: id,
      ...(cleanModel ? { model: cleanModel } : {}),
      captured_at: new Date(nowMs).toISOString(),
      limit_requests: parseHeaderValue(raw_headers['x-ratelimit-limit-requests'] ?? raw_headers['x-ratelimit-requests-limit'] ?? raw_headers['x-ratelimit-limit']),
      remaining_requests: parseHeaderValue(raw_headers['x-ratelimit-remaining-requests'] ?? raw_headers['x-ratelimit-requests-remaining'] ?? raw_headers['x-ratelimit-remaining']),
      reset_requests: parseHeaderValue(raw_headers['x-ratelimit-reset-requests'] ?? raw_headers['x-ratelimit-requests-reset'] ?? raw_headers['x-ratelimit-reset']),
      limit_tokens: parseHeaderValue(raw_headers['x-ratelimit-limit-tokens'] ?? raw_headers['x-ratelimit-tokens-limit']),
      remaining_tokens: parseHeaderValue(raw_headers['x-ratelimit-remaining-tokens'] ?? raw_headers['x-ratelimit-tokens-remaining']),
      reset_tokens: parseHeaderValue(raw_headers['x-ratelimit-reset-tokens'] ?? raw_headers['x-ratelimit-tokens-reset']),
      raw_headers,
    };

    const file = opts?.file || rateLimitsPath();
    if (cachedPath !== file) {
      cachedPath = file;
      cachedMap.clear();
    }

    const disk = readDiskObject(file);
    const merged = {};
    for (const [k, v] of cachedMap) merged[k] = v;
    for (const [k, v] of Object.entries(disk)) {
      const prev = merged[k];
      if (!prev || String(v?.captured_at || '') >= String(prev?.captured_at || '')) {
        merged[k] = v;
      }
    }
    merged[id] = entry;
    cachedMap.set(id, entry);

    try {
      writeJsonAtomic(file, merged);
    } catch {}
    return true;
  } catch {
    return false;
  }
}

/** Read recorded rate-limit snapshots from disk (never throws or makes network requests). */
export function readRateLimits(file = rateLimitsPath()) {
  return readDiskObject(file);
}

/** Format recorded rate-limit entries as human-readable lines for CLI `usage` and `status`. */
export function formatRateLimitLines(limits) {
  if (!isPlainObject(limits)) return [];
  const ids = Object.keys(limits)
    .filter((id) => isPlainObject(limits[id]))
    .sort();
  if (!ids.length) return [];

  const w = Math.max(8, ...ids.map((id) => id.length));
  return ids.map((id) => {
    const e = limits[id];
    const parts = [];
    if (e.remaining_requests != null || e.limit_requests != null) {
      const rst = e.reset_requests != null ? ` (reset ${e.reset_requests})` : '';
      parts.push(`${e.remaining_requests ?? '?'}/${e.limit_requests ?? '?'} req${rst}`);
    }
    if (e.remaining_tokens != null || e.limit_tokens != null) {
      const rst = e.reset_tokens != null ? ` (reset ${e.reset_tokens})` : '';
      parts.push(`${e.remaining_tokens ?? '?'}/${e.limit_tokens ?? '?'} tok${rst}`);
    }
    if (e.raw_headers && e.raw_headers['retry-after'] != null) {
      parts.push(`retry-after ${e.raw_headers['retry-after']}`);
    }
    if (!parts.length && isPlainObject(e.raw_headers)) {
      const fallback = Object.entries(e.raw_headers)
        .slice(0, 3)
        .map(([k, v]) => `${k}=${v}`);
      if (fallback.length) parts.push(fallback.join(', '));
    }
    if (e.model) parts.push(e.model);
    if (e.captured_at) parts.push(`@ ${e.captured_at}`);
    return `${id.padEnd(w)}  ${parts.join(' · ')}`;
  });
}
