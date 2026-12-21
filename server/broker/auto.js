// 자동 매매: AI 가 정한 매수가에 주문을 걸고, 사지면 매도가에 팔고, 손절가 아래로 내려가거나 보유 기간이 끝나면 정리한다.
//  - 주인이 화면에서 비밀번호를 넣어 켠 동안에만 움직인다. 서버를 다시 켜면 꺼진 상태로 시작한다.
//  - 모든 주문은 trade.js 의 place() 를 지난다: 한도·현금·하루 주문 수·가격 검사가 사람 주문과 똑같이 걸린다.
//  - 한 종목 1주씩, 모드마다 TRADE_AUTO_POSITIONS(기본 2)종목까지.
//  - 평일 9:00~15:20(한국 시간)에만 주문한다. 휴장일은 증권사가 거절하면 그날은 쉰다.
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool, q } from '../db.js';

const HORIZON = { short: 5, long: 60 };
const BUY_DAYS = { short: 2, long: 5 }; // learn.js 의 BUY_DAYS 와 같다
const NAME = { short: '단타', long: '장투' };
const MIN_PCT = 95; // 점수 상위 5% 안에서만 고른다
const OPEN = 9 * 60;
const CLOSE = 15 * 60 + 20;
const maxPos = () => Math.max(1, Math.min(5, Number(process.env.TRADE_AUTO_POSITIONS) || 2));

const on = { short: false, long: false };
const fails = new Map(); // `${id}:${날짜}` → 실패 횟수
const tried = {}; // 모드별로 이미 살 종목을 골라 본 점수 날짜
let restDay = null; // 휴장으로 보이는 날
let clock = () => new Date();
let deps = null;
let refreshing = false;
let refreshDay = null;
export const setClock = (fn) => (clock = fn);
export const isOn = () => ({ ...on });

const tickKr = (p) => (p < 2000 ? 1 : p < 5000 ? 5 : p < 20000 ? 10 : p < 50000 ? 50 : p < 200000 ? 100 : p < 500000 ? 500 : 1000);
const down = (p) => Math.floor(p / tickKr(p)) * tickKr(p);
const won = (v) => `${Math.round(v).toLocaleString()}원`;

export function kst(d) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return { ymd: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute), weekend: p.weekday === 'Sat' || p.weekday === 'Sun', ms: d.getTime() };
}
export function addWeekdays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  while (n > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) n--;
  }
  return d.toISOString().slice(0, 10);
}

const D = (col, as) => `DATE_FORMAT(${col}, '%Y-%m-%d') AS ${as}`;
const COLS = `id, mode, code, name, qty, ${D('signal_d', 'signalD')}, buy_p AS buy, sell_p AS sell, stop_p AS stop, ${D('buy_until', 'buyUntil')}, ${D('sell_by', 'sellBy')},
  status, order_no AS orderNo, ${D('order_d', 'orderD')}, entry, exit_p AS exitP, reason, touched`;
const openPositions = () => q(`SELECT ${COLS} FROM auto_positions WHERE env = ? AND status IN ('buying', 'holding', 'closing') ORDER BY id`, [deps.env()]);
async function set(p, fields) {
  const keys = Object.keys(fields);
  await pool.query(`UPDATE auto_positions SET ${keys.map((k) => `${k} = ?`).join(', ')}, touched = ? WHERE id = ?`, [...keys.map((k) => fields[k]), clock().getTime(), p.id]);
}
async function log(mode, text) {
  await q('INSERT INTO auto_log (env, mode, text, at) VALUES (?, ?, ?, ?)', [deps.env(), mode, String(text).slice(0, 300), new Date(clock().getTime())]);
}

// 주문 한 건. 실패하면 기록만 하고, 같은 종목은 하루 세 번까지만 다시 시도한다
async function send(p, side, price, now) {
  const key = `${p.id}:${now.ymd}`;
  if ((fails.get(key) || 0) >= 3) return false;
  try {
    const r = await deps.place({ nonce: crypto.randomUUID(), side, code: p.code, price, qty: p.qty });
    await set(p, { order_no: r.no || null, order_d: now.ymd });
    return true;
  } catch (e) {
    fails.set(key, (fails.get(key) || 0) + 1);
    await log(p.mode, `${p.name} ${side === 'buy' ? '매수' : '매도'} ${won(price)} 주문 실패: ${e.message}`);
    if (/장운영|휴장|장종료|장이 열리지/.test(e.message)) restDay = now.ymd;
    if (e.status === 409) {
      // 접수 여부를 모르는 주문이 있다: 사람이 확인할 때까지 모두 멈춘다
      on.short = on.long = false;
      await log(p.mode, '접수 여부를 모르는 주문이 있어 자동 매매를 껐습니다. 한국투자 앱에서 확인해 주세요');
    }
    return false;
  }
}

async function step(p, acc, now) {
  const o = p.orderNo && p.orderD === now.ymd ? acc.today.find((x) => x.no === p.orderNo) : null;
  const working = !!o && o.left > 0 && !o.cancelled && !o.rejected;
  const held = (acc.holdings.find((h) => h.code === p.code)?.qty || 0) >= p.qty;
  const age = now.ms - Number(p.touched);
  const clear = { order_no: null, order_d: null };

  if (p.status === 'buying') {
    if ((o && o.side === 'buy' && o.filled >= p.qty) || (!working && held)) {
      const entry = Math.round(o?.avg || p.buy);
      await set(p, { status: 'holding', entry, sell_by: addWeekdays(now.ymd, HORIZON[p.mode]), ...clear });
      return log(p.mode, `${p.name} ${won(entry)}에 샀습니다. 매도가 ${won(p.sell)}, 손절가 ${won(p.stop)}`);
    }
    if (working) return;
    if (now.ymd > p.buyUntil) {
      await set(p, { status: 'cancelled', reason: 'expired', ...clear });
      return log(p.mode, `${p.name} 매수가 ${won(p.buy)}까지 내려오지 않아 사지 않았습니다`);
    }
    return void (await send(p, 'buy', p.buy, now));
  }

  const sold = !!o && o.side === 'sell' && o.filled >= p.qty;
  if (sold || (!held && !working && age > 600_000)) {
    const exitP = sold ? Math.round(o.avg || o.price) : null;
    const reason = sold ? p.reason || 'target' : 'manual';
    await set(p, { status: 'done', exit_p: exitP, reason, ...clear });
    const gain = exitP && p.entry ? ` (${exitP >= p.entry ? '+' : ''}${(((exitP - p.entry) / p.entry) * 100).toFixed(1)}%)` : '';
    const how = { target: '매도가에 팔았습니다', stop: '손절가 아래로 내려가 팔았습니다', time: '보유 기간이 끝나 팔았습니다', manual: '계좌에서 사라져 정리했습니다(직접 파신 것으로 봅니다)' }[reason];
    return log(p.mode, `${p.name} ${exitP ? `${won(exitP)}${gain} ` : ''}${how}`);
  }

  const cur = await deps.price(p.code);
  if (!(cur > 0)) return;
  if (p.status === 'holding') {
    const why = cur <= p.stop ? 'stop' : now.ymd > p.sellBy || (now.ymd === p.sellBy && now.min >= 15 * 60) ? 'time' : null;
    if (why) {
      if (working) await deps.cancel(o);
      await set(p, { status: 'closing', reason: why, ...clear });
      await log(p.mode, why === 'stop' ? `${p.name} 현재가 ${won(cur)}가 손절가 ${won(p.stop)} 아래라 팝니다` : `${p.name} 보유 기간이 끝나 팝니다`);
      return void (await send(p, 'sell', down(cur * 0.975), now));
    }
    // 매도가가 오늘 닿을 수 없는 곳(상한가 밖)이면 주문을 걸지 않고 지켜본다
    if (!working && p.sell <= cur * 1.25) await send(p, 'sell', p.sell, now);
    return;
  }
  // closing: 팔릴 때까지. 3분 넘게 안 팔리면 취소하고 더 낮은 값에 다시 낸다
  if (working) {
    if (age > 180_000) {
      await deps.cancel(o);
      await set(p, clear);
    }
    return;
  }
  await send(p, 'sell', down(cur * 0.975), now);
}

// 새로 살 종목: 가장 최근 점수(전 거래일 종가 기준)에서, 한 점수 날짜에 한 번만 고른다
async function enter(mode, acc, now) {
  if (now.min >= 15 * 60) return;
  const { model, items } = await deps.picks(mode);
  if (!model || tried[mode] === model.scoreD) return;
  tried[mode] = model.scoreD;
  if (now.ymd > addWeekdays(model.scoreD, 1)) return log(mode, `AI 점수가 ${model.scoreD} 기준이라 오래돼서 새로 사지 않습니다`);
  const [{ n }] = await q('SELECT COUNT(*) AS n FROM auto_positions WHERE env = ? AND mode = ? AND signal_d = ?', [deps.env(), mode, model.scoreD]);
  if (n) return;
  const open = await openPositions();
  const slots = maxPos() - open.filter((p) => p.mode === mode).length;
  if (slots <= 0) return;
  const per = Math.floor(Math.min(deps.max() - acc.used, await deps.cash()) / slots);
  const taken = new Set([...open.map((p) => p.code), ...acc.holdings.map((h) => h.code)]);
  const list = items.filter((x) => x.band && x.pct >= MIN_PCT && x.band.buy <= per && !taken.has(x.code)).slice(0, slots);
  if (!list.length) return log(mode, `점수 상위 5% 가운데 ${won(per)} 안에서 살 수 있는 종목이 없습니다`);
  for (const x of list) {
    const { insertId } = await q(
      `INSERT INTO auto_positions (env, mode, code, name, qty, signal_d, buy_p, sell_p, stop_p, buy_until, status, touched) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'buying', ?)`,
      [deps.env(), mode, x.code, x.name, model.scoreD, x.band.buy, x.band.sell, x.band.stop, addWeekdays(model.scoreD, BUY_DAYS[mode]), clock().getTime()],
    );
    const p = { id: insertId, mode, code: x.code, name: x.name, qty: 1 };
    await log(mode, `${x.name} 점수 ${Math.round(x.pct)} — 매수가 ${won(x.band.buy)}에 주문합니다(매도가 ${won(x.band.sell)}, 손절가 ${won(x.band.stop)})`);
    await send(p, 'buy', x.band.buy, now);
  }
}

// 장이 끝난 저녁에 시세를 이어 받고 점수·가격을 다시 낸다(켜져 있을 때만, 하루 한 번)
function refresh(now) {
  if (refreshing || refreshDay === now.ymd || now.weekend || now.min < 17 * 60 + 30 || process.env.KIS_MOCK_PORT) return;
  refreshDay = now.ymd;
  refreshing = true;
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const child = spawn('npm', ['run', '-s', 'daily'], { cwd: root, stdio: 'ignore' });
  const end = (ok) => {
    refreshing = false;
    log('short', ok ? '오늘 종가로 AI 점수와 가격을 새로 냈습니다' : '저녁 점수 갱신에 실패했습니다. 내일은 새로 사지 않습니다').catch(() => {});
  };
  child.on('exit', (code) => end(code === 0));
  child.on('error', () => end(false));
}

let busy = false;
export async function tick() {
  if (busy || !deps || (!on.short && !on.long)) return;
  busy = true;
  try {
    const now = kst(clock());
    if (deps.lockReason()) {
      on.short = on.long = false;
      return void (await log('short', '주문이 잠겨 자동 매매를 껐습니다'));
    }
    refresh(now);
    if (now.weekend || now.min < OPEN || now.min >= CLOSE || restDay === now.ymd) return;
    const acc = await deps.account();
    for (const p of await openPositions()) {
      if (!on[p.mode]) continue;
      try {
        await step(p, acc, now);
      } catch (e) {
        await log(p.mode, `${p.name} 확인 실패: ${e.message}`);
      }
    }
    for (const mode of ['short', 'long']) if (on[mode] && restDay !== now.ymd) await enter(mode, acc, now);
  } finally {
    busy = false;
  }
}

// 켜고 끄기. 끌 때는 아직 안 사진 매수 주문을 취소한다(가진 종목은 그대로 두며, 그 뒤는 직접 파셔야 한다)
async function turn(mode, want) {
  if (!HORIZON[mode]) throw Object.assign(new Error('단타·장투 중에서 골라 주세요'), { status: 400 });
  on[mode] = !!want;
  delete tried[mode];
  await log(mode, `${NAME[mode]} 자동 매매를 ${want ? '켰습니다' : '껐습니다'}`);
  if (want) return;
  const now = kst(clock());
  const acc = await deps.account().catch(() => null);
  for (const p of (await openPositions()).filter((x) => x.mode === mode && x.status === 'buying')) {
    const o = acc && p.orderNo && p.orderD === now.ymd ? acc.today.find((x) => x.no === p.orderNo) : null;
    if (o && o.left > 0 && !o.cancelled && !o.rejected) await deps.cancel(o).catch(() => {});
    await set(p, { status: 'cancelled', reason: 'off', order_no: null, order_d: null });
  }
}

export async function status() {
  const open = await openPositions();
  const past = await q(`SELECT ${COLS} FROM auto_positions WHERE env = ? AND status IN ('done', 'cancelled') ORDER BY id DESC LIMIT 10`, [deps.env()]);
  const logs = await q("SELECT mode, text, DATE_FORMAT(CONVERT_TZ(at, '+00:00', '+09:00'), '%m-%d %H:%i') AS at FROM auto_log WHERE env = ? ORDER BY id DESC LIMIT 30", [deps.env()]);
  return { on: isOn(), maxPos: maxPos(), minPct: MIN_PCT, positions: open, past, log: logs };
}

// trade.js 가 자기 검사 함수들을 넘겨 주며 붙인다
export function attach(router, d, { unlocked, wrap }) {
  deps = d;
  router.get('/auto', wrap(async (req, res) => res.json(await status())));
  router.post(
    '/auto',
    unlocked,
    wrap(async (req, res) => {
      await turn(String(req.body?.mode), req.body?.on === true);
      res.json(await status());
    }),
  );
}
export function startAuto(everyMs = 60_000) {
  const t = setInterval(() => tick().catch((e) => console.error('자동 매매', e.message)), everyMs);
  t.unref();
  return t;
}
