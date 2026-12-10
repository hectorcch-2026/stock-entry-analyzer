/* 工作台搜尋驗證提示的位置契約（v1.0.88 · 回饋 #33）
 * ==================================================
 *
 * 擋的是一個「紅框亮起、說明卻在另一個地方」的靜默缺陷：
 *
 *   在圖表標題列的搜尋框輸入「###」，
 *   輸入框底部 y=209，而錯誤文字 render 在 y=701 —— 相距 492px，
 *   而且那條提示還留在下艙裡被裁掉 9px，只露出半行。
 *
 * 根因：cockpit 只把 #searchForm 搬進標題列，
 *       #searchHint 是它的**兄弟節點**，被留在下艙。
 *       app.js 的驗證靠 `$('searchHint').textContent = …` 寫入，
 *       認 id 不認位置，所以照樣寫得進去、console 完全乾淨。
 *
 * 這種「功能有寫、位置錯了」的缺陷不會被任何既有測試抓到：
 * 文字內容正確、className 正確、沒有錯誤、沒有例外。
 * 唯一能抓的是**幾何**：提示必須貼著它說的那個輸入框。
 *
 * ── 為什麼還要驗「圖表頭不因此變高」──────────────────────
 * 提示是絕對定位的浮層。若哪天有人把它改回正常流向
 * （或像本版一度做的那樣掛一個會被 app.js 重寫掉的類別），
 * 圖表頭會從 30px 撐成 94px —— 那正是 e2e-zoombar-layout
 * 要擋的回歸。這裡再從「提示」這一側確認一次。
 */
'use strict';

const { chromium } = require('playwright');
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
  d.symbol = sym;
  if (d.meta) { d.meta.symbol = sym; d.meta.name = sym + ' Corp.'; d.meta.shortName = sym; }
  return d;
}

async function installMocks(page) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p === '/api/health') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, uptimeSec: 60 }) });
    }
    if (p === '/api/analyze') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeAnalyze(u.searchParams.get('symbol') || 'AAPL')) });
    }
    if (p === '/api/kline') {
      const candles = (ANALYZE_FIXTURE.series && ANALYZE_FIXTURE.series.daily) || [];
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, symbol: u.searchParams.get('symbol') || 'AAPL',
          interval: u.searchParams.get('interval') || '1d', range: u.searchParams.get('range') || '1y',
          bars: candles.length, candles }),
      });
    }
    if (p === '/api/quote') {
      const syms = (u.searchParams.get('symbols') || 'AAPL').split(',').filter(Boolean);
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, quotes: syms.map((s) => ({ symbol: s, price: 200, changePct: 0.5, prevClose: 199, spark: [195, 198, 200, 202, 201, 205] })) }) });
    }
    if (p === '/api/pulse') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, avgScore: 6.8, grade: '中性偏多', items: [] }) });
    }
    if (p === '/api/range-analysis') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, analyzeOk: true, narrative: { sections: [] } }) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }) });
  });
}

async function openDetail(br, viewport) {
  const ctx = await br.newContext({ viewport, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  const errs = [];
  /* 只收「JS 例外／真正的錯誤」。本測試把未知端點一律回 404，
     瀏覽器會為每一個 404 印一條 Failed to load resource ——
     那是 mock 的設計，不是缺陷。做法與 e2e-cockpit.mjs 一致。 */
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/i.test(m.text())) errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  await installMocks(p);
  await p.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return c && c.__geom && c.__geom.n > 0;
  }, { timeout: 60000 });
  await p.waitForTimeout(900);
  return { ctx, p, errs };
}

/* 量提示與輸入框的相對位置，以及圖表頭高度。 */
function geom(p) {
  return p.evaluate(() => {
    const hint = document.getElementById('searchHint');
    const input = document.getElementById('symbolInput');
    const head = document.querySelector('.ck-chart-zone .chart-head');
    const hb = hint ? hint.getBoundingClientRect() : null;
    const ib = input ? input.getBoundingClientRect() : null;
    const cs = hint ? getComputedStyle(hint) : null;
    return {
      hintText: hint ? hint.textContent.trim() : null,
      hintClass: hint ? hint.className : null,
      hintTop: hb ? Math.round(hb.top) : null,
      hintBottom: hb ? Math.round(hb.bottom) : null,
      hintLeft: hb ? Math.round(hb.left) : null,
      hintW: hb ? Math.round(hb.width) : null,
      hintPos: cs ? cs.position : null,
      hintDisplay: cs ? cs.display : null,
      inputTop: ib ? Math.round(ib.top) : null,
      inputBottom: ib ? Math.round(ib.bottom) : null,
      inputLeft: ib ? Math.round(ib.left) : null,
      inputRight: ib ? Math.round(ib.right) : null,
      gap: (hb && ib) ? Math.round(hb.top - ib.bottom) : null,
      headH: head ? Math.round(head.getBoundingClientRect().height) : null,
      vpH: window.innerHeight,
    };
  });
}

(async () => {
  const br = await chromium.launch();

  /* ═══════════════════════════════════════════════════════════
     A. 錯誤訊息必須貼著輸入框（不是貼著下艙）
     ═══════════════════════════════════════════════════════════ */
  for (const vp of [{ w: 1528, h: 742 }, { w: 1440, h: 900 }]) {
    console.log(`\n[A] ${vp.w}×${vp.h} 錯誤訊息貼著輸入框`);
    const { ctx, p, errs } = await openDetail(br, { width: vp.w, height: vp.h });

    await p.click('#symbolInput');
    await p.fill('#symbolInput', '###');
    await p.waitForTimeout(500);
    const g = await geom(p);

    ok(/格式無法辨識/.test(g.hintText || ''), '提示文字確實是錯誤訊息', g.hintText);
    ok(g.hintClass.indexOf('hint-error') >= 0, '帶 hint-error 樣式', g.hintClass);

    /* 這是本測試的核心：距離。修復前是 +492px。 */
    ok(g.gap !== null && g.gap >= 0 && g.gap <= 16,
      '提示就在輸入框正下方（≤16px）', `gap=${g.gap}px`);

    /* 水平方向也要對得上，否則只是「剛好在附近」。 */
    ok(g.hintLeft !== null && g.inputLeft !== null && Math.abs(g.hintLeft - g.inputLeft) <= 12,
      '提示與輸入框左緣對齊', `hint=${g.hintLeft} input=${g.inputLeft}`);

    /* 不能被視窗下緣切掉 —— 修復前它在下艙裡被裁 9px。 */
    ok(g.hintBottom !== null && g.hintBottom <= g.vpH,
      '提示完整落在視窗內（沒有被裁）', `bottom=${g.hintBottom} / vp=${g.vpH}`);

    ok(g.hintPos === 'absolute', '提示是絕對定位的浮層', g.hintPos);

    /* 浮層不得推擠版面：圖表頭高度要與「有沒有錯誤」無關。 */
    await p.fill('#symbolInput', '');
    await p.waitForTimeout(400);
    const clean = await geom(p);
    ok(clean.headH === g.headH,
      '圖表頭高度不因錯誤訊息而改變', `無訊息 ${clean.headH}px / 有訊息 ${g.headH}px`);

    ok(errs.length === 0, '無 console / page 錯誤', errs.join(' | ') || 'clean');
    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     B. 有效輸入時的提示也要貼著（不是只有錯誤才修）
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[B] 1440 有效輸入的提示同樣貼著輸入框');
  {
    const { ctx, p } = await openDetail(br, { width: 1440, height: 900 });
    await p.click('#symbolInput');
    await p.fill('#symbolInput', '0700');
    await p.waitForTimeout(500);
    const g = await geom(p);
    ok(/港股/.test(g.hintText || ''), '顯示港股識別提示', g.hintText);
    ok(g.gap !== null && g.gap >= 0 && g.gap <= 16, '有效輸入的提示也貼著輸入框', `gap=${g.gap}px`);
    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     C. 390 手機版：提示留在卡片內、走正常流向
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[C] 390×844 手機版維持原狀');
  {
    const { ctx, p } = await openDetail(br, { width: 390, height: 844 });
    const g = await geom(p);
    ok(g.hintPos === 'static', '手機上提示仍在正常流向（未被絕對定位）', g.hintPos);
    ok(g.inputTop !== null && g.hintTop !== null && g.hintTop > g.inputTop,
      '手機上提示在輸入框下方（卡片內）', `input=${g.inputTop} hint=${g.hintTop}`);
    const ofx = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    ok(ofx === false, '手機版沒有水平溢出');
    await ctx.close();
  }

  await br.close();

  console.log('\n' + '='.repeat(52));
  console.log(`  搜尋提示位置契約：${pass} 通過 / ${fail} 失敗`);
  if (fail) {
    console.log('  失敗項目：');
    failures.forEach((f) => console.log('   · ' + f));
  }
  console.log('='.repeat(52));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n[E2E 崩潰]', e && e.stack ? e.stack : e);
  process.exit(2);
});
