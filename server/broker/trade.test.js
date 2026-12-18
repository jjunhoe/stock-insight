// 주문 안전장치 시험. 가짜 증권사와 시험용 DB 만 쓴다.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { startMock } from './mock.js';

const mock = await startMock();
Object.assign(process.env, {
  KIS_MOCK_PORT: String(mock.port),
  KIS_LIVE_APP_KEY: 'mock-key',
  KIS_LIVE_APP_SECRET: 'mock-secret',
  KIS_LIVE_ACCOUNT: '0000000001',
  DB_NAME: 'stock_insight_test',
  OWNER_EMAIL: 'owner@example.test',
  TRADE_PIN: '135790',
  TRADE_MAX_KRW: '10000',
  TRADE_LIVE: '1',
});
const db = await import('../db.js');
const { tradeRouter, isOwner, TradeError } = await import('./trade.js');

let user = { email: 'owner@example.test' };
let base;
let server;
before(async () => {
  await db.initDb();
  const app = express();
  app.use(express.json(), (req, res, next) => ((req.user = user), next()));
  app.use('/trade', tradeRouter);
  app.use((e, req, res, next) => res.status(e instanceof TradeError ? e.status : 500).json({ error: e.message }));
  await new Promise((r) => (server = app.listen(0, '127.0.0.1', r)));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.close();
  mock.close();
  await db.pool.end();
});
beforeEach(async () => {
  user = { email: 'owner@example.test' };
  Object.assign(mock.state, { price: 1000, cash: 50_000, holdings: [], orders: [], sent: [], mode: 'ok' });
  process.env.TRADE_LIVE = '1';
  process.env.TRADE_PIN = '135790';
  process.env.SECONDARY_PIN = '246802';
  await db.q('DELETE FROM trade_orders');
});

const send = async (path, body, headers = {}) => {
  const res = await fetch(`${base}/trade${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
};
const buy = (x = {}, h) => send('/order', { nonce: crypto.randomUUID(), side: 'buy', code: '005930', price: 1000, qty: 5, pin: '135790', ...x }, h);
const hold = (qty, avg) => ({ pdno: '005930', prdt_name: '시험', hldg_qty: String(qty), ord_psbl_qty: String(qty), pchs_avg_pric: String(avg), pchs_amt: String(qty * avg), evlu_amt: '0', evlu_pfls_amt: '0' });
const blocked = async (p, status) => {
  const r = await p;
  assert.equal(r.status, status, r.error);
  assert.equal(mock.state.sent.length, 0);
};

test('한도 안의 매수는 현금 지정가로 한 번 나간다', async () => {
  assert.equal((await buy()).status, 200);
  assert.equal(mock.state.sent.length, 1);
  const { tr, PDNO, ORD_DVSN, ORD_QTY, ORD_UNPR } = mock.state.sent[0];
  assert.deepEqual([tr, PDNO, ORD_DVSN, ORD_QTY, ORD_UNPR], ['TTTC0012U', '005930', '00', '5', '1000']);
});
test('한도: 한 번에, 보유분 합산, 대기 주문 합산 모두 막는다', async () => {
  await blocked(buy({ qty: 11 }), 400);
  mock.state.holdings = [hold(6, 1000)];
  await blocked(buy(), 400);
  mock.state.holdings = [];
  assert.equal((await buy({ qty: 6 })).status, 200);
  assert.equal((await buy()).status, 400);
  assert.equal(mock.state.sent.length, 1);
});
test('동시에 두 번 눌러도 한도를 넘지 않는다', async () => {
  const r = await Promise.all([buy({ qty: 7 }), buy({ qty: 7 })]);
  assert.deepEqual(r.map((x) => x.status).sort(), [200, 400]);
  assert.equal(mock.state.sent.length, 1);
});
test('같은 번호표는 두 번 나가지 않는다', async () => {
  const nonce = crypto.randomUUID();
  await buy({ nonce, qty: 1 });
  assert.equal((await buy({ nonce, qty: 1 })).status, 409);
  assert.equal(mock.state.sent.length, 1);
});
test('잠금·남의 계정·다른 사이트·프록시·이상한 값은 막는다', async () => {
  process.env.TRADE_LIVE = '0';
  await blocked(buy(), 423);
  process.env.TRADE_LIVE = '1';
  await blocked(buy({}, { Origin: 'https://evil.example' }), 403);
  await blocked(buy({}, { 'X-Forwarded-For': '127.0.0.1' }), 404);
  await blocked(buy({ qty: -5 }), 400);
  await blocked(buy({ qty: 1.5 }), 400);
  await blocked(buy({ price: '1000' }), 400);
  await blocked(buy({ code: 'AAPL.O' }), 400);
  user = { email: 'other@example.test' };
  await blocked(buy(), 404);
  user = null;
  await blocked(buy(), 404);
  assert.equal(isOwner({ user: null, socket: {}, headers: {} }), false);
});
test('현재가와 동떨어진 가격, 현금 부족, 없는 주식 매도는 막는다', async () => {
  await blocked(buy({ price: 1100, qty: 1 }), 400);
  await blocked(buy({ side: 'sell', price: 900, qty: 1 }), 400);
  await blocked(buy({ side: 'sell', qty: 1 }), 400);
  mock.state.cash = 100;
  await blocked(buy(), 400);
  mock.state.cash = 50_000;
  mock.state.mode = 'down';
  await blocked(buy(), 502);
});
test('가진 주식은 팔 수 있다', async () => {
  mock.state.holdings = [hold(3, 1000)];
  assert.equal((await buy({ side: 'sell', qty: 3 })).status, 200);
  assert.equal(mock.state.sent[0].tr, 'TTTC0011U');
});
test('접수 여부를 모르면 새 주문을 멈추고, 확인하면 풀린다', async () => {
  mock.state.mode = 'drop';
  assert.equal((await buy({ qty: 1 })).status, 502);
  mock.state.mode = 'ok';
  assert.equal((await buy({ qty: 1 })).status, 409);
  assert.equal(mock.state.sent.length, 1);
  const [{ id }] = await db.q("SELECT id FROM trade_orders WHERE status = 'unknown'");
  await send('/settle', { id });
  assert.equal((await buy({ qty: 1 })).status, 200);
});
test('증권사 거절은 실패로 남고 다음 주문을 막지 않는다', async () => {
  mock.state.mode = 'reject';
  const r = await buy({ qty: 1 });
  assert.equal(r.status, 400);
  assert.match(r.error, /장운영일자/);
  mock.state.mode = 'ok';
  assert.equal((await buy({ qty: 1 })).status, 200);
});
test('대기 중인 주문을 취소하면 한도가 돌아온다', async () => {
  const { no } = await buy({ qty: 9 });
  assert.equal((await send('/cancel', { no, pin: '135790' })).status, 200);
  assert.equal((await buy({ qty: 9 })).status, 200);
});
test('예비 비밀번호도 되고, 둘 다 없거나 형식이 틀리면 막는다', async () => {
  assert.equal((await buy({ qty: 1, pin: '246802' })).status, 200);
  process.env.TRADE_PIN = '';
  assert.equal((await buy({ qty: 1, pin: '246802' })).status, 200);
  mock.state.sent = [];
  await blocked(buy({ pin: '' }), 403);
  assert.equal((await buy({ qty: 1, pin: '246802' })).status, 200); // 틀린 횟수 되돌리기
  mock.state.sent = [];
  process.env.SECONDARY_PIN = '12';
  await blocked(buy({ pin: '12' }), 423);
  process.env.SECONDARY_PIN = '';
  await blocked(buy({ pin: '' }), 423);
});
test('비밀번호를 5번 틀리면 맞는 번호도 잠긴다', async () => {
  for (let i = 0; i < 5; i++) await blocked(buy({ pin: '000000' }), 403);
  await blocked(buy(), 429);
  await blocked(buy({ pin: '246802' }), 429);
});
test('AI 추천은 모드별로 점수 높은 순서이고, 주인만 본다', async () => {
  await db.q("DELETE FROM ai_scores WHERE market = 'kr'");
  await db.q("DELETE FROM ai_models WHERE market = 'kr'");
  await db.q("DELETE FROM price_bars WHERE market = 'kr' AND code IN ('900001', '900002')");
  await db.q("REPLACE INTO price_symbols (market, code, name, listed, last_d) VALUES ('kr', '900001', '시험하나', 1, '2026-12-16'), ('kr', '900002', '시험둘', 1, '2026-12-16')");
  await db.q("INSERT INTO price_bars (market, code, d, o, h, l, c, v) VALUES ('kr', '900001', '2026-12-16', 1, 1, 1, 3000, 1), ('kr', '900002', '2026-12-16', 1, 1, 1, 7000, 1)");
  await db.q("INSERT INTO ai_models (market, horizon, score_d, metrics, trained_at) VALUES ('kr', 5, '2026-12-16', ?, NOW())", [JSON.stringify({ verdict: 'weak', confirm: { edge: 0.001 } })]);
  await db.q("INSERT INTO ai_scores (market, horizon, code, pct, reasons) VALUES ('kr', 5, '900001', 40, '[]'), ('kr', 5, '900002', 90, '[]'), ('kr', 60, '900001', 99, '[]')");
  const get = async (path) => {
    const res = await fetch(`${base}/trade${path}`);
    return { status: res.status, ...(await res.json()) };
  };
  const short = await get('/picks?mode=short');
  assert.deepEqual(short.items.map((x) => [x.code, x.close]), [['900002', 7000], ['900001', 3000]]);
  assert.equal(short.model.verdict, 'weak');
  assert.deepEqual(await get('/picks?mode=long'), { status: 200, model: null, items: [] }); // 장투 AI 는 아직 없음
  assert.equal((await get('/picks?mode=x')).status, 400);
  assert.equal((await get('/now?code=900001')).price, 1000);
  user = { email: 'other@example.test' };
  assert.equal((await get('/picks?mode=short')).status, 404);
  assert.equal(mock.state.sent.length, 0); // 추천을 보는 것만으로는 주문이 나가지 않는다
});
