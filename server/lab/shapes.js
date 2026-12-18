// 이름 없는 차트 모양을 스스로 찾는다.  실행: npm run shapes -- kr | us   (생략 시 둘 다)
//
// 어떻게: 날마다 최근 56봉의 종가 흐름을 12개 점으로 줄이고 크기를 맞춘다(오른 폭이 아니라 "모양"만 남는다).
//        2018년까지의 모양을 비슷한 것끼리 48묶음으로 나눈다(정답을 보지 않는 묶기라 성적과 무관하게 정해진다).
//        그 뒤 모든 날을 가장 가까운 묶음에 넣고, 어떤 묶음에 "새로 들어간 날"을 신호로 삼아 규칙 검증과 같은 잣대로 잰다.
// 주의: 묶음 48개 × 기간 3개 × 방향 2개를 한꺼번에 재므로 우연히 좋아 보이는 것이 섞인다.
//       두 기간(~2022, 2023~) 모두 통과한 것만 믿는다. 우연히 둘 다 통과하는 것은 전체에서 0~1개 수준이다.
// 묶음 수·점 수·기간은 미리 고정했다. 성적을 보고 바꾸면 이 결과는 의미가 없어진다.
import '../env.js';
import { pathToFileURL } from 'node:url';
import { initDb, pool, q } from '../db.js';
import { rng } from './gbdt.js';
import { COST, HORIZONS, MIN_PEERS, SPLIT, eligible, scan, segments, summarizeHits, verdict } from './verify.js';
import { loadBars, loadCodes } from './volume.js';

export const K = 48;
export const POINTS = 12;
const STEP = 5;
export const SPAN = (POINTS - 1) * STEP; // 55봉 전부터 오늘까지
const FIT_BEFORE = 20190101;
const SAMPLE = 300_000;
const ROUNDS = 25;

// i 번째 봉까지만 보고 만든 모양. 값이 모자라거나 전혀 움직이지 않았으면 null
export function shapeAt(c, i, out = new Float32Array(POINTS)) {
  if (i < SPAN) return null;
  let mean = 0;
  for (let k = 0; k < POINTS; k++) {
    const v = Math.log(c[i - SPAN + k * STEP].close / c[i].close);
    out[k] = v;
    mean += v;
  }
  mean /= POINTS;
  let ss = 0;
  for (let k = 0; k < POINTS; k++) {
    out[k] -= mean;
    ss += out[k] * out[k];
  }
  const sd = Math.sqrt(ss / POINTS);
  if (!(sd > 1e-6)) return null;
  for (let k = 0; k < POINTS; k++) out[k] /= sd;
  return out;
}
export function nearest(centers, v) {
  let best = 0;
  let bestD = Infinity;
  for (let k = 0; k < centers.length; k++) {
    const m = centers[k];
    let d = 0;
    for (let j = 0; j < POINTS; j++) d += (m[j] - v[j]) ** 2;
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  }
  return best;
}
// 묶기(k-평균). 씨앗이 같으면 결과가 같다. 묶음은 "시작보다 끝이 얼마나 높은가" 순으로 번호를 매긴다
export function fit(vectors, k = K, seed = 11) {
  const rand = rng(seed);
  const n = vectors.length;
  let centers = Array.from({ length: k }, () => Float32Array.from(vectors[Math.floor(rand() * n)]));
  const own = new Int32Array(n);
  for (let r = 0; r < ROUNDS; r++) {
    const sum = Array.from({ length: k }, () => new Float64Array(POINTS));
    const cnt = new Int32Array(k);
    for (let i = 0; i < n; i++) {
      const a = nearest(centers, vectors[i]);
      own[i] = a;
      cnt[a]++;
      for (let j = 0; j < POINTS; j++) sum[a][j] += vectors[i][j];
    }
    centers = centers.map((m, a) => (cnt[a] ? Float32Array.from(sum[a], (s) => s / cnt[a]) : Float32Array.from(vectors[Math.floor(rand() * n)])));
  }
  return centers.sort((a, b) => a[POINTS - 1] - a[0] - (b[POINTS - 1] - b[0]) || a[0] - b[0]);
}

// 한 구간의 봉마다 묶음 번호(없으면 -1)
export function assign(c, centers) {
  const v = new Float32Array(POINTS);
  return Int16Array.from(c, (_, i) => (shapeAt(c, i, v) ? nearest(centers, v) : -1));
}

let cache = {};
// 학습기·화면용: 저장된 묶음(없으면 null)
export async function loadShapes(market) {
  if (cache[market]) return cache[market];
  const rows = await q('SELECT id, points FROM shape_clusters WHERE market = ? ORDER BY id', [market]);
  if (rows.length !== K) return null;
  return (cache[market] = rows.map((r) => Float32Array.from(typeof r.points === 'string' ? JSON.parse(r.points) : r.points)));
}

export async function findShapes(market) {
  const t0 = Date.now();
  const codes = await loadCodes(market);
  if (!codes.length) throw new Error(`${market} 시세가 없습니다. 먼저 npm run prices, npm run volumes`);
  // 1) 2018년까지의 모양에서 고르게 뽑아 묶는다
  const rand = rng(5);
  const sample = [];
  let seen = 0;
  for (const code of codes) {
    for (const c of segments(await loadBars(market, code), market)) {
      const { ok } = eligible(c, market);
      for (let i = SPAN; i < c.length && c[i].day < FIT_BEFORE; i++) {
        if (!ok[i]) continue;
        const v = shapeAt(c, i);
        if (!v) continue;
        seen++;
        if (sample.length < SAMPLE) sample.push(v);
        else {
          const j = Math.floor(rand() * seen);
          if (j < SAMPLE) sample[j] = v;
        }
      }
    }
  }
  if (sample.length < K * 200) throw new Error(`${market} 2018년까지의 자료가 모자랍니다(${sample.length}개)`);
  const centers = fit(sample);
  console.log(`[${market}] 모양 ${seen.toLocaleString()}개 가운데 ${sample.length.toLocaleString()}개로 ${K}묶음 · ${Math.round((Date.now() - t0) / 1000)}초`);

  // 2) 모든 날을 묶음에 넣고, 묶음에 새로 들어간 날의 성적을 잰다
  const base = HORIZONS.map(() => new Map());
  const hits = centers.map(() => HORIZONS.map(() => []));
  const count = new Float64Array(K);
  for (const code of codes) {
    for (const c of segments(await loadBars(market, code), market)) {
      scan(c, market, [], (x, day, r) => {
        const g = base[x].get(day);
        if (g) {
          g.s += r;
          g.n++;
        } else base[x].set(day, { s: r, n: 1 });
      });
      const { ok, canBuy, ret } = eligible(c, market);
      const own = assign(c, centers);
      for (let i = SPAN; i < c.length; i++) {
        if (!ok[i] || own[i] < 0) continue;
        count[own[i]]++;
        if (own[i] === own[i - 1] || !canBuy(i)) continue;
        HORIZONS.forEach((h, x) => {
          const r = ret(i, h);
          if (r != null) hits[own[i]][x].push({ day: c[i].day, r });
        });
      }
    }
  }
  const total = count.reduce((a, b) => a + b, 0);
  const rows = centers.map((m, id) => {
    const results = {};
    HORIZONS.forEach((horizon, x) => {
      const baseOf = (day) => {
        const g = base[x].get(day);
        return g && g.n >= MIN_PEERS ? g.s / g.n : null;
      };
      results[horizon] = Object.fromEntries(
        ['up', 'down'].map((dir) => {
          const [select, confirm] = [true, false].map((early) => summarizeHits(hits[id][x].filter((h) => h.day < SPLIT === early), baseOf, { dir, cost: COST[market], horizon }));
          return [dir, { select, confirm, verdict: verdict(select, confirm) }];
        }),
      );
    });
    return [market, id, JSON.stringify(Array.from(m, (v) => Math.round(v * 1000) / 1000)), count[id] / total, JSON.stringify(results), new Date()];
  });
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM shape_clusters WHERE market = ?', [market]);
    await conn.query('INSERT INTO shape_clusters (market, id, points, share, results, run_at) VALUES ?', [rows]);
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
  delete cache[market];
  const pass = rows.flatMap((r) => Object.entries(JSON.parse(r[4])).flatMap(([h, d]) => ['up', 'down'].filter((dir) => d[dir].verdict === 'pass').map((dir) => `${r[1]}번 ${h}일 ${dir === 'up' ? '매수' : '회피'}`)));
  console.log(`[${market}] 두 기간 모두 통과한 모양 ${pass.length}개${pass.length ? `: ${pass.join(', ')}` : ''} · ${Math.round((Date.now() - t0) / 1000)}초`);
}

// 화면용
export async function shapeResults(market) {
  const rows = await q('SELECT id, points, share, results, run_at AS runAt FROM shape_clusters WHERE market = ? ORDER BY id', [market]);
  const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  return { k: K, span: SPAN + 1, tests: K * HORIZONS.length * 2, runAt: rows[0]?.runAt || null, items: rows.map((r) => ({ id: r.id, points: parse(r.points), share: r.share, results: parse(r.results) })) };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const markets = process.argv[2] ? [process.argv[2]] : ['kr', 'us'];
  if (markets.some((m) => !['kr', 'us'].includes(m))) {
    console.error('시장은 kr 또는 us 입니다');
    process.exit(1);
  }
  await initDb();
  for (const m of markets) await findShapes(m);
  await pool.end();
}
