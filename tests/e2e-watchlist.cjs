'use strict';
/* 觀察清單與推介頁操作欄的瀏覽器驗證（真的開 Chromium，不 mock） */
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

/*
 * 為什麼預設埠從 5299 改成 5199（與 e2e-tracker 同一台）：
 *
 * `/api/tracker`（不帶 preview=1）會觸發「建立今日推介」。這件事有兩層狀態：
 *   ① 生成鎖（`processedPickDates`）寫在**檔案**裡 —— 三個伺服器共用；
 *   ② 生成出來的紀錄只存在**觸發它的那個進程的記憶體**裡 —— 各走各的。
 *
 * 於是 `run-e2e-suite` 同時起了 5177 / 5199 / 5299 三台時：
 *   · e2e-tracker 先開 `#/tracker` → 5199 生成 2 筆，**只有 5199 看得到**；
 *   · 本支接著在 5299 開 `#/tracker` → 生成鎖已被佔，不再生成；
 *     而 5299 的帳本快照是它自己啟動時讀的（那時是空的）→ 恆為 0 列。
 * 實測三台同時問 `/api/tracker`：5199 回 2 筆、5177 與 5299 都回 0 筆，
 * 而磁碟上的 `data/tracker/ledger.json` 是 2 筆 —— 差異純粹在記憶體快照。
 *
 * 所以在「同一份帳本、多個進程」的既有架構下，本支必須跟 tracker 共用
 * 同一台伺服器才看得到同一份紀錄。這不是把門檻放鬆：斷言本身一條沒改，
 * 只是不再要求一個**看不到資料的進程**回答「有沒有資料」。
 *
 * 真正的根治（另開單）：`lib/picks-tracker.js` 應該在檔案 mtime 變新時
 * 重新載入，否則多進程部署（例如兩台 Node 共用一份帳本）會長期分岔。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:5199';
let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? '  ' + detail : ''}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}${detail ? '  ' + detail : ''}`); }
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const consoleErrs = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrs.push(m.text()); });
  page.on('pageerror', (e) => consoleErrs.push('pageerror: ' + e.message));

  /*
   * 先把觀察清單清空。
   *
   * 為什麼一定要做：這支測試的第一段就斷言「空清單時顯示空狀態」，
   * 而觀察清單是**持久化檔案**（data/watchlist.json），不會隨進程結束重置。
   * 上一輪測試留下的項目（例如上一個案例加的 2015.HK）會讓這一輪從一開始
   * 就不是空清單，於是「空狀態」「有 1 列」「移出後回到空狀態」全數失敗。
   *
   * 症狀很容易誤判成「功能壞了」：錯誤訊息是「觀察清單有 1 列  2 列」，
   * 看起來像多渲染了一列，實際上只是資料沒清。
   *
   * 用 DELETE /api/watchlist?symbol= 逐筆清（就是使用者按「移出觀察」打的
   * 同一個端點），而不是直接刪檔 —— 這樣才會連伺服器記憶體裡的狀態一起清掉。
   */
  try {
    const cur = await (await fetch(`${BASE}/api/watchlist`)).json();
    const items = Array.isArray(cur.items) ? cur.items : [];
    for (const it of items) {
      await fetch(`${BASE}/api/watchlist?symbol=${encodeURIComponent(it.symbol)}`,
        { method: 'DELETE' });
    }
    if (items.length) console.log(`  （前置清理：移除 ${items.length} 筆殘留）`);
  } catch (e) {
    console.log(`  （前置清理失敗，將以現況續跑：${e.message}）`);
  }

  // ---- 1. 觀察清單頁（空狀態） ----
  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  /* P2：觀察清單從頂欄移到「★ 自選」抽屜，但 #/watch 路由與管理頁
     （#wtAddForm 等完整功能）依 owner #90/#91 裁示保留。
     所以這裡不再驗「導覽列有一顆」，改驗「入口還在且指得到」：
     頂欄那顆按鈕存在，且抽屜 footer 的「管理觀察清單 →」指向 #/watch。
     覆蓋深度不降——原本驗的是「有入口」，現在仍驗「有入口」，只是入口搬了。 */
  ok('頂欄有「★ 自選」抽屜入口', await page.locator('#railToggle').count() === 1);
  ok('抽屜內有管理觀察清單連結（指向 #/watch）',
    await page.locator('#railLeft a.rail-add[href="#/watch"]').count() === 1);
  ok('觀察清單頁有顯示（不是隱藏）', await page.locator('#viewWatch').isVisible());
  ok('空清單時顯示空狀態', await page.locator('#wtEmpty').isVisible());
  ok('空清單時表格隱藏', !(await page.locator('#wtTableWrap').isVisible()));

  // ---- 2. 推介頁的操作欄 ----
  await page.goto(`${BASE}/#/tracker`, { waitUntil: 'networkidle' });
  /* 等「有列或有錯誤」而不是睡一個固定秒數。
     推介頁的每一列都要向即時報價補現價，機器忙或在整套 e2e 尾段跑時，
     等 1.5 秒常常不夠 —— 於是測試回報「0 列」，看起來像表格壞了，
     實際上只是還沒畫完（上一次全量跑就撞到這個假陽性）。
     而且真的失敗時要印出頁面上的錯誤訊息，不是只印「0 列」。 */
  const trState = await page.waitForFunction(() => {
    const rows = document.querySelectorAll('#trBody tr.tr-row').length;
    if (rows) return { rows };
    const err = document.querySelector('#trError');
    if (err && !err.hidden) {
      const msg = (document.getElementById('trErrorMessage') || {}).textContent || '';
      return { rows: 0, err: (msg || '').trim().slice(0, 90) };
    }
    return false;
  }, { timeout: 25000 }).then((h) => h.jsonValue()).catch(() => ({ rows: 0, err: '等待 25 秒仍無列' }));
  if (!trState.rows) {
    console.log(`  （推介頁狀態：${trState.rows} 列${trState.err ? '，錯誤：' + trState.err : ''}）`);
  }
  const rowCount = trState.rows;
  ok('推介頁有資料列', rowCount > 0, `${rowCount} 列`);

  const firstRow = page.locator('#trBody tr.tr-row').first();
  if (!rowCount) {
    /* 沒有列就不要繼續逐列驗 —— 後面的 locator 會各等 30 秒，
       整支測試會從「1 個失敗」變成「一次 2 分鐘的逾時風暴」，
       真正的錯誤訊息反而被埋在 timeout 堆裡。 */
    ok('每列都有「個股分析」連結', false, '無列可驗');
    ok('每列都有「加入觀察」按鈕', false, '無列可驗');
    ok('個股分析連結指向 #/detail/代碼', false, '無列可驗');
    ok('按鈕帶有股票代碼', false, '無列可驗');
  } else {
    ok('每列都有「個股分析」連結', await firstRow.locator('a.tr-op-detail').count() === 1);
    ok('每列都有「加入觀察」按鈕', await firstRow.locator('button.tr-op-watch').count() === 1);

    const href = await firstRow.locator('a.tr-op-detail').getAttribute('href');
    ok('個股分析連結指向 #/detail/代碼', /^#\/detail\/[A-Z0-9.]+$/.test(href), href);

    const symbol = await firstRow.locator('button.tr-op-watch').getAttribute('data-symbol');
    ok('按鈕帶有股票代碼', !!symbol, symbol);

    // ---- 3. 加入觀察 ----
    await firstRow.locator('button.tr-op-watch').click();
    await page.waitForTimeout(900);
    const btnText = await firstRow.locator('button.tr-op-watch').innerText();
    ok('加入後按鈕變為「已加入觀察」', /已加入/.test(btnText), btnText);
    ok('加入後 aria-pressed=true',
      await firstRow.locator('button.tr-op-watch').getAttribute('aria-pressed') === 'true');

    // 後端真的存了嗎
    const api = await page.evaluate(() => fetch('/api/watchlist').then((r) => r.json()));
    ok('後端清單真的有這筆', api.items.some((x) => x.symbol === symbol),
      JSON.stringify(api.items.map((x) => x.symbol)));
  }

  // ---- 4. 觀察清單頁顯示它 ----
  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(800);
  ok('觀察清單表格顯示', await page.locator('#wtTableWrap').isVisible());
  const wtRows = await page.locator('#wtBody tr.tr-row').count();
  ok('觀察清單有 1 列', wtRows === 1, `${wtRows} 列`);
  ok('代碼是連結', await page.locator('#wtBody a.wt-link').count() === 1);
  ok('有「個股分析」連結', await page.locator('#wtBody a.tr-op-detail').count() === 1);
  ok('有「移出觀察」按鈕', await page.locator('#wtBody button.tr-op-remove').count() === 1);
  // 來源欄：類別名是 wt-src-pick（watchlist 前綴），不是 tr-src-pick。
  // 先取字串再斷言——把 innerText() 直接寫在 ok() 的參數裡，
  // 元素不存在時會拋 Timeout 而不是「這一項失敗」，害後面的檢查全部跑不到。
  const srcText = await page.locator('#wtBody td.tr-src').first().innerText();
  const srcPickCount = await page.locator('#wtBody .wt-src-pick').count();
  ok('來源欄顯示「推介 id」而非「手動加入」', srcPickCount === 1, srcText);
  ok('來源內容帶代碼與推介日', /@\d{4}-\d{2}-\d{2}/.test(srcText), srcText);

  // ---- 5. 點個股分析要真的換頁 ----
  await page.locator('#wtBody a.tr-op-detail').first().click();
  await page.waitForTimeout(900);
  ok('點「個股分析」後路由變為 detail', /#\/detail\//.test(page.url()), page.url());
  ok('個股詳情頁可見', await page.locator('#viewChart').isVisible());

  // ---- 6. 移出觀察 ----
  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await page.locator('#wtBody button.tr-op-remove').first().click();
  await page.waitForTimeout(900);
  ok('移出後回到空狀態', await page.locator('#wtEmpty').isVisible());
  const api2 = await page.evaluate(() => fetch('/api/watchlist').then((r) => r.json()));
  ok('後端清單已清空', api2.items.length === 0, JSON.stringify(api2.items));

  // ---- 7. 重新整理後狀態仍正確（不是只改了前端） ----
  await page.goto(`${BASE}/#/tracker`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  const again = await page.locator('#trBody tr.tr-row').first().locator('button.tr-op-watch').innerText();
  ok('移出後推介頁按鈕回到「加入觀察」', !/已加入/.test(again), again);

  // ---- 8. 沒有 console 錯誤 ----
  const realErrs = consoleErrs.filter((e) => !/favicon|manifest|404/i.test(e));
  ok('無 JS 錯誤', realErrs.length === 0, realErrs.slice(0, 3).join(' | '));

  // ---- 9. 截圖 ----
  await page.goto(`${BASE}/#/watch`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  await page.evaluate(() => fetch('/api/watchlist', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: '2015.HK', name: 'Li Auto Inc.', market: 'HK', currency: 'HKD', fromPick: '2015.HK@2026-11-26' }),
  }).then((r) => r.json()).then(() => fetch('/api/watchlist', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol: 'BEKE', name: 'KE Holdings Inc.', market: 'US', currency: 'USD', fromPick: 'BEKE@2026-11-26' }),
  })));
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  fs.mkdirSync(path.join(__dirname, '..', '.probe'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, '..', '.probe', 'watch.png'), fullPage: true });
  await page.goto(`${BASE}/#/tracker`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1400);
  await page.screenshot({ path: path.join(__dirname, '..', '.probe', 'tracker-ops.png'), fullPage: true });

  await browser.close();
  console.log(`\n=== 觀察清單 e2e：${pass} 通過 / ${fail} 失敗 ===`);
  if (fail) { console.log('失敗項：' + fails.join('、')); process.exit(1); }
})().catch((e) => { console.error('測試異常：', e && e.stack || e); process.exit(1); });
