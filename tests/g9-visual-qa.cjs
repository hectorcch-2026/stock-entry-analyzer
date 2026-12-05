'use strict';

/**
 * 閘門 9 — 視覺 Design QA（R2 視覺 P0 批次 B1–B4）
 * ================================================
 *
 * 產出 8 張證據截圖（1440 / 390 各四頁）＋ 可判定的量測，不靠肉眼「好像好了」：
 *
 *   ① `#/predict`（K 線預測，主舞台）        → 1440、390
 *   ② `/?symbol=AAPL` 技術分頁（個股 K 線）  → 1440、390
 *   ③ `#/macro`（宏觀圖表，右欄已收合）      → 1440、390
 *   ④ `#/home` 市場分頁（四大股指共振分數）  → 1440
 *   ⑤ `#/rrg` 手機點格（熱力圖 tooltip）      → 390
 *
 * 量測項目（每頁每視口都驗）：
 *   · 無水平溢出（documentElement.scrollWidth <= clientWidth）
 *   · 無 JS 錯誤
 *   · 390px 頂欄高度 <= 110（B4 前的實測是 145）
 *   · 390px `.wrap` 底部留白 >= 60（避開左下浮動鈕）
 *   · 畫布未被 CSS 縮放（width == clientWidth）
 *
 * 截圖只是給人複核的證據，不參與判定。
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 5314);
const BASE = `http://127.0.0.1:${PORT}`;
const OUT = path.join(__dirname, '..', '.probe');
fs.mkdirSync(OUT, { recursive: true });

const WIDE = { width: 1440, height: 900 };
const NARROW = { width: 390, height: 844 };

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

function startServer() {
  return spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: String(PORT), ENABLE_INPROCESS_CRON: '0' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
}

async function waitUp(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return true;
    } catch { /* 尚未就緒 */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

async function measure(page) {
  return page.evaluate(() => {
    const de = document.documentElement;
    const nav = document.getElementById('mainNav');
    const topbar = document.querySelector('.topbar');
    const wrap = document.querySelector('.wrap');
    const canvases = Array.from(document.querySelectorAll('canvas'))
      .filter((c) => c.clientWidth > 0)
      .map((c) => ({ id: c.id || '(offscreen)', w: c.width, cssW: c.clientWidth }));
    return {
      overflowX: de.scrollWidth - de.clientWidth,
      navH: nav ? Math.round(nav.getBoundingClientRect().height) : null,
      topbarH: topbar ? Math.round(topbar.getBoundingClientRect().height) : null,
      wrapPadBottom: wrap ? getComputedStyle(wrap).paddingBottom : null,
      canvases,
    };
  });
}

(async () => {
  const server = startServer();
  let browser;
  try {
    if (!(await waitUp(60000))) throw new Error(`埠 ${PORT} 的伺服器在 60s 內未就緒`);
    browser = await chromium.launch();

    /* 每頁的探訪流程：navigate → prepare（切分頁等）→ 量測 → 截圖 */
    const PAGES = [
      {
        key: 'predict',
        name: 'K 線預測主舞台',
        goto: '/#/predict',
        wait: '#cmxCanvas',
        prepare: async () => { },
      },
      {
        key: 'stock',
        name: '個股 K 線（技術分頁）',
        goto: '/?symbol=AAPL',
        wait: '#priceChart',
        prepare: async (page) => {
          const tab = await page.$('#tab-tech');
          if (tab) await tab.click();
          await page.waitForTimeout(1200);
        },
      },
      {
        key: 'macro',
        name: '宏觀圖表（右欄收合）',
        goto: '/#/macro',
        wait: '#viewMacro',
        prepare: async (page) => { await page.waitForTimeout(1800); },
      },
      {
        key: 'home',
        name: '主頁市場分頁',
        goto: '/#/home',
        wait: '#tab-home-market',
        prepare: async (page) => {
          await page.click('#tab-home-market');
          await page.waitForTimeout(1500);
        },
      },
    ];

    for (const vp of [WIDE, NARROW]) {
      const ctx = await browser.newContext({ viewport: vp, deviceScaleFactor: 1, serviceWorkers: 'block' });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));

      for (const spec of PAGES) {
        console.log(`\n── ${spec.name} @ ${vp.width} ──`);
        errs.length = 0;
        await page.goto(BASE + spec.goto, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForSelector(spec.wait, { timeout: 40000 }).catch(() => {});
        await page.waitForTimeout(2500);
        await spec.prepare(page);

        const m = await measure(page);
        ok(`${vp.width} ${spec.key} 無水平溢出`, m.overflowX <= 0, `overflowX=${m.overflowX}`);
        ok(`${vp.width} ${spec.key} 無 JS 錯誤`, errs.length === 0, errs.join(' | '));

        if (vp.width === 390) {
          ok(`${spec.name} 390 頂欄 <= 110px`, m.topbarH <= 110, `topbar=${m.topbarH}px nav=${m.navH}px`);
          const pad = parseFloat(m.wrapPadBottom || '0');
          ok(`${spec.name} 390 底部留白 >= 60px`, pad >= 60, `padding-bottom=${pad}px`);
        }

        /* 畫布不得被 CSS 壓縮：只有「畫得比顯示寬」才會變形 */
        const squashed = m.canvases.filter((c) => c.w > 0 && Math.abs(c.w - c.cssW) > 1);
        ok(`${vp.width} ${spec.key} 畫布未被 CSS 縮放`, squashed.length === 0,
          squashed.length ? squashed.map((c) => `${c.id}: ${c.w} vs ${c.cssW}`).join(', ') : `${m.canvases.length} 張`);

        await page.screenshot({ path: path.join(OUT, `g9-${spec.key}-${vp.width}.png`), fullPage: false });
      }
      await ctx.close();
    }

    /* ── ⑥ 手機熱力圖：點個股格必須給出資訊（觸控沒有 hover，不能只靠 tooltip） ── */
    /*
     * 這一頁在觸控裝置上的行為與桌機不同：
     *   · 點「版塊標題帶」→ 展開／收合該版塊
     *   · 點「個股格」    → 彈出 `.tm-mob-card` 預覽卡（再點一次才跳轉）
     * 所以驗收對象是那張預覽卡，不是滑鼠用的 `#rrgTip`。只驗 #rrgTip
     * 會得到「沒出現」的假失敗——那是驗錯了元素，不是功能壞了。
     */
    console.log('\n── #/rrg 手機點格（預覽卡）@ 390 ──');
    {
      /* 必須是「真的觸控裝置」的 context：桌機 Chromium 即使視窗只有
         390px，`pointer: coarse` 仍是 false，程式會走「點一下就跳轉」
         的桌機分支，預覽卡永遠不會出現——那是驗證環境錯，不是功能壞。
         hasTouch + isMobile 才會讓 matchMedia 回 coarse。 */
      const ctx = await browser.newContext({
        viewport: NARROW, deviceScaleFactor: 1, serviceWorkers: 'block',
        isMobile: true, hasTouch: true,
      });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));
      await page.goto(BASE + '/#/rrg', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForSelector('#rrgTmCanvas', { timeout: 40000 });
      await page.waitForTimeout(3000);
      await page.locator('#rrgTmCanvas').scrollIntoViewIfNeeded();
      await page.waitForTimeout(400);

      const box = await page.evaluate(() => {
        const c = document.getElementById('rrgTmCanvas');
        const r = c.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      });

      /* 從上往下掃幾個點：標題帶會展開版塊，個股格才會彈預覽卡。
         掃描終止條件就是「預覽卡出現」，掃不到才是真的壞了。 */
      let card = null;
      for (const fy of [0.55, 0.65, 0.75, 0.85, 0.45]) {
        for (const fx of [0.3, 0.5, 0.7]) {
          await page.touchscreen.tap(box.x + box.w * fx, box.y + box.h * fy);
          await page.waitForTimeout(350);
          card = await page.evaluate(() => {
            const el = document.querySelector('.tm-mob-card');
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { visible: r.width > 0 && r.height > 0, text: (el.textContent || '').trim().slice(0, 120), w: r.width };
          });
          if (card && card.visible) break;
        }
        if (card && card.visible) break;
      }

      ok('手機點個股格後彈出預覽卡（不是 hover-only）', !!card && card.visible,
        card ? `w=${Math.round(card.w)}` : '掃過 15 個點都沒出現');
      ok('預覽卡有實際內容（代碼／漲跌）', !!card && !!card.text, card ? card.text : '');
      ok('rrg 390 無水平溢出',
        await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth) <= 0);
      ok('rrg 390 無 JS 錯誤', errs.length === 0, errs.join(' | '));

      await page.screenshot({ path: path.join(OUT, 'g9-rrg-tap-390.png'), fullPage: false });
      await ctx.close();
    }
  } catch (e) {
    fail++; fails.push('執行異常：' + e.message);
    console.log(`  ✗ 執行異常 — ${e.message}`);
  } finally {
    try { await browser?.close(); } catch { /* 已關 */ }
    try { server.kill('SIGTERM'); } catch { /* 已結束 */ }
  }

  console.log('\n' + '='.repeat(50));
  console.log(`G9 視覺 Design QA：${pass} 通過 / ${fail} 失敗`);
  console.log(`截圖輸出：${OUT}`);
  if (fail) { console.log('失敗項：'); fails.forEach((f) => console.log('  - ' + f)); process.exit(1); }
})();
