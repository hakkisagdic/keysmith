/**
 * keysmith's CLI (src/cli.js) as a child process, for tests.
 *
 * `runCli` is asynchronous on purpose. A test whose gateway runs in the test's own process must
 * not stop that process while it holds a keep-alive connection to it: spawnSync blocks the event
 * loop, the server's keepAliveTimeout (5 s) runs out meanwhile, and the next fetch, sent on the
 * pooled socket before either end has seen the close, is reset (ECONNRESET). Awaited, the loop
 * keeps running and the close is seen as it happens.
 *
 * `HANG_GUARD_MS` is the kill a run gets if it hangs. It is no time budget — no test measures how
 * long the CLI takes, only what it did — so it sits far above a loaded machine's start-up.
 */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
export const HANG_GUARD_MS = 180_000;

/** `node src/cli.js ...args`: resolves `{ status, signal, stdout, stderr }`, as spawnSync returns. */
export function runCli(args, { env = process.env, input = '', timeoutMs = HANG_GUARD_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    const guard = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(guard);
      reject(e);
    });
    child.on('close', (status, signal) => {
      clearTimeout(guard);
      resolve({ status, signal, stdout, stderr });
    });
    child.stdin.end(input);
  });
}
