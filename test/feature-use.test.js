/** Which features are used (src/feature-use.js): the names that are counted, the day files, and `keysmith usage --features`. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CLI_FEATURES, cliFeature, featureUse, noteCli, noteMcp, routeCounter, routeFeature, writeUse } from '../src/feature-use.js';
import { createServer } from '../src/server.js';
import { Gateway } from '../src/gateway.js';
import { createToolRegistry, createMcpServer } from '../src/mcp.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const NOW = Date.parse('2026-12-22T12:00:00Z');
const DAY = 86_400_000;
const at = (days) => new Date(NOW - days * DAY).toISOString();
function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-feature-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  return dir;
}
const today = (dir, now = NOW) => fs.readFileSync(path.join(dir, 'feature-use', `${new Date(now).toISOString().slice(0, 10)}.log`), 'utf8');
const of = (report, kind, name) => report.features.find((f) => f.kind === kind && f.name === name);

test('only names from the closed lists are counted: no argument, no path a client sent', () => {
  assert.equal(cliFeature('key', 'add'), 'key add');
  assert.equal(cliFeature('key'), 'key list');
  assert.equal(cliFeature('rm', 'my-source'), 'remove');
  assert.equal(cliFeature('chat', 'FAKE private prompt'), 'chat');
  assert.equal(cliFeature('usage'), 'usage');
  for (const [cmd, sub] of [['nope'], ['key', 'FAKE'], ['config'], ['__proto__'], ['constructor'], [undefined]]) assert.equal(cliFeature(cmd, sub), null, `${cmd} ${sub}`);
  assert.equal(routeFeature('GET', '/'), 'GET /status');
  assert.equal(routeFeature('GET', '/models'), 'GET /v1/models');
  assert.equal(routeFeature('GET', '/harnesses/FAKE-id/models'), 'GET /v1/harnesses/:id/models');
  assert.equal(routeFeature('GET', '/v1/batches/FAKE-id'), 'GET /v1/batches/:id');
  for (const r of ['/healthz', '/v1/chat/completions', '/FAKE/private', '/v1/harnesses/a/b/c']) assert.equal(routeFeature('GET', r), null, r);
  assert.equal(routeFeature('DELETE', '/v1/models'), null);
});

test('every command the dispatcher knows is on the list', () => {
  const src = fs.readFileSync(CLI, 'utf8');
  const main = src.slice(src.indexOf('export async function main'), src.indexOf('unknown command'));
  const known = [...main.matchAll(/case '([a-z-]+)'/g)].map((m) => m[1]).filter((c) => !['-h', '--help', 'help', '-v', '--version', 'version'].includes(c));
  assert.ok(known.length > 30);
  for (const c of known) assert.ok(cliFeature(c) || CLI_FEATURES[c]?.length, c);
});

test('nothing is written without a data directory, or with log.usage off', (t) => {
  const dir = tmp(t);
  const gone = path.join(dir, 'none');
  assert.equal(noteCli('models', undefined, { dir: gone, now: NOW, configFile: path.join(dir, 'no.json') }), false);
  assert.equal(fs.existsSync(gone), false);
  const off = path.join(dir, 'off.json');
  fs.writeFileSync(off, '{"log":{"usage":false}}');
  assert.equal(noteCli('models', undefined, { dir, now: NOW, configFile: off }), false);
  assert.equal(noteMcp('keysmith_status', { dir, now: NOW, configFile: off }), false);
  assert.equal(fs.existsSync(path.join(dir, 'feature-use')), false);
  assert.equal(noteCli('models', undefined, { dir, now: NOW, configFile: path.join(dir, 'no.json') }), true);
  assert.equal(today(dir), 'cli models\n');
});

test('a day file older than 40 days goes when a new day starts; nothing else in the folder does', (t) => {
  const dir = tmp(t);
  const folder = path.join(dir, 'feature-use');
  fs.mkdirSync(folder);
  for (const f of ['2026-11-01.log', '2026-12-01.log', 'note.txt']) fs.writeFileSync(path.join(folder, f), 'cli models\n');
  writeUse([['cli', 'models', 1]], { dir, now: NOW });
  assert.deepEqual(fs.readdirSync(folder).sort(), ['2026-12-01.log', '2026-12-22.log', 'note.txt']);
});

test('7 and 30 days, from the usage log and the day files; what has no record is null, not 0', async (t) => {
  const dir = tmp(t);
  let r = await featureUse({ dir, now: NOW, mcpTools: ['keysmith_status'] });
  assert.equal(of(r, 'request', 'chat').d30, null);
  assert.equal(of(r, 'cli', 'models').d30, null);
  const rows = [
    { ts: at(1), face: 'chat', stream: true, model: 'auto/text' },
    { ts: at(10), face: 'chat', tag: 'local-only', failedLegs: [{ adapter: 'a' }] },
    { ts: at(40), face: 'chat' },
    { ts: 'not a time', face: 'chat' },
  ];
  fs.writeFileSync(path.join(dir, 'usage.jsonl'), `${rows.slice(0, 1).map((x) => JSON.stringify(x)).join('\n')}\nbroken\n`);
  fs.writeFileSync(path.join(dir, 'usage.jsonl.2026-11'), rows.slice(1).map((x) => JSON.stringify(x)).join('\n'));
  writeUse([['cli', 'models', 1], ['mcp', 'keysmith_status', 2]], { dir, now: NOW });
  writeUse([['route', 'GET /status', 5], ['cli', 'models', 1]], { dir, now: NOW - 9 * DAY });
  fs.appendFileSync(path.join(dir, 'feature-use', '2026-12-22.log'), 'cli gone-command\nroute GET /status\t-3\ncli models\tx\n');
  r = await featureUse({ dir, now: NOW, mcpTools: ['keysmith_status', 'keysmith_quota'] });
  const n = (kind, name) => [of(r, kind, name).d7, of(r, kind, name).d30];
  assert.deepEqual(n('request', 'chat'), [1, 2]);
  assert.deepEqual(n('request', 'auto/* model choice'), [1, 1]);
  assert.deepEqual(n('request', 'local-only alias'), [0, 1]);
  assert.deepEqual(n('request', 'client tag'), [0, 0]);
  assert.deepEqual(n('request', 'fell back to another leg'), [0, 1]);
  assert.deepEqual(n('cli', 'models'), [1, 2]);
  assert.deepEqual(n('mcp', 'keysmith_status'), [2, 2]);
  assert.deepEqual(n('mcp', 'keysmith_quota'), [0, 0]);
  assert.deepEqual(n('route', 'GET /status'), [0, 5]);
  assert.deepEqual(r.since, { requests: '2026-12-12', commands: '2026-12-13' });
});

test('the gateway counts the routes it answered, by pattern, and writes them when it closes', async (t) => {
  const dir = tmp(t);
  const cfg = { auth: { enabled: true, keys: ['ks_FAKE_feature_use_0000000000000000'] }, adapters: {}, limits: {} };
  const server = createServer(new Gateway(cfg, { log: () => {} }), cfg, { routeUse: routeCounter({ dir, now: () => NOW }) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p, key = cfg.auth.keys[0]) => { const r = await fetch(base + p, { headers: key ? { authorization: `Bearer ${key}`, connection: 'close' } : { connection: 'close' } }); await r.arrayBuffer(); return r.status; };
  assert.equal(await get('/v1/models'), 200);
  assert.equal(await get('/v1/models/'), 200);
  assert.equal(await get('/v1/models', null), 401);
  assert.equal(await get('/healthz'), 200);
  assert.equal(await get('/v1/harnesses/FAKE-private'), 404);
  await new Promise((r) => server.close(r));
  assert.equal(today(dir), 'route GET /v1/models\t2\n');
});

test('an MCP tool call is counted once its checks pass, by the tool\'s own name', async (t) => {
  const dir = tmp(t);
  const registry = createToolRegistry();
  registry.register({ name: 'fake_write', write: true, inputSchema: { type: 'object' }, handler: async () => ({ content: [] }) });
  const session = createMcpServer({ registry, configFile: path.join(dir, 'config.json'), dataDir: dir, send: () => {} });
  await session.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } });
  await session.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await session.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'fake_write', arguments: {} } });
  assert.equal(fs.existsSync(path.join(dir, 'feature-use')), false, 'a call that was not confirmed did not run');
  await session.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fake_write', arguments: { confirm: true } } });
  assert.equal(today(dir, Date.now()), 'mcp fake_write\n');
});

test('keysmith usage --features: what was used first, then what was not; its flags are its own', (t) => {
  const home = tmp(t);
  const data = path.join(home, 'data');
  fs.mkdirSync(data);
  const env = { PATH: process.env.PATH, HOME: home, KEYSMITH_DATA: data, KEYSMITH_CONFIG: path.join(home, 'config.json') };
  const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });
  run('adapters');
  const text = run('usage', '--features').stdout;
  assert.match(text, /model requests: no record yet/);
  assert.match(text, /commands \(counted since \d{4}-\d\d-\d\d\)/);
  assert.match(text, /\n {2}adapters +1 +1\n/);
  assert.match(text, /not used: .*keysmith_quota/);
  const r = JSON.parse(run('usage', '--features', '--format', 'json').stdout);
  assert.equal(of(r, 'mcp', 'keysmith_reload').d30, 0);
  assert.equal(of(r, 'request', 'chat').d30, null);
  assert.match(run('usage', '--features', '--format', 'csv').stdout, /^kind,name,days7,days30\nrequest,"chat",,\n/);
  const bad = run('usage', '--features', '--since', '7d');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /usage: keysmith usage --features/);
});
