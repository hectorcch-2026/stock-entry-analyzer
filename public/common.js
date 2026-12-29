/* ===================================================
   共用工具與路由（載入順序：common.js → app.js → screen.js）

   為什麼要拆出這一支：
     app.js 是既有主檔（2200+ 行、19 個測試鎖定的 DOM 契約），
     直接往裡面加選股頁邏輯會讓回歸風險失控。
     這裡提供三頁共用的最小集合（格式化、API、路由、橫幅），
     新頁面（screen.js）只依賴這裡，不碰 app.js 的內部函式。
   =================================================== */
(function (global) {
  'use strict';

  var SA = global.SA || {};
  global.SA = SA;

  /* ---------------- 格式化 ---------------- */
  SA.fmt = function (v, d) {
    if (v == null || !isFinite(v)) return '—';
    d = d == null ? 2 : d;
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  };
  SA.fmtInt = function (v) {
    if (v == null || !isFinite(v)) return '—';
    var a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return (v / 1e3).toFixed(1) + 'K';
    return String(Math.round(v));
  };
  SA.pct = function (v, d) {
    if (v == null || !isFinite(v)) return '—';
    d = d == null ? 1 : d;
    return (v > 0 ? '+' : '') + v.toFixed(d) + '%';
  };
  SA.esc = function (s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };
  /**
   * 統一股指代碼映射與 SA.homeKline 相容層（主圖合一後取代舊版 1,945 行 index-kline.js）
   * 所有股指點擊皆直接導向單一主圖 #/detail/<現貨指數代碼>，絕不再疊出第二張 K 線畫布。
   */
  var INDEX_KEY_TO_SYMBOL = {
    ES: '^GSPC',
    NQ: '^NDX',
    YM: '^DJI',
    SOX: '^SOX',
    VIX: '^VIX',
    HSI: '^HSI',
    N225: '^N225',
  };
  SA.INDEX_KEY_TO_SYMBOL = INDEX_KEY_TO_SYMBOL;
  SA.homeKline = {
    selectKey: function (key) {
      var k = String(key || '').trim().toUpperCase();
      var sym = INDEX_KEY_TO_SYMBOL[k] || k;
      if (!sym) return;
      SA.navigate('#/detail/' + encodeURIComponent(sym));
    },
    show: function () {
      var el = document.getElementById('homeKline');
      if (el) el.hidden = true;
    },
    hide: function () {
      var el = document.getElementById('homeKline');
      if (el) el.hidden = true;
    },
  };

  SA.clsOf = function (v) { return v > 0 ? 'pos' : v < 0 ? 'neg' : 'flat'; };
  SA.$ = function (id) { return document.getElementById(id); };
  /** 百分比格式化（預設 2 位小數，含正負號） */
  SA.fmtPct = function (v, d) {
    if (v == null || !isFinite(v)) return '—';
    return (v > 0 ? '+' : '') + Number(v).toFixed(d == null ? 2 : d) + '%';
  };
  /** 統一的 DPR Canvas 縮放初始化（供 macro-charts / rrg / treemap 等共用） */
  SA.setupCanvas = function (cv, cssW, cssH) {
    var dpr = Math.min(global.devicePixelRatio || 1, 2);
    cv.width = Math.round(cssW * dpr);
    cv.height = Math.round(cssH * dpr);
    cv.style.width = cssW + 'px';
    cv.style.height = cssH + 'px';
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx: ctx, w: cssW, h: cssH };
  };

  /* ---------------- API ---------------- */
  /**
   * 與 app.js 的 api() 語意一致：HTTP 失敗或 {ok:false} 都轉成帶 code 的 Error，
   * 讓呼叫端能用同一套判斷處理「參數錯誤 / 限流 / 離線 / 上游失敗」。
   */
  SA.api = function (path, opts) {
    var startedOnline = navigator.onLine;
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (body) {
        if (!res.ok || (body && body.ok === false)) {
          var err = new Error(
            (body && body.error && body.error.message) || ('請求失敗（HTTP ' + res.status + '）')
          );
          err.code = body && body.error && body.error.code;
          err.hint = body && body.error && body.error.hint;
          err.status = res.status;
          throw err;
        }
        return body;
      });
    }).catch(function (err) {
      if (err && typeof err.status === 'undefined' && !err.code) {
        err.code = startedOnline ? 'NETWORK' : 'OFFLINE';
        err.network = true;
      }
      throw err;
    });
  };

  /**
   * 唯讀 GET 的去重＋短 TTL 快取。
   *
   * 為什麼需要它：`/api/index-confluence` 同時被三支模組各打一次
   * （digest.js 今日擇要、home.js 四大股指共振、pulse.js 上欄脈動），
   * 首頁一載入就是 3 個同樣的請求——不只白白多打兩趟，
   * 三個回應還可能落在不同毫秒、拿到不同快照，
   * 讓同一屏出現兩個互相矛盾的共振結論。
   *
   * 規則：同一 path 在 TTL 內只留一個 promise（in-flight 也共用）；
   * 失敗不進快取，讓呼叫端仍能各自重試。
   * 只給「快照型」端點用，需要即時性的（/api/analyze、/api/kline）不走這裡。
   */
  var apiCache = {};
  SA.apiCached = function (path, ttlMs) {
    var ttl = (ttlMs == null) ? 15000 : ttlMs;
    var now = Date.now();
    var hit = apiCache[path];
    if (hit && (hit.pending === true || (now - hit.at) < ttl)) return hit.promise;
    var entry = { at: now, pending: true, promise: null };
    entry.promise = SA.api(path).then(function (body) {
      entry.pending = false;
      entry.at = Date.now();
      return body;
    }, function (err) {
      delete apiCache[path];
      throw err;
    });
    apiCache[path] = entry;
    return entry.promise;
  };

  /** 把 Error 轉成給使用者看的 {title, message, hint, retryable} */
  SA.describeError = function (err) {
    var code = (err && err.code) || '';
    if (code === 'BAD_PARAMS' || code === 'BAD_RANGE') {
      return {
        title: '篩選條件有誤',
        message: err.message,
        hint: err.hint || '請依提示調整參數後重試。',
        kind: 'param',
      };
    }
    if (code === 'NOT_FOUND' || code === 'NO_DATA' || err.status === 404) {
      return { title: '查無資料', message: err.message, hint: err.hint || '請確認代碼或時間區間。', kind: 'empty' };
    }
    if (code === 'INSUFFICIENT_DATA' || err.status === 422) {
      return { title: '資料不足', message: err.message, hint: err.hint || '此標的歷史資料不足，無法可靠分析。', kind: 'empty' };
    }
    /*
     * NO_CANDLES：上游行情暫時取不到（限流／休市／來源換版）。
     * 與 NETWORK 不同——網路是通的，是上游沒給資料，所以歸在 retry。
     */
    if (code === 'NO_CANDLES') {
      return { title: '上游暫時無行情', message: err.message, hint: err.hint || '請稍後按「重試」。', kind: 'retry' };
    }
    if (code === 'RATE_LIMITED' || err.status === 429) {
      return { title: '請求過於頻繁', message: '資料來源暫時限制存取頻率。', hint: '請稍候 10–30 秒後再試。', kind: 'retry' };
    }
    if (code === 'OFFLINE' || code === 'NETWORK' || err.network || !navigator.onLine) {
      return { title: '無法連線', message: '請求未能送達伺服器。', hint: '請確認網路狀態後重試。', kind: 'offline' };
    }
    return { title: '取得資料失敗', message: err.message || '伺服器暫時無法回應。', hint: err.hint || '請稍後再試一次。', kind: 'retry' };
  };

  /* ---------------- 橫幅 / 狀態 ---------------- */
  SA.setStatus = function (text, kind) {
    var t = document.getElementById('statusText');
    var d = document.getElementById('statusDot');
    if (t) t.textContent = text;
    if (d) d.className = 'dot' + (kind ? ' ' + kind : '');
  };

  SA.showBar = function (text, variant) {
    var bar = document.getElementById('offlineBar');
    if (!bar) return;
    var txt = document.getElementById('offlineText');
    if (txt) txt.textContent = text;
    bar.className = 'offline-bar' + (variant ? ' ' + variant : '');
    bar.hidden = false;
    var btn = document.getElementById('offlineRetry');
    if (btn) btn.hidden = true;
  };

  SA.hideBar = function () {
    var bar = document.getElementById('offlineBar');
    if (bar) bar.hidden = true;
  };

  /**
   * 顯示標準錯誤卡（依 prefixId 尋找 #id、#idTitle、#idMessage、#idHint）
   * 供 vcp.js 等模組共用，避免各自重複 DOM 操作。
   */
  SA.showError = function (prefixId, info) {
    var box = document.getElementById(prefixId);
    if (!box) return;
    info = info || {};
    var titleEl = document.getElementById(prefixId + 'Title');
    var msgEl = document.getElementById(prefixId + 'Message');
    var hintEl = document.getElementById(prefixId + 'Hint');
    if (titleEl && info.title) titleEl.textContent = info.title;
    if (msgEl) msgEl.textContent = info.message || '';
    if (hintEl) hintEl.textContent = info.hint || '';
    box.hidden = false;
  };

  SA.hideError = function (prefixId) {
    var box = document.getElementById(prefixId);
    if (box) box.hidden = true;
  };

  /**
   * 焦點鎖定（Focus Trap）：
   *   - 記住觸發前的 document.activeElement
   *   - 將 Tab / Shift+Tab 限制在 container 內的可聚焦元素間循環
   *   - 按 Escape 時呼叫 onClose()
   *   - 回傳 release(returnFocusTo?) 清理監聽並還原焦點
   */
  SA.trapFocus = function (container, onClose) {
    if (!container) return function () {};
    var prevFocus = document.activeElement;
    var released = false;
    var FOCUSABLE_SEL = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

    function getFocusables() {
      var nodes = container.querySelectorAll(FOCUSABLE_SEL);
      var list = [];
      for (var i = 0; i < nodes.length; i += 1) {
        var el = nodes[i];
        if (el.getClientRects().length === 0) continue;
        var cs = global.getComputedStyle ? global.getComputedStyle(el) : null;
        if (cs && (cs.visibility === 'hidden' || cs.display === 'none')) continue;
        list.push(el);
      }
      return list;
    }

    function safeFocus(el) {
      if (!el || typeof el.focus !== 'function') return;
      try { el.focus({ preventScroll: true }); }
      catch (e) { try { el.focus(); } catch (e2) { /* 忽略 */ } }
    }

    if (!container.contains(document.activeElement)) {
      var initial = getFocusables();
      if (initial.length) safeFocus(initial[0]);
      else if (container.tabIndex >= 0 || container.hasAttribute('tabindex')) safeFocus(container);
    }

    function onKeyDown(e) {
      if (released) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (typeof onClose === 'function') onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      var items = getFocusables();
      if (!items.length) {
        e.preventDefault();
        return;
      }
      var first = items[0];
      var last = items[items.length - 1];
      var active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !container.contains(active)) {
          e.preventDefault();
          safeFocus(last);
        }
      } else {
        if (active === last || !container.contains(active)) {
          e.preventDefault();
          safeFocus(first);
        }
      }
    }

    document.addEventListener('keydown', onKeyDown, true);

    return function release(returnFocusTo) {
      if (released) return;
      released = true;
      document.removeEventListener('keydown', onKeyDown, true);
      var target = returnFocusTo !== undefined ? returnFocusTo : prevFocus;
      if (target && document.contains && document.contains(target)) {
        var cs = global.getComputedStyle ? global.getComputedStyle(target) : null;
        if (!cs || (cs.display !== 'none' && cs.visibility !== 'hidden')) {
          safeFocus(target);
        }
      }
    };
  };

  /* ---------------- Sticky 層高度動態量測 ---------------- */
  function measureStickyHeights() {
    var root = document.documentElement;
    if (!root || !root.style || typeof root.style.setProperty !== 'function') return;
    var topbar = document.querySelector ? document.querySelector('.topbar') : null;
    var pulseBar = document.getElementById ? document.getElementById('pulseBar') : null;
    var subTabs = document.querySelector ? document.querySelector('.sub-tabs') : null;
    var headerH = (topbar && typeof topbar.getBoundingClientRect === 'function')
      ? Math.round(topbar.getBoundingClientRect().height)
      : 62;
    if (!headerH || headerH < 1) headerH = 62;
    var pulseH = 0;
    if (pulseBar && !pulseBar.hidden && typeof pulseBar.getBoundingClientRect === 'function') {
      pulseH = Math.round(pulseBar.getBoundingClientRect().height);
    }
    root.style.setProperty('--header-h', headerH + 'px');
    root.style.setProperty('--pulse-h', pulseH + 'px');
    if (subTabs && typeof subTabs.getBoundingClientRect === 'function') {
      var stH = Math.round(subTabs.getBoundingClientRect().height);
      if (stH > 0) root.style.setProperty('--subtabs-h', stH + 'px');
    }
  }

  SA.updateStickyHeights = measureStickyHeights;

  function initStickyObserver() {
    measureStickyHeights();
    if (typeof global.ResizeObserver === 'function') {
      var ro = new global.ResizeObserver(function () { measureStickyHeights(); });
      var topbar = document.querySelector ? document.querySelector('.topbar') : null;
      var pulseBar = document.getElementById ? document.getElementById('pulseBar') : null;
      var subTabs = document.querySelector ? document.querySelector('.sub-tabs') : null;
      if (topbar && typeof topbar.getBoundingClientRect === 'function') ro.observe(topbar);
      if (pulseBar && typeof pulseBar.getBoundingClientRect === 'function') ro.observe(pulseBar);
      if (subTabs && typeof subTabs.getBoundingClientRect === 'function') ro.observe(subTabs);
    }
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('resize', measureStickyHeights);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initStickyObserver);
  } else {
    initStickyObserver();
  }

  /* ---------------- 路由 ---------------- */
  /**
   * 四頁路由，以 hash 表示，不打擾伺服器（靜態服務不需要 SPA fallback 規則）：
   *   #/predict         K 線預測（預設）
   *   #/screen          AI 選股
   *   #/macro           宏觀經濟儀表板（全市場，不帶代碼）
   *   #/detail/AAPL     個股詳情（沿用 K 線預測頁的完整分析區塊；
   *                     個股財報也在此頁，原本在宏觀頁，已移至個股模塊）
   *
   * 為什麼個股財報跟著個股而不是留在宏觀頁：
   *   財報的資料粒度是「一家公司」，會隨代碼變動；宏觀頁的粒度是
   *   「全市場」（利率、通膨、FOMC），不隨個股變動。留在宏觀頁會
   *   讓輸入代碼後的整頁（含 FOMC、資料限制、AI 解讀）被換成單一
   *   公司的內容，宏觀資料形同被覆蓋。因此 #/macro/:symbol 這條
   *   舊路由保留為「轉址到 #/detail/:symbol」，不讓舊連結失效。
   *
   * 為什麼詳情頁不是獨立一份 DOM：
   *   完整分析（報價／買區／機率／K 線圖／技術位／回測／四模組）是一整套
   *   互相依賴的渲染邏輯。複製一份等於把 19 個測試鎖定的欄位也複製一份，
   *   兩邊遲早不同步。改為「同一份結果區塊、兩種進場模式」：
   *   詳情模式只是額外顯示返回列，內容完全相同。
   *
   * 為什麼宏觀頁要獨立一份 DOM：
   *   它的資料粒度是「全市場」（利率、FOMC、通膨），不隨個股變動。
   *   併進詳情頁會導致換一檔股票就重抓一次 FRED，且兩者的失敗模式
   *   完全不同（K 線逾時 vs SEC 逾時），混在一起會互相牽連。
   */
  var ROUTES = { home: 'home', predict: 'predict', screen: 'screen', vcp: 'vcp', macro: 'macro', rrg: 'rrg', watch: 'watch', detail: 'detail' };

  /**
   * 取查詢字串裡的參數。
   *
   * 為什麼 hash 路由也要解析 query：
   *   規格 §5.2 / §12 要求 `#/screen?tab=vcp` 這種「帶標籤的深連結」。
   *   hash 裡的 query 不會進 location.search（那才是伺服器收到的部分），
   *   所以要自己從 `#/screen?tab=vcp` 這一段切出來。
   *   用 URLSearchParams 而不是手寫 regex，是因為它已經處理好
   *   跳脫字元與重複鍵（取第一個）。
   */
  function parseQuery(seg) {
    var q = String(seg || '');
    var i = q.indexOf('?');
    if (i < 0) return {};
    var out = {};
    try {
      new URLSearchParams(q.slice(i + 1)).forEach(function (v, k) { out[k] = v; });
    } catch (e) { /* 格式壞掉就當作沒有參數 */ }
    return out;
  }

  function parseHash() {
    var h = String(location.hash || '').replace(/^#\/?/, '');
    /*
     * 空 hash 的預設路由＝主頁（#/home）。
     *
     * ── 為什麼在 P2 才切換 ────────────────────────────────
     * 空 hash 的舊行為是「K 線預測頁」，但導覽列第一顆一直是「主頁」。
     * 兩者不一致造成的實際症狀：使用者從書籤／首頁網址進來，看到的是
     * K 線預測頁，而「主頁」那顆從沒被選中過——他會以為主頁壞了。
     * P2 把「市場總覽」確立為主入口，預設路由就跟著它。
     *
     * ── `?symbol=` 分享連結不受影響 ─────────────────────────
     * 帶 `?symbol=` 的舊連結由 app.js 的深連結分支接手（它自己
     * location.replace 到 #/detail/<sym>），**不會**走到這裡的預設分支，
     * 所以 Power BI／訊息分享的連結仍然直達個股頁。
     */
    if (!h) return { name: 'home', symbol: null, query: {} };
    var parts = h.split('/').filter(Boolean);
    var head = parts[0];
    /* query 掛在第一段尾巴上：`screen?tab=vcp` → head 會是 'screen?tab=vcp' */
    var query = parseQuery(head);
    var qm = head.indexOf('?');
    if (qm >= 0) head = head.slice(0, qm);
    if (head === 'home') return { name: 'home', symbol: null, query: query };
    if (head === 'screen') return { name: 'screen', symbol: null, query: query };
    /*
     * #/vcp ── 規格 §5.2 / §12：跳空突破池已降級為篩選頁的第二個標籤。
     *
     * 為什麼仍然解析成 name:'vcp' 而不是直接在這裡回 screen：
     *   dispatch 收到 'vcp' 時才知道「這是舊連結」，才能把 hash **改寫**
     *   成 #/screen?tab=vcp（replace 而非 push，避免留下一個點不動的
     *   上一頁）。若在這裡就謊報成 screen，dispatch 無從得知要改寫，
     *   使用者會停在 #/vcp 上、內容卻是篩選頁 —— 分享出去還是舊網址。
     *
     * 為什麼還要保留這條路由不能刪：
     *   通知信、書籤、以及推介頁都可能有 #/vcp。刪掉它等於讓那些連結
     *   落到 parseHash 的預設分支（predict），使用者會以為東西不見了。
     */
    if (head === 'vcp') return { name: 'vcp', symbol: null, query: query };
    /*
     * #/tracker ── Q4 之後與 #/vcp 同一個處境：舊路由，dispatch 會
     * 改寫成 #/screen?tab=tracker。仍然解析成 name:'tracker' 而不是
     * 直接回 screen，理由見 redirectTracker() 的註解。
     */
    if (head === 'tracker') return { name: 'tracker', symbol: null, query: query };
    if (head === 'watch') return { name: 'watch', symbol: null, query: query };
    if (head === 'rrg') return { name: 'rrg', symbol: null, query: query };
    if (head === 'macro') {
      return { name: 'macro', symbol: parts[1] ? decodeURIComponent(parts[1]) : null, query: query };
    }
    if (head === 'detail') return { name: 'detail', symbol: parts[1] ? decodeURIComponent(parts[1]) : null, query: query };
    /*
     * #/predict ── 看盤工作台（#viewChart）。
     *
     * ── 這條為什麼不能漏 ────────────────────────────────────
     * P2 把預設路由改成 home 時，若沒有把 predict 明確列出來，
     * #/predict 就會落到下面的 default 分支變成 home —— 也就是
     * 「導覽列『看盤工作台』按了沒反應、頂欄高亮也對不上」，
     * 而且 #viewChart 永遠維持 hidden，個股結果無處可顯示。
     * 這是漏寫分支就會靜默失效的那種錯，故在此明文列出。
     */
    if (head === 'predict') return { name: 'predict', symbol: null, query: query };
    /*
     * #/stock/:symbol —— 規格 §2 指定的個股分析路由。
     *
     * 為什麼不直接改掉 detail、而是並存：
     *   舊連結（通知信、書籤、推介頁）都指向 #/detail/。直接改會讓它們
     *   全部失效，而使用者只會看到「回首頁」。這裡讓 #/stock/ 先成為
     *   別名（目標路由），#/detail/ 保留為舊鏈接的相容路徑；
     *   真正把內部所有 detail 換成 stock 是模組重構（P2）的事。
     *
     * 對 showView 而言兩者共用同一個 #viewChart 容器（見 dispatch 的
     *   fallback），所以符合 tests 對「每個路由都要對應到既有容器」的要求。
     */
    if (head === 'stock') return { name: 'detail', symbol: parts[1] ? decodeURIComponent(parts[1]) : null, query: query, fromStock: true };
    /* 未知路由一律回主頁：不要讓使用者停在一個空白容器上。 */
    return { name: 'home', symbol: null, query: {} };
  }

  SA.currentRoute = parseHash;

  /**
   * 路由 → 頂欄主入口（4 項）的群組對應。
   *
   * ── 為什麼要「群組」而不是「一對一」─────────────────────
   * P2 把頂欄收斂成 4 顆（市場總覽 / 宏觀與版塊 / AI 選股 / 看盤工作台），
   * 但底下的頁面數量沒有變少（版塊輪動、推介追蹤、觀察清單都還在）。
   * 若不群組，這些頁面會變成「有內容、但頂欄沒有任何一顆亮著」——
   * 使用者會以為自己點進了不存在的頁面。所以子頁要沿用母入口的高亮。
   *
   * watch 刻意不列入任何群組：它已從主導覽移除（入口改為頂欄「★ 自選」
   * 抽屜），沒有母入口可高亮，寧可全不亮也不要錯亮成「看盤工作台」。
   */
  var NAV_GROUP = {
    home: 'home',
    macro: 'macro', rrg: 'macro',
    screen: 'screen', tracker: 'screen', vcp: 'screen',
    predict: 'predict', detail: 'predict'
  };

  SA.navGroup = function (name) { return NAV_GROUP[name] || null; };

  function setActiveNav(name) {
    var group = NAV_GROUP[name] || null;
    var items = document.querySelectorAll('#mainNav [data-route]');
    Array.prototype.forEach.call(items, function (a) {
      var r = a.getAttribute('data-route');
      a.classList.toggle('active', !!group && group === r);
    });
    centerActiveNav();
  }

  /* ---------------- 手機導覽捲動提示（R2 / B4） ----------------
   *
   * ── 為什麼需要 JS，而不能只靠 CSS ─────────────────────────
   * 手機（≤640px）的 #mainNav 是單列橫向捲動容器。它的捲軸被
   * 刻意藏起來（scrollbar-width:none），因為在觸控裝置上那條
   * 細捲軸既難按又不美觀。但「藏起來」等於使用者不知道右邊還有
   * 「版塊輪動」——這正是 round 4 把它改成換行的理由。
   *
   * 本輪改回單列以換回 47px 的垂直空間，代價就必須由可見的提示
   * 補上：CSS 用 mask-image 做邊緣淡出，但「哪一側要淡出」CSS
   * 猜不到，必須由實際的 scrollLeft / scrollWidth 決定，所以寫
   * 在這裡。狀態寫進 data-nav-fade，CSS 只負責長相。
   *
   * 三種情況都要正確：
   *   不夠寬（scrollWidth <= clientWidth）→ none，兩側都不淡出
   *   在最左 → end（只有右邊淡）  在最右 → start（只有左邊淡）
   *   捲到中間 → both（兩側都淡）
   */
  function syncNavFade() {
    var nav = document.getElementById('mainNav');
    if (!nav || typeof nav.scrollWidth !== 'number') return;
    var max = nav.scrollWidth - nav.clientWidth;
    var mode = 'none';
    if (max > 1) {
      var atStart = nav.scrollLeft <= 1;
      var atEnd = nav.scrollLeft >= max - 1;
      mode = atStart ? 'end' : (atEnd ? 'start' : 'both');
    }
    if (nav.getAttribute('data-nav-fade') !== mode) nav.setAttribute('data-nav-fade', mode);
  }

  /**
   * 把 active 項目捲進視野。
   *
   * 不用 scrollIntoView：它會連祖先捲動容器與整個頁面一起捲
   * （block:'nearest' 只緩解、不保證），在 sticky 頂欄上會出現
   * 「切個頁面整頁跳一下」。這裡只算 scrollLeft，影響範圍限縮在
   * 導覽容器內部。
   */
  function centerActiveNav() {
    var nav = document.getElementById('mainNav');
    if (!nav || typeof nav.scrollWidth !== 'number') return;
    var max = nav.scrollWidth - nav.clientWidth;
    if (max <= 1) { syncNavFade(); return; }
    var act = nav.querySelector('.nav-item.active');
    if (!act) { syncNavFade(); return; }
    /* 用 rect 相減，不用 act.offsetLeft。
       offsetLeft 是相對「offsetParent」，而 .topbar 是 position:sticky，
       本身就是 positioned，所以 offsetLeft 量到的是相對 .topbar 的位移，
       會多算 .topbar-inner 的左右 padding（手機是 12px）。
       對「捲動容器內的內容座標」而言那是錯的原點。 */
    var nr = nav.getBoundingClientRect();
    var ar = act.getBoundingClientRect();
    var curLeft = ar.left - nr.left + nav.scrollLeft;
    var target = curLeft - (nav.clientWidth - ar.width) / 2;
    nav.scrollLeft = Math.max(0, Math.min(max, target));
    syncNavFade();
  }

  SA.syncNavFade = syncNavFade;

  function initNavScrollHint() {
    var nav = document.getElementById('mainNav');
    if (!nav) return;
    if (typeof nav.addEventListener === 'function') nav.addEventListener('scroll', syncNavFade, { passive: true });
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('resize', function () { centerActiveNav(); });
      /* 字型／圖示載入完成後寬度可能變，屆時要重算一次淡出狀態。
         只用 load 而不是輪詢：這是一次性的版面修正，不需要 observer。 */
      global.addEventListener('load', function () { centerActiveNav(); });
    }
    syncNavFade();
    centerActiveNav();
  }

  /* ---------------- 深色主題切換 ＋ 全站快捷鍵 ---------------- */
  var THEME_KEY = 'sa.theme';
  function applyTheme(mode) {
    var dark = mode === 'dark';
    if (document.documentElement && typeof document.documentElement.setAttribute === 'function') {
      document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    }
    var btn = document.getElementById('themeToggle');
    if (btn) {
      btn.textContent = dark ? '☀️' : '🌙';
      btn.title = dark ? '切換為明亮模式' : '切換為深色模式';
      if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-label', btn.title);
    }
    var meta = typeof document.querySelector === 'function' ? document.querySelector('meta[name="theme-color"]') : null;
    if (meta && typeof meta.setAttribute === 'function') meta.setAttribute('content', dark ? '#0f172a' : '#1d4ed8');
  }
  function initThemeAndShortcuts() {
    var saved = 'light';
    try { saved = window.localStorage.getItem(THEME_KEY) || 'light'; } catch (e) {}
    applyTheme(saved);
    var tBtn = document.getElementById('themeToggle');
    if (tBtn && !tBtn.__saBound && typeof tBtn.addEventListener === 'function') {
      tBtn.__saBound = true;
      tBtn.addEventListener('click', function () {
        var cur = document.documentElement && typeof document.documentElement.getAttribute === 'function'
          ? document.documentElement.getAttribute('data-theme') : 'light';
        var next = cur === 'dark' ? 'light' : 'dark';
        applyTheme(next);
        try { window.localStorage.setItem(THEME_KEY, next); } catch (e) {}
        if (typeof CustomEvent === 'function' && typeof document.dispatchEvent === 'function') {
          document.dispatchEvent(new CustomEvent('theme:changed', { detail: { theme: next } }));
        }
      });
    }
    if (!document.__saKeysBound && typeof document.addEventListener === 'function') {
      document.__saKeysBound = true;
      document.addEventListener('keydown', function (e) {
        var tag = (e.target && e.target.tagName) || '';
        var editing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
        if (e.key === '/' && !editing && !e.ctrlKey && !e.metaKey && !e.altKey) {
          var inp = document.getElementById('symbolInput');
          if (inp) {
            e.preventDefault();
            inp.focus();
            if (inp.select) inp.select();
          }
          return;
        }
        if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
          var links = document.querySelectorAll('#railWtList .rail-item');
          if (!links.length) return;
          e.preventDefault();
          var cur = String(location.hash || '');
          var idx = -1;
          for (var i = 0; i < links.length; i++) {
            if (links[i].getAttribute('href') === cur) { idx = i; break; }
          }
          var step = e.key === 'ArrowDown' ? 1 : -1;
          var nextIdx = idx < 0 ? 0 : (idx + step + links.length) % links.length;
          var href = links[nextIdx].getAttribute('href');
          if (href) SA.navigate(href);
        }
      });
    }
  }
  SA.theme = { apply: applyTheme };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initNavScrollHint);
    document.addEventListener('DOMContentLoaded', initThemeAndShortcuts);
  } else {
    initNavScrollHint();
    initThemeAndShortcuts();
  }

  var handlers = { onHome: null, onPredict: null, onScreen: null, onVcp: null, onTracker: null, onWatch: null, onMacro: null, onRrg: null, onDetail: null };

  /** 由 app.js / screen.js / macro.js 註冊各自的進場處理 */
  SA.onRoute = function (map) {
    Object.keys(map || {}).forEach(function (k) {
      if (k in handlers) handlers[k] = map[k];
    });
  };

  SA.navigate = function (hash) {
    if (location.hash === hash) { dispatch(); return; }
    location.hash = hash;
  };

  function showView(name) {
    var home = document.getElementById('viewHome');
    var chart = document.getElementById('viewChart');
    var screen = document.getElementById('viewScreen');
    var macro = document.getElementById('viewMacro');
    var rrgView = document.getElementById('viewRrg');
    var watch = document.getElementById('viewWatch');
    if (home) home.hidden = name !== 'home';
    if (chart) chart.hidden = name !== 'chart';
    if (screen) screen.hidden = name !== 'screen';
    if (macro) macro.hidden = name !== 'macro';
    if (rrgView) rrgView.hidden = name !== 'rrg';
    if (watch) watch.hidden = name !== 'watch';
  }

  /**
   * #/vcp → #/screen?tab=vcp（規格 §12 的 302）
   *
   * ── 為什麼用 replace 而不是 assignment ─────────────────────
   * location.replace 不留下歷史紀錄，所以使用者按「上一頁」會回到
   * 他真正來的地方，而不是卡在 #/vcp 與 #/screen 之間來回彈。
   * 用 location.hash = ... 的話每一次都會多一筆紀錄。
   *
   * ── 為什麼 redirect 完還要 return，不能繼續往下跑 ───────────
   * 改 hash 會觸發 hashchange → dispatch 再跑一次，那一次才會
   * 顯示篩選頁並呼叫 onScreen。若這裡不 return，同一輪會先用
   * 'vcp' 這個名字跑一次 sig 去重與 handler 派發——而 onVcp 現在
   * 已經被 screen.js 接管（見 screen.js 的 onVcp 別名），會變成
   * 兩個 handler 搶同一份 DOM。
   */
  function redirectVcp() {
    var target = '#/screen?tab=vcp';
    if (String(location.hash) === target) return false;
    if (location.replace) location.replace(String(location.pathname) + String(location.search) + target);
    else location.hash = target;
    return true;
  }

  /**
   * #/tracker → #/screen?tab=tracker（規格 Q4）
   *
   * 與 #/vcp 同一個模式：推介追蹤從「獨立容器 #viewTracker」變成
   * 篩選頁的第三個標籤，但通知信、書籤、以及站內舊連結都還帶著
   * #/tracker。不轉址的後果是那些連結落到 parseHash 的預設分支
   * （看盤工作台），使用者會以為推介帳本被刪了。
   *
   * 為什麼保留 name:'tracker' 而不在 parseHash 就謊報成 screen：
   *   同 #/vcp 的理由——dispatch 要能分辨「這是舊連結」，才能把
   *   網址改寫成新格式。replace 不留下歷史紀錄，按上一頁會回到
   *   使用者真正來的地方。
   */
  function redirectTracker() {
    var target = '#/screen?tab=tracker';
    if (String(location.hash) === target) return false;
    if (location.replace) location.replace(String(location.pathname) + String(location.search) + target);
    else location.hash = target;
    return true;
  }

  /**
   * #/stock/:sym → #/detail/:sym（規格 §2：站內只用一條個股路由）
   *
   * ── 為什麼要真的改寫網址，不能只在 parseHash 別名 ──────────
   * 別名只讓「畫面」正確，網址還是 #/stock/AAPL。使用者複製後分享出去，
   * 下一個人點進來又是舊格式——舊格式於是永遠消不掉。改寫（replace，
   * 不留歷史紀錄）才能把站內連結逐步收斂成一條。
   *
   * ── 為什麼判斷要看 incoming 旗標而不是再看一次 hash ────────
   * parseHash 把 #/stock/ 解析成 name:'detail'，dispatch 之後已經分不出
   * 「這是舊格式」還是「這本來就是 #/detail/」。所以由 parseHash 帶一個
   * fromStock 旗標出來，這裡只認旗標，避免對 #/detail/ 多做一次無謂轉址。
   */
  function redirectStock(sym) {
    if (!sym) return false;
    var target = '#/detail/' + encodeURIComponent(sym);
    if (String(location.hash) === target) return false;
    if (location.replace) location.replace(String(location.pathname) + String(location.search) + target);
    else location.hash = target;
    return true;
  }

  var lastDispatched = '';

  function dispatch() {
    var r = parseHash();

    /* 舊路由先轉址，這一輪就結束（下一輪由 hashchange 接手）。 */
    if (r.name === 'vcp') {
      if (redirectVcp()) return;
      /* 已經在 #/screen?tab=vcp 卻還解析成 vcp，代表改寫沒生效
         （例如 location.replace 被擋）。降級為 screen，讓內容至少能看，
         不要停在一個不存在的容器上。 */
      r = { name: 'screen', symbol: null, query: { tab: 'vcp' } };
    }

    /*
     * #/tracker → #/screen?tab=tracker（Q4：推介追蹤成為第三個標籤）
     *
     * 與 #/vcp 同一個處理順序：先轉址、這一輪就結束，下一輪由
     * hashchange 接手。轉址失敗（location.replace 被擋）時降級成
     * screen + tab=tracker，內容至少能看，不會停在一個已不存在的
     * 容器上。
     */
    if (r.name === 'tracker') {
      if (redirectTracker()) return;
      r = { name: 'screen', symbol: null, query: { tab: 'tracker' } };
    }

    /* #/stock/ → #/detail/ 同上：轉址後這一輪結束，下一輪由 hashchange 接手。 */
    if (r.fromStock && redirectStock(r.symbol)) return;

    var wb = document.getElementById('workbench');
    if (wb) wb.setAttribute('data-route', r.name);

    var view = r.name === 'home' ? 'home'
      : r.name === 'screen' ? 'screen'
      : (r.name === 'macro' ? 'macro'
        : (r.name === 'rrg' ? 'rrg' : (r.name === 'watch' ? 'watch' : 'chart')));
    showView(view);
    setActiveNav(r.name);
    if (SA.pulse && typeof SA.pulse.syncRightRail === 'function') {
      SA.pulse.syncRightRail(r.name);
    }
    /*
     * 簽章要含 query。
     *
     * 為什麼：#/screen?tab=vcp 與 #/screen 的 name 都是 screen，
     * 只用 name|symbol 的話，從「結果」切到「VCP 候選」時 sig 不變，
     * dispatch 會在去重那行直接 return —— 標籤切了，資料卻沒載。
     * 這正是首頁模組踩過的同一種坑（見 home.js 的 TABS 說明）。
     */
    var sig = r.name + '|' + (r.symbol || '') + '|' + (r.query.tab || '');
    // 同一個 hash 重複觸發時不重跑（避免 hashchange 與手動呼叫互相重複請求）
    if (sig === lastDispatched) return;

    /*
     * 離開 VCP 標籤時停掉它的輪詢計時器。
     *
     * 為什麼要專門處理：VCP 的掃描要 1–2 分鐘，使用者很可能切去
     * 別的頁面等。若不停止輪詢，那個計時器會在使用者已經不看的時候
     * 繼續每 2 秒打一次 API，白白消耗連線與伺服器資源。
     *
     * 注意只清計時器、不清 state.polling —— 切回來時才知道
     * 「上次還在掃」，可以接回進度顯示。
     *
     * P3 之後 VCP 不再是獨立路由，而是 screen 頁的一個標籤，
     * 所以判斷條件從「name 是不是 vcp」改成「是不是停在 vcp 標籤」。
     */
    var wasVcpTab = lastDispatched.indexOf('vcp|') === 0
      || /^screen\|[^|]*\|vcp$/.test(lastDispatched);
    var isVcpTab = r.name === 'vcp' || (r.name === 'screen' && r.query.tab === 'vcp');
    if (wasVcpTab && !isVcpTab && typeof SA._vcpLeave === 'function') {
      SA._vcpLeave();
    }

    lastDispatched = sig;

    if (r.name === 'home' && handlers.onHome) handlers.onHome();
    else if (r.name === 'screen' && handlers.onScreen) handlers.onScreen(r.query);
    else if (r.name === 'vcp' && handlers.onVcp) handlers.onVcp(r.query);
    else if (r.name === 'tracker' && handlers.onTracker) handlers.onTracker();
    else if (r.name === 'macro' && handlers.onMacro) handlers.onMacro(r.symbol);
    else if (r.name === 'rrg' && handlers.onRrg) handlers.onRrg();
    else if (r.name === 'watch' && handlers.onWatch) handlers.onWatch();
    else if (r.name === 'detail' && handlers.onDetail) handlers.onDetail(r.symbol);
    else if (r.name === 'predict' && handlers.onPredict) handlers.onPredict();
  }

  SA.dispatchRoute = dispatch;

  SA.startRouter = function () {
    window.addEventListener('hashchange', dispatch);
    dispatch();
  };

  /** 提供給「載入中」狀態的按鈕轉圈 */
  SA.setBusy = function (btn, busy, labelBusy, labelIdle) {
    if (!btn) return;
    btn.disabled = !!busy;
    var sp = btn.querySelector('.spinner');
    var lb = btn.querySelector('.btn-label');
    if (sp) sp.hidden = !busy;
    if (lb) lb.textContent = busy ? (labelBusy || '處理中…') : (labelIdle || '開始篩選');
  };

  global.SA = SA;
})(window);

/* ===================================================
   以下合併自原 public/swr.js（SWR 本地快取層）
   =================================================== */
/**
 * Stale-While-Revalidate 本地快取層
 * ================================================================
 *
 * ── 它要解決什麼問題 ─────────────────────────────────────────
 *
 * 這個站台部署在 Render 免費方案。免費實例在閒置約 15 分鐘後會休眠，
 * 下一個請求要等 20–30 秒才會被喚醒。使用者看到的是：
 * 輸入代碼 → 轉圈 25 秒 → 畫面才出來。
 *
 * 那個 25 秒有一個很糟的性質：**它與資料新舊無關**。
 * 早上 9:00 查過的 2330，9:05 再查一次，還是要等 25 秒去拿一份
 * 只差 5 分鐘的資料。使用者完全感受不到「他已經查過」這件事。
 *
 * 這個模組讓「查過的股票」在下一次查詢時**立刻**有東西可看，
 * 同時背景仍然去拿最新資料。這叫 stale-while-revalidate：
 *   1. 先給舊的（stale），標明「幾分鐘前的資料」
 *   2. 同時發請求拿新的（revalidate）
 *   3. 新的到了就換上去
 *
 * ── 為什麼用 localStorage 而不是 IndexedDB ──────────────────
 *
 * 需求寫的是「IndexedDB／LocalStorage」。這裡選 localStorage，
 * 理由是三件很具體的事：
 *
 *   1. **資料量小。** /api/analyze 的回應約 60–120 KB，
 *      10 檔就是 1 MB 上下。localStorage 上限是 5 MB，
 *      裝得下，而且有 LRU 淘汰。
 *   2. **IndexedDB 是全部非同步的。** 連「讀一個 key」都要
 *      開 transaction、等 onsuccess。要在 analyze() 的第一行
 *      同步拿到快取（才能立刻渲染），用 IndexedDB 就得把整個
 *      呼叫鏈改成 async —— 那是對現有 5000 行 app.js 的大改，
 *      而收益只是「容量從 5MB 變成 50MB」，我們用不到。
 *   3. **失敗模式比較好。** localStorage 在無痕模式會直接拋錯，
 *      一個 try/catch 就解決。IndexedDB 的失敗是非同步事件，
 *      要處理 onblocked、versionchange、quota 三種，程式碼多三倍。
 *
 * ── 為什麼一定要有容量上限與淘汰 ────────────────────────────
 *
 * localStorage 爆掉時的錯誤是 QuotaExceededError，而且是**寫入時**
 * 才發生。若不主動淘汰，使用者在查到第 15 檔時會突然發現
 * 「快取完全失效」——因為每一次 setItem 都失敗，而程式若吞掉錯誤，
 * 症狀就是「快取明明有開，但從來沒生效」。
 *
 * 所以：固定上限 10 檔，超過就按 lastUsed 淘汰最舊的。
 * 寧可少留幾檔，不要讓整個機制靜默失效。
 */
(function () {
  'use strict';

  var PREFIX = 'sa.swr.';
  var INDEX_KEY = PREFIX + 'index';
  var MAX_ENTRIES = 10;

  /* ── 可用性偵測 ──────────────────────────────────────────
   localStorage 在無痕模式（Safari 舊版）、或使用者封鎖網站資料時
   會直接拋錯。這裡在載入時探測一次，之後所有操作都看這個旗標，
   避免每個呼叫點都寫 try/catch。 */
  var available = (function () {
    try {
      var k = PREFIX + 'probe';
      window.localStorage.setItem(k, '1');
      window.localStorage.removeItem(k);
      return true;
    } catch (e) {
      return false;
    }
  })();

  /** 讀索引（記錄有哪些 key、什麼時候用過） */
  function readIndex() {
    if (!available) return [];
    try {
      var raw = window.localStorage.getItem(INDEX_KEY);
      if (!raw) return [];
      var arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      /* 只留結構正確的項目。索引一旦被外部污染，
         後續的 every/filter 都會拋錯，而那種錯很難追。 */
      return arr.filter(function (x) {
        return x && typeof x.k === 'string' && typeof x.t === 'number';
      });
    } catch (e) {
      return [];
    }
  }

  function writeIndex(arr) {
    if (!available) return;
    try {
      window.localStorage.setItem(INDEX_KEY, JSON.stringify(arr));
    } catch (e) {
      /* 索引寫不進去通常代表已經滿了。這裡不遞迴清，
         留給 put() 的淘汰邏輯處理，避免無限遞迴。 */
    }
  }

  /** 把某個 key 標記為剛用過 */
  function touch(k) {
    var idx = readIndex();
    var found = false;
    for (var i = 0; i < idx.length; i++) {
      if (idx[i].k === k) { idx[i].t = Date.now(); found = true; break; }
    }
    if (!found) idx.push({ k: k, t: Date.now() });
    writeIndex(idx);
  }

  /** 淘汰最舊的，直到數量低於上限 */
  function evictIfNeeded(keepKey) {
    var idx = readIndex();
    if (idx.length <= MAX_ENTRIES) return;
    idx.sort(function (a, b) { return a.t - b.t; });   // 舊的在前
    var removed = 0;
    while (idx.length > MAX_ENTRIES) {
      var victim = idx.shift();
      if (!victim) break;
      if (victim.k === keepKey) { idx.push(victim); break; }
      try { window.localStorage.removeItem(PREFIX + victim.k); } catch (e) { /* 忽略 */ }
      removed++;
    }
    writeIndex(idx);
    return removed;
  }

  /**
   * 存一筆。
   *
   * @param {string} key    例如 'analyze:2330.TW'
   * @param {*}      data   要存的資料（必須可 JSON 序列化）
   * @param {object} [meta] 額外資訊（例如 {symbol, market}）
   */
  function put(key, data, meta) {
    if (!available || !key) return false;
    var entry = {
      v: 1,
      at: Date.now(),
      data: data,
      meta: meta || null,
    };
    try {
      window.localStorage.setItem(PREFIX + key, JSON.stringify(entry));
      touch(key);
      evictIfNeeded(key);
      return true;
    } catch (e) {
      /*
       * 寫入失敗（容量滿、或其他原因）。
       *
       * 這裡的處理是「清掉自己剛剛寫的東西，然後淘汰一半」再試一次。
       * 為什麼不直接把所有快取清空：那會讓使用者在下一次查詢時
       * 全部 miss，等於把一次寫入失敗放大成「整個快取重建」。
       * 淘汰一半能保住最近用過的幾檔，那幾檔正是最可能再被查的。
       */
      try { window.localStorage.removeItem(PREFIX + key); } catch (e2) { /* 忽略 */ }
      var idx = readIndex();
      idx.sort(function (a, b) { return a.t - b.t; });
      var half = Math.floor(idx.length / 2);
      for (var i = 0; i < half; i++) {
        try { window.localStorage.removeItem(PREFIX + idx[i].k); } catch (e3) { /* 忽略 */ }
      }
      writeIndex(idx.slice(half));
      try {
        window.localStorage.setItem(PREFIX + key, JSON.stringify(entry));
        touch(key);
        return true;
      } catch (e4) {
        return false;
      }
    }
  }

  /**
   * 取一筆。過期就當作沒有——但仍然把過期資料一起回傳，
   * 讓呼叫端自己決定要不要用（例如顯示「這是 3 天前的」）。
   *
   * @param {string} key
   * @param {number} [maxAgeMs] 超過這個年齡就標記 stale，預設不設限
   * @returns {null|{data:*, at:number, ageMs:number, stale:boolean, meta:object}}
   */
  function get(key, maxAgeMs) {
    if (!available || !key) return null;
    try {
      var raw = window.localStorage.getItem(PREFIX + key);
      if (!raw) return null;
      var entry = JSON.parse(raw);
      if (!entry || typeof entry !== 'object' || typeof entry.at !== 'number' || !('data' in entry)) return null;
      var age = Date.now() - entry.at;
      var stale = typeof maxAgeMs === 'number' && maxAgeMs > 0 && age > maxAgeMs;
      touch(key);
      return {
        data: entry.data,
        at: entry.at,
        ageMs: age,
        ageMin: Math.round(age / 60000),
        stale: stale,
        meta: entry.meta || null,
      };
    } catch (e) {
      /* 內容壞掉（被截斷、被別人寫髒）就當沒有，並順手清掉，
         否則每次 get 都會在同一個壞資料上失敗。 */
      try { window.localStorage.removeItem(PREFIX + key); } catch (e2) { /* 忽略 */ }
      return null;
    }
  }

  function remove(key) {
    if (!available || !key) return;
    try { window.localStorage.removeItem(PREFIX + key); } catch (e) { /* 忽略 */ }
    var idx = readIndex().filter(function (x) { return x.k !== key; });
    writeIndex(idx);
  }

  /** 清空本模組自己的快取（不動其他 key，例如使用者的子分頁偏好） */
  function clear() {
    if (!available) return 0;
    var idx = readIndex();
    var n = 0;
    for (var i = 0; i < idx.length; i++) {
      try { window.localStorage.removeItem(PREFIX + idx[i].k); n++; } catch (e) { /* 忽略 */ }
    }
    try { window.localStorage.removeItem(INDEX_KEY); } catch (e) { /* 忽略 */ }
    return n;
  }

  /** 目前有幾筆、佔多少位元組（給除錯與「管理快取」介面用） */
  function stats() {
    var idx = readIndex();
    var bytes = 0;
    for (var i = 0; i < idx.length; i++) {
      try {
        var raw = window.localStorage.getItem(PREFIX + idx[i].k);
        if (raw) bytes += raw.length;
      } catch (e) { /* 忽略 */ }
    }
    return {
      available: available,
      count: idx.length,
      max: MAX_ENTRIES,
      bytes: bytes,
      keys: idx.map(function (x) { return x.k; }),
    };
  }

  /* ── 對外介面 ──────────────────────────────────────────── */
  window.SA = window.SA || {};
  window.SA.swr = {
    available: available,
    put: put,
    get: get,
    remove: remove,
    clear: clear,
    stats: stats,
    MAX_ENTRIES: MAX_ENTRIES,
    /* 讓呼叫端自己組 key，避免各處字串拼接不一致 */
    key: function (kind, id) {
      return String(kind || 'x') + ':' + String(id || '').toUpperCase();
    },
  };
})();

/* ===================================================
   以下合併自原 public/wake.js（冷啟動喚醒偵測層）
   =================================================== */
/**
 * 冷啟動喚醒 + 狀態燈
 * ================================================================
 *
 * ── 它要解決什麼問題 ─────────────────────────────────────────
 *
 * Render 免費實例休眠後，第一個請求要等 20–30 秒。這段時間裡
 * 瀏覽器只是在「等」，使用者看到的是沒有任何回饋的空白或轉圈。
 *
 * 兩個具體的傷害：
 *   1. 使用者不知道「在等」還是「壞了」，於是重新整理 —— 那會
 *      讓正在甦醒的請求被取消，再送一個新的，等更久。
 *   2. 使用者不知道要等多久，因此沒有心理準備去切去做別的事。
 *
 * 這個模組做三件事：
 *   · 開頁立刻打一個輕量 /api/health，主動把實例叫醒
 *   · 2 秒沒回應就把狀態燈轉成琥珀色，並顯示「約需 20–30 秒」
 *   · 醒來後轉回綠燈，並記住「這台機器剛剛在睡覺」的事實，
 *     讓上層可以決定要不要跳過一次多餘的重試
 *
 * ── 為什麼用 /api/health 而不是 /api/analyze ────────────────
 *
 * health 不碰任何上游資料源，回應只有幾百位元組，而且它會經過
 * 完整的「請求 → 路由 → 回應」路徑。也就是說：**health 醒得了，
 * analyze 就醒得了。** 用 analyze 去喚醒會讓那個請求順便做
 * 三次上游抓取，在冷啟動時特別容易逾時，反而變成失敗。
 *
 * ── 為什麼是 2 秒 ──────────────────────────────────────────
 *
 * 正常（已甦醒）的 health 回應在本地約 5–20ms，跨網路到 Render
 * 約 80–300ms。2 秒是一個很寬鬆的邊界：超過它幾乎一定是
 * 冷啟動，而不是「有點慢」。用 1 秒會誤報，用 5 秒則使用者
 * 已經開始懷疑網站壞了。
 */
(function () {
  'use strict';

  var SLOW_MS = 2000;        // 超過這個時間就顯示「正在喚醒」
  var POLL_MS = 2500;        // 喚醒期間的重試間隔
  var MAX_WAIT_MS = 60000;   // 最多等 60 秒，之後放棄並提示
  /**
   * 喚醒期間單次探測的逾時。
   *
   * ⚠ 這裡原本是 8 秒，那是錯的。
   *
   * Render 冷啟動時的行為是「把請求接住、排隊、等實例起來才回應」，
   * 不是「回一個錯誤」。所以 8 秒的逾時會在伺服器**還沒醒**時就
   * 主動 abort —— 而 abort 之後我們再發一個，新請求同樣排在後面，
   * 8 秒後再 abort。結果是永遠叫不醒，60 秒一到判定失敗，
   * 而那台機器其實再過十幾秒就起來了。
   *
   * 使用者需求寫的是「約需 20–30 秒」。任何短於 30 秒的單次逾時
   * 在原理上都不可能成功，所以這裡給 45 秒：覆蓋 30 秒的典型值，
   * 又留了 15 秒的餘裕給比較慢的時刻。
   */
  var WAKE_PROBE_MS = 45000;
  /** 進度文字的更新頻率（只動 DOM，與網路請求無關） */
  var PROGRESS_MS = 1000;

  var state = {
    status: 'idle',      // idle | checking | waking | ready | failed
    startedAt: null,
    wokeAt: null,
    attempts: 0,
    /** 這次開頁是否經歷過冷啟動（上層可用來調整行為） */
    wasCold: false,
    lastError: null,
  };

  var listeners = [];

  function emit() {
    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](state); } catch (e) { /* 單一訂閱者出錯不該拖垮其他 */ }
    }
  }

  function set(patch) {
    for (var k in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) state[k] = patch[k];
    }
    emit();
  }

  /** 更新頂部狀態燈（若頁面上有那兩個元素） */
  function paintStatus(text, kind) {
    var t = document.getElementById('statusText');
    var d = document.getElementById('statusDot');
    if (t) t.textContent = text;
    if (d) d.className = 'dot' + (kind ? ' ' + kind : '');
  }

  /**
   * 顯示／更新一條喚醒提示。
   *
   * 為什麼獨立於 offlineBar：那是「離線」語意，而這裡是
   * 「伺服器在睡覺」。把兩件事塞進同一個橫幅，會讓使用者
   * 以為自己的網路斷了，然後去重開路由器。
   */
  function paintBanner(show, text) {
    var el = document.getElementById('wakeBanner');
    if (!el) return;
    if (show) {
      el.hidden = false;
      var tx = document.getElementById('wakeText');
      if (tx && text) tx.textContent = text;
    } else {
      el.hidden = true;
    }
  }

  /**
   * 發一次健康檢查。
   *
   * ⚠ 這裡刻意不用 app.js 的 api()：那支會處理快取標頭、
   *   離線橫幅、錯誤碼映射。喚醒探測需要的是「它到底有沒有回」，
   *   而且失敗時**不該**觸發離線橫幅（伺服器在睡覺不是離線）。
   *   自己包一個最小實作比讓 api() 增加一個 skip 旗標乾淨。
   */
  function ping(timeoutMs) {
    var ctrl = (typeof AbortController === 'function') ? new AbortController() : null;
    var timer = null;
    if (ctrl) {
      timer = setTimeout(function () {
        try { ctrl.abort(); } catch (e) { /* 忽略 */ }
      }, timeoutMs);
    }
    return fetch('/api/health', {
      method: 'GET',
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined,
    }).then(function (res) {
      if (timer) clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json().catch(function () { return {}; });
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      throw err;
    });
  }

  /**
   * 開始喚醒流程。
   *
   * ── 架構：一個長命的探測，而不是反覆重試 ────────────────────
   *
   * 這裡的關鍵決定是「**不要**在等待期間重新發請求」。
   *
   * 原本的寫法是每 2.5 秒發一次、每次 8 秒逾時。那個設計在某些
   * 伺服器（回 503、回連線拒絕）上是合理的，但對 Render 的冷啟動
   * 完全錯誤：Render 會把請求**接住並排隊**，實例起來後才回應。
   * 我們卻在 8 秒時主動 abort，於是永遠收不到那個「終於醒了」的
   * 回應；然後再發一個，再 abort。不但叫不醒，還讓伺服器多背
   * 十幾個重複的排隊請求。
   *
   * 現在的做法：
   *   · t=0 發一個請求，逾時 45 秒（覆蓋 20–30 秒的典型冷啟動）
   *   · t=2s 只切換 UI（狀態燈轉琥珀、顯示提示條），不碰請求
   *   · 每秒更新一次「已等待 N 秒」，讓使用者知道還在動
   *   · 45 秒真的失敗了才重發一次（此時多半是網路問題而非冷啟動）
   *
   * @param {{onChange?:function}} [opts]
   */
  function wake(opts) {
    if (opts && typeof opts.onChange === 'function') listeners.push(opts.onChange);
    if (state.status === 'checking' || state.status === 'waking') return;

    state.startedAt = Date.now();
    state.attempts = 0;
    state.lastError = null;
    set({ status: 'checking' });

    /*
     * UI 的 2 秒門檻與請求的 45 秒逾時是**兩件事**，用兩個計時器。
     *
     * 為什麼要分開：我們想在 2 秒時就告訴使用者「在睡了」，
     * 但絕不能在 2 秒時放棄請求——那正是舊版最致命的錯誤。
     */
    var slowTimer = setTimeout(function () {
      if (state.status !== 'checking') return;
      enterWaking();
    }, SLOW_MS);

    attempt(slowTimer);
  }

  /** 進入「喚醒中」的視覺狀態，並啟動進度更新 */
  function enterWaking() {
    if (state.status === 'waking') return;
    set({ status: 'waking', wasCold: true });
    paintStatus('伺服器喚醒中', 'warn');
    paintBanner(true, '🟡 伺服器正在從休眠中喚醒（約需 20–30 秒），請稍候…');
    startProgress();
  }

  var progressTimer = null;

  /** 每秒把「已等待 N 秒」寫進提示條 */
  function startProgress() {
    stopProgress();
    progressTimer = setInterval(function () {
      if (state.status !== 'waking') { stopProgress(); return; }
      var secs = Math.round((Date.now() - state.startedAt) / 1000);
      paintBanner(true, '🟡 伺服器正在從休眠中喚醒（已等待 ' + secs
        + ' 秒，約需 20–30 秒），請稍候…');
    }, PROGRESS_MS);
  }

  function stopProgress() {
    if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
  }

  /**
   * 發一次探測。不重複 abort、不在這裡做 UI 決策。
   *
   * @param {*} slowTimer 2 秒的 UI 計時器；請求回來就清掉它
   */
  function attempt(slowTimer) {
    state.attempts += 1;

    ping(WAKE_PROBE_MS).then(function (body) {
      if (slowTimer) clearTimeout(slowTimer);
      if (state.status === 'ready') return;
      onReady(body);
    }).catch(function (err) {
      if (slowTimer) clearTimeout(slowTimer);

      var elapsed = Date.now() - state.startedAt;
      set({ lastError: err && err.message ? err.message : '未知' });

      /*
       * 失敗了。兩種情況要分開：
       *   · 還沒超過總預算 → 這可能是「這次特別慢」，再試一次
       *   · 超過總預算   → 判定失敗，讓使用者知道要重新整理
       *
       * 值得注意：45 秒逾時後 elapsed 通常已經接近 45 秒，
       * 距離 60 秒的預算只剩約 15 秒。第二次探測會用剩餘時間，
       * 而不是再給滿 45 秒——否則實際等待會變成 90 秒。
       */
      if (state.status === 'checking') enterWaking();

      if (elapsed >= MAX_WAIT_MS) {
        stopProgress();
        set({ status: 'failed' });
        paintStatus('連線失敗', 'err');
        paintBanner(true, '🔴 伺服器喚醒逾時（已等待 ' + Math.round(elapsed / 1000)
          + ' 秒）。可能是服務異常，請稍後重新整理。');
        return;
      }

      var remain = MAX_WAIT_MS - elapsed;
      setTimeout(function () {
        if (state.status === 'waking' || state.status === 'checking') {
          ping(Math.max(5000, remain)).then(function (body) {
            if (state.status === 'ready') return;
            onReady(body);
          }).catch(function (err2) {
            stopProgress();
            set({ status: 'failed', lastError: err2 && err2.message ? err2.message : '未知' });
            paintStatus('連線失敗', 'err');
            paintBanner(true, '🔴 伺服器喚醒逾時。可能是服務異常，請稍後重新整理。');
          });
        }
      }, Math.min(POLL_MS, remain));
    });
  }

  function onReady(body) {
    stopProgress();
    var elapsed = state.startedAt ? Date.now() - state.startedAt : 0;
    set({ status: 'ready', wokeAt: Date.now(), lastError: null });
    paintStatus('就緒', 'ok');
    paintBanner(false);
    /* 若真的等了超過 2 秒，在 console 留一筆，
       方便判斷「這次開頁是不是踩到冷啟動」而不必去翻伺服器日誌。 */
    if (elapsed > SLOW_MS) {
      console.info('[wake] 冷啟動完成，耗時 ' + Math.round(elapsed / 1000) + ' 秒',
        body && body.uptimeSec != null ? '（伺服器 uptime ' + body.uptimeSec + 's）' : '');
    }
  }

  /**
   * 等伺服器就緒。上層可以用它來延後「真正需要資料」的請求：
   *
   *   SA.wake.wait().then(function(){ analyze(); })
   *
   * 若已經 ready 就立刻 resolve，不會多等。
   */
  function wait() {
    return new Promise(function (resolve, reject) {
      if (state.status === 'ready') { resolve(state); return; }
      if (state.status === 'failed') { reject(new Error(state.lastError || '喚醒失敗')); return; }
      var off = function (s) {
        if (s.status === 'ready') { remove(); resolve(s); }
        else if (s.status === 'failed') { remove(); reject(new Error(s.lastError || '喚醒失敗')); }
      };
      var remove = function () {
        var i = listeners.indexOf(off);
        if (i >= 0) listeners.splice(i, 1);
      };
      listeners.push(off);
    });
  }

  /* ── 對外介面 ──────────────────────────────────────────── */
  window.SA = window.SA || {};
  window.SA.wake = {
    start: wake,
    wait: wait,
    state: state,
    /** 讓其他模組可以訂閱狀態變化（例如顯示「喚醒後自動重試」） */
    onChange: function (fn) {
      if (typeof fn === 'function') listeners.push(fn);
    },
    SLOW_MS: SLOW_MS,
  };
})();
