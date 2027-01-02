import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpAdapter, checkHttpAdapterPolicy } from './http-adapter.js';
import { CliAdapter, adapterPaused, leftBefore, which } from './cli-adapter.js';
import { HTTP_PROFILES, SOURCE_FACTS, isLoopbackUrl, relayProfileFor } from './profiles.js';
import { LlmError, REQUEST_FAULTS, carryCredentials, eventError, firstSlot, routeError, sameCredentials, truncate } from './util.js';
import { CONFIG_MOVED, aliasAllowsExplicitOnly, aliasLegs, aliasPolicyOf, configStamp, dataPolicyError, isLocalOnlyAlias, resolveSecret } from './config.js';
import { dataPolicyAllows, dataPolicyRefusal } from './data-policy.js';
import { headerSecrets, redactSecrets, registerSecrets } from './redact.js';
import { ThoughtSignatures, limitsFrom } from './thought-signatures.js';
import { RESERVED_MCP_REASON, adapterReach, aliasDecision, globCanStartWith, isReservedMcpName, requestDecision, scopeText, virtualDecision } from './keys.js';
import { describeUnsupported, forcedOverMcp, relaysVerbatim, toolEvents, toolPath, toolSkipReason } from './tools/router.js';
import { McpBridge } from './bridge/index.js';
import { CatalogueLimiter, accountClosedError, catalogueSettings, loadCatalogue, noteSourceTokens } from './catalogue.js';
import { ClosedSources, closedSourceError } from './closed-sources.js';
import { CreditGuard, creditGuardError } from './credit-guard.js';
import { QuotaHint, sourceVerdict } from './quota-view.js';
import { CircuitBreakerRegistry, failedHere, failureStatus, isOddModelName, isSourceFailure, MAX_MODEL_NAME, resolveBreakerConfig, retryAfterMs, sourceFailure, stoppedSourceError } from './circuit-breaker.js';
import { StoppedSources, stoppedSourcesFile } from './stopped-sources.js';
import { Notifier, resolveNotifyConfig } from './notify.js';
import { freeLegFirst, legLoad, resolveWhenBusy } from './leg-busy.js';
import { LegLatency, latencyOrder, orderText, resolveRoutingOrder } from './leg-latency.js';
import { mergeReports, rowFields, sumUsage, unknownUsage, usageOf, usageOfEvent } from './leg-usage.js';
import { checkPromptCache } from './prompt-cache.js';
import { MAX_STRUCTURED_CHARS, enforceStructuredOutput, prependStructuredInstruction } from './structured-output.js';
import { DRIVERS } from './bridge/drivers.js';
import { effortProblems, effortsOf, resolveEffort, suffixedIds } from './effort.js';
import { credentialAccount, execAccountMigrationWarnings, hostOf, isExecCredentialAdapter, matchPrice, pricesNaming } from './usage.js';
import { spendCapMessage, spendRefusal } from './spend-guard.js';
import {
  buildVirtualCandidateList,
  checkVirtualModel,
  classifyPrompt,
  defaultLoadProbe,
  evaluateLoadGate,
  extractClassifierPrompt,
  formatRouteExplain as formatVirtualRouteExplain,
  isFallthroughError,
  isLocalAdapter,
  matchVirtualRule,
  messagesCarryMedia,
  parseClassifierLabel,
  validateVirtualModels,
} from './virtual-models.js';
import { kindOf, own } from './util.js';
import { RENEW_GAP_MS, keyStamp, otherAccount, readKeyFiles, readsSecret, renewerOf, runRenewer, runsCommand } from './live-keys.js';

export { kindOf, own };

/** Refusals of the request itself, whichever leg gets it. */

const configObject = (value) => value != null && typeof value === 'object' && !Array.isArray(value);

function changedAdapterFields(previous, next) {
  const fields = new Set([...Object.keys(previous || {}), ...Object.keys(next)]);
  return [...fields].filter((field) => !isDeepStrictEqual(previous?.[field], next[field]));
}

function reloadBuildError(id, error, fields) {
  // Constructor errors can quote values from the rejected block, including credentials.
  const message = error.message || '';
  if (message === RESERVED_MCP_REASON || message === CONFIG_MOVED) return message;
  if (/^(apiKey reference:|no credentials\b|header )/.test(message)) return 'could not resolve adapter credentials';
  const prefix = `adapter "${id}": `;
  const field = message.startsWith(prefix) && message.slice(prefix.length).match(/^[\w]+/)?.[0];
  return field && fields.includes(field) ? `invalid ${field}` : 'invalid adapter configuration';
}

export {
  LlmError,
  aliasAllowsExplicitOnly,
  aliasLegs,
  aliasPolicyOf,
  isLocalOnlyAlias,
  checkVirtualModel,
  validateVirtualModels,
  evaluateLoadGate,
  isLocalAdapter,
  parseClassifierLabel,
  classifyPrompt,
  buildVirtualCandidateList,
  isFallthroughError,
  isLoopbackUrl,
};

/**
 * Reason returned when a chat endpoint is asked for a `kind: 'decision'` adapter.
 */
export function decisionChatReason(id) {
  return `${id} serves decisions, not chat completions; use /v1/decisions or /v1/systemone`;
}

/**
 * Adapter for local decision runtimes (e.g. ollaya) served via pass-through routes.
 */
export class DecisionAdapter {
  constructor(id, cfg = {}) {
    this.id = id;
    this.kind = 'decision';
    this.wire = null;
    const rawUrl = String(cfg.baseUrl || '').replace(/\/+$/, '');
    if (!rawUrl) throw new Error(`adapter "${id}": baseUrl is required`);
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error(`adapter "${id}": baseUrl is not a valid URL`);
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error(`adapter "${id}": baseUrl must use http or https`);
    }
    this.baseUrl = rawUrl;
    this.host = hostOf(this.baseUrl);
    this.account = credentialAccount(cfg);
    this.headers = cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) ? { ...cfg.headers } : {};
    this._apiKey = cfg._apiKey ?? null;
    const rawTimeout = cfg.timeoutMs ?? 120_000;
    if (typeof rawTimeout !== 'number' || !Number.isFinite(rawTimeout) || rawTimeout <= 0) {
      throw new Error(`adapter "${id}": timeoutMs must be a positive number`);
    }
    this.timeoutMs = rawTimeout;
    this.priority = cfg.priority ?? 50;
    this.disabled = !!cfg.disabled;
    this.note = cfg.note || null;
    this.costBasis = cfg.costBasis || null;
    this.explicitOnly = false;
    this.unsafeTools = false;
    this.creditGuard = null;
    this.media = [];
    this.vision = false;
    this._declared = cfg.models;
    if (cfg.models == null) {
      this.declaredModels = [];
    } else if (Array.isArray(cfg.models)) {
      this.declaredModels = cfg.models
        .map((m) => (typeof m === 'string' ? m.trim() : typeof m?.id === 'string' ? m.id.trim() : ''))
        .filter(Boolean);
    } else if (typeof cfg.models === 'object') {
      this.declaredModels = Object.keys(cfg.models).filter(Boolean);
    } else {
      throw new Error(`adapter "${id}": models must be an array of model names`);
    }
  }

  authHeaders() {
    return this._apiKey ? { authorization: `Bearer ${this._apiKey}` } : {};
  }

  ownsModel(name) {
    return typeof name === 'string' && name.length > 0 && this.declaredModels.includes(name);
  }

  async models() {
    return [];
  }
}

/**
 * The gateway: config in, one model catalogue + one streaming `complete()` out.
 *
 * Namespacing rule: `<adapter>/<upstream model>`. Upstream ids may themselves
 * contain slashes (`deepseek/deepseek-v4-flash` on OpenRouter), so only the FIRST
 * slash separates adapter from model. Adapter ids are config keys and therefore
 * slash-free by construction.
 */
/** Non-enumerable attachment carrying `{ adapter, attempt }` for shared-state writers (e.g. catalogue token accounting). */
export const LEG_SOURCE = Symbol('legSource');

function attachLegSource(target, adapter, attempt = null) {
  if (target && typeof target === 'object' && adapter) {
    Object.defineProperty(target, LEG_SOURCE, { value: { adapter, attempt }, configurable: true, writable: true });
  }
  return target;
}

export class Gateway {
  #legLatency = new LegLatency();
  /** Adapter instances removed or replaced over another account: stay left forever, even if their id returns. */
  #removedAdapters = new WeakSet();
  /** Adapter id -> the requests on it now, waiting ones included (#nextLeg). */
  #requestsOn = new Map();
  /** Aborted by close(): a request still waiting for the first free account of its pool is refused (#nextLeg). */
  #stopping = new AbortController();

  constructor(cfg, { log = () => {}, usage = null, deferAdapterChecks = false, loadProbe = null, now = null, adapters = null, creditGuard = null, quotaHint = null, closedSources = null, warn = log } = {}) {
    this.cfg = cfg;
    // Which state of its file `cfg` holds, `{ path, stamp }`; the server that follows the file keeps it up to date.
    this.configFile = typeof cfg?._stamp === 'string' ? { path: cfg._path, stamp: cfg._stamp } : null;
    this.usage = usage;
    this.loadProbe = typeof loadProbe === 'function' ? loadProbe : defaultLoadProbe;
    this.now = typeof now === 'function' ? now : () => Date.now();
    // Redacted here as well as by the CLI's writer: an embedding's own log function is
    // handed provider errors, and those can quote a key.
    this.log = (m) => log(redactSecrets(m));
    // The shutoff file (src/closed-sources.js): refuses a source or a route whatever the config says.
    this.closedSources = closedSources || new ClosedSources({ cfg, log: this.log });
    this.closedSources.read(); // a broken one is said at start, not at the first request
    // Kiro's plan credits (src/credit-guard.js): a leg of an adapter that runs kiro-cli is passed
    // by while its plan is at or over its threshold. In memory unless the caller keeps the
    // readings in a file (the CLI does: dataDir()/credit-guard.json).
    this.creditGuard = creditGuard || new CreditGuard({ log: this.log });
    // keyflip's provider panel (src/quota-view.js): asked only for the status page, and for routes
    // while routing.respectQuota is true.
    this.quotaHint = quotaHint || new QuotaHint({ getCfg: () => this.cfg, log: this.log });
    // Per-adapter circuit breaker (src/circuit-breaker.js): off unless config turns it on. A bad
    // value leaves it off; `keysmith doctor` prints the error. What it stops is kept in a file next
    // to the shutoff file, and told to the `notify` command (src/notify.js). Both are said through
    // `warn`, which the CLI writes whether or not it is verbose, as it does the credit guard's lines.
    const said = (m) => warn(redactSecrets(m));
    this.notifier = new Notifier({ getCfg: () => this.cfg?.notify, log: said });
    this.breakers = new CircuitBreakerRegistry({
      config: resolveBreakerConfig(cfg?.circuitBreaker, cfg?.adapters),
      now: this.now,
      log: this.log,
      warn: said,
      file: new StoppedSources({ file: stoppedSourcesFile(cfg) }),
      onEvent: (event) => this.notifier.send(event),
    });
    if (this.usage && !this.usage.log) this.usage.log = this.log;
    // Catalogue limits (src/catalogue.js): only built when `catalogue` names a file; null otherwise, and every hook is skipped.
    this.catalogue = this._buildCatalogue(catalogueSettings(cfg).path);
    this._virtualCache = new Map();
    const rawAdaptersMap = new Map();
    const origSet = rawAdaptersMap.set.bind(rawAdaptersMap);
    rawAdaptersMap.set = (k, v) => {
      this._virtualCache.clear();
      return origSet(k, v);
    };
    this.adapters = rawAdaptersMap;
    this.loadErrors = Object.create(null); // adapter id -> why it never constructed; doctor and /status must say so
    this._brokenKeys = new Set(); // the ones of loadErrors whose key could not be read
    this._failedReloadBlocks = new Map();
    // Adapter id -> `{ raw, stamp }`: the entry it was built from, and what the files of its references
    // looked like then. The second map holds the entries that could not be built for want of their key.
    this._keyWatch = new Map();
    this._waitingKeys = new Map();
    this._adaptersRefused = false; // the newest config's `adapters` is no object: what it says of any source is not known
    this.syncConfig = null; // set by the server: take the config file as it is now; false when it cannot be read
    this.onSourceLoaded = null; // set by the server: a waiting entry was built, maybe over an instance with another address
    this._renewals = new Map(); // a client that keeps such a file -> its last run (src/live-keys.js)
    this.sessions = new Map(); // x-keysmith-session id -> {adapter instance, upstream session}
    this.inFlight = 0;
    // Upstream URL -> the one thought-signature store every adapter on it shares, so a
    // failover leg to a second key on the same endpoint can put back what the first leg saw.
    this.signatureStores = new Map();
    // The tool engines a CLI leg can run besides EMULATE (src/tools/router.js): the MCP bridge,
    // `{ check(adapter, spec, ctx), run(adapter, opts) }` (src/bridge/index.js), when an adapter
    // can use it — set below, once the adapters are loaded. Without it toolMode auto is EMULATE,
    // and toolMode mcp a 503.
    this.toolEngines = { mcp: null };
    if (adapters) {
      const entries = adapters instanceof Map ? adapters.entries() : Object.entries(adapters);
      for (const [id, inst] of entries) {
        if (inst) this.adapters.set(id, inst);
      }
    }
    for (const [id, raw] of Object.entries(cfg.adapters || {})) {
      try {
        if (isReservedMcpName(id)) throw new Error(RESERVED_MCP_REASON);
        if (raw && typeof raw.complete === 'function') {
          if (!raw.id) raw.id = id;
          this.adapters.set(id, raw);
          continue;
        }
        const adapter = this._buildAdapter(id, raw);
        this.adapters.set(id, adapter);
        if (adapter.unsafeTools && !adapter.disabled) this.log(`adapter "${id}" can run commands and edit files (unsafeTools) and is enabled: it answers requests that name it, never an alias`);
        if (adapter.kind === 'cli' && !adapter.disabled && !deferAdapterChecks) {
          const wsCheck = adapter.checkWorkspaceFiles?.();
          if (wsCheck?.warning) {
            adapter._workspaceWarned = true;
            this.log(`adapter "${id}": ${wsCheck.warning}`);
          }
        }
      } catch (e) {
        // Shown on /status, /v1/models, /v1/keysmith/routes and by doctor: redacted at the source.
        this.loadErrors[id] = redactSecrets(e.message);
        this._noteBrokenKey(id, raw, e);
        this.log(`adapter "${id}" failed to load: ${e.message}`);
      }
    }
    // Validate virtualModels at load: throws a descriptive Error if virtualModels is invalid.
    this.virtualModels = validateVirtualModels(cfg, {
      adapters: this.adapters,
      loadErrors: new Map(Object.entries(this.loadErrors)),
      requireAdapter: true,
    });
    // The bridge exists when a CLI with toolMode mcp or auto has a driver for it (a `bridge.args`,
    // and the driver it names: agy, opencode, codex, qoder). Nothing listens until the first
    // request that takes it, or `serve`'s start().
    this._ensureBridge();
    this._warnedExecMigration = false;
    const hasExecAdapter = Object.values(cfg.adapters || {}).some((raw) => isExecCredentialAdapter(raw));
    this._warnExecMigrationOnce({ checkDisk: hasExecAdapter });
  }

  legLatencySnapshot() {
    return this.#legLatency.snapshot({ orderAt: this.#latencyOrdered ? this.now() : null });
  }

  get #latencyOrdered() {
    return resolveRoutingOrder(this.cfg).order === 'latency';
  }

  _buildCatalogue(path) {
    return path ? new CatalogueLimiter({
      catalogue: loadCatalogue(path, { log: this.log }),
      now: this.now,
      seedMonthTokens: (id) => this.usage?.monthTokensByAdapter?.()?.[id] ?? 0,
      seedDayTokens: (id, boundary) => this.usage?.dayTokensByAdapter?.(boundary)?.[id] ?? 0,
      seedDayRequests: (id, boundary) => this.usage?.dayRequestsByAdapter?.(boundary)?.[id] ?? 0,
      log: this.log,
    }) : null;
  }

  /** Whether the config file is another one than the one the entries in use were read from. */
  configMoved() {
    return !!this.configFile && configStamp(this.configFile.path) !== this.configFile.stamp;
  }

  /**
   * Build an adapter and watch the files of its key. One that cannot be built leaves the watch of the instance in use alone.
   *
   * A command behind a key can take seconds. When the config was saved by then, what was read may belong to
   * the new entry, so nothing is built from the old one: the server reads the new config next. An entry that
   * reads nothing while it is built (no key, a literal, `{env:…}`, a CLI) is whole in itself, and is built.
   */
  _buildAdapter(id, raw, opts) {
    const cli = configObject(raw) && kindOf(raw) === 'cli';
    const stamp = configObject(raw) && !cli ? keyStamp(raw) : null;
    const reads = configObject(raw) && !cli && readsSecret(raw);
    this._waitingKeys.delete(id);
    if (reads && this.configMoved()) throw new Error(CONFIG_MOVED);
    try {
      const adapter = this._constructAdapter(id, raw, opts);
      if (reads && this.configMoved()) throw new Error(CONFIG_MOVED);
      if (cli) {
        // Its secrets are read when a run starts; what their files look like now belongs to this entry, if the config still stands.
        const files = adapter._envStamp();
        // Without a file there is nothing to hold: `{env:…}` does not change while keysmith runs.
        adapter._envHeld = { digest: null, stamp: files && this.configMoved() ? 'unknown' : files };
      }
      if (stamp) this._keyWatch.set(id, { raw, stamp });
      else this._keyWatch.delete(id);
      if (cli) adapter.entryInUse = () => this._configKnown() && this.adapters.get(id) === adapter && this._entryStands(id, raw);
      return adapter;
    } catch (e) {
      if (stamp && e.sourceBroken) this._waitingKeys.set(id, { raw, stamp });
      throw e;
    }
  }

  _constructAdapter(id, raw, { reloading = false } = {}) {
    if (isReservedMcpName(id)) throw new Error(RESERVED_MCP_REASON);
    if (!configObject(raw)) throw new Error('adapter config must be an object');
    const prepared = prepareAdapter(id, raw);
    registerSecrets([prepared._apiKey]);
    registerSecrets(headerSecrets(prepared.headers));
    registerSecrets(headerSecrets(prepared.mediaHeaders));
    prepared._fetchMedia = this.cfg.fetchMedia !== false;
    for (const problem of effortProblems(id, prepared.models)) this.log(problem);
    const left = (a) => () => {
      if (this.#removedAdapters.has(a)) return true;
      const now = this.adapters.get(a.id);
      return !now || (now !== a && otherAccount(now, a));
    };
    const kind = kindOf(prepared);
    if (kind === 'cli') {
      const adapter = new CliAdapter(id, prepared);
      adapter.accountLeft = left(adapter);
      return adapter;
    }
    if (kind === 'decision') return new DecisionAdapter(id, prepared);
    if (reloading) {
      const baseUrl = prepared.baseUrl;
      if (typeof baseUrl !== 'string' || !URL.canParse(baseUrl) || !['http:', 'https:'].includes(new URL(baseUrl).protocol)) {
        throw new Error(`adapter "${id}": baseUrl must be an HTTP(S) URL`);
      }
    }
    if (prepared.thoughtSignatures) prepared._signatureStore = this._signatureStore(prepared);
    const adapter = new HttpAdapter(id, prepared, { warnPromptCache: !reloading });
    adapter.limiter = this.catalogue;
    adapter.signIn = renewerOf(raw)?.signIn ?? null;
    adapter.renewKey = (refused) => this._renewKey(adapter, raw, refused);
    adapter.refreshKeys = () => this.refreshKeys();
    adapter.accountLeft = left(adapter);
    return adapter;
  }

  /**
   * Take the keys that changed in their files since they were read (src/live-keys.js): one `stat` per
   * file. A source that is loaded keeps its instance and all it knows. A config entry that could not be
   * built for want of its key is built when its file changed. The server calls this before every request.
   *
   * A key and the entry it is for are often changed together, so the config is looked at after the key was
   * read, and the instance takes the key only while the newest entry of its id is the one it was built from.
   */
  refreshKeys() {
    const changed = [];
    for (const [id, watch] of this._keyWatch) {
      if (!this.adapters.has(id)) {
        this._keyWatch.delete(id);
        continue;
      }
      const stamp = keyStamp(watch.raw);
      if (stamp !== watch.stamp) changed.push({ id, watch, stamp, now: readKeyFiles(watch.raw) });
    }
    // A CLI reads its own when it runs. Which state of their files belongs to its entry is noted here, also when it does not run for long.
    const envs = [...this.adapters.values()].filter((a) => a.entryInUse && a._envHeld).map((a) => ({ a, stamp: a._envStamp() })).filter(({ a, stamp }) => stamp !== a._envHeld.stamp);
    if (!changed.length && !envs.length && ![...this._waitingKeys.values()].some((w) => keyStamp(w.raw) !== w.stamp)) return;
    const known = this._configKnown();
    for (const { a, stamp } of envs) if (known && a.entryInUse()) a._envHeld = { ...a._envHeld, stamp };
    for (const { id, watch, stamp, now } of changed) {
      if (this._keyWatch.get(id) !== watch || !this.adapters.has(id)) continue; // built anew, with its key, or removed
      const live = this.adapters.get(id);
      if (!known || !this._entryStands(id, watch.raw)) {
        live.keyHeld = known ? 'its newest config entry is refused' : 'the config cannot be read';
        if (watch.held !== stamp) this.log(`adapter ${JSON.stringify(id)}: a file of its key changed; the key in use stays, because ${live.keyHeld}`);
        watch.held = stamp;
        continue;
      }
      watch.stamp = stamp;
      live.keyHeld = null;
      this._takeKeys(live, now);
    }
    if (!known) return;
    for (const [id, waiting] of [...this._waitingKeys]) {
      const stamp = keyStamp(waiting.raw);
      if (stamp === waiting.stamp) continue;
      waiting.stamp = stamp;
      if (!runsCommand(waiting.raw)) this._loadWaiting(id, waiting.raw);
    }
  }

  /** Whether the config in use is the newest one, after a look at its file. */
  _configKnown() {
    return (this.syncConfig ? this.syncConfig() : !this.configMoved()) && !this._adaptersRefused;
  }

  /** Whether `raw` is the newest entry of its id: no later one was refused. */
  _entryStands(id, raw) {
    return !this._failedReloadBlocks.has(id) && isDeepStrictEqual(this.cfg.adapters?.[id], raw);
  }

  _takeKeys(live, now) {
    const name = JSON.stringify(live.id);
    const key = now.key ?? live._apiKey;
    const headers = { ...live.headers, ...now.headers };
    if (now.missing.length) this.log(`adapter ${name}: a file of its key changed and gives nothing (${now.missing.join(', ')}), what is in use stays`);
    if (key === live._apiKey && isDeepStrictEqual(headers, live.headers)) return;
    registerSecrets([key]);
    registerSecrets(headerSecrets(headers));
    if (live.takeKey) live.takeKey(key, headers);
    else Object.assign(live, { _apiKey: key, headers });
    this.breakers.keyChanged(live.id);
    this.catalogue?.accountChanged(live.id);
    this.log(`adapter ${name}: its key changed, the new one is in use`);
  }

  /** Build a config entry that waited for its key: the newest one of its id, also over an instance built from an older. */
  _loadWaiting(id, raw) {
    const name = JSON.stringify(id);
    const live = this.adapters.has(id);
    try {
      const prev = this.adapters.get(id);
      const adapter = this._buildAdapter(id, raw, { reloading: true });
      if (prev) this.#removedAdapters.add(prev);
      this.adapters.set(id, adapter);
      (this.cfg.adapters ??= {})[id] = raw;
      this._failedReloadBlocks.delete(id);
      delete this.loadErrors[id];
      this._brokenKeys.delete(id);
      this._reloadBreaker(this.cfg, this.log); // the entry's own circuitBreaker
      this.breakers.keyChanged(id, { anyStatus: true, rebuilt: true });
      this.catalogue?.accountChanged(id);
      this.onSourceLoaded?.();
      this.log(`adapter ${name} loaded: its key can be read now`);
    } catch (e) {
      const why = reloadBuildError(id, e, Object.keys(raw));
      if (!live) this.loadErrors[id] = why;
      this.log(`adapter ${name} still does not load: ${why}`);
    }
  }

  /**
   * A newer key than `refused`, which the provider answered 401 to, or null. The file may have one
   * already; if not, the client that keeps it is run once for everyone who waits, and not again for
   * RENEW_GAP_MS. An instance that is no longer the source's gets none: its address may be the old one.
   */
  async _renewKey(adapter, raw, refused) {
    const newer = () => {
      this.refreshKeys();
      return this.adapters.get(adapter.id) === adapter && adapter._apiKey !== refused ? adapter._apiKey : null;
    };
    const there = newer();
    const renewer = renewerOf(raw);
    if (there || !renewer) return there;
    let run = this._renewals.get(renewer);
    if (!run || this.now() - run.at >= RENEW_GAP_MS) {
      run = { at: this.now(), done: runRenewer(renewer) };
      this._renewals.set(renewer, run);
      const ok = await run.done;
      this.log(`adapter ${JSON.stringify(adapter.id)}: its key was refused (401); ${renewer.argv.at(-1)} of its own client ${ok ? 'ran' : 'failed'}`);
    }
    await run.done;
    return newer();
  }

  _ensureBridge() {
    if (this.toolEngines.mcp) return;
    const bridged = [...this.adapters.values()].some((a) => a.kind === 'cli' && (a.toolMode === 'mcp' || a.toolMode === 'auto') && DRIVERS.some((d) => d.supports(a)));
    if (bridged) this.toolEngines.mcp = new McpBridge({ limits: this.cfg.limits?.bridge, log: this.log, adapters: () => [...this.adapters.values()] });
  }

  /** Replace routing entries, not the instances already held by active requests. */
  reloadRouting(disk, log = this.log) {
    if (!configObject(disk)) return false;
    const adaptersChanged = this._reloadAdapters(disk, log);
    this._reloadBreaker(disk, log);
    const aliases = disk.aliases ?? {};
    const aliasPolicy = disk.aliasPolicy ?? {};
    if (!configObject(aliases) || !configObject(aliasPolicy)) {
      log('aliases reload refused: aliases and aliasPolicy must be objects');
      return adaptersChanged;
    }
    if (isDeepStrictEqual(this.cfg.aliases ?? {}, aliases) && isDeepStrictEqual(this.cfg.aliasPolicy ?? {}, aliasPolicy)) {
      return adaptersChanged;
    }
    this.cfg.aliases = aliases;
    this.cfg.aliasPolicy = aliasPolicy;
    return true;
  }

  /** The top-level `circuitBreaker` and `notify`, and the adapters' overrides as _reloadAdapters left them. A bad value keeps the previous one. */
  _reloadBreaker(disk, log) {
    for (const [key, error] of [
      ['circuitBreaker', resolveBreakerConfig(disk.circuitBreaker).error],
      ['notify', resolveNotifyConfig(disk.notify).error],
    ]) {
      if (isDeepStrictEqual(this.cfg[key], disk[key])) continue;
      if (error) {
        log(`${key} reload refused, keeping the previous value: ${error}`);
        continue;
      }
      this.cfg[key] = disk[key];
      log(`${key} reloaded`);
    }
    const next = resolveBreakerConfig(this.cfg.circuitBreaker, this.cfg.adapters);
    if (!isDeepStrictEqual(next, this.breakers.config)) this.breakers.configure(next);
  }

  _reloadAdapters(disk, log) {
    const next = Object.hasOwn(disk, 'adapters') ? disk.adapters : {};
    if (!configObject(next)) {
      log('adapters reload refused: adapters must be an object');
      this._adaptersRefused = true;
      return false;
    }
    this._adaptersRefused = false;
    const previous = this.cfg.adapters ?? {};
    const effective = new Map(Object.entries(previous));
    let changed = false;
    for (const id of effective.keys()) {
      if (own(next, id) || typeof previous[id]?.complete === 'function') continue;
      const gone = this.adapters.get(id);
      if (gone) this.#removedAdapters.add(gone);
      effective.delete(id);
      this.adapters.delete(id);
      this._keyWatch.delete(id);
      this._waitingKeys.delete(id);
      this._brokenKeys.delete(id);
      delete this.loadErrors[id];
      this.breakers.reset(id);
      this.catalogue?.accountChanged(id);
      this.catalogue?.state?.delete(id);
      this.#legLatency.clearAdapter(id);
      log(`adapter ${JSON.stringify(id)} removed`);
      changed = true;
    }
    for (const id of this._failedReloadBlocks.keys()) {
      if (!own(next, id)) {
        this._failedReloadBlocks.delete(id);
        this._waitingKeys.delete(id);
        delete this.loadErrors[id];
      }
    }

    const updates = [];
    for (const [id, raw] of Object.entries(next)) {
      const prior = own(previous, id) ? previous[id] : undefined;
      if (typeof prior?.complete === 'function') continue;
      this._waitingKeys.delete(id); // whatever waited, this entry is the newest
      if (this.adapters.has(id) && isDeepStrictEqual(prior, raw)) {
        this._failedReloadBlocks.delete(id);
        continue;
      }
      const fields = configObject(raw) ? changedAdapterFields(prior, raw) : [];
      const name = JSON.stringify(id);
      const live = this.adapters.get(id);
      const cacheOnly = configObject(prior) && live instanceof HttpAdapter && fields.length === 1 && fields[0] === 'promptCache';
      let adapter;
      let error;
      let thrown = null;
      try {
        if (!configObject(raw)) error = 'adapter config must be an object';
        else if (cacheOnly) {
          live.promptCache = checkPromptCache(id, raw.promptCache);
          adapter = live;
          if (this._keyWatch.has(id)) this._keyWatch.get(id).raw = raw;
        } else if (resolveBreakerConfig(null, { [id]: raw }).error) error = 'invalid circuitBreaker';
        else adapter = this._buildAdapter(id, raw, { reloading: true });
      } catch (e) {
        thrown = e;
        error = reloadBuildError(id, e, [...fields, ...Object.keys(raw)]);
      }
      if (!adapter) {
        if (!live) {
          this.loadErrors[id] = error;
          this._noteBrokenKey(id, raw, thrown);
        }
        if (!this._failedReloadBlocks.has(id) || !isDeepStrictEqual(this._failedReloadBlocks.get(id), raw)) {
          log(`adapter ${name} reload refused${live ? ', keeping the previous instance' : ''}: ${error}`);
        }
        this._failedReloadBlocks.set(id, raw);
        continue;
      }
      this._failedReloadBlocks.delete(id);
      delete this.loadErrors[id];
      effective.set(id, raw);
      updates.push({ id, adapter, fields, cacheOnly, added: !own(previous, id) });
    }

    for (const { id, adapter, fields, added, cacheOnly } of updates) {
      const live = this.adapters.get(id);
      if (!cacheOnly) this.adapters.set(id, adapter);
      if (live && otherAccount(live, adapter)) {
        this.#removedAdapters.add(live);
        // Another key alone says nothing of an outage of the source; another address does.
        this.breakers.keyChanged(id, { rebuilt: true, anyStatus: live.baseUrl !== adapter.baseUrl || adapter.kind === 'cli' });
        this.catalogue?.accountChanged(id);
      } else if (!live && !cacheOnly && added) {
        this.breakers.reset(id);
        this.catalogue?.accountChanged(id);
        this.catalogue?.state?.delete(id);
        this.#legLatency.clearAdapter(id);
      }
      const unsafe = !cacheOnly && adapter.unsafeTools && !adapter.disabled ? '; unsafeTools enabled (direct requests only)' : '';
      const cache = adapter.promptCache && adapter.wire !== 'anthropic' ? '; promptCache requires the anthropic wire' : '';
      const change = cacheOnly ? 'updated' : added ? 'added' : 'rebuilt';
      log(`adapter ${JSON.stringify(id)} ${change}${fields.length ? `: ${fields.map((field) => JSON.stringify(field)).join(', ')}` : ''}${unsafe}${cache}`);
    }
    const catalogueChanged = this._attachFirstCatalogue(disk);
    if (!changed && !updates.length) return catalogueChanged;
    this.cfg.adapters = Object.fromEntries(effective);
    this._virtualCache.clear();
    this._ensureBridge();
    return true;
  }

  _attachFirstCatalogue(disk) {
    // Existing readers already follow file edits and must keep their rate counters.
    if (this.catalogue) return false;
    const catalogue = this._buildCatalogue(catalogueSettings(disk).path);
    if (!catalogue) return false;
    const sources = catalogue.catalogue.get();
    const httpAdapters = [...this.adapters.values()].filter((adapter) => adapter instanceof HttpAdapter);
    if (!httpAdapters.some((adapter) => sources.has(adapter.id))) return false;
    this.catalogue = catalogue;
    this.cfg.catalogue = disk.catalogue;
    for (const adapter of httpAdapters) adapter.limiter = catalogue;
    return true;
  }

  _warnExecMigrationOnce({ checkDisk = false } = {}) {
    if (this._warnedExecMigration) return;
    const warnings = execAccountMigrationWarnings(this.cfg, this.usage, { checkDisk });
    if (!warnings.length) return;
    this._warnedExecMigration = true;
    for (const w of warnings) this.log(w);
  }

  /** Stop what the gateway runs on its own: the MCP bridge's sessions (each CLI stopped) and its socket. */
  async close() {
    this.#stopping.abort();
    await this.toolEngines.mcp?.close?.();
    // A classifier call still reading its reply writes its usage row first (bounded by its timeout).
    await this.settleClassifierCalls();
    await this.catalogue?.dailyQuota?.flush();
  }

  /**
   * Run startup/health checks (workspace files + CLI version) across enabled CLI adapters.
   * Logs any warnings not yet logged and returns all current warnings as `Array<string>`.
   */
  async checkAdapters({ log = null } = {}) {
    const logger = log ? (m) => log(redactSecrets(m)) : this.log;
    const warnings = [];
    for (const adapter of this.publicAdapters) {
      // `promptCache` on a wire that cannot carry `cache_control`: nothing is cached, say so.
      if (adapter.promptCache && adapter.wire && adapter.wire !== 'anthropic') {
        const line = `adapter "${adapter.id}": promptCache is on but its wire is ${adapter.wire}; only the anthropic wire carries cache_control, so nothing is cached (set wire "anthropic")`;
        warnings.push(line);
        if (!adapter._cacheWireWarned) {
          adapter._cacheWireWarned = true;
          logger(line);
        }
      }
      if (adapter.kind !== 'cli' || typeof adapter.probe !== 'function') continue;
      let res;
      try {
        res = await adapter.probe();
      } catch (e) {
        // A check that cannot run (a secret in its `env` that is not there now) is said; it stops neither the others nor the start.
        res = { versionWarning: `could not be checked: ${e.message}`, workspaceWarning: adapter.checkWorkspaceFiles?.().warning };
      }
      if (res.workspaceWarning) {
        const line = `adapter "${adapter.id}": ${res.workspaceWarning}`;
        warnings.push(line);
        if (!adapter._workspaceWarned) {
          adapter._workspaceWarned = true;
          logger(line);
        }
      }
      if (res.versionWarning) {
        const line = `adapter "${adapter.id}": ${res.versionWarning}`;
        warnings.push(line);
        if (!adapter._versionWarned) {
          adapter._versionWarned = true;
          logger(line);
        }
      }
    }
    return warnings;
  }

  /**
   * Throw when `adapter` (or its credential account) has a `limits.spend` cap and either it has
   * reached that cap (429 rate_limit_error) or the model it would send has no price, so its row
   * could never count toward the cap (400 invalid_request_error).
   */
  checkSpend(adapter, upstreamModel = '', scope = null, { sent = false } = {}) {
    // Every request that reaches a provider reserves or checks its spend right before it is sent, so
    // a source closed since its route was resolved is stopped here too.
    const closed = this.closedError(adapter);
    if (closed) throw closed;
    const err = this._spendError(adapter, upstreamModel, scope, sent);
    if (err) throw err;
  }

  /** The 403 the shutoff file (src/closed-sources.js) refuses `adapter` with now, or null. */
  closedError(adapter) {
    if (!adapter) return null;
    const why = this.closedSources.why(adapter.id, () => canSpend(this.cfg, adapter));
    return why ? closedSourceError('adapter', adapter.id, why) : null;
  }

  /**
   * The 424 a stopped `adapter` is refused with now (src/circuit-breaker.js), or null, for the ways to
   * a source that do not walk a route and whose failures are not counted: count_tokens, a batch, a live
   * session, a classifier call. They are no probe, so they are held back only while the pause runs or
   * a probe is out.
   */
  stoppedError(adapter) {
    if (!adapter || !this.breakers.active) return null;
    const v = this.breakers.peek(adapter.id);
    if (!v.stopped || !v.blocked) return null;
    const err = stoppedSourceError(adapter.id, v, this.now());
    err.leg = legMetaOf(adapter);
    return err;
  }

  /**
   * The same for one that can be the probe (embeddings): throws, or returns how the request reports its
   * end. Only a probe's end is noted: these requests are not counted while the source is not stopped.
   * One that carries the caller's own credential for the provider (`callersKey`) is no probe: how it
   * ends says nothing of the source's.
   */
  probeStopped(adapter, { callersKey = false } = {}) {
    const refused = this.stoppedError(adapter);
    if (refused) throw refused;
    if (callersKey || !this.breakers.active || !this.breakers.peek(adapter.id).stopped) return () => {};
    const { ticket } = this.breakers.check(adapter.id);
    return (err, outcome = err) => {
      if (err) this._breakerNote({ tickets: new Map([[adapter.id, ticket]]) }, adapter, err, null);
      else if (sameCredentials(adapter, outcome)) this.breakers.recordSuccess(adapter.id, ticket);
      else this.breakers.release(adapter.id, ticket);
    };
  }

  /** closedError for an alias or a virtual model listed by its own name; its legs are judged one by one. */
  closedRouteError(name) {
    const why = this.closedSources.why(name);
    return why ? closedSourceError(this.isVirtualModel(name) ? 'virtual model' : 'alias', name, why) : null;
  }

  /**
   * What the shutoff file closes now: `{ problem, adapters, routes }`, or null when it closes nothing.
   * For a key with a `scope`, only the names it may use, and never what is wrong with the file.
   */
  closedNow(scope = null) {
    const read = this.closedSources.read();
    const problem = scope ? null : read.problem;
    const adapters = [...this.adapters.values()].filter((a) => this.adapterVisible(a.id, scope) && this.closedError(a)).map((a) => a.id);
    const routes = [...new Set([...Object.keys(this.cfg?.aliases || {}), ...Object.keys(this.cfg?.virtualModels || {})])]
      .filter((n) => (this.isVirtualModel(n) ? virtualDecision : aliasDecision)(scope, n).ok && this.closedSources.why(n));
    return problem || adapters.length || routes.length ? { problem, adapters, routes } : null;
  }

  _spendError(adapter, upstreamModel = '', scope = null, sent = false) {
    if (!adapter) return null;
    if (this.cfg?.limits?.spend && this.usage) this._warnExecMigrationOnce({ checkDisk: false });
    const sentModel = sent ? upstreamModel : (typeof adapter.upstreamModel === 'function' ? adapter.upstreamModel(upstreamModel) : upstreamModel);
    const refusal = spendRefusal(this.cfg, this.usage, adapter, sentModel, { lookupModel: upstreamModel, scope });
    if (!refusal) return null;
    const err = new LlmError(refusal.message, {
      status: refusal.status,
      type: refusal.type,
      provider: refusal.provider,
      ...(refusal.retriable === false ? { retriable: false } : {}),
    });
    if (refusal.retryAfter != null) err.retryAfter = refusal.retryAfter;
    if (refusal.kind === 'cap') {
      this._noteSpendCap(refusal.capped);
      err.spendCap = refusal.capped;
    } else {
      err.spendUnpriced = refusal.unpriced;
    }
    err.leg = legMetaOf(adapter, upstreamModel);
    return err;
  }

  reserveSpend(adapter, upstreamModel = '', scope = null, { inputTokens = 1, outputTokens = 256 } = {}) {
    this.checkSpend(adapter, upstreamModel, scope);
    const spendCfg = this.cfg?.limits?.spend;
    if (!spendCfg || !this.usage || !adapter || typeof this.usage.reserveSpend !== 'function') return () => {};
    const sent = typeof adapter.upstreamModel === 'function' ? adapter.upstreamModel(upstreamModel) : upstreamModel;
    return this.usage.reserveSpend(spendCfg, adapter, {
      adaptersCfg: this.cfg?.adapters,
      model: upstreamModel,
      upstreamModel: sent,
      inputTokens,
      outputTokens,
    });
  }

  /**
   * Realistic token estimate for in-flight spend reservation:
   * - inputTokens: prompt characters / 4 (across messages, tool messages, tool definitions, or input)
   * - outputTokens: requested max output tokens, or the adapter's max output tokens when absent
   */
  estimateTokens(adapter, model = '', args = {}, tools = null) {
    const msgChars = Math.max(countPromptChars(args?.messages), countPromptChars(tools?.messages));
    const toolChars = countPromptChars(tools?.spec?.tools);
    const inputChars = countPromptChars(args?.input);
    const totalChars = msgChars + toolChars + inputChars;
    const inputTokens = Math.max(1, Math.ceil(totalChars / 4));

    if (args?.maxTokens === 0) {
      return { inputTokens, outputTokens: 0 };
    }
    const reqMax = Number(args?.maxTokens ?? args?.maxCompletionTokens ?? args?.maxOutputTokens);
    if (Number.isFinite(reqMax) && reqMax > 0) {
      return { inputTokens, outputTokens: reqMax };
    }
    const upModel = typeof adapter?.upstreamModel === 'function' ? adapter.upstreamModel(model) : model;
    const mp = typeof adapter?._paramsFor === 'function'
      ? adapter._paramsFor(upModel)
      : (adapter?.modelParams?.[upModel] || adapter?.modelParams?.[model] || null);
    const rawAdapterCfg = adapter?.id ? this.cfg?.adapters?.[adapter.id] : null;
    const adapterMax = Number(
      mp?.max_tokens ??
      mp?.max_completion_tokens ??
      mp?.max_output_tokens ??
      mp?.maxTokens ??
      mp?.maxOutputTokens ??
      adapter?.maxOutputTokens ??
      adapter?.maxTokens ??
      adapter?.max_tokens ??
      rawAdapterCfg?.maxOutputTokens ??
      rawAdapterCfg?.maxTokens ??
      rawAdapterCfg?.max_tokens,
    );
    const outputTokens = Number.isFinite(adapterMax) && adapterMax > 0 ? adapterMax : 4096;
    return { inputTokens, outputTokens };
  }

  /**
   * One error line in the gateway's log when a spend cap starts refusing — with the spend, whoever
   * asked — and again when what it says changes (another month, the window closed, another cap),
   * never one per refused request.
   */
  _noteSpendCap(capped) {
    const state = [capped.window ? `${capped.windowStatus}|${capped.window.since}|${capped.window.until}` : capped.error ? `unreadable|${capped.month}` : `spent|${capped.month}`, capped.cap].join('|');
    const who = `${capped.kind}:${capped.target}`;
    if (!this._spendCapSaid) this._spendCapSaid = new Map();
    if (this._spendCapSaid.get(who) === state) return;
    this._spendCapSaid.set(who, state);
    this.log(`! spend cap hit — ${spendCapMessage(capped, null)}; a route passes it by (limits.spend.${capped.target})`);
  }

  isVirtualModel(requested) {
    if (!requested || typeof requested !== 'string') return false;
    return this.virtualModels?.has?.(requested) || own(this.cfg?.virtualModels, requested);
  }

  getVirtualSpec(requested) {
    if (!this.isVirtualModel(requested)) return null;
    if (this.virtualModels?.has?.(requested)) return this.virtualModels.get(requested);
    const raw = own(this.cfg?.virtualModels, requested) ? this.cfg.virtualModels[requested] : null;
    if (!raw) return null;
    const spec = checkVirtualModel(requested, raw, {
      cfg: this.cfg,
      adapters: this.adapters,
      loadErrors: new Map(Object.entries(this.loadErrors)),
      requireAdapter: true,
    });
    this.virtualModels.set(requested, spec);
    return spec;
  }

  /**
   * Check whether `scope` permits reaching concrete target `adapterId/model` during virtual model routing.
   */
  checkVirtualTarget(adapterId, model, scope) {
    if (!scope) return { ok: true };
    if (scope.error || scope.invalid) {
      return { ok: false, reason: `the scope of this key is invalid in the config (${scope.error || 'invalid scope'})` };
    }
    const direct = this.checkTarget(adapterId, model, scope);
    if (direct.ok) return direct;
    // When a key's allow-list names only virtual models (e.g. `allow: ["auto/*"]`) AND also
    // defines `deny` or `maxCostBasis` to block specific concrete targets (e.g. `{ allow: ["auto/*"], deny: ["claude-api"] }`),
    // enforce the concrete target against `deny` and `maxCostBasis`.
    if (
      Array.isArray(scope.allow) &&
      scope.allow.length > 0 &&
      ((Array.isArray(scope.deny) && scope.deny.length > 0) || scope.maxCostBasis)
    ) {
      const vmNames = [
        ...Object.keys(this.cfg?.virtualModels || {}),
        ...(this.virtualModels ? this.virtualModels.keys() : []),
      ];
      const allVirtualOnly =
        vmNames.length > 0 &&
        scope.allow.every((p) => {
          if (!p || p.kind === 'invalid' || p.kind === 'alias') return false;
          const raw = p.text || (p.model ? `${p.adapter}/${p.model}` : p.id || '');
          return vmNames.some((vm) => globCanStartWith(raw, vm.split('/')[0] + '/') || raw === vm);
        });
      if (allVirtualOnly) {
        return this.checkTarget(adapterId, model, { ...scope, allow: null });
      }
    }
    return direct;
  }

  /**
   * Audit metadata for `requested` when a request fails before any leg starts.
   */
  resolveLegMeta(requested) {
    if (!requested || typeof requested !== 'string') return null;
    if (this.isVirtualModel(requested)) {
      return { adapter: 'virtual', kind: 'virtual', account: null, model: requested };
    }
    const aliases = this.cfg?.aliases || {};
    let target = requested;
    if (own(aliases, requested)) {
      const legs = aliasLegs(this.cfg, requested);
      if (legs.length) target = String(legs[0] || '');
    }
    const slash = target.indexOf('/');
    const adapterId = slash < 0 ? target : target.slice(0, slash);
    const modelName = slash < 0 ? '' : target.slice(slash + 1);
    const adapter = this.adapters.get(adapterId);
    if (adapter) return legMetaOf(adapter, modelName || adapter.defaultModel || '');
    if (own(this.cfg?.adapters, adapterId)) {
      const raw = this.cfg.adapters[adapterId];
      if (raw && typeof raw === 'object') {
        const k = kindOf(raw);
        return {
          adapter: adapterId,
          kind: k,
          ...(k === 'http' && raw.baseUrl ? { host: hostOf(raw.baseUrl) } : {}),
          ...(k === 'cli' && raw.parser ? { parser: raw.parser } : {}),
          ...(raw.costBasis ? { costBasis: raw.costBasis } : {}),
          account: credentialAccount(raw),
          model: modelName || raw.defaultModel || '',
        };
      }
    }
    return null;
  }

  /**
   * Alias ids whose legs can never work, read straight off the config.
   *
   * A dead leg is invisible in the two ways that matter. If it names an adapter we do not
   * have, `resolve()` skips it and the route answers from a different provider than the one
   * you meant to be paying for. If it names a model that adapter never heard of, the
   * upstream rejects it after a round trip and failover retries the next leg before anything
   * reaches the client — so all you see is latency. Neither is loud until it is the whole
   * chain and the client gets a 502. Checking the config before any traffic is what makes a
   * typo a one-line warning in `keysmith doctor` instead of a mystery in production.
   *
   * Computed on access rather than cached in the constructor: adapters are added to the map
   * after construction (a CLI whose binary appeared late, a test wiring stubs directly), and
   * a snapshot taken that early would report legs as broken forever. It walks a handful of
   * strings, so recomputing is cheaper than invalidating correctly.
   *
   * A leg naming a model in a *dynamic* catalogue (a CLI with no declared `models`, a
   * provider whose `/models` has not been read yet) can only be checked once that list is
   * known, so it is checked against the adapter's cache when there is one and left alone
   * when there is not — the alternative is spawning every adapter on the way to a listening
   * socket. `keysmith doctor --probe-models` covers what no listing can tell you: an id a
   * catalogue advertises but the upstream refuses to actually run.
   *
   * @returns {Record<string, string[]>} alias id -> one line per unusable leg
   */
  get aliasIssues() {
    return this.aliasIssuesFor(null);
  }

  /**
   * `aliasIssues` as one key sees them: an alias it may not name is left out, and so is a leg
   * outside its scope — that leg is never part of this key's route, broken or not.
   */
  aliasIssuesFor(scope = null) {
    const out = {};
    for (const alias of Object.keys(this.cfg.aliases || {})) {
      if (scope && !aliasDecision(scope, alias).ok) continue;
      const targets = aliasLegs(this.cfg, alias);
      const allowExplicit = aliasAllowsExplicitOnly(this.cfg, alias);
      const localOnly = isLocalOnlyAlias(this.cfg, alias);
      const problems = [];
      if (this.closedRouteError(alias)) problems.push('is closed by the shutoff file');
      if (!Array.isArray(targets) || targets.length === 0) {
        problems.push('has no targets, so requesting it can only fail');
      } else {
        for (const leg of targets) {
          if (typeof leg !== 'string' || !leg) {
            problems.push(`has an empty leg (${JSON.stringify(leg)})`);
            continue;
          }
          const slash = leg.indexOf('/');
          const adapterId = slash < 0 ? leg : leg.slice(0, slash);
          const model = slash < 0 ? '' : leg.slice(slash + 1);
          if (scope && !this.checkTarget(adapterId, model, scope).ok) continue;
          const adapter = this.adapters.get(adapterId);
          if (!adapter && slash < 0 && own(this.cfg.aliases, leg)) {
            problems.push(`${leg}: aliases cannot nest — name the adapter/model directly`);
            continue;
          }
          if (!adapter) {
            const why = this.loadError(adapterId);
            problems.push(`${leg}: ${why ? `adapter "${adapterId}" is configured but did not load (${why})` : `no adapter named "${adapterId}"`} — that leg 404s on every request`);
            continue;
          }
          if (adapter.disabled) {
            problems.push(`${leg}: adapter "${adapterId}" is disabled`);
            continue;
          }
          const closed = this.closedError(adapter);
          if (closed) {
            problems.push(`${leg}: ${closed.message}`);
            continue;
          }
          if (adapter.kind === 'decision') {
            problems.push(`${leg}: ${decisionChatReason(adapterId)} — decision adapters cannot be alias legs`);
            continue;
          }
          if (adapter.unsafeTools || (adapter.explicitOnly && !allowExplicit)) {
            problems.push(`${leg}: ${keptOutOfAliases(adapterId, adapter)} — keysmith skips this leg`);
            continue;
          }
          if (localOnly) {
            const chk = checkLocalOnlyLeg(this.cfg, leg, { adapters: this.adapters });
            if (!chk.ok) {
              problems.push(`${leg}: ${chk.reason} — local-only alias skips this leg`);
              continue;
            }
          }
          if (adapter.modelsOnly) {
            const declared = adapter._declared ?? adapter.declaredModels ?? null;
            const allowed = Array.isArray(declared)
              ? declared.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean)
              : declared && typeof declared === 'object'
                ? Object.keys(declared)
                : [];
            if (!model || !allowed.includes(model)) {
              problems.push(`${leg}: "${model || '(default)'}" is not in ${adapterId}'s declared models (modelsOnly) — keysmith refuses unlisted models on this adapter`);
            }
          } else {
            const known = knownModels(adapter);
            if (model && known && !known.ids.includes(model)) {
              problems.push(`${leg}: "${model}" is not among ${adapterId}'s ${known.from} — it will be sent upstream and rejected`);
            }
          }
          if (allowExplicit && adapter.costBasis !== 'subscription') {
            const rate = model ? matchPrice(this.cfg?.pricing, adapterId, model) : null;
            const rawAdapter = own(this.cfg?.adapters, adapterId) ? this.cfg.adapters[adapterId] : null;
            const rawModelObj = Array.isArray(rawAdapter?.models)
              ? rawAdapter.models.find((m) => m && typeof m === 'object' && m.id === model)
              : rawAdapter?.models && typeof rawAdapter.models === 'object' && model && own(rawAdapter.models, model)
                ? rawAdapter.models[model]
                : null;
            const isPaid = Boolean(
              (rate && ((Number(rate.input) || 0) > 0 || (Number(rate.output) || 0) > 0)) ||
              rawModelObj?.free === false ||
              (rawModelObj?.pricing && (Number(rawModelObj.pricing.input) > 0 || Number(rawModelObj.pricing.output) > 0)) ||
              Number(rawModelObj?.input) > 0 ||
              Number(rawModelObj?.output) > 0 ||
              this.catalogue?.info?.(adapterId, model)?.free === false ||
              rawAdapter?.costBasis === 'paid',
            );
            if (isPaid) {
              problems.push(`${leg}: priced/paid model on explicit chain "${alias}" — verify this leg is free-tier before exposing it`);
            }
          }
        }
      }
      if (problems.length) out[alias] = problems;
    }
    return out;
  }

  filterDataPolicy(legs, dataPolicies) {
    if (!legs.length || !dataPolicies?.length) return legs;
    const eligible = legs.filter(({ adapter }) => dataPolicyAllows(this.cfg, adapter.id, dataPolicies));
    if (!eligible.length) throw dataPolicyRefusal();
    return eligible;
  }

  /** The label a request gets without asking the classifier; `why` says why it was not asked. */
  _policyVirtualChoice(vspec, gate, messages, promptText, hasTools, why = 'data_policy') {
    if (gate.congested) {
      return {
        label: vspec.tierLegs.congested ? 'congested' : 'medium',
        reason: `congested (${gate.detail})`,
      };
    }
    const rule = matchVirtualRule(vspec, { promptText, hasTools, hasMedia: messagesCarryMedia(messages) });
    return { label: rule?.label || 'medium', reason: rule ? `rule:${rule.rule}` : `${why} (defaulted to medium)` };
  }

  /** Resolve a route without calling its virtual classifier. */
  resolveLocalRoute(requested, { scope, dataPolicies = null, messages, hasTools }) {
    if (!this.isVirtualModel(requested)) return this.resolve(requested, { scope, dataPolicies });
    const vspec = this.getVirtualSpec(requested);
    const gate = evaluateLoadGate(vspec.loadGate, this.loadProbe);
    const { label } = this._policyVirtualChoice(vspec, gate, messages, extractClassifierPrompt(messages), hasTools);
    return this.resolve(requested, { scope, dataPolicies, label: gate.congested ? 'medium' : label, congested: gate.congested });
  }

  /** Why adapter `id` did not load, or undefined — an own entry only, so `constructor` is no adapter. */
  loadError(id) {
    return own(this.loadErrors, id) ? this.loadErrors[id] : undefined;
  }

  /** Remember whether `id` did not load over a key of its own (`sourceBroken`, prepareAdapter). A decision runtime has no breaker. */
  _noteBrokenKey(id, raw, e) {
    this._brokenKeys[e?.sourceBroken && kindOf(raw) !== 'decision' ? 'add' : 'delete'](id);
  }

  /**
   * One request asked for these adapters (`unloaded`, on what resolve() returned or threw), which did not
   * load because their key could not be read. No leg is walked for them, so the failure is counted here.
   */
  noteUnloaded(ids) {
    if (!this.breakers.active) return;
    for (const id of ids || []) this.breakers.recordFailure(id, { status: 503, ticket: this.breakers.check(id).ticket });
  }

  _signatureStore(cfg) {
    const url = String(cfg.baseUrl || '')
      .replace(/\/+$/, '')
      .replace(/\/chat\/completions$/, '');
    const limits = limitsFrom(cfg.thoughtSignatures);
    let store = this.signatureStores.get(url);
    if (store) store.widen(limits);
    else this.signatureStores.set(url, (store = new ThoughtSignatures(limits)));
    return store;
  }

  get publicAdapters() {
    return [...this.adapters.values()].filter((a) => !a.disabled && !this.closedError(a));
  }

  get decisionAdapters() {
    return this.publicAdapters.filter((a) => a.kind === 'decision');
  }

  /**
   * May a key with `scope` reach `adapterId` for `model` (as requested; '' for "the adapter's
   * own model")? `{ ok }`, or `{ ok: false, reason }` naming the adapter — never the key.
   * Unscoped (`scope` null) is always ok: a key with no scope reaches what it always did.
   */
  checkTarget(adapterId, model, scope) {
    if (!scope) return { ok: true };
    const adapter = this.adapters.get(adapterId) ?? (own(this.cfg.adapters, adapterId) ? this.cfg.adapters[adapterId] : null);
    return requestDecision(scope, adapterId, adapter, model);
  }

  /** May a key with `scope` name `requested` at all — an alias/virtual model it may use, or a target it may reach? */
  mayName(requested, scope) {
    if (!scope) return true;
    if (typeof requested !== 'string' || !requested) return false;
    if (this.isVirtualModel(requested)) {
      if (!virtualDecision(scope, requested).ok) return false;
      const vspec = this.getVirtualSpec(requested);
      if (!vspec) return false;
      return Object.values(vspec.tierLegs || {}).some((legs) =>
        Array.isArray(legs) && legs.some((leg) => this.checkVirtualTarget(leg.adapterId, leg.model, scope).ok),
      );
    }
    if (own(this.cfg.aliases, requested)) {
      // An alias it may name, with a leg it may run: what /v1/models lists for it.
      const legs = aliasLegs(this.cfg, requested);
      return aliasDecision(scope, requested).ok && legs.some((leg) => typeof leg === 'string' && leg && this.checkTarget(adapterOf(leg), modelOf(leg), scope).ok);
    }
    return this.checkTarget(adapterOf(requested), modelOf(requested), scope).ok;
  }

  /** Can a key with `scope` reach any part of adapter `id`? (Listings: models, routes, the status page.) */
  adapterVisible(id, scope) {
    return !scope || adapterReach(scope, id) !== 'none';
  }

  /**
   * The aliases one key may name, each with only the legs it may run: `cfg.aliases` itself
   * for an unscoped key.
   */
  aliasesFor(scope = null) {
    const aliases = this.cfg.aliases || {};
    const out = {};
    for (const alias of Object.keys(aliases)) {
      if (scope && !aliasDecision(scope, alias).ok) continue;
      const legs = aliasLegs(this.cfg, alias);
      if (!scope) {
        out[alias] = legs;
        continue;
      }
      const usable = legs.filter((leg) => typeof leg === 'string' && leg && this.checkTarget(adapterOf(leg), modelOf(leg), scope).ok);
      if (usable.length) out[alias] = usable;
    }
    return out;
  }

  /**
   * The virtual models one key may name, each with only the tier candidates it may reach.
   */
  virtualModelsFor(scope = null) {
    const out = {};
    const names = new Set([
      ...(this.virtualModels ? this.virtualModels.keys() : []),
      ...Object.keys(this.cfg?.virtualModels || {}),
    ]);
    for (const name of names) {
      if (scope && !virtualDecision(scope, name).ok) continue;
      const vspec = this.getVirtualSpec(name);
      if (!vspec) continue;
      if (!scope) {
        out[name] = {
          classifier: vspec.classifier,
          tiers: vspec.tiers,
          ...(vspec.loadGate ? { loadGate: vspec.loadGate } : {}),
          ...(vspec.stickySeconds != null ? { stickySeconds: vspec.stickySeconds } : {}),
          ...(vspec.note ? { note: vspec.note } : {}),
        };
        continue;
      }
      const scopedTiers = {};
      let anyUsable = false;
      for (const [tier, legs] of Object.entries(vspec.tierLegs || {})) {
        const usable = (legs || [])
          .filter((leg) => this.checkVirtualTarget(leg.adapterId, leg.model, scope).ok)
          .map((leg) => leg.target);
        if (usable.length) {
          scopedTiers[tier] = usable;
          anyUsable = true;
        }
      }
      if (anyUsable) {
        out[name] = {
          classifier: vspec.classifier,
          tiers: scopedTiers,
          ...(vspec.loadGate ? { loadGate: vspec.loadGate } : {}),
          ...(vspec.stickySeconds != null ? { stickySeconds: vspec.stickySeconds } : {}),
          ...(vspec.note ? { note: vspec.note } : {}),
        };
      }
    }
    return out;
  }

  get virtualModelIssues() {
    return this.virtualModelIssuesFor(null);
  }

  virtualModelIssuesFor(scope = null) {
    const out = {};
    const names = new Set([
      ...(this.virtualModels ? this.virtualModels.keys() : []),
      ...Object.keys(this.cfg?.virtualModels || {}),
    ]);
    for (const name of names) {
      if (scope && !virtualDecision(scope, name).ok) continue;
      const vspec = this.getVirtualSpec(name);
      if (!vspec) continue;
      const problems = [];
      if (this.closedRouteError(name)) problems.push('is closed by the shutoff file');
      const checkLeg = (label, leg) => {
        const adapter = this.adapters.get(leg.adapterId);
        if (!adapter) {
          const why = this.loadError(leg.adapterId);
          problems.push(
            `${label} (${leg.target}): ${why ? `adapter "${leg.adapterId}" is configured but did not load (${why})` : `no adapter named "${leg.adapterId}"`}`,
          );
          return;
        }
        if (adapter.disabled) {
          problems.push(`${label} (${leg.target}): adapter "${leg.adapterId}" is disabled`);
          return;
        }
        const closed = this.closedError(adapter);
        if (closed) {
          problems.push(`${label} (${leg.target}): ${closed.message}`);
          return;
        }
        if (adapter.kind === 'decision') {
          problems.push(`${label} (${leg.target}): ${decisionChatReason(leg.adapterId)}`);
          return;
        }
        const known = knownModels(adapter);
        if (leg.model && known && !known.ids.includes(leg.model)) {
          problems.push(`${label} (${leg.target}): "${leg.model}" is not among ${leg.adapterId}'s ${known.from}`);
        }
      };
      checkLeg('classifier', vspec.classifierLeg);
      for (const [tier, legs] of Object.entries(vspec.tierLegs || {})) {
        for (const leg of legs || []) {
          if (scope && !this.checkVirtualTarget(leg.adapterId, leg.model, scope).ok) continue;
          checkLeg(`tiers.${tier}`, leg);
        }
      }
      if (problems.length) out[name] = problems;
    }
    return out;
  }

  /**
   * The catalogue, or one key's share of it: with a `scope`, an adapter the key cannot reach is
   * not even asked for its list, a model outside the scope is left out, and an alias is listed
   * with the legs the key may run (and not at all when it may run none).
   *
   * @returns {Promise<{models: Array<object>, errors: Array<string>}>}
   */
  async listModels({ refresh = false, scope = null, dataPolicies = null } = {}) {
    const models = [];
    const errors = [];
    for (const [id, msg] of Object.entries(this.loadErrors)) if (this.adapterVisible(id, scope)) errors.push(`${id}: configured but did not load — ${msg}`);
    await Promise.all(
      this.publicAdapters.filter((a) => a.kind !== 'decision' && this.adapterVisible(a.id, scope) && dataPolicyAllows(this.cfg, a.id, dataPolicies)).map(async (a) => {
        if (refresh) a._modelCache = a._modelsFailed = null;
        if (a.kind === 'cli' && a._isOpencode && !a._versionProbed) {
          a._versionProbed = true;
          const ver = await a.checkVersion?.();
          if (ver?.warning && !a._versionWarned) {
            a._versionWarned = true;
            this.log(`adapter "${a.id}": ${ver.warning}`);
          }
        }
        const add = (list, more = {}) => {
          const entry = (id, m, extra = {}) => ({
            id: `${a.id}/${id}`,
            object: 'model',
            owned_by: `keysmith:${a.id}`,
            keysmith: {
              adapter: a.id,
              kind: a.kind,
              upstream: m.id,
              name: m.name || null,
              contextWindow: m.contextWindow || m.context_window || null,
              maxOutput: m.maxOutput || null,
              priority: a.priority,
              note: m.note || null,
              ...(a.takesEffort && effortsOf(m).length ? { efforts: effortsOf(m) } : {}),
              ...extra,
              ...more,
            },
          });
          for (const m of list) {
            if (!m?.id) continue;
            const baseOk = !scope || this.checkTarget(a.id, m.id, scope).ok;
            if (baseOk) models.push(entry(m.id, m));
            // A client that cannot send an effort (OpenBot) names one in the model id: one id per
            // level the catalogue lists for the model, on a CLI whose argv takes an effort. A scope
            // decides both the base model and the suffixed id as written.
            if (!a.takesEffort || !baseOk) continue;
            for (const { id, level } of suffixedIds(list, m)) {
              if (scope && !this.checkTarget(a.id, id, scope).ok) continue;
              models.push(entry(id, m, { effort: level, name: m.name ? `${m.name} (effort ${level})` : null }));
            }
          }
        };
        try {
          add(await a.models());
          if (a.outOfCredit) errors.push(`${a.id}: listed, but the provider answered its last model request with 402: it asks for credit or payment`);
        } catch (e) {
          const reason = redactSecrets(`${a.id}: ${e.message}`);
          errors.push(reason);
          // One failed reading takes no model away: the last list stays, each entry marked as old.
          const last = a.lastModels?.();
          if (last) add(last.list, { stale: { since: new Date(last.at).toISOString(), reason } });
        }
      }),
    );
    const issues = this.aliasIssuesFor(scope);
    for (const [alias, targets] of Object.entries(this.aliasesFor(scope))) {
      models.push({
        id: alias,
        object: 'model',
        owned_by: 'keysmith:alias',
        keysmith: {
          adapter: 'alias',
          kind: 'alias',
          routes: targets,
          priority: -1,
          ...(isLocalOnlyAlias(this.cfg, alias) ? { localOnly: true } : {}),
          ...(issues[alias] ? { warnings: issues[alias] } : {}),
        },
      });
    }
    // After the fetches above: `knownModels` can only check a dynamic catalogue once the
    // adapter has actually read one, so an alias leg pointing at a wrong evren/CLI model
    // becomes knowable right here — report it in the same call that learned it.
    for (const [alias, problems] of Object.entries(issues)) {
      for (const p of problems) errors.push(`alias "${alias}" ${p}`);
    }
    const vmIssues = this.virtualModelIssuesFor(scope);
    for (const [vmName, vspec] of Object.entries(this.virtualModelsFor(scope))) {
      models.push({
        id: vmName,
        object: 'model',
        owned_by: 'keysmith:virtual',
        keysmith: {
          adapter: 'virtual',
          kind: 'virtual',
          classifier: vspec.classifier,
          tiers: vspec.tiers,
          ...(vspec.loadGate ? { loadGate: vspec.loadGate } : {}),
          ...(vspec.stickySeconds != null ? { stickySeconds: vspec.stickySeconds } : {}),
          priority: -2,
          ...(vspec.note ? { note: vspec.note } : {}),
          ...(vmIssues[vmName] ? { warnings: vmIssues[vmName] } : {}),
        },
      });
    }
    for (const [vmName, problems] of Object.entries(vmIssues)) {
      for (const p of problems) errors.push(`virtual model "${vmName}" ${p}`);
    }
    models.sort((x, y) => x.id.localeCompare(y.id));
    return { models, errors };
  }

  /** Sessions live in memory only: restart the gateway and clients start fresh. */
  _remember(publicId, rec) {
    this.sessions.set(publicId, rec);
    while (this.sessions.size > 1000) this.sessions.delete(this.sessions.keys().next().value);
  }

  /**
   * Resolve a requested model id into the ordered candidate list to try.
   *
   * A bare model id that names no adapter is a straight error — you asked for a specific
   * thing and we do not have it. Inside an alias it is a dead leg: the chain exists to be
   * robust, so an unusable leg is skipped and reported rather than poisoning the route.
   * `aliasIssues` (doctor, /status, /v1/models, the routes endpoint) is where the skip
   * becomes loud, so skipping never hides a misconfiguration — it only keeps answering.
   *
   * `exclude` takes out legs (by `adapter/model` target) that already answered this request:
   * the tool relay's refusals, which a plain completion must not ask a second time.
   *
   * `scope` is the requesting key's (keys.js): a target outside it is a 403 that names the
   * adapter; inside an alias such a leg is skipped — never run — and the alias is a 403 only
   * when no leg is left. The legs skipped that way ride on the result as `skipped`.
   *
   * `unloaded`, on the result or on the error, names the adapters that did not load because their key
   * could not be read, for noteUnloaded: resolve() runs more than once for a request, and counts nothing.
   */
  resolve(requested, { exclude = null, scope = null, label = null, congested = null, dataPolicies = null } = {}) {
    if (!requested) throw new LlmError('missing "model"', { status: 400 });
    if (typeof requested !== 'string') throw new LlmError('"model" must be a string', { status: 400 });
    const unloaded = new Set();
    if (this.isVirtualModel(requested)) {
      if (scope) {
        const d = virtualDecision(scope, requested);
        if (!d.ok) throw scopeError(d.reason, null);
      }
      const closedRoute = this.closedRouteError(requested);
      if (closedRoute) throw closedRoute;
      const vspec = this.getVirtualSpec(requested);
      const candidates = buildVirtualCandidateList(vspec, {
        label: label || 'simple',
        congested: !!congested,
        adapters: this.adapters,
        cfgAdapters: this.cfg?.adapters,
      });
      let out = [];
      const skipped = [];
      const disabledLegs = [];
      let excluded = 0;
      let firstError = null;
      for (const cand of candidates) {
        const { adapterId, model: modelName, target, tier, local } = cand;
        if (scope) {
          const d = this.checkVirtualTarget(adapterId, modelName, scope);
          if (!d.ok) {
            skipped.push(target);
            this.log(`virtual model "${requested}" skipped ${target}: outside the requesting key's scope`);
            continue;
          }
        }
        const adapter = this.adapters.get(adapterId);
        const closed = this.closedError(adapter);
        let err = null;
        if (!adapter) {
          const why = this.loadError(adapterId);
          const live = [...this.adapters.values()].filter((a) => a.kind !== 'decision' && this.adapterVisible(a.id, scope)).map((a) => a.id);
          err = new LlmError(
            why
              ? `adapter "${adapterId}" is configured but did not load: ${why}`
              : `no adapter named "${adapterId}"${live.length ? ` — try one of: ${live.join(', ')}` : ''}`,
            { status: why ? 503 : 404, provider: why ? adapterId : null },
          );
          if (why && this._brokenKeys.has(adapterId)) {
            unloaded.add(adapterId);
            err = this.stoppedError({ id: adapterId }) || err;
          }
        } else if (adapter.disabled) {
          err = new LlmError(`adapter "${adapterId}" is disabled`, { status: 503, provider: adapterId });
        } else if (closed) {
          err = closed;
        } else if (adapter.kind === 'decision') {
          err = new LlmError(`virtual model "${requested}": ${decisionChatReason(adapterId)}`, { status: 400, type: 'invalid_request_error', provider: null });
        } else if (adapter.explicitOnly) {
          err = new LlmError(`virtual model "${requested}": ${keptOutOfAliases(adapterId, adapter)}`, { status: 403, provider: null });
        }
        if (err) {
          err.unloaded = unloaded;
          firstError ??= err;
          if (candidates.length > 1) {
            this.log(`virtual model "${requested}" skipped a dead leg: ${err.message}`);
            // The same reason text an alias gives in `route explain`; the usage row names it.
            if (adapter?.disabled) disabledLegs.push({ target, reason: `adapter "${adapterId}" is disabled` });
            else if (closed) disabledLegs.push({ target, reason: closed.message });
            continue;
          }
          throw err;
        }
        if (exclude?.has(target)) {
          excluded++;
          continue;
        }
        out.push({ adapter, model: modelName || adapter.defaultModel || '', target, tier, local });
      }
      if (!out.length) {
        if (skipped.length && !excluded) {
          throw scopeError(
            `virtual model "${requested}" has no candidate this key may use: ${skipped.join(', ')} ${skipped.length > 1 ? 'are' : 'is'} outside its scope`,
            adapterOf(skipped[0]),
          );
        }
        throw firstError || new LlmError(`every candidate of "${requested}" has already refused this request`, { status: 502 });
      }
      out = this.filterDataPolicy(out, dataPolicies);
      out.skipped = skipped;
      out.skippedLegs = disabledLegs;
      out.unloaded = unloaded;
      out.virtual = true;
      return out;
    }
    const aliases = this.cfg.aliases || {};
    // Own names only: a model called `constructor` or `toString` is not an alias, and an
    // alias that is not a list of legs is an alias with no legs.
    const isAlias = own(aliases, requested);
    if (isAlias && scope) {
      const d = aliasDecision(scope, requested);
      if (!d.ok) throw scopeError(d.reason, null);
    }
    const closedRoute = isAlias ? this.closedRouteError(requested) : null;
    if (closedRoute) throw closedRoute;
    const isLocalOnly = isAlias && isLocalOnlyAlias(this.cfg, requested);
    const chain = isAlias ? aliasLegs(this.cfg, requested) : [requested];
    if (isAlias && !chain.length) {
      if (isLocalOnly) throw localOnlyNoLegError(requested, 'alias has no legs');
      throw new LlmError(`alias "${requested}" has no legs`, { status: 503 });
    }
    let out = [];
    const skipped = [];
    const localOnlySkipped = [];
    let excluded = 0;
    let firstError = null;
    for (const entry of chain) {
      if (typeof entry !== 'string' || !entry) {
        // A hand-edited leg that is not `adapter/model` at all; aliasIssues names it.
        const emptyErr = new LlmError(`alias "${requested}" has an empty leg (${JSON.stringify(entry)})`, { status: 503 });
        firstError ??= emptyErr;
        if (isLocalOnly) localOnlySkipped.push({ target: String(entry ?? ''), reason: emptyErr.message });
        continue;
      }
      const slash = entry.indexOf('/');
      const adapterId = slash < 0 ? entry : entry.slice(0, slash);
      const modelName = slash < 0 ? '' : entry.slice(slash + 1);
      // The key's scope comes before anything about the adapter: a key that may not reach it
      // learns nothing about it — not whether it exists, loaded or is switched off.
      if (scope) {
        const d = this.checkTarget(adapterId, modelName, scope);
        if (!d.ok) {
          if (!isAlias) throw scopeError(d.reason, adapterId);
          skipped.push(entry);
          this.log(`alias "${requested}" skipped ${entry}: outside the requesting key's scope`);
          continue;
        }
      }
      if (isLocalOnly) {
        const chk = checkLocalOnlyLeg(this.cfg, entry, { adapters: this.adapters });
        if (!chk.ok) {
          localOnlySkipped.push({ target: entry, reason: chk.reason });
          this.log(`alias "${requested}" (localOnly) skipped ${entry}: ${chk.reason}`);
          continue;
        }
      }
      const adapter = this.adapters.get(adapterId);
      const closed = this.closedError(adapter);
      let err = null;
      if (!adapter) {
        if (!isAlias && slash < 0) {
          const owner = this.decisionAdapters.find((a) => a.ownsModel(entry));
          if (owner && this.adapterVisible(owner.id, scope)) {
            if (scope) {
              const d = this.checkTarget(owner.id, entry, scope);
              if (!d.ok) throw scopeError(d.reason, owner.id);
            }
            throw new LlmError(decisionChatReason(owner.id), { status: 400, type: 'invalid_request_error', provider: owner.id });
          }
        }
        const why = this.loadError(adapterId);
        const live = [...this.adapters.values()].filter((a) => a.kind !== 'decision' && this.adapterVisible(a.id, scope)).map((a) => a.id);
        err = new LlmError(why ? `adapter "${adapterId}" is configured but did not load: ${why}` : `no adapter named "${adapterId}"${live.length ? ` — try one of: ${live.join(', ')}` : ''}`, { status: why ? 503 : 404, provider: why ? adapterId : null });
        if (why && this._brokenKeys.has(adapterId)) {
          unloaded.add(adapterId);
          err = this.stoppedError({ id: adapterId }) || err;
        }
      } else if (adapter.disabled) {
        err = new LlmError(`adapter "${adapterId}" is disabled`, { status: 503, provider: adapterId });
      } else if (closed) {
        err = closed;
      } else if (adapter.kind === 'decision') {
        err = isAlias
          ? new LlmError(`alias "${requested}": ${decisionChatReason(adapterId)}`, { status: 400, type: 'invalid_request_error', provider: null })
          : new LlmError(decisionChatReason(adapterId), { status: 400, type: 'invalid_request_error', provider: adapterId });
      } else if (isAlias && adapter.unsafeTools) {
        err = new LlmError(`alias "${requested}": ${keptOutOfAliases(adapterId, adapter)}`, { status: 403, provider: null });
      } else if (isAlias && adapter.explicitOnly && !aliasAllowsExplicitOnly(this.cfg, requested)) {
        // An alias is a route the gateway picks legs from on its own; this adapter is only
        // ever run by a request that names it unless the alias opts in via aliasPolicy.
        err = new LlmError(`alias "${requested}": ${keptOutOfAliases(adapterId, adapter)}`, { status: 403, provider: null });
      }
      if (err) {
        err.unloaded = unloaded;
        firstError ??= err;
        if (isLocalOnly) {
          localOnlySkipped.push({ target: entry, reason: err.message });
          this.log(`alias "${requested}" (localOnly) skipped a dead leg: ${err.message}`);
          continue;
        }
        if (isAlias && chain.length > 1) {
          this.log(`alias "${requested}" skipped a dead leg: ${err.message}`);
          continue;
        }
        throw err;
      }
      if (exclude?.has(entry)) {
        excluded++;
        continue;
      }
      out.push({ adapter, model: modelName || adapter.defaultModel || '', target: entry });
    }
    if (!out.length) {
      if (skipped.length && !excluded) {
        throw scopeError(`alias "${requested}" has no leg this key may use: ${skipped.join(', ')} ${skipped.length > 1 ? 'are' : 'is'} outside its scope`, adapterOf(skipped[0]));
      }
      if (isLocalOnly) {
        const detail = localOnlySkipped.map((s) => `${s.target}: ${s.reason}`).join('; ') || firstError?.message || 'no local leg available';
        throw localOnlyNoLegError(requested, detail);
      }
      throw firstError || new LlmError(`every leg of "${requested}" has already refused this request`, { status: 502 });
    }
    // Declared order wins in an alias: you wrote the chain, you know which leg should
    // be tried first. `priority` only orders the flat model listing.
    out = this.filterDataPolicy(out, dataPolicies);
    out.skipped = skipped;
    out.unloaded = unloaded;
    if (isLocalOnly) {
      out.localOnly = true;
      out.localOnlySkipped = localOnlySkipped;
    }
    return out;
  }

  /**
   * Perform the virtual model routing decision for a single request (`loadGate` -> `classifier` -> tier candidates).
   */
  async routeVirtual(requested, { messages = [], prompt = '', session = null, exclude = null, scope = null, signal = null, hasTools = false, dataPolicies = null, offline = false } = {}) {
    if (!this.isVirtualModel(requested)) {
      throw new LlmError(`unknown virtual model "${requested}"`, { status: 404 });
    }
    if (scope) {
      const d = virtualDecision(scope, requested);
      if (!d.ok) throw scopeError(d.reason, null);
    }
    // Before the classifier is asked: a closed route spends nothing at all.
    const closedRoute = this.closedRouteError(requested);
    if (closedRoute) throw closedRoute;
    const vspec = this.getVirtualSpec(requested);
    const gate = evaluateLoadGate(vspec.loadGate, this.loadProbe);
    const promptText = extractClassifierPrompt(messages, prompt);

    let label = 'medium';
    let baseReason = 'classified';
    let clf = null;

    if (dataPolicies?.length) {
      // A classifier call could spend money and send the prompt before an empty chain is known.
      ({ label, reason: baseReason } = this._policyVirtualChoice(vspec, gate, messages, promptText, hasTools));
    } else if (offline) {
      // The panel's dry run: asking the classifier is a model call with its own usage row.
      ({ label, reason: baseReason } = this._policyVirtualChoice(vspec, gate, messages, promptText, hasTools, 'classifier not asked'));
    } else if (gate.congested) {
      label = vspec.tierLegs.congested ? 'congested' : 'medium';
      baseReason = `congested (${gate.detail})`;
    } else {
      const classifierAllowed = !scope || this.checkVirtualTarget(vspec.classifierLeg.adapterId, vspec.classifierLeg.model, scope).ok;
      const clfAdapter = classifierAllowed ? this.adapters.get(vspec.classifierLeg.adapterId) || null : null;
      // A classifier under the Kiro credit guard is asked only while its plan is under the
      // threshold, like any leg: held back, the request is labelled medium unasked. A paused
      // classifier is not asked at all, for the same reason a paused leg is passed by.
      let unavailable = clfAdapter ? (this.closedError(clfAdapter) || this.stoppedError(clfAdapter))?.message || null : null;
      if (!unavailable && clfAdapter && adapterPaused(clfAdapter)) {
        unavailable = `classifier adapter "${clfAdapter.id}" is paused by its own pauseFile until its sign-in is renewed`;
      }
      if (!unavailable && clfAdapter?.creditGuard && this.creditGuard) {
        try {
          const v = await this.creditGuard.check(clfAdapter);
          if (!v.ok) unavailable = `classifier adapter "${clfAdapter.id}" is held back by the kiro credit guard — ${v.detail}`;
        } catch {}
      }
      // Nor is one whose account group is closed: the legs of that group are passed by too.
      if (!unavailable && clfAdapter && this.catalogue?.groupClosedUntil(clfAdapter.id)) {
        unavailable = `classifier adapter "${clfAdapter.id}" is closed after an account refusal`;
      }
      // The fast path: a rule labels an obvious prompt without asking the classifier.
      const rule = matchVirtualRule(vspec, { promptText, hasTools, hasMedia: messagesCarryMedia(messages) });
      clf = await classifyPrompt({
        vspec,
        adapter: clfAdapter,
        promptText,
        session,
        cache: this._virtualCache,
        now: this.now,
        signal,
        unavailable,
        rule,
        meter: clfAdapter ? this._classifierMeter(vspec, clfAdapter, scope) : null,
      });
      this._trackClassifierCall(clf.settled);
      label = clf.label;
      baseReason =
        clf.reason === 'rule'
          ? `rule:${clf.rule}`
          : !classifierAllowed
          ? 'classifier_scope_denied (defaulted to medium)'
          : clf.reason === 'classified' || clf.reason === 'sticky' || clf.reason === 'cached'
          ? clf.reason
          : `${clf.reason} (defaulted to medium)`;
    }

    const chain = this.resolve(requested, {
      exclude,
      scope,
      dataPolicies,
      label: gate.congested ? 'medium' : label,
      congested: gate.congested,
    });

    return {
      vspec,
      chain,
      gate,
      label,
      tier: chain[0]?.tier || label,
      baseReason,
      clf,
      skipped: chain.skipped || [],
      skippedLegs: chain.skippedLegs || [],
      promptText,
    };
  }

  /**
   * A classifier call metered like a leg (src/virtual-models.js classifyPrompt): its estimated spend
   * is held against the classifier adapter's spend cap before it is asked (a refusal labels the
   * request medium unasked), and once the call ends it writes its own usage row, `purpose:
   * "classifier"`, whose cost counts toward that cap like any other metered row.
   */
  _classifierMeter(vspec, adapter, scope) {
    const leg = vspec.classifierLeg;
    return {
      reserve: (est) => this.reserveSpend(adapter, leg.model, scope, est),
      record: (r) => {
        const upstream = typeof adapter.upstreamModel === 'function' ? adapter.upstreamModel(leg.model) : leg.model;
        // Like any other row, one of a call that was refused here says nothing of a usage.
        const usage = r.notAsked ? undefined : usageOf(r.usage) ?? (r.status === 'limited' ? null : unknownUsage('the classifier reported no token counts'));
        const row = {
          ts: new Date(this.now()).toISOString(),
          purpose: 'classifier',
          virtual: vspec.name,
          model: vspec.classifier,
          adapter: adapter.id,
          resolvedModel: leg.model,
          kind: adapter.kind,
          ...(adapter.host ? { host: adapter.host } : {}),
          ...(adapter.account ? { account: adapter.account } : {}),
          status: r.status,
          reason: r.reason,
          ...(r.label ? { label: r.label } : {}),
          ...(r.requests === undefined ? {} : { requests: r.requests }),
          classifyMs: r.classifyMs,
          ms: r.ms,
          usage,
          ...(r.error ? { error: String(r.error).slice(0, 300) } : {}),
          _leg: { adapter: adapter.id, upstreamModel: upstream, costBasis: adapter.costBasis || null },
        };
        // A classifier call counts toward its source's catalogue limits by the same rule as any
        // other row (noteSourceTokens): a call refused before it answered, or whose credentials
        // are no longer in use, counts nothing.
        const counts = !r.notAsked && r.status !== 'limited' && (row.status === 'ok' || (usage && !usage.reason));
        if (counts && sameCredentials(adapter, r)) {
          noteSourceTokens(this.catalogue, { ...row, ...rowFields({ own: { usage } }) });
        }
        // A classifier refused for its account closes the group through the same function the
        // legs use, so the request walks past the closed accounts as medium.
        if (r.refusal) this._noteAccountRefusal(adapter, carryCredentials({ accountRefusal: true, ...r.refusal }, r.refusal));
        this.usage?.record(row);
      },
    };
  }

  /** A classifier call's row is written after its label is returned: kept here until it is. */
  _trackClassifierCall(settled) {
    if (!settled || typeof settled.then !== 'function') return;
    if (!this._classifierCalls) this._classifierCalls = new Set();
    this._classifierCalls.add(settled);
    settled.then(() => this._classifierCalls.delete(settled));
  }

  /** Resolves once every classifier call asked so far has written its usage row. */
  async settleClassifierCalls() {
    while (this._classifierCalls?.size) await Promise.all([...this._classifierCalls]);
  }

  /**
   * Dry-run a virtual model or alias routing decision (`keysmith route explain <vm|alias> "<prompt>"`)
   * without calling the target adapter/model. `offline` leaves a virtual model's classifier unasked too.
   */
  async explainRoute(requested, prompt = '', { messages = null, scope = null, session = null, signal = null, hasTools = false, orderMs = null, offline = false } = {}) {
    const t0 = Date.now();
    const msgs = Array.isArray(messages) && messages.length ? messages : [{ role: 'user', content: String(prompt || '') }];
    if (!this.isVirtualModel(requested) && own(this.cfg?.aliases, requested)) {
      if (scope) {
        const d = aliasDecision(scope, requested);
        if (!d.ok) throw scopeError(d.reason, null);
      }
      const closedRoute = this.closedRouteError(requested);
      if (closedRoute) throw closedRoute;
      const localOnly = isLocalOnlyAlias(this.cfg, requested);
      const allowExplicit = aliasAllowsExplicitOnly(this.cfg, requested);
      const targets = aliasLegs(this.cfg, requested);
      const rawChain = [];
      const skippedLegs = [];
      const scopeSkipped = [];
      for (const entry of targets) {
        if (typeof entry !== 'string' || !entry) {
          skippedLegs.push({ target: String(entry ?? ''), reason: 'empty leg' });
          continue;
        }
        const slash = entry.indexOf('/');
        const adapterId = slash < 0 ? entry : entry.slice(0, slash);
        const modelName = slash < 0 ? '' : entry.slice(slash + 1);
        if (scope) {
          const d = this.checkTarget(adapterId, modelName, scope);
          if (!d.ok) {
            scopeSkipped.push(entry);
            skippedLegs.push({ target: entry, reason: 'outside key scope' });
            continue;
          }
        }
        if (localOnly) {
          const chk = checkLocalOnlyLeg(this.cfg, entry, { adapters: this.adapters });
          if (!chk.ok) {
            skippedLegs.push({ target: entry, reason: `non-local: ${chk.reason}` });
            continue;
          }
        }
        const adapter = this.adapters.get(adapterId);
        if (!adapter) {
          const why = this.loadError(adapterId);
          skippedLegs.push({ target: entry, reason: why ? `load error: ${why}` : `no adapter named "${adapterId}"` });
          continue;
        }
        if (adapter.disabled) {
          skippedLegs.push({ target: entry, reason: `adapter "${adapterId}" is disabled` });
          continue;
        }
        const closed = this.closedError(adapter);
        if (closed) {
          skippedLegs.push({ target: entry, reason: closed.message });
          continue;
        }
        if (adapter.kind === 'decision') {
          skippedLegs.push({ target: entry, reason: decisionChatReason(adapterId) });
          continue;
        }
        if (adapter.unsafeTools || (adapter.explicitOnly && !allowExplicit)) {
          skippedLegs.push({ target: entry, reason: keptOutOfAliases(adapterId, adapter) });
          continue;
        }
        rawChain.push({ adapter, model: modelName || adapter.defaultModel || '', target: entry });
      }
      const { chain, skips: quotaSkips } = await this._quotaPass(requested, rawChain, false);
      const order = this.#orderPass(chain, { hasTools, orderMs });
      const latency = Math.max(0, Date.now() - t0);
      const first = chain[0] || null;
      const fallbacks = chain.slice(1).map((c) => c.target);
      const promptText = extractClassifierPrompt(msgs, typeof prompt === 'string' ? prompt : '');
      return {
        kind: 'alias',
        alias: requested,
        localOnly,
        prompt: promptText,
        chosen: first?.target || null,
        adapter: first?.adapter?.id || null,
        model: first?.model || null,
        candidates: chain.map((c) => c.target),
        fallbacks,
        skipped: skippedLegs.map((s) => `${s.target} (${s.reason})`),
        skippedLegs,
        ...(scopeSkipped.length ? { scopeSkipped } : {}),
        ...(quotaSkips.length ? { quotaSkipped: quotaSkips.map((q) => ({ target: q.leg.target, reason: q.reason })) } : {}),
        ...(order ? { order } : {}),
        ...(localOnly && !chain.length ? { error: 'local_only_no_leg' } : {}),
        latency,
        dryRun: true,
      };
    }
    const routed = await this.routeVirtual(requested, {
      messages: msgs,
      prompt: typeof prompt === 'string' ? prompt : '',
      session,
      scope,
      signal,
      hasTools,
      offline,
    });
    // routing.respectQuota passes the same legs by here as a real request would.
    const { chain, skips: quotaSkips } = await this._quotaPass(requested, routed.chain, true);
    const order = this.#orderPass(chain, { hasTools, orderMs });
    const latency = Math.max(0, Date.now() - t0);
    const first = chain[0] || null;
    const fallbacks = chain.slice(1).map((c) => c.target);
    return {
      virtual: requested,
      prompt: routed.promptText,
      classifier: routed.vspec.classifier,
      congested: routed.gate.congested,
      loadGate: routed.vspec.loadGate,
      load: routed.gate,
      label: routed.label,
      tier: first?.tier || routed.tier,
      reason: routed.baseReason,
      classifyError: routed.clf?.error || null,
      classifyMs: routed.clf?.classifyMs ?? 0,
      cached: !!routed.clf?.cached,
      chosen: first?.target || null,
      adapter: first?.adapter?.id || null,
      model: first?.model || null,
      candidates: chain.map((c) => c.target),
      fallbacks,
      fallbacksTried: [],
      skipped: routed.skipped,
      ...(quotaSkips.length ? { quotaSkipped: quotaSkips.map((q) => ({ target: q.leg.target, reason: q.reason })) } : {}),
      ...(order ? { order } : {}),
      latency,
      dryRun: true,
    };
  }

  /**
   * Stream one completion. Fails over to the next candidate in the chain only while
   * nothing has reached the client yet — a half-delivered answer is never restarted.
   *
   * Sessions: an OpenAI client is stateless, but a CLI has a real conversation on
   * disk. `x-keysmith-session` carries an opaque keysmith id that we map onto the
   * upstream session, so a chat app gets genuine multi-turn (and prompt-cache)
   * behaviour out of a tool that was never meant to answer HTTP.
   */
  async *complete({
    model,
    messages,
    session,
    signal,
    maxTokens,
    maxCompletionTokens,
    maxOutputTokens,
    temperature,
    includeReasoning = false,
    exclude = null,
    scope = null,
    dataPolicies = null,
    caller = null,
    tools = null,
    effort = null,
    effortOnHttp = false,
    harnessId = null,
    trace = null,
    holdSpend = null,
    structured = null,
    onVirtual = null,
    onSkip = null,
  }, { collecting = false } = {}) {
    const t0 = Date.now();
    const callerKey = caller || tools?.caller || (scope ? (scope._fp || JSON.stringify(scopeText(scope))) : '');
    const publicId = session || newSessionId();
    const sessionKey = `${callerKey}:${publicId}`;
    const known = session ? this.sessions.get(sessionKey) : null;
    const isVirtual = this.isVirtualModel(model);

    let chain;
    let quotaSkips = [];
    let virtualState = null;
    let disabledSkips = [];
    if (isVirtual) {
      const routed = await this.routeVirtual(model, {
        messages,
        session: session ? sessionKey : null,
        exclude,
        scope,
        dataPolicies,
        signal,
        hasTools: !!tools && tools.spec !== null,
      });
      chain = routed.chain;
      this.noteUnloaded(chain.unloaded);
      disabledSkips = routed.skippedLegs;
      ({ chain, skips: quotaSkips } = await this._quotaPass(model, chain, true));
      this.#orderPass(chain, { known, hasTools: !!tools, asked: true });
      const first = chain[0] || null;
      virtualState = {
        virtual: model,
        label: routed.label,
        tier: first?.tier || routed.tier,
        chosen: first?.target || null,
        chosenAdapter: first?.adapter?.id || null,
        chosenModel: first?.model || null,
        fallbacks: [],
        fallbacksTried: [],
        fallbackDetails: [],
        skipped: routed.skipped || [],
        baseReason: routed.baseReason,
        reason: routed.baseReason,
        classifyMs: routed.clf?.classifyMs ?? 0,
        congested: routed.gate.congested,
        t0,
        latency: Math.max(0, Date.now() - t0),
        status: 'ok',
        error: null,
      };
      onVirtual?.(snapshotVirtual(virtualState));
      yield { type: 'virtual', virtual: snapshotVirtual(virtualState) };
    } else {
      chain = this.resolve(model, { exclude, scope, dataPolicies });
      this.noteUnloaded(chain.unloaded);
      ({ chain, skips: quotaSkips } = await this._quotaPass(model, chain, false));
      this.#orderPass(chain, { known, hasTools: !!tools, asked: true });
    }

    const localHeld = [];
    const hold = typeof holdSpend === 'function' ? holdSpend : (fn) => { if (typeof fn === 'function') localHeld.push(fn); };
    const run = {
      publicId,
      sessionKey,
      known,
      reportedSession: false,
      includeReasoning,
      streamsReasoning: includeReasoning && !collecting,
      signal,
      scope,
      holdSpend: hold,
      virtualState,
      onVirtual,
      localOnly: Boolean(chain.localOnly),
      // An alias or virtual model walks a chain; a directly named source is served alone as today.
      chainRoute: isVirtual || own(this.cfg?.aliases, model),
      requestedModel: model,
      // The legs passed by without being asked (`{ target, reason, detail }`: one that cannot
      // carry the request's tools, one the credit guard holds back), for the usage row.
      skips: [],
      onSkip,
      // Adapter id -> what the circuit breaker gave this request for it, handed back with its outcome.
      tickets: new Map(),
      // Every leg that was asked and failed, in order (_closeLeg), and the leg tried last.
      failed: [],
      last: null,
      // The adapter this request is counted on now (#nextLeg).
      on: null,
      // Gives back the process slot kept for this request, when its leg never took it (#nextLeg).
      unkeep: null,
    };
    if (Array.isArray(chain.localOnlySkipped)) {
      for (const s of chain.localOnlySkipped) {
        this._skipLeg(run, { target: s.target }, 'non_local', s.reason);
      }
    }
    for (const s of disabledSkips) this._skipLeg(run, { target: s.target }, s.reason);
    for (const q of quotaSkips) this._skipLeg(run, q.leg, 'quota', q.reason);
    const args = { messages, maxTokens, maxCompletionTokens, maxOutputTokens, temperature, includeReasoning, signal, effort, effortOnHttp, harnessId, trace, structured: tools ? null : structured };
    try {
      if (tools) return yield* this._toolRoute(model, chain, args, run, tools);
      yield* this._failover(chain, args, run, null);
    } catch (err) {
      if (run.skips.length && err && typeof err === 'object' && !err.skippedLegs) err.skippedLegs = run.skips.map((x) => ({ ...x }));
      if (run.last) withLegs(err, run.last, run.failed.filter((f) => f !== run.last), run.failed.includes(run.last));
      if (virtualState) {
        virtualState.latency = Math.max(0, Date.now() - t0);
        virtualState.status = err?.scopeDenied ? 'denied' : 'error';
        virtualState.error = err?.message || String(err);
        if (!virtualState.fallbacks.length && chain.length) {
          // Record tried candidates if all failed
        }
        const snap = snapshotVirtual(virtualState);
        onVirtual?.(snap);
        if (err && typeof err === 'object') err.virtualRoute = snap;
      }
      throw err;
    } finally {
      this.#countOn(run, null);
      for (const fn of localHeld.splice(0)) {
        try { fn(); } catch {}
      }
      if (virtualState && !onVirtual && this.usage) {
        virtualState.latency = Math.max(0, Date.now() - t0);
        const snap = snapshotVirtual(virtualState);
        try {
          this.usage.record({
            ts: new Date(this.now()).toISOString(),
            model,
            virtual: snap.virtual,
            label: snap.label,
            tier: snap.tier,
            chosen: snap.chosen,
            target: snap.chosen,
            adapter: snap.chosenAdapter,
            resolvedModel: snap.chosenModel,
            fallbacks: snap.fallbacks,
            fallbacksTried: snap.fallbacksTried,
            ...(snap.skipped?.length ? { skipped: snap.skipped } : {}),
            reason: snap.reason,
            classifyMs: snap.classifyMs,
            ms: snap.latency,
            latency: snap.latency,
            status: snap.status,
            requests: 0, // this row is the route's: `keysmith chat` writes the request's own, with what each leg was sent
            ...(snap.error ? { error: snap.error } : {}),
          });
        } catch {}
      }
    }
  }

  /**
   * The legs of `chain` in order as plain completions, each tried only while nothing of an answer
   * reached the client. `carried` is a failure from before (the tool walk's), kept by the rule
   * routeError() states: a 429/503 is the answer over a later leg's other refusal.
   */
  async *_failover(chain, args, run, carried) {
    let lastError = carried;
    let heldBack = null; // a leg the credit guard passed by: the answer only when no other leg had one
    for (let i = 0; i < chain.length; i++) {
      const leg = countedLeg(await this.#nextLeg(chain, i, run, args));
      const { adapter, model: upstreamModel } = leg;
      // The account of this leg's group was refused during this walk (or an earlier one): an
      // alias/virtual route passes by the rest of the group; a directly named source is served.
      if (run.chainRoute && this.catalogue?.groupClosedUntil(adapter.id)) {
        this._skipLeg(run, leg, 'account_closed', `${adapter.id} is closed after an account refusal`);
        lastError = routeError(lastError, accountClosedError(adapter.id));
        continue;
      }
      const held = (await this._heldBack(leg, run)) || this._breakerOpen(leg, run, chain);
      if (held) {
        heldBack ||= held;
        continue;
      }
      const canResume = !!run.known && run.known.upstreamSession && run.known.adapter.deref() === adapter && !!adapter.resumable;
      // Outside the try: a leg that throws after part of its answer went out (text, or a tool
      // call the client may already be running) is not restarted on the next leg either.
      const state = { emitted: false, asked: false };
      let releaseSpend = () => {};
      try {
        // The leg's model and effort: an effort-suffixed id read off, a level checked against the
        // CLI's catalogue (src/effort.js) — a 400 there is this leg refusing, like any other.
        const planned = await effortPlan(leg, args.effort);
        if (run.scope && planned.model !== leg.model) {
          const d = run.virtualState
            ? this.checkVirtualTarget(adapter.id, planned.model, run.scope)
            : this.checkTarget(adapter.id, planned.model, run.scope);
          if (!d.ok) throw scopeError(d.reason, adapter.id);
        }
        const legEffort = planned.effort || httpEffort(adapter, args);
        const legMessages = args.structured ? prependStructuredInstruction(args.messages, args.structured) : args.messages;
        const spendEst = this.estimateTokens(adapter, planned.model, args.structured ? { ...args, messages: legMessages } : args, null);
        releaseSpend = this.reserveSpend(adapter, planned.model, run.scope, spendEst);
        run.holdSpend(releaseSpend);
        state.asked = !args.signal?.aborted;
        const events = adapter.complete({
          model: planned.model,
          messages: legMessages,
          session: canResume ? run.known.upstreamSession : null,
          sessionKey: adapter.resumable ? run.publicId : null,
          signal: args.signal,
          maxTokens: adapter.kind === 'cli' ? (args.maxTokens || args.maxCompletionTokens || args.maxOutputTokens) : args.maxTokens,
          maxCompletionTokens: args.maxCompletionTokens,
          maxOutputTokens: args.maxOutputTokens,
          temperature: args.temperature,
          includeReasoning: args.includeReasoning,
          ...(legEffort ? { effort: legEffort } : {}),
          ...(args.harnessId ? { harnessId: args.harnessId } : {}),
          ...(args.trace ? { trace: args.trace } : {}),
          sent: leg.sent,
        });
        const legEvents = args.structured
          ? withStructuredOutput(withEffort(events, planned), args.structured, adapter.id)
          : withEffort(events, planned);
        yield* this._leg({ ...leg, model: planned.model }, legEvents, run, state, { canResume, sessions: true });
        return;
      } catch (e) {
        releaseSpend();
        const err = this._closeLeg(run, leg, e, state.asked);
        if (err.scopeDenied) {
          this.breakers.release(adapter.id, run.tickets.get(adapter.id));
          if (chain.length === 1) throw err;
          lastError = lastError || err;
          continue;
        }
        if (err.clientError) {
          this.breakers.release(adapter.id, run.tickets.get(adapter.id));
          throw err;
        }
        this._legFailed(leg, err, state, args.signal, chain.length > 1 ? 'trying next candidate' : 'giving up', run);
        if (run.virtualState) {
          recordVirtualFallback(run.virtualState, leg, err);
          run.onVirtual?.(snapshotVirtual(run.virtualState));
          // A closed account group falls through like a local limit: the walk continues to other
          // groups instead of ending on the provider's 403.
          if (!isFallthroughError(err) && !(run.chainRoute && err.accountClosedGroup)) throw err;
        }
        if (chain.length === 1) {
          const finalErr = run.chainRoute && err.accountClosedGroup
            ? routeError(lastError, accountClosedError(adapter.id))
            : lastError ? routeError(lastError, err) : err;
          if (run.localOnly && !args.signal?.aborted && !finalErr?.scopeDenied) {
            throw localOnlyNoLegError(run.requestedModel, finalErr?.message || 'local leg failed', { cause: finalErr });
          }
          throw finalErr;
        }
        lastError = run.chainRoute && err.accountClosedGroup ? routeError(lastError, accountClosedError(adapter.id)) : routeError(lastError, err);
      }
    }
    if (run.virtualState) {
      run.virtualState.chosen = null;
      run.virtualState.chosenAdapter = null;
      run.virtualState.chosenModel = null;
      run.onVirtual?.(snapshotVirtual(run.virtualState));
    }
    const finalErr = lastError || heldBack || new LlmError('no candidate in this route succeeded', { status: 502 });
    // A stopped source keeps its own answer: clients retry the 503 of local_only_no_leg.
    if (run.localOnly && !args.signal?.aborted && !finalErr?.scopeDenied && finalErr?.code !== 'source_stopped') {
      throw localOnlyNoLegError(run.requestedModel, finalErr?.message || 'all local legs failed', { cause: finalErr });
    }
    throw finalErr;
  }

  /**
   * The 400 a tool request gets when no leg of its route can carry the tools (gateway._toolWalk):
   * each leg named, with why — never a plain-text answer in its place.
   */
  _noToolLeg(requested, chain, run) {
    const skips = run.skips.filter((x) => !['credit_guard', 'circuit_open', 'source_stopped'].includes(x.reason));
    const direct = chain.length === 1 && chain[0].target === requested;
    const why = skips.map((x) => `${x.target}: ${x.detail || x.reason}`).join('; ') || 'no leg takes tools';
    const hint = skips.length && skips.every((x) => x.reason === 'too_many_tools')
      ? 'raise maxTools on an adapter (keysmith set <adapter> maxTools <n>), or add a verbatim HTTP leg (the openai wire on /v1/chat/completions, the anthropic wire on /v1/messages)'
      : 'give the route a leg that takes tools (a CLI with a toolMode: keysmith tools <adapter> auto; on /v1/chat/completions, an HTTP upstream on the openai wire)';
    const msg = direct
      ? `${requested} cannot carry this request's tools — ${skips[0]?.detail || 'it has no way to take them'}. A text answer would drop the tools without a word, so the request fails instead`
      : `no leg of "${requested}" can carry this request's tools — ${why}. A text answer would drop the tools without a word, so the request fails instead: ${hint}`;
    const err = new LlmError(msg, { status: 400, type: 'invalid_request_error', provider: direct ? chain[0].adapter.id : null });
    err.toolsNotCarried = true;
    return err;
  }

  /**
   * `err`, the error that ends a tool route, with the legs passed by because they cannot carry the
   * tools named in its message (once): a client reading it knows why the route did not go on.
   */
  _toolsNotCarried(err, run) {
    if (!err || typeof err !== 'object' || err.toolsNotCarried || err.toolSkipsNamed) return err;
    const skips = run.skips.filter((x) => !['credit_guard', 'circuit_open', 'source_stopped'].includes(x.reason));
    if (!skips.length) return err;
    err.message = `${err.message} — not asked, as they cannot carry this request's tools: ${skips.map((x) => `${x.target} (${truncate(x.detail || x.reason, 120)})`).join('; ')}`;
    err.toolSkipsNamed = true;
    return err;
  }

  /**
   * routing.respectQuota (default false): an alias's or a virtual model's legs whose source keyflip's
   * provider panel says is out (src/quota-view.js sourceVerdict) are taken out of the chain, each
   * recorded as a `quota` skip. A request naming one adapter is never touched, nor a one-leg route;
   * a source with no reading stays; and when every leg is out the chain is kept whole, so the
   * request still gets the providers' own answer. No panel (keyflipd down, or older than
   * QUOTA_MAX_AGE_MS): nothing is passed by.
   */
  async _quotaPass(model, chain, isVirtual) {
    const none = { chain, skips: [] };
    const hint = this.quotaHint;
    if (!hint?.enabled || !Array.isArray(chain) || chain.length < 2) return none;
    if (!isVirtual && !own(this.cfg?.aliases, model)) return none;
    let view = null;
    try {
      view = await hint.routingView();
    } catch {
      view = null;
    }
    if (!view) return none;
    const keep = [];
    const skips = [];
    const nowMs = this.now();
    for (const leg of chain) {
      const id = leg.adapter?.id;
      const raw = own(this.cfg?.adapters, id) ? this.cfg.adapters[id] : null;
      const v = sourceVerdict(id, raw, view, { now: nowMs });
      if (v.skip) skips.push({ leg, reason: v.reason });
      else keep.push(leg);
    }
    if (!skips.length) return none;
    if (!keep.length) {
      this.log(`routing.respectQuota: every leg of "${model}" is out by keyflip's panel; asking them anyway`);
      return none;
    }
    for (const k of Object.keys(chain)) if (!/^\d+$/.test(k)) keep[k] = chain[k];
    return { chain: keep, skips };
  }

  /**
   * routing.order "latency" (default "declared"): `chain`, already filtered, permuted in place, so
   * the faster leg of a tier and cost class is asked first (src/leg-latency.js latencyOrder). The leg
   * holding the request's CLI session (`known`) stays ahead of its run; a leg whose place matters to
   * a provider cache or a tool loop, like one without enough answers, keeps its own; one held back
   * after a failure goes to the end of its run. `orderMs`
   * replaces this process's figures; `asked` marks a request, which counts toward measuring a leg
   * left behind anew. Returns one `{ target, p50Ms | held }` per leg that had a figure, or null.
   */
  #orderPass(chain, { known = null, hasTools = false, orderMs = null, asked = false } = {}) {
    if (!this.#latencyOrdered) return null;
    const now = this.now();
    const keyOf = (leg) => `${leg.adapter.id}/${leg.model}`;
    const figures = new Map();
    for (const leg of chain) {
      const ms = keepsPlace(leg.adapter, hasTools) ? null : orderMs ? orderMs(keyOf(leg)) : this.#legLatency.orderMs(keyOf(leg), now);
      if (ms != null) figures.set(leg, ms);
    }
    const first = known?.upstreamSession ? chain.find((leg) => leg.target === known.target && leg.adapter.resumable && known.adapter.deref() === leg.adapter) : null;
    if (figures.size > 1 || first || [...figures.values()].includes(Infinity)) {
      const groups = new Map(chain.map((leg) => [leg, `${leg.tier || ''}:${this.#costClass(leg)}`]));
      const declared = [...chain];
      const ordered = latencyOrder(chain, { groupOf: (leg) => groups.get(leg), msOf: (leg) => figures.get(leg), first });
      ordered.forEach((leg, i) => {
        chain[i] = leg;
        if (asked && figures.has(leg) && i > declared.indexOf(leg)) this.#legLatency.keptBehind(keyOf(leg));
      });
    }
    return chain.filter((leg) => figures.has(leg)).map((leg) => ({ target: leg.target, ...(figures.get(leg) === Infinity ? { held: true } : { p50Ms: figures.get(leg) }) }));
  }

  /**
   * The leg a route asks at place `i`, and the request counted on it. routing.whenBusy "next"
   * (default "wait"): when its process slots are all in use, an equal leg with a free one takes its
   * place (src/leg-busy.js) — a CLI leg of the same tier, cost class and model, so a request never
   * moves to another model or to a source that costs more because one is busy. The leg that holds
   * the conversation (a tool call of the bridge, or the CLI session a run without tools resumes) stays
   * first. A request counts from here on, not from the start of its process: two that arrive together do
   * not see the same free slot. With every leg of the pool busy it waits in the line of each, and the
   * first slot that comes free is its own: kept for `args.signal`, the one the leg asks for it with
   * (CliAdapter.acquire). It waits for no leg that would be passed by (#passesBy): one whose turn it is
   * goes to the walk at once, without a slot, and the walk says why it goes on.
   */
  async #nextLeg(chain, i, run, args, tools = null) {
    this.#countOn(run, null);
    if (run.chainRoute && chain.length > 1 && resolveWhenBusy(this.cfg).whenBusy === 'next') {
      const due = chain[i];
      // A leg that names no model runs its CLI's own default, which can be another one on the next: it is in no pool.
      const poolOf = (leg) => (leg.adapter.slots && leg.model ? JSON.stringify([leg.tier || '', this.#costClass(leg), leg.model]) : null);
      const pool = poolOf(due);
      const passed = new Set();
      await Promise.all(chain.slice(i).map(async (leg) => {
        if (pool !== null && poolOf(leg) === pool && (await this.#passesBy(leg, run, chain, tools))) passed.add(leg);
      }));
      const legOf = (adapter) => (adapter && chain.slice(i).find((leg) => leg.adapter === adapter)) || null;
      // A run with tools resumes no CLI session, and a CLI that keeps none has nothing to resume.
      const session = run.known?.upstreamSession && (!tools || tools.spec?.historyOnly) ? run.known.adapter.deref() : null;
      const legs = freeLegFirst(chain, i, {
        poolOf,
        loadOf: (leg) => {
          if (passed.has(leg)) return leg === due ? -1 : Infinity;
          const { id, slots } = leg.adapter;
          return legLoad({ taken: Math.max(slots.taken, this.#requestsOn.get(id) || 0), max: slots.max, awaited: this.toolEngines.mcp?.awaited?.(id) });
        },
        first: legOf(session?.resumable && session) || legOf(this.adapters.get(this.toolEngines.mcp?.holderOf?.(tools?.messages, tools?.caller))),
      });
      if (legs.length > 1 && !passed.has(legs[0])) {
        const open = legs.filter((leg) => !passed.has(leg));
        args.signal ||= new AbortController().signal;
        const at = await firstSlot(open.map((leg) => leg.adapter.slots), args.signal, this.#stopping.signal);
        if (at < 0) {
          const { id } = chain[i].adapter;
          const err = args.signal.aborted
            ? leftBefore(id, 'client disconnected while queued for a free process')
            : Object.assign(new LlmError(`adapter "${id}": keysmith is stopping, and no process was free`, { status: 503, provider: id }), { notAsked: true });
          throw this._closeLeg(run, chain[i], err, false);
        }
        if (at > 0) chain.splice(i, 0, ...chain.splice(chain.indexOf(open[at]), 1));
        const { slots } = chain[i].adapter;
        run.unkeep = () => slots.drop(args.signal);
      }
    }
    this.#countOn(run, chain[i].adapter.id);
    return chain[i];
  }

  /**
   * Whether `leg` would be passed by, or refused here before its source is asked, as things stand now: it
   * cannot carry the request's tools, its account or source is closed, it is paused, over its spend cap,
   * shut by the circuit breaker or held back by the credit guard. The walk decides that itself when it
   * comes to the leg, and records it: here no skip is recorded and no breaker probe is taken.
   */
  async #passesBy(leg, run, chain, tools) {
    const { adapter } = leg;
    const spec = tools?.spec?.historyOnly ? null : tools?.spec;
    if (spec && (toolPath(adapter, spec, tools.face) === 'skip' || forcedOverMcp(adapter, spec))) return true;
    if (this.catalogue?.groupClosedUntil(adapter.id) || this.closedError(adapter) || adapterPaused(adapter)) return true;
    if (this._spendError(adapter, leg.model, run.scope)) return true;
    if (this.breakers?.active) {
      const p = this.breakers.peek(adapter.id);
      const lastResort = run.breakerPick === undefined ? this.#lastResort(chain) : run.breakerPick;
      if (p.blocked && (p.stopped || lastResort !== adapter.id)) return true;
    }
    return (await this.#creditVerdict(adapter))?.ok === false;
  }

  #countOn(run, id) {
    const add = (on, n) => this.#requestsOn.set(on, (this.#requestsOn.get(on) || 0) + n);
    if (id === null) {
      run.unkeep?.();
      run.unkeep = null;
    }
    if (run.on !== null) add(run.on, -1);
    if (id !== null) add(id, 1);
    run.on = id;
  }

  /** What a leg costs, as far as the config, the catalogue and the price table say: legs of two classes never trade places. */
  #costClass({ adapter, model, target }) {
    const raw = own(this.cfg?.adapters, adapter.id) ? this.cfg.adapters[adapter.id] : null;
    const basis = adapter.costBasis || raw?.costBasis;
    const upstreamModel = typeof adapter.upstreamModel === 'function' ? adapter.upstreamModel(model) : null;
    // What says "paid" comes before what says "free". A price does so only when it is written for this source (the built-in
    // table prices a model name wherever it runs), and not for a subscription, where it is the list price of a prepaid answer.
    if (markedPaid(this.cfg, adapter)) return 'paid';
    if (basis !== 'subscription') {
      const named = matchPrice(this.cfg?.pricing, adapter.id, model, { upstreamModel, namedOnly: true });
      if (hasNonZeroPriceRate(named) || modelEntries(raw).some((m) => m.id === model && entryPriced(m))) return 'paid';
      // A server on this machine is a class of its own: speed alone never sends a prompt off it first. A loopback address the
      // config calls paid or a subscription is a relay to somewhere else, and keeps the class of what it costs.
      if (checkLocalOnlyLeg(this.cfg, target, { adapters: this.adapters }).ok) return 'local';
    }
    if (this.catalogue?.info(adapter.id, model)?.tier === 'free') return 'free';
    if (basis === 'free' || basis === 'subscription') return basis;
    if (adapter.freeOnly === true) return 'free';
    const rate = matchPrice(this.cfg?.pricing, adapter.id, model, { upstreamModel });
    return hasNonZeroPriceRate(rate) ? 'paid' : rate ? 'free' : 'unpriced';
  }

  /**
   * A leg passed by without being asked: kept on the request (`run.skips`, once per leg and
   * reason) for its usage row's `skippedLegs`, and logged.
   */
  _skipLeg(run, leg, reason, detail, extra = {}) {
    const target = leg.target || `${leg.adapter?.id || ''}/${leg.model || ''}`;
    if (!run.skips.some((x) => x.target === target && x.reason === reason)) {
      const entry = { target, reason, ...(detail ? { detail: truncate(detail, 240) } : {}), ...extra };
      run.skips.push(entry);
      try {
        run.onSkip?.({ ...entry });
      } catch {}
    }
    this.log(`${target} passed by (${reason}): ${truncate(detail || reason, 240)}`);
  }

  /** A leg whose source was closed while this request walked its route: passed by, like one held back. */
  _closedLeg(leg, run) {
    const err = this.closedError(leg?.adapter);
    if (!err) return null;
    err.leg = legMetaOf(leg.adapter, leg.model);
    this._skipLeg(run, leg, 'closed', err.message);
    if (run.virtualState) {
      recordVirtualFallback(run.virtualState, leg, err);
      run.onVirtual?.(snapshotVirtual(run.virtualState));
    }
    return err;
  }

  /**
   * A leg's own pause file, and then the credit guard's word on it: null when it may be asked,
   * else the 403 (paused) or 429 (held back) a request that names it alone gets — the leg is
   * passed by, the reason recorded.
   */
  async _heldBack(leg, run) {
    const adapter = leg?.adapter;
    const closed = this._closedLeg(leg, run);
    if (closed) return closed;
    if (adapterPaused(adapter)) {
      const err = pausedError(adapter);
      err.leg = legMetaOf(adapter, leg.model);
      const detail = 'paused by its own pauseFile until its sign-in is renewed';
      this._skipLeg(run, leg, 'paused', detail);
      // The path is for the operator's log, never for the client or the usage row.
      this.log(`adapter "${adapter.id}" is paused (${adapter.pauseFile}); remove that file once its sign-in is renewed`);
      if (run.virtualState) {
        recordVirtualFallback(run.virtualState, leg, err);
        run.onVirtual?.(snapshotVirtual(run.virtualState));
      }
      return err;
    }
    const verdict = await this.#creditVerdict(adapter);
    if (!verdict || verdict.ok) return null;
    const err = creditGuardError(leg.adapter, verdict, this.now());
    err.leg = legMetaOf(leg.adapter, leg.model);
    this._skipLeg(run, leg, 'credit_guard', verdict.detail, { ratio: Math.round(verdict.ratio * 1000) / 1000, threshold: verdict.threshold });
    if (run.virtualState) {
      recordVirtualFallback(run.virtualState, leg, err);
      run.onVirtual?.(snapshotVirtual(run.virtualState));
    }
    return err;
  }

  /** What the credit guard says of `adapter` now, or null when it has none or cannot tell. */
  async #creditVerdict(adapter) {
    if (!adapter?.creditGuard || !this.creditGuard) return null;
    try {
      return await this.creditGuard.check(adapter);
    } catch (e) {
      this.log(`kiro credit guard: ${adapter.id}: ${truncate(e?.message || e, 160)} — not held back`);
      return null;
    }
  }

  /** The adapter of `chain` whose cooldown ends first when every leg's breaker is shut, else null; never a stopped one. */
  #lastResort(chain) {
    let pick = null;
    for (const l of chain || []) {
      const p = this.breakers.peek(l.adapter.id);
      if (p.stopped && p.blocked) continue;
      if (!p.blocked) return null;
      if (!pick || p.endsAt < pick.endsAt) pick = { id: l.adapter.id, endsAt: p.endsAt };
    }
    return pick ? pick.id : null;
  }

  /**
   * The circuit breaker's word on a leg (src/circuit-breaker.js): null when it may be asked, else
   * a 503 the leg is passed by with, the reason recorded as `circuit_open`. A route never fails
   * without asking anyone: when every leg's adapter is shut, the one whose cooldown ends first is
   * asked (a request naming one adapter alone is that case), as the probe. That last resort is for an
   * open breaker only: a stopped adapter is refused (424, `source_stopped`) whoever else is left.
   */
  _breakerOpen(leg, run, chain) {
    const reg = this.breakers;
    if (!reg?.active || !leg?.adapter) return null;
    const id = leg.adapter.id;
    if (!reg.settingsFor(id)) return null;
    if (run.breakerPick === undefined) run.breakerPick = this.#lastResort(chain);
    const v = reg.check(id);
    run.tickets.set(id, v.ticket);
    if (v.allow) return null;
    if (run.breakerPick === id && !v.stopped) {
      reg.force(id, v.ticket);
      this.log(`circuit breaker: every leg of this route is shut, asking ${id} (cooldown ends first)`);
      return null;
    }
    let err;
    if (v.stopped) {
      err = stoppedSourceError(id, v, this.now());
    } else {
      err = new LlmError(`${id} is passed by: its circuit breaker is open after repeated upstream failures; retry in ${Math.max(1, Math.ceil(v.retryAfterMs / 1000))} s`, {
        status: 503,
        type: 'upstream_error',
        provider: id,
        retriable: true,
      });
      err.retryAfter = Math.max(1, Math.ceil(v.retryAfterMs / 1000));
    }
    err.leg = legMetaOf(leg.adapter, leg.model);
    if (v.stopped) this._skipLeg(run, leg, 'source_stopped', `stopped after ${v.failures} failures in a row`, { retryAfterMs: v.retryAfterMs });
    else this._skipLeg(run, leg, 'circuit_open', `circuit breaker ${v.state}`, { retryAfterMs: v.retryAfterMs });
    if (run.virtualState) {
      recordVirtualFallback(run.virtualState, leg, err);
      run.onVirtual?.(snapshotVirtual(run.virtualState));
    }
    return err;
  }

  /**
   * What a failed leg means for its adapter's breaker: a failure to count (the upstream could not
   * answer: network, timeout, 5xx, 429 with its retry-after; or its key or account was refused), or
   * nothing (isSourceFailure says which; and a refusal of an account that the catalogue has closed
   * already, which is no second failure). Frees a half-open probe either way. `model`: what the source
   * was asked for.
   */
  _breakerNote(run, adapter, e, signal, state = null, model = '') {
    if (!this.breakers?.active || !adapter) return;
    const err = sourceFailure(e);
    if (state) state.breakerNoted = true;
    const odd = isOddModelName(model) && !this.#listsModel(adapter, model);
    if ((odd && model.length > MAX_MODEL_NAME) || !isSourceFailure(err, signal?.aborted, odd) || !sameCredentials(adapter, err) || (err?.accountRefusal && this.catalogue?.groupClosedUntil(adapter.id))) {
      this.breakers.release(adapter.id, run.tickets.get(adapter.id));
      return;
    }
    this.breakers.recordFailure(adapter.id, { status: failureStatus(err), retryAfterMs: retryAfterMs(err?.retryAfter, this.now()), ticket: run.tickets.get(adapter.id) });
  }

  /** Whether the owner or the source names this model: the adapter's list (the last one read, however old), its default, a leg of an alias or a virtual model. */
  #listsModel(adapter, model) {
    if (model === adapter.defaultModel || knownModels(adapter)?.ids.includes(model)) return true;
    if (adapter._modelCache?.list?.some?.((m) => (typeof m === 'string' ? m : m?.id) === model)) return true;
    return JSON.stringify([this.cfg.aliases, this.cfg.virtualModels]).includes(JSON.stringify(`${adapter.id}/${model}`));
  }

  /** How a relayed answer ended: `{ ok: true }` marked with the attempt's credentials, or the `error` event of one that failed after it had started. */
  _relayNoted(run, { adapter, model }, relayed, signal) {
    if (relayed.type === 'error') this._breakerNote(run, adapter, eventError(relayed, adapter.id), signal, null, model);
    else if (sameCredentials(adapter, relayed)) this.breakers.recordSuccess(adapter.id, run.tickets.get(adapter.id));
    else this.breakers.release(adapter.id, run.tickets.get(adapter.id));
  }

  #startLegLatency({ adapter, model }, signal) {
    const started = this.now();
    let finished = false;
    // A request the upstream calls malformed says nothing about how the leg is doing: `ok` null.
    return (e, told, attempt = e) => {
      if (finished) return;
      finished = true;
      const err = sourceFailure(e);
      if (signal?.aborted || failedHere(err)) return;
      const check = attempt === e ? err : attempt;
      if (!sameCredentials(adapter, check)) return;
      const ok = told !== undefined ? told : !err || (REQUEST_FAULTS.has(err.inAnswer ? err.status : err.upstreamStatus ?? err.status) ? null : false);
      const at = this.now();
      this.#legLatency.record(`${adapter.id}/${model}`, at - started, { ok, at });
    };
  }

  async #timedRelay(leg, relay, signal) {
    const finishLatency = this.#startLegLatency(leg, signal);
    try {
      const relayed = await relay(leg);
      if (relayed) finishLatency(null, relayed.type !== 'error', relayed);
      return relayed;
    } catch (err) {
      finishLatency(err);
      throw err;
    }
  }

  /**
   * One leg's events on their way to a face. `state.emitted` means this leg has committed the
   * response and cannot fail over on a later error. `sessions`: a tool leg resumes no
   * CLI session and maps none. The legs that failed before this one, and its own usage, reach the
   * face with its answer: until it answers they are the error's to carry (_closeLeg).
   */
  async *_leg({ adapter, model: upstreamModel, target, tier, sent }, events, run, state, { canResume = false, sessions = true } = {}) {
    // Which effort the leg ran at is said once its answer is: a leg that fails before answering
    // takes its `effort` event with it.
    let effort = null;
    let committed = false;
    const waiting = run.failed.length ? [{ type: 'failed_legs', failedLegs: [...run.failed] }] : [];
    let seen = null;
    let seenUpstreamId = null;
    let answered = false; // the `done` came, and nothing failed after it
    let outcome = null; // the terminal event, carrying the attempt's credentials mark
    let finishLatency = () => {};
    try {
      if (run.virtualState) {
        run.virtualState.chosen = target || `${adapter.id}/${upstreamModel}`;
        run.virtualState.chosenAdapter = adapter.id;
        run.virtualState.chosenModel = upstreamModel;
        if (tier) run.virtualState.tier = tier;
        run.virtualState.latency = Math.max(0, Date.now() - run.virtualState.t0);
        const snap = snapshotVirtual(run.virtualState);
        run.onVirtual?.(snap);
        yield { type: 'virtual', virtual: snap };
      }
      yield attachLegSource({ type: 'leg', leg: legMetaOf(adapter, upstreamModel, sent) }, adapter, null);
      finishLatency = this.#startLegLatency({ adapter, model: upstreamModel }, run.signal);
      for await (const evt of events) {
        // Streaming faces can stop iterating at the terminal event without draining the generator.
        if (evt.type === 'done' || evt.type === 'error') {
          answered = evt.type === 'done';
          outcome = evt;
        }
        if (evt.type === 'done' || evt.type === 'error') finishLatency(null, evt.type === 'done' || (evt.requestFault || REQUEST_FAULTS.has(evt.status) ? null : false), evt);
        seen = mergeReports(seen, usageOfEvent(evt));
        if (evt.type === 'upstream' && evt.upstreamId) seenUpstreamId = evt.upstreamId;
        if (evt.type === 'effort') {
          effort = evt;
          continue;
        }
        if (!committed && ['usage', 'usage_unknown', 'upstream'].includes(evt.type)) {
          waiting.push(evt);
          continue;
        }
        if (evt.type === 'delta' || evt.type === 'tool_call' || evt.type === 'done') {
          committed = true;
          if (effort) {
            yield effort;
            effort = null;
          }
          yield* waiting.splice(0);
        }
        if (evt.type === 'done') {
          if (run.virtualState) {
            run.virtualState.latency = Math.max(0, Date.now() - run.virtualState.t0);
            const snap = snapshotVirtual(run.virtualState);
            run.onVirtual?.(snap);
            yield { type: 'virtual', virtual: snap };
          }
          yield attachLegSource({ type: 'leg', leg: legMetaOf(adapter, upstreamModel, sent) }, adapter, evt);
        }
        // One rule for both adapter kinds: chain-of-thought is only ever forwarded to
        // a client that asked for it. Providers and CLIs emit it freely; a UI that
        // shows it unasked is a surprise, and it costs output tokens.
        if (evt.type === 'reasoning' && !run.includeReasoning) continue;
        if (evt.type === 'retry') {
          // The adapter is already trying again on its own; say so, never silently.
          this.log(`${adapter.id}/${truncate(upstreamModel, 60)} retried after ${evt.reason}: ${truncate(evt.message, 160)}`);
          yield evt;
          continue;
        }
        if (evt.type === 'cut') {
          // Same rule for an answer the adapter ended early: it is in the log and the
          // usage log, so a harness that keeps calling tools is a number, not a mystery.
          this.log(`${adapter.id}/${truncate(upstreamModel, 60)} answer ended at a call to ${truncate(evt.tool, 60)}: the process was stopped`);
          yield evt;
          continue;
        }
        if (
          evt.type === 'delta' || evt.type === 'tool_call' ||
          (evt.type === 'reasoning' && run.streamsReasoning)
        ) {
          state.emitted = true;
        }
        if (evt.type === 'error') {
          // Every streamed face writes this message to its client (an error chunk, an `error`
          // event, response.failed), so it is redacted here: an adapter that let a provider's
          // quoted key through is not the last line of defence.
          const message = redactSecrets(evt.message);
          if (state.emitted) {
            // The upstream started answering and then failed: it counts against the adapter.
            this._breakerNote(run, adapter, eventError(evt, adapter.id), run.signal, state, upstreamModel);
            yield* waiting.splice(0);
            if (run.virtualState) {
              Object.assign(run.virtualState, { status: 'error', error: message, latency: Math.max(0, Date.now() - run.virtualState.t0) });
              const snap = snapshotVirtual(run.virtualState);
              run.onVirtual?.(snap);
              yield { type: 'virtual', virtual: snap };
            }
            const { requestFault, upstreamStatus, ...shown } = evt;
            yield carryCredentials({ ...shown, message }, evt);
            return;
          }
          throw eventError(evt, adapter.id);
        }
        if (evt.type === 'session') {
          if (!sessions) continue;
          if (evt.id) {
            this._remember(run.sessionKey || run.publicId, { adapter: new WeakRef(adapter), upstreamSession: evt.id, target });
            if (!run.reportedSession) {
              run.reportedSession = true;
              yield { type: 'session', id: run.publicId, resumed: canResume };
            }
            continue;
          }
        }
        yield evt;
      }
      finishLatency(null, undefined, outcome);
      // The upstream answered to the end.
      answered = true;
    } catch (e) {
      answered = false;
      finishLatency(e);
      if (e && typeof e === 'object') {
        const used = mergeReports(seen, e.usage);
        if (used) e.usage = used;
        if (seenUpstreamId && !e.upstreamId) e.upstreamId = seenUpstreamId;
        if (!e.leg) e.leg = legMetaOf(adapter, upstreamModel);
      }
      throw e;
    } finally {
      // A streaming face stops at `done`, so a success is noted here and not after the loop. Ended
      // without a verdict (the client closed the stream, the leg threw before _legFailed ran): a
      // half-open probe is freed, never left holding the adapter shut.
      if (!state.breakerNoted && answered) {
        state.breakerNoted = true;
        if (sameCredentials(adapter, outcome)) this.breakers.recordSuccess(adapter.id, run.tickets.get(adapter.id));
        else this.breakers.release(adapter.id, run.tickets.get(adapter.id));
      } else if (!state.breakerNoted) this.breakers.release(adapter.id, run.tickets.get(adapter.id));
    }
    if (effort) yield effort;
    yield* waiting.splice(0);
    if (sessions && !run.reportedSession && run.known) {
      run.reportedSession = true;
      yield { type: 'session', id: run.publicId, resumed: true };
    }
  }

  /**
   * The provider refused the account itself: close the source's group (catalogue.noteAccountRefusal)
   * and mark the error, so an alias/virtual walk can pass by the rest of that group. A source
   * without a group is served as today; a directly named source keeps its own refusal either way.
   */
  _noteAccountRefusal(adapter, err) {
    if (!this.catalogue || !adapter || !err?.accountRefusal || !sameCredentials(adapter, err)) return false;
    const until = this.catalogue.noteAccountRefusal(adapter.id, err.upstreamStatus ?? err.status, err.retryAfter);
    if (!until) return false;
    err.accountClosedGroup = true;
    return true;
  }

  /**
   * A leg that was tried ends without an answer. Every catch of the walks calls this once, before
   * anything can be thrown: the leg is the request's last one so far, and when its source was asked
   * it joins `run.failed` with what it said it spent (nothing said is unknown, never zero). A refusal made here, before
   * anything was sent (a spend cap, a limit, a scope), joins no list: it cost nothing; nor does a leg
   * whose client had left before it was called (`asked`: every adapter refuses an aborted signal
   * before it sends). An HTTP leg's own count says whether its source was asked; a CLI has none, so the
   * marks of its failure do. `relayed`: the leg's own face asked. Returns the failure as the LlmError the route keeps.
   */
  _closeLeg(run, leg, e, asked, relayed = false) {
    const err = legError(leg, e, relayed);
    run.last = attachLegSource(legRecord(err, leg.target || `${leg.adapter.id}/${leg.model}`), leg.adapter, err);
    const unsent = leg.sent ? !leg.sent.requests : ['localLimit', 'accountClosed', 'notAsked', 'clientError'].some((k) => err[k]);
    const refusedHere = unsent && !run.last.usage && !err.retries;
    if (asked && !refusedHere) run.failed.push(run.last);
    return err;
  }

  /** A leg's failure as the LlmError the route keeps, noted and logged; thrown when it must end the route. */
  _legFailed(leg, e, state, signal, next, run) {
    const { adapter, model: upstreamModel } = leg;
    const err = legError(leg, e);
    this._breakerNote(run, adapter, err, signal, state, upstreamModel); // before this refusal closes the account: it counts once
    this._noteAccountRefusal(adapter, err);
    if (signal?.aborted) throw err;
    if (state.emitted) {
      this.log(`${adapter.id}/${truncate(upstreamModel, 60)} failed after it had started answering, so no other leg is tried: ${truncate(err.message, 160)}`);
      throw err;
    }
    this.log(`${adapter.id}/${truncate(upstreamModel, 60)} failed, ${next}: ${truncate(err.message, 160)}`);
    return err;
  }

  /**
   * A request that offers tools (src/tools/router.js): the route's legs in declared order, each
   * taking the tools the way it can — an HTTP upstream on the face's own wire verbatim through
   * `tools.relay` (the face's, which writes the upstream's answer itself: openai on the chat face,
   * anthropic on the Messages face), a CLI with a toolMode through a tool engine — and failing
   * over while nothing went out; a leg that cannot carry the tools is passed by, never asked for
   * text in their place. When none answered: a plain completion from the legs not tried only for
   * tool_choice none (the client asked for text); for any other an error — the last refusal of a
   * leg that took the tools, or a 400 naming each leg and why it cannot carry them — and so for
   * tools no CLI can honour. `tools`: `{ spec, messages (canonical), face, relay, state }`.
   *
   * `state.mode` names the engine running now, for a stream's headers: each leg sets its own as it
   * starts, and the plain completion after the walk none, so its stream opens without one. `state.failed`
   * is the request's list of failed legs, for the row a relay writes itself.
   */
  async *_toolRoute(requested, chain, args, run, tools) {
    const { spec, face, relay = null, state = null, caller = '' } = tools;
    if (state) state.failed = run.failed;
    let lastError = null;
    let heldBack = null; // the credit guard's 429 for a leg it passed by, when no leg failed
    const tried = new Set();
    const refused = [];
    // tool_choice none asks for text: a leg that cannot carry tools still answers it as a plain
    // completion after the walk, so it is not "passed by" there.
    const textAllowed = !!spec?.historyOnly || spec?.choice?.mode === 'none';
    for (let i = 0; i < chain.length; i++) {
      const leg = countedLeg(await this.#nextLeg(chain, i, run, args, tools));
      // The account of this leg's group was refused: an alias/virtual walk passes by the rest of
      // the group, and an all-closed route answers as a spent day does (402, no retry-after).
      if (run.chainRoute && this.catalogue?.groupClosedUntil(leg.adapter.id)) {
        tried.add(i);
        this._skipLeg(run, leg, 'account_closed', `${leg.adapter.id} is closed after an account refusal`);
        lastError = routeError(lastError, accountClosedError(leg.adapter.id));
        continue;
      }
      if (spec?.historyOnly) {
        tried.add(i);
        if (leg.adapter.kind === 'http' && relaysVerbatim(leg.adapter, face) && relay) {
          const open = this._closedLeg(leg, run) || this._breakerOpen(leg, run, chain);
          if (open) {
            heldBack ||= open;
            continue;
          }
          let releaseSpend = () => {};
          let asked = false;
          try {
            releaseSpend = this.reserveSpend(leg.adapter, leg.model, run.scope, this.estimateTokens(leg.adapter, leg.model, args, tools));
            run.holdSpend(releaseSpend);
            asked = !args.signal?.aborted;
            const relayed = await this.#timedRelay(leg, relay, args.signal);
            if (relayed) {
              this._relayNoted(run, leg, relayed, args.signal);
              yield { type: 'relayed', target: leg.target };
              return;
            }
            releaseSpend();
            this.breakers.release(leg.adapter.id, run.tickets.get(leg.adapter.id));
          } catch (e) {
            releaseSpend();
            const err = this._closeLeg(run, leg, e, asked, true);
            this._breakerNote(run, leg.adapter, err, args.signal, null, leg.model);
            this._noteAccountRefusal(leg.adapter, err);
            if (args.signal?.aborted) throw err;
            lastError = run.chainRoute && err.accountClosedGroup ? routeError(lastError, accountClosedError(leg.adapter.id)) : routeError(lastError, err);
            refused.push({ target: leg.target, status: err.status });
            this.log(`passthrough via ${leg.adapter.id} failed: ${truncate(e.message, 300)}`);
          }
          continue;
        }
        const held = (await this._heldBack(leg, run)) || this._breakerOpen(leg, run, chain);
        if (held) {
          heldBack ||= held;
          continue;
        }
        if (state) state.mode = null;
        const canResume = !!run.known && run.known.upstreamSession && run.known.adapter.deref() === leg.adapter && !!leg.adapter.resumable;
        const st = { emitted: false, asked: false };
        let releaseSpend = () => {};
        try {
          const planned = await effortPlan(leg, args.effort);
          if (run.scope && planned.model !== leg.model) {
            const d = this.checkTarget(leg.adapter.id, planned.model, run.scope);
            if (!d.ok) throw scopeError(d.reason, leg.adapter.id);
          }
          const legEffort = planned.effort || httpEffort(leg.adapter, args);
          releaseSpend = this.reserveSpend(leg.adapter, planned.model, run.scope, this.estimateTokens(leg.adapter, planned.model, args, tools));
          run.holdSpend(releaseSpend);
          st.asked = !args.signal?.aborted;
          const events = leg.adapter.complete({
            model: planned.model,
            messages: args.messages,
            session: canResume ? run.known.upstreamSession : null,
            sessionKey: leg.adapter.resumable ? run.publicId : null,
            signal: args.signal,
            maxTokens: leg.adapter.kind === 'cli' ? (args.maxTokens || args.maxCompletionTokens || args.maxOutputTokens) : args.maxTokens,
            maxCompletionTokens: args.maxCompletionTokens,
            maxOutputTokens: args.maxOutputTokens,
            temperature: args.temperature,
            includeReasoning: args.includeReasoning,
            ...(legEffort ? { effort: legEffort } : {}),
            ...(args.harnessId ? { harnessId: args.harnessId } : {}),
            ...(args.trace ? { trace: args.trace } : {}),
            sent: leg.sent,
          });
          yield* this._leg({ ...leg, model: planned.model }, withEffort(events, planned), run, st, { canResume, sessions: true });
          return;
        } catch (e) {
          releaseSpend();
          const err = this._closeLeg(run, leg, e, st.asked);
          if (err.scopeDenied) {
            this.breakers.release(leg.adapter.id, run.tickets.get(leg.adapter.id));
            if (chain.length === 1) throw err;
            lastError = lastError || err;
            refused.push({ target: leg.target, status: err.status });
            continue;
          }
          if (err.clientError) {
            this.breakers.release(leg.adapter.id, run.tickets.get(leg.adapter.id));
            throw err;
          }
          this._legFailed(leg, err, st, args.signal, i + 1 < chain.length ? 'trying next candidate' : 'giving up', run);
          lastError = run.chainRoute && err.accountClosedGroup ? routeError(lastError, accountClosedError(leg.adapter.id)) : routeError(lastError, err);
          refused.push({ target: leg.target, status: err.status });
        }
        continue;
      }
      const path = toolPath(leg.adapter, spec, face);
      if (path === 'skip' || (path === 'passthrough' && !relay)) {
        if (!textAllowed && !spec.unsupported?.length) {
          const why = toolSkipReason(leg.adapter, spec, face, { relay: !!relay });
          if (why) this._skipLeg(run, leg, why.reason, why.detail);
        }
        continue;
      }
      tried.add(i);
      const held = (await this._heldBack(leg, run)) || this._breakerOpen(leg, run, chain);
      if (held) {
        heldBack ||= held;
        continue;
      }
      const more = chain.slice(i + 1).some((l) => toolPath(l.adapter, spec, face) !== 'skip') ? 'trying the next leg that takes tools' : 'no other leg takes tools';
      if (path === 'passthrough') {
        let releaseSpend = () => {};
        let asked = false;
        try {
          releaseSpend = this.reserveSpend(leg.adapter, leg.model, run.scope, this.estimateTokens(leg.adapter, leg.model, args, tools));
          run.holdSpend(releaseSpend);
          if (run.virtualState) {
            run.virtualState.chosen = leg.target;
            run.virtualState.chosenAdapter = leg.adapter.id;
            run.virtualState.chosenModel = leg.model;
            if (leg.tier) run.virtualState.tier = leg.tier;
            run.virtualState.latency = Math.max(0, Date.now() - run.virtualState.t0);
            run.onVirtual?.(snapshotVirtual(run.virtualState));
          }
          asked = !args.signal?.aborted;
          const relayed = await this.#timedRelay(leg, relay, args.signal);
          if (relayed) {
            this._relayNoted(run, leg, relayed, args.signal);
            if (run.virtualState) {
              run.virtualState.latency = Math.max(0, Date.now() - run.virtualState.t0);
              const snap = snapshotVirtual(run.virtualState);
              run.onVirtual?.(snap);
              yield { type: 'virtual', virtual: snap };
            }
            yield { type: 'relayed', target: leg.target };
            return;
          }
          releaseSpend();
          this.breakers.release(leg.adapter.id, run.tickets.get(leg.adapter.id));
        } catch (e) {
          releaseSpend();
          const err = this._closeLeg(run, leg, e, asked, true);
          this._breakerNote(run, leg.adapter, err, args.signal, null, leg.model);
          this._noteAccountRefusal(leg.adapter, err);
          if (args.signal?.aborted) throw err;
          if (run.virtualState) {
            recordVirtualFallback(run.virtualState, leg, err);
            run.onVirtual?.(snapshotVirtual(run.virtualState));
          }
          lastError = run.chainRoute && err.accountClosedGroup ? routeError(lastError, accountClosedError(leg.adapter.id)) : routeError(lastError, err);
          refused.push({ target: leg.target, status: err.status });
          this.log(`passthrough via ${leg.adapter.id} failed: ${truncate(e.message, 300)}`);
        }
        continue;
      }
      const st = { emitted: false, asked: false };
      let releaseSpend = () => {};
      try {
        const planned = await effortPlan(leg, args.effort);
        if (run.scope && planned.model !== leg.model) {
          const d = run.virtualState
            ? this.checkVirtualTarget(leg.adapter.id, planned.model, run.scope)
            : this.checkTarget(leg.adapter.id, planned.model, run.scope);
          if (!d.ok) throw scopeError(d.reason, leg.adapter.id);
        }
        const legEffort = planned.effort || httpEffort(leg.adapter, args);
        releaseSpend = this.reserveSpend(leg.adapter, planned.model, run.scope, this.estimateTokens(leg.adapter, planned.model, args, tools));
        run.holdSpend(releaseSpend);
        // A bridge session is the model's at an effort, whichever way the request spelled it: an
        // effort-suffixed id and the base id with the same effort are one conversation.
        const engineLeg = { ...leg, model: planned.model, effort: legEffort, target: planned.model !== leg.model ? `${leg.adapter.id}/${planned.model}` : leg.target };
        st.asked = !args.signal?.aborted;
        const events = toolEvents(engineLeg, {
          spec,
          messages: tools.messages,
          plain: args.messages,
          signal: args.signal,
          includeReasoning: args.includeReasoning,
          maxTokens: args.maxTokens || args.maxCompletionTokens || args.maxOutputTokens,
          state,
          mcp: this.toolEngines.mcp,
          log: this.log,
          caller,
          face,
          harnessId: args.harnessId,
          trace: args.trace,
        });
        yield* this._leg(engineLeg, withEffort(events, planned), run, st, { sessions: false });
        return;
      } catch (e) {
        releaseSpend();
        const err = this._closeLeg(run, leg, e, st.asked);
        if (err.scopeDenied) {
          this.breakers.release(leg.adapter.id, run.tickets.get(leg.adapter.id));
          if (chain.length === 1) throw err;
          lastError = lastError || err;
          refused.push({ target: leg.target, status: err.status });
          continue;
        }
        this._legFailed(leg, err, st, args.signal, more, run);
        // A failure that ends the route: a 409 from the bridge (another request is answering this
        // very tool result: no other leg makes a second answer to it), and the bridge's tripwire
        // (a CLI that reached for a tool of its own is a security event: the request is not moved
        // to another engine, an HTTP upstream included).
        if (err.routeEnd) throw err;
        if (run.virtualState) {
          recordVirtualFallback(run.virtualState, leg, err);
          run.onVirtual?.(snapshotVirtual(run.virtualState));
        }
        lastError = run.chainRoute && err.accountClosedGroup ? routeError(lastError, accountClosedError(leg.adapter.id)) : routeError(lastError, err);
        refused.push({ target: leg.target, status: err.status });
      }
    }
    // No leg answered with tools.
    if (spec.unsupported?.length) {
      throw lastError || heldBack || new LlmError(`"${requested}" has no leg that can take ${describeUnsupported(spec)}: only an HTTP upstream relays those (the openai wire on /v1/chat/completions, the anthropic wire on /v1/messages), and a CLI leg takes plain function tools only`, { status: 400, type: 'invalid_request_error' });
    }
    const choice = spec.choice?.mode;
    if (choice === 'required' || choice === 'named') {
      // A text answer is not what was asked for: say so, never hand one over in its place.
      throw this._toolsNotCarried(
        lastError ||
          heldBack ||
          new LlmError(`tool_choice ${choice === 'named' ? `names "${String(spec.choice.name).slice(0, 64)}"` : 'is required'}: the request needs a tool call, and no leg of "${requested}" takes tools — an HTTP upstream on the openai wire does, and so does a CLI with a toolMode (keysmith set <adapter> toolMode auto)`, {
            status: 400,
            type: 'invalid_request_error',
          }),
        run,
      );
    }
    const rest = chain.filter((_, i) => !tried.has(i));
    // Every leg could take the tools, and each one refused. Running the route again as a plain
    // completion would ask the same upstream a second time, drop the tools without a word and turn
    // a 429 into a 502: answer with what the leg said instead.
    if (!rest.length) {
      const finalErr = lastError || heldBack || new LlmError(`every leg of "${requested}" has already refused this request`, { status: 502 });
      if (run.localOnly && !args.signal?.aborted && !finalErr?.scopeDenied && finalErr?.code !== 'source_stopped') {
        throw localOnlyNoLegError(requested, finalErr?.message || 'all local legs failed', { cause: finalErr });
      }
      throw finalErr;
    }
    if (!textAllowed) {
      // tool_choice auto, and no leg that carries tools answered: the rest cannot carry them. A
      // plain completion from them would drop the tools without a word, and a client that offered
      // tools (Claude Code) breaks on a text answer it never asked for: fail out loud instead —
      // the last failure of a leg that took the tools, or a 400 naming each leg and why not.
      const passed = rest.map((l) => l.target).join(', ');
      this.log(
        refused.length
          ? `tools requested; ${refused.map((r) => `${r.target} refused (${r.status})`).join(', ')}, and the rest of "${requested}" (${passed}) cannot carry them — the request fails instead of a plain completion without them`
          : `tools requested but no leg of "${requested}" can carry them (${passed}) — the request fails instead of a plain completion without them`,
      );
      throw this._toolsNotCarried(lastError || heldBack || this._noToolLeg(requested, chain, run), run);
    }
    if (!spec.historyOnly) {
      if (refused.length) {
        // Those legs already said no to this very request: asking them again without the tools
        // spends their quota twice and can turn their refusal into a tool-less answer.
        this.log(`tools requested; ${refused.map((r) => `${r.target} refused (${r.status})`).join(', ')} — the rest of "${requested}" runs as a plain completion, without tools`);
      } else {
        this.log(`tools requested but no leg of "${requested}" takes them (an HTTP upstream on the openai wire, or a CLI with a toolMode) — running as a plain completion`);
      }
    }
    // No tool engine answers from here: a stream that opens now names none.
    if (state) state.mode = null;
    yield* this._failover(rest, args, run, lastError);
  }

  /**
   * Non-streaming convenience used by the faces when stream=false: the text, the usage (or why a
   * CLI reported none: `usageReason`), and the tool calls
   * an engine handed back for the client to run (`toolCalls`, canonical `tool_call` events), with
   * which engine answered (`toolMode`), why not the one picked first (`fallback`) and, for the MCP
   * bridge, which session answered and how it was reached (`bridge`). `relayed`:
   * an HTTP leg's answer went to the client verbatim (the face's relay wrote it), so there is
   * nothing here to write. `finishReason`: the `done` event's, how the answer ended.
   */
  async collect(opts) {
    let text = '';
    let reasoning = '';
    let usage = null;
    let effort = null;
    let sessionId = null;
    let err = null;
    let retries = 0;
    let cutAt = null;
    const toolCalls = [];
    let toolMode = null;
    let fallback = null;
    let bridge = null;
    let relayed = false;
    let leg = null;
    let legSource = null;
    let upstreamId = null;
    let virtual = null;
    let structured = null;
    let failedLegs = null;
    // How the answer ended (the first `done`): a face tells its client when the provider cut it.
    let finishReason = null;
    const skippedLegs = [];
    const onSkip = (x) => {
      skippedLegs.push(x);
      opts.onSkip?.(x);
    };
    for await (const evt of this.complete({ ...opts, onSkip }, { collecting: true })) {
      if (evt.type === 'relayed') relayed = true;
      else if (evt.type === 'leg') {
        leg = evt.leg;
        if (evt[LEG_SOURCE]) legSource = evt[LEG_SOURCE];
      } else if (evt.type === 'virtual') virtual = evt.virtual;
      else if (evt.type === 'structured') structured = { healed: !!evt.healed };
      else if (evt.type === 'failed_legs') failedLegs = evt.failedLegs;
      else if (evt.type === 'upstream' && evt.upstreamId) upstreamId = evt.upstreamId;
      else if (evt.type === 'retry') retries++;
      else if (evt.type === 'cut') cutAt = evt.tool;
      else if (evt.type === 'delta') text += evt.text;
      else if (evt.type === 'tool_call') toolCalls.push(evt);
      else if (evt.type === 'tool_mode') [toolMode, fallback, bridge] = [evt.mode || null, evt.fallback || null, evt.bridge || null];
      else if (evt.type === 'reasoning') reasoning += evt.text;
      else if (evt.type === 'usage' || evt.type === 'usage_unknown') usage = mergeReports(usage, usageOfEvent(evt));
      else if (evt.type === 'effort') effort = evt;
      else if (evt.type === 'session') sessionId = sessionId || evt.id;
      else if (evt.type === 'error') {
        err = evt;
        if (legSource) legSource = { ...legSource, attempt: evt };
      } else if (evt.type === 'done') {
        finishReason ??= evt.finishReason || null;
        if (legSource && !legSource.attempt) legSource = { ...legSource, attempt: evt };
      }
    }
    const cliFailure = leg?.kind === 'cli';
    // `discard`: the text is there, and is no answer to this request (a prompt Ollama cut, src/ollama-context.js).
    if (err?.message && (cliFailure || err.discard || !(text || toolCalls.length))) {
      const e = eventError(err, leg?.adapter || null, cliFailure || err.discard ? err.status || 502 : 502);
      if (usage) e.usage = usage;
      if (leg) e.leg = leg;
      if (upstreamId) e.upstreamId = upstreamId;
      if (virtual) e.virtualRoute = virtual;
      if (skippedLegs.length) e.skippedLegs = skippedLegs;
      throw withLegs(e, attachLegSource(legRecord(e), legSource?.adapter, e), failedLegs || []);
    }
    if (leg && legSource) attachLegSource(leg, legSource.adapter, legSource.attempt);
    return attachLegSource({ text, reasoning, usage, usageReason: usage?.reason ?? null, effort, session: sessionId, retries, cutAt, toolCalls, finishReason, toolMode, fallback, bridge, relayed, leg, upstreamId, ...(structured ? { structured } : {}), ...(failedLegs?.length ? { failedLegs } : {}), ...(virtual ? { virtual } : {}), ...(skippedLegs.length ? { skippedLegs } : {}) }, legSource?.adapter, legSource?.attempt);
  }
}

function snapshotVirtual(v) {
  if (!v) return null;
  return {
    virtual: v.virtual,
    label: v.label,
    tier: v.tier,
    chosen: v.chosen,
    target: v.chosen,
    chosenAdapter: v.chosenAdapter,
    chosenModel: v.chosenModel,
    fallbacks: [...v.fallbacks],
    fallbacksTried: [...v.fallbacks],
    fallbackDetails: v.fallbackDetails.map((d) => ({ ...d })),
    skipped: [...(v.skipped || [])],
    reason: v.reason,
    classifyMs: v.classifyMs,
    congested: v.congested,
    latency: v.latency,
    status: v.status,
    ...(v.error ? { error: v.error } : {}),
  };
}

function recordVirtualFallback(virtualState, leg, err) {
  if (!virtualState || !leg) return;
  const target = leg.target || `${leg.adapter?.id || ''}/${leg.model || ''}`;
  if (!virtualState.fallbacks.includes(target)) {
    virtualState.fallbacks.push(target);
  }
  const status = err?.status || 502;
  const detail = {
    target,
    tier: leg.tier || null,
    status,
    error: redactSecrets(err?.message || String(err)),
  };
  virtualState.fallbackDetails.push(detail);
  const summary = virtualState.fallbackDetails.map((d) => `${d.target}:${d.status}`).join(', ');
  virtualState.reason = `${virtualState.baseReason}; fallthrough (${summary})`;
}

/**
 * A leg's model and effort (src/effort.js): a CLI's checked against its catalogue, an HTTP leg's
 * as it was (its body is keysmith's own on a plain completion, the client's on the relay).
 */
async function effortPlan(leg, effort) {
  if (leg.adapter.kind !== 'cli') return { model: leg.model, effort: null };
  return resolveEffort(leg.adapter, leg.model, effort);
}

/**
 * The effort an HTTP leg is sent when keysmith writes its body: always on the uhp and traycer wires,
 * on the others only for a request of a task class (`effortOnHttp`, src/task-class.js) — without
 * one a client's effort is not sent there, as before.
 */
function httpEffort({ kind, wire }, { effort, effortOnHttp }) {
  return kind === 'http' && (effortOnHttp || wire === 'uhp' || wire === 'traycer') ? effort : null;
}

/** A leg's events with its effort in front (`{ type: 'effort', effort }`, or `ignored` and why), for the usage row. */
async function* withEffort(events, planned) {
  if (planned.effort) yield { type: 'effort', effort: planned.effort };
  else if (planned.ignored) yield { type: 'effort', ignored: planned.ignored };
  yield* events;
}

/**
 * Buffer one plain non-streamed leg's text and validate/heal it against `spec` before any delta
 * is emitted, so a 502 `invalid_output` keeps `state.emitted` false and lets `_failover` try the
 * next leg (recording this leg's usage without tripping the circuit breaker).
 */
async function* withStructuredOutput(events, spec, adapterId) {
  let seen = null;
  let seenUpstreamId = null;
  let text = '';
  let oversized = false;
  const buffered = [];
  const doneEvents = [];
  let lastEvt = null;
  try {
    for await (const evt of events) {
      lastEvt = evt;
      seen = mergeReports(seen, usageOfEvent(evt));
      if (evt.type === 'upstream' && evt.upstreamId) seenUpstreamId = evt.upstreamId;
      if (evt.type === 'error') {
        throw eventError(evt, adapterId, evt.status || 502);
      }
      if (evt.type === 'delta') {
        const chunk = typeof evt.text === 'string' ? evt.text : String(evt.text ?? '');
        if (!oversized) {
          if (text.length + chunk.length > MAX_STRUCTURED_CHARS) {
            oversized = true;
            text = '';
          } else {
            text += chunk;
          }
        }
        continue;
      }
      if (evt.type === 'done') {
        doneEvents.push(evt);
        continue;
      }
      buffered.push(evt);
    }
  } catch (e) {
    if (e && typeof e === 'object') {
      const used = mergeReports(seen, e.usage);
      if (used) e.usage = used;
      if (seenUpstreamId && !e.upstreamId) e.upstreamId = seenUpstreamId;
    }
    throw e;
  }

  const result = oversized
    ? { ok: false, reason: `output exceeds maximum size (${MAX_STRUCTURED_CHARS} characters)` }
    : enforceStructuredOutput(text, spec);
  if (!result.ok) {
    const err = new LlmError(`invalid_output: ${result.reason}`, {
      status: 502,
      type: 'invalid_output',
      provider: adapterId,
    });
    err.localFailure = true;
    err.invalidOutput = true;
    err.fallbackReason = 'invalid_output';
    if (seen) err.usage = seen;
    if (seenUpstreamId) err.upstreamId = seenUpstreamId;
    throw carryCredentials(err, doneEvents.at(-1) || lastEvt);
  }

  for (const evt of buffered) yield evt;
  yield { type: 'structured', healed: result.healed };
  yield { type: 'delta', text: result.text };
  for (const evt of doneEvents) yield evt;
}

/**
 * The answer to a request that names a paused adapter alone: a 403, not a rate limit — no
 * retry-after, because nothing is being spent and waiting does not renew a sign-in. The source
 * is named; the pause file's path is not (the operator's log has it).
 */
function pausedError(adapter) {
  return new LlmError(`adapter "${adapter.id}": this source is paused until its sign-in is renewed — its pauseFile stops its CLI from starting; remove that file once it is renewed`, {
    status: 403,
    type: 'permission_error',
    provider: adapter.id,
    retriable: false,
  });
}

/**
 * A leg of a walk with its own count of the requests its source was sent, for the usage row (`requests`):
 * the HTTP adapter raises it at its one door, where a request is let through. A CLI has none, since no source
 * limit holds it.
 */
const countedLeg = (leg) => (leg.adapter.kind === 'http' ? { ...leg, sent: { requests: 0 } } : leg);

/** What a usage row says of a leg. `sent`: its count of requests (countedLeg), still going up while the leg runs. */
export function legMetaOf(adapter, upstreamModel = '', sent = null) {
  if (!adapter) return null;
  const mapped = typeof adapter.upstreamModel === 'function' ? adapter.upstreamModel(upstreamModel) : upstreamModel;
  return {
    adapter: adapter.id,
    kind: adapter.kind,
    ...(adapter.kind === 'http' && adapter.host ? { host: adapter.host } : {}),
    account: adapter.account ?? null,
    ...(adapter.costBasis ? { costBasis: adapter.costBasis } : {}),
    model: mapped || '',
    ...(sent ? { sent } : {}),
  };
}

/**
 * The marks a tool engine puts on its failure (router.js, emulate.js, the bridge), as own fields
 * of `e`: which engine, why (`fallbackReason`), what it spent, and whether it ends the route.
 */
function engineMarks(e) {
  const out = {};
  for (const k of ['toolMode', 'fallback', 'usage', 'usageReason', 'retries', 'fallbackReason', 'noFallback', 'routeEnd']) if (e && typeof e === 'object' && e[k] != null) out[k] = e[k];
  return out;
}

/**
 * Whether an untyped failure says, by its type, that it timed out: `ETIMEDOUT`, or the
 * `TimeoutError` an `AbortSignal.timeout()` rejects with. Not a guess from its message.
 */
export function isTimeoutError(e) {
  return !!e && typeof e === 'object' && (e.code === 'ETIMEDOUT' || e.name === 'TimeoutError');
}

/** Why a leg failed, as a usage row says it, or null when no reason was marked. */
export function failureOf(e) {
  const r = e && typeof e === 'object' ? e.fallbackReason : null;
  return typeof r === 'string' && r ? r.slice(0, 40) : null;
}

/**
 * A leg's failure as an LlmError that names the leg, keeping what a tool engine marked it with (which
 * engine, and what it spent). An untyped failure takes its own status when it carries one, 504 only
 * for a failure that is typed as a timeout (`ETIMEDOUT`, a `TimeoutError`), 502 for any other upstream
 * error. Never 504 off the word "timeout" in a message: the bridge's `ready_timeout` (a CLI that did
 * not list its tools in time) is an upstream error the bridge itself reports as a 502. A relay's
 * failure (`relayed`) is the face's own, with the source's name in front.
 */
function legError({ adapter, model, sent }, e, relayed = false) {
  const message = e?.message ?? '';
  let err = e;
  if (relayed && !(e instanceof LlmError)) {
    err = new LlmError(`${adapter.id}: ${message}`, { status: /abort|timeout/i.test(message) ? 504 : 502, provider: adapter.id });
  } else if (!(e instanceof LlmError)) {
    const status = typeof e?.status === 'number' && e.status >= 400 ? e.status : isTimeoutError(e) ? 504 : /\b429\b|rate[_\s-]?limit|quota|too many requests/i.test(message) ? 429 : 502;
    err = Object.assign(new LlmError(message, { status, provider: adapter.id }), engineMarks(e));
  }
  for (const k of ['answered', 'upstreamId', 'notAsked']) if (e?.[k] && !err[k]) err[k] = e[k];
  err.leg = { ...(e?.leg || legMetaOf(adapter, model)), ...(sent ? { sent } : {}) };
  return carryCredentials(err, e);
}

/**
 * A leg that did not answer, as the usage row reads it (src/leg-usage.js settleRow): its source, its
 * status, and what it spent. Names and numbers only, never a message, which can quote the model's reply.
 */
function legRecord(err, target = null) {
  const { model: upstreamModel = '', sent, ...meta } = err.leg || {};
  const failure = failureOf(err);
  return {
    target,
    ...meta,
    upstreamModel,
    ...(err.toolMode ? { toolMode: err.toolMode } : {}),
    status: err.status,
    ...(failure ? { failure } : {}),
    ...(err.fallback ? { fallback: err.fallback } : {}),
    ...(err.retries ? { retries: err.retries } : {}),
    ...(sent ? { requests: sent.requests } : {}),
    ...(err.upstreamId ? { upstreamId: err.upstreamId } : {}),
    ...(err.answered ? { answered: true } : {}),
    usage: usageOf(err.usage),
  };
}

/**
 * The error that ends a request, with the legs it tried: `legs.last` is the one it ended on, `asked`
 * whether its source was, `failed` those asked before it. `usage` is then the sum of all that were asked.
 */
function withLegs(err, last, failed, asked = true) {
  if (!err || typeof err !== 'object') return err;
  err.legs = { last, asked, failed };
  if (failed.length) err.usage = (asked ? [...failed, last] : failed).reduce((sum, x) => sumUsage(sum, x.usage ?? unknownUsage()), null);
  return err;
}

/** A request the key's scope does not cover: 403, marked so the usage log says `denied`. */
export function scopeError(reason, _adapterId) {
  const e = new LlmError(reason, { status: 403, type: 'permission_error', provider: null });
  e.scopeDenied = true;
  return e;
}

/** Why an adapter never answers through an alias, in one clause. */
export function keptOutOfAliases(id, adapter) {
  return adapter.unsafeTools
    ? `adapter "${id}" can run commands and edit files (unsafeTools), so it is never an alias leg`
    : `adapter "${id}" is explicit-only: it answers a request that names it, never an alias leg`;
}

/**
 * Whether `routing.order: "latency"` leaves a leg where it was declared: a leg keysmith asks to cache
 * the prompt, and, with tools, one that holds the loop's own state (an MCP bridge session, a
 * provider's thought signatures), which the next turn has to find in the same place.
 */
function keepsPlace(adapter, hasTools) {
  if (adapter.promptCache?.mode === 'on') return true;
  return hasTools && (!!adapter.thoughtSignatures || (adapter.kind === 'cli' && (adapter.toolMode === 'mcp' || adapter.toolMode === 'auto')));
}

function hasNonZeroPriceRate(rate) {
  if (!rate || typeof rate !== 'object') return false;
  for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h']) {
    const n = Number(rate[field]);
    if (Number.isFinite(n) && n > 0) return true;
  }
  return false;
}

/** The entries of a source's `models` that are objects, each with its `id` (the field is a list, or an object by id). */
function modelEntries(raw) {
  const models = raw?.models;
  if (Array.isArray(models)) return models.filter(configObject);
  return configObject(models) ? Object.entries(models).filter(([, m]) => configObject(m)).map(([id, m]) => ({ ...m, id })) : [];
}

/** Whether a source's own `models` entry says the model costs money. */
function entryPriced(entry) {
  return entry?.free === false || hasNonZeroPriceRate(entry?.pricing) || Number(entry?.input) > 0 || Number(entry?.output) > 0;
}

/**
 * Whether the config, or what keysmith knows of the source, calls every request to it paid: `paid`,
 * `reportsCost`, a paid entry in SOURCE_FACTS, or a `costBasis` of `paid` or `metered`. `metered`
 * counts only as written in the config: a loaded HTTP adapter has it by default, a local server too.
 */
function markedPaid(cfg, adapter) {
  const raw = own(cfg?.adapters, adapter.id) ? cfg.adapters[adapter.id] : null;
  const paidFacts = [adapter.id, raw?.profile].some((name) => own(SOURCE_FACTS, name) && SOURCE_FACTS[name].paid === true);
  return raw?.paid === true || raw?.reportsCost === true || adapter.reportsCost === true || paidFacts
    || adapter.costBasis === 'paid' || raw?.costBasis === 'paid' || raw?.costBasis === 'metered';
}

/**
 * Whether a request to `adapter` can cost money, for a shutoff file that cannot be read
 * (src/closed-sources.js). A source the config marks as paid (markedPaid), or has a price above 0
 * for, can, whatever its kind. For the rest it is decided from what the adapter is and where it
 * sends, never from the config saying it costs nothing (`costBasis`, a price of 0, `freeOnly`):
 *  - a CLI: no — it runs here, on its own sign-in;
 *  - an HTTP source or a decision runtime: yes, unless it is a keyless server on this machine — a
 *    loopback `baseUrl`, no credential of any kind, and no protocol or profile known to forward
 *    (checkLocalOnlyLeg, the test a `--local-only` alias leg passes);
 *  - anything else: yes.
 * A field can only add to the risk (a price, `relays: true`), never take it away.
 */
export function canSpend(cfg, adapter) {
  if (!adapter) return true;
  const raw = own(cfg?.adapters, adapter.id) ? cfg.adapters[adapter.id] : null;
  if (markedPaid(cfg, adapter) || pricesNaming(cfg?.pricing, adapter.id).some(hasNonZeroPriceRate) || modelEntries(raw).some(entryPriced)) return true;
  if (adapter.kind === 'cli') return false;
  const wire = adapter.wire || raw?.wire; // a decision adapter carries no wire of its own
  if (wire === 'uhp' || wire === 'traycer') return true;
  if (adapter.kind === 'decision') {
    if (raw?.relays === true || relayProfileFor(adapter.id, raw || { baseUrl: adapter.baseUrl })) return true;
    const credential = adapter._apiKey || raw?.apiKey || raw?.key || raw?.apiKeyEnv || headerSecrets(adapter.headers).length;
    return !isLoopbackUrl(adapter.baseUrl) || !!credential;
  }
  if (adapter.kind !== 'http') return true;
  return !checkLocalOnlyLeg(cfg, adapter.id, { adapters: new Map([[adapter.id, adapter]]) }).ok;
}

/**
 * Validate whether `leg` (`<adapter>/<model>` or `<adapter>`) is strictly eligible for a
 * `localOnly` alias (first hop only):
 *  - HTTP adapter only (CLI and decision adapters are rejected)
 *  - `baseUrl` is a loopback address (`127.0.0.1`, `localhost`, `::1`)
 *  - not a known forwarding profile (`relays: true`, e.g. `harnessrouter`)
 *  - no API key configured (`apiKey` / `key`, `apiKeyEnv`, or secret header)
 *  - zero cost in the pricing table (and no non-zero per-model pricing / paid costBasis)
 * Returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export function checkLocalOnlyLeg(cfg, leg, { adapters = null } = {}) {
  if (typeof leg !== 'string' || !leg.trim() || /\s/.test(leg)) {
    return { ok: false, reason: 'invalid leg target' };
  }
  const slash = leg.indexOf('/');
  const adapterId = slash < 0 ? leg : leg.slice(0, slash);
  const model = slash < 0 ? '' : leg.slice(slash + 1);
  const raw = own(cfg?.adapters, adapterId) ? cfg.adapters[adapterId] : null;
  const loaded = adapters?.get?.(adapterId) || null;
  if (!raw && !loaded) {
    return { ok: false, reason: `adapter "${adapterId}" is not configured (cannot verify local-only guarantee)` };
  }
  const kind = loaded?.kind || (raw ? kindOf(raw) : null);
  if (kind === 'cli') {
    return { ok: false, reason: `adapter "${adapterId}" is a CLI adapter (CLI adapters are not allowed in local-only aliases)` };
  }
  if (kind !== 'http') {
    return { ok: false, reason: `adapter "${adapterId}" is a ${kind || 'non-http'} adapter (local-only legs must be HTTP adapters)` };
  }
  const baseUrl = loaded?.baseUrl || raw?.baseUrl || raw?.url || '';
  if (!isLoopbackUrl(baseUrl)) {
    return { ok: false, reason: `baseUrl "${baseUrl || '(missing)'}" is not a loopback address (expected 127.0.0.1, localhost, or ::1)` };
  }
  const profile = relayProfileFor(adapterId, raw || { baseUrl });
  if (profile || raw?.relays === true) {
    const profileName =
      (profile && Object.entries(HTTP_PROFILES).find(([, p]) => p === profile)?.[0]) || adapterId;
    return {
      ok: false,
      reason: `adapter "${adapterId}" is a known forwarding profile (${profileName}): a loopback address can relay to a remote paid provider (local-only checks the first hop only); point this leg at the local inference server itself (for example ollama or vllm on 127.0.0.1), or drop --local-only for this alias`,
    };
  }
  const rawKey = raw?._rawKeyRef ?? raw?.apiKey ?? raw?.key;
  const hasRawKey = rawKey != null && rawKey !== false && rawKey !== '';
  const hasLoadedKey = loaded?._apiKey != null && loaded._apiKey !== false && loaded._apiKey !== '';
  const hasKeyEnv = Boolean((raw?.apiKeyEnv && String(raw.apiKeyEnv).trim()) || (loaded?.apiKeyEnv && String(loaded.apiKeyEnv).trim()));
  const hasAuthHeader = headerSecrets(raw?.headers).length > 0 || headerSecrets(loaded?.headers).length > 0;
  if (hasRawKey || hasLoadedKey || hasKeyEnv || hasAuthHeader) {
    return { ok: false, reason: `adapter "${adapterId}" has an API key configured (local-only legs must not use an API key)` };
  }
  if (markedPaid(cfg, { id: adapterId, reportsCost: loaded?.reportsCost, costBasis: loaded?.costBasis })) {
    return { ok: false, reason: `adapter "${adapterId}" is marked as paid, or reports what a request costs (local-only legs must have 0 cost)` };
  }
  const effectiveModel = model || loaded?.defaultModel || raw?.defaultModel || '';
  const mappedModel =
    typeof loaded?.upstreamModel === 'function'
      ? loaded.upstreamModel(effectiveModel)
      : raw?.modelMap && effectiveModel && own(raw.modelMap, effectiveModel)
        ? raw.modelMap[effectiveModel]
        : effectiveModel;
  const rawModelObj = Array.isArray(raw?.models)
    ? raw.models.find((m) => m && typeof m === 'object' && m.id === effectiveModel)
    : raw?.models && typeof raw.models === 'object' && effectiveModel && own(raw.models, effectiveModel)
      ? raw.models[effectiveModel]
      : null;
  if (entryPriced(rawModelObj)) {
    return { ok: false, reason: 'has non-zero price in pricing table (local-only legs must have 0 cost)' };
  }
  const rate = effectiveModel
    ? matchPrice(cfg?.pricing, adapterId, effectiveModel, { upstreamModel: mappedModel || null, anyAdapter: false })
    : null;
  if (hasNonZeroPriceRate(rate)) {
    return { ok: false, reason: 'has non-zero price in pricing table (local-only legs must have 0 cost)' };
  }
  return { ok: true };
}

/** Terminal 503 error when a `localOnly` alias has no working local leg. */
export function localOnlyNoLegError(alias, detail = '', { cause = null } = {}) {
  const suffix = detail ? ` (${truncate(detail, 240)})` : '';
  const err = new LlmError(`local_only_no_leg: alias "${alias}" has no available local leg${suffix}`, {
    status: 503,
    type: 'local_only_no_leg',
    code: 'local_only_no_leg',
    provider: null,
  });
  if (cause) err.cause = cause;
  if (cause?.leg) err.leg = cause.leg;
  return err;
}

/** Format the human-readable output of `keysmith route explain <virtualModel|alias> "<prompt>"`. */
export function formatRouteExplain(explanation) {
  if (explanation?.kind === 'alias' || explanation?.alias) {
    const lines = [];
    lines.push(`alias:         ${explanation.alias}`);
    lines.push(`localOnly:     ${explanation.localOnly ? 'true' : 'false'}`);
    lines.push(`prompt:        ${JSON.stringify(explanation.prompt ?? '')}`);
    lines.push(`chosen:        ${explanation.chosen || '(none)'}`);
    lines.push(`fallbacks:     ${explanation.fallbacks?.length ? explanation.fallbacks.join(' -> ') : '(none)'}`);
    if (explanation.skippedLegs?.length) {
      lines.push(`skipped:       ${explanation.skippedLegs.map((s) => `${s.target} (${s.reason})`).join('; ')}`);
    } else if (explanation.skipped?.length) {
      lines.push(`skipped:       ${explanation.skipped.join(', ')}`);
    } else {
      lines.push('skipped:       (none)');
    }
    if (explanation.quotaSkipped?.length) {
      lines.push(`quotaSkipped:  ${explanation.quotaSkipped.map((q) => `${q.target} (${q.reason})`).join('; ')}`);
    }
    if (explanation.order) lines.push(`order:         ${orderText(explanation.order)}`);
    if (explanation.error) {
      lines.push(`error:         ${explanation.error}`);
    }
    lines.push(`latency:       ${explanation.latency}ms (dry-run; target not called)`);
    return lines.join('\n');
  }
  return formatVirtualRouteExplain(explanation);
}

/**
 * The adapter a config entry builds, built the way the gateway builds it — or the error that
 * would keep it from loading (a malformed `modelParams`, an auto-approving argv, a missing
 * `baseUrl`, a `workspaceFiles` path that leaves its cwd). Credentials are not resolved: a key
 * this shell cannot see may well be visible to the gateway, and that is `doctor`'s question.
 */
export function checkAdapter(id, raw) {
  const cfg = adapterConfig(id, raw);
  cfg._rawKeyRef = cfg.apiKey ?? cfg.key ?? null;
  cfg._apiKey = null;
  delete cfg.key;
  const kind = kindOf(cfg);
  if (kind === 'http' && raw?.baseUrl) checkHttpAdapterPolicy(id, { ...raw, _rawKeyRef: cfg._rawKeyRef });
  return kind === 'cli' ? new CliAdapter(id, cfg) : kind === 'decision' ? new DecisionAdapter(id, cfg) : new HttpAdapter(id, cfg);
}

function adapterOf(target) {
  const i = String(target).indexOf('/');
  return i < 0 ? target : target.slice(0, i);
}

function modelOf(target) {
  const i = String(target).indexOf('/');
  return i < 0 ? '' : target.slice(i + 1);
}

/**
 * The model ids we can check a leg against without touching the network: the `models`
 * the adapter was given in its config, or the catalogue it last actually read (a CLI's
 * `--list-models`, upstream `/models`) while that read is still fresh.
 * Returns null when neither exists — startup, before any listing has been asked for.
 */
function knownModels(adapter) {
  // An effort-suffixed id (`gpt-6-astra-xhigh`) is the catalogue's too, on a CLI that takes an effort.
  const withEfforts = (list) => list.flatMap((m) => [typeof m === 'string' ? m : m?.id, ...(adapter.takesEffort && m && typeof m === 'object' ? suffixedIds(list, m).map((x) => x.id) : [])]).filter(Boolean);
  const declared = adapter._declared ?? adapter.declaredModels ?? null;
  if (Array.isArray(declared)) {
    const ids = withEfforts(declared);
    if (ids.length) return { ids, from: 'declared models' };
  } else if (declared && typeof declared === 'object' && Object.keys(declared).length) {
    return { ids: Object.keys(declared), from: 'declared models' };
  }
  const cached = adapter._modelCache;
  if (Array.isArray(cached?.list) && cached.list.length && Date.now() - (cached.at || 0) < 600_000) {
    return { ids: withEfforts(cached.list), from: 'last-read model list' };
  }
  return null;
}

function newSessionId() {
  return 'kss_' + randomUUID().replace(/-/g, '').slice(0, 20);
}

function adapterConfig(id, raw) {
  const error = dataPolicyError(raw?.dataPolicy);
  if (error) throw new Error(`adapter "${id}": ${error}`);
  return { ...raw };
}

/**
 * Turn a config entry into adapter constructor args:
 *  - resolves the `apiKey` secret reference onto `_apiKey` (never logged)
 *  - accepts `key: "..."` as a shorter alias for `apiKey`
 * An error over a reference that cannot be read is marked `sourceBroken` (src/circuit-breaker.js).
 */
export function prepareAdapter(id, raw) {
  const unreadable = (message) => Object.assign(new Error(message), { sourceBroken: true });
  const cfg = adapterConfig(id, raw);
  const ref = cfg.apiKey ?? cfg.key ?? null;
  cfg._rawKeyRef = ref;
  if (kindOf(cfg) === 'http' && cfg.baseUrl) {
    checkHttpAdapterPolicy(id, cfg);
  }
  delete cfg.key;
  if (ref == null || ref === false) {
    cfg._apiKey = null;
  } else if (cfg._apiKeyResolved) {
    cfg._apiKey = cfg._apiKey ?? ref;
  } else {
    let resolved = null;
    try {
      resolved = resolveSecret(ref);
    } catch (e) {
      throw unreadable(`apiKey reference: ${e.message}`);
    }
    if (!resolved && cfg.apiKeyEnv) {
      resolved = process.env[cfg.apiKeyEnv] || null;
    }
    if (!resolved) {
      const hint = typeof ref === 'string' && ref.startsWith('{env:') ? ` (env ${ref.slice(5, -1)} is unset)` : ` (${ref})`;
      throw unreadable(`no credentials${hint}`);
    }
    cfg._apiKey = resolved;
  }
  // Header values may be references too ({env:…}, {file:…}, {exec:…}): resolved here, so a private
  // value (an organization id) lives in the local config or environment, not in a profile. A
  // reference that resolves to nothing leaves its header off the request.
  if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
    const headers = {};
    for (const [name, value] of Object.entries(cfg.headers)) {
      if (typeof value === 'string' && /^\{\w+:[\s\S]*\}$/.test(value)) {
        let r = null;
        try { r = resolveSecret(value); } catch (e) { throw unreadable(`header ${name}: ${e.message}`); }
        if (r) headers[name] = r;
      } else headers[name] = value;
    }
    cfg.headers = headers;
  }
  if (cfg.apiKeyEnv && !cfg._apiKey) cfg._apiKey = process.env[cfg.apiKeyEnv] || null;
  if (cfg.kind === 'cli' && !which(cfg.bin || id)) cfg._missingBin = cfg.bin || id;
  return cfg;
}

function countPromptChars(val) {
  if (val == null) return 0;
  if (typeof val === 'string') return val.length;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val).length;
  if (Array.isArray(val)) {
    let n = 0;
    for (const item of val) n += countPromptChars(item);
    return n;
  }
  if (typeof val === 'object') {
    let n = 0;
    for (const [k, v] of Object.entries(val)) {
      if (k === 'data' && typeof v === 'string' && v.length > 4096) {
        n += Math.min(v.length, 4096);
      } else {
        n += countPromptChars(v);
      }
    }
    return n;
  }
  return 0;
}
