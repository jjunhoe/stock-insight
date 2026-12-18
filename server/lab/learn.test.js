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

// ── 가격 안내 ──
const { bandLabels, bandPrices, simTrade, roundBand, BUY_DAYS } = await import('./learn.js');
const bar = (o, h, l, c) => ({ open: o, high: h, low: l, close: c });
test('가격 안내 정답은 뒤의 봉만 보고, 끝이 모자라면 비운다', () => {
  const c = [bar(100, 100, 100, 100), bar(100, 104, 97, 101), bar(101, 103, 95, 99), bar(99, 110, 98, 108), bar(108, 109, 90, 92), bar(92, 93, 91, 92)];
  const [dip, rise, drop] = bandLabels(c, 0, 0.01, 5);
  assert.deepEqual([dip, rise, drop].map((v) => Math.round(v * 10) / 10), [-5, 10, -10]); // 매수 대기 2일 최저 95, 5일 최고 110, 5일 최저 90
  assert.equal(BUY_DAYS[5], 2);
  assert.ok(bandLabels(c, 1, 0.01, 5).every(Number.isNaN));
  assert.ok(bandLabels(c, 0, 0, 5).every(Number.isNaN));
});
test('가격은 항상 손절가 < 매수가 < 매도가 순서다', () => {
  const r = rng(3);
  for (let k = 0; k < 2000; k++) {
    const close = 500 + r() * 300000;
    const b = roundBand('kr', bandPrices(close, 0.005 + r() * 0.08, { dip: (r() - 0.7) * 6, rise: (r() - 0.3) * 8, drop: (r() - 0.8) * 8 }));
    assert.ok(b.stop < b.buy && b.buy < close && b.buy < b.sell, JSON.stringify({ close, ...b }));
  }
  assert.deepEqual(roundBand('kr', { buy: 12347, sell: 12341, stop: 1999.5 }), { buy: 12340, sell: 12350, stop: 1999 });
});
test('가격대로 주문했다면: 안 사짐, 익절, 손절, 기간 만료, 불리한 쪽으로 치기', () => {
  const run = (rows, o) => {
    const [O, H, L, C] = [0, 1, 2, 3].map((k) => Float32Array.from(rows, (x) => x[k]));
    return simTrade(O, H, L, C, 0, rows.length, { buy: 95, sell: 105, stop: 90, w: 2, h: 3, ...o });
  };
  const flat = [100, 101, 99, 100];
  assert.equal(run([flat, flat, flat, flat, flat, flat]), null); // 매수가까지 안 내려옴
  assert.equal(run([flat, flat]), undefined); // 매수 대기일이 아직 안 끝남
  // 둘째 날 95 에 사고, 다음 날 105 에 판다
  assert.deepEqual(run([flat, [100, 100, 94, 96], [96, 106, 96, 104], flat, flat, flat]), { r: 105 / 95 - 1, exit: 'target', days: 1 });
  // 시가가 매수가보다 낮게 시작하면 시가에 산다. 산 날 매도가에 닿아도 팔지 않는다
  const gap = run([flat, [93, 106, 92, 100], [100, 101, 99, 100], [100, 101, 99, 100], [100, 102, 99, 101], flat]);
  assert.deepEqual([gap.exit, gap.days, Math.round(gap.r * 1e4)], ['time', 3, Math.round((101 / 93 - 1) * 1e4)]);
  // 같은 날 손절가와 매도가에 둘 다 닿으면 손절
  assert.equal(run([flat, [100, 100, 94, 96], [96, 106, 89, 100], flat, flat, flat]).exit, 'stop');
  // 손절가 아래에서 시작하면 그 시가에 판다
  assert.ok(Math.abs(run([flat, [100, 100, 94, 96], [85, 86, 84, 85], flat, flat, flat]).r - (85 / 95 - 1)) < 1e-6);
  // 산 뒤 결과가 나오기 전에 자료가 끝나면 모름
  assert.equal(run([flat, [100, 100, 94, 96], [96, 97, 95, 96]]), undefined);
});
