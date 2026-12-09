'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Loader2, Search } from 'lucide-react';
import { searchLocal } from '@/lib/tickerIndex';

interface Hit {
  ticker: string;
  name: string;
}

/** Kotak cari emiten: kode (BBRI) atau nama (bank rakyat). Pilih → halaman analisa. */
export default function SearchBox({ universe }: { universe: string[] }) {
  const router = useRouter();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [remote, setRemote] = useState<Hit[]>([]);
  const [loading, setLoading] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  const local = searchLocal(q, universe).map((h) => ({ ticker: h.ticker, name: h.hint }));
  const code = q.trim().toUpperCase();
  const merged: Hit[] = [];
  for (const h of [...local, ...remote]) if (!merged.some((m) => m.ticker === h.ticker)) merged.push(h);
  if (/^[A-Z]{4}$/.test(code) && !merged.some((m) => m.ticker === code)) merged.unshift({ ticker: code, name: 'Analisa kode ini' });

  useEffect(() => {
    const s = q.trim();
    if (s.length < 3) {
      setRemote([]);
      return;
    }
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/search?q=${encodeURIComponent(s)}`);
        const j = await res.json();
        setRemote(j.results || []);
      } catch {
        setRemote([]);
      } finally {
        setLoading(false);
      }
    }, 350);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const go = (ticker: string) => {
    setOpen(false);
    setQ('');
    router.push(`/saham/${ticker}`);
  };

  return (
    <div ref={boxRef} className="relative">
      <div className="flex items-center gap-2 bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl px-3 focus-within:border-[#00C853]">
        <Search className="w-4 h-4 text-zinc-500" />
        <input
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && merged[0]) go(merged[0].ticker);
          }}
          placeholder="Cari emiten: kode atau nama (mis. BUMI, bank rakyat)"
          className="flex-1 bg-transparent py-3 text-sm outline-none placeholder:text-zinc-600"
          autoCapitalize="characters"
        />
        {loading && <Loader2 className="w-4 h-4 animate-spin text-zinc-500" />}
      </div>
      {open && q.trim() && (
        <div className="absolute z-30 left-0 right-0 mt-1 bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl overflow-hidden shadow-xl">
          {merged.length === 0 && !loading && <div className="px-4 py-3 text-sm text-zinc-500">Tidak ditemukan. Coba kode 4 huruf.</div>}
          {merged.slice(0, 10).map((h) => (
            <button key={h.ticker} onClick={() => go(h.ticker)} className="w-full text-left px-4 py-2.5 hover:bg-[#232323] flex items-baseline gap-2 border-b border-[#232323] last:border-0">
              <span className="font-bold">{h.ticker}</span>
              <span className="text-xs text-zinc-500 truncate">{h.name}</span>
              {universe.includes(h.ticker) && <span className="ml-auto text-[10px] text-[#00C853]">di daftar scan</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
