import test from 'node:test';
import assert from 'node:assert/strict';
import { findFactors } from './volume.js';
import { rng } from './gbdt.js';

// 가격만 고쳐지고 거래량은 옛날 그대로인 종목: 배수 f(i) = 실제 거래대금 / (고친 종가 × 거래량)
const make = (n, f, seed = 1) => {
  const r = rng(seed);
  const bars = Array.from({ length: n }, (_, i) => ({ day: 10000000 + i, c: 50 + r() * 10, v: 1000 + Math.floor(r() * 9000) }));
  let calls = 0;
  const page = async (from, to) => {
    calls++;
    return bars.filter((b) => b.day >= from && b.day <= to).slice(-100).map((b) => [b.day, b.c * b.v * f(b.day - 10000000) * (0.97 + r() * 0.06)]);
  };
  return { bars, page, calls: () => calls };
};
test('분할·병합이 없으면 한 번만 묻고 1배', async () => {
  const m = make(2500, () => 1);
  assert.deepEqual(await findFactors(m.bars, m.page), [{ from: 10000000, f: 1 }]);
  assert.equal(m.calls(), 1);
});
test('병합과 분할이 여러 번 있어도 날짜와 배수를 찾는다', async () => {
  const f = (i) => (i < 40 ? 0.01 : i < 1200 ? 0.05 : i < 2000 ? 50 : 1);
  const m = make(2500, f);
  const out = await findFactors(m.bars, m.page);
  const got = (i) => out.filter((x) => x.from <= 10000000 + i).at(-1).f;
  for (const i of [0, 39, 40, 41, 700, 1199, 1200, 1999, 2000, 2499]) assert.ok(Math.abs(got(i) / f(i) - 1) < 0.1, `${i}: ${got(i)} / ${f(i)}`);
  assert.ok(m.calls() < 30, String(m.calls()));
});
test('짧은 종목과 자료 없는 종목', async () => {
  const m = make(80, (i) => (i < 30 ? 10 : 1));
  const out = await findFactors(m.bars, m.page);
  assert.equal(out.at(-1).from, 10000030);
  assert.equal(await findFactors(m.bars, async () => []), null);
});
test('거래량 0인 날과 공식 자료가 빠진 구간이 있어도 배수가 빈 값이 되지 않는다', async () => {
  const m = make(300, (i) => (i < 200 ? 20 : 1));
  for (let i = 0; i < 12; i++) m.bars[i].v = 0;
  const page = async (from, to) => (await m.page(from, to)).map(([d, a]) => [d, d < 10000012 ? 500 : a]).filter(([d]) => d < 10000080 || d > 10000096);
  const out = await findFactors(m.bars, page);
  assert.ok(out.every((x) => Number.isFinite(x.f)));
  assert.ok(Math.abs(out[0].f / 20 - 1) < 0.1);
  assert.equal(out.at(-1).f, 1);
});
