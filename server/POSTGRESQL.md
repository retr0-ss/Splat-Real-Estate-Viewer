# PostgreSQL Gecis Rehberi

Uygulama varsayilan olarak `DATA_BACKEND=file` ile mevcut JSON/JSONL dosyalarini kullanir. PostgreSQL gecisi acikca etkinlestirilene kadar calisan sistem degismez.

## Ortam Degiskenleri

```text
DATA_BACKEND=file
DATABASE_URL=postgresql://kullanici:sifre@127.0.0.1:5432/splat_viewer
DATABASE_SSL=disable
ANALYTICS_HASH_SECRET=<en-az-32-bayt-secret>
DATABASE_POOL_MAX=10
DATABASE_CONNECT_TIMEOUT_MS=5000
```

Yerel PostgreSQL icin `DATABASE_SSL=disable` kullanilabilir. Uretimde sertifikasi dogrulanan TLS baglantisi kullanilmali; `no-verify` yalnizca kontrollu gecici testler icindir.

## Windows Yerel Calistirma

Yerel superuser ve uygulama parolalari `storage/postgres-*.dpapi.json` dosyalarinda Windows DPAPI ile sifreli tutulur. Bu kayitlar yalnizca olusturulduklari Windows kullanicisi tarafindan cozulebilir ve baska makineye tasinmamalidir.

```bash
npm run analytics:secret:ensure
npm run analytics:secret:status
npm run start:postgres:local
powershell -NoProfile -ExecutionPolicy Bypass -File server/local-postgres.ps1 status
powershell -NoProfile -ExecutionPolicy Bypass -File server/local-postgres.ps1 verify
```

`analytics:secret:ensure` 48 rastgele bayt uretir, DPAPI `CurrentUser` ile sifreler ve yalnizca mevcut kullanici, SYSTEM ve Administrators ACL'iyle saklar. Komut tekrar calistirildiginda mevcut anahtari degistirmez. Yardimci script PostgreSQL parolasi ile analytics secret'ini yalnizca bellekte cozer ve Node alt surecine verir. Uretim ortaminda bu yerel yardimci yerine hosting secret manager'i ve normal ortam degiskenleri kullanilir.

## Guvenli Gecis

1. Sunucuyu durdur ve admin panelden manuel yedek al.
2. Proje klasorunde `npm install` calistir.
3. `DATABASE_URL` degerini ayarla.
4. `npm run db:migrate` ile semayi kur ve canli JSON/JSONL verilerini aktar.
5. `npm run db:verify` ile kayit sayilarini ve SHA-256 veri ozetlerini dogrula.
6. Sunucuyu `DATA_BACKEND=postgres` ve kalici `ANALYTICS_HASH_SECRET` ile baslat.
7. `/api/health` ve PostgreSQL sorgusu yapan `/api/ready` yanitlarinda `dataBackend: "postgres"` kontrol et.

Veritabani bos degilse normal aktarim durur. Bilincli yeniden aktarim icin once yedek alip `npm run db:migrate:force` kullanilir.

## Geri Donus

PostgreSQL modunda viewer, erisim ve event verileri mevcut JSON/JSONL dosyalarina uyumluluk aynasi olarak yazilmaya devam eder. Geri donmek icin sunucuyu durdur, `DATA_BACKEND=file` ayarla ve yeniden baslat.

PostgreSQL acilisinda en az bir basarili migration kaydi aranir. Bos veya aktarilmamis bir veritabanini acmak icin kontrolu atlamak yerine once `npm run db:migrate` calistirilmalidir.

## Komutlar

```bash
npm run db:schema
npm run db:migrate
npm run db:verify
npm run db:status
npm run db:mirror
npm run db:backup:local
npm run db:restore-check:local
npm run db:backups:local
```

## Yerel PostgreSQL Yedekleri

`npm run db:backup:local`, `splat_app` semasini PostgreSQL custom-format arsivi olarak
`storage/postgres-backups/` altina yazar. Her yedegin manifestinde dosya boyutu,
`pg_dump` surumu, nesne sayisi ve SHA-256 ozeti bulunur. Parola veya baglanti URL'si
manifestlere yazilmaz. En yeni 12 yedek tutulur.

`npm run db:restore-check:local`, en yeni yedegi once SHA-256 ve `pg_restore --list`
ile dogrular. Ardindan `splat_restore_check_*` adli gecici bir veritabani olusturur,
yedegi oraya geri yukler, sema ve kayit sayilarini okur ve gecici veritabanini siler.
Bu komut canli `splat_viewer` veritabanini geri yukleme hedefi olarak kullanmaz.

Gunluk yerel yedek gorevi varsayilan olarak saat 03:00 icin kurulur:

```bash
npm run db:backup-task:install
npm run db:backup-task:status
```

Windows DPAPI `CurrentUser` kullanildigi icin bu yerel gorev ayni Windows kullanicisi
oturum actiginda calisir. Uretimde yedekleme hosting saglayicisinin yonetilen
veritabani yedegi ve secret manager sistemiyle kurulmalidir.

Viewer, watchdog ve yerel yedek zamanlanmis gorevleri PowerShell'i dogrudan konsol
uygulamasi olarak acmaz. `wscript.exe //B`, yalnizca `viewer`, `watchdog` ve `backup`
modlarini kabul eden `background-task-launcher.vbs` ile surecleri gorunmez baslatir.
## Viewer Otomatik Baslatma

Viewer ve admin Node sureci mevcut Windows kullanicisi oturum actiginda PostgreSQL
modunda otomatik baslatilabilir:

```bash
npm run viewer:startup:install
npm run viewer:startup:status
npm run viewer:startup:run
npm run viewer:startup:stop
```

`viewer:startup:install` kalici analytics secret kaydi yoksa once guvenli ve idempotent bicimde olusturur. Tek ornek calisan `SplatViewerNode` ana gorevi ile dakikada bir denetim yapan bagimsiz `SplatViewerWatchdog` gorevini kaydeder; iki gorev de pilde calismaya devam eder.
`storage/runtime/viewer-supervisor.json` yalnizca supervisor PID ve baslangic zamanini tutan secretsiz bir heartbeat kaydidir; parola, token veya analytics secret icermez.
`viewer-startup.ps1`, PostgreSQL kimligi ile analytics secret'ini DPAPI'den bellekte cozer; Node beklenmedik bicimde kapanirsa 5 saniyeden baslayip en fazla
60 saniyeye cikan kontrollu beklemeyle yeniden baslatir. Gorev kabugunun kendisi hata verirse
Task Scheduler birer dakika arayla en fazla bes kez yeniden dener. Ana gorev Task Scheduler disindan sonlandirilirsa watchdog sahipsiz kalan viewer Node surecini kapatir ve ana supervisoru en gec bir sonraki denetimde yeniden baslatir. `viewer:startup:stop` iki gorevi de disable ederek bilincli kapatmayi korur; `viewer:startup:run` ikisini yeniden enable eder. Baslangicta `/api/health`
kontrolu yapilir; PostgreSQL modunda calisan viewer varsa ikinci surec acilmaz. `viewer-startup.log` 5 MB, `viewer-watchdog.log` 2 MB siniriyla
`storage/logs/` altinda bir onceki dosyayi tutacak sekilde doner.

DPAPI `CurrentUser` nedeniyle yerel gorev kullanici oturum acmadan calismaz. Uretimde
Node sureci servis hesabiyla, production secret manager ile ve process supervisor
altinda calistirilmalidir.
