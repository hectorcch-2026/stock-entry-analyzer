'use strict';

/**
 * Phase 3 E2E：冷啟動緩衝（SWR 快取 + 喚醒提示）
 * ================================================================
 *
 * 這些測試跑在真實瀏覽器裡，因為要驗的東西全都是「瀏覽器行為」：
 *   · localStorage 到底有沒有被寫進去
 *   · 第二次查同一檔時，畫面有沒有立刻出現東西
 *   · health 卡住時，狀態燈與提示條有沒有在 2 秒內反應
 *
 * 用單元測試模擬 localStorage 會測不到最重要的事：
 * 真實的 quota 行為、真實的 fetch 逾時、真實的 DOM 時序。
 */

const { chromium } = require('playwright');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5301';
const ROOT = path.resolve(__dirname, '..');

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

/*
 * ── 為什麼用真實快照而不是手寫 fixture ──────────────────────
 *
 * 這裡原本手寫了一份「最小可用」的 /api/analyze 回應，結果 C 段
 * 三條全掛：快取提示不出現。
 *
 * 原因不是快取壞了，是那份 fixture 太薄——`render()` 會讀
 * `levels.range252`、`buyZone.overlapCount`、`probabilities.confidence`、
 * `snapshot.mas`、`backtest.horizons`、`series.daily` 等十幾個
 * 嵌套欄位，手寫版缺一半，於是 render 當場拋錯。
 *
 * 而 analyze() 的快取分支有 try/catch，失敗時會**靜默刪掉快取**
 * （那是正確的產品行為：舊格式不該把整頁卡死）。於是症狀是
 * 「快取看起來完全沒生效」，而真正的原因藏在一個被吞掉的例外裡。
 *
 * 教訓：E2E 的 fixture 必須與真實回應同構。用真實快照最省事，
 * 也讓「render 需要哪些欄位」這件事由資料自己擔保。
 */
const REAL_SNAPSHOT = require('./fixtures/analyze-aapl.json');

/** 以真實快照為底，只改標的名稱——形狀完全不動 */
function buildAnalyzeFixture(symbol) {
  const d = JSON.parse(JSON.stringify(REAL_SNAPSHOT));
  const sym = String(symbol || 'TESTX').toUpperCase();
  d.meta.symbol = sym;
  d.meta.name = sym + ' Inc.';
  d.meta.shortName = sym;
  return d;
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1360, height: 1000 },
    serviceWorkers: 'block',   // SW 的 fetch 會繞過 page.route
  });
  const page = await context.newPage();

  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

  let analyzeCalls = 0;
  /** 'fast' | 'slow' | 'fail' */
  let analyzeMode = 'fast';
  /** health 的行為：'ok' | 'hang' */
  let healthMode = 'ok';

  /* 單一萬用路由（Playwright 後註冊者優先，不能拆成兩支） */
  await page.route('**/api/**', async (route) => {
    const u = route.request().url();

    if (/\/api\/analyze(\?|$)/.test(u)) {
      analyzeCalls += 1;
      const m = /symbol=([^&]+)/.exec(u);
      const sym = m ? decodeURIComponent(m[1]) : 'TESTX';
      if (analyzeMode === 'fail') {
        return route.fulfill({
          status: 502, contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: { code: 'UPSTREAM', message: '模擬上游失敗' } }),
        });
      }
      if (analyzeMode === 'slow') {
        await new Promise((r) => setTimeout(r, 4000));
      }
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(buildAnalyzeFixture(sym.toUpperCase(), 100)),
      });
    }

    if (/\/api\/health/.test(u)) {
      if (healthMode === 'hang') {
        /* 故意不回，讓前端進入等待 → 觸發喚醒提示。
           12 秒後才放行，足以跨過 2 秒門檻但又不會讓測試太久。 */
        await new Promise((r) => setTimeout(r, 12000));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, uptimeSec: 3 }) });
      }
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, uptimeSec: 120 }),
      });
    }

    /* 其他端點一律回空成功，避免 404 雜訊 */
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });

  try {
    /* ══════════════ A. 模組載入 ══════════════ */
    console.log('\nA. 模組載入');
    await page.goto(BASE + '/?symbol=TESTX', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3500);

    const mods = await page.evaluate(() => ({
      swr: !!(window.SA && SA.swr),
      wake: !!(window.SA && SA.wake),
      swrAvail: !!(window.SA && SA.swr && SA.swr.available),
      hasPut: typeof (window.SA && SA.swr && SA.swr.put) === 'function',
      hasGet: typeof (window.SA && SA.swr && SA.swr.get) === 'function',
      hasStart: typeof (window.SA && SA.wake && SA.wake.start) === 'function',
      cacheHintEl: !!document.getElementById('cacheHint'),
      wakeBannerEl: !!document.getElementById('wakeBanner'),
    }));
    ok(mods.swr, 'swr.js 已載入並掛上 SA.swr');
    ok(mods.wake, 'wake.js 已載入並掛上 SA.wake');
    ok(mods.swrAvail, 'localStorage 可用（測試環境應可用）');
    ok(mods.hasPut && mods.hasGet, 'swr 的 put/get 已暴露');
    ok(mods.hasStart, 'wake.start 已暴露');
    ok(mods.cacheHintEl, '#cacheHint 存在於 DOM');
    ok(mods.wakeBannerEl, '#wakeBanner 存在於 DOM');

    /* ══════════════ B. 第一次查詢：寫入快取 ══════════════ */
    console.log('\nB. 第一次查詢寫入快取');
    await page.evaluate(() => { window.SA.swr.clear(); });
    analyzeCalls = 0;

    await page.fill('#symbolInput', 'TESTX');
    await page.click('#searchBtn');
    await page.waitForTimeout(2500);

    const afterFirst = await page.evaluate(() => {
      const st = window.SA.swr.stats();
      return { count: st.count, keys: st.keys, bytes: st.bytes };
    });
    ok(analyzeCalls >= 1, '第一次查詢有發出 /api/analyze', `calls=${analyzeCalls}`);
    ok(afterFirst.count === 1, '快取寫入 1 筆', `count=${afterFirst.count} keys=${afterFirst.keys.join(',')}`);
    ok(afterFirst.keys.some((k) => /analyze:TESTX/.test(k)), '快取 key 含 analyze:TESTX', afterFirst.keys.join(','));
    ok(afterFirst.bytes > 1000, '快取內容有實質大小', bytes1(afterFirst.bytes));

    function bytes1(b) { return `${Math.round(b / 1024)} KB`; }

    /* ══════════════ C. 第二次查詢：先出快取 ══════════════ */
    console.log('\nC. 第二次查詢 SSE：先渲染快取');

    /* 把 analyze 改慢，這樣如果沒有快取，畫面會空 4 秒 */
    analyzeMode = 'slow';
    analyzeCalls = 0;

    await page.fill('#symbolInput', 'TESTX');
    await page.click('#searchBtn');

    /* 只等 600ms —— 遠短於 4 秒的請求時間。
       若快取有效，這時候畫面上應該已經有結果了。 */
    await page.waitForTimeout(600);

    const duringSlow = await page.evaluate(() => {
      var hint = document.getElementById('cacheHint');
      var result = document.getElementById('result');
      var price = document.querySelector('[data-k="price"], .price-big, .hd-price');
      return {
        hintShown: !!(hint && !hint.hidden),
        hintText: hint ? hint.textContent : '',
        resultVisible: !!(result && !result.hidden),
        hasPrice: !!price,
      };
    });
    ok(duringSlow.hintShown, '請求尚未返回時就顯示了快取提示');
    ok(/快取於/.test(duringSlow.hintText), '提示文字含「快取於 X 分鐘前」', duringSlow.hintText.slice(0, 60));
    ok(/正在同步/.test(duringSlow.hintText), '提示說明正在同步最新行情');
    ok(duringSlow.resultVisible, '結果區已顯示（不是空白等待）');

    /* 等真正的請求回來 */
    await page.waitForTimeout(4500);
    const afterSlow = await page.evaluate(() => {
      var hint = document.getElementById('cacheHint');
      return { hintShown: !!(hint && !hint.hidden) };
    });
    ok(!afterSlow.hintShown, '新資料到達後快取提示自動收起');
    ok(analyzeCalls >= 1, '背景確實仍發了請求（SWR 的 R）', `calls=${analyzeCalls}`);

    analyzeMode = 'fast';

    /* ══════════════ D. 官能度上限與淘汰 ══════════════ */
    console.log('\nD. 容量上限與 LRU 淘汰');

    const evict = await page.evaluate(() => {
      window.SA.swr.clear();
      /* 塞 14 筆（上限 10），每筆帶一個小 payload */
      for (var i = 0; i < 14; i++) {
        window.SA.swr.put('analyze:T' + i, { ok: true, marker: i, meta: { symbol: 'T' + i } });
      }
      var st = window.SA.swr.stats();
      /* 最新的那筆必須還在 */
      var newest = window.SA.swr.get('analyze:T13');
      var oldest = window.SA.swr.get('analyze:T0');
      return {
        count: st.count, max: st.max,
        newestAlive: !!newest,
        oldestAlive: !!oldest,
        keys: st.keys,
      };
    });
    ok(evict.count <= evict.max, `快取數量不超過上限（${evict.count} <= ${evict.max}）`);
    ok(evict.newestAlive, '最新寫入的那筆沒有被誤刪');
    ok(!evict.oldestAlive, '最舊的那筆已被淘汰（LRU 生效）');

    /* ══════════════ E. 過期資料不採用 ══════════════ */
    console.log('\nE. 過期快取不採用');

    const expired = await page.evaluate(() => {
      window.SA.swr.clear();
      /* 直接偽造一筆「7 小時前」的快取 */
      var key = 'analyze:OLDX';
      var entry = { v: 1, at: Date.now() - 7 * 3600 * 1000, data: { ok: true, meta: { symbol: 'OLDX' } }, meta: null };
      window.localStorage.setItem('sa.swr.' + key, JSON.stringify(entry));
      /* 6 小時上限 → 應標記 stale */
      var r = window.SA.swr.get(key, 6 * 3600 * 1000);
      /* 不設上限 → 不 stale */
      var r2 = window.SA.swr.get(key);
      return { stale: r ? r.stale : null, ageMin: r ? r.ageMin : null, noLimitStale: r2 ? r2.stale : null };
    });
    ok(expired.stale === true, '超過 6 小時的快取被標記為 stale');
    ok(expired.ageMin >= 400, `年齡計算正確（${expired.ageMin} 分鐘）`);
    ok(expired.noLimitStale === false, '不設上限時不標記 stale（呼叫端可自行決定）');

    /* ══════════════ F. 冷啟動喚醒提示 ══════════════ */
    console.log('\nF. 冷啟動喚醒提示');

    healthMode = 'hang';
    await page.evaluate(() => { window.SA.swr.clear(); });

    /* 重新載入，讓 wake.start() 重新跑一次 */
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

    /* 2 秒門檻 + 一點餘裕 */
    await page.waitForTimeout(3000);

    const waking = await page.evaluate(() => {
      var b = document.getElementById('wakeBanner');
      var t = document.getElementById('wakeText');
      var dot = document.getElementById('statusDot');
      return {
        bannerShown: !!(b && !b.hidden),
        text: t ? t.textContent : '',
        dotClass: dot ? dot.className : '',
        statusText: (document.getElementById('statusText') || {}).textContent || '',
        state: window.SA.wake.state.status,
      };
    });
    ok(waking.bannerShown, 'health 卡住時顯示喚醒提示條');
    ok(/正在從休眠中喚醒/.test(waking.text), '提示文字說明「正在從休眠中喚醒」', waking.text.slice(0, 70));
    ok(/20.?30/.test(waking.text), '提示給出預期等待時間（20–30 秒）');
    ok(/warn/.test(waking.dotClass), '狀態燈轉為琥珀（warn）', waking.dotClass);
    ok(waking.state === 'waking', `wake 狀態為 waking（實得 ${waking.state}）`);

    /* 等 health 終於回應（12 秒後放行） */
    await page.waitForTimeout(11000);
    const woke = await page.evaluate(() => {
      var b = document.getElementById('wakeBanner');
      var dot = document.getElementById('statusDot');
      return {
        bannerShown: !!(b && !b.hidden),
        dotClass: dot ? dot.className : '',
        state: window.SA.wake.state.status,
        wasCold: window.SA.wake.state.wasCold,
      };
    });
    ok(!woke.bannerShown, '喚醒成功後提示條自動收起');
    ok(/ok/.test(woke.dotClass), '狀態燈轉回綠燈', woke.dotClass);
    ok(woke.state === 'ready', `wake 狀態為 ready（實得 ${woke.state}）`);
    ok(woke.wasCold === true, '記錄了「這次經歷過冷啟動」的事實');

    healthMode = 'ok';

    /* ══════════════ G. 快取失效不影響功能 ══════════════ */
    console.log('\nG. 快取壞掉時仍能正常查詢');

    await page.goto(BASE + '/?symbol=TESTX', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.SA && window.SA.swr), { timeout: 30000 });
    await page.waitForTimeout(2500);

    const corrupt = await page.evaluate(() => {
      /* 塞一筆壞掉的 JSON，模擬被截斷的快取 */
      window.localStorage.setItem('sa.swr.analyze:BROKEN', '{not valid json');
      var r = window.SA.swr.get('analyze:BROKEN');
      return { got: r, cleaned: window.localStorage.getItem('sa.swr.analyze:BROKEN') === null };
    });
    ok(corrupt.got === null, '壞掉的快取回 null（不拋錯）');
    ok(corrupt.cleaned, '壞掉的那筆已被自動清掉（不會每次都在同一筆上失敗）');

    analyzeCalls = 0;
    await page.fill('#symbolInput', 'BROKEN');
    await page.click('#searchBtn');
    await page.waitForTimeout(2500);
    const recovered = await page.evaluate(() => {
      var result = document.getElementById('result');
      return { visible: !!(result && !result.hidden) };
    });
    ok(analyzeCalls >= 1, '壞快取後仍發出真實請求');
    ok(recovered.visible, '壞快取不影響最終渲染');

    /* ══════════════ H. 控制台乾淨 ══════════════ */
    console.log('\nH. 控制台乾淨度');
    /* 過濾掉刻意製造的失敗（analyzeMode='fail' 沒有用到，health hang 已結束） */
    const realErrors = consoleErrors.filter((e) => {
      if (/favicon/i.test(e)) return false;
      if (/Failed to load resource.*404/i.test(e)) return false;
      return true;
    });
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
