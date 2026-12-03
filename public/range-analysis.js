/* ===================================================
   區間走勢分析 — 前端
   ===================================================

   ── 職責 ────────────────────────────────────────────────────
   只做三件事：收集日期、打 API、把結構化結果畫出來。
   所有計算都在 lib/range-analysis.js（伺服器端），
   前端不重算任何數字 —— 兩邊各算一次遲早會不一致，
   而「畫面與 API 數字不同」是最難查的一類錯。

   ── 為什麼結構化結論與 AI 敘述分兩次請求 ───────────────────
   數字結論約 0.5–1 秒就有（只打一次 Yahoo），
   AI 敘述要 5–15 秒。若綁在一次請求裡，使用者框完區間
   要盯著轉圈 15 秒才看到第一個數字。
   拆開後：先看到可核對的數字，想聽白話再按一次。
   =================================================== */
(function () {
  'use strict';

  var SA = window.SA = window.SA || {};

  var state = {
    symbol: null,
    running: false,
    aiRunning: false,
    last: null,      /* 最近一次的分析結果（AI 按鈕要靠它判斷可不可用） */
    from: null,
    to: null,
  };

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function num(v, d) {
    if (v == null || !isFinite(v)) return '—';
    var p = Math.pow(10, d == null ? 2 : d);
    return String(Math.round(v * p) / p);
  }

  function pctText(v) {
    if (v == null || !isFinite(v)) return '—';
    return (v > 0 ? '+' : '') + num(v, 2) + '%';
  }

  function fmtDate(iso) {
    if (!iso) return '—';
    return String(iso).replace(/-/g, '/');
  }

  /* 日期輸入的 yyyy-mm-dd 字串（本地時區，不用 toISOString：
     那是 UTC，東八區在 00:00–08:00 之間會退一天）。 */
  function toISODate(d) {
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, '0');
    var day = String(d.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + day;
  }

  /* ---------------- 表單 ---------------- */

  function initDates() {
    var fromEl = $('raFrom');
    var toEl = $('raTo');
    if (!fromEl || !toEl) return;

    var today = new Date();
    var start = new Date(today.getTime() - 90 * 86400000);
    if (!fromEl.value) fromEl.value = toISODate(start);
    if (!toEl.value) toEl.value = toISODate(today);

    /* 結束日期不得超過今天：未來的日期一定沒有資料，
       讓使用者選了再回「沒有交易日」是浪費一次往返。 */
    toEl.max = toISODate(today);
    fromEl.max = toISODate(today);

    /* 起始不得晚於結束 —— 用 min/max 互相約束，
       比事後跳錯誤訊息好（使用者在選的當下就被擋住）。 */
    fromEl.addEventListener('change', function () {
      if (fromEl.value) toEl.min = fromEl.value;
    });
    toEl.addEventListener('change', function () {
      if (toEl.value) fromEl.max = toEl.value;
    });
    if (fromEl.value) toEl.min = fromEl.value;
  }

  function bindQuick() {
    var box = document.querySelector('.ra-quick');
    if (!box) return;
    box.addEventListener('click', function (ev) {
      var b = ev.target.closest('.ra-quick-btn');
      if (!b) return;
      var days = Number(b.getAttribute('data-days'));
      if (!isFinite(days) || days <= 0) return;
      var today = new Date();
      var start = new Date(today.getTime() - days * 86400000);
      var fromEl = $('raFrom');
      var toEl = $('raTo');
      if (fromEl) { fromEl.value = toISODate(start); toEl.min = fromEl.value; }
      if (toEl) { toEl.value = toISODate(today); fromEl.max = toEl.value; }

      /* 標記當前選中的快速鈕，讓使用者知道「這是 3 個月」 */
      Array.prototype.forEach.call(box.querySelectorAll('.ra-quick-btn'), function (x) {
        x.classList.toggle('active', x === b);
      });
      run();
    });
  }

  function setStatus(msg, kind) {
    var el = $('raStatus');
    if (!el) return;
    if (!msg) { el.hidden = true; el.textContent = ''; return; }
    el.hidden = false;
    el.textContent = msg;
    el.className = 'ra-status' + (kind ? ' is-' + kind : '');
  }

  /* ---------------- 請求 ---------------- */

  function run() {
    if (state.running) return;
    var fromEl = $('raFrom');
    var toEl = $('raTo');
    if (!fromEl || !toEl) return;

    var from = fromEl.value;
    var to = toEl.value;
    if (!from || !to) { setStatus('請選擇開始與結束日期', 'warn'); return; }
    if (from > to) { setStatus('開始日期不可晚於結束日期', 'warn'); return; }

    state.running = true;
    state.from = from;
    state.to = to;
    var btn = $('raRun');
    if (btn) { btn.disabled = true; btn.textContent = '分析中…'; }
    setStatus('正在取得這段時間的 K 線…');

    var sym = state.symbol;
    if (!sym) {
      state.running = false;
      if (btn) { btn.disabled = false; btn.textContent = '分析這段'; }
      setStatus('請先查詢一檔股票', 'warn');
      return;
    }

    fetch('/api/range-analysis?symbol=' + encodeURIComponent(sym)
      + '&from=' + encodeURIComponent(from)
      + '&to=' + encodeURIComponent(to)
      + '&range=2y', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        state.running = false;
        if (btn) { btn.disabled = false; btn.textContent = '分析這段'; }

        if (!j || j.ok === false) {
          /* 明確區分「伺服器故障」與「這段沒資料」：
             前者可以重試，後者重試一百次也一樣。 */
          var err = (j && j.error) || {};
          renderBlocked(err.message || '無法取得資料', (err.hint ? ' ' + err.hint : ''));
          setStatus('', null);
          return;
        }

        /* 請求成功但分析不成立（區間內沒有交易日、根數不足…）。
           這兩件事必須分開處理：
             ok === false        → 伺服器回不出東西，可重試
             analyzeOk === false → 資料拿到了，但不足以分析
           混在一起的話，使用者會看到「無法取得資料」，
           然後一直重試一個永遠不會成功的區間。 */
        if (j.analyzeOk === false) {
          state.last = j;
          var why = (j.blockers && j.blockers.length)
            ? j.blockers.join('；')
            : '此區間資料不足以分析';
          renderBlocked(why, '');
          setStatus('', null);
          return;
        }

        state.last = j;
        renderResult(j);
        setStatus('', null);
      })
      .catch(function (e) {
        state.running = false;
        if (btn) { btn.disabled = false; btn.textContent = '分析這段'; }
        setStatus('連線失敗：' + e.message + '（請檢查網路後重試）', 'error');
      });
  }

  /* ---------------- 渲染：無法分析 ---------------- */

  /* 資料不足時**不留白、也不含糊**：
     明確列出每一項缺什麼，並說明「為什麼不給結論」。
     徽章寫「無法分析」，後面的句子接「原因：…」——
     不接「原因：」的話，讀起來會變成
     「無法分析選定的區間內沒有任何 K 線資料」這種黏在一起的句子。 */
  function renderBlocked(msg, extra) {
    var box = $('raResult');
    if (!box) return;
    box.hidden = false;
    var scope = $('raScope');
    if (scope) {
      scope.innerHTML = '<span class="ra-badge is-blocked">無法分析</span>'
        + '<span class="ra-scope-text">原因：' + esc(msg) + esc(extra || '') + '</span>';
    }
    ['raMetrics', 'raLevels', 'raVolume', 'raPatterns'].forEach(function (id) {
      var el = $(id);
      if (el) { el.innerHTML = ''; el.hidden = true; }
    });
    var ai = document.querySelector('.ra-ai');
    if (ai) ai.hidden = true;
  }

  /* ---------------- 渲染：結構化結論 ---------------- */

  function renderResult(j) {
    var box = $('raResult');
    if (!box) return;
    box.hidden = false;
    var ai = document.querySelector('.ra-ai');
    if (ai) ai.hidden = false;

    renderScope(j);
    renderMetrics(j);
    renderLevels(j);
    renderVolume(j);
    renderPatterns(j);
    resetAi();
  }

  function renderScope(j) {
    var el = $('raScope');
    if (!el) return;
    var r = j.range || {};
    var clamped = j.trend && j.trend.status === 'thin';
    var badge = clamped
      ? '<span class="ra-badge is-thin">樣本偏少</span>'
      : '<span class="ra-badge is-ok">分析完成</span>';

    /* 明確標示「使用者指定」與「實際用到」的差別。
       這兩者幾乎永遠不同（假日、停牌），不寫出來
       使用者會以為系統偷偷改了範圍。 */
    var text = '實際涵蓋 ' + fmtDate(r.actualFrom) + ' – ' + fmtDate(r.actualTo)
      + '（' + r.bars + ' 根 K 線）';
    if (r.requestedFrom && (r.requestedFrom !== r.actualFrom || r.requestedTo !== r.actualTo)) {
      text += '　·　指定 ' + fmtDate(r.requestedFrom) + ' – ' + fmtDate(r.requestedTo);
    }
    if (j.adj && j.adj === 'none') {
      text += '　·　<span class="ra-warn-inline">未復權價格</span>';
    }
    el.innerHTML = badge + '<span class="ra-scope-text">' + esc(text) + '</span>';
  }

  function renderMetrics(j) {
    var el = $('raMetrics');
    if (!el) return;
    var t = j.trend || {};
    if (t.status === 'none') {
      el.hidden = false;
      el.innerHTML = '<p class="ra-none">' + esc(t.reason || '無法判斷趨勢') + '</p>';
      return;
    }
    el.hidden = false;

    var dirCls = t.direction === 'up' ? 'is-up'
      : (t.direction === 'down' ? 'is-down' : 'is-flat');

    var cells = [
      { k: '區間變動', v: pctText(t.changePct), cls: dirCls },
      { k: '趨勢判定', v: t.directionLabel, cls: dirCls },
      { k: '最高', v: num(t.high) + '　' + fmtDate(t.highDate), cls: '' },
      { k: '最低', v: num(t.low) + '　' + fmtDate(t.lowDate), cls: '' },
      { k: '振幅', v: num(t.rangePct) + '%', cls: '' },
      { k: 'ATR', v: t.atr != null ? num(t.atr) + '（' + num(t.atrPct) + '%）' : '—', cls: '' },
    ];

    var html = cells.map(function (c) {
      return '<div class="ra-metric">'
        + '<span class="ra-metric-k">' + esc(c.k) + '</span>'
        + '<span class="ra-metric-v ' + c.cls + '">' + esc(c.v) + '</span>'
        + '</div>';
    }).join('');

    /* 盤整時必須明說「不是沒資料，是沒有明顯走勢」。
       這句話是使用者要求「沒有明顯走勢也要說明原因」的落地。 */
    if (j.flatNotice) {
      html += '<p class="ra-flat-notice">' + esc(j.flatNotice) + '，因此不判定為上漲或下跌。</p>';
    }
    el.innerHTML = html;
  }

  function renderLevels(j) {
    var el = $('raLevels');
    if (!el) return;
    var l = j.levels || {};
    if (l.status === 'none') {
      el.hidden = false;
      el.innerHTML = '<h3 class="ra-sub">關鍵價位</h3>'
        + '<p class="ra-none">' + esc(l.reason || '無法辨識支撐壓力') + '</p>';
      return;
    }
    el.hidden = false;
    function row(arr, kind) {
      if (!arr || !arr.length) {
        return '<p class="ra-none">區間內未形成明顯' + (kind === 'sup' ? '支撐' : '壓力') + '</p>';
      }
      return '<ul class="ra-lv-list">' + arr.map(function (s) {
        return '<li class="ra-lv ' + (kind === 'sup' ? 'is-sup' : 'is-res') + '">'
          + '<span class="ra-lv-p">' + num(s.price) + '</span>'
          + '<span class="ra-lv-m">觸及 ' + s.touches + ' 次</span>'
          + '<span class="ra-lv-d">距現價 ' + pctText(s.distancePct) + '</span>'
          + '</li>';
      }).join('') + '</ul>';
    }
    el.innerHTML = '<h3 class="ra-sub">關鍵價位</h3>'
      + '<div class="ra-lv-grid">'
      + '<div class="ra-lv-col"><h4>支撐</h4>' + row(l.supports, 'sup') + '</div>'
      + '<div class="ra-lv-col"><h4>壓力</h4>' + row(l.resistances, 'res') + '</div>'
      + '</div>'
      + '<p class="ra-foot">由區間內的轉折點聚類得出；「觸及 N 次」代表價格在該價位附近反轉的次數。</p>';
  }

  function renderVolume(j) {
    var el = $('raVolume');
    if (!el) return;
    var v = j.volume || {};
    if (v.status !== 'ok') {
      el.hidden = false;
      el.innerHTML = '<h3 class="ra-sub">成交量</h3>'
        + '<p class="ra-none">' + esc(v.reason || '無法分析量能') + '</p>';
      return;
    }
    el.hidden = false;

    var relCls = v.relation.indexOf('增') >= 0 ? 'is-up' : (v.relation.indexOf('縮') >= 0 ? 'is-down' : 'is-flat');

    var spikes = (v.spikes || []).length
      ? '<ul class="ra-spike-list">' + v.spikes.slice(0, 5).map(function (s) {
        return '<li>' + fmtDate(s.date) + '　量為中位數的 ' + num(s.multiple) + ' 倍'
          + '　<span class="' + (s.changePct > 0 ? 'is-up' : (s.changePct < 0 ? 'is-down' : '')) + '">'
          + pctText(s.changePct) + '</span></li>';
      }).join('') + '</ul>'
      : '<p class="ra-none">區間內沒有達到中位量 2 倍的異常量</p>';

    el.innerHTML = '<h3 class="ra-sub">成交量</h3>'
      + '<div class="ra-vol-head">'
      + '<span class="ra-vol-tag ' + relCls + '">' + esc(v.relation) + '</span>'
      + '<span class="ra-vol-ratio">前後半段均量比 ' + num(v.changeRatio, 3) + '</span>'
      + '</div>'
      + '<p class="ra-vol-detail">' + esc(v.relationDetail) + '</p>'
      + '<h4 class="ra-sub2">異常量</h4>' + spikes;
  }

  function renderPatterns(j) {
    var el = $('raPatterns');
    if (!el) return;
    var p = j.patterns || {};
    if (p.status === 'none') {
      el.hidden = false;
      el.innerHTML = '<h3 class="ra-sub">型態與異常波動</h3>'
        + '<p class="ra-none">' + esc(p.reason || '無法辨識型態') + '</p>';
      return;
    }
    el.hidden = false;

    var out = [];
    out.push('<div class="ra-pat-row">'
      + '<span class="ra-pat-k">單日異常波動</span>'
      + '<span class="ra-pat-v">' + (p.outlierCount
        ? p.outlierCount + ' 次'
        : '無') + '</span></div>');

    if (p.outliers && p.outliers.length) {
      out.push('<ul class="ra-spike-list">' + p.outliers.slice(0, 5).map(function (o) {
        return '<li>' + fmtDate(o.date) + '　' + pctText(o.changePct) + '</li>';
      }).join('') + '</ul>');
    }

    if (p.streaks && p.streaks.length) {
      out.push('<div class="ra-pat-row">'
        + '<span class="ra-pat-k">連續同向</span>'
        + '<span class="ra-pat-v">'
        + p.streaks.map(function (s) {
          return (s.direction === 'up' ? '連續收高 ' : '連續收低 ') + s.bars + ' 根';
        }).join('、')
        + '</span></div>');
    }

    out.push('<div class="ra-pat-row">'
      + '<span class="ra-pat-k">近乎停滯的 K 線</span>'
      + '<span class="ra-pat-v">' + num(p.stagnantPct, 1) + '%</span></div>');

    /* 樣本不足時的異常偵測涵蓋範圍有限，必須寫出來。
       不寫的話，使用者會把「沒偵測到」讀成「沒有異常」。 */
    if (p.reason) {
      out.push('<p class="ra-foot">' + esc(p.reason) + '</p>');
    }

    el.innerHTML = '<h3 class="ra-sub">型態與異常波動</h3>' + out.join('');
  }

  /* ---------------- AI 敘述 ---------------- */

  function resetAi() {
    var body = $('raAiBody');
    var btn = $('raAiBtn');
    var note = $('raAiNote');
    if (body) { body.hidden = true; body.innerHTML = ''; }
    if (btn) { btn.disabled = false; }
    if (note) note.textContent = '';
  }

  function bindAi() {
    var btn = $('raAiBtn');
    if (!btn || btn.dataset.bound) return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', function () {
      if (state.aiRunning) return;
      if (!state.last || !state.last.ok) return;

      state.aiRunning = true;
      btn.disabled = true;
      var note = $('raAiNote');
      if (note) note.textContent = '正在生成說明，約 5–15 秒…';

      var q = '/api/range-analysis?symbol=' + encodeURIComponent(state.symbol)
        + '&from=' + encodeURIComponent(state.from)
        + '&to=' + encodeURIComponent(state.to)
        + '&range=2y&ai=1';

      fetch(q, { headers: { Accept: 'application/json' } })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          state.aiRunning = false;
          btn.disabled = false;
          if (note) note.textContent = '';
          if (!j || !j.ok) {
            if (note) note.textContent = 'AI 說明暫時無法取得';
            return;
          }
          renderAi(j.narrative);
        })
        .catch(function () {
          state.aiRunning = false;
          btn.disabled = false;
          if (note) note.textContent = 'AI 說明暫時無法取得，數字結論不受影響';
        });
    });
  }

  function renderAi(nav) {
    var body = $('raAiBody');
    if (!body || !nav) return;
    var secs = nav.sections || [];
    if (!secs.length) return;

    /* mode 與 note 都要顯示。
       mode='rule' 表示這段是模板組句、不是模型寫的 ——
       這件事必須讓使用者看見，否則會誤以為是 AI 的判斷。
       note 說明「為什麼退回規則版」（逾時／輸出含未提供的數字…）。 */
    var meta = nav.mode === 'llm'
      ? '<span class="ra-ai-mode is-llm">AI 敘述</span>'
      : '<span class="ra-ai-mode is-rule">固定格式敘述</span>';
    if (nav.model) meta += '<span class="ra-ai-model">' + esc(nav.model) + '</span>';

    body.innerHTML = '<div class="ra-ai-meta">' + meta
      + (nav.note ? '<span class="ra-ai-note-txt">' + esc(nav.note) + '</span>' : '')
      + '</div>'
      + secs.map(function (s) {
        return '<div class="ra-ai-sec">'
          + '<h4>' + esc(s.title) + '</h4>'
          + '<p>' + esc(s.body) + '</p>'
          + '</div>';
      }).join('');
    body.hidden = false;
  }

  /* ---------------- 對外 ---------------- */

  /* 由 app.js 在每次成功查詢後呼叫。
     這比自己去攔 API 可靠：app 已經知道「這一檔是哪個代碼」，
     前端不必再解析一次網址或猜 state。 */
  SA.rangeAnalysis = {
    setSymbol: function (sym) {
      var changed = state.symbol !== sym;
      state.symbol = sym || null;
      if (changed) {
        /* 換標的就把上一次的結果清掉。
           留著會讓使用者以為那是新標的的分析 —— 數字全部對不上。 */
        var box = $('raResult');
        if (box) box.hidden = true;
        state.last = null;
        setStatus('', null);
      }
    },
    run: run,
    init: function () {
      initDates();
      bindQuick();
      bindAi();
      var btn = $('raRun');
      if (btn) btn.addEventListener('click', run);
    },
    _state: state,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      SA.rangeAnalysis.init();
    });
  } else {
    SA.rangeAnalysis.init();
  }
})();
