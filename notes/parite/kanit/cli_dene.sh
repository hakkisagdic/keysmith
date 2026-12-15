#!/bin/sh
# Tries every keysmith CLI command once in a throwaway HOME (never the real config, data, launchd or Keychain).
# Prints one line per command: exit code, command, the first output line with key-shaped text masked.
# keyflip is pointed at a closed loopback port so `quota` shows its "keyflipd down" path and reads no real panel.
# Run from the repo root: sh notes/parite/kanit/cli_dene.sh
REPO=$(pwd)
H=$(mktemp -d "${TMPDIR:-/tmp}/ks-cli.XXXXXX") || exit 9
unset GOOGLE_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY
export HOME="$H" KEYSMITH_CONFIG="$H/cfg/config.json" KEYSMITH_DATA="$H/data" KEYSMITH_KEYFLIP_URL="http://127.0.0.1:9"
mask() { sed -E 's/ks_[A-Za-z0-9_-]{6,}/ks_<masked>/g; s/(sk|AIza)[A-Za-z0-9_-]{10,}/<masked>/g' ; }
run() {
  out=$(cd "$H" && node "$REPO/src/cli.js" "$@" < /dev/null 2>&1)
  rc=$?
  first=$(printf '%s\n' "$out" | grep -v '^\s*$' | head -1 | cut -c1-110 | mask | sed 's/[[:space:]]*$//')
  printf '%s\t%s\t%s\n' "$rc" "$*" "$first"
}
run --version
run init
run adapters
run add ollama
run add google
run set ollama
run set ollama timeoutMs 60000
run upgrade
run disable google
run enable google
run vision ollama on
run tools ollama off
run alias local-triage ollama/qwen2.5:0.5b --local-only
run alias
run route explain local-triage "Explain TCP and UDP"
run models
run status
run ui --json
run usage
run usage --by adapter --format json
run usage record --source qoder --model m --requests 1 --id r1
run usage record --source qoder --model m --requests 1 --id r1
run usage --tail 5 --status ok
run quota --json
run price list
run price set 'ollama/*' --input 0 --output 0 --cache-read 0 --cache-write-5m 0 --dry-run
run config get port
run config set discovery.enabled true --dry-run
run source list
run spend list
run spend set ollama 5
run spend clear ollama
run key list
run key add parite --deny google --per-day 10
run key who-can google
run key usage fp:00000000 --json
run discover ollama
run batch status
run tunnel status
run install-service --dry-run
run scrub-logs
run doctor
run mcp --setup
run remove google
run stop
