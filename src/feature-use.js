/**
 * Which features are used: `keysmith usage --features`.
 *
 * Two sources, read together:
 *   1. The usage log (`usage.jsonl` and its closed months) already says what each model request
 *      used: the route, streaming, tools, cache, guards, fallback. Counted per rolling 7 and 30 days.
 *   2. A CLI command, an MCP tool call and a gateway route that asks no model wrote nothing, so
 *      nobody could say whether they were used. Each now adds one line to `<data>/feature-use/<UTC day>.log`:
 *      `<kind> <name>`, with a tab and a count when it stands for several. The name comes from the closed
 *      lists below: never an argument, a key, a label, a model or a path a client sent. Counted per
 *      UTC day, today included.
 *
 * Nothing is written while the data directory does not exist, or with `log.usage: false`, and a line that
 * cannot be written never fails what it counts. Files older than KEEP_DAYS go when a new day's file starts.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { configPath, dataDir } from './paths.js';

export const KEEP_DAYS = 40;
const DAY_MS = 86_400_000;
const FLUSH_MS = 60_000;

/** Every CLI command, with the subcommands that are features of their own. */
export const CLI_FEATURES = Object.freeze({
  init: [], add: [], remove: [], set: [], upgrade: [], enable: [], disable: [], close: [], open: [], closed: [], vision: [], tools: [],
  alias: [], route: ['explain'], adapters: [], models: [], serve: [], start: [], stop: [], 'install-service': [], 'uninstall-service': [],
  status: [], ui: [], chat: [], doctor: [], tunnel: ['status', 'setup', 'run'], discover: [], config: ['get', 'set', 'unset'],
  price: ['list', 'set'], source: ['list', 'enable', 'disable'], usage: ['record'], quota: [], batch: ['submit', 'status', 'results', 'cancel'],
  key: ['list', 'add', 'scope', 'usage', 'who-can', 'revoke'], spend: ['list', 'set', 'clear'], 'scrub-logs': [], mcp: [],
});
const CLI_SAME = { rm: 'remove', aliases: 'alias' };
/** What a command with no subcommand does, where that is a listed feature too. */
const CLI_DEFAULT = { key: 'list', spend: 'list', tunnel: 'status' };
/** A command that also does something of its own without one. */
const CLI_BARE = new Set(['usage']);

/** The gateway's routes that ask no model, by the name they are counted under. */
export const ROUTE_FEATURES = Object.freeze([
  'GET /v1/models', 'POST /v1/messages/count_tokens', 'GET /v1/responses/:id', 'GET /v1/uhp', 'GET /v1/harnesses', 'GET /v1/harnesses/:id', 'GET /v1/harnesses/:id/models',
  'GET /v1/keysmith/routes', 'GET /v1/keysmith/usage', 'GET /v1/keysmith/metrics', 'GET /v1/keysmith/breakers', 'POST /v1/keysmith/breakers/reset',
  'GET /v1/keysmith/leg-latency', 'GET /v1/keysmith/decision/models', 'POST /v1/batches', 'GET /v1/batches/:id', 'GET /v1/batches/:id/results', 'POST /v1/batches/:id/cancel',
  'POST /mcp', 'GET /status', 'POST /status', 'GET /ui', 'POST /ui/login', 'GET /ui/api/session', 'POST /ui/api/logout', 'GET /ui/api/status', 'GET /ui/api/sources',
  'POST /ui/api/sources/toggle', 'POST /ui/api/sources/models', 'GET /ui/api/routes', 'POST /ui/api/routes/alias', 'POST /ui/api/routes/explain', 'GET /ui/api/keys',
  'POST /ui/api/keys', 'POST /ui/api/keys/scope', 'POST /ui/api/keys/disable', 'POST /ui/api/keys/revoke', 'GET /ui/api/usage', 'GET /ui/api/log', 'GET /ui/api/log.csv',
  'POST /ui/api/spend', 'POST /ui/api/spend/clear',
]);
const ROUTE_SET = new Set(ROUTE_FEATURES);
const ROUTE_SAME = { '/': '/status', '/models': '/v1/models', '/uhp': '/v1/uhp', '/.well-known/uhp': '/v1/uhp' };

const skipped = (r, reason) => Array.isArray(r.skippedLegs) && r.skippedLegs.some((s) => s?.reason === reason);
/** What a usage row says it used: name -> test over one row. */
export const REQUEST_FEATURES = Object.freeze({
  chat: (r) => r.face === 'chat',
  messages: (r) => r.face === 'messages',
  responses: (r) => r.face === 'responses',
  embeddings: (r) => r.face === 'embeddings',
  decision: (r) => r.face === 'decision',
  'live gemini': (r) => r.face === 'ws',
  'recorded from outside': (r) => r.face === 'external',
  batch: (r) => r.batch === true || r.face === 'batch',
  streaming: (r) => r.stream === true,
  'auto/* model choice': (r) => Boolean(r.virtual) || (typeof r.model === 'string' && r.model.startsWith('auto/')),
  'client tag': (r) => typeof r.tag === 'string' && r.tag !== 'local-only',
  'local-only alias': (r) => r.tag === 'local-only',
  'answer cache': (r) => r.cache === 'hit' && r.similarity === undefined,
  'similar-answer cache': (r) => r.cache === 'hit' && r.similarity !== undefined,
  'tools, passed through': (r) => r.toolMode === 'passthrough',
  'tools, emulated': (r) => r.toolMode === 'emulate',
  'tools, MCP bridge': (r) => r.toolMode === 'mcp' || Boolean(r.bridge),
  'structured output': (r) => typeof r.structuredOutput === 'string' && r.structuredOutput !== 'unchecked',
  'session resumed': (r) => Boolean(r.session),
  'secret or PII guard acted': (r) => r.guard === 'masked' || r.guard === 'blocked',
  'injection warning': (r) => (Array.isArray(r.injection) ? r.injection.length > 0 : Boolean(r.injection)),
  'fell back to another leg': (r) => Boolean(r.fallback) || (Array.isArray(r.failedLegs) && r.failedLegs.length > 0),
  'leg skipped: quota': (r) => skipped(r, 'quota'),
  'leg skipped: breaker': (r) => skipped(r, 'circuit_open'),
  'leg skipped: credit guard': (r) => skipped(r, 'credit_guard'),
  'refused: key limit': (r) => r.status === 'limited',
  'refused: key scope': (r) => r.status === 'denied',
});

/** The name a CLI call is counted under, or null for a command (or a subcommand) that does not exist. */
export function cliFeature(cmd, sub = undefined) {
  const name = Object.hasOwn(CLI_SAME, cmd) ? CLI_SAME[cmd] : cmd;
  if (typeof name !== 'string' || !Object.hasOwn(CLI_FEATURES, name)) return null;
  const s = sub ?? CLI_DEFAULT[name];
  const subs = CLI_FEATURES[name];
  if (subs.includes(s)) return `${name} ${s}`;
  return !subs.length || CLI_BARE.has(name) ? name : null;
}

/** The name a request is counted under, or null: a model route (the usage log has it), a health probe, an unknown path. */
export function routeFeature(method, route) {
  const p = (Object.hasOwn(ROUTE_SAME, route) ? ROUTE_SAME[route] : route)
    .replace(/^\/responses\//, '/v1/responses/')
    .replace(/^\/harnesses(?=\/|$)/, '/v1/harnesses')
    .replace(/^(\/v1\/(?:responses|harnesses|batches)\/)[^/]+/, '$1:id');
  const name = `${method} ${p}`;
  return ROUTE_SET.has(name) ? name : null;
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const useDir = (dir) => path.join(dir, 'feature-use');

/** Is counting off (`log.usage: false`)? A config that cannot be read does not turn it off. */
function turnedOff(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))?.log?.usage === false;
  } catch {
    return false;
  }
}

function prune(dir, now) {
  const oldest = dayOf(now - KEEP_DAYS * DAY_MS);
  for (const f of fs.readdirSync(dir)) {
    if (/^\d{4}-\d{2}-\d{2}\.log$/.test(f) && f.slice(0, 10) < oldest) fs.rmSync(path.join(dir, f), { force: true });
  }
}

/** Add `[[kind, name, count], ...]` to today's file. Never throws; true when it was written. */
export function writeUse(rows, { dir = dataDir(), now = Date.now() } = {}) {
  try {
    if (!rows.length || !fs.existsSync(dir)) return false;
    const folder = useDir(dir);
    fs.mkdirSync(folder, { mode: 0o700, recursive: true });
    const file = path.join(folder, `${dayOf(now)}.log`);
    const fresh = !fs.existsSync(file);
    fs.appendFileSync(file, rows.map(([kind, name, n]) => `${kind} ${name}${n > 1 ? `\t${n}` : ''}\n`).join(''), { mode: 0o600 });
    if (fresh) prune(folder, now);
    return true;
  } catch {
    return false;
  }
}

/** One CLI command, counted as it starts. */
export function noteCli(cmd, sub, opts = {}) {
  const name = cliFeature(cmd, sub);
  return name !== null && !turnedOff(opts.configFile || configPath()) && writeUse([['cli', name, 1]], opts);
}

/** One MCP tool call that passed its checks. `name` is a registered tool's own. */
export function noteMcp(name, opts = {}) {
  return !turnedOff(opts.configFile || configPath()) && writeUse([['mcp', name, 1]], opts);
}

/** The gateway's counter: routes add up in memory and are written once a minute and at the end. */
export function routeCounter({ dir = dataDir(), now = Date.now, everyMs = FLUSH_MS } = {}) {
  const counts = new Map();
  let timer = null;
  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    const rows = [...counts].map(([name, n]) => ['route', name, n]);
    counts.clear();
    writeUse(rows, { dir, now: now() });
  };
  return {
    note(method, route) {
      const name = routeFeature(method, route);
      if (name === null) return;
      counts.set(name, (counts.get(name) || 0) + 1);
      if (!timer) {
        timer = setTimeout(flush, everyMs);
        timer.unref?.();
      }
    },
    flush,
  };
}

async function readRequests(dir, now, features) {
  const from = now - 30 * DAY_MS;
  const names = fs.readdirSync(dir).filter((f) => f === 'usage.jsonl' || (/^usage\.jsonl\.\d{4}-\d{2}$/.test(f) && f.slice(-7) >= dayOf(from).slice(0, 7)));
  let first = null;
  for (const f of names.sort()) {
    const lines = readline.createInterface({ input: fs.createReadStream(path.join(dir, f), 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) {
      let r;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      const t = Date.parse(r?.ts);
      if (!(t >= from) || t > now) continue;
      if (first === null || t < first) first = t;
      for (const [name, used] of Object.entries(REQUEST_FEATURES)) {
        if (!used(r)) continue;
        const c = features.get(`request ${name}`);
        c.d30 += 1;
        if (t >= now - 7 * DAY_MS) c.d7 += 1;
      }
    }
  }
  return names.includes('usage.jsonl') ? { since: first === null ? null : dayOf(first) } : null;
}

function readNoted(dir, now, features) {
  let files;
  try {
    files = fs.readdirSync(useDir(dir));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const days = files.filter((f) => /^\d{4}-\d{2}-\d{2}\.log$/.test(f)).sort();
  for (const f of days) {
    const day = f.slice(0, 10);
    if (day <= dayOf(now - 30 * DAY_MS) || day > dayOf(now)) continue;
    for (const line of fs.readFileSync(path.join(useDir(dir), f), 'utf8').split('\n')) {
      const [key, count] = line.split('\t');
      const c = features.get(key);
      const n = count === undefined ? 1 : Number(count);
      if (!c || !Number.isSafeInteger(n) || n < 1) continue;
      c.d30 += n;
      if (day > dayOf(now - 7 * DAY_MS)) c.d7 += n;
    }
  }
  return days.length ? { since: days[0].slice(0, 10) } : null;
}

/**
 * Every feature with how often it was used in the last 7 and 30 days, unused ones at 0. A source with no
 * record at all is null in `since`, and its features carry null counts: not measured is not 0.
 */
export async function featureUse({ dir = dataDir(), now = Date.now(), mcpTools = [] } = {}) {
  const features = new Map();
  const add = (kind, name) => features.set(`${kind} ${name}`, { kind, name, d7: 0, d30: 0 });
  for (const name of Object.keys(REQUEST_FEATURES)) add('request', name);
  for (const [cmd, subs] of Object.entries(CLI_FEATURES)) {
    if (!subs.length || CLI_BARE.has(cmd)) add('cli', cmd);
    for (const s of subs) add('cli', `${cmd} ${s}`);
  }
  for (const name of mcpTools) add('mcp', name);
  for (const name of ROUTE_FEATURES) add('route', name);
  const there = fs.existsSync(dir);
  const requests = there ? await readRequests(dir, now, features) : null;
  const noted = there ? readNoted(dir, now, features) : null;
  const list = [...features.values()];
  for (const f of list) if (!(f.kind === 'request' ? requests : noted)) f.d7 = f.d30 = null;
  return { since: { requests: requests?.since ?? null, commands: noted?.since ?? null }, features: list };
}

const TITLES = { request: 'model requests', cli: 'commands', mcp: 'MCP tools', route: 'gateway pages and routes' };

/** The report as text: per kind, what was used, most used first, then the names nothing used. */
export function formatFeatureUse(report) {
  const out = [];
  for (const [kind, title] of Object.entries(TITLES)) {
    const rows = report.features.filter((f) => f.kind === kind);
    if (!rows.length) continue;
    const since = kind === 'request' ? report.since.requests : report.since.commands;
    if (rows[0].d30 === null) {
      out.push(`${title}: no record yet`, '');
      continue;
    }
    const used = rows.filter((f) => f.d30 > 0).sort((a, b) => b.d30 - a.d30);
    out.push(`${title} (counted since ${since ?? 'today'})`);
    if (used.length) {
      const w = Math.max(...used.map((f) => f.name.length));
      out.push(`  ${''.padEnd(w)}  ${'7 days'.padStart(9)}  ${'30 days'.padStart(9)}`);
      for (const f of used) out.push(`  ${f.name.padEnd(w)}  ${String(f.d7).padStart(9)}  ${String(f.d30).padStart(9)}`);
    }
    const idle = rows.filter((f) => f.d30 === 0).map((f) => f.name);
    if (idle.length) out.push(`  not used: ${idle.join(', ')}`);
    out.push('');
  }
  return out.join('\n').trimEnd();
}

export function featureUseCsv(report) {
  return ['kind,name,days7,days30', ...report.features.map((f) => `${f.kind},"${f.name}",${f.d7 ?? ''},${f.d30 ?? ''}`)].join('\n');
}
