'use client';

import { useState } from 'react';
import { Brain, Loader2 } from 'lucide-react';
import { buildContext, buildSamples, BsjpModel, DEFAULT_BSJP, ihsgMap, Sample, trainBsjp } from '@/lib/bsjp';
import { AppSettings, fetchSeries, saveBsjpModel } from '@/lib/client';

const pct = (v: number, d = 0) => `${(v * 100).toFixed(d)}%`;

/** Tombol untuk melatih ulang model BSJP dari data 2 tahun seluruh universe. */
export default function BsjpTrainer({ settings, onTrained, compact }: { settings: AppSettings; onTrained: (m: BsjpModel) => void; compact?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState('');
  const [err, setErr] = useState('');

  const train = async () => {
    setBusy(true);
    setErr('');
    try {
      setPhase('Mengambil data IHSG');
      const { series: idx } = await fetchSeries(['^JKSE'], { daily: '2y', intraday: 'none' });
      if (!idx[0]) throw new Error('Data IHSG gagal diambil, coba lagi.');
      const ih = ihsgMap(idx[0].daily);
      const cfg = { ...DEFAULT_BSJP, fees: settings.screen.fees };
      const { series } = await fetchSeries(settings.universe, {
        daily: '2y',
        intraday: 'none',
        onProgress: (d, t) => setPhase(`Mengambil data 2 tahun ${d}/${t} saham`),
      });
      if (series.length < 10) throw new Error('Data saham yang berhasil diambil terlalu sedikit. Coba lagi beberapa saat.');
      setPhase('Menghitung konteks pasar harian');
      await new Promise((r) => setTimeout(r, 30));
      const ctx = buildContext(series);
      setPhase('Menyusun contoh dari histori');
      await new Promise((r) => setTimeout(r, 30));
      const samples: Sample[] = [];
      for (const s of series) samples.push(...buildSamples(s.ticker, s.daily, ih, cfg, ctx));
      const n = samples.length.toLocaleString('id-ID');
      const model = await trainBsjp(samples, cfg, (m) => setPhase(`${m} (${n} contoh)`));
      await saveBsjpModel(model);
      onTrained(model);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Gagal melatih model');
    } finally {
      setBusy(false);
      setPhase('');
    }
  };

  return (
    <div className={compact ? '' : 'bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4 space-y-2'}>
      <button onClick={train} disabled={busy} className="w-full bg-[#00C853] text-black font-extrabold rounded-xl py-3 flex items-center justify-center gap-2 disabled:opacity-70">
        {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Brain className="w-5 h-5" />}
        {busy ? phase : 'LATIH MODEL BSJP'}
      </button>
      {!busy && <p className="text-xs text-zinc-500">Mengunduh 2 tahun data {settings.universe.length} saham lalu belajar & menguji 2 jenis model. Sekitar 1–3 menit. Ulangi seminggu sekali.</p>}
      {err && <p className="text-sm text-[#FF3B30]">{err}</p>}
    </div>
  );
}

/** Ringkasan kejujuran model: seberapa bagus di data uji yang tidak dipelajarinya. */
export function BsjpModelSummary({ m }: { m: BsjpModel }) {
  const t = m.test;
  const edge = m.threshold !== null && t.picks.n > 0 && t.picks.avgRet > 0;
  const days = Math.max(1, Math.round((Date.now() - new Date(m.trainedAt).getTime()) / 86_400_000));
  const v = m.validation;
  return (
    <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4 space-y-3">
      <div className="text-xs text-zinc-500">
        Belajar dari {m.samples.toLocaleString('id-ID')} contoh · {m.tickers} saham · {m.from} s/d {m.to} · dilatih {days <= 1 ? 'hari ini' : `${days} hari lalu`}
      </div>
      <div className={`rounded-xl p-3 text-sm ${edge ? 'bg-[#00C853]/10 text-[#00C853]' : 'bg-[#FF3B30]/10 text-[#FF3B30]'}`}>
        {edge ? (
          <>
            <b>Terbukti di data uji.</b> Ikut sinyal BELI SORE (peluang ≥ {pct(m.threshold!)}, maks 3 saham/hari) pada {t.testFrom} s/d {t.testTo} — periode yang tidak dipakai saat belajar maupun saat memilih ambang.
          </>
        ) : (
          <>
            <b>Belum terbukti.</b> Di data uji, sinyal belum cukup menguntungkan setelah biaya. Aplikasi tidak akan memberi label BELI SORE. Latih ulang minggu depan atau perluas daftar saham.
          </>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2 text-center">
        <Box label="Beli acak (semua saham)" value={pct(t.baseWinRate)} sub={`rata-rata ${(t.baseAvgRet * 100).toFixed(2)}%`} />
        <Box
          label="Ikut sinyal BELI SORE"
          value={t.picks.n ? pct(t.picks.winRate) : '—'}
          sub={t.picks.n ? `rata-rata ${(t.picks.avgRet * 100).toFixed(2)}% · ${t.picks.n} trade · ${t.picks.tradeDays} hari` : 'tidak ada sinyal'}
          good={t.picks.n ? t.picks.avgRet > 0 : undefined}
        />
      </div>
      <p className="text-[11px] text-zinc-500">
        Persentase = seberapa sering untung jika dijual saat pembukaan besok, sudah dipotong biaya. Hari uji: {t.testDays}. Skor pembeda (AUC) {t.auc.toFixed(2)} — 0,50 artinya sama dengan menebak.
      </p>
      <p className="text-[11px] text-zinc-500">
        Model dipakai: <b className="text-zinc-300">{m.kind === 'gbdt' ? 'Gradient Boosting' : 'Linear'}</b> (dipilih otomatis di data validasi: linear AUC {v.logitAuc.toFixed(2)}, boosting AUC {v.gbdtAuc.toFixed(2)}).
      </p>
      <div>
        <div className="text-xs font-semibold text-zinc-300 mb-1.5">Peluang menurut model vs kenyataan di data uji</div>
        <div className="space-y-1">
          {t.buckets
            .filter((b) => b.n > 0)
            .map((b) => (
              <div key={b.min} className="flex justify-between text-xs">
                <span className="text-zinc-400">
                  Peluang {pct(b.min)}–{pct(b.max)}
                </span>
                <span>
                  <b className={b.avgRet > 0 ? 'text-[#00C853]' : 'text-zinc-300'}>{pct(b.winRate)} untung</b>
                  <span className="text-zinc-500">
                    {' '}
                    · rata-rata {(b.avgRet * 100).toFixed(2)}% · {b.n}x
                  </span>
                </span>
              </div>
            ))}
        </div>
      </div>
    </div>
  );
}

function Box({ label, value, sub, good }: { label: string; value: string; sub: string; good?: boolean }) {
  return (
    <div className="bg-[#232323] rounded-xl p-2.5">
      <div className="text-[11px] text-zinc-500">{label}</div>
      <div className={`text-xl font-black ${good === undefined ? '' : good ? 'text-[#00C853]' : 'text-[#FF3B30]'}`}>{value}</div>
      <div className="text-[10px] text-zinc-500">{sub}</div>
    </div>
  );
}
