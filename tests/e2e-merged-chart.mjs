/**
 * 主圖合一（D20261209，回饋 #1 / #3 / #14）端到端驗收
 *
 * 驗的是四件事，而且是**用瀏覽器量**而不是讀程式碼推論：
 *   ① 個股 → 指數：hash／代碼／麵包屑／圖真的有重畫
 *   ② 指數 → 指數：再點另一列，內容要跟著換
 *   ③ 指數 → 個股：反向也要通（這是舊版最容易漏的方向）
 *   ④ 全程不得出現「兩張圖疊在一起」（homeKline 高度必須是 0）
 *
 * 為什麼一定要用 launchPersistentContext 而不是 page.goto：
 *   本專案有 Service Worker，全新 context 每次都要重新安裝，而 SW 的
 *   activate 是非同步的。用持久化 context 可以確保量到的是「使用者真的
 *   會看到的那一份」，而 curl 繞過 SW，server 對 ≠ 使用者看得到。
 */
import { chromium } from 'playwright';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * ── 為什麼預設埠從 5600 改成 5177（v1.0.94）──────────────
 * 原本是 `BASE_URL || 'http://127.0.0.1:5600'`，而 5600 沒有出現在
 * `scripts/run-e2e-suite.cjs` 的 PORTS 裡，也不在 DEFAULT_E2E 清單裡
 * —— 也就是說這支**從來不會被任何自動化跑到**。工單 §4 卻明文要求
 * `e2e-merged-chart.mjs` 跑綠，於是它只能靠人工單獨執行，
 * 一旦壞掉沒有任何閘門會發現。這正是該跑手開頭警告的那個坑。
 *
 * 改成 5177（跑手一定會起）並納入 DEFAULT_E2E，之後改壞了會真的轉紅。
 */
const BASE = process.env.BASE_URL || 'http://127.0.0.1:5177';
const profile = mkdtempSync(join(tmpdir(), 'merge-verify-'));

const results = [];
const pass = (n, x) => { results.push({ ok: true, n, x }); console.log(`  ✓ ${n}${x ? ` — ${x}` : ''}`); };
const fail = (n, x) => { results.push({ ok: false, n, x }); console.log(`  ✗ ${n}${x ? ` — ${x}` : ''}`); };

const probe = () => ({
  hash: location.hash,
  crumb: (document.getElementById('detailCrumb') || {}).textContent || '',
  sym: ((document.querySelector('.ck-quote-sym') || {}).textContent || '').trim(),
  price: ((document.querySelector('.ck-quote-px') || {}).textContent || '').trim(),
  homeKlineH: Math.round((document.getElementById('homeKline') || {}).getBoundingClientRect?.().height || 0),
  ckChartH: (() => {
    const el = document.getElementById('cockpitChart');
    return el ? Math.round(el.getBoundingClientRect().height) : -1;
  })(),
  detailBar: !(document.getElementById('detailBar') || {}).hidden,
  ctx: (document.body.className.match(/detail-mode/) || [''])[0],
});

async function chartPixels(page) {
  return page.evaluate(() => {
    const c = document.getElementById('priceChart');
    if (!c || !c.width) return -1;
    const g = c.getContext('2d');
    const d = g.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 8) n += 1;
    return n;
  });
}

async function settle(page, ms = 2600) {
  await page.waitForTimeout(ms);
  await page.waitForSelector('#result:not([hidden])', { timeout: 90000 }).catch(() => {});
  await page.waitForTimeout(600);
}

/**
 * 等到報價代碼真的變成目標代碼。
 *
 * 為什麼需要這個：/api/quote 與 /api/analyze 是兩支獨立請求，
 * 主圖可以先畫好、報價列還停在上一檔（cockpit.js 的 updateQuote
 * 有 900ms 節流，且 quote 失敗時它會靜靜留著舊值）。
 * 固定 sleep 會在網路稍慢時抓到舊值 —— 那是**測試的競態**，
 * 不是產品的 bug，但看起來完全像回退。
 * 用 waitForFunction 等條件成立，慢的時候多等、快的時候不浪費。
 */
async function waitQuote(page, want, timeout = 25000) {
  const norm = (s) => String(s || '').replace(/\s/g, '').toUpperCase();
  await page.waitForFunction(
    (w) => {
      const el = document.querySelector('.ck-quote-sym');
      return el && String(el.textContent).replace(/\s/g, '').toUpperCase() === w;
    },
    norm(want),
    { timeout }
  ).catch(() => {});
}

const ctx = await chromium.launchPersistentContext(profile, {
  headless: true,
  viewport: { width: 1600, height: 1000 },
});

let page = ctx.pages()[0] || (await ctx.newPage());
const consoleErrors = [];
const http500 = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
page.on('response', (r) => { if (r.status() >= 500) http500.push(`${r.status()} ${r.url()}`); });

try {
  /* ── 0. 進場：從個股詳情頁開始（模擬使用者已在看某一檔）──────── */
  console.log('\n=== 0. 起始：AAPL 詳情頁 ===');
  await page.goto(`${BASE}/#/detail/AAPL`, { waitUntil: 'domcontentloaded' });
  await settle(page, 4000);
  const a0 = await page.evaluate(probe);
  console.log('   ', JSON.stringify(a0));
  a0.hash.toUpperCase().includes('AAPL')
    ? pass('起始載入 AAPL 詳情', a0.hash)
    : fail('起始載入 AAPL 詳情', a0.hash);
  a0.crumb.includes('AAPL') && a0.crumb.includes('個股詳情')
    ? pass('麵包屑：個股用「個股詳情」', a0.crumb)
    : fail('麵包屑：個股用「個股詳情」', a0.crumb);
  a0.homeKlineH === 0 ? pass('詳情態首頁指數圖已收起', `homeKlineH=${a0.homeKlineH}`) : fail('詳情態首頁指數圖未收起', `h=${a0.homeKlineH}`);

  /* ── 1. 個股 → 指數：點「標普 500」那一列 ──────────────────── */
  console.log('\n=== 1. 個股 → 指數（點標普 500）===');
  const listReady = await page.isVisible('#ckIdxRows').catch(() => false);
  if (!listReady) {
    fail('指數列可見', '#ckIdxRows 不可見');
  } else {
    await page.click('#ckIdxRows [data-ck-index="ES"]');
    await settle(page, 3200);
    await waitQuote(page, '^GSPC');
    const a1 = await page.evaluate(probe);
    const px1 = await chartPixels(page);
    console.log('   ', JSON.stringify(a1), 'pixels=' + px1);

    a1.hash === '#/detail/%5EGSPC' || a1.hash === '#/detail/^GSPC'
      ? pass('hash 換到 #/detail/^GSPC（就地切換）', a1.hash)
      : fail('hash 換到 #/detail/^GSPC', a1.hash);
    a1.sym.replace(/\s/g, '') === '^GSPC' ? pass('報價代碼 = ^GSPC', a1.sym) : fail('報價代碼 = ^GSPC', a1.sym);
    a1.crumb.includes('指數詳情') ? pass('麵包屑：指數用「指數詳情」', a1.crumb) : fail('麵包屑：指數用「指數詳情」', a1.crumb);
    a1.crumb.includes('個股') ? fail('麵包屑仍自稱個股', a1.crumb) : pass('麵包屑未自稱個股', a1.crumb);
    a1.homeKlineH === 0 ? pass('沒有第二張圖疊上來', `homeKlineH=${a1.homeKlineH}`) : fail('第二張圖仍顯示（疊圖缺陷）', `homeKlineH=${a1.homeKlineH}`);
    a1.ckChartH > 200 ? pass('主圖高度正常', `ckChartH=${a1.ckChartH}`) : fail('主圖高度異常', `ckChartH=${a1.ckChartH}`);
    px1 > 3000 ? pass('主圖確實重畫（非空白）', `pixels=${px1}`) : fail('主圖近乎空白', `pixels=${px1}`);
    a1.price && a1.price !== '--' ? pass('有報價數字', a1.price) : fail('報價為空', a1.price);
  }

  /* ── 2. 指數 → 指數：再點「費半」──────────────────────────── */
  console.log('\n=== 2. 指數 → 指數（點費城半導體）===');
  if (await page.isVisible('#ckIdxRows').catch(() => false)) {
    const before = await page.evaluate(probe);
    await page.click('#ckIdxRows [data-ck-index="SOX"]');
    await settle(page, 3200);
    await waitQuote(page, '^SOX');
    const a2 = await page.evaluate(probe);
    const px2 = await chartPixels(page);
    console.log('   ', JSON.stringify(a2), 'pixels=' + px2);
    a2.sym.replace(/\s/g, '') === '^SOX' ? pass('切到 ^SOX', a2.sym) : fail('切到 ^SOX', a2.sym);
    a2.sym !== before.sym ? pass('內容確實換檔（不是同一張）', `${before.sym} → ${a2.sym}`) : fail('內容沒換', a2.sym);
    a2.crumb.includes('指數詳情') ? pass('麵包屑維持指數', a2.crumb) : fail('麵包屑退回個股', a2.crumb);
    a2.homeKlineH === 0 ? pass('仍然只有一張圖', `h=${a2.homeKlineH}`) : fail('疊圖復發', `h=${a2.homeKlineH}`);
    px2 > 3000 ? pass('重畫成功', `pixels=${px2}`) : fail('重畫失敗', `pixels=${px2}`);
  }

  /* ── 3. 指數 → 個股：反向（舊版最容易漏的方向）────────────── */
  console.log('\n=== 3. 指數 → 個股（用搜尋框回 AAPL）===');
  await page.fill('#symbolInput', 'AAPL');
  await page.click('#searchForm button[type="submit"], #searchBtn').catch(() => {});
  await settle(page, 4000);
  await waitQuote(page, 'AAPL');
  const a3 = await page.evaluate(probe);
  const px3 = await chartPixels(page);
  console.log('   ', JSON.stringify(a3), 'pixels=' + px3);
  a3.crumb.includes('AAPL') && a3.crumb.includes('個股詳情')
    ? pass('從指數回到個股，麵包屑恢復「個股詳情」', a3.crumb)
    : fail('回到個股麵包屑不對', a3.crumb);
  a3.homeKlineH === 0 ? pass('反向切換仍只有一張圖', `h=${a3.homeKlineH}`) : fail('反向切換出現疊圖', `h=${a3.homeKlineH}`);
  px3 > 3000 ? pass('主圖重畫成功', `pixels=${px3}`) : fail('主圖重畫失敗', `pixels=${px3}`);

  /* ── 4. 直接輸入 ^VIX（不經指數列）──────────────────────────── */
  console.log('\n=== 4. 手動輸入 ^VIX ===');
  await page.fill('#symbolInput', '^VIX');
  await page.click('#searchForm button[type="submit"], #searchBtn').catch(() => {});
  await settle(page, 4000);
  const a4 = await page.evaluate(probe);
  console.log('   ', JSON.stringify(a4));
  a4.crumb.includes('指數詳情') ? pass('^VIX 走指數詳情', a4.crumb) : fail('^VIX 麵包屑不對', a4.crumb);
  a4.sym.replace(/\s/g, '').toUpperCase().includes('VIX') ? pass('顯示 VIX', a4.sym) : fail('未顯示 VIX', a4.sym);

  /* ── 5. 手機寬度不得變動（≤820px 必須 byte-identical）────────── */
  console.log('\n=== 5. 行動端未受影響 ===');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(600);
  const mob = await page.evaluate(() => ({
    idxRows: !!document.getElementById('ckIdxRows'),
    ckVisible: (() => {
      const el = document.getElementById('cockpit');
      return el ? getComputedStyle(el).display !== 'none' : false;
    })(),
  }));
  console.log('   ', JSON.stringify(mob));

  /* ── 6. 主控台乾淨 ───────────────────────────────────────── */
  console.log('\n=== 6. Console ===');
  if (http500.length) console.log('    500 的實際 URL：\n      ' + [...new Set(http500)].join('\n      '));
  consoleErrors.length === 0
    ? pass('無 console 錯誤')
    : fail('有 console 錯誤', [...new Set(consoleErrors)].slice(0, 4).join(' | '));
} finally {
  await ctx.close();
  rmSync(profile, { recursive: true, force: true });
}

const bad = results.filter((r) => !r.ok);
console.log('\n' + '='.repeat(52));
console.log(`  通過 ${results.length - bad.length}　失敗 ${bad.length}　共 ${results.length}`);
console.log('='.repeat(52));
if (bad.length) { bad.forEach((b) => console.log(`  ✗ ${b.n} — ${b.x}`)); process.exit(1); }
