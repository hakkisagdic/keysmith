/**
 * Isolated, optional loopback LiteLLM upstream profile (`litellm`):
 *   - Profile shape & non-goals (explicit-only, loopbackOnly, apiKeyRefOnly, relays; no 9router/omniroute)
 *   - K1: `keysmith source enable litellm`, `keysmith adapters`, `keysmith alias`
 *   - K2: non-loopback `baseUrl` and literal `apiKey` rejected at `keysmith set`, `keysmith add`, and load time
 *   - K3: end-to-end `keysmith chat litellm/ollama/<model> "merhaba"` and `keysmith usage --tail`
 *   - Docs & example config checks
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Gateway, checkLocalOnlyLeg } from '../src/gateway.js';
import { HTTP_PROFILES, SOURCE_FACTS, getProfile } from '../src/profiles.js';
import { HANG_GUARD_MS } from './run-cli.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');

/** Stub `/usr/bin/security` recognizing services listed in `KS_KNOWN` (and printing `-w` if `KS_SECRET`). */
function stubSecurity(home) {
  const f = path.join(home, 'security-stub.sh');
  fs.writeFileSync(
    f,
    [
      '#!/bin/sh',
      'want_pw=0',
      'svc=""',
      'prev=""',
      'for a in "$@"; do',
      '  if [ "$a" = "-w" ]; then want_pw=1; fi',
      '  if [ "$prev" = "-s" ]; then svc="$a"; fi',
      '  prev="$a"',
      'done',
      'case " $KS_KNOWN " in',
      '  *" $svc "*)',
      '    if [ "$want_pw" = "1" ] && [ -n "$KS_SECRET" ]; then printf "%s\\n" "$KS_SECRET"; fi',
      '    exit 0',
      '    ;;',
      'esac',
      'exit 44',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  return f;
}

function setup(t, { known = 'keysmith-litellm-master custom-svc', secret = '' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-litellm-'));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const dir = path.join(home, 'cfg');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const data = path.join(home, 'data');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const config = path.join(dir, 'config.json');
  const base = {
    host: '127.0.0.1',
    port: 8787,
    auth: { enabled: false, keys: [] },
    adapters: {
      keep: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:19001/v1', apiKey: false },
    },
    aliases: {
      fast: ['keep/m'],
    },
  };
  fs.writeFileSync(config, JSON.stringify(base, null, 2) + '\n', { mode: 0o600 });
  const env = {
    ...process.env,
    HOME: home,
    KEYSMITH_CONFIG: config,
    KEYSMITH_DATA: data,
    KEYSMITH_SECURITY_BIN: stubSecurity(home),
    KS_KNOWN: known,
    ...(secret ? { KS_SECRET: secret } : {}),
  };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  const run = (...a) => {
    const r = spawnSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8', timeout: HANG_GUARD_MS });
    return { ...r, all: `${r.stdout}${r.stderr}` };
  };
  const runAsync = (...a) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, [CLI, ...a], { env });
      let stdout = '';
      let stderr = '';
      p.stdout.on('data', (d) => { stdout += d; });
      p.stderr.on('data', (d) => { stderr += d; });
      p.on('close', (status) => resolve({ status, stdout, stderr, all: `${stdout}${stderr}` }));
    });
  const cfg = () => JSON.parse(fs.readFileSync(config, 'utf8'));
  const catFile = path.join(dir, 'catalogue.json');
  return { home, dir, data, config, env, run, runAsync, cfg, catFile };
}

test('profile shape & non-goals: litellm is explicitOnly, loopbackOnly, apiKeyRefOnly, relays; no 9router/omniroute', () => {
  const p = getProfile('litellm');
  assert.ok(p, 'litellm profile exists');
  assert.equal(p.kind, 'http');
  assert.equal(p.wire, 'openai');
  assert.equal(p.baseUrl, 'http://127.0.0.1:4000/v1');
  assert.equal(p.explicitOnly, true);
  assert.equal(p.loopbackOnly, true);
  assert.equal(p.apiKeyRefOnly, true);
  assert.equal(p.relays, true);
  assert.deepEqual(p.health, { path: '/models', method: 'GET' });
  assert.equal(p.costBasis, undefined);
  assert.match(
    p.apiKey,
    /^\{exec:\/usr\/bin\/security find-generic-password -s keysmith-litellm-master -a keysmith -w\}$/,
  );

  assert.equal(getProfile('9router'), null);
  assert.equal(getProfile('omniroute'), null);
  assert.equal(Object.hasOwn(SOURCE_FACTS, '9router'), false);
  assert.equal(Object.hasOwn(SOURCE_FACTS, 'omniroute'), false);

  const localChk = checkLocalOnlyLeg(
    {
      adapters: {
        litellm: { ...structuredClone(HTTP_PROFILES.litellm), apiKey: '{file:/tmp/fake-litellm-key}' },
      },
    },
    'litellm/ollama/llama3.2',
  );
  assert.equal(localChk.ok, false);
});

test('K1: source enable litellm writes Keychain ref, explicitOnly, loopbackOnly, apiKeyRefOnly; adapters lists explicit-only; aliases stay untouched', (t) => {
  const s = setup(t);
  const r = s.run('source', 'enable', 'litellm');
  assert.equal(r.status, 0, r.all);

  const c = s.cfg();
  const a = c.adapters.litellm;
  assert.ok(a, 'adapters.litellm was written');
  assert.equal(a.kind, 'http');
  assert.equal(a.wire, 'openai');
  assert.equal(a.baseUrl, 'http://127.0.0.1:4000/v1');
  assert.equal(a.apiKey, '{exec:/usr/bin/security find-generic-password -s keysmith-litellm-master -a keysmith -w}');
  assert.equal(a.explicitOnly, true);
  assert.equal(a.loopbackOnly, true);
  assert.equal(a.apiKeyRefOnly, true);
  assert.deepEqual(c.aliases, { fast: ['keep/m'] });
  assert.equal(fs.existsSync(s.catFile), false, 'no catalogue.json created');
  assert.equal(c.discovery, undefined, 'discovery.enabled is not turned on');

  const ad = s.run('adapters');
  assert.equal(ad.status, 0, ad.all);
  assert.match(ad.stdout, /litellm[\s\S]*explicit-only/);

  const al = s.run('alias');
  assert.equal(al.status, 0, al.all);
  assert.match(al.stdout, /fast/);
  assert.doesNotMatch(al.stdout, /litellm/);

  const badAlias = s.run('alias', 'fast', 'litellm/ollama/llama3.2');
  assert.notEqual(badAlias.status, 0);
  assert.match(badAlias.stderr, /explicit-only/i);
  assert.deepEqual(s.cfg().aliases, { fast: ['keep/m'] });

  // Custom Keychain service via --key-ref and --as
  const r2 = s.run('source', 'enable', 'litellm', '--key-ref', 'custom-svc', '--as', 'litellm2');
  assert.equal(r2.status, 0, r2.all);
  assert.equal(
    s.cfg().adapters.litellm2.apiKey,
    '{exec:/usr/bin/security find-generic-password -s custom-svc -a keysmith -w}',
  );

  // --key-file writes {file:...} and never leaks secret value
  const keyFile = path.join(s.home, 'litellm-master.key');
  const masterSecret = 'sk-litellm-FAKE-EXAMPLE-file-secret-0123456789abcdef';
  fs.writeFileSync(keyFile, masterSecret + '\n', { mode: 0o600 });
  const r3 = s.run('source', 'enable', 'litellm', '--key-file', keyFile, '--as', 'litellm3');
  assert.equal(r3.status, 0, r3.all);
  assert.equal(s.cfg().adapters.litellm3.apiKey, `{file:${keyFile}}`);
  assert.equal(fs.readFileSync(s.config, 'utf8').includes(masterSecret), false);
  assert.equal(r3.all.includes(masterSecret), false);

  // Disable removes adapters.litellm cleanly without touching aliases or other adapters
  const off = s.run('source', 'disable', 'litellm');
  assert.equal(off.status, 0, off.all);
  assert.equal(s.cfg().adapters.litellm, undefined);
  assert.ok(s.cfg().adapters.keep);
  assert.deepEqual(s.cfg().aliases, { fast: ['keep/m'] });
});

test('K1: missing Keychain item for litellm fails and leaves config.json byte-identical', (t) => {
  const s = setup(t, { known: 'other-svc' });
  const before = sha(s.config);
  const r = s.run('source', 'enable', 'litellm');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no Keychain item/);
  assert.equal(sha(s.config), before);
  assert.deepEqual(fs.readdirSync(s.dir), ['config.json']);
});

test('K2: non-loopback baseUrl and literal apiKey are rejected in set, add, and Gateway load', (t) => {
  const s = setup(t);
  assert.equal(s.run('source', 'enable', 'litellm').status, 0);

  const keyFile = path.join(s.home, 'litellm-master.key');
  fs.writeFileSync(keyFile, 'sk-litellm-FAKE-EXAMPLE-master-0123456789\n', { mode: 0o600 });

  for (const badUrl of [
    'http://10.0.0.5:4000/v1',
    'https://api.openai.com/v1',
    'http://0.0.0.0:4000/v1',
    'http://127.0.0.1.evil.test:4000/v1',
    'http://user:pass@127.0.0.1:4000/v1',
  ]) {
    const before = sha(s.config);
    const r = s.run('set', 'litellm', 'baseUrl', badUrl);
    assert.notEqual(r.status, 0, `expected rejection for ${badUrl}`);
    assert.match(r.stderr, /loopback/i);
    assert.equal(sha(s.config), before, `config.json unchanged for ${badUrl}`);
  }

  for (const goodUrl of [
    'http://127.0.0.1:4123/v1',
    'http://localhost:4000/v1',
    'http://[::1]:4000/v1',
  ]) {
    const r = s.run('set', 'litellm', 'baseUrl', goodUrl);
    assert.equal(r.status, 0, `expected ${goodUrl} accepted: ${r.all}`);
  }

  // keysmith add litellm --base-url http://10.0.0.5:4000/v1 rejected
  {
    const before = sha(s.config);
    const r = s.run('add', 'litellm', '--as', 'litellm_bad_url', '--base-url', 'http://10.0.0.5:4000/v1');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /loopback/i);
    assert.equal(sha(s.config), before);
  }

  // Literal apiKey / key rejected in set and add
  const literalSecret = 'sk-litellm-FAKE-EXAMPLE-literal-secret-0123456789';
  for (const args of [
    ['set', 'litellm', 'apiKey', literalSecret],
    ['set', 'litellm', 'key', literalSecret],
    ['add', 'litellm', '--as', 'litellm_bad_key', '--key', literalSecret],
  ]) {
    const before = sha(s.config);
    const r = s.run(...args);
    assert.notEqual(r.status, 0, `expected rejection for ${args.join(' ')}`);
    assert.match(r.stderr, /reference/i);
    assert.equal(sha(s.config), before);
  }

  // Valid {file:...} reference is accepted by keysmith set
  {
    const r = s.run('set', 'litellm', 'apiKey', `{file:${keyFile}}`);
    assert.equal(r.status, 0, r.all);
    assert.equal(s.cfg().adapters.litellm.apiKey, `{file:${keyFile}}`);
  }

  // Load-time enforcement in Gateway even when loopbackOnly / apiKeyRefOnly are omitted from raw config
  {
    const gw = new Gateway(
      {
        adapters: {
          litellm: {
            kind: 'http',
            wire: 'openai',
            baseUrl: 'http://10.0.0.5:4000/v1',
            apiKey: `{file:${keyFile}}`,
          },
        },
      },
      { log: () => {} },
    );
    assert.equal(gw.adapters.has('litellm'), false);
    assert.match(gw.loadErrors.litellm || '', /loopback/i);
  }

  {
    const gw = new Gateway(
      {
        adapters: {
          litellm: {
            kind: 'http',
            wire: 'openai',
            baseUrl: 'http://127.0.0.1:4000/v1',
            apiKey: literalSecret,
          },
        },
      },
      { log: () => {} },
    );
    assert.equal(gw.adapters.has('litellm'), false);
    assert.match(gw.loadErrors.litellm || '', /reference/i);
  }
});

test('K3: end-to-end keysmith chat litellm/ollama/<model> "merhaba" and keysmith usage --tail', async (t) => {
  const s = setup(t);
  const masterSecret = 'sk-litellm-FAKE-EXAMPLE-e2e-secret-9876543210abcdef';
  const keyFile = path.join(s.home, 'litellm-master.key');
  fs.writeFileSync(keyFile, masterSecret + '\n', { mode: 0o600 });

  const requests = [];
  const stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url === '/v1/models') {
        return res.end(JSON.stringify({ data: [{ id: 'ollama/llama3.2' }] }));
      }
      res.end(
        JSON.stringify({
          id: 'chatcmpl-litellm-1',
          object: 'chat.completion',
          model: body.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'merhaba yaniti' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
        }),
      );
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  t.after(() => stub.close());
  const port = stub.address().port;

  assert.equal(s.run('source', 'enable', 'litellm', '--key-file', keyFile).status, 0);
  assert.equal(s.run('set', 'litellm', 'baseUrl', `http://127.0.0.1:${port}/v1`).status, 0);

  const chatRes = await s.runAsync('chat', 'litellm/ollama/llama3.2', 'merhaba');
  assert.equal(chatRes.status, 0, chatRes.all);
  assert.match(chatRes.stdout, /merhaba yaniti/);
  assert.match(chatRes.stdout, /litellm\/ollama\/llama3\.2/);
  assert.equal(chatRes.all.includes(masterSecret), false);

  const chatReq = requests.find((x) => x.url === '/v1/chat/completions');
  assert.ok(chatReq, 'stub received POST /v1/chat/completions');
  assert.equal(chatReq.auth, `Bearer ${masterSecret}`);
  assert.equal(chatReq.body.model, 'ollama/llama3.2');

  const usageTail = s.run('usage', '--tail', '5');
  assert.equal(usageTail.status, 0, usageTail.all);
  assert.match(usageTail.stdout, /litellm\/ollama\/llama3\.2/);

  const usageJson = s.run('usage', '--tail', '5', '--format', 'json');
  assert.equal(usageJson.status, 0, usageJson.all);
  const parsed = JSON.parse(usageJson.stdout);
  const last = parsed.entries.at(-1);
  assert.equal(last.adapter, 'litellm');
  assert.equal(last.model, 'litellm/ollama/llama3.2');
  assert.equal(last.usage.input, 11);
  assert.equal(last.usage.output, 4);

  // Explicit-only enforcement inside Gateway: alias naming litellm leg is skipped
  const cfg = s.cfg();
  cfg.aliases.trial = ['litellm/ollama/llama3.2'];
  const gw = new Gateway(cfg, { log: () => {} });
  const beforeCount = requests.length;
  await assert.rejects(async () => gw.collect({ model: 'trial', messages: [{ role: 'user', content: 'hi' }] }));
  assert.equal(requests.length, beforeCount, 'alias skipped explicit-only litellm without calling stub');
});

test('docs/upstream-litellm.md and examples/litellm-config.yaml exist and enforce isolation rules', () => {
  const yamlPath = path.join(ROOT, 'examples', 'litellm-config.yaml');
  const docPath = path.join(ROOT, 'docs', 'upstream-litellm.md');
  assert.equal(fs.existsSync(yamlPath), true, 'examples/litellm-config.yaml exists');
  assert.equal(fs.existsSync(docPath), true, 'docs/upstream-litellm.md exists');

  const yaml = fs.readFileSync(yamlPath, 'utf8');
  assert.match(yaml, /telemetry:\s*false/);
  assert.match(yaml, /callbacks:\s*\[\s*\]/);
  assert.match(yaml, /master_key:\s*os\.environ\/LITELLM_MASTER_KEY/);
  assert.match(yaml, /ollama/);
  assert.doesNotMatch(yaml, /^\s*database_url:/m);
  assert.doesNotMatch(yaml, /\bsk-[A-Za-z0-9_-]{8,}/);

  const doc = fs.readFileSync(docPath, 'utf8');
  assert.match(doc, /\buv\b/);
  assert.match(doc, /--generate-hashes/);
  assert.match(doc, /--require-hashes/);
  assert.match(doc, /127\.0\.0\.1/);
  assert.match(doc, /LITELLM_MASTER_KEY/);
  assert.match(doc, /Keychain/i);
  assert.match(doc, /telemetry:\s*false/);
  assert.match(doc, /LITELLM_TELEMETRY_DISABLED/);
  assert.match(doc, /litellm\.pid/);
  assert.match(doc, /lsof -nP -iTCP:4000 -sTCP:LISTEN/);
  assert.match(doc, /launchd/i);
  assert.doesNotMatch(doc, /\bpkill\b|\bkillall\b/);
});
