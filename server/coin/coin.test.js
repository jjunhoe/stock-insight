import test from 'node:test';
import assert from 'node:assert/strict';
import { STEP, toCols, toRow } from './bars.js';
import { COST, H, NAMES, SL, TP, WARM, binOf, btcContext, edgesOf, features, trade, usable } from './features.js';
import { summarize, verdict, walk } from './learn.js';
import { rng } from '../lab/gbdt.js';

// 씨앗이 같은 난수로 만든 가짜 15분봉
function fake(n, seed, t0 = Date.UTC(2022, 0, 1)) {
  const r = rng(seed);
  const flat = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o * (1 + (r() - 0.5) * 0.01);
    const v = 100 + r() * 900;
    flat.push(t0 + i * STEP, o, Math.max(o, c) * (1 + r() * 0.002), Math.min(o, c) * (1 - r() * 0.002), c, v, v * r());
    p = c;
  }
  return toCols('X', Float64Array.from(flat));
}
const cut = (b, n) => toCols(b.sym, Float64Array.from({ length: n * 7 }, (_, k) => [b.t, b.o, b.h, b.l, b.c, b.v, b.tb][k % 7][Math.floor(k / 7)]));
// 값을 직접 정한 봉
const bars = (rows) => toCols('X', Float64Array.from(rows.flatMap(([o, h, l, c], i) => [i * STEP, o, h, l, c, 1, 0.5])));

test('입력은 그 봉까지만 본다: 뒤를 잘라도 값이 같다', () => {
  const b = fake(1400, 3);
  const btc = fake(1400, 4);
  const full = features(b, btcContext(btc));
  assert.equal(full.cols.length, NAMES.length);
  for (const n of [WARM + 1, 900, 1399]) {
    const part = features(cut(b, n), btcContext(cut(btc, n)));
    for (const i of [WARM, n - 1]) {
      full.cols.forEach((col, f) => assert.ok(Number.isFinite(col[i]) && Math.abs(col[i] - part.cols[f][i]) < 1e-5, `${NAMES[f]} @${i}/${n}: ${col[i]} ≠ ${part.cols[f][i]}`));
      assert.equal(full.a[i], part.a[i]);
    }
  }
  assert.ok(Number.isNaN(full.cols[0][WARM - 1]));
  assert.equal(usable(b, WARM - 1), false);
  assert.equal(usable(b, WARM), true);
  assert.equal(usable(b, b.n - H), false); // 뒤 4시간이 없으면 정답을 못 만든다
});
test('거래 한 번: 익절·손절·만료, 겹치면 손절, 갭은 시가', () => {
  const a = 0.01; // 익절 +3%, 손절 -2%
  const flat = (n) => Array.from({ length: n }, () => [100, 100.5, 99.5, 100]);
  const run = (after, side) => trade(bars([[100, 100, 100, 100], ...after, ...flat(H)]), 0, a, side);
  let x = run([[100, 101, 99, 100], [100, 103.5, 99, 103]], 1);
  assert.deepEqual([x.exit, x.bars], ['target', 2]);
  assert.ok(Math.abs(x.r - (TP * a - COST)) < 1e-9);
  x = run([[100, 101, 97.5, 98]], 1);
  assert.ok(x.exit === 'stop' && Math.abs(x.r - (-SL * a - COST)) < 1e-9);
  assert.equal(run([[100, 104, 97, 100]], 1).exit, 'stop'); // 같은 봉에서 겹치면 손절
  x = run([[100, 101, 99, 100], [95, 96, 94, 95]], 1); // 손절선 아래에서 열림 → 그 시가
  assert.ok(x.exit === 'stop' && Math.abs(x.r - (-0.05 - COST)) < 1e-9);
  x = run([[100, 101, 96.5, 97]], -1); // 숏: 내려가면 익절
  assert.ok(x.exit === 'target' && Math.abs(x.r - (TP * a - COST)) < 1e-9);
  assert.equal(run([[100, 102.5, 99, 102]], -1).exit, 'stop');
  x = run([], 1);
  assert.deepEqual([x.exit, x.bars], ['time', H]);
  assert.ok(Math.abs(x.r + COST) < 1e-9);
  assert.equal(trade(bars(flat(H)), 0, a, 1), null); // 뒤가 모자라면 거래 없음
});
test('들고 있는 동안에는 새로 들어가지 않는다', () => {
  const b = bars(Array.from({ length: 60 }, () => [100, 100.5, 99.5, 100]));
  const a = new Float64Array(60).fill(0.01);
  const list = Array.from({ length: 40 }, (_, i) => i);
  const got = walk(b, a, list, () => ({ long: 1, short: 0 }));
  assert.deepEqual(got.map((x) => x.t / STEP), [0, 16, 32]);
  assert.ok(got.every((x) => x.side === 1 && x.exit === 'time'));
  assert.equal(walk(b, a, list, () => ({ long: -1, short: -0.1 })).length, 0);
  assert.equal(walk(b, a, list, (i) => (i === 5 ? { long: 0, short: 2 } : null))[0].side, -1);
});
test('성적: 같은 날 거래는 한 덩어리로 t 를 잰다', () => {
  const day = 86_400_000;
  const mk = (d, r) => ({ t: d * day, r, exit: r > 0 ? 'target' : 'stop', bars: 4 });
  // 하루에 몰린 100번은 t 를 못 낸다
  assert.equal(summarize(Array.from({ length: 100 }, () => mk(1, 0.01))).t, null);
  const good = Array.from({ length: 300 }, (_, i) => mk(i, i % 3 ? 0.01 : -0.005));
  const s = summarize(good);
  assert.ok(s.n === 300 && s.days === 300 && s.t > 2 && Math.abs(s.win - 2 / 3) < 1e-9 && Math.abs(s.exits.target - 2 / 3) < 1e-9);
  assert.equal(verdict(s, s), 'pass');
  assert.equal(verdict(s, summarize(good.slice(0, 100))), 'few');
  const bad = summarize(good.map((x) => ({ ...x, r: -x.r })));
  assert.equal(verdict(bad, bad), 'bad');
  assert.equal(verdict(s, bad), 'weak');
});
test('칸 나누기와 응답 변환', () => {
  const e = edgesOf(Float32Array.from({ length: 6400 }, (_, i) => i));
  assert.equal(e.length, 63);
  assert.deepEqual([binOf(e, -5), binOf(e, 3200.5), binOf(e, 1e9)], [0, 32, 63]);
  assert.deepEqual(toRow([900000, '1.5', '2', '1', '1.8', '10', 1799999, '0', 3, '4', '0', '0']), [900000, 1.5, 2, 1, 1.8, 10, 4]);
});
