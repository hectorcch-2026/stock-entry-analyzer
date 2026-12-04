'use strict';

/**
 * E2E：環境溫度計的前端呈現
 * ================================================================
 *
 * ── 這個測試在防什麼 ────────────────────────────────────────
 *
 * 溫度計的後端已經有 42 條單元測試（market-thermometer-unit.cjs），
 * 但它們驗的是「算得對不對」。這裡驗的是完全另一回事：
 *
 *   ① 資料到底有沒有出現在畫面上（後端算對但前端沒接，等於沒做）
 *   ② 三個因子是否逐條列出（合成一句話就失去了可驗證性）
 *   ③ 原始值與門檻是否可見（這是「不合成單一分數」契約的落地）
 *   ④ 手機版是否還讀得懂（五欄在 375px 會擠爛）
 *
 * ── 為什麼要攔截 /api/market-thermometer 而不是打真的 ─────────
 *
 * 真實端點會去打 FRED 與 Yahoo，慢且不穩定；而且它的數值每天變，
 * 沒辦法寫死斷言（「利差應該是 3.60」明天就不是了）。
 *
 * 但**也不能全部造假**：若 fixture 的欄位名與真實回應不一致，
 * 測試會綠，線上會空白。所以 fixture 直接從真實回應的形狀抄過來，
 * 並在註解標明來源。
 *
 * ── 為什麼一定要 block service worker ────────────────────────
 * SW 的 fetch 會繞過 page.route()。不 block 就會打到真伺服器，
 * 拿到真資料，於是「攔截成功」這個前提根本不成立。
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

/* ────────────────────────────────────────────────────────
   fixture：形狀照抄 2026-12-02 的真實回應
   ────────────────────────────────────────────────────────
   刻意選「兩個逆風」的情境，因為那是這個功能存在的理由：
   順風時所有因子都一樣，測不出「逐條列出」的價值。
   ──────────────────────────────────────────────────────── */
const THERMO_HEADWIND = {
  ok: true,
  available: true,
  temperature: 'cold',
  label: '逆風',
  tone: 'bad',
  riskPct: 0.5,
  riskMultiplier: 0.5,
  headwindCount: 2,
  tailwindCount: 1,
  neutralCount: 0,
  availableCount: 3,
  factors: [
    {
      key: 'trend',
      label: '標普 500 相對 200 日均線',
      state: 'headwind',
      vote: 1,
      value: -4.2,
      detail: '指數 700.00，200 日均線 730.70（低於 4.2%），均線斜率 -1.10%／20 日',
      regime: 'bear',
      regimeLabel: '空頭',
      ma200: 730.7,
      ma200Slope: -0.011,
      bars: 501,
    },
    {
      key: 'credit',
      label: '高收益債利差',
      state: 'headwind',
      vote: 1,
      value: 5.82,
      percentile: 88.4,
      asOf: '2026-11-30',
      detail: '5.82pp，偏寬（高於 5.5pp），百分位 88',
      thresholds: { tight: 3.5, normal: 4.5, wide: 5.5, stress: 7 },
      triggeredBy: 'level',
    },
    {
      key: 'vol',
      label: 'VIX 波動率',
      state: 'tailwind',
      vote: 0,
      value: 14.2,
      asOf: '2026-11-30',
      detail: '14.20，平靜',
      thresholds: { calm: 15, normal: 20, elevated: 25, fear: 30 },
    },
  ],
  conflicts: [
    { key: 'vol', note: 'VIX 仍在低位，與信用市場的壓力訊號不一致' },
  ],
  summary: '兩個因子轉為逆風（標普 500 相對 200 日均線、高收益債利差），風險預算由 1% 降至 0.5%',
  action: 'halve',
  rule: '逆風因子達 2 個（含）以上時，單筆風險由 1% 降至 0.5%',
  benchmark: 'SPY',
  generatedAt: '2026-12-02T04:51:36.552Z',
  elapsedMs: 163,
  sources: { trend: 'SPY 日線 501 根', credit: 'FRED BAMLH0A0HYM2', vol: 'FRED VIXCLS' },
  cached: false,
};

/** 三個因子都不可用的極端情境 */
const THERMO_UNAVAILABLE = {
  ok: true,
  available: false,
  temperature: 'unknown',
  label: '無法判定',
  tone: 'muted',
  riskPct: 1,
  riskMultiplier: 1,
  headwindCount: 0,
  tailwindCount: 0,
  neutralCount: 0,
  availableCount: 0,
  factors: [],
  conflicts: [],
  summary: '三項指標皆無法取得，本次不調整風險預算',
  action: 'none',
  benchmark: 'SPY',
};

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    serviceWorkers: 'block',
  });
  const page = await context.newPage();

  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push('pageerror: ' + e.message));

  /** 'headwind' | 'unavailable' | 'fail' */
  let thermoMode = 'headwind';
  let thermoCalls = 0;

  await page.route('**/api/**', async (route) => {
    const u = route.request().url();

    if (/\/api\/market-thermometer/.test(u)) {
      thermoCalls += 1;
      if (thermoMode === 'fail') {
        return route.fulfill({
          status: 500, contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: { code: 'UPSTREAM', message: '模擬上游失敗' } }),
        });
      }
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify(thermoMode === 'unavailable' ? THERMO_UNAVAILABLE : THERMO_HEADWIND),
      });
    }

    /* 篩選與其他端點：回一個空但合法的最小結果，讓頁面不報錯 */
    if (/\/api\/screen(\?|$)/.test(u)) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          ok: true, rows: [], picks: [],
          stats: {
            pool: 0, requestedPool: 0, checked: 0, analyzed: 0, passed: 0,
            returned: 0, picked: 0, excluded: 0, failed: 0,
          },
        }),
      });
    }
    if (/\/api\/picks/.test(u)) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, rows: [], stats: {} }),
      });
    }
    if (/\/api\/screen\/meta/.test(u)) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          pool: { total: 0, chinaAdr: { included: false, count: 0 } },
          defaults: {},
        }),
      });
    }
    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  try {
    /* ══════════════ A. 模組與 DOM 就緒 ══════════════ */
    console.log('\nA. 模組與 DOM 就緒');
    await page.goto(BASE + '/#/screen', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => Boolean(window.SA && window.SA.thermo && SA.thermo.state && SA.thermo.state.attempted),
      { timeout: 30000 }
    ).catch(() => {});
    await page.waitForTimeout(500);

    const ready = await page.evaluate(() => ({
      hasSA: !!(window.SA && SA.thermo),
      hasLoad: typeof (window.SA && SA.thermo && SA.thermo.load) === 'function',
      hasData: typeof (window.SA && SA.thermo && SA.thermo.data) === 'function',
      wrapEl: !!document.getElementById('thermoWrap'),
      pillEl: !!document.getElementById('thermoPill'),
      factorsEl: !!document.getElementById('thermoFactors'),
      hintEl: !!document.getElementById('thermoHint'),
    }));
    ok(ready.hasSA, 'SA.thermo 已掛上');
    ok(ready.hasLoad && ready.hasData, 'SA.thermo 暴露 load / data');
    ok(ready.wrapEl && ready.pillEl && ready.factorsEl && ready.hintEl,
      '溫度計的四個 DOM 節點都存在');
    ok(thermoCalls >= 1, '進入選股頁時確實打過 /api/market-thermometer', `calls=${thermoCalls}`);

    /* ══════════════ B. 逆風情境：三因子逐條列出 ══════════════ */
    console.log('\nB. 逆風情境的呈現');

    const shown = await page.evaluate(() => {
      const wrap = document.getElementById('thermoWrap');
      const rows = Array.from(document.querySelectorAll('.thermo-row'));
      return {
        visible: wrap ? !wrap.hidden : false,
        pillText: (document.getElementById('thermoPill') || {}).textContent,
        pillClass: (document.getElementById('thermoPill') || {}).className,
        sub: (document.getElementById('thermoSub') || {}).textContent,
        summary: (document.getElementById('thermoSummary') || {}).textContent,
        rowCount: rows.length,
        rows: rows.map((x) => ({
          label: x.querySelector('.thermo-label').textContent,
          val: x.querySelector('.thermo-val').textContent,
          state: x.querySelector('.thermo-state').textContent,
          cls: x.className,
        })),
        hint: (document.getElementById('thermoHint') || {}).textContent,
        hintClass: (document.getElementById('thermoHint') || {}).className,
      };
    });

    ok(shown.visible, '溫度計區塊顯示出來（不是 hidden）');
    ok(shown.pillText === '逆風', `狀態膠囊顯示「逆風」（實得 ${shown.pillText}）`);
    ok(/is-bad/.test(shown.pillClass), '逆風用 is-bad（紅燈語意）', shown.pillClass);
    ok(/2 項逆風/.test(shown.sub), '副標說明有幾項逆風', shown.sub);

    ok(shown.rowCount === 3, `三個因子逐條列出（實得 ${shown.rowCount} 條）`);

    /* 逐條驗證：這是整個卡片的核心價值——可驗證性 */
    ok(shown.rows[0].label === '標普 500 相對 200 日均線', '第 1 條是趨勢', shown.rows[0].label);
    ok(shown.rows[0].state === '逆風', '趨勢標為逆風', shown.rows[0].state);
    ok(/is-headwind/.test(shown.rows[0].cls), '趨勢列帶 is-headwind', shown.rows[0].cls);
    /* 趨勢的原始值是百分比，必須帶正負號 */
    ok(shown.rows[0].val === '-4.2%', `趨勢顯示 -4.2%（實得 ${shown.rows[0].val}）`);

    ok(shown.rows[1].label === '高收益債利差', '第 2 條是信用利差');
    ok(shown.rows[1].val.indexOf('5.82') >= 0, '利差顯示原始值 5.82', shown.rows[1].val);
    /*
     * 百分位只在「有算出來」時顯示。這條鎖的是「不要顯示一個假的 0」——
     * 窄窗口時 percentile 是 null，若前端強制 toFixed 就會變成 0。
     */
    ok(/百分位\s*88/.test(shown.rows[1].val), '利差顯示百分位 88', shown.rows[1].val);

    ok(shown.rows[2].label === 'VIX 波動率', '第 3 條是 VIX');
    ok(shown.rows[2].state === '順風', 'VIX 標為順風（與另兩項相反）', shown.rows[2].state);
    ok(/is-tailwind/.test(shown.rows[2].cls), 'VIX 列帶 is-tailwind', shown.rows[2].cls);

    /* 最後一行結論必須講出「砍半」這個可執行的事實 */
    ok(/0\.5%/.test(shown.hint), '結論寫出降至 0.5%', shown.hint.slice(0, 80));
    ok(/1%/.test(shown.hint), '結論保留基準 1% 以便對照');
    ok(/is-warn/.test(shown.hintClass), '逆風達 2 項時結論用警示色', shown.hintClass);

    /* ══════════════ C. 不合成單一分數 ══════════════ */
    console.log('\nC. 契約：不顯示綜合分數');

    const noScore = await page.evaluate(() => {
      const wrap = document.getElementById('thermoWrap');
      const txt = wrap ? wrap.textContent : '';
      return {
        text: txt,
        /* 「/100」是本站分數的固定寫法，出現在這裡就代表合成了一個分數 */
        hasSlash100: /\/\s*100/.test(txt),
        /* 也不能出現「總分」「綜合評分」這類字樣 */
        hasScoreWord: /總分|綜合評分|總評分/.test(txt),
      };
    });
    ok(!noScore.hasSlash100, '未出現 /100 形式的分數', noScore.text.slice(0, 80));
    ok(!noScore.hasScoreWord, '未出現「總分／綜合評分」字樣');

    /* ══════════════ D. 全部不可用時不誤導 ══════════════ */
    console.log('\nD. 資料全部不可用時');

    thermoMode = 'unavailable';
    const reloaded = await page.evaluate(async () => {
      /* 清掉前端快取並強制重抓 */
      await window.SA.thermo.load(true);
      await new Promise((r) => setTimeout(r, 600));
      const wrap = document.getElementById('thermoWrap');
      return {
        visible: wrap ? !wrap.hidden : false,
        pillText: (document.getElementById('thermoPill') || {}).textContent,
        summary: (document.getElementById('thermoSummary') || {}).textContent,
        rows: document.querySelectorAll('.thermo-row').length,
        hint: (document.getElementById('thermoHint') || {}).textContent,
      };
    });
    /*
     * 「不知道」本身是資訊，必須顯示。若整塊藏起來，使用者會以為
     * 這個功能不存在；若顯示 0，會被誤讀成「零逆風，很安全」——
     * 那是最危險的方向（缺資料看起來像好消息）。
     */
    ok(reloaded.visible, '不可用時仍顯示區塊（不藏起來）');
    ok(reloaded.pillText === '無法判定', `膠囊寫「無法判定」（實得 ${reloaded.pillText}）`);
    ok(reloaded.rows === 0, '沒有因子時不畫空列', `rows=${reloaded.rows}`);
    ok(!/0\.5%/.test(reloaded.hint), '不可用時不得顯示「已砍半」（那會是假的）', reloaded.hint.slice(0, 80));
    /*
     * 文案契約：「本次不調整風險預算」而不是「維持 1%」。
     *
     * 差別在語意，而語意會影響行為：
     *   「維持 1%」→ 使用者讀成「溫度計評估過了，結論是 1%」
     *   「本次不調整」→ 誠實承認這一層沒有貢獻，決策請看別處
     *
     * 缺資料時我們**沒有**任何依據說 1% 是對的，所以不能假裝有。
     */
    ok(/不調整風險預算/.test(reloaded.hint),
      '不可用時明說「不調整風險預算」（不假裝評估過）', reloaded.hint.slice(0, 80));
    ok(!/建議單筆風險/.test(reloaded.hint),
      '不可用時不得給出具體的建議風險 %（那會是憑空的）', reloaded.hint.slice(0, 80));

    /* ══════════════ E. 端點失敗時不炸整頁 ══════════════ */
    console.log('\nE. 端點失敗的降級');

    thermoMode = 'fail';
    const onFail = await page.evaluate(async () => {
      await window.SA.thermo.load(true);
      await new Promise((r) => setTimeout(r, 800));
      return {
        /* 篩選頁本身必須還活著——溫度計是加分資訊，不該拖垮主功能 */
        screenStillThere: !!document.getElementById('screenBtn'),
        failedFlag: window.SA.thermo.state.failed,
        pageAlive: document.body.children.length > 0,
      };
    });
    ok(onFail.screenStillThere, '端點 500 時選股頁仍正常存在');
    ok(onFail.failedFlag === true, '失敗狀態被記下（避免每次重繪都重試）');

    /* ══════════════ F. 行動版可讀性 ══════════════ */
    console.log('\nF. 行動版佈局');

    /*
     * 溫度計現在住在「篩選條件」標籤裡。量幾何之前必須先切過去——
     * 父層 hidden 時每一列 getBoundingClientRect() 都是 0，
     * 「高度 ≤100」「沒有重疊」會雙雙**空過**：測試亮綠燈，卻什麼都沒量。
     * 假綠比真紅危險，所以下面還加了一條「至少量到非零高度」的守門。
     */
    await page.locator('.sc-tab[data-sctab="cond"]').click();
    await page.waitForTimeout(300);

    thermoMode = 'headwind';
    await page.setViewportSize({ width: 375, height: 812 });
    await page.evaluate(async () => { await window.SA.thermo.load(true); });
    /*
     * 這裡要老實說明一件事：這個「空過」不是 P3 造成的。
     * 改版前 #thermoWrap 就已經包在 #screenFunnelWrap（同樣 hidden）裡面，
     * 而這支測試從頭到尾沒按過「開始篩選」，所以兩個祖先都是 hidden，
     * 這一節量到的其實一直是 0,0,0 ——
     * 也就是說，「手機版不重疊／不爆行」長期是空過的綠燈。
     *
     * 本節要驗的是溫度計**自己的**響應式版面，不是漏斗的可見性閘門。
     * 因此直接把量測前提（父層可見）鋪好，再量。這樣 375px 下的
     * 真實排版才進得了 viewport，斷言才有意義。
     */
    await page.evaluate(() => {
      const fw = document.getElementById('screenFunnelWrap');
      if (fw) fw.hidden = false;
    });
    await page.waitForTimeout(400);

    const mobile = await page.evaluate(() => {
      const wrap = document.getElementById('thermoWrap');
      const rows = Array.from(document.querySelectorAll('.thermo-row'));
      /* 檢查每一列的子元素是否互相重疊 */
      const overlaps = [];
      rows.forEach((row, i) => {
        const kids = Array.from(row.children).filter((c) => c.getBoundingClientRect().height > 0);
        for (let a = 0; a < kids.length; a += 1) {
          for (let b = a + 1; b < kids.length; b += 1) {
            const A = kids[a].getBoundingClientRect();
            const B = kids[b].getBoundingClientRect();
            const ox = Math.min(A.right, B.right) - Math.max(A.left, B.left);
            const oy = Math.min(A.bottom, B.bottom) - Math.max(A.top, B.top);
            if (ox > 1 && oy > 1) overlaps.push(`row${i}:${kids[a].className}×${kids[b].className}`);
          }
        }
      });
      return {
        rowHeights: rows.map((r) => Math.round(r.getBoundingClientRect().height)),
        rowCount: rows.length,
        overlaps,
        hOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        wrapVisible: wrap ? !wrap.hidden : false,
      };
    });

    ok(mobile.wrapVisible, '手機版溫度計仍顯示');
    ok(!mobile.hOverflow, '手機版無水平溢出');
    /*
     * 守門：三列都必須量到非零高度。
     * 少這條，下面兩條斷言在「區塊被 hidden 包住」時會空過——
     * 0 高度不重疊、0 也不超過 100，全部輕鬆通過。
     */
    ok(mobile.rowCount === 3 && mobile.rowHeights.every((h) => h > 0),
      '三列都實際量到高度（防空過）', `rows=${mobile.rowCount} ${mobile.rowHeights.join(',')}`);
    ok(mobile.overlaps.length === 0, '手機版各元素不重疊', mobile.overlaps.join(', '));
    /*
     * 單列高度上限：這條鎖的是「說明文字被塞進窄欄而爆高」那個 bug。
     * 實際修好後是 52–69px；沒修之前是 182px。
     * 取 100 當門檻，留給不同字型與縮放的餘裕。
     */
    ok(mobile.rowHeights.every((h) => h <= 100),
      '手機版單列高度合理（≤100px，未爆行）', mobile.rowHeights.join(','));

    /* ══════════════ G. 沒有 JS 例外 ══════════════ */
    console.log('\nG. 控制台乾淨度');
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
