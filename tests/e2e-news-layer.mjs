/**
 * 回饋 #21 驗證：消息層。
 *
 * 要證明四件事，缺一件這個功能就是假的：
 *   1. 按鈕在、預設關閉、且關閉時**不發** /api/stock-news-ai
 *   2. 開啟後真的發出請求，且帶了 bodies=0&mode=rule（不是照抄預設值）
 *   3. 開啟後畫布上真的多了像素，且增加的位置在 K 線上方（不是別處）
 *   4. 圖例出現「重要消息／一般消息」，計數 +1
 *
 * 第 3 點是關鍵。只斷言「按鈕 active」等於什麼都沒驗 —— 這個圖層
 * 完全可能因為 state 沒接好而一顆點都畫不出來，而按鈕照樣是亮的。
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5600';

const results = [];
function ok(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1528, height: 980 } });

const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e.message)));

const newsReqs = [];
page.on('request', (r) => {
  if (r.url().includes('/api/stock-news-ai')) newsReqs.push(r.url());
});

await page.goto(`${BASE}/#/detail/AAPL`, { waitUntil: 'domcontentloaded' });

// 等主圖真的畫出來
await page.waitForFunction(() => {
  const c = document.getElementById('priceChart');
  if (!c || !c.width) return false;
  const g = window.SA && window.SA.state && window.SA.state.chartGeom;
  return !!g;
}, { timeout: 45000 }).catch(() => {});

await page.waitForTimeout(2500);

// ---- 1. 按鈕存在、預設關閉、關閉時不發請求 ----
/* 圖層鈕收在 <details id="chartLayers"> 裡，預設收起（display:none）。
   這是使用者的必經操作，不是測試技巧 —— 見 index.html 該區塊的註解。 */
await page.evaluate(() => {
  const d = document.getElementById('chartLayers');
  if (d && !d.open) d.open = true;
});
await page.waitForTimeout(300);

const btnState = await page.evaluate(() => {
  const b = document.querySelector('.tab[data-overlay="news"]');
  if (!b) return { found: false };
  return {
    found: true,
    active: b.classList.contains('active'),
    text: (b.textContent || '').trim(),
    title: b.getAttribute('title') || '',
  };
});
ok('消息圖層按鈕存在', btnState.found, btnState.text);
ok('預設關閉（未高亮）', btnState.found && btnState.active === false);
ok('關閉時未發出新聞請求', newsReqs.length === 0, `requests=${newsReqs.length}`);

const countBefore = await page.evaluate(() => {
  const el = document.getElementById('chartLayersCount');
  return el ? el.textContent.trim() : '';
});

// 量「K 線上方」區域的像素，作為基準
async function inkAboveBars() {
  return page.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = window.SA.state.chartGeom;
    const dpr = window.devicePixelRatio || 1;
    const ctx = cv.getContext('2d');
    // 取畫布上半部（價格區前 45%），消息點都畫在這裡
    const w = Math.floor(g.plotW - 10);
    const h = Math.floor(g.plotH * 0.45);
    const x0 = Math.floor(g.padL + 5);
    const y0 = Math.floor(g.padT);
    const img = ctx.getImageData(x0 * dpr, y0 * dpr, w * dpr, h * dpr).data;
    let n = 0;
    for (let i = 0; i < img.length; i += 4) {
      if (img[i + 3] > 40) n += 1;
    }
    return n;
  });
}

const inkBefore = await inkAboveBars();

// ---- 2. 開啟圖層 ----
await page.click('.tab[data-overlay="news"]');
await page.waitForTimeout(4000);

const newsReqs2 = newsReqs.filter((u) => u.includes('stock-news-ai'));
ok('開啟後發出新聞請求', newsReqs2.length >= 1, `requests=${newsReqs2.length}`);
ok('請求帶 bodies=0（不抓正文）', newsReqs2.some((u) => /bodies=0/.test(u)));
ok('請求帶 mode=rule（不叫 LLM）', newsReqs2.some((u) => /mode=rule/.test(u)));
ok('請求帶 days=30（圖層要更長的時間窗）', newsReqs2.some((u) => /days=30/.test(u)));

const evState = await page.evaluate(() => ({
  events: Array.isArray(window.SA.state.newsEvents) ? window.SA.state.newsEvents.length : -1,
  sym: window.SA.state.newsEventsSym,
  on: !!window.SA.state.overlays.news,
}));
ok('state.overlays.news 已開啟', evState.on);
ok('newsEvents 有資料', evState.events > 0, `events=${evState.events} sym=${evState.sym}`);
ok('newsEventsSym 對應目前標的', evState.sym === 'AAPL', evState.sym);

const inkAfter = await inkAboveBars();
ok('畫布上方真的多了墨跡（有畫出點）', inkAfter > inkBefore,
  `${inkBefore} → ${inkAfter} (+${inkAfter - inkBefore})`);

const countAfter = await page.evaluate(() => {
  const el = document.getElementById('chartLayersCount');
  return el ? el.textContent.trim() : '';
});
ok('圖層計數增加', countBefore !== countAfter, `${countBefore} → ${countAfter}`);

const legend = await page.evaluate(() => {
  const el = document.getElementById('chartLegend');
  return el ? el.textContent : '';
});
ok('圖例出現「重要消息」', /重要消息/.test(legend));
ok('圖例出現「一般消息」', /一般消息/.test(legend));

// ---- 3. 換標的後不得沿用上一檔的新聞 ----
await page.evaluate(() => {
  const inp = document.getElementById('symbolInput');
  inp.value = 'MSFT';
  document.getElementById('searchForm').dispatchEvent(
    new Event('submit', { bubbles: true, cancelable: true }));
});
await page.waitForTimeout(6000);
const evAfterSwitch = await page.evaluate(() => ({
  events: Array.isArray(window.SA.state.newsEvents) ? window.SA.state.newsEvents.length : -1,
  sym: window.SA.state.newsEventsSym,
  symbol: window.SA.state.data && window.SA.state.data.meta && window.SA.state.data.meta.symbol,
}));
ok('換標的後 newsEventsSym 跟著換', evAfterSwitch.sym === 'MSFT',
  `sym=${evAfterSwitch.sym} data=${evAfterSwitch.symbol}`);

// ---- 4. 關閉後不再畫點 ----
/* 這裡必須在**同一檔**上做前後比較。
   原本的寫法沿用上面換到 MSFT 之後的畫布，再去比對 AAPL 的基準值 ——
   兩張圖的價格區間不同、墨跡總量本來就不一樣，那個斷言會因為
   「MSFT 的圖剛好比較空」而通過，跟消息層有沒有關掉毫無關係。
   一個會因為錯誤理由而通過的斷言，比沒有斷言更糟。 */
const inkMsftOn = await inkAboveBars();
await page.click('.tab[data-overlay="news"]');
await page.waitForTimeout(900);
const inkMsftOff = await inkAboveBars();
ok('同一檔上關閉消息層後墨跡減少', inkMsftOff < inkMsftOn,
  `開 ${inkMsftOn} → 關 ${inkMsftOff}`);

const legendOff = await page.evaluate(() => {
  const el = document.getElementById('chartLegend');
  return el ? el.textContent : '';
});
ok('關閉後圖例不再列出消息', !/重要消息/.test(legendOff), legendOff.slice(-40));

ok('無 console 錯誤', pageErrors.length === 0, pageErrors.slice(0, 2).join(' | '));

await browser.close();

const passed = results.filter((r) => r.pass).length;
console.log(`\n結果：${passed} passed / ${results.length - passed} failed（共 ${results.length}）`);
process.exit(passed === results.length ? 0 : 1);
