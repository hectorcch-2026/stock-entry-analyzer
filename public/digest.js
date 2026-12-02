/**
 * 今日擇要（Daily Digest）— 前端渲染
 * ================================================================
 *
 * 依賴：common.js（SA.api / SA.esc / SA.fmt…）、swr.js（SA.swr）。
 * 不依賴 app.js 的內部函式，也不依賴 screen.js 的 state。
 *
 * ── 它要解決什麼問題 ─────────────────────────────────────────
 *
 * 選股頁原本的動線是：進頁 → 看表格。表格有 20–60 列、13 個欄位，
 * 使用者得自己從裡面讀出「今天大盤怎樣、剩幾檔、哪幾檔最值得看」。
 *
 * 那件事對熟悉的人不難，但它每次都要重做一次，而且**做錯的代價很高**：
 * 大盤轉空時，一張漂亮的表格會讓人照樣進場。
 *
 * digest 把「先看結論、再看細節」變成一頁的預設順序：
 *   ① 大盤燈號（要不要開新倉）
 *   ② 漏斗（為什麼只剩這幾檔）
 *   ③ 精選名單（哪幾檔）
 *   ④ 三組重點（安全邊際／量能確認／追高警示）
 *
 * ── 為什麼要獨立一支，不塞進 screen.js ──────────────────────
 *
 * screen.js 已經 2000+ 行，而且它的表格渲染與 digest 的資料來源
 * 雖然都是 /api/picks，但**語意不同**：
 *   screen.js  renderResult(rows)  → 呈現「使用者自己跑的篩選」
 *   digest.js  render(digest)      → 呈現「今天這一輪的結論」
 *
 * 混在一起的話，使用者自己改條件重跑篩選時，會不確定上方那塊摘要
 * 到底是「今天的」還是「我剛跑的」。分開之後界線很清楚：
 * digest 只認 /api/picks（每日快照），即時篩選不碰它。
 *
 * ── 秒開快取（SWR）的角色 ───────────────────────────────────
 *
 * /api/picks 在冷啟動時要等 Render 喚醒（20–30 秒），而 digest 正是
 * 「一進頁就該看到」的東西。所以：
 *   1. 先用 localStorage 裡的上一份 digest 立刻畫出來（標明「幾分鐘前」）
 *   2. 背景打 /api/picks，新的到了再換上去
 * 這是 SA.swr 既有的語意，這裡只是接上去。
 *
 * TTL 定 12 小時：每日清單一天只更新一次，12 小時內幾乎不會過期；
 * 超過就標成 stale（仍然顯示，但明講「這是 N 小時前的」）。
 */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var esc = SA.esc;

  /* ==================== 參數 ==================== */

  /**
   * SWR 的 key。
   *
   * 為什麼要用 SA.swr.key() 而不是自己拼字串：
   *   swr.js 內部對 key 有大小寫正規化（toUpperCase），自己拼的話
   *   一處寫 'picks:latest'、另一處寫 'picks:LATEST'，就會變成兩份快取，
   *   而且兩份都各自「有效」，症狀是資料偶爾退回舊的。
   */
  var CACHE_KEY = (window.SA && SA.swr && SA.swr.key)
    ? SA.swr.key('picks', 'latest')
    : 'picks:LATEST';

  /** 12 小時。每日清單一天一份，超過就是「上一輪的」。 */
  var TTL_MS = 12 * 60 * 60 * 1000;

  /**
   * 「今日新進」「動能升溫」的判定基準。
   *
   * 這兩個標記需要**上一份** digest 才能算，所以 render() 有兩種模式：
   *   有 prev → 比對後標記
   *   沒有 prev（第一次載入、或使用者清了快取）→ 全部不標
   * 不標不是失敗，是「無從比較」。硬把全部標成「新進」比不標更糟。
   */
  var prevDigest = null;

  /** 目前畫在畫面上的 digest（避免重複重繪） */
  var current = null;

  /* ==================== 格式化小工具 ==================== */

  /** 數字或「—」。digest 的數字很多是可為 null 的。 */
  function n(v, d) {
    if (v == null || !isFinite(v)) return '—';
    return d == null ? String(Math.round(Number(v))) : Number(v).toFixed(d);
  }

  /** 帶正負號的百分比。距底距離用，例如「+12.8%」。 */
  function signedPct(v, d) {
    if (v == null || !isFinite(v)) return '—';
    var x = Number(v);
    return (x > 0 ? '+' : '') + x.toFixed(d == null ? 1 : d) + '%';
  }

  /**
   * 距底距離的顏色。
   *
   * 這裡刻意**不用** clsOf（pos/neg）：在台美股慣例裡 pos=紅=漲，
   * 但「離底部很遠」在見底策略裡是**壞事**（追高），不是好事。
   * 若沿用 pos，畫面上會出現「+24% 顯示成紅色（看起來很強）」，
   * 而它其實是警示。所以另立一組語意色階。
   */
  function aboveClass(v) {
    if (v == null || !isFinite(v)) return 'dg-na';
    if (v <= 5) return 'dg-near';     /* 貼底：機會區 */
    if (v <= 12) return 'dg-ok';      /* 安全邊際內 */
    if (v <= 20) return 'dg-far';     /* 偏遠 */
    return 'dg-hot';                  /* 追高 */
  }

  /** 燈號 → CSS 類名 */
  function regimeClass(level) {
    if (level === 'UPTREND') return 'dg-up';
    if (level === 'PRESSURE') return 'dg-pressure';
    if (level === 'CORRECTION') return 'dg-correction';
    return 'dg-unknown';
  }

  /* ==================== 主渲染 ==================== */

  /**
   * 把 digest 畫到 #daily-digest。
   *
   * @param {object} d      /api/picks 的 digest 欄位
   * @param {object} [opt]  { cachedAt:number, stale:boolean, fromCache:boolean }
   */
  function render(d, opt) {
    var box = $('daily-digest');
    if (!box) return;

    if (!d) {
      box.hidden = true;
      box.innerHTML = '';
      current = null;
      return;
    }

    current = d;
    var o = opt || {};
    var html = [];

    /* ---------- 抬頭：日期 + 快取狀態 ---------- */
    html.push('<div class="dg-head">');
    html.push('<div class="dg-head-l">');
    html.push('<span class="dg-title">今日擇要</span>');
    if (d.scanDate) {
      html.push('<span class="dg-date">' + esc(d.scanDate) + '</span>');
    }
    html.push('</div>');
    html.push('<div class="dg-head-r">');
    if (o.fromCache) {
      /*
       * 快取狀態必須說明「這是幾分鐘前的」。
       * 只寫「快取」使用者會以為資料壞了；寫出時間他才會判斷
       * 「30 秒前抓的，那還算新」。
       */
      html.push('<span class="dg-cache' + (o.stale ? ' is-stale' : '') + '">'
        + (o.stale ? '⚠️ 快取（' + ageText(o.cachedAt) + '）' : '⚡ 快取（' + ageText(o.cachedAt) + '）')
        + '</span>');
    }
    html.push('<button type="button" class="dg-refresh" id="dgRefresh" title="重新載入今日清單">↻</button>');
    html.push('</div>');
    html.push('</div>');

    /* ---------- 紅燈警示橫幅 ---------- */
    /*
     * 為什麼要「多一個橫幅」，既然下面已經有燈號：
     *
     * 燈號是一顆小圓點＋三行字，它在視覺上是「資訊」。
     * 但大盤轉空時需要的不是資訊，是**中斷**——使用者必須在
     * 看名單之前就知道「今天不該開新倉」。
     *
     * 這也是唯一會蓋掉「操作建議」的地方：紅燈時建議固定為
     * 「僅限觀察」，不採用 digest.regime.advice（那個欄位在紅燈時
     * 本來就是同一句話，但前端不該假設後端文案永遠如此——
     * 風控的話由前端說，才不會因為後端改字而讓警示消失）。
     */
    if (d.regime && d.regime.level === 'CORRECTION') {
      html.push('<div class="dg-alert" role="alert">');
      html.push('<span class="dg-alert-ico" aria-hidden="true">🛑</span>');
      html.push('<div class="dg-alert-body">');
      html.push('<strong>大盤處於修正階段 — 僅限觀察（大盤空頭保護）</strong>');
      html.push('<p>今日名單僅供追蹤，不建議開新倉。若已有持倉，請依既定減碼規則處理。</p>');
      html.push('</div>');
      html.push('</div>');
    }

    /* ---------- 大盤燈號 ---------- */
    html.push(renderRegime(d.regime, d));

    /* ---------- 漏斗 ---------- */
    html.push(renderFunnel(d.funnel));

    /* ---------- 精選名單 ---------- */
    html.push(renderTop(d));

    /* ---------- 三組重點 ---------- */
    html.push(renderHighlights(d.highlights));

    box.innerHTML = html.join('');
    box.hidden = false;

    bindRefresh(box);
  }

  /** 大盤燈號區塊 */
  function renderRegime(rg, d) {
    if (!rg) return '';
    var out = [];
    var cls = regimeClass(rg.level);

    out.push('<div class="dg-regime ' + cls + '">');
    out.push('<div class="dg-regime-top">');
    out.push('<span class="dg-pill">' + esc(rg.levelLabel || rg.level || '—') + '</span>');

    /*
     * 三個數字並排：MA20 之上、MA50 之上、25 日派發日。
     *
     * 為什麼是這三個而不是更多：
     *   · MA20／MA50 是「當下狀態」（有多少股票還在多頭結構裡）
     *   · 派發日  是「過去 25 天的累積」（機構有沒有在出貨）
     * 前兩者看現狀，第三者看過程。三個都是 null 時整塊不顯示數字，
     * 只留燈號與說明——那代表資料不足，不是 0。
     */
    out.push('<div class="dg-metrics">');
    out.push(metricItem('站上 MA20', rg.pctAboveMA20, '%'));
    out.push(metricItem('站上 MA50', rg.pctAboveMA50, '%'));
    out.push(metricItem('25 日派發日', rg.spyDistDays25, ''));
    out.push('</div>');
    out.push('</div>');

    if (rg.reasons && rg.reasons.length) {
      out.push('<ul class="dg-reasons">');
      for (var i = 0; i < rg.reasons.length; i++) {
        out.push('<li>' + esc(rg.reasons[i]) + '</li>');
      }
      out.push('</ul>');
    }

    /*
     * 操作建議：紅燈時不採用後端文案，固定說「僅限觀察」。
     * （理由見 render() 裡紅燈橫幅的註解。）
     */
    var advice = rg.level === 'CORRECTION'
      ? '僅限觀察：不開新倉，既有持倉考慮減碼'
      : (rg.advice || null);
    if (advice) {
      out.push('<p class="dg-advice">' + esc(advice) + '</p>');
    }

    if (rg.reliable === false) {
      out.push('<p class="dg-caveat">⚠️ 樣本不足，此燈號僅供參考' + (rg.universeNote ? '（' + esc(rg.universeNote) + '）' : '') + '</p>');
    }

    out.push('</div>');
    return out.join('');
  }

  /** 單一數字指標。null 顯示「—」而非 0（本專案最高頻的回歸來源） */
  function metricItem(label, v, unit) {
    var val = (v == null || !isFinite(v)) ? '—' : (Math.round(Number(v) * 10) / 10) + unit;
    var dim = (v == null || !isFinite(v)) ? ' is-na' : '';
    return '<span class="dg-metric' + dim + '">'
      + '<i>' + esc(label) + '</i><b>' + esc(String(val)) + '</b></span>';
  }

  /** 漏斗區塊 */
  function renderFunnel(f) {
    if (!f || !f.stages || !f.stages.length) return '';
    var out = [];
    out.push('<div class="dg-funnel">');
    out.push('<div class="dg-sec-title">篩選漏斗');
    /*
     * 對不上時把整個漏斗標成 warn。
     *
     * 後端在 reconciled === false 時已經把中間層收掉了（只留母體與精選），
     * 前端再把標題染色，是為了讓使用者一眼看出「這張漏斗沒有逐關拆解」，
     * 而不是以為「中間那幾關是 0」。
     */
    if (f.reconciled === false) {
      out.push('<span class="dg-src is-warn">逐關拆解不可用</span>');
    }
    out.push('</div>');

    out.push('<div class="dg-stages">');
    for (var i = 0; i < f.stages.length; i++) {
      var s = f.stages[i];
      if (i > 0) out.push('<span class="dg-arrow" aria-hidden="true">›</span>');
      out.push('<span class="dg-stage">');
      out.push('<i>' + esc(s.label) + '</i>');
      out.push('<b>' + esc(String(s.count == null ? '—' : s.count)) + '</b>');
      /*
       * 百分比只在「有上一層」時顯示。
       * 母體那一層的 pctOfPrev 是 100，顯示出來只是廢話。
       */
      if (s.from && s.pctOfPrev != null) {
        out.push('<em>' + esc(String(s.pctOfPrev)) + '%</em>');
      }
      out.push('</span>');
    }
    out.push('</div>');

    /*
     * 被擋原因：這才是「為什麼只剩 N 檔」的直接答案。
     *
     * 順序刻意照 trough-quality.js 的判定順序（其他 → 太舊 → 階梯 → 收斂），
     * 因為那道流程是順序短路，使用者照這個順序讀才對得上漏斗的逐關收斂。
     */
    var b = f.blockedBy || {};
    var items = [];
    if (b.other) items.push('無見底信號 ' + b.other);
    if (b.staleTrough) items.push('見底已太舊 ' + b.staleTrough);
    if (b.trendLadder) items.push('未站上趨勢階梯 ' + b.trendLadder);
    if (b.notContracted) items.push('波動未收斂 ' + b.notContracted);

    if (items.length && f.reconciled !== false) {
      out.push('<p class="dg-blocked">被擋在門外：' + esc(items.join('　·　')) + '</p>');
    }

    if (f.note) {
      out.push('<p class="dg-caveat">' + esc(f.note) + '</p>');
    }

    out.push('</div>');
    return out.join('');
  }

  /** 精選名單 */
  function renderTop(d) {
    var list = d.topCandidates || [];
    if (!list.length) return '';

    var out = [];
    out.push('<div class="dg-top">');
    out.push('<div class="dg-sec-title">');
    out.push('精選 ' + list.length + ' 檔');
    /*
     * source 必須一直顯示。
     * 「見底品質精選」與「綜合評分（本輪無合格見底標的）」是兩件
     * 完全不同的事——後者是「反正排前八名」。使用者有權知道差別。
     */
    out.push('<span class="dg-src' + (d.source === 'trough-quality' ? '' : ' is-warn') + '">'
      + esc(d.sourceLabel || d.source || '') + '</span>');
    out.push('</div>');

    out.push('<div class="dg-cards">');
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      var tag = compareTag(c);
      out.push('<a class="dg-card" href="#/detail/' + encodeURIComponent(c.symbol) + '">');

      out.push('<div class="dg-card-top">');
      out.push('<b class="dg-sym">' + esc(c.symbol) + '</b>');
      if (c.troughScore != null) {
        out.push('<span class="dg-score" title="見底品質分數">' + esc(n(c.troughScore)) + '</span>');
      }
      out.push('</div>');

      if (c.name && c.name !== c.symbol) {
        out.push('<div class="dg-name">' + esc(c.name) + '</div>');
      }

      out.push('<div class="dg-card-mid">');
      /* 距底距離是本卡最重要的一個數字：它同時回答「安全」與「追高」 */
      out.push('<span class="dg-above ' + aboveClass(c.troughAbovePct) + '" title="現價高於底部">'
        + esc(signedPct(c.troughAbovePct)) + '</span>');
      if (c.troughStageLabel) {
        out.push('<span class="dg-stage-l">' + esc(c.troughStageLabel) + '</span>');
      }
      out.push('</div>');

      out.push('<div class="dg-card-bot">');
      if (c.troughBarsSince != null) {
        out.push('<span class="dg-bars" title="距見底幾根 K 線">距 ' + esc(n(c.troughBarsSince)) + ' 根</span>');
      }
      if (c.amp40 != null && c.amp10 != null) {
        /*
         * 振幅收斂：amp40 → amp10。
         * 寫成「38.4→13.0」而不是「收斂 34%」，因為絕對值有畫面，
         * 比例要換算。這是 digest 後端刻意給這兩個欄位的原因。
         */
        out.push('<span class="dg-amp" title="40 日振幅 → 10 日振幅">'
          + esc(n(c.amp40, 1)) + '→' + esc(n(c.amp10, 1)) + '</span>');
      }
      out.push('</div>');

      if (c.badges && c.badges.length) {
        out.push('<div class="dg-badges">');
        for (var k = 0; k < c.badges.length; k++) {
          out.push('<span class="dg-badge">' + esc(c.badges[k]) + '</span>');
        }
        out.push('</div>');
      }

      if (tag) out.push(tag);

      out.push('</a>');
    }
    out.push('</div>');
    out.push('</div>');
    return out.join('');
  }

  /**
   * 跨日變化標記。
   *
   * 規則（刻意保守）：
   *   🆕 今日新進 — 上一份名單裡完全沒有這檔
   *   🔥 動能升溫 — 上一份有，但這次見底分數上升 ≥ 3 分
   *
   * 為什麼門檻是 3 分而不是「上升就標」：
   *   troughScore 是加權後的整數級分數，1–2 分的變動在門檻邊緣
   *   非常常見（同一檔連續兩天差 1 分，多半是振幅小數點造成的）。
   *   若「上升就標」，畫面會有一半的卡片帶 🔥，標記就失去意義。
   *
   * 沒有 prevDigest 時一律不標 —— 那是「無從比較」，不是「沒有變化」。
   */
  function compareTag(c) {
    if (!prevDigest || !prevDigest.topCandidates) return '';
    var prev = null;
    for (var i = 0; i < prevDigest.topCandidates.length; i++) {
      if (prevDigest.topCandidates[i].symbol === c.symbol) { prev = prevDigest.topCandidates[i]; break; }
    }
    if (!prev) {
      return '<span class="dg-tag dg-tag-new">🆕 今日新進</span>';
    }
    if (c.troughScore != null && prev.troughScore != null
        && (c.troughScore - prev.troughScore) >= 3) {
      return '<span class="dg-tag dg-tag-up">🔥 動能升溫</span>';
    }
    return '';
  }

  /** 三組重點 */
  function renderHighlights(h) {
    if (!h) return '';
    var cnt = h.counts || {};
    var out = [];

    out.push('<div class="dg-hl">');

    /* ---- 安全邊際 ---- */
    var safe = h.safeMarginSymbols || [];
    if (safe.length || cnt.safeMargin) {
      out.push('<div class="dg-hl-block dg-hl-safe">');
      out.push('<div class="dg-hl-title">🛡️ 安全邊際（距底 ≤ 12%、10 日振幅 ≤ 10%）</div>');
      if (safe.length) {
        out.push('<div class="dg-chips">');
        for (var i = 0; i < safe.length; i++) {
          var s = safe[i];
          out.push('<a class="dg-chip" href="#/detail/' + encodeURIComponent(s.symbol) + '">'
            + esc(s.symbol)
            + '<em>' + esc(signedPct(s.troughAbovePct)) + '</em>'
            + '</a>');
        }
        out.push('</div>');
      } else {
        out.push('<p class="dg-hl-empty">今日無符合條件的標的</p>');
      }
      out.push('</div>');
    }

    /* ---- 量能確認 ---- */
    var vol = h.volumeConfirmedSymbols || [];
    if (vol.length || cnt.volumeConfirmed) {
      out.push('<div class="dg-hl-block dg-hl-vol">');
      out.push('<div class="dg-hl-title">📊 量能確認（放量表態／口袋支點）</div>');
      if (vol.length) {
        out.push('<div class="dg-chips">');
        for (var j = 0; j < vol.length; j++) {
          var v = vol[j];
          /*
           * kind 決定標籤文字。兩種訊號量的東西不同（對均量 vs 對賣壓峰值），
           * 混成一個「放量」會讓使用者以為是同一件事。
           */
          var kindText = v.kind === 'pocket_pivot' ? '口袋支點' : '放量';
          out.push('<a class="dg-chip" href="#/detail/' + encodeURIComponent(v.symbol) + '">'
            + esc(v.symbol)
            + '<em>' + esc(kindText) + '</em>'
            + '</a>');
        }
        out.push('</div>');
      } else {
        out.push('<p class="dg-hl-empty">今日無符合條件的標的</p>');
      }
      out.push('</div>');
    }

    /* ---- 追高警示 ---- */
    var hot = h.overextendedSymbols || [];
    if (hot.length || cnt.overextended) {
      out.push('<div class="dg-hl-block dg-hl-hot">');
      out.push('<div class="dg-hl-title">🔥 追高警示（距底 &gt; 20%）</div>');
      if (hot.length) {
        out.push('<div class="dg-chips">');
        for (var k = 0; k < hot.length; k++) {
          var o = hot[k];
          out.push('<a class="dg-chip is-hot" href="#/detail/' + encodeURIComponent(o.symbol) + '">'
            + esc(o.symbol)
            + '<em>' + esc(signedPct(o.troughAbovePct)) + '</em>'
            + '</a>');
        }
        out.push('</div>');
        out.push('<p class="dg-hl-note">已離開安全區，追高風險由使用者自行承擔</p>');
      } else {
        out.push('<p class="dg-hl-empty">今日無符合條件的標的</p>');
      }
      out.push('</div>');
    }

    /* ---- 板塊共振 ---- */
    var sec = h.topSectors || [];
    if (sec.length) {
      out.push('<div class="dg-hl-block dg-hl-sec">');
      out.push('<div class="dg-hl-title">🧩 板塊共振（合格家數 Top 3）</div>');
      out.push('<div class="dg-chips">');
      for (var m = 0; m < sec.length; m++) {
        var sc = sec[m];
        out.push('<span class="dg-chip is-plain">'
          + esc(sc.label || sc.sector || '—')
          + '<em>×' + esc(n(sc.count)) + (sc.avgScore != null ? ' · 均 ' + esc(n(sc.avgScore)) : '') + '</em>'
          + '</span>');
      }
      out.push('</div>');
      out.push('</div>');
    }

    out.push('</div>');
    return out.join('');
  }

  /** 「3 分鐘前」這種相對時間 */
  function ageText(at) {
    if (!at) return '未知時間';
    var ms = Date.now() - at;
    if (ms < 0) ms = 0;
    var min = Math.floor(ms / 60000);
    if (min < 1) return '剛剛';
    if (min < 60) return min + ' 分鐘前';
    var hr = Math.floor(min / 60);
    if (hr < 24) return hr + ' 小時前';
    return Math.floor(hr / 24) + ' 天前';
  }

  /* ==================== 載入流程 ==================== */

  /** 綁定重新整理鈕（每次重繪後重新綁，因為 innerHTML 會清掉舊節點） */
  function bindRefresh(box) {
    var btn = $('dgRefresh');
    if (!btn) return;
    btn.addEventListener('click', function () {
      btn.disabled = true;
      btn.classList.add('is-spin');
      load({ force: true });
      /* 至少轉 1.2 秒，避免「請求很快但看起來沒反應」 */
      setTimeout(function () {
        btn.disabled = false;
        btn.classList.remove('is-spin');
      }, 1200);
    });
  }

  /**
   * 載入並渲染。
   *
   * @param {object} [opt] { force:boolean }
   */
  function load(opt) {
    var o = opt || {};

    /*
     * ── 第一步：先畫快取，不等網路 ──────────────────────────
     *
     * 這是整個模組存在的理由之一。Render 免費方案冷啟動要 20–30 秒，
     * 而使用者一進選股頁就該看到「今天大盤怎樣」。
     *
     * 只有 force（使用者按了重新整理）時才跳過這一步——
     * 他已經明確表示「我要最新的」，那就直接等。
     */
    if (!o.force && window.SA && SA.swr) {
      var cached = SA.swr.get(CACHE_KEY, TTL_MS);
      if (cached && cached.data && cached.data.digest) {
        /*
         * 用快取裡的 digest 當「上一份」來算跨日標記。
         * 這樣即使完全離線，🆕/🔥 這些標記仍然正確。
         */
        prevDigest = cached.data.prevDigest || null;
        render(cached.data.digest, {
          fromCache: true,
          cachedAt: cached.at,
          stale: cached.stale,
        });
      }
    }

    /* ── 第二步：背景拿最新的 ──────────────────────────────── */
    var path = o.force ? '/api/picks?run=1' : '/api/picks';

    return SA.api(path)
      .then(function (res) {
        var d = res && res.digest;
        if (!d) {
          /*
           * digest 為 null：後端算失敗，或快照太舊沒有 stats。
           * 這種情況**不清空畫面**——若剛才已經用快取畫出來了，
           * 留著舊的比留白好；但要在畫面上說明。
           *
           * 只有在完全沒有東西可顯示時才隱藏整個區塊。
           */
          if (!current) {
            var box = $('daily-digest');
            if (box) box.hidden = true;
          }
          return;
        }

        /*
         * 存快取時把「上一個 digest」一起存進去。
         *
         * 為什麼要多存這一份：
         *   跨日標記（🆕/🔥）需要比較基準。若只存最新的，下一次
         *   載入時就沒有「上一份」可比，標記永遠不會出現。
         *   而把它存在快取裡（而非另一個 key）可以保證兩者同時
         *   寫入、同時失效，不會出現「有基準但沒有當次資料」的錯位。
         */
        var payload = {
          digest: d,
          prevDigest: current || null,
        };

        if (window.SA && SA.swr) {
          SA.swr.put(CACHE_KEY, payload, { key: res.key || null });
        }

        /* 這一份是「新的」，所以上一次的 current 成為新的 prevDigest */
        prevDigest = current || null;
        render(d, { fromCache: false });
      })
      .catch(function (err) {
        /*
         * 失敗時的行為：
         *   · 已經有畫面（快取或前一次成功）→ 保留，不清空
         *   · 完全沒有畫面 → 隱藏區塊，讓下面的表格區自己報錯
         *
         * 刻意不在這裡顯示錯誤卡片：/api/picks 的錯誤由 screen.js
         * 的正式錯誤區處理（那裡有重試、切換即時篩選等動作）。
         * 兩處都報同一件事只會讓畫面變吵。
         */
        if (!current) {
          var box = $('daily-digest');
          if (box) box.hidden = true;
        }
      });
  }

  /* ==================== 啟動 ==================== */

  /**
   * 為什麼不掛 SA.onRoute：
   *
   * onRoute 的 handlers 表是固定的（onPredict / onScreen / …），每個
   * 路由只能有一個處理函式。若掛 onScreen，就會**覆蓋** screen.js
   * 註冊的那個（SA.onRoute 是直接指派，不是陣列）。而 screen.js 在
   * index.html 裡排在 digest.js 之前載入，所以被覆蓋的是它 ——
   * 症狀會是「選股頁完全不初始化」，而且看起來跟 digest 無關。
   *
   * 因此改用獨立監聽。digest 是**全域摘要**，本來就不屬於任何單一
   * 路由：K 線預測頁也該看到大盤燈號。
   */

  /** 只在第一次進入時載入；之後由重新整理鈕手動更新 */
  var started = false;

  function boot() {
    if (started) return;
    started = true;
    load();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  /*
   * 離開再回來時不重新拉取 —— 每日清單一天只更新一次，
   * 每次切頁都打一次 /api/picks 只會讓 Render 醒著卻沒有新資料。
   * 快取（12 小時）已經處理了「隔天再來要更新」這件事。
   */

  /* ==================== 對外介面 ==================== */

  window.SA = window.SA || {};
  SA.digest = {
    load: load,
    render: render,
    /** 測試用：目前畫面上的 digest */
    current: function () { return current; },
    /** 測試用：清掉比較基準（模擬第一次載入） */
    resetPrev: function () { prevDigest = null; },
    CACHE_KEY: CACHE_KEY,
    TTL_MS: TTL_MS,
    /* 純函式外露，讓單元測試可以直接驗格式與標記規則 */
    _aboveClass: aboveClass,
    _regimeClass: regimeClass,
    _compareTag: compareTag,
  };
})();
