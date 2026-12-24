import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-timing-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  return dir;
}

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

test('timing-reporter records pass/fail counts and ms >= 0 per file', (t) => {
  const tmpDir = makeTempDir(t);
  const outFile = path.join(tmpDir, 'reporter-out.jsonl');

  const res = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-reporter=./scripts/timing-reporter.mjs',
      `--test-reporter-destination=${outFile}`,
      'test/fixtures/timing/pass.fixture.mjs',
      'test/fixtures/timing/fail.fixture.mjs',
    ],
    {
      cwd: ROOT,
      env: childEnv({ KEYSMITH_TIMING_FIXTURE: '1' }),
      encoding: 'utf8',
    },
  );

  assert.notEqual(res.status, 0, 'failing fixture should cause non-zero exit');
  assert.equal(fs.existsSync(outFile), true, 'reporter destination file created');

  const lines = fs.readFileSync(outFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, 'expected exactly one JSONL line');

  const row = JSON.parse(lines[0]);
  assert.equal(typeof row.at, 'string');
  assert.equal(Number.isNaN(Date.parse(row.at)), false, 'valid ISO timestamp');
  assert.ok(row.commit === null || /^[0-9a-f]{4,}$/i.test(row.commit));
  assert.equal(typeof row.commit, 'string', 'commit hash present inside git repo');
  assert.equal(row.node, process.version);

  const passStats = row.files['test/fixtures/timing/pass.fixture.mjs'];
  assert.ok(passStats, 'pass fixture recorded');
  assert.equal(passStats.pass, 2);
  assert.equal(passStats.fail, 0);
  assert.equal(typeof passStats.ms, 'number');
  assert.ok(passStats.ms >= 0);

  const failStats = row.files['test/fixtures/timing/fail.fixture.mjs'];
  assert.ok(failStats, 'fail fixture recorded');
  assert.equal(failStats.pass, 0);
  assert.equal(failStats.fail, 1);
  assert.equal(typeof failStats.ms, 'number');
  assert.ok(failStats.ms >= 0);
});

test('timing fixtures stay inert under plain node --test', () => {
  const env = childEnv();
  delete env.KEYSMITH_TIMING_FIXTURE;

  const res = spawnSync(
    process.execPath,
    [
      '--test',
      'test/fixtures/timing/pass.fixture.mjs',
      'test/fixtures/timing/fail.fixture.mjs',
    ],
    { cwd: ROOT, env, encoding: 'utf8' },
  );

  assert.equal(res.status, 0);
});

test('timing wrapper appends JSONL runs and propagates exit codes', (t) => {
  const tmpDir = makeTempDir(t);
  const outFile = path.join(tmpDir, 'runs.jsonl');

  const run1 = spawnSync(
    process.execPath,
    ['scripts/timing.mjs', 'test/fixtures/timing/pass.fixture.mjs'],
    {
      cwd: ROOT,
      env: childEnv({ KEYSMITH_TIMING_FIXTURE: '1', TEST_TIMING_OUTPUT: outFile }),
      encoding: 'utf8',
    },
  );
  assert.equal(run1.status, 0);

  const run2 = spawnSync(
    process.execPath,
    ['scripts/timing.mjs', 'test/fixtures/timing/fail.fixture.mjs'],
    {
      cwd: ROOT,
      env: childEnv({ KEYSMITH_TIMING_FIXTURE: '1', TEST_TIMING_OUTPUT: outFile }),
      encoding: 'utf8',
    },
  );
  assert.equal(run2.status, 1);

  const lines = fs.readFileSync(outFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 2, 'two runs appended');

  const first = JSON.parse(lines[0]);
  assert.deepEqual(
    { pass: first.files['test/fixtures/timing/pass.fixture.mjs'].pass, fail: first.files['test/fixtures/timing/pass.fixture.mjs'].fail },
    { pass: 2, fail: 0 },
  );

  const second = JSON.parse(lines[1]);
  assert.deepEqual(
    { pass: second.files['test/fixtures/timing/fail.fixture.mjs'].pass, fail: second.files['test/fixtures/timing/fail.fixture.mjs'].fail },
    { pass: 0, fail: 1 },
  );
});

test('timing-report lists slowest and flaky file on same commit from two-runs.jsonl', () => {
  const res = spawnSync(
    process.execPath,
    ['scripts/timing-report.mjs', 'test/fixtures/timing/two-runs.jsonl'],
    { cwd: ROOT, encoding: 'utf8' },
  );

  assert.equal(res.status, 0);
  const lines = res.stdout.trim().split('\n');

  const flakyIdx = res.stdout.indexOf('test/flaky-example.test.js');
  const steadyIdx = res.stdout.indexOf('test/steady-example.test.js');
  assert.notEqual(flakyIdx, -1);
  assert.notEqual(steadyIdx, -1);
  assert.ok(flakyIdx < steadyIdx, 'flaky-example is slower than steady-example');
  assert.match(res.stdout, /110\.5\s+ms\s+test\/flaky-example\.test\.js/);
  assert.match(res.stdout, /45\.0\s+ms\s+test\/steady-example\.test\.js/);

  const flakyLines = lines.filter((line) => line.startsWith('flaky:'));
  assert.equal(flakyLines.length, 1);
  assert.match(flakyLines[0], /test\/flaky-example\.test\.js/);
  assert.match(flakyLines[0], /1 fail/);
  assert.match(flakyLines[0], /1 pass/);
  assert.equal(flakyLines[0].includes('test/steady-example.test.js'), false);
});

test('timing-report caps slowest at 10, computes medians, and flags only same-commit flakes', (t) => {
  const tmpDir = makeTempDir(t);
  const jsonlPath = path.join(tmpDir, 'multi.jsonl');

  const makeFiles = (override) => {
    const files = {};
    for (let i = 1; i <= 10; i += 1) {
      files[`test/slow-${String(i).padStart(2, '0')}.test.js`] = {
        ms: i * 100,
        pass: 1,
        fail: 0,
      };
    }
    return { ...files, ...override };
  };

  const runs = [
    {
      at: '2026-12-07T01:00:00.000Z',
      commit: 'aaa1111',
      node: 'v22.0.0',
      files: makeFiles({
        'test/cross-commit.test.js': { ms: 20, pass: 0, fail: 1 },
        'test/multi-flake.test.js': { ms: 10, pass: 0, fail: 1 },
      }),
    },
    {
      at: '2026-12-07T02:00:00.000Z',
      commit: 'bbb2222',
      node: 'v22.0.0',
      files: makeFiles({
        'test/cross-commit.test.js': { ms: 30, pass: 1, fail: 0 },
      }),
    },
    {
      at: '2026-12-07T03:00:00.000Z',
      commit: 'ccc3333',
      node: 'v22.0.0',
      files: makeFiles({
        'test/multi-flake.test.js': { ms: 12, pass: 0, fail: 1 },
      }),
    },
    {
      at: '2026-12-07T04:00:00.000Z',
      commit: 'ccc3333',
      node: 'v22.0.0',
      files: {
        'test/multi-flake.test.js': { ms: 14, pass: 0, fail: 1 },
      },
    },
    {
      at: '2026-12-07T05:00:00.000Z',
      commit: 'ccc3333',
      node: 'v22.0.0',
      files: {
        'test/multi-flake.test.js': { ms: 16, pass: 1, fail: 0 },
      },
    },
  ];

  fs.writeFileSync(jsonlPath, `${runs.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const res = spawnSync(
    process.execPath,
    ['scripts/timing-report.mjs', jsonlPath],
    { cwd: ROOT, encoding: 'utf8' },
  );

  assert.equal(res.status, 0);
  const lines = res.stdout.trim().split('\n');
  const slowestRows = lines.filter((line) => /^\s+\d+\.\d+\s+ms\s+/.test(line));
  assert.equal(slowestRows.length, 10, 'only top 10 slowest files shown');
  assert.match(slowestRows[0], /test\/slow-10\.test\.js/);
  assert.match(slowestRows[9], /test\/slow-01\.test\.js/);

  const flakyLines = lines.filter((line) => line.startsWith('flaky:'));
  assert.equal(flakyLines.length, 1);
  assert.match(flakyLines[0], /test\/multi-flake\.test\.js/);
  assert.match(flakyLines[0], /commit ccc3333/);
  assert.match(flakyLines[0], /2 fail/);
  assert.match(flakyLines[0], /1 pass/);
  assert.equal(
    flakyLines.some((line) => line.includes('test/cross-commit.test.js')),
    false,
    'fail/pass across different commits is not flaky',
  );
});

test('scripts helpers are not picked up as test files by node --test discovery', () => {
  const nodeTestFilePattern = /^(?:test-.+|[^-]+[._-]test|test)\.(?:js|mjs|cjs)$/;
  const discovered = fs
    .readdirSync(path.join(ROOT, 'scripts'))
    .filter((name) => nodeTestFilePattern.test(name));

  assert.deepEqual(discovered, []);
});

test('timing-report skips malformed JSONL lines with a line-number warning', (t) => {
  const tmpDir = makeTempDir(t);
  const jsonlPath = path.join(tmpDir, 'broken.jsonl');
  const valid = {
    at: '2026-12-07T01:00:00.000Z',
    commit: 'aaa1111',
    node: 'v22.0.0',
    files: { 'test/valid.test.js': { ms: 42, pass: 1, fail: 0 } },
  };
  fs.writeFileSync(jsonlPath, `${JSON.stringify(valid)}\n{broken\n`, 'utf8');

  const res = spawnSync(
    process.execPath,
    ['scripts/timing-report.mjs', jsonlPath],
    { cwd: ROOT, encoding: 'utf8' },
  );

  assert.equal(res.status, 0, 'a malformed line must not abort the report');
  assert.match(res.stdout, /test\/valid\.test\.js/);
  assert.match(res.stderr, /line 2/);
  assert.match(res.stderr, /skip/i);
});
