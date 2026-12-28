/** What `npm publish` would upload, and the workflow that does it. No network: a dry run with its own npm cache. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

function packedFiles() {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-pack-'));
  try {
    const out = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, npm_config_cache: cache, npm_config_offline: 'true', npm_config_update_notifier: 'false' },
    }));
    // The publish job runs the newest npm, so do not depend on the list being an array.
    const entry = Object.values(out).find((value) => Array.isArray(value?.files));
    assert.ok(entry, 'npm pack names the files');
    return entry.files.map((file) => file.path);
  } finally {
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

test('the package has the command, the docs and the licence, and no internal file', () => {
  const files = packedFiles();
  for (const file of ['package.json', 'src/cli.js', 'README.md', 'LICENSE', 'docs/adapters.md']) {
    assert.ok(files.includes(file), file);
  }
  assert.deepEqual(files.filter((file) => /^(docs\/is|test|notes)\/|(^|\/)\.polyctl/.test(file)), []);
});

test('package.json, package-lock.json and the newest CHANGELOG release name one version', () => {
  const { version } = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  const newest = read('CHANGELOG.md').match(/^## \[(\d[^\]]*)\] - \d{4}-\d{2}-\d{2}$/m);
  assert.equal(newest?.[1], version);
});

test('publish.yml runs on a version tag only and uses no stored secret', () => {
  const workflow = read('.github/workflows/publish.yml');
  const on = workflow.match(/^on:\n((?:[ \t].*\n)+)/m);
  assert.equal(on?.[1], "  push:\n    tags: ['v*']\n");
  assert.doesNotMatch(workflow, /secrets\./i);
});
