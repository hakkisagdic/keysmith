/**
 * The one place that decides whether a spend cap closes a source for a request: `limits.spend`
 * reach (429), a source whose cap cannot count its answers at all (decision routes, the traycer
 * wire: 400), and a priced-only metered HTTP source asked for a model the price table cannot
 * name (400). Every model-request path asks this before it writes a job, opens a WebSocket or
 * sends bytes upstream.
 */
import { fmtUsd } from './usage.js';

function retryAfterOf(capped, usage) {
  if (capped.window) return capped.retryAfter || 3600;
  if (capped.error) return capped.retryAfter || 5;
  const nowMs = usage?._nowDate ? usage._nowDate().getTime() : Date.now();
  const resetMs = Date.parse(capped.resetAt);
  return Number.isFinite(resetMs) ? Math.max(1, Math.ceil((resetMs - nowMs) / 1000)) : 3600;
}

/**
 * The refusal `adapter` gets for `sentModel`, or null when the request may go on.
 * `lookupModel` is the model as asked (the sent one may be its `modelMap` target); `scope`
 * only hides spend totals in the cap text.
 *
 * Order: a source that cannot count what it answers (decision, traycer) is closed whole even
 * before its cap is looked at; then the cap itself; then an unpriced model on a metered source.
 */
export function spendRefusal(cfg, usage, adapter, sentModel, { lookupModel = sentModel, scope = null, extraUsd = 0, extraUsdFor = null } = {}) {
  const spendCfg = cfg?.limits?.spend;
  if (!spendCfg || !usage || !adapter) return null;
  const adaptersCfg = cfg?.adapters;
  const opts = { adaptersCfg, model: lookupModel, upstreamModel: sentModel };
  const whole = typeof usage.unpricedOnCap === 'function' ? usage.unpricedOnCap(spendCfg, adapter, opts) : null;
  if (whole?.whole) return unpricedRefusal(whole, sentModel || lookupModel, adapter);
  if (typeof usage.checkSpendCap !== 'function') return null;
  const capped = usage.checkSpendCap(spendCfg, adapter, { adaptersCfg, extraUsd, extraUsdFor });
  if (capped) {
    return {
      kind: 'cap',
      capped,
      message: spendCapMessage(capped, scope),
      status: 429,
      type: 'rate_limit_error',
      provider: adapter.id,
      retryAfter: retryAfterOf(capped, usage),
    };
  }
  const unpriced = typeof usage.unpricedOnCap === 'function' ? usage.unpricedOnCap(spendCfg, adapter, opts) : null;
  return unpriced ? unpricedRefusal(unpriced, sentModel || lookupModel, adapter) : null;
}

function unpricedRefusal(unpriced, model, adapter) {
  const source = unpriced.target || adapter.id || '(unknown source)';
  const message = unpriced.whole
    ? `${source} has a spend cap that cannot count what it answers, so it is closed`
    : `${model || '(no model)'}: its price is not known, and ${source} has a spend cap, so it is closed for this model; add a price (pricing) to open it`;
  return {
    kind: 'unpriced',
    unpriced,
    message,
    status: 400,
    type: 'invalid_request_error',
    retriable: false,
    provider: adapter.id,
  };
}

/** The 429's message of a spend cap that refuses: a scoped key (`scope`) is not told the spend. */
export function spendCapMessage(capped, scope) {
  if (capped.window) return windowCapMessage(capped, scope);
  if (capped.error) return `spend cap for ${capped.kind} "${capped.target}" (${fmtUsd(capped.cap)} monthly cap in ${capped.month}, resets ${capped.resetAt}): refusing request because the usage log is unreadable (${capped.error})`;
  return scope
    ? `spend cap reached for ${capped.kind} "${capped.target}" (${fmtUsd(capped.cap)} monthly cap in ${capped.month}, resets ${capped.resetAt})`
    : `spend cap reached for ${capped.kind} "${capped.target}": spent ${fmtUsd(capped.spent)} of ${fmtUsd(capped.cap)} monthly cap in ${capped.month} (resets ${capped.resetAt})`;
}

/** The 429's message of a windowed spend cap (limits.spend `{ usd, since, until }`) that refuses. */
export function windowCapMessage(capped, scope) {
  const who = `${capped.kind} "${capped.target}"`;
  const w = capped.window || {};
  if (w.invalid) return `spend cap for ${who} has an invalid window (limits.spend: ${w.invalid}): refusing every request until it is fixed`;
  const span = `${fmtUsd(capped.cap)} in total from ${w.since} until ${w.until}`;
  switch (capped.windowStatus) {
    case 'unreadable':
      return `spend cap for ${who} (${span}): refusing request because the usage log is unreadable (${capped.error})`;
    case 'not open':
      return `spend cap for ${who} (${span}) has not opened yet: refusing requests before ${w.since}`;
    case 'closed':
      return `spend cap for ${who} (${span}) closed on ${w.until}: refusing requests after its window`;
    default:
      return scope ? `spend cap reached for ${who} (${span})` : `spend cap reached for ${who}: spent ${fmtUsd(capped.spent)} of ${span}`;
  }
}
