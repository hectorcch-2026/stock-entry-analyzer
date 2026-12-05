/**
 * 六項缺陷修正 — 回歸測試
 *
 * 這六項的共同特徵是「畫面沒有壞掉、console 也沒有錯誤」，
 * 所以只能靠斷言鎖住。每一項都對應一個曾真實發生過的症狀：
 *
 *   A. .tf-btn.active 用了未定義的 --text-1
 *      → 選中的週期按鈕白底白字，看起來像「按了沒反應」
 *   B. #interpLlmSpin 缺初始 hidden
 *      → 開宏觀頁就有一顆永遠在轉、沒人啟動的圈圈
 *   C. .workbench 固定三欄，但右欄 hidden 時仍佔 300px
 *      → 每一頁右邊都空一大塊，中欄被白扣 320px
 *   D. 兩套 .cm-* 前綴衝突（委員會 vs 已下線的跨市場）
 *      → 委員會的卡片吃到跨市場的間距，數值不是自己宣告的
 *   E. MODES 只覆寫 7 個鍵，切模式後殘留上一模式的圖層
 *      → 「先按四工具再按日線結構」，通道與 Fib 還留在圖上
 *   F. canvas 無 DPR 上限；且 setupCanvas 用 Math.max(320, rect.width)
 *      → 高 DPR 手機掉格；390px 上畫布被撐到 640px，整頁溢出 262px
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:5199 node tests/e2e-fixes.cjs
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5199';
const ROOT = path.resolve(__dirname, '..');
const SYMBOL = process.env.SYMBOL || 'AAPL';

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
const appJs = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

(async () => {
  const browser = await chromium.launch();

  /* ---- A. --text-1 不得再被「使用」 ---- */
  console.log('\nA. 未定義 token（--text-1）');
  /* 只檢查實際的 var() 使用；註解裡提到它是在記錄教訓，不算違規。
     先移除 CSS 註解再檢查，否則註解會被誤判成使用。 */
  const cssNoComment = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const uses = (cssNoComment.match(/var\(\s*--text-1\s*\)/g) || []).length;
  ok(uses === 0, 'styles.css 不再使用未定義的 var(--text-1)', `實得 ${uses} 處`);
  ok(/\.tf-btn\.active\s*\{[^}]*background:\s*var\(--text\)/.test(cssNoComment),
    '.tf-btn.active 的底色是 var(--text)');

  /* ---- B. #interpLlmSpin 初始 hidden ---- */
  console.log('\nB. AI 潤飾 spinner 初始狀態');
  const spinTag = (indexHtml.match(/<span[^>]*id="interpLlmSpin"[^>]*>/) || [''])[0];
  ok(/hidden/.test(spinTag), '#interpLlmSpin 標籤帶 hidden', spinTag.slice(0, 70));

  /* ---- C. 三欄 grid 只在桌機寬度成立 ---- */
  console.log('\nC. 右欄欄位（不強制撐開）');
  ok(/\.workbench\s*\{[^}]*grid-template-columns:\s*300px\s+minmax\(0,\s*1fr\)\s*;/.test(cssNoComment),
    '.workbench 預設為兩欄');
  /* 這兩條要合起來看：
     「有包在媒體查詢內」與「沒有裸的規則」是同義的，但要分開驗才有意義。
     裸規則的判定不能用行首比對——CSS 裡縮排兩格是慣例，
     `^\s*\.workbench\.is-rail-right-on\s*\{` 會把媒體查詢內的那條也抓出來。
     正確做法：先把所有 @media 區塊的內容挖掉，再看剩下的部分有沒有它。 */
  const cssWithoutMedia = cssNoComment.replace(/@media[^{]*\{[\s\S]*?\n\}/g, '');
  const bareRule = /\.workbench\.is-rail-right-on\s*\{/.test(cssWithoutMedia);
  ok(!bareRule, '.is-rail-right-on 的三欄規則不是裸的（必須包在媒體查詢內）');
  ok(/@media\s*\(min-width:\s*1181px\)\s*\{[\s\S]{0,300}?\.workbench\.is-rail-right-on/.test(cssNoComment),
    '三欄規則收在 @media (min-width:1181px) 內');

  /* ---- D. cm-* 前綴衝突已解除 ---- */
  console.log('\nD. .cm-* 前綴衝突');
  /* 跨市場那套的專屬類別（只在已下線頁面出現過的）必須絕跡；
     委員會那套（committee.js 在用）必須還在。 */
  const deadPrefixes = ['cm-layercard', 'cm-dual-col', 'cm-priority', 'cm-figcap', 'cm-state-loading'];
  const deadLeft = deadPrefixes.filter((k) => cssNoComment.indexOf('.' + k) >= 0);
  ok(deadLeft.length === 0, '已下線的跨市場 .cm-* 樣式已清除', `殘留 ${deadLeft.join(',') || '無'}`);
  const liveOnes = ['cm-verdict', 'cm-audit', 'cm-levels'];
  const liveMissing = liveOnes.filter((k) => cssNoComment.indexOf('.' + k) < 0);
  ok(liveMissing.length === 0, '委員會仍在用的 .cm-* 樣式保留', `缺少 ${liveMissing.join(',') || '無'}`);

  /* ---- E. MODES 覆蓋全部圖層鍵 ---- */
  console.log('\nE. MODES 完整覆蓋');
  ok(/MODE_EXEMPT\s*=\s*\[/.test(appJs), '有明確的豁免清單 MODE_EXEMPT');
  ok(/function assertModesComplete/.test(appJs), '有 assertModesComplete 契約檢查');
  ok(/assertModesComplete\(\);/.test(appJs), 'init 有實際呼叫契約檢查');

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const warns = [];
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'warning') warns.push(m.text()); });
  page.on('pageerror', (e) => errs.push(e.message));

  try {
    await page.goto(BASE + '/#/stock/' + encodeURIComponent(SYMBOL), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#result:not([hidden])', { timeout: 90000 });
    await page.waitForTimeout(2500);

    const modesWarn = warns.filter((w) => w.indexOf('[MODES]') >= 0);
    ok(modesWarn.length === 0, 'MODES 契約檢查無警告', modesWarn[0] || '');

    /* 實際切換：四工具 → 日線結構，驗證不留殘影 */
    await page.evaluate(() => { const d = document.getElementById('chartLayers'); if (d) d.open = true; });
    await page.waitForTimeout(300);
    const read = () => page.evaluate(() =>
      [...document.querySelectorAll('.tab[data-overlay]')]
        .filter((t) => t.classList.contains('active'))
        .map((t) => t.dataset.overlay).sort()
    );
    const clickMode = async (m) => {
      await page.evaluate((name) => document.querySelector('.mode-btn[data-mode="' + name + '"]').click(), m);
      await page.waitForTimeout(650);
      return read();
    };

    const tools = await clickMode('tools');
    ok(tools.length === 7, '四工具模式開啟 7 顆圖層', tools.join(','));
    const struct = await clickMode('structure');
    const leak = struct.filter((k) => ['cmma', 'fib', 'chan', 'gaps'].indexOf(k) >= 0);
    ok(leak.length === 0, '切回日線結構後四工具圖層不殘留', `殘留 ${leak.join(',') || '無'}`);
    ok(struct.length === 4, '日線結構開啟 4 顆圖層', struct.join(','));

    /* ---- A 的執行期驗證：對比度真的夠 ---- */
    console.log('\nA′. 週期按鈕對比（執行期）');
    const tf = await page.evaluate(() => {
      const el = document.querySelector('.tf-btn.active');
      if (!el) return { missing: true };
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, color: cs.color };
    });
    if (tf.missing) {
      ok(false, '找得到 .tf-btn.active');
    } else {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(tf.bg);
      const lum = (c) => { const v = c / 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      const L = m ? 0.2126 * lum(+m[1]) + 0.7152 * lum(+m[2]) + 0.0722 * lum(+m[3]) : null;
      const cm = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(tf.color);
      const L2 = cm ? 0.2126 * lum(+cm[1]) + 0.7152 * lum(+cm[2]) + 0.0722 * lum(+cm[3]) : null;
      const ratio = (L != null && L2 != null)
        ? +(((Math.max(L, L2) + 0.05) / (Math.min(L, L2) + 0.05))).toFixed(2)
        : null;
      ok(ratio != null && ratio >= 4.5, '選中週期按鈕對比度 ≥ AA 4.5:1',
        `bg=${tf.bg} color=${tf.color} ratio=${ratio}`);
    }
  } finally {
    await page.close();
  }

  /* ---- B′ / C′ / F 的執行期驗證 ---- */
  try {
    console.log('\nB′. 宏觀頁 spinner（執行期）');
    const mp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await mp.goto(BASE + '/#/macro', { waitUntil: 'domcontentloaded' });
      await mp.waitForTimeout(3200);
      const s = await mp.evaluate(() => {
        const el = document.getElementById('interpLlmSpin');
        return el ? { hidden: el.hidden, display: getComputedStyle(el).display } : { missing: true };
      });
      ok(s.hidden === true && s.display === 'none', '開頁時 spinner 不顯示', JSON.stringify(s));
    } finally {
      await mp.close();
    }

    console.log('\nC′. 右欄三態（執行期）');
    /*
     * 這一段驗的是「pulse 三態 → 右欄要不要出現」，**不是**「macro 長什麼樣」。
     *
     * 原本跑在 #/macro 上。v1.0.68 依 D-B 裁決把 macro 併入「收合右欄」
     * （與 screen/tracker/rrg/home 同組），於是 pulse=ok 也只剩兩欄——
     * 那不是三態壞了，是這一頁本來就不該有右欄。
     *
     * 所以載體改成 #/predict：它是唯一刻意保留三欄的路由
     * （e2e-workbench-p0 對它有硬斷言），正好拿來驗三態。
     * macro 的新行為另外在下面一條獨立斷言，避免兩件事綁在一起互相掩護。
     */
    for (const mode of ['ok', 'empty', 'fail']) {
      const cp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      try {
        if (mode === 'fail') await cp.route('**/api/pulse**', (r) => r.abort());
        if (mode === 'empty') {
          await cp.route('**/api/pulse**', (r) => r.fulfill({
            status: 200, contentType: 'application/json', body: JSON.stringify({ items: [] }),
          }));
        }
        await cp.goto(BASE + '/#/predict', { waitUntil: 'domcontentloaded' });
        await cp.waitForTimeout(3800);
        const r = await cp.evaluate(() => {
          const w = document.getElementById('workbench');
          const rail = document.getElementById('railRight');
          const cs = getComputedStyle(w);
          return {
            cols: cs.gridTemplateColumns.split(' ').length,
            hasCls: w.classList.contains('is-rail-right-on'),
            railHidden: rail ? rail.hidden : null,
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        const wantCols = mode === 'ok' ? 3 : 2;
        ok(r.cols === wantCols, `pulse=${mode} → ${wantCols} 欄（右欄${mode === 'ok' ? '有' : '無'}內容）`,
          `實得 ${r.cols} 欄, hasCls=${r.hasCls}, railHidden=${r.railHidden}`);
        ok(r.overflowX === 0, `pulse=${mode} → 無水平溢出`, `實得 ${r.overflowX}`);
      } finally {
        await cp.close();
      }
    }

    /* macro 收合右欄（v1.0.68 / D-B 裁決）
       pulse 有資料也必須維持兩欄 —— 這正是與上面三態相反的方向，
       所以必須獨立一條，否則「收合」與「三態」會互相抵銷而兩者都測不到。 */
    {
      const mpp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      try {
        await mpp.goto(BASE + '/#/macro', { waitUntil: 'domcontentloaded' });
        await mpp.waitForTimeout(3800);
        const rm = await mpp.evaluate(() => {
          const w = document.getElementById('workbench');
          const rail = document.getElementById('railRight');
          return {
            cols: getComputedStyle(w).gridTemplateColumns.split(' ').length,
            railHidden: rail ? rail.hidden : null,
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        ok(rm.cols === 2 && rm.railHidden === true,
          'macro 收合右欄（pulse 有資料也是兩欄）',
          `實得 ${rm.cols} 欄, railHidden=${rm.railHidden}`);
        ok(rm.overflowX === 0, 'macro 收合後無水平溢出', `實得 ${rm.overflowX}`);
      } finally {
        await mpp.close();
      }
    }

    console.log('\nF. DPR 上限與畫布尺寸（執行期）');
    for (const [w, dpr] of [[390, 3], [820, 2], [1180, 2], [1440, 1]]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 }, deviceScaleFactor: dpr });
      const dp = await ctx.newPage();
      try {
        await dp.goto(BASE + '/#/stock/' + encodeURIComponent(SYMBOL), { waitUntil: 'domcontentloaded' });
        await dp.waitForSelector('#result:not([hidden])', { timeout: 90000 });
        await dp.waitForTimeout(2300);
        await dp.click('.sub-tab[data-tab="tech"]');
        await dp.waitForTimeout(1300);

        const r = await dp.evaluate(() => {
          const cv = document.getElementById('priceChart');
          const cw = cv.getBoundingClientRect().width;
          return {
            scale: cw > 0 ? +(cv.width / cw).toFixed(2) : null,
            cvW: Math.round(cw),
            attrW: cv.width,
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        ok(r.scale != null && r.scale <= 2, `${w}px/dpr${dpr}：畫布縮放 ≤ 2`, `實得 ${r.scale}`);
        ok(Math.abs(r.attrW - r.cvW * r.scale) <= 2, `${w}px/dpr${dpr}：canvas 像素寬與 CSS 寬吻合`,
          `attr=${r.attrW} css=${r.cvW} scale=${r.scale}`);
        ok(r.overflowX === 0, `${w}px/dpr${dpr}：無水平溢出`, `實得 ${r.overflowX}`);
      } finally {
        await ctx.close();
      }
    }

    console.log('\nF′. hover 重繪節流（執行期）');
    const hp = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await hp.goto(BASE + '/#/stock/' + encodeURIComponent(SYMBOL), { waitUntil: 'domcontentloaded' });
      await hp.waitForSelector('#result:not([hidden])', { timeout: 90000 });
      await hp.waitForTimeout(2300);
      await hp.click('.sub-tab[data-tab="tech"]');
      await hp.waitForTimeout(1300);
      const t = await hp.evaluate(async () => {
        const cv = document.getElementById('priceChart');
        const r = cv.getBoundingClientRect();
        let rafCount = 0;
        const orig = window.requestAnimationFrame;
        window.requestAnimationFrame = function (fn) { rafCount++; return orig.call(window, fn); };
        for (let i = 0; i < 40; i++) {
          cv.dispatchEvent(new MouseEvent('mousemove', {
            clientX: r.left + 80 + i * 4, clientY: r.top + r.height / 2, bubbles: true,
          }));
        }
        await new Promise((res) => setTimeout(res, 400));
        window.requestAnimationFrame = orig;
        return rafCount;
      });
      ok(t <= 3, '40 次 mousemove 合併成 ≤3 次重繪', `實得 ${t} 次`);
    } finally {
      await hp.close();
    }
  } finally {
    await browser.close();
  }

  ok(errs.length === 0, '無 JS 執行期錯誤', errs.slice(0, 2).join(' | '));

  console.log('\n' + '='.repeat(52));
  console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
  console.log('='.repeat(52));
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  - ' + f));
  }
  process.exit(fail ? 1 : 0);
})();
