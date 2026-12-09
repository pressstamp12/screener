'use client';

import { useCallback, useEffect, useState } from 'react';
import { ClipboardCheck, Loader2, RefreshCw } from 'lucide-react';
import { api, fetchSeries, loadSettings } from '@/lib/client';

interface Row {
  date: string;
  ticker: string;
  label: string;
  score: number;
  entry: number | null;
  sl: number | null;
  tp1: number | null;
  strategy: string;
}

interface Outcome extends Row {
  status: 'MENANG' | 'KALAH' | 'MENUNGGU';
  nextDate?: string;
  open?: number;
  high?: number;
  retOpen?: number;
  hitTp?: boolean;
}

const pct = (v: number, d = 1) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(d)}%`;

/**
 * Rapor BSJP nyata: setiap prediksi sore yang tercatat dicek dengan harga
 * pembukaan hari bursa berikutnya. Ini ukuran akurasi paling jujur.
 */
export default function BsjpReport() {
  const [items, setItems] = useState<Outcome[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const since = new Date(Date.now() - 60 * 86_400_000).toISOString().slice(0, 10);
      const rows = (await api.get<Row>('screening_results', { since, limit: '2000' })).filter((r) => r.strategy === 'BSJP' && r.entry);
      if (!rows.length) {
        setItems([]);
        return;
      }
      const tickers = Array.from(new Set(rows.map((r) => r.ticker)));
      const { series } = await fetchSeries(tickers, { daily: '6mo', intraday: 'none' });
      const byT = new Map(series.map((s) => [s.ticker, s.daily]));
      const fees = loadSettings().screen.fees;
      const out: Outcome[] = rows.map((r) => {
        const d = byT.get(r.ticker) || [];
        const i = d.findIndex((c) => c.date === r.date);
        const nx = i >= 0 ? d[i + 1] : d.find((c) => c.date > r.date);
        if (!nx) return { ...r, status: 'MENUNGGU' };
        const retOpen = (nx.open * (1 - fees.sellPct / 100)) / (r.entry! * (1 + fees.buyPct / 100)) - 1;
        return { ...r, status: retOpen > 0 ? 'MENANG' : 'KALAH', nextDate: nx.date, open: nx.open, high: nx.high, retOpen, hitTp: r.tp1 ? nx.high >= r.tp1 : false };
      });
      out.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.score - a.score));
      setItems(out);
    } catch (e) {
      const ex = e as Error & { notConfigured?: boolean };
      setErr(ex.notConfigured ? 'Rapor butuh database Supabase.' : ex.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const done = items.filter((x) => x.status !== 'MENUNGGU');
  const group = (label: string) => {
    const g = done.filter((x) => x.label === label);
    return {
      n: g.length,
      win: g.length ? g.filter((x) => x.status === 'MENANG').length / g.length : 0,
      avg: g.length ? g.reduce((a, x) => a + (x.retOpen || 0), 0) / g.length : 0,
      tp: g.length ? g.filter((x) => x.hitTp).length / g.length : 0,
    };
  };

  return (
    <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 font-semibold">
          <ClipboardCheck className="w-5 h-5 text-[#00C853]" /> Rapor BSJP nyata
        </div>
        <button onClick={load} disabled={loading} className="text-xs flex items-center gap-1 text-zinc-400">
          {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />} Perbarui
        </button>
      </div>
      <p className="text-xs text-zinc-500">
        Setiap kali Anda scan BSJP antara 14.30–15.59, prediksinya dicatat otomatis, lalu dicocokkan dengan harga pembukaan hari bursa berikutnya (sudah dipotong biaya). Ini angka akurasi yang paling jujur.
      </p>
      {err && <p className="text-sm text-[#FF3B30]">{err}</p>}
      {!loading && !err && items.length === 0 && <p className="text-sm text-zinc-400">Belum ada catatan. Scan BSJP sore ini (14.30–15.59), lalu cek lagi besok setelah pasar buka.</p>}

      {done.length > 0 && (
        <div className="grid grid-cols-2 gap-2">
          {['BELI SORE', 'PANTAU'].map((l) => {
            const g = group(l);
            return (
              <div key={l} className="bg-[#232323] rounded-xl p-2.5">
                <div className="text-[11px] text-zinc-500">{l}</div>
                <div className={`text-xl font-black ${g.n ? (g.avg > 0 ? 'text-[#00C853]' : 'text-[#FF3B30]') : ''}`}>{g.n ? `${Math.round(g.win * 100)}%` : '—'}</div>
                <div className="text-[10px] text-zinc-500">{g.n ? `${g.n} sinyal · rata-rata ${pct(g.avg, 2)} · kena target ${Math.round(g.tp * 100)}%` : 'belum ada'}</div>
              </div>
            );
          })}
        </div>
      )}
      {done.length > 0 && done.length < 30 && <p className="text-[11px] text-[#FFB300]">Sampel masih sedikit ({done.length}). Butuh ±30 sinyal sebelum angka ini bisa dipercaya.</p>}

      {items.length > 0 && (
        <div className="space-y-1 max-h-72 overflow-y-auto">
          {items.slice(0, 40).map((x) => (
            <div key={`${x.date}-${x.ticker}`} className="flex items-center justify-between text-xs py-1 border-b border-[#232323] last:border-0">
              <span className="text-zinc-400 w-20">{x.date.slice(5)}</span>
              <span className="font-bold w-14">{x.ticker}</span>
              <span className="text-zinc-500 w-16">{x.score}% · {x.label === 'BELI SORE' ? 'BS' : x.label === 'PANTAU' ? 'P' : '-'}</span>
              <span className={`w-24 text-right font-semibold ${x.status === 'MENANG' ? 'text-[#00C853]' : x.status === 'KALAH' ? 'text-[#FF3B30]' : 'text-zinc-500'}`}>
                {x.status === 'MENUNGGU' ? 'menunggu' : `${pct(x.retOpen!)}${x.hitTp ? ' · TP' : ''}`}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
