'use strict';

/**
 * 閘門 9（可判定版）— K 線軸標與價位標籤不得被畫布邊緣裁切
 * ==========================================================
 *
 * R2 §4（2）要求把「有沒有被切」寫成可判定的條件：
 *
 *   1440 視口下，最左日期標籤左緣 ≥ 0px、最右現價標籤右緣 ≤ 畫布寬。
 *
 * 問題是 Canvas 畫完就是像素，DOM 上什麼都沒有，沒有 rect 可量。
 * 所以這裡反過來做：**在頁面載入前攔截 `fillText`**，記下每一段文字
 * 被畫在哪張畫布、用什麼對齊、實測寬度多少，再換算成 [left, right]。
 * 量到的是畫布上真正落下的座標，不是猜的。
 *
 * ── 兩個必須先講清楚的實況（否則這支測試會自己騙自己）──────
 *
 * ① **個股圖畫在離屏畫布上。** `app.js` 有一張 `baseCanvas`（無 id）當
 *    靜態層快取，畫完再 `drawImage` 貼到 `#priceChart`。所以文字的
 *    `canvas.id` 是空的——不能用 id 認，只能用「裝置像素尺寸」認。
 *
 * ② **同一張畫布會被畫不只一次。** 首次 paint 可能發生在版面還沒穩定
 *    （例如右欄尚未收合）的寬度上，之後 resize 才重畫成最終寬度。
 *    先前版本把兩次 paint 的座標混在一起比，於是量到「右緣 1024 >
 *    畫布 718」這種假警報——1024 是舊寬度那次留下的。
 *
 *    正確做法：只採信「paint 當下的畫布寬度 == 現在看到的寬度」那一組，
 *    而且邊界用**那次 paint 自己的寬度**來判。這樣既不會拿舊座標比新
 *    畫布，也仍然抓得到「真的畫到畫布外」。
 *
 * 兩張畫布都要驗，因為它們是兩支不同的繪圖程式；只修一張、另一張留著
 * 切字，是這種批次最常漏掉的情況：
 *   · #cmxCanvas   ← public/index-kline.js（指數 K 線，導航第一頁）
 *   · #priceChart  ← public/app.js（個股詳情 K 線）
 */

const { chromium } = require('playwright');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 5313);
const BASE = `http://127.0.0.1:${PORT}`;
const VIEW_W = 1440;
const VIEW_H = 900;
const DPR = 1; /* 固定 1：座標即 CSS px，畫布寬度可直接比 */

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

/* 在頁面載入前掛鉤：所有 fillText 都留下畫布身分、對齊、換算後的左右緣 */
const INSTRUMENT = `
(() => {
  if (window.__fillLog) return;
  window.__fillLog = [];
  const proto = CanvasRenderingContext2D.prototype;
  const orig = proto.fillText;
  proto.fillText = function (text, x, y, maxW) {
    try {
      const cv = this.canvas || {};
      const w = this.measureText(String(text)).width;
      const a = this.textAlign || 'start';
      let left, right;
      if (a === 'center') { left = x - w / 2; right = x + w / 2; }
      else if (a === 'right' || a === 'end') { left = x - w; right = x; }
      else { left = x; right = x + w; }
      window.__fillLog.push({
        id: cv.id || '(offscreen)', text: String(text),
        align: a, x: x, w: w, left: left, right: right,
        /* paint 當下的畫布：裝置像素尺寸 + CSS 尺寸。兩者相等才算未被縮放。 */
        cw: cv.width || 0, ch: cv.height || 0,
        cssW: cv.clientWidth || 0, cssH: cv.clientHeight || 0,
      });
    } catch (e) { /* 記錄失敗不影響繪圖 */ }
    return orig.apply(this, arguments);
  };
})();
`;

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

/**
 * 只採信「paint 當下寬度 == 目前畫布寬度」的那一組，並算出界最嚴重者。
 * @param {Array} log    全部 fillText 記錄
 * @param {number} liveW 目前畫布的裝置像素寬（DPR=1 時等於 CSS 寬）
 */
function analyse(log, liveW) {
  const rows = log.filter((r) => r.w > 0 && r.cw === liveW
    /* cssW=0 表示離屏畫布（個股圖的 baseCanvas），它沒有 CSS 盒，
       只能用裝置像素尺寸認身分；座標仍是 CSS px（dpr=1），可直接比。 */
    && (r.cssW === liveW || r.cssW === 0));
  if (!rows.length) return null;
  let minLeft = Infinity, maxRight = -Infinity, worstL = null, worstR = null;
  for (const r of rows) {
    if (r.left < minLeft) { minLeft = r.left; worstL = r; }
    if (r.right > maxRight) { maxRight = r.right; worstR = r; }
  }
  return { n: rows.length, minLeft, maxRight, bound: liveW, worstL, worstR };
}

(async () => {
  const server = startServer();
  let browser;
  try {
    if (!(await waitUp(60000))) throw new Error(`埠 ${PORT} 的伺服器在 60s 內未就緒`);
    browser = await chromium.launch();
    const ctx = await browser.newContext({
      viewport: { width: VIEW_W, height: VIEW_H },
      deviceScaleFactor: DPR,
      serviceWorkers: 'block',
    });
    await ctx.addInitScript(INSTRUMENT);
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));

    /* ────────── 一、指數 K 線（index-kline.js） ────────── */
    console.log('\n── #cmxCanvas（public/index-kline.js）──');
    await page.goto(BASE + '/#/predict', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#cmxCanvas', { timeout: 30000 });
    await page.waitForFunction(() => {
      const c = document.getElementById('cmxCanvas');
      return c && c.__geom && c.clientWidth > 100;
    }, { timeout: 60000 }).catch(() => {});
    /* 版面穩定後再等一下：首屏那次 paint 可能落在舊寬度上（見檔頭 ②）。 */
    await page.setViewportSize({ width: VIEW_W, height: VIEW_H });
    await page.waitForTimeout(2000);

    const idxDim = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      return { w: c.width, h: c.height, cssW: c.clientWidth };
    });
    ok('指數圖畫布未被 CSS 縮放（width = clientWidth）', idxDim.w === idxDim.cssW,
      `width=${idxDim.w} clientWidth=${idxDim.cssW}`);

    const log1 = await page.evaluate(() => window.__fillLog.slice());
    const a1 = analyse(log1, idxDim.w);
    ok('指數圖有量到最終 paint 的文字', !!a1, a1 ? `${a1.n} 段` : '沒有符合的記錄');
    if (a1) {
      ok('指數圖最左文字左緣 ≥ 0', a1.minLeft >= -0.5,
        `minLeft=${a1.minLeft.toFixed(1)}「${a1.worstL.text}」align=${a1.worstL.align}`);
      ok('指數圖最右文字右緣 ≤ 畫布寬', a1.maxRight <= a1.bound + 0.5,
        `maxRight=${a1.maxRight.toFixed(1)} / ${a1.bound}「${a1.worstR.text}」`);
    }

    /* ────────── 二、個股 K 線（app.js #priceChart） ────────── */
    /*
     * 進站方式照 e2e-timeframe 的實測路徑：`/?symbol=AAPL` 之後切到
     * 「技術」子分頁。直接打 `#/detail/AAPL` 雖然路由正確，但那張畫布
     * 在未啟用的子分頁裡 clientWidth 是 0，繪圖根本不會發生。
     */
    console.log('\n── #priceChart（public/app.js，個股詳情）──');
    await page.goto(BASE + '/?symbol=AAPL', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    const tabTech = await page.$('#tab-tech');
    if (tabTech) await tabTech.click();
    await page.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      return c && c.clientWidth > 100 && !!c.__geom;
    }, { timeout: 60000 });
    await page.waitForTimeout(1500);

    const pcDim = await page.evaluate(() => {
      const c = document.getElementById('priceChart');
      return { w: c.width, h: c.height, cssW: c.clientWidth };
    });
    ok('個股圖畫布未被 CSS 縮放（width = clientWidth）', pcDim.w === pcDim.cssW,
      `width=${pcDim.w} clientWidth=${pcDim.cssW}`);

    const log2 = await page.evaluate(() => window.__fillLog.slice());
    /* 這頁只有一張 1038×420 級的畫布：離屏 baseCanvas 與可見畫布同尺寸，
       所以用尺寸就足以把它們全收進來（含被貼上去的靜態層）。 */
    const a2 = analyse(log2, pcDim.w);
    ok('個股圖有量到最終 paint 的文字', !!a2, a2 ? `${a2.n} 段` : '沒有符合的記錄');
    if (a2) {
      ok('個股圖最左文字左緣 ≥ 0', a2.minLeft >= -0.5,
        `minLeft=${a2.minLeft.toFixed(1)}「${a2.worstL.text}」align=${a2.worstL.align}`);
      ok('個股圖最右文字右緣 ≤ 畫布寬', a2.maxRight <= a2.bound + 0.5,
        `maxRight=${a2.maxRight.toFixed(1)} / ${a2.bound}「${a2.worstR.text}」`);

      /* 右側現價標籤：R2 明確要求「最右現價標籤右緣 ≤ 畫布寬」。
         它是「左對齊 + 純數字」的那一類，單獨挑出來驗，避免被其他
         小字（例如右軸刻度）平均掉。 */
      const tags = log2.filter((r) => r.cw === pcDim.w && (r.cssW === pcDim.w || r.cssW === 0)
        && r.align === 'left' && /^\d{1,4}(\.\d+)?$/.test(r.text.trim()));
      if (tags.length) {
        const worst = tags.reduce((m, r) => (r.right > m.right ? r : m), tags[0]);
        ok('個股圖右側價位標籤右緣 ≤ 畫布寬', worst.right <= pcDim.w + 0.5,
          `${tags.length} 個價位標籤，最右「${worst.text}」maxRight=${worst.right.toFixed(1)}`);
      } else {
        ok('個股圖有右側價位標籤可取樣', false, '找不到符合樣式的價位標籤');
      }
    }

    ok('無 JS 錯誤', errs.length === 0, errs.join(' | '));
  } catch (e) {
    fail++; fails.push('執行異常：' + e.message);
    console.log(`  ✗ 執行異常 — ${e.message}`);
  } finally {
    try { await browser?.close(); } catch { /* 已關 */ }
    try { server.kill('SIGTERM'); } catch { /* 已結束 */ }
  }

  console.log('\n' + '='.repeat(50));
  console.log(`K 線標籤夾制（1440）：${pass} 通過 / ${fail} 失敗`);
  if (fail) { console.log('失敗項：'); fails.forEach((f) => console.log('  - ' + f)); process.exit(1); }
})();
