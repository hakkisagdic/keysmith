# keysmith parite raporu: her özellik, testi, gerçek kullanımı, durumu ve öneri (FAB-5259)

Repo: ~/Projects/keysmith
Lands on: none
Class: 2
Gate: python3 -I ~/.polyctl/admin/team/s2/cmd-deepseek/parite_denet.py notes/parite/20261215-keysmith-parite.md

Tarih: 15 Aralık 2026. Taban: origin/main 22d621e (dal is/20261215-keysmith-parite, main ile aynı).
Persona: parite-testcisi (bu turda yalnız ölçüm ve rapor; ürün, test ve yapılandırma dosyası değişmedi).

## Özet

Envanter 107 satır: 32 CLI komutu, 14 MCP aracı, 16 ağ geçidi rotası (grup), 34 ayar/davranış özelliği,
6 zamanlı iş, 5 belge, yapılandırma ve test bulgusu. Durumlara göre:

| Durum | Satır |
|---|---|
| çalışıyor | 99 |
| bozuk | 4 |
| kullanılmıyor | 2 |
| eksik | 1 |
| denenmedi | 1 |

Testler: 124 test dosyası tek tek, sırayla (eşzamanlılık 1, `nice 19`, geçici HOME) koşuldu: 1592 testten 1587 geçti,
5 kırmızı (`agents` 1, `tools-responses` 4). Beşinin kökü aynı: ortamda `XDG_DATA_HOME` tanımlıyken kırmızı, tanımsızken
yeşil (iki dosya `env -u XDG_DATA_HOME` ile yeniden koşuldu: 1/1 ve 15/15 geçti). `tools-responses`'taki dördü gerçek bir
ürün hatasını gösteriyor (BRIDGE-OC, aşağıda); `agents` #22 yalnız testin beklentisi. Şube origin/main ile aynı olduğu
için kırmızılar main'de de var. Kanıt: `kanit/test-sonuc.tsv`, `kanit/test-kirmizi.txt`.

Bu turun sınırı (raporun her satırını etkiler): iş sandbox'ta koştu. `~/.local/share/keysmith/usage.jsonl`,
`admin.jsonl`, canlı `config.json`, launchd plist'leri, `parite_denet.py`, persona dosyası ve fabrika iş başlıkları
(`cmd-deepseek/is/*-IS.md`) okunamadı ("Operation not permitted"). Bu yüzden ağ geçidi özelliklerinin 7 ve 30 günlük
kullanım sayıları `okunamadı` yazıldı; tahmin yazılmadı. Sayıları kendi kaydından çıkaran salt okunur betik hazır:
`node notes/parite/kanit/kullanim_say.mjs` (sandbox dışında, sahibin hesabında; yalnız sayı ve sabit özellik adı basar,
dosya okunamazsa 0 değil hata verir). CLI komutları ve MCP araçları için keysmith hiç kayıt tutmuyor (`kayıt yok`).
"çalışıyor" bu raporda şu anlama geliyor: testleri geçti, denendiği yerde deneme de geçti; kullanımı ölçülemediği için
`kullanılmıyor` denmedi. Kullanım sayıları gelince bu satırların bir kısmı `kullanılmıyor`a dönebilir.

Ölçülen canlı tek bilgi anahtarsız `/healthz`: ağ geçidi 70 saattir ayakta, 19 adaptör yüklü, 0 yükleme hatası,
7 alias uyarısı (CFG-ALIAS).

En yararlı 5 öneri:
1. **BRIDGE-OC düzelt:** `XDG_DATA_HOME` tanımlı ortamda opencode MCP köprüsünün araç istekleri 502 ile reddediliyor
   (repodaki opencode taklidiyle ölçüldü; gerçek opencode ile denenmedi). Metin yolu bu dizini kapatıyor, köprü yolu
   kapatmıyor (`src/cli-adapter.js:753-763` var, `src/bridge/clis.js:174` yok). Hata güvenli tarafta (reddediyor), ama
   özellik o makinede hiç çalışmıyor.
2. **VM-AUTO ve SCH-ROUTER sor:** `auto/*` yönlendiricisine hiçbir istemci bağlanmıyor; küçük bir yerel LLM
   sınıflandırıcı örnek kümede kural tabanından kötü çıktı (%24,2'ye karşı %56,5). Gemma işi yeniden açılmasın; istenirse
   keysmith'in kendi `rules` alanıyla GPU'suz yönlendirme ve tek bir gerçek istemci bağlansın.
3. **Kullanım sayımını sandbox dışında koştur:** `kanit/kullanim_say.mjs` çıktısı gelince "çalışıyor" satırlarının
   gerçekten kullanılıp kullanılmadığı belli olur; bu raporun asıl sorusu ona bağlı.
4. **CFG-ALIAS düzelt:** canlı yapılandırmada 7 kullanılamaz alias bacağı var; `keysmith doctor` hangileri olduğunu
   söylüyor, her biri sessizce başka (fiyatı seçilmemiş) bir rotaya düşüyor.
5. **CLI ve MCP kullanım kaydı ekle:** komut ve araç çağrıları hiçbir yere yazılmadığı için 32 CLI komutunun ve
   14 MCP aracının kullanılıp kullanılmadığı hiçbir zaman ölçülemiyor; `admin.jsonl` benzeri, yalnız komut adı ve sonuç
   kodu tutan bir satır yeterli.

## Matris

Sütunlar: Testler = bu özelliği sınayan test dosyaları (`test/<ad>.test.js`, ad kısaltılmış); Test sonucu = bu turdaki
koşu ve deneme; Kullanım = keysmith'in kendi kaydından sayı.

| ID | Özellik | Tür | Testler | Test sonucu | Kullanım 7 gün | Kullanım 30 gün | Kullanım kaynağı | Durum | Neden kullanılmıyor | Öneri |
|---|---|---|---|---|---|---|---|---|---|---|
| C-INIT | `keysmith init` | CLI | cli-usage, audit, cli-help-config | geçti; geçici HOME'da denendi (çıkış 0) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ADD | `keysmith add <profil>` | CLI | cli-settings, agents, cli-workspace-data | geçti; ollama ve google eklendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-REMOVE | `keysmith remove/rm` | CLI | agents, cli-help-config | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SET | `keysmith set <adaptör> [alan değer]` | CLI | cli-settings, config-edit | geçti; liste ve alan yazımı denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor (yalnız yapılandırma yedeği kalır) | çalışıyor | - | koru |
| C-UPGRADE | `keysmith upgrade [--apply --take]` | CLI | cli-settings, cli-workspace-data | geçti; kuru koşu denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ENABLE | `keysmith enable/disable` | CLI | cli-settings, cli-pause | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-VISION | `keysmith vision <adaptör> on/off` | CLI | cli-settings | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-TOOLS | `keysmith tools <adaptör> <kip>` | CLI | cli-settings, tools-router | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ALIAS | `keysmith alias` (liste, kur, --prepend/--append/--drop, --delete) | CLI | explicit-alias, local-only-alias, agents | geçti; kurma ve listeleme denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ROUTE | `keysmith route explain` | CLI | virtual-models, cli-pause, credit-guard | geçti; local-only alias için denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ADAPTERS | `keysmith adapters` | CLI | config-edit, google | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-MODELS | `keysmith models [--refresh]` | CLI | unit, secrets | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SERVE | `keysmith serve [--port]` | CLI | integration, scopes, audit | geçti; geçici ağ geçidi 18787'de açıldı, kendi PID'i ile durduruldu | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor; canlı ağ geçidi launchd ile koşuyor (Z-GATEWAY) | çalışıyor | - | koru |
| C-STARTSTOP | `keysmith start/stop/status` | CLI | secrets, audit, keysec | geçti; status ve stop denendi, start denenmedi (arka plan süreci bırakır) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SERVICE | `keysmith install-service/uninstall-service` | CLI | service-paths, service-reload | geçti; yalnız `--dry-run` denendi (launchd'ye dokunmak yasak) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-UI | `keysmith ui [--open] [--json]` | CLI | ui-cmd | geçti; `--json` durmuş ağ geçidinde belgelendiği gibi çıkış 3 | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-CHAT | `keysmith chat <model> <istem>` | CLI | chat-usage, agents | geçti; aynı rota curl ile denendi | kayıt yok | kayıt yok | usage.jsonl satırı istemci adını taşır; sandbox okuyamadı | çalışıyor | - | koru |
| C-DOCTOR | `keysmith doctor [--probe-models]` | CLI | cli-settings, agents, audit | geçti; denendi (`--probe-models` kota harcar, denenmedi) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-TUNNEL | `keysmith tunnel status/setup/run` | CLI | tunnel, tunnel-auth | geçti; status denendi, setup ve run denenmedi (Cloudflare hesabını değiştirir) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-USAGE | `keysmith usage` (--by, --since, --tail ve süzgeçler) | CLI | cli-usage, usage-filters, price-usage-report | geçti; boş ve dolu kayıtla denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-RECORD | `keysmith usage record` | CLI | usage-record, usage-record-external | geçti; aynı `--id` ikinci kez yazmadı | okunamadı | okunamadı | usage.jsonl `face: external`; sandbox okuyamadı | çalışıyor | - | koru |
| C-QUOTA | `keysmith quota [--json]` | CLI | quota, quota-view | geçti; keyflipd kapalı yolu denendi (gerçek panel okunmadı) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-PRICE | `keysmith price list/set` | CLI | price, price-usage-report | geçti; list ve `set --dry-run` denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-CONFIG | `keysmith config get/set/unset` | CLI | config-edit, cli-help-config | geçti; get ve `set --dry-run` denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SOURCE | `keysmith source enable/disable/list` | CLI | source, catalogue-routing-limits, kilo-gateway, litellm-profile | geçti; list denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-DISCOVER | `keysmith discover` ve `freeOnly` | CLI | discover, batch-free-list | geçti; discovery kapalıyken belgelendiği gibi reddetti | kayıt yok | kayıt yok | `<data>/discovered/*.json` dosyası; sandbox okuyamadı | çalışıyor | - | koru |
| C-BATCH | `keysmith batch submit/status/results/cancel` | CLI | batch, batch-submit-cap, batch-review | geçti; status (kapalı yol) denendi, submit denenmedi (ücretli Anthropic batch) | okunamadı | okunamadı | `<data>/batch/*.json` ve usage.jsonl `batch: true`; sandbox okuyamadı | çalışıyor | - | koru |
| C-KEY | `keysmith key add/list/scope/who-can/revoke/usage` | CLI | key-admin, key-limits, key-cli-lock, key-out-force, scopes | geçti; add, list, who-can, usage (bilinmeyen fp çıkış 2) denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SPEND | `keysmith spend list/set/clear` | CLI | spend-admin, key-spend, spend-reload, spend-window | geçti; set ve clear denendi (yedek alındı) | okunamadı | okunamadı | `<data>/admin.jsonl` (`spend.set/clear`); sandbox okuyamadı | çalışıyor | - | koru |
| C-SCRUB | `keysmith scrub-logs` | CLI | secrets, keysec | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-MCP | `keysmith mcp [--register/--setup]` | CLI | mcp-core, mcp-reload | geçti; `--setup` denendi, `--register` denenmedi (gerçek istemci yapılandırmalarını yazar) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-HELP | `keysmith help/--version` | CLI | help-safe, cli-help-config, entrypoint | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| M-STATUS | `keysmith_status` | MCP | mcp-read, mcp-core | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SOURCES | `keysmith_sources` | MCP | mcp-read | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SRCMODELS | `keysmith_source_models` | MCP | mcp-read | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-TEST | `keysmith_test` | MCP | mcp-read | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-USAGE | `keysmith_usage` | MCP | mcp-read, mcp-usage-daily | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-APPROVED | `keysmith_approved` | MCP | mcp-read | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-QUOTA | `keysmith_quota` | MCP | quota, quota-view | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SRCADD | `keysmith_source_add` | MCP | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor (yalnız yapılandırma yedeği kalır) | çalışıyor | - | koru |
| M-SRCENABLE | `keysmith_source_enable` | MCP | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SRCDISABLE | `keysmith_source_disable` | MCP | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SETMODELS | `keysmith_source_set_models` | MCP | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-APPROVE | `keysmith_model_approve` | MCP | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-REVOKE | `keysmith_model_revoke` | MCP | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-RELOAD | `keysmith_reload` | MCP | mcp-reload | geçti (sahte launchctl ile, stdio sunucusu üzerinden) | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| R-CHAT | `POST /v1/chat/completions` | rota | integration, relay, tools-faces, wire-conformance, finish-reason | geçti; geçici ağ geçidinde 200 (düz, akışlı, alias) | okunamadı | okunamadı | usage.jsonl `face: chat`; sandbox okuyamadı | çalışıyor | - | koru |
| R-MESSAGES | `POST /v1/messages` | rota | messages-relay, tools-faces, wire-conformance | geçti; 200 | okunamadı | okunamadı | usage.jsonl `face: messages` | çalışıyor | - | koru |
| R-COUNT | `POST /v1/messages/count_tokens` | rota | count-tokens | geçti; anthropic bacağı yokken 400 (belgelenen) | okunamadı | okunamadı | usage.jsonl `face: messages`; ayrı sayılmıyor | çalışıyor | - | koru |
| R-RESPONSES | `POST /v1/responses`, `GET /v1/responses/:id` | rota | tools-responses, uhp-server, wire-conformance | 4 kırmızı (XDG_DATA_HOME, köprü hatası BRIDGE-OC satırında); düz istek 200 | okunamadı | okunamadı | usage.jsonl `face: responses` | çalışıyor | - | koru |
| R-EMBED | `POST /v1/embeddings` | rota | relay, unit | geçti; yerel bge-m3 ile 200 | okunamadı | okunamadı | usage.jsonl `face: embeddings` | çalışıyor | - | koru |
| R-MODELS | `GET /v1/models` | rota | unit, secrets | geçti; anahtarsız 401, anahtarla 200 | kayıt yok | kayıt yok | liste istekleri usage.jsonl'a yazılmıyor | çalışıyor | - | koru |
| R-ROUTES | `GET /v1/keysmith/routes` | rota | failover-status, explicit-alias | geçti; 200 | kayıt yok | kayıt yok | liste istekleri yazılmıyor | çalışıyor | - | koru |
| R-USAGEAPI | `GET /v1/keysmith/usage` | rota | usage-filters, cli-usage, key-token-cap | geçti; 200 | okunamadı | okunamadı | perDay sayacına giriyor, usage.jsonl'a satır yazıyor; sandbox okuyamadı | çalışıyor | - | koru |
| R-METRICS | `GET /v1/keysmith/metrics` (Prometheus) | rota | metrics | geçti; 200 | kayıt yok | kayıt yok | kazıma istekleri yazılmıyor; fabrikada bir Prometheus işi var mı okunamadı | çalışıyor | - | sor |
| R-BREAKERS | `GET /v1/keysmith/breakers`, `POST .../reset` | rota | circuit-breaker-gateway | geçti; GET 200 | kayıt yok | kayıt yok | yazılmıyor | çalışıyor | - | koru |
| R-UHP | `/.well-known/uhp`, `/v1/uhp`, `/v1/harnesses`, `/v1/harnesses/:id`, `/v1/harnesses/:id/models` | rota | uhp-server | geçti; canlı ve geçici ağ geçidinde 200 | kayıt yok | kayıt yok | keşif istekleri yazılmıyor | çalışıyor | - | koru |
| R-DECISION | `POST /v1/systemone`, `/v1/decisions`, `GET /v1/keysmith/decision/models` (ollaya) | rota | decision-route | geçti; ollaya bağlı değilken 503 | okunamadı | okunamadı | usage.jsonl `face: decision`; sandbox okuyamadı | çalışıyor | - | koru |
| R-LIVE | `GET /v1/live/gemini` (WebSocket) | rota | ws-relay | geçti; canlı denenmedi (Google anahtarı ve kotası) | okunamadı | okunamadı | usage.jsonl `face: ws` | çalışıyor | - | koru |
| R-STATUS | `GET /status` durum sayfası | rota | status-page-escape, scopes | geçti; çerezsiz 401 | kayıt yok | kayıt yok | sayfa açılışları yazılmıyor | çalışıyor | - | koru |
| R-UI | `/ui` paneli ve `/ui/api/*` | rota | ui-auth, ui-keys, ui-read, ui-spend, ui-usage | geçti; oturumsuz 401, tünel başlığıyla 404 | kayıt yok | kayıt yok | panel girişleri yazılmıyor (spend değişikliği admin.jsonl'a gider) | çalışıyor | - | koru |
| R-HEALTH | `GET /healthz` | rota | integration | geçti; canlıda 200 (uptime 252244 s) | kayıt yok | kayıt yok | yazılmıyor | çalışıyor | - | koru |
| A-ALIAS | alias ve failover zinciri | ayar | integration, failover-report, failover-status | geçti; `cheap` alias'ı akışlı 200 | okunamadı | okunamadı | usage.jsonl `skippedLegs`, `failedLegs` | çalışıyor | - | koru |
| A-LOCALONLY | `--local-only` alias | ayar | local-only-alias | geçti; CLI ile kuruldu | okunamadı | okunamadı | usage.jsonl `tag: local-only` | çalışıyor | - | koru |
| VM-AUTO | `virtualModels` `auto/*` (Gemma sınıflandırıcılı yönlendirici) | ayar | virtual-models, virtual-disabled-leg | geçti; geçici ağ geçidinde `auto/text` 200 (sınıflandırıcı satırı dahil) | 0 | 0 | usage.jsonl `virtual`; sayı brief'teki admin ölçümü (12 Kasım'dan beri gerçek istek yok, R-20261215-O), bu turda yeniden sayılamadı | kullanılmıyor | hiçbir istemci `auto/*` istemiyor: `docs/clients.md` tarifleri `cheap`, `keysmith/cheap`, `agy/gemini-4-argon-high`, `cmd/gpt-5` adlarını veriyor; `auto/text` yalnız README ve adapters.md yapılandırma örneğinde | sor |
| A-SCOPES | anahtar kapsamı (allow/deny, glob, alias bacağı) | ayar | scopes, key-admin | geçti | okunamadı | okunamadı | usage.jsonl `scope`, `skipped` | çalışıyor | - | koru |
| A-KEYLIMITS | anahtar sınırları (perDay, tokensPerDay, perMinute, parallel, usdPerMonth, expires, disabled) | ayar | key-limits, key-token-cap, key-parallel, key-spend, opencode-daily-cap.e2e | geçti | okunamadı | okunamadı | usage.jsonl `status: limited`, `.usage.jsonl.daily` | çalışıyor | - | koru |
| A-SPENDCAP | `limits.spend` aylık ve pencereli tavan | ayar | spend-window, spend-reload, price-usage-report | geçti | okunamadı | okunamadı | usage.jsonl `cost`, ağ geçidi günlüğü | çalışıyor | - | koru |
| A-AUDIT | usage.jsonl denetim kaydı, ay devri, fiyat tablosu | ayar | audit, usage-write-fail, price | geçti | okunamadı | okunamadı | usage.jsonl ve `usage.jsonl.YYYY-MM` | çalışıyor | - | koru |
| A-REDACT | anahtar karartma (günlük, hata, satır) | ayar | secrets, keysec, audit | geçti | kayıt yok | kayıt yok | karartma olayı sayılmıyor | çalışıyor | - | koru |
| A-GSECRETS | `guard.secrets` (mask/block) | ayar | secret-guard | geçti | okunamadı | okunamadı | usage.jsonl `guard`, `guardKinds`; canlıda açık mı okunamadı | çalışıyor | - | koru |
| A-GPII | `guard.pii` (TCKN, IBAN, kart, e-posta) | ayar | pii-guard, pii-guard-server | geçti | okunamadı | okunamadı | usage.jsonl `guard` | çalışıyor | - | koru |
| A-GINJECT | `guard.injection` (log/block) | ayar | pii-guard-server, secret-guard | geçti | okunamadı | okunamadı | usage.jsonl `injection` | çalışıyor | - | koru |
| A-CACHE | birebir yanıt önbelleği | ayar | response-cache | geçti; ikinci istek `x-keysmith-cache: hit` | okunamadı | okunamadı | usage.jsonl `cache: hit` | çalışıyor | - | koru |
| A-SEMCACHE | anlamsal önbellek (`cache.semantic`) | ayar | semantic-cache | geçti | okunamadı | okunamadı | usage.jsonl `similarity` | çalışıyor | - | koru |
| A-STRUCT | `structuredOutput: heal` | ayar | structured-output, structured-output-server | geçti; yerel modelin JSON'u onarıldı (`healed`) | okunamadı | okunamadı | usage.jsonl `structuredOutput` | çalışıyor | - | koru |
| A-BREAKER | devre kesici | ayar | circuit-breaker, circuit-breaker-gateway | geçti | okunamadı | okunamadı | usage.jsonl `skippedLegs` `circuit_open` | çalışıyor | - | koru |
| A-CATALOGUE | katalog sınırları ve hesap grupları | ayar | catalogue, catalogue-gateway, catalogue-routing-limits, catalogue-slice1, relay-limits | geçti | okunamadı | okunamadı | usage.jsonl `source`, `tier` | çalışıyor | - | koru |
| A-RESPECTQ | `routing.respectQuota` | ayar | quota, quota-view | geçti | okunamadı | okunamadı | usage.jsonl `skippedLegs` `quota` | çalışıyor | - | koru |
| A-CREDIT | Kiro kredi koruması | ayar | credit-guard, credit-guard-off | geçti | okunamadı | okunamadı | `credit-guard.json`, usage.jsonl `credit_guard` | çalışıyor | - | koru |
| A-PAUSE | `pauseFile` (oturum açma bekleyen CLI kaynağı) | ayar | cli-pause | geçti | okunamadı | okunamadı | usage.jsonl 403 satırları | çalışıyor | - | koru |
| A-EMULATE | araç isteği EMULATE motoru | ayar | tools-emulate, tools-emulate-clis, tools-model, tools-jsonschema, tools-router | geçti | okunamadı | okunamadı | usage.jsonl `toolMode: emulate` | çalışıyor | - | koru |
| BRIDGE-OC | MCP köprüsü (agy, opencode, codex, qoder, claude) | ayar | bridge-agy, bridge-clis, bridge-core, tools-responses | opencode köprüsü `XDG_DATA_HOME` tanımlıyken 502 (4 test, opencode taklidiyle); tanımsızken 15/15 geçti | okunamadı | okunamadı | usage.jsonl `bridge`, `toolMode: mcp` | bozuk | - | düzelt |
| A-PASSTHRU | HTTP araç aktarımı (passthrough) | ayar | relay, messages-relay, tools-router | geçti | okunamadı | okunamadı | usage.jsonl `toolMode: passthrough` | çalışıyor | - | koru |
| A-SESSION | `x-keysmith-session` CLI oturum eşlemesi | ayar | integration, keysec, response-cache | geçti | okunamadı | okunamadı | usage.jsonl `session` | çalışıyor | - | koru |
| A-EFFORT | codex ve claude için akıl yürütme çabası | ayar | effort | geçti | okunamadı | okunamadı | usage.jsonl `effortIgnored` | çalışıyor | - | koru |
| A-MEDIA | görüntü, PDF, ses, video | ayar | media, media-http | geçti | okunamadı | okunamadı | usage.jsonl `bytesIn`; medya türü ayrı yazılmıyor | çalışıyor | - | koru |
| A-THOUGHT | Gemini düşünce imzaları | ayar | google, gemini-tiny-output, relay | geçti | kayıt yok | kayıt yok | imza geri koyma sayılmıyor | çalışıyor | - | koru |
| A-PCACHE | `promptCache` işaretleri | ayar | prompt-cache, prompt-cache-marks, prompt-cache-duzeltme, prompt-cache-reload | geçti | okunamadı | okunamadı | usage.jsonl `cacheRead`, `cacheWrite` | çalışıyor | - | koru |
| A-STREAMTO | HTTP akış zaman aşımı (streamIdleMs, streamMaxMs, timeoutRetries) | ayar | http-adapter-timeout, relay-stream-timeout | geçti | okunamadı | okunamadı | usage.jsonl `retries`, `error` | çalışıyor | - | koru |
| A-MODELMAP | `modelMap`, `stripModelPrefix` | ayar | modelmap-once, google | geçti | kayıt yok | kayıt yok | eşleme ayrı yazılmıyor | çalışıyor | - | koru |
| A-UHPRELAY | `harnessrouter` UHP aktarıcı profili | ayar | uhp-relay | geçti; canlı HarnessRouter yok, denenmedi | okunamadı | okunamadı | usage.jsonl `adapter` | çalışıyor | - | koru |
| A-PROFILES | yerleşik profiller (traycer, kilo-gateway, litellm, kiro API env, claude aboneliği, harness CLI'leri) | ayar | harness-profiles, kilo-gateway, litellm-profile, kiro-api-env, claude-subscription-env, agents | geçti | okunamadı | okunamadı | usage.jsonl `adapter`; hangi profilin bağlı olduğu canlı yapılandırmada, okunamadı | çalışıyor | - | koru |
| A-WORKSPACE | CLI ajanlarının araçsız çalışma dizini | ayar | agents, cli-workspace-data | 1 kırmızı (agents #22, yalnız test beklentisi; test düzeltmesi XDG-TEST satırında) | kayıt yok | kayıt yok | yalıtım olayı sayılmıyor | çalışıyor | - | koru |
| A-RELOAD | çalışan ağ geçidinde canlı yeniden okuma (auth.keys, spend, promptCache) | ayar | key-reload, spend-reload, prompt-cache-reload | geçti | kayıt yok | kayıt yok | yeniden okuma olayı sayılmıyor | çalışıyor | - | koru |
| A-WIRE | tel uyumu (OpenAI ve Anthropic SDK biçimleri) | ayar | wire-conformance, wire-conformance-recheck, error-shape | JS testleri geçti; `test/dotnet-conformance` (.NET) koşulmadı | kayıt yok | kayıt yok | sayılmıyor | çalışıyor | - | koru |
| Z-GATEWAY | launchd `dev.keysmith.gateway` | zamanlı | service-paths, service-reload | geçti; canlı `/healthz` 200, 70 saattir ayakta, 19 adaptör | okunamadı | okunamadı | usage.jsonl; sandbox okuyamadı (ayakta olması kullanıldığını göstermez, sayı gerek) | çalışıyor | - | koru |
| Z-TUNNEL | launchd `dev.keysmith.tunnel` | zamanlı | tunnel, tunnel-auth, service-paths | geçti; canlı durumu okunamadı (launchctl ve tünel günlüğü yasak) | okunamadı | okunamadı | `launchd-tunnel.log`; sandbox okuyamadı | çalışıyor | - | koru |
| Z-CREDIT | kredi koruması arka plan okuması (zamanlayıcı) | zamanlı | credit-guard | geçti | okunamadı | okunamadı | `credit-guard.json` | çalışıyor | - | koru |
| Z-BRIDGESWEEP | `serve` açılışında bir saatten eski köprü dosyalarının silinmesi | zamanlı | bridge-agy, bridge-clis | geçti | kayıt yok | kayıt yok | silme sayılmıyor | çalışıyor | - | koru |
| Z-ROLLOVER | usage.jsonl ay devri | zamanlı | audit, key-spend, spend-window | geçti | okunamadı | okunamadı | `usage.jsonl.YYYY-MM` dosyaları | çalışıyor | - | koru |
| SCH-ROUTER | launchd `dev.keysmith.router` (llama-server üzerinde Gemma) | zamanlı | yok (repo bu plist'i taşımıyor, fabrika kurmuş) | denenmedi: plist ve model dosyası okunamadı; admin 15 Aralık'ta durdurdu (R-20261215-L) | 0 | 0 | yalnız VM-AUTO üzerinden kullanılır; aynı admin ölçümü | kullanılmıyor | VM-AUTO'ya istemci yok; iş GPU ve bellek tutuyor | sor |
| CFG-ALIAS | canlı yapılandırmadaki alias bacakları | belge | explicit-alias, failover-status (doğrulama kodu) | canlı `/healthz` `alias_warnings: 7` | okunamadı | okunamadı | `keysmith doctor` ve `/v1/keysmith/routes` `alias_warnings` adları verir; sandbox okuyamadı | bozuk | - | düzelt |
| DOC-PREV | README `previous_response_id` anlatımı | belge | uhp-server | README 66. ve 100. satır durumlu zinciri anlatıyor, 295. satır "keysmith stores no response ... 400" diyor; kod ve test durumlu zinciri doğruluyor | kayıt yok | kayıt yok | belge satırı; kullanım kaydı tutulmuyor | bozuk | - | düzelt |
| XDG-TEST | `agents` #22 testinin ortam yalıtımı | belge | agents | `XDG_DATA_HOME` tanımlıyken kırmızı, tanımsızken geçti; ürün doğru davranıyor (fazladan deny), testin beklentisi ortamı saymıyor | kayıt yok | kayıt yok | test satırı; kullanım kaydı tutulmuyor | bozuk | - | düzelt |
| ROUTER-EVAL | yönlendirici değerlendirme kümesi | belge | yok | brief "the repo's own router eval set" diyor; repoda yok (test/fixtures, docs, examples arandı) | kayıt yok | kayıt yok | değerlendirme kümesi repoda yok; kullanım kaydı tutulmuyor | eksik | - | düzelt |
| TEST-HELPERS | `npm test` keşfinin yardımcı dosyaları | belge | ci-workflow, test-timing | denenmedi: `node --test` varsayılan kalıbı `test/**/*.js` yardımcılarını (stubs, run-cli.js, wait-for.js) da koşar; bu tur yalnız 124 `*.test.js` dosyasını koştu | kayıt yok | kayıt yok | test koşucusu yardımcısı; kullanım kaydı tutulmuyor | denenmedi | - | koru |

## Yönlendirici (VM-AUTO, SCH-ROUTER)

Neden hiçbir istemci bağlanmadı: repodaki istemci tarifleri (`docs/clients.md`) yalnız `cheap`, `keysmith/cheap`,
`agy/gemini-4-argon-high` ve `cmd/gpt-5` model adlarını veriyor; `auto/text` veya `auto/vision` adı hiçbir tarifte geçmiyor
(`grep -c auto/ docs/clients.md` = 0). README ve `docs/adapters.md` `auto/text`'i yalnız yapılandırma örneği olarak
gösteriyor. Fabrikadaki istemci yapılandırmaları (kit betikleri, Hermes, zihin kimlikleri) bu sandbox'tan okunamadı; hangi
model adlarını istedikleri bu turda doğrulanmadı. Brief'teki admin ölçümü (12 Kasım'dan beri gerçek istek yok) bu
tabloyla uyumlu: rota var, ona yönelen istemci yok.

Hangi gerçek işler kullanabilirdi (hacim ölçülmedi; iş başlıkları ve kayıtlar okunamadı): kısa sınıflandırma ve
etiketleme işleri (Jira başlığından tür ve boyut tahmini), değişiklik günlüğü başlıkları, kapı günlüğü özetleri. Bunların
hepsi bugün doğrudan bir model adı veya `cheap` alias'ı istiyor; `auto/text`'e geçmeleri ancak yönlendirici bir alias'tan
iyi karar verirse bir şey kazandırır.

Karşılaştırma (örnek küme 62 istem, başvuru etiketleri herhangi bir yönlendirici koşmadan önce elle yazıldı:
`kanit/router_ornek_yap.py`, `kanit/router-referans.jsonl`; 27 simple, 21 medium, 14 complex). Kaynaklar: repodaki 30
genel istem (`test/fixtures/benign-prompts.json`; repoda ayrı bir yönlendirici değerlendirme kümesi yok), `docs/adapters.md`'nin
2 örnek istemi ve bu reponun FAB anahtarlı 30 commit başlığı (fabrika iş başlıkları; `cmd-deepseek/is/*-IS.md` okunamadı).
Kişisel veri ve Vekil dava metni yok.

| Yönlendirici | Başvuruyla uyum | p50 | p95 | Not |
|---|---|---|---|---|
| (a) Gemma, llama-server | koşulmadı | - | - | plist (`dev.keysmith.router.plist`) ve model dosyası sandbox'tan okunamadı; Ollama'da Gemma yok |
| (a′) qwen2.5:0.5b, Ollama, keysmith'in kendi sınıflandırıcı istemi, 8 token | 15/62 (%24,2) | 101,6 ms | 197,5 ms | (a)'nın yerine aynı rolde küçük yerel model; 0 hata, 0 çözülemeyen yanıt |
| (b) RouteLLM | kurulmadı | - | - | hazır yönlendiricileri ya ücretli OpenAI gömme anahtarı (mf) ya da torch ile 2 GB'ı aşan indirme (bert) istiyor; brief kuralı gereği kurulmadı |
| (c) kural tabanı (uzunluk ve anahtar sözcük, ilk koşudan önce donduruldu) | 35/62 (%56,5) | 0,019 ms | 0,026 ms | complex'lerin 9'unu medium dedi |
| sabit "simple" (alt sınır) | 27/62 (%43,5) | - | - | karşılaştırma için |

Yorum: küçük yerel LLM sınıflandırıcı sabit bir yanıttan bile kötü (complex'lerin hiçbirini bulamadı, simple'ların
12'sine complex dedi). Kural tabanı en iyisi ama sınırlı. Gemma bu kümede ölçülmedi; onun hakkında karar vermeden önce
aynı betikle (`kanit/router_karsilastir.py`, `--ollama` yerine llama-server'a yönlendirilebilir) ölçülmeli. keysmith'te
GPU istemeyen bir yol zaten var: `virtualModels` `rules` alanı, sınıflandırıcıya sormadan bilinen kalıpları etiketliyor.
Öneri (sor): Gemma işi yeniden açılmasın; yönlendirici isteniyorsa önce Gemma bu kümede ölçülsün, kural tabanını
geçemezse `rules` ile kalınsın ve tek bir gerçek istemci (örneğin kısa sınıflandırma işi) `auto/text`'e bağlansın; kimse
bağlanmayacaksa `auto/*` yapılandırmadan çıkarılsın.

## Kartlar

- BRIDGE-OC: opencode MCP köprüsünün oturum ajanı `XDG_DATA_HOME/opencode/tool-output/*` dizinini de reddetsin (metin yolunun `src/cli-adapter.js:753-763`'te yaptığı gibi, `src/bridge/clis.js:174`'te eksik), bu ortamla kırmızı olan dört `tools-responses` testi yeşile dönsün ve `XDG_DATA_HOME` tanımlıyken koşan bir test eklensin.
- XDG-TEST: `agents.test.js` #22 testi ortamdaki `XDG_DATA_HOME`'u silerek ya da beklentisine XDG deny satırını ekleyerek ortamdan bağımsız olsun; tüm test paketinde ortamdan sızan XDG değişkenleri taransın.
- CFG-ALIAS: canlı yapılandırmadaki 7 alias uyarısı `keysmith doctor` ile adlandırılsın ve her bacak ya düzeltilsin ya kaldırılsın.
- DOC-PREV: README 295. satırdaki "keysmith stores no response ... previous_response_id 400" anlatımı UHP durumlu zincirle (66. ve 100. satır, `uhp-server` testi) uzlaştırılsın.
- ROUTER-EVAL: repoya başvuru etiketli bir yönlendirici değerlendirme kümesi ve onu koşan betik eklensin (bu turun `kanit/router-referans.jsonl` ve `kanit/router_karsilastir.py` dosyaları başlangıç olabilir).
- VM-AUTO: sahip `auto/*` yönlendiricisini bağlamak mı kaldırmak mı istediğine karar versin; bağlanacaksa önce Gemma bu kümede kural tabanıyla ölçülsün ve tek bir gerçek istemci seçilsin.
- SCH-ROUTER: `dev.keysmith.router` launchd işi VM-AUTO kararı verilene kadar kapalı kalsın; karar "kaldır" ise plist ve model dosyası fabrikadan temizlensin.

## Kanıt

`notes/parite/kanit/` altında:
- `test-sonuc.tsv`: 124 test dosyası, çıkış kodu, süre, geçen ve kırmızı sayısı (toplam 480 s, eşzamanlılık 1).
- `test-kirmizi.txt`: kırmızı beş testin adı.
- `cli_dene.sh` ve `cli-dene.tsv`: 45 CLI denemesi, geçici HOME'da, çıkış kodu ve ilk satır (anahtar biçimli metin maskeli).
- `serve_dene.sh` ve `serve-dene.tsv`: geçici ağ geçidinde (port 18787, yalnız yerel Ollama) 23 rota denemesi ve yazdığı usage satırlarının özeti.
- `router_ornek_yap.py`, `router-referans.jsonl`, `router_karsilastir.py`, `router-sonuc.json`: yönlendirici karşılaştırması.
- `kullanim_say.mjs`: kullanım sayılarını keysmith'in kendi kaydından çıkaran salt okunur betik (sandbox dışında koşulmalı).
