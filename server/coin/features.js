// 코인 AI가 보는 것(차트에서 뽑은 숫자)과, 정답으로 삼는 거래 한 번의 결과.
// 모든 숫자는 그 봉까지의 값만 쓴다(뒤를 잘라도 같은 값이 나온다 — 시험으로 확인).
// 아래 숫자들은 미리 고정했다. 성적을 보고 바꾸면 성적표가 의미 없어진다.
import { STEP } from './bars.js';

export const H = 16; // 들고 있는 최대 봉 수(15분 × 16 = 4시간)
export const TP = 3; // 익절 거리: 평소 한 봉 흔들림의 3배
export const SL = 2; // 손절 거리: 평소 한 봉 흔들림의 2배
export const COST = 0.0012; // 왕복 비용 가정: 시장가 수수료 0.05% × 2 + 체결 오차 0.02%. 펀딩비는 넣지 않았다
export const VOL_N = 96; // 평소 흔들림을 재는 봉 수(하루)
export const WARM = 672; // 입력에 필요한 과거 봉 수(7일)
const A_MIN = 0.001;
const A_MAX = 0.05;

const prefix = (x) => {
  const p = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) p[i + 1] = p[i] + x[i];
  return p;
};
const meanOf = (p, i, w) => (i + 1 >= w ? (p[i + 1] - p[i + 1 - w]) / w : NaN);
// 최근 w봉의 최댓값(sign 1)·최솟값(sign -1)과 그 자리
function rollExt(x, w, sign) {
  const n = x.length;
  const val = new Float64Array(n);
  const idx = new Int32Array(n);
  const dq = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < n; i++) {
    while (tail > head && (x[dq[tail - 1]] - x[i]) * sign <= 0) tail--;
    dq[tail++] = i;
    if (dq[head] <= i - w) head++;
    val[i] = x[dq[head]];
    idx[i] = dq[head];
  }
  return { val, idx };
}

// 평소 한 봉 흔들림(종가 대비 비율): 최근 96봉의 (고가-저가, 갭 포함) 평균
export function swing(b) {
  const { n, h, l, c } = b;
  const tr = new Float64Array(n);
  for (let i = 0; i < n; i++) tr[i] = i ? Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1])) : h[i] - l[i];
  const p = prefix(tr);
  const a = new Float64Array(n);
  const fast = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    a[i] = Math.min(A_MAX, Math.max(A_MIN, meanOf(p, i, VOL_N) / c[i]));
    fast[i] = meanOf(p, i, 16) / c[i];
  }
  return { a, fast };
}
const nret = (c, a, i, k) => (i >= k ? Math.log(c[i] / c[i - k]) / (a[i] * Math.sqrt(k)) : NaN);

// 비트코인 흐름(시장 분위기). 다른 종목의 입력에 같은 시각 값으로 들어간다
export function btcContext(btc) {
  const { a, fast } = swing(btc);
  const at = new Map();
  for (let i = 0; i < btc.n; i++) at.set(btc.t[i], i);
  const col = (k) => Float32Array.from({ length: btc.n }, (_, i) => nret(btc.c, a, i, k));
  return { at, r4: col(4), r16: col(16), r96: col(96), heat: Float32Array.from(fast, (f, i) => f / a[i]) };
}

export const NAMES = [
  '직전 15분 등락', '최근 1시간 등락', '최근 4시간 등락', '최근 하루 등락', '최근 7일 등락',
  '평소 흔들림 크기', '방금 흔들림이 평소보다 큰 정도',
  '하루 고점·저점 사이 위치', '7일 고점·저점 사이 위치', '하루 고점을 찍은 뒤 지난 시간', '하루 저점을 찍은 뒤 지난 시간',
  '5시간 평균선과의 거리', '하루 평균선과의 거리', '5일 평균선과의 거리',
  'RSI', '거래량이 평소보다 많은 정도', '최근 4시간 거래량이 7일 평균보다 많은 정도',
  '이번 봉에서 사는 쪽 비중', '최근 4시간 사는 쪽 비중',
  '봉 몸통 크기', '위꼬리 길이', '아래꼬리 길이',
  '볼린저 밴드 안 위치', '볼린저 밴드 폭',
  '최근 4시간이 한 방향으로 간 정도', '연속 상승·하락 봉 수',
  '시각(UTC)', '요일',
  '비트코인 최근 1시간 등락', '비트코인 최근 4시간 등락', '비트코인 최근 하루 등락', '비트코인 흔들림이 평소보다 큰 정도',
];

// 입력 32개. cols[f][i] = i 번째 봉까지 보고 만든 값(모자라면 NaN), a = 평소 흔들림
export function features(b, ctx) {
  const { n, t, o, h, l, c, v, tb } = b;
  const { a, fast } = swing(b);
  const cols = NAMES.map(() => new Float32Array(n).fill(NaN));
  const pc = prefix(c);
  const pv = prefix(v);
  const pt = prefix(tb);
  const hi96 = rollExt(h, 96, 1);
  const lo96 = rollExt(l, 96, -1);
  const hi672 = rollExt(h, 672, 1);
  const lo672 = rollExt(l, 672, -1);
  let up = 0;
  let dn = 0;
  let streak = 0;
  for (let i = 0; i < n; i++) {
    const d = i ? c[i] - c[i - 1] : 0;
    // RSI(14), 와일더 방식
    if (i && i <= 14) {
      up += Math.max(d, 0) / 14;
      dn += Math.max(-d, 0) / 14;
    } else if (i) {
      up = (up * 13 + Math.max(d, 0)) / 14;
      dn = (dn * 13 + Math.max(-d, 0)) / 14;
    }
    streak = d > 0 ? Math.max(streak, 0) + 1 : d < 0 ? Math.min(streak, 0) - 1 : 0;
    if (i < WARM) continue;
    const A = a[i];
    let k = 0;
    const put = (x) => (cols[k++][i] = x);
    for (const w of [1, 4, 16, 96, 672]) put(nret(c, a, i, w));
    put(A);
    put(fast[i] / A);
    put((c[i] - lo96.val[i]) / (hi96.val[i] - lo96.val[i] || 1));
    put((c[i] - lo672.val[i]) / (hi672.val[i] - lo672.val[i] || 1));
    put(i - hi96.idx[i]);
    put(i - lo96.idx[i]);
    for (const w of [20, 96, 480]) put((c[i] / meanOf(pc, i, w) - 1) / A);
    put(up + dn ? (100 * up) / (up + dn) : 50);
    put(v[i] / (meanOf(pv, i, 96) || 1));
    put(meanOf(pv, i, 16) / (meanOf(pv, i, 672) || 1));
    put(v[i] ? tb[i] / v[i] : 0.5);
    put((pt[i + 1] - pt[i - 15]) / (pv[i + 1] - pv[i - 15] || 1));
    const range = h[i] - l[i] || 1;
    put((c[i] - o[i]) / range);
    put((h[i] - Math.max(o[i], c[i])) / range);
    put((Math.min(o[i], c[i]) - l[i]) / range);
    const m20 = meanOf(pc, i, 20);
    let ss = 0;
    for (let j = i - 19; j <= i; j++) ss += (c[j] - m20) ** 2;
    const sd = Math.sqrt(ss / 20);
    put(sd ? (c[i] - m20) / (2 * sd) : 0);
    put((4 * sd) / c[i] / A);
    let path = 0;
    for (let j = i - 15; j <= i; j++) path += Math.abs(c[j] - c[j - 1]);
    put(path ? (c[i] - c[i - 16]) / path : 0);
    put(Math.max(-10, Math.min(10, streak)));
    put(Math.floor((t[i] % 86_400_000) / 3_600_000));
    put(Math.floor(t[i] / 86_400_000 + 4) % 7);
    const j = ctx.at.get(t[i]);
    put(j === undefined ? NaN : ctx.r4[j]);
    put(j === undefined ? NaN : ctx.r16[j]);
    put(j === undefined ? NaN : ctx.r96[j]);
    put(j === undefined ? NaN : ctx.heat[j]);
  }
  return { cols, a };
}

// i 번째 봉을 보고 다음 봉 시가에 들어간 거래 한 번. side 1 = 롱, -1 = 숏
// 같은 봉에서 손절과 익절이 겹치면 손절로 친다. 시가가 선을 넘어 열리면 그 시가에 나온다. H봉째 종가에는 무조건 나온다.
export function levels(entry, a, side) {
  return { target: entry * (1 + side * TP * a), stop: entry * (1 - side * SL * a) };
}
export function trade(b, i, a, side) {
  const { n, o, h, l, c } = b;
  if (i + H >= n) return null;
  const entry = o[i + 1];
  const { target, stop } = levels(entry, a, side);
  const done = (j, price, exit) => ({ r: side * (price / entry - 1) - COST, exit, bars: j - i, at: j, entry, target, stop });
  for (let j = i + 1; j <= i + H; j++) {
    if (j > i + 1) {
      if ((o[j] - stop) * side <= 0) return done(j, o[j], 'stop');
      if ((o[j] - target) * side >= 0) return done(j, o[j], 'target');
    }
    const worst = side > 0 ? l[j] : h[j];
    const best = side > 0 ? h[j] : l[j];
    if ((worst - stop) * side <= 0) return done(j, stop, 'stop');
    if ((best - target) * side >= 0) return done(j, target, 'target');
  }
  return done(i + H, c[i + H], 'time');
}
// 그 봉을 학습·검증에 쓸 수 있는가: 앞 7일과 뒤 4시간이 빠짐없이 이어져 있어야 한다
export const usable = (b, i) => i >= WARM && i + H < b.n && b.v[i] > 0 && b.t[i + H] - b.t[i - WARM] === (H + WARM) * STEP;

// 값을 64칸으로 나누는 경계(같은 수씩 들어가게)와 칸 번호
export function edgesOf(sample) {
  const s = Float32Array.from(sample).sort();
  return Float32Array.from({ length: 63 }, (_, k) => s[Math.min(s.length - 1, Math.floor(((k + 1) * s.length) / 64))]);
}
export function binOf(edges, x) {
  let lo = 0;
  let hi = edges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (edges[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
