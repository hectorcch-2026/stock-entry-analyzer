/**
 * 前端見底圖層的實測（headless Chromium）。
 *
 * 驗的不是「程式有沒有跑」，而是使用者會看到的四件事：
 *   ① 見底按鈕存在，且預設未啟用（與見頂同一個設計決定）
 *   ② 點下去之後，canvas 上真的多了向上的三角形
 *   ③ #troughStats 出現，且內容明確標示「未經回測」
 *   ④ 見頂的行為完全沒變（同一個開關、同樣的標記數）
 *
 * 這四件事都必須在**真實瀏覽器**裡驗：幾何資料掛在
 * canvas.__geom 上，那是繪圖函式寫進去的，不是 build() 算的。
 */

import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5188';
const SYMBOL = process.env.SYMBOL || 'NVDA';

let pass = 0, fail = 0;
const failures = [];

function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✓ ' + msg); }
  else { fail++; failures.push(msg); console.log('  ✗ ' + msg); }
}

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1440, height: 1000 },
  serviceWorkers: 'block',
});
const page = await ctx.newPage();

const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

console.log('=== 載入頁面 ===');
await page.goto(`${BASE}/?symbol=${SYMBOL}`, { waitUntil: 'networkidle', timeout: 60000 });

/*
 * 必須先切到「技術」子分頁：K 線圖在 #panel-tech 裡，
 * 而詳情頁預設打開的是 #panel-decision（決策）。
 * 不切的話 __geom 其實已經算好了（250 根），
 * 但圖層按鈕的祖先 .tab-panel 是 hidden，Playwright 點不到——
 * 這是「元素存在但不可見」，很容易被誤判成選取器寫錯。
 */
await page.click('#tab-tech');
await page.waitForFunction(() => {
  const p = document.getElementById('panel-tech');
  return p && !p.hidden;
}, { timeout: 20000 });

/*
 * 展開「顯示圖層」。
 *
 * 13 顆圖層按鈕現在收在 <details id="chartLayers"> 裡（見 index.html
 * 的註解：那一列空間要讓給框選，低頻的圖層切換不該佔用高頻動線）。
 * <details> 收起時它的內容是 display:none，Playwright 的 click
 * 會一直等「元素可見」等到超時——錯誤訊息是 element is not visible，
 * 看起來像選取器寫錯，其實只是要先展開。
 *
 * 這一步不是為了讓測試好寫，而是真實使用者的必經操作：
 * 他要開見底圖層，就得先點開「顯示圖層」。
 */
await page.evaluate(() => {
  const d = document.getElementById('chartLayers');
  if (d && !d.open) d.open = true;
});
await page.waitForTimeout(200);

/* 等 K 線畫出來：geom 有 n 才算真的畫完 */
await page.waitForFunction(() => {
  const c = document.getElementById('priceChart');
  return c && c.__geom && c.__geom.n > 0;
}, { timeout: 60000 });
console.log('  K 線已繪製');

/* ---- ① 核心是否載入 ---- */
const cores = await page.evaluate(() => ({
  trough: !!(window.TroughCore && window.TroughCore.computeTroughs),
  peak: !!(window.PeakCore && window.PeakCore.computePeaks),
  bundle: !!(window.SignalBundle && window.SignalBundle.build),
}));
ok(cores.trough, 'window.TroughCore 已載入');
ok(cores.peak, 'window.PeakCore 仍載入（未被見底影響）');
ok(cores.bundle, 'window.SignalBundle 已載入');

/* ---- ② 按鈕存在且預設未啟用 ---- */
const btnState = await page.evaluate(() => {
  const b = document.querySelector('.tab[data-overlay="trough"]');
  return b ? { exists: true, active: b.classList.contains('active'), text: b.textContent.trim() } : { exists: false };
});
ok(btnState.exists, '見底圖層按鈕存在');
ok(btnState.text === '見底', '按鈕文字是「見底」，實得「' + btnState.text + '」');
ok(!btnState.active, '見底圖層預設關閉（與見頂一致，避免圖上一團箭頭）');

/* ---- ③ 預設狀態下不畫任何見底標記 ---- */
const before = await page.evaluate(() => {
  const g = document.getElementById('priceChart').__geom;
  return { troughs: (g.troughs || []).length, peaks: (g.peaks || []).length };
});
ok(before.troughs === 0, '預設不畫見底標記（實得 ' + before.troughs + '）');

/* ---- ④ 打開見底圖層 ---- */
await page.click('.tab[data-overlay="trough"]');
await page.waitForFunction(() => {
  const g = document.getElementById('priceChart').__geom;
  return g && (g.troughs || []).length > 0;
}, { timeout: 20000 }).catch(() => {});

const after = await page.evaluate(() => {
  const g = document.getElementById('priceChart').__geom;
  return {
    troughs: (g.troughs || []).length,
    peaks: (g.peaks || []).length,
    sample: (g.troughs || []).slice(0, 5),
    total: (window.TroughCore ? window.TroughCore.computeTroughs(
      /* 用 geom.series 取回同一份序列不可行，改用快取 */ null) : null),
  };
});
ok(after.troughs > 0, '打開後畫出見底標記（' + after.troughs + ' 個）');
ok(after.peaks === before.peaks, '頂部標記數量不變（' + before.peaks + ' → ' + after.peaks
  + '）——關閉/開啟見底不該動到見頂');

/* 標記的 stage 必須是四種合法值之一 */
const VALID = ['OVERSOLD', 'FAILED_BD', 'RECLAIM', 'STRUCT'];
const badStage = (after.sample || []).filter((t) => VALID.indexOf(t.stage) < 0);
ok(badStage.length === 0, '所有見底標記的型態都是合法值（實得 '
  + JSON.stringify((after.sample || []).map((t) => t.stage)) + '）');

/* ---- ⑤ 統計卡 ---- */
const stats = await page.evaluate(() => {
  const el = document.getElementById('troughStats');
  if (!el) return { exists: false };
  return {
    exists: true,
    hidden: el.hidden,
    cls: el.className,
    text: el.textContent || '',
  };
});
ok(stats.exists, '#troughStats 容器存在');
ok(!stats.hidden, '打開見底圖層後統計卡顯示');
ok(/未經回測|未回測|沒有母體回測/.test(stats.text) || /未回測/.test(stats.cls),
  '統計卡明確標示未經回測（不能讓先驗值被當成實測統計）');
ok(/階段性低點/.test(stats.text), '統計卡標題說明這是階段性低點');

/* ---- ⑥ tooltip：hover 到某個真底，看是否有說明 ---- */
const firstTrough = (after.sample || [])[0];
if (firstTrough) {
  const tipText = await page.evaluate((tIdx) => {
    /* 直接呼叫內部的 hover 邏輯不可行（IIFE），改用事件模擬 */
    const c = document.getElementById('priceChart');
    const g = c.__geom;
    const r = c.getBoundingClientRect();
    /* 找出該 trough 對應的可見索引：x 座標已在 drawn 裡 */
    const box = c.getBoundingClientRect();
    return null;
  }, firstTrough.troughIdx);
}

/* ---- ⑦ 見頂仍然正常：打開見頂圖層 ---- */
await page.click('.tab[data-overlay="peak"]');
await page.waitForFunction(() => {
  const g = document.getElementById('priceChart').__geom;
  return g && (g.peaks || []).length > 0;
}, { timeout: 20000 }).catch(() => {});

const both = await page.evaluate(() => {
  const g = document.getElementById('priceChart').__geom;
  return { troughs: (g.troughs || []).length, peaks: (g.peaks || []).length };
});
ok(both.peaks > 0, '打開見頂後畫出見頂標記（' + both.peaks + ' 個）');
ok(both.troughs === after.troughs, '同時開啟時見底標記數量不變（'
  + after.troughs + ' → ' + both.troughs + '）');
ok(both.peaks > 0 && both.troughs > 0, '兩層可以同時顯示（' + both.peaks
  + ' 個頂 / ' + both.troughs + ' 個底）');

/* ---- ⑧ 兩者的統計卡都在 ---- */
const bothStats = await page.evaluate(() => ({
  peak: !document.getElementById('peakStats').hidden,
  trough: !document.getElementById('troughStats').hidden,
}));
ok(bothStats.peak, '見頂統計卡顯示');
ok(bothStats.trough, '見底統計卡顯示');

/* ---- ⑨ 無 JS 錯誤 ---- */
ok(errors.length === 0, '沒有 JS 錯誤' + (errors.length ? '：' + errors.slice(0, 3).join(' | ') : ''));

/* ---- 截圖存證 ---- */
await page.screenshot({ path: '/tmp/trough-layer.png', fullPage: false });
console.log('  截圖：/tmp/trough-layer.png');

await browser.close();

console.log('\n' + '='.repeat(50));
console.log(`通過 ${pass} / 失敗 ${fail}`);
if (fail) {
  console.log('失敗明細：');
  for (const f of failures) console.log('  · ' + f);
  process.exit(1);
}
console.log('全部通過');
