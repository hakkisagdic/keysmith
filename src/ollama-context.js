import { spawn } from 'node:child_process';
import { LlmError } from './util.js';
import { redactSecrets } from './redact.js';
import { promptTokensOf } from './leg-usage.js';

/**
 * Ollama answers a request longer than the model's context with a 200: it drops the middle of the
 * prompt (or the oldest messages) and says so in its own log only (FAB-4896). Measured on
 * 12 December 2026 with `num_ctx 3072`: about 9,000 tokens went in, `prompt_tokens` said 1,538,
 * and the answer was wrong. Three checks, on an Ollama source only:
 *
 *   before  the request's estimated size against the model's `num_ctx`: too long is a 400
 *           `context_length_exceeded`, and Ollama is never asked;
 *   before  `modelCheck`, a command of the owner's that says whether this machine can load the
 *           model now, asked only when the model is not loaded: no is a 503;
 *   after   `prompt_tokens` against the size of what was sent: an answer to a cut prompt is an
 *           error, never a success.
 */

const SHOW_TIMEOUT_MS = 3_000;
const KNOWN_FOR_MS = 600_000; // a model's context, once read
const UNKNOWN_FOR_MS = 30_000; // no answer, or no num_ctx: asked again soon
const CHECK_TIMEOUT_MS = 60_000;
const CHECK_RETRY_MS = 2_000;
const CHECK_YES_FOR_MS = 60_000; // the model is being loaded, and /api/ps does not list it yet
const CACHE_MAX = 256; // model ids come from the client

/** Whether an HTTP adapter's upstream is Ollama itself: `ollama: true|false` in its entry decides, else its name or its port. */
export function isOllama(id, cfg = {}) {
  if (typeof cfg.ollama === 'boolean') return cfg.ollama;
  if (cfg.profile === 'ollama' || /^ollama(?![a-z0-9])/i.test(String(id || ''))) return true;
  try {
    const u = new URL(String(cfg.baseUrl || ''));
    return u.port === '11434' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** `modelCheck` as an argv, or null. A shape the gateway cannot run is a load error, not a check that silently never happens. */
export function checkModelCheck(id, value) {
  if (value === undefined || value === null || value === false) return null;
  const argv = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== 'string' || !a.trim())) {
    throw new Error(`adapter "${id}": modelCheck must be a command as a list, e.g. ["/path/to/machine-resources.sh", "model-check"] (the model is added as its last argument)`);
  }
  return [...argv];
}

/* -------------------------------------------------------------------------- size of a request */

/** One character's share of a token at most, by what it is: checked against a BPE tokenizer on Turkish, English, code and JSON. */
function weight(c) {
  if (c >= 48 && c <= 57) return 1; // Qwen's tokenizer spends a token on every digit
  if (c < 128) return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c <= 32 ? 0.34 : 0.6;
  if (c < 0x250) return 1.3; // ç, ğ, ş: a Turkish word breaks at them
  if (c >= 0x370 && c < 0x530) return 0.7;
  return c > 0xffff ? 3 : 1.3;
}

/** Text no tokenizer has words for: base64, a hash, a minified blob. */
const DENSE_RUN = /[A-Za-z0-9+/=_-]{40,}/g;

function tokensAtMost(text) {
  let n = 0;
  let spaces = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    spaces = c <= 32 ? spaces + 1 : 0;
    if (spaces <= 2) n += weight(c);
  }
  for (const [run] of text.matchAll(DENSE_RUN)) n += run.length * 0.4;
  return n;
}

const isMedia = (part) => part && typeof part === 'object' && typeof part.type === 'string' && /image|audio|video|file/.test(part.type);

/** Every string under `value`, its keys too: a tool's schema goes into the prompt whole. */
function* strings(value) {
  if (typeof value === 'string') yield value;
  else if (typeof value === 'number' || typeof value === 'boolean') yield String(value);
  else if (Array.isArray(value)) for (const v of value) yield* strings(v);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      yield k;
      yield* strings(v);
    }
  }
}

/**
 * The size of a chat request in tokens: `atMost`, on the safe side (an English text counts about a
 * third more than it is), and `atLeast`, what any tokenizer would find in the messages' own text.
 */
export function requestSize(body) {
  let atMost = 8;
  let plain = 0;
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    atMost += 8; // the role and the template around it
    const { role: _role, content, ...rest } = m && typeof m === 'object' ? m : {};
    for (const part of Array.isArray(content) ? content : [content]) {
      if (isMedia(part)) {
        atMost += 1024;
        continue;
      }
      const text = typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '';
      atMost += tokensAtMost(text);
      plain += text.replace(/\s+/g, ' ').length;
    }
    for (const s of strings(rest)) atMost += tokensAtMost(s) + 1;
  }
  for (const s of strings([body?.tools, body?.functions, body?.response_format].filter(Boolean))) atMost += tokensAtMost(s) + 1;
  return { atMost: Math.ceil(atMost), atLeast: Math.floor(plain / 8) };
}

/** What is left of a prompt Ollama cut: `num_keep` (4, 5 with a start token) and the newer half of the rest. */
const isHalfWindow = (tokens, limit) => [4, 5].some((keep) => Math.abs(tokens - (limit - Math.floor((limit - keep) / 2))) <= 1);

/**
 * Whether `promptTokens`, Ollama's own count, says that the prompt was cut. Two signs: far fewer
 * tokens than the text can have, whatever the context is; and, for a request near the limit,
 * exactly the half window a cut leaves.
 */
export function looksCut(promptTokens, { atMost, atLeast }, limit = null) {
  if (!Number.isFinite(promptTokens) || promptTokens <= 0) return false;
  if (atLeast >= 1024 && promptTokens < atLeast) return true;
  return Boolean(limit) && atMost >= limit * 0.8 && isHalfWindow(promptTokens, limit);
}

/* ------------------------------------------------------------------------------- the two calls */

const fullName = (model) => (String(model).split('/').pop().includes(':') ? String(model) : `${model}:latest`);

/** The context a model's definition asks for, never over what the model itself has; null when it names none. */
export function contextOf(show) {
  const said = /^\s*num_ctx\s+(\d+)\s*$/m.exec(typeof show?.parameters === 'string' ? show.parameters : '');
  const numCtx = said ? Number(said[1]) : 0;
  if (!(numCtx > 0)) return null;
  const info = show.model_info && typeof show.model_info === 'object' ? show.model_info : {};
  const own = Number(info[`${info['general.architecture']}.context_length`]);
  return own > 0 ? Math.min(numCtx, own) : numCtx;
}

/** Run the owner's check: `{ code, why }`, `code` null when the command is not there to run. */
function runCheck(argv, model, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let late = false;
    const child = spawn(argv[0], [...argv.slice(1), model], { stdio: ['ignore', 'pipe', 'ignore'] });
    const timer = setTimeout(() => {
      late = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    const end = (result) => {
      clearTimeout(timer);
      child.stdout?.destroy();
      resolve(result);
    };
    child.stdout.on('data', (d) => {
      if (out.length < 2000) out += d;
    });
    child.on('error', (e) => end({ code: null, why: e.code || e.message }));
    // `exit`, not `close`: a grandchild that holds the pipe must not hold the request.
    child.on('exit', (code) => setImmediate(() => end({ code: late || code === null ? 3 : code, why: late ? `no answer in ${timeoutMs / 1000} s` : out })));
  });
}

const oneLine = (text) => redactSecrets(String(text || '')).replace(/\s+/g, ' ').trim().slice(0, 300);

/** Remember `value` under `key`, the oldest entry out when there are too many. */
function remember(map, key, value) {
  map.delete(key);
  if (map.size >= CACHE_MAX) map.delete(map.keys().next().value);
  map.set(key, value);
}

export class OllamaContext {
  /** `root`: Ollama's own address (no `/v1`). `headers`: what the adapter sends with every call. */
  constructor(id, { root, headers = () => ({}), modelCheck = null, checkTimeoutMs = CHECK_TIMEOUT_MS, checkRetryMs = CHECK_RETRY_MS, now = Date.now } = {}) {
    Object.assign(this, { id, root, headers, modelCheck, checkTimeoutMs, checkRetryMs, now });
    this.contexts = new Map(); // model -> { until, limit: Promise<number|null> }
    this.yes = new Map(); // model -> the time until which modelCheck's yes holds
    this.checking = new Map(); // model -> the check under way, shared by the requests that wait for it
    this.saidMissing = false;
  }

  async _ask(path, body) {
    const res = await fetch(this.root + path, {
      ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}),
      headers: { 'content-type': 'application/json', ...this.headers() },
      signal: AbortSignal.timeout(SHOW_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new Error(`${path} returned ${res.status}`);
    }
    return res.json();
  }

  /** The model's context in tokens, or null when Ollama does not say: such a request goes out as it always did. */
  limitOf(model) {
    const known = this.contexts.get(model);
    if (known && known.until > this.now()) return known.limit;
    const entry = { until: this.now() + UNKNOWN_FOR_MS, limit: null };
    entry.limit = this._ask('/api/show', { model }).then(contextOf).catch(() => null).then((limit) => {
      if (limit) entry.until = this.now() + KNOWN_FOR_MS;
      return limit;
    });
    remember(this.contexts, model, entry);
    return entry.limit;
  }

  /** Refuse a request that cannot be answered whole; else what `cut` needs to read its answer. */
  async admit(model, body, { signal = null } = {}) {
    if (typeof model !== 'string' || !model) return null;
    const size = requestSize(body);
    const limit = await this.limitOf(model);
    const out = Math.max(1, Number(body.max_completion_tokens ?? body.max_tokens) || 0);
    if (limit && size.atMost + out > limit) {
      const asked = out > 1 ? ` and up to ${out} for the answer` : '';
      throw this._refusal(`${this.id}/${model} has a context of ${limit} tokens, and this request needs about ${size.atMost}${asked}: Ollama would cut the prompt without a word. Shorten it, ask for a shorter answer, or raise the model's num_ctx`, 400);
    }
    if (this.modelCheck) await this._mayLoad(model, limit, signal);
    return { size, limit };
  }

  /** The error an answer to a cut prompt becomes, or null: `usage` is what the answer said it used. */
  cut(model, admitted, usage) {
    const tokens = promptTokensOf(usage);
    if (!admitted || !looksCut(tokens, admitted.size, admitted.limit)) return null;
    this.contexts.delete(model); // what is known of it may be out of date
    return `${this.id}/${model} read only ${tokens} tokens of a longer prompt: Ollama cut it to fit the model's context, so this answer is not one to the whole request. Shorten the prompt or raise the model's num_ctx`;
  }

  _refusal(message, status) {
    const tooLong = status === 400;
    const err = new LlmError(message, { status, type: tooLong ? 'invalid_request_error' : 'upstream_error', provider: this.id, ...(tooLong ? { code: 'context_length_exceeded' } : {}) });
    err.notAsked = true; // Ollama was not: the leg cost nothing
    err.localFailure = true; // keysmith's own refusal: no circuit-breaker count
    if (tooLong) err.legTooSmall = true; // a leg with a longer context may still answer
    return err;
  }

  async _loaded(model, limit) {
    const body = await this._ask('/api/ps').catch(() => null);
    const list = Array.isArray(body?.models) ? body.models : [];
    // Loaded with a shorter context than the definition's, Ollama loads it again.
    return list.some((m) => fullName(m?.name || m?.model || '') === fullName(model) && !(limit && m.context_length < limit));
  }

  async _mayLoad(model, limit, signal) {
    // The id is the client's, and an argument of the owner's command: only what Ollama itself takes as a name.
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(model)) return;
    if (await this._loaded(model, limit)) return;
    if ((this.yes.get(model) || 0) > this.now()) return;
    let check = this.checking.get(model);
    if (!check) {
      check = this._check(model).finally(() => this.checking.delete(model));
      this.checking.set(model, check);
    }
    const left = new Promise((_, reject) => {
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const { ok, why } = await (signal ? Promise.race([check, left]) : check);
    if (!ok) throw this._refusal(`${this.id}/${model} is not loaded, and this machine cannot load it now: ${why}`, 503);
  }

  /** The check itself: 0 yes, 1 no; anything else could not be measured, and is asked once more before it is a no. */
  async _check(model) {
    let r = null;
    for (let i = 0; i < 2; i++) {
      if (i) await new Promise((done) => setTimeout(done, this.checkRetryMs));
      r = await runCheck(this.modelCheck, model, this.checkTimeoutMs);
      if (r.code === null) {
        if (!this.saidMissing) process.stderr.write(`keysmith: adapter "${this.id}": modelCheck cannot be run (${oneLine(r.why)}), so models are loaded unchecked\n`);
        this.saidMissing = true;
        return { ok: true };
      }
      if (r.code === 0) {
        remember(this.yes, model, this.now() + CHECK_YES_FOR_MS);
        return { ok: true };
      }
      if (r.code === 1) break;
    }
    return { ok: false, why: oneLine(r.why) || (r.code === 1 ? 'its check said no' : `its check could not measure it (exit ${r.code})`) };
  }
}
