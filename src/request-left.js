/**
 * Whether a `fetch` that was aborted had sent anything. `fetch` itself does not say: a request that waits for its
 * connection (DNS, TCP, TLS) and one the source is working on reject alike. Node's fetch (undici) tells it on
 * `node:diagnostics_channel`: a request is created, and later its headers, or its body, are written to a socket.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { subscribe } from 'node:diagnostics_channel';

const running = new AsyncLocalStorage(); // the watch of the fetch whose code runs now
const watches = new WeakMap(); // undici's request -> its watch

subscribe('undici:request:create', ({ request }) => {
  const watch = running.getStore();
  if (!watch) return;
  watch.created = true;
  watches.set(request, watch);
});
// The headers say it first; the body too, for a connection that does not tell of its headers.
for (const name of ['undici:client:sendHeaders', 'undici:request:bodyChunkSent', 'undici:request:bodySent']) {
  subscribe(name, ({ request }) => {
    const watch = watches.get(request);
    if (watch) watch.left = true;
  });
}

/**
 * The reason to abort a request with when a time limit of keysmith's own ends it (`ownLimit`). An adapter gets one
 * signal, for a caller who leaves and for such a limit; the source is to blame for the second only.
 */
export const ownLimitError = (message) => Object.assign(new Error(message), { code: 'ETIMEDOUT', status: 504, ownLimit: true });

/** Whether whoever asked has left: `signal` is aborted, and not by a limit of our own. */
export const callerLeft = (signal) => Boolean(signal?.aborted && !signal.reason?.ownLimit);

/**
 * Run `send`, which calls `fetch` once: `{ run, neverLeft }`. `neverLeft()` is true only when the request was seen
 * waiting and nothing of it was seen going out. Where nothing is told (another `fetch`), it is taken as sent.
 */
export function watchRequest() {
  const watch = { created: false, left: false };
  return { run: (send) => running.run(watch, send), neverLeft: () => watch.created && !watch.left };
}
