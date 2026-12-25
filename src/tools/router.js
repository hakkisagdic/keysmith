import { sourceFailure } from '../circuit-breaker.js';
import { mergeReports, unknownUsage, usageOfEvent } from '../leg-usage.js';
import { LlmError, eventError } from '../util.js';
import { emulate, renderPrompt } from './emulate.js';
import { MAX_TOOLS_HARD } from './model.js';

/**
 * Tool routing (design §4, U4): which leg of a route takes a request that offers tools, and how.
 *
 * A route is walked in the order it was declared, as it always is:
 *
 *   an HTTP upstream on the openai wire   the body goes up verbatim (`passthrough`), on the chat face
 *   an HTTP upstream on the anthropic wire the body goes up verbatim (`passthrough`), on the Messages
 *                                         face (/v1/messages: Claude Code's) — server tools included
 *   an HTTP upstream on the uhp wire      native UHP `/responses` tools, or EMULATE when the upstream
 *                                         ignores `tools` (e.g. HarnessRouter CE)
 *   an HTTP upstream on the traycer wire  EMULATE across Traycer's multi-provider inference endpoints
 *   a CLI with toolMode other than off    a tool engine answers: EMULATE (emulate.js) or the MCP bridge
 *   anything else                         cannot carry the tools: passed by, the reason in the usage
 *                                         row (`skippedLegs`, toolSkipReason)
 *
 * A leg that fails before anything reached the client hands the request to the next one, the
 * gateway's failover rule; a tool call handed to the client counts as an answer. When no leg
 * answered, a request whose tool_choice is `none` is answered as a plain completion from the legs
 * it did not try (the client asked for text); any other is an error — never a text answer in its
 * place, which would drop the tools without a word and break a client that offered them (Claude
 * Code): the failure of the last leg that took the tools, or, when none could, a 400 naming each
 * leg and why it cannot carry them. So is a request offering a tool no CLI can honour
 * (`unsupported`: custom and server tools).
 *
 * toolMode, per CLI adapter:
 *
 *   off      (absent)  never takes a tool request: the route's behaviour from before toolMode
 *   emulate            EMULATE always
 *   mcp                the MCP bridge always; a 503 when it is not there or full, a 400 for a
 *                      tool_choice it cannot honour (MCP cannot make a model call a tool)
 *   auto               the bridge where it can, EMULATE otherwise — and EMULATE in the same
 *                      request when the bridge fails before any call reached the client
 *
 * auto, in order: tool_choice `none` is a plain completion of the history (rendered the EMULATE
 * way, so earlier calls and results read as what they are); `required` or a named tool is
 * EMULATE; a bridge that is absent, full, or cannot carry the tool names is EMULATE, with the
 * reason in the usage row (`fallback`); otherwise the bridge. Both engines run the CLI without
 * tools of its own; neither runs a tool: every call goes back to the client.
 *
 * There is no race mode (both engines at once): it would spend the CLI's quota twice per turn
 * for an answer the fallback gives anyway (design §4, "Sadece yedek").
 */

export const TOOL_MODES = ['off', 'emulate', 'mcp', 'auto'];

/** The default `maxTools` on a leg whose tools a keysmith tool engine renders (CLI, UHP, Traycer). */
export const DEFAULT_MAX_TOOLS = 512;

/**
 * An engine leg's `maxTools`: `DEFAULT_MAX_TOOLS` (512) when unset or null, or an integer
 * from 1 to `MAX_TOOLS_HARD` (4096). Verbatim HTTP legs (`relaysVerbatim`) never run a
 * keysmith tool engine and ignore this limit.
 */
export function checkMaxTools(id, maxTools) {
  if (maxTools === undefined || maxTools === null) return DEFAULT_MAX_TOOLS;
  if (!Number.isInteger(maxTools) || maxTools < 1 || maxTools > MAX_TOOLS_HARD) {
    throw new Error(`adapter "${id}": maxTools must be an integer between 1 and ${MAX_TOOLS_HARD} — got ${JSON.stringify(maxTools)?.slice(0, 40)}`);
  }
  return maxTools;
}

/**
 * A CLI entry's toolMode: 'off' when it has none. A value that is not a mode, any mode but off on
 * an adapter marked `unsafeTools` — a CLI that kept its own tools never answers a tool request —
 * and any mode but off on an entry without a `cwd` are load errors. A tool engine runs the CLI in
 * an empty workspace keysmith owns (design §5): without a configured cwd it would run in the
 * gateway's own directory, read whatever project config is there (an opencode.json, an
 * AGENTS.md, an agent of agy's), and the bridge would write its session file into it.
 */
export function checkToolMode(id, cfg) {
  const mode = cfg?.toolMode;
  if (mode === undefined || mode === null) return 'off';
  if (!TOOL_MODES.includes(mode)) throw new Error(`adapter "${id}": toolMode must be one of ${TOOL_MODES.join(', ')} — got ${JSON.stringify(mode)?.slice(0, 40)}`);
  if (mode !== 'off' && cfg.unsafeTools) {
    throw new Error(`adapter "${id}": toolMode ${mode} on an adapter marked unsafeTools — a CLI that kept its own tools could act on a tool request itself; set toolMode off`);
  }
  if (mode !== 'off' && !cfg.cwd) {
    throw new Error(`adapter "${id}": toolMode ${mode} needs a configured cwd — a tool request runs the CLI only in an empty workspace keysmith owns, never in the gateway's own directory (keysmith add <profile> --as ${id} brings one)`);
  }
  return mode;
}

/**
 * How `adapter` takes a tool request that came through `face` ('openai': /v1/chat/completions,
 * 'anthropic': /v1/messages, 'responses': /v1/responses): 'passthrough', 'engine' or 'skip'.
 */
export function toolPath(adapter, spec, face) {
  if (adapter.kind === 'http') {
    if (adapter.wire === 'uhp' || adapter.wire === 'traycer') {
      const mode = adapter.toolMode || 'auto';
      if (mode === 'off' || spec.unsupported?.length) return 'skip';
      const maxTools = adapter.maxTools ?? DEFAULT_MAX_TOOLS;
      if ((spec?.tools?.length || 0) > maxTools) return 'skip';
      return 'engine';
    }
    // Verbatim is the only way an openai- or anthropic-wire HTTP leg takes tools, and only on the
    // face whose body that upstream reads as it is: the chat face's for the openai wire, the
    // Messages face's for the anthropic wire. No keysmith per-leg tool-count limit applies here.
    return relaysVerbatim(adapter, face) ? 'passthrough' : 'skip';
  }
  const mode = adapter.toolMode || 'off';
  if (mode === 'off') return 'skip';
  // A custom tool, an Anthropic server tool, a tool_choice keysmith cannot read: a CLI has no way
  // to honour them, and dropping them would answer a different request.
  if (spec.unsupported?.length) return 'skip';
  const maxTools = adapter.maxTools ?? DEFAULT_MAX_TOOLS;
  if ((spec?.tools?.length || 0) > maxTools) return 'skip';
  return 'engine';
}

/** Whether `face`'s body goes up to the HTTP `adapter` as it is: the face speaks its wire. */
export function relaysVerbatim(adapter, face) {
  if (adapter?.kind !== 'http') return false;
  const wire = adapter.wire || 'openai';
  return (face === 'openai' && wire === 'openai') || (face === 'anthropic' && wire === 'anthropic');
}

/** The route a face answers on, for a message that names it. */
export const FACE_ROUTES = { openai: '/v1/chat/completions', anthropic: '/v1/messages', responses: '/v1/responses' };

/**
 * Why `adapter` cannot carry a request's tools on `face`, or null when it can (toolPath is
 * 'engine', or 'passthrough' with a relay): `{ reason, detail }` — a code for the usage row and
 * doctor (`tool_mode_off`, `wire_no_tools`, `unsupported_tools`, `too_many_tools`, `no_relay`) and
 * the words for an error and the log. Such a leg is passed by in a route that offers tools, and is
 * never handed the request as a plain completion in their place (gateway._toolWalk): a text answer
 * to a client that offered tools (Claude Code) breaks it without a word.
 */
export function toolSkipReason(adapter, spec, face, { relay = true } = {}) {
  const path = toolPath(adapter, spec, face);
  if (path === 'engine') return null;
  const route = FACE_ROUTES[face] || face;
  if (path === 'passthrough') return relay ? null : { reason: 'no_relay', detail: `an HTTP upstream is handed tools verbatim only through a relay, and ${route} has none here` };
  if (adapter.kind === 'http') {
    if (adapter.wire === 'uhp' || adapter.wire === 'traycer') {
      if ((adapter.toolMode || 'auto') === 'off') return { reason: 'tool_mode_off', detail: `toolMode off on this ${adapter.wire} upstream: it answers in text only` };
      if (!spec?.unsupported?.length && (spec?.tools?.length || 0) > (adapter.maxTools ?? DEFAULT_MAX_TOOLS)) {
        return tooManyTools(adapter, spec.tools.length, adapter.maxTools ?? DEFAULT_MAX_TOOLS);
      }
      return { reason: 'unsupported_tools', detail: `it takes plain function tools only, not ${describeUnsupported(spec)}` };
    }
    const wire = adapter.wire || 'openai';
    if (wire === 'openai') return { reason: 'wire_no_tools', detail: `an HTTP upstream on the openai wire is handed tools verbatim on /v1/chat/completions only, not on ${route}` };
    if (wire === 'anthropic') return { reason: 'wire_no_tools', detail: `an HTTP upstream on the anthropic wire is handed tools verbatim on /v1/messages only, not on ${route}` };
    return { reason: 'wire_no_tools', detail: `an HTTP upstream on the ${wire} wire is never handed tools: keysmith has no verbatim relay for that wire` };
  }
  if ((adapter.toolMode || 'off') === 'off') return { reason: 'tool_mode_off', detail: `toolMode off: it answers in text only (keysmith tools ${adapter.id} emulate|auto takes tools)` };
  if (!spec?.unsupported?.length && (spec?.tools?.length || 0) > (adapter.maxTools ?? DEFAULT_MAX_TOOLS)) {
    return tooManyTools(adapter, spec.tools.length, adapter.maxTools ?? DEFAULT_MAX_TOOLS);
  }
  return { reason: 'unsupported_tools', detail: `a CLI takes plain function tools only, not ${describeUnsupported(spec)}` };
}

/** Whether the request's tool_choice needs a call from a CLI that takes tools over MCP alone, which cannot make a model call one. */
export function forcedOverMcp(adapter, spec) {
  return adapter.kind !== 'http' && adapter.toolMode === 'mcp' && ['required', 'named'].includes(spec.choice?.mode);
}

function tooManyTools(adapter, count, maxTools) {
  return {
    reason: 'too_many_tools',
    detail: `offers ${count} tools, over maxTools=${maxTools} (at most ${maxTools} tools; keysmith set ${adapter.id} maxTools <n>)`,
  };
}

/**
 * Which engine runs a tool request on a CLI or UHP/Traycer leg: `{ engine: 'plain' | 'emulate' | 'mcp' | 'uhp',
 * fallback? }`, or a thrown LlmError when this leg cannot take it (the route moves on).
 * `mcp` is the bridge (src/bridge/index.js; null when no adapter has one): `check(adapter, spec,
 * ctx)` says whether it can take this request now — `{ ok: true }` or `{ ok: false, reason,
 * status?, retryAfter? }`. `ctx` (`messages`, `caller`, `target`) lets it see a request that
 * continues one of its sessions, which is always the bridge's.
 */
export function pickEngine(adapter, spec, mcp, ctx = {}) {
  if (adapter.kind === 'http' && adapter.wire === 'traycer') {
    const choice = spec.choice?.mode || 'auto';
    if (choice === 'none') return { engine: 'plain' };
    return { engine: 'emulate' };
  }
  if (adapter.kind === 'http' && adapter.wire === 'uhp') {
    const mode = adapter.toolMode || 'auto';
    const choice = spec.choice?.mode || 'auto';
    if (choice === 'none') return { engine: 'plain' };
    if (mode === 'emulate') return { engine: 'emulate' };
    if (mode === 'uhp') return { engine: 'uhp' };
    if (adapter._uhpToolsIgnored) return { engine: 'emulate', fallback: 'uhp_tools_ignored' };
    return { engine: 'uhp' };
  }
  const mode = adapter.toolMode || 'off';
  const choice = spec.choice?.mode || 'auto';
  if (choice === 'none') return { engine: 'plain' };
  if (mode === 'emulate') return { engine: 'emulate' };
  const forced = choice === 'required' || choice === 'named';
  if (mode === 'mcp') {
    if (forcedOverMcp(adapter, spec)) {
      throw new LlmError(`adapter "${adapter.id}" takes tools over MCP (toolMode mcp), which cannot make a model call a tool: tool_choice ${choice} needs toolMode emulate or auto`, {
        status: 400,
        type: 'invalid_request_error',
        provider: adapter.id,
      });
    }
    if (!mcp) throw new LlmError(`adapter "${adapter.id}": toolMode mcp, and this keysmith has no MCP bridge — set toolMode emulate or auto`, { status: 503, provider: adapter.id });
    const c = mcp.check(adapter, spec, ctx);
    if (!c.ok) {
      const status = c.status || 503;
      const e = new LlmError(`adapter "${adapter.id}": the MCP bridge cannot take this request (${c.reason}${c.why ? `: ${c.why}` : ''})`, {
        status,
        ...(status === 400 ? { type: 'invalid_request_error' } : {}),
        provider: adapter.id,
      });
      if (c.retryAfter) e.retryAfter = String(c.retryAfter);
      throw e;
    }
    return { engine: 'mcp' };
  }
  // auto
  if (forced) return { engine: 'emulate' };
  if (!mcp) return { engine: 'emulate', fallback: 'no_bridge' };
  const c = mcp.check(adapter, spec, ctx);
  if (!c.ok) return { engine: 'emulate', fallback: c.reason || 'bridge_refused' };
  return { engine: 'mcp' };
}

/**
 * The events of one CLI or UHP leg answering a tool request: the engine pickEngine chose, with a
 * `tool_mode` event (which engine, and why not the one auto picks first) in front of its first
 * answer event. `state.mode` follows the engine as it starts, for a header written before the
 * answer is known. In auto, a bridge (or native UHP tool request) that fails before any call or
 * text went out hands the same request to EMULATE — unless the failure is one that must never be
 * retried another way (`noFallback`: the bridge's foreign-tool tripwire is a security event, not
 * a slow engine; a 409 for a result another request is answering).
 *
 * The bridge is told who asks (`caller`, the gateway key's hash), for which leg (`target`) and
 * on which face (`face`: the ids it hands out are that face's); its `bridge` event (which
 * session, reached how) rides on the `tool_mode` event, for the usage row.
 *
 * A failure says which engine failed (`toolMode`, and `fallback` when it was not auto's first
 * pick) next to what the engine spent (`usage`, `retries`: emulate.js), for the usage row.
 */
export async function* toolEvents(
  { adapter, model, target = null, effort = null, sent = null },
  { spec, messages, plain, signal, includeReasoning = false, maxTokens, state = null, mcp = null, log = () => {}, caller = '', face = 'openai', harnessId = null, trace = null },
) {
  const ctx = { messages, caller, target: target || `${adapter.id}/${model}`, effort };
  const pick = pickEngine(adapter, spec, mcp, ctx);
  if (pick.engine === 'plain') {
    // tool_choice none: the model may not call a tool, so the CLI answers in text — with the
    // history (earlier calls, fenced results) rendered the EMULATE way, and no session resumed.
    if (state) state.mode = 'emulate';
    const rendered = { system: '', prompt: renderPrompt({ spec, messages }) };
    const events = adapter.complete({ model, messages: plain, session: null, signal, maxTokens, includeReasoning, effort, rendered, harnessId, trace, sent });
    yield* withMode(dropSessions(events), 'emulate', null);
    return;
  }
  let fallback = pick.fallback || null;
  let carried = null;
  let again = [];
  let failure = null; // what the source failed with in the native turn
  if (pick.engine === 'uhp') {
    if (state) state.mode = 'uhp';
    const held = [];
    let started = false;
    const said = () => ({ type: 'tool_mode', mode: 'uhp' });
    try {
      const stream = adapter.complete({
        model,
        messages,
        session: null,
        signal,
        maxTokens,
        includeReasoning,
        effort,
        tools: spec.tools,
        toolChoice: spec.choice,
        harnessId,
        trace,
        sent,
      });
      for await (const evt of stream) {
        if (!started && evt.type === 'error') {
          throw Object.assign(eventError(evt, adapter.id, 502), {
            fallbackReason: evt.code || null,
            noFallback: !!evt.noFallback,
          });
        }
        if (!started && evt.type !== 'delta' && evt.type !== 'tool_call') {
          held.push(evt);
          continue;
        }
        if (!started) {
          started = true;
          yield said();
          yield* held.splice(0);
        }
        yield evt;
      }
      if (!started) {
        yield said();
        yield* held.splice(0);
      }
      return;
    } catch (e) {
      const told = turnUsage(held, e);
      if (started || (adapter.toolMode || 'auto') !== 'auto' || signal?.aborted || e?.noFallback) {
        if (told && e && typeof e === 'object') e.usage = told;
        throw engineFailed(e, 'uhp', fallback);
      }
      fallback = typeof e?.fallbackReason === 'string' && e.fallbackReason ? e.fallbackReason.slice(0, 40) : 'uhp_failed';
      const refusedHere = ['localLimit', 'accountClosed', 'notAsked', 'clientError'].some((k) => e?.[k]);
      carried = told ?? (refusedHere ? null : silentTurn(adapter, 'uhp'));
      // EMULATE asks the same source again: the usage row counts what was sent before it as its `retries`.
      if (carried) again = Array(1 + (e?.retries || 0)).fill({ type: 'retry', reason: fallback, message: 'native UHP tools failed before any call' });
      // A source that only does not know native tools answered, and did not fail.
      if (fallback !== 'uhp_tools_ignored') failure = sourceFailure(e);
      log(`${adapter.id}/${model}: native UHP tools failed before any call (${fallback}: ${String(e?.message || e).slice(0, 160)}); this request runs as EMULATE`);
    }
  }
  if (pick.engine === 'mcp') {
    if (state) state.mode = 'mcp';
    const held = [];
    let started = false;
    let bridge = null;
    const said = () => ({ type: 'tool_mode', mode: 'mcp', ...(bridge ? { bridge } : {}) });
    try {
      for await (const evt of mcp.run(adapter, { model, spec, messages, signal, includeReasoning, ...ctx, face })) {
        if (evt.type === 'bridge') {
          bridge = { session: evt.session, path: evt.path, turn: evt.turn };
          continue;
        }
        // An error before any answer is the bridge failing, whether it threw or said so.
        if (!started && evt.type === 'error') throw Object.assign(eventError(evt, adapter.id, 502), { fallbackReason: evt.code || null, noFallback: !!evt.noFallback });
        if (!started && evt.type !== 'delta' && evt.type !== 'tool_call') {
          held.push(evt);
          continue;
        }
        if (!started) {
          started = true;
          yield said();
          yield* held.splice(0);
        }
        yield evt;
      }
      if (!started) {
        yield said();
        yield* held.splice(0);
      }
      return;
    } catch (e) {
      // What the bridge's run spent is spent: it goes into EMULATE's usage, or onto the error. The
      // bridge reports a turn's spend on its failure (`usage`: every model step of the turn so
      // far), or in a usage event before it: two reports of one turn, so per field the larger
      // (the gateway's rule for one run), never their sum.
      const told = turnUsage(held, e);
      if (started || (adapter.toolMode || 'off') !== 'auto' || signal?.aborted || e?.noFallback) {
        if (told && e && typeof e === 'object') e.usage = told;
        throw engineFailed(e, 'mcp', fallback);
      }
      fallback = typeof e?.fallbackReason === 'string' && e.fallbackReason ? e.fallbackReason.slice(0, 40) : 'bridge_failed';
      carried = told ?? (bridge ? silentTurn(adapter, 'mcp') : null); // no `bridge` event: no CLI was started
      log(`${adapter.id}/${model}: the MCP bridge failed before any call (${fallback}: ${String(e?.message || e).slice(0, 160)}); this request runs as EMULATE`);
    }
  }
  if (state) state.mode = 'emulate';
  yield* withMode(emulate(adapter, { model, effort, spec, messages, signal, carried, again, failure, sent }), 'emulate', fallback);
}

/** `tool_mode` in front of the first event that is part of the answer (or its end); a failure marked with the engine's mode. */
async function* withMode(events, mode, fallback) {
  let said = false;
  try {
    for await (const evt of events) {
      if (!said && !['reasoning', 'retry', 'cut'].includes(evt.type)) {
        said = true;
        yield { type: 'tool_mode', mode, ...(fallback ? { fallback } : {}) };
      }
      yield evt;
    }
  } catch (e) {
    throw engineFailed(e, mode, fallback);
  }
}

/** `e`, marked with the engine that failed (and why it was not auto's first pick). */
function engineFailed(e, mode, fallback) {
  if (!e || typeof e !== 'object') return e;
  e.toolMode ??= mode;
  if (fallback) e.fallback ??= fallback;
  return e;
}

/** What an engine's failed turn spent: its held usage events and the usage its error carries are reports of one turn. */
const turnUsage = (held, e) => mergeReports(held.map(usageOfEvent).reduce(mergeReports, null), e?.usage);

/** An engine that was asked, failed and named no counts: unknown, so what the next engine counts is not taken for all of it. */
const silentTurn = (adapter, mode) => unknownUsage(`${adapter.id} reported no token counts before it failed (${mode})`);

async function* dropSessions(events) {
  for await (const evt of events) if (evt.type !== 'session') yield evt;
}

/**
 * Whether every tool name still fits a model's function-name limit behind a bridge's prefix
 * (agy shows a bridge tool as `mcp_ks<rid6>_<tool>`, and Gemini takes at most 64 characters).
 * For a bridge's `check`: a name that does not fit is EMULATE's (`name_too_long`).
 */
export function namesFit(spec, prefixLength, max = 64) {
  return (spec.tools || []).every((t) => prefixLength + String(t.name).length <= max);
}

/** The unsupported entries of a spec, named for an error message (no more than four). */
export function describeUnsupported(spec) {
  const list = (spec.unsupported || []).map((u) => (u.name ? `${u.type} "${String(u.name).slice(0, 40)}"` : u.reason ? `${u.type} (${u.reason})` : u.type));
  return list.slice(0, 4).join(', ') + (list.length > 4 ? ` and ${list.length - 4} more` : '');
}
