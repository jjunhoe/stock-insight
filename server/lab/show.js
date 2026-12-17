// 저장된 시세 상태와 검증 결과를 글로 본다.  실행: npm run lab -- kr
import '../env.js';
import { initDb, pool, q } from '../db.js';
import { results } from './verify.js';

const market = process.argv[2] === 'us' ? 'us' : 'kr';
await initDb();
const { info, items } = await results(market);
console.log(`[${market}] 종목 ${info.symbols} · 일봉 ${info.bars} · ${info.fromD} ~ ${info.toD}`);
const bad = await q('SELECT code, name, error FROM price_symbols WHERE market = ? AND error IS NOT NULL LIMIT 12', [market]);
if (bad.length) console.log('못 받은 종목(최대 12개):', bad.map((b) => `${b.name}(${b.code}) ${b.error}`).join(' / '));
const pct = (v) => (v == null ? '-' : `${(v * 100).toFixed(2)}%`).padStart(8);
const num = (v) => (v == null ? '-' : v.toFixed(1)).padStart(6);
items.sort((a, b) => a.horizon - b.horizon || (b.confirm?.edge ?? -9) - (a.confirm?.edge ?? -9));
console.log('일수 판정   초과~22     t   초과23~     t  맞은비율  평균    신호수  규칙');
for (const x of items) {
  const s = x.select || {};
  const c = x.confirm || {};
  console.log(`${String(x.horizon).padStart(3)} ${x.verdict.padEnd(5)} ${pct(s.edge)} ${num(s.t)} ${pct(c.edge)} ${num(c.t)} ${pct(c.winRate)} ${pct(c.avgNet)} ${String((s.n || 0) + (c.n || 0)).padStart(8)}  ${x.name}(${x.dir})`);
}
await pool.end();
