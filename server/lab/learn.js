// 단타(5거래일)·장투(60거래일) AI 를 학습한다.  실행: npm run train -- kr | us   (생략 시 둘 다)
//
// 무엇을 배우나: 어느 날의 차트 지표와 매매 규칙 신호(기본 규칙 + 영상에서 뽑은 규칙)를 보고,
//               앞으로 h거래일 동안 "같은 날 다른 종목보다" 잘 오를 순서를 매긴다.
// 어떻게 재나:   어떤 해의 점수는 그 전 해까지의 자료로만 배운 모델이 매긴다(2019년부터 해마다 다시 학습).
//               날마다 점수 상위 2% 를 다음 날 시가에 사서 h거래일째 종가에 판 성적을, 규칙 검증과 같은 기준으로 판정한다.
//               점수 하위 2% 는 하락 신호처럼 '피해서 얻은 몫'으로 따로 판정한다(avoid).
//               설정값은 미리 고정했다. 성적을 보고 설정을 바꿔 다시 돌리면 이 성적표는 의미가 없어진다.
// 마지막에 전체 자료로 한 번 더 배워 가장 최근 거래일의 종목별 점수를 저장한다.
import '../env.js';
import os from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { initDb, pool, q } from '../db.js';
import { FEATURES, checkSpec, findSignals } from './rules.js';
import { COST, MIN_PEERS, SPLIT, eligible, segments, summarizeHits, verdict } from './verify.js';
import { loadBars, loadCodes } from './volume.js';
import { assign, loadShapes } from './shapes.js';
import { contributions, predict, train } from './gbdt.js';

export const MODES = { short: 5, long: 60 };
const FIRST_TEST = 2019;
const TOP = 0.02;
const MAX_TRAIN = 1_500_000; // 한 번 학습에 쓰는 행 상한(넘으면 고르게 솎는다)
const SIGNAL_AGE = 20; // 규칙 신호는 20봉 안에 떴으면 "며칠 전"으로 넣는다

const ratio = (a, b) => (c, f) => c.map((_, i) => (f(a)[i] != null && f(b)[i] ? f(a)[i] / f(b)[i] - 1 : null));
const same = (k) => (c, f) => f(k);
const past = (n) => (c) => c.map((x, i) => (i >= n ? x.close / c[i - n].close - 1 : null));
const vol = (n) => (c) => {
  const r = c.map((x, i) => (i ? Math.log(x.close / c[i - 1].close) : 0));
  let s = 0;
  let s2 = 0;
  return r.map((v, i) => {
    s += v;
    s2 += v * v;
    if (i > n) {
      s -= r[i - n];
      s2 -= r[i - n] ** 2;
    }
    return i >= n ? Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2)) : null;
  });
};
const perClose = (a, b) => (c, f) => c.map((x, i) => (f(a)[i] != null && (!b || f(b)[i] != null) ? (f(a)[i] - (b ? f(b)[i] : 0)) / x.close : null));
// [이름, 계산]. 값은 그날 시장 안에서의 순위로 바꿔 쓴다
const INPUTS = [
  ['종가와 5일선의 거리', ratio('close', 'ma5')],
  ['종가와 20일선의 거리', ratio('close', 'ma20')],
  ['종가와 60일선의 거리', ratio('close', 'ma60')],
  ['종가와 120일선의 거리', ratio('close', 'ma120')],
  ['종가와 240일선의 거리', ratio('close', 'ma240')],
  ['5일선과 20일선의 간격', ratio('ma5', 'ma20')],
  ['20일선과 60일선의 간격', ratio('ma20', 'ma60')],
  ['60일선과 120일선의 간격', ratio('ma60', 'ma120')],
  ['RSI', same('rsi')],
  ['MACD', perClose('macd')],
  ['MACD 막대', perClose('macd', 'macdSignal')],
  ['볼린저 밴드 폭', same('bbWidth')],
  ['볼린저 밴드 안 위치', (c, f) => c.map((x, i) => (f('bbUpper')[i] > f('bbLower')[i] ? (x.close - f('bbLower')[i]) / (f('bbUpper')[i] - f('bbLower')[i]) : null))],
  ['거래량 증가', same('volRatio')],
  ['스토캐스틱 K', same('stochK')],
  ['스토캐스틱 D', same('stochD')],
  ['하루 등락률', same('change')],
  ['봉 몸통', same('body')],
  ['시가 갭', same('gap')],
  ['윗꼬리', same('upperTail')],
  ['아랫꼬리', same('lowerTail')],
  ['5일 수익률', past(5)],
  ['20일 수익률', past(20)],
  ['60일 수익률', past(60)],
  ['120일 수익률', past(120)],
  ['250일 수익률', past(250)],
  ['20일 최고가와의 거리', ratio('close', 'high20')],
  ['60일 최고가와의 거리', ratio('close', 'high60')],
  ['1년 최고가와의 거리', ratio('close', 'high250')],
  ['60일 최저가와의 거리', ratio('close', 'low60')],
  ['1년 최저가와의 거리', ratio('close', 'low250')],
  ['20일 가격 흔들림', vol(20)],
  ['60일 가격 흔들림', vol(60)],
  ['거래대금', (c) => {
    let s = 0;
    return c.map((x, i) => {
      s += x.close * x.volume;
      if (i >= 20) s -= c[i - 20].close * c[i - 20].volume;
      return i >= 19 ? s : null;
    });
  }],
];
const HS = Object.values(MODES);

// ── 가격 안내: 얼마에 사고, 얼마에 팔고, 얼마에 손절할지 ──
// 세 가지를 따로 배운다(모두 그날 종가 대비, 20일 가격 흔들림의 몇 배인지로):
//   dip  앞으로 매수 대기일 동안의 최저가   → 매수가
//   rise 앞으로 보유일 동안의 최고가        → 매도가
//   drop 앞으로 보유일 동안의 최저가        → 손절가
// 가격을 만드는 배수는 미리 고정했다. 성적을 보고 바꾸면 성적표가 무효다.
export const BUY_DAYS = { 5: 2, 60: 5 }; // 매수 주문을 걸어 두는 거래일 수
export const BAND = ['dip', 'rise', 'drop'];
const BAND_CLIP = 15;
export function bandLabels(c, i, sigma, h) {
  const w = BUY_DAYS[h];
  if (!(sigma > 0) || i + h >= c.length) return [NaN, NaN, NaN];
  let dip = Infinity;
  let hi = -Infinity;
  let lo = Infinity;
  for (let j = i + 1; j <= i + h; j++) {
    if (j <= i + w) dip = Math.min(dip, c[j].low);
    hi = Math.max(hi, c[j].high);
    lo = Math.min(lo, c[j].low);
  }
  return [dip, hi, lo].map((p) => Math.max(-BAND_CLIP, Math.min(BAND_CLIP, (p / c[i].close - 1) / sigma)));
}
// 예측(흔들림의 배수) → 가격. 매수가는 종가보다 낮게, 매도가는 매수가보다 1% 이상 높게, 손절가는 매수가보다 3% 이상 낮게
export function bandPrices(close, sigma, { dip, rise, drop }) {
  const buy = close * (1 + Math.max(-0.25, Math.min(-0.002, dip * sigma)));
  const sell = Math.max(close * (1 + 0.75 * rise * sigma), buy * 1.01);
  const stop = Math.max(close * 0.5, Math.min(close * (1 + 1.5 * drop * sigma), buy * 0.97));
  return { buy, sell, stop };
}
// 그 가격대로 주문했다면. p = 신호가 난 봉, end = 이어진 구간의 끝.
// 반환: null = 매수가까지 안 내려와 안 삼, undefined = 아직 결과를 모름, 아니면 { r, exit, days }
// 같은 날 손절가와 매도가에 둘 다 닿으면 손절로 친다(불리한 쪽). 산 날에는 매도가에 닿아도 판 것으로 치지 않는다
export function simTrade(O, H, L, C, p, end, { buy, sell, stop, w, h }) {
  let f = -1;
  for (let j = p + 1; j <= p + w && j < end; j++) {
    if (L[j] <= buy) {
      f = j;
      break;
    }
  }
  if (f < 0) return p + w < end ? null : undefined;
  const entry = Math.min(O[f], buy);
  const out = (price, exit, j) => ({ r: Math.min(1, price / entry - 1), exit, days: j - f });
  for (let j = f; j <= f + h; j++) {
    if (j >= end) return undefined;
    if (j > f && O[j] <= stop) return out(O[j], 'stop', j);
    if (L[j] <= stop) return out(Math.min(stop, entry), 'stop', j);
    if (j > f && O[j] >= sell) return out(O[j], 'target', j);
    if (j > f && H[j] >= sell) return out(sell, 'target', j);
    if (j === f + h) return out(C[j], 'time', j);
  }
  return undefined;
}
// 호가 단위(한국). 매수·손절은 내리고 매도는 올려 맞춘다
export const tickKr = (p) => (p < 2000 ? 1 : p < 5000 ? 5 : p < 20000 ? 10 : p < 50000 ? 50 : p < 200000 ? 100 : p < 500000 ? 500 : 1000);
export function roundBand(market, b) {
  if (market !== 'kr') return { buy: Math.floor(b.buy * 100) / 100, sell: Math.ceil(b.sell * 100) / 100, stop: Math.floor(b.stop * 100) / 100 };
  const dn = (p) => Math.floor(p / tickKr(p)) * tickKr(p);
  const up = (p) => Math.ceil(p / tickKr(p)) * tickKr(p);
  return { buy: dn(b.buy), sell: up(b.sell), stop: dn(b.stop) };
}

// 한 구간(이어진 봉)의 모든 봉에서 입력값을 만든다. 그 봉까지만 보고 계산된다
export function inputs(c) {
  const closes = c.map((x) => x.close);
  const memo = {};
  const f = (k) => (memo[k] ??= FEATURES[k](c, closes));
  return INPUTS.map(([, fn]) => fn(c, f));
}

const shared = (Type, n) => new Type(new SharedArrayBuffer(n * Type.BYTES_PER_ELEMENT));

async function buildMatrix(market) {
  const rules = (await q('SELECT rule_key, name, dir, spec FROM trade_rules WHERE active = 1 ORDER BY rule_key')).flatMap((r) => {
    try {
      return [{ ...r, spec: checkSpec(typeof r.spec === 'string' ? JSON.parse(r.spec) : r.spec) }];
    } catch {
      return [];
    }
  });
  const specs = rules.map((r) => r.spec);
  const codes = await loadCodes(market);
  if (!codes.length) throw new Error(`${market} 시세가 없습니다. 먼저 npm run prices, npm run volumes`);
  const shapes = await loadShapes(market); // 스스로 찾은 모양 묶음(npm run shapes 를 아직 안 돌렸으면 없음)
  const parts = []; // 종목별 조각을 모았다가 한 번에 합친다
  let N = 0;
  let M = 0; // 봉 수(가격 안내 검증용)
  for (let k = 0; k < codes.length; k++) {
    for (const c of segments(await loadBars(market, codes[k]), market)) {
      const { ok, canBuy, ret } = eligible(c, market);
      const at = [];
      for (let i = 0; i < c.length; i++) if (ok[i]) at.push(i);
      if (!at.length) continue;
      const pick = (arr) => Float32Array.from(at, (i) => arr[i] ?? NaN);
      const sig = findSignals(c, specs, (i) => ok[i]).map((hits) => {
        const age = new Uint8Array(c.length); // 0 = 최근에 없음, 클수록 방금 뜸
        for (const i of hits) for (let j = i; j < Math.min(c.length, i + SIGNAL_AGE); j++) age[j] = SIGNAL_AGE - (j - i);
        return Uint8Array.from(at, (i) => age[i]);
      });
      const sg = vol(20)(c);
      parts.push({
        code: k,
        day: Int32Array.from(at, (i) => c[i].day),
        x: inputs(c).map(pick),
        sig,
        ret: HS.map((h) => Float32Array.from(at, (i) => (canBuy(i) ? ret(i, h) ?? NaN : NaN))),
        at,
        shape: shapes && Uint8Array.from(at, ((own) => (i) => own[i] + 1)(assign(c, shapes))),
        sigma: pick(sg),
        band: HS.map((h) => {
          const out = BAND.map(() => new Float32Array(at.length));
          at.forEach((i, r) => bandLabels(c, i, sg[i], h).forEach((v, b) => (out[b][r] = v)));
          return out;
        }),
        bars: ['open', 'high', 'low', 'close'].map((key) => Float32Array.from(c, (x) => x[key])),
      });
      N += at.length;
      M += c.length;
    }
    if ((k + 1) % 1000 === 0) console.log(`[${market}] 자료 ${k + 1}/${codes.length}`);
  }
  const days = [...new Set(parts.flatMap((p) => [...new Set(p.day)]))].sort((a, b) => a - b);
  const dayNo = new Map(days.map((d, i) => [d, i]));
  const day = shared(Int32Array, N);
  const code = new Int32Array(N);
  let at = 0;
  for (const p of parts) {
    for (let i = 0; i < p.day.length; i++) {
      day[at] = dayNo.get(p.day[i]);
      code[at++] = p.code;
    }
  }
  // 날짜별 행 목록
  const start = new Int32Array(days.length + 1);
  for (let i = 0; i < N; i++) start[day[i] + 1]++;
  for (let d = 0; d < days.length; d++) start[d + 1] += start[d];
  const byDay = new Int32Array(N);
  const fill = start.slice();
  for (let i = 0; i < N; i++) byDay[fill[day[i]]++] = i;
  const gather = (get) => {
    const out = new Float32Array(N);
    let o = 0;
    for (const p of parts) {
      const a = get(p);
      out.set(a, o);
      o += a.length;
    }
    return out;
  };
  // 그날 시장 안에서의 순위(0~1). 값이 없으면 NaN
  const eachDay = (v, use) => {
    for (let d = 0; d < days.length; d++) {
      const rows = byDay.subarray(start[d], start[d + 1]);
      const vals = Float32Array.from(rows, (i) => v[i]).filter((x) => !Number.isNaN(x)).sort();
      use(rows, vals, d);
    }
  };
  const rank = (vals, x) => {
    let lo = 0;
    let hi = vals.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (vals[m] < x) lo = m + 1;
      else hi = m;
    }
    return vals.length > 1 ? lo / (vals.length - 1) : 0.5;
  };
  const cols = INPUTS.map((_, f) => {
    const v = gather((p) => p.x[f]);
    const out = shared(Uint8Array, N);
    eachDay(v, (rows, vals) => {
      for (const i of rows) out[i] = Number.isNaN(v[i]) ? 0 : 1 + Math.min(62, Math.floor(rank(vals, v[i]) * 63));
    });
    return out;
  });
  rules.forEach((_, s) => {
    const out = shared(Uint8Array, N);
    let o = 0;
    for (const p of parts) {
      out.set(p.sig[s], o);
      o += p.sig[s].length;
    }
    cols.push(out);
  });
  if (shapes) {
    // 모양 번호는 "시작보다 끝이 얼마나 높은가" 순이라 이웃 번호끼리 비슷하다. 0 = 모양 없음
    const out = shared(Uint8Array, N);
    let o = 0;
    for (const p of parts) {
      out.set(p.shape, o);
      o += p.shape.length;
    }
    cols.push(out);
  }
  const labels = HS.map((_, x) => {
    const ret = gather((p) => p.ret[x]);
    const y = shared(Float32Array, N);
    const mean = new Float64Array(days.length).fill(NaN);
    eachDay(ret, (rows, vals, d) => {
      const enough = vals.length >= MIN_PEERS;
      if (enough) mean[d] = vals.reduce((a, b) => a + b, 0) / vals.length;
      for (const i of rows) y[i] = enough && !Number.isNaN(ret[i]) ? rank(vals, ret[i]) - 0.5 : NaN;
    });
    return { ret, y, mean };
  });
  // 가격 안내용: 정답(흔들림의 배수), 그날의 흔들림, 그리고 "그 가격에 주문했다면"을 따져 볼 원래 봉
  labels.forEach((l, x) => {
    l.band = BAND.map((_, b) => {
      const y = shared(Float32Array, N);
      y.set(gather((p) => p.band[x][b]));
      return y;
    });
  });
  const sigma = gather((p) => p.sigma);
  const bars = [0, 1, 2, 3].map(() => new Float32Array(M));
  const pos = new Int32Array(N);
  const end = new Int32Array(N);
  let row = 0;
  let off = 0;
  for (const p of parts) {
    p.bars.forEach((a, k) => bars[k].set(a, off));
    for (const i of p.at) {
      pos[row] = off + i;
      end[row++] = off + p.bars[0].length;
    }
    off += p.bars[0].length;
  }
  const names = [...INPUTS.map(([name]) => ({ name })), ...rules.map((r) => ({ name: r.name, dir: r.dir, rule: true })), ...(shapes ? [{ name: '최근 56일 모양', shape: true }] : [])];
  return { N, days, day, code, codes, start, byDay, cols, labels, names, rules, sigma, bars, pos, end };
}

// 학습 한 번 = 일꾼 하나. cut 보다 앞선 날 중 결과(h일 뒤)까지 cut 전에 끝난 행만 배운다
function job(data) {
  return new Promise((resolve, reject) => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: data });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', (c) => c && reject(new Error(`학습 일꾼 종료 ${c}`)));
  });
}
function work({ cols, y, day, cut, testEnd, h, pred, explain, at }) {
  let n = 0;
  for (let i = 0; i < day.length; i++) if (day[i] + h < cut && !Number.isNaN(y[i])) n++;
  const every = Math.max(1, n / MAX_TRAIN);
  const rows = new Int32Array(Math.ceil(n / every));
  let seen = 0;
  let m = 0;
  for (let i = 0; i < day.length && m < rows.length; i++) {
    if (!(day[i] + h < cut) || Number.isNaN(y[i])) continue;
    if (seen++ >= m * every) rows[m++] = i;
  }
  const model = train(cols, y, rows.subarray(0, m));
  if (at) return { n: m, p: at.map((i) => predict(model, cols, i)) };
  if (explain) return { n: m, scores: explain.map((i) => ({ i, p: predict(model, cols, i), why: Array.from(contributions(model, cols, i)) })) };
  for (let i = 0; i < day.length; i++) if (day[i] >= cut && day[i] < testEnd) pred[i] = predict(model, cols, i);
  return { n: m };
}

// 점수 상위를 산 성적과, 점수 10등분별 초과 수익
export function score({ days, start, byDay, pred, ret, mean, cost, horizon }) {
  const hits = { select: [], confirm: [] };
  const low = { select: [], confirm: [] };
  const tenth = Array.from({ length: 10 }, () => ({ s: 0, n: 0 }));
  for (let d = 0; d < days.length; d++) {
    const rows = byDay.slice(start[d], start[d + 1]).filter((i) => !Number.isNaN(pred[i]));
    if (rows.length < MIN_PEERS || Number.isNaN(mean[d])) continue;
    rows.sort((a, b) => pred[b] - pred[a]);
    const top = Math.max(3, Math.round(rows.length * TOP));
    const part = days[d] < SPLIT ? 'select' : 'confirm';
    for (let k = 0; k < rows.length; k++) {
      const r = ret[rows[k]];
      if (Number.isNaN(r)) continue; // 다음 날 못 샀거나 아직 결과가 없음
      if (k < top) hits[part].push({ day: days[d], r });
      if (k >= rows.length - top) low[part].push({ day: days[d], r });
      if (part === 'confirm') {
        const g = tenth[Math.min(9, Math.floor((k / rows.length) * 10))];
        g.s += r - mean[d];
        g.n++;
      }
    }
  }
  const dayNo = new Map(days.map((x, i) => [x, i]));
  const base = (x) => mean[dayNo.get(x)];
  const judge = (list, dir) => {
    const [select, confirm] = ['select', 'confirm'].map((p) => summarizeHits(list[p], base, { dir, cost, horizon }));
    return { select, confirm, verdict: verdict(select, confirm) };
  };
  return { ...judge(hits, 'up'), avoid: judge(low, 'down'), tenth: tenth.map((g) => (g.n ? g.s / g.n : null)) };
}

// 가격 안내대로 주문했다면: 날마다 점수 상위 종목에 매수가 주문을 걸고, 사지면 매도가·손절가·기간 만료로 판다
export function scoreBand({ days, start, byDay, pred, band, sigma, pos, end, bars, mean, cost, horizon }) {
  const [O, H, L, C] = bars;
  const w = BUY_DAYS[horizon];
  const hits = { select: [], confirm: [] };
  const stat = { orders: 0, filled: 0, target: 0, stop: 0, time: 0, days: 0 };
  for (let d = 0; d < days.length; d++) {
    const rows = byDay.slice(start[d], start[d + 1]).filter((i) => !Number.isNaN(pred[i]) && band.every((b) => !Number.isNaN(b[i])) && sigma[i] > 0);
    if (rows.length < MIN_PEERS || Number.isNaN(mean[d])) continue;
    rows.sort((a, b) => pred[b] - pred[a]);
    const top = Math.max(3, Math.round(rows.length * TOP));
    const part = days[d] < SPLIT ? 'select' : 'confirm';
    for (let k = 0; k < top; k++) {
      const i = rows[k];
      const price = bandPrices(C[pos[i]], sigma[i], { dip: band[0][i], rise: band[1][i], drop: band[2][i] });
      const t = simTrade(O, H, L, C, pos[i], end[i], { ...price, w, h: horizon });
      if (t === undefined) continue;
      if (part === 'confirm') stat.orders++;
      if (!t) continue;
      hits[part].push({ day: days[d], r: t.r });
      if (part === 'confirm') {
        stat.filled++;
        stat[t.exit]++;
        stat.days += t.days;
      }
    }
  }
  const dayNo = new Map(days.map((x, i) => [x, i]));
  const base = (x) => mean[dayNo.get(x)];
  const [select, confirm] = ['select', 'confirm'].map((p) => summarizeHits(hits[p], base, { dir: 'up', cost, horizon }));
  const f = stat.filled || 1;
  return { select, confirm, verdict: verdict(select, confirm), buyDays: w, fill: stat.orders ? stat.filled / stat.orders : null, exits: { target: stat.target / f, stop: stat.stop / f, time: stat.time / f }, holdDays: stat.days / f };
}

const dash = (d) => `${String(d).slice(0, 4)}-${String(d).slice(4, 6)}-${String(d).slice(6, 8)}`;

export async function trainMarket(market) {
  const t0 = Date.now();
  const M = await buildMatrix(market);
  const { N, days, day, cols, labels, start, byDay, code, codes, names } = M;
  console.log(`[${market}] ${N.toLocaleString()}행 · 항목 ${cols.length}개(규칙 ${M.rules.length}) · ${Math.round((Date.now() - t0) / 1000)}초`);
  const dayAt = (ymd) => {
    const i = days.findIndex((d) => d >= ymd);
    return i < 0 ? days.length : i;
  };
  // 종목이 충분히 있는 마지막 날
  let last = days.length - 1;
  while (start[last + 1] - start[last] < MIN_PEERS) last--;
  const lastRows = Array.from(byDay.subarray(start[last], start[last + 1]));
  const lastYear = Math.floor(days[last] / 10000);
  const tasks = [];
  const preds = HS.map(() => shared(Float32Array, N).fill(NaN));
  const finals = [];
  const bandPreds = HS.map(() => BAND.map(() => shared(Float32Array, N).fill(NaN)));
  const bandFinals = HS.map(() => []);
  HS.forEach((h, x) => {
    const common = { cols, y: labels[x].y, day, h };
    for (let yr = FIRST_TEST; yr <= lastYear; yr++) tasks.push(() => job({ ...common, cut: dayAt(yr * 10000), testEnd: dayAt((yr + 1) * 10000), pred: preds[x] }));
    tasks.push(async () => (finals[x] = await job({ ...common, cut: days.length + h, explain: lastRows })));
    BAND.forEach((_, b) => {
      const band = { ...common, y: labels[x].band[b] };
      for (let yr = FIRST_TEST; yr <= lastYear; yr++) tasks.push(() => job({ ...band, cut: dayAt(yr * 10000), testEnd: dayAt((yr + 1) * 10000), pred: bandPreds[x][b] }));
      tasks.push(async () => (bandFinals[x][b] = (await job({ ...band, cut: days.length + h, at: lastRows })).p));
    });
  });
  const total = tasks.length;
  let done = 0;
  await Promise.all(
    Array.from({ length: Math.min(6, Math.max(1, os.cpus().length - 2)) }, async () => {
      for (let t; (t = tasks.shift()); ) {
        await t();
        console.log(`[${market}] 학습 ${++done}/${total} · ${Math.round((Date.now() - t0) / 1000)}초`);
      }
    }),
  );
  const now = new Date();
  for (const [x, h] of HS.entries()) {
    const s = score({ days, start, byDay, pred: preds[x], ret: labels[x].ret, mean: labels[x].mean, cost: COST[market], horizon: h });
    const out = finals[x].scores.sort((a, b) => a.p - b.p);
    const rows = out.map((r, k) => {
      const why = r.why
        .map((w, f) => ({ w, f }))
        .sort((a, b) => Math.abs(b.w) - Math.abs(a.w))
        .slice(0, 5)
        .filter(({ w }) => w)
        .map(({ w, f }) => {
          const b = cols[f][r.i];
          const nm = names[f];
          if (nm.shape) return { name: nm.name, up: w > 0, shape: b ? b - 1 : null };
          return { name: nm.name, up: w > 0, ...(nm.rule ? { rule: true, ago: b ? SIGNAL_AGE - b : null } : { rank: b ? Math.round(((b - 1) / 62) * 100) : null }) };
        });
      return [market, h, codes[code[r.i]], Math.round((k / (out.length - 1)) * 1000) / 10, JSON.stringify(why)];
    });
    const band = scoreBand({ days, start, byDay, pred: preds[x], band: bandPreds[x], sigma: M.sigma, pos: M.pos, end: M.end, bars: M.bars, mean: labels[x].mean, cost: COST[market], horizon: h });
    const bandRows = lastRows.flatMap((i, j) => {
      const close = M.bars[3][M.pos[i]];
      const p = { dip: bandFinals[x][0][j], rise: bandFinals[x][1][j], drop: bandFinals[x][2][j] };
      if (!(M.sigma[i] > 0) || Object.values(p).some((v) => !Number.isFinite(v))) return [];
      const r = roundBand(market, bandPrices(close, M.sigma[i], p));
      return r.buy > 0 && r.stop > 0 && r.stop < r.buy && r.buy < r.sell ? [[market, h, codes[code[i]], close, r.buy, r.sell, r.stop]] : [];
    });
    s.band = band;
    const metrics = { ...s, trainRows: finals[x].n, rules: M.rules.length, symbols: rows.length, top: TOP, cost: COST[market], fromD: dash(days[0]), testFrom: FIRST_TEST };
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM ai_scores WHERE market = ? AND horizon = ?', [market, h]);
      await conn.query('INSERT INTO ai_scores (market, horizon, code, pct, reasons) VALUES ?', [rows]);
      await conn.query('DELETE FROM ai_bands WHERE market = ? AND horizon = ?', [market, h]);
      if (bandRows.length) await conn.query('INSERT INTO ai_bands (market, horizon, code, close, buy_p, sell_p, stop_p) VALUES ?', [bandRows]);
      await conn.query('REPLACE INTO ai_models (market, horizon, score_d, metrics, trained_at) VALUES (?)', [[market, h, dash(days[last]), JSON.stringify(metrics), now]]);
      await conn.commit();
    } catch (e) {
      await conn.rollback();
      throw e;
    } finally {
      conn.release();
    }
    const f = (p) => `초과 ${((p.edge ?? 0) * 100).toFixed(2)}% t ${p.t?.toFixed(1)} 평균 ${((p.avgNet ?? 0) * 100).toFixed(2)}% 승률 ${((p.winRate ?? 0) * 100).toFixed(1)}% n ${p.n}`;
    console.log(`[${market}] ${h}일 AI → 상위 ${s.verdict} · 하위 ${s.avoid.verdict}\n   상위 ~2022  ${f(s.select)}\n   상위 2023~  ${f(s.confirm)}\n   하위 ~2022  ${f(s.avoid.select)}\n   하위 2023~  ${f(s.avoid.confirm)}\n   10등분(높은 점수부터) ${s.tenth.map((e) => ((e ?? 0) * 100).toFixed(2)).join(' ')}\n   가격 안내 → ${band.verdict} · 체결 ${((band.fill ?? 0) * 100).toFixed(0)}% · 익절 ${(band.exits.target * 100).toFixed(0)}% 손절 ${(band.exits.stop * 100).toFixed(0)}% 만료 ${(band.exits.time * 100).toFixed(0)}% · 평균 ${band.holdDays.toFixed(1)}일\n   가격 ~2022  ${f(band.select)}\n   가격 2023~  ${f(band.confirm)}`);
  }
}

// 화면용: 모델 성적표, 이 종목의 점수, (통과한 모델만) 점수 상위 종목
export async function judge(market, horizon, code) {
  const [m] = await q("SELECT DATE_FORMAT(score_d, '%Y-%m-%d') AS scoreD, metrics, trained_at AS trainedAt FROM ai_models WHERE market = ? AND horizon = ?", [market, horizon]);
  if (!m) return { model: null, item: null, top: [] };
  const [item] = await q('SELECT pct, reasons FROM ai_scores WHERE market = ? AND horizon = ? AND code = ?', [market, horizon, code]);
  const [band] = await q('SELECT close, buy_p AS buy, sell_p AS sell, stop_p AS stop FROM ai_bands WHERE market = ? AND horizon = ? AND code = ?', [market, horizon, code]);
  if (item) item.band = band || null;
  const top =
    m.metrics.verdict === 'pass'
      ? await q(
          `SELECT s.code, p.name, p.sym, p.ex, s.pct FROM ai_scores s JOIN price_symbols p ON p.market = s.market AND p.code = s.code
           WHERE s.market = ? AND s.horizon = ? ORDER BY s.pct DESC LIMIT 10`,
          [market, horizon],
        )
      : [];
  return { model: { ...m.metrics, scoreD: m.scoreD, trainedAt: m.trainedAt }, item: item || null, top };
}

if (!isMainThread) parentPort.postMessage(work(workerData));
else if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const markets = process.argv[2] ? [process.argv[2]] : ['kr', 'us'];
  if (markets.some((m) => !['kr', 'us'].includes(m))) {
    console.error('시장은 kr 또는 us 입니다');
    process.exit(1);
  }
  await initDb();
  for (const m of markets) await trainMarket(m);
  await pool.end();
}
