import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startPanel } from './ui-helpers.js';
import { runCli } from './run-cli.js';

const ADMIN = 'ks_admin_routes_key_0001';

async function counting(t) {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { base: `http://127.0.0.1:${srv.address().port}/v1`, hits: () => hits };
}

function baseDoc(base) {
  return {
    adapters: {
      free: { baseUrl: base, models: ['m1', 'm2'], costBasis: 'subscription' },
      paid: { baseUrl: base, models: ['m1'], costBasis: 'metered' },
      exp: { baseUrl: base, models: ['m1'], explicitOnly: true },
      tools: { baseUrl: base, models: ['m1'], unsafeTools: true },
      'kilo-gateway': { baseUrl: base, models: ['m1'], costBasis: 'metered', reportsCost: true, explicitOnly: true },
    },
    aliases: { ucuz: ['free/m1', 'paid/m1'], bozuk: ['yok/m1'] },
    aliasPolicy: { ucuz: { allowExplicitOnly: true } },
    virtualModels: {
      akilli: {
        classifier: 'free/m1',
        tiers: { simple: ['free/m1'], medium: ['free/m2'], complex: ['free/m1'] },
        rules: [{ name: 'kisa', label: 'simple', maxChars: 20, noTools: true }],
      },
    },
    auth: { enabled: true, keys: [{ key: ADMIN, label: 'yonetici', admin: true }] },
  };
}

function tmpDir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-uiroutes-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

async function panel(t) {
  const c = await counting(t);
  const doc = baseDoc(c.base);
  const dir = tmpDir(t);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(doc, null, 2), { mode: 0o600 });
  const p = await startPanel(t, {
    keys: doc.auth.keys,
    adapters: doc.adapters,
    aliases: doc.aliases,
    aliasPolicy: doc.aliasPolicy,
    virtualModels: doc.virtualModels,
    configFile: file,
  });
  const { cookie } = await p.login(ADMIN);
  const csrf = (await p.req('GET', '/ui/api/session', { headers: { cookie } })).json().csrf;
  const post = (route, body, { headers = {}, raw } = {}) => p.req('POST', route, {
    headers: { cookie, 'x-csrf-token': csrf, origin: p.origin, 'content-type': 'application/json', ...headers },
    body: raw ?? JSON.stringify(body),
  });
  const routes = async () => (await p.req('GET', '/ui/api/routes', { headers: { cookie } })).json();
  const disk = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  return { ...p, dir, file, cookie, csrf, post, routes, disk, hits: c.hits };
}

function cliEnv(p, t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-uiroutes-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const data = path.join(home, 'data');
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: p.file, KEYSMITH_DATA: data };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  return env;
}

test('K1: a leg added in the panel appears in the same order in `keysmith alias`', async (t) => {
  const p = await panel(t);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'cheap-public', legs: ['free/m1'] })).status, 200);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'cheap-public', append: 'free/m2' })).status, 200);
  const env = cliEnv(p, t);

  const listed = await runCli(['alias'], { env });
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.includes('cheap-public free/m1  →  free/m2'), listed.stdout);

  const shown = await runCli(['alias', 'cheap-public'], { env });
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout.trim(), 'cheap-public free/m1  →  free/m2');
  assert.deepEqual(p.disk().aliases['cheap-public'], ['free/m1', 'free/m2']);
});

test('K2: adding kilo-gateway without confirm is refused with the CLI\'s own reason, and nothing is written', async (t) => {
  const p = await panel(t);
  const before = fs.readFileSync(p.file, 'utf8');
  const refused = await p.post('/ui/api/routes/alias', { name: 'kiloali', legs: ['kilo-gateway/m1'] });
  assert.equal(refused.status, 409);
  assert.equal(refused.json().needsConfirm, true);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before, 'a refused write leaves the file alone');

  const env = cliEnv(p, t);
  const cli = await runCli(['alias', 'kiloali', 'kilo-gateway/m1'], { env });
  assert.notEqual(cli.status, 0);
  assert.equal(refused.json().error, cli.stderr.replace(/^keysmith: /, '').trim());
});

test('R1: the routes screen lists saved chains, tiers, states and paid/explicit marks without calling an adapter', async (t) => {
  const p = await panel(t);
  const before = p.hits();
  const d = await p.routes();
  assert.equal(d.canWrite, true);
  assert.equal(d.restartRequired, false);
  const ucuz = d.aliases.find((a) => a.name === 'ucuz');
  assert.deepEqual(ucuz.legs.map((l) => l.target), ['free/m1', 'paid/m1']);
  assert.equal(ucuz.legs[0].state, 'open');
  assert.equal(ucuz.legs[0].paid, false);
  assert.equal(ucuz.legs[1].paid, true);
  assert.equal(ucuz.allowExplicitOnly, true);
  assert.equal(ucuz.savedOnly, false);
  const bozuk = d.aliases.find((a) => a.name === 'bozuk');
  assert.ok(bozuk.issues.some((s) => /no adapter named "yok"/.test(s)));
  const akilli = d.virtualModels.find((v) => v.name === 'akilli');
  assert.equal(akilli.classifier, 'free/m1');
  assert.deepEqual(akilli.tiers.simple.map((l) => l.target), ['free/m1']);
  assert.deepEqual(akilli.tiers.medium.map((l) => l.target), ['free/m2']);
  assert.equal(akilli.rules[0].name, 'kisa');
  assert.equal(akilli.rules[0].label, 'simple');
  assert.equal(p.hits(), before, 'reading the screen called no upstream');
});

test('R2: an alias write takes a backup, saves the chain and policy, and GET shows it as saved-not-live', async (t) => {
  const p = await panel(t);
  const r = await p.post('/ui/api/routes/alias', { name: 'yeni', legs: ['free/m1', 'free/m2'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json().chain, ['free/m1', 'free/m2']);
  assert.equal(r.json().backup, true);
  assert.deepEqual(p.disk().aliases.yeni, ['free/m1', 'free/m2']);
  assert.ok(fs.readdirSync(p.dir).some((f) => f.includes('.bak-')), 'a backup was taken');

  const d = await p.routes();
  assert.equal(d.restartRequired, true);
  const row = d.aliases.find((a) => a.name === 'yeni');
  assert.equal(row.savedOnly, true);

  const pol = await p.post('/ui/api/routes/alias', { name: 'yeni', allowExplicitOnly: true, localOnly: true });
  assert.equal(pol.status, 200);
  assert.deepEqual(p.disk().aliasPolicy.yeni, { allowExplicitOnly: true, localOnly: true });

  const clear = await p.post('/ui/api/routes/alias', { name: 'yeni', noAllowExplicitOnly: true, noLocalOnly: true });
  assert.equal(clear.status, 200);
  assert.equal(p.disk().aliasPolicy.yeni, undefined, 'the cleared policy entry is gone');
  assert.deepEqual(p.disk().aliasPolicy.ucuz, { allowExplicitOnly: true }, 'another alias keeps its policy');
});

test('R3: paid and explicit-only legs need confirm, unsafeTools is always refused, and --force saves a missing adapter', async (t) => {
  const p = await panel(t);
  const before = fs.readFileSync(p.file, 'utf8');

  const paid = await p.post('/ui/api/routes/alias', { name: 'ucretli', legs: ['paid/m1'] });
  assert.equal(paid.status, 409);
  assert.equal(paid.json().needsConfirm, true);
  assert.equal(fs.readFileSync(p.file, 'utf8'), before, 'nothing written without confirm');
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'ucretli', legs: ['paid/m1'], confirm: true })).status, 200);
  assert.deepEqual(p.disk().aliases.ucretli, ['paid/m1']);

  assert.equal((await p.post('/ui/api/routes/alias', { name: 'expali', legs: ['exp/m1'] })).status, 409);
  const ok = await p.post('/ui/api/routes/alias', { name: 'expali', legs: ['exp/m1'], confirm: true });
  assert.equal(ok.status, 200);
  assert.equal(p.disk().aliasPolicy.expali.allowExplicitOnly, true);

  const bad = await p.post('/ui/api/routes/alias', { name: 'tehlikeli', legs: ['tools/m1'] });
  assert.equal(bad.status, 400);
  assert.match(bad.json().error, /unsafeTools|can run commands/);
  assert.equal(p.disk().aliases.tehlikeli, undefined);

  const missing = await p.post('/ui/api/routes/alias', { name: 'eksik', legs: ['yok/m1'] });
  assert.equal(missing.status, 400);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'eksik', legs: ['yok/m1'], force: true })).status, 200);
  assert.deepEqual(p.disk().aliases.eksik, ['yok/m1']);
});

test('R4: delete removes the chain and its policy; a bad leg is refused like the CLI', async (t) => {
  const p = await panel(t);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'sil', legs: ['free/m1'], allowExplicitOnly: true })).status, 200);
  assert.equal(p.disk().aliases.sil.length, 1);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'sil', delete: true })).status, 200);
  assert.equal(p.disk().aliases.sil, undefined);
  assert.equal(p.disk().aliasPolicy.sil, undefined);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'sil', delete: true })).status, 400);

  assert.equal((await p.post('/ui/api/routes/alias', { name: 'bozuk2', legs: ['free/m1', 'free/m1'] })).status, 400);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'bozuk2', legs: [] })).status, 400);
  const appended = await p.post('/ui/api/routes/alias', { name: 'x', append: 'free/m1' });
  assert.equal(appended.status, 200, 'append creates an alias, as `keysmith alias` does');
  assert.deepEqual(p.disk().aliases.x, ['free/m1']);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'ucuz', drop: 'paid/m1' })).status, 200);
  assert.deepEqual(p.disk().aliases.ucuz, ['free/m1']);
});

test('R5: explain is a dry run — rules label without the classifier, no upstream call and no usage row', async (t) => {
  const p = await panel(t);
  const before = p.hits();

  const rule = await p.post('/ui/api/routes/explain', { target: 'akilli', prompt: 'kısa' });
  assert.equal(rule.status, 200);
  const shown = rule.json().explanation;
  assert.equal(shown.label, 'simple');
  assert.equal(shown.reason, 'rule:kisa');
  assert.equal(shown.dryRun, true);
  // K3: a rule-labelled prompt reaches the same target as `keysmith route explain` (the same
  // explainRoute call without the panel's offline flag); only a no-rule prompt may differ.
  const cli = await p.gateway.explainRoute('akilli', 'kısa');
  assert.equal(shown.chosen, cli.chosen);
  assert.equal(shown.label, cli.label);
  assert.equal(shown.reason, cli.reason);
  assert.equal(shown.candidates[0], cli.candidates[0]);

  const dry = await p.post('/ui/api/routes/explain', { target: 'akilli', prompt: 'x'.repeat(300) });
  assert.equal(dry.status, 200);
  assert.equal(dry.json().explanation.label, 'medium');
  assert.equal(dry.json().explanation.reason, 'dry-run (classifier not asked)');
  assert.equal(dry.json().explanation.classifyMs, 0);
  assert.equal(dry.json().explanation.cached, false);

  const alias = await p.post('/ui/api/routes/explain', { target: 'ucuz', prompt: 'merhaba' });
  assert.equal(alias.status, 200);
  assert.equal(alias.json().explanation.kind, 'alias');
  assert.equal(alias.json().explanation.chosen, 'free/m1');
  assert.deepEqual(alias.json().explanation.candidates, ['free/m1', 'paid/m1']);
  assert.deepEqual(alias.json().explanation.skipped, []);

  assert.equal(p.hits(), before, 'the dry run never reached an adapter');
  const usage = (await p.req('GET', '/ui/api/usage', { headers: { cookie: p.cookie } })).json();
  assert.equal(usage.totals.requests, 0, 'the dry run wrote no usage row');
});

test('R6: the route POSTs need CSRF, Origin and JSON, and GET is not a write', async (t) => {
  const p = await panel(t);
  const body = JSON.stringify({ name: 'yeni', legs: ['free/m1'] });
  const noCsrf = await p.req('POST', '/ui/api/routes/alias', {
    headers: { cookie: p.cookie, origin: p.origin, 'content-type': 'application/json' }, body,
  });
  assert.equal(noCsrf.status, 403);
  const noOrigin = await p.req('POST', '/ui/api/routes/alias', {
    headers: { cookie: p.cookie, 'x-csrf-token': p.csrf, 'content-type': 'application/json' }, body,
  });
  assert.equal(noOrigin.status, 403);
  assert.equal((await p.post('/ui/api/routes/alias', { name: 'x', legs: ['free/m1'] }, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await p.req('GET', '/ui/api/routes/alias', { headers: { cookie: p.cookie } })).status, 405);
  assert.equal(p.disk().aliases.yeni, undefined);
});

test('R7: the shell carries the Yönlendirme tab and the route endpoints are not public', async (t) => {
  const p = await panel(t);
  const page = await p.req('GET', '/ui', { headers: { cookie: p.cookie } });
  assert.equal(page.status, 200);
  assert.match(page.text, /data-v="routes"/);
  assert.match(page.text, /Yönlendirme/);
  assert.equal((await p.req('GET', '/ui/api/routes')).status, 401);
  assert.equal((await p.req('POST', '/ui/api/routes/alias', { headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
});
