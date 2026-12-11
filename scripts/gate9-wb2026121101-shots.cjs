/* Gate 9 v1.0.96（WB-20261211-01）：上下兩區獨立的視覺＋數據證據。
   四個視口各拍一張全頁，並印出可以貼進報告的實測數據。
   ⚠ 取證工具，不進 SHELL_ASSETS。輸出可用 OUT_DIR 指到 repo 外。 */
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const ANALYZE_FIXTURE = require('../tests/fixtures/analyze-aapl.json');

const BASE = process.env.BASE || 'http://127.0.0.1:5199';
const OUT = process.env.OUT_DIR
  ? path.resolve(process.env.OUT_DIR)
  : path.join(process.cwd(), '_bridge', 'gate9');

const VIEWS = [
  { w: 1440, h: 900, name: '1440x900' },
  { w: 1180, h: 800, name: '1180x800' },
  { w: 820, h: 900, name: '820x900' },
  { w: 390, h: 844, name: '390x844' },
];

async function installMocks(page) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    const j = (o) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (p === '/api/health') return j({ ok: true, commit: 'v1.0.96-dev', uptimeSec: 60 });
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

const probe = () => {
  const R = (s) => { const e = document.querySelector(s); if (!e) return 0; return Math.round(e.getBoundingClientRect().height); };
  const dock = document.getElementById('cockpitDock');
  const zone = document.getElementById('cockpitChart');
  const sub = document.querySelector('.sub-tabs');
  const cv = document.getElementById('priceChart');
  const active = document.querySelector('.sub-tab.is-active');
  const panel = active ? document.getElementById('panel-' + active.getAttribute('data-tab')) : null;
  const panelH = panel ? Math.round(panel.getBoundingClientRect().height) : 0;
  const dockCh = dock ? dock.clientHeight : 0;
  return {
    cockpit: document.body.classList.contains('is-cockpit'),
    zone: R('#cockpitChart'), dock: R('#cockpitDock'),
    canvas: R('#priceChart'), geom: cv && cv.__geom ? cv.__geom.n : 0,
    subH: R('.sub-tabs'), tabCount: document.querySelectorAll('.sub-tab').length,
    active: active ? active.getAttribute('data-tab') : null,
    panelH, dockCh,
    /* 可視率：當前分頁內容有多少落在下艙可視範圍內 */
    visRate: panelH > 0 && dockCh > 0 ? Math.round(Math.min(panelH, dockCh) / panelH * 100) : null,
    docOvfX: document.documentElement.scrollWidth > window.innerWidth + 1,
    pageScrollable: document.documentElement.scrollHeight > window.innerHeight + 1,
  };
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const br = await chromium.launch();
  const rows = [];

  for (const v of VIEWS) {
    const ctx = await br.newContext({ viewport: { width: v.w, height: v.h }, serviceWorkers: 'block' });
    const p = await ctx.newPage();
    const errs = [];
    p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/i.test(m.text())) errs.push(m.text()); });
    p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
    await installMocks(p);
    await p.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      return c && c.__geom && c.__geom.n > 0;
    }, { timeout: 60000 }).catch(() => {});
    await p.waitForTimeout(1400);

    const m = await p.evaluate(probe);
    rows.push({ view: v.name, ...m, errs });

    await p.screenshot({ path: path.join(OUT, `v1096-${v.name}.png`), fullPage: false });
    /* 桌機再看一次「技術」分頁（內容最長、最能看出不擠壓） */
    if (m.cockpit) {
      await p.click('#tab-tech');
      await p.waitForTimeout(900);
      const mt = await p.evaluate(probe);
      rows.push({ view: v.name + ' (技術)', ...mt, errs });
      await p.screenshot({ path: path.join(OUT, `v1096-${v.name}-tech.png`), fullPage: false });
    }
    await ctx.close();
  }
  await br.close();

  console.log('\n視口'.padEnd(18) + ' | cockpit | 上區 | 下艙 | 畫布 | 分頁 | 內容 | 可視率 | 溢位X | 整頁捲');
  console.log('-'.repeat(96));
  for (const r of rows) {
    console.log(
      String(r.view).padEnd(18) + ' | ' +
      String(r.cockpit).padEnd(7) + ' | ' +
      String(r.zone).padStart(4) + ' | ' +
      String(r.dock).padStart(4) + ' | ' +
      String(r.canvas).padStart(4) + ' | ' +
      String(r.subH).padStart(4) + ' | ' +
      String(r.panelH).padStart(5) + ' | ' +
      String(r.visRate === null ? '-' : r.visRate + '%').padStart(6) + ' | ' +
      String(r.docOvfX).padEnd(5) + ' | ' +
      String(r.pageScrollable)
    );
  }
  const allErrs = rows.flatMap((r) => r.errs || []);
  console.log('\n截圖：' + OUT + '（' + rows.length + ' 張情境）');
  console.log('Console/Page 錯誤：' + (allErrs.length ? allErrs.slice(0, 5).join(' | ') : '0（clean）'));
})();
