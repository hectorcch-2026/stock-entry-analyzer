'use strict';

/**
 * E2E：K 線週期切換（日線／週線）
 * ================================================================
 *
 * ── 這個測試在防什麼 ────────────────────────────────────────
 *
 * 週線功能有一個很容易被「看起來正常」掩蓋的失敗模式：
 *
 *   **按鈕高亮了，但圖還是日線。**
 *
 * 因為 `state.tf` 只是一行程式碼，而真正決定畫什麼的是
 * drawChart 裡的序列選擇。若只改旗標沒改序列（或反之），
 * 按鈕會正確變色、也不會報錯，只有用眼睛看圖才發現不對。
 * 所以這裡不能只斷言 class，必須斷言「畫出來的根數與首尾日期」。
 *
 * 週線 120 根 vs 日線 250 根的差別是硬指標：
 *   · 日線 250 根 ≈ 一年（首尾相差約 365 天）
 *   · 週線 120 根 ≈ 兩年多（首尾相差約 830 天）
 * 兩者不可能混淆。
 *
 * ── 第二個要防的：狀態文字與畫面不一致 ──────────────────────
 *
 * 在週線模式下點 5y，會下載 1255 根日線，但圖上仍是 120 根週線
 * （週線優先）。若狀態列寫「1255 根日線」，那句話描述的是
 * 剛下載的資料，不是使用者看到的圖——而使用者正是用它來判斷
 * 自己在看哪個週期。這條也一起鎖住。
 */

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5301';

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`  ✗ ${name}${detail ? '\n      ' + detail : ''}`);
  }
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    serviceWorkers: 'block',
  });
  const page = await context.newPage();

  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  /** 讀出圖表實際畫了什麼（不是讀按鈕狀態，是讀幾何） */
  async function geom() {
    return page.evaluate(() => {
      const g = document.getElementById('priceChart') && document.getElementById('priceChart').__geom;
      const c = (g && (g.full || g.series)) || [];
      const f = (t) => new Date(t).toISOString().slice(0, 10);
      const tfBtn = document.querySelector('.tf-btn.active');
      const rgBtn = document.querySelector('.range-btn.active');
      const st = document.getElementById('rangeStatus');
      return {
        n: c.length,
        first: c[0] ? f(c[0].t) : null,
        last: c.length ? f(c[c.length - 1].t) : null,
        tf: tfBtn ? tfBtn.dataset.tf : null,
        range: rgBtn ? rgBtn.dataset.range : null,
        status: st ? st.textContent : '',
        statusHidden: st ? st.hidden : null,
      };
    });
  }

  const spanDays = (g) => {
    if (!g.first || !g.last) return 0;
    return Math.round((new Date(g.last) - new Date(g.first)) / 86400000);
  };

  /**
   * 等「事實」，不等「時鐘」。
   *
   * 這裡原本是幾個固定 `waitForTimeout(600 / 900 / 3500)`。單獨跑時綽綽有餘，
   * 但它們在**整套 29 支的尾段**會不夠：5y 日線要 1254 根，走的是
   * 「首選源 → 備援源」的降級鏈，同時還有別的瀏覽器在跑時實測會超過 3.5 秒。
   * 於是斷言讀到的是 `正在載入 5 年 資料…`，失敗訊息長得像產品壞了，
   * 其實只是我等得比機器慢。
   *
   * 改成輪詢 `__geom`：條件成立就往下走，不成立才在 timeout 後失敗，
   * 而且會把「最後一次看到的 n / range / status」印出來，讓失敗訊息自己說明
   * 「是取數沒回來，還是真的畫錯」。
   *
   * 注意：**所有門檻一條都沒動**（120 根、>1000 根、5y 標示、跨度天數），
   * 只是不再用秒數去猜它什麼時候完成。
   */
  async function waitFact(fn, label, timeout = 20000) {
    const t0 = Date.now();
    let last = await geom();
    while (Date.now() - t0 < timeout) {
      if (fn(last)) return last;
      await page.waitForTimeout(120);
      last = await geom();
    }
    console.log(
      `  · ${label} 等逾時（${timeout}ms）：n=${last && last.n} `
      + `range=${last && last.range} tf=${last && last.tf} `
      + `status="${last && String(last.status).trim().slice(0, 40)}"`);
    return last;
  }

  try {
    /* ══════════════ A. 按鈕存在且預設日線 ══════════════ */
    console.log('\nA. 週期按鈕');

    await page.goto(BASE + '/?symbol=AAPL', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(6000);

    /* 圖表在「技術」子分頁，必須先切過去才能點 */
    const tabTech = await page.$('#tab-tech');
    if (tabTech) await tabTech.click();
    await page.waitForTimeout(800);

    const btns = await page.evaluate(() => {
      const all = [].slice.call(document.querySelectorAll('.tf-btn'));
      /* 只數「真的看得到」的：分鐘級三顆在 ≤1180px 是 display:none，
         若把隱藏的也算進來，這條斷言就變成在測 media query，
         而不是在測「週期切換有幾個可用選項」。 */
      const vis = all.filter((b) => b.getBoundingClientRect().width > 0);
      return {
        count: vis.length,
        visTf: vis.map((b) => b.dataset.tf),
        day: !!document.querySelector('.tf-btn[data-tf="day"]'),
        week: !!document.querySelector('.tf-btn[data-tf="week"]'),
        hour: !!document.querySelector('.tf-btn[data-tf="hour"]'),
        active: (document.querySelector('.tf-btn.active') || {}).dataset
          ? document.querySelector('.tf-btn.active').dataset.tf : null,
      };
    });
    /*
     * 三個按鈕：日線／週線／小時。
     *
     * 這條原本斷言 `count === 2`。加入小時線之後它會失敗 ——
     * 那不是回歸，而是**這條斷言描述的規格已經變了**。
     * 改成 3 並補上 hour 的存在性檢查：
     * 若只把 2 改成 3 而不再驗 hour，那麼「三顆但第三顆是別的東西」
     * 也會通過，等於放掉一次驗證機會。
     *
     * 小時線本身的完整行為（粒度、250 根上限、縮放、不足 250 根）
     * 由 tests/e2e-hourly.cjs 負責，這裡只確認入口存在。
     *
     * ⚠ 第二次遇到同一件事：v1.0.92 加入 1m/5m/15m/30m，這條 3 又
     *   失敗了。這次不去改那個數字 —— 改數字等於每隔一次加週期就要
     *   動一次測試，而每次動它都會順手放寬一點。
     *   真正的不變式是「日／週／小時三條路永遠在，且預設是日線」，
     *   外加「可見的週期按鈕數量與實際畫得出來的週期一致」。
     *   分鐘級在 ≤1180px 是 display:none，所以只數可見的。
     */
    ok(btns.count >= 3, `至少三個可見的週期按鈕（實得 ${btns.count}）`);
    ok(btns.day && btns.week && btns.hour, '日線、週線與小時按鈕都存在');
    ok(btns.active === 'day', `預設是日線（實得 ${btns.active}）`);
    /* 每個可見按鈕都必須有對應的週期實作，否則就是「按了沒反應」的入口 */
    ok(btns.visTf.every((t) => ['day', 'week', 'hour', '1m', '5m', '15m', '30m'].indexOf(t) >= 0),
      '所有可見的週期按鈕都有對應實作',
      `可見 ${btns.visTf.join(',')}`);

    const day0 = await geom();
    ok(day0.n === 250, `日線 250 根（實得 ${day0.n}）`);
    ok(spanDays(day0) > 330 && spanDays(day0) < 400,
      `日線跨度約一年（${spanDays(day0)} 天）`);

    /* ══════════════ B. 切週線 ══════════════ */
    console.log('\nB. 切到週線');

    await page.click('.tf-btn[data-tf="week"]');

    const week = await waitFact((g) => g.tf === 'week' && g.n === 120, '週線 120 根');
    ok(week.tf === 'week', `按鈕狀態為 week（實得 ${week.tf}）`);
    /*
     * 這是本測試的核心斷言：根數必須真的變了。
     * 只斷言 class 會漏掉「按鈕變色但圖沒換」。
     */
    ok(week.n === 120, `實際畫出 120 根週線（實得 ${week.n}）`);
    ok(week.n !== day0.n, '根數與日線不同（序列真的換了）');
    ok(spanDays(week) > 700,
      `週線 120 根跨越兩年以上（${spanDays(week)} 天）——這是週 K 應有的跨度`);

    /* 最後一根的時間應該與日線相同（都到今天），否則就是用了舊資料 */
    ok(week.last === day0.last,
      `週線最後一根與日線同日（${week.last} vs ${day0.last}）`);

    /* 狀態列必須說明現在看的是週線 */
    ok(/週線/.test(week.status), '狀態列說明現在顯示週線', week.status.slice(0, 60));
    ok(!week.statusHidden, '狀態列可見');

    /* ══════════════ C. 切回日線 ══════════════ */
    console.log('\nC. 切回日線');

    await page.click('.tf-btn[data-tf="day"]');

    const back = await waitFact((g) => g.tf === 'day' && g.n === 250, '切回日線 250 根');
    ok(back.tf === 'day', '按鈕狀態回到 day');
    ok(back.n === 250, `實際回到 250 根日線（實得 ${back.n}）`);
    ok(back.first === day0.first && back.last === day0.last,
      '回到日線後的首尾日期與切換前一致（沒有殘留視窗）');

    /* ══════════════ D. 週線 + 長區間：狀態不得誤導 ══════════════ */
    console.log('\nD. 週線下載長區間的狀態文案');

    await page.click('.tf-btn[data-tf="week"]');
    await waitFact((g) => g.tf === 'week' && g.n === 120, '週線 120 根（D 前置）');
    await page.click('.range-btn[data-range="5y"]');

    /* 這個狀態文案是「日線已備妥、但主體仍是週線」的唯一證據；
       等它出現，而不是等 3.5 秒。 */
    const mix = await waitFact(
      (g) => /週線/.test(g.status) && /已備妥/.test(g.status),
      '5y 週線狀態文案');
    /*
     * 週線優先於 kline（見 drawChart 的序列優先序），所以圖上仍是 120 根週線。
     * 這不是 bug，是設計；但狀態文字必須說清楚，否則使用者會以為在看 1255 根日線。
     */
    ok(mix.n === 120, `週線模式下仍畫 120 根週線（實得 ${mix.n}）`);
    ok(/週線/.test(mix.status), '狀態文案提到「週線」（說明主體是週線）', mix.status.slice(0, 80));
    ok(/已備妥/.test(mix.status), '狀態文案說明日線已備妥（不是丟掉）', mix.status.slice(0, 80));

    /* ══════════════ E. 切回日線時套用剛下載的長區間 ══════════════ */
    console.log('\nE. 切回日線套用 5y');

    await page.click('.tf-btn[data-tf="day"]');

    /* 5y 的日線序列有 1254 根，是這支測試裡最慢的一次取數。
       等「根數 >1000 且區間 5y」真的成立，再讀幾何。 */
    const day5y = await waitFact((g) => g.n > 1000 && g.range === '5y', '切回日線的 5y 序列');
    ok(day5y.n > 1000, `切回日線後畫出 5y 的長序列（實得 ${day5y.n} 根）`);
    ok(day5y.range === '5y', `區間按鈕仍標示 5y（實得 ${day5y.range}）`);
    ok(spanDays(day5y) > 1700,
      `跨度約五年（${spanDays(day5y)} 天）`);
    ok(!/週線/.test(day5y.status), '狀態文案不再提週線', day5y.status.slice(0, 60));

    /* ══════════════ F. 回到 1y ══════════════ */
    console.log('\nF. 回到 1y');

    await page.click('.range-btn[data-range="1y"]');

    const y1 = await waitFact((g) => g.n === 250 && g.tf === 'day', '回到 1y 250 根');
    ok(y1.n === 250, `回到 250 根（實得 ${y1.n}）`);
    ok(y1.tf === 'day', '週期仍是日線');

    /* ══════════════ G. 換標的必須重置為日線 ══════════════ */
    console.log('\nG. 換標的重置週期');

    await page.click('.tf-btn[data-tf="week"]');
    await page.waitForTimeout(700);
    ok((await geom()).tf === 'week', '（前置）已切到週線');

    /*
     * 用搜尋框換一檔。週線序列是上一檔的——若不重置，會畫出別檔的週 K。
     * 這個坑與 state.kline 完全同型（換標的必須清掉上一檔的長序列）。
     */
    await page.fill('#symbolInput', 'MSFT');
    await page.click('#searchBtn');
    await page.waitForTimeout(7000);

    const afterSwitch = await page.evaluate(() => {
      const btn = document.querySelector('.tf-btn.active');
      const g = document.getElementById('priceChart').__geom;
      const c = (g && (g.full || g.series)) || [];
      const f = (t) => new Date(t).toISOString().slice(0, 10);
      return {
        tf: btn ? btn.dataset.tf : null,
        n: c.length,
        first: c[0] ? f(c[0].t) : null,
        last: c.length ? f(c[c.length - 1].t) : null,
        symbol: (document.getElementById('qSymbol') || {}).textContent,
      };
    });
    ok(afterSwitch.symbol === 'MSFT', `已切換到 MSFT（實得 ${afterSwitch.symbol}）`);
    ok(afterSwitch.tf === 'day', `換標的後週期重置為日線（實得 ${afterSwitch.tf}）`);
    ok(afterSwitch.n === 250, `新標的顯示 250 根日線（實得 ${afterSwitch.n}）`);

    /* ══════════════ H. 沒有 JS 例外 ══════════════ */
    console.log('\nH. 控制台乾淨度');
    const realErrors = pageErrors.filter((e) => !/favicon/i.test(e));
    ok(realErrors.length === 0, '沒有 JS 例外', realErrors.slice(0, 3).join(' | '));

  } finally {
    await context.close();
    await browser.close();
  }

  console.log(`\n=== 結果：${pass} 通過，${fail} 失敗 ===\n`);
  if (fail) {
    console.log('失敗項目：');
    failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
    process.exit(1);
  }
})();
