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
};

interface Arrays {
  ema20: number[];
  rsi14: number[];
  atr14: number[];
}

function arraysFor(c: Candle[]): Arrays {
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
  nextDate?: string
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

  return [
    d.close / p.close - 1,
    range > 0 ? (d.close - d.low) / range : 0.5,
    range > 0 ? (d.high - Math.max(d.open, d.close)) / range : 0,
    d.open > 0 ? (d.close - d.open) / d.open : 0,
    Math.log((d.volume + 1) / (avgVol + 1)),
    d.close / e20 - 1,
    e20 / e20p - 1,
    a.rsi14[t] / 100,
    d.close / c[t - 5].close - 1,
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

export const DEFAULT_BSJP: BsjpConfig = { fees: DEFAULT_FEES, tpPct: 0.02, minValue: 2_000_000_000 };

export function buildSamples(ticker: string, daily: Candle[], ih: ReturnType<typeof ihsgMap>, cfg: BsjpConfig): Sample[] {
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
    const x = featuresAt(daily, a, t, ih, nx.date);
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

export const MODEL_VERSION = 2;

export interface BsjpModel {
  version: number;
  features: string[];
  mean: number[];
  std: number[];
  w: number[];
  b: number;
  wTp: number[];
  bTp: number;
  trainedAt: string;
  samples: number;
  tickers: number;
  from: string;
  to: string;
  threshold: number | null; // peluang minimum yang terbukti menguntungkan di data uji
  test: BsjpEvaluation;
  cfg: BsjpConfig;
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

function predictZ(zx: number[], w: number[], b: number): number {
  let s = b;
  for (let j = 0; j < w.length; j++) s += w[j] * zx[j];
  return sigmoid(s);
}

export function auc(scores: number[], labels: number[]): number {
  const idx = scores.map((s, i) => i).sort((a, b) => scores[a] - scores[b]);
  let rankSum = 0;
  let nPos = 0;
  // rank rata-rata untuk nilai sama
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && scores[idx[j + 1]] === scores[idx[i]]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) if (labels[idx[k]]) {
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
  buckets: { min: number; max: number; n: number; winRate: number; avgRet: number; tpRate: number }[];
  aucTp: number;
}

const BUCKET_EDGES = [0, 0.4, 0.5, 0.55, 0.6, 0.65, 0.7, 1.0001];

function evaluate(test: Sample[], probs: number[], probsTp: number[]): BsjpEvaluation {
  const dates = Array.from(new Set(test.map((s) => s.date))).sort();
  const byDate = new Map<string, number[]>();
  test.forEach((s, i) => {
    const arr = byDate.get(s.date) || [];
    arr.push(i);
    byDate.set(s.date, arr);
  });
  // Strategi realistis: tiap hari beli maksimal 3 saham dengan peluang tertinggi,
  // HANYA jika peluangnya ≥ 50%. Hari tanpa kandidat = tidak trading.
  const top: number[] = [];
  let tradeDays = 0;
  byDate.forEach((idxs) => {
    const picks = idxs.filter((i) => probs[i] >= 0.5).sort((a, b) => probs[b] - probs[a]).slice(0, 3);
    if (picks.length) tradeDays++;
    top.push(...picks);
  });
  const stat = (ids: number[]) => ({
    n: ids.length,
    winRate: ids.length ? ids.filter((i) => test[i].retOpen > 0).length / ids.length : 0,
    avgRet: ids.length ? ids.reduce((a, i) => a + test[i].retOpen, 0) / ids.length : 0,
    tpRate: ids.length ? ids.filter((i) => test[i].hitTp).length / ids.length : 0,
  });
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
    top3: { ...stat(top), tradeDays },
    buckets,
  };
}

/** Pilih ambang peluang terendah yang di data uji terbukti untung (n ≥ 40, win ≥ 55%, rata-rata > 0). */
function pickThreshold(ev: BsjpEvaluation): number | null {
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
  return Boolean(m && m.version === MODEL_VERSION && m.features?.length === FEATURES.length && m.features.every((f, i) => f === FEATURES[i]));
}

/** Ambil sampel deterministik (setiap k-ke) agar pelatihan tetap ringan di HP. */
function thin<T>(arr: T[], max: number): T[] {
  if (arr.length <= max) return arr;
  const step = arr.length / max;
  const out: T[] = [];
  for (let i = 0; i < max; i++) out.push(arr[Math.floor(i * step)]);
  return out;
}

const MAX_TRAIN = 120_000;

export function trainBsjp(samples: Sample[], cfg: BsjpConfig): BsjpModel {
  if (samples.length < 500) throw new Error(`Data terlalu sedikit untuk belajar (${samples.length} contoh). Tambah jumlah saham.`);
  const dates = Array.from(new Set(samples.map((s) => s.date))).sort();
  const cut = dates[Math.floor(dates.length * 0.7)];
  const train = thin(samples.filter((s) => s.date < cut), MAX_TRAIN);
  const test = samples.filter((s) => s.date >= cut);

  // 1) Model uji: belajar dari periode awal, dinilai di periode akhir
  const st = standardize(train.map((s) => s.x));
  const Ztr = train.map((s) => z(s.x, st.mean, st.std));
  const m1 = trainLogistic(Ztr, train.map((s) => s.yOpen));
  const m1tp = trainLogistic(Ztr, train.map((s) => (s.hitTp ? 1 : 0)));
  const Zte = test.map((s) => z(s.x, st.mean, st.std));
  const ev = evaluate(
    test,
    Zte.map((zx) => predictZ(zx, m1.w, m1.b)),
    Zte.map((zx) => predictZ(zx, m1tp.w, m1tp.b))
  );

  // 2) Model final untuk dipakai besok: belajar dari SEMUA data
  const fitSet = thin(samples, MAX_TRAIN);
  const sa = standardize(fitSet.map((s) => s.x));
  const Zall = fitSet.map((s) => z(s.x, sa.mean, sa.std));
  const mf = trainLogistic(Zall, fitSet.map((s) => s.yOpen));
  const mftp = trainLogistic(Zall, fitSet.map((s) => (s.hitTp ? 1 : 0)));

  return {
    version: MODEL_VERSION,
    features: [...FEATURES],
    mean: sa.mean,
    std: sa.std,
    w: mf.w,
    b: mf.b,
    wTp: mftp.w,
    bTp: mftp.b,
    trainedAt: new Date().toISOString(),
    samples: samples.length,
    tickers: new Set(samples.map((s) => s.ticker)).size,
    from: dates[0],
    to: dates[dates.length - 1],
    threshold: pickThreshold(ev),
    test: ev,
    cfg,
  };
}

// ------------------------------------------------------------------ Screening live

export type BsjpLabel = 'BELI SORE' | 'PANTAU' | 'LEWATI';

export interface BsjpResult {
  ticker: string;
  name: string;
  price: number;
  changePct: number;
  probOpen: number;
  probTp: number;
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
  now: Date = new Date()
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
  const x = featuresAt(c, arraysFor(c), t, ih, nextTradingDay(prep.asOf));
  if (!x) return null;

  const zx = z(x, model.mean, model.std);
  const probOpen = predictZ(zx, model.w, model.b);
  const probTp = predictZ(zx, model.wTp, model.bTp);

  // Penjelasan: kontribusi tiap fitur relatif terhadap saham "rata-rata"
  // Teks menggambarkan NILAI (di atas/bawah rata-rata); daftar ✓/✗ menunjukkan pengaruhnya
  const contrib = FEATURES.map((f, j) => ({ f, v: model.w[j] * zx[j], text: FEATURE_LABEL[f][zx[j] >= 0 ? 0 : 1] }))
    .filter((k) => k.text)
    .sort((a, b) => b.v - a.v);
  const reasonsUp = contrib.filter((k) => k.v > 0.04).slice(0, 3).map((k) => k.text);
  const reasonsDown = contrib
    .filter((k) => k.v < -0.04)
    .slice(-3)
    .reverse()
    .map((k) => k.text);

  const price = c[t].close;
  const prev = c[t - 1].close;
  const warnings: string[] = [];
  const gates: string[] = [];
  const avgValue = Math.exp(x[22]) - 1;
  if (avgValue < model.cfg.minValue) gates.push(`Kurang likuid (Rp ${(avgValue / 1e9).toFixed(1)} M/hari)`);
  if (price < 50) warnings.push(`Harga di bawah Rp50: 1 fraksi = ${((1 / price) * 100).toFixed(1)}% — selisih bid/offer sangat berpengaruh`);
  if (x[20] === 1) warnings.push('Tutup di ARA: kalau antrean jual pagi besar, bisa dibuka turun tajam');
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
    if (model.threshold !== null && probOpen >= model.threshold) label = 'BELI SORE';
    else if (probOpen >= Math.max(0.5, model.test.baseWinRate + 0.05)) label = 'PANTAU';
  }

  // Rencana: beli di harga sekarang, TP pagi, cut loss jika dibuka turun
  const tick = tickSize(price);
  const entry = roundToTick(price);
  const tp = Math.max(roundToTick(entry * (1 + model.cfg.tpPct), 'up'), entry + 2 * tick);
  const sl = Math.min(roundToTick(entry * (1 - model.cfg.tpPct), 'down'), entry - 2 * tick);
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
