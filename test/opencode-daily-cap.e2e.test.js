/**
 * FAB-4781 acceptance 2, end to end against a client that retries the way opencode 1.19.5 does
 * (test/opencode-retry.js): a 429 with retry-after is slept on in full; a retryable answer with no
 * retry-after is tried again after a short backoff, at most 5 times; any other answer ends the run
 * at once, its text on stderr and rc 1. The client also starts a helper process at launch, the way
 * opencode starts its own, and it ignores SIGTERM (so does the helper): the worst case for the
 * landing kit's TERM -> KILL chain.
 *
 * Three runs, each against a server on 127.0.0.1 that this test opens and closes:
 *   (a) a key at its daily cap (perDay 0) on a real keysmith: the client ends at once with the
 *       daily-cap text, after one request;
 *   (b) a model pinned to a source whose local day limit is used up (catalogue.js): the same, with
 *       the source, the limit and the local reset time in the text;
 *   (c) the old answer, a 429 with `retry-after: 3600`: the client sleeps, and the kit's chain
 *       (SIGTERM to the process group at the job's limit, SIGKILL 5 s later; landing-kit
 *       lib/kit_child.zsh, KIT_CHILD_GRACE=5) ends the client and its helper.
 * No real opencode and no network beyond 127.0.0.1. Real opencode, measured by hand on 11 Dec 2026,
 * is the evidence in the work item: 429 without retry-after ended after 9 requests in 144 s (109 s
 * on a warm cache, 182 s on a cold one); 429 with retry-after 10800 waited until stopped.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { KIT_QUOTA } from './opencode-retry.js';

// Marked FAKE on purpose: these keys only ever exist in this temp config and a temp file.
const CAPPED = 'ks_FAKE-EXAMPLE-' + crypto.randomBytes(12).toString('base64url');
const FREE = 'ks_FAKE-EXAMPLE-' + crypto.randomBytes(12).toString('base64url');
const BOUND_MS = 180_000; // the admin's bound: the client fails within 3 minutes with a clear error
const KIT_LIMIT_MS = 3_000; // the job's limit in run (c), short so the gate stays fast
const KIT_CHILD_GRACE_MS = 5_000;

const RETRY_RULES = new URL('./opencode-retry.js', import.meta.url).href;
const CLIENT = `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { opencodeRetries } from ${JSON.stringify(RETRY_RULES)};
const [base, keyFile, model] = process.argv.slice(2);
// A helper started at launch, in the client's own process group, deaf to SIGTERM like the client.
const helper = spawn('/bin/sh', ['-c', 'trap "" TERM; exec sleep 600'], { stdio: 'ignore' });
process.on('SIGTERM', () => {});
process.stdout.write('helper ' + helper.pid + '\\n');
const end = (rc, text) => { helper.kill('SIGKILL'); if (text) process.stderr.write(text + '\\n'); process.exit(rc); };
const key = fs.readFileSync(keyFile, 'utf8').trim();
for (let attempt = 1; ; attempt++) {
  let res, text;
  try {
    res = await fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
    });
    text = await res.text();
  } catch (e) { end(1, 'Error: ' + e.message); }
  if (res.ok) { process.stdout.write(text + '\\n'); end(0); }
  if (!opencodeRetries(res.status, text) || attempt > 5) end(1, 'Error: ' + res.status + ' ' + text);
  const ra = res.headers.get('retry-after');
  await new Promise((r) => setTimeout(r, ra != null ? Number(ra) * 1000 : 50 * 2 ** (attempt - 1)));
}
`;

function tmpRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-oc-e2e-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const client = path.join(root, 'opencode-like.mjs');
  fs.writeFileSync(client, CLIENT);
  return { root, client };
}

async function listen(t, server) {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** Starts the client in its own process group (as the kit does); `done` resolves on its exit. */
function startClient({ client, root }, base, key, model) {
  const keyFile = path.join(root, `key-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(keyFile, key, { mode: 0o600 });
  const started = Date.now();
  const child = spawn(process.execPath, [client, base, keyFile, model], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => (stdout += c));
  child.stderr.on('data', (c) => (stderr += c));
  const helperPid = new Promise((resolve) => {
    const look = () => { const m = /helper (\d+)/.exec(stdout); if (m) { child.stdout.off('data', look); resolve(Number(m[1])); } };
    child.stdout.on('data', look);
  });
  const done = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal, ms: Date.now() - started, stdout, stderr })));
  return { child, done, helperPid, started };
}

const gone = (pid) => {
  try { process.kill(pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; }
};
// macOS: a group whose only member left is an unreaped leader answers EPERM; that group is over.
const groupGone = (pgid) => {
  try { process.kill(-pgid, 0); return false; } catch (e) { return e.code === 'ESRCH' || e.code === 'EPERM'; }
};
async function until(cond, deadline) {
  while (!cond()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

/** A real keysmith: CAPPED at perDay 0, FREE uncapped; source tr1 has one request a day and has used it. */
async function keysmith(t, root) {
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'up answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 2 } }));
    });
  });
  const upBase = await listen(t, upstream);
  const catalogue = path.join(root, 'catalogue.json');
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: [{ id: 'tr1-src', reach: { keysmith: 'tr1' }, limits: { requestsPerDay: 1 }, models: [{ id: 'm', tier: 'free' }] }] }));
  // 18:00 local: the day's reset is hours away, far past the 300 s fast-refusal limit.
  const now = () => new Date(2026, 11, 11, 18, 0, 0).getTime();
  const cfg = {
    auth: { enabled: true, keys: [{ key: CAPPED, label: 'e2e', perDay: 0 }, FREE] },
    limits: { fastRefusalSeconds: 300 },
    catalogue,
    adapters: {
      up: { kind: 'http', wire: 'openai', baseUrl: `${upBase}/v1`, apiKey: false, models: ['m'] },
      tr1: { kind: 'http', wire: 'openai', baseUrl: `${upBase}/v1`, apiKey: false, models: ['m'] },
    },
    aliases: {},
  };
  const usage = new UsageLog(path.join(root, 'usage.jsonl'), { now });
  const server = createServer(new Gateway(cfg, { usage, now }), cfg, { usage, log: () => {}, now });
  const requests = [];
  server.on('request', (req) => requests.push(req.url));
  const base = await listen(t, server);
  const first = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${FREE}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'tr1/m', messages: [{ role: 'user', content: 'hi' }] }) });
  assert.equal(first.status, 200, 'tr1 spends its one request of the day');
  await first.text();
  requests.length = 0;
  return { base, requests };
}

/** The client ended by itself, fast, with rc != 0, the given text and after one request; its helper went with it. */
async function assertEndsAtOnce(t, run, requests, text, where) {
  const out = await run.done;
  const helper = await run.helperPid;
  t.diagnostic(`${where}: rc=${out.code} after ${requests.length} request(s) in ${out.ms} ms`);
  assert.equal(out.signal, null, `${where}: it ended by itself`);
  assert.notEqual(out.code, 0, `${where}: rc != 0`);
  assert.ok(out.ms < BOUND_MS, `${where}: ${out.ms} ms, under ${BOUND_MS / 1000} s`);
  assert.ok(out.ms < 10_000, `${where}: in practice seconds, not the retry calendar: ${out.ms} ms`);
  assert.equal(requests.length, 1, `${where}: one request, no retry: ${requests.join(', ')}`);
  assert.match(out.stderr, text, `${where}: ${out.stderr}`);
  assert.match(out.stderr, KIT_QUOTA, `${where}: the kit's quota pattern sees it`);
  assert.match(out.stderr, /^Error: 402 /m, `${where}: the 402 answer reached the client`);
  assert.ok(!out.stderr.includes(CAPPED) && !out.stderr.includes(FREE), `${where}: no key in the client's output`);
  assert.ok(await until(() => gone(helper), Date.now() + 2_000), `${where}: the helper ${helper} is gone`);
}

test('an opencode-like client ends at once with a clear error at a daily cap and at a local limit; one stuck on retry-after is ended by the kit chain', { timeout: 30_000 }, async (t) => {
  const dir = tmpRoot(t);
  const ks = await keysmith(t, dir.root);

  // (a) the key's daily cap
  await assertEndsAtOnce(t, startClient(dir, ks.base, CAPPED, 'up/m'), ks.requests,
    /this key's daily cap on requests is used up for today; it resets at local midnight, in 6 h/, '(a) daily cap');

  // (b) the source's local day limit, on a model pinned to that source
  ks.requests.length = 0;
  await assertEndsAtOnce(t, startClient(dir, ks.base, FREE, 'tr1/m'), ks.requests,
    /tr1: local limit reached \(requests per day\); resets at 00:00 local/, '(b) local limit');

  // (c) the answer before this item: 429 with a retry-after of an hour
  let oldHits = 0;
  const old = http.createServer((req, res) => {
    oldHits++;
    req.resume();
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '3600' });
    res.end(JSON.stringify({ error: { message: "keysmith: this key's daily cap of 8000 requests is used up for today", type: 'rate_limit_error' } }));
  });
  const oldBase = await listen(t, old);
  const run = startClient(dir, oldBase, CAPPED, 'up/m');
  const helper = await run.helperPid;
  const pgid = run.child.pid;
  t.after(() => { try { process.kill(-pgid, 'SIGKILL'); } catch {} });
  const exited = await Promise.race([run.done.then(() => true), new Promise((r) => setTimeout(() => r(false), KIT_LIMIT_MS))]);
  assert.equal(exited, false, '(c) the client is still asleep on retry-after at the job limit');
  assert.equal(oldHits, 1, '(c) one request, then the hour-long sleep');
  // The kit's chain at the limit: TERM to the group, KILL to the group after the grace.
  const termAt = Date.now();
  process.kill(-pgid, 'SIGTERM');
  await new Promise((r) => setTimeout(r, KIT_CHILD_GRACE_MS));
  assert.equal(gone(helper), false, '(c) both ignore SIGTERM: only the KILL ends them (the worst case)');
  try { process.kill(-pgid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  const deadline = run.started + KIT_LIMIT_MS + 10_000;
  const out = await run.done;
  assert.equal(out.signal, 'SIGKILL', '(c) the client was ended by the KILL');
  assert.ok(await until(() => gone(helper) && groupGone(pgid), deadline), '(c) client and helper gone within the limit + 10 s');
  const endMs = Date.now() - run.started;
  t.diagnostic(`(c) retry-after 3600: asleep at ${KIT_LIMIT_MS} ms, TERM at ${termAt - run.started} ms, group gone at ${endMs} ms`);
  assert.ok(endMs <= KIT_LIMIT_MS + 10_000, `(c) ${endMs} ms`);
});
