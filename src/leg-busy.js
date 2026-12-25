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
 * Puts the leg to ask now at `chain[from]`, in place: `first` (it holds the conversation) when it is
 * one of the pool, else the least loaded, declared order on a tie. The pool is the run of legs from
 * `from` on with the same `poolOf` (null: a leg that is in none). `loadOf` is a leg's requests over
 * its slots: below 1 it has one free. The other legs keep their order.
 */
export function freeLegFirst(chain, from, { poolOf, loadOf, first = null }) {
  const pool = poolOf(chain[from]);
  if (pool === null) return;
  let end = from + 1;
  while (end < chain.length && poolOf(chain[end]) === pool) end++;
  let at = first ? chain.indexOf(first) : -1;
  if (at < from || at >= end) {
    // A free slot is a free slot: a leg with one of its two in use is not passed by for an idle one.
    const loads = chain.slice(from, end).map(loadOf).map((load) => (load < 1 ? 0 : load));
    at = from + loads.indexOf(Math.min(...loads));
  }
  if (at > from) chain.splice(from, 0, ...chain.splice(at, 1));
}
