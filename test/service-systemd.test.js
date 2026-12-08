/**
 * Linux systemd user unit generation, install/uninstall flows with an injectable systemctl runner,
 * platform guardrails, and CLI `--dry-run` output. No real `systemctl` is invoked.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  gatewayUnit,
  tunnelUnit,
  systemdUserDir,
  systemdUnits,
  systemdPid,
  installService,
  uninstallService,
  handoverPid,
  stablePath,
} from '../src/service.js';

const KEY = 'ks_test_000000000000000000000000';
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function linuxPreload(platform = 'linux') {
  return `data:text/javascript,Object.defineProperty(process,'platform',{value:${JSON.stringify(platform)}});`;
}

function makeTempRoot(t, prefix = 'keysmith-systemd-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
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

test('systemdUserDir uses $XDG_CONFIG_HOME when set and falls back to ~/.config/systemd/user', () => {
  assert.equal(systemdUserDir({ XDG_CONFIG_HOME: '/tmp/custom-xdg' }), '/tmp/custom-xdg/systemd/user');
  assert.equal(systemdUserDir({ XDG_CONFIG_HOME: '   ' }), path.join(os.homedir(), '.config', 'systemd', 'user'));
  assert.equal(systemdUserDir({}), path.join(os.homedir(), '.config', 'systemd', 'user'));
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

test('gatewayUnit escapes quotes and backslashes in spaced ExecStart arguments', () => {
  const gw = gatewayUnit({
    nodeBin: '/usr/bin/node',
    entry: '/tmp/dir with "quotes" and \\slash/100%cli.js',
    port: 8787,
  });
  assert.ok(
    gw.includes('ExecStart=/usr/bin/node "/tmp/dir with \\"quotes\\" and \\\\slash/100%%cli.js" serve --port 8787\n'),
    gw
  );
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
      tunnelConfig: '/home/u/.cloudflared/keysmith.yml',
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

test('installService on linux reports daemon-reload and per-unit enable failures cleanly', async (t) => {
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
      tunnelConfig: '/home/u/.cloudflared/keysmith.yml',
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
      tunnelConfig: '/home/u/.cloudflared/keysmith.yml',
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
});

test('uninstallService on linux disables --now and removes unit files, and handles absent units', async (t) => {
  const root = makeTempRoot(t);
  const xdg = path.join(root, 'xdg');
  await installService(
    {
      nodeBin: '/usr/bin/node',
      entry: '/app/src/cli.js',
      port: 8787,
      cloudflared: '/usr/bin/cloudflared',
      tunnelName: 'keysmith',
      tunnelConfig: '/home/u/.cloudflared/keysmith.yml',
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
});

test('installService and uninstallService reject unsupported platforms clearly', async () => {
  await assert.rejects(
    installService({ nodeBin: '/usr/bin/node', entry: '/app/src/cli.js', port: 8787 }, { platform: 'win32' }),
    /service install supports macOS and Linux/
  );
  assert.throws(
    () => uninstallService({ platform: 'win32' }),
    /service install supports macOS and Linux/
  );
});

test('systemdPid parses MainPID and handoverPid respects servicePid', () => {
  assert.equal(systemdPid('keysmith-gateway.service', () => '4210\n'), 4210);
  assert.equal(systemdPid('keysmith-gateway.service', () => '0\n'), null);
  assert.equal(systemdPid('keysmith-gateway.service', () => ''), null);
  assert.equal(
    systemdPid('keysmith-gateway.service', () => {
      throw new Error('dbus error');
    }),
    null
  );

  const live = new Set([100, 200]);
  const alive = (pid) => live.has(pid);
  assert.equal(handoverPid({ pid: 100, port: 8787 }, { servicePid: 200, alive }), 100);
  assert.equal(handoverPid({ pid: 200, port: 8787 }, { servicePid: 200, alive }), null);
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
  const r = spawnSync(process.execPath, ['--import', linuxPreload('linux'), CLI, 'install-service', '--dry-run'], {
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`${path.join(xdg, 'systemd', 'user', 'keysmith-gateway.service').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\n\\[Unit\\]`));
  assert.match(r.stdout, /\[Service\]/);
  assert.ok(r.stdout.includes(`ExecStart=${stablePath(process.execPath)}`), r.stdout);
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
      tunnel: { name: 'keysmith', configFile: tunnelConfig, hostname: 'gw.example.com' },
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
  const r = spawnSync(process.execPath, ['--import', linuxPreload('linux'), CLI, 'install-service', '--dry-run'], {
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /keysmith-gateway\.service:/);
  assert.match(r.stdout, /keysmith-tunnel\.service:/);
  assert.ok(r.stdout.includes(`ExecStart=${fakeCloudflared} tunnel --no-autoupdate --config ${tunnelConfig} run keysmith`), r.stdout);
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
    const r = spawnSync(process.execPath, ['--import', linuxPreload('win32'), CLI, ...args], {
      env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /service install supports macOS and Linux/);
  }
});
