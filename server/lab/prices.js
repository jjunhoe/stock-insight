// 과거 일봉을 DB(price_bars)에 쌓는다.  실행: npm run prices -- kr   /   npm run prices -- us   (시장 생략 시 둘 다)
// 다시 실행하면 새로 생긴 날만 이어 받는다. 액면분할로 과거 가격이 바뀐 종목은 알아채서 전부 다시 받는다.
//
// 출처: 네이버 금융 화면용 API (임시 — 공식 계약 API 아님). 공식 출처(한국투자증권·공공데이터포털)로 바꿀 때는
//       listSymbols / fetchBars 두 함수만 갈아 끼우면 된다.
// 한계: 지금 상장된 종목만 받는다. 상장폐지된 종목이 빠져 있어 검증 성적이 실제보다 좋게 나올 수 있다.
import '../env.js';
import { pathToFileURL } from 'node:url';
import { initDb, pool, q } from '../db.js';

const START = '20150701'; // 한국 가격제한폭이 지금과 같은 ±30% 가 된 직후
const WORKERS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url) {
  for (let tryNo = 1; ; tryNo++) {
    let status = 0;
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (res.ok) return await res.json();
      status = res.status;
    } catch (e) {
      if (tryNo >= 4) throw new Error(`응답 없음(${e.name})`);
    }
    if (status === 404 || status === 409 || (status && tryNo >= 4)) throw new Error(`출처 오류 ${status}`);
    await sleep(1500 * 2 ** (tryNo - 1));
  }
}

const EXCHANGES = {
  kr: [['KOSPI', 'https://m.stock.naver.com/api/stocks/marketValue/KOSPI'], ['KOSDAQ', 'https://m.stock.naver.com/api/stocks/marketValue/KOSDAQ']],
  us: ['NASDAQ', 'NYSE', 'AMEX'].map((x) => [x, `https://api.stock.naver.com/stock/exchange/${x}/marketValue`]),
};

async function listSymbols(market) {
  const out = new Map();
  for (const [ex, base] of EXCHANGES[market]) {
    for (let page = 1; ; page++) {
      const data = await getJson(`${base}?page=${page}&pageSize=100`);
      const list = data.stocks || [];
      for (const s of list) {
        if (s.stockEndType !== 'stock') continue; // ETF·ETN 제외
        const code = market === 'kr' ? s.itemCode : s.reutersCode;
        if (code && code.length <= 20) out.set(code, { code, name: String(s.stockName).slice(0, 120), sym: market === 'kr' ? code : s.symbolCode, ex });
      }
      if (!list.length || page * 100 >= data.totalCount) break;
      await sleep(100);
    }
  }
  return [...out.values()];
}

// 아직 끝나지 않은 오늘 봉은 저장하지 않는다: 저장해도 되는 마지막 날짜
export function lastClosedDay(market, now = new Date()) {
  const zone = market === 'kr' ? 'Asia/Seoul' : 'America/New_York';
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  const today = `${p.year}-${p.month}-${p.day}`;
  if (Number(p.hour) >= 17) return today;
  return new Date(Date.parse(today) - 86400_000).toISOString().slice(0, 10);
}

async function fetchBars(market, code, from) {
  const kind = market === 'kr' ? 'domestic' : 'foreign';
  const end = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10).replace(/-/g, '');
  const rows = await getJson(`https://api.stock.naver.com/chart/${kind}/item/${encodeURIComponent(code)}/day?startDateTime=${from}0000&endDateTime=${end}0000`);
  const until = lastClosedDay(market);
  const byDay = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const d = `${r.localDate.slice(0, 4)}-${r.localDate.slice(4, 6)}-${r.localDate.slice(6, 8)}`;
    const [o, h, l, c, v] = [r.openPrice, r.highPrice, r.lowPrice, r.closePrice, r.accumulatedTradingVolume].map(Number);
    // 거래정지일(시가 0·거래량 0)과 앞뒤가 안 맞는 봉은 버린다
    if (d > until || !(o > 0 && h > 0 && l > 0 && c > 0 && v > 0) || h < l) continue;
    byDay.set(d, [d, o, Math.max(h, o, c), Math.min(l, o, c), c, Math.round(v)]);
  }
  return [...byDay.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
}

// 여러 종목을 동시에 쓰다 잠금이 엇갈리면 잠깐 쉬고 다시 쓴다
async function saveBars(...args) {
  for (let tryNo = 1; ; tryNo++) {
    try {
      return await saveOnce(...args);
    } catch (e) {
      if (e.code !== 'ER_LOCK_DEADLOCK' || tryNo >= 5) throw e;
      await sleep(100 * tryNo + Math.random() * 200);
    }
  }
}
async function saveOnce(market, code, bars, replace) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (replace) {
      await conn.query('DELETE FROM price_bars WHERE market = ? AND code = ?', [market, code]);
      // 분할·병합으로 과거 가격이 바뀌었으니 거래량 배수도 다시 찾게 한다
      await conn.query('DELETE FROM volume_factors WHERE market = ? AND code = ?', [market, code]);
      await conn.query('UPDATE price_symbols SET volume_at = NULL WHERE market = ? AND code = ?', [market, code]);
    }
    for (let i = 0; i < bars.length; i += 1000) {
      const part = bars.slice(i, i + 1000).map((b) => [market, code, ...b]);
      await conn.query(
        'INSERT INTO price_bars (market, code, d, o, h, l, c, v) VALUES ? AS n ON DUPLICATE KEY UPDATE o = n.o, h = n.h, l = n.l, c = n.c, v = n.v',
        [part],
      );
    }
    await conn.query(
      `UPDATE price_symbols s JOIN (SELECT MIN(d) a, MAX(d) b, COUNT(*) n FROM price_bars WHERE market = ? AND code = ?) x
       SET s.first_d = x.a, s.last_d = x.b, s.bars = x.n, s.synced_at = NOW(), s.error = NULL WHERE s.market = ? AND s.code = ?`,
      [market, code, market, code],
    );
    await conn.commit();
  } catch (e) {
    await conn.rollback();
    throw e;
  } finally {
    conn.release();
  }
}

async function syncOne(market, code) {
  // 이미 가진 마지막 10봉을 겹쳐 받아 종가가 그대로인지 본다
  const tail = await q(`SELECT DATE_FORMAT(d, '%Y-%m-%d') AS d, c FROM price_bars WHERE market = ? AND code = ? ORDER BY d DESC LIMIT 10`, [market, code]);
  if (tail.length) {
    const bars = await fetchBars(market, code, tail[tail.length - 1].d.replace(/-/g, ''));
    const now = new Map(bars.map((b) => [b[0], b[4]]));
    const same = tail.every((r) => now.has(r.d) && Math.abs(now.get(r.d) / r.c - 1) < 0.002);
    if (same) {
      await saveBars(market, code, bars, false);
      return 'next';
    }
  }
  const all = await fetchBars(market, code, START);
  if (!all.length) throw new Error('받은 봉이 없음');
  await saveBars(market, code, all, tail.length > 0);
  return tail.length ? 'redo' : 'full';
}

export async function syncMarket(market) {
  const symbols = await listSymbols(market);
  // 목록이 비정상적으로 짧으면(출처 장애) 상장 여부를 건드리지 않는다
  if (symbols.length < 1000) throw new Error(`${market} 종목 목록이 ${symbols.length}개뿐이라 멈춥니다`);
  await q('UPDATE price_symbols SET listed = 0 WHERE market = ?', [market]);
  for (let i = 0; i < symbols.length; i += 500) {
    await pool.query(
      'INSERT INTO price_symbols (market, code, name, sym, ex) VALUES ? AS n ON DUPLICATE KEY UPDATE name = n.name, sym = n.sym, ex = n.ex, listed = 1',
      [symbols.slice(i, i + 500).map((s) => [market, s.code, s.name, s.sym, s.ex])],
    );
  }
  console.log(`[${market}] 종목 ${symbols.length}개`);
  const count = { full: 0, next: 0, redo: 0, fail: 0 };
  // 6시간 안에 문제없이 받은 종목은 건너뛴다(중간에 끊긴 뒤 다시 실행할 때)
  const fresh = new Set(
    (await q('SELECT code FROM price_symbols WHERE market = ? AND error IS NULL AND synced_at > NOW() - INTERVAL 6 HOUR', [market])).map((r) => r.code),
  );
  const queue = symbols.filter((s) => !fresh.has(s.code));
  const total = queue.length;
  if (fresh.size) console.log(`[${market}] 방금 받은 ${fresh.size}개는 건너뜀`);
  let done = 0;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: WORKERS }, async () => {
      for (let s; (s = queue.shift()); ) {
        try {
          count[await syncOne(market, s.code)]++;
        } catch (e) {
          count.fail++;
          await q('UPDATE price_symbols SET error = ? WHERE market = ? AND code = ?', [String(e.message).slice(0, 200), market, s.code]);
        }
        if (++done % 250 === 0) console.log(`[${market}] ${done}/${total} · ${Math.round((Date.now() - t0) / 1000)}초 · 실패 ${count.fail}`);
        await sleep(120);
      }
    }),
  );
  console.log(`[${market}] 끝 — 새로 받음 ${count.full} · 이어 받음 ${count.next} · 다시 받음 ${count.redo} · 실패 ${count.fail}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const markets = process.argv[2] ? [process.argv[2]] : ['kr', 'us'];
  if (markets.some((m) => !['kr', 'us'].includes(m))) {
    console.error('시장은 kr 또는 us 입니다');
    process.exit(1);
  }
  await initDb();
  for (const m of markets) await syncMarket(m);
  await pool.end();
}
