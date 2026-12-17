# Workflow

## Urun Akisi

1. Ev taranir ve splat hazirlanir.
2. Mahremiyet kontrolu yapilir; kisisel veya hassas objeler blur surecinden gecer.
3. Hazir viewer dosyasi, iframe URL'si veya script entegrasyonu proje klasorundeki `downloads/` altina veya guvenilir hosta konur.
4. Admin/data tarafinda yeni ev kaydi acilir.
5. `data/viewers.json` icinde ev bilgisi, emlak markasi, iletisim, erisim kurallari ve viewer config tanimlanir.
6. Sistem `/v/{slug}?t={token}` formatinda paylasilabilir tokenli link verir.
7. Alici hesap acmadan viewer'a girer.
8. Viewer arka planda davranis eventleri toplar.
9. Admin ekraninda ziyaret ve event ozeti gorulur.
10. Gerektiginde link pasife alinir, token yenilenir, sure veya erisim limiti uygulanir.

## Gelistirme Akisi

1. Tek evlik viewer MVP'si calisir hale getirilir.
2. Hazir Supersplat/viewer entegrasyonu adapter katmanina baglanir.
3. Ev ve emlak firmasi configleri cogaltilir.
4. Event semasi netlestirilir: view_start, heartbeat, hotspot_focus, contact_click, share_click.
5. Bot/veri kirliligi icin rate limit ve botScore mantigi sertlestirilir.
6. Admin panelde portfoy yonetimi, token yenileme ve link terminate islemleri gelistirilir.
7. Dashboard satis/marketing kararlarina hizmet edecek sekilde gelistirilir.

## 4 Pillar

1. Hicbir cihazda gereksiz kasmayacak.
2. Splatler gercekci olacak.
3. Kontroller kolay ve herkes icin erisilebilir olacak.
4. Kullanici verisi etkili ve temiz toplanacak.