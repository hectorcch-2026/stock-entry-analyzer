#!/usr/bin/env node
'use strict';

/**
 * 四工具全面套用 — 端到端驗證（真實瀏覽器 + 真實行情）
 * ======================================================
 *
 * 執行：
 *   PORT=5188 node server.js          （另一個終端）
 *   node tests/verify-live-cm-tools.cjs
 *
 * 可用 BASE 環境變數覆寫，例如驗線上：
 *   BASE=https://stock-entry-analyzer.onrender.com node tests/verify-live-cm-tools.cjs
 *
 * ── 這支測試在防什麼 ──────────────────────────────────────
 *
 * 1. **「四工具」模式按鈕存在但按下去沒反應**
 *    最可能的成因：index.html 有按鈕、app.js 有 MODES.tools，
 *    但 drawChart 裡的繪製分支漏了，或 window.CMTools 沒載到。
 *    這三種情況都不會報錯，畫面就是不變。
 *    → 斷言：按下後 overlays 的四個 key 全為 true，且 geom.cm 非 null。
 *
 * 2. **同一個 Fib 在兩張圖上算出不同價位**
 *    這是最難發現的錯：兩張圖各自都「看起來合理」。
 *    → 斷言：/lib/cm-tools.js（前端載入的那份）與
 *      lib/cross-market.js（伺服器算的那份）對同一組 K 線
 *      給出完全相同的 Fib 八階、通道、缺口。
 *    這是「單一來源」這個設計承諾的直接驗證。
 *
 * 3. **首頁那張互動圖的資料源與伺服器算法不一致**
 *    → 斷言：/api/confluence/ohlc 的 Fib 價位、通道三軌、五均線
 *      與伺服器端 lib/cross-market.js 直接算的完全相等。
 *
 * 4. **互動圖畫布是空白（但沒有錯誤）**
 *    → 逐像素稽核：畫布上必須同時出現紅、綠（K 線）、
 *      五種均線色、Fib 灰、通道藍、青色 Inside Bar。
 *
 * 5. **切標的後畫面全白**
 *    若 view.start 沒重置，切到根數較少的標的會切片成空陣列。
 *    → 斷言：連點五個標的，每次 geom.n > 0 且畫布非空白。
 *
 * 6. **「圖表設定」面板的選項按下去沒反應**
 *    週期／類型／圖層／範圍四個維度共用同一個面板，任一組的
 *    事件委派寫錯都不會報錯，只會「按了沒反應」。
 *    → 斷言：每一組都實際點一次並檢查 state 真的變了。
 *
 * 7. **週線切換拿到日線的資料**
 *    後端快取若沒按 range|interval 分開，切週線會命中日線快取，
 *    圖有畫、資料有值，只有 K 線的日期範圍悄悄不對。
 *    → 斷言：切週線後 window 的時間跨度明顯大於日線，且 interval
 *      標記為 1wk。
 *      ⚠ 不能用「根數變少」當判據 —— analyzeAsset 會 slice(-160)，
 *      兩種粒度的 bars 恆為 160（詳細理由見第二章的長註解）。
 */

const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:5188';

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

function section(t) {
  console.log(`\n=== ${t} ===`);
}

async function getJSON(p) {
  const res = await fetch(BASE + p);
  if (!res.ok) throw new Error(`${p} → HTTP ${res.status}`);
  return res.json();
}

async function getText(p) {
  const res = await fetch(BASE + p);
  if (!res.ok) throw new Error(`${p} → HTTP ${res.status}`);
  return res.text();
}

/* ============================================================
   主流程
   ============================================================ */

(async () => {
  console.log(`目標：${BASE}\n`);

  /* ---------------------------------------------------------
     一、靜態資產與白名單
     --------------------------------------------------------- */
  section('一、靜態資產與 lib 白名單');

  {
    const r = await fetch(BASE + '/lib/cm-tools.js');
    ok('GET /lib/cm-tools.js → 200（四工具核心可供瀏覽器載入）', r.status === 200,
      'status ' + r.status);
    const txt = await r.text();
    ok('cm-tools.js 內容含 fourTools 匯出', txt.indexOf('fourTools') >= 0);
    ok('cm-tools.js 掛上 window.CMTools（瀏覽器可用）',
      txt.indexOf('window.CMTools') >= 0);
    ok('cm-tools.js 同時支援 CommonJS（伺服器可用）',
      txt.indexOf('module.exports') >= 0);
  }

  {
    /*
     * 這條是安全斷言，不是功能斷言。
     * lib/ 底下有 datasource.js / analyzer.js / llm.js —— 裡面有
     * 上游 API 的呼叫方式。白名單若被誤寫成「/lib/ 前綴放行」，
     * 整個 lib/ 就變成可下載的原始碼。這裡把它釘住。
     */
    const r = await fetch(BASE + '/lib/cross-market.js');
    ok('GET /lib/cross-market.js → 404（不得外流，它會打上游行情）',
      r.status === 404, 'status ' + r.status);
    const r2 = await fetch(BASE + '/lib/datasource.js');
    ok('GET /lib/datasource.js → 404', r2.status === 404, 'status ' + r2.status);
  }

  {
    const r = await fetch(BASE + '/index-kline.js');
    ok('GET /index-kline.js → 200（首頁互動圖的模組）', r.status === 200,
      'status ' + r.status);
    const t = await r.text();
    ok('index-kline.js 掛上 SA.homeKline（app.js 要呼叫 show/hide）',
      t.indexOf('SA.homeKline') >= 0);
    ok('index-kline.js 有 show 與 hide 兩個對外方法',
      /show:\s*show/.test(t) && /hide:\s*hide/.test(t));
  }

  {
    /*
     * 已下線的檔案必須是 404。
     *
     * 為什麼要專門斷言「404」而不是「不重要所以不測」：
     * 這兩個檔案若還在，就代表 index.html 的 script 標籤也還在，
     * 而 GUI 上卻沒有任何畫面在用它 —— 等於白白下載 1400 行。
     * 更糟的是它會讓人以為「跨市場共振頁還在」，於是去改一份
     * 已經沒有入口的程式碼。
     */
    for (const f of ['/confluence.js', '/confluence-chart.js']) {
      const r = await fetch(BASE + f);
      ok(`GET ${f} → 404（該頁已下線）`, r.status === 404, 'status ' + r.status);
    }
    for (const a of ['/api/confluence', '/api/confluence/chart.png']) {
      const r = await fetch(BASE + a);
      ok(`GET ${a} → 404（端點已移除）`, r.status === 404, 'status ' + r.status);
    }
  }

  {
    const css = await getText('/styles.css');
    ok('styles.css 含 .home-kline（首頁圖表容器）', css.indexOf('.home-kline') >= 0);
    ok('styles.css 含 .hk-panel（圖表設定面板）', css.indexOf('.hk-panel') >= 0);
    ok('styles.css 含 .hk-gear（齒輪按鈕）', css.indexOf('.hk-gear') >= 0);
    ok('styles.css 含 .cmx-state-error（故障狀態有獨立樣式）',
      css.indexOf('.cmx-state-error') >= 0);
    ok('styles.css 已無 .cmx-toolbar（舊的兩列工具列已移除）',
      css.indexOf('.cmx-toolbar') < 0);
    /*
     * 變數存在性：初稿曾在 .cmx-* 用了 --text-1，那個變數不存在
     * （正確是 --text），結果標題會繼承到非預期的顏色。
     * 這種錯 CSS 不會報，只會「看起來有點不對」。
     */
    ok('styles.css 的圖表段落不使用不存在的 --text-1',
      !/\.(cmx|hk)-[^{]*\{[^}]*var\(--text-1\)/.test(css));
  }

  {
    const html = await getText('/');
    ok('index.html 載入 /lib/cm-tools.js',
      html.indexOf('/lib/cm-tools.js') >= 0);
    ok('index.html 載入 /index-kline.js',
      html.indexOf('/index-kline.js') >= 0);
    ok('index.html 有 #homeKline 容器', html.indexOf('id="homeKline"') >= 0);
    ok('index.html 已無 #viewConfluence 容器',
      html.indexOf('viewConfluence') < 0);
    ok('index.html 已無「跨市場共振」導航項',
      html.indexOf('data-route="confluence"') < 0);

    /*
     * ⚠ 載入順序：index-kline.js 必須在 app.js **之前**。
     *
     * app.js 在載入時就註冊 onPredict/onDetail 並 startRouter()，
     * 那時若 SA.homeKline 還不存在：
     *   · 首頁永遠不出現這張圖
     *   · 詳情頁的 hide() 也不會被呼叫
     *   · console 完全乾淨（有做 typeof 守衛）
     * 這個順序在實作中真的排錯過一次，所以釘住。
     */
    const iKline = html.indexOf('src="/index-kline.js"');
    const iApp = html.indexOf('src="/app.js"');
    ok('index-kline.js 排在 app.js 之前（否則 show/hide 不存在）',
      iKline >= 0 && iApp > iKline, `kline@${iKline} app@${iApp}`);

    const iCommon = html.indexOf('src="/common.js"');
    ok('index-kline.js 排在 common.js 之後（要用 SA.api）',
      iCommon >= 0 && iKline > iCommon, `common@${iCommon} kline@${iKline}`);

    /* cm-tools 必須在 app.js 之前 */
    const iTools = html.indexOf('/lib/cm-tools.js');
    ok('cm-tools.js 排在 app.js 之前（app.js 載入時就要用）',
      iTools >= 0 && iApp > iTools, `tools@${iTools} app@${iApp}`);

    for (const k of ['cmma', 'fib', 'chan', 'gaps']) {
      ok(`index.html 有 data-overlay="${k}" 按鈕`,
        html.indexOf(`data-overlay="${k}"`) >= 0);
    }
    /*
     * ⚠ v1.0.93 起模式按鈕由 app.js 的 cgRender() 產生（回饋 #28／#35
     *   要求可自訂、可保存），index.html 只剩一個 #modeGroup 容器。
     *   所以「index.html 有 data-mode=\"tools\"」這條不再成立 ——
     *   要驗的是「容器在」＋「出廠預設仍定義了 tools」。
     *   若只把字串換成 modeGroup 而不驗 MODES，那麼「四工具模式被
     *   整個刪掉」也會通過。
     */
    ok('index.html 有模式列容器 #modeGroup', html.indexOf('id="modeGroup"') >= 0);
    ok('app.js 仍定義 tools 出廠模式',
      (await getText('/app.js')).indexOf('tools: {') >= 0);
  }

  /* ---------------------------------------------------------
     二、OHLC 端點
     --------------------------------------------------------- */
  section('二、/api/confluence/ohlc 端點');

  let ohlc = null;
  {
    const r = await fetch(BASE + '/api/confluence/ohlc');
    ok('GET /api/confluence/ohlc → 200', r.status === 200, 'status ' + r.status);
    ohlc = await r.json();
    ok('payload.ok 為 true', ohlc.ok === true);
    ok('五檔都在 assets 裡',
      ['VIX', 'ES', 'NQ', 'YM', 'SOX'].every((k) => !!ohlc.assets[k]),
      Object.keys(ohlc.assets).join(','));
  }

  {
    const bad = await fetch(BASE + '/api/confluence/ohlc?symbol=ZZZ');
    ok('未知標的回 400（不當成任意字串查詢的入口）', bad.status === 400,
      'status ' + bad.status);
  }

  /*
   * ── 白名單：range / interval 不轉發任意字串 ──────────────────
   * 這兩個值會一路傳進 datasource 再拼進上游 URL。若放任使用者
   * 傳任意字串，等於開了一個可以把我們的代理當跳板去打其他
   * Yahoo 端點的後門。
   *
   * ⚠ 這裡原本用 `interval=1h` 當「非法值」的代表。加入小時線之後
   *   1h 是合法值，那條斷言就變成在驗「合法值被拒絕」——既錯誤又
   *   與實際需求相反。改用真正不該被接受的值：
   *     · interval=../evil —— 路徑穿越（本測試真正要防的東西）
   *     · interval=5m       —— 端點不支援的週期（白名單外）
   *   兩者都必須退回預設值，且 range 只在對應週期的白名單內有效。
   */
  {
    const evil = await getJSON('/api/confluence/ohlc?interval=../evil&range=../evil');
    ok('路徑穿越的 interval/range 被退回預設值',
      evil.interval === '1d' && evil.range === '1y',
      `interval=${evil.interval} range=${evil.range}`);
  }

  {
    const bad = await getJSON('/api/confluence/ohlc?interval=5m&range=3mo');
    ok('白名單外的 interval 被退回預設值（1d）',
      bad.interval === '1d', `interval=${bad.interval}`);
  }

  {
    /*
     * 小時線的白名單是另一組 range（5d/1mo/3mo）。
     * 傳日線的 range 給小時線時，必須退回小時線的預設值 1mo，
     * 而不是原樣轉發 1y —— 否則 Yahoo 對 1h+1y 會回一份
     * 遠超過 250 根的序列（或直接 422）。
     */
    const mix = await getJSON('/api/confluence/ohlc?interval=1h&range=1y');
    ok('1h 搭日線 range → range 退回小時線預設值（1mo）',
      mix.interval === '1h' && mix.range === '1mo',
      `interval=${mix.interval} range=${mix.range}`);
  }

  {
    let checked = 0;
    for (const k of ['VIX', 'ES', 'NQ', 'YM', 'SOX']) {
      const a = ohlc.assets[k];
      if (!a || !a.ok) continue;
      checked += 1;
      ok(`${k} ohlc 陣列長度 === bars（${a.bars}）`,
        a.ohlc.length === a.bars, `${a.ohlc.length} vs ${a.bars}`);
      /*
       * 每根必須是 6 欄：[t,o,h,l,c,v]。
       *
       * 原本允許「5~6 欄」是錯的寬鬆斷言 —— 它讓「量能圖層永遠
       * 畫不出來」這個 bug 完美通過測試（前端讀 r[6]，永遠
       * undefined，但長度 5 也在允許範圍內）。寬鬆的斷言比沒有
       * 斷言更糟：它給了一種「這塊測過了」的錯覺。
       */
      const r0 = a.ohlc[0];
      ok(`${k} 每根 6 欄（含成交量，量能圖層才畫得出來）`,
        Array.isArray(r0) && r0.length === 6, JSON.stringify(r0));
      ok(`${k} OHLC 滿足 h >= max(o,c) 且 l <= min(o,c)`,
        a.ohlc.every((r) => r[2] >= Math.max(r[1], r[4]) - 1e-6
          && r[3] <= Math.min(r[1], r[4]) + 1e-6));
      ok(`${k} 有 8 階 Fib`, Object.keys(a.tools.fibs).length === 8,
        Object.keys(a.tools.fibs).length + ' 階');
      ok(`${k} 五均線序列長度都 === bars`,
        a.tools.ma.ema8.length === a.bars
        && a.tools.ma.sma200.length === a.bars,
        `ema8=${a.tools.ma.ema8.length} sma200=${a.tools.ma.sma200.length}`);
      ok(`${k} 通道三條線長度都 === bars`,
        a.tools.channel.upper.length === a.bars
        && a.tools.channel.mid.length === a.bars,
        `upper=${a.tools.channel.upper.length}`);
    }
    ok('至少四檔取得 OHLC', checked >= 4, checked + ' 檔');
  }

  /*
   * ── 週線：必須真的換一批資料，不是把日線重採樣 ──────────────
   * 這是「按鈕有反應但資料沒換」的防止 —— 後端快取若沒按
   * range|interval 分開，這裡會拿到日線的快取。
   *
   * ⚠ 判據為什麼不能用 bars（兩個 session 的教訓）──────────────
   * analyzeAsset 會 `bars.slice(-PLOT_BARS)`（PLOT_BARS = 160）。
   * 也就是說不管 range 給 1y 還是 5y、不管日線還是週線，
   * 只要原始筆數 ≥ 160，回應的 bars 就一定剛好是 160。
   *
   * 第一版寫的是 `w.bars < d.bars * 0.6`，在架構上永遠不成立 ——
   * 拿到「週線 160 vs 日線 160」，看起來像後端快取沒分開，
   * 實際上是斷言本身假設錯了。若照著這個紅字去改後端，
   * 只會把一個正確的 LRU 快取改壞。
   *
   * 真正能區分粒度的資訊是 window（畫面上第一根與最後一根
   * 的日期）：日線 1y 大約涵蓋一年、週線 5y 大約涵蓋五年，
   * 兩者的起點日期差距以「年」計，而終點幾乎同一天。
   * 這才是「同一批資料換了粒度」的正確指紋。
   */
  const daySpan = (asset) => {
    if (!asset || !asset.ok || !Array.isArray(asset.window)) return null;
    const a = Date.parse(asset.window[0] + 'T00:00:00Z');
    const b = Date.parse(asset.window[1] + 'T00:00:00Z');
    if (Number.isNaN(a) || Number.isNaN(b)) return null;
    return (b - a) / 86400000; /* 天 */
  };

  /* 週線 payload 要留給下一個區塊比對，所以宣告在區塊外 */
  let wkSnap = null;

  {
    const wk = await getJSON('/api/confluence/ohlc?interval=1wk&range=5y&refresh=1');
    wkSnap = wk;
    ok('週線端點回 200 且 ok', wk.ok === true && wk.interval === '1wk',
      `interval=${wk.interval}`);
    ok('週線的 range 標記為 5y', wk.range === '5y', String(wk.range));

    const d = ohlc.assets.ES;
    const w = wk.assets.ES;
    if (d && d.ok && w && w.ok) {
      const dSpan = daySpan(d);
      const wSpan = daySpan(w);
      ok('週線的時間跨度遠大於日線（確實換了粒度，不是快取錯配）',
        dSpan != null && wSpan != null && wSpan > dSpan * 2,
        `日線 ${dSpan ? Math.round(dSpan) : '?'} 天 / 週線 ${wSpan ? Math.round(wSpan) : '?'} 天`);
      ok('日線的時間跨度符合 1y 量級（約 200~400 天）',
        dSpan != null && dSpan > 200 && dSpan < 400,
        dSpan ? Math.round(dSpan) + ' 天' : '無 window');
      ok('週線的時間跨度符合 5y 量級（約 1000~2000 天）',
        wSpan != null && wSpan > 1000 && wSpan < 2000,
        wSpan ? Math.round(wSpan) + ' 天' : '無 window');
      /*
       * 同一段期間的最後一根，日線與週線的收盤應該接近但不相等。
       * 若完全相等，很可能是拿到了同一份日線資料。
       */
      const dc = d.ohlc[d.ohlc.length - 1][4];
      const wc = w.ohlc[w.ohlc.length - 1][4];
      ok('週線最後一根收盤與日線接近（同期間，非另一批資料）',
        Math.abs(dc - wc) / Math.max(1, dc) < 0.15,
        `日線 ${dc} / 週線 ${wc}`);
      /*
       * 兩者的終點日期必須幾乎相同 —— 這是「都在畫到最新一根」
       * 的證據。若終點差很多，那不是粒度問題，是其中一份資料
       * 的時間軸壞了（例如上游回了一年前的舊快照）。
       */
      const wEnd = Date.parse(w.window[1] + 'T00:00:00Z');
      const dEnd = Date.parse(d.window[1] + 'T00:00:00Z');
      ok('日線與週線的終點日期相差不超過 7 天',
        Math.abs(wEnd - dEnd) / 86400000 <= 7,
        `日線 ${d.window[1]} / 週線 ${w.window[1]}`);
    } else {
      ok('週線的 ES 可取用（供粒度比對）', false, '缺少 ES 資料');
    }
  }

  /*
   * ── 切回日線必須拿到日線（不能被週線快取污染）──────────────
   */
  {
    const back = await getJSON('/api/confluence/ohlc?interval=1d&range=1y&refresh=1');
    ok('切回日線時 interval 標記正確（快取未互相污染）',
      back.interval === '1d' && back.range === '1y',
      `${back.range}/${back.interval}`);
    const dSpan = daySpan(back.assets.ES);
    /*
     * ⚠ 這裡必須用上面那一份「週線」payload（wkSnap），
     * 不能再用 ohlc.assets.ES —— 那個是**日線**的初次查詢結果。
     * 第一版就是這樣寫的，於是斷言變成「日線 vs 日線」，
     * 永遠得到「日 230 天 / 週 230 天」，看起來像快取被污染，
     * 實際上是測試自己拿錯了比對對象。
     */
    const wSpan = daySpan(wkSnap && wkSnap.assets ? wkSnap.assets.ES : null);
    ok('切回日線後時間跨度回到日線水位（兩種粒度各自獨立）',
      dSpan != null && wSpan != null && dSpan < wSpan,
      `日 ${dSpan ? Math.round(dSpan) : '?'} 天 / 週 ${wSpan ? Math.round(wSpan) : '?'} 天`);

    /*
     * ── 真正的粒度指紋：相鄰兩根的時間間距 ──────────────────
     *
     * 第二版的判據是「日線與週線最後一根的 t 不同」，這也是錯的。
     * Yahoo 的週線與日線都把最後一根標在**同一個交易日**的
     * 開盤時戳上，所以兩者的 t 完全相同（實測都是 1796268715000）。
     * 這是正常行為，不是快取污染 —— 若照著紅字去改，只會把
     * 一份正確的資料源改壞。
     *
     * 真正騙不了人的是「相鄰兩根差多久」：
     *   · 日線 → 中位間距約 1 天（跨週末會到 3 天）
     *   · 週線 → 中位間距約 7 天
     * 快取若被污染，日線那份會被當成週線用，間距仍是 1 天。
     */
    const medianGapDays = (asset) => {
      if (!asset || !asset.ok || !Array.isArray(asset.ohlc) || asset.ohlc.length < 5) return null;
      const gaps = [];
      for (let i = 1; i < asset.ohlc.length; i += 1) {
        const a = asset.ohlc[i - 1][0];
        const b = asset.ohlc[i][0];
        if (!a || !b) continue;
        gaps.push(Math.abs(b - a) / 86400000);
      }
      if (!gaps.length) return null;
      gaps.sort((x, y) => x - y);
      return gaps[Math.floor(gaps.length / 2)];
    };

    const dGap = medianGapDays(back.assets.ES);
    const wGap = medianGapDays(wkSnap && wkSnap.assets ? wkSnap.assets.ES : null);
    ok('日線的相鄰間距約 1 天（真的是日 K）',
      dGap != null && dGap >= 0.9 && dGap <= 4,
      dGap != null ? dGap.toFixed(2) + ' 天' : '資料不足');
    ok('週線的相鄰間距約 7 天（真的是週 K，不是把日線當週線用）',
      wGap != null && wGap >= 6 && wGap <= 9,
      wGap != null ? wGap.toFixed(2) + ' 天' : '資料不足');
    ok('週線間距至少是日線的 3 倍（兩種粒度各自獨立）',
      dGap != null && wGap != null && wGap > dGap * 3,
      `日 ${dGap ? dGap.toFixed(2) : '?'} 天 / 週 ${wGap ? wGap.toFixed(2) : '?'} 天`);
  }

  /* ---------------------------------------------------------
     三、單一來源驗證（本測試最重要的一段）
     --------------------------------------------------------- */
  section('三、單一來源：前端與伺服器算出的四工具必須逐項相同');

  {
    /*
     * 直接 require 兩支模組並餵同一組 K 線。
     *
     * 這比「比對 API 回應」更嚴格：API 回應是 cross-market 算完再
     * 序列化的，若前端那份有 bug，API 看起來仍是對的。
     * 這裡讓兩份程式跑同一組輸入，逐數字比對。
     */
    const cmTools = require(path.join(__dirname, '..', 'lib', 'cm-tools.js'));
    const cm = require(path.join(__dirname, '..', 'lib', 'cross-market.js'));

    /* 造一組有波動、有缺口的 K 線，讓四工具都能算出東西 */
    const bars = [];
    let price = 7000;
    for (let i = 0; i < 260; i += 1) {
      const drift = Math.sin(i / 11) * 60 + Math.sin(i / 37) * 130;
      const c = price + drift;
      const o = c - Math.sin(i / 5) * 12;
      const h = Math.max(o, c) + 8;
      const l = Math.min(o, c) - 8;
      /* 每 40 根插一個向上跳空，確保缺口偵測真的被觸發 */
      const gap = (i % 40 === 0 && i > 0) ? 60 : 0;
      bars.push({
        t: Date.UTC(2026, 0, 1) + i * 86400000,
        o: o + gap, h: h + gap, l: l + gap, c: c + gap, v: 10000 + i * 10,
      });
    }

    /*
     * ── 關鍵：兩邊要吃「同一段」K 線 ──────────────────────
     * cross-market 的 analyzeAsset 會先 slice(-PLOT_BARS) 再算四工具
     * （斐波那契與通道的錨點由「可見範圍」決定，換了範圍就該換一組價位）。
     * 所以要讓前端那份也吃同樣的 160 根，否則比的是兩個不同視窗——
     * 那不是「兩份實作不一致」，是「輸入不同」。
     *
     * 但**均線不吃截尾**：它必須在完整序列上算再切尾（否則 SMA200
     * 在 160 根上永遠湊不滿）。所以 closesAll 給完整 260 根、
     * offset 給 100，重現 analyzeAsset 的 warmup 行為。
     */
    const PLOT = 160;
    const viewBars = bars.slice(-PLOT);
    const closesAll = bars.map((b) => b.c);

    const A = cmTools.fourTools(viewBars, {
      closesAll,
      offset: bars.length - PLOT,
      minGapPct: 0.5,
    });
    /* cross-market 的 analyzeAsset 是它對外的入口，內部走同一支 cm-tools */
    const B = cm.analyzeAsset('ES', bars);

    ok('兩邊的 Fib 錨點高低點相同',
      A.fib.anchor.highPrice === B.anchor.highPrice
      && A.fib.anchor.lowPrice === B.anchor.lowPrice,
      `${A.fib.anchor.highPrice}/${A.fib.anchor.lowPrice} vs ${B.anchor.highPrice}/${B.anchor.lowPrice}`);
    ok('兩邊的 Fib 錨點索引相同',
      A.fib.anchor.highIdx === B.anchor.highIdx
      && A.fib.anchor.lowIdx === B.anchor.lowIdx,
      `hi ${A.fib.anchor.highIdx}/${B.anchor.highIdx} lo ${A.fib.anchor.lowIdx}/${B.anchor.lowIdx}`);

    let fibSame = true;
    const fibDiff = [];
    for (const k of ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1']) {
      if (Math.abs(A.fib.levels[k] - B.fibs[k]) > 1e-6) {
        fibSame = false;
        fibDiff.push(`${k}: ${A.fib.levels[k]} vs ${B.fibs[k]}`);
      }
    }
    ok('八階 Fib 價位逐項相同', fibSame, fibDiff.join('; '));

    ok('通道上軌序列完全相同',
      A.channel.upper.length === B.channel.upper.length
      && A.channel.upper.every((v, i) => Math.abs(v - B.channel.upper[i]) < 1e-6),
      `len ${A.channel.upper.length} vs ${B.channel.upper.length}`);
    ok('通道來源判定相同',
      A.channel.source === B.channel.source,
      `${A.channel.source} vs ${B.channel.source}`);
    ok('通道貼合判定相同',
      A.channel.fitsPrice === B.channel.fitsPrice,
      `${A.channel.fitsPrice} vs ${B.channel.fitsPrice}`);

    /*
     * 缺口：這裡刻意用「百分比門檻」對「絕對點數門檻」，
     * 所以不比數量，只比「同一組門檻下結果一致」。
     * 用視窗最後一根收盤 × 0.5% 換算成點數餵給 cross-market 那側。
     */
    const absGap = viewBars[viewBars.length - 1].c * 0.005;
    const gapsB = cm.detectGaps(viewBars, absGap);
    const gapsA = cmTools.detectGaps(viewBars, { minGap: absGap });
    ok('缺口偵測結果完全一致（相同門檻下）',
      gapsA.length === gapsB.length
      && gapsA.every((g, i) => g.idx === gapsB[i].idx && g.dir === gapsB[i].dir),
      `${gapsA.length} vs ${gapsB.length}`);

    ok('Inside Bar 偵測結果完全一致',
      A.insideBars.length === B.insideBars.length
      && A.insideBars.every((v, i) => v === B.insideBars[i]),
      `${A.insideBars.length} vs ${B.insideBars.length}`);

    ok('五均線尾值一致',
      Math.abs(A.ma.ema8 - B.ema8) < 1e-6
      && Math.abs(A.ma.sma200 - B.sma200) < 1e-6,
      `ema8 ${A.ma.ema8}/${B.ema8} sma200 ${A.ma.sma200}/${B.sma200}`);
  }

  /* ---------------------------------------------------------
     四、互動圖的價位與伺服器直接算的一致
     --------------------------------------------------------- */
  section('四、互動圖價位與伺服器算法同源');

  {
    /*
     * 這一段原本比對 /api/confluence（五格評分卡）與 /api/confluence/ohlc
     * 的 Fib 價位。前一支端點已隨共振頁下線，所以改成比對
     * 「端點回的東西」與「伺服器端自己 require 同一支模組算的東西」。
     *
     * 後者其實是更有力的斷言：它證明 API 沒有在中間動手腳
     * （四捨五入之外），前端拿到的價位就是 cm-tools 算出來的那個。
     */
    const cm = require('../lib/cross-market');
    let same = 0;
    let diff = 0;
    const diffs = [];

    for (const k of ['VIX', 'ES', 'NQ', 'YM', 'SOX']) {
      const a = ohlc.assets[k];
      if (!a || !a.ok) continue;
      /* 用端點送來的 OHLC 反推，確認工具價位與那批 K 線自洽 */
      const candles = a.ohlc.map((r) => ({
        t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5],
      }));
      const anchor = cm.findSwingAnchors(candles);
      if (!anchor) continue;
      const fibs = cm.computeFibs(anchor.lowPrice, anchor.highPrice);
      for (const fk of Object.keys(fibs)) {
        const got = a.tools.fibs[fk];
        const want = fibs[fk];
        if (!Number.isFinite(got) || !Number.isFinite(want)) continue;
        if (Math.abs(got - want) > 0.011) {
          diff += 1;
          diffs.push(`${k}.${fk} ${got} vs ${want}`);
        } else same += 1;
      }
    }
    ok('端點送的 Fib 價位與從同一批 K 線重算的一致（容差 0.011，僅四捨五入）',
      diff === 0 && same > 0,
      `${same} 項相符 / ${diff} 項不符 ${diffs.slice(0, 3).join('; ')}`);
  }

  {
    /*
     * 通道包絡：上軌必須每個點都 >= 最高價、下軌 <= 最低價，
     * 且 startIdx 之前必須是 null（不懸空）。
     *
     * 這兩件事是通道演算法的核心承諾，而且它們的失敗方式
     * 都「看起來很正常」—— 線破了只是看起來有點怪，
     * 懸空的線則像是一條真實的支撐。
     */
    let checked = 0;
    let bad = 0;
    let floating = 0;
    for (const k of ['VIX', 'ES', 'NQ', 'YM', 'SOX']) {
      const a = ohlc.assets[k];
      if (!a || !a.ok) continue;
      const ch = a.tools.channel;
      if (!ch || !ch.upper) continue;
      const si = ch.startIdx;
      if (typeof si !== 'number') continue;
      checked += 1;
      let breach = false;
      for (let i = si; i < a.ohlc.length; i += 1) {
        const hi = a.ohlc[i][2];
        const lo = a.ohlc[i][3];
        if (ch.upper[i] != null && hi > ch.upper[i] + 0.05) breach = true;
        if (ch.lower[i] != null && lo < ch.lower[i] - 0.05) breach = true;
      }
      if (breach) { bad += 1; }
      /* startIdx 之前必須是 null */
      for (let i = 0; i < si; i += 1) {
        if (ch.upper[i] != null || ch.lower[i] != null) { floating += 1; break; }
      }
    }
    ok('通道在結構起點之後完整包住所有 K 線（無穿出）',
      checked > 0 && bad === 0, `${checked} 檔檢查 / ${bad} 檔穿出`);
    ok('通道在 startIdx 之前為 null（線不懸空）',
      checked > 0 && floating === 0, `${floating} 檔有懸空線`);
  }

  /* ---------------------------------------------------------
     五、瀏覽器端：互動圖與個股圖的四工具
     --------------------------------------------------------- */
  section('五、瀏覽器端渲染');

  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const consoleErrors = [];
  let page = null;

  try {
    page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

    /* ---- 5a 首頁的指數互動圖 ---- */
    /*
     * 目標從 #/confluence 改成首頁（#/predict 是預設路由，空 hash 也到這裡）。
     * 圖表容器 #homeKline 在 index.html 是 hidden，由 index-kline.js
     * 的 show() 打開 —— 而 show() 是由 app.js 的 onPredict 呼叫的。
     * 所以這段同時在驗「路由有沒有把圖打開」這件事。
     */
    await page.goto(BASE + '/#/predict', { waitUntil: 'domcontentloaded' });

    /*
     * ⚠ 先確認 #homeKline 不在 hidden 狀態。
     * 若 index-kline.js 的載入順序被改動（排到 app.js 之後），
     * show() 永遠不會被呼叫，容器一直是 hidden，
     * 而 canvas 根本不會存在 —— 下面的 waitForSelector 會逾時，
     * 得到的是一句「找不到元素」，看不出真正原因。
     */
    const hostOpen = await page.waitForFunction(() => {
      const h = document.getElementById('homeKline');
      return !!h && !h.hidden && !!document.getElementById('cmxCanvas');
    }, { timeout: 25000 }).then(() => true).catch(() => false);
    ok('首頁 #homeKline 已顯示且內部有畫布（onPredict 有呼叫 show）', hostOpen);

    ok('首頁出現互動圖畫布 #cmxCanvas', !!(await page.$('#cmxCanvas')));

    /* 等資料載入（canvas 從 display:none 變可見） */
    await page.waitForFunction(() => {
      const c = document.getElementById('cmxCanvas');
      if (!c) return false;
      if (c.style.display === 'none') return false;
      const g = window.SA && window.SA.homeKline && window.SA.homeKline.geom;
      return !!g && g.n > 0;
    }, { timeout: 30000 }).catch(() => null);

    const g1 = await page.evaluate(() => {
      const g = window.SA && window.SA.homeKline && window.SA.homeKline.geom;
      if (!g) return null;
      return {
        n: g.n, total: g.total, start: g.start, count: g.count,
        interval: g.interval, type: g.type,
        hasFib: !!(window.SA.homeKline.state.data
          && window.SA.homeKline.state.data.assets[window.SA.homeKline.state.key]),
      };
    });
    ok('互動圖有幾何資料（geom.n > 0）', !!g1 && g1.n > 0,
      g1 ? `n=${g1.n} total=${g1.total}` : 'geom 為 null');
    ok('互動圖預設顯示 120 根（不是全部）', !!g1 && g1.count === 120,
      g1 ? 'count=' + g1.count : '');
    ok('互動圖預設為日線 K 線', !!g1 && g1.interval === '1d' && g1.type === 'candle',
      g1 ? `${g1.interval}/${g1.type}` : '');

    /*
     * 預設視窗必須「貼齊最新」，不是從最左邊數 120 根。
     *
     * 這是個不會報錯的缺陷：原本 state.view.start 寫死 0，
     * 160 根資料下畫面停在 4/16 ~ 10/6，而最新資料是 12/3。
     * 使用者一打開看到的是兩個月前為止的走勢；更糟的是通道是從
     * 「最近一個結構」起畫（startIdx 常 > 100），整條通道只剩
     * 右邊一欄 —— 像素量到 70 px，看起來像「這檔沒通道」。
     *
     * 斷言寫成「可見區間右緣就是資料尾端」，而非比對固定 start 值，
     * 這樣資料根數改變（160 → 250）時測試不會假性失敗。
     */
    ok('預設視窗貼齊最新一根（不是顯示最舊的 120 根）',
      !!g1 && g1.start + g1.count === g1.total,
      g1 ? `start=${g1.start} count=${g1.count} total=${g1.total}`
        + `（右緣必須等於 total，否則看到的是舊資料）` : '');

    /*
     * 逐像素稽核：畫布上必須同時出現
     *   紅、綠（K 線）、五均線色、Fib 灰、通道藍、青（Inside Bar）
     * 這比「canvas 有內容」嚴格得多——只畫了均線也會過前者。
     */
    const px = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      const want = {
        up: [217, 43, 43],
        down: [15, 157, 88],
        ema8: [41, 98, 255],
        ema21: [242, 169, 0],
        sma50: [76, 175, 80],
        sma100: [255, 152, 0],
        sma200: [242, 54, 69],
        fib: [148, 163, 184],
        channel: [29, 78, 216],
        ib: [0, 188, 212],
      };
      const hit = {};
      Object.keys(want).forEach((k) => { hit[k] = 0; });
      let nonWhite = 0;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
        if (a < 10) continue;
        if (!(r > 248 && g > 248 && b > 248)) nonWhite += 1;
        for (const k of Object.keys(want)) {
          const w = want[k];
          if (Math.abs(r - w[0]) <= 12 && Math.abs(g - w[1]) <= 12 && Math.abs(b - w[2]) <= 12) {
            hit[k] += 1;
            break;
          }
        }
      }
      return { hit, nonWhite, total: (c.width * c.height) };
    });

    ok('畫布非空白（非白像素 > 畫布 1%）',
      px.nonWhite > px.total * 0.01,
      `${((px.nonWhite / px.total) * 100).toFixed(1)}%`);
    ok('K 線上漲用紅（紅漲綠跌慣例）', px.hit.up > 200, px.hit.up + ' px');
    ok('K 線下跌用綠', px.hit.down > 200, px.hit.down + ' px');
    ok('EMA8 藍線畫出', px.hit.ema8 > 60, px.hit.ema8 + ' px');
    ok('EMA21 橙黃線畫出', px.hit.ema21 > 60, px.hit.ema21 + ' px');
    ok('SMA50 綠線畫出', px.hit.sma50 > 60, px.hit.sma50 + ' px');
    ok('SMA100 橙線畫出', px.hit.sma100 > 60, px.hit.sma100 + ' px');
    ok('SMA200 紅線畫出', px.hit.sma200 > 60, px.hit.sma200 + ' px');
    ok('Fib 八階灰線畫出', px.hit.fib > 400, px.hit.fib + ' px');
    ok('通道藍線畫出', px.hit.channel > 200, px.hit.channel + ' px');
    ok('Inside Bar 青色標記畫出', px.hit.ib > 20, px.hit.ib + ' px');

    /* ---- 5b 圖表設定面板：齒輪開關 + 圖層真的有效 ---- */
    /*
     * 面板預設是收合的（首頁要保持簡潔）。要點圖層就得先開面板 ——
     * 這一段同時驗「齒輪有沒有把面板打開」這件事，
     * 因為面板內的所有按鈕在 hidden 狀態下都點不到。
     */
    {
      const closedAtFirst = await page.evaluate(() => {
        const p = document.getElementById('hkPanel');
        return !!p && p.hidden;
      });
      ok('圖表設定面板預設收起（首頁不被工具列佔滿）', closedAtFirst);

      await page.click('#hkGear');
      await page.waitForTimeout(200);
      const opened = await page.evaluate(() => {
        const p = document.getElementById('hkPanel');
        const g = document.getElementById('hkGear');
        return {
          visible: !!p && !p.hidden,
          expanded: g ? g.getAttribute('aria-expanded') : null,
          groups: p ? p.querySelectorAll('.hk-group').length : 0,
          hasIv: !!document.querySelector('#hkIv [data-iv]'),
          hasType: !!document.querySelector('#hkType [data-type]'),
          hasOv: !!document.querySelector('#hkOvs [data-ov]'),
          hasRange: !!document.querySelector('#hkRanges [data-count]'),
        };
      });
      ok('齒輪點開後面板顯示', opened.visible);
      ok('齒輪的 aria-expanded 同步為 true', opened.expanded === 'true',
        String(opened.expanded));
      ok('面板含週期／類型／圖層／範圍四組',
        opened.groups === 4, opened.groups + ' 組');
      ok('四組各自的選項都在',
        opened.hasIv && opened.hasType && opened.hasOv && opened.hasRange,
        `iv=${opened.hasIv} type=${opened.hasType} ov=${opened.hasOv} range=${opened.hasRange}`);
    }

    const ovBefore = await page.evaluate(() => window.SA.homeKline.state.overlays.fib);
    await page.click('#hkOvs [data-ov="fib"]');
    await page.waitForTimeout(220);
    const pxNoFib = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 10) continue;
        if (Math.abs(d[i] - 148) <= 12 && Math.abs(d[i + 1] - 163) <= 12
          && Math.abs(d[i + 2] - 184) <= 12) n += 1;
      }
      return n;
    });
    ok('關掉 Fib 圖層後灰線大幅減少', ovBefore === true && pxNoFib < px.hit.fib * 0.5,
      `開 ${px.hit.fib} px → 關 ${pxNoFib} px`);
    /* 開回來，供後續斷言 */
    await page.click('#hkOvs [data-ov="fib"]');
    await page.waitForTimeout(200);

    /* ---- 5b-2 圖表類型切換（K 線 ↔ 折線）---- */
    {
      await openPanel();
      await page.click('#hkType [data-type="line"]');
      await page.waitForTimeout(260);
      const lineMode = await page.evaluate(() => {
        const g = window.SA.homeKline.geom;
        return { type: g ? g.type : null, n: g ? g.n : 0 };
      });
      ok('切到折線後 geom.type === line', lineMode.type === 'line',
        String(lineMode.type));

      /*
       * ── 折線模式不該再畫 K 線實體 ────────────────────────────
       *
       * ⚠ 這裡只能數「繪圖區」的紅像素，不能數整張畫布。
       *
       * 為什麼：成交量柱也用紅色（rgba(217,43,43,.35)），而
       * canvas 的 getImageData 回的是**未預乘 alpha** 的值 ——
       * 也就是 rgb 仍然是 217,43,43，只有 alpha 是 89。
       * 所以「整張畫布數紅色」在折線模式下仍然會數到上萬個
       * 成交量柱的像素，看起來像「折線模式還在畫 K 線」。
       *
       * 我第一次就是這樣寫的，斷言從 16653 掉到 11389 就失敗了 ——
       * 但那個 11389 全部來自成交量柱，程式其實完全正確。
       * 差一點就把它當成 bug 去改繪圖程式碼。
       *
       * 正確判據：只看 padT ~ padT+plotH 這段（K 線所在的區域）。
       */
      const lineRed = await page.evaluate(() => {
        const c = document.getElementById('cmxCanvas');
        const g = window.SA.homeKline.geom;
        const top = Math.floor(g.padT) * (c.height / c.getBoundingClientRect().height);
        const bot = (g.padT + g.plotH) * (c.height / c.getBoundingClientRect().height);
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let up = 0;
        for (let y = Math.max(0, Math.floor(top)); y < Math.min(c.height, Math.ceil(bot)); y++) {
          for (let x = 0; x < c.width; x++) {
            const i = (y * c.width + x) * 4;
            if (d[i + 3] < 10) continue;
            if (Math.abs(d[i] - 217) <= 12 && Math.abs(d[i + 1] - 43) <= 12
              && Math.abs(d[i + 2] - 43) <= 12) up += 1;
          }
        }
        return up;
      });
      ok('折線模式的繪圖區不再有 K 線紅實體',
        lineRed < px.hit.up * 0.15,
        `繪圖區紅像素 ${lineRed}（K 線模式整張 ${px.hit.up}，含成交量柱）`);

      await openPanel();
      await page.click('#hkType [data-type="candle"]');
      await page.waitForTimeout(260);
      const backToCandle = await page.evaluate(() => {
        const g = window.SA.homeKline.geom;
        return g ? g.type : null;
      });
      ok('切回 K 線後 geom.type === candle', backToCandle === 'candle',
        String(backToCandle));
    }

    /* ---- 5c 切標的 ---- */
    for (const k of ['NQ', 'YM', 'SOX', 'VIX', 'ES']) {
      await page.click(`.hk-tab[data-key="${k}"]`);
      await page.waitForTimeout(260);
      const gk = await page.evaluate(() => {
        const g = window.SA.homeKline.geom;
        const c = document.getElementById('cmxCanvas');
        if (!g || !c) return null;
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let nonWhite = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 10 && !(d[i] > 248 && d[i + 1] > 248 && d[i + 2] > 248)) nonWhite += 1;
        }
        return { n: g.n, key: window.SA.homeKline.state.key, nonWhite };
      });
      ok(`切到 ${k} 後有 K 線（geom.n > 0 且非空白）`,
        !!gk && gk.n > 0 && gk.nonWhite > 500,
        gk ? `n=${gk.n} 非白=${gk.nonWhite}` : 'null');
    }

    /*
     * ── 面板在「點擊面板以外的地方」時會收起 ────────────────────
     * 這是刻意的產品行為（首頁不該一直擺著一整排工具），
     * 但它意味著：切標的、移滑鼠到畫布之後，面板就不在了，
     * 後面每一段要操作面板的測試都必須先重新打開。
     *
     * 之前沒有這個輔助函式，測試在「切完標的、hover 完畫布」
     * 之後去點範圍按鈕就直接逾時 —— 而失敗訊息是
     * 「element is not visible」，完全看不出是「面板被收起來了」。
     */
    async function openPanel() {
      const visible = await page.evaluate(() => {
        const p = document.getElementById('hkPanel');
        return !!p && !p.hidden;
      });
      if (!visible) {
        await page.click('#hkGear');
        await page.waitForFunction(() => {
          const p = document.getElementById('hkPanel');
          return !!p && !p.hidden;
        }, { timeout: 5000 }).catch(() => null);
      }
    }

    /* ---- 5d hover 提示 ---- */
    {
      const cv = await page.$('#cmxCanvas');
      const box = await cv.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(200);
      const tip = await page.evaluate(() => {
        const t = document.getElementById('cmxTip');
        return { hidden: t.hidden, text: t.textContent || '' };
      });
      ok('hover 時提示框顯示', !tip.hidden, tip.hidden ? '仍隱藏' : '已顯示');
      ok('提示框含開高低收',
        tip.text.indexOf('開') >= 0 && tip.text.indexOf('收') >= 0,
        tip.text.slice(0, 40));
    }

    /* ---- 5e 區間切換 ---- */
    {
      await openPanel();
      await page.click('#hkRanges [data-count="60"]');
      await page.waitForTimeout(260);
      const g60 = await page.evaluate(() => {
        const g = window.SA.homeKline.geom;
        return g ? { n: g.n, count: g.count } : null;
      });
      ok('切到 60 根後 geom.n === 60', !!g60 && g60.n === 60,
        g60 ? 'n=' + g60.n : 'null');
      await openPanel();
      await page.click('#hkRanges [data-count=""]');
      await page.waitForTimeout(260);
      const gAll = await page.evaluate(() => {
        const g = window.SA.homeKline.geom;
        return g ? { n: g.n, total: g.total } : null;
      });
      ok('切到「全部」後 geom.n === total', !!gAll && gAll.n === gAll.total,
        gAll ? `n=${gAll.n} total=${gAll.total}` : 'null');

      /* 回到 120 根，讓後續的週線測試從一個已知狀態開始 */
      await openPanel();
      await page.click('#hkRanges [data-count="120"]');
      await page.waitForTimeout(240);
    }

    /* ---- 5f 週期切換：週線必須真的換一批資料 ---- */
    {
      /*
       * 記下日線的「時間跨度」，而不是根數。
       *
       * 見上面第二章的長註解：analyzeAsset 會 slice(-160)，
       * 所以日線與週線的 bars 永遠都是 160。用 bars 比大小
       * 等於在斷言裡寫死一個架構上不可能成立的期待。
       * window 的起點才真的會隨粒度改變。
       */
      const dailySpan = await page.evaluate(() => {
        const a = (window.SA.homeKline.state.data.assets.ES) || null;
        if (!a || !a.ok || !Array.isArray(a.window)) return null;
        const s = Date.parse(a.window[0] + 'T00:00:00Z');
        const e = Date.parse(a.window[1] + 'T00:00:00Z');
        return Number.isNaN(s) || Number.isNaN(e) ? null : (e - s) / 86400000;
      });
      ok('切週線前先記下日線的時間跨度', dailySpan != null && dailySpan > 0,
        dailySpan ? Math.round(dailySpan) + ' 天' : 'null');

      await openPanel();
      await page.click('#hkIv [data-iv="1wk"]');
      /* 週線要重新取數，比切標的慢一些 */
      const gotWeek = await page.waitForFunction(() => {
        const s = window.SA.homeKline.state;
        return s.dataIv === '1wk' && s.data && s.data.interval === '1wk';
      }, { timeout: 30000 }).then(() => true).catch(() => false);
      ok('切週線後確實取得週線資料（dataIv === 1wk）', gotWeek);

      const wk = await page.evaluate(() => {
        const s = window.SA.homeKline.state;
        const g = window.SA.homeKline.geom;
        const a = s.data.assets.ES || null;
        let span = null;
        if (a && a.ok && Array.isArray(a.window)) {
          const ss = Date.parse(a.window[0] + 'T00:00:00Z');
          const ee = Date.parse(a.window[1] + 'T00:00:00Z');
          if (!Number.isNaN(ss) && !Number.isNaN(ee)) span = (ee - ss) / 86400000;
        }
        return {
          interval: s.data.interval,
          range: s.data.range,
          bars: a ? a.bars : 0,
          span: span,
          n: g ? g.n : 0,
          geomIv: g ? g.interval : null,
        };
      });
      ok('週線的 range 為 5y（日線是 1y）', wk.range === '5y', String(wk.range));
      ok('週線的時間跨度遠大於日線（粒度真的換了，不是拿到日線快取）',
        wk.span != null && dailySpan != null && wk.span > dailySpan * 2,
        `週線 ${wk.span ? Math.round(wk.span) : '?'} 天 vs 日線 ${dailySpan ? Math.round(dailySpan) : '?'} 天`);
      ok('週線仍有內容可畫（geom.n > 0）', wk.n > 0, 'n=' + wk.n);
      ok('geom 的 interval 標記同步為 1wk',
        wk.geomIv === '1wk', String(wk.geomIv));

      /* 切回日線 */
      await openPanel();
      await page.click('#hkIv [data-iv="1d"]');
      const backDaily = await page.waitForFunction(() => {
        const s = window.SA.homeKline.state;
        return s.dataIv === '1d';
      }, { timeout: 30000 }).then(() => true).catch(() => false);
      ok('切回日線成功', backDaily);
      const backSpan = await page.evaluate(() => {
        const a = (window.SA.homeKline.state.data.assets.ES) || null;
        if (!a || !a.ok || !Array.isArray(a.window)) return null;
        const s = Date.parse(a.window[0] + 'T00:00:00Z');
        const e = Date.parse(a.window[1] + 'T00:00:00Z');
        return Number.isNaN(s) || Number.isNaN(e) ? null : (e - s) / 86400000;
      });
      ok('切回日線後跨度回到日線水位（快取未互相污染）',
        backSpan != null && dailySpan != null && Math.abs(backSpan - dailySpan) < 30,
        `${backSpan ? Math.round(backSpan) : '?'} 天 vs 原 ${dailySpan ? Math.round(dailySpan) : '?'} 天`);
    }

    /*
     * ---- 5g 詳情頁要把首頁圖收起來 ----
     *
     * 這一段驗的是「不干擾個股頁」的承諾。若 hide() 沒被呼叫，
     * 使用者點進任一檔股票時，上方仍掛著一張 NQ 走勢圖，
     * 把個股內容整個往下擠 —— 而畫面不會有任何錯誤。
     */
    {
      await page.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1200);
      const hiddenOnDetail = await page.evaluate(() => {
        const h = document.getElementById('homeKline');
        return { exists: !!h, hidden: h ? h.hidden : null };
      });
      ok('個股詳情頁收起首頁指數圖（不搶版面）',
        hiddenOnDetail.exists && hiddenOnDetail.hidden === true,
        JSON.stringify(hiddenOnDetail));
    }

    /* ---- 5h 返回首頁時圖要回來（且不是重新載入）---- */
    {
      await page.goto(BASE + '/#/predict', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1200);
      const backHome = await page.evaluate(() => {
        const h = document.getElementById('homeKline');
        const g = window.SA.homeKline.geom;
        return {
          hidden: h ? h.hidden : null,
          n: g ? g.n : 0,
          key: window.SA.homeKline.state.key,
        };
      });
      ok('回到首頁時指數圖重新出現並可繪製',
        backHome.hidden === false && backHome.n > 0,
        JSON.stringify(backHome));
    }

    /* ---- 5i 不得有 console 錯誤 ---- */
    {
      /*
       * 過濾掉與本次改動無關的既有噪音（例如外部字型的 404）。
       * 這裡只在意自家腳本丟出的錯誤：
       * 「Cannot read properties of null / undefined」這類
       * 幾乎一定是某個元素改名或沒掛上。
       */
      const relevant = consoleErrors.filter((t) => (
        /index-kline|homeKline|cmxCanvas|hk-/.test(t)
        || /is not a function/.test(t)
        || /Cannot read propert/.test(t)
      ));
      ok('瀏覽器沒有與指數圖相關的 JS 錯誤',
        relevant.length === 0, relevant.slice(0, 3).join(' | ') || '無');
    }

    /* ---- 6 個股 K 線頁的四工具（確認這次改動沒有波及它）---- */
    section('六、個股 K 線頁的四工具圖層');

    /*
     * 個股頁進站時是「空圖」——必須先查一支股票才會畫。
     * 這裡走真實使用者的路徑（輸入代碼 → 送出表單），
     * 不用任何內部函式，確保測到的就是使用者會遇到的流程。
     */
    await page.fill('#symbolInput', 'AAPL');
    await page.press('#symbolInput', 'Enter');

    /*
     * K 線圖在「技術」分頁（#panel-tech），而個股頁預設顯示的是
     * 「決策」分頁（#panel-decision）。不先切分頁，canvas 的
     * getBoundingClientRect 是 0×0、__geom 也永遠不會有值，
     * 而且不會有任何錯誤——這正是 Playwright 回報
     * 「element is not visible」時最容易誤判成「按鈕壞了」的情況。
     */
    await page.waitForFunction(() => {
      const btn = document.querySelector('#tab-tech');
      return !!btn;
    }, { timeout: 20000 }).catch(() => null);
    await page.click('#tab-tech');
    await page.waitForTimeout(600);

    /* 展開「顯示圖層」。
     *
     * 13 顆圖層按鈕現在收在 <details id="chartLayers"> 內（見 index.html
     * 的說明：那一列要讓給框選，圖層切換屬低頻操作）。<details> 收起時
     * 內容是 display:none，Playwright 的 click 會一直重試到超時，
     * 錯誤訊息是「element is not visible」—— 很容易被誤讀成按鈕壞掉，
     * 其實只是少了「先點開」這一步。
     *
     * 這是真實使用者的操作路徑，不是測試後門。 */
    await page.evaluate(() => {
      const d = document.getElementById('chartLayers');
      if (d && !d.open) d.open = true;
    });
    await page.waitForTimeout(250);

    /* 等 canvas 從 hidden 變可見（分析完成才會 drawChart） */
    await page.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      if (!c) return false;
      const box = c.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && !!(c.__geom);
    }, { timeout: 90000 }).catch(() => null);

    const hasGeom = await page.evaluate(() => {
      const c = document.getElementById('priceChart');
      return !!(c && c.__geom && c.__geom.n > 0);
    });
    ok('個股圖已繪製（__geom.n > 0）', hasGeom);

    /* CMTools 是否可用 */
    const toolsAvail = await page.evaluate(() => !!(window.CMTools && window.CMTools.fourTools));
    ok('瀏覽器上 window.CMTools 可用', toolsAvail);

    /*
     * 按「四工具」模式。
     * 這正是最容易壞的一條：按鈕存在、MODES 存在，
     * 但 drawChart 若沒讀 overlays 的新 key，畫面完全不動也不報錯。
     */
    await page.click('.mode-btn[data-mode-id="mode:tools"]');
    await page.waitForTimeout(700);

    const ovState = await page.evaluate(() => {
      const s = window.SA && window.SA.state;
      return s && s.overlays ? JSON.parse(JSON.stringify(s.overlays)) : null;
    });
    ok('四工具模式把四個圖層全打開',
      !!ovState && ovState.cmma === true && ovState.fib === true
      && ovState.chan === true && ovState.gaps === true,
      JSON.stringify(ovState));
    ok('四工具模式關掉原有 MA5/10/20/60（避免 9 條線糊在一起）',
      !!ovState && ovState.ma === false, ovState ? 'ma=' + ovState.ma : '');

    const cmGeom = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      if (!g || !g.cm) return null;
      return {
        hasFib: !!(g.cm.fib && g.cm.fib.levels && g.cm.fib.anchor),
        fibCount: g.cm.fib && g.cm.fib.levels ? Object.keys(g.cm.fib.levels).length : 0,
        hasChan: !!(g.cm.channel && g.cm.channel.upper),
        chanLen: g.cm.channel && g.cm.channel.upper ? g.cm.channel.upper.length : 0,
        maEma8: g.cm.ma && g.cm.ma.ema8Arr ? g.cm.ma.ema8Arr.length : 0,
        gaps: g.cm.gaps ? g.cm.gaps.length : 0,
        ib: g.cm.insideBars ? g.cm.insideBars.length : 0,
        n: g.n,
      };
    });
    ok('個股圖的四工具已算出（geom.cm 非 null）', !!cmGeom);
    ok('個股圖有 8 階 Fib', !!cmGeom && cmGeom.fibCount === 8,
      cmGeom ? cmGeom.fibCount + ' 階' : '');
    ok('個股圖有通道序列（長度 === 繪製根數）',
      !!cmGeom && cmGeom.chanLen === cmGeom.n,
      cmGeom ? `${cmGeom.chanLen} vs n=${cmGeom.n}` : '');
    ok('個股圖有五均線序列', !!cmGeom && cmGeom.maEma8 === cmGeom.n,
      cmGeom ? `${cmGeom.maEma8} 點` : '');

    /* 逐像素：個股圖上真的畫出 Fib 灰與通道藍嗎 */
    const ppx = await page.evaluate(() => {
      const c = document.getElementById('priceChart');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const want = {
        fib: [148, 163, 184],
        fibEmph: [16, 24, 40],
        channel: [29, 78, 216],
        sma200: [242, 54, 69],
        ema8: [41, 98, 255],
        ib: [0, 188, 212],
      };
      const hit = {};
      Object.keys(want).forEach((k) => { hit[k] = 0; });
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 10) continue;
        for (const k of Object.keys(want)) {
          const w = want[k];
          if (Math.abs(d[i] - w[0]) <= 10 && Math.abs(d[i + 1] - w[1]) <= 10
            && Math.abs(d[i + 2] - w[2]) <= 10) { hit[k] += 1; break; }
        }
      }
      return hit;
    });
    ok('個股圖畫出 Fib 灰線', ppx.fib > 300, ppx.fib + ' px');
    ok('個股圖畫出 Fib 重點階（0.5／0.618 深色）', ppx.fibEmph > 80, ppx.fibEmph + ' px');
    ok('個股圖畫出通道藍線', ppx.channel > 150, ppx.channel + ' px');

    /* 圖例是否列出四工具 */
    const legendTxt = await page.evaluate(() => {
      const el = document.getElementById('chartLegend');
      return el ? el.textContent : '';
    });
    ok('圖例列出 EMA8', legendTxt.indexOf('EMA8') >= 0, legendTxt.slice(0, 60));
    ok('圖例列出 Fib', legendTxt.indexOf('Fib') >= 0);
    ok('圖例列出通道', legendTxt.indexOf('通道') >= 0);

    /* ---- 5h 關閉圖層後真的消失 ---- */
    await page.click('.tab[data-overlay="fib"]');
    await page.waitForTimeout(500);
    const ppxOff = await page.evaluate(() => {
      const c = document.getElementById('priceChart');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 10) continue;
        if (Math.abs(d[i] - 148) <= 10 && Math.abs(d[i + 1] - 163) <= 10
          && Math.abs(d[i + 2] - 184) <= 10) n += 1;
      }
      return n;
    });
    ok('關掉 Fib 圖層後個股圖灰線減少', ppxOff < ppx.fib * 0.6,
      `開 ${ppx.fib} → 關 ${ppxOff}`);

    /* ---- 5i hover 的四工具說明 ---- */
    await page.click('.tab[data-overlay="fib"]');
    await page.waitForTimeout(400);
    {
      const cv = await page.$('#priceChart');
      const box = await cv.boundingBox();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5);
      await page.waitForTimeout(300);
      const tipTxt = await page.evaluate(() => {
        const t = document.getElementById('chartTooltip');
        const bar = document.getElementById('chartInfoBar');
        return ((t && !t.hidden ? t.textContent : '') + ' '
          + (bar && !bar.hidden ? bar.textContent : '')).trim();
      });
      ok('個股 hover 說明含四工具資訊（Fib 區間或通道或 EMA8）',
        tipTxt.indexOf('Fib') >= 0 || tipTxt.indexOf('通道') >= 0
        || tipTxt.indexOf('EMA8') >= 0,
        tipTxt.slice(0, 80));
    }
  } finally {
    await browser.close();
  }

  /* ---------------------------------------------------------
     七、Console 乾淨
     --------------------------------------------------------- */
  section('七、Console 乾淨');

  {
    /* 過濾掉與本次無關的既有噪音（行情來源的 4xx 是常態） */
    const real = consoleErrors.filter((t) => {
      if (/favicon/i.test(t)) return false;
      if (/Failed to load resource/i.test(t)) return false;
      if (/net::ERR_/i.test(t)) return false;
      return true;
    });
    ok('無 JavaScript 例外或 console.error', real.length === 0,
      real.slice(0, 3).join(' | '));
  }

  /* ---------------------------------------------------------
     結果
     --------------------------------------------------------- */
  console.log('\n' + '='.repeat(56));
  console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
  console.log('='.repeat(56));

  if (fail) {
    console.log('\n失敗詳情：');
    failures.forEach((f) => {
      console.log(`\n· ${f.name}`);
      if (f.detail) console.log(`  ${f.detail}`);
    });
    process.exit(1);
  }
})().catch((e) => {
  console.error('\nFATAL', e && e.stack ? e.stack : e);
  process.exit(1);
});
