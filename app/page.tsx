'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { Activity, Loader2, RefreshCw, SlidersHorizontal, TrendingDown, TrendingUp } from 'lucide-react';
import ResultCard from '@/components/ResultCard';
import SearchBox from '@/components/SearchBox';
import BsjpCard from '@/components/BsjpCard';
import BsjpTrainer, { BsjpModelSummary } from '@/components/BsjpTrainer';
import { buildContext, BsjpModel, BsjpResult, bsjpTiming, isModelCompatible, screenBsjp } from '@/lib/bsjp';
import { isSyariahTicker } from '@/data/syariah-list';
import { AppSettings, api, cache, DEFAULT_APP_SETTINGS, fetchSeries, loadBsjpModel, loadCalibration, loadSettings, syncBsjpModelFromDb, syncCalibrationFromDb, syncSettingsFromDb } from '@/lib/client';
import { sessionInfo } from '@/lib/idx';
import { applyNews, lookupCalibration, marketRegime, ScreenResult, screenStock, Strategy } from '@/lib/scoring';
import type { StockSeries, SyariahFilter, TickerNewsBundle } from '@/lib/types';
import { formatRelativeTimeIndo } from '@/lib/format';

const PRICE_PRESETS = [
  { key: 'all', label: 'Semua', min: 0, max: Infinity },
  { key: 'lt500', label: '< 500', min: 0, max: 499 },
  { key: '500_2000', label: '500–2rb', min: 500, max: 2000 },
  { key: '2000_5000', label: '2rb–5rb', min: 2000, max: 5000 },
  { key: 'gt5000', label: '> 5rb', min: 5000, max: Infinity },
];

const LS_STRATEGY = 'sc2_strategy';

type Mode = Strategy | 'BSJP';
const LS_SNAPSHOT = 'sc2_snapshot';

interface Snapshot {
  at: string;
  strategy: Strategy;
  results: ScreenResult[];
}

export default function ScreenerPage() {
  const [mounted, setMounted] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [mode, setMode] = useState<Mode>('BSJP');
  const strategy: Strategy = mode === 'REBOUND' ? 'REBOUND' : 'DAYTRADE';
  const [rawModel, setBsjpModel] = useState<BsjpModel | null>(null);
  const bsjpModel = isModelCompatible(rawModel) ? rawModel : null;
  const modelOutdated = Boolean(rawModel) && !bsjpModel;
  const [series, setSeries] = useState<StockSeries[]>([]);
  const [ihsg, setIhsg] = useState<StockSeries | null>(null);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [errors, setErrors] = useState<{ ticker: string; message: string }[]>([]);
  const [errorMsg, setErrorMsg] = useState('');
  const [lastScan, setLastScan] = useState<string>('');
  const [now, setNow] = useState<Date>(new Date());
  const [pricePreset, setPricePreset] = useState('all');
  const [syariah, setSyariah] = useState<SyariahFilter>('all');
  const [onlyStrong, setOnlyStrong] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [visible, setVisible] = useState(15);
  const [newsMap, setNewsMap] = useState<Record<string, TickerNewsBundle>>({});
  const [newsLoading, setNewsLoading] = useState<Set<string>>(new Set());
  const [saved, setSaved] = useState<Set<string>>(new Set());
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [calVersion, setCalVersion] = useState(0);
  const newsRequested = useRef<Set<string>>(new Set());
  const scanningRef = useRef(false);

  useEffect(() => {
    setMounted(true);
    setNow(new Date());
    setSettings(loadSettings());
    const st = cache.get<Mode>(LS_STRATEGY);
    if (st) setMode(st);
    setBsjpModel(loadBsjpModel());
    syncBsjpModelFromDb().then((m) => m && setBsjpModel(m));
    setSnapshot(cache.get<Snapshot>(LS_SNAPSHOT));
    syncSettingsFromDb().then((s) => s && setSettings(s));
    syncCalibrationFromDb().then(() => setCalVersion((v) => v + 1));
    api
      .get<{ ticker: string }>('watchlist')
      .then((rows) => setSaved(new Set(rows.map((r) => r.ticker))))
      .catch(() => {});
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);

  useEffect(() => cache.set(LS_STRATEGY, mode), [mode]);

  const sess = useMemo(() => sessionInfo(now), [now]);
  const regime = useMemo(() => (ihsg ? marketRegime(ihsg.daily, ihsg.intraday, now) : null), [ihsg, now]);

  const cal = useMemo(() => {
    void calVersion;
    const live = series.some((s) => s.intraday?.length) && sess.phase !== 'TUTUP' && sess.phase !== 'LIBUR';
    return loadCalibration(strategy, strategy === 'DAYTRADE' && live ? 'INTRADAY' : 'EOD') || loadCalibration(strategy, 'EOD');
  }, [strategy, calVersion, series, sess.phase]);

  const allResults = useMemo<ScreenResult[]>(() => {
    if (mode === 'BSJP') return [];
    if (!series.length) return snapshot?.strategy === strategy ? snapshot.results : [];
    return series
      .map((s) => screenStock({ ticker: s.ticker, name: s.name, daily: s.daily, intraday: s.intraday }, strategy, regime, settings.screen, now))
      .filter((r): r is ScreenResult => r !== null);
  }, [series, strategy, regime, settings.screen, now, snapshot, mode]);

  // Konteks pasar (breadth, kekuatan relatif, sektor) dari seluruh hasil scan
  const marketCtx = useMemo(() => (series.length >= 20 ? buildContext(series) : undefined), [series]);
  useEffect(() => {
    if (!marketCtx) return;
    const dates = Array.from(marketCtx.keys()).sort();
    const last = dates[dates.length - 1];
    if (last) cache.set('sc2_ctx_today', { date: last, ctx: marketCtx.get(last) });
  }, [marketCtx]);

  const bsjpRaw = useMemo<BsjpResult[]>(() => {
    if (mode !== 'BSJP' || !bsjpModel || !ihsg || !series.length) return [];
    const preset = PRICE_PRESETS.find((p) => p.key === pricePreset)!;
    return series
      .map((s) =>
        screenBsjp({ ticker: s.ticker, name: s.name, daily: s.daily, intraday: s.intraday }, ihsg.daily, ihsg.intraday, bsjpModel, settings.screen, now, marketCtx)
      )
      .filter((r): r is BsjpResult => r !== null)
      .filter((r) => r.price >= preset.min && r.price <= preset.max)
      .filter((r) => (syariah === 'syariah' ? isSyariahTicker(r.ticker) : syariah === 'non_syariah' ? !isSyariahTicker(r.ticker) : true))
      .filter((r) => (onlyStrong ? r.label === 'BELI SORE' : true))
      .sort((a, b) => (a.gates.length ? 1 : 0) - (b.gates.length ? 1 : 0) || b.probOpen - a.probOpen);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, rawModel, ihsg, series, settings.screen, now, pricePreset, syariah, onlyStrong, marketCtx]);

  // Berita negatif 24 jam menurunkan BELI SORE menjadi PANTAU
  const bsjpResults = useMemo<BsjpResult[]>(
    () =>
      bsjpRaw.map((r) => {
        const nb = newsMap[r.ticker];
        if (!nb?.hasNegative24h) return r;
        return { ...r, label: r.label === 'BELI SORE' ? 'PANTAU' : r.label, warnings: ['Ada berita negatif 24 jam terakhir — cek dulu sebelum beli', ...r.warnings] };
      }),
    [bsjpRaw, newsMap]
  );
  const timing = useMemo(() => bsjpTiming(now), [now]);

  const results = useMemo(() => {
    const preset = PRICE_PRESETS.find((p) => p.key === pricePreset)!;
    return allResults
      .map((r) => applyNews(r, newsMap[r.ticker]))
      .filter((r) => r.price >= preset.min && r.price <= preset.max)
      .filter((r) => (syariah === 'syariah' ? isSyariahTicker(r.ticker) : syariah === 'non_syariah' ? !isSyariahTicker(r.ticker) : true))
      .filter((r) => (onlyStrong ? r.label === 'SETUP KUAT' : true))
      .sort((a, b) => b.score - a.score);
  }, [allResults, newsMap, pricePreset, syariah, onlyStrong]);

  const counts = useMemo(
    () => ({
      kuat: results.filter((r) => r.label === 'SETUP KUAT').length,
      pantau: results.filter((r) => r.label === 'PANTAU').length,
    }),
    [results]
  );

  const scan = useCallback(async () => {
    if (scanningRef.current) return;
    scanningRef.current = true;
    setScanning(true);
    setErrorMsg('');
    const universe = settings.universe;
    setProgress({ done: 0, total: universe.length });
    try {
      const { series: idx } = await fetchSeries(['^JKSE'], { daily: '1y', intraday: '5d' });
      if (idx[0]) setIhsg(idx[0]);
      const { series: got, errors: errs } = await fetchSeries(universe, {
        daily: '6mo',
        intraday: '5d',
        concurrency: universe.length > 150 ? 2 : 3,
        onProgress: (done, total, partial) => {
          setProgress({ done, total });
          setSeries(partial);
        },
      });
      setSeries(got);
      setErrors(errs);
      if (!got.length) throw new Error('Tidak ada data yang berhasil diambil dari Yahoo. Coba lagi beberapa saat.');
      const at = new Date().toISOString();
      setLastScan(at);
      setNow(new Date());
      cache.set('sc2_last_scan', at);
      newsRequested.current.clear();
      setNewsMap({});
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'Scan gagal');
    } finally {
      scanningRef.current = false;
      setScanning(false);
    }
  }, [settings.universe]);

  // Simpan snapshot & riwayat ke DB setelah scan
  useEffect(() => {
    if (!lastScan || !series.length || scanning || mode === 'BSJP') return;
    const top = allResults.filter((r) => r.score >= 55);
    cache.set(LS_SNAPSHOT, { at: lastScan, strategy, results: allResults.filter((r) => r.score >= 40).slice(0, 60) });
    if (top.length) {
      api
        .save(
          'screening_results',
          top.map((r) => ({
            date: r.asOf,
            ticker: r.ticker,
            strategy: r.strategy,
            price: r.price,
            support: r.metrics.support,
            resistance: r.metrics.resistance,
            rsi: Number(r.metrics.rsi.toFixed(1)),
            volume_ratio: Number(r.metrics.rvol.toFixed(2)),
            score: r.score,
            label: r.label,
            is_syariah: isSyariahTicker(r.ticker),
            entry: r.plan?.entry ?? null,
            sl: r.plan?.sl ?? null,
            tp1: r.plan?.tp1 ?? null,
          }))
        )
        .catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastScan, scanning, strategy, mode]);

  // Auto-refresh saat sesi berjalan
  useEffect(() => {
    // Daftar besar (>150 saham) terlalu berat untuk di-refresh otomatis
    if (!settings.autoRefreshMin || !lastScan || !sess.isTrading || settings.universe.length > 150) return;
    const ms = settings.autoRefreshMin * 60_000;
    const due = new Date(lastScan).getTime() + ms - Date.now();
    const t = setTimeout(() => {
      if (document.visibilityState === 'visible') scan();
    }, Math.max(5_000, due));
    return () => clearTimeout(t);
  }, [lastScan, sess.isTrading, settings.autoRefreshMin, settings.universe.length, scan]);

  // Berita untuk kandidat teratas
  useEffect(() => {
    const fromBsjp = bsjpRaw.filter((r) => r.label !== 'LEWATI').slice(0, 10).map((r) => r.ticker);
    const fromScore = results.filter((r) => r.score >= 55).slice(0, 10).map((r) => r.ticker);
    const want = Array.from(new Set([...fromBsjp, ...fromScore])).filter((t) => !newsRequested.current.has(t));
    if (!want.length) return;
    want.forEach((t) => newsRequested.current.add(t));
    setNewsLoading((p) => new Set([...Array.from(p), ...want]));
    (async () => {
      for (let i = 0; i < want.length; i += 5) {
        const chunk = want.slice(i, i + 5);
        try {
          const res = await fetch(`/api/news?tickers=${chunk.join(',')}`);
          const j = await res.json();
          if (j.news) setNewsMap((m) => ({ ...m, ...j.news }));
        } catch {
          /* berita opsional */
        }
        setNewsLoading((p) => {
          const n = new Set(p);
          chunk.forEach((t) => n.delete(t));
          return n;
        });
      }
    })();
  }, [results, bsjpRaw]);

  // Rapor BSJP: catat prediksi sore ini supaya besok bisa dicek benar/salahnya
  useEffect(() => {
    if (mode !== 'BSJP' || !lastScan || scanning || !bsjpModel) return;
    if (!bsjpTiming(new Date()).ok) return;
    const rows = bsjpRaw
      .filter((r) => !r.gates.length && r.plan && (r.label !== 'LEWATI' || r.probOpen >= 0.45))
      .slice(0, 15)
      .map((r) => ({
        date: r.asOf,
        ticker: r.ticker,
        strategy: 'BSJP',
        price: r.plan!.entry,
        support: r.plan!.sl,
        resistance: r.plan!.tp,
        rsi: 0,
        volume_ratio: 0,
        score: Math.round(r.probOpen * 100),
        label: r.label,
        is_syariah: isSyariahTicker(r.ticker),
        entry: r.plan!.entry,
        sl: r.plan!.sl,
        tp1: r.plan!.tp,
      }));
    if (rows.length) api.save('screening_results', rows).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastScan, scanning, mode]);

  const saveToWatchlist = async (r: ScreenResult) => {
    if (!r.plan) return;
    try {
      await api.save('watchlist', {
        ticker: r.ticker,
        strategy: r.strategy,
        entry_plan: r.plan.entry,
        tp: r.plan.tp1,
        sl: r.plan.sl,
        lot: Math.max(1, r.plan.lots),
        modal: Math.max(1, r.plan.lots) * 100 * r.plan.entry,
        score: r.score,
        note: r.factors
          .filter((f) => f.value >= 0.7)
          .map((f) => f.label)
          .join(', '),
      });
      setSaved((s) => new Set(s).add(r.ticker));
    } catch (e) {
      setErrorMsg(`Gagal simpan: ${e instanceof Error ? e.message : ''}`);
    }
  };

  const saveBsjp = async (r: BsjpResult) => {
    if (!r.plan) return;
    try {
      await api.save('watchlist', {
        ticker: r.ticker,
        strategy: 'BSJP',
        entry_plan: r.plan.entry,
        tp: r.plan.tp,
        sl: r.plan.sl,
        lot: Math.max(1, r.plan.lots),
        modal: Math.max(1, r.plan.lots) * 100 * r.plan.entry,
        score: Math.round(r.probOpen * 100),
        note: r.reasonsUp.join(', '),
      });
      setSaved((s) => new Set(s).add(r.ticker));
    } catch (e) {
      setErrorMsg(`Gagal simpan: ${e instanceof Error ? e.message : ''}`);
    }
  };

  // Isi halaman bergantung jam & localStorage: render hanya di browser agar tidak beda dengan versi server
  if (!mounted) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-black tracking-tight">Screener IDX</h1>
        <div className="h-12 rounded-2xl bg-[#1A1A1A] animate-pulse" />
      </div>
    );
  }

  const RegimeIcon = regime?.regime === 'BEARISH' ? TrendingDown : regime?.regime === 'BULLISH' ? TrendingUp : Activity;

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-2xl font-black tracking-tight">Screener IDX</h1>
        <p className="text-sm text-zinc-400">{settings.universe.length} saham likuid · BSJP, day trade &amp; rebound · rencana trade otomatis</p>
      </header>

      <SearchBox universe={settings.universe} />

      {/* Status pasar */}
      <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-3 flex items-center justify-between gap-3 text-sm">
        <div className="flex items-center gap-2">
          <span className={`w-2 h-2 rounded-full ${sess.isTrading ? 'bg-[#00C853] animate-pulse' : 'bg-zinc-600'}`} />
          <span className="font-semibold">{sess.label}</span>
          {sess.isTrading && <span className="text-zinc-500 text-xs">sisa {sess.minutesLeft} mnt</span>}
        </div>
        {regime ? (
          <div className="flex items-center gap-1.5">
            <RegimeIcon className={`w-4 h-4 ${regime.regime === 'BEARISH' ? 'text-[#FF3B30]' : regime.regime === 'BULLISH' ? 'text-[#00C853]' : 'text-[#FFB300]'}`} />
            <span className="font-semibold">IHSG {Math.round(regime.ihsg).toLocaleString('id-ID')}</span>
            <span className={regime.ihsgChangePct >= 0 ? 'text-[#00C853]' : 'text-[#FF3B30]'}>
              {regime.ihsgChangePct >= 0 ? '+' : ''}
              {regime.ihsgChangePct.toFixed(2)}%
            </span>
          </div>
        ) : (
          <span className="text-zinc-500 text-xs">IHSG muncul setelah scan</span>
        )}
      </div>
      {regime && (
        <div className="text-xs text-zinc-400 -mt-2 px-1">
          Pasar <b>{regime.regime}</b> — {regime.notes.join('; ')}. Data Yahoo tertunda ±10 menit.
        </div>
      )}

      {/* Strategi */}
      <div className="grid grid-cols-3 gap-1 bg-[#1A1A1A] p-1 rounded-2xl border border-[#2A2A2A]">
        {(['BSJP', 'DAYTRADE', 'REBOUND'] as Mode[]).map((s) => (
          <button
            key={s}
            onClick={() => setMode(s)}
            className={`py-2.5 rounded-xl text-sm font-bold transition ${mode === s ? 'bg-[#00C853] text-black' : 'text-zinc-400'}`}
          >
            {s === 'BSJP' ? 'BSJP' : s === 'DAYTRADE' ? 'Day Trade' : 'Rebound'}
          </button>
        ))}
      </div>
      <p className="text-xs text-zinc-500 -mt-2 px-1">
        {mode === 'BSJP'
          ? 'Beli Sore Jual Pagi: peluang harga besok pagi dibuka lebih tinggi, dipelajari dari histori 2 tahun (candle, volume, tren, kebiasaan saham, IHSG).'
          : strategy === 'DAYTRADE'
          ? sess.isTrading || sess.phase === 'ISTIRAHAT'
            ? 'Momentum intraday: di atas VWAP, volume relatif tinggi (disesuaikan jam), breakout opening range.'
            : 'Pasar tutup: menilai setup untuk sesi berikutnya dari candle harian (close dekat high, breakout, volume).'
          : 'Pantulan dari support saat oversold, dikonfirmasi candle pembalikan & volume.'}
      </p>

      {/* Filter */}
      <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl">
        <button onClick={() => setShowFilters(!showFilters)} className="w-full flex items-center justify-between px-4 py-3 text-sm">
          <span className="flex items-center gap-2 font-semibold">
            <SlidersHorizontal className="w-4 h-4" /> Filter
          </span>
          <span className="text-xs text-zinc-500">
            {PRICE_PRESETS.find((p) => p.key === pricePreset)?.label} · {syariah === 'all' ? 'Semua' : syariah === 'syariah' ? 'Syariah' : 'Non-syariah'}
            {onlyStrong ? (mode === 'BSJP' ? ' · Beli sore' : ' · Setup kuat') : ''} · Modal Rp{(settings.screen.modal / 1e6).toFixed(1)}jt, risiko {settings.screen.riskPct}%
          </span>
        </button>
        {showFilters && (
          <div className="px-4 pb-4 space-y-3">
            <Seg label="Harga" value={pricePreset} onChange={setPricePreset} options={PRICE_PRESETS.map((p) => ({ key: p.key, label: p.label }))} />
            <Seg
              label="Syariah"
              value={syariah}
              onChange={(v) => setSyariah(v as SyariahFilter)}
              options={[
                { key: 'all', label: 'Semua' },
                { key: 'syariah', label: 'Syariah' },
                { key: 'non_syariah', label: 'Non' },
              ]}
            />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={onlyStrong} onChange={(e) => setOnlyStrong(e.target.checked)} className="accent-[#00C853] w-4 h-4" />
              {mode === 'BSJP' ? 'Hanya tampilkan BELI SORE' : 'Hanya tampilkan SETUP KUAT (skor ≥ 70)'}
            </label>
            <p className="text-xs text-zinc-500">Modal, risiko per trade, biaya broker & daftar saham diatur di menu Atur.</p>
          </div>
        )}
      </div>

      <button
        onClick={scan}
        disabled={scanning}
        className="w-full bg-[#00C853] text-black font-extrabold rounded-2xl py-4 flex items-center justify-center gap-2 disabled:opacity-70 active:scale-[0.99]"
      >
        {scanning ? <Loader2 className="w-5 h-5 animate-spin" /> : <RefreshCw className="w-5 h-5" />}
        {scanning ? `Mengambil data ${progress.done}/${progress.total}…` : series.length ? 'SCAN ULANG' : `SCAN ${settings.universe.length} SAHAM`}
      </button>
      {scanning && (
        <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden -mt-2">
          <div className="h-full bg-[#00C853] transition-all" style={{ width: `${progress.total ? (progress.done / progress.total) * 100 : 0}%` }} />
        </div>
      )}

      {errorMsg && <div className="bg-[#FF3B30]/10 border border-[#FF3B30]/40 text-[#FF3B30] text-sm rounded-xl p-3">{errorMsg}</div>}

      {(lastScan || snapshot) && (
        <div className="text-xs text-zinc-500 flex flex-wrap gap-x-3">
          <span>
            {series.length ? `${series.length} saham terambil` : 'Hasil tersimpan (belum scan ulang)'} · {formatRelativeTimeIndo(lastScan || snapshot!.at)}
          </span>
          {errors.length > 0 && (
            <span title={errors.map((e) => `${e.ticker}: ${e.message}`).join('\n')}>
              {errors.length} gagal ({errors
                .slice(0, 4)
                .map((e) => e.ticker)
                .join(', ')}
              {errors.length > 4 ? '…' : ''})
            </span>
          )}
          {settings.autoRefreshMin > 0 && sess.isTrading && series.length > 0 && settings.universe.length <= 150 && <span>auto-refresh tiap {settings.autoRefreshMin} mnt</span>}
          {!cal && mode !== 'BSJP' && <span className="text-[#FFB300]">Belum ada kalibrasi — jalankan Backtest agar skor punya angka win rate</span>}
        </div>
      )}

      {mode === 'BSJP' && (
        <div className="space-y-3">
          <div className={`text-sm rounded-xl p-3 border ${timing.ok ? 'bg-[#00C853]/10 border-[#00C853]/30 text-[#00C853]' : 'bg-[#FFB300]/10 border-[#FFB300]/30 text-[#FFB300]'}`}>{timing.message}</div>
          {!bsjpModel ? (
            <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4 space-y-2">
              <div className="font-semibold">{modelOutdated ? 'Model BSJP perlu dilatih ulang' : 'Model BSJP belum dilatih'}</div>
              {modelOutdated && <p className="text-sm text-[#FFB300]">Aplikasi diperbarui (sekarang memperhitungkan hari libur bursa), jadi model lama tidak dipakai lagi.</p>}
              <p className="text-sm text-zinc-400">Sekali saja (lalu seminggu sekali): aplikasi mempelajari 2 tahun data untuk mengetahui kondisi penutupan seperti apa yang biasanya diikuti kenaikan besok pagi.</p>
              <BsjpTrainer settings={settings} onTrained={setBsjpModel} compact />
            </div>
          ) : (
            <details className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl">
              <summary className="px-4 py-3 text-sm cursor-pointer flex justify-between">
                <span className="font-semibold">Seberapa bisa dipercaya?</span>
                <span className={bsjpModel.threshold !== null ? 'text-[#00C853]' : 'text-[#FF3B30]'}>
                  {bsjpModel.threshold !== null && bsjpModel.test.picks.n > 0
                    ? `Uji: menang ${Math.round(bsjpModel.test.picks.winRate * 100)}%, rata-rata ${(bsjpModel.test.picks.avgRet * 100).toFixed(2)}%`
                    : 'Belum terbukti'}
                </span>
              </summary>
              <div className="px-2 pb-2 space-y-2">
                <BsjpModelSummary m={bsjpModel} />
                <Link href="/backtest" className="block text-center text-xs text-[#00C853] py-1">Lihat Rapor BSJP nyata (prediksi vs hasil sebenarnya) →</Link>
                <BsjpTrainer settings={settings} onTrained={setBsjpModel} />
              </div>
            </details>
          )}
          {bsjpModel && bsjpResults.length > 0 && <TodaySignals results={bsjpResults} timingOk={timing.ok} />}
          {bsjpModel && bsjpResults.length > 0 && (
            <div className="flex gap-2 text-xs">
              <span className="px-2.5 py-1 rounded-full bg-[#00C853]/15 text-[#00C853] font-semibold">{bsjpResults.filter((r) => r.label === 'BELI SORE').length} beli sore</span>
              <span className="px-2.5 py-1 rounded-full bg-[#FFB300]/15 text-[#FFB300] font-semibold">{bsjpResults.filter((r) => r.label === 'PANTAU').length} pantau</span>
              <span className="px-2.5 py-1 rounded-full bg-zinc-800 text-zinc-400">{bsjpResults.length} total</span>
            </div>
          )}
          {bsjpModel && series.length > 0 && bsjpResults.length > 0 && bsjpResults.every((r) => r.label !== 'BELI SORE') && (
            <div className="text-sm text-zinc-300 bg-[#1A1A1A] border border-[#2A2A2A] rounded-xl p-3">
              Hari ini tidak ada saham yang peluangnya cukup tinggi. <b>Tidak membeli juga keputusan yang baik.</b>
            </div>
          )}
          {bsjpResults.slice(0, visible).map((r) => (
            <BsjpCard key={`bsjp-${r.ticker}`} r={r} isSyariah={isSyariahTicker(r.ticker)} saved={saved.has(r.ticker)} onSave={() => saveBsjp(r)} />
          ))}
          {bsjpResults.length > visible && (
            <button onClick={() => setVisible((v) => v + 15)} className="w-full py-3 rounded-xl bg-[#1A1A1A] border border-[#2A2A2A] text-sm text-zinc-300">
              Tampilkan lagi ({bsjpResults.length - visible} tersisa)
            </button>
          )}
        </div>
      )}

      {mode !== 'BSJP' && results.length > 0 && (
        <div className="flex gap-2 text-xs">
          <span className="px-2.5 py-1 rounded-full bg-[#00C853]/15 text-[#00C853] font-semibold">{counts.kuat} setup kuat</span>
          <span className="px-2.5 py-1 rounded-full bg-[#FFB300]/15 text-[#FFB300] font-semibold">{counts.pantau} pantau</span>
          <span className="px-2.5 py-1 rounded-full bg-zinc-800 text-zinc-400">{results.length} total</span>
        </div>
      )}

      <div className="space-y-3">
        {results.slice(0, visible).map((r) => (
          <ResultCard
            key={`${r.strategy}-${r.ticker}`}
            r={r}
            cal={lookupCalibration(cal, r.score)}
            news={newsMap[r.ticker]}
            newsLoading={newsLoading.has(r.ticker)}
            isSyariah={isSyariahTicker(r.ticker)}
            saved={saved.has(r.ticker)}
            onSave={() => saveToWatchlist(r)}
          />
        ))}
      </div>
      {results.length > visible && (
        <button onClick={() => setVisible((v) => v + 15)} className="w-full py-3 rounded-xl bg-[#1A1A1A] border border-[#2A2A2A] text-sm text-zinc-300">
          Tampilkan lagi ({results.length - visible} tersisa)
        </button>
      )}

      {!scanning && (mode === 'BSJP' ? Boolean(bsjpModel) && !bsjpResults.length : !results.length) && (
        <div className="text-center text-zinc-500 text-sm py-10">
          {series.length ? 'Tidak ada saham yang lolos filter. Coba longgarkan filter.' : 'Tekan tombol scan untuk mulai.'}
        </div>
      )}

      <p className="text-[11px] text-zinc-600 leading-relaxed pt-2">
        Skor adalah alat bantu seleksi, bukan jaminan. Selalu pakai cut loss dan cek angka backtest. Bukan rekomendasi investasi.
      </p>
    </div>
  );
}

function Seg({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: { key: string; label: string }[] }) {
  return (
    <div>
      <div className="text-xs text-zinc-500 mb-1.5">{label}</div>
      <div className="flex flex-wrap gap-1.5">
        {options.map((o) => (
          <button
            key={o.key}
            onClick={() => onChange(o.key)}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${value === o.key ? 'bg-[#00C853] text-black' : 'bg-[#232323] text-zinc-300'}`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Ringkasan 1–3 sinyal terbaik hari ini dengan instruksi singkat. */
function TodaySignals({ results, timingOk }: { results: BsjpResult[]; timingOk: boolean }) {
  const picks = results.filter((r) => r.label === 'BELI SORE' && r.plan && !r.gates.length).slice(0, 3);
  const n = (v: number) => Math.round(v).toLocaleString('id-ID');
  return (
    <div className={`rounded-2xl p-4 border ${picks.length ? 'bg-[#00C853]/10 border-[#00C853]/40' : 'bg-[#1A1A1A] border-[#2A2A2A]'}`}>
      <div className="text-sm font-bold">{timingOk ? 'Sinyal BSJP hari ini' : 'Sinyal BSJP (data terakhir)'}</div>
      {picks.length === 0 ? (
        <p className="text-sm text-zinc-300 mt-1">Tidak ada saham yang lolos ambang terbukti. <b>Hari ini sebaiknya tidak BSJP.</b></p>
      ) : (
        <div className="mt-2 space-y-2">
          {picks.map((r, i) => (
            <div key={r.ticker} className="flex items-center justify-between gap-2 text-sm">
              <div className="min-w-0">
                <span className="font-black">
                  {i + 1}. {r.ticker}
                </span>{' '}
                <span className="text-[#00C853] font-semibold">{Math.round(r.probOpen * 100)}%</span>
                <div className="text-[11px] text-zinc-400 truncate">
                  {r.probSl !== null ? `risiko CL sore ${Math.round(r.probSl * 100)}% · ` : ''}
                  {r.reasonsUp[0] || ''}
                </div>
              </div>
              <div className="text-right text-xs shrink-0">
                <div>
                  Beli ≤ <b>{n(r.plan!.entry)}</b> · {r.plan!.lots} lot
                </div>
                <div className="text-zinc-400">
                  Jual <span className="text-[#00C853]">{n(r.plan!.tp)}</span> · CL <span className="text-[#FF3B30]">{n(r.plan!.sl)}</span>
                </div>
              </div>
            </div>
          ))}
          <p className="text-[11px] text-zinc-400 pt-1">Beli sebelum 15.50. Besok: antre jual di target sejak pra-pembukaan; jika dibuka di bawah CL atau sampai 10.00 belum kena, jual di harga pasar.</p>
        </div>
      )}
    </div>
  );
}
