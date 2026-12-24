/**
 * The shutoff file: sources and routes closed whatever the config says.
 *
 *   { "closed": { "<adapter id | alias | virtual model>": { "reason": "…", "at": "<ISO time>" } } }
 *
 * It is a file of its own (closedSourcesPath) because the config is not always writable or readable
 * when a source has to stop: a running gateway keeps its last good config when the one on disk
 * breaks, and with it a source nobody can then disable. This file is checked whenever a source is
 * about to be used (one stat; read again only when it changed), so a change needs no restart.
 *
 *  - No file: nothing is closed.
 *  - A file that is there and cannot be read as the above is a refusal nobody can see the names of:
 *    every source that can spend money is closed (canSpend in src/gateway.js, a rule in the code and
 *    not in the config), and so is every name the last good read held. The rest keep answering.
 *
 * A request already sent to its source finishes. Batches are refused at submit; the status, results
 * and cancel of one already sent still work, since they start no spend.
 */
import fs from 'node:fs';
import path from 'node:path';
import { backupFile, takeLock, writeJsonAtomic } from './config-edit.js';
import { closedSourcesPath } from './paths.js';
import { LlmError } from './util.js';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Parse the file's text: the whole document, or a throw whose message never quotes the text. `key` holds its entries. */
function parseDoc(text, key) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error('it is not valid JSON');
  }
  const bad = !isObject(doc) || !Object.hasOwn(doc, key) || !isObject(doc[key]) || !Object.values(doc[key]).every(isObject);
  if (bad) throw new Error(`it is not { "${key}": { "<name>": { … } } }`);
  return doc;
}

/** The document in `file`, or null when there is no file. Throws, without contents or path, when it cannot be used. */
export function readDoc(file, key = 'closed') {
  let text;
  try {
    // A pipe or a device would block or never end; only a regular file (or a link to one) is read.
    if (!fs.statSync(file).isFile()) throw Object.assign(new Error(), { code: 'not a regular file' });
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    throw new Error(`it cannot be read (${e.code || 'unknown error'})`);
  }
  return parseDoc(text, key);
}

/**
 * The shutoff file of `cfg`: beside the config it was loaded from. A Gateway built in-process on a
 * config that came from no file has none, unless `$KEYSMITH_CLOSED_SOURCES` names one.
 */
export function closedSourcesFile(cfg) {
  return cfg?._path || process.env.KEYSMITH_CLOSED_SOURCES ? closedSourcesPath(cfg?._path) : null;
}

export class ClosedSources {
  constructor({ cfg = null, file = closedSourcesFile(cfg), log = () => {} } = {}) {
    this.file = file;
    this.log = log;
    this.stamp = undefined;
    this.state = { problem: null, closed: new Map() };
  }

  /** `{ problem, closed }`: why the file cannot be used (null when it can), and name -> entry. */
  read() {
    if (!this.file) return this.state;
    let stamp = null;
    try {
      const st = fs.statSync(this.file);
      stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch {}
    // Only a stat that answered is kept: "no file" and "cannot be read" are asked again each time.
    if (stamp !== null && stamp === this.stamp) return this.state;
    let next;
    try {
      const doc = readDoc(this.file);
      next = { problem: null, closed: new Map(Object.entries(doc?.closed || {})) };
      this.stamp = stamp;
    } catch (e) {
      next = { problem: e.message, closed: this.state.closed };
      this.stamp = undefined;
    }
    const was = this.state;
    this.state = next;
    if (next.problem) {
      if (next.problem !== was.problem) this.log(`! shutoff file ${path.basename(this.file)}: ${next.problem}; every source that can spend money is refused until it is repaired`);
    } else if (was.problem || [...next.closed.keys()].join('\n') !== [...was.closed.keys()].join('\n')) {
      this.log(`shutoff file ${path.basename(this.file)}: ${next.closed.size ? `closed: ${[...next.closed.keys()].join(', ')}` : 'nothing is closed'}`);
    }
    return next;
  }

  /** Why `name` is refused now, or null. `spends()` is asked only while the file cannot be used. */
  why(name, spends = () => false) {
    const { problem, closed } = this.read();
    if (closed.has(name)) return 'is closed';
    if (problem && spends()) return 'is closed: the shutoff file cannot be read, so every source that can spend money is refused';
    return null;
  }
}

/**
 * The refusal of a closed source or route: a 403 like a paused source's (gateway.js pausedError),
 * not the 503 of a disabled one — clients retry a 503, and waiting opens nothing. It says neither
 * the reason in the file nor where the file is.
 */
export function closedSourceError(kind, name, why) {
  return new LlmError(`${kind} "${name}" ${why}`, {
    status: 403,
    type: 'permission_error',
    provider: kind === 'adapter' ? name : null,
    code: 'source_closed',
  });
}

/**
 * Change the file under a lock, through a temp file and a rename, 0600. A file that cannot be used
 * is refused, because writing over it would drop entries nobody can read; `force` replaces it, after
 * a dated copy when it can be copied. Returns `{ result, replaced, backup }`. The stop file
 * (src/stopped-sources.js) is written by it too, its entries under another `key`. `waitMs`: how long
 * another writer is waited for (takeLock).
 */
export function editDoc(file, force, change, key = 'closed', waitMs = undefined) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  takeLock(lock, Error, waitMs);
  try {
    let doc;
    let replaced = false;
    let backup = null;
    try {
      doc = readDoc(file, key) || { [key]: {} };
    } catch (e) {
      if (!force) throw new Error(`${path.basename(file)} is broken: ${e.message}. Nothing was written: writing over it would drop the entries in it. Repair it, or pass --force to replace it (its entries are lost)`);
      doc = { [key]: {} };
      replaced = true;
      try { backup = backupFile(file, 'broken'); } catch {}
    }
    const entries = new Map(Object.entries(doc[key]));
    const result = change(entries);
    // fromEntries defines own properties: a name like `__proto__` is an entry, not a prototype.
    if (result || replaced) writeJsonAtomic(file, { ...doc, [key]: Object.fromEntries(entries) });
    return { result, replaced, backup };
  } finally {
    try { fs.unlinkSync(lock); } catch {}
  }
}

/** Close `name`: `result` is true (closing it again keeps its time, and its reason unless a new one is given). */
export function closeSource(file, name, { reason = null, force = false, now = Date.now() } = {}) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('a source, an alias or a virtual model to close is needed');
  return editDoc(file, force, (closed) => {
    const old = closed.get(name) || {};
    closed.set(name, { ...old, at: old.at ?? new Date(now).toISOString(), ...(reason ? { reason: String(reason) } : {}) });
    return true;
  });
}

/** Take `name` out of the file: `result` is false when it was not in it. */
export function openSource(file, name, { force = false } = {}) {
  return editDoc(file, force, (closed) => closed.delete(name));
}
