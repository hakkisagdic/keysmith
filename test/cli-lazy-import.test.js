/**
 * FAB-2047: src/cli.js keeps only minimal top-level imports (node:* builtins and a few light modules)
 * and dynamically imports command-specific modules on demand.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function makeSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-lazy-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const cfgPath = path.join(dir, 'config.json');
  const dataDir = path.join(dir, 'data');
  const homeDir = path.join(dir, 'home');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        host: '127.0.0.1',
        port: 8787,
        auth: { enabled: true, keys: ['ks_test_000000000000000000000000'] },
        adapters: {
          ollama: {
            kind: 'http',
            wire: 'openai',
            baseUrl: 'http://127.0.0.1:11434/v1',
            apiKey: null,
            models: ['llama3'],
          },
        },
        aliases: { fast: ['ollama/llama3'] },
        virtualModels: {},
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const env = { ...process.env, HOME: homeDir, KEYSMITH_CONFIG: cfgPath, KEYSMITH_DATA: dataDir };
  delete env.XDG_CONFIG_HOME;
  delete env.XDG_DATA_HOME;
  delete env.KEYSMITH_VERBOSE;
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 60_000 });
  return { run };
}

// The modules src/cli.js may load at start-up: each imports only node:* builtins and this list.
const LIGHT_MODULES = ['./redact.js', './paths.js', './util.js', './feature-use.js'];

function staticImports(file) {
  const src = fs.readFileSync(file, 'utf8');
  return [...src.matchAll(/^import\s+[\s\S]*?\s+from\s+['"]([^'"]+)['"];/gm)].map((m) => m[1]);
}

test('src/cli.js top-level static imports are limited to node:* and the light modules', () => {
  const specifiers = staticImports(CLI);
  assert.ok(specifiers.length > 0, 'expected static imports in src/cli.js');
  const disallowed = specifiers.filter((s) => !s.startsWith('node:') && !LIGHT_MODULES.includes(s));
  assert.deepEqual(disallowed, [], `disallowed top-level static imports: ${disallowed.join(', ')}`);
});

test('the light modules stay light: they import only node:* and each other', () => {
  for (const mod of LIGHT_MODULES) {
    const file = fileURLToPath(new URL(path.posix.join('../src', mod), import.meta.url));
    const disallowed = staticImports(file).filter((s) => !s.startsWith('node:') && !LIGHT_MODULES.includes(s));
    assert.deepEqual(disallowed, [], `${mod} imports ${disallowed.join(', ')}`);
  }
});

test('--help, --version, and status --help exit 0 in an isolated sandbox', (t) => {
  const { run } = makeSandbox(t);
  const help = run('--help');
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^keysmith /);
  assert.equal(help.stderr, '');

  const ver = run('--version');
  assert.equal(ver.status, 0, ver.stderr);
  assert.equal(ver.stdout.trim(), PKG.version);

  const subHelp = run('status', '--help');
  assert.equal(subHelp.status, 0, subHelp.stderr);
  assert.match(subHelp.stdout, /^usage:/);
});

test('status, key list, adapters, and alias run cleanly against a seeded config', (t) => {
  const { run } = makeSandbox(t);

  const st = run('status');
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /process\s*:\s*not running/);
  assert.match(st.stdout, /adapters:\s*ollama/);

  const kl = run('key', 'list');
  assert.equal(kl.status, 0, kl.stderr);
  assert.match(kl.stdout, /fp:[0-9a-f]{8}/);

  const ad = run('adapters');
  assert.equal(ad.status, 0, ad.stderr);
  assert.match(ad.stdout, /ollama/);
  assert.match(ad.stdout, /profiles:/);

  const al = run('alias');
  assert.equal(al.status, 0, al.stderr);
  assert.match(al.stdout, /fast\s+ollama\/llama3/);
});
