/**
 * BSJP "realistis": dilatih persis seperti cara trader BSJP bertransaksi.
 *
 *   1. Beli di harga sekitar pukul 15.00 WIB (bukan di harga penutupan).
 *   2. Cut loss sudah aktif sejak beli → kalau harga turun ke SL sebelum penutupan, rugi.
 *   3. Besok pagi: kalau dibuka di bawah SL → jual di open; kalau dibuka di atas target → jual di open;
 *      selama jam pertama (09.00–10.00) kena SL lebih dulu (konservatif) atau kena target; sisanya jual ±10.00.
 *
 * Semua fitur dihitung dari data yang SUDAH ada pada pukul 15.00 (candle hari ini dibentuk dari
 * bar per jam sebelum 15.00, volume diproyeksikan ke sehari penuh), sama seperti saat aplikasi
 * dipakai sore hari.
 */
import { DayContext, MarketContext, Sample, BsjpConfig, BsjpModel, BsjpEvaluation, Core, FEATURES, MODEL_VERSION, arraysFor, auc, calibrate, evaluate, featuresAt, fitCore, pickThreshold, planPcts, predictCore, thin, MAX_TRAIN, TrainProgress } from './bsjp';

export { calibrate, planPcts };
import { ema } from './indicators';
import { FeeConfig, tickSize, toWib } from './idx';
import { getTickerMeta } from '@/data/syariah-list';
import type { Candle } from './types';

export const ENTRY_MINUTE = 15 * 60; // 15.00 WIB
const MORNING_END = 10 * 60; // jual paling lambat ±10.00

export interface PathSample extends Sample {
  atrPct: number;
  tickPct: number;
  chg: number; // kenaikan hari ini saat beli (untuk penjaga anti-kejar)
  afterLow: number; // titik terendah setelah beli s/d penutupan (relatif ke harga beli)
  nOpen: number; // pembukaan besok (relatif)
  nHigh: number; // tertinggi jam pertama besok
  nLow: number; // terendah jam pertama besok
  nClose: number; // harga ±10.00 besok
}

export interface PlanK {
  kSl: number;
  kTp: number;
}

/** Hasil satu trade dengan rencana SL/TP tertentu. Return bersih setelah biaya. */
export function gradePath(s: PathSample, k: PlanK, fees: FeeConfig): { ret: number; hitTp: boolean; slBeforeClose: boolean } {
  const { slPct, tpPct } = planPcts(s.atrPct, s.tickPct, k, fees);
  let exit: number;
  let slBeforeClose = false;
  if (s.afterLow <= -slPct) {
    exit = -slPct - s.tickPct; // kena cut loss sore itu (slip 1 fraksi)
    slBeforeClose = true;
  } else if (s.nOpen <= -slPct) exit = s.nOpen; // dibuka di bawah SL
  else if (s.nOpen >= tpPct) exit = s.nOpen; // dibuka di atas target
  else if (s.nLow <= -slPct) exit = -slPct - s.tickPct; // konservatif: SL dianggap lebih dulu
  else if (s.nHigh >= tpPct) exit = tpPct;
  else exit = s.nClose; // jual ±10.00
  const ret = ((1 + exit) * (1 - fees.sellPct / 100)) / (1 + fees.buyPct / 100) - 1;
  return { ret, hitTp: exit >= tpPct - 1e-9, slBeforeClose };
}

function regrade(arr: PathSample[], k: PlanK, fees: FeeConfig): PathSample[] {
  return arr.map((s) => {
    const g = gradePath(s, k, fees);
    return { ...s, retOpen: g.ret, yOpen: g.ret > 0 ? 1 : 0, hitTp: g.hitTp };
  });
}

// ------------------------------------------------------------------ Data per jam → candle parsial 15.00

function minuteOf(c: Candle): number {
  return toWib(new Date(c.t ?? 0)).minutes;
}

export function groupHourly(hourly: Candle[]): Map<string, Candle[]> {
  const m = new Map<string, Candle[]>();
  for (const b of hourly) {
    if (b.t === undefined) continue;
    const arr = m.get(b.date) || [];
    arr.push(b);
    m.set(b.date, arr);
  }
  m.forEach((arr) => arr.sort((a, b) => (a.t ?? 0) - (b.t ?? 0)));
  return m;
}

export interface Partial15 {
  candle: Candle; // candle hari ini sampai ±15.00
  rawVolume: number;
  after: Candle[]; // bar setelah 15.00
}

export function partialAt15(bars: Candle[] | undefined): Partial15 | null {
  if (!bars || !bars.length) return null;
  const before = bars.filter((b) => minuteOf(b) < ENTRY_MINUTE);
  const after = bars.filter((b) => minuteOf(b) >= ENTRY_MINUTE);
  if (before.length < 3) return null;
  const vol = before.reduce((a, b) => a + b.volume, 0);
  return {
    candle: {
      t: before[0].t,
      date: before[0].date,
      open: before[0].open,
      high: Math.max(...before.map((b) => b.high)),
      low: Math.min(...before.map((b) => b.low)),
      close: before[before.length - 1].close,
      volume: vol,
    },
    rawVolume: vol,
    after,
  };
}

/** Konteks pasar pada pukul 15.00 (breadth, median perubahan, sektor) dari candle parsial. */
export function buildContext15(entries: { ticker: string; date: string; chg: number; ret5: number }[]): MarketContext {
  const byDate = new Map<string, { chg: number[]; ret5: number[]; sec: Map<string, number[]> }>();
  for (const e of entries) {
    if (!Number.isFinite(e.chg) || Math.abs(e.chg) > 0.5) continue;
    const d: { chg: number[]; ret5: number[]; sec: Map<string, number[]> } = byDate.get(e.date) || { chg: [], ret5: [], sec: new Map() };
    d.chg.push(e.chg);
    d.ret5.push(e.ret5);
    const sector = getTickerMeta(e.ticker).sector;
    const arr = d.sec.get(sector) || [];
    arr.push(e.chg);
    d.sec.set(sector, arr);
    byDate.set(e.date, d);
  }
  const med = (a: number[]) => {
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const out: MarketContext = new Map();
  byDate.forEach((e, date) => {
    if (e.chg.length < 5) return;
    const sectors: Record<string, number> = {};
    e.sec.forEach((arr, k) => (sectors[k] = arr.reduce((a, b) => a + b, 0) / arr.length));
    const dc: DayContext = { medChg: med(e.chg), breadth: e.chg.filter((v) => v > 0).length / e.chg.length, medRet5: med(e.ret5), sectors };
    out.set(date, dc);
  });
  return out;
}

/** Fitur IHSG pada pukul 15.00. */
export function ihsgMap15(daily: Candle[], hourly: Candle[] | undefined) {
  const m = new Map<string, { chg: number; closeLoc: number; distEma20: number }>();
  if (!hourly?.length) return m;
  const byDate = groupHourly(hourly);
  const e = ema(
    daily.map((c) => c.close),
    20
  );
  const k = 2 / 21;
  for (let i = 1; i < daily.length; i++) {
    const p = partialAt15(byDate.get(daily[i].date));
    if (!p) continue;
    const c = p.candle;
    const r = c.high - c.low;
    const prevE = e[i - 1];
    const e15 = Number.isFinite(prevE) ? prevE + k * (c.close - prevE) : NaN;
    m.set(daily[i].date, {
      chg: c.close / daily[i - 1].close - 1,
      closeLoc: r > 0 ? (c.close - c.low) / r : 0.5,
      distEma20: Number.isFinite(e15) ? c.close / e15 - 1 : 0,
    });
  }
  return m;
}

export interface RealInput {
  ticker: string;
  daily: Candle[];
  hourly: Candle[];
}

/**
 * Bangun contoh latih realistis dari seluruh universe.
 * Dua tahap: (1) candle parsial 15.00 semua saham → konteks pasar 15.00; (2) fitur + jalur harga.
 */
export function buildRealSamples(list: RealInput[], ihsgDaily: Candle[], ihsgHourly: Candle[] | undefined, cfg: BsjpConfig): PathSample[] {
  const ih = ihsgMap15(ihsgDaily, ihsgHourly);
  const prepared = list.map(({ ticker, daily, hourly }) => {
    const byDate = groupHourly(hourly);
    const partials = new Map<number, Partial15>();
    const frac: number[] = new Array(daily.length).fill(NaN); // porsi volume harian sebelum 15.00
    for (let t = 1; t < daily.length; t++) {
      const p = partialAt15(byDate.get(daily[t].date));
      if (!p) continue;
      partials.set(t, p);
      if (daily[t].volume > 0) frac[t] = Math.min(1, p.rawVolume / daily[t].volume);
    }
    return { ticker, daily, byDate, partials, frac };
  });

  const ctxEntries: { ticker: string; date: string; chg: number; ret5: number }[] = [];
  for (const pr of prepared) {
    pr.partials.forEach((p, t) => {
      if (t < 5) return;
      ctxEntries.push({ ticker: pr.ticker, date: pr.daily[t].date, chg: p.candle.close / pr.daily[t - 1].close - 1, ret5: p.candle.close / pr.daily[t - 5].close - 1 });
    });
  }
  const ctx = buildContext15(ctxEntries);

  const out: PathSample[] = [];
  for (const { ticker, daily, byDate, partials, frac } of prepared) {
    const sector = getTickerMeta(ticker).sector;
    for (let t = 131; t < daily.length - 1; t++) {
      const p = partials.get(t);
      if (!p || daily[t].volume <= 0) continue;
      const nx = daily[t + 1];
      if (nx.volume <= 0 || (Date.parse(nx.date) - Date.parse(daily[t].date)) / 86_400_000 > 7) continue;
      const nextBars = (byDate.get(nx.date) || []).filter((b) => minuteOf(b) < MORNING_END);
      if (!nextBars.length) continue;

      // proyeksi volume ke sehari penuh dengan porsi rata-rata 20 hari sebelumnya
      const fr = frac.slice(Math.max(0, t - 20), t).filter((v) => Number.isFinite(v) && v > 0.2);
      const f = fr.length >= 5 ? fr.reduce((a, b) => a + b, 0) / fr.length : 0.85;
      const partial: Candle = { ...p.candle, volume: p.candle.volume / f };

      const c = [...daily.slice(t - 130, t), partial];
      const x = featuresAt(c, arraysFor(c), c.length - 1, ih, nx.date, ctx, sector);
      if (!x) continue;
      if (Math.exp(x[FEATURES.indexOf('logValue')]) - 1 < cfg.minValue) continue;

      const entry = partial.close;
      const rel = (v: number) => v / entry - 1;
      const s: PathSample = {
        ticker,
        date: daily[t].date,
        x,
        retOpen: 0,
        yOpen: 0,
        hitTp: false,
        atrPct: x[FEATURES.indexOf('atrPct')],
        tickPct: tickSize(entry) / entry,
        chg: x[FEATURES.indexOf('chg')],
        afterLow: p.after.length ? rel(Math.min(...p.after.map((b) => b.low))) : 0,
        nOpen: rel(nextBars[0].open),
        nHigh: rel(Math.max(...nextBars.map((b) => b.high))),
        nLow: rel(Math.min(...nextBars.map((b) => b.low))),
        nClose: rel(nextBars[nextBars.length - 1].close),
      };
      out.push(s);
    }
  }
  return out;
}

// ------------------------------------------------------------------ Kalibrasi (isotonik)

/** Peta peluang mentah → peluang nyata (Pool-Adjacent-Violators), diringkas ≤ 25 titik. */
export function isotonic(p: number[], y: number[]): { x: number[]; y: number[] } {
  const idx = p.map((_, i) => i).sort((a, b) => p[a] - p[b]);
  const blocks: { sumP: number; sumY: number; n: number }[] = [];
  for (const i of idx) {
    blocks.push({ sumP: p[i], sumY: y[i], n: 1 });
    while (blocks.length > 1) {
      const a = blocks[blocks.length - 2];
      const b = blocks[blocks.length - 1];
      if (a.sumY / a.n <= b.sumY / b.n) break;
      blocks.splice(blocks.length - 2, 2, { sumP: a.sumP + b.sumP, sumY: a.sumY + b.sumY, n: a.n + b.n });
    }
  }
  let pts = blocks.map((b) => ({ x: b.sumP / b.n, y: b.sumY / b.n, n: b.n }));
  while (pts.length > 25) {
    // gabung pasangan bertetangga dengan sampel paling sedikit
    let j = 0;
    for (let i = 1; i < pts.length - 1; i++) if (pts[i].n + pts[i + 1].n < pts[j].n + pts[j + 1].n) j = i;
    const a = pts[j];
    const b = pts[j + 1];
    pts.splice(j, 2, { x: (a.x * a.n + b.x * b.n) / (a.n + b.n), y: (a.y * a.n + b.y * b.n) / (a.n + b.n), n: a.n + b.n });
  }
  return { x: pts.map((q) => q.x), y: pts.map((q) => q.y) };
}

// ------------------------------------------------------------------ Pelatihan

const K_GRID: PlanK[] = [];
for (const kSl of [0.4, 0.6, 0.8, 1.0]) for (const kTp of [0.4, 0.6, 0.8, 1.0]) K_GRID.push({ kSl, kTp });
const K0: PlanK = { kSl: 0.6, kTp: 0.6 };

/** Rata-rata hasil bila tiap hari beli maks 3 saham dengan peluang ≥ minP. */
function dailyPicks(arr: Sample[], probs: number[], minP: number): number[] {
  const byDate = new Map<string, number[]>();
  arr.forEach((s, i) => {
    const a = byDate.get(s.date) || [];
    a.push(i);
    byDate.set(s.date, a);
  });
  const ids: number[] = [];
  byDate.forEach((idxs) => ids.push(...idxs.filter((i) => probs[i] >= minP).sort((a, b) => probs[b] - probs[a]).slice(0, 3)));
  return ids;
}

export async function trainBsjpReal(samples: PathSample[], cfg: BsjpConfig, onProgress?: TrainProgress): Promise<BsjpModel> {
  if (samples.length < 500) throw new Error(`Data per jam terlalu sedikit (${samples.length} contoh).`);
  const say = async (m: string) => {
    await onProgress?.(m);
    await new Promise((r) => setTimeout(r, 0));
  };
  const fees = cfg.fees;
  const dates = Array.from(new Set(samples.map((s) => s.date))).sort();
  const cutVal = dates[Math.floor(dates.length * 0.6)];
  const cutTest = dates[Math.floor(dates.length * 0.8)];
  const X = (a: Sample[]) => a.map((s) => s.x);
  const yO = (a: Sample[]) => a.map((s) => s.yOpen);
  const yT = (a: Sample[]) => a.map((s) => (s.hitTp ? 1 : 0));

  const split = (arr: PathSample[]) => ({
    train: thin(arr.filter((s) => s.date < cutVal), MAX_TRAIN),
    val: arr.filter((s) => s.date >= cutVal && s.date < cutTest),
    trval: thin(arr.filter((s) => s.date < cutTest), MAX_TRAIN),
    test: arr.filter((s) => s.date >= cutTest),
    all: thin(arr, MAX_TRAIN),
  });

  // 1) Pilih jenis model di validasi (rencana SL/TP awal)
  const g0 = split(regrade(samples, K0, fees));
  await say('Melatih model linear…');
  const lin = fitCore('logit', X(g0.train), yO(g0.train));
  await say('Melatih model gradient boosting…');
  const gb = fitCore('gbdt', X(g0.train), yO(g0.train));
  const pLin = g0.val.map((s) => predictCore(lin, s.x));
  const pGb = g0.val.map((s) => predictCore(gb, s.x));
  const avgOf = (arr: Sample[], ids: number[]) => (ids.length >= 20 ? ids.reduce((a, i) => a + arr[i].retOpen, 0) / ids.length : -1);
  const scoreLin = avgOf(g0.val, dailyPicks(g0.val, pLin, 0.5)) + auc(pLin, yO(g0.val)) * 0.01;
  const scoreGb = avgOf(g0.val, dailyPicks(g0.val, pGb, 0.5)) + auc(pGb, yO(g0.val)) * 0.01;
  const kind: 'logit' | 'gbdt' = scoreGb > scoreLin ? 'gbdt' : 'logit';
  const pVal0 = kind === 'gbdt' ? pGb : pLin;

  // 2) Pilih rencana SL/TP (kelipatan ATR) yang terbaik di validasi
  await say('Mencari jarak cut loss & target terbaik…');
  const valPick = dailyPicks(g0.val, pVal0, 0.5);
  let bestK = K0;
  let bestAvg = -Infinity;
  const valIdx = new Map(g0.val.map((s, i) => [s, i]));
  void valIdx;
  for (const k of K_GRID) {
    const avg = valPick.length ? valPick.reduce((a, i) => a + gradePath(g0.val[i], k, fees).ret, 0) / valPick.length : -1;
    if (avg > bestAvg) {
      bestAvg = avg;
      bestK = k;
    }
  }

  // 3) Dengan rencana terpilih: ambang BELI SORE & kalibrasi dari validasi
  await say('Menentukan ambang & kalibrasi peluang…');
  const g = split(regrade(samples, bestK, fees));
  const mTr = fitCore(kind, X(g.train), yO(g.train));
  const pValRaw = g.val.map((s) => predictCore(mTr, s.x));
  const calib = isotonic(pValRaw, yO(g.val));
  // Semua angka (ambang, kartu saham, tabel) memakai peluang TERKALIBRASI agar konsisten
  const pVal = pValRaw.map((p) => calibrate(calib, p));
  const evVal = evaluate(g.val, pVal, pVal, null);
  const threshold = pickThreshold(evVal);

  // 4) Uji akhir di periode yang tidak dipakai untuk keputusan apa pun
  await say('Menguji di data yang belum pernah dilihat…');
  const slLabel = (a: PathSample[]) => a.map((s) => (gradePath(s, bestK, fees).slBeforeClose ? 1 : 0));
  const mO = fitCore(kind, X(g.trval), yO(g.trval));
  const mT = fitCore(kind, X(g.trval), yT(g.trval));
  const mS = fitCore(kind, X(g.trval), slLabel(g.trval));
  const pTest = g.test.map((s) => calibrate(calib, predictCore(mO, s.x)));
  const ev: BsjpEvaluation = evaluate(
    g.test,
    pTest,
    g.test.map((s) => predictCore(mT, s.x)),
    threshold
  );
  const slTest = slLabel(g.test);
  const slTestAuc = auc(
    g.test.map((s) => predictCore(mS, s.x)),
    slTest
  );
  const picks = threshold === null ? [] : dailyPicks(g.test, pTest, threshold);
  const slRateTest = picks.length ? picks.filter((i) => slTest[i]).length / picks.length : 0;

  // 5) Model final: semua data
  await say('Menyusun model final…');
  const open: Core = fitCore(kind, X(g.all), yO(g.all));
  const tp: Core = fitCore(kind, X(g.all), yT(g.all));
  const slModel: Core = fitCore(kind, X(g.all), slLabel(g.all));
  const kf = samples[0].x.length;
  const mean = new Array(kf).fill(0);
  for (const s of g.all) for (let j = 0; j < kf; j++) mean[j] += s.x[j] / g.all.length;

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
    validation: {
      logitAuc: auc(pLin, yO(g0.val)),
      gbdtAuc: auc(pGb, yO(g0.val)),
      logitTop: avgOf(g0.val, dailyPicks(g0.val, pLin, 0.5)),
      gbdtTop: avgOf(g0.val, dailyPicks(g0.val, pGb, 0.5)),
    },
    cfg,
    useContext: true,
    mode: 'realistic',
    plan: bestK,
    calib,
    slModel,
    slTestAuc,
    slRateTest,
  };
}
