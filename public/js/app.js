import { sma, rsi, macd, bollinger, summarize } from './indicators.js';
import { analyze, describe } from './analysis.js';

const LC = window.LightweightCharts;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const MARKET_NAME = { kr: '한국', us: '미국', coin: '코인' };
const RANK_TITLE = { kr: '시가총액 상위 · 코스피/코스닥', us: '시가총액 상위 · 나스닥/뉴욕', coin: '24시간 거래대금 상위 · 업비트 원화' };
const DEFAULT_ITEM = {
  kr: { market: 'kr', code: '005930', name: '삼성전자', sym: '005930', ex: 'KOSPI' },
  us: { market: 'us', code: 'AAPL.O', name: '애플', sym: 'AAPL', ex: 'NASDAQ' },
  coin: { market: 'coin', code: 'KRW-BTC', name: '비트코인', sym: 'BTC', ex: 'UPBIT' },
};
const COLORS = { up: '#f0465a', down: '#3d8bff', ma5: '#f5b301', ma20: '#ff5fa2', ma60: '#35c28b', ma120: '#8b8fff', bb: '#6b7a90', rsi: '#c792ea', macd: '#4fc3f7', signal: '#ffb86b' };

// ── 상태: 시장마다 고른 종목·메뉴·봉 종류를 따로 기억한다 ──
const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem('si.state') || '{}');
  } catch {
    return {};
  }
})();
const state = {
  market: ['kr', 'us', 'coin'].includes(saved.market) ? saved.market : 'kr',
  mode: saved.mode === 'long' ? 'long' : 'short',
  sessions: {},
  ind: { ma5: true, ma20: true, ma60: true, ma120: false, bb: false, vol: true, rsi: true, macd: false, sig: true, lv: true, tl: true, pt: true, ...(saved.ind || {}) },
  user: null,
  quote: null,
  watch: [],
  alerts: [],
  rank: [],
};
for (const m of ['kr', 'us', 'coin']) {
  const s = saved.sessions?.[m] || {};
  state.sessions[m] = {
    item: s.item?.code ? s.item : DEFAULT_ITEM[m],
    tab: ['chart', 'judge', 'finance', 'ai', 'lab', 'trade', 'watch'].includes(s.tab) ? s.tab : 'chart',
    tf: ['m15', 'd', 'w', 'M'].includes(s.tf) ? s.tf : 'd',
    finPeriod: 'annual',
  };
}
const ses = () => state.sessions[state.market];
const item = () => ses().item;
const itemKey = () => `${state.market}:${item().code}`;
const save = () =>
  localStorage.setItem('si.state', JSON.stringify({ market: state.market, sessions: state.sessions, ind: state.ind, mode: state.mode }));

// ── 공통 도구 ──
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || '요청에 실패했습니다');
    err.status = res.status;
    throw err;
  }
  return data;
}
const itemQuery = (it = item(), extra = {}) =>
  new URLSearchParams({ market: it.market, code: it.code, sym: it.sym || '', ex: it.ex || '', ...extra }).toString();

function toast(msg, bad = false) {
  const el = document.createElement('div');
  el.className = `toast${bad ? ' bad' : ''}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 6000);
}

function digits(market, v) {
  if (market === 'us') return 2;
  if (market === 'kr') return 0;
  const a = Math.abs(v);
  if (a >= 100) return 0;
  if (a >= 1) return 2;
  if (a >= 0.01) return 4;
  return 8;
}
function fmtNum(v, d = 0) {
  return v == null || !Number.isFinite(Number(v)) ? '-' : Number(v).toLocaleString('ko-KR', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function fmtPrice(market, v) {
  if (v == null) return '-';
  const n = fmtNum(v, digits(market, v));
  return market === 'us' ? `$${n}` : `${n}원`;
}
function fmtMoney(v) {
  if (v == null) return '-';
  if (v >= 1e12) return `${fmtNum(v / 1e12, 2)}조`;
  if (v >= 1e8) return `${fmtNum(v / 1e8, 0)}억`;
  return fmtNum(v, 0);
}
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : '');
const sign = (v) => (v > 0 ? '+' : '');
const fmtPct = (v) => (v == null ? '-' : `${sign(v)}${fmtNum(v, 2)}%`);

// ── 계정 ──
function renderAccount() {
  $('#tradeTab').hidden = !state.user?.owner;
  const box = $('#account');
  if (state.user) {
    box.innerHTML = `<span class="muted">${esc(state.user.nickname)} 님</span><button class="btn small" id="logoutBtn">로그아웃</button>`;
    $('#logoutBtn').onclick = async () => {
      await api('/auth/logout', { method: 'POST' });
      state.user = null;
      state.watch = [];
      state.alerts = [];
      renderAccount();
      renderHead();
      if (ses().tab === 'watch') renderWatch();
    };
  } else {
    box.innerHTML = `<button class="btn small" id="loginBtn">로그인</button><button class="btn small primary" id="signupBtn">회원가입</button>`;
    $('#loginBtn').onclick = () => openAuth('login');
    $('#signupBtn').onclick = () => openAuth('signup');
  }
}

let authMode = 'login';
function openAuth(mode) {
  authMode = mode;
  $$('#authSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  $$('#authForm [data-only]').forEach((el) => {
    el.hidden = el.dataset.only !== mode;
    el.querySelector('input').required = el.dataset.only === mode;
  });
  $('#authForm [name=password]').autocomplete = mode === 'login' ? 'current-password' : 'new-password';
  $('#authSubmit').textContent = mode === 'login' ? '로그인' : '가입하기';
  $('#authErr').hidden = true;
  if (!$('#authDlg').open) $('#authDlg').showModal();
}
$$('#authSeg button').forEach((b) => (b.onclick = () => openAuth(b.dataset.mode)));
$('#authForm').onsubmit = async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  const btn = $('#authSubmit');
  btn.disabled = true;
  try {
    const { user } = await api(`/auth/${authMode}`, { method: 'POST', body: Object.fromEntries(f) });
    state.user = user;
    $('#authDlg').close();
    e.target.reset();
    renderAccount();
    await loadMine();
    renderHead();
    if (ses().tab === 'watch') renderWatch();
    toast(`${user.nickname} 님, 환영합니다`);
  } catch (err) {
    $('#authErr').textContent = err.message;
    $('#authErr').hidden = false;
  } finally {
    btn.disabled = false;
  }
};

async function loadMine() {
  if (!state.user) return;
  const [w, a] = await Promise.all([api('/watchlist'), api('/alerts')]);
  state.watch = w.items;
  state.alerts = a.items;
  const fresh = state.alerts.filter((x) => !x.active && !x.seen && x.triggeredAt);
  if (fresh.length) {
    for (const x of fresh) {
      const msg = `${x.name} ${fmtPrice(x.market, x.targetPrice)} ${x.direction === 'above' ? '이상' : '이하'} 도달 (현재 ${fmtPrice(x.market, x.triggeredPrice)})`;
      toast(`알림: ${msg}`);
      if ('Notification' in window && Notification.permission === 'granted') new Notification('스톡인사이트 가격 알림', { body: msg });
    }
    api('/alerts/seen', { method: 'POST' }).catch(() => {});
  }
}

// ── 시장 전환 ──
function setMarket(m) {
  state.market = m;
  document.body.dataset.market = m;
  renderMode();
  $$('.markets [data-market]').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.market === m)));
  $('#q').value = '';
  $('#q').placeholder = `${MARKET_NAME[m]} 종목 검색`;
  $('#results').hidden = true;
  $('#rankTitle').textContent = RANK_TITLE[m];
  $('#rankList').innerHTML = '<li class="muted">불러오는 중…</li>';
  state.rank = [];
  state.quote = null;
  save();
  loadRank();
  renderHead();
  loadQuote();
  setTab(ses().tab);
}
$$('.markets [data-market]').forEach((b) => (b.onclick = () => setMarket(b.dataset.market)));

function selectItem(it) {
  ses().item = { market: state.market, code: it.code, name: it.name, sym: it.sym, ex: it.ex };
  state.quote = null;
  save();
  renderRank();
  renderHead();
  loadQuote();
  setTab(ses().tab);
}

function setTab(tab) {
  ses().tab = tab;
  save();
  $$('.menu button').forEach((b) => (b.dataset.tab === tab ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  $$('.panel').forEach((p) => (p.hidden = p.dataset.panel !== tab));
  if (tab === 'chart') loadChart();
  if (tab === 'judge') loadJudge();
  if (tab === 'finance') loadFinance();
  if (tab === 'ai') loadAi();
  if (tab === 'lab') loadLab();
  if (tab === 'trade') loadTrade();
  if (tab === 'watch') renderWatch();
}
$$('.menu button').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));

// ── 내 주문: 서버 주인에게만 보인다. 한도·잠금 검사는 전부 서버가 한다 ──
let tradeInfo = null;
let pickInfo = null; // { mode, model, items }
let autoInfo = null; // 자동 매매 상태
async function loadTrade() {
  const box = $('#tradeBox');
  if (!state.user?.owner) return setTab('chart');
  if (!tradeInfo) box.innerHTML = '<p class="muted">계좌를 불러오는 중…</p>';
  try {
    tradeInfo = await api('/trade/status');
  } catch (e) {
    tradeInfo = null;
    box.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
    return;
  }
  autoInfo = await api('/trade/auto').catch(() => null);
  if (state.market === 'kr' && pickInfo?.mode !== state.mode) {
    try {
      pickInfo = { mode: state.mode, ...(await api(`/trade/picks?mode=${state.mode}`)) };
    } catch {
      pickInfo = null;
    }
  }
  if (ses().tab === 'trade' && !document.activeElement?.closest('#tradeForm')) renderTrade();
}
const paper = () => tradeInfo?.env !== 'live';
const moneyWord = () => (paper() ? '모의투자로' : '실제 돈으로');
// 지금 살 수 있는 돈 안에 드는 추천 종목(점수 높은 순)
const PICK_SHOW = 5;
function pickList() {
  const t = tradeInfo;
  if (!t || pickInfo?.mode !== state.mode) return [];
  const budget = Math.min(t.left, t.cash);
  const have = new Set(t.holdings.map((h) => h.code));
  return pickInfo.items.filter((p) => p.close <= budget && !have.has(p.code)).slice(0, PICK_SHOW);
}
// 추천 종목 1주를 현재가로 사는 확인 창을 연다. 실제 주문은 비밀번호를 넣어야 나간다
async function buyPick(list) {
  const budget = Math.min(tradeInfo.left, tradeInfo.cash);
  for (const p of list) {
    let price;
    try {
      ({ price } = await api(`/trade/now?code=${p.code}`));
    } catch (e) {
      return toast(e.message, true);
    }
    if (!(price > 0) || price > budget) continue; // 어제 종가로는 됐지만 지금 값으로는 돈이 모자람: 다음 종목
    return confirmOrder({
      title: `${MODE[state.mode].name} AI 추천 종목을 ${moneyWord()} 매수합니다`,
      text: `${p.name} (${p.code}) · ${MODE[state.mode].name} 점수 ${Math.round(p.pct)}\n현재가 ${fmtPrice('kr', price)} × 1주 = ${fmtPrice('kr', price)}`,
      yes: '매수 주문',
      path: '/trade/order',
      body: { nonce: crypto.randomUUID(), side: 'buy', code: p.code, price, qty: 1 },
      done: `${p.name} 매수 주문을 접수했습니다`,
    });
  }
  toast('지금 가격으로 살 수 있는 추천 종목이 없습니다', true);
}
function renderTrade() {
  const t = tradeInfo;
  const it = item();
  const kr = state.market === 'kr';
  const now = state.quote?.code === it.code ? state.quote.price : null; // 종목을 막 바꿨을 때 앞 종목 값이 들어가지 않게
  const ORDER = { accepted: '접수됨', rejected: '거절됨', unknown: '확인 필요', sending: '보내는 중' };
  const stateOf = (o) => (o.rejected ? '거절됨' : o.cancelled ? '취소됨' : o.left > 0 ? (o.filled ? `일부 체결 ${o.filled}/${o.qty}` : '체결 대기') : '체결됨');
  $('#tradeBox').innerHTML = `
    <p class="envbar ${paper() ? 'paper' : 'live'}"><b>${paper() ? '모의투자' : '실전 계좌'}</b> ${paper() ? '가짜 돈으로 연습합니다. 실제 돈은 나가지 않습니다.' : t.locked ? '실제 계좌를 보고 있습니다. 주문은 잠겨 있습니다.' : '실제 돈으로 주문이 나갑니다.'}</p>
    ${t.locked ? `<p class="lockmsg"><b>${paper() ? '모의' : '실제'} 주문이 잠겨 있습니다.</b> ${esc(t.locked)}</p>` : ''}
    <div class="cards">
      <div class="card"><div class="k">주문 가능 현금</div><div class="v">${fmtPrice('kr', t.cash)}</div></div>
      <div class="card"><div class="k">사이트 한도</div><div class="v">${fmtPrice('kr', t.max)}</div></div>
      <div class="card"><div class="k">한도에서 남은 금액</div><div class="v">${fmtPrice('kr', t.left)}</div></div>
    </div>
    <div class="watchgrid">
      <div>
        <h3>${kr ? `${esc(it.name)} 주문` : '주문'}</h3>
        ${
          kr
            ? `<form class="tradeform" id="tradeForm">
          <label>가격(원)<input name="price" type="number" min="1" step="1" required value="${now ?? ''}"></label>
          <label>수량(주)<input name="qty" type="number" min="1" step="1" required value="1"></label>
          <p class="muted" id="tradeSum"></p>
          <div class="dlgbtns"><button class="btn buy" name="side" value="buy" ${t.locked ? 'disabled' : ''}>매수</button><button class="btn sell" name="side" value="sell" ${t.locked ? 'disabled' : ''}>매도</button></div>
        </form>
        <p class="muted small">적은 가격 또는 그보다 유리한 가격에만 체결됩니다(지정가). 국내 정규장은 평일 9:00~15:30입니다.</p>`
            : '<p class="muted">주문은 한국 주식만 됩니다. 위에서 한국을 누르고 종목을 고르세요.</p>'
        }
        ${kr ? autoHtml(t) + pickHtml(t) : ''}
      </div>
      <div>
        <h3>보유 종목</h3>
        ${
          t.holdings.length
            ? `<ul class="rowlist">${t.holdings
                .map((h) => `<li><div class="grow"><div class="nm">${esc(h.name)}</div><div class="sub">${fmtNum(h.qty)}주 · 평균 ${fmtPrice('kr', h.avg)}</div></div><div class="r"><div>${fmtPrice('kr', h.value)}</div><div class="${cls(h.pl)}">${h.pl > 0 ? '+' : ''}${fmtPrice('kr', h.pl)}</div></div></li>`)
                .join('')}</ul>`
            : '<div class="empty">보유 종목이 없습니다.</div>'
        }
        <h3>오늘 주문</h3>
        ${
          t.today.length
            ? `<ul class="rowlist">${t.today
                .map(
                  (o, i) => `<li><div class="grow"><div class="nm">${esc(o.name)} <span class="${o.side === 'buy' ? 'up' : 'down'}">${o.side === 'buy' ? '매수' : '매도'}</span></div><div class="sub">${fmtPrice('kr', o.price)} × ${fmtNum(o.qty)}주 · ${stateOf(o)}</div></div>
                ${o.left > 0 && !o.cancelled && !o.rejected ? `<button class="btn small" data-cancel="${i}">주문 취소</button>` : ''}</li>`,
                )
                .join('')}</ul>`
            : '<div class="empty">오늘 낸 주문이 없습니다.</div>'
        }
        ${t.troubled.length ? `<h3>결과를 확인할 주문</h3><ul class="rowlist">${t.troubled.map((o) => `<li><div class="grow"><div class="nm">${esc(o.code)} ${o.side === 'buy' ? '매수' : '매도'} ${fmtNum(o.qty)}주</div><div class="sub">${ORDER[o.status]} — 한국투자 앱에서 접수됐는지 확인한 뒤 정리하세요</div></div><button class="btn small" data-settle="${o.id}">확인함</button></li>`).join('')}</ul>` : ''}
      </div>
    </div>`;
  const form = $('#tradeForm');
  if (form) {
    const sum = () => {
      const v = Number(form.price.value) * Number(form.qty.value);
      $('#tradeSum').textContent = v > 0 ? `주문 금액 ${fmtPrice('kr', v)} (수수료·세금 별도)${v > t.left ? ' — 매수 한도를 넘습니다' : ''}` : '';
    };
    form.oninput = sum;
    sum();
    form.onsubmit = (e) => {
      e.preventDefault();
      const side = e.submitter?.value === 'sell' ? 'sell' : 'buy';
      const price = Number(form.price.value);
      const qty = Number(form.qty.value);
      const word = side === 'buy' ? '매수' : '매도';
      confirmOrder({
        title: `${moneyWord()} ${word}합니다`,
        text: `${it.name} (${it.code})\n${fmtPrice('kr', price)} × ${fmtNum(qty)}주 = ${fmtPrice('kr', price * qty)}`,
        yes: `${word} 주문`,
        path: '/trade/order',
        body: { nonce: crypto.randomUUID(), side, code: it.code, price, qty },
        done: `${word} 주문을 접수했습니다`,
      });
    };
  }
  if ($('#autoBuy')) $('#autoBuy').onclick = () => buyPick(pickList());
  if ($('#autoTurn')) $('#autoTurn').onclick = () => {
    const name = MODE[state.mode].name;
    const want = !autoInfo.on[state.mode];
    confirmOrder({
      title: want ? `${name} 자동 매매를 켭니다` : `${name} 자동 매매를 끕니다`,
      text: want ? `켜 두는 동안 AI가 정한 가격으로 ${paper() ? '모의' : '실제'} 주문이 자동으로 나갑니다.\n주문마다 비밀번호를 다시 묻지 않습니다.` : '걸어 둔 매수 주문은 취소합니다.\n이미 산 종목은 그대로 남으니 직접 파셔야 합니다.',
      yes: want ? '자동 매매 켜기' : '자동 매매 끄기',
      path: '/trade/auto',
      body: { mode: state.mode, on: want },
      done: `${name} 자동 매매를 ${want ? '켰습니다' : '껐습니다'}`,
    });
  };
  $$('#tradeBox [data-pick]').forEach((b) => (b.onclick = () => buyPick([pickList()[Number(b.dataset.pick)]])));
  $$('#tradeBox [data-cancel]').forEach((b) => (b.onclick = () => {
    const o = t.today[Number(b.dataset.cancel)];
    confirmOrder({ title: '주문을 취소합니다', text: `${o.name} ${fmtPrice('kr', o.price)}, 남은 ${fmtNum(o.left)}주`, yes: '주문 취소하기', path: '/trade/cancel', body: { no: o.no }, done: '취소를 접수했습니다' });
  }));
  $$('#tradeBox [data-settle]').forEach((b) => (b.onclick = async () => {
    try {
      await api('/trade/settle', { method: 'POST', body: { id: Number(b.dataset.settle) } });
      loadTrade();
    } catch (e) {
      toast(e.message, true);
    }
  }));
}
// 자동 매매: 켜고 끄기, 맡은 종목, 한 일
function autoHtml(t) {
  const a = autoInfo;
  if (!a) return '';
  const name = MODE[state.mode].name;
  const isOn = a.on[state.mode];
  const band = pickInfo?.mode === state.mode ? pickInfo.model?.band : null;
  const ST = { buying: '매수 대기', holding: '보유 중', closing: '파는 중', done: '끝', cancelled: '안 삼' };
  const WHY = { target: '매도가에 팜', stop: '손절', time: '기간 만료', manual: '직접 정리', expired: '매수가까지 안 내려옴', off: '자동 매매를 꺼서 취소' };
  const row = (p) => `<li><div class="grow"><div class="nm">${esc(p.name)} <small class="muted">${p.code} · ${MODE[p.mode].name}</small></div>
      <div class="sub">매수 ${fmtPrice('kr', p.buy)} · 매도 ${fmtPrice('kr', p.sell)} · 손절 ${fmtPrice('kr', p.stop)}${p.sellBy ? ` · ${p.sellBy}까지` : ` · ${p.buyUntil}까지 대기`}</div></div>
      <div class="r"><div>${ST[p.status]}</div>${p.reason ? `<div class="muted small">${WHY[p.reason] || ''}${p.entry && p.exitP ? ` ${fmtPct(((p.exitP - p.entry) / p.entry) * 100)}` : ''}</div>` : ''}</div></li>`;
  const mine = a.positions.filter((p) => p.mode === state.mode);
  return `<h3>${name} 자동 매매 <span class="verdict ${isOn ? 'pass' : 'few'}">${isOn ? '켜짐' : '꺼짐'}</span></h3>
    ${band && band.verdict !== 'pass' ? `<p class="lockmsg small"><b>AI가 정한 가격대로 사고판 과거 성적이 검증을 통과하지 못했습니다(${VERDICT[band.verdict][0]}).</b> 켜면 ${moneyWord()} 주문이 나갑니다.</p>` : ''}
    <button type="button" class="btn ${isOn ? '' : 'buy'} autobuy" id="autoTurn" ${t.locked && !isOn ? 'disabled' : ''}>${name} 자동 매매 ${isOn ? '끄기' : '켜기'}</button>
    <p class="muted small">켜 두면 평일 9:00~15:20에 점수 상위 ${100 - a.minPct}% 가운데 살 수 있는 종목을 1주씩, ${a.maxPos}종목까지 AI 매수가에 주문합니다. 사지면 매도가에 팔고, 손절가 아래로 내려가거나 ${MODE[state.mode].days}거래일이 지나면 정리합니다. 사이트 한도와 하루 주문 수는 그대로 지킵니다. 서버를 끄거나 다시 켜면 자동 매매도 꺼집니다.</p>
    ${mine.length ? `<ul class="rowlist">${mine.map(row).join('')}</ul>` : ''}
    ${a.past.length ? `<details><summary class="muted small">끝난 거래 ${a.past.length}건</summary><ul class="rowlist">${a.past.map(row).join('')}</ul></details>` : ''}
    ${a.log.length ? `<details ${isOn ? 'open' : ''}><summary class="muted small">자동 매매 기록</summary><ul class="autolog">${a.log.map((l) => `<li><span class="muted">${l.at} ${MODE[l.mode].name}</span> ${esc(l.text)}</li>`).join('')}</ul></details>` : ''}`;
}
function pickHtml(t) {
  const name = MODE[state.mode].name;
  const m = pickInfo?.mode === state.mode ? pickInfo.model : null;
  if (!m) return `<h3>${name} AI 추천</h3><div class="empty">아직 학습한 ${name} AI가 없습니다.</div>`;
  const list = pickList();
  const why = (p) => p.reasons.filter((x) => x.up).slice(0, 2).map((x) => esc(x.name)).join(', ');
  return `<h3>${name} AI 추천 <small class="muted">${m.scoreD} 종가 기준 · ${m.horizon}거래일 보유 기준</small></h3>
    ${m.verdict === 'pass' ? '' : `<p class="lockmsg small"><b>이 ${name} AI는 매수 검증을 통과하지 못했습니다.</b> 점수가 높다고 더 오른다는 근거가 부족합니다. 시험용으로만 쓰세요.</p>`}
    ${
      list.length
        ? `<button type="button" class="btn buy autobuy" id="autoBuy" ${t.locked ? 'disabled' : ''}>${name} 자동 매수 — 1순위 1주</button>
      <ul class="rowlist">${list
        .map((p, i) => `<li><div class="grow"><div class="nm">${esc(p.name)} <small class="muted">${p.code}</small></div><div class="sub">점수 ${Math.round(p.pct)}${why(p) ? ` · ${why(p)}` : ''}</div>${p.band ? `<div class="sub">매수 ${fmtPrice('kr', p.band.buy)} · 매도 ${fmtPrice('kr', p.band.sell)} · 손절 ${fmtPrice('kr', p.band.stop)}</div>` : ''}</div><div class="r">${fmtPrice('kr', p.close)}</div><button type="button" class="btn small" data-pick="${i}" ${t.locked ? 'disabled' : ''}>매수</button></li>`)
        .join('')}</ul>
      <p class="muted small">살 수 있는 금액(${fmtPrice('kr', Math.min(t.left, t.cash))}) 안에서 점수가 높은 순서이고, 이미 가진 종목은 뺐습니다. 누르면 현재가 1주 주문 확인 창이 뜨고, 비밀번호를 넣어야 주문이 나갑니다. 파는 것은 직접 하셔야 합니다.</p>`
        : '<div class="empty">살 수 있는 금액 안에 드는 추천 종목이 없습니다.</div>'
    }`;
}
function confirmOrder({ title, text, yes, path, body, done }) {
  const env = tradeInfo.env; // 확인 창을 연 순간의 모의·실전. 서버 설정과 다르면 서버가 거절한다
  const dlg = $('#orderDlg');
  const form = $('#orderForm');
  $('#orderTitle').textContent = title;
  $('#orderText').textContent = text;
  $('#orderYes').textContent = yes;
  $('#orderErr').hidden = true;
  form.reset();
  $('#orderNo').onclick = () => dlg.close();
  form.onsubmit = async (e) => {
    e.preventDefault();
    $('#orderYes').disabled = true;
    try {
      await api(path, { method: 'POST', body: { ...body, env, pin: form.pin.value } });
      dlg.close();
      document.activeElement?.blur();
      toast(done);
      loadTrade();
    } catch (err) {
      form.pin.value = '';
      $('#orderErr').textContent = err.message;
      $('#orderErr').hidden = false;
      loadTrade();
    } finally {
      $('#orderYes').disabled = false;
    }
  };
  dlg.showModal();
}

// ── 단타·장투: 봉 종류·이동평균선·검증 기간·AI 를 한 번에 바꾼다 ──
const MODE = {
  short: { name: '단타', days: 5, tf: 'd', ind: { ma5: true, ma20: true, ma60: false, ma120: false } },
  long: { name: '장투', days: 60, tf: 'w', ind: { ma5: false, ma20: true, ma60: true, ma120: true } },
};
function renderMode() {
  $$('.modes button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.mode === state.mode)));
  $('#judgeTab').textContent = state.market === 'coin' ? '코인 AI' : `${MODE[state.mode].name} AI`;
}
$$('.modes button').forEach((b) => (b.onclick = () => {
  if (b.dataset.mode === state.mode) return;
  state.mode = b.dataset.mode;
  const m = MODE[state.mode];
  Object.assign(state.ind, m.ind);
  for (const s of Object.values(state.sessions)) s.tf = m.tf;
  labH = m.days;
  renderMode();
  setTab(ses().tab);
}));

// ── 코인 AI: 바이낸스 선물 15분봉으로 롱·숏·쉬기 ──
let coinTimer = null;
async function loadCoinJudge() {
  const key = itemKey();
  const box = $('#judgeBox');
  clearTimeout(coinTimer);
  if (!box.dataset.coin) box.innerHTML = '<p class="muted">불러오는 중…</p>';
  try {
    const out = await api(`/coin/judge?sym=${encodeURIComponent(item().sym || '')}`);
    if (key !== itemKey() || state.market !== 'coin') return;
    renderCoinJudge(out);
    box.dataset.coin = '1';
    // 화면을 보고 있는 동안 1분마다 다시 묻는다
    coinTimer = setTimeout(() => state.market === 'coin' && ses().tab === 'judge' && !document.hidden && loadCoinJudge(), 60_000);
  } catch (e) {
    if (key === itemKey()) box.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}
function renderCoinJudge({ model: m, item: it, symbols }) {
  const box = $('#judgeBox');
  if (!m) return void (box.innerHTML = '<p class="muted">아직 학습한 코인 AI가 없습니다.</p>');
  const mt = m.metrics;
  const usd = (v) => `$${fmtNum(v, v >= 1000 ? 1 : v >= 10 ? 2 : v >= 1 ? 3 : 5)}`;
  const pct = (v, d = 2) => (v == null ? '-' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);
  const hm = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  const SIDE = { long: ['롱', 'up', '오를 쪽'], short: ['숏', 'down', '내릴 쪽'] };
  const good = mt.all.verdict === 'pass';
  const hours = (mt.rule.H * 15) / 60;
  let head;
  if (!it) {
    head = `<div class="empty">${symbols?.includes(item().sym) ? '최근 7일 시세가 빠짐없이 있어야 판단할 수 있습니다. 잠시 뒤 다시 봐 주세요.' : `이 종목은 코인 AI 대상이 아닙니다. 대상: ${(symbols || []).join(', ')}`}</div>`;
  } else {
    const s = it.side && SIDE[it.side];
    const lv = it[it.side || it.lean];
    const gap = (v) => pct(v / it.close - 1);
    const bar = (k) => {
      const x = it[k];
      const fill = Math.max(0, Math.min(100, (x.pred / (x.thr || 1)) * 100));
      return `<div class="coinbar"><span>${SIDE[k][0]}</span><div class="jbar"><i class="${SIDE[k][1]}" style="width:${x.thr > 0 ? fill : x.over >= 0 ? 100 : 0}%"></i></div><small>${x.over >= 0 ? '신호 선 넘음' : `예측 ${pct(x.pred, 3)} · 신호 선 ${pct(x.thr, 3)}`}</small></div>`;
    };
    head = `
      <h3>${esc(item().name)} · 지금 판단 <small class="muted">${hm(it.t)}에 끝난 15분봉 기준 · 바이낸스 선물 ${esc(item().sym)}USDT ${usd(it.close)}</small></h3>
      <div class="coinside ${s ? s[1] : ''}">${s ? `${s[0]} <small>${s[2]}으로 들어갈 자리</small>` : '쉬기 <small>지금은 들어갈 자리가 아닙니다</small>'}</div>
      ${
        s
          ? `<div class="bandbox"><div class="cards">
          <div class="card"><div class="k">들어갈 값</div><div class="v">${usd(it.close)}</div><div class="muted small">다음 봉 시작 값 근처</div></div>
          <div class="card"><div class="k">익절</div><div class="v up">${usd(lv.target)}</div><div class="muted small">${gap(lv.target)}</div></div>
          <div class="card"><div class="k">손절</div><div class="v down">${usd(lv.stop)}</div><div class="muted small">${gap(lv.stop)}</div></div>
        </div></div>
        <p class="muted small">익절·손절 어느 쪽에도 닿지 않으면 ${hm(it.until)}(${hours}시간 뒤)에 정리합니다. 원화 거래소 값은 이 비율(%)을 그대로 적용해 보시면 됩니다.</p>`
          : `<p class="muted small">더 가까운 쪽은 ${SIDE[it.lean][0]}입니다. 신호가 뜨면 익절 ${gap(lv.target)}, 손절 ${gap(lv.stop)} 자리가 됩니다.</p>`
      }
      ${bar('long')}${bar('short')}
      <h3>판단을 움직인 이유 <small class="muted">${SIDE[it.lean][0]} 쪽 기준</small></h3>
      <ul class="jwhy">${it.why.map((r) => `<li><span class="${r.up ? 'up' : 'down'}">${r.up ? '올림' : '내림'}</span>${esc(r.name)} <small>과거 대비 ${r.rank >= 50 ? `높은 쪽 ${100 - r.rank}%` : `낮은 쪽 ${r.rank}%`}</small></li>`).join('') || '<li class="muted">뚜렷한 이유가 없습니다.</li>'}</ul>`;
  }
  const row = (name, p) => `<tr><td><b>${name}</b></td><td><span class="verdict ${p.verdict}">${VERDICT[p.verdict][0]}</span></td>
    <td class="${cls(p.select.edge)}">${pct(p.select.edge, 3)}</td><td class="${cls(p.confirm.edge)}">${pct(p.confirm.edge, 3)}</td>
    <td>${p.confirm.win == null ? '-' : `${fmtNum(p.confirm.win * 100, 1)}%`}</td><td>${fmtNum(p.select.n + p.confirm.n)}</td></tr>`;
  const ex = mt.all.confirm.exits;
  box.innerHTML = `
    <p class="lockmsg"><b>${good ? '이 코인 AI의 신호는 두 기간 모두 과거 성적이 플러스였습니다.' : '이 코인 AI는 아직 돈을 걸 만큼 검증되지 않았습니다.'}</b>
      ${good ? '과거 성적이며 앞으로의 수익을 보장하지 않습니다.' : '신호대로 거래했을 때 과거 성적이 기준을 넘지 못했습니다. 화면의 방향은 참고로만 봐 주세요.'}</p>
    ${head}
    <h3>신호대로 거래했다면 <small class="muted">거래 한 번의 평균 수익(비용 ${pct(mt.rule.COST, 2).replace('+', '')} 뺀 값)</small></h3>
    <div class="tablewrap"><table class="lab">
      <thead><tr><th>신호</th><th>판정</th><th>평균<br>${mt.firstYear}~${Number(mt.split.slice(0, 4)) - 1}</th><th>평균<br>${mt.split.slice(0, 4)}~</th><th>이긴 비율<br>${mt.split.slice(0, 4)}~</th><th>거래 수</th></tr></thead>
      <tbody>${row('롱·숏 전체', mt.all)}${row('롱만', mt.long)}${row('숏만', mt.short)}</tbody></table></div>
    <p class="muted small">해마다: ${mt.byYear.map((y) => `${y.year}년 <span class="${cls(y.edge)}">${pct(y.edge, 3)}</span>(${fmtNum(y.n)}번)`).join(' · ')}</p>
    <ul class="labnote muted">
      <li>바이낸스 선물 15분봉 ${fmtNum(mt.rows)}개(${mt.symbols.length}종목, ${esc(mt.from)}~)로 배웠습니다. 해마다 그 해 이전 자료로만 배워 그 해를 맞힌 결과입니다.</li>
      <li>신호 다음 봉 시작 값에 들어가 익절(평소 흔들림의 ${mt.rule.TP}배)·손절(${mt.rule.SL}배)·${hours}시간 만료 중 먼저 오는 데서 나옵니다. ${mt.split.slice(0, 4)}년부터는 익절 ${Math.round(ex.target * 100)}%, 손절 ${Math.round(ex.stop * 100)}%, 만료 ${Math.round(ex.time * 100)}%였습니다.</li>
      <li>아무 때나 들어갔다면 평균은 롱 ${pct(mt.base.long.confirm, 3)}, 숏 ${pct(mt.base.short.confirm, 3)}였습니다(${mt.split.slice(0, 4)}년부터).</li>
      <li>배율(레버리지)을 쓰면 수익과 손실이 그 배수만큼 커집니다. 펀딩비는 계산에 넣지 않았습니다.</li>
      <li>지금 큰 종목만 골라 배웠기 때문에 과거 성적이 실제보다 좋게 나왔을 수 있습니다. 이 화면은 분석이며 주문을 내지 않습니다.</li>
    </ul>`;
}

async function loadJudge() {
  const key = `${itemKey()}:${state.mode}`;
  const box = $('#judgeBox');
  if (state.market === 'coin') return loadCoinJudge();
  delete box.dataset.coin;
  box.innerHTML = '<p class="muted">불러오는 중…</p>';
  try {
    const out = await api(`/lab/judge?${itemQuery(item(), { mode: state.mode })}`);
    if (key === `${itemKey()}:${state.mode}`) renderJudge(out);
  } catch (e) {
    if (key === `${itemKey()}:${state.mode}`) box.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}
function renderJudge({ model: m, item: it, top }) {
  const box = $('#judgeBox');
  const { name, days } = MODE[state.mode];
  if (!m) return void (box.innerHTML = '<p class="muted">아직 학습한 AI가 없습니다.</p>');
  const pct = (v) => (v == null ? '-' : fmtPct(v * 100));
  const good = m.verdict === 'pass';
  const avoid = m.avoid.verdict === 'pass';
  const why = (r) =>
    r.shape !== undefined
      ? `${esc(r.name)} <small>${r.shape == null ? '없음' : `${r.shape + 1}번`}</small>`
      : r.rule
      ? `${esc(r.name)} 신호 ${r.ago == null ? '없음' : r.ago ? `${r.ago}거래일 전` : '방금 뜸'}`
      : r.rank == null
        ? `${esc(r.name)} 자료 없음`
        : `${esc(r.name)} <small>시장에서 ${r.rank >= 50 ? `높은 쪽 ${Math.max(1, 100 - r.rank)}%` : `낮은 쪽 ${Math.max(1, r.rank)}%`}</small>`;
  const most = Math.max(...m.tenth.map((v) => Math.abs(v || 0)), 1e-9);
  const row = (label, x) => `<tr><td><b>${label}</b></td><td><span class="verdict ${x.verdict}">${VERDICT[x.verdict][0]}</span></td>
    <td class="${cls(x.select.edge)}">${pct(x.select.edge)}</td><td class="${cls(x.confirm.edge)}">${pct(x.confirm.edge)}</td><td>${pct(x.confirm.avgNet)}</td></tr>`;
  box.innerHTML = `
    ${good ? '' : `<p class="lockmsg"><b>이 ${name} AI는 아직 매수에 쓸 만큼 검증되지 않았습니다.</b> 높은 점수 종목이 앞으로 더 오른다고 보기에는 과거 성적이 부족합니다.${avoid && state.market === 'kr' ? ' 점수가 아주 낮은 종목이 나빴던 것은 두 기간 모두 확인됐습니다.' : ''}</p>`}
    ${
      it?.band
        ? `<div class="bandbox"><h3>${name} 가격 안내 <small class="muted">${m.scoreD} 종가 ${fmtPrice(state.market, it.band.close)} 기준</small></h3>
      <div class="cards">
        <div class="card"><div class="k">매수가</div><div class="v">${fmtPrice(state.market, it.band.buy)}</div><div class="muted small">${fmtPct((it.band.buy / it.band.close - 1) * 100)} · ${m.band?.buyDays ?? '-'}거래일 안에 여기까지 내려오면</div></div>
        <div class="card"><div class="k">매도가</div><div class="v up">${fmtPrice(state.market, it.band.sell)}</div><div class="muted small">매수가보다 ${fmtPct((it.band.sell / it.band.buy - 1) * 100)}</div></div>
        <div class="card"><div class="k">손절가</div><div class="v down">${fmtPrice(state.market, it.band.stop)}</div><div class="muted small">매수가보다 ${fmtPct((it.band.stop / it.band.buy - 1) * 100)}</div></div>
      </div>
      ${m.band ? `<p class="muted small">점수 상위 2% 종목에 이렇게 주문했다면(2023년부터): 주문의 ${fmtNum(m.band.fill * 100, 0)}%가 사졌고, 산 것 가운데 ${fmtNum(m.band.exits.target * 100, 0)}%는 매도가에, ${fmtNum(m.band.exits.stop * 100, 0)}%는 손절로, ${fmtNum(m.band.exits.time * 100, 0)}%는 기간 만료로 팔렸습니다. 판정은 아래 성적표에 있습니다.</p>` : ''}</div>`
        : ''
    }
    <div class="judge">
      <div>
        <h3>${esc(item().name)} · ${name} 점수</h3>
        ${
          it
            ? `<div class="jscore"><b>${fmtNum(it.pct)}</b><span class="muted">/ 100</span></div>
        <div class="jbar"><i style="width:${Math.max(1, it.pct)}%"></i></div>
        <p class="muted">${esc(m.scoreD)} 종가 기준, ${fmtNum(m.symbols)}개 종목 가운데 순서입니다. 50이 중간이고, 오를 확률이 아닙니다.</p>
        <h3>점수를 움직인 이유</h3>
        <ul class="jwhy">${it.reasons.map((r) => `<li><span class="${r.up ? 'up' : 'down'}">${r.up ? '올림' : '내림'}</span>${why(r)}</li>`).join('')}</ul>`
            : '<div class="empty">거래대금이 적거나 상장한 지 얼마 안 돼 점수를 매기지 않은 종목입니다.</div>'
        }
      </div>
      <div>
        <h3>점수대별 실제 결과 <span class="muted">2023년부터</span></h3>
        <div class="jten">${m.tenth.map((v, i) => `<div><span class="muted">${i === 0 ? '높은 점수' : i === 9 ? '낮은 점수' : ''}</span><i><b class="${v >= 0 ? 'pos' : 'neg'}" style="width:${(Math.abs(v || 0) / most) * 50}%"></b></i><span class="${cls(v)}">${pct(v)}</span></div>`).join('')}</div>
        <p class="muted">같은 날 시장 평균과의 차이입니다(거래 비용 빼기 전).</p>
      </div>
    </div>
    ${top.length ? `<h3>점수가 높은 종목</h3><ul class="rowlist">${top.map((t, i) => `<li data-top="${i}"><div class="grow"><div class="nm">${esc(t.name)}</div><div class="sub">${esc(t.sym || t.code)} · ${esc(t.ex || '')}</div></div><div class="r">${fmtNum(t.pct)}</div></li>`).join('')}</ul>` : ''}
    <h3>AI 성적표</h3>
    <div class="tablewrap"><table class="lab"><thead><tr><th>따라 했다면</th><th>판정</th><th>초과 수익<br>${m.testFrom}~2022</th><th>초과 수익<br>2023~</th><th>평균 수익<br>2023~</th></tr></thead>
      <tbody>${row('점수 상위 2% 사기', m)}${m.band ? row('상위 2%를 AI 가격대로 사고팔기', m.band) : ''}${row('점수 하위 2% 피하기', m.avoid)}</tbody></table></div>
    <ul class="labnote muted">
      <li>차트 지표와 매매 규칙 ${fmtNum(m.rules)}개(유튜브 영상에서 뽑은 규칙 포함)로 배웠습니다. 다음 날 시가에 사서 ${days}거래일째 종가에 판 결과이고, 왕복 비용 ${fmtNum(m.cost * 100, 2)}%를 뺐습니다.</li>
      <li>해마다 그 전 해까지의 자료로만 배운 AI가 매긴 점수로 쟀습니다.</li>
      <li>지금 상장된 종목만 들어 있어 실제보다 좋게 나올 수 있습니다. 특히 장투 성적이 그렇습니다.</li>
      ${state.market === 'us' ? '<li>미국의 하위 2% 성적은 주식을 병합한 종목에 많이 기대고 있습니다. 2026년 12월 점검에서 그런 종목을 빼자 성적이 크게 줄어, 통과로 나와도 아직 믿기 어렵습니다.</li>' : ''}
      <li>과거 성적이며 앞으로의 수익을 보장하지 않습니다. 이 점수로 자동 주문이 나가지는 않습니다.</li>
    </ul>`;
  $$('#judgeBox [data-top]').forEach((li) => (li.onclick = () => {
    const t = top[Number(li.dataset.top)];
    selectItemKeepTab({ code: t.code, name: t.name, sym: t.sym || t.code, ex: t.ex });
  }));
}

// ── 규칙 검증: 종목이 아니라 시장 전체의 결과 ──
const VERDICT = { pass: ['통과', 0], weak: ['효과 불확실', 1], bad: ['손해', 2], few: ['자료 부족', 3] };
let labH = state.mode === 'long' ? 60 : 5;
let labData = null;
let labShapes = null;
$$('#labSeg button').forEach((b) => (b.onclick = () => {
  labH = Number(b.dataset.h);
  if (labData) renderLab(labData);
}));
async function loadLab() {
  const mk = state.market;
  const box = $('#labBox');
  labData = null;
  box.innerHTML = '<p class="muted">불러오는 중…</p>';
  try {
    const [data, shapes] = await Promise.all([api(`/lab/results?market=${mk}`), mk === 'coin' ? null : api(`/lab/shapes?market=${mk}`).catch(() => null)]);
    if (state.market !== mk) return;
    labShapes = shapes;
    labData = data;
    renderLab(data);
  } catch (e) {
    if (state.market === mk) box.innerHTML = `<p class="muted">${esc(e.message)}</p>`;
  }
}
// 스스로 찾은 모양: 묶음마다 작은 그림과, 그 모양에 새로 들어간 날 뒤의 성적
const spark = (pts) => {
  const lo = Math.min(...pts);
  const hi = Math.max(...pts);
  const xy = pts.map((v, i) => `${((i / (pts.length - 1)) * 76 + 2).toFixed(1)},${(30 - ((v - lo) / (hi - lo || 1)) * 26 - 2).toFixed(1)}`).join(' ');
  return `<svg class="spark" viewBox="0 0 80 32" aria-hidden="true"><polyline points="${xy}" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>`;
};
function shapesHtml(sh) {
  if (!sh?.items?.length) return '';
  const pct = (v) => (v == null ? '-' : fmtPct(v * 100));
  // 방향은 두 기간을 합쳐 더 나은 쪽을 보여 주되, 통과는 두 기간 모두 맞아야 한다
  const rows = sh.items
    .map((x) => {
      const r = x.results[labH];
      const dir = (r.up.confirm?.edge ?? -9) + (r.up.select?.edge ?? -9) >= (r.down.confirm?.edge ?? -9) + (r.down.select?.edge ?? -9) ? 'up' : 'down';
      return { ...x, dir, ...r[dir] };
    })
    .sort((a, b) => VERDICT[a.verdict][1] - VERDICT[b.verdict][1] || (b.confirm?.edge ?? -9) - (a.confirm?.edge ?? -9));
  const pass = rows.filter((x) => x.verdict === 'pass').length;
  const edge = (p) => `<td class="${cls(p?.edge)}">${pct(p?.edge)}</td>`;
  return `<h3>AI가 스스로 찾은 모양 <small class="muted">${sh.k}묶음 가운데 통과 ${pass}개</small></h3>
    <p class="muted">최근 ${sh.span}거래일의 종가 흐름을 비슷한 것끼리 ${sh.k}묶음으로 나누고, 어떤 모양에 새로 들어간 다음 날 사서 ${labH}거래일째 판 결과를 쟀습니다. 사람이 이름 붙인 패턴이 아닙니다.</p>
    <details ${pass ? 'open' : ''}><summary class="muted small">모양 ${rows.length}개 보기</summary>
    <div class="tablewrap"><table class="lab">
      <thead><tr><th>모양</th><th>판정</th><th>초과 수익<br>~2022</th><th>초과 수익<br>2023~</th><th>맞은 비율<br>2023~</th><th>신호 수</th></tr></thead>
      <tbody>${rows
        .map(
          (x) => `<tr><td><span class="shapecell">${spark(x.points)}<span><b>${x.id + 1}번</b> <span class="${x.dir}">${x.dir === 'up' ? '상승 신호' : '하락 신호'}</span><small>전체의 ${fmtNum(x.share * 100, 1)}%</small></span></span></td>
        <td><span class="verdict ${x.verdict}">${VERDICT[x.verdict][0]}</span></td>${edge(x.select)}${edge(x.confirm)}
        <td>${x.confirm?.winRate == null ? '-' : `${fmtNum(x.confirm.winRate * 100, 1)}%`}</td><td>${fmtNum((x.select?.n || 0) + (x.confirm?.n || 0))}</td></tr>`,
        )
        .join('')}</tbody></table></div></details>
    <p class="muted small">한꺼번에 ${fmtNum(sh.tests)}가지를 재므로 우연히 좋아 보이는 것이 섞입니다. 두 기간 모두 통과한 것만 표시했고, 그래도 0~1개는 우연일 수 있습니다.</p>`;
}
function renderLab({ info, items }) {
  $$('#labSeg button').forEach((b) => b.classList.toggle('on', Number(b.dataset.h) === labH));
  const box = $('#labBox');
  const rows = items.filter((x) => x.horizon === labH);
  if (!rows.length) {
    box.innerHTML = `<p class="muted">${state.market === 'coin' ? '코인은 아직 검증 대상이 아닙니다. 한국·미국 주식에서 볼 수 있습니다.' : '아직 검증한 결과가 없습니다.'}</p>`;
    return;
  }
  const pct = (v) => (v == null ? '-' : fmtPct(v * 100));
  // 하락 신호는 '피해서 얻은 몫'이라 부호 뜻이 같다: 플러스면 신호가 맞은 것
  const edge = (p) => `<td class="${cls(p?.edge)}">${pct(p?.edge)}</td>`;
  rows.sort((a, b) => VERDICT[a.verdict][1] - VERDICT[b.verdict][1] || (b.confirm?.edge ?? -9) - (a.confirm?.edge ?? -9));
  box.innerHTML = `
    <p class="muted">종목 ${fmtNum(info.symbols)}개, ${esc(info.fromD)} ~ ${esc(info.toD)} 일봉 ${fmtNum(info.bars)}개로 쟀습니다.
      신호 다음 날 시가에 사서 ${labH}거래일째 종가에 판 결과입니다.</p>
    <div class="tablewrap"><table class="lab">
      <thead><tr><th>규칙</th><th>판정</th><th>초과 수익<br>~2022</th><th>초과 수익<br>2023~</th><th>맞은 비율<br>2023~</th><th>신호 뒤 평균<br>2023~</th><th>나쁜 5%<br>2023~</th><th>신호 수</th></tr></thead>
      <tbody>${rows
        .map(
          (x) => `<tr>
        <td><b>${esc(x.name)}</b> <span class="${x.dir === 'up' ? 'up' : 'down'}">${x.dir === 'up' ? '상승 신호' : '하락 신호'}</span><small>${esc(x.descr)}${/^https:\/\/www\.youtube\.com\/watch\?v=[\w-]+$/.test(x.sourceUrl || '') ? ` · <a href="${esc(x.sourceUrl)}" target="_blank" rel="noopener">출처 영상${x.videos > 1 ? ` 외 ${x.videos - 1}개` : ''}</a>` : ''}</small></td>
        <td><span class="verdict ${x.verdict}">${VERDICT[x.verdict][0]}</span></td>
        ${edge(x.select)}${edge(x.confirm)}
        <td>${x.confirm?.winRate == null ? '-' : `${fmtNum(x.confirm.winRate * 100, 1)}%`}</td>
        <td>${pct(x.confirm?.avgNet)}</td><td>${pct(x.confirm?.p5Net)}</td>
        <td>${fmtNum((x.select?.n || 0) + (x.confirm?.n || 0))}</td></tr>`,
        )
        .join('')}</tbody></table></div>
    <ul class="labnote muted">
      <li><b>초과 수익</b>: 같은 날 다른 종목을 아무거나 샀을 때보다 얼마나 나았는지입니다. 왕복 거래 비용 ${fmtNum(info.cost * 100, 2)}%를 뺐습니다. 하락 신호는 피해서 얻은 몫입니다.</li>
      <li><b>통과</b>: 2022년까지와 2023년부터, 두 기간 모두 우연으로 보기 어려울 만큼 나은 규칙입니다. <b>손해</b>: 두 기간 모두 비용을 빼면 아무거나 산 것보다 못했습니다.</li>
      <li>지금 상장된 종목만 들어 있어, 사라진 종목의 손실이 빠진 만큼 실제보다 좋게 나올 수 있습니다.</li>
      <li>과거 성적이며 앞으로의 수익을 보장하지 않습니다.</li>
    </ul>
    ${shapesHtml(labShapes)}`;
}

// ── 왼쪽 상위 목록 ──
async function loadRank() {
  const m = state.market;
  try {
    const { items } = await api(`/ranking?market=${m}`);
    if (m !== state.market) return;
    state.rank = items;
    renderRank();
  } catch (e) {
    if (m === state.market && !state.rank.length) $('#rankList').innerHTML = `<li class="muted">${esc(e.message)}</li>`;
  }
}
function renderRank() {
  const cur = item().code;
  $('#rankList').innerHTML = state.rank
    .map(
      (r, i) => `<li data-i="${i}" class="${r.code === cur ? 'on' : ''}">
        <span class="nm">${esc(r.name)}</span><span class="px">${fmtPrice(r.market, r.price)}</span>
        <span class="sub">${esc(r.sym)} · ${esc(r.ex)}</span><span class="pc ${cls(r.changePct)}">${fmtPct(r.changePct)}</span>
      </li>`,
    )
    .join('');
}
$('#rankList').onclick = (e) => {
  const li = e.target.closest('li[data-i]');
  if (li) selectItem(state.rank[Number(li.dataset.i)]);
};

// ── 검색 ──
let searchTimer;
let searchItems = [];
$('#q').oninput = (e) => {
  clearTimeout(searchTimer);
  const text = e.target.value.trim();
  if (!text) return void ($('#results').hidden = true);
  searchTimer = setTimeout(async () => {
    const m = state.market;
    try {
      const { items } = await api(`/search?market=${m}&q=${encodeURIComponent(text)}`);
      if (m !== state.market || $('#q').value.trim() !== text) return;
      searchItems = items;
      $('#results').innerHTML = items.length
        ? items.map((r, i) => `<li data-i="${i}"><span>${esc(r.name)}</span><span class="muted">${esc(r.sym)} · ${esc(r.ex)}</span></li>`).join('')
        : `<li class="none">${MARKET_NAME[m]} 시장에서 찾지 못했습니다</li>`;
      $('#results').hidden = false;
    } catch (err) {
      $('#results').innerHTML = `<li class="none">${esc(err.message)}</li>`;
      $('#results').hidden = false;
    }
  }, 220);
};
$('#q').onkeydown = (e) => {
  if (e.key === 'Enter' && searchItems.length && !$('#results').hidden) pickSearch(0);
  if (e.key === 'Escape') $('#results').hidden = true;
};
function pickSearch(i) {
  const it = searchItems[i];
  if (!it) return;
  $('#results').hidden = true;
  $('#q').value = '';
  selectItem(it);
}
$('#results').onclick = (e) => {
  const li = e.target.closest('li[data-i]');
  if (li) pickSearch(Number(li.dataset.i));
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('.search')) $('#results').hidden = true;
});

// ── 종목 머리 ──
function inWatch() {
  return state.watch.some((w) => w.market === state.market && w.code === item().code);
}
function renderHead() {
  const it = item();
  const qt = state.quote;
  $('#symHead').innerHTML = `
    <div>
      <div class="title"><h1>${esc(qt?.name || it.name)}</h1><span class="tag">${esc(it.sym || it.code)} · ${esc(qt?.ex || it.ex || '')}</span></div>
      <div class="title">
        <span class="price ${cls(qt?.change)}">${qt ? fmtPrice(it.market, qt.price) : '—'}</span>
        <span class="chg ${cls(qt?.change)}">${qt ? `${sign(qt.change)}${fmtNum(qt.change, digits(it.market, qt.price))} (${fmtPct(qt.changePct)})` : ''}</span>
      </div>
    </div>
    <button class="btn star" id="starBtn" aria-pressed="${inWatch()}">${inWatch() ? '★ 관심 종목' : '☆ 관심 종목 담기'}</button>`;
  $('#starBtn').onclick = toggleWatch;
}
async function toggleWatch() {
  if (!state.user) return openAuth('login');
  const it = item();
  try {
    if (inWatch()) await api(`/watchlist?${itemQuery(it)}`, { method: 'DELETE' });
    else await api('/watchlist', { method: 'POST', body: it });
    await loadMine();
    renderHead();
    if (ses().tab === 'watch') renderWatch();
  } catch (e) {
    toast(e.message, true);
  }
}
async function loadQuote() {
  const key = itemKey();
  try {
    const qt = await api(`/quote?${itemQuery()}`);
    if (key !== itemKey()) return;
    state.quote = qt;
    renderHead();
    if (ses().tab === 'finance') renderInfos();
  } catch (e) {
    if (key === itemKey() && !state.quote) toast(e.message, true);
  }
}

// ── 차트 ──
let chart = null;
let layers = []; // { series, data(candles, calc) }
let candlesNow = [];
let chartKey = '';
let analysisNow = null;
let drawMode = null; // 'h' 수평선 | 't' 추세선
let drawPending = null; // 추세선 첫 점
const SIG = {
  golden: ['골든', '#f5b301'],
  dead: ['데드', '#8b8fff'],
  rsiHigh: ['과열', '#f0465a'],
  rsiLow: ['침체', '#3d8bff'],
  volume: ['거래량', '#9aa4b2'],
};
const drawKey = () => `si.draw.${itemKey()}:${ses().tf}`;
function loadDrawings() {
  try {
    const v = JSON.parse(localStorage.getItem(drawKey()) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function saveDrawings(list) {
  if (list.length) localStorage.setItem(drawKey(), JSON.stringify(list));
  else localStorage.removeItem(drawKey());
}
function setDrawMode(mode) {
  drawMode = mode;
  drawPending = null;
  $$('#drawSeg button').forEach((b) => b.classList.toggle('on', b.dataset.draw === mode));
  $('#chart').classList.toggle('drawing', !!mode);
  $('#drawHint').textContent = mode === 'h' ? '차트에서 선을 그을 가격을 누르세요' : mode === 't' ? '차트에서 시작 봉을 누르세요' : '';
}

const lineData = (candles, arr) => {
  const out = [];
  for (let i = 0; i < candles.length; i++) if (arr[i] != null) out.push({ time: candles[i].time, value: arr[i] });
  return out;
};
function calc(candles) {
  const closes = candles.map((c) => c.close);
  const memo = {};
  const once = (k, fn) => (memo[k] ??= fn());
  return {
    ma: (p) => once(`ma${p}`, () => sma(closes, p)),
    bb: () => once('bb', () => bollinger(closes)),
    rsi: () => once('rsi', () => rsi(closes)),
    macd: () => once('macd', () => macd(closes)),
  };
}

function buildChart(candles, { keepView = false } = {}) {
  const view = keepView && chart ? chart.timeScale().getVisibleLogicalRange() : null;
  if (chart) chart.remove();
  layers = [];
  const m = state.market;
  const tf = ses().tf;
  const last = candles[candles.length - 1]?.close ?? 1;
  const prec = digits(m, last);
  const priceFormat = { type: 'price', precision: prec, minMove: 1 / 10 ** prec };
  chart = LC.createChart($('#chart'), {
    autoSize: true,
    layout: { background: { type: 'solid', color: 'transparent' }, textColor: '#8a94a3', fontSize: 12, panes: { separatorColor: '#262e3a', separatorHoverColor: '#3a4556' } },
    grid: { vertLines: { color: '#1a212b' }, horzLines: { color: '#1a212b' } },
    rightPriceScale: { borderColor: '#262e3a' },
    timeScale: { borderColor: '#262e3a', timeVisible: tf === 'm15', secondsVisible: false },
    crosshair: { mode: 0 },
    localization: { locale: 'ko-KR' },
  });
  const add = (type, opts, pane, data) => {
    const series = chart.addSeries(type, { lastValueVisible: false, priceLineVisible: false, ...opts }, pane);
    layers.push({ series, data });
    return series;
  };

  const candleSeries = add(
    LC.CandlestickSeries,
    { upColor: COLORS.up, downColor: COLORS.down, borderVisible: false, wickUpColor: COLORS.up, wickDownColor: COLORS.down, priceFormat, lastValueVisible: true, priceLineVisible: true },
    0,
    (cs) => cs,
  );
  if (state.ind.vol) {
    const v = add(LC.HistogramSeries, { priceFormat: { type: 'volume' }, priceScaleId: 'vol' }, 0, (cs) =>
      cs.map((c) => ({ time: c.time, value: c.volume, color: c.close >= c.open ? 'rgba(240,70,90,.35)' : 'rgba(61,139,255,.35)' })),
    );
    v.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
  }
  for (const p of [5, 20, 60, 120]) {
    if (state.ind[`ma${p}`]) add(LC.LineSeries, { color: COLORS[`ma${p}`], lineWidth: 1, priceFormat, crosshairMarkerVisible: false }, 0, (cs, k) => lineData(cs, k.ma(p)));
  }
  if (state.ind.bb) {
    for (const side of ['upper', 'lower']) {
      add(LC.LineSeries, { color: COLORS.bb, lineWidth: 1, lineStyle: 2, priceFormat, crosshairMarkerVisible: false }, 0, (cs, k) => lineData(cs, k.bb()[side]));
    }
  }
  // ── 자동 분석(신호·지지/저항·추세선·패턴)과 직접 그린 선 ──
  const A = analyze(candles);
  analysisNow = A;
  const tIndex = new Map(candles.map((c, i) => [c.time, i]));
  const overlay = (pts, color, style = 0, width = 1) => {
    const data = pts
      .filter((q) => tIndex.has(q.time))
      .sort((a, b) => a.time - b.time)
      .filter((q, i, arr) => !i || q.time !== arr[i - 1].time);
    if (data.length < 2) return;
    chart
      .addSeries(LC.LineSeries, { color, lineWidth: width, lineStyle: style, priceFormat, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false, autoscaleInfoProvider: () => null }, 0)
      .setData(data);
  };
  const marks = [];
  if (state.ind.sig) {
    for (const g of A.signals) {
      marks.push({ time: g.time, position: g.dir === 'up' ? 'belowBar' : 'aboveBar', color: SIG[g.type][1], shape: g.type === 'volume' ? 'circle' : g.dir === 'up' ? 'arrowUp' : 'arrowDown', text: SIG[g.type][0] });
    }
  }
  if (state.ind.lv) {
    for (const l of A.levels) {
      const res = l.kind === 'resistance';
      candleSeries.createPriceLine({ price: l.price, color: res ? 'rgba(240,70,90,.75)' : 'rgba(61,139,255,.75)', lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: res ? '저항' : '지지' });
    }
  }
  if (state.ind.tl) for (const t of A.trendlines) overlay([t.from, t.to], t.kind === 'support' ? '#35c28b' : '#ff8a4c', 0, 2);
  if (state.ind.pt) {
    for (const pat of A.patterns) {
      for (const ln of pat.lines) overlay(ln, '#e6c84f', 2, 1);
      for (const mk of pat.marks) marks.push({ time: mk.time, position: mk.pos === 'below' ? 'belowBar' : 'aboveBar', color: '#e6c84f', shape: 'circle', text: mk.text });
    }
  }
  const lastI = candles.length - 1;
  for (const d of loadDrawings()) {
    if (d.type === 'h') {
      candleSeries.createPriceLine({ price: d.price, color: '#c9d1d9', lineWidth: 1, lineStyle: 0, axisLabelVisible: true, title: '' });
    } else {
      const ia = tIndex.get(d.a?.time);
      const ib = tIndex.get(d.b?.time);
      if (ia == null || ib == null || ia === ib) continue;
      const [p0, p1, i0, i1] = ia < ib ? [d.a, d.b, ia, ib] : [d.b, d.a, ib, ia];
      const slope = (p1.value - p0.value) / (i1 - i0);
      overlay([p0, p1, { time: candles[lastI].time, value: p0.value + slope * (lastI - i0) }], '#c9d1d9', 0, 1);
    }
  }
  if (marks.length) LC.createSeriesMarkers(candleSeries, marks.sort((a, b) => a.time - b.time));

  let pane = 1;
  const subPanes = [];
  if (state.ind.rsi) {
    const s = add(LC.LineSeries, { color: COLORS.rsi, lineWidth: 1, lastValueVisible: true, priceFormat: { type: 'price', precision: 1, minMove: 0.1 } }, pane, (cs, k) => lineData(cs, k.rsi()));
    s.createPriceLine({ price: 70, color: 'rgba(240,70,90,.5)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
    s.createPriceLine({ price: 30, color: 'rgba(61,139,255,.5)', lineWidth: 1, lineStyle: 2, axisLabelVisible: false, title: '' });
    subPanes.push(pane++);
  }
  if (state.ind.macd) {
    const mf = { type: 'price', precision: Math.max(prec, 2), minMove: 1 / 10 ** Math.max(prec, 2) };
    add(LC.HistogramSeries, { priceFormat: mf }, pane, (cs, k) =>
      lineData(cs, k.macd().hist).map((d) => ({ ...d, color: d.value >= 0 ? 'rgba(240,70,90,.5)' : 'rgba(61,139,255,.5)' })),
    );
    add(LC.LineSeries, { color: COLORS.macd, lineWidth: 1, priceFormat: mf }, pane, (cs, k) => lineData(cs, k.macd().line));
    add(LC.LineSeries, { color: COLORS.signal, lineWidth: 1, priceFormat: mf }, pane, (cs, k) => lineData(cs, k.macd().signal));
    subPanes.push(pane++);
  }
  fillChart(candles);
  const panes = chart.panes();
  for (const i of subPanes) panes[i]?.setHeight(110);
  const n = candles.length;
  chart.timeScale().setVisibleLogicalRange(view || { from: Math.max(0, n - 130), to: n + 4 });

  chart.subscribeClick((ev) => {
    if (!drawMode || !ev.point) return;
    const price = candleSeries.coordinateToPrice(ev.point.y);
    if (price == null || !(price > 0)) return;
    const list = loadDrawings();
    if (drawMode === 'h') list.push({ type: 'h', price });
    else {
      if (ev.time == null) return void toast('봉이 있는 자리를 눌러 주세요', true);
      if (!drawPending) {
        drawPending = { time: ev.time, value: price };
        $('#drawHint').textContent = '끝 봉을 누르세요 (선은 오른쪽 끝까지 이어집니다)';
        return;
      }
      if (drawPending.time === ev.time) return;
      list.push({ type: 't', a: drawPending, b: { time: ev.time, value: price } });
    }
    saveDrawings(list.slice(-30));
    setDrawMode(null);
    buildChart(candlesNow, { keepView: true });
  });

  chart.subscribeCrosshairMove((p) => {
    const c = p.time ? p.seriesData.get(candleSeries) : null;
    renderLegend(c || candlesNow[candlesNow.length - 1]);
  });
}
function fillChart(candles) {
  candlesNow = candles;
  const k = calc(candles);
  for (const l of layers) l.series.setData(l.data(candles, k));
  renderLegend(candles[candles.length - 1]);
  renderIndCards(candles);
  renderAnalysis();
}
function renderAnalysis() {
  const a = analysisNow;
  if (!a) return void ($('#anaBox').innerHTML = '');
  const m = state.market;
  const d = describe(a, (v) => fmtPrice(m, v));
  const block = (title, rows, none) =>
    `<div class="anablock"><div class="k">${title}</div>${rows.length ? `<ul>${rows.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>` : `<p class="muted">${none}</p>`}</div>`;
  $('#anaBox').innerHTML =
    block('패턴', d.patterns, '지금 봉 기준으로 감지된 패턴이 없습니다.') +
    block('지지선·저항선', d.levels, '여러 번 닿은 가격대가 없습니다.') +
    block('추세선', d.trendlines, '조건에 맞는 추세선이 없습니다.') +
    block('최근 신호', d.signals, '최근 신호가 없습니다.');
}
function renderLegend(c) {
  if (!c) return void ($('#legend').innerHTML = '');
  const d = digits(state.market, c.close);
  const color = c.close >= c.open ? 'up' : 'down';
  $('#legend').innerHTML = ['시', '고', '저', '종'].map((k, i) => `<span>${k} <b class="${color}">${fmtNum([c.open, c.high, c.low, c.close][i], d)}</b></span>`).join('');
}
function renderIndCards(candles) {
  const s = summarize(candles.map((c) => c.close));
  if (!s) return void ($('#indCards').innerHTML = '');
  const m = state.market;
  const tfName = { m15: '15분봉', d: '일봉', w: '주봉', M: '월봉' }[ses().tf];
  const cards = [];
  if (s.rsi14 != null) {
    const st = s.rsi14 >= 70 ? ['과열 구간', 'up'] : s.rsi14 <= 30 ? ['침체 구간', 'down'] : ['중립 구간', ''];
    cards.push(['RSI(14)', fmtNum(s.rsi14, 1), `<span class="${st[1]}">${st[0]}</span> · 70 이상 과열, 30 이하 침체`]);
  }
  if (s.macd != null && s.macdSignal != null) {
    const upSide = s.macd >= s.macdSignal;
    cards.push(['MACD(12,26,9)', fmtNum(s.macdHist, Math.max(2, digits(m, s.last))), `<span class="${upSide ? 'up' : 'down'}">${upSide ? '신호선 위' : '신호선 아래'}</span> · 막대 값(선−신호선)`]);
  }
  const mas = [s.ma5, s.ma20, s.ma60].filter((v) => v != null);
  if (mas.length === 3) {
    const arr = s.ma5 > s.ma20 && s.ma20 > s.ma60 ? ['정배열', 'up'] : s.ma5 < s.ma20 && s.ma20 < s.ma60 ? ['역배열', 'down'] : ['혼조', ''];
    cards.push(['이동평균 배열', `<span class="${arr[1]}">${arr[0]}</span>`, `5 · 20 · 60 = ${fmtNum(s.ma5, digits(m, s.ma5))} · ${fmtNum(s.ma20, digits(m, s.ma20))} · ${fmtNum(s.ma60, digits(m, s.ma60))}`]);
  }
  if (s.bbUpper != null) {
    const pos = ((s.last - s.bbLower) / (s.bbUpper - s.bbLower)) * 100;
    cards.push(['볼린저 밴드 위치', `${fmtNum(pos, 0)}%`, '0% = 하단, 100% = 상단']);
  }
  const rets = [['5', s.ret5], ['20', s.ret20], ['60', s.ret60]].filter(([, v]) => v != null);
  if (rets.length) cards.push(['구간 등락률', `<span class="${cls(rets[0][1])}">${fmtPct(rets[0][1])}</span>`, rets.map(([k, v]) => `${k}봉 ${fmtPct(v)}`).join(' · ')]);
  $('#indCards').innerHTML = cards.map(([k, v, d]) => `<div class="card"><div class="k">${k} · ${tfName}</div><div class="v">${v}</div><div class="d">${d}</div></div>`).join('');
}

function chartState(msg) {
  $('#chartState').hidden = !msg;
  $('#chartState').textContent = msg || '';
}
async function loadChart({ quiet = false } = {}) {
  const key = `${itemKey()}:${ses().tf}`;
  $$('#tfSeg button').forEach((b) => b.classList.toggle('on', b.dataset.tf === ses().tf));
  $$('#indChips input, #anaChips input').forEach((c) => (c.checked = !!state.ind[c.dataset.ind]));
  if (!quiet) chartState('차트를 불러오는 중…');
  try {
    const { candles } = await api(`/candles?${itemQuery(item(), { tf: ses().tf })}`);
    if (key !== `${itemKey()}:${ses().tf}` || ses().tab !== 'chart') return;
    if (!candles.length) return chartState('차트 자료가 없습니다');
    if (chartKey !== key) {
      setDrawMode(null);
      renderChartAi();
    }
    buildChart(candles, { keepView: quiet && chartKey === key });
    chartKey = key;
    chartState('');
  } catch (e) {
    if (!quiet && key === `${itemKey()}:${ses().tf}`) chartState(e.message);
  }
}
$$('#tfSeg button').forEach(
  (b) =>
    (b.onclick = () => {
      ses().tf = b.dataset.tf;
      save();
      loadChart();
    }),
);
$$('#indChips input, #anaChips input').forEach(
  (c) =>
    (c.onchange = () => {
      state.ind[c.dataset.ind] = c.checked;
      save();
      if (candlesNow.length) buildChart(candlesNow, { keepView: true });
    }),
);

$$('#drawSeg button').forEach(
  (b) =>
    (b.onclick = () => {
      const act = b.dataset.draw;
      if (act === 'h' || act === 't') return setDrawMode(drawMode === act ? null : act);
      const list = loadDrawings();
      if (!list.length) return void toast('그린 선이 없습니다');
      saveDrawings(act === 'undo' ? list.slice(0, -1) : []);
      setDrawMode(null);
      if (candlesNow.length) buildChart(candlesNow, { keepView: true });
    }),
);

// AI 차트 해설(지금 보고 있는 봉 종류 기준)
const chartAiCache = new Map();
const chartAiKey = () => `${itemKey()}:${ses().tf}`;
function renderChartAi() {
  const out = chartAiCache.get(chartAiKey());
  $('#chartAiBody').innerHTML = out
    ? `<div class="md">${md(out.content)}</div><div class="meta">${new Date(out.createdAt).toLocaleString('ko-KR')} 작성 · 투자 권유가 아닙니다</div>`
    : '';
  $('#chartAiBtn').textContent = out ? '새로 만들기' : '해설 만들기';
}
$('#chartAiBtn').onclick = async () => {
  if (!state.user) return openAuth('login');
  const key = chartAiKey();
  const btn = $('#chartAiBtn');
  btn.disabled = true;
  $('#chartAiBody').innerHTML = '<div class="empty">AI가 차트를 읽고 있습니다… (보통 10~40초)</div>';
  try {
    const out = await api('/ai/chart', { method: 'POST', body: { ...item(), tf: ses().tf, force: chartAiCache.has(key) } });
    chartAiCache.set(key, out);
    if (key === chartAiKey()) renderChartAi();
  } catch (e) {
    if (key === chartAiKey()) $('#chartAiBody').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
};

// ── 재무 ──
function renderInfos() {
  const qt = state.quote;
  const m = state.market;
  $('#infos').innerHTML = qt
    ? qt.infos
        .map((i) => {
          const v = typeof i.value === 'number' ? (i.money ? `${fmtMoney(i.value)}원` : m === 'coin' && !/거래량/.test(i.key) ? fmtPrice(m, i.value) : fmtNum(i.value, i.value < 100 ? 2 : 0)) : esc(i.value);
          return `<div><div class="k">${esc(i.key)}</div><div class="v">${v}${i.note ? ` <span class="muted" style="font-weight:400;font-size:12px">${esc(i.note)}</span>` : ''}</div></div>`;
        })
        .join('')
    : '<div class="muted">불러오는 중…</div>';
}
const toNum = (s) => {
  const n = Number(String(s ?? '').replace(/,/g, ''));
  return s == null || !Number.isFinite(n) ? null : n;
};
async function loadFinance() {
  renderInfos();
  const box = $('#finBox');
  if (state.market === 'coin') {
    box.innerHTML = '<div class="empty">가상자산은 매출·이익 같은 재무제표가 없어 시세 수치만 보여 드립니다.</div>';
    return;
  }
  const key = itemKey();
  const period = ses().finPeriod;
  box.innerHTML = '<div class="empty">재무 자료를 불러오는 중…</div>';
  try {
    const { finance: fin } = await api(`/finance?${itemQuery(item(), { period })}`);
    if (key !== itemKey() || ses().tab !== 'finance') return;
    const head = `<div class="finhead"><h3>실적·가치 지표 <span class="muted" style="font-weight:400;font-size:12px">${fin ? `단위: ${esc(fin.unit)}` : ''}</span></h3>
      <div class="seg" id="finSeg"><button type="button" data-p="annual" class="${period === 'annual' ? 'on' : ''}">연간</button><button type="button" data-p="quarter" class="${period === 'quarter' ? 'on' : ''}">분기</button></div></div>`;
    if (!fin) {
      box.innerHTML = `${head}<div class="empty">재무 자료가 없습니다.</div>`;
    } else {
      const th = fin.periods.map((p) => `<th class="${p.estimate ? 'est' : ''}">${esc(p.title)}${p.estimate ? ' (추정)' : ''}</th>`).join('');
      const rows = fin.rows
        .map((r) => `<tr><td>${esc(r.title)}</td>${r.values.map((v, i) => `<td class="${fin.periods[i].estimate ? 'est' : ''} ${toNum(v) < 0 ? 'down' : ''}">${v == null ? '-' : esc(v)}</td>`).join('')}</tr>`)
        .join('');
      const bars = ['매출액', '영업이익', '당기순이익']
        .map((title) => fin.rows.find((r) => r.title === title))
        .filter(Boolean)
        .map((r) => {
          const vals = r.values.map(toNum);
          const max = Math.max(...vals.map((v) => Math.abs(v ?? 0)), 1);
          const cols = vals
            .map((v, i) => `<div class="col"><span class="val">${v == null ? '-' : fmtNum(v, 0)}</span><div class="bar ${v < 0 ? 'neg' : ''} ${fin.periods[i].estimate ? 'estb' : ''}" style="height:${v == null ? 0 : (Math.abs(v) / max) * 78}%"></div><span class="lab">${esc(fin.periods[i].title)}</span></div>`)
            .join('');
          return `<div class="barbox"><div class="k">${esc(r.title)}</div><div class="barrow">${cols}</div></div>`;
        })
        .join('');
      box.innerHTML = `${head}<div class="tablewrap"><table><thead><tr><th>항목</th>${th}</tr></thead><tbody>${rows}</tbody></table></div><div class="bars">${bars}</div>`;
    }
    $$('#finSeg button').forEach(
      (b) =>
        (b.onclick = () => {
          ses().finPeriod = b.dataset.p;
          loadFinance();
        }),
    );
  } catch (e) {
    if (key === itemKey()) box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

// ── AI 요약·뉴스 ──
function md(text) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>');
  let html = '';
  let list = false;
  let table = null; // 표 줄을 모으는 중이면 행 배열
  const cells = (l) => l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  const flushTable = () => {
    if (!table) return;
    const [head, ...body] = table;
    html += `<div class="tablewrap"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body
      .map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table></div>`;
    table = null;
  };
  for (const raw of [...text.split('\n'), '']) {
    const line = raw.trim();
    if (line.startsWith('|')) {
      if (list) {
        html += '</ul>';
        list = false;
      }
      if (!/^\|[\s:|-]+\|?$/.test(line)) (table ??= []).push(cells(line));
      continue;
    }
    flushTable();
    const li = /^[-*•]\s+(.*)$/.exec(line);
    if (list && !li) {
      html += '</ul>';
      list = false;
    }
    if (!line) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) html += `<h4>${inline(h[1])}</h4>`;
    else if (li) {
      if (!list) {
        html += '<ul>';
        list = true;
      }
      html += `<li>${inline(li[1])}</li>`;
    } else html += `<p>${inline(line)}</p>`;
  }
  return html + (list ? '</ul>' : '');
}
const aiCache = new Map();
function renderAi(out) {
  $('#aiBody').innerHTML = out
    ? `<div class="md">${md(out.content)}</div><div class="meta">${new Date(out.createdAt).toLocaleString('ko-KR')} 작성 · 30분 동안 같은 요약을 보여 드립니다 · 투자 권유가 아닙니다</div>`
    : '<div class="empty">"요약 만들기"를 누르면 이 종목의 현재 상태를 정리해 드립니다.</div>';
  $('#aiBtn').textContent = out ? '새로 만들기' : '요약 만들기';
}
async function loadAi() {
  const key = itemKey();
  renderAi(aiCache.get(key));
  $('#newsList').innerHTML = '<li class="muted">불러오는 중…</li>';
  try {
    const { items } = await api(`/news?${itemQuery()}`);
    if (key !== itemKey()) return;
    $('#newsList').innerHTML = items.length
      ? items
          .map((n) => {
            const t = String(n.time || '');
            const when = t.length >= 12 ? `${t.slice(4, 6)}.${t.slice(6, 8)} ${t.slice(8, 10)}:${t.slice(10, 12)}` : '';
            const title = n.url ? `<a class="t" href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">${esc(n.title)}</a>` : `<span class="t">${esc(n.title)}</span>`;
            return `<li>${title}<div class="s">${esc(n.source || '')} · ${when}</div>${n.summary ? `<div class="b">${esc(n.summary)}</div>` : ''}</li>`;
          })
          .join('')
      : `<li class="muted">${state.market === 'coin' ? '가상자산은 뉴스 출처를 아직 연결하지 않았습니다.' : '최근 뉴스가 없습니다.'}</li>`;
  } catch (e) {
    if (key === itemKey()) $('#newsList').innerHTML = `<li class="muted">${esc(e.message)}</li>`;
  }
}
$('#aiBtn').onclick = async () => {
  if (!state.user) return openAuth('login');
  const key = itemKey();
  const btn = $('#aiBtn');
  btn.disabled = true;
  $('#aiBody').innerHTML = '<div class="empty">AI가 자료를 읽고 있습니다… (보통 10~40초)</div>';
  try {
    const out = await api('/ai/report', { method: 'POST', body: { ...item(), force: aiCache.has(key) } });
    aiCache.set(key, out);
    if (key === itemKey()) renderAi(out);
  } catch (e) {
    if (key === itemKey()) $('#aiBody').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
};

// ── 관심 종목·알림 ──
function renderWatch() {
  const box = $('#watchBox');
  if (!state.user) {
    box.innerHTML = `<div class="gate"><p>관심 종목과 가격 알림은 로그인 후 쓸 수 있습니다.</p><button class="btn primary" id="gateBtn">로그인 / 회원가입</button></div>`;
    $('#gateBtn').onclick = () => openAuth('login');
    return;
  }
  const m = state.market;
  const it = item();
  const watch = state.watch.filter((w) => w.market === m);
  const alerts = state.alerts.filter((a) => a.market === m);
  const canNotify = 'Notification' in window && Notification.permission === 'default';
  box.innerHTML = `<div class="watchgrid">
    <div>
      <h3>${MARKET_NAME[m]} 관심 종목 <span class="muted" style="font-weight:400">${watch.length}</span></h3>
      ${
        watch.length
          ? `<ul class="rowlist">${watch
              .map(
                (w, i) => `<li><div class="grow"><div class="nm" data-w="${i}">${esc(w.name)}</div><div class="sub">${esc(w.sym || w.code)} · ${esc(w.ex || '')}</div></div>
                <div class="r"><div>${fmtPrice(m, w.price)}</div><div class="${cls(w.changePct)}" style="font-size:12px">${fmtPct(w.changePct)}</div></div>
                <button class="x" data-wx="${i}" aria-label="관심 종목에서 빼기">×</button></li>`,
              )
              .join('')}</ul>`
          : '<div class="empty">아직 담은 종목이 없습니다. 종목 이름 옆 "☆ 관심 종목 담기"를 눌러 보세요.</div>'
      }
    </div>
    <div>
      <h3>가격 알림</h3>
      <form class="alertform" id="alertForm">
        <span><b>${esc(it.name)}</b> 가격이</span>
        <input name="targetPrice" type="number" step="any" min="0" required placeholder="${state.quote ? state.quote.price : '가격'}" aria-label="알림 가격">
        <select name="direction" aria-label="조건"><option value="above">이상이 되면</option><option value="below">이하가 되면</option></select>
        <button class="btn primary small">알림 추가</button>
      </form>
      ${canNotify ? '<p><button class="btn small" id="notifyBtn">브라우저 알림 켜기</button> <span class="muted" style="font-size:12px">켜 두면 다른 창을 보고 있어도 알려 드립니다(이 페이지가 열려 있을 때).</span></p>' : ''}
      ${
        alerts.length
          ? `<ul class="rowlist">${alerts
              .map(
                (a) => `<li><div class="grow"><div class="nm" data-a="${a.id}">${esc(a.name)}</div>
                <div class="sub">${fmtPrice(m, a.targetPrice)} ${a.direction === 'above' ? '이상' : '이하'}</div></div>
                <div class="r">${a.active ? '<span class="muted" style="font-size:12px">대기 중</span>' : `<span class="done">도달 ${fmtPrice(m, a.triggeredPrice)}</span><div class="sub">${new Date(a.triggeredAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</div>`}</div>
                <button class="x" data-ax="${a.id}" aria-label="알림 지우기">×</button></li>`,
              )
              .join('')}</ul>`
          : '<div class="empty">켜 둔 알림이 없습니다.</div>'
      }
    </div></div>`;

  box.onclick = async (e) => {
    const t = e.target;
    try {
      if (t.dataset.w) return selectItemKeepTab(watch[Number(t.dataset.w)]);
      if (t.dataset.a) {
        const a = alerts.find((x) => String(x.id) === t.dataset.a);
        return a && selectItemKeepTab(a);
      }
      if (t.dataset.wx) {
        await api(`/watchlist?${itemQuery(watch[Number(t.dataset.wx)])}`, { method: 'DELETE' });
      } else if (t.dataset.ax) {
        await api(`/alerts/${Number(t.dataset.ax)}`, { method: 'DELETE' });
      } else if (t.id === 'notifyBtn') {
        await Notification.requestPermission();
        return renderWatch();
      } else return;
      await loadMine();
      renderHead();
      renderWatch();
    } catch (err) {
      toast(err.message, true);
    }
  };
  $('#alertForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await api('/alerts', { method: 'POST', body: { ...it, direction: f.get('direction'), targetPrice: Number(f.get('targetPrice')) } });
      await loadMine();
      renderWatch();
      toast('알림을 추가했습니다');
    } catch (err) {
      toast(err.message, true);
    }
  };
}
function selectItemKeepTab(it) {
  selectItem(it);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ── 주기 갱신 ──
setInterval(() => {
  if (document.hidden) return;
  loadQuote();
}, 10_000);
setInterval(() => {
  if (document.hidden) return;
  loadRank();
  if (ses().tab === 'chart') loadChart({ quiet: true });
  if (state.user) {
    loadMine()
      .then(() => {
        if (ses().tab === 'watch' && !document.activeElement?.closest('#alertForm')) renderWatch();
      })
      .catch(() => {});
  }
}, 30_000);

// ── 시작 ──
(async () => {
  renderMode();
  renderAccount();
  try {
    state.user = (await api('/auth/me')).user;
    renderAccount();
    await loadMine();
  } catch {
    /* 로그인 정보 없이 계속 */
  }
  setMarket(state.market);
})();
