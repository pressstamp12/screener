/**
 * BSJP — Beli Sore Jual Pagi.
 *
 * Pertanyaan yang dijawab: "Kalau saya beli di harga penutupan hari ini,
 * seberapa besar peluang saya untung kalau menjual besok pagi?"
 *
 * Caranya: model logistic regression belajar dari ±2 tahun data harian
 * seluruh universe. Setiap hari-saham menjadi satu contoh:
 *   fitur  = kondisi saat penutupan (candle, volume, tren, kebiasaan saham, IHSG, hari)
 *   jawaban = apakah harga OPEN besok > harga close hari ini + biaya
 * Model diuji secara jujur (walk-forward): belajar dari 70% periode awal,
 * lalu dinilai pada 30% periode terakhir yang tidak pernah dilihatnya.
 */
import { atr, clamp, ema, rsi } from './indicators';
import { arLimits, calendarGap, DEFAULT_FEES, FeeConfig, formatHari, isTradingDay, LOT_SIZE, nextTradingDay, roundToTick, sessionInfo, tickSize, toWib } from './idx';
import { expectedVolumeFraction, prepareSeries } from './scoring';
import { GbdtModel, predictGbdt, trainGbdt } from './gbdt';
import { getTickerMeta } from '@/data/syariah-list';
import type { Candle } from './types';

// ------------------------------------------------------------------ Fitur

export const FEATURES = [
  'chg', // perubahan hari ini
  'closeLoc', // posisi close di range harian (1 = tutup di high)
  'upperWick', // panjang ekor atas (tekanan jual sore)
  'body', // badan candle relatif
  'rvolLog', // log volume relatif 20 hari
  'distEma20',
  'slopeEma20',
  'rsi',
  'ret5',
  'ret20',
  'distHigh20', // jarak ke high 20 hari (0 = breakout)
  'atrPct',
  'upStreak', // berapa hari naik beruntun
  'gapUpRate60', // kebiasaan saham: % hari dibuka lebih tinggi (60 hari)
  'avgGap60', // rata-rata return semalam 60 hari
  'gapAfterStrong', // rata-rata return semalam setelah hari "tutup kuat" (120 hari)
  'ihsgChg',
  'ihsgCloseLoc',
  'ihsgDistEma20',
  'longGap', // akhir pekan / libur di antara beli & jual (≥3 hari kalender)
  'nearAra', // tutup di/dekat ARA
  'logPrice',
  'logValue', // likuiditas
  'typPos', // close vs harga rata-rata hari itu (dalam ATR) — proksi VWAP
  'gapToday', // gap pembukaan hari ini
  'relChg', // perubahan hari ini dikurangi median pasar (kekuatan relatif)
  'breadth', // porsi saham universe yang naik hari ini
  'sectorRel', // rata-rata perubahan sektornya dikurangi median pasar
  'relRet5', // return 5 hari dikurangi median pasar
] as const;

export type FeatureName = (typeof FEATURES)[number];

/** Deskripsi NILAI fitur: [jika di atas rata-rata, jika di bawah rata-rata]. */
export const FEATURE_LABEL: Record<FeatureName, [string, string]> = {
  chg: ['Naik cukup besar hari ini', 'Melemah hari ini'],
  closeLoc: ['Ditutup dekat harga tertinggi (pembeli kuat sampai sore)', 'Ditutup jauh dari harga tertinggi'],
  upperWick: ['Ekor atas panjang (ada tekanan jual sore)', 'Ekor atas pendek'],
  body: ['Candle hijau tegas', 'Candle merah/lemah'],
  rvolLog: ['Volume hari ini ramai', 'Volume hari ini sepi'],
  distEma20: ['Harga cukup jauh di atas EMA20', 'Harga di bawah/dekat EMA20'],
  slopeEma20: ['Tren 20 hari naik', 'Tren 20 hari turun'],
  rsi: ['RSI tinggi', 'RSI rendah'],
  ret5: ['Sudah naik banyak dalam 5 hari', 'Turun dalam 5 hari terakhir'],
  ret20: ['Naik dalam 20 hari terakhir', 'Turun dalam 20 hari terakhir'],
  distHigh20: ['Dekat/menembus high 20 hari', 'Masih jauh di bawah high 20 hari'],
  atrPct: ['Volatilitas tinggi', 'Volatilitas rendah'],
  upStreak: ['Naik beberapa hari beruntun', 'Belum naik beruntun'],
  gapUpRate60: ['Saham ini sering dibuka naik', 'Saham ini jarang dibuka naik'],
  avgGap60: ['Rata-rata pembukaan saham ini positif', 'Rata-rata pembukaan saham ini negatif'],
  gapAfterStrong: ['Historis: setelah tutup kuat, besoknya sering dibuka naik', 'Historis: setelah tutup kuat, besoknya sering dibuka turun'],
  ihsgChg: ['IHSG naik hari ini', 'IHSG turun hari ini'],
  ihsgCloseLoc: ['IHSG ditutup kuat', 'IHSG ditutup lemah'],
  ihsgDistEma20: ['IHSG di atas EMA20', 'IHSG di bawah EMA20'],
  longGap: ['Tertahan akhir pekan/libur sebelum bisa dijual', ''],
  nearAra: ['Tutup di/dekat ARA', ''],
  logPrice: ['Harga saham relatif tinggi', 'Harga saham relatif rendah'],
  logValue: ['Sangat likuid', 'Kurang likuid'],
  typPos: ['Ditutup di atas harga rata-rata hari ini', 'Ditutup di bawah harga rata-rata hari ini'],
  gapToday: ['Hari ini dibuka gap naik', 'Hari ini dibuka gap turun'],
  relChg: ['Lebih kuat dari pasar hari ini', 'Lebih lemah dari pasar hari ini'],
  breadth: ['Mayoritas saham naik hari ini', 'Mayoritas saham turun hari ini'],
  sectorRel: ['Sektornya sedang kuat', 'Sektornya sedang lemah'],
  relRet5: ['Lebih kuat dari pasar 5 hari terakhir', 'Lebih lemah dari pasar 5 hari terakhir'],
};

// ------------------------------------------------------------------ Konteks pasar

export interface DayContext {
  medChg: number;
  breadth: number;
  medRet5: number;
  sectors: Record<string, number>; // rata-rata perubahan per sektor
}
export type MarketContext = Map<string, DayContext>;

function median(a: number[]): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Ringkasan pasar per tanggal dari seluruh saham universe (untuk fitur relatif). */
export function buildContext(list: { ticker: string; daily: Candle[] }[]): MarketContext {
  const byDate = new Map<string, { chg: number[]; ret5: number[]; sec: Map<string, number[]> }>();
  for (const { ticker, daily } of list) {
    const sector = getTickerMeta(ticker).sector;
    for (let t = 5; t < daily.length; t++) {
      const d = daily[t];
      if (d.volume <= 0 || !(daily[t - 1].close > 0)) continue;
      const chg = d.close / daily[t - 1].close - 1;
      if (!Number.isFinite(chg) || Math.abs(chg) > 0.5) continue;
      const e: { chg: number[]; ret5: number[]; sec: Map<string, number[]> } = byDate.get(d.date) || { chg: [], ret5: [], sec: new Map() };
      e.chg.push(chg);
      e.ret5.push(d.close / daily[t - 5].close - 1);
      const arr = e.sec.get(sector) || [];
      arr.push(chg);
      e.sec.set(sector, arr);
      byDate.set(d.date, e);
    }
  }
  const out: MarketContext = new Map();
  byDate.forEach((e, date) => {
    if (e.chg.length < 5) return;
    const sectors: Record<string, number> = {};
    e.sec.forEach((arr, k) => (sectors[k] = arr.reduce((a, b) => a + b, 0) / arr.length));
    out.set(date, { medChg: median(e.chg), breadth: e.chg.filter((v) => v > 0).length / e.chg.length, medRet5: median(e.ret5), sectors });
  });
  return out;
}

export interface Arrays {
  ema20: number[];
  rsi14: number[];
  atr14: number[];
}

export function arraysFor(c: Candle[]): Arrays {
  const closes = c.map((x) => x.close);
  return { ema20: ema(closes, 20), rsi14: rsi(closes, 14), atr14: atr(c, 14) };
}

function dayOfWeek(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** Fitur pada indeks t (hanya memakai data ≤ t). */
export function featuresAt(
  c: Candle[],
  a: Arrays,
  t: number,
  ihsg: Map<string, { chg: number; closeLoc: number; distEma20: number }>,
  nextDate?: string,
  ctx?: MarketContext,
  sector?: string
): number[] | null {
  if (t < 60 || t >= c.length) return null;
  const d = c[t];
  const p = c[t - 1];
  const range = d.high - d.low;
  const e20 = a.ema20[t];
  const e20p = a.ema20[t - 5];
  if (!(p.close > 0) || !Number.isFinite(e20) || !Number.isFinite(e20p) || !Number.isFinite(a.atr14[t])) return null;

  let volSum = 0;
  let valSum = 0;
  let hi20 = -Infinity;
  for (let k = t - 20; k < t; k++) {
    volSum += c[k].volume;
    valSum += c[k].volume * c[k].close;
    hi20 = Math.max(hi20, c[k].high);
  }
  const avgVol = volSum / 20;
  const avgVal = valSum / 20;

  let streak = 0;
  for (let k = t; k > t - 6 && k > 0; k--) {
    if (c[k].close > c[k - 1].close) streak++;
    else break;
  }

  // Kebiasaan saham: return semalam (open hari k vs close hari k-1)
  let up = 0;
  let gapSum = 0;
  let n = 0;
  for (let k = t - 59; k <= t; k++) {
    const g = c[k].open / c[k - 1].close - 1;
    if (g > 0) up++;
    gapSum += g;
    n++;
  }
  let strongSum = 0;
  let strongN = 0;
  for (let k = Math.max(1, t - 120); k < t; k++) {
    const r = c[k].high - c[k].low;
    if (r > 0 && (c[k].close - c[k].low) / r >= 0.7 && c[k].close > c[k - 1].close) {
      strongSum += c[k + 1].open / c[k].close - 1;
      strongN++;
    }
  }

  const ih = ihsg.get(d.date) || { chg: 0, closeLoc: 0.5, distEma20: 0 };
  const lim = arLimits(p.close, new Date(`${d.date}T09:00:00Z`));
  const chg = d.close / p.close - 1;
  const ret5 = d.close / c[t - 5].close - 1;
  const cx = ctx?.get(d.date);
  const medChg = cx ? cx.medChg : ih.chg;
  const typical = (d.high + d.low + d.close) / 3;

  return [
    chg,
    range > 0 ? (d.close - d.low) / range : 0.5,
    range > 0 ? (d.high - Math.max(d.open, d.close)) / range : 0,
    d.open > 0 ? (d.close - d.open) / d.open : 0,
    Math.log((d.volume + 1) / (avgVol + 1)),
    d.close / e20 - 1,
    e20 / e20p - 1,
    a.rsi14[t] / 100,
    ret5,
    d.close / c[t - 20].close - 1,
    d.close / hi20 - 1,
    a.atr14[t] / d.close,
    streak,
    up / n,
    gapSum / n,
    strongN >= 3 ? strongSum / strongN : 0,
    ih.chg,
    ih.closeLoc,
    ih.distEma20,
    (nextDate ? calendarGap(d.date, nextDate) >= 3 : dayOfWeek(d.date) === 5) ? 1 : 0,
    d.close >= lim.ara - tickSize(d.close) ? 1 : 0,
    Math.log(d.close),
    Math.log(avgVal + 1),
    (d.close - typical) / a.atr14[t],
    d.open / p.close - 1,
    chg - medChg,
    cx ? cx.breadth : 0.5,
    cx && sector && cx.sectors[sector] !== undefined ? cx.sectors[sector] - cx.medChg : 0,
    ret5 - (cx ? cx.medRet5 : 0),
  ];
}

export function ihsgMap(ihsg: Candle[]) {
  const m = new Map<string, { chg: number; closeLoc: number; distEma20: number }>();
  const e = ema(
    ihsg.map((c) => c.close),
    20
  );
  for (let i = 1; i < ihsg.length; i++) {
    const c = ihsg[i];
    const r = c.high - c.low;
    m.set(c.date, {
      chg: c.close / ihsg[i - 1].close - 1,
      closeLoc: r > 0 ? (c.close - c.low) / r : 0.5,
      distEma20: Number.isFinite(e[i]) ? c.close / e[i] - 1 : 0,
    });
  }
  return m;
}

// ------------------------------------------------------------------ Dataset

export interface Sample {
  ticker: string;
  date: string;
  x: number[];
  retOpen: number; // return bersih jika jual di open besok
  hitTp: boolean; // besok sempat menyentuh target
  yOpen: number; // 1 jika retOpen > 0
}

export interface BsjpConfig {
  fees: FeeConfig;
  tpPct: number; // target jual pagi, contoh 0.02
  minValue: number; // likuiditas minimum (Rp/hari)
}

// Likuiditas minimum Rp10 M/hari: saham sepi punya selisih bid/offer & fraksi besar yang menggerus BSJP
export const DEFAULT_BSJP: BsjpConfig = { fees: DEFAULT_FEES, tpPct: 0.02, minValue: 10_000_000_000 };

/** Jarak cut loss & target (persen) dari ATR harian; minimal 2 fraksi harga. */
export function planPcts(atrPct: number, tickPct: number, k: { kSl: number; kTp: number }, fees: FeeConfig) {
  const feeTot = (fees.buyPct + fees.sellPct) / 100;
  const slPct = Math.max(Math.min(Math.max(k.kSl * atrPct, 0.015), 0.08), 2 * tickPct);
  const tpPct = Math.max(Math.min(Math.max(k.kTp * atrPct, 0.01), 0.1), 2 * tickPct + feeTot);
  return { slPct, tpPct };
}

/** Peta peluang mentah → peluang nyata (interpolasi linear). */
export function calibrate(cal: { x: number[]; y: number[] } | undefined, p: number): number {
  if (!cal || !cal.x.length) return p;
  const { x, y } = cal;
  if (p <= x[0]) return y[0];
  if (p >= x[x.length - 1]) return y[y.length - 1];
  for (let i = 1; i < x.length; i++) {
    if (p <= x[i]) {
      const w = (p - x[i - 1]) / (x[i] - x[i - 1] || 1);
      return y[i - 1] + w * (y[i] - y[i - 1]);
    }
  }
  return p;
}

export function buildSamples(ticker: string, daily: Candle[], ih: ReturnType<typeof ihsgMap>, cfg: BsjpConfig, ctx?: MarketContext): Sample[] {
  const sector = getTickerMeta(ticker).sector;
  const a = arraysFor(daily);
  const out: Sample[] = [];
  const feeIn = cfg.fees.buyPct / 100;
  const feeOut = cfg.fees.sellPct / 100;
  for (let t = 60; t < daily.length - 1; t++) {
    const d = daily[t];
    const nx = daily[t + 1];
    if (d.volume <= 0 || nx.volume <= 0) continue; // suspensi / tidak aktif
    const gapDays = (Date.parse(nx.date) - Date.parse(d.date)) / 86_400_000;
    if (gapDays > 7) continue;
    const x = featuresAt(daily, a, t, ih, nx.date, ctx, sector);
    if (!x) continue;
    if (Math.exp(x[22]) - 1 < cfg.minValue) continue;
    const buy = d.close * (1 + feeIn);
    const retOpen = (nx.open * (1 - feeOut)) / buy - 1;
    const tp = roundToTick(d.close * (1 + cfg.tpPct), 'up');
    out.push({ ticker, date: d.date, x, retOpen, hitTp: nx.high >= tp, yOpen: retOpen > 0 ? 1 : 0 });
  }
  return out;
}

// ------------------------------------------------------------------ Model

export const MODEL_VERSION = 4;

export interface LogitCore {
  kind: 'logit';
  mean: number[];
  std: number[];
  w: number[];
  b: number;
}
export type Core = LogitCore | GbdtModel;

export interface BsjpModel {
  version: number;
  features: string[];
  kind: 'logit' | 'gbdt';
  open: Core; // peluang dibuka naik (untung jika jual di open)
  tp: Core; // peluang sempat menyentuh target
  mean: number[]; // rata-rata fitur (untuk penjelasan)
  trainedAt: string;
  samples: number;
  tickers: number;
  from: string;
  to: string;
  threshold: number | null; // dipilih di data VALIDASI
  test: BsjpEvaluation; // dinilai di data UJI yang terpisah
  validation: { logitAuc: number; gbdtAuc: number; logitTop: number; gbdtTop: number };
  cfg: BsjpConfig;
  useContext: boolean;
  /** 'realistic' = dilatih dengan data per jam: beli ±15.00, cut loss aktif sore, jual besok s/d 10.00 */
  mode?: 'daily' | 'realistic';
  plan?: { kSl: number; kTp: number }; // SL/TP = k × ATR harian (dipilih di validasi)
  calib?: { x: number[]; y: number[] }; // peta kalibrasi peluang (dari validasi)
  slModel?: Core; // peluang kena cut loss sebelum penutupan
  slTestAuc?: number;
  slRateTest?: number; // porsi sinyal BELI SORE yang kena SL sebelum close di data uji
}

function standardize(X: number[][]) {
  const k = X[0].length;
  const mean = new Array(k).fill(0);
  const std = new Array(k).fill(0);
  for (const x of X) for (let j = 0; j < k; j++) mean[j] += x[j];
  for (let j = 0; j < k; j++) mean[j] /= X.length;
  for (const x of X) for (let j = 0; j < k; j++) std[j] += (x[j] - mean[j]) ** 2;
  for (let j = 0; j < k; j++) std[j] = Math.sqrt(std[j] / X.length) || 1;
  return { mean, std };
}

function z(x: number[], mean: number[], std: number[]): number[] {
  return x.map((v, j) => clamp((v - mean[j]) / std[j], -5, 5));
}

const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));

/** Logistic regression full-batch gradient descent + L2. */
export function trainLogistic(Z: number[][], y: number[], opts: { iters?: number; lr?: number; l2?: number } = {}) {
  const { iters = 300, lr = 0.5, l2 = 0.002 } = opts;
  const k = Z[0].length;
  const n = Z.length;
  const w = new Array(k).fill(0);
  const pos = y.reduce((a, v) => a + v, 0) / n;
  let b = Math.log(Math.max(1e-6, pos) / Math.max(1e-6, 1 - pos));
  const grad = new Array(k);
  for (let it = 0; it < iters; it++) {
    grad.fill(0);
    let gb = 0;
    for (let i = 0; i < n; i++) {
      const zi = Z[i];
      let s = b;
      for (let j = 0; j < k; j++) s += w[j] * zi[j];
      const e = sigmoid(s) - y[i];
      gb += e;
      for (let j = 0; j < k; j++) grad[j] += e * zi[j];
    }
    for (let j = 0; j < k; j++) w[j] -= lr * (grad[j] / n + l2 * w[j]);
    b -= (lr * gb) / n;
  }
  return { w, b };
}

function fitLogit(X: number[][], y: number[]): LogitCore {
  const st = standardize(X);
  const m = trainLogistic(
    X.map((x) => z(x, st.mean, st.std)),
    y
  );
  return { kind: 'logit', mean: st.mean, std: st.std, w: m.w, b: m.b };
}

export function predictCore(core: Core, x: number[]): number {
  if (core.kind === 'gbdt') return predictGbdt(core, x);
  let s = core.b;
  const zx = z(x, core.mean, core.std);
  for (let j = 0; j < core.w.length; j++) s += core.w[j] * zx[j];
  return sigmoid(s);
}

export function fitCore(kind: 'logit' | 'gbdt', X: number[][], y: number[]): Core {
  return kind === 'gbdt' ? trainGbdt(X, y, { rounds: 120, depth: 3, lr: 0.08, minLeaf: Math.max(40, Math.floor(X.length / 400)) }) : fitLogit(X, y);
}

export function auc(scores: number[], labels: number[]): number {
  const idx = scores.map((s, i) => i).sort((a, b) => scores[a] - scores[b]);
  let rankSum = 0;
  let nPos = 0;
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && scores[idx[j + 1]] === scores[idx[i]]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++)
      if (labels[idx[k]]) {
        rankSum += r;
        nPos++;
      }
    i = j + 1;
  }
  const nNeg = labels.length - nPos;
  if (!nPos || !nNeg) return 0.5;
  return (rankSum - (nPos * (nPos + 1)) / 2) / (nPos * nNeg);
}

export interface BsjpEvaluation {
  testFrom: string;
  testTo: string;
  testDays: number;
  testSamples: number;
  auc: number;
  baseWinRate: number; // jika beli semua saham setiap hari
  baseAvgRet: number;
  top3: { n: number; winRate: number; avgRet: number; tpRate: number; tradeDays: number };
  picks: { n: number; winRate: number; avgRet: number; tpRate: number; tradeDays: number }; // peluang ≥ ambang
  buckets: { min: number; max: number; n: number; winRate: number; avgRet: number; tpRate: number }[];
  aucTp: number;
}

const BUCKET_EDGES = [0, 0.4, 0.5, 0.55, 0.6, 0.65, 0.7, 1.0001];

export function evaluate(test: Sample[], probs: number[], probsTp: number[], threshold: number | null): BsjpEvaluation {
  const dates = Array.from(new Set(test.map((s) => s.date))).sort();
  const byDate = new Map<string, number[]>();
  test.forEach((s, i) => {
    const arr = byDate.get(s.date) || [];
    arr.push(i);
    byDate.set(s.date, arr);
  });
  const stat = (ids: number[]) => ({
    n: ids.length,
    winRate: ids.length ? ids.filter((i) => test[i].retOpen > 0).length / ids.length : 0,
    avgRet: ids.length ? ids.reduce((a, i) => a + test[i].retOpen, 0) / ids.length : 0,
    tpRate: ids.length ? ids.filter((i) => test[i].hitTp).length / ids.length : 0,
  });
  // Strategi realistis: tiap hari beli maksimal 3 saham dengan peluang tertinggi di atas batas.
  const pickDaily = (minP: number) => {
    const ids: number[] = [];
    let tradeDays = 0;
    byDate.forEach((idxs) => {
      const picks = idxs.filter((i) => probs[i] >= minP).sort((a, b) => probs[b] - probs[a]).slice(0, 3);
      if (picks.length) tradeDays++;
      ids.push(...picks);
    });
    return { ...stat(ids), tradeDays };
  };
  const all = test.map((_, i) => i);
  const buckets = BUCKET_EDGES.slice(0, -1).map((min, k) => {
    const max = BUCKET_EDGES[k + 1];
    return { min, max: Math.min(1, max), ...stat(all.filter((i) => probs[i] >= min && probs[i] < max)) };
  });
  const base = stat(all);
  return {
    testFrom: dates[0],
    testTo: dates[dates.length - 1],
    testDays: dates.length,
    testSamples: test.length,
    auc: auc(probs, test.map((s) => s.yOpen)),
    aucTp: auc(probsTp, test.map((s) => (s.hitTp ? 1 : 0))),
    baseWinRate: base.winRate,
    baseAvgRet: base.avgRet,
    top3: pickDaily(0.5),
    picks: threshold === null ? { n: 0, winRate: 0, avgRet: 0, tpRate: 0, tradeDays: 0 } : pickDaily(threshold),
    buckets,
  };
}

/** Pilih ambang peluang terendah yang di data VALIDASI terbukti untung (n ≥ 40, win ≥ 55%, rata-rata > 0). */
export function pickThreshold(ev: BsjpEvaluation): number | null {
  for (const b of ev.buckets) {
    const rest = ev.buckets.filter((x) => x.min >= b.min);
    const n = rest.reduce((a, x) => a + x.n, 0);
    if (n < 40) continue;
    const win = rest.reduce((a, x) => a + x.winRate * x.n, 0) / n;
    const avg = rest.reduce((a, x) => a + x.avgRet * x.n, 0) / n;
    if (win >= 0.55 && avg > 0 && b.min >= 0.5) return b.min;
  }
  return null;
}

/** Model tersimpan cocok dengan versi fitur aplikasi saat ini? */
export function isModelCompatible(m: BsjpModel | null | undefined): m is BsjpModel {
  return Boolean(m && m.version === MODEL_VERSION && m.open && m.features?.length === FEATURES.length && m.features.every((f, i) => f === FEATURES[i]));
}

/** Ambil sampel deterministik (setiap k-ke) agar pelatihan tetap ringan di HP. */
export function thin<T>(arr: T[], max: number): T[] {
  if (arr.length <= max) return arr;
  const step = arr.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
  return out;
}

export const MAX_TRAIN = 80_000;

export interface TrainProgress {
  (msg: string): void | Promise<void>;
}

/**
 * Latih & uji secara jujur:
 *   60% periode awal = belajar, 20% berikutnya = validasi (pilih jenis model & ambang),
 *   20% terakhir = UJI (tidak dipakai untuk keputusan apa pun; angka yang ditampilkan).
 * Lalu model final dilatih ulang dengan semua data, memakai pilihan dari validasi.
 */
export async function trainBsjp(samples: Sample[], cfg: BsjpConfig, onProgress?: TrainProgress, useContext = true): Promise<BsjpModel> {
  if (samples.length < 500) throw new Error(`Data terlalu sedikit untuk belajar (${samples.length} contoh). Tambah jumlah saham.`);
  const say = async (m: string) => {
    await onProgress?.(m);
    await new Promise((r) => setTimeout(r, 0));
  };
  const dates = Array.from(new Set(samples.map((s) => s.date))).sort();
  const cutVal = dates[Math.floor(dates.length * 0.6)];
  const cutTest = dates[Math.floor(dates.length * 0.8)];
  const train = thin(samples.filter((s) => s.date < cutVal), MAX_TRAIN);
  const val = samples.filter((s) => s.date >= cutVal && s.date < cutTest);
  const test = samples.filter((s) => s.date >= cutTest);
  const X = (a: Sample[]) => a.map((s) => s.x);
  const yO = (a: Sample[]) => a.map((s) => s.yOpen);
  const yT = (a: Sample[]) => a.map((s) => (s.hitTp ? 1 : 0));

  // 1) Bandingkan dua jenis model di data validasi
  await say('Melatih model linear…');
  const lin = fitCore('logit', X(train), yO(train));
  await say('Melatih model gradient boosting…');
  const gb = fitCore('gbdt', X(train), yO(train));
  const pv = (core: Core) => val.map((s) => predictCore(core, s.x));
  const pLin = pv(lin);
  const pGb = pv(gb);
  const evLin = evaluate(val, pLin, pLin, null);
  const evGb = evaluate(val, pGb, pGb, null);
  const score = (e: BsjpEvaluation) => (e.top3.n >= 20 ? e.top3.avgRet : -1) + e.auc * 0.01;
  const kind: 'logit' | 'gbdt' = score(evGb) > score(evLin) ? 'gbdt' : 'logit';
  const chosenVal = kind === 'gbdt' ? evGb : evLin;
  const threshold = pickThreshold(chosenVal);

  // 2) Nilai di data UJI dengan pilihan dari validasi (train+val sebagai bahan belajar)
  await say('Menguji di data yang belum pernah dilihat…');
  const trval = thin(samples.filter((s) => s.date < cutTest), MAX_TRAIN);
  const mO = fitCore(kind, X(trval), yO(trval));
  const mT = fitCore(kind, X(trval), yT(trval));
  const ev = evaluate(
    test,
    test.map((s) => predictCore(mO, s.x)),
    test.map((s) => predictCore(mT, s.x)),
    threshold
  );

  // 3) Model final untuk dipakai besok: semua data
  await say('Menyusun model final…');
  const all = thin(samples, MAX_TRAIN);
  const open = fitCore(kind, X(all), yO(all));
  const tp = fitCore(kind, X(all), yT(all));
  const k = samples[0].x.length;
  const mean = new Array(k).fill(0);
  for (const s of all) for (let j = 0; j < k; j++) mean[j] += s.x[j] / all.length;

  return {
    version: MODEL_VERSION,
    features: [...FEATURES],
    kind,
    open,
    tp,
    mean,
    trainedAt: new Date().toISOString(),
    samples: samples.length,
    tickers: new Set(samples.map((s) => s.ticker)).size,
    from: dates[0],
    to: dates[dates.length - 1],
    threshold,
    test: ev,
    validation: { logitAuc: evLin.auc, gbdtAuc: evGb.auc, logitTop: evLin.top3.avgRet, gbdtTop: evGb.top3.avgRet },
    cfg,
    useContext,
    mode: 'daily',
  };
}

/** Kontribusi tiap fitur: perubahan peluang jika fitur itu diganti nilai rata-rata. */
export function explain(model: BsjpModel, x: number[]): { j: number; v: number }[] {
  const p = predictCore(model.open, x);
  return x.map((_, j) => {
    const x2 = [...x];
    x2[j] = model.mean[j];
    return { j, v: p - predictCore(model.open, x2) };
  });
}

// ------------------------------------------------------------------ Screening live

export type BsjpLabel = 'BELI SORE' | 'PANTAU' | 'LEWATI';

export interface BsjpResult {
  ticker: string;
  name: string;
  price: number;
  changePct: number;
  probOpen: number; // peluang untung (terkalibrasi bila model punya kalibrasi)
  probTp: number;
  probSl: number | null; // peluang kena cut loss sebelum penutupan (model realistis)
  label: BsjpLabel;
  reasonsUp: string[];
  reasonsDown: string[];
  warnings: string[];
  gates: string[];
  lastHourPct: number | null;
  plan: { entry: number; tp: number; sl: number; lots: number; cost: number; maxLoss: number; profitTp: number } | null;
  asOf: string;
  live: boolean;
}

export interface TimingInfo {
  ok: boolean;
  message: string;
}

export function bsjpTiming(now: Date): TimingInfo {
  const s = sessionInfo(now);
  const { minutes, dateStr } = toWib(now);
  const sellDay = nextTradingDay(dateStr);
  const gap = calendarGap(dateStr, sellDay);
  const sellNote = gap >= 3 ? ` Catatan: jual baru bisa ${formatHari(sellDay)} (tertahan ${gap - 1} hari libur/akhir pekan).` : '';
  if (s.phase === 'LIBUR' || !isTradingDay(dateStr)) return { ok: false, message: `${s.label}. Hasil di bawah memakai data hari bursa terakhir — hanya untuk dipelajari.` };
  if (minutes >= 16 * 60) return { ok: false, message: 'Pasar sudah tutup. Hasil memakai harga penutupan hari ini — beli sore sudah lewat, gunakan untuk evaluasi.' };
  if (minutes < 14 * 60 + 30) return { ok: false, message: 'Masih terlalu pagi: candle hari ini belum terbentuk. Waktu terbaik scan BSJP 15.00–15.45 WIB.' };
  return { ok: true, message: `Waktu yang tepat untuk BSJP. Beli sebelum 15.50, jual ${formatHari(sellDay)} pagi.${sellNote}` };
}

export interface BsjpSettings {
  modal: number;
  riskPct: number;
  fees: FeeConfig;
}

export function screenBsjp(
  input: { ticker: string; name?: string; daily: Candle[]; intraday?: Candle[] },
  ihsgDaily: Candle[],
  ihsgIntraday: Candle[] | undefined,
  model: BsjpModel,
  settings: BsjpSettings,
  now: Date = new Date(),
  ctx?: MarketContext
): BsjpResult | null {
  if (!isModelCompatible(model)) return null;
  const prep = prepareSeries(input.daily, input.intraday, now);
  if (!prep) return null;
  const c = prep.all.map((k) => ({ ...k }));
  const t = c.length - 1;
  // Saat sesi berjalan, volume hari ini belum lengkap: proyeksikan ke volume sehari penuh
  // supaya setara dengan data latih (yang selalu memakai volume harian penuh).
  if (prep.live) {
    const sess = sessionInfo(now);
    const frac = expectedVolumeFraction(prep.priorDays, sess.minutesElapsed, sess.elapsedFraction);
    if (frac > 0 && frac < 1) c[t].volume = c[t].volume / frac;
  }
  const ihPrep = prepareSeries(ihsgDaily, ihsgIntraday, now);
  const ih = ihsgMap(ihPrep ? ihPrep.all : ihsgDaily);
  const x = featuresAt(c, arraysFor(c), t, ih, nextTradingDay(prep.asOf), model.useContext ? ctx : undefined, getTickerMeta(input.ticker).sector);
  if (!x) return null;

  const rawProb = predictCore(model.open, x);
  const probOpen = calibrate(model.calib, rawProb);
  const probTp = predictCore(model.tp, x);
  const probSl = model.slModel ? predictCore(model.slModel, x) : null;

  // Penjelasan: seberapa besar tiap faktor menggeser peluang dibanding saham "rata-rata".
  // Teks menggambarkan NILAI (di atas/bawah rata-rata); daftar ✓/✗ menunjukkan pengaruhnya.
  const contrib = explain(model, x)
    .map(({ j, v }) => ({ v, text: FEATURE_LABEL[FEATURES[j]][x[j] >= model.mean[j] ? 0 : 1] }))
    .filter((k) => k.text)
    .sort((a, b) => b.v - a.v);
  // ambang 0,5 poin persen; kalau semua faktor kecil, tetap tampilkan 1 teratas di tiap sisi
  const ups = contrib.filter((k) => k.v > 0);
  const downs = contrib.filter((k) => k.v < 0).reverse();
  const pick = (arr: typeof contrib) => {
    const big = arr.filter((k) => Math.abs(k.v) >= 0.005).slice(0, 3);
    return (big.length ? big : arr.slice(0, 1)).map((k) => k.text);
  };
  const reasonsUp = pick(ups);
  const reasonsDown = pick(downs);
  const missingCtx = model.useContext && !ctx?.get(prep.asOf);

  const price = c[t].close;
  const prev = c[t - 1].close;
  const warnings: string[] = [];
  const gates: string[] = [];
  const avgValue = Math.exp(x[22]) - 1;
  if (avgValue < model.cfg.minValue) gates.push(`Kurang likuid (Rp ${(avgValue / 1e9).toFixed(1)} M/hari)`);
  if (price < 50) warnings.push(`Harga di bawah Rp50: 1 fraksi = ${((1 / price) * 100).toFixed(1)}% — selisih bid/offer sangat berpengaruh`);
  if (x[20] === 1) warnings.push('Tutup di ARA: kalau antrean jual pagi besar, bisa dibuka turun tajam');
  if (missingCtx) warnings.push('Konteks pasar hari ini belum dihitung (scan Screener dulu) — peluang kurang akurat');
  if (x[19] === 1) warnings.push(`Dijual ${formatHari(nextTradingDay(prep.asOf))} pagi — ada risiko berita selama libur/akhir pekan`);
  if (x[8] > 0.25) warnings.push(`Sudah naik ${(x[8] * 100).toFixed(0)}% dalam 5 hari — rawan ambil untung di pembukaan`);

  let lastHourPct: number | null = null;
  if (prep.live && prep.todayBars.length > 6) {
    const bars = prep.todayBars;
    const ref = bars[Math.max(0, bars.length - 12)].open; // ±1 jam terakhir (bar 5 menit)
    lastHourPct = (price / ref - 1) * 100;
    if (lastHourPct < -1) warnings.push(`Turun ${lastHourPct.toFixed(1)}% dalam 1 jam terakhir — tekanan jual menjelang tutup`);
  }

  let label: BsjpLabel = 'LEWATI';
  if (!gates.length) {
    const pForLabel = model.calib ? probOpen : rawProb; // ambang model realistis ada di skala terkalibrasi
    if (model.threshold !== null && pForLabel >= model.threshold) label = 'BELI SORE';
    else if (pForLabel >= Math.max(0.5, model.test.baseWinRate + 0.05)) label = 'PANTAU';
  }

  // Penjaga anti-kejar harga: saham yang sudah melonjak / mepet ARA rawan ambil untung
  // (pola "MAX effect": setelah kenaikan ekstrem, kinerja berikutnya cenderung buruk).
  const chgToday = x[FEATURES.indexOf('chg')];
  const ret5 = x[FEATURES.indexOf('ret5')];
  const chase = chgToday >= 0.12 || x[FEATURES.indexOf('nearAra')] === 1 || ret5 >= 0.3;
  if (chase) {
    warnings.unshift(`Sudah naik ${(chgToday * 100).toFixed(1)}% hari ini${ret5 >= 0.3 ? ` (${(ret5 * 100).toFixed(0)}% dalam 5 hari)` : ''} — rawan ambil untung, jangan kejar`);
    if (label === 'BELI SORE') label = 'PANTAU';
  }
  if (probSl !== null && probSl >= 0.3) {
    warnings.unshift(`Peluang kena cut loss sebelum closing ${Math.round(probSl * 100)}% — tunggu pre-closing (15.50–16.00) atau lewati`);
    if (label === 'BELI SORE' && probSl >= 0.4) label = 'PANTAU';
  }
  if (model.mode === 'realistic' && !prep.live) warnings.push('Model dilatih untuk harga ±15.00; di luar jam itu angka peluang kurang akurat');

  // Rencana: beli di harga sekarang; cut loss & target sesuai volatilitas saham (kelipatan ATR)
  const tick = tickSize(price);
  const entry = roundToTick(price);
  const k = model.plan || { kSl: 0, kTp: 0 };
  const pc = model.plan ? planPcts(x[FEATURES.indexOf('atrPct')], tick / entry, k, settings.fees) : { slPct: model.cfg.tpPct, tpPct: model.cfg.tpPct };
  const tp = Math.max(roundToTick(entry * (1 + pc.tpPct), 'up'), entry + 2 * tick);
  const sl = Math.min(roundToTick(entry * (1 - pc.slPct), 'down'), entry - 2 * tick);
  const feeIn = settings.fees.buyPct / 100;
  const feeOut = settings.fees.sellPct / 100;
  const netRisk = entry * (1 + feeIn) - sl * (1 - feeOut);
  const netReward = tp * (1 - feeOut) - entry * (1 + feeIn);
  const lots = Math.max(
    0,
    Math.min(Math.floor((settings.modal * settings.riskPct) / 100 / (netRisk * LOT_SIZE)), Math.floor(settings.modal / (entry * LOT_SIZE * (1 + feeIn))))
  );

  return {
    ticker: input.ticker,
    name: input.name || input.ticker,
    price,
    changePct: (price / prev - 1) * 100,
    probOpen,
    probTp,
    probSl,
    label,
    reasonsUp,
    reasonsDown,
    warnings,
    gates,
    lastHourPct,
    plan: { entry, tp, sl, lots, cost: lots * LOT_SIZE * entry * (1 + feeIn), maxLoss: lots * LOT_SIZE * netRisk, profitTp: lots * LOT_SIZE * netReward },
    asOf: prep.asOf,
    live: prep.live,
  };
}
