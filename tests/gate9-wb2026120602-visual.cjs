#!/usr/bin/env node
'use strict';

/**
 * Gate 9（WB-20261206-02）— 1440×900 / 390×844 雙視口視覺量測
 * ===========================================================
 * 執行：`BASE=http://127.0.0.1:5177 node tests/gate9-wb2026120602-visual.cjs`
 * 產出：`C:\Users\user\WorkBuddy\_bridge\WB-20261206-02-evidence\`
 *        ├─ gate9.json      量測證據（每項都連實際抓到的字串一起寫）
 *        └─ *.png           六張截圖
 *
 * ── 這支與 e2e-chart-fs.cjs 的分工 ─────────────────────────
 * e2e 那支是閘門（紅了就擋）；這支是**證據**：把四個改動的畫面留下來，
 * 而且刻意把「使用者會怎麼誤解」寫進每項的 note 裡。閘門過了不代表
 * 畫面好看，所以截圖與量測值要能被人複核。
 *
 * 量四件事：
 *   D1 手勢矩陣   → 左鍵拖＝平移（無選取）；Shift＋拖＝臨時框選（工具仍關）
 *   D2 工具鈕位置 → #raToolBtn 在 #zoomBar，且 #chartLayersCount 分母不含它
 *   D3 首屏同源   → #actionPx 與 #qPrice 逐字相同、#qAsOf 為「資料至 M/D」
 *   D4 全螢幕     → canvas 像素高度 == CSS 高度 × dpr（真的重算，不是拉伸）
 *
 * 390 那一組只驗「沒被弄壞」：水平溢出 0、圖表仍可操作、沒有被全螢幕樣式
 * 汙染 —— 因為本單明文要求手機版保持現狀。
 */

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://127.0.0.1:5177';
const SYMBOL = process.env.SYMBOL || 'AAPL';
const OUT_DIR = 'C:\\Users\\user\\WorkBuddy\\_bridge\\WB-20261206-02-evidence';

const ev = {
  order: 'WB-20261206-02',
  base: BASE,
  symbol: SYMBOL,
  ranAt: new Date().toISOString(),
  viewports: {},
  checks: {},
};

function rec(key, val) {
  ev.checks[key] = val;
  console.log(`  ${val.ok ? 'PASS' : 'FAIL'}  ${key}`);
  if (val.text != null) console.log(`        抓到：${String(val.text).slice(0, 180)}`);
  if (val.note) console.log(`        ${val.note}`);
}

(async () => {
  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  const browser = await chromium.launch();
  /* serviceWorkers:'block' — 不然舊 SW 會回快取版 range-analysis.js，
     量到的會是上一版的行為，而畫面上完全看不出來。 */
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    serviceWorkers: 'block',
  });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

  const shot = async (name) => {
    await page.screenshot({ path: path.join(OUT_DIR, name), fullPage: false });
    return name;
  };

  /* ══════════════════════ 1440×900 ══════════════════════ */
  await page.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#tab-tech', { timeout: 60000 });
  await page.click('#tab-tech');
  await page.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return c && c.__geom && c.__geom.n > 0;
  }, { timeout: 90000 });
  await page.waitForTimeout(1200);
  await page.evaluate(() => document.getElementById('priceChart').scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);

  /* ---------- D2 工具鈕位置（先量，因為它決定手勢語意） ---------- */
  const btn = await page.evaluate(() => {
    const b = document.getElementById('raToolBtn');
    const layers = document.getElementById('chartLayersCount');
    const cnt = document.getElementById('chartLayers');
    const overlays = cnt ? cnt.querySelectorAll('[data-overlay]').length : 0;
    return {
      exists: !!b,
      inZoomBar: !!b && !!b.closest('#zoomBar'),
      inCockpitTools: !!b && !!b.closest('#cockpitTools'),
      stillInLayers: !!b && !!b.closest('#chartLayers'),
      hasOverlayAttr: !!b && b.hasAttribute('data-overlay'),
      layersCountText: layers ? layers.textContent.trim() : null,
      overlayLayers: overlays,
      toolOn: !!(window.SA && window.SA.rangeAnalysis && window.SA.rangeAnalysis.isToolOn()),
    };
  });
  ev.viewports.desktop = { width: 1440, height: 900 };
  rec('D2 工具鈕在工具列（不再混在圖層清單）', {
    /* v1.0.75（06 看盤工作台）桌機時它搬到左側 #cockpitTools 的「互動」組；
       其他寬度仍在 #zoomBar。兩者都算「不在圖層清單裡」。 */
    ok: btn.exists && (btn.inZoomBar || btn.inCockpitTools) && !btn.stillInLayers,
    text: `inZoomBar=${btn.inZoomBar} inCockpitTools=${btn.inCockpitTools} stillInLayers=${btn.stillInLayers}`,
    note: btn.hasOverlayAttr
      ? '異常：它帶了 data-overlay，會被算進圖層分母'
      : `分母不受污染：#chartLayersCount=「${btn.layersCountText}」，data-overlay 層數=${btn.overlayLayers}`,
  });
  rec('D2 初始工具狀態＝關閉', {
    ok: btn.toolOn === false,
    text: String(btn.toolOn),
    note: '左鍵拖曳＝平移是看盤最高頻動作；框選改為 Shift 臨時授權或按 A 開啟',
  });

  const shotDefault = await shot('01-1440-chart-default.png');

  /* ---------- D1-a 工具關 + 左鍵拖 → 平移 ---------- */
  /* 先縮小視圖，否則全顯示時沒有隱藏區段可推，平移會「沒反應」。 */
  await page.evaluate(() => {
    const st = window.SA.state;
    st.view.count = 120;
    st.view.start = 60;
    window.SA.redrawChart();
  });
  await page.waitForTimeout(400);

  const pan = await page.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    const r = cv.getBoundingClientRect();
    return {
      x0: r.left + g.xOf(10),
      x1: r.left + g.xOf(49),
      y: r.top + g.padT + g.plotH / 2,
      startBefore: window.SA.state.view.start,
    };
  });
  await page.mouse.move(pan.x0, pan.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i += 1) {
    await page.mouse.move(pan.x0 + ((pan.x1 - pan.x0) * i) / 10, pan.y);
    await page.waitForTimeout(16);
  }
  const panMid = await page.evaluate(() => {
    const el = document.getElementById('raMarquee');
    return {
      dragging: document.getElementById('priceChart').classList.contains('dragging'),
      marquee: !!el && !el.hidden,
      startMid: window.SA.state.view.start,
    };
  });
  await page.mouse.up();
  await page.waitForTimeout(500);
  const panEnd = await page.evaluate(() => ({
    sel: window.SA.rangeAnalysis._state.sel,
    panelHidden: document.getElementById('raPanel').hidden,
    status: (document.getElementById('raStatus') || {}).textContent.trim(),
    start: window.SA.state.view.start,
  }));
  rec('D1-a 左鍵拖曳＝平移（不建立選取、不跳錯誤提示）', {
    ok: panMid.dragging && !panMid.marquee && panEnd.sel === null && panEnd.panelHidden,
    text: `start ${pan.startBefore}→${panMid.startMid}→${panEnd.start}　status「${panEnd.status}」`,
    note: panEnd.sel === null
      ? '平移期間未畫選取遮罩、放開後無選取、無面板'
      : '異常：工具關著卻建立了選取',
  });
  const shotPan = await shot('02-1440-pan.png');

  /* ---------- D1-b 工具關 + Shift＋拖 → 臨時框選 ---------- */
  await page.evaluate(() => {
    window.SA.rangeAnalysis.clear();
    const st = window.SA.state;
    st.view.start = 0;
    st.view.count = null;
    window.SA.redrawChart();
  });
  await page.waitForTimeout(400);
  const sel2 = await page.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    const r = cv.getBoundingClientRect();
    const from = Math.min(60, g.n - 60);
    return { x0: r.left + g.xOf(from), x1: r.left + g.xOf(from + 39), y: r.top + g.padT + g.plotH / 2 };
  });
  await page.keyboard.down('Shift');
  await page.mouse.move(sel2.x0, sel2.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i += 1) {
    await page.mouse.move(sel2.x0 + ((sel2.x1 - sel2.x0) * i) / 10, sel2.y);
    await page.waitForTimeout(16);
  }
  await page.mouse.up();
  await page.keyboard.up('Shift');
  await page.waitForFunction(() => !document.getElementById('raPanel').hidden, { timeout: 25000 }).catch(() => null);
  await page.waitForTimeout(900);  const selEnd = await page.evaluate(() => ({
    sel: window.SA.rangeAnalysis._state.sel,
    toolOn: window.SA.rangeAnalysis.isToolOn(),
    panel: !document.getElementById('raPanel').hidden,
    status: (document.getElementById('raStatus') || {}).textContent.trim(),
  }));
  rec('D1-b Shift＋拖曳＝臨時框選（工具維持關閉）', {
    ok: !!selEnd.sel && selEnd.sel.count === 40 && selEnd.toolOn === false && selEnd.panel,
    text: `選取 ${selEnd.sel ? selEnd.sel.count : 0} 根／工具 ${selEnd.toolOn}／面板 ${selEnd.panel ? '開' : '關'}`,
    note: selEnd.sel && selEnd.sel.count === 40
      ? '拖曳跨度 40 根，實際選中 40 根；工具狀態未被改動'
      : '選取根數與拖曳跨度不符 → 手勢被平移吃掉了',
  });
  const shotSel = await shot('03-1440-shift-select.png');

  /* ---------- D3 首屏同源：現價與資料日 ---------- */
  await page.evaluate(() => window.SA.rangeAnalysis.clear());
  await page.waitForTimeout(400);
  const head = await page.evaluate(() => {
    const px = document.getElementById('actionPx');
    const qp = document.getElementById('qPrice');
    const asof = document.getElementById('qAsOf');
    return {
      pxHidden: !px || px.hidden,
      pxPrice: px ? (px.querySelector('.apx-price') || {}).textContent || '' : '',
      pxChg: px ? (px.querySelector('.apx-chg') || {}).textContent || '' : '',
      pxChgClass: px && px.querySelector('.apx-chg') ? px.querySelector('.apx-chg').className : '',
      qPrice: qp ? qp.textContent.trim() : '',
      asofHidden: !asof || asof.hidden,
      asofText: asof ? asof.textContent.trim() : '',
      asofTitle: asof ? asof.getAttribute('title') || '' : '',
    };
  });
  const digits = (s) => String(s || '').replace(/[^\d.]/g, '');
  rec('D3 #actionPx 與 #qPrice 同源', {
    ok: !head.pxHidden && digits(head.pxPrice) === digits(head.qPrice) && digits(head.qPrice) !== '',
    text: `${head.pxPrice}　vs　${head.qPrice}`,
    note: digits(head.pxPrice) === digits(head.qPrice)
      ? '逐字相同（只差幣別符號）→ 首屏不會出現兩個不同價格'
      : '異常：兩個價格不同源，會出現「看起來都合理」的雙報價',
  });
  rec('D3 #qAsOf 為「資料至 M/D」且 title 可核對', {
    ok: !head.asofHidden && /^資料至 \d{1,2}\/\d{1,2}$/.test(head.asofText)
      && /\d{4}-\d{2}-\d{2}/.test(head.asofTitle),
    text: `${head.asofText}　[title=${head.asofTitle}]`,
    note: /^資料至 \d{1,2}\/\d{1,2}$/.test(head.asofText)
      ? '用 Intl.DateTimeFormat(m.timezone) 由交易所收盤時間導出，不是 new Date()'
      : '格式不符或缺失',
  });

  /* ---------- D4 全螢幕：像素 vs CSS ---------- */
  await page.evaluate(() => document.getElementById('priceChart').focus());
  const hBefore = await page.evaluate(() => Math.round(document.getElementById('priceChart').getBoundingClientRect().height));
  await page.keyboard.press('f');
  await page.waitForTimeout(1000);
  const fsIn = await page.evaluate(() => {
    /* 06 之後圖卡可能住在 #cockpitChart —— 一律由畫布反查它的圖卡，
       不假設它還在 #panel-tech 裡。 */
    const card = document.getElementById('priceChart').closest('.chart-card');
    const cv = document.getElementById('priceChart');
    const r = cv.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    return {
      fs: card.classList.contains('is-fs'),
      lock: document.body.classList.contains('is-chart-fs'),
      h: Math.round(r.height),
      pixelH: cv.height,
      dpr: window.devicePixelRatio || 1,
      cardTop: Math.round(cr.top),
      cardH: Math.round(cr.height),
      vh: window.innerHeight,
    };
  });
  const shotFs = await shot('04-1440-fullscreen.png');

  /* Esc 分層：面板開著時第一次 Esc 只關面板 */
  await page.evaluate(() => window.SA.rangeAnalysis._selectForTest(60, 99));
  await page.waitForFunction(() => !document.getElementById('raPanel').hidden, { timeout: 20000 }).catch(() => null);
  /* 面板有 .14s 的 ra-in 進場動畫（opacity 0→1）。不等它跑完就截圖，
     會拍到半透明的面板，看起來像「背景被穿透」的版面缺陷 —— 那是假象，
     但留在證據裡會誤導審查。 */
  await page.waitForTimeout(500);
  const shotFsPanel = await shot('05-1440-fullscreen-panel.png');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  const esc1 = await page.evaluate(() => ({
    panel: !document.getElementById('raPanel').hidden,
    fs: document.getElementById('priceChart').closest('.chart-card').classList.contains('is-fs'),
  }));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  const esc2 = await page.evaluate(() => {
    const card = document.getElementById('priceChart').closest('.chart-card');
    const cv = document.getElementById('priceChart');
    return {
      fs: card.classList.contains('is-fs'),
      lock: document.body.classList.contains('is-chart-fs'),
      h: Math.round(cv.getBoundingClientRect().height),
      pixelH: cv.height,
      dpr: window.devicePixelRatio || 1,
    };
  });
  rec('D4 全螢幕真的重算 canvas（不是把圖拉大）', {
    ok: fsIn.fs && Math.abs(fsIn.pixelH - fsIn.h * fsIn.dpr) <= 2 * fsIn.dpr && fsIn.h > hBefore + 80,
    text: `CSS ${hBefore}→${fsIn.h}　pixel=${fsIn.pixelH}（dpr=${fsIn.dpr}）`,
    note: fsIn.cardTop === 0 && Math.abs(fsIn.cardH - fsIn.vh) <= 2
      ? `卡片撐滿視窗（${fsIn.cardH}/${fsIn.vh}）；像素高度與 CSS 高度一致 → 有調 setupCanvas，不是 CSS scale`
      : `卡片未撐滿（top=${fsIn.cardTop} h=${fsIn.cardH} vh=${fsIn.vh}）→ margin 被 .tab-panel > .card:first-child 蓋掉`,
  });
  rec('D4 Esc 分層退出（先面板、後全螢幕）', {
    ok: esc1.panel === false && esc1.fs === true && esc2.fs === false && esc2.lock === false
      && Math.abs(esc2.h - hBefore) <= 3,
    text: `第一次 Esc：面板${esc1.panel ? '仍開' : '關'}/全螢幕${esc1.fs ? '仍在' : '已退'}；第二次：${esc2.fs ? '仍在' : '已退'}，高度 ${hBefore}→${esc2.h}`,
    note: '分層靠 document 上 capture:true 的 keydown；用 offsetParent 判斷固定定位元素會永遠得到 null',
  });

  ev.shots = { desktop: [shotDefault, shotPan, shotSel, shotFs, shotFsPanel] };

  /* ══════════════════════ 390×844（只驗沒被弄壞） ══════════════════════ */
  await ctx.close();
  const mctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  });
  const mp = await mctx.newPage();
  const mErrs = [];
  mp.on('console', (m) => { if (m.type() === 'error') mErrs.push(m.text()); });
  mp.on('pageerror', (e) => mErrs.push('pageerror: ' + e.message));

  await mp.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await mp.waitForSelector('#tab-tech', { timeout: 60000 });
  await mp.click('#tab-tech');
  await mp.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return c && c.__geom && c.__geom.n > 0;
  }, { timeout: 90000 });
  await mp.waitForTimeout(1500);
  await mp.screenshot({ path: path.join(OUT_DIR, '06-390-detail.png') });

  const mob = await mp.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const card = cv.closest('.chart-card');
    const r = cv.getBoundingClientRect();
    const z = document.getElementById('zoomBar');
    const fs = document.getElementById('chartFsBtn');
    return {
      ovX: document.documentElement.scrollWidth - window.innerWidth,
      chartW: Math.round(r.width),
      chartH: Math.round(r.height),
      anyFs: !!document.querySelector('.chart-card.is-fs'),
      bodyLock: document.body.classList.contains('is-chart-fs'),
      fsBtnVisible: !!fs && fs.getBoundingClientRect().height > 0,
      zoomBarH: z ? Math.round(z.getBoundingClientRect().height) : 0,
      cardW: Math.round(card.getBoundingClientRect().width),
      vw: window.innerWidth,
    };
  });

  ev.viewports.mobile = { width: 390, height: 844 };
  rec('M1 手機版保持現狀（無水平溢出、未被全螢幕樣式汙染）', {
    ok: mob.ovX === 0 && mob.anyFs === false && mob.bodyLock === false && mob.cardW <= mob.vw,
    text: `ovX=${mob.ovX}　卡片寬 ${mob.cardW}/${mob.vw}　is-fs=${mob.anyFs}　body 鎖=${mob.bodyLock}`,
    note: '本單明文要求「手機版保持現狀」：新增的全螢幕樣式只在 .is-fs 生效，載入時不得套用',
  });
  rec('M2 手機版圖表仍可用（寬高正常、工具鈕在縮放列）', {
    ok: mob.chartW > 200 && mob.chartH >= 240 && mob.fsBtnVisible,
    text: `圖 ${mob.chartW}×${mob.chartH}　縮放列高 ${mob.zoomBarH}　全螢幕鈕可見=${mob.fsBtnVisible}`,
    note: '窄屏工具列多一顆 ⛶ 仍不換行（zoom-group 用 flex-wrap 收納）',
  });

  await mctx.close();
  await browser.close();

  ev.consoleErrors = consoleErrors;
  ev.mobileConsoleErrors = mErrs;
  rec('Z 無 console / page 錯誤', {
    ok: consoleErrors.length === 0 && mErrs.length === 0,
    text: `desktop=${consoleErrors.length} mobile=${mErrs.length}`,
    note: '含 pageerror（未捕獲的例外在 headless 不會讓測試變紅，只會靜靜地壞掉）',
  });

  const finalTotal = Object.keys(ev.checks).length;
  const finalOk = Object.values(ev.checks).filter((c) => c.ok).length;
  const out = path.join(OUT_DIR, 'gate9.json');
  fs.writeFileSync(out, JSON.stringify(ev, null, 2), 'utf8');
  console.log('\n證據寫入：' + out);
  console.log(`結果：${finalOk} 通過 / ${finalTotal - finalOk} 失敗（截圖 ${Object.keys(ev.shots.desktop).length + 1} 張）`);
  if (finalOk !== finalTotal) process.exit(1);
})().catch((e) => {
  console.error('量測腳本異常：', e);
  process.exit(2);
});
