import test from 'node:test';
import assert from 'node:assert/strict';
import { POINTS, SPAN, assign, fit, nearest, shapeAt } from './shapes.js';
import { rng } from './gbdt.js';

const bars = (f, n = 200) => Array.from({ length: n }, (_, i) => ({ close: f(i) }));
test('모양은 크기와 무관하고, 그날까지만 본다', () => {
  const r = rng(1);
  const path = Array.from({ length: 200 }, () => r());
  let p = 100;
  const a = bars((i) => (p *= 1 + (path[i] - 0.5) * 0.04));
  const b = a.map((x) => ({ close: x.close * 37 })); // 값이 37배여도 같은 모양
  assert.deepEqual(Array.from(shapeAt(a, 150)), Array.from(shapeAt(b, 150)));
  assert.deepEqual(Array.from(shapeAt(a.slice(0, 151), 150)), Array.from(shapeAt(a, 150))); // 뒤를 잘라도 같다
  assert.equal(shapeAt(a, SPAN - 1), null);
  assert.equal(shapeAt(bars(() => 100), 150), null); // 전혀 안 움직이면 모양이 없다
  const v = shapeAt(a, 150);
  assert.ok(Math.abs(v.reduce((s, x) => s + x, 0)) < 1e-4 && Math.abs(v.reduce((s, x) => s + x * x, 0) / POINTS - 1) < 1e-4);
});
test('묶기: 뚜렷이 다른 모양은 다른 묶음에 들어가고, 번호는 오른 정도 순이다', () => {
  const r = rng(2);
  const make = (kind) => {
    const c = bars((i) => (kind === 'up' ? 100 + i : kind === 'down' ? 400 - i : 200 + 40 * Math.sin((i / SPAN) * Math.PI)) * (1 + (r() - 0.5) * 0.004));
    return shapeAt(c, SPAN + Math.floor(r() * 5));
  };
  const kinds = ['up', 'down', 'hill'];
  const vectors = Array.from({ length: 600 }, (_, i) => make(kinds[i % 3]));
  const centers = fit(vectors, 6, 4); // 처음 자리를 아무 데나 잡으므로 묶음을 넉넉히 준다
  const of = (kind) => Array.from({ length: 30 }, () => nearest(centers, make(kind)));
  const [up, down, hill] = kinds.map(of);
  // 서로 겹치지 않고, 번호는 내림 < 언덕 < 오름
  assert.ok(Math.max(...down) < Math.min(...hill) && Math.max(...hill) < Math.min(...up), JSON.stringify([down, hill, up].map((x) => [...new Set(x)])));
  const own = assign(bars((i) => 100 + i, 120), centers);
  assert.equal(own[SPAN - 1], -1);
  assert.ok(up.includes(own[119]));
});
