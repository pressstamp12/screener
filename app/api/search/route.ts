import { NextRequest, NextResponse } from 'next/server';
import { searchYahoo } from '@/lib/yahoo';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET(req: NextRequest) {
  const q = (req.nextUrl.searchParams.get('q') || '').trim().slice(0, 60);
  if (q.length < 2) return NextResponse.json({ results: [] });
  try {
    return NextResponse.json({ results: await searchYahoo(q) });
  } catch (e) {
    return NextResponse.json({ results: [], error: e instanceof Error ? e.message : 'Gagal' }, { status: 502 });
  }
}
