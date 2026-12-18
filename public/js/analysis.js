// 그래프 자동 분석: 신호·지지/저항선·추세선·패턴.
// 화면(차트 표시)과 서버(AI 해설 자료)가 같이 쓴다. 입력은 봉 배열 [{time, open, high, low, close, volume}].
import { sma, rsi } from './indicators.js';

// ── 꼭짓점(주변 k개 봉보다 높은 고점 / 낮은 저점) ──
export function pivots(c, k = 4) {
  const highs = [];
  const lows = [];
  for (let i = k; i < c.length - k; i++) {
    let hi = true;
    let lo = true;
    for (let j = i - k; j <= i + k; j++) {
      if (j === i) continue;
      if (c[j].high > c[i].high || (c[j].high === c[i].high && j < i)) hi = false;
      if (c[j].low < c[i].low || (c[j].low === c[i].low && j < i)) lo = false;
    }
    if (hi) highs.push({ i, time: c[i].time, price: c[i].high });
    if (lo) lows.push({ i, time: c[i].time, price: c[i].low });
  }
  return { highs, lows };
}

// ── 신호: 골든/데드크로스(20·60), RSI 과열·침체 진입, 거래량 급증 ──
export function signals(c) {
  const closes = c.map((x) => x.close);
  const m20 = sma(closes, 20);
  const m60 = sma(closes, 60);
  const r = rsi(closes);
  const out = [];
  let volSum = 0;
  for (let i = 0; i < c.length; i++) {
    if (i >= 1 && m20[i - 1] != null && m60[i - 1] != null) {
      if (m20[i - 1] <= m60[i - 1] && m20[i] > m60[i]) out.push({ i, time: c[i].time, type: 'golden', label: '골든크로스', dir: 'up' });
      else if (m20[i - 1] >= m60[i - 1] && m20[i] < m60[i]) out.push({ i, time: c[i].time, type: 'dead', label: '데드크로스', dir: 'down' });
    }
    if (i >= 1 && r[i - 1] != null && r[i] != null) {
      if (r[i - 1] < 70 && r[i] >= 70) out.push({ i, time: c[i].time, type: 'rsiHigh', label: 'RSI 과열', dir: 'down' });
      else if (r[i - 1] > 30 && r[i] <= 30) out.push({ i, time: c[i].time, type: 'rsiLow', label: 'RSI 침체', dir: 'up' });
    }
    if (i >= 20) {
      const avg = volSum / 20;
      if (avg > 0 && c[i].volume >= avg * 2.5) {
        out.push({ i, time: c[i].time, type: 'volume', label: '거래량 급증', dir: c[i].close >= c[i].open ? 'up' : 'down', ratio: c[i].volume / avg });
      }
      volSum -= c[i - 20].volume;
    }
    volSum += c[i].volume;
  }
  return out;
}

// ── 지지선·저항선: 최근 꼭짓점 가격이 여러 번 모인 가격대 ──
export function levels(c, pv) {
  const n = c.length;
  if (n < 30) return [];
  const from = Math.max(0, n - 250);
  const last = c[n - 1].close;
  const pts = [...pv.highs, ...pv.lows].filter((p) => p.i >= from).sort((a, b) => a.price - b.price);
  const clusters = [];
  for (const p of pts) {
    const cl = clusters[clusters.length - 1];
    if (cl && p.price <= cl.price * 1.015) {
      cl.sum += p.price;
      cl.touches++;
      cl.price = cl.sum / cl.touches;
      cl.lastI = Math.max(cl.lastI, p.i);
    } else clusters.push({ price: p.price, sum: p.price, touches: 1, lastI: p.i });
  }
  const strong = clusters.filter((cl) => cl.touches >= 2);
  // 현재가에서 30% 안쪽 가격대를 먼저 쓰고, 없을 때만 먼 가격대를 쓴다
  const near = (arr) => {
    const close = arr.filter((cl) => Math.abs(cl.price / last - 1) <= 0.3);
    return close.length ? close : arr;
  };
  const pick = (arr, kind) =>
    near(arr)
      .sort((a, b) => b.touches - a.touches || Math.abs(a.price - last) - Math.abs(b.price - last))
      .slice(0, 2)
      .map((cl) => ({ kind, price: cl.price, touches: cl.touches, gapPct: (cl.price / last - 1) * 100 }));
  return [
    ...pick(strong.filter((cl) => cl.price > last * 1.003), 'resistance'),
    ...pick(strong.filter((cl) => cl.price < last * 0.997), 'support'),
  ].sort((a, b) => b.price - a.price);
}

// ── 추세선: 최근 저점(지지)·고점(저항) 꼭짓점 둘을 잇되, 그 뒤 종가가 선을 넘지 않은 것 중 가장 많이 닿은 선 ──
function fitLine(points, c, kind) {
  const n = c.length;
  const recent = points.filter((p) => p.i >= n - 200).slice(-8);
  let best = null;
  for (let x = 0; x < recent.length; x++) {
    for (let y = x + 1; y < recent.length; y++) {
      const a = recent[x];
      const b = recent[y];
      if (b.i - a.i < 10) continue;
      const slope = (b.price - a.price) / (b.i - a.i);
      const at = (i) => a.price + slope * (i - a.i);
      if (at(n - 1) <= 0) continue;
      let ok = true;
      for (let i = a.i; i < n; i++) {
        const v = at(i);
        if (kind === 'support' ? c[i].close < v * 0.99 : c[i].close > v * 1.01) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const touches = recent.filter((p) => p.i >= a.i && Math.abs(p.price - at(p.i)) / at(p.i) <= 0.012).length;
      const score = touches * 100000 + b.i;
      if (!best || score > best.score) {
        best = {
          score,
          kind,
          touches,
          from: { time: a.time, value: a.price },
          to: { time: c[n - 1].time, value: at(n - 1) },
          slopePct: (slope / a.price) * 100,
          gapPct: (c[n - 1].close / at(n - 1) - 1) * 100,
        };
      }
    }
  }
  if (best) delete best.score;
  return best;
}
export function trendlines(c, pv) {
  if (c.length < 30) return [];
  return [fitLine(pv.lows, c, 'support'), fitLine(pv.highs, c, 'resistance')].filter(Boolean);
}

// ── 패턴: 쌍바닥·쌍봉·삼각수렴·박스권·헤드앤숄더·깃발·컵앤핸들 ──
const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};
// n: 앞에서부터 몇 개 봉까지만 보고 판단할지(검증기가 과거 시점을 재현할 때 쓴다. 이때 pv 도 그 시점까지 확정된 것만 넘긴다)
export function patterns(c, pv, n = c.length) {
  const out = [];
  if (n < 50) return out;
  const last = c[n - 1];
  const pt = (p) => ({ time: p.time, value: p.price });

  // 쌍바닥
  const lows = pv.lows.filter((p) => p.i >= n - 120);
  if (lows.length >= 2) {
    const [l1, l2] = lows.slice(-2);
    if (l2.i >= n - 60 && l2.i - l1.i >= 8 && Math.abs(l1.price - l2.price) / l1.price <= 0.03) {
      let neck = -Infinity;
      for (let i = l1.i; i <= l2.i; i++) neck = Math.max(neck, c[i].high);
      const floor = Math.min(l1.price, l2.price);
      if (neck >= Math.max(l1.price, l2.price) * 1.04 && last.close >= floor * 0.98) {
        const done = last.close > neck;
        out.push({
          key: 'doubleBottom',
          name: '쌍바닥',
          dir: 'up',
          status: done ? '목선 돌파' : '형성 중',
          desc: '비슷한 저점이 두 번 나왔습니다({a}, {b}). 두 저점 사이 고점(목선)은 {neck}입니다.',
          values: { neck, a: l1.price, b: l2.price },
          lines: [[pt(l1), pt(l2)], [{ time: l1.time, value: neck }, { time: last.time, value: neck }]],
          marks: [{ time: l1.time, text: '바닥1', pos: 'below' }, { time: l2.time, text: '바닥2', pos: 'below' }],
        });
      }
    }
  }
  // 쌍봉
  const highs = pv.highs.filter((p) => p.i >= n - 120);
  if (highs.length >= 2) {
    const [h1, h2] = highs.slice(-2);
    if (h2.i >= n - 60 && h2.i - h1.i >= 8 && Math.abs(h1.price - h2.price) / h1.price <= 0.03) {
      let neck = Infinity;
      for (let i = h1.i; i <= h2.i; i++) neck = Math.min(neck, c[i].low);
      const ceil = Math.max(h1.price, h2.price);
      if (neck <= Math.min(h1.price, h2.price) * 0.96 && last.close <= ceil * 1.02) {
        const done = last.close < neck;
        out.push({
          key: 'doubleTop',
          name: '쌍봉',
          dir: 'down',
          status: done ? '목선 이탈' : '형성 중',
          desc: '비슷한 고점이 두 번 나왔습니다({a}, {b}). 두 고점 사이 저점(목선)은 {neck}입니다.',
          values: { neck, a: h1.price, b: h2.price },
          lines: [[pt(h1), pt(h2)], [{ time: h1.time, value: neck }, { time: last.time, value: neck }]],
          marks: [{ time: h1.time, text: '봉1', pos: 'above' }, { time: h2.time, text: '봉2', pos: 'above' }],
        });
      }
    }
  }
  // 삼각수렴: 고점은 낮아지고 저점은 높아짐
  const th = pv.highs.filter((p) => p.i >= n - 80).slice(-2);
  const tl = pv.lows.filter((p) => p.i >= n - 80).slice(-2);
  if (th.length === 2 && tl.length === 2 && Math.max(th[1].i, tl[1].i) >= n - 30) {
    if (th[1].price < th[0].price * 0.99 && tl[1].price > tl[0].price * 1.01 && th[1].price > tl[1].price) {
      const width0 = th[0].price - tl[0].price;
      const width1 = th[1].price - tl[1].price;
      out.push({
        key: 'triangle',
        name: '삼각수렴',
        dir: 'flat',
        status: last.close > th[1].price ? '위로 벗어남' : last.close < tl[1].price ? '아래로 벗어남' : '수렴 중',
        desc: `고점은 낮아지고 저점은 높아지며 값 폭이 ${Math.round((1 - width1 / width0) * 100)}% 좁아졌습니다.`,
        values: {},
        lines: [[pt(th[0]), pt(th[1])], [pt(tl[0]), pt(tl[1])]],
        marks: [],
      });
    }
  }
  // 박스권: 최근 40봉이 좁은 범위에 머묾 → 마지막 봉이 벗어났는지
  const W = 40;
  if (n > W + 5) {
    const win = c.slice(n - 1 - W, n - 1);
    const hi = Math.max(...win.map((x) => x.high));
    const lo = Math.min(...win.map((x) => x.low));
    const bar = median(win.map((x) => (x.high - x.low) / x.close));
    if ((hi - lo) / lo <= Math.max(0.08, bar * 5)) {
      const status = last.close > hi ? '상단 돌파' : last.close < lo ? '하단 이탈' : '횡보 중';
      out.push({
        key: 'box',
        name: '박스권',
        dir: status === '상단 돌파' ? 'up' : status === '하단 이탈' ? 'down' : 'flat',
        status,
        desc: `최근 ${W}봉이 {lo} ~ {hi} 사이(폭 ${(((hi - lo) / lo) * 100).toFixed(1)}%)에서 움직였습니다.`,
        values: { lo, hi },
        lines: [
          [{ time: win[0].time, value: hi }, { time: last.time, value: hi }],
          [{ time: win[0].time, value: lo }, { time: last.time, value: lo }],
        ],
        marks: [],
      });
    }
  }
  // 헤드앤숄더: 가운데가 가장 높은 고점 셋. 역헤드앤숄더는 가운데가 가장 낮은 저점 셋
  const three = (list) => {
    const p = list.filter((x) => x.i >= n - 150).slice(-3);
    return p.length === 3 && p[2].i >= n - 60 && p[1].i - p[0].i >= 5 && p[2].i - p[1].i >= 5 ? p : null;
  };
  const hs = three(pv.highs);
  if (hs) {
    const [a, b, d] = hs;
    if (b.price >= a.price * 1.03 && b.price >= d.price * 1.03 && Math.abs(a.price - d.price) / a.price <= 0.06) {
      let neck = Infinity;
      for (let i = a.i; i <= d.i; i++) neck = Math.min(neck, c[i].low);
      if (neck <= Math.min(a.price, d.price) * 0.96 && last.close <= b.price) {
        out.push({
          key: 'headShoulders',
          name: '헤드앤숄더',
          dir: 'down',
          status: last.close < neck ? '목선 이탈' : '형성 중',
          desc: '가운데 고점({b})이 양쪽 고점({a}, {d})보다 높습니다. 그 사이 저점(목선)은 {neck}입니다.',
          values: { neck, a: a.price, b: b.price, d: d.price },
          lines: [[pt(a), pt(b)], [pt(b), pt(d)], [{ time: a.time, value: neck }, { time: last.time, value: neck }]],
          marks: [{ time: a.time, text: '어깨', pos: 'above' }, { time: b.time, text: '머리', pos: 'above' }, { time: d.time, text: '어깨', pos: 'above' }],
        });
      }
    }
  }
  const ihs = three(pv.lows);
  if (ihs) {
    const [a, b, d] = ihs;
    if (b.price <= a.price * 0.97 && b.price <= d.price * 0.97 && Math.abs(a.price - d.price) / a.price <= 0.06) {
      let neck = -Infinity;
      for (let i = a.i; i <= d.i; i++) neck = Math.max(neck, c[i].high);
      if (neck >= Math.max(a.price, d.price) * 1.04 && last.close >= b.price) {
        out.push({
          key: 'invHeadShoulders',
          name: '역헤드앤숄더',
          dir: 'up',
          status: last.close > neck ? '목선 돌파' : '형성 중',
          desc: '가운데 저점({b})이 양쪽 저점({a}, {d})보다 낮습니다. 그 사이 고점(목선)은 {neck}입니다.',
          values: { neck, a: a.price, b: b.price, d: d.price },
          lines: [[pt(a), pt(b)], [pt(b), pt(d)], [{ time: a.time, value: neck }, { time: last.time, value: neck }]],
          marks: [{ time: a.time, text: '어깨', pos: 'below' }, { time: b.time, text: '머리', pos: 'below' }, { time: d.time, text: '어깨', pos: 'below' }],
        });
      }
    }
  }
  // 깃발: 15봉 안에 15% 넘게 오른 뒤(깃대), 3~20봉 동안 깃대의 절반 넘게 내주지 않고 쉬어 감
  if (n > 45) {
    let p = n - 22;
    for (let i = n - 22; i <= n - 5; i++) if (c[i].high >= c[p].high) p = i;
    let base = Infinity;
    for (let i = Math.max(0, p - 15); i < p; i++) base = Math.min(base, c[i].low);
    const top = c[p].high;
    let floor = Infinity;
    let over = false;
    for (let i = p + 1; i < n - 1; i++) {
      floor = Math.min(floor, c[i].low);
      if (c[i].close > top) over = true;
    }
    if (top / base - 1 >= 0.15 && !over && floor >= top - (top - base) * 0.5 && last.low >= top - (top - base) * 0.5) {
      out.push({
        key: 'flag',
        name: '깃발',
        dir: 'up',
        status: last.close > top ? '상단 돌파' : '쉬어 가는 중',
        desc: `짧은 기간에 ${((top / base - 1) * 100).toFixed(0)}% 오른 뒤({base} → {top}) 크게 내주지 않고 쉬어 가고 있습니다.`,
        values: { base, top },
        lines: [[{ time: c[p].time, value: top }, { time: last.time, value: top }]],
        marks: [{ time: c[p].time, text: '깃대 끝', pos: 'above' }],
      });
    }
  }
  // 컵앤핸들: 둥글게 12~40% 내려갔다가 왼쪽 높이 근처까지 돌아온 뒤(컵), 얕게 쉬어 감(손잡이)
  if (n > 135) {
    let L = n - 130;
    for (let i = n - 130; i <= n - 40; i++) if (c[i].high > c[L].high) L = i;
    let R = L + 30;
    for (let i = L + 30; i <= n - 4; i++) if (c[i].high >= c[R].high) R = i;
    let B = L;
    for (let i = L; i <= R; i++) if (c[i].low < c[B].low) B = i;
    const rimL = c[L].high;
    const rimR = c[R].high;
    const depth = 1 - c[B].low / rimL;
    let floor = Infinity;
    let over = false;
    for (let i = R + 1; i < n - 1; i++) {
      floor = Math.min(floor, c[i].low);
      if (c[i].close > Math.max(rimL, rimR)) over = true;
    }
    const half = rimR - (rimR - c[B].low) * 0.5;
    if (R <= n - 4 && R >= n - 28 && depth >= 0.12 && depth <= 0.4 && B - L >= 15 && R - B >= 15 && rimR >= rimL * 0.95 && rimR <= rimL * 1.05 && !over && floor >= half && last.low >= half) {
      const rim = Math.max(rimL, rimR);
      out.push({
        key: 'cupHandle',
        name: '컵앤핸들',
        dir: 'up',
        status: last.close > rim ? '손잡이 돌파' : '손잡이 형성 중',
        desc: `{rim}에서 ${(depth * 100).toFixed(0)}% 내려갔다가 다시 올라와 얕게 쉬어 가고 있습니다.`,
        values: { rim, low: c[B].low },
        lines: [[{ time: c[L].time, value: rim }, { time: last.time, value: rim }]],
        marks: [{ time: c[L].time, text: '컵 왼쪽', pos: 'above' }, { time: c[B].time, text: '바닥', pos: 'below' }, { time: c[R].time, text: '컵 오른쪽', pos: 'above' }],
      });
    }
  }
  return out;
}

export function analyze(c) {
  const pv = pivots(c);
  return { signals: signals(c), levels: levels(c, pv), trendlines: trendlines(c, pv), patterns: patterns(c, pv) };
}

// ── 글로 풀기(화면 목록·AI 자료 공용). fmt: 가격 → 글자 ──
const day = (t) => new Date(t * 1000).toISOString().slice(5, 16).replace('T', ' ').replace(/ 00:00$/, '').replace('-', '.');
const signed = (v, d = 1) => `${v > 0 ? '+' : ''}${v.toFixed(d)}%`;
export const patternText = (p, fmt) => p.desc.replace(/\{(\w+)\}/g, (_, k) => fmt(p.values[k]));
export function trendName(t) {
  if (t.kind === 'support') return t.slopePct >= 0 ? '상승 추세선(저점 연결)' : '낮아지는 저점 연결선';
  return t.slopePct <= 0 ? '하락 추세선(고점 연결)' : '높아지는 고점 연결선';
}
export function describe(a, fmt) {
  return {
    patterns: a.patterns.map((p) => `${p.name} · ${p.status} — ${patternText(p, fmt)}`),
    levels: a.levels.map((l) => `${l.kind === 'resistance' ? '저항선' : '지지선'} ${fmt(l.price)} — ${l.touches}번 닿음, 현재가 대비 ${signed(l.gapPct)}`),
    trendlines: a.trendlines.map(
      (t) => `${trendName(t)} — 봉마다 ${signed(t.slopePct, 2)}, 지금 선 값 ${fmt(t.to.value)} (현재가는 선보다 ${signed(t.gapPct)}), ${t.touches}번 닿음`,
    ),
    signals: a.signals
      .slice(-6)
      .reverse()
      .map((s) => `${day(s.time)} ${s.label}${s.type === 'golden' || s.type === 'dead' ? '(이평 20·60)' : ''}${s.ratio ? ` (평소의 ${s.ratio.toFixed(1)}배)` : ''}`),
  };
}
