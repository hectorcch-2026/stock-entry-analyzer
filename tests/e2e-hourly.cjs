'use strict';

/*
 * E2E：小時線（兩個互動 K 線圖）
 * ================================================================
 *
 * ── 這個測試在防什麼 ────────────────────────────────────────
 *
 * 「小時」這個選項有兩個很容易被「看起來正常」掩蓋的失敗模式：
 *
 *   ① **按鈕高亮，但圖還是日線。**
 *      個股頁原本的 setTimeframe 寫成 `tf === 'week' ? 'week' : 'day'`
 *      —— 加上第三個值之後，那行會把 'hour' 靜默吃掉。按鈕變色、
 *      圖是日 K、狀態列寫「日線」，三者互相矛盾卻不報錯。
 *      所以不能只斷言 class，必須斷言「畫出來的根數與時間間隔」。
 *
 *   ② **後端靜默把小時線換成日線。**
 *      騰訊行情收到 interval=1h 回的是日線（24 小時間隔）。
 *      這種情況下前端完全無從判斷：根數合理、價位正確。
 *      唯一的判據是**相鄰兩根的時間間隔**，所以本測試直接量它。
 *
 * 用「時間間隔」當核心判據而不是「根數」：
 *   根數會受上游歷史長度影響而浮動（AAPL 1mo = 144 根、
 *   ES=F 1mo = 474 根、VIX 5d = 68 根），拿它當斷言會很脆。
 *   但「小時線的中位間隔是 1 小時、日線是 24 小時」是穩定的性質，
 *   而且正是使用者看圖時真正在意的東西。
 *
 * ── 執行前提 ────────────────────────────────────────────────
 *   需要一個跑起來的伺服器。預設 5301，可用 BASE_URL 覆寫。
 *   需要對外網路（要打 Yahoo 取真實小時線）。
 *
 * 執行：node tests/e2e-hourly.cjs
 */

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5301';

/**
 * 指數 K 線圖（#homeKline）所在的路由。
 *
 * ── 為什麼不能寫裸路徑 `/` ──────────────────────────────────
 * 裸路徑的預設路由在 P2 由 `predict` 改成了 `home`（見 common.js
 * 的 parseHash）。而 #homeKline 在 index.html 裡是**掛在 #viewChart
 * 容器內**的，只跟著「看盤工作台」（#/predict）顯示；`#/home` 會把
 * #viewChart 整個 hidden，圖因此從未 mount（實測 #hkGear 不存在、
 * #hkIv 選項 0 顆）。
 *
 * 這不是回歸、而是 P2 之前測試一直靠「裸路徑＝predict」的巧合才過：
 * 那時 H 段測的其實就是預測頁的圖。現在把意圖明寫出來。
 */
const INDEX_CHART_ROUTE = '/#/predict';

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

/** 從時間戳陣列算出中位間隔（小時），四捨五入到小數兩位 */
function medianGapH(ts) {
  if (!ts || ts.length < 2) return null;
  const gaps = [];
  for (let i = 1; i < ts.length; i += 1) {
    const d = (ts[i] - ts[i - 1]) / 3600000;
    if (d > 0) gaps.push(d);
  }
  if (!gaps.length) return null;
  gaps.sort((a, b) => a - b);
  return Math.round(gaps[Math.floor(gaps.length / 2)] * 100) / 100;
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

  /**
   * 讀個股頁圖表實際畫了什麼。
   * 關鍵：讀 __geom.full（完整序列）而不是 series（可見區間），
   * 因為縮放會改變可見根數，而我們要驗的是「載入了哪個週期的資料」。
   */
  async function detailGeom() {
    return page.evaluate(() => {
      const el = document.getElementById('priceChart');
      const g = el && el.__geom;
      const c = (g && (g.full || g.series)) || [];
      const tfBtn = document.querySelector('.tf-btn.active');
      const st = document.getElementById('rangeStatus');
      return {
        n: c.length,
        ts: c.map((x) => x.t),
        tf: tfBtn ? tfBtn.dataset.tf : null,
        status: st ? st.textContent : '',
        statusHidden: st ? st.hidden : null,
      };
    });
  }

  /**
   * 確保首頁的圖表設定面板是展開的。
   *
   * ── 為什麼需要這支 ──────────────────────────────────────────
   * 點「標的切換」的分頁（ES/VIX…）會把面板收起來 —— 那是刻意的
   * 行為：點面板外部就收合（首頁空間寶貴）。所以每次切完標的、
   * 要再動 #hkIv 的按鈕時，都必須先把面板重新打開，
   * 否則 Playwright 會等到「element is not visible」而逾時。
   *
   * 這裡不直接 click #hkGear，而是先檢查 hidden 狀態 ——
   * 面板已經開著時再點一次會反而把它關掉。
   */
  async function openPanel() {
    const isOpen = await page.evaluate(() => {
      const p = document.getElementById('hkPanel');
      return p && !p.hidden;
    });
    if (isOpen) return;
    const gear = await page.$('#hkGear');
    if (gear) await gear.click();
    await page.waitForTimeout(400);
  }

  /** 讀首頁指數圖實際畫了什麼 */
  async function homeGeom() {    return page.evaluate(() => {
      const api = window.SA && window.SA.homeKline;
      const g = api && api.geom;
      const st = api && api.state;
      const a = (st && st.data && st.data.assets && st.data.assets[st.key]) || null;
      const rows = (a && a.ohlc) || [];
      const ivBtn = document.querySelector('#hkIv .hk-opt.active');
      const sub = document.getElementById('hkSub');
      return {
        n: rows.length,
        ts: rows.map((r) => r[0]),
        iv: ivBtn ? ivBtn.dataset.iv : null,
        dataIv: st ? st.dataIv : null,
        interval: st ? st.interval : null,
        sub: sub ? sub.textContent : '',
        bounds: !!g,
      };
    });
  }

  try {
    /* ══════════ A. 個股頁：按鈕存在且日線基準正確 ══════════ */
    console.log('\nA. 個股頁 — 週期按鈕');

    await page.goto(BASE + '/?symbol=AAPL', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(7000);

    const tabTech = await page.$('#tab-tech');
    if (tabTech) await tabTech.click();
    await page.waitForTimeout(800);

    const btns = await page.evaluate(() => {
      const all = [].slice.call(document.querySelectorAll('.tf-btn'));
      /* 只算「真的看得到」的按鈕：分鐘級三顆在 ≤1180px 是
         display:none，若不篩掉，這條斷言就變成在測 media query
         而不是測「週期切換有幾個選項」。 */
      const vis = all.filter((b) => b.getBoundingClientRect().width > 0);
      return {
        total: all.length,
        count: vis.length,
        visTf: vis.map((b) => b.dataset.tf),
        day: !!document.querySelector('.tf-btn[data-tf="day"]'),
        week: !!document.querySelector('.tf-btn[data-tf="week"]'),
        hour: !!document.querySelector('.tf-btn[data-tf="hour"]'),
        active: (document.querySelector('.tf-btn.active') || { dataset: {} }).dataset.tf,
      };
    });
    /*
     * 日／週／小時三顆永遠存在且可見 —— 這是不變的契約。
     *
     * 不再斷言「總數 === 3」：v1.0.92 起多了 5 分／15 分／30 分三顆，
     * 它們在 ≥1181px 顯示、以下隱藏。原本寫死 3 會讓這條測試從
     * 「防迴歸」變成「擋新功能」，而緊接著的「守住至少三顆」才是
     * 真正的意圖（切週期一定要有日/週/小時三條路）。
     */
    ok(btns.count >= 3, `至少三個可見的週期按鈕（實得 ${btns.count}）`);
    ok(btns.day && btns.week && btns.hour, '日線／週線／小時按鈕都存在');
    ok(btns.hour, '「小時」按鈕存在');
    ok(btns.active === 'day', `預設是日線（實得 ${btns.active}）`);
    ok(btns.total === 6,
      `週期按鈕共 6 顆（日/週/小時 + 5分/15分/30分，實得 ${btns.total}）`);

    const day0 = await detailGeom();
    ok(day0.n === 250, `日線 250 根（實得 ${day0.n}）`);
    const dayGap = medianGapH(day0.ts);
    ok(dayGap !== null && dayGap >= 20,
      `日線的中位間隔是「天」級（${dayGap} 小時）—— 作為小時線的對照基準`);

    /* 日線的區間按鈕應該是五顆（3m/6m/1y/2y/5y） */
    const dayRanges = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#rangeGroup .range-btn')).map((b) => b.dataset.range));
    ok(dayRanges.length === 5, `日線下區間按鈕五顆（實得 ${dayRanges.length}）`);
    ok(dayRanges.indexOf('1y') >= 0, '日線下有「1 年」');

    /* ══════════ B. 個股頁：切到小時線 ══════════ */
    console.log('\nB. 個股頁 — 切到小時線');

    await page.click('.tf-btn[data-tf="hour"]');
    await page.waitForTimeout(4500);

    const hour = await detailGeom();
    ok(hour.tf === 'hour', `按鈕狀態為 hour（實得 ${hour.tf}）`);
    ok(hour.n > 2, `畫出可辨識根數的小時線（實得 ${hour.n} 根）`);

    /*
     * 本測試最核心的斷言。
     * 若後端把 1h 靜默換成日線，這裡會是 24 而不是 1。
     */
    const hourGap = medianGapH(hour.ts);
    ok(hourGap !== null && hourGap <= 3,
      `中位間隔是「小時」級（${hourGap} 小時）—— 確認不是靜默回傳的日線`, `gap=${hourGap}`);

    ok(hour.n <= 250, `小時線不超過 250 根（實得 ${hour.n}）`);

    /* 序列真的換了（不是只有按鈕變色） */
    ok(hour.n !== day0.n || hourGap !== dayGap,
      '序列與日線不同（根數或粒度至少一項改變）');

    /* 最後一根應該是最新的（不會因為切片而變成舊資料） */
    const hourLast = hour.ts[hour.ts.length - 1];
    const dayLast = day0.ts[day0.ts.length - 1];
    ok(hourLast >= dayLast - 86400000 * 4,
      '小時線最後一根落在近期（與日線同日或之後）',
      `hour=${new Date(hourLast).toISOString().slice(0, 16)} day=${new Date(dayLast).toISOString().slice(0, 10)}`);

    ok(/小時/.test(hour.status), '狀態列說明現在顯示小時線', hour.status.slice(0, 70));
    ok(!hour.statusHidden, '狀態列可見');

    /* ══════════ C. 個股頁：小時線的區間按鈕換成另一組 ══════════ */
    console.log('\nC. 個股頁 — 小時線的區間控制');

    const hourRanges = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#rangeGroup .range-btn')).map((b) => b.dataset.range));
    ok(hourRanges.length === 3, `小時線下區間按鈕三顆（實得 ${hourRanges.length}）`);
    ok(hourRanges.every((k) => /^h/.test(k)),
      `小時線的區間是小時專用鍵（${hourRanges.join('/')}）`,
      hourRanges.join(','));
    ok(hourRanges.indexOf('h1mo') >= 0, '小時線下有「1 個月」');

    /* 切到較短的區間，確認真的重新取數且仍符合小時粒度 */
    await page.click('#rangeGroup .range-btn[data-range="h5d"]');
    await page.waitForTimeout(3500);

    const h5d = await detailGeom();
    ok(h5d.tf === 'hour', '切區間後仍在小時週期');
    const h5dGap = medianGapH(h5d.ts);
    ok(h5dGap !== null && h5dGap <= 3, `5 天的小時線仍是小時粒度（${h5dGap} 小時）`);
    ok(h5d.n <= 250, `5 天的小時線不超過 250 根（實得 ${h5d.n}）`);

    /*
     * ── 這一條抓的是「按鈕沒有監聽器」的靜默失效 ──────────────
     *
     * renderRangeButtons() 會用 innerHTML 重寫這一組按鈕。若監聽器
     * 綁在按鈕本身（而不是容器委派），重建後就全部失效：點「5 天」
     * 毫無反應，畫面繼續顯示 1 個月的資料，而按鈕已經高亮在「5 天」。
     *
     * 失效時 h5d.n 會**恰好等於** h1mo 的 144（同一次請求的殘留），
     * 所以「嚴格少於」比「不多於」更能抓出它 —— 用 <= 會讓 144 ≤ 144
     * 通過。這是把一次真實除錯經驗固化成斷言。
     */
    ok(h5d.n < hour.n,
      `5 天的根數嚴格少於 1 個月（${h5d.n} < ${hour.n}）—— 確認真的重新取數，不是按鈕沒反應`);

    /* ══════════ D. 個股頁：不足 250 根仍完整呈現 ══════════ */
    console.log('\nD. 個股頁 — 不足 250 根的呈現');

    /*
     * 規格要求「資料不足 250 根時仍能完整正確呈現」。
     * 上一步的 5 天區間就是這個情境（實測約 30~100 根）。
     * 斷言重點：根數小於 250、但仍然畫得出來、且粒度正確。
     */
    ok(h5d.n > 0 && h5d.n < 250,
      `不足 250 根時仍正常繪製（${h5d.n} 根 < 250）`);
    ok(h5dGap !== null, '不足 250 根時粒度判斷仍可進行（時間戳完整）');

    /* 游標提示：hours 線必須帶時刻 */
    const tipHasTime = await page.evaluate(() => {
      const el = document.getElementById('priceChart');
      const g = el && el.__geom;
      if (!g || !g.series || !g.series.length) return null;
      const rect = el.getBoundingClientRect();
      const mid = Math.floor(g.n / 2);
      const cx = rect.left + g.xOf(mid);
      const cy = rect.top + rect.height / 2;
      el.dispatchEvent(new MouseEvent('mousemove', {
        clientX: cx, clientY: cy, bubbles: true,
      }));
      const tip = document.getElementById('chartTooltip');
      const bar = document.getElementById('chartInfoBar');
      const txt = (tip && !tip.hidden ? tip.textContent : '')
        || (bar && !bar.hidden ? bar.textContent : '');
      return txt;
    });
    ok(tipHasTime !== null && tipHasTime.length > 0, '游標提示有內容');
    ok(tipHasTime !== null && /\d{1,2}:\d{2}/.test(tipHasTime),
      '小時線的游標提示帶時刻（時:分）', String(tipHasTime).slice(0, 90));

    /* ══════════ E. 個股頁：縮放與平移仍可用 ══════════ */
    console.log('\nE. 個股頁 — 縮放與平移');

    const beforeZoom = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      return { viewCount: g.viewCount, seriesN: g.series.length, fullLen: g.fullLen };
    });

    await page.click('#zoomIn');
    await page.waitForTimeout(700);

    const afterZoom = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      return { viewCount: g.viewCount, seriesN: g.series.length, fullLen: g.fullLen };
    });
    ok(afterZoom.viewCount < beforeZoom.viewCount,
      `放大後可見根數變少（${beforeZoom.viewCount} → ${afterZoom.viewCount}）`);
    ok(afterZoom.fullLen === beforeZoom.fullLen,
      `放大不改變完整序列長度（${afterZoom.fullLen}）—— 縮放只動視窗`);

    await page.click('#panLeft');
    await page.waitForTimeout(600);
    const afterPan = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      return { viewStart: g.viewStart };
    });
    ok(afterPan.viewStart < afterZoom.viewCount + 1,
      '平移有效（viewStart 有值且在合法範圍）', `viewStart=${afterPan.viewStart}`);

    await page.click('#zoomReset');
    await page.waitForTimeout(600);
    const afterReset = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      return { viewCount: g.viewCount, fullLen: g.fullLen };
    });
    ok(afterReset.viewCount === afterReset.fullLen,
      `重置後顯示全部（${afterReset.viewCount}/${afterReset.fullLen}）`);

    /* ══════════ F. 個股頁：切回日線 ══════════ */
    console.log('\nF. 個股頁 — 切回日線');

    await page.click('.tf-btn[data-tf="day"]');
    await page.waitForTimeout(1200);

    const back = await detailGeom();
    ok(back.tf === 'day', '按鈕狀態回到 day');
    ok(back.n === 250, `回到 250 根日線（實得 ${back.n}）`);
    const backGap = medianGapH(back.ts);
    ok(backGap !== null && backGap >= 20,
      `回到天級間隔（${backGap} 小時）—— 確認真的離開小時線`);

    const backRanges = await page.evaluate(() =>
      Array.from(document.querySelectorAll('#rangeGroup .range-btn')).map((b) => b.dataset.range));
    ok(backRanges.length === 5, `區間按鈕回到五顆（實得 ${backRanges.length}）`);
    ok(backRanges.indexOf('1y') >= 0, '區間按鈕回到日線的「1 年」');

    /* ══════════ G. 個股頁：切週線仍正常（未被小時線破壞） ══════════ */
    console.log('\nG. 個股頁 — 週線回歸');

    await page.click('.tf-btn[data-tf="week"]');
    await page.waitForTimeout(1200);
    const wk = await detailGeom();
    ok(wk.tf === 'week', '切到週線');
    ok(wk.n === 120, `週線仍是 120 根（實得 ${wk.n}）—— 既有行為未被破壞`);
    const wkGap = medianGapH(wk.ts);
    ok(wkGap !== null && wkGap >= 5 * 24 - 12,
      `週線的中位間隔是「週」級（${wkGap} 小時）`);

    await page.click('.tf-btn[data-tf="day"]');
    await page.waitForTimeout(900);

    /* ══════════ H. 首頁指數圖：小時選項 ══════════ */
    console.log('\nH. 首頁指數圖 — 小時選項');

    await page.goto(BASE + INDEX_CHART_ROUTE, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(7000);

    /* 打開圖表設定面板 */
    const gear = await page.$('#hkGear');
    if (gear) await gear.click();
    await page.waitForTimeout(500);

    const homeBtns = await page.evaluate(() => ({
      count: document.querySelectorAll('#hkIv .hk-opt').length,
      day: !!document.querySelector('#hkIv .hk-opt[data-iv="1d"]'),
      week: !!document.querySelector('#hkIv .hk-opt[data-iv="1wk"]'),
      hour: !!document.querySelector('#hkIv .hk-opt[data-iv="1h"]'),
      active: (document.querySelector('#hkIv .hk-opt.active') || { dataset: {} }).dataset.iv,
    }));
    ok(homeBtns.count === 3, `首頁有三個週期選項（實得 ${homeBtns.count}）`);
    ok(homeBtns.day && homeBtns.week && homeBtns.hour,
      '首頁的日線／週線／小時選項都存在');
    ok(homeBtns.active === '1d', `首頁預設是日線（實得 ${homeBtns.active}）`);

    const hDay0 = await homeGeom();
    ok(hDay0.n > 0, `首頁日線有資料（${hDay0.n} 根 / ${hDay0.dataIv}）`);
    const hDayGap = medianGapH(hDay0.ts);
    ok(hDayGap !== null && hDayGap >= 20, `首頁日線是天的間隔（${hDayGap} 小時）`);

    /* 切到小時 */
    await page.click('#hkIv .hk-opt[data-iv="1h"]');
    await page.waitForTimeout(6000);
    /* 點面板內的按鈕不會關閉面板，但後續有滑鼠移到圖上的動作，
       先確保收合，避免面板遮住 canvas 影響座標換算 */
    await page.evaluate(() => {
      const p = document.getElementById('hkPanel');
      const g = document.getElementById('hkGear');
      if (p && !p.hidden && g) g.click();
    });
    await page.waitForTimeout(400);

    const hHour = await homeGeom();
    ok(hHour.iv === '1h', `首頁按鈕狀態為 1h（實得 ${hHour.iv}）`);
    ok(hHour.dataIv === '1h', `首頁資料週期已切換為 1h（實得 ${hHour.dataIv}）`);
    ok(hHour.n > 2, `首頁畫出小時線（${hHour.n} 根）`);
    const hHourGap = medianGapH(hHour.ts);
    ok(hHourGap !== null && hHourGap <= 3,
      `首頁小時線的中位間隔是小時級（${hHourGap} 小時）`, `gap=${hHourGap}`);
    ok(hHour.n <= 250, `首頁小時線不超過 250 根（實得 ${hHour.n}）`);
    ok(/小時/.test(hHour.sub), '首頁副標說明現在是小時線', hHour.sub.slice(0, 100));

    ok(hHour.n !== hDay0.n || hHourGap !== hDayGap,
      '首頁的序列真的換了（不是只有按鈕變色）');

    /* ══════════ I. 首頁：縮放與提示仍可用 ══════════ */
    console.log('\nI. 首頁 — 縮放與游標提示');

    const hBefore = await page.evaluate(() => {
      const g = window.SA.homeKline.geom;
      return { n: g.n, total: g.total };
    });
    await page.mouse.move(200, 200); // 先離開圖，避免殘留 hover
    await page.evaluate(() => {
      /* 以滾輪縮放：模擬真實操作路徑 */
      const cv = document.getElementById('cmxCanvas');
      const r = cv.getBoundingClientRect();
      cv.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -120, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
        bubbles: true, cancelable: true,
      }));
    });
    await page.waitForTimeout(700);
    const hAfter = await page.evaluate(() => {
      const g = window.SA.homeKline.geom;
      return { n: g.n, total: g.total };
    });
    ok(hAfter.n <= hBefore.n, `滾輪縮放後可見根數不增加（${hBefore.n} → ${hAfter.n}）`);
    ok(hAfter.total === hBefore.total,
      `縮放不改變資料總數（${hAfter.total}）—— 只動視窗`);

    /* 游標提示帶時刻 */
    const hTip = await page.evaluate(() => {
      const cv = document.getElementById('cmxCanvas');
      const g = window.SA.homeKline.geom;
      if (!g) return null;
      const r = cv.getBoundingClientRect();
      const mid = Math.floor(g.n / 2);
      cv.dispatchEvent(new MouseEvent('mousemove', {
        clientX: r.left + g.xOf(mid), clientY: r.top + r.height / 2, bubbles: true,
      }));
      const tip = document.getElementById('cmxTip');
      return tip && !tip.hidden ? tip.textContent : '';
    });
    ok(hTip !== null && hTip.length > 0, '首頁游標提示有內容');
    ok(hTip !== null && /\d{1,2}:\d{2}/.test(hTip),
      '首頁小時線的提示帶時刻（時:分）', String(hTip).slice(0, 90));

    /* ══════════ J. 首頁：不足 250 根（5 天） ══════════ */
    console.log('\nJ. 首頁 — 不足 250 根');

    /*
     * 首頁的小時範圍固定由後端決定（1mo）。要驗「不足 250 根」
     * 直接看實際根數即可 —— 1mo 的期指約 474 根會被夾到 250，
     * 但 VIX 等標的實際可能更少。這裡用實際值斷言「不超過 250」
     * 且「大於 2」，並在第 D 段已用個股頁的 5 天區間驗過
     * 「明確小於 250 時仍完整呈現」。
     */
    ok(hHour.n > 2 && hHour.n <= 250,
      `首頁小時線根數在合理區間（${hHour.n} 根，2 < n ≤ 250）`);

    /* 切到 VIX（歷史較短，常不足 250 根） */
    await page.evaluate(() => {
      const t = document.querySelector('.hk-tab[data-key="VIX"]');
      if (t) t.click();
    });
    await page.waitForTimeout(2500);

    const vix = await homeGeom();
    ok(vix.n > 2, `VIX 小時線可繪製（${vix.n} 根）`);
    ok(vix.n <= 250, `VIX 小時線不超過 250 根（實得 ${vix.n}）`);
    const vixGap = medianGapH(vix.ts);
    ok(vixGap !== null && vixGap <= 3, `VIX 小時線粒度正確（${vixGap} 小時）`);

    /* ══════════ K. 首頁：切回日線／週線 ══════════ */
    console.log('\nK. 首頁 — 切回其他週期');

    await page.evaluate(() => {
      const t = document.querySelector('.hk-tab[data-key="ES"]');
      if (t) t.click();
    });
    await page.waitForTimeout(1200);

    /* 切標的會收起面板，重新打開才能操作 #hkIv */
    await openPanel();

    await page.click('#hkIv .hk-opt[data-iv="1d"]');
    await page.waitForTimeout(4000);
    const hBackDay = await homeGeom();
    ok(hBackDay.dataIv === '1d', `切回日線（實得 ${hBackDay.dataIv}）`);
    const hBackDayGap = medianGapH(hBackDay.ts);
    ok(hBackDayGap !== null && hBackDayGap >= 20,
      `切回日線後是天級間隔（${hBackDayGap} 小時）`);

    await openPanel();
    await page.click('#hkIv .hk-opt[data-iv="1wk"]');
    await page.waitForTimeout(4000);
    const hWeek = await homeGeom();
    ok(hWeek.dataIv === '1wk', `切到週線（實得 ${hWeek.dataIv}）`);
    const hWeekGap = medianGapH(hWeek.ts);
    ok(hWeekGap !== null && hWeekGap >= 5 * 24 - 12,
      `首頁週線是週級間隔（${hWeekGap} 小時）—— 既有行為未被破壞`);

    /* ══════════ L. 控制台乾淨度 ══════════ */
    console.log('\nL. 控制台乾淨度');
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
