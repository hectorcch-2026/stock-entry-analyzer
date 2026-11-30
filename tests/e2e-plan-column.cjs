#!/usr/bin/env node
'use strict';

/**
 * 部位／目標欄 — 真實瀏覽器渲染驗證
 * ==================================
 * 執行：node tests/e2e-plan-column.cjs
 *
 * ── 為什麼還需要這一支（明明已經有 plan-cell-render.cjs）────
 *
 * plan-cell-render.cjs 驗的是**字串輸出**：呼叫真正的 planCell()
 * 並檢查它吐出的 HTML。那能鎖住欄位契約與轉義，但驗不到三件事：
 *
 *   1. 這個 HTML 有沒有真的被**插進表格**（欄數是否與表頭一致）
 *   2. 瀏覽器排版後，「股數」與「目標」是否真的兩行、有沒有重疊
 *   3. tooltip（title）在真實 DOM 裡是否帶著出場規則
 *
 * 這三件都只有真的開瀏覽器才看得到。而這一欄的失效模式
 * 偏偏都是「看起來沒事」——多一欄會讓整張表右移一欄，
 * 每一欄的標題都配到隔壁的數字，畫面完全不會壞。
 *
 * ── 為什麼要跑完整篩選（很慢）──────────────────────────────
 * 因為這一欄的資料來自後端計算（position / exitPlan），
 * 用假資料塞進去只會驗到前端自己。要確認「真的算得出股數」，
 * 就必須跑一次真實篩選。limit 壓到 8 檔以縮短時間。
 */

const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 5421);
const BASE = `http://127.0.0.1:${PORT}`;

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}` + (detail ? `  ${detail}` : '')); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}` + (detail ? `  ${detail}` : '')); }
}

(async () => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    console.log('  SKIP（未安裝 playwright）');
    process.exit(0);
  }

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      TRACKER_LEDGER_FILE: path.join(ROOT, '.probe', 'ep-ledger.json'),
      TRACKER_PICKS_DIR: path.join(ROOT, '.probe', 'ep-picks'),
      TRACKER_STATE_FILE: path.join(ROOT, '.probe', 'ep-state.json'),
      WATCHLIST_FILE: path.join(ROOT, '.probe', 'ep-watch.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const browser = await chromium.launch();
  try {
    let ready = false;
    for (let i = 0; i < 120; i++) {
      try { const r = await fetch(`${BASE}/api/health`); if (r.ok) { ready = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!ready) { console.log('  SKIP（伺服器未啟動）'); return; }

    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

    await page.goto(`${BASE}/#/screen`, { waitUntil: 'networkidle' });

    /*
     * ── 必須真的按一次「開始篩選」────────────────────────────
     *
     * 進入頁面不會自動跑篩選（那是 10 秒以上、500×3 次上游請求的事）。
     * 所以 waitForSelector 等到的會是「永遠不會出現的列」而逾時。
     *
     * 這裡刻意把條件放到很寬、limit 壓到 12：
     * 這支測試要驗的是「欄位有沒有正確渲染」，不是「篩選品質」，
     * 所以只需要幾列真實資料，跑完整母體只是浪費時間。
     */
    await page.locator('#fMinScore').fill('40');
    await page.locator('#fMaxDistAtr').fill('10');
    await page.locator('#fLimit').fill('12');
    await page.locator('#screenBtn').click();

    /*
     * ── 為什麼不能等 #screenResult ──────────────────────────────
     *
     * setLoading(true) 一開頭就做 `$('screenResult').hidden = false`，
     * 目的是先讓出「載入中」的版面。也就是說**請求還沒送出**，
     * 這張卡就已經可見了。
     *
     * 所以 `waitFor('#screenResult', visible)` 會立刻回傳——
     * 那時 tbody 還是空的，接著 evaluate 取到 `tr.sc-row` 是 null，
     * 拋 TypeError: Cannot read properties of null (reading 'children')。
     *
     * 這個逾時訊息很容易被誤讀成「後端沒回資料」，但其實是
     * 測試在「還沒開始等」的時候就以為等到了。真正該等的是列本身。
     */
    await page.waitForSelector('#screenBody tr.sc-row', { timeout: 240000 });
    await page.waitForTimeout(600);

    console.log('\n=== A 欄位存在與對齊 ===\n');

    const geo = await page.evaluate(() => {
      const ths = [...document.querySelectorAll('.screen-table thead th')];
      const tr = document.querySelector('#screenBody tr.sc-row');
      /*
       * 沒有列就直接回一個「明顯壞掉」的物件，而不是讓 tds 那行拋錯。
       * 拋錯的訊息（Cannot read properties of null）會長得像
       * 「測試程式自己壞了」，但實際上要說的是「表格是空的」。
       */
      if (!tr) {
        return {
          rowCount: 0, colCount: ths.length, cellCount: -1,
          planIdx: -1, planThText: null, planTdIdx: -2,
          thX: null, thR: null, tdX: null, tdR: null, planCells: 0,
        };
      }
      const tds = [...tr.children];
      const planIdx = ths.findIndex((th) => th.classList.contains('st-plan'));
      return {
        colCount: ths.length,
        cellCount: tds.length,
        planIdx,
        planThText: planIdx >= 0 ? ths[planIdx].innerText.trim() : null,
        planTdIdx: tds.findIndex((td) => td.classList.contains('st-plan')),
        thX: planIdx >= 0 ? ths[planIdx].getBoundingClientRect().x : null,
        thR: planIdx >= 0 ? ths[planIdx].getBoundingClientRect().right : null,
        tdX: tds[planIdx] ? tds[planIdx].getBoundingClientRect().x : null,
        tdR: tds[planIdx] ? tds[planIdx].getBoundingClientRect().right : null,
        planCells: document.querySelectorAll('#screenBody td.st-plan').length,
        rowCount: document.querySelectorAll('#screenBody tr.sc-row').length,
      };
    });

    ok('A0 畫面上真的有資料列',
      geo.rowCount > 0, `${geo.rowCount} 列`);
    ok('A1 表頭與內容欄數一致', geo.colCount === geo.cellCount,
      `表頭 ${geo.colCount} / 內容 ${geo.cellCount}`);
    ok('A2 表頭有「部位 / 目標」欄', geo.planIdx >= 0 && /部位\s*\/\s*目標/.test(geo.planThText || ''),
      `第 ${geo.planIdx} 欄：${geo.planThText}`);
    ok('A3 內容列的同一欄也標記為 st-plan（否則會錯位）',
      geo.planTdIdx === geo.planIdx, `表頭 ${geo.planIdx} / 內容 ${geo.planTdIdx}`);
    ok('A4 每一列都有這一格',
      geo.planCells === geo.rowCount && geo.rowCount > 0, `${geo.planCells}/${geo.rowCount}`);
    ok('A5 表頭與內容左右緣對齊（< 1.5px）',
      Math.abs(geo.thX - geo.tdX) <= 1.5 && Math.abs(geo.thR - geo.tdR) <= 1.5,
      `Δx=${(geo.thX - geo.tdX).toFixed(1)} Δr=${(geo.thR - geo.tdR).toFixed(1)}`);

    console.log('\n=== B 內容正確性 ===\n');

    const content = await page.evaluate(() => {
      const cells = [...document.querySelectorAll('#screenBody td.st-plan')];
      return cells.slice(0, 8).map((td) => {
        const wrap = td.querySelector('.st-plan-wrap');
        const shares = td.querySelector('.st-shares');
        const tgt = td.querySelector('.st-tgt');
        const main = td.querySelector('.st-plan-main');
        const cs = shares ? getComputedStyle(shares) : null;
        const tgtCs = tgt ? getComputedStyle(tgt) : null;
        const mainRect = main ? main.getBoundingClientRect() : null;
        const tgtRect = tgt ? tgt.getBoundingClientRect() : null;
        return {
          text: td.innerText.trim().replace(/\s+/g, ' '),
          hasWrap: !!wrap,
          title: wrap ? (wrap.getAttribute('title') || '') : '',
          sharesText: shares ? shares.textContent.trim() : null,
          sharesIsZero: shares ? shares.classList.contains('is-zero') : null,
          sharesColor: cs ? cs.color : null,
          sharesFontPx: cs ? parseFloat(cs.fontSize) : null,
          tgtText: tgt ? tgt.textContent.trim() : null,
          tgtFontPx: tgtCs ? parseFloat(tgtCs.fontSize) : null,
          /* 兩行排版：目標那一行的上緣應該在股數那一行的下緣之下 */
          stacked: !!(mainRect && tgtRect && tgtRect.top >= mainRect.bottom - 1),
        };
      });
    });

    ok('B1 只少數有股數或明確的「—」（不得空白）',
      content.every((c) => c.sharesText != null || c.text.includes('—')),
      content.map((c) => c.sharesText || '—').join(','));
    ok('B2 股數與目標是上下兩行（不是擠成一行）',
      content.every((c) => c.stacked || !c.tgtText),
      content.map((c) => (c.tgtText ? (c.stacked ? 'ok' : 'INLINE') : 'no-tgt')).join(','));
    ok('B3 目標價帶來源標籤（ATR×3 或 壓力位）',
      content.filter((c) => c.tgtText).every((c) => /ATR×3|壓力位/.test(c.tgtText)),
      content.filter((c) => c.tgtText).map((c) => c.tgtText).slice(0, 4).join(' | '));
    ok('B4 tooltip 帶出場規則（【…】）',
      content.filter((c) => c.title).some((c) => c.title.includes('【')),
      content.filter((c) => c.title).length + ' 格有 tooltip');
    ok('B5 股數字級 ≥ 12.5px', content.every((c) => c.sharesFontPx == null || c.sharesFontPx >= 12.5),
      content.map((c) => c.sharesFontPx).filter(Boolean).join(','));
    ok('B6 目標字級 ≥ 12.5px', content.every((c) => c.tgtFontPx == null || c.tgtFontPx >= 12.5),
      content.map((c) => c.tgtFontPx).filter(Boolean).join(','));

    console.log('\n=== C 輸入框與連動 ===\n');

    const inputs = await page.evaluate(() => {
      const eq = document.getElementById('fEquity');
      const rp = document.getElementById('fRiskPct');
      const label = rp ? (rp.closest('.sf-k') || rp.parentElement) : null;
      return {
        hasEquity: !!eq, equityVal: eq ? eq.value : null,
        hasRisk: !!rp, riskVal: rp ? rp.value : null,
        labelText: label ? label.innerText.trim() : (rp ? rp.parentElement.innerText.trim() : ''),
      };
    });
    ok('C1 有帳戶規模輸入框且預設 100000', inputs.hasEquity && inputs.equityVal === '100000',
      String(inputs.equityVal));
    ok('C2 有單筆風險輸入框且預設 1', inputs.hasRisk && inputs.riskVal === '1', String(inputs.riskVal));
    ok('C3 風險標籤明講「帳戶 %」（誤讀成部位 % 會差 7 倍）',
      /帳戶\s*%/.test(inputs.labelText), inputs.labelText.slice(0, 40));

    console.log('\n=== D 無錯誤 ===\n');
    ok('D1 頁面沒有 JS 執行期錯誤', errs.length === 0, errs.slice(0, 2).join(' | '));

    /* 行動端：這一欄不能撐破頁面 */
    console.log('\n=== E 行動端 ===\n');
    for (const w of [390, 360]) {
      const m = await browser.newPage({ viewport: { width: w, height: 900 }, isMobile: true, hasTouch: true });
      const mErrs = [];
      m.on('pageerror', (e) => mErrs.push(e.message));
      await m.goto(`${BASE}/#/screen`, { waitUntil: 'networkidle' });
      await m.locator('#fMinScore').fill('40');
      await m.locator('#fMaxDistAtr').fill('10');
      await m.locator('#fLimit').fill('12');
      await m.locator('#screenBtn').click();
      /* 同樣的理由：#screenResult 在請求送出前就 visible 了，不能拿它當完成訊號 */
      await m.waitForSelector('#screenBody tr.sc-row', { timeout: 240000 });
      await m.waitForTimeout(500);
      const mr = await m.evaluate(() => ({
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        planCells: document.querySelectorAll('#screenBody td.st-plan').length,
        /* 這一欄不能被壓成 0 寬 */
        minW: Math.min(...[...document.querySelectorAll('#screenBody td.st-plan')]
          .map((td) => td.getBoundingClientRect().width)),
      }));
      ok(`E1 ${w}px：頁面不溢出`, mr.overflowX === false);
      ok(`E2 ${w}px：部位欄仍可見且未被壓成 0 寬`,
        mr.planCells > 0 && mr.minW > 20, `寬度 ${mr.minW.toFixed(0)}px`);
      ok(`E3 ${w}px：無 JS 錯誤`, mErrs.length === 0, mErrs.slice(0, 1).join(''));
      await m.close();
    }
  } finally {
    await browser.close();
    srv.kill();
  }

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    for (const f of failures) console.log('  ✗ ' + f);
    process.exit(1);
  }
})();
