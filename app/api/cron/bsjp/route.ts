import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { DEFAULT_WATCHLIST, isSyariahTicker } from '@/data/syariah-list';
import { AUTH_COOKIE, authEnabled, expectedToken, safeEqual } from '@/lib/auth';
import { buildContext, BsjpModel, BsjpResult, bsjpTiming, isModelCompatible, screenBsjp } from '@/lib/bsjp';
import { formatHari, isTradingDay, nextTradingDay, toWib } from '@/lib/idx';
import { DEFAULT_SETTINGS, ScreenSettings } from '@/lib/scoring';
import { db, dbKeyOk, isDbConfigured } from '@/lib/supabaseServer';
import { esc, sendTelegram, telegramConfigured } from '@/lib/telegram';
import type { StockSeries } from '@/lib/types';
import { cleanTicker, fetchChart, mapLimit } from '@/lib/yahoo';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;
export const preferredRegion = 'sin1';

const MAX_TICKERS = 150;

/** Boleh dipanggil oleh cron (header Authorization: Bearer CRON_SECRET) atau oleh Anda yang sudah login. */
async function authorized(req: NextRequest): Promise<boolean> {
  const secret = process.env.CRON_SECRET;
  const bearer = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') || '';
  if (secret && bearer && safeEqual(bearer, secret)) return true;
  if (!authEnabled()) return !secret; // tanpa password & tanpa secret: aplikasi terbuka
  const token = cookies().get(AUTH_COOKIE)?.value || '';
  return Boolean(token) && safeEqual(token, await expectedToken());
}

const n = (v: number) => Math.round(v).toLocaleString('id-ID');

export async function GET(req: NextRequest) {
  if (!(await authorized(req))) return NextResponse.json({ error: 'Tidak diizinkan' }, { status: 401 });
  const sp = req.nextUrl.searchParams;
  const test = sp.get('test') === '1'; // tes kirim dari halaman Atur
  const force = sp.get('force') === '1' || test;
  const now = new Date();
  const { dateStr } = toWib(now);

  if (!force && !isTradingDay(dateStr)) return NextResponse.json({ skipped: 'libur bursa' });
  if (!isDbConfigured || !dbKeyOk) return NextResponse.json({ error: 'Database belum siap' }, { status: 503 });

  const rows = await db().from('app_settings').select('key,value').in('key', ['bsjp_model', 'settings']);
  const model = rows.data?.find((r) => r.key === 'bsjp_model')?.value as BsjpModel | undefined;
  const saved = rows.data?.find((r) => r.key === 'settings')?.value as { universe?: string[]; screen?: ScreenSettings } | undefined;
  const screen: ScreenSettings = { ...DEFAULT_SETTINGS, ...(saved?.screen || {}) };

  if (!isModelCompatible(model)) {
    const msg = '⚠️ <b>BSJP</b>: model belum dilatih / versi lama. Buka aplikasi → BSJP → Latih Model.';
    if (telegramConfigured) await sendTelegram(msg).catch(() => {});
    return NextResponse.json({ error: 'Model belum siap' }, { status: 409 });
  }

  let universe = (saved?.universe?.length ? saved.universe : DEFAULT_WATCHLIST).slice();
  if (universe.length > MAX_TICKERS) universe = Array.from(new Set([...DEFAULT_WATCHLIST, ...universe])).slice(0, MAX_TICKERS);

  const load = async (t: string): Promise<StockSeries> => {
    const d = await fetchChart(t, '1d', '6mo');
    let intr;
    try {
      intr = (await fetchChart(t, '5m', '5d')).candles;
    } catch {
      intr = undefined;
    }
    return { ticker: cleanTicker(t), name: d.name, price: d.price, prevClose: d.prevClose, daily: d.candles, intraday: intr };
  };
  const [ihsgRes, ...settled] = await mapLimit(['^JKSE', ...universe], 10, load);
  if (ihsgRes.status !== 'fulfilled') return NextResponse.json({ error: 'IHSG gagal diambil' }, { status: 502 });
  const ihsg = ihsgRes.value;
  const series = settled.filter((s): s is PromiseFulfilledResult<StockSeries> => s.status === 'fulfilled').map((s) => s.value);
  const ctx = buildContext(series);

  const results = series
    .map((s) => screenBsjp(s, ihsg.daily, ihsg.intraday, model, screen, now, ctx))
    .filter((r): r is BsjpResult => r !== null && !r.gates.length)
    .sort((a, b) => b.probOpen - a.probOpen);
  const picks = results.filter((r) => r.label === 'BELI SORE').slice(0, 3);
  const watch = results.filter((r) => r.label === 'PANTAU').slice(0, 3);

  // Catat ke Rapor (hanya saat jam BSJP sungguhan)
  const timing = bsjpTiming(now);
  if (timing.ok) {
    const logRows = results
      .filter((r) => r.plan && (r.label !== 'LEWATI' || r.probOpen >= 0.45))
      .slice(0, 15)
      .map((r) => ({
        date: r.asOf,
        ticker: r.ticker,
        strategy: 'BSJP',
        price: r.plan!.entry,
        support: r.plan!.sl,
        resistance: r.plan!.tp,
        rsi: 0,
        volume_ratio: 0,
        score: Math.round(r.probOpen * 100),
        label: r.label,
        is_syariah: isSyariahTicker(r.ticker),
        entry: r.plan!.entry,
        sl: r.plan!.sl,
        tp1: r.plan!.tp,
      }));
    if (logRows.length) await db().from('screening_results').upsert(logRows, { onConflict: 'date,ticker,strategy' });
  }

  const sellDay = formatHari(nextTradingDay(dateStr));
  const p = model.test.picks;
  const lines: string[] = [];
  lines.push(`📊 <b>BSJP ${esc(formatHari(dateStr))}</b>${test ? ' (tes)' : ''} · ${series.length} saham dipindai`);
  if (picks.length) {
    lines.push('');
    picks.forEach((r, i) => {
      lines.push(`<b>${i + 1}. ${r.ticker}</b> — peluang ${Math.round(r.probOpen * 100)}%`);
      lines.push(`   Beli ≤ <b>${n(r.plan!.entry)}</b> · ${r.plan!.lots} lot`);
      lines.push(`   Jual ${n(r.plan!.tp)} · Cut loss ${n(r.plan!.sl)}${r.probSl !== null ? ` · risiko CL sore ${Math.round(r.probSl * 100)}%` : ''}`);
      if (r.reasonsUp[0]) lines.push(`   ✓ ${esc(r.reasonsUp[0])}`);
      if (r.warnings[0]) lines.push(`   ⚠️ ${esc(r.warnings[0])}`);
    });
    lines.push('');
    lines.push(`Beli sebelum 15.50. Jual ${esc(sellDay)} pagi: antre di target sejak pra-pembukaan; jika dibuka di bawah cut loss atau sampai 10.00 belum kena, jual di harga pasar.`);
  } else {
    lines.push('');
    lines.push('Tidak ada saham yang lolos ambang terbukti. <b>Hari ini sebaiknya tidak BSJP.</b>');
    if (watch.length) lines.push(`Pantau: ${watch.map((r) => `${r.ticker} (${Math.round(r.probOpen * 100)}%)`).join(', ')}`);
  }
  if (p.n) lines.push(`\n<i>Uji model: menang ${Math.round(p.winRate * 100)}%, rata-rata ${(p.avgRet * 100).toFixed(2)}%/trade (${p.n} trade).</i>`);

  let sent = false;
  let sendError: string | undefined;
  if (telegramConfigured) {
    try {
      await sendTelegram(lines.join('\n'));
      sent = true;
    } catch (e) {
      sendError = e instanceof Error ? e.message : 'gagal';
    }
  }
  return NextResponse.json({ scanned: series.length, picks: picks.map((r) => r.ticker), watch: watch.map((r) => r.ticker), sent, sendError, telegramConfigured });
}
