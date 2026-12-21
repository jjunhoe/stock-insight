// 시험용 가짜 증권사. 실제 키·계좌·돈과 무관하다. KIS_MOCK_PORT 로만 연결된다.
import http from 'node:http';

export function startMock(port = 0) {
  const s = { price: 1000, cash: 50_000, holdings: [], orders: [], sent: [], mode: 'ok' };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const p = new URL(req.url, 'http://x').pathname;
      const send = (o) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(o));
      const ok = (o) => send({ rt_cd: '0', ...o });
      if (p.endsWith('/tokenP')) return send({ access_token: 'mock', expires_in: 86400 });
      if (p.endsWith('/inquire-price')) return ok({ output: { stck_prpr: String(s.price) } });
      if (p.endsWith('/inquire-psbl-order')) return ok({ output: { nrcvb_buy_amt: String(s.cash), nrcvb_buy_qty: String(Math.floor(s.cash / s.price)) } });
      if (p.endsWith('/inquire-balance')) return s.mode === 'down' ? send({ rt_cd: '1', msg_cd: 'X', msg1: '장애' }) : ok({ output1: s.holdings });
      if (p.endsWith('/inquire-daily-ccld')) return ok({ output1: s.orders });
      const body = JSON.parse(raw || '{}');
      if (p.endsWith('/order-cash')) {
        s.sent.push({ tr: req.headers.tr_id, ...body });
        if (s.mode === 'drop') return req.socket.destroy();
        if (s.mode === 'reject') return send({ rt_cd: '7', msg_cd: 'APBK0919', msg1: '장운영일자가 주문일과 상이합니다' });
        const no = String(s.sent.length).padStart(10, '0');
        s.orders.unshift({ odno: no, ord_gno_brno: '00950', sll_buy_dvsn_cd: req.headers.tr_id.endsWith('TTC0012U') ? '02' : '01', pdno: body.PDNO, prdt_name: '시험종목', ord_qty: body.ORD_QTY, ord_unpr: body.ORD_UNPR, tot_ccld_qty: '0', avg_prvs: '0', rmn_qty: body.ORD_QTY, rjct_qty: '0', cncl_yn: 'N', cnc_cfrm_qty: '0', ord_tmd: '100000' });
        return ok({ output: { ODNO: no, KRX_FWDG_ORD_ORGNO: '00950' } });
      }
      if (p.endsWith('/order-rvsecncl')) {
        const o = s.orders.find((x) => x.odno === body.ORGN_ODNO);
        if (o) Object.assign(o, { cncl_yn: 'Y', rmn_qty: '0', cnc_cfrm_qty: o.ord_qty });
        return ok({ output: {} });
      }
      res.writeHead(404).end('{}');
    });
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r({ state: s, port: server.address().port, close: () => server.close() })));
}
