/**
 * The panel's routing screen: `/ui/api/routes`, the alias writes, the "Dene" dry run, and the page's
 * own script run against a real panel (test/ui-dom.js).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { parseKeys } from '../src/keys.js';
import { createRouteWriter } from '../src/ui/screens-routes.js';
import { openPage } from './ui-dom.js';
import { startPanel } from './ui-helpers.js';
import { runCli } from './run-cli.js';

const ADMIN = 'ks_panel_fixture_routes_001';
const ALIAS = '/ui/api/routes/alias';
const EXPLAIN = '/ui/api/routes/explain';

/** A provider that counts what reaches it: `asked()` is the number of model calls. */
async function provider(t) {
  let asked = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST') asked++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'complex' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, asked: () => asked };
}

const config = (baseUrl) => ({
  auth: { enabled: true, keys: [{ key: ADMIN, label: 'yonetici', admin: true }] },
  adapters: {
    free: { kind: 'http', baseUrl, apiKey: false, models: ['m1', 'm2'] },
    paid: { kind: 'http', baseUrl, apiKey: false, models: ['m1'], costBasis: 'metered', circuitBreaker: { enabled: true, failureThreshold: 1 } },
    named: { kind: 'http', baseUrl, apiKey: false, models: ['m1'], explicitOnly: true },
    agent: { kind: 'http', baseUrl, apiKey: false, models: ['m1'], unsafeTools: true },
    off: { kind: 'http', baseUrl, apiKey: false, models: ['m1'], disabled: true },
    'kilo-gateway': { kind: 'http', baseUrl, apiKey: false, models: ['m1'], costBasis: 'metered', explicitOnly: true },
  },
  aliases: { ucuz: ['free/m1', 'paid/m1'], yerel: ['free/m1', 'free/m2'], bozuk: ['yok/m1', 'off/m1'] },
  aliasPolicy: { yerel: { localOnly: true } },
  virtualModels: {
    akilli: {
      classifier: 'free/m1',
      tiers: { simple: ['free/m1'], medium: ['free/m2'], complex: ['paid/m1', 'free/m1'] },
      rules: [{ name: 'kisa', label: 'simple', maxChars: 20, noTools: true }],
    },
  },
});

async function panel(t) {
  const upstream = await provider(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ui-routes-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const file = path.join(dir, 'config.json');
  const usageFile = path.join(dir, 'usage.jsonl');
  fs.writeFileSync(file, JSON.stringify(config(upstream.baseUrl)), { mode: 0o600 });
  const { auth, ...rest } = config(upstream.baseUrl);
  const p = await startPanel(t, { keys: auth.keys, ...rest, configFile: file, usageFile });
  const { cookie } = await p.login(ADMIN);
  const csrf = (await p.req('GET', '/ui/api/session', { headers: { cookie } })).json().csrf;
  const env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: file, KEYSMITH_DATA: path.join(dir, 'cli') };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  return {
    ...p,
    file,
    cookie,
    asked: upstream.asked,
    post: (route, body, headers = {}) => p.req('POST', route, {
      headers: { cookie, 'x-csrf-token': csrf, origin: p.origin, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    }),
    routes: async () => (await p.req('GET', '/ui/api/routes', { headers: { cookie } })).json(),
    text: () => fs.readFileSync(file, 'utf8'),
    disk: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    names: () => fs.readdirSync(dir),
    audit: () => fs.readFileSync(path.join(dir, 'ui-audit.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
    usageRows: () => (fs.existsSync(usageFile) ? fs.readFileSync(usageFile, 'utf8') : ''),
    cli: (...args) => runCli(args, { env }),
  };
}

const cliReason = (r) => r.stderr.replace(/^keysmith: /, '').trim();

test('K1: a leg added in the panel shows in the same place in `keysmith alias`, and routes at once', async (t) => {
  const p = await panel(t);
  const made = await p.post(ALIAS, { name: 'cheap-public', legs: ['free/m1'] });
  assert.equal(made.status, 200, made.text);
  const added = (await p.post(ALIAS, { name: 'cheap-public', append: 'free/m2' })).json();
  assert.deepEqual(added.chain, ['free/m1', 'free/m2']);
  assert.equal(added.live, true);

  const listed = await p.cli('alias');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^cheap-public free\/m1 {2}→ {2}free\/m2$/m);

  // No restart: the running gateway routes by the new chain.
  assert.deepEqual((await p.gateway.explainRoute('cheap-public', 'x')).candidates, ['free/m1', 'free/m2']);
  assert.equal((await p.routes()).live, true);
  assert.equal(p.names().filter((f) => f.startsWith('config.json.bak-')).length, 2);
  assert.deepEqual(p.audit().map((r) => [r.kind, r.alias]), [['alias.set', 'cheap-public'], ['alias.set', 'cheap-public']]);
});

test('K2: kilo-gateway without consent is a 409 with the CLI\'s own reason, and nothing is written', async (t) => {
  const p = await panel(t);
  const before = p.text();
  const names = p.names();
  for (const body of [{ name: 'yeni', legs: ['kilo-gateway/m1'] }, { name: 'ucuz', append: 'kilo-gateway/m1' }]) {
    const refused = await p.post(ALIAS, body);
    assert.equal(refused.status, 409);
    assert.equal(refused.json().needsConfirm, true);
    const cli = await p.cli('alias', body.name, ...(body.legs ?? ['--append', body.append]));
    assert.notEqual(cli.status, 0);
    assert.equal(refused.json().error, cliReason(cli));
  }
  assert.equal(p.text(), before);
  assert.deepEqual(p.names(), names, 'no backup, no audit line');

  const agreed = await p.post(ALIAS, { name: 'ucuz', append: 'kilo-gateway/m1', confirm: true });
  assert.equal(agreed.status, 200, agreed.text);
  assert.equal(agreed.json().allowExplicitOnly, true);
  assert.deepEqual(p.disk().aliasPolicy.ucuz, { allowExplicitOnly: true });
});

test('a paid source needs consent too, also when explicit-only legs are already allowed', async (t) => {
  const p = await panel(t);
  const before = p.text();
  for (const extra of [{}, { allowExplicitOnly: true }]) {
    const refused = await p.post(ALIAS, { name: 'yeni', legs: ['named/m1', 'paid/m1'], ...extra });
    assert.equal(refused.status, 409);
    assert.deepEqual(
      refused.json().legs.map((l) => l.target),
      extra.allowExplicitOnly ? ['paid/m1'] : ['named/m1', 'paid/m1'],
      'every leg the consent would cover is named',
    );
  }
  assert.equal(p.text(), before);
  assert.equal((await p.post(ALIAS, { name: 'ucuz', legs: ['paid/m1', 'free/m1'] })).status, 200, 'reordering adds nothing');
});

test('K3: "Dene" names the target of `keysmith route explain --json`, asks no model and writes no usage row', async (t) => {
  const p = await panel(t);
  for (const target of ['akilli', 'ucuz', 'yerel', 'bozuk']) {
    const shown = await p.post(EXPLAIN, { target, prompt: 'kısa metin' });
    assert.equal(shown.status, 200, shown.text);
    const cli = await p.cli('route', 'explain', target, 'kısa metin', '--json');
    assert.equal(cli.status, 0, cli.stderr);
    // Each call reads the clock and the machine's load for itself.
    const measured = { latency: null, load: null };
    assert.deepEqual({ ...shown.json().explanation, ...measured }, { ...JSON.parse(cli.stdout), ...measured });
    assert.equal(shown.json().guessed, false);
  }

  // No rule holds: the CLI asks the classifier (a model call), the panel says it did not.
  const long = 'x'.repeat(60);
  const shown = (await p.post(EXPLAIN, { target: 'akilli', prompt: long })).json();
  assert.equal(p.asked(), 0);
  assert.equal(shown.guessed, true);
  assert.equal(shown.explanation.chosen, 'free/m2');
  assert.equal(shown.explanation.reason, 'classifier not asked (defaulted to medium)');
  assert.equal(JSON.parse((await p.cli('route', 'explain', 'akilli', long, '--json')).stdout).chosen, 'paid/m1');
  assert.equal(p.asked(), 1);
  assert.equal(p.usageRows(), '');

  for (const body of [{ target: 'nope', prompt: 'x' }, { target: 'akilli', prompt: ' ' }, { target: 'akilli', prompt: 'x'.repeat(8001) }, {}]) {
    assert.equal((await p.post(EXPLAIN, body)).status, 400);
  }
});

test('the screen lists chains, leg states, marks, issues, tiers and rules without an upstream call', async (t) => {
  const p = await panel(t);
  p.gateway.breakers.recordFailure('paid', { status: 500 });
  const d = await p.routes();
  assert.deepEqual(d.aliases.map((a) => a.name), ['ucuz', 'yerel', 'bozuk']);
  const [ucuz, yerel, bozuk] = d.aliases;
  assert.deepEqual(ucuz.legs.map((l) => [l.target, l.source, l.state, l.paid]), [['free/m1', 'free', 'open', false], ['paid/m1', 'paid', 'breaker', true]]);
  assert.equal(yerel.localOnly, true);
  assert.deepEqual(bozuk.legs.map((l) => l.state), ['missing', 'disabled']);
  assert.match(bozuk.issues[0], /no adapter named "yok"/);
  const [akilli] = d.virtualModels;
  assert.deepEqual(akilli.tiers.map((x) => [x.tier, x.legs.map((l) => l.target)]), [
    ['simple', ['free/m1']], ['medium', ['free/m2']], ['complex', ['paid/m1', 'free/m1']],
  ]);
  assert.deepEqual(akilli.rules, [{ name: 'kisa', label: 'simple', when: ['en çok 20 karakter', 'araçsız'] }]);
  assert.equal(akilli.restartRequired, false);
  assert.equal(p.asked(), 0);

  const doc = p.disk();
  doc.virtualModels.akilli.tiers.simple = ['free/m2'];
  doc.virtualModels.yeni = doc.virtualModels.akilli;
  fs.writeFileSync(p.file, JSON.stringify(doc));
  const [changed, added] = (await p.routes()).virtualModels;
  assert.deepEqual([changed.live, changed.restartRequired, changed.tiers[0].legs[0].target], [true, true, 'free/m1'], 'the chain in use is shown');
  assert.deepEqual([added.live, added.restartRequired], [false, true]);
});

test('options change only when named; a delete takes the policy along; bad requests write nothing', async (t) => {
  const p = await panel(t);
  assert.equal((await p.post(ALIAS, { name: 'yerel', legs: ['free/m2', 'free/m1'] })).status, 200);
  assert.deepEqual(p.disk().aliasPolicy.yerel, { localOnly: true });
  const before = p.text();
  for (const body of [
    { name: 'yerel' },
    { name: 'yerel', localOnly: false },
    { name: 'yerel', legs: [] },
    { name: 'yerel', legs: 'free/m1' },
    { name: 'yerel', legs: ['free/m1', 'free/m1'] },
    { name: 'yerel', append: 'paid/m1', surprise: true },
    { name: 'yerel', append: 'https://elsewhere.invalid/m1' },
    { name: 'yerel', append: 'agent/m1', confirm: true },
    { name: 'yok', delete: true },
    { name: 'akilli', legs: ['free/m1'] },
    { legs: ['free/m1'] },
  ]) assert.equal((await p.post(ALIAS, body)).status, 400, JSON.stringify(body));
  assert.equal(p.text(), before);

  assert.equal((await p.post(ALIAS, { name: 'yerel', delete: true })).status, 200);
  assert.equal(p.disk().aliases.yerel, undefined);
  assert.equal(p.disk().aliasPolicy, undefined);
  assert.equal(p.audit().at(-1).kind, 'alias.delete');
});

test('a secret reference in an alias name or leg is refused, not repeated, and the file stays as it was', async (t) => {
  const p = await panel(t);
  const before = p.text();
  const names = p.names();
  for (const ref of ['{env:EXAMPLE_NAME}', '{exec:EXAMPLE_COMMAND}', '{dotenv:EXAMPLE_FILE#NAME}', '{json:EXAMPLE_FILE#name}', '{file:EXAMPLE_FILE}']) {
    for (const body of [
      { name: `yeni${ref}`, legs: ['free/m1'] },
      { name: 'yeni', legs: ['free/m1', `free/${ref}`] },
      { name: 'yeni', legs: [`${ref}/m1`], force: true },
      { name: 'ucuz', append: `free/${ref}`, confirm: true },
      { name: 'ucuz', prepend: `free/${ref}` },
    ]) {
      const refused = await p.post(ALIAS, body);
      assert.equal(refused.status, 400, `${JSON.stringify(body)}: ${refused.text}`);
      assert.match(refused.json().error, /secret reference/);
      assert.ok(!refused.text.includes('EXAMPLE'), refused.text);
    }
  }
  assert.equal(p.text(), before);
  assert.deepEqual(p.names(), names, 'no backup, no audit line');
});

test('a secret reference already in an alias of the file is never expanded, and the panel can drop it', async (t) => {
  process.env.KS_EXAMPLE_ALIAS_REF = 'EXAMPLE-expanded-value';
  t.after(() => { delete process.env.KS_EXAMPLE_ALIAS_REF; });
  const p = await panel(t);
  const ref = 'free/{env:KS_EXAMPLE_ALIAS_REF}';
  const doc = p.disk();
  doc.aliases['ad{env:KS_EXAMPLE_ALIAS_REF}'] = ['free/m1'];
  doc.aliases.eski = [ref, 'free/m1'];
  fs.writeFileSync(p.file, JSON.stringify(doc));
  // The CLI loads the file the way the gateway does at start.
  const listed = await p.cli('alias');
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.includes(ref) && listed.stdout.includes('ad{env:KS_EXAMPLE_ALIAS_REF}'), listed.stdout);
  const cfg = loadConfig({ path: p.file });
  assert.deepEqual(cfg.aliases.eski, doc.aliases.eski);
  assert.ok(!JSON.stringify(cfg.aliases).includes('EXAMPLE-expanded-value'));
  const leg = new Gateway(cfg, { log: () => {} }).resolve('eski')[0];
  assert.equal(leg.model, '{env:KS_EXAMPLE_ALIAS_REF}', 'what a request to the leg sends');

  const dropped = await p.post(ALIAS, { name: 'eski', drop: ref });
  assert.equal(dropped.status, 200, dropped.text);
  assert.deepEqual(p.disk().aliases.eski, ['free/m1']);
});

test('the routes need a session, CSRF, Origin and JSON, and a key that is still an admin', async (t) => {
  const p = await panel(t);
  const body = { name: 'yeni', legs: ['free/m1'] };
  assert.equal((await p.req('GET', '/ui/api/routes')).status, 401);
  assert.equal((await p.req('GET', ALIAS, { headers: { cookie: p.cookie } })).status, 405);
  assert.equal((await p.post(ALIAS, body, { 'x-csrf-token': 'x' })).status, 403);
  assert.equal((await p.post(ALIAS, body, { origin: 'http://evil.invalid' })).status, 403);
  assert.equal((await p.post(ALIAS, body, { 'content-type': 'text/plain' })).status, 415);
  const doc = p.disk();
  doc.auth.keys[0].admin = false;
  fs.writeFileSync(p.file, JSON.stringify(doc));
  assert.equal((await p.post(ALIAS, body)).status, 401);
  assert.equal(p.disk().aliases.yeni, undefined);
});

test('an alias write asks again for the live session, not only for a key with the same fingerprint', async (t) => {
  const p = await panel(t);
  const writer = createRouteWriter({ configFile: () => p.file, now: Date.now, isExpired: () => false, gateway: new Gateway(loadConfig({ path: p.file }), { log: () => {} }), reloadKeys: () => false });
  const [entry] = parseKeys(p.disk().auth.keys).entries;
  const session = { token: 'EXAMPLE-token', entry };
  const body = { name: 'yeni', legs: ['free/m1'] };
  const write = (active) => writer.run(ALIAS, body, session, () => active);
  const before = p.text();
  assert.equal(write(null).status, 401, 'signed out meanwhile');
  assert.equal(write({ ...session, token: 'EXAMPLE-other' }).status, 401);
  const open = p.disk();
  open.auth.enabled = false;
  fs.writeFileSync(p.file, JSON.stringify(open));
  assert.equal(write(session).status, 401, 'key checks are off: nobody is signed in');
  fs.writeFileSync(p.file, before);
  assert.equal(write(session).status, 200);
});

test('a text shaped like a key is refused in a new alias name or leg, and shown masked when the file has one', async (t) => {
  const p = await panel(t);
  const secret = `sk-${'FAKE'.repeat(6)}`;
  const before = p.text();
  for (const body of [
    { name: secret, legs: ['free/m1'] },
    { name: 'yeni', legs: ['free/m1', `free/${secret}`] },
    { name: 'yeni', legs: [`${secret}/m1`], force: true },
    { name: 'ucuz', append: `free/${secret}` },
    { name: 'yeni', legs: [`free/${ADMIN}`] },
    { name: 'yeni', legs: [`free/x-${ADMIN}`] },
  ]) {
    const refused = await p.post(ALIAS, body);
    assert.equal(refused.status, 400, refused.text);
    assert.match(refused.json().error, /anahtara benzeyen/);
    assert.ok(!refused.text.includes(secret) && !refused.text.includes(ADMIN), refused.text);
  }
  assert.equal(p.text(), before);

  const doc = p.disk();
  doc.aliases.eski = [`free/${secret}`, 'free/m1'];
  fs.writeFileSync(p.file, JSON.stringify(doc));
  const view = await p.routes();
  assert.ok(!JSON.stringify(view).includes(secret), 'masked');
  const shown = view.aliases.find((a) => a.name === 'eski').legs.map((l) => l.target);
  // What the screen shows is what it sends back: reordering keeps the leg, dropping it works.
  assert.equal((await p.post(ALIAS, { name: 'eski', legs: [...shown].reverse() })).status, 200);
  assert.deepEqual(p.disk().aliases.eski, ['free/m1', `free/${secret}`]);
  assert.equal((await p.post(ALIAS, { name: 'eski', drop: shown[0] })).status, 200);
  assert.deepEqual(p.disk().aliases.eski, ['free/m1']);
});

test('the answer to an alias edit shows no secret of the file, saved or refused', async (t) => {
  const p = await panel(t);
  const secret = `sk-${'FAKE'.repeat(6)}`;
  const doc = p.disk();
  doc.aliases.eski = [`free/${secret}`, 'free/m1'];
  doc.aliases.pahali = [`paid/${secret}`, 'free/m1'];
  fs.writeFileSync(p.file, JSON.stringify(doc));
  const shown = (await p.routes()).aliases.find((a) => a.name === 'pahali').legs[0].target;
  const saved = await p.post(ALIAS, { name: 'eski', append: 'free/m2' });
  assert.equal(saved.status, 200, saved.text);
  assert.ok(!saved.text.includes(secret), saved.text);
  const asked = await p.post(ALIAS, { name: 'pahali', legs: ['free/m1', shown] });
  assert.ok(!asked.text.includes(secret), asked.text);
});

test('a masked text that two legs share is refused: the panel does not guess which one is meant', async (t) => {
  const p = await panel(t);
  const legs = ['A', 'B'].map((x) => `free/{file:EXAMPLE_${x}}`);
  const doc = p.disk();
  doc.aliases.iki = [...legs, 'free/m1'];
  fs.writeFileSync(p.file, JSON.stringify(doc));
  const [a, b] = (await p.routes()).aliases.find((x) => x.name === 'iki').legs.map((l) => l.target);
  assert.equal(a, b, 'the screen shows them alike');
  const before = p.text();
  const refused = await p.post(ALIAS, { name: 'iki', drop: a });
  assert.equal(refused.status, 400, refused.text);
  assert.match(refused.json().error, /birden çok kayda uyuyor/);
  assert.equal(p.text(), before);
});

test('a key inside a longer name is refused too, a model name with those letters is not', async (t) => {
  const p = await panel(t);
  for (const name of ['yeni.sk-FAKE12', 'x/gsk_FAKE12', 'a:AIzaFAKE12']) {
    assert.equal((await p.post(ALIAS, { name, legs: ['free/m1'] })).status, 400, name);
  }
  for (const name of ['risk-low', 'desk_top', 'mask-1']) {
    assert.equal((await p.post(ALIAS, { name, legs: ['free/m1'] })).status, 200, name);
  }
});

// ---- the page's own script ----

async function screen(t) {
  const p = await panel(t);
  const page = await openPage(p, p.cookie);
  await page.open('routes');
  const button = (text, scope = page.main) => {
    const [found] = scope.all('button', text);
    assert.ok(found, `button "${text}" in: ${page.main.textContent}`);
    return found;
  };
  return {
    ...p,
    ...page,
    button,
    row: (name) => page.main.all('tr').find((r) => r.children[0].textContent === name),
    press: async (text, scope) => { button(text, scope).click(); await page.settle(); },
    form: () => page.main.all('form')[0],
    boxes: () => page.main.all('form')[0].all('input').filter((i) => i.type === 'checkbox'),
    addLeg(leg) {
      page.main.all('input').find((i) => i.placeholder === 'kaynak/model').value = leg;
      button('Bacak ekle').click();
    },
  };
}

test('page: the alias table shows ordered legs, options and both buttons', async (t) => {
  const s = await screen(t);
  assert.doesNotMatch(s.main.textContent, /\[object|undefined/);
  assert.deepEqual(s.row('ucuz').all('li').map((l) => l.textContent), ['free/m1 açık', 'paid/m1 açık ÜCRETLİ']);
  assert.match(s.row('yerel').textContent, /local-only/);
  assert.match(s.row('bozuk').textContent, /kaynak yok/);
  for (const name of ['ucuz', 'yerel', 'bozuk']) {
    assert.deepEqual(s.row(name).all('button').map((b) => b.textContent), ['Düzenle', 'Sil']);
  }
  assert.match(s.row('akilli').textContent, /kisa → simple/);
  assert.match(s.main.textContent, /yeniden başlatma gerekmez/);
});

test('page: legs are reordered, removed and added; the options stay as they were', async (t) => {
  const s = await screen(t);
  await s.press('Düzenle', s.row('yerel'));
  assert.equal(s.button('↑', s.form()).disabled, true);
  s.button('↓', s.form()).click();
  await s.press('Kaydet');
  assert.deepEqual(s.posts().at(-1).body, { name: 'yerel', legs: ['free/m2', 'free/m1'] });
  assert.deepEqual(s.disk().aliases.yerel, ['free/m2', 'free/m1']);
  assert.deepEqual(s.disk().aliasPolicy.yerel, { localOnly: true });
  assert.match(s.main.textContent, /yerel kaydedildi; değişiklik şimdi geçerli/);
  assert.deepEqual(s.row('yerel').all('li').map((l) => l.textContent), ['free/m2 açık', 'free/m1 açık']);

  await s.press('Düzenle', s.row('yerel'));
  s.button('Çıkar', s.form()).click();
  await s.press('Kaydet');
  assert.deepEqual(s.disk().aliases.yerel, ['free/m1']);
  await s.press('Düzenle', s.row('yerel'));
  s.addLeg('free/m2');
  await s.press('Kaydet');
  assert.deepEqual(s.disk().aliases.yerel, ['free/m1', 'free/m2']);
});

test('page: saving an untouched form sends nothing; lifting local-only asks first', async (t) => {
  const s = await screen(t);
  const before = s.text();
  await s.press('Düzenle', s.row('yerel'));
  await s.press('Kaydet');
  assert.match(s.main.textContent, /Değişiklik yok/);
  const local = s.boxes()[1];
  assert.equal(local.checked, true);
  local.checked = false;
  await s.press('Kaydet');
  await s.press('Vazgeç');
  assert.equal(s.posts().length, 0);
  assert.equal(s.text(), before);
  await s.press('Kaydet');
  await s.press('Kilidi kaldır ve kaydet');
  assert.deepEqual(s.posts().map((r) => r.body), [{ name: 'yerel', noLocalOnly: true }]);
  assert.equal(s.disk().aliasPolicy, undefined);
});

test('page: a paid leg shows the server\'s reason and is written only after the consent button', async (t) => {
  const s = await screen(t);
  const before = s.text();
  await s.press('Yeni takma ad');
  const name = s.form().all('input')[0];
  name.value = 'ucuz';
  s.addLeg('kilo-gateway/m1');
  await s.press('Kaydet');
  assert.match(s.main.textContent, /ucuz zaten var/);
  name.value = 'yeni';
  await s.press('Kaydet');
  assert.match(s.main.textContent, /kilo-gateway\/m1: adapter "kilo-gateway" is explicit-only/);
  assert.match(s.main.textContent, /adapter "kilo-gateway" is a paid source — a request to this alias can spend money on it/);
  assert.equal(s.text(), before);
  await s.press('Onaylıyorum, ekle');
  assert.deepEqual(s.disk().aliases.yeni, ['kilo-gateway/m1']);
  assert.match(s.row('yeni').textContent, /ÜCRETLİ/);

  await s.press('Sil', s.row('yeni'));
  assert.ok(s.disk().aliases.yeni, 'a delete asks first');
  await s.press('Sil', s.main.all('div').find((d) => d.className === 'ask'));
  assert.equal(s.disk().aliases.yeni, undefined);
  assert.match(s.main.textContent, /yeni silindi/);
});

test('page: "Dene" shows the target, and says so when the classifier would decide', async (t) => {
  const s = await screen(t);
  const text = s.main.all('textarea')[0];
  text.value = 'kısa';
  await s.press('Dene');
  assert.match(s.main.textContent, /Hedef: free\/m1Katman: simple · gerekçe: rule:kisa/);
  assert.doesNotMatch(s.main.textContent, /Hiçbir kural tutmadı/);
  text.value = 'x'.repeat(60);
  await s.press('Dene');
  assert.match(s.main.textContent, /Hedef: free\/m2.*Hiçbir kural tutmadı/);
  assert.equal(s.asked(), 0);
});
