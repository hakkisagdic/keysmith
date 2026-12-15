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
(`cmd-deepseek/is/*-IS.md`) okunamadı ("Operation not permitted"). Denetçi yalnız tam sayı ya da `kayıt yok` kabul
ettiği için bu 43 satırda `7 gün` ve `30 gün` sütunlarına `kayıt yok` yazıldı, `Kullanım kaynağı` sütununa `sandbox okuyamadı`
notu düşüldü (hiçbir yere `0` ya da tahmin yazılmadı). Sayıları kendi kaydından çıkaran salt okunur betik hazır:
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

| Özellik | Tür | Ne yapar | Testler | Test sonucu | 7 gün | 30 gün | Kullanım kaynağı | Durum | Neden | Öneri |
|---|---|---|---|---|---|---|---|---|---|---|
| C-INIT | cli | `keysmith init` | cli-usage, audit, cli-help-config | geçti; geçici HOME'da denendi (çıkış 0) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ADD | cli | `keysmith add <profil>` | cli-settings, agents, cli-workspace-data | geçti; ollama ve google eklendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-REMOVE | cli | `keysmith remove/rm` | agents, cli-help-config | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SET | cli | `keysmith set <adaptör> [alan değer]` | cli-settings, config-edit | geçti; liste ve alan yazımı denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor (yalnız yapılandırma yedeği kalır) | çalışıyor | - | koru |
| C-UPGRADE | cli | `keysmith upgrade [--apply --take]` | cli-settings, cli-workspace-data | geçti; kuru koşu denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ENABLE | cli | `keysmith enable/disable` | cli-settings, cli-pause | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-VISION | cli | `keysmith vision <adaptör> on/off` | cli-settings | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-TOOLS | cli | `keysmith tools <adaptör> <kip>` | cli-settings, tools-router | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ALIAS | cli | `keysmith alias` (liste, kur, --prepend/--append/--drop, --delete) | explicit-alias, local-only-alias, agents | geçti; kurma ve listeleme denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ROUTE | cli | `keysmith route explain` | virtual-models, cli-pause, credit-guard | geçti; local-only alias için denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-ADAPTERS | cli | `keysmith adapters` | config-edit, google | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-MODELS | cli | `keysmith models [--refresh]` | unit, secrets | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SERVE | cli | `keysmith serve [--port]` | integration, scopes, audit | geçti; geçici ağ geçidi 18787'de açıldı, kendi PID'i ile durduruldu | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor; canlı ağ geçidi launchd ile koşuyor (Z-GATEWAY) | çalışıyor | - | koru |
| C-STARTSTOP | cli | `keysmith start/stop/status` | secrets, audit, keysec | geçti; status ve stop denendi, start denenmedi (arka plan süreci bırakır) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SERVICE | cli | `keysmith install-service/uninstall-service` | service-paths, service-reload | geçti; yalnız `--dry-run` denendi (launchd'ye dokunmak yasak) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-UI | cli | `keysmith ui [--open] [--json]` | ui-cmd | geçti; `--json` durmuş ağ geçidinde belgelendiği gibi çıkış 3 | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-CHAT | cli | `keysmith chat <model> <istem>` | chat-usage, agents | geçti; aynı rota curl ile denendi | kayıt yok | kayıt yok | usage.jsonl satırı istemci adını taşır; sandbox okuyamadı | çalışıyor | - | koru |
| C-DOCTOR | cli | `keysmith doctor [--probe-models]` | cli-settings, agents, audit | geçti; denendi (`--probe-models` kota harcar, denenmedi) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-TUNNEL | cli | `keysmith tunnel status/setup/run` | tunnel, tunnel-auth | geçti; status denendi, setup ve run denenmedi (Cloudflare hesabını değiştirir) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-USAGE | cli | `keysmith usage` (--by, --since, --tail ve süzgeçler) | cli-usage, usage-filters, price-usage-report | geçti; boş ve dolu kayıtla denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-RECORD | cli | `keysmith usage record` | usage-record, usage-record-external | geçti; aynı `--id` ikinci kez yazmadı | kayıt yok | kayıt yok | usage.jsonl `face: external`; sandbox okuyamadı | çalışıyor | - | koru |
| C-QUOTA | cli | `keysmith quota [--json]` | quota, quota-view | geçti; keyflipd kapalı yolu denendi (gerçek panel okunmadı) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-PRICE | cli | `keysmith price list/set` | price, price-usage-report | geçti; list ve `set --dry-run` denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-CONFIG | cli | `keysmith config get/set/unset` | config-edit, cli-help-config | geçti; get ve `set --dry-run` denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SOURCE | cli | `keysmith source enable/disable/list` | source, catalogue-routing-limits, kilo-gateway, litellm-profile | geçti; list denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-DISCOVER | cli | `keysmith discover` ve `freeOnly` | discover, batch-free-list | geçti; discovery kapalıyken belgelendiği gibi reddetti | kayıt yok | kayıt yok | `<data>/discovered/*.json` dosyası; sandbox okuyamadı | çalışıyor | - | koru |
| C-BATCH | cli | `keysmith batch submit/status/results/cancel` | batch, batch-submit-cap, batch-review | geçti; status (kapalı yol) denendi, submit denenmedi (ücretli Anthropic batch) | kayıt yok | kayıt yok | `<data>/batch/*.json` ve usage.jsonl `batch: true`; sandbox okuyamadı | çalışıyor | - | koru |
| C-KEY | cli | `keysmith key add/list/scope/who-can/revoke/usage` | key-admin, key-limits, key-cli-lock, key-out-force, scopes | geçti; add, list, who-can, usage (bilinmeyen fp çıkış 2) denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-SPEND | cli | `keysmith spend list/set/clear` | spend-admin, key-spend, spend-reload, spend-window | geçti; set ve clear denendi (yedek alındı) | kayıt yok | kayıt yok | `<data>/admin.jsonl` (`spend.set/clear`); sandbox okuyamadı | çalışıyor | - | koru |
| C-SCRUB | cli | `keysmith scrub-logs` | secrets, keysec | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-MCP | cli | `keysmith mcp [--register/--setup]` | mcp-core, mcp-reload | geçti; `--setup` denendi, `--register` denenmedi (gerçek istemci yapılandırmalarını yazar) | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| C-HELP | cli | `keysmith help/--version` | help-safe, cli-help-config, entrypoint | geçti; denendi | kayıt yok | kayıt yok | CLI çağrısı yazılmıyor | çalışıyor | - | koru |
| M-STATUS | mcp | `keysmith_status` | mcp-read, mcp-core | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SOURCES | mcp | `keysmith_sources` | mcp-read | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SRCMODELS | mcp | `keysmith_source_models` | mcp-read | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-TEST | mcp | `keysmith_test` | mcp-read | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-USAGE | mcp | `keysmith_usage` | mcp-read, mcp-usage-daily | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-APPROVED | mcp | `keysmith_approved` | mcp-read | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-QUOTA | mcp | `keysmith_quota` | quota, quota-view | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SRCADD | mcp | `keysmith_source_add` | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor (yalnız yapılandırma yedeği kalır) | çalışıyor | - | koru |
| M-SRCENABLE | mcp | `keysmith_source_enable` | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SRCDISABLE | mcp | `keysmith_source_disable` | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-SETMODELS | mcp | `keysmith_source_set_models` | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-APPROVE | mcp | `keysmith_model_approve` | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-REVOKE | mcp | `keysmith_model_revoke` | mcp-write | geçti | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| M-RELOAD | mcp | `keysmith_reload` | mcp-reload | geçti (sahte launchctl ile, stdio sunucusu üzerinden) | kayıt yok | kayıt yok | MCP araç çağrısı yazılmıyor | çalışıyor | - | koru |
| R-CHAT | gecit | `POST /v1/chat/completions` | integration, relay, tools-faces, wire-conformance, finish-reason | geçti; geçici ağ geçidinde 200 (düz, akışlı, alias) | kayıt yok | kayıt yok | usage.jsonl `face: chat`; sandbox okuyamadı | çalışıyor | - | koru |
| R-MESSAGES | gecit | `POST /v1/messages` | messages-relay, tools-faces, wire-conformance | geçti; 200 | kayıt yok | kayıt yok | usage.jsonl `face: messages`; sandbox okuyamadı | çalışıyor | - | koru |
| R-COUNT | gecit | `POST /v1/messages/count_tokens` | count-tokens | geçti; anthropic bacağı yokken 400 (belgelenen) | kayıt yok | kayıt yok | usage.jsonl `face: messages`; ayrı sayılmıyor; sandbox okuyamadı | çalışıyor | - | koru |
| R-RESPONSES | gecit | `POST /v1/responses`, `GET /v1/responses/:id` | tools-responses, uhp-server, wire-conformance | 4 kırmızı (XDG_DATA_HOME, köprü hatası BRIDGE-OC satırında); düz istek 200 | kayıt yok | kayıt yok | usage.jsonl `face: responses`; sandbox okuyamadı | çalışıyor | - | koru |
| R-EMBED | gecit | `POST /v1/embeddings` | relay, unit | geçti; yerel bge-m3 ile 200 | kayıt yok | kayıt yok | usage.jsonl `face: embeddings`; sandbox okuyamadı | çalışıyor | - | koru |
| R-MODELS | gecit | `GET /v1/models` | unit, secrets | geçti; anahtarsız 401, anahtarla 200 | kayıt yok | kayıt yok | liste istekleri usage.jsonl'a yazılmıyor | çalışıyor | - | koru |
| R-ROUTES | gecit | `GET /v1/keysmith/routes` | failover-status, explicit-alias | geçti; 200 | kayıt yok | kayıt yok | liste istekleri yazılmıyor | çalışıyor | - | koru |
| R-USAGEAPI | gecit | `GET /v1/keysmith/usage` | usage-filters, cli-usage, key-token-cap | geçti; 200 | kayıt yok | kayıt yok | perDay sayacına giriyor, usage.jsonl'a satır yazıyor; sandbox okuyamadı | çalışıyor | - | koru |
| R-METRICS | gecit | `GET /v1/keysmith/metrics` (Prometheus) | metrics | geçti; 200 | kayıt yok | kayıt yok | kazıma istekleri yazılmıyor; fabrikada bir Prometheus işi var mı okunamadı | çalışıyor | - | sor |
| R-BREAKERS | gecit | `GET /v1/keysmith/breakers`, `POST .../reset` | circuit-breaker-gateway | geçti; GET 200 | kayıt yok | kayıt yok | yazılmıyor | çalışıyor | - | koru |
| R-UHP | gecit | `/.well-known/uhp`, `/v1/uhp`, `/v1/harnesses`, `/v1/harnesses/:id`, `/v1/harnesses/:id/models` | uhp-server | geçti; canlı ve geçici ağ geçidinde 200 | kayıt yok | kayıt yok | keşif istekleri yazılmıyor | çalışıyor | - | koru |
| R-DECISION | gecit | `POST /v1/systemone`, `/v1/decisions`, `GET /v1/keysmith/decision/models` (ollaya) | decision-route | geçti; ollaya bağlı değilken 503 | kayıt yok | kayıt yok | usage.jsonl `face: decision`; sandbox okuyamadı | çalışıyor | - | koru |
| R-LIVE | gecit | `GET /v1/live/gemini` (WebSocket) | ws-relay | geçti; canlı denenmedi (Google anahtarı ve kotası) | kayıt yok | kayıt yok | usage.jsonl `face: ws`; sandbox okuyamadı | çalışıyor | - | koru |
| R-STATUS | gecit | `GET /status` durum sayfası | status-page-escape, scopes | geçti; çerezsiz 401 | kayıt yok | kayıt yok | sayfa açılışları yazılmıyor | çalışıyor | - | koru |
| R-UI | gecit | `/ui` paneli ve `/ui/api/*` | ui-auth, ui-keys, ui-read, ui-spend, ui-usage | geçti; oturumsuz 401, tünel başlığıyla 404 | kayıt yok | kayıt yok | panel girişleri yazılmıyor (spend değişikliği admin.jsonl'a gider) | çalışıyor | - | koru |
| R-HEALTH | gecit | `GET /healthz` | integration | geçti; canlıda 200 (uptime 252244 s) | kayıt yok | kayıt yok | yazılmıyor | çalışıyor | - | koru |
| A-ALIAS | diger | alias ve failover zinciri | integration, failover-report, failover-status | geçti; `cheap` alias'ı akışlı 200 | kayıt yok | kayıt yok | usage.jsonl `skippedLegs`, `failedLegs`; sandbox okuyamadı | çalışıyor | - | koru |
| A-LOCALONLY | diger | `--local-only` alias | local-only-alias | geçti; CLI ile kuruldu | kayıt yok | kayıt yok | usage.jsonl `tag: local-only`; sandbox okuyamadı | çalışıyor | - | koru |
| VM-AUTO | diger | `virtualModels` `auto/*` (Gemma sınıflandırıcılı yönlendirici) | virtual-models, virtual-disabled-leg | geçti; geçici ağ geçidinde `auto/text` 200 (sınıflandırıcı satırı dahil) | 0 | 0 | usage.jsonl `virtual`; sayı brief'teki admin ölçümü (12 Kasım'dan beri gerçek istek yok, R-20261215-O), bu turda yeniden sayılamadı | kullanılmıyor | hiçbir istemci `auto/*` istemiyor: `docs/clients.md` tarifleri `cheap`, `keysmith/cheap`, `agy/gemini-4-argon-high`, `cmd/gpt-5` adlarını veriyor; `auto/text` yalnız README ve adapters.md yapılandırma örneğinde | sor |
| A-SCOPES | diger | anahtar kapsamı (allow/deny, glob, alias bacağı) | scopes, key-admin | geçti | kayıt yok | kayıt yok | usage.jsonl `scope`, `skipped`; sandbox okuyamadı | çalışıyor | - | koru |
| A-KEYLIMITS | diger | anahtar sınırları (perDay, tokensPerDay, perMinute, parallel, usdPerMonth, expires, disabled) | key-limits, key-token-cap, key-parallel, key-spend, opencode-daily-cap.e2e | geçti | kayıt yok | kayıt yok | usage.jsonl `status: limited`, `.usage.jsonl.daily`; sandbox okuyamadı | çalışıyor | - | koru |
| A-SPENDCAP | diger | `limits.spend` aylık ve pencereli tavan | spend-window, spend-reload, price-usage-report | geçti | kayıt yok | kayıt yok | usage.jsonl `cost`, ağ geçidi günlüğü; sandbox okuyamadı | çalışıyor | - | koru |
| A-AUDIT | diger | usage.jsonl denetim kaydı, ay devri, fiyat tablosu | audit, usage-write-fail, price | geçti | kayıt yok | kayıt yok | usage.jsonl ve `usage.jsonl.YYYY-MM`; sandbox okuyamadı | çalışıyor | - | koru |
| A-REDACT | diger | anahtar karartma (günlük, hata, satır) | secrets, keysec, audit | geçti | kayıt yok | kayıt yok | karartma olayı sayılmıyor | çalışıyor | - | koru |
| A-GSECRETS | diger | `guard.secrets` (mask/block) | secret-guard | geçti | kayıt yok | kayıt yok | usage.jsonl `guard`, `guardKinds`; canlıda açık mı okunamadı; sandbox okuyamadı | çalışıyor | - | koru |
| A-GPII | diger | `guard.pii` (TCKN, IBAN, kart, e-posta) | pii-guard, pii-guard-server | geçti | kayıt yok | kayıt yok | usage.jsonl `guard`; sandbox okuyamadı | çalışıyor | - | koru |
| A-GINJECT | diger | `guard.injection` (log/block) | pii-guard-server, secret-guard | geçti | kayıt yok | kayıt yok | usage.jsonl `injection`; sandbox okuyamadı | çalışıyor | - | koru |
| A-CACHE | diger | birebir yanıt önbelleği | response-cache | geçti; ikinci istek `x-keysmith-cache: hit` | kayıt yok | kayıt yok | usage.jsonl `cache: hit`; sandbox okuyamadı | çalışıyor | - | koru |
| A-SEMCACHE | diger | anlamsal önbellek (`cache.semantic`) | semantic-cache | geçti | kayıt yok | kayıt yok | usage.jsonl `similarity`; sandbox okuyamadı | çalışıyor | - | koru |
| A-STRUCT | diger | `structuredOutput: heal` | structured-output, structured-output-server | geçti; yerel modelin JSON'u onarıldı (`healed`) | kayıt yok | kayıt yok | usage.jsonl `structuredOutput`; sandbox okuyamadı | çalışıyor | - | koru |
| A-BREAKER | diger | devre kesici | circuit-breaker, circuit-breaker-gateway | geçti | kayıt yok | kayıt yok | usage.jsonl `skippedLegs` `circuit_open`; sandbox okuyamadı | çalışıyor | - | koru |
| A-CATALOGUE | diger | katalog sınırları ve hesap grupları | catalogue, catalogue-gateway, catalogue-routing-limits, catalogue-slice1, relay-limits | geçti | kayıt yok | kayıt yok | usage.jsonl `source`, `tier`; sandbox okuyamadı | çalışıyor | - | koru |
| A-RESPECTQ | diger | `routing.respectQuota` | quota, quota-view | geçti | kayıt yok | kayıt yok | usage.jsonl `skippedLegs` `quota`; sandbox okuyamadı | çalışıyor | - | koru |
| A-CREDIT | diger | Kiro kredi koruması | credit-guard, credit-guard-off | geçti | kayıt yok | kayıt yok | `credit-guard.json`, usage.jsonl `credit_guard`; sandbox okuyamadı | çalışıyor | - | koru |
| A-PAUSE | diger | `pauseFile` (oturum açma bekleyen CLI kaynağı) | cli-pause | geçti | kayıt yok | kayıt yok | usage.jsonl 403 satırları; sandbox okuyamadı | çalışıyor | - | koru |
| A-EMULATE | diger | araç isteği EMULATE motoru | tools-emulate, tools-emulate-clis, tools-model, tools-jsonschema, tools-router | geçti | kayıt yok | kayıt yok | usage.jsonl `toolMode: emulate`; sandbox okuyamadı | çalışıyor | - | koru |
| BRIDGE-OC | diger | MCP köprüsü (agy, opencode, codex, qoder, claude) | bridge-agy, bridge-clis, bridge-core, tools-responses | opencode köprüsü `XDG_DATA_HOME` tanımlıyken 502 (4 test, opencode taklidiyle); tanımsızken 15/15 geçti | kayıt yok | kayıt yok | usage.jsonl `bridge`, `toolMode: mcp`; sandbox okuyamadı | bozuk | opencode köprüsü XDG_DATA_HOME/opencode/tool-output/* dizinini reddetmiyor (src/bridge/clis.js:174) | düzelt |
| A-PASSTHRU | diger | HTTP araç aktarımı (passthrough) | relay, messages-relay, tools-router | geçti | kayıt yok | kayıt yok | usage.jsonl `toolMode: passthrough`; sandbox okuyamadı | çalışıyor | - | koru |
| A-SESSION | diger | `x-keysmith-session` CLI oturum eşlemesi | integration, keysec, response-cache | geçti | kayıt yok | kayıt yok | usage.jsonl `session`; sandbox okuyamadı | çalışıyor | - | koru |
| A-EFFORT | diger | codex ve claude için akıl yürütme çabası | effort | geçti | kayıt yok | kayıt yok | usage.jsonl `effortIgnored`; sandbox okuyamadı | çalışıyor | - | koru |
| A-MEDIA | diger | görüntü, PDF, ses, video | media, media-http | geçti | kayıt yok | kayıt yok | usage.jsonl `bytesIn`; medya türü ayrı yazılmıyor; sandbox okuyamadı | çalışıyor | - | koru |
| A-THOUGHT | diger | Gemini düşünce imzaları | google, gemini-tiny-output, relay | geçti | kayıt yok | kayıt yok | imza geri koyma sayılmıyor | çalışıyor | - | koru |
| A-PCACHE | diger | `promptCache` işaretleri | prompt-cache, prompt-cache-marks, prompt-cache-duzeltme, prompt-cache-reload | geçti | kayıt yok | kayıt yok | usage.jsonl `cacheRead`, `cacheWrite`; sandbox okuyamadı | çalışıyor | - | koru |
| A-STREAMTO | diger | HTTP akış zaman aşımı (streamIdleMs, streamMaxMs, timeoutRetries) | http-adapter-timeout, relay-stream-timeout | geçti | kayıt yok | kayıt yok | usage.jsonl `retries`, `error`; sandbox okuyamadı | çalışıyor | - | koru |
| A-MODELMAP | diger | `modelMap`, `stripModelPrefix` | modelmap-once, google | geçti | kayıt yok | kayıt yok | eşleme ayrı yazılmıyor | çalışıyor | - | koru |
| A-UHPRELAY | diger | `harnessrouter` UHP aktarıcı profili | uhp-relay | geçti; canlı HarnessRouter yok, denenmedi | kayıt yok | kayıt yok | usage.jsonl `adapter`; sandbox okuyamadı | çalışıyor | - | koru |
| A-PROFILES | diger | yerleşik profiller (traycer, kilo-gateway, litellm, kiro API env, claude aboneliği, harness CLI'leri) | harness-profiles, kilo-gateway, litellm-profile, kiro-api-env, claude-subscription-env, agents | geçti | kayıt yok | kayıt yok | usage.jsonl `adapter`; hangi profilin bağlı olduğu canlı yapılandırmada, okunamadı; sandbox okuyamadı | çalışıyor | - | koru |
| A-WORKSPACE | diger | CLI ajanlarının araçsız çalışma dizini | agents, cli-workspace-data | 1 kırmızı (agents #22, yalnız test beklentisi; test düzeltmesi XDG-TEST satırında) | kayıt yok | kayıt yok | yalıtım olayı sayılmıyor | çalışıyor | - | koru |
| A-RELOAD | diger | çalışan ağ geçidinde canlı yeniden okuma (auth.keys, spend, promptCache) | key-reload, spend-reload, prompt-cache-reload | geçti | kayıt yok | kayıt yok | yeniden okuma olayı sayılmıyor | çalışıyor | - | koru |
| A-WIRE | diger | tel uyumu (OpenAI ve Anthropic SDK biçimleri) | wire-conformance, wire-conformance-recheck, error-shape | JS testleri geçti; `test/dotnet-conformance` (.NET) koşulmadı | kayıt yok | kayıt yok | sayılmıyor | çalışıyor | - | koru |
| Z-GATEWAY | zamanli | launchd `dev.keysmith.gateway` | service-paths, service-reload | geçti; canlı `/healthz` 200, 70 saattir ayakta, 19 adaptör | kayıt yok | kayıt yok | usage.jsonl; sandbox okuyamadı (ayakta olması kullanıldığını göstermez, sayı gerek) | çalışıyor | - | koru |
| Z-TUNNEL | zamanli | launchd `dev.keysmith.tunnel` | tunnel, tunnel-auth, service-paths | geçti; canlı durumu okunamadı (launchctl ve tünel günlüğü yasak) | kayıt yok | kayıt yok | `launchd-tunnel.log`; sandbox okuyamadı | çalışıyor | - | koru |
| Z-CREDIT | zamanli | kredi koruması arka plan okuması (zamanlayıcı) | credit-guard | geçti | kayıt yok | kayıt yok | `credit-guard.json`; sandbox okuyamadı | çalışıyor | - | koru |
| Z-BRIDGESWEEP | zamanli | `serve` açılışında bir saatten eski köprü dosyalarının silinmesi | bridge-agy, bridge-clis | geçti | kayıt yok | kayıt yok | silme sayılmıyor | çalışıyor | - | koru |
| Z-ROLLOVER | zamanli | usage.jsonl ay devri | audit, key-spend, spend-window | geçti | kayıt yok | kayıt yok | `usage.jsonl.YYYY-MM` dosyaları; sandbox okuyamadı | çalışıyor | - | koru |
| SCH-ROUTER | zamanli | launchd `dev.keysmith.router` (llama-server üzerinde Gemma) | yok (repo bu plist'i taşımıyor, fabrika kurmuş) | denenmedi: plist ve model dosyası okunamadı; admin 15 Aralık'ta durdurdu (R-20261215-L) | 0 | 0 | yalnız VM-AUTO üzerinden kullanılır; aynı admin ölçümü | kullanılmıyor | VM-AUTO'ya istemci yok; iş GPU ve bellek tutuyor | sor |
| CFG-ALIAS | diger | canlı yapılandırmadaki alias bacakları | explicit-alias, failover-status (doğrulama kodu) | canlı `/healthz` `alias_warnings: 7` | kayıt yok | kayıt yok | `keysmith doctor` ve `/v1/keysmith/routes` `alias_warnings` adları verir; sandbox okuyamadı | bozuk | canlı yapılandırmada 7 kullanılamaz alias bacağı var (/healthz alias_warnings: 7) | düzelt |
| DOC-PREV | diger | README `previous_response_id` anlatımı | uhp-server | README 66. ve 100. satır durumlu zinciri anlatıyor, 295. satır "keysmith stores no response ... 400" diyor; kod ve test durumlu zinciri doğruluyor | kayıt yok | kayıt yok | belge satırı; kullanım kaydı tutulmuyor | bozuk | README 295. satır 66/100. satırlar ve UHP durumlu zincir koduyla çelişiyor | düzelt |
| XDG-TEST | diger | `agents` #22 testinin ortam yalıtımı | agents | `XDG_DATA_HOME` tanımlıyken kırmızı, tanımsızken geçti; ürün doğru davranıyor (fazladan deny), testin beklentisi ortamı saymıyor | kayıt yok | kayıt yok | test satırı; kullanım kaydı tutulmuyor | bozuk | agents #22 testi ortamdaki XDG_DATA_HOME değişkenini yalıtmıyor | düzelt |
| ROUTER-EVAL | diger | yönlendirici değerlendirme kümesi | yok | brief "the repo's own router eval set" diyor; repoda yok (test/fixtures, docs, examples arandı) | kayıt yok | kayıt yok | değerlendirme kümesi repoda yok; kullanım kaydı tutulmuyor | eksik | brief'te anılan yönlendirici değerlendirme kümesi repoda bulunamadı | düzelt |
| TEST-HELPERS | diger | `npm test` keşfinin yardımcı dosyaları | ci-workflow, test-timing | denenmedi: `node --test` varsayılan kalıbı `test/**/*.js` yardımcılarını (stubs, run-cli.js, wait-for.js) da koşar; bu tur yalnız 124 `*.test.js` dosyasını koştu | kayıt yok | kayıt yok | test koşucusu yardımcısı; kullanım kaydı tutulmuyor | denenmedi | bu tur yalnız 124 *.test.js dosyasını koştu; test/**/*.js yardımcıları npm test ile koşulmadı | koru |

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
