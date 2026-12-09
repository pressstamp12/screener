import { describe, expect, it } from 'vitest';
import { predictGbdt, trainGbdt } from '@/lib/gbdt';
import { auc } from '@/lib/bsjp';
import { rng } from './helpers';

function data(n: number, seed: number) {
  const r = rng(seed);
  const X: number[][] = [];
  const y: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = r() * 2 - 1;
    const b = r() * 2 - 1;
    const c = r();
    X.push([a, b, c]);
    // pola NON-linear (XOR-ish): model linear tidak bisa menangkap ini
    const p = a * b > 0 ? 0.8 : 0.2;
    y.push(r() < p ? 1 : 0);
  }
  return { X, y };
}

describe('GBDT', () => {
  it('menangkap pola non-linear yang tidak bisa ditangkap model linear', () => {
    const tr = data(6000, 1);
    const te = data(3000, 2);
    const m = trainGbdt(tr.X, tr.y, { rounds: 80 });
    const a = auc(te.X.map((x) => predictGbdt(m, x)), te.y);
    expect(a).toBeGreaterThan(0.7);
  });
  it('tidak berhalusinasi pada data acak', () => {
    const r = rng(9);
    const X = Array.from({ length: 5000 }, () => [r(), r(), r()]);
    const y = X.map(() => (r() < 0.4 ? 1 : 0));
    const m = trainGbdt(X.slice(0, 3500), y.slice(0, 3500), { rounds: 60 });
    const a = auc(X.slice(3500).map((x) => predictGbdt(m, x)), y.slice(3500));
    expect(a).toBeGreaterThan(0.44);
    expect(a).toBeLessThan(0.56);
  });
});
