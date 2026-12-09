import { DEFAULT_WATCHLIST, SYARIAH_TICKERS, TICKER_META } from '@/data/syariah-list';

export interface LocalHit {
  ticker: string;
  hint: string;
}

/** Pencarian cepat tanpa internet: kode saham yang dikenal aplikasi + kata kunci nama. */
export function searchLocal(q: string, universe: string[] = []): LocalHit[] {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  const all = Array.from(new Set([...universe, ...DEFAULT_WATCHLIST, ...SYARIAH_TICKERS]));
  const byCode = all
    .filter((t) => t.toLowerCase().startsWith(s))
    .sort((a, b) => (a.toLowerCase() === s ? -1 : b.toLowerCase() === s ? 1 : a.localeCompare(b)))
    .map((t) => ({ ticker: t, hint: TICKER_META[t]?.keywords.slice(-1)[0] || '' }));
  const byName =
    s.length >= 3
      ? Object.entries(TICKER_META)
          .filter(([t, m]) => !t.toLowerCase().startsWith(s) && m.keywords.some((k) => k.includes(s)))
          .map(([t, m]) => ({ ticker: t, hint: m.keywords.find((k) => k.includes(s)) || '' }))
      : [];
  return [...byCode, ...byName].slice(0, 8);
}
