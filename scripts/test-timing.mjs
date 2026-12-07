import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputPath = process.env.TEST_TIMING_OUTPUT
  ? path.resolve(process.cwd(), process.env.TEST_TIMING_OUTPUT)
  : path.join(REPO_ROOT, '.tmp', 'test-timing.jsonl');

fs.mkdirSync(path.dirname(outputPath), { recursive: true });

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keysmith-test-timing-'));
const tempFile = path.join(tempDir, 'run.jsonl');
const reporterSpec = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'timing-reporter.mjs')).href;

let result;
try {
  result = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${reporterSpec}`,
      `--test-reporter-destination=${tempFile}`,
      ...process.argv.slice(2),
    ],
    { stdio: 'inherit' },
  );
} finally {
  if (fs.existsSync(tempFile)) {
    const raw = fs.readFileSync(tempFile, 'utf8').trim();
    if (raw) {
      fs.appendFileSync(outputPath, `${raw}\n`, 'utf8');
    }
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
}

if (result.signal) {
  process.exit(1);
}
process.exit(result.status ?? 1);
