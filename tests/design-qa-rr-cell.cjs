'use strict';

/**
 * 角色六 Design QA — 盈虧比數值格四視口驗收（rtpxcB 技術債第 4 筆）
 * =================================================================
 *
 * 這一支要回答的問題只有一個，而且必須是「可判定的」：
 *
 *   `0.58 : 1（現價）` 這一行，在 1440 / 1180 / 820 / 390 四個寬度下
 *   有沒有折行、被裁切、或溢出格子？
 *
 * ── 為什麼不能只截圖給人看 ────────────────────────────────
 * 上一輪的驗收寫成「重點看 390px 是否換行錯位」。這種句子沒有通過
 * 條件，下一輪只能靠肉眼說「好像好了」。這裡把三種失效各自變成
 * 一個數字：
 *
 *   ① 折行：inline 元素的 getClientRects() 一個 line box 一個 rect，
 *      所以 rect 數 > 1 就是折行。比對高度可靠（不用猜 line-height）。
 *   ② 裁切：scrollWidth > clientWidth（含 1px 次像素容差）。
 *   ③ 溢出：格子的 getBoundingClientRect 右緣必須在卡片內，
 *      且 hint 底緣不得低於格子底緣。
 *
 * 四視口都必須 0 折行、0 裁切、0 溢出；任一項不符即整體失敗。
 * 截圖純粹是給人複核的證據，不參與判定。
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 5312);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = path.join(__dirname, '..', '.probe');
fs.mkdirSync(OUT, { recursive: true });

const VIEWPORTS = [
  { w: 1440, h: 900 },
  { w: 1180, h: 900 },
  { w: 820, h: 1180 },
  { w: 390, h: 844 },
];

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

/* 只餵 levels，其餘沿用一份「可執行」的 actionPlan 骨架 */
const PLAN = {
  ok: true,
  actionCode: 'BREAKOUT_CONFIRM',
  actionLabel: '🟢 突破確認 / 順勢跟進',
  actionShort: '突破確認',
  actionIcon: '🟢',
  actionTone: 'pos',
  actionHint: '型態已成立，關鍵在停損是否守住',
  oneLineSummary: 'VCP 四條門檻全數成立（4/4），今日突破；但跌破 325.61 需無條件出場（-7.3%）',
  setup: { code: 'BREAKOUT_CONFIRM', label: '突破確認 / 順勢跟進', short: '突破確認', why: 'VCP 四條門檻全數成立（4/4）', shadowed: false },
  vetoed: false, vetoes: [], primaryVeto: null,
  regime: { known: true, multiplier: 0.5, capped: true, temperature: 'cold', label: '壓力', summary: null },
  sizing: {
    applicable: true, shares: 72, amount: 24431.76, positionPct: 24.4,
    riskPerShare: 13.72, riskBudget: 1000, actualRiskPct: 0.99, capped: false,
    note: '實際風險 0.99%，符合 1% 預算', equity: 100000, equityAssumed: true,
    riskPct: 0.5, baseRiskPct: 1,
  },
  suggestedShares: 72,
  suggestedAmount: 24431.76,
  levels: {
    entryLower: 333.59, entryUpper: 339.33, stop: 325.61, target: 341.36,
    price: 326.59,
    /* 實測 VRSN 口徑：現價 0.58、買區 1.77 —— 兩個數字差 3 倍，是折行的最壞情況 */
    riskReward: 1.77, riskRewardAtPrice: 0.58, riskRewardAtZone: 1.77,
    rrStatus: 'ok', entryZoneState: 'above',
    stopDistancePct: 7.28, upsidePct: 3.44,
  },
  primaryConflict: null,
  caveats: ['現價 326.59 已高於買區上緣 315.66（+3.5%），需等回檔才落在價位內'],
  scoreConsistency: null,
  inputs: {},
};

function startServer() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), ENABLE_INPROCESS_CRON: '0' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return child;
}

async function waitUp(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch { /* 還沒起來 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

(async () => {
  const server = startServer();
  let browser;
  try {
    if (!(await waitUp(60000))) throw new Error(`埠 ${PORT} 的伺服器在 60s 內未就緒`);
    browser = await chromium.launch();

    for (const vp of VIEWPORTS) {
      console.log(`\n── ${vp.w} × ${vp.h} ──`);
      const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h }, serviceWorkers: 'block' });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));

      await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(800);

      await page.evaluate((plan) => {
        document.getElementById('welcome').hidden = true;
        document.getElementById('result').hidden = false;
        window.SA.renderActionSummary({ meta: { symbol: 'VRSN', currency: 'USD', price: 326.59 }, actionPlan: plan });
      }, PLAN);
      await page.waitForTimeout(200);

      const m = await page.evaluate(() => {
        const grid = document.getElementById('actionGrid');
        const card = document.getElementById('actionSummaryCard');
        if (!grid || !card) return { error: '找不到 #actionGrid / #actionSummaryCard' };
        const cells = Array.from(grid.querySelectorAll('.ag-cell'));
        const cell = cells.find((el) => (el.querySelector('.ag-k')?.textContent || '').trim() === '盈虧比');
        if (!cell) return { error: '找不到「盈虧比」格子' };
        const v = cell.querySelector('.ag-v');
        const h = cell.querySelector('.ag-h');
        const cr = card.getBoundingClientRect();
        const ccr = cell.getBoundingClientRect();
        const hr = h ? h.getBoundingClientRect() : null;
        /* inline 元素：每個 line box 一個 rect。> 1 就是折行。 */
        const hintLines = h ? h.getClientRects().length : 0;
        const valueLines = v ? v.getClientRects().length : 0;
        return {
          vText: (v?.textContent || '').trim(),
          hText: (h?.textContent || '').trim(),
          hintLines,
          valueLines,
          cellScrollW: cell.scrollWidth,
          cellClientW: cell.clientWidth,
          cellRight: ccr.right,
          cardRight: cr.right,
          cellLeft: ccr.left,
          cardLeft: cr.left,
          hintBottom: hr ? hr.bottom : null,
          cellBottom: ccr.bottom,
          docOverflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          gridOverflowX: grid.scrollWidth - grid.clientWidth,
        };
      });

      if (m.error) { ok(`${vp.w}px 找到盈虧比格子`, false, m.error); await ctx.close(); continue; }

      ok(`${vp.w}px 主值是現價口徑 0.58 : 1`, m.vText.indexOf('0.58') >= 0, `v="${m.vText}"`);
      ok(`${vp.w}px hint 標明「現價」且保留買區 1.77`, m.hText.indexOf('現價') >= 0 && m.hText.indexOf('1.77') >= 0, `h="${m.hText}"`);
      ok(`${vp.w}px 主值單行`, m.valueLines === 1, `${m.valueLines} 個 line box`);
      ok(`${vp.w}px hint 單行（不折行）`, m.hintLines === 1, `${m.hintLines} 個 line box`);
      ok(`${vp.w}px 格子無水平裁切`, m.cellScrollW <= m.cellClientW + 1, `scrollW=${m.cellScrollW} clientW=${m.cellClientW}`);
      ok(`${vp.w}px 格子未溢出卡片`, m.cellRight <= m.cardRight + 0.5 && m.cellLeft >= m.cardLeft - 0.5,
        `cell=[${m.cellLeft.toFixed(1)},${m.cellRight.toFixed(1)}] card=[${m.cardLeft.toFixed(1)},${m.cardRight.toFixed(1)}]`);
      ok(`${vp.w}px hint 未超出格子底部`, m.hintBottom == null || m.hintBottom <= m.cellBottom + 0.5,
        `hintBottom=${m.hintBottom?.toFixed(1)} cellBottom=${m.cellBottom.toFixed(1)}`);
      ok(`${vp.w}px 無頁面水平溢出`, m.docOverflowX <= 0, `overflowX=${m.docOverflowX}`);
      ok(`${vp.w}px 無 JS 錯誤`, errs.length === 0, errs.join(' | '));

      /* 截圖前把卡片捲進視野：整頁 top 截圖會把重點切在畫面外，
         再把「證據」變成另一張需要人猜的圖。 */
      await page.locator('#actionSummaryCard').scrollIntoViewIfNeeded();
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(OUT, `design-qa-rr-${vp.w}.png`), fullPage: false });
      await ctx.close();
    }
  } catch (e) {
    fail++;
    fails.push('執行異常：' + e.message);
    console.log(`  ✗ 執行異常 — ${e.message}`);
  } finally {
    try { await browser?.close(); } catch { /* 已關 */ }
    try { server.kill('SIGTERM'); } catch { /* 已結束 */ }
  }

  console.log('\n' + '='.repeat(50));
  console.log(`Design QA（盈虧比格 · 四視口）：${pass} 通過 / ${fail} 失敗`);
  if (fail) { console.log('失敗項：'); fails.forEach((f) => console.log('  - ' + f)); process.exit(1); }
})();
