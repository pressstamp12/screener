'use client';

import { useEffect, useState } from 'react';
import { CheckCircle2, LogOut, RotateCcw, XCircle } from 'lucide-react';
import { DEFAULT_WATCHLIST, SYARIAH_SOURCE, SYARIAH_TICKERS } from '@/data/syariah-list';
import { AppSettings, DEFAULT_APP_SETTINGS, loadSettings, saveSettings } from '@/lib/client';

export default function PengaturanPage() {
  const [s, setS] = useState<AppSettings>(DEFAULT_APP_SETTINGS);
  const [universeText, setUniverseText] = useState('');
  const [syariahText, setSyariahText] = useState('');
  const [status, setStatus] = useState<{ db: boolean; dbConfigured?: boolean; keyKind?: string; auth: boolean; telegram?: boolean; cron?: boolean } | null>(null);
  const [msg, setMsg] = useState('');
  const [tgMsg, setTgMsg] = useState('');
  const [tgBusy, setTgBusy] = useState(false);

  useEffect(() => {
    const cur = loadSettings();
    setS(cur);
    setUniverseText(cur.universe.join(', '));
    setSyariahText((cur.syariahList || []).join(' '));
    fetch('/api/status')
      .then((r) => r.json())
      .then(setStatus)
      .catch(() => {});
  }, []);

  const num = (path: (v: number) => AppSettings) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const v = Number(e.target.value);
    if (Number.isFinite(v)) setS(path(v));
  };

  const save = async () => {
    const universe = Array.from(
      new Set(
        universeText
          .toUpperCase()
          .split(/[\s,;]+/)
          .map((t) => t.replace(/\.JK$/, ''))
          .filter((t) => /^[A-Z]{4}$/.test(t))
      )
    );
    // Ambil hanya token 4 huruf KAPITAL (nama perusahaan di PDF ditulis huruf campuran)
    const STOP = new Set(['KODE', 'NAMA', 'EFEK', 'DAN']);
    const syariahList = Array.from(new Set((syariahText.match(/\b[A-Z]{4}\b/g) || []).filter((t) => !STOP.has(t))));
    if (syariahList.length > 0 && syariahList.length < 100) {
      setMsg(`Daftar syariah hanya berisi ${syariahList.length} kode — sepertinya belum lengkap (DES berisi 600+ saham). Belum disimpan.`);
      return;
    }
    const next = { ...s, universe: universe.length ? universe : DEFAULT_WATCHLIST, syariahList };
    setS(next);
    setUniverseText(next.universe.join(', '));
    await saveSettings(next);
    setMsg(`Tersimpan. ${next.universe.length} saham di universe.`);
    setTimeout(() => setMsg(''), 3000);
  };

  const testTelegram = async () => {
    setTgBusy(true);
    setTgMsg('Memindai & mengirim… (±30–60 detik)');
    try {
      const res = await fetch('/api/cron/bsjp?test=1');
      const j = await res.json();
      if (!res.ok) setTgMsg(`Gagal: ${j.error || res.status}`);
      else if (j.sent) setTgMsg(`Terkirim ke Telegram. ${j.picks.length ? `Sinyal: ${j.picks.join(', ')}` : 'Tidak ada sinyal BELI SORE saat ini.'}`);
      else setTgMsg(j.sendError ? `Scan selesai tapi Telegram gagal: ${j.sendError}` : 'Scan selesai, tapi Telegram belum dikonfigurasi.');
    } catch {
      setTgMsg('Gagal menghubungi server');
    } finally {
      setTgBusy(false);
    }
  };

  const logout = async () => {
    await fetch('/api/logout', { method: 'POST' });
    window.location.href = '/login';
  };

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-2xl font-black tracking-tight">Pengaturan</h1>
        <p className="text-sm text-zinc-400">Disimpan di perangkat ini dan disinkronkan ke database.</p>
      </header>

      {status && (
        <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4 space-y-2 text-sm">
          <StatusRow ok={status.auth} okText="Login password aktif" badText="Login TIDAK aktif — isi APP_PASSWORD di Vercel" />
          <StatusRow
            ok={status.db}
            okText="Database terhubung (server-side)"
            badText={
              status.dbConfigured && (status.keyKind === 'anon' || status.keyKind === 'publishable')
                ? 'Key Supabase salah: yang diisi key publik (anon). Ganti SUPABASE_SERVICE_ROLE_KEY dengan service_role key, lalu Redeploy.'
                : 'Database belum diisi — watchlist & jurnal tidak tersimpan'
            }
          />
        </div>
      )}

      <Section title="Notifikasi Telegram (sinyal BSJP otomatis ±15.20)">
        {status && (
          <div className="space-y-1 text-xs">
            <StatusRow ok={Boolean(status.telegram)} okText="Bot Telegram terhubung" badText="Bot Telegram belum diatur" />
            <StatusRow ok={Boolean(status.cron)} okText="Jadwal otomatis siap (CRON_SECRET)" badText="CRON_SECRET belum diisi — jadwal otomatis belum aktif" />
          </div>
        )}
        <details className="text-xs text-zinc-400">
          <summary className="cursor-pointer text-zinc-300">Cara mengatur (sekali saja, ±10 menit)</summary>
          <ol className="list-decimal ml-4 mt-2 space-y-1">
            <li>Di Telegram, chat <b>@BotFather</b> → ketik <code>/newbot</code> → ikuti langkahnya → salin <b>token</b>.</li>
            <li>Kirim pesan apa saja ke bot baru Anda, lalu buka <code>https://api.telegram.org/bot&lt;TOKEN&gt;/getUpdates</code> → salin angka <b>chat.id</b>.</li>
            <li>Vercel → Environment Variables: isi <code>TELEGRAM_BOT_TOKEN</code>, <code>TELEGRAM_CHAT_ID</code>, dan <code>CRON_SECRET</code> (teks acak panjang) → Redeploy.</li>
            <li>GitHub repo → Settings → Secrets and variables → Actions: tambah <code>APP_URL</code> (alamat aplikasi) dan <code>CRON_SECRET</code> (sama dengan di Vercel).</li>
            <li>Tekan tombol tes di bawah.</li>
          </ol>
        </details>
        <button onClick={testTelegram} disabled={tgBusy} className="w-full py-2.5 rounded-xl bg-[#232323] text-sm font-semibold disabled:opacity-60">
          {tgBusy ? 'Mengirim…' : 'Kirim tes sekarang'}
        </button>
        {tgMsg && <p className="text-xs text-zinc-300">{tgMsg}</p>}
      </Section>

      <Section title="Modal & risiko">
        <Field label="Modal trading (Rp)">
          <input type="number" inputMode="numeric" className="inp" value={s.screen.modal} onChange={num((v) => ({ ...s, screen: { ...s.screen, modal: v } }))} />
        </Field>
        <Field label="Risiko per trade (% modal)" hint="Ukuran lot dihitung agar kena cut loss = rugi sebesar ini. 0,5–2% umum dipakai.">
          <input type="number" step="0.1" className="inp" value={s.screen.riskPct} onChange={num((v) => ({ ...s, screen: { ...s.screen, riskPct: v } }))} />
        </Field>
      </Section>

      <Section title="Biaya broker">
        <div className="grid grid-cols-2 gap-2">
          <Field label="Beli (%)">
            <input type="number" step="0.01" className="inp" value={s.screen.fees.buyPct} onChange={num((v) => ({ ...s, screen: { ...s.screen, fees: { ...s.screen.fees, buyPct: v } } }))} />
          </Field>
          <Field label="Jual (%)">
            <input type="number" step="0.01" className="inp" value={s.screen.fees.sellPct} onChange={num((v) => ({ ...s, screen: { ...s.screen, fees: { ...s.screen.fees, sellPct: v } } }))} />
          </Field>
        </div>
        <p className="text-xs text-zinc-500">Sesuaikan dengan aplikasi sekuritas Anda (jual biasanya sudah termasuk PPh 0,1%).</p>
      </Section>

      <Section title="Filter likuiditas">
        <div className="grid grid-cols-2 gap-2">
          <Field label="Min. nilai/hari Day Trade (miliar)">
            <input type="number" step="0.5" className="inp" value={s.screen.minValueDaytrade / 1e9} onChange={num((v) => ({ ...s, screen: { ...s.screen, minValueDaytrade: v * 1e9 } }))} />
          </Field>
          <Field label="Min. nilai/hari Rebound (miliar)">
            <input type="number" step="0.5" className="inp" value={s.screen.minValueRebound / 1e9} onChange={num((v) => ({ ...s, screen: { ...s.screen, minValueRebound: v * 1e9 } }))} />
          </Field>
        </div>
      </Section>

      <Section title="Auto-refresh saat jam bursa">
        <div className="flex gap-1.5">
          {[0, 3, 5, 10].map((m) => (
            <button
              key={m}
              onClick={() => setS({ ...s, autoRefreshMin: m })}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${s.autoRefreshMin === m ? 'bg-[#00C853] text-black' : 'bg-[#232323] text-zinc-300'}`}
            >
              {m === 0 ? 'Mati' : `${m} mnt`}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Daftar saham yang di-scan">
        {(() => {
          const count = Array.from(new Set(universeText.toUpperCase().match(/\b[A-Z]{4}\b/g) || [])).length;
          const presets = [
            { label: `${DEFAULT_WATCHLIST.length} saham likuid`, list: DEFAULT_WATCHLIST, note: 'cepat (±30 detik)' },
            { label: `Semua syariah (${SYARIAH_TICKERS.length})`, list: SYARIAH_TICKERS, note: 'lambat (±2–4 menit)' },
            {
              label: 'Likuid + semua syariah',
              list: Array.from(new Set([...DEFAULT_WATCHLIST, ...SYARIAH_TICKERS])),
              note: 'paling lengkap, paling lambat',
            },
          ];
          return (
            <>
              <p className="text-xs text-zinc-400">
                Saat ini <b>{count} saham</b>. Saham yang tidak likuid otomatis dilewati saat scan. Saham lain bisa ditambahkan satu per satu dari halaman analisa (cari emiten → &quot;Tambahkan ke daftar scan&quot;).
              </p>
              <div className="grid grid-cols-1 gap-1.5">
                {presets.map((p) => (
                  <button key={p.label} onClick={() => setUniverseText(p.list.join(', '))} className="flex justify-between items-center px-3 py-2 rounded-lg bg-[#232323] text-xs">
                    <span className="font-semibold text-zinc-200">{p.label}</span>
                    <span className="text-zinc-500">{p.note}</span>
                  </button>
                ))}
              </div>
              <textarea className="inp h-32 font-mono text-xs" value={universeText} onChange={(e) => setUniverseText(e.target.value)} />
              <div className="flex justify-between items-center">
                <span className="text-xs text-zinc-500">Kode 4 huruf, pisahkan dengan koma/spasi. Jangan lupa Simpan.</span>
                <button onClick={() => setUniverseText(DEFAULT_WATCHLIST.join(', '))} className="text-xs flex items-center gap-1 text-zinc-400">
                  <RotateCcw className="w-3.5 h-3.5" /> Default
                </button>
              </div>
              {count > 150 && <p className="text-xs text-[#FFB300]">Daftar besar: scan & latih model BSJP lebih lama, dan auto-refresh sebaiknya dimatikan.</p>}
            </>
          );
        })()}
      </Section>

      <Section title="Daftar saham syariah">
        <p className="text-xs text-zinc-400">
          Bawaan: <b>{SYARIAH_SOURCE}</b>, {SYARIAH_TICKERS.length} saham.{' '}
          {s.syariahList?.length ? <span className="text-[#FFB300]">Sedang memakai daftar Anda sendiri ({s.syariahList.length} saham).</span> : 'Sedang memakai daftar bawaan.'}
        </p>
        <p className="text-xs text-zinc-500">
          Saat OJK menerbitkan DES baru (akhir Mei & akhir November), tempel semua kode sahamnya di sini. Boleh tempel langsung dari tabel PDF/Excel OJK — kode 4 huruf akan diambil otomatis. Kosongkan untuk kembali ke daftar bawaan.
        </p>
        <textarea className="inp h-28 font-mono text-xs" placeholder="Kosong = pakai daftar bawaan" value={syariahText} onChange={(e) => setSyariahText(e.target.value)} />
      </Section>

      <button onClick={save} className="w-full bg-[#00C853] text-black font-extrabold rounded-2xl py-3.5">
        SIMPAN PENGATURAN
      </button>
      {msg && <div className="text-sm text-[#00C853] text-center">{msg}</div>}

      {status?.auth && (
        <button onClick={logout} className="w-full flex items-center justify-center gap-2 text-sm py-3 rounded-2xl bg-[#1A1A1A] border border-[#2A2A2A] text-zinc-300">
          <LogOut className="w-4 h-4" /> Keluar
        </button>
      )}
    </div>
  );
}

function StatusRow({ ok, okText, badText }: { ok: boolean; okText: string; badText: string }) {
  return (
    <div className={`flex items-center gap-2 ${ok ? 'text-[#00C853]' : 'text-[#FFB300]'}`}>
      {ok ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />} {ok ? okText : badText}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-[#1A1A1A] border border-[#2A2A2A] rounded-2xl p-4 space-y-2.5">
      <div className="text-sm font-semibold">{title}</div>
      {children}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="text-[11px] text-zinc-500">{label}</span>
      {children}
      {hint && <span className="block text-[11px] text-zinc-600 mt-1">{hint}</span>}
    </label>
  );
}
