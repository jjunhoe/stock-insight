// 코인 AI 학습과 과거 검증.  실행: npm run coin:train   (먼저 npm run coin:bars)
//
// 배우는 것: 어떤 15분봉을 보고 다음 봉 시가에 롱(또는 숏)으로 들어가 익절·손절·4시간 만료 중 먼저 오는 데서 나왔을 때의
//          실제 수익(비용 뺀 값). 롱 모델과 숏 모델을 따로 둔다.
// 신호: 예측값이 학습 구간 예측의 상위 2% 선을 넘으면 그 방향. 둘 다 넘으면 더 크게 넘은 쪽. 들고 있는 동안에는 새로 들어가지 않는다.
// 검증: 해마다 그 해 이전 자료로만 배워 그 해를 맞힌다(2021~). 2021~2023 과 2024~ 두 기간 모두 평균이 플러스이고 t ≥ 2,
//       거래 200번 이상이면 통과. t 는 같은 날 거래끼리 묶어서 잰다(코인은 같이 움직여서 따로 세면 부풀려진다).
// 설정은 전부 미리 고정했다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { predict, train } from '../lab/gbdt.js';
import { DIR, STEP, SYMBOLS, loadCoin } from './bars.js';
import { COST, H, NAMES, SL, TP, binOf, btcContext, edgesOf, features, trade, usable } from './features.js';

export const TOP = 0.02; // 예측 상위 몇 %를 신호로 볼지
export const FIRST_YEAR = 2021; // 처음 맞혀 보는 해(그 전 자료는 학습에만)
export const SPLIT = Date.UTC(2024, 0, 1);
export const MODEL_FILE = path.join(DIR, 'model.json');
const SIDES = [['long', 1], ['short', -1]];

const shared = (Type, n) => new Type(new SharedArrayBuffer(n * Type.BYTES_PER_ELEMENT));
const quantile = (arr, q) => {
  const s = Float32Array.from(arr).sort();
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : Infinity;
};

// 일꾼: cut 전에 결과까지 끝난 행으로 배우고, [cut, end) 행의 예측을 pred 에 적는다
function work({ cols, y, time, cut, end, pred, keep }) {
  const N = y.length;
  const rows = [];
  for (let i = 0; i < N; i++) if (time[i] + (H + 1) * STEP <= cut) rows.push(i);
  const model = train(cols, y, Int32Array.from(rows));
  const inside = [];
  for (let k = 0; k < rows.length; k += 5) inside.push(predict(model, cols, rows[k]));
  for (let i = 0; i < N; i++) if (time[i] >= cut && time[i] < end) pred[i] = predict(model, cols, i);
  return { thr: quantile(inside, 1 - TOP), rows: rows.length, model: keep ? model : null };
}
function job(data) {
  return new Promise((resolve, reject) => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: data });
    w.once('message', resolve);
    w.once('error', reject);
    w.once('exit', (c) => c && reject(new Error(`학습 일꾼 종료 ${c}`)));
  });
}
async function pool(tasks, size) {
  const out = new Array(tasks.length);
  let next = 0;
  let done = 0;
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < tasks.length) {
        const k = next++;
        out[k] = await job(tasks[k]);
        console.log(`[coin] 학습 ${++done}/${tasks.length} · ${Math.round((Date.now() - t0) / 1000)}초`);
      }
    }),
  );
  return out;
}

// 거래 목록 → 성적. 같은 날(UTC) 거래를 한 덩어리로 보고 t 를 잰다
export function summarize(trades) {
  const n = trades.length;
  if (!n) return { n: 0, edge: null, t: null, win: null, days: 0, exits: { target: 0, stop: 0, time: 0 }, bars: null };
  let sum = 0;
  let win = 0;
  let bars = 0;
  const exits = { target: 0, stop: 0, time: 0 };
  const byDay = new Map();
  for (const x of trades) {
    sum += x.r;
    if (x.r > 0) win++;
    bars += x.bars;
    exits[x.exit]++;
    const d = Math.floor(x.t / 86_400_000);
    const g = byDay.get(d);
    if (g) g.push(x.r);
    else byDay.set(d, [x.r]);
  }
  // 하루 손익 합으로 t 를 잰다(거래가 몰린 날이 하루로만 세어지도록)
  const daily = [...byDay.values()].map((g) => g.reduce((s, r) => s + r, 0));
  const D = daily.length;
  const m = daily.reduce((s, r) => s + r, 0) / D;
  const sd = Math.sqrt(daily.reduce((s, r) => s + (r - m) ** 2, 0) / Math.max(1, D - 1));
  for (const k of Object.keys(exits)) exits[k] /= n;
  return { n, edge: sum / n, t: D > 1 && sd ? (m / sd) * Math.sqrt(D) : null, win: win / n, days: D, exits, bars: bars / n };
}
export function verdict(sel, con) {
  if (!sel || !con || sel.n < 200 || con.n < 200 || sel.t == null || con.t == null) return 'few';
  if (sel.edge > 0 && con.edge > 0 && sel.t >= 2 && con.t >= 2) return 'pass';
  if (sel.edge < 0 && con.edge < 0 && sel.t <= -2 && con.t <= -2) return 'bad';
  return 'weak';
}

// 한 종목을 시간 순으로 훑으며 신호대로 거래한다. over(i) = { long, short } 예측이 선을 넘은 정도(없으면 null)
export function walk(b, a, list, over) {
  const out = [];
  let busy = -1;
  for (const i of list) {
    if (i < busy) continue;
    const e = over(i);
    if (!e || Math.max(e.long, e.short) < 0) continue;
    const side = e.long >= e.short ? 1 : -1;
    const tr = trade(b, i, a[i], side);
    if (!tr) continue;
    out.push({ t: b.t[i], side, r: tr.r, exit: tr.exit, bars: tr.bars });
    busy = tr.at;
  }
  return out;
}

export async function trainCoin() {
  const t0 = Date.now();
  const all = SYMBOLS.map(loadCoin).filter((b) => b && b.n > 5000);
  const btc = all.find((b) => b.sym === 'BTC');
  if (!btc) throw new Error('비트코인 시세가 없습니다. 먼저 npm run coin:bars');
  const ctx = btcContext(btc);
  // 1) 종목별 입력과 정답
  const parts = all.map((b) => {
    const f = features(b, ctx);
    const list = [];
    for (let i = 0; i < b.n; i++) if (usable(b, i) && f.cols.every((col) => Number.isFinite(col[i]))) list.push(i);
    return { b, ...f, list };
  });
  const N = parts.reduce((s, p) => s + p.list.length, 0);
  const firstCut = Date.UTC(FIRST_YEAR, 0, 1);
  // 2) 칸 경계: 처음 맞혀 보는 해 이전 자료로만 정한다
  const edges = NAMES.map((_, f) => {
    const sample = [];
    for (const p of parts) for (let k = 0; k < p.list.length; k += 7) if (p.b.t[p.list[k]] < firstCut) sample.push(p.cols[f][p.list[k]]);
    return edgesOf(sample);
  });
  const cols = NAMES.map(() => shared(Uint8Array, N));
  const y = { long: shared(Float32Array, N), short: shared(Float32Array, N) };
  const time = shared(Float64Array, N);
  let r = 0;
  for (const p of parts) {
    p.from = r;
    for (const i of p.list) {
      for (let f = 0; f < NAMES.length; f++) cols[f][r] = binOf(edges[f], p.cols[f][i]);
      y.long[r] = trade(p.b, i, p.a[i], 1).r;
      y.short[r] = trade(p.b, i, p.a[i], -1).r;
      time[r++] = p.b.t[i];
    }
    p.cols = null;
  }
  const lastT = Math.max(...parts.map((p) => p.b.t[p.b.n - 1]));
  console.log(`[coin] 종목 ${parts.length}개 · ${N.toLocaleString()}행 · 입력 ${NAMES.length}개 · ~${new Date(lastT).toISOString().slice(0, 10)} · ${Math.round((Date.now() - t0) / 1000)}초`);

  // 3) 해마다 그 전 자료로만 배워 그 해를 맞힌다 + 마지막에 전체로 배운 모델
  const years = [];
  for (let yr = FIRST_YEAR; Date.UTC(yr, 0, 1) <= lastT; yr++) years.push(yr);
  const pred = { long: shared(Float32Array, N).fill(NaN), short: shared(Float32Array, N).fill(NaN) };
  const tasks = [];
  for (const [side] of SIDES) {
    for (const yr of years) tasks.push({ side, yr, cols, y: y[side], time, cut: Date.UTC(yr, 0, 1), end: Date.UTC(yr + 1, 0, 1), pred: pred[side] });
    tasks.push({ side, yr: null, cols, y: y[side], time, cut: Infinity, end: Infinity, pred: pred[side], keep: true });
  }
  const res = await pool(tasks, Math.max(1, Math.min(6, os.cpus().length - 2)));
  const thr = { long: {}, short: {} };
  const final = {};
  tasks.forEach((tk, k) => {
    if (tk.yr == null) final[tk.side] = { thr: res[k].thr, model: res[k].model, rows: res[k].rows };
    else thr[tk.side][tk.yr] = res[k].thr;
  });

  // 4) 신호대로 거래했을 때의 성적
  const trades = [];
  for (const p of parts) {
    const row = new Map(p.list.map((i, k) => [i, p.from + k]));
    const got = walk(p.b, p.a, p.list, (i) => {
      const q = row.get(i);
      if (Number.isNaN(pred.long[q])) return null;
      const yr = new Date(time[q]).getUTCFullYear();
      return { long: pred.long[q] - thr.long[yr], short: pred.short[q] - thr.short[yr] };
    });
    for (const x of got) trades.push({ ...x, sym: p.b.sym });
  }
  const part = (keep) => {
    const mine = trades.filter(keep);
    const select = summarize(mine.filter((x) => x.t < SPLIT));
    const confirm = summarize(mine.filter((x) => x.t >= SPLIT));
    return { select, confirm, verdict: verdict(select, confirm) };
  };
  // 비교 기준: 아무 봉에서나 들어갔을 때의 평균(검증 구간 전체)
  const base = { long: [0, 0, 0, 0], short: [0, 0, 0, 0] };
  for (let i = 0; i < N; i++) {
    if (time[i] < firstCut) continue;
    const k = time[i] < SPLIT ? 0 : 2;
    for (const [side] of SIDES) {
      base[side][k] += y[side][i];
      base[side][k + 1]++;
    }
  }
  const metrics = {
    all: part(() => true),
    long: part((x) => x.side > 0),
    short: part((x) => x.side < 0),
    byYear: years.map((yr) => ({ year: yr, ...summarize(trades.filter((x) => new Date(x.t).getUTCFullYear() === yr)) })),
    base: Object.fromEntries(SIDES.map(([side]) => [side, { select: base[side][0] / (base[side][1] || 1), confirm: base[side][2] / (base[side][3] || 1) }])),
    rows: N,
    symbols: parts.map((p) => p.b.sym),
    from: new Date(Math.min(...parts.map((p) => p.b.t[0]))).toISOString().slice(0, 10),
    to: new Date(lastT).toISOString().slice(0, 16),
    firstYear: FIRST_YEAR,
    split: new Date(SPLIT).toISOString().slice(0, 10),
    rule: { H, TP, SL, COST, TOP },
  };
  fs.writeFileSync(
    MODEL_FILE,
    JSON.stringify({ trainedAt: new Date().toISOString(), names: NAMES, edges: edges.map((e) => Array.from(e)), long: { thr: final.long.thr, model: final.long.model }, short: { thr: final.short.thr, model: final.short.model }, metrics }),
  );
  const pct = (v) => (v == null ? '-' : `${(v * 100).toFixed(3)}%`);
  const line = (name, s) => `   ${name}  평균 ${pct(s.edge)} t ${s.t == null ? '-' : s.t.toFixed(1)} 승률 ${s.win == null ? '-' : (s.win * 100).toFixed(1)}% n ${s.n} · 익절 ${Math.round(s.exits.target * 100)}% 손절 ${Math.round(s.exits.stop * 100)}% 만료 ${Math.round(s.exits.time * 100)}%`;
  for (const [key, name] of [['all', '전체'], ['long', '롱'], ['short', '숏']]) {
    console.log(`[coin] ${name} 신호 → ${metrics[key].verdict}`);
    console.log(line('2021~2023', metrics[key].select));
    console.log(line('2024~    ', metrics[key].confirm));
  }
  console.log(`   아무 때나 들어가면: 롱 ${pct(metrics.base.long.select)} / ${pct(metrics.base.long.confirm)}, 숏 ${pct(metrics.base.short.select)} / ${pct(metrics.base.short.confirm)}`);
  console.log(`   해마다: ${metrics.byYear.map((s) => `${s.year} ${pct(s.edge)}(${s.n})`).join(' · ')}`);
  console.log(`[coin] 끝 · ${Math.round((Date.now() - t0) / 1000)}초`);
  return metrics;
}

if (!isMainThread) parentPort.postMessage(work(workerData));
else if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await trainCoin();
