import { describe, expect, it } from 'vitest';
import { supportStats } from '@/lib/supportStats';
import type { Candle } from '@/lib/types';
import { businessDays } from './helpers';

const dates = businessDays('2026-12-10', 300);

/** Harga berosilasi 1000–1200: turun ke 1000 lalu mantul, berulang (support kuat di 1000). */
function oscillating(breakAtEnd = false): Candle[] {
  return dates.map((date, i) => {
    const phase = i % 30;
    let mid = phase < 15 ? 1200 - (phase / 15) * 195 : 1005 + ((phase - 15) / 15) * 195;
    if (breakAtEnd && i > 270) {
      // mendekati support dari atas lalu menembusnya
      const o = 1015 - (i - 271) * 12;
      return { date, open: o, high: o + 3, low: o - 35, close: o - 30, volume: 1e7 };
    }
    return { date, open: mid, high: mid * 1.01, low: phase === 15 ? 1000 : mid * 0.99, close: mid * 1.002, volume: 1e7 };
  });
}

describe('statistik pantulan support', () => {
  it('support yang konsisten → tingkat mantul tinggi & rata-rata positif', () => {
    const s = supportStats(oscillating())!;
    expect(s.n).toBeGreaterThan(4);
    expect(s.bounceRate).toBeGreaterThan(0.7);
    expect(s.avgRet).toBeGreaterThan(0);
    expect(s.current.level).not.toBeNull();
    expect(Math.abs(s.current.level!.level - 1000)).toBeLessThan(25);
  });

  it('support yang jebol tercatat sebagai JEBOL dengan rugi', () => {
    const s = supportStats(oscillating(true))!;
    const broken = s.events.filter((e) => e.result === 'JEBOL');
    expect(broken.length).toBeGreaterThan(0);
    expect(broken.every((e) => e.ret < 0)).toBe(true);
  });

  it('tidak mengintip: event pada tanggal X tidak berubah bila data setelah X diubah', () => {
    const c = oscillating();
    const s1 = supportStats(c)!;
    const ev = s1.events[2];
    const idx = c.findIndex((k) => k.date === ev.date);
    const tampered = c.map((k, i) => (i > idx + 10 ? { ...k, low: k.low * 0.5, close: k.close * 0.5 } : k));
    const s2 = supportStats(tampered)!;
    const ev2 = s2.events.find((e) => e.date === ev.date)!;
    expect(ev2.level).toBeCloseTo(ev.level, 6);
    expect(ev2.result).toBe(ev.result);
  });
});
