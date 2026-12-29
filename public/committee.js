'use strict';

/**
 * AI 多空委員會（見頂／見底）— 前端
 * =====================================
 *
 * 這支檔案負責四件事：
 *   ① 視覺採集：把畫面上的 K 線 canvas 轉成 PNG base64
 *   ② 數據採集：把已載入的資料打包成 quant_context
 *   ③ UI 渲染：裁決徽章、雙欄對抗卡、Trigger/Invalidation
 *   ④ 圖表連動：把兩個價位畫回上方 K 線圖
 *
 * ── 為什麼要獨立一支，不併進 app.js ──────────────────────
 *
 * app.js 已經 5344 行。委員會是**完全自足的功能區塊**：它只依賴
 * app.js 暴露的幾個讀取介面（state、api），不反向被 app.js 依賴
 * （唯一例外是圖表要畫線，那是透過 window.SA.chartLines 註冊的，
 * 由 app.js 主動來讀）。
 *
 * 這種關係讓它可以獨立載入、獨立測試、獨立升版。併進 app.js
 * 只會讓那個檔案更難維護，而不會讓任何東西變簡單。
 *
 * ── 為什麼全部用 ES5 ─────────────────────────────────────
 *
 * 專案既有約定：前台零依賴、ES5（var/function，不用箭頭函式、
 * 不用 template literal、不用 let/const）。理由不是懷舊，是
 * 「不引入編譯步驟」——沒有 Babel，所以語法就必須是舊的。
 *
 * ── 為什麼要 captureChartBase64 而不是讓後端畫 ────────────
 *
 * 使用者在畫面上看到的是「他當下開的圖層組合」。若後端重畫一張，
 * 就會出現「我明明開了籌碼分佈，AI 卻沒提到」這種無法解釋的落差。
 *
 * 但後端也保留了自行重畫的能力（見 server.js 的 buildServerChart）：
 * 截圖失敗時（canvas 被 taint、瀏覽器不支援、或呼叫端根本沒有前端）
 * 功能仍然可用。兩條路徑都走得到。
 */
(function () {
  var SA = window.SA = window.SA || {};

  /* ============================================================
     常數
     ============================================================ */

  /**
   * 裁決 → 樣式。
   *
   * 顏色語意必須與全站一致（紅漲綠跌）：
   *   見頂警報 = 紅（風險）    見底機會 = 綠（機會）
   *   觀望     = 琥珀（不確定） 無優勢   = 灰
   *
   * 這裡**不用紅綠以外的自創色**，因為使用者已經被訓練成
   * 「紅=危險／綠=機會」。用紫色表示見頂會完全失去直覺。
   */
  var VERDICT_STYLE = {
    TOP_ALERT: { cls: 'top', icon: '⚠', label: '見頂警報' },
    BOTTOM_OPPORTUNITY: { cls: 'bottom', icon: '◎', label: '見底機會' },
    WATCH: { cls: 'watch', icon: '◐', label: '觀望' },
    NO_EDGE: { cls: 'edge', icon: '—', label: '無明顯優勢' },
  };

  var PHASE_STYLE = {
    LEFT_SIDE_ALERT: { cls: 'left', label: '左側警戒', sub: '結構未經價格確認' },
    RIGHT_SIDE_CONFIRMED: { cls: 'right', label: '右側確認', sub: '已由價格行為確認' },
    NONE: { cls: 'none', label: '未定位', sub: '無法判定階段' },
  };

  /* ============================================================
     狀態
     ============================================================ */

  var st = {
    symbol: null,
    loading: false,
    result: null,        // 最近一次結果（含 symbol 與 result）
    err: null,
    /** 圖表連動線：{ trigger, invalidation, symbol } */
    chartLines: null,
  };

  /* ============================================================
     工具
     ============================================================ */

  function $(id) { return (SA && SA.$ ? SA.$ : function (x) { return document.getElementById(x); })(id); }
  function esc(s) { return SA.esc(s); }

  function num(v, d) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    return n.toFixed(d == null ? 2 : d);
  }

  /**
   * 白名單查表（防原型鏈）。
   *
   * `MAP[key] || fallback` 在 key 為 'constructor' 時會取到函式，
   * 然後被當成物件用而炸掉。這在本專案其他地方已經踩過。
   */
  function pick(map, key, fallback) {
    var k = String(key || '');
    return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : fallback;
  }

  /** 現在這檔股票代碼（從頁面讀，避免與 app.js 的 state 耦合） */
  function currentSymbol() {
    var el = $('qSymbol');
    var s = el && el.textContent ? String(el.textContent).trim() : '';
    return s || st.symbol || null;
  }

  /* ============================================================
     ① 視覺採集
     ============================================================ */

  /**
   * 把 canvas 轉成 base64 PNG。
   *
   * ── 為什麼要重畫到離屏 canvas 放大 2 倍 ─────────────────
   *
   * 畫面上的 canvas 是 CSS 尺寸 × devicePixelRatio。在 Retina 上
   * 它是 2 倍，但在一般 Windows 螢幕上是 1 倍——同一張圖，模型
   * 看到的清晰度差一倍。而模型認不認得出均線，就取決於這個。
   *
   * 所以這裡不等比例放大，而是「確保輸出至少 1200px 寬」：
   *   · 原圖 1400px → 不放大（放大只會變模糊）
   *   · 原圖 700px  → 放大到 1400px（最近鄰，保住線條銳利度）
   *
   * ── 為什麼用 toDataURL 而不是 toBlob ────────────────────
   *
   * toBlob 是非同步 callback，而這個函式的呼叫端在觸發請求前
   * 需要同步拿到字串。toDataURL 是同步的，且 PNG 無損、沒有
   * 質量參數要調。圖只有 10–20KB，同步編碼不會卡頓。
   *
   * ── canvas 被 taint 怎麼辦 ──────────────────────────────
   *
   * 若 canvas 畫過跨域圖片（本專案沒有，但未來可能會），
   * toDataURL 會拋 SecurityError。這裡 catch 住並回 null，
   * 讓後端自己重畫——**不能讓整個功能因此掛掉**。
   *
   * @returns {string|null} 純 base64（不含 data: 前綴）
   */
  function captureChartBase64() {
    var cv = $('priceChart');
    if (!cv || !cv.width || !cv.height) return null;

    try {
      var minW = 1200;
      var scale = cv.width >= minW ? 1 : Math.min(3, minW / cv.width);
      if (scale === 1) {
        return stripDataUrl(cv.toDataURL('image/png'));
      }

      var outW = Math.round(cv.width * scale);
      var outH = Math.round(cv.height * scale);
      // 上限保護：超大 canvas 會讓 base64 爆掉後端 8MB 限額
      if (outW > 2400) { outW = 2400; outH = Math.round(cv.height * (2400 / cv.width)); }

      var off = document.createElement('canvas');
      off.width = outW;
      off.height = outH;
      var ctx = off.getContext('2d');
      if (!ctx) return stripDataUrl(cv.toDataURL('image/png'));
      // 白底：canvas 本身是透明的，模型看透明背景會誤判「空白區域」
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, outW, outH);
      ctx.imageSmoothingEnabled = false;   // 最近鄰，保住線條
      ctx.drawImage(cv, 0, 0, outW, outH);
      return stripDataUrl(off.toDataURL('image/png'));
    } catch (e) {
      /* SecurityError（tainted canvas）或行動端 canvas 記憶體不足。
         回 null 讓後端接手重畫——這比整個功能報錯好得多。 */
      return null;
    }
  }

  function stripDataUrl(s) {
    var t = String(s || '');
    var i = t.indexOf('base64,');
    if (i >= 0) t = t.slice(i + 7);
    return t.length > 500 ? t : null;
  }

  /* ============================================================
     ② 數據採集
     ============================================================ */

  /**
   * 從已載入的頁面資料打包 quant_context。
   *
   * ── 為什麼不從 /api/analyze 重抓 ────────────────────────
   *
   * 因為那要多花 3–8 秒，而這些資料**已經在畫面上**。
   * 重抓等於讓使用者多等一次，還可能因為兩次抓取之間價格變動
   * 而出現「圖上是 A、AI 引用的是 B」的不一致。
   *
   * ── 為什麼新聞要特別處理 ────────────────────────────────
   *
   * 新聞是**非同步載入的另一個區塊**，使用者可能還沒點開。
   * 這時不能傳空陣列就當「沒有新聞」——那是資訊缺口，不是中性。
   * 所以帶 `loaded` 旗標，讓模型知道「你沒有這部分資訊」，
   * 它就會在 note 說明，而不是默默當成「沒有負面新聞」。
   *
   * @returns {object|null}
   */
  function collectQuantContext() {
    var d = SA.state && SA.state.data ? SA.state.data : null;
    if (!d || !d.meta) return null;

    var snap = d.snapshot || {};
    var levels = d.levels || {};
    var price = Number(d.meta.price);

    /* --- 均線：value / distancePct / slopePct 三者都要 ---
       distancePct 若 analyzer 沒給，這裡自己算。
       「距現價多遠」是模型判斷乖離的關鍵，不能缺。 */
    var mas = [];
    var rawMas = Array.isArray(snap.mas) ? snap.mas : [];
    for (var i = 0; i < rawMas.length; i++) {
      var m = rawMas[i];
      var v = Number(m.value);
      var dist = Number(m.distancePct);
      if (!isFinite(dist) && isFinite(v) && v !== 0 && isFinite(price)) {
        dist = ((price - v) / v) * 100;
      }
      mas.push({
        period: m.period,
        label: m.label || ('MA' + m.period),
        value: isFinite(v) ? round2(v) : null,
        distancePct: isFinite(dist) ? round2(dist) : null,
        slopePct: isFinite(Number(m.slopePct)) ? round2(Number(m.slopePct)) : null,
      });
    }

    /* --- 支撐壓力 --- */
    var sup = mapLevels(levels.supports);
    var res = mapLevels(levels.resistances);

    /* --- 規則層訊號：直接用 app.js 已算好的快取 ---
       state.peaks / state.troughs 是前端 PeakCore/TroughCore 的結果，
       與圖上箭頭同一來源。若用後端 signal-bundle 另算一次，
       可能因為參數不同而與畫面不一致。 */
    var signals = buildSignalsFromState();

    /* --- FVG 缺口 --- */
    var fvg = buildFvgFromData(d);

    /* --- 新聞：從 research/news 模組的公開介面取 --- */
    var news = buildNewsContext();

    return {
      meta: {
        symbol: d.meta.symbol,
        name: d.meta.name || d.meta.shortName || null,
        price: isFinite(price) ? round2(price) : null,
        currency: d.meta.currency || null,
        changePercent: isFinite(Number(d.meta.changePercent)) ? round2(Number(d.meta.changePercent)) : null,
        dayHigh: isFinite(Number(d.meta.dayHigh)) ? round2(Number(d.meta.dayHigh)) : null,
        dayLow: isFinite(Number(d.meta.dayLow)) ? round2(Number(d.meta.dayLow)) : null,
        volume: isFinite(Number(d.meta.volume)) ? Number(d.meta.volume) : null,
      },
      snapshot: {
        rsi: isFinite(Number(snap.rsi)) ? round2(Number(snap.rsi)) : null,
        atr: isFinite(Number(snap.atr)) ? round2(Number(snap.atr)) : null,
        atrPct: isFinite(Number(snap.atrPct)) ? round2(Number(snap.atrPct)) : null,
        macd: isFinite(Number(snap.macd)) ? round2(Number(snap.macd)) : null,
      },
      mas: mas,
      supports: sup,
      resistances: res,
      signals: signals,
      fvg: fvg,
      news: news,
      regime: buildRegimeContext(),
    };
  }

  function round2(v) { return Math.round(Number(v) * 100) / 100; }

  function mapLevels(arr) {
    var out = [];
    if (!Array.isArray(arr)) return out;
    for (var i = 0; i < arr.length && out.length < 5; i++) {
      var v = Number(arr[i] && arr[i].price);
      if (!isFinite(v)) continue;
      out.push({ price: round2(v), touches: Number(arr[i].touches) || 0 });
    }
    return out;
  }

  /**
   * 從前端快取取見頂/見底訊號。
   *
   * state.peaks / state.troughs 是在 drawChart 前算好的，
   * 結構為 { ok, peaks: [...], troughs: [...] }。
   * 沒有（使用者沒開圖層）時回 0，而不是亂猜。
   */
  function buildSignalsFromState() {
    var s = SA.state || {};
    var peaks = (s.peaks && s.peaks.ok && Array.isArray(s.peaks.peaks)) ? s.peaks.peaks : [];
    var troughs = (s.troughs && s.troughs.ok && Array.isArray(s.troughs.troughs)) ? s.troughs.troughs : [];

    var lastP = peaks.length ? peaks[peaks.length - 1] : null;
    var lastT = troughs.length ? troughs[troughs.length - 1] : null;

    var bias = null;
    var risk = null;
    /* signal-bundle 的綜合判讀若已在 state，直接取；
       否則留 null（不要用前端的評分假裝成訊號）。 */
    if (s.signal && s.signal.winner) {
      bias = s.signal.bias && (s.signal.bias.side || s.signal.bias);
      risk = s.signal.risk && (s.signal.risk.level || s.signal.risk);
    }

    return {
      peakCount: peaks.length,
      troughCount: troughs.length,
      bias: (typeof bias === 'string') ? bias : null,
      risk: (typeof risk === 'string') ? risk : null,
      lastPeak: lastP ? {
        date: lastP.t || lastP.date || null,
        price: isFinite(Number(lastP.price)) ? round2(Number(lastP.price)) : null,
        stage: lastP.stage || null,
      } : null,
      lastTrough: lastT ? {
        date: lastT.t || lastT.date || null,
        price: isFinite(Number(lastT.price)) ? round2(Number(lastT.price)) : null,
        stage: lastT.stage || null,
      } : null,
    };
  }

  function buildFvgFromData(d) {
    var out = [];
    try {
      var adv = d.advancedTools && d.advancedTools.fvg;
      if (!adv) return out;
      var gaps = adv.gaps || adv.zones || [];
      if (!Array.isArray(gaps)) return out;
      for (var i = Math.max(0, gaps.length - 6); i < gaps.length; i++) {
        var g = gaps[i];
        var lo = Number(g.low != null ? g.low : g.bottom);
        var hi = Number(g.high != null ? g.high : g.top);
        if (!isFinite(lo) || !isFinite(hi)) continue;
        out.push({
          low: round2(Math.min(lo, hi)),
          high: round2(Math.max(lo, hi)),
          side: (g.side === 'bear' || g.type === 'bear') ? 'bear' : 'bull',
        });
      }
    } catch (e) { /* FVG 壞掉不影響主流程 */ }
    return out;
  }

  /**
   * 新聞上下文。
   *
   * 尋找順序（任一命中即可）：
   *   ① SA.news.lastSides()  ← 若 news-ai 模組有暴露
   *   ② window.__saNewsSides ← 舊版可能放在這裡
   *   ③ 直接讀 #panel-news 的 DOM（最後手段）
   *
   * ── 為什麼要有 DOM 這條退路 ─────────────────────────────
   *
   * 新聞區塊是多支既有檔案共同渲染的（news-ai.js / research.js），
   * 我沒有把握它們都暴露了可取用的資料結構。與其祈禱，
   * 不如接受「讀畫面上的文字」這個稍微髒但一定有效的做法。
   *
   * 且**必須標 loaded 旗標**：若什麼都找不到，那是「未載入」，
   * 不是「沒有新聞」。這兩件事對判斷的影響完全不同。
   */
  function newsPointText(x) {
    if (typeof x === 'string') return clip(x);
    if (x && typeof x === 'object') return clip(x.point || x.title || x.text || '');
    return '';
  }

  function mapNewsPoints(arr) {
    if (!Array.isArray(arr)) return [];
    var out = [];
    for (var i = 0; i < arr.length && out.length < 5; i++) {
      var t = newsPointText(arr[i]);
      if (t) out.push(t);
    }
    return out;
  }

  function buildNewsContext() {
    var out = { loaded: false, bull: [], bear: [], sentiment: null, focus: null };
    var metaSym = (SA.state && SA.state.data && SA.state.data.meta && SA.state.data.meta.symbol)
      ? String(SA.state.data.meta.symbol).toUpperCase()
      : null;
    var targetSym = metaSym || (currentSymbol() ? String(currentSymbol()).toUpperCase() : null);

    // ① 結構化來源：優先讀取 window.NewsAi.lastSides()（即使 #panel-news 隱藏也能取到）
    try {
      var s = null;
      if (window.NewsAi && typeof window.NewsAi.lastSides === 'function') {
        s = window.NewsAi.lastSides();
      } else if (SA.news && typeof SA.news.lastSides === 'function') {
        s = SA.news.lastSides();
      }
      if (s && (!targetSym || (s.symbol && String(s.symbol).toUpperCase() === targetSym))) {
        if (Array.isArray(s.bull) || Array.isArray(s.bear) || s.focus || s.sentiment) {
          return {
            loaded: true,
            bull: mapNewsPoints(s.bull),
            bear: mapNewsPoints(s.bear),
            sentiment: s.sentiment || null,
            focus: s.focus ? clip(s.focus) : null,
          };
        }
      }
    } catch (e) { /* 繼續試下一條路 */ }

    if (window.__saNewsSides && (Array.isArray(window.__saNewsSides.bull) || Array.isArray(window.__saNewsSides.bear))) {
      var w = window.__saNewsSides;
      if (!targetSym || !w.symbol || String(w.symbol).toUpperCase() === targetSym) {
        return {
          loaded: true,
          bull: mapNewsPoints(w.bull),
          bear: mapNewsPoints(w.bear),
          sentiment: w.sentiment || null,
          focus: w.focus ? clip(w.focus) : null,
        };
      }
    }

    // ② DOM 退路
    try {
      var panel = $('panel-news');
      if (panel && !panel.hidden) {
        var items = collectNewsTexts(panel);
        if (items.bull.length || items.bear.length) {
          out.loaded = true;
          out.bull = items.bull.slice(0, 5).map(clip);
          out.bear = items.bear.slice(0, 5).map(clip);
          out.focus = items.focus ? clip(items.focus) : null;
        }
      }
    } catch (e) { /* 保底：回未載入 */ }

    return out;
  }

  /**
   * 從新聞面板的 DOM 抽看多/看跌要點。
   *
   * 依 class 名稱判斷方向。本專案的新聞區塊用了 `bull` / `bear`
   * 這兩個語意明確的 class（見 public/research.js 的 rs-cons-* 與
   * news-ai 的樣式），因此這條路可行。
   *
   * 抽不到就回空——不猜。
   */
  function collectNewsTexts(root) {
    var bull = [];
    var bear = [];
    var focus = null;

    var nodes = root.querySelectorAll('[class*="bull"], [class*="bear"], [class*="catalyst"]');
    for (var i = 0; i < nodes.length && (bull.length < 8 || bear.length < 8); i++) {
      var el = nodes[i];
      var txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt.length < 6 || txt.length > 400) continue;
      var cls = String(el.className || '');
      if (/bull|positive|up/i.test(cls)) bull.push(txt);
      else if (/bear|negative|down/i.test(cls)) bear.push(txt);
      else if (/catalyst/i.test(cls) && !focus) focus = txt;
    }
    return { bull: bull, bear: bear, focus: focus };
  }

  function clip(s, n) {
    var t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    var max = n || 160;
    return t.length > max ? t.slice(0, max) + '…' : t;
  }

  /** 市場環境（若市場溫度計已載入） */
  function buildRegimeContext() {
    try {
      if (SA.regime && typeof SA.regime.current === 'function') {
        var r = SA.regime.current();
        if (r) {
          return {
            label: r.label || null,
            score: isFinite(Number(r.score)) ? Number(r.score) : null,
            factors: Array.isArray(r.factors) ? r.factors.slice(0, 4) : [],
          };
        }
      }
    } catch (e) { /* 沒有溫度計不影響委員會 */ }
    return null;
  }

  /* ============================================================
     ③ UI 渲染
     ============================================================ */

  function renderShell() {
    var box = $('cmBody');
    if (!box) return;
    box.innerHTML = '';
  }

  function renderLoading() {
    var box = $('cmBody');
    if (!box) return;
    box.innerHTML =
      '<div class="cm-loading" role="status" aria-live="polite">'
      + '<div class="cm-loading-spin" aria-hidden="true"></div>'
      + '<div class="cm-loading-text">'
      + '<b>多空雙智能體正在平行審圖中…</b>'
      + '<span>🐂 多頭結構獵人 與 🐻 空頭風險審計員 同時讀取 K 線圖與量化數據，'
      + '完成後交予首席風控總監裁決。首次約需 15–30 秒。</span>'
      + '</div></div>';
  }

  function renderError(msg, hint) {
    var box = $('cmBody');
    if (!box) return;
    box.innerHTML =
      '<div class="cm-error" role="alert">'
      + '<b>診斷未完成</b>'
      + '<p>' + esc(msg) + '</p>'
      + (hint ? '<p class="cm-error-hint">' + esc(hint) + '</p>' : '')
      + '</div>';
  }

  /**
   * 主渲染。
   *
   * 版面順序刻意是「結論 → 依據 → 可執行價位」：
   *   ① 裁決徽章 + 階段 + 信心
   *   ② 摘要（風控總監的話）
   *   ③ 左右雙欄對抗卡
   *   ④ 審計（戳破的論點）
   *   ⑤ Trigger / Invalidation + 畫線按鈕
   *
   * 為什麼結論要在最上面：使用者按了按鈕、等了 20 秒，第一個
   * 想知道的絕對是「所以到底該不該做」，不是「多頭怎麼想」。
   */
  function renderResult(res, meta) {
    var box = $('cmBody');
    if (!box) return;
    var r = res || {};
    var m = meta || {};

    var v = pick(VERDICT_STYLE, r.verdict && r.verdict.code, VERDICT_STYLE.WATCH);
    var p = pick(PHASE_STYLE, r.phase && r.phase.code, PHASE_STYLE.NONE);

    var html = [];

    /* ---- 降級警示 ---- */
    if (r.mode === 'rule' || r.degraded) {
      html.push('<div class="cm-degraded" role="status">'
        + '<b>⚠ 未經 AI 審議</b>'
        + '<span>' + esc(r.degradedReason || '模型暫時不可用') + '。'
        + '以下為規則層結論，不包含確認觸發價與證偽停損價。</span>'
        + '</div>');
    }

    /* ---- ① 裁決頭部 ---- */
    html.push('<div class="cm-head">');
    html.push('  <div class="cm-verdict ' + v.cls + '">');
    html.push('    <span class="cm-verdict-icon" aria-hidden="true">' + v.icon + '</span>');
    html.push('    <div class="cm-verdict-body">');
    html.push('      <span class="cm-verdict-label">' + esc(v.label) + '</span>');
    html.push('      <span class="cm-verdict-sub">'
      + esc(r.phase && r.phase.hint ? r.phase.hint : '') + '</span>');
    html.push('    </div>');
    html.push('  </div>');
    html.push('  <div class="cm-phase ' + p.cls + '">');
    html.push('    <span class="cm-phase-label">' + esc(p.label) + '</span>');
    html.push('    <span class="cm-phase-sub">' + esc(p.sub) + '</span>');
    html.push('  </div>');
    html.push('</div>');

    /* ---- 信心進度條 ---- */
    var conf = isFinite(Number(r.confidence)) ? Math.max(0, Math.min(100, Number(r.confidence))) : 0;
    var confCls = conf >= 65 ? 'high' : (conf >= 40 ? 'mid' : 'low');
    html.push('<div class="cm-conf">'
      + '<div class="cm-conf-top"><span>裁決信心</span>'
      + '<b>' + conf + '<small>/100</small></b></div>'
      + '<div class="cm-conf-bar" role="progressbar" aria-valuenow="' + conf
      + '" aria-valuemin="0" aria-valuemax="100" aria-label="裁決信心">'
      + '<span class="cm-conf-fill ' + confCls + '" style="width:' + conf + '%"></span>'
      + '</div></div>');

    /* ---- ② 摘要 ---- */
    if (r.summary) {
      html.push('<div class="cm-summary">'
        + '<div class="cm-summary-head">⚖️ 首席風控總監裁決</div>'
        + '<p>' + esc(r.summary) + '</p>'
        + (r.positionHint
          ? '<div class="cm-pos-hint"><b>倉位建議</b><span>' + esc(r.positionHint) + '</span></div>'
          : '')
        + (r.trimAdvice
          ? '<div class="cm-pos-hint"><b>減碼</b><span>' + esc(r.trimAdvice) + '</span></div>'
          : '')
        + '</div>');
    }

    /* ---- ③ 雙欄對抗 ---- */
    html.push('<div class="cm-versus">');
    html.push(renderSideCard(r.bull, 'bull'));
    html.push(renderSideCard(r.bear, 'bear'));
    html.push('</div>');

    /* ---- ④ 審計 ---- */
    var auditHtml = renderAudit(r);
    if (auditHtml) html.push(auditHtml);

    /* ---- ⑤ 價位 ---- */
    html.push(renderLevels(r, m));

    /* ---- ⑥ 免責 ---- */
    html.push('<p class="cm-disclaimer">'
      + '以上為多個 AI 角色基於技術面資料的對抗式分析，'
      + '<b>不是投資建議</b>。模型可能誤讀圖表或數據；'
      + '任何價位在使用前都應自行核對。'
      + '</p>');

    box.innerHTML = html.join('');

    bindLevelButtons(r);
  }

  /**
   * 單邊卡片。
   *
   * ── 為什麼分數要長條而不是只寫數字 ────────────────────
   *
   * 「多頭 34、空頭 62」這兩個數字要放在一起才看得出來誰佔上風。
   * 兩條等寬的長條並排，一眼就是「空頭比較長」——比讀兩個數字快。
   */
  function renderSideCard(side, which) {
    var s = side || {};
    var isBull = which === 'bull';
    var title = isBull ? '🐂 多頭結構獵人' : '🐻 空頭風險審計員';
    var cls = isBull ? 'bull' : 'bear';

    if (!s.ok) {
      return '<div class="cm-side ' + cls + ' is-failed">'
        + '<div class="cm-side-head"><span class="cm-side-title">' + title + '</span></div>'
        + '<div class="cm-side-fail">這一側未能完成分析'
        + (s.note ? '<br><small>' + esc(s.note) + '</small>' : '') + '</div>'
        + '</div>';
    }

    var score = isFinite(Number(s.score)) ? Math.max(0, Math.min(100, Number(s.score))) : 0;
    var html = [];
    html.push('<div class="cm-side ' + cls + '">');
    html.push('  <div class="cm-side-head">');
    html.push('    <span class="cm-side-title">' + title + '</span>');
    if (s.stage && s.stage !== 'NONE') {
      html.push('    <span class="cm-side-stage">' + esc(stageLabel(s.stage, which)) + '</span>');
    }
    html.push('  </div>');

    html.push('  <div class="cm-side-score">');
    html.push('    <div class="cm-side-score-top"><span>' + (isBull ? '看多結構強度' : '見頂風險強度')
      + '</span><b>' + score + '</b></div>');
    html.push('    <div class="cm-side-bar"><span style="width:' + score + '%"></span></div>');
    html.push('  </div>');

    if (s.caseText) {
      html.push('  <p class="cm-side-case">' + esc(s.caseText) + '</p>');
    }

    html.push(renderEvidenceList(s.visualEvidence, '視覺證據', isBull));
    html.push(renderEvidenceList(s.dataEvidence, '數據證據', isBull));

    /* 關鍵價位：多頭列支撐、空頭列壓力 */
    var keys = isBull ? s.keySupports : s.keyResistances;
    if (Array.isArray(keys) && keys.length) {
      html.push('<div class="cm-side-keys"><span>' + (isBull ? '關鍵支撐' : '關鍵壓力') + '</span>'
        + keys.slice(0, 4).map(function (k) { return '<b>' + num(k) + '</b>'; }).join('')
        + '</div>');
    }

    /*
     * 「弱點」一定要顯示。
     *
     * 這是對抗架構能讓人信任的關鍵：如果只顯示「我多有道理」，
     * 兩邊都很像對的，使用者就只能憑感覺選。強迫每一邊說出
     * 自己最脆弱的地方，才是誠實的研究。
     */
    if (s.weakness) {
      html.push('<div class="cm-side-weak"><b>最脆弱處</b><span>' + esc(s.weakness) + '</span></div>');
    }

    html.push('</div>');
    return html.join('');
  }

  function renderEvidenceList(list, label, isBull) {
    if (!Array.isArray(list) || !list.length) return '';
    var html = ['<div class="cm-ev"><div class="cm-ev-label">' + label + '</div><ul>'];
    for (var i = 0; i < list.length; i++) {
      var e = list[i];
      if (e.what) {
        html.push('<li><b>' + esc(e.what) + '</b>'
          + (e.where ? '<span class="cm-ev-where">' + esc(e.where) + '</span>' : '')
          + (e.why ? '<span class="cm-ev-why">' + esc(e.why) + '</span>' : '')
          + '</li>');
      } else if (e.metric) {
        html.push('<li><b>' + esc(e.metric) + '</b>'
          + (e.value ? '<span class="cm-ev-where">' + esc(e.value) + '</span>' : '')
          + (e.read ? '<span class="cm-ev-why">' + esc(e.read) + '</span>' : '')
          + '</li>');
      }
    }
    html.push('</ul></div>');
    return html.join('');
  }

  function stageLabel(code, which) {
    var MAP_BULL = {
      ACCUMULATION: '吸籌區', BOTTOMING: '築底中', EARLY_REVERSAL: '初轉強', NONE: '—',
      UNAVAILABLE: '未完成',
    };
    var MAP_BEAR = {
      DISTRIBUTION: '派發區', TOPPING: '做頭中', EARLY_WEAKNESS: '初轉弱', NONE: '—',
      UNAVAILABLE: '未完成',
    };
    return pick(which === 'bull' ? MAP_BULL : MAP_BEAR, code, code);
  }

  /**
   * 審計區塊：風控總監「戳破」了什麼。
   *
   * 這是整個功能最有價值的部分——它讓使用者看到 AI 不是
   * 兩邊都說好話，而是真的在互相攻擊。
   */
  function renderAudit(r) {
    var b = r.bullAudit || {};
    var s = r.bearAudit || {};
    var hasAny = (b.rejected && b.rejected.length) || (s.rejected && s.rejected.length)
      || r.blindSpot;
    if (!hasAny) return '';

    var html = ['<div class="cm-audit"><div class="cm-audit-head">🔍 風控總監的查證</div>'];

    var blocks = [
      { key: 'bull', label: '對多頭報告', data: b },
      { key: 'bear', label: '對空頭報告', data: s },
    ];
    for (var i = 0; i < blocks.length; i++) {
      var blk = blocks[i];
      var rej = (blk.data && blk.data.rejected) || [];
      var acc = (blk.data && blk.data.accepted) || [];
      if (!rej.length && !acc.length) continue;

      html.push('<div class="cm-audit-block ' + blk.key + '">');
      html.push('<div class="cm-audit-label">' + blk.label + '</div>');
      if (acc.length) {
        html.push('<div class="cm-audit-acc"><span>認可</span><ul>'
          + acc.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('')
          + '</ul></div>');
      }
      if (rej.length) {
        html.push('<div class="cm-audit-rej"><span>不成立</span><ul>'
          + rej.map(function (x) {
            return '<li><b>' + esc(x.claim) + '</b>'
              + (x.why ? '<span>' + esc(x.why) + '</span>' : '') + '</li>';
          }).join('')
          + '</ul></div>');
      }
      html.push('</div>');
    }

    if (r.blindSpot) {
      html.push('<div class="cm-audit-blind"><b>兩邊都漏掉的事</b><span>'
        + esc(r.blindSpot) + '</span></div>');
    }

    html.push('</div>');
    return html.join('');
  }

  /**
   * 價位區塊 + 畫線按鈕。
   *
   * ── 為什麼按鈕要 disabled 而不是隱藏 ────────────────────
   *
   * 沒有價位時若把按鈕藏起來，使用者不知道「這個功能存在但這次
   * 沒給價位」。留著按鈕但 disabled 並附說明，他會知道
   * 「AI 這次沒給，不是功能壞了」。
   */
  function renderLevels(r, meta) {
    var t = r.triggerPrice;
    var inv = r.invalidationPrice;
    if (t == null && inv == null) {
      return '<div class="cm-levels is-empty">'
        + '<div class="cm-levels-head">關鍵價位</div>'
        + '<p>本次未給出可執行的確認觸發價與證偽停損價'
        + (r.mode === 'rule' ? '（規則層無法判定價位，需 AI 審議）' : '')
        + '。沒有價位也是一種結論：代表目前沒有值得掛單的位置。</p>'
        + '</div>';
    }

    var price = Number(r.bull && r.bull.ok ? null : null);
    var cur = meta && meta.price != null ? Number(meta.price) : null;

    var html = ['<div class="cm-levels">'];
    html.push('<div class="cm-levels-head">關鍵價位'
      + (r.riskReward != null ? '<span class="cm-rr">R:R ' + num(r.riskReward) + '</span>' : '')
      + '</div>');
    html.push('<div class="cm-levels-grid">');

    html.push('<div class="cm-lv trigger">'
      + '<span class="cm-lv-tag">確認觸發（做多成立）</span>'
      + '<b>' + (t != null ? num(t) : '—') + '</b>'
      + (cur != null && t != null
        ? '<span class="cm-lv-dist">距現價 ' + pct((t - cur) / cur * 100) + '</span>'
        : '')
      + '</div>');

    html.push('<div class="cm-lv inval">'
      + '<span class="cm-lv-tag">證偽停損（論點失效）</span>'
      + '<b>' + (inv != null ? num(inv) : '—') + '</b>'
      + (cur != null && inv != null
        ? '<span class="cm-lv-dist">距現價 ' + pct((inv - cur) / cur * 100) + '</span>'
        : '')
      + '</div>');

    html.push('</div>');

    var canDraw = t != null || inv != null;
    html.push('<button type="button" class="btn btn-ghost cm-draw-btn" id="cmDrawBtn"'
      + (canDraw ? '' : ' disabled') + '>'
      + '📌 將這兩個價位畫入上方 K 線圖</button>');

    html.push('</div>');
    return html.join('');
  }

  function pct(v) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    return (n > 0 ? '+' : '') + n.toFixed(2) + '%';
  }

  /* ============================================================
     ④ 圖表連動
     ============================================================ */

  function bindLevelButtons(r) {
    var btn = $('cmDrawBtn');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var sym = currentSymbol();
      if (!sym) return;

      /* 已畫過 → 再按一次取消。這是可逆操作，比「畫上去就下不來」好。 */
      if (st.chartLines && st.chartLines.symbol === sym) {
        st.chartLines = null;
        btn.classList.remove('is-on');
        btn.textContent = '📌 將這兩個價位畫入上方 K 線圖';
      } else {
        st.chartLines = {
          symbol: sym,
          trigger: r.triggerPrice,
          invalidation: r.invalidationPrice,
        };
        btn.classList.add('is-on');
        btn.textContent = '✕ 移除圖上的裁決價位線';
      }
      /* 觸發重繪。app.js 的 drawChart 會去讀 window.SA.cm.chartLines()。 */
      if (typeof SA.redrawChart === 'function') SA.redrawChart();
      else if (typeof window.drawChart === 'function') window.drawChart();
    });
  }

  /**
   * 供 app.js 讀取的連動線。
   *
   * ── 為什麼用註冊而不是直接改 app.js 的 state ─────────────
   *
   * 若 app.js 直接依賴 `SA.cm`，那 app.js 不載入 committee.js
   * 就會炸（模組載入順序、快取舊檔、SW 版本沒更新都會遇到）。
   * 用一個可選的讀取函式，app.js 只要判斷「有這個函式就問它」，
   * 沒有就當作沒開——完全解耦。
   *
   * @returns {{trigger:number|null, invalidation:number|null}|null}
   */
  function chartLines() {
    if (!st.chartLines) return null;
    /* 代碼不符就回 null：從 NVDA 換到 AAPL 時，NVDA 的價位線
       絕對不能留在 AAPL 的圖上。這種「張冠李戴」是本專案
       在 researchDigest 那裡已經明確防過的問題。 */
    var cur = currentSymbol();
    if (cur && String(cur).toUpperCase() !== String(st.chartLines.symbol).toUpperCase()) {
      return null;
    }
    return st.chartLines;
  }

  /* ============================================================
     觸發診斷
     ============================================================ */

  function run(forceRefresh) {
    if (st.loading) return;
    var sym = currentSymbol();
    if (!sym) {
      renderError('尚未選擇標的', '請先在上方搜尋並載入一檔股票。');
      return;
    }

    var ctx = collectQuantContext();
    if (!ctx) {
      renderError('無法取得量化資料', '個股資料尚未載入完成，請稍候再試。');
      return;
    }

    st.loading = true;
    st.err = null;
    setBusy(true);
    renderLoading();

    var chart = captureChartBase64();

    fetch('/api/committee-diagnosis', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        symbol: sym,
        chart_base64: chart,
        quant_context: ctx,
        force_refresh: Boolean(forceRefresh),
      }),
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (body) {
        if (!res.ok || !body || body.ok === false) {
          var msg = (body && body.error && body.error.message) || ('請求失敗（HTTP ' + res.status + '）');
          var hint = body && body.error && body.error.hint;
          var err = new Error(msg);
          err.hint = hint;
          throw err;
        }
        return body;
      });
    }).then(function (body) {
      st.loading = false;
      setBusy(false);
      st.result = { symbol: sym, result: body.result };
      st.symbol = sym;
      /* 換了標的就把舊的畫線清掉，避免價位線殘留 */
      if (st.chartLines && st.chartLines.symbol !== sym) st.chartLines = null;
      renderResult(body.result, ctx.meta);
      renderMeta(body);
    }).catch(function (e) {
      st.loading = false;
      setBusy(false);
      renderError(e && e.message ? e.message : '網路請求失敗', e && e.hint);
    });
  }

  /** 顯示快取狀態 / 耗時 / 圖表來源 */
  function renderMeta(body) {
    var el = $('cmMeta');
    if (!el) return;

    var parts = [];
    if (body.cacheHit) {
      var age = Number(body.ageSec) || 0;
      parts.push('📦 當日快取（' + (age < 60 ? age + ' 秒前' : Math.round(age / 60) + ' 分鐘前') + '）');
    } else {
      parts.push('⏱ 本次運算 ' + ((Number(body.elapsedMs) || 0) / 1000).toFixed(1) + ' 秒');
    }
    if (body.chartSource === 'client') parts.push('🖼 使用你眼前這張圖');
    else if (body.chartSource === 'server') parts.push('🖼 後端重繪（截圖失敗）');
    else if (body.chartSource === 'none' || body.chartSource === 'failed') parts.push('⚠ 未附圖表');
    if (body.dateKey) parts.push('資料日 ' + body.dateKey);

    if (Array.isArray(body.warnings) && body.warnings.length) {
      parts.push('⚠ ' + body.warnings.length + ' 則修正');
    }

    el.textContent = parts.join('　·　');
    el.hidden = false;

    if (Array.isArray(body.warnings) && body.warnings.length) {
      el.title = body.warnings.join('\n');
    } else {
      el.removeAttribute('title');
    }
  }

  function setBusy(busy) {
    var btn = $('cmRun');
    if (!btn) return;
    btn.disabled = Boolean(busy);
    btn.classList.toggle('is-busy', Boolean(busy));
    var label = btn.querySelector('.btn-label');
    if (label) label.textContent = busy ? '診斷中…' : '啟動多模態委員會診斷';
  }

  /* ============================================================
     對外介面 + 初始化
     ============================================================ */

  SA.cm = {
    run: run,
    chartLines: chartLines,
    captureChartBase64: captureChartBase64,
    collectQuantContext: collectQuantContext,
    state: st,
  };

  function init() {
    var btn = $('cmRun');
    if (btn) {
      btn.addEventListener('click', function () { run(false); });
    }
    var researchBtn = $('cmOpenResearch');
    if (researchBtn) {
      researchBtn.addEventListener('click', function () {
        var sym = currentSymbol();
        if (!sym) {
          renderError('尚未選擇標的', '請先在上方搜尋並載入一檔股票。');
          return;
        }
        if (SA && SA.research && typeof SA.research.open === 'function') {
          SA.research.open(sym);
        }
      });
    }
    var refresh = $('cmRefresh');
    if (refresh) {
      /* force_refresh：使用者明確要求重跑，覆蓋當日快取。
         需要二次確認——這會真的花掉三次 LLM 呼叫。 */
      refresh.addEventListener('click', function () {
        if (!window.confirm('重新診斷會再次呼叫三個 AI 角色（約 15–30 秒，並消耗額度）。\n確定要重跑嗎？')) return;
        run(true);
      });
    }

    /* 換標的時清空結果。
       這是必要的：從 NVDA 換到 AAPL，畫面若還留著 NVDA 的裁決，
       使用者會把 NVDA 的結論讀成 AAPL 的。 */
    var lastSym = null;
    setInterval(function () {
      var cur = currentSymbol();
      if (!cur || cur === lastSym) return;
      lastSym = cur;
      if (st.result && st.result.symbol && st.result.symbol !== cur) {
        st.result = null;
        st.chartLines = null;
        renderShell();
        var meta = $('cmMeta');
        if (meta) { meta.hidden = true; meta.textContent = ''; }
      }
    }, 700);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
