import { describe, expect, it } from 'vitest';
import { buildRealSamples, gradePath, isotonic, partialAt15, PathSample, trainBsjpReal } from '@/lib/bsjpReal';
import { calibrate, DEFAULT_BSJP, FEATURES, screenBsjp } from '@/lib/bsjp';
import { DEFAULT_FEES, tickSize } from '@/lib/idx';
import type { Candle } from '@/lib/types';
import { businessDays, rng } from './helpers';

const STARTS = [9 * 60, 10 * 60, 11 * 60, 13 * 60 + 30, 14 * 60, 15 * 60];
const ts = (date: string, min: number) => Date.parse(`${date}T00:00:00Z`) - 7 * 3600_000 + min * 60_000;

type Scenario = 'EXT' | 'GOOD' | 'RAND';

/**
 * Bangun data harian + per jam yang konsisten.
 * EXT  : naik ±8% sampai 15.00, lalu jatuh setelah 15.00, besok dibuka turun  (jebakan "sudah naik tinggi")
 * GOOD : naik ±2% & tutup kuat sampai 15.00, stabil, besok dibuka naik
 * RAND : acak
 */
function makeStock(seed: number, dates: string[]) {
  const r = rng(seed);
  const daily: Candle[] = [];
  const hourly: Candle[] = [];
  let prev = 1000 + seed * 13;
  let pendingGap = 0;
  let pendingHigh = 0.005;
  for (const date of dates) {
    const sc: Scenario = r() < 0.15 ? 'EXT' : r() < 0.35 ? 'GOOD' : 'RAND';
    const open = prev * (1 + pendingGap);
    const firstHourHigh = open * (1 + pendingHigh);
    const at15 = sc === 'EXT' ? prev * (1.07 + r() * 0.03) : sc === 'GOOD' ? prev * (1.015 + r() * 0.01) : prev * (1 + (r() - 0.5) * 0.03);
    const after = sc === 'EXT' ? at15 * (0.95 - r() * 0.01) : sc === 'GOOD' ? at15 * (1 + r() * 0.002) : at15 * (1 + (r() - 0.5) * 0.01);
    const pts = [open, firstHourHigh * 0.999, (open + at15) / 2, at15 * 0.995, at15 * (sc === 'RAND' ? 1 + (r() - 0.5) * 0.004 : 0.999), at15];
    let o = open;
    STARTS.forEach((m, i) => {
      const c = i === STARTS.length - 1 ? after : pts[i + 1] ?? at15;
      const close = i < 5 ? (i === 4 ? at15 : c) : after;
      const hi = Math.max(o, close) * (i === 0 ? 1 : 1.001);
      const high = i === 0 ? Math.max(hi, firstHourHigh) : hi;
      const low = Math.min(o, close) * 0.999;
      hourly.push({ t: ts(date, m), date, open: o, high, low, close, volume: i === 5 ? 3e6 : 3.4e6 });
      o = close;
    });
    const bars = hourly.slice(-6);
    daily.push({
      t: ts(date, 9 * 60),
      date,
      open: bars[0].open,
      high: Math.max(...bars.map((b) => b.high)),
      low: Math.min(...bars.map((b) => b.low)),
      close: bars[5].close,
      volume: bars.reduce((a, b) => a + b.volume, 0),
    });
    pendingGap = sc === 'EXT' ? -0.02 - r() * 0.01 : sc === 'GOOD' ? 0.012 + r() * 0.006 : (r() - 0.5) * 0.012;
    pendingHigh = sc === 'GOOD' ? 0.025 : 0.004 + r() * 0.006;
    prev = bars[5].close;
  }
  return { daily, hourly };
}

const dates = businessDays('2026-12-10', 420);
const cfg = { ...DEFAULT_BSJP, minValue: 1e9 };

function ihsg() {
  const daily: Candle[] = dates.map((date, i) => ({ t: ts(date, 540), date, open: 7000 + i, high: 7010 + i, low: 6990 + i, close: 7005 + i, volume: 1e9 }));
  const hourly: Candle[] = dates.flatMap((date, i) => STARTS.map((m) => ({ t: ts(date, m), date, open: 7000 + i, high: 7010 + i, low: 6990 + i, close: 7003 + i, volume: 1e8 })));
  return { daily, hourly };
}

describe('BSJP realistis: simulasi jalur harga', () => {
  const base: PathSample = { ticker: 'X', date: '2026-12-01', x: [], retOpen: 0, yOpen: 0, hitTp: false, atrPct: 0.04, tickPct: 0.001, chg: 0.02, afterLow: 0, nOpen: 0, nHigh: 0, nLow: 0, nClose: 0 };
  const k = { kSl: 0.5, kTp: 0.5 }; // SL = 2%, TP = 2%
  it('kena cut loss sebelum closing → rugi, walaupun besok gap up', () => {
    const g = gradePath({ ...base, afterLow: -0.025, nOpen: 0.05, nHigh: 0.06 }, k, DEFAULT_FEES);
    expect(g.slBeforeClose).toBe(true);
    expect(g.ret).toBeLessThan(-0.02);
  });
  it('dibuka di atas target → jual di open', () => {
    const g = gradePath({ ...base, nOpen: 0.03, nHigh: 0.04, nLow: 0.01, nClose: 0.0 }, k, DEFAULT_FEES);
    expect(g.hitTp).toBe(true);
    expect(g.ret).toBeGreaterThan(0.025);
  });
  it('SL & TP tersentuh di jam pertama → dianggap SL (konservatif)', () => {
    const g = gradePath({ ...base, nOpen: 0, nHigh: 0.03, nLow: -0.03 }, k, DEFAULT_FEES);
    expect(g.ret).toBeLessThan(-0.02);
  });
  it('tidak kena apa pun → jual ±10.00', () => {
    const g = gradePath({ ...base, nOpen: 0.004, nHigh: 0.01, nLow: -0.005, nClose: 0.008 }, k, DEFAULT_FEES);
    expect(g.ret).toBeCloseTo((1.008 * (1 - 0.0025)) / 1.0015 - 1, 6);
  });
});

describe('BSJP realistis: data per jam', () => {
  it('candle 15.00 hanya memakai bar sebelum 15.00', () => {
    const { hourly } = makeStock(1, dates.slice(0, 3));
    const day = hourly.filter((b) => b.date === dates[1]);
    const p = partialAt15(day)!;
    expect(p.after.length).toBe(1);
    expect(p.candle.close).toBe(day[4].close);
    expect(p.candle.high).toBe(Math.max(...day.slice(0, 5).map((b) => b.high)));
  });

  it('fitur tidak berubah bila harga setelah 15.00 / besok diubah (tanpa mengintip)', () => {
    const a = makeStock(2, dates);
    const ih = ihsg();
    const s1 = buildRealSamples([{ ticker: 'BBRI', ...a }], ih.daily, ih.hourly, cfg);
    const target = s1[150];
    const tamperedHourly = a.hourly.map((b) => (b.date > target.date || (b.date === target.date && b.t! >= ts(b.date, 15 * 60)) ? { ...b, open: b.open * 2, high: b.high * 2, low: b.low * 2, close: b.close * 2 } : b));
    const tamperedDaily = a.daily.map((c) => (c.date > target.date ? { ...c, open: c.open * 2, high: c.high * 2, low: c.low * 2, close: c.close * 2 } : c));
    const s2 = buildRealSamples([{ ticker: 'BBRI', daily: tamperedDaily, hourly: tamperedHourly }], ih.daily, ih.hourly, cfg);
    const t2 = s2.find((s) => s.date === target.date)!;
    expect(t2.x).toEqual(target.x);
    expect(t2.afterLow).not.toBe(target.afterLow); // jalur harga (label) memang berubah
  });

  it('isotonik: kalibrasi selalu naik', () => {
    const r = rng(5);
    const p = Array.from({ length: 2000 }, () => r());
    const y = p.map((v) => (r() < v * 0.6 ? 1 : 0));
    const cal = isotonic(p, y);
    for (let i = 1; i < cal.y.length; i++) expect(cal.y[i]).toBeGreaterThanOrEqual(cal.y[i - 1]);
    expect(calibrate(cal, 0.9)).toBeLessThan(0.75); // peluang mentah 90% ≈ nyata ~54%
  });
});

describe('BSJP realistis: model belajar menghindari saham yang sudah naik tinggi', () => {
  it('peluang GOOD > EXT, peluang kena SL sebelum closing tinggi untuk EXT', async () => {
    const list = Array.from({ length: 10 }, (_, i) => ({ ticker: `S${i}`, ...makeStock(100 + i, dates) }));
    const ih = ihsg();
    const samples = buildRealSamples(list, ih.daily, ih.hourly, cfg);
    expect(samples.length).toBeGreaterThan(2000);
    const m = await trainBsjpReal(samples, cfg);
    expect(m.mode).toBe('realistic');
    expect(m.plan).toBeDefined();
    expect(m.threshold).not.toBeNull();
    expect(m.test.picks.avgRet).toBeGreaterThan(0);
    expect(m.slTestAuc!).toBeGreaterThan(0.8);

    // ambil contoh EXT & GOOD dari data uji
    const chgJ = FEATURES.indexOf('chg');
    const ext = samples.filter((s) => s.x[chgJ] > 0.06);
    const good = samples.filter((s) => s.x[chgJ] > 0.012 && s.x[chgJ] < 0.03);
    const { predictCore } = await import('@/lib/bsjp');
    const avg = (a: PathSample[], f: (x: number[]) => number) => a.reduce((t, s) => t + f(s.x), 0) / a.length;
    expect(avg(good, (x) => predictCore(m.open, x))).toBeGreaterThan(avg(ext, (x) => predictCore(m.open, x)) + 0.2);
    expect(avg(ext, (x) => predictCore(m.slModel!, x))).toBeGreaterThan(0.6);

    // screening live: rencana memakai SL/TP berbasis ATR & fraksi yang benar
    const d = list[0].daily;
    const res = screenBsjp({ ticker: 'S0', daily: d }, ih.daily, undefined, m, { modal: 1e7, riskPct: 1, fees: DEFAULT_FEES }, new Date(`${dates[dates.length - 1]}T10:00:00Z`))!;
    expect(res.probSl).not.toBeNull();
    for (const v of [res.plan!.entry, res.plan!.sl, res.plan!.tp]) expect(v % tickSize(v)).toBe(0);
  }, 120_000);
});
