/**
 * 回饋 #27：點錨點跳過去之後，目標卡片的**標題**要真的看得見。
 *
 * ── 為什麼要驗「標題可見」而不是「捲動發生了」────────────────
 * 錨點跳轉最容易壞的方式不是「不跳」，而是「跳了但標題被 sticky
 * 列蓋住」—— 使用者看到的是「跳過去了，但標題不見了」，
 * 完全不會報錯。歷史上這個偏移量是靠 CSS 常數寫死的，寫成 136px
 * 時標題被遮了 31px。
 *
 * 本次改動把錨點列從 sticky 改為 static，偏移量裡的 43px 應該
 * 自動消失（applyAnchorOffset 是量測而非常數）。這支測試就是
 * 確認「量測有跟上規則改動」。
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5600';
const W = Number(process.env.W || 1528);
const results = [];
const ok = (n, p, d) => { results.push({ n, p }); console.log(`${p ? '✓' : '✗'} ${n}${d ? ' — ' + d : ''}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: W, height: 980 } });
await page.goto(`${BASE}/#/detail/AAPL`, { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => {
  const c = document.getElementById('priceChart');
  return !!(c && c.width);
}, { timeout: 30000 });
await page.waitForTimeout(1500);

// 切到「技術」分頁（錨點最多）
await page.click('#tab-tech');
await page.waitForTimeout(700);

const nav = await page.evaluate(() => {
  const n = document.getElementById('subAnchors');
  if (!n) return null;
  return { hidden: n.hidden, count: n.querySelectorAll('.sub-anchor').length, pos: getComputedStyle(n).position };
});
console.log('錨點列:', JSON.stringify(nav));
ok('錨點列存在且有按鈕', !!nav && !nav.hidden && nav.count >= 2, `${nav && nav.count} 顆`);
ok('錨點列已改為 static（不再釘住）', !!nav && nav.pos === 'static', nav && nav.pos);

// 逐一點，量標題是否可見
const labels = await page.evaluate(() =>
  [...document.querySelectorAll('#subAnchors .sub-anchor')].map((b) => b.textContent.trim()));
const total = labels.length;
let hiddenCount = 0;

for (let i = 0; i < total; i++) {
  await page.evaluate((idx) => {
    document.querySelectorAll('#subAnchors .sub-anchor')[idx].click();
  }, i);
  await page.waitForTimeout(420);

  const r = await page.evaluate((idx) => {
    const btn = document.querySelectorAll('#subAnchors .sub-anchor')[idx];
    const id = btn && btn.getAttribute('data-anchor-for');
    const target = id ? document.getElementById(id) : null;
    if (!target) return { missing: true, id };
    const rect = target.getBoundingClientRect();
    // sticky 帶底緣
    let band = 0;
    document.querySelectorAll('.topbar, #pulseBar, .sub-tabs').forEach((el) => {
      const cs = getComputedStyle(el);
      if (cs.display === 'none') return;
      const rr = el.getBoundingClientRect();
      if (rr.top > 300) return;
      band = Math.max(band, rr.bottom);
    });
    return { id, top: Math.round(rect.top), band: Math.round(band), covered: rect.top < band - 1 };
  }, i);

  if (r.missing) { console.log(`  ? 第${i + 1}顆 找不到目標 ${r.id}`); continue; }
  if (r.covered) {
    hiddenCount++;
    console.log(`  ✗ 第${i + 1}張 ${labels[i]} 標題 top=${r.top} < 帶底=${r.band}（被遮）`);
  }
}

ok('每個錨點跳轉後標題都不被遮住', hiddenCount === 0, `${total - hiddenCount}/${total} 可見`);

await browser.close();
const _p = results.filter((r) => r.p).length;
console.log(`\n結果：${_p} passed / ${results.length - _p} failed（共 ${results.length}）`);
process.exit(results.every((r) => r.p) ? 0 : 1);
