/**
 * Linux systemd user unit generation, input validation, install/uninstall flows with an injectable
 * systemctl runner, platform guardrails, PID query error handling, and CLI checks.
 * No real `systemctl` is invoked and no file is written under the real ~/.config/systemd.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gatewayUnit,
  tunnelUnit,
  systemdUserDir,
  systemdUnits,
  querySystemdPid,
  systemdPid,
  assertSupportedPlatform,
  installService,
  uninstallService,
  handoverPid,
  stablePath,
} from '../src/service.js';

const KEY = 'ks_FAKE_' + crypto.randomBytes(8).toString('hex');
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function platformPreload(platform = 'linux') {
  return `data:text/javascript,Object.defineProperty(process,'platform',{value:${JSON.stringify(platform)}});`;
}

function makeTempRoot(t, prefix = 'keysmith-systemd-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  return root;
}

function fakePathLayout(t) {
  const root = makeTempRoot(t, 'keysmith-systemd-paths-');
  const file = (p) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/bin/sh\n', { mode: 0o755 });
  };
  const link = (target, at) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at);
  };
  const fnm = path.join(root, 'fnm');
  const v1 = path.join(fnm, 'node-versions', 'v1', 'installation');
  file(path.join(v1, 'bin', 'node'));
  file(path.join(v1, 'lib', 'node_modules', 'cloudflared', 'lib', 'cloudflared.js'));
  link('../lib/node_modules/cloudflared/lib/cloudflared.js', path.join(v1, 'bin', 'cloudflared'));
  link(v1, path.join(fnm, 'aliases', 'default'));
  const shell1 = path.join(root, 'state', 'fnm_multishells', '100_1');
  link(v1, shell1);

  const brew = path.join(root, 'brew');
  file(path.join(brew, 'Cellar', 'node', '26.1', 'bin', 'node'));
  link('../Cellar/node/26.1', path.join(brew, 'opt', 'node'));
  return { root, fnm, shell1, brew };
}

test('systemdUserDir uses absolute clean $XDG_CONFIG_HOME and falls back to ~/.config/systemd/user', () => {
  const fallback = path.join(os.homedir(), '.config', 'systemd', 'user');
  assert.equal(systemdUserDir({ XDG_CONFIG_HOME: '/home/user/custom-xdg' }), '/home/user/custom-xdg/systemd/user');
  assert.equal(systemdUserDir({ XDG_CONFIG_HOME: '   ' }), fallback);
  assert.equal(systemdUserDir({}), fallback);
  assert.equal(systemdUserDir({ XDG_CONFIG_HOME: 'relative/xdg' }), fallback);
  assert.equal(systemdUserDir({ XDG_CONFIG_HOME: '/home/user/xdg\ninjected' }), fallback);
});

test('gatewayUnit and tunnelUnit emit valid systemd user units with stable paths and quoting', (t) => {
  const { fnm, shell1, brew } = fakePathLayout(t);
  const before = { PATH: process.env.PATH, FNM_DIR: process.env.FNM_DIR };
  t.after(() => {
    process.env.PATH = before.PATH;
    if (before.FNM_DIR === undefined) delete process.env.FNM_DIR;
    else process.env.FNM_DIR = before.FNM_DIR;
  });
  process.env.FNM_DIR = fnm;
  process.env.PATH = path.join(shell1, 'bin');

  const gw = gatewayUnit({
    nodeBin: path.join(brew, 'Cellar', 'node', '26.1', 'bin', 'node'),
    entry: '/opt/my app/src/cli.js',
    port: 8787,
  });
  const tn = tunnelUnit({
    cloudflared: path.join(shell1, 'bin', 'cloudflared'),
    name: 'my tunnel',
    configFile: '/etc/my dir/100%keysmith.yml',
  });

  const alias = path.join(fnm, 'aliases', 'default');
  for (const u of [gw, tn]) {
    assert.match(u, /^\[Unit\]\n/);
    assert.match(u, /\n\[Service\]\n/);
    assert.match(u, /\nType=simple\n/);
    assert.match(u, /\nRestart=on-failure\n/);
    assert.match(u, /\nRestartSec=10\n/);
    assert.match(u, /\nUMask=0077\n/);
    assert.match(u, /\n\[Install\]\nWantedBy=default\.target\n$/);
    assert.ok(u.includes(`Environment="PATH=${path.join(alias, 'bin')}:`), 'PATH resolved via stablePath');
    assert.doesNotMatch(u, /fnm_multishells|\/Cellar\//);
  }

  assert.ok(
    gw.includes(`ExecStart=${path.join(brew, 'opt', 'node', 'bin', 'node')} "/opt/my app/src/cli.js" serve --port 8787\n`),
    gw
  );
  assert.ok(gw.includes('WorkingDirectory=/opt/my app/src\n'), 'WorkingDirectory must not be quoted');

  assert.ok(
    tn.includes(
      `ExecStart=${path.join(alias, 'lib', 'node_modules', 'cloudflared', 'lib', 'cloudflared.js')} tunnel --no-autoupdate --config "/etc/my dir/100%%keysmith.yml" run "my tunnel"\n`
    ),
    tn
  );
  assert.ok(tn.includes('WorkingDirectory=/etc/my dir\n'), 'WorkingDirectory must not be quoted');
  assert.ok(tn.includes(`After=network-online.target ${systemdUnits.gateway}\n`), tn);
});

test('gatewayUnit and tunnelUnit escape quotes, backslashes, semicolons, percent signs and keep Turkish characters', () => {
  const gw = gatewayUnit({
    nodeBin: '/usr/bin/node',
    entry: '/home/user/dir with "quotes" and \\slash/100%cli;v1.js',
    port: 8787,
  });
  assert.ok(
    gw.includes('ExecStart=/usr/bin/node "/home/user/dir with \\"quotes\\" and \\\\slash/100%%cli;v1.js" serve --port 8787\n'),
    gw
  );

  const trEntry = '/home/user/çğıİöşü/src/cli.js';
  const trGw = gatewayUnit({ nodeBin: '/usr/bin/node', entry: trEntry, port: 8787 });
  assert.ok(trGw.includes(`ExecStart=/usr/bin/node ${trEntry} serve --port 8787\n`), trGw);
  assert.ok(trGw.includes('WorkingDirectory=/home/user/çğıİöşü/src\n'), trGw);

  const tn = tunnelUnit({
    cloudflared: '/usr/bin/cloudflared',
    name: 'tünel;isim',
    configFile: '/home/user/çğıİöşü/keysmith.yml',
  });
  assert.ok(
    tn.includes('ExecStart=/usr/bin/cloudflared tunnel --no-autoupdate --config /home/user/çğıİöşü/keysmith.yml run "tünel;isim"\n'),
    tn
  );
});

test('gatewayUnit and tunnelUnit reject control chars, relative paths, invalid ports, and strip dirty PATH entries', (t) => {
  const beforePath = process.env.PATH;
  t.after(() => {
    process.env.PATH = beforePath;
  });

  // Control characters
  assert.throws(() => gatewayUnit({ nodeBin: '/usr/bin/node\nExecStart=/bin/sh', entry: '/app/cli.js', port: 8787 }), /control character/);
  assert.throws(() => gatewayUnit({ nodeBin: '/usr/bin/node', entry: '/app/cli\r.js', port: 8787 }), /control character/);
  assert.throws(() => gatewayUnit({ nodeBin: '/usr/bin/node', entry: '/app/cli\0.js', port: 8787 }), /control character/);
  assert.throws(() => tunnelUnit({ cloudflared: '/usr/bin/cloudflared', name: 'bad\nname', configFile: '/etc/k.yml' }), /control character/);
  assert.throws(() => tunnelUnit({ cloudflared: '/usr/bin/cloudflared', name: 'ok', configFile: '/etc/k\n.yml' }), /control character/);
  assert.throws(() => gatewayUnit({ nodeBin: '/usr/bin/node', entry: '/app/cli.js', port: '8787\n' }), /control character/);

  // Relative paths
  assert.throws(() => gatewayUnit({ nodeBin: 'node', entry: '/app/cli.js', port: 8787 }), /absolute path/);
  assert.throws(() => gatewayUnit({ nodeBin: '/usr/bin/node', entry: 'src/cli.js', port: 8787 }), /absolute path/);
  assert.throws(() => tunnelUnit({ cloudflared: 'cloudflared', name: 'ok', configFile: '/etc/k.yml' }), /absolute path/);
  assert.throws(() => tunnelUnit({ cloudflared: '/usr/bin/cloudflared', name: 'ok', configFile: 'k.yml' }), /absolute path/);

  // Invalid ports
  for (const badPort of [0, -1, 70000, 'abc', '8787.5', '']) {
    assert.throws(() => gatewayUnit({ nodeBin: '/usr/bin/node', entry: '/app/cli.js', port: badPort }), /invalid systemd unit value for port/);
  }

  // Dirty PATH entry containing newline is dropped
  process.env.PATH = '/home/user/bin:/home/user/bad\nline:/usr/bin';
  const gw = gatewayUnit({ nodeBin: '/usr/bin/node', entry: '/app/cli.js', port: 8787 });
  const envLine = gw.split('\n').find((l) => l.startsWith('Environment="PATH='));
  assert.ok(envLine, 'Environment PATH line present');
  assert.ok(envLine.includes('/home/user/bin:'), envLine);
  assert.doesNotMatch(envLine, /bad|line/);
});

test('installService on linux writes gateway unit only (0644) and runs daemon-reload then enable --now', async (t) => {
  const root = makeTempRoot(t);
  const xdg = path.join(root, 'xdg');
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return '';
  };

  const res = await installService(
    { nodeBin: '/usr/bin/node', entry: '/app/src/cli.js', port: 8787 },
    { platform: 'linux', run, env: { XDG_CONFIG_HOME: xdg } }
  );

  const gwFile = path.join(xdg, 'systemd', 'user', 'keysmith-gateway.service');
  assert.deepEqual(res, { files: [gwFile], tunnel: false, failed: [] });
  assert.equal(fs.statSync(gwFile).mode & 0o777, 0o644);
  assert.match(fs.readFileSync(gwFile, 'utf8'), /ExecStart=\/usr\/bin\/node \/app\/src\/cli\.js serve --port 8787/);
  assert.deepEqual(calls, [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', '--now', 'keysmith-gateway.service'],
  ]);
});

test('installService on linux writes gateway + tunnel units (0644) and records exact systemctl calls', async (t) => {
  const root = makeTempRoot(t);
  const xdg = path.join(root, 'xdg');
  const calls = [];
  const run = (args) => {
    calls.push(args);
    return '';
  };

  const res = await installService(
    {
      nodeBin: '/usr/bin/node',
      entry: '/app/src/cli.js',
      port: 8787,
      cloudflared: '/usr/bin/cloudflared',
      tunnelName: 'keysmith',
      tunnelConfig: '/home/user/.cloudflared/keysmith.yml',
    },
    { platform: 'linux', run, env: { XDG_CONFIG_HOME: xdg } }
  );

  const gwFile = path.join(xdg, 'systemd', 'user', 'keysmith-gateway.service');
  const tnFile = path.join(xdg, 'systemd', 'user', 'keysmith-tunnel.service');
  assert.deepEqual(res, { files: [gwFile, tnFile], tunnel: true, failed: [] });
  assert.equal(fs.statSync(gwFile).mode & 0o777, 0o644);
  assert.equal(fs.statSync(tnFile).mode & 0o777, 0o644);
  assert.deepEqual(calls, [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', '--now', 'keysmith-gateway.service'],
    ['--user', 'enable', '--now', 'keysmith-tunnel.service'],
  ]);
});

test('installService on linux is idempotent and restores mode 0644 over an existing 0600 unit file', async (t) => {
  const root = makeTempRoot(t);
  const xdg = path.join(root, 'xdg');
  const dir = path.join(xdg, 'systemd', 'user');
  const gwFile = path.join(dir, 'keysmith-gateway.service');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(gwFile, '[Unit]\nDescription=old\n', { mode: 0o600 });
  fs.chmodSync(gwFile, 0o600);
  assert.equal(fs.statSync(gwFile).mode & 0o777, 0o600);

  const calls = [];
  const res = await installService(
    { nodeBin: '/usr/bin/node', entry: '/app/src/cli.js', port: 9001 },
    { platform: 'linux', run: (args) => { calls.push(args); return ''; }, env: { XDG_CONFIG_HOME: xdg } }
  );

  assert.deepEqual(res, { files: [gwFile], tunnel: false, failed: [] });
  assert.equal(fs.statSync(gwFile).mode & 0o777, 0o644);
  const body = fs.readFileSync(gwFile, 'utf8');
  assert.doesNotMatch(body, /Description=old/);
  assert.match(body, /--port 9001/);
  assert.deepEqual(calls, [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', '--now', 'keysmith-gateway.service'],
  ]);
});

test('installService on linux reports daemon-reload, per-unit enable, and timeout failures cleanly', async (t) => {
  const root = makeTempRoot(t);
  const xdg1 = path.join(root, 'xdg1');
  const calls1 = [];
  const res1 = await installService(
    {
      nodeBin: '/usr/bin/node',
      entry: '/app/src/cli.js',
      port: 8787,
      cloudflared: '/usr/bin/cloudflared',
      tunnelName: 'keysmith',
      tunnelConfig: '/home/user/.cloudflared/keysmith.yml',
    },
    {
      platform: 'linux',
      env: { XDG_CONFIG_HOME: xdg1 },
      run: (args) => {
        calls1.push(args);
        throw Object.assign(new Error('Command failed'), { stderr: 'Failed to connect to bus\n' });
      },
    }
  );
  assert.equal(res1.files.length, 2);
  assert.equal(res1.failed.length, 2);
  assert.match(res1.failed[0].error, /daemon-reload failed/);
  assert.deepEqual(calls1, [['--user', 'daemon-reload']]);

  const xdg2 = path.join(root, 'xdg2');
  const calls2 = [];
  const res2 = await installService(
    {
      nodeBin: '/usr/bin/node',
      entry: '/app/src/cli.js',
      port: 8787,
      cloudflared: '/usr/bin/cloudflared',
      tunnelName: 'keysmith',
      tunnelConfig: '/home/user/.cloudflared/keysmith.yml',
    },
    {
      platform: 'linux',
      env: { XDG_CONFIG_HOME: xdg2 },
      run: (args) => {
        calls2.push(args);
        if (args.includes('keysmith-gateway.service')) {
          throw Object.assign(new Error('Command failed'), { stderr: 'Unit failed to start\n' });
        }
        return '';
      },
    }
  );
  assert.equal(res2.failed.length, 1);
  assert.equal(res2.failed[0].label, 'keysmith-gateway.service');
  assert.match(res2.failed[0].error, /systemctl --user enable --now keysmith-gateway\.service/);
  assert.deepEqual(calls2, [
    ['--user', 'daemon-reload'],
    ['--user', 'enable', '--now', 'keysmith-gateway.service'],
    ['--user', 'enable', '--now', 'keysmith-tunnel.service'],
  ]);

  const xdg3 = path.join(root, 'xdg3');
  const res3 = await installService(
    { nodeBin: '/usr/bin/node', entry: '/app/src/cli.js', port: 8787 },
    {
      platform: 'linux',
      env: { XDG_CONFIG_HOME: xdg3 },
      run: (args) => {
        if (args.includes('enable')) {
          throw Object.assign(new Error('spawnSync systemctl ETIMEDOUT'), { code: 'ETIMEDOUT' });
        }
        return '';
      },
    }
  );
  assert.equal(res3.failed.length, 1);
  assert.equal(res3.failed[0].label, 'keysmith-gateway.service');
  assert.match(res3.failed[0].error, /ETIMEDOUT/);
});

test('uninstallService on linux disables --now and removes unit files, handles absent units, and rethrows non-ENOENT', async (t) => {
  const root = makeTempRoot(t);
  const xdg = path.join(root, 'xdg');
  await installService(
    {
      nodeBin: '/usr/bin/node',
      entry: '/app/src/cli.js',
      port: 8787,
      cloudflared: '/usr/bin/cloudflared',
      tunnelName: 'keysmith',
      tunnelConfig: '/home/user/.cloudflared/keysmith.yml',
    },
    { platform: 'linux', run: () => '', env: { XDG_CONFIG_HOME: xdg } }
  );

  const calls = [];
  const removed = uninstallService({
    platform: 'linux',
    env: { XDG_CONFIG_HOME: xdg },
    run: (args) => {
      calls.push(args);
      return '';
    },
  });
  const dir = path.join(xdg, 'systemd', 'user');
  assert.deepEqual(removed, [path.join(dir, 'keysmith-gateway.service'), path.join(dir, 'keysmith-tunnel.service')]);
  assert.deepEqual(calls, [
    ['--user', 'disable', '--now', 'keysmith-gateway.service'],
    ['--user', 'disable', '--now', 'keysmith-tunnel.service'],
  ]);
  assert.equal(fs.existsSync(path.join(dir, 'keysmith-gateway.service')), false);
  assert.equal(fs.existsSync(path.join(dir, 'keysmith-tunnel.service')), false);

  const emptyRemoved = uninstallService({
    platform: 'linux',
    env: { XDG_CONFIG_HOME: xdg },
    run: () => {
      throw new Error('Unit not loaded');
    },
  });
  assert.deepEqual(emptyRemoved, []);

  // Replace unit path with a directory so unlinkSync fails with a non-ENOENT error (EISDIR/EPERM).
  fs.mkdirSync(path.join(dir, 'keysmith-gateway.service'), { recursive: true });
  assert.throws(() => uninstallService({ platform: 'linux', env: { XDG_CONFIG_HOME: xdg }, run: () => '' }), (e) => e?.code !== 'ENOENT');
});

test('assertSupportedPlatform, installService, and uninstallService reject unsupported platforms clearly', async () => {
  for (const p of ['win32', 'freebsd', '', 'Linux']) {
    assert.throws(() => assertSupportedPlatform(p), /service install supports macOS and Linux/);
    await assert.rejects(
      installService({ nodeBin: '/usr/bin/node', entry: '/app/src/cli.js', port: 8787 }, { platform: p }),
      /service install supports macOS and Linux/
    );
    assert.throws(() => uninstallService({ platform: p }), /service install supports macOS and Linux/);
  }
});

test('querySystemdPid separates running, inactive, and unknown; handoverPid respects servicePid and launchdPid', () => {
  assert.deepEqual(querySystemdPid('keysmith-gateway.service', () => '4210\n'), { ok: true, pid: 4210 });
  assert.deepEqual(querySystemdPid('keysmith-gateway.service', () => '0\n'), { ok: true, pid: null });
  assert.deepEqual(querySystemdPid('keysmith-gateway.service', () => ''), { ok: false, pid: null });
  assert.deepEqual(querySystemdPid('keysmith-gateway.service', () => null), { ok: false, pid: null });
  assert.deepEqual(querySystemdPid('keysmith-gateway.service', () => '1e3\n'), { ok: false, pid: null });
  assert.deepEqual(querySystemdPid('keysmith-gateway.service', () => 'abc\n'), { ok: false, pid: null });
  assert.deepEqual(
    querySystemdPid('keysmith-gateway.service', () => {
      throw new Error('dbus error');
    }),
    { ok: false, pid: null }
  );
  assert.deepEqual(
    querySystemdPid('keysmith-gateway.service', () => {
      throw Object.assign(new Error('spawnSync systemctl ETIMEDOUT'), { code: 'ETIMEDOUT' });
    }),
    { ok: false, pid: null }
  );

  assert.equal(systemdPid('keysmith-gateway.service', () => '4210\n'), 4210);
  assert.equal(systemdPid('keysmith-gateway.service', () => '0\n'), null);
  assert.equal(systemdPid('keysmith-gateway.service', () => ''), null);

  const live = new Set([100, 200]);
  const alive = (pid) => live.has(pid);
  assert.equal(handoverPid({ pid: 100, port: 8787 }, { servicePid: 200, alive }), 100);
  assert.equal(handoverPid({ pid: 200, port: 8787 }, { servicePid: 200, alive }), null);
  assert.equal(handoverPid({ pid: 100, port: 8787 }, { launchdPid: 200, alive }), 100);
  assert.equal(handoverPid({ pid: 200, port: 8787 }, { launchdPid: 200, alive }), null);
});

test('CLI install-service --dry-run on linux prints gateway unit + commands and writes nothing', (t) => {
  const home = makeTempRoot(t, 'keysmith-linux-dryrun-');
  const xdg = path.join(home, 'xdg');
  const config = path.join(home, 'config.json');
  fs.writeFileSync(
    config,
    JSON.stringify({ host: '127.0.0.1', port: 8799, auth: { enabled: true, keys: [KEY] }, adapters: {}, aliases: {} }),
    { mode: 0o600 }
  );
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: xdg, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data') };
  const r = spawnSync(process.execPath, ['--import', platformPreload('linux'), CLI, 'install-service', '--dry-run'], {
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    r.stdout,
    new RegExp(`${path.join(xdg, 'systemd', 'user', 'keysmith-gateway.service').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\n\\[Unit\\]`)
  );
  assert.match(r.stdout, /\[Service\]/);
  const expectedNode = stablePath(process.execPath, {
    fnmDir: env.FNM_DIR || path.join(home, '.local', 'share', 'fnm'),
  });
  assert.ok(r.stdout.includes(`ExecStart=${expectedNode}`), r.stdout);
  assert.ok(r.stdout.includes(`${CLI} serve --port 8799`), r.stdout);
  assert.match(r.stdout, /systemctl --user daemon-reload/);
  assert.match(r.stdout, /systemctl --user enable --now keysmith-gateway\.service/);
  assert.doesNotMatch(r.stdout, /keysmith-tunnel\.service/);
  assert.equal(fs.existsSync(path.join(xdg, 'systemd')), false);
});

test('CLI install-service --dry-run on linux prints tunnel unit too when named tunnel is configured', (t) => {
  const home = makeTempRoot(t, 'keysmith-linux-tunnel-dryrun-');
  const xdg = path.join(home, 'xdg');
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeCloudflared = path.join(binDir, 'cloudflared');
  fs.writeFileSync(fakeCloudflared, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const tunnelConfig = path.join(home, 'keysmith.yml');
  fs.writeFileSync(tunnelConfig, 'tunnel: keysmith\n', { mode: 0o600 });

  const config = path.join(home, 'config.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      host: '127.0.0.1',
      port: 8799,
      auth: { enabled: true, keys: [KEY] },
      adapters: {},
      aliases: {},
      tunnel: { name: 'keysmith', configFile: tunnelConfig, hostname: 'gw.example.invalid' },
    }),
    { mode: 0o600 }
  );

  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: xdg,
    PATH: `${binDir}:${process.env.PATH}`,
    KEYSMITH_CONFIG: config,
    KEYSMITH_DATA: path.join(home, 'data'),
  };
  const r = spawnSync(process.execPath, ['--import', platformPreload('linux'), CLI, 'install-service', '--dry-run'], {
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /keysmith-gateway\.service:/);
  assert.match(r.stdout, /keysmith-tunnel\.service:/);
  assert.ok(
    r.stdout.includes(`ExecStart=${fakeCloudflared} tunnel --no-autoupdate --config ${tunnelConfig} run keysmith`),
    r.stdout
  );
  assert.match(r.stdout, /systemctl --user enable --now keysmith-gateway\.service/);
  assert.match(r.stdout, /systemctl --user enable --now keysmith-tunnel\.service/);
  assert.equal(fs.existsSync(path.join(xdg, 'systemd')), false);
});

test('CLI install-service --dry-run and uninstall-service fail clearly on unsupported platforms', (t) => {
  const home = makeTempRoot(t, 'keysmith-win32-service-');
  const config = path.join(home, 'config.json');
  fs.writeFileSync(
    config,
    JSON.stringify({ host: '127.0.0.1', port: 8799, auth: { enabled: true, keys: [KEY] }, adapters: {}, aliases: {} }),
    { mode: 0o600 }
  );
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data') };

  for (const args of [
    ['install-service', '--dry-run'],
    ['uninstall-service'],
  ]) {
    const r = spawnSync(process.execPath, ['--import', platformPreload('win32'), CLI, ...args], {
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /service install supports macOS and Linux/);
  }
});

test('CLI status on linux suggests keysmith stop && keysmith start for a foreground gateway with stale config', (t) => {
  const home = makeTempRoot(t, 'keysmith-linux-status-');
  const data = path.join(home, 'data');
  fs.mkdirSync(data, { recursive: true });
  const config = path.join(home, 'config.json');
  fs.writeFileSync(
    config,
    JSON.stringify({ host: '127.0.0.1', port: 8799, auth: { enabled: true, keys: [KEY] }, adapters: {}, aliases: {} }),
    { mode: 0o600 }
  );
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
  t.after(() => {
    try {
      child.kill('SIGTERM');
    } catch {}
  });
  const startedAt = new Date(Date.now() - 60_000).toISOString();
  fs.writeFileSync(path.join(data, 'keysmith.pid'), JSON.stringify({ pid: child.pid, port: 8799, at: startedAt, config }));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(config, future, future);

  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: data };
  const r = spawnSync(process.execPath, ['--import', platformPreload('linux'), CLI, 'status'], {
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`pid ${child.pid} \\(port 8799\\): keysmith stop && keysmith start`));
  assert.doesNotMatch(r.stdout, /launchctl kickstart/);
});
