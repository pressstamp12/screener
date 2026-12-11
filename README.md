# Screener IDX v2 — Day Trade & Rebound

Screener saham IDX pribadi (PWA) dengan skor multi-faktor, rencana trade otomatis, dan **backtest yang memakai logika skor yang sama persis**, supaya akurasinya bisa diukur, bukan ditebak.

## BSJP — Beli Sore Jual Pagi (mode utama)

Pertanyaan yang dijawab: *kalau saya beli di harga penutupan hari ini, seberapa besar peluang untung kalau dijual besok pagi?*

- **Belajar dari histori:** model (logistic regression) mempelajari ±2 tahun data harian seluruh universe. Setiap hari-saham menjadi satu contoh. Faktornya: posisi close di range harian, ekor atas, badan candle, volume relatif, jarak & kemiringan EMA20, RSI, return 5/20 hari, jarak ke high 20 hari, ATR, hari naik beruntun, **kebiasaan tiap saham** (seberapa sering dibuka naik, rata-rata return semalam, dan perilaku setelah hari "tutup kuat"), kondisi IHSG, efek hari Jumat, tutup di ARA, harga, dan likuiditas.
- **Diuji jujur:** belajar dari 70% periode awal, dinilai di 30% periode terakhir yang tidak pernah dilihat. Label **BELI SORE** hanya muncul jika di data uji terbukti untung setelah biaya (win ≥ 55%, rata-rata > 0). Kalau tidak terbukti, aplikasi mengatakannya terus terang dan tidak memberi sinyal beli.
- **Pemakaian:** latih model sekali (tombol *Latih Model BSJP*, ±1–2 menit), ulangi seminggu sekali. Scan pukul **15.00–15.45 WIB**. Besok pasang jual di target sejak pra-pembukaan; kalau dibuka di bawah batas cut loss atau sampai 10.00 belum kena target, jual di harga pasar.

## BSJP v3: model lebih kuat & uji lebih jujur
- **Dua jenis model** dilatih dan dibandingkan otomatis: linear dan **Gradient Boosting** (pohon keputusan bertingkat, bisa menangkap pola gabungan seperti "tutup kuat + volume ramai + sektor naik"). Yang lebih bagus di data validasi yang dipakai.
- **Faktor konteks pasar** dihitung dari seluruh universe: kekuatan relatif terhadap pasar (hari ini & 5 hari), breadth (porsi saham naik), momentum sektor, posisi close terhadap harga rata-rata hari itu, gap pembukaan.
- **Pembagian data 60/20/20:** belajar → validasi (memilih model & ambang BELI SORE) → uji akhir. Angka yang ditampilkan berasal dari periode uji yang tidak dipakai untuk keputusan apa pun.

## Notifikasi Telegram otomatis
`/api/cron/bsjp` memindai universe di server, mengirim sinyal BELI SORE ke Telegram, dan mencatat prediksi ke Rapor. Dijalankan GitHub Actions (`.github/workflows/bsjp-alert.yml`) tiap hari bursa ±15.20 WIB.

Env Vercel: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `CRON_SECRET`. Secret GitHub Actions: `APP_URL`, `CRON_SECRET`. Panduan langkah demi langkah ada di menu **Atur**.

## Cari emiten & daftar scan
- Kotak **cari emiten** di Screener: ketik kode (BUMI) atau nama perusahaan (bank rakyat). Bisa untuk saham IDX mana pun, tidak terbatas daftar scan. Halaman analisa menampilkan grafik 6 bulan, BSJP, Day Trade, Rebound, dan berita.
- **Daftar scan** bisa diganti di Atur: 99 saham likuid (default), semua saham syariah DES, atau gabungan. Saham bisa ditambah/hapus satu per satu dari halaman analisa.

## Rapor BSJP nyata
Setiap scan BSJP antara 14.30–15.59 mencatat prediksi ke database, lalu di halaman Backtest dicocokkan dengan harga pembukaan hari bursa berikutnya. Ini ukuran akurasi paling jujur karena memakai data yang belum terjadi saat prediksi dibuat.

## Isi aplikasi

| Halaman | Fungsi |
|---|---|
| **Screener** | Scan ±100 saham likuid. Dua strategi: **Day Trade** (momentum intraday) dan **Rebound** (pantulan dari support). Tiap saham dapat skor 0–100, alasan per faktor, peringatan, rencana Entry/Cut loss/TP1/TP2, ukuran lot sesuai risiko, berita 7 hari, dan win rate historis dari backtest. |
| **Watchlist** | Rencana yang dipantau + harga terkini, status (kena SL / TP), P/L bersih. Satu ketukan untuk memindahkan ke jurnal. |
| **Jurnal** | Catatan trade nyata: win rate, profit factor, rata-rata R, P/L setelah biaya. |
| **Backtest** | Uji 2 tahun data harian atau 60 hari data 5 menit. Hasil per rentang skor dan per faktor; otomatis jadi kalibrasi di kartu screener. |
| **Atur** | Modal, risiko per trade, biaya broker, batas likuiditas, auto-refresh, daftar saham. |

### Faktor yang dinilai

**Day Trade (sesi berjalan):** tren harian (EMA20/50 + kemiringan), **RVOL yang disesuaikan jam** (volume hari ini dibanding porsi volume yang normalnya sudah terjadi pada jam yang sama, dari profil intraday 5 hari), posisi terhadap **VWAP**, breakout **opening range 15 menit** & dekat high hari ini, momentum 5 menit (EMA9/21, RSI), RSI harian, ATR%, ruang ke resistance, MACD.
**Day Trade (pasar tutup):** menilai setup untuk sesi berikutnya — close dekat high, breakout high 20 hari, momentum, volume.
**Rebound:** RSI Wilder oversold, jarak ke support (dalam satuan ATR, dari klaster pivot low 90 hari), berapa kali support teruji, besar koreksi, candle pembalikan (hammer/engulfing), volume konfirmasi, stochastic cross, MACD melemah, filter downtrend kuat (ADX/DI), tanda akumulasi (MFI/OBV).
**Untuk semua:** filter likuiditas (nilai transaksi rata-rata), regime IHSG (bullish/netral/bearish + kondisi hari ini), berita negatif 24 jam, ARA/ARB, fraksi harga, R:R bersih setelah biaya.

Aturan BEI ada di `lib/idx.ts`: fraksi harga, ARB 7% (berlaku s/d 31 Des 2026; mulai 2027 otomatis simetris), jam sesi termasuk Jumat, dan kalender libur bursa 2026–2027.

## Setup

### 1. Supabase
1. SQL Editor → paste seluruh isi `supabase/schema.sql` → **Run**. Aman untuk database v1 lama: data tetap ada, duplikat dibersihkan, RLS dinyalakan.
2. Project Settings → API → salin **Project URL** dan **service_role key** (bukan anon key).

### 2. Environment Variables di Vercel
Project → Settings → Environment Variables:

| Nama | Isi |
|---|---|
| `APP_PASSWORD` | password untuk masuk aplikasi |
| `SUPABASE_URL` | Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | service_role key |

Hapus `NEXT_PUBLIC_SUPABASE_ANON_KEY` yang lama (tidak dipakai lagi). Lalu **Redeploy**.

### 3. Pemakaian yang disarankan
1. Buka **Backtest** → jalankan *Day Trade · Harian* dan *Rebound · Harian* (semua saham). Untuk day trade, jalankan juga *Intraday 5m*.
2. Lihat rentang skor mana yang rata-rata R-nya positif. Hanya trade rentang itu.
3. Di Screener, kartu saham akan menampilkan "Histori skor X–Y: Z% profit".
4. Catat setiap trade di Jurnal, lalu bandingkan dengan angka backtest.

## Keamanan
- Semua halaman & API dilindungi password (cookie httpOnly, dibatasi 5 percobaan / 5 menit).
- Supabase hanya diakses dari server dengan service role key; tabel memakai RLS tanpa policy, jadi anon key tidak bisa membaca/menulis apa pun.

## Batasan yang perlu diketahui
- Data Yahoo untuk IDX **tertunda ±10 menit** dan tidak resmi; bisa sesekali gagal (rate limit).
- Tidak ada data broker summary / foreign flow / bid-offer (tidak tersedia gratis).
- Label syariah memakai DES OJK Periode I 2026. Saat DES baru terbit (akhir Mei & November), tempel daftarnya di halaman Atur.
- Backtest harian untuk day trade bersifat konservatif (jika SL & TP tersentuh di hari yang sama dianggap SL).

## Pengembangan
```bash
cp .env.example .env.local
npm install
npm test        # unit test indikator, aturan BEI, skor, backtest
npm run dev
```

## BSJP v4 — simulasi sesuai cara trading sungguhan

- Model dilatih dengan candle **1 jam selama 2 tahun**: beli ±15.00, cut loss sudah aktif sisa sore,
  jual besok pagi paling lambat ±10.00 (gap di bawah SL / di atas TP dieksekusi di harga open).
- **Cut loss & target berbasis ATR** (kSl, kTp dipilih otomatis dari data validasi), bukan persen tetap.
- Peluang **dikalibrasi** (isotonic) sehingga "60%" berarti ±6 dari 10 kejadian serupa untung.
- Model terpisah **risiko kena cut loss sebelum closing**; ≥30% diberi peringatan, ≥40% diturunkan ke PANTAU.
- **Anti kejar harga**: saham yang sudah naik ≥12% hari ini, dekat ARA, atau naik ≥30% dalam 5 hari tidak diberi label BELI SORE.
- Filter likuiditas default naik ke **Rp10 miliar/hari**.
- Bila data 1 jam Yahoo tidak tersedia, pelatihan otomatis kembali ke mode harian.
- **Setelah update ini, latih ulang model BSJP** (model versi lama otomatis ditolak).

## Uji pantulan support (halaman saham)

Menguji per saham apakah support yang sudah tersentuh berkali-kali memang sering memantul:
beli di support, cut loss 0,5×ATR di bawahnya, target 1×ATR, maks 5 hari, biaya dihitung,
level hanya dibentuk dari data sebelum hari uji (tanpa mengintip masa depan).
