// 매매 규칙의 형식과 해석.
// 규칙은 코드가 아니라 자료(JSON)라서, 나중에 유튜브 영상에서 뽑은 규칙도 같은 형식으로 넣고 같은 검증을 받는다.
//
//   { all: [조건, …] }                      모든 조건이 "처음으로" 맞은 봉에서 신호
//     조건 { a: 'close', op: '>', b: 'ma20', k: 1.01 }   a > b × k   (b 는 숫자나 항목 이름, k 생략 시 1)
//     조건 { cross: 'up', a: 'macd', b: 'macdSignal' }   a 가 b 를 아래→위로 통과 ('down' 은 반대)
//     모든 조건에 붙일 수 있음: ago: 3 (3봉 전에 맞았다) · within: 10 (그 시점부터 거슬러 10봉 안에 한 번이라도 맞았다)
//   { signal: 'golden' }                    화면의 자동 신호(analysis.js signals)
//   { pattern: 'doubleBottom', status: '목선 돌파' }       화면의 패턴(analysis.js patterns)
import { sma, rsi, macd, bollinger } from '../../public/js/indicators.js';
import { signals, pivots, patterns } from '../../public/js/analysis.js';

// 직전 n봉(오늘 제외)의 최고/최저
function prevExtreme(arr, n, better) {
  const out = new Array(arr.length).fill(null);
  const dq = [];
  for (let i = 0; i < arr.length; i++) {
    while (dq.length && dq[0] < i - n) dq.shift();
    if (i >= n) out[i] = arr[dq[0]];
    while (dq.length && !better(arr[dq[dq.length - 1]], arr[i])) dq.pop();
    dq.push(i);
  }
  return out;
}

// 스토캐스틱 %K(14, 3)
function stochK(c) {
  const hi = prevExtreme(c.map((x) => x.high), 13, (a, b) => a > b);
  const lo = prevExtreme(c.map((x) => x.low), 13, (a, b) => a < b);
  const raw = c.map((x, i) => {
    if (hi[i] == null) return null;
    const h = Math.max(hi[i], x.high);
    const l = Math.min(lo[i], x.low);
    return h > l ? ((x.close - l) / (h - l)) * 100 : 50;
  });
  return smooth(raw, 3);
}
// 앞쪽이 비어 있는 배열의 이동평균
function smooth(arr, n) {
  const start = arr.findIndex((v) => v != null);
  const out = new Array(arr.length).fill(null);
  if (start >= 0) sma(arr.slice(start), n).forEach((v, i) => (out[start + i] = v));
  return out;
}
const before = (arr) => arr.map((_, i) => (i ? arr[i - 1] : null));
const share = (c, top) =>
  c.map((x) => (x.high > x.low ? ((top ? x.high - Math.max(x.open, x.close) : Math.min(x.open, x.close) - x.low) / (x.high - x.low)) * 100 : 0));

// 모든 항목은 그 봉의 종가까지만 알면 계산되는 값이다(미래 값 없음)
export const FEATURES = {
  open: (c) => c.map((x) => x.open),
  high: (c) => c.map((x) => x.high),
  low: (c) => c.map((x) => x.low),
  close: (c) => c.map((x) => x.close),
  ma5: (c, cl) => sma(cl, 5),
  ma10: (c, cl) => sma(cl, 10),
  ma20: (c, cl) => sma(cl, 20),
  ma50: (c, cl) => sma(cl, 50),
  ma60: (c, cl) => sma(cl, 60),
  ma100: (c, cl) => sma(cl, 100),
  ma120: (c, cl) => sma(cl, 120),
  ma200: (c, cl) => sma(cl, 200),
  ma224: (c, cl) => sma(cl, 224),
  ma240: (c, cl) => sma(cl, 240),
  ma250: (c, cl) => sma(cl, 250),
  rsi: (c, cl) => rsi(cl),
  macd: (c, cl) => macd(cl).line,
  macdSignal: (c, cl) => macd(cl).signal,
  bbUpper: (c, cl) => bollinger(cl).upper,
  bbLower: (c, cl) => bollinger(cl).lower,
  volRatio: (c) => {
    const m = sma(c.map((x) => x.volume), 20);
    return c.map((x, i) => (i >= 20 && m[i - 1] > 0 ? x.volume / m[i - 1] : null)); // 직전 20봉 평균의 몇 배
  },
  prevOpen: (c) => before(c.map((x) => x.open)),
  prevHigh: (c) => before(c.map((x) => x.high)),
  prevLow: (c) => before(c.map((x) => x.low)),
  prevClose: (c, cl) => before(cl),
  change: (c, cl) => cl.map((v, i) => (i ? (v / cl[i - 1] - 1) * 100 : null)), // 전일 대비 %
  body: (c) => c.map((x) => (x.close / x.open - 1) * 100), // 몸통 %(양봉 +, 음봉 -)
  gap: (c, cl) => c.map((x, i) => (i ? (x.open / cl[i - 1] - 1) * 100 : null)), // 시가 갭 %
  upperTail: (c) => share(c, true), // 봉 전체에서 윗꼬리가 차지하는 %
  lowerTail: (c) => share(c, false),
  bbWidth: (c, cl) => {
    const b = bollinger(cl);
    return cl.map((_, i) => (b.mid[i] ? ((b.upper[i] - b.lower[i]) / b.mid[i]) * 100 : null));
  },
  stochK: (c) => stochK(c),
  stochD: (c) => smooth(stochK(c), 3),
  high60: (c) => prevExtreme(c.map((x) => x.high), 60, (a, b) => a > b),
  low60: (c) => prevExtreme(c.map((x) => x.low), 60, (a, b) => a < b),
  low250: (c) => prevExtreme(c.map((x) => x.low), 250, (a, b) => a < b),
  high20: (c) => prevExtreme(c.map((x) => x.high), 20, (a, b) => a > b),
  low20: (c) => prevExtreme(c.map((x) => x.low), 20, (a, b) => a < b),
  high250: (c) => prevExtreme(c.map((x) => x.high), 250, (a, b) => a > b),
  ret5: (c, cl) => cl.map((v, i) => (i >= 5 ? (v / cl[i - 5] - 1) * 100 : null)),
  ret20: (c, cl) => cl.map((v, i) => (i >= 20 ? (v / cl[i - 20] - 1) * 100 : null)),
  ret60: (c, cl) => cl.map((v, i) => (i >= 60 ? (v / cl[i - 60] - 1) * 100 : null)),
};
const OPS = { '>': (x, y) => x > y, '>=': (x, y) => x >= y, '<': (x, y) => x < y, '<=': (x, y) => x <= y };
const SIGNALS = ['golden', 'dead', 'rsiHigh', 'rsiLow', 'volumeUp', 'volumeDown'];
export const PATTERNS = {
  doubleBottom: ['형성 중', '목선 돌파'],
  doubleTop: ['형성 중', '목선 이탈'],
  triangle: ['수렴 중', '위로 벗어남', '아래로 벗어남'],
  box: ['횡보 중', '상단 돌파', '하단 이탈'],
  headShoulders: ['형성 중', '목선 이탈'],
  invHeadShoulders: ['형성 중', '목선 돌파'],
  flag: ['쉬어 가는 중', '상단 돌파'],
  cupHandle: ['손잡이 형성 중', '손잡이 돌파'],
};

// 잘못된 규칙이면 이유를 던진다(밖에서 들어온 규칙을 믿지 않는다)
export function checkSpec(spec) {
  const known = (f) => typeof f === 'string' && Object.hasOwn(FEATURES, f);
  if (spec?.signal) {
    if (!SIGNALS.includes(spec.signal)) throw new Error(`모르는 신호: ${spec.signal}`);
  } else if (spec?.pattern) {
    if (!Object.hasOwn(PATTERNS, spec.pattern) || !PATTERNS[spec.pattern].includes(spec.status)) throw new Error(`모르는 패턴: ${spec.pattern}/${spec.status}`);
  } else if (Array.isArray(spec?.all) && spec.all.length >= 1 && spec.all.length <= 10) {
    for (const r of spec.all) {
      if (!known(r.a)) throw new Error(`모르는 항목: ${r.a}`);
      if (!known(r.b) && !Number.isFinite(r.b)) throw new Error(`비교 대상이 잘못됨: ${r.b}`);
      if (r.k !== undefined && !(Number.isFinite(r.k) && r.k > 0)) throw new Error(`배수가 잘못됨: ${r.k}`);
      for (const f of ['ago', 'within']) if (r[f] !== undefined && !(Number.isInteger(r[f]) && r[f] >= 1 && r[f] <= 60)) throw new Error(`${f} 는 1~60 봉이어야 함`);
      if (r.cross ? !['up', 'down'].includes(r.cross) : !Object.hasOwn(OPS, r.op ?? '')) throw new Error('조건 종류가 잘못됨');
    }
  } else throw new Error('규칙 형식이 아닙니다');
  return spec;
}

// 한 종목의 봉으로 여러 규칙의 신호 자리를 찾는다. 반환: 규칙마다 봉 번호 배열
export function findSignals(c, specs, eligible = () => true) {
  const closes = c.map((x) => x.close);
  const memo = {};
  const feat = (f) => (memo[f] ??= FEATURES[f](c, closes));
  let sig = null;
  let pat = null;
  return specs.map((spec) => {
    if (spec.signal) {
      sig ??= signals(c).map((s) => ({ i: s.i, key: s.type === 'volume' ? (s.dir === 'up' ? 'volumeUp' : 'volumeDown') : s.type }));
      return sig.filter((s) => s.key === spec.signal).map((s) => s.i);
    }
    if (spec.pattern) {
      pat ??= patternStates(c, eligible);
      return pat.get(`${spec.pattern}|${spec.status}`) || [];
    }
    const tests = spec.all.map((r) => {
      const a = feat(r.a);
      const b = typeof r.b === 'number' ? null : feat(r.b);
      const k = r.k ?? 1;
      const right = (i) => (b ? (b[i] == null ? null : b[i] * k) : r.b * k);
      const cmp = (i, op) => a[i] != null && right(i) != null && OPS[op](a[i], right(i));
      const at =
        r.cross === 'up'
          ? (i) => i > 0 && cmp(i - 1, '<=') && cmp(i, '>')
          : r.cross === 'down'
            ? (i) => i > 0 && cmp(i - 1, '>=') && cmp(i, '<')
            : (i) => cmp(i, r.op);
      const ago = r.ago ?? 0;
      const span = r.within ?? 1;
      if (!ago && span === 1) return at;
      return (i) => {
        for (let j = i - ago; j > i - ago - span && j >= 0; j--) if (at(j)) return true;
        return false;
      };
    });
    const out = [];
    let before = true; // 첫 봉부터 맞아 있던 것은 "처음 맞음"이 아니다
    for (let i = 0; i < c.length; i++) {
      const now = tests.every((t) => t(i));
      if (now && !before) out.push(i);
      before = now;
    }
    return out;
  });
}

// 날마다 "그날까지만 보고" 패턴을 판정해, 상태가 새로 바뀐 봉을 모은다.
// 꼭짓점은 뒤의 4봉이 지나야 확정되므로 i 시점에는 i-4 까지의 꼭짓점만 쓴다.
const LAG = 4;
function patternStates(c, eligible) {
  const pv = pivots(c, LAG);
  const out = new Map();
  let prev = new Set();
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < c.length; i++) {
    while (hi < pv.highs.length && pv.highs[hi].i <= i - LAG) hi++;
    while (lo < pv.lows.length && pv.lows[lo].i <= i - LAG) lo++;
    if (i < 49 || !eligible(i)) continue;
    const seen = { highs: pv.highs.slice(Math.max(0, hi - 3), hi), lows: pv.lows.slice(Math.max(0, lo - 3), lo) };
    const now = new Set(patterns(c, seen, i + 1).map((p) => `${p.key}|${p.status}`));
    for (const key of now) {
      if (prev.has(key)) continue;
      if (!out.has(key)) out.set(key, []);
      out.get(key).push(i);
    }
    prev = now;
  }
  return out;
}

const r = (rule_key, name, dir, descr, spec) => ({ rule_key, name, dir, descr, spec });
export const BASE_RULES = [
  r('golden', '골든크로스', 'up', '20일선이 60일선을 위로 통과', { signal: 'golden' }),
  r('dead', '데드크로스', 'down', '20일선이 60일선을 아래로 통과', { signal: 'dead' }),
  r('rsi_low', 'RSI 침체 진입', 'up', 'RSI(14)가 30 이하로 들어감', { signal: 'rsiLow' }),
  r('rsi_high', 'RSI 과열 진입', 'down', 'RSI(14)가 70 이상으로 들어감', { signal: 'rsiHigh' }),
  r('vol_up', '거래량 급증 양봉', 'up', '거래량이 20일 평균의 2.5배 이상이고 오르며 마감', { signal: 'volumeUp' }),
  r('vol_down', '거래량 급증 음봉', 'down', '거래량이 20일 평균의 2.5배 이상이고 내리며 마감', { signal: 'volumeDown' }),
  r('db_break', '쌍바닥 목선 돌파', 'up', '쌍바닥 뒤 종가가 목선을 넘음', { pattern: 'doubleBottom', status: '목선 돌파' }),
  r('dt_break', '쌍봉 목선 이탈', 'down', '쌍봉 뒤 종가가 목선 아래로 내려감', { pattern: 'doubleTop', status: '목선 이탈' }),
  r('tri_up', '삼각수렴 위로 벗어남', 'up', '삼각수렴 뒤 종가가 마지막 고점을 넘음', { pattern: 'triangle', status: '위로 벗어남' }),
  r('tri_down', '삼각수렴 아래로 벗어남', 'down', '삼각수렴 뒤 종가가 마지막 저점 아래로 내려감', { pattern: 'triangle', status: '아래로 벗어남' }),
  r('box_up', '박스권 상단 돌파', 'up', '40일 박스권 위로 마감', { pattern: 'box', status: '상단 돌파' }),
  r('box_down', '박스권 하단 이탈', 'down', '40일 박스권 아래로 마감', { pattern: 'box', status: '하단 이탈' }),
  r('hs_break', '헤드앤숄더 목선 이탈', 'down', '가운데가 가장 높은 고점 셋 뒤 종가가 목선 아래로 내려감', { pattern: 'headShoulders', status: '목선 이탈' }),
  r('ihs_break', '역헤드앤숄더 목선 돌파', 'up', '가운데가 가장 낮은 저점 셋 뒤 종가가 목선을 넘음', { pattern: 'invHeadShoulders', status: '목선 돌파' }),
  r('flag_up', '깃발 상단 돌파', 'up', '15봉 안에 15% 넘게 오른 뒤 얕게 쉬다가 깃대 끝을 넘어 마감', { pattern: 'flag', status: '상단 돌파' }),
  r('cup_up', '컵앤핸들 손잡이 돌파', 'up', '둥근 바닥 뒤 얕게 쉬다가 컵 높이를 넘어 마감', { pattern: 'cupHandle', status: '손잡이 돌파' }),
  r('high20_vol', '20일 신고가 + 거래량 2배', 'up', '20일 최고가를 넘어 마감하고 거래량이 평균의 2배 이상', { all: [{ a: 'close', op: '>', b: 'high20' }, { a: 'volRatio', op: '>=', b: 2 }] }),
  r('high250', '52주 신고가 돌파', 'up', '250일 최고가를 넘어 마감', { all: [{ a: 'close', op: '>', b: 'high250' }] }),
  r('pullback20', '정배열 20일선 눌림목', 'up', '20일선>60일선>120일선에서 20일선에 닿고 그 위에서 양봉 마감', {
    all: [{ a: 'ma20', op: '>', b: 'ma60' }, { a: 'ma60', op: '>', b: 'ma120' }, { a: 'low', op: '<=', b: 'ma20', k: 1.005 }, { a: 'close', op: '>', b: 'ma20' }, { a: 'close', op: '>', b: 'open' }],
  }),
  r('bb_back', '볼린저 하단 복귀', 'up', '볼린저 밴드 하단 아래에 있다가 안으로 올라옴', { all: [{ cross: 'up', a: 'close', b: 'bbLower' }] }),
  r('macd_up', 'MACD 상향 교차(0선 아래)', 'up', '0선 아래에서 MACD가 신호선을 위로 통과', { all: [{ cross: 'up', a: 'macd', b: 'macdSignal' }, { a: 'macd', op: '<', b: 0 }] }),
  r('ma120_up', '120일선 상향 돌파', 'up', '종가가 120일선을 위로 통과', { all: [{ cross: 'up', a: 'close', b: 'ma120' }] }),
  r('crash20', '20일 동안 30% 급락', 'up', '20일 수익률이 -30% 이하로 처음 내려감(낙폭 과대 반등 노림)', { all: [{ a: 'ret20', op: '<=', b: -30 }] }),
];
