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
   * 四大股指共振快照的快取 key 與壽命。
   *
   * TTL 用 10 分鐘（與伺服器端快取一致）。
   * 為什麼比 digest 短這麼多：共振講的是「今天大盤的力氣」，
   * 盤中會變；而 digest 是一天一份的清單。
   * 兩者用不同 key，才不會互相把對方的 TTL 蓋掉。
   */
  var CONF_KEY = (window.SA && SA.swr && SA.swr.key)
    ? SA.swr.key('confluence', 'latest')
    : 'confluence:LATEST';
  var CONF_TTL_MS = 10 * 60 * 1000;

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

  /** 目前畫面上的共振快照（獨立於 digest，因為兩者 TTL 不同） */
  var currentConfluence = null;

  /**
   * 是否為主頁（#/home）。
   *
   * ── P2 的語意反轉 ──────────────────────────────────────
   * 這裡原本叫「主頁不顯示」：主頁要留首屏給新聞，所以 #/home 收起來、
   * 其餘頁面全開。P2 把規則反過來：#daily-digest 是「市場總覽」的內容，
   * **只在主頁顯示**，其他頁（選股／個股／宏觀／看盤）一律收起。
   *
   * 為什麼要反轉：它是 200px 高的整塊（五格 + 擇要），貼在每頁最上方，
   * 等於把每頁的主角（表單、K 線、報價卡）往下推。使用者到了選股頁
   * 想看的是篩選結果，不是再一次的大盤摘要——那是他剛在主頁看過的。
   */
  function isHomeRoute() {
    if (window.SA && typeof SA.currentRoute === 'function') {
      var r = SA.currentRoute();
      if (r && r.name) return r.name === 'home';
    }
    return /^#\/home(?:$|[/?])/.test(String(location.hash || ''));
  }

  /**
   * 個股頁（#/detail/:sym；#/stock/:sym 已由 common.js 轉址正規化）。
   *
   * ── 為什麼要三個條件而不是只看 hash ────────────────────────
   * ① `SA.currentRoute()` —— 解析後 name:'detail'。
   * ② `body.detail-mode` —— app.js 在個股模式下會用
   *    history.replaceState 改寫 hash，**不會觸發 hashchange**。
   *    只靠 ① 在「先分析、後改網址」那一刻會慢一拍。
   * ③ hash 正則 —— 初始載入時 SA 尚未就緒的保險（例如 digest.js 先跑）。
   * 三者取或集：任一條成立就當個股頁，寧可多收一次也不要漏收。
   */
  function isDetailRoute() {
    if (window.SA && typeof SA.currentRoute === 'function') {
      var r = SA.currentRoute();
      if (r && r.name === 'detail') return true;
    }
    if (document.body && document.body.classList.contains('detail-mode')) return true;
    return /^#\/(detail|stock)\//.test(String(location.hash || ''));
  }

  /**
   * 個股頁的擇要是否已被使用者展開。
   *
   * 預設收起：個股頁的主角是報價與 K 線，擇要是「順手瞄一眼」的資訊。
   * 這個狀態刻意**不寫進快取**：它是純 UI 偏好，與資料新鮮度無關，
   * 混進 payload 會讓 SWR 的「資料變了」語意變模糊。
   */
  var detailExpanded = false;

  /**
   * 把「目前路由 × 展開狀態」落到 #daily-digest 的 class 上。
   *
   * ── 為什麼用 class 切換而不是在 JS 裡少畫 ──────────────────
   * 收合態只是「暫時不看」，DOM 仍留著完整的五格與擇要；
   * 用 CSS 隱藏可以保住 tests/verify-live-confluence.mjs 的結構契約
   * （.cf-wrap 必須是 firstElementChild、五格仍存在），
   * 也不需要為了展開重畫一次整塊（重畫會讓事件監聽重新綁定）。
   *
   * ── 沒有橫條就不進收合態 ──────────────────────────────────
   * 共振資料還沒到（或端點失敗）時不會畫出 .dg-cbar；
   * 那時若還套上 is-detail-compact，整塊會被藏光——一片空白比
   * 沒有收合更糟。所以以「橫條是否存在」為前置條件。
   */
  function applyDetailMode() {
    var box = $('daily-digest');
    if (!box) return;

    var bar = box.querySelector('.dg-cbar');
    var detail = !!bar && isDetailRoute();
    var compact = detail && !detailExpanded;
    var expanded = detail && detailExpanded;

    box.classList.toggle('is-detail-compact', compact);
    box.classList.toggle('is-detail-expanded', expanded);

    var btn = bar ? bar.querySelector('#dgCbarToggle') : null;
    if (!btn) return;
    btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    var t = btn.querySelector('.dg-cbar-btn-t');
    var i = btn.querySelector('.dg-cbar-btn-ico');
    if (t) t.textContent = expanded ? '收起' : '展開擇要';
    if (i) i.textContent = expanded ? '▴' : '▾';
  }

  /** 橫條上的展開／收起 */
  function bindDetailBar(box) {
    var btn = box.querySelector('#dgCbarToggle');
    if (!btn) return;
    btn.addEventListener('click', function () {
      detailExpanded = !detailExpanded;
      applyDetailMode();
    });
  }

  /**
   * 依路由決定 #daily-digest 的顯隱（P2：只在主頁顯示）。
   *
   * ── 為什麼「非主頁」就直接 hidden，不看 current ──────────────
   * 舊版是「非主頁 → 有資料就顯示」，那正是重複佔位的來源：使用者在
   * 選股頁、個股頁、宏觀頁都會再看到同一塊大盤摘要。現在只有主頁是
   * 它的家；其他頁面即使資料已載入也一律收起（資料留著，切回主頁即可
   * 立刻畫，不用重抓）。
   *
   * ── 為什麼收起的判斷要放在「有沒有 current」之前 ────────────
   * 若反過來（先判斷沒有 current 就 return），從主頁切到選股頁時，
   * 因為 current 一定存在（主頁剛載完），還是會走到顯示分支——
   * 等於沒修。路由是唯一真相，資料狀態只決定「有沒有東西可畫」。
   */
  function syncRouteVisibility() {
    var box = $('daily-digest');
    if (!box) return;
    if (!isHomeRoute()) {
      box.hidden = true;
      return;
    }
    if (current) {
      box.hidden = false;
      applyDetailMode();
    }
  }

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

    /*
     * ---------- 指數共振（必須是 #daily-digest 的**第一個**子節點）----------
     *
     * 放在「今日擇要」抬頭**之前**，是刻意的版面決定：
     * 大盤共振是「要不要看下去」的前置判斷，比日期與快取狀態重要。
     * 使用者打開頁面第一眼該看到的是「四大股指現在幾分之幾」，
     * 而不是「這份清單是幾點抓的」。快取狀態由 cf-wrap 內的
     * summary 與下方 dg-cache 徽章各自交代，不會漏。
     *
     * 這也是 paintConfluence() 用 insertAdjacentHTML('afterbegin')
     * 補畫時的同一位置——兩條路徑（render 一次畫完 / 先畫後補）
     * 必須落在同一個 DOM 位置，否則版面會隨載入速度而跳動。
     */
    html.push(renderConfluence(currentConfluence || d.confluence || null, d));
    if (d.confluence) currentConfluence = d.confluence;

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

    /* ---------- 四大股指共振（五格） ---------- */
    /*
     * 放在燈號之前。
     *
     * 燈號（regime）是「能不能開新倉」的閘門，共振是「哪個市場有力氣」。
     * 先粗後細，細的會被跳過——而半導體投資人真正需要的正是那一格。
     * 兩者都缺席時（例如 API 失敗），這一段回空字串，不會留白塊。
     *
     * ── 為什麼用 currentConfluence 而不是 d.confluence ────────
     *
     * 這裡有一個時間競態，第一版寫錯而且症狀很隱蔽：
     *
     *   /api/index-confluence 命中快取只要 16ms
     *   /api/picks 要跑完整個選股（數秒到數十秒）
     *
     * 於是 loadConfluence() 常常**先**完成並把卡片畫進 box，
     * 接著 render() 執行 `box.innerHTML = html.join('')` ——
     * 整批覆寫，剛畫好的五格連同 .cf-wrap 一起被清掉。
     * 而且第一版這行寫 `currentConfluence = d.confluence || null`，
     * 由於 d.confluence（digest 的欄位）本來就不存在，會把
     * 「已經取到的快照」直接清成 null，連補畫的機會都沒有。
     *
     * 症狀：API 完全正常、Console 零錯誤、畫面就是沒有那五格。
     * 這正是「錯了不會報錯」的典型，只有真的開瀏覽器看才發現。
     *
     * 正確做法：render() 只讀 currentConfluence（它才是唯一可信來源），
     * 且在 digest 本身沒有共振資料時，保留已經取到的那一份。
     *
     * 實際位置見本函式**最前面**（html.push(renderConfluence(...))）。
     * 那一行必須維持在 html.push('<div class="dg-head">') 之前，
     * 五格才會是 #daily-digest 的 firstElementChild。
     */

    /* ---------- 大盤燈號 / 漏斗 / 精選 / 重點：全部收進可折疊細節區 ----------
     *
     * ── 為什麼要折疊（版面實測）────────────────────────────────
     * 這四塊合計約 900px（燈號 137 + 漏斗 131 + 精選 296 + 重點 194，
     * 加上間距），疊在四大共振五格（220px）之後，整個 #daily-digest
     * 高達 1120px。
     *
     * 而首頁在它下面還要放「指數互動 K 線圖」。桌面 1440×1000 的視口
     * 下，圖被推到 y≈1216 —— 打開首頁完全看不到，必須往下滾。
     * 使用者要求的是「開站第一眼看到大盤長什麼樣」，被推到第二屏
     * 等於沒有達成。
     *
     * ── 為什麼摘要行是「一句話」而不是把四塊縮小 ────────────────
     * 縮小解決不了問題：四塊各有各的資訊密度，縮一半還是 450px，
     * 而且字變小更難讀。真正該留在首屏的是**結論**（燈號 + 幾個
     * 關鍵數字 + 操作建議），其餘明細是「想追問時才看」的第二層。
     *
     * ── ⚠ DOM 約束：.cf-wrap 必須仍是 #daily-digest 的第一個子節點 ──
     * tests/verify-live-confluence.mjs 有一條斷言釘住這件事
     * （paintConfluence 的「置頂」語意也依賴它）。
     * 所以折疊的是**摘要行之後**的內容，.cf-wrap 不動。
     */
    html.push(renderDigestSummary(d));

    html.push('<div class="dg-detail" id="dgDetail" hidden>');
    /* ---------- 大盤燈號 ---------- */
    html.push(renderRegime(d.regime, d));

    /* ---------- 漏斗 ---------- */
    html.push(renderFunnel(d.funnel));

    /* ---------- 精選名單 ---------- */
    html.push(renderTop(d));

    /* ---------- 三組重點 ---------- */
    html.push(renderHighlights(d.highlights));
    html.push('</div>');

    box.innerHTML = html.join('');
    /* P2：只在主頁顯示（見 syncRouteVisibility 的說明）。 */
    box.hidden = !isHomeRoute();

    bindRefresh(box);
    bindDetailToggle(box);
    bindDetailBar(box);
    /* innerHTML 整批重寫後橫條是新的節點，收合態必須重新落地一次：
       否則在個股頁按 ↻ 重新載入，畫面會從「一條橫條」變回「完整擇要」。 */
    applyDetailMode();
  }

  /**
   * 摘要行：把「今日擇要」的四塊壓成一句話 + 三個數字。
   *
   * 只放**使用者當下要決定的事**：
   *   · 燈號（能不能開新倉）
   *   · 三個關鍵數字（站上 MA20 / MA50、25 日派發日）
   *   · 操作建議一句
   * 其餘（漏斗每一階、精選每一檔、重點每一組）都在折疊區裡。
   *
   * 資料缺漏時**不假裝有值**：燈號缺 → 顯示「—」；數字缺 → 顯示「—」
   * 而不是 0。這是本專案最高頻的回歸來源（0 與 null 混淆）。
   */
  function renderDigestSummary(d) {
    var rg = d.regime || null;
    var out = [];

    out.push('<div class="dg-sum">');

    /* 燈號 pill + 三個數字 */
    out.push('<div class="dg-sum-l">');
    if (rg) {
      out.push('<span class="dg-pill ' + regimeClass(rg.level) + '">'
        + esc(rg.levelLabel || rg.level || '—') + '</span>');
      out.push('<span class="dg-sum-metrics">');
      out.push(sumMetric('MA20', rg.pctAboveMA20, '%'));
      out.push(sumMetric('MA50', rg.pctAboveMA50, '%'));
      out.push(sumMetric('派發日', rg.spyDistDays25, ''));
      out.push('</span>');
    } else {
      out.push('<span class="dg-pill dg-unknown">—</span>');
      out.push('<span class="dg-sum-metrics"><span class="dg-metric is-na">'
        + '<i>大盤燈號</i><b>—</b></span></span>');
    }
    out.push('</div>');

    out.push('<div class="dg-sum-r">');
    /* 操作建議：紅燈時仍由前端覆寫為「僅限觀察」（與 renderRegime 一致） */
    var advice = rg
      ? (rg.level === 'CORRECTION'
        ? '僅限觀察：不開新倉，既有持倉考慮減碼'
        : (rg.advice || null))
      : null;
    if (advice) {
      /*
       * title 帶著全文：手機上摘要行這一句會被 CSS 截成單行 ellipsis
       * （見 styles.css 的「摘要行在窄螢幕的緊湊排版」），
       * 沒有 title 的話被截掉的字就永遠看不到了。
       * 桌面與折疊區不受影響（文字放得下，title 也只是懸停時才出現）。
       */
      out.push('<p class="dg-advice" title="' + esc(advice) + '">'
        + esc(advice) + '</p>');
    }
    /*
     * 折疊鈕。
     *
     * aria-expanded 與 aria-controls 都要有 —— 它是這一段唯一的
     * 無障礙線索。少了 aria-expanded，螢幕閱讀器只會唸「展開」，
     * 使用者不知道現在是開還是關。
     */
    out.push('<button type="button" class="dg-more" id="dgMore"'
      + ' aria-expanded="false" aria-controls="dgDetail">'
      + '<span class="dg-more-txt">展開完整擇要</span>'
      + '<span class="dg-more-ico" aria-hidden="true">▾</span></button>');
    out.push('</div>');

    out.push('</div>');
    return out.join('');
  }

  /** 摘要行用的迷你指標（與 metricItem 同語意，樣式較輕） */
  function sumMetric(label, v, unit) {
    var val = (v == null || !isFinite(v)) ? '—' : (Math.round(Number(v) * 10) / 10) + unit;
    var dim = (v == null || !isFinite(v)) ? ' is-na' : '';
    return '<span class="dg-metric' + dim + '"><i>' + esc(label) + '</i><b>'
      + esc(String(val)) + '</b></span>';
  }

  /**
   * 折疊鈕的開關。
   *
   * 用 hidden 屬性而不是 class 切換 display —— 這樣即使 CSS 沒載入
   * 也仍然是「收起」語意，且 getComputedStyle(el).display 與 el.hidden
   * 保持一致（tests/hidden-visibility.mjs 正是在驗這件事）。
   *
   * ── 為什麼不記住展開狀態跨重繪 ────────────────────────────
   * render() 會整批重寫 innerHTML（按 ↻ 重新載入時），折疊狀態
   * 必然被重置。要把狀態存到模組變數再還原技術上做得到，但那樣
   * 「按下重新整理 → 內容換新」時，畫面會停在展開的長版面，
   * 使用者還得手動收起來才能再看到下方的指數圖。
   *
   * 預設收起是這個版面的本意（首屏留給結論與圖表），
   * 所以重繪後回到收起狀態是正確行為，不是遺漏。
   */
  function bindDetailToggle(box) {
    var btn = box.querySelector('#dgMore');
    var detail = box.querySelector('#dgDetail');
    if (!btn || !detail) return;
    btn.addEventListener('click', function () {
      var open = detail.hidden;
      detail.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      var t = btn.querySelector('.dg-more-txt');
      var i = btn.querySelector('.dg-more-ico');
      if (t) t.textContent = open ? '收起' : '展開完整擇要';
      if (i) i.textContent = open ? '▴' : '▾';
    });
  }

  /* ==================== 四大股指共振（五格卡片） ==================== */

  /**
   * 共振分 → 視覺類名。
   *
   * ── 為什麼用三階而不是連續色階 ────────────────────────────
   * 分數是 0–11，若給連續漸層，使用者會以為 7 分與 8 分有實質差別。
   * 實際上它是「幾個條件成立」的計數，本來就不連續。
   * 三階（強／中／弱）對應「大盤有幫你／沒表態／擋你」，
   * 那才是使用者要判斷的事。
   */
  function confClass(score, max) {
    if (score == null || !isFinite(score)) return 'cf-na';
    var m = isFinite(max) && max > 0 ? max : 11;
    var pct = score / m;
    if (pct >= 0.72) return 'cf-strong';   /* >= 8/11 */
    if (pct >= 0.36) return 'cf-mid';      /* >= 4/11 */
    return 'cf-weak';
  }

  /** 訊號徽章：見頂警示優先於見底修復（危險必須先被看到） */
  function confBadge(score) {
    if (!score || !score.flags || !score.flags.length) return '';
    var flags = score.flags;
    var isWarn = false;
    for (var i = 0; i < flags.length; i++) {
      if (flags[i].indexOf('⚠️') >= 0) isWarn = true;
    }
    /* 只顯示第一個徽章：五格橫排，塞兩個會擠成兩行，
       反而讓「⚠️ 見頂」被推到看不到的位置。 */
    var f = flags[0];
    return '<span class="cf-badge' + (isWarn ? ' is-warn' : ' is-good') + '">'
      + esc(f) + '</span>';
  }

  /**
   * 共振平均分 → 一句話狀態。
   *
   * 用與 confClass 相同的兩條門檻（>=72% 強 / >=36% 中），
   * 但輸出「文字」而不是顏色：個股頁的收合橫條只有一行，
   * 顏色在 11px 的小字上不夠可靠（深淺主題與色弱都會吃掉差異）。
   *
   * 分母固定 11：/api/index-confluence 的 avgConfluenceScore 就是
   * 「ES/NQ/YM/SOX 四項條件共 11 分」的平均（lib/market-thermometer.js
   * 的文案也寫 `${avg}/11`），不另外讀 maxScore 以免兩處口徑不一致。
   */
  function confGradeText(score) {
    if (score == null || !isFinite(score)) return '';
    var pct = Number(score) / 11;
    if (pct >= 0.72) return '強';
    if (pct >= 0.36) return '中性';
    return '偏弱';
  }

  /**
   * 個股頁的收合橫條（單行）。
   *
   * ── 為什麼它必須長在 .cf-wrap「裡面」 ─────────────────────
   * 規格紅線：.cf-wrap 必須永遠是 #daily-digest 的 firstElementChild
   * （tests/verify-live-confluence.mjs 的斷言、paintConfluence 的置頂
   * 語意都依賴這點）。所以橫條不能插在它**前面**，只能當它的第一個
   * 子節點；收合態再把 .cf-wrap 的其餘子節點用 CSS 藏起來，
   * 版面就從「五格 + 摘要」變成「一條橫條」，而結構位置完全沒動。
   *
   * ── 為什麼是由 renderConfluence 產生而不是 render() 事後插入 ──
   * paintConfluence() 在共振資料晚到時會**整個替換** .cf-wrap 節點。
   * 事後插入的節點會被那次替換吃掉，症狀是「先看到橫條，資料到就消失」。
   * 讓橫條成為 cf-wrap 的固定子節點，兩條渲染路徑就必然一致。
   *
   * 保留的四件事（規格要求「單行高度內」）：
   *   ① 共振分數／狀態   ② 大盤燈號（CORRECTION 必須有紅燈意識）
   *   ③ 資料日           ④ 展開／收起按鈕
   *
   * @param {object} cf 共振快照
   * @param {object} [d] digest（提供 regime 與 scanDate）
   * @returns {string}
   */
  function renderDetailBar(cf, d) {
    var rg = (d && d.regime) ? d.regime : null;
    var level = rg ? String(rg.level || '') : '';
    var isCorr = level === 'CORRECTION';
    var label = rg ? (rg.levelLabel || rg.level || '—') : '—';

    var hasScore = cf && cf.avgConfluenceScore != null && isFinite(cf.avgConfluenceScore);
    var avg = hasScore ? n(cf.avgConfluenceScore, 1) : '—';
    var grade = hasScore ? confGradeText(cf.avgConfluenceScore) : '';
    var date = (d && d.scanDate) ? String(d.scanDate) : '';
    /* 資料日縮成 MM-DD：完整年份在這一行沒有資訊價值，390px 寬要留給燈號 */
    var dateShort = /^\d{4}-\d{2}-\d{2}/.test(date) ? date.slice(5, 10) : date;

    var aria = '今日擇要（精簡）：共振平均 ' + avg + '/11'
      + (grade ? '（' + grade + '）' : '')
      + '；大盤燈號 ' + (rg ? label : '無資料')
      + (isCorr ? '，僅限觀察' : '')
      + (date ? '；資料日 ' + date : '');

    var out = [];
    out.push('<div class="dg-cbar' + (isCorr ? ' is-correction' : '') + '"'
      + ' role="group" aria-label="' + esc(aria) + '">');

    out.push('<span class="dg-cbar-cf"><i>共振</i><b>' + esc(avg + '/11') + '</b>'
      + (grade ? '<em>' + esc(grade) + '</em>' : '') + '</span>');

    /* 紅燈意識：CORRECTION 時 pill 直接寫「修正 · 僅限觀察」＋🛑，
       不只靠顏色。單行橫條上「紅」可能被讀成「漲」（本專案紅=漲），
       文字是唯一不會被誤讀的部分。 */
    out.push('<span class="dg-pill ' + regimeClass(level) + ' dg-cbar-pill">'
      + (isCorr ? '<span class="dg-cbar-warn" aria-hidden="true">🛑</span>' : '')
      + esc(isCorr ? '修正 · 僅限觀察' : label) + '</span>');

    if (dateShort) {
      out.push('<span class="dg-cbar-date" title="' + esc(date) + '">' + esc(dateShort) + '</span>');
    }

    out.push('<button type="button" class="dg-cbar-btn" id="dgCbarToggle" aria-expanded="false">'
      + '<span class="dg-cbar-btn-t">展開擇要</span>'
      + '<span class="dg-cbar-btn-ico" aria-hidden="true">▾</span></button>');
    out.push('</div>');
    return out.join('');
  }

  /**
   * 渲染五格股指共振卡片。
   *
   * ── 為什麼放在 digest 最上面 ──────────────────────────────
   *
   * 大盤燈號（regime）回答的是「現在能不能開新倉」——它是個閘門。
   * 共振卡片回答的是另一個問題：「如果要做，哪個市場有力氣？」
   *
   * 兩者的差別在半導體股上最明顯：regime 可能顯示 UPTREND（SPY 在
   * 200MA 上），但 SOX 只有 3 分——那時買半導體就是逆勢，
   * 而只看 regime 完全看不出來。所以它必須在燈號之前，
   * 因為它是「更細一層」的判斷，先粗後細會讓細的被跳過。
   *
   * @param {object} cf  { ok, avgConfluenceScore, assets, scores, gapAlerts, ... }
   * @param {object} [d] digest（個股頁收合橫條要用的 regime / scanDate）
   * @returns {string}
   */
  function renderConfluence(cf, d) {
    if (!cf) return '';

    var out = [];
    var cards = ['VIX', 'ES', 'NQ', 'YM', 'SOX'];
    var labels = {
      VIX: 'VIX 恐慌',
      ES: 'ES 標普',
      NQ: 'NQ 納指',
      YM: 'YM 道瓊',
      SOX: 'SOX 費半',
    };

    out.push('<div class="cf-wrap">');
    /* ⚠ 必須是 .cf-wrap 的第一個子節點 —— 見 renderDetailBar 的說明。
       非個股頁由 CSS（.dg-cbar { display:none }）隱藏，DOM 不分支。 */
    out.push(renderDetailBar(cf, d));
    out.push('<div class="cf-head">');
    out.push('<span class="cf-title">四大股指共振</span>');
    if (cf.avgConfluenceScore != null) {
      out.push('<span class="cf-avg">平均 '
        + n(cf.avgConfluenceScore, 1) + '/11</span>');
    }
    if (cf.vixCooling === true) {
      out.push('<span class="cf-vix-cool">VIX 退潮</span>');
    } else if (cf.vixCooling === false) {
      out.push('<span class="cf-vix-hot">VIX 未退</span>');
    }
    /* 缺資料要說，不能讓五格裡有兩格空白就當沒事 */
    if (cf.missing && cf.missing.length) {
      out.push('<span class="cf-missing">缺 ' + esc(cf.missing.join('、')) + '</span>');
    }
    out.push('</div>');

    out.push('<div class="cf-grid">');
    for (var i = 0; i < cards.length; i++) {
      var k = cards[i];
      var sc = cf.scores ? cf.scores[k] : null;
      var a = cf.assets ? cf.assets[k] : null;

      out.push('<div class="cf-card ' + confClass(sc ? sc.score : null, sc ? sc.maxScore : null) + '">');
      out.push('<div class="cf-card-top">');
      out.push('<span class="cf-card-name">' + esc(labels[k] || k) + '</span>');
      if (a && a.isFallback) {
        /* 備援必須標明：使用者看到 SPY 的價格卻以為在看 ES 期貨，
           會拿去做完全不同的判斷 */
        out.push('<span class="cf-fb" title="主源不可用，改用備援代碼">備援</span>');
      }
      out.push('</div>');

      /* 現價：全部五位小數沒有意義，整數即可 */
      out.push('<div class="cf-price">' + (a && a.classic && a.classic.close != null
        ? n(a.classic.close, a.classic.close >= 1000 ? 0 : 2) : '—') + '</div>');

      /* 評分：顯示「自己的上限」而不是固定 /11，
         VIX 沒有 vixCooling 項，寫 /11 會讓它永遠看起來很弱 */
      out.push('<div class="cf-score">');
      out.push('<span class="cf-score-num">' + (sc ? sc.score : '—') + '</span>');
      out.push('<span class="cf-score-max">/' + (sc ? sc.maxScore : '—') + '</span>');
      out.push('<span class="cf-grade">' + esc(sc ? sc.grade : '無資料') + '</span>');
      out.push('</div>');

      out.push(confBadge(sc));

      /* 缺口預警：只有 1.5% 內才亮燈，否則只顯示距離 */
      var gap = null;
      if (cf.gapAlerts) {
        for (var j = 0; j < cf.gapAlerts.length; j++) {
          if (cf.gapAlerts[j].key === k) { gap = cf.gapAlerts[j]; break; }
        }
      }
      if (gap && gap.alert) {
        out.push('<div class="cf-gap is-alert">▲ 上方缺口 '
          + n(gap.distancePct, 1) + '%</div>');
      } else if (gap) {
        out.push('<div class="cf-gap">▲ 缺口 ' + n(gap.distancePct, 1) + '%</div>');
      }

      out.push('</div>');
    }
    out.push('</div>');

    if (cf.summary) {
      out.push('<div class="cf-summary">' + esc(cf.summary) + '</div>');
    }
    out.push('</div>');
    return out.join('');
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
      /*
       * title 帶著全文：手機上摘要行這一句會被 CSS 截成單行 ellipsis
       * （見 styles.css 的「摘要行在窄螢幕的緊湊排版」），
       * 沒有 title 的話被截掉的字就永遠看不到了。
       * 桌面與折疊區不受影響（文字放得下，title 也只是懸停時才出現）。
       */
      out.push('<p class="dg-advice" title="' + esc(advice) + '">'
        + esc(advice) + '</p>');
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
   * 載入共振快照並補畫那一塊。
   *
   * 步驟與 load() 同構（先快取、後網路），但**不重繪整頁**——
   * 只替換 .cf-wrap 那一塊。重繪整頁會讓使用者捲到一半的位置跳掉，
   * 而共振只是頁面上的一個小區塊，不值得為它賠上捲動位置。
   */
  function loadConfluence() {
    /* 先畫快取 */
    if (window.SA && SA.swr) {
      var cached = SA.swr.get(CONF_KEY, CONF_TTL_MS);
      if (cached && cached.data) {
        currentConfluence = cached.data;
        paintConfluence();
      }
    }

    SA.apiCached('/api/index-confluence')
      .then(function (res) {
        if (!res) return;
        /*
         * ok:false 也存快取嗎？不存。
         *
         * 取數失敗是一個「當下的事實」，不是可重用的資料。
         * 若把它存起來，使用者重新整理後仍是那張「取數失敗」的卡片，
         * 即使上游早就恢復了 —— 而且他不會知道那是快取。
         */
        if (res.ok !== true) {
          currentConfluence = res;
          paintConfluence();
          return;
        }
        currentConfluence = res;
        if (window.SA && SA.swr) {
          SA.swr.put(CONF_KEY, res, { key: res.generatedAt || null });
        }
        paintConfluence();
      })
      .catch(function () {
        /*
         * 失敗時保留現有畫面（若有）。不清空的理由與 digest 相同：
         * 十分鐘前的共振仍然比一片空白有資訊量，只要標明。
         */
      });
  }

  /**
   * 只重畫共振區塊。
   *
   * ── 兩種情境，必須分開處理 ────────────────────────────────
   *
   * ① 已經有 .cf-wrap（digest 先渲染、共振後到）
   *    → 就地替換那一塊。這是最常見的路徑。
   *
   * ② 還沒有 .cf-wrap（共振先到、digest 還沒渲染）
   *    → **不要插進去**，等 render() 重畫。
   *      第一版在這裡 insertAdjacentHTML('afterbegin')，
   *      結果是「插進去的卡片被 render() 的 innerHTML 覆寫掉」，
   *      看起來像功能沒做完。詳見 render() 裡那段競態說明。
   *
   * 判斷方式：看 box 裡有沒有 dg-head（digest 的抬頭）。
   * 有 → digest 已渲染，可以插；沒有 → 等 render。
   */
  function paintConfluence() {
    var box = $('daily-digest');
    if (!box || !currentConfluence) return;

    /*
     * 第二個參數是目前的 digest：收合橫條要顯示燈號與資料日，
     * 那些欄位在 digest 上而不是共振快照上。用 current（模組變數）
     * 而不是重讀 DOM —— 它與畫面上那份 digest 是同一個物件。
     */
    var html = renderConfluence(currentConfluence, current);
    if (!html) return;

    var wrap = box.querySelector('.cf-wrap');
    if (wrap) {
      var tmp = document.createElement('div');
      tmp.innerHTML = html;
      var fresh = tmp.firstChild;
      if (!fresh) return;
      wrap.parentNode.replaceChild(fresh, wrap);
      /*
       * 就地替換只保證「內容是新的」，不保證「位置是對的」。
       * 如果那一塊不在最前面（例如舊版曾插在 dg-head 之後，
       * 或使用者切回分頁時 DOM 被別的模組搬動過），
       * 這裡把它挪回第一位——否則規格要求的「置頂」會靜默失效。
       */
      if (box.firstElementChild !== fresh) {
        box.insertBefore(fresh, box.firstElementChild);
      }
      /*
       * 新節點裡的橫條是全新的按鈕：收合態與 aria 必須重新落地，
       * 否則「共振先到、digest 後到」這條路上橫條會是壞的
       * （按了沒反應、aria-expanded 永遠 false）。
       */
      bindDetailBar(box);
      applyDetailMode();
      return;
    }

    /*
     * digest 還沒渲染（沒有 dg-head）：什麼都不做。
     * render() 會讀 currentConfluence 把五格一起畫出來。
     */
    if (!box.querySelector('.dg-head')) return;

    /*
     * digest 已渲染但沒有共振塊（例如那份 digest 是舊快取、
     * 當時還沒有 confluence 欄位）：插到最前面。
     *
     * ⚠ 用 insertAdjacentHTML 而不是 box.innerHTML = html + box.innerHTML。
     * 後者會讓整個 digest 重新解析，所有已綁定的事件監聽器
     *（重新整理鈕）都會失效——而那顆鈕是使用者唯一的更新手段。
     */
    box.insertAdjacentHTML('afterbegin', html);
    /* 同上：補畫出來的橫條也要綁事件並套上收合態 */
    bindDetailBar(box);
    applyDetailMode();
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

    /*
     * 共振快照：獨立拉取，不與 /api/picks 綁在一起。
     *
     * ── 為什麼不從 digest 拿 ──────────────────────────────
     * /api/picks 的 digest 是「今天這一輪選股」的產物，可能來自
     * 早上 09:46 的快照（甚至隔天）。而共振是「此刻」的，
     * 兩者的新鮮度語意完全不同。硬綁在一起會讓使用者看到
     * 「今日擇要：12/02」卻配著「VIX 退潮」這種昨天的判斷。
     *
     * ── 為什麼不 await ────────────────────────────────────
     * digest 的內容（燈號、漏斗、名單）不依賴共振。
     * 若在這裡 await，一個慢 4 秒的指數端點會讓整個今日擇要空白 4 秒。
     * 所以並行發出，先到的先畫，共振到了再補那一塊。
     */
    loadConfluence();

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
    window.addEventListener('hashchange', function () {
      /*
       * 換標的（或離開個股頁）就回到收合態。
       * 「展開」是對這一頁的一次性動作，不是跨頁的永久偏好——
       * 若記住它，下次點進另一檔又得手動收起來才看得到報價卡。
       */
      detailExpanded = false;
      syncRouteVisibility();
    });

    /*
     * ── 為什麼還要監看 body 的 class ──────────────────────────
     * app.js 在個股模式下會用 history.replaceState 同步網址
     * （app.js:676-678），那個呼叫**不會觸發 hashchange**。
     * 只靠上面的監聽，進入個股詳情的那一刻收合態會晚一拍，
     * 使用者會看到完整版擇要閃一下才收起來。
     * body.detail-mode 是那條路徑唯一可觀察的訊號，所以盯它。
     *
     * attributeFilter 限定 class：body 的其他屬性變動（例如
     * 主題、離線狀態）不該讓這裡跟著跑。
     */
    if (window.MutationObserver && document.body) {
      new MutationObserver(function () { applyDetailMode(); })
        .observe(document.body, { attributes: true, attributeFilter: ['class'] });
    }

    syncRouteVisibility();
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
