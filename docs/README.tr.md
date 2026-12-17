# Splat Real Estate Viewer

Hazir splat viewer altyapisini markali bir emlak viewer sitesine baglamak icin MVP iskeleti.

## Calistirma

```bash
npm run admin:bootstrap
npm start
```

Ilk komut guclu bir admin sifresi uretir ve terminalde bir kez gosterir. Yalnizca tuzlanmis `scrypt` ozeti `storage/admin-auth.json` dosyasina yazilir; duz metin sifre kaydedilmez.

Yerel ve production Node sunucusu `127.0.0.1` adresine baglanir. Production dis erisimi Caddy uzerinden saglanir; HTTPS `PUBLIC_ORIGIN`, `TRUST_PROXY=loopback`, PostgreSQL ve en az 32 baytlik `ANALYTICS_HASH_SECRET` zorunludur. Node portu dogrudan internete acilmaz. `/api/health` process canliligini, `/api/ready` ise veri katmani dahil trafik hazirligini bildirir.

Admin kontrol paneli:

```text
http://localhost:4173/admin
```

Alici viewer linkleri admin panelde tokenli olarak uretilir; token zorunluysa duz `/v/{slug}` linki 403 verir.

## Su Anki Durum

Acik kaynak PlayCanvas/SuperSplat render katmani local script olarak entegre edildi. `.sog` export dosyalari dogrudan acilir; `.ply` yuklemeleri kaynak dosya korunarak otomatik SOG formatina donusturulur ve markasiz viewer kabugunda gosterilir.

MVP'de bulunan ana parcalar:

- Markali viewer sayfasi
- PlayCanvas `gsplat` tabanli local viewer runtime'i: `/downloads/viewer/viewer.js`
- PLY yuklemelerinde kuyruklu ve hata halinde PLY'ye geri donen otomatik SOG optimizasyonu
- Dusuk donanimda adaptif render cozunurlugu ve arka plan sekmesinde WebGL duraklatma
- WebGL demo/fallback sahnesi
- Viewer config sistemi
- Kaynak dosya secimiyle baslayan admin portfoy olusturma formu
- Telefon numarasi varsa otomatik WhatsApp, yoksa e-mail iletisim linki
- Tokenli alici paylasim linkleri
- Link aktif/pasif kontrolu
- Token zorunlu/opsiyonel ayari ve token yenileme
- Erisim limiti ve son kullanma tarihi
- Ziyaret sayaci sifirlama
- Her viewer acilisini tek ziyaret, kalici tarayici kimligini ayri oturum olarak sayan analiz modeli
- Event toplama ve admin ozet metrikleri
- Anonim CSV/JSON rapor disari aktarma
- Prospektif 3D Viewer / kontrol grubu deneyi ve orneklem korumali karsilastirma
- Atomik JSON yazimi, otomatik/manuel yedek ve dogrulanmis geri yukleme
- Mevcut portfoy duzenleme
- Sifreli admin girisi, guvenli oturum, CSRF korumasi ve basarisiz giris siniri
- Analitik detay: event tipleri, unique session, contact/share, supheli event, hotspot ilgisi

## Proje Yapisi

```text
app/                 Frontend viewer ve admin arayuzu
app/src/             UI, analytics ve viewer adapter kodlari
data/viewers.json    Ev, marka, erisim ve viewer configleri
server/server.mjs    Statik server + API + event logging
server/splatOptimization.mjs PLY -> SOG donusum kuyrugu ve guvenli fallback
server/splat-source-cli.mjs Mevcut portfoyu dogrulanmis SOG kaynagina gecirme komutu
server/adminAuth.mjs Admin sifresi, oturum, CSRF ve giris siniri
server/dataSafety.mjs Atomik yazma, checksum, yedek ve restore
server/dataStore.mjs Dosya/PostgreSQL veri erisim katmani
server/database-cli.mjs Sema, migration, verify ve mirror komutlari
server/adminExport.mjs Anonim CSV/JSON rapor uretimi
server/experiment.mjs Deney grubu dogrulama, baseline ve karsilastirma
storage/             Runtime event/access dosyalari
storage/backups/     En fazla 12 rotasyonlu veri yedegi
downloads/           Yuklenen splatler ve local viewer runtime dosyalari
server/database-schema.sql PostgreSQL semasi
server/POSTGRESQL.md PostgreSQL guvenli gecis rehberi
docs/                Workflow ve teknik notlar
```

## Admin Sifresi

Admin paneli ve tum `/api/admin/*` yonetim rotalari giris gerektirir. Alici viewer linkleri hesap veya admin sifresi istemez.

Sifre unutulursa proje klasorunde su komut calistirilir:

```bash
npm run admin:reset-password
```

Komut yeni bir sifre uretir, eski sifreyi gecersiz kilar ve acik admin oturumlarini sonraki istekte kapatir. Portfoyler, splat dosyalari, erisim sayaclari ve analitik veriler degismez.

## Admin API

```text
GET    /api/admin/auth/status
POST   /api/admin/auth/login
POST   /api/admin/auth/logout
GET    /api/admin/summary[?from=ISO&to=ISO]
GET    /api/admin/database/status
GET    /api/admin/export.csv[?from=ISO&to=ISO]
GET    /api/admin/export.json[?from=ISO&to=ISO]
GET    /api/admin/backups
POST   /api/admin/backups
POST   /api/admin/backups/:id/restore
POST   /api/admin/source-files/:slug
POST   /api/admin/viewers
PATCH  /api/admin/viewers/:slug
POST   /api/admin/viewers/:slug/upload-splat
POST   /api/admin/viewers/:slug/reset-access
```

## Ziyaret Sayimi

- Her viewer sayfa acilisinda yeni bir `visitId` uretilir ve sayac bir kez artar.
- Ayni `visitId` ile yinelenen `view_start` event'i tekrar sayilmaz.
- Admin `preview=1` ve capture acilislari da ziyaret sayacina girer; bu eventler musteri davranis ornekleminde audit olarak ayri tutulur.
- `sessionId` tarayicida kalici tutulur; boylece ayni kullanicinin yeni acilislari ziyaret sayisini artirirken unique session sayisini sisirmez.
- Eszamanli ziyaret guncellemeleri siraya alinir; iki farkli acilis ayni anda geldigi zaman artislardan biri kaybolmaz.
- `GET /api/admin/summary` yanitindaki `totalVisits`, tum portfoylerin yerel ziyaret sayaclarinin sunucuda hesaplanan toplamidir.
- Admin panel toplam ve satir sayaclarini 5 saniyede bir yeniler. Eski sayac degerleri korunur; yeni model yalnizca sonraki acilislari bu kurallarla ekler.

## Navigation Point Analitigi

- Step moduna ilk giriste gorunen nokta ve sonraki her farkli nokta gecisi tek bir `navigation_step` eventi uretir.
- Event kaynagi `mode`, `button`, `keyboard` veya `wheel` olarak kaydedilir; point id, ad, sira ve toplam bilgisi payload icinde tutulur.
- Ayni point durumu art arda ikinci kez sayilmaz. Baska bir pointe gecip geri donmek yeni ve gecerli bir goruntuleme olarak sayilir.
- Admin panel guncel navigation point listesini kayitli sirasiyla ve sifir degerleriyle gosterir; eski point adlari event arsivinde korunur ancak guncel listede gosterilmez.
- Point kalma suresi yalnizca sekme gorunurken olculur; point degisimi, Step modundan cikis, sekmenin gizlenmesi veya sayfanin kapanmasi aktif sure parcasini kapatir.
- 250 ms altindaki gecis gurultusu sayilmaz ve tek bir sure parcasi sunucuda en fazla 30 dakika kabul edilir.
- Ayni point goruntulemesine ait bolunmus sure parcalari benzersiz `viewId` ile tek olcum sayilir; toplam sure birikirken ortalama ornek sayisi sismez.
- Admin her point icin goruntuleme, sure olcumu, toplam sure ve ortalama sureyi birlikte gosterir; eski goruntulemeler icin olcum farkini acikca belirtir.
- Preview ve capture eventleri audit olarak saklanir ve temiz musteri davranis sayaclarina eklenmez.

## Analitik Tarih Filtresi

- Admin davranis analizi varsayilan olarak tum zamanlari gosterir; Bugun, Son 7 gun, Son 30 gun ve ozel baslangic/bitis araligi secilebilir.
- Filtre event, iletisim, paylasim, supheli trafik, unique session, ortalama sure, gezinme modu ve navigation point analizlerine uygulanir.
- Ziyaret toplami, portfoy erisim hakki ve satir ziyaret sayaclari tarih filtresinden etkilenmez.
- Istemci yerel takvim gunlerini ISO araligina cevirir; bitis tarihi secilen gunun tamamini kapsar.
- Eksik, ters, gecersiz veya 5 yildan uzun araliklar sunucuda `400` ile reddedilir.
- Tum zamanlar ozeti mevcut artimli bellek cache'ini kullanir. Filtreli aralik ilk sorguda event gecmisinden kurulur, LRU cache'te tutulur ve yeni eventlerle artimli guncellenir; 5 saniyelik admin yenilemesi event dosyasini yeniden parse etmez.

## Anonim Ziyaretci Profili

- Temiz anonim oturumlar cihaz tipi, tarayici, isletim sistemi, trafik kaynagi, trafik kanali ve UTM kampanyasi olarak gruplanir.
- Cihaz verisi istek anindaki user-agent ve gerekli durumda viewport genisliginden uretilir. Ham user-agent yalnizca bu hesap ve bot kontrolu sirasinda gecici kullanilir; event arsivine yazilmaz. Kalici kayitta yalnizca `desktop/mobile/tablet/other`, tarayici ailesi ve isletim sistemi ailesi bulunur.
- Yeni `view_start` eventleri yalnizca `utm_source`, `utm_medium`, `utm_campaign` ve dis referrer hostname bilgisini tasir.
- Tam referrer URL'si, referrer yolu/query'si, sayfa query string'i ve `t` paylasim tokeni analitik payload'a eklenmez.
- Eski eventlerde acquisition alani olmadigi icin trafik kaynagi `Bilinmiyor` olarak kalir; bu ziyaretler yanlis bicimde dogrudan trafik sayilmaz.
- Niyet sinyali kisi veya satin alma karari degildir. Anonim oturumdaki iletisim, paylasim, goruntuleme suresi, navigation point gecisi, bilgi paneli, fullscreen ve viewer etkilesimlerinden `Kesif`, `Orta` veya `Yuksek` davranis sinyali uretilir.
- Iletisim tiklamasi dogrudan yuksek sinyal kabul edilir. Yalnizca uzun sure acik kalmis, etkilesimsiz bir sekme tek basina yuksek sayilmaz.
- Tum profil kirilimlari secili admin tarih filtresine uyar; audit, bot skoru yuksek ve rate-limited eventler profil hesaplarina girmez.
- Acquisition payload sunucuda izinli dort alana indirgenir, alanlar 80 karakterde sinirlanir ve guvensiz nested object anahtarlari reddedilir.
- Admin otomatik yenilemesi acik portfoy detaylarini korur; analiz paneli polling sirasinda kapanmaz.

## Donusum Hunisi ve Portfoy Karsilastirmasi

- Huni secili tarih araligindaki temiz benzersiz anonim oturumlari Oturum, Etkilesim, Bilgi paneli, Iletisim secimi ve Iletisim tiklamasi asamalarinda gosterir.
- Bir oturum ayni asamada en fazla bir kez sayilir. Iletisim tiklamasi bilgi ve iletisim secimi asamalarini da tamamlanmis kabul eder; huni bu nedenle geriye dogru buyumez.
- Etkilesim; en az 30 saniye sure, navigation point gecisi, viewer etkilesimi, fullscreen, paylasim, bilgi paneli veya iletisim davranislarindan en az biridir.
- Portfoy karsilastirmasi oturum, etkilesim orani, yuksek niyet orani, benzersiz iletisim donusumu, benzersiz paylasim ve ortalama sureyi yan yana gosterir.
- Bes oturumdan az ornekler Az ornek olarak isaretlenir. Sistem satis puani veya satis garantisi uretmez; oranlar yalnizca gozlenen site davranisini anlatir.
- Huni ve karsilastirma audit, yuksek bot skoru ve rate-limited eventleri disarida tutar; admin tarih filtresine uyar. Erisim hakki icin tutulan toplam ziyaret sayaci ayri kalir.
## 3D Viewer / Kontrol Deneyi

- Her portfoy 3D Viewer, Kontrol / standart ilan veya Deneye dahil degil grubundadir.
- Deney prospektif calisir. Mevcut eski portfoyler otomatik siniflandirilmaz; varsayilan olarak deney disinda kalir.
- Gruba atanmis kayitlarda takip baslangic tarihi zorunludur. 3D kaydinin bu tarihten onceki temiz oturum ve iletisimleri baseline olarak kilitlenir ve karsilastirmaya girmez.
- 3D Viewer grubunun goruntuleme ve iletisim degerleri anonim analitikten otomatik gelir. Kontrol grubunun standart ilan goruntuleme ve iletisim degerleri admin tarafindan manuel girilir.
- Kontrol kaydi splat dosyasi kullanmaz, aktif alici linki olusturmaz ve halka acik viewer olarak servis edilmez.
- Her iki grupta en az 5 takipli portfoy ve 20 goruntuleme olusmadan oran farklari gosterilmez. Ortalama satis suresi farki icin her grupta en az 3 tarihli satis gerekir.
- Gosterilen farklar gozlemseldir ve tek basina 3D viewer'in satisi nedensel olarak artirdigini kanitlamaz. Deney atamasi ve saha kosullari raporla birlikte degerlendirilmelidir.
- CSV/JSON raporu deney grubunu, metrik kaynagini ve yalnizca takip donemine giren karsilastirma degerlerini de tasir.

Deney modeli kontrolu:

~~~bash
npm run test:experiment
~~~

## Satis Sonucu Takibi

- Satis sureci yalnizca admin panelinde tutulur; alici viewer API yanitina eklenmez.
- Durum Satista, Gorusmede, Satildi veya Yayindan kaldirildi olabilir. Fiziksel gezi ve teklif adetleri admin tarafindan manuel girilir.
- 3D oturum ve online iletisim degerleri temiz anonim davranis verisinden tum zamanlar icin otomatik hesaplanir. Admin davranis tarih filtresi bu sonuc zincirini degistirmez.
- Satildi durumu satis tarihi gerektirir; satis tarihi takip baslangicindan once olamaz. Satis fiyati opsiyoneldir.
- Sonuc tablosu portfoy durumunu, otomatik online sinyalleri, manuel saha sonuclarini ve takip suresini birlikte gosterir.
- Sistem alici hesabi, ad, telefon veya e-posta kaydetmez. Surec notlarina kisisel veri yazilmamali; not 800, satis fiyati etiketi 80 karakterle sinirlidir.
- Bu alanlar gozlenen ve manuel bildirilen sonuclari raporlar; satis puani, tahmin veya garanti uretmez.
## Veri Guvenligi ve Raporlama

- `data/viewers.json` ve `storage/access.json` gecici dosyaya yazilip atomik olarak degistirilir; yarim JSON dosyasi birakma riski azaltilir.
- `storage/events.jsonl` normal calismada append-only kalir ve event yazmalari tek bir kuyrukta siralanir. Yalnizca admin onayli retention temizligi dosyayi atomik olarak yeniden yazar.
- Yeni eventlerde ham IP yerine anahtarlanmis HMAC-SHA256 ozeti kullanilir ve baglanti gunu hash girdisine katilir. Windows supervisor `ANALYTICS_HASH_SECRET` degerini DPAPI korumali kalici kayittan yukler; production bu deger yoksa baslamaz. Yalnizca manuel development baslangicinda deger verilmezse process-omurlu gecici anahtar uretilir.
- Eski ham user-agent kayitlari sunucu acilisinda algilanir. Sistem once `pre-privacy` yedegi alir, `view_start` kayitlarini kaba anonim profile donusturur ve ham alani PostgreSQL ile JSONL aynasindan kaldirir.
- `storage/admin-auth.json` yalnizca tuzlanmis parola ozetini tutar; normal veri yedeklerine dahil edilmez ve veri restore islemi admin sifresini geri sarmaz.
- Sunucu acilisinda en fazla 24 saatte bir otomatik yedek alinir. Admin panelden ayrica manuel yedek olusturulabilir.
- Her yedek portfoy configlerini, erisim sayaclarini ve event arsivini SHA-256 manifestiyle birlikte saklar. En yeni 12 yedek rotasyonla korunur.
- Geri yuklemeden once secilen yedek checksum ve JSON/JSONL semasi acisindan dogrulanir; mevcut durum ayrica `pre-restore` yedegi olarak saklanir.
- Restore tamamlaninca analitik bellek cache'i event arsivinden sifirdan kurulur. Eski bir yedekte ham user-agent varsa restore akisi bunu yeniden anonimlestirir. Portfoy tokenleri, sayaclar ve eventler secilen yedegin zamanina geri doner.
- Analitik saklama varsayilanlari temiz event icin 730, supheli event icin 90, audit event icin 180 gundur. `ANALYTICS_CLEAN_RETENTION_DAYS`, `ANALYTICS_SUSPICIOUS_RETENTION_DAYS` ve `ANALYTICS_AUDIT_RETENTION_DAYS` ile 7-3650 gun arasinda ayarlanabilir.
- Saklama temizligi kendiliginden veri silmez. Admin paneli suresi dolan kayitlari kategori bazinda onizler; onaydan sonra `pre-retention` yedegi alir, PostgreSQL ve JSONL aynasini birlikte temizler ve analitik cache'ini yeniden kurar.
- Yedekler buyuk `.ply`/`.sog` dosyalarini kopyalamaz; `downloads/` ayri dosya depolama/yedekleme politikasina tabidir.
- CSV ve JSON raporlari secili admin tarih filtresini kullanir; deney ozeti ile portfoy bazli grup/karsilastirma metriklerini de tasir. Token, iletisim bilgisi, serbest not, IP hash'i ve ham session/visit kimlikleri rapora girmez.
- CSV hucreleri spreadsheet formula enjeksiyonuna karsi guvenli bicimde escape edilir ve Excel uyumu icin UTF-8 BOM ile indirilir.

Veri butunlugu kontrolu:

```bash
npm run test:data-safety
npm run test:traffic-privacy
npm run test:experiment
```

Tum kontroller:

~~~bash
npm test
~~~

## PostgreSQL Veri Katmani

- Varsayilan `DATA_BACKEND=file` modu mevcut JSON/JSONL calisma bicimini korur; PostgreSQL kendiliginden etkinlesmez.
- `server/database-schema.sql` portfoy, erisim, oturum, ziyaret kimligi, event ve migration tablolarini olusturur.
- `npm run db:migrate` canli dosyalari tek transaction icinde aktarir; bos olmayan veritabanina `--force` olmadan yazmaz.
- `npm run db:verify` dosya ve veritabani snapshot'larinin kayit sayilarini ve SHA-256 ozetlerini karsilastirir.
- PostgreSQL modunda JSON/JSONL uyumluluk aynalari guncellenmeye devam eder; kontrollu geri donus `DATA_BACKEND=file` ile yapilir.
- Windows yerel kurulumunda DPAPI korumali PostgreSQL kimligi ve analytics HMAC secret'i `npm run start:postgres:local` veya `SplatViewerNode` tarafindan yalnizca bellekte cozulur.
- Kalici yerel HMAC secret'i ilk kez `npm run analytics:secret:ensure` ile uretilir; komut idempotenttir ve mevcut anahtari degistirmez. `npm run analytics:secret:status` yalnizca fingerprint, entropi ve ACL durumunu gosterir.
- `storage/analytics-hash.dpapi.json` yalnizca DPAPI ciphertext tutar, kaynak kontrolu disindadir ve ACL'i mevcut kullanici, SYSTEM ve Administrators ile sinirlidir.
- `SplatViewerNode` viewer supervisorunu calistirir; bagimsiz `SplatViewerWatchdog` secretsiz supervisor heartbeat kaydini her dakika denetler, dis sonlandirma ve sahipsiz Node surecinden otomatik toparlanir. Bilincli `viewer:startup:stop` iki gorevi de disable eder, `viewer:startup:run` tekrar enable eder.
- Windows viewer, watchdog ve PostgreSQL yedek gorevleri `wscript.exe //B` ile allowlistli `background-task-launcher.vbs` uzerinden konsolsuz calisir; masaustunda PowerShell/Windows Terminal penceresi acmaz.
- Kurulum ve devreye alma sirasi [server/POSTGRESQL.md](server/POSTGRESQL.md) dosyasindadir.
- Domain, Caddy, HTTPS ve production ortami [deployment/PRODUCTION.md](deployment/PRODUCTION.md) dosyasindadir.
- Production baslatmadan once `npm run production:preflight -- --env <production-environment-file>` komutu secret, PostgreSQL/TLS, retention, domain ve Caddy readiness ayarlarini fail-closed dogrular.
- `npm run production:release` yalnizca immutable uygulama dosyalarini SHA-256 manifestli `release-output/` paketine alir; musteri verisi, splat/logo uploadlari, loglar, yedekler ve gercek env/secret dosyalari pakete girmez.
- `npm run production:release:verify -- --release <dizin> --manifest-sha256 <guvenilir-hash>` transfer oncesi ve sunucuda manifest dahil degisen, eksik veya listesiz dosyalari reddeder.
- `npm run production:handoff -- --release <dizin> --release-manifest-sha256 <guvenilir-hash>` dogrulanmis release ile ilk kurulum operator araclarini secretsiz, tek SHA-256 kontrollu `.tar.gz` teslim paketinde birlestirir.
- Linux ilk kurulumunda `npm run production:host-bootstrap:linux -- plan --production-env <mutlak-yol> --caddy-env <mutlak-yol>` salt-okunur islem plani verir; ayni komut `apply` ile hesap, dizin, izin ve unit/config kurulumunu servis baslatmadan uygular.
- Linux sunucuda `npm run production:host-check:linux -- --phase prepared` ilk aktivasyon oncesi hesaplari, izinleri, servis dosyalarini, portlari ve yapilandirmayi salt okunur denetler; aktivasyondan sonra `--phase live` servis ve PostgreSQL readiness durumunu da dogrular.
- Linux sunucuda `production:activate:linux` temiz release dogrulama, lockfile kurulumu, mutable baglar, preflight, atomik aktivasyon ve readiness hatasinda otomatik geri donus yapar; `production:rollback:linux` hedef release hash'ini tekrar zorunlu tutar.
- Linux servis sablonlari `deployment/systemd/` altindadir. Public domain acildiktan sonra `npm run production:smoke -- --origin https://<domain>` HTTPS yonlendirme, readiness ve guvenlik headerlarini dogrular.

## Link Guvenligi

- Her viewer icin `access.shareToken` uretilir.
- `access.tokenRequired` aciksa alici linki `/v/{slug}?t={token}` formatindadir.
- Token eksik veya hataliysa viewer config endpoint'i 403 dondurur.
- Yerel splat dosyasi rotasi da ayni tokeni, aktiflik durumunu ve son kullanma tarihini kontrol eder; ham asset URL'si token olmadan acilmaz.
- Zaman damgali splat dosyalari basarili token kontrolunden sonra ozel tarayici cache'i ile servis edilir.
- Admin panelden token yenilenebilir; eski paylasim linki gecersiz hale gelir.
- Admin panelden link pasife alinabilir, erisim limiti ve son kullanma tarihi uygulanabilir.
- Tum yanitlar CSP, `nosniff`, referrer ve izin politikasi guvenlik basliklari tasir.
- Veri degistiren `/api/` istekleri tarayicida yalnizca ayni origin uzerinden kabul edilir.
- Admin oturumu JavaScript'in okuyamadigi `HttpOnly`, `SameSite=Strict` cookie ile tasinir; HTTPS ortaminda `Secure` ve `__Host-` cookie kullanilir.
- Tum admin API rotalari oturum ister; veri degistiren admin istekleri ayrica oturuma bagli CSRF basligi gerektirir.
- Bes basarisiz giris denemesinden sonra kaynak IP 15 dakika bekletilir. Oturum 12 saatte, hareketsiz kalirsa 1 saatte sona erer.
- Analitik endpoint yalnizca tanimli event semasini, gecerli session kimligini ve gecerli ziyaret kimligini kabul eder; asiri trafik disk kaydi olusturmadan `429` ile durdurulur.
- Bilinen otomasyon user-agent'leri, istek limiti, kisa sureli event patlamasi, tekrarli event, ziyaret kimligi uyusmazligi ve bozuk zaman akisi neden bazli skorlanir. Esik ustu eventler saklanabilir fakat ziyaret, profil, huni ve pazarlama orneklemine girmez.
- Admin paneli supheli eventleri istek limiti, otomasyon istemcisi, event patlamasi, kimlik uyusmazligi, zaman akisi ve eski skor kategorilerinde ayirir. Tamamen engellenen istek sayisi yalnizca aktif sunucu sureci icin operasyonel sayac olarak gosterilir.
- Admin preview ve capture `view_start` eventleri ziyareti sayar ancak temiz davranis orneklemine girmez; yuksek bot skorlu ve rate-limited acilislar sayilmaz.


## Splat Dosyasi Yukleme

Ana kullanim akisi: admin panelde once `.ply` veya `.sog` export dosyasi secilir. Sistem dosyayi `downloads/splats/{slug}/` altina alir. SOG dogrudan kullanilir; PLY ise ayni klasorde otomatik SOG'a donusturulur, PLY geri donus kaynagi olarak korunur. Donusum basarisiz olursa yukleme kaybolmaz ve viewer PLY ile devam eder. Ardindan portfoy bilgisi ve tokenli viewer linki bu kaynaga bagli olusur.

Viewer config'i `script` modunda olusturulur:

```json
"viewer": {
  "type": "script",
  "scriptUrl": "/downloads/viewer/viewer.js",
  "source": "/downloads/splats/house-001/file.sog",
  "settings": {
    "showNativeBranding": false,
    "quality": "adaptive"
  }
}
```

## Otomatik SOG Donusumu

- Donusturucu: `@playcanvas/splat-transform@2.7.1`; Node 20 ile uyumlu kesin surum kullanilir.
- Varsayilan worker sayisi 4'tur; ayni anda tek donusum calisir ve buyuk yuklemelerin bellekte cakismasi engellenir.
- GPU denemesi basarisiz olursa CPU yolu denenir. Her iki yol da basarisizsa kaynak PLY ile guvenli fallback yapilir.
- Ayarlar: `SPLAT_OPTIMIZE_UPLOADS=0`, `SPLAT_TRANSFORM_GPU=cpu|<index>`, `SPLAT_TRANSFORM_MAX_WORKERS=1..8`, `SPLAT_TRANSFORM_TIMEOUT_MS=<ms>`.
- Donusum sonucu boyut, oran, sure, cihaz ve arac surumu portfoy asset metadata'sinda tutulur.

## SuperSplat / PlayCanvas Entegrasyonu

`downloads/viewer/playcanvas.js`, MIT lisansli PlayCanvas engine bundle'idir. `downloads/viewer/viewer.js` ise bizim markasiz wrapper dosyamizdir ve global `window.SplatViewer.mount(...)` fonksiyonunu saglar.

Bu wrapper:

- PlayCanvas engine'i yukler.
- `app.assets.loadFromUrl(source, "gsplat", ...)` ile export dosyasini acar.
- Splat'i `entity.addComponent("gsplat", { asset })` ile sahneye ekler.
- Splat merkezlerinin saglam yuzde araligindan kamerayi otomatik kadrajlar; tam `aabb` degeri clip mesafesi icin korunur.
- Mouse/touch orbit ve wheel zoom kontrolu verir.
- SuperSplat veya PlayCanvas logosu gostermez.

## Yerinde Optimizasyon

Optimizasyon mevcut dosya ve klasor yapisi, URL'ler, API endpointleri, veri semasi ve UI akislarina dokunmadan uygulanir.

- Frontend API ve analytics tekrarli istek/kimlik kodlari ortak yardimcilarda toplandi.
- Gercek splat kullanan sayfalarda WebGL demo kodu artik indirilmez; fallback yalniz gerektiginde dinamik yuklenir.
- Fallback WebGL sahnesinde buffer ve projection ayarlari her kare yerine kurulum/resize aninda hesaplanir.
- Admin analytics ozeti event dosyasini her yenilemede bastan parse etmez; sunucu acilisinda kurulan cache yeni eventlerle artimli guncellenir.
- Splat ve diger buyuk statik dosyalar RAM'e topluca alinmadan stream edilir; byte-range destegi korunur.
- JS/CSS/HTML/JSON/SVG aktarimlari stream gzip kullanir; ETag ile degismeyen dosyalar govdesiz 304 yaniti alir.
- Ucuncu taraf downloads/viewer/playcanvas.js bundle'i degistirilmez.
- `portfoy-367658` kaynagi 85.842.565 bayt PLY'den 7.013.395 bayt SOG'a indi: %91,8 daha kucuk.
- 20 Mbps / 80 ms gecikme / 4x CPU kisitli testte viewer hazir olma suresi 40,9 saniyeden 6,8 saniyeye, JS heap yaklasik 141 MB'dan 31 MB'a indi.
- Dusuk donanim profilinde render olcegi 0,75'e iner; 390x844 gorunumde canvas 292x633 olur. Normal masaustunde tam 1,0 olcek korunur.
- Sekme gizlendiginde WebGL render durur; geri donuste ayni kamera durumuyla yeniden devam eder.

## MVP Notu

Canli yerel sistem PostgreSQL backend ile calisir ve JSON/JSONL uyumluluk aynasini korur. Admin panel parola, HttpOnly session, CSRF ve login throttling ile korunur. Production proxy guveni varsayilan olarak kapali; forwarded IP/protocol/host yalnizca acikca tanimlanan loopback Caddy baglantisindan kabul edilir. Kontrollu kapanis yeni istekleri durdurur, yazma kuyruklarini ve uyumluluk aynasini tamamlar, sonra PostgreSQL havuzunu kapatir.

## Mekansal sure isi haritasi

- Public viewer, ekran merkezinde gercekten gorunen splat veya collision yuzeyini 0,75 metrelik anonim hucrelerde toplar; kamera bosluktaysa event yazmaz.
- Yuzey secimi iki saniyede bir orneklenir ve 30 saniyelik paketler halinde `spatial_dwell` eventi gonderilir.
- Gizli sekme suresi ve 60 saniyeyi asan hareketsizlik sayilmaz; admin/capture goruntulemeleri audit olarak ayrilir.
- Yeni kayitlar `scene_surface_v2` koordinat temelini kullanir. Eski `camera_position_v1` kayitlari ham veride korunur ancak hatali konumlari yeni rapora karistirmamak icin isi haritasindan dislanir.
- Ham fare hareketi, IP adresi veya kimlik bilgisi tutulmaz. Ziyaret secimi rastgele `visitId` ile yapilir ve mevcut analitik saklama politikasina tabidir.
- Admin tablosundaki `Isi haritasi` baglantisi, tum anonim ziyaretleri veya tek bir ziyareti ayni 3B sahne uzerinde gosterir.
- Yogunluklar ayri baloncuklar yerine dusuk cozunurluklu performans canvasinda birlestirilerek surekli renk alani olarak cizilir.
- `Tumu / Odak / Yuksek` filtreleri, sure payli ilk bes bolge listesi ve bolgeye kamera odaklama kontrolleri bulunur.
- Mobil admin gorunumunde `Isi haritasi` baglantisi ev adinin altinda, yatay kaydirma gerektirmeden gorunur.
