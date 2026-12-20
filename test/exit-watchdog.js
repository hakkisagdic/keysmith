import fs from 'node:fs';
import path from 'node:path';

const SCRIPT_RE = /\.(?:js|mjs|cjs)$/;
const NODE_OPTION_RE = /^--[^=]*$/;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

const KEY_NAME = '(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|COOKIE|SESSION)';
const NAME_CHARS = '[A-Za-z0-9_.-]';
const VALUE = `(?:'[^']*'?|"[^"]*"?|[^\\s"',;]+)`;
const ASSIGN_RE = new RegExp(`(${NAME_CHARS}*${KEY_NAME}${NAME_CHARS}*=)${VALUE}`, 'gi');
const FLAG_RE = new RegExp(`(--${NAME_CHARS}*${KEY_NAME}${NAME_CHARS}*\\s+)${VALUE}`, 'gi');
const BEARER_RE = new RegExp(`(Bearer\\s+)${VALUE}`, 'gi');

export function mask(text) {
  let out = String(text);
  out = out.replace(ASSIGN_RE, '$1[gizli]');
  out = out.replace(FLAG_RE, '$1[gizli]');
  out = out.replace(BEARER_RE, '$1[gizli]');
  out = out.replace(/[^\s"',;]*(?:FAKE|EXAMPLE)[^\s"',;]*/gi, '[gizli]');
  out = out.replace(/(?<![A-Za-z0-9])sk[-_][A-Za-z0-9_\-./+=]*/gi, '[gizli]');
  out = out.replace(/[A-Za-z0-9_+/=-]{24,}/g, '[gizli]');
  return out;
}

function formatScriptPath(script) {
  const cwd = process.cwd();
  const rel = path.relative(cwd, path.resolve(cwd, script));
  if (rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return rel;
  return path.basename(script);
}

export function formatSpawnargs(args) {
  if (!Array.isArray(args) || args.length === 0) return '';
  let scriptIndex = -1;
  for (let i = 1; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (NODE_OPTION_RE.test(arg)) continue;
    if (SCRIPT_RE.test(arg)) scriptIndex = i;
    break;
  }
  const parts = [path.basename(String(args[0]))];
  if (scriptIndex !== -1) parts.push(formatScriptPath(String(args[scriptIndex])));
  const maskedCount = args.length - 1 - (scriptIndex === -1 ? 0 : 1);
  for (let i = 0; i < maskedCount; i += 1) parts.push('[gizli]');
  return parts.join(' ');
}

export function describeHandle(handle) {
  const name = handle?.constructor?.name || 'Handle';
  const parts = [];
  try {
    if (typeof handle?.address === 'function') {
      const addr = handle.address();
      if (addr && typeof addr === 'object') {
        if (addr.port !== undefined) parts.push(`port=${addr.port}`);
        if (addr.address !== undefined) {
          const loopback = LOOPBACK.has(String(addr.address).toLowerCase());
          parts.push(`address=${loopback ? addr.address : '[gizli]'}`);
        }
      } else if (addr !== null && addr !== undefined) {
        parts.push(`address=${mask(path.basename(String(addr)))}`);
      }
    }
    if (handle?.localPort !== undefined && handle?.localPort !== null) parts.push(`localPort=${handle.localPort}`);
    if (handle?.remotePort !== undefined && handle?.remotePort !== null) parts.push(`remotePort=${handle.remotePort}`);
    if (handle?.pid !== undefined && handle?.pid !== null) parts.push(`pid=${handle.pid}`);
    if (Array.isArray(handle?.spawnargs) && handle.spawnargs.length) {
      parts.push(`spawnargs=${formatSpawnargs(handle.spawnargs)}`);
    }
  } catch (err) {
    parts.push(`(unreadable: ${mask(err?.message || err)})`);
  }
  return parts.length ? `${name} ${parts.join(' ')}` : name;
}

export function exitWatchdogReport({ ms, label }) {
  const lines = [];
  lines.push(`EXIT-WATCHDOG ${label}: the process did not exit ${ms} ms after its cleanup; open handles:`);
  for (const entry of process.getActiveResourcesInfo()) lines.push(`  resource ${mask(entry)}`);
  const handles = typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : [];
  for (const handle of handles) lines.push(`  handle ${describeHandle(handle)}`);
  return lines.join('\n') + '\n';
}

export function armExitWatchdog({ ms = 20_000, label = 'test' } = {}) {
  const timer = setTimeout(() => {
    fs.writeSync(2, exitWatchdogReport({ ms, label }));
    process.exit(1);
  }, ms);
  timer.unref();
  return timer;
}
