/* ===================================================
   跨市場共振頁（#/confluence）

   ES / NQ / YM / SOX 四大股指 + VIX 恐慌指數的「四工具 × 10 分制」儀表板。

   ── 與個股頁的「四大股指共振」有何不同 ──────────────────
   個股頁那五格卡片（app.js 的 renderConfluence）回答的是
   「這支股票現在能不能進場」——它把大盤當濾網，輸出四種裁決。
   本頁回答的是「大盤本身長什麼樣」——四工具圖表 + 逐檔診斷，
   不涉及任何個股。兩者資料來源部分重疊但評分權重不同
   （11 分含整數關卡 vs 10 分四項），刻意不合併。

   設計約束（沿用 macro.js 已驗證的三條）：
     1. 任一區塊失敗不可整頁白屏 —— 各區塊各自顯示錯誤。
     2. 「載入中 / 無資料 / 資料故障 / 本來就沒有」四種狀態必須分開。
        本期最容易混淆的是「指數無成交量」：那不是抓取失敗，
        是指數的資料本質（^VIX / ^SOX 由成分股計算，本身不成交），
        若顯示成「量能故障」會讓人一直重試一個永遠不會好的東西。
     3. 所有動態字串一律走 SA.esc()。
   =================================================== */
(function (global) {
  'use strict';

  var SA = global.SA;
  if (!SA) return;

  var ORDER = ['ES', 'NQ', 'YM', 'SOX'];

  var state = {
    data: null,
    loading: false,
    error: null,
    lastAt: 0,
    imgNonce: 0,
  };

  function $(id) { return document.getElementById(id); }

  function fmt(v, d) {
    if (v == null || !isFinite(v)) return '—';
    var n = Number(v);
    var digits = d == null ? 2 : d;
    var s = Math.abs(n) >= 10000
      ? n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
      : n.toFixed(digits);
    return s;
  }

  function fmtPct(v, d) {
    if (v == null || !isFinite(v)) return '—';
    var n = Number(v);
    return (n > 0 ? '+' : '') + n.toFixed(d == null ? 2 : d) + '%';
  }

  function cls(v) { return v > 0 ? 'pos' : v < 0 ? 'neg' : 'flat'; }

  /* ---------------- 骨架 ---------------- */

  function shell() {
    return ''
      + '<section class="cm-hero">'
      + '  <div class="cm-hero-head">'
      + '    <h1>跨市場共振儀表板</h1>'
      + '    <div class="cm-hero-meta" id="cmxMeta"></div>'
      + '  </div>'
      + '  <p class="cm-hero-sub">四工具（均線 · 斐波那契 · 平行通道 · 缺口/Inside Bar）'
      + '     × 10 分制共振評分。VIX 為反向情緒濾網，不計分。</p>'
      + '  <div class="cm-actions">'
      + '    <button type="button" class="cm-btn" id="cmxRefresh">重新整理</button>'
      + '    <a class="cm-btn cm-btn-ghost" href="/api/confluence/chart.png" '
      + '       target="_blank" rel="noopener">開啟大圖</a>'
      + '  </div>'
      + '</section>'
      + '<div id="cmxSummary"></div>'
      + '<div id="cmxVerdict"></div>'
      + '<section class="cm-chartcard">'
      + '  <h2 class="cm-h2">四工具合成圖</h2>'
      + '  <div class="cm-chart-wrap" id="cmxChartWrap"></div>'
      + '  <p class="cm-figcap" id="cmxFigcap"></p>'
      + '</section>'
      + '<section class="cm-grid" id="cmxGrid"></section>'
      + '<section class="cm-dual" id="cmxDual"></section>'
      + '<section class="cm-layer" id="cmxLayer"></section>';
  }

  /* ---------------- 五格卡片 ---------------- */

  function cardHtml(a, meta, weights) {
    if (!a || a.ok === false) {
      return ''
        + '<article class="cm-card cm-card-off">'
        + '  <div class="cm-card-top">'
        + '    <span class="cm-card-key">' + SA.esc(meta ? meta.label : '') + '</span>'
        + '  </div>'
        + '  <p class="cm-card-reason">' + SA.esc((a && a.reason) || '本次無資料') + '</p>'
        + '</article>';
    }

    var isVix = a.key === 'VIX';
    var sc = a.score;
    var badgeCls = isVix
      ? (a.grade && a.grade.indexOf('退潮') >= 0 ? 'cm-badge-up' : 'cm-badge-dn')
      : (sc >= 7 ? 'cm-badge-up' : sc >= 5 ? 'cm-badge-mid' : 'cm-badge-dn');

    // 評分四項的燈號表
    var items = '';
    if (!isVix && a.scoreItems && a.scoreItems.length) {
      items = '<ul class="cm-items">' + a.scoreItems.map(function (it) {
        return ''
          + '<li class="' + (it.hit ? 'is-hit' : 'is-miss') + '">'
          + '  <span class="cm-dot"></span>'
          + '  <span class="cm-item-label">' + SA.esc(it.label) + '</span>'
          + '  <span class="cm-item-w">' + (it.hit ? '+' + it.weight : '0') + '</span>'
          + '</li>';
      }).join('') + '</ul>';
    }

    var maState = '';
    if (a.maOrder) {
      maState = '<div class="cm-row"><span>均線排列</span><b>' + SA.esc(a.maOrder.label || a.maOrder) + '</b></div>';
    }

    var volState = '';
    if (a.volume && a.volume.available) {
      volState = '<div class="cm-row"><span>5/20 日量比</span><b class="'
        + (a.volume.ratio5v20 < 0.85 ? 'neg' : a.volume.ratio5v20 > 1.1 ? 'pos' : 'flat') + '">'
        + fmt(a.volume.ratio5v20, 2) + ' · ' + SA.esc(a.volume.state) + '</b></div>';
    } else if (a.volume && a.volume.available === false) {
      /* 第三種狀態：本來就沒有 —— 不是故障 */
      volState = '<div class="cm-row cm-row-muted"><span>量能</span><b>不適用</b></div>'
        + '<div class="cm-note">' + SA.esc(a.volume.reason) + '</div>';
    }

    var gapTxt = a.gapCount > 0
      ? '<b class="neg">' + a.gapCount + ' 個未回補</b>'
      : '<b class="flat">無</b>';

    return ''
      + '<article class="cm-card' + (isVix ? ' cm-card-vix' : '') + '">'
      + '  <div class="cm-card-top">'
      + '    <div>'
      + '      <span class="cm-card-key">' + SA.esc(a.label || meta.label) + '</span>'
      + '      <span class="cm-card-ticker">' + SA.esc(a.ticker || '') + '</span>'
      + '    </div>'
      + '    <span class="cm-badge ' + badgeCls + '">'
      + (isVix ? SA.esc(a.grade || '') : (sc + '<i>/10</i>'))
      + '    </span>'
      + '  </div>'

      + (isVix ? '' : '<div class="cm-grade">' + SA.esc(a.grade || '') + '</div>')

      + '  <div class="cm-price">'
      + '    <b>' + fmt(a.close, 2) + '</b>'
      + '    <span class="' + cls(a.distEma8Pct) + '">vs EMA8 ' + fmtPct(a.distEma8Pct) + '</span>'
      + '  </div>'

      + '  <div class="cm-rows">'
      + '    <div class="cm-row"><span>EMA8 / EMA21</span><b>' + fmt(a.ema8, 2) + ' / ' + fmt(a.ema21, 2) + '</b></div>'
      + '    <div class="cm-row"><span>SMA50 / 100 / 200</span><b>'
      + fmt(a.sma50, 2) + ' / ' + fmt(a.sma100, 2) + ' / ' + fmt(a.sma200, 2) + '</b></div>'
      + maState
      + '    <div class="cm-row"><span>斐波那契位置</span><b>' + SA.esc(a.fibZone || '—') + '</b></div>'
      + '    <div class="cm-row"><span>未回補缺口</span>' + gapTxt + '</div>'
      + '    <div class="cm-row"><span>Inside Bar</span><b>' + (a.insideBarCount || 0) + ' 根</b></div>'
      + volState
      + '  </div>'

      + items
      + '</article>';
  }

  /* ---------------- 雙軌解讀：指數走勢 × K 線技術 ---------------- */

  var AGREEMENT = {
    confirm: { txt: '兩軌印證', cls: 'ag-confirm' },
    conflict: { txt: '兩軌衝突', cls: 'ag-conflict' },
    mixed: { txt: '一軌中性', cls: 'ag-mixed' },
  };

  var BIAS = { bull: '偏多', bear: '偏空', neutral: '中性' };

  function dualHtml(rows) {
    if (!rows || !rows.length) return '';
    return ''
      + '<h2 class="cm-h2">雙軌解讀：指數走勢 × K 線技術</h2>'
      + '<p class="cm-dual-lead">左軌看「相對位置」（均線結構、斐波那契區間、量能），'
      + '右軌看「當根形態」（Inside Bar、吞噬、影線、區間壓縮）。'
      + '兩軌同向為印證，反向則標為衝突——衝突才是需要人工判斷的地方。</p>'
      + '<div class="cm-dual-list">'
      + rows.map(function (r) {
        var ag = AGREEMENT[r.agreement] || AGREEMENT.mixed;
        return ''
          + '<article class="cm-dualcard">'
          + '  <div class="cm-dual-head">'
          + '    <span class="cm-dual-key">' + SA.esc(r.label) + '</span>'
          + '    <span class="cm-dual-score">' + (r.score === null ? '—' : r.score + '/10') + '</span>'
          + '    <span class="cm-dual-ag ' + ag.cls + '">' + ag.txt + '</span>'
          + '  </div>'
          + '  <div class="cm-dual-cols">'
          + '    <div class="cm-dual-col">'
          + '      <div class="cm-dual-colhead">'
          + '        <span>指數走勢軌</span>'
          + '        <b class="bias-' + r.idxBias + '">' + (BIAS[r.idxBias] || r.idxBias) + '</b>'
          + '      </div>'
          + '      <ul>' + r.idxPoints.map(function (p) {
            return '<li>' + SA.esc(p) + '</li>';
          }).join('') + '</ul>'
          + '    </div>'
          + '    <div class="cm-dual-col">'
          + '      <div class="cm-dual-colhead">'
          + '        <span>K 線技術軌</span>'
          + '        <b class="bias-' + r.klineBias + '">' + (BIAS[r.klineBias] || r.klineBias) + '</b>'
          + '      </div>'
          + '      <ul>' + r.klinePoints.map(function (p) {
            return '<li>' + SA.esc(p) + '</li>';
          }).join('') + '</ul>'
          + '    </div>'
          + '  </div>'
          + '  <p class="cm-dual-note">' + SA.esc(r.note) + '</p>'
          + '</article>';
      }).join('')
      + '</div>';
  }

  /* ---------------- 三層證據 ---------------- */

  function verdictHtml(v) {
    if (!v || !v.layers || !v.layers.length) return '';
    var map = { bull: '偏多', bear: '偏空', neutral: '中性', na: '無資料' };
    var clsMap = { bull: 'lv-bull', bear: 'lv-bear', neutral: 'lv-neu', na: 'lv-na' };

    return ''
      + '<section class="cm-verdict">'
      + '  <h2 class="cm-h2">三層證據裁決</h2>'
      + '  <p class="cm-verdict-lead">' + SA.esc(v.text) + '</p>'
      + '  <div class="cm-layers">'
      + v.layers.map(function (l, i) {
        return ''
          + '<div class="cm-layercard ' + (clsMap[l.bias] || 'lv-na') + '">'
          + '  <div class="cm-layercard-top">'
          + '    <span class="cm-layer-idx">' + (i + 1) + '</span>'
          + '    <span class="cm-layer-name">' + SA.esc(l.layer) + '</span>'
          + '    <span class="cm-layer-bias">' + SA.esc(map[l.bias] || l.bias) + '</span>'
          + '  </div>'
          + '  <div class="cm-layer-src">' + SA.esc(l.source) + '</div>'
          + '  <p class="cm-layer-detail">' + SA.esc(l.detail) + '</p>'
          + '  <div class="cm-layer-weight">權重可信度：' + SA.esc(l.weight) + '</div>'
          + '</div>';
      }).join('')
      + '  </div>'
      + '  <p class="cm-priority">衝突取捨原則：<b>結構 &gt; 資金 &gt; 情緒</b>。'
      + '    情緒是最快翻轉的一層，結構最慢；三層同向才算共振，'
      + '    任一層反對即降級處理。</p>'
      + '</section>';
  }

  /* ---------------- 渲染 ---------------- */

  function render() {
    var d = state.data;

    // 載入中
    if (state.loading && !d) {
      $('cmxSummary').innerHTML = '<div class="cm-state cm-state-loading">正在取得五檔行情並計算四工具…</div>';
      return;
    }

    // 資料故障
    if (state.error) {
      $('cmxSummary').innerHTML = ''
        + '<div class="cm-state cm-state-error">'
        + '  <b>取數失敗</b>'
        + '  <p>' + SA.esc(state.error) + '</p>'
        + '  <button type="button" class="cm-btn" id="cmxRetry">重試</button>'
        + '</div>';
      var rb = $('cmxRetry');
      if (rb) rb.addEventListener('click', function () { load(true); });
      return;
    }

    // 本來就沒有 / 資料不足
    if (!d || d.ok === false) {
      $('cmxSummary').innerHTML = ''
        + '<div class="cm-state cm-state-empty">'
        + '  <b>本次無法判定大盤環境</b>'
        + '  <p>' + SA.esc((d && d.summary) || (d && d.error) || '五檔中可用者不足兩檔。') + '</p>'
        + '</div>';
      return;
    }

    // 正常
    $('cmxSummary').innerHTML = ''
      + '<div class="cm-summary">'
      + '  <div class="cm-summary-tag">結論先行</div>'
      + '  <p class="cm-summary-text">' + SA.esc(d.summary || '') + '</p>'
      + '</div>';

    var meta = $('cmxMeta');
    if (meta) {
      var age = d.cacheAgeMs ? Math.round(d.cacheAgeMs / 1000) + ' 秒前快取' : '即時取得';
      meta.innerHTML = '產生於 ' + SA.esc(String(d.generatedAt || '').slice(0, 19).replace('T', ' '))
        + ' · ' + age + ' · 耗時 ' + (d.elapsedMs || 0) + 'ms';
    }

    /* 圖：用 nonce 破快取，讓「重新整理」真的拿到新圖 */
    var wrap = $('cmxChartWrap');
    if (wrap) {
      var src = '/api/confluence/chart.png?v=' + (state.imgNonce || Date.now());
      wrap.innerHTML = ''
        + '<img class="cm-chart" src="' + src + '" alt="ES / NQ / YM / SOX 與 VIX 的四工具合成圖">'
        + '<div class="cm-chart-hint" id="cmxChartHint">圖片載入中…</div>';
      var img = wrap.querySelector('img');
      if (img) {
        img.addEventListener('load', function () {
          var h = $('cmxChartHint');
          if (h) h.style.display = 'none';
        });
        img.addEventListener('error', function () {
          var h = $('cmxChartHint');
          if (h) h.textContent = '圖表載入失敗（可能是繪製端暫時異常，診斷數據仍可參考下方卡片）';
        });
      }
    }

    var fig = $('cmxFigcap');
    if (fig) {
      fig.innerHTML = '圖說：上排為 VIX（反向情緒濾網），中排 ES / NQ，下排 YM / SOX。'
        + '每張子圖疊四工具 —— 五條均線（EMA8 藍 / EMA21 橙 / SMA50 綠 / SMA100 深橙 / SMA200 紅）、'
        + '八階斐波那契（.5 與 .618 提亮為白線）、藍色平行通道（白虛線為中軸）、'
        + '白框為未回補缺口、青色倒三角為 Inside Bar。'
        + '右上角數字為 10 分制共振評分。';
    }

    var grid = $('cmxGrid');
    if (grid) {
      var labels = d.labels || {};
      var weights = d.weights || {};
      grid.innerHTML = ORDER.map(function (k) {
        return cardHtml(d.assets[k], labels[k] || {}, weights);
      }).join('');
    }

    var dual = $('cmxDual');
    if (dual) dual.innerHTML = dualHtml(d.dualTrack);

    var layer = $('cmxLayer');
    if (layer) layer.innerHTML = verdictHtml(d.verdict);
  }

  /* ---------------- 取數 ---------------- */

  function load(force) {
    if (state.loading) return;
    state.loading = true;
    state.error = null;
    if (force) state.imgNonce = Date.now();
    render();

    var url = '/api/confluence' + (force ? '?refresh=1' : '');
    SA.api(url).then(function (d) {
      state.data = d;
      state.lastAt = Date.now();
      state.loading = false;
      render();
    }).catch(function (e) {
      state.loading = false;
      state.error = (e && e.message) || '網路或伺服器錯誤';
      render();
    });
  }

  /* ---------------- 進場 ---------------- */

  function onConfluence() {
    var host = $('viewConfluence');
    if (!host) return;
    // 只建一次骨架，重複進入不重繪整頁（避免圖片閃爍）
    if (!host.dataset.built) {
      host.innerHTML = shell();
      host.dataset.built = '1';
      var btn = $('cmxRefresh');
      if (btn) btn.addEventListener('click', function () { load(true); });
    }
    // 10 分鐘內且有資料就不重打上游（與伺服器端快取節奏一致）
    var stale = !state.data || Date.now() - state.lastAt > 10 * 60 * 1000;
    if (stale) load(false);
    else render();
  }

  SA.confluence = { onConfluence: onConfluence, load: load, state: state };
  SA.onRoute({ onConfluence: onConfluence });
}(window));
