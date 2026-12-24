import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCli } from './run-cli.js';

function createSandbox(t, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-doctor-parallel-'));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'data');
  const configFile = path.join(root, 'config', 'config.json');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(configFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2), { mode: 0o600 });

  const env = {
    ...process.env,
    HOME: home,
    KEYSMITH_CONFIG: configFile,
    KEYSMITH_DATA: dataDir,
  };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE', 'KEYSMITH_TEST_TIMEOUT_MS']) {
    delete env[k];
  }
  return { root, home, dataDir, configFile, env };
}

async function startStubServer(t, handler) {
  const timers = new Set();
  const state = {
    inFlight: 0,
    maxInFlight: 0,
    hits: new Map(),
    completedOrder: [],
  };

  const server = http.createServer((req, res) => {
    req.resume();
    const urlPath = (req.url || '/').split('?')[0];
    const adapterId = urlPath.split('/').filter(Boolean)[0] || '';
    state.hits.set(adapterId, (state.hits.get(adapterId) || 0) + 1);
    state.inFlight += 1;
    if (state.inFlight > state.maxInFlight) state.maxInFlight = state.inFlight;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      state.inFlight -= 1;
    };
    res.on('finish', release);
    res.on('close', release);

    const schedule = (ms, fn) => {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
      return id;
    };

    handler({ req, res, adapterId, urlPath, state, schedule, release });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const id of timers) clearTimeout(id);
    timers.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const { port } = server.address();
  return { rootUrl: `http://127.0.0.1:${port}`, state };
}

test('doctor probes HTTP adapters concurrently and preserves config declaration order', async (t) => {
  const delays = {
    alpha: 280,
    beta: 210,
    gamma: 150,
  };

  const { rootUrl, state } = await startStubServer(t, ({ res, adapterId, state: s, schedule }) => {
    const delay = delays[adapterId] ?? 150;
    schedule(delay, () => {
      if (res.writableEnded || res.destroyed) return;
      s.completedOrder.push(adapterId);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });
  });

  const httpEntry = (id) => ({
    kind: 'http',
    wire: 'openai',
    baseUrl: `${rootUrl}/${id}/v1`,
    apiKey: false,
    models: ['m'],
  });

  const { env } = createSandbox(t, {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: false, keys: [] },
    adapters: {
      alpha: httpEntry('alpha'),
      beta: httpEntry('beta'),
      gamma: httpEntry('gamma'),
    },
    aliases: {},
  });

  const res = await runCli(['doctor'], { env });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(state.maxInFlight >= 2, `expected concurrent probes (maxInFlight >= 2), got ${state.maxInFlight}`);

  for (const id of ['alpha', 'beta', 'gamma']) {
    assert.equal(state.hits.get(id), 1, `expected 1 health request for ${id}`);
  }

  const lines = res.stdout.split('\n');
  const findRow = (id) => lines.findIndex((l) => new RegExp(`^\\s*✓\\s+${id}\\s+ok\\b`).test(l));
  const idxAlpha = findRow('alpha');
  const idxBeta = findRow('beta');
  const idxGamma = findRow('gamma');

  assert.notEqual(idxAlpha, -1, `missing ok row for alpha:\n${res.stdout}`);
  assert.notEqual(idxBeta, -1, `missing ok row for beta:\n${res.stdout}`);
  assert.notEqual(idxGamma, -1, `missing ok row for gamma:\n${res.stdout}`);
  assert.ok(idxAlpha < idxBeta && idxBeta < idxGamma, `expected alpha < beta < gamma order, got ${idxAlpha}, ${idxBeta}, ${idxGamma}:\n${res.stdout}`);
});

test('doctor handles mixed adapters concurrently without dropping, reordering, or masking failures', async (t) => {
  const { rootUrl, state } = await startStubServer(t, ({ req, res, adapterId, schedule }) => {
    if (adapterId === 'first-slow') {
      schedule(200, () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
      });
      return;
    }
    if (adapterId === 'fail-503') {
      schedule(160, () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unavailable' }));
      });
      return;
    }
    if (adapterId === 'hang-timeout') {
      // Never respond; wait for client abort/close.
      return;
    }
    if (adapterId === 'empty-drop') {
      schedule(160, () => {
        if (!req.socket.destroyed) req.socket.destroy();
      });
      return;
    }
    if (adapterId === 'last-ok') {
      schedule(180, () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [] }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const sandbox = createSandbox(t, {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: false, keys: [] },
    adapters: {},
    aliases: {},
  });

  const binDir = path.join(sandbox.root, 'bins');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });

  const ocStub = path.join(binDir, 'opencode');
  fs.writeFileSync(
    ocStub,
    `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  process.stdout.write('1.0.0\\n');
  process.exit(0);
}
process.stdout.write('oc-warn/m1\\n');
`,
    { mode: 0o755 },
  );

  const failStub = path.join(binDir, 'fail-stub');
  fs.writeFileSync(
    failStub,
    `#!/usr/bin/env node
process.stderr.write('model probe exploded\\n');
process.exit(1);
`,
    { mode: 0o755 },
  );

  const emptyStub = path.join(binDir, 'empty-stub');
  fs.writeFileSync(
    emptyStub,
    `#!/usr/bin/env node
process.exit(0);
`,
    { mode: 0o755 },
  );

  const httpEntry = (id, extra = {}) => ({
    kind: 'http',
    wire: 'openai',
    baseUrl: `${rootUrl}/${id}/v1`,
    apiKey: false,
    models: ['m'],
    ...extra,
  });

  const cfg = {
    host: '127.0.0.1',
    port: 0,
    auth: { enabled: false, keys: [] },
    adapters: {
      'first-slow': httpEntry('first-slow'),
      'bad-load': { kind: 'http', wire: 'openai', baseUrl: '', apiKey: false, models: ['m'] },
      'off-one': httpEntry('off-one', { disabled: true }),
      'fail-503': httpEntry('fail-503'),
      'hang-timeout': httpEntry('hang-timeout'),
      'empty-drop': httpEntry('empty-drop'),
      'dec-one': { kind: 'decision', baseUrl: 'http://127.0.0.1:9', models: ['m'] },
      'cli-missing': { kind: 'cli', bin: 'nonexistent-keysmith-doctor-bin-xyz', parser: 'raw' },
      'oc-warn': {
        kind: 'cli',
        bin: ocStub,
        parser: 'opencode-ndjson',
        cwd: path.join(sandbox.dataDir, 'workspaces', 'oc-warn'),
        workspaceFiles: { 'opencode.json': '{}' },
        verifiedVersion: '9.9.9',
        modelsFrom: { args: ['models'] },
      },
      'cli-fail': { kind: 'cli', bin: failStub, parser: 'raw', modelsFrom: { args: ['models'] } },
      'cli-empty': { kind: 'cli', bin: emptyStub, parser: 'raw', modelsFrom: { args: ['models'] } },
      'last-ok': httpEntry('last-ok'),
    },
    aliases: {},
  };
  fs.writeFileSync(sandbox.configFile, JSON.stringify(cfg, null, 2), { mode: 0o600 });

  const res = await runCli(['doctor', '--timeout', '700'], { env: sandbox.env });
  assert.equal(res.status, 0, res.stderr);
  assert.ok(state.maxInFlight >= 2, `expected concurrent probes (maxInFlight >= 2), got ${state.maxInFlight}`);

  assert.equal(state.hits.get('off-one') || 0, 0, 'disabled adapter must not be probed');
  assert.equal(state.hits.get('dec-one') || 0, 0, 'decision adapter must not be probed');

  const lines = res.stdout.split('\n');
  const expectedRows = [
    { name: 'first-slow ok', re: /^\s*✓\s+first-slow\s+ok\b/ },
    { name: 'bad-load load error', re: /^\s*✗\s+bad-load\s+load error\b/ },
    { name: 'off-one disabled', re: /^\s*·\s+off-one\s+disabled\b/ },
    { name: 'fail-503 http_error', re: /^\s*✗\s+fail-503\s+http_error\b.*HTTP 503\b/ },
    { name: 'hang-timeout timeout', re: /^\s*✗\s+hang-timeout\s+timeout\b/ },
    { name: 'empty-drop unreachable', re: /^\s*✗\s+empty-drop\s+unreachable\b/ },
    { name: 'dec-one ok', re: /^\s*✓\s+dec-one\s+ok\b.*decision pass-through\b/ },
    { name: 'cli-missing binary missing', re: /^\s*✗\s+cli-missing\s+binary missing\b/ },
    { name: 'oc-warn ok', re: /^\s*✓\s+oc-warn\s+ok\b/ },
    { name: 'oc-warn workspace warning', re: /^\s*!\s+oc-warn\s+workspace warning\b/ },
    { name: 'oc-warn version warning', re: /^\s*!\s+oc-warn\s+version warning\b/ },
    { name: 'cli-fail model list failed', re: /^\s*✗\s+cli-fail\s+model list failed\b/ },
    { name: 'cli-empty no models', re: /^\s*✗\s+cli-empty\s+no models\b/ },
    { name: 'last-ok ok', re: /^\s*✓\s+last-ok\s+ok\b/ },
  ];

  const matchedIndices = [];
  for (const row of expectedRows) {
    const idx = lines.findIndex((l) => row.re.test(l));
    assert.notEqual(idx, -1, `missing expected row "${row.name}" in doctor output:\n${res.stdout}`);
    matchedIndices.push({ name: row.name, idx });
  }

  for (let i = 1; i < matchedIndices.length; i += 1) {
    const prev = matchedIndices[i - 1];
    const curr = matchedIndices[i];
    assert.ok(prev.idx < curr.idx, `expected "${prev.name}" (line ${prev.idx}) before "${curr.name}" (line ${curr.idx}):\n${res.stdout}`);
  }

  for (const id of ['bad-load', 'off-one', 'fail-503', 'hang-timeout', 'empty-drop', 'cli-missing', 'cli-fail', 'cli-empty']) {
    const badOk = lines.some((l) => new RegExp(`^\\s*✓\\s+${id}\\s+ok\\b`).test(l));
    assert.equal(badOk, false, `adapter ${id} must not be reported as ok:\n${res.stdout}`);
  }
});
