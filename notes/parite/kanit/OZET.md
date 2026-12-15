# Kanıt TSV özeti (FAB-5259, okuma için; TSV'ler okuma farkında yok)

Okuyucu: rapordaki sayılar bu özetle tutuyor mu? Kapı: `cd notes/parite/kanit && shasum -a 256 -c tsv.sha256`.
Üretim: raporun 'Testler', 'Duman denemesi' ve 'Gerçek kullanım' maddelerindeki komutlar (kullanim-cikti.tsv: `kanit/kullanim_olc.sh usage`).

## cli-dene.tsv
satır: 45, sha256: cf679a945ad62727db983707276a198610c421f794ce5be6c40ec0af303a92b8

```
1: 0	--version	0.1.2
3: 0	adapters	attached:
4: 0	add ollama	added adapter "ollama" (http) → ~/cfg/config.json
6: 0	set ollama	ollama  http · built-in profile "ollama"
8: 0	upgrade	ollama ← "ollama": up to date
10: 0	enable google	set google.disabled → ~/cfg/config.json
11: 0	vision ollama on	set ollama.vision → ~/cfg/config.json
12: 0	tools ollama off	set ollama.toolMode → ~/cfg/config.json
15: 0	route explain local-triage Explain TCP and UDP	alias:         local-triage
17: 0	status	process : not running
20: 0	usage --by adapter --format json	{
23: 0	usage --tail 5 --status ok	requests: 1 (0 failed) · tokens: 0 in / 0 out / 0 cache read / 0 cache write · metered: $0.00 · list-equiv: $0
29: 0	source list	kilo-gateway  named models  note: paid, metered; capped at 25 USD a month by default; the organization header
31: 0	spend set ollama 5	  backup ~/cfg/config.json.bak-20261215-025040-config
32: 0	spend clear ollama	  backup ~/cfg/config.json.bak-20261215-025040-config-1
34: 0	key add parite --deny google --per-day 10	ks_8…35 fp:c9d9deb6
38: 1	batch status	keysmith: batch is off (set "batch": { "enabled": true } in the config)
39: 0	tunnel status	{
40: 0	install-service --dry-run	no named tunnel configured — installing the gateway agent only.
44: 0	remove google	removed "google"
```

## serve-dene.tsv
satır: 34, sha256: 338021515ec450a489ae70f9283b860dd3e56b71a2c9dbc17681e597f722d237

```
1: 200	GET /healthz	keyless probe
2: 401	GET /v1/models (no key)	must be 401
6: 200	GET /v1/keysmith/routes	routes
8: 200	GET /v1/keysmith/metrics	prometheus
11: 200	POST /v1/chat/completions	chat again (exact cache) cache=hit
12: 200	POST /v1/chat/completions	alias, streamed
13: 200	POST /v1/chat/completions	virtual model auto/text
15: 200	POST /v1/messages	anthropic face
16: 400	POST /v1/messages/count_tokens	count_tokens (no anthropic leg here)
17: 200	POST /v1/responses	responses face
18: 200	POST /v1/embeddings	embeddings
19: 503	POST /v1/decisions	decision (no ollaya attached)
21: 401	GET /status (no cookie)	login form
22: 401	GET /ui (loopback)	panel
23: 404	GET /ui (tunnelled)	must be refused
25: row chat ok cache=hit
26: row chat ok stream
27: row ok virtual
29: row chat ok so=healed
30: row messages ok
```

## test-sonuc.tsv
satır: 125, sha256: 711d632a7e161fbf48dbf94dce32d974857eb95d74894054d6b1165adeb86604

```
2: 1	50	test/agents.test.js	57	1
5: 0	0	test/batch-review.test.js	2	0
13: 0	0	test/catalogue-slice1.test.js	4	0
19: 0	3	test/claude-subscription-env.test.js	6	0
24: 0	8	test/cli-usage.test.js	20	0
31: 0	4	test/discover.test.js	6	0
35: 0	1	test/error-shape.test.js	5	0
42: 0	0	test/harness-profiles.test.js	5	0
44: 0	6	test/http-adapter-timeout.test.js	9	0
48: 0	3	test/key-limits.test.js	7	0
55: 0	2	test/kilo-gateway.test.js	7	0
62: 0	0	test/mcp-usage-daily.test.js	2	0
70: 0	2	test/pii-guard-server.test.js	9	0
76: 0	0	test/prompt-cache-reload.test.js	2	0
90: 0	1	test/service-reload.test.js	5	0
93: 0	0	test/spend-reload.test.js	4	0
97: 0	0	test/structured-output.test.js	7	0
100: 0	9	test/tools-emulate.test.js	21	0
103: 0	1	test/tools-model.test.js	14	0
123: 0	17	test/wire-conformance-recheck.test.js	123	0
```

