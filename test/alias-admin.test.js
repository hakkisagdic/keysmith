/**
 * `src/alias-admin.js`: the alias rules `keysmith alias` and the panel share. The module edits a
 * document copy; the CLI writes it after. K4: the CLI's own output stays byte-for-byte the same.
 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyAliasEdit, AliasAdminError, AliasConfirmError, isPaidSource, legAdapter,
} from '../src/alias-admin.js';
import { runCli } from './run-cli.js';

let dir, cfgFile, dataDir, env;

const baseDoc = () => ({
  auth: { enabled: false },
  adapters: {
    free: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, costBasis: 'subscription', models: ['m1', 'm2'] },
    paid: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, costBasis: 'metered', models: ['m1'] },
    exp: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, explicitOnly: true, models: ['m1'] },
    tools: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, unsafeTools: true, models: ['m1'] },
    kilo: { kind: 'http', wire: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: false, costBasis: 'metered', reportsCost: true, explicitOnly: true, models: ['m1'] },
  },
  aliases: { ucuz: ['free/m1'] },
  aliasPolicy: {},
});

const write = (doc) => fs.writeFileSync(cfgFile, JSON.stringify(doc, null, 2), { mode: 0o600 });
const read = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
const cli = (...args) => runCli(args, { env });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-alias-admin-'));
  cfgFile = path.join(dir, 'config.json');
  dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  env = { ...process.env, HOME: dir, KEYSMITH_CONFIG: cfgFile, KEYSMITH_DATA: dataDir };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) delete env[k];
  write(baseDoc());
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

test('legAdapter and isPaidSource classify a leg and a source', () => {
  assert.equal(legAdapter('kilo/m1'), 'kilo');
  assert.equal(legAdapter('no-slash'), 'no-slash');
  const doc = baseDoc();
  assert.deepEqual(['free', 'paid', 'exp', 'kilo', 'nope'].map((id) => isPaidSource(doc, id)), [false, true, false, true, false]);
  // No cost basis written: a remote HTTP source is taken as paid, the way the source list shows it.
  doc.adapters.remote = { kind: 'http', baseUrl: 'https://upstream.invalid/v1' };
  assert.equal(isPaidSource(doc, 'remote'), true);
});

test('applyAliasEdit sets, reorders and drops legs without mutating the input', () => {
  const doc = baseDoc();
  const made = applyAliasEdit(doc, { name: 'yeni', legs: ['free/m1', 'free/m2'], localOnly: true });
  assert.deepEqual(made.doc.aliases.yeni, ['free/m1', 'free/m2']);
  assert.equal(made.doc.aliasPolicy.yeni.localOnly, true);
  assert.deepEqual(doc.aliases, { ucuz: ['free/m1'] }, 'the input is not mutated');

  const pre = applyAliasEdit(made.doc, { name: 'yeni', prepend: 'free/m2' });
  assert.deepEqual(pre.doc.aliases.yeni, ['free/m2', 'free/m1'], 'an existing leg moves to the front');

  const app = applyAliasEdit(pre.doc, { name: 'yeni', append: 'free/m1' });
  assert.deepEqual(app.doc.aliases.yeni, ['free/m2', 'free/m1']);

  const drop = applyAliasEdit(app.doc, { name: 'yeni', drop: 'free/m2' });
  assert.deepEqual(drop.doc.aliases.yeni, ['free/m1']);
  assert.equal(drop.result.changed, true);

  const listed = applyAliasEdit(drop.doc, { name: 'yeni' });
  assert.equal(listed.result.changed, false);
  assert.deepEqual(listed.result.chain, ['free/m1']);
});

test('a restriction named with drop, prepend or append is checked on every leg that stays', () => {
  const doc = baseDoc();
  doc.aliases.karma = ['free/m1', 'kilo/m1', 'free/m2'];
  doc.aliasPolicy.karma = { allowExplicitOnly: true };
  for (const edit of [{ drop: 'free/m2' }, { prepend: 'free/m2' }, { append: 'free/m1' }]) {
    const label = JSON.stringify(edit);
    assert.throws(() => applyAliasEdit(doc, { name: 'karma', ...edit, localOnly: true }), (e) => e.code === 3 && /^kilo\/m1: /.test(e.message), label);
    assert.throws(() => applyAliasEdit(doc, { name: 'karma', ...edit, noAllowExplicitOnly: true }), /^AliasAdminError: kilo\/m1: .*explicit-only/, label);
    assert.doesNotThrow(() => applyAliasEdit(doc, { name: 'karma', ...edit }), label);
  }
  // Dropping the leg that breaks the restriction is the way to set it.
  const freed = applyAliasEdit(doc, { name: 'karma', drop: 'kilo/m1', localOnly: true, noAllowExplicitOnly: true });
  assert.deepEqual(freed.doc.aliases.karma, ['free/m1', 'free/m2']);
  assert.deepEqual(freed.doc.aliasPolicy.karma, { localOnly: true });
  // With no restriction named, a dead leg elsewhere in the chain does not block the edit.
  doc.aliases.eski = ['yok/m1', 'free/m1', 'free/m2'];
  assert.deepEqual(applyAliasEdit(doc, { name: 'eski', drop: 'free/m2' }).doc.aliases.eski, ['yok/m1', 'free/m1']);
});

test('applyAliasEdit deletes the chain and its policy, and refuses a second delete', () => {
  const made = applyAliasEdit(baseDoc(), { name: 'sil', legs: ['free/m1'], allowExplicitOnly: true });
  assert.equal(made.doc.aliasPolicy.sil.allowExplicitOnly, true);
  const gone = applyAliasEdit(made.doc, { name: 'sil', delete: true });
  assert.equal(gone.result.deleted, true);
  assert.equal(gone.doc.aliases.sil, undefined);
  assert.equal(gone.doc.aliasPolicy?.sil, undefined);
  assert.throws(() => applyAliasEdit(gone.doc, { name: 'sil', delete: true }), /no alias named "sil"/);
});

test('applyAliasEdit refuses what the CLI refuses', () => {
  const doc = baseDoc();
  assert.throws(() => applyAliasEdit(doc, { name: 'a/b', legs: ['free/m1'] }), /cannot contain/);
  assert.throws(() => applyAliasEdit(doc, { name: 'free', legs: ['free/m1'] }), /is an adapter/);
  assert.throws(() => applyAliasEdit(doc, { name: 'x', legs: ['ucuz'] }), /aliases cannot nest/);
  assert.throws(() => applyAliasEdit(doc, { name: 'x', legs: ['free/m1', 'free/m1'] }), /named twice/);
  assert.throws(() => applyAliasEdit(doc, { name: 'x', legs: ['tools/m1'] }), /unsafeTools|can run commands/);
  assert.throws(() => applyAliasEdit(doc, { name: 'x', legs: ['yok/m1'] }), /no adapter named "yok"/);
  assert.throws(() => applyAliasEdit(doc, { name: 'ucuz', drop: 'free/m1' }), /no legs/);
  assert.doesNotThrow(() => applyAliasEdit(doc, { name: 'x', legs: ['yok/m1'], force: true }));
});

test('fromPanel needs confirm for a paid or explicit-only leg, and writes nothing without it', () => {
  const doc = baseDoc();
  assert.throws(
    () => applyAliasEdit(doc, { name: 'ucretli', legs: ['paid/m1'], fromPanel: true }),
    (e) => e instanceof AliasConfirmError && /paid source/.test(e.message),
  );
  assert.equal(doc.aliases.ucretli, undefined, 'a refused edit leaves the input alone');
  assert.throws(
    () => applyAliasEdit(doc, { name: 'expali', legs: ['exp/m1'], fromPanel: true }),
    (e) => e instanceof AliasConfirmError && /explicit-only/.test(e.message),
  );
  const paid = applyAliasEdit(doc, { name: 'ucretli', legs: ['paid/m1'], fromPanel: true, confirm: true });
  assert.deepEqual(paid.doc.aliases.ucretli, ['paid/m1']);
  const exp = applyAliasEdit(doc, { name: 'expali', legs: ['exp/m1'], fromPanel: true, confirm: true });
  assert.equal(exp.doc.aliasPolicy.expali.allowExplicitOnly, true);
});

test('K2: a paid, explicit-only source is refused with the CLI\'s own reason text', async () => {
  const before = fs.readFileSync(cfgFile, 'utf8');
  let panelError = null;
  try {
    applyAliasEdit(read(), { name: 'kiloali', legs: ['kilo/m1'], fromPanel: true });
  } catch (e) {
    panelError = e;
  }
  assert.ok(panelError instanceof AliasConfirmError);
  assert.equal(fs.readFileSync(cfgFile, 'utf8'), before, 'the refused panel edit wrote nothing');

  const refused = await cli('alias', 'kiloali', 'kilo/m1');
  assert.notEqual(refused.status, 0);
  const cliReason = refused.stderr.replace(/^keysmith: /, '').trim();
  assert.equal(panelError.message, cliReason, 'the panel shows the reason the CLI prints');
  assert.match(panelError.legs[0].reason, /is explicit-only.*is a paid source — a request to this alias can spend money/, 'the consent names the cost too');
});

test('K1: an edit through the module shows up in `keysmith alias` in the same order', async () => {
  const edited = applyAliasEdit(read(), { name: 'cheap-public', legs: ['free/m1'], fromPanel: true });
  const appended = applyAliasEdit(edited.doc, { name: 'cheap-public', append: 'free/m2', fromPanel: true });
  write(appended.doc);

  const listed = await cli('alias');
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(listed.stdout.includes('cheap-public free/m1  →  free/m2'), listed.stdout);

  const shown = await cli('alias', 'cheap-public');
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout.trim(), 'cheap-public free/m1  →  free/m2');
});

test('consent never makes an invalid leg valid, and never lifts a named restriction', () => {
  const doc = baseDoc();
  const panel = (spec) => () => applyAliasEdit(doc, { name: 'x', fromPanel: true, ...spec });
  const refusal = (re) => (e) => e instanceof AliasAdminError && !(e instanceof AliasConfirmError) && re.test(e.message);
  assert.throws(panel({ legs: ['tools/m1'] }), refusal(/can run commands/));
  assert.throws(panel({ legs: ['tools/m1'], confirm: true }), refusal(/can run commands/));
  assert.throws(panel({ legs: ['https://elsewhere.invalid/m1'], localOnly: true }), (e) => e.code === 3);
  assert.throws(panel({ legs: ['kilo/m1'], localOnly: true }), refusal(/reportsCost|metered|cost/i));
  assert.throws(panel({ legs: ['exp/m1'], confirm: true, noAllowExplicitOnly: true }), refusal(/no-allow-explicit-only/));
  doc.virtualModels = { x: {} };
  assert.throws(panel({ legs: ['free/m1'] }), refusal(/is a virtual model/));
});
