// The panel's read-only screens as JSON. Numbers only: no prompt or completion text is ever
// read here, and no credential, header value or key leaves this file.
import { usageSummary, spendCapsOf } from '../status-page.js';

const PAID_BASES = new Set(['metered', 'paid']);

/** Why the provider refuses a source's own account (`state`, `detail`), for its owner, or null. Its last answer, not a guess. */
function refusedAccount(id, adapter) {
  if (adapter?.loginRefused) return { state: 'login-refused', detail: loginText(id, adapter) };
  if (adapter?.outOfCredit) return { state: 'no-credit', detail: `${id} kredi ya da ödeme istiyor (402): modeller listede, ama çağrılara cevap vermiyor` };
  return null;
}

function loginText(id, adapter) {
  if (adapter.keyHeld) return `${id} anahtarı reddedildi; dosyasındaki yeni anahtar, ayar dosyasındaki son değişiklik okunamadığı ya da geçersiz olduğu için kullanılmıyor: ayarı düzeltin`;
  return adapter.signIn
    ? `${id} girişi reddedildi, yeniden giriş gerekli: Terminal'de ${adapter.signIn}`
    : `${id} anahtarı reddedildi (401): anahtarı yenileyin`;
}

/** `{ uptimeS, requests24h, failures24h, blocked24h, tokensIn, tokensOut, breakers, responseCache, loadErrors, accountErrors, usageErrors, spend }` */
export function statusJson({ gateway, cfg, usage, startedAt, responseCache, now = Date.now() }) {
  const summary = usageSummary(usage);
  let breakers = [];
  try {
    breakers = gateway?.breakers?.snapshot?.() || [];
  } catch {}
  const stats = responseCache && typeof responseCache.stats === 'function' ? responseCache.stats() : null;
  return {
    uptimeS: Math.max(0, Math.round((now - startedAt) / 1000)),
    requests24h: summary.requests || 0,
    failures24h: summary.failures || 0,
    blocked24h: summary.blocked || 0,
    tokensIn: summary.tokensIn || 0,
    tokensOut: summary.tokensOut || 0,
    breakers: breakers.map((b) => ({
      adapter: b.adapter,
      state: b.state,
      consecutiveFailures: b.consecutiveFailures,
      failureThreshold: b.failureThreshold,
      retryAfterMs: b.retryAfterMs,
      trips: b.trips,
    })),
    responseCache: stats
      ? { hits: stats.hits ?? 0, misses: stats.misses ?? 0, entries: stats.entries ?? 0 }
      : null,
    loadErrors: Object.entries(gateway?.loadErrors || {}).map(([adapter, why]) => ({ adapter, why: String(why) })),
    accountErrors: [...(gateway?.adapters?.values?.() || [])].filter((a) => !a.disabled && refusedAccount(a.id, a)).map((a) => ({ adapter: a.id, why: refusedAccount(a.id, a).detail })),
    usageErrors: (usage?.readErrors?.() || []).map(String),
    spend: spendCapsOf(usage, cfg).map((s) => ({
      target: s.target, kind: s.kind, spent: s.spent ?? null, cap: s.cap ?? null, exceeded: !!s.exceeded, error: s.error ? String(s.error) : null,
    })),
  };
}

function modelIds(raw, adapter) {
  const out = [];
  const add = (m) => {
    const id = typeof m === 'string' ? m : m && typeof m === 'object' && typeof m.id === 'string' ? m.id : null;
    if (id && !out.includes(id)) out.push(id);
  };
  if (Array.isArray(raw?.models)) raw.models.forEach(add);
  else if (raw?.models && typeof raw.models === 'object') Object.keys(raw.models).forEach(add);
  if (!out.length && raw?.defaultModel) add(raw.defaultModel);
  if (!out.length && typeof adapter?.defaultModel === 'string') add(adapter.defaultModel);
  return out;
}

/** The cost basis that applies to a source, named the way the usage log names it. */
export function effectiveCostBasis(raw, adapter, kind) {
  const given = adapter?.costBasis || raw?.costBasis || null;
  if (given) return given;
  return kind === 'cli' ? 'subscription' : kind === 'http' ? 'metered' : null;
}

/** One row per configured source. Health is read from state the gateway already holds: no upstream call. */
export function sourcesJson({ gateway, cfg }) {
  const breakers = new Map();
  try {
    for (const b of gateway?.breakers?.snapshot?.() || []) breakers.set(b.adapter, b);
  } catch {}
  const loadErrors = gateway?.loadErrors || {};
  const rows = [];
  for (const [id, raw] of Object.entries(cfg?.adapters || {})) {
    if (!raw || typeof raw !== 'object') continue;
    const adapter = gateway?.adapters?.get?.(id) || null;
    const kind = adapter?.kind || raw.kind || (raw.baseUrl ? 'http' : 'cli');
    const closed = Boolean(adapter && gateway.closedError?.(adapter));
    const enabled = !(raw.disabled || adapter?.disabled || closed);
    const br = breakers.get(id);
    let health;
    if (Object.hasOwn(loadErrors, id)) health = { state: 'load-error', detail: String(loadErrors[id]) };
    else if (closed) health = { state: 'closed', detail: null };
    else if (!enabled) health = { state: 'disabled', detail: null };
    else if (refusedAccount(id, adapter)) health = refusedAccount(id, adapter);
    else if (br && br.state !== 'closed') health = { state: `breaker-${br.state}`, detail: null };
    else health = { state: 'ok', detail: null };
    const basis = effectiveCostBasis(raw, adapter, kind);
    rows.push({
      id,
      kind,
      enabled,
      health: { ...health, path: raw.health && typeof raw.health.path === 'string' ? raw.health.path : null },
      models: modelIds(raw, adapter),
      costBasis: basis,
      paid: PAID_BASES.has(basis),
    });
  }
  return { sources: rows };
}
