/**
 * What a first hour with the CLI showed (22 Dec 2026): advice that did not work, a removal that
 * left aliases dead without a word, and a help page shorter than the command's own usage.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './run-cli.js';
import { UsageLog, matchPrice, formatUsageTable } from '../src/usage.js';

function sandbox(t, cfg) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-first-use-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ auth: { enabled: false }, ...cfg }), { mode: 0o600 });
  const env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: file, KEYSMITH_DATA: path.join(dir, 'data') };
  return { dir, file, env, run: (...a) => runCli(a, { env }) };
}
const http = (models) => ({ kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', wire: 'openai', apiKey: 'literal-test-value', models });

test('an unpriced alias is reported under the name a price can be set for', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-first-use-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = new UsageLog(path.join(dir, 'usage.jsonl'));
  const row = { status: 'ok', kind: 'http', model: 'fast', usage: { input: 10, output: 5 }, ms: 5, cost: { basis: 'unpriced' } };
  log.record({ ...row, adapter: 'acme', upstreamModel: 'big-1' });
  log.record({ ...row, adapter: 'acme', upstreamModel: 'big-1' });
  log.record({ ...row, adapter: 'other', upstreamModel: 'vendor/big-2' });
  log.record({ ...row, adapter: 'acme', model: 'acme/big-3', upstreamModel: 'big-3' });
  for (const by of [['model'], ['day']]) {
    const report = log.query({ by });
    const fast = report.models.find((m) => m.model === 'fast');
    assert.deepEqual(fast.unpricedAs, ['acme/big-1', 'other/vendor/big-2']);
    for (const name of fast.unpricedAs) {
      const [adapter, ...m] = name.split('/');
      assert.ok(matchPrice({ [name]: { input: 1, output: 1, cacheRead: 0, cacheWrite5m: 1 } }, adapter, 'fast', { upstreamModel: m.join('/') }), `${name} prices the row`);
    }
    const text = formatUsageTable(report);
    assert.match(text, /fast \(3\) as acme\/big-1, other\/vendor\/big-2/);
    assert.match(text, /acme\/big-3 \(1\)(?! as)/);
  }
});

test('remove names the aliases that still point at the adapter, and the alias list marks the leg', async (t) => {
  const s = sandbox(t, {
    adapters: { acme: http(['m']), other: http(['m']) },
    aliases: { fast: ['acme/m', 'other/m'], solo: ['acme/m'], fine: ['other/m'] },
  });
  const r = await s.run('remove', 'acme');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /removed "acme"/);
  const all = r.stdout + r.stderr;
  assert.match(all, /alias "fast" still names acme\/m.*keysmith alias fast --drop acme\/m/);
  assert.match(all, /alias "solo" still names acme\/m.*keysmith alias solo --delete/);
  assert.doesNotMatch(all, /"fine"/);
  const list = (await s.run('alias')).stdout.split('\n');
  assert.match(list.find((l) => l.startsWith('fast')), /no adapter named "acme"/);
  assert.doesNotMatch(list.find((l) => l.startsWith('fine')), /no adapter/);
  // The advice works as printed.
  assert.equal((await s.run('alias', 'fast', '--drop', 'acme/m')).status, 0);
  assert.equal((await s.run('alias', 'solo', '--delete')).status, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')).aliases, { fast: ['other/m'], fine: ['other/m'] });
});

test('`add --help` shows the flags and the examples that a bare `add` shows', async (t) => {
  const s = sandbox(t, { adapters: {} });
  const help = await s.run('add', '--help');
  assert.equal(help.status, 0);
  for (const want of ['--as', '--key', '--base-url', 'keysmith add custom', 'keysmith add http']) assert.ok(help.stdout.includes(want), want);
  const bare = await s.run('add');
  assert.ok(bare.stdout.includes('keysmith add custom'));
});

test('with no adapter attached, doctor says what to do next', async (t) => {
  const s = sandbox(t, { adapters: {} });
  assert.match((await s.run('doctor')).stdout, /no adapter attached.*keysmith add <profile>/);
});
