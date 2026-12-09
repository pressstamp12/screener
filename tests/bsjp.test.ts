import { describe, expect, it } from 'vitest';
import { auc, buildSamples, DEFAULT_BSJP, featuresAt, ihsgMap, screenBsjp, trainBsjp, FEATURES } from '@/lib/bsjp';
import { ema, rsi, atr } from '@/lib/indicators';
import { tickSize } from '@/lib/idx';
import type { Candle } from '@/lib/types';
import { businessDays, rng, wib } from './helpers';

const dates = businessDays('2026-11-27', 480);

/**
 * Data sintetis. Jika `planted` = true: saham yang tutup di dekat high (closeLoc > 0.75)
 * besoknya dibuka +1,5%, selain itu dibuka -0,8% (plus noise). Jika false: pembukaan acak.
 */
function makeStock(seed: number, planted: boolean): Candle[] {
  const r = rng(seed);
  const out: Candle[] = [];
  let prevClose = 1000 + seed * 37;
  let prevLoc = 0.5;
  for (const date of dates) {
    const gap = planted ? (prevLoc > 0.75 ? 0.015 : -0.008) + (r() - 0.5) * 0.01 : (r() - 0.5) * 0.02;
    const open = prevClose * (1 + gap);
    const hi = open * (1 + r() * 0.03);
    const lo = open * (1 - r() * 0.03);
    const loc = r();
    const close = lo + (hi - lo) * loc;
    out.push({ date, t: Date.parse(`${date}T02:00:00Z`), open, high: hi, low: lo, close, volume: 20_000_000 * (0.7 + r() * 0.6) });
    prevClose = close;
    prevLoc = loc;
  }
  return out;
}

const ihsg = businessDays('2026-11-27', 480).map((date, i) => ({ date, open: 7000 + i, high: 7010 + i, low: 6990 + i, close: 7005 + i, volume: 1e9 }));

describe('BSJP', () => {
  it('AUC dihitung benar', () => {
    expect(auc([0.1, 0.4, 0.35, 0.8], [0, 0, 1, 1])).toBeCloseTo(0.75, 6);
    expect(auc([0.1, 0.2, 0.9, 0.95], [0, 0, 1, 1])).toBe(1);
  });

  it('fitur tidak mengintip masa depan', () => {
    const c = makeStock(1, true);
    const ih = ihsgMap(ihsg);
    const arr = (x: Candle[]) => ({ ema20: ema(x.map((k) => k.close), 20), rsi14: rsi(x.map((k) => k.close), 14), atr14: atr(x, 14) });
    const t = 300;
    const a = featuresAt(c, arr(c), t, ih)!;
    const changed = c.map((k, i) => (i > t ? { ...k, open: k.open * 3, close: k.close * 3, high: k.high * 3, low: k.low * 3 } : k));
    const b = featuresAt(changed, arr(changed), t, ih)!;
    expect(a.length).toBe(FEATURES.length);
    expect(b).toEqual(a);
  });

  it('menemukan pola yang memang ada & menyatakan terbukti di data uji', () => {
    const ih = ihsgMap(ihsg);
    const samples = [1, 2, 3, 4, 5, 6].flatMap((s) => buildSamples(`P${s}`, makeStock(s, true), ih, DEFAULT_BSJP));
    const m = trainBsjp(samples, DEFAULT_BSJP);
    expect(m.test.auc).toBeGreaterThan(0.75);
    expect(m.test.top3.winRate).toBeGreaterThan(m.test.baseWinRate + 0.15);
    expect(m.threshold).not.toBeNull();
    // fitur closeLoc harus jadi pendorong positif terbesar
    const j = FEATURES.indexOf('closeLoc');
    expect(m.w[j]).toBe(Math.max(...m.w));
  });

  it('jujur pada data acak: tidak mengklaim keunggulan', () => {
    const ih = ihsgMap(ihsg);
    const samples = [11, 12, 13, 14, 15, 16].flatMap((s) => buildSamples(`R${s}`, makeStock(s, false), ih, DEFAULT_BSJP));
    const m = trainBsjp(samples, DEFAULT_BSJP);
    expect(m.test.auc).toBeGreaterThan(0.42);
    expect(m.test.auc).toBeLessThan(0.58);
    expect(m.threshold).toBeNull();
  });

  it('hasil screening: peluang, alasan, rencana dengan fraksi harga benar', () => {
    const ih = ihsgMap(ihsg);
    const stocks = [1, 2, 3, 4, 5, 6].map((s) => makeStock(s, true));
    const m = trainBsjp(
      stocks.flatMap((c, i) => buildSamples(`P${i}`, c, ih, DEFAULT_BSJP)),
      DEFAULT_BSJP
    );
    const daily = stocks[0];
    const res = screenBsjp({ ticker: 'P0', daily }, ihsg, undefined, m, { modal: 10_000_000, riskPct: 1, fees: DEFAULT_BSJP.fees }, wib('2026-11-27', 17))!;
    expect(res.probOpen).toBeGreaterThan(0);
    expect(res.probOpen).toBeLessThan(1);
    const p = res.plan!;
    expect(p.sl).toBeLessThan(p.entry);
    expect(p.tp).toBeGreaterThan(p.entry);
    for (const v of [p.entry, p.sl, p.tp]) expect(v % tickSize(v)).toBe(0);
    expect(res.reasonsUp.length + res.reasonsDown.length).toBeGreaterThan(0);
  });
});

describe('alasan BSJP sesuai nilai', () => {
  it('saham yang turun 5 hari tidak disebut "sudah naik banyak"', () => {
    const ih = ihsgMap(ihsg);
    const stocks = [1, 2, 3, 4, 5, 6].map((s) => makeStock(s, true));
    const m = trainBsjp(stocks.flatMap((c, i) => buildSamples(`P${i}`, c, ih, DEFAULT_BSJP)), DEFAULT_BSJP);
    // paksa 5 hari terakhir turun tajam
    const d = stocks[0].map((c) => ({ ...c }));
    for (let i = d.length - 5; i < d.length; i++) {
      const f = 0.93;
      d[i] = { ...d[i], open: d[i - 1].close * f, close: d[i - 1].close * f * 0.99, high: d[i - 1].close * f, low: d[i - 1].close * f * 0.98 };
    }
    // set bobot ret5 positif supaya kontribusinya negatif saat nilai rendah
    const j = FEATURES.indexOf('ret5');
    const w = [...m.w];
    w[j] = 2;
    const res = screenBsjp({ ticker: 'X', daily: d }, ihsg, undefined, { ...m, w }, { modal: 1e7, riskPct: 1, fees: DEFAULT_BSJP.fees }, wib('2026-11-27', 17))!;
    const all = [...res.reasonsUp, ...res.reasonsDown];
    expect(all.some((t) => t.includes('Sudah naik banyak'))).toBe(false);
    expect(res.reasonsDown).toContain('Turun dalam 5 hari terakhir');
  });
});

describe('BSJP: libur & versi model', () => {
  it('fitur longGap = 1 bila jual tertahan libur/akhir pekan', () => {
    const ih = ihsgMap(ihsg);
    const c = makeStock(3, true);
    const arr = { ema20: ema(c.map((k) => k.close), 20), rsi14: rsi(c.map((k) => k.close), 14), atr14: atr(c, 14) };
    const j = FEATURES.indexOf('longGap');
    const t = 300;
    const d = c[t].date;
    const plus = (n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    expect(featuresAt(c, arr, t, ih, plus(1))![j]).toBe(0);
    expect(featuresAt(c, arr, t, ih, plus(4))![j]).toBe(1);
  });

  it('model versi lama ditolak (minta latih ulang)', async () => {
    const { isModelCompatible } = await import('@/lib/bsjp');
    const ih = ihsgMap(ihsg);
    const m = trainBsjp([1, 2, 3, 4, 5, 6].flatMap((s) => buildSamples(`P${s}`, makeStock(s, true), ih, DEFAULT_BSJP)), DEFAULT_BSJP);
    expect(isModelCompatible(m)).toBe(true);
    const old = { ...m, version: 1, features: m.features.map((f) => (f === 'longGap' ? 'friday' : f)) };
    expect(isModelCompatible(old)).toBe(false);
    expect(screenBsjp({ ticker: 'P1', daily: makeStock(1, true) }, ihsg, undefined, old, { modal: 1e7, riskPct: 1, fees: DEFAULT_BSJP.fees }, wib('2026-11-27', 17))).toBeNull();
  });
});
