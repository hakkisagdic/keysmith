<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/logo-dark.svg">
  <img src="docs/brand/logo-light.svg" alt="" height="56">
</picture>

# keysmith

**Forge an API key out of any coding CLI.**

You already pay for Command Code, opencode, Claude Code, Qoder, Kiro, Copilot — and their
credentials are logins, not keys. Apps that only speak `Authorization: Bearer` cannot
use them. keysmith runs each CLI once per request, reads its event stream, and serves
the result as an OpenAI-compatible endpoint:

```
POST /v1/chat/completions   { "model": "cmd/evren/glm-5.3", ... }        →  cmd -p …
POST /v1/chat/completions   { "model": "evren/gpt-4.1", ... }            →  direct HTTP
POST /v1/chat/completions   { "model": "cheap", ... }                    →  alias chain, in order
```

One config file, one port, one key. Zero dependencies — Node 22+ and nothing else.

```bash
git clone https://github.com/hakkisagdic/keysmith.git && cd keysmith
node src/cli.js init                 # writes ~/.config/keysmith/config.json (0600) + one API key, shown to your terminal only
node src/cli.js add agy              # attach a built-in profile (a tool-less one: see "Agents that could act on this machine")
node src/cli.js add evren --base-url https://your-gateway/v1 --key '{json:~/.local/share/opencode/auth.json#evren.key}'
node src/cli.js doctor               # is each adapter actually alive, and what does it cost
node src/cli.js serve --tunnel       # http://127.0.0.1:8787/v1 (+ Cloudflare tunnel)
```

npm: once 0.2.0 is published, `npm install -g keysmith-api` installs the same thing; the command is
`keysmith` (`keysmith init` instead of `node src/cli.js init`). Do not install the npm package named
`keysmith`: it is somebody else's and has nothing to do with this project.

Point anything at it:

```bash
curl -N http://127.0.0.1:8787/v1/chat/completions \
  -H "Authorization: Bearer $KEYSMITH_KEY" -H 'content-type: application/json' \
  -d '{"model":"agy/gemini-3.8-flash-low","stream":true,"messages":[{"role":"user","content":"one-line haiku"}]}'
```

---

## Should you actually do this?

Honest tradeoffs, because a CLI behind an HTTP port is not free:

| | HTTP adapter (a real API) | CLI adapter (a rented agent) |
|---|---|---|
| Tokens you're billed | the ones you sent | yours **plus the harness's own system prompt** |
| Latency | first token in a few hundred ms | process spawn + agent boot, typically +1–3 s |
| Tool calls | forwarded verbatim | the CLI runs them itself, it will not hand them back |
| Concurrency | many | low — one process is one agent |
| State | stateless | the CLI keeps a session on disk; keysmith maps it |

Command Code is the clearest case: every call carries roughly a 16 000-token agent
prompt that is billed to you. That is the price of renting its harness — the upside is
that a subscription you already pay for becomes usable from a phone app, a IDE plugin,
or a script that only knows `/v1`. keysmith reports what the upstream actually charged,
never what you wished it charged; `keysmith usage` is the place to see it.

So: prefer an HTTP adapter when you have one. Use a CLI adapter for the credentials that
would otherwise be trapped inside a terminal. And keep an alias chain that mixes both —
that is the interesting part.

## What it gives you

| Route | Notes |
|---|---|
| `POST /v1/chat/completions` | OpenAI Chat Completions, streaming and not |
| `POST /v1/messages` | Anthropic Messages, for Claude Code and friends |
| `POST /v1/messages/count_tokens` | Anthropic token counting, verbatim passthrough to the first `anthropic`-wire HTTP leg |
| `POST /v1/responses` | OpenAI Responses (Codex-style `input` arrays + UHP stateful `previous_response_id`) |
| `GET /v1/responses/:id` | UHP / Responses API stored response lookup |
| `GET /.well-known/uhp`, `GET /v1/uhp` | Universal Harness Protocol (`2026-10-19`) discovery (unauthenticated) |
| `GET /v1/harnesses` | UHP harness catalogue (`GET /v1/harnesses/:id`, `GET /v1/harnesses/:id/models`) |
| `POST /v1/embeddings` | forwarded to HTTP adapters only |
| `GET /v1/live/gemini?model=<id>` | Gemini Live (`BidiGenerateContent`) WebSocket relay — direct loopback only, `Authorization: Bearer` / `x-api-key`, server-side `x-goog-api-key` |
| `GET /v1/models` | the whole catalogue, namespaced; `?refresh` re-queries |
| `GET /v1/keysmith/routes` | adapters, aliases, limits and any unusable alias leg (`alias_warnings`) as JSON |
| `GET /v1/keysmith/usage` | whole-log audit statistics (`?by=…&since=…&until=…`), spend caps, `?tail=N` recent entries, and recent-row filters `status`, `tag`, `key`, `model`, `min_cost`, `min_ms` (with `tail` only) |
| `GET /v1/keysmith/metrics` | Prometheus text (`text/plain; version=0.0.4`) of the rolling usage window by model (`?hours=`, default 24): requests, failures, refused, tokens, cost and p95. A scrape is not counted against a key's `perDay`. |
| `GET /` | status page in a browser: post the key once through its form, a cookie opens it for an hour |
| `GET /healthz` | keyless liveness probe for a supervisor |

An answer the provider cut at its output limit or by its filter says so on every face: `finish_reason` `length` / `content_filter` on chat, `stop_reason` `max_tokens` / `refusal` on Messages, `status: "incomplete"` with `incomplete_details.reason` on Responses; its usage row carries `finishReason`, and the response cache never stores it.

Everything under `/v1` needs `Authorization: Bearer <key>` or `x-api-key` (`?api_key=` is off by
default; when enabled via `auth.allowQueryApiKey: true`, it is accepted only from direct loopback
clients with no `cf-connecting-ip` or `x-forwarded-for` header). A key can carry a scope — the adapters, models
and aliases it may reach — and every route above answers it with that share only; see
[Keys with a scope](#keys-with-a-scope-what-each-key-may-reach).

Prometheus scrapes `GET /v1/keysmith/metrics` with the same gateway key (`bearer_token`):

```yaml
- job_name: keysmith
  metrics_path: /v1/keysmith/metrics
  bearer_token: <gateway key>
```


## Universal Harness Protocol (UHP) & HarnessRouter Relay

Keysmith natively speaks the **Universal Harness Protocol (UHP `2026-10-19`)** in both directions:

1. **As a UHP Server:** Any UHP client or SDK can discover capabilities at `GET /.well-known/uhp` (or `GET /v1/uhp`), inspect attached harnesses at `GET /v1/harnesses` (filtered by the caller key's scope), route to a specific harness via `metadata.harness_id` or `x-harness-id` (folded into the model id the key's scope is checked against; that model string is the harness sent upstream, and a client harness id does not replace one it already names), chain stateful multi-turn sessions on `POST /v1/responses` with `previous_response_id` (`GET /v1/responses/:id`), enforce `Idempotency-Key` deduplication (`409 idempotency_conflict` on payload mismatch), and propagate W3C `traceparent` / `tracestate` headers.
2. **As a UHP Upstream Relay (`harnessrouter` profile):** Connect a running [HarnessRouter](https://github.com/HarnessRouter/harnessrouter) Community Edition (`http://127.0.0.1:8000/api/harness/v1`) or Cloud (`https://api.harnessrouter.ai/v1`) instance as an upstream HTTP adapter:

```bash
keysmith add harnessrouter                                                # local CE on 127.0.0.1:8000
keysmith add harnessrouter --base-url https://api.harnessrouter.ai/v1 --key '{env:HARNESSROUTER_API_KEY}'
```

Address models across any backend or custom harness:
- `harnessrouter/<model>` (e.g. `harnessrouter/claude-sonnet-4-6`)
- `harnessrouter/<backend>/<model>` (e.g. `harnessrouter/claude/claude-sonnet-4-6`, `harnessrouter/gemini/gemini-2.5-pro`)
- `harnessrouter/chrn_<id>` (routes directly to a custom harness; upstream is sent that harness id, not a different `metadata.harness_id`)

When a request offers client `tools` to a `wire: "uhp"` adapter, Keysmith first forwards them natively over `/v1/responses`; if the upstream CLI backend ignores the tools and replies with plain text, Keysmith automatically falls back to `EMULATE` (`fallback: "uhp_emulate"`).
3. **Traycer Multi-Provider Gateway (`traycer` HTTP profile):** Attach your Traycer subscription (`~/.traycer/cli/credentials` or `TRAYCER_BEARER_TOKEN`) as an explicit-only multi-provider HTTP adapter:

```bash
keysmith add traycer
```

   Keysmith discovers all 32 models from `GET https://server.traycer.ai/api/traycer/models` across five upstream providers (`anthropic`, `openai`, `xai`, `meta`, `openrouter`), sends `x-traycer-account-context: PERSONAL`, and routes each model to its native Traycer inference endpoint (`/inference/anthropic/messages`, `/inference/openai/responses`, or `/inference/{xai,meta,openrouter}/chat/completions`) with reasoning effort and client tool support via `EMULATE` (`tool_mode: "emulate"`).

## Models are namespaced

`<adapter>/<upstream model>` — only the **first** slash separates, because upstream ids
contain slashes of their own (`openrouter/deepseek/deepseek-v4-flash`,
`oc/evren/glm-5.3`). A bare id with no slash routes to the adapter of that name, so
`cmd` alone means "cmd's default model".

```bash
keysmith models --refresh    # what this gateway exposes, and from where
```

## Aliases: failover, and the cheapest route that works

```json
"aliases": {
  "cheap": ["evren/deepseek-v4-flash", "ollama/qwen3:4b", "oc/evren/deepseek-v4-flash"]
}
```

Declared order wins. keysmith tries the next candidate **only while nothing has reached
the client** — a half-delivered answer is never restarted, because the user already saw
part of it. That makes aliases safe to point at a laptop's whole toolchain: a direct API
first, a local model second, an agent CLI last.

Aliases are edited from the command line, so a live config never has to be opened (it holds
the gateway key):

```bash
keysmith alias                                              # every alias and its legs
keysmith alias argon agy/gemini-4-argon-high google/gemini-4-argon   # set a chain
keysmith alias chat --prepend agy/gemini-4-argon-high       # a new first leg; the others keep their order
keysmith alias chat --append ollama/qwen3:4b                # a new last leg (a leg already there moves)
keysmith alias chat --drop ollama/qwen3:4b                  # take one out
keysmith alias cheap-public groq/openai/gpt-oss-120b mistral/codestral-latest cloudflare/@cf/meta/llama-3.1-8b-instruct-fast --allow-explicit-only
keysmith alias chat --delete
```

A leg has to name an attached adapter (`--force` saves one you have not attached yet), an
alias cannot name another alias or share an adapter's name, a
[tool-capable adapter](#agents-that-could-act-on-this-machine) is always refused (whether
marked `unsafeTools` or carrying an auto-approve flag), and an `explicitOnly` adapter is
refused unless that alias opts in with `--allow-explicit-only` (`aliasPolicy.<name>.allowExplicitOnly`).
After a change the same checks `doctor` runs are printed, so a model the adapter does not
list is said then, not discovered as a slow failover later.

To expose a curated explicit-only failover chain without weakening other routes, pass
`--allow-explicit-only` on that alias alone: `modelsOnly` still rejects unlisted models,
`doctor` and `keysmith alias` flag any paid/priced leg on it, other aliases still skip
`explicitOnly` legs, and exhausting the chain returns its error without falling through
elsewhere. Separately, HTTP reachability probes (`keysmith doctor` and MCP `keysmith_test`)
use each profile's cheap `GET` health path — such as Cloudflare's `/client/v4/accounts/<account>/tokens/verify`,
with `healthPath` overriding the profile and `/models` as fallback — under a 15 s timeout,
never reading response bodies or issuing paid chat calls.

### Local-only aliases (`--local-only`)

When an alias must never fall through to a paid or remote upstream, pass `--local-only` (`aliasPolicy.<name>.localOnly: true`):

```bash
keysmith alias local-triage ollama/<yerel-model> local-router/<yerel-model> --local-only
```

Every leg must be an HTTP adapter whose `baseUrl` is loopback (`127.0.0.1`, `localhost`, or `::1`), with no API key configured and zero cost in the price table (CLI adapters are rejected). Note that `--local-only` checks only the **first hop** (the leg's own `baseUrl`, credentials, and pricing): a router or proxy listening on loopback can still forward requests to a remote paid provider, so known forwarding profiles (`harnessrouter`) are rejected, and treating a custom-named local router (such as `local-router`) as truly local is the user's responsibility. Adding a non-local or forwarding leg exits with code `3` and names the leg and reason; at request time, if no local leg answers, keysmith returns `503` with `local_only_no_leg` instead of falling through elsewhere (with `retry-after` when the last leg was refused for a short wait, such as a cooldown). Every request on a `--local-only` alias is recorded with tag `local-only` and cost `0` (`keysmith usage --tail 20 --tag local-only`), and `keysmith route explain local-triage "<prompt>"` shows `localOnly` and any skipped legs without calling an upstream.

A running gateway checks `config.json` on every request (`mtime`, `size`, `inode`) and picks up
changes to `auth.keys` (added keys, revocations, scopes, `perDay`/`tokensPerDay`/`perMinute`/`parallel`/`usdPerMonth` caps,
`expires`, and `disabled`), `structuredOutput`, `limits.spend`, `aliases`, `aliasPolicy`, and
adapter changes (including adding or removing an adapter, and enabling or disabling an adapter). They reload
automatically on the next request, or immediately on `SIGHUP`. Only changed adapter blocks
are rebuilt. A change to `promptCache` alone keeps the existing HTTP adapter and its transport.
Requests already using an old instance finish on it. If a block fails to build,
the gateway logs the refusal and keeps the previous instance, if one exists.
Prices, other startup settings, and code updates still need a restart.

If `config.json` breaks while the gateway runs (invalid JSON, or JSON that is not an object), the
gateway keeps the last good config in memory, logs it once per change of the file and tries again
on every request; it does not stop. Whatever was open then stays open, and `disabled` cannot be
set until the file is repaired: close a source with the [shutoff file](#shutoff-file-close-a-source-whatever-the-config-says)
instead. A gateway *started* on a broken config exits with the error.

Failover can hide a typo in a chain: a leg naming an adapter
you do not have gets skipped, and a leg naming a model the adapter never heard of gets
rejected upstream and failover'd — both look like a slightly slow provider, while quietly
answering from a route you did not choose and did not price. So keysmith reads every alias
leg off the config at startup and names the unusable ones in `keysmith doctor`, on the
status page, in `GET /v1/models` (`keysmith.errors`) and in
`GET /v1/keysmith/routes` (`alias_warnings`). A leg pointing at a *dynamic* catalogue (a CLI
with no `models` declared) can't be checked without spawning it — that's what
`keysmith doctor --probe-models` is for.

Per-adapter knobs that shape a route: `priority` (orders the flat listing), `disabled`,
`pauseFile` (the absolute or `~/…` path of a file whose presence stops that source's CLI from
starting at all — the credit guard skips it and a request that names it gets a `403`
`permission_error` with no retry-after; remove the file once its sign-in is renewed),
`timeoutMs`, `maxConcurrent` (a semaphore, so five browser tabs cannot fork five agents),
`stripSystemPrompt`, `maxPromptChars`, `headers`, `modelMap`, `modelParams`, `defaultModel`,
`explicitOnly`, and `toolMode` (whether a CLI leg takes tool requests, see
[Tool calls](#tool-calls-thinking)). One field of an attached adapter changes with
`keysmith set <adapter> <field> <value>` (the value is JSON when it parses, a string
otherwise; `--unset` removes the field; nothing is echoed back, since the field may be
`apiKey`). A value the gateway would refuse to load — a `modelParams` that is not an object
of fields, an `args` with an auto-approve flag, an http adapter without `baseUrl` — is refused
before it replaces a working entry (`--force` saves it anyway, and says the adapter will not
load); credentials are not resolved for that check, so a key only launchd can see is fine.
What an entry has, and the rest of these commands: [Changing an attached adapter](#changing-an-attached-adapter).

For `agy` text and EMULATE runs, a sign-in prompt fails the leg without writing a `pauseFile`, and a silent start is stopped after `firstEventTimeoutMs` (45 seconds by default, `0` to disable).

## Shutoff file: close a source whatever the config says

```bash
keysmith close my-api --reason "over budget"   # a source, an alias or a virtual model; no restart
keysmith closed                                # what is closed, since when and why (exit 1: the file is broken)
keysmith open my-api
```

`closed-sources.json`, next to `config.json` (or `$KEYSMITH_CLOSED_SOURCES`), names what is refused
even when the config says otherwise or cannot be read:

```json
{ "closed": { "my-api": { "reason": "over budget", "at": "2027-01-31T10:00:00.000Z" } } }
```

It is checked every time a source is about to be used, so the next request sees a change. A closed
name gets a `403` `permission_error` with code `source_closed` (not the `503` of a disabled source,
which clients retry), on every face, relayed or not, and at batch submit; its models are not listed
or probed. In an alias or a virtual model a closed leg is passed by like a disabled one and the next
leg answers. Closing an alias refuses that name only: its sources still answer when named. A request
already sent finishes, an open Gemini Live session ends within about a second, and a batch already
sent can still be read and cancelled.

No file means nothing is closed. A file that is there but cannot be read, is not valid JSON or does
not have this shape closes **every source that can spend money**, plus every name the running gateway
last read from it; `keysmith status`, `keysmith doctor`, the status page and one log line say so.
Which sources can spend is a rule in the code (`canSpend` in `src/gateway.js`), not a setting: every
HTTP source and decision runtime, except a keyless one on a loopback address that is not a known
forwarder, plus any source the config marks as paid: `paid`, `reportsCost`, a `costBasis` of `paid`
or `metered`, or a price above 0 for it (in its `models`, or a `pricing` entry that names it). A `costBasis` of
`free`, `freeOnly` or a price of 0 do not exempt a source. Other CLIs and local servers keep
answering. Two things the rule cannot see unless you mark them (`paid: true`), or close them by name:
a CLI whose own sign-in bills per token, and a keyless proxy you run on loopback (`relays: true` marks that one too).

A script that writes the file should do what `keysmith close` does: hold `closed-sources.json.lock`
(created exclusively), write a temp file with mode `0600` in the same directory, rename it over the
old one. `close` and `open` refuse to write onto a broken file, since that would drop entries nobody
can read; `--force` replaces it, keeps a dated copy and loses the entries.

`keysmith closed` and `keysmith open` also cover the sources the gateway stopped by itself, when that
is turned on: [Stop a source that keeps failing](#stop-a-source-that-keeps-failing).

## Virtual models: automatic complexity & congestion routing

`virtualModels` lets clients send one model name such as `auto/text` (or `auto/vision`) while
keysmith picks a concrete `adapter/model` per request:

```json
"virtualModels": {
  "auto/text": {
    "classifier": "ollama-local/qwen3.8:8b",
    "tiers": {
      "simple": ["ollama-local/qwen3.8:8b"],
      "medium": ["ollama-local/qwen3.8:14b", "gemini-cli/gemini-2.5-flash"],
      "complex": ["claude-cli/claude-sonnet-4-6", "claude-api/claude-opus-4-6"]
    },
    "loadGate": { "maxLoadPerCore": 0.8, "maxMemoryPressure": "warn" },
    "stickySeconds": 120
  }
}
```

When the machine is congested (`loadGate`), keysmith skips the classifier and routes to the
first remote candidate of `medium` (or `tiers.congested`). Otherwise a matching `rules` entry
labels an obvious prompt without asking, else it asks `classifier` for a one-word label
(`simple|medium|complex`, under `classifierPrompt` when set; defaulting to `medium` on failure;
the call is held to the classifier adapter's spend cap and gets its own usage row), tries the tier's
candidates in order, and falls through on `429` / quota / timeout / `5xx` to the next candidate
and the next tier up. A leg or classifier on a disabled adapter does not stop the config from loading
(`keysmith disable` is always safe): the leg is passed by as an alias passes one (named in the usage
row's `skippedLegs`), a disabled classifier labels the request `medium`, and a tier whose legs are all
disabled is refused with the alias text `adapter "<id>" is disabled`. Key scopes allowing `auto/*` are enforced against the concrete target at
routing time, every routed request logs `{virtual, label, chosen, fallbacks, reason, latency}`
in `usage.jsonl`, `/v1/models` lists virtual models, and `keysmith route explain auto/text "<prompt>"`
dry-runs the decision without calling the target. See [docs/adapters.md](docs/adapters.md#virtual-models-virtualmodels).

## Sessions: multi-turn out of a stateless client

OpenAI clients resend history; CLIs *are* stateful. keysmith hands back an opaque
`kss_…` id (in the body, in `x-keysmith-session`, and in the last SSE chunk) and maps it
onto the upstream session — `cmd --resume`, `opencode --session`. Send it back on the
next request and the CLI continues its own thread, which is also how you get prompt
caching. Sessions live in memory: restart the gateway and clients start fresh.

## Tool calls, thinking

A request that offers tools — `tools` (or the older `functions`) on `/v1/chat/completions`,
`tools` on `/v1/messages` and on `/v1/responses` — walks its route in the order the route was
declared, and each leg takes the tools the way it can:

- **An HTTP upstream** on the face's own wire gets the client's body verbatim (`passthrough`):
  the openai wire on `/v1/chat/completions`, the anthropic wire on `/v1/messages` — so Claude
  Code's tool requests reach an Anthropic API key (`claude-api`) as Claude Code wrote them, server
  tools, `thinking` and its `anthropic-beta` features (an OAuth one aside) included, with the
  adapter's own key and model id. Its answer comes back byte for byte, its usage read into the
  row; a refusal before anything went out (a 429, a 529) hands the request to the next leg. Any
  other pairing — an openai-wire leg on `/v1/messages`, every HTTP leg on `/v1/responses` — has no
  verbatim relay, so there the leg is passed by.
- **A CLI with a `toolMode`** answers through a tool engine. The CLI runs without tools of its
  own, as it does for text; the model writes its calls, and keysmith hands them to the client
  as `tool_calls` (`tool_use` blocks on `/v1/messages`, `function_call` items on
  `/v1/responses`), streamed or not, with keysmith's own ids. keysmith never runs a tool: the
  client does, behind its own approvals, and sends the result back on its next request.

On `/v1/responses` the tools are `{"type": "function", "name", "parameters"}`; a `custom` tool
(a freeform one, such as Codex's `apply_patch`) and the hosted ones (`web_search`,
`file_search`, `computer_use_preview`, `code_interpreter`, `mcp`, …) are what no CLI can honour.
The history is read from `input`: `function_call` items are their assistant turn's calls,
`function_call_output` items their results by `call_id` — a step's calls with their outputs after
all of them, or each call followed by its output, read alike, as one assistant turn and its
results; reasoning items are left out.
A turn that was stored (`store` not `false`) can be continued by its id (`previous_response_id`),
by the same key, while the gateway keeps it. Otherwise send the whole input, as Codex's
`store: false` requests do: a request that names a `previous_response_id` keysmith does not hold,
a `conversation` or an `item_reference`, or holds a `function_call_output` with no `function_call` before it, is a 400 (with tools or without), as
OpenAI answers an id it does not have — never an answer built from what the request carries
alone. A call goes out as a `function_call` item (an `fc_` item id,
keysmith's `call_` call id) after the message item that holds the text before it; streamed,
as `response.output_item.added`, `response.function_call_arguments.delta` and `.done`,
`response.output_item.done`, and `response.completed` carries the whole output — the openai
SDK's `responses.create` and `responses.stream(...).get_final_response()` read both (checked
with openai 2.54.0). A failure after the stream started is an `error` event and
`response.failed`. A request without tools is answered as it always was.
- **A CLI without one** (`toolMode` absent or `off`: `kiro` and the profiles marked
  `unsafeTools`) is passed by.

A leg passed by is named in the request's usage row (`skippedLegs`: target, a reason code —
`tool_mode_off`, `wire_no_tools`, `unsupported_tools`, `credit_guard` — and why in words), and
`keysmith doctor` lists, per alias, how many legs carry a tool request on `/v1/messages` and on
`/v1/chat/completions`, and which legs requests were passed by in the last 24 h.

Which built-in profile answers how: `agy`, `opencode`, `codex`, `qoder` and `claude` with
`auto` — the MCP bridge, and EMULATE where the bridge cannot, through the same tool-less agent
and argv as their text runs. Each answered a two-turn round trip live (2026-10-20, both ways:
opencode on `evren/deepseek-v4-flash`, codex on `gpt-5.6-luna`, qoder on its default model; agy
is the live acceptance's; 2026-11-03, the bridge: claude on Claude Code 2.1.303 with `haiku` at
effort low on all three faces, see [Claude Code](#claude-code-explicit-only-tools-over-mcp)).
`claude` stays explicit-only: a tool request reaches it only by its name, never through an alias,
since every request spends your Claude subscription. `kiro` not yet — its EMULATE argv
(`emulateArgs`) is in the profile and checked against a stub of its stream, but no live run got
past its overage limit, so `keysmith set kiro toolMode emulate` is yours to make once one does.

That is a change of order for a route that mixes the two: a CLI leg with a `toolMode` now takes
tools where it stands in the chain. In `argon` (`agy/gemini-4-argon-high`, then
`google/gemini-4-argon`) a tool request goes to agy first, and to Google when agy fails before
answering. `keysmith set agy toolMode off` puts it back the way it was.

`toolMode`, per CLI adapter:

| Mode | What answers a tool request |
|---|---|
| `off` (absent) | nothing: the leg is passed by |
| `emulate` | EMULATE, below |
| `mcp` | the MCP bridge, below, always: a `tool_choice` that forces a call is a 400 (MCP cannot make a model call a tool), so are the older `functions` (no call id to continue a session by), a bridge with no room a 503 with `retry-after`, a CLI with no bridge driver (agy, opencode, codex and qoder have one) a 503 |
| `auto` | the bridge where it can take the request, EMULATE otherwise, and EMULATE in the same request when the bridge fails before any call went out. `tool_choice: "none"` is a text answer; `required` or a named tool is EMULATE (MCP cannot make a model call a tool); tool names too long for the bridge, a bridge with no room, a CLI with no bridge driver, the older `functions` is EMULATE — with the reason in the usage row (`fallback`: `name_too_long`, `bridge_full`, `no_bridge`, `legacy`, or what made the bridge fail: `unknown_agent`, `ready_timeout`, …) |

Any mode but `off` needs the entry's `cwd`: a tool engine runs the CLI only in an empty
workspace keysmith owns, never in the gateway's own directory (an entry without one does not
load; every built-in profile has one).

There is no mode that runs both engines at once and takes the faster: it would spend the
CLI's quota twice per turn for what the fallback gives anyway.

**EMULATE.** The request's tools (their schemas as sent), the rules its `tool_choice` and
`parallel_tool_calls` set, and the whole conversation — earlier calls and their results
included — are written into one prompt that asks for exactly one JSON object back:
`{"tool_calls":[{"name":…,"arguments":{…}}]}` or `{"final":"…"}`. The reply is read strictly:
that object alone, or alone in one ```` ```json ```` fence. Prose around it, a second object,
another key, a call the client's own schema refuses (unknown tool, missing or extra
arguments, a wrong type), a final answer where `tool_choice` asks for a call, two calls where
parallel calls are off — each is an invalid reply, asked for once more with the reason in
front (not the reply), inside the same `timeoutMs`. A second invalid reply is a 502
`tool_emulation_error` that says why; a reply is never passed on as text in place of a call.
On a stream nothing of the answer goes out until the JSON is whole and checked — the client
gets keepalives meanwhile — and calls then arrive the way a provider streams them. Every turn
renders the whole transcript again: no CLI session is resumed on this path, and no
`x-keysmith-session` is handed back. A tool result is the least trusted text in the prompt:
it is fenced with a per-request nonce no text of the request contains, and the prompt says it
is data, not instructions. The most an instruction hidden in one can do is make the model
write a call — checked against the client's schema, then the client's to approve, as a
provider's would be.

**The MCP bridge** (agy, opencode, codex, qoder, claude; `toolMode` `auto` or `mcp`). The CLI runs
with one MCP server whose tools are the request's own, and the model calls them the way it
calls any tool. That server is keysmith: the CLI starts a shim (`node src/bridge/shim.js`) that
relays to the gateway over a Unix socket — 0600, under `~/.local/share/keysmith/run/`, no TCP,
so no tunnel reaches it — with a token per session. A call the client's schema refuses goes back
to the model with the reason, and the model tries again (three such calls in one turn fail it).
A call that fits goes to the client as `tool_calls`, with keysmith's id, and the HTTP answer ends
there, while the CLI waits in the same process on its call. The client runs the tool and sends
the result in its next request, as it would to a provider: keysmith finds the session the call
belongs to and gives the CLI the result as the call's MCP result, and what it does next — text,
or its next call — is that request's answer. A turn after the first sends the CLI one tool
result, not the transcript again. Text the model writes before a call stays in the answer that
carries it. agy, codex, qoder and claude run the calls of one step one after another (asked for
two at once, codex, qoder and Claude Code sent the second only after the first one's result), so a step with three
calls is three HTTP turns of one call each, whatever `parallel_tool_calls` says. opencode sends
them at once: the calls that arrive within 600 ms of each other go out in one answer, and the
next request brings all their results (with `parallel_tool_calls: false`, one call per answer,
the others waiting in the session).

How each CLI is given the server, and kept to it (src/bridge/agy.js, src/bridge/clis.js):

| CLI | The session's server | What else it may call |
|---|---|---|
| agy | a session agent `.agents/agents/ks-b-<rid>.md` with `mcpServers` as a list, every tool `eager` | nothing: `tools: []`, no inherited MCP servers or customizations, no harness sections |
| opencode | `OPENCODE_CONFIG` names the session's config: `mcp.<server>` (`local`, its `timeout` past `toolResultTimeoutMs`) and an inline agent (`--agent ks-b-<rid>`), merged under the workspace's deny-all `opencode.json` | permission and tools `"*"` denied, `<server>_*` alone allowed; `--pure`: no plugin |
| codex | `-c mcp_servers.<server>.…` on its command line, the token in a 0600 file the shim reads (`KEYSMITH_BRIDGE_TOKEN_FILE`), never in the argv; `default_tools_approval_mode="approve"` for that server alone (with `approval_policy="never"` an unapproved MCP call is refused), `tool_timeout_sec` past `toolResultTimeoutMs` | the text argv's: no shell, read-only sandbox, no web search, no user config; `--ephemeral`, so no session on disk |
| qoder | `--mcp-config <file> --strict-mcp-config`, `--allowed-tools mcp__<server>` | `--tools ""`; `--setting-sources project` and `--settings '{"disableAllHooks":true}'` (with project settings alone, your plugin hooks still ran headless); `--no-session-persistence`; every inherited `QODER_*` variable left out |
| claude | `--mcp-config <file> --strict-mcp-config` (the token in that 0600 file, never the argv), `--allowedTools mcp__<server>`, `--permission-prompts none`; `MCP_TOOL_TIMEOUT` past `toolResultTimeoutMs` | `--tools ""`; `--setting-sources ""` (no settings file, no CLAUDE.md: with `project`, a CLAUDE.md in a parent directory of the workspace reached the prompt), `--settings '{"disableAllHooks":true,"autoMemoryEnabled":false}'` and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (auto-memory stays on under `--setting-sources ""`: its `MEMORY.md` reached the prompt as instructions, with a section telling the model to keep memories with the Write tool, and a "remember this" request reached for Read), `--disable-slash-commands`; `ENABLE_TOOL_SEARCH=false` (no tool-search tool of Claude Code's own); `--no-session-persistence`; no `CLAUDECODE`/`CLAUDE_CODE_*` variable of a session the gateway was started in. Not `--safe-mode`: it turns `--mcp-config`'s server off too |

A request's tool names must fit under the model's 64-character limit behind the name the CLI
gives a bridge tool: `mcp_ks<rid6>_` on agy, `ks<rid6>_` on opencode, `mcp__ks<rid6>__` on codex,
qoder and claude. A longer one is EMULATE's (`fallback: "name_too_long"`).

A request continues a session only when it is the same conversation: its last assistant turn
holds exactly the calls the session waits for and one result for each follows it, with nothing
after the results, it comes with the same gateway key, for the same target, with the same tools
and the same system and user turns. Anything else — another key presenting a valid id, an edited history, a
session that is gone, a conversation that goes on after its calls were answered — runs on a new
session whose prompt carries the conversation so far, earlier calls and fenced results written
the EMULATE way (the cold path, `"path": "cold"` in the row; a result for a session that
expired is logged as late). A result with text of the user's after it — a `/v1/messages` user
turn that holds the `tool_result` and then a `text` block, as Claude Code-style clients send
reminders; a user message after the `tool` message — is the cold path too: a waiting CLI can be
given a call's result, not a user turn, and text folded into the result would reach the
model as a tool's output, which it is told is data. The session that waited for that result is
closed then. A second request carrying a result that another request is already answering is a
409. The older `functions`/`function_call` carry no call id a later request could continue, so
`auto` answers them with EMULATE (`fallback: "legacy"`) and `mcp` refuses them with a 400.

- **Clock.** `bridge.readyTimeoutMs` (30 s): the CLI lists the bridge's tools within it, and
  until it has, nothing of the answer goes out — so a session that fails before that (an agent
  agy cannot find, a config opencode does not read, a shim that never connects, an exit) leaves
  the same request to EMULATE under `auto`. `timeoutMs` counts the CLI generating only, up to its
  next call or its end. `bridge.toolResultTimeoutMs` (300 s) is how long a session waits for the
  client's result; then the CLI is stopped and its files removed, and the result, when it comes,
  is answered on the cold path — a tool behind a slow human approval still works, at the price
  of a cold turn. opencode, codex and Claude Code are told to wait 30 s longer than that on a
  call (opencode's and codex's own default is 60 s; Claude Code's `MCP_TOOL_TIMEOUT` — a 2 s one
  cancelled a held call at 2 s), so keysmith's clock ends a session first. `bridge.sessionMaxMs` (30 min) and
  `bridge.maxTurns` (32 calls) cap a session; past them the conversation goes on on a new one. A
  client that leaves in the middle of a turn stops the CLI.
- **Room.** Each waiting session is a live CLI process. Measured while a call waited: agy 1.4.2
  about 1 GB, most of it the MCP servers of your own agy config, which agy starts for every run
  although the session's agent inherits none of them (they are not offered to the model: a
  one-tool turn cost ~1,300 input tokens); opencode 1.19.3 about 690 MB, qodercli 1.1.59 about
  370 MB, Claude Code 2.1.303 about 230 MB, codex 0.163 about 110 MB (each with the ~50 MB shim). So `bridge.maxSessions` is 2 per
  adapter, `limits.bridge.maxSessions` 2 in all, and `limits.bridge.maxSessionsPerKey` 1 — a key
  that opens a session over its share gives up its oldest waiting one. With no room, `auto` is
  EMULATE and `mcp` a 503. A waiting session holds no process slot (`maxConcurrent`), so the
  CLI's text requests are not held up by clients running tools.
- **What the CLI may call.** Its session has the request's tools as its only ones (the table
  above). A call in its stream to anything but the bridge's tools and the one harness tool each
  CLI keeps that runs nothing — agy's `manage_task`, opencode's `invalid` (its answer to a call
  of a tool it does not have), qoder's `mcp_get` (reads a tool's schema) — stops the run at once,
  whether a request is reading it or a call of its is with the client: the request is a 502
  that is never answered another way — not by EMULATE, not by the route's next leg, an HTTP
  upstream included — the log says `SECURITY … foreign tool` and the usage row
  `failure: "foreign_tool"`. A call that was with the client goes nowhere: the request that
  brings its result gets the same 502 (another key's request with that history is a new one).
  On codex any item that is not text, reasoning, its plan or a warning is such a call (a shell
  command, a file change, a web search, a sub-agent, an item type keysmith has never seen); on
  claude any `tool_use` block that is not the bridge's (Claude Code keeps no harness tool here);
  opencode reports a call only once it has finished, so there the tripwire comes after the fact
  of a call its config already denied. keysmith still runs no tool.
- **Long results.** A result goes to the CLI whole, up to the adapter's `maxPromptChars` (over
  it, the request is a 400). Claude Code 2.1.303 writes an MCP result over about 50,000 chars to
  `~/.claude/projects/<workspace>/<session>/tool-results/`, leaves it there after the session,
  and shows the model a 2 KB preview and the path — for it to Read, which is the tripwire's. So
  the bridge lists each tool to Claude Code with `_meta: {"anthropic/maxResultSizeChars":
  maxPromptChars}`: a 190,000-char result reached the model whole, and nothing was written there.
  Claude Code honours that only up to 500,000 chars, so on an entry whose `maxPromptChars` is
  higher the _meta says 500,000 and a longer result is a 400 (`result_too_long`) before it
  reaches Claude Code: raising the cap does not move it.
- **Files.** agy: `.agents/agents/ks-b-<rid>.md` in its workspace (0600; it holds the session's
  token) and agy's schema cache for the server, `~/.gemini/antigravity-cli/mcp/ks<rid6>/`.
  opencode, codex, qoder, claude: `.keysmith-bridge/ks-b-<rid>.*` in the workspace (a 0700
  directory; each file 0600). All removed when the session closes, and every session is closed
  when the gateway stops. A gateway that was killed leaves them; the next `keysmith serve` removes
  the ones older than an hour. opencode keeps each run's session in its own storage, as it does
  for a text run; codex (`--ephemeral`), qoder and claude (`--no-session-persistence`) keep none.
- **What it rests on.** Behaviour no document promises: agy 1.4.2's `mcpServers` as a list, its
  `eager` key, its `mcp_<server>_<tool>` names, the `server/discover` it asks first, its schema
  cache; opencode's `OPENCODE_CONFIG` merge and inline agents, codex's per-server
  `default_tools_approval_mode`, qoder's `disableAllHooks`, Claude Code's `--setting-sources ""`,
  `autoMemoryEnabled`, `CLAUDE_CODE_DISABLE_AUTO_MEMORY`, `MCP_TOOL_TIMEOUT`, `ENABLE_TOOL_SEARCH`
  and a tool's `anthropic/maxResultSizeChars`. A CLI that changes one fails the
  readiness gate, and `auto` answers with EMULATE — except an approval codex stops honouring:
  its call is refused before it reaches keysmith, and the model answers in text without it.

The usage row of a bridge turn says which session answered and how it was reached:
`"bridge": {"session": "ks3f9a0c", "path": "new" | "attached" | "cold", "turn": 2}`.

- **Tokens per turn.** One CLI run answers several HTTP turns, and each answer's `usage` is its
  own share of the run, what the upstream charged — the harness's system prompt and the cache
  included (`input` with `cached_tokens`; on `/v1/messages` the uncached `input_tokens` with
  `cache_read_input_tokens` and `cache_creation_input_tokens`). claude reports each model step as
  Claude Code prints it (input and cache exact; the output count is the stream's first), and the
  answer that ends the run reports Claude Code's total less what the earlier answers did, so a
  session adds up to it exactly. codex and qoder report a run's tokens once, when it ends: the
  answer that hands a call out has no counts — its usage says `"keysmith_usage": "unknown"` and
  the `reason`, a count is null where the client's parser takes null and 0 only where it requires
  a number ([Unknown usage on the wire](docs/clients.md#unknown-usage-on-the-wire)), and its usage
  row is null, never a 0 — and the answer that
  ends the session carries the whole run — a session that ends otherwise (its clock, a client
  that never comes back) reports nothing of what it spent. A call that comes from a step an
  earlier answer reported (a serial driver's second call of one step) has no counts either, with
  that reason.

**When no leg answers with tools.** A leg that fails before anything reached the client hands
the request to the next one; a call handed to the client is an answer, never retried
elsewhere. If every leg could take the tools and each one refused (a 429, a 400), the client
gets the refusal with the provider's status and message — not the same request again without
its tools. A leg that cannot carry the tools is never asked for a text answer in their place:
a client that offered tools (Claude Code) breaks on one without a word. So for `tool_choice`
`auto`, `required` or a named tool the client gets an error — the last refusal of a leg that
took the tools (its status kept: a 429 stays a 429), its message naming the legs passed by and
why, or, when no leg of the route can carry them, a 400 `invalid_request_error` that names each
leg and the reason (`kiro/… cannot carry this request's tools — toolMode off …`; on
`/v1/messages`, in the Anthropic error shape). Only `tool_choice` `none` — the client asked for
text — is answered as a plain completion by the legs not tried. A request without tools is
answered as it always was. A tool no CLI can
honour (an OpenAI `custom` tool, an Anthropic server tool such as `web_search_*`) passes every
CLI leg by and is a 400 naming it when no HTTP leg relays it. Each tool-engine leg (CLI `emulate`/`mcp`,
or HTTP `uhp`/`traycer`) enforces its own `maxTools` limit (integer `1`–`4096`, default `512`, set via
`keysmith set <adapter> maxTools <n>`): a leg with a smaller cap is passed by (`too_many_tools` in
`skippedLegs`) so later legs — such as a verbatim HTTP relay (`openai` wire on `/v1/chat/completions`,
`anthropic` wire on `/v1/messages`), which has no per-leg cap — can still answer; only when no leg
can carry the tools does the request return a 400 naming each leg and its limit. All faces still enforce
a cheap count-only ceiling of 4096 tools per request (`tools` and `functions` together on chat) before
reading individual tool schemas.

A streamed request holds its headers for `limits.streamHoldMs` (below). An EMULATE turn on
Argon takes 9–44 s, so the stream usually opens before its answer is known; an HTTP leg that
the route falls over to after that carries on in the open stream, as long as the client has
had SSE comments only — once keysmith wrote a frame of its own (reasoning the client asked
for), that leg is not asked at all, since its answer could not go out. A `tool_emulation_error`
inside the hold is an HTTP 502, streamed or not; after the stream opened it is the stream's
error frame (an error chunk and `[DONE]`; an `error` event on `/v1/messages`), which the
`openai` SDK raises as an `APIError` with no status and does not retry on its own.
`x-keysmith-mode` says `passthrough`, `emulate` or `mcp` — on a stream, the engine that was
running when the headers went out, and none when the route fell back to a plain completion
(`tool_choice` `none`).
The usage row says which engine answered (`toolMode`), how many calls it handed over
(`toolCalls`), `retries`, and why the engine is not the one `auto` picks first (`fallback`);
never an argument or a result. What a tool engine spent is in the row even when it failed: a
502's row has its `usage`, `toolMode` and `retries`, and for the bridge why it failed
(`failure`: `foreign_tool`, `ready_timeout`, `invalid_calls`, …); a bridge turn that spent a
model step and then failed before any call (`auto` answering the same request with EMULATE) is
counted in that answer's `usage`, the client's included; when a tool leg failed and a later leg
answered (or failed too), `usage` and `retries` count every leg, and `failedLegs` names each
tool leg that failed before — target, engine, status, `failure`, its own `retries`, `usage` and `cost`,
and a `usageReason` when it ran and named no counts.
`GET /v1/keysmith/routes` lists each adapter's `tool_mode`, and the status page marks it.

`keysmith set <adapter> toolMode auto` (or `emulate`) on an adapter attached before toolMode
existed fills in what the engine needs and the entry lacks — `emulateArgs`, `bridge`, and
agy's `keysmith-tools` agent file — from the built-in profile that runs the same binary with
the same parser; it never replaces a field the entry has. A CLI marked `unsafeTools` never
takes a `toolMode` (a load error), and neither does an HTTP adapter.

An upstream's 429 and 503 keep their status on every path, with its `retry-after` when it
sent one, so a client backs off the way it would talking to the provider directly. When
failover moved on from a 429/503 and the next leg refused for a reason of its own, the
client gets the 429/503: that is why the route failed. A streamed request holds its headers
until the first event that is part of its answer (text, a call, reasoning, an error) — an
engine asking its CLI again, or saying which engine runs, does not end the hold — for up to
`limits.streamHoldMs` (10 s), so a refusal in that time keeps its status too; one that comes
later — a CLI or a model slower than that, an error in the middle of an answer — is an SSE
error frame on a 200. Auth failures stay 401/403; other
upstream failures are a 502.

## Gemini with tools: the `google` profile

```bash
keysmith add google                                              # reads {env:GOOGLE_API_KEY}
keysmith add google --key '{dotenv:~/project/.env#GOOGLE_API_KEY}'  # or where the key already lives
```

Google's own OpenAI-compatible endpoint
(`https://generativelanguage.googleapis.com/v1beta/openai`), so `google/gemini-3.8-flash`
is the API itself: `tools`, `tool_choice`, streaming and `tool_calls` go through verbatim,
which the `agy` CLI adapter cannot do. The catalogue drops Google's `models/` prefix
(`stripModelPrefix`), so ids read the way requests send them.

**Thought signatures.** Gemini 3 returns an opaque signature with each step's function
call — `tool_calls[].extra_content.google.thought_signature`, streamed or not — and refuses
the next turn if a replayed call comes back without it (`400 INVALID_ARGUMENT: Function call
is missing a thought_signature in functionCall parts`). Most OpenAI clients, LangChain's
`ChatOpenAI` among them, rebuild the assistant message from the fields they know and drop
it. With `thoughtSignatures: true` (on in the profile) the adapter reads the answer as it
passes — the bytes reach the client unchanged — keeps each signature, and on the next request
puts it back on a call that arrived without one. Only on the call it came with: Gemini's ids
are short (`call_10078`), and two conversations, or two steps of one, draw the same id. So a
signature is kept under the gateway key the request came with, the call id, the function
name and the arguments (compared parsed, since clients re-serialize them); calls that agree
on all of that are told apart by the conversation before them. A call that names no
function, comes with another gateway key, or cannot be told apart gets nothing, and Gemini's
400 reaches the client. A signature the client did send is left alone. The store lives in
the gateway's memory, one per upstream URL — every adapter on that endpoint shares it, so a
failover leg to a second key can put back what the first leg saw: 4096 entries, 16 MiB,
6 hours, whichever comes first (`"thoughtSignatures": {"maxEntries": …, "maxBytes": …,
"maxAgeMs": …}` to change them; the largest any adapter asks for wins), and it is never
logged. A call the gateway never saw — before a restart, from another process —
gets nothing, and Gemini's 400 reaches the client: Google's documented bypass value
degrades the model, so keysmith does not send it.

Checked live on 2026-10-16 (gemini-3.6-flash): the replayed history without the signature
was refused with that 400, and the same history through the adapter answered.

**Quota.** On the free tier each model allows about 20 requests a day per project — a 429
`RESOURCE_EXHAUSTED` that keysmith passes on as a 429 — and the count is the key's, shared
with anything else that uses the same key, such as a direct `google:` client. A tool loop
spends one request per step.

**Gemini Live over WebSocket.** Connect directly from loopback to
`GET /v1/live/gemini?model=<live model id>` with `Authorization: Bearer <keysmith key>` (or
`x-api-key`; query-string keys and forwarded `x-forwarded-for`/`cf-connecting-ip` requests are
refused). keysmith checks the key's scope, rate/daily limits, and the model against the first
enabled `google` HTTP source before upgrading, verifies that the first client message's
`setup.model` matches `?model=`, opens the upstream `BidiGenerateContent` WebSocket using the
source's `live` endpoint (`liveUrl` overridable for local tests, plain `ws://` on loopback
only) with `x-goog-api-key` injected server-side, relays frames unchanged in both directions
without negotiating extensions, and records one usage row per session (`bytesIn`, `bytesOut`,
and per-turn `usageMetadata` tokens).

A CLI that emits thinking (`cmd`, Claude, opencode) keeps it to itself unless the request
says `"include_reasoning": true` — then it arrives as `delta.reasoning_content` on
`/v1/chat/completions`. The other two faces drop it.

## Gemini 4 Argon at its highest effort

Two routes reach it, and they spell the effort differently:

- **agy** puts the effort in the model id: `agy/gemini-4-argon-low|medium|high`. `high` is
  Argon's maximum — agy refuses `--effort max` and `--effort xhigh` for it. Through the
  tool-less `keysmith-text` agent, `agy/gemini-4-argon-high` answered "Reply with exactly: OK"
  in 3.2 s. A request with tools is answered too (`toolMode: "auto"` in the profile): the
  tool-less `keysmith-tools` agent writes the calls, EMULATE hands them over (see
  [Tool calls](#tool-calls-thinking)).
- **google** (the API) lists `gemini-4-argon`, takes tools, and takes OpenAI's
  `reasoning_effort` field. keysmith builds the body of a plain completion itself, so the
  effort goes in the adapter's `modelParams`, which is sent with that model and no other:

  ```bash
  keysmith set google modelParams '{"gemini-4-argon":{"reasoning_effort":"high"}}'
  ```

  On the tool relay the client's body goes upstream verbatim; `modelParams` fills in only
  what the client did not set, so a client that chose its own effort keeps it — in any
  spelling: `reasoning_effort`, `reasoning: {effort}`, or Google's `thinking_config` (under
  `extra_body.google` or `google`). Then no effort field from `modelParams` is added at all:
  Google's documentation says `reasoning_effort` and a thinking budget cannot be used
  together, and that 400 would count as the leg refusing the tools. `high` here matches agy's
  `-high`; the Google leg was not run live with it.

So one alias drives Argon both ways, agy first:

```bash
keysmith alias argon agy/gemini-4-argon-high google/gemini-4-argon
```

A plain request is answered by agy and fails over to the API. A request with `tools` goes to
agy as well when its adapter has a `toolMode` (`keysmith add agy` brings `auto`), and to the
API leg when agy fails before answering; an agy entry with no `toolMode` (one attached before
it existed) passes tool requests to the API leg, as it always did. Each leg spends its own
quota: your Antigravity login for agy, the API key's (free tier: about 20 requests a day per
model) for google.

## Reasoning effort on codex and Claude Code

A request's effort reaches the `codex` and `claude` CLIs: `reasoning_effort` or
`reasoning: {effort}` on `/v1/chat/completions` and `/v1/responses`, `output_config: {effort}`
on `/v1/messages`, streamed or not, text and tool runs alike — codex gets
`-c model_reasoning_effort="<level>"`, Claude Code `--effort <level>`. A client that cannot send
one (OpenBot) names it in the model id, as agy does: `codex/gpt-6-astra-xhigh`, `claude/sonnet-max`.
`GET /v1/models` lists those ids from each CLI's own catalogue — `codex debug models`, and
Claude Code's answer to an `initialize` request (no prompt, nothing spent) — one per level the
model takes, and a scoped key reaches them as its patterns are written (`codex/gpt-6-astra*`
does, `codex/gpt-6-astra` does not).

```bash
curl -s localhost:8787/v1/chat/completions -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"codex/gpt-6-astra","reasoning_effort":"xhigh","messages":[{"role":"user","content":"…"}]}'
```

A level the model does not take is a 400 that names the ones it does, from the catalogue
(gpt-6-astra: low, medium, high, xhigh, max, ultra; gpt-6-luna has no ultra; Haiku 4.5 takes
none) — never a guess, never the request without it. No effort named is the argv of before, so
the CLI's own default. Other CLIs (agy, opencode, qoder) are handed no effort, as before, and the
usage row says so (`effortIgnored`). An MCP bridge session keeps the effort it started at; a
continuation at another one is a new session (the cold path). Details:
[docs/adapters.md](docs/adapters.md#reasoning-effort-on-a-cli).

## Agents that could act on this machine

A CLI adapter runs an agent, and an agent has tools: a shell, file edits, MCP servers. Behind
a tunnel, a request that can reach such an adapter can make it act on this machine. So every
built-in CLI profile that can be made tool-less is: it runs in an empty directory keysmith
owns (`~/.local/share/keysmith/workspaces/<name>`), with the CLI's own switches for "no
tools", and no auto-approve flag. The ones that cannot are marked `unsafeTools` and ship
disabled. Every CLI profile has its own workspace — under launchd the gateway's working
directory is keysmith's source tree, and no agent runs there; `keysmith add custom` gives a
hand-written adapter one too.

| Profile | How its tools are taken away | Checked |
|---|---|---|
| `agy` | `--agent keysmith-text`: an agent file with `tools: []`, no MCP, no customizations; `stopAtToolCall` for the one tool agy keeps. A tool request (EMULATE) runs `--agent keysmith-tools`, the same `tools: []` agent with the JSON protocol as its prompt: the calls go to the client, agy runs none | live, agy 1.3.3; the tool protocol probed on agy 1.4.2 |
| `agy`, MCP bridge | a tool request on the bridge runs `--agent ks-b-<rid>`, a session agent as tool-less as `keysmith-tools` whose one MCP server is keysmith (a Unix socket, a token per session) offering the request's tools and nothing else; each call goes to the client, never run by agy or keysmith; a call to any other tool stops the run (502, the tripwire) | stub agy in the tests; the MCP shape (list, `eager`, `mcp_<server>_<tool>`, `server/discover`, a held tools/call) probed on agy 1.4.2; live, agy 1.4.2 on gemini-3.8-flash-low: two turns of one call through both faces on one agy process, nothing left after |
| `opencode`, `codex`, `qoder`, MCP bridge | the text argv's tool-less switches, and one MCP server — keysmith, over the same socket and per-session token — offering the request's tools and nothing else: opencode an inline session agent that allows `<server>_*` alone (`OPENCODE_CONFIG`, over the workspace's deny-all `opencode.json`); codex that server approved alone (`approval_policy="never"` refuses any other call), the token in a 0600 file, never the argv; qoder `--strict-mcp-config`, no built-in tool, no hooks, no inherited `QODER_*`; each call goes to the client, never run by the CLI or keysmith; a call to any other tool stops the run (502, the tripwire) | stub CLIs in the tests; live 2026-10-20 on opencode 1.19.3, codex 0.163.0, qodercli 1.1.59: two turns of one call on one process each, opencode's two calls of one step in one answer, and nothing — process, shim, session file — left after a session closed |
| `kiro` | `--agent keysmith-text`: `tools: []`, `mcpServers: {}`, `includeMcpJson: false`, `resources: []`; `--trust-tools=` trusts nothing; `stopAtToolCall` | argv and agent file accepted by kiro-cli 2.27.1; its first live run was refused for quota before any text |
| `claude` | `--tools ""`, `--strict-mcp-config`, `--permission-prompts none`, `--disable-slash-commands`, `--safe-mode`, `--max-turns 1` — a request with an image the same, with `--input-format stream-json` and the prompt on stdin; an EMULATE run the text argv | parsed by Claude Code 2.1.261; the image run live on 2.1.303 (sonnet), both faces |
| `claude`, MCP bridge | the session's one MCP server (`--mcp-config`, `--strict-mcp-config`) offering the request's tools, allowed alone (`--allowedTools mcp__<server>`); `--tools ""`, `--permission-prompts none`, `--setting-sources ""` (no settings file, no CLAUDE.md), hooks, auto-memory and skills off, `ENABLE_TOOL_SEARCH=false`, no session on disk, each tool listed with `anthropic/maxResultSizeChars` = `maxPromptChars`, at most 500,000 (a longer result is a 400; no result left in a file of Claude Code's); each call goes to the client, never run by Claude Code or keysmith; a call to any other tool stops the run (502, the tripwire) | a stub Messages endpoint, Claude Code 2.1.303: the request offered the session's tools and nothing else, no CLAUDE.md in its prompt, two calls of one step sent one after the other; live the same day on `haiku` (effort low): a two-turn round trip on each face, two tools of one step in three turns, nothing — process, shim, session file — left after; then, against the stub, a canary `MEMORY.md` kept out of the prompt and a 190,000-char result reaching it whole, and live on `haiku` a 59,986-char result whose last line the model quoted and a "remember this" request answered in text |
| `qoder` | `--tools ""`, `--strict-mcp-config` | parsed by qodercli 1.1.59 |
| `codex` | `--disable shell_tool`, `--sandbox read-only`, `approval_policy="never"`, `web_search="disabled"`, `--disable goals`, `--ignore-user-config` (no MCP servers from your config), plugins/apps/browser/computer-use off, `agents.max_threads=1` | a stub Responses endpoint, codex 0.163.0: gpt-5.5 is offered request_user_input and apply_patch (the read-only sandbox refuses it); gpt-6-* keep code mode's exec (no shell) and sub-agent tools no switch removes — capped at one sub-agent |
| `opencode` | `--agent keysmith-text` (`permission: {"*": deny}`, `tools: {"*": false}`) and a workspace `opencode.json` denying every tool to any agent; no `--auto`; `stopAtToolCall` | a stub OpenAI endpoint, opencode 1.18.27: no tools offered, a bash call the model made anyway ran nothing; its free tier (`opencode/*`) refuses this run with a 403 |
| `cmd` | — (cannot be done: a `-p` run approves its own tool calls) | `unsafeTools`; Command Code 1.81.0's bundle |
| `gemini` | — (never run from here) | `unsafeTools` until a tool-less argv is checked against a real install |
| `warp` | — (cannot be done, see below) | `unsafeTools` |

Two marks keep an adapter out of routes it was not asked for by name:

- **`explicitOnly: true`** — the adapter answers a request that names it (`claude/sonnet`), or whose
  [task class](docs/adapters.md#task-classes-taskclasses) does, and nothing else: never a general alias leg (`keysmith alias` refuses it unless the alias
  opts in with `--allow-explicit-only`; a hand-edited leg without opt-in is skipped and named
  in `doctor`, `/v1/models` and the routes endpoint), never probed by `doctor --probe-models`.
  For an adapter that spends something you keep for yourself; the `claude` profile ships it,
  and `keysmith add <profile> --explicit-only` sets it on any other.
- **`unsafeTools: true`** — keysmith could not take the CLI's tools away. Everything
  `explicitOnly` does, and the profile ships `disabled: true`. Serving it is a decision with
  its own flag: `keysmith set <id> disabled false --allow-unsafe-tools`, and so is any later
  change to what it runs or how it is stopped — `stopAtToolCall`, `args`, `resumeArgs`,
  `visionArgs`, `bin`, `env`, `cwd`, `parser`, `modelsFrom`; only `note`, `models`, `defaultModel`,
  `priority`, `timeoutMs`, `maxConcurrent`, `maxPromptChars` and `explicitOnly` change
  without it, and turning it off never needs it. Its profile also sets
  `stopAtToolCall: "always"` where the parser can see tool calls: the run is stopped at the
  first one it reports, and a call before any text fails the request. That limits the damage,
  it is not a sandbox — the harness may have started the command by the time keysmith sees
  the call.

An argv with an auto-approve flag (`--auto`, `--yolo`, `--dangerously-skip-permissions`,
`--full-auto`, `--trust-all-tools`, `--permission-mode yolo`, `--sandbox danger-full-access`,
agy's `--mode auto` and `--mode accept-edits`, …) — in any of its templates: `args`,
`resumeArgs`, `emulateArgs`, the bridge's `args` — does not load unless the entry is marked
`unsafeTools`: the gateway reports it as a load error (`doctor`, `/v1/models`, the routes
endpoint) and a request to it is a 503 naming the flag. An entry marked `unsafeTools`, in turn,
never takes a `toolMode` other than `off` (a load error too): a CLI that kept its own tools is
never handed a tool request. A config written by an older keysmith — the `opencode` profile
used to pass `--auto` — stops there; `keysmith add opencode --as <id>` copies the tool-less
argv over it. A re-add never drops a guard: `explicitOnly`, `unsafeTools`, `disabled` and a
`toolMode: "off"` on the entry it replaces are kept, and it says so — taking one off is a
`keysmith set`. The mark brings `toolMode: "off"` with it: a re-add that keeps `unsafeTools`
over a profile with a tool engine (agy's `auto`), and `keysmith set <id> unsafeTools true`,
turn the engine off and say so.

**Warp (`oz`) is the `unsafeTools` one.** `oz agent run` takes an agent profile by id;
profiles are made in the Warp app, the default one lets the agent run commands and edit
files, and the permission values a profile has only ask or allow — none denies. Nothing on
`oz`'s command line removes the tools. Every run is also recorded in your Warp account (a
`run_url` on oz.warp.dev). `/usr/local/bin/warp-cli` is Cloudflare WARP, a VPN client — the
profile uses the `oz` inside Warp.app.

**Command Code (`cmd`) keeps its tools.** A `cmd -p` run answers every tool confirmation
itself with "allow" (Command Code 1.81.0: a headless run is `autoAllow`), and `-p` withholds
only its interactive tools (ask_user_question, plan mode, todo_write, cron, taste) — shell,
read, write and edit stay, and `--max-turns 1` limits the turns after a call, not the call. So
`cmd` is `unsafeTools`: it ships disabled, and when served it is stopped at its first
`tool_queued` event, which comes before its permission check. A `cmd` adapter attached
before this keeps serving until it is re-added (`keysmith add cmd`, which arrives disabled) or
switched off (`keysmith set cmd disabled true`).

### Claude Code: explicit-only, tools over MCP

The `claude` profile is explicit-only as shipped, so `keysmith add claude` puts it in no alias and
no probe, and a re-add (to pin its `bin`, say) keeps it that way. That is what a setup whose own
work runs on the same Claude subscription needs: every request to `claude/…` spends that
subscription, and only a request that names it does.

Such a request may offer tools (`toolMode: "auto"`, since 2026-11-03): Claude Code runs with one
MCP server, keysmith's, whose tools are the request's, and with nothing of its own to call — no
built-in tool, no settings file, no CLAUDE.md, no hooks, no skills, no tool search, no prompt, no
session on disk; the token in a 0600 file. Each call it makes goes to the client as `tool_calls`
(`tool_use` on `/v1/messages`, `function_call` on `/v1/responses`), streamed or not; the
client's next request brings the result into the same Claude Code process, which answers or calls
again; any other tool in its stream stops the run (the tripwire). Where the bridge cannot take a
request (a forced `tool_choice`, no room), EMULATE answers through the tool-less text argv.
Claude Code 2.1.303, live on `haiku` at effort low through a keysmith gateway:

| Face | Turns | Latency | Tokens (input / cached / output per turn) |
|---|---|---|---|
| `/v1/chat/completions`, not streamed | call `get_weather`, then the answer | 6.1 s, 3.5 s | 4290 / 0 / 32, then 4396 / 4288 / 51 |
| `/v1/messages`, streamed | call, then the answer | 3.5 s, 3.2 s | 4288 / 0 / 32, then 4393 / 4286 / 50 |
| `/v1/responses`, streamed (`claude/haiku-low`) | call, then the answer | 3.2 s, 2.5 s | 4292 / 0 / 32, then 4399 / 4290 / 52 |
| `/v1/chat/completions`, two tools in one step | `get_weather`, `get_time` (no model step: 0, with the reason), the answer | 3.8 s, 0.02 s, 1.8 s | 4313 / 0 / 32, then 0 / 0 / 0, then 4559 / 4311 / 121 |

Claude Code's own prompt here is about 4.3k tokens, and it is cached after the first turn. A
waiting session is about 230 MB of Claude Code and 50 MB of shim.

A `claude` entry attached before this keeps what it had — `toolMode: "off"`, its argv without
`{effort}`, no model listing — so its clients get what they always did. `keysmith upgrade claude`
lists what the profile gained; `--take args,resumeArgs,visionArgs,modelsFrom,toolMode --apply`
brings the effort, the listing and the tool engine (until every argv has `{effort}`, a request's
effort is not applied, and the row says `effortIgnored`).

**Images, PDFs, audio, video.** An adapter takes the media its `media` lists (`image`, `pdf`,
`audio`, `video`; `vision: true` is `image`), and a request that carries some reaches it as the
thing itself: `claude/<model>` gets images and PDFs on Claude Code's stdin as one stream-json
message, through the same tool-less switches; an HTTP upstream gets each user turn as a
content array in its own wire — OpenAI `image_url` / `input_audio` / `file` / `video_url`,
Anthropic `image` / `document`. The faces take each kind in their own shape (`image_url`,
`input_audio`, `file`, `video_url` on `/v1/chat/completions`; `image`, `document` on
`/v1/messages`; `input_image`, `input_file`, `input_audio` on `/v1/responses`), inline or as a
URL, which keysmith fetches from the public internet only — never from this machine or its
network, by address, by name or by redirect (`"fetchMedia": false` refuses URLs instead). The
kind is read off the bytes. Per adapter, at most 20 images of 5 MB and 5 files of 20 MB
(`maxImages`, `maxImageBytes`, `maxFiles`, `maxFileBytes`); every item is read before anything
is sent, so a bad one is a 400 that costs nothing. A kind an adapter does not take reads as a
label, `[image omitted by keysmith]`, `[PDF omitted by keysmith]` … The `claude`, `openai`,
`anthropic`, `google` and `copilot` profiles ship their `media`; an entry attached before this
gets it with `keysmith upgrade <id> --apply`. Details:
[docs/adapters.md](docs/adapters.md#media-images-pdfs-audio-video).

**Ollaya** ([ollaya.dev](https://ollaya.dev)) runs as a `kind: "decision"` pass-through
(`keysmith add ollaya`, default `http://127.0.0.1:11435`): `POST /v1/systemone` and
`POST /v1/decisions` forward your JSON bytes unchanged and return ollaya's status,
`content-type` and body bytes untouched, while `GET /v1/keysmith/decision/models` lists
ollaya's own `/v1/models` without modifying `/v1/models`. A decision source is never a
chat adapter, alias leg or failover target (`POST /v1/chat/completions` on it answers
`400`); there is no translation, caching, retry or streaming. Both POST routes respect
key scoping and count against `perDay` and `perMinute`, and usage logs record only
measures (`ts`, `model`, `ms`, `status`, `httpStatus`, `via`, `questions` count — never
request/response bodies, option text or probabilities). Because masking a typed decision
question would change its meaning, secret/PII guards do not run on decision routes:
clients must mask sensitive text before calling keysmith. Details:
[docs/adapters.md](docs/adapters.md#decision-adapters-ollaya).

## Secrets stay out of the config

An adapter's `apiKey` is a *reference*, resolved at load and never written to a log. The file behind a `{file:…}`, `{json:…}` or `{dotenv:…}` is looked at again before each request, so a token another program renews there is used from the next request on, and a source whose file was missing loads once it is there:

```json
"{env:OPENAI_API_KEY}"
"{file:~/.config/keys/copilot}"
"{json:~/.local/share/opencode/auth.json#evren.key}"
"{dotenv:~/project/.env#GOOGLE_API_KEY}"
"{exec:security find-generic-password -s copilot-api -w}"
"sk-live-…"
```

The `{json:…}` and `{dotenv:…}` forms are the ones that matter: they reuse a credential an
agent or a project already keeps, so you never paste a key twice and nothing secret lands
in this repo. `{dotenv:…}` reads one `NAME=value` (or `export NAME=value`, quoted or not)
and executes nothing; a LaunchAgent does not see your shell's exports, so it is also how a
gateway under launchd reaches a key a project's `.env` holds. A literal works too, but the
file is `0600` for a reason.

A provider key is redacted the way the gateway key is: once an adapter has resolved it,
every log line, usage row, error message (the client's included) and the status page show
`AIza…39 fp:…` in its place, and anything shaped like a Google key (`AIza` + 35) is taken
out even when nothing here registered it.

## The gateway key, and what is logged

The key clients send (`ks_…`) is printed in full by `keysmith init --reveal` and
`keysmith key list|add --reveal` only, and only when stdin and stdout are an interactive
terminal; `keysmith key add <label> --out <file>` writes a new one to a new 0600 file instead. A terminal alone is not enough: a coding agent's terminal tool (tmux, expect,
`script`) opens a real one, and what it reads lands in a transcript — `--reveal` is the word
it has to type on purpose. Without it, piped, redirected or under launchd, those commands
print the redacted form instead, and so does everything else keysmith writes:

```
ks_Q…35 fp:3f9a0c12      first 4 characters · length · first 8 hex of sha256(key)
```

`keysmith key revoke fp:3f9a0c12` takes that fingerprint, and only that: a key on the
command line is in shell history and in every local user's `ps`. A script that needs the
key itself reads it from the config into a variable, never onto stdout:

```bash
KEY=$(jq -r '.auth.keys[0] | .key? // .' ~/.config/keysmith/config.json)   # a bare key, or one with a scope
```

An agent gets a key of its own instead, written to a file only it reads:
`keysmith key add <label> --deny … --out <file>` (see [Keys with a scope](#keys-with-a-scope-what-each-key-may-reach)).

| file (in `~/.local/share/keysmith/`) | written by | holds |
|---|---|---|
| `launchd-gateway.log` | launchd: `serve`'s stdout + stderr | start banner (address, adapters, the key redacted, tunnel URL); with `KEYSMITH_VERBOSE=1`, adapter failures, retries and skipped alias legs |
| `keysmith.log` | `keysmith start`: the same stream | the same, for a gateway started without launchd |
| `usage.jsonl` | the gateway, one line per request (active UTC month) | time, `key` (`"fp:…"`), `label`, `scope`/`skipped`, `adapter`, `kind` (`http`/`cli`), `host` (HTTP upstream host alone), `account` (credential name, never its value), `model`, `face` (`chat`/`messages`/`responses`/`embeddings`), `status` (`ok`/`error`/`denied`/`limited`/`blocked`), `ms`, `bytesIn`/`bytesOut`, `upstreamId`, `tag` (`x-keysmith-tag`), `taskClass` when the tag is a [task class](docs/adapters.md#task-classes-taskclasses), token counts (`input` every input token charged, the cache's included, with `cacheRead` and `cacheWrite` beside it; or `usage: null` with a `usageReason` when the CLI or upstream reported none), `cost` (`{usd, basis, listUsd?, reason?}`), `stream`, `client`, `error`, `retries`/`cutAt`, `guard`/`guardKinds` when the outbound secret or personal-data guard fires, `injection` (pattern ids, never the text) when the injection guard matches, and for tool requests `toolMode`, `toolCalls`, `fallback`, `failure`, `failedLegs` (see [Tool calls](#tool-calls-thinking)) |
| `usage.jsonl.YYYY-MM` | the gateway, on UTC month rollover | closed calendar months of the audit log: the current UTC month always lives at `usage.jsonl` so `tail -F ~/.local/share/keysmith/usage.jsonl` keeps working, and when a new UTC month begins the finished file moves to `usage.jsonl.YYYY-MM`; nothing is ever deleted |
| `.usage.jsonl.daily` | the gateway, on each metered request | today's live per-key request and daily-cap refusal counts (`0600`, by fingerprint, never a key), so `keysmith usage` and `/status` see refusals that write no JSONL line |
| `launchd-tunnel.log` | launchd: cloudflared | cloudflared's own output |

keysmith does not log prompts, answers, request headers or request URLs, and a request
whose URL does not even parse is answered 400 without a word about it. The status page does
not take `?api_key=` at all: it asks for the key in a form, and keeps a cookie that opens
that page alone, for an hour. Error messages can quote anything a CLI printed, so every log
line and every usage row goes through the same redaction: the configured keys — as written,
as JSON escapes them, and any run of 12 or more of their characters a cut left behind — and
anything shaped like a minted key, whole or cut, come out as above. (Note: hashed keys stored
as `keyHash` via `keysmith key add --hash` do not keep their plaintext secret in `config.json`, so
`registerSecrets` cannot register their exact string; if a client echoes a custom hashed key into a
prompt or upstream error message, exact-string redaction cannot redact it from logs, though
standard `ks_…`-shaped tokens are still redacted by pattern.) Messages are redacted
before they are shortened, streamed text (`keysmith chat --stream`, cloudflared's output)
is redacted across the pieces it arrives in, and an error nothing caught is reported
redacted too. The files are `0600` in a `0700` directory; `serve`, `start` and
`install-service` tighten older ones, and the launchd agents run with `Umask` 077, so a log
launchd re-creates after it was deleted or rotated is `0600` as well. Logs from a keysmith
older than this still hold the key in full:

```bash
keysmith scrub-logs                 # the logs and their rotated copies, rewritten in place; counts only, never a key
keysmith scrub-logs path/to/file…   # and any other file the key reached: another KEYSMITH_DATA, a transcript
```

A scrub rewrites what it can reach. A key that was in a log may also be in copies it
cannot — backups, rotated archives, an agent's transcript — so when `scrub-logs` finds a
configured key it says to rotate it: `keysmith key add --reveal` in a terminal, move the
clients over, and `keysmith key revoke fp:<old>` — no restart is needed, because the running
gateway picks up key additions and revocations automatically on the next request (and via
`SIGHUP`). `keysmith status` still flags when code or non-reloaded config on disk is newer than
the running gateway.

### Outbound secret guard (`guard.secrets`)

Developers paste API keys into prompts, and coding agents read `.env` files into tool results.
An opt-in outbound guard checks parsed request bodies before anything is sent upstream:

```bash
keysmith config set guard.secrets block   # or: mask | off (default: off); restart the gateway to apply
```

- **Modes**: `"off"` (the default — request bytes sent upstream are untouched), `"block"`
  (returns `400 invalid_request_error` with `"request holds a secret of kind <kind> (guard.secrets=block)"`
  before any adapter runs, and writes a `status: "blocked"` usage row with `guard: "blocked"` and
  `guardKinds`), or `"mask"` (replaces each match with `[REDACTED:<kind>]` before forwarding and
  marks the usage row with `guard: "masked"` and `guardKinds`). Any other value in `config.json`
  is reported as a config error by `keysmith doctor` and fails closed to `"block"`.
- **What is scanned**: every string in the parsed JSON body up to the full `32 MB` request body
  limit (linear-time anchored patterns, with no size skip), except protocol identifier fields
  (`model`, `id`, `tool_call_id`, `call_id`, `previous_response_id`). That covers user and system
  prompts (strings or content-block arrays), tool descriptions, and tool outputs (`tool_result`
  content, `function_call_output.output` — how `.env` contents read by an agent arrive), as well
  as headers split across adjacent prompt parts.
- **Routes covered**: the four live HTTP routes (`/v1/chat/completions`, `/v1/messages`,
  `/v1/responses`, `/v1/embeddings`) only — not `keysmith batch`.
- **Known shapes only (not a security promise)**: this filter catches seven fixed shapes —
  `pem-private-key` (`-----BEGIN … PRIVATE KEY-----`), `aws-access-key` (`AKIA…`),
  `github-token` (`ghp_…`, `gho_…`, `github_pat_…`), `slack-token` (`xox[baprs]-…`),
  `google-api-key` (`AIza…`), `sk-api-key` (`sk-…` with 32+ characters after `sk-`), and
  `keysmith-key` (`ks_…`). It does not catch arbitrary passwords, unprefixed secrets, encoded
  blobs or PII, and never logs or echoes a matched value.

### Personal data and prompt-injection guard (`guard.pii`, `guard.injection`)

Two more opt-in scanners in the same `guard` block, on the same request side, in this order:
`guard.secrets`, then `guard.pii`, then `guard.injection`. Both are off by default.

```bash
keysmith config set guard.pii mask         # or: block | off
keysmith config set guard.injection log    # or: block | off; restart the gateway to apply
```

- **`guard.pii`** finds checksum-valid Turkish national ids (`national-id`, TCKN), IBANs (`iban`,
  mod 97), payment card numbers (`card`, Luhn, 13 to 19 digits, spaces or hyphens allowed) and email
  addresses (`email`). Phone numbers (`phone`) are opt-in only, because a digit run that looks like
  a phone number is often something else. `"mask"` replaces each match with `[REDACTED:<kind>]`
  before forwarding; `"block"` answers `400 invalid_request_error` with `request holds personal
  data of kind <kind> (guard.pii=block)` before any adapter runs. The usage row gets `guard`
  (`"masked"` or `"blocked"`) and the kinds in `guardKinds`, never the value. To pick the kinds, use
  the object form in `config.json`: `"pii": { "mode": "mask", "types": ["iban", "card", "phone"] }`.
- **`guard.injection`** looks for a few well-known phrasings (ignore previous instructions, reveal
  the system prompt, a system-override marker, a DAN jailbreak, and the Turkish form of the first).
  `"log"` forwards the request unchanged and writes the pattern ids to the usage row's `injection`
  field; `"block"` answers 400. Start with `"log"`: phrasing is a weak signal and a block is a
  refusal of a possibly honest request. The operator's top-level `system` and `instructions` text
  is not scanned; user, assistant, tool-result and input content is.
- **Same scope as the secret guard**: every string in the request body except the protocol id fields
  (`model`, `id`, `tool_call_id`, `call_id`, `previous_response_id`), on the four live HTTP routes;
  requests only, never replies; JSON structure and tool-call argument validity are kept (the mask
  text holds no quote or backslash). With the response cache on, cached entries are keyed on and
  hold only the already-guarded request.
- **Best effort, not a DLP**: fixed shapes with checksums, so a number that fails its checksum, an
  id written with words, or a name is not found. A wrong value in `config.json` (`"maskk"`, an unknown
  field, an unknown type) is a `keysmith doctor` config error and that scanner fails closed to
  `"block"`. Matched text is never logged, stored or echoed.

## Keys with a scope: what each key may reach

A bare key in `auth.keys` reaches every adapter and every alias. That is what every key did
before scopes, and what a key nobody scoped still does. A key can instead carry an `allow`
list, a `deny` list, or both:

```json
"auth": {
  "enabled": true,
  "keys": [
    "ks_…",
    { "key": "ks_…", "label": "ada",   "deny":  ["claude-api"] },
    { "key": "ks_…", "label": "scout", "allow": ["agy", "alias:argon"] }
  ]
}
```

| pattern | matches |
|---|---|
| `claude-api` | an adapter id: every model of that adapter |
| `agy/*`, `google/gemini-3.8-*` | a glob over `adapter/model`; `*` is any run of characters, `/` included |
| `alias:argon`, `alias:*` | an alias, by name |

- No `allow` list means everything that is not denied. An `allow` list means only what it
  names, aliases included: an allow-listed key names each alias it may use (`alias:argon`).
- `deny` wins over `allow`.
- An alias is checked twice: the key may name it, and then each leg on its own. A leg outside
  the scope is **skipped** — never run, so its provider never hears of the request — and the
  next leg answers; the request is refused only when no leg is left. It is the leg that is
  checked, not the alias, so a leg added to an alias later cannot take a key past its scope.
- A glob is checked against the model as requested and, when the adapter's `modelMap` rewrites
  it, as sent upstream. A bare adapter id (`claude-api`) is checked with its `defaultModel`; with
  none, a key whose scope covers only some of that adapter's models is refused — it has to name
  the model, since the upstream would otherwise pick one.
- A glob is a string match on the id as written, not a spending limit. keysmith knows one other
  spelling and checks a deny against it too: an adapter with `stripModelPrefix` (Google's
  `models/`) answers `google/models/gemini-4-argon` as `gemini-4-argon`, so `google/gemini-4-*`
  keeps both out. What else an upstream treats as the same model — a dated snapshot and its
  undated alias, say — it cannot know. To keep a credit out, deny the adapter id
  (`claude-api`), or give the key an allow-list.
- A request outside the scope is a **403** (`permission_error`) whose message names the adapter
  and never the key. Every face enforces it the same way: `/v1/chat/completions` (the tool relay
  included), `/v1/messages`, `/v1/responses`, `/v1/embeddings`.
- What a scoped key can list is its share: `/v1/models` (an alias with only the legs it may
  run), `/v1/keysmith/routes`, `/v1/keysmith/usage` and the status page, whether it is opened by
  header or by the cookie its own login set. An adapter the key cannot reach is not even asked
  for its model list. Its usage is its own: the rows it wrote (for what it may still name), and
  a summary whose `keys` holds its own fingerprint only — never another key's requests, not even
  for a model both may name.
- Every usage row says which key it came with and what the scope decided:
  `"key": "fp:3f9a0c12"`, `"scope": "unscoped" | "allowed" | "denied"`, and `"skipped": […]` for
  alias legs it left out. Opened by an unscoped key, the status page lists every key by
  fingerprint, label and scope, with its requests and refusals of the last 24 h.
- It fails closed. An entry with a field keysmith does not know (`"alow"` would otherwise read
  as "no allow list"), a list that is not a list of patterns, or one key listed twice with two
  different scopes leaves that key reaching nothing — every request a 403 that says why — and
  `doctor`, `key list`, the gateway log and the status page name it. A key list whose entries
  are all unreadable opens nothing; it never turns into a keyless gateway.
- A pattern that names nothing configured — `"deny": ["Claude-API"]` written by hand, when the
  adapter is `claude-api` — is not an error (it may name an adapter you add later), but it keeps
  nothing out, so `serve`, `doctor`, `key list` and the status page (to an unscoped key) warn
  about it, with a hint when a configured name differs only in case or `_`/`-`.
- With `auth.enabled` false no key is asked for, so no scope applies: `key add`, `key scope` and
  `key list` say so.

From the command line, by fingerprint (a key on the command line is in shell history and `ps`):

```bash
keysmith key add ada --deny claude-api --out ~/.config/ada/keysmith.key   # a new key with a scope, in a new 0600 file
keysmith key add scout --allow agy,alias:argon     # comma-separated, or the flag repeated
keysmith key scope fp:3f9a0c12 --deny claude-api   # narrow a key that exists; --allow/--deny replace that list
keysmith key scope fp:3f9a0c12 --no-allow          # drop one list; --clear drops both (unscoped again)
keysmith key scope fp:3f9a0c12                     # show it
keysmith key list                                  # each key redacted, with its label and its scope
keysmith key who-can claude-api                    # the fingerprints that reach an adapter, and the ones kept out
keysmith key who-can alias:argon                   # …or an alias, or one adapter/model
```

`key add` prints the new key the way it always has: in full only with `--reveal`, to an
interactive terminal (with its fingerprint, which `key scope` and `key revoke` take). `--out
<file>` writes it to a new file, mode 0600, for an agent to read (`{file:…}` in its config, or
`KEY=$(cat …)`). An existing file is not overwritten (`--force` replaces it), and when the file
cannot be written no key is added. A pattern that names no configured adapter or alias is
refused, because a deny-list typo keeps nothing out; `--allow-unknown` saves it anyway (for an
adapter you are about to add). `--force` does not: a script that rotates an agent's key into
the same file passes `--force` every time. Quote a glob, or the shell expands it.
`key add` with neither a label nor a scope still writes a bare key. Passing `--hash` stores only
the SHA-256 `keyHash` in `config.json` (`{ "keyHash": "<sha256-hex>", … }`) and shows the full key
once at creation (`key list` marks hashed entries with `hashed (sha256)`). Key changes (`key add`,
`key scope`, `key revoke`) signal a running `keysmith serve` instance with `SIGHUP` and are also
reloaded automatically when `config.json` changes on disk.

`explicitOnly` and a scope answer different questions: `explicitOnly` keeps an adapter out of
aliases for every key; a scope keeps one key away from an adapter however it asks for it.

### A daily cap: how much a key may ask

A scope says *what* a key may reach; `perDay` says *how often*. It caps the requests a key may
make in one local calendar day:

```json
{ "key": "ks_…", "label": "ada", "deny": ["claude-api"], "perDay": 300 }
```

```bash
keysmith key add changelog --allow alias:cheap-public,groq/openai/gpt-oss-120b,mistral/codestral-latest,cloudflare/@cf/meta/llama-3.1-8b-instruct-fast --per-day 200 --out ~/.config/changelog/keysmith.key
keysmith key scope fp:3f9a0c12 --per-day 300   # cap it (the scope and the label stay as they are)
keysmith key scope fp:3f9a0c12 --no-per-day    # lift it; --clear drops the lists and leaves the cap
keysmith key list                              # … deny: claude-api · 300 requests/day
```

- A request is counted once, when it comes in — before its body is read and before any adapter
  or alias leg is picked: one per request to `/v1/chat/completions`, `/v1/messages`,
  `/v1/responses`, `/v1/embeddings` or `/v1/keysmith/usage`, streamed or not, whatever it asks
  for. An alias that fails over to its second leg, a CLI asked again, a tool request that walks
  three legs: one request. A request that fails — upstream, or refused by the key's scope — is
  one too. Listing models or routes, and the status page, are not counted.
- A key writes one gateway log line when it first reaches 80 % of its cap and one at the cap,
  both naming its label (or saying it has none), the count and the cap — never the key or its
  fingerprint. The same numbers appear as `state: "ok" | "near" | "out"` in `keysmith usage` and
  `/v1/keysmith/usage`.
- Over the cap, if the wait to the next local midnight is longer than
  `limits.fastRefusalSeconds` (default 300 s), every face answers **402**
  (`quota_exceeded_error`) with **no** `retry-after`. Neither the ai-sdk (it retries 408, 409,
  429 and 5xx) nor opencode 1.19.5 (it also retries any error whose text says "rate limit",
  "try again" or carries 429/500/502/503/504/524) tries it again, so a coder fails the call at
  once with the daily-cap text and the landing kit ends the job as a quota stop. A 401 or 403
  would make the kit hold the key as a bad one, which is why the answer is neither. A 429 with
  no header was not enough: opencode then made 9 requests over 144 s (11 Dec 2026). A shorter
  wait — the last minutes of the day — stays a **429** (`rate_limit_error`) with the header.
  The message names the cap and when it resets, never the key — and never the cap's number,
  because a body carrying 429/500/502/503/504/524 would be retried. The number is in
  `x-keysmith-limit` (`5000 requests/day`, `200000 tokens/day`). The day's first refusal
  writes one usage row (`"status": "limited"`) and a gateway log line; the refusals after it are
  counted on the status page and write nothing, so a client that keeps asking does not fill the
  disk.
- The count survives a restart: at start it is rebuilt from today's rows in `usage.jsonl` (and
  the previous month's `usage.jsonl.YYYY-MM` when local midnight crosses a UTC month boundary; a
  request writes one row, stamped with its key's fingerprint). A request refused before its body
  was read — not JSON, no messages — costs nothing upstream and leaves no row, so it is not in
  the count a restart rebuilds.
- Every key is counted, capped or not: `keysmith usage` lists each capped key's requests today
  beside its `perDay` cap, the status page (to an unscoped key) shows each key's requests today
  next to its cap, and a capped key sees its own count at the top of its page.
- It fails closed like a scope: a `perDay` that is not a whole number (`"300"`, `-1`) leaves the
  key reaching nothing, and one key listed twice with two different caps reaches nothing —
  otherwise an uncapped copy above a capped entry would quietly lift the cap. `perDay: 0` refuses
  every request. Like every `auth.keys` change, a cap is picked up automatically by the running
  gateway on the next request (and via `SIGHUP`), with no restart.

#### Token cap

`perDay` counts requests; `tokensPerDay` caps their size. One long prompt can cost more than a
hundred short ones, and a CLI leg reports no token counts at all.

```bash
keysmith key scope fp:3f9a0c12 --tokens-per-day 200000   # cap it; --no-tokens-per-day lifts it
keysmith key usage fp:3f9a0c12 --json                    # one line: how much of its day it used
```

- A key's tokens today are the sum over its usage rows: `usage.input + usage.output` when the row
  reports both, otherwise an estimate of one token per 4 bytes (`bytesIn + bytesOut`, at least 1),
  marked `tokensEstimated`. Cache hits cost 0. Refusals count nothing.
- The same 80 %/cap warning lines are written for tokens. Once the day's tokens reach the cap,
  the next request is refused before its body is read and before any leg is chosen; as with
  `perDay`, a wait longer than `limits.fastRefusalSeconds` (default 300 s) is a **402** with no
  `retry-after`, so opencode ends with the daily-cap error at once instead of waiting hours, a
  shorter one a **429** with the header, and the first refusal of the day writes one usage row
  (`"status": "limited"`, `"limit": "tokens"`). Tokens are known only after the answer, so a
  request that is already running may overshoot the cap by its own size, and requests running at
  the same time all pass. The estimate over-counts tool-heavy JSON, which is the safe direction.
- The count is rebuilt from `usage.jsonl` at start, and starts again at 0 at local midnight. Like
  `perDay` it fails closed (`"1000"`, `-1`, `1.5`, or two entries with different caps leave the key
  reaching nothing) and a change is picked up automatically by the running gateway on the next
  request (and via `SIGHUP`), with no restart.
- `keysmith key usage fp:<8 hex> --json` reads `usage.jsonl` itself (the gateway need not run) and
  prints one line: `{"fp","label","requests","perDay","tokens","tokensEstimated","tokensPerDay","refused","resets_at"}`.
  An unknown fingerprint exits 2. `/v1/keysmith/usage` lists `tokens`, `tokensEstimated`,
  `tokensPerDay` and the combined daily `state` (`ok`, `near` at 80 %, `out` at a cap) per key;
  `keysmith usage` and the status page show the same state.

### Per-minute limit, parallel cap, monthly USD budget, expiry and disable switch

Alongside `perDay`, an `auth.keys` entry can carry a rolling 60-second request limit (`perMinute`),
a per-key concurrent metered-POST limit (`parallel`, `1..256`), a monthly metered USD budget
(`usdPerMonth`, `> 0`, at most 2 decimals, up to `100000`), an ISO expiry (`expires`), and a
suspend switch (`disabled`):

```json
{ "key": "ks_…", "label": "ci", "perMinute": 30, "parallel": 4, "usdPerMonth": 25.00, "expires": "2027-01-31", "disabled": false }
```

```bash
keysmith key add ci --per-minute 30 --parallel 4 --usd-per-month 25 --expires 2027-01-31 --out ~/.config/ci/keysmith.key
keysmith key scope fp:3f9a0c12 --per-minute 60 --parallel 8 --usd-per-month 50 --expires 2027-06-01T00:00:00Z
keysmith key scope fp:3f9a0c12 --disable        # refuse every request (403) without deleting the entry
keysmith key scope fp:3f9a0c12 --enable         # restore it
keysmith key scope fp:3f9a0c12 --no-per-minute --no-parallel --no-usd-per-month --no-expires
keysmith key list                               # … 30 requests/minute · parallel 4 · $0.00 / $25.00/month · expires 2027-01-31
```

- **Order of refusals:** `disabled` (**403** `permission_error`), then `expires` (**401**
  `authentication_error`, `"key expired"`), then `parallel` (**429** `rate_limit_error` with
  `Retry-After: 1` and `"too many concurrent requests for this key (parallel=N)"` on metered POST
  routes), then `usdPerMonth` (**402** `quota_exceeded_error` without `retry-after` when the UTC
  month resets more than `limits.fastRefusalSeconds` away, **429** with it for shorter waits),
  then `perMinute` (**429** `rate_limit_error` with `retry-after` in whole seconds from
  1 to 60), then `tokensPerDay` and `perDay` (**402** `quota_exceeded_error` with no `retry-after` while local midnight is more than `limits.fastRefusalSeconds` away, **429** with it in the last minutes). A refused request counts
  toward no daily or per-minute limit, and messages name only the key's own limit, never the key or other keys' totals.
- **Monthly USD budget (`usdPerMonth`):** sums metered USD spent by this key across every adapter and
  credential account it reaches in the current UTC calendar month, seeded once from the month's
  `usage.jsonl` on start and updated in memory per row (so checks read no file on the request path).
  Unpriced rows (cost unknown, such as a flat-rate CLI or an adapter without a price table entry)
  add nothing, as in `limits.spend`. Tokens reported only as a total have no price in the reports, but both
  limits count them at the dearer of the input and output rates. An in-flight request holds an estimate of its own metered cost
  (released on completion, stream abort, upstream error, or cache hit) so concurrent requests cannot
  overshoot the remaining budget together. `keysmith key list`, `keysmith key usage`, `keysmith usage`
  (including `keysmith usage --by label` and `?by=label`), and `/status` show month-to-date spend
  alongside the budget (scoped keys see only their own budget). The refusal names the reset
  time. The budget amount is in `x-keysmith-limit` (for example, `25.00 USD/month`), not the body.
- **Per-key concurrency (`parallel`):** counts active metered POST requests per key and always
  decrements in `finally` (including stream aborts, upstream errors, cache hits, and client
  disconnects). Live key reloads apply the new `parallel` cap on the next request without
  resetting in-flight counts of requests still running. WebSocket Live sessions (`/v1/live/gemini`)
  are not counted yet.
- **`expires` format:** requires an ISO date (`YYYY-MM-DD`) or ISO date-time
  (`2027-01-31T00:00:00Z`). A date alone is **00:00 UTC** at the start of that date (end of that
  UTC day is not assumed).
- **Status page and usage:** a disabled or expired key is refused on `/status` and cookie login as
  well (403 when disabled, 401 when expired). An unscoped key viewing `/status` — and
  `keysmith usage` — sees `disabled` or `expired` next to the key, including keys that carry
  `perMinute`, `expires` or `disabled` without `perDay`. `keysmith usage` and the `daily` and `spend`
  rows of `/v1/keysmith/usage` name a key by its label, or by its place in `auth.keys`
  (`(unlabelled #2)`) when it has none, never by its fingerprint.
- **Disk safety and fail-closed parsing:** like `perDay`, `perMinute`, `parallel` and `usdPerMonth`
  count the metered routes (listing models/routes and `/status` are not counted), and only the first refusal
  per key per minute writes a `"status": "limited"` row to `usage.jsonl` and a log line. A
  malformed `perMinute`, `parallel` (must be an integer `1..256`), `usdPerMonth` (must be `> 0`, at
  most 2 decimals, up to `100000`), `expires` (`"tomorrow"`) or
  `disabled` (`"yes"`), or the same key listed twice with different values of any of them, leaves
  that key reaching nothing and names its fingerprint in `keysmith doctor` and `keysmith key list`.

### Recipe: an agent key that cannot reach claude-api

Say `claude-api` is an Anthropic HTTP adapter that spends a credit you use on purpose. An agent
that gets a key of its own must not be able to spend it — not by naming it, and not through an
alias that has, or later gains, a `claude-api` leg.

A scope binds only an agent that cannot read keysmith's config. The config is `0600` and its
owner's; an agent that runs as the same OS user, with a shell, reads the unscoped key out of it
the way the scripts above do (`KEY=$(jq …)`) and reaches `claude-api` with that.
Run the agent as another OS user, in a sandbox, or in CI given its own key and nothing else — the
`--out` file, or a secret holding it — and keep every unscoped key where the agent cannot read it.

```bash
keysmith key add ada --deny claude-api --out ~/.config/ada/keysmith.key
keysmith key who-can claude-api                          # ada's fingerprint is under "not reachable by"
```

No restart is needed: the running gateway picks up the new key and its scope automatically on the
next request (and via `SIGHUP`).

The agent reads its key from that file. Asked for `claude-api/…` it gets a 403 that names
`claude-api`; asked for an alias whose first leg is `claude-api`, it is answered by the next leg,
and its usage row says `"skipped": ["claude-api/…"]`; `/v1/models` does not list `claude-api`
for it. For an agent that should reach only routes you name, use an allow-list instead, where an
adapter added later stays out until you add it to the list:

```bash
keysmith key add ada --allow agy,alias:argon --out ~/.config/ada/keysmith.key
```

## Batch jobs: work that can wait, at half the price

Off by default. The CLI and gateway batch routes are available only when `batch.enabled` is `true`. Restart the gateway to apply a change to this flag. While it is off nothing new can be submitted, but the CLI still answers `status`, `results` and `cancel` for a job it sent before.

```
keysmith batch submit jobs.jsonl --adapter anthropic --name eval-1 --cap-usd 5 [--key fp:<8 hex>|<label>] [--cache]
keysmith batch status [eval-1]      # asks the upstream; a job is found again on disk after a restart
keysmith batch results eval-1       # writes jobs.results.jsonl, one line per request, same custom_id
keysmith batch cancel eval-1
```

- Input: one JSON object per line, `{"custom_id": "r1", "params": {"model": "...", "max_tokens": 1000, "messages": [...]}}` (the Messages request, as the Message Batches API takes it). At most 100,000 requests or 256 MB.
- Only an adapter on the `anthropic` wire takes a batch; any other is refused with a message. Gemini batches are not built.
- Before anything is sent, keysmith estimates the most the batch can cost (every input token at the batch rate, every request answering with its full `max_tokens`, characters / 3.5 as tokens, rounded up) and refuses when it is above `--cap-usd`. A model with no entry in `pricing` is refused too: a cap cannot be checked without a price.
- `--key` applies that key's allow/deny list, expiry, disabled switch and daily cap (`perDay`) to the batch, as a live request would. Without `--key` the owner of the config submits, unscoped.
- A job name sends once: the job file under the data dir (`batch/<name>.json`) is created before the request goes out, so a second `submit` of the name sends nothing. When `limits.spend` or a key's `perDay`/`usdPerMonth` applies, concurrent submits take `batch/.submit.lock` one at a time, so two of them cannot both see the same empty set of earlier estimates; the lock is held only across the check and the write, never the network, and a lock left by a dead process is taken over (a live one is waited for up to 30 s).
- If the send has no clear answer (network error, timeout, 5xx, unreadable 2xx), the job is saved as `unanswered`, not `failed`, and its estimate stays held for 24 hours, the longest a batch runs, and then until the month in which they ended is over (under a windowed cap: until that window ends): a second submit is refused while it could still have been taken, and `status`, `results` and `cancel` say the job has no upstream id yet. A 4xx does not count: the job is saved as `failed` and the next submit may go.
- A job that was taken holds its estimate under every cap that covers it until `batch results` has written its rows, whatever its date: fetch the results of finished and canceled jobs, or the cap stays partly filled. A job whose results are no longer kept upstream holds it until its file is removed from `batch/`.
- Cost: every result is billed at the entry's `batchFactor` (0.5 unless set) of the live price (a 1-hour cache write at the entry's `cacheWrite1h`, 2x the base input rate without one); `usage.jsonl` gets one row per request with `batch: true`, and `batch results` prints the real total beside the estimate. Requests that errored, expired or were canceled are not billed and get a zero row. Whether promotional credit pays for batches is not in Anthropic's documentation: the first small job shows it on the Console.
- `--cache` puts one 1-hour `cache_control` mark on the system prompt when it is long enough to be cached (512 tokens for the 5.x models, up to 4,096 for others) and nothing carries a mark yet. Cache hits inside a batch are best-effort.
- Anthropic keeps batch data for 29 days and zero data retention does not apply: send nothing secret or personal.

Example, the eval harness reference run (500 requests, Sonnet 5.5, capped at 3 USD):

```
keysmith batch submit eval/reference.jsonl --adapter anthropic --name eval-ref-1 --cap-usd 3 --cache
keysmith batch status eval-ref-1          # repeat until ended (most batches take under an hour)
keysmith batch results eval-ref-1
keysmith usage --by tag                   # batch/eval-ref-1 carries the real cost
```

### Batch HTTP API

Use a gateway API key with `"permissions": ["batch"]` in its `auth.keys` entry. `admin: true`
and an adapter named in `allow` do not grant batch access. The adapter and model must also pass
the key's normal `allow` and `deny` rules. Send the key as a bearer token or `x-api-key`.
A key needs `usdPerMonth` to submit a job.

`POST /v1/batches` takes inline requests, not an uploaded file or file ID:

```json
{
  "adapter": "my-anthropic-adapter",
  "endpoint": "/v1/messages",
  "completion_window": "24h",
  "capUsd": 0.25,
  "requests": [
    {
      "custom_id": "row-1",
      "method": "POST",
      "url": "/v1/messages",
      "body": {
        "model": "my-priced-model",
        "max_tokens": 100,
        "messages": [{ "role": "user", "content": "Summarize the example." }]
      }
    }
  ]
}
```

- Name a configured, enabled Anthropic-wire adapter and a priced upstream model. Requests are
  text-only Messages requests without tools. Each `custom_id` must be unique within the job and
  contain 1–64 letters, digits, `_`, or `-`. The JSON request body has a 1 MiB limit and accepts
  1–1,000 rows. The completion window defaults to `24h`.
- Submission returns a `batch` object with a gateway-generated `id`. Use `GET /v1/batches/{id}`
  for status, `POST /v1/batches/{id}/cancel` to cancel, and `GET /v1/batches/{id}/results` to
  retrieve finished results (provider Messages Batch JSONL, up to 32 MiB). Only the submitting
  key can operate the job. The gateway saves job metadata for status and accounting, not request
  or result payload files. Use HTTP for HTTP jobs and the CLI for CLI jobs. There is no `/v1/files`
  flow and unmodified OpenAI SDK file-based submission is not supported.
- A missing or invalid positive `capUsd` returns `400`. A key without permission or a submitter
  without a configured monthly budget gets `403`. Other batch-enabled keys see `404` for a job
  they do not own. If the estimate would exceed the key's remaining budget, the gateway returns
  `429` without submitting to the provider.
- Live requests and HTTP batches on the same gateway process use the same key budget. Pending
  batch estimates and in-flight live estimates hold room in that budget. Fetch results for
  finished or cancelled jobs to replace the pending estimate with metered usage. An unconfirmed
  submission can still hold its estimate; check the job ID in the error before retrying.

## Circuit breaker per adapter

Off unless the config says so. Failover tries each leg of a route in turn, so a dead provider is asked again, and its timeout paid again, on every request. The breaker remembers consecutive upstream failures per adapter (the source, not the model) and passes the adapter by for a cooldown.

```json
"circuitBreaker": { "enabled": true, "failureThreshold": 3, "cooldownMs": 30000 }
```

An adapter can override any field, those of the [stop](#stop-a-source-that-keeps-failing) below too: `"adapters": { "groq": { "circuitBreaker": { "failureThreshold": 5 } } }` (`"enabled": false` there keeps one adapter out of it). `keysmith config set circuitBreaker.<field> <value>` changes the top-level block; a running gateway takes a change of either without a restart, and keeps the previous value when the new one is bad.

- **What counts:** a network error, a timeout, a 5xx, a 408 and a 429 (the cooldown is then the longer of `cooldownMs` and the upstream's `retry-after`). A failure after the answer had started streaming counts too. An error inside a `200` answer counts as the same error with a status would: a prompt longer than the context does not.
- **A source that cannot work for anyone counts as well:** a `401` or a `402` from the provider (the source's key was refused, its account is empty), and a source whose own setup is broken, although keysmith notices that before it asks: a CLI that is not on `PATH`, a key or secret that cannot be read. An account that the catalogue closed over such an answer (its `group`) counts once, not again for each request that was out.
- **What does not count,** and does not reset the count either: a `403` (providers also use it for one model or one text, so it does not say that the source is broken), a 400, a 404 or any other 4xx, a client that aborts or closes its stream, and a leg keysmith itself refused before the source was asked (spend cap, key scope, credit guard, the catalogue's limits, a full MCP bridge, a workspace file it cannot write). keysmith asks a provider with the source's own key, never with the caller's; the one exception is an `api_key` in the body of an embedding, which goes up as it came, so that request is never the probe of a stopped source.
- **CLI adapters** that tell the provider's status (opencode, codex) count by it, as above: opencode's `403` for one free model does not count. The others have none: a run that fails ("internal error", "quota reached", no output) counts as a 502 or a 504, and one that asks for a sign-in as a 401. A CLI that renews its own sign-in and then answers has not failed. One that failed over the request does not count, read off the CLI's text: a model name it does not know, a prompt too long. Nor does a request longer than a command line can carry (a `400`), or a tool call or reply that does not fit the request's tool schemas. A CLI that prints its error as a normal answer and exits with 0 cannot be told from one that works.
- **States:** closed, then open after `failureThreshold` failures in a row; open adapters are skipped (the usage row's `skippedLegs` has `reason: "circuit_open"` and `retryAfterMs`); after `cooldownMs` one request is let through as the probe (half-open: a second request meanwhile is passed by) and a success closes the breaker, a failure reopens it.
- **A route never fails without asking anyone:** when every leg of a route is open (a request that names one adapter alone is the same case), the leg whose cooldown ends first is asked as the probe.
- **See it:** `GET /v1/keysmith/breakers` lists each adapter that has a state (`state`, `consecutiveFailures`, `retryAfterMs`, `lastStatus`: names and numbers, never an error text); `POST /v1/keysmith/breakers/reset` (optionally `?adapter=<id>`) closes them. Both are for an unscoped key; a scoped key gets 403. `keysmith status` and `keysmith doctor` show the setting and `keysmith status` the open ones.
- A value that does not validate (`failureThreshold: 0`, say) leaves the breaker off and `keysmith doctor` names the field. An open breaker is kept in memory and a restart closes it; a stop is kept in a file.
- The catalogue's own cooldown after an upstream 429 is separate and untouched: a leg the catalogue refuses locally is a skip, never a breaker failure.

### Stop a source that keeps failing

An open breaker is a preference: with nobody else to ask, the source is asked all the same. `stopAfter` makes it a refusal. After that many counted failures in a row nothing is sent to the source, not even for a request that names it, until one probe has answered. Off by default (`0`).

```json
"circuitBreaker": { "enabled": true, "failureThreshold": 3, "stopAfter": 10, "stopMs": 7200000, "stopMaxMs": 86400000 },
"notify": { "command": ["/usr/local/bin/tell-me", "keysmith"], "timeoutMs": 10000 }
```

- **`failureThreshold` and `stopAfter`** read one count, and each works whatever the other is; both need `enabled`. With `stopAfter` higher, the source is first passed by for short cooldowns, and each failed probe of those adds one to the count until it stops. With `stopAfter` equal or lower, it stops without ever being merely open. A success sets the count back to 0.
- **The pause** is `stopMs` (2 hours by default), or the upstream's `retry-after` when that is longer (at most 24 hours), and never longer than `stopMaxMs`. Then ONE request is let through as the probe. A success opens the source; a failure doubles the pause, up to `stopMaxMs` (24 hours by default). Requests that were already out when the source stopped change nothing, however they end.
- **What the caller gets:** a route goes on to its next leg (`skippedLegs` has `reason: "source_stopped"`). With no leg left the answer is `424` with code `source_stopped`: after how many failures, when the source is asked again, and the command that opens it. Common SDKs retry 408, 409, 429 and 5xx by themselves, and not a 424; `retry-after` holds the real wait.
- **Open it at once:** `keysmith open <adapter>`, or `POST /v1/keysmith/breakers/reset`. No restart. A stop that could not be written to its file (a full disk) is known to the running gateway only; `keysmith open` asks it.
- **See it:** `keysmith closed`, `status` and `doctor` list a stopped source apart from one closed by hand, and `GET /v1/keysmith/breakers` has it as `state: "stopped"` with `stoppedAt` and `stoppedUntil`. `doctor` does not ask it.
- **The stop survives a restart** in `stopped-sources.json`, next to the shutoff file and written like it (lock, temp file, rename, `0600`): names, counts, times and a status number. Unlike a broken shutoff file, a broken stop file refuses nothing: `doctor` names it, and the next stop replaces it and keeps a copy.
- Chat, messages, responses and tool requests are counted. Embeddings, `count_tokens`, a batch, a Gemini Live session and a `classifier` call are not, but they are refused while the source is stopped; an embedding can be the probe. Decision runtimes have no breaker.

`notify` runs a command when something happens to a source; without it nothing is run. The command is started without a shell (give a full path), beside the request and never in its way, with one JSON line on its stdin and nothing of it in its arguments:

```json
{"event":"source_stopped","adapter":"groq","failures":10,"lastStatus":503,"until":"2027-01-31T12:00:00Z"}
```

| `event` | Sent |
|---|---|
| `source_stopped` | once for each stop; a failed probe is the same stop |
| `source_recovered` | once, when the probe answered (`until` is `null`); not when you open the source yourself |
| `caller_keeps_asking` | when one key was refused 20 times within an hour (`count`) for a stopped source, at most once in 24 hours for each key and source; `label` is the key's label, when it has one. Counted in memory: a restart starts again |

No error text, prompt, answer, key or header is in it. The command gets `PATH`, `HOME` and a few variables of the desktop session, not the rest of the gateway's environment, where provider keys may be. One that cannot be run, fails or is still running after `timeoutMs` (then it is killed) is one log line until a notice gets through again; the notice is not sent a second time. `notify` is changed in the config file, not by `keysmith config set`.

## Provider quota: keyflip's panel, from keysmith

`keysmith quota` (and the read-only MCP tool `keysmith_quota`) shows keyflip's provider usage panel next to keysmith's own numbers. keysmith asks keyflip's daemon, read-only, on loopback: `GET /v1/usage` (one row per provider × account × pool: used, left, unit, reset time, source, age, state `ok | near | out | unknown`, or the reason there is no reading) and `GET /v1/pace`. Each keysmith source adds its requests, errors and tokens from the usage log (last 24 h, `--hours N`), the `x-ratelimit-*` headers it recorded and the Kiro credit reading.

```sh
keysmith quota          # tables
keysmith quota --json   # { keyflip: { ok, url, reason? }, rows, providers, pace, sources, routing }
```

- **keyflipd down:** the command still succeeds; `keyflip.ok` is `false`, `keyflip.reason` says why (not running, an old keyflip without the panel, a timeout), and `sources` carries keysmith's own numbers.
- **Where:** `http://127.0.0.1:47821` by default; `keysmith config set keyflip.url http://127.0.0.1:<port>` or `KEYSMITH_KEYFLIP_URL` changes it. Only a loopback `http` address is accepted.
- **Status page:** an unscoped viewer sees the same tables in a "Kota" section (a scoped key does not).
- **Which provider a source draws on:** keyflip's rows for the keysmith source id first (keyflip reads keysmith's `x-ratelimit` record), else the CLI it runs (`claude`, `codex`, `agy`, `kiro-cli`, `qoder`, `opencode`, `gemini`, `cursor`, `copilot`, `kilo`) or the host it calls (OpenRouter, Groq, Mistral, Cloudflare, TokenRouter, Kilo, Anthropic as `api`, GitHub Copilot). `"quotaProvider": "<keyflip provider id>"` on an adapter sets it; `"none"` opts it out.

### Task classes: `taskClasses` (off by default)

`"taskClasses": { "code": { "model": "claude-pool", "effort": "medium" } }` lets a client say what kind of work a request is (`x-keysmith-tag: code`) and the config say which model does it, at which effort. A tag that is no class changes nothing. `keysmith route classes` prints the table, `keysmith route explain --tag code "<prompt>"` where it goes. All of it: [docs/adapters.md](docs/adapters.md#task-classes-taskclasses); clients that cannot set a header per request: [docs/clients.md](docs/clients.md).

### Routing hint: `routing.respectQuota` (off by default)

```sh
keysmith config set routing.respectQuota true
```

With it on, an alias or an `auto/*` virtual model passes a leg by when the panel says its source is out: a keysmith source row in state `out`, or, for a provider with several accounts (the Claude CLI), every account `out` or, by pace, `rest`. The usage row's `skippedLegs` has `reason: "quota"`. A request that names an adapter is never refused by this, a one-leg alias is left alone, a source with no reading is never passed by, and when every leg of a route is out the route is asked as written. The panel is read at most once a minute; a read older than five minutes (keyflipd went quiet) is not acted on, nor is an `out` row with no reset time that is older than an hour. `keysmith route explain` lists the legs it would pass by as `quotaSkipped`. The quota pass runs before the credit guard, the circuit breaker and the tool-capability check: when those then rule out the legs that are left, the request fails as it would have with those legs alone, so turn it on for routes whose remaining legs can carry the traffic.

### Latency order: `routing.order` (off by default)

`keysmith config set routing.order latency` lets an alias or an `auto/*` virtual model ask its faster legs first: legs with at least 5 answers are sorted by p50, only among consecutive legs of the same tier and the same cost class (local, free, subscription, paid), so the tier order and free-before-paid hold. A leg with fewer answers keeps its declared place. Details and limits: [docs/adapters.md](docs/adapters.md#latency-order-routingorder-off-by-default).

### Several accounts of one CLI: `routing.whenBusy` (off by default)

`keysmith config set routing.whenBusy next` lets an alias or an `auto/*` virtual model of several accounts of one CLI use them side by side: a request that finds the process slots (`maxConcurrent`) of its leg in use goes to the next account with the same model that has a free one; when none has, it waits for the first one that comes free. It never goes to a paid API because of that: an API at the end of the chain answers only when the accounts failed. The config of such a pool: [docs/adapters.md](docs/adapters.md#several-accounts-of-one-cli-routingwhenbusy-off-by-default).

## Exact response cache

Off unless the config says so. A repeated non-streaming `POST /v1/chat/completions` can be answered from memory, at no upstream cost, when the same caller sends the same request again.

```json
"cache": {
  "enabled": true,
  "ttlSeconds": 3600,
  "maxEntries": 500
}
```

The default is `"enabled": false` (one hour, 500 entries, when you turn it on in `config.json`). A value that is not that shape is a `keysmith doctor` error and the cache stays off. Nothing is written to disk; a restart empties it. Answers larger than about 1 MB are not stored.

A request is cached only when it is not streamed, offers no tools and has no tool history, carries no session (`x-keysmith-session` or `session`), and is one you opted into: `temperature` is `0`, or the request sends `x-keysmith-cache: use`. The first answer is `x-keysmith-cache: miss`. The next one, while it is still inside `ttlSeconds` and has not been evicted, is `x-keysmith-cache: hit` with a new `id` and `created`, and the upstream is not called. The key is a SHA-256 of the caller's key hash and the fields that change the answer (model, messages, temperature, the token limits, `include_reasoning`, `response_format`, `stop`, `seed`, and the effort fields — computed after `guard.secrets` masking or blocking when enabled), so one gateway key never reads another's answers. Streaming, `/v1/messages`, `/v1/responses`, embeddings and tool calls are not cached. A failed or partial upstream answer is not stored.

Older versions also had a similar-answer (`semantic`) cache. It was removed: nothing used it, and it could return the answer of a slightly different question. A `cache.semantic` block left in a config is ignored, and `keysmith doctor` says so unless it was turned off.

A hit still counts as one request against a key's daily cap (that count happens before the body is read). It adds no spend: the usage row is `"cache": "hit"` with cost 0 (shown by `keysmith usage --tail` and `GET /v1/keysmith/usage?tail=…`), and nothing is reserved against `limits.spend`. While the cache is on, the status page shows `response cache: N hits / M misses, K entries` from those counters.

**A cached answer is the answer of an earlier call** (and with `guard.secrets` `"off"`, cached answers hold whatever the prompt and reply held, in memory only, until TTL or restart). An agent loop that needs a fresh answer should leave the cache off, or omit both `temperature: 0` and the `x-keysmith-cache: use` header.

## Structured-output healing

Off by default (`"structuredOutput": { "mode": "off" }`). When enabled (`"mode": "heal"`), non-streaming requests on `POST /v1/chat/completions` with `response_format` (`json_object` or `json_schema`) and `POST /v1/responses` with `text.format` (`json_object` or `json_schema`) prepend a short JSON instruction to a copy of the request's messages and buffer each plain leg's response before emitting it:

```json
"structuredOutput": { "mode": "heal" }
```

- **Healing & validation:** strips surrounding markdown code fences and prose, removes trailing commas, closes open brackets/braces only when truncated after a complete value (never after a half-written number, literal, or key), and validates `json_object` or `json_schema` (without running `pattern` regexes). Inputs over 4 MB are refused without scanning.
- **Failover & circuit breaker:** a healing or schema failure becomes an HTTP `502` with `error.type: "invalid_output"` before any byte goes to the client, so failover tries the next leg in the route (recording the failed leg and its tokens in `failedLegs`). Because invalid JSON is the model's reply rather than an upstream outage, it does not trip the per-adapter circuit breaker.
- **Usage & cache:** non-streaming rows record `structuredOutput: "valid"` or `"healed"` (with `healed: true`). Failed `502` responses are never written to the exact response cache; healed responses are cached as canonical JSON. Streaming requests with a spec pass through unchanged and record `structuredOutput: "unchecked"`. Requests carrying `tools`, tool history, `response_format: { "type": "text" }`, `/v1/messages`, and `/v1/embeddings` are untouched.
- **Config & doctor:** `keysmith config set structuredOutput.mode heal|off` updates it (picked up automatically on the next request, or immediately on `SIGHUP`); an invalid value logs an error, fails `keysmith doctor`, and leaves healing off.

## Usage audit, pricing and spend caps

Every request writes one JSON line to `usage.jsonl` (`0600` in a `0700` directory; every string
redacted before encoding, and never a key, a prompt, an answer, a header or a request URL).
Alongside `ts`, `model`, `status`, `ms`, `usage` (`input` — every input token the upstream
charged, cache reads and writes included, on HTTP and CLI rows alike — with `output`, `cacheRead`
and `cacheWrite` beside it), `stream`, `client`, `error`, `key` (`"fp:…"`) and `scope`, each line
records:

- **`label`** — the gateway key's label from `auth.keys`, beside its fingerprint (`key`).
- **`adapter`**, **`kind`** (`"http"` or `"cli"`) and, for an HTTP adapter, **`host`** — the
  upstream `hostname[:port]` alone, with no path and no query.
- **`account`** — which credential the adapter spent, named and never valued: an explicit
  `account` on the adapter config, else for `{exec:security find-generic-password … -s NAME …}`
  the keychain service `NAME`; for `{env:NAME}` the variable name `NAME`; for `{file:PATH}`
  `path.basename(PATH)`; for any other `{…}` reference `"exec"` (with no text from it); and `null`
  for an unreferenced literal key or no key (never read from a CLI's stdout).
- **`face`** — `"chat"`, `"messages"`, `"responses"` or `"embeddings"` (`/v1/chat/completions`,
  `/v1/messages`, `/v1/responses` — including the UHP server and relay — and `/v1/embeddings`).
- **`bytesIn`** / **`bytesOut`** — the request and response body sizes in bytes.
- **`upstreamId`** — the provider's request id when it returns one (such as Anthropic's
  `request-id`, OpenAI's `x-request-id`, or a UHP upstream's `resp_…` response id), to reconcile a
  line with the provider's console.
- **`tag`** — the client's `x-keysmith-tag` request header (e.g. `ao-review`), kept when it is
  1–40 characters of letters, digits, `-`, `_` and `.`, dropped otherwise, and absent when not
  sent.
- **`cache`** — `"cache": "hit"` when the answer came from the response cache.
- **`cost`** — `{usd, basis}` (pricing derives uncached input as `input - cacheRead - cacheWrite`
  at the `input` rate and prices `cacheRead` and `cacheWrite` at their own rates, uniformly across
  every adapter and parser):
  - `"metered"` for a per-token HTTP adapter matched by `pricing` (`harnessrouter` included),
    computed from `input - cacheRead - cacheWrite`, `output`, `cacheRead` and `cacheWrite` tokens;
  - `"subscription"` for a CLI adapter or a subscription-backed HTTP profile (`traycer`, `usd: 0`),
    with `listUsd` holding what those tokens would cost at the list rate `pricing` names for that
    model, when it names one;
  - `"unpriced"` with `usd: null` and `reason` when the row's token counts are unknown (`usage: null`
    with `usageReason`), or `usd: 0` when no price entry matches (`keysmith usage` prints such a
    row as `unpriced`, with its tokens, not as $0.00).

  `reported: true`: the provider named the cost itself. `partial: true`: `usd` is a lower bound,
  because some counts are missing. `limitUsd`: what the spend limits count when that is more than `usd`.
- **`usage.unsplit`** — tokens the provider named only as a total, in addition to `input` + `output`.
  They count toward the token limits. They have no price in `usd`; `limitUsd` counts them at the
  dearer of the input and output rates.
- **`usageReason`** — why a count is missing. Unknown is never a 0: such a row has `usage: null`.
- **`requests`** — how many requests the row's own HTTP `adapter` was sent: 2 when it was asked again, 0
  when keysmith refused the request itself. On a row of `keysmith usage record`, what was recorded.
- **`failedLegs`** — the sources that were asked before the one the row ends on. Each has its `adapter`
  (`account` when it has one), `requests` (HTTP), `usage`, `usageReason` when a count is missing, and `cost`.
- **`own`** — only beside `failedLegs`: `{usage, usageReason, cost}` of the row's own `adapter`, the last
  leg. The row's `usage` and `cost` are then the whole request's. Inside `own` and `failedLegs`, unknown
  counts are zeros with a `usageReason`. Limits, caps and reports count every leg on its own source.

An older keysmith reads these rows without a change: it ignores the fields it does not know, and nothing
has to be converted. Tokens in `unsplit` count 0 there, and a failed leg counts by the rules it had, until
the day or the month of those rows is over.

**One file per UTC calendar month.** The active month is always written to
`~/.local/share/keysmith/usage.jsonl`, so `tail -F ~/.local/share/keysmith/usage.jsonl` keeps
working across requests, rollovers and restarts. When the first line of a new UTC month is
written, the closed month's `usage.jsonl` is atomically renamed to `usage.jsonl.YYYY-MM` and a
fresh `usage.jsonl` starts the new month (and an entry dated in an older month goes straight to
its `usage.jsonl.YYYY-MM`). Nothing is ever deleted.

**Price table (`pricing`).** Keyed by `adapter/model` glob in `config.json`, in USD per million
tokens for `input`, `output`, `cacheRead`, `cacheWrite` (5-minute) and, optionally, `cacheWrite1h`
(1-hour; 0 is a price, 2x `input` when absent or not a number) and `batchFactor` (the Batch API's
share of the price; 0.5 when absent). keysmith ships defaults for the 17 Claude models from 4.5 to 5.6, read from
Anthropic's official pricing page, https://platform.claude.com/docs/en/about-claude/pricing, on
2026-12-22 (the batch discount is 50% on every model there). `keysmith price list` prints the table with
that page and date beside each entry.

| Glob | `input` | `output` | `cacheRead` | `cacheWrite` 5m | `cacheWrite1h` |
|---|---:|---:|---:|---:|---:|
| `*/claude-fable-5-2*` | `$8` | `$40` | `$0.2` | `$10` | `$16` |
| `*/claude-fable-5-1*` | `$10` | `$50` | `$0.25` | `$12.5` | `$20` |
| `*/claude-fable-5*` | `$10` | `$50` | `$1` | `$12.5` | `$20` |
| `*/claude-opus-5-6*, 5-5` | `$4` | `$20` | `$0.2` | `$5` | `$8` |
| `*/claude-opus-5*, 4-8, 4-7, 4-6, 4-5` | `$5` | `$25` | `$0.5` | `$6.25` | `$10` |
| `*/claude-sonnet-5-6*, 5-5` | `$2` | `$10` | `$0.1` | `$2.5` | `$4` |
| `*/claude-sonnet-5*` | `$2` | `$10` | `$0.2` | `$2.5` | `$4` |
| `*/claude-sonnet-4-6*, 4-5` | `$3` | `$15` | `$0.3` | `$3.75` | `$6` |
| `*/claude-haiku-5-5*` | `$0.1` | `$0.5` | `$0.01` | `$0.125` | `$0.2` |
| `*/claude-haiku-4-5*` | `$1` | `$5` | `$0.1` | `$1.25` | `$2` |

`claude-haiku-5-5` is priced by prompt length on that page: the rates above are for prompts up to
100K tokens; a request over 100K pays 5x on input and output, which one rate cannot tell apart.
A model with no entry is shown as `unpriced` in `keysmith usage` (tokens counted, no dollars, not
a $0.00) and `keysmith doctor` names it. Add an entry with `keysmith price set`:

```bash
keysmith price set '*/claude-haiku-4-5*' --input 1 --output 5 --cache-read 0.1 --cache-write-5m 1.25 [--cache-write-1h 2] [--batch-factor 0.5] [--dry-run]
```

It validates every number (0 or more, a plain decimal), copies the config to a dated backup,
writes through a temp file and a rename, mode 0600. The running gateway keeps its table until it restarts.

A config entry overrides any default that matches the same target; a price never comes from the
client:

```json
"pricing": {
  "claude-api/claude-sonnet-5-5*": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5 },
  "openai/gpt-5*":                 { "input": 1.25, "output": 10, "cacheRead": 0.125, "cacheWrite": 0 }
}
```

**Statistics (`keysmith usage` and `GET /v1/keysmith/usage`).** Reads every monthly log file in
full — not the last 5,000 lines — and groups by one or two dimensions (`key`, `label`,
`adapter`, `model`, `account`, `tag`, `day`, `client`), filtered by inclusive `--since` and
`--until` bounds (an ISO date/timestamp such as `2026-10-01` — where `--until YYYY-MM-DD`
includes that entire UTC day through `23:59:59.999Z` — or a relative duration such as `7d`,
`24h`), in `table`, `csv` or `json` format. Monthly log files, `--by day` and `limits.spend`
use UTC calendar days and months, while per-key `perDay` request caps reset at local midnight:

```bash
keysmith usage                                             # whole log, grouped by model
keysmith usage --by adapter,model --since 7d               # two dimensions, last 7 days
keysmith usage --by label,tag --since 2026-10-01 --until 2026-10-31 --format csv
keysmith usage --by account --format json
```

**Which features are used (`keysmith usage --features`).** Counts for the last 7 and 30 days, and the
names nothing used: what model requests used (route, streaming, tools, cache, guards, fallback, from
the usage log), CLI commands, MCP tools, and the gateway's pages and routes that ask no model. The
last three are counted in `~/.local/share/keysmith/feature-use/<UTC day>.log`, one name from a fixed
list per line, never an argument, a key, a label or a model; `log.usage: false` turns it off, and
files older than 40 days are removed. A command that ran counts even when it then failed; a route
counts when it answered below 400. `/healthz` is not counted. `--format csv|json` gives every
feature; a source with no record yet is empty there, not 0.

Each group and the grand total report: `requests`, `failures`, `refused`, `unknownUsage` (rows
whose token counts were unknown, counted apart so no token or USD total treats an unknown count as
zero — a bucket with only unknown-usage rows reports `null` for token counts and USD), token counts
(`input` — every input token charged, cache reads and writes included, on HTTP and CLI rows alike so
`keysmith usage` totals add like with like — `output`, `cacheRead`, `cacheWrite`), `meteredUsd`,
`listUsd` (kept apart from metered spend),
and `p50Ms` / `p95Ms` latency. Percentiles are computed from a fixed log-spaced latency histogram
(exact 1 ms resolution up to 100 ms, then 50 log-spaced buckets per decade up to 1,000,000 ms,
~4.7% bucket width, merged by adding bucket counts across cells and read identically by the
endpoint, the status page and `keysmith usage` so their numbers agree within one bucket).
`GET /v1/keysmith/usage?by=adapter,model&since=7d` takes the same parameters and answers JSON
from bounded in-memory aggregates under the key's scope: windows of 48 hours or less (`?hours=N`
for `N <= 48`, and the status page's 24h figures) answer from hourly cells rounded to the UTC
hour (`granularity: "hour"`, `roundedToWholeHours: true`), and wider windows answer from daily
cells rounded to whole UTC days (`granularity: "day"`, `roundedToWholeDays: true`, with `since`
naming the earliest kept day when older days have aged out). `?tail=N` returns recent rows from an
in-memory ring bounded by both count (at most 2,000 rows, `TAIL_RING_MAX`) and byte size (at most
2 MiB, `TAIL_RING_MAX_BYTES`; `tail` above 2,000 is refused with HTTP 400). `status`
(`ok`, `error`, `limited`, `blocked`, `denied`), `tag`, `key` (`fp:` plus 8 hex), `model`, `min_cost` and
`min_ms` filter those recent rows only — they need `tail`, and they do not change `stats`, `spend`
or `daily`. A scoped key still sees only its own rows, so `key=fp:<another>` is an empty `entries`
list. A value that is not a filter is `400 invalid_request_error` naming the parameter; an unknown
parameter is ignored. `min_cost` leaves out rows with no price and reports how many
(`entriesUnpriced`). `keysmith usage` takes the same filters as `--status`, `--tag`, `--key`,
`--model`, `--min-cost` and `--min-ms`, and they need `--tail`. On a verbatim
OpenAI-wire relay, keysmith reads `usage` from a non-streamed body or asks the upstream for
`stream_options: {"include_usage": true}` on a stream (stripping any `usage` member, `null`
included, that the client did not request and dropping a chunk only when nothing else is left
before forwarding); an HTTP adapter entry may set
`"streamUsage": false` for an upstream that refuses `stream_options`, in which case a streamed
relay records `usage: null` with a `usageReason`.

**Spend caps (`limits.spend`).** Caps monthly metered USD (per UTC calendar month) by adapter id
or by credential `account` (two adapters that reference the same credential share that account's
cap):

```json
"limits": {
  "spend": {
    "claude-api": 25.00,
    "anthropic-prod": 50.00
  }
}
```

Edit a cap from the command line instead of by hand: `keysmith spend list` shows each adapter's
cap, `keysmith spend set kilo-gateway 10` sets it to 10 USD a month, and `keysmith spend clear
kilo-gateway` removes it. The source is an adapter id from the config; an unknown source, a
negative amount or one that is not a number exits 2 and leaves the file as it was. A change makes
a dated `config.json.bak-…` backup (0600) first, writes the file atomically and sends SIGHUP to
the running gateway, which also picks the file up on the next request. A window on an existing cap
is kept unless `--since` or `--until` changes that endpoint. A new window needs both UTC days.
When a source has two entries in `limits.spend` (for example `adapters.openai` and a flat
`openai`), `set` changes the entry with the least room now and reports what the other still
allows. It uses recorded spend for each entry's own period. An exhausted, closed, or future
window has zero room. Use `--entry adapters|top` when the entries tie or the room cannot be
determined. With a running gateway, the reported room does not include its in-flight
reservations. Writing
`limits.spend.adapters.<id>` warns that machine-admin's `keysmith_promo_tavan.py` rewrites it.
`clear` still refuses such a source: reduce it to one by hand first. Lowering a cap to or under the month's spend prints a
warning, because that source then refuses requests without calling the model. Each change
appends one line `{ ts, kind: "spend.set" | "spend.clear", adapter,
cost_usd }` (the new cap; `null` for `clear`) to `admin.jsonl` in the data directory, apart from
`usage.jsonl` so it adds no request to the counts.

A cap may instead be one total over a window of UTC days — a promotional grant that expires,
whose spend would fall on paid credit after it: `{ "usd": 25, "since": "2026-11-12", "until":
"2026-12-09" }` counts the metered spend of every row from `since` 00:00Z up to `until` 00:00Z
(`until` is the first day it no longer covers), across the month turn, with what requests in
flight hold. It refuses once that total reaches the cap, and outside its window: before `since`
it has not opened, and from `until` on it has closed. An exhausted or closed window does not
reset, so the gateway does not send `retry-after`. A window that is not two
UTC days with `until` after `since` refuses every request instead of capping nothing. `keysmith
usage` and the status page show the window beside the spend (`total 2026-11-12 … 2026-12-09,
until excluded`).

Each cap's month-to-date `metered` spend is kept in memory — seeded lazily once from the current
UTC month's file on first use and again when the UTC month turns, and incremented as each
new row is written, with `adaptersSeen` bounded to 200 characters per name (cut with
`…[truncated]`, as in the aggregates) and at most 1,000 distinct adapter names
(`MAX_ADAPTERS_SEEN`) — so checking a cap reads no file on the request path. Once the recorded spend
has reached or passed the cap, the gateway refuses the request. For waits longer than
`limits.fastRefusalSeconds`, or for a window that will not reset, it returns HTTP `402`
(`quota_exceeded_error`) without `retry-after`. An unscoped key gets the cap in `x-keysmith-limit`
(`USD/month` or `USD/window`), not the body. A short wait still returns `429` with `retry-after`.
The gateway records the refusal; its log gets one `! spend cap hit — …` line with the spend when a cap starts
refusing, and another when what it says changes (another month, its window closed, another cap),
not one per refused request. A request already in flight when the cap is crossed finishes. An unreadable month file is
logged and surfaced on the status page, `keysmith doctor` and `keysmith status`, and makes its
caps fail closed; `keysmith usage` and the status page show each cap beside its current spend.

A capped metered HTTP source refuses a model the price table cannot name before anything goes
upstream. Such a row would be written as `unpriced` ($0) and never move toward its cap, so the
request is answered with HTTP `400` (`invalid_request_error`, `retriable: false`, no
`retry-after`) as `<model>: its price is not known, and <source> has a spend cap, so it is closed
for this model; add a price (pricing) to open it`, and the refusal is recorded. Subscription
sources, CLI adapters and adapters that report each answer's cost (`reportsCost`) are exempt,
because a cap can count what they spend; a dated name the table matches by a glob (say
`claude-haiku-4-5-20251001`) is priced and passes.

A decision source (`kind: "decision"`) and a metered `traycer` source are refused whole when
`limits.spend` names them, because their answers do not land in a row a cap can count: HTTP
`400` (`invalid_request_error`, `retriable: false`) as `<source> has a spend cap that cannot
count what it answers, so it is closed`. A subscription-backed source is exempt — a decision
source paid by subscription, and Traycer's default `costBasis: "subscription"` (`usd: 0`), whose
answer is an answer rather than an unpriced metered row. `keysmith batch submit` checks the same
cap before it writes a job file: the job's estimate counts with earlier jobs not yet in the
usage log (jobs that are `unanswered` still hold theirs), and a `--key` with `usdPerMonth` is
checked too.

**The Kiro credit guard.** Kiro reports no token counts, so a spend cap never sees what a kiro
leg spends. Every adapter that runs `kiro-cli` (`kiro`, `kiro-emu`, whatever its id) is guarded
by the plan's own meter instead: keysmith runs `kiro-cli chat --v2 --no-interactive --trust-tools=
--agent <the adapter's agent> /usage` (no tool trusted, the adapter's tool-less agent), reads
`Credits (X of Y covered in plan)`, and holds the adapter back while X/Y is at or over its
`creditGuardThreshold` (a share of the plan, `0.9` by default; any number above 0 with no upper
bound, or the string `"off"`; `keysmith set kiro creditGuardThreshold 0.95`, `1` to hold it back
only once the plan is spent, `1.12` to let it run into Kiro's overage up to 112% of the plan,
`keysmith set kiro creditGuardThreshold 3` to hold it back at 300%, `keysmith set kiro
creditGuardThreshold off` to never hold it back; on any other entry the key is a
load error). Overage is credits billed beyond the plan (`Credits (11200 of 10000 covered in
plan)`), paid by the account's overage setting; keysmith not holding an adapter back does not
stop Kiro from refusing once its own overage limit is reached. With `"off"` the meter is still
read, so `keysmith status` and `doctor` show the plan (`kiro (guard off)`), and a running gateway
picks up a changed threshold automatically on the next request (or immediately on `SIGHUP`, which `keysmith set` sends), without a restart. Held back, a route passes the leg by (`skippedLegs` in the row: `credit_guard`, the
share of the plan and the threshold) and the next leg answers; a request that names it gets a
`429` `rate_limit_error` that says why and names the plan's reset date, with a `retry-after` of
the time to that reset but at most 300 s (a reset weeks away would stop a client that honours it
for weeks, while the threshold may be raised or the plan topped up in the meantime); a virtual model whose classifier it is labels the request `medium` without asking it.
The reading is cached for ten minutes, and `/usage` runs at most once per ten minutes per Kiro
login (adapters with the same binary and environment share one plan and one reading) across
processes: an attempt is written to `credit-guard.json` (beside the usage log) before it runs,
and the file is read again before the next one is decided, so the gateway and `keysmith doctor`
never both read the plan inside the ten minutes. `serve` reads the plan at start and keeps it
fresh in the background, so no request — a failover leg least of all — waits for a reading;
only the very first reading of a login nothing is known of is waited for (at most 10 s). A
reading that stays silent for 30 s, or does not exit in 45 s, is stopped with the whole process
tree it started (SIGTERM, then SIGKILL) and counts as failed; a request's run is stopped the same
way when it times out or its client leaves. After three hung readings in a row (a sign-in that
waits for you looks like this) the next ones are one hour, then six hours apart instead of ten
minutes, so a broken sign-in does not start a kiro-cli that hangs every ten minutes; `status`
and `doctor` say so. A reading that comes back, or a `pauseFile` that appears, ends the wait;
`keysmith doctor` reads at the ten-minute rate all along, so run it once you have signed in. An adapter that runs kiro-cli with its own
`KIRO_API_KEY` needs its own `HOME`: `/usage` still reports the plan of the login in the
Keychain unless `HOME` points to that account. The meter only climbs until the plan resets, so
a reading at or over the threshold keeps the adapter held back when the readings after it fail
(a timeout, a login prompt, a new wording) — until one succeeds or the plan resets; a failure
with no reading of this period never holds anything back. Every failure is logged to the gateway's stderr, and doctor and `keysmith status`
show it (`the newest reading failed`). `doctor` shows each guarded adapter's state and the last
reading, counts a held-back leg as not carrying tools, and warns of an alias where a guarded leg
comes before a metered HTTP leg no `limits.spend` cap covers (from the threshold on, that leg
pays for the kiro traffic); `status` shows the reading the gateway last kept (it runs no
kiro-cli), and `/v1/keysmith/routes` has it as `credit_guards`.

### Catalogue limits

An optional catalogue file tells keysmith what each source allows, so it refuses locally
(`429` with `retry-after`) before the provider does. Nothing changes until `catalogue` is set
in `config.json` (`"catalogue": "~/catalogue.json"`); the file is re-read when it changes, and
an unreadable or invalid one is logged once and ignored.

```json
{
  "version": 1,
  "sources": [
    {
      "id": "tokenrouter",
      "reach": { "keysmith": "tokenrouter" },
      "limits": { "requestsPerMinute": 20, "requestsPerDay": 200, "tokensPerMonth": 5000000 },
      "limitsSource": { "url": "https://docs.example.com/limits", "read": "2026-12-22" },
      "dayBoundary": "utc",
      "models": [{ "id": "some-model", "tier": "free" }]
    }
  ]
}
```

Only `reach.keysmith` (the adapter id), `group`, `limits`, `limitsSource`, `dayBoundary` and
`models[].tier` are read; unknown fields are ignored.

`limitsSource` says where the limits come from: `{ "url", "read" }`, the provider's document and
the day it was read, or `{ "estimate": true, "by", "read" }`, a guess, who made it and when. Either
takes an optional `note`, such as how the day boundary was measured. `keysmith doctor` lists it per
source and marks the sources with limits that have none. keysmith never changes a limit itself, and
you should not raise one on an estimate: only the provider's document, named in `limitsSource`, is
a reason to. `dayBoundary` is the midnight at which the source's daily limits start again: `"local"`
(this machine's zone, the default) or `"utc"` for a provider that counts UTC days. Both fields are
optional; a wrong shape is logged and that field alone is ignored, so the limits still hold.

A `group` names sources that share one account: when one answers so no key
can use it (`402`, `403`, or a `429` whose text says quota, billing, balance or credit), the whole
group is passed by for the rest of that alias or `auto/*` walk, the refusing source included,
until its `retry-after` (seconds or an HTTP date) or the next midnight of its `dayBoundary`. A request that
names the adapter itself is served as before while its source is open and keeps the provider's
answer; once that refusal closed the source, a later request naming it is refused locally
(`402` `quota_exceeded_error`, no `retry-after`) before anything is sent, while another source
of the group is served as before. The refusal closes the group for later walks all the same,
and an account refusal from the classifier call of an `auto/*` model closes it too: the
request goes on as medium, past the closed legs. While the group is closed a classifier in it is
not asked, and the request is labelled medium. When every leg is gone the client gets the
`402` (`quota_exceeded_error`) with no `retry-after` that a spent day gets. Every upstream
request that spends the source is admitted first, translated or relayed as-is: a
`/v1/chat/completions` call that carries tools, a
`/v1/messages` relay, `/v1/embeddings`, the classifier call of an `auto/*` model, and the same
requests streamed or not. `count_tokens` and model listings are free. Over a limit nothing
is sent upstream, and a token limit counts each answer's usage row once (its usage, or the same
`(bytes in + bytes out) / 4` estimate the row gets when it has none), so tool answers and
answers cut short spend it too. The adapter's refusal is a `429` with a
`retry-after` of the time until the minute, day (the source's `dayBoundary`) or month window opens again, so an alias
moves on to its next leg. What the client gets: a wait up to `limits.fastRefusalSeconds`
(default 300 s, a per-minute limit) stays that `429`; a longer one (a day or month limit) is a
**402** (`quota_exceeded_error`) with no `retry-after`, which no client retries, and the text
`<adapter>: local limit reached (requests per day | tokens per day | tokens per month); resets at 00:00 local`
(the reset in local time, so `03:00 local` for a UTC day at UTC+3; a date before the time when the reset is more than a day away), and the cap's number in
`x-keysmith-limit` (`5000 requests/day`, `429000 tokens/day`, `9000000 tokens/month`), never in the body.
A source ID that matches a client retry pattern is replaced with `this source`; `keysmith doctor`
warns about these IDs. The same applies
when every leg of an alias is refused. After
an upstream `429` the translated path cools the adapter down for that response's `retry-after`,
or 60 s without one; a relayed or embeddings `429` does so only when the source has limits, and a
source without limits passes it through and is asked again. Requests inside a cooldown get a
local `429` with `retry-after` (the seconds left, rounded up) on every face, also when a tool
engine runs the request on an HTTP source. Counters live in memory; after a restart the day's
requests and tokens and the month's tokens are counted from the usage log's rows (each source that
was asked counts, a failed one too, a refusal made here does not), and start at 0 when the log cannot
be read. A usage row gets `source` and `tier` when the
catalogue knows the model; without a catalogue the rows are unchanged.

For `requestsPerDay` and `tokensPerDay`, the gateway log warns once per source and limit at
80% and once at the cap each day of the source. A charge that crosses both thresholds logs only the
cap warning. The line names the source, used amount, limit and reset time, never a key or
fingerprint. Warnings do not change which requests are refused. The usage log's source quota
sidecar remembers today's warnings across restarts.

`keysmith usage` shows the day's quota counters in **source daily caps**, with used
amounts, limits and percentages; a source on UTC days carries its own day and reset time. `keysmith usage --format json` reports them in `sourceDaily`.
The counters are published in the background. As in the limiter, a restart counts the source's
requests and tokens again from the usage log's rows since its midnight. Historical totals and CSV do
not include these quota records.

### Recording external usage

Work done outside the gateway can be counted next to it, with no server running:

```bash
keysmith usage record --source qoder --model some-model --tag job/1 --id r1 \
  --requests 1 --credits 2 --input 1200 --output 300 --ms 8000 --accepted true
keysmith usage record --from ~/runs.jsonl     # one JSON object per line, same field names
```

Each call appends one row with `face: "external"` (the adapter column is the `--source`), so
`keysmith usage --by adapter` counts it. With `--id` a second call with the same id writes
nothing (`already recorded`); a different `--accepted` for that id is added as an amending row.
A row that cannot be written to the usage log makes the command exit 1.

### Free models: `discover` and `freeOnly`

Set `"discovery": { "enabled": true }` in `config.json`, then `keysmith discover tokenrouter`
asks the adapter's `GET <baseUrl>/models` and writes the models whose input and output price
are both `0` to `<data>/discovered/tokenrouter.json`. The price fields default to
`pricing.prompt` and `pricing.completion`; change them per adapter with
`"discovery": { "tokenrouter": { "inputPricePath": "...", "outputPricePath": "..." } }`.
A `pricingUrl` (a price table read instead of `/models`) must be https: an http or unreadable address is refused with one line and no list is written.
With discovery off the command refuses; a `401` or `403` prints `renew key: <adapter>`.
`keysmith set tokenrouter freeOnly true` then refuses any model not on that list (`400`); the
file is re-read when it changes, so a new `discover` takes effect without a restart.

## Publishing it safely

`keysmith serve --tunnel` is the whole point for remote clients, and a tunnel is
transport, not authentication — the key still gates every request. Two modes:

```bash
brew install cloudflared
cloudflared tunnel login
keysmith tunnel setup llm.example.com          # prints what it will do
keysmith tunnel setup llm.example.com --yes    # tunnel create + route dns + ingress YAML
```

That is a **named** tunnel: stable hostname, survives restarts, ingress file you can
keep in a repo. Without it, keysmith falls back to a quick tunnel and says so — a
`trycloudflare.com` hostname is random and dies with the process, which is how a
"working endpoint" becomes three dead entries in someone's client config. Use named
tunnels for anything you paste into a client you will not reopen. Details:
[docs/tunnel.md](docs/tunnel.md).

Keep `host: "127.0.0.1"`. With auth off, `serve` refuses a null, non-string, blank, or
non-loopback host, and `tunnel run` refuses to start (the same rule as `serve --tunnel`):
the tunnel is public even when the gateway binds loopback. With auth off there is no key, so
none of the per-key limits (`perMinute`, `parallel`, `usdPerMonth`, `perDay`, `tokensPerDay`, `expires`) applies, and a CLI
adapter is a process spawner: an unauthenticated public gateway is a denial-of-wallet machine.

`keysmith install-service` installs user-level background persistence on macOS (launchd) and Linux (systemd), so the gateway — and the named tunnel, when configured — start automatically without a terminal. On both platforms it embeds absolute binary paths and a `PATH` that can find your CLIs, written so they outlive the shell that ran it and follow the upgrades you make: an fnm multishell path (which dies with that shell) and a path in your default fnm version go through `<fnm>/aliases/default/…`, another fnm version through its own directory, and a Homebrew keg (`…/Cellar/node/26.12.0/…`, gone after `brew upgrade`) through `…/opt/<formula>/…`. It stops any foreground `keysmith start` / `tunnel run` processes it is replacing — never the service manager's own gateway, which writes the same pidfile. `keysmith install-service --dry-run` prints the service definitions it would write and touches nothing. `keysmith uninstall-service` reverses it. Quick tunnels are not persisted: a random hostname that changes every start earns nothing from a service.

On macOS, `keysmith install-service` writes LaunchAgents (`~/Library/LaunchAgents/dev.keysmith.{gateway,tunnel}.plist`). Re-running it replaces the loaded agents: it waits until launchd has let go of the old one before loading the new, and retries a load launchd refuses ("Bootstrap failed: 5") for up to 30 s, then says which agent is down and the `launchctl bootstrap …` that loads it, letting launchd's throttled retry rebind the port. The gateway agent is `ProcessType: Interactive`; without it launchd runs the gateway, and every CLI the gateway spawns, at utility priority with throttled I/O (on a busy machine that tripled the wait for an agent's first token: 9–30 s against 4–5 s, same code). An agent installed by an older keysmith keeps its old plist — run `keysmith install-service` again to rewrite it.

On Linux, `keysmith install-service` writes systemd user units (`$XDG_CONFIG_HOME/systemd/user/keysmith-{gateway,tunnel}.service`, defaulting to `~/.config/systemd/user/`), runs `systemctl --user daemon-reload`, and enables and starts each unit with `systemctl --user enable --now`. Output is sent to the systemd user journal (`journalctl --user -u keysmith-gateway.service -f`). By default, systemd user services stop when your last login session closes and start at login; run `loginctl enable-linger $USER` once if you want the units to start at boot before login and keep running after logout.

## Changing an attached adapter

`keysmith add` copies a profile into your config; from then on the entry is yours, and these
change it without opening the file that holds the gateway key:

| Command | What it does |
|---|---|
| `keysmith set <adapter>` | its fields: `=` as its built-in profile has it, `≠` changed (the profile's value after it), `+` the profile has it and the entry does not, `·` the entry's own; then the common fields it does not set. A key is shown only as a reference (`{env:…}`), `env` and `headers` by name |
| `keysmith set <adapter> <field> <value>` | one field; the value is JSON when it parses. `--unset` removes it |
| `keysmith upgrade [<adapter>…]` | what its built-in profile gained since the entry was copied — a dry run. `--apply` writes it |
| `keysmith enable \| disable <adapter>` | `set <adapter> disabled false\|true` |
| `keysmith vision <adapter> on\|off` | `set <adapter> vision true\|false`: images on or off (off takes `image` out of `media` too), a CLI's `visionArgs` filled in from its profile when the entry lacks them |
| `keysmith tools <adapter> off\|emulate\|mcp\|auto` | `set <adapter> toolMode …`, the tool engine's templates filled in the same way |

Each goes through `set`'s checks: a value the gateway would not load is refused before it
replaces a working entry, and an `unsafeTools` adapter is served, or changed in what it runs,
only with `--allow-unsafe-tools`. A running gateway picks up changes to `promptCache` (HTTP
adapters), `creditGuardThreshold` (Kiro adapters), and disabling an adapter (`disabled: true`)
automatically on the next request (or on `SIGHUP`); re-enabling an adapter and all other adapter
changes take effect when it restarts.

Fields people set often:

```bash
keysmith set claude models '["sonnet","opus"]'   # what /v1/models lists for it
keysmith set claude timeoutMs 600000             # a run may take ten minutes
keysmith set evren streamIdleMs 60000            # HTTP stream: longest silence once the answer began, tool requests too (default: timeoutMs)
keysmith set evren streamMaxMs 1800000           # HTTP stream: hard cap even while active (default: 1800000)
keysmith set evren timeoutRetries 1              # retries on a silent HTTP upstream before first event (default: 1; 0 disables)
keysmith set claude maxImages 5                  # images per request (20)
keysmith set claude maxImageBytes 2097152        # the largest image, decoded (5 MB)
keysmith set ollama media image                  # a local vision model: images go up as image_url
keysmith set google maxFileBytes 10485760        # the largest PDF, audio or video file, decoded (20 MB)
keysmith set agy maxConcurrent 4                 # processes at once
keysmith set codex explicitOnly true             # answers codex/… by name only: no alias, no probe
keysmith set copilot priority 10                 # first in the flat listing
keysmith set google modelParams '{"gemini-4-argon":{"reasoning_effort":"high"}}'
```

**`keysmith upgrade`.** A profile gains things — `media` on `claude`, `openai`, `google`…, a tool engine's
templates on `agy`, `opencode`, `codex` and `qoder` — and an entry copied before that does not
have them. `upgrade` compares each entry with the profile it was made from (a CLI by its binary
and parser, an HTTP adapter by its `baseUrl` and wire) and says, per field:

- `+` the profile has it and the entry does not: added;
- `~` `provenance` and `note`: the profile's current text;
- `=` the entry has another value: yours, kept. `--take <field,…>` replaces it with the
  profile's (`← field … was: …`). A file of `workspaceFiles` the entry lacks is added, one it
  has is kept the same way.

Nothing is written without `--apply`, and with no adapter named it looks at every entry that
has a profile. Like a re-add it never loosens a guard (`explicitOnly`, `unsafeTools`,
`disabled`), and a CLI marked `unsafeTools` gets no tool engine. Every entry is checked as `set`
checks one before anything is written; one that fails stops them all. Read the dry run before
`--apply`: an added `toolMode: "auto"` means that adapter starts answering requests that offer
tools.

## Built-in profiles

| Profile | Kind | Status |
|---|---|---|
| `cmd` | cli | verified live against Command Code 1.66.0 — **`unsafeTools`**: a `-p` run approves its own tool calls, so it ships disabled, see [above](#agents-that-could-act-on-this-machine) |
| `opencode` | cli | verified live against opencode 1.18.27; tool-less agent checked against a stub endpoint (no `--auto`); its free `opencode/*` models refuse the tool-less run (403); answers tool requests (`toolMode: "auto"`: the MCP bridge, EMULATE where it cannot — both live round trips on opencode 1.19.3) |
| `qoder` | cli | verified with `-p`; its `-o json/stream-json` modes fail inside a nested agent session; tool-less flags parsed by 1.1.59; answers tool requests (`toolMode: "auto"`: the MCP bridge with `-o stream-json`, EMULATE where it cannot — both live round trips on 1.1.59) |
| `claude` | cli | tool-less flags and stream-json shape checked against Claude Code 2.1.261; takes images and PDFs (`media`: stream-json on stdin; a scanned page transcribed live on 2.1.303 through both faces, a PDF `document` block checked against a stub); explicit-only as shipped; answers tool requests (`toolMode: "auto"`: the MCP bridge, EMULATE where it cannot — the bridge's round trips live on 2.1.303); its models and their effort levels from Claude Code's `initialize` listing |
| `agy` | cli | verified live against Antigravity CLI 1.3.3 — your Google login, no key; runs as a tool-less text agent (~600-token prompt instead of ~20k), see [docs/adapters.md](docs/adapters.md#agy-as-a-plain-text-model); answers tool requests too (`toolMode: "auto"`: the MCP bridge, EMULATE where the bridge cannot — see [docs/adapters.md](docs/adapters.md#agy-and-tool-requests-the-mcp-bridge)) |
| `kiro` | cli | Kiro CLI 2.27.1 — tool-less agent, `stream-json`, model list as JSON; the first live run was refused for quota before any text, see [docs/adapters.md](docs/adapters.md#kiro-as-a-plain-text-model); tool requests pass it by (`toolMode: "off"`): its EMULATE argv is checked against a stub only |
| `codex` | cli | argv run against a stub Responses endpoint with codex 0.163.0 (read-only, no shell, no web search); gpt-6-* keep sub-agent tools; answers tool requests (`toolMode: "auto"`: the MCP bridge with `exec --json`, EMULATE where it cannot — both live round trips on `gpt-5.6-luna`) |
| `warp` | cli | Warp's `oz` agent CLI, ndjson verified live — **`unsafeTools`**: ships disabled, never an alias leg, see [above](#agents-that-could-act-on-this-machine) |
| `gemini` | cli | documented argv shape, not run against a live install — **`unsafeTools`** until a tool-less argv is checked: ships disabled |
| `openai`, `anthropic`, `openrouter`, `groq`, `deepseek`, `together` | http | standard endpoints; `openai` takes images, PDFs and audio, `anthropic` images and PDFs (`media`, from their API references) |
| `google` | http | verified live against Gemini's OpenAI-compatible endpoint: tools, streaming, thought signatures — see [above](#gemini-with-tools-the-google-profile); takes images (read live on `gemini-3.5-flash`) and audio; refuses a PDF `file` part and `video_url` |
| `cloudflare` | http | Workers AI's OpenAI-compatible endpoint; the account id sits in the URL (`--account-id`), key `CLOUDFLARE_API_TOKEN`; open it with `keysmith source enable cloudflare` |
| `tokenrouter`, `mistral` | http | OpenAI-wire endpoints (`https://api.tokenrouter.com/v1`, `https://api.mistral.ai/v1`; keys `TOKENROUTER_API_KEY`, `MISTRAL_API_KEY`), checked against a stub only; `tokenrouter` pairs with `discover` and `freeOnly`, see [Free models](#free-models-discover-and-freeonly) |
| `ollama`, `lmstudio`, `llamacpp`, `vllm` | http | local servers, no key |
| `copilot` | http | verified live against `api.githubcopilot.com` with an OAuth device token; takes images with `copilot-vision-request: true` (not checked live) |
| `traycer` | http | verified live against `https://server.traycer.ai` (`wire: "traycer"`): discovers 32 models across `anthropic`, `openai`, `xai`, `meta` and `openrouter` from `GET /api/traycer/models`, routes each to its native `/inference/…` endpoint with `x-traycer-account-context: PERSONAL`, answers tool requests via `EMULATE`, takes images and PDFs; explicit-only |
| `harnessrouter` | http | UHP (`2026-10-19`) relay to HarnessRouter CE (`http://127.0.0.1:8000/api/harness/v1`) or Cloud (`https://api.harnessrouter.ai/v1`); native `/v1/responses` tools with automatic `EMULATE` fallback |
| `traycer-cli`, `droid`, `devin`, `copilot-cli`, `cursor`, `amp`, `reasonix` | cli | Traycer & packaged CLI harness profiles (`traycer --json agent send --expect-reply`, Factory `droid exec`, `devin -p`, GitHub `copilot -p`, `cursor-agent -p`, Sourcegraph `amp -x`, `reasonix -p`); parsed via `harness-json`; `unsafeTools` (ship disabled) |

`keysmith source enable <profile> --models-url <url>` lists models from that address instead of
`<baseUrl>/models`; the key is sent only to an https address with the baseUrl's own origin (scheme,
host, port), to nothing else.

`keysmith adapters` lists them; `keysmith add <profile>` copies one into your config
where every field stays yours. Adding an agent nobody has heard of is a config edit:

```bash
keysmith add custom --as myagent --bin myagent --args '["-p","{prompt}"]' --parser raw
```

The argv template supports `{model}`, `{prompt}`, `{system}`, `{session}`,
`{maxTokens}` and `{noSession}`; a nested array is a group that disappears when its
placeholder is empty (so `-m` can never swallow your prompt). Full field reference and
the parser contract: [docs/adapters.md](docs/adapters.md).

## Client recipes

Warp, Claude Code, opencode, Codex, Qoder, `openai` Python — copy-paste config in
[docs/clients.md](docs/clients.md).

## Management panel

The local management panel lives at `http://127.0.0.1:<port>/ui`. Print or open its URL from the CLI:

```bash
keysmith ui          # print http://127.0.0.1:<port>/ui (exit 3 if gateway is stopped)
keysmith ui --open   # print the URL and open it in the default browser
keysmith ui --json   # {"url":"http://127.0.0.1:<port>/ui","running":true}
```

When the gateway is not running, `keysmith ui` exits with code `3` and suggests `keysmith start` (with `--json`, it prints `{"url":"http://127.0.0.1:<port>/ui","running":false}`).

- **Loopback only (never over a tunnel):** `/ui` is served on direct loopback (`127.0.0.1` / `::1`) only and is never exposed through a Cloudflare tunnel (tunnel or proxied requests are refused).
- **Admin key (`--admin`):** Mint a panel admin key with `--admin`:

  ```bash
  keysmith key add panel --admin --reveal                           # print once to an interactive terminal
  keysmith key add panel --admin --out ~/.config/keysmith/panel.key # write to a 0600 file
  ```

  Combine with `--hash` to store only the SHA-256 hash in `config.json`. Signing in through the panel form sets an `HttpOnly; SameSite=Strict` session cookie (keys are never passed in the URL).
- **Factory console (`archon-fabrika-konsolu`):** `archon-fabrika-konsolu` only links out to the panel URL (for example, discovered via `keysmith ui --json`) and never embeds it in an `<iframe>`, because the panel's session cookie is `SameSite=Strict`.

## MCP server

keysmith ships a local **stdio JSON-RPC 2.0** MCP server for inspecting and managing
configured sources on **this Mac only** (no HTTP listener unless you turn on
[MCP over HTTP](#mcp-over-http-remote-clients) below):

```bash
keysmith mcp --register            # register "keysmith" in installed local MCP clients (--dry-run previews)
keysmith mcp --setup               # print the manual mcpServers JSON snippet (writes nothing)
keysmith mcp                       # run the stdio MCP server (invoked by MCP clients)
```

`--register` writes to `claude-code`, `claude-desktop`, `cursor`, `gemini-cli`,
`opencode`, and `codex-cli`: it creates a client's config file when only that client's
folder exists, writes a mode-`0600` dated backup before modifying each existing file,
resolves the Node binary via `stablePath`, updates atomically, and is idempotent.
`--setup` writes nothing and only prints the manual JSON snippet (`command` and `args`)
for adding the server by hand.

- **Conventions:** tools are named `keysmith_<verb>`, return `structuredContent`, and
  carry `readOnlyHint`/`destructiveHint` annotations. Every writing tool (and
  `keysmith_reload`) refuses unless `confirm: true` is passed; config writes take a
  dated mode-`0600` backup first and write through a mode-`0600` temp file and `rename`.
- **Read tools:** `keysmith_status` (launchd state, PID, port, `/healthz`, enabled
  source count), `keysmith_sources` (non-secret metadata, key reference kind, Keychain
  `yes`/`no`), `keysmith_source_models` (models, `enforced`, `approved`,
  `status: "not_enforced"` and unenforced note on CLI sources, discovered free diff),
  `keysmith_test` (single-source check, latency + status, no body), `keysmith_usage`
  (per-source requests/tokens/spend and `limits.spend` headroom), `keysmith_approved`
  (approved HTTP `source -> models`, `unenforcedCliSources` / `note` marking CLI
  sources as unenforced, and pending free-flag changes).
- **Write & reload tools (all require `confirm: true`):** `keysmith_source_add` (validates
  profile name and takes a built-in profile plus Keychain service/account names, never a
  key value), `keysmith_source_enable`, `keysmith_source_disable`,
  `keysmith_source_set_models` (HTTP sources only; refuses CLI sources even with
  `confirm: true`), `keysmith_model_approve`, `keysmith_model_revoke` (HTTP sources only;
  refuses CLI sources even with `confirm: true`), and `keysmith_reload` (validates
  config via `loadConfig({ mint: false })`, refuses when requests are in flight unless
  `force: true`, restarts `dev.keysmith.gateway` via `launchd`, waits for `/healthz`;
  supports `KEYSMITH_MCP_LAUNCHCTL`, `KEYSMITH_MCP_GATEWAY_URL`, and `KEYSMITH_MCP_PLIST`
  startup test hooks).
- **Never returned:** key values, secret reference interiors (Keychain service/account or
  file/json/dotenv paths included), `auth.keys[].key`, Cloudflare account id,
  `workspaceFiles` content, or request/response bodies — all responses and errors pass
  through `redact.js` and `src/mcp.js` scrubbing.
- **Non-goals:** no web UI, no remote access by default, no key generation, no provider signup, no
  new admin HTTP API, and no `aliases`, `virtualModels`, `tunnel`, or `auth.keys`
  management.

Full tool schemas, registration targets, and redaction details: [docs/mcp.md](docs/mcp.md).

### MCP over HTTP (remote clients)

`keysmith serve` can also serve the same tools over MCP **Streamable HTTP** at `POST /mcp`
(stateless, JSON responses; `GET` and `DELETE` answer 405). It is **off by default**: with
the switch off `/mcp` is a 404.

Turn it on with either of these (the environment variable wins when set, `0` forces off):

```bash
KEYSMITH_MCP_HTTP=1 keysmith serve           # e.g. as a container environment variable
# or in config.json:  { "mcp": { "http": true } }
```

Auth is the same client keys as the API (`Authorization: Bearer <key>` or `x-api-key`), with
`auth.keys` configured. `?api_key=` is never accepted on `/mcp`.

| Key | Result |
| --- | --- |
| no key, wrong key, disabled or expired key | 401 |
| valid key whose scope does not name `mcp` (a bare key never reaches it) | 403 |
| key with `--allow mcp` | read tools only (`tools/list` shows just those); `keysmith_test` is excluded because it calls the provider and spends quota |
| key with `--allow mcp --admin` | all read tools plus write and reload tools (still need `confirm: true`) |

```bash
keysmith key add remote-reader --allow mcp
keysmith key add remote-admin  --allow mcp --admin
```

`keysmith_reload` and `keysmith_status` use launchd, so on Linux (a container) they return an error.

`mcp` is a reserved scope name; do not name an adapter `mcp`. A key that should also call
models lists them as usual: `--allow mcp,<adapter>`. Responses go through the same
redaction as stdio, so key values and secret references are never returned. Optionally set
`mcp.allowedOrigins` (a list) to refuse browser requests from other origins. Serve it only
behind HTTPS (a tunnel or reverse proxy); keys travel in a header.

Example client entry (Claude Code style `mcpServers`; the URL is a placeholder):

```json
{
  "mcpServers": {
    "keysmith": {
      "type": "http",
      "url": "https://keysmith.example.invalid/mcp",
      "headers": { "Authorization": "Bearer <your client key>" }
    }
  }
}
```

## Development

```bash
npm test          # the suite: parsers, routing, key scopes, tool routing and EMULATE, HTTP suites against stub CLIs and stub upstreams, and no key reaching a log
node src/cli.js doctor --probe-models   # the truth about which models answer (spends quota)
```

Every push runs `npm ci` then `npm test` on Ubuntu and macOS with Node 22 and 24 (`.github/workflows/ci.yml`).

The integration suite spawns a stub script that prints Command-Code-shaped NDJSON, so
spawning, parsing, SSE framing, session mapping and failover are covered without
touching a provider or spending a token.

Config: `~/.config/keysmith/config.json` (`$KEYSMITH_CONFIG`).
State: `~/.local/share/keysmith/` (`$KEYSMITH_DATA`, `0700`) — pid, logs, `usage.jsonl`, all `0600`;
see [what is logged](#the-gateway-key-and-what-is-logged).

A second keysmith (test, showcase, CI) must set `KEYSMITH_DATA` (alongside `KEYSMITH_CONFIG`) so its CLI adapters get their own workspaces under `$KEYSMITH_DATA/workspaces/` instead of sharing `~/.local/share/keysmith/workspaces/`.

## License

MIT — see [LICENSE](LICENSE).
