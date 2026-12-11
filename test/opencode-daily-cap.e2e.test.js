/**
 * FAB-4781 acceptance 2 against the real client: a key at its daily cap answers 429 with no
 * `retry-after`, and opencode 1.19.5 stops on its own with the daily-cap text instead of waiting
 * until midnight. Opt in with KEYSMITH_OPENCODE_E2E=1 (needs opencode on PATH); skipped otherwise,
 * so the normal gate stays fast. The gateway is a real keysmith on 127.0.0.1, the key is a
 * perDay 0 test key in a temp config, and opencode runs the landing kit's own call inside a
 * git-initialised temp cwd (HOME and PWD are left alone, as the kit leaves them; the XDG dirs,
 * cwd and config are the only temp state).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { Gateway } from '../src/gateway.js';
import { createServer } from '../src/server.js';
import { UsageLog } from '../src/usage.js';

function onPath(bin) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

const OPENCODE = onPath('opencode');
const SKIP =
  process.env.KEYSMITH_OPENCODE_E2E !== '1'
    ? 'set KEYSMITH_OPENCODE_E2E=1 to run the real opencode check'
    : OPENCODE
      ? false
      : 'opencode is not on PATH';

// Marked FAKE on purpose: the key only ever exists in this temp config; opencode reads it from a file.
const KEY = 'ks_FAKE-EXAMPLE-' + crypto.randomBytes(12).toString('base64url');
const BOUND_MS = 180_000;

// The landing kit's opencode environment: no inherited OPENCODE_* leaks in, and no network work
// around the model call (autoupdate, models fetch, LSP download, plugins, external skills).
const OPENCODE_KEEP = new Set([
  'OPENCODE_CONFIG',
  'OPENCODE_DISABLE_PROJECT_CONFIG',
  'OPENCODE_DISABLE_CLAUDE_CODE',
  'OPENCODE_DISABLE_EXTERNAL_SKILLS',
  'OPENCODE_DISABLE_MODELS_FETCH',
  'OPENCODE_DISABLE_AUTOUPDATE',
  'OPENCODE_DISABLE_LSP_DOWNLOAD',
  'OPENCODE_DISABLE_DEFAULT_PLUGINS',
]);

function run(cmd, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    const hardStop = setTimeout(() => child.kill('SIGKILL'), timeoutMs + 5_000);
    const done = (code, signal) => {
      clearTimeout(timer);
      clearTimeout(hardStop);
      resolve({ code, signal, timedOut, stdout, stderr });
    };
    child.on('close', done);
    child.on('error', (e) => done(-1, null, e.message));
  });
}

test(
  'real opencode ends within 3 minutes with the daily-cap text on a capped key (no retry-after)',
  { skip: SKIP, timeout: BOUND_MS + 60_000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-opencode-e2e-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const xdg = Object.fromEntries(
      ['config', 'data', 'cache', 'state'].map((name) => {
        const dir = path.join(root, `xdg-${name}`);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        return [name, dir];
      }),
    );
    // The landing kit runs opencode inside a git worktree; opencode looks for one from cwd.
    const cwd = path.join(root, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync('git', ['init', '--quiet'], { cwd, stdio: 'ignore' });

    // An upstream that is never asked: at perDay 0 the refusal happens before any leg is chosen.
    const upstream = http.createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'should not be reached' }, finish_reason: 'stop' }] }));
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => upstream.close(r)));

    // 18:00 local: the wait to midnight is hours, past the 300 s fast-refusal limit.
    const now = () => new Date(2026, 11, 11, 18, 0, 0).getTime();
    const cfg = {
      auth: { enabled: true, keys: [{ key: KEY, label: 'e2e', perDay: 0 }] },
      limits: { fastRefusalSeconds: 300 },
      adapters: {
        up: { kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${upstream.address().port}/up/v1`, apiKey: false, models: ['m'] },
      },
      aliases: {},
    };
    const usage = new UsageLog(path.join(xdg.data, 'usage.jsonl'), { now });
    const server = createServer(new Gateway(cfg), cfg, { usage, log: () => {}, now });
    // Every opencode attempt lands here: keep its wall-clock arrival for the failure message.
    const requestAt = [];
    server.on('request', () => requestAt.push(Date.now()));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => server.close(r)));
    const base = `http://127.0.0.1:${server.address().port}`;

    // The answer the test depends on: 429, daily-cap body, no retry-after.
    const probe = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'up/m', messages: [{ role: 'user', content: 'hi' }] }),
    });
    assert.equal(probe.status, 429);
    assert.equal(probe.headers.get('retry-after'), null, 'hours to midnight: no retry-after');
    assert.match(await probe.text(), /daily cap/);

    const keyFile = path.join(root, 'opencode-key');
    fs.writeFileSync(keyFile, KEY, { mode: 0o600 });
    const configFile = path.join(root, 'opencode.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        autoupdate: false,
        share: 'disabled',
        provider: {
          keysmith: {
            npm: '@ai-sdk/openai-compatible',
            name: 'keysmith e2e',
            options: { baseURL: `${base}/v1`, apiKey: `{file:${keyFile}}` },
            models: { m: { name: 'up/m', limit: { context: 131072, output: 16384 } } },
          },
        },
        model: 'keysmith/m',
        small_model: 'keysmith/m',
      }) + '\n',
    );

    // HOME and PWD stay the process's own (the kit does not isolate them); the XDG dirs and the
    // config are the only temp state. No CI=1 either: the kit does not set it.
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: xdg.config,
      XDG_DATA_HOME: xdg.data,
      XDG_CACHE_HOME: xdg.cache,
      XDG_STATE_HOME: xdg.state,
      OPENCODE_CONFIG: configFile,
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_EXTERNAL_SKILLS: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_LSP_DOWNLOAD: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    };
    for (const k of Object.keys(env)) {
      if (k.startsWith('OPENCODE_') && !OPENCODE_KEEP.has(k)) delete env[k];
    }

    requestAt.length = 0;
    const started = Date.now();
    const out = await run(OPENCODE, ['run', '--pure', '--format', 'json', '-m', 'keysmith/m', 'hi'], {
      cwd,
      env,
      timeoutMs: BOUND_MS,
    });
    const elapsed = Date.now() - started;
    const combined = out.stdout + out.stderr;
    const times = requestAt.map((t) => `${((t - started) / 1000).toFixed(1)}s`).join(', ') || 'none';
    const detail = `requests at [${times}] over ${(elapsed / 1000).toFixed(1)}s; opencode tail: ${combined.slice(-1500)}`;
    t.diagnostic(`opencode rc=${out.code} signal=${out.signal || 'none'} ${requestAt.length} requests at [${times}] in ${(elapsed / 1000).toFixed(1)}s`);

    assert.equal(out.timedOut, false, `opencode was still running after ${BOUND_MS} ms — ${detail}`);
    assert.notEqual(out.code, 0, `opencode should fail, not answer the request: ${detail}`);
    assert.match(combined, /daily cap/i, `the daily-cap text reached opencode's output: ${detail}`);
    assert.ok(elapsed < BOUND_MS, `opencode ended in ${elapsed} ms, under ${BOUND_MS / 1000} s — ${detail}`);
    assert.ok(!combined.includes(KEY), 'opencode output never carries the key');
  },
);
