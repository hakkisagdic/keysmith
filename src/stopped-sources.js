/**
 * The stop file: sources the circuit breaker stopped after `stopAfter` failures in a row
 * (src/circuit-breaker.js), so that a restart does not forget them.
 *
 *   { "stopped": { "<adapter id>": { "failures": 10, "lastStatus": 503, "at": "<ISO time>",
 *                                    "until": "<ISO time>", "pauseMs": 7200000 } } }
 *
 * It lies next to the shutoff file (src/closed-sources.js), is written the same way (a lock, a temp
 * file, a rename, 0600) and is looked at the same way (one stat; read again only when it changed), so
 * `keysmith open` reaches a running gateway. It is a file of its own because the two mean different
 * things: the shutoff file is what a person closed, and a broken one closes every source that can
 * spend; this one is what keysmith measured, and a broken one stops nothing. doctor names it, the
 * running gateway keeps the stops it knows, and its next write replaces the file after a dated copy.
 */
import fs from 'node:fs';
import { closedSourcesFile, editDoc, readDoc } from './closed-sources.js';
import { stoppedSourcesPath } from './paths.js';

const KEY = 'stopped';

/** The stop file of `cfg`, or null for a gateway built on a config that came from no file. */
export function stoppedSourcesFile(cfg) {
  return closedSourcesFile(cfg) ? stoppedSourcesPath(cfg?._path) : null;
}

/** One entry as numbers and times, or null when it is not one this file holds. */
function parseEntry(e) {
  const until = Date.parse(e.until);
  const at = Date.parse(e.at);
  if (!Number.isFinite(until) || !Number.isInteger(e.failures) || e.failures < 1 || !Number.isInteger(e.pauseMs) || e.pauseMs < 1) return null;
  return { failures: e.failures, lastStatus: Number.isInteger(e.lastStatus) ? e.lastStatus : null, at: Number.isFinite(at) ? at : 0, until, pauseMs: e.pauseMs };
}

export class StoppedSources {
  constructor({ file = null } = {}) {
    this.file = file;
    this.stamp = undefined;
    this.state = { problem: null, stopped: new Map() };
  }

  _stamp() {
    try {
      const st = fs.statSync(this.file);
      return `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    } catch {
      return null;
    }
  }

  /** `{ problem, stopped }`: why the file cannot be used (null when it can), and adapter id -> entry. */
  read() {
    if (!this.file) return this.state;
    const stamp = this._stamp();
    if (stamp !== null && stamp === this.stamp) return this.state;
    try {
      const stopped = new Map();
      for (const [id, e] of Object.entries(readDoc(this.file, KEY)?.[KEY] || {})) {
        const entry = parseEntry(e);
        if (!entry) throw new Error('an entry in it is not a stopped source');
        stopped.set(id, entry);
      }
      this.state = { problem: null, stopped };
      this.stamp = stamp;
    } catch (e) {
      this.state = { problem: e.message, stopped: this.state.stopped };
      this.stamp = undefined;
    }
    return this.state;
  }

  /**
   * Write (an entry) or remove (null) the sources of `changes`, id -> entry. Throws when the file cannot
   * be written, and at once (`lockHeld`) while another writer has it: the gateway calls this while it serves.
   */
  put(changes) {
    if (!this.file) return;
    // force: a broken file holds nothing anyone can read, so it is replaced (a dated copy is kept).
    editDoc(this.file, true, (all) => {
      let changed = false;
      for (const [id, e] of all) if (!parseEntry(e)) changed = all.delete(id);
      for (const [id, e] of changes) {
        if (e) all.set(id, { failures: e.failures, lastStatus: e.lastStatus, at: new Date(e.at).toISOString(), until: new Date(e.until).toISOString(), pauseMs: e.pauseMs });
        changed = e ? true : all.delete(id) || changed;
      }
      return changed;
    }, KEY, 0);
  }
}

/** Take `id` out of the file (`keysmith open`); the running gateway sees it at its next look. */
export function clearStopped(file, id, { force = false } = {}) {
  return editDoc(file, force, (all) => all.delete(id), KEY);
}
