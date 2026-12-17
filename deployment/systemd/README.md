# Linux systemd Layout

Bu dizin production sunucusu icin servis sablonlarini tutar. Uygulama release'i
`/opt/splat-viewer/releases/<release-id>` altinda salt okunur tutulur ve
`/opt/splat-viewer/current` symlink'i aktif release'i gosterir.

Ilk kurulumda release ve operator araclarini yalnizca SHA-256 degerleri ayri bir
guvenilir kanaldan alinmis, `handoff-builder.mjs verify` kontrolunden gecen production
handoff paketinden kullan. Paket gercek env/secret, musteri verisi veya upload icermez;
bunlari ayri ve guvenli kanaldan aktar.

Kalici uygulama verileri release disindadir:

```text
/var/lib/splat-viewer/data
/var/lib/splat-viewer/storage
/var/lib/splat-viewer/downloads/logos
/var/lib/splat-viewer/downloads/splats
```

Her release icinde `data`, `storage`, `downloads/logos` ve `downloads/splats`
yollari bu dizinlere symlink olmalidir. `downloads/viewer` ise release ile gelen
salt okunur viewer runtime'idir.

Secret ve servis dosyalari:

```text
/etc/splat-viewer/production.env   root:root 0600
/etc/splat-viewer/caddy.env        root:caddy 0640
/etc/splat-viewer/Caddyfile        root:caddy 0640
/etc/systemd/system/splat-viewer.service
/etc/systemd/system/caddy.service.d/splat-viewer.conf
/var/log/caddy/splat-access.log       caddy:caddy
```

`production.env` uygulama ve preflight degiskenlerini, `caddy.env` yalnizca
`SPLAT_DOMAIN`, `ACME_EMAIL` ve `CADDY_ACCESS_LOG` degerlerini icermelidir.
Caddy icin dagitimin resmi paketindeki `caddy.service` kullanilir; bu dizindeki
dosya yalnizca env ve config yolunu degistiren drop-in override'dir.

Gercek env kaynaklarini release agaci disinda `root:root 0600` olarak hazirla.
Once salt-okunur plani incele:

```text
sudo /usr/bin/node deployment/linux-host-bootstrap.mjs plan \
  --production-env /root/splat-viewer-bootstrap/production.env \
  --caddy-env /root/splat-viewer-bootstrap/caddy.env
```

Plan dogruysa uygula:

```text
sudo /usr/bin/node deployment/linux-host-bootstrap.mjs apply \
  --production-env /root/splat-viewer-bootstrap/production.env \
  --caddy-env /root/splat-viewer-bootstrap/caddy.env
```

Bootstrap sadece `current` olmayan ilk kurulum hostunda calisir. Hesap ve dizinleri
guvenli modlara getirir, farkli mevcut secret'i ezmez, unit/config sablonlarini
atomik kurar, iki servisi baslatmadan enable eder ve `prepared` host kapisini
otomatik calistirir.

Ilk release'te manager ile `release-builder.mjs` dosyalarini ayri dogrulanmis
operator arac dizininden calistir:

```text
sudo /usr/bin/node /root/splat-viewer-operator/deployment/linux-release-manager.mjs activate \
  --release /opt/splat-viewer/releases/<release-id> \
  --manifest-sha256 <guvenilir-manifest-hash>
```

Sonraki release'lerde mevcut guvenilir release'in manager'ini kullan:

```text
sudo /usr/bin/node /opt/splat-viewer/current/deployment/linux-release-manager.mjs activate \
  --release /opt/splat-viewer/releases/<release-id> \
  --manifest-sha256 <guvenilir-manifest-hash>
```

Manager temiz manifesti dogrular, `npm ci --omit=dev --ignore-scripts` calistirir,
kalici dizin symlink'lerini kurar, preflight'i tamamlar, release'i root-owned salt
okunur hale getirir ve `current` symlink'ini atomik degistirir. Restart veya
PostgreSQL readiness basarisizsa onceki release otomatik geri yuklenir.

Manuel rollback yerine ayni manager'in `rollback` komutunu ve hedef release'in
ayri saklanan manifest hash'ini kullan. Onceki release otomatik olarak silinmez.
Kurulum sonunda aktif release icinden canli kapisini calistir:

```text
systemctl restart caddy
sudo /usr/bin/node /opt/splat-viewer/current/deployment/linux-host-readiness.mjs --phase live
```

Canli faz, hazirlik kontrollerine ek olarak aktif unit'i `systemd-analyze` ile,
`current` release symlink'ini, iki servisin aktifligini, public 80/443
listener'larini ve PostgreSQL tabanli yerel readiness endpoint'ini denetler.
