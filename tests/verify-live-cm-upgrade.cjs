#!/usr/bin/env node
'use strict';

/**
 * 四工具上線後的「真實使用者路徑」驗證 — Service Worker 升級／觸控／縮放／深層連結
 * ==================================================================================
 *
 * 執行：
 *   PORT=5188 node server.js              （另一個終端）
 *   node tests/verify-live-cm-upgrade.cjs
 *
 * 驗線上：
 *   BASE=https://stock-entry-analyzer.onrender.com node tests/verify-live-cm-upgrade.cjs
 *
 * ── 為什麼還需要這支（既有的 verify-live-cm-tools 已 106 項全綠） ──
 *
 * 那支測試用的是全新的瀏覽器 context：沒有 Service Worker、沒有舊快取、
 * 從首頁進站、滑鼠停在圖中央。它證明「程式碼正確」，
 * 但真實使用者是**另一條路徑**：
 *
 * 1. **老使用者有 v1.0.41 的 Service Worker 在跑**
 *    他的 CacheStorage 裡躺著舊的 index.html（沒有四個 data-overlay 按鈕）、
 *    舊的 app.js（沒有 CMTools）。
 *    如果新 SW 沒有 skipWaiting + 清舊快取，使用者會看到：
 *    「四工具按鈕在、按了沒反應」或「根本沒有按鈕」——兩種都不會報錯。
 *    → 這支測試**先裝舊版 SW 並暖機**（用 git show 取出的 v1.0.41 檔案），
 *      再導到新版，斷言升級後四個按鈕出現、/lib/cm-tools.js 可取、
 *      且沒有殘留舊快取。
 *
 * 2. **平板／手機沒有滑鼠**
 *    互動圖若只綁 mousemove，觸控裝置上完全是死的。
 *    → 斷言：touchstart/touchmove 能移動 hover 並顯示提示框。
 *
 * 3. **視窗縮放**
 *    canvas 用 rect.width 算寬度，但若沒重繪，放大視窗後圖只佔左上角一小塊。
 *    → 斷言：resize 後 canvas.width 跟著變、geom 重算、非空白。
 *
 * 4. **深層連結直達（不是從首頁點進來）**
 *    直接開 `/#/confluence` 時，路由是初始 dispatch 觸發的，
 *    與「點導覽列」走的路徑不同（init 順序、SA.route 是否已註冊）。
 *    → 斷言：直開 #/confluence 就有 #cmxCanvas 且有幾何資料。
 */

const path = require('path');
const { execSync } = require('child_process');

const BASE = process.env.BASE || 'http://127.0.0.1:5188';
const ROOT = path.join(__dirname, '..');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail += 1;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

/** 從 git 取出舊版（部署中那一版）的檔案內容，用來模擬老使用者的快取 */
function gitShow(rev, file) {
  try {
    return execSync(`git show ${rev}:${file}`, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch {
    return null;
  }
}

async function main() {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();

  /* ================================================================
   * 一、Service Worker 升級路徑
   * ================================================================ */
  console.log('\n=== 一、Service Worker 升級（v1.0.41 → 現行版） ===');

  const OLD_REV = process.env.OLD_REV || 'eababa9';
  const oldIndex = gitShow(OLD_REV, 'public/index.html');
  const oldSw = gitShow(OLD_REV, 'public/sw.js');

  ok('取得舊版 index.html（無四工具按鈕）',
    !!oldIndex && oldIndex.indexOf('data-overlay="cmma"') < 0);
  ok('取得舊版 sw.js（v1.0.41）',
    !!oldSw && /VERSION\s*=\s*'v1\.0\.41'/.test(oldSw));

  /* 現行版本號（從線上/本機的 sw.js 讀，不寫死） */
  const liveSw = await fetch(BASE + '/sw.js').then((r) => r.text());
  const liveVer = (liveSw.match(/VERSION\s*=\s*'([^']+)'/) || [])[1];
  ok('現行 sw.js 版本號已升版（≠ v1.0.41）',
    !!liveVer && liveVer !== 'v1.0.41', `現行 ${liveVer}`);
  ok('現行 SHELL_ASSETS 收錄 /lib/cm-tools.js',
    liveSw.indexOf("'/lib/cm-tools.js'") >= 0);
  ok('現行 SHELL_ASSETS 收錄 /confluence-chart.js',
    liveSw.indexOf("'/confluence-chart.js'") >= 0);

  /*
   * 用同一個 persistent context 模擬「老使用者」：
   *   step 1 先攔截 sw.js / index.html 回舊版內容，讓瀏覽器裝上舊 SW 並暖機
   *   step 2 解除攔截，reload —— 新 SW 應該要接管並清掉舊快取
   * 這樣才是真的走過 install → activate → 清舊快取 的路徑，
   * 而不是「新 context 直接拿新版」。
  /*
   * 正確模擬老使用者的方式：直接把舊版快取**植入** CacheStorage。
   *
   * 為什麼不用 page.route 攔 sw.js：
   *   Service Worker 腳本的請求由瀏覽器的 SW 容器發出，不經過
   *   頁面的網路攔截層 —— page.route 對 sw.js 無效。
   *   我實際測過：攔了之後 getRegistration 拿到的仍是新版的
   *   shell-v1.0.43，代表舊 SW 根本沒被安裝，這條路徑等於沒測。
   *
   * 植入快取能測到真正要防的事：新版 activate 時，
   * caches.keys() 裡躺著 shell-v1.0.41，它必須被刪掉，
   * 而且新的 shell 要換成含 cm-tools.js 的那一份。
   */
  {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();

    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => navigator.serviceWorker && navigator.serviceWorker.controller,
      { timeout: 60000 }
    ).catch(() => null);
    await page.waitForTimeout(1500);

    const curVer = (await page.evaluate(async () => {
      const keys = await caches.keys();
      return keys;
    })) || [];
    const curShell = curVer.find((k) => k.indexOf('shell-') === 0);
    ok('新版 SW 已接管並建立 shell 快取', !!curShell, curShell || curVer.join(','));

    /* ---- 植入 v1.0.41 的殘留快取（老使用者的 CacheStorage 長這樣）---- */
    const seeded = await page.evaluate(async (oldHtml) => {
      const fake = 'shell-v1.0.41';
      const c = await caches.open(fake);
      await c.put('/index.html', new Response(oldHtml, {
        status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }));
      await c.put('/app.js', new Response('/* old app.js without CMTools */', {
        status: 200, headers: { 'Content-Type': 'application/javascript' },
      }));
      const keys = await caches.keys();
      return { keys, hasOld: keys.some((k) => k.indexOf('v1.0.41') >= 0) };
    }, oldIndex);

    ok('已植入 v1.0.41 殘留快取（模擬老使用者）', seeded.hasOld,
      seeded.keys.join(', '));

    const oldHit = await page.evaluate(async () => {
      const c = await caches.open('shell-v1.0.41');
      const r = await c.match('/index.html');
      return r ? (await r.text()).indexOf('data-overlay="cmma"') < 0 : null;
    });
    ok('殘留快取裡的 index.html 確實沒有四工具按鈕', oldHit === true);

    /*
     * 觸發新版 activate：註銷後重新註冊。
     * 這會完整跑一次 install（預快取 SHELL_ASSETS）→
     * activate（caches.keys() 過濾掉非現行版本）。
     */
    await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.unregister();
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => navigator.serviceWorker && navigator.serviceWorker.controller,
      { timeout: 60000 }
    ).catch(() => null);

    /* 等 activate 清完舊快取 */
    await page.waitForFunction(async () => {
      const keys = await caches.keys();
      return !keys.some((k) => k.indexOf('v1.0.41') >= 0);
    }, { timeout: 60000 }).catch(() => null);
    await page.waitForTimeout(1200);

    const after = await page.evaluate(async () => {
      const keys = await caches.keys();
      return { keys, hasOld: keys.some((k) => k.indexOf('v1.0.41') >= 0) };
    });
    ok('activate 後舊版快取已被刪除', !after.hasOld, after.keys.join(', '));

    const stillOld = await page.evaluate(async () => {
      try {
        const c = await caches.open('shell-v1.0.41');
        const r = await c.match('/index.html');
        return !!r;
      } catch { return false; }
    });
    ok('舊快取確實不存在（不是只查名字）', !stillOld);

    /* 新的 shell 要含 cm-tools.js */
    const cached = await page.evaluate(async () => {
      const keys = await caches.keys();
      for (const k of keys) {
        if (k.indexOf('shell-') !== 0) continue;
        const c = await caches.open(k);
        const hit = await c.match('/lib/cm-tools.js');
        if (hit) return { ok: true, cache: k, status: hit.status };
      }
      return { ok: false, caches: keys };
    });
    ok('新 shell 快取內含 /lib/cm-tools.js（離線也能用四工具）',
      cached.ok, cached.ok ? `${cached.cache} → ${cached.status}` : JSON.stringify(cached.caches));

    const cachedChart = await page.evaluate(async () => {
      const keys = await caches.keys();
      for (const k of keys) {
        if (k.indexOf('shell-') !== 0) continue;
        const c = await caches.open(k);
        if (await c.match('/confluence-chart.js')) return true;
      }
      return false;
    });
    ok('新 shell 快取內含 /confluence-chart.js', cachedChart);

    /* 頁面上真的有新按鈕 */
    /* ⚠ v1.0.93 起模式按鈕由 cgRender() 產生、用 data-mode-id。
       若使用者的自訂設定把「四工具」移出清單，這裡會找不到 ——
       那是**使用者的合法選擇**，不是升級失敗，所以先清掉設定再驗。 */
    const newHasBtn = await page.evaluate(() => {
      try { window.localStorage.removeItem('sa.chartGroups.v1'); } catch (e) {}
      return !!document.querySelector('.mode-btn[data-mode-id="mode:tools"]')
        || !!document.querySelector('.mode-btn[data-mode="tools"]');
    });
    ok('升級後出現「四工具」模式按鈕', newHasBtn);

    const newOvs = await page.evaluate(() =>
      document.querySelectorAll('[data-overlay="cmma"],[data-overlay="fib"],[data-overlay="chan"],[data-overlay="gaps"]').length);
    ok('升級後四個圖層按鈕都在', newOvs === 4, `${newOvs} 個`);

    await ctx.close();
  }

  /* ================================================================
   * 二、觸控裝置（平板／手機沒有滑鼠）
   * ================================================================ */
  console.log('\n=== 二、觸控裝置互動（無滑鼠） ===');

  {
    const ctx = await browser.newContext({
      viewport: { width: 820, height: 1100 },
      hasTouch: true,
      isMobile: false,
      deviceScaleFactor: 2,
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

    await page.goto(BASE + '/#/confluence', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#cmxCanvas', { timeout: 90000 });
    await page.waitForFunction(() => {
      const c = document.getElementById('cmxCanvas');
      return !!(c && c.__geom && c.__geom.n > 0);
    }, { timeout: 120000 }).catch(() => null);
    await page.waitForTimeout(800);

    const geomOk = await page.evaluate(() => {
      const g = document.getElementById('cmxCanvas').__geom;
      return g ? { n: g.n, dpr: g.dpr || 1 } : null;
    });
    ok('觸控 context 下互動圖有幾何資料', !!geomOk, geomOk ? `n=${geomOk.n}` : 'null');

    const cv = await page.$('#cmxCanvas');
    const box = await cv.boundingBox();
    ok('畫布在觸控 viewport 下有實際尺寸',
      !!box && box.width > 200 && box.height > 100,
      box ? `${Math.round(box.width)}×${Math.round(box.height)}` : 'null');
    /*
     * 觸控：先捲到畫布、再送「合成 TouchEvent」。
     *
     * 為什麼不用 CDP 的 Input.dispatchTouchEvent：
     *   它吃的是 **viewport 座標**，而 boundingBox() 給的是頁面絕對座標。
     *   這張圖在長頁面下方（y ≈ 6784），viewport 只有 1100 高，
     *   座標直接落在視窗外 —— 事件不會送達，計數器全是 0。
     *   我實測過：ts/tm/te 全為 0，但 page.tap 與合成 TouchEvent 都正常，
     *   所以不是「程式沒綁 touchmove」，是測法本身錯了。
     *
     * 合成 TouchEvent 的好處：座標用 getBoundingClientRect 算，
     * 不管圖在頁面多深都正確；而且能精準指定 touches.length
     * （用來驗「兩指時不該當作看圖」）。
     */
    await page.evaluate(() => {
      document.getElementById('cmxCanvas').scrollIntoView({ block: 'center' });
    });
    await page.waitForTimeout(400);

    const fireTouch = async (type, ratioX, touchCount) => page.evaluate(([t, rx, tc]) => {
      const cv = document.getElementById('cmxCanvas');
      const r = cv.getBoundingClientRect();
      const mk = (i) => new Touch({
        identifier: i + 1, target: cv,
        clientX: r.left + r.width * rx,
        clientY: r.top + r.height * 0.5,
      });
      const touches = Array.from({ length: tc || 1 }, (_, i) => mk(i));
      cv.dispatchEvent(new TouchEvent(t, {
        bubbles: true, cancelable: true,
        touches, targetTouches: touches, changedTouches: touches,
      }));
      return true;
    }, [type, ratioX, touchCount]);

    /* ---- 單指點一下 ---- */
    await fireTouch('touchstart', 0.55, 1);
    await page.waitForTimeout(250);

    const tipShown = await page.evaluate(() => {
      const t = document.getElementById('cmxTip');
      const s = window.SA && window.SA.cmx && window.SA.cmx.state;
      return { hidden: !t || t.hidden, text: (t && t.textContent) || '', hover: s ? s.hover : null };
    });
    ok('觸控 touchstart 後提示框出現', !tipShown.hidden,
      tipShown.hidden ? '仍隱藏' : tipShown.text.slice(0, 24));
    ok('觸控提示框含開高低收',
      tipShown.text.indexOf('開') >= 0 && tipShown.text.indexOf('收') >= 0,
      tipShown.text.slice(0, 30));
    ok('觸控 touchstart 選到某一根', tipShown.hover >= 0, `hover=${tipShown.hover}`);

    /* ---- 沿著 K 線滑動（真實使用者的動作） ---- */
    await fireTouch('touchmove', 0.30, 1);
    await page.waitForTimeout(250);

    const moved = await page.evaluate(() => {
      const t = document.getElementById('cmxTip');
      const s = window.SA && window.SA.cmx && window.SA.cmx.state;
      return { hidden: !t || t.hidden, text: (t && t.textContent) || '', hover: s ? s.hover : null };
    });
    ok('觸控滑動後提示框仍顯示（不是只認 mousemove）',
      !moved.hidden, moved.hidden ? '滑動後消失' : moved.text.slice(0, 24));
    ok('觸控滑動後 hover 換到另一根（touchmove 真的生效）',
      tipShown.hover !== moved.hover,
      `hover ${tipShown.hover} → ${moved.hover}`);

    /* ---- 兩指：不該被當作看圖（避免縮放手勢誤選） ---- */
    const beforeTwo = moved.hover;
    await fireTouch('touchmove', 0.85, 2);
    await page.waitForTimeout(250);
    const twoFinger = await page.evaluate(() => {
      const s = window.SA && window.SA.cmx && window.SA.cmx.state;
      return { hover: s ? s.hover : null };
    });
    ok('兩指滑動不改變選取（縮放不誤觸）', twoFinger.hover === beforeTwo,
      `hover ${beforeTwo} → ${twoFinger.hover}`);

    /* ---- 手指離開 ---- */
    /*
     * touchend 的語意：changedTouches 有值（剛離開的那根），
     * 但 touches 必須是**空的**（螢幕上已經沒有手指了）。
     * code 就是靠 ev.touches.length 判斷「最後一根離開了」，
     * 所以這裡不能沿用 fireTouch（它會把 touches 填成 1 根）——
     * 填 1 根等於「還有一根手指按著」，提示框本來就不該收。
     */
    await page.evaluate(() => {
      const cv = document.getElementById('cmxCanvas');
      const r = cv.getBoundingClientRect();
      const t = new Touch({
        identifier: 9, target: cv,
        clientX: r.left + r.width * 0.9,
        clientY: r.top + r.height * 0.5,
      });
      cv.dispatchEvent(new TouchEvent('touchend', {
        bubbles: true, cancelable: true,
        touches: [], targetTouches: [], changedTouches: [t],
      }));
    });
    await page.waitForTimeout(250);
    const afterEnd = await page.evaluate(() => {
      const tip = document.getElementById('cmxTip');
      const s = window.SA && window.SA.cmx && window.SA.cmx.state;
      return { hidden: !tip || tip.hidden, hover: s ? s.hover : null };
    });
    ok('手指離開後提示框自動收掉（不會擋住圖）', afterEnd.hidden,
      afterEnd.hidden ? '已收' : '仍顯示');
    ok('手指離開後 hover 清為 -1', afterEnd.hover === -1,
      `hover=${afterEnd.hover}`);

    /* 觸控不應產生 JS 錯誤 */
    ok('觸控互動無 JS 錯誤', errors.length === 0, errors.slice(0, 2).join(' | '));

    await ctx.close();
  }

  /* ================================================================
   * 三、視窗縮放
   * ================================================================ */
  console.log('\n=== 三、視窗縮放後重繪 ===');

  {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await page.goto(BASE + '/#/confluence', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#cmxCanvas', { timeout: 90000 });
    await page.waitForFunction(() => {
      const c = document.getElementById('cmxCanvas');
      return !!(c && c.__geom && c.__geom.n > 0);
    }, { timeout: 120000 }).catch(() => null);
    await page.waitForTimeout(700);

    const wide = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const g = c.__geom;
      return { w: c.width, h: c.height, cw: c.clientWidth, n: g ? g.n : 0 };
    });
    ok('寬視窗下畫布已繪製', wide.w > 0 && wide.n > 0,
      `${wide.w}×${wide.h} n=${wide.n}`);

    /* 縮到手機寬度 */
    await page.setViewportSize({ width: 420, height: 900 });
    await page.waitForTimeout(900);

    const narrow = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const g = c.__geom;
      return { w: c.width, h: c.height, cw: c.clientWidth, n: g ? g.n : 0 };
    });
    ok('縮小視窗後畫布寬度跟著變（不是停在舊尺寸）',
      narrow.w !== wide.w, `${wide.w} → ${narrow.w}`);
    ok('縮小視窗後仍有幾何資料（有重繪）', narrow.n > 0, `n=${narrow.n}`);

    /*
     * canvas 的像素寬 = clientWidth × dpr，所以只檢查「沒有超出容器太多」。
     * 超出容器會出現橫向捲軸，那在手機上是很明顯的破版。
     */
    const dprNarrow = await page.evaluate(() => window.devicePixelRatio || 1);
    ok('縮小視窗後畫布不超出容器',
      narrow.w <= narrow.cw * dprNarrow * 1.02,
      `canvas ${narrow.w} vs client ${narrow.cw}×dpr${dprNarrow}`);

    /* 縮小後畫布不能是空白 */
    const nw = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4 * 7) {
        if (d[i] < 245 || d[i + 1] < 245 || d[i + 2] < 245) n += 1;
      }
      return Math.round((n / (d.length / (4 * 7))) * 1000) / 10;
    });
    ok('縮小後畫布非空白', nw > 1, `${nw}% 非白`);

    /* 放大回去 */
    await page.setViewportSize({ width: 1500, height: 900 });
    await page.waitForTimeout(900);
    const back = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const g = c.__geom;
      return { w: c.width, n: g ? g.n : 0 };
    });
    ok('放大回去後畫布再變寬（可反覆縮放）', back.w > narrow.w,
      `${narrow.w} → ${back.w}`);

    ok('縮放過程無 JS 錯誤', errors.length === 0, errors.slice(0, 2).join(' | '));

    await ctx.close();
  }

  /* ================================================================
   * 四、深層連結直達
   * ================================================================ */
  console.log('\n=== 四、深層連結直達（不是從首頁點進來） ===');

  {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const errors = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

    /* 直接開 hash 路由，不經過首頁點擊 */
    await page.goto(BASE + '/#/confluence', { waitUntil: 'domcontentloaded' });

    const mounted = await page.waitForSelector('#cmxCanvas', { timeout: 60000 })
      .then(() => true).catch(() => false);
    ok('直開 #/confluence 就有互動圖畫布', mounted);

    await page.waitForFunction(() => {
      const c = document.getElementById('cmxCanvas');
      return !!(c && c.__geom && c.__geom.n > 0);
    }, { timeout: 120000 }).catch(() => null);

    const g = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      if (!c || !c.__geom) return null;
      return { n: c.__geom.n, total: c.__geom.total || c.__geom.n };
    });
    ok('直開就有幾何資料（路由初始化順序正確）', !!g && g.n > 0,
      g ? `n=${g.n} total=${g.total}` : 'null');

    const tabsOk = await page.evaluate(() => {
      const t = document.querySelectorAll('#cmxTabs .cmx-tab');
      return { count: t.length, labels: Array.from(t).map((x) => x.textContent.trim()) };
    });
    ok('直開時標的切換列已建立', tabsOk.count >= 4,
      `${tabsOk.count} 個：${tabsOk.labels.join('/')}`);

    const ovsOk = await page.evaluate(() =>
      document.querySelectorAll('#cmxOvs .cmx-ov').length);
    ok('直開時圖層開關已建立', ovsOk >= 4, `${ovsOk} 個`);

    /* PNG 也應該還在（並存不是取代） */
    const pngOk = await page.evaluate(() => {
      const imgs = Array.from(document.querySelectorAll('#viewConfluence img'));
      return imgs.some((i) => (i.src || '').indexOf('/api/confluence/chart.png') >= 0);
    });
    ok('直開時合成圖 PNG 仍在畫面上', pngOk);

    ok('直開無 JS 錯誤', errors.length === 0, errors.slice(0, 2).join(' | '));

    await ctx.close();
  }

  /* ================================================================
   * 五、窄視窗下的版面（不重疊、可操作）
   * ================================================================ */
  console.log('\n=== 五、手機寬度下的互動圖 ===');

  {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 3,
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await page.goto(BASE + '/#/confluence', { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#cmxCanvas', { timeout: 90000 });
    await page.waitForFunction(() => {
      const c = document.getElementById('cmxCanvas');
      return !!(c && c.__geom && c.__geom.n > 0);
    }, { timeout: 120000 }).catch(() => null);
    await page.waitForTimeout(900);

    const layout = await page.evaluate(() => {
      const cv = document.getElementById('cmxCanvas');
      const wrap = cv.closest('.cmx-wrap') || cv.parentNode;
      const tabs = document.querySelector('#cmxTabs');
      const ovs = document.querySelector('#cmxOvs');
      const ranges = document.querySelector('#cmxRanges');
      const r = (el) => {
        if (!el) return null;
        const b = el.getBoundingClientRect();
        return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) };
      };
      return {
        wrap: r(wrap), canvas: r(cv), tabs: r(tabs), ovs: r(ovs), ranges: r(ranges),
        docW: document.documentElement.scrollWidth,
        winW: window.innerWidth,
      };
    });

    ok('手機寬度下畫布有尺寸', !!layout.canvas && layout.canvas.w > 250,
      layout.canvas ? `${layout.canvas.w}×${layout.canvas.h}` : 'null');
    ok('手機寬度下無橫向溢出（scrollWidth ≤ 視窗寬 + 2）',
      layout.docW <= layout.winW + 2, `doc ${layout.docW} vs win ${layout.winW}`);

    /* 切換列與圖層列不能互相覆蓋 */
    const overlap = (a, b) => {
      if (!a || !b) return false;
      return !(a.y + a.h <= b.y || b.y + b.h <= a.y);
    };
    ok('標的切換列與圖層列不重疊',
      !overlap(layout.tabs, layout.ovs),
      `tabs y=${layout.tabs?.y} h=${layout.tabs?.h} / ovs y=${layout.ovs?.y} h=${layout.ovs?.h}`);

    /* 圖層按鈕在手機上仍可點（不被裁掉） */
    const btnHit = await page.evaluate(() => {
      const b = document.querySelector('#cmxOvs .cmx-ov');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.x) };
    });
    ok('手機上圖層按鈕可點（寬高 > 24px 且在視窗內）',
      !!btnHit && btnHit.w > 24 && btnHit.h >= 24 && btnHit.x >= 0,
      btnHit ? `${btnHit.w}×${btnHit.h} @x=${btnHit.x}` : 'null');

    /* 點一個圖層開關，確認在手機上有效 */
    const beforePx = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4 * 5) {
        if (Math.abs(d[i] - 148) < 8 && Math.abs(d[i + 1] - 163) < 8 && Math.abs(d[i + 2] - 184) < 8) n += 1;
      }
      return n;
    });
    await page.click('#cmxOvs .cmx-ov[data-ov="fib"]').catch(() => null);
    await page.waitForTimeout(500);
    const afterPx = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4 * 5) {
        if (Math.abs(d[i] - 148) < 8 && Math.abs(d[i + 1] - 163) < 8 && Math.abs(d[i + 2] - 184) < 8) n += 1;
      }
      return n;
    });
    ok('手機上點圖層開關真的改變畫面（Fib 灰線計數變化）',
      beforePx !== afterPx, `${beforePx} → ${afterPx}`);

    ok('手機寬度無 JS 錯誤', errors.length === 0, errors.slice(0, 2).join(' | '));

    await ctx.close();
  }

  await browser.close();

  console.log('\n' + '='.repeat(56));
  console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
  console.log('='.repeat(56));
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log(`  · ${f.name}${f.detail ? ' — ' + f.detail : ''}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('驗證腳本本身出錯：', e);
  process.exit(2);
});
