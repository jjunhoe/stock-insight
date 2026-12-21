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
  KIS_PAPER_APP_KEY: 'mock-paper-key',
  KIS_PAPER_APP_SECRET: 'mock-paper-secret',
  KIS_PAPER_ACCOUNT: '9999999901',
  DB_NAME: 'stock_insight_test',
  OWNER_EMAIL: 'owner@example.test',
  TRADE_PIN: '135790',
  TRADE_MAX_KRW: '10000',
  TRADE_LIVE: '1',
  TRADE_ENV: 'live',
  TRADE_PAPER_MAX_KRW: '',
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
  process.env.TRADE_ENV = 'live';
  process.env.KIS_PAPER_APP_KEY = 'mock-paper-key';
  process.env.TRADE_LIVE = '1';
  process.env.TRADE_PIN = '135790';
  process.env.SECONDARY_PIN = '246802';
  await db.q('DELETE FROM trade_orders');
});

const send = async (path, body, headers = {}) => {
  const res = await fetch(`${base}/trade${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...headers }, body: JSON.stringify({ env: process.env.TRADE_ENV === 'live' ? 'live' : 'paper', ...body }) });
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

// ── 모의투자 ──
test('모의투자가 기본이고, 실전 잠금과 상관없이 모의 계좌로만 나간다', async () => {
  process.env.TRADE_LIVE = '0';
  for (const v of ['', 'LIVE', 'paper']) {
    process.env.TRADE_ENV = v;
    mock.state.sent = [];
    mock.state.orders = [];
    assert.equal((await buy({ qty: 20 })).status, 200); // 실전 한도 1만 원이 아니라 모의 한도를 쓴다
    assert.deepEqual([mock.state.sent[0].tr, mock.state.sent[0].CANO], ['VTTC0012U', '99999999']);
  }
  const st = await (await fetch(`${base}/trade/status`)).json();
  assert.deepEqual([st.env, st.locked, st.max], ['paper', null, 10_000_000]);
});
test('모의 키가 없으면 실전 키로 대신하지 않고 막는다', async () => {
  process.env.TRADE_ENV = 'paper';
  process.env.KIS_PAPER_APP_KEY = '';
  await blocked(buy({ qty: 1 }), 423);
});
test('화면과 서버의 모의·실전이 다르거나 빠져 있으면 주문하지 않는다', async () => {
  await blocked(buy({ env: 'paper' }), 409);
  await blocked(buy({ env: undefined }), 409);
  process.env.TRADE_ENV = 'paper';
  await blocked(buy({ env: 'live' }), 409);
});
test('모의에서 확인이 필요한 주문은 실전을 막지 않고, 기록도 섞이지 않는다', async () => {
  process.env.TRADE_ENV = 'paper';
  mock.state.mode = 'drop';
  assert.equal((await buy({ qty: 1 })).status, 502);
  mock.state.mode = 'ok';
  assert.equal((await buy({ qty: 1 })).status, 409);
  process.env.TRADE_ENV = 'live';
  assert.equal((await buy({ qty: 1 })).status, 200);
  assert.deepEqual((await db.q('SELECT env, status FROM trade_orders ORDER BY id')).map((x) => [x.env, x.status]), [['paper', 'unknown'], ['live', 'accepted']]);
});

// ── 자동 매매 ──
const auto = await import('./auto.js');
const AT = (iso) => auto.setClock(() => new Date(iso)); // 한국 시간 = UTC + 9
const seedAuto = async () => {
  for (const t of ['auto_positions', 'auto_log', 'ai_bands']) await db.q(`DELETE FROM ${t}`);
  await db.q("DELETE FROM ai_scores WHERE market = 'kr'");
  await db.q("DELETE FROM ai_models WHERE market = 'kr'");
  await db.q("DELETE FROM price_bars WHERE market = 'kr' AND code LIKE '9000%'");
  await db.q("REPLACE INTO price_symbols (market, code, name, listed, last_d) VALUES ('kr', '900002', '시험하나', 1, '2026-12-16'), ('kr', '900003', '시험비싼', 1, '2026-12-16'), ('kr', '900004', '시험낮은점수', 1, '2026-12-16')");
  await db.q("INSERT INTO price_bars (market, code, d, o, h, l, c, v) VALUES ('kr', '900002', '2026-12-16', 1, 1, 1, 1000, 1), ('kr', '900003', '2026-12-16', 1, 1, 1, 21000, 1), ('kr', '900004', '2026-12-16', 1, 1, 1, 1000, 1)");
  await db.q("INSERT INTO ai_models (market, horizon, score_d, metrics, trained_at) VALUES ('kr', 5, '2026-12-16', ?, NOW())", [JSON.stringify({ verdict: 'weak', confirm: { edge: 0.001 }, band: { verdict: 'weak' } })]);
  await db.q("INSERT INTO ai_scores (market, horizon, code, pct, reasons) VALUES ('kr', 5, '900002', 97, '[]'), ('kr', 5, '900003', 99, '[]'), ('kr', 5, '900004', 60, '[]')");
  await db.q("INSERT INTO ai_bands (market, horizon, code, close, buy_p, sell_p, stop_p) VALUES ('kr', 5, '900002', 1000, 950, 1100, 880), ('kr', 5, '900003', 21000, 20000, 23000, 18000), ('kr', 5, '900004', 1000, 950, 1100, 880)");
  AT('2026-12-17T01:00:00Z'); // 목요일 10:00
};
const pos = async () => (await db.q('SELECT code, status, reason, entry, exit_p FROM auto_positions ORDER BY id'))[0];
const fill = (i, price) => Object.assign(mock.state.orders[i], { tot_ccld_qty: mock.state.orders[i].ord_qty, rmn_qty: '0', avg_prvs: String(price) });
const own = (code, qty = 1) => ({ pdno: code, prdt_name: '시험하나', hldg_qty: String(qty), ord_psbl_qty: String(qty), pchs_avg_pric: '950', pchs_amt: String(950 * qty), evlu_amt: '0', evlu_pfls_amt: '0' });
const turn = (mode, on, pin = '135790') => send('/auto', { mode, on, pin });

test('자동 매매: 켜기 전에는 아무 주문도 안 나가고, 켜려면 비밀번호가 필요하다', async () => {
  await seedAuto();
  await auto.tick();
  assert.equal(mock.state.sent.length, 0);
  assert.equal((await turn('short', true, '000000')).status, 403);
  assert.deepEqual(auto.isOn(), { short: false, long: false });
  user = { email: 'other@example.test' };
  assert.equal((await turn('short', true)).status, 404);
  assert.equal(mock.state.sent.length, 0);
});
test('자동 매매: 매수가에 사고, 매도가에 걸고, 손절가 아래면 정리한다', async () => {
  await seedAuto();
  assert.equal((await turn('short', true)).on.short, true);
  await auto.tick();
  // 점수 99 는 한 종목 몫(1만 원 ÷ 2)을 넘어 빠지고, 점수 60 은 상위 5% 밖이라 빠진다
  assert.deepEqual(mock.state.sent.map((o) => [o.PDNO, o.ORD_UNPR, o.ORD_QTY]), [['900002', '950', '1']]);
  assert.equal((await pos()).status, 'buying');
  await auto.tick();
  assert.equal(mock.state.sent.length, 1); // 걸려 있는 동안 또 내지 않는다
  fill(0, 950);
  mock.state.holdings = [own('900002')];
  await auto.tick();
  assert.deepEqual([(await pos()).status, (await pos()).entry], ['holding', 950]);
  await auto.tick();
  assert.deepEqual([mock.state.sent[1].tr, mock.state.sent[1].ORD_UNPR], ['TTTC0011U', '1100']);
  await auto.tick();
  assert.equal(mock.state.sent.length, 2);
  mock.state.price = 870; // 손절가 880 아래
  await auto.tick();
  assert.equal(mock.state.orders[1].cncl_yn, 'Y'); // 걸어 둔 매도 주문은 취소
  assert.deepEqual([mock.state.sent[2].tr, mock.state.sent[2].ORD_UNPR], ['TTTC0011U', '848']);
  assert.deepEqual([(await pos()).status, (await pos()).reason], ['closing', 'stop']);
  fill(0, 868);
  mock.state.holdings = [];
  await auto.tick();
  assert.deepEqual(await pos(), { code: '900002', status: 'done', reason: 'stop', entry: 950, exit_p: 868 });
  await auto.tick();
  assert.equal(mock.state.sent.length, 3); // 같은 점수 날짜로 다시 사지 않는다
  const st = await (await fetch(`${base}/trade/auto`)).json();
  assert.ok(st.log.some((l) => l.text.includes('손절가')) && st.past.length === 1);
  await turn('short', false);
});
test('자동 매매: 장 밖·주말·오래된 점수에는 사지 않고, 안 사진 주문은 기한이 지나면 접는다', async () => {
  await seedAuto();
  await turn('short', true);
  for (const t of ['2026-12-17T11:00:00Z', '2026-12-16T23:00:00Z', '2026-12-19T01:00:00Z']) {
    AT(t); // 20:00, 08:00, 토요일
    await auto.tick();
  }
  assert.equal(mock.state.sent.length, 0);
  AT('2026-12-21T01:00:00Z'); // 월요일: 수요일 점수는 오래됐다
  await auto.tick();
  assert.equal(mock.state.sent.length, 0);
  await turn('short', false);
  await turn('short', true);
  AT('2026-12-17T01:00:00Z');
  await auto.tick();
  assert.equal(mock.state.sent.length, 1);
  AT('2026-12-21T01:00:00Z'); // 매수 대기(2거래일 = 12-18)가 지남. 어제 주문은 오늘 목록에 없다
  mock.state.orders = [];
  await auto.tick();
  assert.deepEqual([(await pos()).status, (await pos()).reason, mock.state.sent.length], ['cancelled', 'expired', 1]);
  await turn('short', false);
});
test('자동 매매: 보유 기간이 끝나면 팔고, 끄면 걸어 둔 매수를 취소하고 멈춘다', async () => {
  await seedAuto();
  await turn('short', true);
  await auto.tick();
  fill(0, 950);
  mock.state.holdings = [own('900002')];
  await auto.tick(); // holding, 12-17 + 5거래일 = 12-24
  AT('2026-12-24T05:00:00Z'); // 14:00: 아직
  mock.state.orders = [];
  await auto.tick();
  assert.equal(mock.state.sent.at(-1).ORD_UNPR, '1100');
  AT('2026-12-24T06:05:00Z'); // 15:05
  await auto.tick();
  assert.deepEqual([(await pos()).status, (await pos()).reason, mock.state.sent.at(-1).ORD_UNPR], ['closing', 'time', '975']);

  await seedAuto();
  mock.state.holdings = [];
  mock.state.orders = [];
  mock.state.sent = [];
  await turn('short', false);
  await turn('short', true);
  await auto.tick();
  assert.equal(mock.state.sent.length, 1);
  await turn('short', false);
  assert.deepEqual([mock.state.orders[0].cncl_yn, (await pos()).status, (await pos()).reason], ['Y', 'cancelled', 'off']);
  await auto.tick();
  assert.equal(mock.state.sent.length, 1);
});
test('자동 매매: 모의에서 맡은 종목은 실전에서 보이지도 움직이지도 않는다', async () => {
  await seedAuto();
  process.env.TRADE_ENV = 'paper';
  await turn('short', true);
  await auto.tick();
  assert.ok(mock.state.sent.length > 0 && mock.state.sent.every((o) => o.tr === 'VTTC0012U' && o.CANO === '99999999'));
  assert.ok((await auto.status()).positions.length > 0);
  await turn('short', false);
  process.env.TRADE_ENV = 'live';
  const st = await auto.status();
  assert.deepEqual([st.positions.length, st.past.length, st.log.length], [0, 0, 0]);
});
test('자동 매매도 한도와 잠금을 넘지 못한다', async () => {
  await seedAuto();
  await turn('short', true);
  mock.state.holdings = [hold(9, 1000)]; // 이미 9,000원어치 보유: 남은 한도 1,000원 ÷ 2
  await auto.tick();
  assert.equal(mock.state.sent.length, 0);
  process.env.TRADE_LIVE = '0';
  mock.state.holdings = [];
  await auto.tick();
  assert.deepEqual([mock.state.sent.length, auto.isOn().short], [0, false]);
});

// 맨 끝에 둔다: 이 뒤로는 비밀번호가 10분 잠긴다
test('비밀번호를 5번 틀리면 맞는 번호도 잠긴다', async () => {
  for (let i = 0; i < 5; i++) await blocked(buy({ pin: '000000' }), 403);
  await blocked(buy(), 429);
  await blocked(buy({ pin: '246802' }), 429);
});
