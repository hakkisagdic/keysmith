/**
 * `keysmith spend list|set|clear`: the monthly USD cap of a source, written to the config the way
 * `keysmith key …` writes (backup, atomic, SIGHUP), and read back by `keysmith usage` and the gateway.
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';
import { clearSpend, listSpend, parseUsd, setSpend, SpendAdminError } from '../src/spend-admin.js';
import { runCli } from './run-cli.js';

let dir, cfgFile, dataDir, env;

const baseDoc = (spend) => ({
  auth: { enabled: false },
  adapters: {
    'kilo-gateway': { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', wire: 'openai', apiKey: 'literal-test-k', models: ['m1'] },
    other: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', wire: 'openai', apiKey: 'literal-test-o', models: ['m1'] },
  },
  ...(spend ? { limits: { spend } } : {}),
});

const write = (doc) => fs.writeFileSync(cfgFile, JSON.stringify(doc, null, 2), { mode: 0o600 });
const read = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
const backups = () => fs.readdirSync(dir).filter((f) => f.startsWith('config.json.bak-'));
const cli = (...args) => runCli(args, { env });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-spend-admin-'));
  cfgFile = path.join(dir, 'config.json');
  dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: cfgFile, KEYSMITH_DATA: dataDir };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete env[k];
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('pure functions: set, replace in place, keep a window, clear, refuse unknown source and bad amounts', () => {
  const doc = baseDoc();
  const set = setSpend(doc, 'kilo-gateway', '10');
  assert.deepEqual(set.doc.limits.spend, { adapters: { 'kilo-gateway': 10 } });
  assert.equal(doc.limits, undefined, 'the input is not mutated');
  assert.equal(set.result.was, null);

  const flat = setSpend(baseDoc({ other: 3, adapters: { 'kilo-gateway': 4 } }), 'other', 8);
  assert.deepEqual(flat.doc.limits.spend, { other: 8, adapters: { 'kilo-gateway': 4 } }, 'a flat cap stays where it was');
  assert.equal(flat.result.was, 3);

  const win = setSpend(baseDoc({ adapters: { other: { usd: 2, since: '2026-12-01', until: '2026-12-20' } } }), 'other', 6);
  assert.deepEqual(win.doc.limits.spend.adapters.other, { usd: 6, since: '2026-12-01', until: '2026-12-20' });
  assert.deepEqual(listSpend(win.doc), [{ source: 'other', usd: 6, window: { since: '2026-12-01', until: '2026-12-20' } }]);

  const cleared = clearSpend(set.doc, 'kilo-gateway');
  assert.deepEqual(listSpend(cleared.doc), []);
  assert.equal(cleared.result.removed, true);
  assert.equal(clearSpend(doc, 'other').result.removed, false);

  assert.throws(() => setSpend(doc, 'yok-boyle', 5), (e) => e instanceof SpendAdminError && /unknown source "yok-boyle"/.test(e.message));
  assert.throws(() => clearSpend(doc, 'yok-boyle'), SpendAdminError);
  for (const bad of ['-1', 'abc', '', 'NaN', 'Infinity', '1e3', '5 ', '--5', '1,5']) {
    if (bad === '5 ') assert.equal(parseUsd(bad), 5);
    else assert.throws(() => parseUsd(bad), SpendAdminError, bad);
  }
  const zero = setSpend(doc, 'other', 0);
  assert.match(zero.warnings.map((w) => w.message).join('\n'), /cap 0: every metered request/);
});

test('K1: spend set writes the cap; usage shows it; list shows it; a backup is made', async () => {
  write(baseDoc());
  const res = await cli('spend', 'set', 'kilo-gateway', '10');
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.deepEqual(read().limits.spend, { adapters: { 'kilo-gateway': 10 } });
  assert.equal(backups().length, 1, 'one config backup');
  assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(`${cfgFile}.lock`), false, 'no lock left');

  const list = await cli('spend', 'list');
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^kilo-gateway\s+10\.00 USD\s+per month$/m);

  const usage = await cli('usage');
  assert.equal(usage.status, 0, usage.stderr);
  assert.match(usage.stdout, /adapter kilo-gateway\s+\$0\.00 \/ \$10\.00/);
});

test('record line: spend.set and spend.clear carry the new cap in cost_usd', async () => {
  write(baseDoc());
  assert.equal((await cli('spend', 'set', 'other', '7.5')).status, 0);
  const cleared = await cli('spend', 'clear', 'other');
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.deepEqual(read().limits.spend, { adapters: {} });
  const rows = fs.readFileSync(path.join(dataDir, 'admin.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => [r.kind, r.adapter, r.cost_usd]), [['spend.set', 'other', 7.5], ['spend.clear', 'other', null]]);
  assert.ok(Number.isFinite(Date.parse(rows[0].ts)));
  assert.equal(fs.existsSync(path.join(dataDir, 'usage.jsonl')), false, 'admin lines stay out of the request log');
});

test('K3: unknown source, negative or non-numeric amount exit 2 and leave the file as it was', async () => {
  write(baseDoc({ adapters: { other: 3 } }));
  const before = fs.readFileSync(cfgFile, 'utf8');
  for (const args of [
    ['spend', 'set', 'yok-boyle', '5'],
    ['spend', 'set', 'other', '-1'],
    ['spend', 'set', 'other', 'abc'],
    ['spend', 'set', 'other'],
    ['spend', 'clear', 'yok-boyle'],
    ['spend', 'nope'],
  ]) {
    const res = await cli(...args);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
    assert.equal(fs.readFileSync(cfgFile, 'utf8'), before, args.join(' '));
  }
  assert.equal(backups().length, 0);
  assert.equal(fs.existsSync(`${cfgFile}.lock`), false);
  assert.equal(fs.existsSync(path.join(dataDir, 'admin.jsonl')), false);
});

test('lowering a cap to or under this month\'s spend warns that the source stops at once', async () => {
  write(baseDoc({ adapters: { other: 50 } }));
  fs.writeFileSync(
    path.join(dataDir, 'usage.jsonl'),
    `${JSON.stringify({ ts: new Date().toISOString(), adapter: 'other', kind: 'http', model: 'other/m1', status: 'ok', ms: 1, cost: { usd: 5, basis: 'metered' } })}\n`,
    { mode: 0o600 },
  );
  const res = await cli('spend', 'set', 'other', '2');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /this source stops at once/);
  assert.match(res.stdout, /was 50\.00/);
  const calm = await cli('spend', 'set', 'other', '20');
  assert.equal(calm.status, 0, calm.stderr);
  assert.doesNotMatch(calm.stderr, /stops at once/);
});

test('clear removes the cap, backs up, and tells a source with no cap that nothing changed', async () => {
  write(baseDoc({ adapters: { other: 3 } }));
  const res = await cli('spend', 'clear', 'other');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /spend cap removed \(was 3\.00 USD\)/);
  assert.equal(backups().length, 1);
  const again = await cli('spend', 'clear', 'other');
  assert.equal(again.status, 0);
  assert.match(again.stdout, /no spend cap — nothing changed/);
  assert.equal(backups().length, 1);
  assert.match((await cli('spend', 'list')).stdout, /no spend caps/);
});

test('K4: a source lowered under this month\'s spend is refused with 429, Retry-After and no model call', async () => {
  let upstreamCalls = 0;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      upstreamCalls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'm1', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const nowMs = Date.parse('2026-12-08T12:00:00Z');
  const doc = baseDoc({ adapters: { 'kilo-gateway': 50 } });
  doc.adapters['kilo-gateway'].baseUrl = baseUrl;
  doc.pricing = { 'kilo-gateway/m1': { input: 1, output: 1 } };
  write(doc);
  const usageFile = path.join(dataDir, 'usage.jsonl');
  fs.writeFileSync(usageFile, `${JSON.stringify({ ts: '2026-12-08T10:00:00.000Z', adapter: 'kilo-gateway', kind: 'http', model: 'kilo-gateway/m1', status: 'ok', ms: 1, cost: { usd: 5, basis: 'metered' } })}\n`, { mode: 0o600 });
  const cfg = { ...read(), _path: cfgFile };
  const usage = new UsageLog(usageFile, { now: () => nowMs });
  const gateway = new Gateway(cfg, { usage, now: () => nowMs, log: () => {} });
  const server = createServer(gateway, cfg, { usage, now: () => nowMs, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const chat = () => fetch(`http://127.0.0.1:${server.address().port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'kilo-gateway/m1', messages: [{ role: 'user', content: 'hi' }] }),
  });
  try {
    const open = await chat();
    assert.equal(open.status, 200);
    assert.equal(upstreamCalls, 1);

    const res = await cli('spend', 'set', 'kilo-gateway', '3');
    assert.equal(res.status, 0, res.stderr);
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(cfgFile, t, t);

    const refused = await chat();
    const body = await refused.json();
    assert.equal(refused.status, 429);
    assert.equal(body.error.type, 'rate_limit_error');
    assert.ok(Number(refused.headers.get('retry-after')) > 0, `retry-after: ${refused.headers.get('retry-after')}`);
    assert.equal(upstreamCalls, 1, 'the model was not called');
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => upstream.close(r));
  }
});

test('clear still refuses two caps, names both locations, and leaves the file untouched', async () => {
  write(baseDoc({ adapters: { other: 5 }, other: 10 }));
  const before = fs.readFileSync(cfgFile);
  const clear = await cli('spend', 'clear', 'other');
  assert.equal(clear.status, 2, clear.stderr);
  assert.match(clear.stderr, /other has 2 spend caps in the config \(limits\.spend\.adapters\.other, limits\.spend\.other\)/);
  assert.deepEqual(fs.readFileSync(cfgFile), before);
});

test('two entries, one windowed: set changes the binding cap, keeps its window, and reports the other', async () => {
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1)).toISOString().slice(0, 10);
  write(baseDoc({ adapters: { other: { usd: 225, since, until } }, other: 200 }));
  fs.writeFileSync(
    path.join(dataDir, 'usage.jsonl'),
    [[`${since}T12:00:00.000Z`, 125], [now.toISOString(), 95]].map(([ts, usd]) =>
      JSON.stringify({ ts, adapter: 'other', kind: 'http', model: 'other/m1', status: 'ok', ms: 1, cost: { usd, basis: 'metered' } }) + '\n',
    ).join(''),
    { mode: 0o600 },
  );
  const res = await cli('spend', 'set', 'other', '30');
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(read().limits.spend.adapters.other, { usd: 30, since, until }, 'the binding nested cap changed and kept its window');
  assert.equal(read().limits.spend.other, 200, 'the other cap is untouched');
  assert.match(res.stdout, /other: window cap 30\.00 USD \(since .* until .*\) \(was 225\.00\)/);
  assert.match(res.stdout, /changed limits\.spend\.adapters\.other/);
  assert.match(res.stdout, /limits\.spend\.other allows 105\.00 more USD/);
  assert.match(res.stderr, /limits\.spend\.adapters\.other is rewritten by machine-admin's keysmith_promo_tavan\.py/);
  assert.equal(backups().length, 1);
});

test('--entry top changes the flat cap even when the nested one binds', async () => {
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 1)).toISOString().slice(0, 10);
  write(baseDoc({ adapters: { other: { usd: 100, since, until } }, other: 200 }));
  fs.writeFileSync(
    path.join(dataDir, 'usage.jsonl'),
    `${JSON.stringify({ ts: now.toISOString(), adapter: 'other', kind: 'http', model: 'other/m1', status: 'ok', ms: 1, cost: { usd: 95, basis: 'metered' } })}\n`,
    { mode: 0o600 },
  );
  const res = await cli('spend', 'set', 'other', '300', '--entry', 'top');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(read().limits.spend.other, 300);
  assert.deepEqual(read().limits.spend.adapters.other, { usd: 100, since, until }, 'the nested cap is untouched');
  assert.match(res.stdout, /other: monthly cap 300\.00 USD \(was 200\.00\)/);
  assert.match(res.stdout, /changed limits\.spend\.other/);
  assert.match(res.stdout, /limits\.spend\.adapters\.other allows 5\.00 more USD/);
});

test('without --entry it changes the flat cap when the flat one has less room', async () => {
  write(baseDoc({ adapters: { other: 500 }, other: 40 }));
  const res = await cli('spend', 'set', 'other', '5');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(read().limits.spend.other, 5, 'the flat cap had less room, so it is the one changed');
  assert.equal(read().limits.spend.adapters.other, 500, 'the nested cap is untouched');
  assert.match(res.stdout, /other: monthly cap 5\.00 USD \(was 40\.00\)/);
  assert.match(res.stdout, /changed limits\.spend\.other/);
  assert.match(res.stdout, /limits\.spend\.adapters\.other allows 500\.00 more USD/);
  assert.doesNotMatch(res.stderr, /keysmith_promo_tavan/, 'the promo note is only for the adapters entry');
});

test('--entry, --since and --until are refused on list and clear', async () => {
  write(baseDoc({ adapters: { other: 5 } }));
  const before = fs.readFileSync(cfgFile);
  for (const args of [['spend', 'list', '--entry', 'top'], ['spend', 'clear', 'other', '--since', '2027-01-01', '--until', '2027-02-01']]) {
    const res = await cli(...args);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /usage: keysmith spend list/);
  }
  assert.deepEqual(fs.readFileSync(cfgFile), before);
});

test('when a cap\'s spend cannot be read, set asks for --entry and exits 2; --entry then changes it', async () => {
  write(baseDoc({ adapters: { other: 100 }, other: 200 }));
  fs.writeFileSync(path.join(dataDir, 'usage.jsonl'), 'this is not json\n', { mode: 0o600 });
  const before = fs.readFileSync(cfgFile);
  const res = await cli('spend', 'set', 'other', '50');
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /could not be read/);
  assert.match(res.stderr, /--entry adapters\|top/);
  assert.deepEqual(fs.readFileSync(cfgFile), before);
  assert.equal(backups().length, 0);

  const forced = await cli('spend', 'set', 'other', '50', '--entry', 'adapters');
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(read().limits.spend.adapters.other, 50);
  assert.equal(read().limits.spend.other, 200);
  assert.match(forced.stdout, /limits\.spend\.other: its spend could not be read/);
});

test('a single window flag updates only that endpoint of the selected entry', async () => {
  write(baseDoc({ adapters: { other: { usd: 2, since: '2027-01-01', until: '2027-02-01' } }, other: 5 }));
  const start = await cli('spend', 'set', 'other', '6', '--entry', 'adapters', '--since', '2027-01-05');
  assert.equal(start.status, 0, start.stderr);
  assert.deepEqual(read().limits.spend, { adapters: { other: { usd: 6, since: '2027-01-05', until: '2027-02-01' } }, other: 5 });

  const end = await cli('spend', 'set', 'other', '7', '--entry', 'adapters', '--until', '2027-03-01');
  assert.equal(end.status, 0, end.stderr);
  assert.deepEqual(read().limits.spend.adapters.other, { usd: 7, since: '2027-01-05', until: '2027-03-01' });

  const before = fs.readFileSync(cfgFile);
  const bad = await cli('spend', 'set', 'other', '9', '--entry', 'adapters', '--since', '2027-04-01');
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /--until after --since/);
  assert.deepEqual(fs.readFileSync(cfgFile), before);
});

test('creating a window needs both endpoints and rejects a partial edit before saving', async () => {
  write(baseDoc({ other: 5 }));
  const before = fs.readFileSync(cfgFile);
  const one = await cli('spend', 'set', 'other', '9', '--since', '2027-01-01');
  assert.equal(one.status, 2, one.stderr);
  assert.match(one.stderr, /creating a window needs both --since and --until/);
  assert.deepEqual(fs.readFileSync(cfgFile), before);

  const plain = await cli('spend', 'set', 'other', '8', '--since', '2027-01-01', '--until', '2027-02-01');
  assert.equal(plain.status, 0, plain.stderr);
  assert.deepEqual(read().limits.spend.other, { usd: 8, since: '2027-01-01', until: '2027-02-01' });
});

test('an unrelated live PID does not change two-cap selection', async () => {
  write(baseDoc({ adapters: { other: 5 }, other: 10 }));
  const fakeBin = path.join(dir, 'bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'ps'), '#!/usr/bin/env node\nprocess.stdout.write("node unrelated.js\\n");\n', { mode: 0o755 });
  env = { ...env, PATH: `${fakeBin}:${process.env.PATH}` };
  fs.writeFileSync(path.join(dataDir, 'keysmith.pid'), JSON.stringify({ pid: process.pid, config: cfgFile }));

  const res = await cli('spend', 'set', 'other', '100');
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(read().limits.spend, { adapters: { other: 100 }, other: 10 });
  assert.doesNotMatch(res.stderr, /in-flight reservations/);
});

test('a two-entry set takes a dated backup and signals a running gateway', async () => {
  const { spawn } = await import('node:child_process');
  write(baseDoc({ adapters: { other: 5 }, other: 10 }));
  const original = fs.readFileSync(cfgFile);
  // Identify the signal receiver as the gateway without starting a second HTTP server.
  const fakeBin = path.join(dir, 'bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'ps'), '#!/usr/bin/env node\nprocess.stdout.write("node keysmith serve\\n");\n', { mode: 0o755 });
  env = { ...env, PATH: `${fakeBin}:${process.env.PATH}` };
  const child = spawn(process.execPath, ['-e', 'process.on("SIGHUP", () => process.stdout.write("HUP\\n")); process.stdout.write("READY\\n"); setInterval(() => {}, 10000);'], { stdio: ['ignore', 'pipe', 'ignore'] });
  child.stdout.setEncoding('utf8');
  try {
    assert.deepEqual(await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) }), ['READY\n']);
    fs.writeFileSync(path.join(dataDir, 'keysmith.pid'), JSON.stringify({ pid: child.pid, port: 9, at: new Date().toISOString(), config: cfgFile }));
    let hup = '';
    child.stdout.on('data', (text) => { hup += text; });
    const refused = await cli('spend', 'set', 'other', '100');
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /in-flight spend is not in the log; pass --entry adapters\|top/);
    assert.deepEqual(fs.readFileSync(cfgFile), original);
    assert.equal(backups().length, 0);

    const res = await cli('spend', 'set', 'other', '100', '--entry', 'adapters');
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /reported room uses recorded spend/);
    if (!hup) await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
    assert.equal(hup, 'HUP\n', 'the running gateway got SIGHUP');
    assert.equal(backups().length, 1, 'one dated config backup');
    assert.match(backups()[0], /^config\.json\.bak-\d{4}/);
    assert.deepEqual(fs.readFileSync(path.join(dir, backups()[0])), original);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.on('close', r));
  }
});

test('spend list marks a source that has two caps', async () => {
  write(baseDoc({ adapters: { other: 5 }, other: 10 }));
  const res = await cli('spend', 'list');
  assert.equal(res.status, 0, res.stderr);
  const rows = res.stdout.split('\n').filter((l) => l.startsWith('other'));
  assert.equal(rows.length, 2);
  for (const r of rows) assert.match(r, /\(2 caps apply\)/);
});

test('set with an unreadable usage log warns about the log, not about 0.00 USD', async () => {
  write(baseDoc({ adapters: { other: 50 } }));
  fs.writeFileSync(path.join(dataDir, 'usage.jsonl'), 'this is not json\n', { mode: 0o600 });
  const res = await cli('spend', 'set', 'other', '20');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /the usage log for this month could not be read: the gateway refuses metered requests to other until it can be read/);
  assert.doesNotMatch(res.stderr, /0\.00 USD/);
});

test('names that reach an object prototype are refused as a source', async () => {
  write(baseDoc());
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    const doc = baseDoc();
    Object.defineProperty(doc.adapters, name, { value: doc.adapters.other, enumerable: true, configurable: true, writable: true });
    assert.throws(() => setSpend(doc, name, 5), /cannot be a spend source name/);
    assert.throws(() => clearSpend(doc, name), /cannot be a spend source name/);
  }
  const res = await cli('spend', 'set', '__proto__', '5');
  assert.equal(res.status, 2, res.stderr);
});

test('spend list with extra arguments exits 2 with the usage text', async () => {
  write(baseDoc({ adapters: { other: 5 } }));
  const res = await cli('spend', 'list', 'x');
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage: keysmith spend list/);
});

test('a padded key is the same cap the gateway reads: list, set and clear keep one cap at that key', async () => {
  write(baseDoc({ adapters: { ' other ': 5 } }));
  assert.match((await cli('spend', 'list')).stdout, /^other\s+5\.00 USD/m);
  const set = await cli('spend', 'set', 'other', '9');
  assert.equal(set.status, 0, set.stderr);
  assert.deepEqual(read().limits.spend, { adapters: { ' other ': 9 } });
  const clr = await cli('spend', 'clear', 'other');
  assert.equal(clr.status, 0, clr.stderr);
  assert.match(clr.stdout, /was 9\.00 USD/);
  assert.deepEqual(read().limits.spend, { adapters: {} });
  write(baseDoc({ 'adapter: other ': 4 }));
  assert.equal((await cli('spend', 'set', 'other', '6')).status, 0);
  assert.deepEqual(read().limits.spend, { 'adapter: other ': 6 });
});

test('clear on a value the gateway ignores (null) does not crash: record line written, exit 0', async () => {
  write(baseDoc({ adapters: { other: null } }));
  const res = await cli('spend', 'clear', 'other');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /was not a valid cap/);
  assert.deepEqual(read().limits.spend, { adapters: {} });
  const lines = fs.readFileSync(path.join(dataDir, 'admin.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].kind, 'spend.clear');
  assert.equal(lines[0].adapter, 'other');
});

test('an ignored entry next to a real cap is not a second cap: set acts on the real one and names the ignored path', async () => {
  write(baseDoc({ adapters: { other: 5 }, other: false }));
  const res = await cli('spend', 'set', 'other', '8');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stderr, /limits\.spend\.other is ignored/);
  assert.deepEqual(read().limits.spend, { adapters: { other: 8 }, other: false });
  const clr = await cli('spend', 'clear', 'other');
  assert.equal(clr.status, 0, clr.stderr);
  assert.match(clr.stderr, /limits\.spend\.other is ignored/);
  assert.deepEqual(read().limits.spend, { adapters: {}, other: false });
});

test('set on a window that has not opened says window cap and does not claim spend', async () => {
  write(baseDoc({ adapters: { other: { usd: 50, since: '2090-01-01', until: '2090-02-01' } } }));
  fs.writeFileSync(
    path.join(dataDir, 'usage.jsonl'),
    `${JSON.stringify({ ts: new Date().toISOString(), adapter: 'other', kind: 'http', model: 'other/m1', status: 'ok', ms: 1, cost: { usd: 5, basis: 'metered' } })}\n`,
    { mode: 0o600 },
  );
  const res = await cli('spend', 'set', 'other', '2');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /window cap 2\.00 USD \(since 2090-01-01 until 2090-02-01\)/);
  assert.doesNotMatch(res.stdout, /monthly cap/);
  assert.doesNotMatch(res.stderr, /already spent/);
});

test('set on an invalid window names it instead of claiming a monthly cap', async () => {
  write(baseDoc({ adapters: { other: { usd: 50, since: '2026-02-01', until: '2026-01-01' } } }));
  const res = await cli('spend', 'set', 'other', '5');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /other: window cap 5\.00 USD \(invalid window\)/);
  assert.doesNotMatch(res.stdout, /monthly cap/);
  assert.match(res.stderr, /the window of this cap is not valid/);
});

test('a closed window binds even if its unspent budget was larger than the monthly cap', async () => {
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 1)).toISOString().slice(0, 10);
  const until = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 10)).toISOString().slice(0, 10);
  write(baseDoc({ adapters: { other: { usd: 100, since, until } }, other: 10 }));
  const res = await cli('spend', 'set', 'other', '20');
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(read().limits.spend, { adapters: { other: { usd: 20, since, until } }, other: 10 });
  assert.match(res.stdout, /limits\.spend\.other allows 10\.00 more USD/);
  assert.match(res.stderr, /this window is closed: it allows nothing now/);
});

test('an override reports that the other entry allows nothing before its window opens', async () => {
  const window = { usd: 100, since: '2090-01-01', until: '2090-02-01' };
  write(baseDoc({ adapters: { other: window }, other: 10 }));
  const automatic = await cli('spend', 'set', 'other', '150');
  assert.equal(automatic.status, 0, automatic.stderr);
  assert.deepEqual(read().limits.spend, { adapters: { other: { ...window, usd: 150 } }, other: 10 });
  const res = await cli('spend', 'set', 'other', '20', '--entry', 'top');
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /limits\.spend\.adapters\.other: its window is not open yet, so it allows nothing now/);
});

test('an invalid window refuses automatic selection without changing either entry', async () => {
  write(baseDoc({ adapters: { other: { usd: 50, since: '2026-02-01', until: '2026-01-01' } }, other: 10 }));
  const before = fs.readFileSync(cfgFile);
  const res = await cli('spend', 'set', 'other', '20');
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /its window is invalid; pass --entry adapters\|top/);
  assert.deepEqual(fs.readFileSync(cfgFile), before);
  assert.equal(backups().length, 0);
});

test('two exhausted caps tie at zero regardless of how far each cap was exceeded', async () => {
  write(baseDoc({ adapters: { other: 10 }, other: 20 }));
  fs.writeFileSync(
    path.join(dataDir, 'usage.jsonl'),
    `${JSON.stringify({ ts: new Date().toISOString(), adapter: 'other', kind: 'http', model: 'other/m1', status: 'ok', ms: 1, cost: { usd: 100, basis: 'metered' } })}\n`,
    { mode: 0o600 },
  );
  const before = fs.readFileSync(cfgFile);
  const res = await cli('spend', 'set', 'other', '5');
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /allow the same spend now; pass --entry adapters\|top/);
  assert.deepEqual(fs.readFileSync(cfgFile), before);
  assert.equal(backups().length, 0);
});

test('repairing an ignored entry does not also warn that the same entry is ignored', async () => {
  write(baseDoc({ adapters: { other: null } }));
  const res = await cli('spend', 'set', 'other', '5');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(read().limits.spend.adapters.other, 5);
  assert.doesNotMatch(res.stderr, /limits\.spend\.adapters\.other is ignored/);
  assert.match(res.stderr, /keysmith_promo_tavan\.py/);
});
