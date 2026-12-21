// 코인 15분봉 받아 두기.  실행: npm run coin:bars
//
// 출처: 바이낸스 USDⓈ-M 선물 공식 공개 시세(https://fapi.binance.com/fapi/v1/klines). 키가 필요 없다.
// 선물을 쓰는 이유: 내릴 때 버는 쪽(숏)까지 재려면 숏이 되는 시장의 값이어야 한다.
// 저장: data/coin/<종목>.bin — 봉 하나가 Float64 7칸(시작 시각 ms, 시가, 고가, 저가, 종가, 거래량, 사는 쪽이 친 거래량).
//       다시 돌리면 끝에서부터 이어 받는다. 아직 안 끝난 봉은 저장하지 않는다.
// 종목은 지금 큰 종목 20개로 고정했다. "지금까지 살아남은 종목"만 보는 셈이라 과거 성적이 실제보다 좋게 나올 수 있다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SYMBOLS = ['BTC', 'ETH', 'BNB', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'BCH', 'DOT', 'TRX', 'ATOM', 'ETC', 'XLM', 'UNI', 'NEAR', 'FIL', 'AAVE'];
export const STEP = 15 * 60_000;
export const W = 7; // 봉 하나의 칸 수
export const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'coin');
const API = 'https://fapi.binance.com/fapi/v1/klines';
const LIMIT = 1500;
const fileOf = (sym) => path.join(DIR, `${sym}.bin`);

// 바이낸스 응답 한 줄 → 봉 7칸
export const toRow = (r) => [r[0], +r[1], +r[2], +r[3], +r[4], +r[5], +r[9]];
// 봉 7칸짜리 줄들 → { n, t, o, h, l, c, v, tb } (칸별 Float64Array)
export function toCols(sym, flat) {
  const n = Math.floor(flat.length / W);
  const col = (k) => Float64Array.from({ length: n }, (_, i) => flat[i * W + k]);
  return { sym, n, t: col(0), o: col(1), h: col(2), l: col(3), c: col(4), v: col(5), tb: col(6) };
}
export function loadCoin(sym) {
  if (!fs.existsSync(fileOf(sym))) return null;
  const buf = fs.readFileSync(fileOf(sym));
  return toCols(sym, new Float64Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength - (buf.byteLength % 8))));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function page(sym, query) {
  for (let tries = 0; ; tries++) {
    const res = await fetch(`${API}?symbol=${sym}USDT&interval=15m&${query}`, { signal: AbortSignal.timeout(20_000) }).catch((e) => ({ ok: false, status: 0, text: async () => e.message }));
    if (res.ok) return res.json();
    if (tries >= 5 || (res.status && res.status < 429 && res.status !== 418)) throw new Error(`${sym} 시세 받기 실패: ${res.status} ${(await res.text()).slice(0, 120)}`);
    await sleep(res.status === 429 || res.status === 418 ? 60_000 : 3000); // 한도에 걸리면 1분 쉰다
  }
}

export async function fetchCoin(sym, now = Date.now()) {
  fs.mkdirSync(DIR, { recursive: true });
  const size = fs.existsSync(fileOf(sym)) ? fs.statSync(fileOf(sym)).size : 0;
  let next = 0;
  if (size >= W * 8) {
    const fd = fs.openSync(fileOf(sym), 'r');
    const last = Buffer.alloc(8);
    fs.readSync(fd, last, 0, 8, size - W * 8);
    fs.closeSync(fd);
    next = last.readDoubleLE(0) + STEP;
  }
  let added = 0;
  for (;;) {
    const rows = (await page(sym, `startTime=${next}&limit=${LIMIT}`)).filter((r) => r[0] >= next && r[6] < now); // 끝난 봉만
    if (!rows.length) break;
    const out = new Float64Array(rows.length * W);
    rows.forEach((r, i) => out.set(toRow(r), i * W));
    fs.appendFileSync(fileOf(sym), Buffer.from(out.buffer));
    added += rows.length;
    next = rows.at(-1)[0] + STEP;
    if (rows.length < LIMIT - 1) break;
    await sleep(280); // 분당 한도(가중치 2,400)의 절반쯤만 쓴다
  }
  return added;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const list = process.argv.slice(2).length ? process.argv.slice(2).map((s) => s.toUpperCase()) : SYMBOLS;
  for (const sym of list) {
    const added = await fetchCoin(sym);
    const b = loadCoin(sym);
    console.log(`[coin] ${sym} +${added.toLocaleString()}봉 · 모두 ${b.n.toLocaleString()}봉 · ${new Date(b.t[0]).toISOString().slice(0, 10)} ~ ${new Date(b.t[b.n - 1]).toISOString().slice(0, 16)}`);
  }
}
