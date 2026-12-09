/* ===================================================
   跳空突破 — 候選池前端
   依賴：common.js（window.SA）。獨立一支，不依賴 app.js / screen.js。

   ⚠ 命名消歧義（2026-12）：本頁過去叫「VCP 跳空突破 — 候選池」，
     現改名為「跳空突破 — 候選池」。它的門檻是跳空 + RVOL + CLV +
     BBW 分位，與 AI 選股型態欄的 v3.0「VCP」（波動收縮突破）是
     兩套不同策略。函式、路由與欄位名不變，只改顯示文字。

   為什麼要獨立一支而不是塞進 screen.js：
     screen 回答「依我的條件，哪幾檔值得看」——它有可調的篩選參數。
     跳空突破回答「今天市場上有哪些股票符合一個固定型態」——它沒有參數，
     4 條門檻是規格寫死的。兩者的心智模型完全不同：
     一個是「查詢」，一個是「掃描」。
     併在一起會讓使用者以為跳空突破的門檻可以像 AI 選股那樣調。

   ── 這個頁面最重要的設計約束 ────────────────────────────
   它不是買進訊號。所有文案都必須維持這個立場，包括：
     · 空清單時說「這是常態」，不是「今天沒機會」
     · 有候選時也不給「建議買進」的措辭
   一旦這裡開始出現「推薦」「目標價」這類字眼，這個模型就變質了。
   =================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var fmt = SA.fmt;
  var esc = SA.esc;

  /** 輪詢計時器。切頁時必須清掉，否則會在背景一直打 API */
  var pollTimer = null;

  var state = {
    loaded: false,       // 是否已取得過一份完整資料
    polling: false,      // 是否正在輪詢掃描進度
    data: null,          // 最後一次成功的完整回應
    hardDocs: null,      // 硬門檻說明（只需渲染一次）
    rankDocs: null,      // 排序說明
  };

  /* ==================== 格式化 ==================== */

  function pct(v, d) {
    if (v == null || !isFinite(v)) return '—';
    return fmt(v * 100, d == null ? 2 : d) + '%';
  }

  function num(v, d) {
    if (v == null || !isFinite(v)) return '—';
    return fmt(v, d == null ? 2 : d);
  }

  /** 排序分 0–100。null 有特殊意義：無法比較，不是墊底。 */
  function rankScore(v) {
    if (v == null || !isFinite(v)) return 'n/a';
    return fmt(v, 1);
  }

  function dur(ms) {
    if (ms == null || !isFinite(ms)) return '—';
    var s = ms / 1000;
    if (s < 60) return fmt(s, 1) + ' 秒';
    return fmt(Math.floor(s / 60), 0) + ' 分 ' + fmt(Math.round(s % 60), 0) + ' 秒';
  }

  /* ==================== 進度 ==================== */

  function showProgress(p) {
    var box = $('vcpProgress');
    if (!box) return;
    box.hidden = false;
    var done = (p && p.done) || 0;
    var total = (p && p.total) || 0;
    var pctv = total > 0 ? Math.round((done / total) * 100) : 0;
    $('vcpProgText').textContent = '正在掃描 ' + total + ' 檔（已完成 ' + done + '）';
    $('vcpProgPct').textContent = pctv + '%';
    var fill = $('vcpProgFill');
    if (fill) fill.style.width = pctv + '%';
  }

  function hideProgress() {
    var box = $('vcpProgress');
    if (box) box.hidden = true;
  }

  function setState(text, tone) {
    var el = $('vcpState');
    if (!el) return;
    el.textContent = text;
    el.className = 'vcp-st' + (tone ? ' vcp-st-' + tone : '');
  }

  function setBusy(on) {
    var btn = $('vcpRefresh');
    if (!btn) return;
    btn.disabled = !!on;
    var sp = btn.querySelector('.spinner');
    if (sp) sp.hidden = !on;
  }

  function clearError() {
    var box = $('vcpError');
    if (box) box.hidden = true;
  }

  /* ==================== 渲染 ==================== */

  /**
   * 指標說明（硬門檻 + 排序）。
   *
   * 為什麼說明要由前端寫死、不從 API 拿：
   *   這些文字是「規格」，不是「今天的資料」。若從 API 拿，
   *   一旦某天 API 失敗或欄位改名，整段說明就會消失——
   *   而使用者最需要說明的時刻，正是資料異常的時候。
   *
   *   這裡的文案與 lib/vcp-pool.js 的 meaning 欄位保持同步。
   *   兩邊若不一致，以 lib/vcp-pool.js 為準（那是被測試鎖定的）。
   */
  var HARD_DOCS = [
    {
      k: '跳空幅度', v: '> 2.5%',
      d: '今開相對昨收的漲幅。代表開盤前（盤前或隔夜）就有資金願意用更高的價格成交，'
        + '通常來自財報、財測上修或產業消息。這是「機構在開盤前就決定進場」的直接證據。',
      why: '開盤價在當天 09:30 就已確定，不需要等收盤。',
    },
    {
      k: '相對成交量 RVOL', v: '> 1.80x',
      d: '當日成交量 ÷ 前 20 日均量。衡量「今天的量是平常的幾倍」。'
        + '1.8 倍代表有明顯超出日常水準的換手，用來排除「無量虛漲」的假突破。',
      why: '收盤後即可確定當日最終成交量。',
      note: '分母刻意不含當日，否則爆量會稀釋自己的分母——爆量越大，低估越多。',
    },
    {
      k: '收盤位置 CLV', v: '> 0.80',
      d: '（收盤 − 最低）÷（最高 − 最低）。1.0 表示收在當日最高點（光頭陽線），'
        + '0 表示收在最低。> 0.8 代表買盤從開盤強到尾盤、沒有被賣壓壓回。',
      why: '收盤價在收盤時確定。這是收盤後掃描，不是盤中即時訊號。',
      note: '高 = 低（一字線）時無法計算，回 null 並視為不合格——'
        + '一根沒有區間的 K 線，說它「收在最高」是無意義的。',
    },
    {
      k: '布林寬度分位 BBW', v: '< 15%',
      d: '布林通道寬度（上軌−下軌）÷中軌，取它在過去 120 日的百分位。'
        + '代表「現在的波動比過去半年任何時候都窄」。< 15% 表示股價正處在'
        + '近半年最壓縮的箱型裡——籌碼沉澱、浮額清洗完成。',
      why: '只用第 i 根（含）之前的 120 日資料，不需未來資料。',
      note: '這是 4 條裡唯一被實測驗證有預測力的一條。'
        + '百分位用「嚴格小於」計算，否則完全橫盤會得到 100%（最窄被判成最寬）。',
      strong: true,
    },
  ];

  var RANK_DOCS = [
    {
      k: '均線糾結度', v: '權重 100%｜數值越大→分數越高',
      d: 'SMA(5,10,20) 三條的極差 ÷ 收盤價。數值越小代表三條均線越靠攏。',
      note: '唯一達到 95% 顯著的特徵（r=+0.191, t=2.47, n=163），'
        + '但方向與原始假設相反：越不糾結，後續 60 日報酬反而越好。'
        + '三分位實測：最糾結 +1.6%、中等 +4.2%、最鬆 +9.9%。',
      warn: true,
    },
    {
      k: 'ATR 收縮比', v: '權重 0%（不計分）',
      d: 'ATR(5) ÷ ATR(50)。小於 1 代表近 5 日波動低於過去 50 日平均。',
      note: '實測 r=+0.011（t=0.14）——與後續報酬幾乎零相關。'
        + '推測其資訊已被 BBW 分位門檻吸納（能通過 BBW<15% 的已經壓縮過）。'
        + '權重設 0，但仍計算並輸出供檢視。',
    },
    {
      k: '量能萎縮比', v: '權重 0%（不計分）',
      d: 'VolSMA(5) ÷ VolSMA(50)，取突破前一日。小於 1 代表突破前夕量能萎縮。',
      note: '實測 r=−0.062（t=−0.79）——弱負相關但不顯著，逐年正負在 2025 年翻轉。權重設 0。',
    },
  ];

  function renderDocs() {
    var hard = $('vcpHardDocs');
    if (hard && !hard.childElementCount) {
      hard.innerHTML = HARD_DOCS.map(function (x) {
        return '<div class="vcp-doc-item' + (x.strong ? ' is-key' : '') + '">'
          + '<dt><span class="vcp-doc-k">' + esc(x.k) + '</span>'
          + '<span class="vcp-doc-v">' + esc(x.v) + '</span></dt>'
          + '<dd>' + esc(x.d)
          + '<span class="vcp-doc-why">觀測時點：' + esc(x.why) + '</span>'
          + (x.note ? '<span class="vcp-doc-note">※ ' + esc(x.note) + '</span>' : '')
          + '</dd></div>';
      }).join('');
    }

    var rank = $('vcpRankDocs');
    if (rank && !rank.childElementCount) {
      rank.innerHTML = RANK_DOCS.map(function (x) {
        return '<div class="vcp-doc-item' + (x.warn ? ' is-warn' : '') + '">'
          + '<dt><span class="vcp-doc-k">' + esc(x.k) + '</span>'
          + '<span class="vcp-doc-v">' + esc(x.v) + '</span></dt>'
          + '<dd>' + esc(x.d)
          + (x.note ? '<span class="vcp-doc-note">實測：' + esc(x.note) + '</span>' : '')
          + '</dd></div>';
      }).join('');
    }
  }

  /** 統計摘要 */
  function renderStats(d) {
    var card = $('vcpStatCard');
    if (!card) return;
    var s = d.stats || {};
    card.hidden = false;
    $('vcpStUniverse').textContent = s.universe != null ? String(s.universe) : '—';
    $('vcpStQualified').textContent = s.qualified != null ? String(s.qualified) : '—';
    $('vcpStRejected').textContent = s.rejected != null ? String(s.rejected) : '—';
    $('vcpStFailed').textContent = d.fetchFailed && d.fetchFailed.failed != null
      ? String(d.fetchFailed.failed) : '—';
    $('vcpStDuration').textContent = d.durationMs != null ? dur(d.durationMs) : '—';

    /*
     * 抓取失敗與統計自洽的說明。
     *
     * 「評估 497 / 被拒 497 / 合格 0」三欄並列時，讀者第一眼會以為
     * 統計壞了（怎麼可能全部被拒）。但這是正確的：497 = 0 + 497。
     * 若不說，每次候選為 0 的日子都會讓人懷疑資料有問題。
     */
    var notes = [];
    var failed = d.fetchFailed && d.fetchFailed.failed;
    if (failed > 0) {
      notes.push('有 ' + failed + ' 檔未能取得足夠歷史資料（新上市或上游異常），'
        + '未納入評估。這些標的不會出現在候選裡，也不會出現在被拒統計中。');
    }
    if (s.universe != null && s.qualified != null && s.rejected != null) {
      notes.push('評估 ' + s.universe + ' 檔 = 通過 ' + s.qualified + ' + 被拒 ' + s.rejected
        + '（這兩欄相加等於母體，不是重複計算）。');
    }
    var el = $('vcpStatNote');
    if (el) {
      el.textContent = notes.join(' ');
      el.hidden = !notes.length;
    }
  }

  /** 被拒原因 */
  function renderRejected(d) {
    var card = $('vcpRejCard');
    if (!card) return;
    var s = d.stats || {};
    var by = s.rejectedByFilter || {};
    var keys = Object.keys(by);
    if (!keys.length) { card.hidden = true; return; }

    var labels = {
      gapPct: '跳空幅度', rvol: '相對成交量',
      clv: '收盤位置 CLV', bbwPct: '布林寬度分位',
    };
    var max = Math.max.apply(null, keys.map(function (k) { return by[k]; })) || 1;

    card.hidden = false;
    $('vcpRejBadge').textContent = '共 ' + (s.rejected || 0) + ' 檔被拒';
    $('vcpRejList').innerHTML = keys.map(function (k) {
      var n = by[k];
      var w = Math.round((n / max) * 100);
      return '<li>'
        + '<span class="vcp-rej-k">' + esc(labels[k] || k) + '</span>'
        + '<span class="vcp-rej-bar"><i style="width:' + w + '%"></i></span>'
        + '<span class="vcp-rej-n">' + n + ' 檔</span>'
        + '</li>';
    }).join('');
  }

  /** 候選清單 */
  function renderCandidates(d) {
    var list = d.candidates || [];
    var wrap = $('vcpTableWrap');
    var empty = $('vcpEmpty');
    var badge = $('vcpListBadge');

    if (badge) badge.textContent = list.length ? '共 ' + list.length + ' 檔' : '0 檔';

    if (!list.length) {
      if (wrap) wrap.hidden = true;
      if (empty) {
        empty.hidden = false;
        /*
         * 空清單的文案必須同時做到兩件事：
         *   ① 說清楚「這不是故障」
         *   ② 不暗示「明天就會有，所以等等看」
         * 實測 500 檔 × 5 年，只有 12.3% 的交易日有候選。
         * 把這個數字講出來，比任何安慰的話都誠實。
         */
        var t = $('vcpEmptyTitle');
        var b = $('vcpEmptyBody');
        if (t) t.textContent = '這一天沒有標的通過全部 4 條硬門檻';
        if (b) {
          b.textContent = '這是常態，不是故障。實測 S&P 500 × 5 年（944 個交易日），'
            + '只有 116 天（12.3%）出現候選，其中 81% 的日子只有 1 檔。'
            + '把門檻放寬會讓候選變多，但每一檔的品質也會跟著下降。';
        }
      }
      return;
    }

    if (empty) empty.hidden = true;
    if (wrap) wrap.hidden = false;

    var rows = list.map(function (c, idx) {
      var hf = {};
      (c.hardFilters || []).forEach(function (x) { hf[x.key] = x; });

      var gap = hf.gapPct ? hf.gapPct.value : null;
      var rvol = hf.rvol ? hf.rvol.value : null;
      var clv = hf.clv ? hf.clv.value : null;
      var bbw = hf.bbwPct ? hf.bbwPct.value : null;

      return '<tr>'
        + '<td class="vcp-c-rank">' + (idx + 1) + '</td>'
        + '<td class="vcp-c-sym"><a class="vcp-sym-link" href="#/detail/' + encodeURIComponent(c.symbol) + '">' + esc(c.symbol) + '</a></td>'
        + '<td class="vcp-c-num">' + num(c.close) + '</td>'
        + '<td class="vcp-c-num v-pos">' + pct(gap) + '</td>'
        + '<td class="vcp-c-num">' + (rvol != null ? num(rvol, 2) + 'x' : '—') + '</td>'
        + '<td class="vcp-c-num">' + num(clv, 3) + '</td>'
        + '<td class="vcp-c-num">' + pct(bbw) + '</td>'
        + '<td class="vcp-c-num vcp-c-score">' + rankScore(c.rankScore) + '</td>'
        + '</tr>';
    }).join('');

    $('vcpRows').innerHTML = rows;

    /*
     * 池內只有 1 檔時，排序分是 n/a。
     * 這必須解釋，否則使用者會以為那一檔「沒有分數」＝「比較差」。
     */
    var noteId = 'vcpRankNote';
    var note = $(noteId);
    if (list.length === 1) {
      if (!note) {
        note = document.createElement('p');
        note.id = noteId;
        note.className = 'vcp-rank-note';
        wrap.parentNode.insertBefore(note, wrap.nextSibling);
      }
      note.textContent = '⚠ 池內只有 1 檔，無法做池內比較，故排序分顯示 n/a。'
        + '這不代表它不好，只代表沒有其他標的可以相比。';
      note.hidden = false;
    } else if (note) {
      note.hidden = true;
    }
  }

  /** 資料日期與新鮮度 */
  function renderStaleness(d) {
    var el = $('vcpStale');
    if (!el) return;
    var st = d.staleness;
    if (!st || !st.note) { el.hidden = true; return; }
    el.hidden = false;
    el.textContent = st.note;
    el.className = 'vcp-stale' + (st.stale ? ' is-stale' : '');
  }

  function renderAll(d) {
    clearError();
    state.data = d;
    var keyEl = $('vcpKey');
    if (keyEl) keyEl.textContent = d.key || '—';

    var dis = $('vcpDisclaimer');
    if (dis && d.disclaimer) dis.textContent = d.disclaimer;

    renderStaleness(d);
    renderStats(d);
    renderCandidates(d);
    renderRejected(d);
    renderDocs();
    setState('資料已就緒', 'ok');
  }

  /* ==================== 輪詢 ==================== */

  function stopPolling() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    state.polling = false;
    setBusy(false);
  }

  /**
   * 輪詢掃描狀態。
   *
   * 為什麼用 setTimeout 遞迴而不是 setInterval：
   *   若某次請求剛好卡住（伺服器忙），setInterval 會不斷疊加請求，
   *   最後同時有十幾個在飛。遞迴式確保「上一次結束後才排下一次」。
   *
   * 為什麼輪詢有上限（約 5 分鐘）：
   *   掃描正常 1–2 分鐘結束。若超過 5 分鐘還在 running，多半是
   *   進程被重啟（記憶體狀態歸零 → 永遠不會變 done）。
   *   無限輪詢會讓使用者盯著一個永遠不動的進度條。
   */
  function pollStatus(attempt) {
    var n = attempt || 0;
    var MAX_ATTEMPTS = 150;   // 150 × 2 秒 = 5 分鐘

    if (n >= MAX_ATTEMPTS) {
      stopPolling();
      hideProgress();
      setState('掃描逾時，請按「重新掃描」再試', 'err');
      return;
    }

    pollTimer = setTimeout(function () {
      SA.api('/api/vcp-pool?status=1')
        .then(function (s) {
          if (!s) { pollStatus(n + 1); return; }

          if (s.state === 'running') {
            showProgress(s.progress);
            setState('掃描中…', 'busy');
            pollStatus(n + 1);
            return;
          }

          if (s.state === 'error') {
            stopPolling();
            hideProgress();
            setState('掃描失敗：' + (s.error || '未知原因'), 'err');
            return;
          }

          // done 或 idle：去拿完整資料
          if (s.hasSnapshot) {
            stopPolling();
            hideProgress();
            load({ silent: true });
          } else {
            stopPolling();
            hideProgress();
            setState('尚無資料', 'err');
          }
        })
        .catch(function (e) {
          /*
           * 單次輪詢失敗不代表掃描失敗——可能只是網路抖一下。
           * 繼續輪詢，但把次數算進去（上限會自然終止）。
           */
          if (n < 3) {
            pollStatus(n + 1);
          } else {
            stopPolling();
            hideProgress();
            var d = SA.describeError(e);
            setState(d.title || '連線異常', 'err');
          }
        });
    }, n === 0 ? 800 : 2000);
  }

  /* ==================== 載入 ==================== */

  function load(opts) {
    var o = opts || {};
    clearError();
    if (!o.silent) setBusy(true);

    return SA.api('/api/vcp-pool')
      .then(function (d) {
        // 202：掃描剛啟動，還沒結果
        if (d && d.pending) {
          showProgress(d.progress);
          setState('掃描中…', 'busy');
          setBusy(false);
          state.polling = true;
          pollStatus(0);
          return d;
        }

        if (d && d.hasSnapshot === false) {
          clearError();
          setBusy(false);
          setState('尚無資料', 'err');
          hideProgress();
          var empty = $('vcpEmpty');
          if (empty) {
            empty.hidden = false;
            var t = $('vcpEmptyTitle');
            var b = $('vcpEmptyBody');
            if (t) t.textContent = '目前沒有可用的候選池快照';
            if (b) b.textContent = d.message || '請按「重新掃描」開始掃描。';
          }
          return d;
        }

        renderAll(d);
        setBusy(false);
        state.loaded = true;
        state.polling = false;
        return d;
      })
      .catch(function (e) {
        setBusy(false);
        hideProgress();
        var info = SA.describeError(e);
        setState(info.title || '載入失敗', 'err');
        SA.showError && SA.showError('vcpError', info);
        throw e;
      });
  }

  /** 強制重掃：跳過當日快照鎖 */
  function rescan() {
    if (state.polling) return;
    stopPolling();
    hideProgress();
    clearError();
    setBusy(true);
    setState('正在重新掃描…', 'busy');

    /*
     * force 需要 token。前端沒有 token 的情況下，這裡不帶 token，
     * 伺服器若設了 PICKS_TOKEN 會回 403。這是刻意的：
     * 強制重掃是「有副作用且耗資源」的操作，不該讓任何訪客都能觸發。
     *
     * 沒設 token 的環境（本機開發）則會直接通過。
     */
    SA.api('/api/vcp-pool?run=1')
      .then(function (d) {
        if (d && d.pending) {
          showProgress(d.progress);
          setState('掃描中…', 'busy');
          setBusy(false);
          state.polling = true;
          pollStatus(0);
          return;
        }
        renderAll(d);
        setBusy(false);
      })
      .catch(function (e) {
        setBusy(false);
        hideProgress();
        var info = SA.describeError(e);
        setState(info.title || '重掃失敗', 'err');
        SA.showError && SA.showError('vcpError', info);
      });
  }

  /* ==================== 進場 ==================== */

  /**
   * 進場：第一次呼叫才真的建 DOM 與打 API，之後只補渲染。
   *
   * ── 為什麼改由 screen.js 呼叫，而不再自己註冊路由 ──────────────
   * 規格 §5.2 把這一頁降級成篩選頁的第二個標籤（#panel-sc-vcp）。
   * 它不再是獨立路由，所以沒有人會用 onVcp 派發到這裡；
   * 進入點改成 screen.js 的 setScreenTab('vcp') → SA._vcpEnter()。
   *
   * 保留「已載入就不重打」的語意沒有變：切回該標籤不該重掃 500 檔，
   * 那是 1–2 分鐘的事。狀態留在模組內，切換標籤不影響它。
   */
  function init() {
    renderDocs();   // 說明先畫，即使資料還沒到

    var btn = $('vcpRefresh');
    if (btn && !btn.dataset.bound) {
      btn.dataset.bound = '1';
      btn.addEventListener('click', rescan);
    }

    /*
     * 若已載入過就不重新打 API（切頁回來不該重掃）。
     * 但若上次結束時是 running，要接回輪詢。
     */
    if (state.loaded && state.data) {
      renderAll(state.data);
      if (state.polling) pollStatus(0);
      return;
    }

    load({ silent: false }).catch(function () { /* 錯誤已顯示 */ });
  }

  /** 離開頁面時停止輪詢，避免背景一直打 API */
  function leave() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    // 注意：不設 state.polling = false，回來時要接回
  }

  /*
   * 提供給 screen.js 的標籤切換呼叫。
   *
   * ── 為什麼叫 _vcpEnter 而不是讓 screen.js 直接 require ─────────
   * 這些模組都是 IIFE、不掛任何東西到 window（刻意的：不污染全域）。
   * screen.js 需要的只是一個「進場」與一個「離場」的鉤子，用
   * SA._vcpEnter / SA._vcpLeave 兩個函式就夠，不必把整個 state 攤開。
   *
   * ⚠ 不要在這裡再呼叫 SA.onRoute({ onVcp })。screen.js 也註冊了
   *   onVcp（作為 #/vcp 轉址被擋時的降級路徑），兩個 handler 會互相
   *   覆蓋——後載入的贏。載入順序是 screen.js 之後才是 vcp.js，
   *   所以一旦這裡再註冊，screen.js 的降級路徑就會失效。
   */
  SA._vcpEnter = init;

  // 供 common.js 的路由切換呼叫
  SA._vcpLeave = leave;
})();
