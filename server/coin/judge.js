// 코인 AI에게 지금 차트를 보여 주고 롱·숏·쉬기를 묻는다(화면용).
// 학습해 둔 모델(data/coin/model.json)을 읽고, 바이낸스 선물에서 방금까지의 15분봉을 받아 같은 방식으로 입력을 만든다.
import fs from 'node:fs';
import { contributions, predict } from '../lab/gbdt.js';
import { STEP, SYMBOLS, page, toCols, toRow } from './bars.js';
import { H, WARM, binOf, btcContext, features, levels } from './features.js';
import { MODEL_FILE } from './learn.js';

let model = null;
let modelAt = 0;
function loadModel() {
  if (!fs.existsSync(MODEL_FILE)) return null;
  const at = fs.statSync(MODEL_FILE).mtimeMs;
  if (!model || at !== modelAt) {
    model = JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8'));
    modelAt = at;
  }
  return model;
}

const cache = new Map();
const KEEP = 20_000;
async function recent(sym, now) {
  const hit = cache.get(sym);
  if (hit && now - hit.at < KEEP) return hit.bars;
  const rows = (await page(sym, 'limit=1000')).filter((r) => r[6] < now); // 끝난 봉만
  const bars = toCols(sym, Float64Array.from(rows.flatMap(toRow)));
  cache.set(sym, { at: now, bars });
  return bars;
}

// 모델과 봉이 주어졌을 때의 판단(시험하기 쉽게 따로 뺐다)
export function decide(m, b, btc) {
  const { cols, a } = features(b, btcContext(btc));
  const i = b.n - 1;
  if (i < WARM || b.t[i] - b.t[i - WARM] !== WARM * STEP || !cols.every((c) => Number.isFinite(c[i]))) return null;
  const row = cols.map((c, f) => Uint8Array.of(binOf(m.edges[f], c[i])));
  const side = (key) => {
    const pred = predict(m[key].model, row, 0);
    return { pred, thr: m[key].thr, over: pred - m[key].thr };
  };
  const long = side('long');
  const short = side('short');
  const pick = Math.max(long.over, short.over) < 0 ? null : long.over >= short.over ? 'long' : 'short';
  const lean = long.over >= short.over ? 'long' : 'short'; // 신호가 없어도 어느 쪽에 더 가까운지
  const contrib = contributions(m[lean].model, row, 0);
  const why = Array.from(contrib, (w, f) => ({ w, f }))
    .sort((x, y) => Math.abs(y.w) - Math.abs(x.w))
    .slice(0, 5)
    .filter((x) => x.w)
    .map(({ w, f }) => ({ name: m.names[f], up: w > 0, rank: Math.round((row[f][0] / 63) * 100) }));
  const close = b.c[i];
  const lv = (s) => levels(close, a[i], s);
  return {
    t: b.t[i] + STEP, // 이 봉이 끝난 시각
    close,
    swing: a[i],
    side: pick,
    lean,
    long: { ...long, ...lv(1) },
    short: { ...short, ...lv(-1) },
    until: b.t[i] + STEP + H * STEP,
    why,
  };
}

export async function judgeCoin(sym, now = Date.now()) {
  const m = loadModel();
  const info = m && { trainedAt: m.trainedAt, metrics: m.metrics };
  if (!m) return { model: null, item: null };
  if (!SYMBOLS.includes(sym)) return { model: info, item: null, symbols: SYMBOLS };
  const [b, btc] = await Promise.all([recent(sym, now), recent('BTC', now)]);
  return { model: info, item: decide(m, b, btc), symbols: SYMBOLS };
}
