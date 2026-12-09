# Optional Isolated LiteLLM Upstream (`litellm`)

keysmith already implements its own response caching, secret/PII/prompt-injection guards, spend caps, and key scoping. LiteLLM is **not** installed or run by default; this document covers setting it up as an isolated, optional loopback upstream on `127.0.0.1:4000` to evaluate:

1. Provider families keysmith does not natively sign (for example AWS Bedrock, Azure OpenAI, or Google Vertex AI with service-account / SigV4 auth).
2. Observability callbacks, if ever needed later.

**Non-goals and isolation boundaries:**

- **No 9router, no OmniRoute.** Neither is added or supported.
- **Loopback only.** keysmith refuses any non-loopback `baseUrl` for the `litellm` profile at both `keysmith set` / `keysmith add` time and gateway load time (`127.0.0.1`, `localhost`, or `::1` only).
- **Explicit-only.** `litellm` is never placed in any alias chain (`explicitOnly: true`). Requests reach it only when named explicitly as `litellm/<model>`.
- **Single-purpose credentials.** LiteLLM does **not** hold your other provider keys. Its process environment contains only `LITELLM_MASTER_KEY` (and, in Phase 2, the single provider credential currently under trial).
- **Reference-only key in keysmith.** keysmith refuses any literal `apiKey` on `litellm`; it stores only a Keychain `{exec:...}` or `{file:...}` reference.
- **No `launchd` job.** The trial proxy is started manually in a controlled terminal and stopped via its PID file when the trial ends.

---

## 1. Isolated `uv` virtual environment (pinned version + hashes, no Docker)

Install into a dedicated directory using [`uv`](https://docs.astral.sh/uv/) with hash-verified lockfile installation. Do not install LiteLLM globally and do not run Docker for this trial.

Choose an exact, audited release of `litellm[proxy]` (avoid compromised historical PyPI releases such as `1.82.7`, `1.82.8`, and `1.107.0`). For example, replace `<PINNED_VERSION>` with the verified version you choose (for example `1.83.0` or newer audited release):

```bash
mkdir -p ~/.local/share/keysmith/litellm-trial
cd ~/.local/share/keysmith/litellm-trial

uv venv .venv --python 3.12

cat > requirements.in <<'EOF'
litellm[proxy]==<PINNED_VERSION>
EOF

uv pip compile requirements.in --generate-hashes -o requirements.lock
uv pip install --python .venv/bin/python --require-hashes -r requirements.lock
```

Inspect `requirements.lock` before installing if you want to audit transitive wheels and sha256 digests.

---

## 2. Master key in macOS Keychain (or `0600` file)

Generate a random master key and store it in macOS Keychain so it never appears in `config.json`, `litellm-config.yaml`, or shell history:

```bash
# Option A (recommended): macOS Keychain item `keysmith-litellm-master`
printf 'sk-litellm-%s' "$(openssl rand -hex 24)" | \
  security add-generic-password -U -s keysmith-litellm-master -a keysmith -w "$(cat)"
```

Alternatively, if you prefer a `0600` secret file instead of Keychain:

```bash
# Option B: chmod 0600 file
umask 077
printf 'sk-litellm-%s\n' "$(openssl rand -hex 24)" > ~/.config/keysmith/litellm-master.key
chmod 600 ~/.config/keysmith/litellm-master.key
```

---

## 3. Proxy configuration (`examples/litellm-config.yaml`)

Copy [`examples/litellm-config.yaml`](../examples/litellm-config.yaml) into the trial directory:

```bash
cp /path/to/keysmith/examples/litellm-config.yaml \
  ~/.local/share/keysmith/litellm-trial/litellm-config.yaml
```

The example config enforces the self-hosted isolation defaults explicitly:

- **No database:** `database_url` is omitted (`disable_spend_logs: true`, `disable_error_logs: true`, `allow_requests_on_db_unavailable: true`).
- **No callbacks:** `callbacks: []`, `success_callback: []`, `failure_callback: []`.
- **Telemetry off:** `telemetry: false` in `litellm_settings` (paired with `LITELLM_TELEMETRY_DISABLED=True` in the process environment) and `turn_off_message_logging: true`.
- **Master key from env:** `master_key: os.environ/LITELLM_MASTER_KEY`.
- **Phase 1 model:** routes `ollama/*` to `ollama_chat/*` on `http://127.0.0.1:11434` with no provider keys.

---

## 4. Start, PID file, and stop (no `launchd`)

Start LiteLLM bound strictly to `127.0.0.1:4000` with a minimal environment (`env -i`) holding only `LITELLM_MASTER_KEY` and `LITELLM_TELEMETRY_DISABLED=True`, and record its PID:

```bash
TRIAL_DIR=~/.local/share/keysmith/litellm-trial
MASTER_KEY="$(security find-generic-password -s keysmith-litellm-master -a keysmith -w)"

env -i \
  HOME="$HOME" \
  PATH="$TRIAL_DIR/.venv/bin:/usr/bin:/bin" \
  LITELLM_MASTER_KEY="$MASTER_KEY" \
  LITELLM_TELEMETRY_DISABLED="True" \
  "$TRIAL_DIR/.venv/bin/litellm" \
  --config "$TRIAL_DIR/litellm-config.yaml" \
  --host 127.0.0.1 \
  --port 4000 \
  >"$TRIAL_DIR/litellm.log" 2>&1 &

echo $! > "$TRIAL_DIR/litellm.pid"
unset MASTER_KEY
```

Confirm it is listening only on loopback:

```bash
lsof -nP -iTCP:4000 -sTCP:LISTEN
```

### Stop command

Never kill processes by name or pattern. Verify the recorded PID and stop only that process:

```bash
TRIAL_DIR=~/.local/share/keysmith/litellm-trial
PID="$(cat "$TRIAL_DIR/litellm.pid")"
ps -p "$PID" -o command=
kill -TERM "$PID"
rm -f "$TRIAL_DIR/litellm.pid"
```

Verify nothing remains listening on port `4000` (`lsof -nP -iTCP:4000 -sTCP:LISTEN` returns empty):

```bash
lsof -nP -iTCP:4000 -sTCP:LISTEN
```

---

## 5. Enable in keysmith and verify (K1–K4)

Enable the `litellm` source in keysmith:

```bash
# Using the default Keychain service (keysmith-litellm-master):
keysmith source enable litellm

# Or a custom Keychain service / secret file:
# keysmith source enable litellm --key-ref <service>
# keysmith source enable litellm --key-file ~/.config/keysmith/litellm-master.key
```

Restart keysmith so the running gateway loads the new adapter (`keysmith stop && keysmith start`).

Verify the acceptance checks:

1. **K1 (explicit-only, out of aliases):**
   ```bash
   keysmith adapters    # lists litellm with "explicit-only"
   keysmith alias       # litellm appears in no alias chain
   ```
2. **K2 (non-loopback rejected):**
   ```bash
   keysmith set litellm baseUrl http://10.0.0.5:4000/v1
   # exits non-zero; config.json is unchanged
   ```
3. **K3 (chat and usage attribution):**
   ```bash
   keysmith chat litellm/ollama/<model> "merhaba"
   keysmith usage --tail 5
   ```
4. **K4 (clean teardown):**
   Stop the LiteLLM PID as shown in Section 4 and verify:
   ```bash
   lsof -nP -iTCP:4000 -sTCP:LISTEN
   ```
   returns empty.

When finished with the trial (or to remove the adapter):

```bash
keysmith source disable litellm
```

If you keep `litellm` enabled after the trial for a specific provider, set `costBasis` to match that provider:

```bash
keysmith set litellm costBasis metered       # or subscription
```

---

## 6. Post-landing trial procedure (admin)

1. **Phase 1 — Local Ollama only (keyless):**
   Run with `ollama/<model>` only (`env -i` with `LITELLM_MASTER_KEY` and `LITELLM_TELEMETRY_DISABLED=True`, no cloud keys).
2. **Phase 2 — Single owner-selected provider (optional):**
   If the owner selects one provider family not in keysmith (e.g. Bedrock, Azure, or Vertex), add only that single model entry to `litellm-config.yaml` and pass only that provider's credentials in the `env -i` command.
3. **Measurements to record:**
   - **Added latency:** compare `keysmith chat litellm/ollama/<model> "merhaba"` against direct `keysmith chat ollama/<model> "merhaba"`.
   - **Token & cost accuracy:** inspect `keysmith usage --tail 5 --format json` for `adapter: "litellm"`, `usage.input`, `usage.output`, and `cost`.
   - **Disk footprint:** inspect files created or modified by LiteLLM inside `~/.local/share/keysmith/litellm-trial` and `$HOME` during the trial.
