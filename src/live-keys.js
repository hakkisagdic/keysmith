/**
 * Keys that change while the gateway runs.
 *
 * A `{file:…}`, `{json:…#…}` or `{dotenv:…#…}` reference names a file somebody else writes: a CLI that
 * keeps its sign-in there puts a new, short-lived token in it every so often. The gateway used to read
 * it once, when it built the adapter, and went on sending the old token until a restart. It now looks at
 * the file (one `stat`) before each request it serves and takes the new key when the file changed.
 *
 * Traycer's own client is the only one that can renew its token, and it does so only while something of
 * Traycer's runs. RENEWERS names the program that owns such a file: when the provider answers 401 to the
 * key in it, that program is asked once to renew its sign-in, and the file is read again. The table is
 * code and not config, so no config entry can name a program to run here.
 *
 * Nothing in this file returns, logs or keeps a key.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { which } from './cli-adapter.js';
import { expand, resolveSecret } from './config.js';
import { agentCleanEnv } from './util.js';

/** How soon a program that did not bring a key the provider takes is asked again. */
export const RENEW_GAP_MS = 5 * 60_000;
const RENEW_TIMEOUT_MS = 15_000;

/**
 * Reference -> the program that keeps the file, and what its owner runs to sign in again. `traycer whoami`
 * checks the stored sign-in and renews it when it ran out (docs.traycer.ai/cli/commands), under the file's
 * own lock.
 */
const RENEWERS = new Map([
  ['{json:~/.traycer/cli/credentials#token}', { argv: ['~/.traycer/cli/bin/traycer', 'whoami'], signIn: 'traycer login' }],
]);

const keyRef = (raw) => raw?.apiKey ?? raw?.key ?? null;
const headerRefs = (raw) => (raw?.headers && typeof raw.headers === 'object' && !Array.isArray(raw.headers) ? raw.headers : {});

/** The program behind an adapter's key, `{ argv, signIn }`, or null. */
export function renewerOf(raw) {
  return RENEWERS.get(keyRef(raw)) || null;
}

/** The file one reference reads, or null for a literal, `{env:…}` or `{exec:…}`. */
function refFile(ref) {
  const m = typeof ref === 'string' && ref.match(/^\{(file|json|dotenv):([\s\S]*)\}$/);
  if (!m) return null;
  const [, kind, arg] = m;
  if (kind === 'file') return expand(arg);
  return expand(kind === 'json' ? arg.split('#')[0] : arg.slice(0, Math.max(0, arg.lastIndexOf('#'))));
}

/**
 * What the files behind an adapter's key and header references look like now, as one text to compare with
 * an earlier one, or null when it has none. Take it before the files are read: a write in between then
 * shows as a change.
 */
export const keyStamp = (raw) => stampOfRefs([keyRef(raw), ...Object.values(headerRefs(raw))]);

/** The same for any list of references. */
export function stampOfRefs(refs) {
  const files = [...new Set(refs.map(refFile).filter(Boolean))];
  if (!files.length) return null;
  return files
    .map((f) => {
      try {
        const st = fs.statSync(f);
        return `${f} ${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
      } catch (e) {
        return `${f} ${e.code || 'unreadable'}`;
      }
    })
    .join('\n');
}

/**
 * Whether two instances of one source ask another account, or another address: what the one was refused for
 * then says nothing of the other. Of a CLI it is in its `env`, compared as it is written.
 */
export const otherAccount = (a, b) => ['_apiKey', 'headers', 'baseUrl', 'env'].some((k) => !isDeepStrictEqual(a[k] ?? null, b[k] ?? null));

/**
 * What the files behind an adapter's references hold now: `{ key, headers, missing }`. Only files are read:
 * an `{exec:…}` command runs, and an `{env:…}` or a key's `apiKeyEnv` counts, when the adapter is built. A
 * file that is gone or empty, or a store that does not parse, gives nothing and is named in `missing`: what is in use stays.
 */
export function readKeyFiles(raw) {
  const missing = [];
  const read = (name, ref) => {
    if (!refFile(ref)) return null;
    let value = null;
    try {
      value = resolveSecret(ref);
    } catch {}
    if (!value) missing.push(name);
    return value || null;
  };
  const key = read('apiKey', keyRef(raw));
  const headers = {};
  for (const [name, ref] of Object.entries(headerRefs(raw))) {
    const value = read(`header ${name}`, ref);
    if (value) headers[name] = value;
  }
  return { key, headers, missing };
}

/** Whether building the adapter runs a command (`{exec:…}`, a Keychain read): that is never done for a request. */
export function runsCommand(raw) {
  return [keyRef(raw), ...Object.values(headerRefs(raw))].some((ref) => typeof ref === 'string' && ref.startsWith('{exec:'));
}

/** Whether building the adapter reads something that can change while the gateway runs: a file, or what a command prints. */
export function readsSecret(raw) {
  return runsCommand(raw) || keyStamp(raw) !== null;
}

/** Run a renewer to its end, or for 15 s. Its output names the account, so it is not read. */
export function runRenewer({ argv: [bin, ...args] }, { timeoutMs = RENEW_TIMEOUT_MS } = {}) {
  const prog = which(expand(bin));
  if (!prog) return Promise.resolve(false);
  return new Promise((resolve) => {
    const child = spawn(prog, args, { shell: false, stdio: 'ignore', env: agentCleanEnv(), timeout: timeoutMs, killSignal: 'SIGKILL' });
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}
