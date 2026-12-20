import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mask } from './exit-watchdog.js';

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
    assert.match(r.stderr, /\[gizli\]/);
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
    assert.match(r.stderr, /\[gizli\]/);
  } finally {
    if (pid) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  }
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
    assert.match(r.stderr, /\[gizli\]/);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
