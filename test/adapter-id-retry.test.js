/**
 * FAB-4872: an adapter id travels in a 402 refusal body, and opencode 1.19.5 retries an answer
 * whose text matches one of its retry patterns. keysmith replaces such an id with "source" in the
 * body, but a name like "rate-limit" is still a trap: this file guards the ids we ship, and
 * `keysmith doctor` flags one a user configures.
 *
 * The ids come from the shipped profiles and examples/config.json, never from the live config
 * (~/.config/keysmith/config.json): a test must not read the machine it runs on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CLI_PROFILES, DECISION_PROFILES, HTTP_PROFILES, PROFILE_ALIASES, profileNames } from '../src/profiles.js';
import { CLIENT_RETRYABLE_TEXT, matchesClientRetryText } from '../src/retry-text.js';
import { HANG_GUARD_MS } from './run-cli.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const EXAMPLE_CONFIG = fileURLToPath(new URL('../examples/config.json', import.meta.url));

/** Every adapter id a shipped profile or the example config can put into a live config. */
function shippedIds() {
  const ids = new Set(profileNames());
  for (const [alias, canonical] of Object.entries(PROFILE_ALIASES)) {
    ids.add(alias);
    ids.add(canonical);
  }
  const example = JSON.parse(fs.readFileSync(EXAMPLE_CONFIG, 'utf8'));
  for (const id of Object.keys(example.adapters || {})) ids.add(id);
  return [...ids];
}

test('the shipped adapter ids never match a client retry pattern', () => {
  const ids = shippedIds();
  assert.ok(ids.length >= 20, `the shipped profile set is loaded (${ids.length} ids)`);
  for (const id of ids) {
    assert.equal(
      matchesClientRetryText(id),
      false,
      `shipped adapter id ${JSON.stringify(id)} matches a client retry pattern: a 402 body replaces it with "source" and the name is unsafe on its own`,
    );
  }
  // A positive control: the loop above is only meaningful while the pattern that names the
  // problem still fires. If this turns green, the guard has gone blind.
  assert.equal(matchesClientRetryText('rate-limit'), true, 'the pattern list must still flag "rate-limit"');
  assert.ok(CLIENT_RETRYABLE_TEXT.length > 0, 'the shared list is not empty');
});

function sandbox() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-adapter-id-'));
  const config = path.join(home, '.config', 'keysmith', 'config.json');
  fs.mkdirSync(path.dirname(config), { recursive: true, mode: 0o700 });
  const key = 'ks_FAKE-EXAMPLE-' + crypto.randomBytes(12).toString('base64url');
  fs.writeFileSync(config, JSON.stringify({ host: '127.0.0.1', port: 0, auth: { enabled: true, keys: [key] }, adapters: {}, aliases: {} }), { mode: 0o600 });
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data') };
  for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'KEYSMITH_VERBOSE']) delete env[k];
  const write = (cfg) => fs.writeFileSync(config, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  return { home, write, env };
}

test('keysmith doctor flags a configured adapter id that matches, and stays quiet for the shipped ones', () => {
  const { home, write, env } = sandbox();
  try {
    write({
      host: '127.0.0.1',
      port: 0,
      auth: { enabled: true, keys: ['ks_FAKE-EXAMPLE-' + crypto.randomBytes(12).toString('base64url')] },
      adapters: {
        'rate-limit': { ...HTTP_PROFILES.openai, disabled: true },
        opencode: { ...CLI_PROFILES.opencode, disabled: true },
        openai: { ...HTTP_PROFILES.openai, disabled: true },
        ollama: { ...HTTP_PROFILES.ollama, disabled: true },
      },
      aliases: {},
    });
    const r = spawnSync(process.execPath, [CLI, 'doctor'], { env, encoding: 'utf8', timeout: HANG_GUARD_MS });
    const all = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 0, all);
    assert.match(all, /!\s+rate-limit\s+id warning\s+.*rename the adapter/, 'doctor warns about the unsafe id');
    for (const id of ['opencode', 'openai', 'ollama']) {
      assert.doesNotMatch(all, new RegExp(`!\\s+${id}\\s+id warning`), `doctor must not warn about the shipped id ${JSON.stringify(id)}`);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('the shipped profile modules still expose the ids this guard reads', () => {
  assert.ok(Object.keys(CLI_PROFILES).length > 0);
  assert.ok(Object.keys(HTTP_PROFILES).length > 0);
  assert.ok(Object.keys(DECISION_PROFILES).length > 0);
});
