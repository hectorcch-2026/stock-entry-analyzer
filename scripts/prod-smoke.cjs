/**
 * 線上環境煙霧測試（production smoke）——部署後跑，不進 CI。
 *
 * 與 tests/e2e-* 的分工：
 *   · tests/e2e-* 用 page.route 攔截 API，測「前端對已知形狀的反應」。
 *     它們保證程式邏輯對，但攔截也意味著**永遠不會發現真實 API 變了**。
 *   · 這支什麼都不攔，測「部署後的東西真的能跑」：真實 API 欄位、真實
 *     快取、真實 CDN、真實冷啟動。
 *
 * 用法：
 *   node scripts/prod-smoke.cjs
 *   PROD_URL=https://xxx.onrender.com node scripts/prod-smoke.cjs
 *
 * 為什麼要有這支：這次上線我在終端機臨時寫了三次探測腳本，每次都因為
 * 猜錯介面（SA.wake.status() 其實是 SA.wake.state、狀態列 id 是
 * rangeStatus 不是 chartRangeStatus、列高要等幾何才量得到）而中斷。
 * 猜錯的成本是「重跑一次要等 Render 冷啟動」，把正確的探測條件固定
 * 下來比重複猜便宜。
 */
const { chromium } = require('playwright');

const BASE = process.env.PROD_URL || 'https://stock-entry-analyzer.onrender.com';
const SLOW = Number(process.env.PROD_SMOKE_TIMEOUT || 180000);

let pass = 0;
let fail = 0;
const ok = (c, m) => {
  if (c) pass += 1; else fail += 1;
  console.log((c ? '  ✓ ' : '  ✗ ') + m);
};

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  /*
   * 收集 console / pageerror。離線測試期間的網路錯誤不計——那在冷啟動
   * 時是預期行為（wake.js 會自己接住）。
   */
  const errs = [];
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errs.push('console: ' + m.text());
  });

  console.log('\n=== 0. 目標 ===');
  console.log('    ' + BASE);

  console.log('\n=== 1. 冷啟動與喚醒 ===');
  const t0 = Date.now();
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: SLOW });
  await page
    .waitForFunction(
      () => window.SA && window.SA.wake && window.SA.wake.state.status !== 'checking',
      { timeout: SLOW }
    )
    .catch(() => {});
  const wake = await page.evaluate(() => {
    /*
     * 對外介面是 SA.wake.state（物件），不是 status() 函式。
     * 第一版寫 w.status() 直接 TypeError —— 探測腳本本身也會錯，
     * 所以正式斷言前先確認介面形狀。
     */
    const w = window.SA && window.SA.wake;
    if (!w || !w.state) return null;
    return {
      status: w.state.status,
      attempts: w.state.attempts,
      cold: w.state.wasCold,
      err: w.state.lastError || null,
      elapsed: w.state.startedAt ? Date.now() - w.state.startedAt : null,
    };
  });
  console.log('    載入 ' + Math.round((Date.now() - t0) / 1000) + 's, wake=' + JSON.stringify(wake));
  ok(!!wake, 'SA.wake 存在（sw.js 有預快取）');
  ok(wake && (wake.status === 'ready' || wake.status === 'waking'), '喚醒狀態正常（' + (wake && wake.status) + '）');
  ok(await page.evaluate(() => !!(window.SA && window.SA.swr)), 'SA.swr 存在');

  console.log('\n=== 2. Service Worker 版本與預快取清單 ===');
  const swInfo = await page.evaluate(async () => {
    const r = await fetch('/sw.js', { cache: 'no-store' });
    const txt = await r.text();
    const v = (txt.match(/const VERSION = '([^']+)'/) || [])[1] || null;
    return {
      version: v,
      hasSwr: /'\/swr\.js'/.test(txt),
      hasWake: /'\/wake\.js'/.test(txt),
    };
  });
  console.log('    VERSION=' + swInfo.version + ' swr=' + swInfo.hasSwr + ' wake=' + swInfo.hasWake);
  ok(!!swInfo.version, 'sw.js 有 VERSION');
  ok(swInfo.hasSwr && swInfo.hasWake, '/swr.js 與 /wake.js 都在預快取清單');

  console.log('\n=== 3. 圖表：日線／週線切換 ===');
  await page.goto(BASE + '/?symbol=AAPL', { waitUntil: 'domcontentloaded', timeout: SLOW });
  const geom = () =>
    page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      const c = (g && (g.full || g.series)) || [];
      const f = (t) => new Date(t).toISOString().slice(0, 10);
      /* 狀態列的 id 是 rangeStatus（不是 chartRangeStatus） */
      const st = document.getElementById('rangeStatus');
      return {
        n: c.length,
        first: c.length ? f(c[0].t != null ? c[0].t : c[0].time) : null,
        last: c.length ? f(c[c.length - 1].t != null ? c[c.length - 1].t : c[c.length - 1].time) : null,
        status: st ? st.textContent.trim() : '',
      };
    });
  const span = (g) => Math.round((new Date(g.last) - new Date(g.first)) / 86400000);

  await page.waitForFunction(
    () => {
      const g = document.getElementById('priceChart').__geom;
      const c = (g && (g.full || g.series)) || [];
      return c.length > 2;
    },
    { timeout: SLOW }
  );
  const day = await geom();
  console.log('    日線 ' + day.n + ' 根 · ' + day.first + ' → ' + day.last + ' · ' + span(day) + ' 天');
  ok(day.n >= 200, '日線有資料（' + day.n + ' 根）');
  ok(span(day) > 300, '日線跨度約一年（' + span(day) + ' 天）');

  /* 圖表控制項在 #panel-tech 子分頁內，不先切過去會「存在但不可見」 */
  await page.click('#tab-tech');
  await page.waitForSelector('.tf-btn[data-tf="week"]', { state: 'visible', timeout: SLOW });
  await page.click('.tf-btn[data-tf="week"]');
  await page.waitForFunction(
    (prev) => {
      const g = document.getElementById('priceChart').__geom;
      const c = (g && (g.full || g.series)) || [];
      return c.length > 2 && c.length !== prev;
    },
    day.n,
    { timeout: SLOW }
  );
  const week = await geom();
  console.log('    週線 ' + week.n + ' 根 · ' + week.first + ' → ' + week.last + ' · ' + span(week) + ' 天');
  console.log('    狀態：' + (week.status || '（空）'));
  ok(week.n === 120, '畫出 120 根週線（實得 ' + week.n + '）');
  ok(span(week) > 700, '週線跨度兩年以上（' + span(week) + ' 天）');
  ok(week.last === day.last, '週線最後一根與日線同日（' + week.last + '）');
  ok(/週線/.test(week.status), '狀態列說明現在是週線');

  await page.click('.tf-btn[data-tf="day"]');
  await page.waitForFunction(
    (prev) => {
      const g = document.getElementById('priceChart').__geom;
      const c = (g && (g.full || g.series)) || [];
      return c.length > 2 && c.length !== prev;
    },
    week.n,
    { timeout: SLOW }
  );
  const back = await geom();
  ok(back.n === day.n, '切回日線根數一致（' + back.n + '）');

  console.log('\n=== 4. 環境溫度計端點 ===');
  const th = await page.evaluate(() => fetch('/api/market-thermometer').then((r) => r.json()));
  console.log(
    '    tone=' + th.tone + ' label=' + th.label
    + ' 順風=' + th.tailwindCount + ' 逆風=' + th.headwindCount
    + ' riskPct=' + th.riskPct + ' cached=' + th.cached
  );
  ok(th.ok === true, '端點回應 ok');
  /*
   * 因子數不再寫死。
   *
   * 原本鎖 length === 3，但後來加了第 4 個因子（指數共振 confluence，
   * 見 closeout「移除跨市場共振頁，指數互動 K 線圖改掛首頁」）。
   * 寫死 3 的後果是：真的少了一個因子時，測試紅；但紅的理由會是
   * 「多了一個因子」——兩個方向共用同一個紅燈，於是所有人都開始
   * 忽略它。這裡改驗「有關鍵因子且每個都有狀態」——
   * 少一個會紅，多一個不會誤報，而新增的因子也自動納入檢查。
   */
  const thKeys = (th.factors || []).map((f) => f.key);
  ok(
    Array.isArray(th.factors) && th.factors.length >= 3 &&
      ['trend', 'credit', 'vol'].every((k) => thKeys.includes(k)),
    '核心三因子齊備（實得 ' + th.factors.length + ' 項：' + thKeys.join(',') + '）',
  );
  ok(
    (th.factors || []).every((f) => f && f.state && f.label),
    '每個因子都有狀態與名稱',
  );
  ok(th.riskPct != null, '有 riskPct（' + th.riskPct + '）');
  /*
   * 溫度計的設計約束：三因子各自陳述，不合成單一分數。
   * 所以 summary 不該出現「N/100」這種型別的東西——那會把
   * 「為什麼現在是逆風」變成無法追問的單一數字。
   */
  ok(!/\d+\s*\/\s*100/.test(th.summary || ''), 'summary 不含 /100 型總分');
  ok(th.headwindCount >= 2 ? th.riskPct === 0.5 : th.riskPct === 1,
    '風險預算與逆風數一致（逆風 ' + th.headwindCount + ' 項 → ' + th.riskPct + '%）');

  console.log('\n=== 5. 溫度計卡片（桌面）===');
  await page.goto(BASE + '/#/screen', { waitUntil: 'domcontentloaded', timeout: SLOW });
  /*
   * 等「真的有高度」，不是只等 !hidden。
   *
   * 第一版寫 `return w && !w.hidden`，量到的三列都是 0px ——
   * 因為 renderThermo 先把 thermoWrap.hidden 設成 false，而外層
   * #screenResult 的 hidden 要到同一個 render 流程稍後才解除。
   * waitForFunction 可以在這兩個動作之間取樣，於是父層仍是
   * display:none、子元素高度當然是 0。
   *
   * 這是探測條件太寬鬆，不是產品缺陷。改成等幾何——和
   * tests/e2e-timeframe.cjs 同一個原則：旗標可以領先於現實，幾何不行。
   */
  await page.waitForFunction(
    () => {
      const rows = document.querySelectorAll('.thermo-row');
      if (rows.length < 3) return false;
      return Array.prototype.every.call(rows, (r) => r.getBoundingClientRect().height > 0);
    },
    { timeout: SLOW }
  );
  const card = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.thermo-row')).map((r) => ({
      label: (r.querySelector('.thermo-label') || {}).textContent || '',
      state: (r.querySelector('.thermo-state') || {}).textContent || '',
      val: (r.querySelector('.thermo-val') || {}).textContent || '',
      h: Math.round(r.getBoundingClientRect().height),
    }));
    return {
      pill: (document.getElementById('thermoPill') || {}).textContent || '',
      sub: (document.getElementById('thermoSub') || {}).textContent || '',
      hint: (document.getElementById('thermoHint') || {}).textContent || '',
      rows,
    };
  });
  console.log('    徽章：' + card.pill + ' ｜ ' + card.sub);
  card.rows.forEach((r) => {
    console.log('    · ' + r.label + ' | ' + r.val + ' | ' + r.state + ' | ' + r.h + 'px');
  });
  console.log('    底線：' + card.hint);
  ok(card.pill.length > 0, '徽章有文字（' + card.pill + '）');
  /*
   * 列數不再寫死 3。
   *
   * 第 4 個因子（指數共振）上線後，寫死 3 會變成「多做一個因子就紅」。
   * 改驗「至少三列，且每一列都畫出來了」——少畫、漏畫照樣抓得到，
   * 而因子變多時測試不會擋路。
   */
  ok(card.rows.length >= 3, '至少三列因子（實得 ' + card.rows.length + '）');
  ok(card.rows.every((r) => r.state.length > 0), '每列都有狀態文字');
  ok(card.rows.every((r) => r.label.length > 0), '每列都有因子名稱');
  ok(card.rows.every((r) => r.h > 0 && r.h < 100), '每列高度合理（<100px）');
  ok(!/無法判定/.test(card.pill), '資料可用時不該顯示「無法判定」');

  console.log('\n=== 6. 溫度計卡片（手機 390px）===');
  const mob = await ctx.newPage();
  await mob.setViewportSize({ width: 390, height: 844 });
  await mob.goto(BASE + '/#/screen', { waitUntil: 'domcontentloaded', timeout: SLOW });
  await mob.waitForFunction(
    () => {
      const rows = document.querySelectorAll('.thermo-row');
      if (rows.length < 3) return false;
      return Array.prototype.every.call(rows, (r) => r.getBoundingClientRect().height > 0);
    },
    { timeout: SLOW }
  );
  const m = await mob.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('.thermo-row'));
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      heights: rows.map((r) => Math.round(r.getBoundingClientRect().height)),
      tops: rows.map((r) => Math.round(r.getBoundingClientRect().top)),
    };
  });
  console.log('    列高 ' + m.heights.join('/') + ' px · 水平溢出 ' + m.overflow);
  ok(!m.overflow, '手機版無水平溢出');
  ok(m.heights.every((h) => h > 0 && h < 110), '手機版列高合理（<110px）');
  ok(
    m.tops.every((t, i) => i === 0 || t >= m.tops[i - 1] + m.heights[i - 1] - 1),
    '各列不重疊'
  );

  console.log('\n=== 7. 見底品質欄（選股頁端到端）===');
  /*
   * 這一節存在的理由是一個反覆出現的缺陷類型：**算好 ≠ 搬到名單上**。
   *
   * 這個專案已經踩過三次同樣的坑 —— targetSource 算了沒接到欄位、
   * vcp badge 算了沒掛到 row、signal-bundle 的 peaks 沒派生出來。
   * 三次都是後端完全正確、測試全綠、API 單獨打也有值，只有畫面上沒有。
   *
   * 所以這裡刻意走完整條路：真實 UI 勾選 → 真實 /api/screen → 真實 DOM。
   * 三段任何一段斷掉都會被抓到。
   *
   * 斷言用「結構」不用「檔數」：合格檔數隨行情在 0–80 之間變動，
   * 寫死數字等於每天晚上紅一次。
   */
  await page.goto(BASE + '/#/screen', { waitUntil: 'domcontentloaded', timeout: SLOW });
  const tqDom = await page.evaluate(() => ({
    th: !!document.querySelector('th[data-sort="troughScore"]'),
    cb: !!document.getElementById('fTrough'),
    min: !!document.getElementById('fTroughMin'),
  }));
  ok(tqDom.th, '表頭有「見底」欄（data-sort=troughScore）');
  ok(tqDom.cb && tqDom.min, '篩選表單有 #fTrough 與 #fTroughMin');

  /* 放寬其他條件，避免「只有 1 列」讓後面的結構斷言取樣太少 */
  await page.evaluate(() => {
    const set = (id, v) => {
      const e = document.getElementById(id);
      if (!e) return;
      e.value = v;
      e.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('fMinScore', '0');
    set('fMaxDistAtr', '50');
    set('fMaxAtrPct', '100');
    set('fMinPrice', '0');
    set('fLimit', '20');
    const cb = document.getElementById('fTrough');
    if (cb && !cb.checked) cb.click();
    set('fTroughMin', '0');
  });

  const tqResp = page.waitForResponse((r) => r.url().includes('/api/screen'), { timeout: SLOW });
  await page.evaluate(() => {
    document.getElementById('screenBody').innerHTML = '';
    document.getElementById('screenBtn').click();
  });
  const resp = await tqResp;
  /*
   * 這裡必須確認參數真的送出門了。
   * 只驗畫面會漏掉「前端忘了把開關帶進 query」——那種情況畫面仍然
   * 有徽章（後端不限開關也算分），但篩選其實沒生效。
   */
  const qs = new URL(resp.url()).searchParams;
  console.log('    ' + (resp.url().split('?')[1] || '').slice(0, 150));
  ok(qs.get('requireTroughQuality') === '1', 'query 有帶 requireTroughQuality=1');

  const tqApi = await resp.json().catch(() => null);
  const apiRows = (tqApi && tqApi.rows) || [];
  console.log('    API 回 ' + apiRows.length + ' 列');
  ok(tqApi && tqApi.ok === true, 'API 回應 ok');
  ok(
    apiRows.length === 0 || apiRows.every((r) => r.troughQualified === true),
    '開了硬性開關後，回傳的每一列都必須 troughQualified=true'
  );
  ok(
    apiRows.length === 0 || apiRows.every((r) => typeof r.troughScore === 'number'),
    '每列都有數值型 troughScore'
  );

  await page.waitForFunction(
    () => document.querySelectorAll('.troughbadge').length > 0,
    { timeout: SLOW }
  ).catch(() => {});
  const tqView = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#screenBody tr'));
    const cells = rows.map((tr) => tr.querySelector('.trough-cell')).filter(Boolean);
    const badges = Array.from(document.querySelectorAll('#screenBody .troughbadge'));
    const body = (document.getElementById('screenBody') || {}).innerText || '';
    return {
      rows: rows.length,
      cells: cells.length,
      empty: document.querySelectorAll('#screenBody .trough-empty').length,
      badges: badges.length,
      texts: badges.slice(0, 6).map((b) => b.textContent.trim()),
      classes: badges.slice(0, 6).map((b) => b.className),
      withAgo: document.querySelectorAll('#screenBody .trough-ago').length,
      withCt: document.querySelectorAll('#screenBody .trough-ct').length,
      withAbove: document.querySelectorAll('#screenBody .trough-above').length,
      /* [object Object] 漏到畫面上，是「物件寫進 innerHTML」的典型症狀 */
      leak: body.indexOf('[object Object]') >= 0,
    };
  });
  console.log('    DOM：列 ' + tqView.rows + ' · 見底格 ' + tqView.cells
    + ' · 徽章 ' + tqView.badges + ' · 距N根 ' + tqView.withAgo
    + ' · 振幅 ' + tqView.withCt + ' · 距底 ' + tqView.withAbove);
  if (tqView.texts.length) console.log('    徽章：' + tqView.texts.join(' / '));

  ok(tqView.cells === tqView.rows, '每一列都渲染了見底格（' + tqView.cells + '/' + tqView.rows + '）');
  ok(tqView.badges > 0, '至少一個徽章有渲染（實得 ' + tqView.badges + '）');
  ok(tqView.empty === 0, '沒有「—」佔位（開了開關就不該有空格）');
  ok(!tqView.leak, '畫面上沒有 [object Object] 漏出');
  ok(
    tqView.classes.every((c) => /is-(strong|good|fair)/.test(c)),
    '每個徽章都有分級樣式（is-strong / is-good / is-fair）'
  );
  /*
   * 三個附屬片段是分開的判斷：任何一個忘了接，都會讓整格退化成
   * 只有分數——看起來「有東西」，但使用者拿不到「還來不來得及」。
   */
  ok(tqView.withAgo > 0, '有「距 N 根」時效文字');
  ok(tqView.withCt > 0, '有「振幅 A% → B%」收斂文字');
  ok(tqView.withAbove > 0, '有「高於底 +N%」距離文字');

  console.log('\n=== 8. Console 乾淨度 ===');
  /* 冷啟動／離線重試期間的網路錯誤是預期行為（wake.js 自己接住） */
  const real = errs.filter((e) => !/Failed to load resource|ERR_INTERNET|net::/i.test(e));
  real.slice(0, 6).forEach((e) => console.log('    ! ' + e.slice(0, 160)));
  ok(real.length === 0, '沒有 JS 例外或 console error（' + real.length + ' 筆）');

  await browser.close();

  console.log('\n' + '─'.repeat(58));
  console.log('線上煙霧測試： ' + pass + ' / ' + (pass + fail) + ' 通過');
  if (fail) {
    console.log('有 ' + fail + ' 項失敗。');
    process.exitCode = 1;
  } else {
    console.log('全部通過。');
  }
})().catch((e) => {
  console.error('\n✗ 煙霧測試中斷：' + e.message);
  process.exit(1);
});
