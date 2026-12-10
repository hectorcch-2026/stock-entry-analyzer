'use strict';

/**
 * 今日擇要（#daily-digest）端到端驗證
 * ================================================================
 *
 * ── 為什麼需要這一支 ─────────────────────────────────────────
 *
 * digest 這種「摘要層」的缺陷幾乎都是**靜音**的：
 *   · 欄位算好了但沒渲染 → 畫面少一塊，沒有錯誤
 *   · 百分比算成 NaN      → 顯示「%」，看起來像排版問題
 *   · null 被 +v 變成 0   → 顯示「0」，看起來像真的結論
 *
 * 這個專案已經踩過三次「算好 ≠ 搬到名單上」，所以這裡刻意走完整條路：
 * 真實瀏覽器 → 真實 /api/picks → 真實 DOM，然後逐項斷言。
 *
 * ── 斷言原則：用結構，不用數值 ──────────────────────────────
 *
 * 合格檔數、燈號顏色都隨行情變動（今天 103 檔、明天可能 8 檔）。
 * 寫死數字會讓測試在下一個交易日自己壞掉，而「測試偶爾紅」最後
 * 一定被忽略。所以驗的是：
 *   · 該有的區塊都在
 *   · 數字都是合法數值（不是 NaN／undefined／[object Object]）
 *   · 漏斗各層單調遞減且最後一層等於精選數
 *   · 紅燈時橫幅必須出現、綠燈時必須不出現
 */

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5302';

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log('  ✅ ' + name); }
  else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  ❌ ' + name + (detail ? ' — ' + detail : ''));
  }
}

function section(t) { console.log('\n' + t); }

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

  /* ============ 1. 純函式層：不開瀏覽器先驗邏輯 ============ */
  section('1. 後端 digest 結構（直接打 API）');
  const api = await page.evaluate(async (base) => {
    const r = await fetch(base + '/api/picks');
    return r.json();
  }, BASE);

  ok(api && api.ok === true, '/api/picks 回 ok:true');
  ok(!!api.digest, '/api/picks 帶 digest 欄位');

  const d = api.digest;
  if (d) {
    ok(typeof d.scanDate === 'string' && d.scanDate.length >= 8, 'digest.scanDate 是日期字串', d.scanDate);
    ok(!!d.regime && typeof d.regime.level === 'string', 'digest.regime.level 存在', d.regime && d.regime.level);
    ok(['UPTREND', 'PRESSURE', 'CORRECTION', 'UNKNOWN'].indexOf(d.regime.level) >= 0,
      'regime.level 是四種合法值之一', d.regime.level);

    /* 漏斗：單調遞減 */
    const st = d.funnel && d.funnel.stages;
    ok(Array.isArray(st) && st.length >= 2, 'funnel.stages 至少兩層', st && st.length);
    let mono = true;
    let badPair = '';
    for (let i = 1; i < st.length; i++) {
      if (st[i].count > st[i - 1].count) { mono = false; badPair = st[i - 1].label + '=' + st[i - 1].count + ' → ' + st[i].label + '=' + st[i].count; break; }
    }
    ok(mono, 'funnel 各層單調遞減', badPair);

    const last = st[st.length - 1];
    ok(last && last.count === d.funnel.qualified, '漏斗最後一層等於 qualified',
      last && (last.count + ' vs ' + d.funnel.qualified));

    /* 校驗旗標：trough 模式下必須明確 true/false，不能是 undefined */
    if (d.funnel.mode === 'trough') {
      ok(d.funnel.reconciled === true || d.funnel.reconciled === false,
        'trough 模式的 reconciled 是明確布林', String(d.funnel.reconciled));
      if (d.funnel.reconciled === false) {
        ok(st.length === 2, 'reconciled=false 時已收回中間層（只留 2 層）', '實際 ' + st.length + ' 層');
      }
    }

    /* 精選：每檔都要有 symbol，且分數不能是 NaN */
    const tops = d.topCandidates || [];
    ok(tops.length > 0 && tops.length <= 8, 'topCandidates 1–8 檔', tops.length);
    ok(tops.every((c) => typeof c.symbol === 'string' && c.symbol.length > 0), '每檔都有 symbol');
    ok(tops.every((c) => c.troughScore == null || isFinite(c.troughScore)),
      'troughScore 不是 NaN（null 允許）',
      JSON.stringify(tops.filter((c) => c.troughScore != null && !isFinite(c.troughScore)).map((c) => c.symbol)));

    /* 遞減排序 */
    let sorted = true;
    for (let i = 1; i < tops.length; i++) {
      const a = tops[i - 1].troughScore;
      const b = tops[i].troughScore;
      if (a != null && b != null && b > a) { sorted = false; break; }
    }
    ok(sorted || d.source !== 'trough-quality', 'trough-quality 來源時依分數遞減',
      !sorted ? JSON.stringify(tops.map((c) => c.troughScore)) : '');

    /* highlights 三組計數要跟陣列長度一致 */
    const hl = d.highlights || {};
    ok(hl.counts && hl.counts.safeMargin === (hl.safeMarginSymbols || []).length,
      'counts.safeMargin 與陣列長度一致');
    ok(hl.counts && hl.counts.overextended === (hl.overextendedSymbols || []).length,
      'counts.overextended 與陣列長度一致');
  }

  /* ============ 2. 瀏覽器渲染 ============ */
  section('2. 前端渲染（真實 DOM）');
  /*
   * P2：改在 #/home 驗渲染。
   *
   * 為什麼不能留在 #/screen：P2 把顯示條件反轉了——#daily-digest 只在
   * 主頁（#/home）顯示，其餘路由一律 hidden（它 200px 高，貼在每頁最上方
   * 會把該頁主角推到首屏之外）。若仍在 #/screen 等「出現」，會永遠等不到，
   * 而那不是產品壞了。
   *
   * 覆蓋深度不變：這裡驗的仍是「整塊擇要有沒有正確畫出來」，只是換到
   * 它現在的家。另外在最後補一條「非主頁必須收起」的斷言，把新規則也鎖住。
   */
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });

  /*
   * ⚠ 先讓 Service Worker 接管並穩定下來。
   *
   * 為什麼需要這一段（這不是產品 bug，是測試的時序問題）：
   *   app.js 自 v1.0.82 起會在 sw 的 controllerchange 事件上
   *   主動 location.reload() 一次，讓新版本立刻生效（用旗標防迴圈）。
   *   所以在「sw.js 剛升版」的那一次執行裡，頁面會在載入後幾秒
   *   自己重載一次。若測試正好在那一刻呼叫 page.evaluate，
   *   Playwright 會拋 "Execution context was destroyed"。
   *
   *   這個行為本身是對的、也必須保留（否則使用者要手動重整兩次）。
   *   測試要做的是等它穩定，而不是假設「載入後就不會再變」。
   */
  await page.waitForFunction(() => !!navigator.serviceWorker
    && !!navigator.serviceWorker.controller, null, { timeout: 30000 }).catch(() => {});
  await page.waitForLoadState('load').catch(() => {});
  await page.waitForTimeout(1500);
  /* 若剛剛被重載掉，這裡的 evaluate 會拋；拋了就再等一輪 */
  for (let i = 0; i < 2; i += 1) {
    try {
      await page.evaluate(() => 1);
      break;
    } catch (e) {
      await page.waitForLoadState('load').catch(() => {});
      await page.waitForTimeout(1500);
    }
  }

  /* 等 digest 區塊真的出現（不是等固定秒數） */
  let rendered = true;
  try {
    await page.waitForFunction(() => {
      const el = document.getElementById('daily-digest');
      return el && !el.hidden && el.querySelectorAll('.dg-card').length > 0;
    }, null, { timeout: 60000 });
  } catch (e) { rendered = false; }

  ok(rendered, '#daily-digest 出現且含精選卡片');

  if (rendered) {
    const dom = await page.evaluate(() => {
      const box = document.getElementById('daily-digest');
      const txt = box.innerText || '';
      const q = (s) => box.querySelectorAll(s).length;
      return {
        title: (box.querySelector('.dg-title') || {}).textContent || '',
        cards: q('.dg-card'),
        stages: q('.dg-stage'),
        regimes: q('.dg-regime'),
        /*
         * pills 只收**可見**的燈號 pill。
         *
         * 摘要化之後 DOM 裡有兩個 .dg-pill：一個在摘要行（首屏的結論），
         * 一個在 #dgDetail 的 .dg-regime 區塊（展開後的完整燈號卡）。
         * 兩者在語意上是同一個燈號的兩種呈現，**可見的永遠只有一個**
         * ——詳情區預設 hidden，展開時摘要行仍在，所以嚴格來說展開後
         * 會同時看到兩個。這裡驗的是「預設狀態（收起）下只有一個」，
         * 那是使用者開頁第一眼看到的狀態。
         *
         * 用 offsetHeight 判定可見性而不是只比較數量：若哪天 CSS 讓
         * 詳情區漏了 display:none，這裡會立刻抓出來。
         */
        pills: Array.from(box.querySelectorAll('.dg-pill'))
          .filter((x) => x.offsetHeight > 0)
          .map((x) => x.textContent),
        alerts: q('.dg-alert'),
        hlBlocks: q('.dg-hl-block'),
        chips: q('.dg-chip'),
        refresh: q('#dgRefresh'),
        /* 髒字串：null/undefined/NaN/[object Object] 漏到畫面上 */
        dirty: (txt.match(/undefined|NaN|\[object Object\]/g) || []),
        /* 空百分比：只有 % 沒有數字 */
        emptyPct: (txt.match(/(^|\s)%/g) || []).length,
        text: txt.slice(0, 300),
        /*
         * 摘要化：預設收起，且摘要行必須存在。
         *
         * 這兩項是 v1.0.46 的版面契約。若折疊失效（#dgDetail 沒 hidden），
         * 擇要會回到 1120px，把下方的指數 K 線圖推出首屏 ——
         * 而畫面上完全看不出是 bug（圖是好的，只是不在視線內）。
         */
        detailHidden: (() => {
          const el = box.querySelector('#dgDetail');
          return el ? el.hidden : null;
        })(),
        moreBtn: (() => {
          const b = box.querySelector('#dgMore');
          return b ? { expanded: b.getAttribute('aria-expanded'), text: b.textContent.trim() } : null;
        })(),
      };
    });

    ok(dom.title === '今日擇要', '標題是「今日擇要」', dom.title);
    ok(dom.cards > 0, '精選卡片已渲染', dom.cards + ' 張');
    ok(dom.stages >= 2, '漏斗層級已渲染', dom.stages + ' 層');
    ok(dom.regimes === 1, '大盤燈號區塊存在且唯一', dom.regimes + ' 個');
    ok(dom.pills.length === 1, '燈號 pill 一個', JSON.stringify(dom.pills));
    ok(dom.refresh === 1, '重新整理鈕存在');
    ok(dom.dirty.length === 0, '畫面無 undefined／NaN／[object Object]', JSON.stringify(dom.dirty));
    ok(dom.emptyPct === 0, '畫面無「只有 % 沒有數字」', dom.emptyPct + ' 處');
    ok(dom.hlBlocks > 0, '三組重點至少渲染一組', dom.hlBlocks + ' 組');

    /*
     * 摘要化：明細預設收起，摘要行提供展開鈕。
     *
     * 為什麼這條要放在這個測試裡而不是另開一支：摘要是版面契約，
     * 而這支測試已經在驗「#daily-digest 的內容是否齊全」。
     * 折疊失效時內容仍然齊全（只是全攤開），所以既有斷言全部會過
     * ——必須單獨釘住 hidden 與 aria-expanded。
     */
    ok(dom.detailHidden === true, '明細區預設收起（首屏留給圖表）',
      String(dom.detailHidden));
    ok(dom.moreBtn && dom.moreBtn.expanded === 'false', '展開鈕 aria-expanded 為 false',
      dom.moreBtn ? dom.moreBtn.expanded : 'null');

    /* 紅燈 → 橫幅必須出現；非紅燈 → 必須不存在 */
    const lvl = (api.digest && api.digest.regime && api.digest.regime.level) || 'UNKNOWN';
    if (lvl === 'CORRECTION') {
      ok(dom.alerts === 1, '紅燈時出現風控警示橫幅', dom.alerts + ' 個');
      const alertText = await page.evaluate(() => {
        const a = document.querySelector('#daily-digest .dg-alert');
        return a ? a.innerText : '';
      });
      ok(/僅限觀察/.test(alertText), '紅燈橫幅含「僅限觀察」', alertText.slice(0, 80));
    } else {
      ok(dom.alerts === 0, '非紅燈時不出現警示橫幅（燈號 ' + lvl + '）', dom.alerts + ' 個');
    }

    /*
     * 距底距離的色階不能全部同一色（否則等於沒有分級）。
     *
     * ⚠ 這裡只數「色階」那五個 class，不能數所有 dg-* ——
     * 元素本身就帶 dg-above（定位用），把它算進去會讓「恰好一個」
     * 這個斷言永遠不成立。測試第一次跑就撞到這個（自己寫錯的斷言）。
     */
    const SCALE = ['dg-near', 'dg-ok', 'dg-far', 'dg-hot', 'dg-na'];
    const aboveCls = await page.evaluate((scale) => {
      return Array.from(document.querySelectorAll('#daily-digest .dg-above'))
        .map((x) => Array.from(x.classList).filter((c) => scale.indexOf(c) >= 0));
    }, SCALE);
    ok(aboveCls.length > 0 && aboveCls.every((cs) => cs.length === 1),
      '每張卡的距底距離都有恰好一個色階 class',
      JSON.stringify(aboveCls.slice(0, 3)));
  }

  /* ============ 2b. P2 新規則：只在主頁顯示 ============ */
  section('2b 共用層減法：非主頁必須收起');
  {
    /*
     * 這是 P2 的核心契約：@daily-digest 只屬於 #/home。
     *
     * 為什麼要逐路由驗而不是只驗一支：#daily-digest 是靜態 HTML，
     * 它「在哪一頁被看見」完全由 digest.js 的 syncRouteVisibility 決定。
     * 只要 hashchange 那條路徑漏接（例如切到 #/detail 時 body 的 class
     * 變了、卻沒重跑 syncRouteVisibility），它就會留在畫面上——而畫面
     * 上看起來只是「多一塊摘要」，不會有任何錯誤訊息。
     */
    const probes = ['#/screen', '#/macro', '#/detail/AAPL', '#/tracker'];
    for (const h of probes) {
      await page.goto(BASE + '/' + h, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => window.SA && typeof SA.currentRoute === 'function', null, { timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(1200);
      const st = await page.evaluate(() => {
        const box = document.getElementById('daily-digest');
        const cf = box.querySelector('.cf-wrap');
        return {
          hidden: box.hidden,
          cfFirst: cf ? box.firstElementChild === cf : null,
          digestExists: document.querySelectorAll('#daily-digest').length,
        };
      });
      ok(st.hidden === true, `${h} 下 #daily-digest 收起`, `hidden=${st.hidden}`);
      /* .cf-wrap 必須仍是首子節點：verify-live-confluence 與多支版面測試
         都以它當結構契約，換路由時不能被搬動或包一層 wrapper。 */
      ok(st.cfFirst === true, `${h} 下 .cf-wrap 仍是首子節點`, String(st.cfFirst));
      ok(st.digestExists === 1, `${h} 下沒有重複掛載（仍只有一個 #daily-digest）`, String(st.digestExists));
    }

    /* 回到主頁必須恢復顯示：否則「收起」就成了單向的破壞。 */
    await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1800);
    const back = await page.evaluate(() => document.getElementById('daily-digest').hidden);
    ok(back === false, '切回 #/home 後 #daily-digest 恢復顯示', `hidden=${back}`);
  }

  /* ============ 3. SWR 秒開快取 ============ */
  section('3. SWR 快取');
  const swr = await page.evaluate(() => {
    const k = window.SA && SA.digest && SA.digest.CACHE_KEY;
    if (!k) return { err: 'no CACHE_KEY' };
    const raw = window.localStorage.getItem('sa.swr.' + k);
    if (!raw) return { err: 'not cached', key: k };
    let e = null;
    try { e = JSON.parse(raw); } catch (x) { return { err: 'bad json' }; }
    return {
      key: k,
      hasDigest: !!(e && e.data && e.data.digest),
      hasPrev: !!(e && e.data && 'prevDigest' in e.data),
      ageMs: e ? Date.now() - e.at : null,
      ttl: SA.digest.TTL_MS,
    };
  });
  ok(!swr.err, 'digest 已寫入 SWR 快取', swr.err || '');
  if (!swr.err) {
    ok(swr.hasDigest, '快取內含 digest');
    ok(swr.hasPrev, '快取內含 prevDigest（跨日標記的比較基準）');
    ok(swr.ttl === 12 * 60 * 60 * 1000, 'TTL 是 12 小時', String(swr.ttl));
    ok(swr.ageMs != null && swr.ageMs < 60000, '快取剛寫入（<60 秒）', String(swr.ageMs));
  }

  /* 重新整理後應該「先畫快取」：確認快取渲染是**同步**發生的 */
  section('4. 冷啟動：先畫快取再等網路');
  const cold = await page.evaluate(() => {
    /*
     * ⚠ 這裡不能用 page.route 攔 /api/picks 來模擬離線。
     *
     * 第一版就是那樣寫的，結果斷言失敗。原因不是產品有問題，是
     * **Service Worker 搶在前面**：sw.js 對 /api/ 走 Network-First，
     * 網路失敗時回退 data 快取，所以 fetch 根本不會 reject ——
     * 攔截擋不到 SW 的 respondWith。這是正確的行為（離線仍能看行情），
     * 但讓「攔截即離線」這個假設失效。
     *
     * 改成驗真正該驗的事：load() 的第一步是同步渲染快取，
     * 在 API 還沒回來之前畫面就該有內容。這個性質才是「秒開」的本質。
     */
    const box = document.getElementById('daily-digest');
    box.innerHTML = '';
    box.hidden = true;

    const pr = SA.digest.load();
    /* 不 await：此刻 API 還在飛，畫面應該已經被快取填好了 */
    const immediate = {
      cacheBadge: box.querySelectorAll('.dg-cache').length,
      cards: box.querySelectorAll('.dg-card').length,
      cacheText: (box.querySelector('.dg-cache') || {}).textContent || '',
    };

    /* 收尾，避免後續測試被未完成的請求干擾 */
    return pr.then(() => immediate).catch(() => immediate);
  });

  ok(cold.cacheBadge === 1, 'API 回來之前就同步畫出快取標記', cold.cacheBadge + ' 個');
  ok(cold.cards > 0, 'API 回來之前就同步畫出卡片', cold.cards + ' 張');
  ok(/快取/.test(cold.cacheText), '快取標記文字含「快取」', cold.cacheText);

  /* ============ 5. 跨日標記規則（純函式） ============ */
  section('5. 跨日標記規則');
  const tags = await page.evaluate(() => {
    const f = SA.digest._compareTag;
    if (!f) return { err: 'not exported' };
    /*
     * 用 resetPrev 之後應完全不標（無從比較），
     * 這是規則裡最容易被改壞的一條：誤把「沒基準」當成「全新」。
     */
    SA.digest.resetPrev();
    const noPrev = f({ symbol: 'AAA', troughScore: 80 });
    return { noPrev: noPrev };
  });
  ok(tags.noPrev === '', '沒有比較基準時不標記（不是全部標「新進」）', JSON.stringify(tags.noPrev));

  /* ============ 6. 沒有任何 console 錯誤 ============ */
  section('6. Console');
  const realErrors = consoleErrors.filter((e) => !/Failed to load resource|net::ERR_FAILED|route/i.test(e));
  ok(realErrors.length === 0, 'Console 無真實錯誤', JSON.stringify(realErrors.slice(0, 3)));

  await browser.close();

  /* ============ 結果 ============ */
  console.log('\n' + '='.repeat(56));
  console.log('通過 ' + pass + ' / ' + (pass + fail));
  if (fail) {
    console.log('失敗：');
    failures.forEach((f) => console.log('  · ' + f));
  }
  console.log('='.repeat(56));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('測試腳本本身出錯：', e);
  process.exit(2);
});
