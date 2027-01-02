import { isDeepStrictEqual } from 'node:util';
import { LlmError, REQUEST_FAULTS, carryCredentials, markCredentials, sameCredentials } from './util.js';
import { ThoughtSignatures, limitsFrom } from './thought-signatures.js';
import { readAnswerType } from './answer-type.js';
import { callerLeft, watchRequest } from './request-left.js';
import { redactSecrets } from './redact.js';
import { checkMedia, hasMedia, upstreamMessages } from './media.js';
import { checkMaxTools } from './tools/router.js';
import { credentialAccount, hostOf } from './usage.js';
import { fromFrame, fromProvider, mergeReports, unknownUsage } from './leg-usage.js';
import { usageEvent as eventOfUsage } from './parsers.js';
import { accountClosedError, catalogueLimitError, discoveredPath, isAccountRefusal, readDiscovered } from './catalogue.js';
import { dataDir } from './config.js';
import { cachePlanScope, checkPromptCache, planCache } from './prompt-cache.js';
import { getProfile, isLoopbackUrl, resolveHttpHealthTarget } from './profiles.js';
import { noteRateLimits } from './ratelimits.js';
import { OllamaContext, checkModelCheck, isOllama } from './ollama-context.js';

export const DEFAULT_HEALTH_TIMEOUT_MS = 15_000;

/** How long a model listing waits for its source's client to renew a refused key: every other source's list waits with it. */
const LIST_RENEW_WAIT_MS = 3_000;
/** How long a failed model listing answers for the next ones, once there is an earlier list to show. */
const MODELS_RETRY_MS = 30_000;

const UHP_TOOL_MODES = ['off', 'emulate', 'uhp', 'auto'];

/**
 * Talk to an HTTP upstream that already speaks a chat API and translate its stream
 * into canonical keysmith events.
 *
 * Wires:
 *   openai     POST {base}/chat/completions  — OpenAI, evren, Ollama, OpenRouter, vLLM, GitHub Copilot…
 *   anthropic  POST {base}/messages          — Claude Messages API and clones
 *   uhp        POST {base}/responses         — Unified Harness Protocol (HarnessRouter CE / Cloud, Keysmith UHP)
 *   traycer    GET  {base}/api/traycer/models & POST {base}/inference/{anthropic/messages,openai/responses,{xai,meta,openrouter}/chat/completions}
 */
const SECRET_REF_RE = /^\{(exec|file|env|json|dotenv):\s*\S[\s\S]*\}$/;

/**
 * An adapter's whole-number option: the default when unset, and the default with one warning
 * when the value is not a whole number at least `min` (0 for timeoutRetries). Never a throw:
 * a typo in one timer option must not keep an otherwise working adapter from loading.
 */
function intOption(id, name, value, { min = 1, fallback }) {
  if (value === undefined || value === null) return fallback;
  if (Number.isInteger(value) && value >= min) return value;
  const want = min === 0 ? '0 or a positive integer' : 'a positive integer';
  process.stderr.write(`keysmith: adapter "${id}": ${name} must be ${want} — got ${JSON.stringify(value)}, using ${fallback}\n`);
  return fallback;
}

/**
 * The three limits of a streamed answer (FAB-4125): `budgetMs` until it begins, `idleMs` of
 * silence once it did, and `maxMs` in all. `abort(err)` is called once, with an error naming the
 * limit that fired. One clock for the translated answer (`chatStream`) and both verbatim relays.
 */
function createStreamClock({ budgetMs, idleMs, maxMs, abort }) {
  const limitMs = { budget: budgetMs, idle: idleMs, max: maxMs };
  let kind = null;
  let began = false;
  const timers = {};
  const clear = () => {
    for (const k of Object.keys(timers)) clearTimeout(timers[k]);
  };
  const arm = (k) => {
    clearTimeout(timers[k]);
    timers[k] = setTimeout(() => {
      kind = k;
      clear();
      abort(clock.error());
    }, limitMs[k]);
    timers[k].unref?.();
  };
  const clock = {
    /** The limit that fired (`budget`, `idle`, `max`), or null. */
    get kind() {
      return kind;
    },
    error: () => Object.assign(new Error(`timeout after ${limitMs[kind]}ms (${kind} limit)`), { name: 'TimeoutError', code: 'ETIMEDOUT', limit: kind }),
    /** The answer began: from here on it is timed by its silence. */
    begin() {
      if (began || kind) return;
      began = true;
      clearTimeout(timers.budget);
      arm('idle');
    },
    /** A sign of life; it counts for nothing before the answer began. */
    note() {
      if (began && !kind) arm('idle');
    },
    clear,
  };
  arm('budget');
  arm('max');
  return clock;
}

/** `res` marked with `attempt`; an answer that is no JSON fails `json()` with the mark too. */
function markJson(res, attempt) {
  const readJson = res.json?.bind(res);
  if (readJson && Object.isExtensible(res)) {
    Object.defineProperty(res, 'json', { value: () => readJson().catch((e) => { throw markCredentials(e, attempt); }), configurable: true, writable: true });
  }
  return markCredentials(res, attempt);
}

/**
 * `res` marked with `attempt`, with its body wrapped once so every read error (`text()`,
 * `arrayBuffer()`, `json()`, iteration, `pipeThrough()`) carries `attempt` too, keeping
 * status, headers, statusText and `url`, backpressure (`highWaterMark: 0`) and upstream cancel.
 */
function markResponse(res, attempt) {
  if (!res || typeof res !== 'object') return res;
  const upstream = res.body;
  if (!upstream || typeof upstream.getReader !== 'function' || upstream.locked || res.status < 200 || res.status > 599 || [204, 205, 304].includes(res.status)) {
    return markJson(res, attempt);
  }
  let reader = null;
  let cancelled = false;
  const body = new ReadableStream(
    {
      async pull(controller) {
        try {
          if (!reader) reader = upstream.getReader();
          const { done, value } = await reader.read();
          if (cancelled) return;
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (e) {
          if (!cancelled) controller.error(markCredentials(e, attempt));
        }
      },
      cancel(reason) {
        cancelled = true;
        return reader ? reader.cancel(reason) : upstream.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
  const wrapped = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  if (res.url) Object.defineProperty(wrapped, 'url', { value: res.url, configurable: true });
  return markJson(wrapped, attempt);
}

/**
 * `res` with every chunk of its body shown to `onChunk` before it is passed on unchanged.
 * `onDone` runs when the body ended by itself, `onEnd` on every end: done, broken or dropped.
 */
function watchBody(res, { onChunk, onDone = () => {}, onEnd = () => {} }) {
  const body = res.body.pipeThrough(
    new TransformStream({
      transform(chunk, controller) {
        onChunk(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        onDone();
        onEnd();
      },
      cancel: onEnd,
    }),
  );
  const wrapped = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  if (res.url) Object.defineProperty(wrapped, 'url', { value: res.url, configurable: true });
  return carryCredentials(wrapped, res);
}

/**
 * Enforce adapter-level isolation policies (`loopbackOnly`, `apiKeyRefOnly`) from the adapter
 * config or its built-in profile by id. Never relies on hostname matching (which would fail
 * if `baseUrl` were repointed to a remote host).
 */
export function checkHttpAdapterPolicy(id, cfg = {}) {
  const byId = id ? getProfile(id) : null;
  const loopbackOnly = cfg.loopbackOnly === true || byId?.loopbackOnly === true;
  const apiKeyRefOnly = cfg.apiKeyRefOnly === true || byId?.apiKeyRefOnly === true;

  if (loopbackOnly) {
    const baseUrl = String(cfg.baseUrl || cfg.url || '').replace(/\/+$/, '');
    let ok = isLoopbackUrl(baseUrl);
    if (ok) {
      try {
        const u = new URL(baseUrl.trim());
        if (u.username || u.password) ok = false;
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      throw new Error(`adapter "${id}": baseUrl must be a loopback address (127.0.0.1, localhost, or ::1), got "${baseUrl}"`);
    }
  }

  if (apiKeyRefOnly) {
    for (const v of [cfg._rawKeyRef, cfg.apiKey, cfg.key]) {
      if (v === undefined || v === null || v === false) continue;
      if (typeof v !== 'string' || !SECRET_REF_RE.test(v)) {
        throw new Error(`adapter "${id}": apiKey must be a secret reference (Keychain {exec:...} or {file:...}), never a literal value in config`);
      }
    }
  }

  return { loopbackOnly, apiKeyRefOnly };
}

export class HttpAdapter {
  constructor(id, cfg, { warnPromptCache = true } = {}) {
    this.id = id;
    this.kind = 'http';
    this.wire = cfg.wire || 'openai';
    this.baseUrl = (cfg.baseUrl || '').replace(/\/+$/, '');
    if (!this.baseUrl) throw new Error(`adapter "${id}": baseUrl is required`);
    const { loopbackOnly, apiKeyRefOnly } = checkHttpAdapterPolicy(id, cfg);
    this.loopbackOnly = loopbackOnly;
    this.apiKeyRefOnly = apiKeyRefOnly;
    this.host = hostOf(this.baseUrl);
    this.account = credentialAccount(cfg);
    this.headers = cfg.headers || {};
    this.timeoutMs = cfg.timeoutMs ?? 120_000;
    // A streamed answer is timed by silence after its first event, not by its whole length:
    // `timeoutMs` stays the budget until that event, then `streamIdleMs` between events, and
    // `streamMaxMs` is the hard ceiling for one that keeps trickling (FAB-4125).
    this.streamIdleMs = intOption(id, 'streamIdleMs', cfg.streamIdleMs, { fallback: this.timeoutMs });
    this.streamMaxMs = intOption(id, 'streamMaxMs', cfg.streamMaxMs, { fallback: 1_800_000 });
    this.timeoutRetries = intOption(id, 'timeoutRetries', cfg.timeoutRetries, { min: 0, fallback: 1 });
    this.priority = cfg.priority ?? 100;
    this.disabled = !!cfg.disabled;
    this.freeOnly = cfg.freeOnly === true;
    this.modelsOnly = cfg.modelsOnly === true; // only the ids in `models` may be asked for: the guard where /models has no price
    this.limiter = null; // set by the gateway when a catalogue is configured
    this.modelMap = cfg.modelMap && typeof cfg.modelMap === 'object' && !Array.isArray(cfg.modelMap) ? cfg.modelMap : {};
    this._apiKey = cfg._apiKey ?? null;
    this.credentials = 0; // raised by takeKey whenever the key or a header really changes
    this.renewKey = null; // set by the gateway: `(refusedKey) => a newer key, or null` (src/live-keys.js)
    this.refreshKeys = null; // set by the gateway: re-read changed key/header files without running a renewer
    this.accountLeft = null; // set by the gateway: whether this instance was replaced over another account or address
    this.signIn = null; // what its owner runs to sign in again, when keysmith knows it
    this.keyHeld = null; // why the newer key in its file is not taken (Gateway.refreshKeys)
    this.loginRefused = null; // `{ at, status }` while the provider answers 401 to this source's key
    this.outOfCredit = null; // the same while it answers 402 to a model request: a model list costs nothing and says nothing of it
    this._declared = cfg.models;
    // Google lists `models/gemini-3.8-flash` and answers to `gemini-3.8-flash`: the listing
    // drops the prefix, so the catalogue, alias checks and requests all use the short id.
    this.stripModelPrefix = typeof cfg.stripModelPrefix === 'string' ? cfg.stripModelPrefix : null;
    this._lastModels = null; // `{ at, list }`, the last list that was read, however old: never proof that the source works
    this._modelsFailed = null; // `{ at, err }`, the listing that failed last, until one succeeds
    this._modelCache = null; // same 10-minute shape as CliAdapter's, so /v1/models does not refetch every provider on every poll
    this._traycerModels = null; // Map<modelId, { provider, upstreamModelId, efforts, defaultEffort }>
    this.defaultModel = cfg.defaultModel || null;
    this.note = cfg.note || null;
    // The upstream's own `usage.cost` (USD) is the request's cost, in place of tokens x a price table.
    this.reportsCost = cfg.reportsCost === true;
    this.costBasis = cfg.costBasis || (this.wire === 'traycer' ? 'subscription' : 'metered');
    // Answers only a request that names it: never an alias leg, never probed (Gateway.resolve).
    this.explicitOnly = !!cfg.explicitOnly;
    this.unsafeTools = false;
    this.harnessId = typeof cfg.harnessId === 'string' && cfg.harnessId.trim() ? cfg.harnessId.trim() : null;
    this.backend = typeof cfg.backend === 'string' && cfg.backend.trim() ? cfg.backend.trim() : null;
    this.uhpVersion = typeof cfg.uhpVersion === 'string' && cfg.uhpVersion.trim() ? cfg.uhpVersion.trim() : '2026-10-19';
    if (this.wire === 'uhp' || this.wire === 'traycer') {
      const mode = cfg.toolMode ?? 'auto';
      if (!UHP_TOOL_MODES.includes(mode)) {
        throw new Error(`adapter "${id}": toolMode on the ${this.wire} wire must be one of ${UHP_TOOL_MODES.join(', ')} — got ${JSON.stringify(mode)}`);
      }
      this.toolMode = mode;
      this.maxPromptChars = cfg.maxPromptChars ?? 500_000;
      this.maxTools = checkMaxTools(id, cfg.maxTools);
      this._uhpToolsIgnored = false;
    } else {
      // An HTTP upstream takes tools one way: verbatim (the chat face's relay). toolMode is a CLI's.
      if (cfg.toolMode != null && cfg.toolMode !== 'off') {
        throw new Error(`adapter "${id}": toolMode is a CLI adapter's field — an HTTP upstream on the openai wire is handed tool requests verbatim`);
      }
      // Accepted and validated so one config template can carry it, though verbatim HTTP relays have no per-leg tool-count limit.
      if (cfg.maxTools !== undefined) checkMaxTools(id, cfg.maxTools);
      this.toolMode = 'off';
    }
    // The Kiro credit guard reads a Kiro plan through kiro-cli (src/credit-guard.js): on an HTTP
    // upstream the key would guard nothing, and say nothing about it.
    if (cfg.creditGuardThreshold !== undefined && cfg.creditGuardThreshold !== null) {
      throw new Error(`adapter "${id}": creditGuardThreshold guards a Kiro plan, read through kiro-cli — an HTTP upstream has none (its spend is capped by limits.spend)`);
    }
    this.creditGuard = null;
    // Request fields sent with one upstream model unless the client set them itself:
    // `{ "gemini-4-argon": { "reasoning_effort": "high" } }`, `"*"` for every model.
    this.modelParams = checkModelParams(id, cfg.modelParams);
    // Gemini 3 (the `google` profile): signatures its function calls carry, kept for the
    // clients that drop them — see thought-signatures.js. `true`, or the store's limits. The
    // Gateway hands every adapter on one upstream URL the same store; alone, it has its own.
    const ts = cfg.thoughtSignatures;
    this.thoughtSignatures = ts ? cfg._signatureStore || new ThoughtSignatures(limitsFrom(ts)) : null;
    // The media this upstream takes (`media`, `vision: true` for images): a user turn that carries
    // some goes up as a content array in the wire's own shapes (src/media.js). Any other upstream
    // is handed the text, each item a label: `[image omitted by keysmith]`.
    const { kinds, limits } = checkMedia(id, cfg, { wire: this.wire, where: this.wire === 'uhp' ? 'on the uhp wire' : 'on the anthropic wire' });
    this.media = kinds;
    this.vision = kinds.includes('image');
    this.mediaOpts = { adapterId: id, wire: this.wire, kinds, limits, fetchUrls: cfg._fetchMedia !== false };
    // Headers sent only with a request that carries media up: Copilot's clients send
    // `copilot-vision-request: true` with an image.
    this.mediaHeaders = checkHeaders(id, 'mediaHeaders', cfg.mediaHeaders);
    if (cfg.streamUsage != null && typeof cfg.streamUsage !== 'boolean') {
      throw new Error(`adapter "${id}": streamUsage must be true or false`);
    }
    this.streamUsage = cfg.streamUsage !== false;
    // Prompt caching (src/prompt-cache.js): off unless set; only the anthropic wire carries cache_control.
    this.promptCache = checkPromptCache(id, cfg.promptCache);
    this.cacheStats = { requests: 0, breakpoints: 0, estTokens: 0 };
    if (warnPromptCache && this.promptCache && this.wire !== 'anthropic') {
      process.stderr.write(`keysmith: adapter "${id}" sets promptCache but its wire is ${this.wire}: only the anthropic wire carries cache_control, so nothing is cached (switch its wire to "anthropic")\n`);
    }
    if (cfg.healthPath != null) {
      if (typeof cfg.healthPath !== 'string' || !cfg.healthPath.startsWith('/') || /\s/.test(cfg.healthPath)) {
        throw new Error(`adapter "${id}": healthPath must be a path starting with "/" (e.g. "/health")`);
      }
    }
    this.healthPath = cfg.healthPath ?? null;
    if (cfg.health != null) {
      if (
        typeof cfg.health !== 'object' ||
        Array.isArray(cfg.health) ||
        typeof cfg.health.path !== 'string' ||
        !cfg.health.path.startsWith('/') ||
        /\s/.test(cfg.health.path) ||
        (cfg.health.method != null && cfg.health.method !== 'GET')
      ) {
        throw new Error(`adapter "${id}": health must be { path: "/...", method?: "GET", origin?: boolean }`);
      }
    }
    this.health = cfg.health ?? null;
    this.profile = typeof cfg.profile === 'string' && cfg.profile.trim() ? cfg.profile.trim() : null;
    if (cfg.live === false) {
      this.live = false;
    } else if (cfg.live == null) {
      this.live = null;
    } else {
      if (typeof cfg.live !== 'object' || Array.isArray(cfg.live)) {
        throw new Error(`adapter "${id}": live must be false or { url: "wss://...", path: "/ws/..." }`);
      }
      const url = validateLiveUrl(cfg.live.url, id, 'live.url');
      if (typeof cfg.live.path !== 'string' || !cfg.live.path.startsWith('/') || /\s/.test(cfg.live.path)) {
        throw new Error(`adapter "${id}": live.path must be a path starting with "/"`);
      }
      this.live = { url, path: cfg.live.path.trim() };
    }
    this.liveUrl = cfg.liveUrl == null ? null : validateLiveUrl(cfg.liveUrl, id, 'liveUrl');
    // Ollama cuts a prompt longer than the model's context and answers 200 (src/ollama-context.js): a
    // request that does not fit is refused here, and an answer to a cut prompt is an error (FAB-4896).
    const modelCheck = checkModelCheck(id, cfg.modelCheck);
    this.ollama = this.wire === 'openai' && isOllama(id, cfg)
      ? new OllamaContext(id, { root: this.route('').replace(/\/v1$/, ''), headers: () => ({ ...this.authHeaders(), ...this.headers }), modelCheck })
      : null;
    if (modelCheck && !this.ollama) throw new Error(`adapter "${id}": modelCheck is asked before Ollama loads a model, and this source is not Ollama (set ollama true when it is one under another name)`);
  }

  /** The body with cache breakpoints (when `promptCache` is on); counts what was planned. */
  _cached(body, model) {
    if (!this.promptCache || this.wire !== 'anthropic') return body;
    const { body: out, report } = planCache(body, this.promptCache, model);
    this.cacheStats.requests++;
    this.cacheStats.breakpoints += report.breakpoints;
    this.cacheStats.estTokens += report.estTokens;
    // A dry run leaves the body alone; its plan rides on the request's usage row (`cachePlan`).
    if (this.promptCache.mode === 'dry-run') {
      const store = cachePlanScope.getStore();
      if (store) store.plan = { breakpoints: report.breakpoints, estTokens: report.estTokens };
    }
    return out;
  }

  get resumeArgs() {
    return null; // HTTP upstreams are stateless; UHP sessions chain via previous_response_id.
  }

  get resumable() {
    return this.wire === 'uhp';
  }

  ready() {}

  async acquire() {
    return () => {};
  }

  /**
   * Run one EMULATE tool turn over UHP or Traycer when the upstream does not execute client tools natively
   * (e.g. HarnessRouter CE, which reports `ignored_fields: ["tools"]`).
   */
  emulateRun({ text, model, effort = null, timeoutMs = this.timeoutMs, signal, sent = null }) {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(new Error('client disconnected'));
    signal?.addEventListener('abort', onAbort, { once: true });
    let killed = false;
    let stopReason = '';
    const stop = (why = 'stopped') => {
      killed = true;
      stopReason = why;
      ctrl.abort(new Error(why));
    };
    let resolveDone;
    const done = new Promise((r) => {
      resolveDone = r;
    });
    const self = this;
    const events = (async function* () {
      try {
        const stream = self.complete({
          model,
          messages: [{ role: 'user', content: text }],
          signal: ctrl.signal,
          includeReasoning: true,
          effort,
          timeoutMs,
          sent,
        });
        let lastEvt = null;
        for await (const evt of stream) {
          lastEvt = evt;
          yield evt;
        }
        resolveDone(carryCredentials({ code: 0, killed, stderr: stopReason }, lastEvt));
      } catch (e) {
        const isTimeout = e instanceof LlmError && e.status === 504;
        if (killed || isTimeout) {
          resolveDone(carryCredentials({ code: 1, killed: true, stderr: stopReason || e?.message || 'timeout', retries: e?.retries }, e));
        } else if (e instanceof LlmError) {
          // A refusal (this source's own cooldown, the upstream's 429) keeps its status and
          // retry-after, as it does on a plain completion: the engine throws it as it is.
          resolveDone(carryCredentials({ code: 1, killed: false, stderr: e.message, abortError: e }, e));
        } else {
          yield carryCredentials({ type: 'error', message: e?.message || String(e) }, e);
          resolveDone(carryCredentials({ code: 1, killed: false, stderr: e?.message || String(e) }, e));
        }
      } finally {
        signal?.removeEventListener('abort', onAbort);
      }
    })();
    return { events, done, stop };
  }

  route(suffix) {
    if (this.wire === 'traycer') {
      return this.baseUrl.replace(/\/(?:api\/traycer\/models|inference\/.*)$/, '') + suffix;
    }
    const tail = this.wire === 'anthropic' ? '/messages' : this.wire === 'uhp' ? '/responses' : '/chat/completions';
    return this.baseUrl.replace(new RegExp(tail + '$'), '') + suffix;
  }

  authHeaders(extra = {}) {
    const h = {};
    if (this.wire === 'uhp') h['uhp-version'] = this.uhpVersion;
    if (extra?.traceparent) h.traceparent = extra.traceparent;
    if (extra?.tracestate) h.tracestate = extra.tracestate;
    if (extra?.idempotencyKey) h['idempotency-key'] = extra.idempotencyKey;
    if (!this._apiKey) return h;
    if (this.wire === 'anthropic') return { ...h, 'x-api-key': this._apiKey, 'anthropic-version': '2023-06-01' };
    return { ...h, authorization: `Bearer ${this._apiKey}` };
  }

  /** Use another key (and the headers resolved with it) from the next request on: nothing the old one was told holds. */
  takeKey(key, headers) {
    if (key === this._apiKey && isDeepStrictEqual(headers, this.headers)) return false;
    this._apiKey = key;
    this.headers = headers;
    this.credentials++;
    this.loginRefused = this.outOfCredit = null;
    this._modelsFailed = null;
    if (this._modelCache) this._modelCache = { ...this._modelCache, at: 0 };
    if (this._uhpToolsIgnored) this._uhpToolsIgnored = false;
    return true;
  }

  /** What a refused key means for its owner, for a message. */
  get signInHint() {
    if (this.keyHeld) return `the provider refuses this key; the newer key in its file is not used, because ${this.keyHeld}: correct the config`;
    return this.signIn ? `the provider refuses this sign-in; sign in again (${this.signIn})` : 'the provider refuses this key';
  }

  /** Whether a request's `headers` carry `key`, this adapter's own at the time they were made. */
  _carries(headers, key) {
    return !!key && (this.wire === 'anthropic' ? headers['x-api-key'] === key : headers.authorization === `Bearer ${key}`);
  }

  /** A newer key than the refused one, or null; also null after `waitMs`. Throws, as `fetch` does, once `signal` aborts. */
  async _renewed(refused, signal, waitMs) {
    let stop;
    const stopped = new Promise((resolve) => {
      stop = () => resolve(null);
      signal?.addEventListener('abort', stop, { once: true });
      if (signal?.aborted) stop();
    });
    const timer = waitMs ? setTimeout(stop, waitMs) : null;
    try {
      const next = await Promise.race([this.renewKey(refused), stopped]);
      signal?.throwIfAborted();
      return next;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
    }
  }

  /**
   * `fetch` with this source's own key. A 401 is asked once more when a newer key or header is there,
   * or its client can renew the key; one that stands is remembered in `loginRefused` until the source answers.
   * `opts.headers` is a function that makes the request's headers. It is called for each request that is
   * sent, so the key and the headers of one request are always those the source has at that moment, together.
   * Headers that are given as an object are sent once.
   * A 401, 402, 403 or 429 is asked once more when the source got another key or header while the request was
   * on its way: it is the old account that was refused or has no credit, no access or no quota. Never more
   * than one retry per request; if credentials change while the final attempt is in flight, `loginRefused` is left alone.
   * `send` sends one request in place of `fetch`, and does so for each. `callersKey`: the request names the
   * caller's own credential, so a 401 says nothing of this source's. `renewWaitMs`: how long a renewal is
   * waited for; it goes on without the request.
   */
  async _fetchWithKey(url, opts, { send = null, callersKey = false, renewWaitMs = 0 } = {}) {
    const again = typeof opts.headers === 'function';
    let own = null; // this source's key, when the request sent last carries it
    const ask = async () => {
      const headers = again ? opts.headers() : opts.headers;
      own = this._carries(headers, this._apiKey) ? this._apiKey : null;
      const attempt = this.credentials;
      const o = { ...opts, headers };
      try {
        return markResponse(await (send ? send(o) : fetch(url, o)), attempt);
      } catch (e) {
        throw markCredentials(e, attempt);
      }
    };
    let res = await ask();
    if (callersKey) return res;
    const retryStatus = again && [401, 402, 403, 429].includes(res.status);
    // Pick up any key or header file written on disk while this request was on its way (whether
    // credentials are still the same in memory or another file changed first) before deciding
    // whether to run an external renewer or send the single retry.
    if (retryStatus && sameCredentials(this)) {
      this.refreshKeys?.();
    }
    const renewed = retryStatus && res.status === 401 && own && this.renewKey && sameCredentials(this, res)
      ? await this._renewed(own, opts.signal, renewWaitMs)
      : null;
    const stale = retryStatus && sameCredentials(this) && (renewed || !sameCredentials(this, res));
    if (stale) {
      await res.body?.cancel().catch(() => {});
      res = await ask();
    }
    if (sameCredentials(this, res)) {
      if (res.status === 401) this.loginRefused = { at: Date.now(), status: 401 };
      else if (res.ok) this.loginRefused = null;
    }
    return res;
  }

  /**
   * The id sent upstream for `model`: its `modelMap` entry, or the model itself. Own entries
   * only — `constructor` or `toString` is a model name like any other, not something every
   * object inherits (that sent a function, which JSON drops, and the upstream picked the model).
   */
  upstreamModel(model) {
    return typeof model === 'string' && Object.hasOwn(this.modelMap, model) ? this.modelMap[model] : model;
  }

  /**
   * Decompose a UHP model target into `{ model, backend, harnessId }`:
   *   - `chrn_<id>` or `chrn_<id>/<model>` -> custom harness id (+ optional model)
   *   - `<backend>/<model>` (e.g. `claude/claude-sonnet-4-6`) -> backend + model
   *   - `default` -> adapter defaults
   *   - `<model>` or `<backend>` -> passed as `model`
   */
  parseUhpTarget(raw) {
    const s = typeof raw === 'string' ? raw.trim() : '';
    if (!s || s === 'default') {
      return { model: undefined, backend: this.backend || undefined, harnessId: this.harnessId || undefined };
    }
    if (s.startsWith('chrn_')) {
      const slash = s.indexOf('/');
      if (slash > 0) {
        return {
          harnessId: s.slice(0, slash),
          model: s.slice(slash + 1) || undefined,
          backend: this.backend || undefined,
        };
      }
      return { harnessId: s, model: undefined, backend: this.backend || undefined };
    }
    const slash = s.indexOf('/');
    if (slash > 0) {
      return {
        backend: s.slice(0, slash),
        model: s.slice(slash + 1) || undefined,
        harnessId: this.harnessId || undefined,
      };
    }
    return { model: s, backend: this.backend || undefined, harnessId: this.harnessId || undefined };
  }

  /**
   * Resolve a Traycer model ID to `{ provider, upstreamModelId }` using the cached
   * `/api/traycer/models` catalog (fetching it once if not yet cached) or prefix heuristics.
   */
  async _resolveTraycerModel(model) {
    const upstream = this.upstreamModel(model) || this.defaultModel || '';
    if (!this._traycerModels && !this._declared) {
      await this.models().catch(() => null);
    }
    if (this._traycerModels?.has(upstream)) {
      return this._traycerModels.get(upstream);
    }
    return inferTraycerRoute(upstream);
  }

  /** `modelParams` for one upstream model id: the `"*"` entry, then the model's own on top (own entries only). */
  paramsFor(upstream) {
    if (!this.modelParams) return {};
    const entry = (id) => (typeof id === 'string' && Object.hasOwn(this.modelParams, id) ? this.modelParams[id] : null);
    return { ...(entry('*') || {}), ...(entry(upstream) || {}) };
  }

  async models() {
    if (this._modelCache && Date.now() - this._modelCache.at < 600_000) return this._modelCache.list;
    // Declared in the config means authoritative *and* free: cache it like anything else,
    // since `gateway.aliasIssues` reads that cache to check alias legs.
    if (Array.isArray(this._declared) || (this._declared && typeof this._declared === 'object')) {
      const list = this._declaredModelList();
      this._modelCache = { at: Date.now(), list };
      return list;
    }
    const failed = this._modelsFailed;
    if (failed && this._lastModels && Date.now() - failed.at < MODELS_RETRY_MS) throw failed.err;
    try {
      const list = await this._listModels();
      if (sameCredentials(this, list)) {
        this._modelsFailed = null;
        this._lastModels = this._modelCache = { at: Date.now(), list };
      }
      return list;
    } catch (err) {
      if (sameCredentials(this, err)) this._modelsFailed = { at: Date.now(), err };
      throw err;
    }
  }

  /** The last list that was read, `{ at, list }`, or null. For showing the models of a source that fails now. */
  lastModels() {
    return this._lastModels;
  }

  /** The upstream's own model list, read now. */
  async _listModels() {
    const modelsPath = this.wire === 'traycer' ? '/api/traycer/models' : '/models';
    let res;
    try {
      res = await this._fetchWithKey(this.route(modelsPath), { headers: () => ({ ...this.authHeaders(), ...this.headers }), signal: AbortSignal.timeout(20_000) }, { renewWaitMs: LIST_RENEW_WAIT_MS });
    } catch (e) {
      throw carryCredentials(new LlmError(`${this.id}: ${e.message}`, { status: 502, provider: this.id, retriable: true }), e);
    }
    if (!res.ok) throw carryCredentials(new LlmError(`${this.id}: ${modelsPath} returned ${res.status}${res.status === 401 ? `: ${this.signInHint}` : ''}`, { status: 502, provider: this.id }), res);
    const body = await res.json().catch(() => null);
    if (!body) throw carryCredentials(new LlmError(`${this.id}: ${modelsPath} returned no JSON`, { status: 502, provider: this.id }), res);
    // A 200 without any list (an error told in it) is no empty catalogue: it takes no models away.
    if (this._lastModels && ![body, body.data, body.models].some(Array.isArray) && !body.backends) {
      throw carryCredentials(new LlmError(`${this.id}: ${modelsPath} returned no model list`, { status: 502, provider: this.id }), res);
    }
    const strip = (id) => (this.stripModelPrefix && typeof id === 'string' && id.startsWith(this.stripModelPrefix) ? id.slice(this.stripModelPrefix.length) : id);
    const fetched = [];
    const seen = new Set();
    const push = (item) => {
      if (!item?.id || seen.has(item.id)) return;
      seen.add(item.id);
      fetched.push(item);
    };
    if (this.wire === 'traycer') {
      const map = new Map();
      const list = Array.isArray(body) ? body : body.data || body.models || [];
      for (const m of list) {
        if (!m || typeof m !== 'object') continue;
        const id = strip(m.id || m.name);
        if (!id) continue;
        const provider = typeof m.provider === 'string' && m.provider ? m.provider : inferTraycerRoute(id).provider;
        const upstreamModelId = typeof m.upstreamModelId === 'string' && m.upstreamModelId ? m.upstreamModelId : id;
        const efforts = Array.isArray(m.supportedReasoningEfforts)
          ? m.supportedReasoningEfforts.map((e) => (typeof e === 'string' ? e : e?.id)).filter(Boolean)
          : Array.isArray(m.efforts || m.reasoning)
            ? m.efforts || m.reasoning
            : undefined;
        const defaultEffort = m.defaultReasoningEffort || m.defaultEffort || undefined;
        const meta = {
          id,
          provider,
          upstreamModelId,
          ...(efforts?.length ? { efforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
        };
        map.set(id, meta);
        if (upstreamModelId !== id) map.set(upstreamModelId, meta);
        push({
          id,
          name: m.name || id,
          contextWindow: m.contextWindow || m.context_window || m.context_length,
          maxOutput: m.maxOutputTokens || m.max_output_tokens,
          ...(efforts?.length ? { efforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
        });
      }
      if (sameCredentials(this, res)) this._traycerModels = map;
      return carryCredentials(fetched, res);
    }
    if (body.backends && typeof body.backends === 'object' && !Array.isArray(body.backends)) {
      for (const m of body.data || body.models || []) {
        const entry = typeof m === 'string' ? { id: strip(m) } : { id: strip(m.id || m.name), name: m.name };
        push(entry);
      }
      for (const [backend, info] of Object.entries(body.backends)) {
        if (!info || typeof info !== 'object' || info.installed === false) continue;
        const rawModels = Array.isArray(info.models) ? info.models : Array.isArray(info.available_models) ? info.available_models : [];
        const availableModels = rawModels.filter((m) => m && (typeof m === 'string' || m.available !== false));
        const defModel = info.default || info.default_model;
        if (availableModels.length || defModel) {
          push({ id: backend, name: defModel ? `${backend} (${defModel})` : backend });
        }
        for (const m of availableModels) {
          const rawId = typeof m === 'string' ? m : m.id || m.name;
          const mid = strip(rawId);
          if (!mid) continue;
          const mName = typeof m === 'string' ? mid : m.name || mid;
          const efforts = typeof m === 'object' && Array.isArray(m.reasoning) && m.reasoning.length ? m.reasoning : undefined;
          push({ id: mid, name: mName, ...(efforts ? { efforts } : {}) });
          push({ id: `${backend}/${mid}`, name: typeof m === 'object' && m.name ? m.name : `${backend}/${mid}`, ...(efforts ? { efforts } : {}) });
        }
      }
    } else {
      const list = Array.isArray(body) ? body : body.data || body.models || [];
      for (const m of list) {
        const entry =
          typeof m === 'string'
            ? { id: strip(m) }
            : {
                id: strip(m.id || m.name),
                name: m.name,
                contextWindow: m.context_length || m.context_window || m.limit?.context,
                ...(Array.isArray(m.efforts || m.reasoning) && (m.efforts || m.reasoning).length ? { efforts: m.efforts || m.reasoning } : {}),
              };
        push(entry);
      }
    }
    if (this.wire === 'uhp') {
      try {
        const hRes = await fetch(this.route('/harnesses'), { headers: { ...this.authHeaders(), ...this.headers }, signal: AbortSignal.timeout(10_000) });
        if (hRes.ok) {
          const hBody = await hRes.json().catch(() => null);
          const hList = hBody?.harnesses || hBody?.data || [];
          for (const h of hList) {
            if (h && typeof h.id === 'string' && h.id) {
              push({ id: h.id, name: h.name || h.id });
            }
          }
        }
      } catch {}
      if (!fetched.length && this.defaultModel) push({ id: this.defaultModel, name: this.defaultModel });
    }
    return carryCredentials(fetched, res);
  }

  /** `models` accepts a string array, an object array, or an id->details map. */
  _declaredModelList() {
    if (Array.isArray(this._declared)) {
      return this._declared.map((m) => (typeof m === 'string' ? { id: m } : m)).filter((m) => m && m.id);
    }
    return Object.entries(this._declared).map(([id, v]) => ({ id, ...(typeof v === 'object' && v ? v : {}) }));
  }

  /** Enforce `freeOnly` and `modelsOnly` before dispatching any upstream request; a refusal is marked `notAsked`, so no count takes it for one. */
  assertModelAllowed(model, upstream = this.upstreamModel(model)) {
    const refuse = (message) => Object.assign(new LlmError(message, { status: 400, type: 'invalid_request_error', provider: this.id }), { notAsked: true });
    if (this.freeOnly) {
      const free = readDiscovered(discoveredPath(dataDir(), this.id));
      if (!free || !(free.has(upstream) || free.has(model))) {
        throw refuse(`${model} is not on the discovered free list (keysmith discover ${this.id})`);
      }
    }
    if (this.modelsOnly) {
      const named = new Set(this._declaredModelList().map((m) => m.id));
      if (!(named.has(upstream) || named.has(model))) {
        throw refuse(`${model} is not one of the models named for ${this.id} (${[...named].join(', ') || 'none'}); add it to the adapter's models to allow it`);
      }
    }
  }

  /**
   * The one door every metered upstream request goes through: the catalogue admits it first (one
   * admit per request, a retry included) and an upstream 429 starts that source's cooldown.
   * Model listings and `/messages/count_tokens` are free and call `fetch` directly.
   * `sent`: the count of the leg that asks (`{ requests }`). It goes up here and nowhere else, once
   * the request is let through, so the leg's row says what the catalogue counted. `caller`: the signal of who
   * asked. A request it aborts while the connection is still being set up never left: both counts take it back,
   * and the failure is marked `notAsked`. One that our own time limit ends there stays counted: the source did
   * not take the connection in time. That limit can come in through `caller` too (the classifier's, `callerLeft`).
   * `callersKey`: the request names the caller's own credential. The request sent again after a 401
   * is counted and taken back like the first, but it is never `notAsked`: the source answered the first.
   */
  async _meteredFetch(url, opts, { cooldownNeedsLimits = false, sent = null, caller = null, callersKey = false } = {}) {
    let answered = false;
    const send = async (o) => {
      o.signal?.throwIfAborted(); // as `fetch` would, before anything is counted: nothing leaves this machine
      let admitted = null;
      if (this.limiter) {
        admitted = this.limiter.admit(this.id, { cooldownNeedsLimits });
        if (!admitted.ok) throw admitted.accountClosed ? accountClosedError(this.id, { own: true }) : catalogueLimitError(this.id, admitted);
      }
      if (sent) sent.requests++;
      const request = watchRequest();
      try {
        const res = await request.run(async () => await fetch(url, o));
        answered = true;
        return res;
      } catch (e) {
        if (!callerLeft(caller) || !request.neverLeft()) throw e;
        if (sent) sent.requests--;
        this.limiter?.takeBack(this.id, admitted);
        throw Object.assign(new LlmError(`${this.id}: ${e?.message || 'client disconnected'}`, { status: 499, provider: this.id }), answered ? {} : { notAsked: true });
      }
    };
    const res = await this._fetchWithKey(url, opts, { send, callersKey });
    if (sameCredentials(this, res)) {
      if (!callersKey) {
        if (res.status === 402) this.outOfCredit = { at: Date.now(), status: 402 };
        else if (res.ok) this.outOfCredit = null;
      }
      if (res.status === 429 && this.limiter) {
        this.limiter.noteUpstream429(this.id, res.headers?.get?.('retry-after'), { onlyWithLimits: cooldownNeedsLimits });
      }
    }
    return res;
  }

  /**
   * Verbatim relay — used when the client asked for `tools` (see server.tryPassthrough).
   *
   * With `thoughtSignatures` on, "verbatim" has one exception each way: on the way up, a
   * tool call the client replayed without the signature it came with gets it back; on the
   * way down, the answer is read as it passes (not changed) for the signatures to keep.
   * `caller` names the gateway key the request came with (a hash of it, never the key): a
   * signature only ever goes back up on a request from the caller it came down to.
   */
  async rawChat(body, { caller = '', signal = null, sent = null } = {}) {
    if (this.wire !== 'openai') {
      throw new LlmError(`adapter "${this.id}" cannot relay tool calls on the ${this.wire} wire`, { status: 400, provider: this.id });
    }
    const upstream = this.upstreamModel(body.model);
    this.assertModelAllowed(body.model, upstream);
    const allowed = pickChatRelayFields(body);
    const outgoing = this.thoughtSignatures ? this.thoughtSignatures.attach(allowed, { caller }).body : allowed;
    // The client's own fields win over `modelParams`: a request that set its reasoning effort
    // meant it — in whichever spelling it chose (see withoutEffortIfSet).
    const payload = { ...withoutEffortIfSet(this.paramsFor(upstream), outgoing), ...outgoing, model: upstream };
    const admitted = this.ollama ? await this.ollama.admit(upstream, payload, { signal, waitMs: this.timeoutMs }) : null;
    const res = await this._relayFetch(this.route('/chat/completions'), {
      headers: () => ({ 'content-type': 'application/json', ...this.authHeaders(), ...this.headers }),
      body: JSON.stringify(payload),
    }, { signal, stream: body.stream === true, sent });
    if (sameCredentials(this, res)) noteRateLimits(this.id, upstream, res.headers, { status: res.status });
    if (admitted && res.ok && res.body) return refuseCutRelay(this.id, res, !!body.stream, (usage) => this.ollama.cut(upstream, admitted, usage));
    if (!this.thoughtSignatures || !res.ok || !res.body) return res;
    const seen = this.thoughtSignatures.observe(res.headers.get('content-type'), { caller, messages: outgoing.messages, stream: !!body.stream });
    return watchBody(res, {
      // Read first, pass on second: the signature is stored before the client holds the
      // chunk, so its next request cannot outrun it.
      onChunk(chunk) {
        try {
          seen.push(chunk);
        } catch {}
      },
      onDone() {
        try {
          seen.end();
        } catch {}
      },
    });
  }

  /**
   * The request of a verbatim relay, on the adapter's limits and the caller's abort signal,
   * whichever comes first. Streamed, its answer is timed by silence like a translated one
   * (FAB-4125), and every byte is a sign of life: thinking, a comment, a keepalive. Anything else
   * has `timeoutMs` for the whole answer. The limits hold for the body too, a refusal's included.
   */
  async _relayFetch(url, { headers, body }, { signal = null, stream = false, sent = null } = {}) {
    const { signal: reqSignal, clock, clear } = this._relayLimits(signal, stream);
    let res;
    try {
      res = await this._meteredFetch(url, { method: 'POST', headers, body, signal: reqSignal }, { cooldownNeedsLimits: true, sent, caller: signal });
    } catch (e) {
      clear();
      throw e;
    }
    if (!res.body) clear();
    if (!res.body || !clock) return res;
    return watchBody(res, {
      onChunk() {
        clock.begin();
        clock.note();
      },
      onEnd: clear,
    });
  }

  /** The abort signal of one relayed request, with the timers behind it. */
  _relayLimits(signal, stream = false) {
    const ctrl = new AbortController();
    const abort = (reason) => ctrl.abort(reason);
    let clock = null;
    let timer = null;
    if (stream) {
      clock = createStreamClock({ budgetMs: this.timeoutMs, idleMs: this.streamIdleMs, maxMs: this.streamMaxMs, abort });
    } else {
      timer = setTimeout(() => abort(Object.assign(new Error(`timeout after ${this.timeoutMs}ms`), { name: 'TimeoutError', code: 'ETIMEDOUT' })), this.timeoutMs);
      timer.unref?.();
    }
    if (signal?.aborted) abort(signal.reason);
    else signal?.addEventListener('abort', () => abort(signal.reason), { once: true });
    return { signal: ctrl.signal, clock, clear: () => (clock ? clock.clear() : clearTimeout(timer)) };
  }

  /**
   * The headers of the Anthropic wire verbatim relays (`/messages`, `/messages/count_tokens`):
   * sets `anthropic-version` and filters `anthropic-beta` (dropping OAuth tokens).
   */
  _anthropicRelayHeaders(beta = null) {
    const headers = { 'content-type': 'application/json', ...this.authHeaders(), ...this.headers };
    const named = (h) => Object.keys(headers).find((k) => k.toLowerCase() === h);
    if (!named('anthropic-version')) headers['anthropic-version'] = '2023-06-01';
    const betas = anthropicBetas([named('anthropic-beta') ? headers[named('anthropic-beta')] : null, beta]);
    if (named('anthropic-beta')) delete headers[named('anthropic-beta')];
    if (betas) headers['anthropic-beta'] = betas;
    return headers;
  }

  /**
   * Verbatim relay on the Messages face (server.js relayMessagesLeg): a request that offers tools,
   * reaching an upstream on the anthropic wire as the client wrote it — its fields of the Messages
   * API only (pickMessagesRelayFields), the upstream's model id, this adapter's own credential.
   * `beta`: the client's `anthropic-beta` header, its feature tokens passed on (an OAuth one is
   * not: the credential here is this adapter's), after any this adapter's `headers` set.
   * `signal`: the client's — one that goes away (Claude Code's Esc) stops the upstream's answer,
   * which would otherwise run on, and be paid for, to its end.
   */
  async rawMessages(body, { beta = null, signal = null, sent = null } = {}) {
    if (this.wire !== 'anthropic') {
      throw new LlmError(`adapter "${this.id}" cannot relay a Messages request on the ${this.wire} wire`, { status: 400, provider: this.id });
    }
    const upstream = this.upstreamModel(body.model);
    this.assertModelAllowed(body.model, upstream);
    const allowed = pickMessagesRelayFields(body);
    const params = this.paramsFor(upstream);
    // Its fields are apart: an effort beside a `format` from `modelParams` takes nothing out of it, as in `complete`.
    const both = [params, allowed].every((p) => p.output_config && typeof p.output_config === 'object' && !Array.isArray(p.output_config));
    const outputConfig = both ? { output_config: { ...params.output_config, ...allowed.output_config } } : {};
    const res = await this._relayFetch(this.route('/messages'), {
      headers: () => this._anthropicRelayHeaders(beta),
      // The client's own fields win over `modelParams`, as on the chat relay.
      body: JSON.stringify(this._cached({ ...params, ...allowed, ...outputConfig, model: upstream }, upstream)),
    }, { signal, stream: body.stream === true, sent });
    if (sameCredentials(this, res)) noteRateLimits(this.id, upstream, res.headers, { status: res.status });
    return res;
  }

  /**
   * Verbatim token-counting passthrough on the Messages face (`POST /v1/messages/count_tokens`):
   * forwards only `ANTHROPIC_COUNT_TOKENS_FIELDS` with the upstream model id and adapter credential.
   */
  async rawCountTokens(body, { beta = null, signal = null } = {}) {
    if (this.wire !== 'anthropic') {
      throw new LlmError(`adapter "${this.id}" cannot count tokens on the ${this.wire} wire`, { status: 400, provider: this.id });
    }
    const upstream = this.upstreamModel(body.model);
    this.assertModelAllowed(body.model, upstream);
    const allowed = pickCountTokensFields(body);
    const { signal: reqSignal, clear } = this._relayLimits(signal);
    let res;
    try {
      res = await this._fetchWithKey(this.route('/messages/count_tokens'), {
        method: 'POST',
        headers: () => this._anthropicRelayHeaders(beta),
        body: JSON.stringify({ ...allowed, model: upstream }),
        signal: reqSignal,
      });
    } catch (e) {
      clear();
      throw e;
    }
    if (sameCredentials(this, res)) noteRateLimits(this.id, upstream, res.headers, { status: res.status });
    if (!res.body) {
      clear();
      return res;
    }
    return watchBody(res, { onChunk() {}, onEnd: clear });
  }

  async *complete({
    model,
    messages,
    session = null,
    maxTokens,
    maxCompletionTokens,
    maxOutputTokens,
    temperature,
    signal,
    includeReasoning,
    effort = null,
    rendered = null,
    timeoutMs = this.timeoutMs,
    tools = null,
    toolChoice = null,
    harnessId = null,
    trace = null,
    idempotencyKey = null,
    sent = null,
  }) {
    const isTraycer = this.wire === 'traycer';
    const traycerTarget = isTraycer ? await this._resolveTraycerModel(model) : null;
    const effectiveWire = isTraycer ?
      traycerTarget.provider === 'anthropic'
        ? 'anthropic'
        : traycerTarget.provider === 'openai'
          ? 'uhp'
          : 'openai'
      : this.wire;
    const effectiveModel = isTraycer ? traycerTarget.upstreamModelId : this.upstreamModel(model);

    this.assertModelAllowed(model, effectiveModel);

    if (rendered && typeof rendered.prompt === 'string' && effectiveWire !== 'uhp') {
      messages = [
        ...(rendered.system ? [{ role: 'system', content: rendered.system }] : []),
        { role: 'user', content: rendered.prompt },
      ];
    }

    // Read before anything is sent: a bad image or malformed tool_calls history is a 400 and the upstream never sees the request.
    if (this.media.length && hasMedia(messages)) {
      messages = await upstreamMessages(messages, { ...this.mediaOpts, wire: effectiveWire }, { signal });
    }
    const withMedia = messages.some((m) => Array.isArray(m.content));
    const isAnthropic = effectiveWire === 'anthropic';
    const isUhp = effectiveWire === 'uhp';
    const system = messages.find((m) => m.role === 'system');
    const anthropicMessages = isAnthropic ? anthropicWireMessages(messages.filter((m) => m.role !== 'system'), this.id) : null;
    const budgetMs = timeoutMs || this.timeoutMs;
    // `modelParams` go first, so the fields keysmith builds (model, messages, stream…) win;
    // on the Anthropic wire `max_tokens` is the client's (`max_tokens`, `max_completion_tokens`
    // or `max_output_tokens`), else `modelParams`, else 4096; on the OpenAI wire the client's
    // own token-limit field is sent under its own name (`max_completion_tokens` stays
    // `max_completion_tokens`, `max_tokens` stays `max_tokens`) and `temperature` only when
    // the client sent one, never translating one into another.
    // An effort asked for wins over one in `modelParams`, as the client's does on the relay.
    const payload = { ...(effort && !isUhp && !isTraycer ? withoutEffortIfSet(this.paramsFor(effectiveModel), { reasoning_effort: effort }) : this.paramsFor(effectiveModel)) };
    const anthropicMaxTokens = maxTokens || maxCompletionTokens || maxOutputTokens || payload.max_tokens || 4096;
    if (isUhp) {
      Object.assign(
        payload,
        buildUhpPayload(this, payload, {
          model: effectiveModel,
          messages,
          session: isTraycer ? null : session,
          maxTokens: maxTokens || maxCompletionTokens || maxOutputTokens,
          effort,
          rendered,
          tools,
          toolChoice,
          harnessId: isTraycer ? null : harnessId,
          rawModel: isTraycer,
          // effectiveModel is already modelMap's output (or the Traycer id). Do not map it again.
          mapped: true,
        }),
      );
    } else if (isAnthropic) {
      Object.assign(payload, {
        model: effectiveModel,
        // The Messages API requires max_tokens: the client's, else the model's own in `modelParams`, else 4096.
        // Built after `modelParams`, a bare 4096 here overwrote the model's value every time, and a thinking
        // model ran out of answer on any long reply.
        max_tokens: anthropicMaxTokens,
        stream: true,
        messages: anthropicMessages,
        ...(system?.content ? { system: system.content } : {}),
        ...(effort ? { output_config: { ...payload.output_config, effort } } : {}),
      });
    } else {
      if (maxCompletionTokens && !maxTokens) delete payload.max_tokens;
      if (maxTokens && !maxCompletionTokens) delete payload.max_completion_tokens;
      Object.assign(payload, {
        model: effectiveModel,
        messages,
        stream: true,
        ...(this.streamUsage ? { stream_options: { include_usage: true } } : {}),
        ...(maxTokens ? { max_tokens: maxTokens } : {}),
        ...(maxCompletionTokens ? { max_completion_tokens: maxCompletionTokens } : {}),
        ...(temperature != null ? { temperature } : {}),
        ...(effort && !payload.reasoning_effort && !payload.reasoning ? { reasoning_effort: effort } : {}),
      });
      // A word or two asked of a model that would spend them thinking (tinyOutputEffort).
      const tiny = effort || effortIn(payload) ? null : tinyOutputEffort(this.host, effectiveModel, maxTokens || maxCompletionTokens);
      if (tiny) payload.reasoning_effort = tiny;
    }

    const endpoint = isTraycer
      ? traycerTarget.provider === 'anthropic'
        ? '/inference/anthropic/messages'
        : traycerTarget.provider === 'openai'
          ? '/inference/openai/responses'
          : `/inference/${traycerTarget.provider}/chat/completions`
      : isUhp
        ? '/responses'
        : isAnthropic
          ? '/messages'
          : '/chat/completions';
    const extraHeaders = isTraycer && isAnthropic ? { 'anthropic-version': '2023-06-01' } : {};
    const requestHeaders = () => ({
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...this.authHeaders({ traceparent: trace?.traceparent, tracestate: trace?.tracestate, idempotencyKey }),
      ...extraHeaders,
      ...this.headers,
      ...(withMedia ? this.mediaHeaders : {}),
    });
    const admitted = this.ollama ? await this.ollama.admit(effectiveModel, payload, { signal, waitMs: timeoutMs || this.timeoutMs }) : null;
    // The same request on every attempt: the body is built once, before retry can happen.
    const requestBody = JSON.stringify(isAnthropic && !isTraycer ? this._cached(payload, effectiveModel) : payload);

    // One event passed on is a partial answer the caller has: from then on a timeout is the
    // answer's end, never a reason to send the request again (FAB-4125).
    let delivered = false;
    let clientAborted = false;

    const attempt = async function* () {
      let upstreamAnswered = false;
      const controller = new AbortController();
      const onAbort = () => {
        clientAborted = true; // or the limit of the one who asked is over (the classifier's): not asked again either
        controller.abort(callerLeft(signal) ? new Error('client disconnected') : signal.reason);
      };
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });

      // Before the first upstream event the whole request is on `timeoutMs`; after it, a stream
      // is timed by the silence between events (`streamIdleMs`), with `streamMaxMs` its ceiling.
      const clock = createStreamClock({
        budgetMs,
        idleMs: this.streamIdleMs,
        maxMs: this.streamMaxMs,
        abort: (err) => controller.abort(err),
      });
      const cleanup = () => {
        clock.clear();
        signal?.removeEventListener('abort', onAbort);
      };
      const timeoutFailure = () => {
        const kind = clock.kind;
        const err = new LlmError(`${this.id}: ${clock.error().message}`, { status: 504, provider: this.id, retriable: true });
        // Silent means no event was handed to the caller, headers or not: that one is retried.
        if (kind === 'budget' && !delivered && !clientAborted) err.silentBudget = true;
        // The provider had already answered (at least one body byte): the row counts.
        if (upstreamAnswered) err.answered = true;
        return err;
      };

      let res = null;
      try {
        try {
          res = await this._meteredFetch(this.route(endpoint), {
            method: 'POST',
            headers: requestHeaders,
            body: requestBody,
            signal: controller.signal,
          }, { sent, caller: signal });
        } catch (e) {
          cleanup();
          if (e instanceof LlmError) throw e;
          if (clock.kind) throw carryCredentials(timeoutFailure(), e);
          const timeout = e.ownLimit || /abort|timeout/i.test(e.message ?? '');
          throw carryCredentials(new LlmError(`${this.id}: ${e.message}`, { status: timeout ? 504 : 502, provider: this.id, retriable: true }), e);
        }
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          cleanup();
          if (sameCredentials(this, res)) noteRateLimits(this.id, effectiveModel, res.headers, { status: res.status });
          throw upstreamError(this.id, res, text, { catalogue: this.limiter?.catalogue, withUsage: true, reportsCost: this.reportsCost });
        }
        if (sameCredentials(this, res)) noteRateLimits(this.id, effectiveModel, res.headers, { status: res.status });
        // Reset the idle clock on every upstream chunk too, so a comment or a keepalive is
        // traffic, not silence (a chunk can carry no complete event).
        const ct = res.headers?.get?.('content-type') || '';
        const bodyStream = (!isUhp || ct.includes('text/event-stream')) && res.body && typeof res.body.pipeThrough === 'function'
          ? res.body.pipeThrough(
              new TransformStream({
                transform(chunk, out) {
                  upstreamAnswered = true;
                  clock.note();
                  out.enqueue(chunk);
                },
              }),
            )
          : res.body;
        let upstreamId = upstreamIdFromHeaders(res.headers);
        const events = isUhp
          ? parseUhpStream(carryCredentials({ headers: res.headers, body: bodyStream, json: () => res.json() }, res), { expectTools: !!(tools && tools.length), adapter: this })
          : isAnthropic
            ? parseAnthropicStream(bodyStream, { reportsCost: this.reportsCost })
            : parseOpenaiStream(bodyStream, { reportsCost: this.reportsCost });
        let sawUsage = false;
        let cut = null; // why this answer is not one to the whole prompt (Ollama)
        let firstEvent = true;
        for await (const evt of events) {
          if (firstEvent) {
            firstEvent = false;
            upstreamAnswered = true;
            // The header's upstream id waits for the first event, so a silent attempt that is
            // going to be retried never passed one on.
            if (!upstreamId && isUhp && evt.type === 'session' && evt.id) upstreamId = evt.id;
            clock.begin();
            if (upstreamId) yield { type: 'upstream', upstreamId };
          } else if (!upstreamId && isUhp && evt.type === 'session' && evt.id) {
            upstreamId = evt.id;
            yield { type: 'upstream', upstreamId };
          }
          if (evt.type === 'usage' || evt.type === 'usage_unknown') sawUsage = true;
          if (admitted && evt.type === 'usage') cut ||= await this.ollama.cut(effectiveModel, admitted, evt.usage);
          if (cut && evt.type === 'done') {
            yield carryCredentials({ type: 'error', message: cut, status: 400, code: 'context_length_exceeded', discard: true }, res);
            return;
          }
          clock.note();
          if (evt.type === 'reasoning' && !includeReasoning) continue;
          if (evt.type === 'done' && !this.streamUsage && !isUhp && !isAnthropic && !sawUsage) {
            sawUsage = true;
            yield carryCredentials({ type: 'usage_unknown', reason: `${this.id} has streamUsage false: the streamed answer carries no token counts` }, res);
          }
          yield carryCredentials(evt, res);
        }
      } catch (e) {
        // Our own limit ended the body read: a typed 504 that names which limit fired and its
        // milliseconds, never the raw abort reason a reader happens to see.
        const err = clock.kind && !(e instanceof LlmError) ? carryCredentials(timeoutFailure(), e) : e;
        // An answer that had begun is an answer, even when it broke: the row counts.
        if (upstreamAnswered && err && typeof err === 'object' && !err.answered) err.answered = true;
        throw carryCredentials(err, res);
      } finally {
        cleanup();
        controller.abort(new Error('stream drained'));
      }
    };

    // `timeoutRetries` extra attempts, and only while nothing has reached the caller yet. The `retry` event of
    // one, for the usage row, comes with its first event: before that this source's limits can still refuse it.
    const again = [];
    let timedOut = null; // the last attempt that was sent and stayed silent
    for (let attemptNo = 0; ; attemptNo++) {
      try {
        for await (const evt of attempt.call(this)) {
          yield* again.splice(0);
          delivered = true;
          yield evt;
        }
        yield* again.splice(0);
        return;
      } catch (e) {
        if (e?.silentBudget && !clientAborted && !signal?.aborted && attemptNo < this.timeoutRetries) {
          process.stderr.write(`keysmith: adapter "${this.id}": upstream silent on attempt ${attemptNo + 1}, retrying (${e.message})\n`);
          again.push({ type: 'retry', reason: 'timeout', message: e.message });
          timedOut = e;
          continue;
        }
        if (attemptNo > 0 && e && typeof e === 'object') {
          // An attempt that the limits refused, or whose caller left first, was not sent; those before it were, and what they spent is not known.
          const refused = Boolean(e.localLimit || e.accountClosed || e.notAsked);
          if (refused) Object.assign(e, { usage: unknownUsage(`${this.id} did not answer within its time limit`), sourceError: timedOut });
          const retries = attemptNo - (refused ? 1 : 0);
          if (retries) e.retries = retries;
        }
        throw e;
      }
    }
  }
}

/**
 * An Ollama relay's answer, passed on unless `cutBy(usage)` says that it answers a cut prompt. A
 * JSON body is a 400 before anything went out, so the route can move on; a stream, whose text
 * is already with the client, gets an error in place of the event that names its usage. An answer
 * without a `content-type` is passed on without one.
 */
async function refuseCutRelay(id, res, stream, cutBy) {
  const refusal = { type: 'invalid_request_error', code: 'context_length_exceeded' };
  const usageIn = (json) => (json?.usage ? fromProvider(json.usage, { dialect: 'openai' }) : null);
  const kept = { status: res.status, statusText: res.statusText, headers: res.headers };
  const { sse, body: answer } = await readAnswerType(res, stream);
  if (!sse) {
    const bytes = await new Response(answer).arrayBuffer();
    const usage = usageIn(bodyJson(new TextDecoder().decode(bytes)));
    const why = usage && (await cutBy(usage));
    if (!why) return carryCredentials(new Response(bytes, kept), res); // a string would add a type of its own
    throw carryCredentials(Object.assign(new LlmError(why, { ...refusal, status: 400, provider: id }), { usage, legTooSmall: true }), res);
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buf = '';
  const event = async (block, tail) => {
    const data = block.includes('"usage"') ? block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n') : '';
    const json = data ? bodyJson(data) : null;
    const usage = usageIn(json);
    const why = usage && (await cutBy(usage));
    return encoder.encode((why ? `data: ${JSON.stringify({ error: { message: why, param: null, ...refusal }, usage: json.usage })}` : block) + tail);
  };
  const body = answer.pipeThrough(new TransformStream({
    async transform(chunk, out) {
      buf += decoder.decode(chunk, { stream: true });
      for (let m; (m = /\r?\n\r?\n/.exec(buf)); buf = buf.slice(m.index + m[0].length)) out.enqueue(await event(buf.slice(0, m.index), m[0]));
    },
    async flush(out) {
      buf += decoder.decode();
      if (buf) out.enqueue(await event(buf, ''));
    },
  }));
  return carryCredentials(new Response(body, kept), res);
}

/**
 * Infer a Traycer inference provider and upstream model ID when the model was not found in
 * `/api/traycer/models` (or before `/api/traycer/models` has been fetched).
 */
export function inferTraycerRoute(model) {
  const s = String(model || '').trim();
  const explicit = s.match(/^(openai|anthropic|xai|meta|openrouter)\/(.+)$/i);
  if (explicit) {
    return { provider: explicit[1].toLowerCase(), upstreamModelId: explicit[2] };
  }
  if (/^claude-/i.test(s)) return { provider: 'anthropic', upstreamModelId: s };
  if (/^(gpt-|o\d)/i.test(s)) return { provider: 'openai', upstreamModelId: s };
  if (/^grok-/i.test(s)) return { provider: 'xai', upstreamModelId: s };
  if (/^(muse-|llama-)/i.test(s)) return { provider: 'meta', upstreamModelId: s };
  return { provider: 'openrouter', upstreamModelId: s };
}

/**
 * Build a UHP `POST /v1/responses` request body from Keysmith's canonical turn inputs.
 */
function buildUhpPayload(adapter, baseParams, { model, messages, session, maxTokens, effort, rendered, tools, toolChoice, harnessId, rawModel = false, mapped = false }) {
  // `mapped` skips a second modelMap lookup only. parseUhpTarget still runs.
  // `rawModel` stays the Traycer meaning: the id is used whole and is not parsed as a UHP target.
  const upstream = rawModel || mapped ? model : adapter.upstreamModel(model);
  const target = rawModel ? { model: upstream } : adapter.parseUhpTarget(upstream);
  const out = { stream: true };
  if (target.model) out.model = target.model;
  else delete out.model;
  if (target.backend) out.backend = target.backend;
  // The harness is the one parsed from the model string the scope check authorised.
  // `harnessId` is only the fallback when that string names none: gateway.js still passes
  // one for internal callers (failover, tool history, tool engines), and an open key may
  // name a harness beside a bare model. It never overrides `target.harnessId`. Traycer
  // passes null (`isTraycer`), so this stays unset there.
  const hid = target.harnessId === undefined ? harnessId || undefined : target.harnessId;
  const meta = { ...(baseParams?.metadata || {}) };
  if (hid) meta.harness_id = hid;
  else delete meta.harness_id;
  if (Object.keys(meta).length) out.metadata = meta;
  else if (baseParams && Object.hasOwn(baseParams, 'metadata')) {
    // Object.assign keeps a key this object omits. Drop a metadata bag that only carried
    // a harness id the authorised target did not set. Delete the property, not the nested
    // object: that object may be the adapter's modelParams.
    delete baseParams.metadata;
  }
  const eff = effort || baseParams?.reasoning?.effort || baseParams?.reasoning_effort;
  if (eff) {
    out.reasoning = { ...(baseParams?.reasoning || {}), effort: eff };
  }
  if (maxTokens) out.max_output_tokens = maxTokens;

  if (rendered && typeof rendered.prompt === 'string') {
    if (rendered.system) out.instructions = rendered.system;
    out.input = [{ role: 'user', content: [{ type: 'input_text', text: rendered.prompt }] }];
  } else {
    const sys = messages
      .filter((m) => m.role === 'system' || m.role === 'developer')
      .map((m) => (typeof m.content === 'string' ? m.content : ''))
      .filter(Boolean)
      .join('\n\n');
    const conv = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
    if (session) {
      out.previous_response_id = session;
      const lastAsst = findLastIndex(conv, (m) => m.role === 'assistant');
      const tail = lastAsst >= 0 ? conv.slice(lastAsst + 1) : conv.slice(-1);
      out.input = toUhpInputItems(tail.length ? tail : conv.slice(-1));
    } else {
      if (sys) out.instructions = sys;
      out.input = toUhpInputItems(conv);
    }
  }

  if (tools?.length) {
    out.tools = tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description || '',
      parameters: t.parameters || { type: 'object', properties: {} },
    }));
    if (toolChoice) {
      if (toolChoice.mode === 'required') out.tool_choice = 'required';
      else if (toolChoice.mode === 'named' && toolChoice.name) out.tool_choice = { type: 'function', name: toolChoice.name };
      else if (toolChoice.mode === 'none') out.tool_choice = 'none';
    }
  }
  return out;
}

function findLastIndex(arr, pred) {
  for (let i = arr.length - 1; i >= 0; i--) {
    if (pred(arr[i], i)) return i;
  }
  return -1;
}

function toUhpInputItems(messages) {
  const items = [];
  for (const m of messages || []) {
    if (m.role === 'user') {
      if (Array.isArray(m.content)) {
        const parts = m.content.map((p) => (p.type === 'text' ? { type: 'input_text', text: p.text || '' } : p));
        items.push({ role: 'user', content: parts });
      } else {
        items.push({ role: 'user', content: [{ type: 'input_text', text: String(m.content ?? '') }] });
      }
    } else if (m.role === 'assistant') {
      if (typeof m.content === 'string' && m.content) {
        items.push({ role: 'assistant', content: [{ type: 'output_text', text: m.content }] });
      }
      if (Array.isArray(m.toolCalls)) {
        for (const tc of m.toolCalls) {
          items.push({
            type: 'function_call',
            call_id: tc.id || 'call_1',
            name: tc.name,
            arguments: typeof tc.rawArgs === 'string' ? tc.rawArgs : JSON.stringify(tc.arguments ?? {}),
          });
        }
      }
    } else if (m.role === 'tool') {
      items.push({
        type: 'function_call_output',
        call_id: m.toolCallId || m.id || 'call_1',
        output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      });
    }
  }
  return items;
}

/**
 * Parse a UHP `/v1/responses` stream (or JSON response on an idempotent replay) into canonical
 * keysmith events: `session`, `reasoning`, `delta`, `tool_call`, `usage`, `usage_unknown`, `error`, `done`.
 */
async function* parseUhpStream(res, { expectTools = false, adapter = null } = {}) {
  const adapterId = adapter?.id || 'uhp';
  const reportsCost = adapter?.reportsCost === true;
  const ct = res.headers?.get?.('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const body = await res.json().catch(() => null);
    if (!body) {
      yield { type: 'error', message: `${adapterId}: empty response` };
      yield { type: 'done', finishReason: 'stop' };
      return;
    }
    yield* eventsFromUhpResponse(body, { expectTools, adapter, res });
    return;
  }

  let sessionSent = false;
  let anyDelta = false;
  let anyReasoning = false;
  let usageSent = false;
  const functionCalls = new Map();
  const resultedCalls = new Set();

  for await (const frame of sseFrames(res.body)) {
    if (frame.data === '[DONE]') break;
    const d = typedFrame(frame);
    if (!d) continue;
    const type = d.type;
    if (type === 'response.created' || type === 'response.in_progress') {
      const resp = d.response;
      const ignored = resp?.metadata?.ignored_fields;
      if (Array.isArray(ignored) && ignored.includes('tools')) {
        if (adapter && sameCredentials(adapter, res)) adapter._uhpToolsIgnored = true;
        if (expectTools) {
          const usage = fromProvider(resp?.usage || d.usage, { dialect: 'openai', reportsCost });
          const err = new LlmError(`${adapterId}: upstream ignored tools field`, { status: 502, provider: adapter?.id });
          err.fallbackReason = 'uhp_tools_ignored';
          if (usage) err.usage = usage;
          throw carryCredentials(err, res);
        }
      }
      if (resp?.id && !sessionSent) {
        sessionSent = true;
        yield { type: 'session', id: resp.id };
      }
    } else if (type === 'response.output_text.delta') {
      if (typeof d.delta === 'string' && d.delta) {
        anyDelta = true;
        yield { type: 'delta', text: d.delta };
      }
    } else if (
      type === 'response.reasoning_summary_text.delta' ||
      type === 'response.reasoning.delta' ||
      type === 'response.reasoning_text.delta'
    ) {
      if (typeof d.delta === 'string' && d.delta) {
        anyReasoning = true;
        yield { type: 'reasoning', text: d.delta };
      }
    } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = d.item;
      if (item?.type === 'function_call') {
        const cid = item.call_id || item.id;
        if (cid) functionCalls.set(cid, item);
      } else if (item?.type === 'function_call_output') {
        if (item.call_id) resultedCalls.add(item.call_id);
      }
    } else if (type === 'response.function_call_arguments.done') {
      if (d.item_id) {
        for (const [cid, item] of functionCalls.entries()) {
          if (item.id === d.item_id || cid === d.item_id) {
            functionCalls.set(cid, { ...item, arguments: d.arguments ?? item.arguments });
          }
        }
      }
    } else if (type === 'response.completed' || type === 'response.incomplete') {
      const resp = d.response || {};
      if (resp.id && !sessionSent) {
        sessionSent = true;
        yield { type: 'session', id: resp.id };
      }
      for (const item of resp.output || []) {
        if (item?.type === 'function_call') {
          const cid = item.call_id || item.id;
          if (cid) functionCalls.set(cid, item);
        } else if (item?.type === 'function_call_output' && item.call_id) {
          resultedCalls.add(item.call_id);
        } else if (item?.type === 'reasoning' && !anyReasoning) {
          for (const s of item.summary || []) {
            if (s?.text) {
              anyReasoning = true;
              yield { type: 'reasoning', text: s.text };
            }
          }
        } else if (item?.type === 'message' && !anyDelta) {
          for (const c of item.content || []) {
            if ((c?.type === 'output_text' || c?.type === 'text') && c.text) {
              anyDelta = true;
              yield { type: 'delta', text: c.text };
            }
          }
        }
      }
      const clientCalls = [...functionCalls.entries()].filter(([cid]) => !resultedCalls.has(cid));
      for (const [cid, fc] of clientCalls) {
        const rawArgs = typeof fc.arguments === 'string' ? fc.arguments : JSON.stringify(fc.arguments ?? {});
        let args = {};
        try {
          args = rawArgs ? JSON.parse(rawArgs) : {};
        } catch {}
        yield { type: 'tool_call', id: cid, name: fc.name, arguments: rawArgs, args };
      }
      const uEvt = usageEvent(resp, { dialect: 'openai', reportsCost }) ?? usageEvent(d, { dialect: 'openai', reportsCost });
      if (uEvt) {
        usageSent = true;
        yield uEvt;
      }
      yield { type: 'done', finishReason: clientCalls.length ? 'tool_calls' : uhpFinish(resp) };
      return;
    } else if (type === 'response.failed' || type === 'error') {
      const errObj = frameError(d.response) || frameError(d);
      const msg = errObj?.message || 'uhp stream error';
      const uEvt = usageEvent(d.response, { dialect: 'openai', reportsCost }) ?? usageEvent(d, { dialect: 'openai', reportsCost });
      if (uEvt && !usageSent) {
        usageSent = true;
        yield uEvt;
      }
      yield streamError(msg, errObj, d.response, d);
      yield { type: 'done', finishReason: 'stop' };
      return;
    }
  }

  const clientCalls = [...functionCalls.entries()].filter(([cid]) => !resultedCalls.has(cid));
  for (const [cid, fc] of clientCalls) {
    const rawArgs = typeof fc.arguments === 'string' ? fc.arguments : JSON.stringify(fc.arguments ?? {});
    let args = {};
    try {
      args = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {}
    yield { type: 'tool_call', id: cid, name: fc.name, arguments: rawArgs, args };
  }
  yield { type: 'done', finishReason: clientCalls.length ? 'tool_calls' : 'stop' };
}

/** The error a frame (or a JSON body) carries, as an object: its `error`, or the frame itself when that is the error object. Null for any other. */
export function frameError(d) {
  const error = d?.error || (d?.type === 'error' || d?.object === 'error' ? d : null);
  return !error || typeof error === 'object' ? error : plainError(error, d);
}

/** An error that is no object, as one: told in words, by its number, or only flagged (`true`), with its text in the `message` beside it. */
function plainError(error, beside) {
  const text = typeof error !== 'string' && typeof beside?.message === 'string' ? beside.message : '';
  return { message: text || String(error), ...(typeof error === 'number' ? { code: error } : {}) };
}

/** The HTTP status that `o` names in its own fields, from `least` on. */
const statusIn = (o, least) => [o?.status, o?.status_code, o?.code].map(Number).find((n) => n >= least && n < 600);

/**
 * An error the upstream put in its answer. `requestFault`: it is about the request (what an HTTP 400,
 * 413 or 422 says), so it is no failure of the leg. A number the error carries decides; without one,
 * only a type or code that names the request does, never one that names the key or the account.
 * That number goes along as `upstreamStatus`: a 404 here is what a 404 answer is. `beside`: the objects the
 * error stands in, nearest first; their number or code is read when the error itself has none.
 */
export function streamError(message, err, ...beside) {
  // Beside an error a 200 is the answer's status, not the error's.
  const number = statusIn(err, 100) ?? beside.map((o) => statusIn(o, 400)).find(Boolean);
  const code = String([err, ...beside].map((o) => o?.code).find((c) => c != null) ?? '');
  const about = number ? REQUEST_FAULTS.has(number)
    : ['request_too_large', 'context_length_exceeded'].some((x) => x === err?.type || x === code)
      || (err?.type === 'invalid_request_error' && !/key|auth|permission|quota|billing|limit|model/i.test(code));
  return { type: 'error', message: redactSecrets(message), ...(about ? { requestFault: true } : {}), ...(number >= 400 ? { upstreamStatus: number } : {}) };
}

function* eventsFromUhpResponse(resp, { expectTools = false, adapter = null, res = null } = {}) {
  const adapterId = adapter?.id || 'uhp';
  const reportsCost = adapter?.reportsCost === true;
  const ignored = resp?.metadata?.ignored_fields;
  if (Array.isArray(ignored) && ignored.includes('tools')) {
    if (adapter && sameCredentials(adapter, res)) adapter._uhpToolsIgnored = true;
    if (expectTools) {
      const usage = fromProvider(resp?.usage, { dialect: 'openai', reportsCost });
      const err = new LlmError(`${adapterId}: upstream ignored tools field`, { status: 502, provider: adapter?.id });
      err.fallbackReason = 'uhp_tools_ignored';
      if (usage) err.usage = usage;
      throw carryCredentials(err, res);
    }
  }
  if (resp.id) yield { type: 'session', id: resp.id };
  if (resp.status === 'failed' || resp.error) {
    const errObj = frameError(resp);
    const msg = errObj?.message || 'uhp response failed';
    const uEvt = usageEvent(resp, { dialect: 'openai', reportsCost });
    if (uEvt) yield uEvt;
    yield streamError(msg, errObj, resp);
    yield { type: 'done', finishReason: 'stop' };
    return;
  }
  const functionCalls = new Map();
  const resultedCalls = new Set();
  for (const item of resp.output || []) {
    if (item?.type === 'reasoning') {
      for (const s of item.summary || []) {
        if (s?.text) yield { type: 'reasoning', text: s.text };
      }
    } else if (item?.type === 'message') {
      for (const c of item.content || []) {
        if ((c?.type === 'output_text' || c?.type === 'text') && c.text) {
          yield { type: 'delta', text: c.text };
        }
      }
    } else if (item?.type === 'function_call') {
      const cid = item.call_id || item.id;
      if (cid) functionCalls.set(cid, item);
    } else if (item?.type === 'function_call_output' && item.call_id) {
      resultedCalls.add(item.call_id);
    }
  }
  const clientCalls = [...functionCalls.entries()].filter(([cid]) => !resultedCalls.has(cid));
  for (const [cid, fc] of clientCalls) {
    const rawArgs = typeof fc.arguments === 'string' ? fc.arguments : JSON.stringify(fc.arguments ?? {});
    let args = {};
    try {
      args = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {}
    yield { type: 'tool_call', id: cid, name: fc.name, arguments: rawArgs, args };
  }
  const uEvt = usageEvent(resp, { dialect: 'openai', reportsCost });
  if (uEvt) yield uEvt;
  yield { type: 'done', finishReason: clientCalls.length ? 'tool_calls' : uhpFinish(resp) };
}

/**
 * How a UHP response without calls ended, in the words of the `done` event: an incomplete one
 * was cut by the provider's filter (`content_filter`) or at its output limit (`length`, every
 * other reason, the default when none is given).
 */
function uhpFinish(resp) {
  if (resp?.status !== 'incomplete') return 'stop';
  return resp.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length';
}

/**
 * The usage a provider's frame holds, its error's too, as the event to pass on, read by the usage contract
 * (src/leg-usage.js); null when it says nothing. Counts nobody can read are `usage_unknown`, so the log never holds a 0 for them.
 */
function usageEvent(frame, opts) {
  const usage = fromFrame(frame, opts);
  return usage && eventOfUsage(usage);
}

/**
 * Gemini 3.8 Flash on Google's OpenAI-compatible endpoint thinks by default, and its thinking is
 * counted against `max_tokens`: asked for one word with `max_tokens: 8` (a virtual model's
 * classifier), it spent them thinking and answered nothing, while `reasoning_effort: "minimal"` is
 * refused for it (400 "Thinking level MINIMAL is not supported for this model", 2026-11-13) and
 * `"none"` answers. A request for at most TINY_OUTPUT_MAX_TOKENS tokens that chose no effort of its
 * own (nor in `modelParams`) is sent with the effort below; any other request is left as it is.
 */
export const TINY_OUTPUT_MAX_TOKENS = 16;
const TINY_OUTPUT_EFFORT = [{ host: 'generativelanguage.googleapis.com', model: /^gemini-3\.8-flash(?!-lite)/, effort: 'none' }];

/** The reasoning effort a tiny-output request to `model` on `host` is sent with, or null. */
export function tinyOutputEffort(host, model, maxTokens) {
  const n = Number(maxTokens);
  if (!Number.isFinite(n) || n <= 0 || n > TINY_OUTPUT_MAX_TOKENS) return null;
  const rule = TINY_OUTPUT_EFFORT.find((r) => r.host === host && r.model.test(String(model || '')));
  return rule ? rule.effort : null;
}

/**
 * The spellings a request chooses its reasoning effort in: OpenAI's `reasoning_effort`, the
 * `reasoning: {effort}` object some OpenAI-compatible APIs take, and Google's
 * `thinking_config` (`thinking_budget` / `thinking_level`), which its OpenAI-compatible
 * endpoint reads from `extra_body.google` (Google's own examples) or `google`. Google refuses
 * `reasoning_effort` and a thinking budget in one request; here that refusal would be counted
 * as the leg refusing the tools, and the route would answer tool-less from a CLI leg.
 */
function effortIn(body) {
  if (!body || typeof body !== 'object') return false;
  if (body.reasoning_effort != null || body.reasoning != null) return true;
  return [body.extra_body?.google, body.google].some((g) => g && typeof g === 'object' && g.thinking_config != null);
}

/**
 * `modelParams` under a client body: when the client set its effort itself, in any spelling,
 * every effort field `modelParams` would add is left out, so the request carries one — the
 * client's. Other params are untouched.
 */
function withoutEffortIfSet(params, body) {
  if (!effortIn(body) || !effortIn(params)) return params;
  const out = { ...params };
  delete out.reasoning_effort;
  delete out.reasoning;
  for (const key of ['extra_body', 'google']) {
    const holder = key === 'extra_body' ? out.extra_body?.google : out.google;
    if (!holder || typeof holder !== 'object' || holder.thinking_config == null) continue;
    const { thinking_config: _dropped, ...rest } = holder;
    if (key === 'extra_body') out.extra_body = { ...out.extra_body, google: rest };
    else out.google = rest;
  }
  return out;
}

/** A header map: names to strings. Absent is none. */
function checkHeaders(id, field, headers) {
  if (headers == null) return {};
  if (typeof headers !== 'object' || Array.isArray(headers) || Object.values(headers).some((v) => typeof v !== 'string')) {
    throw new Error(`adapter "${id}": ${field} must map header names to strings, e.g. {"copilot-vision-request": "true"}`);
  }
  return headers;
}

/** `modelParams` must map a model id (or `"*"`) to an object of request fields; a load error otherwise. */
function checkModelParams(id, params) {
  if (params == null) return null;
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(params)) throw new Error(`adapter "${id}": modelParams must map a model id to request fields, e.g. {"gemini-4-argon": {"reasoning_effort": "high"}}`);
  for (const [model, fields] of Object.entries(params)) {
    if (!isObj(fields)) throw new Error(`adapter "${id}": modelParams["${model}"] must be an object of request fields`);
  }
  return params;
}

function anthropicWireMessages(messages, adapterId) {
  const out = [];
  for (let i = 0; i < messages.length; ) {
    const m = messages[i];
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const blocks = [];
      if (Array.isArray(m.content)) {
        for (const b of m.content) blocks.push(b);
      } else if (typeof m.content === 'string' && m.content.length > 0) {
        blocks.push({ type: 'text', text: m.content });
      }
      for (const tc of m.tool_calls) {
        const fn = tc?.function || {};
        const name = typeof fn.name === 'string' ? fn.name : (typeof tc?.name === 'string' ? tc.name : '');
        const id = typeof tc?.id === 'string' && tc.id ? tc.id : '';
        const rawArgs = fn.arguments !== undefined ? fn.arguments : tc?.arguments;
        let input = null;
        if (typeof rawArgs === 'string') {
          try {
            input = JSON.parse(rawArgs);
          } catch {
            input = null;
          }
        } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
          input = rawArgs;
        }
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          const err = new LlmError(`tool_calls arguments for "${name || id || 'tool'}" must be a JSON object`, {
            status: 400,
            type: 'invalid_request_error',
            provider: adapterId,
          });
          err.clientError = true;
          throw err;
        }
        blocks.push({ type: 'tool_use', id, name, input });
      }
      out.push({ role: 'assistant', content: blocks });
      i++;
      continue;
    }
    if (m.role === 'tool') {
      const blocks = [];
      while (i < messages.length && messages[i].role === 'tool') {
        const tm = messages[i++];
        blocks.push({
          type: 'tool_result',
          tool_use_id: typeof tm.tool_call_id === 'string' ? tm.tool_call_id : '',
          content: typeof tm.content === 'string' ? tm.content : Array.isArray(tm.content) ? tm.content : String(tm.content ?? ''),
        });
      }
      if (i < messages.length && messages[i].role === 'user') {
        const um = messages[i++];
        if (Array.isArray(um.content)) {
          blocks.push(...um.content);
        } else if (typeof um.content === 'string' && um.content.length > 0) {
          blocks.push({ type: 'text', text: um.content });
        }
      }
      out.push({ role: 'user', content: blocks });
      continue;
    }
    out.push(m);
    i++;
  }
  return out;
}

async function* parseOpenaiStream(body, { reportsCost = false } = {}) {
  let finishReason = 'stop';
  for await (const data of sseEvents(body)) {
    if (data === '[DONE]') return void (yield { type: 'done', finishReason });
    let d;
    try {
      d = JSON.parse(data);
    } catch {
      continue;
    }
    const choice = d.choices?.[0];
    const text = choice?.delta?.content ?? choice?.message?.content;
    if (typeof text === 'string' && text) yield { type: 'delta', text };
    if (choice?.delta?.reasoning_content) yield { type: 'reasoning', text: choice.delta.reasoning_content };
    const said = usageEvent(d, { dialect: 'openai', reportsCost });
    if (said) yield said;
    if (choice?.finish_reason) finishReason = choice.finish_reason;
    // Redacted here, at the source: a provider that rejects its key mid-stream quotes it, and
    // this message is written to clients, logs and the usage log further on.
    const failed = frameError(d);
    if (failed) yield streamError(failed.message || JSON.stringify(failed), failed, d);
  }
  yield { type: 'done', finishReason };
}

/**
 * An Anthropic stop_reason in the words of the `done` event: cut at the output limit (max_tokens,
 * model_context_window_exceeded) is `length`, a refusal `content_filter`, anything else `stop`.
 */
function anthropicFinish(stopReason) {
  if (stopReason === 'max_tokens' || stopReason === 'model_context_window_exceeded') return 'length';
  if (stopReason === 'refusal') return 'content_filter';
  return 'stop';
}

async function* parseAnthropicStream(body, { reportsCost = false } = {}) {
  let finishReason = 'stop';
  for await (const frame of sseFrames(body)) {
    const d = typedFrame(frame);
    if (!d) continue;
    switch (d.type) {
      case 'content_block_delta':
        if (d.delta?.type === 'text_delta' && d.delta.text) yield { type: 'delta', text: d.delta.text };
        else if (d.delta?.type === 'thinking_delta' && d.delta.thinking) yield { type: 'reasoning', text: d.delta.thinking };
        break;
      case 'message_start': {
        // Anthropic's input_tokens is the uncached input alone: the contract adds the cache read and written.
        const said = usageEvent(d, { dialect: 'anthropic', reportsCost });
        if (said) yield said;
        break;
      }
      case 'message_delta': {
        if (d.delta?.stop_reason) finishReason = anthropicFinish(d.delta.stop_reason);
        const said = usageEvent(d, { dialect: 'anthropic', reportsCost });
        if (said) yield said;
        break;
      }
      case 'message': {
        for (const b of d.content || []) {
          if (b?.type === 'text' && b.text) yield { type: 'delta', text: b.text };
        }
        const said = usageEvent(d, { dialect: 'anthropic', reportsCost });
        if (said) yield said;
        yield { type: 'done', finishReason: anthropicFinish(d.stop_reason) };
        return;
      }
      case 'error': {
        const said = usageEvent(d, { dialect: 'anthropic', reportsCost });
        if (said) yield said;
        yield streamError(d.error?.message || 'anthropic stream error', d.error, d);
        break;
      }
      case 'message_stop':
        yield { type: 'done', finishReason };
        return;
      default:
        break;
    }
  }
  yield { type: 'done', finishReason };
}

/**
 * A frame of a wire whose events name themselves in `type` (Anthropic, UHP) as its object, null for one that is none.
 * An error is often not the wire's own (a proxy's): the line `event: error` says it, whatever `type` the data has
 * (the error's own, `overloaded_error`), or an `error` in data without a type. It gets the type `error`. One that has
 * no `error` is the error itself, and one that is no object becomes one with a `message` (`plainError`).
 */
function typedFrame({ event, data }) {
  let d;
  try {
    d = JSON.parse(data);
  } catch {
    if (event !== 'error') return null;
    d = data;
  }
  const object = d && typeof d === 'object' ? d : null;
  const named = event === 'error' || object?.type === 'error';
  if (object?.type && !named) return object;
  const error = object?.error || (named ? d ?? data : null);
  if (!error && !named) return object;
  return { ...object, type: 'error', error: typeof error === 'object' ? error : plainError(error, object) };
}

/** The value of `field` in one event's lines, which end in LF or CRLF. */
const sseField = (block, field) => block.split(/\r?\n/).filter((l) => l.startsWith(`${field}:`)).map((l) => l.slice(field.length + 1).replace(/^ /, '')).join('\n');
const sseFrame = (block) => ({ event: sseField(block, 'event').trim(), data: sseField(block, 'data') });

/** Server-Sent Events -> the `data:` payload of each event (`sseFrames`). */
export async function* sseEvents(body) {
  for await (const { data } of sseFrames(body)) yield data;
}

/**
 * Server-Sent Events -> `{ event, data }` of each event with data (or a single JSON body when a stub answers without SSE).
 * A last event without its blank line is read too: it can be the error that ended the stream.
 */
async function* sseFrames(body) {
  if (!body) return;
  const decoder = new TextDecoder();
  let buf = '';
  let yielded = false;
  for await (const chunk of iterate(body)) {
    buf += decoder.decode(chunk, { stream: true });
    for (let m; (m = /\r?\n\r?\n/.exec(buf)); ) {
      const frame = sseFrame(buf.slice(0, m.index));
      buf = buf.slice(m.index + m[0].length);
      if (frame.data.trim()) {
        yielded = true;
        yield frame;
      }
    }
  }
  buf += decoder.decode();
  const tail = buf.trim();
  const last = !yielded && tail.startsWith('{') ? { event: '', data: tail } : sseFrame(tail);
  if (last.data.trim()) yield last;
}

export function upstreamIdFromHeaders(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  for (const h of ['request-id', 'x-request-id', 'anthropic-request-id', 'openai-request-id']) {
    const v = headers.get(h);
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

async function* iterate(body) {
  if (typeof body[Symbol.asyncIterator] === 'function') return void (yield* body);
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

/**
 * An upstream's refusal, as the provider said it. Auth failures, rate limits (429) and
 * "unavailable / overloaded" (503) keep their status, and a `retry-after` the provider sent
 * travels with them, so a client's own backoff sees what it would have seen talking to the
 * provider directly. Anything else is a 502 from the gateway's point of view — except on
 * the tool-call relay (`keepStatus`), which answers with whatever status the provider did.
 * `withUsage`: the usage the refusal's body reported rides on the error, as on the UHP refusal
 * that ignored the tools field (parseUhpStream): those tokens were spent, and the row says so.
 * Counts nobody can read ride along too, with the reason and the cost the body named (`reportsCost`).
 */
export function upstreamError(id, res, text, { keepStatus = false, catalogue = null, withUsage = false, reportsCost = false } = {}) {
  const status = res.status;
  const kept = keepStatus || status === 401 || status === 403 || status === 429 || status === 503;
  const err = new LlmError(`${id} ${status}: ${describeErrorBody(text)}`, {
    status: kept ? status : 502,
    type: status === 401 || status === 403 ? 'auth_error' : status === 429 ? 'rate_limit_error' : 'upstream_error',
    provider: id,
  });
  err.upstreamStatus = status; // the provider's own status: err.status is a 502 for most (see above)
  err.accountRefusal = isAccountRefusal(status, text);
  // A 402 account refusal from a grouped catalogue source is not a generic upstream failure:
  // the described face keeps the provider's status and type, so the client sees the spent
  // account, and no retry-after invites it to ask again. Relay sites already pass keepStatus;
  // only the translated faces need this lookup.
  const grouped = !kept && status === 402 && err.accountRefusal && Boolean(catalogue?.get?.()?.get?.(id)?.group);
  if (grouped) {
    err.status = 402;
    err.type = 'quota_exceeded_error';
    // The provider's wait still closes the group for as long as it said (the catalogue reads
    // retryAfter), but the client must not be invited to ask again: no header on this answer.
    err.noRetryAfter = true;
  }
  const retryAfter = res.headers?.get?.('retry-after');
  if (retryAfter) err.retryAfter = retryAfter;
  const upstreamId = upstreamIdFromHeaders(res.headers);
  if (upstreamId) err.upstreamId = upstreamId;
  const usage = withUsage ? refusalUsage(text, reportsCost) : null;
  if (usage) err.usage = usage;
  return carryCredentials(err, res);
}

/** The usage a refusal's body reported, beside its error or in it: a JSON body (Google's is a one-element array) or an event stream. */
function refusalUsage(text, reportsCost) {
  const json = bodyJson(text);
  const frames = json ? [json].flat() : text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => bodyJson(l.slice(5)));
  return frames.reduce((usage, frame) => mergeReports(usage, fromFrame(frame, { dialect: 'openai', reportsCost })), null);
}

/** An error body as JSON, or null when it is none. */
function bodyJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The message out of an error body. Google's OpenAI-compatible endpoint wraps its error in
 * a one-element array (`[{"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", …}}]`); its
 * quota message names the limit and the model near the end, so the cut is generous. Redacted
 * before it is cut, like truncate(): a cut through a key leaves a piece no pattern knows.
 */
export function describeErrorBody(text) {
  const t = redactSecrets(String(text || '')).replace(/\s+/g, ' ').trim();
  if (!t) return '(empty body)';
  try {
    let j = JSON.parse(t);
    if (Array.isArray(j)) j = j[0] || {};
    const m = j.error?.message || j.message || (typeof j.error === 'string' ? j.error : null);
    const kind =
      typeof j.error?.status === 'string'
        ? `${j.error.status}: `
        : typeof j.error === 'string' && typeof j.message === 'string' && j.error !== j.message
          ? `${j.error}: `
          : '';
    if (m) return `${kind}${m}`.slice(0, 600);
  } catch {}
  return t.slice(0, 600);
}

/**
 * Known allow-list of OpenAI chat completion request fields forwarded upstream on the tool-call
 * relay (`rawChat`). Router/aggregator fields (`models`, `provider`, `route`, `transforms`,
 * `fallbacks`, `api_key`, etc.) are stripped so a scoped client cannot override upstream routing.
 */
export const OPENAI_CHAT_RELAY_FIELDS = new Set([
  'model',
  'messages',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'functions',
  'function_call',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'n',
  'stop',
  'max_tokens',
  'max_completion_tokens',
  'presence_penalty',
  'frequency_penalty',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'user',
  'response_format',
  'seed',
  'reasoning_effort',
  'reasoning',
  'modalities',
  'audio',
  'prediction',
  'web_search_options',
  'prompt_cache_key',
  'verbosity',
  'google',
  'thinking',
]);

/**
 * The Messages API's request fields a verbatim relay passes on (POST /v1/messages): what a client
 * such as Claude Code sends — its tools, tool_choice, thinking, context_management, output_config
 * (effort) — and the sampling fields. `mcp_servers` and `container` are not: they have the
 * upstream reach out to servers, or keep a sandbox, on this gateway's credential.
 */
const ANTHROPIC_MESSAGES_RELAY_FIELDS = new Set([
  'model',
  'messages',
  'system',
  'max_tokens',
  'metadata',
  'stop_sequences',
  'stream',
  'temperature',
  'top_p',
  'top_k',
  'tools',
  'tool_choice',
  'thinking',
  'service_tier',
  'context_management',
  'output_config',
  'output_format',
]);

export function pickMessagesRelayFields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const out = {};
  for (const k of Object.keys(body)) if (ANTHROPIC_MESSAGES_RELAY_FIELDS.has(k)) out[k] = body[k];
  return out;
}

const ANTHROPIC_COUNT_TOKENS_FIELDS = new Set([
  'model',
  'messages',
  'system',
  'tools',
  'tool_choice',
  'thinking',
]);

export function pickCountTokensFields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const out = {};
  for (const k of Object.keys(body)) if (ANTHROPIC_COUNT_TOKENS_FIELDS.has(k)) out[k] = body[k];
  return out;
}

/**
 * The `anthropic-beta` value a relay sends: the feature tokens of `values` (header strings, comma
 * separated), deduplicated, at most 32 — never an `oauth-*` one (the credential is an API key) or
 * anything that is not a token. null when none is left.
 */
export function anthropicBetas(values) {
  const out = [];
  for (const v of [values].flat()) {
    if (typeof v !== 'string') continue;
    for (const t of v.split(',').map((x) => x.trim())) {
      if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(t) || /^oauth-/i.test(t) || out.includes(t)) continue;
      if (out.length < 32) out.push(t);
    }
  }
  return out.length ? out.join(',') : null;
}

export function pickChatRelayFields(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return {};
  const out = {};
  for (const k of Object.keys(body)) {
    if (OPENAI_CHAT_RELAY_FIELDS.has(k)) out[k] = body[k];
  }
  if (
    body.extra_body &&
    typeof body.extra_body === 'object' &&
    !Array.isArray(body.extra_body) &&
    Object.hasOwn(body.extra_body, 'google') &&
    body.extra_body.google !== undefined
  ) {
    out.extra_body = { google: body.extra_body.google };
  }
  return out;
}

const LIVE_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

function validateLiveUrl(rawUrl, id, field) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error(`adapter "${id}": ${field} must be a non-empty ws:// or wss:// URL`);
  }
  const trimmed = rawUrl.trim();
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error(`adapter "${id}": ${field} is not a valid URL`);
  }
  if (u.protocol !== 'wss:' && u.protocol !== 'ws:') {
    throw new Error(`adapter "${id}": ${field} must use wss:// or ws://`);
  }
  if (u.protocol === 'ws:') {
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!LIVE_LOOPBACK_HOSTS.has(host)) {
      throw new Error(`adapter "${id}": ${field} plain ws:// is only allowed for loopback hosts (127.0.0.1, localhost, ::1)`);
    }
  }
  return trimmed;
}

/**
 * Shared HTTP adapter reachability check (`keysmith_test` MCP tool and `keysmith doctor`).
 * Always issues a single cheap GET request without reading response bodies or sending a paid model call.
 */
export async function probeHttpHealth(id, raw, adapter, { fetchFn = globalThis.fetch, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS } = {}) {
  const target = resolveHttpHealthTarget(id, raw, adapter);
  const headers = {
    accept: 'application/json',
    ...(adapter && typeof adapter.authHeaders === 'function' ? adapter.authHeaders() : {}),
    ...(adapter?.headers || {}),
  };
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_HEALTH_TIMEOUT_MS;
  const t0 = Date.now();
  const latency = () => Math.max(0, Date.now() - t0);

  let res;
  try {
    res = await fetchFn(target.url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(ms),
    });
  } catch (e) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || e?.code === 'ABORT_ERR') {
      const secs = Number((ms / 1000).toFixed(3));
      return { ok: false, status: 'timeout', httpStatus: null, latencyMs: latency(), error: `no answer in ${secs} s`, target };
    }
    const rawMsg = String(e?.cause?.message || e?.message || '');
    const code = e?.cause?.code || e?.code || rawMsg.match(/\b(E[A-Z0-9_]{2,}|ERR_[A-Z0-9_]+|CERT_[A-Z0-9_]+|DEPTH_ZERO_[A-Z0-9_]+|UNABLE_TO_[A-Z0-9_]+)\b/)?.[1] || null;
    return {
      ok: false,
      status: 'unreachable',
      httpStatus: null,
      latencyMs: latency(),
      error: code ? String(code) : e?.message || String(e),
      target,
    };
  }

  // Never read or return HTTP response bodies.
  try {
    await res.body?.cancel?.();
  } catch {}

  let status;
  if (res.ok) status = 'ok';
  else if (res.status === 401 || res.status === 403) status = 'unauthorized';
  else if (res.status === 404 || res.status === 405) status = target.isFallback ? 'no_models_endpoint' : 'no_such_endpoint';
  else if (res.status === 429) status = 'rate_limited';
  else status = 'http_error';

  return { ok: Boolean(res.ok), status, httpStatus: res.status, latencyMs: latency(), target };
}
