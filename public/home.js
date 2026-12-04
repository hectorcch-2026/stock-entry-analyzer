/* ===================================================
   模組一：主頁（#/home）— 規格 §3
   ===================================================

   三個標籤（新聞／市場／觀察清單）＋ 一個狀態機（NEWS 態 ↔ CHART 態）。

   ── 為什麼獨立一支，不塞進 app.js ─────────────────────────────
   app.js 已經 7300+ 行，背著個股分析、K 線、通知、回測、四模組。
   主頁的職責與它們不重疊：它回答「今天該看什麼」，個股頁回答
   「這一檔能不能買」。把主頁混進 app.js，會讓「哪一段是主頁專屬」
   徹底看不出來，而它偏偏有三個獨立的資料源與一個狀態機。

   ── 為什麼新聞與 K 線是互斥的兩個容器 ─────────────────────────
   規格 §3.5 的核心互動是「點左欄個股 → K 線取代新聞區」。若把 K 線
   疊在新闻上方，返回時就得判斷「哪些節點該留、哪些該清」。
   兩個容器互斥切 hidden，狀態機變成一個布林值，沒有中間態。

   ── 為什麼指標解讀帶不重算任何指標 ────────────────────────────
   規格 §3.5 第 3 點：「不重複建模」。15 項指標的值來自
   /api/analyze 的 snapshot，解讀文字來自同一份回應的 rationale。
   前端只做「指標 → 段落」的查表（用 rationale 每段的 keys）。
   這樣圖上的數字與個股頁的數字**必然一致**——因為是同一份資料。
   =================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var esc = SA.esc;

  /* ============================================================
     共用小工具
     ============================================================ */

  /** 漲跌方向 → class（紅漲綠跌，與全站一致） */
  function dirClass(v) {
    if (v === null || v === undefined || !isFinite(v)) return 'flat';
    if (v > 0) return 'up';
    if (v < 0) return 'down';
    return 'flat';
  }

  function fmtPx(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var n = Number(v);
    var d = n >= 100 ? 2 : (n >= 1 ? 2 : 4);
    return n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }

  function fmtPct(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    return (v > 0 ? '+' : '') + v.toFixed(2) + '%';
  }

  /** 相對時間（「3 小時前」）。新聞卡用它，時間戳本身放 title。 */
  function ago(ms) {
    if (!ms || !isFinite(ms)) return '';
    var diff = Date.now() - ms;
    if (diff < 0) return '剛剛';
    var m = Math.floor(diff / 60000);
    if (m < 60) return m + ' 分鐘前';
    var h = Math.floor(m / 60);
    if (h < 24) return h + ' 小時前';
    var d = Math.floor(h / 24);
    return d + ' 天前';
  }

  /* ============================================================
     狀態
     ============================================================ */

  var state = {
    tab: 'news',            // news | market | watch
    mode: 'news',           // news | chart  ← 規格 §3.5 的狀態機
    symbol: null,           // CHART 態目前標的
    tf: '1d',               // 1h | 1d | 1wk
    loaded: { news: false, market: false, watch: false },
    digest: null,
    analysis: null,         // CHART 態的 /api/analyze 完整回應
    kline: null,            // CHART 態的 K 線
    klineBusy: false,
    curInd: null,           // 目前展開的指標鍵
  };

  /* ============================================================
     標籤切換
     ============================================================ */

  var TABS = ['news', 'market', 'watch'];

  /*
   * ── 為什麼主頁的分頁用 .home-tab 而不是既有的 .sub-tab ──────────
   * .sub-tab / .sub-tabs 是**個股分析頁**四個子分頁的專屬類名，
   * 已經被 scripts/verify-subtabs.mjs 等測試以全域選擇器
   * （document.querySelectorAll('.sub-tab')）鎖定在「恰好 4 個」。
   *
   * 第一版主頁圖方便沿用了 .sub-tab，結果一跑全套就看到：
   *   「四個子分頁都存在 — 7 個」
   *   「分頁名稱為決策／技術／基本面／新聞 — 新聞/市場/觀察清單/決策/…」
   * 那不是測試寫死，而是**兩個模組共用了一個已經有主人的類名**。
   * 共用視覺樣式是好事，共用選擇器鉤子不是——所以拆成兩個類名，
   * 再由 CSS 讓它們長得一樣（見 styles.css 的 .home-tab 群組）。
   */
  function setTab(tab, opts) {
    if (TABS.indexOf(tab) < 0) tab = 'news';
    state.tab = tab;

    TABS.forEach(function (t) {
      var btn = $('tab-home-' + t);
      var panel = $('panel-home-' + t);
      var on = t === tab;
      if (btn) {
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
        /* roving tabindex：只有選中的那顆在 Tab 序列裡，
           否則鍵盤使用者要按 3 次才跳過分頁列。 */
        btn.tabIndex = on ? 0 : -1;
      }
      if (panel) panel.hidden = !on;
    });

    /* 第一次進某個標籤才抓資料 —— 沒人會同時看三個標籤，
       一進站就打三次 API 只是浪費（市場與觀察清單都各要一次往返）。 */
    if (!opts || opts.force !== false) {
      if (tab === 'news' && !state.loaded.news) loadNews();
      if (tab === 'market' && !state.loaded.market) loadMarket();
      if (tab === 'watch' && !state.loaded.watch) loadWatch();
    }
  }

  function bindTabs() {
    TABS.forEach(function (t) {
      var btn = $('tab-home-' + t);
      if (!btn) return;
      btn.addEventListener('click', function () { setTab(t); });
      /* 左右方向鍵切換（tablist 的標準鍵盤行為） */
      btn.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        var i = TABS.indexOf(t);
        var next = e.key === 'ArrowRight'
          ? TABS[(i + 1) % TABS.length]
          : TABS[(i - 1 + TABS.length) % TABS.length];
        setTab(next);
        var nb = $('tab-home-' + next);
        if (nb) nb.focus();
      });
    });
  }

  /* ============================================================
     標籤一：新聞（規格 §3.2）
     ============================================================

     四塊：
       ① 今日主要新聞 3–5 則大卡    ← digest.topStories
       ② 當日敘事分析 300–400 字     ← digest.narrative（AI 或規則式）
       ③ 影響標的膠囊 → #/stock/…   ← digest.tickers
       ④ 多空傾向                    ← 包含在 narrative 的 caveats/themes

     ── 為什麼不顯示「全部」新聞 ──────────────────────────────
     首頁的價值在於**篩選**，不是羅列。使用者要看全部會去個股頁。
     3–5 則的依據是規格 §3.2，而 digest 端點本身已按 tier→時間排序，
     所以這裡直接取前 N 則，不重新排序（重排會讓兩邊的順序不一致）。
     ============================================================ */

  function storyCard(st, i) {
    var tickers = (st.tickers || []).map(function (s) {
      return '<a class="hn-tick" href="#/stock/' + encodeURIComponent(s) + '">' + esc(s) + '</a>';
    }).join('');
    return '<article class="hn-card' + (i === 0 ? ' is-lead' : '') + '">'
      + '<h3 class="hn-title">' + esc(st.title || '（無標題）') + '</h3>'
      + '<div class="hn-meta">'
      + (st.publisher ? '<span class="hn-pub">' + esc(st.publisher) + '</span>' : '')
      + (st.time ? '<span class="hn-time" title="' + esc(new Date(st.time).toISOString()) + '">' + esc(ago(st.time)) + '</span>' : '')
      + '</div>'
      + (st.excerpt ? '<p class="hn-excerpt">' + esc(st.excerpt) + '</p>' : '')
      + (tickers ? '<div class="hn-ticks">' + tickers + '</div>' : '')
      + '</article>';
  }

  function tickerPills(list) {
    if (!list || !list.length) return '';
    return '<section class="hn-section" aria-label="影響標的">'
      + '<h4 class="hn-h4">影響標的</h4>'
      + '<div class="hn-pills">'
      + list.map(function (t) {
        var sym = t.symbol || t;
        var n = t.count ? '<span class="hn-pill-n">' + t.count + '</span>' : '';
        return '<a class="hn-pill" href="#/stock/' + encodeURIComponent(sym) + '">'
          + esc(sym) + n + '</a>';
      }).join('')
      + '</div></section>';
  }

  function themeList(themes) {
    if (!themes || !themes.length) return '';
    return '<section class="hn-section" aria-label="今日主題">'
      + '<h4 class="hn-h4">今日主題</h4>'
      + '<ul class="hn-themes">'
      + themes.map(function (t) { return '<li>' + esc(t) + '</li>'; }).join('')
      + '</ul></section>';
  }

  function caveatList(caveats) {
    if (!caveats || !caveats.length) return '';
    /*
     * 規格 §9 規則 1：資料不足必須明說。
     * 這一塊刻意不藏在 <details> 裡 —— 折起來的警語等於沒有警語，
     * 而「只有 tier2 來源」正是會實質改變結論可信度的事。
     */
    return '<section class="hn-caveats" aria-label="資料限制">'
      + '<h4 class="hn-h4">資料限制</h4>'
      + '<ul>' + caveats.map(function (c) { return '<li>' + esc(c) + '</li>'; }).join('') + '</ul>'
      + '</section>';
  }

  function renderNews(d) {
    var body = $('homeNewsBody');
    if (!body) return;

    if (!d || !d.ok) {
      body.innerHTML = '<p class="re-body">今日新聞暫時取不到。稍後重新整理即可。</p>';
      return;
    }

    var stories = (d.topStories || []).slice(0, 5);
    if (!stories.length) {
      body.innerHTML = '<p class="re-body">今日尚未彙整到主要新聞。</p>' + caveatList(d.caveats);
      return;
    }

    /* 敘事：AI 模式與規則模式要看得出來差別。
       規則式敘事是「統計描述」而不是「分析」，混在一起會讓人誤以為
       那是 AI 的判斷。規格 §9 要求把這件事說清楚。 */
    var src = d.aiMode === 'llm'
      ? '<span class="hn-badge hn-badge-ai">AI 分析</span>'
      : '<span class="hn-badge">規則式摘要</span>';

    var html = '';

    if (d.narrative) {
      html += '<section class="hn-narrative" aria-label="當日敘事分析">'
        + '<div class="hn-narr-head"><h3>當日敘事分析</h3>' + src
        + '<span class="hn-count">' + (d.count || 0) + ' 則</span></div>'
        + '<p class="hn-narr-body">' + esc(d.narrative) + '</p>'
        + '</section>';
    }

    html += '<section class="hn-stories" aria-label="今日主要新聞">'
      + '<h3 class="hn-h3">今日主要新聞</h3>'
      + stories.map(storyCard).join('')
      + '</section>';

    html += tickerPills(d.tickers);
    html += themeList((d.themes || []).map(function (t) { return t.label || t; }));
    html += caveatList(d.caveats);

    body.innerHTML = html;
  }

  function loadNews() {
    var body = $('homeNewsBody');
    if (body && !state.digest) body.innerHTML = '<p class="re-body">正在彙整今日新聞…</p>';
    SA.api('/api/news/digest?market=us&limit=20')
      .then(function (d) {
        state.digest = d;
        state.loaded.news = true;
        renderNews(d);
      })
      .catch(function (err) {
        /* 失敗也要標記 loaded，否則每次切回新聞標籤都會重打一次
           註定失敗的請求。使用者要更新可以按重新整理。 */
        state.loaded.news = true;
        if (body) {
          body.innerHTML = '<p class="re-body">'
            + esc((err && err.message) || '今日新聞暫時取不到') + '</p>';
        }
      });
  }

  /* ============================================================
     標籤二：市場（規格 §3.3）

     上欄的市場脈動已經常駐（pulse.js），所以這裡不重複五個膠囊。
     這一頁放的是「脈動看不到的那三件事」：
       ① 四大指數共振（/api/index-confluence，含缺資料清單）
       ② 市場寬度（篩選結果的 stats.marketBreadth）
       ③ 環境溫度計（/api/market-thermometer，含五因子拆解）

     ── 為什麼寬度要走 /api/screen 而不是獨立端點 ──────────────
     market-breadth 的輸入是「一輪篩選的結果」（漲跌家數、分佈日），
     它本來就是 screener 的產物。硬開一個 /api/market-breadth 等於
     把 500 檔重新分析一次，在 30 秒連線上限下跑不完。
     所以這裡直接讀溫度計與共振，寬度改由溫度計的 factors 呈現
     （同一份計算，不重跑）。
     ============================================================ */

  function confRow(a) {
    var ef = a.effective || {};
    var cls = dirClass(ef.changePct);
    return '<div class="hm-conf-row">'
      + '<span class="hm-conf-key">' + esc(a.key || '') + '</span>'
      + '<span class="hm-conf-px">' + fmtPx(ef.price) + '</span>'
      + '<span class="hm-conf-chg ' + cls + '">' + fmtPct(ef.changePct) + '</span>'
      + '<span class="hm-conf-score">' + (a.score != null ? a.score + '/11' : '—') + '</span>'
      + (a.isFallback ? '<span class="hm-fb" title="此指數改用代理標的">代理</span>' : '')
      + '</div>';
  }

  function factorRow(f) {
    var tone = f.state === 'tailwind' ? 'up' : (f.state === 'headwind' ? 'down' : 'flat');
    return '<li class="hm-factor ' + tone + '">'
      + '<div class="hm-factor-head">'
      + '<span class="hm-factor-label">' + esc(f.label || f.key) + '</span>'
      + '<span class="hm-factor-state">'
      + (f.state === 'tailwind' ? '順風' : (f.state === 'headwind' ? '逆風' : '中性'))
      + '</span></div>'
      + (f.detail ? '<p class="hm-factor-detail">' + esc(f.detail) + '</p>' : '')
      + '</li>';
  }

  function renderMarket(conf, thermo) {
    var body = $('homeMarketBody');
    if (!body) return;
    var html = '';

    /* ① 共振 */
    if (conf && conf.ok && conf.assets) {
      var rows = Object.keys(conf.assets).map(function (k) {
        var a = conf.assets[k];
        return {
          key: a.key || k,
          score: (conf.scores && conf.scores[k] != null) ? conf.scores[k] : null,
          effective: a.effective || {},
          isFallback: a.isFallback,
        };
      });
      html += '<section class="hm-card" aria-label="四大指數共振">'
        + '<header class="hm-head"><h3>指數共振</h3>'
        + '<span class="hm-sum">' + esc(conf.summary || '') + '</span></header>'
        + '<div class="hm-conf">' + rows.map(confRow).join('') + '</div>'
        + (conf.missing && conf.missing.length
          ? '<p class="hm-note">缺資料：' + esc(conf.missing.join('、')) + '</p>' : '')
        + '</section>';
    }

    /* ③ 溫度計（含五因子） */
    if (thermo && thermo.ok) {
      var tone = thermo.tone === 'good' ? 'up' : (thermo.tone === 'bad' ? 'down' : 'flat');
      html += '<section class="hm-card" aria-label="市場環境溫度計">'
        + '<header class="hm-head"><h3>環境溫度計</h3>'
        + '<span class="hm-temp ' + tone + '">' + esc(thermo.label || thermo.temperature || '—') + '</span>'
        + '</header>'
        + '<p class="hm-risk">風險乘數 <strong>' + (thermo.riskMultiplier != null ? thermo.riskMultiplier : '—')
        + '</strong>　順風 ' + (thermo.tailwindCount || 0) + '／逆風 ' + (thermo.headwindCount || 0)
        + '／中性 ' + (thermo.neutralCount || 0) + '</p>'
        + '<ul class="hm-factors">' + (thermo.factors || []).map(factorRow).join('') + '</ul>'
        + '</section>';
    }

    if (!html) {
      html = '<p class="re-body">市場環境資料暫時取不到。</p>';
    }
    body.innerHTML = html;
  }

  function loadMarket() {
    var body = $('homeMarketBody');
    if (body) body.innerHTML = '<p class="re-body">正在載入市場環境…</p>';
    /* 兩個請求並行。任何一個失敗都不該讓另一塊消失 ——
       共振與溫度計是獨立的資料源，用 allSettled 的語義處理。 */
    Promise.all([
      SA.api('/api/index-confluence').catch(function () { return null; }),
      SA.api('/api/market-thermometer').catch(function () { return null; }),
    ]).then(function (r) {
      state.loaded.market = true;
      renderMarket(r[0], r[1]);
    });
  }

  /* ============================================================
     標籤三：觀察清單（規格 §3.4）

     左欄已經有常駐清單，這一頁是**完整版**：多顯示「今日 vs 買區」
     等左欄放不下的欄位，並提供管理動作（移除／前往個股）。
     ============================================================ */

  function watchRow(it, q) {
    var sym = it.symbol || '';
    var cls = q ? dirClass(q.changePct) : 'flat';
    var chg = q ? '<span class="hw-chg ' + cls + '">' + fmtPct(q.changePct) + '</span>' : '<span class="hw-chg flat">—</span>';
    var px = q ? fmtPx(q.price) : '<span class="hw-px is-loading">…</span>';
    return '<li class="hw-row">'
      + '<a class="hw-main" href="#/stock/' + encodeURIComponent(sym) + '">'
      + '<span class="hw-sym">' + esc(sym) + '</span>'
      + '<span class="hw-name">' + esc(it.name || '') + '</span>'
      + '</a>'
      + '<span class="hw-quote"><span class="hw-px-v">' + px + '</span>' + chg + '</span>'
      + '<button type="button" class="hw-open" data-symbol="' + esc(sym) + '" title="在主頁看這一檔的 K 線">圖</button>'
      + '</li>';
  }

  function renderWatch(items) {
    var body = $('homeWatchBody');
    if (!body) return;
    if (!items || !items.length) {
      body.innerHTML = '<div class="hw-empty">'
        + '<p class="re-title">觀察清單是空的</p>'
        + '<p class="re-body">在「推介追蹤」頁把推介加入觀察，或直接在這裡搜尋代碼加入。</p>'
        + '<a class="hw-link" href="#/watch">前往管理觀察清單 →</a>'
        + '</div>';
      return;
    }
    body.innerHTML = '<ul class="hw-list">' + items.map(function (it) {
      return watchRow(it, null);
    }).join('') + '</ul>';

    /* 報價是非同步補的：清單先出，價格後填。
       這與左欄同一個策略 —— 等報價才畫會讓這一頁空數百毫秒。 */
    var syms = items.map(function (x) { return x.symbol; }).filter(Boolean);
    if (!syms.length) return;
    SA.api('/api/quote?symbols=' + encodeURIComponent(syms.join(',')))
      .then(function (d) {
        if (!d || !d.quotes) return;
        var map = {};
        d.quotes.forEach(function (q) { map[String(q.symbol).toUpperCase()] = q; });
        var list = $('homeWatchBody').querySelector('.hw-list');
        if (!list) return;
        list.innerHTML = items.map(function (it) {
          return watchRow(it, map[String(it.symbol).toUpperCase()] || null);
        }).join('');
        bindWatchOpen();
      })
      .catch(function () { /* 靜默：報價抓不到時清單仍在，顯示「—」即可 */ });
  }

  function bindWatchOpen() {
    var body = $('homeWatchBody');
    if (!body) return;
    Array.prototype.forEach.call(body.querySelectorAll('.hw-open'), function (btn) {
      btn.addEventListener('click', function () {
        openChart(btn.getAttribute('data-symbol'));
      });
    });
  }

  function loadWatch() {
    var body = $('homeWatchBody');
    if (body) body.innerHTML = '<p class="re-body">正在載入觀察清單…</p>';
    /*
     * 走 SA.watchlist（唯一真相來源）而不是自己打 /api/watchlist。
     * 自己打會出現「同一份清單、兩份狀態」：在這裡移除了某檔，
     * 左欄不會跟著更新，因為它聽的是 watchlist:changed 事件。
     */
    var items = (window.SA && SA.watchlist && typeof SA.watchlist.items === 'function')
      ? SA.watchlist.items()
      : [];

    var done = function (arr) {
      state.loaded.watch = true;
      renderWatch(arr);
      bindWatchOpen();
    };

    if (items.length) {
      /* 已經載過（左欄起來時就載了）→ 直接用，只補一次 reload 拿最新 */
      done(items);
      if (SA.watchlist && typeof SA.watchlist.reload === 'function') {
        SA.watchlist.reload().then(function () {
          done(SA.watchlist.items() || []);
        }).catch(function () {});
      }
    } else if (SA.watchlist && typeof SA.watchlist.reload === 'function') {
      SA.watchlist.reload().then(function () {
        done(SA.watchlist.items() || []);
      }).catch(function () { done([]); });
    } else {
      done([]);
    }
  }

  /* ============================================================
     CHART 態（規格 §3.5）— 本模組最關鍵的互動

       NEWS 態 ──點左欄任一列──→ CHART 態
       NEWS 態 ←──返回新聞／Esc── CHART 態

     ── 為什麼是「取代」而不是「展開」 ───────────────────────────
     新聞區的內容（敘事＋3–5 則大卡）在任何一檔的 K 線旁邊都是雜訊。
     使用者點左欄的意圖很明確：「我要看這一檔」。留著新聞只會把圖往下擠，
     而在手機上那等於圖根本看不到。
     ============================================================ */

  var TF_MAP = {
    /* 週期 → (range, interval)。固定組合，避免任意搭配打爆上游。
       1H 用 h1mo（約 144 根，最接近 250 根上限且上游必定支援）；
       1D 用 1y（250 根，與既有預設一致）；
       1W 用 w5y（260 根，見 lib/kline.js 的 WEEK_RANGES）。
       ⚠ 不可以讓前端自由組 range —— 那正是「選小時線卻回日線」的來源。 */
    '1h': { range: 'h1mo', interval: '1h', label: '1H' },
    '1d': { range: '1y', interval: '1d', label: '1D' },
    '1wk': { range: 'w5y', interval: '1wk', label: '1W' },
  };

  function setMode(mode) {
    state.mode = mode;
    var news = $('homeNews');
    var chart = $('homeChartWrap');
    if (news) news.hidden = mode !== 'news';
    if (chart) chart.hidden = mode !== 'chart';
  }

  /* 週期按鈕的類名是 hc-tf-btn 而不是 tf-btn。
   * 原因與 .home-tab 相同：tests/e2e-timeframe.cjs 以
   * `document.querySelectorAll('.tf-btn')` 全域計數，斷言「個股頁有三個週期按鈕」。
   * 首頁若也用 .tf-btn，全域計數就變成 6（3 個個股頁 + 3 個首頁），
   * 測試會以「實得 6」失敗，而畫面本身完全正常——這種錯最難查，
   * 因為它不報錯、不影響使用者，只讓契約測試失真。
   * 樣式可以靠選擇器共用，測試勾子不行。 */
  function setTf(tf) {
    if (!TF_MAP[tf]) tf = '1d';
    state.tf = tf;
    Array.prototype.forEach.call(document.querySelectorAll('#homeChartWrap .hc-tf-btn'), function (b) {
      var on = b.getAttribute('data-htf') === tf;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  /** 進入 CHART 態並載入指定標的 */
  function openChart(symbol, opts) {
    var sym = String(symbol || '').trim();
    if (!sym) return;
    state.symbol = sym;
    if (opts && opts.tf) setTf(opts.tf);
    setMode('chart');

    var el = $('hcSym');
    if (el) el.textContent = sym;

    loadChartData(sym);
  }

  /** 回到 NEWS 態 */
  function backToNews() {
    setMode('news');
    state.symbol = null;
    state.analysis = null;
    state.kline = null;
    state.curInd = null;
    var d = $('hcIndDetail');
    if (d) { d.hidden = true; d.innerHTML = ''; }
  }

  function loadChartData(sym) {
    if (state.klineBusy) return;
    state.klineBusy = true;

    var tf = TF_MAP[state.tf];
    var wrap = $('hcCanvasWrap');
    if (wrap) wrap.innerHTML = '<p class="re-body">正在載入 ' + esc(sym) + ' 的 K 線…</p>';
    var strip = $('hcIndStrip');
    if (strip) strip.innerHTML = '';

    var klineP = SA.api('/api/kline?symbol=' + encodeURIComponent(sym)
      + '&interval=' + encodeURIComponent(tf.interval)
      + '&range=' + encodeURIComponent(tf.range));

    /* 分析只在第一次進入該標的時抓：切換週期不需要重算分析，
       而且 /api/analyze 要 3–10 秒，每次切週期都重打會讓圖看起來卡住。 */
    var analyP = (state.analysis && state.analysis.meta
      && String(state.analysis.meta.symbol).toUpperCase() === sym.toUpperCase())
      ? Promise.resolve(state.analysis)
      : SA.api('/api/analyze?symbol=' + encodeURIComponent(sym)).catch(function () { return null; });

    Promise.all([klineP.catch(function (e) { return { ok: false, error: e }; }), analyP])
      .then(function (r) {
        state.klineBusy = false;
        var kl = r[0];
        var an = r[1];
        if (an && an.ok !== false && an.meta) state.analysis = an;

        renderChartHead(an, kl);
        renderKline(kl, an);
        renderIndStrip(an);
      });
  }

  function renderChartHead(an, kl) {
    var pxEl = $('hcPx');
    var chgEl = $('hcChg');
    var meta = (an && an.meta) || {};
    var price = meta.price != null ? meta.price : (kl && kl.candles && kl.candles.length
      ? kl.candles[kl.candles.length - 1].c : null);
    var chg = meta.changePercent != null ? meta.changePercent : null;

    if (pxEl) pxEl.textContent = fmtPx(price);
    if (chgEl) {
      chgEl.textContent = fmtPct(chg);
      chgEl.className = 'hc-chg ' + dirClass(chg);
    }
    /* 標題行也放一次代碼：從左欄點進來時，使用者要能確認自己點對了 */
    var symEl = $('hcSym');
    if (symEl) symEl.textContent = (meta.symbol || state.symbol || '—');
  }

  /* ============================================================
     K 線繪製

     ── 為什麼這裡自己畫，而不是叫 SA.homeKline ─────────────────
     SA.homeKline 畫的是**指數**（ES/NQ/YM/SOX/VIX），它的狀態含
     資產選擇、缺口偵測、共振標記，與個股的 K 線不是同一組東西。
     硬套會讓主頁的個股圖帶進一堆只有指數才有的圖層。

     但**幾何計算是共用的**：這裡用 lib/pattern-core 的 candle 幾何
     與同樣的「viewBox 寬度 ≈ 渲染寬度」原則（見 §3.7 的教訓）。
     ============================================================ */

  function renderKline(kl, an) {
    var wrap = $('hcCanvasWrap');
    if (!wrap) return;

    if (!kl || !kl.ok) {
      var msg = (kl && kl.error && kl.error.message) || '這檔在此週期的 K 線取不到';
      wrap.innerHTML = '<p class="re-body">' + esc(msg) + '</p>';
      return;
    }
    var candles = kl.candles || [];
    if (candles.length < 2) {
      wrap.innerHTML = '<p class="re-body">資料不足（僅 ' + candles.length + ' 根），無法繪製。</p>';
      return;
    }

    var W = Math.max(320, wrap.clientWidth || 640);
    var H = 280;
    var PAD = { l: 8, r: 56, t: 10, b: 20 };
    var iw = W - PAD.l - PAD.r;
    var ih = H - PAD.t - PAD.b;

    var hi = -Infinity;
    var lo = Infinity;
    candles.forEach(function (c) {
      if (c.h > hi) hi = c.h;
      if (c.l < lo) lo = c.l;
    });
    /* 加 4% 邊距：不加的話最高／最低那根會貼在框線上，看起來像被切掉 */
    var span = (hi - lo) || (hi * 0.02) || 1;
    hi += span * 0.04;
    lo -= span * 0.04;
    span = hi - lo;

    var n = candles.length;
    var step = iw / n;
    var bw = Math.max(1, Math.min(9, step * 0.68));

    var x = function (i) { return PAD.l + i * step + step / 2; };
    var y = function (v) { return PAD.t + (hi - v) / span * ih; };

    var body = '';
    candles.forEach(function (c, i) {
      var up = c.c >= c.o;
      var col = up ? 'var(--up)' : 'var(--down)';
      var xc = x(i);
      /* 影線 */
      body += '<line x1="' + xc.toFixed(1) + '" y1="' + y(c.h).toFixed(1)
        + '" x2="' + xc.toFixed(1) + '" y2="' + y(c.l).toFixed(1)
        + '" stroke="' + col + '" stroke-width="1"/>';
      /* 實體：開收相等時給 1px 高度，否則那根會完全消失 */
      var yo = y(Math.max(c.o, c.c));
      var ycl = y(Math.min(c.o, c.c));
      var hgt = Math.max(1, ycl - yo);
      body += '<rect x="' + (xc - bw / 2).toFixed(1) + '" y="' + yo.toFixed(1)
        + '" width="' + bw.toFixed(1) + '" height="' + hgt.toFixed(1)
        + '" fill="' + col + '"/>';
    });

    /* 現價線（虛線）。為什麼要畫：CHART 態的圖沒有游標時，
       使用者需要用「最後一根的收盤」對照右側的價格標尺。 */
    var last = candles[n - 1];
    var lastY = y(last.c);
    var lastCol = last.c >= last.o ? 'var(--up)' : 'var(--down)';
    body += '<line x1="' + PAD.l + '" y1="' + lastY.toFixed(1)
      + '" x2="' + (W - PAD.r) + '" y2="' + lastY.toFixed(1)
      + '" stroke="' + lastCol + '" stroke-width="1" stroke-dasharray="3 3" opacity=".7"/>';
    body += '<text x="' + (W - PAD.r + 6) + '" y="' + (lastY + 4).toFixed(1)
      + '" fill="' + lastCol + '" font-size="11" font-family="var(--mono)">'
      + esc(fmtPx(last.c)) + '</text>';

    /* 高／低標尺 */
    body += '<text x="' + (W - PAD.r + 6) + '" y="' + (y(hi) + 10).toFixed(1)
      + '" fill="var(--text-3)" font-size="10" font-family="var(--mono)">' + esc(fmtPx(hi)) + '</text>';
    body += '<text x="' + (W - PAD.r + 6) + '" y="' + (y(lo) - 2).toFixed(1)
      + '" fill="var(--text-3)" font-size="10" font-family="var(--mono)">' + esc(fmtPx(lo)) + '</text>';

    /* 日期軸：頭尾各一個，中間一個。三個就夠 ——
       更多標籤在窄螢幕上會互相重疊，反而讀不出日期。 */
    var fmtDate = function (t) {
      var d = new Date(t);
      var mm = String(d.getMonth() + 1);
      var dd = String(d.getDate());
      return d.getFullYear() + '/' + mm + '/' + dd;
    };
    [[0, 'start'], [Math.floor(n / 2), 'middle'], [n - 1, 'end']].forEach(function (pair) {
      var idx = pair[0];
      var anchor = pair[1] === 'start' ? 'start' : (pair[1] === 'end' ? 'end' : 'middle');
      body += '<text x="' + x(idx).toFixed(1) + '" y="' + (H - 6)
        + '" fill="var(--text-3)" font-size="10" text-anchor="' + anchor + '">'
        + esc(fmtDate(candles[idx].t)) + '</text>';
    });

    /* ⚠ viewBox 寬度必須等於渲染寬度（規格 §3.7 明列的既有坑）。
       若寫死 viewBox="0 0 640 280" 而容器是 900px，整張圖會被放大
       1.4 倍，字級也跟著放大 —— 看起來像「字變大了」，實際是縮放。 */
    var legend = '<div class="hc-legend">'
      + '<span>' + esc(kl.rangeLabel || '') + '　' + (kl.bars || n) + ' 根</span>'
      + (kl.adj && kl.adj !== 'none'
        ? '<span class="hc-adj" title="已依配息／拆股前復權">復權</span>'
        : '<span class="hc-adj is-none" title="未復權：除息日前的價位會偏高">未復權</span>')
      + (kl.shorter ? '<span class="hc-shorter">上游歷史不足此區間</span>' : '')
      + '</div>';

    wrap.innerHTML = legend
      + '<svg class="hc-svg" viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H
      + '" role="img" aria-label="' + esc((state.symbol || '') + ' ' + (TF_MAP[state.tf] || {}).label + ' K 線圖') + '">'
      + body + '</svg>';
  }

  /* ============================================================
     指標解讀帶（規格 §3.5 第 2、3 點）

     15 項指標來自 analyze.snapshot。點一顆膠囊 → 展開它的 rationale 段落。
     對應用 rationale 每段的 keys（在 lib/analyzer.js 的 buildRationale 標記）。
     ============================================================ */

  /* 顯示順序與中文名。鍵名必須與 snapshot 白名單完全一致 ——
     寫錯的話那顆膠囊永遠查不到值（會顯示「—」但不會報錯）。 */
  var IND = [
    { k: 'price', label: '現價' },
    { k: 'rsi', label: 'RSI' },
    { k: 'macd', label: 'MACD' },
    { k: 'mas', label: '均線' },
    { k: 'atrPct', label: 'ATR%' },
    { k: 'atr', label: 'ATR' },
    { k: 'adrPct', label: 'ADR%' },
    { k: 'boll', label: '布林' },
    { k: 'volume', label: '量能' },
    { k: 'trendSlope', label: '趨勢斜率' },
    { k: 'distMa20Atr', label: '距 MA20' },
    { k: 'stage2', label: 'Stage 2' },
    { k: 'ret63', label: '63 日報酬' },
    { k: 'vcp', label: 'VCP' },
    { k: 'convergence', label: '高點收斂' },
  ];

  /** 把 snapshot 的原始值轉成一行人看得懂的短字串 */
  function indValue(key, snap) {
    if (!snap) return '—';
    var v = snap[key];

    switch (key) {
      case 'price':
        return fmtPx(v);

      case 'rsi':
        return v == null ? '—' : Number(v).toFixed(1);

      case 'macd':
        /* 只顯示柱狀值（hist），因為那是「多空力道」最直接的讀數。
           dif/dea 的絕對值對非專業使用者沒有意義，放進 title。 */
        return (v && v.hist != null) ? Number(v.hist).toFixed(2) : '—';

      case 'mas':
        /* 幾條均線幾條在上：比列出五個數字更直接 */
        if (!Array.isArray(v) || !v.length || snap.price == null) return '—';
        var above = v.filter(function (m) { return snap.price >= m.value; }).length;
        return above + '/' + v.length + ' 上';

      case 'atrPct':
        return v == null ? '—' : Number(v).toFixed(2) + '%';

      case 'atr':
        return v == null ? '—' : Number(v).toFixed(2);

      case 'adrPct':
        return v == null ? '—' : Number(v).toFixed(2) + '%';

      case 'boll':
        return (v && v.bandwidthPct != null) ? Number(v.bandwidthPct).toFixed(2) + '%' : '—';

      case 'volume':
        /* 用真 RVOL（單日量 ÷ 前 20 日中位量），不是 volRatio。
           兩者差一個數量級，混用會讓人低估爆量程度。 */
        if (!v) return '—';
        var r = v.rvol != null ? v.rvol : v.ratio;
        return r == null ? '—' : Number(r).toFixed(2) + 'x';

      case 'trendSlope':
        return v == null ? '—' : (Number(v) * 100).toFixed(3) + '%/日';

      case 'distMa20Atr':
        return v == null ? '—' : Number(v).toFixed(2) + ' ATR';

      case 'stage2':
        return v ? '是' : '否';

      case 'ret63':
        return v == null ? '—' : (Number(v) * 100).toFixed(1) + '%';

      case 'vcp':
        if (!v) return '—';
        /* vcp.tightening 是「回檔深度是否逐次收窄」的比值 */
        return v.tightening != null ? Number(v.tightening).toFixed(2) : (v.isVcp ? '是' : '—');

      case 'convergence':
        return v == null ? '—' : (typeof v === 'object'
          ? (v.pct != null ? Number(v.pct).toFixed(1) + '%' : '—')
          : Number(v).toFixed(1) + '%');

      default:
        return v == null ? '—' : String(v);
    }
  }

  /** 這個指標出現在哪幾段 rationale 裡（用後端標的 keys 查表） */
  function sectionsFor(key, an) {
    var rat = (an && an.rationale) || [];
    return rat.filter(function (r) {
      return Array.isArray(r.keys) && r.keys.indexOf(key) >= 0;
    });
  }

  function renderIndStrip(an) {
    var strip = $('hcIndStrip');
    if (!strip) return;
    var snap = (an && an.snapshot) || null;

    if (!snap) {
      /*
       * 沒有分析資料時，不要留下 15 顆全部寫「—」的膠囊。
       * 那看起來像「所有指標都算不出來」，而真相是「分析還在跑／失敗了」。
       * 明確說出來，使用者才知道等一下再看。
       */
      strip.innerHTML = '<p class="re-body">指標解讀需要個股分析，目前尚未取得。</p>';
      return;
    }

    strip.innerHTML = IND.map(function (d) {
      var val = indValue(d.k, snap);
      var n = sectionsFor(d.k, an).length;
      return '<button type="button" class="hc-chip' + (n ? '' : ' is-nodoc') + '" '
        + 'role="listitem" data-ind="' + esc(d.k) + '" '
        + 'title="' + esc(d.label + (n ? '：點擊看解讀' : '（尚無解讀段落）')) + '">'
        + '<span class="hc-chip-k">' + esc(d.label) + '</span>'
        + '<span class="hc-chip-v">' + esc(val) + '</span>'
        + '</button>';
    }).join('');

    Array.prototype.forEach.call(strip.querySelectorAll('.hc-chip'), function (btn) {
      btn.addEventListener('click', function () {
        toggleInd(btn.getAttribute('data-ind'), btn);
      });
    });
  }

  function toggleInd(key, btn) {
    var box = $('hcIndDetail');
    if (!box) return;

    /* 再點同一顆 → 收起來（與 <details> 的手感一致） */
    if (state.curInd === key && !box.hidden) {
      state.curInd = null;
      box.hidden = true;
      box.innerHTML = '';
      Array.prototype.forEach.call(document.querySelectorAll('#hcIndStrip .hc-chip'), function (b) {
        b.classList.remove('is-open');
      });
      return;
    }

    state.curInd = key;
    Array.prototype.forEach.call(document.querySelectorAll('#hcIndStrip .hc-chip'), function (b) {
      b.classList.toggle('is-open', b.getAttribute('data-ind') === key);
    });

    var label = '';
    IND.forEach(function (d) { if (d.k === key) label = d.label; });
    var secs = sectionsFor(key, state.analysis);

    if (!secs.length) {
      /* 說「沒有解讀」而不是留空 —— 空白會被讀成「壞了」 */
      box.innerHTML = '<div class="hc-ind-panel"><h4>' + esc(label) + '</h4>'
        + '<p class="re-body">後端目前沒有針對這項指標的解讀段落。'
        + '數值仍可在上方膠囊看到。</p></div>';
      box.hidden = false;
      return;
    }

    box.innerHTML = '<div class="hc-ind-panel"><h4>' + esc(label) + '</h4>'
      + secs.map(function (s) {
        return '<div class="hc-ind-sec"><h5>' + esc(s.title) + '</h5>'
          + '<p>' + esc(s.body) + '</p></div>';
      }).join('')
      + '</div>';
    box.hidden = false;
  }

  /* ============================================================
     綁定
     ============================================================ */

  function bindChart() {
    var back = $('hcBack');
    if (back) back.addEventListener('click', backToNews);

    Array.prototype.forEach.call(document.querySelectorAll('#homeChartWrap .hc-tf-btn'), function (b) {
      b.addEventListener('click', function () {
        var tf = b.getAttribute('data-htf');
        if (tf === state.tf) return;
        setTf(tf);
        /* 只重抓 K 線，不動 analysis（見 loadChartData 的說明） */
        if (state.symbol) loadChartData(state.symbol);
      });
    });

    var ex = $('hcExpand');
    if (ex) {
      ex.addEventListener('click', function () {
        /* 規格 §3.7 的放大 overlay 屬獨立工作項；在它落地前，
           按鈕要給出明確回應而不是靜默無動作。 */
        SA.setStatus('放大檢視尚未啟用', 'warn');
      });
    }

    /* Esc 返回新聞。手機沒有 Esc，所以返回鍵是主路徑，這只是鍵盤加速。 */
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (state.mode !== 'chart') return;
      if (!location.hash || location.hash.indexOf('#/home') !== 0) return;
      backToNews();
    });
  }

  /**
   * 左欄點擊 → 進入 CHART 態。
   *
   * ── 為什麼用事件委派而不是逐列綁 ─────────────────────────────
   * 左欄的列會隨觀察清單變動重繪（watchlist:changed → refreshRail），
   * 逐列綁的話每次重繪都要重綁一次，漏綁一次就有一列點不動，
   * 而且不會報錯。委派綁在容器上，永遠有效。
   */
  function bindRailJump() {
    var rail = $('railLeft');
    if (!rail) return;
    rail.addEventListener('click', function (e) {
      var a = e.target && e.target.closest ? e.target.closest('.rail-item') : null;
      if (!a) return;
      var sym = a.getAttribute('data-symbol');
      if (!sym) return;
      /*
       * 只有「已經在主頁」時才攔下來切 CHART 態。
       * 在其他頁面時，連結照常走 #/stock/xxx —— 那才是使用者期待的
       * 「點一檔股票就去看它的分析」。若在這裡無條件攔掉，
       * 從篩選頁點左欄就只會換一張小圖，反而更難用。
       */
      if (!location.hash || location.hash.indexOf('#/home') !== 0) return;
      e.preventDefault();
      openChart(sym);
    });
  }

  /* ============================================================
     進場
     ============================================================ */

  function onHome() {
    setMode('news');
    /*
     * 不傳 force:false。setTab 內部的載入判斷已經有 loaded 旗標擋重複
     * 請求（「這個標籤載過就不重打」），所以這裡直接呼叫即可。
     * 上一版傳了 force:false，結果是**首次進站完全不載資料**——
     * 旗標的語意是「不要強制重載」，卻被我當成「不要載」用了。
     */
    setTab(state.tab);
    /* 從別頁切回來時，若之前在 CHART 態就保留標的但不強制重抓；
       重新整理資料交給使用者按週期或重新進入。 */
  }

  function init() {
    bindTabs();
    bindChart();
    bindRailJump();
    setTf(state.tf);
    setMode('news');

    /*
     * ── 為什麼要自己補一次 onHome ────────────────────────────
     * app.js 在載入時就會呼叫 SA.startRouter()，而它會**立刻 dispatch
     * 一次**。那一刻 home.js 還沒被載入（腳本在 index.html 的順序是
     * app.js 在前），所以 handlers.onHome 還是 null —— 首屏若直接
     * 停在 #/home（書籤、分享連結、或上一頁），onHome 永遠不會被叫到。
     *
     * 症狀極度隱蔽：分頁列畫得出來（那是靜態 HTML），但三個標籤
     * 全都不載資料。使用者看到的是「一直在載入…」，console 完全乾淨。
     *
     * 所以這裡檢查目前路由，若是主頁就補跑一次進場。
     * 重複呼叫 onHome 是安全的（setTab 有 loaded 旗標擋重複請求）。
     */
    if (SA.currentRoute && typeof SA.currentRoute === 'function') {
      var r = SA.currentRoute();
      if (r && r.name === 'home') onHome();
    }
  }

  SA.onRoute({ onHome: onHome });

  SA.home = {
    openChart: openChart,
    backToNews: backToNews,
    setTab: setTab,
    setTf: setTf,
    setMode: setMode,
    indValue: indValue,
    sectionsFor: sectionsFor,
    get state() { return state; },
    IND: IND,
    TF_MAP: TF_MAP,
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
