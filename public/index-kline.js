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

  function fmtDate(t) {
    if (!t) return '';
    var d = new Date(t);
    if (isNaN(d.getTime())) return '';
    return (d.getMonth() + 1) + '/' + d.getDate();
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
      + '      data-iv="1d" aria-pressed="' + (state.interval === '1d') + '">日線</button>'
      + '    <button type="button" class="hk-opt' + (state.interval === '1wk' ? ' active' : '') + '" '
      + '      data-iv="1wk" aria-pressed="' + (state.interval === '1wk') + '">週線</button>'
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
   * 拿資料。
   *
   * ── force 的三種用途 ──────────────────────────────────────
   *   load(false)         進頁／切標的：有快取就用快取
   *   load(true)          重試按鈕：繞過伺服器 10 分鐘快取
   *   load(false, true)   切週期：前端快取不算數，但伺服器快取可以用
   *                       （同一組 range|interval 的資料仍然有效）
   */
  function load(force, skipLocal) {
    var ivKey = state.interval;
    if (!skipLocal && state.dataByIv[ivKey]) {
      state.data = state.dataByIv[ivKey];
      state.dataIv = ivKey;
      state.error = null;
      state.loading = false;
      resetView();
      render();
      return;
    }
    if (state.loading) return;
    state.loading = true;
    state.error = null;
    render();

    var qs = '?interval=' + encodeURIComponent(ivKey)
      + '&range=' + (ivKey === '1wk' ? '5y' : '1y')
      + (force ? '&refresh=1' : '');

    SA.api('/api/confluence/ohlc' + qs).then(function (body) {
      state.loading = false;
      /*
       * 回應回來時，使用者可能已經又切了一次週期。
       * 若這份資料不是「目前要的週期」，就只存進快取、不覆蓋畫面
       * —— 否則會出現「切到週線、回來的是日線」的錯配，
       * 而副標寫著週線、圖上是日 K，兩者都看起來正常。
       */
      state.dataByIv[ivKey] = body || null;
      if (state.interval !== ivKey) return;
      state.data = body || null;
      state.dataIv = ivKey;
      resetView();
      render();
    }).catch(function (err) {
      state.loading = false;
      if (state.interval !== ivKey) return;
      state.error = err;
      render();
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

  function render() {
    renderPanel();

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
      msg = (state.interval === '1wk' ? '週線' : '日線') + '資料載入中…';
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

  /**
   * 標題下方那行說明。
   *
   * 放「現價 + 漲跌 + 當週期口徑」而不是固定文案：
   * 使用者在五檔之間來回切換，最想知道的就是「這檔現在多少、
   * 今天是漲還是跌」。把它放在標題旁，切標的時不用移開視線。
   */
  function subLine() {
    var a = curAsset();
    if (!a || a.ok === false || !a.ohlc || !a.ohlc.length) return '大盤環境先看清楚，再決定要不要動手';
    var last = a.ohlc[a.ohlc.length - 1];
    var chg = last[1] ? ((last[4] - last[1]) / last[1]) * 100 : 0;
    var tint = chg > 0 ? '#d92b2b' : (chg < 0 ? '#0f9d58' : C.text);
    /* 口徑用「資料實際的週期」，不是使用者剛按下的那個 —— 見 render 的 stale 說明 */
    var iv = state.dataIv === '1wk' ? '1wk' : '1d';
    return '<span class="hk-px">' + esc(fmt(last[4])) + '</span>'
      + '<span class="hk-chg" style="color:' + tint + '">'
      + (chg > 0 ? '+' : '') + chg.toFixed(2) + '%</span>'
      + '<span class="hk-meta">' + esc(a.label) + '（' + esc(a.ticker) + '）· '
      + (iv === '1wk' ? '週線' : '日線') + ' · 共 ' + esc(a.bars) + ' 根'
      + (state.data && state.data.cached ? ' · 快取' : '') + '</span>';
  }

  function bindRetry() {
    var b = $('cmxRetry');
    if (!b || b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', function () { load(true, true); });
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
    var dpr = global.devicePixelRatio || 1;
    var rect = cv.getBoundingClientRect();
    /*
     * 高度寫死不用 rect.height：
     * 容器在 CSS 裡是 aspect-ratio，但首幀（尤其切換標的後）
     * rect.height 可能是 0，畫出來會是一片空白而且不報錯。
     */
    var w = Math.max(320, rect.width || 640);
    var h = Math.max(240, Math.min(420, Math.round(w * 0.42)));
    cv.style.height = h + 'px';
    cv.width = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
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
      ctx.fillText(fmtDate(series[xi][0]), xOf(xi), H - padB / 2);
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
      ctx.fillRect(padL + plotW + 2, hy - 8, Math.max(lw2, padR - 4), 16);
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
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();
    linePlot(ctx, up, xOf, yOf, C.channel, 1.5);
    linePlot(ctx, lo, xOf, yOf, C.channel, 1.5);
    ctx.setLineDash([6, 4]);
    linePlot(ctx, mid, xOf, yOf, C.channelMid, 1.1);
    ctx.setLineDash([]);
    ctx.restore();

    /* 起點圓點 + 型態標籤 */
    ctx.save();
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
      ctx.fillStyle = 'rgba(255,255,255,.85)';
      ctx.fillRect(xOf(first) + 5, y0 - 7, tw + 4, 13);
      ctx.fillStyle = C.channel;
      ctx.fillText(tag, xOf(first) + 7, y0);
    }
    ctx.restore();
  }

  function drawFib(ctx, fibs, anchor, xOf, yOf, start, n, padL, plotW, padT, plotH) {
    var keys = ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1'];
    var right = padL + plotW;
    var bottom = padT + plotH;
    ctx.save();
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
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

      var label = k + '  ' + fmt(price);
      var tw = ctx.measureText(label).width;
      ctx.fillStyle = 'rgba(255,255,255,.85)';
      ctx.fillRect(right - tw - 6, y - 7, tw + 5, 13);
      ctx.fillStyle = em ? C.fibEmph : C.fib;
      ctx.fillText(label, right - tw - 3, y);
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
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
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
      ctx.fillStyle = up ? C.gapUp : C.gapDown;
      ctx.fillText((up ? '↑缺 ' : '↓缺 ') + fmt(g.size), x + 2, Math.min(yTop, yBot) - 6);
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
    var d = new Date(r[0]);
    var chg = r[1] ? ((r[4] - r[1]) / r[1]) * 100 : 0;
    var cm = chg > 0 ? 'pos' : chg < 0 ? 'neg' : 'flat';
    tip.innerHTML = ''
      + '<strong>' + (isNaN(d.getTime()) ? '' : d.toLocaleDateString('zh-TW')) + '</strong>'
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
        render();
      });
    }

    /* 齒輪開關 */
    var gear = $('hkGear');
    if (gear) {
      gear.addEventListener('click', function () { setPanelOpen(!state.panelOpen); });
    }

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
     *   · 有資料 → 重繪（離開時容器 hidden，寬度量到 0，
     *     canvas 被壓成最小值，不重繪會看到一張拉扁的圖）
     *   · 沒資料且沒在載入 → 補抓一次
     */
    if (state.data) render();
    else if (!state.loading) load(false);
  }

  function hide() {
    var host = $('homeKline');
    if (host) host.hidden = true;
    if (state.panelOpen) setPanelOpen(false);
  }

  global.SA = global.SA || {};
  SA.homeKline = {
    show: show,
    hide: hide,
    load: load,
    render: render,
    state: state,
    ORDER: ORDER,
    /* 供測試讀取：目前畫布的幾何與資料 */
    get geom() { return state.geom; },
  };
})(window);
