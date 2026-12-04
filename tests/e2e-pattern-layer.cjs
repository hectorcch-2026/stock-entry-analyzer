/* 進場型態圖層：端對端驗證
 *
 * ── 這支在防什麼 ────────────────────────────────────────────
 * 單元測試（tests/pattern-core-unit.cjs）已經證明「演算法算得對」。
 * 但圖層能不能用，卡的是另一組東西——而那一組**全部不會報錯**：
 *
 *   · index.html 忘了加 <script src="/lib/pattern-core.js">
 *     → window.PatternCore 是 undefined，圖層鈕點了、亮了，
 *       但一個菱形都不畫，console 完全乾淨。
 *   · index.html 加了按鈕但忘了加進 state.overlays
 *     → app.js 的 .tab 點擊迴圈 key 對不上，點了完全沒反應。
 *   · app.js 忘了把 patterns 掛進 __geom
 *     → 圖畫對了，但任何自動化驗證都讀不到（包含這支測試）。
 *   · 圖例忘了加，或加了但沒判斷「真的有命中」
 *     → 圖例出現「◆ VCP 突破」而圖上沒有菱形，使用者以為圖壞了。
 *   · sw.js 的 SHELL_ASSETS 漏收 pattern-core.js
 *     → 線上正常、離線時型態全消失。
 *
 * 這五種都是「功能安靜地不見」，不是拋例外。所以這支測試不是
 * 「再測一次演算法」，而是把「接線」逐條釘住。
 */
'use strict';

const assert = require('assert');
const { chromium } = require('playwright');

const PORT = process.env.PORT || 5199;
const BASE = 'http://127.0.0.1:' + PORT;

let pass = 0, fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

console.log('\n=== 進場型態圖層：端對端驗證 ===\n');

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));

  try {
    /* ── 載入首頁並進到個股詳情（圖表在那裡） ─────────────── */
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });

    /* 等 SA 就緒後直接叫出一個標的的詳情頁，比點 UI 穩定 */
    await page.waitForFunction(() => window.SA && typeof window.SA.api === 'function', null, { timeout: 20000 });

    /* ══════════════════════════════════════════════════════
     * [1] 資產與全域物件是否真的載入
     * ══════════════════════════════════════════════════════ */
    console.log('[1] 資產載入');

    const assetOk = await page.evaluate(async () => {
      const r = await fetch('/lib/pattern-core.js', { cache: 'no-store' });
      return { status: r.status, len: (await r.text()).length };
    });
    ok(assetOk.status === 200, '/lib/pattern-core.js 可取得', 'HTTP ' + assetOk.status);
    ok(assetOk.len > 10000, '檔案內容完整（非空殼）', assetOk.len + ' bytes');

    const coreOk = await page.evaluate(() => ({
      has: !!window.PatternCore,
      scan: !!(window.PatternCore && window.PatternCore.scanPatterns),
      types: window.PatternCore ? Object.keys(window.PatternCore.PATTERN_TYPES) : [],
      order: window.PatternCore ? window.PatternCore.PATTERN_ORDER : [],
    }));
    ok(coreOk.has, 'window.PatternCore 已載入');
    ok(coreOk.scan, 'scanPatterns 可用');
    ok(coreOk.types.length === 4, '四種型態都定義了', coreOk.types.join(','));
    ok(coreOk.order.length === 4, 'PATTERN_ORDER 有 4 項', coreOk.order.join('→'));

    /* script 標籤必須在 app.js 之前 */
    const order = await page.evaluate(() => {
      const srcs = Array.prototype.map.call(
        document.querySelectorAll('script[src]'), (s) => s.getAttribute('src'));
      return { pat: srcs.indexOf('/lib/pattern-core.js'), app: srcs.indexOf('/app.js') };
    });
    ok(order.pat >= 0, 'index.html 有引入 pattern-core.js');
    ok(order.pat < order.app, 'pattern-core.js 排在 app.js 之前',
      'pattern@' + order.pat + ' < app@' + order.app);

    /* ══════════════════════════════════════════════════════
     * [2] 圖層按鈕
     * ══════════════════════════════════════════════════════ */
    console.log('');
    console.log('[2] 圖層按鈕');

    const btn = await page.evaluate(() => {
      const b = document.querySelector('.tab[data-overlay="pattern"]');
      if (!b) return null;
      return {
        text: b.textContent.trim(),
        title: b.getAttribute('title') || '',
        active: b.classList.contains('active'),
      };
    });
    ok(btn !== null, '「進場型態」按鈕存在');
    if (btn) {
      ok(btn.text === '進場型態', '按鈕文字正確', btn.text);
      ok(/VCP/.test(btn.title) && /威科夫/.test(btn.title),
        'title 說明四種型態', btn.title.slice(0, 40) + '…');
      ok(btn.active === false, '預設關閉（不與既有 13 層搶畫面）');
    }

    /* 圖層總數：14 個資料圖層（不含 AI 工具鈕） */
    const tabs = await page.evaluate(() => {
      const all = Array.prototype.map.call(
        document.querySelectorAll('.tab-group .tab'), (b) => b.dataset.overlay);
      return {
        withOverlay: all.filter(Boolean),
        total: document.querySelectorAll('.tab-group .tab').length,
      };
    });
    ok(tabs.withOverlay.length === 14, '14 個資料圖層（含進場型態）', String(tabs.withOverlay.length));
    ok(tabs.withOverlay.includes('pattern'), 'pattern 在 data-overlay 清單中');
    ok(tabs.total === 15, '含 AI 工具鈕共 15 顆（工具不佔圖層配額）', String(tabs.total));

    /* ══════════════════════════════════════════════════════
     * [3] state.overlays 有對應的 key（否則點擊迴圈會靜默失效）
     * ══════════════════════════════════════════════════════ */
    console.log('');
    console.log('[3] state.overlays 契約');

    const ov = await page.evaluate(() => {
      const s = window.SA && window.SA.state;
      return {
        has: !!(s && s.overlays),
        keys: s ? Object.keys(s.overlays) : [],
        patternVal: s ? s.overlays.pattern : undefined,
      };
    });
    ok(ov.has, 'SA.state.overlays 可讀');
    ok(ov.keys.includes('pattern'), 'overlays 有 pattern key');
    ok(ov.patternVal === false, 'pattern 預設 false', String(ov.patternVal));
    /* 14 個圖層 key（不多不少） */
    ok(ov.keys.length === 14, 'overlays 剛好 14 個 key', String(ov.keys.length));

    /* ══════════════════════════════════════════════════════
     * [4] 實際開啟圖層：要有菱形、geom 要有記錄
     * ══════════════════════════════════════════════════════ */
    console.log('');
    console.log('[4] 開啟圖層後的繪製結果');

    /* 先進到有圖表的詳情頁。用 hash 路由比點擊穩定。
       ⚠ 刻意選 MU：實測它在 2 年日線上有 4 個型態標記
       （ENGULF/SPRING 各兩次），這樣「有命中」與「無命中」
       兩條繪製路徑都有人驗到。若只驗 AAPL（實測 2 個）
       也夠，但 MU 的型態分佈更廣，對標籤反疊字的壓力更大。 */
    await page.evaluate(() => {
      location.hash = '#/detail/MU';
    });
    /* 等 canvas 出現且 geom 掛上 */
    const ready = await page.waitForFunction(() => {
      const cv = document.getElementById('priceChart');
      return cv && cv.__geom && cv.__geom.n > 50;
    }, null, { timeout: 30000 }).then(() => true).catch(() => false);
    ok(ready, 'K 線圖已載入並掛上 __geom');

    if (ready) {
      /* 關閉狀態：geom.patterns 應為空 */
      const off = await page.evaluate(() => {
        const g = document.getElementById('priceChart').__geom;
        return { patterns: g.patterns, overlay: window.SA.state.overlays.pattern };
      });
      ok(off.overlay === false, '關閉時 overlay 為 false');
      ok(Array.isArray(off.patterns) && off.patterns.length === 0,
        '關閉時 geom.patterns 為空陣列', String((off.patterns || []).length));

      /**
       * 用真實的點擊路徑開啟，不是直接改 state。
       *
       * ── 為什麼這很重要 ────────────────────────────────────
       * 直接 `state.overlays.pattern = true` 只驗到 drawChart，
       * 驗不到 click handler 裡的那三件事：
       *   · b.classList.toggle('active')  → 按鈕要高亮
       *   · clearModeActive()             → 手動改圖層要退出預設模式
       *   · updateLayersCount()           → 折疊標題的數字要跟著變
       *
       * 這三件全部「不做也不會報錯」，只是畫面靜靜地不一致。
       * 用真實點擊才驗得到。
       */
      const clicked = await page.evaluate(() => {
        const b = document.querySelector('.tab[data-overlay="pattern"]');
        if (!b) return { ok: false, why: '按鈕不存在' };
        b.click();
        return {
          ok: true,
          active: b.classList.contains('active'),
          overlay: window.SA.state.overlays.pattern,
        };
      });
      ok(clicked.ok && clicked.overlay === true, '點擊按鈕後 overlay 變 true',
        String(clicked.overlay));
      ok(clicked.active === true, '點擊後按鈕高亮（active class）');
      await page.waitForTimeout(400);

      const on = await page.evaluate(() => {
        const g = document.getElementById('priceChart').__geom;
        const cache = window.SA.state.patterns;
        return {
          geomPatterns: g.patterns || [],
          cacheOk: cache ? cache.ok : null,
          cacheCount: cache && cache.marks ? cache.marks.length : 0,
          cacheNote: cache ? cache.note : '',
        };
      });
      ok(on.cacheOk === true, '型態已計算（cache.ok = true）', 'note: ' + on.cacheNote);
      /* 真實資料可能真的沒有型態，所以不斷言「一定有菱形」，
         而是斷言「geom 與 cache 一致」——那才是接線正確的證據 */
      ok(on.geomPatterns.length === on.cacheCount,
        'geom.patterns 與快取數量一致（接線正確）',
        'geom ' + on.geomPatterns.length + ' / cache ' + on.cacheCount);

      if (on.geomPatterns.length) {
        const m = on.geomPatterns[0];
        ok(!!m.type && m.idx != null && m.date && m.price != null && m.stopLoss != null,
          '標記欄位完整', m.type + ' @ ' + m.date);
        ok(m.x > 0 && m.y > 0, '標記有可繪製座標', 'x=' + m.x + ' y=' + m.y);
        ok(['VCP', 'HTF', 'ENGULF', 'SPRING'].includes(m.type),
          '型態代碼在四種之內', m.type);
      } else {
        console.log('  · 此標的在此區間沒有命中型態（真實資料，非錯誤）');
      }
    }

    /* ══════════════════════════════════════════════════════
     * [5] 圖例
     * ══════════════════════════════════════════════════════ */
    console.log('');
    console.log('[5] 圖例與計數');

    const legend = await page.evaluate(() => {
      const el = document.getElementById('chartLegend');
      const txt = el ? el.textContent : '';
      const cnt = document.getElementById('chartLayersCount');
      return { txt, count: cnt ? cnt.textContent.trim() : '' };
    });
    const hasMarks = await page.evaluate(() => {
      const c = window.SA.state.patterns;
      return c && c.marks ? c.marks.length : 0;
    });
    if (hasMarks > 0) {
      ok(/◆/.test(legend.txt), '圖例出現菱形標記說明', legend.txt.match(/◆[^<]*/)?.[0] || '');
    } else {
      ok(!/◆/.test(legend.txt), '無命中時圖例不列型態（避免「有圖例沒菱形」）');
    }
    ok(/項開啟/.test(legend.count), '圖層計數正常顯示', legend.count);

    /* 計數必須等於「實際開啟的圖層數」。
       注意：這裡不能拿 legend.count 的字串去比對「開啟數」，
       因為 updateLayersCount() 是**非同步於測試斷言**的——
       上面那個 page.evaluate 讀取時，畫面可能還是上一次重繪的數字。
       正確做法是：在同一個 evaluate 內同時讀計數與 state，兩者一致才對。 */
    const countCheck = await page.evaluate(() => {
      const s = window.SA.state;
      const on = Object.keys(s.overlays).filter((k) => s.overlays[k]).length;
      const el = document.getElementById('chartLayersCount');
      const shown = el ? el.textContent.trim() : '';
      return { on, shown, match: shown === on + ' 項開啟' };
    });
    ok(countCheck.match, '折疊標題數字 = 實際開啟圖層數',
      countCheck.shown + ' vs ' + countCheck.on + ' 項');

    /* ══════════════════════════════════════════════════════
     * [6] 關閉後必須清空（不能沿用上一幀）
     * ══════════════════════════════════════════════════════ */
    console.log('');
    console.log('[6] 關閉後 geom 必須清空');

    await page.evaluate(() => {
      const b = document.querySelector('.tab[data-overlay="pattern"]');
      if (b) b.click();
    });
    await page.waitForTimeout(300);

    const afterOff = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      return { patterns: g.patterns || [] };
    });
    ok(afterOff.patterns.length === 0,
      '關閉圖層後 geom.patterns 清空（不沿用上一幀）',
      String(afterOff.patterns.length));

    /* ══════════════════════════════════════════════════════
     * [7] 既有 13 個圖層沒有被破壞
     * ══════════════════════════════════════════════════════ */
    console.log('');
    console.log('[7] 既有圖層不受影響');

    const legacy = await page.evaluate(() => {
      const keys = ['ma', 'levels', 'vp', 'fvg', 'boll', 'vol', 'trend',
        'peak', 'trough', 'cmma', 'fib', 'chan', 'gaps'];
      const s = window.SA.state.overlays;
      return {
        allPresent: keys.every((k) => Object.prototype.hasOwnProperty.call(s, k)),
        missing: keys.filter((k) => !Object.prototype.hasOwnProperty.call(s, k)),
      };
    });
    ok(legacy.allPresent, '既有 13 個圖層 key 一顆都沒少',
      legacy.missing.length ? '缺 ' + legacy.missing.join(',') : '13/13');

    /* peeks/troughs 快取未被型態污染 */
    const caches = await page.evaluate(() => {
      const s = window.SA.state;
      return {
        peaks: s.peaks ? s.peaks.key : null,
        troughs: s.troughs ? s.troughs.key : null,
        patterns: s.patterns ? s.patterns.key : null,
      };
    });
    ok(caches.patterns && /^pattern\|/.test(caches.patterns),
      'patterns 快取鍵有 pattern 前綴（不與 peaks/troughs 混淆）',
      String(caches.patterns).slice(0, 40));
    if (caches.peaks) ok(/^peak\|/.test(caches.peaks), 'peaks 快取鍵未被污染');
    if (caches.troughs) ok(/^trough\|/.test(caches.troughs), 'troughs 快取鍵未被污染');

    /* ══════════════════════════════════════════════════════
     * [8] range-analysis 的圖層表也含 pattern
     * ══════════════════════════════════════════════════════ */
    console.log('');
    console.log('[8] 區域分析可引用型態');

    /**
     * ⚠ activeLayers() 只回傳「目前開啟的圖層」，不是全部定義。
     *
     * 所以驗證前必須先打開 pattern。若只驗「有沒有在清單裡」而不開它，
     * 測到的是「沒開所以不在」——那反而證明不了任何事。
     * 這裡先開、驗、再關回，避免影響後續小節。
     */
    await page.evaluate(() => {
      if (!window.SA.state.overlays.pattern) {
        const b = document.querySelector('.tab[data-overlay="pattern"]');
        if (b) b.click();
      }
    });
    await page.waitForTimeout(300);

    const ra = await page.evaluate(() => {
      const ra = window.SA && window.SA.rangeAnalysis;
      if (!ra) return { has: false };
      const layers = ra._layers ? ra._layers() : [];
      const p = layers.filter((l) => l.key === 'pattern')[0];
      return {
        has: true,
        keys: layers.map((l) => l.key),
        labels: layers.map((l) => l.label),
        patternMeaning: p ? p.meaning : '',
        patternLabel: p ? p.label : '',
      };
    });
    ok(ra.has, 'rangeAnalysis 可用');
    if (ra.has) {
      ok(ra.keys.includes('pattern'), '開啟後圖層表含 pattern key',
        ra.keys.join(','));
      ok(ra.patternLabel === '進場型態', '中文標籤為「進場型態」',
        String(ra.patternLabel));
      ok(/VCP/.test(ra.patternMeaning), '型態的讀圖意義已定義',
        ra.patternMeaning.slice(0, 36) + '…');
      ok(/止損/.test(ra.patternMeaning),
        '意義說明提到止損參考（型態的實用重點）');
    }

    /* 驗完關回，維持預設狀態 */
    await page.evaluate(() => {
      if (window.SA.state.overlays.pattern) {
        const b = document.querySelector('.tab[data-overlay="pattern"]');
        if (b) b.click();
      }
    });
    await page.waitForTimeout(200);

    /* ══════════════════════════════════════════════════════
     * [9] sw.js 版本與預快取
     * ══════════════════════════════════════════════════════ */
    console.log('');
    console.log('[9] Service Worker 殼清單');

    const sw = await page.evaluate(async () => {
      const r = await fetch('/sw.js', { cache: 'no-store' });
      const t = await r.text();
      const v = (t.match(/const VERSION = '([^']+)'/) || [])[1];
      return {
        version: v,
        hasPattern: /['"]\/lib\/pattern-core\.js['"]/.test(t),
      };
    });
    /* 斷言寫成「不低於 v1.0.52」，而不是「等於 v1.0.52」。
       ────────────────────────────────────────────────────────
       這個圖層是 v1.0.52 引入的，所以殼版本至少要是 .52。
       初版寫死等於，結果下一個功能（v1.0.53 的新聞概念段）
       一升版，這支測試就紅了——但型態圖層其實完全沒事。
       測試要釘的是「這個功能上線時該有的最低版本」，
       不是「永遠停在那一版」，否則每次升版都得回頭改測試，
       久了就會被當成「反正這支會紅」而忽略真正的迴歸。 */
    const verNum = (v) => {
      const m = String(v || '').match(/v(\d+)\.(\d+)\.(\d+)/);
      return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
    };
    const atLeast = (a, b) => {
      const x = verNum(a); const y = verNum(b);
      if (!x || !y) return false;
      for (let i = 0; i < 3; i++) {
        if (x[i] > y[i]) return true;
        if (x[i] < y[i]) return false;
      }
      return true;   /* 相等 */
    };
    ok(atLeast(sw.version, 'v1.0.52'),
      'sw.js 版本不低於 v1.0.52（型態圖層引入版）', String(sw.version));
    ok(sw.hasPattern, 'SHELL_ASSETS 收錄 /lib/pattern-core.js');
  } catch (e) {
    fail += 1;
    failures.push('執行期間拋出例外：' + e.message);
    console.log('  ✗ 執行期間拋出例外：' + e.message);
  }

  /* ══════════════════════════════════════════════════════
   * [10] 無 JS 錯誤
   * ══════════════════════════════════════════════════════ */
  console.log('');
  console.log('[10] 無 JS 錯誤');
  /* 過濾掉與本次改動無關的既有噪音（網路請求失敗等） */
  const real = errors.filter((e) => !/net::ERR|Failed to load resource|favicon/i.test(e));
  ok(real.length === 0, '無 console / page 錯誤',
    real.length ? real.slice(0, 3).join(' | ') : '無');

  await browser.close();

  console.log('');
  console.log('─'.repeat(58));
  if (fail) {
    console.log('進場型態圖層驗證：' + pass + ' 通過 / ' + fail + ' 失敗');
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
    process.exit(1);
  } else {
    console.log('進場型態圖層驗證：' + pass + ' 通過 / 0 失敗');
  }
})();
