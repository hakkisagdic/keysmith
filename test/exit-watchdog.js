import fs from 'node:fs';

const KEY_NAME = '(?:KEY|TOKEN|SECRET|PASSWORD|AUTH)';
const SECRET_TOKEN = /[^\s"',;]+/;

export function mask(text) {
  let out = String(text);
  out = out.replace(new RegExp(`([A-Za-z0-9_.-]*${KEY_NAME}[A-Za-z0-9_.-]*=)${SECRET_TOKEN.source}`, 'gi'), '$1[gizli]');
  out = out.replace(new RegExp(`(--[A-Za-z0-9-]*${KEY_NAME}[A-Za-z0-9-]*\\s+)${SECRET_TOKEN.source}`, 'gi'), '$1[gizli]');
  out = out.replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[gizli]');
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
        if (addr.address !== undefined) parts.push(`address=${addr.address}`);
        if (addr.port !== undefined) parts.push(`port=${addr.port}`);
      } else if (addr !== null && addr !== undefined) {
        parts.push(`address=${addr}`);
      }
    }
    if (handle?.localPort !== undefined && handle?.localPort !== null) parts.push(`localPort=${handle.localPort}`);
    if (handle?.remotePort !== undefined && handle?.remotePort !== null) parts.push(`remotePort=${handle.remotePort}`);
    if (handle?.pid !== undefined && handle?.pid !== null) parts.push(`pid=${handle.pid}`);
    if (Array.isArray(handle?.spawnargs) && handle.spawnargs.length) {
      parts.push(`spawnargs=${handle.spawnargs.map((a) => mask(a)).join(' ')}`);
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
