import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { Gateway } from '../src/gateway.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const KEY = 'ks_test_000000000000000000000000';

function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function makeSandbox(t, { withKeysmithData = true, xdgDataHome = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-ws-data-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const config = path.join(root, 'config', 'config.json');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    config,
    JSON.stringify({ host: '127.0.0.1', port: 0, auth: { enabled: true, keys: [KEY] }, adapters: {}, aliases: {} }, null, 2),
    { mode: 0o600 },
  );
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config };
  for (const k of ['KEYSMITH_DATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  if (withKeysmithData) env.KEYSMITH_DATA = dataDir;
  if (xdgDataHome) env.XDG_DATA_HOME = xdgDataHome;
  const run = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 60_000 });
    return { ...r, all: `${r.stdout}${r.stderr}` };
  };
  const read = () => JSON.parse(fs.readFileSync(config, 'utf8'));
  const write = (c) => fs.writeFileSync(config, JSON.stringify(c, null, 2), { mode: 0o600 });
  return { root, home, dataDir, config, env, run, read, write };
}

test('with KEYSMITH_DATA and HOME in temp folder, add writes workspaces under $KEYSMITH_DATA and in-process Gateway writes only inside temp folder', async (t) => {
  const { root, dataDir, read, run } = makeSandbox(t, { withKeysmithData: true });
  const binDir = path.join(root, 'bins');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });

  const kiroBin = path.join(binDir, 'kiro-cli');
  fs.writeFileSync(kiroBin, '#!/usr/bin/env node\nprocess.exit(0);\n', { mode: 0o755 });

  const ocBin = path.join(binDir, 'opencode');
  fs.writeFileSync(
    ocBin,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) { process.stdout.write('1.19.5\\n'); process.exit(0); }
process.stdout.write('opencode/deepseek-v4.1-flash-free\\n');
`,
    { mode: 0o755 },
  );

  for (const args of [
    ['add', 'kiro', '--bin', kiroBin],
    ['add', 'opencode', '--bin', ocBin],
    ['add', 'opencode', '--as', 'oc', '--bin', ocBin],
    ['add', 'kilo'],
    ['add', 'custom', '--as', 'mycli', '--bin', 'mycli'],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 0, `${args.join(' ')} failed: ${r.all}`);
  }

  const cfg = read();
  const expected = [
    ['kiro', 'kiro'],
    ['opencode', 'opencode'],
    ['oc', 'opencode'],
    ['kilo', 'kilo'],
    ['mycli', 'mycli'],
  ];
  for (const [adapterId, wsName] of expected) {
    const cwd = cfg.adapters[adapterId]?.cwd;
    assert.ok(typeof cwd === 'string' && path.isAbsolute(cwd), `${adapterId}: expected absolute cwd, got ${cwd}`);
    assert.equal(cwd, path.resolve(dataDir, 'workspaces', wsName));
    assert.ok(isInside(root, cwd), `${adapterId}: cwd ${cwd} escaped temp root ${root}`);
  }

  // Build Gateway IN the test process (where process.env.HOME is the real home) and verify
  // _ensureCwd() + checkAdapters() write workspaceFiles inside $KEYSMITH_DATA/workspaces/... only.
  const gw = new Gateway(cfg, { log: () => {} });
  const kiroAdapter = gw.adapters.get('kiro');
  const ocAdapter = gw.adapters.get('oc');
  assert.equal(kiroAdapter._ownsCwd, true);
  assert.equal(ocAdapter._ownsCwd, true);

  kiroAdapter._ensureCwd();
  await gw.checkAdapters();

  const kiroAgentFile = path.join(dataDir, 'workspaces', 'kiro', '.kiro', 'agents', 'keysmith-text.json');
  const ocConfigFile = path.join(dataDir, 'workspaces', 'opencode', 'opencode.json');
  const ocAgentFile = path.join(dataDir, 'workspaces', 'opencode', '.opencode', 'agent', 'keysmith-text.md');
  for (const f of [kiroAgentFile, ocConfigFile, ocAgentFile]) {
    assert.ok(isInside(root, f), `expected ${f} inside ${root}`);
    assert.equal(fs.existsSync(f), true, `expected ${f} to be written under KEYSMITH_DATA`);
  }
});

test('with XDG_DATA_HOME set (and KEYSMITH_DATA unset), add writes workspaces under $XDG_DATA_HOME/keysmith/workspaces', (t) => {
  const xdg = path.join(os.tmpdir(), `keysmith-xdg-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  t.after(() => fs.promises.rm(xdg, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const { root, run, read } = makeSandbox(t, { withKeysmithData: false, xdgDataHome: xdg });

  for (const args of [
    ['add', 'kiro', '--bin', '/usr/local/bin/kiro-cli'],
    ['add', 'opencode', '--bin', '/usr/local/bin/opencode'],
    ['add', 'custom', '--as', 'mycli', '--bin', 'mycli'],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 0, `${args.join(' ')} failed: ${r.all}`);
  }

  const cfg = read();
  for (const [adapterId, wsName] of [
    ['kiro', 'kiro'],
    ['opencode', 'opencode'],
    ['mycli', 'mycli'],
  ]) {
    const cwd = cfg.adapters[adapterId]?.cwd;
    assert.ok(path.isAbsolute(cwd), `${adapterId}: expected absolute cwd, got ${cwd}`);
    assert.equal(cwd, path.resolve(xdg, 'keysmith', 'workspaces', wsName));
    assert.ok(!isInside(root, cwd) || isInside(xdg, cwd));
  }
});

test('without KEYSMITH_DATA or XDG_DATA_HOME, add writes the byte-identical default cwd string', (t) => {
  const { run, read } = makeSandbox(t, { withKeysmithData: false, xdgDataHome: null });

  for (const args of [
    ['add', 'kiro', '--bin', '/usr/local/bin/kiro-cli'],
    ['add', 'opencode', '--bin', '/usr/local/bin/opencode'],
    ['add', 'kilo'],
    ['add', 'custom', '--as', 'mycli', '--bin', 'mycli'],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 0, `${args.join(' ')} failed: ${r.all}`);
  }

  const cfg = read();
  assert.equal(cfg.adapters.kiro.cwd, '~/.local/share/keysmith/workspaces/kiro');
  assert.equal(cfg.adapters.opencode.cwd, '~/.local/share/keysmith/workspaces/opencode');
  assert.equal(cfg.adapters.kilo.cwd, '~/.local/share/keysmith/workspaces/kilo');
  assert.equal(cfg.adapters.mycli.cwd, '~/.local/share/keysmith/workspaces/mycli');
});

test('set and upgrade stay consistent under KEYSMITH_DATA, and existing configs keep their explicit cwd', (t) => {
  const { root, config, run, read, write } = makeSandbox(t, { withKeysmithData: true });

  let r = run('add', 'claude', '--bin', '/usr/local/bin/claude');
  assert.equal(r.status, 0, r.all);

  r = run('set', 'claude');
  assert.equal(r.status, 0, r.all);
  assert.match(r.stdout, /^ {2}= cwd\b/m);
  assert.doesNotMatch(r.stdout, /^ {2}≠ cwd\b/m);

  r = run('upgrade', 'claude');
  assert.equal(r.status, 0, r.all);
  assert.match(r.stdout, /^claude ← "claude": up to date \(yours kept: bin\)$/m);

  // Explicit legacy/custom cwd in an existing config is preserved on load and on upgrade --apply.
  const customWs = path.join(root, 'custom-ws');
  for (const explicitCwd of ['~/.local/share/keysmith/workspaces/claude', customWs]) {
    const c = read();
    c.adapters.claude.cwd = explicitCwd;
    c.adapters.claude.provenance = 'older provenance';
    write(c);

    const loaded = loadConfig({ file: config, mint: false });
    assert.equal(loaded.adapters.claude.cwd, explicitCwd, 'loadConfig must not rewrite explicit cwd');

    r = run('upgrade', 'claude', '--apply');
    assert.equal(r.status, 0, r.all);
    assert.equal(read().adapters.claude.cwd, explicitCwd, 'upgrade --apply without --take cwd must preserve explicit cwd');
  }
});
