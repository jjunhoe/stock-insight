import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_RULES, FEATURES, checkSpec, findSignals } from './rules.js';
import { scan, segments, summarizeHits, HORIZONS } from './verify.js';

// 씨앗이 같은 난수로 만든 가짜 시세
function fake(n, seed = 1) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const c = [];
  let p = 10000;
  let day = Date.UTC(2016, 0, 4);
  for (let i = 0; i < n; i++, day += 86400_000) {
    const open = p * (1 + (rnd() - 0.5) * 0.02);
    const close = open * (1 + (rnd() - 0.5) * 0.06);
    c.push({
      day: Number(new Date(day).toISOString().slice(0, 10).replace(/-/g, '')),
      time: i,
      open,
      close,
      high: Math.max(open, close) * (1 + rnd() * 0.01),
      low: Math.min(open, close) * (1 - rnd() * 0.01),
      volume: 1e6 * (rnd() < 0.05 ? 4 : 1 + rnd()),
    });
    p = close;
  }
  return c;
}

test('미래를 보지 않는다: 뒤를 잘라도 그때까지의 신호가 같다', () => {
  const specs = [
    ...BASE_RULES.map((r) => r.spec),
    // 모든 항목을 한 번씩, ago·within 과 함께
    ...Object.keys(FEATURES).map((a) => ({ all: [{ cross: 'up', a, b: a.startsWith('ma') || a.startsWith('low') ? 'close' : 'ma5' }] })),
    ...['stochK', 'lowerTail', 'bbWidth', 'volRatio'].map((a) => ({ all: [{ a, op: '>', b: a === 'volRatio' ? 2 : 20, within: 5, ago: 2 }, { a: 'close', op: '>', b: 'prevHigh' }] })),
  ];
  specs.forEach(checkSpec);
  let total = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const c = fake(700, seed);
    const full = findSignals(c, specs);
    total += full.flat().length;
    for (const cut of [120, 333, 501, 640]) {
      const part = findSignals(c.slice(0, cut), specs);
      part.forEach((hits, k) => assert.deepEqual(hits, full[k].filter((i) => i < cut), `${JSON.stringify(specs[k])} @${cut}`));
    }
  }
  assert.ok(total > 300);
});

test('ago·within 은 과거 봉만 센다', () => {
  const c = fake(120);
  c.forEach((b, i) => (b.volume = i === 60 ? 9e6 : 1e6));
  const hit = (extra) => findSignals(c, [{ all: [{ a: 'volRatio', op: '>=', b: 5, ...extra }] }])[0];
  assert.deepEqual(hit({}), [60]);
  assert.deepEqual(hit({ ago: 3 }), [63]);
  assert.deepEqual(hit({ within: 10 }), [60]);
});

test('수익은 다음 날 시가에 사서 h일째 종가에 판 값이다', () => {
  const c = fake(200);
  const got = [];
  scan(c, 'kr', [{ all: [{ cross: 'up', a: 'close', b: 'ma20' }] }], () => {}, (s, x, day, r) => got.push({ x, day, r }));
  assert.ok(got.length);
  for (const g of got) {
    const i = c.findIndex((b) => b.day === g.day);
    assert.equal(g.r, c[i + HORIZONS[g.x]].close / c[i + 1].open - 1);
  }
});

test('기준과 똑같이 움직인 신호의 초과 수익은 비용만큼 마이너스다', () => {
  const hits = Array.from({ length: 24 }, (_, i) => ({ day: (2020 + Math.floor(i / 12)) * 10000 + ((i % 12) + 1) * 100 + 5, r: 0.03 }));
  const up = summarizeHits(hits, () => 0.03, { dir: 'up', cost: 0.004, horizon: 5 });
  assert.ok(Math.abs(up.edge + 0.004) < 1e-12);
  assert.ok(Math.abs(up.avgNet - 0.026) < 1e-12);
  const down = summarizeHits(hits, () => 0.05, { dir: 'down', cost: 0.004, horizon: 5 });
  assert.ok(Math.abs(down.edge - 0.016) < 1e-12);
});

test('반영 안 된 분할 자리에서 시세를 자른다', () => {
  const c = fake(300);
  for (let i = 150; i < 300; i++) for (const k of ['open', 'high', 'low', 'close']) c[i][k] /= 5;
  assert.deepEqual(segments(c, 'kr').map((s) => s.length), [150, 150]);
});

test('잘못된 규칙은 받지 않는다', () => {
  for (const bad of [null, {}, { all: [] }, { signal: 'x' }, { pattern: 'box', status: 'x' }, { all: [{ a: 'constructor', op: '>', b: 1 }] }, { all: [{ a: 'close', op: '==', b: 1 }] }, { all: [{ a: 'close', op: '>', b: 'nope' }] }, { all: [{ a: 'close', op: '>', b: 1, ago: -1 }] }])
    assert.throws(() => checkSpec(bad));
});

// ── 모양 패턴 ──
const { pivots, patterns } = await import('../../public/js/analysis.js');
// 꺾이는 점(봉 번호, 가격)을 이어 봉을 만든다. 하루 값 폭은 ±0.5%
const draw = (points) => {
  const c = [];
  for (let k = 1; k < points.length; k++) {
    const [i0, p0] = points[k - 1];
    const [i1, p1] = points[k];
    for (let i = i0 + (k > 1 ? 1 : 0); i <= i1; i++) {
      const p = p0 + ((p1 - p0) * (i - i0)) / (i1 - i0);
      c.push({ day: 20200101 + i, time: i, open: p, close: p, high: p * 1.005, low: p * 0.995, volume: 1e6 });
    }
  }
  return c;
};
const found = (c) => Object.fromEntries(patterns(c, pivots(c)).map((p) => [p.key, p.status]));
const breaks = (c, key, status) => findSignals(c, [{ pattern: key, status }])[0];
test('헤드앤숄더와 역헤드앤숄더: 목선을 넘는 날 신호가 한 번 뜬다', () => {
  const top = draw([[0, 100], [60, 100], [70, 120], [80, 108], [92, 135], [104, 108], [114, 121], [124, 110], [130, 100]]);
  assert.equal(found(top.slice(0, 124)).headShoulders, '형성 중');
  assert.equal(found(top).headShoulders, '목선 이탈');
  assert.equal(breaks(top, 'headShoulders', '목선 이탈').length, 1);
  const bottom = draw([[0, 100], [60, 100], [70, 82], [80, 92], [92, 70], [104, 92], [114, 81], [124, 91], [130, 100]]);
  assert.equal(found(bottom).invHeadShoulders, '목선 돌파');
  assert.equal(breaks(bottom, 'invHeadShoulders', '목선 돌파').length, 1);
  // 어깨가 머리보다 높으면 아니다
  assert.equal(found(draw([[0, 100], [60, 100], [70, 135], [80, 108], [92, 120], [104, 108], [114, 121], [124, 110], [130, 100]])).headShoulders, undefined);
});
test('깃발: 급등 뒤 얕게 쉬다가 넘으면 돌파, 깊게 빠지면 아니다', () => {
  const flag = draw([[0, 100], [70, 100], [80, 125], [92, 119], [95, 128]]);
  assert.equal(found(flag.slice(0, 92)).flag, '쉬어 가는 중');
  assert.equal(found(flag).flag, '상단 돌파');
  assert.equal(breaks(flag, 'flag', '상단 돌파').length, 1);
  assert.equal(found(draw([[0, 100], [70, 100], [80, 125], [92, 105], [95, 108]])).flag, undefined); // 깃대의 절반 넘게 내줌
  assert.equal(found(draw([[0, 100], [70, 100], [80, 108], [92, 106], [95, 110]])).flag, undefined); // 깃대가 15% 미만
});
test('컵앤핸들: 둥근 바닥 뒤 손잡이를 넘으면 돌파', () => {
  const cup = draw([[0, 90], [60, 90], [70, 120], [100, 92], [130, 119], [140, 113], [143, 114], [144, 124]]);
  assert.equal(found(cup.slice(0, 141)).cupHandle, '손잡이 형성 중');
  assert.equal(found(cup).cupHandle, '손잡이 돌파');
  assert.equal(breaks(cup, 'cupHandle', '손잡이 돌파').length, 1);
  assert.equal(found(draw([[0, 90], [60, 90], [70, 120], [100, 60], [130, 119], [140, 113], [143, 114], [144, 124]])).cupHandle, undefined); // 너무 깊은 컵
  assert.equal(found(draw([[0, 90], [60, 90], [70, 120], [100, 92], [130, 104], [140, 100], [144, 106]])).cupHandle, undefined); // 왼쪽 높이까지 못 돌아옴
});
