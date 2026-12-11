import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Compute the arithmetic median of a non-empty array of numbers. */
export function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Aggregate timing runs into top-10 slowest files by median ms and same-commit flakes. */
export function analyzeRuns(runs) {
  const durationsByFile = new Map();
  const commitResults = new Map();

  for (const run of runs) {
    if (!run || typeof run !== 'object' || !run.files || typeof run.files !== 'object') continue;
    const commit = typeof run.commit === 'string' && run.commit ? run.commit : null;

    for (const [file, stats] of Object.entries(run.files)) {
      if (!stats || typeof stats !== 'object') continue;

      const ms = Number(stats.ms);
      if (Number.isFinite(ms)) {
        let list = durationsByFile.get(file);
        if (!list) {
          list = [];
          durationsByFile.set(file, list);
        }
        list.push(ms);
      }

      if (commit) {
        const key = `${file}\0${commit}`;
        let counts = commitResults.get(key);
        if (!counts) {
          counts = { file, commit, failRuns: 0, passRuns: 0 };
          commitResults.set(key, counts);
        }
        if (Number(stats.fail) > 0) {
          counts.failRuns += 1;
        } else {
          counts.passRuns += 1;
        }
      }
    }
  }

  const slowest = [];
  for (const [file, values] of durationsByFile.entries()) {
    slowest.push({
      file,
      medianMs: median(values),
      runs: values.length,
    });
  }
  slowest.sort((a, b) => (b.medianMs - a.medianMs) || a.file.localeCompare(b.file));

  const flaky = [];
  for (const entry of commitResults.values()) {
    if (entry.failRuns > 0 && entry.passRuns > 0) {
      flaky.push(entry);
    }
  }
  flaky.sort((a, b) => a.file.localeCompare(b.file) || a.commit.localeCompare(b.commit));

  return {
    slowest: slowest.slice(0, 10),
    flaky,
  };
}

/** Format slowest and flaky summaries as human-readable text. */
export function formatReport({ slowest, flaky }) {
  const lines = ['slowest (median ms):'];
  if (slowest.length === 0) {
    lines.push('  (no runs)');
  } else {
    for (const entry of slowest) {
      const unit = entry.runs === 1 ? 'run' : 'runs';
      lines.push(`  ${entry.medianMs.toFixed(1).padStart(7)} ms  ${entry.file} (${entry.runs} ${unit})`);
    }
  }

  if (flaky.length === 0) {
    lines.push('flaky: none');
  } else {
    for (const item of flaky) {
      lines.push(
        `flaky: ${item.file} (commit ${item.commit}: ${item.failRuns} fail, ${item.passRuns} pass)`,
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inputPath = process.argv[2]
    ? path.resolve(process.cwd(), process.argv[2])
    : path.join(REPO_ROOT, '.tmp', 'test-timing.jsonl');

  if (!fs.existsSync(inputPath)) {
    process.stderr.write(`timing log not found: ${inputPath}\n`);
    process.exit(1);
  }

  const rawLines = fs.readFileSync(inputPath, 'utf8').split('\n');

  const runs = [];
  for (const [index, line] of rawLines.entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      runs.push(JSON.parse(trimmed));
    } catch (error) {
      process.stderr.write(`skipping malformed timing line ${index + 1}: ${error.message}\n`);
    }
  }
  process.stdout.write(formatReport(analyzeRuns(runs)));
}
