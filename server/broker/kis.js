// 한국투자증권 공식 Open API 연결(조회·국내 주식 지정가 주문·취소).
// 서버 주인의 실제 계좌다. 주문은 반드시 trade.js 를 거칠 것 — 한도·잠금·비밀번호 검사가 거기 있다.
import '../env.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = { live: 'https://openapi.koreainvestment.com:9443', paper: 'https://openapivts.koreainvestment.com:29443' };
// 시험용: 이 컴퓨터에 띄운 가짜 증권사로만 돌린다(다른 주소로는 돌릴 수 없다)
const MOCK = /^\d{2,5}$/.test(process.env.KIS_MOCK_PORT || '') ? `http://127.0.0.1:${process.env.KIS_MOCK_PORT}` : null;
const hostOf = (env) => MOCK || HOST[env];
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');

function config(env) {
  const P = env === 'live' ? 'KIS_LIVE' : 'KIS_PAPER';
  const acct = String(process.env[`${P}_ACCOUNT`] || '').replace(/\D/g, '');
  // 계좌번호 뒤 2자리(상품코드)를 안 적었으면 종합계좌(01)로 본다
  const c = { env, key: process.env[`${P}_APP_KEY`], secret: process.env[`${P}_APP_SECRET`], cano: acct.slice(0, 8), prdt: acct.slice(8, 10) || '01' };
  return c.key && c.secret && c.cano.length === 8 ? c : null;
}
export const configured = (env) => !!config(env);

// 접근 토큰은 하루짜리이고 발급할 때마다 알림이 가므로, 파일에 두고 다시 쓴다(깃 제외, 본인만 읽기)
const tokenFile = (env) => path.join(ROOT, `.kis-token.${MOCK ? 'mock' : env}.json`);
async function token(c) {
  try {
    const t = JSON.parse(fs.readFileSync(tokenFile(c.env), 'utf8'));
    if (t.exp > Date.now() + 600_000 && t.key4 === c.key.slice(-4)) return t.token;
  } catch {
    // 저장된 토큰이 없으면 새로 받는다
  }
  const res = await fetch(`${hostOf(c.env)}/oauth2/tokenP`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ grant_type: 'client_credentials', appkey: c.key, appsecret: c.secret }),
    signal: AbortSignal.timeout(15_000),
  });
  const d = await res.json().catch(() => ({}));
  if (!d.access_token) throw new Error(`토큰 발급 실패 ${res.status} ${d.error_code || ''} ${d.error_description || ''}`.trim());
  const save = { token: d.access_token, exp: Date.now() + Number(d.expires_in || 0) * 1000, key4: c.key.slice(-4) };
  fs.writeFileSync(tokenFile(c.env), JSON.stringify(save), { mode: 0o600 });
  return d.access_token;
}

// 이 계정은 1초에 3건쯤만 받는다. 화면·검사·자동 매매가 한꺼번에 불러도 줄을 세워 간격을 둔다
const gapOf = (env) => (MOCK ? 0 : env === 'paper' ? 600 : 400); // 모의투자 서버는 한도가 더 낮다
let nextAt = 0;
async function slot(env) {
  const wait = Math.max(0, nextAt - Date.now());
  nextAt = Math.max(nextAt, Date.now()) + gapOf(env);
  if (wait) await new Promise((r) => setTimeout(r, wait));
}
// 조회는 한도 초과(EGW00201)면 잠깐 쉬고 다시 묻는다. 주문(post)은 두 번 나갈 수 있어 다시 보내지 않는다
export async function get(env, url, trId, params) {
  for (let tryNo = 1; ; tryNo++) {
    try {
      return await getOnce(env, url, trId, params);
    } catch (e) {
      if (tryNo >= 4 || !/EGW00201/.test(e.message)) throw e;
      nextAt = Math.max(nextAt, Date.now() + 1000);
    }
  }
}
async function getOnce(env, url, trId, params) {
  const c = config(env);
  if (!c) throw new Error('키 또는 계좌번호가 .env 에 없습니다');
  await slot(env);
  const res = await fetch(`${hostOf(env)}${url}?${new URLSearchParams(params(c))}`, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      authorization: `Bearer ${await token(c)}`,
      appkey: c.key,
      appsecret: c.secret,
      tr_id: trId,
      custtype: 'P',
    },
    signal: AbortSignal.timeout(15_000),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok || d.rt_cd !== '0') throw new Error(`${res.status} ${d.msg_cd || ''} ${String(d.msg1 || '').trim()}`);
  return d;
}
const tr = (env, id) => `${env === 'live' ? 'T' : 'V'}${id}`;
const acct = (c) => ({ CANO: c.cano, ACNT_PRDT_CD: c.prdt });

export async function price(env, code) {
  const d = await get(env, '/uapi/domestic-stock/v1/quotations/inquire-price', 'FHKST01010100', () => ({ FID_COND_MRKT_DIV_CODE: 'J', FID_INPUT_ISCD: code }));
  return Number(d.output.stck_prpr);
}
export async function holdings(env) {
  const d = await get(env, '/uapi/domestic-stock/v1/trading/inquire-balance', tr(env, 'TTC8434R'), (c) => ({
    ...acct(c),
    AFHR_FLPR_YN: 'N',
    OFL_YN: '',
    INQR_DVSN: '02',
    UNPR_DVSN: '01',
    FUND_STTL_ICLD_YN: 'N',
    FNCG_AMT_AUTO_RDPT_YN: 'N',
    PRCS_DVSN: '00',
    CTX_AREA_FK100: '',
    CTX_AREA_NK100: '',
  }));
  return d.output1.filter((x) => Number(x.hldg_qty) > 0);
}
// 미수(빚) 없이 시장가로 살 수 있는 금액·수량
export async function buyableKr(env, code) {
  const d = await get(env, '/uapi/domestic-stock/v1/trading/inquire-psbl-order', tr(env, 'TTC8908R'), (c) => ({
    ...acct(c),
    PDNO: code,
    ORD_UNPR: '',
    ORD_DVSN: '01',
    CMA_EVLU_AMT_ICLD_YN: 'N',
    OVRS_ICLD_YN: 'N',
  }));
  return { cash: Number(d.output.nrcvb_buy_amt), qty: Number(d.output.nrcvb_buy_qty) };
}
export async function buyableUs(env, sym, unitPrice, ex = 'NASD') {
  const d = await get(env, '/uapi/overseas-stock/v1/trading/inquire-psamount', tr(env, 'TTS3007R'), (c) => ({
    ...acct(c),
    OVRS_EXCG_CD: ex,
    OVRS_ORD_UNPR: String(unitPrice),
    ITEM_CD: sym,
  }));
  return { usd: Number(d.output.ovrs_ord_psbl_amt || 0) || Number(d.output.frcr_ord_psbl_amt1 || 0) };
}

// 주문 전송. 응답을 못 받으면 접수됐는지 알 수 없으므로 sent=true 를 달아 던진다(절대 자동으로 다시 보내지 말 것)
async function post(env, url, trId, body) {
  const c = config(env);
  if (!c) throw new Error('키 또는 계좌번호가 .env 에 없습니다');
  const auth = await token(c);
  await slot(env);
  let res;
  let d;
  try {
    res = await fetch(`${hostOf(env)}${url}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8', authorization: `Bearer ${auth}`, appkey: c.key, appsecret: c.secret, tr_id: trId, custtype: 'P' },
      body: JSON.stringify({ ...acct(c), ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    d = await res.json();
  } catch (e) {
    throw Object.assign(new Error('증권사 응답을 받지 못했습니다'), { sent: true, cause: e });
  }
  if (d.rt_cd === '0') return d.output;
  const err = new Error(`${d.msg_cd || res.status} ${String(d.msg1 || '').trim()}`);
  // 거절 사유(rt_cd)가 온 것만 확실한 실패다
  err.sent = d.rt_cd == null;
  throw err;
}

// 국내 주식 현금 지정가 주문
export async function order(env, side, code, qty, price) {
  const o = await post(env, '/uapi/domestic-stock/v1/trading/order-cash', tr(env, side === 'buy' ? 'TTC0012U' : 'TTC0011U'), {
    PDNO: code,
    ORD_DVSN: '00',
    ORD_QTY: String(qty),
    ORD_UNPR: String(price),
    EXCG_ID_DVSN_CD: 'KRX',
    SLL_TYPE: side === 'sell' ? '01' : '',
    CNDT_PRIC: '',
  });
  return { no: o.ODNO, org: o.KRX_FWDG_ORD_ORGNO };
}
export const cancel = (env, { no, org }) =>
  post(env, '/uapi/domestic-stock/v1/trading/order-rvsecncl', tr(env, 'TTC0013U'), {
    KRX_FWDG_ORD_ORGNO: org,
    ORGN_ODNO: no,
    ORD_DVSN: '00',
    RVSE_CNCL_DVSN_CD: '02',
    ORD_QTY: '0',
    ORD_UNPR: '0',
    QTY_ALL_ORD_YN: 'Y',
    EXCG_ID_DVSN_CD: 'KRX',
  });

// 오늘 낸 주문과 체결 상태(이 사이트 밖에서 낸 주문도 포함)
export async function today(env) {
  const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date()).replace(/-/g, '');
  const d = await get(env, '/uapi/domestic-stock/v1/trading/inquire-daily-ccld', tr(env, 'TTC0081R'), (c) => ({
    ...acct(c),
    INQR_STRT_DT: ymd,
    INQR_END_DT: ymd,
    SLL_BUY_DVSN_CD: '00',
    PDNO: '',
    CCLD_DVSN: '00',
    INQR_DVSN: '00',
    INQR_DVSN_3: '00',
    ORD_GNO_BRNO: '',
    ODNO: '',
    INQR_DVSN_1: '',
    CTX_AREA_FK100: '',
    CTX_AREA_NK100: '',
    EXCG_ID_DVSN_CD: 'KRX',
  }));
  return (d.output1 || []).map((x) => ({
    no: x.odno,
    org: x.ord_gno_brno,
    side: x.sll_buy_dvsn_cd === '02' ? 'buy' : 'sell',
    code: x.pdno,
    name: x.prdt_name,
    qty: Number(x.ord_qty),
    price: Number(x.ord_unpr),
    filled: Number(x.tot_ccld_qty),
    avg: Number(x.avg_prvs),
    left: Number(x.rmn_qty),
    rejected: Number(x.rjct_qty) > 0,
    cancelled: x.cncl_yn === 'Y' || Number(x.cnc_cfrm_qty) > 0,
    time: x.ord_tmd,
  }));
}
