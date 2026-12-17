// 작은 그래디언트 부스팅 나무(회귀). 항목은 이미 0~63 칸으로 나뉜 Uint8Array, 정답은 Float32Array.
// 외부 패키지 없이 돌고, 학습 중 검증 자료를 들여다보며 고르는 값이 없다(설정 고정).
export const PARAMS = { trees: 150, depth: 5, rate: 0.05, minLeaf: 1000, rows: 0.3, cols: 0.5, l2: 100, seed: 7 };
const BINS = 64;

export function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// cols: 항목별 Uint8Array, y: 정답, rows: 학습에 쓸 행 번호(Int32Array)
export function train(cols, y, rows, opt = {}) {
  const p = { ...PARAMS, ...opt };
  const rand = rng(p.seed);
  const N = rows.length;
  const pred = new Float32Array(N);
  let base = 0;
  for (let i = 0; i < N; i++) base += y[rows[i]];
  base /= N || 1;
  pred.fill(base);
  const trees = [];
  const sample = new Int32Array(Math.ceil(N * p.rows) + 1);
  const res = new Float32Array(sample.length);
  for (let t = 0; t < p.trees; t++) {
    let m = 0;
    for (let i = 0; i < N && m < sample.length; i++) if (rand() < p.rows) {
      sample[m] = rows[i];
      res[m++] = y[rows[i]] - pred[i];
    }
    const use = cols.map((_, f) => f).filter(() => rand() < p.cols);
    const tree = grow(cols, sample, res, m, use, p);
    trees.push(tree);
    for (let i = 0; i < N; i++) pred[i] += leaf(tree, cols, rows[i]);
  }
  return { base, trees };
}

function grow(cols, sample, res, m, use, p) {
  // 마디: feat(-1 이면 잎), bin(이하 왼쪽), left, right, value
  const tree = { feat: [], bin: [], left: [], right: [], value: [] };
  const idx = new Int32Array(m);
  for (let i = 0; i < m; i++) idx[i] = i;
  const tmp = new Int32Array(m);
  const add = (from, to) => {
    let s = 0;
    for (let i = from; i < to; i++) s += res[idx[i]];
    const id = tree.feat.length;
    tree.feat.push(-1);
    tree.bin.push(0);
    tree.left.push(-1);
    tree.right.push(-1);
    tree.value.push((p.rate * s) / (to - from + p.l2));
    return { id, from, to, s };
  };
  const sum = new Float64Array(BINS);
  const cnt = new Int32Array(BINS);
  const split = (nd, depth) => {
    const n = nd.to - nd.from;
    if (depth >= p.depth || n < p.minLeaf * 2) return;
    const own = (nd.s * nd.s) / (n + p.l2);
    let best = 1e-9;
    let bf = -1;
    let bb = 0;
    for (const f of use) {
      const col = cols[f];
      sum.fill(0);
      cnt.fill(0);
      for (let i = nd.from; i < nd.to; i++) {
        const k = idx[i];
        const b = col[sample[k]];
        sum[b] += res[k];
        cnt[b]++;
      }
      let ls = 0;
      let ln = 0;
      for (let b = 0; b < BINS - 1; b++) {
        ls += sum[b];
        ln += cnt[b];
        if (!cnt[b] || ln < p.minLeaf) continue;
        if (n - ln < p.minLeaf) break;
        const rs = nd.s - ls;
        const gain = (ls * ls) / (ln + p.l2) + (rs * rs) / (n - ln + p.l2) - own;
        if (gain > best) {
          best = gain;
          bf = f;
          bb = b;
        }
      }
    }
    if (bf < 0) return;
    const col = cols[bf];
    let a = nd.from;
    let z = 0;
    for (let i = nd.from; i < nd.to; i++) {
      const k = idx[i];
      if (col[sample[k]] <= bb) idx[a++] = k;
      else tmp[z++] = k;
    }
    for (let i = 0; i < z; i++) idx[a + i] = tmp[i];
    const L = add(nd.from, a);
    const R = add(a, nd.to);
    tree.feat[nd.id] = bf;
    tree.bin[nd.id] = bb;
    tree.left[nd.id] = L.id;
    tree.right[nd.id] = R.id;
    split(L, depth + 1);
    split(R, depth + 1);
  };
  split(add(0, m), 0);
  return tree;
}

function leaf(t, cols, row) {
  let i = 0;
  while (t.feat[i] >= 0) i = cols[t.feat[i]][row] <= t.bin[i] ? t.left[i] : t.right[i];
  return t.value[i];
}
export function predict(model, cols, row) {
  let s = model.base;
  for (const t of model.trees) s += leaf(t, cols, row);
  return s;
}
// 점수에 각 항목이 보탠 몫: 나무를 내려가며 값이 바뀐 만큼을 그 갈림길의 항목에 준다
export function contributions(model, cols, row) {
  const out = new Float64Array(cols.length);
  for (const t of model.trees) {
    for (let i = 0; t.feat[i] >= 0; ) {
      const j = cols[t.feat[i]][row] <= t.bin[i] ? t.left[i] : t.right[i];
      out[t.feat[i]] += t.value[j] - t.value[i];
      i = j;
    }
  }
  return out;
}
