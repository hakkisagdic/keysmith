import os from 'node:os';
import path from 'node:path';

/**
 * Where keysmith keeps its config and data. Kept in a module of its own, with only node built-ins,
 * so the CLI can name these paths without loading config.js and what it pulls in (FAB-2047).
 */

export function configPath() {
  return (
    process.env.KEYSMITH_CONFIG ||
    path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'keysmith', 'config.json')
  );
}

/**
 * The shutoff file (src/closed-sources.js): `closed-sources.json` in the config file's own
 * directory, or `$KEYSMITH_CLOSED_SOURCES`.
 */
export function closedSourcesPath(config = configPath()) {
  return process.env.KEYSMITH_CLOSED_SOURCES || path.join(path.dirname(config), 'closed-sources.json');
}

/** The stop file (src/stopped-sources.js): `stopped-sources.json` next to the shutoff file. */
export function stoppedSourcesPath(config = configPath()) {
  return path.join(path.dirname(closedSourcesPath(config)), 'stopped-sources.json');
}

export function dataDir() {
  // Note: the launchd plist (`src/service.js`) only sets PATH and writes to `~/.local/share/keysmith`.
  // Running CLI commands with a custom $KEYSMITH_DATA or $XDG_DATA_HOME reads both `usage.jsonl`
  // and `account-hmac.key` from that custom directory rather than the launchd agent's directory.
  return process.env.KEYSMITH_DATA || path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'keysmith');
}

/**
 * Default working directory for a CLI adapter. Keeps the tilde-relative default when neither
 * `KEYSMITH_DATA` nor `XDG_DATA_HOME` is set so standard configs do not change, and resolves an
 * absolute path under `dataDir()` when either is set so isolated instances never touch live workspaces.
 */
export function workspaceDir(id) {
  if (process.env.KEYSMITH_DATA || process.env.XDG_DATA_HOME) {
    return path.resolve(dataDir(), 'workspaces', id);
  }
  return `~/.local/share/keysmith/workspaces/${id}`;
}
