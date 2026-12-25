import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fingerprint, redactKey, registerSecrets } from './redact.js';
import { configPath, dataDir } from './paths.js';
import { CLAUDE_PRICING } from './prices.js';
import { checkVirtualModel, validateVirtualModels } from './virtual-models.js';
import { CACHE_DEFAULTS } from './response-cache.js';
import { STRUCTURED_DEFAULTS } from './structured-output.js';

export { checkVirtualModel, validateVirtualModels };

/**
 * Config & data locations.
 *
 *   $KEYSMITH_CONFIG   -> config file (default: ~/.config/keysmith/config.json)
 *   $KEYSMITH_DATA     -> data dir    (default: ~/.local/share/keysmith)
 *
 * The config file is the only state the gateway needs; it is plain JSON, safe to
 * keep in a dotfile repo *as long as* secrets stay references (see resolveSecret).
 */

export { configPath, dataDir };

export function expand(p) {
  if (typeof p !== 'string') return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Secrets are stored as *references*, never as raw material, so the config file can
 * be read, diffed and committed without leaking a key.
 *
 *   "{env:OPENAI_API_KEY}"                    -> environment variable
 *   "{file:~/.config/x/token}"                -> trimmed file contents
 *   "{json:~/.local/share/opencode/auth.json#evren.key}"  -> dot-path into a JSON file
 *   "{dotenv:~/project/.env#GOOGLE_API_KEY}"              -> one variable of a .env file
 *   "{exec:security find-generic-password -s x -w}"       -> stdout of a command
 *   "sk-live-..."                             -> literal (works, but discouraged)
 *
 * The `{json:...}` and `{dotenv:...}` forms are what let keysmith reuse a credential an
 * agent or a project already keeps instead of asking you to paste the key twice.
 */
export function resolveSecret(ref, env = process.env) {
  if (ref == null || ref === false) return null;
  if (typeof ref !== 'string') throw new Error('secret must be a string reference');
  const m = ref.match(/^\{(\w+):([\s\S]*)\}$/);
  if (!m) return ref; // literal
  const [, kind, arg] = m;
  switch (kind) {
    case 'env':
      return env[arg] || null;
    case 'file':
      return fs.existsSync(expand(arg)) ? fs.readFileSync(expand(arg), 'utf8').trim() : null;
    case 'json': {
      const [file, dotted] = arg.split('#');
      const p = expand(file);
      if (!fs.existsSync(p)) return null;
      let v;
      try {
        v = JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch (e) {
        // The file is somebody's credential store: V8's error quotes the text around the
        // break, and that text is the secret. The message ends up on /status and /routes.
        throw new Error(`${file}: ${jsonErrorWithoutText(e)}`);
      }
      for (const seg of (dotted || '').split('.').filter(Boolean)) v = v?.[seg];
      return typeof v === 'string' ? v : null;
    }
    case 'dotenv': {
      const at = arg.lastIndexOf('#');
      const name = at < 0 ? '' : arg.slice(at + 1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error('{dotenv:…} names one variable after a #, e.g. {dotenv:~/project/.env#GOOGLE_API_KEY}');
      const p = expand(arg.slice(0, at));
      if (!fs.existsSync(p)) return null;
      return dotenvValue(fs.readFileSync(p, 'utf8'), name);
    }
    case 'exec': {
      try {
        const r = spawnSync(arg, { shell: true, encoding: 'utf8', timeout: 10_000 });
        return r.status === 0 && r.stdout ? r.stdout.trim() : null;
      } catch {
        return null;
      }
    }
    default:
      throw new Error(`unknown secret reference kind: ${kind}`);
  }
}

/**
 * One variable out of a `.env` file, read the way `set -a; . ./.env` and python-dotenv
 * agree on: `NAME=value` or `export NAME=value`, one per line, `#` comments, the last
 * assignment wins. A value is unquoted (an inline ` #comment` and surrounding blanks are
 * dropped), 'single-quoted' (taken as written) or "double-quoted" (`\n`, `\"`, `\\`
 * unescaped); a quoted value ends on its own line. Nothing is expanded and nothing is
 * executed, and the file's text never goes into an error: it is somebody's secrets.
 */
export function dotenvValue(text, name) {
  let found = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || m[1] !== name) continue;
    const rest = m[2];
    let value;
    if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      value = end < 0 ? null : rest.slice(1, end);
    } else if (rest.startsWith('"')) {
      const close = rest.slice(1).match(/^((?:[^"\\]|\\.)*)"/);
      value = close ? close[1].replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c === 'r' ? '\r' : c === 't' ? '\t' : c)) : null;
    } else {
      value = rest.replace(/\s+#.*$/, '').trim();
    }
    found = value;
  }
  return found || null;
}

export function newApiKey() {
  return 'ks_' + crypto.randomBytes(24).toString('base64url');
}

/**
 * A new key whose fingerprint no key in `existing` has: `key scope` and `key revoke` find a key
 * by that fingerprint, so two keys sharing one would make both ambiguous.
 */
export function newUniqueApiKey(existingFingerprints) {
  const taken = new Set(existingFingerprints);
  for (;;) {
    const key = newApiKey();
    if (!taken.has(fingerprint(key))) return key;
  }
}

export const DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  auth: { enabled: true, keys: [] },
  log: { usage: true, body: false },
  guard: { secrets: 'off', pii: 'off', injection: 'off' },
  // `fastRefusalSeconds`: a per-key daily-cap refusal that would ask the client to wait longer
  // (until local midnight) omits `retry-after`, so a retrying client fails now instead of idling.
  limits: { maxConcurrent: 32, timeoutMs: 300_000, fastRefusalSeconds: 300, spend: {} },
  // Exact response cache for non-streaming chat. Off. A bad value is
  // a doctor error and the cache stays off (src/response-cache.js).
  cache: { ...CACHE_DEFAULTS },
  // Non-streaming JSON healing and schema validation. Off by default.
  structuredOutput: { ...STRUCTURED_DEFAULTS },
  pricing: structuredClone(CLAUDE_PRICING),
  tunnel: { provider: 'cloudflared', name: null, hostname: null, configFile: null },
  adapters: {},
  aliases: {},
  virtualModels: {},
};

function deepMerge(base, extra) {
  if (Array.isArray(base) || Array.isArray(extra)) return extra === undefined ? base : extra;
  if (isObj(base) && isObj(extra)) {
    const out = { ...base };
    for (const k of Object.keys(extra)) out[k] = deepMerge(base[k], extra[k]);
    return out;
  }
  return extra === undefined ? base : extra;
}
function isObj(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

export function dataPolicyError(policy) {
  if (policy === undefined) return null;
  if (!isObj(policy)) return 'dataPolicy must be an object';
  for (const field of Object.keys(policy)) {
    if (field !== 'trainsOnData' && field !== 'retentionDays' && field !== 'region') {
      return `dataPolicy: unknown field ${JSON.stringify(field)}`;
    }
  }
  if (!Object.hasOwn(policy, 'trainsOnData') || typeof policy.trainsOnData !== 'boolean') return 'dataPolicy.trainsOnData must be a boolean';
  if (!Object.hasOwn(policy, 'retentionDays') || !Number.isFinite(policy.retentionDays)) return 'dataPolicy.retentionDays must be a finite number';
  if (!Object.hasOwn(policy, 'region') || typeof policy.region !== 'string') return 'dataPolicy.region must be a string';
  return null;
}

export function configExists() {
  return fs.existsSync(configPath());
}

/** What a file's `stat` says of its content, as one text to compare with an earlier one. `ctimeMs` tells a write whose mtime was put back. */
export const stampOf = (st) => `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

/** `stampOf` the config file at `p` as it is now, or why it cannot be looked at. */
export function configStamp(p) {
  try {
    return stampOf(fs.statSync(p));
  } catch (e) {
    return e.code || 'unreadable';
  }
}

/**
 * The stamp of the file at `p` that was `written` under another name and renamed: a rename may change its ctime
 * and nothing else. Any other difference is a later write, which has to show as a change.
 */
function stampAfterRename(p, written) {
  try {
    const st = fs.statSync(p);
    if (['ino', 'size', 'mtimeMs'].every((k) => st[k] === written[k])) return stampOf(st);
  } catch {}
  return stampOf(written);
}

/** Remember on `cfg` which state of its file it holds. Not enumerable: it is no setting, and is never saved. */
function holds(cfg, stamp) {
  Object.defineProperty(cfg, '_stamp', { value: stamp, writable: true, configurable: true });
}

export const CONFIG_MOVED = 'the config changed while its key was read; try again';

/** Whether the file `cfg` was loaded from is another one by now. */
export function configMoved(cfg) {
  return typeof cfg?._stamp === 'string' && configStamp(cfg._path) !== cfg._stamp;
}

/**
 * `mint: false` is for commands that only read (`key list`, `key who-can`): they say there
 * is no key rather than writing one into the config.
 */
export function loadConfig({ path: customPath = null, file = null, mint = true } = {}) {
  const p = customPath || file || configPath();
  if (!fs.existsSync(p)) return structuredClone(DEFAULTS);
  const stamp = configStamp(p); // before the read: a save in between then shows as a change
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    throw new Error(`${p}: ${jsonErrorWithoutText(e)}`);
  }
  const cfg = deepMerge(structuredClone(DEFAULTS), raw);
  if (raw && Object.hasOwn(raw, 'virtualModels')) {
    validateVirtualModels(cfg);
  }
  if (!isObj(cfg.auth)) cfg.auth = { enabled: true, keys: [] };
  cfg.auth.enabled = cfg.auth.enabled === false ? false : true;
  cfg._path = p;
  holds(cfg, stamp);
  // A key with a scope is an object ({ key, label, allow, deny }); registerSecrets takes both forms.
  registerSecrets(cfg.auth?.keys);
  // A gateway that listens on a tunnel must not be keyless; refuse silently-defaulting.
  if (mint && cfg.auth.enabled !== false && (!Array.isArray(cfg.auth.keys) || cfg.auth.keys.length === 0)) {
    cfg.auth.keys = [newApiKey()];
    registerSecrets(cfg.auth.keys);
    saveConfig(cfg);
    // This runs inside `serve`, whose stderr is launchd's log file: name the key, never print it.
    process.stderr.write(`keysmith: no API keys configured — generated ${redactKey(cfg.auth.keys[0])} and wrote it to ${p} (\`keysmith key list --reveal\`, in a terminal, shows it)\n`);
  }
  return cfg;
}

/**
 * V8 quotes the text around a JSON syntax error (`Unexpected token 'k', ...[ks_Q3x"... is not
 * valid JSON`), and this file holds the gateway key. Keep where it broke, drop what it says.
 */
export function jsonErrorWithoutText(e) {
  const where = String(e?.message || '').match(/at position \d+(?: \(line \d+ column \d+\))?/);
  return `invalid JSON${where ? ` ${where[0]}` : ''} — the text around it is not shown, this file holds keys`;
}

export function saveConfig(cfg) {
  const p = cfg._path || configPath();
  cfg._path = p;
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const out = { ...cfg };
  delete out._path;
  const tmp = path.join(dir, `.${path.basename(p)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    const written = fs.statSync(tmp);
    fs.renameSync(tmp, p);
    try { fs.chmodSync(p, 0o600); } catch {}
    holds(cfg, stampAfterRename(p, written));
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
  return p;
}

const ownCfg = (obj, k) => !!obj && typeof obj === 'object' && typeof k === 'string' && Object.hasOwn(obj, k);

/**
 * The ordered leg targets configured for alias `name` (array or `{ legs, localOnly }`).
 */
export function aliasLegs(cfg, name) {
  if (!ownCfg(cfg?.aliases, name)) return [];
  const entry = cfg.aliases[name];
  if (Array.isArray(entry)) return [...entry];
  if (entry && typeof entry === 'object') {
    if (Array.isArray(entry.legs)) return [...entry.legs];
    if (Array.isArray(entry.targets)) return [...entry.targets];
  }
  return [];
}

/**
 * Whether alias `name` is marked `localOnly: true` (in `cfg.aliasPolicy` or object alias entry).
 */
export function isLocalOnlyAlias(cfg, name) {
  if (ownCfg(cfg?.aliasPolicy, name) && cfg.aliasPolicy[name]?.localOnly === true) return true;
  if (ownCfg(cfg?.aliases, name)) {
    const entry = cfg.aliases[name];
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.localOnly === true) return true;
  }
  return false;
}

/**
 * Whether an alias is explicitly opted in to naming explicit-only (non-unsafeTools) legs via cfg.aliasPolicy.
 */
export function aliasAllowsExplicitOnly(cfg, name) {
  if (ownCfg(cfg?.aliasPolicy, name) && cfg.aliasPolicy[name]?.allowExplicitOnly === true) return true;
  if (ownCfg(cfg?.aliases, name)) {
    const entry = cfg.aliases[name];
    if (entry && typeof entry === 'object' && !Array.isArray(entry) && entry.allowExplicitOnly === true) return true;
  }
  return false;
}

/** Policy flags for alias `name`: `{ localOnly, allowExplicitOnly }`. */
export function aliasPolicyOf(cfg, name) {
  return {
    localOnly: isLocalOnlyAlias(cfg, name),
    allowExplicitOnly: aliasAllowsExplicitOnly(cfg, name),
  };
}
