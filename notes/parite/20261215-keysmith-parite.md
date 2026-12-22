# Keysmith özellik paritesi — FAB-5259

Taban: `68e6178e`. Envanter, komut dağıtıcısını, MCP araç kayıtlarını, HTTP ve WebSocket yollarını ve arka plan işlerini kapsar. Eşdeğer yol ve komut adları aynı satırdadır; farklı işlemler ayrı satırlardadır.

- **Works**: Depoda çalışan bir uygulama var. Test sütunu doğrudan kapsamı, yalnızca alt bileşen kapsamını veya doğrudan test olmadığını belirtir. Bu durum canlı ortamda doğrulama anlamına gelmez.
- **Broken**: Depodaki kanıt, özelliğin beklenen davranışı yerine getirmediğini gösterir. **Present but unused**: Özellik mevcut ancak bu denetimin kapsamında bağlı bir tüketici yok veya önceki denetim işi kapalı olarak kaydetti. Kullanım kanıtı bulunmaması tek başına bu durumu göstermez.
- **Unknown**: Hem son 7 gün hem son 30 gün için depodan gerçek kullanım doğrulanamıyor. Test çağrıları gerçek kullanım sayılmaz. `—` öneri gerekmediğini gösterir.

Kullanım sütunundaki `Unknown`, depodan okunamadığı içindir. Çalışan kurulumda gerçek sayıyı `keysmith usage --features` verir: son 7 ve 30 gün, kullanılmayanlar ayrı satırda. Komutlar, MCP araçları ve model istemeyen yollar bu komutun geldiği günden itibaren sayılır; model istekleri eski kayıttan da sayılır.

Yönlendirici (`auto/*`) için 15 Aralık'taki ölçüm, 62 örnek istemde, elle yazılmış etiketlerle uyum: basit kurallar 35 (%56,5), küçük yerel model (qwen2.5:0.5b) 15 (%24,2), her şeye "simple" demek 27 (%43,5). Gemma ve RouteLLM ölçülmedi. Bu yüzden yerel sınıflandırıcı yerine `virtualModels` içindeki `rules` alanı önerilir; ekran kartı gerektirmez.

## CLI

Test adları `test/<ad>.test.js` dosyalarını belirtir.

| Komut | Ne yapar | Test | Durum | Kullanım | Öneri |
| --- | --- | --- | --- | --- | --- |
| `init` | Başlangıç yapılandırmasını oluşturur. | `cli-usage`, `cli-help-config` | Works | Unknown | — |
| `add` | Bir profilden veya özel tanımdan adaptör ekler. | `cli-settings`, `agents`, `cli-workspace-data` | Works | Unknown | — |
| `remove` / `rm` | Adaptörü yapılandırmadan çıkarır. | `agents`, `cli-help-config` | Works | Unknown | — |
| `set` | Adaptör alanlarını gösterir veya değiştirir. | `cli-settings`, `config-edit` | Works | Unknown | — |
| `upgrade` | Bağlı adaptörü güncel yerleşik profille karşılaştırır ve istenirse günceller. | `cli-settings`, `cli-workspace-data` | Works | Unknown | — |
| `enable` | Yapılandırmada adaptörü açar. | `cli-settings`, `cli-pause` | Works | Unknown | — |
| `disable` | Yapılandırmada adaptörü kapatır. | `cli-settings`, `cli-pause` | Works | Unknown | — |
| `close` | Kaynağı veya takma adı kapatma listesine ekler. | `closed-sources` | Works | Unknown | — |
| `open` | Adı kapatma listesinden çıkarır. | `closed-sources` | Works | Unknown | — |
| `closed` | Kapatma listesinin durumunu gösterir. | `closed-sources` | Works | Unknown | — |
| `vision` | Adaptörde görüntü desteğini açar veya kapatır. | `cli-settings` | Works | Unknown | — |
| `tools` | Adaptörün araç çağrısı kipini seçer. | `cli-settings`, `tools-router` | Works | Unknown | — |
| `alias` / `aliases` | Yönlendirme zincirlerini listeler veya düzenler. | `alias-admin`, `explicit-alias`, `local-only-alias` | Works | Unknown | — |
| `route explain` | İsteği hedefe göndermeden yönlendirme kararını gösterir. | `virtual-models`, `cli-pause`, `credit-guard` | Works | Unknown | — |
| `adapters` | Yerleşik profilleri ve eklenmiş adaptörleri listeler. | Profil ve yapılandırma: `harness-profiles`, `config-edit` | Works | Unknown | — |
| `models` | Sunulabilir modelleri listeler; istendiğinde listeyi yeniler. | Model listesi: `unit`, `config-edit` | Works | Unknown | — |
| `serve` | Ağ geçidini ön planda çalıştırır. | `integration`, `scopes`, `audit` | Works | Unknown | — |
| `start` | Ağ geçidini arka planda başlatır. | Süreç ve yapılandırma: `service-paths`, `secrets` | Works | Unknown | — |
| `stop` | Arka plandaki ağ geçidini durdurur. | Süreç ve yapılandırma: `service-paths`, `secrets` | Works | Unknown | — |
| `status` | Ağ geçidi durumunu ve ilgili uyarıları gösterir. | `closed-sources`, `leg-latency`, `service-systemd` | Works | Unknown | — |
| `install-service` | Kullanıcı hizmetlerini launchd veya systemd için kurar. | `service-paths`, `service-systemd` | Works | Unknown | — |
| `uninstall-service` | Kullanıcı hizmetlerini kaldırır. | `service-systemd` | Works | Unknown | — |
| `ui` | Yönetim panelinin adresini verir veya paneli açar. | `ui-cmd` | Works | Unknown | — |
| `chat` | Ağ geçidine tek bir sohbet isteği gönderir. | `chat-usage`, `agents` | Works | Unknown | — |
| `doctor` | Yapılandırmayı, adaptörleri ve isteğe bağlı model yoklamalarını denetler. | `cli-doctor-parallel`, `cli-settings`, `closed-sources` | Works | Unknown | — |
| `tunnel status` | Yapılandırılmış tünelin durumunu gösterir. | Tünel bileşeni: `tunnel`, `tunnel-auth` | Works | Unknown | — |
| `tunnel setup` | Adlandırılmış tüneli yapılandırır. | Tünel bileşeni: `tunnel`, `tunnel-auth` | Works | Unknown | — |
| `tunnel run` | Yapılandırılmış tüneli başlatır. | Tünel bileşeni: `tunnel`, `tunnel-auth` | Works | Unknown | — |
| `usage` | Kullanım kaydını süzer, gruplar ve raporlar. | `cli-usage`, `usage-filters`, `usage-findings` | Works | Unknown | — |
| `usage record` | Dışarıda gerçekleşen kullanımı kayda ekler. | `usage-record`, `usage-record-external` | Works | Unknown | — |
| `quota` | Sağlayıcı kotasını ve ağ geçidi kullanımını gösterir. | `quota`, `quota-view` | Works | Unknown | — |
| `price list` | Modellere uygulanan fiyatları listeler. | `price`, `price-usage-report` | Works | Unknown | — |
| `price set` | Yerel fiyat tarifesini düzenler. | `price`, `price-usage-report` | Works | Unknown | — |
| `config get` | Yapılandırma alanını okur. | `config-edit`, `cli-help-config` | Works | Unknown | — |
| `config set` | Yapılandırma alanını yazar. | `config-edit`, `cli-help-config` | Works | Unknown | — |
| `config unset` | Yapılandırma alanını kaldırır. | `config-edit`, `cli-help-config` | Works | Unknown | — |
| `source enable` | Bir kaynak profilini bağlar veya açar. | `source`, `kilo-gateway`, `litellm-profile` | Works | Unknown | — |
| `source disable` | Bağlı kaynağı kapatır. | `source`, `catalogue-routing-limits` | Works | Unknown | — |
| `source list` | Kaynak profillerini ve yerel bağlantı durumlarını gösterir. | `source` | Works | Unknown | — |
| `discover` | Keşif açıkken adaptörün ücretsiz modellerini listeler. | `discover`, `batch-free-list` | Works | Unknown | — |
| `batch submit` | Bir istek dosyasını sağlayıcıya toplu iş olarak gönderir. | `batch`, `batch-submit-cap`, `closed-sources` | Works | Unknown | — |
| `batch status` | Toplu işlerin durumunu listeler veya yeniler. | `batch`, `batch-review` | Works | Unknown | — |
| `batch results` | Toplu iş sonuçlarını alır. | `batch`, `batch-review` | Works | Unknown | — |
| `batch cancel` | Toplu işin iptalini ister. | `batch`, `batch-review` | Works | Unknown | — |
| `key add` | İstemci erişim anahtarı oluşturur. | `key-admin`, `key-out-force`, `key-cli-lock` | Works | Unknown | — |
| `key list` | İstemci erişim anahtarlarını listeler. | `key-admin`, `keysec` | Works | Unknown | — |
| `key scope` | Anahtarın kapsamını ve sınırlarını düzenler. | `key-admin`, `key-limits`, `scopes` | Works | Unknown | — |
| `key who-can` | Bir hedefe hangi anahtarların erişebildiğini gösterir. | `key-admin` | Works | Unknown | — |
| `key revoke` | Erişim anahtarını iptal eder. | `key-admin`, `key-reload` | Works | Unknown | — |
| `key usage` | Anahtara göre kullanım raporlar. | `key-admin`, `cli-usage` | Works | Unknown | — |
| `spend list` | Harcama sınırlarını listeler. | `spend-admin`, `spend-window` | Works | Unknown | — |
| `spend set` | Harcama sınırını ekler veya değiştirir. | `spend-admin`, `spend-reload` | Works | Unknown | — |
| `spend clear` | Harcama sınırını kaldırır. | `spend-admin`, `spend-window` | Works | Unknown | — |
| `scrub-logs` | Günlüklerdeki hassas değerleri karartır. | `secrets`, `keysec` | Works | Unknown | — |
| `mcp` | MCP sunucusunu stdio üzerinden çalıştırır. | `mcp-core`, `mcp-reload` | Works | Unknown | — |
| `mcp --register` | Yerel MCP istemcilerine sunucu kaydı ekler. | `mcp-core` | Works | Unknown | — |
| `mcp --setup` | MCP istemcisi için elle kurulum örneğini gösterir. | `mcp-core` | Works | Unknown | — |
| `help` / `--help` / `-h` | Genel veya komuta özgü yardımı gösterir. | `help-safe`, `cli-help-config` | Works | Unknown | — |
| `version` / `--version` / `-v` | Paket sürümünü gösterir. | `entrypoint`, `help-safe` | Works | Unknown | — |

## MCP araçları

| Araç | Ne yapar | Test | Durum | Kullanım | Öneri |
| --- | --- | --- | --- | --- | --- |
| `keysmith_status` | Ağ geçidi ve yapılandırma durumunu özetler. | `mcp-read`, `mcp-core` | Works | Unknown | — |
| `keysmith_sources` | Kaynakları ve durumlarını listeler. | `mcp-read` | Works | Unknown | — |
| `keysmith_source_models` | Kaynağın sunduğu ve yapılandırdığı modelleri listeler. | `mcp-read` | Works | Unknown | — |
| `keysmith_test` | Seçilen kaynak veya model için yoklama çalıştırır. | `mcp-read` | Works | Unknown | — |
| `keysmith_usage` | Filtrelenmiş kullanım özeti verir. | `mcp-read`, `mcp-usage-daily` | Works | Unknown | — |
| `keysmith_approved` | Onaylı modelleri listeler. | `mcp-read` | Works | Unknown | — |
| `keysmith_quota` | Kota özetini getirir. | `mcp-read`, `quota-view` | Works | Unknown | — |
| `keysmith_source_add` | Bir kaynak profili ekler. | `mcp-write` | Works | Unknown | — |
| `keysmith_source_enable` | Bir kaynağı etkinleştirir. | `mcp-write` | Works | Unknown | — |
| `keysmith_source_disable` | Bir kaynağı devre dışı bırakır. | `mcp-write` | Works | Unknown | — |
| `keysmith_source_set_models` | Kaynağın yapılandırılmış model listesini değiştirir. | `mcp-write` | Works | Unknown | — |
| `keysmith_model_approve` | Bir modeli onaylı listeye ekler. | `mcp-write` | Works | Unknown | — |
| `keysmith_model_revoke` | Bir modeli onaylı listeden çıkarır. | `mcp-write` | Works | Unknown | — |
| `keysmith_reload` | Yapılandırmayı denetler, yönetilen ağ geçidi hizmetini yeniden başlatır ve sağlık yoklamasını bekler. | `mcp-reload`, `service-reload` | Works | Unknown | — |

## Ağ geçidi

| Yol | Ne yapar | Test | Durum | Kullanım | Öneri |
| --- | --- | --- | --- | --- | --- |
| `POST /v1/chat/completions` | OpenAI biçiminde sohbet ve akış sunar. | `integration`, `relay`, `wire-conformance` | Works | Unknown | — |
| `POST /v1/messages` | Anthropic biçiminde mesaj ve akış sunar. | `messages-relay`, `wire-conformance` | Works | Unknown | — |
| `POST /v1/messages/count_tokens` | Mesaj girdisinin token sayısını hesaplar. | `count-tokens` | Works | Unknown | — |
| `POST /v1/responses` | Responses isteği oluşturur; araç ve durumlu istek biçimlerini destekler. | `tools-responses`, `uhp-server`, `wire-conformance` | Works | Unknown | — |
| `GET /v1/responses/:id` / `GET /responses/:id` | Saklanan yanıtı kimliğiyle getirir. | `uhp-server` | Works | Unknown | — |
| `POST /v1/embeddings` | Uyumlu adaptörle gömme vektörü üretir. | `relay`, `closed-sources` | Works | Unknown | — |
| `GET /v1/models` / `GET /models` | İstemcinin görebildiği modelleri listeler. | `integration`, `scopes` | Works | Unknown | — |
| `GET /v1/keysmith/routes` | Uygun hedefleri ve takma ad zincirlerini gösterir. | `failover-status`, `explicit-alias` | Works | Unknown | — |
| `GET /v1/keysmith/usage` | Kullanım kayıtlarını süzer ve özetler. | `usage-filters`, `cli-usage` | Works | Unknown | — |
| `GET /v1/keysmith/metrics` | Prometheus ölçümlerini sunar. | `metrics` | Works | Unknown | — |
| `GET /v1/keysmith/breakers` | Devre kesicilerin durumunu gösterir. | `circuit-breaker-gateway` | Works | Unknown | — |
| `POST /v1/keysmith/breakers/reset` | Devre kesici durumunu sıfırlar. | `circuit-breaker-gateway` | Works | Unknown | — |
| `GET /v1/keysmith/leg-latency` | Yönlendirme bacakları için son gecikme ölçümlerini gösterir. | `leg-latency`, `latency-order` | Works | Unknown | — |
| `GET /.well-known/uhp` / `GET /v1/uhp` / `GET /uhp` | UHP keşif belgesini sunar. | `uhp-server` | Works | Unknown | — |
| `GET /v1/harnesses` / `GET /harnesses` | UHP harness listesini verir. | `uhp-server` | Works | Unknown | — |
| `GET /v1/harnesses/:id` / `GET /harnesses/:id` | Bir UHP harness tanımını getirir. | `uhp-server` | Works | Unknown | — |
| `GET /v1/harnesses/:id/models` / `GET /harnesses/:id/models` | Bir UHP harness model listesini getirir. | `uhp-server` | Works | Unknown | — |
| `POST /v1/systemone` / `POST /v1/decisions` | Yapılandırılmış karar adaptörüne istek iletir. | `decision-route`, `closed-sources` | Works | Unknown | — |
| `GET /v1/keysmith/decision/models` | Karar uç noktasının modellerini listeler. | `decision-route` | Works | Unknown | — |
| `GET /v1/live/gemini` (WebSocket) | Gemini Live oturumunu aktarır. | `ws-relay`, `closed-sources` | Works | Unknown | — |
| `POST /v1/batches` | Toplu iş API'si açıkken metin isteklerinden bir toplu iş oluşturur. | `batch-http`, `closed-sources` | Works | Unknown | — |
| `GET /v1/batches/:id` | Toplu iş durumunu döndürür. | `batch-http` | Works | Unknown | — |
| `GET /v1/batches/:id/results` | Toplu iş sonuçlarını NDJSON biçiminde döndürür. | `batch-http` | Works | Unknown | — |
| `POST /v1/batches/:id/cancel` | Toplu işin iptalini ister. | `batch-http`, `closed-sources` | Works | Unknown | — |
| `/mcp` (Streamable HTTP) | HTTP erişimi açıkken MCP oturumunu, araç listesini ve araç çağrılarını taşır. | `mcp-http`, `mcp-reserved-name` | Works | Unknown | — |
| `GET /status` / `GET /` | Ağ geçidi durum sayfasını sunar. | `status-page-escape`, `scopes` | Works | Unknown | — |
| `POST /status` / `POST /` | Durum sayfası için oturum açar. | `secrets`, `scopes` | Works | Unknown | — |
| `GET /healthz` | Sağlık yoklamasını yanıtlar. | `integration` | Works | Unknown | — |
| `GET /ui` | Yönetim panelini veya giriş ekranını sunar. | `ui-auth`, `ui-read` | Works | Unknown | — |
| `POST /ui/login` | Yönetim paneli oturumu açar. | `ui-auth` | Works | Unknown | — |
| `GET /ui/api/session` | Panel oturumu bilgilerini döndürür. | `ui-auth`, `ui-keys` | Works | Unknown | — |
| `POST /ui/api/logout` | Panel oturumunu kapatır. | `ui-auth` | Works | Unknown | — |
| `GET /ui/api/status` | Panel için durum verisini döndürür. | `ui-read` | Works | Unknown | — |
| `GET /ui/api/sources` | Panel için kaynak ayarlarını döndürür. | `ui-read`, `ui-sources` | Works | Unknown | — |
| `POST /ui/api/sources/toggle` | Bir kaynağı açar veya kapatır. | `ui-sources` | Works | Unknown | — |
| `POST /ui/api/sources/models` | Bir kaynağın model ayarlarını değiştirir. | `ui-sources` | Works | Unknown | — |
| `GET /ui/api/routes` | Panel için yönlendirme tablosunu döndürür. | `ui-read`, `ui-routes` | Works | Unknown | — |
| `POST /ui/api/routes/alias` | Takma ad zincirini düzenler. | `ui-routes` | Works | Unknown | — |
| `POST /ui/api/routes/explain` | Yönlendirme kararını simüle eder. | `ui-routes` | Works | Unknown | — |
| `GET /ui/api/keys` | Erişim anahtarlarının durumunu listeler. | `ui-read`, `ui-keys` | Works | Unknown | — |
| `POST /ui/api/keys` | Erişim anahtarı oluşturur. | `ui-keys` | Works | Unknown | — |
| `POST /ui/api/keys/scope` | Anahtar kapsamını değiştirir. | `ui-keys` | Works | Unknown | — |
| `POST /ui/api/keys/disable` | Anahtarın etkinlik durumunu değiştirir. | `ui-keys` | Works | Unknown | — |
| `POST /ui/api/keys/revoke` | Erişim anahtarını iptal eder. | `ui-keys` | Works | Unknown | — |
| `GET /ui/api/usage` | Panel için kullanım özeti verir. | `ui-usage`, `ui-spend` | Works | Unknown | — |
| `GET /ui/api/log` | Panel için filtrelenmiş istek günlüğünü verir. | `ui-usage` | Works | Unknown | — |
| `GET /ui/api/log.csv` | Filtrelenmiş günlüğü CSV biçiminde verir. | `ui-usage` | Works | Unknown | — |
| `POST /ui/api/spend` | Harcama sınırı yazar. | `ui-spend` | Works | Unknown | — |
| `POST /ui/api/spend/clear` | Harcama sınırını kaldırır. | `ui-spend` | Works | Unknown | — |
| `auto/*` (model seçimi) | Sanal model üzerinden hedef adaptörü seçer. Depoda örnek yapılandırma var, hazır bir istemci bağlantısı yok. | `virtual-models`, `virtual-disabled-leg` | Present but unused | Unknown | Connect |

## Zamanlanmış işler ve otomatik bakım

| İş | Ne yapar | Test | Durum | Kullanım | Öneri |
| --- | --- | --- | --- | --- | --- |
| Ağ geçidi kullanıcı hizmeti | Oturum açıldığında ağ geçidini başlatır; launchd ve systemd desteklenir. | Hizmet tanımı ve sahte hizmet yöneticisi: `service-paths`, `service-systemd` | Works | Unknown | — |
| Tünel kullanıcı hizmeti | Yapılandırılmış adlandırılmış tüneli hizmet olarak çalıştırır. | Hizmet tanımı ve sahte hizmet yöneticisi: `service-paths`, `service-systemd` | Works | Unknown | — |
| Kredi koruması yoklaması | Etkinleştirildiğinde arka planda sağlayıcı kredi durumunu yeniler. | `credit-guard`, `credit-guard-off` | Works | Unknown | — |
| Köprü açılış temizliği | Ağ geçidi açılırken önceki köprü oturumlarının eski geçici dosyalarını temizler. | Temizleme bileşeni: `bridge-clis` | Works | Unknown | — |
| Kullanım günlüğü ay devri | Ay değişiminden sonraki ilk yazmada önceki ayı arşivler. | `audit` | Works | Unknown | — |
| Harici yönlendirici hizmeti | Önceki denetim bu hizmeti kapalı kaydetti. Bu tabanda hizmet tanımı yok; dağıtım durumu yeniden doğrulanmadı. | Hizmet testi yok; ağ geçidi model seçimi: `virtual-models` | Present but unused | Unknown | Remove |
