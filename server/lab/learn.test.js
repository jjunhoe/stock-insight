import test from 'node:test';
import assert from 'node:assert/strict';
import { contributions, predict, rng, train } from './gbdt.js';
import { inputs, score } from './learn.js';

const bars = (n, seed) => {
  const r = rng(seed);
  let p = 100;
  return Array.from({ length: n }, (_, i) => {
    const open = p * (1 + (r() - 0.5) * 0.01);
    p = open * (1 + (r() - 0.5) * 0.05);
    return { day: 20200101 + i, open, close: p, high: Math.max(open, p) * 1.01, low: Math.min(open, p) * 0.99, volume: 1000 + r() * 1000 };
  });
};

test('입력값은 미래를 보지 않는다: 뒤를 잘라도 같다', () => {
  const c = bars(400, 1);
  const full = inputs(c);
  const cut = inputs(c.slice(0, 320));
  full.forEach((col, f) => {
    for (const i of [80, 260, 319]) assert.ok(Object.is(col[i] ?? null, cut[f][i] ?? null) || Math.abs(col[i] - cut[f][i]) < 1e-9, `항목 ${f} 봉 ${i}`);
  });
});
test('나무 모델: 있는 규칙은 배우고, 없는 규칙은 지어내지 않는다', () => {
  const N = 20000;
  const r = rng(3);
  const cols = Array.from({ length: 4 }, () => Uint8Array.from({ length: N }, () => Math.floor(r() * 64)));
  const y = Float32Array.from({ length: N }, (_, i) => (cols[1][i] > 40 ? 0.2 : -0.1) + (r() - 0.5));
  const noise = Float32Array.from({ length: N }, () => r() - 0.5);
  const rows = Int32Array.from({ length: N / 2 }, (_, i) => i);
  const gap = (model) => {
    let hi = [0, 0];
    let lo = [0, 0];
    for (let i = N / 2; i < N; i++) {
      const g = cols[1][i] > 40 ? hi : lo;
      g[0] += predict(model, cols, i);
      g[1]++;
    }
    return hi[0] / hi[1] - lo[0] / lo[1];
  };
  const m = train(cols, y, rows, { minLeaf: 200 });
  assert.ok(Math.abs(gap(m) - 0.3) < 0.06, String(gap(m)));
  assert.ok(Math.abs(gap(train(cols, noise, rows, { minLeaf: 200 }))) < 0.04);
  const why = contributions(m, cols, 5);
  assert.equal(why.indexOf(Math.max(...why.map(Math.abs))) === 1 || why.map(Math.abs).indexOf(Math.max(...why.map(Math.abs))) === 1, true);
});
test('성적표: 아무렇게나 매긴 점수의 초과 수익은 비용만큼 마이너스다', () => {
  const D = 600;
  const K = 100;
  const r = rng(9);
  const days = Array.from({ length: D }, (_, d) => (2021 + Math.floor(d / 150)) * 10000 + (1 + Math.floor((d % 150) / 13)) * 100 + 1 + ((d % 150) % 13));
  const N = D * K;
  const start = Int32Array.from({ length: D + 1 }, (_, d) => d * K);
  const byDay = Int32Array.from({ length: N }, (_, i) => i);
  const ret = Float32Array.from({ length: N }, () => (r() - 0.5) * 0.1);
  const mean = Float64Array.from({ length: D }, (_, d) => ret.subarray(d * K, d * K + K).reduce((a, b) => a + b, 0) / K);
  const pred = Float32Array.from({ length: N }, () => r());
  const bad = score({ days, start, byDay, pred, ret, mean, cost: 0.01, horizon: 5 });
  assert.ok(Math.abs(bad.confirm.edge + 0.01) < 0.004, String(bad.confirm.edge));
  const good = score({ days, start, byDay, pred: ret, ret, mean, cost: 0.01, horizon: 5 });
  assert.ok(good.confirm.edge > 0.03 && good.tenth[0] > 0.03 && good.tenth[9] < -0.03);
});
