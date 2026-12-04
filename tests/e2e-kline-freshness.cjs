'use strict';

/**
 * E2E：首頁互動 K 線圖的「資料新鮮度」
 * ================================================================
 *
 * ── 這支在防什麼（真實回報過的 bug）─────────────────────────
 *
 * 使用者回報：「互動 K 線圖和標籤數據沒有更新」。
 *
 * 追查後是三個各自獨立、但合起來造成「看起來完全正常卻在用舊
 * 資料」的缺陷：伺服器快取鍵沒帶日期、payload 把 cached 濾掉、
 * 前端 dataByIv 快取沒有期限。
 *
 * 三者都修好之後，還有一個更根本的問題：**畫面上一樣看不出資料
 * 是哪一天的**。所以這一支測試的重點不是「快取邏輯對不對」
 * （那是 cross-market.cjs 的 9b 段在管），而是
 *
 *    🔴 使用者到底能不能從畫面上看出「這資料是舊的」？
 *
 * 若這一支紅了，代表下次同樣的 bug 發生時，使用者依然只能靠
 * 肉眼比對 K 線最後一根的日期——也就是說，這個回報會再來一次。
 *
 * 執行：node tests/e2e-kline-freshness.cjs
 *      BASE_URL=http://127.0.0.1:5199 node tests/e2e-kline-freshness.cjs
 */

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5199';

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

  try {
    /* ══════════════ A. 圖表真的畫出來了 ══════════════ */
    console.log('\nA. 首頁互動圖掛載');

    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

    const mounted = await page.waitForSelector('#cmxCanvas', { timeout: 60000 })
      .then(() => true).catch(() => false);
    ok(mounted, '首頁出現 #cmxCanvas');

    const drawn = await page.waitForFunction(() => {
      const g = window.SA && window.SA.homeKline && window.SA.homeKline.geom;
      return !!g && g.n > 0;
    }, { timeout: 60000 }).then(() => true).catch(() => false);
    ok(drawn, '畫布有幾何資料（n > 0）');

    /* ══════════════ B. 副標必須寫出「資料至哪天」 ══════════════ */
    console.log('\nB. 資料日可見（治本的那一半）');

    const sub = await page.evaluate(() => {
      const el = document.getElementById('hkSub');
      return el ? el.innerHTML : '';
    });

    /*
     * 這是本測試最核心的斷言。
     *
     * 要求的是「資料至 M/D」這串字真的出現在 DOM 裡。
     * 只斷言 hkSub 有內容是不夠的：修這個 bug 之前它也有內容
     * （現價 + 漲跌 + 口徑），看起來一切正常。
     */
    ok(/資料至\s*\d{1,2}\/\d{1,2}/.test(sub),
      '副標印出「資料至 M/D」', sub.slice(0, 160));

    const chipCount = await page.evaluate(
      () => document.querySelectorAll('#hkSub .hk-fresh').length
    );
    ok(chipCount >= 1, `至少一個 .hk-fresh 標記（實得 ${chipCount}）`);

    /* 資料日的來源必須是後端真的送來的欄位，不是前端自己猜今天 */
    const payload = await page.evaluate(() => {
      const d = window.SA.homeKline.state.data;
      return d ? { dataDate: d.dataDate, dataDay: d.dataDay, cached: d.cached } : null;
    });
    ok(!!payload && /^\d{4}-\d{2}-\d{2}$/.test(payload.dataDate || ''),
      'payload 帶有 dataDate（YYYY-MM-DD）',
      payload ? String(payload.dataDate) : 'payload 為 null');
    ok(!!payload && typeof payload.cached === 'boolean',
      'payload 帶有 cached 布林值（前端「快取」標記才有依據）',
      payload ? String(payload.cached) : 'payload 為 null');

    /* ══════════════ C. 「更新」鈕存在且可強制重抓 ══════════════ */
    console.log('\nC. 手動更新入口');

    /*
     * 修這個 bug 之前，唯一的重試入口是「載入失敗」時才出現的
     * 重試鈕 —— 而這個情境恰恰是「看起來成功」。所以必須有一顆
     * 隨時可按的更新鈕。
     */
    const btn = await page.$('#hkRefresh');
    ok(!!btn, '標題列有「更新」鈕 #hkRefresh');

    if (btn) {
      const before = await page.evaluate(
        () => window.SA.homeKline.state.data && window.SA.homeKline.state.data.generatedAt
      );

      /* 先把前端快取時間戳往後推，確認按鈕走的是「強制」路徑 */
      await page.evaluate(() => {
        const s = window.SA.homeKline.state;
        Object.keys(s.dataAtByIv).forEach((k) => { s.dataAtByIv[k] = Date.now(); });
      });

      await page.click('#hkRefresh');

      /*
       * generatedAt 是伺服器產生快照的時間。帶 refresh=1 時
       * readDashboard 會繞過伺服器快取、真的重算，所以它必須變。
       */
      const changed = await page.waitForFunction((prev) => {
        const d = window.SA.homeKline.state.data;
        return !!d && d.generatedAt && d.generatedAt !== prev;
      }, before, { timeout: 45000 }).then(() => true).catch(() => false);
      ok(changed, '按下更新後 generatedAt 真的變了（兩層快取都被繞過）');

      const stillBusy = await page.evaluate(() => {
        const b = document.getElementById('hkRefresh');
        return b ? { disabled: b.disabled, busy: b.classList.contains('is-busy') } : null;
      });
      ok(!!stillBusy && !stillBusy.disabled && !stillBusy.busy,
        '更新完成後按鈕解除鎖定（不會卡在 loading 狀態）',
        JSON.stringify(stillBusy));
    }

    /* ══════════════ D. 快取命中時看得出來 ══════════════ */
    console.log('\nD. 快取狀態可見');

    /*
     * 剛按過更新（資料是全新的），此時不該出現快取標記。
     * 再切一次週期、切回來 —— 伺服器端會命中 10 分鐘快取，
     * payload.cached 應變成 true，副標應多一個 is-cache 標記。
     */
    const cachedShown = await page.evaluate(async () => {
      /*
       * 直接打 API 兩次，第二次必命中伺服器快取（同一組
       * range|interval 且在同一天）。這比操作 UI 穩定，
       * 也仍然驗的是真實端點。
       */
      const url = '/api/confluence/ohlc?interval=1d&range=1y';
      const a = await fetch(url).then((r) => r.json());
      const b = await fetch(url).then((r) => r.json());
      return {
        first: a.cached,
        second: b.cached,
        age: b.cacheAgeMs,
        sameGen: a.generatedAt === b.generatedAt,
      };
    });
    ok(cachedShown.second === true, '第二次請求標示為快取',
      JSON.stringify(cachedShown));
    ok(Number.isFinite(cachedShown.age) && cachedShown.age >= 0,
      `cacheAgeMs 有值（實得 ${cachedShown.age}）`);

    /* ══════════════ E. 沒有 JS 例外 ══════════════ */
    console.log('\nE. 控制台乾淨度');

    const relevant = pageErrors.filter((e) => (
      /index-kline|homeKline|cmxCanvas|hk-/.test(e)
      || /is not a function/.test(e)
      || /Cannot read propert/.test(e)
    ));
    ok(relevant.length === 0, '沒有與指數圖相關的 JS 例外',
      relevant.slice(0, 3).join(' | ') || '無');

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
