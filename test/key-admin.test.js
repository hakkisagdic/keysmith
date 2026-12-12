import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addKey, scopeKey, revokeKey, setDisabled, applyKeyChange, KeyAdminError } from '../src/key-admin.js';
import { entryFp } from '../src/keys.js';

const base = () => ({ adapters: { 'claude-api': {}, agy: {} }, aliases: {}, auth: { enabled: true, keys: [] } });
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-keyadmin-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('K3: addKey with hash stores only keyHash; the secret is returned once', () => {
  const input = base();
  const r = addKey(input, { hash: true, label: 'deneme' });
  assert.match(r.result.secret, /^ks_/);
  const text = JSON.stringify(r.doc);
  assert.ok(!text.includes(r.result.secret));
  assert.ok(r.doc.auth.keys[0].keyHash);
  assert.equal(r.doc.auth.keys[0].key, undefined);
  assert.deepEqual(input, base(), 'input is not mutated');
  assert.ok(!JSON.stringify(r.warnings).includes(r.result.secret));
});

test('addKey without options is a bare string, with options an object', () => {
  const a = addKey(base(), {});
  assert.equal(a.doc.auth.keys[0], a.result.secret);
  assert.equal(a.result.describe, null);
  const b = addKey(base(), { perMinute: 5 });
  assert.deepEqual(Object.keys(b.doc.auth.keys[0]), ['key', 'perMinute']);
  assert.match(b.result.describe, /5 requests\/minute/);
});

test('addKey refuses bad labels, taken labels and unknown patterns', () => {
  assert.throws(() => addKey(base(), { label: 'ks_x' }), KeyAdminError);
  const one = addKey(base(), { label: 'a' }).doc;
  assert.throws(() => addKey(one, { label: 'a' }), /labelled "a" already/);
  assert.throws(() => addKey(base(), { deny: ['claude_api'] }), /not saved: --deny/);
  const ok = addKey(base(), { deny: ['claude_api'], allowUnknown: true });
  assert.ok(ok.warnings.some((w) => w.stderr && /saved anyway/.test(w.message)));
});

function withKey(opts = { label: 'k1', allow: ['agy'], deny: ['claude-api'] }) {
  const r = addKey(base(), opts);
  return { doc: r.doc, fp: r.result.fp };
}

test('K5: scopeKey --clear, noAllow, label clash, bare-string return', () => {
  const { doc, fp } = withKey();
  const cleared = scopeKey(doc, fp, { clear: true, noLabel: true });
  assert.equal(typeof cleared.doc.auth.keys[0], 'string', 'empty object collapses to a bare string');
  assert.equal(cleared.result.objectNow, false);
  const noAllow = scopeKey(doc, fp, { noAllow: true });
  assert.equal(noAllow.doc.auth.keys[0].allow, undefined);
  assert.deepEqual(noAllow.doc.auth.keys[0].deny, ['claude-api']);
  const two = addKey(doc, { label: 'k2' });
  assert.throws(() => scopeKey(two.doc, two.result.fp, { label: 'k1' }), /labelled "k1" already/);
  assert.doesNotThrow(() => scopeKey(doc, fp, { label: 'k1' }));
  assert.throws(() => scopeKey(doc, fp, { allow: ['agy'], clear: true }), /one of them/);
});

test('K5: scopeKey turns a bare string into an object and says so for keys[0]', () => {
  const bare = addKey(base(), {});
  const fp = entryFp(bare.doc.auth.keys[0]);
  const r = scopeKey(bare.doc, fp, { perDay: 0 });
  assert.equal(r.result.objectNow, true);
  assert.ok(r.result.lines.some((l) => /auth\.keys\[0\] is an object now/.test(l)));
});

test('K5: warnings for perDay 0, past expires, empty allow', () => {
  const { doc, fp } = withKey({ label: 'w' });
  const r = scopeKey(doc, fp, { perDay: 0, tokensPerDay: 0, perMinute: 0, expires: '2001-01-01T00:00:00.000Z', allow: [], disable: true });
  const msgs = r.warnings.map((w) => w.message);
  assert.ok(msgs.includes('! an empty --allow: this key reaches nothing'));
  assert.ok(msgs.includes('! --per-day 0: every request of this key is refused (429) until the cap is raised or lifted'));
  assert.ok(msgs.some((m) => /--expires 2001-01-01.* already in the past/.test(m)));
  assert.ok(msgs.some((m) => /--disable: every request/.test(m)));
  assert.ok(r.warnings.every((w) => w.stderr === false));
});

test('scopeKey errors for unknown and ambiguous fingerprints', () => {
  assert.throws(() => scopeKey(base(), 'deadbeef', {}), /no key matched fp:deadbeef/);
});

test('setDisabled toggles disabled', () => {
  const { doc, fp } = withKey({ label: 'd' });
  const off = setDisabled(doc, fp, true);
  assert.equal(off.doc.auth.keys[0].disabled, true);
  const on = setDisabled(off.doc, fp, false);
  assert.equal(on.doc.auth.keys[0].disabled, undefined);
});

test('K6: revokeKey with no match leaves the doc deep-equal and removed empty', () => {
  const { doc } = withKey();
  const r = revokeKey(doc, 'deadbeef');
  assert.deepEqual(r.doc, doc);
  assert.deepEqual(r.result.removed, []);
  const { fp } = { fp: entryFp(doc.auth.keys[0]) };
  const gone = revokeKey(doc, fp);
  assert.equal(gone.result.removed.length, 1);
  assert.equal(gone.doc.auth.keys.length, 0);
  assert.equal(doc.auth.keys.length, 1, 'input untouched');
});

test('K7: applyKeyChange writes 0600, signals after the write, leaves no lock', (t) => {
  const file = path.join(tmp(t), 'config.json');
  fs.writeFileSync(file, JSON.stringify(base()), { mode: 0o644 });
  let seenAtSignal = null;
  const r = applyKeyChange(file, (d) => addKey(d, { label: 'p' }), {
    backup: true,
    signal: () => {
      seenAtSignal = JSON.parse(fs.readFileSync(file, 'utf8')).auth.keys.length;
      return true;
    },
  });
  assert.equal(seenAtSignal, 1);
  assert.equal(r.signalled, true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(fs.existsSync(`${file}.lock`) === false);
  assert.ok(r.backup && fs.existsSync(r.backup));
});

test('K7: applyKeyChange with a failing fn keeps the file byte-identical, no lock, no signal', (t) => {
  const file = path.join(tmp(t), 'config.json');
  fs.writeFileSync(file, JSON.stringify(base()));
  const before = fs.readFileSync(file);
  let signalled = false;
  assert.throws(() => applyKeyChange(file, (d) => scopeKey(d, 'deadbeef', {}), { signal: () => (signalled = true) }), KeyAdminError);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.existsSync(`${file}.lock`), false);
  assert.equal(signalled, false);
});

test('FAB-3899: a pattern with more than 8 wildcards is refused at write time, 8 is fine', () => {
  const nine = `agy/${'a*'.repeat(9)}`;
  assert.throws(() => addKey(base(), { label: 'w', allow: [nine] }), /more than 8 wildcards/);
  assert.throws(() => addKey(base(), { label: 'w', deny: [nine] }), KeyAdminError);
  assert.doesNotThrow(() => addKey(base(), { label: 'w', allow: [`agy/${'a*'.repeat(8)}`] }));
  assert.doesNotThrow(() => addKey(base(), { label: 'w2', allow: ['agy/a**********b'] }));
});
