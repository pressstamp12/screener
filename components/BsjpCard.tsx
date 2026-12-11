'use client';

import { AlertTriangle, BookmarkPlus, Check, CheckCircle2, XCircle } from 'lucide-react';
import type { BsjpResult } from '@/lib/bsjp';
import { formatPercent, formatRupiah } from '@/lib/format';

const n = (v: number) => Math.round(v).toLocaleString('id-ID');
const STYLE: Record<string, string> = {
  'BELI SORE': 'bg-[#00C853]/15 text-[#00C853] border-[#00C853]/40',
  PANTAU: 'bg-[#FFB300]/15 text-[#FFB300] border-[#FFB300]/40',
  LEWATI: 'bg-zinc-700/30 text-zinc-400 border-zinc-600/40',
};

export default function BsjpCard({ r, isSyariah, saved, onSave }: { r: BsjpResult; isSyariah: boolean; saved: boolean; onSave: () => void }) {
  const p = r.plan;
  const prob = Math.round(r.probOpen * 100);
  return (
    <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="text-lg font-extrabold">{r.ticker}</span>
            {isSyariah && <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-900/40 text-emerald-300">Syariah</span>}
          </div>
          <div className="text-xs text-zinc-500 truncate">{r.name}</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-lg font-bold text-white">{n(r.price)}</span>
            <span className={`text-sm font-semibold ${r.changePct >= 0 ? 'text-[#00C853]' : 'text-[#FF3B30]'}`}>{formatPercent(r.changePct)}</span>
            {r.lastHourPct !== null && <span className="text-[11px] text-zinc-500">1 jam terakhir {formatPercent(r.lastHourPct)}</span>}
          </div>
        </div>
        <div className="text-right shrink-0">
          <div className="text-[10px] text-zinc-500">Peluang untung BSJP</div>
          <div className={`text-3xl font-black leading-none ${prob >= 55 ? 'text-[#00C853]' : prob >= 45 ? 'text-white' : 'text-zinc-500'}`}>{prob}%</div>
          <div className={`mt-1 text-[10px] font-bold px-2 py-0.5 rounded-full border inline-block ${STYLE[r.label]}`}>{r.label}</div>
        </div>
      </div>

      <div className="mt-1 text-xs text-zinc-400">
        Peluang sempat menyentuh target: {Math.round(r.probTp * 100)}%
        {r.probSl !== null && (
          <span className={r.probSl >= 0.3 ? 'text-[#FF3B30]' : ''}> · kena cut loss sebelum closing: {Math.round(r.probSl * 100)}%</span>
        )}
      </div>

      {(r.reasonsUp.length > 0 || r.reasonsDown.length > 0) && (
        <div className="mt-3 space-y-1">
          {r.reasonsUp.map((t) => (
            <div key={t} className="flex gap-1.5 text-xs text-zinc-200">
              <CheckCircle2 className="w-3.5 h-3.5 text-[#00C853] shrink-0 mt-0.5" /> {t}
            </div>
          ))}
          {r.reasonsDown.map((t) => (
            <div key={t} className="flex gap-1.5 text-xs text-zinc-400">
              <XCircle className="w-3.5 h-3.5 text-[#FF3B30] shrink-0 mt-0.5" /> {t}
            </div>
          ))}
        </div>
      )}

      {p && r.gates.length === 0 && r.label !== 'LEWATI' && (
        <>
          <div className="mt-3 grid grid-cols-3 gap-1.5 text-center">
            <Box label="Beli sore" value={`≤ ${n(p.entry)}`} />
            <Box label="Jual pagi (target)" value={n(p.tp)} tone="green" />
            <Box label="Cut loss" value={n(p.sl)} tone="red" />
          </div>
          <div className="mt-2 text-xs text-zinc-400 leading-relaxed">
            {p.lots > 0 ? (
              <>
                <b className="text-zinc-200">{p.lots} lot</b> ≈ {formatRupiah(p.cost)} · kalau kena target +{formatRupiah(p.profitTp)} · kalau cut loss −{formatRupiah(p.maxLoss)}
              </>
            ) : (
              <>Modal/risiko belum cukup untuk 1 lot</>
            )}
            <span className="block mt-1 text-zinc-500">
              Besok: pasang jual di {n(p.tp)} sejak pra-pembukaan. Kalau dibuka di bawah {n(p.sl)} atau sampai 10.00 belum kena target, jual di harga pasar.
            </span>
          </div>
        </>
      )}

      {r.gates.length > 0 && <div className="mt-3 text-xs text-zinc-400">⛔ {r.gates.join(' · ')}</div>}
      {r.warnings.map((w) => (
        <div key={w} className="mt-1.5 flex gap-1.5 text-xs text-[#FFB300]">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {w}
        </div>
      ))}

      <button
        onClick={onSave}
        disabled={saved || !p || r.gates.length > 0}
        className={`mt-3 w-full flex items-center justify-center gap-1 text-xs py-2 rounded-xl font-semibold ${saved ? 'bg-[#00C853]/15 text-[#00C853]' : 'bg-[#232323] text-zinc-200'} disabled:opacity-60`}
      >
        {saved ? <Check className="w-4 h-4" /> : <BookmarkPlus className="w-4 h-4" />} {saved ? 'Tersimpan di Watchlist' : 'Simpan ke Watchlist'}
      </button>
    </div>
  );
}

function Box({ label, value, tone }: { label: string; value: string; tone?: 'red' | 'green' }) {
  return (
    <div className="bg-[#232323] rounded-xl py-2 px-1">
      <div className="text-[10px] text-zinc-500">{label}</div>
      <div className={`text-sm font-bold ${tone === 'red' ? 'text-[#FF3B30]' : tone === 'green' ? 'text-[#00C853]' : 'text-zinc-100'}`}>{value}</div>
    </div>
  );
}
