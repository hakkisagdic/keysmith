/** routing.order "latency": the faster leg first, inside one tier and one cost class only. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Gateway, formatRouteExplain } from '../src/gateway.js';
import { LegLatency, ORDER_MIN_SAMPLES, ORDER_REMEASURE_AFTER } from '../src/leg-latency.js';
import { createServer } from '../src/server.js';
import { LlmError } from '../src/util.js';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const run = promisify(execFile);
const messages = [{ role: 'user', content: 'hello' }];

/** A gateway on a fake clock: `legs` is id -> { ms, fail?, ...adapter fields }, read at each call. */
function rig(legs, cfg = {}, { order = 'latency', opts = {} } = {}) {
  let time = 1_000_000;
  const asked = [];
  const adapters = Object.fromEntries(Object.entries(legs).map(([id, leg]) => [id, {
    kind: 'http',
    models: async () => [{ id: 'm' }],
    ...leg,
    id,
    complete: async function* () {
      asked.push(id);
      time += leg.ms;
      if (leg.fail) throw Object.assign(new LlmError('down', { status: leg.fail }), leg.marks);
      if (leg.session) yield { type: 'session', id: leg.session };
      yield { type: 'delta', text: id };
      yield { type: 'done' };
    },
  }]));
  const gateway = new Gateway(
    { aliases: { route: Object.keys(legs).map((id) => `${id}/m`) }, ...cfg, adapters, ...(order === null ? {} : { routing: { order } }) },
    { now: () => time, loadProbe: () => ({ loadPerCore: 0, memoryPressure: 'normal' }), ...opts },
  );
  const measure = async (...ids) => {
    for (const id of ids) for (let i = 0; i < ORDER_MIN_SAMPLES; i++) await gateway.collect({ model: `${id}/m`, messages });
    asked.length = 0;
  };
  const ask = async (model = 'route', extra = {}) => {
    asked.length = 0;
    const r = await gateway.collect({ model, messages, ...extra });
    return { asked: [...asked], r };
  };
  return { gateway, legs, asked, measure, ask, tick: (ms) => { time += ms; } };
}
const order = async (g, model = 'route') => (await g.gateway.explainRoute(model, 'hello')).candidates.map((t) => t.split('/')[0]);

test('the fast leg is asked first, not streamed and streamed', async () => {
  const g = rig({ slow: { ms: 900 }, fast: { ms: 20 } });
  await g.measure('slow', 'fast');
  assert.deepEqual((await g.ask()).asked, ['fast']);
  g.asked.length = 0;
  let text = '';
  for await (const evt of g.gateway.complete({ model: 'route', messages })) if (evt.type === 'delta') text += evt.text;
  assert.equal(text, 'fast');
  assert.deepEqual(g.asked, ['fast']);
});

test('off by default, and "declared" says the same', async () => {
  for (const order of [null, 'declared']) {
    const g = rig({ slow: { ms: 900 }, fast: { ms: 20 } }, {}, { order });
    await g.measure('slow', 'fast');
    assert.deepEqual((await g.ask()).asked, ['slow']);
    assert.equal('order' in (await g.gateway.explainRoute('route', 'hello')), false);
    assert.equal(g.gateway.legLatencySnapshot().legs.some((l) => 'order' in l), false);
  }
});

test('a leg short of the minimum keeps its declared place; the measured ones sort around it', async () => {
  const g = rig({ slow: { ms: 900 }, fresh: { ms: 5 }, fast: { ms: 20 } });
  await g.measure('slow', 'fast');
  for (let i = 0; i < ORDER_MIN_SAMPLES - 1; i++) await g.gateway.collect({ model: 'fresh/m', messages });
  assert.deepEqual(await order(g), ['fast', 'fresh', 'slow']);
  await g.gateway.collect({ model: 'fresh/m', messages });
  assert.deepEqual(await order(g), ['fresh', 'fast', 'slow']);

  const first = rig({ fresh: { ms: 900 }, fast: { ms: 20 } });
  await first.measure('fast');
  for (let i = 0; i < ORDER_MIN_SAMPLES; i++) assert.deepEqual((await first.ask()).asked, ['fresh'], `request ${i + 1}`);
  assert.deepEqual((await first.ask()).asked, ['fast']);
});

test('equal figures keep the declared order', async () => {
  const g = rig({ a: { ms: 50 }, b: { ms: 50 }, c: { ms: 50 } });
  await g.measure('c', 'b', 'a');
  assert.deepEqual(await order(g), ['a', 'b', 'c']);
});

test('a faster leg does not leave its tier', async () => {
  const g = rig(
    { cls: { ms: 1 }, slow: { ms: 900 }, fast: { ms: 400 }, big: { ms: 5 } },
    {
      virtualModels: {
        'auto/x': {
          classifier: 'cls/m',
          tiers: { simple: ['slow/m', 'fast/m'], medium: ['big/m'], complex: ['big/m'] },
          rules: [{ name: 'all', label: 'simple', maxChars: 1000 }],
        },
      },
    },
  );
  await g.measure('slow', 'fast', 'big');
  assert.deepEqual(await order(g, 'auto/x'), ['fast', 'slow', 'big']);
  const { asked, r } = await g.ask('auto/x');
  assert.deepEqual(asked, ['fast']);
  assert.equal(r.virtual.chosen, 'fast/m');
  assert.equal(r.virtual.tier, 'simple');
});

test('a paid leg never passes a free, a subscription or an unpriced one', async () => {
  const g = rig(
    { free: { ms: 900, costBasis: 'free' }, zero: { ms: 800 }, sub: { ms: 700, costBasis: 'subscription' }, unknown: { ms: 600 }, slowPaid: { ms: 500 }, paid: { ms: 5, costBasis: 'paid' } },
    { pricing: { 'zero/m': { input: 0, output: 0 }, 'slowPaid/m': { input: 1, output: 2 } } },
  );
  await g.measure('free', 'zero', 'sub', 'unknown', 'slowPaid', 'paid');
  assert.deepEqual(await order(g), ['zero', 'free', 'sub', 'unknown', 'paid', 'slowPaid']);
  assert.deepEqual((await g.ask()).asked, ['zero']);
});

test('a faster remote leg never passes a server on this machine, even a free one', async () => {
  const g = new Gateway({
    adapters: {
      here: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: false, models: ['m'] },
      away: { kind: 'http', wire: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: 'FAKE-key-0123456789', costBasis: 'free', models: ['m'] },
      far: { kind: 'http', wire: 'openai', baseUrl: 'https://far.example.test/v1', apiKey: 'FAKE-key-9876543210', costBasis: 'free', models: ['m'] },
    },
    aliases: { route: ['here/m', 'far/m', 'away/m'] },
    routing: { order: 'latency' },
  });
  const ms = { 'here/m': 900, 'far/m': 400, 'away/m': 20 };
  assert.deepEqual((await g.explainRoute('route', 'hello', { orderMs: (t) => ms[t] ?? null })).candidates, ['here/m', 'away/m', 'far/m']);
});

test('a loopback relay the config calls paid or a subscription never passes a server on this machine', async () => {
  const here = { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', apiKey: false, models: ['m'] };
  for (const cost of [{ paid: true }, { costBasis: 'paid' }, { costBasis: 'metered' }, { reportsCost: true }, { costBasis: 'subscription' }]) {
    const g = new Gateway({
      adapters: { here, relay: { ...here, baseUrl: 'http://127.0.0.1:8080/v1', ...cost } },
      aliases: { route: ['here/m', 'relay/m'] },
      routing: { order: 'latency' },
    });
    const ms = { 'here/m': 900, 'relay/m': 20 };
    assert.deepEqual((await g.explainRoute('route', 'hello', { orderMs: (t) => ms[t] ?? null })).candidates, ['here/m', 'relay/m'], JSON.stringify(cost));
  }
});

test('what says "paid" wins over what says "free": a catalogue tier, costBasis or freeOnly', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ks-latency-paid-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const catalogue = path.join(dir, 'catalogue.json');
  await fs.writeFile(catalogue, JSON.stringify({ version: 1, sources: ['gratis', 'costly'].map((id) => ({ id, reach: { keysmith: id }, models: [{ id: 'm', tier: 'free' }] })) }));
  const remote = { kind: 'http', wire: 'openai', baseUrl: 'https://api.example.test/v1', apiKey: 'FAKE-key-0123456789', models: ['m'] };
  const ms = { 'gratis/m': 900, 'costly/m': 20 };
  const candidates = async (costly, cfg = {}) => {
    const g = new Gateway({ adapters: { gratis: { ...remote, costBasis: 'free' }, costly: { ...remote, ...costly } }, aliases: { route: ['gratis/m', 'costly/m'] }, routing: { order: 'latency' }, ...cfg });
    return (await g.explainRoute('route', 'hello', { orderMs: (target) => ms[target] ?? null })).candidates;
  };
  const kept = ['gratis/m', 'costly/m'];
  assert.deepEqual(await candidates({}, { catalogue }), ['costly/m', 'gratis/m'], 'both free: the faster one first');
  for (const mark of [{ paid: true }, { reportsCost: true }, { costBasis: 'paid' }, { costBasis: 'metered' }]) {
    assert.deepEqual(await candidates(mark, { catalogue }), kept, JSON.stringify(mark));
  }
  const pricing = { 'costly/m': { input: 1, output: 2 } };
  assert.deepEqual(await candidates({}, { catalogue, pricing }), kept, 'a price, with a free catalogue tier');
  assert.deepEqual(await candidates({ costBasis: 'free' }, { pricing }), kept, 'a price, with costBasis free');
  assert.deepEqual(await candidates({ costBasis: 'free' }, { pricing: { '*/m': { input: 1, output: 2 } } }), ['costly/m', 'gratis/m'], 'a list price for every source marks none of them');
});

test('a failing fast leg falls through, and its failures are not speed', async () => {
  const g = rig({ slow: { ms: 900 }, fast: { ms: 20 } });
  await g.measure('slow', 'fast');
  g.legs.fast.fail = 503;
  const { asked, r } = await g.ask();
  assert.deepEqual(asked, ['fast', 'slow']);
  assert.equal(r.text, 'slow');
  assert.deepEqual((await g.ask()).asked, ['slow'], 'held behind for a minute');
  g.tick(60_000);
  assert.deepEqual((await g.ask()).asked, ['fast', 'slow'], 'then tried again');
  g.tick(60_000);
  assert.deepEqual((await g.ask()).asked, ['fast', 'slow']);
  g.tick(60_000);
  assert.deepEqual((await g.ask()).asked, ['slow'], 'three failures in a row: unmeasured');

  const dead = rig({ slow: { ms: 900 }, dead: { ms: 1, fail: 401 } });
  await dead.measure('slow');
  for (let i = 0; i < 10; i++) await assert.rejects(dead.gateway.collect({ model: 'dead/m', messages }));
  assert.deepEqual((await dead.ask()).asked, ['slow']);
});

test('a leg that keeps failing stays behind the measured one for its minute, though its answers are forgotten', async () => {
  const g = rig({ primary: { ms: 20 }, backup: { ms: 900 } });
  await g.measure('primary', 'backup');
  g.legs.primary.fail = 503;
  for (let i = 0; i < 3; i++) await assert.rejects(g.gateway.collect({ model: 'primary/m', messages }));
  assert.deepEqual(await order(g), ['backup', 'primary']);
  g.tick(60_000);
  assert.deepEqual(await order(g), ['primary', 'backup'], 'then it is tried again');

  const legs = new LegLatency();
  legs.record('never/m', 5, { ok: false, at: 1000 });
  assert.equal(legs.orderMs('never/m', 1000), Infinity, 'a leg that never answered is held back too');
  assert.equal(legs.orderMs('never/m', 61_000), null);
});

test('a request the upstream calls malformed does not move the leg', async () => {
  const g = rig({ slow: { ms: 900 }, fast: { ms: 20 } });
  await g.measure('slow', 'fast');
  g.legs.fast.fail = 400;
  for (let i = 0; i < 3; i++) await assert.rejects(g.gateway.collect({ model: 'fast/m', messages }));
  assert.deepEqual(await order(g), ['fast', 'slow']);
});

test('a failure of keysmith\'s own is no measurement of the leg: neither a fast one nor a failed one', async () => {
  // Each mark a local failure carries, with the status it is thrown with; it takes no time at all.
  for (const [mark, status] of [['localFailure', 502], ['localFailure', 400], ['notAsked', 400], ['localLimit', 429], ['accountClosed', 402], ['toolsNotCarried', 502], ['clientError', 400]]) {
    const g = rig({ slow: { ms: 900 }, fast: { ms: 20 } });
    await g.measure('slow', 'fast');
    const figures = g.gateway.legLatencySnapshot();
    Object.assign(g.legs.slow, { ms: 0, fail: status, marks: { [mark]: true } });
    for (let i = 0; i < 10; i++) await assert.rejects(g.gateway.collect({ model: 'slow/m', messages }));
    assert.deepEqual(g.gateway.legLatencySnapshot(), figures, `${mark}, ${status}`);
    assert.deepEqual(await order(g), ['fast', 'slow'], mark);
  }
  // A source that cannot run at all failed itself, and says so (`sourceBroken`); an answer that came
  // and could not be used (`invalidOutput`) took the source its time.
  for (const mark of ['sourceBroken', 'invalidOutput']) {
    const g = rig({ broken: { ms: 0, fail: 502, marks: { [mark]: true } } });
    await assert.rejects(g.gateway.collect({ model: 'broken/m', messages }));
    assert.deepEqual(g.gateway.legLatencySnapshot().legs[0].order, { held: true }, mark);
  }
});

test('a leg kept behind its place is measured anew', async () => {
  const g = rig({ first: { ms: 900 }, second: { ms: 20 } });
  await g.measure('first', 'second');
  g.legs.first.ms = 5;
  for (let i = 0; i < ORDER_REMEASURE_AFTER; i++) assert.deepEqual((await g.ask()).asked, ['second']);
  for (let i = 0; i < ORDER_MIN_SAMPLES + 1; i++) assert.deepEqual((await g.ask()).asked, ['first']);
  for (let i = 0; i < ORDER_REMEASURE_AFTER; i++) await order(g);
  assert.deepEqual(await order(g), ['first', 'second'], 'a dry run counts nothing');
});

test('a conversation stays on the CLI leg that holds it', async () => {
  const g = rig({ slow: { ms: 900, resumable: true, session: 'up-slow' }, fast: { ms: 20, resumable: true, session: 'up-fast' } });
  const one = await g.ask();
  assert.deepEqual(one.asked, ['slow']);
  await g.measure('slow', 'fast');
  assert.deepEqual((await g.ask('route', { session: one.r.session })).asked, ['slow']);
  const two = await g.ask();
  assert.deepEqual(two.asked, ['fast']);
  assert.deepEqual((await g.ask('route', { session: two.r.session })).asked, ['fast']);
});

test('a leg that caches the prompt, and with tools a bridge leg, keep their place', async () => {
  const g = rig({ cached: { ms: 900, promptCache: { mode: 'on' } }, fast: { ms: 20 } });
  await g.measure('cached', 'fast');
  assert.deepEqual(await order(g), ['cached', 'fast']);
  const b = rig({ bridged: { ms: 900, toolMode: 'auto' }, fast: { ms: 20, costBasis: 'subscription' } });
  Object.assign(b.gateway.adapters.get('bridged'), { kind: 'cli', costBasis: 'subscription' });
  await b.measure('bridged', 'fast');
  assert.deepEqual(await order(b), ['fast', 'bridged']);
  const withTools = await b.gateway.explainRoute('route', 'hello', { hasTools: true });
  assert.deepEqual(withTools.candidates, ['bridged/m', 'fast/m']);
});

test('disabled, explicit-only and data-policy legs stay out, however fast', async () => {
  const g = rig({ slow: { ms: 900, dataPolicy: { trainsOnData: false, retentionDays: 0, region: 'eu' } }, off: { ms: 1 }, only: { ms: 1 }, trains: { ms: 1, dataPolicy: { trainsOnData: true, retentionDays: 0, region: 'eu' } } });
  await g.measure('slow', 'off', 'only', 'trains');
  g.gateway.adapters.get('off').disabled = true;
  g.gateway.adapters.get('only').explicitOnly = true;
  assert.deepEqual((await g.ask('route', { dataPolicies: [{ trainsOnData: false }] })).asked, ['slow']);
  assert.deepEqual(await order(g), ['trains', 'slow']);
});

test('verbatim tool relays are ordered too, and one that broke mid-answer is a failure', async () => {
  const g = rig({ slow: { ms: 900, wire: 'openai' }, fast: { ms: 20, wire: 'openai' } });
  await g.measure('slow', 'fast');
  const relayed = [];
  let answer = true;
  const tools = { face: 'openai', spec: { choice: { mode: 'auto' } }, relay: async (leg) => { relayed.push(leg.adapter.id); return answer; } };
  await g.ask('route', { tools });
  answer = { type: 'error', message: 'broken', requestFault: true }; // whose fault it was is the circuit breaker's alone
  await g.ask('route', { tools });
  answer = true;
  await g.ask('route', { tools });
  assert.deepEqual(relayed, ['fast', 'fast', 'slow']);
});

test('through the server: streamed relays follow the order, and an error inside a 200 stream is a failure', async (t) => {
  let time = 1_000_000;
  let broken = false;
  const asked = [];
  const upstream = http.createServer((req, res) => {
    const id = req.url.split('/')[1];
    asked.push(id);
    req.resume().on('end', () => {
      time += id === 'slow' ? 900 : 20;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(broken && id === 'fast'
        ? 'data: {"error":{"message":"overloaded","code":503}}\n\n'
        : `data: {"choices":[{"index":0,"delta":{"content":"${id}"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`);
    });
  });
  const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
  const up = await listen(upstream);
  t.after(() => upstream.close());
  const adapter = (id) => ({ kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${up}/${id}/v1`, apiKey: false, models: ['m'] });
  const cfg = { auth: { enabled: false }, adapters: { slow: adapter('slow'), fast: adapter('fast') }, aliases: { route: ['slow/m', 'fast/m'] }, routing: { order: 'latency' } };
  const gateway = new Gateway(cfg, { now: () => time });
  const server = createServer(gateway, cfg, { usage: null });
  const port = await listen(server);
  t.after(() => server.close());
  const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }];
  const ask = async (model, extra = {}) => {
    asked.length = 0;
    const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, messages, stream: true, ...extra }) });
    await r.text();
    return asked.join(',');
  };
  for (let i = 0; i < ORDER_MIN_SAMPLES; i++) for (const id of ['slow', 'fast']) await ask(`${id}/m`, { tools });
  assert.equal(await ask('route', { tools }), 'fast');
  assert.equal(await ask('route'), 'fast', 'a plain stream');
  broken = true;
  assert.equal(await ask('route', { tools }), 'fast');
  assert.equal(await ask('route', { tools }), 'slow', 'the error inside the stream held it back');
});

test('a bad value keeps the declared order', async () => {
  const g = rig({ slow: { ms: 900 }, fast: { ms: 20 } }, {}, { order: 'fastest' });
  await g.measure('slow', 'fast');
  assert.deepEqual((await g.ask()).asked, ['slow']);
});

test('route explain names the figures it ordered by', async () => {
  const g = rig({ slow: { ms: 900 }, fast: { ms: 20 } });
  assert.match(formatRouteExplain(await g.gateway.explainRoute('route', 'hello')), /^order: +latency \(no leg measured: declared order\)$/m);
  await g.measure('slow', 'fast');
  const e = await g.gateway.explainRoute('route', 'hello');
  assert.equal(e.chosen, 'fast/m');
  assert.deepEqual(e.order, [{ target: 'fast/m', p50Ms: 20 }, { target: 'slow/m', p50Ms: 900 }]);
  assert.match(formatRouteExplain(e), /^order: +latency \(fast\/m p50 20 ms, slow\/m p50 900 ms\)$/m);
});

test('the CLI: explain reads the running gateway, config set and doctor name a bad value', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ks-latency-order-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const g = rig({ slow: { ms: 900 }, fast: { ms: 20 } });
  await g.measure('slow', 'fast');
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.url === '/v1/keysmith/leg-latency' ? g.gateway.legLatencySnapshot() : { data: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const cfgPath = path.join(dir, 'config.json');
  const up = { kind: 'http', wire: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: false, models: ['m'] };
  const write = (order) => fs.writeFile(cfgPath, JSON.stringify({ auth: { enabled: false }, adapters: { slow: up, fast: up }, aliases: { route: ['slow/m', 'fast/m'] }, routing: { order } }), { mode: 0o600 });
  await write('latency');
  await fs.writeFile(path.join(dir, 'keysmith.pid'), JSON.stringify({ pid: process.pid, port, config: cfgPath }));
  const env = { PATH: process.env.PATH, HOME: dir, KEYSMITH_CONFIG: cfgPath, KEYSMITH_DATA: dir };
  const ks = (...args) => run(process.execPath, [cli, ...args], { env, timeout: 15_000 }).catch((e) => e);
  const { stdout } = await ks('route', 'explain', 'route', 'hello');
  assert.match(stdout, /^chosen: +fast\/m$/m);
  assert.match(stdout, /^order: +latency \(fast\/m p50 20 ms, slow\/m p50 900 ms\)$/m);

  const bad = await ks('config', 'set', 'routing.order', 'fastest');
  assert.match(bad.stderr, /routing\.order takes declared \| latency/);
  await write('fastest');
  assert.match((await ks('doctor')).stdout, /config error.*routing\.order must be "declared" or "latency"/);
});

test('a leg that failed goes behind a fallback nobody has measured, and only for its minute', async () => {
  const g = rig({ primary: { ms: 20 }, backup: { ms: 900 }, third: { ms: 5 } });
  await g.measure('primary');
  g.legs.primary.fail = 503;
  assert.deepEqual((await g.ask()).asked, ['primary', 'backup']);
  assert.deepEqual((await g.ask()).asked, ['backup']);
  assert.deepEqual(await order(g), ['backup', 'third', 'primary']);
  g.tick(60_000);
  assert.deepEqual(await order(g), ['primary', 'backup', 'third']);
});

test('an error inside the stream that is about the request does not hold the leg back; one about the source does', async (t) => {
  let error = null;
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(error ? { error } : { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => upstream.close());
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const cases = [
    [{ message: 'bad field', code: 400 }, false],
    [{ message: 'bad field', status: 422, type: 'server_error' }, false],
    [{ message: 'too long', type: 'invalid_request_error', code: 'context_length_exceeded' }, false],
    [{ message: 'bad field', type: 'invalid_request_error' }, false],
    [{ message: 'no such key', type: 'invalid_request_error', code: 'invalid_api_key' }, true],
    [{ message: 'no quota', type: 'invalid_request_error', code: 'insufficient_quota' }, true],
    [{ message: 'slow down', type: 'invalid_request_error', code: 429 }, true],
    [{ message: 'overloaded', type: 'overloaded_error' }, true],
    ['down', true],
  ];
  for (const [err, held] of cases) {
    const gateway = new Gateway({ adapters: { a: { kind: 'http', wire: 'openai', baseUrl, apiKey: false, models: ['m'] } }, routing: { order: 'latency' } }, { log: () => {} });
    const drain = async () => { for await (const evt of gateway.complete({ model: 'a/m', messages, stream: true })) assert.equal('requestFault' in evt, false); };
    error = null;
    for (let i = 0; i < ORDER_MIN_SAMPLES; i++) await drain();
    error = err;
    const failure = await drain().then(() => null, (e) => e);
    assert.equal(failure?.status, held ? 502 : 400, `${JSON.stringify(err)}: a request at fault is not told to try again`);
    const [{ order: figure }] = gateway.legLatencySnapshot().legs;
    assert.equal(!!figure.held, held, JSON.stringify(err));
  }
});
