// 시세·검색·재무·뉴스 출처를 한곳에서 감싼다.
//  - 코인: 업비트 공식 공개 API (키 불필요)
//  - 한국·미국 주식 검색·현재가·봉 차트·재무·뉴스: 네이버 금융 화면용 API (임시 — 공식 계약 API 아님)
//  - 미국 주식 15분봉만: 야후 파이낸스 차트 API (임시 — 공식 계약 API 아님)
// 공개 서비스로 내보내기 전에 주식 쪽은 한국투자증권 오픈API·공공데이터포털 등 공식 출처로 바꿔야 한다.
// 바꿀 때는 이 파일의 함수 모양(반환 형식)만 지키면 나머지 코드는 그대로다.

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131 Safari/537.36';
const NAVER_KR = 'https://m.stock.naver.com/api';
const NAVER_WORLD = 'https://api.stock.naver.com';
const YAHOO = 'https://query1.finance.yahoo.com/v8/finance/chart';
const UPBIT = 'https://api.upbit.com/v1';

export class UpstreamError extends Error {}
export class BadInput extends Error {}

// ── 짧은 메모리 캐시: 같은 요청이 몰려도 출처를 두드리지 않게 ──
const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && hit.exp > now) return hit.val;
  const val = fn();
  cache.set(key, { exp: now + ttlMs, val });
  try {
    return await val;
  } catch (e) {
    cache.delete(key);
    throw e;
  }
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cache) if (v.exp <= now) cache.delete(k);
}, 60_000).unref();

async function getJson(url, ua = UA) {
  let res;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': ua, Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    throw new UpstreamError(`출처 응답 없음: ${new URL(url).host}`);
  }
  if (!res.ok) throw new UpstreamError(`출처 오류 ${res.status}: ${new URL(url).host}`);
  return res.json();
}

const num = (v) => {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  const n = Number(String(v).replace(/[,\s]/g, ''));
  return Number.isFinite(n) ? n : null;
};

// 뉴스 글에 섞여 오는 HTML 문자 표기(&quot; 등)를 원래 글자로
const ENT = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'", nbsp: ' ', middot: '·', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
const plain = (v) =>
  String(v ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/gi, (m, k) => ENT[k.toLowerCase()] ?? m)
    .trim();

// ── 입력 검증 ──
const RE = {
  kr: /^[0-9A-Z]{6}$/,
  us: /^[A-Za-z0-9][A-Za-z0-9.\-]{0,14}$/,
  coin: /^KRW-[A-Z0-9]{1,15}$/,
  sym: /^[A-Z0-9][A-Z0-9.\-]{0,11}$/,
};
export const MARKETS = ['kr', 'us', 'coin'];
export const TIMEFRAMES = ['m15', 'd', 'w', 'M'];

export function checkItem(market, code) {
  if (!MARKETS.includes(market)) throw new BadInput('시장 값이 올바르지 않습니다');
  if (typeof code !== 'string' || !RE[market].test(code)) throw new BadInput('종목 코드가 올바르지 않습니다');
}
export function cleanSym(sym) {
  return typeof sym === 'string' && RE.sym.test(sym) ? sym : null;
}
export function cleanEx(ex) {
  return typeof ex === 'string' && /^[A-Za-z]{2,10}$/.test(ex) ? ex.toUpperCase() : null;
}

// ── 코인 이름표 ──
function coinNames() {
  return cached('upbit:markets', 3600_000, async () => {
    const list = await getJson(`${UPBIT}/market/all?is_details=false`);
    const map = new Map();
    for (const m of list) if (m.market.startsWith('KRW-')) map.set(m.market, { ko: m.korean_name, en: m.english_name });
    return map;
  });
}

// ── 검색 ──
export async function search(market, query) {
  const text = String(query || '').trim().slice(0, 40);
  if (!text) return [];
  if (market === 'coin') {
    const names = await coinNames();
    const lower = text.toLowerCase();
    const out = [];
    for (const [code, n] of names) {
      const sym = code.slice(4);
      if (n.ko.includes(text) || n.en.toLowerCase().includes(lower) || sym.toLowerCase().includes(lower)) {
        out.push({ market, code, name: n.ko, sym, ex: 'UPBIT' });
      }
    }
    // 이름·기호가 정확히 같은 것 → 그 말로 시작하는 것 → 나머지 순
    const score = (it) =>
      it.name === text || it.sym.toLowerCase() === lower ? 0 : it.name.startsWith(text) || it.sym.toLowerCase().startsWith(lower) ? 1 : 2;
    out.sort((a, b) => score(a) - score(b));
    return out.slice(0, 20);
  }
  const data = await cached(`ac:${text}`, 60_000, () =>
    getJson(`https://ac.stock.naver.com/ac?q=${encodeURIComponent(text)}&target=stock`),
  );
  const nation = market === 'kr' ? 'KOR' : 'USA';
  return (data.items || [])
    .filter((it) => it.nationCode === nation && it.category === 'stock')
    .map((it) =>
      market === 'kr'
        ? { market, code: it.code, name: it.name, sym: it.code, ex: it.typeCode }
        : { market, code: it.reutersCode, name: it.name, sym: it.code, ex: it.typeCode },
    )
    .filter((it) => RE[market].test(it.code))
    .slice(0, 20);
}

// ── 시장별 상위 목록(왼쪽 목록) ──
export function ranking(market) {
  return cached(`rank:${market}`, 20_000, async () => {
    if (market === 'coin') {
      const [names, tickers] = await Promise.all([
        coinNames(),
        getJson(`${UPBIT}/ticker/all?quote_currencies=KRW`),
      ]);
      return tickers
        .sort((a, b) => b.acc_trade_price_24h - a.acc_trade_price_24h)
        .slice(0, 40)
        .map((t) => ({
          market,
          code: t.market,
          name: names.get(t.market)?.ko || t.market,
          sym: t.market.slice(4),
          ex: 'UPBIT',
          price: t.trade_price,
          changePct: t.signed_change_rate * 100,
        }));
    }
    const pages =
      market === 'kr'
        ? [
            [`${NAVER_KR}/stocks/marketValue/KOSPI?page=1&pageSize=25`, 'KOSPI'],
            [`${NAVER_KR}/stocks/marketValue/KOSDAQ?page=1&pageSize=15`, 'KOSDAQ'],
          ]
        : [
            [`${NAVER_WORLD}/stock/exchange/NASDAQ/marketValue?page=1&pageSize=20`, 'NASDAQ'],
            [`${NAVER_WORLD}/stock/exchange/NYSE/marketValue?page=1&pageSize=20`, 'NYSE'],
          ];
    const lists = await Promise.all(pages.map(([u]) => getJson(u)));
    const out = [];
    lists.forEach((data, i) => {
      for (const s of data.stocks || []) {
        if (s.stockEndType && s.stockEndType !== 'stock') continue;
        out.push({
          market,
          code: market === 'kr' ? s.itemCode : s.reutersCode,
          name: s.stockName,
          sym: market === 'kr' ? s.itemCode : s.symbolCode,
          ex: pages[i][1],
          price: num(s.closePrice),
          changePct: num(s.fluctuationsRatio),
        });
      }
    });
    return out.filter((it) => RE[market].test(it.code));
  });
}

// ── 현재가 + 주요 수치 ──
export function quote(market, code) {
  checkItem(market, code);
  return cached(`quote:${market}:${code}`, 8_000, async () => {
    if (market === 'coin') {
      const [names, arr] = await Promise.all([coinNames(), getJson(`${UPBIT}/ticker?markets=${code}`)]);
      const t = arr[0];
      if (!t) throw new UpstreamError('종목을 찾지 못했습니다');
      return {
        market,
        code,
        name: names.get(code)?.ko || code,
        sym: code.slice(4),
        ex: 'UPBIT',
        currency: 'KRW',
        price: t.trade_price,
        change: t.signed_change_price,
        changePct: t.signed_change_rate * 100,
        status: 'OPEN',
        infos: [
          { key: '전일', value: t.prev_closing_price },
          { key: '시가', value: t.opening_price },
          { key: '고가', value: t.high_price },
          { key: '저가', value: t.low_price },
          { key: '24시간 거래량', value: t.acc_trade_volume_24h },
          { key: '24시간 거래대금', value: t.acc_trade_price_24h, money: true },
          { key: '52주 최고', value: t.highest_52_week_price, note: t.highest_52_week_date },
          { key: '52주 최저', value: t.lowest_52_week_price, note: t.lowest_52_week_date },
        ],
      };
    }
    if (market === 'kr') {
      const [basic, integ] = await Promise.all([
        getJson(`${NAVER_KR}/stock/${code}/basic`),
        getJson(`${NAVER_KR}/stock/${code}/integration`),
      ]);
      return {
        market,
        code,
        name: basic.stockName,
        sym: code,
        ex: basic.stockExchangeType?.name || null,
        currency: 'KRW',
        price: num(basic.closePrice),
        change: num(basic.compareToPreviousClosePrice),
        changePct: num(basic.fluctuationsRatio),
        status: basic.marketStatus,
        infos: (integ.totalInfos || []).map((x) => ({ key: x.key, value: x.value })),
      };
    }
    const basic = await getJson(`${NAVER_WORLD}/stock/${encodeURIComponent(code)}/basic`);
    return {
      market,
      code,
      name: basic.stockName,
      nameEn: basic.stockNameEng,
      sym: basic.symbolCode,
      ex: basic.stockExchangeType?.name || null,
      currency: basic.currencyType?.code || 'USD',
      price: num(basic.closePrice),
      change: num(basic.compareToPreviousClosePrice),
      changePct: num(basic.fluctuationsRatio),
      status: basic.marketStatus,
      infos: (basic.stockItemTotalInfos || []).map((x) => ({ key: x.key, value: x.value })),
    };
  });
}

// 알림 검사·관심 종목용 가벼운 현재가
export async function priceOf(market, code) {
  const qt = await quote(market, code);
  return { price: qt.price, change: qt.change, changePct: qt.changePct };
}

// ── 봉 차트 ──
// 반환: [{ time(초, 시장 현지 시각을 UTC 로 본 값), open, high, low, close, volume }]
const YAHOO_TF = { m15: 'range=5d&interval=15m' };

async function yahooCandles(symbol, tf) {
  // 야후는 긴 브라우저 UA 를 429 로 막는다. 짧은 UA 로 부른다.
  const data = await getJson(`${YAHOO}/${encodeURIComponent(symbol)}?${YAHOO_TF[tf]}&includePrePost=false`, 'Mozilla/5.0');
  const r = data.chart?.result?.[0];
  if (!r || !r.timestamp) throw new UpstreamError('차트 자료가 없습니다');
  const off = r.meta.gmtoffset || 0;
  const qd = r.indicators.quote[0];
  const out = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    const o = qd.open[i];
    const c = qd.close[i];
    if (o == null || c == null || qd.high[i] == null || qd.low[i] == null) continue;
    let t = r.timestamp[i] + off;
    if (tf !== 'm15') t -= t % 86400;
    if (out.length && out[out.length - 1].time >= t) {
      // 같은 날 봉이 두 번 오면(장중 마지막 봉) 뒤의 값으로 덮는다
      if (out[out.length - 1].time === t) out.pop();
      else continue;
    }
    out.push({ time: t, open: o, high: qd.high[i], low: qd.low[i], close: c, volume: qd.volume[i] || 0 });
  }
  return out;
}

const UPBIT_TF = { m15: ['minutes/15', 200, 1], d: ['days', 200, 2], w: ['weeks', 200, 1], M: ['months', 200, 1] };

async function upbitCandles(code, tf) {
  const [path, count, pages] = UPBIT_TF[tf];
  let rows = [];
  let to = '';
  for (let p = 0; p < pages; p++) {
    const part = await getJson(`${UPBIT}/candles/${path}?market=${code}&count=${count}${to}`);
    if (!part.length) break;
    rows = rows.concat(part);
    to = `&to=${encodeURIComponent(part[part.length - 1].candle_date_time_utc + 'Z')}`;
    if (part.length < count) break;
  }
  const seen = new Set();
  const out = [];
  for (const c of rows) {
    let t = Math.floor(Date.parse(c.candle_date_time_kst + 'Z') / 1000);
    if (tf !== 'm15') t -= t % 86400;
    if (seen.has(t)) continue;
    seen.add(t);
    out.push({
      time: t,
      open: c.opening_price,
      high: c.high_price,
      low: c.low_price,
      close: c.trade_price,
      volume: c.candle_acc_trade_volume,
    });
  }
  return out.sort((a, b) => a.time - b.time);
}

// 네이버 금융 차트: 한국 전 봉 종류, 미국 일·주·월봉
const NAVER_TF = { m15: ['minute15', 8], d: ['day', 730], w: ['week', 1830], M: ['month', 14000] };
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '') + '0000';

async function naverCandles(market, code, tf) {
  const [path, days] = NAVER_TF[tf];
  const kind = market === 'kr' ? 'domestic' : 'foreign';
  const now = Date.now();
  const rows = await getJson(
    `${NAVER_WORLD}/chart/${kind}/item/${encodeURIComponent(code)}/${path}` +
      `?startDateTime=${ymd(new Date(now - days * 86400_000))}&endDateTime=${ymd(new Date(now + 2 * 86400_000))}`,
  );
  const out = [];
  for (const r of rows || []) {
    const s = String(r.localDateTime || r.localDate || '');
    if (s.length < 8) continue;
    const t =
      Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +(s.slice(8, 10) || 0), +(s.slice(10, 12) || 0)) / 1000;
    const close = r.closePrice ?? r.currentPrice;
    if (close == null || r.openPrice == null) continue;
    if (out.length && out[out.length - 1].time >= t) continue;
    out.push({ time: t, open: r.openPrice, high: r.highPrice, low: r.lowPrice, close, volume: r.accumulatedTradingVolume || 0 });
  }
  return out;
}

export function candles(market, code, tf, { sym } = {}) {
  checkItem(market, code);
  if (!TIMEFRAMES.includes(tf)) throw new BadInput('봉 종류가 올바르지 않습니다');
  return cached(`candles:${market}:${code}:${tf}`, tf === 'm15' ? 20_000 : 60_000, async () => {
    if (market === 'coin') return upbitCandles(code, tf);
    if (market === 'us' && tf === 'm15') {
      // 네이버는 해외 분봉을 주지 않는다 → 미국 15분봉만 야후
      const s = cleanSym(sym) || code.replace(/\.[A-Za-z]{1,2}$/, '').toUpperCase();
      return yahooCandles(s.replace(/[./]/g, '-'), tf);
    }
    return naverCandles(market, code, tf);
  });
}

// ── 재무 ──
// 반환: { unit, periods:[{key,title,estimate}], rows:[{title, values:[문자열|null]}] }
export function finance(market, code, period) {
  checkItem(market, code);
  if (market === 'coin') return Promise.resolve(null);
  const p = period === 'quarter' ? 'quarter' : 'annual';
  return cached(`fin:${market}:${code}:${p}`, 3600_000, async () => {
    const raw =
      market === 'kr'
        ? await getJson(`${NAVER_KR}/stock/${code}/finance/${p}`)
        : await getJson(`${NAVER_WORLD}/stock/${encodeURIComponent(code)}/finance/${p}`);
    const info = market === 'kr' ? raw.financeInfo : raw;
    if (!info?.trTitleList?.length) return null;
    const periods = info.trTitleList.map((t) => ({
      key: t.key,
      title: String(t.title).replace(/\.$/, ''),
      estimate: t.isConsensus === 'Y',
    }));
    const rows = (info.rowList || []).map((r) => ({
      title: r.title,
      values: periods.map((pd) => {
        const v = r.columns?.[pd.key]?.value;
        return v == null || v === '' || v === '-' ? null : String(v);
      }),
    }));
    return { unit: market === 'kr' ? '억원, %, 배, 원' : raw.unit || 'USD(백만)', periods, rows };
  });
}

// ── 뉴스 ──
export function news(market, code) {
  checkItem(market, code);
  if (market === 'coin') return Promise.resolve([]);
  return cached(`news:${market}:${code}`, 300_000, async () => {
    if (market === 'kr') {
      const raw = await getJson(`${NAVER_KR}/news/stock/${code}?pageSize=12&page=1`);
      const out = [];
      for (const group of raw || []) {
        for (const it of group.items || []) {
          out.push({
            title: plain(it.titleFull || it.title),
            source: it.officeName,
            time: it.datetime,
            summary: plain(it.body),
            url: /^https:\/\/n\.news\.naver\.com\//.test(it.mobileNewsUrl || '') ? it.mobileNewsUrl : null,
          });
        }
      }
      return out.slice(0, 12);
    }
    const raw = await getJson(`${NAVER_WORLD}/news/worldStock/${encodeURIComponent(code)}?pageSize=12&page=1`);
    return (raw || []).slice(0, 12).map((it) => ({
      title: plain(it.tit),
      source: it.ohnm,
      time: String(it.dt || '').slice(0, 12),
      summary: plain(it.subcontent),
      url: null,
    }));
  });
}
