/* ===================================================
   圖表優先看盤工作台（WB-20261206-06 · 車道 C）
   ===================================================

   把「圖表藏在子分頁、往下捲就不見」的版面，改成

     左側工具欄（56 ↔ 168）＋ 中央常駐主圖（可拖曳分屏）＋
     下方獨立捲動內容艙 ＋ 右側股指／個股走勢欄（full / mini / hidden）

   ── 為什麼是「搬」而不是「重畫」──────────────────────────
   正式版的 `#priceChart` 綁著 5 個模組：手勢（app.js）、框選
   （range-analysis.js）、圖層計數（updateLayersCount）、全螢幕
   （fsApply）、以及 `__geom` 契約（測試靠它對帳）。任何一個改成
   自己畫，都會讓上面五件事同時失效。
   所以本模組**只搬 DOM 位置**：`#priceChart` 的 id、事件、
   幾何契約一個字都不動，搬完之後所有模組照常運作。

   ── 為什麼不改 index.html 的靜態結構 ────────────────────
   Gate 2（verify-blocks.js）以靜態 HTML 解析 43 / 20 = 63 的標題
   基線。本模組把所有搬移都放在執行期（appendChild），靜態檔幾乎
   不動 → 基線天然不變。反過來說，若把 `#viewChart` 手寫進新容器，
   就得同步重算基線，風險高且沒有收益。

   ── 為什麼手機完全不進來 ────────────────────────────────
   `DESK.matches` 不到 1181px 一律 early return，且 unmount 會把
   所有被搬走的節點放回原位。手機版版面與改動前逐像素相同。

   ── 兩個 localStorage 持久化（DEMO 沒有，本單自補）────────
   `sa.cockpit.split`（分屏高度 32–78%）
   `sa.cockpit.right`（full / mini / hidden）
   `sa.cockpit.left`（工具欄展開與否）
   `sa.cockpit.theater`（加寬）

   ── 主圖合一（D20261209 已解決，回饋 #1 / #3 / #14）──────
   派工單 P0-2 原本要求「點 ES／NQ／SOX／VIX → 載入同一張主圖」，
   當時判定不成立，理由是：
     ① `/api/analyze?symbol=ES=F` 回 INVALID_FORMAT（`=` 不在字符集）
     ② drawChart 需要完整 analyze payload，無法用純 OHLC 餵進去
   所以當時退而求其次，把股指列做成「報價＋Sparkline」，點擊跳首頁
   指數圖 —— 但這正是使用者抱怨的來源：跳過去之後**兩張圖上下疊著**，
   個股主圖沒有讓位，眼睛看到的仍是上面那張。

   現在兩個障礙都已排除：
     ① 已放行 `^` 前綴的指數代碼（^VIX / ^GSPC / ^IXIC…）
     ② 現貨指數的 analyze 回傳與個股同構：250 根日線、3 支撐、
        3 壓力、買區、預測、評分一應俱全（實測 ^GSPC）
   於是改用現貨指數代碼（^GSPC / ^NDX / ^DJI），**同一個代碼同時
   支援報價與主圖分析**，點股指直接走 `#/detail/<指數>`，在原本那個
   主圖位置換內容，不再新增第二張圖。
   ⚠ 代價：期貨含盤前盤後、有基差，現貨只有交易時段。價格數字不同，
     故列名由「標普 500 期貨」改為「標普 500」，不冒充期貨。
   =================================================== */
(function () {
  'use strict';

  var SA = (window.SA = window.SA || {});
  var $ = function (id) { return document.getElementById(id); };
  var esc = SA.esc || function (s) { return String(s == null ? '' : s); };

  var DESK = window.matchMedia
    ? window.matchMedia('(min-width: 1181px)')
    : { matches: false, addListener: function () {} };

  var KEY = {
    split: 'sa.cockpit.split',
    right: 'sa.cockpit.right',
    left: 'sa.cockpit.left',
    theater: 'sa.cockpit.theater'
  };

  /* 與上欄市場脈動同一組指數。key 只給 `SA.homeKline.selectKey` 用，
     sym 才是 /api/quote 的代碼。 */
  /*
   * ── 為什麼改用「現貨指數」而不是期貨（D20261209 · 主圖合一）──────
   * 原本 ES / NQ / YM 用的是 CME 期貨（ES=F / NQ=F / YM=F）。那在
   * 「只看報價與 Sparkline」的年代沒問題，但要接主圖就撞牆了：
   *
   *   /api/analyze?symbol=ES=F  →  INVALID_FORMAT
   *
   * 因為 `=` 不在 normalizeSymbol 的任何字符集裡。而 drawChart 需要
   * 完整的 analyze payload（levels / buyZone / pred / meta），不是
   * 一組 OHLC 就能畫 —— 所以期貨代碼根本進不了主圖。
   *
   * 改用現貨指數後，同一個代碼同時支援兩件事：
   *   /api/quote?symbols=^GSPC     → 報價 + Sparkline ✓
   *   /api/analyze?symbol=^GSPC    → 250 根日線 + 支撐壓力 + 買區 ✓
   *
   * 這才是「合一」的真正含義：**一份代碼、一份資料源**，而不是
   * 右欄顯示期貨、主圖顯示別的東西（那正是使用者抱怨的「兩個圖」）。
   *
   * ⚠ 語意差異要說清楚，不能默默換掉：
   *   期貨（ES=F）含盤前盤後、有基差，現貨（^GSPC）只有交易時段。
   *   對「看趨勢、找支撐壓力」這件事兩者結論一致，但**價格數字
   *   不同**。所以列名從「標普 500 期貨」改成「標普 500」，
   *   不冒充期貨。
   */
  /*
   * 排序用市值（美元，粗量級，不是精確值）。
   *
   * ── 為什麼是市值而不是漲跌幅 ──────────────────────────────
   * 使用者原話（#2）：「應該按市值大小排序，第一個不應該排 VIX」。
   * 若按漲跌幅排，每天順序都不一樣 —— 早上看到的第一列下午就跑了，
   * 而這一欄的用途是「掃一眼大盤」，不是「找今天動最多的」。
   * 市值排序穩定，且「越大越重要」符合直覺。
   *
   * ── 為什麼 VIX 排最後而不是中間 ──────────────────────────
   * VIX 不是市值概念（它是波動率），硬塞一個市值只會誤導。
   * 給 0 讓它沉底，但**不能移除** —— 它是最常被看的指標之一。
   * 0 也讓「非市值標的沉底」變成一個可預測的規則，
   * 以後加債券殖利率、美元指數之類的非市值標的也照此處理。
   *
   * ⚠ 數字粗到只剩量級差異（兆對兆、千億對千億），這樣就夠了：
   *   這些數值會隨行情變動，寫太精確反而要一直回來改，
   *   而排序只需要「誰比誰大」不會翻轉。
   */
  var INDICES = [
    { sym: '^GSPC', key: 'ES', name: '標普 500', region: 'us', capUsd: 5.2e13 },
    { sym: '^NDX', key: 'NQ', name: '納斯達克 100', region: 'us', capUsd: 2.6e13 },
    { sym: '^DJI', key: 'YM', name: '道瓊工業', region: 'us', capUsd: 1.6e13 },
    { sym: '^SOX', key: 'SOX', name: '費城半導體', region: 'us', capUsd: 2.8e12 },
    { sym: '^VIX', key: 'VIX', name: '波動率指數', region: 'us', capUsd: 0 },
    /*
     * ── 亞洲股指（回饋 #20）──────────────────────────────────────
     * 使用者原話：「除了這幾個，還需要添加其他股指（台股、韓股、日股等）
     * 而且要用中文顯示」。
     *
     * 為什麼這四個（而不是更多）：
     *   台／韓／日是華語使用者最常拿來與美股對照的三個市場，
     *   加上港股是同一時區的參照點。再多就成了行情牆，不是脈動條。
     *   每一檔都實測過 /api/analyze 回 250 根日線（見提交訊息），
     *   所以點進去和美股指數一樣能看主圖，不是只能看報價的死資料。
     *
     * ⚠ key 必須唯一，而且**不能**與上面五個撞號：
     *   key 同時是 `data-ck-index` 的值與點擊後查 INDICES 的鍵。
     *   撞號的後果不是報錯，是「點台股跑到費半」——而且畫面上
     *   一切正常，只有懂的人看得出來。用 TW/KR/JP/HK 前綴避免。
     *
     * ⚠ region: 'asia' 是給分組顯示用的，不是分類學癖好：
     *   把九檔平鋪在一列，使用者要自己找「哪個是台股」；
     *   分組後「美股／亞洲」一眼可辨，也讓 VIX 這種非股票指數
     *   不會跟日經混在一起看。
     *
     * ⚠ 港股（^HSI）的中文名寫「恒生指數」，歸在亞洲組——
     *   它是中國香港的指數，不與台／韓／日並列成「國家」概念。
     */
    { sym: '^TWII', key: 'TW', name: '台灣加權', region: 'asia', capUsd: 2.4e12 },
    { sym: '^KS11', key: 'KR', name: '韓國綜合', region: 'asia', capUsd: 2.1e12 },
    { sym: '^N225', key: 'JP', name: '日經 225', region: 'asia', capUsd: 4.5e12 },
    { sym: '^HSI', key: 'HK', name: '恒生指數', region: 'asia', capUsd: 3.8e12 }
  ];

  /*
   * 依市值由大到小排序，同值時保持原宣告順序。
   *
   * 為什麼用 slice() 而不是直接 sort：
   *   Array.prototype.sort 是就地排序，直接對 INDICES 排會把
   *   「宣告順序」永久改掉 —— 而 indexName() 之類的查表雖然不受
   *   影響，但之後有人在宣告順序上做假設（例如「VIX 一定在第五個」）
   *   就會踩到。排序是「顯示時的行為」，不該改動資料本身。
   *
   * 為什麼同值要穩定：
   *   美股與亞洲各自內部若有同市值（或都給 0），順序不該每次渲染
   *   都跳動。這一代 V8 的 sort 已穩定，但用比較函式明確表達
   *   「相等就維持原序」比依賴引擎實作安全。
   */
  function sortByCap(list) {
    return list.slice().sort(function (a, b) {
      var ca = a.capUsd || 0;
      var cb = b.capUsd || 0;
      if (cb !== ca) return cb - ca;
      return 0;
    });
  }

  var S = {
    built: false,
    active: false,
    split: 68,
    right: 'full',
    left: false,
    theater: false,
    filter: 'all',
    quotes: {},
    quoteTimer: null,
    quoteBusy: false,
    sig: '',
    moves: [],
    drag: null,
    rightWasHidden: false,
    tickTimer: null
  };

  function lsGet(key, dft) {
    try {
      var v = window.localStorage.getItem(key);
      return v === null ? dft : v;
    } catch (e) { return dft; }
  }
  function lsSet(key, val) {
    try { window.localStorage.setItem(key, String(val)); } catch (e) { /* 私密模式忽略 */ }
  }

  /* ---------------- 路由 ---------------- */

  function routeName() {
    if (typeof SA.currentRoute === 'function') {
      var r = SA.currentRoute();
      if (r && r.name) return r.name;
    }
    var h = String(location.hash || '');
    if (h.indexOf('#/detail/') === 0 || h.indexOf('#/stock/') === 0) return 'detail';
    return 'predict';
  }

  function wantCockpit() {
    if (!DESK.matches) return false;
    var n = routeName();
    return n === 'detail' || n === 'predict';
  }

  /* ---------------- 搬移紀錄 ---------------- */

  function remember(node) {
    if (!node || !node.parentNode) return;
    S.moves.push({ node: node, parent: node.parentNode, next: node.nextSibling });
  }

  function restoreAll() {
    for (var i = S.moves.length - 1; i >= 0; i -= 1) {
      var m = S.moves[i];
      if (!m.parent) continue;
      try {
        if (m.next && m.next.parentNode === m.parent) m.parent.insertBefore(m.node, m.next);
        else m.parent.appendChild(m.node);
      } catch (e) { /* 節點被外部移除就跳過 */ }
      /* 搬移時改過的東西要還原。
         目前只有搜尋框的 placeholder（進標題列時縮短成
         「代碼／名稱，如 AAPL」）與 .ck-title-search 這個樣式類別。
         不還原的後果是回首页後搜尋框仍帶著工作台的窄寬度與短
         placeholder——首頁那張大搜尋卡看起來縮水了，而且沒有報錯。 */
      try {
        if (m.node && m.node.classList) m.node.classList.remove('ck-title-search');
        var inp = m.node && m.node.querySelector ? m.node.querySelector('#symbolInput') : null;
        if (inp) {
          var full = inp.getAttribute('data-full-ph');
          if (full) inp.setAttribute('placeholder', full);
          inp.removeAttribute('data-full-ph');
        }
      } catch (e) { /* 還原失敗不該讓 unmount 中斷 */ }
      /* #searchHint 也被搬過（掛進 .search-field 當浮層）。
         它不在 ck-title-search 那個節點底下，所以上一段掃不到它。
         ⚠ CSS 是靠 `.ck-title-search #searchHint`（DOM 位置）生效的，
           不是靠 .ck-hint —— 因為 app.js 每次都整條重寫 className。
           這裡移除它只是清乾淨，避免節點回到首頁後還掛著一個
           沒有樣式支撐的殘留類別。 */
      try {
        if (m.node && m.node.id === 'searchHint') m.node.classList.remove('ck-hint');
      } catch (e) { /* 同上 */ }
    }
    S.moves = [];
  }

  function el(tag, cls, id) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (id) n.id = id;
    return n;
  }

  function btn(label, id, cls, title) {
    var b = el('button', cls || 'ck-t-btn', id);
    b.type = 'button';
    if (title) b.title = title;
    b.innerHTML = label;
    return b;
  }

  /* ============================================================
     建構骨架（只做一次）
     ============================================================ */

  function build() {
    if (S.built) return;
    var wb = $('workbench');
    var center = $('railCenter');
    if (!wb || !center || !$('railRight')) return;

    /* ── ① 左側工具欄 ─────────────────────────────────────
       三組：互動 / 模式 / 圖層，加底部「加寬」。
       收窄時只留圖示（56px），展開時才有文字（168px）。 */
    var tools = el('aside', 'ck-tools', 'cockpitTools');
    tools.setAttribute('aria-label', '圖表工具欄');
    tools.innerHTML =
      '<div class="ck-tools-top">'
      + '  <button type="button" class="ck-t-btn" id="ckToolsToggle" title="收窄／展開工具欄（[）">'
      + '    <span class="ck-ico">⇔</span><span class="ck-lbl">收窄工具欄</span></button>'
      + '  <div class="ck-sep"></div>'
      /*
       * ── 查詢（回饋 #19）──────────────────────────────────────
       * 使用者原話：「在圖表標題處放搜尋欄，需要可以提示股票那種」。
       *
       * 搜尋表單在下面（標題列那一段）被搬進去，這裡**不設槽位**。
       * 曾經在工具欄放過一個「查詢」槽，但工具欄預設收窄（56px）、
       * 槽位在收窄時是 display:none，於是搜尋框在 1181px 以上
       * 完全消失——那不是位置不理想，是把唯一的換股入口封死。
       * 詳見下方搬移處的註解。
       */
      + '  <div class="ck-cap">互動</div>'
      + '  <div class="ck-slot" id="ckSlotTool"></div>'
      + '  <div class="ck-sep"></div>'
      + '  <div class="ck-cap">模式</div>'
      + '  <div class="ck-slot" id="ckSlotMode"></div>'
      + '  <div class="ck-sep"></div>'
      + '  <div class="ck-slot" id="ckSlotLayers"></div>'
      + '</div>'
      + '<div class="ck-tools-bot">'
      + '  <button type="button" class="ck-t-btn" id="ckTheaterBtn" title="第一段放大：收起右欄，主圖吃滿寬度（W）">'
      + '    <span class="ck-ico">⤢</span><span class="ck-lbl">加寬</span></button>'
      + '</div>';
    wb.insertBefore(tools, wb.firstChild);

    /* ── ② 中央：主圖區 / 拉桿 / 下艙 ───────────────────── */
    var chartZone = el('div', 'ck-chart-zone', 'cockpitChart');
    chartZone.setAttribute('aria-label', '常駐互動主圖');

    var splitter = el('div', 'ck-splitter', 'cockpitSplitter');
    splitter.title = '上下拖曳調整互動圖表高度';
    splitter.innerHTML = '<span class="ck-grip"></span>'
      + '<span class="ck-splitter-t">⇅ 上下拖曳調整圖表比例（下方內容自由捲動，上方主圖永遠常駐）</span>'
      + '<span class="ck-grip"></span>';

    var dock = el('div', 'ck-dock', 'cockpitDock');
    dock.setAttribute('aria-label', '下方內容艙');

    center.insertBefore(chartZone, center.firstChild);
    center.insertBefore(splitter, chartZone.nextSibling);
    center.insertBefore(dock, splitter.nextSibling);

    /* 既有視圖全部搬進下艙。先收集再搬，否則邊搬邊改 children 會漏。
       ⚠ 每一個都要 remember()。這是全模組最危險的一步：
         `unmount()` 最後會把 #cockpitDock 整個移除；若視圖沒有被登記，
         它們會跟著容器一起從文件消失 —— 手機版會變成一片空白，
         而且 console 完全乾淨（節點只是不在樹上，不是報錯）。
         這種「版面空白但零錯誤」的失敗最難查，所以這裡一個都不能漏。 */
    var kids = Array.prototype.slice.call(center.children);
    for (var i = 0; i < kids.length; i += 1) {
      var k = kids[i];
      if (k === chartZone || k === splitter || k === dock) continue;
      remember(k);
      dock.appendChild(k);
    }

    /* ── ③ 圖表卡搬進主圖區 ───────────────────────────────
       注意：`#panel-tech` 內其餘 8 張卡留在原地不動，子分頁照舊。 */
    var card = document.querySelector('#panel-tech .chart-card')
      || document.querySelector('.chart-card');
    if (card) {
      remember(card);
      card.classList.add('is-ck-card');
      chartZone.appendChild(card);
    }

    /* ── ③b 圖卡的「註腳」搬進下艙 ────────────────────────
       圖例、手勢說明、訊號統計（trend/peak/trough）、研究摘要原本都掛在
       圖卡裡。主圖改成固定高度之後，這些區塊若留在卡內就會把畫布壓扁
       ——它們的內容長度是資料決定的（統計區塊有資料就長），
       不能用固定高度去配。
       把它們搬進下艙（而不是用 display:none 藏起來）有兩個好處：
         ① 既有測試（#peakStats / #troughStats 可見性）不受影響；
         ② 使用者要看統計時往下捲就有，不必離開這一頁。 */
    if (card) {
      var notes = el('section', 'ck-notes', 'ckChartNotes');
      notes.setAttribute('aria-label', '圖表說明與訊號統計');
      notes.innerHTML = '<div class="ck-notes-hdr">圖表圖例與訊號統計</div><div id="ckNotesBody"></div>';
      dock.insertBefore(notes, dock.firstChild);
      /* ── #chartLegend 刻意不在這份清單裡（v1.0.90）──────────────
         回饋 #12：「圖例應該放到價格走勢和技術位互動圖表中」。
         v1.0.75 建立工作台時把它跟著這些「說明類」節點一起搬進下艙，
         於是 CSS 裡那條 `.chart-wrap .chart-legend { position:absolute }`
         變成永不生效的死規則 —— 圖例確實回到了使用者抱怨的位置
         （下艙，要往下捲才看得到），而 console 完全乾淨。

         為什麼現在搬到主圖區而不是留在下艙：
           統計類節點（trendStats / peakStats / troughStats …）是
           「想知道細節時往下捲」的補充資訊，放進下艙是對的。
           但圖例是「這一堆線是什麼顏色」的解碼表，看圖的當下就要
           讀得到 —— 它跟統計不是同一類東西。

         ⚠ 為什麼放在畫布「下方」而不是像 CSS 原本設想的
           絕對定位疊在畫布裡：
           回饋 #15／#17 說「這個圖層會擋住我視線」、「放到標題那裡去」。
           實測圖例是 723×18px，畫布只有 1041×219px ——
           疊進去會蓋掉大半條 K 線，正是 #15 抱怨的事。
           放在畫布正下方：屬於同一張圖表卡（滿足 #12），
           但完全不重疊（滿足 #15／#17）。

         搬走之後下艙少掉 18px，CK_NOTES_RESERVE 會跟著收，
         所以主圖區拿到的高度不變。 */
      var noteIds = ['trendStats', 'peakStats', 'troughStats', 'researchDigest', 'chartInfoBar'];
      var notesBody = $('ckNotesBody');
      for (var ni = 0; ni < noteIds.length; ni += 1) {
        var nn = $(noteIds[ni]);
        if (nn) { remember(nn); notesBody.appendChild(nn); }
      }
      var help = card.querySelector('.chart-help');
      if (help) { remember(help); notesBody.appendChild(help); }
    }

    /* ── ④ 工具搬進左欄 ─────────────────────────────────
       搬的是既有節點（不是複製），id 與已綁定的監聽全部沿用。 */
    if (card) {
      var modeGroup = card.querySelector('.mode-group');
      var layers = card.querySelector('#chartLayers');
      var raBtn = card.querySelector('#raToolBtn');
      if (modeGroup) { remember(modeGroup); $('ckSlotMode').appendChild(modeGroup); }
      if (layers) {
        remember(layers);
        layers.classList.add('ck-layers');
        $('ckSlotLayers').appendChild(layers);
      }
      if (raBtn) {
        remember(raBtn);
        raBtn.classList.add('ck-ra-btn');
        $('ckSlotTool').appendChild(raBtn);
      }

      /*
       * 搜尋表單搬到**圖表標題列**（回饋 #19）。
       *
       * ── 原本搬錯地方（這是一個真的被測試抓到的回歸）──────────────
       *
       * 使用者原話：「在**圖表標題處**放搜尋欄，需要可以提示股票那種」。
       *
       * 第一次實作把表單搬進左側工具欄的「查詢」槽（#ckSlotSearch）。
       * 結果是：工具欄預設收窄（56px，S.left 預設 false），那個槽的
       * CSS 是 `.ck-slot-search { display: none }`、只有展開時才顯示，
       * 於是整條搜尋框在 1181px 以上**完全不存在於畫面上**——
       * 寬度 0、高度 0、座標 (0,0)。而它正是「換一檔」的唯一入口
       * （#symbolInput 也被一起搬走，連鍵盤都到不了）。
       *
       * 這比「位置不理想」嚴重得多：不是搬家，是把門封起來。
       * e2e-merged-chart 就是卡在「找不到 #symbolInput」而紅燈。
       *
       * 所以搬回使用者說的地方：標題列。那也正是他一直想要的位置——
       * 標題回答「我在看哪一檔」，搜尋欄就在旁邊回答「換哪一檔」。
       *
       * ⚠ 搬的是整個 #searchForm，而它原本在 #searchCard 裡。
       *   表單被搬走後 #searchCard 會剩下 chips 與提示文字，
       *   在首頁（#/home）看起來會像「表單不見了」。
       *   但工作台只在 detail / predict 路由成立（見 routeKey），
       *   而 #searchCard 只在首頁顯示——兩者不會同時出現。
       *   unmount 時 restoreAll() 會把它放回原位（含 nextSibling），
       *   首頁因此完全復原。
       *
       * 為什麼不「兩邊各放一個」：
       *   建議清單（#suggestions）、驗證（validateInput）、送出後的
       *   analyze() 全都綁在那一個表單上。複製一份 = 兩套狀態，
       *   遲早出現「上面的有建議、下面的沒有」這種修不完的問題。
       *   用既有節點搬移（remember + appendChild），id 與監聽全部沿用。
       */
      var sForm = document.getElementById('searchForm');
      var sHost = card.querySelector('.chart-title-row');
      if (sForm && sHost) {
        remember(sForm);
        sForm.classList.add('ck-title-search');
        /* placeholder 在 268px 的寬度裡會被截斷成「輸入股票代碼或名稱，例如
           AAPL、07…」——截在一個逗號上，看起來像壞掉。縮短成短句。
           存回 data.fullPh 讓 restoreAll() 之後的首頁能還原原文。 */
        var sInp = sForm.querySelector('#symbolInput');
        if (sInp) {
          sInp.setAttribute('data-full-ph', sInp.getAttribute('placeholder') || '');
          sInp.setAttribute('placeholder', '代碼／名稱，如 AAPL');
        }
        /* 插在標題列最前面：搜尋「換哪一檔」比讀標題更常發生，
           且放最前面在窄寬度換行時也排得下（見 styles.css）。 */
        sHost.insertBefore(sForm, sHost.firstChild);

        /* ── 提示行必須跟著表單走（這是一個真的被漏掉的節點）────────
         *
         * 症狀（1528×742 實測）：
         *   輸入「###」，.invalid 紅框正確出現在標題列的輸入框上，
         *   但錯誤文字「格式無法辨識，請輸入代碼…」render 在 y=701，
         *   而輸入框底部在 y=209 —— **相距 492px**，而且那條提示
         *   還在 #cockpitDock 裡被裁掉 9px，只露出半行。
         *
         * 根因：這裡只搬了 #searchForm，而 #searchHint 是它的
         * **兄弟節點**（在 #searchCard 內、<form> 之後）。
         * app.js:8031 的驗證邏輯是 `$('searchHint').textContent = v.message`，
         * 它認 id 不認位置，所以文字照樣寫得進去、也不報錯 ——
         * 只是寫到了一個已經離輸入框 500px 遠的地方。
         *
         * 為什麼先前沒被發現：預設提示文字（「支援美股代碼…」）在
         * 正常狀態下看起來像卡片註解，不像錯位的東西；只有真的
         * 打錯字、紅字跳出來時，才會發現「錯誤訊息在下面很遠」。
         *
         * 搬法：掛進 .search-field（它已是 position:relative），
         * 由 CSS 絕對定位成輸入框下方的浮層 ——
         * 不佔標題列高度，所以圖表頭不會因此變高（e2e-zoombar-layout
         * 量的是 .chart-head 高度，浮層不參與版面）。
         */
        var sHint = document.getElementById('searchHint');
        var sField = sForm.querySelector('.search-field');
        if (sHint && sField) {
          remember(sHint);
          sHint.classList.add('ck-hint');
          sField.appendChild(sHint);
        }
      }

      /* 標題列補一行「代碼 · 現價 · 漲跌」，與 DEMO 的 chart-header 對齊。
         內容由 updateQuote() 從 SA.state.data 讀，不另打 API。

         ── 為什麼要先清掉舊的（v1.0.94 修 · 回饋的「膠囊累積」）──────
         實測：detail → screen → detail 來回三次，`.ck-quote` 變成 4 個、
         `#ckQuote` 也有 4 個（重複 id）。每切一次就多一顆，而
         `$('ckQuote')` 只抓第一個，所以 updateQuote() 永遠只更新得到
         最早那一顆 —— 後面幾顆停在掛載當時的「—」或上一檔的價格。

         為什麼不是「只在沒有時才建」：mount 時舊節點還在 DOM 裡
         （restoreAll 只還原它記得的節點，這顆是 mount 時新建的，
         本來就不在它的記憶裡），所以「沒有才建」永遠是「有」。
         正確做法是**先移除同類節點再建**，讓每次 mount 都以一個
         乾淨的標題列為起點。

         ⚠ 用 querySelectorAll 迴圈而不是 `.remove()` 單發：
           已經累積的樹（使用者開著分頁沒重載）也要能被收斂回 1 個。 */
      var titleRow = card.querySelector('.chart-title-row');
      if (titleRow) {
        var stale = titleRow.querySelectorAll('.ck-quote');
        for (var si = 0; si < stale.length; si += 1) {
          if (stale[si].parentNode) stale[si].parentNode.removeChild(stale[si]);
        }
        var q = el('div', 'ck-quote', 'ckQuote');
        q.hidden = true;
        var h2 = titleRow.querySelector('h2');
        if (h2 && h2.nextSibling) titleRow.insertBefore(q, h2.nextSibling);
        else titleRow.appendChild(q);
      }
    }

    /* ── ⑤ 右側：股指 ＋ 觀察清單 ───────────────────────
       觀察清單沿用 pulse.js 的渲染結果（`#railWtList` 等節點搬進來），
       不重寫一套清單邏輯——否則清單會有兩個真相來源。 */
    var right = $('railRight');
    var rail = el('div', 'ck-rail', 'ckRail');
    rail.innerHTML =
      '<div class="ck-rail-head">'
      + '  <div class="ck-rail-title-row">'
      + '    <span class="ck-rail-title">股指 &amp; 個股</span>'
      + '    <span class="ck-rail-hint">↑/↓ 巡盤</span>'
      + '    <button type="button" class="ck-rail-collapse" id="ckRailCollapse" title="收縮成迷你欄／展開（]）">»</button>'
      + '  </div>'
      + '  <div class="ck-rail-tabs" role="group" aria-label="右欄篩選">'
      + '    <button type="button" class="ck-rail-tab is-active" data-ckfilter="all">同屏全覽</button>'
      + '    <button type="button" class="ck-rail-tab" data-ckfilter="index">股指</button>'
      + '    <button type="button" class="ck-rail-tab" data-ckfilter="stock">個股</button>'
      + '  </div>'
      + '</div>'
      + '<div class="ck-rail-body" id="ckRailBody">'
      + '  <div class="ck-sec" id="ckIdxSec">'
      + '    <div class="ck-sec-hdr"><span>📊 股指脈動</span><span class="ck-sec-note">昨收虛線 · Sparkline</span></div>'
      + '    <div id="ckIdxRows" class="ck-rows"></div>'
      + '  </div>'
      + '  <div class="ck-sec" id="ckWtSec">'
      + '    <div class="ck-sec-hdr"><span>⭐ 觀察清單</span><span class="ck-sec-note" id="ckWtCount">—</span></div>'
      + '    <div id="ckWtSlot"></div>'
      + '    <div id="ckWtFoot"></div>'
      + '  </div>'
      + '</div>';
    right.insertBefore(rail, right.firstChild);

    var wtList = $('railWtList');
    var wtEmpty = $('railWtEmpty');
    var wtForm = $('railWtAddForm');
    if (wtList) { remember(wtList); $('ckWtSlot').appendChild(wtList); }
    if (wtEmpty) { remember(wtEmpty); $('ckWtSlot').appendChild(wtEmpty); }
    if (wtForm) { remember(wtForm); $('ckWtFoot').appendChild(wtForm); }

    bindAll();
    S.built = true;
  }

  /* ============================================================
     版面套用
     ============================================================ */

  function apply() {
    var wb = $('workbench');
    var wrap = document.querySelector('.wrap');
    if (!wb) return;

    document.body.classList.toggle('is-cockpit', S.active);
    wb.setAttribute('data-ck-left', S.left ? 'expanded' : 'narrow');
    wb.setAttribute('data-ck-right', S.theater ? 'hidden' : S.right);
    wb.setAttribute('data-ck-theater', S.theater ? '1' : '0');

    var tools = $('cockpitTools');
    if (tools) tools.classList.toggle('is-expanded', S.left);

    var rail = $('ckRail');
    if (rail) {
      rail.classList.toggle('is-mini', !S.theater && S.right === 'mini');
      var cb = $('ckRailCollapse');
      if (cb) cb.textContent = (!S.theater && S.right === 'mini') ? '«' : '»';
    }

    /* pulse.js 在 /api/pulse 沒有 items 時會把 #railRight 設回 hidden。
       它比本模組晚非同步回來，所以「mount 時設 false」只夠撐到那一刻。
       看盤工作台的右欄是版面主角（股指＋觀察清單），
       不能被上欄脈動的資料狀態決定生死 → 只要 active 就維持可見。 */
    if (S.active) {
      var rr = $('railRight');
      if (rr && rr.hidden) rr.hidden = false;
    }

    var chartZone = $('cockpitChart');
    if (chartZone) applyZone();

    var tb = $('ckTheaterBtn');
    if (tb) {
      var on = S.theater;
      tb.innerHTML = '<span class="ck-ico">' + (on ? '⤡' : '⤢') + '</span>'
        + '<span class="ck-lbl">' + (on ? '還原寬度' : '加寬') + '</span>';
      tb.classList.toggle('is-on', on);
    }

    if (wrap) {
      wrap.style.height = '';
      if (S.active) {
        /* .wrap 的高度必須等於「視窗高 − 它上面那些常駐列」。
           用 rect 量而不是硬寫 calc()：上欄脈動可隱藏、頂欄高度
           也會隨斷點變，寫死任何一個值都會在某個寬度下多出或短少。 */
        try { window.scrollTo(0, 0); } catch (e) { /* 忽略 */ }
        var top = wrap.getBoundingClientRect().top;
        /* ── v1.0.96：.wrap 改成「內容自然撐高」──── ────────────
           原本這裡寫死 `height = 視窗高 − top`，等於把整頁鎖在一個
           100vh 的殼裡。那個殼正是「上下互相擠壓」的根源：
           上區吃 68%、下艙只剩 224px，而「技術」分頁內容有 4,923px，
           可視率 4.5% —— 下艙有捲軸、看起來有東西，實際等於看不到。

           現在上下兩區各有自己的高度（見 applyZone），
           .wrap 只負責把它們接起來，超出視窗就整頁捲動。
           下限 360 仍保留：視窗極矮時不至於塌成一片。 */
        void top;
        wrap.style.minHeight = '0';
      }
    }

    renderRail();
    if (SA.redrawChart) requestAnimationFrame(function () { SA.redrawChart(); });
  }

  /* ============================================================
     上區（主圖）高度 —— v1.0.96 上下獨立
     ============================================================ */

  /* 主圖區的可視高度下限。使用者把拉桿拖到最小時，畫布仍要
     留得下 K 線主體＋24px OHLCV 讀數列，否則「縮小」等於「弄瞎」。 */
  var ZONE_MIN = 320;

  /* 主圖區的可視高度上限。超過這個值就沒有意義了：主圖再高，
     眼睛也只能掃到一屏，而下艙會被推到必須整頁捲動才看得到。 */
  var ZONE_MAX = 760;

  /* 分屏比例的預設值。原本宣告在 init() 裡面（區域變數），
     v1.0.96 的 applyZone() 在模組層就要用它換算 px，
     留在 init() 內會 ReferenceError（實測：整份 cockpit 初始化中斷，
     下艙停在 420px 但上區永遠是 361px）。提到模組層。 */
  var SPLIT_DEFAULT = 68;

  /* 依 split 百分比算出「上區固定 px 高度」並寫進 #cockpitChart。
     ── 為什麼是 px 而不是 % ────────────────────────────────────
     v1.0.95 以前寫 `flexBasis = split%` + `height = split%`。
     百分比是相對 #railCenter 的，而 railCenter 又被 `.wrap`
     的 100vh 殼鎖住 → 上區的比例就等於「吃掉下艙的空間」。
     改成 px 之後，上區高度與下艙脫鉤：
     下艙拿 `flex:1` 撐開自己的可視高度，內容更長就自己捲，
     兩區互不影響 —— 這才是工單要的「各自獨立」。 */
  function zoneHeightPx() {
    var vh = window.innerHeight || 900;
    /* 用視窗高的 57% 當基準，剛好落在工單要求的 520–640px
       （900px 視窗 → 513px，768px 視窗 → 438px 再夾到下限）。 */
    var base = Math.round(vh * 0.57);
    return Math.max(ZONE_MIN, Math.min(ZONE_MAX, base));
  }

  function applyZone() {
    var zone = $('cockpitChart');
    if (!zone) return;
    var h = Math.round(zoneHeightPx() * (S.split / SPLIT_DEFAULT));
    h = Math.max(ZONE_MIN, Math.min(ZONE_MAX, h));
    zone.style.flexBasis = 'auto';
    zone.style.flexGrow = '0';
    zone.style.flexShrink = '0';
    zone.style.height = h + 'px';
    if (SA.redrawChart) requestAnimationFrame(function () { SA.redrawChart(); });
  }

  function mount() {
    if (!wantCockpit()) return;
    build();
    S.active = true;
    /* #railRight 預設帶 hidden，而本專案有 `:where([hidden]){display:none
       !important}` 的兜底規則 —— 那條的特異性雖然是 0，但 !important
       壓得過任何一般宣告。所以「顯示右欄」不能只靠 CSS，必須把
       hidden 屬性拿掉，並記住原值以便 unmount 還原。 */
    var right = $('railRight');
    if (right) {
      if (!S.rightWasHidden) S.rightWasHidden = right.hidden;
      right.hidden = false;
    }
    apply();
    loadQuotes(true);
    startQuoteTimer();
    startTick();
  }

  function unmount() {
    S.active = false;
    apply();
    stopQuoteTimer();
    stopTick();
    restoreAll();
    var right = $('railRight');
    if (right && S.rightWasHidden) right.hidden = true;
    S.rightWasHidden = false;
    var ck = ['cockpitTools', 'cockpitChart', 'cockpitSplitter', 'cockpitDock', 'ckRail'];
    for (var i = 0; i < ck.length; i += 1) {
      var n = $(ck[i]);
      if (n && n.parentNode) n.parentNode.removeChild(n);
    }
    S.built = false;
  }

  /* ============================================================
     右欄：報價 ＋ Sparkline（以昨收為基準）
     ============================================================ */

  /**
   * sparkline。**y 值域必須含 prevClose**。
   * 少算這一步，昨收線會落到圖外，「今天漲還是跌」在圖上完全看不出來
   * （這是 DEMO `buildSparkSvg` 唯一一個不能省的細節）。
   */
  function sparkSvg(spark, prevClose, chgPct) {
    var pts = (spark || []).map(Number).filter(function (v) { return isFinite(v); });
    if (pts.length < 2) return '<span class="ck-spark-empty"></span>';
    var all = pts.concat(isFinite(prevClose) ? [Number(prevClose)] : []);
    var min = Math.min.apply(null, all);
    var max = Math.max.apply(null, all);
    var span = (max - min) || 1;
    var w = 68;
    var h = 22;
    var pad = 2;
    function yOf(v) { return (pad + (1 - (v - min) / span) * (h - pad * 2)).toFixed(1); }
    var d = '';
    for (var i = 0; i < pts.length; i += 1) {
      var x = ((i / (pts.length - 1)) * (w - 4) + 2).toFixed(1);
      d += (i === 0 ? 'M' : 'L') + x + ' ' + yOf(pts[i]);
    }
    var cls = chgPct >= 0 ? 'up' : 'down';
    var s = '<svg class="ck-spark ' + cls + '" width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" aria-hidden="true">';
    if (isFinite(prevClose)) {
      s += '<line x1="0" y1="' + yOf(Number(prevClose)) + '" x2="' + w + '" y2="' + yOf(Number(prevClose))
        + '" stroke="currentColor" stroke-opacity=".38" stroke-dasharray="2 2" stroke-width="1" />';
    }
    s += '<path d="' + d + '" fill="none" stroke="currentColor" stroke-width="1.6"'
      + ' stroke-linecap="round" stroke-linejoin="round" />'
      + '<circle cx="' + (w - 2) + '" cy="' + yOf(pts[pts.length - 1]) + '" r="2.3" fill="currentColor" />'
      + '</svg>';
    return s;
  }

  function fmtPx(v) {
    if (v === null || v === undefined || !isFinite(v)) return '—';
    var n = Number(v);
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function dirClass(pct) {
    if (pct === null || pct === undefined || !isFinite(pct)) return 'flat';
    if (pct > 0) return 'up';
    if (pct < 0) return 'down';
    return 'flat';
  }

  function indexRowHtml(it) {
    var q = S.quotes[it.sym] || null;
    var pct = q ? q.changePct : null;
    var cls = dirClass(pct);
    var chg = (pct === null || pct === undefined || !isFinite(pct))
      ? '<span class="ck-row-chg flat">—</span>'
      : '<span class="ck-row-chg ' + cls + '">' + (pct > 0 ? '+' : '') + Number(pct).toFixed(2) + '%</span>';
    /* tooltip 說明現在的實際行為。
       舊版寫「切到首頁指數圖（主圖合一下一單）」——那個「下一單」
       已經在 v1.0.84 做完了，留著會讓下一個人以為還有未完成的工作。 */
    return '<button type="button" class="ck-row" data-ck-index="' + esc(it.key) + '"'
      + ' title="' + esc(it.name + '（' + it.sym + '）：在主圖載入這檔指數') + '">'
      + '<span class="ck-row-info">'
      + '  <span class="ck-row-sym">' + esc(it.key) + '</span>'
      + '<span class="ck-row-name">' + esc(it.name) + '</span>'
      + '</span>'
      + (q ? sparkSvg(q.spark, q.prevClose, pct) : '<span class="ck-spark-empty"></span>')
      + '<span class="ck-row-quote">'
      + '  <span class="ck-row-px">' + (q ? fmtPx(q.price) : '…') + '</span>'
      + chg
      + '</span></button>';
  }

  /* 分組標題。
     為什麼需要它：九檔平鋪在一列時，使用者要自己找「哪個是台股」，
     而 VIX（波動率）與日經（股價指數）性質完全不同，混在一起讀
     很容易把「波動率漲 5%」當成「市場漲 5%」。分組讓性質相近的
     東西待在一起，也讓「美股／亞洲」一眼可辨。 */
  function indexGroupHtml(label, items) {
    if (!items.length) return '';
    return '<div class="ck-idx-grp">'
      + '<span class="ck-idx-grp-t">' + esc(label) + '</span>'
      + items.map(indexRowHtml).join('')
      + '</div>';
  }

  function renderRail() {
    var idxBox = $('ckIdxRows');
    var wtSec = $('ckWtSec');
    var idxSec = $('ckIdxSec');
    if (!idxBox) return;

    var showIdx = S.filter === 'all' || S.filter === 'index';
    var showWt = S.filter === 'all' || S.filter === 'stock';
    if (idxSec) idxSec.hidden = !showIdx;
    if (wtSec) wtSec.hidden = !showWt;

    if (showIdx) {
      /*
       * 分兩組：美股（含 VIX）與亞洲。
       * 用 filter 而不是寫死兩段 HTML，是因為 INDICES 是唯一的資料源——
       * 以後只加一筆 { region: 'asia' } 就會自動落到亞洲組，
       * 不必再回來改這裡。
       */
      var us = sortByCap(INDICES.filter(function (x) { return x.region !== 'asia'; }));
      var asia = sortByCap(INDICES.filter(function (x) { return x.region === 'asia'; }));
      idxBox.innerHTML = indexGroupHtml('美股', us) + indexGroupHtml('亞洲', asia);
    }

    var tabs = document.querySelectorAll('.ck-rail-tab');
    Array.prototype.forEach.call(tabs, function (b) {
      b.classList.toggle('is-active', b.getAttribute('data-ckfilter') === S.filter);
    });

    var cnt = $('ckWtCount');
    if (cnt && window.SA && SA.watchlist && typeof SA.watchlist.items === 'function') {
      var items = SA.watchlist.items() || [];
      cnt.textContent = items.length ? (items.length + ' 檔') : '—';
    }
  }

  function loadQuotes(force) {
    if (!S.active || S.quoteBusy || !SA.api) return;
    if (!force && document.visibilityState === 'hidden') return;
    S.quoteBusy = true;
    var syms = INDICES.map(function (x) { return x.sym; }).join(',');
    SA.api('/api/quote?symbols=' + encodeURIComponent(syms))
      .then(function (data) {
        var map = {};
        var list = (data && data.quotes) || [];
        for (var i = 0; i < list.length; i += 1) {
          var q = list[i];
          if (q && q.symbol) map[q.symbol] = q;
          /* 上游對 `^SOX` / `^GSPC` 這類指數偶爾回正規化後的不同寫法
             （大小寫、或去掉 ^），多記一份大寫鍵，避免整列掉成「…」。 */
          if (q && q.symbol) map[String(q.symbol).toUpperCase()] = q;
        }
        S.quotes = map;
        S.quoteBusy = false;
        renderRail();
      })
      .catch(function () {
        /* 報價抓不到不該讓整欄消失：列本身仍在，只是顯示「…」。
           這與「該檔本來沒資料」是兩種狀態，不能混為一談。 */
        S.quoteBusy = false;
        renderRail();
      });
  }

  function startQuoteTimer() {
    stopQuoteTimer();
    S.quoteTimer = setInterval(function () { loadQuotes(false); }, 60000);
  }
  function stopQuoteTimer() {
    if (S.quoteTimer) clearInterval(S.quoteTimer);
    S.quoteTimer = null;
  }

  /* ============================================================
     標題列報價（來源：SA.state.data，不另打 API）
     ============================================================ */

  function updateQuote() {
    var box = $('ckQuote');
    if (!box) return;
    var d = SA.state && SA.state.data;
    var m = d && d.meta;
    if (!m || !m.symbol) { box.hidden = true; return; }
    var sig = [m.symbol, m.price, m.changePercent, m.name].join('|');
    if (sig === S.sig) return;
    S.sig = sig;

    var pct = m.changePercent;
    var cls = dirClass(pct);
    var chg = (pct === null || pct === undefined || !isFinite(pct))
      ? ''
      : '<span class="ck-quote-chg ' + cls + '">' + (pct > 0 ? '+' : '') + Number(pct).toFixed(2) + '%</span>';
    box.innerHTML = '<span class="ck-quote-sym">' + esc(m.symbol) + '</span>'
      + '<span class="ck-quote-px">' + fmtPx(m.price) + '</span>'
      + chg;
    box.hidden = false;
  }

  function startTick() {
    stopTick();
    S.tickTimer = setInterval(updateQuote, 900);
    updateQuote();
  }
  function stopTick() {
    if (S.tickTimer) clearInterval(S.tickTimer);
    S.tickTimer = null;
    S.sig = '';
  }

  /* ============================================================
     互動
     ============================================================ */

  function toggleLeft() {
    S.left = !S.left;
    lsSet(KEY.left, S.left ? '1' : '0');
    apply();
  }

  function cycleRight(forward) {
    var order = forward ? { full: 'mini', mini: 'hidden', hidden: 'full' } : { full: 'hidden', hidden: 'mini', mini: 'full' };
    S.right = order[S.right] || 'full';
    S.theater = false;
    lsSet(KEY.right, S.right);
    lsSet(KEY.theater, '0');
    apply();
  }

  function toggleTheater() {
    S.theater = !S.theater;
    if (S.theater) S.left = false;
    lsSet(KEY.theater, S.theater ? '1' : '0');
    lsSet(KEY.left, S.left ? '1' : '0');
    apply();
  }

  function setSplit(pct) {
    S.split = Math.max(32, Math.min(78, pct));
    applyZone();
  }

  /** ↑/↓ 巡盤：依目前篩選走一輪（股指 → 觀察清單，或依 filter） */
  function patrol(dir) {
    var list = [];
    if (S.filter === 'all' || S.filter === 'index') {
      list = INDICES.map(function (x) { return { kind: 'index', key: x.key, sym: x.sym }; });
    }
    if (S.filter === 'all' || S.filter === 'stock') {
      var items = (window.SA && SA.watchlist && typeof SA.watchlist.items === 'function')
        ? (SA.watchlist.items() || []) : [];
      items.forEach(function (it) {
        if (it && it.symbol) list.push({ kind: 'stock', sym: it.symbol });
      });
    }
    if (!list.length) return;

    var cur = (SA.state && SA.state.data && SA.state.data.meta)
      ? String(SA.state.data.meta.symbol || '') : '';
    var at = -1;
    for (var i = 0; i < list.length; i += 1) {
      if (String(list[i].sym).toUpperCase() === cur.toUpperCase()) { at = i; break; }
    }
    var next = at < 0 ? 0 : (at + (dir > 0 ? 1 : -1) + list.length) % list.length;
    var hit = list[next];
    if (hit.kind === 'index') {
      /*
       * ── 為什麼是 #/predict 而不是 #/home（D20261209 修正）──────────
       * 指數圖 #homeKline **住在 #viewChart 裡**（index.html 實測父鏈：
       * homeKline → viewChart → railCenter → workbench），而 #/home 走的是
       * #viewHome。切到 home 時 common.js 的 showView 會把 viewChart 設成
       * hidden，圖連同父容器一起被藏掉 —— 於是「點股指」變成：
       * hash 對了、selectedKey 也傳進去了，但畫面上一張圖都沒有，
       * 而且 console 完全乾淨（節點只是被 hidden，不是報錯）。
       *
       * #/predict 與指數圖同一個容器，切過去圖就在，這才是它真正的家。
       * 這也與使用者回饋 #1「點選後回主頁就不是顯示指數的內容」一致。
       */
      SA.navigate('#/predict');
      if (window.SA && SA.homeKline && typeof SA.homeKline.selectKey === 'function') {
        SA.homeKline.selectKey(hit.key);
      }
      return;
    }
    SA.navigate('#/detail/' + encodeURIComponent(hit.sym));
  }

  function bindAll() {
    var tools = $('cockpitTools');
    if (tools) {
      tools.addEventListener('click', function (e) {
        var t = e.target;
        while (t && t !== tools && t.tagName !== 'BUTTON') t = t.parentNode;
        if (!t || t.tagName !== 'BUTTON') return;
        if (t.id === 'ckToolsToggle') toggleLeft();
        if (t.id === 'ckTheaterBtn') toggleTheater();
      });
    }

    var rail = $('ckRail');
    if (rail) {
      rail.addEventListener('click', function (e) {
        var t = e.target;
        while (t && t !== rail && !(t.getAttribute && t.getAttribute('data-ckfilter'))) t = t.parentNode;
        if (t && t.getAttribute && t.getAttribute('data-ckfilter')) {
          S.filter = t.getAttribute('data-ckfilter');
          renderRail();
        }
      });
    }

    var collapse = $('ckRailCollapse');
    if (collapse) {
      collapse.addEventListener('click', function () {
        S.right = S.right === 'mini' ? 'full' : 'mini';
        S.theater = false;
        lsSet(KEY.right, S.right);
        apply();
      });
    }

    var idxRows = $('ckIdxRows');
    if (idxRows) {
      idxRows.addEventListener('click', function (e) {
        var t = e.target;
        while (t && t !== idxRows && !(t.getAttribute && t.getAttribute('data-ck-index'))) t = t.parentNode;
        if (!t || !t.getAttribute) return;
        var key = t.getAttribute('data-ck-index');
        if (!key) return;

        /*
         * ══════════════════════════════════════════════════════════
         *  主圖合一（D20261209，回饋 #1 / #3 / #14）
         * ══════════════════════════════════════════════════════════
         * 使用者原話：
         *   #3「之前也有提過股指不要用上下層圖表來做，請修正」
         *   #1「右邊的股指點選後回主頁就不是顯示該指數的內容」
         *
         * ── 舊版錯在哪 ────────────────────────────────────────
         * 舊版是 `SA.navigate('#/predict')` ＋ `homeKline.selectKey()`。
         * 那讓「點了有反應」，但實測（1528×742）的結果是：
         *
         *     hash        → #/predict
         *     #cockpitChart → y=136, 高 355   ← 個股主圖還在
         *     #homeKline    → y=773, 高 541   ← 指數圖疊在下面
         *
         * 於是頁面上**同時掛著兩張獨立的 K 線圖**，一上一下。
         * 使用者眼睛看到的仍是上面那張個股圖，所以「點股指看不到
         * 指數內容」——導航其實成功了，是圖沒有讓位。
         *
         * ── 現在怎麼做 ────────────────────────────────────────
         * 不再跳去另一個圖表，而是**在原本那個主圖位置直接換內容**：
         * 走既有的 #/detail/<指數代碼> 路由。
         *
         * 為什麼是 detail 路由而不是新介面：
         *   · `onDetail(sym)` 已經把該做的事全做完了——收起首頁指數圖、
         *     設麵包屑、body.detail-mode、呼叫 analyze(sym)。
         *   · `analyze()` 會用 replaceState 把 hash 對齊實際代碼，
         *     所以網址、重新整理、上一頁全部自然正確。
         *   · 主圖、圖層、框選、__geom 契約全部照舊運作，因為它們
         *     本來就綁在同一個 #priceChart 上，只是換了資料。
         *
         * 換言之：**不新增圖表、不搬家、不動契約**，只是把「跳去
         * 另一張圖」改成「在同一張圖換標的」。這才是使用者要的合一。
         *
         * ⚠ 代碼必須是現貨指數（^GSPC 等），不能是期貨（ES=F）：
         *   ES=F 含 `=`，/api/analyze 會回 INVALID_FORMAT。
         *   這是 INDICES 從期貨改成現貨的原因（見上方註解）。
         */
        var it = null;
        for (var i = 0; i < INDICES.length; i += 1) {
          if (INDICES[i].key === key) { it = INDICES[i]; break; }
        }
        if (!it) return;

        /* 已經在看這一檔就不重複查詢（onDetail 內部也會擋，這裡先擋
           是為了避免多一次 navigate 造成的 hash 閃動）。 */
        var cur = document.querySelector('.ck-quote-sym');
        if (cur && String(cur.textContent).trim().toUpperCase() === String(it.sym).toUpperCase()) return;

        SA.navigate('#/detail/' + encodeURIComponent(it.sym));
      });
    }

    /* 分屏拉桿 */
    var sp = $('cockpitSplitter');
    var center = $('railCenter');
    if (sp && center) {
      sp.addEventListener('pointerdown', function (e) {
        S.drag = true;
        try { sp.setPointerCapture(e.pointerId); } catch (err) { /* 舊瀏覽器 */ }
        document.body.classList.add('ck-dragging');
        e.preventDefault();
      });
      sp.addEventListener('pointermove', function (e) {
        if (!S.drag) return;
        /* ── v1.0.96：改用「拖到哪、上區就多高」的絕對 px 對應 ──
           舊版把 clientY 換算成 railCenter 的百分比，前提是上區
           高度 = railCenter × ratio（百分比佈局）。改成 px 之後那個
           前提不成立，再照舊換算會讓游標與分隔線脫節
           （往下一半，上區卻暴增到上限）。
           現在直接量「游標距 railCenter 頂端幾 px」，那就是上區要的
           高度；再回推成 split 存檔，保持既有 localStorage 契約。 */
        var r = center.getBoundingClientRect();
        if (!r.height) return;
        var wantH = e.clientY - r.top;
        var baseH = zoneHeightPx();
        setSplit((wantH / baseH) * SPLIT_DEFAULT);
      });
      var endDrag = function () {
        if (!S.drag) return;
        S.drag = false;
        document.body.classList.remove('ck-dragging');
        lsSet(KEY.split, S.split.toFixed(1));
        if (SA.redrawChart) SA.redrawChart();
      };
      sp.addEventListener('pointerup', endDrag);
      sp.addEventListener('pointercancel', endDrag);
      /* 雙擊復原 60% —— 拖歪了不必手工調回去 */
      /* 雙擊還原：回到「預設比例」。這個 68 必須與 init() 的
         SPLIT_DEFAULT 一致，否則「雙擊重設」會把使用者帶到一個
         比預設更矮的版面，看起來像重設壞了。
         （原本兩處都寫 60，改版時只改了一處就會出現這種錯。） */
      sp.addEventListener('dblclick', function () { setSplit(68); lsSet(KEY.split, '68.0'); });
    }

    /* 鍵位 */
    document.addEventListener('keydown', function (e) {
      if (!S.active) return;
      var t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      /* 全螢幕中（F 已接管）：不要用版面鍵干擾，Esc 由 app.js 分層處理。 */
      if (document.body.classList.contains('is-chart-fs')) return;

      if (e.key === '[') { e.preventDefault(); toggleLeft(); return; }
      if (e.key === ']') { e.preventDefault(); cycleRight(true); return; }
      if (e.key === 'w' || e.key === 'W') { e.preventDefault(); toggleTheater(); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); patrol(1); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); patrol(-1); return; }
      if (e.key === 'Escape') {
        var layers = document.querySelector('#cockpitTools .ck-layers');
        if (layers && layers.open) { layers.open = false; e.preventDefault(); }
      }
    });

    document.addEventListener('watchlist:changed', function () {
      if (S.active) renderRail();
    });

    /* #railRight 的 hidden 有三個寫入者（pulse.js 的 syncRightRail、
       本模組的 mount/unmount、以及上面的 apply）。任何一個把它設成
       hidden，看盤工作台的右欄就會整欄消失。用 observer 守著這個屬性，
       比在每個寫入點加一次「如果你在 cockpit 就別關」可靠。 */
    var rr = $('railRight');
    if (rr && typeof window.MutationObserver === 'function') {
      var mo = new window.MutationObserver(function () {
        if (S.active && rr.hidden) rr.hidden = false;
      });
      mo.observe(rr, { attributes: true, attributeFilter: ['hidden'] });
    }

    window.addEventListener('resize', function () { if (S.active) apply(); });

    if (typeof window.ResizeObserver === 'function') {
      var zone = $('cockpitChart');
      var dock = $('cockpitDock');
      var lastW = 0;
      var lastH = 0;
      var ro = new window.ResizeObserver(function () {
        var r = zone ? zone.getBoundingClientRect() : null;
        if (!r || !r.width || !r.height) return;
        /* 只在「尺寸真的變了」時重繪：拉桿每移動一像素都觸發，
           不去重的話 drawChart 會在同一幀被排程數十次。 */
        if (Math.abs(r.width - lastW) < 1 && Math.abs(r.height - lastH) < 1) return;
        lastW = r.width;
        lastH = r.height;
        if (SA.redrawChart) requestAnimationFrame(function () { SA.redrawChart(); });
      });
      if (zone) ro.observe(zone);
      if (dock) ro.observe(dock);
    }

    if (typeof DESK.addEventListener === 'function') {
      DESK.addEventListener('change', sync);
    } else if (typeof DESK.addListener === 'function') {
      DESK.addListener(sync);
    }
  }

  /* ============================================================
     同步入口
     ============================================================ */

  function sync() {
    if (wantCockpit()) {
      if (!S.active) mount();
      else apply();
      updateQuote();
    } else if (S.active) {
      unmount();
    }
  }

  function init() {
    /*
     * 主圖預設佔比（回饋 #33「照參考站重排」）
     *
     * 60 → 68。這是「主圖是主角」這件事在數字上的落實：60% 時
     * 1440×900 的主圖區只有 429px、畫布 307px（佔畫面 23%），
     * 使用者看到的是「一堆資訊，圖是其中一塊」。
     *
     * ── 為什麼要區分「新版預設 68」與「舊存檔值」─────────────
     * 直接用 lsGet(KEY.split, '68') 對**既有使用者完全無效** ——
     * 他們的 localStorage 裡早就存了 60（甚至更舊的 55），
     * 讀到的永遠是那個值，改了預設等於沒改。
     * 但又不能無視存檔：使用者手動拖過的比例是他明確的選擇，
     * 每次進站都拉回去會讓人覺得拉桿壞了。
     *
     * 折衷：只在「存檔值恰好等於舊預設 60」時視為沒調過，
     * 升級成新的 68。任何其他值（含 55、72…）一律沿用。
     * 60 是全站預設值、不是自然人會拖出來的比例，所以這個判斷
     * 誤傷的機率極低；而且它只影響「看起來多少」，
     * 使用者隨時可以再拖回去，不會壞任何功能。
     */
    var SPLIT_OLD_DEFAULT = 60;
    S.split = Number(lsGet(KEY.split, String(SPLIT_DEFAULT)));
    if (!isFinite(S.split) || S.split === SPLIT_OLD_DEFAULT) S.split = SPLIT_DEFAULT;
    S.split = Math.max(32, Math.min(78, S.split));
    var r = String(lsGet(KEY.right, 'full'));
    S.right = (r === 'mini' || r === 'hidden') ? r : 'full';
    S.left = lsGet(KEY.left, '0') === '1';
    S.theater = lsGet(KEY.theater, '0') === '1';

    /* 路由換頁：common.js 的 dispatch 已註冊在同一個 hashchange 上，
       這裡只做版面同步（不搶它的 handler，避免覆蓋其他模組的 onXxx）。 */
    window.addEventListener('hashchange', function () { setTimeout(sync, 0); });
    document.addEventListener('DOMContentLoaded', sync);
    if (document.readyState !== 'loading') sync();
    else document.addEventListener('DOMContentLoaded', sync);

    /* 首屏：app.js 的 analyze 是網路請求，版面先落地，報價後補 */
    setTimeout(sync, 400);
    setTimeout(sync, 1600);
  }

  SA.cockpit = {
    sync: sync,
    get state() { return S; },
    setSplit: function (pct) { setSplit(pct); },
    setRight: function (mode) { S.right = mode; lsSet(KEY.right, mode); apply(); },
    /*
     * 指數代碼 → 中文名。
     *
     * 為什麼由這裡提供、而不是 app.js 自己再存一份：
     *   INDICES 是「右欄顯示什麼」與「點下去載入什麼」的唯一來源。
     *   若 app.js 再表一份，兩邊遲早不同步——而那種不同步不會報錯，
     *   只會讓右欄寫「日經 225」、標題寫「Nikkei 225」，
     *   使用者以為是兩個不同的東西。
     *
     * 查不到回空字串（不是 null），呼叫端用 falsy 判斷即可。
     */
    indexName: function (sym) {
      var s = String(sym || '').toUpperCase();
      for (var i = 0; i < INDICES.length; i += 1) {
        if (String(INDICES[i].sym).toUpperCase() === s) return INDICES[i].name;
      }
      return '';
    }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
