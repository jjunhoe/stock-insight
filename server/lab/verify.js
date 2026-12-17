// 검증기: 매매 규칙이 과거에 실제로 맞았는지 잰다.  실행: npm run verify -- kr   /   npm run verify -- us   (생략 시 둘 다)
//
// 재는 방법
//  - 신호가 뜬 다음 날 시가에 사서 5·20·60거래일째 종가에 판다(신호 당일 종가에 살 수 있었다고 치지 않는다)
//  - 비교 기준: 같은 날 살 수 있던 모든 종목을 똑같이 사고판 평균. 시장이 다 같이 오른 덕을 빼기 위해서다
//  - 초과 수익(edge) = 신호 수익 − 기준 − 거래 비용.  하락 신호는 반대로(기준 − 신호 − 비용)
//  - 2022년까지(select)와 2023년부터(confirm)를 따로 잰다. 두 기간 모두 통과해야 믿는다
//  - 같은 시기 신호는 한 덩어리로 움직이므로, 달(60일은 분기)별 평균으로 묶어 t 값을 낸다
import '../env.js';
import { pathToFileURL } from 'node:url';
import { initDb, pool, q } from '../db.js';
import { BASE_RULES, checkSpec, findSignals } from './rules.js';

export const HORIZONS = [5, 20, 60];
const SPLIT = 20230101;
const COST = { kr: 0.0035, us: 0.0025 }; // 왕복 비용 가정: 수수료 + 거래세(한국) + 체결 오차
const MIN_VALUE = { kr: 1e9, us: 5e6 }; // 20일 평균 거래대금 하한(원 / 달러). 실제로 사고팔기 어려운 종목 제외
const CAP = 1; // 한 건의 수익은 ±100% 로 자른다. 몇 건의 폭등이 평균을 좌우하지 못하게
const MIN_PEERS = 50; // 그날 비교할 종목이 이보다 적으면 쓰지 않는다

// 가격이 이어지지 않는 자리(반영 안 된 분할·긴 거래정지 뒤 재개)에서 잘라 따로 본다
export function segments(c, market) {
  const [lo, hi] = market === 'kr' ? [0.69, 1.31] : [0.2, 3];
  const out = [];
  let from = 0;
  for (let i = 1; i <= c.length; i++) {
    const r = i < c.length ? c[i].close / c[i - 1].close : 0;
    if (i === c.length || r < lo || r > hi) {
      if (i - from >= 80) out.push(c.slice(from, i));
      from = i;
    }
  }
  return out;
}

// 한 구간에서 (1) 기준 평균에 들어갈 수익 (2) 규칙별 신호의 수익을 모은다
export function scan(c, market, specs, onBase, onHit) {
  const n = c.length;
  const ok = new Array(n).fill(false);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += c[i].close * c[i].volume;
    if (i >= 20) sum -= c[i - 20].close * c[i - 20].volume;
    ok[i] = i >= 60 && sum / 20 >= MIN_VALUE[market];
  }
  // 다음 날 상한가로 시작하면 살 수 없다고 본다(한국)
  const canBuy = (i) => ok[i] && i + 1 < n && !(market === 'kr' && c[i + 1].open / c[i].close >= 1.29);
  const ret = (i, h) => (i + h < n ? Math.min(CAP, c[i + h].close / c[i + 1].open - 1) : null);
  for (let i = 0; i < n; i++) {
    if (!canBuy(i)) continue;
    HORIZONS.forEach((h, x) => {
      const r = ret(i, h);
      if (r != null) onBase(x, c[i].day, r);
    });
  }
  findSignals(c, specs, (i) => ok[i]).forEach((hits, s) => {
    for (const i of hits) {
      if (!canBuy(i)) continue;
      HORIZONS.forEach((h, x) => {
        const r = ret(i, h);
        if (r != null) onHit(s, x, c[i].day, r);
      });
    }
  });
}

// hits: [{day, r}], base(day) → 그날 기준 수익(없으면 null)
export function summarizeHits(hits, base, { dir, cost, horizon }) {
  const nets = [];
  let edgeSum = 0;
  let wins = 0;
  const buckets = new Map();
  let from = Infinity;
  let to = 0;
  for (const { day, r } of hits) {
    const b = base(day);
    if (b == null) continue;
    const edge = (dir === 'up' ? r - b : b - r) - cost;
    const net = dir === 'up' ? r - cost : r;
    nets.push(net);
    if (dir === 'up' ? net > 0 : r < 0) wins++;
    edgeSum += edge;
    const ym = Math.floor(day / 100);
    const key = horizon > 20 ? Math.floor(ym / 100) * 10 + Math.ceil((ym % 100) / 3) : ym;
    const g = buckets.get(key) || { s: 0, n: 0 };
    g.s += edge;
    g.n++;
    buckets.set(key, g);
    from = Math.min(from, day);
    to = Math.max(to, day);
  }
  const n = nets.length;
  if (!n) return { n: 0 };
  nets.sort((a, b) => a - b);
  const means = [...buckets.values()].map((g) => g.s / g.n);
  const m = means.reduce((a, b) => a + b, 0) / means.length;
  const sd = Math.sqrt(means.reduce((a, b) => a + (b - m) ** 2, 0) / (means.length - 1));
  return {
    n,
    winRate: wins / n,
    avgNet: nets.reduce((a, b) => a + b, 0) / n,
    medianNet: nets[Math.floor(n / 2)],
    p5Net: nets[Math.floor(n * 0.05)],
    edge: edgeSum / n,
    t: means.length >= 12 && sd > 0 ? m / (sd / Math.sqrt(means.length)) : null,
    from,
    to,
  };
}

async function seedRules() {
  for (const r of BASE_RULES) {
    checkSpec(r.spec);
    await pool.query(
      'INSERT INTO trade_rules (rule_key, name, dir, descr, spec) VALUES (?) AS n ON DUPLICATE KEY UPDATE name = n.name, dir = n.dir, descr = n.descr, spec = n.spec',
      [[r.rule_key, r.name, r.dir, r.descr, JSON.stringify(r.spec)]],
    );
  }
}

const dash = (d) => `${String(d).slice(0, 4)}-${String(d).slice(4, 6)}-${String(d).slice(6, 8)}`;

export async function verifyMarket(market) {
  await seedRules();
  const rules = [];
  for (const r of await q('SELECT rule_key, name, dir, spec FROM trade_rules WHERE active = 1 ORDER BY created_at, rule_key')) {
    try {
      rules.push({ ...r, spec: checkSpec(typeof r.spec === 'string' ? JSON.parse(r.spec) : r.spec) });
    } catch (e) {
      console.warn(`규칙 건너뜀 ${r.rule_key}: ${e.message}`);
    }
  }
  const specs = rules.map((r) => r.spec);
  const codes = (await q('SELECT code FROM price_symbols WHERE market = ? AND bars >= 80 ORDER BY code', [market])).map((r) => r.code);
  if (!codes.length) throw new Error(`${market} 시세가 없습니다. 먼저 npm run prices -- ${market}`);
  const base = HORIZONS.map(() => new Map()); // 날짜 → {s, n}
  const hits = rules.map(() => HORIZONS.map(() => []));
  const t0 = Date.now();
  let cuts = 0;
  for (let k = 0; k < codes.length; k++) {
    const rows = await q(
      'SELECT YEAR(d) * 10000 + MONTH(d) * 100 + DAY(d) AS day, o, h, l, c, v FROM price_bars WHERE market = ? AND code = ? ORDER BY d',
      [market, codes[k]],
    );
    const c = rows.map((r) => ({ day: r.day, time: r.day, open: r.o, high: r.h, low: r.l, close: r.c, volume: Number(r.v) }));
    const segs = segments(c, market);
    cuts += Math.max(0, segs.length - 1);
    for (const s of segs) {
      scan(
        s,
        market,
        specs,
        (x, day, r) => {
          const g = base[x].get(day);
          if (g) {
            g.s += r;
            g.n++;
          } else base[x].set(day, { s: r, n: 1 });
        },
        (ri, x, day, r) => hits[ri][x].push({ day, r }),
      );
    }
    if ((k + 1) % 1000 === 0) console.log(`[${market}] ${k + 1}/${codes.length} · ${Math.round((Date.now() - t0) / 1000)}초`);
  }
  const now = new Date();
  const out = [];
  rules.forEach((rule, ri) =>
    HORIZONS.forEach((horizon, x) => {
      const baseOf = (day) => {
        const g = base[x].get(day);
        return g && g.n >= MIN_PEERS ? g.s / g.n : null;
      };
      for (const period of ['select', 'confirm']) {
        const part = hits[ri][x].filter((h) => h.day < SPLIT === (period === 'select'));
        const s = summarizeHits(part, baseOf, { dir: rule.dir, cost: COST[market], horizon });
        out.push([market, rule.rule_key, horizon, period, s.n, s.winRate ?? null, s.avgNet ?? null, s.medianNet ?? null, s.p5Net ?? null, s.edge ?? null, s.t ?? null, s.n ? dash(s.from) : null, s.n ? dash(s.to) : null, now]);
      }
    }),
  );
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await conn.query('DELETE FROM rule_results WHERE market = ?', [market]);
    await conn.query(
      'INSERT INTO rule_results (market, rule_key, horizon, period, n, win_rate, avg_net, median_net, p5_net, edge, t_stat, from_d, to_d, run_at) VALUES ?',
      [out],
    );
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
  console.log(`[${market}] 종목 ${codes.length}개 · 규칙 ${rules.length}개 · 끊긴 자리 ${cuts}곳 · ${Math.round((Date.now() - t0) / 1000)}초`);
}

// 두 기간을 합쳐 판정한다. 화면·모델이 같은 기준을 쓴다
export function verdict(sel, con) {
  if (!sel || !con || sel.n < 200 || con.n < 200 || sel.t == null || con.t == null) return 'few';
  if (sel.edge > 0 && con.edge > 0 && sel.t >= 2 && con.t >= 2) return 'pass';
  if (sel.edge < 0 && con.edge < 0 && sel.t <= -2 && con.t <= -2) return 'bad';
  return 'weak';
}

export async function results(market) {
  const rows = await q(
    `SELECT r.rule_key AS ruleKey, t.name, t.dir, t.descr, t.source_url AS sourceUrl,
            (SELECT COUNT(*) FROM rule_sources s WHERE s.rule_key = r.rule_key) AS videos, r.horizon, r.period, r.n,
            r.win_rate AS winRate, r.avg_net AS avgNet, r.median_net AS medianNet, r.p5_net AS p5Net, r.edge, r.t_stat AS t,
            DATE_FORMAT(r.from_d, '%Y-%m-%d') AS fromD, DATE_FORMAT(r.to_d, '%Y-%m-%d') AS toD, r.run_at AS runAt
     FROM rule_results r JOIN trade_rules t ON t.rule_key = r.rule_key WHERE r.market = ?`,
    [market],
  );
  const map = new Map();
  for (const { ruleKey, name, dir, descr, sourceUrl, videos, horizon, period, runAt, ...s } of rows) {
    const key = `${ruleKey}:${horizon}`;
    if (!map.has(key)) map.set(key, { ruleKey, name, dir, descr, sourceUrl, videos, horizon });
    map.get(key)[period] = s;
  }
  const [info] = await q(
    `SELECT COUNT(*) AS symbols, SUM(bars) AS bars, DATE_FORMAT(MIN(first_d), '%Y-%m-%d') AS fromD, DATE_FORMAT(MAX(last_d), '%Y-%m-%d') AS toD
     FROM price_symbols WHERE market = ? AND bars > 0`,
    [market],
  );
  return {
    info: { ...info, bars: Number(info.bars || 0), cost: COST[market], runAt: rows[0]?.runAt || null },
    items: [...map.values()].map((x) => ({ ...x, verdict: verdict(x.select, x.confirm) })),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const markets = process.argv[2] ? [process.argv[2]] : ['kr', 'us'];
  if (markets.some((m) => !['kr', 'us'].includes(m))) {
    console.error('시장은 kr 또는 us 입니다');
    process.exit(1);
  }
  await initDb();
  for (const m of markets) await verifyMarket(m);
  await pool.end();
}
