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
  SA.clsOf = function (v) { return v > 0 ? 'pos' : v < 0 ? 'neg' : 'flat'; };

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

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initNavScrollHint);
  } else {
    initNavScrollHint();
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

    /* 查詢區是全站共用的一份 DOM（見 index.html 的註解）。
       只在「需要輸入標的」的兩個入口露出：主頁與看盤工作台。
       選股／宏觀／版塊／觀察清單各有自己的操作流，硬塞搜尋框
       只會把主內容往下推。 */
    var searchCard = document.getElementById('searchCard');
    if (searchCard) searchCard.hidden = (name !== 'home' && name !== 'chart');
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
