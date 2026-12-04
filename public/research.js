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
  var releaseTrap = null;

  function open(symbol) {
    var e = build();
    var wasHidden = e.wrap.hidden;
    if (wasHidden) {
      lastFocus = doc.activeElement;
    }
    e.wrap.hidden = false;
    /* 開啟時鎖住背景捲動，否則在手機上滑面板會連帶滑動背後的表格 */
    doc.body.classList.add('rs-locked');
    if (wasHidden) {
      if (releaseTrap) {
        try { releaseTrap(); } catch (err) { /* ignore */ }
        releaseTrap = null;
      }
      if (SA && typeof SA.trapFocus === 'function') {
        releaseTrap = SA.trapFocus(e.wrap, close);
      }
      e.close.focus();
    }
    return e;
  }

  function close() {
    if (!els) return;
    els.wrap.hidden = true;
    doc.body.classList.remove('rs-locked');
    /* 焦點還回去。不還的話，鍵盤使用者關閉後會落在 body，
       要重新 Tab 一輪才能回到剛才那一列。 */
    if (releaseTrap) {
      try { releaseTrap(); } catch (err) { /* 元素可能已被重繪移除 */ }
      releaseTrap = null;
      lastFocus = null;
    } else if (lastFocus && lastFocus.focus) {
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

    /*
     * 匯總放在逐份報告**之前**。
     *
     * 順序即論述：先給「這六份放在一起是什麼關係」，再給「每個人
     * 各自說了什麼」。反過來的話，使用者得先讀完六份才能判斷匯總
     * 是否忠於原文——實際上他會直接滑到結論，然後不回捲。
     * 先匯總、後逐份，才是「先看可信度，再點開驗證」。
     */
    if (body.consensus) parts.push(renderConsensus(body.consensus, body));

    if (body.research && body.research.length) {
      parts.push(renderRuns(body.research, body.consensus));
    }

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
        out.push('<' + lvl + ' class="rs-h-in">' + stripInline(h[2]) + '</' + lvl + '>');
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

  /* ==================== 匯總（跨份關係） ==================== */

  /**
   * 六份報告放在一起看，是什麼關係。
   *
   * ── 這一塊解決的問題──────────────────────────────────────
   *
   * 只有逐份報告時，使用者要自己回答三個問題：
   *   ① 這些人到底同不同意？（不是「幾個說多」）
   *   ② 有沒有誰的意見其實被我漏掉了？
   *   ③ 主 agent 的結論是從這些證據推出來的，還是它自己講的？
   *
   * 三個問題各自對應下面三塊：
   *   tally / lean  → ①（並且明確標示哪些人不算票）
   *   againstRole   → ②（逆著角色講的那幾位最有資訊量）
   *   answer/vsRules→ ③（結論與證據面、與圖形訊號的對照）
   *
   * ── 為什麼這一塊放在逐份報告**之前** ──────────────────────
   * 使用者的預設動線是「我看到一句結論 → 我想知道它有沒有根據」。
   * 若先給他六份報告，他得先讀完才敢看結論；實際上他會滑過去
   * 直接看結論，然後不回捲。先給匯總、再給逐份，順序才是
   * 「先看結論的可信度，再點開驗證」。
   */
  function renderConsensus(c, body) {
    if (!c || !c.ok) return '';

    var parts = [];

    /* ---- ① 傾向 ---- */
    /*
     * lean 有七種值，語氣差很多：
     *   bullish / bearish            —— 證據面一致（>= 2 份同向）
     *   bullish-weak / bearish-weak  —— 只有部分同向
     *   divided                      —— 證據面自己打起來
     *   undetermined                 —— 有報告但都讀不出方向
     *   no-evidence                  —— 根本沒有證據面研究
     * 全部都要有對應的顯示，不能只寫「偏多／偏空」然後把其餘四種
     * 塞進同一個樣式——那會讓「分歧」看起來像「偏多」。
     */
    var LEAN_CLS = {
      bullish: 'pos', 'bullish-weak': 'pos-weak',
      bearish: 'neg', 'bearish-weak': 'neg-weak',
      divided: 'div', undetermined: 'flat', 'no-evidence': 'flat',
    };
    /*
     * 用 hasOwnProperty 而不是 `LEAN_CLS[c.lean] || 'flat'`。
     *
     * lean 是從 JSON 來的（後端組的字串），理論上只會是上面七個值之一。
     * 但如果它哪天變成 'constructor' 或 '__proto__'，`obj[key]` 會沿著
     * 原型鏈取到 Object 的成員——不是安全漏洞（值會被 esc 成字串），
     * 而是一個 class="[object Object]" 的顯示錯誤，而且不會有任何錯誤訊息。
     * 一行 hasOwnProperty 就把這條路封住。
     */
    var LEAN_KEYS = { bullish: 1, 'bullish-weak': 1, bearish: 1, 'bearish-weak': 1,
      divided: 1, undetermined: 1, 'no-evidence': 1 };
    var leanCls = (LEAN_KEYS[c.lean] && LEAN_CLS[c.lean]) || 'flat';

    parts.push('<div class="rs-cons-head">'
      + '<span class="rs-cons-lean ' + esc(leanCls) + '">' + esc(leanLabel(c.lean)) + '</span>'
      + '<span class="rs-cons-lean-text">' + esc(c.leanText || '') + '</span>'
      + '</div>');

    /* ---- ② 分佈（三個互不混淆的數字）---- */
    /*
     * 為什麼要分成三塊而不是一行「3 多 2 空」：
     * 因為 advocate 的票**不該被算**。把 bull 的「偏多」與 technical 的
     * 「偏多」並排成「2 票」，等於把「刻意偏頗的角色扮演」升級成
     * 民意調查結果——那個數字會被當成共識強度的證據，而它什麼都不是。
     *
     * 所以三塊的語意分別是：
     *   證據面   —— 唯一可以當方向參考的計數
     *   對抗面   —— 只做展示，並在標題上寫明「不計入」
     *   未完成   —— 分母要誠實：失敗的不算意見，截斷的要標記
     */
    var t = c.tally || {};
    var ev = t.evidence || { bullish: 0, bearish: 0, neutral: 0, total: 0 };
    var adv = t.advocates || { bullish: 0, bearish: 0, neutral: 0, total: 0 };

    var tallyHtml = '<div class="rs-cons-tally">';

    tallyHtml += '<div class="rs-cons-col rs-cons-col-ev">'
      + '<div class="rs-cons-col-h">證據面'
      +   '<span class="rs-cons-col-n">' + esc(ev.total) + ' 份</span>'
      + '</div>'
      + (ev.total
        ? '<div class="rs-cons-counts">'
          + countChip('偏多', ev.bullish, 'pos')
          + countChip('偏空', ev.bearish, 'neg')
          + (ev.neutral ? countChip('未表態', ev.neutral, 'flat') : '')
          + '</div>'
        : '<p class="rs-cons-col-empty">沒有可用的證據面研究</p>')
      + '<p class="rs-cons-col-note">技術／基本面／消息。這三份才是方向參考。</p>'
      + '</div>';

    tallyHtml += '<div class="rs-cons-col rs-cons-col-adv">'
      + '<div class="rs-cons-col-h">對抗面'
      +   '<span class="rs-cons-col-n">' + esc(adv.total) + ' 份 · 不計入</span>'
      + '</div>'
      + (adv.total
        ? '<div class="rs-cons-counts">'
          + countChip('偏多', adv.bullish, 'pos')
          + countChip('偏空', adv.bearish, 'neg')
          + (adv.neutral ? countChip('未表態', adv.neutral, 'flat') : '')
          + '</div>'
        : '<p class="rs-cons-col-empty">—</p>')
      + '<p class="rs-cons-col-note">多方／空方是被指派的立場，'
      +   '把它們各算一票會製造出不存在的共識。</p>'
      + '</div>';

    /* 未完成：只有真的有失敗或截斷時才顯示這一欄。
       永遠顯示一個「0 份失敗」的欄位，會讓人以為失敗是常態。 */
    if (t.failed || t.partial) {
      tallyHtml += '<div class="rs-cons-col rs-cons-col-bad">'
        + '<div class="rs-cons-col-h">未完成</div>'
        + '<div class="rs-cons-counts">'
        + (t.failed ? '<span class="rs-cons-chip rs-cons-chip-bad">失敗 ' + esc(t.failed) + '</span>' : '')
        + (t.partial ? '<span class="rs-cons-chip rs-cons-chip-part">截斷 ' + esc(t.partial) + '</span>' : '')
        + '</div>'
        + '<p class="rs-cons-col-note">失敗的不算意見；截斷的只是半份報告。</p>'
        + '</div>';
    }

    tallyHtml += '</div>';
    parts.push(tallyHtml);

    /* ---- ③ 逆著角色講（最高資訊量）---- */
    var ar = c.againstRole || [];
    if (ar.length) {
      parts.push('<div class="rs-cons-against">'
        + '<h4 class="rs-cons-h4">逆著角色講</h4>'
        + '<ul class="rs-cons-against-list">'
        + ar.map(function (a) {
          return '<li><b>' + esc(a.label) + '</b>'
            + '（被指派為' + (a.priorSide === 'bullish' ? '多方' : '空方') + '）'
            + '的結論是<b>' + (a.actualSide === 'bullish' ? '偏多' : '偏空') + '</b>'
            + '——它自己承認了對立面。</li>';
        }).join('')
        + '</ul>'
        + '<p class="rs-cons-against-note">這是對抗結構逼出來的誠實揭露，'
        + '比對立方自己講的意見更有資訊量。</p>'
        + '</div>');
    }

    /* ---- ④ 分歧 ---- */
    /*
     * 只列「證據面之間」的相反，不列 bull vs bear。
     * 那個對立是設計出來的，不是發現——把它列成「分歧」會讓
     * 使用者以為系統抓到了矛盾，實際上那只是劇本。
     */
    var dg = c.disagreements || [];
    if (dg.length) {
      parts.push('<div class="rs-cons-diverge">'
        + '<h4 class="rs-cons-h4">證據面存在相反判讀（' + esc(dg.length) + ' 組）</h4>'
        + '<ul class="rs-cons-diverge-list">'
        + dg.map(function (d) {
          return '<li>' + esc(d.note) + '</li>';
        }).join('')
        + '</ul>'
        + '<p class="rs-cons-diverge-note">這不代表其中一方錯了，'
        + '代表這檔標的在不同面向上的事實互相拉扯。'
        + '分歧本身不是結論，是一個要繼續追問的地方。</p>'
        + '</div>');
    }

    /* ---- ⑤ 結論 vs 證據面 ---- */
    /*
     * 這是「最終結論如何整合」的答案落地處。
     *
     * 主 agent 的彙整是**一次權衡**，不是六份報告的交集。
     * 若它與證據面同向，使用者可以放心把結論當摘要看；
     * 若它與證據面反向，那是最該停下來確認的地方——
     * 可能彙整時納入了證據面以外的因素（例如風險面），
     * 也可能其中一邊讀錯了。系統不判斷是哪一種，只把落差攤開。
     */
    var ans = c.answer;
    if (ans && ans.side && ans.side !== 'neutral') {
      var relCls = ans.relation === 'diverge' ? 'warn'
        : (ans.relation === 'agree' ? 'ok' : 'flat');
      var relTxt = ans.relation === 'diverge' ? '與證據面相反'
        : (ans.relation === 'agree' ? '與證據面一致' : '與證據面無明確對應');
      parts.push('<div class="rs-cons-answer ' + esc(relCls) + '">'
        + '<h4 class="rs-cons-h4">彙整結論 <span class="rs-cons-rel">' + esc(relTxt) + '</span></h4>'
        + '<p class="rs-cons-answer-note">' + esc(ans.note || '') + '</p>'
        + '</div>');
    }

    /* ---- ⑥ 與圖形訊號的對照 ---- */
    var vr = c.vsRules;
    if (vr) {
      var B = { bullish: '偏多', bearish: '偏空', neutral: '中性' };
      /* 白名單查表（同上）：不讓 'constructor' 之類的鍵顯示成函式原始碼 */
      var ruleBiasTxt = Object.prototype.hasOwnProperty.call(B, vr.ruleBias)
        ? B[vr.ruleBias] : (vr.ruleBias || '—');
      var REL = {
        agree: { cls: 'ok', txt: '一致' },
        oppose: { cls: 'warn', txt: '相反' },
        conflicted: { cls: 'warn', txt: '內部已分歧' },
        independent: { cls: 'flat', txt: '無明確對應' },
      };
      /* 同 leanCls 的理由：走白名單，不讓原型鏈上的鍵決定樣式 */
      var r2 = (REL[vr.relation] && Object.prototype.hasOwnProperty.call(REL, vr.relation))
        ? REL[vr.relation] : REL.independent;
      parts.push('<div class="rs-cons-rules ' + esc(r2.cls) + '">'
        + '<h4 class="rs-cons-h4">與 K 線訊號的關係'
        + '<span class="rs-cons-rel">' + esc(r2.txt) + '</span></h4>'
        + '<p class="rs-cons-rules-line">'
        + '規則層判定 <b>' + esc(ruleBiasTxt) + '</b>'
        + '，研究員匯總 <b>' + esc(leanLabel(c.lean)) + '</b>'
        + '</p>'
        + '<p class="rs-cons-rules-note">' + esc(vr.note || '') + '</p>'
        + '</div>');
    }

    /* ---- ⑦ 怎麼讀這張表（擋住「投票」誤讀）---- */
    /*
     * 這一段是給人看的，不是裝飾。
     * 沒有它，整個版面會被讀成「3 票對 2 票 → 偏多」，
     * 而那正是這一層存在的理由：拒絕把角色扮演當民意。
     */
    var htr = c.howToRead || [];
    if (htr.length) {
      parts.push('<details class="rs-cons-how">'
        + '<summary>這張表怎麼讀（' + esc(htr.length) + ' 點）</summary>'
        + '<ul class="rs-cons-how-list">'
        + htr.map(function (h) { return '<li>' + inline(h) + '</li>'; }).join('')
        + '</ul>'
        + '</details>');
    }

    return '<div class="rs-block rs-consensus">'
      + '<h3 class="rs-h3">多智能體匯總'
      + '<span class="rs-h3-note">' + esc(consensusSub(c)) + '</span></h3>'
      + parts.join('')
      + '</div>';
  }

  /** 傾向的中文標籤。七種 lean 值各有一句，不可合併。 */
  function leanLabel(lean) {
    var M = {
      bullish: '證據面一致偏多',
      bearish: '證據面一致偏空',
      'bullish-weak': '部分偏多',
      'bearish-weak': '部分偏空',
      divided: '證據面分歧',
      undetermined: '無法判讀',
      'no-evidence': '沒有證據面研究',
    };
    return M[lean] || '無法判讀';
  }

  /** 標題右側的一句說明：讓人一眼知道有幾份進來了 */
  function consensusSub(c) {
    var t = c.tally || {};
    var ev = (t.evidence && t.evidence.total) || 0;
    var adv = (t.advocates && t.advocates.total) || 0;
    var n = ev + adv;
    return n + ' 份報告 · 僅 ' + ev + ' 份計入方向';
  }

  function countChip(label, n, cls) {
    if (!n) return '';
    return '<span class="rs-cons-chip rs-cons-chip-' + cls + '">'
      + esc(label) + ' <b>' + n + '</b></span>';
  }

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

  function renderRuns(runs, c) {
    /*
     * 從 consensus.members 建一張 agent → 角色定位 的表。
     *
     * ── 為什麼不讓前端自己維護一份角色定義 ────────────────────
     * 「誰是被指派立場、誰不給方向」這件事的**定義**在
     * lib/agents/consensus.js 的 STANCE_ROLE，而那支模組是 Node 端
     * 的 ES6 檔案——把它也載進瀏覽器，等於在一個全站 ES5 的前端裡
     * 多插 600 行 ES6，只為了拿三個字串。
     *
     * 更直接的作法：後端已經把 consensus.members 隨回應一起送來了，
     * 那就是**同一次執行**的角色資料，比前端的靜態表更權威
     * （它還帶著這一次的 againstRole 判定）。前端只做查表。
     *
     * 只有在拿不到 consensus 時（前後端版本不一致）才走第 3 個參數
     * 的降級判定——那時角色徽章仍應正確，因為它是定義，不是結果。
     */
    var byAgent = {};
    if (c && c.members) {
      for (var i = 0; i < c.members.length; i++) {
        byAgent[c.members[i].agent] = c.members[i];
      }
    }

    return '<div class="rs-block">'
      + '<h3 class="rs-h3">研究員 <span class="rs-h3-sub">' + runs.length + ' 位</span></h3>'
      + '<div class="rs-runs">'
      + runs.map(function (r) { return renderRun(r, byAgent[r.agent]); }).join('')
      + '</div>'
      + '</div>';
  }

  /*
   * ── 為什麼每一位研究員都要變成一張可展開的卡 ────────────────
   *
   * 原本這裡只印「名稱 ＋ 完成／失敗 ＋ 秒數」。那個版本在功能上
   * 沒有錯，但它讓「多智能體」變成一個**看不見的機制**：
   * 使用者看到六個名字跑完，卻看不到任何一個人的結論，
   * 於是只能相信下面那句 LLM 彙整——而那正是本專案一路在避免的模式。
   *
   * 現在每一張卡帶三層資訊，由外往內：
   *   ① 這一位負責什麼（角色）＋ 它讀出來的立場（stance）
   *   ② 前 160 字摘要（不展開也看得到重點）
   *   ③ 完整報告（展開才載入到畫面）
   *
   * ── 為什麼用 <details> 而不是自己寫展開邏輯 ────────────────
   * 原生 <details>/<summary> 免費提供鍵盤操作、螢幕閱讀器語意、
   * 以及「不加 JS 也能用」。自己寫一個 div + click 會漏掉前兩者，
   * 而這個專案已經有版面問題的歷史，不需要再加一個自製元件。
   *
   * 預設收起：六份完整報告全部展開會是幾萬字，把彙整結論擠到
   * 螢幕外——那等於把「先看結論、再驗證」倒過來變成「先看雜訊」。
   */
  function renderRun(r, member) {
    var st = STATUS[r.status] || { cn: r.status || '未知', cls: 'rs-st-part' };
    var calls = r.toolCalls || [];
    var okCount = calls.filter(function (c) { return c.ok; }).length;
    var stance = r.stance || {};
    var role = member || roleFallback(r.agent);

    /* ---- ① 角色徽章：這一位是「被指派立場」還是「提供證據」 ---- */
    /*
     * 這一格存在的唯一理由是防止誤讀。
     * 使用者看到「bull：偏多 / bear：偏空」時，若不標明它們是被指派的，
     * 會自然讀成「兩票對兩票」。加了這行才知道那兩個立場不是證據。
     */
    var roleTag = '';
    if (role.role === 'advocate') {
      roleTag = '<span class="rs-role rs-role-adv" title="'
        + esc('此研究員的職責是被指派一個立場並把它講到最強，立場本身不構成投票')
        + '">被指派立場</span>';
    } else if (role.stanceFree) {
      roleTag = '<span class="rs-role rs-role-free" title="'
        + esc('風險管理不給方向，只說明什麼情況下會虧') + '">不給方向</span>';
    } else {
      roleTag = '<span class="rs-role rs-role-ev">證據面</span>';
    }

    /* ---- ② 立場徽章 ---- */
    var sideTag = '';
    if (stance.side && stance.side !== 'neutral') {
      var isBull = stance.side === 'bullish';
      sideTag = '<span class="rs-stance ' + (isBull ? 'rs-stance-pos' : 'rs-stance-neg') + '">'
        + (isBull ? '偏多' : '偏空')
        + (Math.abs(stance.score) >= 3 ? '（明確）' : '')
        + '</span>';
    } else if (r.report) {
      sideTag = '<span class="rs-stance rs-stance-flat">未表態</span>';
    }

    /* ---- ③ 逆著角色講：整個對抗結構最有價值的產出 ---- */
    /*
     * bull 讀出「偏空」代表它找不到多方理由；
     * bear 讀出「偏多」代表空方自己認輸。
     * 這兩種情況要在卡片上直接講出來，不能只靠讀者自己比對
     * 「角色是多方論點、立場是偏空」——那個對照太隱晦。
     */
    var against = '';
    if (role.priorSide && stance.side && stance.side !== 'neutral'
        && stance.side !== role.priorSide) {
      against = '<span class="rs-against" title="'
        + esc('這一位被指派的方向與它自己讀出的結論相反——那是誠實揭露，比對立方的意見更有資訊量')
        + '">逆著角色講</span>';
    }

    var detail = '';
    if (r.tier) {
      detail += '<span class="rs-run-tier">' + (r.tier === 'deep' ? '深度' : '快速') + '</span>';
    }
    if (calls.length) {
      detail += '<p class="rs-run-tools">'
        + '工具呼叫 ' + calls.length + ' 次（成功 ' + okCount + '）'
        + (calls.some(function (c) { return !c.ok; })
          ? '：' + calls.filter(function (c) { return !c.ok; })
              .map(function (c) { return esc(c.name); }).join('、') + ' 失敗'
          : '')
        + '</p>';
    }
    if (r.error) detail += '<p class="rs-run-err">' + esc(errText(r.error)) + '</p>';

    /* ---- ④ 摘要與完整報告 ---- */
    var excerpt = stance.excerpt || '';
    var bodyHtml = '';
    if (r.report) {
      bodyHtml = '<details class="rs-run-more">'
        + '<summary>展開完整報告（' + r.report.length + ' 字）</summary>'
        + '<div class="rs-report rs-run-full">' + renderText(r.report) + '</div>'
        + '</details>';
    } else if (r.status !== 'completed') {
      /*
       * 沒有報告要說清楚是「失敗」而不是「沒東西可講」。
       * 靜默留白會讓使用者以為這一位查了但沒發現異常——
       * 那與「根本沒跑成功」是完全不同的兩件事。
       */
      bodyHtml = '<p class="rs-run-empty">這一位沒有產出報告。</p>';
    }

    return '<div class="rs-run">'
      + '<div class="rs-run-head">'
      +   '<span class="rs-run-label">' + esc(r.label || r.agent || '') + '</span>'
      +   roleTag
      +   sideTag
      +   against
      +   '<span class="rs-run-st ' + st.cls + '">' + esc(st.cn) + '</span>'
      +   (r.ms != null ? '<span class="rs-run-ms">' + fmt(r.ms / 1000, 1) + 's</span>' : '')
      + '</div>'
      + detail
      + (excerpt ? '<p class="rs-run-excerpt">' + esc(excerpt) + '</p>' : '')
      + bodyHtml
      + '</div>';
  }

  /**
   * 角色定位的**降級**判定。
   *
   * 正常路徑是讀 consensus.members（同一次執行的權威資料）。
   * 這裡只在後端沒送 consensus 時才用到——那種情況通常代表
   * 前端已更新而伺服器還沒（或反向），使用者仍應該看到正確的
   * 角色徽章，因為「誰被指派立場」是定義，不是執行結果。
   *
   * 三個欄位與 lib/agents/consensus.js 的 STANCE_ROLE 同義。
   * 刻意只列這三個 agent：其餘（technical/fundamental/news）的
   * 定位都是 evidence，靠預設值就對；把六個全抄一份反而製造
   * 「兩份定義要同步維護」的問題。
   */
  function roleFallback(agent) {
    if (agent === 'bull') return { role: 'advocate', priorSide: 'bullish', stanceFree: false };
    if (agent === 'bear') return { role: 'advocate', priorSide: 'bearish', stanceFree: false };
    if (agent === 'risk') return { role: 'evidence', priorSide: null, stanceFree: true };
    return { role: 'evidence', priorSide: null, stanceFree: false };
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
    var failed = runs.filter(function (r) { return r.status !== 'completed' && r.status !== 'capped'; });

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
    _makeDigest: makeDigest,
    _state: state,
  };

  global.SA = SA;
})(window);
