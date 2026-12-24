import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PROFILE_ALIASES, profileNames } from '../src/profiles.js';
import { opencodeRetries } from './opencode-retry.js';
import { HANG_GUARD_MS } from './run-cli.js';

function assertSafeIds(ids) {
  for (const id of ids) {
    assert.equal(opencodeRetries(402, id), false, `shipped adapter id ${JSON.stringify(id)} matches a client retry pattern`);
  }
}

test('shipped profiles and the example configuration use non-retryable adapter IDs', () => {
  const example = JSON.parse(fs.readFileSync(new URL('../examples/config.json', import.meta.url), 'utf8'));
  const ids = Object.keys(example.adapters);
  assert.ok(ids.length > 0);
  assertSafeIds(new Set([...profileNames(), ...Object.keys(PROFILE_ALIASES), ...Object.values(PROFILE_ALIASES), ...ids]));
  assert.throws(() => assertSafeIds([...ids, 'rate-limit']), /shipped adapter id "rate-limit" matches/);
});

test('doctor prints one warning for a configured adapter ID that clients retry', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-adapter-id-'));
  t.after(() => fs.promises.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }).catch(() => {}));
  const config = path.join(home, 'config.json');
  const adapter = { kind: 'http', baseUrl: 'http://127.0.0.1:1/v1', apiKey: false, disabled: true };
  fs.writeFileSync(config, JSON.stringify({
    auth: { enabled: false },
    adapters: { 'rate-limit': adapter, ordinary: adapter },
  }));
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const env = { ...process.env, HOME: home, KEYSMITH_CONFIG: config, KEYSMITH_DATA: path.join(home, 'data'), XDG_CONFIG_HOME: home, XDG_DATA_HOME: home };
  const r = spawnSync(process.execPath, [cli, 'doctor'], { env, encoding: 'utf8', timeout: HANG_GUARD_MS });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.match(/!\s+rate-limit\s+id warning.*rename the adapter/g)?.length, 1);
  assert.doesNotMatch(r.stdout, /ordinary\s+id warning/);
});
