/**
 * `keysmith open <name>` when a state file cannot be written: it says what is still closed or
 * stopped and exits with an error. The full disk is made up in the CLI's process: the rename onto
 * the named files throws ENOSPC. HOME, the config and both state files are temporary.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './run-cli.js';

function setup(t, { closed = [], stopped = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-open-full-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const at = new Date().toISOString();
  const until = new Date(Date.now() + 3_600_000).toISOString();
  const write = (name, doc) => fs.writeFileSync(path.join(dir, name), JSON.stringify(doc), { mode: 0o600 });
  write('config.json', { auth: { enabled: false }, adapters: { a: { kind: 'http', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, models: ['m'] } } });
  if (closed.length) write('closed-sources.json', { closed: Object.fromEntries(closed.map((n) => [n, { at }])) });
  if (stopped.length) write('stopped-sources.json', { stopped: Object.fromEntries(stopped.map((n) => [n, { failures: 3, lastStatus: 503, at, until, pauseMs: 3_600_000 }])) });
  const full = path.join(dir, 'full-disk.cjs');
  fs.writeFileSync(full, `const fs = require('node:fs');
const { renameSync } = fs;
fs.renameSync = (from, to) => {
  if (process.env.FULL_FOR.split(',').some((n) => to.endsWith(n))) throw Object.assign(new Error('ENOSPC: made up'), { code: 'ENOSPC' });
  return renameSync(from, to);
};
`);
  const env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: path.join(dir, 'config.json'), KEYSMITH_DATA: path.join(dir, 'data') };
  delete env.KEYSMITH_CLOSED_SOURCES;
  const names = (name, key) => Object.keys(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))[key]);
  return {
    closed: () => names('closed-sources.json', 'closed'),
    stopped: () => names('stopped-sources.json', 'stopped'),
    open: (...fullFor) => runCli(['open', 'a'], { env: fullFor.length ? { ...env, NODE_OPTIONS: `--require=${full}`, FULL_FOR: fullFor.join(',') } : env }),
  };
}

const SAYS_OPEN = /not closed any more|not stopped any more|asked from the next request/;

test('open: the shutoff file cannot be written: the name is still closed, and it says so', async (t) => {
  const r = setup(t, { closed: ['a', 'b'] });
  const x = await r.open('closed-sources.json');
  assert.equal(x.status, 1);
  assert.doesNotMatch(x.stdout, SAYS_OPEN);
  assert.match(x.stderr, /a is still closed: .*closed-sources\.json could not be written \(ENOSPC\)/);
  assert.deepEqual(r.closed(), ['a', 'b']);
});

test('open: its stop ends but the shutoff file cannot be written: it does not say the source is asked again', async (t) => {
  const r = setup(t, { closed: ['a'], stopped: ['a', 'b'] });
  const x = await r.open('closed-sources.json');
  assert.equal(x.status, 1);
  assert.doesNotMatch(x.stdout, SAYS_OPEN);
  assert.match(x.stderr, /a is still closed: .*closed-sources\.json could not be written \(ENOSPC\)/);
  assert.deepEqual([r.closed(), r.stopped()], [['a'], ['b']]);
  const again = await r.open();
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(r.closed(), []);
});

test('open: the stop file cannot be written: the name is still stopped, whether or not it was closed too', async (t) => {
  for (const closed of [[], ['a']]) {
    const r = setup(t, { closed, stopped: ['a'] });
    const x = await r.open('stopped-sources.json');
    assert.equal(x.status, 1);
    assert.doesNotMatch(x.stdout, /not stopped any more|asked from the next request/);
    assert.match(x.stderr, /a is still stopped: .*stopped-sources\.json could not be written \(ENOSPC\)/);
    assert.deepEqual(r.stopped(), ['a']);
    if (closed.length) assert.deepEqual(r.closed(), []);
  }
});

test('open: with room on the disk both entries go, and it says so', async (t) => {
  const r = setup(t, { closed: ['a'], stopped: ['a'] });
  const x = await r.open();
  assert.deepEqual([x.status, x.stderr], [0, '']);
  assert.match(x.stdout, /^a is not stopped any more: it is asked from the next request on\na is not closed any more/);
  assert.deepEqual([r.closed(), r.stopped()], [[], []]);
});
