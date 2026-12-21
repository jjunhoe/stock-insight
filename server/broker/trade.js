// 주인 계좌 주문의 유일한 통로. 여기 있는 검사를 모두 지나야 증권사로 나간다.
//  1. 이 컴퓨터에서 온 요청 + 주인 이메일로 로그인한 사람만
//  2. 모의투자가 기본. 실전은 TRADE_ENV=live 이면서 TRADE_LIVE=1 일 때만 + 주문마다 비밀번호(TRADE_PIN, 안 맞으면 예비 SECONDARY_PIN)
//  3. 보유분 + 대기 중 매수 + 새 매수 ≤ TRADE_MAX_KRW(모의는 TRADE_PAPER_MAX_KRW), 빚(미수) 없이 가진 현금 안에서만
//  4. 현재가에서 3% 넘게 불리한 가격은 거절(숫자 잘못 친 것), 하루 주문 20건까지
//  5. 같은 주문 두 번 보내지 않기, 접수 여부를 모르는 주문이 있으면 새 주문 중지
// 검사에 필요한 잔고·주문은 항상 증권사에서 새로 읽는다. 못 읽으면 주문하지 않는다.
import '../env.js';
import crypto from 'node:crypto';
import express from 'express';
import { q } from '../db.js';
import * as kis from './kis.js';
import { attach } from './auto.js';

// 모의투자가 기본. 정확히 TRADE_ENV=live 일 때만 실전 계좌를 쓴다(빈칸·오타는 모두 모의)
const ENV = () => (process.env.TRADE_ENV === 'live' ? 'live' : 'paper');
const DAY_ORDERS = 20;
const maxKrw = () => {
  const v = Number(ENV() === 'live' ? (process.env.TRADE_MAX_KRW ?? 10000) : process.env.TRADE_PAPER_MAX_KRW || 10_000_000);
  return Number.isFinite(v) && v > 0 ? v : 0;
};

export class TradeError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const LOCAL = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
export function isOwner(req) {
  const owner = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
  // 프록시를 거친 요청(X-Forwarded-For)도 막는다: 공개 서버에 올려도 밖에서는 열리지 않는다
  return !!owner && req.user?.email === owner && LOCAL.has(req.socket.remoteAddress) && !req.headers['x-forwarded-for'];
}
// 쓸 수 있는 비밀번호: 형식이 맞는 것만. 둘 중 하나만 있어도 된다
const pins = () => [process.env.TRADE_PIN, process.env.SECONDARY_PIN].filter((p) => /^\d{6,12}$/.test(p || ''));
function lockReason() {
  if (!kis.configured(ENV())) return ENV() === 'live' ? '.env 에 한국투자증권 실전 키와 계좌번호(KIS_LIVE_…)가 필요합니다.' : '.env 에 한국투자증권 모의투자 키와 계좌번호(KIS_PAPER_…)를 넣고 서버를 다시 켜 주세요.';
  if (!pins().length) return '.env 의 TRADE_PIN 에 숫자 6~12자리를 정해 주세요.';
  if (ENV() === 'live' && process.env.TRADE_LIVE !== '1') return '준비가 되면 .env 의 TRADE_LIVE 를 1 로 바꾸고 서버를 다시 켜세요.';
  return null;
}

// 두 비밀번호를 합쳐 5번 틀리면 10분 잠금. 잠긴 동안에는 예비 비밀번호도 받지 않는다
const pinFail = { n: 0, until: 0 };
function checkPin(pin) {
  if (pinFail.until > Date.now()) throw new TradeError(429, '비밀번호를 여러 번 틀려 10분 동안 잠겼습니다');
  const h = (v) => crypto.createHash('sha256').update(String(v ?? '')).digest();
  const given = h(pin);
  if (pins().some((p) => crypto.timingSafeEqual(given, h(p)))) {
    pinFail.n = 0;
    return;
  }
  if (++pinFail.n >= 5) {
    pinFail.n = 0;
    pinFail.until = Date.now() + 600_000;
  }
  throw new TradeError(403, '주문 비밀번호가 맞지 않습니다');
}

// 주문은 한 번에 하나씩: 동시에 눌러도 한도 검사가 겹치지 않게
let queue = Promise.resolve();
const oneByOne = (fn) => {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
};

async function broker(fn) {
  try {
    return await fn();
  } catch (e) {
    throw new TradeError(502, `증권사 조회 실패: ${e.message}`);
  }
}
async function account() {
  return broker(async () => {
    // 같은 순간에 몰아서 부르면 초당 횟수 제한에 걸린다
    const rows = await kis.holdings(ENV());
    const today = await kis.today(ENV());
    const holdings = rows.map((h) => ({ code: h.pdno, name: h.prdt_name, qty: Number(h.hldg_qty), sellable: Number(h.ord_psbl_qty), avg: Number(h.pchs_avg_pric), cost: Number(h.pchs_amt), value: Number(h.evlu_amt), pl: Number(h.evlu_pfls_amt) }));
    const waiting = today.filter((o) => o.side === 'buy' && o.left > 0 && !o.cancelled && !o.rejected);
    const used = holdings.reduce((a, h) => a + h.cost, 0) + waiting.reduce((a, o) => a + o.left * o.price, 0);
    return { holdings, today, used };
  });
}
const troubled = () => q("SELECT id, side, code, qty, price, status FROM trade_orders WHERE env = ? AND status IN ('sending', 'unknown') ORDER BY id DESC", [ENV()]);

async function place({ nonce, side, code, price, qty }) {
  if (!/^[0-9a-f-]{36}$/.test(String(nonce))) throw new TradeError(400, '주문 번호표가 올바르지 않습니다');
  if (side !== 'buy' && side !== 'sell') throw new TradeError(400, '매수·매도를 골라 주세요');
  if (!/^[0-9A-Z]{6}$/.test(String(code))) throw new TradeError(400, '한국 주식만 주문할 수 있습니다');
  if (!Number.isSafeInteger(price) || price < 1 || !Number.isSafeInteger(qty) || qty < 1 || qty > 100_000) throw new TradeError(400, '가격과 수량을 확인해 주세요');
  const total = price * qty;
  if (side === 'buy' && total > maxKrw()) throw new TradeError(400, `한 번에 ${maxKrw().toLocaleString()}원까지만 살 수 있습니다`);
  if ((await troubled()).length) throw new TradeError(409, '접수 여부를 모르는 주문이 있습니다. 먼저 확인해 주세요');
  const [{ n }] = await q("SELECT COUNT(*) AS n FROM trade_orders WHERE env = ? AND created_at > NOW() - INTERVAL 1 DAY AND status <> 'rejected'", [ENV()]);
  if (n >= DAY_ORDERS) throw new TradeError(429, `하루 주문은 ${DAY_ORDERS}건까지입니다`);

  const now = await broker(() => kis.price(ENV(), code));
  if (!(now > 0)) throw new TradeError(502, '현재가를 확인하지 못해 주문하지 않았습니다');
  if (side === 'buy' ? price > now * 1.03 : price < now * 0.97) throw new TradeError(400, `현재가 ${now.toLocaleString()}원과 차이가 큽니다. 가격을 다시 확인해 주세요`);
  const acc = await account();
  if (side === 'buy') {
    if (acc.used + total > maxKrw()) throw new TradeError(400, `한도를 넘습니다. 남은 한도는 ${Math.max(0, maxKrw() - acc.used).toLocaleString()}원입니다`);
    const { cash } = await broker(() => kis.buyableKr(ENV(), code));
    if (!(cash >= total)) throw new TradeError(400, `계좌의 주문 가능 현금이 부족합니다(${cash.toLocaleString()}원)`);
  } else {
    const have = acc.holdings.find((h) => h.code === code)?.sellable || 0;
    if (qty > have) throw new TradeError(400, `팔 수 있는 수량은 ${have.toLocaleString()}주입니다`);
  }

  let id;
  try {
    ({ insertId: id } = await q('INSERT INTO trade_orders (env, nonce, side, code, qty, price) VALUES (?, ?, ?, ?, ?, ?)', [ENV(), nonce, side, code, qty, price]));
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') throw new TradeError(409, '이미 보낸 주문입니다');
    throw e;
  }
  const finish = (status, no, msg) => q('UPDATE trade_orders SET status = ?, order_no = ?, message = ? WHERE id = ?', [status, no, msg && msg.slice(0, 300), id]);
  try {
    const o = await kis.order(ENV(), side, code, qty, price);
    await finish('accepted', o.no || null, null);
    return { no: o.no };
  } catch (e) {
    if (e.sent) {
      await finish('unknown', null, e.message);
      throw new TradeError(502, '주문이 접수됐는지 알 수 없습니다. 다시 누르지 말고 한국투자 앱에서 확인해 주세요');
    }
    await finish('rejected', null, e.message);
    throw new TradeError(400, `증권사가 주문을 거절했습니다: ${e.message}`);
  }
}

async function cancel(no) {
  const o = (await account()).today.find((x) => x.no === String(no));
  if (!o || !(o.left > 0) || o.cancelled || o.rejected) throw new TradeError(400, '취소할 수 있는 주문이 아닙니다');
  try {
    await kis.cancel(ENV(), o);
  } catch (e) {
    throw new TradeError(502, e.sent ? '취소가 접수됐는지 알 수 없습니다. 주문 목록을 확인해 주세요' : `증권사가 취소를 거절했습니다: ${e.message}`);
  }
}

export const tradeRouter = express.Router();
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

// 주인이 아니면 이런 주소가 있다는 것도 알리지 않는다
tradeRouter.use((req, res, next) => {
  if (!isOwner(req)) return res.status(404).json({ error: '없는 주소입니다' });
  // 다른 사이트가 주인의 브라우저로 주문을 넣지 못하게 출처를 확인한다
  if (req.method !== 'GET') {
    let host = null;
    try {
      host = new URL(req.headers.origin).host;
    } catch {
      // 출처가 없으면 host 는 null 로 남아 아래에서 막힌다
    }
    if (host !== req.headers.host) return res.status(403).json({ error: '이 사이트에서 보낸 요청이 아닙니다' });
  }
  next();
});

// AI 점수가 높은 한국 종목. 추천일 뿐이고, 사는 것은 사람이 비밀번호를 넣어 /order 로 보낼 때만이다
const HORIZON = { short: 5, long: 60 };
export async function picks(mode) {
  const h = HORIZON[mode];
  if (!h) throw new TradeError(400, '단타·장투 중에서 골라 주세요');
  const [m] = await q("SELECT DATE_FORMAT(score_d, '%Y-%m-%d') AS scoreD, metrics FROM ai_models WHERE market = 'kr' AND horizon = ?", [h]);
  if (!m) return { model: null, items: [] };
  const items = await q(
    `SELECT s.code, p.name, s.pct, s.reasons, b.c AS close, a.buy_p, a.sell_p, a.stop_p FROM ai_scores s
       JOIN price_symbols p ON p.market = s.market AND p.code = s.code AND p.listed = 1
       JOIN price_bars b ON b.market = s.market AND b.code = s.code AND b.d = p.last_d
       LEFT JOIN ai_bands a ON a.market = s.market AND a.horizon = s.horizon AND a.code = s.code
      WHERE s.market = 'kr' AND s.horizon = ? ORDER BY s.pct DESC, s.code LIMIT 150`,
    [h],
  );
  const x = typeof m.metrics === 'string' ? JSON.parse(m.metrics) : m.metrics;
  return {
    model: { scoreD: m.scoreD, horizon: h, verdict: x.verdict, edge: x.confirm?.edge ?? null, band: x.band || null },
    items: items.map(({ buy_p: buy, sell_p: sell, stop_p: stop, ...r }) => ({ ...r, reasons: typeof r.reasons === 'string' ? JSON.parse(r.reasons) : r.reasons, band: buy ? { buy, sell, stop } : null })),
  };
}
tradeRouter.get('/picks', wrap(async (req, res) => res.json(await picks(String(req.query.mode)))));
tradeRouter.get(
  '/now',
  wrap(async (req, res) => {
    const code = String(req.query.code || '');
    if (!/^[0-9A-Z]{6}$/.test(code)) throw new TradeError(400, '한국 주식만 주문할 수 있습니다');
    res.json({ price: await broker(() => kis.price(ENV(), code)) });
  }),
);

tradeRouter.get(
  '/status',
  wrap(async (req, res) => {
    if (!kis.configured(ENV())) throw new TradeError(503, lockReason());
    const acc = await account();
    const { cash } = await broker(() => kis.buyableKr(ENV(), '005930'));
    res.json({ env: ENV(), locked: lockReason(), max: maxKrw(), left: Math.max(0, maxKrw() - acc.used), cash, holdings: acc.holdings, today: acc.today, troubled: await troubled() });
  }),
);
const unlocked = (req, res, next) => {
  // 모의 화면을 열어 둔 채 서버가 실전으로 바뀌면, 모의인 줄 알고 누른 주문이 진짜로 나갈 수 있다
  if (req.body?.env !== ENV()) return next(new TradeError(409, '모의·실전 설정이 화면과 다릅니다. 새로고침한 뒤 다시 해 주세요'));
  const why = lockReason();
  if (why) return next(new TradeError(423, `주문이 잠겨 있습니다. ${why}`));
  try {
    checkPin(req.body?.pin);
  } catch (e) {
    return next(e);
  }
  next();
};
tradeRouter.post('/order', unlocked, wrap(async (req, res) => res.json(await oneByOne(() => place(req.body)))));
tradeRouter.post(
  '/cancel',
  unlocked,
  wrap(async (req, res) => {
    await oneByOne(() => cancel(req.body?.no));
    res.json({ ok: true });
  }),
);
// 접수 여부를 모르던 주문을 사람이 앱에서 확인했다고 표시
tradeRouter.post(
  '/settle',
  wrap(async (req, res) => {
    await q("UPDATE trade_orders SET status = 'rejected', message = '주인이 앱에서 확인함' WHERE id = ? AND env = ? AND status IN ('sending', 'unknown')", [Number(req.body?.id) || 0, ENV()]);
    res.json({ ok: true });
  }),
);

// 자동 매매: 켜고 끄는 것만 비밀번호를 받고, 그 뒤 주문은 위의 place() 검사를 그대로 지난다
attach(
  tradeRouter,
  {
    place: (o) => oneByOne(() => place(o)),
    cancel: (o) => oneByOne(() => kis.cancel(ENV(), o)),
    account,
    cash: async () => (await broker(() => kis.buyableKr(ENV(), '005930'))).cash,
    price: (code) => broker(() => kis.price(ENV(), code)),
    picks,
    max: maxKrw,
    lockReason,
    env: ENV,
  },
  { unlocked, wrap },
);
