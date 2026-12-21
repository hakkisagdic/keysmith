import { redactSecrets } from './redact.js';

const WINDOW_SIZE = 100;
const MAX_LEGS = 256;
const MAX_TARGET_LENGTH = 512;

/** Completed attempts by adapter/model, in completion order. Never seeded from the usage log. */
export class LegLatency {
  #legs = new Map();

  record(target, ms) {
    if (target.length > MAX_TARGET_LENGTH || !Number.isFinite(ms)) return;
    const window = this.#legs.get(target) || { samples: [], next: 0 };
    window.samples[window.next] = Math.max(0, Math.round(ms));
    window.next = (window.next + 1) % WINDOW_SIZE;
    // Even a source that accepts arbitrary model ids cannot grow the map without bound.
    this.#legs.delete(target);
    this.#legs.set(target, window);
    if (this.#legs.size > MAX_LEGS) this.#legs.delete(this.#legs.keys().next().value);
  }

  snapshot() {
    const legs = [];
    for (const [target, { samples }] of this.#legs) {
      const sorted = [...samples].sort((a, b) => a - b);
      const count = sorted.length;
      legs.push({
        target: redactSecrets(target).replace(/[\x00-\x1f\x7f-\x9f]/g, '\uFFFD'),
        count,
        p50Ms: sorted[Math.ceil(count * 0.5) - 1],
        p95Ms: sorted[Math.ceil(count * 0.95) - 1],
      });
    }
    legs.sort((a, b) => a.target.localeCompare(b.target));
    return { windowSize: WINDOW_SIZE, legs };
  }
}
