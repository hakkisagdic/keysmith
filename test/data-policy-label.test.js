import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkAdapter, Gateway } from '../src/gateway.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const policy = { trainsOnData: false, retentionDays: 0, region: 'eu' };

function sandbox(t, adapters) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-data-policy-'));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const config = path.join(home, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ auth: { enabled: false }, adapters }));
  return (...args) => spawnSync(process.execPath, [CLI, ...args], {
    env: { PATH: process.env.PATH, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data') },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('doctor shows the configured label for each source and unknown for an unlabeled source', (t) => {
  const run = sandbox(t, {
    labeled: { kind: 'cli', disabled: true, dataPolicy: policy },
    other: { kind: 'cli', disabled: true, dataPolicy: { trainsOnData: true, retentionDays: 30, region: 'us' } },
    unlabeled: { kind: 'cli', disabled: true },
  });
  const r = run('doctor');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\blabeled\s+dataPolicy\s+\{"trainsOnData":false,"retentionDays":0,"region":"eu"\}$/m);
  assert.match(r.stdout, /other\s+dataPolicy\s+\{"trainsOnData":true,"retentionDays":30,"region":"us"\}$/m);
  assert.match(r.stdout, /unlabeled\s+dataPolicy\s+unknown$/m);
  assert.doesNotMatch(r.stdout, /unlabeled\s+(?:config|load) error/);
});

test('a dataPolicy field typo is a config error in doctor and is refused by set', (t) => {
  const typo = { ...policy, retentionDay: 12 };
  const run = sandbox(t, {
    broken: { kind: 'cli', disabled: true, dataPolicy: typo },
    working: { kind: 'cli', disabled: true },
  });
  const r = run('doctor');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /broken\s+config error\s+dataPolicy: unknown field "retentionDay"/);

  const edit = run('set', 'working', 'dataPolicy', JSON.stringify(typo));
  assert.notEqual(edit.status, 0);
  assert.match(edit.stderr, /not saved: adapter "working": dataPolicy: unknown field "retentionDay"/);
});

test('dataPolicy must be an object with all three fields of the declared types', () => {
  for (const [dataPolicy, error] of [
    [null, /dataPolicy must be an object/],
    [{ trainsOnData: 'false', retentionDays: 0, region: 'eu' }, /dataPolicy\.trainsOnData must be a boolean/],
    [{ trainsOnData: false, retentionDays: '0', region: 'eu' }, /dataPolicy\.retentionDays must be a finite number/],
    [{ trainsOnData: false, retentionDays: 0 }, /dataPolicy\.region must be a string/],
  ]) {
    assert.throws(() => checkAdapter('example', { kind: 'cli', dataPolicy }), error);
  }
});

test('the gateway rejects a malformed label but does not route on valid or missing labels', () => {
  const models = ['example-model'];
  const gateway = new Gateway({
    adapters: {
      labeled: { kind: 'cli', models, dataPolicy: { ...policy, trainsOnData: true } },
      unlabeled: { kind: 'cli', models },
      broken: { kind: 'cli', models, dataPolicy: { ...policy, retentionDay: 12 } },
    },
    aliases: { example: ['labeled/example-model', 'unlabeled/example-model'] },
  }, { deferAdapterChecks: true });
  assert.match(gateway.loadError('broken'), /dataPolicy: unknown field "retentionDay"/);
  assert.deepEqual(gateway.resolve('example').map((leg) => leg.target), ['labeled/example-model', 'unlabeled/example-model']);
});
