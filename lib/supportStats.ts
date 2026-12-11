/**
 * Statistik pantulan support per saham — menguji klaim "saham ini selalu mantul di support"
 * dengan data, tanpa mengintip masa depan.
 *
 * Untuk setiap hari t:
 *   1. Level support dibentuk HANYA dari pivot low sebelum t (klaster, minimal 2 sentuhan).
 *   2. "Uji support" = hari t turun menyentuh level dari atas.
 *   3. Simulasi: beli di harga support (antre beli), cut loss 0,5×ATR di bawah support,
 *      target 1×ATR di atas support, maksimal 5 hari bursa. SL & TP di hari yang sama → dianggap SL.
 */
import { atr, pivotLows } from './indicators';
import { tickSize } from './idx';
import type { Candle } from './types';

export interface SupportEvent {
  date: string;
  level: number;
  touchesBefore: number;
  result: 'MANTUL' | 'JEBOL' | 'NETRAL';
  ret: number; // bersih setelah biaya
  days: number;
}

export interface SupportLevel {
  level: number;
  touches: number;
  lastTouch: string;
}

export interface SupportStats {
  events: SupportEvent[];
  n: number;
  bounceRate: number;
  breakRate: number;
  avgRet: number;
  byTouches: { label: string; n: number; bounceRate: number; avgRet: number }[];
  current: {
    level: SupportLevel | null;
    distPct: number | null; // harga sekarang di atas support (%)
    history: SupportEvent[]; // uji-uji sebelumnya di level ini
    entry: number | null;
    sl: number | null;
    tp: number | null;
  };
}

const HOLD = 5;

function levelsAt(c: Candle[], end: number, atrVal: number, price: number): SupportLevel[] {
  const start = Math.max(0, end - 120);
  const win = c.slice(start, end + 1);
  const piv = pivotLows(win, 2).map((i) => ({ low: win[i].low, date: win[i].date }));
  const tol = Math.max(0.35 * atrVal, price * 0.01);
  const sorted = [...piv].sort((a, b) => a.low - b.low);
  const groups: { level: number; touches: number; lastTouch: string }[] = [];
  for (const p of sorted) {
    const g = groups[groups.length - 1];
    if (g && Math.abs(p.low - g.level) <= tol) {
      g.level = (g.level * g.touches + p.low) / (g.touches + 1);
      g.touches++;
      if (p.date > g.lastTouch) g.lastTouch = p.date;
    } else groups.push({ level: p.low, touches: 1, lastTouch: p.date });
  }
  return groups.filter((g) => g.touches >= 2);
}

export function supportStats(c: Candle[], fees = { buyPct: 0.15, sellPct: 0.25 }): SupportStats | null {
  if (c.length < 80) return null;
  const a = atr(c, 14);
  const events: SupportEvent[] = [];
  let cooldownUntil = -1;

  for (let t = 60; t < c.length; t++) {
    if (t <= cooldownUntil) continue;
    const atrVal = a[t - 1];
    if (!Number.isFinite(atrVal)) continue;
    const prev = c[t - 1];
    // level dari pivot yang sudah terkonfirmasi sebelum t (pivot butuh 2 candle di kanan)
    const lv = levelsAt(c, t - 3, atrVal, prev.close)
      .filter((g) => g.level < prev.close * 0.99 && c[t].low <= g.level * 1.005 && c[t].open > g.level * 0.995)
      .sort((x, y) => y.level - x.level)[0];
    if (!lv) continue;

    const entry = Math.min(lv.level, c[t].open);
    const sl = lv.level - 0.5 * atrVal;
    const tp = lv.level + 1.0 * atrVal;
    let exit = NaN;
    let result: SupportEvent['result'] = 'NETRAL';
    let days = 0;
    for (let k = t; k < Math.min(c.length, t + 1 + HOLD); k++) {
      days = k - t;
      const d = c[k];
      if (d.low <= sl) {
        exit = Math.min(sl, d.open) - tickSize(sl);
        result = 'JEBOL';
        break;
      }
      if (k > t && d.high >= tp) {
        exit = Math.max(tp, d.open);
        result = 'MANTUL';
        break;
      }
      if (k === t && d.close >= tp) {
        exit = tp;
        result = 'MANTUL';
        break;
      }
    }
    if (!Number.isFinite(exit)) {
      const last = c[Math.min(c.length - 1, t + HOLD)];
      if (t + HOLD >= c.length) continue; // belum selesai — jangan dihitung
      exit = last.close;
    }
    const ret = (exit * (1 - fees.sellPct / 100)) / (entry * (1 + fees.buyPct / 100)) - 1;
    events.push({ date: c[t].date, level: lv.level, touchesBefore: lv.touches, result, ret, days });
    cooldownUntil = t + 3;
  }

  const stat = (ev: SupportEvent[]) => ({
    n: ev.length,
    bounceRate: ev.length ? ev.filter((e) => e.result === 'MANTUL').length / ev.length : 0,
    avgRet: ev.length ? ev.reduce((s, e) => s + e.ret, 0) / ev.length : 0,
  });
  const all = stat(events);

  // kondisi sekarang: support terdekat di bawah harga
  const last = c[c.length - 1];
  const atrNow = a[c.length - 1];
  const levels = levelsAt(c, c.length - 3, atrNow, last.close).filter((g) => g.level < last.close * 1.005);
  const cur = levels.sort((x, y) => y.level - x.level)[0] || null;
  const tol = Math.max(0.35 * atrNow, last.close * 0.01);
  const history = cur ? events.filter((e) => Math.abs(e.level - cur.level) <= tol * 1.5) : [];

  return {
    events,
    n: all.n,
    bounceRate: all.bounceRate,
    breakRate: events.length ? events.filter((e) => e.result === 'JEBOL').length / events.length : 0,
    avgRet: all.avgRet,
    byTouches: [
      { label: '2 sentuhan', ...stat(events.filter((e) => e.touchesBefore === 2)) },
      { label: '3 sentuhan', ...stat(events.filter((e) => e.touchesBefore === 3)) },
      { label: '4+ sentuhan', ...stat(events.filter((e) => e.touchesBefore >= 4)) },
    ],
    current: {
      level: cur,
      distPct: cur ? (last.close / cur.level - 1) * 100 : null,
      history,
      entry: cur ? cur.level : null,
      sl: cur && Number.isFinite(atrNow) ? cur.level - 0.5 * atrNow : null,
      tp: cur && Number.isFinite(atrNow) ? cur.level + atrNow : null,
    },
  };
}
