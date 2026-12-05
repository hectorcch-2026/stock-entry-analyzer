#!/usr/bin/env node
'use strict';

/**
 * G9 視覺 Design QA — 雙視口巡檢
 * =================================
 * 執行：node tests/g9-visual-qa.cjs
 *
 * 產出：tests/out-g9/<寬>x<高>-<路由>.png ＋ summary.json
 *
 * ── 為什麼不是「起一個 server 再開瀏覽器」────────────────────
 *
 * 不是因為連不上（我先前的判斷錯了，見下），而是為了**不依賴**任何
 * 常駐服務：這支要能在 CI 或任何一台機器上跑，不必先記得「先開 5199」。
 *
 * ⚠ 更正一則誤判：本輪一度記錄「此環境的 Chromium 連不到 loopback」，
 *   依據是 curl 同埠可通、Chromium 卻 ERR_CONNECTION_REFUSED。
 *   事後實測：只要伺服器**真的還在跑**，Chromium 打 127.0.0.1:5301
 *   是 200。當時那個 server 是我用 `&` 啟的，已被回收，curl 命中的
 *   是殘留的舊連線／時序錯覺。結論收回：e2e-home／e2e-news-ai 長期
 *   紅燈的真因仍是「該埠上沒有伺服器」，與瀏覽器無關。
 *
 * 解法：route 攔截假來源 http://se.local/，直接把 public/、lib/ 的
 * 檔案從磁碟餵給瀏覽器；/api/* 一律回空（/api/pulse 另有 fixture）。
 * 好處是版面／CSS／DOM 全部照真實載入路徑走，且零外部依賴。
 *
 * ── 能證明什麼、不能證明什麼（誠實揭露）──────────────────
 * 能證明：主導航高度、右欄是否收合、中欄寬度、底部安全邊距、
 *         是否水平溢出、有無 JS 錯誤。
 * 不能證明：K 線標籤有沒有被切、熱力圖文字顏色 —— 那些需要真實行情，
 *         本機沒有上游（upstream connect failed），畫布會是空的。
 *         這部分以單元測試（treemap-contrast-unit、home-conf-score-unit）
 *         ＋上線後線上補拍補齊。
 */

const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out-g9');
const ORIGIN = 'http://se.local';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

const VIEWPORTS = [
  { w: 1440, h: 900 },
  { w: 390, h: 844 },
];

const ROUTES = [
  { name: 'home', hash: '#/home' },
  { name: 'predict', hash: '#/predict' },
  { name: 'macro', hash: '#/macro' },
  { name: 'rrg', hash: '#/rrg' },
  { name: 'detail', hash: '#/stock/AAPL' },
];

(async () => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (e) {
    console.error('缺少 playwright，請先 npm i -D playwright');
    process.exit(2);
  }

  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  const report = [];

  for (const vp of VIEWPORTS) {
    for (const r of ROUTES) {
      const page = await browser.newPage({ viewport: { width: vp.w, height: vp.h } });
      const errors = [];

      await page.route('**/*', async (route) => {
        const u = new URL(route.request().url());
        let p = decodeURIComponent(u.pathname);
        if (p === '/' || p === '') p = '/index.html';
        /* API 一律回空：本機沒有上游行情。
           唯一例外是 /api/pulse —— 右欄要不要出現完全取決於它，
           不給資料就無法驗證「右欄收合」這個裁決。 */
        if (p === '/api/pulse') {
          return route.fulfill({
            status: 200,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify({
              ok: true,
              avgScore: 6.8,
              grade: '中性偏多',
              items: [
                { ok: true, key: 'SPX', label: 'S&P 500', price: 5210.4, changePct: 0.52, score: 7 },
                { ok: true, key: 'NDX', label: 'Nasdaq 100', price: 18320.1, changePct: 0.81, score: 8 },
                { ok: true, key: 'DJI', label: 'Dow', price: 39120.6, changePct: -0.21, score: 6 },
                { ok: true, key: 'HSI', label: '恒生', price: 17420.3, changePct: -0.64, score: 5 },
                { ok: true, key: 'VIX', label: 'VIX', price: 14.2, changePct: -3.1, score: 8 },
              ],
            }),
          });
        }
        if (p.indexOf('/api/') === 0) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json; charset=utf-8',
            body: JSON.stringify({ ok: false, error: 'g9-fixture-offline' }),
          });
        }
        /* 靜態檔對應：站台根就是 public/，另有 /lib/* 由伺服器直出
           （見 server.js 的 LIB_STATIC_ALLOW 白名單）。 */
        const rel = p.replace(/^\//, '');
        const candidates = [path.join(ROOT, 'public', rel), path.join(ROOT, rel)];
        const file = candidates.find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
        if (!file || !file.startsWith(ROOT)) {
          return route.fulfill({ status: 404, body: 'not found' });
        }
        return route.fulfill({
          status: 200,
          contentType: MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
          body: fs.readFileSync(file),
        });
      });

      page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 120)));

      await page.goto(ORIGIN + '/' + r.hash, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1800);

      const m = await page.evaluate(() => {
        const nav = document.querySelector('.main-nav');
        const right = document.getElementById('railRight');
        const center = document.querySelector('.rail-center');
        const wb = document.getElementById('workbench');
        const cs = (el) => (el ? getComputedStyle(el) : null);
        const rect = (el) => {
          if (!el) return null;
          const b = el.getBoundingClientRect();
          return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
        };
        const navR = rect(nav);
        const items = Array.prototype.slice.call(document.querySelectorAll('.main-nav .nav-item'))
          .filter((a) => a.offsetParent !== null);
        /* 導覽實際佔幾行：用不重複的 top 值計數 */
        const tops = {};
        items.forEach((a) => { tops[Math.round(a.getBoundingClientRect().top)] = 1; });
        return {
          route: wb ? wb.getAttribute('data-route') : null,
          navH: navR ? navR.h : 0,
          navRows: Object.keys(tops).length,
          navItemsVisible: items.length,
          railRightDisplay: right ? cs(right).display : 'absent',
          railRightHidden: right ? !!right.hidden : null,
          railOn: wb ? wb.classList.contains('is-rail-right-on') : null,
          gridCols: wb ? cs(wb).gridTemplateColumns : null,
          railRightW: right ? Math.round(right.getBoundingClientRect().width) : 0,
          centerW: center ? Math.round(center.getBoundingClientRect().width) : 0,
          centerPadBottom: center ? cs(center).paddingBottom : null,
          overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
          bgApplied: cs(document.body).backgroundColor,
        };
      });

      const file = path.join(OUT, `${vp.w}x${vp.h}-${r.name}.png`);
      /* fullPage：手機版要看到「底部安全邊距」是否生效，只看首屏不夠 */
      await page.screenshot({ path: file, fullPage: vp.w < 500 });
      report.push(Object.assign({ viewport: `${vp.w}x${vp.h}`, name: r.name, file: path.basename(file), errors: errors.slice(0, 2) }, m));
      await page.close();
    }
  }

  await browser.close();

  console.log('\n=== G9 量測摘要 ===');
  console.log(['viewport', 'route', 'dataRoute', 'navH', 'navRows', 'items', 'railDisp', 'railW', 'railOn', 'centerW', 'padB', 'ovX', 'err'].join('\t'));
  report.forEach((x) => {
    console.log([x.viewport, x.name, x.route, x.navH, x.navRows, x.navItemsVisible,
      x.railRightDisplay, x.railRightW, x.railOn, x.centerW, x.centerPadBottom, x.overflowX, x.errors.length].join('\t'));
  });
  console.log('\n截圖目錄：' + OUT);
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(report, null, 2));
})();
