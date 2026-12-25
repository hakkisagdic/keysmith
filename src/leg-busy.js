/**
 * routing.whenBusy: what an alias or a virtual model does when the leg whose turn it is has every
 * process slot (`maxConcurrent`) in use, and an equal of it has one free.
 */

/** `routing.whenBusy`: `{ whenBusy, error }`. Absent is "wait", as it always was; so is a bad value, which doctor names. */
export function resolveWhenBusy(cfg) {
  const whenBusy = cfg?.routing?.whenBusy ?? 'wait';
  if (whenBusy === 'wait' || whenBusy === 'next') return { whenBusy, error: null };
  return { whenBusy: 'wait', error: 'routing.whenBusy must be "wait" or "next" — a request waits for the leg whose turn it is' };
}

/**
 * How busy a leg is, for freeLegFirst: 1 and up when its slots are all in use. Below that a free slot
 * is a free slot: a leg with one of its two in use is not passed by for an idle one. `awaited`: its
 * bridge sessions whose tool result is with the client. They hold no slot, but come back for one, so
 * a free leg that would then have none left for them goes behind one that keeps it.
 */
export function legLoad({ taken, max, awaited = 0 }) {
  if (taken >= max) return taken / max;
  const short = Math.max(0, awaited - (max - taken - 1));
  return short / (short + 1);
}

/**
 * Puts the leg to ask now at `chain[from]`, in place: `first` (it holds the conversation) when it is
 * one of the pool, else the least loaded (`loadOf`: legLoad), declared order on a tie. The pool is the run of
 * legs from `from` on with the same `poolOf` (null: a leg that is in none). The other legs keep their
 * order. Returns the legs that may take the request, the one to ask now first: `first` alone, or the pool.
 */
export function freeLegFirst(chain, from, { poolOf, loadOf, first = null }) {
  const pool = poolOf(chain[from]);
  if (pool === null) return [chain[from]];
  let end = from + 1;
  while (end < chain.length && poolOf(chain[end]) === pool) end++;
  let at = first ? chain.indexOf(first) : -1;
  if (at < from || at >= end) {
    const loads = chain.slice(from, end).map(loadOf);
    at = from + loads.indexOf(Math.min(...loads));
  } else end = from + 1;
  if (at > from) chain.splice(from, 0, ...chain.splice(at, 1));
  return chain.slice(from, end);
}
