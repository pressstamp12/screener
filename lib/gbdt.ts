/**
 * Gradient Boosted Decision Trees untuk klasifikasi biner (log-loss),
 * cukup ringan untuk dilatih di browser HP.
 *
 * - Fitur di-bin (≤ 32 kuantil) supaya pencarian split cepat.
 * - Pohon kecil (kedalaman 3), shrinkage, min sampel per daun, regularisasi L2 (lambda).
 * - Disimpan sebagai JSON (threshold dalam nilai asli) → prediksi bisa di server juga.
 */

export interface TreeNode {
  f: number; // indeks fitur (-1 = daun)
  t: number; // threshold nilai asli: ke kiri jika x[f] <= t
  l: number; // indeks anak kiri
  r: number; // indeks anak kanan
  v: number; // nilai daun (log-odds)
}

export interface GbdtModel {
  kind: 'gbdt';
  base: number; // log-odds awal
  lr: number;
  trees: TreeNode[][];
}

export interface GbdtOptions {
  rounds?: number;
  depth?: number;
  lr?: number;
  minLeaf?: number;
  lambda?: number;
  bins?: number;
  subsample?: number;
}

const sigmoid = (v: number) => 1 / (1 + Math.exp(-v));

function quantileEdges(values: number[], bins: number): number[] {
  const s = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  const edges: number[] = [];
  for (let k = 1; k < bins; k++) {
    const v = s[Math.floor((k / bins) * (s.length - 1))];
    if (edges.length === 0 || v > edges[edges.length - 1]) edges.push(v);
  }
  return edges; // bin i = jumlah edge yang < x  (x <= edges[i] → bin i)
}

function binOf(x: number, edges: number[]): number {
  let lo = 0;
  let hi = edges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (x <= edges[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export function trainGbdt(X: number[][], y: number[], opts: GbdtOptions = {}): GbdtModel {
  const { rounds = 120, depth = 3, lr = 0.08, minLeaf = 60, lambda = 5, bins = 32, subsample = 0.8 } = opts;
  const n = X.length;
  const k = X[0].length;
  const edges: number[][] = [];
  const B: Uint8Array[] = [];
  for (let j = 0; j < k; j++) {
    const col = X.map((x) => x[j]);
    const e = quantileEdges(col, bins);
    edges.push(e);
    const b = new Uint8Array(n);
    for (let i = 0; i < n; i++) b[i] = binOf(col[i], e);
    B.push(b);
  }
  const pos = y.reduce((a, v) => a + v, 0) / n;
  const base = Math.log(Math.max(1e-6, pos) / Math.max(1e-6, 1 - pos));
  const F = new Float64Array(n).fill(base);
  const g = new Float64Array(n);
  const h = new Float64Array(n);
  const trees: TreeNode[][] = [];
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };

  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < n; i++) {
      const p = sigmoid(F[i]);
      g[i] = p - y[i];
      h[i] = Math.max(1e-6, p * (1 - p));
    }
    let idx: number[] = [];
    for (let i = 0; i < n; i++) if (rand() < subsample) idx.push(i);
    if (idx.length < minLeaf * 2) idx = Array.from({ length: n }, (_, i) => i);

    const nodes: TreeNode[] = [];
    const leafOf = new Int32Array(n).fill(-1);

    const build = (rows: number[], d: number): number => {
      let G = 0;
      let H = 0;
      for (const i of rows) {
        G += g[i];
        H += h[i];
      }
      const id = nodes.length;
      nodes.push({ f: -1, t: 0, l: -1, r: -1, v: -G / (H + lambda) });
      if (d >= depth || rows.length < minLeaf * 2) {
        for (const i of rows) leafOf[i] = id;
        return id;
      }
      const parentScore = (G * G) / (H + lambda);
      let best = { gain: 1e-9, f: -1, bin: -1 };
      const hg = new Float64Array(bins + 1);
      const hh = new Float64Array(bins + 1);
      const hc = new Int32Array(bins + 1);
      for (let j = 0; j < k; j++) {
        hg.fill(0);
        hh.fill(0);
        hc.fill(0);
        const bj = B[j];
        for (const i of rows) {
          const b = bj[i];
          hg[b] += g[i];
          hh[b] += h[i];
          hc[b]++;
        }
        let gl = 0;
        let hl = 0;
        let cl = 0;
        const nb = edges[j].length;
        for (let b = 0; b < nb; b++) {
          gl += hg[b];
          hl += hh[b];
          cl += hc[b];
          const cr = rows.length - cl;
          if (cl < minLeaf || cr < minLeaf) continue;
          const gr = G - gl;
          const hr = H - hl;
          const gain = (gl * gl) / (hl + lambda) + (gr * gr) / (hr + lambda) - parentScore;
          if (gain > best.gain) best = { gain, f: j, bin: b };
        }
      }
      if (best.f < 0) {
        for (const i of rows) leafOf[i] = id;
        return id;
      }
      const L: number[] = [];
      const R: number[] = [];
      const bj = B[best.f];
      for (const i of rows) (bj[i] <= best.bin ? L : R).push(i);
      nodes[id].f = best.f;
      nodes[id].t = edges[best.f][best.bin];
      nodes[id].l = build(L, d + 1);
      nodes[id].r = build(R, d + 1);
      return id;
    };
    build(idx, 0);
    // perbarui prediksi untuk SEMUA baris (termasuk yang tidak tersampel)
    for (let i = 0; i < n; i++) F[i] += lr * nodes[walk(nodes, X[i])].v;
    trees.push(nodes);
  }
  return { kind: 'gbdt', base, lr, trees };
}

function walk(nodes: TreeNode[], x: number[]): number {
  let id = 0;
  while (nodes[id].f >= 0) id = x[nodes[id].f] <= nodes[id].t ? nodes[id].l : nodes[id].r;
  return id;
}

export function predictGbdt(m: GbdtModel, x: number[]): number {
  let s = m.base;
  for (const t of m.trees) s += m.lr * t[walk(t, x)].v;
  return sigmoid(s);
}

/** Pentingnya fitur ≈ seberapa sering dipakai untuk split (untuk penjelasan). */
export function gbdtImportance(m: GbdtModel, k: number): number[] {
  const imp = new Array(k).fill(0);
  for (const t of m.trees) for (const n of t) if (n.f >= 0) imp[n.f]++;
  return imp;
}
