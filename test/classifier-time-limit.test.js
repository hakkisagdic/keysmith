/**
 * The classifier of a virtual model has a time limit of its own (`classifierTimeoutMs`), handed to the adapter as an
 * abort. That is keysmith's limit and not a caller who left: the source was asked, did not answer in time, and is
 * counted. No network but the servers of this file.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { isSourceFailure } from '../src/circuit-breaker.js';
import { Gateway } from '../src/gateway.js';
import { UsageLog } from '../src/usage.js';

const LIMIT = 150;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-classifier-limit-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Listen until the test is over; the port. */
async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', (s) => sockets.add(s.on('error', () => {})));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => {
    for (const s of sockets) s.destroy();
    server.close(r);
  }));
  return server.address().port;
}

/** A peer that takes the connection and never says a word of TLS: the connection stays one that is being set up. */
const mutePeer = async (t, onConnection = () => {}) => `https://127.0.0.1:${await listen(t, net.createServer(onConnection))}/v1`;

let n = 0;
/** One classifier call: its usage row, what the source's limits counted ([minute, day]) and the error the adapter ended with. */
async function classify(baseUrl, { classifierTimeoutMs = LIMIT, signal = null } = {}) {
  const catalogue = path.join(dir, `catalogue-${++n}.json`);
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: [{ id: 'c-src', reach: { keysmith: 'c' }, limits: { requestsPerMinute: 5, requestsPerDay: 5 }, models: [] }] }));
  const usage = new UsageLog(path.join(dir, `usage-${n}.jsonl`));
  const gateway = new Gateway({
    adapters: { c: { kind: 'http', wire: 'openai', baseUrl, apiKey: false, models: ['m'], timeoutMs: 60_000 } },
    catalogue,
    virtualModels: { 'auto/x': { classifier: 'c/m', classifierTimeoutMs, tiers: { simple: ['c/m'], medium: ['c/m'], complex: ['c/m'] } } },
  }, { log: () => {}, usage });
  // The row is written at the deadline: the adapter may still be ending its request then.
  const adapter = gateway.adapters.get('c');
  const { complete } = adapter;
  const ended = new Promise((resolve) => {
    adapter.complete = async function* (opts) {
      try {
        yield* complete.call(adapter, opts);
        resolve(null);
      } catch (e) {
        resolve(e);
        throw e;
      }
    };
  });
  await gateway.explainRoute('auto/x', 'FAKE prompt', { signal });
  await gateway.settleClassifierCalls();
  const error = await ended;
  const s = gateway.catalogue.state.get('c');
  return { row: usage.tail(1)[0], counts: [s.minute.length, s.dayCount], error };
}

test('the classifier\'s time limit that runs out while the connection is set up: counted, and a failure of the source; a caller who left is taken back', async (t) => {
  const { row, counts, error } = await classify(await mutePeer(t));
  assert.deepEqual([row.purpose, row.status, row.reason, row.requests], ['classifier', 'error', 'classifier_timeout', 1]);
  assert.deepEqual(counts, [1, 1]);
  assert.deepEqual([error.status, error.notAsked, isSourceFailure(error)], [504, undefined, true]);
  assert.match(error.message, /classifier timed out after 150ms/);

  const gone = new AbortController();
  const left = await classify(await mutePeer(t, () => gone.abort(new Error('client disconnected'))), { classifierTimeoutMs: 60_000, signal: gone.signal });
  assert.deepEqual([left.row.requests, left.counts], [0, [0, 0]]);
  assert.deepEqual([left.error.status, left.error.notAsked, isSourceFailure(left.error)], [499, true, false]);
});

test('the classifier\'s time limit that runs out after the request had left is named as what it is, not as a client that left', async (t) => {
  const port = await listen(t, http.createServer((req) => req.resume()));
  const { row, counts, error } = await classify(`http://127.0.0.1:${port}/v1`);
  assert.deepEqual([row.reason, row.requests, counts], ['classifier_timeout', 1, [1, 1]]);
  assert.deepEqual([error.status, isSourceFailure(error)], [504, true]);
  assert.match(error.message, /classifier timed out after 150ms/);
});
