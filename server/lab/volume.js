// 거래량을 분할·병합에 맞게 바로잡는다.  실행: npm run volumes -- kr | us   (생략 시 둘 다)
//
// 왜: 시세 출처는 과거 "가격"만 분할·병합에 맞게 고치고 "거래량"은 종목에 따라 옛날 그대로 둔다.
//     그대로 가격×거래량을 쓰면 훗날 폭락해 병합한 종목이 과거에 거래가 엄청났던 것처럼 보여, 미래 정보가 검증에 샌다.
// 어떻게: 한국투자증권 공식 조회 API 의 그날 실제 거래대금 ÷ (고친 종가 × 거래량) = 배수. 배수는 분할·병합 날에만 바뀐다.
//     종목의 첫 구간을 보고 지금(1배)과 다르면, 바뀐 날을 반씩 좁혀 찾는다. 조회만 하며 주문과 무관하다.
import '../env.js';
import { pathToFileURL } from 'node:url';
import { initDb, pool, q } from '../db.js';
import { get } from '../broker/kis.js';

const PAGE = 95; // 한 번에 100일까지 온다. 우리 쪽에 빠진 날이 있을 수 있어 조금 겹친다
const GAP = 380; // 새 계정은 1초에 3건 정도로 제한된다
const EXCD = { NASDAQ: 'NAS', NYSE: 'NYS', AMEX: 'AMS' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let next = 0;
async function ask(fn) {
  for (let tryNo = 1; ; tryNo++) {
    const wait = Math.max(0, next - Date.now());
    next = Math.max(next, Date.now()) + GAP;
    if (wait) await sleep(wait);
    try {
      return await fn();
    } catch (e) {
      if (tryNo >= 6) throw e;
      await sleep(/EGW00201/.test(e.message) ? 700 : 2000 * tryNo);
    }
  }
}
// from~to(yyyymmdd) 안의 [날짜, 실제 거래대금]
async function amounts(market, s, from, to) {
  if (market === 'kr') {
    const d = await ask(() =>
      get('live', '/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice', 'FHKST03010100', () => ({
        FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: s.code, FID_INPUT_DATE_1: String(from), FID_INPUT_DATE_2: String(to), FID_PERIOD_DIV_CODE: 'D', FID_ORG_ADJ_PRC: '0',
      })),
    );
    return (d.output2 || []).map((x) => [Number(x.stck_bsop_date), Number(x.acml_tr_pbmn)]);
  }
  const d = await ask(() =>
    get('live', '/uapi/overseas-price/v1/quotations/dailyprice', 'HHDFS76240000', () => ({ AUTH: '', EXCD: EXCD[s.ex], SYMB: s.sym.replace(' ', '/'), GUBN: '0', BYMD: String(to), MODP: '1' })),
  );
  return (d.output2 || []).map((x) => [Number(x.xymd), Number(x.tamt)]);
}

const median = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
const alike = (a, b) => Math.max(a, b) / Math.min(a, b) < 1.25;

// bars: [{day, c, v}] 오래된 것부터. fetchPage(from, to) → [[day, amount]].  반환: [{from: day, f}] (그 날부터 다음 줄 전까지의 배수)
export async function findFactors(bars, fetchPage) {
  const n = bars.length;
  const at = new Map(bars.map((b, i) => [b.day, i]));
  const ratio = new Array(n).fill(null);
  const load = async (lo, hi) => {
    for (const [day, amt] of await fetchPage(bars[lo].day, bars[hi].day)) {
      const i = at.get(day);
      if (i != null && amt > 0 && bars[i].c > 0 && bars[i].v > 0) ratio[i] = amt / (bars[i].c * bars[i].v);
    }
    const got = ratio.slice(lo, hi + 1).filter((x) => x != null);
    return got.length >= Math.min(5, hi - lo + 1);
  };
  // i 근처(앞뒤 몇 봉)의 배수
  const level = (lo, hi) => {
    const got = ratio.slice(Math.max(0, lo), hi + 1).filter((x) => x != null);
    return got.length ? median(got) : null;
  };
  const marks = []; // 배수가 바뀌는 첫 봉
  // lo 쪽 배수 a, hi 쪽 배수 b 를 알 때 그 사이의 바뀌는 자리를 찾는다
  const solve = async (lo, hi, a, b, depth = 0) => {
    if (alike(a, b) || hi <= lo || depth > 30) return;
    if (hi - lo <= PAGE) {
      if (!(await load(lo, hi))) return void marks.push({ i: hi, f: b });
      // 앞은 a, 뒤는 b 에 가까워지는 자리(로그 거리 합이 가장 작은 곳)
      const la = Math.log(a);
      const lb = Math.log(b);
      let cost = 0;
      for (let i = lo; i <= hi; i++) if (ratio[i] != null) cost += Math.abs(Math.log(ratio[i]) - lb);
      let best = cost;
      let cut = lo;
      for (let i = lo; i <= hi; i++) {
        if (ratio[i] != null) cost += Math.abs(Math.log(ratio[i]) - la) - Math.abs(Math.log(ratio[i]) - lb);
        if (cost < best) {
          best = cost;
          cut = i + 1;
        }
      }
      return void marks.push({ i: Math.min(cut, hi), f: b });
    }
    const mid = (lo + hi) >> 1;
    const from = Math.max(lo, mid - (PAGE >> 1));
    const to = Math.min(hi, from + PAGE - 1);
    if (!(await load(from, to))) return void marks.push({ i: hi, f: b });
    const left = level(from, from + 8) ?? a;
    const right = level(to - 8, to) ?? b;
    await solve(lo, from, a, left, depth + 1);
    await solve(from, to, left, right, depth + 1);
    await solve(to, hi, right, b, depth + 1);
  };
  const end = Math.min(n, PAGE) - 1;
  if (!(await load(0, end))) return null; // 공식 자료가 없는 종목
  const got = ratio.slice(0, end + 1).filter((x) => x != null); // 빠진 날이 있어도 자료가 있는 날끼리 본다
  const first = median(got.slice(0, 9));
  const snap = (f) => (alike(f, 1) ? 1 : f);
  if (end < n - 1) {
    const tail = median(got.slice(-9));
    await solve(0, end, first, tail);
    await solve(end, n - 1, tail, 1);
  } else await solve(0, end, first, 1);
  marks.sort((x, y) => x.i - y.i);
  return [{ from: bars[0].day, f: snap(first) }, ...marks.map((m) => ({ from: bars[m.i].day, f: snap(m.f) }))];
}

const dash = (d) => `${String(d).slice(0, 4)}-${String(d).slice(4, 6)}-${String(d).slice(6, 8)}`;

export async function fixMarket(market) {
  const list = await q('SELECT code, sym, ex FROM price_symbols WHERE market = ? AND bars >= 80 AND volume_at IS NULL ORDER BY code', [market]);
  console.log(`[${market}] 거래량을 확인할 종목 ${list.length}개`);
  const t0 = Date.now();
  let none = 0;
  let changed = 0;
  let fail = 0;
  for (const [k, s] of list.entries()) {
    const bars = await q('SELECT YEAR(d) * 10000 + MONTH(d) * 100 + DAY(d) AS day, c, v FROM price_bars WHERE market = ? AND code = ? ORDER BY d', [market, s.code]);
    try {
      const marks = await findFactors(bars.map((b) => ({ day: b.day, c: b.c, v: Number(b.v) })), (from, to) => amounts(market, s, from, to));
      await q('DELETE FROM volume_factors WHERE market = ? AND code = ?', [market, s.code]);
      if (!marks) none++;
      else {
        if (marks.some((m) => m.f !== 1)) changed++;
        const byDay = new Map(marks.map((m) => [m.from, m]));
        await pool.query('INSERT INTO volume_factors (market, code, from_d, f) VALUES ?', [[...byDay.values()].map((m) => [market, s.code, dash(m.from), m.f])]);
      }
      await q('UPDATE price_symbols SET volume_at = NOW() WHERE market = ? AND code = ?', [market, s.code]);
    } catch (e) {
      fail++;
      if (fail <= 5) console.log(`  ${s.code}: ${e.message}`);
    }
    if ((k + 1) % 250 === 0) console.log(`[${market}] ${k + 1}/${list.length} · 고친 종목 ${changed} · 자료 없음 ${none} · 실패 ${fail} · ${Math.round((Date.now() - t0) / 60000)}분`);
  }
  console.log(`[${market}] 끝 — 고친 종목 ${changed} · 자료 없음 ${none} · 실패 ${fail}`);
}

// 검증·학습용 봉. 거래량은 바로잡은 값이다. 확인 안 된 종목은 거래대금을 믿을 수 없어 목록에서 뺀다
export async function loadCodes(market) {
  return (await q('SELECT code FROM price_symbols s WHERE market = ? AND bars >= 80 AND EXISTS (SELECT 1 FROM volume_factors f WHERE f.market = s.market AND f.code = s.code) ORDER BY code', [market])).map((r) => r.code);
}
export async function loadBars(market, code) {
  const rows = await q('SELECT YEAR(d) * 10000 + MONTH(d) * 100 + DAY(d) AS day, o, h, l, c, v FROM price_bars WHERE market = ? AND code = ? ORDER BY d', [market, code]);
  const fs = await q('SELECT YEAR(from_d) * 10000 + MONTH(from_d) * 100 + DAY(from_d) AS day, f FROM volume_factors WHERE market = ? AND code = ? ORDER BY from_d', [market, code]);
  let k = -1;
  return rows.map((r) => {
    while (k + 1 < fs.length && fs[k + 1].day <= r.day) k++;
    return { day: r.day, time: r.day, open: r.o, high: r.h, low: r.l, close: r.c, volume: Number(r.v) * (fs[Math.max(0, k)]?.f ?? 1) };
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const markets = process.argv[2] ? [process.argv[2]] : ['kr', 'us'];
  if (markets.some((m) => !['kr', 'us'].includes(m))) {
    console.error('시장은 kr 또는 us 입니다');
    process.exit(1);
  }
  await initDb();
  for (const m of markets) await fixMarket(m);
  await pool.end();
}
