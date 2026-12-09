/** Demo 自檢 v2：修正選擇器（#priceChart 本身就是 canvas；新聞卡是 #newsAiCard），
 *  並把新聞懶載入的「請求時機 + 回應狀態 + 最終渲染」三段都量出來。 */
import { chromium } from 'playwright';
const BASE = process.env.BASE || 'http://127.0.0.1:5600';
const OUT = 'C:/Users/user/WorkBuddy/_bridge/DEMO-v1.0.80';

const browser = await chromium.launch();
const errs = [];

// ================= 1440 工作台 =================
const c1 = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const p1 = await c1.newPage();
p1.on('pageerror', (e) => errs.push('1440 pageerror: ' + e.message.slice(0, 140)));
p1.on('console', (m) => {
  if (m.type() === 'error' && !/Failed to load resource|favicon|manifest/i.test(m.text())) {
    errs.push('1440 console: ' + m.text().slice(0, 140));
  }
});

// 新聞請求計數（必須在 goto 之前掛，才抓得到預設分頁的請求）
let newsReqs = [];
p1.on('request', (r) => { if (/\/api\/stock-news-ai/.test(r.url())) newsReqs.push(r.url()); });
p1.on('response', (r) => { if (/\/api\/stock-news-ai/.test(r.url())) console.log('  [resp] news-ai', r.status()); });

await p1.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
await p1.waitForTimeout(9000);

const reqsBeforeNewsTab = newsReqs.length;

const g = await p1.evaluate(() => {
  const cv = document.getElementById('priceChart');           // 這本身就是 <canvas>
  const cb = cv ? cv.getBoundingClientRect() : null;
  const rail = document.getElementById('railRight');
  const rb = rail ? rail.getBoundingClientRect() : null;
  const newsPanel = document.getElementById('panel-news');
  return {
    cockpit: document.body.classList.contains('is-cockpit'),
    hasTools: !!document.getElementById('cockpitTools'),
    chartCard: !!document.querySelector('#cockpitChart .chart-card'),
    chartIsCanvas: cv ? cv.tagName : null,
    chartSize: cb ? { w: Math.round(cb.width), h: Math.round(cb.height) } : null,
    chartHasPixels: (() => {
      if (!cv) return null;
      try {
        const ctx = cv.getContext('2d');
        const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
        let nonEmpty = 0;
        for (let i = 3; i < d.length; i += 4000) { if (d[i] !== 0) nonEmpty += 1; }
        return { sampled: true, nonEmpty, total: Math.floor(d.length / 4000) };
      } catch (e) { return { error: String(e).slice(0, 60) }; }
    })(),
    dock: !!document.getElementById('cockpitDock'),
    railRight: rb ? { w: Math.round(rb.width), h: Math.round(rb.height), hidden: !!rail.hidden } : null,
    newsPanelHidden: newsPanel ? newsPanel.hidden : null,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
console.log('[1440 cockpit]', JSON.stringify(g));
console.log('[1440] 新聞請求數（預設分頁，應為 0） =', reqsBeforeNewsTab);
await p1.screenshot({ path: OUT + '-1440-cockpit.png' });

// ---- 切到新聞分頁 ----
await p1.click('#tab-news');
await p1.waitForTimeout(1500);
const midReqs = newsReqs.length;
await p1.waitForTimeout(9000);   // 給後端抓新聞 + AI 摘要的時間

const n = await p1.evaluate(() => {
  const card = document.getElementById('newsAiCard');
  const body = document.getElementById('newsAiBody');
  const loading = document.getElementById('newsAiLoading');
  const empty = document.getElementById('newsAiEmpty');
  const cb = card ? card.getBoundingClientRect() : null;
  const emptyMsg = document.getElementById('newsAiEmptyMsg');
  const badge = document.getElementById('newsAiBadge');
  const focus = document.getElementById('newsAiFocus');
  return {
    panelHidden: document.getElementById('panel-news').hidden,
    cardH: cb ? Math.round(cb.height) : null,
    bodyVisible: !!(body && !body.hidden),
    loadingVisible: !!(loading && !loading.hidden),
    emptyVisible: !!(empty && !empty.hidden),
    emptyMsg: emptyMsg ? emptyMsg.innerText.slice(0, 150) : null,
    badge: badge ? badge.innerText.slice(0, 40) : null,
    focus: focus ? focus.innerText.slice(0, 140) : null,
    cardTextLen: card ? card.innerText.length : 0,
  };
});
console.log('[news tab] 切換後請求數 =', midReqs, '→ 最終 =', newsReqs.length);
console.log('[news tab]', JSON.stringify(n, null, 0));
await p1.screenshot({ path: OUT + '-1440-news.png', fullPage: false });
await c1.close();

// ================= 390 手機（必須維持原樣） =================
const c2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
const p2 = await c2.newPage();
p2.on('pageerror', (e) => errs.push('390 pageerror: ' + e.message.slice(0, 140)));
await p2.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
await p2.waitForTimeout(8000);
const m = await p2.evaluate(() => {
  const cv = document.getElementById('priceChart');
  const cb = cv ? cv.getBoundingClientRect() : null;
  return {
    cockpit: document.body.classList.contains('is-cockpit'),
    hasTools: !!document.getElementById('cockpitTools'),
    chartSize: cb ? { w: Math.round(cb.width), h: Math.round(cb.height) } : null,
    contentH: document.body.scrollHeight,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
console.log('[390]', JSON.stringify(m));
await p2.screenshot({ path: OUT + '-390.png' });
await c2.close();

console.log('=== console/page errors ===', errs.length);
errs.slice(0, 8).forEach((e) => console.log('  ', e));
await browser.close();
