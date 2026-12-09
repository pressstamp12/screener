import { describe, expect, it } from 'vitest';
import { searchLocal } from '@/lib/tickerIndex';

describe('cari emiten lokal', () => {
  it('kode persis muncul paling atas', () => {
    expect(searchLocal('bbri')[0].ticker).toBe('BBRI');
    expect(searchLocal('BB').every((h) => h.ticker.startsWith('BB'))).toBe(true);
  });
  it('mencari dari nama perusahaan', () => {
    expect(searchLocal('rakyat').some((h) => h.ticker === 'BBRI')).toBe(true);
  });
  it('mencakup saham di luar 99 (daftar syariah & universe pengguna)', () => {
    expect(searchLocal('bach').some((h) => h.ticker === 'BACH')).toBe(true);
    expect(searchLocal('zzzz', ['ZZZZ'])[0].ticker).toBe('ZZZZ');
  });
});
