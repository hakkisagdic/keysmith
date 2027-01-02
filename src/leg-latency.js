import { redactSecrets } from './redact.js';

const WINDOW_SIZE = 100;
const MAX_LEGS = 256;
const MAX_TARGET_LENGTH = 512;
/** Answers a leg needs before `routing.order: "latency"` may move it. */
export const ORDER_MIN_SAMPLES = 5;
/** Requests a leg may be kept behind its declared place before it is measured anew. */
export const ORDER_REMEASURE_AFTER = 100;
const FAILURE_HOLD_MS = 60_000;
const FAILURES_TO_FORGET = 3;

/** `routing.order`: `{ order, error }`. Absent is the declared order; so is a bad value, which doctor names. */
export function resolveRoutingOrder(cfg) {
  const order = cfg?.routing?.order ?? 'declared';
  if (order === 'declared' || order === 'latency') return { order, error: null };
  return { order: 'declared', error: 'routing.order must be "declared" or "latency" — legs keep their declared order' };
}

/**
 * `legs` reordered by latency: only inside a run of consecutive legs of the same group, and only
 * among the places of the legs `msOf` has a figure for (ties as declared). A leg held back (Infinity)
 * goes behind the unmeasured ones too. `first` (a leg, or null) goes to the front of its run.
 */
export function latencyOrder(legs, { groupOf, msOf, first = null }) {
  const out = [];
  for (let start = 0, end; start < legs.length; start = end) {
    const group = groupOf(legs[start]);
    for (end = start + 1; end < legs.length && groupOf(legs[end]) === group; end++);
    let run = legs.slice(start, end);
    const measured = run.map((leg, i) => ({ leg, i, ms: msOf(leg) })).filter((x) => x.ms != null);
    const byMs = [...measured].sort((a, b) => (a.ms === b.ms ? 0 : a.ms - b.ms));
    measured.forEach(({ i }, k) => { run[i] = byMs[k].leg; });
    const held = new Set(measured.filter((x) => x.ms === Infinity).map((x) => x.leg));
    if (held.size) run = [...run.filter((leg) => !held.has(leg)), ...run.filter((leg) => held.has(leg))];
    const at = run.indexOf(first);
    if (at > 0) run.unshift(...run.splice(at, 1));
    out.push(...run);
  }
  return out;
}

const p50 = (sorted) => sorted[Math.ceil(sorted.length * 0.5) - 1];

/** Completed attempts by adapter/model, in completion order. Never seeded from the usage log. */
export class LegLatency {
  #legs = new Map();

  /** `ok`: the leg answered (false: it failed, null: neither). Only answers count as speed in the leg order. */
  record(target, ms, { ok = true, at = 0 } = {}) {
    if (target.length > MAX_TARGET_LENGTH || !Number.isFinite(ms)) return;
    const window = this.#legs.get(target) || { samples: [], next: 0, answers: [], behind: 0, failures: 0, failedAt: null };
    window.samples[window.next] = Math.max(0, Math.round(ms));
    window.next = (window.next + 1) % WINDOW_SIZE;
    window.behind = 0;
    if (ok) {
      window.answers.push(Math.max(0, Math.round(ms)));
      if (window.answers.length > WINDOW_SIZE) window.answers.shift();
      window.failures = 0;
      window.failedAt = null;
    } else if (ok === false) {
      window.failedAt = at;
      if (++window.failures >= FAILURES_TO_FORGET) window.answers = [];
    }
    // Even a source that accepts arbitrary model ids cannot grow the map without bound.
    this.#legs.delete(target);
    this.#legs.set(target, window);
    if (this.#legs.size > MAX_LEGS) this.#legs.delete(this.#legs.keys().next().value);
  }

  /**
   * What the leg order goes by: Infinity (behind the other legs) for a minute after a failed
   * attempt, however few answers the leg has; else the p50 of its answers, null below ORDER_MIN_SAMPLES.
   */
  orderMs(target, now) {
    const window = this.#legs.get(target);
    if (!window) return null;
    if (window.failedAt != null && now - window.failedAt < FAILURE_HOLD_MS) return Infinity;
    if (window.answers.length < ORDER_MIN_SAMPLES) return null;
    return p50([...window.answers].sort((a, b) => a - b));
  }

  /** A request kept the leg behind its declared place: after enough of them its answers are too old to go by. */
  keptBehind(target) {
    const window = this.#legs.get(target);
    if (!window || ++window.behind < ORDER_REMEASURE_AFTER) return;
    window.behind = 0;
    window.answers = [];
  }

  /** Forget every recorded leg of `id` (e.g. when the adapter was removed on reload). */
  clearAdapter(id) {
    const prefix = `${id}/`;
    for (const target of [...this.#legs.keys()]) {
      if (target.startsWith(prefix)) this.#legs.delete(target);
    }
  }

  /** With `orderAt` (a time), each leg also carries `order`: what orderMs() says of it then. */
  snapshot({ orderAt = null } = {}) {
    const legs = [];
    for (const [target, { samples }] of this.#legs) {
      const sorted = [...samples].sort((a, b) => a - b);
      const count = sorted.length;
      legs.push({
        target: redactSecrets(target).replace(/[\x00-\x1f\x7f-\x9f]/g, '\uFFFD'),
        count,
        p50Ms: p50(sorted),
        p95Ms: sorted[Math.ceil(count * 0.95) - 1],
        ...(orderAt == null ? {} : { order: orderEntry(this.orderMs(target, orderAt)) }),
      });
    }
    legs.sort((a, b) => a.target.localeCompare(b.target));
    return { windowSize: WINDOW_SIZE, legs };
  }
}

// JSON has no Infinity: a leg held behind the others says `held`.
function orderEntry(ms) {
  if (ms == null) return null;
  return ms === Infinity ? { held: true } : { p50Ms: ms };
}

/** orderMs() read back from a snapshot of another process (`keysmith route explain`). */
export function orderMsFrom(legs) {
  const byTarget = new Map(legs.map(({ target, order }) => [target, order]));
  return (target) => {
    const order = byTarget.get(target);
    return order?.held ? Infinity : order?.p50Ms ?? null;
  };
}

/** The legs a `route explain` could place by speed, in words. */
export function orderText(order) {
  const legs = order.map((l) => `${l.target} ${l.held ? 'held back after a failure' : `p50 ${l.p50Ms} ms`}`).join(', ');
  return `latency (${legs || 'no leg measured: declared order'})`;
}
