import './env.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import cookieParser from 'cookie-parser';
import bcrypt from 'bcryptjs';
import { initDb, q } from './db.js';
import * as market from './market.js';
import * as ai from './ai.js';
import { tradeRouter, isOwner, TradeError } from './broker/trade.js';
import { startAuto } from './broker/auto.js';
import { results as labResults } from './lab/verify.js';
import { judge, MODES } from './lab/learn.js';
import { shapeResults } from './lab/shapes.js';
import { judgeCoin } from './coin/judge.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 5380);
const PROD = process.env.NODE_ENV === 'production';
const SESSION_DAYS = 30;
const MAX_WATCH = 100;
const MAX_ALERTS = 50;

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '20kb' }));
app.use(cookieParser());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);
class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ── 계정 ──
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 11);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await q(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, NOW() + INTERVAL ${SESSION_DAYS} DAY)`, [
    sha(token),
    userId,
  ]);
  res.cookie('sid', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: PROD,
    maxAge: SESSION_DAYS * 86400_000,
    path: '/',
  });
}

const loadUser = wrap(async (req, res, next) => {
  const token = req.cookies?.sid;
  if (typeof token === 'string' && /^[0-9a-f]{64}$/.test(token)) {
    const rows = await q(
      `SELECT u.id, u.email, u.nickname FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > NOW()`,
      [sha(token)],
    );
    if (rows.length) req.user = rows[0];
  }
  next();
});
const needUser = (req, res, next) => (req.user ? next() : next(new HttpError(401, '로그인이 필요합니다')));

// 로그인·가입 시도 횟수 제한(주소당 10분에 20회)
const attempts = new Map();
function limitAuth(req) {
  const now = Date.now();
  const key = req.ip;
  const rec = attempts.get(key);
  if (!rec || rec.reset < now) {
    attempts.set(key, { n: 1, reset: now + 600_000 });
    return;
  }
  if (++rec.n > 20) throw new HttpError(429, '시도가 너무 많습니다. 잠시 뒤 다시 해 주세요.');
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.reset < now) attempts.delete(k);
}, 600_000).unref();

const api = express.Router();
api.use(loadUser);

api.post(
  '/auth/signup',
  wrap(async (req, res) => {
    limitAuth(req);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const nickname = String(req.body?.nickname || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 190) throw new HttpError(400, '이메일 형식을 확인해 주세요');
    if (password.length < 8 || password.length > 72) throw new HttpError(400, '비밀번호는 8~72자로 정해 주세요');
    if (nickname.length < 2 || nickname.length > 20) throw new HttpError(400, '닉네임은 2~20자로 정해 주세요');
    const hash = await bcrypt.hash(password, 11);
    let result;
    try {
      result = await q('INSERT INTO users (email, password_hash, nickname) VALUES (?, ?, ?)', [email, hash, nickname]);
    } catch (e) {
      if (e.code === 'ER_DUP_ENTRY') throw new HttpError(409, '이미 가입된 이메일입니다');
      throw e;
    }
    await startSession(res, result.insertId);
    res.json({ user: { id: result.insertId, email, nickname } });
  }),
);

api.post(
  '/auth/login',
  wrap(async (req, res) => {
    limitAuth(req);
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const rows = await q('SELECT id, email, nickname, password_hash FROM users WHERE email = ?', [email]);
    // 없는 계정이어도 같은 시간만큼 걸리게 가짜 비교를 한 번 돌린다
    const hash = rows[0]?.password_hash || DUMMY_HASH;
    const ok = await bcrypt.compare(password.slice(0, 72), hash);
    if (!rows.length || !ok) throw new HttpError(401, '이메일 또는 비밀번호가 맞지 않습니다');
    await startSession(res, rows[0].id);
    res.json({ user: { id: rows[0].id, email: rows[0].email, nickname: rows[0].nickname } });
  }),
);

api.post(
  '/auth/logout',
  wrap(async (req, res) => {
    const token = req.cookies?.sid;
    if (typeof token === 'string') await q('DELETE FROM sessions WHERE token_hash = ?', [sha(token)]);
    res.clearCookie('sid', { path: '/' });
    res.json({ ok: true });
  }),
);

api.get('/auth/me', (req, res) => res.json({ user: req.user ? { ...req.user, owner: isOwner(req) } : null }));

// ── 시세 ──
const itemOf = (src) => {
  const mk = String(src.market || '');
  const code = String(src.code || '');
  market.checkItem(mk, code);
  return { mk, code, extra: { sym: market.cleanSym(src.sym), ex: market.cleanEx(src.ex) } };
};
const marketOf = (v) => {
  if (!market.MARKETS.includes(v)) throw new market.BadInput('시장 값이 올바르지 않습니다');
  return v;
};

api.get('/ranking', wrap(async (req, res) => res.json({ items: await market.ranking(marketOf(req.query.market)) })));
api.get('/search', wrap(async (req, res) => res.json({ items: await market.search(marketOf(req.query.market), req.query.q) })));
api.get(
  '/quote',
  wrap(async (req, res) => {
    const { mk, code } = itemOf(req.query);
    res.json(await market.quote(mk, code));
  }),
);
api.get(
  '/candles',
  wrap(async (req, res) => {
    const { mk, code, extra } = itemOf(req.query);
    res.json({ candles: await market.candles(mk, code, String(req.query.tf || 'd'), extra) });
  }),
);
api.get(
  '/finance',
  wrap(async (req, res) => {
    const { mk, code } = itemOf(req.query);
    res.json({ finance: await market.finance(mk, code, req.query.period) });
  }),
);
api.get(
  '/news',
  wrap(async (req, res) => {
    const { mk, code } = itemOf(req.query);
    res.json({ items: await market.news(mk, code) });
  }),
);

// ── 규칙 검증 결과(미리 계산해 둔 것을 읽기만 한다) ──
api.get(
  '/lab/results',
  wrap(async (req, res) => {
    const mk = marketOf(req.query.market);
    res.json(mk === 'coin' ? { info: null, items: [] } : await labResults(mk));
  }),
);

// ── 스스로 찾은 차트 모양과 그 성적 ──
api.get(
  '/lab/shapes',
  wrap(async (req, res) => {
    const mk = String(req.query.market);
    res.json(mk === 'kr' || mk === 'us' ? await shapeResults(mk) : { k: 0, items: [] });
  }),
);

// ── 코인 AI: 지금 15분봉 차트를 보고 롱·숏·쉬기 ──
api.get(
  '/coin/judge',
  wrap(async (req, res) => {
    const sym = String(req.query.sym || '').toUpperCase();
    if (!/^[A-Z0-9]{2,10}$/.test(sym)) throw new HttpError(400, '종목을 골라 주세요');
    res.json(await judgeCoin(sym));
  }),
);

// ── 단타·장투 AI 점수(미리 계산해 둔 것을 읽기만 한다) ──
api.get(
  '/lab/judge',
  wrap(async (req, res) => {
    const { mk, code } = itemOf(req.query);
    const h = Object.hasOwn(MODES, req.query.mode) ? MODES[req.query.mode] : null;
    if (!h) throw new HttpError(400, '단타·장투 중에서 골라 주세요');
    res.json(mk === 'coin' ? { model: null, item: null, top: [] } : await judge(mk, h, code));
  }),
);

// ── AI 요약 ──
const aiUse = new Map(); // 사용자별 새 AI 글 생성 횟수(시간당 20회, 요약·차트 해설 합산)
const aiRoute = (run) =>
  wrap(async (req, res) => {
    const { mk, code, extra } = itemOf(req.body || {});
    const now = Date.now();
    const rec = aiUse.get(req.user.id);
    if (rec && rec.reset > now && rec.n >= 20) throw new HttpError(429, 'AI 글은 한 시간에 20번까지 새로 만들 수 있습니다');
    const out = await run(mk, code, extra, { force: req.body?.force === true }, req);
    if (!out.cached) {
      if (!rec || rec.reset <= now) aiUse.set(req.user.id, { n: 1, reset: now + 3600_000 });
      else rec.n++;
    }
    res.json(out);
  });
api.post('/ai/report', needUser, aiRoute((mk, code, extra, opt) => ai.report(mk, code, extra, opt)));
api.post('/ai/chart', needUser, aiRoute((mk, code, extra, opt, req) => ai.chartReport(mk, code, String(req.body?.tf || 'd'), extra, opt)));

// ── 관심 종목 ──
api.get(
  '/watchlist',
  needUser,
  wrap(async (req, res) => {
    const rows = await q('SELECT id, market, code, name, sym, ex FROM watchlist WHERE user_id = ? ORDER BY id DESC', [req.user.id]);
    const items = await Promise.all(
      rows.map(async (r) => {
        try {
          return { ...r, ...(await market.priceOf(r.market, r.code)) };
        } catch {
          return { ...r, price: null, change: null, changePct: null };
        }
      }),
    );
    res.json({ items });
  }),
);

api.post(
  '/watchlist',
  needUser,
  wrap(async (req, res) => {
    const { mk, code, extra } = itemOf(req.body || {});
    const [{ n }] = await q('SELECT COUNT(*) AS n FROM watchlist WHERE user_id = ?', [req.user.id]);
    if (n >= MAX_WATCH) throw new HttpError(400, `관심 종목은 ${MAX_WATCH}개까지 담을 수 있습니다`);
    const qt = await market.quote(mk, code); // 실제 있는 종목인지 확인하면서 이름을 받아 온다
    await q('INSERT IGNORE INTO watchlist (user_id, market, code, name, sym, ex) VALUES (?, ?, ?, ?, ?, ?)', [
      req.user.id,
      mk,
      code,
      qt.name,
      qt.sym || extra.sym,
      extra.ex || qt.ex || null,
    ]);
    res.json({ ok: true });
  }),
);

api.delete(
  '/watchlist',
  needUser,
  wrap(async (req, res) => {
    const { mk, code } = itemOf(req.query);
    await q('DELETE FROM watchlist WHERE user_id = ? AND market = ? AND code = ?', [req.user.id, mk, code]);
    res.json({ ok: true });
  }),
);

// ── 가격 알림 ──
api.get(
  '/alerts',
  needUser,
  wrap(async (req, res) => {
    const items = await q(
      `SELECT id, market, code, name, sym, ex, direction, target_price AS targetPrice, active,
              triggered_at AS triggeredAt, triggered_price AS triggeredPrice, seen, created_at AS createdAt
       FROM alerts WHERE user_id = ? ORDER BY active DESC, id DESC`,
      [req.user.id],
    );
    res.json({ items });
  }),
);

api.post(
  '/alerts',
  needUser,
  wrap(async (req, res) => {
    const { mk, code, extra } = itemOf(req.body || {});
    const direction = req.body?.direction;
    const target = Number(req.body?.targetPrice);
    if (direction !== 'above' && direction !== 'below') throw new HttpError(400, '조건을 골라 주세요');
    if (!Number.isFinite(target) || target <= 0 || target > 1e15) throw new HttpError(400, '가격을 확인해 주세요');
    const [{ n }] = await q('SELECT COUNT(*) AS n FROM alerts WHERE user_id = ? AND active = 1', [req.user.id]);
    if (n >= MAX_ALERTS) throw new HttpError(400, `켜 둔 알림은 ${MAX_ALERTS}개까지입니다`);
    const qt = await market.quote(mk, code);
    await q(
      'INSERT INTO alerts (user_id, market, code, name, sym, ex, direction, target_price) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [req.user.id, mk, code, qt.name, qt.sym || extra.sym, extra.ex || qt.ex || null, direction, target],
    );
    res.json({ ok: true });
  }),
);

api.delete(
  '/alerts/:id',
  needUser,
  wrap(async (req, res) => {
    await q('DELETE FROM alerts WHERE id = ? AND user_id = ?', [Number(req.params.id) || 0, req.user.id]);
    res.json({ ok: true });
  }),
);

api.post(
  '/alerts/seen',
  needUser,
  wrap(async (req, res) => {
    await q('UPDATE alerts SET seen = 1 WHERE user_id = ? AND active = 0 AND seen = 0', [req.user.id]);
    res.json({ ok: true });
  }),
);

api.use('/trade', tradeRouter);

api.use((req, res) => res.status(404).json({ error: '없는 주소입니다' }));

app.use('/api', api);
app.use(
  '/vendor/lightweight-charts.js',
  express.static(path.join(here, '../node_modules/lightweight-charts/dist/lightweight-charts.standalone.production.js')),
);
app.use(express.static(path.join(here, '../public'), { extensions: ['html'] }));

app.use((err, req, res, next) => {
  if (err instanceof market.BadInput) return res.status(400).json({ error: err.message });
  if (err instanceof market.UpstreamError) return res.status(502).json({ error: err.message });
  if (err instanceof ai.AiUnavailable) return res.status(503).json({ error: err.message });
  if (err instanceof TradeError) return res.status(err.status).json({ error: err.message });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') return res.status(400).json({ error: '요청 형식이 올바르지 않습니다' });
  console.error(err);
  res.status(500).json({ error: '서버 오류가 났습니다' });
});

// ── 알림 검사: 30초마다 켜진 알림의 종목 현재가를 보고 조건이 맞으면 끈다 ──
async function checkAlerts() {
  const rows = await q('SELECT id, market, code, direction, target_price FROM alerts WHERE active = 1');
  const groups = new Map();
  for (const r of rows) {
    const key = `${r.market}:${r.code}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }
  for (const [key, list] of groups) {
    const [mk, code] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    let price;
    try {
      ({ price } = await market.priceOf(mk, code));
    } catch {
      continue;
    }
    if (price == null) continue;
    for (const a of list) {
      const hit = a.direction === 'above' ? price >= a.target_price : price <= a.target_price;
      if (hit) {
        await q('UPDATE alerts SET active = 0, triggered_at = NOW(), triggered_price = ? WHERE id = ? AND active = 1', [price, a.id]);
      }
    }
  }
}

await initDb();
await q('DELETE FROM sessions WHERE expires_at < NOW()');
setInterval(() => checkAlerts().catch((e) => console.error('알림 검사 실패', e.message)), 30_000);
app.listen(PORT, () => console.log(`stock-insight http://localhost:${PORT}`));
startAuto(); // 주인이 화면에서 켜기 전에는 아무 주문도 내지 않는다
