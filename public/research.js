/* ===================================================
   多智能體研究（單檔）— 前端
   ------------------------------------------------------------
   依賴：common.js（window.SA）。不依賴 app.js / screen.js 的內部函式。

   ── 為什麼是「覆蓋層」而不是新增一條路由 ────────────────────
   本專案已有既有測試把路由與檢視容器**釘死**：
     · tests/rrg-unit.cjs M7 斷言 <main> 內恰好有 4 個檢視容器的
       開／收共 8 個註解標記，且不得嵌套
     · tests/rename-and-move.cjs E3 要求每個 data-route 導航都必須
       對應到 showView() 真的處理過的容器
   新增第 5 個路由就必須同時改這兩支測試——那不是回歸，是測試
   跟不上產品；但在「引入新能力」這個任務裡改既有測試的約束條件
   是最不該做的事。

   覆蓋層（overlay）是一個獨立的 fixed 層，不參與 showView() 的
   顯示切換，因此**完全不影響任何既有路由契約**。它也更符合這個
   功能的本質：研究是「從某一行點進去、看完就關掉」的一次性動作，
   不是一個需要書籤、上一頁、獨立網址的頁面。關掉就回到原本的
   選股結果，連捲動位置都還在。

   ── 語言限制 ────────────────────────────────────────────────
   全檔 ES5（var / function / 不用箭頭函式、不用 let/const、
   不用 template literal），與全站既有前端一致。

   ── 紅漲綠跌 ────────────────────────────────────────────────
   漲跌一律沿用 --up（紅）／--down（綠）。但「研究員狀態」與
   「LLM 是否參與」**不**套用漲跌色：那兩個是「完成／失敗」，
   不是「漲／跌」；用紅綠表示會讓一份正常完成但結論偏空的研究，
   被讀成「系統出錯」。
   =================================================== */
(function (global) {
  'use strict';

  var SA = global.SA || {};
  var doc = global.document;

  function $(id) { return doc.getElementById(id); }
  function esc(s) { return (SA.esc || function (x) { return String(x == null ? '' : x); })(s); }
  function fmt(v, d) { return (SA.fmt || function (x) { return x; })(v, d); }

  /* ==================== 狀態 ==================== */

  var state = {
    symbol: null,
    busy: false,
    data: null,
    error: null,
    /* 上一次請求的參數。使用者在同一個標的上「再跑一次」時，
       要沿用同樣的 agents / dataCalls，而不是偷偷變回預設值。 */
    opts: { agents: 3, dataCalls: 4 },
    /* 進行中的請求序號。使用者連點兩列時，先回來的那個不能蓋掉
       後點的結果——這是這類非同步面板最常見的錯誤呈現。 */
    seq: 0,
  };

  /* ==================== DOM 建立（一次） ==================== */

  /*
   * 為什麼用 JS 建立而不是寫在 index.html：
   *   index.html 被多支測試以字串比對鎖定（div 配對計數、檢視容器
   *   標記、script 載入順序）。把一大段新 DOM 插進去，等於同時提高
   *   這些測試的風險，而它對「功能是否正確」沒有任何幫助。
   *   這裡只在第一次開啟時建立，之後只更新內容。
   */
  var els = null;

  function build() {
    if (els) return els;

    var wrap = doc.createElement('div');
    wrap.className = 'rs-overlay';
    wrap.id = 'rsOverlay';
    wrap.hidden = true;
    /* aria：這是一個模態對話框。role/aria-modal 讓螢幕閱讀器
       把焦點限制在面板內，而不是讀到背後那張 40 列的表格。 */
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.setAttribute('aria-labelledby', 'rsTitle');

    wrap.innerHTML =
        '<div class="rs-panel">'
      +   '<div class="rs-head">'
      +     '<div class="rs-head-main">'
      +       '<h2 class="rs-title" id="rsTitle">多智能體研究</h2>'
      +       '<p class="rs-sub" id="rsSub"></p>'
      +     '</div>'
      +     '<button type="button" class="rs-close" id="rsClose" aria-label="關閉研究面板">✕</button>'
      +   '</div>'
      +   '<div class="rs-body" id="rsBody"></div>'
      +   '<div class="rs-foot" id="rsFoot"></div>'
      + '</div>';

    doc.body.appendChild(wrap);

    els = {
      wrap: wrap,
      sub: $('rsSub'),
      body: $('rsBody'),
      foot: $('rsFoot'),
      close: $('rsClose'),
    };

    els.close.addEventListener('click', close);

    /* 點背景關閉：只在點到 wrap 本身（不是 panel 內部）時才關，
       否則在面板裡選字、點空白處都會把面板關掉。 */
    wrap.addEventListener('click', function (e) {
      if (e.target === wrap) close();
    });

    doc.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !wrap.hidden) { e.preventDefault(); close(); }
    });

    return els;
  }

  /* ==================== 開 / 關 ==================== */

  var lastFocus = null;

  function open(symbol) {
    var e = build();
    lastFocus = doc.activeElement;
    e.wrap.hidden = false;
    /* 開啟時鎖住背景捲動，否則在手機上滑面板會連帶滑動背後的表格 */
    doc.body.classList.add('rs-locked');
    e.close.focus();
    return e;
  }

  function close() {
    if (!els) return;
    els.wrap.hidden = true;
    doc.body.classList.remove('rs-locked');
    /* 焦點還回去。不還的話，鍵盤使用者關閉後會落在 body，
       要重新 Tab 一輪才能回到剛才那一列。 */
    if (lastFocus && lastFocus.focus) {
      try { lastFocus.focus(); } catch (err) { /* 元素可能已被重繪移除 */ }
      lastFocus = null;
    }
    /* 進行中的請求直接作廢：seq 一變，舊回應回來時就不會被採用。 */
    state.seq++;
    state.busy = false;
  }

  /* ==================== 主流程 ==================== */

  function research(symbol, opts) {
    if (!symbol) return;
    if (state.busy) return;

    var e = open(symbol);
    if (opts) state.opts = opts;

    state.symbol = symbol;
    state.busy = true;
    state.data = null;
    state.error = null;
    var mySeq = ++state.seq;

    e.sub.textContent = symbol;
    renderLoading(e, symbol);

    var qs = '?symbol=' + encodeURIComponent(symbol)
      + '&agents=' + state.opts.agents
      + '&dataCalls=' + state.opts.dataCalls;
    /* mode 只在明確指定時才帶。「重試」預設走 auto（讓伺服器自己
       決定用不用 LLM），「只看原始資料」才強制 rule。 */
    if (state.opts.mode) qs += '&mode=' + encodeURIComponent(state.opts.mode);

    SA.api('/api/research' + qs).then(function (body) {
      if (mySeq !== state.seq) return;   // 已被後來的請求或關閉取代
      state.busy = false;
      state.data = body;
      /* 存一份摘要給 K 線頁回讀（見檔尾 lastDigest 的說明） */
      lastDigest = makeDigest(symbol, body);
      renderResult(e, body);
      /* 通知 K 線頁：若它正開著，可以立刻更新那一區塊 */
      try {
        if (typeof SA.onResearchDone === 'function') SA.onResearchDone(lastDigest);
      } catch (err) { /* 監聽者出錯不該影響研究面板 */ }
    }).catch(function (err) {
      if (mySeq !== state.seq) return;
      state.busy = false;
      state.error = err;
      renderError(e, err, symbol);
    });
  }

  /* ==================== 載入中 ==================== */

  function renderLoading(e, symbol) {
    e.body.innerHTML =
        '<div class="rs-loading">'
      +   '<div class="rs-spinner" aria-hidden="true"></div>'
      +   '<p class="rs-loading-title">正在為 ' + esc(symbol) + ' 組織研究</p>'
      +   '<p class="rs-loading-note">'
      +     '研究員會各自查閱行情、財報與新聞，再由主 agent 彙整。'
      +     '這個過程通常需要 20–60 秒。'
      +   '</p>'
      +   '<p class="rs-loading-sub">'
      +     '外部請求有配額上限，因此一次只研究一個標的。'
      +   '</p>'
      + '</div>';
    e.foot.innerHTML = '';
  }

  /* ==================== 錯誤 ==================== */

  function renderError(e, err, symbol) {
    var code = (err && err.code) || '';
    var msg = (err && err.message) || '請求失敗';
    var hint = (err && err.hint) || '';

    /*
     * 設定錯誤（AGENT_CONFIG）要單獨說明。
     * 這是 agent 定義檔（.md）寫壞了，不是資料抓不到——使用者
     * 需要知道「去改檔案」而不是「稍後再試」。把兩者混成一句
     * 「載入失敗」會讓他一直重試一個永遠不會成功的請求。
     */
    var isConfig = code === 'AGENT_CONFIG';

    e.body.innerHTML =
        '<div class="rs-error">'
      +   '<p class="rs-error-title">' + (isConfig ? '研究員設定有誤' : '研究沒有完成') + '</p>'
      +   '<p class="rs-error-msg">' + esc(msg) + '</p>'
      +   (hint ? '<p class="rs-error-hint">' + esc(hint) + '</p>' : '')
      +   (isConfig
        ? '<p class="rs-error-hint">這是 lib/agents/defs/ 底下的定義檔問題，'
          + '修正後重新載入即可，不需要重啟服務。</p>'
        : '')
      + '</div>';

    e.foot.innerHTML = '';
    var again = doc.createElement('button');
    again.type = 'button';
    again.className = 'rs-btn rs-btn-primary';
    again.textContent = '重試 ' + symbol;
    again.addEventListener('click', function () {
      state.busy = false;
      research(symbol, state.opts);
    });
    var ruleBtn = doc.createElement('button');
    ruleBtn.type = 'button';
    ruleBtn.className = 'rs-btn';
    ruleBtn.textContent = '只看原始資料（不用 AI）';
    ruleBtn.addEventListener('click', function () {
      state.busy = false;
      research(symbol, { agents: state.opts.agents, dataCalls: state.opts.dataCalls, mode: 'rule' });
    });
    e.foot.appendChild(again);
    e.foot.appendChild(ruleBtn);
  }

  /* ==================== 結果 ==================== */

  function renderResult(e, body) {
    var isRule = body.mode === 'rule';
    var parts = [];

    /*
     * ── 第一塊一定是「這份東西是什麼」────────────────────────
     * mode 與 note 必須出現在最上面，不能放在頁尾。
     *
     * 理由：mode:'rule' 的回應是一個**沒有經過彙整**的資料集。
     * 如果使用者沒看到那行字，他會把 research[] 裡三段各自獨立的
     * 研究員觀察，讀成一份已經權衡過的結論——而那份權衡正是
     * LLM 的工作，它在 rule 模式下根本沒發生。
     */
    parts.push(renderMeta(body));

    if (body.quote) parts.push(renderQuote(body.quote));

    /*
     * 訊號區塊放在 quote 之後、結論之前。
     * 它是結論的前提：先看到「圖上畫了什麼」，才有辦法判斷
     * 下面那段結論是否合理。放在結論之後，讀者只會用它驗證結論，
     * 不會用它質疑結論。
     */
    if (body.signals) parts.push(renderSignals(body.signals));

    if (isRule) parts.push(renderRuleLayer(body));
    else if (body.answer) parts.push(renderAnswer(body));

    if (body.research && body.research.length) parts.push(renderRuns(body.research));

    parts.push(renderStats(body));

    e.body.innerHTML = parts.join('');

    renderFoot(e, body);
  }

  /* ---- 模式說明 ---- */

  function renderMeta(body) {
    var isRule = body.mode === 'rule';
    var ms = body.stats && body.stats.elapsedMs;

    var badge = isRule
      ? '<span class="rs-badge rs-badge-warn">未經彙整</span>'
      : '<span class="rs-badge rs-badge-ok">AI 已彙整</span>';

    return '<div class="rs-meta">'
      + badge
      + '<span class="rs-meta-text">' + esc(body.symbol || '') + '</span>'
      + (ms != null ? '<span class="rs-meta-time">耗時 ' + fmt(ms / 1000, 1) + ' 秒</span>' : '')
      + '</div>'
      + (body.note ? '<p class="rs-note">' + esc(body.note) + '</p>' : '');
  }

  /* ---- 報價摘要 ---- */

  /*
   * 每一列都是 [標籤, 已轉義的 HTML]。
   *
   * 刻意不在這裡再 esc()：漲跌那一列本來就是一段帶 <span> 的 HTML，
   * 再 esc 一次會把標籤印成字面文字（`<span class="pos">`）。
   * 責任分工是「呼叫端組 HTML 時自己 esc」，這個函式只負責排版。
   */
  function renderQuote(q) {
    if (!q) return '';
    var rows = [];

    rows.push(['現價', fmt(q.price, 2) + (q.currency ? ' ' + esc(q.currency) : '')]);

    if (q.changePct != null) {
      var cls = q.changePct > 0 ? 'pos' : q.changePct < 0 ? 'neg' : 'flat';
      rows.push(['漲跌', '<span class="' + cls + '">'
        + (q.changePct > 0 ? '+' : '') + fmt(q.changePct, 2) + '%</span>']);
    }
    if (q.trend) {
      if (q.trend.ma20 != null) rows.push(['MA20', fmt(q.trend.ma20, 2)]);
      if (q.trend.aboveMa20 != null) rows.push(['站上 MA20', q.trend.aboveMa20 ? '是' : '否']);
    }
    if (q.momentum) {
      if (q.momentum.rsi != null) rows.push(['RSI(14)', fmt(q.momentum.rsi, 1)]);
      if (q.momentum.rvol != null) rows.push(['相對量', fmt(q.momentum.rvol, 2)]);
    }
    if (q.volatility && q.volatility.atrPct != null) {
      rows.push(['ATR', fmt(q.volatility.atrPct, 1) + '%']);
    }
    if (q.location) {
      if (q.location.zoneStop != null) rows.push(['停損', fmt(q.location.zoneStop, 2)]);
      if (q.location.zoneTarget != null) rows.push(['目標', fmt(q.location.zoneTarget, 2)]);
    }

    if (!rows.length) return '';

    return '<div class="rs-block">'
      + '<h3 class="rs-h3">行情快照</h3>'
      + '<dl class="rs-kv">'
      + rows.map(function (r) {
        return '<div><dt>' + esc(r[0]) + '</dt><dd>' + r[1] + '</dd></div>';
      }).join('')
      + '</dl>'
      + '</div>';
  }

  /* ---- K 線訊號（研究員看到的同一份） ---- */

  /**
   * 為什麼這個區塊要放在「行情快照」之後、「研究結論」之前：
   *
   * 它是研究結論的**前提**。使用者要先知道「圖上畫了什麼」，
   * 才有辦法判斷下面那段結論是否合理。放在結論之後，就變成
   * 「先看答案再看證據」，讀者只會用它來驗證結論，不會用它來質疑結論。
   *
   * ── 為什麼要標明 from ────────────────────────────────────
   * signals.from 有兩個值：
   *   'agent:kline_signals' —— 研究員真的查了，這就是它看到的
   *   'rule:signal-bundle'  —— 沒跑 LLM，伺服器自己算的
   * 兩者的內容可能一致，但「研究員有沒有看過」是不同的事。
   * 若 AI 彙整結論與這裡的訊號矛盾，使用者需要知道該質疑哪一邊。
   * 不標明，就無從判斷。
   */
  function renderSignals(sig) {
    if (!sig) return '';

    var RISK_TXT = { high: '高', elevated: '偏高', none: '未特別升高' };
    var CONF_TXT = { high: '高', medium: '中', low: '低' };
    var toneCls = sig.bias === 'bearish' ? 'neg' : sig.bias === 'bullish' ? 'pos' : 'flat';

    var head = '<div class="rs-sig-head">'
      + '<span class="rs-sig-bias ' + toneCls + '">' + esc(sig.biasLabel || '—') + '</span>'
      + '<span class="rs-sig-meta">風險 <b>' + esc(RISK_TXT[sig.risk] || sig.risk || '—') + '</b></span>'
      + '<span class="rs-sig-meta">信心 <b>' + esc(CONF_TXT[sig.confidence] || sig.confidence || '—') + '</b></span>'
      + (sig.asOf && sig.asOf.date
        ? '<span class="rs-sig-meta">截至 ' + esc(sig.asOf.date) + '</span>' : '')
      + '</div>';

    /* ---- 觀察項 ---- */
    var obs = sig.observations || [];
    var list = '';
    if (obs.length) {
      list = '<ul class="rs-sig-list">'
        + obs.map(function (o) {
          var isPeak = o.kind === 'peak';
          /* 見頂一律用空色警示，多頭用紅（本專案紅漲綠跌） */
          var mark = isPeak
            ? '<span class="rs-sig-dot rs-sig-dot-peak">▼</span>'
            : '<span class="rs-sig-dot ' + (o.kind === 'trend' ? 'rs-sig-dot-up' : 'rs-sig-dot-dn') + '">▲</span>';
          var age = o.barsAgo == null ? '' : (o.barsAgo === 0 ? '當根'
            : o.barsAgo + ' 根前');
          var late = o.immediacy === 'late'
            ? '<span class="rs-sig-late">已回落一段</span>' : '';
          return '<li class="rs-sig-item">'
            + mark
            + '<span class="rs-sig-name">' + esc(o.label) + '</span>'
            + '<span class="rs-sig-when">' + esc(o.date || '') + (age ? ' · ' + esc(age) : '') + '</span>'
            + late
            + (o.detail ? '<div class="rs-sig-why">' + esc(o.detail) + '</div>' : '')
            + (isPeak && o.peakPrice != null
              ? '<div class="rs-sig-why">真頂 ' + esc(o.peakDate || '')
                + '，峰值 ' + fmt(o.peakPrice, 2)
                + (o.drawdownFromPeak != null
                  ? '，確認時已回落 ' + fmt(Math.abs(o.drawdownFromPeak) * 100, 1) + '%' : '')
                + '</div>'
              : '')
            + '</li>';
        }).join('')
        + '</ul>';
    } else {
      list = '<p class="rs-sig-empty">最近一個月內沒有趨勢或見頂訊號。'
        + '這不代表沒有風險，只代表規則沒有觸發。</p>';
    }

    /* ---- 衝突 ---- */
    var cf = sig.conflicts || [];
    var confBlock = '';
    if (cf.length) {
      confBlock = '<div class="rs-sig-conflicts">'
        + '<h4 class="rs-sig-h4">訊號衝突（共 ' + cf.length + ' 項）</h4>'
        + cf.map(function (c) {
          return '<div class="rs-sig-conflict">'
            + '<div class="rs-sig-conflict-sides">'
            + (c.sides || []).map(function (s, i) {
              return (i > 0 ? '<span class="rs-sig-vs">vs</span>' : '') + esc(s);
            }).join('')
            + '</div>'
            + '<div class="rs-sig-conflict-res"><b>系統判定：</b>' + esc(c.resolution || '') + '</div>'
            + (c.why ? '<div class="rs-sig-conflict-why">' + esc(c.why) + '</div>' : '')
            + '</div>';
        }).join('')
        + '</div>';
    }

    /* ---- 來源健康度 ---- */
    var src = sig.sources || {};
    var srcWarn = '';
    if ((src.trend && !src.trend.ok) || (src.peak && !src.peak.ok)) {
      srcWarn = '<p class="rs-sig-warn">部分訊號源無法計算：'
        + (src.trend && !src.trend.ok ? '趨勢（' + esc(src.trend.note || '資料不足') + '）' : '')
        + (src.peak && !src.peak.ok ? '見頂（' + esc(src.peak.note || '資料不足') + '）' : '')
        + '。方向判定可能只反映另一半。</p>';
    }

    return '<div class="rs-block rs-signals">'
      + '<h3 class="rs-h3">K 線訊號'
      + '<span class="rs-h3-note">'
      + (sig.from === 'agent:kline_signals' ? '研究員已查閱' : '系統計算（研究員未查）')
      + '</span></h3>'
      + head
      + list
      + confBlock
      + srcWarn
      + '<p class="rs-sig-foot">箭頭是「收盤確認」的判定，確認時通常已從高點回落。'
      + '正確用法是減碼、收緊停損或暫緩加碼，不是放空進場點。</p>'
      + '</div>';
  }

  /* ---- AI 彙整結論 ---- */

  function renderAnswer(body) {
    var text = String(body.answer || '');
    return '<div class="rs-block">'
      + '<h3 class="rs-h3">研究結論</h3>'
      + '<div class="rs-report">' + renderText(text) + '</div>'
      + '</div>';
  }

  /*
   * 把研究員寫的純文字排版成可讀的區塊。
   *
   * 只做四件事，且刻意只做四件事：
   *   1. 空行 → 分段
   *   2. 開頭的 - / * / · → 清單項
   *   3. # 標題 → <h4>/<h5>
   *   4. **粗體** → <strong>
   *
   * **不做連結、不做表格、不做程式碼區塊、不做斜體**。
   * 原因是這裡的輸入是不可信的模型輸出；任何把 markdown 轉成 HTML
   * 的動作都需要一個 parser，而一個寫錯的 parser 就是把模型輸出的
   * 原字串插進 innerHTML（等於 XSS）。
   * 標題與粗體是唯一值得做的兩類：它們承載**結構與重點**，
   * 而那是可讀性的前提；其餘都只是裝飾。
   */
  function renderText(text) {
    var lines = String(text).replace(/\r\n/g, '\n').split('\n');
    var out = [];
    var inList = false;

    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var trimmed = line.replace(/^\s+/, '');
      if (!trimmed) {
        if (inList) { out.push('</ul>'); inList = false; }
        continue;
      }

      /*
       * ── 標題 ──────────────────────────────────────────────
       * 研究員與主 agent 都會輸出 `## 結論` / `### 依據` 這種標題。
       * 若原樣當段落輸出，畫面上就是「## 結論」四個字——一個
       * 帶井號的段落。那不是排版問題，是**使用者會讀到不該看到的
       * 語法殘留**。
       *
       * 這裡只處理 # 到 ####，並轉成真正的 <h4>/<h5>。刻意不做的：
       * 粗體、連結、表格、程式碼區塊。理由同下——任何把 markdown
       * 轉成 HTML 的動作都需要 parser，而寫錯的 parser 就是 XSS。
       * 標題是唯一值得處理的一類，因為它承載**段落結構**，
       * 而結構是可讀性的前提。
       */
      var h = /^(#{1,6})\s+(.+)$/.exec(trimmed);
      if (h) {
        if (inList) { out.push('</ul>'); inList = false; }
        /* 層級壓到 h4/h5：面板本身已有 h2（標題）與 h3（區塊），
           模型用的 ## 不該在視覺上蓋過區塊標題。 */
        var lvl = h[1].length <= 2 ? 'h4' : 'h5';
        out.push('\u003c' + lvl + ' class="rs-h-in">' + esc(stripInline(h[2])) + '\u003c/' + lvl + '\u003e');
        continue;
      }

      var isItem = /^([-*·]|\d+[.)])\s+/.test(trimmed);
      if (isItem) {
        if (!inList) { out.push('<ul class="rs-list">'); inList = true; }
        out.push('<li>' + inline(trimmed.replace(/^([-*·]|\d+[.)])\s+/, '')) + '</li>');
      } else {
        if (inList) { out.push('</ul>'); inList = false; }
        out.push('<p>' + inline(trimmed) + '</p>');
      }
    }
    if (inList) out.push('</ul>');
    return out.join('');
  }

  /**
   * 行內格式：**粗體** → <strong>。
   *
   * 這是唯一允許的行內轉換，且做法是「先轉義、再只在已轉義的字串上
   * 插入有限標籤」——順序反了就是 XSS。模型很常用粗體標出結論，
   * 不處理的話畫面上會是一堆星號。
   *
   * 只支援 **粗體**，不支援 *斜體* / `程式碼` / [連結]()：
   * 支援越多，越接近「自己寫一個 markdown parser」，而那個 parser
   * 的每個邊界條件都是一個注入面。
   */
  function inline(text) {
    var s = esc(text);
    /* esc 之後 ** 仍是 **，所以可以安全地配對替換。
       [^] 用 [\s\S] 表達，避免跨行的貪婪匹配吃過頭。 */
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return s;
  }

  /** 標題內不處理粗體（標題本身就是粗的），但仍要轉義並移除星號 */
  function stripInline(text) {
    return esc(String(text).replace(/\*\*/g, ''));
  }

  /* ---- 規則層（LLM 未參與時的原始資料） ---- */

  function renderRuleLayer(body) {
    var rl = body.ruleLayer || {};
    return '<div class="rs-block rs-block-warn">'
      + '<h3 class="rs-h3">原始資料（未經彙整）</h3>'
      + '<p class="rs-rule-disc">' + esc(rl.disclaimer || 'LLM 未參與，以下為原始資料。') + '</p>'
      + (rl.quoteError
        ? '<p class="rs-rule-err">行情取得失敗：' + esc(rl.quoteError) + '</p>'
        : '')
      + '</div>';
  }

  /* ---- 研究員執行紀錄 ---- */

  /*
   * 為什麼要把研究員的執行狀態顯示給使用者：
   *   這是多智能體架構最容易被誤解的地方。一份 3 段結論看起來像是
   *   「3 個角度都查過了」，但如果其中一位因為上游逾時而失敗，
   *   那份結論其實只有 2 個角度。不顯示狀態，使用者永遠不會知道。
   */
  var STATUS = {
    completed: { cn: '完成', cls: 'rs-st-ok' },
    capped: { cn: '已截斷', cls: 'rs-st-part' },
    failed: { cn: '失敗', cls: 'rs-st-fail' },
  };

  /*
   * run.error 不是字串，是 `{kind, message}`。
   *
   * 直接 esc(r.error) 會把物件丟進 String()，於是畫面上出現
   * 「[object Object]」——一段看起來像程式錯誤、但其實是渲染錯誤的
   * 文字。這比不顯示還糟：使用者會以為後端壞了。
   *
   * 這裡優先取 message（人看得懂），沒有才退回 kind。
   */
  function errText(err) {
    if (err == null) return '';
    if (typeof err === 'string') return err;
    if (typeof err.message === 'string' && err.message) return err.message;
    if (typeof err.kind === 'string' && err.kind) return err.kind;
    try { return JSON.stringify(err); } catch (e) { return '未知錯誤'; }
  }

  function renderRuns(runs) {
    return '<div class="rs-block">'
      + '<h3 class="rs-h3">研究員 <span class="rs-h3-sub">' + runs.length + ' 位</span></h3>'
      + '<div class="rs-runs">'
      + runs.map(function (r) {
        var st = STATUS[r.status] || { cn: r.status || '未知', cls: 'rs-st-part' };
        var calls = r.toolCalls || [];
        var okCount = calls.filter(function (c) { return c.ok; }).length;

        var detail = '';
        if (calls.length) {
          detail = '<p class="rs-run-tools">'
            + '工具呼叫 ' + calls.length + ' 次（成功 ' + okCount + '）'
            + (calls.some(function (c) { return !c.ok; })
              ? '：' + calls.filter(function (c) { return !c.ok; })
                  .map(function (c) { return esc(c.name); }).join('、') + ' 失敗'
              : '')
            + '</p>';
        }
        if (r.error) detail += '<p class="rs-run-err">' + esc(errText(r.error)) + '</p>';

        return '<div class="rs-run">'
          + '<div class="rs-run-head">'
          +   '<span class="rs-run-label">' + esc(r.label || r.agent || '') + '</span>'
          +   '<span class="rs-run-st ' + st.cls + '">' + esc(st.cn) + '</span>'
          +   (r.ms != null ? '<span class="rs-run-ms">' + fmt(r.ms / 1000, 1) + 's</span>' : '')
          + '</div>'
          + detail
          + '</div>';
      }).join('')
      + '</div>'
      + '</div>';
  }

  /* ---- 統計 ---- */

  function renderStats(body) {
    var s = body.stats || {};
    var items = [];

    if (s.subagentsStarted != null) {
      items.push(['研究員', s.subagentsStarted + ' / ' + (s.subagentsLimit || '—')]);
    }
    if (s.dataCallsLimit != null) items.push(['資料呼叫上限', String(s.dataCallsLimit)]);
    if (s.llmUsage && s.llmUsage.total_tokens != null) {
      items.push(['Token', fmt(s.llmUsage.total_tokens, 0)]);
    }
    if (body.llm && body.llm.model) items.push(['模型', body.llm.model]);

    if (!items.length) return '';

    return '<div class="rs-block rs-block-stats">'
      + items.map(function (it) {
        return '<div class="rs-stat"><span class="rs-stat-k">' + esc(it[0])
          + '</span><span class="rs-stat-v">' + esc(it[1]) + '</span></div>';
      }).join('')
      + '</div>';
  }

  /* ---- 底部操作 ---- */

  function renderFoot(e, body) {
    e.foot.innerHTML = '';
    var symbol = body.symbol || state.symbol;

    var again = doc.createElement('button');
    again.type = 'button';
    again.className = 'rs-btn';
    again.textContent = '重新研究';
    again.addEventListener('click', function () {
      state.busy = false;
      research(symbol, state.opts);
    });

    var detail = doc.createElement('button');
    detail.type = 'button';
    detail.className = 'rs-btn';
    detail.textContent = '看完整技術分析 →';
    detail.addEventListener('click', function () {
      close();
      SA.navigate('#/detail/' + encodeURIComponent(symbol));
    });

    var closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'rs-btn rs-btn-primary';
    closeBtn.textContent = '關閉';
    closeBtn.addEventListener('click', close);

    e.foot.appendChild(again);
    e.foot.appendChild(detail);
    e.foot.appendChild(closeBtn);
  }

  /* ==================== 對外 ==================== */

  /**
   * 最近一次研究的摘要，供 K 線頁回讀。
   *
   * ── 為什麼要跨模組傳這一份 ────────────────────────────────
   * 使用者的實際動線是「看 K 線 → 覺得怪 → 按研究 → 讀完關掉 → 回到 K 線」。
   * 關掉的瞬間，那 60 秒得到的三個研究員結論就消失了，而 K 線頁完全
   * 不知道剛剛發生過一次研究。於是「研究結論」與「圖上訊號」永遠
   * 停在兩個互不相干的畫面裡，使用者得自己記住兩邊的話再去比對。
   *
   * 這裡只保留**摘要**（結論前幾行 + 有沒有失敗的研究員），
   * 不保留全文——全文在覆蓋層裡看得到，塞進 K 線頁只會擠壓圖表。
   *
   * 存哪裡：記憶體（模組層變數），不進 localStorage。
   *   理由：研究結果含 LLM 產生的內容，可能有幾千字；存本機
   *   會讓「關掉瀏覽器隔天再開還看到昨天的結論」變成常態，
   *   而那份結論是基於昨天的價格。記憶體版本在重新整理後消失，
   *   這才是正確的語意（研究是針對「當下」的一次性動作）。
   */
  var lastDigest = null;

  function makeDigest(symbol, body) {
    if (!body) return null;
    var answer = String(body.answer || '').trim();
    /*
     * 只取結論的前兩段。判斷依據：
     * 系統提示要求四段（結論／依據／風險／研究覆蓋），
     * 前兩段足以讓使用者想起「這份研究說了什麼」，
     * 而「依據」以後的內容需要完整上下文才有意義，
     * 截一半反而誤導。
     */
    var paras = answer.split(/\n\s*\n/).filter(function (p) { return p.trim(); });
    var lead = paras.slice(0, 2).join('\n\n');

    var runs = body.research || [];
    var failed = runs.filter(function (r) { return r.status !== 'ok'; });

    return {
      symbol: symbol,
      mode: body.mode || 'llm',
      /* rule 模式沒有 answer，退回用 note 讓使用者知道為什麼 */
      lead: lead || (body.mode === 'rule' ? '（未經彙整，僅原始資料）' : ''),
      questions: body.question || '',
      studiedAt: Date.now(),
      agents: runs.length,
      failed: failed.length,
      /* 有沒有查到訊號、訊號結論是什麼——這是 K 線頁要顯示的重點 */
      signals: body.signals ? {
        bias: body.signals.bias,
        biasLabel: body.signals.biasLabel,
        risk: body.signals.risk,
        conflicts: (body.signals.conflicts || []).length,
      } : null,
    };
  }

  SA.research = {
    open: research,
    close: close,
    /* K 線頁回讀用 */
    lastDigest: function () { return lastDigest; },
    /* 測試用 */
    _renderText: renderText,
    _state: state,
  };

  global.SA = SA;
})(window);
