# keysmith durumu
Güncelleme: 2026-12-25 18:40
## Canlıda ne var
- Ağ geçidi main 5ff1d674 ile çalışıyor (25 Aralık 17:55'te kuruldu; sağlık 200, 20 kaynak, yüklenemeyen kaynak yok). Bir önceki kurulu uç 4da3f602.
- Art arda hata veren kaynak 10 hatada durur, 2 saatten 24 saate katlanarak bekler ve haber verir. Durdurulan kaynak `keysmith open <kaynak>` ile açılır.
- Görev sınıfı etiketi model ve efor seçer. Anahtar değişince çalışan süreç yeni anahtarı alır.
## Şu an üzerinde çalışılan
- Traycer'ın içinden keysmith'e bağlanma: kod hazır, bağlantı için dar yetkili ayrı bir anahtar gerekiyor (FAB-5842).
## Bitti ama incelenmedi ya da canlıya çıkmadı
- Yok.
## Tıkalı (neyi bekliyor, ne zamandan beri)
- PR 14 ve PR 16 bilerek inmiyor.
- Kiro kaynakları kotası yüzünden 1 Ocak'a kadar kapalı.
## Sahipten gereken (yalnız onun yapabileceği: hesap, anahtar, ödeme, karar)
- Traycer için yalnız agy modellerine izinli bir anahtar açılsın mı?
## Sıradaki 3 iş
- Traycer bağlantısının denenmesi (FAB-5842).
- 1 Ocak'ta Kiro kaynaklarının açılması.
- FAB-1791 ile FAB-5842'deki küçük okuma notları.
