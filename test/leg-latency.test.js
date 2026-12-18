import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { newApiKey } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { parseKeys } from '../src/keys.js';
import { LegLatency } from '../src/leg-latency.js';
import { createServer } from '../src/server.js';
import { LlmError } from '../src/util.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = promisify(execFile);
const messages = [{ role: 'user', content: 'hello' }];

function adapter(id, complete) {
  return { id, kind: 'http', complete, models: async () => [{ id: 'm' }] };
}

test('each attempt gets its own sample, and only the last 100 completed attempts of a leg count', async () => {
  let time = 0;
  let duration = 10_000;
  const build = () => new Gateway({
    aliases: { route: ['first/m', 'second/m', 'idle/m'] },
    adapters: {
      first: adapter('first', async function* () {
        time += 29;
        throw new LlmError('unavailable', { status: 503 });
      }),
      second: adapter('second', async function* () {
        time += duration;
        yield { type: 'delta', text: 'answer' };
        yield { type: 'done' };
      }),
      idle: adapter('idle', async function* () { assert.fail('idle leg was called'); }),
    },
  }, { now: () => time });

  const gateway = build();
  for await (const evt of gateway.complete({ model: 'route', messages })) {
    if (evt.type === 'done') break;
  }
  assert.deepEqual(gateway.legLatencySnapshot().legs, [
    { target: 'first/m', count: 1, p50Ms: 29, p95Ms: 29 },
    { target: 'second/m', count: 1, p50Ms: 10_000, p95Ms: 10_000 },
  ]);
  for (duration = 100; duration > 0; duration--) {
    await gateway.collect({ model: 'second/m', messages });
  }
  assert.deepEqual(gateway.legLatencySnapshot(), {
    windowSize: 100,
    legs: [
      { target: 'first/m', count: 1, p50Ms: 29, p95Ms: 29 },
      { target: 'second/m', count: 100, p50Ms: 50, p95Ms: 95 },
    ],
  });
  assert.deepEqual(build().legLatencySnapshot().legs, [], 'a new gateway does not inherit latency data');
});

test('new targets evict the least recently sampled leg at the leg limit', () => {
  const history = new LegLatency();
  for (let i = 0; i < 256; i++) history.record(`source/model-${i}`, i);
  history.record('source/model-0', 1);
  history.record('source/new-model', 10);
  const { legs } = history.snapshot();
  assert.equal(legs.length, 256);
  assert.ok(legs.some((leg) => leg.target === 'source/model-0' && leg.count === 2));
  assert.ok(!legs.some((leg) => leg.target === 'source/model-1'));
});

test('verbatim tool relays record the duration of the leg, not a plain completion', async () => {
  let time = 0;
  const gateway = new Gateway({
    adapters: { source: adapter('source', async function* () { assert.fail('expected a verbatim relay'); }) },
  }, { now: () => time });
  const answer = await gateway.collect({
    model: 'source/m',
    messages,
    tools: {
      face: 'openai',
      spec: { choice: { mode: 'auto' } },
      relay: async () => { time += 17; return true; },
    },
  });
  assert.equal(answer.relayed, true);
  assert.deepEqual(gateway.legLatencySnapshot().legs, [
    { target: 'source/m', count: 1, p50Ms: 17, p95Ms: 17 },
  ]);
});

test('status and doctor read one live snapshot without exposing it to a scoped key', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ks-leg-latency-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const operator = newApiKey();
  const scoped = newApiKey();
  const auth = { keys: [operator, { key: scoped, allow: ['source'] }] };
  const { entries } = parseKeys(auth.keys);
  assert.equal(entries.find((entry) => entry.key === scoped)?.scope?.invalid, null, 'fixture must have a valid scope');
  const cfgPath = path.join(dir, 'config.json');
  await fs.writeFile(cfgPath, JSON.stringify({ auth }), { mode: 0o600 });
  let time = 0;
  const cfg = {
    auth,
    adapters: {
      source: adapter('source', async function* () {
        time += 42;
        yield { type: 'delta', text: 'answer' };
        yield { type: 'done' };
      }),
    },
  };
  const gateway = new Gateway(cfg, { now: () => time, quotaHint: { read: async () => null } });
  const server = createServer(gateway, cfg, { usage: null });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  await fs.writeFile(path.join(dir, 'keysmith.pid'), JSON.stringify({ pid: process.pid, port, config: cfgPath }));
  const get = (route, key = operator) => fetch(base + route, { headers: { authorization: `Bearer ${key}` } });
  const apiRoute = '/v1/keysmith/leg-latency';
  assert.match(await (await get('/status')).text(), /No leg samples since startup\./);

  await gateway.collect({ model: 'source/m', messages });
  const snapshot = await get(apiRoute);
  assert.equal(snapshot.status, 200);
  assert.deepEqual((await snapshot.json()).legs, [{ target: 'source/m', count: 1, p50Ms: 42, p95Ms: 42 }]);
  assert.match(await (await get('/status')).text(), /<h2>Rolling leg latency<\/h2>.*source\/m<\/td><td class="n">1<\/td><td class="n">42 ms<\/td><td class="n">42 ms/s);
  assert.equal((await get(apiRoute, scoped)).status, 403);
  assert.doesNotMatch(await (await get('/status', scoped)).text(), /Rolling leg latency/);
  assert.equal((await fetch(base + apiRoute)).status, 401);

  const env = { PATH: process.env.PATH, HOME: dir, KEYSMITH_CONFIG: cfgPath, KEYSMITH_DATA: dir };
  for (const cmd of ['status', 'doctor']) {
    const { stdout } = await run(process.execPath, [cli, cmd], { env, timeout: 15_000 });
    assert.match(stdout, /latency : source\/m — p50 42 ms \/ p95 42 ms \(1 sample\)$/m);
  }
});
