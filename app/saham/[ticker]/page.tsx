'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowLeft, Loader2, Minus, Plus } from 'lucide-react';
import BsjpCard from '@/components/BsjpCard';
import ResultCard from '@/components/ResultCard';
import SearchBox from '@/components/SearchBox';
import SupportStatsCard from '@/components/SupportStatsCard';
import { isSyariahTicker } from '@/data/syariah-list';
import { DayContext, isModelCompatible, MarketContext, screenBsjp } from '@/lib/bsjp';
import { AppSettings, api, cache, DEFAULT_APP_SETTINGS, fetchSeries, loadBsjpModel, loadCalibration, loadSettings, saveSettings } from '@/lib/client';
import { ema } from '@/lib/indicators';
import { applyNews, lookupCalibration, marketRegime, screenStock } from '@/lib/scoring';
import type { StockSeries, TickerNewsBundle } from '@/lib/types';
import { formatPercent } from '@/lib/format';

export default function SahamPage({ params }: { params: { ticker: string } }) {
  const ticker = decodeURIComponent(params.ticker).toUpperCase().replace(/\.JK$/, '');
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [series, setSeries] = useState<StockSeries | null>(null);
  const [ihsg, setIhsg] = useState<StockSeries | null>(null);
  const [news, setNews] = useState<TickerNewsBundle | undefined>();
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(true);
  const [saved, setSaved] = useState<Set<string>>(new Set());
  const [msg, setMsg] = useState('');
  const now = useMemo(() => new Date(), []);

  useEffect(() => {
    setSettings(loadSettings());
    (async () => {
      setLoading(true);
      setErr('');
      const [{ series: s, errors }, { series: idx }] = await Promise.all([
        fetchSeries([ticker], { daily: '2y', intraday: '5d' }),
        fetchSeries(['^JKSE'], { daily: '1y', intraday: '5d' }),
      ]);
      if (!s[0]) setErr(errors[0]?.message || `Data ${ticker} tidak ditemukan. Pastikan kodenya benar.`);
      setSeries(s[0] || null);
      setIhsg(idx[0] || null);
      setLoading(false);
      fetch(`/api/news?tickers=${ticker}`)
        .then((r) => r.json())
        .then((j) => setNews(j.news?.[ticker]))
        .catch(() => {});
    })();
    api
      .get<{ ticker: string }>('watchlist')
      .then((rows) => setSaved(new Set(rows.map((r) => r.ticker))))
      .catch(() => {});
  }, [ticker]);

  const regime = useMemo(() => (ihsg ? marketRegime(ihsg.daily, ihsg.intraday, now) : null), [ihsg, now]);
  const input = useMemo(() => (series ? { ticker, name: series.name, daily: series.daily, intraday: series.intraday } : null), [series, ticker]);
  const [model, setModel] = useState<ReturnType<typeof loadBsjpModelSafe>>(null);
  useEffect(() => setModel(loadBsjpModelSafe()), []);
  // Konteks pasar dari scan terakhir (kalau tanggalnya sama dengan data saham ini)
  const ctx = useMemo<MarketContext | undefined>(() => {
    const c = cache.get<{ date: string; ctx: DayContext }>('sc2_ctx_today');
    return c ? new Map([[c.date, c.ctx]]) : undefined;
  }, []);
  const bsjp = useMemo(
    () => (input && ihsg && model ? screenBsjp(input, ihsg.daily, ihsg.intraday, model, settings.screen, now, ctx) : null),
    [input, ihsg, model, settings.screen, now, ctx]
  );
  const dt = useMemo(() => (input ? screenStock(input, 'DAYTRADE', regime, settings.screen, now) : null), [input, regime, settings.screen, now]);
  const reb = useMemo(() => (input ? screenStock(input, 'REBOUND', regime, settings.screen, now) : null), [input, regime, settings.screen, now]);

  const inUniverse = settings.universe.includes(ticker);
  const toggleUniverse = async () => {
    const universe = inUniverse ? settings.universe.filter((t) => t !== ticker) : [...settings.universe, ticker];
    const next = { ...settings, universe };
    setSettings(next);
    await saveSettings(next);
    setMsg(inUniverse ? `${ticker} dihapus dari daftar scan` : `${ticker} ditambahkan ke daftar scan (${universe.length} saham)`);
    setTimeout(() => setMsg(''), 2500);
  };

  const saveWatch = async (row: Record<string, unknown>) => {
    try {
      await api.save('watchlist', row);
      setSaved((s) => new Set(s).add(ticker));
    } catch (e) {
      setMsg(`Gagal simpan: ${e instanceof Error ? e.message : ''}`);
    }
  };

  const last = series?.daily[series.daily.length - 1];
  const prev = series?.daily[series.daily.length - 2];
  const price = series?.price ?? last?.close ?? 0;
  const chg = prev ? (price / prev.close - 1) * 100 : 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Link href="/" className="p-2 -ml-2 text-zinc-400">
          <ArrowLeft className="w-5 h-5" />
        </Link>
        <div className="flex-1">
          <SearchBox universe={settings.universe} />
        </div>
      </div>

      {loading && (
        <div className="flex items-center gap-2 text-zinc-400 text-sm py-10 justify-center">
          <Loader2 className="w-5 h-5 animate-spin" /> Menganalisa {ticker}…
        </div>
      )}
      {err && <div className="bg-[#FF3B30]/10 border border-[#FF3B30]/40 text-[#FF3B30] text-sm rounded-xl p-3">{err}</div>}

      {series && (
        <>
          <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h1 className="text-2xl font-black">{ticker}</h1>
                  {isSyariahTicker(ticker) ? (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-900/40 text-emerald-300">Syariah</span>
                  ) : (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-400">Non-syariah</span>
                  )}
                </div>
                <div className="text-xs text-zinc-500 truncate">{series.name}</div>
              </div>
              <div className="text-right">
                <div className="text-xl font-bold">{Math.round(price).toLocaleString('id-ID')}</div>
                <div className={`text-sm font-semibold ${chg >= 0 ? 'text-[#00C853]' : 'text-[#FF3B30]'}`}>{formatPercent(chg)}</div>
              </div>
            </div>
            <PriceChart series={series} />
            <button
              onClick={toggleUniverse}
              className={`mt-3 w-full flex items-center justify-center gap-1.5 text-xs py-2 rounded-xl font-semibold ${inUniverse ? 'bg-[#232323] text-zinc-300' : 'bg-[#00C853] text-black'}`}
            >
              {inUniverse ? <Minus className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
              {inUniverse ? 'Hapus dari daftar scan' : 'Tambahkan ke daftar scan'}
            </button>
            {msg && <div className="text-xs text-[#00C853] text-center mt-2">{msg}</div>}
          </div>

          <Section title="Support: benarkah sering mantul?">
            <SupportStatsCard daily={series.daily} />
          </Section>

          <Section title="BSJP — beli sore, jual besok pagi">
            {bsjp ? (
              <BsjpCard
                r={bsjp}
                isSyariah={isSyariahTicker(ticker)}
                saved={saved.has(ticker)}
                onSave={() =>
                  bsjp.plan &&
                  saveWatch({
                    ticker,
                    strategy: 'BSJP',
                    entry_plan: bsjp.plan.entry,
                    tp: bsjp.plan.tp,
                    sl: bsjp.plan.sl,
                    lot: Math.max(1, bsjp.plan.lots),
                    modal: Math.max(1, bsjp.plan.lots) * 100 * bsjp.plan.entry,
                    score: Math.round(bsjp.probOpen * 100),
                    note: bsjp.reasonsUp.join(', '),
                  })
                }
              />
            ) : (
              <p className="text-sm text-zinc-500">{model ? 'Data saham ini belum cukup untuk BSJP (butuh ±6 bulan histori).' : 'Latih model BSJP dulu di tab BSJP pada Screener.'}</p>
            )}
          </Section>

          {[
            { title: 'Day Trade', r: dt, strat: 'DAYTRADE' as const },
            { title: 'Rebound', r: reb, strat: 'REBOUND' as const },
          ].map(({ title, r, strat }) => (
            <Section key={title} title={title}>
              {r ? (
                <ResultCard
                  r={applyNews(r, news)}
                  cal={lookupCalibration(loadCalibration(strat, 'EOD'), r.score)}
                  news={news}
                  isSyariah={isSyariahTicker(ticker)}
                  saved={saved.has(ticker)}
                  onSave={() =>
                    r.plan &&
                    saveWatch({
                      ticker,
                      strategy: strat,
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
                    })
                  }
                />
              ) : (
                <p className="text-sm text-zinc-500">Histori belum cukup untuk dianalisa.</p>
              )}
            </Section>
          ))}
        </>
      )}
    </div>
  );
}

function loadBsjpModelSafe() {
  if (typeof window === 'undefined') return null;
  const m = loadBsjpModel();
  return isModelCompatible(m) ? m : null;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-2">
      <h2 className="text-sm font-bold text-zinc-300 px-1">{title}</h2>
      {children}
    </div>
  );
}

/** Grafik garis 6 bulan: harga penutupan + EMA20. */
function PriceChart({ series }: { series: StockSeries }) {
  const d = series.daily.slice(-125);
  if (d.length < 10) return null;
  const closes = d.map((c) => c.close);
  const e20 = ema(series.daily.map((c) => c.close), 20).slice(-d.length);
  const vals = [...closes, ...e20.filter((v) => Number.isFinite(v))];
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const W = 320;
  const H = 110;
  const x = (i: number) => (i / (d.length - 1)) * W;
  const y = (v: number) => H - ((v - min) / (max - min || 1)) * (H - 8) - 4;
  const path = (arr: number[]) =>
    arr
      .map((v, i) => (Number.isFinite(v) ? `${i === 0 || !Number.isFinite(arr[i - 1]) ? 'M' : 'L'}${x(i).toFixed(1)},${y(v).toFixed(1)}` : ''))
      .join('');
  const up = closes[closes.length - 1] >= closes[0];
  return (
    <div className="mt-3">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-28" preserveAspectRatio="none" role="img" aria-label="Grafik harga 6 bulan">
        <path d={path(e20)} fill="none" stroke="#71717a" strokeWidth="1" strokeDasharray="3 3" />
        <path d={path(closes)} fill="none" stroke={up ? '#00C853' : '#FF3B30'} strokeWidth="1.8" />
      </svg>
      <div className="flex justify-between text-[10px] text-zinc-500">
        <span>{d[0].date}</span>
        <span>
          6 bln: {Math.round(min).toLocaleString('id-ID')}–{Math.round(max).toLocaleString('id-ID')} · garis putus = EMA20
        </span>
        <span>{d[d.length - 1].date}</span>
      </div>
    </div>
  );
}
