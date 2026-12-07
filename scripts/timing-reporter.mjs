import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_ROOT = (() => {
  try {
    return fs.realpathSync(REPO_ROOT);
  } catch {
    return REPO_ROOT;
  }
})();

/** Convert an event file path to a forward-slashed path relative to the repo root. */
function toRepoRelative(rawFile) {
  const abs = path.isAbsolute(rawFile) ? rawFile : path.resolve(process.cwd(), rawFile);
  let rel = path.relative(REPO_ROOT, abs);
  if (rel.startsWith('..')) {
    const realRel = path.relative(REAL_ROOT, abs);
    if (!realRel.startsWith('..')) rel = realRel;
  }
  return rel.split(path.sep).join('/');
}

/** Return the short git commit hash for cwd, or null if unavailable. */
function readShortCommit(cwd) {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

/** Node test-runner reporter emitting one JSONL summary line per test run. */
export default async function* timingReporter(source) {
  const byFile = new Map();

  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    if (event.data?.nesting !== 0) continue;
    if (!event.data?.file) continue;

    const rel = toRepoRelative(event.data.file);
    let entry = byFile.get(rel);
    if (!entry) {
      entry = { ms: 0, pass: 0, fail: 0 };
      byFile.set(rel, entry);
    }

    const duration = Number(event.data?.details?.duration_ms);
    if (Number.isFinite(duration) && duration >= 0) {
      entry.ms += duration;
    }

    if (event.type === 'test:pass') {
      entry.pass += 1;
    } else {
      entry.fail += 1;
    }
  }

  const files = {};
  for (const key of [...byFile.keys()].sort()) {
    const entry = byFile.get(key);
    files[key] = {
      ms: Math.round(entry.ms * 1000) / 1000,
      pass: entry.pass,
      fail: entry.fail,
    };
  }

  const record = {
    at: new Date().toISOString(),
    commit: readShortCommit(REPO_ROOT),
    node: process.version,
    files,
  };

  yield `${JSON.stringify(record)}\n`;
}
