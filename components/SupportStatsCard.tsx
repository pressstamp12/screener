'use client';

import { useMemo } from 'react';
import { Layers } from 'lucide-react';
import { supportStats } from '@/lib/supportStats';
import type { Candle } from '@/lib/types';

const n = (v: number) => Math.round(v).toLocaleString('id-ID');
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** "Apakah support saham ini benar-benar sering memantul?" — diuji dengan histori saham itu sendiri. */
export default function SupportStatsCard({ daily }: { daily: Candle[] }) {
  const s = useMemo(() => supportStats(daily), [daily]);
  if (!s) return <p className="text-sm text-zinc-500">Histori belum cukup untuk menguji support.</p>;
  const cur = s.current;
  const curBounce = cur.history.length ? cur.history.filter((e) => e.result === 'MANTUL').length : 0;
  const verdict =
    s.n < 5
      ? { text: 'Sampel terlalu sedikit untuk disimpulkan', tone: 'text-zinc-400' }
      : s.avgRet > 0 && s.bounceRate >= 0.5
        ? { text: 'Support saham ini historis cukup bisa diandalkan', tone: 'text-[#00C853]' }
        : { text: 'Support saham ini historis sering jebol — hati-hati', tone: 'text-[#FF3B30]' };

  return (
    <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4 space-y-3">
      <div className="flex items-center gap-2 font-semibold text-sm">
        <Layers className="w-4 h-4 text-[#00C853]" /> Uji pantulan support ({daily[0]?.date.slice(0, 7)} s/d sekarang)
      </div>
      <div className={`text-sm font-semibold ${verdict.tone}`}>{verdict.text}</div>
      <div className="grid grid-cols-3 gap-2 text-center">
        <Box label="Uji support" value={String(s.n)} />
        <Box label="Mantul" value={s.n ? pct(s.bounceRate) : '—'} good={s.bounceRate >= 0.5} />
        <Box label="Rata-rata/trade" value={s.n ? `${s.avgRet >= 0 ? '+' : ''}${(s.avgRet * 100).toFixed(1)}%` : '—'} good={s.avgRet > 0} />
      </div>
      <div className="space-y-1">
        {s.byTouches
          .filter((b) => b.n > 0)
          .map((b) => (
            <div key={b.label} className="flex justify-between text-xs">
              <span className="text-zinc-400">Support yang sudah {b.label}</span>
              <span>
                <b className={b.bounceRate >= 0.5 ? 'text-[#00C853]' : 'text-[#FF3B30]'}>{pct(b.bounceRate)} mantul</b>
                <span className="text-zinc-500">
                  {' '}
                  · {(b.avgRet * 100).toFixed(1)}% · {b.n}x
                </span>
              </span>
            </div>
          ))}
      </div>
      {cur.level && (
        <div className="bg-[#232323] rounded-xl p-3 text-xs space-y-1">
          <div>
            Support terdekat: <b className="text-white">{n(cur.level.level)}</b> ({cur.level.touches}x tersentuh, terakhir {cur.level.lastTouch})
            {cur.distPct !== null && <span className="text-zinc-400"> · harga {cur.distPct.toFixed(1)}% di atasnya</span>}
          </div>
          {cur.history.length > 0 && (
            <div className="text-zinc-400">
              Di level ini: {curBounce} dari {cur.history.length} kali mantul ({cur.history.map((e) => (e.result === 'MANTUL' ? '✓' : e.result === 'JEBOL' ? '✗' : '–')).join(' ')})
            </div>
          )}
          {cur.entry && cur.sl && cur.tp && (
            <div>
              Rencana: antre beli <b>{n(cur.entry)}</b> · cut loss <span className="text-[#FF3B30]">{n(cur.sl)}</span> · target{' '}
              <span className="text-[#00C853]">{n(cur.tp)}</span> (maks 5 hari)
            </div>
          )}
        </div>
      )}
      <p className="text-[11px] text-zinc-500">
        Simulasi: beli di harga support, cut loss 0,5×ATR di bawahnya, target 1×ATR di atasnya, maks 5 hari bursa, biaya dihitung. Level support hanya dibentuk dari data sebelum hari uji.
      </p>
    </div>
  );
}

function Box({ label, value, good }: { label: string; value: string; good?: boolean }) {
  return (
    <div className="bg-[#232323] rounded-xl p-2">
      <div className="text-[10px] text-zinc-500">{label}</div>
      <div className={`text-base font-black ${good === undefined ? '' : good ? 'text-[#00C853]' : 'text-[#FF3B30]'}`}>{value}</div>
    </div>
  );
}
