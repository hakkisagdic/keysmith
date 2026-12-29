#!/usr/bin/env node
import fs, { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprint, knownSecrets, redactKey, redactSecrets, registerSecrets, streamRedactor } from './redact.js';
import { closedSourcesPath, configPath, dataDir, stoppedSourcesPath, workspaceDir } from './paths.js';
import { kindOf, own, rel, truncate } from './util.js';
import { noteCli, routeCounter } from './feature-use.js';

const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/**
 * `keysmith add` names that are not profiles but *are* legal: they say which kind of
 * adapter you are hand-writing, so `--bin` / `--base-url` fill in the rest.
 */
const GENERIC_PROFILES = { custom: 'cli', cli: 'cli', agent: 'cli', tool: 'cli', http: 'http', api: 'http', proxy: 'http' };

function helpText() {
  return `keysmith ${PKG.version} — forge an API key out of any coding CLI

  keysmith init [--reveal]           write a starter config (+ one API key; --reveal shows it, to a terminal only)
  keysmith add <profile>             attach an adapter (see: keysmith adapters); --explicit-only keeps it out of aliases
  keysmith remove <adapter>          detach one
  keysmith set <adapter> <field> <v> change one field of an attached adapter (JSON when it parses); --unset removes it
  keysmith set <adapter>             its fields: yours, its built-in profile's, and what else can be set
  keysmith upgrade [<adapter>…]      what its built-in profile has and it lacks (a dry run); --apply writes it,
                                     --take <field,…> replaces a field you changed with the profile's
  keysmith enable|disable <adapter>  serve it, or stop: set <adapter> disabled false|true
  keysmith close <source|alias> [--reason text] [--force]
                                     refuse a source, an alias or a virtual model at once, whatever the config says (even a
                                     broken one): written to the shutoff file, no restart. --force replaces a shutoff file
                                     that is broken: the entries in it are lost (a dated copy is kept when it can be read)
  keysmith open <name> [--force]     take it out of the shutoff file, and ask a source again that circuitBreaker.stopAfter
                                     stopped (it does not undo a disable in the config)
  keysmith closed                    what the shutoff file closes, and why, and which sources are stopped after too many
                                     failures; exit 1 when the shutoff file is broken
  keysmith vision <adapter> on|off   let an adapter see images: set <adapter> vision true|false
  keysmith tools <adapter> <mode>    how a CLI takes tool requests, off|emulate|mcp|auto: set <adapter> toolMode <mode>
  keysmith alias [<name> <leg>…]     list aliases, or set one; --prepend/--append/--drop <leg>, --local-only, --allow-explicit-only, --delete
  keysmith route explain <vm|alias> <p> dry-run virtual model or alias routing decision without calling the target
  keysmith route classes            the task classes: which model and effort an x-keysmith-tag picks
  keysmith adapters                  list profiles and what is attached
  keysmith models [--refresh]        what this gateway exposes, and from where
  keysmith serve [--port N]          run the gateway  (http://127.0.0.1:<port>/v1)
  keysmith start | stop | status     keep it running in the background
  keysmith ui [--open] [--json]      print the running gateway's panel URL (http://127.0.0.1:<port>/ui);
                                     --open launches it in a browser, --json prints {url, running}; exit 3 if stopped
  keysmith install-service           run gateway (+ named tunnel) at login via launchd (macOS) or systemd (Linux); --dry-run prints the units instead
  keysmith uninstall-service         remove those launchd agents or systemd units
  keysmith chat <model> <prompt>     one-shot request against your own gateway
  keysmith doctor [--probe-models]   is each adapter actually alive, and at what cost
                                     --probe-models sends a real request to every model listed (none to an explicit-only
                                     adapter): they spend quota or money and are in the usage log; a running gateway
                                     counts them in its limits only after a restart
  keysmith tunnel <status|setup|run> cloudflared: named tunnel first, quick as fallback
  keysmith usage [--by d1[,d2]] [--since t] [--until t] [--format table|csv|json] [--tail N]
                                     [--status ok|error|limited|blocked|denied] [--tag T] [--key fp:<8 hex>]
                                     [--model M] [--min-cost USD] [--min-ms N]
                                     who spent what (by key, label, adapter, model, account, tag, day, client);
                                     the filters keep --tail's recent rows only, and need --tail
  keysmith batch submit <file.jsonl> --adapter A --name N --cap-usd X [--key fp:<8 hex>|label] [--cache] [--dry-run]
  keysmith batch status [name] | results <name> | cancel <name>
                                     work that can wait, at half price, on an anthropic-wire adapter; submit
                                     is off unless "batch": { "enabled": true } is in the config (see README)
  keysmith price list [<model>] | set <adapter/model pattern> --input N --output N --cache-read N --cache-write-5m N [--cache-write-1h N] [--batch-factor F] [--dry-run]
                                     the price table (USD per million tokens, with the page and date it was read);
                                     set writes one entry to the config after a dated backup, 0600; the running
                                     gateway keeps its table until it restarts
  keysmith usage --features [--format table|csv|json]  what was used in the last 7 and 30 days: commands,
                                                       MCP tools, gateway routes, what model requests used
  keysmith usage record --source S [--model M --tag T --requests N --credits C --input N --output N --ms N --accepted B --id ID | --from FILE.jsonl]
                                     log a run made outside keysmith (counted as face "external")
  keysmith quota [--json] [--hours N] keyflip's provider usage panel (keyflipd's /v1/usage, read-only) next to
                                     each source's requests, errors and tokens (last N h, default 24), its
                                     recorded x-ratelimit headers and Kiro credits; keyflipd down: keysmith's own
                                     numbers and the reason. routing.respectQuota true (default false) lets
                                     aliases and auto/* pass by a source the panel says is out
  keysmith discover <adapterId>      list the free models an adapter offers (needs discovery.enabled)
  keysmith config get|set|unset <key> [value] [--dry-run]
                                     top-level settings (discovery.enabled, catalogue, tunnel.*, limits.*, port …);
                                     a dated backup first, 0600; an unknown key is refused with the list
  keysmith source enable <profile> [--key-ref <Keychain service> | --key-file <path>] [--model id[,id]] [--models-url <url>] [--account-id id] [--header-ref '{file:…}'] [--as id] [--dry-run]
                                     --models-url lists models from that address instead of <baseUrl>/models; the key
                                     goes along only to an https address with the baseUrl's own origin (else none)
                                     --header-ref: where a paid source's private header value lives (kilo-gateway's organization id)
                                     --key-file: secret file reference for local loopback sources (such as litellm)
                                     open a source (tokenrouter, groq, mistral, cloudflare, kilo-gateway, litellm): adapter with a
                                     key reference, out of every alias, catalogue limits where applicable
  keysmith source disable <profile> [--as id] [--dry-run]
  keysmith source list               the profiles, which are attached, and what to know about each
                                     take that adapter, its catalogue row and discovery entry out again
  keysmith key <add|list> [--reveal] client-facing API keys; --reveal prints them in full, to a terminal only
  keysmith key add <label> [--allow p,…] [--deny p,…] [--per-day N] [--tokens-per-day N] [--per-minute N] [--parallel N] [--usd-per-month N] [--expires <date>] [--disable] [--admin] [--out <file>]
                                     a labelled key with a scope and limits; --out writes the key to a new 0600 file
                                     (--force replaces that file; --allow-unknown saves a pattern that names nothing yet)
  keysmith key scope fp:<8 hex> [--allow p,…] [--deny p,…] [--clear] [--per-day N|--no-per-day] [--tokens-per-day N|--no-tokens-per-day] [--per-minute N|--no-per-minute] [--parallel N|--no-parallel] [--usd-per-month N|--no-usd-per-month] [--expires <date>|--no-expires] [--disable|--enable]
                                     what an existing key may reach (p: claude-api, 'agy/*', alias:argon),
                                     its daily, per-minute, parallel and monthly USD caps, its ISO expiry, and whether it is disabled
  keysmith key who-can <adapter>     the keys, by fingerprint, that can reach an adapter (or adapter/model, alias:<name>)
  keysmith key revoke fp:<8 hex>     revoke by the fingerprint list/logs print (never the key itself: argv is public)
                                     auth.keys changes (add, scope, caps, revoke) reload automatically on the next request
                                     (and send SIGHUP); no gateway restart is needed
  keysmith spend list|set <source> <usd>|clear <source>
                                     the metered USD cap of a source (limits.spend): a dated config backup first,
                                     0600, SIGHUP to the running gateway; an unknown source or a bad amount exits 2.
                                     With two caps set changes the binding one (or --entry adapters|top);
                                     --since/--until edit its window
  keysmith scrub-logs [file…]        redact keys left in the logs, their rotated copies and any file named; counts only
  keysmith mcp [--register]          stdio MCP server; --register adds keysmith to installed MCP clients

  config  ${rel(configPath())}
  data    ${rel(dataDir())}/usage.jsonl

  The gateway key is printed in full by \`init --reveal\` and \`key list|add --reveal\` only,
  and only when stdin and stdout are an interactive terminal (\`key add --out <file>\` writes
  a new one to a new 0600 file instead). Without --reveal, piped,
  redirected, under launchd or in a terminal an agent opened, they print ks_Q…35 fp:3f9a0c12
  (first 4 chars, length, sha256 fingerprint), and so does everything else: the serve
  banner, errors, launchd-*.log, keysmith.log and usage.jsonl. Log files are 0600 in a 0700
  directory. A script that needs the key reads it into a variable, never onto stdout:
    KEY=$(jq -r '.auth.keys[0] | .key? // .' ${rel(configPath())})
  and an agent gets a key of its own, in a file: keysmith key add <label> --deny … --out <file>
  A scope binds only an agent that cannot read this config (0600, its owner's): one that runs as
  the same OS user, with a shell, reads the unscoped key above. Run such an agent as another user,
  in a sandbox, or in CI given its own key and nothing else (the --out file, or a secret holding
  it) — never where the config, or an unscoped key, can be read.
`;
}

/** The HELP entries for one command: its `keysmith <cmd>` lines and their continuation lines. */
export function helpFor(cmd) {
  const name = { rm: 'remove', aliases: 'alias' }[cmd] || cmd;
  const keep = [];
  let on = false;
  const help = helpText();
  for (const line of help.split('\n')) {
    const m = /^ {2}keysmith ([a-z-]+(?:\s*\|\s*[a-z-]+)*)/.exec(line);
    if (m) on = m[1].split(/\s*\|\s*/).includes(name);
    else if (!/^ {20,}\S/.test(line)) on = false;
    if (on) keep.push(line);
  }
  if (name === 'add') return `${keep.join('\n')}\n\n${ADD_USAGE}`;
  return keep.length ? `usage:\n${keep.join('\n')}` : help;
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  // `--help` / `-h` after a command is help, never an argument: it must not run the command
  // (`add tokenrouter --help` once attached the adapter). Nothing is read or written.
  if (cmd && !['help', '-h', '--help'].includes(cmd) && !cmd.startsWith('-') && rest.some((a) => a === '--help' || a === '-h')) {
    return out(helpFor(cmd));
  }
  const flags = parseFlags(rest);
  noteCli(cmd, flags._[0]);
  // `return await`, not `return`: a promise returned from inside `try` settles after the
  // `catch` is gone, so its rejection skipped fail() and Node printed it raw — message,
  // stack and fields, key and all — to stderr, which under launchd is a log file.
  try {
    switch (cmd) {
      case undefined:
      case '-h':
      case '--help':
      case 'help':
        return out(helpText());
      case '-v':
      case '--version':
      case 'version':
        return out(PKG.version);
      case 'init':
        return await cmdInit(flags);
      case 'add':
        return await cmdAdd(flags);
      case 'remove':
      case 'rm':
        return await cmdRemove(flags);
      case 'set':
        return await cmdSet(flags);
      case 'upgrade':
        return await cmdUpgrade(flags);
      case 'enable':
        return await cmdEnable(flags, false);
      case 'disable':
        return await cmdEnable(flags, true);
      case 'close':
        return await cmdClose(flags, true);
      case 'open':
        return await cmdClose(flags, false);
      case 'closed':
        return await cmdClosed(flags);
      case 'vision':
        return await cmdVision(flags);
      case 'tools':
        return await cmdTools(flags);
      case 'alias':
      case 'aliases':
        return await cmdAlias(flags);
      case 'route':
        return await cmdRoute(flags);
      case 'adapters':
        return await cmdAdapters(flags);
      case 'models':
        return await cmdModels(flags);
      case 'serve':
        return await cmdServe(flags);
      case 'start':
        return await cmdStart(flags);
      case 'stop':
        return await cmdStop(flags);
      case 'install-service':
        return await cmdInstallService(flags);
      case 'uninstall-service':
        return await cmdUninstallService(flags);
      case 'status':
        return await cmdStatus(flags);
      case 'ui':
        return await cmdUi(flags);
      case 'chat':
        return await cmdChat(flags);
      case 'doctor':
        return await cmdDoctor(flags);
      case 'tunnel':
        return await cmdTunnel(flags);
      case 'discover':
        return await cmdDiscover(flags);
      case 'config':
        return await cmdConfig(flags);
      case 'price':
        return await cmdPrice(flags);
      case 'source':
        return await cmdSource(flags);
      case 'usage':
        if (flags._[0] === 'record') return await cmdUsageRecord(flags);
        if (flags.features) return await cmdFeatureUse(flags);
        return await cmdUsage(flags);
      case 'quota':
        return await cmdQuota(flags);
      case 'batch':
        return await cmdBatch(flags);
      case 'key':
        return await cmdKey(flags);
      case 'spend':
        return await cmdSpend(flags);
      case 'scrub-logs':
        return await cmdScrubLogs(flags);
      case 'mcp': {
        const { runMcpCli } = await import('./mcp.js');
        return await runMcpCli(flags);
      }
      default:
        fail(`unknown command "${cmd}"\n\n${helpText()}`);
    }
  } catch (e) {
    fail(e.message || String(e));
  }
}

/* ------------------------------------------------------------------------ config */

async function cmdInit(flags) {
  const { configExists, saveConfig } = await import('./config.js');
  if (configExists() && !flags.force) return out(`${rel(configPath())} already exists — ${flags.force ? 'overwriting' : 'pass --force to overwrite'}`);
  const cfg = structuredClone(await DEFAULT_CONFIG());
  const written = saveConfig(cfg);
  fs.chmodSync(written, 0o600);
  out(`wrote ${rel(written)} (0600)\n`);
  showKeys(cfg.auth.keys, { label: '  gateway key: ', note: 'printed to this terminal only — `keysmith key list --reveal` shows it again', reveal: flags.reveal });
  out('\nNext: keysmith adapters (the profiles), keysmith add <profile>, keysmith serve --tunnel');
}

async function DEFAULT_CONFIG() {
  const { newApiKey } = await import('./config.js');
  return {
    host: '127.0.0.1',
    port: 8787,
    auth: { enabled: true, keys: [newApiKey()] },
    log: { usage: true, body: false },
    limits: { maxConcurrent: 32, timeoutMs: 300_000 },
    tunnel: { provider: 'cloudflared', name: null, hostname: null, configFile: null },
    adapters: {},
    aliases: {},
    virtualModels: {},
  };
}

async function loadOrFail(opts = {}) {
  const { configExists, loadConfig } = await import('./config.js');
  if (!configExists()) {
    fail(`no config at ${rel(configPath())} — run \`keysmith init\`, or \`keysmith add <profile>\``);
  }
  return loadConfig(opts);
}

/** What `keysmith add` prints under its profile list, and `keysmith add --help` under its help line. */
const ADD_USAGE = `usage: keysmith add <profile> [--as <id>] [--key <ref|literal>] [--base-url <url>]

  a CLI nobody ships a profile for:
  keysmith add custom --as myagent --bin myagent --args '["-p","{prompt}"]' --parser raw
  an HTTP endpoint nobody ships a profile for:
  keysmith add http --as mygateway --base-url https://llm.internal/v1 --key '{env:MY_KEY}'`;

async function cmdAdd(flags) {
  const name = flags._[0];
  const { CLI_PROFILES, DECISION_PROFILES, HTTP_PROFILES, getProfile, profileNames } = await import('./profiles.js');
  if (!name) {
    return out(`profiles:\n\n  cli     : ${Object.keys(CLI_PROFILES).join(', ')}\n  http    : ${Object.keys(HTTP_PROFILES).join(', ')}\n  decision: ${Object.keys(DECISION_PROFILES).join(', ')}\n\n${ADD_USAGE}`);
  }
  const [{ aliasAllowsExplicitOnly, aliasLegs, configExists, loadConfig, resolveSecret, saveConfig }, { checkAdapter }] = await Promise.all([
    import('./config.js'),
    import('./gateway.js'),
  ]);
  const cfg = configExists() ? loadConfig() : structuredClone(await DEFAULT_CONFIG());
  const id = flags.as || name;
  if (typeof id !== 'string' || !id || /[/\s]/.test(id) || id.startsWith('-') || FORBIDDEN_FIELDS.has(id)) {
    fail(`"${id}" cannot be an adapter id: it becomes the model prefix, so no "/", no spaces, not starting with "-", and not __proto__, prototype or constructor`);
  }
  {
    const { RESERVED_MCP_REASON, isReservedMcpName } = await import('./keys.js');
    if (isReservedMcpName(id)) fail(`"${id}" cannot be an adapter id: ${RESERVED_MCP_REASON}`);
  }
  const profile = getProfile(name);
  let entry;
  if (profile) {
    entry = structuredClone(profile);
  } else {
    // No built-in profile — but `custom`/`http` and an explicit --bin/--base-url are a
    // legitimate way to declare an adapter the shipped profiles have never heard of.
    const generic = Object.hasOwn(GENERIC_PROFILES, name) ? GENERIC_PROFILES[name] : null;
    if (!generic && !flags.bin && !flags.baseUrl && !flags.url) {
      fail(`no built-in profile "${name}". Either pick one of: ${profileNames().join(', ')}\n  or declare your own:\n  keysmith add custom --as ${name} --bin ${name} --args '["-p","{prompt}"]' --parser raw`);
    }
    const kind = flags.kind || generic || (flags.bin ? 'cli' : 'http');
    if (!flags.as && generic) fail(`"${name}" only says the kind — name the adapter itself: --as <id>, which becomes the model prefix`);
    // A hand-written agent runs in an empty directory keysmith owns too, never in whatever
    // directory the gateway happens to run in (under launchd: keysmith's own source tree).
    entry = kind === 'cli' ? { kind: 'cli', bin: flags.bin || id, args: ['{prompt}'], parser: 'raw', cwd: workspaceDir(id), maxConcurrent: 1 } : { kind: 'http', wire: 'openai', baseUrl: flags.baseUrl || flags.url || '', apiKey: flags.key || null };
    entry.note = 'hand-written template — nothing about this argv is verified; `keysmith doctor` and one `keysmith chat` will tell you fast.';
    if (kind === 'http' && !entry.baseUrl) fail('an http adapter needs --base-url https://host/v1');
  }
  if (flags.key) {
    entry.apiKey = looksLikeRef(flags.key) ? flags.key : flags.key;
  }
  if (flags.baseUrl || flags.url) entry.baseUrl = flags.baseUrl || flags.url;
  if ((typeof entry.baseUrl === 'string' && entry.baseUrl.includes('{account}')) || (typeof entry.health?.path === 'string' && entry.health.path.includes('{account}'))) {
    const { fillAccount } = await import('./source.js');
    if (typeof entry.baseUrl === 'string' && entry.baseUrl.includes('{account}')) {
      entry.baseUrl = fillAccount(entry.baseUrl, flags.accountId);
    }
    if (typeof entry.health?.path === 'string' && entry.health.path.includes('{account}')) {
      entry.health.path = fillAccount(entry.health.path, flags.accountId);
    }
  }
  if (flags.bin) entry.bin = flags.bin;
  if (flags.args) entry.args = JSON.parse(flags.args);
  if (flags.parser) entry.parser = flags.parser;
  if (flags.priority != null) entry.priority = Number(flags.priority);
  if (flags.model) entry.models = (entry.models || []).concat(flags.model);
  if (flags.explicitOnly) entry.explicitOnly = true;
  // Re-adding replaces the entry — to pin a binary, to pick up a newer profile — but it never
  // loosens a guard: a mark the old entry had is kept. Dropping one is a `keysmith set`.
  const prev = own(cfg.adapters, id) ? cfg.adapters[id] : null;
  if (prev && typeof prev === 'object') {
    const kept = ['explicitOnly', 'unsafeTools', 'disabled'].filter((k) => prev[k] && !entry[k]);
    for (const k of kept) entry[k] = true;
    // `toolMode: "off"` written on the entry is a choice too: the profile's tool engine stays off.
    // So is unsafeTools: a CLI that kept its own tools never takes a tool request (router.js), so
    // the profile's engine is turned off with the mark kept — not the re-add refused.
    const offByMark = !!entry.unsafeTools && !!entry.toolMode && entry.toolMode !== 'off';
    const toolsOff = (prev.toolMode === 'off' || offByMark) && entry.toolMode && entry.toolMode !== 'off';
    if (toolsOff) entry.toolMode = 'off';
    if (kept.length || toolsOff) {
      const undo = (k) => `keysmith set ${id} ${k} false${k === 'unsafeTools' || (k === 'disabled' && entry.unsafeTools) ? ' --allow-unsafe-tools' : ''}`;
      const all = [...kept, ...(toolsOff ? [offByMark ? 'toolMode off (next to unsafeTools)' : 'toolMode off'] : [])];
      // With the mark, the engine comes back only after the mark goes: the unsafeTools undo comes first.
      const undos = [...kept.map(undo), ...(toolsOff ? [`keysmith set ${id} toolMode ${getProfile(name)?.toolMode || 'auto'}`] : [])];
      out(`  kept ${all.join(', ')} from the "${id}" entry this replaces: a re-add never drops a guard (${undos.join('; ')})`);
    }
  }
  // Refused here what the gateway would refuse to load: an auto-approving argv, a malformed
  // field. Credentials and binaries are only reported below — they can appear later.
  try {
    checkAdapter(id, entry);
  } catch (e) {
    if (!flags.force) fail(`not added: ${e.message}`);
    out(`! saved although "${id}" will not load: ${e.message}`);
  }
  if (entry.kind === 'cli') {
    const { which } = await import('./cli-adapter.js');
    if (!which(entry.bin)) {
      out(`! ${entry.bin} is not on PATH right now — the adapter is saved, \`keysmith doctor\` will keep reporting it until it is`);
    }
  }
  if (entry.unsafeTools) {
    out(`! ${id} can run commands and edit files: keysmith could not take its tools away (unsafeTools).\n  It is added ${entry.disabled ? 'disabled' : 'ENABLED'}, is never an alias leg and is never probed.${entry.disabled ? `\n  To serve it anyway: keysmith set ${id} disabled false --allow-unsafe-tools` : ''}`);
  } else if (entry.explicitOnly) {
    out(`  explicit-only: "${id}" answers requests that name it — never an alias leg, never probed by doctor`);
  }
  if (entry.unsafeTools || entry.explicitOnly) {
    for (const alias of Object.keys(cfg.aliases || {})) {
      if (!entry.unsafeTools && aliasAllowsExplicitOnly(cfg, alias)) continue;
      for (const leg of aliasLegs(cfg, alias)) {
        if (legAdapter(leg) === id) out(`! alias "${alias}" names ${leg}: keysmith skips that leg — keysmith alias ${alias} --drop ${leg}`);
      }
    }
  }
  if (entry.kind === 'http' && entry.apiKey && String(entry.apiKey).startsWith('{env:')) {
    const varName = String(entry.apiKey).slice(5, -1);
    if (!process.env[varName]) out(`! ${varName} is not set in this shell. Either export it, or point at where the key already is:\n  keysmith add ${name} --key "{dotenv:~/project/.env#${varName}}"    (or {file:…}, {json:…#path})`);
  } else if (entry.kind === 'http' && /^\{(file|json|dotenv):/.test(String(entry.apiKey || ''))) {
    const ref = String(entry.apiKey);
    // A reference that can never work is a typo: refuse it rather than save it.
    if (ref.startsWith('{dotenv:') && !/#[A-Za-z_][A-Za-z0-9_]*\}$/.test(ref)) fail('--key: {dotenv:…} names one variable after a #, e.g. {dotenv:~/project/.env#GOOGLE_API_KEY}');
    // Resolved here only to say whether it would load; the value goes nowhere.
    let ok = false;
    let why = '';
    try {
      ok = !!resolveSecret(ref);
    } catch (e) {
      why = ` (${e.message})`;
    }
    if (!ok) out(`! ${ref} does not resolve to a key right now${why} — the adapter is saved, \`keysmith doctor\` will report it until it does`);
  }
  cfg.adapters = cfg.adapters || {};
  cfg.adapters[id] = entry;
  saveConfig(cfg);
  out(`added adapter "${id}" (${entry.kind}) → ${rel(configPath())}\n  models will appear as ${id}/<model>`);
  noteLiveReload(`adapter "${id}"`);
}

function looksLikeRef(v) {
  return /^\{\w+:/.test(v);
}

const legAdapterId = (leg) => String(leg).split('/')[0];

async function cmdRemove(flags) {
  const id = flags._[0];
  if (!id) fail('usage: keysmith remove <adapter>');
  const cfg = await loadOrFail();
  if (!own(cfg.adapters, id)) fail(`no adapter named "${id}"`);
  delete cfg.adapters[id];
  const { aliasLegs, saveConfig } = await import('./config.js');
  saveConfig(cfg);
  out(`removed "${id}"`);
  for (const name of Object.keys(cfg.aliases || {})) {
    const legs = aliasLegs(cfg, name);
    const dead = legs.filter((leg) => legAdapterId(leg) === id);
    if (!dead.length) continue;
    const fix = dead.length === legs.length ? `keysmith alias ${name} --delete` : dead.map((leg) => `keysmith alias ${name} --drop ${leg}`).join(' && ');
    out(`! alias "${name}" still names ${dead.join(', ')}: ${fix}`);
  }
  noteLiveReload(`the removal of "${id}"`);
}

/** Names `keysmith` refuses for a field, an adapter or an alias: they would reach Object.prototype, not the config. */
const FORBIDDEN_FIELDS = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * On an `unsafeTools` adapter, the fields `keysmith set` changes without
 * `--allow-unsafe-tools`: none of them shapes what is spawned or how a run is stopped.
 * Everything else — `stopAtToolCall`, `args`, `resumeArgs`, `bin`, `env`, `cwd`, `parser`,
 * `modelsFrom`, a field added later — is the same decision as serving it.
 */
const SAFE_ON_UNSAFE = new Set(['note', 'provenance', 'models', 'defaultModel', 'priority', 'timeoutMs', 'maxConcurrent', 'maxPromptChars', 'maxTools', 'explicitOnly']);

/** Why setting `field` (entry → next) needs --allow-unsafe-tools, or null when it does not. */
async function unsafeChange(entry, next, field) {
  if (JSON.stringify(entry[field]) === JSON.stringify(next[field])) return null;
  if (entry.unsafeTools) {
    if (field === 'disabled') return next.disabled ? null : 'serving it';
    if (field === 'unsafeTools') return next.unsafeTools ? null : 'taking the mark off';
    if (SAFE_ON_UNSAFE.has(field)) return null;
    return `changing ${field}, which shapes what it runs or how keysmith stops it`;
  }
  // The mark is what lets an auto-approving argv load at all: on an enabled entry, adding it
  // serves an agent that approves its own tool calls.
  if (field === 'unsafeTools' && next.unsafeTools && !next.disabled) {
    const { autoApproveFlag } = await import('./cli-adapter.js');
    const approving = autoApproveFlag(next);
    return approving ? `marking it unsafeTools while its argv passes ${approving}, which serves an agent that approves its own tool calls` : null;
  }
  return null;
}

/**
 * `keysmith set <adapter> <field> <value>` — one field of an attached adapter, so a change
 * to a live config (a model's request defaults, `explicitOnly`, a pinned `bin`) never means
 * opening the file that holds the gateway key. The value is JSON when it parses (`true`,
 * `42`, `["a","b"]`, `{"k":1}`) and a plain string otherwise. Nothing is echoed back: the
 * field might be `apiKey`.
 */
async function cmdSet(flags) {
  const [id, field, raw] = flags._;
  if (id && !field && !flags.unset) return await showAdapter(id);
  if (!id || !field || (raw === undefined && !flags.unset)) {
    fail('usage: keysmith set <adapter> <field> <value>   (value: JSON when it parses, a string otherwise)\n       keysmith set <adapter> <field> --unset');
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field) || FORBIDDEN_FIELDS.has(field)) fail(`"${field}" is not a field name`);
  const cfg = await loadOrFail();
  const [{ saveConfig }, { checkAdapter }] = await Promise.all([import('./config.js'), import('./gateway.js')]);
  if (!own(cfg.adapters, id)) fail(`no adapter named "${id}" — keysmith add <profile> first`);
  const entry = cfg.adapters[id];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`adapter "${id}" is not an object in ${rel(configPath())}`);
  let value;
  if (!flags.unset) {
    try {
      value = JSON.parse(raw);
    } catch {
      value = raw;
    }
  }
  // `media image,pdf` is the list it reads as: the shell is no place to write JSON in.
  if (field === 'media' && typeof value === 'string') value = value.split(',').map((k) => k.trim()).filter(Boolean);
  const next = { ...entry };
  if (flags.unset) delete next[field];
  else next[field] = value;
  // `vision false` means no images, whichever field said there were: image leaves `media` too.
  const imageOff = field === 'vision' && value === false && Array.isArray(next.media) && next.media.includes('image');
  if (imageOff) next.media = next.media.filter((k) => k !== 'image');
  // The mark comes with its consequence: a CLI that kept its own tools takes no tool request, so
  // marking it turns its tool engine off — the way a re-add keeps the mark — rather than failing.
  const engineOff = field === 'unsafeTools' && next.unsafeTools === true && typeof next.toolMode === 'string' && next.toolMode !== 'off' ? next.toolMode : null;
  if (engineOff) next.toolMode = 'off';
  // A tool engine needs its templates: an entry attached before they existed gets the ones its
  // built-in profile has and it lacks (never one it has), when the profile is the same CLI.
  const filled = field === 'toolMode' && !flags.unset && typeof value === 'string' && value !== 'off' && kindOf(next) === 'cli' ? await fillToolTemplates(id, next) : null;
  // Likewise media: `vision true` (or a `media` list) brings the profile's visionArgs, when the entry has none.
  const mediaOn = (field === 'vision' && value === true) || (field === 'media' && Array.isArray(value) && value.length > 0);
  const filledVision = mediaOn && !flags.unset && kindOf(next) === 'cli' ? await fillVisionArgs(id, next) : null;
  // A tool-capable CLI is served only by someone who said so: turning it on, taking the mark
  // off, or changing what it runs and how it is stopped needs the flag that names what it means.
  const unsafe = await unsafeChange(entry, next, field);
  if (unsafe && !flags.allowUnsafeTools) {
    fail(`"${id}" can run commands and edit files: keysmith could not take its tools away, and ${unsafe} needs --allow-unsafe-tools.\n  Serving it means a request through this gateway — from any client holding a key, through the tunnel too — can make it act on this machine.\n  If you accept that: keysmith set ${id} ${field} ${flags.unset ? '--unset' : raw} --allow-unsafe-tools`);
  }
  if (field === 'explicitOnly' && !next.explicitOnly && next.unsafeTools) {
    out(`! "${id}" stays out of aliases anyway: unsafeTools implies explicit-only`);
  }
  // Validate the replacement before it is saved, without resolving its credentials.
  try {
    checkAdapter(id, next);
    if ((field === 'apiKey' || field === 'key') && !flags.unset) await checkKeyRef(value);
  } catch (e) {
    if (!flags.force) fail(`not saved: ${e.message}\n  (--force saves it anyway; the gateway then refuses to load "${id}" until it is fixed)`);
    out(`! saved although "${id}" will not load: ${e.message}`);
  }
  cfg.adapters[id] = next;
  saveConfig(cfg);
  out(`${flags.unset ? 'removed' : 'set'} ${id}.${field} → ${rel(configPath())}`);
  if (filled) out(`  ${filled}`);
  if (filledVision) out(`  ${filledVision}`);
  if (imageOff) out(`  and image out of ${id}.media → ${JSON.stringify(next.media)}`);
  if (engineOff) out(`  and ${id}.toolMode ${engineOff} → off: a CLI marked unsafeTools takes no tool request (after unsafeTools false: keysmith set ${id} toolMode ${engineOff})`);
  if (unsafe) out(`! "${id}": ${unsafe}, with --allow-unsafe-tools. It can run commands and edit files on this machine${next.disabled ? ' once it is enabled' : ''}; it is still never an alias leg.`);
  // Preserve the immediate reload for changes that already signal the running process.
  if (field === 'promptCache' || field === 'creditGuardThreshold' || (field === 'disabled' && !flags.unset && value === true)) {
    if (!(await signalRunningGateway())) noteLiveReload(`${id}.${field}`);
  } else {
    noteLiveReload(`${id}.${field}`);
  }
}

/**
 * The built-in CLI profile an entry was made from, judged by what it runs: the same binary name
 * and the same parser. `[name, profile]`, or null.
 */
async function profileFor(id, entry) {
  const { CLI_PROFILES, FORMER_PARSERS } = await import('./profiles.js');
  const bin = path.basename(String(entry.bin || id));
  const parser = entry.parser || 'raw';
  for (const [name, p] of Object.entries(CLI_PROFILES)) {
    // An entry attached before its profile changed parser (codex: raw, before `--json`) is still that profile's.
    if (path.basename(String(p.bin)) === bin && ((p.parser || 'raw') === parser || Object.hasOwn(FORMER_PARSERS[name] || {}, parser))) return [name, p];
  }
  return null;
}

/**
 * `keysmith set <id> vision true` (or `media …`): the built-in profile's visionArgs, when the entry has none and
 * its profile has them. What was done, in one line, or null (the entry's own visionArgs stand, or
 * there is no profile to take them from — and checkAdapter then says what is missing).
 */
async function fillVisionArgs(id, next) {
  if (next.visionArgs) return null;
  const found = await profileFor(id, next);
  if (!found?.[1].visionArgs) return null;
  next.visionArgs = structuredClone(found[1].visionArgs);
  return `filled from the built-in "${found[0]}" profile: visionArgs`;
}

/**
 * `keysmith set <id> toolMode <mode>`: the tool engine's templates the entry lacks — emulateArgs,
 * the bridge's settings, the workspace files they name (agy's `keysmith-tools` agent) — copied in
 * from its built-in profile. Never over one the entry has. What was done, in one line.
 */
async function fillToolTemplates(id, next) {
  const found = await profileFor(id, next);
  if (!found) {
    return `no built-in profile runs "${path.basename(String(next.bin || id))}" with parser ${next.parser || 'raw'}: EMULATE runs this adapter's own args (set emulateArgs for another argv)`;
  }
  const [name, p] = found;
  const done = [];
  if (p.emulateArgs && !next.emulateArgs) {
    next.emulateArgs = structuredClone(p.emulateArgs);
    done.push('emulateArgs');
  }
  if (p.bridge && !next.bridge) {
    next.bridge = structuredClone(p.bridge);
    done.push('bridge');
  }
  const files = Object.entries(p.workspaceFiles || {}).filter(([rel]) => !Object.hasOwn(next.workspaceFiles || {}, rel));
  if (files.length) {
    // An agent the argv names and agy cannot find is agy's full harness, without a word: the
    // file is written by keysmith into a workspace it owns, or the change is not made.
    if (!next.cwd) fail(`not saved: "${id}" has no cwd, and its ${name} profile's ${files.map(([rel]) => rel).join(', ')} must be written into one keysmith owns — keysmith add ${name} --as ${id} brings the whole profile`);
    next.workspaceFiles = { ...(next.workspaceFiles || {}), ...Object.fromEntries(files) };
    done.push(...files.map(([rel]) => `workspaceFiles[${rel}]`));
  }
  return done.length ? `filled from the built-in "${name}" profile: ${done.join(', ')}` : `the entry already has the "${name}" profile's tool templates`;
}

/**
 * The built-in profile an attached entry was made from: a CLI by what it runs (profileFor), an
 * HTTP adapter by where it goes — the same baseUrl and wire. `[name, profile]`, or null.
 */
async function entryProfile(id, entry) {
  if (kindOf(entry) === 'cli') return await profileFor(id, entry);
  const { DECISION_PROFILES, HTTP_PROFILES } = await import('./profiles.js');
  if (kindOf(entry) === 'decision') {
    for (const [name, p] of Object.entries(DECISION_PROFILES)) {
      if (p.baseUrl === entry.baseUrl || name === id) return [name, p];
    }
    return null;
  }
  for (const [name, p] of Object.entries(HTTP_PROFILES)) {
    if (p.baseUrl === entry.baseUrl && (p.wire || 'openai') === (entry.wire || 'openai')) return [name, p];
  }
  return null;
}

/** Fields shown by name only: a key, or a map that may hold one (`env: {ANTHROPIC_API_KEY}`, `headers`). */
const HIDDEN_FIELDS = new Set(['apiKey', 'key']);
const NAMES_ONLY_FIELDS = new Set(['env', 'headers']);

/** A field's value as `keysmith set <adapter>` and `upgrade` print it: short, and never a secret. */
function showValue(field, v) {
  if (v === undefined) return '—';
  if (HIDDEN_FIELDS.has(field)) return v && !looksLikeRef(String(v)) ? '(literal, hidden)' : String(v);
  if (NAMES_ONLY_FIELDS.has(field) && v && typeof v === 'object') return truncate(`{${Object.keys(v).join(', ')}}`, 60);
  const s = JSON.stringify(v);
  if (s.length <= 60 || typeof v !== 'object' || v === null) return truncate(s, 60);
  return Array.isArray(v) ? `[${v.length} items]` : truncate(`{${Object.keys(v).join(', ')}}`, 60);
}

/** Fields worth knowing about that an entry may not have yet, by kind (docs/adapters.md has them all). */
const SETTABLE = {
  cli: ['disabled', 'explicitOnly', 'priority', 'timeoutMs', 'maxConcurrent', 'maxPromptChars', 'maxTools', 'models', 'defaultModel', 'toolMode', 'media', 'vision', 'maxImages', 'maxImageBytes', 'maxFiles', 'maxFileBytes', 'stopAtToolCall', 'workspaceFilesCustom', 'allowUnverifiedVersion', 'stripSystemPrompt', 'systemFlag', 'promptVia', 'env'],
  http: ['disabled', 'explicitOnly', 'priority', 'timeoutMs', 'maxConcurrent', 'maxTools', 'models', 'defaultModel', 'healthPath', 'modelParams', 'modelMap', 'headers', 'stripModelPrefix', 'thoughtSignatures', 'streamUsage', 'modelCheck', 'promptCache', 'media', 'vision', 'maxImages', 'maxImageBytes', 'maxFiles', 'maxFileBytes', 'mediaHeaders'],
  decision: ['disabled', 'priority', 'timeoutMs', 'models', 'headers', 'baseUrl'],
};

/**
 * `keysmith set <adapter>`: the entry's fields beside its built-in profile's — `=` the same, `≠`
 * changed (the profile's value after it), `+` the profile has it and the entry does not
 * (`keysmith upgrade` brings it), `·` the entry's own — and the common fields it does not set.
 */
async function showAdapter(id) {
  const cfg = await loadOrFail();
  if (!own(cfg.adapters, id)) fail(`no adapter named "${id}" — keysmith add <profile> first`);
  const entry = cfg.adapters[id];
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`adapter "${id}" is not an object in ${rel(configPath())}`);
  const found = await entryProfile(id, entry);
  const p = found?.[1] || {};
  const kind = kindOf(entry);
  const lines = [`${id}  ${kind}${found ? ` · built-in profile "${found[0]}"` : ' · no built-in profile'}`];
  const row = (mark, field, value, after = '') => lines.push(`  ${mark} ${field.padEnd(16)} ${value}${after}`);
  for (const [field, v] of Object.entries(entry)) {
    if (!Object.hasOwn(p, field)) row('·', field, showValue(field, v));
    else if (JSON.stringify(p[field]) === JSON.stringify(v)) row('=', field, showValue(field, v));
    else row('≠', field, showValue(field, v), `   profile: ${showValue(field, p[field])}`);
  }
  const missing = Object.keys(p).filter((f) => !Object.hasOwn(entry, f));
  for (const field of missing) row('+', field, '—', `   profile: ${showValue(field, p[field])}`);
  const more = SETTABLE[kind].filter((f) => !Object.hasOwn(entry, f) && !Object.hasOwn(p, f));
  if (more.length) lines.push(`  also settable: ${more.join(', ')} (docs/adapters.md)`);
  lines.push(`  change one: keysmith set ${id} <field> <value>${missing.length ? ` · what the profile has and this lacks: keysmith upgrade ${id}` : ''}`);
  out(lines.join('\n'));
}

/** Profile text `upgrade` refreshes without being asked: what the profile says it verified, and its advice. */
const PROFILE_TEXT = new Set(['provenance', 'note', 'verifiedVersion']);

function hasStaleWorkspaceFiles(entry, profile, take) {
  if (!profile?.workspaceFiles || take.includes('workspaceFiles') || entry?.workspaceFilesCustom) return false;
  if (!Object.hasOwn(entry, 'workspaceFiles')) return false;
  const actual = entry.workspaceFiles;
  if (!actual || typeof actual !== 'object') return true;
  return Object.entries(profile.workspaceFiles).some(([file, content]) => !Object.hasOwn(actual, file) || actual[file] !== content);
}

/**
 * What `keysmith upgrade` would do to one entry: `{ next, added, refreshed, taken, kept }`, the
 * field names in each. A field the entry lacks is added; `provenance` and `note` are refreshed; a
 * field the entry has with another value is kept, unless `take` names it. `workspaceFiles` is a
 * map of files, so a file the entry lacks is added and one it has is kept. When `workspaceFiles`
 * keeps stale files, `provenance` and `verifiedVersion` are not refreshed so version/workspace
 * warnings still fire until `--take workspaceFiles` is used. A guard is never loosened, and a CLI
 * marked unsafeTools gets no tool engine.
 */
function upgradePlan(id, entry, profile, take = []) {
  const next = structuredClone(entry);
  const plan = { next, added: [], refreshed: [], taken: [], kept: [] };
  const staleWs = hasStaleWorkspaceFiles(entry, profile, take);
  for (const [field, v] of Object.entries(profile)) {
    if (staleWs && (field === 'provenance' || field === 'verifiedVersion') && !take.includes(field)) {
      continue;
    }
    if (take.includes(field) && JSON.stringify(entry[field]) !== JSON.stringify(v)) {
      next[field] = structuredClone(v);
      plan.taken.push(field);
    } else if (!Object.hasOwn(entry, field)) {
      if (field === 'toolMode' && entry.unsafeTools && v !== 'off') continue;
      next[field] = structuredClone(v);
      plan.added.push(field);
    } else if (JSON.stringify(entry[field]) === JSON.stringify(v)) {
      continue;
    } else if (PROFILE_TEXT.has(field)) {
      next[field] = v;
      plan.refreshed.push(field);
    } else if (field === 'workspaceFiles' && entry[field] && typeof entry[field] === 'object') {
      for (const [file, content] of Object.entries(v)) {
        if (!Object.hasOwn(entry[field], file)) {
          next[field] = { ...next[field], [file]: content };
          plan.added.push(`workspaceFiles[${file}]`);
        } else if (entry[field][file] !== content) plan.kept.push(`workspaceFiles[${file}]`);
      }
    } else {
      plan.kept.push(field);
    }
  }
  // As a re-add: a mark the entry had stays, whatever the profile says.
  for (const k of ['explicitOnly', 'unsafeTools', 'disabled']) if (entry[k]) next[k] = true;
  return plan;
}

/**
 * `keysmith upgrade [<adapter>…] [--apply] [--take <field,…>]`: bring attached adapters up to their
 * built-in profiles — what a profile gained since the entry was copied (vision, a tool engine's
 * templates), without a re-add and without touching what was changed on the entry. A dry run
 * unless --apply; with no adapter named, every entry that has a profile. Every entry is checked as
 * `set` checks one before anything is written, and one that fails stops them all.
 */
async function cmdUpgrade(flags) {
  const cfg = await loadOrFail();
  const [{ saveConfig }, { checkAdapter }] = await Promise.all([import('./config.js'), import('./gateway.js')]);
  const ids = flags._.length ? flags._ : Object.keys(cfg.adapters || {});
  const take = typeof flags.take === 'string' ? flags.take.split(',').map((f) => f.trim()).filter(Boolean) : [];
  if (flags.take !== undefined && !take.length) fail('--take names fields: --take workspaceFiles,bridge');
  if (take.length && !flags._.length) fail('--take changes fields you changed yourself: name the adapter it is for — keysmith upgrade <adapter> --take ' + take.join(','));
  const lines = [];
  const plans = [];
  const refused = [];
  for (const id of ids) {
    if (!own(cfg.adapters, id)) fail(`no adapter named "${id}" — keysmith add <profile> first`);
    const entry = cfg.adapters[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`adapter "${id}" is not an object in ${rel(configPath())}`);
    const found = await entryProfile(id, entry);
    if (!found) {
      if (flags._.length) lines.push(`${id}: no built-in profile runs it — nothing to upgrade from`);
      continue;
    }
    const [name, profile] = found;
    const unknown = take.filter((f) => !Object.hasOwn(profile, f));
    if (unknown.length) fail(`--take ${unknown.join(',')}: the "${name}" profile has no such field`);
    const plan = upgradePlan(id, entry, profile, take);
    const changed = [...plan.added, ...plan.refreshed, ...plan.taken];
    if (!changed.length) {
      lines.push(`${id} ← "${name}": up to date${plan.kept.length ? ` (yours kept: ${plan.kept.join(', ')})` : ''}`);
      continue;
    }
    lines.push(`${id} ← "${name}"`);
    for (const f of plan.added) lines.push(`  + ${f.padEnd(16)} ${f.startsWith('workspaceFiles[') ? 'a file of the profile' : showValue(f, profile[f])}`);
    for (const f of plan.taken) lines.push(`  ← ${f.padEnd(16)} ${showValue(f, profile[f])}   was: ${showValue(f, entry[f])}`);
    for (const f of plan.refreshed) lines.push(`  ~ ${f.padEnd(16)} the profile's current text`);
    for (const f of plan.kept) {
      const value = f.startsWith('workspaceFiles[') ? 'yours differs from the profile' : `yours: ${showValue(f, entry[f])} · profile: ${showValue(f, profile[f])}`;
      lines.push(`  = ${f.padEnd(16)} ${value}`);
    }
    // What `set` would refuse field by field, refused here too: an unsafeTools entry changes
    // what it runs only with the flag, and nothing is saved that the gateway would not load.
    let unsafe = null;
    for (const f of changed) {
      unsafe = await unsafeChange(entry, plan.next, f.replace(/\[.*$/, ''));
      if (unsafe) break;
    }
    if (unsafe && !flags.allowUnsafeTools) refused.push(`${id}: it can run commands and edit files, and ${unsafe} needs --allow-unsafe-tools`);
    try {
      checkAdapter(id, plan.next);
    } catch (e) {
      // A refusal that names fields to take together (an argv and the parser that reads it):
      // the one command that takes them with the ones asked for.
      const together = e.take?.length && take.length ? [...new Set([...take, ...e.take])] : null;
      refused.push(`${id}: ${e.message}${together ? `\n  with the fields you named: keysmith upgrade ${id} --take ${together.join(',')} --apply` : ''}`);
    }
    plans.push([id, plan]);
  }
  if (!lines.length) lines.push('no attached adapter has a built-in profile to upgrade from');
  out(lines.join('\n'));
  if (!plans.length) return;
  if (refused.length) fail(`not upgraded: ${refused.join('\n  ')}`);
  if (!flags.apply) {
    out(`\ndry run, nothing written — to write it: keysmith upgrade ${flags._.join(' ')}${flags._.length ? ' ' : ''}--apply${take.length ? ` --take ${take.join(',')}` : ''}${flags.allowUnsafeTools ? ' --allow-unsafe-tools' : ''}${plans.some(([, p]) => p.kept.length) && !take.length ? '\n  (a field marked = is yours and stays; --take <field,…> replaces it with the profile\'s)' : ''}`);
    return;
  }
  for (const [id, plan] of plans) cfg.adapters[id] = plan.next;
  saveConfig(cfg);
  out(`\nupgraded ${plans.map(([id]) => id).join(', ')} → ${rel(configPath())}`);
  noteLiveReload(`the upgrade to ${plans.map(([id]) => id).join(', ')}`);
}

/** `keysmith enable|disable <adapter>`: `keysmith set <adapter> disabled false|true`, with its checks. */
function cmdEnable(flags, disabled) {
  const [id, ...extra] = flags._;
  if (!id || extra.length) fail(`usage: keysmith ${disabled ? 'disable' : 'enable'} <adapter>`);
  return cmdSet({ ...flags, _: [id, 'disabled', String(disabled)] });
}

/** `keysmith vision <adapter> on|off`: `keysmith set <adapter> vision true|false`, visionArgs filled in as set fills them. */
function cmdVision(flags) {
  const [id, state, ...extra] = flags._;
  const value = { on: 'true', true: 'true', off: 'false', false: 'false' }[state];
  if (!id || !value || extra.length) fail('usage: keysmith vision <adapter> on|off');
  return cmdSet({ ...flags, _: [id, 'vision', value] });
}

/** `keysmith tools <adapter> off|emulate|mcp|auto`: `keysmith set <adapter> toolMode <mode>`, its templates filled in as set fills them. */
function cmdTools(flags) {
  const [id, mode, ...extra] = flags._;
  if (!id || !['off', 'emulate', 'mcp', 'auto'].includes(mode) || extra.length) fail('usage: keysmith tools <adapter> off|emulate|mcp|auto');
  return cmdSet({ ...flags, _: [id, 'toolMode', mode] });
}

/**
 * An `apiKey` reference the gateway could never resolve — an unknown kind, a `{dotenv:…}`
 * with no `#NAME`, a JSON file that does not parse — throws, as it would at load. One that is
 * well-formed but empty in this shell is only said: launchd's environment is not this one.
 * `{env:…}` and `{exec:…}` are not resolved here, and nothing about the value is printed.
 */
async function checkKeyRef(value) {
  if (value == null || value === false) return;
  if (typeof value !== 'string') throw new Error('apiKey must be a string reference, e.g. {env:GOOGLE_API_KEY}');
  const m = value.match(/^\{(\w+):([\s\S]*)\}$/);
  if (!m) return; // a literal key
  if (!['env', 'file', 'json', 'dotenv', 'exec'].includes(m[1])) throw new Error(`apiKey reference: unknown kind "${m[1]}" — env, file, json, dotenv or exec`);
  if (m[1] === 'env' || m[1] === 'exec') return;
  const { resolveSecret } = await import('./config.js');
  let ok = false;
  try {
    ok = !!resolveSecret(value);
  } catch (e) {
    throw new Error(`apiKey reference: ${e.message}`);
  }
  if (!ok) out('! the apiKey reference does not resolve to a key right now — saved; `keysmith doctor` reports it until it does');
}

/** The adapter part of an alias leg: everything before the first slash. */
function legAdapter(leg) {
  const s = String(leg);
  const i = s.indexOf('/');
  return i < 0 ? s : s.slice(0, i);
}

/**
 * `keysmith alias` — the alias chains, without opening the config file:
 *
 *   keysmith alias                              every alias and its legs
 *   keysmith alias <name> <leg> [leg…]          set the chain (replaces it)
 *   keysmith alias <name> --prepend <leg>       put a leg first (moved there if already in it)
 *   keysmith alias <name> --append <leg>        put a leg last (moved there if already in it)
 *   keysmith alias <name> --drop <leg>          take a leg out
 *   keysmith alias <name> <leg>… --local-only   require loopback keyless zero-cost HTTP legs only
 *   keysmith alias <name> <leg>… --allow-explicit-only  permit explicit-only legs in this chain only
 *   keysmith alias <name> --delete              remove the alias
 *
 * A leg must name an attached adapter (`--force` saves one that is not attached yet). Tool-capable
 * adapters are never allowed in aliases; explicit-only adapters require `--allow-explicit-only` on the alias.
 */
function aliasBadges({ localOnly = false, allowExplicit = false } = {}) {
  return `${localOnly ? '  [local-only]' : ''}${allowExplicit ? '  [explicit-only legs allowed]' : ''}`;
}

async function cmdAlias(flags) {
  const [name, ...legs] = flags._;
  const cfg = await loadOrFail();
  const { aliasAllowsExplicitOnly, aliasLegs, isLocalOnlyAlias } = await import('./config.js');
  cfg.aliases = cfg.aliases || {};
  if (!name) {
    const names = Object.keys(cfg.aliases);
    if (!names.length) return out('no aliases — keysmith alias <name> <adapter/model> [<adapter/model>…]');
    const missing = (a) => {
      const ids = [...new Set(aliasLegs(cfg, a).map(legAdapterId))].filter((id) => !own(cfg.adapters, id));
      return ids.length ? `   ! no adapter named ${ids.map((id) => `"${id}"`).join(', ')}` : '';
    };
    return out(
      names
        .map((a) => `${a.padEnd(12)} ${aliasLegs(cfg, a).join('  →  ')}${aliasBadges({ localOnly: isLocalOnlyAlias(cfg, a), allowExplicit: aliasAllowsExplicitOnly(cfg, a) })}${missing(a)}`)
        .join('\n'),
    );
  }
  const [aliasAdmin, { applyKeyChange, KeyAdminError }] = await Promise.all([import('./alias-admin.js'), import('./key-admin.js')]);
  let edit;
  try {
    const spec = {
      name,
      legs,
      prepend: flags.prepend,
      append: flags.append,
      drop: flags.drop,
      delete: flags.delete,
      allowExplicitOnly: flags.allowExplicitOnly,
      noAllowExplicitOnly: flags.noAllowExplicitOnly,
      localOnly: flags.localOnly,
      noLocalOnly: flags.noLocalOnly,
      force: flags.force,
    };
    edit = aliasAdmin.applyAliasEdit(cfg, spec);
    // The file is read again under its lock, so an edit made since (the panel, another command) stays.
    if (edit.result.changed) edit = applyKeyChange(cfg._path, (doc) => aliasAdmin.applyAliasEdit(doc, spec));
  } catch (e) {
    if (e instanceof aliasAdmin.AliasAdminError) fail(e.message, e.code);
    if (e instanceof KeyAdminError) fail(e.message);
    throw e;
  }
  const { chain, deleted, allowExplicitOnly, localOnly } = edit.result;
  if (!edit.result.changed) {
    return out(`${name.padEnd(12)} ${chain.join('  →  ')}${aliasBadges({ localOnly, allowExplicit: allowExplicitOnly })}`);
  }
  if (deleted) {
    out(`removed alias "${name}"`);
    return noteLiveReload(`the removal of alias "${name}"`);
  }
  out(`alias "${name}": ${chain.join('  →  ')}${aliasBadges({ localOnly, allowExplicit: allowExplicitOnly })}`);
  // The same check doctor and the status page run, so a model the adapter does not list is
  // said now rather than discovered as a slow failover later.
  const { gateway } = await buildGateway(await loadOrFail());
  for (const p of gateway.aliasIssues[name] || []) warn(`! ${p}`);
  noteLiveReload(`alias "${name}"`);
}

async function cmdAdapters() {
  const [{ configExists, loadConfig }, { CLI_PROFILES, DECISION_PROFILES, HTTP_PROFILES }] = await Promise.all([
    import('./config.js'),
    import('./profiles.js'),
  ]);
  const cfg = configExists() ? loadConfig() : { adapters: {} };
  const attached = Object.entries(cfg.adapters || {});
  const which = attached.some(([, a]) => kindOf(a) === 'cli') ? (await import('./cli-adapter.js')).which : null;
  const { problem, closed, lines: closedText } = await closedLines();
  const lines = problem ? [...closedText, ''] : [];
  lines.push('attached:');
  if (!attached.length) lines.push('  (none — keysmith add <profile>)');
  for (const [id, a] of attached) {
    const k = kindOf(a);
    const state = k === 'cli' ? (which(a.bin || id) ? 'binary ok' : `MISSING ${a.bin || id}`) : k === 'decision' ? `${a.baseUrl || ''}` : `key ${maskRef(a.apiKey)}`;
    const marks = `${a.disabled ? ' · disabled' : ''}${closed.has(id) ? ' · closed' : ''}${a.unsafeTools ? ' · unsafeTools' : a.explicitOnly ? ' · explicit-only' : ''}${a.toolMode && a.toolMode !== 'off' ? ` · toolMode ${a.toolMode}` : ''}${a.maxTools != null ? ` · maxTools ${a.maxTools}` : ''}`;
    lines.push(`  ${id.padEnd(14)} ${String(a.kind).padEnd(8)} ${a.wire || a.parser || ''}  ${state}${marks}`);
    if (a.kind === 'http' && a.promptCache && a.promptCache.mode && a.promptCache.mode !== 'off' && (a.wire || 'openai') !== 'anthropic') {
      lines.push(`  ! ${id}: promptCache is on but its wire is ${a.wire || 'openai'}; only the anthropic wire carries cache_control, so nothing is cached`);
    }
  }
  lines.push('');
  lines.push('profiles:');
  lines.push(`  cli     : ${Object.keys(CLI_PROFILES).join(', ')}`);
  lines.push(`  http    : ${Object.keys(HTTP_PROFILES).join(', ')}`);
  lines.push(`  decision: ${Object.keys(DECISION_PROFILES).join(', ')}`);
  out(lines.join('\n'));
}

function maskRef(ref) {
  if (!ref) return 'none';
  if (looksLikeRef(ref)) return ref;
  return `{env:KEYSMITH_${'X'.repeat(4)}} (literal, stored 0600) ` + '•'.repeat(Math.min(8, String(ref).length));
}

/* ------------------------------------------------------------------------ models */

/** Where the Kiro credit guard keeps its readings between processes (src/credit-guard.js). */
function creditStatePath() {
  return path.join(dataDir(), 'credit-guard.json');
}

async function buildGateway(cfg, { deferAdapterChecks = false } = {}) {
  const [{ Gateway }, { UsageLog }, { CreditGuard }] = await Promise.all([
    import('./gateway.js'),
    import('./usage.js'),
    import('./credit-guard.js'),
  ]);
  const usage = new UsageLog(undefined, { pricing: cfg?.pricing });
  // Under launchd this stderr is a log file. Adapter errors quote whatever a CLI printed,
  // which can be a prompt that held the key, so every line is redacted on the way out.
  const log = process.env.KEYSMITH_VERBOSE ? (m) => process.stderr.write(`[keysmith] ${redactSecrets(m)}\n`) : () => {};
  // The credit guard says a failed reading, or an adapter it holds back, whether or not the rest
  // is verbose: at most a line per ten minutes, and the one sign that a guard is blind.
  // So does the breaker when it stops a source, and a notify command that fails.
  const always = (m) => process.stderr.write(`[keysmith] ${redactSecrets(m)}\n`);
  const creditGuard = new CreditGuard({ statePath: creditStatePath(), log: always });
  return { gateway: new Gateway(cfg, { log, warn: always, usage, deferAdapterChecks, creditGuard }), usage, log };
}

async function cmdModels(flags) {
  const cfg = await loadOrFail();
  const { gateway } = await buildGateway(cfg);
  const { models, errors } = await gateway.listModels({ refresh: !!flags.refresh });
  if (!models.length) {
    out('no models resolved. Adapters that need credentials/binaries are skipped silently — run `keysmith doctor`.');
  } else {
    const width = Math.max(...models.map((m) => m.id.length)) + 2;
    out(models.map((m) => `${m.id.padEnd(width)} ${m.keysmith.kind === 'cli' ? 'cli' : 'http'} ${m.keysmith.contextWindow ? 'ctx ' + m.keysmith.contextWindow : ''}`).join('\n'));
  }
  for (const e of errors) warn(`! ${e}`);
}

/* -------------------------------------------------------------------- serve/start */

async function cmdServe(flags) {
  const cfg = await loadOrFail();
  const [
    { resolveTaskClasses },
    { authEnabled },
    { createServer, hasTunnelConfigured, isLoopbackHost, LEGACY_MAX_CONCURRENT_WARNING },
    { secureLogFiles },
    { accountHmacKey, execAccountMigrationWarnings },
    { resolveCacheConfig },
    { resolveBreakerConfig },
    { resolveStructuredConfig },
    { resolveRoutingOrder },
    { resolveWhenBusy },
  ] = await Promise.all([
    import('./task-class.js'),
    import('./keys.js'),
    import('./server.js'),
    import('./logfiles.js'),
    import('./usage.js'),
    import('./response-cache.js'),
    import('./circuit-breaker.js'),
    import('./structured-output.js'),
    import('./leg-latency.js'),
    import('./leg-busy.js'),
  ]);
  if (flags.port) cfg.port = Number(flags.port);
  if (flags.host) cfg.host = flags.host;
  // isLoopbackHost('') is true, but listen(port, null) and listen(port, '') bind every interface.
  // A null, non-string, or blank host is therefore not a loopback bind. Auth on still listens
  // on the configured value (including null); auth off never reaches listen in that case.
  const bindHost = typeof cfg.host === 'string' ? cfg.host.trim() : '';
  if (!authEnabled(cfg) && (flags.tunnel || hasTunnelConfigured(cfg) || !bindHost || !isLoopbackHost(bindHost))) {
    fail('refusing to start with auth.enabled === false when a tunnel is configured or host is not loopback');
  }
  const listenHost = bindHost || cfg.host;
  // launchd opened its log before this process started, with the default umask: tighten
  // that, and anything an older keysmith left behind, before the first line is written.
  const secured = secureLogFiles();
  try {
    accountHmacKey();
  } catch (e) {
    fail(e.message);
  }
  const { gateway, usage, log } = await buildGateway(cfg, { deferAdapterChecks: true });
  const routeUse = cfg?.log?.usage === false ? null : routeCounter();
  const server = createServer(gateway, cfg, { usage, log, logRoutingReload: warn, tunnelActive: !!flags.tunnel, routeUse });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, listenHost, resolve);
  });
  const local = `http://${listenHost}:${cfg.port}`;
  out(`keysmith listening on ${local}/v1  (status page at ${local}/)`);
  out(`  adapters: ${gateway.publicAdapters.map((a) => a.id).join(', ') || 'none — keysmith add <profile>'}`);
  // This banner is launchd's log file and keysmith.log: the key is named, never printed.
  out(`  key     : ${await keyBanner(cfg)}`);
  // A key whose scope cannot be read reaches nothing: said at start, where the owner looks.
  for (const issue of await keyProblems(cfg)) warn(`! auth.keys: ${issue}`);
  if (Number(cfg?.limits?.maxConcurrent) === 4) warn(`! ${LEGACY_MAX_CONCURRENT_WARNING}`);
  const cacheResolved = resolveCacheConfig(cfg?.cache);
  if (cacheResolved.error) warn(`! cache: ${cacheResolved.error}`);
  else if (cacheResolved.warning) warn(`! cache: ${cacheResolved.warning}`);
  const breakerResolved = resolveBreakerConfig(cfg?.circuitBreaker, cfg?.adapters);
  if (breakerResolved.error) warn(`! circuitBreaker: ${breakerResolved.error}`);
  const { resolveNotifyConfig } = await import('./notify.js');
  const notifyResolved = resolveNotifyConfig(cfg?.notify);
  if (notifyResolved.error) warn(`! ${notifyResolved.error}`);
  const orderResolved = resolveRoutingOrder(cfg);
  if (orderResolved.error) warn(`! ${orderResolved.error}`);
  const busyResolved = resolveWhenBusy(cfg);
  if (busyResolved.error) warn(`! ${busyResolved.error}`);
  const structuredResolved = resolveStructuredConfig(cfg?.structuredOutput);
  if (structuredResolved.error) warn(`! structuredOutput: ${structuredResolved.error}`);
  for (const e of resolveTaskClasses(cfg).errors) warn(`! ${e}`);
  if (!process.env.KEYSMITH_VERBOSE || !gateway._warnedExecMigration) {
    for (const w of execAccountMigrationWarnings(cfg, usage, { checkDisk: true })) warn(`! ${w}`);
  }
  await gateway.checkAdapters({ log: (w) => warn(`! ${w}`) });
  // Kiro's plan, read now and kept fresh in the background (every ten minutes per login), so no
  // kiro request — a failover leg least of all — waits for a reading. The adapters are looked up
  // on each tick: a config reload that adds or drops a kiro entry is followed.
  const guarded = [...gateway.adapters.values()].filter((a) => a.creditGuard && !a.disabled);
  if (guarded.length) {
    out(`  credits : ${guarded.map((a) => (a.creditGuard.off ? `${a.id} guard off (never held back)` : `${a.id} held back at ${Math.round(a.creditGuard.threshold * 1000) / 10}% of its Kiro plan`)).join(', ')} (read every 10 min)`);
  }
  gateway.creditGuard.keepFresh(() => [...gateway.adapters.values()]);
  if (secured.changed.length) out(`  logs    : tightened ${secured.changed.length} file(s)/dir(s) to 0600/0700`);
  for (const f of secured.failed) warn(`! could not tighten ${f}`);
  // The MCP bridge (agy's toolMode auto/mcp): its socket, and what a gateway killed before it
  // could clean up left behind. A bridge that cannot listen leaves tool requests to EMULATE.
  if (gateway.toolEngines.mcp) {
    try {
      await gateway.toolEngines.mcp.start();
      out(`  bridge  : ${rel(gateway.toolEngines.mcp.hub.socketPath)}`);
    } catch (e) {
      warn(`! MCP bridge: ${redactSecrets(e.message)} — tool requests run as EMULATE (toolMode auto) or fail (toolMode mcp)`);
    }
  }
  await writePid(cfg.port, process.pid);

  let tn = null;
  if (flags.tunnel) {
    const tunnel = await import('./tunnel.js');
    const named = cfg.tunnel?.name && tunnel.readTunnelConfig();
    tn = tunnel.startTunnel({
      port: cfg.port,
      name: named ? cfg.tunnel.name : null,
      hostname: named ? cfg.tunnel.hostname : null,
      configFile: named ? cfg.tunnel.configFile : null,
      onLog: (m) => log(m),
    });
    out(`  tunnel  : starting cloudflared (${named ? 'named' : 'quick'})…`);
    setTimeout(() => {
      if (tn.url) out(`  public  : ${tn.url}/v1`);
      else if (tn.mode === 'quick') out('  public  : still negotiating; watch `keysmith tunnel status`');
    }, 3500);
  }

  const shutdown = (sig) => {
    out(`\n${sig} — closing`);
    routeUse?.flush();
    tn?.stop();
    // The bridge's waiting CLIs are stopped (their process groups), and their files removed once
    // they are gone, before the process ends.
    Promise.allSettled([gateway.close(), new Promise((r) => server.close(r))]).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 8000).unref();
    removePid();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  await new Promise((resolve) => {
    server.on('close', resolve);
  });
}

function pidFile() {
  return path.join(dataDir(), 'keysmith.pid');
}
async function keyBanner(cfg) {
  const { authEnabled, parseKeys } = await import('./keys.js');
  if (!authEnabled(cfg)) return 'none — auth is disabled';
  const parsed = parseKeys(Array.isArray(cfg.auth?.keys) ? cfg.auth.keys : []);
  if (!parsed.entries.length) return 'none';
  const scoped = parsed.entries.filter((e) => e.scope).length;
  const first = parsed.entries[0];
  const firstDisp = first.key ? redactKey(first.key) : `fp:${first.fp} [hashed]`;
  return `${firstDisp}${parsed.entries.length > 1 ? ` (+${parsed.entries.length - 1} more${scoped ? `, ${scoped} with a scope` : ''})` : ''} — full key: \`keysmith key list --reveal\`, in a terminal`;
}

/** What `serve` says about `auth.keys` at start: entries it cannot read, and patterns that name nothing. */
async function keyProblems(cfg) {
  const { authEnabled, parseKeys, scopeWarnings } = await import('./keys.js');
  const { entries, issues } = parseKeys(Array.isArray(cfg.auth?.keys) ? cfg.auth.keys : []);
  return [...issues, ...(authEnabled(cfg) ? scopeWarnings(cfg, entries).map((w) => w.message) : [])];
}

async function writePid(port, pid) {
  const { ensurePrivateDir, FILE_MODE } = await import('./logfiles.js');
  ensurePrivateDir(dataDir());
  fs.writeFileSync(pidFile(), JSON.stringify({ pid, port, config: path.resolve(configPath()), at: new Date().toISOString() }), { mode: FILE_MODE });
}
function removePid() {
  try { fs.unlinkSync(pidFile()); } catch {}
}
function readPid() {
  try {
    return JSON.parse(fs.readFileSync(pidFile(), 'utf8'));
  } catch {
    return null;
  }
}

async function isKeysmithServeProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const { execFileSync } = await import('node:child_process');
    const cmd = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /\b(?:keysmith|cli\.js)\b.*\bserve\b/.test(cmd);
  } catch {
    return false;
  }
}

async function runningGatewayPid() {
  const rec = readPid();
  if (!Number.isInteger(rec?.pid) || rec.pid <= 0 || !alive(rec.pid)) return null;
  if (typeof rec.config !== 'string' || !rec.config || path.resolve(rec.config) !== path.resolve(configPath())) return null;
  return await isKeysmithServeProcess(rec.pid) ? rec.pid : null;
}

async function signalRunningGateway() {
  const pid = await runningGatewayPid();
  if (pid === null) return false;
  try {
    process.kill(pid, 'SIGHUP');
    return true;
  } catch {
    return false;
  }
}

async function cmdStart(flags) {
  const rec = readPid();
  if (rec && alive(rec.pid)) return out(`already running (pid ${rec.pid}, port ${rec.port})`);
  const [{ spawn }, { openPrivateLog, secureLogFiles }] = await Promise.all([
    import('node:child_process'),
    import('./logfiles.js'),
  ]);
  const logFile = path.join(dataDir(), 'keysmith.log');
  secureLogFiles();
  const fd = openPrivateLog(logFile);
  const child = spawn(process.execPath, [currentEntry(), 'serve', ...(flags.tunnel ? ['--tunnel'] : [])], {
    detached: true,
    stdio: ['ignore', fd, fd],
    env: process.env,
  });
  child.unref();
  fs.closeSync(fd);
  out(`started pid ${child.pid}; log ${rel(logFile)}\n  tail -f ${rel(logFile)}`);
}

function currentEntry() {
  return new URL('./cli.js', import.meta.url).pathname;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function cmdStop() {
  const rec = readPid();
  if (!rec || !alive(rec.pid)) return out('not running');
  process.kill(rec.pid, 'SIGTERM');
  removePid();
  out(`stopped pid ${rec.pid}`);
}

/* ---------------------------------------------------------------------- service */

async function cmdInstallService(flags = {}) {
  const [service, { secureLogFiles }] = await Promise.all([import('./service.js'), import('./logfiles.js')]);
  const platform = service.assertSupportedPlatform();
  const cfg = await loadOrFail();
  const named = cfg.tunnel?.name && cfg.tunnel?.configFile ? cfg.tunnel : null;
  if (!named) {
    out(
      platform === 'linux'
        ? 'no named tunnel configured — installing the gateway unit only.'
        : 'no named tunnel configured — installing the gateway agent only.'
    );
    out('(a quick tunnel earns nothing from persistence: the hostname is random every start)\n');
  }
  const cloudflared = named ? (await import('./tunnel.js')).cloudflaredBin() : null;
  if (named && !cloudflared) fail('named tunnel configured but cloudflared is not on PATH — install it first');
  if (named && !fs.existsSync(named.configFile)) fail(`ingress file missing: ${rel(named.configFile)} — re-run \`keysmith tunnel setup <hostname> --yes\``);

  if (platform === 'linux') {
    const dir = service.systemdUserDir();
    const gwFile = path.join(dir, service.systemdUnits.gateway);
    const tnFile = named ? path.join(dir, service.systemdUnits.tunnel) : null;
    if (flags.dryRun) {
      out(`${gwFile}:\n${service.gatewayUnit({ nodeBin: process.execPath, entry: currentEntry(), port: cfg.port })}`);
      if (named) out(`${tnFile}:\n${service.tunnelUnit({ cloudflared, name: named.name, configFile: named.configFile })}`);
      out('commands:');
      out('  systemctl --user daemon-reload');
      out(`  systemctl --user enable --now ${service.systemdUnits.gateway}`);
      if (named) out(`  systemctl --user enable --now ${service.systemdUnits.tunnel}`);
      out('\ndry run: nothing written, nothing loaded — without --dry-run these write the units and enable them');
      return;
    }

    const res = await service.installService({
      nodeBin: process.execPath,
      entry: currentEntry(),
      port: cfg.port,
      cloudflared,
      tunnelName: named?.name,
      tunnelConfig: named?.configFile,
    });
    const failedLabels = new Set(res.failed.map((f) => f.label));

    if (!failedLabels.has(service.systemdUnits.gateway)) {
      const gwState = service.querySystemdPid(service.systemdUnits.gateway);
      if (gwState.ok) {
        const pid = service.handoverPid(readPid(), { servicePid: gwState.pid, alive });
        if (pid) {
          process.kill(pid, 'SIGTERM');
          removePid();
          out(`handover: stopped foreground gateway pid ${pid}`);
        }
      } else {
        out('handover: skipped (could not read systemd gateway MainPID)');
      }
    }
    if (named && !failedLabels.has(service.systemdUnits.tunnel)) {
      const tnState = service.querySystemdPid(service.systemdUnits.tunnel);
      if (tnState.ok && tnState.pid) {
        await killStrayTunnel(named.configFile, { servicePid: tnState.pid });
      }
    }

    secureLogFiles();
    out(`installed:\n${res.files.map((f) => `  ${f}`).join('\n')}`);
    out(`logs: journalctl --user -u ${service.systemdUnits.gateway}${named ? ` -u ${service.systemdUnits.tunnel}` : ''} -f`);
    if (res.failed.length) {
      fail(`not loaded:\n${res.failed.map((f) => `  ${f.error}`).join('\n')}\n(a gateway or tunnel started by hand was left running)`);
    }
    out(`verify: systemctl --user status ${service.systemdUnits.gateway}${named ? ` ${service.systemdUnits.tunnel}` : ''}`);
    out('boot: run `loginctl enable-linger $USER` once if you want the units to start at boot before login');
    return;
  }

  // What would be written, and nothing else: no file, no launchctl, no handover.
  if (flags.dryRun) {
    out(`${path.join(service.launchAgentsDir(), `${service.labels.gateway}.plist`)}:\n${service.gatewayPlist({ nodeBin: process.execPath, entry: currentEntry(), port: cfg.port })}`);
    if (named) out(`${path.join(service.launchAgentsDir(), `${service.labels.tunnel}.plist`)}:\n${service.tunnelPlist({ cloudflared, name: named.name, configFile: named.configFile })}`);
    out('dry run: nothing written, nothing loaded — without --dry-run these replace the agents and restart them');
    return;
  }

  const res = await service.installService({
    nodeBin: process.execPath,
    entry: currentEntry(),
    port: cfg.port,
    cloudflared,
    tunnelName: named?.name,
    tunnelConfig: named?.configFile,
  });
  const failedLabels = new Set(res.failed.map((f) => f.label));

  // Handover: launchd's gateway may have already tried and failed to bind while the
  // old foreground one held the port (throttled retry picks it up within ~10s). Only
  // when the agent that replaces it loaded, and never launchd's own gateway.
  if (!failedLabels.has(service.labels.gateway)) {
    const pid = service.handoverPid(readPid(), { launchdPid: service.launchdPid(service.labels.gateway), alive });
    if (pid) {
      process.kill(pid, 'SIGTERM');
      removePid();
      out(`handover: stopped foreground gateway pid ${pid}`);
    }
  }
  if (!failedLabels.has(service.labels.tunnel)) await killStrayTunnel(named?.configFile);

  secureLogFiles();
  out(`installed:\n${res.files.map((f) => `  ${f}`).join('\n')}`);
  out(`logs: ${service.logDir()}/launchd-*.log (0600 in a 0700 directory; the key appears there redacted)`);
  if (res.failed.length) {
    fail(`not loaded:\n${res.failed.map((f) => `  ${f.error}`).join('\n')}\n(a gateway or tunnel started by hand was left running)`);
  }
  out(`verify: launchctl list | grep keysmith   (gateway answers within ~10s of the handover)`);
}

/** Kill cloudflared processes matching our ingress file that are NOT owned by launchd/systemd. */
async function killStrayTunnel(configFile, { servicePid = null } = {}) {
  if (!configFile) return;
  let lines = '';
  try {
    const { execFileSync } = await import('node:child_process');
    lines = execFileSync('ps', ['-Ao', 'pid=,ppid=,command='], { encoding: 'utf8' });
  } catch {
    return;
  }
  for (const line of lines.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const [, pid, ppid, cmd] = m;
    if (Number(ppid) === 1) continue; // launchd's own connector — leave it
    if (servicePid && Number(pid) === servicePid) continue; // systemd's own connector — leave it
    if (cmd.includes('cloudflared') && cmd.includes(configFile)) {
      try {
        process.kill(Number(pid), 'SIGTERM');
        out(`handover: stopped stray tunnel pid ${pid}`);
      } catch {}
    }
  }
}

async function cmdUninstallService() {
  const service = await import('./service.js');
  const platform = service.assertSupportedPlatform();
  const removed = service.uninstallService();
  if (!removed.length) {
    return out(platform === 'linux' ? 'no keysmith systemd units installed' : 'no keysmith launchd agents installed');
  }
  out(`removed:\n${removed.map((f) => `  ${f}`).join('\n')}`);
  out(
    platform === 'linux'
      ? 'units disabled and stopped — `keysmith stop` if a foreground gateway is still running'
      : 'the gateway keeps running until killed — `keysmith stop` if you want it down too'
  );
}

async function cmdStatus() {
  const [{ configExists, loadConfig }, { formatRateLimitLines, readRateLimits }] = await Promise.all([
    import('./config.js'),
    import('./ratelimits.js'),
  ]);
  const cfg = configExists() ? loadConfig() : null;
  const rec = readPid();
  const lines = [];
  lines.push(`process : ${rec && alive(rec.pid) ? `running (pid ${rec.pid}, port ${rec.port})` : 'not running'}`);
  lines.push(`config  : ${rel(configPath())}${cfg ? '' : ' (missing — keysmith init)'}`);
  for (const l of (await closedLines()).lines) lines.push(`closed  : ${l}`);
  for (const l of await stoppedLines(cfg)) lines.push(`stopped : ${l}`);
  if (cfg) {
    const [
      { UsageLog },
      tunnel,
      { readCreditState },
      { breakerLines, creditGuardLines, creditGuardRows, recentSkips, skipLines },
      { resolveBreakerConfig },
    ] = await Promise.all([
      import('./usage.js'),
      import('./tunnel.js'),
      import('./credit-guard.js'),
      import('./failover-report.js'),
      import('./circuit-breaker.js'),
    ]);
    lines.push(`adapters: ${Object.keys(cfg.adapters || {}).join(', ') || 'none'}`);
    for (const err of new UsageLog(undefined, { pricing: cfg?.pricing }).checkReadable()) {
      lines.push(`usage   : UNREADABLE (${err})`);
    }
    const t = tunnel.tunnelStatus(cfg);
    lines.push(`tunnel  : cloudflared ${t.installed ? 'installed' : 'MISSING'}${t.logged_in ? ', cloudflare login ok' : ', not logged in'}${t.configured ? `, named "${t.configured.name}" → ${t.configured.hostname}` : ', no named tunnel'}`);
    // What the gateway's credit guard last read (its file: status runs no kiro-cli), and the legs
    // requests were passed by lately, with why.
    for (const l of creditGuardLines(creditGuardRows(readCreditState(creditStatePath()), { cfg }))) lines.push(`credits : ${l.mark} ${l.text}`);
    try {
      const skips = recentSkips(new UsageLog(undefined, { pricing: cfg?.pricing }).rowsSince(Date.now() - 24 * 3_600_000));
      for (const l of skipLines(skips, { limit: 5 })) lines.push(`skipped : ${l.mark} ${l.text}`);
    } catch (e) {
      lines.push(`skipped : ! the usage log could not be read (${truncate(e.message, 80)})`);
    }
    const breaker = resolveBreakerConfig(cfg?.circuitBreaker, cfg?.adapters);
    if (breaker.error) lines.push(`breaker : ✗ ${breaker.error}`);
    else if (breaker.enabled || Object.values(breaker.adapters).some((a) => a.enabled)) {
      lines.push(`breaker : on — ${breakerText(breaker)}`);
      if (rec && alive(rec.pid)) {
        const rows = await liveBreakers(cfg, rec.port);
        if (rows) for (const l of breakerLines(rows)) lines.push(`breaker : ${l.mark} ${l.text}`);
        else lines.push('breaker : · the running gateway was not asked (no unscoped key in the config)');
      }
    }
    if (rec && alive(rec.pid)) {
      lines.push(...await legLatencyLines(cfg, rec));
      const stale = await staleCode(rec);
      if (stale) lines.push(`code    : ${stale}`);
      const changed = await staleConfig(rec);
      if (changed) lines.push(`changes : ${changed}`);
      try {
        const r = await fetch(`http://127.0.0.1:${rec.port}/healthz`);
        lines.push(`healthz : ${await r.text()}`);
      } catch (e) {
        lines.push(`healthz : unreachable (${e.message})`);
      }
    }
  }
  for (const l of formatRateLimitLines(readRateLimits())) lines.push(`limits  : ${l}`);
  out(lines.join('\n'));
}

/** The top-level breaker settings in words, for `status` and `doctor`. */
function breakerText(b) {
  const stop = b.stopAfter ? `, ${b.stopAfter} in a row stop it for ${Math.round(b.stopMs / 1000)} s, up to ${Math.round(b.stopMaxMs / 1000)} s` : '';
  return `${b.failureThreshold} failures open an adapter for ${Math.round(b.cooldownMs / 1000)} s${stop}`;
}

/**
 * End a stop that only the running gateway knows (its file could not be written): `open`'s other half.
 * True when `id` was stopped there and is not any more.
 */
async function resetLiveStop(id) {
  const rec = readPid();
  if (!rec || !alive(rec.pid) || typeof rec.config !== 'string' || path.resolve(rec.config) !== path.resolve(configPath())) return false;
  let cfg;
  try {
    const { loadConfig } = await import('./config.js');
    cfg = loadConfig({ mint: false });
  } catch {
    return false;
  }
  if (!(await liveBreakers(cfg, rec.port))?.some((b) => b.adapter === id && b.state === 'stopped')) return false;
  if (await liveBreakers(cfg, rec.port, id)) return true;
  warn(`! the running gateway has ${id} stopped and did not reset it — POST /v1/keysmith/breakers/reset?adapter=${encodeURIComponent(id)} does, with an unscoped key`);
  return false;
}

/**
 * The running gateway's circuit breakers, read with the config's first unscoped key; null when it cannot
 * be asked. With `reset`, an adapter's id, that one is closed instead, and the answer is whether it was.
 */
async function liveBreakers(cfg, port, reset = null) {
  const { parseKeys } = await import('./keys.js');
  const { entries } = parseKeys(Array.isArray(cfg?.auth?.keys) ? cfg.auth.keys : []);
  const key = entries.find((e) => e.key && !e.scope && !e.disabled)?.key;
  if (cfg?.auth?.enabled !== false && !key) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/v1/keysmith/breakers${reset === null ? '' : `/reset?adapter=${encodeURIComponent(reset)}`}`, { method: reset === null ? 'GET' : 'POST', headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const body = await r.json();
    if (reset !== null) return body?.reset > 0;
    return Array.isArray(body?.breakers) ? body.breakers : null;
  } catch {
    return null;
  }
}

/** The running gateway's leg latencies: undefined when none runs on this config, null when it cannot be asked. */
async function liveLegLatency(cfg, rec) {
  if (!Number.isInteger(rec?.pid) || rec.pid <= 0 || !alive(rec.pid)
    || typeof rec.config !== 'string' || path.resolve(rec.config) !== path.resolve(configPath())) return undefined;
  if (!Number.isInteger(rec.port) || rec.port <= 0 || rec.port > 65535) return null;
  const { authEnabled, isKeyExpired, parseKeys } = await import('./keys.js');
  let key;
  if (authEnabled(cfg)) {
    const { entries } = parseKeys(Array.isArray(cfg.auth?.keys) ? cfg.auth.keys : []);
    key = entries.find((e) => e.key && !e.scope && !e.disabled && !isKeyExpired(e.expires))?.key;
    if (!key) return null;
  }
  try {
    const r = await fetch(`http://127.0.0.1:${rec.port}/v1/keysmith/leg-latency`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });
    if (!r.ok) return null;
    const { legs } = await r.json();
    return Array.isArray(legs) ? legs : null;
  } catch {
    return null;
  }
}

async function legLatencyLines(cfg, rec) {
  const legs = await liveLegLatency(cfg, rec);
  if (legs === undefined) return [];
  if (!legs) return ['latency : live report unavailable'];
  if (!legs.length) return ['latency : no leg samples since startup'];
  return legs.map(({ target, count, p50Ms, p95Ms }) =>
    `latency : ${target} — p50 ${p50Ms} ms / p95 ${p95Ms} ms (${count} ${count === 1 ? 'sample' : 'samples'})`);
}

async function cmdUi(flags) {
  const unknown = Object.keys(flags).filter((k) => k !== '_' && k !== 'open' && k !== 'json');
  if (flags._.length > 0 || unknown.length > 0) {
    process.stderr.write('usage: keysmith ui [--open] [--json]\n');
    process.exit(1);
  }
  const { configExists, loadConfig } = await import('./config.js');
  let configuredPort = 8787;
  let configuredHost = '';
  let noWayIn = null;
  if (configExists()) {
    try {
      const cfg = loadConfig({ mint: false });
      if (Number.isInteger(cfg?.port) && cfg.port > 0 && cfg.port <= 65535) configuredPort = cfg.port;
      if (typeof cfg?.host === 'string') configuredHost = cfg.host.trim();
      noWayIn = await panelLockedOut(cfg);
    } catch {}
  }
  // The panel answers loopback Host names only (src/ui/auth.js), so the URL host follows the bind host.
  const urlHost = { '': '127.0.0.1', '0.0.0.0': '127.0.0.1', '127.0.0.1': '127.0.0.1', localhost: 'localhost', '::1': '[::1]', '::': '[::1]' }[configuredHost];
  if (!urlHost) {
    process.stderr.write(`keysmith: the panel is served only to loopback clients and this gateway listens on ${configuredHost}, so it cannot be opened from here\n`);
    process.exit(2);
  }
  const rec = readPid();
  const pidAlive = Boolean(rec && Number.isInteger(rec.pid) && rec.pid > 0 && alive(rec.pid));
  const port = pidAlive && Number.isInteger(rec.port) && rec.port > 0 && rec.port <= 65535 ? rec.port : configuredPort;
  const url = `http://${urlHost}:${port}/ui`;
  const running = pidAlive ? await probeGatewayHealthz(urlHost, port) : false;

  if (!running) {
    if (flags.json) {
      out(JSON.stringify({ url, running: false }));
      process.exit(3);
    }
    warn('keysmith: gateway is not running — start it with `keysmith start`');
    process.exit(3);
  }

  if (flags.json) out(JSON.stringify({ url, running: true }));
  else out(url);
  if (noWayIn && !flags.json) warn(`! ${noWayIn}`);

  if (flags.open) {
    try {
      await openBrowser(url);
    } catch (e) {
      warn(`keysmith: could not open the browser with ${e.launcher ?? 'the launcher'} (${e.message}) — open ${url} by hand`);
      process.exit(1);
    }
  }
}

async function probeGatewayHealthz(host, port) {
  try {
    const r = await fetch(`http://${host}:${port}/healthz`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) return false;
    const body = await r.json();
    return body?.ok === true;
  } catch {
    return false;
  }
}

/** Why nobody can sign in to the panel yet, with the command that changes it; null when some key can. */
async function panelLockedOut(cfg) {
  if (cfg.auth?.enabled === false) return 'the panel asks for an admin key, and auth is off in this config (auth.enabled: false), so nobody can sign in';
  const { isKeyExpired, parseKeys } = await import('./keys.js');
  if (parseKeys(cfg.auth?.keys).entries.some((k) => k.admin && !k.disabled && !isKeyExpired(k.expires))) return null;
  return 'no key can sign in to the panel yet: keysmith key add panel --admin --reveal makes one (--out <file> instead of --reveal writes it to a file)';
}

async function openBrowser(url) {
  const { spawn } = await import('node:child_process');
  const override = process.env.KEYSMITH_OPEN_BIN;
  const [cmd, args] = override
    ? [override, [url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    const finish = (err) => {
      clearTimeout(timer);
      if (err) reject(Object.assign(err, { launcher: cmd }));
      else resolve();
    };
    // A launcher that is still running after 5 s is taken as started.
    const timer = setTimeout(() => {
      child.unref();
      finish();
    }, 5000);
    child.once('error', finish);
    child.once('exit', (code, signal) => {
      finish(code === 0 ? null : new Error(code === null ? `killed by ${signal}` : `exit code ${code}`));
    });
  });
}

/**
 * A gateway keeps running the code it started with. After an upgrade — a fix to what it
 * logs, say — it goes on doing the old thing until it is restarted, and nothing says so.
 */
async function staleCode(rec) {
  const started = Date.parse(rec?.at || '');
  if (!Number.isFinite(started)) return null;
  const src = path.dirname(currentEntry());
  let newest = 0;
  let newestFile = null;
  try {
    for (const f of fs.readdirSync(src)) {
      if (!f.endsWith('.js')) continue;
      const t = fs.statSync(path.join(src, f)).mtimeMs;
      if (t > newest) [newest, newestFile] = [t, f];
    }
  } catch {
    return null;
  }
  if (newest <= started) return null;
  return `${rel(path.join(src, newestFile))} changed ${new Date(newest).toISOString()}, after this gateway started (${rec.at}): it still runs the old code — restart it (${await restartCommand(rec)})`;
}

/**
 * A newer config file can contain changes to settings that only take effect at startup.
 */
async function staleConfig(rec) {
  const started = Date.parse(rec?.at || '');
  if (!Number.isFinite(started)) return null;
  let changed = 0;
  try {
    changed = fs.statSync(configPath()).mtimeMs;
  } catch {
    return null;
  }
  if (changed <= started) return null;
  return `${rel(configPath())} changed ${new Date(changed).toISOString()}, after this gateway started (${rec.at}): auth.keys, structuredOutput, limits.spend, aliases and adapter changes (including enabling or disabling an adapter) reload automatically on the next request — restart it if you changed prices or other startup settings (${await restartCommand(rec)})`;
}

async function restartCommand(rec = readPid()) {
  const service = await import('./service.js');
  if (process.platform === 'linux') {
    const spid = service.systemdPid(service.systemdUnits.gateway);
    if (rec?.pid && alive(rec.pid)) {
      if (spid && rec.pid === spid) {
        return `systemd (pid ${rec.pid}): systemctl --user restart ${service.systemdUnits.gateway}`;
      }
      return `pid ${rec.pid}${rec.port ? ` (port ${rec.port})` : ''}: keysmith stop && keysmith start`;
    }
    if (spid) {
      return `systemd (pid ${spid}): systemctl --user restart ${service.systemdUnits.gateway}`;
    }
    return `systemd: systemctl --user restart ${service.systemdUnits.gateway}; otherwise keysmith stop && keysmith start`;
  }
  const lpid = service.launchdPid(service.labels.gateway);
  if (rec?.pid && alive(rec.pid)) {
    if (lpid && rec.pid === lpid) {
      return `launchd (pid ${rec.pid}): launchctl kickstart -k gui/${process.getuid?.() ?? '$UID'}/${service.labels.gateway}`;
    }
    return `pid ${rec.pid}${rec.port ? ` (port ${rec.port})` : ''}: keysmith stop && keysmith start`;
  }
  if (lpid) {
    return `launchd (pid ${lpid}): launchctl kickstart -k gui/${process.getuid?.() ?? '$UID'}/${service.labels.gateway}`;
  }
  return `launchd: launchctl kickstart -k gui/${process.getuid?.() ?? '$UID'}/${service.labels.gateway}; otherwise keysmith stop && keysmith start`;
}

/**
 * Tell the operator how to apply a setting that is only read at startup.
 */
async function noteRestart(what) {
  const rec = readPid();
  if (!rec || !alive(rec.pid)) return;
  out(`! the running gateway (pid ${rec.pid}) still serves the config it started with — ${what} takes effect when it restarts: ${await restartCommand(rec)}`);
}

/**
 * Tell the operator when a live change takes effect if no SIGHUP was delivered.
 */
function noteLiveReload(what) {
  const rec = readPid();
  if (!rec || !alive(rec.pid)) return;
  out(`  the running gateway (pid ${rec.pid}) picks up ${what} automatically on the next request (no restart needed; SIGHUP forces it immediately)`);
}

async function cmdRoute(flags) {
  const [sub, targetName, ...promptParts] = flags._;
  const usage = 'usage: keysmith route explain <virtual-model|alias> "<prompt>" [--json]\n       keysmith route explain --tag <task class> "<prompt>" [--json]\n       keysmith route classes [--json]';
  if (sub === 'classes' && targetName === undefined) return cmdRouteClasses(flags);
  // With --tag the class names the route: every word after "explain" is the prompt.
  const tagged = flags.tag !== undefined;
  const prompt = (tagged ? [targetName, ...promptParts] : promptParts).filter((p) => p !== undefined).join(' ');
  if (sub !== 'explain' || !targetName || !prompt || (tagged && typeof flags.tag !== 'string')) fail(usage);
  const cfg = await loadOrFail();
  const taskClass = tagged ? (await import('./task-class.js')).taskClassOf(cfg, flags.tag) : null;
  const [{ gateway }, { formatRouteExplain }, { orderMsFrom, resolveRoutingOrder }] = await Promise.all([
    buildGateway(cfg, { deferAdapterChecks: true }),
    import('./gateway.js'),
    import('./leg-latency.js'),
  ]);
  // The samples are the running gateway's; this process has none.
  const legs = resolveRoutingOrder(cfg).order === 'latency' ? await liveLegLatency(cfg, readPid()) : null;
  // A class can name one source, which has no route to explain: where it goes is what it names.
  const direct = taskClass && !gateway.isVirtualModel(taskClass.model) && !own(cfg.aliases, taskClass.model) ? gateway.resolve(taskClass.model)[0] : null;
  const explanation = direct
    ? { kind: 'source', prompt, chosen: direct.target, adapter: direct.adapter.id, model: direct.model, fallbacks: [], dryRun: true }
    : await gateway.explainRoute(taskClass?.model ?? targetName, prompt, { orderMs: orderMsFrom(legs || []) });
  // The classifier call writes its usage row once its reply has ended.
  await gateway.settleClassifierCalls();
  if (flags.json || flags.format === 'json') {
    out(JSON.stringify(taskClass ? { taskClass, ...explanation } : explanation, null, 2));
    return;
  }
  if (taskClass) out(`class:         ${taskClass.name}  (model ${taskClass.model}, effort ${taskClass.effort || "the request's, or none"})`);
  out(direct ? `prompt:        ${JSON.stringify(prompt)}\nchosen:        ${direct.target}${namesExplicitOnly(gateway, taskClass.model, direct) ? `  (${direct.adapter.unsafeTools ? 'unsafeTools' : 'explicit-only'}: this class names it for every request with its tag)` : ''}\nfallbacks:     (none)` : formatRouteExplain(explanation));
}

/** Whether a task class sends every request with its tag to a source that answers only who names it. An alias opted in itself. */
const namesExplicitOnly = (gateway, model, leg) => !!leg?.adapter.explicitOnly && !gateway.isVirtualModel(model) && !own(gateway.cfg.aliases, model);

/** The task classes of the config: what `x-keysmith-tag` picks (src/task-class.js). */
async function cmdRouteClasses(flags) {
  const { formatTaskClasses, resolveTaskClasses } = await import('./task-class.js');
  const { classes, errors } = resolveTaskClasses(await loadOrFail());
  if (flags.json || flags.format === 'json') out(JSON.stringify({ classes: Object.fromEntries(classes), errors }, null, 2));
  else out(formatTaskClasses(classes));
  for (const e of errors) warn(`! ${e}`);
  if (errors.length) process.exitCode = 1;
}

/* -------------------------------------------------------------------------- chat */

/**
 * `keysmith chat` talks to the gateway object directly, not through the server that writes usage
 * rows, so it records its own: a metered request made here counts toward the spend caps like any other.
 */
function recordChat(usage, gateway, model, started, { status = 'ok', legs = {}, error = null, isLocalOnlyAlias = () => false, client = 'keysmith-chat' } = {}) {
  try {
    // The leg that answered, and those that failed before it: an alias's first leg is only the one asked first.
    const { _leg, _legs, requests, usage: used = null, upstreamId, failure } = legs;
    const leg = _leg || gateway.resolveLegMeta(model) || {};
    const localOnly = isLocalOnlyAlias(gateway?.cfg, model);
    const basis = (l) => (localOnly ? { ...l, costBasis: 'local' } : l);
    usage.record({
      model,
      status,
      ms: Date.now() - started,
      ...(_legs ? { _legs: { own: _legs.own && basis(_legs.own), failed: _legs.failed.map(basis) } } : { usage: used, ...(used?.reason ? { usageReason: used.reason } : {}) }),
      ...(requests === undefined ? {} : { requests }),
      ...(upstreamId ? { upstreamId } : {}),
      ...(failure ? { failure } : {}),
      stream: false,
      client,
      adapter: leg.adapter ?? null,
      kind: leg.kind ?? null,
      ...(leg.host ? { host: leg.host } : {}),
      account: leg.account ?? null,
      face: 'cli',
      ...(localOnly ? { tag: 'local-only', cost: { usd: 0, basis: 'local' } } : {}),
      error: error ? redactSecrets(String(error)).slice(0, 300) : null,
      _leg: basis({ ...leg, upstreamModel: leg.upstreamModel || leg.model || null, costBasis: leg.costBasis || null }),
    });
  } catch { /* a usage row never fails the chat */ }
}

/** One request through the gateway object, not streamed, with its usage row, answered or not. */
async function collectRecorded({ gateway, usage }, model, messages, client) {
  const [{ isLocalOnlyAlias }, { errorMarks, keepLegs, legsEntry }] = await Promise.all([import('./config.js'), import('./server.js')]);
  const meta = {};
  const started = Date.now();
  let res;
  try {
    res = await gateway.collect({ model, messages });
  } catch (e) {
    recordChat(usage, gateway, model, started, { status: 'error', legs: errorMarks(e, meta), error: e?.message, isLocalOnlyAlias, client });
    throw e;
  }
  keepLegs(meta, res);
  recordChat(usage, gateway, model, started, { legs: legsEntry(meta), isLocalOnlyAlias, client });
  return res;
}

async function cmdChat(flags) {
  const [model, ...prompt] = flags._;
  if (!model || !prompt.length) fail('usage: keysmith chat <adapter/model> "prompt"  [--stream]');
  const cfg = await loadOrFail();
  const [{ gateway, usage }, { isLocalOnlyAlias }, { errorMarks, legsEntry, noteLeg }] = await Promise.all([
    buildGateway(cfg),
    import('./config.js'),
    import('./server.js'),
  ]);
  const meta = {};
  const messages = [{ role: 'user', content: prompt.join(' ') }];
  const started = Date.now();
  if (!flags.stream) {
    const res = await collectRecorded({ gateway, usage }, model, messages, 'keysmith-chat');
    out(`${res.text.trim()}\n\n— ${model}, ${((Date.now() - started) / 1000).toFixed(1)}s`);
    await gateway.settleClassifierCalls();
    return;
  }
  // A delta is a token or two, so a key is never inside one: each is redacted as part of
  // the text around it, with the tail that could still be a key held for the next delta.
  const redactor = streamRedactor();
  let failed = null;
  try {
    for await (const evt of gateway.complete({ model, messages })) {
      if (noteLeg(meta, evt)) continue;
      if (evt.type === 'delta') process.stdout.write(redactor.push(evt.text));
      if (evt.type === 'error') {
        failed = evt.message;
        process.stdout.write(redactor.end());
        warn(`\nerror: ${evt.message}`);
      }
    }
  } catch (e) {
    recordChat(usage, gateway, model, started, { status: 'error', legs: errorMarks(e, meta), error: e?.message, isLocalOnlyAlias });
    throw e;
  }
  recordChat(usage, gateway, model, started, { status: failed ? 'error' : 'ok', legs: legsEntry(meta), error: failed, isLocalOnlyAlias });
  process.stdout.write(`${redactor.end()}\n\n— ${model}, ${((Date.now() - started) / 1000).toFixed(1)}s\n`);
  await gateway.settleClassifierCalls();
}

/* ------------------------------------------------------------------------ doctor */

async function cmdDoctor(flags) {
  const cfg = await loadOrFail();
  const [
    { gateway, usage, log },
    { resolveTaskClasses },
    { guardConfig },
    { resolveRoutingOrder },
    { resolveBreakerConfig, stopTime },
    { resolveNotifyConfig },
    { which },
    { DEFAULT_HEALTH_TIMEOUT_MS, probeHttpHealth },
    { UsageLog, needsPrice, accountHmacKey, execAccountMigrationWarnings },
    { carriageLines, creditGuardLines, creditGuardRows, guardShiftLines, recentSkips, skipLines, toolCarriage },
    tunnel,
    { parseKeys, scopeWarnings },
    { LEGACY_MAX_CONCURRENT_WARNING },
    { resolveCacheConfig },
    { resolveStructuredConfig },
    { dataPolicyError },
    { matchesClientRetryText },
    { catalogueLimitLines, catalogueSettings, loadCatalogue },
    { effortProblems },
    { resolveWhenBusy },
  ] = await Promise.all([
    buildGateway(cfg),
    import('./task-class.js'),
    import('./secret-guard.js'),
    import('./leg-latency.js'),
    import('./circuit-breaker.js'),
    import('./notify.js'),
    import('./cli-adapter.js'),
    import('./http-adapter.js'),
    import('./usage.js'),
    import('./failover-report.js'),
    import('./tunnel.js'),
    import('./keys.js'),
    import('./server.js'),
    import('./response-cache.js'),
    import('./structured-output.js'),
    import('./config.js'),
    import('./retry-text.js'),
    import('./catalogue.js'),
    import('./effort.js'),
    import('./leg-busy.js'),
  ]);
  const rows = [];
  out(`keysmith ${PKG.version} — config ${rel(configPath())}\n`);
  for (const e of guardConfig(cfg).errors) rows.push(['config', 'config error', `guard.${e.key}: ${e.message}`]);
  const orderCfg = resolveRoutingOrder(cfg);
  if (orderCfg.error) rows.push(['config', 'config error', orderCfg.error]);
  const busyCfg = resolveWhenBusy(cfg);
  if (busyCfg.error) rows.push(['config', 'config error', busyCfg.error]);
  const breakerCfg = resolveBreakerConfig(cfg?.circuitBreaker, cfg?.adapters);
  if (breakerCfg.error) rows.push(['config', 'config error', `circuitBreaker: ${breakerCfg.error}`]);
  else if (breakerCfg.enabled || Object.values(breakerCfg.adapters).some((a) => a.enabled)) rows.push(['config', 'circuit breaker', `on: ${breakerText(breakerCfg)} (keysmith status shows the open ones)`]);
  const notifyCfg = resolveNotifyConfig(cfg?.notify);
  if (notifyCfg.error) rows.push(['config', 'config error', notifyCfg.error]);
  else if (notifyCfg.command && !which(notifyCfg.command[0])) rows.push(['config', 'notify warning', 'notify.command names a program that is not found: no notice is sent']);
  const taskClasses = resolveTaskClasses(cfg);
  for (const e of taskClasses.errors) rows.push(['config', 'config error', e]);
  for (const [name, c] of taskClasses.classes) {
    try {
      const [first] = gateway.resolve(c.model);
      if (namesExplicitOnly(gateway, c.model, first)) rows.push(['config', 'task class note', `taskClasses ${JSON.stringify(name)}: ${first.adapter.id} is ${first.adapter.unsafeTools ? 'unsafeTools' : 'explicit-only'}, and every request with this tag goes to it, whatever model it names`]);
    } catch (e) {
      rows.push(['config', 'task class warning', `taskClasses ${JSON.stringify(name)}: ${redactSecrets(e.message)}`]);
    }
  }
  const stopFile = gateway.breakers.file.read();
  if (stopFile.problem) rows.push(['stop file', 'unreadable', `${rel(stoppedSourcesPath())}: ${stopFile.problem}. The sources it held are asked again; it is replaced at the next stop (a copy is kept)`]);

  const shutoff = gateway.closedSources.read();
  if (shutoff.problem) rows.push(['shutoff file', 'unreadable', `${shutoff.problem}: every source that can spend money is refused until it is repaired`]);
  for (const name of shutoff.closed.keys()) {
    if (!closableNames(cfg).has(name)) rows.push([name, 'closed warning', 'in the shutoff file, but no source, alias or virtual model has this name']);
  }

  const rawTimeout = flags.timeout != null ? Number(flags.timeout) : process.env.KEYSMITH_TEST_TIMEOUT_MS ? Number(process.env.KEYSMITH_TEST_TIMEOUT_MS) : DEFAULT_HEALTH_TIMEOUT_MS;
  const doctorTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_HEALTH_TIMEOUT_MS;
  const adapterRowGroups = await Promise.all(
    Object.entries(cfg.adapters || {}).map(async ([id, raw]) => {
      const adapterRows = [];
      if (matchesClientRetryText(id)) adapterRows.push([redactSecrets(JSON.stringify(id).slice(1, -1)), 'id warning', 'clients retry this adapter ID in an error; rename the adapter to make its name visible in quota refusals']);
      const policy = raw?.dataPolicy;
      const policyError = dataPolicyError(policy);
      if (policyError) {
        adapterRows.push([id, 'config error', policyError]);
        return adapterRows;
      }
      adapterRows.push([id, 'dataPolicy', policy === undefined ? 'unknown' : JSON.stringify(policy)]);
      for (const p of effortProblems(id, raw?.models)) adapterRows.push([id, 'efforts warning', p]);
      const adapter = gateway.adapters.get(id);
      if (!adapter) {
        adapterRows.push([id, 'load error', gateway.loadError(id) || 'did not construct']);
        return adapterRows;
      }
      if (adapter.disabled) {
        adapterRows.push([id, 'disabled', adapter.unsafeTools ? `can run commands and edit files (unsafeTools) — keysmith set ${id} disabled false --allow-unsafe-tools serves it` : 'disabled in the config']);
        return adapterRows;
      }
      const closed = gateway.closedError(adapter);
      if (closed) {
        adapterRows.push([id, 'closed', shutoff.closed.has(id) ? `by the shutoff file — keysmith open ${id} takes it back` : 'it can spend money, and the shutoff file cannot be read']);
        return adapterRows;
      }
      const stop = gateway.breakers.peek(id);
      if (stop.stopped) {
        adapterRows.push([id, 'stopped', `after ${stop.failures} failures in a row${stop.blocked ? `, not asked before ${stopTime(stop.endsAt)}` : ', the next request is its probe'} — keysmith open ${id} asks it again now`]);
        return adapterRows;
      }
      const tag = adapter.unsafeTools ? ' · UNSAFE TOOLS: can run commands, never an alias' : adapter.explicitOnly ? ' · explicit-only' : '';
      if (adapter.kind === 'cli') {
        const bin = which(adapter.bin);
        if (!bin) {
          adapterRows.push([id, 'binary missing', `${adapter.bin} not on PATH`]);
          return adapterRows;
        }
        const isOc = path.basename(adapter.bin) === 'opencode' || adapter.parser === 'opencode-ndjson';
        const wsCheck = isOc ? adapter.checkWorkspaceFiles() : null;
        const ver = isOc ? await adapter.checkVersion() : null;
        let models = [];
        try {
          models = await adapter.models();
        } catch (e) {
          adapterRows.push([id, 'model list failed', truncate(e.message, 60)]);
          if (wsCheck?.warning) adapterRows.push([id, 'workspace warning', wsCheck.warning]);
          if (ver?.warning) adapterRows.push([id, 'version warning', ver.warning]);
          return adapterRows;
        }
        if (!adapter.declaredModels && !adapter.modelsFrom) adapterRows.push([id, 'no model list', `${bin} · none declared, which is allowed: it answers ${id}/<model> · parser ${adapter.parser}${tag}`]);
        else adapterRows.push([id, models.length ? 'ok' : 'no models', `${bin} · ${models.length} models · parser ${adapter.parser}${tag}`]);
        if (wsCheck?.warning) adapterRows.push([id, 'workspace warning', wsCheck.warning]);
        if (ver?.warning) adapterRows.push([id, 'version warning', ver.warning]);
        return adapterRows;
      }
      if (adapter.kind === 'decision') {
        const count = adapter.declaredModels?.length ? ` · ${adapter.declaredModels.length} model(s)` : '';
        adapterRows.push([id, 'ok', `${adapter.baseUrl} · decision pass-through (/v1/systemone, /v1/decisions)${count}${tag}`]);
        return adapterRows;
      }
      const refused = adapter._apiKey;
      let probe = await probeHttpHealth(id, raw, adapter, { timeoutMs: doctorTimeoutMs });
      // What the gateway does on a 401: a token that only ran out is renewed, and asked with again.
      if (probe.httpStatus === 401 && refused && (await adapter.renewKey?.(refused))) probe = await probeHttpHealth(id, raw, adapter, { timeoutMs: doctorTimeoutMs });
      const safeBase = probe.target?.account ? adapter.baseUrl.split(probe.target.account).join('<account>') : adapter.baseUrl;
      if (probe.ok) {
        adapterRows.push([id, 'ok', `${safeBase} · ${probe.target.displayPath} (${probe.httpStatus}, ${probe.latencyMs} ms)${tag}`]);
        return adapterRows;
      }
      const detail = probe.error ? truncate(probe.error, 70) : `HTTP ${probe.httpStatus} (${probe.target.displayPath})${probe.httpStatus === 401 && adapter.signIn ? `: ${adapter.signInHint}` : ''}`;
      adapterRows.push([id, probe.status, detail]);
      return adapterRows;
    }),
  );
  for (const group of adapterRowGroups) rows.push(...group);

  // Read from gateway.aliasIssues, not the per-request log: failover makes a dead alias leg
  // look like a slow provider, so a typo is only visible before any traffic has been sent.
  for (const [alias, problems] of Object.entries(gateway.aliasIssues)) {
    for (const p of problems) rows.push([alias, 'alias warning', truncate(p, 70)]);
  }
  // The Kiro credit guard: a reading now, unless one ran or started in the last ten minutes, here
  // or in the gateway (their state file: an attempt is written there before it runs, and read
  // again before the next is decided), so doctor and the gateway never both read the plan inside
  // them. A reading that hangs is given up on (the guard's deadline), never doctor with it.
  const guarded = [...gateway.adapters.values()].filter((a) => a.creditGuard && !a.disabled);
  for (const a of guarded) await gateway.creditGuard.refresh(a, { asked: true });
  for (const err of new UsageLog(undefined, { pricing: cfg?.pricing }).checkReadable()) {
    rows.push(['usage log', 'unreadable', truncate(err, 70)]);
  }
  try {
    accountHmacKey();
  } catch (e) {
    rows.push(['account key', 'unreadable', e.message]);
  }
  try {
    for (const m of usage.query({ by: ['model'] }).models || []) {
      if (needsPrice(m) > 0) rows.push([`price ${m.model}`, 'price warning', `${needsPrice(m)} request(s) have no price: tokens counted, no dollars (keysmith price set ${(m.unpricedAs || ['<source>/<model>']).join(', ')})`]);
    }
  } catch { /* the usage log's own row says why */ }

  const w = maxLen(rows, (r) => r[0].length, 8);
  for (const [id, state, detail] of rows) {
    // '!' rather than '✗': the route still answers, because the next leg in the chain picks it
    // up. What is broken is the ordering you asked for, and the money you think you are saving.
    out(`  ${state === 'ok' ? '✓' : state.endsWith(' warning') ? '!' : ['disabled', 'closed', 'dataPolicy', 'circuit breaker', 'no model list'].includes(state) ? '·' : '✗'} ${id.padEnd(w)}  ${state.padEnd(16)} ${detail}`);
  }

  if (!Object.keys(cfg.adapters || {}).length) out('  · no adapter attached: keysmith add <profile> attaches one (keysmith adapters lists them)');

  for (const line of await legLatencyLines(cfg, readPid())) out(`  ${line}`);

  // Failover: which legs carry a tool request (one that cannot is passed by; a route with none
  // fails a tool request out loud), what the credit guard holds back, what was passed by lately.
  const carriage = [...carriageLines(toolCarriage(gateway)), ...guardShiftLines(gateway)];
  if (carriage.length) {
    out('');
    out('  failover   tool requests (a leg that cannot carry them is passed by, never asked for text):');
    for (const l of carriage) out(`             ${l.mark} ${l.text}`);
  }
  if (guarded.length) {
    out('');
    out('  credits    the Kiro credit guard (kiro-cli chat --v2 --no-interactive --trust-tools= /usage, at most every 10 min):');
    for (const l of creditGuardLines(creditGuardRows(gateway.creditGuard.snapshot(), { adapters: gateway.adapters }))) out(`             ${l.mark} ${l.text}`);
  }
  out('');
  out('  skipped    legs requests were passed by in the last 24 h, and why:');
  try {
    for (const l of skipLines(recentSkips(usage.rowsSince(Date.now() - 24 * 3_600_000)))) out(`             ${l.mark} ${l.text}`);
  } catch (e) {
    out(`             ! the usage log could not be read (${truncate(e.message, 80)})`);
  }

  const t = tunnel.tunnelStatus(cfg);
  out('');
  out(`  tunnel     ${t.installed ? '✓ cloudflared installed' : '✗ cloudflared missing (brew install cloudflared)'}`);
  out(`             ${t.logged_in ? '✓ origin cert present' : '· not logged in — cloudflared tunnel login'}${t.configured ? ` · named "${t.configured.name}" → ${t.configured.hostname}` : ' · no named tunnel — keysmith tunnel setup <host>'}`);
  const { entries: keyEntries, issues: keyIssues } = parseKeys(Array.isArray(cfg.auth.keys) ? cfg.auth.keys : []);
  const scoped = keyEntries.filter((e) => e.scope).length;
  out(`  keys       ${cfg.auth.keys?.length || 0} client key(s)${scoped ? `, ${scoped} with a scope (keysmith key list)` : ''} — ${cfg.host}:${cfg.port}`);
  for (const issue of keyIssues) out(`             ✗ ${issue}`);
  for (const w of scopeWarnings(cfg, keyEntries)) out(`             ! ${w.message}`);
  if (Number(cfg?.limits?.maxConcurrent) === 4) out(`  limits     ! ${LEGACY_MAX_CONCURRENT_WARNING}`);
  const cataloguePath = catalogueSettings(cfg).path;
  if (cataloguePath) {
    const problems = [];
    const lines = catalogueLimitLines(loadCatalogue(cataloguePath, { log: (m) => problems.push(m) }).get());
    out('  catalogue  local limits per source, and where each comes from:');
    for (const m of problems) out(`             ✗ ${m}`);
    for (const l of lines) out(`             ${l.mark} ${l.text}`);
    if (!problems.length && !lines.length) out('             · no source has a limit');
  }
  const cacheResolved = resolveCacheConfig(cfg?.cache);
  if (cacheResolved.error) out(`  cache      ✗ cache: ${cacheResolved.error}`);
  else if (cacheResolved.warning) out(`  cache      ! cache: ${cacheResolved.warning}`);
  const structuredResolved = resolveStructuredConfig(cfg?.structuredOutput);
  if (structuredResolved.error) out(`  structured ✗ structuredOutput: ${structuredResolved.error}`);
  for (const w of execAccountMigrationWarnings(cfg, usage, { checkDisk: true })) out(`             ! ${w}`);

  if (flags.probeModels) {
    out('\nprobing every model with a 1-token request (this spends real quota):');
    const { models } = await gateway.listModels();
    for (const m of models) {
      // An explicit-only adapter spends something its owner keeps for requests that name it
      // (a Claude subscription, say), and a tool-capable one acts on this machine: neither is
      // spent on a probe nobody asked of it by name.
      const owner = gateway.adapters.get(m.keysmith?.adapter);
      if (owner?.explicitOnly) {
        out(`  · ${m.id.padEnd(42)} skipped: ${owner.unsafeTools ? 'unsafeTools' : 'explicit-only'}, never probed`);
        continue;
      }
      const t0 = Date.now();
      try {
        const { text } = await collectRecorded({ gateway, usage }, m.id, [{ role: 'user', content: 'Reply with exactly: OK' }], 'keysmith-doctor');
        out(`  ✓ ${m.id.padEnd(42)} ${((Date.now() - t0) / 1000).toFixed(1)}s  ${truncate(text, 30)}`);
      } catch (e) {
        out(`  ✗ ${m.id.padEnd(42)} ${truncate(e.message, 70)}`);
      }
    }
    await gateway.settleClassifierCalls();
  }
  void log;
}

/* ------------------------------------------------------------------------ tunnel */

async function cmdTunnel(flags) {
  const sub = flags._[0] || 'status';
  const cfg = await loadOrFail();
  const tunnel = await import('./tunnel.js');
  if (sub === 'status') {
    const st = tunnel.tunnelStatus(cfg);
    out(JSON.stringify(st, null, 2));
    if (st.quick_only && st.installed) {
      out('\nQuick tunnels hand out a random hostname that dies with the process. For a URL you can');
      out('paste into Warp once and forget:  keysmith tunnel setup <sub.domain.tld>');
    }
    return;
  }
  if (sub === 'setup') {
    const hostname = flags._[1];
    if (!hostname) fail('usage: keysmith tunnel setup <hostname> [--name keysmith]\n\nThis creates a Cloudflare tunnel and DNS record for your account. Nothing is sent anywhere until you run `keysmith tunnel run`.');
    if (!flags.yes) {
      out(`About to: cloudflared tunnel create ${flags.name || 'keysmith'}; cloudflared tunnel route dns → ${hostname}; write ${rel(tunnel.tunnelConfigPath())}`);
      out('Re-run with --yes if that is what you want.');
      return;
    }
    const [{ saveConfig }, res] = await Promise.all([
      import('./config.js'),
      tunnel.createNamedTunnel({ hostname, port: cfg.port, name: flags.name || 'keysmith' }),
    ]);
    cfg.tunnel = { ...(cfg.tunnel || {}), provider: 'cloudflared', name: res.tunnel.name, hostname, configFile: res.configFile };
    saveConfig(cfg);
    out(`named tunnel ready: https://${hostname}\n  ingress: ${rel(res.configFile)}\n  start with: keysmith serve --tunnel   (or keysmith tunnel run)`);
    return;
  }
  if (sub === 'run') {
    const { authEnabled } = await import('./keys.js');
    if (!authEnabled(cfg)) fail('refusing to start a tunnel with auth.enabled === false: the tunnel is public, so authentication has to stay on');
    const named = cfg.tunnel?.name;
    const t = tunnel.startTunnel({
      port: cfg.port,
      name: named,
      hostname: cfg.tunnel?.hostname,
      configFile: cfg.tunnel?.configFile,
      onLog: (m) => process.env.KEYSMITH_VERBOSE && out(m),
    });
    out(`cloudflared ${t.mode} tunnel → 127.0.0.1:${cfg.port} (pid ${t.child.pid})`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    out(t.url ? `public: ${t.url}/v1` : 'no hostname yet — quick tunnels take a few seconds; watch stderr with KEYSMITH_VERBOSE=1');
    t.child.on('close', () => process.exit(0));
    return;
  }
  fail(`unknown tunnel command "${sub}" — status | setup <hostname> [--yes] | run`);
}

/* ------------------------------------------------------------------------- batch */

async function cmdBatch(flags) {
  const [sub, arg] = flags._;
  const cfg = await loadOrFail({ mint: false });
  const [
    { BatchError, batchEnabled, cancel: batchCancel, describeJob, fetchResults, listJobs, loadJob, refresh: batchRefresh, submit: batchSubmit },
    { expand },
    { fmtUsd },
  ] = await Promise.all([import('./batch.js'), import('./config.js'), import('./usage.js')]);
  // The flag holds back new spend. A job sent before it was turned off can still be asked for, read
  // and cancelled: none of the three sends a request that costs money.
  const sent = ['status', 'results', 'cancel'].includes(sub);
  if (!batchEnabled(cfg) && !(sent && listJobs().some((job) => !job.owner))) {
    const note = typeof cfg?.batch?.note === 'string' ? cfg.batch.note.trim() : '';
    fail(note ? `batch is off: ${note}` : 'batch is off (set "batch": { "enabled": true } in the config)');
  }
  const loadLocalJob = (name) => {
    const job = loadJob(name);
    if (job.owner) throw new BatchError('use the gateway batch API to operate an HTTP job');
    return job;
  };
  try {
    if (sub === 'submit') {
      if (!arg || !flags.adapter || !flags.name) fail('usage: keysmith batch submit <file.jsonl> --adapter A --name N --cap-usd X [--key fp:<8 hex>] [--cache] [--dry-run]');
      const job = await batchSubmit(cfg, {
        name: String(flags.name), file: expand(String(arg)), adapterId: String(flags.adapter),
        capUsd: Number(flags['cap-usd']), keyRef: flags.key, cache: flags.cache === true || flags.cache === 'true', dryRun: !!flags.dryRun,
      });
      if (job.dryRun) return out(`dry run: ${job.name} (${job.requests} requests); estimate ${fmtUsd(job.estimateUsd)} of cap ${fmtUsd(job.capUsd)} (nothing was sent, nothing saved)`);
      return out(`submitted ${job.name} (${job.requests} requests, ${job.status}); estimate ${fmtUsd(job.estimateUsd)} of cap ${fmtUsd(job.capUsd)}`);
    }
    if (sub === 'status') {
      const jobs = arg ? [loadLocalJob(arg)] : listJobs().filter((job) => !job.owner);
      if (!jobs.length) return out('no batch jobs');
      for (const j of jobs) {
        try { await batchRefresh(cfg, j); } catch (e) { warn(`${j.name}: ${e.message}`); }
        out(describeJob(j));
      }
      return;
    }
    if (sub === 'results') {
      if (!arg) fail('usage: keysmith batch results <name>');
      const r = await fetchResults(cfg, loadLocalJob(arg));
      return out(`${r.count} results written to ${rel(r.file)}; actual cost ${fmtUsd(r.usd)} (estimate ${fmtUsd(r.job.estimateUsd)})\n${describeJob(r.job)}`);
    }
    if (sub === 'cancel') {
      if (!arg) fail('usage: keysmith batch cancel <name>');
      return out(describeJob(await batchCancel(cfg, loadLocalJob(arg))));
    }
    fail('usage: keysmith batch submit|status|results|cancel (keysmith help)');
  } catch (e) {
    if (e instanceof BatchError) fail(e.message);
    throw e;
  }
}

/* ------------------------------------------------------------- discover / usage record */

async function cmdConfig(flags) {
  const [op, key, value] = flags._;
  if (!['get', 'set', 'unset'].includes(op)) fail(helpFor('config'));
  const [{ configExists }, { configEdit }] = await Promise.all([import('./config.js'), import('./config-edit.js')]);
  if (!configExists()) fail(`no config at ${rel(configPath())} — run \`keysmith init\``);
  const res = configEdit(configPath(), op, key, value, { write: !flags.dryRun });
  for (const l of res.lines) out(l);
  if (flags.dryRun && op !== 'get') out('(dry run: nothing written)');
  if (res.changed) {
    out(`backup ${rel(res.backup)}`);
    if (key === 'structuredOutput.mode' || key.startsWith('circuitBreaker.')) {
      if (!(await signalRunningGateway())) noteLiveReload(key);
    } else {
      await noteRestart(key);
    }
  }
}

/**
 * `keysmith close|open <name>`: one entry of the shutoff file (src/closed-sources.js). The config is
 * read only to say that a name is in it: closing has to work while the config is broken. `open` also
 * takes the name out of the stop file (src/stopped-sources.js), which holds what the breaker stopped.
 */
async function cmdClose(flags, close) {
  const [name] = flags._;
  if (!name || flags._.length !== 1 || flags.reason === true || (flags.force !== undefined && flags.force !== true)) {
    fail(close ? 'usage: keysmith close <source|alias> [--reason text] [--force]' : 'usage: keysmith open <name> [--force]');
  }
  const { closeSource, openSource } = await import('./closed-sources.js');
  const file = closedSourcesPath();
  const force = flags.force === true;
  let started = false;
  let stillStopped = null; // why, when its entry is still in the stop file
  let ended = false; // one line says that its stop ended, once nothing else keeps it shut
  if (!close) {
    const { clearStopped, StoppedSources } = await import('./stopped-sources.js');
    const stopFile = stoppedSourcesPath();
    let failed = null;
    try {
      const stop = clearStopped(stopFile, name, { force });
      started = stop.result || stop.replaced;
      if (stop.replaced) warn(`! ${rel(stopFile)} was broken and has been replaced: no source is stopped any more`);
      else ended = started;
    } catch (e) {
      failed = e;
    }
    if (!started && (started = await resetLiveStop(name))) ended = true;
    if (failed) {
      // Read after the reset: the running gateway may have taken the entry out itself.
      const { problem, stopped } = new StoppedSources({ file: stopFile }).read();
      // A broken stop file stops nothing, so it does not keep the shutoff file from being changed.
      if (problem) warn(`! ${failed.message}`);
      else if (stopped.has(name)) stillStopped = `${rel(stopFile)} could not be written (${failed.code || failed.message})`;
    }
  }
  let res;
  try {
    res = close ? closeSource(file, name, { reason: flags.reason, force }) : openSource(file, name, { force });
  } catch (e) {
    if (close) throw e;
    const { ClosedSources } = await import('./closed-sources.js');
    const { problem, closed } = new ClosedSources({ file }).read();
    const shut = closed.has(name);
    if (shut || problem) {
      if (stillStopped) warn(ended ? `! the running gateway ended the stop of ${name}, but a restart stops it again: ${stillStopped}` : `! ${name} is still stopped${shut ? ' too' : ''}: ${stillStopped}`);
      else if (ended) warn(`! the stop of ${name} has ended, but the shutoff file could not be changed`);
      if (!shut) throw e;
      fail(`${name} is still closed: ${rel(file)} could not be written (${e.code || e.message})`);
    }
    res = { result: false }; // the name is not in it, so there was nothing to write
  }
  if (res.replaced) warn(`! ${rel(file)} was broken and has been replaced: the entries it held are lost${res.backup ? ` (a copy: ${rel(res.backup)})` : ' (it could not be copied)'} — close again whatever else has to stay closed`);
  if (!close) {
    const opened = res.result || res.replaced;
    if (ended && !stillStopped) out(`${name} is not stopped any more: it is asked from the next request on`);
    if (opened) out(`${name} is not closed any more (${rel(file)})`);
    if (stillStopped) fail(ended ? `the running gateway asks ${name} again, but a restart stops it again: ${stillStopped}` : `${name} is still stopped: ${stillStopped}`);
    if (!opened && !started) fail(`"${name}" is not in ${rel(file)} — keysmith closed lists what is`);
    return;
  }
  out(`${name} is closed (${rel(file)}): refused from the next request on — keysmith open ${name} takes it back`);
  let cfg = null;
  try {
    const { loadConfig } = await import('./config.js');
    cfg = loadConfig({ mint: false });
  } catch {
    return warn('! the config could not be read, so the name was not checked against it');
  }
  if (!closableNames(cfg).has(name)) warn(`! no source, alias or virtual model named "${name}" is in the config: this entry refuses nothing until there is one`);
}

/** Every name the shutoff file can close: a source's id, an alias's or a virtual model's name. */
function closableNames(cfg) {
  return new Set([cfg?.adapters, cfg?.aliases, cfg?.virtualModels].flatMap((o) => Object.keys(o || {})));
}

/** The shutoff file as `status`, `closed` and `adapters` print it: `{ problem, closed, lines }`. */
async function closedLines() {
  const { ClosedSources } = await import('./closed-sources.js');
  const { problem, closed } = new ClosedSources({ file: closedSourcesPath() }).read();
  if (problem) return { problem, closed, lines: [`✗ ${rel(closedSourcesPath())} is broken: ${problem}. Every source that can spend money is refused until it is repaired`] };
  return { problem, closed, lines: [...closed].map(([name, e]) => `${name}${typeof e.at === 'string' ? `  since ${truncate(e.at, 40)}` : ''}${e.reason ? `  ${truncate(e.reason, 160)}` : ''}`) };
}

/** The sources the breaker stopped, from the stop file, for `status` and `closed`. A config that cannot be read (`cfg` null) shows every entry. */
async function stoppedLines(cfg) {
  const [{ StoppedSources }, { resolveBreakerConfig, stopSettings, stopTime }] = await Promise.all([import('./stopped-sources.js'), import('./circuit-breaker.js')]);
  const { problem, stopped } = new StoppedSources({ file: stoppedSourcesPath() }).read();
  if (problem) return [`! ${rel(stoppedSourcesPath())} is broken: ${problem}. The sources it held are asked again`];
  const breaker = cfg && resolveBreakerConfig(cfg.circuitBreaker, cfg.adapters);
  return [...stopped].filter(([id]) => !breaker || stopSettings(breaker, id)).map(([id, e]) => {
    const next = e.until > Date.now() ? `not asked before ${stopTime(e.until)}` : 'the next request is its probe';
    return `${id}  stopped after ${e.failures} failures in a row${e.lastStatus ? ` (last status ${e.lastStatus})` : ''}, ${next} — keysmith open ${id} asks it again now`;
  });
}

async function cmdClosed() {
  const { problem, lines } = await closedLines();
  let cfg = null;
  try {
    const { loadConfig } = await import('./config.js');
    cfg = loadConfig({ mint: false });
  } catch {}
  const stopped = await stoppedLines(cfg);
  if (stopped.length) out(stopped.join('\n'));
  if (problem) fail(lines[0].slice(2));
  if (lines.length || !stopped.length) out(lines.length ? lines.join('\n') : '(nothing is closed)');
}

async function cmdPrice(flags) {
  const [op, ...rest] = flags._;
  const [{ configExists, loadConfig }, { priceList, priceSet }] = await Promise.all([
    import('./config.js'),
    import('./price-cmd.js'),
  ]);
  if (op === 'list') {
    const cfg = configExists() ? loadConfig({ mint: false }) : { pricing: {} };
    for (const l of priceList(cfg.pricing, rest[0])) out(l);
    return;
  }
  if (op !== 'set' || rest.length !== 1) fail(helpFor('price'));
  if (!configExists()) fail(`no config at ${rel(configPath())} — run \`keysmith init\``);
  let res;
  try { res = priceSet(configPath(), rest[0], flags, { write: !flags.dryRun }); } catch (e) { fail(e.message); }
  for (const l of res.lines) out(l);
  if (flags.dryRun) out('(dry run: nothing written)');
  if (res.changed) {
    out(`backup ${rel(res.backup)}`);
    await noteRestart('the new price');
  }
}

async function cmdSource(flags) {
  const [op, name, ...extra] = flags._;
  const [{ configExists }, { sourceDisable, sourceEnable, sourceList }] = await Promise.all([
    import('./config.js'),
    import('./source.js'),
  ]);
  if (op === 'list' && !name) {
    if (!configExists()) fail(`no config at ${rel(configPath())} — run \`keysmith init\``);
    for (const l of sourceList(configPath())) out(l);
    return;
  }
  if (!['enable', 'disable'].includes(op) || !name || extra.length) fail(helpFor('source'));
  if (!configExists()) fail(`no config at ${rel(configPath())} — run \`keysmith init\``);
  const run = op === 'enable' ? sourceEnable : sourceDisable;
  for (const l of (await run(configPath(), name, flags)).lines) out(l);
}

async function cmdDiscover(flags) {
  const id = flags._[0];
  if (!id) fail('usage: keysmith discover <adapterId>');
  const cfg = await loadOrFail();
  const [{ CONFIG_MOVED, configMoved, resolveSecret }, { catalogueSettings, discoveredPath, freeModels, writeDiscovered }] = await Promise.all([
    import('./config.js'),
    import('./catalogue.js'),
  ]);
  const settings = catalogueSettings(cfg);
  if (settings.discovery.enabled !== true) fail('discovery is off (discovery.enabled)');
  const raw = cfg.adapters?.[id];
  if (!raw) fail(`no adapter "${id}"`);
  if (!raw.baseUrl) fail(`adapter "${id}" has no baseUrl`);
  const priceUrl = discoveryPriceTableUrl(raw, settings.discovery[id]);
  if (priceUrl) return await discoverFromPriceTable(id, priceUrl);
  const key = resolveSecret(raw.apiKey ?? raw.key ?? null);
  if (key) registerSecrets([key]);
  if (configMoved(cfg)) fail(`${id}: ${CONFIG_MOVED}`);
  const url = String(raw.baseUrl).replace(/\/+$/, '') + '/models';
  const headers = { accept: 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  let res;
  try {
    res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    fail(`${id}: ${e.message}`);
  }
  if (res.status === 401 || res.status === 403) fail(`renew key: ${id}`);
  if (res.status === 404 || res.status === 405) fail(`${id}: this endpoint has no GET /models (${res.status}) — name the models you accept (keysmith source enable <profile> --model …); free cannot be listed from here`);
  if (!res.ok) fail(`${id}: GET /models answered ${res.status}`);
  let body;
  try { body = await res.json(); } catch { fail(`${id}: /models did not return JSON`); }
  const opts = settings.discovery[id] || { inputPricePath: 'pricing.prompt', outputPricePath: 'pricing.completion' };
  const ids = freeModels(body, opts);
  writeDiscovered(discoveredPath(dataDir(), id), ids);
  const listed = Array.isArray(body) ? body : (Array.isArray(body?.data) ? body.data : []);
  if (listed.length && !listed.some((m) => hasPath(m, opts.inputPricePath) || hasPath(m, opts.outputPricePath))) {
    out(`! ${id}: ${listed.length} models listed, none with a price at ${opts.inputPricePath}: free cannot be read from this source${raw.freeOnly ? ', so freeOnly refuses every model here' : ' (its guard is: no alias, a catalogue limit, a named model)'}`);
  }
  out(`${id}: ${ids.length} free model${ids.length === 1 ? '' : 's'} written`);
}

/** tokenrouter's /models carries no price; its public table does. An explicit `pricingUrl` wins. */
function discoveryPriceTableUrl(raw, opts) {
  if (opts?.pricingUrl) return opts.pricingUrl;
  try {
    const u = new URL(String(raw.baseUrl));
    if (u.protocol === 'https:' && u.hostname === 'api.tokenrouter.com') return `${u.origin}/api/pricing`;
  } catch { /* no baseUrl worth reading */ }
  return null;
}

/**
 * Rebuilds the free list from the price table, from scratch: a model that was free yesterday and
 * is not today drops out. A table that cannot be read empties the list (the safe direction).
 */
async function discoverFromPriceTable(id, priceUrl) {
  const { discoveredPath, freeModelsFromPriceTable, writeDiscovered } = await import('./catalogue.js');
  let u;
  try { u = new URL(priceUrl); } catch { fail(`${id}: the price table address is not a URL (discovery.${id}.pricingUrl): no list written`); }
  if (u.protocol !== 'https:') fail(`${id}: the price table address must be https, not ${u.protocol.replace(':', '')} (discovery.${id}.pricingUrl): no list written`);
  const source = `${u.host}${u.pathname}`;
  const file = discoveredPath(dataDir(), id);
  let ids = [];
  let why = null;
  try {
    const res = await fetch(priceUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) why = `answered ${res.status}`;
    else ids = freeModelsFromPriceTable(await res.json());
  } catch (e) { why = e.message; }
  writeDiscovered(file, ids, { source, at: new Date().toISOString() });
  if (why) out(`! ${id}: price table ${source} ${why}: the free list is now empty`);
  out(`${id}: ${ids.length} free model${ids.length === 1 ? '' : 's'} written (from ${source})`);
}

function hasPath(obj, dotted) {
  let v = obj;
  for (const k of String(dotted).split('.')) {
    if (v == null || typeof v !== 'object' || !Object.hasOwn(v, k)) return false;
    v = v[k];
  }
  return true;
}

async function cmdUsageRecord(flags) {
  const { UsageLog } = await import('./usage.js');
  const usage = new UsageLog();
  const records = [];
  if (flags.from) {
    const { expand } = await import('./config.js');
    const file = expand(String(flags.from));
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) { fail(`--from ${rel(file)}: ${e.code || e.message}`); }
    text.split('\n').forEach((line, i) => {
      if (!line.trim()) return;
      try { records.push(JSON.parse(line)); } catch { fail(`--from ${rel(file)}: line ${i + 1} is not JSON`); }
    });
  } else {
    records.push({
      source: flags.source, model: flags.model, tag: flags.tag, requests: flags.requests, credits: flags.credits,
      input: flags.input, output: flags.output, ms: flags.ms, accepted: flags.accepted, id: flags.id,
    });
  }
  let written = 0;
  let failed = 0;
  for (const r of records) {
    if (!r || typeof r !== 'object') continue;
    const res = usage.recordExternal(r);
    if (res.written) written++;
    else if (res.failed) failed++;
    else out(`already recorded: ${r.id}`);
  }
  if (written) out(`recorded ${written} external ${written === 1 ? 'row' : 'rows'}`);
  if (failed) fail(`usage record: ${failed} ${failed === 1 ? 'row was' : 'rows were'} not written: the usage log cannot be appended to`);
}

/* ------------------------------------------------------------------------- usage */

/**
 * Recent-row filters for `keysmith usage --tail`. Null when none were given. A value that cannot
 * be a filter stops the command. These never narrow stats, spend or daily.
 */
function recentSpecFromFlags(flags, parseFilterNumber) {
  const spec = {};
  if (flags.status !== undefined) spec.status = flags.status;
  if (flags.tag !== undefined) spec.tag = flags.tag;
  if (flags.key !== undefined) spec.key = flags.key;
  if (flags.model !== undefined) spec.model = flags.model;
  if (flags.minCost !== undefined) {
    const n = typeof flags.minCost === 'string' ? parseFilterNumber(flags.minCost) : null;
    if (n === null) fail('--min-cost must be a number of USD, 0 or more');
    spec.minCostUsd = n;
  }
  if (flags.minMs !== undefined) {
    const n = typeof flags.minMs === 'string' ? parseFilterNumber(flags.minMs) : null;
    if (n === null) fail('--min-ms must be a number of milliseconds, 0 or more');
    spec.minMs = n;
  }
  return Object.keys(spec).length ? spec : null;
}

/**
 * `keysmith quota`: keyflip's provider usage panel (read from keyflipd, never written) and keysmith's own
 * per-source numbers (src/quota-view.js). keyflipd not answering is not a failure: its reason is shown.
 */
async function cmdQuota(flags) {
  const [
    { configExists, loadConfig },
    { UsageLog },
    { formatQuota, quotaReport, readKeyflip },
    { readRateLimits },
    { readCreditState },
  ] = await Promise.all([
    import('./config.js'),
    import('./usage.js'),
    import('./quota-view.js'),
    import('./ratelimits.js'),
    import('./credit-guard.js'),
  ]);
  const cfg = configExists() ? loadConfig({ mint: false }) : { adapters: {} };
  const hours = flags.hours !== undefined ? Number(flags.hours) : 24;
  if (!Number.isFinite(hours) || hours <= 0) fail('--hours takes a positive number');
  const usage = new UsageLog(undefined, { pricing: cfg?.pricing });
  let stats;
  try {
    stats = usage.query({ by: ['adapter'], hours });
  } catch (e) {
    fail(e.message);
  }
  const keyflip = await readKeyflip({ cfg });
  const report = quotaReport({ cfg, keyflip, stats, hours, rateLimits: readRateLimits(), credits: readCreditState(creditStatePath()) });
  const readErrors = usage.readErrors();
  if (readErrors.length) report.usageErrors = readErrors.map((e) => redactSecrets(String(e)));
  if (flags.json || flags.format === 'json') return out(JSON.stringify(report, null, 2));
  out(formatQuota(report));
  for (const e of report.usageErrors || []) out(`usage log unreadable: ${e}`);
}

/** `keysmith usage --features`: what was used in the last 7 and 30 days, and what was not. */
async function cmdFeatureUse(flags) {
  const format = String(flags.format || 'table').toLowerCase();
  if (!['table', 'csv', 'json'].includes(format)) fail(`unknown --format "${flags.format}" — table | csv | json`);
  const other = Object.keys(flags).find((k) => k !== '_' && k !== 'features' && k !== 'format');
  if (other || flags.features !== true || flags._.length) fail('usage: keysmith usage --features [--format table|csv|json]   (always the last 7 and 30 days)');
  const [{ featureUse, featureUseCsv, formatFeatureUse }, { createToolRegistry, loadBuiltInTools }] = await Promise.all([import('./feature-use.js'), import('./mcp.js')]);
  const tools = createToolRegistry();
  await loadBuiltInTools(tools);
  const report = await featureUse({ mcpTools: tools.list().map((t) => t.name) });
  out(format === 'json' ? JSON.stringify(report, null, 2) : format === 'csv' ? featureUseCsv(report) : formatFeatureUse(report));
}

async function cmdUsage(flags) {
  const [
    { configExists, loadConfig },
    { UsageLog, entryFilter, formatUsageCsv, formatUsageTable, parseFilterNumber },
    { authEnabled, parseKeys },
    { readRateLimits },
    { catalogueSettings, loadCatalogue },
  ] = await Promise.all([
    import('./config.js'),
    import('./usage.js'),
    import('./keys.js'),
    import('./ratelimits.js'),
    import('./catalogue.js'),
  ]);
  const cfg = configExists() ? loadConfig({ mint: false }) : { limits: {}, pricing: {}, adapters: {} };
  const usage = new UsageLog(undefined, { pricing: cfg?.pricing });
  const format = String(flags.format || 'table').toLowerCase();
  if (!['table', 'csv', 'json'].includes(format)) {
    fail(`unknown --format "${flags.format}" — table | csv | json`);
  }
  // Filters apply to the recent list and to JSON entries only, and only with --tail.
  const recent = recentSpecFromFlags(flags, parseFilterNumber);
  if (recent && (flags.tail === undefined || flags.tail === true || !(Number(flags.tail) > 0))) {
    fail('--status, --tag, --key, --model, --min-cost and --min-ms filter the recent list and need --tail');
  }
  let entriesFilter = null;
  if (recent) {
    try {
      entriesFilter = entryFilter(recent);
    } catch (e) {
      fail(e.message);
    }
  }
  const byFlags = flags[ALL]?.by ? [...flags[ALL].by, ...flags._] : ['model'];
  let stats;
  try {
    stats = usage.query({
      by: byFlags,
      since: flags.since,
      until: flags.until,
      hours: flags.hours !== undefined ? Number(flags.hours) : null,
    });
  } catch (e) {
    fail(e.message);
  }
  const parsedKeys = authEnabled(cfg) ? parseKeys(cfg?.auth?.keys || []).entries : [];
  const spend = [...usage.spendSummary(cfg?.limits?.spend, { adapters: cfg?.adapters }), ...usage.keySpendSummary(parsedKeys)];
  const daily = authEnabled(cfg) ? usage.dailySummary(parsedKeys) : [];
  const limits = readRateLimits();
  if (format === 'csv') return out(formatUsageCsv(stats));
  const cataloguePath = catalogueSettings(cfg).path;
  const sourceDaily = cataloguePath ? usage.sourceDailySummary(loadCatalogue(cataloguePath, { log: () => {} }).get()) : [];
  const tailEntries = () => usage.tail(Number(flags.tail), entriesFilter);
  if (format === 'json') {
    const entries = flags.tail ? tailEntries() : null;
    const payload = {
      ...stats,
      ...(spend.length ? { spend } : {}),
      ...(daily.length ? { daily } : {}),
      ...(sourceDaily.length ? { sourceDaily } : {}),
      ...(Object.keys(limits).length ? { limits } : {}),
      ...(flags.tail ? {
        entries,
        ...(recent && Object.hasOwn(recent, 'minCostUsd') ? { entriesUnpriced: entriesFilter.unpriced } : {}),
      } : {}),
    };
    return out(JSON.stringify(payload, null, 2));
  }
  out(formatUsageTable(stats, { spend, daily, sourceDaily, limits }));
  if (flags.tail) {
    const { rowCounts } = await import('./leg-usage.js');
    out('\nrecent:');
    for (const e of tailEntries()) {
      const { input, output, unsplit } = rowCounts({ usage: e.usage }); // the counts the row has, whatever it says of them
      const st = e.status === 'ok' ? 'ok  ' : e.status === 'blocked' ? 'BLK ' : 'ERR ';
      out(`  ${e.ts}  ${st}  ${(e.model || '?').padEnd(40)} ${String(e.ms).padStart(6)}ms  ${input}→${output}${unsplit > 0 ? ` +${unsplit} unsplit` : ''}  ${truncate(e.error || '', 60)}`);
    }
    if (recent && Object.hasOwn(recent, 'minCostUsd')) {
      out(`  unpriced: ${entriesFilter.unpriced} left out`);
    }
  }
}

/* ------------------------------------------------------------------------ spend */

const SPEND_USAGE = [
  'usage: keysmith spend list',
  '       keysmith spend set <source> <usd> [--entry adapters|top] [--since YYYY-MM-DD] [--until YYYY-MM-DD]',
  '       keysmith spend clear <source>',
  '  source: an adapter id from the config; usd: the metered cap, 0 or more',
  '  --entry: which cap to write when the source has two; by default the binding one (least room left)',
  '  --since/--until: edit either endpoint; a new window needs both UTC days',
].join('\n');

/** `keysmith spend list|set|clear`: the monthly USD cap of a source, written the way `key` writes (backup, lock, atomic, SIGHUP). */
async function cmdSpend(flags) {
  const sub = flags._[0] || 'list';
  if (!['list', 'set', 'clear'].includes(sub)) fail(SPEND_USAGE, 2);
  if (sub !== 'set' && (flags.entry !== undefined || flags.since !== undefined || flags.until !== undefined)) fail(SPEND_USAGE, 2);
  const [{ configExists }, admin] = await Promise.all([import('./config.js'), import('./spend-admin.js')]);
  if (!configExists()) fail(`no config at ${rel(configPath())} — run \`keysmith init\`, or \`keysmith add <profile>\``);
  const file = configPath();
  const { SpendAdminError, listSpend } = admin;
  const bad = (e) => {
    if (e instanceof SpendAdminError) return fail(e.message, 2);
    if (e?.name === 'KeyAdminError') return fail(e.message);
    throw e;
  };
  if (sub === 'list') {
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      return fail(`${rel(file)}: ${e.message}`);
    }
    if (flags._.length > 1) fail(SPEND_USAGE, 2);
    const caps = listSpend(doc);
    if (!caps.length) return out('(no spend caps)');
    const w = maxLen(caps, (c) => c.source.length);
    for (const c of caps) out(`${c.source.padEnd(w)}  ${c.usd.toFixed(2)} USD${c.window ? (c.window.invalid ? '  (invalid window)' : `  total ${c.window.since} … ${c.window.until}`) : '  per month'}${c.caps ? `  (${c.caps} caps apply)` : ''}`);
    return;
  }
  const source = flags._[1];
  if (!source || flags._.length !== (sub === 'set' ? 3 : 2)) fail(SPEND_USAGE, 2);
  let change;
  try {
    if (sub === 'set') {
      admin.parseUsd(flags._[2]);
      const { UsageLog } = await import('./usage.js');
      change = admin.applySpendChange(file, (doc) => {
        const now = Date.now();
        const usage = new UsageLog(undefined, { pricing: doc?.pricing, now: () => now });
        const spend = admin.spendEntryRows(doc, source, usage);
        const next = admin.setSpend(doc, source, flags._[2], { entry: flags.entry, spend, since: flags.since, until: flags.until });
        next.result.rows = admin.spendEntryRows(next.doc, source, usage);
        return next;
      });
    } else {
      if (!admin.clearSpend(JSON.parse(fs.readFileSync(file, 'utf8')), source).result.removed) return out(`${source} has no spend cap — nothing changed`);
      change = admin.applySpendChange(file, (doc) => admin.clearSpend(doc, source));
    }
  } catch (e) {
    return bad(e);
  }
  const { result, warnings } = change;
  for (const w of warnings) warn(w.message);
  if (change.backup) out(`  backup ${rel(change.backup)}`);
  if (sub === 'set') {
    const row = result.rows.get(result.path);
    const win = row?.window;
    const label = !win
      ? `monthly cap ${result.usd.toFixed(2)} USD`
      : win.invalid
        ? `window cap ${result.usd.toFixed(2)} USD (invalid window)`
        : `window cap ${result.usd.toFixed(2)} USD (since ${win.since} until ${win.until})`;
    out(`${source}: ${label}${result.was != null ? ` (was ${result.was.toFixed(2)})` : ''} — changed ${result.path}`);
    for (const other of result.others) out(spendAllowance(other, result.rows.get(other), admin.spendRoom));
    if (result.others.length && (await runningGatewayPid()) !== null) warn('! reported room uses recorded spend, without the running gateway’s in-flight reservations');
    if (row?.windowStatus === 'invalid') warn(`! the window of this cap is not valid: the gateway refuses metered requests to ${source} until it is fixed`);
    else if (row?.error) warn(`! the usage log for this ${row.windowStatus ? 'window' : 'month'} could not be read: the gateway refuses metered requests to ${source} until it can be read`);
    else if (row?.windowStatus === 'closed' || row?.windowStatus === 'not open') warn(`! this window is ${row.windowStatus === 'closed' ? 'closed' : 'not open yet'}: it allows nothing now`);
    else if (row?.windowStatus ? row.windowStatus === 'spent' : row?.exceeded) warn(`! ${source} has already spent ${Number(row.spent).toFixed(2)} USD ${row.windowStatus ? 'in this window' : 'this month'}, at or over the new cap: this source stops at once (429 rate_limit_error)`);
  } else {
    out(`${source}: spend cap removed (${result.was != null ? `was ${result.was.toFixed(2)} USD` : 'was not a valid cap'}) — this source is no longer held to a cap`);
  }
  try {
    admin.recordSpendChange({ kind: sub === 'set' ? 'spend.set' : 'spend.clear', source, usd: result.usd });
  } catch (e) {
    warn(`! the change is saved, but its record line was not written: ${e.code || e.message}`);
  }
  if (!(await signalRunningGateway())) return noteLiveReload('the new cap');
}

function spendAllowance(path, row, roomOf) {
  if (row?.windowStatus === 'invalid') return `  ${path}: its window is invalid, so it allows nothing now`;
  if (row?.windowStatus === 'closed') return `  ${path}: its window is closed, so it allows nothing now`;
  if (row?.windowStatus === 'not open') return `  ${path}: its window is not open yet, so it allows nothing now`;
  const room = roomOf(row);
  if (room == null) return `  ${path}: its spend could not be read; the gateway refuses metered requests`;
  return `  ${path} allows ${room.toFixed(2)} more USD (cap ${row.cap.toFixed(2)}, spent ${row.spent.toFixed(2)})`;
}

/* --------------------------------------------------------------------------- key */

const KEY_USAGE = [
  'usage: keysmith key list [--reveal]',
  '       keysmith key add [<label>] [--allow <patterns>] [--deny <patterns>] [--per-day <N>] [--tokens-per-day <N>] [--per-minute <N> | --no-per-minute] [--parallel <N> | --no-parallel] [--usd-per-month <N>] [--expires <date> | --no-expires] [--disable | --enable] [--hash] [--admin] [--out <file> [--force]] [--allow-unknown] [--reveal]',
  '       keysmith key scope fp:<8 hex> [--allow <patterns>] [--deny <patterns>] [--no-allow] [--no-deny] [--clear] [--label <name>] [--allow-unknown] [--per-day <N> | --no-per-day] [--tokens-per-day <N> | --no-tokens-per-day] [--per-minute <N> | --no-per-minute] [--parallel <N> | --no-parallel] [--usd-per-month <N> | --no-usd-per-month] [--expires <date> | --no-expires] [--disable | --enable]',
  '       keysmith key usage fp:<8 hex> [--json]',
  '       keysmith key who-can <adapter> | <adapter/model> | alias:<name>',
  '       keysmith key revoke fp:<8 hex>',
  "  patterns: an adapter id (claude-api), an adapter/model glob ('agy/*', 'google/gemini-3.8-*'), alias:<name>;",
  '  comma-separated, or the flag repeated. Quote a glob, or the shell expands it.',
].join('\n');

/** `key revoke` found nothing under the lock: say so and write nothing. */
class NoKeyMatch extends Error {}
/** A `--out` file could not be written; the config write has not happened. */
class KeyFileError extends Error {}

async function cmdKey(flags) {
  const sub = flags._[0] || 'list';
  // Key subcommands never auto-mint a hidden unscoped key when auth.keys is empty (L5).
  const cfg = await loadOrFail({ mint: false });
  cfg.auth = cfg.auth || { enabled: true, keys: [] };
  if (cfg.auth.keys == null) cfg.auth.keys = [];
  if (!Array.isArray(cfg.auth.keys)) fail(`auth.keys in ${rel(configPath())} is not a list — fix it by hand first`);
  if (sub === 'list') return await keyList(cfg, flags);
  if (sub === 'add') return await keyAdd(cfg, flags);
  if (sub === 'scope') return await keyScope(cfg, flags);
  if (sub === 'usage') return await keyUsage(cfg, flags);
  if (sub === 'who-can') return await keyWhoCan(cfg, flags);
  if (sub === 'revoke') {
    // The fingerprint only — what `key list`, the serve banner and every log line show. A
    // key on the command line is in shell history and, while it runs, in everyone's `ps`;
    // so is any piece of one.
    const m = String(flags._[1] ?? '').match(/^(?:fp:)?([0-9a-fA-F]{8})$/);
    if (!m) fail('usage: keysmith key revoke fp:<8 hex>\n  the fingerprint `keysmith key list` prints next to each key; the key itself is never taken on the command line');
    const fp = m[1].toLowerCase();
    const [{ applyKeyChange, revokeKey, KeyAdminError }, { entryFp, keyOf }] = await Promise.all([
      import('./key-admin.js'),
      import('./keys.js'),
    ]);
    const file = cfg._path || configPath();
    let result;
    try {
      // Under the panel's lock, on the document read there: a revoke that arrives while the
      // panel is writing waits, then removes the key from the document the panel just wrote.
      result = applyKeyChange(file, (doc) => {
        const r = revokeKey(doc, fp);
        if (!r.result.removed.length) throw new NoKeyMatch();
        return r;
      }, { backup: true });
    } catch (e) {
      if (e instanceof NoKeyMatch) return out(`no key matched fp:${fp} — this would have removed nothing`);
      if (e instanceof KeyAdminError) return fail(e.message);
      if (e?.code) return fail(`could not write ${rel(file)} (${e.code}) — no key was revoked`);
      throw e;
    }
    const next = result.doc;
    const revoked = result.result.removed;
    const signalled = await signalRunningGateway();
    const dispRevoked = (x) => (keyOf(x) ? redactKey(keyOf(x)) : `fp:${entryFp(x)} [hashed]`);
    out(`revoked ${revoked.length} key(s): ${revoked.map((x) => `${dispRevoked(x)}${x?.label ? ` (${x.label})` : ''}`).join(', ')}; ${next.auth.keys.length} left`);
    if (!signalled) return noteLiveReload('the revocation');
    return;
  }
  fail(KEY_USAGE);
}

/** `keysmith key list`: each key redacted (in full with --reveal, to a terminal), its label and its scope. */
async function keyList(cfg, flags) {
  if (!cfg.auth.keys.length) return out('(none)');
  const [{ authEnabled, parseKeys, scopeWarnings }, { describeKey }] = await Promise.all([
    import('./keys.js'),
    import('./key-admin.js'),
  ]);
  const { entries, issues } = parseKeys(cfg.auth.keys);
  const w = maxLen(entries, (e) => (e.label || '-').length, 1);
  let usage = null;
  if (entries.some((e) => e.usdPerMonth != null)) {
    const { UsageLog } = await import('./usage.js');
    usage = new UsageLog(undefined, { pricing: cfg?.pricing });
  }
  if (entries.length) {
    showKeys(entries, {
      reveal: flags.reveal,
      describe: (e) => `  ${(e.label || '-').padEnd(w)}  ${describeKey(e, e.usdPerMonth != null && usage ? { monthSpend: usage.keyMonthSpend(e.fp) } : undefined)}`,
    });
  }
  for (const issue of issues) warn(`! ${issue}`);
  for (const w of scopeWarnings(cfg, entries)) warn(`! ${w.message}`);
  if (!authEnabled(cfg)) warn(AUTH_OFF);
}

/** Said wherever a key or a scope is written or listed while auth is off: none of it applies. */
const AUTH_OFF = '! auth is disabled (auth.enabled is false): no key is asked for, so no scope applies — every client that can reach the gateway reaches every adapter';

/**
 * `keysmith key add [<label>] [--allow …] [--deny …] [--hash] [--out <file>]`. With no label and no
 * scope the key is written the way it always was, a bare string. With `--hash`, only the SHA-256
 * `keyHash` is stored in `config.json`. The new key goes to an interactive terminal only when
 * asked for (--reveal), and to `--out` — a new file, 0600 — for an agent to read; anywhere else
 * it is printed redacted.
 */
async function keyAdd(cfg, flags) {
  if (flags._[1] !== undefined && flags.label !== undefined) fail('the label once: keysmith key add <label>, or --label <label>');
  if (flags.label === true) fail('--label takes a name');
  if (flags.noTokensPerDay) fail('--no-tokens-per-day is for `keysmith key scope` — a new key has no token cap unless --tokens-per-day N is given');
  if (flags.noPerDay) fail('--no-per-day is for `keysmith key scope` — a new key has no cap unless --per-day N is given');
  if (flags.noUsdPerMonth) fail('--no-usd-per-month is for `keysmith key scope` — a new key has no monthly budget unless --usd-per-month N is given');
  const label = flags._[1] ?? flags.label;
  if (flags._.length > 2) fail(`key add takes one label, got ${flags._.length - 1} words — a list of patterns is comma-separated or a repeated flag: --allow agy,alias:argon\n${KEY_USAGE}`);
  if (flags.out === true || flags.out === '') fail('--out takes a file path, e.g. --out ~/.config/<agent>/keysmith.key');
  const [{ expand }, { addKey, applyKeyChange, KeyAdminError }, { authEnabled, expiresOf, usdPerMonthOf }] = await Promise.all([
    import('./config.js'),
    import('./key-admin.js'),
    import('./keys.js'),
  ]);
  const allow = listFlag(flags, 'allow');
  const deny = listFlag(flags, 'deny');
  const perDay = perDayFlag(flags);
  const tokensPerDay = tokensPerDayFlag(flags);
  const perMinute = perMinuteFlag(flags);
  const parallel = parallelFlag(flags);
  const usdPerMonth = usdPerMonthFlag(flags, usdPerMonthOf);
  const expires = expiresFlag(flags, expiresOf);
  checkKeyLimitFlags(flags, { perMinute, parallel, usdPerMonth, expires });
  const disabled = flags.disable ? true : undefined;
  const useHash = !!flags.hash;
  const outFile = flags.out ? path.resolve(expand(String(flags.out))) : null;
  const file = cfg._path || configPath();
  let added;
  let restoreOut = null;
  try {
    // Under the panel's lock, on the document read there: the label and scope are checked
    // against what is on disk now, and a panel write in flight cannot be overwritten.
    added = applyKeyChange(file, (doc) => {
      const a = addKey(doc, { label, allow, deny, perDay, tokensPerDay, perMinute, parallel, usdPerMonth, expires, hash: useHash, disabled, admin: flags.admin ? true : undefined, allowUnknown: !!flags.allowUnknown, force: !!flags.force });
      // The file first: a key that could not be handed over is not added either. `--force` has
      // already truncated an existing file; restore() puts those bytes back (or removes a file
      // this add created) when the config write below fails.
      if (outFile) restoreOut = writeKeyFile(outFile, a.result.secret, { force: !!flags.force }).restore;
      return a;
    }, { backup: true });
  } catch (e) {
    if (restoreOut) {
      try { restoreOut(); } catch { /* report the save error, not a second failure */ }
    }
    if (e instanceof KeyFileError || e instanceof KeyAdminError) return fail(e.message);
    if (e?.code) return fail(`could not write ${rel(file)} (${e.code}) — the key was not added`);
    throw e;
  }
  const { secret: key } = added.result;
  const next = added.doc;
  for (const w of added.warnings) if (w.stderr) warn(w.message);
  registerSecrets([key]);
  const signalled = await signalRunningGateway();
  showKeys([key], { reveal: flags.reveal, quiet: !!outFile, note: useHash ? 'shown once — only its SHA-256 keyHash is stored in config.json' : '' });
  if (added.result.describe) out(added.result.describe);
  if (outFile) out(`  written to ${rel(outFile)} (0600) — point the agent at that file ({file:${rel(outFile)}}, or KEY=$(cat ${rel(outFile)})); nothing printed the key`);
  for (const line of added.result.lines) out(line);
  // The key and its scope are saved, and apply once auth is on; until then they keep nobody out.
  if (!authEnabled(next)) warn(AUTH_OFF);
  if (!signalled) return noteLiveReload('the new key');
}

/**
 * `keysmith key scope fp:<hex> …`: what an existing key may reach. `--allow` / `--deny` replace
 * that list, `--no-allow` / `--no-deny` drop it, `--clear` drops both (the key is unscoped
 * again), `--label` / `--no-label` name it, `--per-day N` / `--no-per-day` set or lift its daily
 * cap, `--per-minute N` / `--no-per-minute` set or lift its per-minute limit, `--expires <date>`
 * / `--no-expires` set or clear its expiry, and `--disable` / `--enable` suspend or restore it
 * (`--clear` leaves caps, expiry and disabled state as they are). With no change asked for, it
 * shows the scope and limits.
 */
async function keyScope(cfg, flags) {
  const m = String(flags._[1] ?? '').match(/^(?:fp:)?([0-9a-fA-F]{8})$/);
  if (!m || flags._.length > 2) fail(`${KEY_USAGE}\n  the fingerprint is what \`keysmith key list\` prints; the key itself is never taken on the command line`);
  const fp = m[1].toLowerCase();
  const [{ applyKeyChange, describeKey, findKey, KeyAdminError, scopeKey }, { authEnabled, expiresOf, parseKeys, usdPerMonthOf }] = await Promise.all([
    import('./key-admin.js'),
    import('./keys.js'),
  ]);
  const allow = listFlag(flags, 'allow');
  const deny = listFlag(flags, 'deny');
  const label = flags.label;
  const perDay = perDayFlag(flags);
  const tokensPerDay = tokensPerDayFlag(flags);
  const perMinute = perMinuteFlag(flags);
  const parallel = parallelFlag(flags);
  const usdPerMonth = usdPerMonthFlag(flags, usdPerMonthOf);
  const expires = expiresFlag(flags, expiresOf);
  checkKeyLimitFlags(flags, { perMinute, parallel, usdPerMonth, expires });
  const changing =
    allow ||
    deny ||
    flags.clear ||
    flags.noAllow ||
    flags.noDeny ||
    flags.noLabel ||
    label !== undefined ||
    perDay !== undefined ||
    flags.noPerDay ||
    tokensPerDay !== undefined ||
    flags.noTokensPerDay ||
    perMinute !== undefined ||
    flags.noPerMinute ||
    parallel !== undefined ||
    flags.noParallel ||
    usdPerMonth !== undefined ||
    flags.noUsdPerMonth ||
    expires !== undefined ||
    flags.noExpires ||
    flags.disable ||
    flags.enable;
  if (!changing) {
    let cur;
    try {
      cur = cfg.auth.keys[findKey(cfg, fp)];
    } catch (e) {
      if (e instanceof KeyAdminError) return fail(e.message);
      throw e;
    }
    const e = parseKeys([cur]).entries[0];
    let monthSpend;
    if (e?.usdPerMonth != null) {
      const { UsageLog } = await import('./usage.js');
      monthSpend = new UsageLog(undefined, { pricing: cfg?.pricing }).keyMonthSpend(fp);
    }
    return out(`fp:${fp}  ${e?.label || '-'}  ${e ? describeKey(e, monthSpend !== undefined ? { monthSpend } : undefined) : 'unreadable entry'}`);
  }
  const file = cfg._path || configPath();
  let changed;
  try {
    // Under the panel's lock, on the document read there: a scope narrows the key as it is on
    // disk now, and a panel write in flight is not overwritten by a stale copy.
    changed = applyKeyChange(file, (doc) => scopeKey(doc, fp, {
      label, noLabel: !!flags.noLabel, allow, deny, noAllow: !!flags.noAllow, noDeny: !!flags.noDeny, clear: !!flags.clear,
      perDay, noPerDay: !!flags.noPerDay, tokensPerDay, noTokensPerDay: !!flags.noTokensPerDay,
      perMinute, noPerMinute: !!flags.noPerMinute, parallel, noParallel: !!flags.noParallel,
      usdPerMonth, noUsdPerMonth: !!flags.noUsdPerMonth, expires, noExpires: !!flags.noExpires,
      disable: !!flags.disable, enable: !!flags.enable, allowUnknown: !!flags.allowUnknown, force: !!flags.force,
    }), { backup: true });
  } catch (e) {
    if (e instanceof KeyAdminError) return fail(e.message);
    if (e?.code) return fail(`could not write ${rel(file)} (${e.code}) — the scope was not changed`);
    throw e;
  }
  for (const w of changed.warnings) if (w.stderr) warn(w.message);
  const next = changed.doc;
  const signalled = await signalRunningGateway();
  out(changed.result.describe);
  for (const line of changed.result.lines) out(line);
  if (!authEnabled(next)) warn(AUTH_OFF);
  if (!signalled) return noteLiveReload(`the scope of fp:${fp}`);
}

/** `--per-day N` as a whole number of requests; undefined when the flag is absent. */
function perDayFlag(flags) {
  if (flags.perDay === undefined) return undefined;
  const raw = flags.perDay;
  if (raw === true || !/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) fail(`--per-day takes a whole number of requests, e.g. --per-day 300 (got ${raw === true ? 'nothing' : JSON.stringify(String(raw))})`);
  return Number(raw);
}

/** `--tokens-per-day N` as a whole number of tokens; undefined when the flag is absent. */
function tokensPerDayFlag(flags) {
  if (flags.tokensPerDay === undefined) return undefined;
  const raw = flags.tokensPerDay;
  if (raw === true || !/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) fail(`--tokens-per-day takes a whole number of tokens, e.g. --tokens-per-day 200000 (got ${raw === true ? 'nothing' : JSON.stringify(String(raw))})`);
  return Number(raw);
}

/**
 * `keysmith key usage fp:<8 hex> [--json]`: how much of its day key `fp` has used, read from
 * usage.jsonl (so it works without the gateway running). With `--json` ONE line with fixed
 * fields. Exit 2 for a fingerprint no key has. Never prints the key.
 */
async function keyUsage(cfg, flags) {
  const m = String(flags._[1] ?? '').match(/^(?:fp:)?([0-9a-fA-F]{8})$/);
  if (!m || flags._.length > 2) fail(`usage: keysmith key usage fp:<8 hex> [--json]\n  the fingerprint is what \`keysmith key list\` prints; the key itself is never taken on the command line`);
  const fp = m[1].toLowerCase();
  const [{ parseKeys }, { fmtUsd, UsageLog }, { nextMidnight, rowTokens, startOfDay }] = await Promise.all([
    import('./keys.js'),
    import('./usage.js'),
    import('./quota.js'),
  ]);
  const { entries } = parseKeys(cfg.auth.keys);
  const e = entries.find((x) => x.fp === fp);
  if (!e) {
    process.stderr.write(`keysmith: no key matched fp:${fp} — \`keysmith key list\` shows each key's fingerprint\n`);
    process.exit(2);
  }
  const t = Date.now();
  const usage = new UsageLog(undefined, { pricing: cfg?.pricing });
  let requests = 0;
  let refused = 0;
  let tokens = 0;
  let estimated = false;
  for (const row of usage.rowsSince(startOfDay(t))) {
    if (row.key !== `fp:${fp}`) continue;
    if (row.status === 'limited') {
      refused++;
      continue;
    }
    requests++;
    const r = rowTokens(row);
    tokens += r.tokens;
    if (r.estimated) estimated = true;
  }
  const ms = e.usdPerMonth != null ? usage.keyMonthSpend(fp) : null;
  const line = {
    fp,
    label: e.label ?? null,
    requests,
    perDay: e.perDay ?? null,
    tokens,
    tokensEstimated: estimated,
    tokensPerDay: e.tokensPerDay ?? null,
    refused,
    resets_at: new Date(nextMidnight(t)).toISOString(),
    ...(ms ? { usdThisMonth: ms.error ? null : ms.spent, usdPerMonth: e.usdPerMonth, month_resets_at: ms.resetAt } : {}),
  };
  if (flags.json) return out(JSON.stringify(line));
  const monthPart = ms ? `, ${ms.error || ms.spent == null ? 'unreadable' : fmtUsd(ms.spent)} / ${fmtUsd(e.usdPerMonth)} this month (resets ${ms.resetAt})` : '';
  out(`fp:${fp}${line.label ? ` (${line.label})` : ''}: ${requests} request${requests === 1 ? '' : 's'}${line.perDay != null ? ` of ${line.perDay}` : ''}, ${tokens}${estimated ? ' (estimated)' : ''} token${tokens === 1 ? '' : 's'}${line.tokensPerDay != null ? ` of ${line.tokensPerDay}` : ''} today, ${refused} refused; resets ${line.resets_at}${monthPart}`);
}

/** `--per-minute N` as a whole number of requests; undefined when the flag is absent. */
function perMinuteFlag(flags) {
  if (flags.perMinute === undefined) return undefined;
  const raw = flags.perMinute;
  if (raw === true || !/^\d+$/.test(String(raw)) || !Number.isSafeInteger(Number(raw))) fail(`--per-minute takes a whole number of requests, e.g. --per-minute 30 (got ${raw === true ? 'nothing' : JSON.stringify(String(raw))})`);
  return Number(raw);
}

/** `--parallel N` as a whole number in 1..256; undefined when the flag is absent. */
function parallelFlag(flags) {
  if (flags.parallel === undefined) return undefined;
  const raw = flags.parallel;
  const n = Number(raw);
  if (raw === true || !/^\d+$/.test(String(raw)) || !Number.isSafeInteger(n) || n < 1 || n > 256) {
    fail(`--parallel takes a whole number from 1 to 256, e.g. --parallel 4 (got ${raw === true ? 'nothing' : JSON.stringify(String(raw))})`);
  }
  return n;
}

/** `--usd-per-month N` as a positive number up to 100000 with at most 2 decimals; undefined when absent. */
function usdPerMonthFlag(flags, usdPerMonthOf) {
  if (flags.usdPerMonth === undefined) return undefined;
  const raw = flags.usdPerMonth;
  if (raw === true || typeof raw !== 'string' || !/^\d+(?:\.\d{1,2})?$/.test(raw.trim())) {
    fail(`--usd-per-month takes a positive USD amount up to 100000 with at most 2 decimals, e.g. --usd-per-month 25.00 (got ${raw === true ? 'nothing' : JSON.stringify(String(raw))})`);
  }
  try {
    return usdPerMonthOf({ usdPerMonth: Number(raw.trim()) });
  } catch (e) {
    fail(`--usd-per-month: ${e.message}`);
  }
}

/** `--expires <ISO date or date-time>`; undefined when the flag is absent. */
function expiresFlag(flags, expiresOf) {
  if (flags.expires === undefined) return undefined;
  const raw = flags.expires;
  if (raw === true || typeof raw !== 'string') fail(`--expires takes an ISO date or date-time, e.g. --expires 2027-01-31 (got ${raw === true ? 'nothing' : JSON.stringify(raw)})`);
  try {
    return expiresOf({ expires: raw });
  } catch (e) {
    fail(`--expires: ${e.message}`);
  }
}

function checkKeyLimitFlags(flags, { perMinute, parallel, usdPerMonth, expires }) {
  for (const [val, name] of [
    [flags.noPerMinute, '--no-per-minute'],
    [flags.noParallel, '--no-parallel'],
    [flags.noUsdPerMonth, '--no-usd-per-month'],
    [flags.noExpires, '--no-expires'],
    [flags.disable, '--disable'],
    [flags.enable, '--enable'],
  ]) {
    if (val !== undefined && val !== true) fail(`${name} takes no value`);
  }
  if (perMinute !== undefined && flags.noPerMinute) fail('--per-minute sets the per-minute limit, --no-per-minute lifts it: one of them');
  if (parallel !== undefined && flags.noParallel) fail('--parallel sets the concurrent-request cap, --no-parallel lifts it: one of them');
  if (usdPerMonth !== undefined && flags.noUsdPerMonth) fail('--usd-per-month sets the monthly budget, --no-usd-per-month lifts it: one of them');
  if (expires !== undefined && flags.noExpires) fail('--expires sets the expiry, --no-expires clears it: one of them');
  if (flags.disable && flags.enable) fail('--disable suspends a key, --enable restores it: one of them');
}

/**
 * `keysmith key who-can <adapter>`: which keys — by fingerprint and label, never the key —
 * can reach an adapter (or one `adapter/model`, or `alias:<name>`), read off the config. An
 * alias leg is checked against a key's scope the way a direct request is, so an adapter a key
 * cannot reach directly it cannot reach through an alias either.
 */
async function keyWhoCan(cfg, flags) {
  const target = flags._[1];
  if (!target || typeof target !== 'string' || flags._.length > 2) fail(KEY_USAGE);
  const [{ aliasLegs }, { describeKey }, { adapterReach, aliasDecision, authEnabled, parseKeys, requestDecision }] = await Promise.all([
    import('./config.js'),
    import('./key-admin.js'),
    import('./keys.js'),
  ]);
  const adapterCfg = (id) => (own(cfg.adapters, id) ? cfg.adapters[id] : null);
  let decide;
  const notes = [];
  if (target.startsWith('alias:')) {
    const name = target.slice('alias:'.length);
    const legs = own(cfg.aliases, name) ? aliasLegs(cfg, name).filter((l) => typeof l === 'string' && l) : [];
    if (!own(cfg.aliases, name)) notes.push(`! no alias named "${name}" is configured — this is what the scopes say about that name`);
    decide = (scope) => {
      const d = aliasDecision(scope, name);
      if (!d.ok) return { reach: 'none' };
      const usable = legs.filter((leg) => requestDecision(scope, legAdapter(leg), adapterCfg(legAdapter(leg)), legModel(leg)).ok);
      if (legs.length && !usable.length) return { reach: 'none' };
      return usable.length === legs.length ? { reach: 'all' } : { reach: 'some', how: `legs ${usable.join(', ')} only` };
    };
  } else {
    const id = legAdapter(target);
    const model = target.includes('/') ? legModel(target) : null;
    const a = adapterCfg(id);
    if (!a) notes.push(`! no adapter named "${id}" is configured — this is what the scopes say about that name`);
    else if (a.disabled) notes.push(`(adapter "${id}" is disabled: no key reaches it until it is enabled)`);
    decide = model === null ? (scope) => ({ reach: adapterReach(scope, id) }) : (scope) => ({ reach: requestDecision(scope, id, a, model).ok ? 'all' : 'none' });
  }
  if (!authEnabled(cfg)) {
    out(`${target}: auth is disabled — no key is asked for, so every client that can reach this gateway reaches it`);
    for (const n of notes) warn(n);
    return;
  }
  const { entries, issues } = parseKeys(cfg.auth.keys);
  if (!entries.length && !issues.length) {
    out(`${target}: no key is configured — auth is on, so no client reaches this gateway until a key is added`);
    for (const n of notes) warn(n);
    return;
  }
  const rows = entries.map((e) => ({ e, ...decide(e.scope) }));
  const can = rows.filter((r) => r.reach !== 'none');
  const cannot = rows.filter((r) => r.reach === 'none');
  const w = maxLen(entries, (e) => (e.label || '-').length, 1);
  const line = (r) => `  fp:${r.e.fp}  ${(r.e.label || '-').padEnd(w)}  ${r.reach === 'some' ? `part of it (${r.how || 'some models'}) — ` : ''}${describeKey(r.e)}`;
  out(`${target}: reachable by ${can.length} of ${entries.length} key(s)`);
  for (const r of can) out(line(r));
  if (cannot.length) {
    out('not reachable by:');
    for (const r of cannot) out(line(r));
  }
  for (const n of notes) warn(n);
  for (const issue of issues) warn(`! ${issue}`);
  // auth.keys reloads automatically on the next request; adapters and aliases still need a restart when this file is newer.
  const rec = readPid();
  const changed = rec && alive(rec.pid) ? await staleConfig(rec) : null;
  if (changed) warn(`! ${changed}`);
}

/** A pattern list from `--allow a,b` and/or `--allow a --allow b`; undefined when the flag is absent. */
function listFlag(flags, name) {
  const values = flags[ALL]?.[name];
  if (!values) return undefined;
  const list = [];
  for (const v of values) {
    if (v === true) fail(`--${name} takes patterns: --${name} agy,alias:argon (comma-separated, or the flag repeated); --${name} '' is an empty list`);
    for (const part of String(v).split(',')) if (part.trim()) list.push(part.trim());
  }
  return [...new Set(list)];
}

/**
 * The key, alone on one line, in a new file only its owner can read. Never over a file
 * that is there, unless --force.
 *
 * Returns `{ restore }`. `--force` opens with `'w'`, which truncates before the config
 * is saved, so an existing file's bytes are read first and restore writes them back
 * (open and fchmod 0600, the same as the new key). No `--force` uses `'wx'` (the file
 * is new). `--force` when nothing is at the path creates one. In both of those cases
 * restore removes the file. A failure while the new bytes are being written restores
 * before the error is reported, so a live key is not left truncated.
 */
function writeKeyFile(file, key, { force = false } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // null: nothing to put back (no file, or a file this call is about to create).
  let prior = null;
  if (force) {
    try {
      prior = fs.readFileSync(file);
    } catch (e) {
      if (e.code !== 'ENOENT') throw new KeyFileError(`--out ${rel(file)}: ${e.code || 'cannot be written'} — no key was added`);
    }
  }
  const restore = () => {
    if (prior == null) {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
      return;
    }
    const rfd = fs.openSync(file, 'w', 0o600);
    try {
      // Tighten first, as the new key is written. A chmod failure still writes the
      // previous bytes back, so the file is not left truncated.
      try { fs.fchmodSync(rfd, 0o600); } catch { /* the bytes matter more than the mode */ }
      fs.writeSync(rfd, prior);
    } finally {
      fs.closeSync(rfd);
    }
  };
  let fd = null;
  try {
    fd = fs.openSync(file, force ? 'w' : 'wx', 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') throw new KeyFileError(`--out ${rel(file)} exists: not overwritten, and no key was added (--force replaces it)`);
    throw new KeyFileError(`--out ${rel(file)}: ${e.code || 'cannot be written'} — no key was added`);
  }
  try {
    fs.fchmodSync(fd, 0o600);
    fs.writeSync(fd, `${key}\n`);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* the write error is the one to report */ }
    fd = null;
    try { restore(); } catch { /* still report the write error */ }
    throw new KeyFileError(`--out ${rel(file)}: ${e.code || 'cannot be written'} — no key was added`);
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
  return { restore };
}

/** The model part of an alias leg or target: everything after the first slash. */
function legModel(leg) {
  const s = String(leg);
  const i = s.indexOf('/');
  return i < 0 ? '' : s.slice(i + 1);
}

/* -------------------------------------------------------------------- scrub-logs */

/**
 * Logs written before keysmith redacted its banner hold the key in full. Rewrite them in
 * place — and their rotated copies, and any file named on the command line (a log another
 * KEYSMITH_DATA wrote, an agent's transcript) — and say how many replacements were made,
 * never what was replaced.
 */
async function cmdScrubLogs(flags) {
  const [{ configExists, expand, loadConfig }, { logFiles, rotatedLogFiles, scrubLogFile, secureLogFiles }] = await Promise.all([
    import('./config.js'),
    import('./logfiles.js'),
  ]);
  if (configExists()) loadConfig(); // registers the configured keys
  const { changed, failed } = secureLogFiles();
  const rotated = rotatedLogFiles();
  const named = flags._.map((p) => path.resolve(expand(p)));
  const lines = [];
  let total = 0;
  let configured = 0;
  for (const f of [...new Set([...logFiles(), ...rotated.files, ...named])]) {
    if (fs.existsSync(f) && !fs.statSync(f).isFile()) {
      lines.push(`  ${rel(f)}  not a file — skipped`);
      continue;
    }
    const r = scrubLogFile(f, knownSecrets());
    if (!r) {
      lines.push(`  ${rel(f)}  absent`);
      continue;
    }
    total += r.configured + r.shaped;
    configured += r.configured;
    lines.push(`  ${rel(f)}  ${r.configured} configured key(s), ${r.shaped} other key-shaped string(s) (ks_…, AIza…) replaced`);
  }
  for (const f of rotated.compressed) lines.push(`  ${rel(f)}  compressed — not rewritten; delete it, or unpack it and name it here`);
  out(`${lines.join('\n')}\n${total} replacement(s); ${changed.length} file(s)/dir(s) tightened to 0600/0700`);
  for (const f of failed) warn(`! could not tighten ${f}`);
  if (configured) {
    // A key that reached a log has been copied wherever that log went: backups, a pasted
    // tail, an agent's transcript. Scrubbing these files cannot reach those copies.
    out(
      [
        '',
        'A configured key was in these files, so it may also be in copies scrub-logs cannot reach',
        '(Time Machine, transcripts, rotated archives, logs under another KEYSMITH_DATA). Rotate it:',
        '  keysmith key add --reveal     # in a terminal; move every client to the new key',
        '  keysmith key revoke fp:<old>  # the fingerprint `keysmith key list` shows',
        '  no restart needed — the running gateway picks up key changes automatically on the next request (SIGHUP forces it)',
      ].join('\n'),
    );
  }
}

/* ------------------------------------------------------------------------ helpers */

/** Every value a flag was given, in order, under `flags[ALL][name]`: `--allow a --allow b`. */
const ALL = Symbol('every value of each flag');

const BOOL_FLAGS = new Set(['local-only', 'no-local-only', 'allow-explicit-only', 'no-allow-explicit-only', 'probe-models', 'no-per-minute', 'no-parallel', 'no-usd-per-month', 'no-expires', 'disable', 'enable', 'admin', 'json', 'open', 'stream']);

function parseFlags(args) {
  const out = { _: [] };
  const all = {};
  const set = (k, v) => {
    out[k] = v; // the last one wins, as it always has
    (all[k] ??= []).push(v);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) set(a.slice(2, eq), a.slice(eq + 1));
      else if (!BOOL_FLAGS.has(a.slice(2)) && i + 1 < args.length && (!args[i + 1].startsWith('-') || /^-\d/.test(args[i + 1]))) set(a.slice(2), args[++i]);
      else set(a.slice(2), true);
    } else if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) {
      set(a.slice(1), true);
    } else out._.push(a);
  }
  // `--base-url` is the name people type; code reads flags.baseUrl. Keep both true.
  for (const k of Object.keys(out)) {
    if (k.includes('-')) {
      const camel = k.replace(/-(\w)/g, (_, c) => c.toUpperCase());
      out[camel] = out[k];
      all[camel] = all[k];
    }
  }
  Object.defineProperty(out, ALL, { value: all, enumerable: false });
  return out;
}

/**
 * Everything keysmith prints goes through redaction: the configured keys, and anything
 * shaped like a minted one, come out as `ks_Q…35 fp:…`. Only `showKeys`, to a terminal, gets past it.
 */
function maxLen(list, fn, min = 0) {
  let max = min;
  for (const item of list) {
    const n = fn(item);
    if (n > max) max = n;
  }
  return max;
}

function out(s) {
  process.stdout.write(redactSecrets(s) + '\n');
}
function warn(s) {
  process.stderr.write(redactSecrets(s) + '\n');
}
function fail(msg, code = 1) {
  process.stderr.write(`keysmith: ${redactSecrets(msg)}\n`);
  process.exit(code);
}

/**
 * A full key goes to an interactive terminal, when asked for by name, and nowhere else.
 * Not a pipe, not a file, not launchd's log: a stdout that is not a TTY gets the redacted
 * form, and stdin is checked too, so `keysmith key list < /dev/null > tty` is not
 * "interactive". A TTY alone is not enough either: an agent's terminal tool (tmux, expect,
 * `script`) opens a real one, and what it reads there lands in a transcript. `--reveal`
 * is the one thing such a tool has to type on purpose.
 */
function canReveal(reveal) {
  return !!(reveal && process.stdout.isTTY && process.stdin.isTTY);
}

function showKeys(keys, { label = '', note = '', reveal = false, describe = null, quiet = false } = {}) {
  // A key string, or a parsed entry ({ key, label, scope }) that `describe` turns into the
  // rest of its line (label and scope: never secret).
  const items = keys.map((k) => (typeof k === 'string' ? { key: k } : k));
  const rest = (e) => (describe ? describe(e) : '');
  const disp = (e, full = false) => {
    if (e.hashed || (!e.key && e.keyHash)) {
      const fp = e.fp || e.keyHash.slice(0, 8);
      return `fp:${fp} [hashed]`;
    }
    return full ? `${e.key} fp:${fingerprint(e.key)}` : redactKey(e.key);
  };
  if (canReveal(reveal)) {
    // The fingerprint too, as the redacted form has it: `key scope fp:` and `key revoke fp:` take it.
    process.stdout.write(items.map((e) => `${label}${disp(e, true)}${rest(e)}`).join('\n') + '\n');
    if (note) out(`(${note})`);
    return;
  }
  out(items.map((e) => `${label}${disp(e, false)}${rest(e)}`).join('\n'));
  if (quiet) return;
  const s = keys.length > 1 ? 's' : '';
  const why = !process.stdout.isTTY || !process.stdin.isTTY ? 'stdout is not an interactive terminal' : 'no --reveal';
  warn(`(full key${s} not printed: ${why} — \`keysmith key list --reveal\` prints ${s ? 'them' : 'it'} to an interactive terminal; a script reads auth.keys from ${rel(configPath())} into a variable)`);
}

/**
 * The last word on an error nothing else caught: redacted, on stderr, exit 1. Node's own
 * report prints the message, the stack and every field it can find (a bad URL's `input`,
 * an adapter's stderr) as they are.
 */
export function installCrashHandlers(proc = process) {
  const report = (what) => (e) => {
    try {
      proc.stderr.write(`keysmith: ${what}: ${redactSecrets(e?.stack || e?.message || String(e))}\n`);
    } catch {}
    proc.exit(1);
  };
  proc.on('uncaughtException', report('uncaught exception'));
  proc.on('unhandledRejection', report('unhandled rejection'));
}

/**
 * True when this file is the program Node was asked to run.
 *
 * npm installs the `keysmith` bin as a symlink, and `import.meta.url` percent-encodes
 * a space or any other special character. Comparing it with `file://${argv[1]}`
 * is then false, so `main()` never ran and the command exited 0 with no output.
 * Compare the real paths instead.
 *
 * A missing `argv[1]` (`node -e`, or a test that imports this module) is not the
 * entrypoint. `realpathSync` can also throw — the path does not resolve, or the
 * filesystem refuses it — and that is "not the entrypoint" too. Safe, because an
 * import must not call `main()`, and npm on Windows does not execute the symlink:
 * it ships a `.cmd` shim that runs node on the real file, so a throw does not hide
 * a genuine bin launch.
 */
export function isEntrypoint(metaUrl, argv1) {
  try {
    if (!argv1) return false;
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  installCrashHandlers();
  main(process.argv.slice(2));
}
