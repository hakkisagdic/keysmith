#!/bin/sh
# Starts a throwaway keysmith gateway (temp HOME, port 18787) with one local adapter (Ollama on loopback,
# no key, no quota), calls each route once and prints: HTTP status, route, a short non-secret note.
# The gateway key lives only in the temp config and in a shell variable; it is never printed.
# The gateway's PID is recorded and only that PID is stopped. Run from the repo root.
REPO=$(pwd)
H=$(mktemp -d "${TMPDIR:-/tmp}/ks-srv.XXXXXX") || exit 9
unset GOOGLE_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY
export HOME="$H" KEYSMITH_CONFIG="$H/cfg/config.json" KEYSMITH_DATA="$H/data" KEYSMITH_KEYFLIP_URL="http://127.0.0.1:9"
P=18787
M=${OLLAMA_MODEL:-qwen2.5:0.5b}
ks() { (cd "$H" && node "$REPO/src/cli.js" "$@" < /dev/null); }
ks init > /dev/null 2>&1 && ks add ollama > /dev/null 2>&1 || { echo "setup failed"; exit 9; }
node -e '
const fs=require("fs");const p=process.env.KEYSMITH_CONFIG;const c=JSON.parse(fs.readFileSync(p,"utf8"));const m=process.argv[1];
c.port=Number(process.argv[2]);
c.aliases={cheap:["ollama/"+m]};
c.virtualModels={"auto/text":{classifier:"ollama/"+m,tiers:{simple:["ollama/"+m],medium:["ollama/"+m],complex:["ollama/"+m]}}};
c.cache={enabled:true,ttlSeconds:600,maxEntries:50};
c.structuredOutput={mode:"heal"};
c.guard={secrets:"mask",pii:"mask",injection:"log"};
fs.writeFileSync(p,JSON.stringify(c,null,2),{mode:0o600});' "$M" "$P"
(cd "$H" && exec node "$REPO/src/cli.js" serve --port "$P" > "$H/serve.log" 2>&1) &
PID=$!
echo "$PID" > "$H/serve.pid"
i=0; until curl -s -m 1 "http://127.0.0.1:$P/healthz" > /dev/null 2>&1; do i=$((i+1)); [ $i -gt 40 ] && break; sleep 0.5; done
KEY=$(node -e 'const c=require(process.env.KEYSMITH_CONFIG);const k=c.auth.keys[0];process.stdout.write(typeof k==="string"?k:k.key)')
B="http://127.0.0.1:$P"
call() { # method path body note
  code=$(curl -s -m 120 -o "$H/out.json" -w '%{http_code}' -X "$1" "$B$2" -H "authorization: Bearer $KEY" -H 'content-type: application/json' ${3:+-d "$3"} -D "$H/hdr.txt")
  cache=$(grep -i '^x-keysmith-cache:' "$H/hdr.txt" | tr -d '\r' | cut -d' ' -f2)
  printf '%s\t%s %s\t%s%s\n' "$code" "$1" "$2" "$4" "${cache:+ cache=$cache}"
}
call GET /healthz "" "keyless probe"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$B/v1/models"); printf '%s\tGET /v1/models (no key)\tmust be 401\n' "$code"
call GET /v1/models "" "catalogue"
call GET /.well-known/uhp "" "uhp discovery"
call GET /v1/harnesses "" "uhp harnesses"
call GET /v1/keysmith/routes "" "routes"
call GET /v1/keysmith/usage "" "usage stats"
call GET /v1/keysmith/metrics "" "prometheus"
call GET /v1/keysmith/breakers "" "breakers"
call POST /v1/chat/completions "{\"model\":\"ollama/$M\",\"temperature\":0,\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"Say OK\"}]}" "chat"
call POST /v1/chat/completions "{\"model\":\"ollama/$M\",\"temperature\":0,\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"Say OK\"}]}" "chat again (exact cache)"
call POST /v1/chat/completions "{\"model\":\"cheap\",\"max_tokens\":8,\"stream\":true,\"messages\":[{\"role\":\"user\",\"content\":\"Say OK\"}]}" "alias, streamed"
call POST /v1/chat/completions "{\"model\":\"auto/text\",\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"Say OK\"}]}" "virtual model auto/text"
call POST /v1/chat/completions "{\"model\":\"ollama/$M\",\"max_tokens\":40,\"response_format\":{\"type\":\"json_object\"},\"messages\":[{\"role\":\"user\",\"content\":\"Give a JSON object with key ok set to true\"}]}" "structured output heal"
call POST /v1/messages "{\"model\":\"ollama/$M\",\"max_tokens\":8,\"messages\":[{\"role\":\"user\",\"content\":\"Say OK\"}]}" "anthropic face"
call POST /v1/messages/count_tokens "{\"model\":\"ollama/$M\",\"messages\":[{\"role\":\"user\",\"content\":\"Say OK\"}]}" "count_tokens (no anthropic leg here)"
call POST /v1/responses "{\"model\":\"ollama/$M\",\"max_output_tokens\":16,\"input\":\"Say OK\"}" "responses face"
call POST /v1/embeddings "{\"model\":\"ollama/bge-m3\",\"input\":\"hello\"}" "embeddings"
call POST /v1/decisions "{\"model\":\"ollaya/x\",\"questions\":[]}" "decision (no ollaya attached)"
call GET /v1/keysmith/decision/models "" "decision models (no ollaya)"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$B/status"); printf '%s\tGET /status (no cookie)\tlogin form\n' "$code"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$B/ui"); printf '%s\tGET /ui (loopback)\tpanel\n' "$code"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H 'cf-connecting-ip: 203.0.113.9' "$B/ui"); printf '%s\tGET /ui (tunnelled)\tmust be refused\n' "$code"
sleep 1
node -e '
const fs=require("fs");const rows=fs.readFileSync(process.env.KEYSMITH_DATA+"/usage.jsonl","utf8").trim().split("\n").map(JSON.parse);
for(const r of rows) console.log(["row",r.face,r.status,r.virtual?"virtual":"",r.cache?"cache="+r.cache:"",r.structuredOutput?"so="+r.structuredOutput:"",r.stream?"stream":""].filter(Boolean).join(" "));'
kill "$PID" 2>/dev/null
wait "$PID" 2>/dev/null
echo "stopped pid (own) rc=$?"
