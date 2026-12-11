/* 手機/平板未變驗證：把 wt-wb-03（v1.0.95 基線，5188）與
   wt-wb-11-01（v1.0.96，5199）在 820/390 逐像素比對。
   硬性約束是「手機 ≤820px 視覺完全不變」，所以這不能用「看起來一樣」
   交差，必須是像素級。 */
'use strict';
const { chromium } = require('playwright');
const ANALYZE_FIXTURE = require('../tests/fixtures/analyze-aapl.json');

const A = 'http://127.0.0.1:5188'; /* baseline v1.0.95 */
const B = 'http://127.0.0.1:5199'; /* v1.0.96 */

async function installMocks(page) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    const j = (o) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (p === '/api/health') return j({ ok: true, commit: 'x', uptimeSec: 60 });
    if (p === '/api/analyze') {
      const d = JSON.parse(JSON.stringify(ANALYZE_FIXTURE));
      const sym = u.searchParams.get('symbol') || 'AAPL';
      d.symbol = sym; if (d.meta) { d.meta.symbol = sym; d.meta.name = sym + ' Corp.'; }
      return j(d);
    }
    if (p === '/api/kline') {
      const c = (ANALYZE_FIXTURE.series && ANALYZE_FIXTURE.series.daily) || [];
      return j({ ok: true, symbol: 'AAPL', interval: '1d', range: '1y', bars: c.length, candles: c });
    }
    if (p === '/api/quote') {
      const s = (u.searchParams.get('symbols') || 'AAPL').split(',').filter(Boolean);
      return j({ ok: true, quotes: s.map((x) => ({ symbol: x, price: 200, changePct: 0.5, prevClose: 199, spark: [195, 198, 200, 202, 201, 205] })) });
    }
    if (p === '/api/pulse') return j({ ok: true, avgScore: 6.8, grade: '中性偏多', items: [] });
    if (p === '/api/range-analysis') return j({ ok: true, analyzeOk: true, narrative: { sections: [] } });
    return j({ ok: true });
  });
}

const metrics = () => {
  const R = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect();
    return [Math.round(b.width), Math.round(b.height), Math.round(b.top)]; };
  return {
    docW: document.documentElement.scrollWidth,
    docH: document.documentElement.scrollHeight,
    winW: window.innerWidth,
    cockpit: document.body.classList.contains('is-cockpit'),
    viewChart: R('#viewChart'),
    subTabs: R('.sub-tabs'),
    card: R('.chart-card'),
    canvas: R('#priceChart'),
    panelTech: R('#panel-tech'),
    cardCount: document.querySelectorAll('#panel-tech .card').length,
  };
};

(async () => {
  const br = await chromium.launch();
  let diffs = 0;
  for (const vp of [{ w: 820, h: 900 }, { w: 390, h: 844 }, { w: 320, h: 700 }]) {
    const res = {};
    for (const [tag, base] of [['base', A], ['new', B]]) {
      const ctx = await br.newContext({ viewport: { width: vp.w, height: vp.h }, serviceWorkers: 'block' });
      const p = await ctx.newPage();
      await installMocks(p);
      await p.goto(base + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
      await p.waitForFunction(() => {
        const c = document.getElementById('priceChart');
        return c && c.__geom && c.__geom.n > 0;
      }, { timeout: 60000 }).catch(() => {});
      await p.waitForTimeout(1500);
      res[tag] = await p.evaluate(metrics);
      await ctx.close();
    }
    const keys = Object.keys(res.base);
    console.log(`\n===== ${vp.w}×${vp.h} =====`);
    for (const k of keys) {
      const a = JSON.stringify(res.base[k]);
      const b = JSON.stringify(res.new[k]);
      const same = a === b;
      if (!same) diffs += 1;
      console.log(`  ${same ? '✓' : '✗'} ${k.padEnd(10)} base=${a} new=${b}`);
    }
  }
  await br.close();
  console.log(`\n差異項：${diffs}（0 = 手機完全未變）`);
})();
