// 증권 계좌 연결 점검(조회만, 주문 없음).  실행: npm run broker
// 금액·계좌번호·키는 찍지 않고 되는지 여부만 보여 준다.
import * as kis from './kis.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const yes = (v) => (v > 0 ? '있음' : '없음');

for (const env of ['live', 'paper']) {
  const name = env === 'live' ? '실전' : '모의';
  if (!kis.configured(env)) {
    console.log(`[${name}] 키 또는 계좌번호 없음`);
    continue;
  }
  const step = async (label, fn) => {
    try {
      console.log(`[${name}] ${label}: 됨 — ${await fn()}`);
    } catch (e) {
      console.log(`[${name}] ${label}: 실패 — ${e.message}`);
    }
    await sleep(600);
  };
  await step('로그인·국내 시세', async () => `삼성전자 ${(await kis.price(env, '005930')).toLocaleString()}원`);
  await step('국내 잔고 조회', async () => `보유 종목 ${yes((await kis.holdings(env)).length)}`);
  await step('국내 매수 가능 조회', async () => {
    const b = await kis.buyableKr(env, '005930');
    return `주문 가능한 현금 ${yes(b.cash)}, 삼성전자 1주 살 돈 ${yes(b.qty)}`;
  });
  await step('해외 매수 가능 조회', async () => `주문 가능한 외화 ${yes((await kis.buyableUs(env, 'AAPL', 300)).usd)}`);
}
