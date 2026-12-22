import fs from 'node:fs';
import http from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { LlmError, truncate } from './util.js';
import {
  chatId,
  openaiMessages,
  openaiResult,
  anthropicMessages,
  responsesMessages,
  responsesResult,
  errorBody,
  cutReason,
} from './protocols.js';
import { AnthropicStream, KEEPALIVE_MS, OpenaiChatStream, ResponsesStream, anthropicMessage, faceCall, openaiCompletion, responsesBody } from './tools/faces.js';
import { MAX_TOOLS_HARD, anthropicToolMessages, anthropicToolSpec, openaiLegacy, openaiToolCount, openaiToolMessages, openaiToolSpec, responsesStateRefusal, responsesToolCount, responsesToolMessages, responsesToolSpec } from './tools/model.js';
import { addUsage } from './tools/emulate.js';
import { loginPage, statusPage } from './status-page.js';
import { createUiHandler } from './ui/shell.js';
import { redactSecrets, registerSecrets } from './redact.js';
import { pickChatRelayFields, upstreamError, upstreamIdFromHeaders } from './http-adapter.js';
import { toolPath } from './tools/router.js';
import { isLocalOnlyAlias } from './config.js';
import { dataPolicyAllows, dataPolicyRefusal, readDataPolicy } from './data-policy.js';
import { failureOf, legMetaOf, scopeError } from './gateway.js';
import { handleDecision, handleDecisionModels } from './decision-route.js';
import { authEnabled, describeScope, hashKey, isKeyExpired, parseKeys, scopeAllowsMcp, scopeWarnings, targetDecision } from './keys.js';
import { createMcpHttpHandler, mcpHttpEnabled } from './mcp-http.js';
import { batchEnabled, pendingKeyBatchUsd } from './batch.js';
import { createBatchHandler, isBatchRoute } from './batch-http.js';
import { DailyQuota, MinuteLimiter, overCapMessage, overMinuteMessage, overTokensMessage, rowTokens } from './quota.js';
import { isAccountRefusal, noteSourceTokens } from './catalogue.js';
import { requestEffort } from './effort.js';
import { creditGuardLines, creditGuardRows, recentSkips, skipLines } from './failover-report.js';
import { TAIL_RING_MAX, RECENT_STATUSES, UsageLog, computeCost, credentialAccount, entryFilter, fmtUsd, parseFilterNumber, parseSpendCaps, parseSpendWindow, parseTag, utcMonth } from './usage.js';
import { rowCounts, usageOf } from './leg-usage.js';
import { formatPrometheus, PROMETHEUS_CONTENT_TYPE } from './metrics.js';
import { cachePlanScope } from './prompt-cache.js';
import { applySecretGuard, findSecrets, guardConfig } from './secret-guard.js';
import { applyPiiGuard, hasPii, scanInjection } from './pii-guard.js';
import { ResponseCache, keyFor, resolveCacheConfig, shapeFor } from './response-cache.js';
import { MAX_INPUT_BYTES, buildVector, cosine, lastUserText } from './semantic-vector.js';
import { extractResponseFormatSpec, resolveStructuredConfig } from './structured-output.js';
import { noteRateLimits, readRateLimits } from './ratelimits.js';
import { quotaReport } from './quota-view.js';
import { attachWsRelay } from './ws-relay.js';
import { refusalText } from './retry-text.js';

export function isLoopbackHost(host) {
  if (!host) return true;
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1';
}

export function hasTunnelConfigured(cfg) {
  const t = cfg?.tunnel;
  if (!t || typeof t !== 'object') return false;
  return Boolean(t.name || t.hostname || t.configFile);
}

const MAX_BODY = 32 * 1024 * 1024;
const STREAM_HOLD_MS = 10_000;
// Past this many seconds a quota refusal ends the call rather than backing off.
// `limits.fastRefusalSeconds` overrides it; per-minute limits always keep their retry-after.
const FAST_REFUSAL_SECONDS = 300;
// The answer to a refusal whose wait is longer than that. Not 429 or 408/409/5xx (the ai-sdk's
// APICallError.isRetryable, the Anthropic and OpenAI SDKs retry those), and not 401/403 (the
// landing kit reads those as a bad key and holds it): 402, which no client retries. opencode
// 1.19.5 (session/retry.ts) also retries a non-retryable status whose text says "rate limit",
// "try again", "too many requests" or carries 429/500/502/503/504/524: the type and text avoid those.
const LONG_REFUSAL_STATUS = 402;
const LONG_REFUSAL_TYPE = 'quota_exceeded_error';

/** `00:00 local` for a reset within a day of `t`, else `2027-01-01 03:00 local`. */
function localResetText(resetMs, t) {
  const d = new Date(resetMs);
  if (!Number.isFinite(d.getTime())) return 'the next window';
  const p = (n) => String(n).padStart(2, '0');
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return resetMs - t <= 24 * 3600_000 ? `${hm} local` : `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm} local`;
}

function usdLimitHeader(amount, unit = 'USD/month') {
  return `${fmtUsd(amount).slice(1)} ${unit}`;
}

function spendRefusalMessage(spend) {
  const who = `${spend.kind} "${refusalText(spend.target, 'this source')}"`;
  if (!spend.window) return `spend cap reached for ${who} (resets ${refusalText(spend.resetAt, 'next month')})`;
  switch (spend.windowStatus) {
    case 'not open':
      return `spend cap window for ${who} opens on ${refusalText(spend.window.since, 'its start date')}`;
    case 'closed':
      return `spend cap window for ${who} is closed`;
    default:
      return `spend cap reached for ${who}; only a config change lifts it`;
  }
}

/** A provider's refusal of the account (402): the source's name is left out when a client would retry on it. */
function closedAccountRefusal(e) {
  if (!e.provider || refusalText(e.provider, null)) return e;
  const message = e.message.startsWith(e.provider) ? `this source${e.message.slice(e.provider.length)}` : e.message;
  return Object.assign(new LlmError(message), e, { provider: null });
}

// Keep the original 429 for alias failover; change only the answer sent to the client.
export function finalRefusal(e, { fastRefusalSeconds = FAST_REFUSAL_SECONDS, now = Date.now(), scope = null, includeDailyWait = true } = {}) {
  if (!(e instanceof LlmError)) return e;
  // A local-only route whose last leg was refused for a short while (its cooldown, its minute) says
  // how long; a long refusal's cause comes back without a wait, so this answer names none either.
  if (e.code === 'local_only_no_leg' && e.retryAfter == null) {
    const cause = finalRefusal(e.cause, { fastRefusalSeconds, now, scope, includeDailyWait });
    if (cause?.retryAfter && !cause.noRetryAfter) e.retryAfter = cause.retryAfter;
    return e;
  }
  if (e.status === LONG_REFUSAL_STATUS && (e.accountClosed || e.accountRefusal)) return closedAccountRefusal(e);
  if (e.status !== 429) return e;
  const spend = e.spendCap;
  if (!(e.dailyCap || e.localLimit || e.budgetResetAt || spend) || e.localLimit?.perMinute || spend?.error) return e;
  const permanent = spend?.window && spend.windowStatus !== 'not open';
  const wait = Number(e.retryAfter);
  if (!permanent && (!Number.isFinite(wait) || wait <= fastRefusalSeconds)) return e;
  let message;
  if (e.localLimit) {
    const source = refusalText(e.localLimit.adapterId, 'this source');
    const why = refusalText(e.localLimit.why, 'its daily limit');
    const reset = refusalText(localResetText(now + wait * 1000, now), 'the next window');
    message = `${source}: local limit reached (${why}); resets at ${reset}`;
  } else if (spend) {
    message = spendRefusalMessage(spend);
  } else if (e.budgetResetAt) {
    message = `this key's monthly budget is spent (resets ${refusalText(e.budgetResetAt, 'next month')})`;
  } else {
    let daily = e.message.replace(/ \(retry-after: \d+ s\)$/, '');
    if (!includeDailyWait) daily = daily.replace(/, in \d+ (?:h(?: \d+ min)?|min)$/, '');
    message = refusalText(daily, "this key's daily cap is used up for today; it resets at local midnight");
  }
  const provider = refusalText(e.provider, null);
  const out = new LlmError(message, { status: LONG_REFUSAL_STATUS, type: LONG_REFUSAL_TYPE, provider });
  for (const [k, v] of Object.entries(e)) {
    if (!['name', 'status', 'type', 'provider', 'retriable', 'retryAfter', 'code'].includes(k)) out[k] = v;
  }
  if (spend && !scope) out.limitHeader = usdLimitHeader(spend.cap, spend.window ? 'USD/window' : 'USD/month');
  return out;
}
const UHP_DEFAULT_VERSION = '2026-10-19';
const UHP_VERSIONS = ['2026-10-19', '2026-09-28', '2026-09-12', '2026-08-11'];
/**
 * The routes that ask a model something, plus `/v1/keysmith/usage`: a request to one of them is
 * what a key's daily cap counts (quota.js). Listing models or routes, the status page, and
 * `GET /v1/keysmith/metrics` are not — a scrape must not spend `perDay`.
 */
const METERED = new Set(['/v1/chat/completions', '/v1/messages', '/v1/messages/count_tokens', '/v1/responses', '/v1/embeddings', '/v1/systemone', '/v1/decisions']);

export const LEGACY_MAX_CONCURRENT_WARNING =
  'limits.maxConcurrent is 4 (the legacy value written by older keysmith init and examples/config.json): treating it as 32; set any other integer in config.json (e.g. 5 or 32) to enforce an explicit limit';

export function createServer(gateway, cfg, { usage, log: write = () => {}, logRoutingReload = write, now: customNow = null, tunnelActive = false } = {}) {
  if (!authEnabled(cfg)) {
    if (tunnelActive || hasTunnelConfigured(cfg)) {
      throw new Error('refusing to start with auth.enabled=false while a tunnel is configured');
    }
    if (cfg?.host && !isLoopbackHost(cfg.host)) {
      throw new Error(`refusing to start with auth.enabled=false on non-loopback host "${cfg.host}"`);
    }
  }
  if (batchEnabled(cfg)) usage ??= gateway.usage || new UsageLog();
  const now = customNow || (usage?.now ? () => {
    const v = usage.now();
    return v instanceof Date ? v.getTime() : Number(v);
  } : () => Date.now());
  // Every line this server logs can quote an upstream error; it leaves here redacted.
  const log = (m) => write(redactSecrets(m));
  if (Number(cfg?.limits?.maxConcurrent) === 4) {
    log(LEGACY_MAX_CONCURRENT_WARNING);
  }
  // Each key, with what it may reach (keys.js): a bare key is unscoped, as it always was.
  // `authOn` is the list being there, not any entry in it parsing: a list of broken entries
  // opens nothing — it never turns into a keyless gateway.
  let authOn = authEnabled(cfg);
  let { entries: keys, issues: keyIssues } = authOn ? parseKeys(cfg.auth?.keys) : { entries: [], issues: [] };
  for (const issue of keyIssues) log(`auth.keys: ${issue}`);
  // A hand-edited pattern that names nothing (`deny: ["Claude-API"]`) keeps nothing out: said at
  // start and on the status page, never refused — it may name an adapter that is added later.
  let keyWarnings = authOn ? scopeWarnings(cfg, keys) : [];
  for (const w of keyWarnings) log(`auth.keys: ${w.message}`);
  // The usage log redacts these from every line it writes; register them even when the
  // config did not come through loadConfig (an embedded server, a test).
  registerSecrets(cfg.auth?.keys);

  const cfgFile = typeof cfg?._path === 'string' && cfg._path ? cfg._path : null;
  let lastMtimeMs = 0;
  let lastSize = 0;
  let lastIno = 0;
  let lastFailedMtimeMs = 0;
  let lastFailedSize = 0;
  let lastFailedIno = 0;
  if (cfgFile) {
    try {
      const st = fs.statSync(cfgFile);
      lastMtimeMs = st.mtimeMs;
      lastSize = st.size;
      lastIno = st.ino;
    } catch {}
  }

  function reloadStructuredOutput(disk) {
    if (!disk || typeof disk !== 'object' || Array.isArray(disk)) return;
    const next = resolveStructuredConfig(disk.structuredOutput);
    if (next.error) {
      log(`structuredOutput reload refused, keeping the previous value: ${next.error}`);
      return;
    }
    if (next.mode === structuredResolved.mode) return;
    structuredResolved = next;
    log(`structuredOutput reloaded: ${next.mode}`);
  }

  /**
   * Re-read `limits.spend` from `disk`, validate every entry (and any windowed cap's
   * `since`/`until`), and replace `cfg.limits.spend` in place when valid. Invalid values keep
   * the previous caps and log why.
   */
  function reloadSpendLimits(disk) {
    if (!disk || typeof disk !== 'object' || Array.isArray(disk)) return;
    if (disk.limits !== undefined && disk.limits !== null && (typeof disk.limits !== 'object' || Array.isArray(disk.limits))) {
      log('limits.spend reload refused, keeping the previous value: limits must be an object');
      return;
    }
    const rawSpend = disk.limits?.spend;
    if (rawSpend !== undefined && rawSpend !== null && (typeof rawSpend !== 'object' || Array.isArray(rawSpend))) {
      log('limits.spend reload refused, keeping the previous value: limits.spend must be an object');
      return;
    }
    const nextSpend = rawSpend ?? {};
    const bad = validateSpendConfig(nextSpend);
    if (bad) {
      log(`limits.spend reload refused${bad.target ? ` for "${bad.target}"` : ''}, keeping the previous value: ${bad.reason}`);
      return;
    }
    const nextCaps = parseSpendCaps(nextSpend, cfg?.adapters);
    const badWindowCap = nextCaps.find((c) => c.window?.invalid);
    if (badWindowCap) {
      log(`limits.spend reload refused for "${badWindowCap.target}", keeping the previous value: ${badWindowCap.window.invalid}`);
      return;
    }
    const prevCaps = parseSpendCaps(cfg?.limits?.spend, cfg?.adapters);
    const groupCaps = (caps) => {
      const m = new Map();
      for (const c of caps) {
        const key = `${c.kind}:${c.target}`;
        if (!m.has(key)) m.set(key, []);
        m.get(key).push(c);
      }
      return m;
    };
    const capSig = (list) =>
      list
        .map((c) => `${c.cap}|${c.window?.since ?? ''}|${c.window?.until ?? ''}|${c.window?.invalid ?? ''}`)
        .join(';');
    const prevMap = groupCaps(prevCaps);
    const nextMap = groupCaps(nextCaps);
    const allKeys = new Set([...prevMap.keys(), ...nextMap.keys()]);
    const changes = [];
    for (const key of allKeys) {
      const prev = prevMap.get(key);
      const next = nextMap.get(key);
      if (prev && next && capSig(prev) === capSig(next)) continue;
      gateway?._spendCapSaid?.delete?.(key);
      if (!next) {
        changes.push(`${prev[0].target}=off`);
      } else {
        changes.push(
          next
            .map((c) => (c.window ? `${c.target}=$${c.cap} (${c.window.since}..${c.window.until})` : `${c.target}=$${c.cap}`))
            .join(', '),
        );
      }
    }
    if (!changes.length) return;
    if (!cfg.limits || typeof cfg.limits !== 'object' || Array.isArray(cfg.limits)) cfg.limits = {};
    cfg.limits.spend = nextSpend;
    if (gateway?.cfg && gateway.cfg !== cfg) {
      if (!gateway.cfg.limits || typeof gateway.cfg.limits !== 'object' || Array.isArray(gateway.cfg.limits)) gateway.cfg.limits = {};
      gateway.cfg.limits.spend = nextSpend;
    }
    log(`limits.spend reloaded: ${changes.join(', ')}`);
  }

  function reloadKeys(force = false) {
    let st = null;
    try {
      if (cfgFile) {
        st = fs.statSync(cfgFile);
        if (!force && st.mtimeMs === lastMtimeMs && st.size === lastSize && st.ino === lastIno) {
          return false;
        }
        const disk = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
        // Valid JSON that is no config (`null`, `[]`, a string): kept out like invalid JSON, and said.
        if (!disk || typeof disk !== 'object' || Array.isArray(disk)) throw new Error('the config is not a JSON object; the previous one stays in use');
        lastMtimeMs = st.mtimeMs;
        lastSize = st.size;
        lastIno = st.ino;
        lastFailedMtimeMs = 0;
        lastFailedSize = 0;
        lastFailedIno = 0;
        reloadStructuredOutput(disk);
        if (gateway?.reloadRouting?.(disk, (m) => logRoutingReload(redactSecrets(m)))) {
          if (gateway.cfg !== cfg) {
            const { adapters, aliases, aliasPolicy, catalogue } = gateway.cfg;
            Object.assign(cfg, { adapters, aliases, aliasPolicy, catalogue });
          }
          responseCache?.clear();
        }
        reloadSpendLimits(disk);
        if (disk && typeof disk === 'object' && !Array.isArray(disk)) {
          const nextAuth = disk.auth && typeof disk.auth === 'object' && !Array.isArray(disk.auth)
            ? { ...disk.auth, enabled: disk.auth.enabled === false ? false : true }
            : { enabled: true, keys: [] };
          const unsafeOff =
            nextAuth.enabled === false &&
            (tunnelActive ||
              hasTunnelConfigured(disk) ||
              hasTunnelConfigured(cfg) ||
              (disk.host && !isLoopbackHost(disk.host)) ||
              (cfg?.host && !isLoopbackHost(cfg.host)));
          if (unsafeOff) {
            log('! auth.keys reload refused: auth.enabled cannot be false when a tunnel is configured or host is not loopback; keeping previous keys');
            return false;
          }
          cfg.auth = nextAuth;
        }
      } else if (!force) {
        return false;
      }
      registerSecrets(cfg.auth?.keys);
      authOn = authEnabled(cfg);
      const parsed = authOn ? parseKeys(cfg.auth?.keys) : { entries: [], issues: [] };
      keys = parsed.entries;
      keyIssues = parsed.issues;
      keyWarnings = authOn ? scopeWarnings(cfg, keys) : [];
      return true;
    } catch (e) {
      const sameFailedStamp =
        st &&
        st.mtimeMs === lastFailedMtimeMs &&
        st.size === lastFailedSize &&
        st.ino === lastFailedIno;
      if (!sameFailedStamp) {
        if (st) {
          lastFailedMtimeMs = st.mtimeMs;
          lastFailedSize = st.size;
          lastFailedIno = st.ino;
        }
        log(`auth.keys reload failed: ${e.message || e}`);
      }
      return false;
    }
  }

  if (usage) {
    if (!gateway.usage) gateway.usage = usage;
    if (!usage.pricing && cfg?.pricing) usage.pricing = cfg.pricing;
    if (!usage.log) usage.log = log;
    if (customNow) usage.now = customNow;
  }
  const sourceDailyQuota = gateway.catalogue?.reportDailyQuota?.(usage ?? gateway.usage, log);
  // Today's requests per key, rebuilt from today's usage rows: a restart does not hand a capped
  // key a fresh day (quota.js).
  const quota = new DailyQuota({ now });
  const minute = new MinuteLimiter({ now });
  const refusalGate = new Map(); // `${fp}:${reason}` -> last logged refusal timestamp (ms)
  if (authOn) {
    quota.seed(usage);
    // A restart inside a day already near the cap still says so once.
    for (const k of keys) {
      if (k.perDay != null) logCapWarnings(k, 'requests', quota.today(k.fp).requests, k.perDay);
      if (k.tokensPerDay != null) logCapWarnings(k, 'tokens', quota.tokensToday(k.fp).tokens, k.tokensPerDay);
    }
  }
  if (authOn && usage && keys.some((k) => k.usdPerMonth != null)) usage.seedSpend?.({ log });
  // Exact and optional semantic response cache (src/response-cache.js). Off unless cache.enabled is true.
  // A bad value is logged and the cache stays off — same answer doctor prints.
  const cacheResolved = resolveCacheConfig(cfg?.cache);
  if (cacheResolved.error) log(`cache: ${cacheResolved.error}`);
  else if (cacheResolved.warning) log(`cache: ${cacheResolved.warning}`);
  const semanticCache = cacheResolved.enabled && cacheResolved.semantic.enabled ? cacheResolved.semantic : null;
  const responseCache = cacheResolved.enabled
    ? new ResponseCache({ maxEntries: cacheResolved.maxEntries, ttlMs: cacheResolved.ttlSeconds * 1000, now, semantic: !!semanticCache })
    : null;
  let structuredResolved = resolveStructuredConfig(cfg?.structuredOutput);
  if (structuredResolved.error) log(`structuredOutput: ${structuredResolved.error}`);
  const startedAt = Date.now();
  const pages = pageSessions(now);
  // The management panel under /ui (src/ui/): loopback only, admin keys only.
  const handleUi = createUiHandler({
    gateway, cfg, usage, now, startedAt, responseCache,
    authOn: () => authOn,
    keys: () => keys,
    matchKey,
    isExpired: isKeyExpired,
    configFile: () => cfgFile,
    reloadKeys: () => reloadKeys(true),
    quotaToday: (fp) => quota.today(fp),
  });
  const handleMcp = createMcpHttpHandler({ configFile: cfgFile, cfg });
  const responseStore = createResponseStore({ now });
  const idempotencyStore = createIdempotencyStore({ now });
  let inFlight = 0;
  const inFlightByKey = new Map(); // fp -> active metered POST count (never cleared on key reload)
  // How long a streamed answer's headers wait for its first event (see `held`).
  const holdMs = Number.isFinite(cfg.limits?.streamHoldMs) && cfg.limits.streamHoldMs >= 0 ? cfg.limits.streamHoldMs : STREAM_HOLD_MS;
  // How long an open stream may go without a byte before it gets a keepalive (faces.js); 0: never.
  const keepaliveMs = Number.isFinite(cfg.limits?.streamKeepaliveMs) && cfg.limits.streamKeepaliveMs >= 0 ? cfg.limits.streamKeepaliveMs : KEEPALIVE_MS;
  const fastRefusalSeconds = Number.isFinite(cfg?.limits?.fastRefusalSeconds) && cfg.limits.fastRefusalSeconds >= 0 ? cfg.limits.fastRefusalSeconds : FAST_REFUSAL_SECONDS;
  const finalizeRefusal = (err, scope, includeDailyWait) => finalRefusal(err, { fastRefusalSeconds, now: now(), scope, includeDailyWait });
  const guardCfg = guardConfig(cfg);
  for (const e of guardCfg.errors) log(`guard.${e.key}: ${e.message}`);
  // One object for the four handlers: secrets, then pii, then injection (guardRequestBody).
  const secretGuardMode = { secrets: guardCfg.secrets, pii: guardCfg.pii, injection: guardCfg.injection };
  const handleBatch = createBatchHandler({ cfg, gateway, usage, now, readJson, json, send, guard: (body) => guardRequestBody(body, { guard: secretGuardMode }) });

  // Whatever one request does, it never takes the process down: launchd would restart it
  // every 10 s for as long as somebody keeps sending the request, and Node's own crash
  // report prints the error's fields — a bad URL's among them — unredacted.
  const server = http.createServer((req, res) => {
    cachePlanScope.run({}, () => handle(req, res)).catch((e) => {
      log(`request crashed: ${e?.stack || e}`);
      let crashFace = null;
      try {
        const crashRoute = new URL(req.url, 'http://internal').pathname.replace(/\/+$/, '') || '/';
        crashFace = faceFromRoute(crashRoute);
      } catch {}
      try {
        if (!res.headersSent) json(res, 500, errorBody('internal error', 'internal_error', 500, null, crashFace));
        else res.end();
      } catch {}
    });
  });
  const makeStamped = (who, req, res, route, releaseHeldSpend = null) => ({
    record: (entry) => {
      try {
        const row = usage || gateway?.catalogue ? stamp({ ts: new Date(now()).toISOString(), ...entry }, { who, req, res, route, gateway, cfg }) : null;
        // The one funnel every route's usage row goes through: what it spent counts toward its
        // key's token cap, and toward its source's catalogue token limit (a relay and a
        // translated request alike), from the same tokens its row reports or estimates.
        // Count toward the source BEFORE the row hits the log: a day-boundary re-seed reads the
        // log, so a request admitted before midnight and answered after it must not be counted
        // in both the seed and the answer. The source count does not depend on the log being on.
        const counted = row && withTotals(row);
        if (row) noteSourceTokens(gateway?.catalogue, counted);
        if (usage && row) {
          try {
            usage.record(row);
          } finally {
            // The tokens were spent whether or not the row could be written: a log that fails must
            // not leave the key's daily cap standing still.
            if (row.status !== 'limited') {
              const r = rowTokens(counted);
              if (who?.fp) {
                quota.addTokens(who.fp, r.tokens, r.estimated);
                if (who.tokensPerDay != null) logCapWarnings(who, 'tokens', quota.tokensToday(who.fp).tokens, who.tokensPerDay);
              }
            }
          }
        }
      } catch (e) {
        // The answer, or the refusal still to be sent, never depends on its usage row.
        log(`usage row not written: ${truncate(e?.message || String(e), 200)}`);
      } finally {
        if (releaseHeldSpend) releaseHeldSpend();
      }
    },
  });

  const wsRelay = attachWsRelay(server, {
    gateway,
    cfg,
    usage,
    log,
    now,
    reloadKeys,
    getAuth: () => ({ authOn, keys }),
    identify,
    isDirectLoopback,
    meter,
    finalizeRefusal,
    makeStamped,
    record,
  });

  const onHup = () => reloadKeys(true);
  server.on('listening', () => process.on('SIGHUP', onHup));
  server.on('close', () => process.off('SIGHUP', onHup));
  const origClose = server.close.bind(server);
  server.close = (callback) => {
    process.off('SIGHUP', onHup);
    wsRelay.closeAll();
    return origClose(typeof callback === 'function' && sourceDailyQuota
      ? (err) => Promise.resolve(sourceDailyQuota.flush()).then(() => callback(err))
      : callback);
  };
  server.reloadKeys = () => reloadKeys(true);

  async function handle(req, res) {
    reloadKeys(false);
    wrapBytesOut(res);
    req._bytesIn = 0;
    let url;
    try {
      url = new URL(req.url, 'http://internal');
    } catch {
      // `GET //a:99999/` or `GET http://a:99999/?api_key=…`: a target that does not parse.
      // Nothing is checked yet, so nothing is said — and the target is never echoed.
      return json(res, 400, errorBody('malformed request target', 'invalid_request_error', 400));
    }
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const faceName = faceFromRoute(route);
    const batchRoute = isBatchRoute(route);
    if (batchRoute && !batchEnabled(cfg)) return json(res, 404, errorBody('not found', 'not_found_error', 404));

    res.setHeader('access-control-allow-headers', 'authorization,content-type,x-keysmith-session,x-keysmith-tag,x-api-key,anthropic-version,uhp-version,idempotency-key,x-harness-id,traceparent,tracestate');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');

    // UHP-Version header negotiation (UHP 2026-10-19).
    const requestedUhpVersion = typeof req.headers['uhp-version'] === 'string' ? req.headers['uhp-version'].trim() : '';
    if (requestedUhpVersion && !UHP_VERSIONS.includes(requestedUhpVersion)) {
      res.setHeader('UHP-Version', UHP_DEFAULT_VERSION);
      return json(res, 400, errorBody(`Unsupported UHP-Version "${requestedUhpVersion}". Supported versions: ${UHP_VERSIONS.join(', ')}`, 'unsupported_protocol_version', 400, null, faceName));
    }
    const negotiatedUhpVersion = requestedUhpVersion || UHP_DEFAULT_VERSION;
    res.setHeader('UHP-Version', negotiatedUhpVersion);

    if (req.method === 'OPTIONS') return send(res, 204, {}, '');

    if (route === '/healthz') {
      if (req.headers['cf-connecting-ip']) {
        return send(res, 200, { 'content-type': 'application/json' }, JSON.stringify({ ok: true }));
      }
      return send(res, 200, { 'content-type': 'application/json' }, JSON.stringify({ ok: true, uptime_s: Math.round((Date.now() - startedAt) / 1000), adapters: gateway.publicAdapters.length, failed_to_load: Object.keys(gateway.loadErrors).length, alias_warnings: Object.keys(gateway.aliasIssues).length, in_flight: inFlight }));
    }
    // Unauthenticated UHP protocol discovery endpoint (UHP 2026-10-19).
    if ((route === '/v1/uhp' || route === '/uhp' || route === '/.well-known/uhp') && req.method === 'GET') {
      return json(res, 200, {
        object: 'uhp.info',
        uhp_version: negotiatedUhpVersion,
        supported_versions: UHP_VERSIONS,
        conformance_level: 'core+tools+state',
        server: {
          name: 'keysmith',
          implementation: 'keysmith-unified-core',
        },
        capabilities: {
          responses: true,
          streaming: true,
          stateful_continuation: true,
          response_retrieval: true,
          harnesses: true,
          client_tools: true,
          idempotency: true,
          w3c_trace_context: true,
        },
        endpoints: {
          uhp: '/v1/uhp',
          harnesses: '/v1/harnesses',
          models: '/v1/models',
          responses: '/v1/responses',
          chat_completions: '/v1/chat/completions',
          messages: '/v1/messages',
        },
      });
    }
    if (route === '/ui' || route.startsWith('/ui/')) return handleUi(req, res, route);
    // The status page lists every model and token count this gateway knows about, so it is
    // gated like the API — but never by `?api_key=`: a URL is kept by browser history and
    // sync, and behind a tunnel by the edge's request logs. A browser posts the key once
    // through the page's form and gets a cookie that opens this page alone, for an hour.
    // A scoped key sees the page its scope allows: its adapters, models, aliases and usage.
    if (route === '/' || route === '/status') {
      if (req.method === 'POST') return pageLogin(req, res, route);
      if (req.method === 'GET') {
        const byHeader = authOn ? headerEntry(req, keys) : null;
        const viewer = !authOn ? { entry: null } : byHeader ? { entry: byHeader } : pages.session(cookieFrom(req, PAGE_COOKIE), keys);
        if (!viewer) return send(res, 401, PAGE_HEADERS, loginPage({ action: route }));
        if (viewer.entry?.disabled) return send(res, 403, PAGE_HEADERS, loginPage({ action: route, failed: true }));
        if (isKeyExpired(viewer.entry?.expires, now())) return send(res, 401, PAGE_HEADERS, loginPage({ action: route, failed: true }));
        const scope = viewer.entry?.scope || null;
        const { models } = await safeList(gateway, scope, viewer.entry?.requireDataPolicy);
        const uFilter = usageFilterFor(gateway, viewer.entry);
        const nowMs = now();
        // keyflip's provider panel and every source's numbers: the machine's whole picture, for an
        // unscoped viewer only (src/quota-view.js). keyflipd down shows its reason, never fails the page.
        let quotaView = null;
        if (!scope && gateway.quotaHint) {
          try {
            quotaView = quotaReport({
              cfg,
              keyflip: await gateway.quotaHint.read(),
              stats: usage?.query?.({ by: ['adapter'], hours: 24, fromDays: true }) || null,
              hours: 24,
              rateLimits: readRateLimits(),
              credits: gateway.creditGuard?.snapshot?.() || [],
              now: nowMs,
            });
          } catch {
            quotaView = null;
          }
        }
        return send(res, 200, PAGE_HEADERS, statusPage({
          cfg: scope ? { ...cfg, adapters: visibleEntries(cfg.adapters, (id) => gateway.adapterVisible(id, scope)) } : cfg,
          models,
          usage,
          usageFilter: uFilter,
          spend: visibleSpend(usage, cfg, gateway, scope, viewer.entry, authOn ? keys : []),
          usageErrors: usage?.readErrors?.() || [],
          startedAt,
          loadErrors: visibleEntries(gateway.loadErrors, (id) => gateway.adapterVisible(id, scope)),
          closed: gateway.closedNow(scope),
          aliasIssues: gateway.aliasIssuesFor(scope),
          viewer: viewer.entry
            ? {
                fp: viewer.entry.fp,
                label: viewer.entry.label,
                scope: describeScope(scope),
                perDay: viewer.entry.perDay ?? null,
                tokensPerDay: viewer.entry.tokensPerDay ?? null,
                perMinute: viewer.entry.perMinute ?? null,
                parallel: viewer.entry.parallel ?? null,
                usdPerMonth: viewer.entry.usdPerMonth ?? null,
                ...(viewer.entry.usdPerMonth != null && usage?.keyMonthSpend ? { monthSpend: usage.keyMonthSpend(viewer.entry.fp) } : {}),
                expires: viewer.entry.expires ?? null,
                disabled: Boolean(viewer.entry.disabled),
                expired: isKeyExpired(viewer.entry.expires, nowMs),
                today: quota.today(viewer.entry.fp),
              }
            : null,
          keys: authOn && !scope
            ? keys.map((k) => ({
                fp: k.fp,
                label: k.label,
                scope: describeScope(k.scope),
                perDay: k.perDay ?? null,
                tokensPerDay: k.tokensPerDay ?? null,
                perMinute: k.perMinute ?? null,
                parallel: k.parallel ?? null,
                usdPerMonth: k.usdPerMonth ?? null,
                ...(k.usdPerMonth != null && usage?.keyMonthSpend ? { monthSpend: usage.keyMonthSpend(k.fp) } : {}),
                expires: k.expires ?? null,
                disabled: Boolean(k.disabled),
                expired: isKeyExpired(k.expires, nowMs),
                today: quota.today(k.fp),
                warnings: keyWarnings.filter((w) => w.fp === k.fp).map((w) => `${w.field} ${w.problem}`),
              }))
            : null,
          keyIssues: scope ? [] : keyIssues,
          failover: scope ? null : failoverOverview(gateway, usage),
          legLatency: scope ? null : gateway.legLatencySnapshot?.(),
          responseCache: responseCache ? responseCache.stats() : null,
          quota: quotaView,
        }));
      }
    }

    // Remote MCP (src/mcp-http.js): off means the route does not exist; on means a client key
    // that names `mcp` in its scope, never the query-string key, never an auth-off gateway.
    if (route === '/mcp') {
      if (!mcpHttpEnabled(cfg)) return json(res, 404, errorBody('not found', 'not_found_error', 404, null, faceName));
      const mcpWho = authOn ? identify(req, keys, new URL('/mcp', 'http://internal'), authOn, null) : null;
      if (mcpWho === null || mcpWho.disabled || isKeyExpired(mcpWho.expires, now())) {
        return json(res, 401, errorBody('missing or invalid API key — send `Authorization: Bearer <key>`', 'authentication_error', 401, null, faceName));
      }
      if (!scopeAllowsMcp(mcpWho.scope)) {
        return json(res, 403, errorBody('this key may not use MCP (its scope must allow "mcp")', 'permission_error', 403, null, faceName));
      }
      return handleMcp(req, res, mcpWho);
    }

    const who = batchRoute && !authOn ? null : identify(req, keys, url, authOn, batchRoute ? null : cfg);
    if (who === null) {
      return json(res, 401, errorBody('missing or invalid API key — send `Authorization: Bearer <key>`', 'authentication_error', 401, null, faceName));
    }
    const { caller, scope } = who;
    const heldSpend = [];
    const holdSpend = (fn) => {
      if (typeof fn === 'function') heldSpend.push(fn);
    };
    const releaseHeldSpend = () => {
      for (const fn of heldSpend.splice(0)) {
        try { fn(); } catch {}
      }
    };
    // Every usage row this request writes says which key it came with and what its scope did.
    const stamped = makeStamped(who, req, res, route, releaseHeldSpend);

    let meteredRequest = false;
    let countedInFlight = false;
    let countedKeyFp = null;
    const isMeteredPost = req.method === 'POST' && METERED.has(route);
    try {
      if (batchRoute) {
        ensureKeyUsable(who);
        return await handleBatch(req, res, route, who);
      }
      if (isMeteredPost) {
        const rawMax = cfg?.limits?.maxConcurrent;
        const numMax = rawMax === undefined ? 32 : Number(rawMax);
        const maxConcurrent = numMax === 4 ? 32 : numMax;
        if (Number.isFinite(maxConcurrent) && maxConcurrent > 0 && inFlight >= maxConcurrent) {
          const err = new LlmError(`too many concurrent requests (maxConcurrent=${maxConcurrent})`, {
            status: 429,
            type: 'rate_limit_error',
          });
          err.retryAfter = 1;
          throw err;
        }
        inFlight++;
        if (typeof gateway.inFlight === 'number') gateway.inFlight++;
        countedInFlight = true;
      }
      // A request that asks a model (or queries /v1/keysmith/usage) counts against its key's daily
      // cap before anything is read: one per client request, whatever alias, failover or retry happens under it.
      // GET /v1/keysmith/metrics reads the same window and is intentionally not in this set.
      if (isMeteredPost || (req.method === 'GET' && route === '/v1/keysmith/usage')) {
        meter(who, route, stamped, req, { meteredPost: isMeteredPost });
        meteredRequest = true;
        if (isMeteredPost && who.fp) {
          inFlightByKey.set(who.fp, (inFlightByKey.get(who.fp) || 0) + 1);
          countedKeyFp = who.fp;
        }
      } else {
        ensureKeyUsable(who);
      }
      if (route === '/v1/models' || route === '/models') {
        const { models, errors } = await gateway.listModels({ refresh: url.searchParams.has('refresh'), scope, dataPolicies: who.requireDataPolicy ? [who.requireDataPolicy] : null });
        return json(res, 200, { object: 'list', data: models, ...(errors.length ? { keysmith: { errors } } : {}) });
      }
      if ((route === '/v1/harnesses' || route === '/harnesses') && req.method === 'GET') {
        const harnesses = gateway.publicAdapters
          .filter((a) => a.kind !== 'decision' && gateway.adapterVisible(a.id, scope))
          .map((a) => describeHarness(a));
        return json(res, 200, { object: 'list', data: harnesses });
      }
      const harnessModelsMatch = route.match(/^\/(?:v1\/)?harnesses\/([^/]+)\/models$/);
      if (harnessModelsMatch && req.method === 'GET') {
        const hid = decodeURIComponent(harnessModelsMatch[1]);
        const adapter = gateway.adapters.get(hid);
        if (!adapter || adapter.disabled || gateway.closedError(adapter) || adapter.kind === 'decision' || !gateway.adapterVisible(hid, scope)) {
          throw new LlmError(`unknown harness "${hid}"`, { status: 404, type: 'not_found_error' });
        }
        const { models } = await gateway.listModels({ refresh: url.searchParams.has('refresh'), scope, dataPolicies: who.requireDataPolicy ? [who.requireDataPolicy] : null });
        const owned = models.filter((m) => m.owned_by === hid || m.id === hid || m.id.startsWith(`${hid}/`));
        return json(res, 200, { object: 'list', data: owned });
      }
      const harnessMatch = route.match(/^\/(?:v1\/)?harnesses\/([^/]+)$/);
      if (harnessMatch && req.method === 'GET') {
        const hid = decodeURIComponent(harnessMatch[1]);
        const adapter = gateway.adapters.get(hid);
        if (!adapter || adapter.disabled || gateway.closedError(adapter) || adapter.kind === 'decision' || !gateway.adapterVisible(hid, scope)) {
          throw new LlmError(`unknown harness "${hid}"`, { status: 404, type: 'not_found_error' });
        }
        return json(res, 200, describeHarness(adapter));
      }
      const responseGetMatch = route.match(/^\/(?:v1\/)?responses\/([^/]+)$/);
      if (responseGetMatch && req.method === 'GET') {
        const respId = decodeURIComponent(responseGetMatch[1]);
        const stored = responseStore.get(respId, caller);
        if (!stored) {
          throw new LlmError(`Response "${respId}" not found`, { status: 404, type: 'not_found_error' });
        }
        return json(res, 200, stored.response);
      }
      if (route === '/v1/keysmith/routes' && req.method === 'GET') {
        const vms = gateway.virtualModelsFor(scope);
        const vmIssues = gateway.virtualModelIssuesFor(scope);
        const closed = scope ? null : gateway.closedNow();
        return json(res, 200, {
          adapters: describeAdapters(gateway, scope).filter((a) => gateway.adapterVisible(a.id, scope)),
          failed_to_load: visibleEntries(gateway.loadErrors, (id) => gateway.adapterVisible(id, scope)),
          aliases: gateway.aliasesFor(scope),
          alias_warnings: gateway.aliasIssuesFor(scope),
          ...(Object.keys(vms).length ? { virtual_models: vms, virtualModels: vms } : {}),
          ...(Object.keys(vmIssues).length ? { virtual_model_warnings: vmIssues } : {}),
          limits: visibleLimits(cfg, gateway, scope),
          ...(closed ? { closed } : {}),
          ...visibleCreditGuards(gateway, scope),
        });
      }
      // The circuit breakers (src/circuit-breaker.js): names, states and times only, never an error
      // text. A scoped key is not the gateway's operator and may not read or reset them.
      if (route === '/v1/keysmith/breakers' && req.method === 'GET') {
        if (scope) throw new LlmError('the circuit breakers are for an unscoped key', { status: 403, type: 'permission_error' });
        return json(res, 200, { enabled: gateway.breakers.active, breakers: gateway.breakers.snapshot() });
      }
      if (route === '/v1/keysmith/breakers/reset' && req.method === 'POST') {
        if (scope) throw new LlmError('the circuit breakers are for an unscoped key', { status: 403, type: 'permission_error' });
        return json(res, 200, { reset: gateway.breakers.reset(url.searchParams.get('adapter') || null) });
      }
      if (route === '/v1/keysmith/leg-latency' && req.method === 'GET') {
        if (scope) throw new LlmError('leg latency is for an unscoped key', { status: 403, type: 'permission_error' });
        return json(res, 200, gateway.legLatencySnapshot(), null, { 'cache-control': 'no-store' });
      }
      if (route === '/v1/keysmith/usage' && req.method === 'GET') {
        const rawTail = url.searchParams.get('tail');
        let n = 0;
        if (rawTail !== null && rawTail !== '') {
          const parsedTail = Number(rawTail);
          if (!Number.isInteger(parsedTail) || parsedTail < 0 || parsedTail > TAIL_RING_MAX) {
            throw new LlmError(`tail must be an integer between 0 and ${TAIL_RING_MAX}`, { status: 400, type: 'invalid_request_error' });
          }
          n = parsedTail;
        }
        // A scoped key reads its own rows only (usageFilterFor): its summary counts its requests,
        // and its `keys` holds its own fingerprint and no other. Recent-row filters AND with that
        // predicate; they never replace it, and they do not narrow stats, spend or daily.
        const filter = usageFilterFor(gateway, who);
        const recent = recentSpecFromQuery(url.searchParams);
        if (recent && !n) {
          throw new LlmError('status, tag, key, model, min_cost and min_ms filter tail entries and need tail', { status: 400, type: 'invalid_request_error' });
        }
        let entriesFilter = filter;
        if (recent) {
          try {
            entriesFilter = entryFilter(recent, filter);
          } catch (err) {
            throw new LlmError(err.message, { status: 400, type: 'invalid_request_error' });
          }
        }
        const byParam = url.searchParams.getAll('by');
        const sinceParam = url.searchParams.get('since');
        const untilParam = url.searchParams.get('until');
        const hoursParam = url.searchParams.has('hours') ? Number(url.searchParams.get('hours')) : null;
        let stats = null;
        try {
          stats = usage?.query({
            by: byParam.length ? byParam : ['model'],
            since: sinceParam,
            until: untilParam,
            hours: hoursParam,
            filter,
            now: now(),
            fromDays: true,
          });
        } catch (err) {
          throw new LlmError(err.message, { status: 400, type: 'invalid_request_error' });
        }
        const spend = visibleSpend(usage, cfg, gateway, scope, who, authOn ? keys : []);
        const daily = authOn ? (usage?.dailySummary?.(keys, { who, quota, now: now() }) || []) : [];
        const entries = n ? usage.tail(n, entriesFilter) : null;
        return json(res, 200, {
          ...(stats || {}),
          summary: stats,
          ...(spend.length ? { spend } : {}),
          ...(daily.length ? { daily } : {}),
          ...(n ? {
            entries,
            ...(recent && Object.hasOwn(recent, 'minCostUsd') ? { entriesUnpriced: entriesFilter.unpriced } : {}),
          } : {}),
        });
      }
      // Prometheus text for the same scoped window as /v1/keysmith/usage. Not metered: see METERED.
      if (route === '/v1/keysmith/metrics' && req.method === 'GET') {
        let hours = 24;
        if (url.searchParams.has('hours')) {
          const raw = url.searchParams.get('hours');
          const parsed = Number(raw);
          if (raw === null || String(raw).trim() === '' || !Number.isFinite(parsed) || parsed <= 0) {
            throw new LlmError('hours must be a positive number', { status: 400, type: 'invalid_request_error' });
          }
          hours = parsed;
        }
        const filter = usageFilterFor(gateway, who);
        let report = null;
        try {
          report = usage?.query({
            by: ['model'],
            hours,
            filter,
            now: now(),
            fromDays: true,
          });
        } catch (err) {
          throw new LlmError(err.message, { status: 400, type: 'invalid_request_error' });
        }
        const body = formatPrometheus(report || { groups: [] }, { windowHours: hours });
        return send(res, 200, { 'content-type': PROMETHEUS_CONTENT_TYPE }, body);
      }
      const reserveBudget = who.fp && who.usdPerMonth != null
        ? (opts) => reserveKeySpend({ who, route, req, res, stamped, scope, holdSpend, ...opts })
        : null;
      const modelRequest = { usage: stamped, scope, keyPolicy: who.requireDataPolicy, guard: secretGuardMode };
      if (route === '/v1/chat/completions' && req.method === 'POST') return await handleChat(req, res, gateway, { ...modelRequest, log, caller, holdMs, keepaliveMs, holdSpend, reserveBudget, responseCache, semanticCache, structuredOutput: structuredResolved, now });
      if (route === '/v1/messages' && req.method === 'POST') return await handleAnthropic(req, res, gateway, { ...modelRequest, log, caller, holdMs, keepaliveMs, holdSpend, reserveBudget });
      if (route === '/v1/messages/count_tokens' && req.method === 'POST') return await handleCountTokens(req, res, gateway, modelRequest);
      if (route === '/v1/responses' && req.method === 'POST') return await handleResponses(req, res, gateway, { ...modelRequest, log, caller, holdMs, keepaliveMs, responseStore, idempotencyStore, holdSpend, reserveBudget, structuredOutput: structuredResolved });
      if (route === '/v1/embeddings' && req.method === 'POST') return await handleEmbeddings(req, res, gateway, { ...modelRequest, holdSpend, reserveBudget });
      if ((route === '/v1/systemone' || route === '/v1/decisions') && req.method === 'POST') return await handleDecision(req, res, gateway, { ...modelRequest, route });
      if (route === '/v1/keysmith/decision/models' && req.method === 'GET') return await handleDecisionModels(req, res, gateway, { scope, keyPolicy: who.requireDataPolicy, url });
      return json(res, 404, errorBody(`no route for ${req.method}`, faceName === 'messages' ? 'not_found_error' : 'invalid_request_error', 404, null, faceName));
    } catch (thrown) {
      const e = finalizeRefusal(thrown, scope);
      const status = e instanceof LlmError ? e.status : 500;
      if (status >= 500) log(`${route} crashed: ${e.stack || e.message}`);
      // The client gets the error the way a log line does: an upstream message can quote
      // a provider key, and a client of this gateway was never given that key.
      const message = redactSecrets(e.message || String(e));
      const meta = res._keysmith;
      const errProvider = status === 403 || status === 404 ? null : (e?.provider || null);
      let pendingErrBody = null;
      if (res.headersSent) {
        // A stream that already started must be closed politely, in its face's own error frame
        // (an OpenAI error chunk and [DONE]; an Anthropic `error` event), or clients hang waiting
        // for a terminator that never comes — or take what came so far for the whole answer.
        if (meta?.face && !res.writableEnded) {
          meta.face.fail(message, e.type || 'upstream_error');
        } else {
          if ((res.getHeader('content-type') || '').includes('text/event-stream')) {
            res.write(`data: ${JSON.stringify({ error: { message: `keysmith: ${message}`, type: e.type || 'upstream_error' } })}\n\n`);
            res.write('data: [DONE]\n\n');
          }
          res.end();
        }
      } else {
        // Keep amounts out of long refusal bodies: the digits can match client retry patterns.
        if (e?.limitHeader) res.setHeader('x-keysmith-limit', String(e.limitHeader));
        // A provider's "retry after N s" is for the client's backoff: pass it on.
        if (e?.retryAfter && !e.noRetryAfter) res.setHeader('retry-after', String(e.retryAfter));
        const errCode = e instanceof LlmError ? (e.code ?? null) : null;
        pendingErrBody = JSON.stringify(errorBody(message, e instanceof LlmError ? e.type : 'internal_error', status, errProvider, faceName, errCode));
      }
      if (meta && !meta.done) {
        const policyDenied = e?.code === 'policy_unsatisfied';
        // A tool engine that failed still spent its runs: the error says what, and which engine.
        record(stamped, {
          model: meta.model,
          status: e?.scopeDenied || policyDenied ? 'denied' : 'error',
          ms: Date.now() - meta.t0,
          stream: meta.stream,
          // The log keeps the name of a source whose account was refused; only the client's answer hides it.
          error: thrown?.accountClosed || thrown?.accountRefusal ? redactSecrets(thrown.message) : message,
          client: req.headers['user-agent'],
          ...(pendingErrBody !== null ? { bytesOut: (res._bytesOut || 0) + Buffer.byteLength(pendingErrBody, 'utf8') } : {}),
          ...(meta.via ? { via: meta.via } : {}),
          ...(e?.leg || meta?.leg ? { _leg: e?.leg || meta.leg } : {}),
          ...(e?.upstreamId || meta?.upstreamId ? { upstreamId: e?.upstreamId || meta.upstreamId } : {}),
          ...errorMarks(e, meta),
          ...(policyDenied ? { usage: { input: 0, output: 0 } } : {}),
        });
      } else if (meteredRequest && !meta && who?.fp && !e?._keyBudgetRefused) {
        usage?.noteUnloggedFailure?.(who.fp, now(), {
          label: who.label,
          route,
          face: faceName,
          client: req.headers['user-agent'],
          tag: parseTag(req.headers['x-keysmith-tag']),
        });
      }
      if (pendingErrBody !== null) {
        send(res, status, { 'content-type': 'application/json; charset=utf-8' }, pendingErrBody);
      }
      return;
    } finally {
      releaseHeldSpend();
      if (countedKeyFp !== null) {
        const nextCount = (inFlightByKey.get(countedKeyFp) || 0) - 1;
        if (nextCount > 0) inFlightByKey.set(countedKeyFp, nextCount);
        else inFlightByKey.delete(countedKeyFp);
      }
      if (countedInFlight) {
        inFlight = Math.max(0, inFlight - 1);
        if (typeof gateway.inFlight === 'number') gateway.inFlight = Math.max(0, gateway.inFlight - 1);
      }
    }
  }

  function firstInMinute(fp, reason) {
    const t = now();
    const k = `${fp}:${reason}`;
    const prev = refusalGate.get(k);
    if (prev !== undefined && t - prev < 60_000) return false;
    refusalGate.set(k, t);
    return true;
  }

  function recordLimitedRow(stamped, route, req, message, type, status, limit = null) {
    const errJson = JSON.stringify(errorBody(message, type, status, null, faceFromRoute(route)));
    record(stamped, {
      model: null,
      status: 'limited',
      ms: 0,
      stream: false,
      via: route,
      error: message,
      ...(limit ? { limit } : {}),
      client: req?.headers?.['user-agent'],
      bytesOut: Buffer.byteLength(errJson, 'utf8'),
    });
  }

  function ensureKeyUsable(who) {
    if (!who?.fp) return;
    if (who.disabled) throw new LlmError('key disabled', { status: 403, type: 'permission_error' });
    if (isKeyExpired(who.expires, now())) throw new LlmError('key expired', { status: 401, type: 'authentication_error' });
  }

  function unadmitMeter(fp) {
    if (!fp) return;
    minute.unadmit(fp);
    const cur = quota.counts.get(fp) || 0;
    if (cur > 0) quota.counts.set(fp, cur - 1);
    usage?.unnoteDaily?.(fp, now());
  }

  /**
   * One line when a key first reaches 80 % of a daily cap and one at 100 %, once per key per
   * local day. It names the label (or says there is none), the count and the cap — never the key
   * or its fingerprint.
   */
  function logCapWarnings(who, kind, used, cap) {
    if (!who?.fp || cap == null) return;
    const name = who.label ? `"${who.label}"` : '(unlabelled key)';
    const noun = kind === 'tokens' ? 'tokens' : 'requests';
    for (const state of quota.noticeThreshold(who.fp, kind, used, cap)) {
      if (state === 'near') log(`key ${name} is at 80% of its daily cap: ${used} of ${cap} ${noun} used`);
      else log(`key ${name} is at its daily cap: ${used} of ${cap} ${noun} used`);
    }
  }

  function overKeyBudgetMessage(capped) {
    if (capped.pendingUnavailable) return "this key's monthly budget cannot be checked because batch accounting is unavailable";
    if (capped.error) {
      return `this key's monthly budget cannot be checked because the usage log is unreadable (${capped.error}) (resets ${capped.resetAt})`;
    }
    return `this key's monthly budget is spent (resets ${capped.resetAt})`;
  }

  function refuseKeyBudget(who, capped, route, stamped, req, res = null, { undoMeter = false } = {}) {
    if (undoMeter) unadmitMeter(who.fp);
    if (res?._keysmith) res._keysmith.done = true;
    const message = overKeyBudgetMessage(capped);
    if (firstInMinute(who.fp, 'usdPerMonth')) {
      const reason = capped.pendingUnavailable ? 'batch accounting is unavailable' : `reached its monthly budget of ${fmtUsd(capped.cap)}: refused until ${capped.resetAt}`;
      log(`key fp:${who.fp}${who.label ? ` (${who.label})` : ''}: ${reason}`);
      recordLimitedRow(stamped, route, req, message, 'rate_limit_error', 429, 'usdPerMonth');
    }
    const e = new LlmError(message, { status: 429, type: 'rate_limit_error' });
    e.retryAfter = capped.retryAfter;
    e._keyBudgetRefused = true;
    if (!capped.error && !capped.pendingUnavailable) e.budgetResetAt = capped.resetAt;
    e.limitHeader = usdLimitHeader(capped.cap);
    throw e;
  }

  function estimateKeySpend({ scope, requested, chain = null, adapter = null, upstreamModel = '', estArgs = null, tools = null, tokens = null }) {
    if (!usage?.estimateSpendUsd) return 0;
    let legAdapter = adapter;
    let legModel = upstreamModel;
    if (!legAdapter) {
      let resolved = chain;
      if (!resolved && requested) {
        try {
          resolved = gateway.resolve(requested, { scope });
        } catch {
          resolved = null;
        }
      }
      const leg = resolved?.[0];
      if (!leg?.adapter) return 0;
      legAdapter = leg.adapter;
      legModel = leg.model || '';
    }
    const estTokens = tokens || (typeof gateway.estimateTokens === 'function'
      ? gateway.estimateTokens(legAdapter, legModel, estArgs || {}, tools)
      : { inputTokens: 1, outputTokens: 256 });
    const upModel = typeof legAdapter.upstreamModel === 'function' ? legAdapter.upstreamModel(legModel) : legModel;
    return usage.estimateSpendUsd(legAdapter, {
      model: legModel,
      upstreamModel: upModel,
      inputTokens: estTokens.inputTokens,
      outputTokens: estTokens.outputTokens,
    });
  }

  function checkKeyBudget(who, extraUsd = 0) {
    const nowMs = now();
    let pendingUsd;
    try {
      pendingUsd = pendingKeyBatchUsd(who.fp, nowMs);
    } catch {
      return { cap: who.usdPerMonth, pendingUnavailable: true, retryAfter: 60 };
    }
    return usage.checkKeySpendCap(who.fp, who.usdPerMonth, { extraUsd, pendingUsd, month: utcMonth(nowMs) });
  }

  function reserveKeySpend({ who, route, req, res, stamped, scope, holdSpend, requested = '', chain = null, adapter = null, upstreamModel = '', estArgs = null, tools = null, tokens = null }) {
    if (!who?.fp || who.usdPerMonth == null || !usage?.checkKeySpendCap) return;
    const est = estimateKeySpend({ scope, requested, chain, adapter, upstreamModel, estArgs, tools, tokens });
    const capped = checkKeyBudget(who, est);
    if (capped) refuseKeyBudget(who, capped, route, stamped, req, res, { undoMeter: true });
    if (est > 0 && typeof usage.reserveKeySpend === 'function' && typeof holdSpend === 'function') {
      holdSpend(usage.reserveKeySpend(who.fp, est));
    }
  }

  /**
   * Check and count one metered request of the key `who` came with, in strict order:
   * disabled (403), expired (401), parallel (429, metered POSTs only), usdPerMonth (429, metered
   * POSTs only), perMinute (429), tokensPerDay (429), then perDay (429). A refused request counts
   * toward no daily/minute limit. Disabled, expired, parallel, usdPerMonth and perMinute write one
   * `limited` usage row and one log line per key per minute; `perDay` writes one on the day's first
   * refusal.
   */
  function meter(who, route, stamped, req = null, { meteredPost = false } = {}) {
    if (!who.fp) return; // auth off: there is no key to count against
    if (who.disabled) {
      const message = 'key disabled';
      if (firstInMinute(who.fp, 'disabled')) {
        log(`key fp:${who.fp}${who.label ? ` (${who.label})` : ''} is disabled: request refused`);
        recordLimitedRow(stamped, route, req, message, 'permission_error', 403);
      }
      throw new LlmError(message, { status: 403, type: 'permission_error' });
    }
    if (isKeyExpired(who.expires, now())) {
      const message = 'key expired';
      if (firstInMinute(who.fp, 'expired')) {
        log(`key fp:${who.fp}${who.label ? ` (${who.label})` : ''} expired (${who.expires}): request refused`);
        recordLimitedRow(stamped, route, req, message, 'authentication_error', 401);
      }
      throw new LlmError(message, { status: 401, type: 'authentication_error' });
    }
    if (meteredPost && who.parallel != null) {
      const active = inFlightByKey.get(who.fp) || 0;
      if (active >= who.parallel) {
        const message = `too many concurrent requests for this key (parallel=${who.parallel})`;
        if (firstInMinute(who.fp, 'parallel')) {
          log(`key fp:${who.fp}${who.label ? ` (${who.label})` : ''} reached its parallel limit of ${who.parallel}`);
          recordLimitedRow(stamped, route, req, message, 'rate_limit_error', 429, 'parallel');
        }
        const e = new LlmError(message, { status: 429, type: 'rate_limit_error' });
        e.retryAfter = 1;
        throw e;
      }
    }
    if (meteredPost && who.usdPerMonth != null && usage?.checkKeySpendCap) {
      const capped = checkKeyBudget(who);
      if (capped) refuseKeyBudget(who, capped, route, stamped, req, null);
    }
    const m = minute.admit(who.fp, who.perMinute ?? null);
    if (!m.ok) {
      const message = overMinuteMessage(m);
      if (m.first) {
        log(`key fp:${who.fp}${who.label ? ` (${who.label})` : ''} reached its per-minute limit of ${m.perMinute} requests`);
        recordLimitedRow(stamped, route, req, message, 'rate_limit_error', 429);
      }
      const e = new LlmError(message, { status: 429, type: 'rate_limit_error' });
      e.retryAfter = m.retryAfter;
      throw e;
    }
    // The token cap: refused once the day's tokens reached it, before any body is read or leg chosen.
    // A request already in flight may overshoot by its own size (tokens are known after the answer).
    const tk = quota.admitTokens(who.fp, who.tokensPerDay ?? null);
    if (!tk.ok) {
      minute.unadmit(who.fp);
      const message = overTokensMessage(tk);
      if (tk.first) {
        log(`key ${who.label ? `"${who.label}"` : '(unlabelled key)'} reached its daily cap of ${tk.tokensPerDay} tokens: refused until local midnight`);
        recordLimitedRow(stamped, route, req, message, 'rate_limit_error', 429, 'tokens');
      }
      const e = new LlmError(message, { status: 429, type: 'rate_limit_error' });
      e.retryAfter = tk.retryAfter;
      e.dailyCap = true; // finalRefusal: hours to midnight is answered so the client stops now
      e.limitHeader = `${tk.tokensPerDay} tokens/day`; // the number the body must not carry
      throw e;
    }
    const d = quota.admit(who.fp, who.perDay ?? null);
    if (d.ok) {
      if (who.perDay != null) logCapWarnings(who, 'requests', d.count, who.perDay);
      usage?.noteDaily?.(who.fp, quota.today(who.fp), now(), { label: who.label, route });
      return;
    }
    minute.unadmit(who.fp);
    const message = overCapMessage(d);
    if (d.first) {
      log(`key ${who.label ? `"${who.label}"` : '(unlabelled key)'} reached its daily cap of ${d.perDay} requests: refused until local midnight`);
      recordLimitedRow(stamped, route, req, message, 'rate_limit_error', 429);
    }
    usage?.noteDaily?.(who.fp, quota.today(who.fp), now(), {
      label: who.label,
      route,
      face: faceFromRoute(route),
      client: req?.headers?.['user-agent'],
      tag: parseTag(req?.headers?.['x-keysmith-tag']),
      extraRefusal: !d.first,
    });
    const e = new LlmError(message, { status: 429, type: 'rate_limit_error' });
    e.retryAfter = d.retryAfter;
    e.dailyCap = true; // finalRefusal: hours to midnight is answered so the client stops now
    e.limitHeader = `${d.perDay} requests/day`; // the number the body must not carry
    throw e;
  }

  async function pageLogin(req, res, route) {
    let body = '';
    for await (const c of req) {
      body += c;
      if (body.length > 4096) return send(res, 413, PAGE_HEADERS, loginPage({ action: route }));
    }
    const candidate = new URLSearchParams(body).get('api_key') || '';
    const entry = authOn ? matchKey(keys, candidate) : null;
    if (authOn && !entry) {
      return send(res, 401, PAGE_HEADERS, loginPage({ action: route, failed: true }));
    }
    if (authOn && entry.disabled) {
      return send(res, 403, PAGE_HEADERS, loginPage({ action: route, failed: true }));
    }
    if (authOn && isKeyExpired(entry.expires, now())) {
      return send(res, 401, PAGE_HEADERS, loginPage({ action: route, failed: true }));
    }
    const secure = String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
    res.writeHead(303, {
      location: route,
      'cache-control': 'no-store',
      // The cookie opens the page as the key that logged in: a scoped key's page is scoped.
      'set-cookie': `${PAGE_COOKIE}=${pages.create(entry)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${PAGE_TTL_MS / 1000}${secure ? '; Secure' : ''}`,
    });
    return res.end();
  }

  server.on('clientError', (err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    void err;
  });

  return server;
}

const PAGE_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
const PAGE_COOKIE = 'keysmith_page';
const PAGE_TTL_MS = 3600_000;
const PAGE_SESSIONS_MAX = 64;

/**
 * Status-page logins: random tokens, unrelated to the key, that expire and open nothing else.
 * Each remembers which key logged in (its entry: fingerprint and scope, held in memory only),
 * so the page it opens is that key's page.
 */
function pageSessions(clock = () => Date.now()) {
  const live = new Map(); // token -> { exp, entry }
  return {
    create(entry = null) {
      const now = clock();
      for (const [t, s] of live) if (s.exp <= now) live.delete(t);
      while (live.size >= PAGE_SESSIONS_MAX) live.delete(live.keys().next().value);
      const token = randomBytes(32).toString('base64url');
      live.set(token, { exp: now + PAGE_TTL_MS, entry });
      return token;
    },
    /** `{ entry }` for a live token, null otherwise. */
    session(token, currentKeys = null) {
      const s = token ? live.get(token) : null;
      if (!s) return null;
      if (s.exp <= clock()) {
        live.delete(token);
        return null;
      }
      if (s.entry && Array.isArray(currentKeys)) {
        const fresh = currentKeys.find((e) => e.fp === s.entry.fp);
        if (!fresh) {
          live.delete(token);
          return null;
        }
        return { entry: fresh };
      }
      return { entry: s.entry };
    },
  };
}

/**
 * Recent-row filters from the usage query string, or null when none were sent. Unknown parameter
 * names are left untouched. A value that cannot be a filter is a 400 that names the parameter.
 */
function recentSpecFromQuery(params) {
  const spec = {};
  const status = params.get('status');
  if (status !== null) {
    if (!RECENT_STATUSES.includes(status)) {
      throw new LlmError(`status must be one of: ${RECENT_STATUSES.join(', ')}`, { status: 400, type: 'invalid_request_error' });
    }
    spec.status = status;
  }
  const tag = params.get('tag');
  if (tag !== null) {
    const parsed = parseTag(tag);
    if (!parsed) throw new LlmError('tag must be 1–40 characters of letters, digits, ".", "_" or "-"', { status: 400, type: 'invalid_request_error' });
    spec.tag = parsed;
  }
  const key = params.get('key');
  if (key !== null) {
    const m = /^fp:([0-9a-fA-F]{8})$/.exec(key);
    if (!m) throw new LlmError('key must be fp:<8 hex>', { status: 400, type: 'invalid_request_error' });
    spec.key = `fp:${m[1].toLowerCase()}`;
  }
  const model = params.get('model');
  if (model !== null) {
    if (!model || model.length > 400) throw new LlmError('model must be a model name', { status: 400, type: 'invalid_request_error' });
    spec.model = model;
  }
  const minCost = params.get('min_cost');
  if (minCost !== null) {
    const n = parseFilterNumber(minCost);
    if (n === null) throw new LlmError('min_cost must be a number of USD, 0 or more', { status: 400, type: 'invalid_request_error' });
    spec.minCostUsd = n;
  }
  const minMs = params.get('min_ms');
  if (minMs !== null) {
    const n = parseFilterNumber(minMs);
    if (n === null) throw new LlmError('min_ms must be a number of milliseconds, 0 or more', { status: 400, type: 'invalid_request_error' });
    spec.minMs = n;
  }
  return Object.keys(spec).length ? spec : null;
}

/**
 * The usage rows one key may read: every row for an unscoped key (or with auth off), as before.
 * A scoped key reads the rows it wrote itself — not another key's, not even for a model both may
 * name (an unscoped key's `smart` answered by claude-api is not this key's business) — and of
 * those, the ones for what it may still name, the way /v1/models lists it. `who` is the key's
 * entry, or identify()'s answer: `{ fp, scope }`.
 */
function usageFilterFor(gateway, who) {
  const scope = who?.scope;
  if (!scope) return null;
  const mine = `fp:${who.fp}`;
  // A refusal over the daily cap (or a model-less failure before routing) names no model: it is the key's own row all the same.
  const fn = (e) => e?.key === mine && (e.status === 'limited' || !e.model || gateway.mayName(e.model, scope));
  fn._cacheKey = mine;
  return fn;
}

/** `obj` with only the own entries whose key `keep` accepts. */
function visibleEntries(obj, keep) {
  return Object.fromEntries(Object.entries(obj || {}).filter(([id]) => keep(id)));
}

function reachableAdapters(cfg, gateway, scope) {
  const out = new Set();
  for (const a of gateway.publicAdapters || []) {
    if (gateway.adapterVisible(a.id, scope)) out.add(a.id);
  }
  for (const [id, raw] of Object.entries(cfg?.adapters || {})) {
    if (!raw || typeof raw !== 'object' || raw.disabled) continue;
    if (gateway.adapterVisible(id, scope)) out.add(id);
  }
  return out;
}

function reachableAccounts(cfg, gateway, scope) {
  const out = new Set();
  for (const a of gateway.publicAdapters || []) {
    if (gateway.adapterVisible(a.id, scope) && a.account) out.add(a.account);
  }
  for (const [id, raw] of Object.entries(cfg?.adapters || {})) {
    if (!raw || typeof raw !== 'object' || raw.disabled) continue;
    if (!gateway.adapterVisible(id, scope)) continue;
    const acct = credentialAccount(raw);
    if (acct) out.add(acct);
  }
  return out;
}

/** The status page's failover section (unscoped viewers): the credit guard, and the legs passed by in 24 h. */
function failoverOverview(gateway, usage) {
  let skips = [];
  try {
    skips = recentSkips(usage?.tail?.(TAIL_RING_MAX) || []);
  } catch {}
  return {
    guards: creditGuardLines(creditGuardRows(gateway.creditGuard?.snapshot?.() || [], { adapters: gateway.adapters })),
    skips: skipLines(skips),
  };
}

/**
 * The Kiro credit guard on /v1/keysmith/routes (src/credit-guard.js): per Kiro login, the last
 * reading of its plan and each adapter's threshold and state — the adapters a caller's scope
 * reaches only. Nothing when no adapter is guarded.
 */
function visibleCreditGuards(gateway, scope) {
  const snap = gateway.creditGuard?.snapshot?.() || [];
  const rows = creditGuardRows(snap, { adapters: gateway.adapters })
    .map((r) => ({ ...r, adapters: r.adapters.filter((a) => gateway.adapterVisible(a.id, scope)) }))
    .filter((r) => r.adapters.length)
    .map(({ bin: _bin, ...r }) => r);
  return rows.length ? { credit_guards: rows } : {};
}

/**
 * Limits visible to a caller on /v1/keysmith/routes: a scoped key sees only the spend caps on
 * adapters and accounts it can reach, normalised across every accepted spend-key form (`adapters`,
 * `accounts`, `adapter:<id>`, `account:<name>`, and flat adapter or account keys); non-spend
 * limits (`streamHoldMs`, `keepaliveMs`, etc.) stay.
 */
function visibleLimits(cfg, gateway, scope) {
  const raw = cfg?.limits || {};
  if (!scope || !raw.spend || typeof raw.spend !== 'object' || Array.isArray(raw.spend)) return raw;
  const adapters = reachableAdapters(cfg, gateway, scope);
  const accounts = reachableAccounts(cfg, gateway, scope);
  const knownAdapters = new Set([
    ...Object.keys(cfg?.adapters || {}),
    ...(gateway.adapters ? gateway.adapters.keys() : []),
  ]);
  const spend = {};
  for (const [k, v] of Object.entries(raw.spend)) {
    if ((k === 'adapters' || k === 'adapter' || k === 'byAdapter') && v && typeof v === 'object' && !Array.isArray(v)) {
      const sub = {};
      for (const [id, cap] of Object.entries(v)) {
        if (adapters.has(id.trim())) sub[id] = cap;
      }
      if (Object.keys(sub).length) spend[k] = sub;
    } else if ((k === 'accounts' || k === 'account' || k === 'byAccount') && v && typeof v === 'object' && !Array.isArray(v)) {
      const sub = {};
      for (const [acct, cap] of Object.entries(v)) {
        if (accounts.has(acct.trim())) sub[acct] = cap;
      }
      if (Object.keys(sub).length) spend[k] = sub;
    } else if (k.startsWith('adapter:')) {
      const id = k.slice('adapter:'.length).trim();
      if (adapters.has(id)) spend[k] = v;
    } else if (k.startsWith('account:')) {
      const acct = k.slice('account:'.length).trim();
      if (accounts.has(acct)) spend[k] = v;
    } else {
      const target = k.trim();
      if (knownAdapters.has(target) ? adapters.has(target) : accounts.has(target)) {
        spend[k] = v;
      }
    }
  }
  return { ...raw, spend };
}

/** Monthly spend caps visible to a caller (`scope` null: all; scoped: only adapters/accounts it can reach + own key budget). */
function visibleSpend(usage, cfg, gateway, scope, who = null, keys = []) {
  const callerKey = scope && who?.fp ? `fp:${who.fp}` : null;
  const raw = usage?.spendSummary?.(cfg?.limits?.spend, { adapters: cfg?.adapters, callerKey }) || [];
  const adapterRows = !scope
    ? raw
    : (() => {
        const visibleAdapters = reachableAdapters(cfg, gateway, scope);
        const visibleAccounts = reachableAccounts(cfg, gateway, scope);
        return raw.filter((s) => (s.kind === 'adapter' ? visibleAdapters.has(s.target) : visibleAccounts.has(s.target)));
      })();
  const keyRows = usage?.keySpendSummary?.(keys, { who: scope ? who : null }) || [];
  return [...adapterRows, ...keyRows];
}

function cookieFrom(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

async function safeList(gateway, scope = null, keyPolicy = null) {
  try {
    return await gateway.listModels({ scope, dataPolicies: keyPolicy ? [keyPolicy] : null });
  } catch {
    return { models: [] };
  }
}

function describeAdapters(gateway, scope = null) {
  return gateway.publicAdapters.map((a) => ({
    id: a.id,
    kind: a.kind,
    wire: a.wire || null,
    ...(scope ? {} : { bin: a.bin || null, baseUrl: a.baseUrl || null }),
    priority: a.priority,
    parser: a.parser || null,
    resumable: !!a.resumable,
    timeoutMs: a.timeoutMs,
    explicit_only: !!a.explicitOnly,
    unsafe_tools: !!a.unsafeTools,
    // How it takes a request that offers tools: a CLI's toolMode, an HTTP upstream's relay.
    tool_mode: a.kind === 'decision' ? 'off' : a.kind === 'cli' ? a.toolMode || 'off' : a.wire === 'traycer' ? ((a.toolMode || 'auto') === 'off' ? 'off' : 'emulate') : (a.wire || 'openai') === 'openai' || a.wire === 'uhp' ? 'passthrough' : 'off',
    // The media it takes (image, pdf, audio, video); one it does not take reads as a text label.
    vision: !!a.vision,
    media: a.media || [],
  }));
}

/**
 * Describe an adapter in UHP `harness` format (`GET /v1/harnesses` & `GET /v1/harnesses/:id`).
 */
function describeHarness(a) {
  const toolMode = a.kind === 'cli' ? a.toolMode || 'off' : a.wire === 'traycer' ? ((a.toolMode || 'auto') === 'off' ? 'off' : 'emulate') : (a.wire || 'openai') === 'openai' || a.wire === 'uhp' ? 'passthrough' : 'off';
  return {
    id: a.id,
    object: 'harness',
    name: a.id,
    kind: a.kind,
    wire: a.wire || (a.kind === 'cli' ? 'cli' : 'openai'),
    status: 'available',
    priority: a.priority,
    default_model: a.defaultModel || null,
    capabilities: {
      streaming: true,
      sessions: !!(a.resumable || a.wire === 'uhp'),
      client_tools: toolMode !== 'off',
      tool_mode: toolMode,
      vision: !!a.vision,
      media: a.media || [],
      effort: a.kind === 'cli' ? a.effortLevels || null : null,
    },
  };
}

/* ---------------------------------------------------------------------- handlers */

const GUARD_OFF = { secrets: 'off', pii: { mode: 'off', types: [] }, injection: 'off' };

/**
 * The request-side guards, in order: secrets (`guard.secrets`), personal data (`guard.pii`),
 * prompt injection (`guard.injection`). Mask forwards the masked copy; block answers 400 before any
 * upstream call; injection `log` only marks the usage row. Rows carry kinds and pattern ids, never
 * the matched text.
 */
function guardRequestBody(body, { guard = 'off', req, res, route, gateway = null, scope = null, usage = null } = {}) {
  const g = typeof guard === 'string' ? { ...GUARD_OFF, secrets: guard } : guard || GUARD_OFF;
  const secretsOn = g.secrets === 'block' || g.secrets === 'mask';
  const piiOn = g.pii?.mode === 'block' || g.pii?.mode === 'mask';
  const injOn = g.injection === 'log' || g.injection === 'block';
  if (!secretsOn && !piiOn && !injOn) return body;

  let cur = body;
  let masked = false;
  const kinds = [];
  const addKinds = (list) => { for (const k of list) if (!kinds.includes(k)) kinds.push(k); };
  let blockMessage = null;

  if (secretsOn) {
    const r = applySecretGuard(cur, g.secrets);
    if (r.kinds.length) {
      addKinds(r.kinds);
      if (g.secrets === 'mask') { cur = r.body; masked = true; }
      else blockMessage = `request holds a secret of kind ${r.kinds.join(', ')} (guard.secrets=block)`;
    }
  }
  if (!blockMessage && piiOn) {
    const r = applyPiiGuard(cur, g.pii);
    if (r.kinds.length) {
      addKinds(r.kinds);
      if (g.pii.mode === 'mask') { cur = r.body; masked = true; }
      else blockMessage = `request holds personal data of kind ${r.kinds.join(', ')} (guard.pii=block)`;
    }
  }
  let injection = [];
  if (!blockMessage && injOn) {
    injection = scanInjection(cur);
    if (injection.length && g.injection === 'block') {
      blockMessage = `request holds a prompt-injection pattern ${injection.join(', ')} (guard.injection=block)`;
    }
  }

  if (!blockMessage) {
    if (req && (masked || injection.length)) {
      req._guard = marks({ guard: masked ? 'masked' : null, guardKinds: masked ? kinds : null, injection });
    }
    return cur;
  }

  // Block. The model, harness id and backend go into the row, so none of them may hold a secret
  // or personal data of its own.
  const clean = (v) => !findSecrets(v).length && !(piiOn && hasPii(v, g.pii.types));
  const rawModel = typeof body?.model === 'string' && body.model.trim() && clean(body.model) ? body.model.trim() : null;
  const harnessId = req ? extractHarnessId(req, body) : null;
  const safeHarness = harnessId && clean(harnessId) ? harnessId : null;
  const safeBackend = typeof body?.backend === 'string' && clean(body.backend) ? body.backend : null;
  const requested = rawModel && gateway ? resolveRequestedModel(gateway, rawModel, { harnessId: safeHarness, backend: safeBackend, scope }) : rawModel;
  const stream = !!body?.stream;
  const via = route && route !== '/v1/chat/completions' ? route : null;
  const errJson = JSON.stringify(errorBody(blockMessage, 'invalid_request_error', 400, null, faceFromRoute(route)));
  if (res) res._keysmith = { model: requested, stream, t0: Date.now(), done: true, via };
  record(usage, {
    model: requested,
    status: 'blocked',
    ms: 0,
    stream,
    ...(via ? { via } : {}),
    error: blockMessage,
    client: req?.headers?.['user-agent'] || (route === '/v1/messages' ? 'anthropic' : undefined),
    bytesOut: Buffer.byteLength(errJson, 'utf8'),
    ...marks({ guard: 'blocked', guardKinds: kinds, injection }),
  });
  throw new LlmError(blockMessage, { status: 400, type: 'invalid_request_error' });
}

/** Client opt-in for the exact response cache when temperature is not 0: `x-keysmith-cache: use`. */
function wantsResponseCache(req) {
  const h = req.headers['x-keysmith-cache'];
  return typeof h === 'string' && h.trim().toLowerCase() === 'use';
}

/** Token counts off a cached chat completion, for a hit's usage row. The row's cost is 0. */
function usageFromCachedCompletion(payload) {
  const u = payload?.usage;
  if (!u || typeof u !== 'object' || u.keysmith_usage === 'unknown') return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    input: Number(u.prompt_tokens) || 0,
    output: Number(u.completion_tokens) || 0,
    cacheRead: Number(u.prompt_tokens_details?.cached_tokens) || 0,
    cacheWrite: 0,
  };
}

async function readModelBody(req, res, { route, gateway, guard, scope, usage, keyPolicy }) {
  const { body, dataPolicies } = readDataPolicy(await readJson(req), keyPolicy);
  return { body: guardRequestBody(body, { guard, req, res, route, gateway, scope, usage }), dataPolicies };
}

async function handleChat(req, res, gateway, { usage, log, caller = '', holdMs = STREAM_HOLD_MS, keepaliveMs = KEEPALIVE_MS, scope = null, keyPolicy = null, holdSpend = null, reserveBudget = null, guard = 'off', responseCache = null, semanticCache = null, structuredOutput = null, now = null }) {
  const { body, dataPolicies } = await readModelBody(req, res, { guard, route: '/v1/chat/completions', gateway, scope, usage, keyPolicy });
  const messages = openaiMessages(body);
  if (!messages.length) throw new LlmError('messages is empty', { status: 400 });
  const harnessId = extractHarnessId(req, body);
  const requested = resolveRequestedModel(gateway, body.model, { harnessId, backend: body.backend, scope });
  const upstreamHarness = dataPolicies.length ? null : upstreamHarnessId(gateway, requested, harnessId, scope);
  const stream = !!body.stream;
  const session = sessionFrom(req, body);
  const trace = extractW3cTrace(req, res);
  const t0 = Date.now();
  const id = chatId();
  const created = Math.floor(t0 / 1000);
  const meta = track(res, requested, stream, t0);
  // A scoped key's request is decided before anything runs — the tool relay included.
  if (scope && !dataPolicies.length) meta.skipped = gateway.resolve(requested, { scope }).skipped;
  // Keysmith's count-only ceiling, checked before the list is read: a body may be 32 MB, and a
  // read of its tools runs on the event loop every other client of this gateway shares.
  // Per-leg limits live in tools/router.js (engine legs check adapter.maxTools; verbatim relays have none).
  const offered = openaiToolCount(body);
  if (offered > MAX_TOOLS_HARD) {
    throw new LlmError(`this request offers ${offered} tools; keysmith accepts at most ${MAX_TOOLS_HARD} tools per request`, { status: 400, type: 'invalid_request_error' });
  }
  // The reasoning effort the client chose (reasoning_effort, reasoning.effort): a CLI leg whose argv
  // takes one runs at it, checked against its catalogue (src/effort.js).
  const effort = requestEffort(body, 'openai');
  // A client that offered the older `functions` reads a call back as message.function_call.
  const legacy = openaiLegacy(body);

  // A request that offers tools — or whose history holds tool calls — walks its route for a leg
  // that takes them, in declared order (gateway._toolRoute, tools/router.js): an HTTP upstream on
  // the openai wire gets the body verbatim (the relay below writes its answer), a CLI with a
  // toolMode answers a request that offers tools through a tool engine. `out` is what the relay and
  // the stream share: which engine is running, and the stream's face once it opened.
  const out = { mode: null, face: null };
  const hasToolHistory = !offered && hasOpenaiToolHistory(body);
  const tools =
    offered || hasToolHistory
      ? {
          spec: offered ? openaiToolSpec(body) : { tools: [], choice: { mode: 'auto' }, parallel: true, unsupported: [], historyOnly: true },
          messages: offered ? openaiToolMessages(body) : [],
          face: 'openai',
          state: out,
          caller,
          relay: (leg) => relayLeg(leg, { body, req, res, out, usage, log, t0, caller, requested }),
        }
      : null;

  const chain = dataPolicies.length
    ? gateway.resolveLocalRoute(requested, { scope, dataPolicies, messages, hasTools: !!tools })
    : gateway.resolve(requested, { scope });
  if (scope && dataPolicies.length) meta.skipped = chain.skipped;
  const publicId = session || null;
  const onVirtual = (v) => {
    meta.virtual = v;
    if (v?.skipped?.length) meta.skipped = v.skipped;
  };
  res.setHeader('x-keysmith-route', chain.map((c) => c.target).join(','));

  const structuredSpec = structuredOutput?.enabled && !tools ? extractResponseFormatSpec(body, 'chat') : null;
  if (!stream) {
    // Exact cache (and optional semantic cache on miss), this branch only. Cacheable:
    // no tools and no tool history, no session, and either temperature 0 or
    // `x-keysmith-cache: use`. A hit returns before collect, so the upstream is not
    // called and holdSpend reserves nothing. meter() already counted the request.
    // A failed collect throws before anything is stored.
    const cacheable = !!(responseCache && !dataPolicies.length && tools == null && !session && (body.temperature === 0 || wantsResponseCache(req)));
    const cacheModel = upstreamHarness ? `${requested}\0${upstreamHarness}` : requested;
    const cacheBody = cacheable && cacheModel !== body.model ? { ...body, model: cacheModel } : body;
    const cacheKey = cacheable ? keyFor({ callerHash: caller, body: cacheBody }) : null;
    const cacheGeneration = responseCache?.generation;
    let semanticMeta = null;
    if (cacheKey && semanticCache) {
      const text = lastUserText(cacheBody);
      if (text !== null && Buffer.byteLength(text, 'utf8') <= MAX_INPUT_BYTES) {
        const vector = buildVector(text);
        if (vector.norm > 0) {
          const shape = shapeFor({ callerHash: caller, body: cacheBody });
          if (shape) semanticMeta = { shape, vector };
        }
      }
    }
    if (cacheKey) {
      let hit = responseCache.get(cacheKey, { countMiss: !semanticMeta });
      let hitHeader = 'hit';
      let similarity = null;
      if (!hit && semanticMeta) {
        const sem = responseCache.getSemantic(semanticMeta.shape, semanticMeta.vector, {
          threshold: semanticCache.threshold,
          maxProbe: semanticCache.maxProbe,
          similarity: cosine,
        });
        if (sem) {
          hit = sem.payload;
          hitHeader = 'hit-semantic';
          similarity = Math.round(sem.similarity * 1000) / 1000;
        }
      }
      if (hit) {
        hit.id = chatId();
        hit.created = Math.floor((typeof now === 'function' ? now() : Date.now()) / 1000);
        if (meta.virtual?.chosen) res.setHeader('x-keysmith-route', meta.virtual.chosen);
        meta.done = true;
        json(res, 200, hit, hit.keysmith?.session || null, { 'x-keysmith-cache': hitHeader });
        record(usage, {
          model: requested,
          status: 'ok',
          ms: Date.now() - t0,
          usage: usageFromCachedCompletion(hit),
          cost: { usd: 0, basis: 'metered' },
          cache: 'hit',
          ...(similarity !== null ? { similarity } : {}),
          stream: false,
          client: req.headers['user-agent'],
        });
        return;
      }
    }
    reserveBudget?.({ requested, chain, estArgs: { messages, maxTokens: body.max_tokens, maxCompletionTokens: body.max_completion_tokens }, tools });
    const { text, reasoning, usage: u, usageReason, effort: ran, session: sid, retries, cutAt, toolCalls, toolMode, fallback, bridge, relayed, leg, upstreamId, structured, failedLegs, virtual: vRoute, finishReason } = await gateway.collect({ model: requested, messages, session: publicId, caller, signal: abortSignal(req, res), maxTokens: body.max_tokens, maxCompletionTokens: body.max_completion_tokens, temperature: body.temperature, includeReasoning: !!body.include_reasoning, scope, dataPolicies, tools, effort, harnessId: upstreamHarness, trace, holdSpend, ...(structuredSpec ? { structured: structuredSpec } : {}), onVirtual, onSkip: meta.onSkip });
    if (vRoute) onVirtual(vRoute);
    if (relayed) {
      // An HTTP leg's answer went out verbatim, with its own usage row.
      meta.done = true;
      return;
    }
    const calls = toolCalls.map((c) => faceCall(c, 'openai'));
    // An answer without calls that the provider cut says so to the client and in the row.
    const cut = calls.length ? null : cutReason(finishReason);
    // Written before the row: an answer the face cannot write is the error row, not an `ok` one.
    const payload = openaiCompletion({ id, model: requested, created, text, usage: faceUsage(u, usageReason), reasoning: body.include_reasoning ? reasoning || null : null, toolCalls: calls, legacy, finishReason });
    // The header carries the session for clients that read headers; the body carries it
    // for the ones that do not (curl, `keysmith chat`), and OpenAI SDKs ignore extras.
    if (sid) payload.keysmith = { session: sid, resumed: !!publicId };
    if (toolMode) res.setHeader('x-keysmith-mode', toolMode);
    if (meta.virtual?.chosen) res.setHeader('x-keysmith-route', meta.virtual.chosen);
    // Store only a finished answer: no tool calls, not a cut-off (a call that ended the run, or the
    // provider's limit or filter), and under the size cap. set() clones; the semantic entry is the
    // same one. The header is miss only when this answer is now in the cache.
    const cacheHeader = cacheKey && cacheGeneration === responseCache.generation && calls.length === 0 && !cutAt && !cut && responseCache.set(cacheKey, payload, semanticMeta) ? 'miss' : null;
    meta.done = true;
    json(res, 200, payload, sid, cacheHeader ? { 'x-keysmith-cache': cacheHeader } : null);
    const rowFailed = mergeFailedLegs(out.failed, failedLegs);
    const soState = structured ? (structured.healed ? 'healed' : 'valid') : null;
    record(usage, {
      model: requested,
      status: 'ok',
      ms: Date.now() - t0,
      ...usageMarks(rowFailed, u, usageReason),
      stream: false,
      client: req.headers['user-agent'],
      ...(leg ? { _leg: leg } : {}),
      ...(upstreamId ? { upstreamId } : {}),
      ...marks({ retries, cutAt, toolMode, toolCalls: calls.length, fallback, bridge, structuredOutput: soState, healed: !!structured?.healed, finishReason: cut }),
      ...effortMarks(ran),
    });
    return;
  }

  reserveBudget?.({ requested, chain, estArgs: { messages, maxTokens: body.max_tokens, maxCompletionTokens: body.max_completion_tokens }, tools });
  const events = await held(gateway.complete({ model: requested, messages, session: publicId, caller, signal: abortSignal(req, res), maxTokens: body.max_tokens, maxCompletionTokens: body.max_completion_tokens, temperature: body.temperature, includeReasoning: !!body.include_reasoning, scope, dataPolicies, tools, effort, harnessId: upstreamHarness, trace, holdSpend, onVirtual, onSkip: meta.onSkip }), holdMs);
  if (meta.virtual?.chosen && !res.headersSent) res.setHeader('x-keysmith-route', meta.virtual.chosen);
  if (res.headersSent) {
    // An HTTP leg is answering verbatim — its status, its headers, its bytes — and writes its
    // own usage row: what is left here is waiting for it to finish.
    meta.done = true;
    for await (const evt of events) void evt;
    return;
  }
  // A stream's headers go out before its answer is known: the mode is the engine running now.
  startSse(res, 'text/event-stream', out.mode ? { 'x-keysmith-mode': out.mode } : {});
  const face = new OpenaiChatStream(res, { id, model: requested, created, includeUsage: !!body.stream_options?.include_usage, legacy, keepaliveMs, lazy: !!tools });
  meta.face = face;
  out.face = face;
  face.open();
  let u = null;
  let uReason = null;
  let ran = null;
  let sid = null;
  let errMessage = null;
  let retries = 0;
  let cutAt = null;
  let toolMode = null;
  let fallback = null;
  let bridge = null;
  let leg = null;
  let upstreamId = null;
  let failedLegs = null;
  let finishReason = null;
  for await (const evt of events) {
    if (evt.type === 'relayed') {
      // An HTTP leg took the open stream over (relayLeg) and finished it, row and all.
      meta.done = true;
      return;
    } else if (evt.type === 'leg') {
      leg = evt.leg;
      meta.leg = leg;
    } else if (evt.type === 'upstream' && evt.upstreamId) {
      upstreamId = evt.upstreamId;
      meta.upstreamId = upstreamId;
    } else if (evt.type === 'failed_legs') {
      failedLegs = evt.failedLegs;
    } else if (evt.type === 'retry') {
      retries++;
    } else if (evt.type === 'cut') {
      cutAt = evt.tool;
    } else if (evt.type === 'reasoning') {
      face.reasoning(evt.text);
    } else if (evt.type === 'delta') {
      face.text(evt.text);
    } else if (evt.type === 'tool_call') {
      face.toolCall(faceCall(evt, 'openai'));
    } else if (evt.type === 'tool_mode') {
      [toolMode, fallback, bridge] = [evt.mode || null, evt.fallback || null, evt.bridge || null];
    } else if (evt.type === 'usage') {
      u = mergeUsage(u, evt.usage);
      meta.partialUsage = u;
    } else if (evt.type === 'usage_unknown') {
      uReason ||= evt.reason;
    } else if (evt.type === 'effort') {
      ran = evt;
    } else if (evt.type === 'session') {
      sid = evt.id;
    } else if (evt.type === 'error') {
      errMessage = redactSecrets(evt.message);
    } else if (evt.type === 'done') {
      finishReason = evt.finishReason || null;
      break;
    }
  }
  // Headers are already on the wire at this point, so the session id rides in the
  // closing chunk as an extra field — unknown keys are ignored by every client,
  // and `x-keysmith-session` is still set on non-streaming responses. An error the
  // engine reported after the answer began replaces that chunk with the error frame.
  face.finish({ usage: faceUsage(u, uReason), keysmith: sid ? { session: sid, resumed: !!publicId } : null, error: errMessage, finishReason });
  meta.done = true;
  record(usage, {
    model: requested,
    status: errMessage ? 'error' : 'ok',
    ms: Date.now() - t0,
    ...usageMarks(mergeFailedLegs(out.failed, failedLegs), u, uReason),
    stream: true,
    error: errMessage,
    client: req.headers['user-agent'],
    ...(leg ? { _leg: leg } : {}),
    ...(upstreamId ? { upstreamId } : {}),
    ...marks({ retries, cutAt, toolMode, toolCalls: face.calls, fallback, bridge, structuredOutput: structuredSpec ? 'unchecked' : null, finishReason: errMessage || face.calls ? null : cutReason(finishReason) }),
    ...effortMarks(ran),
  });
}

async function handleAnthropic(req, res, gateway, { usage, log, caller = '', holdMs = STREAM_HOLD_MS, keepaliveMs = KEEPALIVE_MS, scope = null, keyPolicy = null, holdSpend = null, reserveBudget = null, guard = 'off' }) {
  const { body, dataPolicies } = await readModelBody(req, res, { guard, route: '/v1/messages', gateway, scope, usage, keyPolicy });
  const messages = anthropicMessages(body);
  if (!messages.length) throw new LlmError('messages is empty', { status: 400 });
  const t0 = Date.now();
  const id = chatId();
  const stream = !!body.stream;
  const session = sessionFrom(req, body);
  const harnessId = extractHarnessId(req, body);
  const requested = resolveRequestedModel(gateway, body.model, { harnessId, backend: body.backend, scope });
  const upstreamHarness = dataPolicies.length ? null : upstreamHarnessId(gateway, requested, harnessId, scope);
  const trace = extractW3cTrace(req, res);
  const meta = track(res, requested, stream, t0, '/v1/messages');
  if (scope && !dataPolicies.length) meta.skipped = gateway.resolve(requested, { scope }).skipped;
  // Keysmith's count-only ceiling before reading tools; verbatim HTTP legs on the anthropic wire
  // have no per-leg cap, while engine legs check adapter.maxTools in tools/router.js.
  const offered = Array.isArray(body.tools) ? body.tools.length : 0;
  if (offered > MAX_TOOLS_HARD) {
    throw new LlmError(`this request offers ${offered} tools; keysmith accepts at most ${MAX_TOOLS_HARD} tools per request`, { status: 400, type: 'invalid_request_error' });
  }
  // The Messages API's effort: output_config.effort.
  const effort = requestEffort(body, 'anthropic');
  // Tools on this face reach a CLI leg with a toolMode through a tool engine, and an HTTP leg on
  // the anthropic wire verbatim (relayMessagesLeg below writes its answer: Claude Code's tools,
  // server tools and all, reach the Messages API as the client wrote them). A leg that can carry
  // neither is passed by; when no leg answered, only tool_choice none is answered in text, any
  // other with an error (gateway._toolWalk). `out` is what the relay and the stream share.
  const out = { mode: null, face: null };
  const spec = offered ? anthropicToolSpec(body) : null;
  const tools = offered ? { spec, messages: anthropicToolMessages(body), face: 'anthropic', state: out, caller, relay: (leg) => relayMessagesLeg(leg, { body, req, res, out, usage, log, t0, requested }) } : null;
  const chain = dataPolicies.length
    ? gateway.resolveLocalRoute(requested, { scope, dataPolicies, messages, hasTools: !!tools })
    : null;
  if (scope && chain) meta.skipped = chain.skipped;
  // A stream whose route has a leg that may relay opens lazily: until the answer has something,
  // the client has had SSE comments only, so the relay can still carry on in it.
  let relayable = false;
  if (tools) {
    try {
      relayable = (chain || gateway.resolve(requested, { scope })).some((l) => toolPath(l.adapter, spec, 'anthropic') === 'passthrough');
    } catch {}
  }
  const onVirtual = (v) => {
    meta.virtual = v;
    if (v?.skipped?.length) meta.skipped = v.skipped;
  };
  // The Messages API defaults to a single JSON reply; SSE only when asked.
  reserveBudget?.({ requested, chain, estArgs: { messages, maxTokens: body.max_tokens }, tools });
  if (!stream) {
    const { text, usage: u, usageReason, effort: ran, session: sid, retries, cutAt, toolCalls, toolMode, fallback, bridge, relayed, leg, upstreamId, failedLegs, virtual: vRoute, finishReason } = await gateway.collect({ model: requested, messages, session, caller, signal: abortSignal(req, res), maxTokens: body.max_tokens, scope, dataPolicies, tools, effort, harnessId: upstreamHarness, trace, holdSpend, onVirtual, onSkip: meta.onSkip });
    if (vRoute) onVirtual(vRoute);
    if (relayed) {
      // An anthropic-wire leg's answer went out verbatim, with its own usage row.
      meta.done = true;
      return;
    }
    const calls = toolCalls.map((c) => faceCall(c, 'anthropic'));
    if (toolMode) res.setHeader('x-keysmith-mode', toolMode);
    meta.done = true;
    // Session goes out as a header only: Anthropic clients schema-check the body.
    json(res, 200, anthropicMessage({ id, model: requested, text, usage: faceUsage(u, usageReason), toolCalls: calls, finishReason }), sid);
    record(usage, {
      model: requested,
      status: 'ok',
      ms: Date.now() - t0,
      ...usageMarks(mergeFailedLegs(out.failed, failedLegs), u, usageReason),
      stream: false,
      client: req.headers['user-agent'] || 'anthropic',
      via: '/v1/messages',
      ...(leg ? { _leg: leg } : {}),
      ...(upstreamId ? { upstreamId } : {}),
      ...marks({ retries, cutAt, toolMode, toolCalls: calls.length, fallback, bridge, finishReason: calls.length ? null : cutReason(finishReason) }),
      ...effortMarks(ran),
    });
    return;
  }
  const events = await held(gateway.complete({ model: requested, messages, session, caller, signal: abortSignal(req, res), maxTokens: body.max_tokens, scope, dataPolicies, tools, effort, harnessId: upstreamHarness, trace, holdSpend, onVirtual, onSkip: meta.onSkip }), holdMs);
  if (res.headersSent) {
    // An anthropic-wire leg is answering verbatim — its status, its headers, its bytes — and
    // writes its own usage row: what is left here is waiting for it to finish.
    meta.done = true;
    for await (const evt of events) void evt;
    return;
  }
  startSse(res, 'text/event-stream', out.mode ? { 'x-keysmith-mode': out.mode } : {});
  const face = new AnthropicStream(res, { id, model: requested, keepaliveMs, lazy: relayable });
  meta.face = face;
  out.face = face;
  face.open();
  // Headers are on the wire by now, so a streamed response cannot advertise the session
  // id — use stream=false (or /v1/chat/completions) when you need to continue a CLI thread.
  let u = null;
  let uReason = null;
  let ran = null;
  let errMessage = null;
  let retries = 0;
  let cutAt = null;
  let toolMode = null;
  let fallback = null;
  let bridge = null;
  let leg = null;
  let upstreamId = null;
  let failedLegs = null;
  let finishReason = null;
  for await (const evt of events) {
    if (evt.type === 'relayed') {
      // An anthropic-wire leg took the open stream over (relayMessagesLeg) and finished it, row and all.
      meta.done = true;
      return;
    }
    if (evt.type === 'leg') {
      leg = evt.leg;
      meta.leg = leg;
    } else if (evt.type === 'upstream' && evt.upstreamId) {
      upstreamId = evt.upstreamId;
      meta.upstreamId = upstreamId;
    } else if (evt.type === 'failed_legs') failedLegs = evt.failedLegs;
    else if (evt.type === 'retry') retries++;
    else if (evt.type === 'cut') cutAt = evt.tool;
    else if (evt.type === 'usage_unknown') uReason ||= evt.reason;
    else if (evt.type === 'effort') ran = evt;
    else if (evt.type === 'delta') face.text(evt.text);
    else if (evt.type === 'tool_call') face.toolCall(faceCall(evt, 'anthropic'));
    else if (evt.type === 'tool_mode') [toolMode, fallback, bridge] = [evt.mode || null, evt.fallback || null, evt.bridge || null];
    else if (evt.type === 'usage') {
      u = mergeUsage(u, evt.usage);
      meta.partialUsage = u;
    } else if (evt.type === 'error') errMessage = redactSecrets(evt.message); // written to the client below
    else if (evt.type === 'done') {
      finishReason = evt.finishReason || null;
      break;
    }
  }
  face.finish({ usage: faceUsage(u, uReason), error: errMessage, finishReason });
  meta.done = true;
  record(usage, {
    model: requested,
    status: errMessage ? 'error' : 'ok',
    ms: Date.now() - t0,
    ...usageMarks(mergeFailedLegs(out.failed, failedLegs), u, uReason),
    stream: true,
    error: errMessage,
    client: req.headers['user-agent'] || 'anthropic',
    via: '/v1/messages',
    ...(leg ? { _leg: leg } : {}),
    ...(upstreamId ? { upstreamId } : {}),
    ...marks({ retries, cutAt, toolMode, toolCalls: face.calls, fallback, bridge, finishReason: errMessage || face.calls ? null : cutReason(finishReason) }),
    ...effortMarks(ran),
  });
  void log;
}

async function handleCountTokens(req, res, gateway, { usage, scope = null, keyPolicy = null, guard = 'off' } = {}) {
  const { body, dataPolicies } = await readModelBody(req, res, { guard, route: '/v1/messages/count_tokens', gateway, scope, usage, keyPolicy });
  if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.model !== 'string' || !body.model.trim()) {
    throw new LlmError('missing or invalid "model" (expected non-empty string)', { status: 400, type: 'invalid_request_error' });
  }
  if (!Array.isArray(body.messages)) {
    throw new LlmError('missing or invalid "messages" (expected array)', { status: 400, type: 'invalid_request_error' });
  }
  const harnessId = extractHarnessId(req, body);
  const requested = resolveRequestedModel(gateway, body.model, { harnessId, backend: body.backend, scope });
  const legs = dataPolicies.length && gateway.isVirtualModel(requested)
    ? gateway.resolveLocalRoute(requested, { scope, messages: anthropicMessages(body), hasTools: !!body.tools?.length })
    : gateway.resolve(requested, { scope });

  const eligible = [];
  const skipped = [];
  for (const leg of legs) {
    const adapter = leg?.adapter;
    if (adapter?.kind === 'http' && adapter.wire === 'anthropic' && typeof adapter.rawCountTokens === 'function') {
      eligible.push(leg);
    } else {
      const target = leg?.target || (leg?.model ? `${adapter?.id}/${leg.model}` : adapter?.id || 'unknown');
      const why = adapter?.kind !== 'http' ? `${adapter?.kind || 'non-http'} adapter` : `${adapter?.wire || 'unknown'} wire`;
      skipped.push(`${target} (${why})`);
    }
  }
  if (!eligible.length) {
    throw new LlmError(
      `no leg of ${requested} can count tokens: count_tokens needs an HTTP source on the anthropic wire${skipped.length ? ` (skipped: ${skipped.join(', ')})` : ''}`,
      { status: 400, type: 'invalid_request_error' },
    );
  }

  const signal = abortSignal(req, res);
  let lastError = null;
  const chain = dataPolicies.length ? gateway.filterDataPolicy(eligible, dataPolicies) : eligible;
  for (const { adapter, model } of chain) {
    const closed = gateway.closedError(adapter);
    if (closed) {
      lastError ||= closed;
      continue;
    }
    try {
      const upstream = await adapter.rawCountTokens({ ...body, model }, { beta: req.headers['anthropic-beta'], signal });
      if (upstream.ok) {
        const buf = Buffer.from(await upstream.arrayBuffer());
        send(
          res,
          upstream.status,
          {
            'content-type': upstream.headers.get('content-type') || 'application/json',
            'x-keysmith-mode': 'passthrough',
          },
          buf,
        );
        return;
      }
      const errText = await upstream.text().catch(() => '');
      const err = upstreamError(adapter.id, upstream, errText, { keepStatus: true });
      if (upstream.status >= 400 && upstream.status < 500) throw err;
      lastError = err;
    } catch (e) {
      if (signal.aborted) {
        throw new LlmError('client disconnected', { status: 499, type: 'upstream_error', provider: adapter.id });
      }
      if (e instanceof LlmError && e.status >= 400 && e.status < 500) throw e;
      lastError = e instanceof LlmError
        ? e
        : new LlmError(`${adapter.id}: ${e?.message || String(e)}`, {
            status: e?.name === 'TimeoutError' || e?.code === 'ETIMEDOUT' ? 504 : 502,
            type: 'upstream_error',
            provider: adapter.id,
          });
    }
  }
  throw lastError || new LlmError(`no anthropic-wire leg of ${requested} answered count_tokens`, { status: 502, type: 'upstream_error' });
}

async function handleResponses(req, res, gateway, { usage, log, caller = '', holdMs = STREAM_HOLD_MS, keepaliveMs = KEEPALIVE_MS, scope = null, keyPolicy = null, responseStore = null, idempotencyStore = null, holdSpend = null, reserveBudget = null, guard = 'off', structuredOutput = null }) {
  const { body, dataPolicies } = await readModelBody(req, res, { guard, route: '/v1/responses', gateway, scope, usage, keyPolicy });
  const trace = extractW3cTrace(req, res);

  // UHP Idempotency-Key deduplication & conflict detection (409 on payload mismatch).
  const idemKey = extractIdempotencyKey(req, body);
  const idemHash = idemKey ? hashResponsesPayload(body, dataPolicies) : null;
  const existing = idemKey ? idempotencyStore?.get(caller, idemKey) : null;
  if (existing && existing.hash !== idemHash) {
    throw new LlmError('Idempotency-Key was already used with a different request payload', { status: 409, type: 'idempotency_conflict' });
  }
  const replay = !body.stream && existing?.response;
  if (replay && !dataPolicies.length) {
    res.setHeader('Idempotency-Replayed', 'true');
    return json(res, existing.status || 200, existing.response, existing.session);
  }

  // Resolve stored response state when `previous_response_id` names a response that was stored
  // (`store !== false` on the turn that created it). If the previous turn passed `store: false`
  // (as in stateless Responses clients) or the ID is unknown, `prev` is null and `effectiveBody`
  // retains `previous_response_id` so `responsesStateRefusal` refuses it with a 400.
  let effectiveBody = body;
  let prev = null;
  if (typeof body.previous_response_id === 'string' && body.previous_response_id && responseStore) {
    prev = responseStore.get(body.previous_response_id, caller);
    if (prev) {
      const nextItems = [...(prev.inputItems || []), ...(prev.response?.output || []), ...normalizeResponsesInput(body.input)];
      effectiveBody = {
        ...body,
        model: body.model || prev.model,
        instructions: body.instructions ?? prev.instructions ?? undefined,
        previous_response_id: undefined,
        input: nextItems,
      };
    }
  }

  const stateless = responsesStateRefusal(effectiveBody);
  if (stateless) throw new LlmError(stateless, { status: 400, type: 'invalid_request_error' });
  const messages = responsesMessages(effectiveBody);
  if (!messages.length) throw new LlmError('input is empty', { status: 400 });
  const t0 = Date.now();
  const id = chatId('resp');
  const created = Math.floor(t0 / 1000);
  const stream = !!effectiveBody.stream;
  const session = sessionFrom(req, effectiveBody) || prev?.session || null;
  const harnessId = extractHarnessId(req, effectiveBody) || prev?.harnessId || null;
  const requestedModel = resolveRequestedModel(gateway, effectiveBody.model, { harnessId, backend: effectiveBody.backend, scope });
  const upstreamHarness = dataPolicies.length ? null : upstreamHarnessId(gateway, requestedModel, harnessId, scope);
  effectiveBody = { ...effectiveBody, model: requestedModel };

  const meta = track(res, requestedModel, stream, t0, '/v1/responses');
  if (scope && !dataPolicies.length) meta.skipped = gateway.resolve(requestedModel, { scope }).skipped;
  // Keysmith's count-only ceiling before reading tools; engine legs check adapter.maxTools in tools/router.js.
  const offered = responsesToolCount(effectiveBody);
  if (offered > MAX_TOOLS_HARD) {
    throw new LlmError(`this request offers ${offered} tools; keysmith accepts at most ${MAX_TOOLS_HARD} tools per request`, { status: 400, type: 'invalid_request_error' });
  }
  const chain = dataPolicies.length
    ? gateway.resolveLocalRoute(requestedModel, { scope, dataPolicies, messages, hasTools: offered > 0 })
    : null;
  if (scope && chain) meta.skipped = chain.skipped;
  if (replay) {
    res.setHeader('Idempotency-Replayed', 'true');
    return json(res, existing.status || 200, existing.response, existing.session);
  }
  // The Responses API's effort: reasoning.effort (reasoning_effort read too, as on the chat face).
  const effort = requestEffort(effectiveBody, 'openai');
  const shouldStore = body.store !== false;
  const onStore = (respObj, sid) => {
    if (prev && body.previous_response_id) {
      respObj.previous_response_id = body.previous_response_id;
    }
    if (shouldStore && responseStore && respObj?.id) {
      responseStore.set(respObj.id, {
        response: respObj,
        inputItems: normalizeResponsesInput(effectiveBody.input),
        instructions: effectiveBody.instructions || null,
        model: requestedModel,
        session: sid || session || null,
        harnessId,
        caller,
      });
    }
    if (idemKey && idempotencyStore) {
      idempotencyStore.set(caller, idemKey, { hash: idemHash, response: respObj, session: sid || null, status: 200 });
    }
  };

  reserveBudget?.({
    requested: requestedModel,
    chain,
    estArgs: { messages, maxTokens: effectiveBody.max_tokens, maxOutputTokens: effectiveBody.max_output_tokens },
    tools: offered ? { spec: responsesToolSpec(effectiveBody), messages: responsesToolMessages(effectiveBody) } : null,
  });

  if (offered) {
    return await responsesWithTools(req, res, gateway, effectiveBody, {
      usage,
      caller,
      holdMs,
      keepaliveMs,
      scope,
      dataPolicies,
      id,
      created,
      stream,
      session,
      meta,
      t0,
      effort,
      harnessId: upstreamHarness,
      trace,
      onStore,
      holdSpend,
    });
  }
  const structuredSpec = structuredOutput?.enabled ? extractResponseFormatSpec(effectiveBody, 'responses') : null;
  const onVirtual = (v) => {
    meta.virtual = v;
    if (v?.skipped?.length) meta.skipped = v.skipped;
  };
  if (!stream) {
    const { text, usage: u, usageReason, effort: ran, session: sid, retries, cutAt, toolCalls, leg, upstreamId, structured, failedLegs, virtual: vRoute, finishReason } = await gateway.collect({ model: requestedModel, messages, session, caller, signal: abortSignal(req, res), maxTokens: effectiveBody.max_tokens, maxOutputTokens: effectiveBody.max_output_tokens, scope, dataPolicies, effort, harnessId: upstreamHarness, trace, holdSpend, ...(structuredSpec ? { structured: structuredSpec } : {}), onVirtual, onSkip: meta.onSkip });
    if (vRoute) onVirtual(vRoute);
    if (toolCalls.length) throw noResponsesToolCalls();
    meta.done = true;
    const payload = responsesResult({ id, model: requestedModel, text, usage: faceUsage(u, usageReason), created, finishReason });
    onStore(payload, sid);
    json(res, 200, payload, sid);
    const soState = structured ? (structured.healed ? 'healed' : 'valid') : null;
    record(usage, {
      model: requestedModel,
      status: 'ok',
      ms: Date.now() - t0,
      ...usageMarks(failedLegs, u, usageReason),
      stream: false,
      client: req.headers['user-agent'],
      via: '/v1/responses',
      ...(leg ? { _leg: leg } : {}),
      ...(upstreamId ? { upstreamId } : {}),
      ...marks({ retries, cutAt, structuredOutput: soState, healed: !!structured?.healed, finishReason: cutReason(finishReason) }),
      ...effortMarks(ran),
    });
    return;
  }
  const events = await held(gateway.complete({ model: requestedModel, messages, session, caller, signal: abortSignal(req, res), maxTokens: effectiveBody.max_tokens, maxOutputTokens: effectiveBody.max_output_tokens, scope, dataPolicies, effort, harnessId: upstreamHarness, trace, holdSpend, onVirtual, onSkip: meta.onSkip }), holdMs);
  startSse(res, 'text/event-stream');
  // The same writer as the tool faces: created_at on every response object, a sequence_number on
  // every event, the message item closed before response.completed, and a failure that is an
  // `error` event and response.failed — never a response.completed after it.
  const face = new ResponsesStream(res, { id, model: requestedModel, created, request: effectiveBody, keepaliveMs });
  meta.face = face;
  face.open();
  let full = '';
  let finishReason = null;
  let u = null;
  let uReason = null;
  let ran = null;
  let sid = null;
  let errMessage = null;
  let retries = 0;
  let cutAt = null;
  let leg = null;
  let upstreamId = null;
  let failedLegs = null;
  for await (const evt of events) {
    if (evt.type === 'leg') {
      leg = evt.leg;
      meta.leg = leg;
    } else if (evt.type === 'upstream' && evt.upstreamId) {
      upstreamId = evt.upstreamId;
      meta.upstreamId = upstreamId;
    } else if (evt.type === 'failed_legs') failedLegs = evt.failedLegs;
    else if (evt.type === 'retry') retries++;
    else if (evt.type === 'cut') cutAt = evt.tool;
    else if (evt.type === 'usage_unknown') uReason ||= evt.reason;
    else if (evt.type === 'effort') ran = evt;
    else if (evt.type === 'session') sid = evt.id;
    else if (evt.type === 'delta') {
      full += evt.text;
      face.text(evt.text);
    } else if (evt.type === 'tool_call') throw noResponsesToolCalls();
    else if (evt.type === 'usage') {
      u = mergeUsage(u, evt.usage);
      meta.partialUsage = u;
    } else if (evt.type === 'error') errMessage = redactSecrets(evt.message); // written to the client below
    else if (evt.type === 'done') {
      finishReason = evt.finishReason || null;
      break;
    }
  }
  if (!errMessage) onStore(responsesResult({ id, model: requestedModel, text: full, usage: faceUsage(u, uReason), created, finishReason }), sid);
  face.finish({ usage: faceUsage(u, uReason), error: errMessage, finishReason });
  meta.done = true;
  record(usage, {
    model: requestedModel,
    status: errMessage ? 'error' : 'ok',
    ms: Date.now() - t0,
    ...usageMarks(failedLegs, u, uReason),
    stream: true,
    error: errMessage,
    client: req.headers['user-agent'],
    via: '/v1/responses',
    ...(leg ? { _leg: leg } : {}),
    ...(upstreamId ? { upstreamId } : {}),
    ...marks({ retries, cutAt, structuredOutput: structuredSpec ? 'unchecked' : null, finishReason: errMessage ? null : cutReason(finishReason) }),
    ...effortMarks(ran),
  });
  void log;
}

/**
 * A Responses request that offers tools (design U12): its route walked for a leg that takes them
 * (gateway._toolRoute), the answer written by the Responses tool face — function_call items, or
 * text — streamed or not, with the usage row of the other faces (toolMode, toolCalls, fallback,
 * the bridge's session).
 */
async function responsesWithTools(req, res, gateway, body, { usage, caller, holdMs, keepaliveMs, scope, dataPolicies, id, created, stream, session, meta, t0, effort = null, harnessId = null, trace = null, onStore = null, holdSpend = null }) {
  const upstreamHarness = dataPolicies.length ? null : upstreamHarnessId(gateway, body.model, harnessId, scope);
  const out = { mode: null };
  const tools = { spec: responsesToolSpec(body), messages: responsesToolMessages(body), face: 'responses', state: out, caller, relay: null };
  const messages = responsesMessages(body);
  const request = { tools: body.tools, tool_choice: body.tool_choice, parallel_tool_calls: body.parallel_tool_calls };
  const onVirtual = (v) => {
    meta.virtual = v;
    if (v?.skipped?.length) meta.skipped = v.skipped;
  };
  if (!stream) {
    const { text, usage: u, usageReason, effort: ran, session: sid, retries, cutAt, toolCalls, toolMode, fallback, bridge, leg, upstreamId, failedLegs, virtual: vRoute, finishReason } = await gateway.collect({ model: body.model, messages, session, caller, signal: abortSignal(req, res), maxTokens: body.max_tokens, maxOutputTokens: body.max_output_tokens, scope, dataPolicies, tools, effort, harnessId: upstreamHarness, trace, holdSpend, onVirtual, onSkip: meta.onSkip });
    if (vRoute) onVirtual(vRoute);
    const calls = toolCalls.map((c) => faceCall(c, 'responses'));
    const payload = responsesBody({ id, model: body.model, created, text, usage: faceUsage(u, usageReason), toolCalls: calls, request, finishReason });
    if (toolMode) res.setHeader('x-keysmith-mode', toolMode);
    onStore?.(payload, sid);
    meta.done = true;
    json(res, 200, payload, sid);
    record(usage, {
      model: body.model,
      status: 'ok',
      ms: Date.now() - t0,
      ...usageMarks(mergeFailedLegs(out.failed, failedLegs), u, usageReason),
      stream: false,
      client: req.headers['user-agent'],
      via: '/v1/responses',
      ...(leg ? { _leg: leg } : {}),
      ...(upstreamId ? { upstreamId } : {}),
      ...marks({ retries, cutAt, toolMode, toolCalls: calls.length, fallback, bridge, finishReason: calls.length ? null : cutReason(finishReason) }),
      ...effortMarks(ran),
    });
    return;
  }
  const events = await held(gateway.complete({ model: body.model, messages, session, caller, signal: abortSignal(req, res), maxTokens: body.max_tokens, maxOutputTokens: body.max_output_tokens, scope, dataPolicies, tools, effort, harnessId: upstreamHarness, trace, holdSpend, onVirtual, onSkip: meta.onSkip }), holdMs);
  startSse(res, 'text/event-stream', out.mode ? { 'x-keysmith-mode': out.mode } : {});
  const face = new ResponsesStream(res, { id, model: body.model, created, request, keepaliveMs });
  meta.face = face;
  face.open();
  let u = null;
  let uReason = null;
  let ran = null;
  let sid = null;
  let errMessage = null;
  let retries = 0;
  let cutAt = null;
  let toolMode = null;
  let fallback = null;
  let bridge = null;
  let leg = null;
  let upstreamId = null;
  let failedLegs = null;
  let finishReason = null;
  for await (const evt of events) {
    if (evt.type === 'leg') leg = evt.leg;
    else if (evt.type === 'upstream' && evt.upstreamId) upstreamId = evt.upstreamId;
    else if (evt.type === 'failed_legs') failedLegs = evt.failedLegs;
    else if (evt.type === 'retry') retries++;
    else if (evt.type === 'cut') cutAt = evt.tool;
    else if (evt.type === 'usage_unknown') uReason ||= evt.reason;
    else if (evt.type === 'effort') ran = evt;
    else if (evt.type === 'session') sid = evt.id;
    else if (evt.type === 'delta') face.text(evt.text);
    else if (evt.type === 'tool_call') face.toolCall(faceCall(evt, 'responses'));
    else if (evt.type === 'tool_mode') [toolMode, fallback, bridge] = [evt.mode || null, evt.fallback || null, evt.bridge || null];
    else if (evt.type === 'usage') u = mergeUsage(u, evt.usage);
    else if (evt.type === 'error') errMessage = redactSecrets(evt.message); // written to the client below
    else if (evt.type === 'done') {
      finishReason = evt.finishReason || null;
      break;
    }
  }
  face.finish({ usage: faceUsage(u, uReason), error: errMessage, finishReason });
  if (!errMessage && onStore) onStore(face.final, sid);
  meta.done = true;
  record(usage, {
    model: body.model,
    status: errMessage ? 'error' : 'ok',
    ms: Date.now() - t0,
    ...usageMarks(mergeFailedLegs(out.failed, failedLegs), u, uReason),
    stream: true,
    error: errMessage,
    client: req.headers['user-agent'],
    via: '/v1/responses',
    ...(leg ? { _leg: leg } : {}),
    ...(upstreamId ? { upstreamId } : {}),
    ...marks({ retries, cutAt, toolMode, toolCalls: face.calls, fallback, bridge, finishReason: errMessage || face.calls ? null : cutReason(finishReason) }),
    ...effortMarks(ran),
  });
}

/**
 * A Responses request that offers no tools never gets a call: no engine answers it with one. Should
 * one come all the same, it fails out loud — dropping it would hand the client an empty answer that
 * looks finished.
 */
function noResponsesToolCalls() {
  return new LlmError('this answer is a tool call, and the request offered no tools', { status: 502 });
}

async function handleEmbeddings(req, res, gateway, { usage, scope = null, keyPolicy = null, holdSpend = null, reserveBudget = null, guard = 'off' } = {}) {
  const { body, dataPolicies } = await readModelBody(req, res, { guard, route: '/v1/embeddings', gateway, scope, usage, keyPolicy });
  const t0 = Date.now();
  const meta = track(res, body.model, false, t0, '/v1/embeddings');
  const slash = String(body.model || '').indexOf('/');
  const adapterId = slash < 0 ? body.model : body.model.slice(0, slash);
  const upstreamModel = slash < 0 ? '' : body.model.slice(slash + 1);
  // Embeddings go straight to an adapter, past resolve(): the key's scope is checked here, the
  // same way, before the adapter is even looked up.
  if (scope && typeof body.model === 'string' && body.model) {
    // As named and as modelMap would map it — and an embedding with no model part goes up with
    // none (never the adapter's defaultModel), so that is what the scope decides.
    const d = upstreamModel ? gateway.checkTarget(adapterId, upstreamModel, scope) : targetDecision(scope, adapterId, ['']);
    if (!d.ok) throw scopeError(d.reason, adapterId);
  }
  const adapter = gateway.adapters.get(adapterId);
  if (!adapter || adapter.kind !== 'http') throw new LlmError('embeddings need an HTTP adapter', { status: 400 });
  if (adapter.disabled) throw new LlmError(`adapter "${adapterId}" is disabled`, { status: 503, provider: adapterId });
  const closed = gateway.closedError(adapter);
  if (closed) throw closed;
  if (!dataPolicyAllows(gateway.cfg, adapterId, dataPolicies)) throw dataPolicyRefusal();
  // One modelMap rewrite. Scope, spend and the usage row keep the name the client sent.
  const sent = adapter.upstreamModel(upstreamModel);
  adapter.assertModelAllowed(upstreamModel, sent);
  const tokens = typeof gateway.estimateTokens === 'function'
    ? gateway.estimateTokens(adapter, upstreamModel, { input: body.input, maxTokens: 0 })
    : { inputTokens: 16, outputTokens: 0 };
  reserveBudget?.({ adapter, upstreamModel, tokens });
  const releaseSpend = gateway.reserveSpend(adapter, upstreamModel, scope, tokens);
  if (typeof holdSpend === 'function') holdSpend(releaseSpend);
  let r;
  let text;
  try {
    // The same door as the other routes: the catalogue admits embeddings (and may refuse them
    // locally), and its 429/cooldown only holds a source that names catalogue limits.
    r = await adapter._meteredFetch(`${adapter.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...adapter.authHeaders(), ...adapter.headers },
      body: JSON.stringify({ ...body, model: sent }),
      signal: AbortSignal.timeout(adapter.timeoutMs),
    }, { cooldownNeedsLimits: true });
    noteRateLimits(adapterId, sent || upstreamModel || null, r.headers, { status: r.status });
    text = await r.text();
  } catch (e) {
    releaseSpend();
    throw e;
  }
  const upstreamId = upstreamIdFromHeaders(r.headers);
  if (!r.ok) {
    gateway._noteAccountRefusal(adapter, {
      accountRefusal: isAccountRefusal(r.status, text),
      upstreamStatus: r.status,
      retryAfter: r.headers?.get?.('retry-after'),
    });
  }
  const embUsage = r.ok ? extractEmbeddingsUsage(text) : undefined;
  meta.done = true;
  res.writeHead(r.status, { 'content-type': 'application/json' });
  // A refusal is the provider's error body, which can quote the key it refused; vectors are
  // passed on as they came.
  res.end(r.ok ? text : redactSecrets(text));
  try {
    record(usage, {
      model: body.model,
      status: r.ok ? 'ok' : 'error',
      ms: Date.now() - t0,
      ...(embUsage?.unknown ? { usage: null, usageReason: embUsage.unknown } : embUsage ? { usage: embUsage } : {}),
      stream: false,
      client: req.headers['user-agent'],
      via: '/v1/embeddings',
      _leg: legMetaOf(adapter, upstreamModel),
      ...(upstreamId ? { upstreamId } : {}),
      ...(r.ok ? {} : { error: `${adapterId} ${r.status}` }),
    });
  } finally {
    releaseSpend();
  }
}

function hasOpenaiToolHistory(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  return messages.some((m) => (Array.isArray(m?.tool_calls) && m.tool_calls.length > 0) || m?.role === 'tool');
}

function extractEmbeddingsUsage(rawText) {
  if (!rawText) return undefined;
  try {
    const parsed = JSON.parse(rawText);
    const raw = parsed?.usage;
    if (!raw || typeof raw !== 'object') return undefined;
    if (raw.keysmith_usage === 'unknown') {
      return { unknown: typeof raw.reason === 'string' && raw.reason ? raw.reason : 'upstream reported unknown token counts' };
    }
    const rawInput = raw.prompt_tokens ?? raw.input_tokens ?? raw.input ?? raw.total_tokens;
    const cacheRead = raw.prompt_tokens_details?.cached_tokens || raw.cached_tokens || raw.cache_read_input_tokens || raw.cacheRead || 0;
    const cacheWrite = raw.prompt_tokens_details?.cache_creation_tokens || raw.cache_creation_input_tokens || raw.cacheWrite || 0;
    const output = raw.completion_tokens ?? raw.output_tokens ?? raw.output ?? 0;
    if (![rawInput, cacheRead, cacheWrite, output].some((v) => typeof v === 'number' && Number.isFinite(v))) {
      return undefined;
    }
    const input =
      raw.prompt_tokens != null
        ? Math.max(0, Number(raw.prompt_tokens) || 0)
        : Math.max(
            0,
            (Number(rawInput) || 0) +
              (raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null ? (Number(cacheRead) || 0) + (Number(cacheWrite) || 0) : 0),
          );
    return {
      input,
      output: Number(output) || 0,
      cacheRead: Number(cacheRead) || 0,
      cacheWrite: Number(cacheWrite) || 0,
    };
  } catch {
    return undefined;
  }
}

/**
 * The end of a relayed answer that broke after it began. When our own limit cut a stream, its last
 * frame says so in the wire's own form, as a translated answer's does, so a client raises instead
 * of taking the part it got for the whole. The blank line first ends a frame cut in the middle.
 */
function endBrokenRelay(res, e, { sse, anthropic = false }) {
  if (sse && e?.limit) {
    const error = { message: `keysmith: ${redactSecrets(e.message)}`, type: anthropic ? 'api_error' : 'upstream_error' };
    res.write(anthropic ? `\n\nevent: error\ndata: ${JSON.stringify({ type: 'error', error })}\n\n` : `\n\ndata: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`);
  }
  res.end();
}

/** Whether a relayed stream already carried its wire's last event (`[DONE]`, `message_stop`). */
function relayEnded(rawText, anthropic = false) {
  const last = anthropic ? /(^|\n)data:[^\n]*"type"\s*:\s*"message_stop"[^\n]*\s*$/ : /(^|\n)data:\s*\[DONE\]\s*$/;
  return last.test(rawText.slice(-2000));
}

/** The chunks of a relayed body. What breaks once `ended()` is true broke nothing of the answer. */
async function* relayChunks(body, ended) {
  try {
    yield* body;
  } catch (e) {
    if (!ended()) throw e;
  }
}

/**
 * The signal of a relay's client going away. One that left before this leg's turn came throws
 * here: its `close` event is past, and the upstream would be asked, and paid, for nobody.
 */
function clientGone(res) {
  if (res.destroyed) throw new Error('client disconnected');
  const gone = new AbortController();
  res.once('close', () => {
    if (!res.writableEnded) gone.abort(new Error('client disconnected'));
  });
  return gone.signal;
}

/**
 * One HTTP leg of a tool request's route: the client's body to the upstream, byte for byte both
 * ways (gateway._toolRoute calls it, in the route's order). `true` once the upstream's answer —
 * or a broken one — went out; a refusal before that is thrown, and the route moves on.
 *
 * A streamed request's headers may already be out when the walk gets here (held(): an earlier
 * leg, a CLI working on its answer, took longer than limits.streamHoldMs). As long as the client
 * has had SSE comments only, an upstream that answers in SSE carries on in that stream; once the
 * face wrote a frame of its own, this leg cannot answer, and the route moves on — without asking
 * the upstream, whose answer could not go out (a request spent for nothing, on a quota of ~20 a
 * day for some models).
 */
async function relayLeg({ adapter, model }, { body, req, res, out, usage, log, t0, caller = '', requested }) {
  if (res.headersSent && (!out.face || out.face.wroteData)) throw cannotRelay(adapter.id, 'with another leg\'s frames in it');
  // Running from here: a stream whose hold ends while the upstream is asked opens as passthrough,
  // and its answer carries on in it. After a refusal the next leg names its own engine, and a
  // plain completion none (gateway._toolRoute).
  out.mode = 'passthrough';
  const safeBody = pickChatRelayFields(body);
  const clientAskedUsage = !!safeBody?.stream_options?.include_usage;
  const streamUsageAllowed = adapter.streamUsage !== false;
  const addedIncludeUsage = !!safeBody?.stream && !clientAskedUsage && streamUsageAllowed;
  const upstreamBody = addedIncludeUsage
    ? {
        ...safeBody,
        model,
        stream_options: {
          ...(safeBody.stream_options && typeof safeBody.stream_options === 'object' ? safeBody.stream_options : {}),
          include_usage: true,
        },
      }
    : { ...safeBody, model };
  // A client that goes away mid-answer stops the upstream's too: an answer nobody reads is
  // still paid for to its last token.
  const gone = clientGone(res);
  const upstream = await adapter.rawChat(upstreamBody, { caller, signal: gone });
  if (!upstream.ok) {
    const t = await upstream.text().catch(() => '');
    throw upstreamError(adapter.id, upstream, t, { keepStatus: true });
  }
  const sse = /text\/event-stream/i.test(upstream.headers.get('content-type') || '');
  if (res.headersSent) {
    // The hold ended while the upstream was asked: its answer carries on in the open stream,
    // when it is SSE (and the face, lazy, still wrote nothing but comments).
    if (!sse || !out.face || out.face.wroteData) {
      await upstream.body?.cancel?.().catch(() => {});
      throw cannotRelay(adapter.id, sse ? 'with another leg\'s frames in it' : 'and the upstream answered without SSE');
    }
    out.face.detach();
  } else {
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'text/event-stream', 'x-keysmith-mode': 'passthrough' });
  }
  // This row is the request's only one: the retries of a tool leg that failed before it are counted here.
  const retries = (out.failed || []).reduce((n, f) => n + (f.retries || 0), 0);
  const upstreamId = upstreamIdFromHeaders(upstream.headers);
  const leg = legMetaOf(adapter, model);
  const decoder = new TextDecoder();
  let rawText = '';
  let sseBuf = '';
  let answered = false;
  const flushSseEvents = (final = false) => {
    while (true) {
      const m = sseBuf.match(/\r?\n\r?\n/);
      if (!m) break;
      const boundary = m.index + m[0].length;
      const eventBlock = sseBuf.slice(0, boundary);
      sseBuf = sseBuf.slice(boundary);
      const outBlock = stripInjectedUsageSseEvent(eventBlock);
      if (outBlock !== null) {
        res.write(outBlock);
      }
    }
    if (final && sseBuf) {
      const outBlock = stripInjectedUsageSseEvent(sseBuf);
      if (outBlock !== null) {
        res.write(outBlock);
      }
      sseBuf = '';
    }
  };
  const uReason = body?.stream && !streamUsageAllowed ? `${adapter.id} has streamUsage false: streamed relay requests no usage from the upstream` : null;
  try {
    for await (const chunk of relayChunks(upstream.body, () => sse && relayEnded(rawText))) {
      if (!answered) answered = true;
      const str = decoder.decode(chunk, { stream: true });
      rawText += str;
      if (addedIncludeUsage && sse) {
        sseBuf += str;
        flushSseEvents(false);
      } else {
        res.write(chunk);
      }
    }
    const tailStr = decoder.decode();
    rawText += tailStr;
    if (addedIncludeUsage && sse) {
      sseBuf += tailStr;
      flushSseEvents(true);
    }
  } catch (e) {
    // Part of the answer is out: it is the answer, broken, and no other leg is asked.
    log(`passthrough via ${adapter.id} failed after it had started answering: ${e.message}`);
    if (addedIncludeUsage && sse && sseBuf) {
      try { flushSseEvents(true); } catch {}
    }
    endBrokenRelay(res, e, { sse });
    const u = extractRelayedUsage(rawText);
    const relayedReason = u?.unknown || uReason;
    const effectiveU = u?.unknown ? null : u;
    const row = {
      model: requested,
      ms: Date.now() - t0,
      stream: !!body.stream,
      via: 'passthrough',
      client: req.headers['user-agent'],
      toolMode: 'passthrough',
      _leg: leg,
      ...(upstreamId ? { upstreamId } : {}),
      ...usageMarks(out.failed, effectiveU ?? (relayedReason ? null : undefined), relayedReason),
      ...marks({ retries }),
    };
    record(usage, { ...row, status: 'error', ...(answered ? { answered: true } : {}), error: redactSecrets(e.message || String(e)) });
    return 'broken';
  }
  res.end();
  const u = extractRelayedUsage(rawText);
  const relayedReason = u?.unknown || uReason;
  const effectiveU = u?.unknown ? null : u;
  const row = {
    model: requested,
    ms: Date.now() - t0,
    stream: !!body.stream,
    via: 'passthrough',
    client: req.headers['user-agent'],
    toolMode: 'passthrough',
    _leg: leg,
    ...(upstreamId ? { upstreamId } : {}),
    ...usageMarks(out.failed, effectiveU ?? (relayedReason ? null : undefined), relayedReason),
    ...marks({ retries }),
  };
  // A provider can answer 200 and then put its error inside the stream: the row says so.
  const relayedError = extractRelayedError(rawText);
  record(usage, relayedError ? { ...row, status: 'error', answered: true, error: relayedError } : { ...row, status: 'ok' });
  return relayedError ? 'broken' : true;
}

/**
 * The Messages face's verbatim relay: a request that offers tools, on a leg on the anthropic wire
 * (an Anthropic API key, its clones). The client's body goes up as it is (the Messages API's
 * fields, the leg's model id, the adapter's credential, the client's `anthropic-beta` features),
 * and the upstream's answer comes back as it is — its status, its SSE or JSON, its usage, which
 * the usage row is read from. Like relayLeg: a refusal before anything went out (a 429, a 529, a
 * 400) hands the request to the next leg; once bytes went out, the answer is this leg's, broken
 * or not. A stream whose headers already went out (held(): a slower leg before it) carries on
 * only while the face wrote SSE comments alone (AnthropicStream lazy), never after a frame of its own.
 */
async function relayMessagesLeg({ adapter, model }, { body, req, res, out, usage, log, t0, requested }) {
  if (res.headersSent && (!out.face || out.face.wroteData)) throw cannotRelay(adapter.id, 'with another leg\'s frames in it');
  out.mode = 'passthrough';
  // A client that goes away mid-answer stops the upstream's too: on an API key, an answer nobody
  // reads is still paid for to its last token.
  const gone = clientGone(res);
  const upstream = await adapter.rawMessages({ ...body, model }, { beta: req.headers['anthropic-beta'], signal: gone });
  if (!upstream.ok) {
    const t = await upstream.text().catch(() => '');
    throw upstreamError(adapter.id, upstream, t, { keepStatus: true });
  }
  const sse = /text\/event-stream/i.test(upstream.headers.get('content-type') || '');
  if (res.headersSent) {
    if (!sse || !out.face || out.face.wroteData) {
      await upstream.body?.cancel?.().catch(() => {});
      throw cannotRelay(adapter.id, sse ? 'with another leg\'s frames in it' : 'and the upstream answered without SSE');
    }
    out.face.detach();
  } else {
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || (body?.stream ? 'text/event-stream' : 'application/json'), 'x-keysmith-mode': 'passthrough' });
  }
  const retries = (out.failed || []).reduce((n, f) => n + (f.retries || 0), 0);
  const upstreamId = upstreamIdFromHeaders(upstream.headers);
  const leg = legMetaOf(adapter, model);
  const decoder = new TextDecoder();
  let rawText = '';
  let answered = false;
  const row = (status, extra = {}) => {
    const u = extractRelayedUsage(rawText);
    const effectiveU = u?.unknown ? null : u;
    record(usage, {
      model: requested,
      status,
      ms: Date.now() - t0,
      stream: !!body?.stream,
      via: 'passthrough',
      client: req.headers['user-agent'] || 'anthropic',
      toolMode: 'passthrough',
      _leg: leg,
      ...(upstreamId ? { upstreamId } : {}),
      ...usageMarks(out.failed, effectiveU, effectiveU ? null : (u?.unknown || null)),
      ...marks({ retries }),
      ...extra,
    });
  };
  try {
    for await (const chunk of relayChunks(upstream.body, () => sse && relayEnded(rawText, true))) {
      if (!answered) answered = true;
      rawText += decoder.decode(chunk, { stream: true });
      res.write(chunk);
    }
    rawText += decoder.decode();
  } catch (e) {
    // Part of the answer is out: it is the answer, broken, and no other leg is asked.
    log(`passthrough via ${adapter.id} failed after it had started answering: ${e.message}`);
    endBrokenRelay(res, e, { sse, anthropic: true });
    row('error', { ...(answered ? { answered: true } : {}), error: redactSecrets(e.message || String(e)) });
    return 'broken';
  }
  res.end();
  // A provider can answer 200 and then send an `error` event inside the stream: the row says so.
  const relayedError = extractRelayedError(rawText);
  if (relayedError) row('error', { answered: true, error: relayedError });
  else row('ok');
  return relayedError ? 'broken' : true;
}

/**
 * Strip an injected `usage` field from an SSE event block when the client did not ask for
 * `stream_options.include_usage`: drops the chunk completely when nothing else is left in it
 * (empty `choices`), or removes the `usage` member and keeps the chunk when it carries content,
 * tool calls, or `finish_reason`.
 */
const CHUNK_ENVELOPE_KEYS = new Set(['id', 'object', 'created', 'model', 'system_fingerprint', 'service_tier', 'choices']);
const CHUNK_PADDING_KEYS = new Set(['obfuscation']);

/**
 * Strip `usage` injected by keysmith's own `stream_options.include_usage` from an SSE event block
 * before forwarding to a client that did not ask for it: removes the `usage` member (`null`
 * included) from every chunk, and drops the chunk when, after removing `usage`, nothing is left
 * but envelope keys (`CHUNK_ENVELOPE_KEYS`, with empty `choices`) and allowed padding keys
 * (`CHUNK_PADDING_KEYS`: `obfuscation`). A `choices: []` chunk carrying any other payload field
 * (such as `prompt_filter_results`) is kept without `usage`.
 */
function stripInjectedUsageSseEvent(eventBlock) {
  const trailingMatch = eventBlock.match(/(\r?\n\r?\n|\r?\n)$/);
  const trailing = trailingMatch ? trailingMatch[1] : '';
  const bodyPart = trailing ? eventBlock.slice(0, -trailing.length) : eventBlock;
  const lineSep = eventBlock.includes('\r\n') ? '\r\n' : '\n';
  const lines = bodyPart.split(/\r?\n/);
  const dataIndices = [];
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine || rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('data:')) {
      dataIndices.push(i);
    } else {
      return eventBlock;
    }
  }
  if (dataIndices.length !== 1) return eventBlock;
  const dataIdx = dataIndices[0];
  const data = lines[dataIdx].slice(5).trim();
  if (!data || data === '[DONE]') return eventBlock;
  try {
    const parsed = JSON.parse(data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return eventBlock;
    if (parsed.error) return eventBlock;
    if (!Object.hasOwn(parsed, 'usage')) return eventBlock;
    delete parsed.usage;
    const hasChoices = Array.isArray(parsed.choices) && parsed.choices.length > 0;
    const hasExtraFields = Object.keys(parsed).some((k) => !CHUNK_ENVELOPE_KEYS.has(k) && !CHUNK_PADDING_KEYS.has(k));
    if (!hasChoices && !hasExtraFields) {
      return null;
    }
    lines[dataIdx] = `data: ${JSON.stringify(parsed)}`;
    return lines.join(lineSep) + trailing;
  } catch {
    return eventBlock;
  }
}

function extractRelayedUsage(rawText) {
  if (!rawText) return undefined;
  let u = null;
  let unknownReason = null;
  const pull = (obj) => {
    const raw = obj?.usage || obj?.message?.usage;
    if (!raw || typeof raw !== 'object') return;
    if (raw.keysmith_usage === 'unknown') {
      unknownReason ||= typeof raw.reason === 'string' && raw.reason ? raw.reason : 'upstream reported unknown token counts';
      return;
    }
    const hasTokenNumber = [
      raw.prompt_tokens,
      raw.input_tokens,
      raw.input,
      raw.completion_tokens,
      raw.output_tokens,
      raw.output,
      raw.prompt_tokens_details?.cached_tokens,
      raw.cached_tokens,
      raw.cache_read_input_tokens,
      raw.cacheRead,
      raw.prompt_tokens_details?.cache_creation_tokens,
      raw.cache_creation_input_tokens,
      raw.cacheWrite,
    ].some((v) => typeof v === 'number' && Number.isFinite(v));
    if (!hasTokenNumber) return;
    const cacheRead = raw.prompt_tokens_details?.cached_tokens || raw.cached_tokens || raw.cache_read_input_tokens || raw.cacheRead || 0;
    const cacheWrite = raw.prompt_tokens_details?.cache_creation_tokens || raw.cache_creation_input_tokens || raw.cacheWrite || 0;
    const rawInput =
      raw.prompt_tokens != null
        ? Math.max(0, Number(raw.prompt_tokens) || 0)
        : Math.max(
            0,
            (Number(raw.input_tokens ?? raw.input ?? 0) || 0) +
              (raw.cache_read_input_tokens != null || raw.cache_creation_input_tokens != null ? cacheRead + cacheWrite : 0),
          );
    const w1h = raw.cache_creation?.ephemeral_1h_input_tokens;
    u = mergeUsage(u, {
      input: rawInput,
      output: raw.completion_tokens ?? raw.output_tokens ?? raw.output ?? 0,
      cacheRead,
      cacheWrite,
      ...(typeof w1h === 'number' && Number.isFinite(w1h) && w1h > 0 ? { cacheWrite1h: w1h } : {}),
    });
  };
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    try { pull(JSON.parse(trimmed)); } catch {}
    return u || (unknownReason ? { unknown: unknownReason } : undefined);
  }
  for (const line of rawText.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    try { pull(JSON.parse(data)); } catch {}
  }
  return u || (unknownReason ? { unknown: unknownReason } : undefined);
}

/** How much of a provider's error message a relay's usage row keeps. */
const RELAYED_ERROR_MAX = 500;

/**
 * The provider's own error inside a 200 answer a relay passed on, for the usage row: an
 * openai-wire chunk `data: {"error": …}`, an anthropic-wire `event: error` (`{"type":"error"}`),
 * or a JSON body that is one of the two. Only the parsed shape counts: a text that says "error"
 * is an answer. Null when there is none. The message goes through redactSecrets (a provider may
 * quote the key it rejected), then is capped; the client's bytes are not touched.
 */
function extractRelayedError(rawText) {
  if (!rawText) return null;
  const pick = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const e = obj.type === 'error' ? (obj.error ?? obj) : obj.error;
    if (!e) return null;
    if (typeof e === 'string') return e;
    if (typeof e !== 'object') return String(e);
    const message = typeof e.message === 'string' && e.message ? e.message : JSON.stringify(e);
    const code = typeof e.code === 'string' && e.code ? e.code : typeof e.type === 'string' && e.type !== 'error' && e.type ? e.type : null;
    return code && !message.includes(code) ? `${code}: ${message}` : message;
  };
  const parse = (data) => {
    try {
      return JSON.parse(data);
    } catch {
      return undefined;
    }
  };
  let found = null;
  const trimmed = rawText.trim();
  if (trimmed.startsWith('{')) {
    found = pick(parse(trimmed));
  } else {
    let event = null;
    for (const line of rawText.split(/\r?\n/)) {
      if (!line) {
        event = null;
        continue;
      }
      if (line.startsWith('event:')) {
        event = line.slice(6).trim();
        continue;
      }
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      const obj = parse(data);
      found = pick(obj) || (event === 'error' ? (obj === undefined ? data : JSON.stringify(obj)) : null);
      if (found) break;
    }
  }
  if (!found) return null;
  const safe = redactSecrets(found);
  return safe.length > RELAYED_ERROR_MAX ? `${safe.slice(0, RELAYED_ERROR_MAX)}…` : safe;
}

function cannotRelay(id, why) {
  const err = new LlmError(`${id}: the stream was already open ${why}, so its answer cannot be relayed`, { status: 502, provider: id });
  err.localFailure = true; // keysmith's own refusal, not the upstream failing: no circuit-breaker count
  return err;
}

/* ---------------------------------------------------------------------- UHP stores & routing */

const RESPONSE_STORE_MAX = 512;
const RESPONSE_STORE_TTL_MS = 3600_000;
const IDEM_STORE_MAX = 512;
const IDEM_STORE_TTL_MS = 86_400_000;

function createResponseStore({ now = () => Date.now() } = {}) {
  const map = new Map(); // id -> { exp, caller, ...entry }
  return {
    set(id, entry) {
      const t = now();
      for (const [k, v] of map) if (v.exp <= t) map.delete(k);
      while (map.size >= RESPONSE_STORE_MAX) map.delete(map.keys().next().value);
      map.set(id, { ...entry, exp: t + RESPONSE_STORE_TTL_MS });
    },
    get(id, caller = '') {
      const v = id ? map.get(id) : null;
      if (!v) return null;
      if (v.exp <= now()) {
        map.delete(id);
        return null;
      }
      if (v.caller && caller && v.caller !== caller) return null;
      return v;
    },
  };
}

function createIdempotencyStore({ now = () => Date.now() } = {}) {
  const map = new Map(); // `${caller}:${key}` -> { exp, hash, response, session, status }
  return {
    set(caller, key, entry) {
      const t = now();
      for (const [k, v] of map) if (v.exp <= t) map.delete(k);
      while (map.size >= IDEM_STORE_MAX) map.delete(map.keys().next().value);
      map.set(`${caller || ''}:${key}`, { ...entry, exp: t + IDEM_STORE_TTL_MS });
    },
    get(caller, key) {
      const k = `${caller || ''}:${key}`;
      const v = map.get(k);
      if (!v) return null;
      if (v.exp <= now()) {
        map.delete(k);
        return null;
      }
      return v;
    },
  };
}

function extractIdempotencyKey(req, body) {
  const h = req.headers['idempotency-key'];
  if (typeof h === 'string' && h.trim()) return h.trim();
  const m = body?.metadata?.idempotency_key;
  if (typeof m === 'string' && m.trim()) return m.trim();
  return null;
}

function hashResponsesPayload(body, dataPolicies) {
  const canonical = JSON.stringify({
    model: body?.model ?? null,
    backend: body?.backend ?? null,
    input: body?.input ?? null,
    instructions: body?.instructions ?? null,
    tools: body?.tools ?? null,
    tool_choice: body?.tool_choice ?? null,
    previous_response_id: body?.previous_response_id ?? null,
    dataPolicies,
    harness_id: body?.metadata?.harness_id ?? null,
    stream: !!body?.stream,
  });
  return createHash('sha256').update(canonical).digest('base64url');
}

function normalizeResponsesInput(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }];
  if (Array.isArray(input)) return input;
  return [];
}

function extractHarnessId(req, body) {
  const fromMeta = body?.metadata?.harness_id;
  if (typeof fromMeta === 'string' && fromMeta.trim()) return fromMeta.trim();
  const fromHeader = req.headers['x-harness-id'];
  if (typeof fromHeader === 'string' && fromHeader.trim()) return fromHeader.trim();
  return null;
}

/**
 * Resolve a request's model string when UHP `metadata.harness_id`, `x-harness-id`, or `backend`
 * is specified alongside or instead of `model`.
 */
function resolveRequestedModel(gateway, rawModel, { harnessId = null, backend = null, scope = null } = {}) {
  const model = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (harnessId) {
    if (gateway.adapters.has(harnessId)) {
      if (!model) return harnessId;
      if (model === harnessId || model.startsWith(`${harnessId}/`)) return model;
      return `${harnessId}/${model}`;
    }
    if (harnessId.startsWith('chrn_')) {
      const uhpAdapter = gateway.publicAdapters.find((a) => a.wire === 'uhp' && gateway.adapterVisible(a.id, scope));
      if (uhpAdapter) {
        if (!model) return `${uhpAdapter.id}/${harnessId}`;
        if (model.startsWith(`${uhpAdapter.id}/`)) return model;
        return `${uhpAdapter.id}/${model}`;
      }
    }
    // An unknown local harness_id that is not a cloud chrn_ id should fail resolution cleanly.
    if (!model) return harnessId;
  }
  if (backend && !model.includes('/')) {
    if (gateway.adapters.has(backend)) {
      return model ? `${backend}/${model}` : backend;
    }
    const uhpAdapter = gateway.publicAdapters.find((a) => a.wire === 'uhp' && gateway.adapterVisible(a.id, scope));
    if (uhpAdapter) {
      return model ? `${uhpAdapter.id}/${backend}/${model}` : `${uhpAdapter.id}/${backend}`;
    }
  }
  return model || rawModel;
}

/**
 * The harness id to pass beside `requested`, or null when that model string is the harness.
 * `resolveRequestedModel` folds a `chrn_` id into the string the scope check sees, and a local
 * id (`gateway.adapters.has`) already selects the adapter, so neither is passed again.
 * A scoped key has no second source: its allow-list was applied to `requested` only, and a
 * client `metadata.harness_id` / `x-harness-id` must not ride along and win upstream.
 * An open key that names a harness the model string does not already contain still passes it
 * (a UHP client sends `harness_id` beside a bare model). `gateway.js` keeps forwarding whatever
 * this returns to the adapter.
 */
function upstreamHarnessId(gateway, requested, harnessId, scope) {
  if (!harnessId || scope) return null;
  if (gateway.adapters.has(harnessId)) return null;
  const parts = typeof requested === 'string' ? requested.split('/') : [];
  if (parts.includes(harnessId) || parts.some((part) => part.startsWith('chrn_'))) return null;
  return harnessId;
}

/**
 * Validate W3C Trace Context headers (`traceparent` and optional `tracestate`), echoing valid
 * headers on the response and returning `{ traceparent, tracestate }` for upstream propagation.
 * `baggage` is intentionally never read or forwarded.
 */
function extractW3cTrace(req, res) {
  const raw = req.headers.traceparent;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const tp = raw.trim().toLowerCase();
  const m = tp.match(/^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/);
  if (!m) return null;
  const [, version, traceId, parentId] = m;
  if (version === 'ff' || /^0+$/.test(traceId) || /^0+$/.test(parentId)) return null;
  res.setHeader('traceparent', tp);
  const ts = typeof req.headers.tracestate === 'string' && req.headers.tracestate.trim() ? req.headers.tracestate.trim() : null;
  if (ts) res.setHeader('tracestate', ts);
  return { traceparent: tp, ...(ts ? { tracestate: ts } : {}) };
}

/* ---------------------------------------------------------------------- plumbing */

/**
 * A row's `usage` with what the tool legs that failed before the answer spent added to it
 * (gateway._toolRoute's `state.failed`), and those legs named (`failedLegs`). Added, not merged:
 * mergeUsage keeps the larger of two reports of one run, and these are other runs.
 */
function mergeFailedLegs(a, b) {
  if (!a?.length) return b?.length ? b : null;
  if (!b?.length) return a;
  return [...a, ...b];
}

function failedMarks(failed, usage) {
  if (!failed?.length) return usage === undefined ? {} : { usage, _ownUsage: usage };
  return {
    usage: failed.reduce((u, f) => addUsage(u, f.usage), usage ?? null) ?? usage,
    _ownUsage: usage ?? null,
    failedLegs: failed.map((f) => ({ ...f })),
  };
}

/**
 * What a face writes for usage: the counts; `{ unknown: reason }` when the CLI that answered reported
 * none and said why (a `usage_unknown` event) — the face's rule writes 0 where a client requires a
 * number and null where it takes null (src/protocols.js, usageUnknown);
 * null when nothing was said either way (an upstream that sent no usage: the zeros of before).
 */
function faceUsage(u, reason) {
  return u || (reason ? { unknown: reason } : null);
}

/** A row's `usage` (failedMarks), and `usageReason` when the answering leg reported none and said why. */
function usageMarks(failed, u, reason) {
  const m = failedMarks(failed, u);
  if (u == null && reason) {
    return { ...m, ...(m.usage == null ? { usage: null } : {}), usageReason: reason };
  }
  return m;
}

/** What an error that ends a request says it spent (emulate.js, gateway._toolRoute, partial streams), for its row. */
function errorMarks(e, meta = null) {
  const usage = (e && typeof e === 'object' ? e.usage : null) || meta?.partialUsage || null;
  if ((!e || typeof e !== 'object') && !usage) return {};
  const failure = failureOf(e);
  // The leg that ended the request ran and had no counts: said so, whatever the legs before it spent.
  const reason = (e?._ownUsage !== undefined ? e._ownUsage : usage) == null ? e?.usageReason : null;
  return {
    ...(usage ? { usage } : reason ? { usage: null } : {}),
    ...(reason ? { usageReason: reason } : {}),
    ...(e && typeof e === 'object' && e._ownUsage !== undefined ? { _ownUsage: e._ownUsage } : {}),
    ...(e && typeof e === 'object' ? marks({ retries: e.retries || 0, toolMode: e.toolMode || null, fallback: e.fallback || null }) : {}),
    // Why the engine failed, as a code (the bridge's: `foreign_tool` for the tripwire): the
    // security event is in the row, not in the gateway log only.
    ...(failure ? { failure } : {}),
    ...(e && typeof e === 'object' && e.answered ? { answered: true } : {}),
    ...(e && typeof e === 'object' && e.failedLegs?.length ? { failedLegs: e.failedLegs } : {}),
  };
}

function mergeUsage(a, b) {
  if (!b) return a;
  if (!a) {
    const out = { ...b };
    if (b.cacheInclusive) Object.defineProperty(out, 'cacheInclusive', { value: true, enumerable: false });
    if (b.total != null) Object.defineProperty(out, 'total', { value: b.total, enumerable: false });
    return out;
  }
  const out = {
    input: Math.max(a.input || 0, b.input || 0),
    output: Math.max(a.output || 0, b.output || 0),
    cacheRead: Math.max(a.cacheRead || 0, b.cacheRead || 0),
    cacheWrite: Math.max(a.cacheWrite || 0, b.cacheWrite || 0),
    ...(a.cacheWrite1h || b.cacheWrite1h ? { cacheWrite1h: Math.max(a.cacheWrite1h || 0, b.cacheWrite1h || 0) } : {}),
    ...(a.costUsd != null || b.costUsd != null ? { costUsd: Math.max(a.costUsd || 0, b.costUsd || 0) } : {}),
    ...(a.reasoning || b.reasoning ? { reasoning: Math.max(a.reasoning || 0, b.reasoning || 0) } : {}),
    ...(a.total || b.total ? { total: Math.max(a.total || 0, b.total || 0) } : {}),
  };
  if (a.cacheInclusive || b.cacheInclusive) {
    Object.defineProperty(out, 'cacheInclusive', { value: true, enumerable: false });
  }
  return out;
}

/** A fresh row as the limits count it: tokens a leg named only as a total are counted, as its stored row has them. */
function withTotals(row) {
  const whole = (x) => {
    const said = usageOf(x);
    return rowCounts({ usage: said }).unsplit ? said : x;
  };
  const failedLegs = row.failedLegs?.map((f) => ({ ...f, usage: whole(f?.usage) }));
  return { ...row, usage: whole(row.usage), ...(failedLegs ? { failedLegs } : {}) };
}

function record(usage, entry) {
  usage?.record(entry);
}

/**
 * What a usage row says about the request, the key it came with, the adapter and credential
 * that served it, the face and byte counts, the client's tag and the request's cost.
 * With auth off there is no key or label, and the row omits them as it always did.
 */
function stamp(entry, { who, req, res, route, gateway, cfg } = {}) {
  const { _leg, _ownUsage, virtualRoute, ...rest } = entry;
  const v = virtualRoute || res?._keysmith?.virtual || null;
  const leg = _leg || (v?.chosen ? gateway?.resolveLegMeta?.(v.chosen) : null) || gateway?.resolveLegMeta?.(rest.model) || null;
  const adapter = rest.adapter !== undefined ? rest.adapter : (leg?.adapter ?? null);
  const kind = rest.kind !== undefined ? rest.kind : (leg?.kind ?? null);
  const host = rest.host !== undefined ? rest.host : (kind === 'http' ? (leg?.host ?? null) : undefined);
  const account = rest.account !== undefined ? rest.account : (leg ? (leg.account ?? null) : null);
  const upstreamModel = leg?.upstreamModel || leg?.model || null;
  const face = rest.face !== undefined ? rest.face : faceFromRoute(route, rest.via);
  const bytesIn = rest.bytesIn !== undefined ? rest.bytesIn : (req?._bytesIn ?? 0);
  const bytesOut = rest.bytesOut !== undefined ? rest.bytesOut : (res?._bytesOut ?? 0);
  const isLocalOnly = Boolean(rest.model && isLocalOnlyAlias(cfg || gateway?.cfg, rest.model));
  const tag = isLocalOnly ? 'local-only' : (rest.tag !== undefined ? rest.tag : parseTag(req?.headers?.['x-keysmith-tag']));
  const ownUsage = _ownUsage !== undefined ? _ownUsage : rest.usage;
  const costBasis = leg?.costBasis || null;
  const cost = isLocalOnly
    ? { usd: 0, basis: 'local' }
    : (rest.cost || stampCost(rest, ownUsage, {
      adapter,
      upstreamModel,
      kind,
      costBasis,
      pricing: cfg?.pricing,
      gateway,
    }));

  const virtualFields = v
    ? {
        virtual: v.virtual,
        label: v.label,
        tier: v.tier,
        chosen: v.chosen,
        target: v.chosen,
        ...(v.chosenModel ? { resolvedModel: v.chosenModel } : {}),
        fallbacks: v.fallbacks || [],
        fallbacksTried: v.fallbacksTried || v.fallbacks || [],
        reason: v.reason,
        classifyMs: v.classifyMs ?? 0,
        latency: rest.ms ?? v.latency ?? 0,
      }
    : {};

  const catInfo = gateway?.catalogue && adapter ? (gateway.catalogue.info(adapter, upstreamModel) || gateway.catalogue.info(adapter, rest.model)) : null;
  const legSkips = res?._keysmith?.legSkips;
  const plan = cachePlanScope.getStore()?.plan;
  const base = {
    ...rest,
    ...virtualFields,
    ...(plan && rest.cachePlan === undefined ? { cachePlan: plan } : {}),
    ...(req?._guard && rest.guard === undefined ? req._guard : {}),
    ...(legSkips?.length ? { skippedLegs: legSkips.map((x) => ({ ...x })) } : {}),
    adapter,
    kind,
    ...(kind === 'http' && host ? { host } : {}),
    account,
    ...(face ? { face } : {}),
    bytesIn,
    bytesOut,
    ...(tag ? { tag } : {}),
    cost,
    ...(catInfo ? { source: catInfo.source, ...(catInfo.tier ? { sourceTier: catInfo.tier } : {}) } : {}),
  };

  if (!who?.fp) return base;
  const skipped = res?._keysmith?.skipped;
  const scope = rest.status === 'denied' ? 'denied' : who.scope ? 'allowed' : 'unscoped';
  return {
    ...base,
    key: `fp:${who.fp}`,
    ...(who.label ? (v ? { keyLabel: who.label } : { label: who.label }) : {}),
    scope,
    ...(skipped?.length && scope !== 'denied' ? { skipped } : {}),
  };
}

/**
 * Price a row's tokens by the leg that spent them: the answering (or failing) leg's own tokens
 * (`ownUsage`) at its own adapter and basis, and each failed tool leg in `failedLegs` at its own
 * adapter's basis (resolved via `gateway.resolveLegMeta`: `metered` for an HTTP leg that bills per
 * token such as `harnessrouter`, `subscription` with `listUsd` for a CLI or a subscription wire
 * such as `traycer`). When the answering leg's count is unknown (`ownCost.usd === null`), the
 * row's cost stays `{usd: null, basis: 'unpriced', reason}` while failed legs are priced on their
 * own.
 */
function stampCost(rest, ownUsage, { adapter, upstreamModel, kind, costBasis = null, pricing, gateway = null }) {
  const isUnknown =
    Boolean(rest.usageReason) ||
    Boolean(ownUsage?.reason) ||
    ('usage' in rest && rest.usage === null) ||
    (rest.status === 'ok' && 'usage' in rest && ownUsage === null) ||
    Boolean(ownUsage && typeof ownUsage === 'object' && (ownUsage.input === null || ownUsage.output === null));
  const ownCost = computeCost({
    usage: isUnknown ? null : (ownUsage ?? { input: 0, output: 0 }),
    usageReason: rest.usageReason || ownUsage?.reason || null,
    adapter,
    model: rest.model,
    upstreamModel,
    kind,
    costBasis,
    pricing,
  });
  if (!rest.failedLegs?.length) return ownCost;
  const round = (n) => Math.round(n * 1e8) / 1e8;
  let meteredUsd = ownCost.basis === 'metered' ? (ownCost.usd || 0) : 0;
  let hasMeteredFailed = false;
  let listUsd = ownCost.listUsd;
  for (const f of rest.failedLegs) {
    if (!f?.usage) continue;
    const fLeg = gateway?.resolveLegMeta?.(f.target) || null;
    const slash = String(f.target || '').indexOf('/');
    const fAdapter = fLeg?.adapter || (slash < 0 ? f.target : f.target.slice(0, slash)) || adapter;
    const fModel = fLeg?.model || (slash < 0 ? '' : f.target.slice(slash + 1)) || null;
    const fKind = fLeg?.kind || 'cli';
    const fCostBasis = fLeg?.costBasis || null;
    const fAccount = fLeg?.account ?? null;
    const fc = computeCost({
      usage: f.usage,
      adapter: fAdapter,
      model: f.target || rest.model,
      upstreamModel: fModel,
      kind: fKind,
      costBasis: fCostBasis,
      pricing,
    });
    if (fc.basis === 'metered' || fc.listUsd > 0) {
      f.cost = fc;
      if (fAccount) f.account = fAccount;
    }
    if (fc.basis === 'metered') {
      hasMeteredFailed = true;
      meteredUsd = round(meteredUsd + (fc.usd || 0));
    }
    if (fc.listUsd !== undefined) {
      listUsd = round((listUsd || 0) + fc.listUsd);
    }
  }
  if (ownCost.usd === null) return ownCost;
  if (ownCost.basis === 'metered' || (hasMeteredFailed && meteredUsd > 0)) {
    return {
      usd: meteredUsd,
      basis: 'metered',
      ...(listUsd > 0 ? { listUsd } : {}),
    };
  }
  if (ownCost.basis === 'subscription') {
    return listUsd !== undefined ? { usd: 0, basis: 'subscription', listUsd } : ownCost;
  }
  if (listUsd !== undefined) {
    return { ...ownCost, listUsd };
  }
  return ownCost;
}

function faceFromRoute(route, via = null) {
  const r = route || via || '';
  if (r === '/v1/chat/completions') return 'chat';
  if (r === '/v1/messages' || r.startsWith('/v1/messages/')) return 'messages';
  if (r === '/v1/responses') return 'responses';
  if (r === '/v1/embeddings') return 'embeddings';
  if (r === '/v1/systemone' || r === '/v1/decisions') return 'decision';
  if (r === '/v1/live/gemini' || r.startsWith('/ws/')) return 'ws';
  return null;
}

function byteLengthOf(chunk, encoding) {
  if (!chunk || typeof chunk === 'function') return 0;
  if (typeof chunk === 'string') return Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8');
  if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) return chunk.byteLength;
  return 0;
}

function wrapBytesOut(res) {
  res._bytesOut = 0;
  const origWrite = res.write;
  const origEnd = res.end;
  let inWrite = false;
  res.write = function (chunk, encoding, cb) {
    if (!inWrite) res._bytesOut += byteLengthOf(chunk, encoding);
    return origWrite.call(this, chunk, encoding, cb);
  };
  res.end = function (chunk, encoding, cb) {
    res._bytesOut += byteLengthOf(chunk, encoding);
    inWrite = true;
    try {
      return origEnd.call(this, chunk, encoding, cb);
    } finally {
      inWrite = false;
    }
  };
}

/**
 * A request the adapter had to run twice, or whose answer it ended at a tool call, says so
 * in the usage log; one that went straight through stays as it was. A tool request says which
 * engine answered (`toolMode`), how many calls it handed the client (`toolCalls`) and, when it
 * is not the engine picked first, why (`fallback`); an answer of the MCP bridge, which session
 * (`bridge.session`, its short id), reached how (`new`, `attached`, `cold`) and on its how-many-th
 * turn — names and counts only: never a tool's arguments or result, which are the client's data.
 */
function marks({ retries = 0, cutAt = null, toolMode = null, toolCalls = 0, fallback = null, bridge = null, guard = null, guardKinds = null, injection = null, structuredOutput = null, healed = false, finishReason = null } = {}) {
  return {
    ...(retries ? { retries } : {}),
    ...(cutAt ? { cutAt } : {}),
    ...(toolMode ? { toolMode } : {}),
    ...(toolCalls ? { toolCalls } : {}),
    ...(fallback ? { fallback } : {}),
    ...(bridge ? { bridge } : {}),
    ...(guard ? { guard } : {}),
    ...(guardKinds?.length ? { guardKinds } : {}),
    ...(injection?.length ? { injection } : {}),
    ...(structuredOutput ? { structuredOutput } : {}),
    ...(healed ? { healed: true } : {}),
    // Only an answer the provider cut (length, content_filter): a normal end adds no field.
    ...(finishReason ? { finishReason } : {}),
  };
}

/**
 * The reasoning effort a CLI leg ran at (`effort`), or — for a CLI whose argv takes none — that the
 * client's was not applied (`effortIgnored`): a gateway event (`effort`), for the usage row.
 */
function effortMarks(evt) {
  if (!evt) return {};
  return evt.effort ? { effort: evt.effort } : evt.ignored ? { effortIgnored: evt.ignored } : {};
}

/**
 * A session id arrives either as the `x-keysmith-session` header or as a `session`
 * field on the body. The header is what a proxy or SDK middleware can always send;
 * the body field is what `curl` and CLI users actually reach for, and every face
 * echoes the id back, so the round trip is documented rather than guessed.
 */
function sessionFrom(req, body) {
  const h = req.headers['x-keysmith-session'];
  const fromHeader = typeof h === 'string' && h.trim() ? h.trim() : null;
  const fromBody = typeof body?.session === 'string' && body.session.trim() ? body.session.trim() : null;
  return fromHeader || fromBody;
}

/**
 * Register a request with the response so the outer catch can write the failure into
 * the usage log too. A request that errors is exactly the kind of line you go looking
 * for at 1am, so it must not only exist in the client's terminal.
 */
function track(res, model, stream, t0, via = null) {
  const meta = { model, stream, t0, done: false, via };
  // The legs the gateway passed by without asking (one that cannot carry the request's tools, one
  // the credit guard holds back): every row this request writes names them (`skippedLegs`).
  Object.defineProperty(meta, 'onSkip', { value: (x) => (meta.legSkips ||= []).push(x), enumerable: false });
  res._keysmith = meta;
  return meta;
}

/**
 * Events that put nothing in front of the client: an engine asking its CLI again (`retry`), a
 * run ended at a tool call (`cut`), which engine runs (`tool_mode`), a session id, a usage
 * report or the reason there is none. None of them is an answer, so none of them opens a held stream.
 */
const QUIET_EVENTS = new Set(['retry', 'cut', 'tool_mode', 'session', 'usage', 'usage_unknown', 'effort', 'leg', 'upstream', 'virtual', 'structured', 'failed_legs']);
const HOLD_EXPIRED = Symbol('hold expired');

/**
 * A streamed answer's status line waits for the first event that is part of its answer — text,
 * a call, reasoning, an error frame — for up to `holdMs`. A refusal that comes before then — a
 * 429, a 503, a 401: the upstream's answer to the request itself, after failover had its turn; an
 * EMULATE leg that could not use its CLI's reply twice — is thrown from here while the status can
 * still say so, with its retry-after. An answer slower than that (a CLI starting up, a model
 * thinking) gets its 200 and `: stream open` at `holdMs`, and a failure after that is an SSE
 * error frame. Quiet events on the way (QUIET_EVENTS) are kept, and come first.
 *
 * Returns the events, the ones it waited through included; closing it early closes `events`
 * too, so the adapter's own cleanup (a process killed, a fetch aborted) runs as it did before.
 */
async function held(events, holdMs) {
  const it = events[Symbol.asyncIterator]();
  const kept = [];
  let next = it.next();
  let timer;
  const expired = new Promise((resolve) => (timer = setTimeout(resolve, holdMs, HOLD_EXPIRED)));
  try {
    for (;;) {
      const r = await Promise.race([next, expired]);
      if (r === HOLD_EXPIRED || r.done || !QUIET_EVENTS.has(r.value?.type)) break;
      kept.push(r.value);
      next = it.next();
    }
  } finally {
    clearTimeout(timer);
  }
  return (async function* () {
    try {
      for (const evt of kept) yield evt;
      for (let r = await next; !r.done; r = await it.next()) yield r.value;
    } finally {
      await it.return?.();
    }
  })();
}

function startSse(res, type, extra = {}) {
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', ...extra });
  res.write(': stream open\n\n');
}

function abortSignal(req, res) {
  const c = new AbortController();
  const done = () => c.abort(new Error('client disconnected'));
  req.on('aborted', done);
  res.on('close', () => {
    if (!res.writableEnded) done();
  });
  return c.signal;
}

async function readJson(req, limit = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    req._bytesIn = size;
    if (size > limit) throw new LlmError('request body too large', { status: 413 });
    chunks.push(c);
    if (req.method === 'HEAD') break;
  }
  req._bytesIn = size;
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (e) {
    throw new LlmError(`request body is not valid JSON: ${e.message}`, { status: 400 });
  }
}

function json(res, status, payload, session = null, extraHeaders = null) {
  const headers = { 'content-type': 'application/json; charset=utf-8' };
  if (session) headers['x-keysmith-session'] = session;
  if (extraHeaders) Object.assign(headers, extraHeaders);
  return send(res, status, headers, JSON.stringify(payload));
}

function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

/** The configured key entry `candidate` is, or null. */
function matchKey(entries, candidate) {
  if (!candidate) return null;
  const raw = String(candidate);
  let candidateHash = null;
  for (const e of entries) {
    if (e.key && safeEqual(e.key, raw)) return e;
    if (e.keyHash) {
      candidateHash ??= hashKey(raw);
      if (safeEqual(e.keyHash, candidateHash)) return e;
    }
  }
  return null;
}

/** The configured key entry a header presents (`Authorization: Bearer` or `x-api-key`), or null. */
function headerEntry(req, entries) {
  const header = req.headers.authorization;
  if (header !== undefined) {
    return typeof header === 'string' && header.startsWith('Bearer ') ? matchKey(entries, header.slice(7)) : null;
  }
  const xKey = req.headers['x-api-key'];
  return typeof xKey === 'string' && xKey ? matchKey(entries, xKey) : null;
}

function isDirectLoopback(req) {
  if (req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']) return false;
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

/**
 * Who is asking — by header, or by `?api_key=` when explicitly enabled for direct loopback
 * clients: null when no key fits; with auth off, `{ caller: '' }` and no scope. Otherwise
 * `{ caller, fp, label, scope }`: `caller` is a hash of the key (what one caller's requests
 * leave behind, Gemini's thought signatures, goes back up on that caller's requests only),
 * `fp` its fingerprint for the usage log, `scope` what it may reach (null: everything),
 * `perDay` its daily cap (null: none).
 */
function identify(req, entries, url, authOn, cfg = null) {
  if (!authOn) return { caller: '', fp: null, label: null, scope: null, perDay: null, tokensPerDay: null, perMinute: null, parallel: null, usdPerMonth: null, expires: null, disabled: false };
  let entry = headerEntry(req, entries);
  if (!entry && req.headers.authorization === undefined && req.headers['x-api-key'] === undefined) {
    const queryAllowed = cfg?.auth?.allowQueryApiKey === true || cfg?.auth?.queryKey === true;
    if (queryAllowed && isDirectLoopback(req)) {
      entry = matchKey(entries, url.searchParams.get('api_key') || '');
    }
  }
  if (!entry) return null;
  const hex = entry.keyHash || (entry.key ? hashKey(entry.key) : null);
  const caller = hex
    ? Buffer.from(hex, 'hex').toString('base64url').slice(0, 22)
    : createHash('sha256').update(String(entry.fp || '')).digest('base64url').slice(0, 22);
  return {
    caller,
    fp: entry.fp,
    label: entry.label,
    scope: entry.scope,
    requireDataPolicy: entry.requireDataPolicy,
    perDay: entry.perDay ?? null,
    tokensPerDay: entry.tokensPerDay ?? null,
    perMinute: entry.perMinute ?? null,
    parallel: entry.parallel ?? null,
    usdPerMonth: entry.usdPerMonth ?? null,
    expires: entry.expires ?? null,
    disabled: Boolean(entry.disabled),
    admin: Boolean(entry.admin),
  };
}

function safeEqual(a, b) {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Validate a `limits.spend` object before swapping it into a running gateway.
 * Returns `{ target, reason }` on the first invalid entry, or `null` when valid.
 */
function validateSpendConfig(spendCfg) {
  const checkEntry = (target, raw) => {
    if (!target) return { target: '', reason: 'spend cap target must not be empty' };
    if (raw === null || raw === false || (typeof raw === 'string' && !raw.trim())) return null;
    if (Array.isArray(raw)) {
      return { target, reason: 'spend cap must be a non-negative number or { usd, since?, until? }' };
    }
    if (typeof raw === 'object') {
      const hasWindow = raw.since != null || raw.until != null;
      if (hasWindow) {
        const w = parseSpendWindow(raw.since, raw.until);
        if (w.invalid) return { target, reason: w.invalid };
      }
      const val = raw.usd ?? raw.cap ?? raw.limit;
      if (val === null || val === false || (typeof val === 'string' && !val.trim())) {
        return hasWindow ? { target, reason: 'windowed spend cap needs a non-negative usd amount' } : null;
      }
      if (val === undefined || typeof val === 'boolean') {
        return { target, reason: 'spend cap must be a non-negative number' };
      }
      const num = Number(val);
      if (!Number.isFinite(num) || num < 0) {
        return { target, reason: `spend cap must be a non-negative number (got ${JSON.stringify(val)})` };
      }
      return null;
    }
    if (typeof raw === 'boolean') {
      return { target, reason: 'spend cap must be a non-negative number' };
    }
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0) {
      return { target, reason: `spend cap must be a non-negative number (got ${JSON.stringify(raw)})` };
    }
    return null;
  };

  for (const [k, v] of Object.entries(spendCfg)) {
    if (k === 'adapters' || k === 'adapter' || k === 'byAdapter' || k === 'accounts' || k === 'account' || k === 'byAccount') {
      if (v === null || v === undefined) continue;
      if (typeof v !== 'object' || Array.isArray(v)) {
        return { target: k, reason: `limits.spend.${k} must be an object` };
      }
      for (const [subKey, cap] of Object.entries(v)) {
        const err = checkEntry(subKey.trim(), cap);
        if (err) return err;
      }
    } else if (k.startsWith('adapter:') || k.startsWith('account:')) {
      const err = checkEntry(k.slice(8).trim(), v);
      if (err) return err;
    } else {
      const err = checkEntry(k.trim(), v);
      if (err) return err;
    }
  }
  return null;
}

export { openaiResult, errorBody };
