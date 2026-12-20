import fs from 'node:fs';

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

function describeHandle(handle) {
  const name = handle?.constructor?.name || 'Handle';
  const parts = [];
  try {
    if (typeof handle?.address === 'function') {
      const addr = handle.address();
      if (addr && typeof addr === 'object') {
        if (addr.address !== undefined) parts.push(`address=${mask(addr.address)}`);
        if (addr.port !== undefined) parts.push(`port=${addr.port}`);
      } else if (addr !== null && addr !== undefined) {
        parts.push(`address=${mask(addr)}`);
      }
    }
    if (handle?.localPort !== undefined && handle?.localPort !== null) parts.push(`localPort=${handle.localPort}`);
    if (handle?.remotePort !== undefined && handle?.remotePort !== null) parts.push(`remotePort=${handle.remotePort}`);
    if (handle?.pid !== undefined && handle?.pid !== null) parts.push(`pid=${handle.pid}`);
    if (Array.isArray(handle?.spawnargs) && handle.spawnargs.length) {
      parts.push(`spawnargs=${mask(handle.spawnargs.join(' '))}`);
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
