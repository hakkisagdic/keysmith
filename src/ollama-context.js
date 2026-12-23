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
 *   after   `prompt_tokens` against the size of what was sent and the context the model ran with
 *           (`/api/ps`): an answer to a cut prompt is an error, never a success.
 */

const SHOW_TIMEOUT_MS = 3_000;
const KNOWN_FOR_MS = 600_000; // a model's context, once read
const UNKNOWN_FOR_MS = 30_000; // no answer, or no num_ctx: asked again soon
const CHECK_TIMEOUT_MS = 60_000;
const CHECK_RETRY_MS = 2_000;
const CHECK_YES_FOR_MS = 60_000; // the model is being loaded, and /api/ps does not list it yet
const CACHE_MAX = 256; // model ids come from the client
const MODEL_ID_MAX = 256;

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

/** A letter's share of a token. A word costs one at least: a tokenizer never joins two of them. */
function letterWeight(c) {
  if (c < 128) return c <= 90 ? 0.62 : 0.33; // capitals are in few words a tokenizer knows
  if (c < 0x250) return 1.25; // ç, ğ, ş: a Turkish word breaks at them
  if (c >= 0x370 && c < 0x530) return 0.62; // Greek, Cyrillic
  if (c < 0x900) return 0.8; // Hebrew, Arabic
  if (c < 0x1000) return 1.3; // Indic scripts
  if (c < 0x2000) return 3; // Ethiopic, Georgian
  return c > 0xffff ? 3 : 1.25;
}

const isLetter = (ch, c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 0xc0 && /[\p{L}\p{M}]/u.test(ch));

/** Text no tokenizer has words for: base64, a hash, a minified blob. */
const DENSE_RUN = /[A-Za-z0-9+/=_-]{40,}/g;

/**
 * About how many tokens `text` is. Checked with cl100k_base (a token for every digit, as Qwen's
 * tokenizer counts) on 340 pieces of Turkish prose, tables, English, code and JSON: 0.9 to 1.5 times
 * the real count, 0.92 the lowest.
 */
export function estimateTokens(text) {
  let n = 0;
  let word = 0;
  let before = -1;
  let repeats = 0; // how many times in a row the character has come again
  const endWord = () => {
    if (word) n += Math.max(1, word);
    word = 0;
  };
  for (const ch of text) {
    const c = ch.codePointAt(0);
    repeats = c === before ? repeats + 1 : 0;
    before = c;
    if (c >= 48 && c <= 57) {
      endWord();
      n += 1; // Qwen's tokenizer spends a token on every digit
    } else if (repeats >= 3) {
      n += isLetter(ch, c) ? 0.12 : c < 128 ? 0.04 : 0.12; // a line of dashes, an indent
    } else if (isLetter(ch, c)) {
      word += letterWeight(c);
    } else {
      endWord();
      if (c <= 32) n += (repeats === 1 ? 0.3 : 0) + (c === 10 && repeats === 0 ? 0.5 : 0); // a single space goes with its word
      else n += c < 128 ? 0.7 : c > 0xffff ? 3 : 1.4;
    }
  }
  endWord();
  for (const [run] of text.matchAll(DENSE_RUN)) if (/\d/.test(run) && /[A-Za-z]/.test(run)) n += run.length * 0.2;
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

/** A model's thinking in an earlier answer: most chat templates leave it out of the next prompt. */
const THINKING = /<think>[\s\S]*?(<\/think>|$)/g;

/**
 * The size of a chat request in tokens, estimated: `needs`, everything that may go into the prompt;
 * `text`, the messages' own text, which no template leaves out; and `atLeast`, what any tokenizer
 * would find in that text.
 */
export function requestSize(body) {
  let needs = 8;
  let text = 0;
  let plain = 0;
  for (const m of Array.isArray(body?.messages) ? body.messages : []) {
    needs += 8; // the role and the template around it
    const { role, content, ...rest } = m && typeof m === 'object' ? m : {};
    for (const part of Array.isArray(content) ? content : [content]) {
      if (isMedia(part)) {
        needs += 1024;
        continue;
      }
      const said = typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '';
      const tokens = estimateTokens(said);
      needs += tokens;
      const kept = role === 'assistant' ? said.replace(THINKING, '') : said;
      text += kept === said ? tokens : estimateTokens(kept);
      plain += kept.replace(/\s+/g, ' ').replace(/(.)\1{3,}/gu, '$1').length;
    }
    for (const s of strings(rest)) needs += estimateTokens(s) + 1;
  }
  for (const s of strings([body?.tools, body?.functions, body?.response_format].filter(Boolean))) needs += estimateTokens(s) + 1;
  return { needs: Math.ceil(needs), text: Math.floor(text), atLeast: Math.floor(plain / 8) };
}

/** What is left of a prompt Ollama cut: `num_keep` (4, 5 with a start token) and the newer half of the rest. */
const isHalfWindow = (tokens, limit) => [4, 5].some((keep) => Math.abs(tokens - (limit - Math.floor((limit - keep) / 2))) <= 1);

/** Of the estimate, less than this was read: the estimate alone is not that wrong. */
const READ_SHARE = 0.45;

/** Whether `tokens`, Ollama's own count of the prompt, is worth a second look. */
const looksShort = (tokens, { text }) => text >= 1024 && tokens < text * READ_SHARE;

/**
 * Whether Ollama's own count says that the prompt was cut. `limit` is the context the model ran
 * with, null when it is not known. Known: the text does not fit in it and less than half of it
 * was read, or, for a request near the limit, exactly the half window that a cut leaves was. Not
 * known: fewer tokens than the text can have in any tokenizer.
 */
export function looksCut(tokens, size, limit = null) {
  if (!Number.isFinite(tokens) || tokens <= 0) return false;
  if (!limit) return size.atLeast >= 1024 && tokens < size.atLeast;
  if (size.text > limit && looksShort(tokens, size)) return true;
  return size.needs >= limit * 0.8 && isHalfWindow(tokens, limit);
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

const NOT_THERE = new Set(['ENOENT', 'EACCES', 'ENOTDIR']);
/** After the command has ended, how long a process it left behind may hold its output. */
const OUTPUT_GRACE_MS = 200;

/** Run the owner's check: `{ code, why }`, `code` null when the command is not there to run, 3 when it gave no answer. */
function runCheck(argv, model, timeoutMs) {
  return new Promise((resolve) => {
    let out = '';
    let late = false;
    let timer = null;
    let grace = null;
    let child = null;
    const end = (result) => {
      clearTimeout(timer);
      clearTimeout(grace);
      child?.stdout?.destroy();
      resolve(result);
    };
    // No process to be had (EMFILE, EAGAIN) is not a command that is missing: it could not be measured.
    const failed = (e) => end({ code: NOT_THERE.has(e.code) ? null : 3, why: e.code || e.message });
    try {
      // A group of its own, so that at the time limit what the command started ends with it.
      child = spawn(argv[0], [...argv.slice(1), model], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
    } catch (e) {
      return failed(e);
    }
    child.on('error', failed);
    const done = (code) => end({ code: late || code === null ? 3 : code, why: late ? `no answer in ${timeoutMs / 1000} s` : out });
    child.on('exit', (code) => {
      grace = setTimeout(done, OUTPUT_GRACE_MS, code);
    });
    child.on('close', done);
    child.stdout?.on('data', (d) => {
      if (out.length < 2000) out += d;
    });
    child.stdout?.on('error', () => {});
    timer = setTimeout(() => {
      late = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);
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
    return known && known.until > this.now() ? known.limit : this._readLimit(model);
  }

  _readLimit(model) {
    const entry = { until: this.now() + UNKNOWN_FOR_MS, limit: null };
    entry.limit = this._ask('/api/show', { model }).then(contextOf).catch(() => null).then((limit) => {
      if (limit) entry.until = this.now() + KNOWN_FOR_MS;
      return limit;
    });
    remember(this.contexts, model, entry);
    return entry.limit;
  }

  /** Refuse a request that cannot be answered whole; else what `cut` needs to read its answer. `waitMs`: the most the check may hold it. */
  async admit(model, body, { signal = null, waitMs = null } = {}) {
    if (typeof model !== 'string' || !model || model.length > MODEL_ID_MAX) return null;
    const size = requestSize(body);
    const out = Math.max(1, Number(body.max_completion_tokens ?? body.max_tokens) || 0);
    const over = (tokens) => tokens && size.needs + out > tokens;
    const kept = this.contexts.has(model);
    let limit = await this.limitOf(model);
    // The model may have been made again with a longer context since it was read.
    if (kept && over(limit)) limit = await this._readLimit(model);
    if (over(limit)) {
      const asked = out > 1 ? ` and up to ${out} for the answer` : '';
      throw this._refusal(`${this.id}/${model} has a context of ${limit} tokens, and this request needs about ${size.needs}${asked}: Ollama would cut the prompt without a word. Shorten it, ask for a shorter answer, or raise the model's num_ctx`, 400);
    }
    if (this.modelCheck) await this._mayLoad(model, limit, { signal, waitMs });
    return { size, limit };
  }

  /** The error an answer to a cut prompt becomes, or null: `usage` is what the answer said it used. */
  async cut(model, admitted, usage) {
    const tokens = promptTokensOf(usage);
    if (!admitted || !(tokens > 0)) return null;
    const { size, limit } = admitted;
    let short = Boolean(limit) && looksCut(tokens, size, limit);
    // Just answered, so the model is still loaded, and its context there is the one the prompt met.
    if (!short && looksShort(tokens, size)) short = looksCut(tokens, size, await this._loadedContext(model));
    if (!short) return null;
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

  /** The context `model` is loaded with: 0 when it is not loaded, null when Ollama does not say. */
  async _loadedContext(model) {
    const body = await this._ask('/api/ps').catch(() => null);
    if (!Array.isArray(body?.models)) return null;
    const mine = body.models.filter((m) => fullName(m?.name || m?.model || '') === fullName(model));
    if (!mine.length) return 0;
    return Math.max(...mine.map((m) => Number(m.context_length) || 0)) || null;
  }

  async _mayLoad(model, limit, { signal, waitMs }) {
    // The id is the client's, and an argument of the owner's command: only what Ollama itself takes as a name.
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(model)) return;
    const loaded = await this._loadedContext(model);
    // Loaded with a shorter context than the definition's, Ollama loads it again.
    if (loaded && !(limit && loaded < limit)) return;
    if ((this.yes.get(model) || 0) > this.now()) return;
    let check = this.checking.get(model);
    if (!check) {
      check = this._check(model).finally(() => this.checking.delete(model));
      this.checking.set(model, check);
    }
    let timer = null;
    let leave = null;
    const others = [];
    if (waitMs > 0) others.push(new Promise((done) => (timer = setTimeout(done, waitMs, { ok: false, why: `its check did not end in ${waitMs / 1000} s` }))));
    if (signal) {
      others.push(new Promise((_, reject) => {
        leave = () => reject(signal.reason);
        if (signal.aborted) leave();
        else signal.addEventListener('abort', leave, { once: true });
      }));
    }
    try {
      const { ok, why } = await Promise.race([check, ...others]);
      if (!ok) throw this._refusal(`${this.id}/${model} is not loaded, and this machine cannot load it now: ${why}`, 503);
    } finally {
      clearTimeout(timer);
      if (leave) signal.removeEventListener('abort', leave);
    }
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
