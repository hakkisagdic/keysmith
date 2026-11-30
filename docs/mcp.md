# keysmith MCP Server

keysmith includes a local Model Context Protocol (MCP) server over **stdio JSON-RPC 2.0** (`stdin`/`stdout`, newline-delimited JSON) for inspecting and managing configured sources on **this Mac only**. There is no HTTP listener, no tunnel exposure, and no remote access.

## Command

```bash
keysmith mcp                 # run the stdio MCP server (used by MCP clients)
keysmith mcp --register      # register keysmith in supported local MCP clients
keysmith mcp --register --dry-run
keysmith mcp --setup         # print the manual mcpServers JSON snippet (writes nothing)
```

- Supported MCP protocol versions: `2024-11-05`, `2025-03-26`, `2025-06-18`, `2025-11-25` (negotiates the client's requested version when supported, otherwise `2025-11-25`).
- Server identity & capabilities: `serverInfo: { "name": "keysmith", "version": "0.1.0" }`, `capabilities: { "tools": { "listChanged": false } }`.
- JSON-RPC methods handled: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`.
- Reads config from `~/.config/keysmith/config.json` (`$KEYSMITH_CONFIG`), runtime/usage state from `~/.local/share/keysmith/` (`$KEYSMITH_DATA`), and recorded upstream rate-limit snapshots from `~/.polyctl/keysmith/ratelimits.json` (`$KEYSMITH_RATELIMITS_FILE`). Inspecting config never runs `{exec:…}` commands.

## Client registration (`--register` and `--setup`)

`keysmith mcp --register` writes to six clients (`claude-code`, `claude-desktop`, `cursor`, `gemini-cli`, `opencode`, and `codex-cli`), touching a client when its config file or parent folder exists and creating the client's config file when only its folder exists. Before modifying each existing file, it writes a mode-`0600` dated backup (`<file>.bak-<YYYYMMDD-HHMMSS>-mcp`). It resolves the Node binary with `stablePath(process.execPath)` (rewriting fnm multishell/default shims to `<fnm>/aliases/default/…` and Homebrew Cellar kegs to `…/opt/<formula>/…` so version upgrades do not break client configs) and atomically writes `"keysmith"` running `["/path/to/keysmith/src/cli.js", "mcp"]`. `keysmith mcp --setup` writes nothing: it only prints the manual JSON snippet (`command` and `args`) for adding the server by hand and exits `0`.

It inspects **only** these 6 clients, touching a client **only** when its config file or parent directory already exists:

| Client | Config file | Detection rule | Entry written |
|---|---|---|---|
| `claude-code` | `~/.claude.json` | `~/.claude.json` or `~/.claude/` exists | `mcpServers.keysmith = { command, args }` |
| `claude-desktop` | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS; `~/.config/Claude/claude_desktop_config.json` elsewhere) | file or parent dir exists | `mcpServers.keysmith = { command, args }` |
| `cursor` | `~/.cursor/mcp.json` | file or `~/.cursor/` exists | `mcpServers.keysmith = { command, args }` |
| `gemini-cli` | `~/.gemini/settings.json` | file or `~/.gemini/` exists | `mcpServers.keysmith = { command, args }` |
| `opencode` | `~/.config/opencode/opencode.json` | file or `~/.config/opencode/` exists | `mcp.keysmith = { type: "local", command: [command, ...args], enabled: true }` |
| `codex-cli` | `~/.codex/config.toml` | file or `~/.codex/` exists | `[mcp_servers.keysmith]` with `command` and `args` |

Registration guarantees:

- **Preserves existing configuration:** unrelated keys and existing MCP servers in JSON and TOML files are kept intact.
- **Idempotent:** if `keysmith` is already registered with the same `command` and `args`, no backup or write occurs (`= <client> (<file>): already registered`).
- **Backup-first atomic writes:** before modifying an existing config file, writes a mode-`0600` dated backup (`<file>.bak-<YYYYMMDD-HHMMSS>-mcp`, never overwriting an existing backup), then writes atomically via a mode-`0600` temp file and `rename`.
- **Safe skipping:** unreadable or malformed JSON files are skipped without echoing file contents (`! <client> (<file>): skipped — <reason>`).
- **Dry run & manual fallback:** `--dry-run` prints planned edits without writing; if none of the 6 client configs or directories exist, it writes nothing and prints a manual `mcpServers` JSON snippet.

## Tool conventions

- **Naming:** every tool is named `keysmith_<verb>`.
- **Annotations:**
  - Read-only tools advertise `{ "readOnlyHint": true, "destructiveHint": false }`.
  - All write tools and `keysmith_reload` advertise `{ "readOnlyHint": false, "destructiveHint": true }`.
- **Strict schemas:** every tool uses `type: "object"` with `additionalProperties: false`. Harness-injected `toolSummary` and `toolAction` arguments are stripped before dispatch unless declared on the tool schema.
- **Confirmation gate (`confirm: true`):** every writing/reload tool declares `confirm: { type: "boolean" }` and is checked centrally in `src/mcp.js` before its handler runs. Calling without `confirm: true` (omitted, `false`, `"true"`, or `1`) returns `isError: true` with `structuredContent: { ok: false, error: "confirmation_required", tool, message }`, leaving `config.json` untouched and creating no backup. Ask the user for confirmation first and pass `confirm: true` only after explicit approval.
- **Backup-first atomic config writes:** config-writing tools serialize through an in-process write queue, validate the updated adapter entry (`checkAdapter`), copy `config.json` to a mode-`0600` dated backup first (`config.json.bak-<YYYYMMDD-HHMMSS>-mcp`, or `-source` via `keysmith_source_add`, which also backs up an existing `catalogue.json`), and write through a mode-`0600` temp file + `rename`. No-op calls (`changed: false`) write nothing and create no backup (`backup: null`). Because adapter changes (adding, removing, enabling/disabling, or changing model lists) still require a restart — unlike `auth.keys`, `promptCache`, `creditGuardThreshold`, and `structuredOutput`, which reload automatically on the next request or on `SIGHUP` — successful MCP source mutations return `reloadRequired: true`; run `keysmith_reload` (with `confirm: true`) to restart the LaunchAgent.
- **Structured output:** every call returns both `content: [{ type: "text", text }]` (JSON text) and `structuredContent`.

## Read tools (`readOnlyHint: true`, `destructiveHint: false`)

### `keysmith_status`

Reports gateway launchd state, PID, port, `/healthz` check, and configured source counts.

- **Arguments:** `{}`
- **Returns:** `{ ok, configLoaded, configError?, running, pid, port, enabledSources, disabledSources, totalSources, launchd, healthz }`
  - `launchd`: `{ label: "dev.keysmith.gateway", state ("running" | "loaded" | "not_loaded" | "unsupported"), loaded, pid, tunnel: { label: "dev.keysmith.tunnel", loaded, pid } }`
  - `healthz`: when the gateway is running, probes `GET http://127.0.0.1:<port>/healthz` (`ok`, `reachable`, `httpStatus`, `uptimeSeconds?`, `adapters?`, `failedToLoad?`, `aliasWarnings?`, `error?`); when not running, skips network probes (`ok: false, reachable: false, httpStatus: null, reason: "not_running"`).

### `keysmith_sources`

Lists configured sources with non-secret metadata, key reference kind, and Keychain presence, plus built-in free-tier profiles.

- **Arguments:** `{ includeDisabled?: boolean }` (default `true`)
- **Returns:** `{ ok, configLoaded, sources, profiles }`
  - Each `sources[]` item: `{ id, kind ("http" | "cli"), wire, baseUrl, disabled, explicitOnly, modelsOnly, freeOnly, modelCount, keyRefType ("exec" | "json" | "file" | "dotenv" | "env" | "literal" | "none"), keychainExists ("yes" | "no") }`
  - `baseUrl` strips embedded credentials, query strings, and hashes, and redacts Cloudflare `/accounts/<id>` path segments.
  - `keychainExists` queries Keychain item attributes only (`security find-generic-password` without `-w`) and never reads secret values.
  - `profiles[]`: `{ id, attached, freeOnly, note? }` for `tokenrouter`, `groq`, `mistral`, and `cloudflare`.

### `keysmith_source_models`

Inspects one source's configured models, approval flags, and difference against the cached discovered free list.

- **Arguments:** `{ source: string }` (`required: ["source"]`)
- **Returns:** `{ ok, source, kind, enforced, modelsOnly, freeOnly, note?, configuredModels, models, discovery }`
  - `enforced`: `true` for `http` sources with `modelsOnly: true` or `freeOnly: true`; `false` for unconstrained `http` sources and for all `cli` sources. For `cli` sources, `modelsOnly`, `freeOnly`, and `models[].approved` are always `false`, `models[].status` is `"not_enforced"`, and `note` states clearly that approved model lists are not enforced for CLI sources.
  - `models[]`: `{ id, approved (enforced && modelsOnly && configured), status ("approved" | "unapproved" | "not_enforced"), configured, discoveredFree (boolean | null) }`
  - `discovery`: `{ available, message, discoveredFree, diff: { onlyInDiscovered, onlyInModels } }` comparing `configuredModels` with `<dataDir>/discovered/<source>.json` (populated by `keysmith discover` when `discovery.enabled` is true).

### `keysmith_test`

Runs a non-destructive health check on a single configured source without reading or returning HTTP bodies or sending paid model requests.

- **Arguments:** `{ source: string }` (`required: ["source"]`)
- **Returns:** `{ ok, source, kind, status, httpStatus, latencyMs, disabled?, error? }`
  - For `cli` sources: checks `PATH` for the configured binary (`status: "ok" | "binary_missing"`).
  - For `http` sources: resolves credentials, picks the cheap `GET` health endpoint (`healthPath` override > `health` config > built-in profile health path such as Cloudflare's `/client/v4/accounts/<account>/tokens/verify` > `/models` fallback, or `/api/traycer/models` for `wire: "traycer"`), waits at most 15 s by default, immediately cancels the response stream (`res.body?.cancel?.()`) without reading or returning any body, and reports latency plus classified status (`"ok"`, `"unauthorized"`, `"no_such_endpoint"`, `"no_models_endpoint"`, `"rate_limited"`, `"http_error"`, `"timeout"`, `"unreachable"`, `"missing_credentials"`, `"invalid_credentials"`, `"invalid_config"`, `"disabled"`).

### `keysmith_usage`

Reports per-source requests, token counts, spend, remaining headroom to configured `limits.spend` caps, and recorded upstream `x-ratelimit-*` snapshots (read-only from `$KEYSMITH_RATELIMITS_FILE` / `~/.polyctl/keysmith/ratelimits.json`, never making upstream requests).

- **Arguments:** `{ source?: string, since?: string, until?: string, hours?: number }`
- **Returns:** `{ ok, since, until, totals: { requests, failures, refused, tokens, spendUsd, listUsd }, sources, limits, readErrors? }`
  - Each `sources[]` item: `{ id, requests, failures, refused, tokens: { input, output, cacheRead, cacheWrite, total } | null, spendUsd, listUsd, remainingHeadroomUsd, spendCap, limits }`
  - `limits`: map of `{ [sourceId]: { source, model?, captured_at, limit_requests, remaining_requests, reset_requests, limit_tokens, remaining_tokens, reset_tokens, raw_headers } }` (each `sources[].limits` is that source's entry or `null`).
  - Matches `limits.spend` caps by adapter id and credential `account`, selecting the tightest remaining headroom (`remainingHeadroomUsd`) and reporting `{ scope, capUsd, spentUsd, remainingUsd, exceeded, month?, resetAt?, window?, windowStatus?, error? }` in `spendCap`.

### `keysmith_approved`

Returns approved models (`modelsOnly: true` HTTP sources) and pending "free flag changed" catalogue review entries for HTTP sources.

- **Arguments:** `{ source?: string }`
- **Returns:** `{ ok, configLoaded, approved, unenforcedCliSources?, kind?, enforced?, note, pending }`
  - `approved`: `{ [source]: string[] }` mapping for HTTP sources with `modelsOnly: true` (CLI sources are never included in `approved` and never report `approved: true` or `enforced: true`).
  - `unenforcedCliSources`: array of configured CLI source ids (present when CLI sources match), plus `kind: "cli"` and `enforced: false` when filtered to a CLI source.
  - `note`: states clearly that approved model lists are enforced only on HTTP sources and the list is not enforced for CLI sources.
  - `pending`: array of `{ source, model, oldFree, newFree }` entries for HTTP sources derived from `catalogue.json`, cached `<dataDir>/discovered/<source>.json`, and configured model baselines.

## Write & reload tools (`readOnlyHint: false`, `destructiveHint: true`, all require `confirm: true`)

### `keysmith_source_add`

Attaches a built-in source profile (`tokenrouter`, `groq`, `mistral`, `cloudflare`) using Keychain service/account **names** only (never a key value).

- **Prerequisite:** store the API key in macOS Keychain first from your terminal:
  ```bash
  security add-generic-password -s groq-api -a keysmith -w
  ```
- **Arguments:** `{ profile: string, keyRef: string, keyAccount?: string, as?: string, models?: string[], accountId?: string, force?: boolean, confirm: true }` (`required: ["profile", "keyRef"]`)
  - `profile`: built-in profile name (must match `^[A-Za-z][A-Za-z0-9_-]*$`; invalid names such as dotted or path-like strings are refused up front with `invalid profile name "<profile>"`).
  - `keyRef`: Keychain service name (`-s`, cannot start with `-`), never a key value or `{…}` reference.
  - `keyAccount`: Keychain account name (`-a`, cannot start with `-`, defaults to `"keysmith"`).
  - `as`: custom adapter id (must match `^[A-Za-z][A-Za-z0-9_-]*$`; defaults to `profile`).
  - `models`: initial model ids to allow (must not contain whitespace or commas). For non-`freeOnly` profiles (`groq`, `mistral`, `cloudflare`), omitting `models` selects a default small chat model from the provider's `/models` endpoint.
  - `accountId`: 32-hex Cloudflare account id (required only for `cloudflare`; never echoed back).
  - `force`: overwrite an existing source entry with the same id.
- **Safety & behavior:** refuses requests carrying raw secret fields (`apiKey`, `key`, `secret`, `keyValue`) or secret-shaped / `{…}` values in `keyRef`/`keyAccount`; verifies the Keychain item exists before modifying anything; registers any resolved Keychain secret with `redact.js` and output scrubbing; writes `apiKey` as `{exec:/usr/bin/security find-generic-password -s <service> -a <account> -w}` with `explicitOnly: true`, `freeOnly: true` (`tokenrouter`) or `modelsOnly: true` (named-model profiles), enables `discovery.enabled`, updates `catalogue.json` and `config.json` with `0600` backups, and returns `{ ok, changed: true, source, profile, disabled, explicitOnly, freeOnly, modelsOnly, models, keyRefType: "exec", catalogueUpdated: true, backup, reloadRequired: true, note? }`.

### `keysmith_source_enable` / `keysmith_source_disable`

Enables (`disabled: false`) or disables (`disabled: true`) an attached source with a backup-first atomic write, preserving its key reference and all other adapter fields.

- **Arguments:** `{ source: string, confirm: true }` (`required: ["source"]`; `source` must match `^[A-Za-z][A-Za-z0-9_-]*$`)
- **Restrictions:** `keysmith_source_enable` refuses sources marked `unsafeTools: true`.
- **Returns:** `{ ok, changed, source, field: "disabled", previousDisabled, disabled, backup, reloadRequired }`

### `keysmith_source_set_models`

Replaces an attached HTTP source's `models` list while keeping `modelsOnly: true`.

- **Arguments:** `{ source: string, models: string[], confirm: true }` (`required: ["source", "models"]`; `source` must match `^[A-Za-z][A-Za-z0-9_-]*$`, and model ids must not contain whitespace or commas)
- **Restrictions:** refuses `cli` sources even with `confirm: true` (`"approved model lists are not enforced for CLI sources; enforcement applies only to HTTP sources"`), leaving config untouched.
- **Behavior:** deduplicates model ids and preserves per-model metadata objects when `models` was configured as an object or array of `{ id, … }` objects.
- **Returns:** `{ ok, changed, source, modelsOnly: true, previousModels, models, added, removed, backup, reloadRequired }`

### `keysmith_model_approve` / `keysmith_model_revoke`

Adds (`keysmith_model_approve`) or removes (`keysmith_model_revoke`) a single model id on an attached HTTP source while keeping `modelsOnly: true`.

- **Arguments:** `{ source: string, model: string, confirm: true }` (`required: ["source", "model"]`; `source` must match `^[A-Za-z][A-Za-z0-9_-]*$`, and `model` must not contain whitespace or commas)
- **Restrictions:** refuses `cli` sources even with `confirm: true` (`"approved model lists are not enforced for CLI sources; enforcement applies only to HTTP sources"`), leaving config untouched. `keysmith batch submit` (the owner-run batch command on the anthropic wire) does not check approved lists.
- **Behavior:** `keysmith_model_approve` also updates a configured `catalogue.json` (with a mode-`0600` backup first) and labels the approved model with `tier: "free"` in the catalogue for every HTTP source (a label used in usage rows, not a price, as well as for `keysmith_approved` pending-diff tracking); if the catalogue write fails after `config.json` was updated, it returns an error naming the `config.json` backup file.
- **Returns:** `{ ok, changed, source, model, approved, modelsOnly, models, backup, reloadRequired }`

### `keysmith_reload`

Validates config, restarts the macOS `launchd` gateway LaunchAgent (`dev.keysmith.gateway`), refuses if requests are in flight unless `force: true`, and waits for `/healthz`.

- **Arguments:** `{ force?: boolean, confirm: true }`
- **Prerequisites:** macOS with `~/Library/LaunchAgents/dev.keysmith.gateway.plist` installed (`keysmith install-service`).
- **Behavior:** validates the config with `loadConfig({ mint: false })` before touching `launchd`; checks active in-flight requests (via `/healthz` or gateway child process count) and refuses without restarting when `inFlight > 0` unless `force: true` is passed; runs `launchctl bootout` followed by `launchctl bootstrap` (retrying while launchd releases the old process), and polls `GET /healthz` until `ok: true` (up to 15 s).
- **Returns:** `{ ok, restarted, label: "dev.keysmith.gateway", previousPid, pid, pidChanged, port, healthzStatus, healthz, latencyMs, inFlight, inFlightWarning, enabledSources, disabledSources, totalSources }`
- **Test hooks (stdio startup environment overrides):** for isolated end-to-end stdio testing without touching real `launchd` or a live gateway, the MCP server reads these variables at startup:
  - `KEYSMITH_MCP_LAUNCHCTL`: path/command invoked in place of `launchctl`.
  - `KEYSMITH_MCP_GATEWAY_URL`: base URL probed for `/healthz` instead of `http://127.0.0.1:<port>`.
  - `KEYSMITH_MCP_PLIST`: path to the gateway LaunchAgent plist instead of `~/Library/LaunchAgents/dev.keysmith.gateway.plist`.

## Never returned

Every tool response and error message passes through `redactMcpValue` / `redactMcpText` (`src/mcp.js`) and `src/redact.js` (`redactSecrets`). The MCP server never returns:

- **Key values:** minted gateway keys (`ks_…`), upstream API keys, `Bearer` tokens, auth headers (`Authorization`, `x-api-key`, `x-goog-api-key`, etc.), or secret `env` values (including 12+ character fragments of configured secrets).
- **Secret reference interiors:** `{exec:…}`, `{json:…}`, `{file:…}`, and `{dotenv:…}` are masked to `{exec:[redacted]}`, `{json:[redacted]}`, `{file:[redacted]}`, `{dotenv:[redacted]}` — Keychain service/account names, file paths, and JSON/dotenv keys inside references are never returned (`{env:VAR}` variable names are not secrets).
- **`auth.keys[].key`:** redacted to `ks_Q…35 fp:…` via `redactKey`.
- **Cloudflare account ID:** `accountId` / `account_id` fields and `/accounts/<32-hex>` URL segments are replaced with `[redacted]`.
- **`workspaceFiles` content:** file names are preserved while contents are replaced with `[redacted]` and scrubbed verbatim.
- **Request and response bodies:** `keysmith_test` cancels the HTTP response stream unread, and `requestBody` / `responseBody` / `reqBody` / `resBody` / `rawBody` / `body` values (or inline fragments in error strings) are replaced with `[redacted]`.
- **Backup directory paths in write/reload responses:** `backup` reports only the backup filename (basename), and home/config/data directory prefixes are shortened.

## Non-goals

- No web UI.
- No remote access (stdio on this Mac only; never served over TCP or a Cloudflare tunnel).
- No key generation and no provider signup.
- No new admin HTTP API.
- No management of `aliases`, `virtualModels`, `tunnel`, or `auth.keys` (manage those with the `keysmith` CLI).
