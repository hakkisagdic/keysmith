/**
 * Daily request caps (`perDay` on a key entry): one gateway in front of a stub upstream, with a
 * clock the test moves. A capped key gets its N requests a local day — every face, adapter and
 * alias, failures included, an alias that fails over counted once — and warns once at 80 % and
 * once at the cap by label, never by key; past it the refusal names the cap and, because local
 * midnight is hours away, is a 402 with no retry-after whose text neither the ai-sdk nor
 * opencode retries (test/opencode-retry.js), so a coder fails now instead of sleeping for hours.
 * A wait short enough to keep (under `limits.fastRefusalSeconds`) stays a 429 with the header. The count survives a restart (it is
 * rebuilt from usage.jsonl) and starts again at midnight.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway.js';
import { createServer, errorBody, finalRefusal } from '../src/server.js';
import { CatalogueLimiter, catalogueLimitError } from '../src/catalogue.js';
import { LlmError } from '../src/util.js';
import { UsageLog } from '../src/usage.js';
import { HTTP_PROFILES } from '../src/profiles.js';
import { fingerprint, redactKey } from '../src/redact.js';
import { describePerDay, parseKeys, targetDecision } from '../src/keys.js';
import { DailyQuota, dayOf, nextMidnight, overCapMessage, overTokensMessage } from '../src/quota.js';
import { KIT_AUTH, KIT_QUOTA, opencodeRetries } from './opencode-retry.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const mint = () => 'ks_' + crypto.randomBytes(24).toString('base64url');
const at = (y, mo, d, h = 0, mi = 0, s = 0) => new Date(y, mo - 1, d, h, mi, s).getTime(); // local time

function assertNoKey(text, key, where) {
  assert.ok(!text.includes(key), `${where}: the full key was printed`);
  for (let i = 3; i + 8 <= key.length; i++) assert.ok(!text.includes(key.slice(i, i + 8)), `${where}: 8 characters of a key were printed`);
}

/* ------------------------------------------------------------------- stub upstream */

const hits = { up: 0, down: 0, err: 0 };

function upstream(req, res) {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    if (req.url.startsWith('/down/')) {
      hits.down++;
      res.writeHead(503, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'overloaded' } }));
    }
    if (req.url.startsWith('/err/')) {
      hits.err++;
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'boom' } }));
    }
    hits.up++;
    if (req.url.endsWith('/embeddings')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [0.1] }], model: body.model }));
    }
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'up answer' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 2 } }));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'up answer' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 2 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
}

/* ----------------------------------------------------------------------- gateways */

/** A gateway over `keys`, its usage log in `dir`, on the clock `clock.t`. */
async function gateway(t, { keys, dir, clock, upRoot }) {
  const cfg = {
    auth: { enabled: true, allowQueryApiKey: true, keys },
    limits: { streamHoldMs: 250 },
    adapters: {
      up: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m', 'e'] },
      down: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/down/v1`, apiKey: false, models: ['m'] },
      err: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/err/v1`, apiKey: false, models: ['m'] },
    },
    aliases: { flaky: ['down/m', 'up/m'] },
  };
  const now = () => clock.t;
  const log = [];
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { now });
  const server = createServer(new Gateway(cfg), cfg, { usage, log: (m) => log.push(m), now });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (key, route, body = null) => {
    const res = await fetch(base + route, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, json: () => JSON.parse(text) };
  };
  return { base, call, log, usageFile: usage.file, close: () => new Promise((r) => server.close(r)) };
}

async function upstreamServer(t) {
  const up = http.createServer(upstream);
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => up.close(r)));
  return `http://127.0.0.1:${up.address().port}`;
}

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const say = (content) => ({ messages: [{ role: 'user', content }] });
/** One request on every face (and a tool request), each a different way in. */
const FACES = [
  ['chat', '/v1/chat/completions', { model: 'up/m', ...say('hi') }],
  ['chat, streamed', '/v1/chat/completions', { model: 'up/m', stream: true, ...say('hi') }],
  ['chat with tools', '/v1/chat/completions', { model: 'up/m', ...say('hi'), tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }] }],
  ['messages', '/v1/messages', { model: 'up/m', max_tokens: 16, ...say('hi') }],
  ['messages, streamed', '/v1/messages', { model: 'up/m', max_tokens: 16, stream: true, ...say('hi') }],
  ['responses', '/v1/responses', { model: 'up/m', input: 'hi' }],
  ['responses, streamed', '/v1/responses', { model: 'up/m', stream: true, input: 'hi' }],
  ['embeddings', '/v1/embeddings', { model: 'up/e', input: 'hi' }],
  ['an alias', '/v1/chat/completions', { model: 'flaky', ...say('hi') }],
];

/**
 * The cap's refusal: a reason that names the cap and no key. `retryAfter` is the header of a wait
 * short enough to keep (a 429); `null` means a daily-cap wait past the fast-refusal limit, which
 * is a 402 with no header and a text no client retries, so it fails now instead of idling to midnight.
 */
function assertOverCap(r, { perDay, retryAfter, keys, label }, where) {
  const err = r.json().error;
  if (retryAfter == null) {
    assert.equal(r.status, 402, `${where}: ${r.text}`);
    assert.equal(r.headers.get('retry-after'), null, `${where}: no retry-after over the fast-refusal limit`);
    assert.equal(err.type, 'quota_exceeded_error', where);
    assert.equal(opencodeRetries(r.status, r.text), false, `${where}: neither the ai-sdk nor opencode retries it: ${r.text}`);
    assert.doesNotMatch(err.message, /retry-after/, `${where}: no seconds count, there is no header to quote`);
  } else {
    assert.equal(r.status, 429, `${where}: ${r.text}`);
    assert.equal(r.headers.get('retry-after'), String(retryAfter), `${where}: retry-after runs to local midnight`);
    assert.equal(err.type, 'rate_limit_error', where);
  }
  assert.equal(r.headers.get('x-keysmith-limit'), `${perDay} requests/day`, `${where}: the header carries the cap`);
  assert.match(err.message, KIT_QUOTA, `${where}: the kit ends the job "quota"`);
  assert.doesNotMatch(r.text, KIT_AUTH, `${where}: it does not read as a bad key`);
  assert.match(err.message, /daily cap on requests/, `${where}: the reason names the cap`);
  assert.match(err.message, /resets at local midnight/, where);
  for (const k of keys) {
    assertNoKey(r.text, k, where);
    assert.ok(!r.text.includes(fingerprint(k)), `${where}: the refusal does not name the key, not even by fingerprint`);
  }
  if (label) assert.ok(!r.text.includes(label), `${where}: nor by its label`);
}

/* ------------------------------------------------------------------------- tests */

test('a capped key gets its N requests a day on every face — then a refusal on every face, and the upstream hears nothing more', async (t) => {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const CAPPED = mint();
  const FREE = mint();
  const perDay = FACES.length;
  const clock = { t: at(2026, 10, 20, 23, 0, 0) };
  const gw = await gateway(t, { keys: [FREE, { key: CAPPED, label: 'ada', perDay }], dir, clock, upRoot });

  for (const [where, route, body] of FACES) {
    const r = await gw.call(CAPPED, route, body);
    assert.equal(r.status, 200, `${where}: ${r.text}`);
  }
  const heard = { ...hits };
  for (const [where, route, body] of FACES) assertOverCap(await gw.call(CAPPED, route, body), { perDay, retryAfter: null, keys: [CAPPED, FREE], label: 'ada' }, where);
  // Over the cap is over the cap however the key comes: by `?api_key=` too.
  const res = await fetch(`${gw.base}/v1/chat/completions?api_key=${encodeURIComponent(CAPPED)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'up/m', ...say('hi') }) });
  const text = await res.text();
  assertOverCap({ status: res.status, text, headers: res.headers, json: () => JSON.parse(text) }, { perDay, retryAfter: null, keys: [CAPPED, FREE], label: 'ada' }, 'by ?api_key=');
  assert.deepEqual(hits, heard, 'no refused request reached the upstream');

  // An uncapped key is untouched by the other key's cap.
  assert.equal((await gw.call(FREE, '/v1/chat/completions', { model: 'up/m', ...say('hi') })).status, 200);

  // The day's first refusal is one usage row (and one log line); the ones after it write nothing.
  const rows = fs.readFileSync(gw.usageFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const limited = rows.filter((e) => e.status === 'limited');
  assert.equal(limited.length, 1, 'one row for the first refusal, none for the rest');
  assert.equal(limited[0].key, `fp:${fingerprint(CAPPED)}`);
  assert.equal(rows.filter((e) => e.key === `fp:${fingerprint(CAPPED)}` && e.status !== 'limited').length, perDay, 'one row per request let in');
  assert.equal(gw.log.filter((l) => /reached its daily cap/.test(l)).length, 1);
  for (const k of [CAPPED, FREE]) assertNoKey(fs.readFileSync(gw.usageFile, 'utf8') + gw.log.join('\n'), k, 'usage.jsonl and the log');
});

test('a key warns once at 80 % and once at its daily cap without naming it, reports near/out, and the refusal carries no retry-after', async (t) => {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const MAIN = mint();
  const KEY = mint();
  const fp = fingerprint(KEY);
  const clock = { t: at(2026, 10, 20, 10, 0, 0) };
  const gw = await gateway(t, { keys: [MAIN, { key: KEY, label: 'ada', perDay: 5 }], dir, clock, upRoot });
  const chat = () => gw.call(KEY, '/v1/chat/completions', { model: 'up/m', ...say('hi') });
  const report = async () => {
    const r = await gw.call(MAIN, '/v1/keysmith/usage');
    assert.equal(r.status, 200, r.text);
    return r.json().daily.find((d) => d.fp === fp);
  };

  for (let i = 1; i <= 3; i++) assert.equal((await chat()).status, 200, `request ${i}`);
  assert.equal(gw.log.filter((l) => /daily cap/.test(l)).length, 0, 'under 80 %: quiet');
  assert.equal((await report()).state, 'ok');

  assert.equal((await chat()).status, 200, 'the fourth: 80 %');
  const near = gw.log.filter((l) => /80% of its daily cap/.test(l));
  assert.equal(near.length, 1, 'one 80 % line');
  assert.match(near[0], /"ada" is at 80% of its daily cap: 4 of 5 requests used/);
  assert.equal((await report()).state, 'near');

  assert.equal((await chat()).status, 200, 'the fifth: the cap');
  const out = gw.log.filter((l) => /is at its daily cap/.test(l));
  assert.equal(out.length, 1, 'one cap line, and it is not the refusal line');
  assert.match(out[0], /"ada" is at its daily cap: 5 of 5 requests used/);
  assert.doesNotMatch(out[0], /reached its daily cap/);
  const full = await report();
  // Known gap: `fp` and `key: fp:…` are main's own fields of this report (read by the CLI and the
  // status page; a separate item). Every field this item added carries neither the key nor its fp.
  const { fp: _fp, key: _key, ...added } = full;
  assert.ok(!JSON.stringify(added).includes(fp) && !JSON.stringify(added).includes(KEY), JSON.stringify(added));
  assert.equal(full.state, 'out');
  assert.equal(full.requests, 5);

  const refused = await chat();
  assertOverCap(refused, { perDay: 5, retryAfter: null, keys: [KEY], label: 'ada' }, 'the sixth');
  assert.match(refused.text, /daily cap on requests/);
  assert.equal(refused.headers.get('x-keysmith-limit'), '5 requests/day');
  // Still one line each: the refusals do not warn again.
  assert.equal(gw.log.filter((l) => /80% of its daily cap/.test(l)).length, 1);
  assert.equal(gw.log.filter((l) => /is at its daily cap/.test(l)).length, 1);
  for (const line of gw.log.filter((l) => /daily cap/.test(l))) {
    assert.ok(!line.includes(KEY), line);
    assert.ok(!line.includes(fp), line);
  }
  for (const k of [KEY, MAIN]) assertNoKey(fs.readFileSync(gw.usageFile, 'utf8'), k, 'usage.jsonl');
});

test('the cap counts client requests: an alias that fails over is one, a request that fails is one, a refused scope is one', async (t) => {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const KEY = mint();
  const clock = { t: at(2026, 10, 20, 12, 0, 0) };
  const gw = await gateway(t, { keys: [{ key: KEY, perDay: 4, deny: ['err'] }, mint()], dir, clock, upRoot });
  const down = hits.down;
  const up = hits.up;
  const r = await gw.call(KEY, '/v1/chat/completions', { model: 'flaky', ...say('hi') });
  assert.equal(r.status, 200, r.text);
  assert.equal(hits.down, down + 1, 'the first leg was asked and refused (503)');
  assert.equal(hits.up, up + 1, 'the second leg answered');
  // A request that fails upstream counts: down/m alone answers 503.
  assert.equal((await gw.call(KEY, '/v1/chat/completions', { model: 'down/m', ...say('hi') })).status, 503);
  // A request its scope refuses (403) counts too: it was a request.
  assert.equal((await gw.call(KEY, '/v1/chat/completions', { model: 'err/m', ...say('hi') })).status, 403);
  // 3 used: the alias (two legs) was one. One more fits, then the cap.
  assert.equal((await gw.call(KEY, '/v1/chat/completions', { model: 'up/m', stream: true, ...say('hi') })).status, 200);
  const over = await gw.call(KEY, '/v1/chat/completions', { model: 'up/m', ...say('hi') });
  assertOverCap(over, { perDay: 4, retryAfter: null, keys: [KEY] }, 'the fifth');
  // Listing models is not a request to a model: neither counted nor refused; /v1/keysmith/usage is metered.
  assert.equal((await gw.call(KEY, '/v1/models')).status, 200);
  assertOverCap(await gw.call(KEY, '/v1/keysmith/usage'), { perDay: 4, retryAfter: null, keys: [KEY] }, '/v1/keysmith/usage');
});

test('a restart does not hand a capped key a fresh day: the count is rebuilt from usage.jsonl', async (t) => {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const KEY = mint();
  const keys = [{ key: KEY, label: 'ada', perDay: 3 }];
  const clock = { t: at(2026, 10, 20, 22, 30, 0) };
  const first = await gateway(t, { keys, dir, clock, upRoot });
  assert.equal((await first.call(KEY, '/v1/chat/completions', { model: 'up/m', ...say('1') })).status, 200);
  assert.equal((await first.call(KEY, '/v1/embeddings', { model: 'up/e', input: 'x' })).status, 200);
  await first.close();

  clock.t += 60_000;
  const second = await gateway(t, { keys, dir, clock, upRoot });
  assert.equal((await second.call(KEY, '/v1/messages', { model: 'up/m', max_tokens: 8, ...say('3') })).status, 200, 'two of three were used before the restart');
  assertOverCap(await second.call(KEY, '/v1/chat/completions', { model: 'up/m', ...say('4') }), { perDay: 3, retryAfter: null, keys: [KEY], label: 'ada' }, 'after a restart');
  await second.close();

  // A third start, still that day: the refusal row is not a request, so the count is still 3.
  clock.t += 60_000;
  const third = await gateway(t, { keys, dir, clock, upRoot });
  assertOverCap(await third.call(KEY, '/v1/chat/completions', { model: 'up/m', ...say('5') }), { perDay: 3, retryAfter: null, keys: [KEY] }, 'after a second restart');
});

test('at local midnight the count starts again — and a restart after midnight does not count yesterday', async (t) => {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const KEY = mint();
  const keys = [{ key: KEY, perDay: 2 }];
  const clock = { t: at(2026, 10, 20, 23, 59, 30) };
  const gw = await gateway(t, { keys, dir, clock, upRoot });
  const chat = () => gw.call(KEY, '/v1/chat/completions', { model: 'up/m', ...say('hi') });
  assert.equal((await chat()).status, 200);
  assert.equal((await chat()).status, 200);
  assertOverCap(await chat(), { perDay: 2, retryAfter: 30, keys: [KEY] }, 'half a minute to midnight');
  clock.t = at(2026, 10, 20, 23, 59, 59) + 500;
  assertOverCap(await chat(), { perDay: 2, retryAfter: 1, keys: [KEY] }, 'half a second to midnight: at least 1 s');

  clock.t = at(2026, 10, 21, 0, 0, 5);
  assert.equal((await chat()).status, 200, 'a new day');
  await gw.close();

  // Restarted the same new day: yesterday's two rows (and its refusal) are not today's.
  clock.t = at(2026, 10, 21, 0, 10, 0);
  const again = await gateway(t, { keys, dir, clock, upRoot });
  assert.equal((await again.call(KEY, '/v1/chat/completions', { model: 'up/m', ...say('hi') })).status, 200, "today's second");
  assertOverCap(await again.call(KEY, '/v1/chat/completions', { model: 'up/m', ...say('hi') }), { perDay: 2, retryAfter: null, keys: [KEY] }, "today's third");
});

test("the status page shows each key's requests today against its cap, and a capped key its own", async (t) => {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const MAIN = mint();
  const ADA = mint();
  const clock = { t: at(2026, 10, 20, 10, 0, 0) };
  const gw = await gateway(t, { keys: [MAIN, { key: ADA, label: 'ada', allow: ['up', 'alias:flaky'], perDay: 2 }], dir, clock, upRoot });
  for (let i = 0; i < 3; i++) await gw.call(ADA, '/v1/chat/completions', { model: 'up/m', ...say('hi') });
  await gw.call(MAIN, '/v1/chat/completions', { model: 'up/m', ...say('hi') });

  const owner = await gw.call(MAIN, '/');
  assert.equal(owner.status, 200);
  assert.match(owner.text, /today \/ cap/);
  const adaRow = owner.text.split('<tr>').find((row) => row.includes(`fp:${fingerprint(ADA)}`));
  assert.match(adaRow, /2 \/ 2/, adaRow);
  assert.match(adaRow, /1 refused/, adaRow);
  const mainRow = owner.text.split('<tr>').find((row) => row.includes(`fp:${fingerprint(MAIN)}`));
  assert.match(mainRow, /<td class="n">1<\/td>/, 'an uncapped key: its count, no cap');

  const own = await gw.call(ADA, '/');
  assert.equal(own.status, 200);
  assert.match(own.text, /this key today: <b class="bad">2 of 2<\/b> requests, 1 refused over the cap/);
  assert.ok(!own.text.includes(`fp:${fingerprint(MAIN)}`), 'a scoped key never sees another key');
  for (const k of [MAIN, ADA]) assertNoKey(owner.text + own.text, k, 'the status page');
});

/* -------------------------------------------------------------------- config, units */

test('perDay in a key entry: a whole number, or the key reaches nothing — and two caps for one key is no cap at all', () => {
  const k = 'ks_' + 'q'.repeat(32);
  const ok = parseKeys([{ key: k, label: 'ada', perDay: 300 }]);
  assert.deepEqual(ok.issues, []);
  assert.equal(ok.entries[0].perDay, 300);
  assert.equal(ok.entries[0].scope, null, 'a cap is not a scope: the key is still unscoped');
  assert.equal(parseKeys([{ key: k, perDay: 0 }]).entries[0].perDay, 0, '0 refuses every request');
  assert.equal(parseKeys([k]).entries[0].perDay, null);
  for (const perDay of ['300', -1, 1.5, null, true, 1e300]) {
    const { entries, issues } = parseKeys([{ key: k, perDay }]);
    assert.ok(entries[0].scope?.invalid, `perDay ${JSON.stringify(perDay)} must not read as "no cap"`);
    assert.equal(targetDecision(entries[0].scope, 'up', ['m']).ok, false);
    assert.match(issues[0], /"perDay" must be a whole number/);
    assert.ok(!issues[0].includes(k));
  }
  // An uncapped copy of a capped key, above it: the gateway would match the copy.
  const dup = parseKeys([k, { key: k, perDay: 3 }]);
  assert.ok(dup.entries.every((e) => e.scope?.invalid), 'two caps for one key: neither wins');
  assert.match(dup.issues[0], /listed 2 times with different daily caps/);
  assert.equal(parseKeys([{ key: k, perDay: 3 }, { key: k, perDay: 3 }]).issues.length, 0, 'the same entry twice is just a duplicate');
  assert.equal(describePerDay(300), '300 requests/day');
  assert.equal(describePerDay(1), '1 request/day');
});

test('DailyQuota: counted when let in, refused at the cap until the next local midnight, seeded from today only', () => {
  const clock = { t: at(2026, 3, 29, 22, 0, 0) };
  const q = new DailyQuota({ now: () => clock.t });
  assert.deepEqual(q.admit('aa', 2), { ok: true, count: 1 });
  assert.deepEqual(q.admit('aa', 2), { ok: true, count: 2 });
  const no = q.admit('aa', 2);
  assert.equal(no.ok, false);
  assert.equal(no.first, true);
  assert.equal(no.retryAfter, Math.ceil((nextMidnight(clock.t) - clock.t) / 1000));
  assert.equal(q.admit('aa', 2).first, false);
  assert.deepEqual(q.today('aa'), { requests: 2, refused: 2 });
  assert.deepEqual(q.admit('bb'), { ok: true, count: 1 }, 'no cap: counted, never refused');
  clock.t = at(2026, 3, 30, 0, 0, 0);
  assert.deepEqual(q.today('aa'), { requests: 0, refused: 0 }, 'midnight');
  assert.equal(q.admit('aa', 2).ok, true);

  const rows = [
    { ts: new Date(at(2026, 3, 29, 23, 59, 59)).toISOString(), key: 'fp:cc', status: 'ok' },
    { ts: new Date(at(2026, 3, 30, 0, 0, 1)).toISOString(), key: 'fp:cc', status: 'error' },
    { ts: new Date(at(2026, 3, 30, 0, 0, 2)).toISOString(), key: 'fp:cc', status: 'denied' },
    { ts: new Date(at(2026, 3, 30, 0, 0, 3)).toISOString(), key: 'fp:cc', status: 'limited' },
    { ts: new Date(at(2026, 3, 30, 0, 0, 4)).toISOString(), status: 'ok' },
  ];
  const fresh = new DailyQuota({ now: () => clock.t });
  fresh.seed({ rowsSince: (since) => rows.filter((r) => Date.parse(r.ts) >= since) });
  assert.deepEqual(fresh.today('cc'), { requests: 2, refused: 0 }, "today's rows, failures and refusals by scope in, the cap's own refusal out");
  assert.equal(dayOf(at(2026, 3, 30, 0, 0, 0)), '2026-03-30');
  const capText = overCapMessage({ perDay: 300, retryAfter: 3 * 3600 + 61 });
  assert.match(capText, /daily cap on requests .* in 3 h 2 min \(retry-after: 10861 s\)/);
  assert.ok(!capText.includes('300'), 'the cap number stays out of the text');
  assert.match(overCapMessage({ perDay: 1, retryAfter: 1 }), /daily cap on requests is used up .* in 1 min/);
});

test('UsageLog.rowsSince reads back from the end and stops at the first older row', (t) => {
  const dir = tmp(t);
  const clock = { t: at(2026, 10, 19, 23, 0, 0) };
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { now: () => clock.t });
  usage.record({ model: 'a', status: 'ok' });
  clock.t = at(2026, 10, 20, 1, 0, 0);
  usage.record({ model: 'b', status: 'ok' });
  fs.appendFileSync(usage.file, 'not json\n');
  usage.record({ model: 'c', status: 'error' });
  assert.deepEqual(usage.rowsSince(at(2026, 10, 20)).map((r) => r.model), ['b', 'c']);
  assert.deepEqual(new UsageLog(path.join(dir, 'nope.jsonl')).rowsSince(0), []);
});

/* ------------------------------------------------------------------------------ CLI */

function sandbox(keys) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-quota-cli-'));
  const config = path.join(home, '.config', 'keysmith', 'config.json');
  const data = path.join(home, '.local', 'share', 'keysmith');
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  fs.writeFileSync(config, JSON.stringify({ host: '127.0.0.1', port: 0, auth: { enabled: true, keys }, adapters: { agy: { kind: 'cli', bin: 'agy', args: ['{prompt}'] }, 'claude-api': { kind: 'http', wire: 'anthropic', baseUrl: 'http://127.0.0.1:1/v1', apiKey: false } }, aliases: {} }), { mode: 0o600 });
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  const outputs = [];
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 20_000 });
    outputs.push(r.stdout + r.stderr);
    return r;
  };
  const read = () => JSON.parse(fs.readFileSync(config, 'utf8'));
  return { run, read, outputs, cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('keysmith key scope fp:<hex> --per-day N caps a key, key list shows it, --no-per-day lifts it, --clear keeps it', (t) => {
  const MAIN = mint();
  const ADA = mint();
  const sb = sandbox([MAIN, { key: ADA, label: 'ada', deny: ['claude-api'] }]);
  t.after(sb.cleanup);
  const fp = fingerprint(ADA);

  const r = sb.run('key', 'scope', `fp:${fp}`, '--per-day', '300');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sb.read().auth.keys[1], { key: ADA, label: 'ada', deny: ['claude-api'], perDay: 300 }, 'the scope and the label are kept');
  assert.match(r.stdout, new RegExp(`fp:${fp} \\(ada\\): deny: claude-api · 300 requests/day`));

  const list = sb.run('key', 'list').stdout.trim().split('\n');
  assert.ok(list[1].startsWith(redactKey(ADA)) && /deny: claude-api · 300 requests\/day/.test(list[1]), list[1]);
  assert.ok(!/requests\/day/.test(list[0]), 'an uncapped key shows no cap');
  assert.match(sb.run('key', 'scope', `fp:${fp}`).stdout, /300 requests\/day/, 'shown with no change asked for');

  assert.equal(sb.run('key', 'scope', `fp:${fp}`, '--clear').status, 0);
  assert.deepEqual(sb.read().auth.keys[1], { key: ADA, label: 'ada', perDay: 300 }, '--clear drops the lists, not the cap');

  for (const bad of [['--per-day'], ['--per-day', 'lots'], ['--per-day', '1.5'], ['--per-day', '5', '--no-per-day']]) {
    const f = sb.run('key', 'scope', `fp:${fp}`, ...bad);
    assert.equal(f.status, 1, bad.join(' '));
  }
  assert.deepEqual(sb.read().auth.keys[1], { key: ADA, label: 'ada', perDay: 300 }, 'a refused change saves nothing');

  assert.equal(sb.run('key', 'scope', `fp:${fp}`, '--no-per-day', '--no-label').status, 0);
  assert.equal(sb.read().auth.keys[1], ADA, 'nothing but the key left: a bare key again');

  const fpMain = fingerprint(MAIN);
  assert.equal(sb.run('key', 'scope', `fp:${fpMain}`, '--per-day=0').status, 0);
  assert.deepEqual(sb.read().auth.keys[0], { key: MAIN, perDay: 0 });
  for (const k of [MAIN, ADA]) assertNoKey(sb.outputs.join('\n'), k, 'every key command');
});

/* ------------------------------------------- a source's local limit (catalogue.js) */

/** A gateway over two sources of the same model, `tr1` and `tr2`, each with its own catalogue limits. */
async function catalogued(t, { limits1, limits2 = {}, clock }) {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const KEY = mint();
  const models = [{ id: 'm', tier: 'free' }];
  const catalogue = path.join(dir, 'catalogue.json');
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: [
    { id: 'tr1-src', reach: { keysmith: 'tr1' }, limits: limits1, models },
    { id: 'tr2-src', reach: { keysmith: 'tr2' }, limits: limits2, models },
  ] }));
  const cfg = {
    auth: { enabled: true, keys: [KEY] },
    catalogue,
    adapters: {
      tr1: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] },
      tr2: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] },
    },
    aliases: { 'deepseek-free': ['tr1/m', 'tr2/m'] },
  };
  const now = () => clock.t;
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { now });
  const log = [];
  const server = createServer(new Gateway(cfg, { usage, now }), cfg, { usage, log: (m) => log.push(m), now });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const chat = async (model) => {
    const res = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' }, body: JSON.stringify({ model, ...say('hi') }) });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, json: () => JSON.parse(text) };
  };
  return { chat, log, KEY };
}

/** A source's day limit, hours from its reset: a 402 naming the source, the limit and the local reset time. */
function assertLocalLimit(r, { source, why, resets, limit }, where) {
  assert.equal(r.status, 402, `${where}: ${r.text}`);
  assert.equal(r.headers.get('retry-after'), null, `${where}: no retry-after for a wait of hours`);
  assert.equal(r.headers.get('x-keysmith-limit'), limit, `${where}: the header carries the cap`);
  const err = r.json().error;
  assert.equal(err.type, 'quota_exceeded_error', where);
  assert.equal(err.message, `keysmith: ${source}: local limit reached (${why}); resets at ${resets}`, where);
  assert.match(err.message, KIT_QUOTA, `${where}: the kit ends the job "quota"`);
  assert.doesNotMatch(r.text, KIT_AUTH, `${where}: it does not read as a bad key`);
  assert.equal(opencodeRetries(r.status, r.text), false, `${where}: neither the ai-sdk nor opencode retries it: ${r.text}`);
}

test("a source at its local day limit: a model pinned to it is refused at once (402, the source, the limit, the local reset); an alias falls through to its next source", async (t) => {
  const clock = { t: at(2026, 12, 11, 22, 14, 0) };
  const gw = await catalogued(t, { limits1: { requestsPerDay: 1 }, clock });
  assert.equal((await gw.chat('tr1/m')).status, 200, 'the day limit lets its one request in');
  assertLocalLimit(await gw.chat('tr1/m'), { source: 'tr1', why: 'requests per day', resets: '00:00 local', limit: '1 requests/day' }, 'pinned to tr1');
  const viaAlias = await gw.chat('deepseek-free');
  assert.equal(viaAlias.status, 200, `the alias moves on to tr2: ${viaAlias.text}`);
  assert.equal(viaAlias.json().choices[0].message.content, 'up answer');
  assert.ok(!gw.log.join('\n').includes(gw.KEY), 'the log never carries the key');
});

test('every source of an alias at its local day limit: the alias is refused the same way, by its last source', async (t) => {
  const clock = { t: at(2026, 12, 11, 22, 14, 0) };
  const gw = await catalogued(t, { limits1: { requestsPerDay: 1 }, limits2: { tokensPerDay: 1 }, clock });
  assert.equal((await gw.chat('tr1/m')).status, 200);
  assert.equal((await gw.chat('tr2/m')).status, 200, 'its 4 tokens fill tr2 past 1 a day');
  assertLocalLimit(await gw.chat('deepseek-free'), { source: 'tr2', why: 'tokens per day', resets: '00:00 local', limit: '1 tokens/day' }, 'both legs refused');
});

test("a source's per-minute limit keeps its 429 and short retry-after; so does a day limit within fastRefusalSeconds of midnight", async (t) => {
  const clock = { t: at(2026, 12, 11, 23, 58, 0) };
  const gw = await catalogued(t, { limits1: { requestsPerMinute: 1 }, limits2: { requestsPerDay: 1 }, clock });
  assert.equal((await gw.chat('tr1/m')).status, 200);
  const minute = await gw.chat('tr1/m');
  assert.equal(minute.status, 429, minute.text);
  assert.ok(Number(minute.headers.get('retry-after')) >= 1 && Number(minute.headers.get('retry-after')) <= 60, minute.headers.get('retry-after'));
  assert.match(minute.json().error.message, /tr1: local limit reached \(1 requests per minute\); retry in \d+ s/);
  assert.equal((await gw.chat('tr2/m')).status, 200);
  const day = await gw.chat('tr2/m');
  assert.equal(day.status, 429, `two minutes to midnight is under 300 s: ${day.text}`);
  assert.equal(day.headers.get('retry-after'), '120');
});

test('finalRefusal: only a daily cap or a local limit past fastRefusalSeconds changes; a reset days away gives its date', () => {
  const t = at(2026, 12, 11, 22, 0, 0);
  const local = catalogueLimitError('tr', { retryAfter: 3 * 86400 + 7200, why: 'tokens per month', limit: '9 tokens/month' });
  const out = finalRefusal(local, { fastRefusalSeconds: 300, now: t });
  assert.equal(out.status, 402);
  assert.equal(out.retryAfter, undefined);
  assert.equal(out.message, 'tr: local limit reached (tokens per month); resets at 2026-12-15 00:00 local');
  assert.equal(out.limitHeader, '9 tokens/month');
  assert.equal(local.status, 429, 'the adapter error itself stays a 429 (alias fallthrough reads it)');
  assert.equal(finalRefusal(catalogueLimitError('tr', { retryAfter: 299, why: 'x' }), { fastRefusalSeconds: 300, now: t }).status, 429);
  const upstream429 = new LlmError('upstream says wait', { status: 429 });
  upstream429.retryAfter = '86400';
  assert.equal(finalRefusal(upstream429, { now: t }), upstream429, "an upstream's own 429 is passed on as it is");
  const cap = new LlmError(overCapMessage({ perDay: 5, retryAfter: 7200 }), { status: 429 });
  Object.assign(cap, { retryAfter: 7200, dailyCap: true, limitHeader: '5 requests/day' });
  const outCap = finalRefusal(cap, { now: t });
  assert.equal(outCap.message, "this key's daily cap on requests is used up for today; it resets at local midnight, in 2 h");
  assert.equal(outCap.limitHeader, '5 requests/day');
});

/* ------------------------------------- FAB-4781: the cap number never reaches the body */

const LIMIT_VALUES = [429, 500, 502, 503, 504, 524, 529, 1500, 5000, 15020, 429000, 200000000];

/** A daily-limit 402 the way the server builds it: a source's local limit or a key's daily cap. */
function dailyRefusal(kind, n, now, retryAfter = 43200) {
  if (kind === 'source-requests' || kind === 'source-tokens') {
    const token = kind === 'source-tokens';
    const e = catalogueLimitError('tr1', {
      retryAfter,
      why: token ? 'tokens per day' : 'requests per day',
      limit: `${n} ${token ? 'tokens/day' : 'requests/day'}`,
    });
    return { out: finalRefusal(e, { now }), header: `${n} ${token ? 'tokens/day' : 'requests/day'}` };
  }
  const token = kind === 'key-tokens';
  const message = token
    ? overTokensMessage({ tokensPerDay: n, retryAfter })
    : overCapMessage({ perDay: n, retryAfter });
  const e = new LlmError(message, { status: 429, type: 'rate_limit_error' });
  e.retryAfter = retryAfter;
  e.dailyCap = true;
  e.limitHeader = `${n} ${token ? 'tokens/day' : 'requests/day'}`;
  return { out: finalRefusal(e, { now }), header: e.limitHeader };
}

const bodyOf = (e) => JSON.stringify(errorBody(e.message, e.type, e.status, e.provider ?? null, null, null));

test("a source's day and month limits, refused by the real limiter, keep their number out of the body (FAB-4781)", () => {
  const now = at(2026, 12, 11, 12, 0, 0);
  for (const n of LIMIT_VALUES) {
    for (const [field, unit] of [['requestsPerDay', 'requests/day'], ['tokensPerDay', 'tokens/day'], ['tokensPerMonth', 'tokens/month']]) {
      const limiter = new CatalogueLimiter({
        catalogue: { get: () => new Map([['tr1', { limits: { [field]: n } }]]) },
        now: () => now, seedMonthTokens: () => (field === 'tokensPerMonth' ? n : 0), seedDayTokens: () => (field === 'tokensPerDay' ? n : 0),
      });
      if (field === 'requestsPerDay') { assert.equal(limiter.admit('tr1').ok, true); limiter.state.get('tr1').dayCount = n; }
      const d = limiter.admit('tr1');
      assert.equal(d.ok, false, `${field} ${n}`);
      const out = finalRefusal(catalogueLimitError('tr1', d), { now });
      const body = bodyOf(out);
      assert.equal(out.status, 402, `${field} ${n}: ${body}`);
      assert.equal(out.limitHeader, `${n} ${unit}`, `${field} ${n}`);
      assert.ok(!body.includes(String(n)), `${field} ${n}: the cap number is in the body: ${body}`);
      assert.equal(opencodeRetries(402, body), false, `${field} ${n}: the body must not look retryable: ${body}`);
    }
  }
});

test('no daily-limit body carries the cap number, for every cap value and every refusal path; the number rides in x-keysmith-limit', () => {
  const now = at(2026, 12, 11, 12, 0, 0);
  const kinds = ['source-requests', 'source-tokens', 'key-requests', 'key-tokens'];
  for (const n of LIMIT_VALUES) {
    for (const kind of kinds) {
      const { out, header } = dailyRefusal(kind, n, now);
      const body = bodyOf(out);
      assert.equal(out.status, 402, `${kind} ${n}: ${body}`);
      assert.equal(out.limitHeader, header, `${kind} ${n}: the header names the cap`);
      assert.equal(opencodeRetries(402, body), false, `${kind} ${n}: the body must not look retryable: ${body}`);
      assert.ok(!body.includes(String(n)), `${kind} ${n}: the cap number is in the body: ${body}`);
      assert.match(out.message, KIT_QUOTA, `${kind} ${n}: the kit still sees the quota`);
      assert.match(out.message, /resets at/, `${kind} ${n}: the reset time stays`);
    }
  }
});

test('the reset clock never makes a daily-limit body retryable: midnight, 05:24, afternoon and year end', () => {
  const times = [
    at(2026, 12, 11, 0, 0, 1),
    at(2026, 12, 11, 5, 24, 0),
    at(2026, 12, 11, 12, 0, 0),
    at(2026, 12, 11, 23, 0, 0),
    at(2026, 12, 31, 12, 0, 0),
    at(2026, 12, 31, 23, 0, 0),
    at(2027, 1, 1, 0, 0, 1),
  ];
  for (const now of times) {
    const wait = Math.ceil((nextMidnight(now) - now) / 1000);
    for (const kind of ['source-requests', 'key-requests']) {
      const { out } = dailyRefusal(kind, 5000, now, wait);
      const body = bodyOf(out);
      assert.equal(out.status, 402, `${new Date(now).toString()} ${kind}: ${body}`);
      assert.equal(opencodeRetries(402, body), false, `${new Date(now).toString()} ${kind}: ${body}`);
      assert.ok(!body.includes('5000'), `${new Date(now).toString()} ${kind}: ${body}`);
      assert.match(body, /resets at/, `${new Date(now).toString()} ${kind}: ${body}`);
    }
  }
});

/** A gateway whose four daily limits (two source, two key) are already at `n`, without `n` requests. */
async function atEveryDailyLimit(t, n) {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const KEY_SRC = mint();
  const KEY_SRC_TOK = mint();
  const KEY_REQ = mint();
  const KEY_TOK = mint();
  const clock = { t: at(2026, 12, 11, 12, 0, 0) };
  const today = dayOf(clock.t);
  const catalogue = path.join(dir, 'catalogue.json');
  const models = [{ id: 'm', tier: 'free' }];
  fs.writeFileSync(catalogue, JSON.stringify({ version: 1, sources: [
    { id: 'sreq-src', reach: { keysmith: 'sreq' }, limits: { requestsPerDay: n }, models },
    { id: 'stok-src', reach: { keysmith: 'stok' }, limits: { tokensPerDay: n }, models },
  ] }));
  const adapter = () => ({ kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] });
  const cfg = {
    auth: { enabled: true, keys: [
      KEY_SRC,
      KEY_SRC_TOK,
      { key: KEY_REQ, perDay: n },
      { key: KEY_TOK, tokensPerDay: n },
    ] },
    catalogue,
    limits: { fastRefusalSeconds: 300, streamHoldMs: 250 },
    adapters: { sreq: adapter(), stok: adapter(), up: adapter() },
    aliases: {},
  };
  const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { now: () => clock.t });
  const reqRow = { key: `fp:${fingerprint(KEY_REQ)}`, status: 'ok' };
  const tokRow = { key: `fp:${fingerprint(KEY_TOK)}`, status: 'ok', usage: { input: n, output: 0 } };
  usage.rowsSince = () => Array(n).fill(reqRow).concat([tokRow]);
  const gateway = new Gateway(cfg, { usage, now: () => clock.t });
  const sreq = gateway.catalogue._st('sreq');
  sreq.day = today;
  sreq.dayCount = n;
  const stok = gateway.catalogue._st('stok');
  stok.tokenDay = today;
  stok.dayTokens = n;
  const log = [];
  const server = createServer(gateway, cfg, { usage, log: (m) => log.push(m), now: () => clock.t });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const chat = async (key, model) => {
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, ...say('hi') }),
    });
    return { status: res.status, text: await res.text(), headers: res.headers };
  };
  return { chat, keys: { KEY_SRC, KEY_SRC_TOK, KEY_REQ, KEY_TOK }, log };
}

test('the real server keeps 5000 and 429000 out of every daily-limit body and puts it in x-keysmith-limit', { timeout: 30_000 }, async (t) => {
  for (const n of [5000, 429000]) {
    const gw = await atEveryDailyLimit(t, n);
    const cases = [
      ['source requests', gw.keys.KEY_SRC, 'sreq/m', `${n} requests/day`],
      ['source tokens', gw.keys.KEY_SRC_TOK, 'stok/m', `${n} tokens/day`],
      ['key requests', gw.keys.KEY_REQ, 'up/m', `${n} requests/day`],
      ['key tokens', gw.keys.KEY_TOK, 'up/m', `${n} tokens/day`],
    ];
    for (const [where, key, model, header] of cases) {
      const r = await gw.chat(key, model);
      assert.equal(r.status, 402, `${where} ${n}: ${r.text}`);
      assert.equal(opencodeRetries(402, r.text), false, `${where} ${n}: ${r.text}`);
      assert.ok(!r.text.includes(String(n)), `${where} ${n}: the number is in the body: ${r.text}`);
      assert.equal(r.headers.get('x-keysmith-limit'), header, `${where} ${n}: the header carries the cap`);
      assert.match(r.text, KIT_QUOTA, `${where} ${n}: the kit still sees the quota`);
      assert.ok(!r.text.includes(key), `${where} ${n}: no key in the refusal`);
    }
  }
});

/* ----------------------- FAB-4890: usdPerMonth, WebSocket upgrade & limits.spend */

function budgetRefusalError(cap, { retryAfter = 86400, unreadable = false } = {}) {
  const resetAt = '2027-01-01T00:00:00Z';
  const msg = unreadable
    ? `this key's monthly budget of $${Number(cap).toFixed(2)} cannot be checked because the usage log is unreadable (EACCES) (resets ${resetAt})`
    : `this key's monthly budget of $${Number(cap).toFixed(2)} is spent (resets ${resetAt})`;
  const e = new LlmError(msg, { status: 429, type: 'rate_limit_error' });
  e.retryAfter = retryAfter;
  e._keyBudgetRefused = true;
  if (unreadable) e.unreadable = true;
  e.limitHeader = `${Number(cap).toFixed(2)} USD/month`;
  return e;
}

function spendCapErrorFixture(capped, { retryAfter = 86400 } = {}) {
  const who = `${capped.kind} "${capped.target}"`;
  const msg = capped.window
    ? `spend cap reached for ${who} ($${Number(capped.cap).toFixed(2)} in total from ${capped.window.since} until ${capped.window.until})`
    : capped.error
      ? `spend cap for ${who} ($${Number(capped.cap).toFixed(2)} monthly cap in ${capped.month}, resets ${capped.resetAt}): refusing request because the usage log is unreadable (${capped.error})`
      : `spend cap reached for ${who}: spent $${Number(capped.spent).toFixed(2)} of $${Number(capped.cap).toFixed(2)} monthly cap in ${capped.month} (resets ${capped.resetAt})`;
  const e = new LlmError(msg, { status: 429, type: 'rate_limit_error', provider: capped.target });
  e.retryAfter = retryAfter;
  e.spendCap = capped;
  e.limitHeader = `${Number(capped.cap).toFixed(2)} ${capped.window ? 'USD/window' : 'USD/month'}`;
  return e;
}

test('finalRefusal handles usdPerMonth, monthly/windowed limits.spend, unreadable logs, and unknown inputs safely (FAB-4890)', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');

  // 1) _keyBudgetRefused: long wait -> 402 quota_exceeded_error, no retryAfter, preserves _keyBudgetRefused
  for (const n of LIMIT_VALUES) {
    const e = budgetRefusalError(n, { retryAfter: 86400 });
    e.message = `this key's monthly budget is spent (resets 2027-01-01T00:00:00Z)`;
    const out = finalRefusal(e, { fastRefusalSeconds: 300, now });
    assert.equal(out.status, 402, `usdPerMonth ${n}`);
    assert.equal(out.type, 'quota_exceeded_error');
    assert.equal(out.retryAfter, undefined);
    assert.equal(out._keyBudgetRefused, true);
    assert.equal(out.limitHeader, `${n.toFixed(2)} USD/month`);
    const body = bodyOf(out);
    assert.ok(!body.includes(String(n)), `usdPerMonth ${n} body must not contain ${n}: ${body}`);
    assert.equal(opencodeRetries(402, body), false, `usdPerMonth ${n} must not retry: ${body}`);
  }
  assert.equal(finalRefusal(budgetRefusalError(5000, { retryAfter: 120 }), { fastRefusalSeconds: 300, now }).status, 429);
  const unreadableBudget = finalRefusal(budgetRefusalError(5000, { retryAfter: 5, unreadable: true }), { fastRefusalSeconds: 0, now });
  assert.equal(unreadableBudget.status, 429);
  assert.equal(unreadableBudget.retryAfter, 5);

  // 2) Monthly spendCap: long wait -> 402, cap/spent omitted from body, limitHeader set
  for (const n of LIMIT_VALUES) {
    const capped = { kind: 'adapter', target: 'up', cap: n, spent: n + 0.42, month: '2026-12', resetAt: '2027-01-01T00:00:00Z' };
    const out = finalRefusal(spendCapErrorFixture(capped, { retryAfter: 86400 }), { fastRefusalSeconds: 300, now });
    assert.equal(out.status, 402, `spendCap ${n}`);
    assert.equal(out.type, 'quota_exceeded_error');
    assert.equal(out.retryAfter, undefined);
    assert.equal(out.limitHeader, `${n.toFixed(2)} USD/month`);
    const body = bodyOf(out);
    assert.ok(!body.includes(String(n)), `spendCap ${n} body must not contain ${n}: ${body}`);
    assert.equal(opencodeRetries(402, body), false, `spendCap ${n} must not retry: ${body}`);
  }
  assert.equal(
    finalRefusal(spendCapErrorFixture({ kind: 'adapter', target: 'up', cap: 5000, spent: 5000, month: '2026-12', resetAt: '2027-01-01T00:00:00Z' }, { retryAfter: 120 }), { fastRefusalSeconds: 300, now }).status,
    429,
  );
  const unreadableMonthly = finalRefusal(
    spendCapErrorFixture({ kind: 'adapter', target: 'up', cap: 5000, spent: null, error: 'EACCES', month: '2026-12', resetAt: '2027-01-01T00:00:00Z' }, { retryAfter: 5 }),
    { fastRefusalSeconds: 0, now },
  );
  assert.equal(unreadableMonthly.status, 429);
  assert.equal(unreadableMonthly.retryAfter, 5);

  // 3) Windowed spendCap: spent/closed/invalid -> always 402 with no invented reset time; not open respects fastRefusalSeconds; unreadable -> 429
  for (const status of ['spent', 'closed', 'invalid']) {
    const capped = {
      kind: 'adapter',
      target: 'up',
      cap: 500,
      spent: status === 'invalid' ? null : 500,
      window: status === 'invalid' ? { invalid: 'bad window' } : { since: '2026-11-12', until: '2026-12-09' },
      windowStatus: status,
      ...(status === 'invalid' ? { error: 'bad window' } : {}),
    };
    const out = finalRefusal(spendCapErrorFixture(capped, { retryAfter: status === 'invalid' ? 60 : 3600 }), { fastRefusalSeconds: 10_000, now });
    assert.equal(out.status, 402, `window ${status}`);
    assert.equal(out.type, 'quota_exceeded_error');
    assert.equal(out.retryAfter, undefined);
    assert.doesNotMatch(out.message, /resets/i, `window ${status} must not invent a reset time`);
    const body = bodyOf(out);
    assert.ok(!body.includes('500'), `window ${status} body must not carry 500: ${body}`);
    assert.equal(opencodeRetries(402, body), false, `window ${status}: ${body}`);
  }
  const notOpenLong = finalRefusal(
    spendCapErrorFixture({ kind: 'adapter', target: 'up', cap: 500, spent: 0, window: { since: '2027-01-10', until: '2027-02-01' }, windowStatus: 'not open' }, { retryAfter: 86400 }),
    { fastRefusalSeconds: 300, now },
  );
  assert.equal(notOpenLong.status, 402);
  assert.equal(notOpenLong.retryAfter, undefined);
  assert.match(notOpenLong.message, /2027-01-10/);
  assert.doesNotMatch(notOpenLong.message, /resets/i);

  const notOpenShort = finalRefusal(
    spendCapErrorFixture({ kind: 'adapter', target: 'up', cap: 500, spent: 0, window: { since: '2026-12-10', until: '2026-12-20' }, windowStatus: 'not open' }, { retryAfter: 120 }),
    { fastRefusalSeconds: 300, now },
  );
  assert.equal(notOpenShort.status, 429);
  assert.equal(notOpenShort.retryAfter, 120);

  const unreadableWin = finalRefusal(
    spendCapErrorFixture({ kind: 'adapter', target: 'up', cap: 500, spent: null, window: { since: '2026-11-12', until: '2026-12-09' }, windowStatus: 'unreadable', error: 'EACCES' }, { retryAfter: 5 }),
    { fastRefusalSeconds: 0, now },
  );
  assert.equal(unreadableWin.status, 429);
  assert.equal(unreadableWin.retryAfter, 5);

  // 4) Unknown/invalid retryAfter, upstream 429, non-LlmError -> safe unchanged fallback
  for (const badWait of [NaN, undefined, '', 0, -1]) {
    const e = new LlmError('cap', { status: 429 });
    e.dailyCap = true;
    e.retryAfter = badWait;
    assert.equal(finalRefusal(e, { fastRefusalSeconds: 0, now }).status, 429);
  }
  const plain = new Error('boom');
  assert.equal(finalRefusal(plain, { fastRefusalSeconds: 0, now }), plain);
});

test('real server: usdPerMonth 5000, 429 and 500 return 402 without retry-after or number in body; short wait and unreadable log stay 429 (FAB-4890)', async (t) => {
  const upRoot = await upstreamServer(t);
  const dir = tmp(t);
  const K_5000 = mint();
  const K_429 = mint();
  const K_500 = mint();
  const K_RPM = mint();
  const K_DIS = mint();
  const K_EXP = mint();
  const clock = { t: Date.parse('2026-12-10T12:00:00Z') };

  const usageFile = path.join(dir, 'usage.jsonl');
  const seed = [
    [K_5000, 5000],
    [K_429, 429],
    [K_500, 500],
  ].map(([k, usd]) => JSON.stringify({
    ts: '2026-12-05T10:00:00Z',
    key: `fp:${fingerprint(k)}`,
    adapter: 'up',
    cost: { usd, basis: 'metered' },
    status: 'ok',
  }));
  fs.writeFileSync(usageFile, seed.join('\n') + '\n', { mode: 0o600 });

  const cfg = {
    auth: {
      enabled: true,
      keys: [
        { key: K_5000, label: 'b5000', usdPerMonth: 5000 },
        { key: K_429, label: 'b429', usdPerMonth: 429 },
        { key: K_500, label: 'b500', usdPerMonth: 500 },
        { key: K_RPM, label: 'rpm0', perMinute: 0 },
        { key: K_DIS, label: 'disabled', disabled: true },
        { key: K_EXP, label: 'expired', expires: '2020-01-01' },
      ],
    },
    limits: { fastRefusalSeconds: 300, streamHoldMs: 250 },
    adapters: {
      up: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] },
    },
    aliases: {},
  };
  const now = () => clock.t;
  const usage = new UsageLog(usageFile, { now });
  const server = createServer(new Gateway(cfg, { usage, now }), cfg, { usage, now });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (key, route, body) => {
    const res = await fetch(base + route, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, headers: res.headers, json: () => JSON.parse(text) };
  };

  const beforeHits = hits.up;
  for (const [n, key] of [[5000, K_5000], [429, K_429], [500, K_500]]) {
    for (const [face, route, body] of [
      ['chat', '/v1/chat/completions', { model: 'up/m', ...say('hi') }],
      ['messages', '/v1/messages', { model: 'up/m', max_tokens: 16, ...say('hi') }],
      ['responses', '/v1/responses', { model: 'up/m', input: 'hi' }],
    ]) {
      const r = await post(key, route, body);
      assert.equal(r.status, 402, `${n} ${face}: ${r.text}`);
      assert.equal(r.headers.get('retry-after'), null, `${n} ${face}: no retry-after`);
      assert.equal(r.headers.get('x-keysmith-limit'), `${n}.00 USD/month`, `${n} ${face}: header`);
      assert.equal(r.json().error.type, 'quota_exceeded_error', `${n} ${face}`);
      assert.ok(!r.text.includes(String(n)), `${n} ${face}: body must not include ${n}: ${r.text}`);
      assert.equal(opencodeRetries(402, r.text), false, `${n} ${face}: ${r.text}`);
      assertNoKey(r.text, key, `${n} ${face}`);
    }
  }
  assert.equal(hits.up, beforeHits);

  // Short wait (120 s before next UTC month): stays 429 with retry-after and x-keysmith-limit
  clock.t = Date.parse('2026-12-31T23:58:00Z');
  const shortWait = await post(K_5000, '/v1/chat/completions', { model: 'up/m', ...say('hi') });
  assert.equal(shortWait.status, 429, shortWait.text);
  assert.equal(shortWait.headers.get('retry-after'), '120');
  assert.equal(shortWait.headers.get('x-keysmith-limit'), '5000.00 USD/month');
  assert.ok(!shortWait.text.includes('5000'));

  // Auth & per-minute checks remain unchanged
  assert.equal((await post(K_DIS, '/v1/chat/completions', { model: 'up/m', ...say('hi') })).status, 403);
  assert.equal((await post(K_EXP, '/v1/chat/completions', { model: 'up/m', ...say('hi') })).status, 401);
  assert.equal((await post('ks_wrong_key_000000000000000000', '/v1/chat/completions', { model: 'up/m', ...say('hi') })).status, 401);
  const rpm = await post(K_RPM, '/v1/chat/completions', { model: 'up/m', ...say('hi') });
  assert.equal(rpm.status, 429);
  assert.ok(rpm.headers.get('retry-after'));

  // Unreadable usage log (5 s backoff) stays 429 even when fastRefusalSeconds is 0
  const badDir = tmp(t);
  fs.mkdirSync(path.join(badDir, 'usage.jsonl'));
  const badUsage = new UsageLog(path.join(badDir, 'usage.jsonl'), { now: () => Date.parse('2026-12-10T12:00:00Z') });
  const badCfg = { ...cfg, limits: { fastRefusalSeconds: 0, streamHoldMs: 250 } };
  const badSrv = createServer(new Gateway(badCfg, { usage: badUsage }), badCfg, { usage: badUsage, now: () => Date.parse('2026-12-10T12:00:00Z') });
  await new Promise((r) => badSrv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => badSrv.close(r)));
  const badRes = await fetch(`http://127.0.0.1:${badSrv.address().port}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${K_5000}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'up/m', ...say('hi') }),
  });
  assert.equal(badRes.status, 429);
  assert.equal(badRes.headers.get('retry-after'), '5');
});

function wsUpgradeRequest(baseUrl, pathAndQuery, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(baseUrl);
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port),
      path: pathAndQuery,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
        ...headers,
      },
    });
    req.on('response', (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve({ status: 101, headers: {}, body: '' });
    });
    req.on('error', reject);
    req.end();
  });
}

test('real server: WebSocket /v1/live/gemini refuses perDay 0 and 5000 with 402, no retry-after and x-keysmith-limit; auth and short wait stay unchanged (FAB-4890)', async (t) => {
  const dir = tmp(t);
  const K_ZERO = mint();
  const K_5000 = mint();
  const K_RPM = mint();
  const K_DIS = mint();
  const K_EXP = mint();
  const clock = { t: at(2026, 12, 11, 12, 0, 0) };
  const usageFile = path.join(dir, 'usage.jsonl');
  fs.writeFileSync(
    usageFile,
    Array(5000).fill(JSON.stringify({ ts: new Date(clock.t - 1000).toISOString(), key: `fp:${fingerprint(K_5000)}`, status: 'ok' })).join('\n') + '\n',
    { mode: 0o600 },
  );
  const cfg = {
    auth: {
      enabled: true,
      keys: [
        { key: K_ZERO, label: 'ws-zero', perDay: 0 },
        { key: K_5000, label: 'ws-5000', perDay: 5000 },
        { key: K_RPM, label: 'ws-rpm', perMinute: 0 },
        { key: K_DIS, label: 'ws-dis', disabled: true },
        { key: K_EXP, label: 'ws-exp', expires: '2020-01-01' },
      ],
    },
    limits: { fastRefusalSeconds: 300 },
    adapters: {
      google: {
        ...structuredClone(HTTP_PROFILES.google),
        profile: 'google',
        baseUrl: 'http://127.0.0.1:1/v1beta/openai',
        liveUrl: 'ws://127.0.0.1:1',
        apiKey: false,
        models: ['gemini-2.0-flash-live-001'],
      },
    },
  };
  const now = () => clock.t;
  const usage = new UsageLog(usageFile, { now });
  const server = createServer(new Gateway(cfg, { usage, now }), cfg, { usage, now });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const pathQ = '/v1/live/gemini?model=gemini-2.0-flash-live-001';

  const zeroRes = await wsUpgradeRequest(base, pathQ, { Authorization: `Bearer ${K_ZERO}` });
  assert.equal(zeroRes.status, 402, zeroRes.body);
  assert.equal(zeroRes.headers['retry-after'], undefined);
  assert.equal(zeroRes.headers['x-keysmith-limit'], '0 requests/day');
  assert.ok(!zeroRes.body.includes('43200'), zeroRes.body);
  assert.ok(!zeroRes.body.includes('0'), zeroRes.body);
  assert.equal(opencodeRetries(402, zeroRes.body), false, zeroRes.body);

  const r5000 = await wsUpgradeRequest(base, pathQ, { Authorization: `Bearer ${K_5000}` });
  assert.equal(r5000.status, 402, r5000.body);
  assert.equal(r5000.headers['retry-after'], undefined);
  assert.equal(r5000.headers['x-keysmith-limit'], '5000 requests/day');
  assert.ok(!r5000.body.includes('5000'), r5000.body);
  assert.equal(opencodeRetries(402, r5000.body), false, r5000.body);

  // Short wait (120 s before midnight) stays 429 with retry-after
  clock.t = at(2026, 12, 11, 23, 58, 0);
  const shortWs = await wsUpgradeRequest(base, pathQ, { Authorization: `Bearer ${K_ZERO}` });
  assert.equal(shortWs.status, 429, shortWs.body);
  assert.equal(shortWs.headers['retry-after'], '120');
  assert.equal(shortWs.headers['x-keysmith-limit'], '0 requests/day');

  // perMinute and auth/expiry checks remain unchanged
  const rpmWs = await wsUpgradeRequest(base, pathQ, { Authorization: `Bearer ${K_RPM}` });
  assert.equal(rpmWs.status, 429);
  assert.ok(rpmWs.headers['retry-after']);
  assert.equal((await wsUpgradeRequest(base, pathQ, { Authorization: `Bearer ${K_DIS}` })).status, 403);
  assert.equal((await wsUpgradeRequest(base, pathQ, { Authorization: `Bearer ${K_EXP}` })).status, 401);
  assert.equal((await wsUpgradeRequest(base, pathQ)).status, 401);
});

test('real server: limits.spend monthly and windowed caps return 402 directly, fall through in aliases, and preserve short/unreadable 429s (FAB-4890)', async (t) => {
  const upRoot = await upstreamServer(t);
  const KEY = mint();

  // Monthly caps: 5000, 429, 500 + alias failover + all-capped alias + short wait + unreadable log
  for (const cap of [5000, 429, 500]) {
    const dir = tmp(t);
    const clock = { t: Date.parse('2026-12-10T12:00:00Z') };
    const usageFile = path.join(dir, 'usage.jsonl');
    fs.writeFileSync(
      usageFile,
      [
        JSON.stringify({ ts: '2026-12-05T10:00:00Z', adapter: 'capped', kind: 'http', model: 'capped/m', status: 'ok', cost: { usd: cap, basis: 'metered' } }),
        JSON.stringify({ ts: '2026-12-05T10:00:01Z', adapter: 'capped2', kind: 'http', model: 'capped2/m', status: 'ok', cost: { usd: cap, basis: 'metered' } }),
      ].join('\n') + '\n',
      { mode: 0o600 },
    );
    const cfg = {
      auth: { enabled: true, keys: [KEY] },
      limits: { fastRefusalSeconds: 300, spend: { capped: cap, capped2: cap } },
      adapters: {
        capped: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] },
        capped2: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] },
        backup: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] },
      },
      aliases: { failover: ['capped/m', 'backup/m'], both: ['capped/m', 'capped2/m'] },
    };
    const now = () => clock.t;
    const usage = new UsageLog(usageFile, { now });
    const server = createServer(new Gateway(cfg, { usage, now }), cfg, { usage, now });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (model) => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, ...say('hi') }),
      });
      const text = await res.text();
      return { status: res.status, text, headers: res.headers, json: () => JSON.parse(text) };
    };

    const hitsBefore = hits.up;
    const direct = await call('capped/m');
    assert.equal(direct.status, 402, `${cap}: ${direct.text}`);
    assert.equal(direct.headers.get('retry-after'), null);
    assert.equal(direct.headers.get('x-keysmith-limit'), `${cap}.00 USD/month`);
    assert.equal(direct.json().error.type, 'quota_exceeded_error');
    assert.ok(!direct.text.includes(String(cap)), `${cap} in body: ${direct.text}`);
    assert.equal(opencodeRetries(402, direct.text), false, direct.text);
    assert.equal(hits.up, hitsBefore, 'capped direct request never hits upstream');

    // Alias falls through internal 429 and succeeds via backup
    const viaAlias = await call('failover');
    assert.equal(viaAlias.status, 200, viaAlias.text);
    assert.equal(hits.up, hitsBefore + 1);

    // Alias where every leg is capped ends in 402
    const allCapped = await call('both');
    assert.equal(allCapped.status, 402, allCapped.text);
    assert.equal(allCapped.headers.get('retry-after'), null);
    assert.equal(opencodeRetries(402, allCapped.text), false, allCapped.text);

    if (cap === 5000) {
      clock.t = Date.parse('2026-12-31T23:58:00Z');
      const short = await call('capped/m');
      assert.equal(short.status, 429, short.text);
      assert.equal(short.headers.get('retry-after'), '120');
      assert.equal(short.headers.get('x-keysmith-limit'), '5000.00 USD/month');
    }
  }

  // Unreadable monthly usage log -> stays 429 retry-after 5 even with fastRefusalSeconds: 0
  {
    const dir = tmp(t);
    fs.mkdirSync(path.join(dir, 'usage.jsonl'));
    const now = () => Date.parse('2026-12-10T12:00:00Z');
    const usage = new UsageLog(path.join(dir, 'usage.jsonl'), { now });
    const cfg = {
      auth: { enabled: true, keys: [KEY] },
      limits: { fastRefusalSeconds: 0, spend: { capped: 500 } },
      adapters: { capped: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] } },
    };
    const server = createServer(new Gateway(cfg, { usage, now }), cfg, { usage, now });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => server.close(r)));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'capped/m', ...say('hi') }),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '5');
  }

  // Windowed spend caps: spent, closed, invalid -> always 402 with no invented reset time; not open respects fastRefusalSeconds; unreadable -> 429
  for (const scenario of [
    { name: 'spent', clockIso: '2026-11-20T12:00:00Z', win: { usd: 500, since: '2026-11-12', until: '2026-12-09' }, spent: 500, expectStatus: 402 },
    { name: 'closed', clockIso: '2026-12-10T12:00:00Z', win: { usd: 500, since: '2026-11-12', until: '2026-12-09' }, spent: 0, expectStatus: 402 },
    { name: 'invalid', clockIso: '2026-11-20T12:00:00Z', win: { usd: 500, since: '2026-12-09', until: '2026-11-12' }, spent: 0, expectStatus: 402 },
    { name: 'not-open-long', clockIso: '2026-11-10T12:00:00Z', win: { usd: 500, since: '2026-11-12', until: '2026-12-09' }, spent: 0, expectStatus: 402 },
    { name: 'not-open-short', clockIso: '2026-11-11T23:58:00Z', win: { usd: 500, since: '2026-11-12', until: '2026-12-09' }, spent: 0, expectStatus: 429, expectRetryAfter: '120' },
  ]) {
    const dir = tmp(t);
    const now = () => Date.parse(scenario.clockIso);
    const usageFile = path.join(dir, 'usage.jsonl');
    if (scenario.spent > 0) {
      fs.writeFileSync(
        usageFile,
        JSON.stringify({ ts: '2026-11-15T10:00:00Z', adapter: 'capped', kind: 'http', model: 'capped/m', status: 'ok', cost: { usd: scenario.spent, basis: 'metered' } }) + '\n',
        { mode: 0o600 },
      );
    }
    const cfg = {
      auth: { enabled: true, keys: [KEY] },
      limits: { fastRefusalSeconds: scenario.name === 'not-open-short' ? 300 : 10_000, spend: { capped: scenario.win } },
      adapters: {
        capped: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] },
        backup: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] },
      },
      aliases: { failover: ['capped/m', 'backup/m'] },
    };
    const usage = new UsageLog(usageFile, { now });
    const server = createServer(new Gateway(cfg, { usage, now }), cfg, { usage, now });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'capped/m', ...say('hi') }),
    });
    const text = await res.text();
    assert.equal(res.status, scenario.expectStatus, `${scenario.name}: ${text}`);
    if (scenario.expectStatus === 402) {
      assert.equal(res.headers.get('retry-after'), null, scenario.name);
      assert.equal(res.headers.get('x-keysmith-limit'), '500.00 USD/window', scenario.name);
      assert.ok(!text.includes('500'), `${scenario.name}: ${text}`);
      assert.doesNotMatch(text, /resets/i, `${scenario.name}: must not invent reset time: ${text}`);
      assert.equal(opencodeRetries(402, text), false, `${scenario.name}: ${text}`);
    } else {
      assert.equal(res.headers.get('retry-after'), scenario.expectRetryAfter, scenario.name);
    }
    if (scenario.name === 'spent') {
      const aliasRes = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'failover', ...say('hi') }),
      });
      assert.equal(aliasRes.status, 200);
    }
  }

  // Unreadable archive month in window -> stays 429 retry-after 5
  {
    const dir = tmp(t);
    const now = () => Date.parse('2026-12-02T12:00:00Z');
    const usageFile = path.join(dir, 'usage.jsonl');
    fs.writeFileSync(usageFile, '', { mode: 0o600 });
    fs.mkdirSync(`${usageFile}.2026-11`);
    const usage = new UsageLog(usageFile, { now });
    const cfg = {
      auth: { enabled: true, keys: [KEY] },
      limits: { fastRefusalSeconds: 0, spend: { capped: { usd: 500, since: '2026-11-12', until: '2026-12-09' } } },
      adapters: { capped: { kind: 'http', wire: 'openai', baseUrl: `${upRoot}/up/v1`, apiKey: false, models: ['m'] } },
    };
    const server = createServer(new Gateway(cfg, { usage, now }), cfg, { usage, now });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => server.close(r)));
    const res = await fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'capped/m', ...say('hi') }),
    });
    assert.equal(res.status, 429);
    assert.equal(res.headers.get('retry-after'), '5');
  }
});
