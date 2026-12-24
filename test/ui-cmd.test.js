/** K1/K2: `keysmith ui` command — panel URL, --json, --open, and exit 3 when stopped. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

// Slow CI machines may need more wall clock; a bare fixed short timeout falsely fails there.
// Same reading as the factory's other suites (ctxman test/helpers/load-scale.js, archon land.py): FAB_TEST_SLOW is a
// numeric factor and wins, then FAB_TIMEOUT_SCALE (gate-run.zsh exports it); an empty or non-numeric value is skipped
// rather than shadowing the other, and the factor is never below 1.
function scaleFrom(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}
const TIMEOUT_SCALE = Math.max(1, scaleFrom(process.env.FAB_TEST_SLOW) ?? scaleFrom(process.env.FAB_TIMEOUT_SCALE) ?? 1);
const scaleMs = (ms) => Math.round(ms * TIMEOUT_SCALE);

function makeSandbox(prefix = 'ks-ui-cmd-') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const config = path.join(home, '.config', 'keysmith', 'config.json');
  const data = path.join(home, '.local', 'share', 'keysmith');
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE', 'KEYSMITH_OPEN_BIN']) delete env[k];
  return {
    home,
    config,
    data,
    env,
    cleanup: () => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}),
  };
}

function runCli(env, args, extraEnv = {}, timeoutMs = scaleMs(15_000)) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`CLI timed out: keysmith ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, all: `${stdout}${stderr}` });
    });
  });
}

async function allocateFreePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function startHealthzStub() {
  const server = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function waitFor(fn, timeoutMs = 5000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return null;
}

test('K1: keysmith ui and keysmith ui --json report running gateway URL', async () => {
  const sb = makeSandbox();
  const stub = await startHealthzStub();
  try {
    fs.writeFileSync(
      path.join(sb.data, 'keysmith.pid'),
      JSON.stringify({ pid: process.pid, port: stub.port, at: new Date().toISOString() }),
      { mode: 0o600 },
    );

    const jsonRes = await runCli(sb.env, ['ui', '--json']);
    assert.equal(jsonRes.status, 0, jsonRes.all);
    assert.equal(jsonRes.stderr, '');
    const expectedUrl = `http://127.0.0.1:${stub.port}/ui`;
    assert.equal(jsonRes.stdout.trim(), JSON.stringify({ url: expectedUrl, running: true }));
    assert.deepEqual(JSON.parse(jsonRes.stdout), { url: expectedUrl, running: true });

    const textRes = await runCli(sb.env, ['ui']);
    assert.equal(textRes.status, 0, textRes.all);
    assert.equal(textRes.stderr, '');
    assert.equal(textRes.stdout.trim(), expectedUrl);
  } finally {
    await stub.close();
    await sb.cleanup();
  }
});

test('K1: keysmith ui --json works against a real running keysmith serve process', async () => {
  const sb = makeSandbox('ks-ui-serve-');
  const freePort = await allocateFreePort();
  fs.writeFileSync(
    sb.config,
    JSON.stringify({
      host: '127.0.0.1',
      port: freePort,
      auth: { enabled: true, keys: ['ks_test_ui_cmd_key_1234567890abcd'] },
      adapters: {},
      aliases: {},
    }),
    { mode: 0o600 },
  );

  const serveChild = spawn(process.execPath, [CLI, 'serve', '--port', String(freePort)], {
    env: sb.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serveOut = '';
  serveChild.stdout.setEncoding('utf8');
  serveChild.stderr.setEncoding('utf8');
  serveChild.stdout.on('data', (d) => { serveOut += d; });
  serveChild.stderr.on('data', (d) => { serveOut += d; });

  const pidPath = path.join(sb.data, 'keysmith.pid');
  try {
    const ready = await waitFor(async () => {
      if (!fs.existsSync(pidPath)) return false;
      try {
        const r = await fetch(`http://127.0.0.1:${freePort}/healthz`);
        return r.ok;
      } catch {
        return false;
      }
    }, 8000, 50);
    assert.ok(ready, `serve did not become ready:\n${serveOut}`);

    const res = await runCli(sb.env, ['ui', '--json']);
    assert.equal(res.status, 0, res.all);
    assert.equal(res.stdout.trim(), `{"url":"http://127.0.0.1:${freePort}/ui","running":true}`);
  } finally {
    if (serveChild.exitCode === null) {
      serveChild.kill('SIGTERM');
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          if (serveChild.exitCode === null) serveChild.kill('SIGKILL');
        }, 3000);
        serveChild.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    await sb.cleanup();
  }
});

function writeOpenerStub(dir) {
  const opener = path.join(dir, 'open-stub.mjs');
  fs.writeFileSync(
    opener,
    `#!${process.execPath}\nimport fs from 'node:fs';\nfs.writeFileSync(process.env.OPENER_OUT, process.argv[2] ?? '');\n`,
    { mode: 0o755 },
  );
  return opener;
}

test('keysmith ui --open launches the browser opener with the panel URL', async () => {
  const sb = makeSandbox();
  const stub = await startHealthzStub();
  try {
    fs.writeFileSync(
      path.join(sb.data, 'keysmith.pid'),
      JSON.stringify({ pid: process.pid, port: stub.port, at: new Date().toISOString() }),
      { mode: 0o600 },
    );

    const opener = writeOpenerStub(sb.home);
    const openerOut = path.join(sb.home, 'opened-url.txt');

    const expectedUrl = `http://127.0.0.1:${stub.port}/ui`;
    const res = await runCli(sb.env, ['ui', '--open'], {
      KEYSMITH_OPEN_BIN: opener,
      OPENER_OUT: openerOut,
    });
    assert.equal(res.status, 0, res.all);
    assert.equal(res.stdout.trim(), expectedUrl);

    const opened = await waitFor(() => (fs.existsSync(openerOut) ? fs.readFileSync(openerOut, 'utf8') : null), 8000, 25);
    assert.equal(opened, expectedUrl);

    const openerOutJson = path.join(sb.home, 'opened-url-json.txt');
    const jsonRes = await runCli(sb.env, ['ui', '--open', '--json'], {
      KEYSMITH_OPEN_BIN: opener,
      OPENER_OUT: openerOutJson,
    });
    assert.equal(jsonRes.status, 0, jsonRes.all);
    assert.deepEqual(JSON.parse(jsonRes.stdout), { url: expectedUrl, running: true });
    const openedJson = await waitFor(() => (fs.existsSync(openerOutJson) ? fs.readFileSync(openerOutJson, 'utf8') : null), 8000, 25);
    assert.equal(openedJson, expectedUrl);
  } finally {
    await stub.close();
    await sb.cleanup();
  }
});

test('K2: keysmith ui exits 3 with keysmith start hint when gateway is stopped', async () => {
  const sb = makeSandbox();
  try {
    // Case A: no pidfile, no config port -> defaults to 8787
    const res = await runCli(sb.env, ['ui']);
    assert.equal(res.status, 3, res.all);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /keysmith start/);

    const jsonRes = await runCli(sb.env, ['ui', '--json']);
    assert.equal(jsonRes.status, 3, jsonRes.all);
    assert.equal(jsonRes.stdout.trim(), '{"url":"http://127.0.0.1:8787/ui","running":false}');

    const opener = writeOpenerStub(sb.home);
    const openerOut = path.join(sb.home, 'opened-url.txt');
    const openRes = await runCli(sb.env, ['ui', '--open'], {
      KEYSMITH_OPEN_BIN: opener,
      OPENER_OUT: openerOut,
    });
    assert.equal(openRes.status, 3, openRes.all);
    assert.match(openRes.stderr, /keysmith start/);
    assert.equal(fs.existsSync(openerOut), false, 'opener must not run when gateway is stopped');

    // Case B: stale pidfile with guaranteed dead PID
    const deadPid = await new Promise((resolve) => {
      const c = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
      const pid = c.pid;
      c.on('close', () => resolve(pid));
    });
    fs.writeFileSync(path.join(sb.data, 'keysmith.pid'), JSON.stringify({ pid: deadPid, port: 18787 }), { mode: 0o600 });
    const deadRes = await runCli(sb.env, ['ui']);
    assert.equal(deadRes.status, 3, deadRes.all);
    assert.match(deadRes.stderr, /keysmith start/);

    // Case C: live PID in pidfile, but closed port
    const closedPort = await allocateFreePort();
    fs.writeFileSync(path.join(sb.data, 'keysmith.pid'), JSON.stringify({ pid: process.pid, port: closedPort }), { mode: 0o600 });
    const closedRes = await runCli(sb.env, ['ui']);
    assert.equal(closedRes.status, 3, closedRes.all);
    assert.match(closedRes.stderr, /keysmith start/);

    const closedJsonRes = await runCli(sb.env, ['ui', '--json']);
    assert.equal(closedJsonRes.status, 3, closedJsonRes.all);
    assert.equal(closedJsonRes.stdout.trim(), `{"url":"http://127.0.0.1:${closedPort}/ui","running":false}`);
  } finally {
    await sb.cleanup();
  }
});

test('keysmith ui --help/-h and unexpected positional arguments', async () => {
  const sb = makeSandbox();
  try {
    const h1 = await runCli(sb.env, ['ui', '--help']);
    const h2 = await runCli(sb.env, ['ui', '-h']);
    assert.equal(h1.status, 0, h1.all);
    assert.equal(h2.status, 0, h2.all);
    assert.equal(h1.stdout, h2.stdout);
    assert.match(h1.stdout, /keysmith ui/);

    const bad = await runCli(sb.env, ['ui', 'extra']);
    assert.equal(bad.status, 1, bad.all);
    assert.match(bad.stderr, /usage: keysmith ui/);
  } finally {
    await sb.cleanup();
  }
});

async function startHealthzStubOn(host) {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/healthz' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(req.url === '/healthz' ? JSON.stringify({ ok: true }) : '');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, resolve);
  });
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('keysmith ui uses [::1] when the gateway listens on ::1 (FAB-196)', async (t) => {
  let stub;
  try {
    stub = await startHealthzStubOn('::1');
  } catch {
    t.skip('::1 cannot be bound on this machine');
    return;
  }
  const sb = makeSandbox();
  try {
    fs.writeFileSync(sb.config, JSON.stringify({ host: '::1', port: stub.port }), { mode: 0o600 });
    fs.writeFileSync(
      path.join(sb.data, 'keysmith.pid'),
      JSON.stringify({ pid: process.pid, port: stub.port, at: new Date().toISOString() }),
      { mode: 0o600 },
    );
    const res = await runCli(sb.env, ['ui', '--json']);
    assert.equal(res.status, 0, res.all);
    assert.deepEqual(JSON.parse(res.stdout), { url: `http://[::1]:${stub.port}/ui`, running: true });
  } finally {
    await stub.close();
    await sb.cleanup();
  }
});

test('keysmith ui exits 2 and opens nothing for a non-loopback host (FAB-196)', async () => {
  const sb = makeSandbox();
  const stub = await startHealthzStub();
  try {
    fs.writeFileSync(sb.config, JSON.stringify({ host: '192.168.1.20', port: stub.port }), { mode: 0o600 });
    fs.writeFileSync(
      path.join(sb.data, 'keysmith.pid'),
      JSON.stringify({ pid: process.pid, port: stub.port }),
      { mode: 0o600 },
    );
    const opener = writeOpenerStub(sb.home);
    const openerOut = path.join(sb.home, 'opened-url.txt');
    const res = await runCli(sb.env, ['ui', '--open'], { KEYSMITH_OPEN_BIN: opener, OPENER_OUT: openerOut });
    assert.equal(res.status, 2, res.all);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /loopback/);
    assert.match(res.stderr, /192\.168\.1\.20/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fs.existsSync(openerOut), false);
  } finally {
    await stub.close();
    await sb.cleanup();
  }
});

test('keysmith ui rejects an unknown flag with the usage line (FAB-196)', async () => {
  const sb = makeSandbox();
  try {
    const res = await runCli(sb.env, ['ui', '--opne']);
    assert.equal(res.status, 1, res.all);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr.trim(), 'usage: keysmith ui [--open] [--json]');
  } finally {
    await sb.cleanup();
  }
});

test('keysmith ui --open warns and exits 1 when the launcher fails (FAB-196)', async () => {
  const sb = makeSandbox();
  const stub = await startHealthzStub();
  try {
    fs.writeFileSync(
      path.join(sb.data, 'keysmith.pid'),
      JSON.stringify({ pid: process.pid, port: stub.port }),
      { mode: 0o600 },
    );
    const url = `http://127.0.0.1:${stub.port}/ui`;
    const res = await runCli(sb.env, ['ui', '--open'], { KEYSMITH_OPEN_BIN: '/usr/bin/false' });
    assert.equal(res.status, 1, res.all);
    assert.match(res.stderr, /\/usr\/bin\/false/);
    assert.ok(res.stderr.includes(url), res.stderr);
  } finally {
    await stub.close();
    await sb.cleanup();
  }
});

test('keysmith ui maps a localhost gateway to a localhost URL (FAB-3973)', async () => {
  // Binding localhost is part of what is tested: a machine that cannot do it fails here instead of skipping.
  const stub = await startHealthzStubOn('localhost');
  const sb = makeSandbox('ks-ui-localhost-');
  try {
    fs.writeFileSync(sb.config, JSON.stringify({ host: 'localhost', port: stub.port }), { mode: 0o600 });
    fs.writeFileSync(
      path.join(sb.data, 'keysmith.pid'),
      JSON.stringify({ pid: process.pid, port: stub.port, at: new Date().toISOString() }),
      { mode: 0o600 },
    );
    const res = await runCli(sb.env, ['ui', '--json']);
    assert.equal(res.status, 0, res.all);
    assert.deepEqual(JSON.parse(res.stdout), { url: `http://localhost:${stub.port}/ui`, running: true });
  } finally {
    await stub.close();
    await sb.cleanup();
  }
});

test('keysmith ui --open exits 0 when the launcher is still running after 5 s (FAB-3973)', { timeout: scaleMs(20_000) }, async () => {
  const sb = makeSandbox('ks-ui-slow-open-');
  const stub = await startHealthzStub();
  const sleepMs = scaleMs(8000);
  try {
    fs.writeFileSync(
      path.join(sb.data, 'keysmith.pid'),
      JSON.stringify({ pid: process.pid, port: stub.port }),
      { mode: 0o600 },
    );
    // A launcher that stays alive past the command's 5 s "still running" branch, then
    // exits on its own so the test leaves no process behind.
    const slowLauncher = path.join(sb.home, 'slow-launcher.mjs');
    fs.writeFileSync(
      slowLauncher,
      `#!${process.execPath}\nsetTimeout(() => process.exit(0), ${sleepMs});\n`,
      { mode: 0o755 },
    );

    const started = Date.now();
    const res = await runCli(sb.env, ['ui', '--open'], { KEYSMITH_OPEN_BIN: slowLauncher }, scaleMs(6000));
    const elapsed = Date.now() - started;
    assert.equal(res.status, 0, res.all);
    assert.ok(elapsed >= 4500, `should wait for the 5 s still-running branch, exited after ${elapsed} ms`);
    assert.ok(elapsed < scaleMs(6000), `should not hang waiting for the launcher, exited after ${elapsed} ms`);
  } finally {
    await stub.close();
    await sb.cleanup();
  }
});
