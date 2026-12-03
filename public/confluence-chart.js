/* ===================================================
   跨市場共振 — 互動圖表（#/confluence 頁內嵌）

   ── 這支解決什麼問題 ──────────────────────────────────────
   共振頁原本只有一張伺服器端畫好的 PNG（/api/confluence/chart.png）。
   PNG 的好處是「一張圖看完五檔」，壞處是完全不能操作：
   看不到某一天的成交量、沒辦法放大某一段、也無法追一根 K 線的
   開高低收。使用者要的是互動。

   ── 為什麼不乾脆把 PNG 拿掉 ──────────────────────────────
   兩者回答的問題不同：
     · PNG（五子圖）：一眼看出「誰同步、誰脫隊」——這是共振的核心
     · 互動圖（單檔放大）：看清楚某一根、某一段發生什麼事
   所以兩者並存，互動圖放在 PNG 下方，標的用標籤切換。

   ── 資料從哪來 ────────────────────────────────────────────
   /api/confluence/ohlc。它與 /api/confluence 共用同一個
   readDashboard 快取，所以互動圖畫的 K 線與 PNG 畫的必然是同一批，
   連四工具的價位（Fib／通道／缺口／均線）都由伺服器算好送來，
   前端只負責畫——不在瀏覽器重算，避免與 PNG 出現兩個版本。

   ── 約束（沿用 macro.js / confluence.js 已驗證三條）────────
     1. 單檔失敗不影響其他檔 —— 各標的獨立，切過去才知道壞了。
     2. 四種狀態分離：載入中 / 抓取失敗 / 該檔本來沒資料 / 正常。
     3. 所有動態字串走 SA.esc()。
   =================================================== */
(function (global) {
  'use strict';

  var SA = global.SA;
  if (!SA) return;

  var ORDER = ['ES', 'NQ', 'YM', 'SOX'];

  /**
   * 顏色。
   *
   * ── 紅漲綠跌 ────────────────────────────────────────────
   * 本站是中文使用者，漲用紅、跌用綠。這與 PNG 用的
   * TradingView 深色主題（漲綠跌紅）**刻意相反**——PNG 是
   * 「專業圖表風格」，互動圖是頁面的一部分，必須與全站一致。
   * 這個差異寫在這裡，免得下次有人「統一配色」時把它改壞。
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
    loading: false,
    error: null,
    /* 可見區間：[start, start+count)。count=null 表示全部 */
    view: { start: 0, count: null },
    hover: -1,
    overlays: { ma: true, fib: true, chan: true, gaps: true, vol: true },
    geom: null,
    raf: 0,
  };

  function $(id) { return document.getElementById(id); }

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
      + '<section class="cmx-wrap">'
      + '  <div class="cmx-head">'
      + '    <h2 class="cm-h2">互動 K 線圖</h2>'
      + '    <div class="cmx-tabs" role="tablist" aria-label="切換標的" id="cmxTabs">'
      + ORDER.map(function (k) {
        return '<button type="button" class="cmx-tab' + (k === state.key ? ' active' : '')
          + '" role="tab" data-key="' + k + '" aria-selected="' + (k === state.key) + '">' + k + '</button>';
      }).join('')
      + '    </div>'
      + '  </div>'
      + '  <div class="cmx-toolbar" role="group" aria-label="圖層與區間">'
      + '    <div class="cmx-ovs" id="cmxOvs"></div>'
      + '    <div class="cmx-ranges" id="cmxRanges"></div>'
      + '  </div>'
      + '  <div class="cmx-canvas-wrap">'
      + '    <canvas id="cmxCanvas" role="img" tabindex="0" '
      + '      aria-label="跨市場股指互動 K 線圖，可用滾輪縮放、拖曳平移，滑鼠移動查看單根 K 線"></canvas>'
      + '    <div class="cmx-tip" id="cmxTip" hidden></div>'
      + '  </div>'
      + '  <div class="cmx-legend" id="cmxLegend"></div>'
      + '  <p class="cm-figcap" id="cmxFigcap"></p>'
      + '</section>';
  }

  var OV_LABEL = {
    ma: '五均線', fib: 'Fib 八階', chan: '通道', gaps: '缺口/內包', vol: '量能',
  };

  function renderToolbar() {
    var host = $('cmxOvs');
    if (host) {
      host.innerHTML = Object.keys(OV_LABEL).map(function (k) {
        return '<button type="button" class="cmx-ov' + (state.overlays[k] ? ' active' : '')
          + '" data-ov="' + k + '" aria-pressed="' + !!state.overlays[k] + '">'
          + OV_LABEL[k] + '</button>';
      }).join('');
    }
    var rh = $('cmxRanges');
    if (rh) {
      var ranges = [
        { n: 60, label: '60 根' },
        { n: 120, label: '120 根' },
        { n: null, label: '全部' },
      ];
      rh.innerHTML = ranges.map(function (r) {
        var on = (state.view.count === r.n) || (r.n === null && state.view.count === null);
        return '<button type="button" class="cmx-range' + (on ? ' active' : '')
          + '" data-count="' + (r.n === null ? '' : r.n) + '">' + r.label + '</button>';
      }).join('');
    }
  }

  /* ---------------- 取數 ---------------- */

  function load(force) {
    if (state.loading) return;
    state.loading = true;
    state.error = null;
    render();
    var url = '/api/confluence/ohlc' + (force ? '?refresh=1' : '');
    SA.api(url).then(function (body) {
      state.loading = false;
      state.data = body || null;
      /*
       * 換資料後把視窗貼到「最新的 120 根」。
       *
       * 原本寫的是 start = 0 —— 那會顯示**最舊**的 120 根。
       * 160 根資料下，畫面停在 4/16 ~ 10/6，而最新資料是 12/3：
       * 使用者一打開圖，看到的是兩個月前為止的走勢，最近的行情
       * 完全不在畫面上。而通道是從「最近一個結構」起畫的
       * （startIdx 常落在 100 之後），於是整條通道只剩右邊一欄
       * —— 像素測試量到 70 px 就是這樣來的。畫面不會報錯，
       * 只會讓人以為「這檔沒有通道」。
       *
       * 置中計算：start = total - count，並夾在 >= 0。
       * 這裡刻意不在 render 裡算，因為 render 要支援使用者手動
       * 捲動（state.view.start 是使用者狀態），只有重新載入才該歸位。
       */
      var totalBars = body && body.assets && body.assets[state.key]
        ? (body.assets[state.key].ohlc || []).length : 0;
      state.view.count = 120;
      state.view.start = Math.max(0, totalBars - 120);
      state.hover = -1;
      render();
    }).catch(function (err) {
      state.loading = false;
      state.error = err;
      render();
    });
  }

  function curAsset() {
    if (!state.data || !state.data.assets) return null;
    return state.data.assets[state.key] || null;
  }

  /* ---------------- 主渲染 ---------------- */

  function render() {
    renderToolbar();

    var cv = $('cmxCanvas');
    var tip = $('cmxTip');
    var legend = $('cmxLegend');
    var cap = $('cmxFigcap');
    if (!cv) return;

    /* ---- 狀態分離 ---- */
    var msg = null;
    var msgCls = '';
    if (state.loading && !state.data) {
      msg = 'K 線資料載入中…';
      msgCls = 'cmx-state-loading';
    } else if (state.error) {
      var de = SA.describeError ? SA.describeError(state.error) : null;
      msg = (de && de.message) || '互動 K 線取數失敗';
      msgCls = 'cmx-state-error';
    } else {
      var a0 = curAsset();
      if (a0 && a0.ok === false) {
        /* 第三種狀態：這一檔本來就沒資料，不是抓取失敗 */
        msg = (a0.label || state.key) + '：' + (a0.reason || '本次未取得 K 線');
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
      if (cap) cap.textContent = '';
      bindRetry();
      return;
    }
    var oldMsg = wrap && wrap.querySelector('.cmx-msg');
    if (oldMsg) oldMsg.remove();
    cv.style.display = '';

    draw();
    if (legend) legend.innerHTML = legendHtml();
    if (cap) cap.textContent = figcap();
    syncTip();
    if (tip && state.hover < 0) tip.hidden = true;
  }

  function bindRetry() {
    var b = $('cmxRetry');
    if (!b || b.dataset.bound) return;
    b.dataset.bound = '1';
    b.addEventListener('click', function () { load(true); });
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

    var showVol = state.overlays.vol;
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
    };

    /*
     * 把幾何掛到 canvas 上，鍵名 __geom。
     *
     * 這是全站兩張 K 線圖的共同約定（個股頁的 #priceChart 也是這樣）：
     * 「這張圖畫了幾根、從哪一根開始、每格的 x/y 對應」都掛在
     * canvas 元素本身。好處是驗證腳本不必知道模組內部怎麼組織狀態，
     * 只要拿到元素就能斷言——否則就得靠 SA.cmx.state 這種
     * 半公開的內部結構，模組一改名測試就全紅。
     *
     * 這裡也順便讓「關掉圖層重繪」之後 n 仍然正確：
     * geom 是每次 render 都重算的，不是只在初次載入時算一次。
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

    /* ---- K 線 ---- */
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
      var vols = series.map(function (r2) { return r2[6]; });
      var vMax = Math.max.apply(null, vols.filter(function (v2) { return isFinite(v2); }));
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
    }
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
   * ③ 平行通道（轉折點包絡線版）。
   *
   * 與個股頁的 drawChannel 同一套規則：
   *   · 上／下軌各自錨定在 pivot 上，中軸白色虛線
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

  /* ---------------- 圖例與圖說 ---------------- */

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

  function figcap() {
    var a = curAsset();
    if (!a || a.ok === false) return '';
    var parts = [];
    parts.push(a.label + '（' + a.ticker + '）');
    if (a.window && a.window.length === 2) {
      parts.push('區間 ' + a.window[0] + ' ~ ' + a.window[1] + '，共 ' + a.bars + ' 根');
    }
    parts.push('現價 ' + fmt(a.ohlc[a.ohlc.length - 1][4]));
    return parts.join('　·　')
      + '。四工具價位由伺服器計算後送達，與上方合成圖同源；互動圖採紅漲綠跌，'
      + '合成圖沿用 TradingView 深色慣例（綠漲紅跌），兩者配色差異是刻意的。';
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
      + (isFinite(r[6]) ? '<div>量 ' + fmtInt(r[6]) + '</div>' : '');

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
     * 縮放交給上方的區間按鈕（60／120／全部），那在手機上可點。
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

  function bindOnce() {
    var tabs = $('cmxTabs');
    if (tabs && !tabs.dataset.bound) {
      tabs.dataset.bound = '1';
      tabs.addEventListener('click', function (ev) {
        var b = ev.target.closest('.cmx-tab');
        if (!b) return;
        var k = b.dataset.key;
        if (!k || k === state.key) return;
        state.key = k;
        /**
         * 切標的後把視窗貼到該標的「最新的 120 根」。
         * 不重置的話，若上一個標的放了全部（1200 根），切到一個
         * 只有 160 根的標的，start 會停在一個超出範圍的值，
         * 切片結果是空的——畫面全白且不報錯。
         *
         * 貼齊尾端而不是 start=0：start=0 是**最舊**的 120 根，
         * 畫面會停在幾個月前，使用者以為圖壞了（見 load() 的註解）。
         */
        var a2 = state.data && state.data.assets && state.data.assets[k];
        var t2 = a2 ? (a2.ohlc || []).length : 0;
        state.view.count = 120;
        state.view.start = Math.max(0, t2 - 120);
        state.hover = -1;
        Array.prototype.forEach.call(tabs.querySelectorAll('.cmx-tab'), function (x) {
          var on = x === b;
          x.classList.toggle('active', on);
          x.setAttribute('aria-selected', on ? 'true' : 'false');
        });
        render();
      });
    }

    var ovs = $('cmxOvs');
    if (ovs && !ovs.dataset.bound) {
      ovs.dataset.bound = '1';
      ovs.addEventListener('click', function (ev) {
        var b = ev.target.closest('.cmx-ov');
        if (!b) return;
        var k = b.dataset.ov;
        state.overlays[k] = !state.overlays[k];
        b.classList.toggle('active', state.overlays[k]);
        b.setAttribute('aria-pressed', state.overlays[k] ? 'true' : 'false');
        render();
      });
    }

    var rh = $('cmxRanges');
    if (rh && !rh.dataset.bound) {
      rh.dataset.bound = '1';
      rh.addEventListener('click', function (ev) {
        var b = ev.target.closest('.cmx-range');
        if (!b) return;
        var v = b.dataset.count;
        state.view.count = v === '' ? null : Number(v);
        /*
         * 選「60 根 / 120 根 / 全部」都應該看到**最近**的那一段，
         * 不是從最左邊數起。全部（count=null）時 start 會被
         * render 的夾挤成 0，效果等同顯示全部，兩者一致。
         */
        var a3 = state.data && state.data.assets && state.data.assets[state.key];
        var t3 = a3 ? (a3.ohlc || []).length : 0;
        state.view.start = state.view.count == null
          ? 0
          : Math.max(0, t3 - state.view.count);
        state.hover = -1;
        render();
      });
    }

    bindCanvas();

    /* 視窗大小改變時重繪（canvas 尺寸依容器寬度） */
    if (!state.raf) {
      global.addEventListener('resize', function () {
        if (state.raf) return;
        state.raf = global.setTimeout(function () {
          state.raf = 0;
          if (state.data) render();
        }, 150);
      });
    }
  }

  /* ---------------- 對外 ---------------- */

  function onConfluence() {
    var host = $('viewConfluence');
    if (!host) return;
    /*
     * 互動圖插在 PNG 之後。
     *
     * 順序是刻意的：先看「五檔一起」的共振圖建立全局印象，
     * 再看「單檔放大」的細節。反過來會讓使用者一開始就掉進
     * 某一檔的細節，失去共振的視角。
     *
     * 這裡用 DOM 插入而不是改 confluence.js 的 shell()：
     * 那支檔案的三條約束（分區塊失敗、四狀態、esc）已經穩定，
     * 為了加一張圖去動它的骨架，風險大於收益。
     */
    if (!host.dataset.cmxMounted) {
      var wrap = document.createElement('div');
      wrap.id = 'cmxHost';
      wrap.innerHTML = shell();
      host.appendChild(wrap);
      host.dataset.cmxMounted = '1';
      bindOnce();
    }

    /* 資料共用：confluence.js 已經抓過就等它，沒抓過就自己抓 */
    if (state.data) {
      render();
      return;
    }
    load(false);
  }

  /**
   * 掛進路由。
   *
   * ── 為什麼是「包一層」而不是直接註冊 ────────────────────
   * `SA.onRoute` 是**覆寫**語意（handlers[k] = map[k]），不是串接。
   * 若這裡直接 `SA.onRoute({ onConfluence: onConfluence })`，
   * 就會把 confluence.js 剛註冊的處理器蓋掉——結果是整頁只剩
   * 互動圖、PNG 與卡片全部消失，而且不會有任何錯誤。
   *
   * 所以先拿舊的、包起來再註冊：先讓原處理器跑完（建立骨架、
   * 抓 /api/confluence），再掛互動圖。
   * 這個順序也是必要的：互動圖要 append 到 #viewConfluence，
   * 而那個容器正是原處理器建立的。
   */
  var prev = (SA.confluence && typeof SA.confluence.onConfluence === 'function')
    ? SA.confluence.onConfluence
    : null;

  function routeHandler() {
    if (prev) {
      try { prev(); } catch (e) { /* 原頁失敗不該拖垮互動圖 */ }
    }
    onConfluence();
  }

  SA.onRoute({ onConfluence: routeHandler });

  SA.cmx = {
    onConfluence: routeHandler,
    load: load,
    render: render,
    state: state,
    /* 供測試讀取：目前畫布的幾何與資料 */
    get geom() { return state.geom; },
  };
})(window);
