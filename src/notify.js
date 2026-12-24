/**
 * `notify` in the config: a command keysmith runs when a source stops, recovers, or a caller keeps
 * asking for one that is stopped (src/circuit-breaker.js). Off when absent.
 *
 *   "notify": { "command": ["/path/to/prog", "arg"], "timeoutMs": 10000 }
 *
 * The command is run without a shell, with the event as one JSON line on its stdin and nothing of
 * it in its arguments, which every user of the machine can list. An event holds a source's name,
 * counts, a status number and times, and for `caller_keeps_asking` the label of the key: never an
 * error text, a prompt, an answer, a key or a header.
 *
 * It runs beside the request, never in it: nothing waits for it, and one that fails, hangs or does
 * not exist is a log line, once until a notice gets through again.
 */
import { spawn } from 'node:child_process';

export const NOTIFY_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 600_000;
const FIELDS = ['event', 'adapter', 'failures', 'lastStatus', 'until', 'label', 'count'];
/** What the command gets of the gateway's environment: enough to find programs and a desktop session, no credential. */
const ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY'];

/** `{ command, timeoutMs, error }`; `command` is null when notices are off. A bad value is off, with `error` for doctor. */
export function resolveNotifyConfig(raw) {
  const off = (error = null) => ({ command: null, timeoutMs: NOTIFY_TIMEOUT_MS, error: error && `${error} — no notice is sent` });
  if (raw == null) return off();
  if (typeof raw !== 'object' || Array.isArray(raw)) return off('notify must be an object, e.g. {"command": ["/path/to/prog"], "timeoutMs": 10000}');
  const unknown = Object.keys(raw).find((k) => !['command', 'timeoutMs'].includes(k));
  if (unknown) return off(`notify has an unknown field "${unknown}"`);
  const { command, timeoutMs = NOTIFY_TIMEOUT_MS } = raw;
  if (!Array.isArray(command) || !command.length || !command.every((a) => typeof a === 'string' && !a.includes('\0')) || !command[0].trim()) {
    return off('notify.command must be a list of strings, the program first');
  }
  if (command[0].startsWith('~')) return off('notify.command needs the full path of its program: no shell runs it, so "~" is not expanded');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) return off(`notify.timeoutMs must be a whole number of milliseconds, 1 to ${MAX_TIMEOUT_MS}`);
  return { command: [...command], timeoutMs, error: null };
}

export class Notifier {
  /** `getCfg()` is asked for each event, so a reloaded `notify` holds for the next one. */
  constructor({ getCfg = () => null, log = () => {} } = {}) {
    this.getCfg = getCfg;
    this.log = log;
    this.failing = false;
  }

  /** Send `event` and return at once. Never throws. */
  send(event) {
    const { command, timeoutMs } = resolveNotifyConfig(this.getCfg());
    if (!command) return;
    const line = `${JSON.stringify(Object.fromEntries(FIELDS.filter((k) => event[k] !== undefined).map((k) => [k, event[k]])))}\n`;
    // After the caller's own work: starting a process blocks for a moment.
    setImmediate(() => this._run(command, timeoutMs, line));
  }

  _run([prog, ...args], timeoutMs, line) {
    let ended = false;
    let timer = null;
    const end = (why) => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      // Only a code or a number: what the command printed is not read, and its path is the operator's.
      if (why && !this.failing) this.log(`! notify: the command ${why}; notices may be lost (said once until one gets through)`);
      this.failing = !!why;
    };
    try {
      const env = Object.fromEntries(ENV.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
      // Its own process group, so a command that started another is stopped whole.
      const child = spawn(prog, args, { shell: false, detached: true, stdio: ['pipe', 'ignore', 'ignore'], env });
      timer = setTimeout(() => {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {}
        end(`did not finish in ${timeoutMs} ms and was stopped`);
      }, timeoutMs);
      child.on('error', (e) => end(`could not be run (${e.code || 'unknown error'})`));
      child.on('exit', (code, sig) => end(code === 0 ? null : `ended with ${sig ? `signal ${sig}` : `exit code ${code}`}`));
      child.stdin.on('error', () => {}); // a command that does not read its stdin
      child.stdin.end(line);
      // A notice never keeps the process alive.
      timer.unref();
      child.unref();
    } catch (e) {
      end(`could not be run (${e.code || 'unknown error'})`);
    }
  }
}
