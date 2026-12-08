/* ===================================================
   首頁 — 指數互動 K 線圖

   ── 這支從哪裡來 ──────────────────────────────────────────
   原本是 #/confluence「跨市場共振」頁裡的單檔互動圖
   （public/confluence-chart.js）。該頁連同五格評分卡、雙軌解讀、
   三層證據裁決、五子圖 PNG 一起下線，只留下「看指數 K 線」這件事，
   搬到首頁（#homeKline）。

   ── 為什麼放在首頁、且放在查詢區之上 ──────────────────────
   大盤方向決定「今天該不該進場」，這件事在使用者決定要查哪一檔
   之前就該知道。放在查詢區下方，等於要求先輸入代碼才看得到環境。

   ── 資料從哪來 ────────────────────────────────────────────
   /api/confluence/ohlc（端點名沿用，避免無謂的改名風險）。
   四工具價位（Fib／通道／缺口／均線）都由伺服器算好送來，
   前端只負責畫 —— 不在瀏覽器重算，避免與個股頁出現兩個版本。

   ── 工具列為什麼只有一顆齒輪 ──────────────────────────────
   舊版是「五個圖層開關 + 三個區間按鈕」平鋪成兩列。那在整頁
   儀表板裡還撐得住，搬到首頁後會變成整頁最吵的一塊 ——
   首頁的主體應該是「查股票」，不是「調圖表」。所以收成
   單一「圖表設定」面板：平時只有一顆齒輪，點開才看到全部選項。

   ── 約束（沿用 macro.js / confluence.js 已驗證三條）────────
     1. 單檔失敗不影響其他檔 —— 各標的獨立，切過去才知道壞了。
     2. 四種狀態分離：載入中 / 抓取失敗 / 該檔本來沒資料 / 正常。
     3. 所有動態字串走 SA.esc()。
   =================================================== */
(function (global) {
  'use strict';

  var SA = global.SA;
  if (!SA) return;

  /*
   * 五檔全留（ES/NQ/YM/SOX + VIX）。
   *
   * 前四檔是「方向」的四種說法，VIX 是「情緒」，性質不同但同樣
   * 是看盤時會來回切換的對象 —— 少了它，使用者看到大盤跌卻不知道
   * 是恐慌還是無量陰跌，得另外開一個網站。
   */
  var ORDER = ['ES', 'NQ', 'YM', 'SOX', 'VIX'];

  /**
   * 顏色。
   *
   * ── 紅漲綠跌 ────────────────────────────────────────────
   * 本站是中文使用者，漲用紅、跌用綠。這與個股頁刻意一致。
   */
  var C = {
    up: '#d92b2b',
    down: '#0f9d58',
    grid: '#eef1f5',
    axis: '#98a2b3',
    text: '#475467',
    bg: '#ffffff',
    ema8: '#2962ff',
    ema21: '#f2a900',
    sma50: '#4caf50',
    sma100: '#ff9800',
    sma200: '#f23645',
    fib: '#94a3b8',
    fibEmph: '#101828',
    channel: '#1d4ed8',
    channelMid: '#64748b',
    gapUp: 'rgba(217,43,43,.9)',
    gapDown: 'rgba(15,157,88,.9)',
    ib: '#00bcd4',
    cross: '#94a3b8',
    hoverBand: 'rgba(29,78,216,.06)',
    volUp: 'rgba(217,43,43,.35)',
    volDown: 'rgba(15,157,88,.35)',
  };

  var state = {
    key: 'ES',
    data: null,           // 整個 /api/confluence/ohlc 的回應
    /*
     * dataIv：這份 data 實際上是哪個週期的資料。
     *
     * 為什麼不直接用 state.interval：
     * 使用者按下「週線」的那一刻，interval 就變成 1wk 了，
     * 但資料要等網路回來才換。中間這段時間兩者不一致，
     * 若不記錄「資料的週期」，畫面上就會出現「副標寫週線、
     * 圖是日 K」的錯配，而且完全沒有載入提示。
     */
    dataIv: null,
    loading: false,
    error: null,
    /* 可見區間：[start, start+count)。count=null 表示全部 */
    view: { start: 0, count: 120 },
    hover: -1,
    /*
     * 圖表設定 —— 三個維度一次講清楚。
     *
     * interval：日線 / 週線。**切換時要重新取數**（伺服器端換
     *   range/interval 抓不同粒度的 K 線），不是前端重採樣。
     * type：K 線 / 折線。純前端繪製差異，不動資料。
     * overlays：五個圖層開關。
     */
    interval: '1d',
    type: 'candle',
    overlays: { ma: true, fib: true, chan: true, gaps: true, vol: true },
    /* 設定面板是否展開（預設收起，保持首頁簡潔） */
    panelOpen: false,
    geom: null,
    raf: 0,
    /* 週線資料是否已載入過（切回日線時可省一次請求，但仍以快取為準） */
    dataByIv: {},
    /*
     * dataAtByIv：dataByIv 每一筆的寫入時間。
     *
     * ── 為什麼一定要有這個（這是一個真實被回報的 bug）──────────
     * 原本 dataByIv 只有內容、沒有時間，load(false) 只要命中就不管
     * 多久之前抓的都直接拿來畫。於是使用者的實際體驗是：
     *
     *   早上 9:30 開首頁 → 圖上畫到 9:30 那根
     *   → 切去別的頁面做別的事（可能是好幾個鐘頭）
     *   → 回到首頁：圖還在、數字還在、console 乾淨，
     *     但**畫的仍是 9:30 的資料**，看起來完全正常。
     *
     * 使用者能看到的唯一線索是「K 線最後一根的日期」，而副標
     * 原本連日期都沒印。所以修法分兩半：這裡記時間設上限，
     * 副標負責把「資料至哪天」講出來。
     */
    dataAtByIv: {},
    refreshing: false,
  };

  function $(id) { return document.getElementById(id); }

  /* HTML 轉義。
     subLine() 產生的是 HTML 片段（現價 / 漲跌 / 口徑三段各自帶樣式），
     但它的呼叫端原本用 sub.textContent = subLine() 寫入，
     於是標籤被當成純文字印出來，畫面會出現一整行
     「<span class="hk-px">7420.25</span>...」。
     改成 innerHTML 之後，所有會進來的外部字串（標的名稱、ticker）
     都必須先過這一關。 */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmt(v, d) {
    if (v == null || !isFinite(v)) return '—';
    var n = Number(v);
    var digits = d == null ? 2 : d;
    if (Math.abs(n) >= 10000) {
      return n.toLocaleString('en-US', {
        minimumFractionDigits: digits, maximumFractionDigits: digits,
      });
    }
    return n.toFixed(digits);
  }

  function fmtInt(v) {
    if (v == null || !isFinite(v)) return '—';
    return Math.round(v).toLocaleString('en-US');
  }

  /**
   * 週期的中文名。
   *
   * ── 為什麼要抽成一支 ────────────────────────────────────────
   * 原本「日線／週線」這個二選一的字串在檔案裡出現三次
   * （render 的載入提示、subLine 的口徑、subLine 的根數說明），
   * 每次都寫成 `x === '1wk' ? '週線' : '日線'`。
   *
   * 加上第三個值（1h）之後，那個三元式會把「1h」誤判成「日線」——
   * 於是使用者切到小時線，副標卻寫「日線 · 共 250 根」。
   * 圖是對的、數字是對的，只有那一行說明是錯的，最難察覺。
   * 集中在這裡就只有一個地方要維護。
   */
  var IV_LABEL = { '1d': '日線', '1wk': '週線', '1h': '小時線' };
  function ivLabel(iv) {
    return IV_LABEL[iv] || IV_LABEL['1d'];
  }

  /**
   * 時間軸與提示框的日期格式。
   *
   * ── 為什麼小時線不能沿用 M/D ────────────────────────────────
   * 一天有 6.5~24 根小時 K，若只印「12/4」，X 軸上連續五個標籤
   * 會是同一串「12/4」——看起來像壞掉，而且完全無法分辨是哪個時段。
   * 小時線必須帶上「時:分」。
   *
   * 用 zh-TW 的 24 小時制（例如 12/4 09:30）而非 12h AM/PM：
   * 全站其他時間顯示都用 24 小時制，混用會讓同一個時刻出現兩種寫法。
   */
  var pad2 = function (n) { return (n < 10 ? '0' : '') + n; };
  function fmtTick(t, iv) {
    if (!t) return '';
    var d = new Date(t);
    if (isNaN(d.getTime())) return '';
    var md = (d.getMonth() + 1) + '/' + d.getDate();
    if (iv === '1h') return md + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    return md;
  }

  /**
   * 提示框裡的完整時間。
   *
   * 日期層級給「2026/12/4」（可以只有日期），小時線一定要帶時刻 ——
   * 游標提示正是使用者用來確認「這根是幾點」的地方，只給日期等於
   * 沒有回答他的問題。
   */
  function fmtFullTime(t, iv) {
    if (!t) return '';
    var d = new Date(t);
    if (isNaN(d.getTime())) return '';
    if (iv === '1h') {
      return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate()
        + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate();
  }

  /* ---------------- 骨架 ---------------- */

  function shell() {
    return ''
      + '<section class="hk-wrap">'
      + '  <div class="hk-head">'
      + '    <div class="hk-title-block">'
      + '      <h2 class="hk-title">指數走勢</h2>'
      + '      <p class="hk-sub" id="hkSub">大盤環境先看清楚，再決定要不要動手</p>'
      + '    </div>'
      + '    <div class="hk-head-right">'
      + '      <div class="hk-tabs" role="tablist" aria-label="切換指數" id="hkTabs">'
      + ORDER.map(function (k) {
        return '<button type="button" class="cmx-tab hk-tab' + (k === state.key ? ' active' : '')
          + '" role="tab" data-key="' + k + '" aria-selected="' + (k === state.key) + '">' + k + '</button>';
      }).join('')
      + '      </div>'
      + '      <button type="button" class="hk-gear hk-fs" id="hkFs" aria-pressed="false" '
      + '        title="全螢幕（F）" aria-label="全螢幕">'
      + '        <span aria-hidden="true">&#9974;</span><span class="hk-gear-t">全螢幕</span>'
      + '      </button>'
      + '      <button type="button" class="hk-gear hk-refresh" id="hkRefresh" '
      + '        title="重新取得最新 K 線（同時繞過前端與伺服器快取）">'
      + '        <span aria-hidden="true">&#8635;</span><span class="hk-gear-t">更新</span>'
      + '      </button>'
      + '      <button type="button" class="hk-gear" id="hkGear" '
      + '        aria-expanded="false" aria-controls="hkPanel" title="圖表設定">'
      + '        <span aria-hidden="true">&#9881;</span><span class="hk-gear-t">圖表設定</span>'
      + '      </button>'
      + '    </div>'
      + '  </div>'
      /* 設定面板：預設 hidden，展開時才佔位 */
      + '  <div class="hk-panel" id="hkPanel" hidden></div>'
      + '  <div class="hk-canvas-wrap">'
      + '    <canvas id="cmxCanvas" role="img" tabindex="0" '
      + '      aria-label="指數互動 K 線圖，可用滾輪縮放、拖曳平移，滑鼠移動查看單根 K 線"></canvas>'
      + '    <div class="cmx-tip" id="cmxTip" hidden></div>'
      + '  </div>'
      + '  <div class="cmx-legend hk-legend" id="cmxLegend"></div>'
      + '</section>';
  }

  /* ---------------- 設定面板 ---------------- */

  var OV_LABEL = {
    ma: '五均線', fib: 'Fib 八階', chan: '通道', gaps: '缺口/內包', vol: '量能',
  };

  /**
   * 面板內容。
   *
   * 三組、每組一個維度，組與組之間不重疊：
   *   週期  → 影響「跟伺服器要什麼資料」
   *   類型  → 影響「同一份資料怎麼畫」
   *   圖層  → 影響「畫哪些技術位」
   * 這三件事混在一起就是舊版工具列的問題：使用者分不清
   * 「量能」按鈕與「週線」按鈕的差別（一個是畫不畫、一個是換資料）。
   */
  function panelHtml() {
    var a = curAsset();
    var noVol = !!(a && a.ok && !hasVolume(a));

    return ''
      + '<div class="hk-group">'
      + '  <span class="hk-group-t">週期</span>'
      + '  <div class="hk-opts" id="hkIv">'
      + '    <button type="button" class="hk-opt' + (state.interval === '1d' ? ' active' : '') + '" '
      + '      data-iv="1d" aria-pressed="' + (state.interval === '1d') + '" '
      + '      title="每根 K 線代表一個交易日">日線</button>'
      + '    <button type="button" class="hk-opt' + (state.interval === '1wk' ? ' active' : '') + '" '
      + '      data-iv="1wk" aria-pressed="' + (state.interval === '1wk') + '" '
      + '      title="每根 K 線代表一週（分析中期趨勢用）">週線</button>'
      /*
       * 「小時」是最細的層級，排在最右（粒度由粗到細：日 → 週 → 小時
       * 不符合直覺，所以順序刻意改成 日／週／小時 之後再想一次）。
       *
       * 最終順序維持「日、週、小時」：與個股頁的按鈕順序一致，
       * 而兩張圖的按鈕順序不一致，會讓使用者在兩張圖之間切換時
       * 每次都要重新找按鈕。一致性優先於「由粗到細」的排版美學。
       */
      + '    <button type="button" class="hk-opt' + (state.interval === '1h' ? ' active' : '') + '" '
      + '      data-iv="1h" aria-pressed="' + (state.interval === '1h') + '" '
      + '      title="每根 K 線代表一小時，最多 250 根">小時</button>'
      + '  </div>'
      + '</div>'
      + '<div class="hk-group">'
      + '  <span class="hk-group-t">類型</span>'
      + '  <div class="hk-opts" id="hkType">'
      + '    <button type="button" class="hk-opt' + (state.type === 'candle' ? ' active' : '') + '" '
      + '      data-type="candle" aria-pressed="' + (state.type === 'candle') + '">K 線</button>'
      + '    <button type="button" class="hk-opt' + (state.type === 'line' ? ' active' : '') + '" '
      + '      data-type="line" aria-pressed="' + (state.type === 'line') + '">折線</button>'
      + '  </div>'
      + '</div>'
      + '<div class="hk-group hk-group-wide">'
      + '  <span class="hk-group-t">圖層</span>'
      + '  <div class="hk-opts" id="hkOvs">'
      + Object.keys(OV_LABEL).map(function (k) {
        /*
         * VIX 沒有成交量資料（Yahoo 對 ^VIX 回 0）。
         * 這裡直接 disable 而不是讓它變成「打開但畫不出來」——
         * 後者使用者會以為圖壞了，前者一看就知道這檔沒有這個維度。
         */
        var dis = (k === 'vol' && noVol);
        return '<button type="button" class="hk-opt hk-ov' + (state.overlays[k] ? ' active' : '')
          + (dis ? ' disabled' : '')
          + '" data-ov="' + k + '" aria-pressed="' + !!state.overlays[k] + '"'
          + (dis ? ' disabled title="此標的無成交量資料"' : '') + '>'
          + OV_LABEL[k] + '</button>';
      }).join('')
      + '  </div>'
      + '</div>'
      + '<div class="hk-group">'
      + '  <span class="hk-group-t">範圍</span>'
      + '  <div class="hk-opts" id="hkRanges">'
      + [60, 120, null].map(function (n) {
        var on = (state.view.count === n) || (n === null && state.view.count === null);
        var lbl = n === null ? '全部' : (n + ' 根');
        return '<button type="button" class="hk-opt hk-range' + (on ? ' active' : '') + '" '
          + 'data-count="' + (n === null ? '' : n) + '" aria-pressed="' + on + '">' + lbl + '</button>';
      }).join('')
      + '  </div>'
      + '</div>';
  }

  function renderPanel() {
    var p = $('hkPanel');
    if (!p) return;
    p.innerHTML = panelHtml();
  }

  function hasVolume(a) {
    if (!a || !a.ohlc || !a.ohlc.length) return false;
    for (var i = Math.max(0, a.ohlc.length - 30); i < a.ohlc.length; i++) {
      if (isFinite(a.ohlc[i][5]) && a.ohlc[i][5] > 0) return true;
    }
    return false;
  }

  /* ---------------- 取數 ---------------- */

  /**
   * 前端快取的有效期。
   *
   * 取 2 分鐘的理由：這個值不是「行情延遲容忍度」，而是
   * 「多快才值得再問一次伺服器」。伺服器端另有 10 分鐘的
   * 資料快取，所以重問幾乎打不到上游；這裡設長了只會讓
   * 「切走再切回來」看到舊圖，設短了頂多多一次本地 HTTP。
   *
   * ⚠ 這個 TTL 只是省流量的最佳化，不是正確性保證。
   *   真正保證新鮮度的是 cacheKeyOf 帶了日期（伺服器端）
   *   與副標印出「資料至 X」（使用者端）。
   */
  var LOCAL_TTL_MS = 2 * 60 * 1000;

  /**
   * 這筆前端快取還能不能用。
   *
   * 舊資料（沒有時間戳）一律視為過期 —— 這樣舊分頁在
   * 熱更新到這個版本之後，第一次進首頁一定會重新抓，
   * 不會沿用一個「不知道多久之前」的 body。
   */
  function localFresh(ivKey) {
    var at = state.dataAtByIv[ivKey];
    if (!at) return false;
    return (Date.now() - at) < LOCAL_TTL_MS;
  }

  /**
   * 拿資料。
   *
   * ── force 的三種用途 ──────────────────────────────────────
   *   load(false)         進頁／切標的：前端快取新鮮就用，否則重抓
   *   load(true)          重試／重新整理：同時繞過前端與伺服器快取
   *   load(false, true)   切週期：前端快取不算數，但伺服器快取可以用
   *                       （同一組 range|interval 的資料仍然有效）
   *
   * @returns {Promise} 這次「取數」什麼時候結束。
   *
   * ── 為什麼要回傳 Promise（這是我自己的測試抓出來的 bug）──────
   * 第一版把「更新」鈕的忙碌狀態收尾寫成 setInterval 輪詢
   * state.loading，結果按鈕會多卡最多 100ms 才解鎖 —— 測試斷言
   * 立刻檢查就紅了。輪詢本來就是錯的解法：它猜「什麼時候做完了」，
   * 而這裡其實確切知道。回傳 Promise 讓呼叫端（按鈕）能精準地在
   * 請求落地那一刻收尾，也讓 show() 之類的呼叫端日後有需要時
   * 可以 await。
   *
   * 三條 early return 都回傳已解決的 Promise，呼叫端不必分辨
   * 「這次是命中快取還是真的發了請求」。
   */
  function load(force, skipLocal) {
    var ivKey = state.interval;
    if (!force && !skipLocal && state.dataByIv[ivKey] && localFresh(ivKey)) {
      state.data = state.dataByIv[ivKey];
      state.dataIv = ivKey;
      state.error = null;
      state.loading = false;
      resetView();
      render({ syncPanel: true });
      return Promise.resolve();
    }
    if (state.loading) return Promise.resolve();
    state.loading = true;
    state.error = null;
    render();

    /*
     * 每個週期對應的取數區間。
     *
     * ── 為什麼小時線要另外一組 range ────────────────────────────
     * 伺服器端的小時線只接受 5d / 1mo / 3mo（見 server.js 的白名單）。
     * 若沿用日線的 1y／週線的 5y，伺服器會退回預設值 —— 不算錯，
     * 但我們是**刻意**送一個無效值再靠後端兜底，那等於把約定
     * 藏在兩處程式碼之間，日後改白名單時前端不會有任何提示。
     *
     * 直接送合法值，讓「前端要什麼」一眼可見。
     * 1mo ≈ 144~474 根，最接近規格要求的 250 根上限。
     */
    var RANGE_OF_IV = { '1h': '1mo', '1wk': '5y', '1d': '1y' };
    var qs = '?interval=' + encodeURIComponent(ivKey)
      + '&range=' + RANGE_OF_IV[ivKey]
      + (force ? '&refresh=1' : '');

    return SA.api('/api/confluence/ohlc' + qs).then(function (body) {
      state.loading = false;
      /*
       * 回應回來時，使用者可能已經又切了一次週期。
       * 若這份資料不是「目前要的週期」，就只存進快取、不覆蓋畫面
       * —— 否則會出現「切到週線、回來的是日線」的錯配，
       * 而副標寫著週線、圖上是日 K，兩者都看起來正常。
       */
      state.dataByIv[ivKey] = body || null;
      state.dataAtByIv[ivKey] = Date.now();
      if (state.interval !== ivKey) return;
      state.data = body || null;
      state.dataIv = ivKey;
      resetView();
      render({ syncPanel: true });
    }).catch(function (err) {
      state.loading = false;
      if (state.interval !== ivKey) return;
      /*
       * 抓失敗時**不要**把失敗的回應寫進快取時間戳 ——
       * 寫了的話 dataByIv 存的 {ok:false} 會被當成「新鮮資料」，
       * 在 TTL 內切週期回來會立刻再看到一次失敗畫面，
       * 而按重試又會因為命中前端快取而什麼都不做。
       */
      state.error = err;
      render();
      /*
       * 刻意**不 rethrow**。
       *
       * 「更新」鈕只需要知道「什麼時候結束」，成功或失敗對它的
       * 收尾動作是同一個（解除鎖定）；而錯誤畫面已由 render 畫出。
       * 若在這裡 rethrow，其餘五個呼叫點（mount / show /
       * visibilitychange / 切週期 / 重試）都會變成 unhandled
       * rejection —— 在瀏覽器 console 留下一行紅字，卻沒有任何
       * 使用者可見的差異。那是噪音，不是訊號。
       */
    });
  }

  /**
   * 換資料後把視窗貼到「最新的 120 根」。
   *
   * 原本寫的是 start = 0 —— 那會顯示**最舊**的 120 根。
   * 160 根資料下，畫面停在 4/16 ~ 10/6，而最新資料是 12/3：
   * 使用者一打開圖，看到的是兩個月前為止的走勢。而通道是從
   * 「最近一個結構」起畫的（startIdx 常落在 100 之後），
   * 於是整條通道只剩右邊一欄。畫面不會報錯，只會讓人以為
   * 「這檔沒有通道」。這個 bug 在舊版實測到通道只有 70 px。
   *
   * 置中計算：start = total - count，並夾在 >= 0。
   * 這裡刻意不在 render 裡算，因為 render 要支援使用者手動捲動
   * （state.view.start 是使用者狀態），只有重新載入才該歸位。
   */
  function resetView() {
    var a = curAsset();
    var total = (a && a.ohlc) ? a.ohlc.length : 0;
    var want = state.view.count == null ? total : state.view.count;
    state.view.start = Math.max(0, total - want);
    state.hover = -1;
  }

  function curAsset() {
    if (!state.data || !state.data.assets) return null;
    return state.data.assets[state.key] || null;
  }

  /* ---------------- 主渲染 ---------------- */

  function render(opts) {
    if (state.panelOpen || (opts && opts.syncPanel)) {
      renderPanel();
    }

    var cv = $('cmxCanvas');
    var tip = $('cmxTip');
    var legend = $('cmxLegend');
    var sub = $('hkSub');
    if (!cv) return;

    /* ---- 狀態分離 ---- */
    var msg = null;
    var msgCls = '';

    /*
     * 週期錯配：資料還是舊週期的，新週期正在路上。
     *
     * 這一段是必要的，不是保險 —— 少了它會出現最糟的一種畫面：
     * 副標（由 state.interval 生成）已經寫「週線」，
     * 而畫面上畫的還是日 K，且**沒有任何載入指示**。
     * 使用者因此會確信「切週線沒反應，而且資料錯了」。
     *
     * 判定靠 dataIv（資料實際的週期）與 interval（使用者要的週期）
     * 是否一致，而不是靠 loading 旗標 —— 後者在命中前端快取時
     * 是 false，但那份快取也可能是別的週期。
     */
    var stale = !state.loading && state.data && state.dataIv !== state.interval;

    if (state.loading || stale) {
      msg = ivLabel(state.interval) + '資料載入中…';
      msgCls = 'cmx-state-loading';
    } else if (state.error) {
      var de = SA.describeError ? SA.describeError(state.error) : null;
      msg = (de && de.message) || '指數 K 線取數失敗';
      msgCls = 'cmx-state-error';
    } else {
      var a0 = curAsset();
      if (a0 && a0.ok === false) {
        /* 第三種狀態：這一檔本來就沒資料，不是抓取失敗 */
        msg = (a0.label || state.key) + '：' + (a0.reason || '本次未取得 K 線');
        msgCls = 'cmx-state-empty';
      } else if (!a0 && state.data) {
        msg = '本次回應裡沒有 ' + state.key + ' 的資料';
        msgCls = 'cmx-state-empty';
      }
    }

    var wrap = cv.parentNode;
    if (msg) {
      if (wrap) {
        var box = wrap.querySelector('.cmx-msg');
        if (!box) {
          box = document.createElement('p');
          box.className = 'cmx-msg';
          wrap.appendChild(box);
        }
        box.className = 'cmx-msg ' + msgCls;
        box.innerHTML = SA.esc(msg)
          + (msgCls === 'cmx-state-error'
            ? ' <button type="button" class="cm-btn cm-btn-ghost cmx-retry" id="cmxRetry">重試</button>'
            : '');
      }
      cv.style.display = 'none';
      if (legend) legend.innerHTML = '';
      if (sub) sub.textContent = '暫時取不到指數資料';
      bindRetry();
      return;
    }
    var oldMsg = wrap && wrap.querySelector('.cmx-msg');
    if (oldMsg) oldMsg.remove();
    cv.style.display = '';

    draw();
    if (legend) legend.innerHTML = legendHtml();
    /* 用 innerHTML 而不是 textContent —— subLine() 回傳的是帶樣式的
       HTML 片段（.hk-px / .hk-chg / .hk-meta 三段）。用 textContent
       會把標籤原樣印出來，畫面上就是一串 <span class="hk-px">。
       這也是為什麼 subLine() 內所有動態字串都包了 esc()。 */
    if (sub) sub.innerHTML = subLine();
    syncTip();
    if (tip && state.hover < 0) tip.hidden = true;
  }

  /** 把 YYYY-MM-DD 印成 M/D（副標太窄，不寫年份） */
  function fmtDay(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
    if (!m) return '';
    return Number(m[2]) + '/' + Number(m[3]);
  }

  /* 期指（CME）代碼：它們盤後仍會產生「隔天」那根 K，是頁首日期
     比其他數字快一天的原因。現貨口徑的計算一律排除這三個。 */
  var FUTURES = ['ES', 'NQ', 'YM'];

  /**
   * 從資產表（物件）取「非期指」的最新資料日。
   *
   * 為什麼需要後端以外的 fallback：車道 A 的 dataDateSpot 與
   * 車道 C 的前端是兩張獨立部署的單。任何一端先上線時，另一端
   * 都必須畫得出正確日期 —— 否則中間那段時間頁首會印出
   * 「現貨至 —」，比原本的「資料至 12/8」更糟。
   *
   * @param {object} d /api/confluence/ohlc 的回應（assets 為物件）
   * @returns {string|null} YYYY-MM-DD
   */
  function maxNonFuturesDate(d) {
    var assets = (d && d.assets) ? d.assets : null;
    if (!assets || typeof assets !== 'object') return null;
    var best = null;
    for (var k in assets) {
      if (!Object.prototype.hasOwnProperty.call(assets, k)) continue;
      if (FUTURES.indexOf(k) >= 0) continue;
      var a = assets[k];
      if (!a) continue;
      var day = null;
      if (a.window && a.window[1]) day = String(a.window[1]);
      else if (a.date) day = String(a.date);
      else if (Array.isArray(a.candles) && a.candles.length) {
        var last = a.candles[a.candles.length - 1];
        if (last && last.t) day = new Date(last.t).toISOString().slice(0, 10);
      }
      if (day && (!best || day > best)) best = day;
    }
    return best;
  }

  /**
   * 「資料新鮮度」那一段。
   *
   * ── 為什麼副標一定要有這個 ─────────────────────────────────
   * 使用者回報「K 線圖和標籤數據沒有更新」——而那個 bug 之所以
   * 難以察覺，正是因為畫面上沒有任何一處寫出「這是哪一天的資料」。
   * 圖有畫、數字有值、console 乾淨，切來切去都一樣，就只能靠
   * 「K 線最後一根的日期」用眼睛比對。
   *
   * 這裡把三件事分開講清楚：
   *   · 資料日（dataDate）  → 內容到哪一天為止
   *   · 快取（cached）      → 這份是記憶體現成的，不是剛抓的
   *   · 資料日 ≠ 今天        → 加上「休市或尚未更新」的訊號色
   *
   * 之所以不寫成「快取」兩個字就算了：命中快取時資料本來就是
   * 同一天的，看不出過期；真正該警示的是「資料日比今天舊」。
   */
  function freshnessBits() {
    var d = state.data;
    if (!d) return '';
    var bits = '';
    var day = fmtDay(d.dataDate);
    if (day) {
      /*
       * dataDay 是伺服器當下的 UTC 日期。兩者不同不代表一定壞 ——
       * 週末、休市日、以及 VIX／SOX 常見的「晚一天」都會不同。
       * 所以用中性文字「資料至」加上偏淡的顏色，而不是報錯紅字：
       * 標記的目的在於可辨識，不在於製造恐慌。
       *
       * ── 實測確認不會在盤中誤報（別把這段當成沒用的註解）────
       * 一開始擔心「美股盤中今天的日 K 還沒收，dataDate 必然落後
       * 一天，於是每個交易日都會亮琥珀色」。實際不會，原因是
       * dataDate 取的是**五檔的最新值**（見 latestDataDate）：
       * 期指（ES/NQ/YM）幾乎 24 小時都在產生當日那根，
       * 只有現貨指數（VIX/SOX）要等收盤。所以交易日多半
       * dataDate === dataDay；真正會亮琥珀的是「整天都沒更新」
       * 與週末（後者是正確且有用的：市場就沒開）。
       */
      var lagging = !!d.dataDay && !!d.dataDate && d.dataDate < d.dataDay;
      /*
       * ── 現貨／期指範圍詞（D20261208-01）────────────────────────
       *
       * dataDate 取五檔最大值，那常常是期指（ES/NQ/YM）盤後的那根，
       * 於是頁首寫「資料至 12/8」時，個股報價卡同時寫「資料至 12/7」
       * —— 同一畫面兩個日期，使用者會以為美股現貨已經收盤。
       *
       * 這裡不改 dataDate 的語意（那是指數頁避免盤中誤報的基礎），
       * 只把「範圍」說出來：
       *   · 期指領先     → 資料至 12/8（含期指）
       *   · 兩者同日     → 資料至 12/7
       *   · 只有現貨日   → 資料至 12/7（採用現貨口徑）
       * 「資料至 M/D」子字串必須保留：tests/e2e-kline-freshness.cjs
       * 以 /資料至\s*\d{1,2}\/\d{1,2}/ 鎖這行字。
       */
      var spotDay = fmtDay(d.dataDateSpot || maxNonFuturesDate(d));
      var showDay = day;
      var suffix = '';
      if (spotDay && d.dataDate && d.dataDate > (d.dataDateSpot || maxNonFuturesDate(d))) {
        showDay = day;            // 期指更前面 → 顯示整體最新日
        suffix = '（含期指）';
      } else if (spotDay) {
        showDay = spotDay;        // 現貨較新或同日 → 用現貨口徑
      }
      bits += '<span class="hk-fresh' + (lagging ? ' is-lag' : '') + '"'
        + (spotDay && suffix ? ' title="現貨收盤 ' + esc(spotDay) + '，最新一根為期指"'
          : (spotDay ? ' title="現貨收盤 ' + esc(spotDay) + '"' : '')) + '>'
        + '資料至 ' + esc(showDay) + esc(suffix) + '</span>';
    }
    if (d.cached) {
      var age = Number(d.cacheAgeMs);
      var ageTxt = (isFinite(age) && age >= 60000)
        ? Math.round(age / 60000) + ' 分前快取'
        : '快取';
      bits += '<span class="hk-fresh is-cache">' + esc(ageTxt) + '</span>';
    }
    return bits;
  }

  /**
   * 標題下方那行說明。
   *
   * 放「現價 + 漲跌 + 當週期口徑 + 資料新鮮度」而不是固定文案：
   * 使用者在五檔之間來回切換，最想知道的就是「這檔現在多少、
   * 今天是漲還是跌、這數字是什麼時候的」。把它放在標題旁，
   * 切標的時不用移開視線。
   */
  function subLine() {
    var a = curAsset();
    if (!a || a.ok === false || !a.ohlc || !a.ohlc.length) return '大盤環境先看清楚，再決定要不要動手';
    var last = a.ohlc[a.ohlc.length - 1];
    var chg = last[1] ? ((last[4] - last[1]) / last[1]) * 100 : 0;
    var tint = chg > 0 ? '#d92b2b' : (chg < 0 ? '#0f9d58' : C.text);
    /* 口徑用「資料實際的週期」，不是使用者剛按下的那個 —— 見 render 的 stale 說明 */
    var iv = state.dataIv;
    return '<span class="hk-px">' + esc(fmt(last[4])) + '</span>'
      + '<span class="hk-chg" style="color:' + tint + '">'
      + (chg > 0 ? '+' : '') + chg.toFixed(2) + '%</span>'
      + '<span class="hk-meta">' + esc(a.label) + '（' + esc(a.ticker) + '）· '
      + ivLabel(iv) + ' · 共 ' + esc(a.bars) + ' 根</span>'
      + freshnessBits();
  }

  function bindRetry() {
    var b = $('cmxRetry');
    if (!b || b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', function () { load(true, true); });
  }

  /**
   * 全螢幕（容器級）：把 .hk-wrap 撐滿視窗，不用 Fullscreen API。
   *
   * ── 為什麼不用 requestFullscreen ────────────────────────────
   * 與 #priceChart 的 fsApply() 同一個理由：離開的時機由瀏覽器決定，
   * 而這張 canvas 的寬高是「依容器量出來的」——收不到可靠的退出
   * 通知就會留下一張按舊尺寸畫的圖（文字變形、K 線被拉扁）。
   * 用 class 切換則完全在我們控制內。
   *
   * ── 重繪時機 ────────────────────────────────────────────────
   * 寬度一變，canvas 的 ResizeObserver 會自己重繪；但那條路徑有
   * 60ms 節流且要求寬度差 > 2px。這裡在下一幀再主動 render 一次，
   * 讓「按下去就變大」是即時的，不必等觀察器。
   */
  function bindFs() {
    var b = $('hkFs');
    if (!b || b.dataset.bound) return;
    b.dataset.bound = '1';

    var on = false;

    function apply(next) {
      var wrap = $('homeKline') && $('homeKline').querySelector('.hk-wrap');
      if (!wrap) return;
      on = !!next;
      wrap.classList.toggle('is-fs', on);
      document.body.classList.toggle('is-chart-fs', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      b.title = on ? '退出全螢幕（F 或 Esc）' : '全螢幕（F）';
      global.requestAnimationFrame(function () {
        if (state.data && !$('homeKline').hidden) render();
      });
    }

    b.addEventListener('click', function (ev) {
      ev.preventDefault();
      apply(!on);
    });

    /* F 切換：只在首頁指數圖可見時搶鍵，避免在個股頁攔到別人的 F。 */
    global.document.addEventListener('keydown', function (ev) {
      var t = ev.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      var host = $('homeKline');
      if (!host || host.hidden) return;
      if (ev.key !== 'f' && ev.key !== 'F') return;
      ev.preventDefault();
      apply(!on);
    });

    /* Esc：先讓分析面板／設定面板處理，最後才退全螢幕。
       capture 階段先看到 DOM 現況，才不會一按退兩層。 */
    global.document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape' || !on) return;
      if (state.panelOpen) return;      /* 這一按是給設定面板的 */
      ev.preventDefault();
      apply(false);
    }, true);
  }

  /**
   * 「更新」鈕：強制重抓。
   *
   * ── 為什麼要在標題列放這顆，而不是只留設定面板的重試 ────────
   * 重試鈕只在「載入失敗」時才出現，而這個 bug 的處境正好相反：
   * 圖看起來完全正常，只是資料是舊的。使用者沒有任何入口可以
   * 要求「再抓一次」，只能重新整理整頁 —— 而重新整理在
   * 已安裝的 PWA 上還不一定真的重抓。
   *
   * 載入期間按鈕會 disable 並轉動，避免連點產生多個並行請求
   * （伺服器端有快取擋著，但前端 state.loading 的競態會讓
   * 早回來的舊回應蓋掉晚回來的新回應）。
   */
  function bindRefresh() {
    var b = $('hkRefresh');
    if (!b || b.dataset.bound) return;
    b.dataset.bound = '1';
    function settle() {
      b.classList.remove('is-busy');
      b.disabled = false;
    }

    b.addEventListener('click', function () {
      if (state.loading) return;
      b.classList.add('is-busy');
      b.disabled = true;
      /*
       * 用 force=true：前端與伺服器快取都繞過。
       * load 回傳 Promise，所以在請求真的落地那一刻解除鎖定 ——
       * 不用輪詢猜時間（第一版用 setInterval，按鈕會多卡 100ms）。
       * load 不論成功或失敗都不 rethrow（錯誤畫面由 render 畫），
       * 所以 settle 直接掛在 then 的兩個分支上。
       */
      var p = load(true, true);
      if (p && typeof p.then === 'function') p.then(settle, settle);
      else settle();
    });
  }

  /* ---------------- 繪製 ---------------- */

  /**
   * 把幾何資料掛到 canvas 元素上（鍵名 __geom）。
   *
   * 與個股頁的 #priceChart 用同一個鍵名 —— 兩張圖畫的是同一套東西
   * （K 線 + 五均線 + Fib + 通道 + 缺口），驗證腳本可以用同一段程式
   * 斷言兩邊。鍵名不一致時，測試會「一張圖測得到、另一張測不到」，
   * 而且測不到的那張不會報錯，只會靜靜地永遠通過。
   */
  function wrapCanvasGeom(cv, geom) {
    if (cv) cv.__geom = geom || null;
  }

  function setupCanvas() {
    var cv = $('cmxCanvas');
    var dpr = Math.min(global.devicePixelRatio || 1, 2);
    var rect = cv.getBoundingClientRect();
    var w = Math.max(320, rect.width || 640);

    /*
     * 高度：常態版面沿用 w×0.42、上限 420px —— 那條上限是為了「首頁卡片
     * 不要吃掉整屏」，不是畫布本身的限制。
     *
     * 全螢幕時正好相反：目的就是把圖放滿。此時高度改由 flex 分配到的
     * 容器高度決定（.hk-canvas-wrap 在全螢幕下是 flex:1 1 0，高度純粹
     * 來自剩餘空間、不受內容影響，所以量它不會造成「越畫越高」的回饋）。
     */
    var wrap = cv.parentNode;
    var inFs = !!(wrap && wrap.classList && typeof wrap.closest === 'function'
      && wrap.closest('.hk-wrap.is-fs'));
    var fsH = inFs ? Math.round(wrap.getBoundingClientRect().height) : 0;
    var h = fsH > 240 ? fsH : Math.max(240, Math.min(420, Math.round(w * 0.42)));
    cv.style.height = h + 'px';
    var targetW = Math.round(w * dpr);
    var targetH = Math.round(h * dpr);
    if (cv.width !== targetW || cv.height !== targetH) {
      cv.width = targetW;
      cv.height = targetH;
    }
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    /* 記下這次繪製用的寬度：ResizeObserver 靠它判斷「容器真的變了」。 */
    state.lastDrawW = w;
    return { cv: cv, ctx: ctx, w: w, h: h };
  }

  function draw() {
    var a = curAsset();
    if (!a || a.ok === false || !a.ohlc || a.ohlc.length < 2) {
      var cv0 = $('cmxCanvas');
      if (cv0) cv0.style.display = 'none';
      return;
    }
    var c = setupCanvas();
    var ctx = c.ctx;
    var W = c.w, H = c.h;
    ctx.clearRect(0, 0, W, H);

    var rows = a.ohlc;
    var total = rows.length;
    var count = state.view.count == null ? total : Math.max(10, Math.min(total, state.view.count));
    var start = Math.max(0, Math.min(total - count, state.view.start || 0));
    state.view.start = start;
    var series = rows.slice(start, start + count);
    var n = series.length;

    var showVol = state.overlays.vol && hasVolume(a);
    var padL = 8, padT = 12, padB = 24;
    var padR = 62;
    var volH = showVol ? Math.max(40, H * 0.18) : 0;
    var plotH = H - padT - padB - volH - (showVol ? 6 : 0);
    var plotW = W - padL - padR;

    /*
     * 四工具資料先取出來。
     * 原本在繪製區塊才宣告，但 Y 軸計算（下面幾行）就要用它 ——
     * 那時它是 undefined，通道超出範圍時不會被納入 Y 軸，
     * 上軌就會被 clip 裁掉。提前宣告。
     */
    var tools = a.tools || {};

    /* Y 軸範圍：只由實際繪製的 K 線決定，技術位不得壓縮 */
    var hi = -Infinity, lo = Infinity;
    for (var i = 0; i < n; i++) {
      if (series[i][2] > hi) hi = series[i][2];
      if (series[i][3] < lo) lo = series[i][3];
    }
    if (!isFinite(hi) || !isFinite(lo) || hi <= lo) return;
    var span = hi - lo;
    hi += span * 0.05;
    lo -= span * 0.05;

    /*
     * 通道要能完整入鏡。
     * 上軌是「平行上移到區間最高點」，一定貼著最高點；
     * 加上上下各 5% 留白後經常剛好落在邊界外，被 clip 裁掉。
     * 只擴張不壓縮（通道在範圍內就不動），避免把 K 線壓扁。
     */
    if (state.overlays.chan && tools && tools.channel) {
      var chU = tools.channel.upper;
      var chL = tools.channel.lower;
      var cHi = -Infinity;
      var cLo = Infinity;
      for (var ci2 = start; ci2 < Math.min(chU.length, start + n); ci2++) {
        if (chU[ci2] != null && isFinite(chU[ci2])) cHi = Math.max(cHi, chU[ci2]);
        if (chL[ci2] != null && isFinite(chL[ci2])) cLo = Math.min(cLo, chL[ci2]);
      }
      if (isFinite(cHi) && cHi > hi) hi = cHi + span * 0.02;
      if (isFinite(cLo) && cLo < lo) lo = cLo - span * 0.02;
    }

    var slot = plotW / n;
    var bw = Math.max(1.2, Math.min(11, slot * 0.6));
    var xOf = function (k) { return padL + slot * k + slot / 2; };
    var yOf = function (v) { return padT + plotH * (1 - (v - lo) / (hi - lo)); };

    state.geom = {
      xOf: xOf, yOf: yOf, slot: slot, padL: padL, padT: padT,
      plotW: plotW, plotH: plotH, n: n, series: series,
      start: start, count: count, total: total, lo: lo, hi: hi,
      interval: state.interval, type: state.type, key: state.key,
    };

    /*
     * 把幾何掛到 canvas 上，鍵名 __geom。
     *
     * 這是全站兩張 K 線圖的共同約定（個股頁的 #priceChart 也是這樣）：
     * 「這張圖畫了幾根、從哪一根開始、每格的 x/y 對應」都掛在
     * canvas 元素本身。好處是驗證腳本不必知道模組內部怎麼組織狀態，
     * 只要拿到元素就能斷言。
     */
    wrapCanvasGeom($('cmxCanvas'), state.geom);

    /* ---- 網格與 Y 軸 ---- */
    ctx.font = '11px ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;
    for (var t = 0; t <= 4; t++) {
      var v = lo + ((hi - lo) * t) / 4;
      var y = Math.round(yOf(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillStyle = C.axis;
      ctx.textAlign = 'left';
      ctx.fillText(fmt(v), padL + plotW + 6, y);
    }

    /* ---- X 軸日期 ---- */
    ctx.textAlign = 'center';
    ctx.fillStyle = C.axis;
    var stepX = Math.max(1, Math.round(n / 5));
    for (var xi = 0; xi < n; xi += stepX) {
      /*
       * 標籤用「資料實際的週期」（dataIv）而不是 state.interval ——
       * 切換週期時資料還沒回來的那一瞬間，兩者不一致；若用
       * state.interval，會拿新週期的格式去印舊週期的資料。
       */
      var tickTxt = fmtTick(series[xi][0], state.dataIv);
      /*
       * 首末根的標籤以刻度為中心畫，中心只離邊界 padL(8px)＋半個 slot，
       * 而「12/4 10:30」這種寬度遠大於它，左半邊會落到畫布外被切掉。
       * 把標籤盒夾在 [2, W-2] 內：寧可離刻度幾像素，也不要把日期切掉。
       */
      var tw = ctx.measureText(tickTxt).width;
      var tx = xOf(xi);
      tx = Math.max(tw / 2 + 2, Math.min(W - tw / 2 - 2, tx));
      ctx.fillText(tickTxt, tx, H - padB / 2);
    }

    /* ---- 通道（最底層填色） ---- */
    if (state.overlays.chan && tools.channel && tools.channel.upper) {
      drawChannel(ctx, tools.channel, xOf, yOf, start, n, padL, plotW, padT, plotH);
    }

    /* ---- 斐波那契 ---- */
    if (state.overlays.fib && tools.fibs && tools.anchor) {
      drawFib(ctx, tools.fibs, tools.anchor, xOf, yOf, start, n, padL, plotW, padT, plotH);
    }

    /* ---- 主體：K 線或折線 ---- */
    if (state.type === 'line') {
      drawLineClose(ctx, series, xOf, yOf, padL, plotW, padT, plotH);
    } else {
      drawCandles(ctx, series, xOf, yOf, bw, n);
    }

    /* ---- 缺口與 Inside Bar ---- */
    if (state.overlays.gaps) {
      drawGaps(ctx, tools.gaps, tools.insideBars, xOf, yOf, start, n, padL, plotW, padT, plotH);
    }

    /* ---- 五均線（最上層） ---- */
    if (state.overlays.ma && tools.ma) {
      var defs = [
        { arr: tools.ma.ema8, color: C.ema8, lw: 1.4 },
        { arr: tools.ma.ema21, color: C.ema21, lw: 1.4 },
        { arr: tools.ma.sma50, color: C.sma50, lw: 1.3 },
        { arr: tools.ma.sma100, color: C.sma100, lw: 1.3 },
        { arr: tools.ma.sma200, color: C.sma200, lw: 2.1 },
      ];
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();
      defs.forEach(function (d) {
        if (!d.arr) return;
        linePlot(ctx, d.arr.slice(start, start + n), xOf, yOf, d.color, d.lw);
      });
      ctx.restore();
    }

    /* ---- 成交量 ---- */
    if (showVol) {
      var vTop = padT + plotH + 6;
      var vols = series.map(function (r2) { return r2[5]; });
      var valid = vols.filter(function (v2) { return isFinite(v2); });
      var vMax = valid.length ? Math.max.apply(null, valid) : 0;
      if (isFinite(vMax) && vMax > 0) {
        for (var vi = 0; vi < n; vi++) {
          var vv = vols[vi];
          if (!isFinite(vv)) continue;
          var vh = (vv / vMax) * volH;
          var upv = series[vi][4] >= series[vi][1];
          ctx.fillStyle = upv ? C.volUp : C.volDown;
          ctx.fillRect(xOf(vi) - bw / 2, vTop + volH - vh, bw, Math.max(1, vh));
        }
        ctx.fillStyle = C.axis;
        ctx.textAlign = 'left';
        ctx.fillText('量', padL + plotW + 6, vTop + volH / 2);
      }
    }

    /* ---- 十字線 ---- */
    if (state.hover >= 0 && state.hover < n) {
      var hx = xOf(state.hover);
      var hy = yOf(series[state.hover][4]);
      ctx.strokeStyle = C.cross;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH + (showVol ? 6 + volH : 0));
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(padL, hy);
      ctx.lineTo(padL + plotW, hy);
      ctx.stroke();
      ctx.setLineDash([]);
      /* 右側價格標籤：游標停在哪一根都能直接讀到收盤 */
      ctx.setLineDash([]);
      ctx.fillStyle = '#1d4ed8';
      var lbl = fmt(series[state.hover][4]);
      var lw2 = ctx.measureText(lbl).width + 8;
      /* 標籤底框不得超出畫布右緣（長價位如 1,234.56 會多出幾像素） */
      var rlX = padL + plotW + 2;
      var rlW = Math.min(Math.max(lw2, padR - 4), Math.max(8, W - rlX - 2));
      ctx.fillRect(rlX, hy - 8, rlW, 16);
      ctx.fillStyle = '#ffffff';
      ctx.textAlign = 'left';
      ctx.fillText(lbl, padL + plotW + 6, hy);
    }
  }

  /**
   * K 線主體。
   *
   * 紅漲綠跌（中文使用者慣例，與全站一致）。
   */
  function drawCandles(ctx, series, xOf, yOf, bw, n) {
    for (var k = 0; k < n; k++) {
      var r = series[k];
      var x = xOf(k);
      var up = r[4] >= r[1];
      var col = up ? C.up : C.down;
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, yOf(r[2]));
      ctx.lineTo(x, yOf(r[3]));
      ctx.stroke();
      var yo = yOf(r[1]), yc = yOf(r[4]);
      ctx.fillRect(x - bw / 2, Math.min(yo, yc), bw, Math.max(1, Math.abs(yc - yo)));
    }
  }

  /**
   * 折線模式：只畫收盤。
   *
   * 為什麼要有這個模式（而不是「K 線已經夠用」）：
   * 短週期看 K 線很容易被上下影線的雜訊帶走；拉長看趨勢時，
   * 一條收盤折線比 160 根蠟燭乾淨得多。這是看盤軟體的標準選項，
   * 也是「圖表類型」這一組存在的理由。
   *
   * 線下方補一層淡漸層：不是裝飾 —— 純白背景上一條細線，
   * 在手機上很容易看不出「哪裡是上方、哪裡是下方」。
   */
  function drawLineClose(ctx, series, xOf, yOf, padL, plotW, padT, plotH) {
    var n = series.length;
    if (n < 2) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();

    ctx.beginPath();
    for (var i = 0; i < n; i++) {
      var x = xOf(i), y = yOf(series[i][4]);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#1d4ed8';
    ctx.lineWidth = 1.8;
    ctx.stroke();

    /* 漸層填滿：以同一條路徑往下封口 */
    ctx.lineTo(xOf(n - 1), padT + plotH);
    ctx.lineTo(xOf(0), padT + plotH);
    ctx.closePath();
    var grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
    grad.addColorStop(0, 'rgba(29,78,216,.14)');
    grad.addColorStop(1, 'rgba(29,78,216,0)');
    ctx.fillStyle = grad;
    ctx.fill();
    ctx.restore();
  }

  function linePlot(ctx, data, xOf, yOf, color, lw) {
    if (!data || !data.length) return;
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.beginPath();
    var started = false;
    for (var i = 0; i < data.length; i++) {
      var v = data[i];
      if (v == null || !isFinite(v)) { started = false; continue; }
      var x = xOf(i), y = yOf(v);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }

  /**
   * 平行通道（轉折點包絡線版）。
   *
   * 與個股頁的 drawChannel 同一套規則：
   *   · 上／下軌各自錨定在 pivot 上，中軸灰色虛線
   *   · startIdx 之前是 null → linePlot 斷線，左半邊不會有懸空的線
   *
   * 這裡的 `start` 是「目前視窗在完整序列中的起點」，
   * 而通道自己的起點是 ch.startIdx。兩者要對齊：
   * 線資料是整段 n 根的陣列，先 slice 出視窗，null 會自然保留。
   */
  function drawChannel(ctx, ch, xOf, yOf, start, n, padL, plotW, padT, plotH) {
    var up = ch.upper.slice(start, start + n);
    var lo = ch.lower.slice(start, start + n);
    var mid = ch.mid.slice(start, start + n);

    var first = -1;
    for (var i0 = 0; i0 < up.length; i0++) {
      if (up[i0] != null) { first = i0; break; }
    }
    if (first < 0) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();
    if (ch.kind !== 'range') {
      ctx.fillStyle = 'rgba(29,78,216,.055)';
      ctx.beginPath();
      var st = false;
      for (var i = 0; i < n; i++) {
        if (up[i] == null) continue;
        var x = xOf(i), y = yOf(up[i]);
        if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
      }
      for (var j = n - 1; j >= 0; j--) {
        if (lo[j] == null) continue;
        ctx.lineTo(xOf(j), yOf(lo[j]));
      }
      ctx.closePath();
      ctx.fill();
    }
    linePlot(ctx, up, xOf, yOf, C.channel, 1.5);
    linePlot(ctx, lo, xOf, yOf, C.channel, 1.5);
    ctx.setLineDash([6, 4]);
    linePlot(ctx, mid, xOf, yOf, C.channelMid, 1.1);
    ctx.setLineDash([]);

    /* 起點圓點 + 型態標籤（受繪圖區裁切保護） */
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    var y0 = yOf(up[first]);
    if (isFinite(y0)) {
      ctx.fillStyle = C.channel;
      ctx.beginPath();
      ctx.arc(xOf(first), y0, 2.4, 0, Math.PI * 2);
      ctx.fill();
      var tag = ch.kind === 'up' ? '上升通道'
        : ch.kind === 'down' ? '下降通道'
          : '近期通道';
      var tw = ctx.measureText(tag).width;
      var ty0 = Math.max(padT + 8, Math.min(padT + plotH - 8, y0));
      ctx.fillStyle = 'rgba(255,255,255,.85)';
      ctx.fillRect(xOf(first) + 5, ty0 - 7, tw + 4, 13);
      ctx.fillStyle = C.channel;
      ctx.fillText(tag, xOf(first) + 7, ty0);
    }
    ctx.restore();
  }

  function resolveFibLabelY(items, minY, maxY, minGap) {
    if (!items || !items.length) return items;
    var gap = minGap == null ? 14 : minGap;
    items.sort(function (a, b) { return a.y - b.y; });
    for (var i = 0; i < items.length; i++) {
      var prev = i > 0 ? items[i - 1].ty : -Infinity;
      items[i].ty = Math.max(minY, Math.max(items[i].y, prev + gap));
    }
    var last = items[items.length - 1];
    if (last.ty > maxY) {
      last.ty = maxY;
      for (var j = items.length - 2; j >= 0; j--) {
        if (items[j].ty > items[j + 1].ty - gap) {
          items[j].ty = items[j + 1].ty - gap;
        }
      }
      if (items[0].ty < minY) {
        items[0].ty = minY;
        for (var k = 1; k < items.length; k++) {
          if (items[k].ty < items[k - 1].ty + gap) {
            items[k].ty = Math.min(maxY, items[k - 1].ty + gap);
          }
        }
      }
    }
    return items;
  }

  function drawFib(ctx, fibs, anchor, xOf, yOf, start, n, padL, plotW, padT, plotH) {
    var keys = ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1'];
    var right = padL + plotW;
    var bottom = padT + plotH;
    ctx.save();
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    var labelItems = [];
    keys.forEach(function (k) {
      var price = fibs[k];
      if (price == null || !isFinite(price)) return;
      var y = yOf(price);
      if (y < padT - 2 || y > bottom + 2) return;
      var em = (k === '0.5' || k === '0.618');
      ctx.strokeStyle = em ? C.fibEmph : C.fib;
      ctx.lineWidth = em ? 1.4 : 1;
      if (!em) ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.setLineDash([]);
      labelItems.push({ y: y, ty: y, em: em, label: k + '  ' + fmt(price) });
    });

    resolveFibLabelY(labelItems, padT + 8, bottom - 8, 14);
    labelItems.forEach(function (it) {
      var tw = ctx.measureText(it.label).width;
      if (Math.abs(it.ty - it.y) > 0.6) {
        ctx.save();
        ctx.globalAlpha = 0.4;
        ctx.strokeStyle = it.em ? C.fibEmph : C.fib;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(right - tw - 7, it.ty);
        ctx.lineTo(right - tw - 12, it.y);
        ctx.stroke();
        ctx.restore();
      }
      ctx.fillStyle = 'rgba(255,255,255,.85)';
      ctx.fillRect(right - tw - 6, it.ty - 7, tw + 5, 13);
      ctx.fillStyle = it.em ? C.fibEmph : C.fib;
      ctx.fillText(it.label, right - tw - 3, it.ty);
    });

    /* 錨點起算位置 */
    if (anchor && anchor.refIdx != null) {
      var ri = anchor.refIdx - start;
      if (ri >= 0 && ri < n) {
        ctx.strokeStyle = C.fibEmph;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(xOf(ri), padT);
        ctx.lineTo(xOf(ri), padT + 8);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawGaps(ctx, gaps, ibs, xOf, yOf, start, n, padL, plotW, padT, plotH) {
    var right = padL + plotW;
    var bottom = padT + plotH;
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    var placedLabels = [];
    (gaps || []).forEach(function (g) {
      var idx = g.idx - start;
      if (idx < 0 || idx >= n) return;
      var yTop = yOf(g.top);
      var yBot = yOf(g.bottom);
      if (yTop > bottom || yBot < padT) return;
      var up = g.dir === 'up';
      var x = xOf(idx);
      var span = Math.min(right - x, Math.max(18, plotW * 0.42));
      ctx.strokeStyle = up ? C.gapUp : C.gapDown;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(x, Math.min(yTop, yBot), span, Math.max(2, Math.abs(yBot - yTop)));
      ctx.setLineDash([]);
      var txt = (up ? '↑缺 ' : '↓缺 ') + fmt(g.size);
      var tw = ctx.measureText(txt).width;
      var lx = Math.min(right - tw - 3, x + 2);
      var ly = Math.max(padT + 7, Math.min(bottom - 7, Math.min(yTop, yBot) - 6));
      for (var p = 0; p < placedLabels.length; p++) {
        var b = placedLabels[p];
        if (lx < b.x1 + 3 && lx + tw > b.x0 - 3 && Math.abs(ly - b.y) < 12) {
          ly = Math.min(bottom - 7, b.y + 12);
        }
      }
      var clashes = placedLabels.some(function (b) {
        return lx < b.x1 + 2 && lx + tw > b.x0 - 2 && Math.abs(ly - b.y) < 11;
      });
      if (!clashes) {
        placedLabels.push({ x0: lx, x1: lx + tw, y: ly });
        ctx.fillStyle = up ? C.gapUp : C.gapDown;
        ctx.fillText(txt, lx, ly);
      }
    });
    (ibs || []).forEach(function (idx0) {
      var idx = idx0 - start;
      if (idx < 0 || idx >= n) return;
      var x = xOf(idx);
      ctx.fillStyle = C.ib;
      ctx.beginPath();
      ctx.moveTo(x, bottom - 16);
      ctx.lineTo(x - 4, bottom - 8);
      ctx.lineTo(x + 4, bottom - 8);
      ctx.closePath();
      ctx.fill();
    });
    ctx.restore();
  }

  /* ---------------- 圖例與說明 ---------------- */

  function legendHtml() {
    var items = [];
    var ov = state.overlays;
    if (ov.ma) {
      items.push('<span style="color:' + C.ema8 + '"><i class="lg-line" style="background:' + C.ema8 + '"></i>EMA8</span>');
      items.push('<span style="color:' + C.ema21 + '"><i class="lg-line" style="background:' + C.ema21 + '"></i>EMA21</span>');
      items.push('<span style="color:' + C.sma50 + '"><i class="lg-line" style="background:' + C.sma50 + '"></i>SMA50</span>');
      items.push('<span style="color:' + C.sma100 + '"><i class="lg-line" style="background:' + C.sma100 + '"></i>SMA100</span>');
      items.push('<span style="color:' + C.sma200 + '"><i class="lg-line" style="background:' + C.sma200 + ';height:2.5px"></i>SMA200</span>');
    }
    if (ov.fib) {
      items.push('<span style="color:' + C.fibEmph + '"><i class="lg-line" style="background:' + C.fibEmph + '"></i>Fib .5/.618</span>');
      items.push('<span style="color:' + C.fib + '"><i class="lg-dash" style="color:' + C.fib + '"></i>其他六階</span>');
    }
    if (ov.chan) {
      items.push('<span style="color:' + C.channel + '"><i class="lg-line" style="background:' + C.channel + '"></i>通道</span>');
      items.push('<span style="color:' + C.channelMid + '"><i class="lg-dash" style="color:' + C.channelMid + '"></i>中軸</span>');
    }
    if (ov.gaps) {
      items.push('<span style="color:' + C.gapUp + '"><i class="lg-dash" style="color:' + C.gapUp + '"></i>向上缺口</span>');
      items.push('<span style="color:' + C.gapDown + '"><i class="lg-dash" style="color:' + C.gapDown + '"></i>向下缺口</span>');
      items.push('<span style="color:' + C.ib + '"><b>▲</b>Inside Bar</span>');
    }
    return items.join('');
  }

  /* ---------------- 互動 ---------------- */

  function idxAt(clientX) {
    var g = state.geom;
    var cv = $('cmxCanvas');
    if (!g || !cv) return -1;
    var rect = cv.getBoundingClientRect();
    var x = clientX - rect.left;
    var i = Math.floor((x - g.padL) / g.slot);
    if (i < 0 || i >= g.n) return -1;
    return i;
  }

  function syncTip() {
    var tip = $('cmxTip');
    var g = state.geom;
    if (!tip) return;
    if (!g || state.hover < 0 || state.hover >= g.n) {
      tip.hidden = true;
      return;
    }
    var r = g.series[state.hover];
    var chg = r[1] ? ((r[4] - r[1]) / r[1]) * 100 : 0;
    var cm = chg > 0 ? 'pos' : chg < 0 ? 'neg' : 'flat';
    /*
     * 時間用「資料實際的週期」格式化（見 fmtFullTime）。
     * 小時線一定要帶時刻 —— 一天有 6.5~24 根，只印日期等於
     * 沒回答使用者「這根是幾點」。
     */
    tip.innerHTML = ''
      + '<strong>' + esc(fmtFullTime(r[0], state.dataIv)) + '</strong>'
      + '<div>開 ' + fmt(r[1]) + '　高 ' + fmt(r[2]) + '</div>'
      + '<div>低 ' + fmt(r[3]) + '　收 ' + fmt(r[4]) + '</div>'
      + '<div>漲跌 <b class="' + cm + '">' + (chg > 0 ? '+' : '') + chg.toFixed(2) + '%</b></div>'
      + (isFinite(r[5]) ? '<div>量 ' + fmtInt(r[5]) + '</div>' : '');

    /* 位置：跟著滑鼠的 X，但不超出容器 */
    var wrap = $('cmxCanvas').parentNode;
    var wrect = wrap.getBoundingClientRect();
    var crect = $('cmxCanvas').getBoundingClientRect();
    var px = crect.left - wrect.left + g.xOf(state.hover);
    tip.hidden = false;
    var tw = tip.offsetWidth || 140;
    var left = px + 12;
    if (left + tw > wrect.width - 4) left = px - tw - 12;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = Math.max(4, (crect.top - wrect.top) + 8) + 'px';
  }

  function onMove(ev) {
    var i = idxAt(ev.clientX);
    if (i === state.hover) return;
    state.hover = i;
    draw();
    syncTip();
  }

  function onLeave() {
    if (state.hover === -1) return;
    state.hover = -1;
    draw();
    syncTip();
  }

  function bindCanvas() {
    var cv = $('cmxCanvas');
    if (!cv || cv.dataset.bound) return;
    cv.dataset.bound = '1';

    cv.addEventListener('mousemove', onMove);
    cv.addEventListener('mouseleave', onLeave);

    /*
     * 觸控：點一下顯示那一根，按住滑動則跟著手指走。
     *
     * 為什麼一定要有 touchmove（而不是只有 touchstart）：
     * 手機上「點一下」只能看單一根的價格，要逐根比對就得一根一根點，
     * 手指一離開再點下一根——完全不是看圖的方式。
     * 真實使用者的動作是「按住、沿著 K 線滑」，中間會連續觸發
     * touchmove。少了這個監聽，提示框會釘在最初那一根不動，
     * 而畫面上不會有任何錯誤訊息，看起來像「手機版壞了」。
     *
     * 仍不支援 pinch 縮放：這張圖兩指手勢會與頁面捲動衝突，
     * 縮放交給設定面板的範圍選項（60／120／全部），那在手機上可點。
     */
    cv.addEventListener('touchstart', function (ev) {
      if (ev.touches && ev.touches.length) onMove(ev.touches[0]);
    }, { passive: true });

    cv.addEventListener('touchmove', function (ev) {
      if (!ev.touches || !ev.touches.length) return;
      /*
       * 只有「單指」才當作看圖。
       * 兩指是使用者在縮放頁面，那時不該把手指位置當成選取，
       * 否則縮放手勢會順手把提示框甩到別根 K 線上。
       */
      if (ev.touches.length !== 1) return;
      onMove(ev.touches[0]);
    }, { passive: true });

    /* 手指離開後清掉 hover，避免提示框停在手機螢幕上擋住圖 */
    cv.addEventListener('touchend', function (ev) {
      if (ev.touches && ev.touches.length) return;
      onLeave();
    }, { passive: true });

    /* 滾輪縮放：以滑鼠所在位置為中心，避免「放大後目標跑掉」 */
    cv.addEventListener('wheel', function (ev) {
      var g = state.geom;
      if (!g) return;
      ev.preventDefault();
      var i = idxAt(ev.clientX);
      if (i < 0) return;
      var oldCount = g.count;
      var dir = ev.deltaY > 0 ? 1 : -1;
      var next = Math.round(oldCount * (dir > 0 ? 1.25 : 0.8));
      next = Math.max(30, Math.min(g.total, next));
      if (next === oldCount) return;
      /* 讓游標所指的那一根盡量留在原位 */
      var ratio = i / Math.max(1, oldCount);
      var absIdx = g.start + i;
      var newStart = Math.round(absIdx - next * ratio);
      newStart = Math.max(0, Math.min(g.total - next, newStart));
      state.view.count = next === g.total ? null : next;
      state.view.start = newStart;
      render();
    }, { passive: false });

    /* 拖曳平移 */
    var drag = null;
    cv.addEventListener('mousedown', function (ev) {
      drag = { x: ev.clientX, start: state.view.start };
      cv.style.cursor = 'grabbing';
    });
    global.addEventListener('mousemove', function (ev) {
      if (!drag) return;
      var g = state.geom;
      if (!g) return;
      var dx = ev.clientX - drag.x;
      var shift = Math.round(-dx / g.slot);
      var ns = Math.max(0, Math.min(state.geom.total - g.count, drag.start + shift));
      if (ns !== state.view.start) {
        state.view.start = ns;
        render();
      }
    });
    global.addEventListener('mouseup', function () {
      if (!drag) return;
      drag = null;
      var c2 = $('cmxCanvas');
      if (c2) c2.style.cursor = '';
    });

    /* 鍵盤操作（與 #priceChart 對齊）：+/- 縮放、左右方向鍵平移、0 重置 */
    function zoomCenter(factor) {
      var g = state.geom;
      if (!g || !g.total) return;
      var oldCount = g.count;
      var minB = Math.min(30, g.total);
      var next = Math.max(minB, Math.min(g.total, Math.round(oldCount * factor)));
      if (next === oldCount) return;
      var anchorAbs = g.start + oldCount * 0.5;
      var newStart = Math.max(0, Math.min(g.total - next, Math.round(anchorAbs - next * 0.5)));
      state.view.count = next >= g.total ? null : next;
      state.view.start = newStart;
      render();
    }
    function panBars(delta) {
      var g = state.geom;
      if (!g || !g.total) return;
      if (g.count >= g.total) return;
      var ns = Math.max(0, Math.min(g.total - g.count, g.start + delta));
      if (ns === state.view.start) return;
      state.view.start = ns;
      render();
    }
    cv.addEventListener('keydown', function (ev) {
      var g = state.geom;
      if (!g) return;
      if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault();
        zoomCenter(1 / 1.25);
      } else if (ev.key === '-' || ev.key === '_') {
        ev.preventDefault();
        zoomCenter(1.25);
      } else if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        panBars(-Math.max(1, Math.round(g.count * 0.2)));
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        panBars(Math.max(1, Math.round(g.count * 0.2)));
      } else if (ev.key === '0') {
        ev.preventDefault();
        state.view.count = null;
        state.view.start = 0;
        render();
      }
    });
  }

  /* ---------------- 事件綁定 ---------------- */

  function setPanelOpen(open) {
    state.panelOpen = !!open;
    var p = $('hkPanel');
    var g = $('hkGear');
    if (p) p.hidden = !state.panelOpen;
    if (g) {
      g.setAttribute('aria-expanded', state.panelOpen ? 'true' : 'false');
      g.classList.toggle('open', state.panelOpen);
    }
    if (state.panelOpen) renderPanel();
  }

  function bindOnce() {
    var host = $('homeKline');
    if (!host || host.dataset.hkBound) return;
    host.dataset.hkBound = '1';

    /* 標籤切換 */
    var tabs = $('hkTabs');
    if (tabs) {
      tabs.addEventListener('click', function (ev) {
        var b = ev.target.closest('.hk-tab');
        if (!b) return;
        var k = b.dataset.key;
        if (!k || k === state.key) return;
        state.key = k;
        /*
         * 切標的後把視窗貼到該標的「最新的 120 根」。
         * 不重置的話，若上一個標的放了全部（1200 根），切到一個
         * 只有 160 根的標的，start 會停在一個超出範圍的值，
         * 切片結果是空的——畫面全白且不報錯。
         */
        resetView();
        Array.prototype.forEach.call(tabs.querySelectorAll('.hk-tab'), function (x) {
          var on = x === b;
          x.classList.toggle('active', on);
          x.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        render({ syncPanel: true });
      });
    }

    /* 齒輪開關 */
    var gear = $('hkGear');
    if (gear) {
      gear.addEventListener('click', function () { setPanelOpen(!state.panelOpen); });
    }

    /* 「更新」鈕（強制重抓，繞過兩層快取） */
    bindRefresh();

    /* 全螢幕（容器級）。與 #priceChart 用同一套視覺語言，
       但各自實作 —— 兩張圖由不同模組繪製，共用一支就得把
       drawChart 也抽成介面，代價比 15 行重複大。 */
    bindFs();

    /*
     * 面板內的選項全部用**事件委派**掛在面板容器上。
     *
     * 面板的 innerHTML 每次 render 都重寫（例如切標的時「量能」
     * 可能要變 disabled），若把監聽器綁在按鈕本身，重寫一次就
     * 全部失效——而且按下去毫無反應、不報錯。委派在容器上，
     * 內容怎麼換都還有效。
     */
    var panel = $('hkPanel');
    if (panel) {
      panel.addEventListener('click', function (ev) {
        var b = ev.target.closest('button');
        if (!b || !panel.contains(b)) return;

        /* 週期：要重新取數 */
        if (b.dataset.iv) {
          var iv = b.dataset.iv;
          if (iv === state.interval) return;
          state.interval = iv;
          /*
           * skipLocal=true 的用意：dataByIv 是「這次瀏覽階段抓過的」，
           * 同一個 interval 再切回來可以直接用；但若剛才是失敗的
           * （dataByIv 存了 {ok:false}），切回來會立刻又看到失敗畫面。
           * 這裡仍走 dataByIv 快取，但 load 內會判斷內容是否可用。
           */
          render();
          load(false, false);
          return;
        }

        /* 圖表類型：純繪製差異，不動資料 */
        if (b.dataset.type) {
          var ty = b.dataset.type;
          if (ty === state.type) return;
          state.type = ty;
          render();
          return;
        }

        /* 圖層開關 */
        if (b.dataset.ov) {
          if (b.classList.contains('disabled')) return;
          var ov = b.dataset.ov;
          state.overlays[ov] = !state.overlays[ov];
          render();
          return;
        }

        /* 顯示範圍 */
        if (b.dataset.count !== undefined) {
          var v = b.dataset.count;
          state.view.count = v === '' ? null : Number(v);
          /*
           * 選「60 根 / 120 根 / 全部」都應該看到**最近**的那一段，
           * 不是從最左邊數起。全部（count=null）時 start 會被
           * render 的夾挤成 0，效果等同顯示全部，兩者一致。
           */
          resetView();
          render();
        }
      });
    }

    bindCanvas();

    /*
     * 點面板外部收合（首頁空間寶貴，展開後不該一直佔位）。
     *
     * ── 為什麼一定要用捕獲階段（capture: true）────────────────
     * 這是修一個實際踩到的 bug，不是防禦性寫法。
     *
     * 冒泡階段時：使用者在面板裡點「Fib 八階」
     *   → panel 的委派處理器先跑，呼叫 render()
     *   → renderPanel() 用 innerHTML 重寫整個面板
     *   → 剛被點的那顆 <button> 從 DOM 脫離（變成孤兒節點）
     *   → 事件繼續冒泡到這裡，ev.target 是那個孤兒
     *   → p2.contains(ev.target) === false（它已經不在樹上）
     *   → 被判定為「點在外部」，面板關掉
     *
     * 結果：面板裡每按一個選項就整個收起來 —— 使用者想連按
     * 三個圖層，就得開三次面板。而畫面上不會有任何錯誤，
     * 只會覺得「這面板很難用」。
     *
     * 改成捕獲階段後，這個監聽器在 panel 的處理器**之前**執行，
     * 那時節點還在樹上、contains 能正確判斷，於是正常 return。
     */
    document.addEventListener('click', function (ev) {
      if (!state.panelOpen) return;
      var g2 = $('hkGear');
      var p2 = $('hkPanel');
      if (g2 && g2.contains(ev.target)) return;
      if (p2 && p2.contains(ev.target)) return;
      setPanelOpen(false);
    }, true);

    /* 視窗大小改變時重繪（canvas 尺寸依容器寬度） */
    if (!state.raf) {
      global.addEventListener('resize', function () {
        if (state.raf) return;
        state.raf = global.setTimeout(function () {
          state.raf = 0;
          if (state.data && !$('homeKline').hidden) render();
        }, 150);
      });
    }

    /*
     * 容器寬度變了、但視窗沒變時，window 的 resize 不會響。
     *
     * 而這張 canvas 的寬度是**依容器量出來的**（setupCanvas 讀
     * getBoundingClientRect）。實測首次進站：版面尚未套用路由樣式前
     * 容器寬 1038，圖就照 1038 畫好；之後右欄出現、容器縮到 718，
     * 畫布被 CSS 等比壓扁（寬度只剩 69%、高度不變）—— 文字跟著變形，
     * 而且只有使用者自己拉一次視窗才會恢復。
     *
     * ResizeObserver 盯容器寬度：與上次繪製寬度差超過 2px 才重畫，
     * 避免 setupCanvas 改高度引發的二次回呼造成無限重繪。
     */
    if (!state.roBound && typeof global.ResizeObserver === 'function') {
      var host0 = $('homeKline');
      var cv0 = $('cmxCanvas');
      if (host0 && cv0 && cv0.parentNode) {
        state.roBound = 1;
        state.ro = new global.ResizeObserver(function () {
          var host = $('homeKline');
          var cv = $('cmxCanvas');
          if (!host || !cv || host.hidden || !state.data) return;
          var w = cv.getBoundingClientRect().width;
          if (!(w > 0)) return;
          if (state.lastDrawW && Math.abs(w - state.lastDrawW) < 2) return;
          if (state.raf) return;
          state.raf = global.setTimeout(function () {
            state.raf = 0;
            render();
          }, 60);
        });
        state.ro.observe(cv0.parentNode);
      }
    }

    /*
     * 從背景回到前景時，若前端快取已過期就重抓。
     *
     * ── 為什麼 show() 不夠 ────────────────────────────────────
     * show() 只在「路由從詳情頁切回首頁」時被呼叫。但最常見的
     * 「看到舊資料」情境是 PWA／手機分頁被切到背景好幾個鐘頭、
     * 再切回來 —— 這時路由沒變，show() 根本不會執行，於是
     * 圖就一直是離開前那一刻的樣子。
     *
     * document.visibilityState 為 visible 表示使用者真的在看這個頁面；
     * 只在「已掛載、有資料、快取過期、且沒在載入」時才動作，
     * 避免無謂的重抓（例如只是短暫切到別的分頁）。
     */
    if (!state.visBound) {
      state.visBound = 1;
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState !== 'visible') return;
        var host = $('homeKline');
        if (!host || host.hidden || !state.data) return;
        if (state.loading || localFresh(state.dataIv)) return;
        load(false);
      });
    }
  }

  /* ---------------- 對外：顯示 / 隱藏 ---------------- */

  function mount() {
    var host = $('homeKline');
    if (!host) return false;
    if (!host.dataset.hkMounted) {
      host.innerHTML = shell();
      host.dataset.hkMounted = '1';
      bindOnce();
      /* 掛好之後立刻抓一次（首頁是預設路由，這是最常見的進場路徑） */
      load(false);
    }
    return true;
  }

  /**
   * 顯示（首頁用）。
   *
   * app.js 的 onPredict 會呼叫這個。為什麼要有 show/hide 而不是
   * 只靠 CSS：個股詳情頁（#/detail/…）不該出現大盤圖 ——
   * 那時使用者問的是「這一檔」，上方掛一張 NQ 走勢只會干擾。
   * 但**不銷毀**內容：從詳情頁返回首頁時，圖應該還在原處、
   * 停在原來的標的與區間，而不是重新載入一次。
   */
  function show() {
    var host = $('homeKline');
    if (!host) return;
    host.hidden = false;
    if (!mount()) return;
    /*
     * 第一次進場 mount() 已觸發 load；之後再進來：
     *   · 有資料但前端快取已過期 → 先照舊畫面重繪（不閃白），
     *     同時背景重抓。這是最關鍵的一條：使用者很可能早上開過首頁，
     *     中午從別頁回來，若這裡只 render() 不重抓，他看到的就是
     *     早上的圖 —— 而且完全沒有跡象顯示它是舊的。
     *   · 有資料且快取仍新鮮 → 只重繪（離開時容器 hidden，
     *     寬度量到 0，canvas 被壓成最小值，不重繪會看到拉扁的圖）
     *   · 沒資料且沒在載入 → 補抓
     */
    if (state.data) {
      render();
      if (!state.loading && !localFresh(state.dataIv)) load(false);
      return;
    }
    if (!state.loading) load(false);
  }

  function hide() {
    var host = $('homeKline');
    if (host) host.hidden = true;
    if (state.panelOpen) setPanelOpen(false);
  }

  global.SA = global.SA || {};
  /**
   * 供外部切換標的（目前是上欄市場脈動點膠囊時使用）。
   *
   * 為什麼不讓上欄自己去找 .hk-tab 模擬點擊：
   *   那是對另一支模組的 DOM 結構做假設——首頁圖哪天把標籤改成下拉選單，
   *   上欄就會靜默失效（點下去沒反應，且不報錯）。走這支公開方法，
   *   切換邏輯（重置視窗、更新 active、render）全部留在圖自己身上。
   *
   * @param {string} k  ES / NQ / YM / SOX / VIX
   * @returns {boolean} 是否真的切換了
   */
  function selectKey(k) {
    if (!k || ORDER.indexOf(k) < 0) return false;
    if (k === state.key) return false;
    state.key = k;
    resetView();
    var tabs = $('hkTabs');
    if (tabs) {
      Array.prototype.forEach.call(tabs.querySelectorAll('.hk-tab'), function (x) {
        var on = x.dataset.key === k;
        x.classList.toggle('active', on);
        x.setAttribute('aria-selected', on ? 'true' : 'false');
      });
    }
    render({ syncPanel: true });
    return true;
  }

  SA.homeKline = {
    show: show,
    hide: hide,
    load: load,
    render: render,
    selectKey: selectKey,
    state: state,
    ORDER: ORDER,
    /* 供測試讀取：目前畫布的幾何與資料 */
    get geom() { return state.geom; },
  };
})(window);
