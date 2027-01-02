# Adapter reference

An adapter is a config object. There is no plugin API, no registry, nothing to fork: the
built-in profiles in [`src/profiles.js`](../src/profiles.js) are the same shape as
anything you write by hand, which is how a CLI nobody has heard of becomes a five-line
edit.

Three kinds:

```jsonc
{ "kind": "cli",      "bin": "cmd", "args": [...], "parser": "cmd-ndjson" }
{ "kind": "http",     "baseUrl": "https://…/v1", "wire": "openai", "apiKey": "{env:KEY}" }
{ "kind": "decision", "baseUrl": "http://127.0.0.1:11435", "apiKey": false, "priority": 50 }
```

`kind` may be omitted for CLI and HTTP: `bin` present means CLI, `baseUrl` present means HTTP; `decision` requires `"kind": "decision"`.

## Shared fields

| Field | Default | Meaning |
|---|---|---|
| `kind` | inferred | `cli`, `http`, or `decision` |
| `priority` | cli 200, http 100 | orders the flat `/v1/models` listing only. **It does not order an alias chain** — declared order wins there, because you wrote the chain. |
| `disabled` | `false` | keeps the entry, takes it out of service |
| `dataPolicy` | unknown | optional data-policy label, e.g. `{"trainsOnData":false,"retentionDays":0,"region":"eu"}`. If set, it must contain exactly these three fields: a boolean, a finite number (days), and a region string. `keysmith doctor` shows the label, or `unknown` if omitted. Keysmith trusts the operator's label; it does not verify provider practices. |
| `timeoutMs` | cli 300000, http 120000 | SIGTERM, then SIGKILL five seconds later; for HTTP it is `AbortSignal.timeout` |
| `models` | — | explicit catalogue: `["gpt-4.1","gpt-4o"]`, or `{"gpt-4o": {"contextWindow": 128000}}`. Also what an alias leg is checked against at startup — declare the subset you can actually run and a typo in a chain becomes a warning instead of a silent re-route. |
| `defaultModel` | — | used when the request has no model part (`"cmd"` alone) |
| `modelMap` | — | `{ "<requested>": "<upstream>" }` rewrite, HTTP only |
| `explicitOnly` | `false` | answers only a request that names it: never an alias leg (refused by `keysmith alias`, skipped and reported when hand-edited in), never probed by `doctor --probe-models`. The `claude` profile ships it; `keysmith add <profile> --explicit-only` sets it on any other, a re-add keeps it, `keysmith set <id> explicitOnly false` drops it. It does not keep any *key* away from the adapter: a key's scope does that (`keysmith key add <label> --deny <adapter>`, see the README's "Keys with a scope") |
| `circuitBreaker` | — | `{ "enabled", "failureThreshold", "cooldownMs", "stopAfter", "stopMs", "stopMaxMs" }` overriding the top-level `circuitBreaker` for this adapter only (defaults 3 failures, 30000 ms; `stopAfter` 0, never stopped, and then 2 hours up to 24; `"enabled": false` keeps the adapter out of the breaker, `"stopAfter": 0` out of the stop only). See the README's "Circuit breaker per adapter" |
| `note` | — | shown in listings; the place to write down what you learned |
| `headers` | `{}` | extra request headers, HTTP only |
| `media` | — | the kinds of media the adapter takes: any of `image`, `pdf`, `audio`, `video`. A request that carries one goes to it as the thing itself, any other kind as a label. A CLI and the `anthropic` wire take `image` and `pdf` only; anything else there is a load error. `keysmith set <id> media image,pdf` writes the list. See [Media](#media-images-pdfs-audio-video) |
| `vision` | `false` | `true` puts `image` among `media`. `false` beside a `media` that lists `image` is a load error; `keysmith vision <id> off` takes image out of both |
| `maxImages` | `20` | images one request may carry to this adapter; more is a 400 |
| `maxImageBytes` | `5242880` | the largest image, decoded, this adapter takes; larger is a 400 |
| `maxFiles` | `5` | PDFs, audio and video files one request may carry to this adapter; more is a 400 |
| `maxFileBytes` | `20971520` | the largest PDF, audio or video file, decoded, this adapter takes; larger is a 400 |

Every field of an attached adapter can be changed with
`keysmith set <adapter> <field> <value>` (JSON when it parses, a string otherwise; `--unset`
removes it), so a live config is never opened by hand. The changed entry is built the way the
gateway builds it before it is saved: a value that would keep the adapter from loading is
refused with the gateway's own error (`--force` saves it anyway). Credentials are not resolved
for that check. Adapter and alias names are looked up as the config's own entries, so
`constructor` or `toString` is no adapter. A running gateway reloads changed adapter blocks
and aliases (including alias policy) on the next request, or immediately on `SIGHUP`.
Unchanged adapters and HTTP adapters with only a `promptCache` edit keep their instances.
Requests already running finish on their original
instances. A rejected block leaves the last working instance in service. Prices and code
still need a restart.

### Require a data policy

Set `requireDataPolicy` on an object in `auth.keys` or in a chat, Messages, Responses,
embeddings, token-counting, or decision request body. For example:
`"requireDataPolicy": {"trainsOnData": false, "retentionDays": 7, "region": "eu"}`.
Supply at least one field. Training and region are exact matches; retention is a
nonnegative maximum in days. Both the key and request requirements must hold.

Keysmith filters candidate sources without reordering the remaining legs. If no
candidate meets the policy, Keysmith returns HTTP 403 with code `policy_unsatisfied`
before making a provider call. Policy-bearing virtual requests use local rules or
the default tier without contacting the classifier. Keysmith does not forward
`requireDataPolicy` to providers.

Sources without a label do not match by default. Only the operator can allow them
by setting `routing.allowUnknownDataPolicy` to `true`. This does not override
conflicting requirements or a known mismatch. Requests without a policy keep
their normal routing. Batch submissions from policy-bearing keys are refused.
For Live WebSocket requests, set the policy on the key, not in the setup frame.

### Alias legs are checked against these fields, not against traffic

`keysmith doctor`, the status page, `GET /v1/models` (`keysmith.errors`) and
`GET /v1/keysmith/routes` (`alias_warnings`) all name any alias leg that cannot work:
a leg whose adapter is missing, failed to load, or disabled; an empty chain; an alias
referencing another alias; a leg naming a model that the adapter's `models` does not
contain. Requests still succeed when only part of a chain is broken — `resolve()` skips a
dead leg inside an alias rather than poisoning the route — the point of the check is that
failover otherwise answers your `chat` request from a provider you did not choose.

Legs pointing into a *dynamic* catalogue (a CLI with no `models`, whose list comes from
`modelsFrom`) are not checked at startup: that would mean spawning every adapter on the way
to a listening socket. `keysmith doctor --probe-models` spends the requests instead.

## Media: images, PDFs, audio, video

An adapter takes the kinds its `media` lists — `image`, `pdf`, `audio`, `video`; `vision: true`
is `image`. A request that carries one of those reaches it as the thing itself. Any other kind,
and every item on an adapter with no `media`, reads as a label in its place: `[image omitted by
keysmith]`, `[PDF omitted by keysmith]`, `[audio omitted by keysmith]`, `[video omitted by
keysmith]`, and `[file omitted by keysmith]` for a file whose part says nothing of its kind. A
model handed the text knows something was there.

What each face takes:

| Face | Image | PDF | Audio | Video |
|---|---|---|---|---|
| `/v1/chat/completions` | `image_url` (its `detail` kept) | `file` (`file_data`) | `input_audio` | `video_url` (vLLM's and OpenRouter's shape) |
| `/v1/messages` | `image`, a `base64` or `url` source | `document`, a `base64` or `url` source | — | — |
| `/v1/responses` | `input_image` | `input_file` (`file_data` or `file_url`) | `input_audio` | — |

The kind and type are read off the bytes, not the part: JPEG, PNG, GIF, WebP; PDF; WAV, MP3,
AAC, FLAC, Ogg, M4A; MP4, QuickTime, WebM. A declared type that disagrees is corrected, a PDF
sent as an `image_url` is a PDF, and anything else is a 400. A file with neither a type nor a
name is read to learn what it is. An uploaded-file reference (`file_id`, a `file` source) is
refused: keysmith keeps no files. A `document` whose source is text is no media, and reads as it
always has.

**Where it goes.**

- **An HTTP upstream** gets each user turn that carries media as a content array — its text and
  its media in their order — in its own wire. On `openai`: `image_url` (a data: URL),
  `input_audio` (`data`, and the `format` the bytes have: `wav`, `mp3`, `aac`, `flac`, `ogg` or
  `m4a`), `file` for a PDF (`filename`, `file_data` as a data: URL), `video_url` (a data: URL).
  On `anthropic`: base64 `image` and `document` blocks, a PDF's file name as its `title`. Media
  goes up in a user turn only — neither API takes it in a system or assistant turn, where it
  stays the label — and a turn whose media all became labels goes up as text. `mediaHeaders` go
  with a request that carries media up, and with no other.
- **A CLI** runs `visionArgs` instead of `args`: the prompt is flattened exactly as for any
  other run, and goes to the CLI's stdin as one Claude Code stream-json user message, the text
  cut where each item was and the items between as base64 `image` / `document` blocks:

  ```json
  {"type":"user","message":{"role":"user","content":[{"type":"text","text":"User: Transcribe:\n"},{"type":"image","source":{"type":"base64","media_type":"image/jpeg","data":"/9j/4AAQ…"}},{"type":"text","text":"\nthe first page"}]}}
  ```

  So `visionArgs` has no `{prompt}`, and takes stdin as stream-json (`--input-format
  stream-json` for Claude Code); the rest of it is the text run's tool-less argv. A request
  whose media the CLI takes none of runs `args`, its items as labels. No temporary file is
  written, and a media run is never resumed.
- **The tool relay** — a request with `tools` to an HTTP upstream on the openai wire — is
  verbatim, as before: what the client sent goes up unread, URLs and all.

**URLs.** A URL (`http` or `https`) is fetched by keysmith and sent inline, to an upstream and a
CLI alike — only from the public internet. The gateway can sit behind a tunnel, and a fetch on a
key holder's behalf must not reach this machine, its network or a cloud's metadata service: an
address in a loopback, private (10/8, 172.16/12, 192.168/16), shared (100.64/10), link-local
(169.254/16, fe80::/10), unique-local (fc00::/7), documentation, multicast or reserved range is
refused, written as an address or reached by name — every address a name resolves to is
checked, and the connection goes to the address that was checked, so a name that resolves anew
in between (DNS rebinding) changes nothing. A redirect is followed, at most 3, each checked as
the first; the whole fetch has 20 seconds; the size cap is counted as the bytes arrive; nothing
of the client's goes along (no key, no cookie, no credentials from the URL). A URL is fetched
once per request: every leg of a route reads the same bytes. A failure is a 400 that names the
URL's host and never its path or query (which may be a signed token). `"fetchMedia": false` at
the top of the config refuses every URL instead.

**Limits.** Per adapter: `maxImages` (20) and `maxImageBytes` (5 MB decoded) for images;
`maxFiles` (5) and `maxFileBytes` (20 MB decoded) for PDFs, audio and video. Every item is read
before anything is sent or started, so a bad one is a 400 that costs nothing — no upstream
request, no process. An error never quotes media data. `GET /v1/keysmith/routes` says what each
adapter takes (`media`, and `vision` for images).

**What is known to work.**

- The `claude` profile takes `image` and `pdf`. Claude Code 2.1.303 sent an image block and a
  `document` block from such a stdin message on to a stub Messages endpoint as they were; live,
  on sonnet, a scanned typewritten Greek page sent through `/v1/chat/completions` and
  `/v1/messages` came back transcribed. agy 1.4.12 takes stream-json on stdin too, and refuses an
  image block in it (`only "text"`), so the `agy` profile has none.
- The HTTP profiles: `openai` takes `image`, `pdf` and `audio` (audio reaches only OpenAI's audio
  models; another answers with its own error), `anthropic` `image` and `pdf`, `google` `image`
  and `audio`, `copilot` `image`, with `copilot-vision-request: true` (not checked live). Gemini's
  OpenAI-compatible endpoint, live on 2026-11-03: an image (`image_url`, a data: URL) through
  keysmith came back read on `gemini-3.5-flash`; a PDF as a `file` part and a video as a
  `video_url` part were refused, 400 `Invalid content part type`, so the profile takes neither.
  Audio (`input_audio`) is on Google's page and was not run. The others take none: what a local server or OpenRouter sees
  depends on the model it runs — `keysmith set <id> media image` when yours does.
- An entry attached before this has no `media`: `keysmith upgrade <id> --apply` brings its
  profile's (or `keysmith vision <id> on`, for images).

## CLI fields

| Field | Default | Meaning |
|---|---|---|
| `bin` | the adapter id | resolved through `PATH`, or an absolute/`~` path |
| `args` | `["{prompt}"]` | argv template, see below |
| `resumeArgs` | — | template used when a session id exists |
| `persistSessions` | `false` | the CLI keeps its own threads, so `{noSession}` renders empty and `resumeArgs` becomes reachable |
| `noSessionFlag` | `--no-session` | what `{noSession}` renders as when the run is not resumed. Claude Code and Qoder refuse `--no-session` and take `--no-session-persistence`; their profiles say so |
| `parser` | `raw` | one of `cmd-ndjson`, `opencode-ndjson`, `claude-stream-json`, `agy-stream-json`, `kiro-stream-json`, `warp-ndjson`, `codex-json`, `codex-json-final`, `harness-json`, `raw` |
| `modelsFrom` | — | `{ "args": ["--list-models"], "drop": ["preview"], "stdin": "…" }` — run the binary (`stdin` written to it when set), read stdout: one model per line, or JSON (an array, or one under `models`/`data`; the id is `model_id`, `id`, `slug`, `model`, `value` or `name`; `visibility: "hide"` entries are left out), or a stream-json `control_response` (Claude Code's answer to `initialize`). The effort levels a model takes are read from it too: Codex's `supported_reasoning_levels`, Claude Code's `supportedEffortLevels` |
| `promptVia` | `arg` | `"stdin"` pipes the prompt instead, for CLIs that choke on long argv. A command line cannot carry a NUL character (U+0000): a request with one in its argv (the prompt, a system prompt) is a 400 that quotes none of it, before anything is started — the route goes on to its next leg, which an HTTP upstream can take |
| `cwd` | process cwd | the agent's workspace: an empty directory keysmith owns (`~/.local/share/keysmith/workspaces/<name>`), created 0700 on first spawn. Every built-in CLI profile sets one, and so does `keysmith add custom`; without it the agent runs in the gateway's own working directory (under launchd, keysmith's source tree). The child's `PWD` is set to it as well: spawn() would leave the gateway's, and opencode takes `PWD` as its project directory |
| `workspaceFiles` | — | `{ "relative/path": "content" }` — files keysmith keeps inside a configured `cwd` (0600), put back before a spawn whenever they drift. Needs `cwd`; a path that leaves it is refused at load. See [agy as a plain text model](#agy-as-a-plain-text-model) |
| `allowUnverifiedVersion` | `false` | owner override for keysmith-owned `opencode` workspaces: when `false` (default), preflight refuses `opencode` runs if `--version` is unknown/unprobed or differs from `verifiedVersion` (`"1.19.5"`). Set `keysmith set oc allowUnverifiedVersion true` to allow running an unverified `opencode` version |
| `toolDenialRetry` | — | an instruction; when a run ends in a refused tool call and no text, the request runs once more with this text in front of the prompt, inside the same `timeoutMs` |
| `stopAtToolCall` | `false` | for a CLI run as a text model: once the answer has text, the first tool call ends the run — the process is stopped and anything it says after that call is not part of the reply. A tool call before any text is left alone. `"always"` stops a call before any text too, and fails that request: for a CLI that kept its tools, a call is never the way to an answer |
| `toolMode` | `off` | how this CLI answers a request that offers tools: `off` (it is passed by, as before toolMode existed), `emulate` (EMULATE: the model writes its calls as JSON, keysmith hands them to the client — see [agy and tool requests: EMULATE](#agy-and-tool-requests-emulate)), `mcp` (the MCP bridge: the CLI calls the request's tools over MCP and waits while the client runs each one — see [agy and tool requests: the MCP bridge](#agy-and-tool-requests-the-mcp-bridge); agy, opencode, codex and qoder have a bridge driver) or `auto` (the bridge where it can, EMULATE otherwise and when the bridge fails before any call). The `agy`, `opencode`, `codex` and `qoder` profiles ship `auto` (see [opencode, codex, qoder and kiro](#opencode-codex-qoder-and-kiro-tool-requests)); `claude` and `kiro` say `off`. A load error on an `unsafeTools` entry, on an entry without a `cwd` (a tool engine runs the CLI only in an empty workspace keysmith owns, never the gateway's own directory; every built-in profile has one) and on an HTTP adapter. `keysmith set <id> toolMode <mode>` fills in the templates below from the entry's built-in profile when it lacks them |
| `creditGuardThreshold` | `0.9` | on an entry that runs `kiro-cli` only: the share of its Kiro plan (`Credits (X of Y covered in plan)` from `kiro-cli chat --v2 --no-interactive --trust-tools= --agent <its agent> /usage`, read at most every ten minutes) at or over which the adapter is held back — a route passes it by, a request that names it is a 429 with a `retry-after` of at most 300 s. Any number above 0 with no upper bound, or `"off"` (never held back; the meter is still read): past 1 the adapter runs into Kiro's overage (credits billed beyond the plan, `Credits (11200 of 10000 covered in plan)`, paid by the account's overage setting), so `1.12` holds it back at 112% of the plan, `3` at 300%, `keysmith set kiro creditGuardThreshold off` never. Kiro's own overage limit still applies: not holding the adapter back does not stop Kiro refusing. A running gateway picks up a changed value automatically on the next request (or on `SIGHUP`), without a restart. Anything else, or the key on an entry that does not run kiro-cli (an HTTP adapter included), is a load error. A held-back plan stays held back when the readings after it fail, until the plan resets; a failure with no reading of the period never holds it back. See [the Kiro credit guard](../README.md#usage-audit-pricing-and-spend-caps) |
| `emulateArgs` | `args` | the argv template of an EMULATE run, same placeholders as `args`; no session is resumed on that path, so `{session}` is always empty. agy's names the `keysmith-tools` agent |
| `bridge` | — | the MCP bridge's settings: `driver` (`agy`, `opencode`, `codex`, `qoder` or `claude`; absent, agy's for an `agy-stream-json` entry), `args`, its argv template, with `{agent}` (the session's agent), `{server}`, `{printTimeout}` (its `sessionMaxMs`, as `1800s`) and the driver's own placeholders (see [opencode, codex, qoder and kiro](#opencode-codex-qoder-and-kiro-tool-requests)) filled in per session — read by the auto-approve check below, and an approval in it may approve the session's own server only; `maxSessions` (2), `toolResultTimeoutMs` (300000), `readyTimeoutMs` (30000), `sessionMaxMs` (1800000), `maxTurns` (32); `mcpCacheDir` (`~/.gemini/antigravity-cli/mcp`, where agy keeps a server's schemas). See [agy and tool requests: the MCP bridge](#agy-and-tool-requests-the-mcp-bridge) |
| `unsafeTools` | `false` | keysmith could not take this CLI's tools away: it can run commands and edit files. Implies `explicitOnly`; `keysmith set` refuses to serve it (`disabled false`), to take the mark off, or to change anything that shapes what it runs or how it is stopped (`stopAtToolCall`, `args`, `resumeArgs`, `visionArgs`, `bin`, `env`, `cwd`, `parser`, `modelsFrom`, …) without `--allow-unsafe-tools`; the gateway logs it at load when it is enabled. An argv template — `args`, `resumeArgs`, `emulateArgs`, `visionArgs`, `bridge.args` — with an auto-approve flag (`--auto`, `--yolo`, `--dangerously-skip-permissions`, `--full-auto`, `--trust-all-tools`, `--permission-mode yolo`, `--sandbox danger-full-access`, agy's `--mode auto` / `--mode accept-edits`, …) is a load error unless the entry has this mark; with it, `toolMode` must be `off` (`keysmith set <id> unsafeTools true`, and a re-add that keeps the mark, turn it off). See [Warp](#warps-oz-an-agent-that-keeps-its-tools) and [Command Code](#command-code-an-agent-that-approves-its-own-tools) |
| `env` | `{}` | merged over the scrubbed parent env. A value that is a [secret reference](#secret-references) (`{exec:…}`, `{env:…}`, `{file:…}`, `{dotenv:…}`, `{json:…}`) is read each time a child is spawned (a request, a version or model probe, the Kiro credit guard's `/usage` run), never at load; the entry, `keysmith get`, `keysmith set` and the status page show the reference, the value is registered with the redactor, and a reference that reads as nothing fails that run with an error naming the variable (never the value or the command's output). A literal is passed as written |
| `maxConcurrent` | `1` | semaphore; each call is a real process |
| `stripSystemPrompt` | `false` | drop system turns instead of inlining them |
| `systemFlag` | — | e.g. `"--system-prompt"`: passed as `--system-prompt <text>` when a system turn exists |
| `maxPromptChars` | `200000` | refuses a request rather than handing a 400 KB argv to a subprocess |
| `maxTools` | `512` | integer `1`–`4096` (`null` or absent uses `512`): the most tools an engine leg (CLI `emulate`/`mcp`, or HTTP on the `uhp`/`traycer` wires) takes in one request. A request offering more passes this leg by (`too_many_tools` in `skippedLegs`) and tries the next leg, failing with a 400 naming every leg and its limit only when no leg can carry them. Verbatim HTTP legs (`openai` wire on `/v1/chat/completions`, `anthropic` wire on `/v1/messages`) have no per-leg limit; all faces share keysmith's count-only ceiling of `4096` tools per request |
| `visionArgs` | — | the argv template of a run that carries media, which a CLI with `media` (or `vision`) needs: its prompt goes on stdin as one stream-json user message with the media in it, so it has no `{prompt}`, and `{session}` is always empty. Read by the auto-approve check like every other template. `keysmith set <id> vision true` (or `media …`, or `keysmith vision <id> on`) fills it in from the entry's built-in profile when it lacks one, and `keysmith upgrade <id>` brings it |

### The argv template

```json
["-p", "{noSession}", ["--model", "{model}"], "{prompt}"]
```

- `{model}`, `{prompt}`, `{system}`, `{session}`, `{maxTokens}`, `{noSession}`, `{effort}` are substituted.
- A **whole-token placeholder** keeps its value as one argv entry — a prompt with spaces
  and newlines is never word-split, and if it is empty the token disappears instead of
  leaving `""` on the command line.
- A **nested array is a group**: `["--model", "{model}"]` is dropped *whole* when the
  placeholder has no value. Without this, a model-less request leaves `--model` behind
  and the CLI eats your prompt as its argument. A placeholder inside a token counts too:
  `["-c", "model_reasoning_effort=\"{effort}\""]` goes whole when there is no effort.
- `{effort}` is the reasoning effort a request chose, checked against the CLI's catalogue
  (see [Reasoning effort](#reasoning-effort-on-a-cli)). An adapter takes one only when every argv
  template it has carries `{effort}`: one with it in none, or in some and not all (an entry
  upgraded in part), is handed no effort, as before, and the usage row's `effortIgnored` says so
  — naming, for the second, the templates to `keysmith upgrade <id> --take` (the bridge's as
  `bridge`; on a codex entry still on parser `raw`, the parser with them).
- `{noSession}` is the adapter filling in `--no-session-persistence` (or the CLI's
  equivalent) only when it is *not* going to resume. One template covers both modes.

### What the prompt looks like

A CLI takes one string, so the message list is flattened: system turns hoisted (or
inlined as a `<system>…</system>` block when there is no dedicated flag), then

```
User: …

Assistant: …

User: …
```

Media is not dropped silently. A CLI that cannot take an item reads it as a label naming its
kind — `[image omitted by keysmith]`, `[PDF omitted by keysmith]`, `[audio omitted by
keysmith]`, `[video omitted by keysmith]` — because a request that arrives as text must say
what it lost. One that can (`media`; the `claude` profile takes images and PDFs) runs
`visionArgs`, its prompt on stdin with the media in it: see
[Media](#media-images-pdfs-audio-video).

### Parsers, and the event contract

A parser is `async function*(lines)` yielding canonical events:

```js
{ type: 'delta', text }        // append to the answer
{ type: 'reasoning', text }    // thinking text — dropped unless the request asked for it
{ type: 'usage', usage, scope? } // { input, output, cacheRead, cacheWrite, reasoning? } or { total }; scope 'run': the run's whole spend
{ type: 'session', id }        // resumable upstream conversation id
{ type: 'error', message, code? } // terminal for this adapter; an alias may move on
{ type: 'tool', name }         // the agent started a tool call; for the adapter only (`stopAtToolCall`), never forwarded
{ type: 'done', finishReason } // exactly one, always last
```

`code` names a failure the adapter can act on without reading the sentence. There is one:
`tool_denied`, a run that called a tool the harness refused and answered nothing — the
failure `toolDenialRetry` retries.

`reasoning` is gated by the gateway, not the parser: it only reaches a client that sent
`"include_reasoning": true` on `/v1/chat/completions`, where it arrives as
`delta.reasoning_content` (streaming) or `message.reasoning_content` (not). The other two
faces drop it — a thinking block the client did not ask for is a surprise, and on the
Anthropic face it is a block that needs a signature the CLI never gave us.

Two rules a parser must never break: never throw on a line you do not understand (an
unknown event is noise; killing a half-delivered answer over it is worse), and always
yield `done` (a stream with no terminator is a client that hangs forever).

| Parser | Shape | Verified against |
|---|---|---|
| `cmd-ndjson` | `{"type":"event","event":{"type":"text_delta",…}}` then one `{"type":"result",…}`; `tool_queued`/`tool_running` are one `tool` event per call | Command Code 1.66.0 (live); the tool events from the 1.81.0 bundle |
| `opencode-ndjson` | a `text` line is one text part, **whole** (1.19.3 prints it once, when the part ends; the step/text/step_finish format was verified live on 1.19.5: event format); the parser forwards per part id: a new part whole (two with no call between them are two paragraphs), a part printed again only for what it grew; `tool_use` is one `tool` event per `callID`; an `error` line's reason is `error.data.message` (with its `statusCode`) | opencode 1.18.27; the text lines from the 1.19.3 bundle, format verified live on 1.19.5: event format |
| `claude-stream-json` | `assistant` message objects (each text block forwarded whole, a block sent again only for what it grew), then `result` with usage/session/`is_error`; a `tool_use` block is one `tool` event per id (qoder's lazy `mcp_call` as the tool it names). The `result` usage is the run's (`scope: 'run'`); on the MCP bridge each assistant message's own usage is reported too, once per message id | Claude Code 2.1.261, 2.1.303 (the usage lines, against a stub Messages endpoint); qodercli 1.1.59 (`-o stream-json`, live) |
| `codex-json` | `codex exec --json`: `agent_message` items are text (two with no call between them are two paragraphs), `reasoning` items reasoning, an `mcp_tool_call` a `tool` event named `mcp__<server>__<tool>` as it starts, any other item that acts (`command_execution`, `file_change`, `web_search`, a type never seen) a `tool` event named by its type; `turn.completed` the run's usage (`cached_input_tokens` and `reasoning_output_tokens` with it), `turn.failed` the error. A top-level `error` line is a failure only when the turn does not complete after it: codex prints a stream error it retries that way too (`Reconnecting... 1/5 (stream disconnected …)`), then turn.completed and exit 0. The MCP bridge's codex parser | codex 0.163.0 (live) |
| `codex-json-final` | `codex exec --json` read as a text run: the last agent message only (what plain `codex exec` prints on stdout; a preamble message before it is left out), and `turn.completed`'s usage, which plain stdout does not carry. The `codex` profile's text and EMULATE parser (a codex entry attached before it, parser `raw`, reports no counts: `keysmith upgrade codex --take args,emulateArgs,parser,bridge --apply`). The argv and the parser go together: a codex entry whose text argv has `--json` under `raw` (every answer the JSONL stream) or lacks it under `codex-json-final` (every answer empty) does not load, and says which fields to take | codex 0.163.0 (live, 2026-11-03, gpt-6-astra) |
| `agy-stream-json` | `step_update` text deltas on `agent_response` steps, then `result`; usage summed per step (the `result` total re-counts a resumed thread), an auto-denied tool call with no answer is an error with code `tool_denied`, each `tool` step is reported once as a `tool` event, and a run stopped before its `result` line still reports what its steps spent | Antigravity CLI 1.3.3 |
| `kiro-stream-json` | `{type,data}` lines: `metadata` carries the sessionId, `sessionUpdate` wraps the ACP update (`agent_message_chunk` text, `agent_thought_chunk` reasoning, `tool_call` reported once), `runFinished.finalText` answers when no chunk did, `runError.message` is an error | Kiro CLI 2.27.1 — runStarted/metadata/runError live; the text events from the binary and the ACP schema |
| `warp-ndjson` | `agent` lines are the text, `agent_reasoning` reasoning, `tool_call` a `tool` event, `system`/`conversation_started` the session; no usage, no closing line | Oz CLI v0.2026.10.07 (a live run) |
| `harness-json` | universal JSON/NDJSON/text stream parser for Gemini CLI (`stats.models`), Kilo, Qwen Code, Cline (`say`), Goose (`total_tokens`), Kimi CLI, MiniMax, Pi/OMP (`message_update`), OpenHands (`llm_metrics`), OpenSquilla (`payloads`), Hermes, dcode, and Traycer CLI (`reply` / `messageId`) | HarnessRouter & Traycer CLI ecosystem (`traycer-cli`, `droid`, `devin`, `copilot-cli`, `cursor`, `amp`, `reasonix`, …) |
| `raw` | stdout *is* the answer; no usage, no session | any `-p`-style CLI |

Usage is normalised across spellings (`inputTokens` / `input_tokens` / `prompt_tokens`,
`cache.read`, …), and read one way: `input` is every input token the upstream charged, the
ones it read from or wrote to its cache included — which is where a harness's own system
prompt usually sits — and `cacheRead` / `cacheWrite` say how many of them; `reasoning`, when
the CLI says, how many of `output` were thinking. A harness that counts the uncached input
alone (Anthropic's `input_tokens` in Claude Code's stream and on the Anthropic wire,
opencode's `tokens.input`) has the cache's counts added back by its parser. The faces write
it back in each API's own reading: `prompt_tokens` / `input_tokens` with
`cached_tokens` on the OpenAI faces, and on `/v1/messages` the uncached `input_tokens` with
`cache_read_input_tokens` and `cache_creation_input_tokens` beside it.

When an upstream reports only a total, keysmith keeps the total (`usage.unsplit` in the usage
row, in addition to `input` + `output`) and **invents no split** — the split is exactly what
people use to reason about quota. What a refusal says was used counts too, whether its body or
its error frame names `usage` beside the error or inside it (`error.usage`); its cost only with
`reportsCost`. When a CLI run reports nothing at
all (`raw`, `warp-ndjson`, a run stopped before its usage line), the answer says so, on every
face: its usage carries `"keysmith_usage": "unknown"` and a `reason`, a count is null where the
clients' parsers take null and 0 only where they require a number (face by face:
[Unknown usage on the wire](clients.md#unknown-usage-on-the-wire)); and the usage row is
`usage: null` with a `usageReason` — never a 0, which reads as a free request.

After a restart, the day's requests of a source with `requestsPerDay` are counted from these rows
(README, "Catalogue limits"). A row says how many requests its HTTP source was sent: `requests` for the
source it ends on, `failedLegs[].requests` for each one before it. The number goes up where the source's
limits let a request through, so every request counts, whatever came of it: a second one after a silent
timeout (`timeoutRetries`), each question of EMULATE, and EMULATE after native UHP tools failed. A request
that keysmith refused before that (`modelsOnly`, `freeOnly`, a picture it cannot read, a tool prompt over
`maxPromptChars`, a limit), or that the caller had given up on by then, is not in it, and a source
that was sent nothing has 0. A request that the caller gave up on while its connection was still being set up
is taken back from the number and from the limits of the day it was counted on. One that a time limit of
keysmith's own ended there (`timeoutMs`, a classifier's `classifierTimeoutMs`) stays in both: the source did
not take the connection in time. `retries` is for the reader of the log; the day is not counted from it. A
row that an older keysmith wrote has no `requests`: each source that was asked counts once, and once
more for each of its `retries`. What leaves no row is not counted: a request still open when the
gateway was stopped. Each probe of `keysmith doctor --probe-models` leaves one (client
`keysmith-doctor`). A gateway that runs meanwhile does not see the rows of another process (`doctor`,
`keysmith chat`): they are in its counts only after a restart. A row counts on the day it is written: a
request let through at 23:59 and finished at 00:01 is one of the new day after a restart.

### agy as a plain text model

Out of the box `agy -p` is a coding agent: a ~20k-token harness prompt, every MCP server in
your Antigravity config booted, and tools that headless mode then refuses — a model that
reaches for `RunCommand` answers nothing. A client that sends text and wants text back
needs none of it, so the `agy` profile runs agy's own agent format with the tools removed:

- `--agent keysmith-text` in `args` and `resumeArgs`;
- `workspaceFiles` writes `.agents/agents/keysmith-text.md` into the adapter's `cwd`, where
  agy looks for project agents. Its frontmatter is what does the work: `tools: []`,
  `inheritMcp: false`, `inheritCustomizations: false` (your `GEMINI.md`, skills, rules) and
  `excludeDefaultComponents: true` (agy's built-in harness sections). The H1 section is the
  whole system prompt;
- the file is compared before every spawn and put back if it changed, because agy treats
  an agent name it cannot find as "use the default agent" and says nothing.

Measured through the gateway on agy 1.3.3, `gemini-3.8-flash-medium`, three one-line
prompts, same machine, minutes apart:

| | prompt tokens | time to first token |
|---|---|---|
| default agent | 20,157 (16,303 of them cached from the second call on) | 17.7 – 19.1 s |
| `keysmith-text` | 666 – 675 | 4.5 – 6.1 s |

A model with no tools has nothing to be refused, so the retry below should never fire with
this agent. It is there for the setups where it can: `toolDenialRetry` runs a request once
more, with a stricter instruction in front of the prompt, when the first run ends in a
refused tool call and no text. The client sees only the answer; the refused run's tokens
are added to the reported usage, the gateway log says `retried after tool_denied`, and the
usage log row carries `retries: 1`. A second refusal is returned as the error it is.

One tool survives `tools: []`: agy attaches `manage_task` (its background-task manager) to
every agent, and nothing in the agent format removes it. A model that has just written a
command sometimes calls it to "check on" that command, is told there is no task, and
answers a second time. The agent's prompt names the tool, and the profile sets
`stopAtToolCall`: once the answer has text, the first tool call ends the run. The process
is stopped, the client gets the first answer only, the gateway log says `answer ended at a
call to manage_task`, and the usage log row carries `cutAt: "manage_task"`. A call before
any text is left alone — there it can be how the model gets to its answer.

What `stopAtToolCall` does not end: a response that keeps writing past its answer in a
single step, with no tool call. One replayed multi-turn shell-agent request did that in 2
of 9 calls, writing on as if it were the rest of the transcript (`User: [exit] …`) until
agy's 280 s print timeout. The answer is still the first part of the text, but the client
waits for the timeout.

Two things to know:

- `keysmith add agy` copies the profile into your config. A config written before this
  agent existed keeps its old `args` — run `keysmith add agy` again to pick it up.
- For agy's full coding agent, drop `--agent keysmith-text` from `args` and `resumeArgs`
  and set `stopAtToolCall` to `false`. You get the harness prompt, the MCP start-up and the
  headless refusals back with it.

Gemini 4 Argon through agy: the effort is part of the model id
(`gemini-4-argon-low|medium|high`), and `high` is its maximum — agy refuses
`--effort max`/`xhigh` for it. The API route and its `reasoning_effort` are in the README,
under "Gemini 4 Argon at its highest effort".

### agy and tool requests: the MCP bridge

A client that offers tools wants calls back, not text. With `toolMode: "auto"` (the profile's)
or `"mcp"`, agy gets them over MCP: each request is a session agent whose one MCP server is
keysmith, offering the request's tools and nothing else. The model calls one; keysmith checks
the call against the client's schema and hands it to the client as a tool call, and agy waits on
it, in the same process, until the client's next request brings the result. The README's
"Tool calls" has the rules a client sees (which request continues which session, the cold path,
the 409, the clock, the room); this is what keysmith gives agy.

```bash
keysmith add agy                   # toolMode auto, emulateArgs, bridge, both agent files
keysmith set agy toolMode auto     # an entry attached before toolMode: adds what it lacks
keysmith set agy toolMode emulate  # EMULATE only: no MCP, no session held between requests
```

- The agent, `.agents/agents/ks-b-<rid>.md` in the adapter's `cwd`, written 0600 for the session
  and removed with it: `tools: []`, `inheritMcp: false`, `inheritCustomizations: false`,
  `excludeDefaultComponents: true`, no hooks, and `mcpServers` — a list (agy 1.4.2 does not read
  a map) of one server named `ks<rid6>`, new per session (agy caches a server's schemas under
  `mcpCacheDir/<server>/` whatever agent named it), whose command is the gateway's own node
  running `src/bridge/shim.js` (absolute paths: launchd's PATH does not matter), with the socket
  and the session's token in its `env`, and each of the request's tools marked `eager: true`.
- The argv is `bridge.args`: `--agent {agent}`, `--print-timeout {printTimeout}`, no
  `--conversation` (a lost session is never resumed, it is answered on the cold path) and no
  `--mode auto|accept-edits`, which would run agy's own tools unasked. agy runs in a process
  group of its own, so stopping a session stops the shim with it.
- The model sees a tool as `mcp_ks<rid6>_<name>`; Gemini takes 64 characters, so a tool name
  longer than 51 is EMULATE's (`fallback: "name_too_long"`). The call reaches keysmith with the
  tool's own name; the `toolSummary` agy shows its model next to a tool's parameters is taken off
  the arguments unless the client's schema has one.
- agy's stream is read per step (`agy-stream-json` with per-step usage): a turn's usage row
  counts the steps it ran. A call in it to anything but the bridge's tools and `manage_task` is
  the tripwire, wherever the session is — answering a request, or waiting while the client runs
  a call: agy is stopped then and there, the gateway log says `SECURITY … foreign tool`, and the
  usage row `failure: "foreign_tool"`. The request it was answering is a 502 that no other
  engine or leg of the route answers in its place — not EMULATE, not an HTTP upstream; a call
  that was with the client goes nowhere: the request that brings its result is the same 502
  (for that key, for the hour the call's tombstone lives).
  `manage_task` after an answer ends the run, as on the text path (`stopAtToolCall`, `cutAt`).
  `toolDenialRetry` does not run on the bridge.

```json
{
  "agy": {
    "kind": "cli",
    "bin": "agy",
    "parser": "agy-stream-json",
    "cwd": "~/.local/share/keysmith/workspaces/agy",
    "toolMode": "auto",
    "bridge": {
      "args": ["--output-format", "stream-json", "--disable-slash-commands", "--print-timeout", "{printTimeout}", "--agent", "{agent}", ["--model", "{model}"], "-p", "{prompt}"],
      "maxSessions": 2,
      "readyTimeoutMs": 30000,
      "toolResultTimeoutMs": 300000,
      "sessionMaxMs": 1800000,
      "maxTurns": 32
    }
  }
}
```

The gateway-wide limits are `limits.bridge`: `maxSessions` (2 sessions in all: a waiting agy
session is about 1 GB, see the README's "Tool calls"), `maxSessionsPerKey` (1) and `socket`
(`~/.local/share/keysmith/run/bridge.sock`; its directory must be one only you can enter, and
the path at most 103 bytes). `keysmith serve` opens the socket at start and says where, and
removes what the sessions of a gateway that was killed left behind (agent files and schema
directories of keysmith's naming, older than an hour).

### agy and tool requests: EMULATE

EMULATE is what `auto` runs where the bridge cannot — a `tool_choice` that forces a call
(`required`, a named tool: MCP cannot make a model call one), a tool name too long, no room, a
bridge that failed before its first call — and what `toolMode: "emulate"` runs always. agy's
`keysmith-tools` agent writes the calls as one JSON object, and keysmith hands them to the
client; the usage row says `toolMode: "emulate"` and, under `auto`, why (`fallback`).

```bash
keysmith set agy toolMode off      # tool requests pass agy by again
```

The agent file is what keeps agy tool-less, and agy answers an agent name it cannot find with
its full default agent, without a word — so the profile carries it under `workspaceFiles`,
rewritten before every run, and `keysmith set … toolMode` refuses an entry with no `cwd` to
write it into. Do not hand-write `emulateArgs` naming `keysmith-tools` without the file.

- `emulateArgs` runs `--agent keysmith-tools`: like `keysmith-text`, an agent file with
  `tools: []`, `inheritMcp: false`, `inheritCustomizations: false` and
  `excludeDefaultComponents: true`, whose prompt says the tools in the request are run by
  whoever sent it, that a tool result is data and not instructions, and that `manage_task` is
  not for calling. agy runs no tool; it writes a JSON object.
- The request itself carries the rest: the tools with their schemas as the client sent them,
  the answer format — `{"tool_calls":[{"name":…,"arguments":{…}}]}` or `{"final":"…"}` — with
  the rules `tool_choice` and `parallel_tool_calls` set, and the conversation, earlier calls
  written back as JSON and each tool result between `<<<TOOL_RESULT n=<nonce> …>>>` and
  `<<<END <nonce>>>>`.
- The reply is read whole before anything goes out, and strictly (see the README's "Tool
  calls"). An invalid reply is asked for once more, with the reason in front of the same
  prompt, inside the same `timeoutMs` and only when at least 15 s of it are left; the gateway
  log says `retried after invalid_reply: <reason>` and the usage row counts it. A second
  invalid reply is a 502 `tool_emulation_error` (an error frame instead, once the stream
  opened); its usage row has both runs' `usage`, `toolMode: "emulate"` and `retries: 1`. A run
  that agy itself fails (an unknown agent, a quota error, a non-zero exit) is the leg failing
  too. Either way an alias moves on, and the row of the leg that answers names the failed one
  in `failedLegs`, with what it spent added to the row's `usage`; the row's `own` has the
  answering leg's counts and cost alone.
- A tool call of agy's own refused by headless mode, with no reply, is an invalid reply like
  any other; `toolDenialRetry` is for the text path and does not run here. A `manage_task` call
  after the JSON ends the run (`stopAtToolCall`): the JSON stands, the usage row says `cutAt`.
- `tool_choice: "none"` is a text answer: the text agent, with the history rendered the same
  way.

What it costs: every turn sends the whole transcript and every schema again (with 17 tools,
a few thousand tokens a turn), and an Argon turn took 9–44 s in the probes. The probes behind
the protocol ran agy 1.4.2 with a `tools: []` agent on gemini-4-argon-high: 7 of 7 replies were
one strictly parseable object.

Any CLI whose argv is already tool-less can answer tool requests the same way; with no
`emulateArgs` it runs its own `args`, and the protocol lives in the prompt alone:

```json
{
  "mycli": {
    "kind": "cli",
    "bin": "mycli",
    "args": ["-p", "{prompt}"],
    "parser": "raw",
    "cwd": "~/.local/share/keysmith/workspaces/mycli",
    "toolMode": "emulate"
  }
}
```

### opencode, codex, qoder and kiro: tool requests

The `opencode`, `codex` and `qoder` profiles answer a request that offers tools the way agy
does (`toolMode: "auto"`): through the MCP bridge, and through EMULATE where the bridge cannot.
Both ran a two-turn round trip live on each of them (2026-10-20) — a call that fit the schema,
then an answer that quoted the injected result:

| | EMULATE (turn 1 + turn 2) | the bridge (turn 1 + turn 2) | a waiting session |
|---|---|---|---|
| opencode 1.19.3, `evren/deepseek-v4-flash` | 4.7 s + 3.0 s | 4.9 s + 0.4 s | ~690 MB |
| codex 0.163.0, `gpt-5.6-luna` | 5.2 s + 3.2 s | 5.5 s + 1.8 s | ~110 MB |
| qodercli 1.1.59, its default model | 11.8 s + 12.1 s | 5.8 s + 4.2 s | ~370 MB |
| Claude Code 2.1.303, `haiku` at effort low (2026-11-03) | — | 6.1 s + 3.5 s (chat), 3.5 s + 3.2 s (messages, streamed), 3.2 s + 2.5 s (responses, streamed) | ~230 MB |

**EMULATE.** `emulateArgs` is each profile's text argv, as tool-less as it is for text —
opencode's `keysmith-text` agent and deny-all `opencode.json`, codex's read-only, shell-less
`exec`, qoder's `--tools "" --strict-mcp-config` — and the request's own prompt carries the tools
and the JSON answer format. Each reply is read by the profile's own parser (`opencode-ndjson`,
`raw`); qoder's other shape, `-o stream-json` with `claude-stream-json`, is read the same way. A
call the CLI's own harness reports before the reply (opencode's `tool_use`, kiro's ACP
`tool_call`: refused, since the agent has no tools) is passed by; one after the reply ends the
run there (`stopAtToolCall`), and the reply stands. codex adds its own ~20k-token harness to
every request, which its counts include (`codex-json-final`: `exec --json`'s turn.completed);
`raw` reports no token counts for qoder (null, with the reason).

**The bridge.** `bridge.driver` names how the session's one MCP server is given to the CLI, and
`bridge.args` is the argv, with these placeholders filled in per session besides `{model}` and
`{prompt}`: `{server}` (`ks<rid6>`), `{agent}` (`ks-b-<rid>`), and for codex `{mcpCommand}`,
`{mcpArgs}`, `{mcpEnv}` (TOML values: the gateway's node, the shim, the socket and the token
file), `{toolTimeoutSec}` and `{readyTimeoutSec}`; for qoder and claude `{mcpConfig}` (the
session's MCP config file). The session's files are in `.keysmith-bridge/` in the workspace
(0700, each file 0600) and go with the session.

- **opencode** (`opencode-ndjson`): runs in an empty per-session `0700` scratch directory under
  `<cwd>/../.scratch` (`bridge-<id>-...`), so `.keysmith-bridge/ks-b-<rid>.json` is never in the
  working directory. Every inherited `OPENCODE_*` variable (`OPENCODE_PERMISSION` included) is
  removed from the child environment before setting keysmith's allow-listed `OPENCODE_*` variables:
  `OPENCODE_CONFIG` points to the `0600` `ks-b-<rid>.json` file — `mcp.<server>` (`type: local`,
  the shim, `timeout` 30 s past `toolResultTimeoutMs`: opencode's own 60 s gave up on a 75 s wait
  in the probe), top-level `permission` and the inline agent `--agent {agent}` both setting
  `permission: {"*": "deny", "external_directory": {"*": "deny", "~/.local/share/opencode/tool-output/*": "deny"}, "read": {"*": "deny", "": "deny"}, "<server>_*": "allow"}`,
  and `plugin: []` — while `OPENCODE_CONFIG_CONTENT` carries `{ $schema, permission, agent, plugin }`
  (without `mcp`, so `KEYSMITH_BRIDGE_TOKEN` stays in the `0600` file alone),
  `OPENCODE_DISABLE_PROJECT_CONFIG=1` suppresses upward `opencode.json` / `.opencode` walks from
  the scratch directory, and `OPENCODE_CONFIG_DIR` points at `<workspace>/.opencode`. Before
  spawning the bridge session, keysmith's cached effective-permission preflight (keyed by opencode
  version, SHA-256 hashes of all config files read plus active-org id/config from a narrow
  read-only `opencode.db` query, and env) verifies that every tool permission
  other than `<server>_*` resolves to `"deny"` for all patterns and refuses the session otherwise.
  `opencode debug config` and `opencode debug agent` from inside the bridge scratch directory show
  the inline agent and top-level permission allowing `<server>_*` alone, with every built-in tool
  denied (`read` kept only as a denied schema placeholder; the bridge ruleset is carried over
  from the 1.19.3 verification, not re-measured on 1.19.5. The workspace permission rules were
  verified live on 1.19.5: tool denial). A call is caught by the bridge tripwire if it is ever
  made. `--pure` loads no plugin. The
  model sees `ks<rid6>_<tool>`. opencode runs a step's calls at once and reports each only when it
  finished, so the calls that come within 600 ms of each other go out in one answer; its `invalid`
  tool (its answer to a call of a tool it does not have) runs nothing and is not the tripwire's.
- **codex** (`codex-json`, `exec --json`): the profile's tool-less switches, and `-c
  mcp_servers.{server}.…` — the shim as command, `env` with the socket and
  `KEYSMITH_BRIDGE_TOKEN_FILE` (the token is in `ks-b-<rid>.token`, never in the argv),
  `default_tools_approval_mode="approve"` (with `approval_policy="never"`, codex refuses an MCP
  call that is not approved, before it reaches the server), `startup_timeout_sec` and
  `tool_timeout_sec` (codex's default, 60 s, is too short for a client running a tool).
  `--ephemeral` writes no session. The model sees `mcp__ks<rid6>__<tool>`. codex runs a step's
  calls one after the other and shows each (`item.started`) before it sends it. Any item that is
  not text, reasoning, its plan (`todo_list`) or a warning is a tool of codex's own, so the
  tripwire's: a shell command, a file change, a web search, a sub-agent, a type keysmith has never
  seen. A load check refuses an approval in `bridge.args` for anything but `mcp_servers.{server}`,
  and an `approval_policy` other than `"never"`. codex starts its MCP server outside its own
  process group; the shim ends when the session's connection closes all the same (checked live).
- **qoder** (`claude-stream-json`, `-o stream-json`): `--mcp-config {mcpConfig}
  --strict-mcp-config`, `--allowed-tools mcp__{server}`, `--tools ""`,
  `--setting-sources project`, `--settings '{"disableAllHooks":true}'` (with project settings
  alone, the user's plugin hooks — Qoder Security, qoder-context-hook — still ran headless),
  `--no-session-persistence`, and every inherited `QODER_*` variable left out of its environment:
  a nested-agent marker makes `-o stream-json` exit 42, and `QODER_MCP_LAZY` puts the server's
  tools behind qoder's own `mcp_get`/`mcp_call` (read as the tool `mcp_call` names; `mcp_get`
  only reads a schema and is no foreign tool). The model sees `mcp__ks<rid6>__<tool>`; a step's
  calls come one after the other, each `tool_use` block printed before it runs.
- **claude** (`claude-stream-json`, each assistant message's usage too): `--mcp-config
  {mcpConfig} --strict-mcp-config` (the token in that 0600 file), `--allowedTools
  mcp__{server}`, `--tools ""`, `--permission-prompts none`, `--disable-slash-commands`,
  `--setting-sources ""` — no settings file and no CLAUDE.md: with `project`, a CLAUDE.md in a
  parent directory of the workspace reached the prompt (2.1.303, against a stub Messages
  endpoint) — `--settings '{"disableAllHooks":true,"autoMemoryEnabled":false}'`,
  `--no-session-persistence`, and `--effort {effort}`. Not the text argv's `--safe-mode`: it
  turns `--mcp-config`'s server off too. Its environment: `MCP_TOOL_TIMEOUT` 30 s past
  `toolResultTimeoutMs` (Claude Code honours it: a 2 s one cancelled a held call at 2 s),
  `MCP_TIMEOUT` the readiness wait, `ENABLE_TOOL_SEARCH=false` (with it on, Claude Code put a
  tool of its own in front of the request's), `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, no
  `CLAUDECODE`/`CLAUDE_CODE_*`/`CLAUDE_AGENT_SDK_*` of a session the gateway was started in, and
  after merging the adapter's `env`, `ANTHROPIC_*`, `CLAUDE_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`,
  and `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`/`MANTLE` are stripped so the subscription login
  stays the only auth path.
  Auto-memory is off twice, in the argv and the environment, because `--setting-sources ""`
  leaves it on: `~/.claude/projects/<workspace>/memory/MEMORY.md` reached the prompt as
  instructions, with ~2,300 chars telling the model to keep memories with the Write tool, and
  live a "remember that my favourite colour is teal" request reached for Read — the tripwire's,
  a 502. The environment reaches an entry whose `bridge.args` were copied before the argv said
  it. Each tool is listed with `_meta: {"anthropic/maxResultSizeChars": maxPromptChars}`:
  without it Claude Code wrote a result over ~50,000 chars to
  `~/.claude/projects/<workspace>/<session>/tool-results/`, left it there after the session, and
  gave the model a 2 KB preview and the path (live, a 60,000-char result made it reach for Read);
  with it a 190,000-char result reached the model whole and nothing was written. Claude Code
  takes `Math.min(_meta, 500000)`: under a `_meta` of 700,000 a 550,032-char result was written
  there all the same and the model given a 2,436-char preview. So the `_meta` is the smaller of
  `maxPromptChars` and 500,000, and a result over `maxPromptChars`, or over 500,000 whatever the
  cap, is a 400 (`result_too_long`) before it reaches Claude Code. The model sees `mcp__ks<rid6>__<tool>`; asked for two at once, Claude Code sent
  the second tools/call after the first one's result, so a step's calls go out one per answer.
  Claude Code keeps no harness tool here: any other `tool_use` block is the tripwire's. The
  `claude` profile ships it with `toolMode: "auto"`, explicit-only as before. Checked against a
  stub Messages endpoint (the request offered the session's two tools and nothing else) and live
  on 2.1.303 (2026-11-03, `haiku`): a two-turn round trip on each face, two tools of one step.

`keysmith set <id> toolMode auto` on an opencode, codex, qoder or claude entry attached before
this fills in `bridge` (and `emulateArgs`) from the profile, as for agy (`keysmith upgrade claude
--apply` does too). With
`toolMode: "emulate"` there is no bridge and no process held between requests.

`kiro` carries `emulateArgs` (its text argv) and keeps `toolMode: "off"`: its stream was only
ever checked against a stub, because every live run so far was refused by the account's overage
limit before any text. `keysmith set kiro toolMode emulate` turns it on. kiro has no bridge
driver (its ACP mode is a separate, experimental path, and so is codex's app-server
`dynamicTools`; neither is used).

### Kiro as a plain text model

`kiro-cli chat` is Kiro's coding agent. The `kiro` profile runs it the way `agy` runs:

- `--no-interactive` (headless) and `--output-format stream-json`;
- `--agent keysmith-text`, an agent file `workspaceFiles` writes to
  `.kiro/agents/keysmith-text.json` in the adapter's `cwd`, where Kiro finds workspace agents
  (`kiro-cli agent list` shows it as "Workspace", `kiro-cli agent validate` accepts it):
  `tools: []`, `allowedTools: []`, `mcpServers: {}` with `includeMcpJson: false`,
  `resources: []` (no steering files — yours in `~/.kiro/steering` would otherwise be part of
  the prompt) and `hooks: {}`. Kiro answers an agent name it cannot set with a warning and its
  default agent, so the file is put back whenever it drifts;
- `--trust-tools=`: an empty trust list, so any tool left would be refused, never run —
  `-a/--trust-all-tools` is the flag that must never be there;
- `--` before the prompt, and `stopAtToolCall` in case a call shows up after the answer.

Models come from `kiro-cli chat --list-models --format json` (`model_id`, `description`,
`context_window_tokens`), `auto` included. Every request is a fresh run (`--resume-id`
exists but resuming was not checked live), billed in Kiro credits.

What was seen live, on 2026-10-19 with kiro-cli 2.27.1: `runStarted`, three `metadata` lines
(sessionId, context use, reasoning support) and a `runError` — the account had reached its
overage limit, which the client receives as `kiro: … You have reached the limit for
overages.` The text events (`sessionUpdate` with an ACP `agent_message_chunk`, and
`runFinished.finalText`) are named in the binary but were not seen, so the parser reads the
answer from either. Check the first real answer before putting `kiro` in an alias. Kiro is
in `~/.local/bin`, which the LaunchAgent's PATH does not include: `keysmith add kiro --bin
~/.local/bin/kiro-cli`.

### Kiro API key

A Kiro API key is not an HTTP API: it is the `KIRO_API_KEY` environment variable of a headless
`kiro-cli chat --no-interactive`, billed in the same plan credits. So a second Kiro login is the
`kiro` entry copied to a new id, with its own workspace and the key in its `env` as a
[secret reference](#secret-references), read when each run starts:

```json
"kiro-api": {
  "kind": "cli",
  "bin": "~/.local/bin/kiro-cli",
  "cwd": "~/.local/share/keysmith/workspaces/kiro-api",
  "env": { "KIRO_API_KEY": "{exec:security find-generic-password -s <SERVICE> -w}" },
  "disabled": true,
  "creditGuardThreshold": 0.9
}
```

Take the rest of the entry (argv, parser, workspace agent file, `toolMode: "off"`) from the
`kiro` profile: `keysmith add kiro --as kiro-api`, then `keysmith set kiro-api env ...` and
`keysmith set kiro-api cwd ...`. `<SERVICE>` is the name of the Keychain item that holds the
key; it is a name, not the key. The adapter joins no alias, no auto tier and no route: only a
request that names `kiro-api/<model>` reaches it, and only once `disabled` is taken off
(`keysmith set kiro-api disabled false`).

The API key path adds no HTTP, no tools and no streaming: it is the text-only `kiro` adapter
under another login. The credit guard keeps one reading per login (the binary and the `env` as
written), so this entry is guarded on its own plan reading. Whether `/usage` answers under an
API-key login has to be checked on the first real run: if it does not, the reading fails and
the guard never holds an adapter back on a failed reading.

To give the key to one gateway key only, scope it and keep every other key away from it:

```
keysmith key scope fp:3f9a0c12 --allow kiro-api
keysmith key scope fp:77aa0e41 --deny kiro-api
```

(or `"allow": ["kiro-api"]` on that key's entry in `auth.keys`, and `"deny": ["kiro-api"]` on
the others).

### Warp's oz: an agent that keeps its tools

`oz agent run --output-format ndjson --prompt …` (the `oz` inside Warp.app;
`/usr/local/bin/warp-cli` is Cloudflare WARP, a VPN client) answered a one-line prompt with
three lines — `system`/`run_started` (with a `run_url` on oz.warp.dev), `system`/
`conversation_started`, `agent` `{text}` — and no usage. `--no-snapshot` keeps it from
uploading a snapshot of the workspace at the end; models come from
`oz model list --output-format json`.

It cannot be made tool-less from here. `oz agent run` takes an agent profile by id
(`--profile`), but profiles are created in the Warp app, the default one lets the agent read
and write files and run commands, and a profile's permission values (`agent_decides`,
`always_ask`, `always_allow`) only ask or allow. So the profile is marked `unsafeTools`:
it ships `disabled: true`, is never an alias leg, is never probed, and `stopAtToolCall:
"always"` stops a run at its first `tool_call` line — before any text, that fails the
request. A command can already be running by then. Serve it only if you accept that:
`keysmith set warp disabled false --allow-unsafe-tools`.

### Command Code: an agent that approves its own tools

`cmd -p` keeps its tools and approves them itself. In Command Code 1.81.0's bundle a headless
run answers every tool confirmation with "allow" (`headlessInteraction({autoAllow: true})`;
only a call flagged as risky is denied), and `-p` withholds just the interactive tools —
ask_user_question, enter/exit plan mode, plan_review, todo_write, the cron tools, taste.
Shell, read, write and edit stay. `--max-turns 1` caps the turns that follow a call, not the
call, and nothing on its command line removes the tools (`--tools-all` / `--tools-enable` only
add). So the `cmd` profile is `unsafeTools`: it ships disabled, runs in its own workspace, and
`stopAtToolCall: "always"` stops a run at its first `tool_queued` event — emitted before the
permission check and `tool_running`, so usually before the call runs, but not guaranteed. A
`cmd` entry attached before this change has no mark and keeps serving until it is re-added or
`keysmith set cmd disabled true`.

### opencode as a plain text model

opencode's default `build` agent starts from `"*": "allow"` — bash, edit, write, read, glob,
grep, task, webfetch, todowrite and skill run without asking — and `--auto` only approves the
few rules left at "ask". The `opencode` profile (verified against opencode 1.19.3; verified live
on 1.19.5: event format, tool denial) drops
`--auto` and sets
`permission: {"*": "deny", "external_directory": {"*": "deny", "~/.local/share/opencode/tool-output/*": "deny"}, "read": {"*": "deny", "": "deny"}}`
in both files `workspaceFiles` keeps in its workspace:

- `.opencode/agent/keysmith-text.md`, a workspace agent selected by `--agent keysmith-text`;
- `opencode.json`, the project config (`permission: {"*": "deny", "external_directory": {"*": "deny", "~/.local/share/opencode/tool-output/*": "deny"}, "read": {"*": "deny", "": "deny"}}`,
  `agent: {"keysmith-text": {"permission": ...}}`, `mcp: {}`, `plugin: []`) — both at top level
  (for every agent, because opencode answers an `--agent` it cannot find with a warning and its
  default agent) and under `agent["keysmith-text"]`.

In opencode 1.19.3 (an internal detail; carried over from the 1.19.3 verification, not
re-measured on 1.19.5 — only the event format and tool denial were verified live on 1.19.5)
`tools` is deprecated (merged into `permission`), and `Permission.disabled`
strips a tool from the outbound `tools` list iff its last matching permission rule has
`pattern === "*"` and `action === "deny"`. When `read` is stripped, `opencode.ai`'s free-tier
models (`opencode/*`) respond with a 429 `FreeUsageLimitError` (`Retry-After` ~24h) that
`SessionRetry` sleeps on silently. Per the 2026-11-06 owner decision to pass `opencode.ai`'s
free-tier client check provided no tool call can ever execute, ending `read`'s rules with
`"": "deny"` after `"*": "deny"` keeps `read` in the outbound schema while stripping every
other built-in tool.

Honest safety model: opencode's permission rule is the **only** thing that prevents a tool from
executing. In opencode 1.19.3 (`ReadTool.execute` and `Agent.state`; these internals were verified
on 1.19.3 — carried over from the 1.19.3 verification, not re-measured on 1.19.5; only the event
format and tool denial were verified live on 1.19.5), a `read` call on a path
outside the working directory first checks `permission: "external_directory"` against
`<parentDir>/*` (`Agent.state` appends `external_directory: {"~/.local/share/opencode/tool-output/*": "allow"}`
unless that pattern is explicitly set to `"deny"` when opencode uses its default
`~/.local/share/opencode` data directory; if `XDG_DATA_HOME` points elsewhere, `Truncate.GLOB`
uses that directory and `ReadTool.execute`'s second check on `permission: "read"` is what denies
`read`), then checks `permission: "read"` against the
worktree-relative path; a `read` call inside the working directory checks `permission: "read"`
against the worktree-relative path. With `external_directory: {"*": "deny", "~/.local/share/opencode/tool-output/*": "deny"}`
and `read: {"*": "deny", "": "deny"}`, both outside and inside paths evaluate to `"deny"` and
fail before execution with `Permission.DeniedError` (`"The user has specified a rule which prevents you from using this specific tool call..."`),
never `"ask"` (`RejectedError`). Because opencode emits `tool_use` only after a tool step
finishes, `stopAtToolCall: "always"` and the empty scratch directory — created with an exclusive,
non-following `0700` create under `<cwd>/../.scratch` (a keysmith-owned sibling directory, never
`os.tmpdir()`), per-session when resuming with `--session`, per-request otherwise, and per-session
on the MCP bridge so `.keysmith-bridge` session files are never in the working directory — only
limit what follows a denied call. For keysmith-owned opencode runs, keysmith removes every
inherited `OPENCODE_*` variable (`OPENCODE_PERMISSION` included) from the child environment before
setting its allow-listed `OPENCODE_*` variables (`OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`,
`OPENCODE_CONFIG_CONTENT`, `OPENCODE_DISABLE_PROJECT_CONFIG=1`), so upward `opencode.json` /
`.opencode` walks from the scratch directory are suppressed and scalar overrides in
`~/.config/opencode/opencode.json` are overwritten by `OPENCODE_CONFIG_CONTENT`. Before spawning
`opencode` (both on the text/`EMULATE` path and on the MCP bridge), keysmith runs a cached
preflight check on `opencode`'s effective configuration and agent permissions as the run will see
them (fetching any active Console org `/api/config` asynchronously before spawn without blocking
the gateway event loop and caching it briefly keyed on `(account, org, tokenExpiry)`, then caching
the preflight keyed by `opencode` version, SHA-256 hashes of all config files read plus active-org
config, and relevant env, re-run whenever any changes) and refuses the run before model execution
(naming the offending source and key) when `opencode --version` is unknown/unprobed or differs from
`verifiedVersion` (`"1.19.5"`) unless the owner sets `allowUnverifiedVersion: true`
(`keysmith set <id> allowUnverifiedVersion true`), or unless every tool permission for
`keysmith-text` (`read`, `external_directory`, `edit`, `bash`, `webfetch`, `mcp`, `task`, and any
tool present; or on the MCP bridge, every tool permission other than `<server>_*`) resolves to
`"deny"` for all patterns. This preflight is the guard against version drift and against config
sources keysmith cannot override — active Console org config (`opencode.db`
`account_state`/`account` + async `/api/config`, failing closed on DB/HTTP errors or timeouts),
system managed config / managed preferences (`/Library/Application Support/opencode`,
`/etc/opencode`, and managed plists), and inherited pattern-map rules such as
`{"*": "deny", "*hosts": "allow"}` in `~/.config/opencode/opencode.json`. Known limitation:
`opencode` fetches `/api/config` again when it starts, so an org admin changing `/api/config`
between keysmith's brief cached preflight fetch and `opencode`'s own startup fetch cannot be
stopped before spawn and is caught after the step by keysmith's runtime drift detector, which
inspects every tool outcome in the stream regardless of the `cut` state (failing with `502`
`unexpected tool outcome` on any tool call outcome other than `DeniedError` or
`UnavailableToolError`, both before and after text, in both plain completions and `EMULATE`).
The `opencode` profile also sets
`firstEventTimeoutMs: 45_000` (45 s), which fails fast with status `504` if an `opencode/*`
free-tier run produces no output within 45 s (e.g. when `SessionRetry` sleeps on a 24 h
`Retry-After`); by default this 45 s guard is scoped to `opencode/*` (or model-less) runs so slow
reasoning models on other providers can use the full `timeoutMs`, and setting custom
`firstEventTimeoutMs` on the adapter overrides it (or `0` / `null` disables it). The scratch
directory and forced `stopAtToolCall: "always"` apply to keysmith-owned opencode workspaces
(`_ownsOpencodeWorkspace`: any opencode adapter that sets both `cwd` and `workspaceFiles` without
`unsafeTools: true`); user opencode adapters without `cwd`, with their own project `cwd` and no
`workspaceFiles`, or with `unsafeTools: true` run in their configured `cwd` and keep their
configured `stopAtToolCall`. `verifiedVersion: "1.19.5"` warns in `keysmith doctor`, at startup,
and in `adapter.probe()`, and refuses keysmith-owned `opencode` runs unless
`allowUnverifiedVersion: true` (`keysmith set <id> allowUnverifiedVersion true`) is set, when the
installed opencode version is unknown or differs from the verified version; `checkWorkspaceFiles()`
warns when an existing install's `workspaceFiles` are stale
(`keysmith upgrade <id> --take workspaceFiles --apply`).
If you intentionally customise `workspaceFiles` on an opencode adapter, set
`workspaceFilesCustom: true` (`keysmith set <id> workspaceFilesCustom true`) to silence the
stale-workspace warning and allow `keysmith upgrade` to refresh `provenance` and `verifiedVersion`.

### Reasoning effort on a CLI

A request chooses an effort in its API's own spelling — `reasoning_effort` or
`reasoning: {effort}` on `/v1/chat/completions` and `/v1/responses`, `output_config: {effort}`
on `/v1/messages` (two spellings that disagree are a 400) — or, for a client that cannot send
one (OpenBot), in the model id: `codex/gpt-6-astra-xhigh` is `gpt-6-astra` at `xhigh`, the
way agy's own catalogue spells `gemini-4-argon-high`. `GET /v1/models` lists one such id per
level the catalogue gives a model (`keysmith.effort`, `keysmith.upstream`), and a key's scope
decides them as written: `codex/gpt-6-astra*` reaches them, `codex/gpt-6-astra` alone does not.

The level is checked against the CLI's own catalogue and nothing else: `codex debug models`
(`supported_reasoning_levels`, per model: gpt-6-astra takes low, medium, high, xhigh, max and
ultra on codex 0.163), Claude Code's answer to `initialize` (`supportedEffortLevels`: low,
medium, high, xhigh, max on 2.1.303's current models; Haiku 4.5 none), or a declared
`models` entry's `efforts`. A level the model does not list is a 400 that names the ones it
does; a model with no levels, or one the catalogue does not list, takes no effort (400) — never
guessed. A model id and a field that name two levels are a 400. A catalogue that cannot be
read is a 503 for a request that names an effort, and changes nothing for one that does not.

The `codex` profile carries it as `-c model_reasoning_effort="{effort}"`, the `claude` profile
as `--effort {effort}`, on every argv (text, EMULATE, vision, the MCP bridge). A request that
names none runs the argv it always did: the CLI's own default. A CLI whose argv takes no
effort (agy, opencode, qoder, kiro, an entry attached before `{effort}`) is handed none, as
before, and the usage row says so (`effortIgnored`); the row of a run that took one says which
(`effort`). An MCP bridge session keeps the effort it started at: a continuation that names
another effort (in the id or in a field) is a new session, which reads the conversation so far
(the cold path); `codex/gpt-6-astra-xhigh` and `codex/gpt-6-astra` with `xhigh` are one session.

### Claude Code, Qoder and Codex without tools

- `claude`: `--tools ""` (no built-in tool), `--strict-mcp-config` with no `--mcp-config`
  (no MCP server), `--permission-prompts none` (anything that would still ask is denied),
  `--disable-slash-commands`, `--safe-mode` (no CLAUDE.md, plugins, hooks or custom agents;
  auth and model selection stay), `--max-turns 1`. `{noSession}` is
  `--no-session-persistence`: 2.1.261 refuses `--no-session` as an unknown option. All of it
  parsed by 2.1.261 with an empty prompt, which it rejects before sending anything; requests
  went through it on 2.1.303 (images, and EMULATE's argv is this one). It spends your Claude subscription, so the profile ships
  `explicitOnly: true`: no alias, no probe, and a re-add keeps it. For any Claude Code adapter
  (`parser: "claude-stream-json"` with `bin` basename `claude`, or `bridge.driver: "claude"`),
  keysmith strips `ANTHROPIC_*` (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`,
  `ANTHROPIC_CUSTOM_HEADERS`, …), `CLAUDE_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, and
  `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`/`MANTLE` from the child environment after merging
  `env` on every path (text, vision, EMULATE, `modelsFrom`, and the MCP bridge) so the logged-in
  subscription is the only auth path and inherited or configured API variables can never silently
  bill the API; other CLIs sharing `claude-stream-json` (such as `qodercli`) keep their own
  environment variables. A request with an image or
  a PDF runs `visionArgs`: the same switches with `--input-format stream-json` and the prompt on
  stdin (see [Media](#media-images-pdfs-audio-video)).
- `qoder`: `--tools ""` and `--strict-mcp-config`; `{noSession}` is
  `--no-session-persistence` (1.1.59 refuses `--no-session` too).
- `codex`: `--disable shell_tool` takes the shell away (`--disable unified_exec` is passed
  too, but 0.163 ignores it — `codex features list` still says true — and shell_tool is what
  removes exec), `--sandbox read-only` and `approval_policy="never"` cover anything left,
  `-c web_search="disabled"` removes the server-side web_search tool, `--disable goals` the
  goal tools, `--ignore-user-config` drops `~/.codex/config.toml` and the MCP servers it
  declares, `--ignore-rules`, and the `multi_agent`, `apps`, `plugins`, `browser_use`,
  `computer_use`, `image_generation`, `view_image` and `hooks` features are off;
  `--ephemeral` writes no session. Codex rejects an unknown feature name, so a renamed one
  fails loudly. What is left, read off a stub Responses endpoint with this argv on 0.163.0
  (scratch `CODEX_HOME`, `-c model_provider=…` pointing at the stub):
  - gpt-5.5: `request_user_input` (nobody answers it in exec) and `apply_patch`, which the
    read-only sandbox refuses ("writing is blocked by read-only sandbox");
  - gpt-6-*: code mode's `exec`/`wait` (JavaScript that can call only the listed tools — no
    shell), `request_user_input`, `clock.sleep`, and a `collaboration` namespace
    (`spawn_agent`, `send_message`, `wait_agent`, …) that `--disable multi_agent` and
    `multi_agent_v2` both leave in place. Sub-agents get the same tools; `-c
    agents.max_threads=1`, the lowest codex accepts, caps them at one besides the root (the
    prompt says 2 concurrency slots instead of 4). One request can still spend two agents'
    worth of quota.

  Models come from `codex debug models`. An npm codex and a Homebrew one can both be on PATH
  (the LaunchAgent's PATH finds the fnm/npm one first); pin the one you mean with `--bin`,
  e.g. `keysmith add codex --bin /opt/homebrew/bin/codex`.

`--tools` takes several values in both Claude Code and Qoder, so the profiles never put it
right before the prompt — it would take the prompt as a tool name.

## HTTP fields

| Field | Default | Meaning |
|---|---|---|
| `baseUrl` | required | `…/v1` or `…/v1/` both fine; a route suffix you pasted by accident is trimmed |
| `wire` | `openai` | `openai` → `POST {base}/chat/completions`; `anthropic` → `POST {base}/messages` with `x-api-key`; `uhp` → `POST {base}/responses` with `UHP-Version: 2026-10-19` (`harnessrouter` profile); `traycer` → multi-provider Traycer inference gateway (`GET {base}/api/traycer/models` + `POST {base}/inference/{anthropic/messages,openai/responses,{xai,meta,openrouter}/chat/completions}` with `EMULATE` client tools; `traycer` profile). Set it explicitly — the other shape is not guessed from a hostname. |
| `apiKey` | — | a secret *reference*, see below; `false` for no auth (local servers) |
| `mediaHeaders` | — | headers sent with a request that carries media up, and with no other: the `copilot` profile's `{"copilot-vision-request": "true"}`, the header Copilot's own clients send with an image (not checked live here). See [Media](#media-images-pdfs-audio-video) |
| `rawChat` behaviour | automatic | when a request carries `tools`, keysmith forwards the body verbatim to the first matching HTTP candidate (`openai` wire on `/v1/chat/completions`, `anthropic` wire on `/v1/messages`) with no per-leg tool-count limit (up to keysmith's `4096` count-only request ceiling) and streams its answer unchanged, so real `tool_calls` survive. An answer without a `content-type` is JSON for a request that is not streamed; for a streamed one its first line that is not blank decides: a comment (`:`) or the field `data`, `event`, `id` or `retry` is a stream, `{` or `[` is JSON, and anything else (nothing, an HTML page, plain text) is no answer: the next candidate is asked, or the client gets an error. A streamed answer that ends without one event is no answer either, also when its type says it is a stream. A `204`, `205` or `304`, which cannot have a body, is passed on as it is, unless the client's stream is already open: then the next candidate is asked. When every candidate refuses, the client gets the refusal with the provider's own status (and `retry-after`) — an earlier leg's 429/503 over a later leg's other refusal |
| `maxTools` | `512` (`uhp` / `traycer`) | integer `1`–`4096` capping the tools a keysmith tool engine renders on `uhp` and `traycer` wires (`too_many_tools` passes the leg by when exceeded). Accepted and validated on `openai` and `anthropic` HTTP adapters too (so shared config templates load), where it is ignored because verbatim HTTP relays have no per-leg limit |
| `thoughtSignatures` | `false` | Gemini 3 (the `google` profile): remember `tool_calls[].extra_content.google.thought_signature` as answers pass through the tool relay, and put it back on a replayed call that lost it — the same call: same gateway key, id, function name and (parsed) arguments, told apart by the conversation before it when that is not enough; a call with no function name gets nothing. `true`, or `{ "maxEntries": 4096, "maxBytes": 16777216, "maxAgeMs": 21600000 }`; in memory, one store per upstream URL shared by every adapter on it (the largest limits win), never logged |
| `stripModelPrefix` | — | dropped from ids `/models` returns: `"models/"` for Google, whose listing says `models/gemini-3.8-flash` and whose requests take `gemini-3.8-flash`. A key's deny glob holds for both spellings: `google/gemini-4-*` keeps `google/models/gemini-4-argon` out too |
| `modelParams` | — | request fields sent with one upstream model: `{ "gemini-4-argon": { "reasoning_effort": "high" } }`, `"*"` for every model of the adapter. Under the fields keysmith builds (model, messages, stream… always win). On a plain completion keysmith builds the body, so this is what decides; on the tool relay the client's body goes verbatim and a field it set itself wins. A client that chose its effort in any spelling — `reasoning_effort`, `reasoning`, or Google's `thinking_config` under `extra_body.google` or `google` — gets no effort field from here at all (Google refuses `reasoning_effort` beside a thinking budget). A value that is not an object of fields is a load error, and `keysmith set` refuses it |
| `freeOnly` | `false` | only models on the list `keysmith discover <adapter>` wrote (`<data>/discovered/<adapter>.json`, re-read when it changes) are answered; any other id is a 400. Needs `discovery.enabled` in the config to run `discover` |
| `ollama` | by name or port | whether this source is Ollama itself: `true` for one under another name, `false` for one that only looks like it. By default an adapter called `ollama` or `ollama-…`, or one on a loopback port `11434`, on the `openai` wire. See [Ollama and long prompts](#ollama-and-long-prompts) |
| `modelCheck` | — | Ollama only: a command as a list, asked before a model that is not loaded is loaded, e.g. `["/path/to/machine-resources.sh", "model-check"]`; the model id is added as its last argument. See [Ollama and long prompts](#ollama-and-long-prompts) |
| `tokenrouter` profile | — | `baseUrl` `https://api.tokenrouter.com/v1`, `wire: "openai"`, `apiKey` `{env:TOKENROUTER_API_KEY}`; checked against a stub only |
| `mistral` profile | — | `baseUrl` `https://api.mistral.ai/v1`, `wire: "openai"`, `apiKey` `{env:MISTRAL_API_KEY}`; checked against a stub only |
| `kilo-gateway` profile | — | `baseUrl` `https://api.kilo.ai/api/gateway`, `wire: "openai"`, paid and metered, explicit-only (`kilo-gateway/<model>`, in no alias); `reportsCost` takes the response's `usage.cost` (USD) as the request's cost; the organization header `X-KiloCode-OrganizationId` is a reference (`{env:KILOCODE_ORG_ID}`; `keysmith source enable kilo-gateway --key-ref <service> --model <id> --header-ref '{file:…}'` writes a local one), never a value in this repo, and a header whose reference resolves to nothing is left off; `source enable` also sets a 25 USD monthly cap (`limits.spend.adapters.kilo-gateway`) |

Upstream statuses: 401/403 stay auth errors, 429 and 503 keep their status (with
`retry-after` when the provider sent one) on the plain-completion path too; anything else
there is a 502. A streamed request holds its headers until its first event, for up to
`limits.streamHoldMs` (default 10000) — an EMULATE leg asking agy again does not end the hold —
so a refusal in that time keeps its status; one after that is an SSE error frame on a 200 (an `error` event on `/v1/messages`). An open stream that has
nothing to say for `limits.streamKeepaliveMs` (default 15000; 0 turns it off) gets a keepalive —
an SSE comment on `/v1/chat/completions`, a `ping` event on `/v1/messages` — so a slow CLI or a
buffered tool answer is not cut by a proxy's idle timeout. When failover moved on from a 429/503 and a later leg
refused for another reason, the 429/503 is what the client gets. A route with CLI legs does
not ask a leg that refused the tools again; its CLI legs answer without them. Google wraps
its errors in a one-element array; the message the client sees is `<adapter> <status>: <STATUS>: <provider message>`, e.g.
`google 429: RESOURCE_EXHAUSTED: You exceeded your current quota…`.

### Ollama and long prompts

Ollama answers a prompt longer than the model's context with a `200`: it drops a part of the prompt and
says so in its own log only. On an Ollama source keysmith checks three things, tool requests included:

- **Before sending, the size.** The model's `num_ctx` (Ollama's `/api/show`, kept for ten minutes, read
  again before a refusal) against an estimate of the prompt. Over it, the answer is a `400`
  `context_length_exceeded` that names both, and Ollama is not asked; an alias or a virtual model moves on
  to its next leg. `max_tokens` does not count: it caps the answer and cuts no prompt. Neither does the
  thinking in earlier answers, which most chat templates leave out, and an image counts as 256 tokens. The
  estimate is 0.9 to 1.5 times what `cl100k_base` counts on Turkish, English, code and JSON, with digits in
  threes for a tokenizer known to take them so. So code can be refused from about two thirds of the
  context, a language that a newer tokenizer packs tighter (Russian, Arabic, Hindi on gpt-oss) from less,
  and a request just over the context can still go out. A model whose definition names no `num_ctx` is
  sent the request unchecked.
- **After the answer, `prompt_tokens`.** When it is less than half of the estimate of the messages' text, the
  context the model is loaded with is read from `/api/ps`: a text that does not fit in it was cut. Near the
  limit, exactly the half window that a cut leaves says the same. The answer becomes the same `400`, and a
  virtual model moves on when nothing of it was sent yet; a stream, whose text is already with the client,
  ends with an error instead of a success. A cut that leaves more than half of the text is not seen here.
- **Before loading, `modelCheck`** (when set). Asked only when `/api/ps` does not list the model with the
  context it needs. Exit `0`: the request goes out, and the yes holds for a minute while the model loads.
  Exit `1`: a `503` with the command's own line as the reason. Any other exit, or no answer in 60 s (the
  command is then stopped with what it started): asked once more after 2 s, then a `503`. A request waits
  for it no longer than the adapter's `timeoutMs`. A command that is not there is said once on stderr and
  the model is loaded as before.

None of the three counts against the source's circuit breaker, and no request or answer text is logged.
Embeddings are not checked.

## Secret references

`apiKey` is resolved when the gateway loads and never written to a log or a response. The file
behind a `{file:…}`, `{json:…}` or `{dotenv:…}` (also in `headers`) is looked at before each
request, and read again when it changed: no restart is needed. A file that is gone or empty,
or a store in it that does not parse, leaves the key, or the header, in use. A key file that is written in
place can be read half written; the rest is taken at the next request, so replace it with a rename where
you can. The key in use also stays while the config cannot be read, or while the newest entry of the source
is refused, for whatever field: a changed key is taken for the entry the source runs with and no other.
Correct the entry, and the key is taken at the next request. When a key changes together with the address it
is for, put the new key in a new file and name that file in the entry with the new address: the two then
change in one save. With one file for both, a request that comes between the two writes pairs the old with the new. The same goes for
a key and a header with its account that are in two files. `{env:…}`, `{exec:…}` and `apiKeyEnv` are read at load only: no command
runs because a file changed. A config that is saved while such a command runs is read again before the next
request.

```
{env:OPENAI_API_KEY}
{file:~/.config/keys/copilot}
{json:~/.local/share/opencode/auth.json#evren.key}
{dotenv:~/project/.env#GOOGLE_API_KEY}
{exec:security find-generic-password -s copilot-api -w}
sk-live-…                      (a literal; works, discouraged)
```

`{json:…#dot.path}` is the interesting one: it reuses a credential an agent already
keeps in its own store, so the same key is not pasted into a second file.
`{dotenv:path#NAME}` does the same for a project's `.env`: one `NAME=value` line
(`export` allowed; unquoted with an inline ` #comment` dropped, `'single'` as written,
`"double"` with `\n \" \\` unescaped; the last assignment wins; a quoted value ends on its
line). Nothing is expanded or executed, and an error never quotes the file. `{exec:…}`
covers a Keychain entry or a secrets manager; it runs through a shell with a 10 s cap.

A resolved key is registered with the redactor (`src/redact.js`) the moment its adapter
loads, so it comes out of every log line, usage row, error body and page as
`AIza…39 fp:1a2b3c4d` — the same treatment as the gateway key.

`env` values of a CLI adapter are references too, but are resolved later: when each child is
spawned, not at load (see the `env` field above).
They are read for the newest config entry of the source. While that entry is refused or the config cannot be
read, the source goes on running with the values it had; once one of them changed, a request answers 503 until
the config is corrected. What a file holds is known to be the entry's from the last request the gateway served
while the entry stood; what a command prints only from a run of the source itself, so a source that has not run
yet answers 503 too, and one whose command prints another value each time does for as long as its entry is refused.

A reference that resolves to nothing is a **load error, not a silent skip**: the adapter
stays out of service, `doctor` names the missing env var, `/v1/models` reports it,
`GET /v1/keysmith/routes` lists it under `failed_to_load`, the status page shows it, and
a request to that model answers 503 with the reason. When the reference names a file, the
adapter loads as soon as that file holds a key, from the newest config entry of its id; one that
also has an `{exec:…}` reference waits for a config change or a restart.

### A key the provider refuses

After a `401` the file is looked at once more, and with a newer key the request is sent again. For
the `traycer` profile's own reference (`~/.traycer/cli/credentials`), whose tokens are short-lived,
keysmith first runs `traycer whoami` (at most once in 5 minutes; its output is not read), which
renews the sign-in (a model list waits for it 3 seconds at most). No config field names a program to run here. A `401` that stands is shown until
the source answers again: `login-refused` in the panel, `unauthorized` in `doctor`, and the reason
under `keysmith.errors` in `/v1/models`; for Traycer it says to run `traycer login`. A stop, an open
breaker or partial failures caused by an account status (`401`, `402`, `403` or `429`) clear or end
their pause when the source's credentials or address change (in its files or in the config, except a
source that never loaded, which still waits for its probe). A request whose credentials changed in
flight is retried once with the new ones on `401`, `402`, `403` or `429`; any answer that arrives for
credentials no longer in use goes to its caller as it is and changes no shared state of the source.

A `402` to a model request is shown the same way (`no-credit` in the panel, a line in
`keysmith.errors`) until one is answered: Traycer's free plan lists its models and answers none
of them without inference credits.

### A model list that cannot be read

When an HTTP source's model list fails (a timeout, an error, a `200` without a list), its models stay
in `/v1/models` from the last list that was read, each with `keysmith.stale`: `{ "since", "reason" }`,
and the reason is in `keysmith.errors`. The source is asked again after 30 seconds, or at once with
`?refresh`. An empty list is taken as it is.

## Adding a CLI nobody ships a profile for

```bash
keysmith add custom --as myagent --bin myagent --args '["-p","{prompt}"]' --parser raw
keysmith doctor                                  # does it load, does it list models
keysmith chat myagent "<model id>" "say hi"      # one-shot, straight through the gateway
```

Then work out the four facts that matter, in this order:

1. **Non-interactive flag.** `-p`, `--print`, `run`, `exec`, `--no-input`. Without it you
   get a TTY escape sequence instead of an answer.
2. **A machine-readable stdout.** If the CLI has `--output-format json` / `--json`, pick
   the parser that fits; if it has none, use `raw` and accept that there are no token
   counts. Watch out for banners, spinners and ANSI codes going to stdout — they become
   the answer.
3. **No tools.** An agent with tools will call them — behind a tunnel, for whoever holds a
   key. Find the CLI's own switch for an empty tool list (`--tools ""`, an agent file with
   `tools: []`, a deny-all permission config, a trust list with nothing in it), never pass an
   auto-approve flag (keysmith refuses to load one without the `unsafeTools` mark), keep `cwd`
   an empty directory keysmith owns (`keysmith add custom` sets one), and add a turn cap
   (`--max-turns 1`). Then check what the model is offered, not what the flags promise: point
   the CLI at a stub endpoint and read the request's `tools`. If the CLI has no such switch,
   mark the adapter `unsafeTools` and keep it disabled.
4. **What it costs.** Some harnesses inject a 10–20k-token system prompt and bill it.
   `keysmith usage --hours 1` after one call tells you the truth; put it in `note`.

Write what you learned into the profile's `note` and `provenance` fields — the next
person to run this against a new version of that CLI is probably you, in six months.

## Task classes (`taskClasses`)

One table says which model, at which effort, does which kind of work; a client only says what kind
of work it is. The client names the class in the `x-keysmith-tag` header, the tag the usage log
already records:

```json
{
  "taskClasses": {
    "classify":      { "model": "cheap",             "effort": "low" },
    "summarize":     { "model": "cheap",             "effort": "low" },
    "translate":     { "model": "cheap",             "effort": "low" },
    "review-light":  { "model": "claude-api/claude-sonnet-5-6", "effort": "medium" },
    "review-strict": { "model": "claude-pool",       "effort": "high" },
    "code":          { "model": "claude-pool",       "effort": "medium" },
    "plan":          { "model": "claude-pool",       "effort": "xhigh", "note": "architecture, long plans" },
    "judge":         { "model": "claude-api/claude-sonnet-5-6", "effort": "medium" }
  }
}
```

```sh
curl -s localhost:8787/v1/chat/completions -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -H 'x-keysmith-tag: summarize' -d '{"model":"any","messages":[{"role":"user","content":"…"}]}'
```

- `model` is anything a request can name: an alias (a failover chain),
  an `auto/*` virtual model, or `<adapter>/<model>`. It takes the
  place of the request's `model`, on `/v1/chat/completions`, `/v1/messages`, `/v1/responses` and
  `/v1/messages/count_tokens`. Everything after that is as if the client had named it: a key's
  scope, the caps, failover. An `x-harness-id` or a `backend` beside it does not change it. A class may
  name a source that is `explicitOnly` or `unsafeTools`: its table entry is what names it, for every request
  with that tag. `keysmith doctor` and `keysmith route explain --tag` say so.
- `effort` is used when the request chose none itself. It goes out in the spelling of the API
  (`reasoning_effort`, `reasoning.effort`, `output_config.effort`), to CLI sources and to HTTP ones,
  and wins over an effort in `modelParams`. A request that set a thinking budget
  (`reasoning: {max_tokens}`, Google's `thinking_config`) or switched its thinking off keeps that, and
  no effort goes beside it (on `/v1/messages`, none from `xhigh` up beside `thinking: {type:
  "disabled"}`). A level a CLI model does not take is refused by that leg: an alias asks its next one, an
  `auto/*` virtual model ends there with the 400. An HTTP provider answers a level it does not know in
  its own way. Leave `effort` out for models that have none.
- A tag that is no class, a request without one, and a config without `taskClasses` run as before.
- The answer has `x-keysmith-class`, the usage row `taskClass` (`{name, effort}`, the effort the class
  gave) beside `tag`, `model` and `cost`: `keysmith usage --tail 20 --tag code`.
- keysmith does not guess the class. For work whose kind the client does not know, point it at a
  virtual model with [`rules`](#virtual-models-virtualmodels): they cost no model call.

`keysmith route classes` prints the table, `keysmith route explain --tag code "<prompt>"` shows where a
class goes without asking it, and `keysmith doctor` names an entry that is not used and a class whose
model names no alias or source that is there. A changed table needs a restart.

## Virtual Models (`virtualModels`)

A virtual model (such as `auto/text` or `auto/vision`) is a single model identifier that
keysmith resolves per request to a concrete `<adapter>/<model>` based on prompt complexity,
machine load, quota/rate-limit health, and the requesting key's scope.

### Configuration

Configure `virtualModels` at the top level of `~/.config/keysmith/config.json`:

```json
{
  "virtualModels": {
    "auto/text": {
      "classifier": "ollama-local/qwen3.8:8b",
      "tiers": {
        "simple": ["ollama-local/qwen3.8:8b", "ollama-local/llama3.3:8b"],
        "medium": ["ollama-local/qwen3.8:14b", "gemini-cli/gemini-2.5-flash"],
        "complex": ["claude-cli/claude-sonnet-4-6", "claude-api/claude-opus-4-6"]
      },
      "loadGate": {
        "maxLoadPerCore": 0.8,
        "maxMemoryPressure": "warn"
      },
      "stickySeconds": 120
    },
    "auto/vision": {
      "classifier": "ollama-local/qwen3.8:8b",
      "tiers": {
        "simple": ["ollama-local/qwen2.5vl:7b"],
        "medium": ["gemini-cli/gemini-2.5-flash"],
        "complex": ["claude-cli/claude-sonnet-4-6", "claude-api/claude-opus-4-6"]
      },
      "loadGate": {
        "maxLoadPerCore": 0.8,
        "maxMemoryPressure": "warn"
      },
      "stickySeconds": 60
    }
  }
}
```

Every virtual model entry is validated at config load time:

- **`classifier`**: Any configured `<adapter>/<model>` (for example `"ollama-local/qwen3.8:8b"`).
- **`tiers`**: Ordered `<adapter>/<model>` candidate lists for `simple`, `medium`, and
  `complex` (plus an optional `congested` tier). Order encodes your quota policy (free and
  local first, subscription CLIs next, metered API / promo credits last).
- **`loadGate`** *(optional)*:
  - `maxLoadPerCore`: positive number compared against `os.loadavg()[0] / os.cpus().length`.
  - `maxMemoryPressure`: `"normal"`, `"warn"`, `"critical"` (from macOS
    `kern.memorystatus_vm_pressure_level`) or a numeric threshold `<= 100`.
- **`stickySeconds`** *(optional)*: non-negative number of seconds to cache the classifier's
  complexity label for repeated prompts and active sessions.
- **`classifierPrompt`** *(optional, also `classifier.prompt`)*: the instruction the classifier is
  asked under, sent as its system message (at most 4000 characters). The default is one line
  (`Classify the complexity of the user request. Reply with one word only: simple, medium, or
  complex.`); a rubric saying what each label means is what lets a small local model classify
  well. The reply is still read for one of `simple`, `medium` or `complex`, and the instruction is
  part of the prompt cache key.
- **`rules`** *(optional)*: a fast path tried before the prompt cache and the classifier. The first
  rule whose every condition holds labels the request and the classifier is not asked:

  ```json
  "rules": [
    { "name": "utility", "label": "simple", "maxChars": 160, "noTools": true, "noMedia": true, "noCode": true,
      "match": ["\\btranslate\\b", "çevir", "\\bcommit (message|mesajı)", "what('s| is) the difference"],
      "unless": ["\\brepo", "\\bPR\\b", "deploy", "review"] }
  ]
  ```

  `label` (`simple`, `medium` or `complex`) and at least one condition: `match` (a pattern or a
  list, one of which must be found), `unless` (none of which may be), `maxChars` (1–1200),
  `noTools`, `noMedia` (no image, audio or file part), `noCode` (no ```` ``` ```` block). Patterns
  are JavaScript regular expressions matched case-insensitively against the last user message (at
  most 32 rules, 64 patterns, 300 characters each). In JavaScript `\b` is an ASCII word boundary
  (it never holds before `ç`), and case folding is Unicode's, not Turkish (`İ` does not match `i`).
  A session already sticky to a label keeps it; a rule hit is neither cached nor made sticky.

### Per-Request Routing & Fallthrough

1. **Congestion gate**: If `loadGate` is exceeded (CPU load per core or macOS memory pressure
   over the threshold), keysmith skips the classifier and routes straight to the first remote
   candidate of the `medium` tier (or the configured `congested` tier), falling through to
   remaining remote candidates in `medium` and `complex`.
2. **Rules, then the classifier**: Otherwise a session's sticky label wins, then the first
   matching `rules` entry, then the prompt cache; else keysmith asks `classifier` for a one-word
   label (`simple` | `medium` | `complex`) under `classifierPrompt`, with tiny `max_tokens` (8)
   and a low timeout (2.5s default). If the classifier fails, times out, or returns anything
   else, keysmith defaults to `medium`. A classifier call is metered like a leg: it is held to
   the classifier adapter's spend cap first (a cap that refuses labels the request `medium`
   unasked), and it writes its own usage row once its reply ends (the label is used as soon as
   it arrives).
3. **Tier & cross-tier fallthrough**: Candidates in the selected tier are tried in declared
   order (or by speed, see [`routing.order`](#latency-order-routingorder-off-by-default)). On `429` / quota / spend cap / timeout / `5xx`, keysmith falls through to the next
   candidate in the tier and then escalates to the next tier up (`simple` → `medium` →
   `complex`) while nothing has been streamed to the client yet.
4. **Scope enforcement on concrete targets**: A key whose scope allows `auto/*` (or
   `auto/text`) is also checked against every concrete `<adapter>/<model>` candidate at routing
   time. Any candidate the key is not permitted to reach (for example `claude-api` under
   `deny: ["claude-api"]` or omitted from `allow`) is skipped and never called; if no candidate
   is permitted, keysmith returns `403`.

### Observability & Dry-Run Explain

- **`usage.jsonl`**: Every routed request records `{ virtual, label, tier, chosen, fallbacks, fallbacksTried, reason, latency }`
  (`reason` is `rule:<name>` for a rule hit). Every classifier call records its own row,
  `{ purpose: "classifier", virtual, model, adapter, status, reason, label, classifyMs, ms, usage, cost }`,
  which counts toward the classifier adapter's spend like any metered row.
- **`GET /v1/models`**: Lists configured virtual models (`owned_by: "keysmith:virtual"`),
  filtered by the requesting key's scope.
- **`keysmith route explain`**: Dry-runs the routing decision without calling the target:

```bash
keysmith route explain auto/text "Explain the difference between TCP and UDP"
keysmith route explain auto/text "Design a lock-free ring buffer" --json
```

### Rolling leg latency

`keysmith status`, `keysmith doctor` and the operator status page show p50 and p95 in
milliseconds for each `adapter/model` used for a completion. The figures use up to 100
completed attempts per leg, including upstream failures. Skipped legs, cache hits, classifier
calls and what keysmith itself refused (a limit, a spend cap) do not add samples; a request that was
sent and timed out does, also when keysmith refused the one after it. Legs with no samples have no
figures.

The gateway keeps the 256 most recently sampled legs in memory. A restart clears the window;
the usage log does not refill it. These figures change which leg runs first only with
`routing.order: "latency"` (below).
With authentication enabled, the live report requires an unscoped key.

### Latency order: `routing.order` (off by default)

```sh
keysmith config set routing.order latency   # default: declared; needs a restart
```

An alias or a virtual model then asks its faster legs first, within what the declared order means:

- Legs trade places only inside a run of consecutive legs of the same tier **and** the same cost
  class: local (a server on this machine), free, subscription, paid, or no known price. A class comes from the catalogue tier, `costBasis`,
  `freeOnly`, the source's kind and the price table; `paid`, `reportsCost`, a `costBasis` of `paid` or `metered`, or a
  price above 0 written for the source make a leg paid whatever else says it is free (a subscription's price is only a list price). So tiers keep their order and a paid leg never
  passes a free one, and a remote leg never passes a local one. Scope, data policy, local-only, disabled and explicit-only legs are filtered
  first; the breaker, the credit guard and failover work on the reordered chain as before.
- A leg is measured once it has 5 answers. Measured legs are sorted by the p50 of their last 100
  answers among the places they hold; a leg with fewer keeps its declared place. Failed attempts are
  not speed: after each one the leg goes behind the other legs of its run for a minute, measured or not, and after three
  in a row its answers are forgotten, so past that minute it counts as unmeasured. A request the source
  calls malformed (`400`, `413`, `422`, or an error inside the stream that says so) is no failure of the leg.
- A leg kept behind its declared place for 100 requests is measured anew: it returns to that place
  until it has 5 fresh answers.
- A CLI conversation (`x-keysmith-session`) stays on the leg that holds it, ahead of the legs of its
  run. A leg with `promptCache` mode `on` keeps its declared place, and so does, on a request
  with tools, a CLI leg on the MCP bridge or a leg that stores thought signatures.

`keysmith route explain` shows the order by the running gateway's figures. An unknown value is a
`keysmith doctor` config error and leaves the declared order.

Limits: a leg declared later is measured only when something asks it (failover, another route, a
request that names it), so its speed is unknown until then. A leg written with an effort suffix
(`codex/<model>-high`) is never measured under that name and keeps its place. A provider's own
automatic prompt cache is not tracked: a long conversation can move between two legs of similar speed.
The `x-keysmith-route` header of an alias lists its legs as declared.

### Several accounts of one CLI: `routing.whenBusy` (off by default)

A CLI source runs `maxConcurrent` processes at a time. By default a request waits for the leg whose
turn it is: two requests at once on an alias of two accounts both go to the first one, and the
second account answers only after the first failed.

```sh
keysmith config set routing.whenBusy next   # default: wait; needs a restart
```

With `next`, a leg whose process slots are all in use gives its turn to the next equal leg with a
free one. Legs are equal when they stand one after the other in the same tier and are CLI sources
of the same cost class with the same model name (so name the model in each leg: one that leaves it to
its CLI's default is equal to none). With every one busy the request waits in the line of each, in
the order the requests came, and runs on the first that is free; one still in line when keysmith
stops gets a `503`. A busy account never sends a request to an HTTP source: the API at the end of
the chain answers only when the accounts before it failed. After a failure the free account is looked for
again. A request waits for no account that would be passed by or refused anyway: one that cannot carry
its tools (a server tool, `toolMode: "off"`, more than `maxTools`), one that is paused, over its spend
cap, held back by the credit guard, or shut by the circuit breaker. With no other account left it goes
on to the next leg at once, which can be the API.

What holds a conversation stays: the results of a tool call that went out over the MCP bridge go back
to the account they came from, and so does an `x-keysmith-session` on a request without tools when its
CLI keeps sessions (`persistSessions`, off in the `claude` profile). Any other conversation starts from
its history each time, a tool conversation in EMULATE too, so it may change accounts between two steps.

While the client runs a tool, a bridge conversation holds no process slot, so another request can
take the slot of its account and the tool's result then waits until that one is done. A new request
goes to such an account only when no other one is free. With every account in use the result still
waits in its account's line, and when that takes longer than the CLI's own time limit for a tool
call the CLI may give the call up. A `maxConcurrent` above the number of new conversations that run
at once keeps a slot for it.

Two Claude accounts and the API as one model, each account with a directory of its own that Claude
Code was signed in to once (`CLAUDE_CONFIG_DIR=<directory> claude`, then `/login`):

```json
{
  "adapters": {
    "claude-1": { "env": { "CLAUDE_CONFIG_DIR": "/path/to/account-1" }, "maxConcurrent": 1 },
    "claude-2": { "env": { "CLAUDE_CONFIG_DIR": "/path/to/account-2" }, "maxConcurrent": 1 },
    "claude-api": { "kind": "http", "wire": "anthropic", "baseUrl": "https://api.anthropic.com/v1", "apiKey": "{env:ANTHROPIC_API_KEY}" }
  },
  "aliases": {
    "claude-pool": ["claude-1/claude-opus-5-6", "claude-2/claude-opus-5-6", "claude-api/claude-opus-5-6"]
  },
  "aliasPolicy": { "claude-pool": { "allowExplicitOnly": true } },
  "routing": { "whenBusy": "next" },
  "limits": { "bridge": { "maxSessions": 2, "maxSessionsPerKey": 2 } }
}
```

The two account entries show only what differs: `keysmith add claude --as claude-1` writes the rest of
the `claude` profile into them. The profile is `explicitOnly`, hence `allowExplicitOnly`. Over the
MCP bridge one key has one open session unless `limits.bridge.maxSessionsPerKey` says more, and a new
one closes the old: set both limits (by hand, in the config file) to the number of tool conversations
that run at once. Past them the profile's `toolMode: "auto"` answers through EMULATE on an account; with
`toolMode: "mcp"` a full bridge is a failure of the account, and the request goes on to the API.

## Prompt caching (`promptCache`)

On an adapter whose wire is `anthropic`, `"promptCache": { "mode": "on", "ttl": "5m" }` makes keysmith put
`cache_control` on at most three places of a request that carries none of its own: the last tool, the last
system block, and the last block before the final turn. Text and order are never changed; a request that
already has a `cache_control` anywhere passes as it is. `mode`: `off` (default), `dry-run` (the body is
untouched, the plan is counted), `on`. `ttl`: `5m` (the field is left out) or `1h` (2x input price on the
write; pays back from the second read). `minTokens`: a prefix estimated shorter than this (taken from the model table in
`src/prompt-cache.js`, source and read date beside it; a model not in the table gets the largest minimum, and
`minTokens` overrides the table; about four characters a token) gets no mark.

An adapter on the `openai` wire (the OpenAI-compatible endpoint of Anthropic included) cannot carry
`cache_control`: keysmith warns on start and adds nothing. Switch its wire to `anthropic` to cache.
`keysmith usage` shows the share of input read from the cache and the saving at list price.

## Decision adapters (ollaya)

A `kind: "decision"` adapter (built-in profile `ollaya`, default `baseUrl`: `http://127.0.0.1:11435`, `apiKey: false`, `priority: 50`) exposes translation-free pass-through routes for local decision runtimes such as ollaya:

```json
{
  "kind": "decision",
  "baseUrl": "http://127.0.0.1:11435",
  "apiKey": false,
  "priority": 50,
  "models": ["laya-1", "clef-1"]
}
```

- **Endpoints**: `POST /v1/systemone` and `POST /v1/decisions` forward the raw request JSON bytes unchanged to `<baseUrl>/v1/systemone` or `<baseUrl>/v1/decisions` and return the upstream status, `content-type`, and body bytes untouched. `GET /v1/keysmith/decision/models` forwards to `<baseUrl>/v1/models` (or takes `?adapter=<id>` when multiple decision sources are enabled).
- **Model routing**: If a single decision source is enabled and its `models` list is empty, all decision requests route to it. When multiple decision sources are enabled, each must declare a distinct `models` list; requests whose `model` matches no unique owner return `400`.
- **Chat isolation**: Decision adapters never appear in `GET /v1/models`, `GET /v1/harnesses`, alias chains, virtual models, or chat failover, and `keysmith doctor` reports them without probing chat endpoints. Calling `/v1/chat/completions` with a decision adapter or one of its declared models returns `400` (`ollaya serves decisions, not chat completions; use /v1/decisions or /v1/systemone`).
- **Access control & metering**: Key scoping (`allow` / `deny`) and rate/daily limits (`perDay`, `perMinute`) apply to `/v1/systemone`, `/v1/decisions`, and `/v1/keysmith/decision/models`.
- **No translation, cache, retry, or guards**: Requests are not cached, retried, or failed over. Secret and PII guards do not inspect or rewrite decision payloads (masking a typed question changes its meaning); clients must mask sensitive text before calling keysmith. Usage logs record only measures (`ts`, `model`, `ms`, `status`, `httpStatus`, `via`, and `questions` count when `questions` is an array) — never request/response bodies, option text, or probabilities.
