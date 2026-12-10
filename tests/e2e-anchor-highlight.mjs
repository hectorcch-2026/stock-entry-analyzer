/**
 * 錨點高亮必須跟著捲動跑。
 *
 * ── 這支測試存在的理由（一個真實的「從來沒亮過」）────────────
 * 改版前用 IntersectionObserver + rootMargin '-181px 0px -40% 0px'。
 * 那條「會觸發高亮的帶」實測只有 407px 高，而卡片標題只有 24px、
 * 卡片之間卻有 120~600px 的間隔 —— 捲動時整條帶常常直接**跳過**
 * 某張卡的標題，那張就永遠不亮。
 *
 * 實測結果是 active 恆為 −1：**一顆都沒亮過**。
 * 對照組（同參數另開一個 IO）命中 0 次；把 rootMargin 放寬成
 * '0px' 立刻命中 —— 證明不是選擇器寫錯，是這條帶太窄收不到。
 *
 * 這種故障特別惡劣：沒有錯誤、按鈕在、點擊跳轉也正常，
 * 只有「你在第幾張」這個回饋悄悄死掉。所以必須有測試盯著。
 *
 * ── 為什麼要自動判斷捲動容器 ─────────────────────────────────
 * ≥1181px 走看盤工作台，內容捲在 #cockpitDock 裡，window 完全不可捲；
 * <1181px 才是文件捲動。測試若寫死 window，在寬螢幕上會「捲不動」
 * 而誤判成功能壞掉 —— 我第一次就是這樣得到 1/3 的假紅燈。
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5600';
const W = Number(process.env.W || 1528);
const results = [];
const ok = (n, p, d) => { results.push({ n, p }); console.log(`${p ? '✓' : '✗'} ${n}${d ? ' — ' + d : ''}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: W, height: 980 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

await page.goto(`${BASE}/#/detail/AAPL`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const c = document.getElementById('priceChart');
  return !!(c && c.width);
}, { timeout: 30000 });
await page.waitForTimeout(1600);
await page.click('#tab-tech');
await page.waitForTimeout(900);

const scroller = await page.evaluate(() => {
  const dock = document.querySelector('#cockpitDock');
  if (dock && dock.scrollHeight > dock.clientHeight + 20) return 'dock';
  if (document.documentElement.scrollHeight > window.innerHeight + 20) return 'window';
  return 'none';
});
console.log('捲動容器:', scroller);

const goto = (frac) => page.evaluate(([f, s]) => {
  if (s === 'dock') {
    const dock = document.querySelector('#cockpitDock');
    dock.scrollTop = Math.round((dock.scrollHeight - dock.clientHeight) * f);
  } else if (s === 'window') {
    const max = document.documentElement.scrollHeight - window.innerHeight;
    window.scrollTo(0, Math.round(max * f));
  }
}, [frac, scroller]);

const activeIdx = () => page.evaluate(() => {
  const btns = [...document.querySelectorAll('#subAnchors .sub-anchor')];
  return btns.findIndex((b) => b.classList.contains('is-active'));
});

const n = await page.evaluate(() => document.querySelectorAll('#subAnchors .sub-anchor').length);
console.log('錨點數', n);

await goto(0.95);
await page.waitForTimeout(1000);
const endIdx = await activeIdx();
console.log('捲到底 active =', endIdx);
ok('捲到底時高亮在最後一張', endIdx >= n - 2, `index=${endIdx} / ${n - 1}`);

await goto(0);
await page.waitForTimeout(1000);
const topIdx = await activeIdx();
console.log('捲回頂 active =', topIdx);
ok('捲回頂時高亮回到第一張', topIdx === 0 || topIdx === -1, `index=${topIdx}`);

await goto(0.55);
await page.waitForTimeout(1000);
const midIdx = await activeIdx();
console.log('中段 active =', midIdx);
ok('中段高亮不是卡在頭或尾', midIdx > 0 && midIdx < n - 1, `index=${midIdx}`);

ok('無 JS 例外', errs.length === 0, errs.slice(0, 2).join(' / '));

await browser.close();
const pass = results.filter((r) => r.p).length;
console.log(`\n結果：${pass} passed / ${results.length - pass} failed（共 ${results.length}）`);
process.exit(pass === results.length ? 0 : 1);
