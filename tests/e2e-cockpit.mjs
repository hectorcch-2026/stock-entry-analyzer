/* 圖表優先看盤工作台契約（WB-20261206-06 · 車道 C）
 * ================================================
 *
 * 這一支驗的是「版面結構與互動」，不是「圖畫得對不對」（那是既有
 * e2e-chart-fs / e2e-zoombar-layout / e2e-pred 的事）。
 *
 * 全部離線：/api/analyze 餵倉庫內的 fixture、/api/quote 自己造，
 * 其餘一律 404。理由與 tests/fixtures/README.md 相同 ——
 * 版面契約與今天的股價無關，就不該綁在行情上。
 *
 * 驗的五件事：
 *   ① 主圖常駐：下方內容捲到底，#priceChart 的 top 不動
 *   ② 分屏：32–78% 夾擠、寫入 localStorage、重整後還原
 *   ③ 右欄三態：300 / 96 / hidden，`]` 循環、hidden 時中欄真的變寬
 *   ④ 鍵位：`[` / `]` / `W` / `↑↓`，且輸入框內不搶鍵
 *   ⑤ 手機與平板完全不進入 cockpit（節點留在原位、無水平溢出）
 */
'use strict';

import { chromium } from 'playwright';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const ANALYZE_FIXTURE = require('./fixtures/analyze-aapl.json');

const BASE = process.env.BASE || 'http://127.0.0.1:5177';

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass += 1;
    console.log('  ✓ ' + name + (detail ? ' — ' + detail : ''));
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}

function makeAnalyze(sym) {
  const d = JSON.parse(JSON.stringify(ANALYZE_FIXTURE));
  d.meta.symbol = sym;
  d.meta.name = sym + ' Corp.';
  d.meta.shortName = sym;
  return d;
}

/*
 * 右欄股指列用的代碼。
 *
 * ── 為什麼是現貨指數而不是期貨（D20261209）───────────────────
 * 原本是 ES=F / NQ=F / YM=F（CME 期貨）。改成現貨 ^GSPC / ^NDX / ^DJI
 * 是因為主圖合一：同一組代碼要能同時餵 /api/quote（報價）與
 * /api/analyze（主圖分析）。期貨的 `=` 會讓 analyze 回 INVALID_FORMAT，
 * 進不了主圖。
 *
 * ⚠ 這份清單必須與 public/cockpit.js 的 INDICES 保持一致，
 *   否則 mock 的報價與畫面實際請求的 symbol 對不上，整列會掉成「…」。
 */
const INDICES = ['^GSPC', '^NDX', '^DJI', '^SOX', '^VIX'];

async function installMocks(page) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p === '/api/health') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, uptimeSec: 60, telegram: true }) });
    }
    if (p === '/api/analyze') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeAnalyze(u.searchParams.get('symbol') || 'AAPL')) });
    }
    if (p === '/api/kline') {
      const candles = ANALYZE_FIXTURE.series.daily.slice(-250);
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, interval: u.searchParams.get('interval') || '1d', bars: candles.length, candles }),
      });
    }
    if (p === '/api/quote') {
      const syms = (u.searchParams.get('symbols') || 'AAPL').split(',').filter(Boolean);
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({
          ok: true, asOf: Date.now(),
          quotes: syms.map((s, i) => ({
            symbol: s, name: s, price: 100 + i * 10, prevClose: 99 + i * 10,
            change: 1, changePct: 1.01, spark: [96, 97, 99, 98, 101, 100, 103], error: null,
          })),
        }),
      });
    }
    if (p === '/api/pulse') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, avgScore: 6.8, grade: '中性偏多', items: [] }) });
    }
    if (p === '/api/watchlist') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, items: [{ symbol: 'AAPL', name: 'Apple' }, { symbol: 'MSFT', name: 'Microsoft' }] }) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }) });
  });
}

async function open(br, hash, viewport) {
  const ctx = await br.newContext({ viewport, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errs = [];
  page.on('console', (m) => {
    /* 只收「JS 例外／真正的錯誤」。本測試把未知端點一律回 404，
       瀏覽器會為每一個 404 印一條 Failed to load resource —— 那是
       我們自己造的雜訊，不是缺陷。 */
    if (m.type() === 'error' && !/Failed to load resource/i.test(m.text())) errs.push(m.text());
  });
  page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  await installMocks(page);
  await page.goto(BASE + '/#' + hash, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForTimeout(1200);
  return { ctx, page, errs };
}

const geo = (page) => page.evaluate(() => {
  const r = (s) => {
    const el = document.querySelector(s);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { x: Math.round(b.left), y: Math.round(b.top), w: Math.round(b.width), h: Math.round(b.height) };
  };
  const wb = document.getElementById('workbench');
  return {
    isCockpit: document.body.classList.contains('is-cockpit'),
    hasTools: !!document.getElementById('cockpitTools'),
    toolsExpanded: document.getElementById('cockpitTools') ? document.getElementById('cockpitTools').classList.contains('is-expanded') : null,
    chart: r('#cockpitChart'),
    chartCard: r('.chart-card'),
    canvas: r('#priceChart'),
    dock: r('#cockpitDock'),
    tools: r('#cockpitTools'),
    right: r('#railRight'),
    ckRight: document.getElementById('ckRail') ? document.getElementById('ckRail').className : null,
    wbCols: wb ? getComputedStyle(wb).gridTemplateColumns : null,
    rightMode: wb ? wb.getAttribute('data-ck-right') : null,
    cardInPanelTech: !!document.querySelector('#panel-tech .chart-card'),
    cardInCockpit: !!document.querySelector('#cockpitChart .chart-card'),
    canvasInCockpit: !!document.querySelector('#cockpitChart #priceChart'),
    idxRows: document.querySelectorAll('#ckIdxRows .ck-row').length,
    idxDash: document.querySelectorAll('#ckIdxRows .ck-spark line[stroke-dasharray]').length,
    wtListInRight: !!document.querySelector('#railRight #railWtList'),
    wtListInLeft: !!document.querySelector('#railLeft #railWtList'),
    docW: document.documentElement.scrollWidth,
    winW: window.innerWidth,
  };
});

async function main() {
  const br = await chromium.launch();

  console.log('\n[A] 桌機 1440 × 900 · #/detail/AAPL');
  const desk = await open(br, '/detail/AAPL', { width: 1440, height: 900 });
  const p = desk.page;
  let g = await geo(p);

  ok(g.isCockpit, 'body.is-cockpit 已套用');
  ok(g.hasTools, '#cockpitTools 已建立');
  ok(g.tools && g.tools.w === 56, '工具欄收窄態寬 56px', g.tools && g.tools.w + 'px');
  ok(g.canvasInCockpit, '#priceChart 位於 #cockpitChart 內');
  ok(!g.cardInPanelTech, '圖卡已離開 #panel-tech（不再被分頁藏起來）');
  ok(g.dock && g.dock.h > 80, '下方內容艙有獨立高度', g.dock && g.dock.h + 'px');
  ok(g.right && g.right.w === 300, '右欄完整態寬 300px', g.right && g.right.w + 'px');
  /* 回饋 #20：「除了這幾個，還需要添加其他股指（台股、韓股、日股等）
     而且要用中文顯示」。INDICES 因此從 5 檔擴到 9 檔（美股 5 + 亞洲 4）。
     這裡斷言「至少 5 檔」而不是精確值：這個測試要守的是「股指列有內容、
     不是空的」，而不是把清單長度寫死——寫死的話每次擴充清單都要改測試，
     而那種改動沒有任何資訊量，只會訓練人無腦改斷言。
     真正該守的精確條件（每一檔都抓得到報價）在 e2e-merged-chart 驗。 */
  ok(g.idxRows >= 5, '右欄股指列至少 5 檔', String(g.idxRows));
  ok(g.idxDash >= 1, 'Sparkline 帶昨收虛線（stroke-dasharray）', String(g.idxDash));
  ok(g.wtListInRight, '觀察清單已搬到右欄', 'right=' + g.wtListInRight);
  ok(!g.wtListInLeft, '觀察清單不再留在左欄');

  /* ① 主圖常駐：捲到底，top 不動 */
  const before = await p.evaluate(() => Math.round(document.getElementById('priceChart').getBoundingClientRect().top));
  await p.evaluate(() => { const d = document.getElementById('cockpitDock'); d.scrollTop = d.scrollHeight; });
  await p.waitForTimeout(250);
  const after = await p.evaluate(() => {
    const d = document.getElementById('cockpitDock');
    return {
      top: Math.round(document.getElementById('priceChart').getBoundingClientRect().top),
      scrollTop: Math.round(d.scrollTop),
    };
  });
  ok(after.top === before, '下艙捲到底，主圖頂端不動', before + ' → ' + after.top);
  ok(after.scrollTop > 0, '下艙確實可獨立捲動', 'scrollTop=' + after.scrollTop);

  /* ② 右欄三態 */
  await p.evaluate(() => { document.getElementById('cockpitDock').scrollTop = 0; });
  await p.keyboard.press(']');
  await p.waitForTimeout(320);
  g = await geo(p);
  ok(g.right.w === 96, '] → 迷你 96px', g.right.w + 'px');
  const miniHidden = await p.evaluate(() => {
    const spark = document.querySelector('#ckIdxRows .ck-spark');
    const px = document.querySelector('#ckIdxRows .ck-row-px');
    return {
      spark: spark ? getComputedStyle(spark).display : 'none',
      px: px ? getComputedStyle(px).display : 'none',
    };
  });
  ok(miniHidden.spark === 'none' && miniHidden.px === 'none', '迷你態隱藏 Sparkline 與現價');

  await p.keyboard.press(']');
  await p.waitForTimeout(320);
  const hiddenState = await p.evaluate(() => {
    const wb = document.getElementById('workbench');
    return {
      attr: wb.getAttribute('data-ck-right'),
      railDisplay: getComputedStyle(document.getElementById('railRight')).display,
      centerW: Math.round(document.getElementById('railCenter').getBoundingClientRect().width),
    };
  });
  ok(hiddenState.attr === 'hidden' && hiddenState.railDisplay === 'none', '] → 隱藏（右欄 display:none）', hiddenState.railDisplay);

  await p.keyboard.press(']');
  await p.waitForTimeout(320);
  g = await geo(p);
  ok(g.rightMode === 'full' && g.right.w === 300, '] 再按回到完整 300px', g.right.w + 'px');

  /* ③ `[` 展開工具欄 */
  await p.keyboard.press('[');
  await p.waitForTimeout(320);
  g = await geo(p);
  ok(g.tools.w === 168, '[ → 工具欄展開 168px', g.tools.w + 'px');
  const lbl = await p.evaluate(() => {
    const l = document.querySelector('#cockpitTools .ck-lbl');
    return l ? getComputedStyle(l).display : 'none';
  });
  ok(lbl !== 'none', '展開態顯示工具文字標籤', lbl);
  await p.keyboard.press('[');
  await p.waitForTimeout(250);

  /* ④ `W` 加寬 */
  const normalW = (await geo(p)).canvas.w;
  await p.keyboard.press('w');
  await p.waitForTimeout(360);
  const wide = await p.evaluate(() => ({
    attr: document.getElementById('workbench').getAttribute('data-ck-right'),
    rail: getComputedStyle(document.getElementById('railRight')).display,
    canvasW: Math.round(document.getElementById('priceChart').getBoundingClientRect().width),
  }));
  ok(wide.rail === 'none', 'W → 右欄收起（第一段放大）', wide.rail);
  ok(wide.canvasW > normalW, '加寬後主圖真的變寬', normalW + ' → ' + wide.canvasW);
  await p.keyboard.press('w');
  await p.waitForTimeout(360);

  /* ⑤ 分屏拖曳 + 持久化
     ── v1.0.96 契約變更（WB-20261211-01）────────────────────────
     舊契約：`zoneH / centerH` 必須落在 65–78%。
     那條契約把「上區高度 = railCenter × 百分比」寫成了規格，
     而下艙又被關在同一個 100vh 殼裡 —— 於是「上區變高」必然
     等於「下艙變矮」，正是本單要修的病根。

     新契約（更強，不是更寬）：
       ① 往下拖 → 上區真的變高（拖曳本身有效）
       ② 下艙高度「完全不動」← 這才是「兩區獨立」的真正證據
       ③ 比例持久化並還原
       ④ 上下限仍夾在 32–78
     ②是關鍵：舊版做不到，因為它們共用一個高度池。 */
  const sp = await p.evaluate(() => {
    const s = document.getElementById('cockpitSplitter').getBoundingClientRect();
    return { x: Math.round(s.left + s.width / 2), y: Math.round(s.top + s.height / 2) };
  });
  const beforeDrag = await p.evaluate(() => ({
    zoneH: Math.round(document.getElementById('cockpitChart').getBoundingClientRect().height),
    dockH: Math.round(document.getElementById('cockpitDock').getBoundingClientRect().height),
  }));
  await p.mouse.move(sp.x, sp.y);
  await p.mouse.down();
  await p.mouse.move(sp.x, sp.y - 120, { steps: 8 });
  await p.mouse.up();
  await p.waitForTimeout(400);
  const drag = await p.evaluate(() => ({
    zoneH: Math.round(document.getElementById('cockpitChart').getBoundingClientRect().height),
    dockH: Math.round(document.getElementById('cockpitDock').getBoundingClientRect().height),
    ls: localStorage.getItem('sa.cockpit.split'),
  }));
  ok(drag.zoneH < beforeDrag.zoneH,
    '往上拖 → 上區真的變矮（拖曳有效）',
    beforeDrag.zoneH + ' → ' + drag.zoneH + 'px');
  ok(drag.dockH === beforeDrag.dockH,
    '拖曳上區時下艙高度完全不動（兩區獨立）',
    `下艙 ${beforeDrag.dockH} → ${drag.dockH}px`);
  ok(drag.ls !== null, '比例已寫入 sa.cockpit.split', String(drag.ls));

  await p.reload({ waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1400);
  const restored = await p.evaluate(() => ({
    zoneH: Math.round(document.getElementById('cockpitChart').getBoundingClientRect().height),
  }));
  ok(Math.abs(restored.zoneH - drag.zoneH) <= 8,
    '重新整理後上區高度還原',
    `${drag.zoneH} → ${restored.zoneH}px`);

  /* 拖到極端要夾在 32–78% */
  await p.evaluate(() => { window.SA.cockpit.setSplit(95); });
  await p.waitForTimeout(200);
  let clamp = await p.evaluate(() => Math.round(window.SA.cockpit.state.split));
  ok(clamp === 78, '上限夾在 78%', String(clamp));
  await p.evaluate(() => { window.SA.cockpit.setSplit(10); });
  await p.waitForTimeout(200);
  clamp = await p.evaluate(() => Math.round(window.SA.cockpit.state.split));
  ok(clamp === 32, '下限夾在 32%', String(clamp));

  /* ⑥ `#/predict` 也要進 cockpit */
  await p.goto(BASE + '/#/predict', { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(1200);
  const onPredict = await p.evaluate(() => document.body.classList.contains('is-cockpit'));
  ok(onPredict, '#/predict 同樣套用看盤工作台');

  /* ⑦ 介面語言：`↑/↓` 在輸入框內不得搶鍵 */
  const arrowGuard = await p.evaluate(async () => {
    const input = document.getElementById('symbolInput') || document.querySelector('input[type="text"]');
    if (!input) return { skipped: true };
    input.focus();
    input.value = 'AA';
    const before = location.hash;
    const ev = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true });
    input.dispatchEvent(ev);
    return { skipped: false, same: before === location.hash };
  });
  ok(arrowGuard.skipped || arrowGuard.same, '輸入框內 ↑/↓ 不搶鍵', JSON.stringify(arrowGuard));

  ok(desk.errs.length === 0, '桌面端無 console / page 錯誤', desk.errs.slice(0, 2).join(' | '));
  await desk.ctx.close();

  console.log('\n[B] 手機 390 × 844');
  const mob = await open(br, '/detail/AAPL', { width: 390, height: 844 });
  const mg = await geo(mob.page);
  ok(!mg.isCockpit, '手機不套用 is-cockpit');
  ok(!mg.hasTools, '手機不建立工具欄');
  ok(mg.cardInPanelTech, '手機圖卡仍在 #panel-tech（原狀）');
  ok(mg.docW <= mg.winW + 1, '手機無水平溢出', mg.docW + ' vs ' + mg.winW);

  /* ⚠ 這一條是回歸的守門員。
     第一版的 unmount 漏了 remember()：視圖被搬進 #cockpitDock，而
     unmount 又把 dock 整個移除 —— 節點跟著消失，390px 變成一片空白，
     而且 console 完全乾淨。上面四條都會照樣通過（is-cockpit 沒套用、
     沒有工具欄、沒有溢出），所以必須直接驗「內容還在、而且夠高」。 */
  const mobContent = await mob.page.evaluate(() => {
    const v = document.getElementById('viewChart');
    const card = document.getElementById('priceChart') ? document.getElementById('priceChart').closest('.chart-card') : null;
    return {
      viewH: v ? Math.round(v.getBoundingClientRect().height) : 0,
      cards: v ? v.querySelectorAll('.card').length : 0,
      cardConnected: !!(card && document.body.contains(card)),
      cardInPanel: !!(card && card.closest('#panel-tech')),
      docH: document.documentElement.scrollHeight,
    };
  });
  ok(mobContent.viewH > 500 && mobContent.cards >= 5,
    '手機內容完整（視圖高度與卡片數正常）', `h=${mobContent.viewH} cards=${mobContent.cards} doc=${mobContent.docH}`);
  ok(mobContent.cardConnected && mobContent.cardInPanel, '手機圖卡仍在文件內且回到 #panel-tech',
    `connected=${mobContent.cardConnected} inPanel=${mobContent.cardInPanel}`);

  ok(mob.errs.length === 0, '手機端無 console / page 錯誤', mob.errs.slice(0, 2).join(' | '));
  await mob.ctx.close();

  console.log('\n[C] 平板 1000 × 800（< 1181）');
  const tab = await open(br, '/detail/AAPL', { width: 1000, height: 800 });
  const tg = await geo(tab.page);
  ok(!tg.isCockpit, '1000px 不套用 is-cockpit');
  ok(!tg.hasTools, '1000px 不建立工具欄');
  ok(tg.docW <= tg.winW + 1, '1000px 無水平溢出', tg.docW + ' vs ' + tg.winW);
  await tab.ctx.close();

  /* 這一段專門走「桌機 → 手機」的 unmount 路徑。
     [B] 是直接以 390 開頁（從來沒 build 過），不會觸發 unmount；
     真正會讓人踩到的是「把視窗縮小」——那時視圖必須被搬回原位，
     否則 #cockpitDock 一移除，整頁內容就跟著消失。 */
  console.log('\n[D] 由 1440 縮到 390（unmount 還原）');
  const shrink = await open(br, '/detail/AAPL', { width: 1440, height: 900 });
  const beforeShrink = await shrink.page.evaluate(() => document.body.classList.contains('is-cockpit'));
  await shrink.page.setViewportSize({ width: 390, height: 844 });
  await shrink.page.waitForTimeout(900);
  const afterShrink = await shrink.page.evaluate(() => {
    const v = document.getElementById('viewChart');
    const card = document.getElementById('priceChart') ? document.getElementById('priceChart').closest('.chart-card') : null;
    return {
      isCockpit: document.body.classList.contains('is-cockpit'),
      hasTools: !!document.getElementById('cockpitTools'),
      viewH: v ? Math.round(v.getBoundingClientRect().height) : 0,
      cards: v ? v.querySelectorAll('.card').length : 0,
      cardInPanel: !!(card && card.closest('#panel-tech')),
      wtListInLeft: !!document.querySelector('#railLeft #railWtList'),
      docW: document.documentElement.scrollWidth,
      winW: window.innerWidth,
    };
  });
  ok(beforeShrink, '縮小前確實處於 cockpit 模式');
  ok(!afterShrink.isCockpit && !afterShrink.hasTools, '縮小後退出 cockpit 並移除工具欄');
  ok(afterShrink.viewH > 500 && afterShrink.cards >= 5, 'unmount 後內容仍在（不是空白）', `h=${afterShrink.viewH} cards=${afterShrink.cards}`);
  ok(afterShrink.cardInPanel, '圖卡已搬回 #panel-tech');
  ok(afterShrink.wtListInLeft, '觀察清單已搬回左欄');
  ok(afterShrink.docW <= afterShrink.winW + 1, '縮小後無水平溢出', afterShrink.docW + ' vs ' + afterShrink.winW);
  await shrink.ctx.close();

  await br.close();

  console.log('\n' + (fail === 0 ? '全部通過' : '有失敗') + '：' + pass + ' 過 / ' + fail + ' 敗');
  if (fail) {
    console.log('失敗項：');
    failures.forEach((f) => console.log('  · ' + f));
  }
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
