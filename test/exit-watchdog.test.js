import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describeHandle, formatSpawnargs, mask } from './exit-watchdog.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WATCHDOG = new URL('./exit-watchdog.js', import.meta.url).href;

function runNode(script, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

test('watchdog fires on a listening server and names the server handle', async () => {
  const started = Date.now();
  const script = `
    import http from 'node:http';
    import { armExitWatchdog } from ${JSON.stringify(WATCHDOG)};
    armExitWatchdog({ ms: 300, label: 'open-server' });
    const srv = http.createServer();
    srv.listen(0, '127.0.0.1');
  `;
  const r = await runNode(script, { timeoutMs: 5000 });
  assert.equal(r.status, 1, `status=${r.status} signal=${r.signal} stderr=${r.stderr}`);
  assert.ok(Date.now() - started < 5000, 'exited within 5 s');
  assert.match(r.stderr, /EXIT-WATCHDOG/);
  assert.match(r.stderr, /TCPServerWrap|Server/);
  assert.match(r.stderr, /address=127\.0\.0\.1/);
  assert.match(r.stderr, /port=\d+/);
});

test('watchdog hides a non-loopback address and keeps a loopback one', async () => {
  const script = `
    import http from 'node:http';
    import { armExitWatchdog } from ${JSON.stringify(WATCHDOG)};
    armExitWatchdog({ ms: 300, label: 'any-address' });
    const srv = http.createServer();
    srv.listen(0, '0.0.0.0');
  `;
  const r = await runNode(script, { timeoutMs: 5000 });
  assert.equal(r.status, 1, `status=${r.status} stderr=${r.stderr}`);
  assert.match(r.stderr, /address=\[gizli\]/);
  assert.ok(!r.stderr.includes('address=0.0.0.0'), r.stderr);
  assert.match(r.stderr, /port=\d+/);
});

test('watchdog timer is unrefd and does not delay a clean exit', async () => {
  const started = Date.now();
  const script = `
    import { armExitWatchdog } from ${JSON.stringify(WATCHDOG)};
    armExitWatchdog({ ms: 5000, label: 'clean' });
  `;
  const r = await runNode(script, { timeoutMs: 3000 });
  assert.equal(r.status, 0, `stderr=${r.stderr}`);
  assert.equal(r.stderr, '');
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test('watchdog names a lingering child with its pid and masked spawnargs, never its env', async () => {
  const script = `
    import { spawn } from 'node:child_process';
    import { armExitWatchdog } from ${JSON.stringify(WATCHDOG)};
    armExitWatchdog({ ms: 300, label: 'open-child' });
    spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', '--api-key=FAKE-abcdefghijklmnopqrstuvwxyz'], {
      env: { ...process.env, KEYSMITH_TOKEN: 'FAKE-token-value' },
    });
  `;
  const r = await runNode(script, { timeoutMs: 5000 });
  const match = r.stderr.match(/pid=(\d+)/);
  const pid = match ? Number(match[1]) : null;
  try {
    assert.equal(r.status, 1, `status=${r.status} stderr=${r.stderr}`);
    assert.match(r.stderr, /EXIT-WATCHDOG/);
    assert.ok(pid, `child pid line present: ${r.stderr}`);
    assert.match(r.stderr, /spawnargs=node(?: \[gizli\]){4}(?:\s|$)/);
    assert.ok(!r.stderr.includes('FAKE-abcdef'), r.stderr);
    assert.ok(!r.stderr.includes('FAKE-token-value'), r.stderr);
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
});

test('mask hides every key-shaped form and leaves ordinary text alone', () => {
  assert.equal(mask('sk-FAKE-value'), '[gizli]');
  assert.equal(mask('sk-abcdefghij'), '[gizli]');
  assert.equal(mask('sk_abcdefghij'), '[gizli]');
  assert.equal(mask('value FAKE-value tail'), 'value [gizli] tail');
  assert.equal(mask('value EXAMPLE-value tail'), 'value [gizli] tail');
  assert.equal(mask('Bearer abcdefghij'), 'Bearer [gizli]');
  assert.equal(mask('API_TOKEN=abcdefghij'), 'API_TOKEN=[gizli]');
  assert.equal(mask('--api-key=abcdefghij'), '--api-key=[gizli]');
  assert.equal(mask('--my-key abcdefghij'), '--my-key [gizli]');
  assert.equal(mask('MY_SECRET=abcdefghij'), 'MY_SECRET=[gizli]');
  assert.equal(mask('DB_PASSWORD=abcdefghij'), 'DB_PASSWORD=[gizli]');
  assert.equal(mask('AUTH_HEADER=abcdefghij'), 'AUTH_HEADER=[gizli]');
  assert.equal(mask('A'.repeat(24)), '[gizli]');
  assert.equal(mask('A'.repeat(23)), 'A'.repeat(23));
  assert.equal(mask('plain text stays'), 'plain text stays');
});

test('mask handles separate, quoted and underscore-sensitive forms', () => {
  const cases = [
    ['--api_key short2', '--api_key [gizli]', 'short2'],
    ["API_KEY='short3'", 'API_KEY=[gizli]', 'short3'],
    ['--api-key="short4"', '--api-key=[gizli]', 'short4'],
    ["--token 'short5'", '--token [gizli]', 'short5'],
    ['Authorization: Bearer short6', 'Authorization: Bearer [gizli]', 'short6'],
    [['Bearer', 'short7'].join(' '), 'Bearer [gizli]', 'short7'],
  ];
  for (const [input, expected, secret] of cases) {
    const out = mask(input);
    assert.equal(out, expected, `input=${input}`);
    assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
  }
  assert.equal(mask('--name new'), '--name new');
  assert.equal(mask('--timeout 30'), '--timeout 30');
});

test('spawnargs formatter prints only program and script, masks every other argument', () => {
  const cases = [
    [['node', 'x.js', '--auth', 'Bearer', 'short7'], 'node [gizli] [gizli] [gizli] [gizli]', 'short7'],
    [['node', 'x.js', '--auth', 'Bearer short8'], 'node [gizli] [gizli] [gizli]', 'short8'],
    [['node', 'x.js', '--authorization=Bearer short9'], 'node [gizli] [gizli]', 'short9'],
    [['node', 'x.js', 'AUTH=Bearer shortA'], 'node [gizli] [gizli]', 'shortA'],
    [['node', 'x.js', '--no-auth', '--api-key', 'shortB'], 'node [gizli] [gizli] [gizli] [gizli]', 'shortB'],
    [['node', 'x.js', '--cookie', 'sid=abc;csrf=shortC'], 'node [gizli] [gizli] [gizli]', 'shortC'],
    [['node', 'x.js', '--password', "pa'shortD"], 'node [gizli] [gizli] [gizli]', 'shortD'],
    [['node', 'x.js', '--api-key', 'foo,shortE'], 'node [gizli] [gizli] [gizli]', 'shortE'],
    [['node', 'x.js', '--password', 'part1 shortF'], 'node [gizli] [gizli] [gizli]', 'shortF'],
    [['node', '-e', 'code shortG'], 'node [gizli] [gizli]', 'shortG'],
  ];
  for (const [args, expected, secret] of cases) {
    const out = formatSpawnargs(args);
    assert.equal(out, expected, `args=${JSON.stringify(args)}`);
    assert.ok(!out.includes(secret), `leaked ${secret}: ${out}`);
  }
});

test('spawnargs formatter makes an in-project script path relative to cwd', () => {
  const existingRel = path.join('test', 'exit-watchdog.js');
  assert.equal(
    formatSpawnargs(['/usr/local/bin/node', existingRel, '--name', 'new']),
    `node ${existingRel} [gizli] [gizli]`,
  );
  assert.equal(
    formatSpawnargs(['/usr/local/bin/node', '/elsewhere/other.mjs', '--name', 'new']),
    'node [gizli] [gizli] [gizli]',
  );
  assert.equal(
    formatSpawnargs(['node', '--inspect', existingRel, '--name', 'new']),
    `node ${existingRel} [gizli] [gizli]`,
  );
});

test('spawnargs formatter prints no script when a candidate is not a plain node call with an existing file', () => {
  const existingRel = path.join('test', 'exit-watchdog.js');
  const leakCases = [
    ['node', '--authorization=Bearer secret.js'],
    ['node', '--import=https://user:secret@host/hook.mjs', 'app.js'],
    ['node', '--eval=const k=1; // secret.js'],
    ['node', 'AUTH=Bearer secret.js'],
    ['node', '--eval', 'secret.js'],
    ['node', '--title', 'secret.js', 'app.js'],
    ['curl', '--header', 'Authorization: Bearer secret.js'],
    ['cli', '--api-key', 'secret.js'],
  ];
  for (const args of leakCases) {
    const out = formatSpawnargs(args);
    assert.ok(!out.includes('secret'), `leaked in ${JSON.stringify(args)}: ${out}`);
    assert.equal(out, [path.basename(args[0]), ...args.slice(1).map(() => '[gizli]')].join(' '), JSON.stringify(args));
  }
  assert.equal(formatSpawnargs(['node', '--test', existingRel]), `node ${existingRel}`);
  assert.equal(formatSpawnargs(['node', existingRel]), `node ${existingRel}`);
  assert.equal(formatSpawnargs(['node', 'zz-yok.js']), 'node [gizli]');
  assert.equal(
    formatSpawnargs(['/usr/local/bin/node', '--no-warnings', existingRel, 'secret-arg']),
    `node ${existingRel} [gizli]`,
  );
  assert.equal(formatSpawnargs(['no:de', 'x.js']), '[gizli] [gizli]');
});

test('watchdog masks a key passed as separate spawnargs', async () => {
  const script = `
    import { spawn } from 'node:child_process';
    import { armExitWatchdog } from ${JSON.stringify(WATCHDOG)};
    armExitWatchdog({ ms: 300, label: 'open-child-separate' });
    spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', '--', '--api-key', 'shortvalue1']);
  `;
  const r = await runNode(script, { timeoutMs: 5000 });
  const match = r.stderr.match(/pid=(\d+)/);
  const pid = match ? Number(match[1]) : null;
  try {
    assert.equal(r.status, 1, `status=${r.status} stderr=${r.stderr}`);
    assert.match(r.stderr, /EXIT-WATCHDOG/);
    assert.ok(!r.stderr.includes('shortvalue1'), r.stderr);
    assert.match(r.stderr, /spawnargs=node(?: \[gizli\]){5}(?:\s|$)/);
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
});

test('watchdog prints a Unix socket address basename', () => {
  const described = describeHandle({ address: () => '/tmp/keysmith-test-server-1.sock' });
  assert.match(described, /address=keysmith-test-server-1\.sock(?:\s|$)/);
});

test('watchdog masks a Unix socket address', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-'));
  const sock = path.join(dir, 'FAKE-s.sock');
  const script = `
    import http from 'node:http';
    import { armExitWatchdog } from ${JSON.stringify(WATCHDOG)};
    armExitWatchdog({ ms: 300, label: 'unix-socket' });
    const srv = http.createServer();
    srv.listen(${JSON.stringify(sock)});
  `;
  try {
    const r = await runNode(script, { timeoutMs: 5000 });
    assert.equal(r.status, 1, `status=${r.status} stderr=${r.stderr}`);
    assert.match(r.stderr, /EXIT-WATCHDOG/);
    assert.ok(!r.stderr.includes('FAKE-s.sock'), r.stderr);
    assert.match(r.stderr, /address=\[gizli\](?:\s|$)/);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
