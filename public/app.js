/* ===================================================
   股票量化分析專業介面 — 前端應用
   零外部依賴：搜尋自動完成、Canvas K 線圖、響應式渲染
   =================================================== */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };

  /* ===================================================
     趨勢信號 — 可調參數（集中在此，改這裡就好）
     ===================================================
     為什麼要集中成一塊：
       這裡的每個數字都是「策略假設」而不是「實作細節」。
       假設會變（例如把量能門檻從 20 日改成 60 日），
       實作不該跟著改。把它們從算式裡拉出來，
       以後調整只動這個區塊，不必在 3000 行裡找散落的魔術數字。

     注意：這裡只放「前端繪圖與標記」的參數。
       策略本身的權重、停損、倉位不在這裡——
       那些由後端 /api/analyze 決定，前端不得自行改寫結論。
  */
  var TREND_CFG = {
    /**
     * 冷啟動預設標的。
     * '' = 完全跟隨既有行為（輸入框／?symbol=／#/detail/ 給什麼就查什麼）。
     * 填 'AAPL' 之類的代號，則「沒有任何標的」的冷啟動會自動查這一檔。
     * 預設留空——不改變既有啟動流程，這是刻意的。
     */
    symbol: '',
    /** 冷啟動預設時間區間：3m / 6m / 1y / 2y / 5y。'1y' 與既有行為一致。 */
    range: '1y',

    /* ---- 指標週期 ---- */
    emaFast: 12,          // 快線
    emaSlow: 26,          // 慢線
    maLong: 50,           // 長均線（空頭信號的第二道條件）
    rsiPeriod: 14,
    volPeriod: 20,        // 量能基準：20 日均量

    /* ---- 進出條件門檻 ---- */
    rsiUpLevel: 50,       // 向上信號要求 RSI 高於此值
    volMultiplier: 1,     // 量能須高於「均量 × 此倍數」；1 = 純粹大於均量

    /* ---- 冷卻期 ---- */
    /**
     * 同一方向兩個信號之間，至少要隔幾個交易日。
     * 5 代表「第 0 天觸發後，最快第 5 天才能再標」——
     * 中間夾 4 根不標。這是需求寫的「至少間隔 5 個交易日」。
     */
    cooldownBars: 5,

    /* ---- 標記外觀 ---- */
    /** 標記與 K 線高低點的距離（比例）。0.02 = 2%。 */
    markerOffsetPct: 0.02,
    labelUp: '多頭轉折',
    labelDown: '空頭轉折',
    /**
     * 顏色語義。
     *
     * 'spec'    = 依需求規格：向上綠▲、向下紅▼
     * 'project' = 依本專案既有慣例：紅漲綠跌，即向上紅▲、向下綠▼
     *
     * 為什麼要有這個開關：
     *   本專案全站是「紅漲綠跌」（COLORS.up 是紅、COLORS.down 是綠）。
     *   而需求指定的「綠色▲代表多頭」正好相反。兩者並存時，
     *   同一張圖上往上的箭頭是綠色、往上的 K 線是紅色，會互相抵銷。
     *   預設照需求走（'spec'），但把選擇權留在這裡：
     *   改成 'project' 就會與全站語義一致，不必改任何繪圖程式碼。
     *
     * 註：即使顏色衝突，方向本身仍然是無歧義的——
     *   ▲ 永遠向上、▼ 永遠向下，且都帶文字標籤。
     *   顏色只是輔助，不單獨承載「多空」語義。
     */
    colorMode: 'spec',

    /**
     * 標籤之間的最小間隙（px）。
     *
     * 注意語意：這是「兩個標籤邊界之間」的間隙，不是「中心點距離」。
     * 第一版寫成中心點距離門檻 44，結果「多頭轉折」四個字加內距實測寬約 52px，
     * 中心相距 44 時兩張白底膠囊仍重疊 8px——防疊字失效，而且只有
     * 特定股票（本例是 MSFT）才會踩到，一般目視很難發現。
     * 現在改成用它前面那個標籤的**右邊界**來判斷，才是幾何上正確的。
     */
    labelMinGap: 6,
  };

  /**
   * 三條指標線的樣式。
   *
   * 顏色刻意與既有 MA5/MA10/MA20/MA60 都不重複：
   *   MA5  #e8a33d 橙黃    MA10 #7c5cff 紫    MA20 #1d4ed8 藍    MA60 #0f9d58 綠
   *   EMA12 #2563eb 藍      EMA26 #ea580c 橙    MA50 #9333ea 紫
   *
   * 為什麼不直接複用 MA20 的藍 / MA5 的橙：
   * 「顯示層切換」裡「均線」與「趨勢」是兩個獨立開關。
   * 若 EMA12 與 MA20 同為 #1d4ed8，使用者會以為那是同一條線，
   * 而它們的數值與用途都不同。同色不同義是最容易誤導人的組合。
   *
   * 宣告位置：刻意放在最上面與 TREND_CFG 相鄰，而不是放在繪圖函式旁邊。
   * `drawChart` 會用到它，雖然 var 提升讓「後面宣告、前面使用」能跑，
   * 但那是靠執行順序的巧合，不是靠結構——改動順序就會壞。
   */
  var TREND_STYLE = {
    emaFast: '#2563eb',   // EMA12 藍實線
    emaSlow: '#ea580c',   // EMA26 橙實線
    maLong: '#9333ea',    // MA50 紫虛線
  };

  /** 依 colorMode 決定兩種信號的顏色。集中在這裡，繪圖處不必分支。 */
  var SIGNAL_COLORS = {
    spec: { UP: '#0f9d58', DOWN: '#d92b2b' },
    project: { UP: '#d92b2b', DOWN: '#0f9d58' },
  };
  function signalColor(type) {
    var set = SIGNAL_COLORS[TREND_CFG.colorMode] || SIGNAL_COLORS.spec;
    return set[type] || '#475467';
  }

  /* ===================================================
     見頂信號 — 前端設定
     ===================================================
     刻意與 TREND_CFG 分開，理由與 lib/peak-core.js 開頭寫的一樣：
     趨勢信號回答「現在多空」，見頂信號回答「這裡是不是一個高點」。
     兩者的參數沒有共用的道理，混在同一塊會讓人以為它們有關係。

     真正的門檻（RSI、乖離、冷卻期…）全部在 PeakCore.PEAK_DEFAULTS 裡，
     這裡只放「顯示」相關的設定。這是刻意的分工：
       · 算法參數 → lib/peak-core.js（回測用的是同一份）
       · 顯示樣式 → 這裡
     若把 RSI 門檻複製一份到前端，回測報告與畫面就會各說各話。
  */
  var PEAK_CFG = {
    /** 預設不開：與趨勢信號同時全開會讓圖面過載。 */
    enabled: false,
    /** 標籤顯示方式：'stage' 顯示型態名稱，'short' 顯示四字簡稱。 */
    labelMode: 'stage',
    /** 標籤之間的最小間隙（px），語意與 TREND_CFG.labelMinGap 相同。 */
    labelMinGap: 4,
  };

  /**
   * 四種型態的顏色。
   *
   * 為什麼不是全部同一個紅色：
   *   四種型態的**可靠度與時間尺度完全不同**。
   *   結構破壞（③）最慢但最確定；失敗突破（④）最快但也最容易只是洗盤。
   *   若全部漆成一樣的紅，使用者會以為它們等價，於是對一個
   *   隔天就被吞掉的失敗突破做出跟結構破壞一樣重的決策。
   *
   *   用深淺表示可靠度：越深 = 越可信。
   *   這比加一個「可靠度 87%」的數字更不容易被誤讀——
   *   數字會被當成精確的機率，而這裡給不出精確的機率。
   */
  var PEAK_STYLE = {
    STRUCT: '#7f1d1d',    // 最深：結構破壞，最確定
    TREND: '#b91c1c',     // 次深：趨勢破線
    OVERHEAT: '#dc2626',  // 中：過熱噴出
    FAILED: '#f97316',    // 最淺（橙）：失敗突破，最靈敏也最容易假
  };

  function peakColor(stage) {
    return PEAK_STYLE[stage] || '#991b1b';
  }

  /**
   * 見底信號的顏色（▲ 標記）。
   *
   * ── 為什麼用綠色而不是紅色 ──────────────────────────────
   * 本專案慣例是「紅漲綠跌」，但那套慣例管的是**價格變動的方向**。
   * 見底標記表達的不是價格變動，而是「這裡可能是買點」——
   * 它是一個**進場機會**的註記，不是一根下跌的 K 線。
   *
   * 若用紅色，畫面上會出現「紅色向上箭頭標在低點」，
   * 與同一個位置的綠色 K 線直接矛盾，使用者第一眼會讀錯。
   * 若用紅色標在「因反彈而上漲」的位置，又會跟見頂的紅箭頭混淆。
   *
   * 所以用綠色系：與「下跌」的視覺語言一致（那是它發生的背景），
   * 而箭頭方向（▲）負責表達「機會」。兩者不衝突。
   *
   * ── 深淺與見頂對稱 ──────────────────────────────────────
   * 見頂：越深 = 該訊號越晚確認、越確定（STRUCT 最深）。
   * 見底：同理鏡像——STRUCT（結構修復）最難成立、成立最可靠 → 最深。
   * 但整體比見頂淺一階，理由是可靠度來源不同（見底未經回測）。
   * 這個「淺一階」是刻意的視覺暗示：它比見頂的證據弱。
   */
  var TROUGH_STYLE = {
    STRUCT: '#14532d',     // 最深：結構修復，需吃掉整個壓力區
    RECLAIM: '#166534',    // 次深：趨勢收復
    OVERSOLD: '#16a34a',   // 中：超賣恐慌
    FAILED_BD: '#4ade80',  // 最淺（亮綠）：失敗破底，最靈敏也最容易假
  };

  function troughColor(stage) {
    return TROUGH_STYLE[stage] || '#15803d';
  }

  var state = {
    data: null,
    /**
     * 圖層開關。
     *
     * `trend` 是本次新增的一層：EMA12／EMA26／MA50 三條線 + 趨勢信號標記。
     * 刻意獨立成一個 key 而不併進 `ma`，因為兩者回答的問題不同：
     *   · ma    = 「均線排列長什麼樣」
     *   · trend = 「什麼時候發生過轉折」
     * 併在一起會出現「想看信號就得連 MA60 一起開」的耦合。
     *
     * ── 預設值調整（D20261209 · 回饋 #6）──────────────────
     * 使用者原話：「主圖區的圖層太亂了，顯示的內容不夠精練」。
     *
     * 原本預設開 5 層（ma / levels / vp / fvg / trend），第一眼看到的是
     * 最擠的狀態：四條均線、支撐壓力帶、籌碼分佈橫條、FVG 缺口色塊、
     * 三條 EMA 疊在同一張 K 線上。使用者要「精練」就得自己一顆一顆關，
     * 而圖層面板預設是收合的（#chartLayers），他得先找到面板才關得掉。
     *
     * 現在只留兩層 ——「均線 + 支撐壓力」：
     *   · 這兩層回答的是打開個股頁最先問的兩個問題：
     *     「趨勢往哪走」與「防守區在哪」。
     *   · 其餘三層（vp 籌碼／fvg 缺口／trend 轉折）全部改成**按需開**。
     *     它們不是不重要，而是「要問的時候才看」，不該是開頁的預設噪音。
     *
     * ⚠ 這個數字與 index.html 的 #chartLayersCount 靜態初值必須一致
     *   （原本寫死「5 項開啟」）。兩邊一起改，否則載入瞬間會說錯話。
     */
    modeId: null,
    overlays: { ma: true, levels: true, vp: false, fvg: false, boll: false, vol: false, trend: false, peak: false, trough: false, cmma: false, fib: false, chan: false, gaps: false, pattern: false, news: false, picks: false },
    /**
     * 推介事件（P／B／X）快取。
     *
     * 為什麼快取在 state 而不是每次重繪都打 API：
     * drawChart 一次 hover 就會被呼叫（20+ 個呼叫點），若每次都打
     * /api/tracker/events，滑鼠移動會變成每秒數十個請求。
     *
     * 失效時機由 symbols 決定：換標的時清空（見 loadSymbol）。
     * 不依時間過期——推介是歷史事實，同一交易日內不會變。
     */
    pickEvents: [],
    /**
     * 消息層資料（回饋 #21）。
     * newsEvents 是「對得上這檔股票的新聞」，newsEventsSym 記它屬於哪一檔。
     * 兩者必須一起看：只有 sym 相符時 newsEvents 才算有效。
     */
    newsEvents: null,
    newsEventsSym: '',
    hoverIndex: null,
    chartGeom: null,
    /**
     * 四工具計算快取（見 computeCMTools）。
     * key 是「輸入指紋」，data 是 CMTools.fourTools 的輸出。
     * hover 高頻重繪時靠它避免重算 O(n²) 的缺口掃描。
     */
    cm: null,
    suggestTimer: null,
    suggestIndex: -1,
    suggestItems: [],
    /**
     * 趨勢信號快取（依完整序列計算的結果）。
     *
     * 為什麼要快取：drawChart() 一次 hover、一次縮放都會被呼叫（20+ 個呼叫點）。
     * 若每次都重算 EMA/RSI/信號，滑鼠移動時每格 frame 都要跑 5 次 O(n) 掃描，
     * 1250 根（5y）序列下會明顯掉格。
     *
     * 失效條件見 trendSignalKey()：序列長度、首尾日期、標的三者任一改變就重算。
     */
    trend: null,
    /**
     * 見頂信號快取。
     *
     * 與 state.trend 分開存放，理由不只是「兩份資料」：
     * 兩者的失效時機不同。使用者可能只開關見頂圖層而不動時間區間，
     * 合併存放會讓關閉圖層時把趨勢快取一起清掉，造成無謂的重算。
     */
    peaks: null,
    /**
     * 見底信號快取（見頂的鏡像）。
     *
     * 一樣獨立存放，且理由多一層：見底是**後加的可選圖層**。
     * 若與 peaks 共用一個快取物件，當 TroughCore 未載入時
     * （舊版靜態檔），整個物件會被標成 ok:false 而連帶讓
     * 見頂也畫不出來。分開存放讓「少一個新功能」不會變成
     * 「兩個功能都沒了」。
     */
    troughs: null,
    /**
     * 進場型態快取（四種：VCP／高緊旗形／回踩吞沒／威科夫震倉）。
     *
     * 獨立存放的理由與 peaks / troughs 相同，但多一層：
     * 這支的計算量比前兩者都大（四種型態 × 每根 K 線的多次視窗掃描）。
     * 實測 1250 根約 9ms，看似不大，但 drawChart 一次 hover 就可能被
     * 呼叫一次——不快取的話滑鼠移動會明顯掉格。
     *
     * 失效條件見 patternCacheKey()：序列長度、首尾日期、標的、
     * 週期（日/週線）、以及全部門檻參數任一改變就重算。
     */
    patterns: null,
    /**
     * 時間區間切換的額外序列。
     *
     * null 表示「用 /api/analyze 附帶的 250 根」（預設，與既有行為完全一致）。
     * 只有使用者主動切到 2y/5y 時才會去 /api/kline 取更長的歷史，
     * 因此預設路徑不會多一次請求，也不會動到 AC-01 鎖定的 250 根契約。
     */
    kline: null,
    klineRange: null,
    klineLoading: false,
    /**
     * K 線週期：'day' | 'week'。
     *
     * 週線資料不是另外抓的 —— analyze 的回應本來就帶 `series.weekly`
     * （120 根），只是先前沒有任何入口用到它。切週線時直接換序列來源，
     * 不打上游、不改後端契約。
     *
     * 注意：這是「一根 K 線代表多久」，與 klineRange（看多長的一段）
     * 是兩個獨立維度。切週線時區間仍然有效（週線 + 1 年 = 52 根）。
     */
    tf: 'day',
    /**
     * 視窗（縮放 / 平移）。
     *
     * start 是「可見區間在完整序列中的起始索引」，count 是可見根數。
     * count 為 null 表示顯示全部。預設全部 → 與舊行為逐位元相同。
     */
    view: { start: 0, count: null },
  };

  /* ==================== 工具 ==================== */
  function fmt(v, d) {
    if (v == null || !isFinite(v)) return '—';
    d = d == null ? 2 : d;
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }
  function fmtInt(v) {
    if (v == null || !isFinite(v)) return '—';
    var a = Math.abs(v);
    if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return (v / 1e6).toFixed(2) + 'M';
    if (a >= 1e3) return (v / 1e3).toFixed(1) + 'K';
    return String(Math.round(v));
  }
  function pct(v, d) {
    if (v == null || !isFinite(v)) return '—';
    d = d == null ? 1 : d;
    return (v > 0 ? '+' : '') + v.toFixed(d) + '%';
  }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function clsOf(v) { return v > 0 ? 'pos' : v < 0 ? 'neg' : 'flat'; }

  function setStatus(text, kind) {
    $('statusText').textContent = text;
    var d = $('statusDot');
    d.className = 'dot' + (kind ? ' ' + kind : '');
  }

  /* ==================== PWA：Service Worker 註冊 ==================== */
  var swReg = null;

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    // Service Worker 僅在安全來源可用（HTTPS 或 localhost）；
    // 以私有 IP（192.168.x.x）透過 http 存取時會被瀏覽器拒絕，屬正常現象。
    if (!window.isSecureContext) {
      console.info('[PWA] 非安全來源（需 HTTPS 或 localhost），Service Worker 未註冊。離線與加入主畫面功能不可用。');
      return;
    }

    /*
     * ── 為什麼要「自動接管＋自動重載」（D20261209）────────────────
     * 症狀：改了 app.js／pulse.js／index.html，伺服器也確認送出新內容，
     *       但使用者只按一次 F5 時畫面完全沒變。
     *
     * 原因不是快取沒清，而是啟用時機。舊 SW 在控制著頁面；新版 SW
     * 安裝完成後停在 waiting（因為還有一堆 client 沒關）。使用者的
     * 這一次 F5 拿到的是「舊 SW 從舊 ASSET_CACHE 回的舊殼」，新版
     * 只是靜靜地躺在 waiting，等下一次載入才接手。所以視覺上要
     * 「重整兩次」才看到變化 —— 第一次換 SW、第二次才換資源。
     *
     * 這裡改成業界標準做法：偵測到新 SW 進入 waiting 就立刻叫它
     * skipWaiting 接管，並在 controllerchange 時重載一次頁面。
     * 使用者按一次 F5 ＝ 直接看到新版。
     *
     * guard 的必要性：controllerchange 在「首次安裝」時也會觸發
     * （clients.claim 讓第一顆 SW 直接接管），那時頁面本來就是新版，
     * 再重載一次會變成無謂的閃爍，甚至無限迴圈。所以只有在
     * 「之前已經有 controller」的情況下才重載。
     */
    var swRefreshing = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (swRefreshing) return;          // 只重載一次，避免迴圈
      swRefreshing = true;
      location.reload();
    });

    navigator.serviceWorker.register('/sw.js').then(function (reg) {
      swReg = reg;

      // 已經有一顆在 waiting（例如上次開著分頁沒關）→ 直接請它接管
      if (reg.waiting && navigator.serviceWorker.controller) {
        reg.waiting.postMessage({ type: 'SKIP_WAITING' });
      }

      // 偵測到新版 Service Worker
      reg.addEventListener('updatefound', function () {
        var sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', function () {
          if (sw.state !== 'installed') return;
          // 首次安裝（沒有 controller）不需要重載：頁面已是新版
          if (!navigator.serviceWorker.controller) return;
          // 已有舊版在跑 → 讓新版立刻接管，controllerchange 會觸發重載
          sw.postMessage({ type: 'SKIP_WAITING' });
        });
      });

      // 每次啟動都主動檢查一次，避免頁面開著很久都收不到更新
      reg.update().catch(function () { /* 離線時失敗屬正常 */ });
    }).catch(function (e) {
      console.warn('[PWA] Service Worker 註冊失敗：', e.message);
    });
  }

  /* ==================== 離線 / 快取狀態橫幅 ==================== */
  function showOfflineBar(text, variant, actionLabel, onAction) {
    var bar = $('offlineBar');
    if (!bar) return;
    bar.hidden = false;
    bar.className = 'offline-bar' + (variant ? ' ' + variant : '');
    $('offlineText').textContent = text;
    var btn = $('offlineRetry');
    if (actionLabel) {
      btn.hidden = false;
      btn.textContent = actionLabel;
      btn.onclick = onAction;
    } else {
      btn.hidden = true;
      btn.onclick = null;
    }
  }

  function hideOfflineBar() {
    var bar = $('offlineBar');
    if (bar) bar.hidden = true;
  }

  function bindConnectionState() {
    window.addEventListener('online', function () {
      hideOfflineBar();
      setStatus('就緒', 'ok');
    });
    window.addEventListener('offline', function () {
      showOfflineBar('目前離線，介面可瀏覽但無法取得即時行情。恢復連線後將自動更新。', '', null, null);
      setStatus('離線', 'err');
    });
    if (!navigator.onLine) {
      showOfflineBar('目前離線，介面可瀏覽但無法取得即時行情。恢復連線後將自動更新。', '', null, null);
      setStatus('離線', 'err');
    }
  }

  /* ==================== iOS 加入主畫面引導 ==================== */
  var IOS_TIP_KEY = 'entry-analyzer-ios-tip-dismissed';

  function isIOS() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); // iPadOS 13+
  }

  function isStandalone() {
    return window.navigator.standalone === true
      || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  }

  function maybeShowIOSTip() {
    if (!isIOS() || isStandalone()) return;
    var ua = navigator.userAgent;
    // 只有 Safari 才有「加入主畫面」；Chrome / Firefox on iOS 沒有此選項
    var isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS/.test(ua);
    if (!isSafari) return;
    try { if (localStorage.getItem(IOS_TIP_KEY)) return; } catch (e) { /* 無痕模式 */ }

    var tip = $('iosInstallTip');
    if (!tip) return;
    // 延遲顯示，避免一進站就干擾
    setTimeout(function () { tip.hidden = false; }, 2500);

    var close = $('iosTipClose');
    if (close) {
      close.addEventListener('click', function () {
        tip.hidden = true;
        try { localStorage.setItem(IOS_TIP_KEY, '1'); } catch (e) {}
      });
    }
  }

  /* ==================== 資料新鮮度 ==================== */
  /**
   * 檢查回應標頭中的快取標記。
   * Service Worker 在「網路失敗、改用快取」時會加上 X-From-Cache 與 X-Cache-Age；
   * 在離線回退 shell 時會加上 X-Offline。據此明確告知使用者資料可能過時。
   *
   * 注意：只有在「回應成功且非離線來源」時才收起提示。
   * 若回應本身是離線錯誤（如 503 OFFLINE），必須保留提示，
   * 否則會在顯示後立刻被這裡蓋掉。
   */
  function noteCacheHeaders(res) {
    if (!res || !res.headers) return null;
    var fromCache = res.headers.get('X-From-Cache');
    var ageSec = Number(res.headers.get('X-Cache-Age') || 0);
    var offline = res.headers.get('X-Offline');
    if (offline) {
      showOfflineBar('目前離線，顯示的是裝置上的介面快取。恢復連線後可取得即時行情。', 'cached', '重新載入', function () { location.reload(); });
      return { offline: true };
    }
    if (fromCache) {
      var mins = Math.max(1, Math.round(ageSec / 60));
      showOfflineBar('無法連線，以下為約 ' + mins + ' 分鐘前的快取資料，可能已偏離現價，請謹慎判讀。', 'stale', '重試', function () { analyze(); });
      return { fromCache: true, ageSec: ageSec };
    }
    // 僅在成功回應時收起提示，避免蓋掉離線狀態
    if (res.ok) hideOfflineBar();
    return null;
  }

  /* ==================== API ==================== */
  /**
   * 取得某檔的推介事件（P／B／X）並更新圖層提示。
   * ==================================================================
   *
   * ── 為什麼是「附加資料」，失敗必須靜默 ──────────────────────────
   * 這個請求回答的是「這檔之前被推介過嗎」，屬於**加分資訊**。
   * 它失敗（離線、伺服器忙、帳本檔損壞）時，個股頁該有的
   * 分析、K 線、買區全都不受影響。
   *
   * 所以這裡刻意**不**走 `api()`：那支在 `ok:false` 時會拋錯，
   * 而拋錯若沒接好，會在 console 留下一則紅字——使用者看到紅字
   * 就以為「頁面壞了」，但其實只是「這檔沒被推介過」。
   * 這正是 `ok:true + 空陣列` 的設計理由（見 server.js 該端點註解）。
   *
   * 用 try/catch 包住整個流程，最壞情況是 state.pickEvents = []，
   * 圖上沒有徽章、按鈕提示「查無推介記錄」，其餘一切照常。
   *
   * ── 為什麼要記錄 loadedSymbol ──────────────────────────────────
   * 使用者在 A 股請求還沒回來時就切到 B 股，A 的回應會晚到。
   * 若直接寫入 state.pickEvents，B 股圖上會出現 A 的推介徽章。
   * 用符號比對擋掉遲到的回應，這是唯一可靠的做法
   * （AbortController 也可以，但 Safari 舊版支援不一，而這裡
   * 只是一次輕量 GET，讓它跑完再丟棄更簡單也更相容）。
   */
  function loadPickEvents(symbol) {
    var sym = String(symbol || '').trim().toUpperCase();
    if (!sym) return;
    var token = sym;
    fetch('/api/tracker/events?symbol=' + encodeURIComponent(sym))
      .then(function (res) { return res.json().catch(function () { return null; }); })
      .then(function (body) {
        /* 遲到的回應：期間使用者已換標的，直接丟棄。 */
        var nowSym = String((state.data && state.data.meta && state.data.meta.symbol) || '').toUpperCase();
        if (nowSym && nowSym !== token) return;

        var events = (body && body.ok && Array.isArray(body.events)) ? body.events : [];
        state.pickEvents = events;
        syncPickLayerButton(events.length);
        /* 只有圖層開著才需要重繪。關著的時候資料已就位，
           使用者一開啟圖層，下一幀就會畫出來。 */
        if (state.overlays.picks) drawChart();
      })
      .catch(function () {
        /* 靜默：附加資料失敗不該在 console 留下紅字。 */
        state.pickEvents = [];
        syncPickLayerButton(0);
      });
  }

  /**
   * 依「這檔有沒有推介記錄」調整圖層按鈕的可點性與說明。
   *
   * ── 為什麼要 disable 而不是讓它空著 ────────────────────────────
   * 使用者按了「推介標記」卻什麼都沒出現時，無法分辨兩種情況：
   *   (a) 這檔沒被推介過 → 預期行為
   *   (b) 功能壞了 → 該回報
   * 把按鈕標成 disabled 並在 title 寫明原因，就把 (a) 講清楚，
   * 剩下的 (b) 才是真的該查的問題。
   *
   * ── 為什麼只改 title 不換文案 ──────────────────────────────────
   * 文案一改（「推介標記」→「無推介」），圖層列的文字寬度會跳動，
   * 相鄰按鈕跟著位移，看起來像在閃。title 是懸停才出現的，
   * 不影響版面。
   */
  function syncPickLayerButton(count) {
    var btn = document.querySelector('[data-overlay="picks"]');
    if (!btn) return;
    var n = count || 0;
    if (n > 0) {
      btn.disabled = false;
      btn.title = '推介標記：P 推介日／B 進場日／X 出場日（此檔有 ' + n + ' 筆記錄）';
    } else {
      /* 沒資料時仍允許點（使用者可能想看「真的沒有」），
         但明確說明原因，避免誤判成故障。 */
      btn.disabled = false;
      btn.title = '此檔在推介帳本中沒有記錄（只有被推介過的股票才有標記）';
    }
  }

  function api(path, opts) {
    var startedOnline = navigator.onLine;
    return fetch(path, opts).then(function (res) {
      // 先讀取快取相關標頭，決定是否要提示資料新鮮度
      noteCacheHeaders(res);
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
      // 網路層失敗（fetch 直接被拒）不會帶 status，統一標記為 NETWORK，
      // 讓上層能據此顯示離線橫幅，而不是只丟一句含糊的錯誤。
      if (err && typeof err.status === 'undefined' && !err.code) {
        err.code = startedOnline ? 'NETWORK' : 'OFFLINE';
        err.network = true;
      }
      throw err;
    });
  }

  /* ==================== 輸入驗證 ==================== */
  var HK_RE = /^\d{1,5}$/;
  var US_RE = /^[A-Za-z][A-Za-z.\-]{0,9}$/;
  var HKFULL_RE = /^\d{3,5}\.HK$/i;
  var CN_RE = /[\u4e00-\u9fff]/;

  /**
   * 即時驗證：回傳 {valid, level, message, symbol}
   *
   * `symbol` 是「可以直接拿去查帳本的代碼」，只在輸入本身就是代碼時才有值；
   * 名稱（騰訊 / Apple）要等後端 resolve 完才知道是哪一檔，所以是 null。
   *
   * 為什麼要多這一個欄位：loadRecBasis 的快取鍵必須跟
   * applyAnalyzeData 用的 meta.symbol 對得上，否則「0700」與
   * 「0700.HK」會被當成兩檔，同一檔股票查兩次帳本。
   */
  /*
   * 指數代碼（D20261209）。Yahoo 慣例為 ^ 前綴：^VIX / ^GSPC / ^IXIC。
   *
   * 為什麼前後端都要放寬：這裡的校驗是**送出前**的即時提示，後端的
   * normalizeSymbol 是真正的守門人。只放寬後端的話，使用者在輸入框
   * 打完 ^VIX 就被前端判紅、連送出都按不下去 —— 後端修好了也看不到。
   * 兩邊的白名單必須同步，否則會出現「前端說可以、後端說不行」的
   * 反向不一致，比兩邊都擋更難懂。
   */
  var IDX_RE = /^\^[A-Za-z0-9]{1,8}$/;
  function validateInput(raw) {
    var v = (raw || '').trim();
    if (!v) return { valid: false, level: 'empty', message: '', symbol: null };
    if (v.length > 24) return { valid: false, level: 'error', message: '輸入過長，請輸入 24 個字元以內', symbol: null };
    if (CN_RE.test(v)) {
      return v.length >= 2
        ? { valid: true, level: 'ok', message: '將以名稱搜尋', symbol: null }
        : { valid: false, level: 'warn', message: '名稱至少需要 2 個字', symbol: null };
    }
    if (HK_RE.test(v)) {
      if (v.length > 5) return { valid: false, level: 'error', message: '港股代碼為 1-5 位數字', symbol: null };
      var pad = v.length <= 4 ? v.padStart(4, '0') : v;
      return { valid: true, level: 'ok', message: '識別為港股，將查詢 ' + pad + '.HK', symbol: pad + '.HK' };
    }
    if (HKFULL_RE.test(v)) return { valid: true, level: 'ok', message: '識別為港股代碼', symbol: v.toUpperCase() };
    /**
     * 港股代碼的「打到一半」狀態：`2015.` / `2015.H`。
     *
     * 舊版這兩個狀態會落到最後一行，顯示紅字「格式無法辨識」——
     * 使用者只是還沒打完，卻被告知打錯了；而在某些輸入節奏下
     * （先打 `2015` 再補 `.HK`）中間那段還會短暫被判成美股代碼，
     * 代碼市場忽然從港股跳成美股，看起來像系統認錯。
     * 這裡把它當成「港股、待補完」處理：不報錯、不給 symbol，
     * 等真的打完 `.HK` 再交給 HKFULL_RE。
     */
    if (/^\d{1,5}\.(H|HK)?$/i.test(v)) {
      var padded = v.replace(/\..*$/, '');
      padded = padded.length <= 4 ? padded.padStart(4, '0') : padded;
      return { valid: true, level: 'ok', message: '識別為港股，完整代碼 ' + padded + '.HK', symbol: null };
    }
    if (IDX_RE.test(v)) return { valid: true, level: 'ok', message: '識別為指數代碼（' + v.toUpperCase() + '）', symbol: null };
    if (US_RE.test(v)) return { valid: true, level: 'ok', message: '識別為美股代碼', symbol: v.toUpperCase() };
    return { valid: false, level: 'error', message: '格式無法辨識，請輸入代碼（AAPL / 0700 / ^VIX）或名稱', symbol: null };
  }

  /* ==================== 自動完成 ==================== */
  function hideSuggestions() {
    var ul = $('suggestions');
    ul.hidden = true;
    ul.innerHTML = '';
    state.suggestIndex = -1;
    state.suggestItems = [];
  }

  function renderSuggestions(items, q) {
    var ul = $('suggestions');
    state.suggestItems = items;
    state.suggestIndex = -1;
    if (!items.length) { hideSuggestions(); return; }

    ul.innerHTML = items.map(function (it, i) {
      return '<li role="option" data-idx="' + i + '" aria-selected="false">'
        + '<span class="sug-sym">' + esc(it.symbol) + '</span>'
        + '<span class="sug-name">' + esc(it.name) + '</span>'
        + '<span class="sug-mkt">' + esc(it.market === 'HK' ? '港股 ' + it.exchange : it.exchange || '美股') + '</span>'
        + '</li>';
    }).join('');
    ul.hidden = false;

    Array.prototype.forEach.call(ul.children, function (li) {
      li.addEventListener('mousedown', function (e) {
        e.preventDefault();
        var it = state.suggestItems[Number(li.dataset.idx)];
        if (it) { $('symbolInput').value = it.symbol; hideSuggestions(); analyze(it.symbol); }
      });
    });
  }

  function fetchSuggestions(q) {
    if (!q || q.trim().length < 1) { hideSuggestions(); return; }
    api('/api/search?q=' + encodeURIComponent(q.trim()))
      .then(function (res) {
        if ($('symbolInput').value.trim() !== q.trim()) return; // 輸入已變更
        renderSuggestions(res.results || [], q);
      })
      .catch(function () { hideSuggestions(); });
  }

  function moveSuggest(delta) {
    var items = state.suggestItems;
    if (!items.length) return;
    var ul = $('suggestions');
    state.suggestIndex += delta;
    if (state.suggestIndex < 0) state.suggestIndex = items.length - 1;
    if (state.suggestIndex >= items.length) state.suggestIndex = 0;
    Array.prototype.forEach.call(ul.children, function (li, i) {
      var sel = i === state.suggestIndex;
      li.setAttribute('aria-selected', sel ? 'true' : 'false');
      if (sel) li.scrollIntoView({ block: 'nearest' });
    });
  }

  /* ==================== 錯誤顯示 ==================== */
  function showError(title, message, hint, actions) {
    $('welcome').hidden = true;
    $('result').hidden = true;
    $('loading').hidden = true;
    var box = $('errorBox');
    box.hidden = false;
    $('errorTitle').textContent = title;
    $('errorMessage').textContent = message || '';
    $('errorHint').textContent = hint || '';
    var wrap = $('errorActions');
    wrap.innerHTML = '';
    (actions || []).forEach(function (a) {
      var b = document.createElement('button');
      b.className = 'err-btn';
      b.type = 'button';
      b.textContent = a.label;
      b.addEventListener('click', a.onClick);
      wrap.appendChild(b);
    });
  }

  function clearError() {
    $('errorBox').hidden = true;
    $('errorActions').innerHTML = '';
  }

  /* ==================== 主流程 ==================== */
  function setLoading(on, text) {
    $('loading').hidden = !on;
    $('searchBtn').disabled = on;
    $('searchBtn').querySelector('.spinner').hidden = !on;
    $('searchBtn').querySelector('.btn-label').textContent = on ? '分析中' : '查詢分析';
    if (text) $('loadingText').textContent = text;
    if (on) {
      $('welcome').hidden = true;
      $('result').hidden = true;
      clearError();
      setStatus('分析中…', 'busy');
    }
  }

  /**
   * 結束載入狀態但不觸碰結果 / 錯誤區塊，
   * 讓後續的 render 或 showError 決定最終畫面，避免兩者互相覆蓋。
   */
  function endLoading() {
    $('loading').hidden = true;
    $('searchBtn').disabled = false;
    $('searchBtn').querySelector('.spinner').hidden = true;
    $('searchBtn').querySelector('.btn-label').textContent = '查詢分析';
  }

  /**
   * 把一份 /api/analyze 的結果套用到畫面上。
   *
   * ── 為什麼要抽成獨立函式 ────────────────────────────────
   *
   * 因為它有兩個呼叫點：
   *   1. 網路請求成功（最新資料）
   *   2. 本地快取命中（舊資料，緊接著仍會發請求）
   *
   * 兩者必須**走完全相同的路徑**。若快取分支自己寫一份簡化版的
   * 渲染，兩邊遲早會漂移——最常見的症狀是「從快取打開時，
   * 某個按鈕沒有出現 / 某個面板忘了重置」，而且只有冷啟動時才看得到。
   *
   * 注意：這裡刻意**不**碰 loading 狀態與快取提示，
   * 那些由呼叫端決定（快取路徑要保留 loading 動畫，
   * 網路路徑要收掉它）。
   *
   * @param {object} data /api/analyze 的回應
   */
  function applyAnalyzeData(data) {
    if (!data || !data.meta) return;
    state.data = data;
    // 換標的必須重置區間與視窗：5y 序列是上一檔的，留著會畫錯股價
    state.kline = null;
    state.klineRange = null;
    state.klineLoading = false;
    state.view = { start: 0, count: null };
    /*
     * 推介事件快取也要清，然後重抓。
     *
     * 為什麼不能只靠「載入後覆寫」：載入是**非同步**的，而 drawChart
     * 在下一個 rAF 就會跑。若不清，換到 B 股的頭幾幀會拿 A 股的推介
     * 日期去對 B 股的 K 線——日期若剛好對得上就會畫在錯的股票上，
     * 而且畫面看起來完全正常（就是幾個徽章），不會有任何錯誤訊息。
     */
    state.pickEvents = [];
    loadPickEvents(data.meta.symbol);
    /* 趨勢信號快取一併清掉。理由見下方成功分支的原註解：
       不清不會「算錯」（快取鍵含序列指紋），但會「留錯」。 */
    state.trend = null;
    state.peaks = null;
    state.troughs = null;
    /*
     * 消息層資料必須跟著換。
     *
     * 只清空、不改開關：使用者把「消息」打開是他自己的選擇，
     * 換一檔就悄悄關掉等於擅自改他的設定。但舊的 newsEvents 是
     * 上一檔的新聞，留著會被畫在新標的的 K 線上——那種錯誤在
     * 畫面上完全合理（點就長在 K 線上方），根本看不出來。
     */
    state.newsEvents = null;
    state.newsEventsSym = '';
    setRangeActive('1y');
    setRangeStatus('');
    /* 換標的必須回到日線。
       週線序列是「上一檔的」，留著會畫錯股價——這與上面清 kline 同一個理由。 */
    setTimeframe('day', { silent: true });
    /*
     * 時間區間那一組按鈕要跟著「現在是日線」重建。
     *
     * 上一檔若停在小時線，那組按鈕是 h5d/h1mo/h3mo；換標的後
     * 週期已重置為日線，按鈕卻還留著小時線的三顆 ——
     * 使用者點「1 個月」會拿到日線資料，按鈕則停在一個
     * 語意完全不同的區間上。silent 的 setTimeframe 不會重建按鈕
     * （它刻意不重繪），所以要在這裡補一次。
     */
    renderRangeButtons();
    /*
     * 期間升跌幅（回饋 #18）。
     * 放在 renderRangeButtons 之後、render() 之前：它讀的是 data，
     * 與其他 render 無依賴關係；但必須在 render() 之前完成，
     * 否則使用者會先看到圖、再看到標題區的數字跳一下。
     */
    renderPeriodChanges(data);
    /* 標題改成這一檔的名稱（回饋 #16），與期間漲跌幅同批處理：
       兩者都只依賴 data.meta，放在一起可以避免先後不一致。 */
    renderChartTitle(data);
    /*
     * 手動畫線要跟著換檔（WB-20261210-01）。
     *
     * 必須在 render()／drawChart 之前載入：畫線是在 drawChart 裡畫的，
     * 若晚一步載入，換檔後的頭幾幀會是「新股票 + 上一檔的畫線」——
     * 那條線畫在合理的價位上，畫面看起來完全正常，但那是別檔的線。
     * 這是本專案最常見的一類 bug：資料合理、位置合理、就是錯的。
     */
    loadDrawings(data.meta.symbol);
    if (data.assumedMarket === 'HK') {
      $('symbolInput').value = data.meta.symbol;
    }
    // 詳情頁的網址要跟著更新，否則重新整理會回到上一檔
    if (document.body.classList.contains('detail-mode') && data.meta.symbol) {
      var want = '#/detail/' + encodeURIComponent(data.meta.symbol);
      if (location.hash !== want) history.replaceState(null, '', '#' + want.slice(1));
      /*
       * 麵包屑也要在這裡補一次，不能只靠 onDetail()。
       *
       * 為什麼：這一行 replaceState **不會**觸發 hashchange，所以
       * 路由的 onDetail() 不會被叫到。而在詳情頁上直接改搜尋框換標的
       * （使用者最自然的操作）走的正是這條路：
       *     onDetail 不再執行 → 麵包屑停在上一檔。
       * 實測症狀：^SOX 頁面上輸入 AAPL 送出，圖與 hash 都換成 AAPL 了，
       * 麵包屑卻還寫「^SOX　指數詳情」——畫面上的字否認畫面做的事，
       * 而且否認得很具體（連「指數」都還留著）。
       *
       * 放在 applyAnalyzeData 而不是 analyze() 的成功分支，理由與下面
       * rangeAnalysis 相同：這裡同時涵蓋「網路成功」與「快取命中」。
       * 用 data.meta.symbol（正規化後的實際代碼）而不是使用者輸入字串，
       * 這樣 VIX 被改指到 ^VIX 時，麵包屑顯示的才是真正載入的那一檔。
       */
      var crumbEl = $('detailCrumb');
      if (crumbEl) crumbEl.textContent = detailCrumbText(data.meta.symbol);
    }
    render(data);
    /*
     * 錨點列（本頁區塊導覽）是「卡片標題的快照」。
     * 換標的之後卡片標題會跟著換（「Li Auto Inc. 2015.HK」→ 新的那一檔），
     * 但 buildAnchors 原本只在「切分頁」時跑，於是錨點一直停在上一檔 ——
     * 使用者看到的是寫著別人名字的導覽按鈕，點下去還會跳到錯的卡片位置。
     * 資料落地就重畫一次，成本只有一次 DOM 重建。
     */
    buildAnchors(currentAnchorTab());
    syncDetailResearchBtn();
    /* 通知區間分析模組「現在是哪一檔」。
       放在 applyAnalyzeData 而不是各呼叫端，是因為這裡同時涵蓋
       「網路成功」與「快取命中」兩條路徑；若只接在網路分支，
       冷啟動讀快取時區間分析會拿到 null，按下去只會說
       「請先查詢一檔股票」—— 而畫面上明明已經有股票了。 */
    if (window.SA && SA.rangeAnalysis) {
      SA.rangeAnalysis.setSymbol(data.meta.symbol);
    }
    /* 名稱型輸入（騰訊 → 0700.HK）只有在這裡才知道真正是哪一檔。
       把意圖補正，否則 activeSymbol 會一直是 null，之後從別處
       再點同一檔時會多發一次請求。 */
    if (data.meta.symbol) activeSymbol = String(data.meta.symbol).toUpperCase();
    // 這一檔被推介過就補上「推薦依據」（含標記過的 K 線圖）
    loadRecBasis(data.meta && data.meta.symbol);
    /*
     * 消息層開著時，換標的要立刻補抓新標的的新聞。
     *
     * 放在 render() 之後：這是一個額外的網路請求，不該擋住
     * 價格與 K 線的呈現。抓回來時 loadNewsEvents 自己會再 drawChart()。
     * 若圖層是關的就不打——這是「預設關閉」能省下請求的原因。
     */
    if (state.overlays.news) loadNewsEvents();
  }

  /**
   * 消息層（回饋 #21）：把重要新聞的日期標在 K 線上。
   *
   * ── 資料從哪來 ────────────────────────────────────────────────
   * state.newsEvents，由 loadNewsEvents() 從 /api/stock-news-ai 取。
   * 不放在 /api/analyze 裡：analyze 是「技術分析」的回應，塞新聞會讓
   * 它變胖，而且新聞本來就是獨立快取（10 分鐘 vs 分析的 5 分鐘）。
   *
   * ── 為什麼只標「有對到 K 線」的新聞 ──────────────────────────
   * 新聞時間戳是毫秒，K 線是交易日。對不到（例如新聞在盤後、
   * 或落在顯示區間之外）就**不畫**。畫在錯誤的位置比不畫更糟：
   * 使用者會以為那則新聞造成了那天的大跌。
   *
   * ── 為什麼畫在 K 線上方而不是疊在 K 線上 ────────────────────
   * 疊在實體上會遮住開高低收。畫在該根的最高價之上、用極小的圓點
   * ＋一條細引線，既指出「這天有消息」，又不妨礙讀 K 線本身。
   *
   * ── 為什麼要限制數量 ─────────────────────────────────────────
   * 一檔熱門股兩週內可能有 30 則新聞。全部畫上去等於在圖上撒點，
   * 反而看不出哪裡重要。只取「顯示區間內最近的 12 則」。
   */
  function drawNewsLayer(ctx, full, viewStart, viewCount) {
    var geom = state.chartGeom;
    if (!geom || !geom.xOf) return;
    var evs = state.newsEvents;
    /* 圖層開關：與其他圖層用同一個 state.overlays 物件，
       這樣 updateLayersCount() 的計數、圖例、以及「四工具」模式
       都不必另外寫一套。 */
    if (!state.overlays.news || !evs || !evs.length) return;

    var endIdx = Math.min(full.length, viewStart + viewCount);
    var bars = [];
    for (var i = viewStart; i < endIdx; i += 1) bars.push(full[i]);
    if (!bars.length) return;

    /*
     * 把每則新聞對到「該時間之前最近的一根 K 線」。
     * 不取最近的一根而是之前：新聞在盤後發布時，它影響的是
     * **下一個**交易日，但事件本身發生在當天收盤後——
     * 標在當天（也就是它實際發生的那天）比標在隔天誠實。
     */
    var hits = [];
    for (var k = 0; k < evs.length; k += 1) {
      var t = evs[k].time;
      if (!isFinite(t)) continue;
      var idx = -1;
      for (var j = bars.length - 1; j >= 0; j -= 1) {
        if (bars[j].t <= t) { idx = j; break; }
      }
      if (idx < 0) continue;          // 早於顯示區間第一根 → 不畫
      hits.push({ idx: idx, tier: evs[k].tier || 2, title: evs[k].title || '' });
    }
    if (!hits.length) return;

    /* 同一根 K 線多則新聞只留一顆點（重要度取最高的 tier） */
    var byIdx = {};
    hits.forEach(function (h) {
      var cur = byIdx[h.idx];
      if (!cur || (h.tier || 9) < (cur.tier || 9)) byIdx[h.idx] = h;
    });
    var list = Object.keys(byIdx).map(function (kk) { return byIdx[kk]; });
    /* 只取最近的 12 顆，避免整片撒點 */
    list = list.slice(-12);

    var padT = geom.padT || 0;
    ctx.save();
    list.forEach(function (h) {
      var bar = bars[h.idx];
      if (!bar) return;
      var x = geom.xOf(viewStart + h.idx);
      var hi = Number(bar.h);
      if (!isFinite(hi)) return;
      var y = geom.yOf(hi);
      if (!isFinite(x) || !isFinite(y)) return;
      /* 引線：從 K 線高點往上 10px */
      var dotY = Math.max(padT + 6, y - 10);
      /* tier 1 = 重要（紅），tier 2 = 一般（灰藍）。
         不用大小區分而用顏色：大小在密集時會互相掩蓋。 */
      var col = (h.tier === 1) ? '#c0392b' : '#5b7083';
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y - 2);
      ctx.lineTo(x, dotY + 3);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(x, dotY, (h.tier === 1 ? 3.2 : 2.4), 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.restore();
  }

  /**
   * 取得消息層要用的新聞（回饋 #21）。
   *
   * 只在「消息層圖層是開的」時才打這支 API —— 預設關閉，
   * 所以多數使用者不會多付這一個請求。開啟後若同一檔再畫一次，
   * 用 symbol 當 key 避免重複請求。
   */
  function loadNewsEvents() {
    var d = state.data;
    if (!d || !d.meta || !d.meta.symbol) return;
    var sym = d.meta.symbol;
    if (state.newsEventsSym === sym && state.newsEvents) return;
    state.newsEventsSym = sym;
    state.newsEvents = [];
    /*
     * 參數的每一個都有理由，不是照抄預設值：
     *
     * days=30  —— 端點上限。消息層要知道的是「這一年圖上哪幾天有新聞」，
     *             用預設的 7 天，250 根 K 線上所有點會擠成右邊一小坨。
     *             30 天仍然只覆蓋圖的右端，但那是資料源真的只有這麼久，
     *             不是我們自己砍短的。
     * bodies=0 —— 這一層只讀 time／tier／title，不需要正文。
     *             不關掉的話伺服器會為 10 篇文章各抓一次網頁（實測多 3–5 秒），
     *             而我們連一個字都不會用到。這是整個請求裡最貴的一段。
     * mode=rule —— 圖層不需要 AI 研判（那是右欄「消息面」在做的事），
     *             用規則層可省下兩個 LLM 呼叫。標題與時間兩者完全一樣。
     */
    SA.api('/api/stock-news-ai?symbol=' + encodeURIComponent(sym)
      + '&days=30&limit=30&bodies=0&mode=rule')
      .then(function (res) {
        /* 回來時可能已經換標的 —— 丟掉過期的回應，免得把 A 檔的
           新聞畫在 B 檔的圖上（這種錯誤在畫面上完全看不出來）。 */
        if (state.newsEventsSym !== sym) return;
        var items = (res && res.news && res.news.items) || [];
        state.newsEvents = items.map(function (x) {
          return { time: Number(x.time), tier: Number(x.tier) || 2, title: x.title || '' };
        }).filter(function (x) { return isFinite(x.time); });
        drawChart();
      })
      .catch(function () {
        /* 新聞取不到不該讓圖掛掉：清空並重畫（等於沒有消息層） */
        if (state.newsEventsSym === sym) { state.newsEvents = []; drawChart(); }
      });
  }

  /**
   * 顯示「這筆價格可能是舊的」提示。
   *
   * 放在結果區最上方而不是狀態燈裡，因為使用者會盯著結果看，
   * 不會一直看右上角的燈。價格有沒有可能是舊的，是必須被看見的資訊。
   */
  function showCacheHint(text) {
    var el = $('cacheHint');
    if (!el) return;
    el.textContent = text;
    el.hidden = false;
  }

  function hideCacheHint() {
    var el = $('cacheHint');
    if (el) el.hidden = true;
  }

  /*
   * 查詢是這站的核心動作，而它的輸出（骨架／錯誤／結果）全部掛在
   * #viewChart 裡。P2 把預設落地頁改成 #/home 之後，查詢區雖然也跟著
   * 在首頁露出，但 analyze() 若只在首頁原地跑，使用者會看到「按了查詢
   * 卻什麼都沒發生」——因為結果區所在的 #viewChart 此時是 hidden。
   *
   * 所以在真正送出前先確保自己在 #/predict（#viewChart 的家）。
   * 只有「當前不在 chart 類路由」時才切一次，在 #/predict 與
   * #/detail/ 上送出時行為完全不變，不會多一次 hash 變動。
   * 用 SA.navigate 而非直接改 location.hash，是為了沿用 common.js
   * 既有的 dispatch 去重與 onPredict 派發。
   */
  function ensureChartRoute() {
    var r = (typeof SA.currentRoute === 'function') ? SA.currentRoute() : null;
    if (r && (r.name === 'predict' || r.name === 'detail')) return false;
    if (typeof SA.navigate === 'function') SA.navigate('#/predict');
    return true;
  }

  /*
   * ══════════════════════════════════════════════════════════════
   *  請求序號：遲到的回應不能蓋掉新的
   * ══════════════════════════════════════════════════════════════
   *
   * /api/analyze 要 3–10 秒。使用者在這段時間內換標的是常態
   * （點搜尋建議、按「改查 AAPL」、從清單進詳情頁都會），而每個請求
   * 都是獨立的 fetch，既沒有 abort，也沒有「先送出先回來」的保證。
   *
   * 沒有這道守衛時的實測症狀（連續切 5 檔，最後停在 AAPL）：
   *     state.data.meta.symbol 停在 META
   * 也就是標題、K 線、買入區間全部變成中途那一檔的，而且
   * **沒有任何錯誤訊息**——畫面看起來就是一份正常的分析結果。
   * 這比報錯嚴重得多：使用者會拿錯的股票去做決定。
   *
   * 為什麼用序號而不是 AbortController：
   *   · 這裡只需要「丟棄結果」，不需要省下那點流量
   *   · 舊版 Safari 對 AbortController 支援不一，而序號只要比大小
   * 同樣的模式在 loadRecBasis 與 loadPickEvents 已經在用，
   * 這裡只是把它補到最後一個漏掉的地方。
   */
  var analyzeSeq = 0;
  /*
   * 使用者最後一次「指定要看」的標的（已大寫）。
   *
   * 與 state.data.meta.symbol 的分工：
   *   activeSymbol  = 我們正在處理哪一檔（請求還沒回來也算）
   *   state.data    = 畫面上目前是哪一檔（請求回來才更新）
   *
   * 需要前者，是因為「要不要再發一次請求」問的是意圖，不是畫面。
   * 見 onDetail 裡那段被它修掉的註解。
   */
  var activeSymbol = null;

  function analyze(rawSymbol) {
    var raw = (rawSymbol || $('symbolInput').value || '').trim();
    var v = validateInput(raw);

    if (!raw) {
      $('symbolInput').classList.add('invalid');
      $('symbolInput').focus();
      showError('請輸入查詢內容', '尚未輸入股票代碼或名稱。', '例如：美股 AAPL、港股 0700 或 0700.HK、名稱「騰訊」或「Apple」。');
      setStatus('等待輸入', 'err');
      return;
    }
    /* 格式正確才切路由：錯誤訊息要留在使用者眼前的那一頁，
       輸入有誤時把人丟到別頁只會讓他以為當機。 */
    if (v.valid) ensureChartRoute();
    if (!v.valid) {
      $('symbolInput').classList.add('invalid');
      $('symbolInput').focus();
      showError('輸入格式有誤', v.message, '支援格式：美股代碼（AAPL、BRK.B）、港股代碼（0700 / 0700.HK）、中英文名稱（騰訊 / Tencent）。',
        [{ label: '使用範例：0700.HK', onClick: function () { $('symbolInput').value = '0700.HK'; analyze(); } }]);
      setStatus('格式錯誤', 'err');
      return;
    }

    $('symbolInput').classList.remove('invalid');
    hideSuggestions();
    /* 推薦依據與行情查詢是兩件獨立的事：前者來自我們自己的帳本，
       後者要打上游。若等 analyze 成功才載入，一旦上游掛掉（或代碼
       不存在），使用者連「當初為什麼推薦這檔」都看不到——
       而那正是他最需要的時候（行情查不到，更想知道當初的依據）。 */
    /* 搶到新的序號：從這裡開始，只有這一個請求有資格寫畫面。 */
    var mySeq = ++analyzeSeq;
    /* 意圖也要記下來。名稱輸入（騰訊）解析前不知道是哪一檔，
       先記 null —— 寧可讓下一次 onDetail 重查，也不要誤判成「已在處理」。 */
    activeSymbol = v.symbol;
    /*
     * 傳 v.symbol 而不是 raw。
     *
     * 帳本裡的 symbol 一定是已解析的形式（0700.HK、AAPL），而使用者
     * 可能輸入「0700」「aapl」或中文名稱。若傳 raw，loadRecBasis 的
     * 快取鍵就與 applyAnalyzeData 用的 meta.symbol 對不上，同一檔
     * 股票會被當成兩檔、查兩次帳本——那正是這次要修掉的重複。
     *
     * 名稱類輸入（騰訊）在解析前不知道是哪一檔，v.symbol 為 null，
     * loadRecBasis 會靜靜跳過；等 /api/analyze 回來，applyAnalyzeData
     * 再用 meta.symbol 查一次。那時才是唯一有正確代碼的時機。
     */
    loadRecBasis(v.symbol);
    setLoading(true, '正在取得 ' + raw + ' 的行情並計算技術位…');

    // 載入文案輪播，避免使用者誤以為卡住
    var ticks = 0;
    var timer = setInterval(function () {
      ticks++;
      var msgs = ['正在取得行情資料…', '計算均線與動能指標…', '偵測支撐壓力位…', '執行歷史回測模型…', '彙整買入位建議…'];
      $('loadingText').textContent = msgs[Math.min(ticks, msgs.length - 1)];
    }, 1100);

    /*
     * ══════════════════════════════════════════════════════════
     *  Stale-While-Revalidate
     * ══════════════════════════════════════════════════════════
     *
     * 有本地快取時，先用它把畫面填起來（標明「幾分鐘前」），
     * 同時背景仍發同一個請求。後端回來就無縫換成新資料。
     *
     * 為什麼這件事值得做（不只為了 Render 冷啟動）：
     *   使用者按「查詢」的心理預期是「看到東西」。
     *   只差 3 分鐘的同一檔股票，先給他看舊的再換成新的，
     *   感受上遠好過空等 8 秒。而且快取還標了年齡，
     *   他清楚知道自己在看什麼。
     *
     * 什麼情況**不**用快取：
     *   · swr 模組不可用（無痕模式、被封鎖）
     *   · 快取超過 6 小時（跨交易日了，舊資料會誤導）
     *   · 使用者剛按了重試（他明確想要新的）
     */
    var cacheKey = null;
    var cached = null;
    if (window.SA && SA.swr && SA.swr.available) {
      cacheKey = SA.swr.key('analyze', raw);
      /* 6 小時上限：超過就不採用。
         為什麼不是「當日」：跨日的舊價格疊上今天的日期是最糟的組合，
         使用者會以為那是今天的走勢。 */
      cached = SA.swr.get(cacheKey, 6 * 60 * 60 * 1000);
      if (cached && cached.stale) cached = null;
    }

    if (cached && cached.data && cached.data.meta) {
      try {
        /* 快取命中是同步的，mySeq 剛拿到、必然等於 analyzeSeq，
           所以這裡不需要守衛。真正的風險在下一個請求回來時，
           那時才比序號（見下面的 .then）。 */
        applyAnalyzeData(cached.data);
        /* 標明資料年齡——這是整個機制誠實的關鍵。
           不標的話，使用者會把 5 分鐘前的價格當成即時價。 */
        showCacheHint('快取於 ' + (cached.ageMin < 1 ? '不到 1 分鐘前' : cached.ageMin + ' 分鐘前')
          + '，正在同步最新行情…');
        setStatus('顯示快取，同步中…', 'busy');
      } catch (e) {
        /* 快取內容若與當前版本的 render 不相容（改版後舊格式），
           直接丟掉重新抓，不要讓一個舊快取把整頁卡死。 */
        SA.swr.remove(cacheKey);
        cached = null;
      }
    }

    api('/api/analyze?symbol=' + encodeURIComponent(raw))
      .then(function (data) {
        /* 遲到的回應：使用者已經換到別的標的了。
           兩件事要分清楚：
             · timer 是「這一次呼叫」自己的閉包變數，必須收掉，
               否則它會每 1.1 秒繼續改 loadingText，把最新那一個
               請求的載入文案蓋成舊的（看起來像卡住）。
             · endLoading 與 applyAnalyzeData 是全域狀態，
               絕對不能碰——那會把還在做的新請求的畫面拆掉。 */
        if (mySeq !== analyzeSeq) { clearInterval(timer); return; }
        clearInterval(timer);
        endLoading();
        hideCacheHint();
        /* 寫入快取。失敗不影響流程（put 自己會處理容量問題）。 */
        if (cacheKey && window.SA && SA.swr) {
          try {
            SA.swr.put(cacheKey, data, { symbol: data.meta && data.meta.symbol });
          } catch (e) { /* 忽略 */ }
        }
        /*
         * 狀態重置與渲染全部走 applyAnalyzeData，與快取路徑共用。
         *
         * 那段「換標的必須重置區間／趨勢快取」的細節註解已移到
         * applyAnalyzeData 上方——它現在是兩個呼叫點的共同契約，
         * 留在這裡只會讓人以為只有網路路徑需要遵守。
         */
        applyAnalyzeData(data);
        setStatus('已更新', 'ok');
      })
      .catch(function (err) {
        /* 遲到失敗的回應同樣不能碰畫面：把 state.data 設成 null
           會清掉使用者正在看的那一檔（最新的請求還沒回來，
           畫面上是上一檔的快取或結果）。timer 仍要收掉。 */
        if (mySeq !== analyzeSeq) { clearInterval(timer); return; }
        clearInterval(timer);
        endLoading();
        state.data = null;
        /**
         * 抓取失敗時也清掉趨勢快取。
         *
         * 這裡的意圖與上面成功分支相同，但更關鍵：
         * state.data = null 之後 drawChart() 會在第一行 `if (!d) return` 就退出，
         * 所以「看不見」——問題是如果使用者接下來切換時間區間、
         * 或 resize 觸發重繪而此時又剛好載入了別的理由的序列，
         * 舊的 state.trend 會與新資料不匹配（key 不同，computeTrend 會重算，
         * 所以不會算錯；但這依賴快取鍵的第二道防線，而不是靠狀態乾淨）。
         * 兩道防線都留著，這一行只是把成本最低的那道補上。
         */
        state.trend = null;
        state.peaks = null;
        state.troughs = null;
        handleAnalyzeError(err, raw);
      });
  }

  function handleAnalyzeError(err, raw) {
    var code = err.code || '';
    var actions = [];

    if (code === 'NOT_FOUND') {
      showError('查無此標的',
        err.message || ('找不到「' + raw + '」對應的股票。'),
        err.hint || '請確認代碼是否正確。美股代碼為英文字母（如 AAPL），港股為數字（如 0700.HK）。',
        [{ label: '改用名稱搜尋', onClick: function () { $('symbolInput').value = ''; $('symbolInput').focus(); setStatus('等待輸入'); } }]);
      setStatus('查無資料', 'err');
    } else if (code === 'INSUFFICIENT_DATA' || err.status === 422) {
      showError('資料不足，無法分析',
        err.message || '此標的的歷史資料不足，無法進行可靠的技術分析。',
        err.hint || '可能原因：新股上市未滿 40 個交易日、長期停牌或成交量過低。建議改用其他標的。',
        [{ label: '改查 0700.HK', onClick: function () { $('symbolInput').value = '0700.HK'; analyze(); } },
         { label: '改查 AAPL', onClick: function () { $('symbolInput').value = 'AAPL'; analyze(); } }]);
      setStatus('資料不足', 'err');
    } else if (code === 'EMPTY' || code === 'INVALID_FORMAT' || code === 'INVALID' || code === 'TOO_LONG') {
      showError('輸入有誤', err.message || '請檢查輸入內容。', err.hint || '美股如 AAPL，港股如 0700 或 0700.HK。');
      setStatus('輸入錯誤', 'err');
    } else if (code === 'RATE_LIMITED' || err.status === 429) {
      showError('請求過於頻繁', '資料來源暫時限制存取頻率。', '請稍候 10-30 秒後再試。',
        [{ label: '重試', onClick: function () { analyze(raw); } }]);
      setStatus('請稍後重試', 'err');
    } else if (code === 'OFFLINE' || err.status === 503) {
      showOfflineBar('目前離線，介面可瀏覽但無法取得即時行情。恢復連線後將自動更新。', 'cached', '重試', function () { analyze(raw); });
      showError('目前離線', err.message || '無法連線取得即時行情。',
        err.hint || '介面仍可瀏覽。請恢復網路連線後重試；若已加入主畫面，離線時仍能開啟介面。',
        [{ label: '重試連線', onClick: function () { analyze(raw); } }]);
      setStatus('離線', 'err');
    } else if (!navigator.onLine) {
      showOfflineBar('目前離線，介面可瀏覽但無法取得即時行情。恢復連線後將自動更新。', 'cached', '重試', function () { analyze(raw); });
      showError('網路連線中斷', '目前無法連線到網路。', '請檢查網路連線後重試。',
        [{ label: '重試', onClick: function () { analyze(raw); } }]);
      setStatus('離線', 'err');
    } else if (code === 'NETWORK' || err.network) {
      // 瀏覽器仍認為在線，但請求在網路層就被拒絕（DNS / 連線中斷 / 被阻擋）。
      // 這種情況同樣需要明確的離線提示，否則使用者只看到一句無法理解的錯誤。
      showOfflineBar('無法連線到伺服器或資料來源，以下為錯誤狀態。恢復連線後將自動更新。', 'stale', '重試', function () { analyze(raw); });
      showError('無法連線', err.message || '請求未能送達伺服器，可能是網路中斷或連線被阻擋。',
        err.hint || '請確認網路狀態後重試；若持續失敗，可能是資料來源暫時無法存取。',
        [{ label: '重試', onClick: function () { analyze(raw); } }]);
      setStatus('連線失敗', 'err');
    } else {
      showError('取得資料失敗', err.message || '伺服器或資料來源暫時無法回應。',
        err.hint || '請稍後再試一次；若持續失敗，請確認服務是否仍在執行。',
        [{ label: '重試', onClick: function () { analyze(raw); } }]);
      setStatus('載入失敗', 'err');
    }
  }

  /* ==================== 推薦依據 ====================
     只有被推介過的股票才顯示。資料來自帳本（/api/tracker?symbol=…），
     圖來自 /api/tracker/chart.png——兩者都是只讀，不會改動任何東西。

     為什麼要在意「查不到」與「沒被推介過」的差別：
       前者是系統出問題（要說出來），後者是正常狀態（靜靜隱藏）。
       把兩者都當成「沒有」會讓真正的故障永遠沒人發現。 */
  var recBasisSeq = 0;
  /*
   * ══════════════════════════════════════════════════════════════
   *  為什麼要記住「這檔查過了」
   * ══════════════════════════════════════════════════════════════
   *
   * 這個函式有兩個呼叫點：
   *   · analyze() 送出前（860 行）—— 上游掛掉時仍要看得到推介依據
   *   · applyAnalyzeData()（791 行）—— 而它自己也被呼叫兩次
   *     （快取命中一次、網路回來一次）
   *
   * 所以一次開頁會把同一檔查 2～4 次。原本每次都抓 `limit=200` 的
   * 整本帳本再在前端線性掃描找一筆——用 200 筆的流量找 1 筆資料。
   * 帳本長到兩百筆時，這個浪費還會隨筆數線性放大。
   *
   * 兩處一起修：
   *   1. 後端早就支援 `?symbol=`（server.js 的 listOpts，且
   *      picks-tracker 的 list() 是精確比對後才裁 limit），
   *      所以改成只問自己那一檔、只取一筆。
   *   2. 同一檔只查一次。用 `hasOwnProperty` 而不是 truthy 判斷，
   *      是因為「查過但沒被推介過」也要記住（值是 null）——
   *      否則沒被推介的股票每呼叫一次就要重打一次 API，
   *      而那正好是最常見的情況。
   *
   * 快取不設過期：帳本在同一分頁生命週期內幾乎不會變（它每日更新），
   * 而使用者切換標的的節奏遠快於那個更新頻率。
   */
  var recBasisCache = {};
  /* 有請求在路上的代碼。與 recBasisCache 分開，因為「查過」與
     「正在查」是兩種不同的狀態：前者可以重用結果，後者只能等待。 */
  var recBasisInflight = {};
  function loadRecBasis(symbol) {
    var card = $('recBasisCard');
    if (!card) return;
    var want = String(symbol || '').trim().toUpperCase();
    if (!want) { card.hidden = true; return; }

    if (Object.prototype.hasOwnProperty.call(recBasisCache, want)) {
      /* 先 ++ 再回傳：快取命中是同步的，但先前那一檔的請求可能還在路上，
         若不推進序號，它的遲到回應會蓋掉這次剛渲染好的卡片。 */
      ++recBasisSeq;
      var hit = recBasisCache[want];
      if (hit) { renderRecBasis(hit); }
      else { card.hidden = true; }
      return;
    }

    var seq = ++recBasisSeq;
    card.hidden = true;
    $('recBasisInfo').innerHTML = '';
    $('recBasisLegend').textContent = '';
    $('recBasisImg').hidden = true;

    /* 同一檔正在路上就不再發一次。
       為什麼會重複：analyze() 送出前先查一次（上游掛掉時也要看得到依據），
       request 回來後 applyAnalyzeData 又查一次。兩次幾乎同時發生，
       第一次還沒回來，所以上面那個「查過了」的快取還不會命中。
       不是靠時間差，是靠「這一檔有請求在跑」這個明確狀態。 */
    if (recBasisInflight[want]) return;
    recBasisInflight[want] = true;

    api('/api/tracker?symbol=' + encodeURIComponent(want) + '&preview=1&limit=1')
      .then(function (res) {
        recBasisInflight[want] = false;
        // 使用者可能已經換到別檔了，舊回應必須丟掉
        if (seq !== recBasisSeq) return;
        var rows = (res && res.records) || [];
        var rec = rows.length ? rows[0] : null;
        /* 後端已按代碼精確過濾，這裡只再確認一次大小寫。
           不符就當作「沒被推介過」——寫進快取，免得下次重問。 */
        if (rec && String(rec.symbol || '').toUpperCase() !== want) rec = null;
        recBasisCache[want] = rec;
        if (!rec) { card.hidden = true; return; }
        renderRecBasis(rec);
      })
      .catch(function () {
        recBasisInflight[want] = false;
        if (seq !== recBasisSeq) return;
        /* 失敗**不寫快取**：這是暫時性的取不到（伺服器忙、離線），
           跟「這檔沒被推介過」是兩件事。寫進去會讓一次網路抖動
           變成整個分頁都看不到推介依據，而且沒有任何提示。 */
        card.hidden = true;   // 取不到就安靜隱藏，不要干擾主要分析頁
      });
  }

  function renderRecBasis(rec) {
    var card = $('recBasisCard');
    if (!card) return;
    card.hidden = false;

    var statusMap = {
      pending: '等待買入', holding: '持倉中', target_hit: '已止賺', stop_hit: '已止蝕',
    };
    var badge = $('recBasisBadge');
    if (badge) {
      /*
       * 這裡原本是 [`推介日 ${rec.pickDate || '—'}`] —— 一個模板字面量。
       * 前言全篇是 ES5（無 let/const/箭頭/模板），只有這一行漏掉。
       * 後果不是「這行壞掉」而是「整支 app.js 語法錯誤」：舊版 Safari
       * 與任何沒有 template literal 的引擎會在 parse 階段就拋 SyntaxError，
       * 於是所有前端功能一起消失，連錯誤訊息都只留在 console。
       * 改成字串串接即可，輸出結果完全一樣。
       */
      var bits = ['推介日 ' + (rec.pickDate || '—')];
      bits.push(statusMap[rec.status] || rec.status || '—');
      badge.textContent = bits.join('　');
    }

    // 圖例：與 Telegram 推送用同一套說法，兩邊看到的解釋要一致
    var legend = ['P 推介 ' + (rec.pickDate || '—')];
    if (rec.entry && rec.entry.date) legend.push('B 進場 ' + rec.entry.date);
    if (rec.exit && rec.exit.date) {
      legend.push('X ' + (rec.status === 'target_hit' ? '止賺' : '止蝕') + ' ' + rec.exit.date);
    }
    $('recBasisLegend').textContent = legend.join('　');

    var img = $('recBasisImg');
    img.hidden = false;
    img.alt = (rec.symbol || '') + ' K 線圖（含推介與出場標記）';
    img.src = '/api/tracker/chart.png?symbol=' + encodeURIComponent(rec.symbol) + '&t=' + Date.now();
    // 上游沒資料時不要留一個破圖圖示
    img.onerror = function () { img.hidden = true; };

    var html = [];
    (rec.reasons || []).forEach(function (p) {
      html.push('<div class="rec-basis-reason">'
        + (p.title ? '<h4>' + esc(p.title) + '</h4>' : '')
        + (p.body ? '<p>' + esc(p.body) + '</p>' : '')
        + '</div>');
    });

    var p = rec.params || {};
    var kv = [];
    function add(k, v, hint) {
      if (v == null || v === '') return;
      kv.push('<tr><th>' + esc(k) + '</th><td>' + esc(String(v))
        + (hint ? '<span class="tr-basis-hint">' + esc(hint) + '</span>' : '') + '</td></tr>');
    }
    add('盈虧比', p.rrRatio != null ? fmt(p.rrRatio, 2) : null, '潛在報酬 ÷ 風險');
    add('距買區（ATR）', p.distAtr != null ? fmt(p.distAtr, 2) : null);
    add('波動（ATR%）', p.atrPct != null ? fmt(p.atrPct, 2) + '%' : null);
    add('20 日勝率', p.winRate20 != null ? fmt(p.winRate20, 1) + '%' : null,
      p.samples ? '樣本 ' + p.samples + ' 次' : null);
    add('20 日上漲機率', p.probUp20 != null ? fmt(p.probUp20, 1) + '%' : null);
    add('獲利機率', p.probProfit != null ? fmt(p.probProfit, 1) + '%' : null);
    if (kv.length) html.push('<table class="tr-basis-params"><tbody>' + kv.join('') + '</tbody></table>');

    var bd = p.breakdown || [];
    if (bd.length) {
      html.push('<table class="tr-basis-breakdown"><tbody>' + bd.map(function (d) {
        var s = d.s == null ? '—' : fmt(d.s, 1);
        var m = d.m == null ? '' : ' / ' + fmt(d.m, 1);
        var pct = (d.s != null && d.m) ? Math.max(0, Math.min(100, (d.s / d.m) * 100)) : 0;
        return '<tr><th>' + esc(d.l || d.k || '') + '</th>'
          + '<td class="num">' + esc(s + m) + '</td>'
          + '<td class="tr-basis-bar"><span style="width:' + pct.toFixed(0) + '%"></span></td></tr>';
      }).join('') + '</tbody></table>');
    }

    var n = rec.newsAi;
    if (n && n.summary) {
      html.push('<div class="tr-basis-news">'
        + '<div class="tr-basis-news-head">推薦當時新聞 AI 摘要'
        + (n.newsCount ? '<span class="tr-basis-hint">共 ' + n.newsCount + ' 則</span>' : '')
        + '</div>'
        + '<p class="tr-basis-news-sum">' + esc(n.summary) + '</p>'
        + ((n.headlines || []).length
          ? '<ul class="tr-basis-news-list">'
            + n.headlines.slice(0, 5).map(function (h) { return '<li>' + esc(h) + '</li>'; }).join('')
            + '</ul>'
          : '')
        + '</div>');
    }

    if (!html.length) {
      html.push('<p class="tr-basis-hint">這一筆沒有存到推薦依據（可能是功能上線前的舊記錄）。</p>');
    }
    $('recBasisInfo').innerHTML = html.join('');
  }

  /* ==================== 行動建議置頂卡（2026-12） ==================== */

  /**
   * 渲染 #actionSummaryCard。
   *
   * ── 整個函式的核心原則：畫不出來就整塊隱藏 ──────────────────
   *
   * 後端在合成失敗時會給 actionPlan = null。那時**整張卡都不要畫**——
   * 不是畫一張空卡，也不是畫「暫無資料」。
   *
   * 理由：這是一張決策卡。一張寫著「暫無資料」的決策卡，
   * 讀起來像「系統覺得沒機會」，而真相是「系統算不出來」。
   * 兩者的下一步完全不同（前者別買，後者重新整理）。
   * 沒有卡片至少不會給出錯誤的暗示。
   *
   * ── 為什麼不用 innerHTML 拼整塊 ────────────────────────────
   *
   * 逐欄位 textContent 而不是一次 innerHTML：
   *   1. 不需要到處 esc()（漏一個就是 XSS 或版面壞掉）
   *   2. 使用者從後端拿到的數字可能有 null，逐欄位好處理
   *   3. 出錯時只影響一格，不會整塊消失
   *
   * @param {object} d 分析結果（含 d.actionPlan）
   */
  /*
   * 盈虧比「不適用」的原因文案（標準 S5）。
   * 與後端 rrStatus 一一對應：顯示數字卻不算，等於把「算不出來」
   * 混進「算出來很低」，兩種情況該做的事完全不同。
   */
  function rrStatusText(s) {
    if (s === 'above_target') return '現價已達目標價';
    if (s === 'below_stop') return '現價已跌破停損';
    if (s === 'stop_too_close') return '停損距離過近';
    return '缺價位資料';
  }

  function renderActionSummary(d) {
    var card = $('actionSummaryCard');
    if (!card) return;

    var a = d && d.actionPlan;
    /* 沒有計畫就整塊收起來（連 aria 一起，避免螢幕閱讀器唸出空卡） */
    if (!a || a.ok !== true || !a.actionCode) {
      card.hidden = true;
      return;
    }

    var cur = (d.meta && d.meta.currency) || '';
    var lv = a.levels || {};
    var sz = a.sizing || {};

    /* ---- 標題：圖示 + 行動名 ---- */
    $('actionIcon').textContent = a.actionIcon || '⚪';
    $('actionLabel').textContent = (a.actionLabel || '').replace(/^[^\s]+\s*/, '') || '—';
    $('actionSummary').textContent = a.oneLineSummary || '';

    /*
     * 現價與漲跌（D20261206-01）。
     *
     * ── 為什麼在這裡而不是只在報價卡 ──────────────────────
     * 390×844 首屏只看得到這一張卡，報價卡在它下面。使用者讀到
     * 「等回檔再進」的第一個疑問是「那現在多少錢」，少了這一行
     * 他必須往下捲才查得到自己在什麼價位被這樣建議。
     *
     * ── 為什麼讀 d.meta 而不是 actionPlan.levels.price ─────
     * levels.price 是分析當下的價，meta.price 是報價卡的價。
     * 兩者理論上相同，但只要有一邊缺值或延遲更新，畫面上就會
     * 出現兩個不同的現價——那比不顯示更糟。兩個數字只留一個來源：
     * 與 #qPrice / #qChange 完全同源（d.meta），不另算。
     *
     * 缺值時維持 hidden，不印「—」：那只會多一行噪音。
     */
    var pxEl = $('actionPx');
    if (pxEl) {
      var mm = d.meta || {};
      var hasPx = typeof mm.price === 'number' && isFinite(mm.price);
      if (hasPx) {
        var chgPct = (typeof mm.changePercent === 'number' && isFinite(mm.changePercent))
          ? mm.changePercent : null;
        pxEl.hidden = false;
        pxEl.innerHTML = '';
        var sp = document.createElement('span');
        sp.className = 'apx-price';
        sp.textContent = fmt(mm.price) + (mm.currency ? ' ' + mm.currency : '');
        var sc = document.createElement('span');
        sc.className = 'apx-chg ' + (chgPct == null ? 'flat' : clsOf(chgPct));
        sc.textContent = pct(chgPct);
        pxEl.appendChild(sp);
        pxEl.appendChild(sc);
      } else {
        pxEl.hidden = true;
        pxEl.textContent = '';
      }
    }

    /*
     * 卡片主色調由 actionTone 決定（pos / warn / neg / mute）。
     * 用 class 而不是 inline style：顏色定義留在 CSS，
     * 之後調整配色不必改 JS。
     */
    card.className = 'action-card is-' + (a.actionTone || 'mute');

    /* ---- 劇本標籤 ---- */
    var setup = a.setup || {};
    var setupEl = $('actionSetup');
    if (setup.code && setup.code !== 'NEUTRAL_WATCH' && setup.short) {
      setupEl.hidden = false;
      setupEl.textContent = setup.shadowed ? '型態：' + setup.short + '（已否決）' : '劇本：' + setup.short;
      setupEl.className = 'action-setup' + (setup.shadowed ? ' is-shadowed' : '');
    } else {
      setupEl.hidden = true;
    }

    /* ---- 劇本理由 ---- */
    var whyEl = $('actionWhy');
    if (setup.why) {
      whyEl.hidden = false;
      whyEl.textContent = '為什麼：' + setup.why;
    } else {
      whyEl.hidden = true;
    }

    /* ---- 否決清單 ---- */
    var vEl = $('actionVeto');
    var vetoes = a.vetoes || [];
    if (a.vetoed && vetoes.length) {
      vEl.hidden = false;
      vEl.innerHTML = vetoes.map(function (v) {
        return '<div class="av-row">'
          + '<span class="av-badge">風控否決</span>'
          + '<span class="av-why">' + esc(v.why) + '</span>'
          + '</div>';
      }).join('');
    } else {
      vEl.hidden = true;
      vEl.innerHTML = '';
    }

    /* ---- 數字格 ---- */
    /*
     * 每一格：{ k: 標籤, v: 值, hint: 補充, tone: 'good'|'warn'|'bad' }
     * 值為 null 時顯示「—」而不是空白——空白會被讀成 0。
     */
    var cells = [];

    if (lv.entryLower != null && lv.entryUpper != null) {
      cells.push({
        k: '建議進場',
        v: fmt(lv.entryLower) + ' – ' + fmt(lv.entryUpper),
        hint: cur,
      });
    }

    if (lv.stop != null) {
      cells.push({
        k: '防守停損',
        v: fmt(lv.stop),
        hint: lv.stopDistancePct != null ? '距現價 -' + fmt(lv.stopDistancePct, 1) + '%' : '',
        tone: 'bad',
      });
    }

    if (lv.target != null) {
      cells.push({
        k: '目標價',
        v: fmt(lv.target),
        hint: lv.upsidePct != null ? '距現價 +' + fmt(lv.upsidePct, 1) + '%' : '',
      });
    }

    /*
     * ── 盈虧比：現價口徑為主、買區口徑分區標示（標準 S5）──────────
     *
     * 舊版只有一個數字，而且是「回到買區上緣」算出來的。現價高於買區
     * （追高）時，那個數字會系統性偏高：VRSN 顯示 1.78，以現價算是
     * 0.20。同一張卡片上「1.78」與「現價高於買區 +6.5%」並存，使用者
     * 只會記得前者。
     *
     * 三個分支的順序是刻意的：
     *   1. 能算現價口徑 → 主數字用現價，買區值退到 hint 做分區標示
     *   2. 算不出（已達目標／已破停損／停損太近）→ 顯示「不適用」＋原因，
     *      不回頭拿買區的漂亮數字充數
     *   3. 舊版後端沒有新欄位 → 退回買區值，但把口徑寫出來
     */
    var rrStatus = lv.rrStatus || null;
    var rrZone = lv.riskRewardAtZone != null ? lv.riskRewardAtZone : lv.riskReward;
    var rrNotApplicable = !!rrStatus && rrStatus !== 'ok' && rrStatus !== 'unavailable';
    if (lv.riskRewardAtPrice != null) {
      cells.push({
        k: '盈虧比',
        v: fmt(lv.riskRewardAtPrice, 2) + ' : 1',
        /* 「現價」而不是「現價計」：1440 下這格可用寬只有 87px，
           多一個字就折行，把「1.77」單獨甩到第二行。 */
        hint: '現價' + (rrZone != null ? '｜買區 ' + fmt(rrZone, 2) : ''),
        tone: lv.riskRewardAtPrice < 1.2 ? 'warn' : 'good',
      });
    } else if (rrNotApplicable) {
      /* 不適用時只留原因：主值已經不是數字，再掛「買區 1.77」是噪音，
         而且會誘導使用者拿那個數字自我安慰。 */
      cells.push({
        k: '盈虧比',
        v: '不適用',
        hint: rrStatusText(rrStatus),
        tone: 'warn',
      });
    } else if (rrZone != null) {
      cells.push({
        k: '盈虧比',
        v: fmt(rrZone, 2) + ' : 1',
        hint: '買區口徑',
        tone: rrZone < 1.2 ? 'warn' : 'good',
      });
    }

    /*
     * 股數與金額：只有 applicable 時才顯示。
     *
     * ── 為什麼否決時顯示「不提供」而不是 0 股 ────────────────
     * 0 股的意思是「風控算過了，答案是 0」（風險預算不足）。
     * 被否決是「根本不該算」，兩者的處置不同：
     * 前者可以調高風險預算，後者只能等。
     * 都寫 0 會讓人以為「多放點錢就能買」。
     */
    if (sz.applicable === true) {
      var sharesTxt = sz.shares > 0 ? String(sz.shares) : '0';
      cells.push({
        k: '建議股數',
        v: sharesTxt,
        hint: sz.amount > 0 ? '約 ' + fmt(sz.amount, 0) + ' ' + cur : (sz.note || ''),
        tone: sz.shares > 0 ? '' : 'warn',
      });
      if (sz.positionPct != null) {
        cells.push({
          k: '部位比重',
          v: fmt(sz.positionPct, 1) + '%',
          hint: '帳戶 ' + fmt(sz.equity, 0) + (sz.equityAssumed ? '（假設）' : ''),
        });
      }
    } else {
      cells.push({
        k: '建議股數',
        v: '不提供',
        hint: sz.note || '',
        tone: 'mute',
      });
    }

    $('actionGrid').innerHTML = cells.map(function (c) {
      return '<div class="ag-cell' + (c.tone ? ' is-' + c.tone : '') + '">'
        + '<dt class="ag-k">' + esc(c.k) + '</dt>'
        + '<dd class="ag-v">' + esc(String(c.v)) + '</dd>'
        + (c.hint ? '<dd class="ag-h">' + esc(c.hint) + '</dd>' : '')
        + '</div>';
    }).join('');

    /* ---- 衝突提醒 ---- */
    var cEl = $('actionConflict');
    var pc = a.primaryConflict;
    if (pc && pc.resolution) {
      cEl.hidden = false;
      cEl.innerHTML = '<span class="ac-badge">訊號衝突</span>'
        + '<span class="ac-text">' + esc(pc.resolution) + '</span>'
        + (pc.why ? '<span class="ac-why">' + esc(pc.why) + '</span>' : '');
    } else {
      cEl.hidden = true;
      cEl.innerHTML = '';
    }

    /* ---- 揭露（caveats + 評分落差） ---- */
    var caveats = (a.caveats || []).slice();
    var cvsEl = $('actionCaveats');

    /*
     * 評分落差放在 caveats 之前，因為它解釋的是「你剛剛在下面
     * 看到的評分」，時間上更貼近使用者的疑惑。
     */
    var items = [];
    if (a.scoreConsistency && a.scoreConsistency.gap) {
      items.push({ cls: 'is-info', text: a.scoreConsistency.note });
    }

    /*
     * 主導指數共振（2026-12 新增）。
     *
     * ── 為什麼放在「揭露」而不是「數字格」 ────────────────────
     * 數字格是「這筆交易的四個數字」（進場、停損、目標、股數），
     * 格局是「同一件事的四個面向」。共振分是**另一個座標系**的資訊
     * （大盤 vs 個股），混進數字格會讓那四個數字失去一致性。
     *
     * ── 為什麼一定要寫出是哪一檔指數 ──────────────────────────
     * 「大盤 7 分」沒有意義，因為半導體該看的是 SOX 而非 ES。
     * 若只寫分數不寫來源，半導體投資人會拿標普的共振去判斷費半，
     * 那是錯的對照，而且他不會知道自己對照錯了。
     */
    var ic = d.indexConfluence;
    if (ic && ic.verdict) {
      var idxName = ic.primaryIndex || '指數';
      var line = '大盤對照：' + idxName + ' 共振 '
        + (ic.indexScore == null ? '?' : ic.indexScore)
        + '/' + (ic.indexMaxScore == null ? '?' : ic.indexMaxScore)
        + ' 分（' + (ic.verdictLabel || '') + '）';
      if (ic.tag) line += ' ' + ic.tag;
      items.push({
        cls: ic.verdict === 'block' ? 'is-warn' : 'is-info',
        text: line,
      });
    }

    for (var i = 0; i < caveats.length; i++) {
      items.push({ cls: '', text: caveats[i] });
    }

    if (items.length) {
      cvsEl.hidden = false;
      cvsEl.innerHTML = items.map(function (it) {
        return '<li class="acv' + (it.cls ? ' ' + it.cls : '') + '">' + esc(it.text) + '</li>';
      }).join('');
    } else {
      cvsEl.hidden = true;
      cvsEl.innerHTML = '';
    }

    card.hidden = false;
  }

  /* ==================== 渲染 ==================== */
  function render(d) {
    $('welcome').hidden = true;
    clearError();
    $('result').hidden = false;

    /*
     * 行動建議卡最先畫。
     *
     * 順序在這裡有語意：它是「結論」，其餘區塊是「依據」。
     * 先畫結論可以確保即使後面某個區塊拋錯，使用者仍然
     * 看得到最重要的那張卡（各區塊的錯誤是各自 catch 的，
     * 但先畫能避免「卡片還沒畫就中斷」的情況）。
     */
    renderActionSummary(d);

    var m = d.meta;
    var cur = m.currency || '';

    // --- 報價 ---
    $('qName').textContent = m.name || m.shortName || m.symbol;
    $('qSymbol').textContent = m.symbol;
    $('qMarket').textContent = m.market === 'HK' ? '港股' : '美股';
    $('qExchange').textContent = m.exchange || '';
    $('qPrice').textContent = fmt(m.price);
    $('qCurrency').textContent = cur;

    var chg = m.changePercent;
    var chgEl = $('qChange');
    chgEl.textContent = pct(chg) + (chg != null ? '  ' + (chg >= 0 ? '+' : '') + fmt(m.price - (m.previousClose || m.price)) : '');
    chgEl.className = 'price-change ' + clsOf(chg);

    $('qDayRange').textContent = fmt(m.dayLow) + ' – ' + fmt(m.dayHigh);
    $('qPrevClose').textContent = fmt(m.previousClose);

    /*
     * 行情資料日（D20261206-03）。
     *
     * ── 為什麼不是 new Date() ──────────────────────────────
     * 「資料至 12/04」講的是**行情本身**是哪一天的，不是「我什麼時候
     * 抓的」。用前端當下時間推算，週末打開頁面會顯示「資料至 12/06」
     * 而畫面上其實是 12/04 的收盤——那不是精度問題，是把舊資料
     * 標成新的。所以只認 payload 裡的交易所收盤時間。
     *
     * ── 為什麼要按交易所時區取日期 ────────────────────────
     * sessionCloseAt 是 UTC（美股收盤 21:00Z＝美東 16:00，同一天；
     * 但以本機 +08:00 解讀會變成隔天 05:00）。直接用 new Date() 取
     * getDate() 會差一天，正是上面那個錯誤的變體。這裡用交易所時區
     * 格式化；沒有時區資訊時退回 UTC 日期切片（兩者對美股／港股
     * 的收盤時間都落在同一個 UTC 日）。
     */
    (function paintAsOf() {
      var el = $('qAsOf');
      if (!el) return;
      var dq = d.dataQuality || {};
      var iso = dq.sessionCloseAt ? String(dq.sessionCloseAt) : '';
      if (!iso) { el.hidden = true; el.textContent = ''; return; }
      var ymd = null;
      try {
        if (m.timezone) {
          var parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: m.timezone, year: 'numeric', month: '2-digit', day: '2-digit'
          }).format(new Date(iso)).split('-');
          if (parts.length === 3 && parts[0] && parts[1] && parts[2]) ymd = parts;
        }
      } catch (e) { ymd = null; }
      if (!ymd) ymd = iso.slice(0, 10).split('-');
      var mm2 = parseInt(ymd[1], 10);
      var dd2 = parseInt(String(ymd[2]).slice(0, 2), 10);
      if (!isFinite(mm2) || !isFinite(dd2)) { el.hidden = true; el.textContent = ''; return; }
      el.hidden = false;
      el.textContent = '資料至 ' + mm2 + '/' + dd2;
      el.title = '行情資料日（交易所收盤）：' + ymd[0] + '-' + ymd[1] + '-' + String(ymd[2]).slice(0, 2);
    })();
    $('qVolume').textContent = fmtInt(m.volume);
    $('qAtr').textContent = fmt(d.snapshot.atr) + (d.snapshot.atrPct != null ? ' (' + d.snapshot.atrPct.toFixed(2) + '%)' : '');
    var r252 = d.levels.range252;
    $('qRange252').textContent = fmt(r252.low) + ' – ' + fmt(r252.high);
    var rsi = d.snapshot.rsi;
    $('qRsi').textContent = rsi == null ? '—' : rsi.toFixed(1) + ' (' + (rsi > 70 ? '超買' : rsi < 30 ? '超賣' : '中性') + ')';

    // --- 綜合評分 ---
    $('verdictLabel').textContent = d.verdict.label;
    $('verdictScore').textContent = d.score.toFixed(1) + ' / 100';
    $('verdictBadge').className = 'verdict ' + d.verdict.tone;
    setTimeout(function () { $('verdictFill').style.width = d.score + '%'; }, 60);

    if (d.fuzzyMatchNote) {
      var fn = $('fuzzyNote');
      fn.hidden = false;
      fn.textContent = '⚠️ ' + d.fuzzyMatchNote;
    } else {
      $('fuzzyNote').hidden = true;
    }

    // --- 買入區間 ---
    var z = d.buyZone;
    $('zoneLower').textContent = fmt(z.lower);
    $('zoneUpper').textContent = fmt(z.upper);
    $('zoneCurrency').textContent = cur;
    $('zoneBasisBadge').textContent = z.overlapCount > 1 ? z.overlapCount + ' 個技術位重合' : '單一技術位';
    $('zoneBasis').textContent = z.anchorWhy + '（' + fmt(z.anchorPrice) + '）';
    $('zoneSupporting').textContent = (z.supporting || []).join('、') || '—';
    $('zoneStop').textContent = fmt(z.stopLoss) + '（' + pct(((z.stopLoss - m.price) / m.price) * 100) + '）';
    $('zoneTarget').textContent = fmt(z.target) + '（' + pct(((z.target - m.price) / m.price) * 100) + '）';
    /* 盈虧比在買區卡片裡也走現價口徑（標準 S5）：這一列旁邊的停損／目標
       是買區價位，但使用者真正要判斷的是「現在追不追」。買區口徑退到
       title（滑過去看得到），不與現價數字並排打架。 */
    if (z.riskRewardAtPrice != null) {
      $('zoneRR').textContent = z.riskRewardAtPrice + ' : 1（現價）';
      $('zoneRR').title = '以現價計算；回到買區上緣為 '
        + (z.riskRewardAtZone != null ? z.riskRewardAtZone : z.riskReward) + ' : 1';
    } else {
      $('zoneRR').textContent = '不適用（' + rrStatusText(z.rrStatus) + '）';
      $('zoneRR').title = '買區上緣口徑為 ' + z.riskReward + ' : 1，但現價已不在可計算區間';
    }
    $('zoneHint').textContent = '策略提示：' + z.positionHint + '。以 ATR(' + fmt(z.atr) + ') 衡量波動，'
      + '若股價在區間內出現放量止跌訊號可分批進場；跌破停損 ' + fmt(z.stopLoss) + ' 應果斷減碼。';

    renderZoneVisual(d);

    // --- 機率 ---
    var p = d.probabilities;
    $('probHint').textContent = confHint(p);
    var badge = $('confidenceBadge');
    badge.textContent = confLabel(p.confidence);
    badge.className = 'badge ' + (p.confidence === 'high' ? 'high' : p.confidence === 'insufficient' || p.confidence === 'low' ? 'low' : '');

    setGauge('arcUp20', $('valUp20'), p.probUp20, 'probUp20');
    setGauge('arcProfit', $('valProfit'), p.probProfit, 'probProfit');
    $('valUp10').textContent = (p.probUp10 * 100).toFixed(1) + '%';
    $('valSamples').textContent = p.sampleSize + ' 次';
    $('valBase').textContent = p.baseRate20 != null ? (p.baseRate20 * 100).toFixed(1) + '%' : '—';
    $('valEdge').textContent = p.edge20 != null
      ? (p.edge20 >= 0 ? '+' : '') + (p.edge20 * 100).toFixed(1) + ' 個百分點'
      : '—';
    $('valEdge').className = 'zl-v ' + (p.edge20 > 0 ? 'pos' : p.edge20 < 0 ? 'neg' : '');

    // --- K 線區間預測（FP）---
    // 獨立卡片、獨立母體，與上方機率區塊無換算關係（規格 §2.4 FP-0）
    renderPred(d);

    // --- 統計可信度 + 區間位置（取代方向機率，A-31）---
    renderCredibility(d);

    // --- 技術位表 ---
    var rows = [];
    d.levels.supports.forEach(function (s, i) {
      rows.push(row('支撐 ' + (i + 1), 'role-supp', s.price, s.distancePct, s.touches));
    });
    d.levels.resistances.forEach(function (s, i) {
      rows.push(row('壓力 ' + (i + 1), 'role-res', s.price, s.distancePct, s.touches));
    });
    $('levelsBody').innerHTML = rows.join('') || '<tr><td colspan="4" style="color:var(--text-3)">未偵測到明確的支撐壓力位</td></tr>';

    // --- 均線表 ---
    $('maBody').innerHTML = d.snapshot.mas.map(function (ma) {
      var dist = ((ma.value - m.price) / m.price) * 100;
      var above = m.price >= ma.value;
      return '<tr>'
        + '<td><span class="role-pill role-ma">' + ma.label + '</span></td>'
        + '<td class="num">' + fmt(ma.value) + '</td>'
        + '<td class="num ' + (dist > 0 ? 'v-neg' : 'v-pos') + '">' + pct(dist) + '</td>'
        + '<td class="num">' + (ma.slopePct >= 0 ? '▲' : '▼') + ' ' + ma.slopePct.toFixed(2) + '%</td>'
        + '<td>' + (above ? '<span class="v-pos">現價在上</span>' : '<span class="v-neg">現價在下</span>') + '</td>'
        + '</tr>';
    }).join('') || '<tr><td colspan="5" style="color:var(--text-3)">均線資料不足</td></tr>';

    // --- 高低點 / 斐波 ---
    renderRanges(d);
    renderFib(d);

    // --- 評分細項 ---
    $('scoreBreakdown').innerHTML = d.scoreBreakdown.map(function (b) {
      var r = (b.score / b.max) * 100;
      return '<div class="bd-row">'
        + '<span class="bd-label">' + esc(b.label) + '</span>'
        + '<span class="bd-track"><span class="bd-fill" style="width:' + r.toFixed(1) + '%"></span></span>'
        + '<span class="bd-val">' + b.score.toFixed(1) + '</span>'
        + '</div>'
        + '<div class="bd-note">' + esc(b.note) + '</div>';
    }).join('');

    // --- 判斷依據 ---
    $('rationale').innerHTML = d.rationale.map(function (r) {
      return '<div class="rat-item"><h3>' + esc(r.title) + '</h3><p>' + esc(r.body) + '</p></div>';
    }).join('');

    // --- 回測 ---
    renderBacktest(d);

    // --- 進階技術分析四模組 ---
    renderAdvanced(d);

    /* --- 新聞與 AI 分析（獨立模組，載入失敗不影響本頁其他區塊）---
       為什麼延到這裡才觸發：這段請求要抓新聞（4 個來源並行）再跑 AI，
       正常 1–7 秒，比行情慢得多。若在 render 開頭就發，使用者會看到
       「整頁都好了但新聞區一直在轉」。放在最後讓主要畫面先出來。

       ── 但「最後」還不夠（D20261208-02）────────────────────────
       使用者停在決策／技術分頁時，新聞區根本不在畫面上，這個請求
       純粹是替一個看不到的區塊付 1.7–10.5 秒與一份伺服器成本。
       所以這裡只登記「這檔要載」，真正發送交給：
         · 當前分頁就是 news（analyze 當下就載）
         · 或 activateTab 第一次切到 news（見 loadPendingNews） */
    pendingNewsSymbol = m.symbol;
    pendingNewsName = m.name || m.shortName || null;
    // 換股就重置「已載」狀態，否則下一檔會被上一檔擋掉
    if (newsLoadedSymbol && String(newsLoadedSymbol).toUpperCase() !== String(m.symbol).toUpperCase()) {
      newsLoadedSymbol = null;
    }
    if (activeSubTab === 'news') loadPendingNews();

    /* --- 個股財報（原在宏觀模塊，已移至個股模塊）---
       與新聞區同理由此觸發：SEC EDGAR 抓取＋XBRL 解析通常 1–3 秒，
       比行情慢。放最後讓主要分析結果先出來；失敗也只影響本卡片。 */
    if (window.StockFin) {
      window.StockFin.bind();
      window.StockFin.onStock(m.symbol);
    }

    // --- 頁腳 ---
    var upDate = new Date(d.dataUpdatedAt);
    $('fUpdated').textContent = upDate.toLocaleString('zh-TW', { hour12: false })
      + '（' + timeAgo(d.dataUpdatedAt) + '）';
    $('fSource').textContent = d.dataSource;
    $('fDelay').textContent = delayHint(m);
    $('notifyStatus').textContent = '通知將包含：' + (m.shortName || m.symbol) + ' 現價、漲跌幅、建議買入區間與 20 日上漲機率，以及最新相關新聞連結。';

    // --- 圖表 ---
    state.hoverIndex = null;
    drawChart();
  }

  function row(label, cls, price, distPct, touches) {
    return '<tr>'
      + '<td><span class="role-pill ' + cls + '">' + label + '</span></td>'
      + '<td class="num">' + fmt(price) + '</td>'
      + '<td class="num ' + (distPct >= 0 ? 'v-pos' : 'v-neg') + '">' + pct(distPct) + '</td>'
      + '<td class="num">' + touches + '</td>'
      + '</tr>';
  }

  function confLabel(c) {
    return { high: '高信心（樣本充足）', medium: '中信心', low: '低信心（樣本偏少）', insufficient: '樣本不足（僅技術推估）' }[c] || '—';
  }

  function confHint(p) {
    if (p.confidence === 'insufficient') {
      return '⚠️ 歷史樣本僅 ' + p.sampleSize + ' 次，機率主要由技術面推估，參考價值有限，請搭配其他資訊判斷。';
    }
    var s = '以近兩年日線回溯，股價進入建議區間共 ' + p.sampleSize + ' 次樣本';
    if (p.baseRate20 != null) {
      s += '；同期「任意時點進場」的 20 日上漲基準機率為 ' + (p.baseRate20 * 100).toFixed(1) + '%，本區間相對優勢 '
        + (p.edge20 >= 0 ? '＋' : '－') + Math.abs(p.edge20 * 100).toFixed(1) + ' 個百分點。';
    } else { s += '。'; }
    if (p.edge20 != null && p.edge20 < 0) s += ' 相對優勢為負，代表此區間的歷史表現未優於隨機進場，建議縮小部位或等待更佳價位。';
    else if (p.edge20 != null && p.edge20 > 0.03) s += ' 相對優勢明顯，屬統計上較有利的進場區。';
    return s;
  }

  function setGauge(arcId, valEl, value, key) {
    var arc = $(arcId);
    var c = 2 * Math.PI * 50;
    arc.style.strokeDasharray = c;
    var off = c * (1 - Math.max(0, Math.min(1, value)));
    setTimeout(function () {
      arc.style.strokeDashoffset = off;
      arc.setAttribute('class', 'gauge-arc ' + (value >= 0.6 ? 'good' : value >= 0.45 ? 'mid' : 'poor'));
    }, 60);
    animateNumber(valEl, value * 100, '%');
  }

  function animateNumber(el, target, suffix) {
    var start = 0, dur = 800, t0 = performance.now();
    function step(t) {
      var k = Math.min(1, (t - t0) / dur);
      var e = 1 - Math.pow(1 - k, 3);
      el.textContent = (start + (target - start) * e).toFixed(1) + suffix;
      if (k < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  /** 買入區間視覺化：以 52 週高低為座標軸 */
  function renderZoneVisual(d) {
    var m = d.meta, z = d.buyZone;
    var lo = d.levels.range252.low, hi = d.levels.range252.high;
    if (lo == null || hi == null || hi <= lo) { $('zoneVisual').innerHTML = ''; return; }
    var pad = (hi - lo) * 0.06;
    var min = lo - pad, max = hi + pad;
    var pos = function (v) { return Math.max(0, Math.min(100, ((v - min) / (max - min)) * 100)); };
    var l = pos(z.lower), u = pos(z.upper), now = pos(m.price), st = pos(z.stopLoss), tg = pos(z.target);
    var html = '<div class="track"></div>'
      + '<div class="band" style="left:' + l + '%;width:' + Math.max(2, u - l) + '%"></div>'
      + '<div class="marker m-now" style="left:' + now + '%"></div>'
      + '<div class="marker-label" style="left:' + now + '%">現價 ' + fmt(m.price) + '</div>'
      + '<div class="marker m-stop" style="left:' + st + '%"></div>'
      + '<div class="marker m-target" style="left:' + tg + '%"></div>';
    $('zoneVisual').innerHTML = html;
  }

  /**
   * 渲染 K 線區間預測卡片（FP，路徑 A）
   *
   * 三個狀態必須明確區分，不可混為一談（否則使用者會把
   * 「今天沒有預測」誤讀成「預測結果是 0」）：
   *   ok / partial  → 顯示區間
   *   adj_unavailable / insufficient / unavailable → 顯示原因，不給任何數值
   *
   * 設計約束（規格 §2.3 / §8.4）：
   *   - 絕不使用 COLORS.zone 藍，避免與「建議買入區間」混淆
   *   - 絕不用紅綠承載方向或機率（本卡片不輸出方向）
   *   - 不確定性說明為必要元素，不可隱藏
   */
  function renderPred(d) {
    var p = d.pred;
    var card = $('predCard');
    if (!p) { card.hidden = true; return; }
    card.hidden = false;

    var badge = $('predBadge');
    var noBody = $('predBody');
    var noBox = $('predUnavailable');
    var cur = d.meta.currency || '';

    var OK = p.status === 'ok' || p.status === 'partial';

    if (!OK) {
      noBody.hidden = true;
      noBox.hidden = false;
      var titles = {
        adj_unavailable: '此標的無法提供可靠預測',
        insufficient: '資料不足，無法產生預測',
        unavailable: '暫時無法取得預測資料',
        error: '預測模組發生異常',
      };
      $('predUnavailableTitle').textContent = titles[p.status] || '無法產生預測';
      $('predUnavailableReason').textContent = p.reason || '';
      badge.textContent = '未提供';
      badge.className = 'badge badge-neutral';
      return;
    }

    noBox.hidden = true;
    noBody.hidden = false;

    var base = p.price != null ? p.price : d.meta.price;
    $('predBase').textContent = fmt(base) + ' ' + cur;

    // --- 各週期區間 ---
    // 長條的比例尺：取所有週期的最寬區間，讓三個週期可互相比較寬窄。
    // 這比「每個週期各自滿版」更能傳達「越遠越不確定」的直覺。
    var hs = [5, 10, 20].filter(function (h) { return p.horizons[h] && p.horizons[h].status === 'ok'; });
    var maxSpread = 0;
    hs.forEach(function (h) {
      var o = p.horizons[h];
      if (o.q10 != null && o.q90 != null) maxSpread = Math.max(maxSpread, (o.q90 - o.q10) / base);
    });

    var labels = { 5: '5 日', 10: '10 日', 20: '20 日' };
    var html = '';

    hs.forEach(function (h) {
      var o = p.horizons[h];
      var lo = o.q10, hi = o.q90, mid = o.q50;

      // 位置：以 [最寬區間] 為畫布，今日收盤置中對齊，
      // 這樣「上偏」與「下偏」可直接由視覺判斷，無須讀數字
      var spread = maxSpread > 0 ? maxSpread : 0.01;
      var half = spread / 2;
      // 相對現價的偏移比例（-1..1），再映射到 0..100%
      var toPct = function (v) {
        var rel = (v - base) / base;
        return Math.max(0, Math.min(100, 50 + (rel / half) * 50));
      };
      var l = toPct(lo), u = toPct(hi), md = toPct(mid);

      var dLo = ((lo - base) / base) * 100;
      var dHi = ((hi - base) / base) * 100;

      html += '<div class="pred-row">'
        + '<span class="pred-h">' + labels[h] + '</span>'
        + '<div class="pred-bar">'
        + '<div class="pred-span" style="left:' + l + '%;width:' + Math.max(1.5, u - l) + '%"></div>'
        + '<div class="pred-median" style="left:' + md + '%"></div>'
        + '<div class="pred-base-tick" style="left:50%"></div>'
        + '</div>'
        + '<span class="pred-vals">' + fmt(lo) + '<span class="pred-sep">–</span>' + fmt(hi)
        + '<span class="pred-delta">' + (dLo >= 0 ? '+' : '') + dLo.toFixed(1) + '% / '
        + (dHi >= 0 ? '+' : '') + dHi.toFixed(1) + '%</span></span>'
        + '</div>';
    });

    $('predRows').innerHTML = html || '<p class="pred-unavailable-reason">無可用的週期資料</p>';

    // --- 中繼資訊 ---
    $('predAsOf').textContent = p.asOf || '—';
    var adjText = { 'yahoo-adjclose': '已復權（Yahoo adjclose）', 'qfq-native': '已復權（前復權原始資料）' };
    $('predAdj').textContent = adjText[p.adj] || '未復權';
    $('predQuality').textContent = ({ high: '良好', medium: '普通', low: '偏低' })[p.quality] || '—';

    // PICP：只在回測確實執行過時顯示，避免暗示未驗證的模型也「有校準」
    var picpEl = $('predPicp');
    if (p.backtest && p.backtest.status === 'ok' && p.backtest.horizons) {
      var parts = [];
      [5, 10, 20].forEach(function (h) {
        var b = p.backtest.horizons[h];
        if (b && b.status === 'ok' && b.picp != null) parts.push('h' + h + ' ' + (b.picp * 100).toFixed(1) + '%');
      });
      picpEl.textContent = parts.length ? parts.join('、') : '—';
      // 未通過門檻時必須在徽章上明示，不能只顯示好看的數字
      if (p.backtest.pass === false) {
        badge.textContent = '區間偏窄或偏寬';
        badge.className = 'badge low';
      } else {
        badge.textContent = '80% 區間';
        badge.className = 'badge badge-neutral';
      }
    } else {
      picpEl.textContent = '未執行';
      badge.textContent = '80% 區間';
      badge.className = 'badge badge-neutral';
    }

    $('predNote').textContent = '⚠️ ' + (p.note || '此為歷史分位數推估的價格區間，非價格預測，不構成投資建議')
      + '。區間寬度隨個股波動率不同，「較寬」代表波動較大，不代表較不準確。'
      + '本卡片與上方「建議買入區間」採用不同資料母體，數值不可互相換算。';
  }

  /**
   * 統計可信度 + 區間位置（取代「方向機率」，對應 A-31 裁決）
   *
   * 三個必須說清楚的地方，少一個就會被誤讀成投資建議：
   *   1. 可信度衡量的是「區間估計品質」，不是「會不會漲」
   *   2. 位置描述（重心偏上／對稱／偏下）是幾何量，不是機率
   *   3. 未通過驗收門檻時必須明說，不能只挑好看的數字顯示
   */
  function renderCredibility(d) {
    var card = $('credCard');
    if (!card) return;
    var c = d.predCredibility;
    if (!c) { card.hidden = true; return; }
    card.hidden = false;

    var badge = $('credBadge');
    var body = $('credBody');
    var empty = $('credUnavailable');

    if (!c.available) {
      body.hidden = true;
      empty.hidden = false;
      $('credUnavailableReason').textContent = c.reason || '此標的的區間預測不可用，因此無法評估可信度。';
      badge.textContent = '未提供';
      badge.className = 'badge badge-neutral';
      return;
    }

    empty.hidden = true;
    body.hidden = false;

    // --- 分數環 ---
    var score = c.score == null ? 0 : c.score;
    var ring = $('credRing');
    var C = 2 * Math.PI * 42;
    if (ring) {
      ring.style.strokeDasharray = C;
      ring.setAttribute('class', 'cred-ring grade-' + (c.grade || 'unknown'));
      // 先設滿再延遲歸位，讓填色有動畫（避免一進場就是終值）
      ring.style.strokeDashoffset = C;
      setTimeout(function () { ring.style.strokeDashoffset = C * (1 - score / 100); }, 60);
    }
    var scoreEl = $('credScore');
    if (scoreEl) scoreEl.textContent = score == null ? '—' : String(score);
    var labelEl = $('credLabel');
    if (labelEl) {
      labelEl.textContent = c.label || '—';
      labelEl.className = 'cred-label grade-' + (c.grade || 'unknown');
    }
    badge.textContent = c.backtestPass === false ? '區間未達驗收門檻' : (c.grade === 'high' ? '可信度高' : c.grade === 'medium' ? '可信度中等' : '可信度偏低');
    badge.className = 'badge ' + (c.backtestPass === false ? 'low' : c.grade === 'high' ? 'high' : c.grade === 'medium' ? 'badge-neutral' : 'low');

    // --- 三個組成 ---
    var comps = c.components || [];
    $('credComponents').innerHTML = comps.map(function (p) {
      var v = p.score == null ? null : p.score;
      var w = Math.round((p.weight || 0) * 100);
      var cls = v == null ? 'na' : v >= 75 ? 'good' : v >= 55 ? 'mid' : 'poor';
      return '<div class="cred-comp">'
        + '<div class="cc-head">'
        + '<span class="cc-name">' + esc(p.label) + '</span>'
        + '<span class="cc-w">權重 ' + w + '%</span>'
        + '<span class="cc-val ' + cls + '">' + (v == null ? '不適用' : v) + '</span>'
        + '</div>'
        + '<div class="cc-track"><span class="cc-fill ' + cls + '" style="width:' + (v == null ? 0 : v) + '%"></span></div>'
        + '<div class="cc-note">' + esc(p.note || '') + '</div>'
        + '</div>';
    }).join('');

    // --- 位置描述（不是方向預測）---
    var pos = c.position || {};
    var posBox = $('credPosition');
    if (pos.available) {
      var keyCls = pos.key === 'upper' ? 'pos-up' : pos.key === 'lower' ? 'pos-down' : 'pos-flat';
      var rowsHtml = '';
      [5, 10, 20].forEach(function (h) {
        var o = pos.detail && pos.detail[h];
        if (!o) return;
        rowsHtml += '<div class="cp-row">'
          + '<span class="cp-h">' + h + ' 日</span>'
          + '<span class="cp-bar">'
          + '<span class="cp-zone" style="left:' + (50 - o.shareAbove * 50) + '%;width:' + (o.shareAbove * 100) + '%"></span>'
          + '<span class="cp-tick" style="left:50%"></span>'
          + '</span>'
          + '<span class="cp-txt">' + esc(o.label) + '</span>'
          + '</div>';
      });
      posBox.innerHTML = '<div class="cp-head ' + keyCls + '">'
        + '<span class="cp-title">' + esc(pos.label || '—') + '</span>'
        + '<span class="cp-sub">' + (pos.shareAbove != null ? '區間內 ' + (pos.shareAbove * 100).toFixed(0) + '% 的價位高於現價' : '') + '</span>'
        + '</div>'
        + rowsHtml
        + '<p class="cp-warn">⚠️ ' + esc(String(pos.explain || '').replace(/\*\*/g, '')) + '</p>';
    } else {
      posBox.innerHTML = '<p class="cp-warn">區間資料不足，無法描述位置。</p>';
    }

    // --- 說明 ---
    var notes = (c.notes || []).slice();
    $('credNotes').innerHTML = notes.length
      ? notes.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('')
      : '';
    $('credNotes').hidden = notes.length === 0;
    $('credDisclaimer').textContent = '⚠️ ' + (c.disclaimer || '');
  }

  function renderRanges(d) {
    var m = d.meta;
    var defs = [
      { t: '近 20 日', r: d.levels.range20 },
      { t: '近 60 日（季度）', r: d.levels.range60 },
      { t: '近 252 日（一年）', r: d.levels.range252 },
    ];
    $('rangeGrid').innerHTML = defs.map(function (x) {
      var pos = x.r.high && x.r.low ? ((m.price - x.r.low) / (x.r.high - x.r.low)) * 100 : null;
      return '<div class="range-cell">'
        + '<h3>' + x.t + '</h3>'
        + '<div class="rr"><span>高點</span><span>' + fmt(x.r.high) + '</span></div>'
        + '<div class="rr"><span>低點</span><span>' + fmt(x.r.low) + '</span></div>'
        + '<div class="rr"><span>現價位置</span><span>' + (pos == null ? '—' : pos.toFixed(0) + '%') + '</span></div>'
        + '</div>';
    }).join('');
  }

  function layoutFibLabels() {
    var bar = $('fibBar');
    if (!bar) return;
    var barRect = bar.getBoundingClientRect();
    if (!barRect || barRect.width <= 0) return;
    var labels = bar.querySelectorAll('.fib-mark-label');
    if (!labels || labels.length < 2) return;
    var i;
    for (i = 0; i < labels.length; i++) labels[i].style.transform = '';
    var items = [];
    for (i = 0; i < labels.length; i++) {
      var r = labels[i].getBoundingClientRect();
      if (!r.width) continue;
      items.push({
        el: labels[i],
        w: r.width,
        cx: r.left + r.width / 2 - barRect.left,
        tx: r.left + r.width / 2 - barRect.left,
      });
    }
    if (items.length < 2) return;
    items.sort(function (a, b) { return a.cx - b.cx; });
    var gap = 2;
    items[0].tx = Math.max(items[0].w / 2, items[0].cx);
    for (i = 1; i < items.length; i++) {
      var minC = items[i - 1].tx + items[i - 1].w / 2 + gap + items[i].w / 2;
      if (items[i].tx < minC) items[i].tx = minC;
    }
    var last = items[items.length - 1];
    var maxRight = barRect.width - last.w / 2;
    if (last.tx > maxRight) {
      last.tx = maxRight;
      for (i = items.length - 2; i >= 0; i--) {
        var maxC = items[i + 1].tx - items[i + 1].w / 2 - gap - items[i].w / 2;
        if (items[i].tx > maxC) items[i].tx = maxC;
      }
      if (items[0].tx < items[0].w / 2) {
        items[0].tx = items[0].w / 2;
        for (i = 1; i < items.length; i++) {
          var minC2 = items[i - 1].tx + items[i - 1].w / 2 + gap + items[i].w / 2;
          if (items[i].tx < minC2) items[i].tx = minC2;
        }
      }
    }
    for (i = 0; i < items.length; i++) {
      var dx = Math.round((items[i].tx - items[i].cx) * 10) / 10;
      if (Math.abs(dx) >= 0.5) {
        items[i].el.style.transform = 'translateX(calc(-50% + ' + dx + 'px))';
      }
    }
  }

  function renderFib(d) {
    var fib = d.levels.fib;
    var bar = $('fibBar'), list = $('fibList');
    if (!fib) { bar.innerHTML = ''; list.innerHTML = '<p style="color:var(--text-3);font-size:13px">無足夠區間計算回撤位</p>'; return; }
    var m = d.meta, z = d.buyZone;
    var hi = fib.high, lo = fib.low;
    var posPct = function (p) { return ((hi - p) / (hi - lo)) * 100; };

    // 加上現價與買入區間標記
    var marks = fib.levels.map(function (l) {
      var inZone = l.price >= z.lower * 0.995 && l.price <= z.upper * 1.005;
      return '<div class="fib-mark' + (inZone ? ' strong' : '') + '" style="left:' + posPct(l.price).toFixed(2) + '%">'
        + '<span class="fib-mark-label">' + l.label.split(' ')[0] + '</span></div>';
    }).join('');

    bar.innerHTML = marks
      + '<div class="fib-mark strong" style="left:' + posPct(m.price).toFixed(2) + '%;background:#101828;width:2px"><span class="fib-mark-label" style="color:#101828;font-weight:700">現價</span></div>';
    layoutFibLabels();

    list.innerHTML = fib.levels.map(function (l) {
      var dist = ((l.price - m.price) / m.price) * 100;
      var inZone = l.price >= z.lower * 0.995 && l.price <= z.upper * 1.005;
      return '<div class="fib-item' + (inZone ? ' zone-hit' : '') + '">'
        + '<span class="fl">' + esc(l.label) + (inZone ? ' ★買區' : '') + '</span>'
        + '<span class="fp">' + fmt(l.price) + '</span>'
        + '<span class="fl">' + pct(dist) + '</span>'
        + '</div>';
    }).join('');
  }

  function renderBacktest(d) {
    var h10 = d.backtest.horizons[10] || {}, h20 = d.backtest.horizons[20] || {};
    var bt = d.backtest;
    $('btBadge').textContent = bt.samples + ' 次進場樣本';

    if (!bt.samples) {
      $('btGrid').innerHTML = '<p style="color:var(--text-3);font-size:13px">過去兩年內股價未曾進入此區間，無法回測；建議將此區間視為前瞻性參考，並搭配即時訊號確認。</p>';
      $('btBody').innerHTML = '';
      return;
    }

    var cells = [
      { k: '20 日勝率', v: h20.winRate != null ? (h20.winRate * 100).toFixed(1) + '%' : '—', sub: '樣本 ' + (h20.n || 0) + ' 次' },
      { k: '20 日平均報酬', v: h20.avgReturn != null ? pct(h20.avgReturn, 2) : '—', sub: '中位數 ' + (h20.medianReturn != null ? pct(h20.medianReturn, 2) : '—') },
      { k: '平均獲利 / 虧損', v: (h20.avgWin != null ? '+' + h20.avgWin.toFixed(2) : '—') + ' / ' + (h20.avgLoss != null ? h20.avgLoss.toFixed(2) : '—'), sub: '賠率 ' + (h20.payoffRatio != null ? h20.payoffRatio.toFixed(2) : '—') },
      { k: '獲利因子', v: h20.profitFactor != null ? h20.profitFactor.toFixed(2) : '—', sub: '>1 代表期望為正' },
      { k: '平均最大浮盈', v: h20.avgMFE != null ? pct(h20.avgMFE, 2) : '—', sub: '20 日內最佳時機' },
      { k: '平均最大浮虧', v: h20.avgMAE != null ? h20.avgMAE.toFixed(2) + '%' : '—', sub: '承受的最大回撤' },
      { k: '10 日勝率', v: h10.winRate != null ? (h10.winRate * 100).toFixed(1) + '%' : '—', sub: '樣本 ' + (h10.n || 0) + ' 次' },
      { k: '相對基準優勢', v: h20.edge != null ? (h20.edge >= 0 ? '+' : '') + (h20.edge * 100).toFixed(1) + 'pt' : '—', sub: '優於隨機進場幅度' },
    ];
    $('btGrid').innerHTML = cells.map(function (c) {
      return '<div class="bt-cell"><span class="bk">' + c.k + '</span>'
        + '<span class="bv">' + c.v + '</span><span class="bsub">' + c.sub + '</span></div>';
    }).join('');

    var t = d.series.daily;
    $('btBody').innerHTML = bt.recentTriggers.slice().reverse().map(function (x) {
      var dt = new Date(x.time);
      return '<tr>'
        + '<td>' + dt.toLocaleDateString('zh-TW') + '</td>'
        + '<td class="num">' + fmt(x.entry) + '</td>'
        + '<td class="num ' + (x.r10 > 0 ? 'v-pos' : x.r10 < 0 ? 'v-neg' : '') + '">' + (x.r10 != null ? pct(x.r10, 2) : '—') + '</td>'
        + '<td class="num ' + (x.r20 > 0 ? 'v-pos' : x.r20 < 0 ? 'v-neg' : '') + '">' + (x.r20 != null ? pct(x.r20, 2) : '—') + '</td>'
        + '</tr>';
    }).join('');
  }

  /* ============================================================
     進階技術分析四模組
     ------------------------------------------------------------
     後端已把每個模組整理成固定結構，前端只負責呈現：
       { key, title, subtitle, available, dimension{title,points[]},
         entry[], stop[], platforms[{name,note}], data }
     每個 entry / stop 都帶 status 與 statusText，用顏色與排序
     讓使用者一眼看出哪個信號已觸發。
     ============================================================ */

  var ADV_STATUS = {
    triggered: { text: '已觸發', cls: 'adv-on' },
    near: { text: '接近', cls: 'adv-near' },
    'not-met': { text: '未達', cls: 'adv-off' },
    invalid: { text: '已失效', cls: 'adv-bad' },
    unknown: { text: '無法判定', cls: 'adv-na' },
  };

  function renderAdvanced(d) {
    var box = $('advModules');
    var at = d.advancedTools;
    if (!at || !at.modules || !at.modules.length) {
      box.innerHTML = '<p class="adv-empty">此標的暫無進階分析資料。</p>';
      $('advBadge').textContent = '—';
      return;
    }

    $('advBadge').textContent = at.availableCount + ' / ' + at.totalCount + ' 模組可用';

    box.innerHTML = at.modules.map(function (mod) {
      return renderAdvModule(mod);
    }).join('');
  }

  function renderAdvModule(mod) {
    var head = '<header class="adv-mhead">'
      + '<div class="adv-mtitle">'
      + '<h3>' + esc(mod.title) + '</h3>'
      + '<span class="adv-msub">' + esc(mod.subtitle) + '</span>'
      + '</div>'
      + (mod.available
        ? ''
        : '<span class="adv-flag adv-flag-na">資料不可用</span>')
      + '</header>';

    // 資料缺失：明確提示原因與替代方案，不顯示空殼
    if (!mod.available) {
      // 三種不可用要講清楚差別，否則使用者會一直重整一個永遠不會好的模組：
      //   blocked   → 上游拒絕（環境限制），重試無用，直接導向替代平台
      //   transient → 限流／連線，稍後重整即可
      //   其餘       → 此標的本来就没有（如港股無期權市場）
      var flag = mod.blocked
        ? '<span class="adv-flag adv-flag-na">環境無法取得</span>'
        : mod.transient
          ? '<span class="adv-flag adv-flag-warn">暫時無法取得</span>'
          : '<span class="adv-flag adv-flag-na">資料不可用</span>';
      var reasonCls = mod.blocked ? '' : mod.transient ? ' adv-na-transient' : '';
      return '<article class="adv-mod adv-mod-na" data-key="' + esc(mod.key) + '">'
        + '<header class="adv-mhead">'
        + '<div class="adv-mtitle">'
        + '<h3>' + esc(mod.title) + '</h3>'
        + '<span class="adv-msub">' + esc(mod.subtitle) + '</span>'
        + '</div>' + flag
        + '</header>'
        + '<div class="adv-na-box">'
        + '<p class="adv-na-reason' + reasonCls + '">'
        + esc(mod.reason || '此模組目前無法計算。') + '</p>'
        + (mod.hint ? '<p class="adv-na-hint">' + esc(mod.hint) + '</p>' : '')
        + renderAdvDimension(mod.dimension)
        + renderAdvPlatforms(mod.platforms)
        + '</div>'
        + '</article>';
    }

    var proxyWarn = mod.proxy
      ? '<div class="adv-proxy">⚠️ 代理指標：' + esc(mod.proxyReason || '此數值非真實 GEX。') + '</div>'
      : '';

    return '<article class="adv-mod" data-key="' + esc(mod.key) + '">'
      + head
      + proxyWarn
      + renderAdvDataStrip(mod)
      + renderAdvDimension(mod.dimension)
      + renderAdvSignals('最佳進場（下注）信號', 'entry', mod.entry)
      + renderAdvSignals('止損 / 失效信號', 'stop', mod.stop)
      + renderAdvPlatforms(mod.platforms)
      + '</article>';
  }

  /** 各模組的關鍵數字摘要（有 data 才顯示） */
  function renderAdvDataStrip(mod) {
    var dt = mod.data || {};
    var items = [];

    if (mod.key === 'vrvp') {
      items.push(['POC', fmt(dt.poc)]);
      items.push(['VAH', fmt(dt.vah)]);
      items.push(['VAL', fmt(dt.val)]);
      items.push(['重貨區', (dt.heavyZones || []).length + ' 個']);
    } else if (mod.key === 'avwap') {
      var prim = null;
      (dt.series || []).forEach(function (s) { if (s.isPrimary) prim = s; });
      if (!prim && (dt.series || []).length) prim = dt.series[0];
      if (prim) {
        items.push(['主錨點', (prim.anchor && prim.anchor.label) || '—']);
        items.push(['AVWAP', fmt(prim.vwap)]);
        items.push(['距離', pct(prim.distPct)]);
        items.push(['事件後', pct(prim.gainSince)]);
      }
    } else if (mod.key === 'fvg') {
      items.push(['未回補', dt.activeCount == null ? '—' : dt.activeCount + ' 個']);
      items.push(['已回補', dt.filledCount == null ? '—' : dt.filledCount + ' 個']);
      if (dt.nearest) {
        items.push(['最近缺口', fmt(dt.nearest.lower) + ' – ' + fmt(dt.nearest.upper)]);
        items.push(['回補率', Math.round((dt.nearest.fillRatio || 0) * 100) + '%']);
      } else {
        items.push(['最近缺口', '無']);
        items.push(['回補率', '—']);
      }
    } else if (mod.key === 'gex') {
      items.push(['Put Wall', fmt(dt.putWall)]);
      items.push(['Call Wall', fmt(dt.callWall)]);
      items.push(['Zero Gamma', dt.zeroGamma == null ? '—' : fmt(dt.zeroGamma)]);
      items.push(['P/C 比', dt.pcr == null ? '—' : dt.pcr.toFixed(2)]);
    }

    if (!items.length) return '';

    return '<div class="adv-strip">' + items.map(function (it) {
      return '<div class="adv-strip-item"><span class="adv-sk">' + esc(it[0]) + '</span>'
        + '<span class="adv-sv">' + esc(it[1]) + '</span></div>';
    }).join('') + '</div>';
  }

  function renderAdvDimension(dim) {
    if (!dim || !dim.points || !dim.points.length) return '';
    return '<div class="adv-block">'
      + '<h4 class="adv-bh">觀察維度</h4>'
      + '<p class="adv-bsub">' + esc(dim.title || '') + '</p>'
      + '<ul class="adv-points">' + dim.points.map(function (p) {
        return '<li>' + esc(p) + '</li>';
      }).join('') + '</ul>'
      + '</div>';
  }

  function renderAdvSignals(title, kind, list) {
    if (!list || !list.length) {
      return '<div class="adv-block">'
        + '<h4 class="adv-bh ' + (kind === 'entry' ? 'bh-entry' : 'bh-stop') + '">' + esc(title) + '</h4>'
        + '<p class="adv-none">此模組目前無可用信號。</p>'
        + '</div>';
    }

    // 已觸發 / 接近 的排前面，方便快速掃讀
    var order = { triggered: 0, near: 1, unknown: 2, 'not-met': 3, invalid: 4 };
    var sorted = list.slice().sort(function (a, b) {
      return (order[a.status] == null ? 9 : order[a.status]) - (order[b.status] == null ? 9 : order[b.status]);
    });

    return '<div class="adv-block">'
      + '<h4 class="adv-bh ' + (kind === 'entry' ? 'bh-entry' : 'bh-stop') + '">' + esc(title) + '</h4>'
      + '<div class="adv-sigs">' + sorted.map(function (s) {
        var st = ADV_STATUS[s.status] || ADV_STATUS.unknown;
        return '<div class="adv-sig ' + st.cls + '">'
          + '<div class="adv-sig-top">'
          + '<span class="adv-sig-label">' + esc(s.label) + '</span>'
          + '<span class="adv-pill ' + st.cls + '">' + st.text + '</span>'
          + '</div>'
          + (s.statusText ? '<p class="adv-sig-state">' + esc(s.statusText) + '</p>' : '')
          + (s.detail ? '<p class="adv-sig-detail">' + esc(s.detail) + '</p>' : '')
          + '</div>';
      }).join('') + '</div>'
      + '</div>';
  }

  function renderAdvPlatforms(plats) {
    if (!plats || !plats.length) return '';
    return '<div class="adv-block adv-block-plat">'
      + '<h4 class="adv-bh">常見支援平台</h4>'
      + '<div class="adv-plats">' + plats.map(function (p) {
        return '<span class="adv-plat" title="' + esc(p.note || '') + '">'
          + esc(p.name) + '</span>';
      }).join('') + '</div>'
      + '</div>';
  }

  function timeAgo(ts) {
    var s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return s + ' 秒前';
    if (s < 3600) return Math.floor(s / 60) + ' 分鐘前';
    return Math.floor(s / 3600) + ' 小時前';
  }

  function delayHint(m) {
    var tz = m.timezone || '';
    if (m.market === 'HK') return '香港交易所延遲報價（約 15 分鐘），時區 ' + (tz || 'Asia/Hong_Kong');
    return '美股延遲報價，時區 ' + (tz || 'America/New_York');
  }

  /* ==================== Canvas K 線圖 ==================== */
  var COLORS = {
    up: '#d92b2b', down: '#0f9d58',
    ma5: '#e8a33d', ma10: '#7c5cff', ma20: '#1d4ed8', ma60: '#0f9d58', ma120: '#94a3b8',
    boll: '#a855f7', grid: '#eef1f5', axis: '#98a2b3', text: '#475467',
    zone: 'rgba(29,78,216,.14)', zoneEdge: '#1d4ed8',
    support: '#0f9d58', resistance: '#d92b2b', vol: 'rgba(29,78,216,.35)',
    // 籌碼分佈（成交量分佈）：用藍色系，與支撐壓力的紅綠語義區隔，避免誤讀
    vpBar: 'rgba(29,78,216,.16)',
    vpBarVA: 'rgba(29,78,216,.30)',
    vpBarPOC: 'rgba(217,43,43,.55)',
    poc: '#d92b2b', vah: '#1d4ed8', val: '#64748b',
    /**
     * 五級視覺層級（規格書 B1）。
     * 刻意不再用顏色承載「這是什麼線」——顏色已語義飽和（up/resistance
     * 同為 #d92b2b，down/support 同為 #0f9d58）。層級改由線寬與線型區分，
     * 顏色只保留少量輔助辨識。
     */
    l0: '#101828',   // 現價：中性近黑，不與漲跌紅綠衝突
    l1: '#1d4ed8',   // 決策線：藍（進場上下緣、止損）
    l1t: '#7c3aed',  // 目標線：紫，與決策線區隔
    l2: '#64748b',   // 結構線：石板灰
    l3: '#94a3b8',   // 參考線：淡灰
    // FVG：看漲用紅（偏多）、看跌用綠（偏空），符合紅漲綠跌慣例
    // 透明度調高到 .18：.13 在白底上幾乎看不出來（實測取樣 alpha 只有 10 幾），
    // 但又不至於濃到蓋住 K 線實體。
    fvgBull: 'rgba(217,43,43,.18)', fvgBullEdge: 'rgba(217,43,43,.65)',
    fvgBear: 'rgba(15,157,88,.18)', fvgBearEdge: 'rgba(15,157,88,.65)',
    /**
     * 四工具圖層（邏輯在 /lib/cm-tools.js，顏色留在這裡）。
     *
     * ── 斐波那契 ────────────────────────────────────────────
     * 用石板灰而非紅綠：Fib 階數本身不帶方向。同一條 0.618
     * 在回檔波段是支撐、在反彈波段是壓力，用紅或綠都會把
     * 「這個價位是什麼」講成「這個價位偏多/偏空」，那是錯的。
     * 方向交給左側的標籤文字（支撐/壓力）表達。
     * 0.5 與 0.618 加重（決策最常引用的兩階）。
     */
    fib: '#94a3b8', fibEmph: '#101828',
    /**
     * 平行通道：深藍。刻意與布林的紫（#a855f7）區隔——
     * 兩者都是「帶狀」，同時開啟時必須一眼分得出哪條是誰。
     * 通道是「峰連線外推」，布林是「標準差」，語義完全不同。
     */
    channel: '#1d4ed8', channelMid: '#64748b',
    /**
     * 缺口：向上跳空用紅框、向下用綠框，沿用本站紅漲綠跌。
     * 但**只用邊框不用填色**——FVG 圖層已經是填色了，
     * 兩者若都填色會疊成一團；缺口用虛線框更能表達
     * 「這是一段真空區」而不是「這是一片區域」。
     */
    gapUp: 'rgba(217,43,43,.85)', gapDown: 'rgba(15,157,88,.85)',
    /** Inside Bar：青色（與跨市場共振圖的 ib 同色，同一語意在兩張圖上一致） */
    ib: '#00bcd4',
    /** 四工具五均線：沿用 cross-market 的配色，讓兩張圖的線認得出是同一套 */
    cEma8: '#2962ff', cEma21: '#f2a900', cSma50: '#4caf50', cSma100: '#ff9800', cSma200: '#f23645',
  };

  /**
   * 畫布的 DPR 上限。
   *
   * ── 為什麼不直接用 window.devicePixelRatio ──────────────────
   * 高階手機的 DPR 可達 3～3.5。以本圖為例，寬 558 CSS px 的畫布
   * 在 DPR 3 下是 1674×1260 = 210 萬像素，而 drawChart() 每次 hover、
   * 每次縮放都會整張重畫（含 250 根 K 線 + 14 個圖層 + 走勢填充）。
   * 成本與像素數成正比，於是「換一支手機就開始掉格」——
   * 而開發機通常是 DPR 1～2，永遠重現不出來。
   *
   * 上限 2 的取捨：2 倍已是 Retina 後肉眼難辨差異的門檻，
   * 再上去只是把同樣的線畫在更多像素上。以 3 降到 2 為例，
   * 像素數少 56%、繪製成本約砍半，視覺上幾乎無感。
   *
   * ⚠ 這個值同時被放大 overlay 使用（若日後實作），
   *   確保兩張圖的清晰度一致，不會出現「小圖清楚、放大變糊」。
   */
  var MAX_DPR = 2;

  function effectiveDpr() {
    var raw = window.devicePixelRatio || 1;
    return raw > MAX_DPR ? MAX_DPR : raw;
  }

  /**
   * 哪幾條均線要畫（回饋 #28）。
   *
   * 預設 20 / 60。5 / 10 保留在 maSeries 裡（圖例要用），
   * 只是預設不畫 —— 使用者從圖例點一下就能打開，狀態存在 state 上，
   * 換標的時不會被重設（那是他的偏好，不是資料）。
   */
  var MA_DEFAULT_ON = { 20: true, 60: true };

  function maVisible(period) {
    if (!state.maOn) state.maOn = {};
    var v = state.maOn[period];
    if (v === undefined) return !!MA_DEFAULT_ON[period];
    return !!v;
  }

  function toggleMa(period) {
    if (!state.maOn) state.maOn = {};
    state.maOn[period] = !maVisible(period);
    drawChart();
  }

  var baseCanvas = document.createElement('canvas');
  var baseCache = {
    key: null,
    dataRef: null,
    fullRef: null,
    geom: null,
    /*
     * 基礎層畫出的均線序列，快取起來給圖例用。
     *
     * 為什麼要存：drawChart() 命中基礎層快取時會**早退**，
     * renderBaseLayer() 不會執行，maSeries 就沒有值。而 renderLegend()
     * 在早退分支裡完全沒被呼叫 —— 圖例因此停在開圖那一刻的內容。
     *
     * 這個洞不是新聞圖層造成的，但新聞圖層讓它現形：切換「消息」時
     * 基礎層的 key 變了（overlaysCacheStr 含所有圖層）、於是重畫、
     * 圖例也對——看起來很正常。直到你發現關掉「消息」後圖例還寫著
     * 「重要消息」，而圖上已經沒有半顆點。
     */
    maSeries: null,
  };

  /*
   * 字型到位後重畫一次。
   *
   * canvas 的 measureText 在自訂字型載入前後會給出不同寬度（實測同一串
   * 「現價 132.82」：載入前 53px、載入後 88px）。而 padR 與現價 pill 的
   * 寬度都靠它決定 —— 若首繪跑在字型載入前，就會「量得窄、畫得寬」，
   * 而且那份繪製結果被 baseCache 快取住，不會自己修正。
   *
   * 注意：這裡不能只在啟動時掛 fonts.ready —— 它通常在 analyze 回來之前
   * 就 resolve 了，那時 state.data 還是 null，重畫會被跳過，錯位就留在畫面上。
   * 所以掛在 drawChart 入口（每張圖都掛一次，用 fontsSettled 只生效一次）。
   */
  var fontsSettled = !!(document.fonts && document.fonts.status === 'loaded');

  function committeeCacheStr() {
    if (!window.SA || !SA.cm || typeof SA.cm.chartLines !== 'function') return '';
    try {
      var cl = SA.cm.chartLines();
      if (!cl) return '';
      return [cl.symbol || '', cl.trigger || '', cl.invalidation || ''].join(',');
    } catch (e) {
      return '';
    }
  }

  function overlaysCacheStr() {
    var ov = state.overlays;
    return Object.keys(ov).sort().map(function (k) { return k + ':' + (ov[k] ? 1 : 0); }).join('|');
  }

  function makeBaseKey(d, full, viewStart, viewCount, W, H, dpr) {
    var sym = d && d.meta ? d.meta.symbol : '';
    /*
     * ⚠ 必須含「哪幾條均線是開的」。
     *
     * 基礎層快取的 key 少了它，切換均線後 drawChart() 會認為「什麼都沒變」
     * 而直接貼上舊畫布 —— 使用者點了圖例上的 MA5，圖例變了、圖上沒有線，
     * 而且完全沒有錯誤。這種「狀態變了但 key 沒變」是快取類 bug 的標準長相。
     */
    var maKey = [5, 10, 20, 60].map(function (p) {
      return p + ':' + (maVisible(p) ? 1 : 0);
    }).join(',');
    return [
      sym,
      state.tf,
      state.klineRange || '',
      full.length,
      viewStart,
      viewCount,
      Math.round(W * 100),
      Math.round(H * 100),
      dpr,
      overlaysCacheStr(),
      maKey,
      labelMode(),
      state.trend ? state.trend.key : '',
      state.peaks ? state.peaks.key : '',
      state.troughs ? state.troughs.key : '',
      state.patterns ? state.patterns.key : '',
      committeeCacheStr(),
    ].join('#');
  }

  function setupCanvas() {
    var cv = $('priceChart');
    var dpr = effectiveDpr();
    var rect = cv.getBoundingClientRect();
    var cssW = rect.width || cv.clientWidth || 0;
    var w = cssW > 0 ? cssW : 320;
    var h = rect.height || 420;
    var targetW = Math.round(w * dpr);
    var targetH = Math.round(h * dpr);
    if (cv.width !== targetW || cv.height !== targetH) {
      cv.width = targetW;
      cv.height = targetH;
    }
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { cv: cv, ctx: ctx, w: w, h: h, dpr: dpr };
  }

  function drawHoverCrosshair(ctx, g) {
    if (!g || !g.series || !g.series.length) return;
    if (state.hoverIndex == null || state.hoverIndex < 0 || state.hoverIndex >= g.n) return;
    var hx = g.xOf(state.hoverIndex);
    var hb = g.series[state.hoverIndex];
    var hy = g.yOf(hb.c);
    ctx.save();
    ctx.strokeStyle = 'rgba(16,24,40,.28)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(hx, g.padT); ctx.lineTo(hx, g.padT + g.plotH); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(g.padL, hy); ctx.lineTo(g.padL + g.plotW, hy); ctx.stroke();
    ctx.setLineDash([]);
    ctx.font = '11px ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = COLORS.text;
    ctx.textAlign = 'left';
    ctx.fillText(fmtPrice(hb.c), g.padL + g.plotW + 6, hy);
    ctx.restore();
  }

  function drawChart() {
    var d = state.data;
    if (!d) return;

    if (!fontsSettled) {
      fontsSettled = true;
      if (document.fonts && typeof document.fonts.ready.then === 'function') {
        document.fonts.ready.then(function () {
          baseCache.key = null;
          if (state.data) drawChart();
        });
      }
    }

    /*
     * 這份問題由哪個 interval 決定 —— 全部靠 tfToInterval 一個來源，
     * 不在這裡重寫一次「hour → 1h、5m → 5m」的對應表。
     *
     * ⚠ 這裡曾經是 `state.tf === 'hour'` + `kl.interval !== '1h'` 兩個
     *   硬寫的判斷。加上 5m/15m/30m 之後，「不是 1h」就等於「是日線」，
     *   於是切回日線時仍抓著剛才那份 5 分 K 來畫 —— 圖上是分鐘線，
     *   但 X 軸標籤、提示框、狀態文字全部走日線分支。
     *   四處一致地錯，而且沒有任何一處拋錯。
     */
    var full;
    var kl = state.kline;
    var wantIv = tfToInterval(state.tf);
    var klIv = kl && kl.interval ? String(kl.interval) : '';

    if (state.tf === 'week') {
      full = d.series && d.series.weekly;
    } else if (isIntradayLike(state.tf)) {
      /* 盤中：只認「週期完全相符」的那份，否則視為還沒載好（畫載入中） */
      full = (kl && klIv === wantIv && kl.candles) ? kl.candles : null;
    } else if (kl && kl.candles && kl.candles.length && klIv === '1d') {
      /* 日線且已另抓過更長區間（3m/6m/2y/5y）→ 用那份 */
      full = kl.candles;
    } else {
      full = d.series.daily;
    }
    if (!full || full.length < 2) return;

    var total = full.length;
    var minB = Math.min(minBarsFor(total), total);
    var viewCount = state.view.count == null ? total : Math.max(minB, Math.min(total, state.view.count));
    var viewStart = Math.max(0, Math.min(total - viewCount, state.view.start || 0));
    state.view.start = viewStart;
    state.view.count = viewCount === total ? null : viewCount;

    var c = setupCanvas();
    var ctx = c.ctx, W = c.w, H = c.h, dpr = c.dpr;
    var targetW = Math.round(W * dpr);
    var targetH = Math.round(H * dpr);
    var key = makeBaseKey(d, full, viewStart, viewCount, W, H, dpr);

    if (baseCache.key === key && baseCache.dataRef === d && baseCache.fullRef === full
        && baseCanvas.width === targetW && baseCanvas.height === targetH
        && targetW > 0 && targetH > 0 && baseCache.geom) {
      state.chartGeom = baseCache.geom;
      c.cv.__geom = baseCache.geom;
      ctx.clearRect(0, 0, W, H);
      ctx.drawImage(baseCanvas, 0, 0, W, H);
      /* 消息層必須在「基礎層快取命中」這條路徑上也畫一次。
         為什麼：新聞是非同步抓回來的，回來時 state.data 沒變、
         基礎層的 key 也沒變，所以 drawChart() 會走這個早退分支。
         若只在下面（重建基礎層）那條路徑畫，開啟消息層後第一次
         會因為 key 不符而畫得出來，之後每次 hover 重繪都還在——
         看起來完全正常。但只要重新整理或換回同一檔（命中快取），
         消息點就會整批消失，而圖層按鈕仍是亮的。 */
      drawNewsLayer(ctx, full, viewStart, viewCount);
      /* 快取命中也要推 geom 給副圖：快取的是「主圖底圖」，
         副圖不在那張 canvas 裡。漏這一行 → 平移/縮放後副圖
         會停在上一幀的座標系（看起來像慢慢錯開，不會報錯）。 */
      redrawSub();
      /* 手動畫線同理：它也不在快取的底圖裡。少了這一行，
         hover 一次線就消失（因為 hover 走的正是這條早退分支）。 */
      paintDrawings(ctx);
      drawHoverCrosshair(ctx, baseCache.geom);
      /* 圖例也要在早退分支補畫。
         原本這裡直接 return，renderLegend() 只在重建基礎層時被叫到，
         於是圖例內容 = 「最後一次重建基礎層那一刻的狀態」。
         消息層把這件事暴露出來：關掉「消息」後，overlays 變了 → key 變了
         → 照理會重畫，但下一輪 hover 又命中快取 → 圖例不再更新，
         停在最後一次寫入的版本。使用者看到的是「圖上沒點，圖例卻寫
         '重要消息'」。補上這一行，圖例才真的跟著 state 走。 */
      renderLegend(d, baseCache.maSeries || []);
      /* 讀數列也要在早退分支更新（WB-20261210-01）。
         游標離開圖表時 hoverIndex 被清空 → drawChart() 走這條快取命中
         分支 → 若不在這裡補，讀數列會永遠停在「最後一次 hover 的那根」，
         而圖上已經沒有十字線了。這種「數字還在、對應的游標卻不見了」
         比讀數列空白更難察覺。 */
      syncOhlcvDefault();
      return;
    }

    if (baseCanvas.width !== targetW || baseCanvas.height !== targetH) {
      baseCanvas.width = targetW;
      baseCanvas.height = targetH;
    }
    var bctx = baseCanvas.getContext('2d');
    bctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    bctx.clearRect(0, 0, W, H);

    var maSeries = renderBaseLayer(bctx, d, full, total, viewStart, viewCount, W, H);

    baseCache.dataRef = d;
    baseCache.fullRef = full;
    baseCache.geom = state.chartGeom;
    baseCache.maSeries = maSeries;
    baseCache.key = makeBaseKey(d, full, viewStart, viewCount, W, H, dpr);

    ctx.clearRect(0, 0, W, H);
    if (baseCanvas.width > 0 && baseCanvas.height > 0) {
      ctx.drawImage(baseCanvas, 0, 0, W, H);
    }
    /* ── 消息層（回饋 #21）────────────────────────────────────────
       使用者原話：「還應該有消息層，將重要的新聞消息提示出來」。

       為什麼畫在基礎層之後、十字線之前：
         基礎層被快取（baseCache），只有換標的／換區間才重畫。
         消息層要跟著新聞資料變動，但變動頻率低於十字線（每次滑鼠
         移動都畫）。放在這兩個之間，等於「重畫成本剛好對上變動頻率」。

       為什麼不是畫進基礎層：
         那會讓 baseCache 的 key 必須包含新聞資料，否則切換標的後
         會沿用上一檔的新聞標記 —— 圖上出現別檔的新聞，而且不報錯。 */
    drawNewsLayer(ctx, full, viewStart, viewCount);
    /* 手動畫線畫在消息層之後、十字線之前：
       畫線是「使用者自己的註記」，應該壓在資料標記之上；
       但十字準線游標必須永遠在最上層，否則滑到線附近時
       游標會被蓋住，看起來像「滑鼠不見了」。 */
    paintDrawings(ctx);
    drawHoverCrosshair(ctx, state.chartGeom);
    /* 沒有 hover 時，讀數列顯示「最新一根」——這是規格 §4.3 的預設值：
       「預設顯示最新一根 K 線資訊，游標移動時即時更新」。
       放在這裡（兩條繪製路徑的共同出口）而不是 hover 裡，
       才不會出現「剛載入完那一格是空的」。 */
    syncOhlcvDefault();
    renderLegend(d, maSeries);
    renderTrendStats();
    renderPeakStats();
    renderTroughStats();
    renderResearchDigest();
  }

  function renderBaseLayer(ctx, d, full, total, viewStart, viewCount, W, H) {
    var series = viewStart === 0 && viewCount === total ? full : full.slice(viewStart, viewStart + viewCount);
    // 供 FVG 等「以絕對索引定位」的圖層換算位置
    var absOffset = viewStart;

    var showVol = state.overlays.vol;
    /**
     * A4：padR 依實際價格字元數動態計算。
     * 固定 62px 對「1234.56」這種較長格式偏窄，右緣刻度會被截掉。
     * 這裡以最大可能刻度值估字元數，下限仍為 62 以免版面跳動。
     */
    var sampleTxt = fmtPrice(hiEstimate(series));
    /**
     * padR 第二個下限：現價 pill。
     *
     * 「現價 132.82」這顆 pill 畫在刻度右側（pillX = 繪圖區右緣 + 3），
     * 寬度是文字寬 + 12。刻度字走 11px、pill 走 10px 600 mono，
     * 兩者字寬不同——只按刻度字算 padR（62px）時，pill 需要 98px，
     * 文字就被畫布右緣切掉，變成「現價 132.8」（末位消失）。
     * 所以這裡把 pill 的實際需要寬度也納入下限。
     */
    var pillNeed = 0;
    var pillPrice = (state.data && state.data.meta) ? state.data.meta.price : null;
    if (isFinite(pillPrice)) {
      ctx.save();
      ctx.font = '600 10px ui-monospace, monospace';
      pillNeed = Math.ceil(ctx.measureText('現價 ' + fmtPrice(pillPrice)).width) + 12 + 8;
      ctx.restore();
    }
    var padR = Math.max(62, Math.round(sampleTxt.length * 6.6) + 22, pillNeed);
    var padL = 8, padT = 14, padB = 26;
    var volH = showVol ? Math.max(44, H * 0.16) : 0;
    var plotH = H - padT - padB - volH - (showVol ? 8 : 0);
    var plotW = W - padL - padR;

    // --- 計算數列 ---
    /**
     * 均線與布林必須在**完整序列**上計算，再切出可見區間。
     *
     * 若只在可見區間上算，放大到最後 60 根時 MA60 的起點會落在陣列開頭，
     * 前 59 根沒有值（圖上左半段突然沒有均線），而且數值與未縮放時不同
     * ——同一根 K 線的 MA20 不該因為縮放而改變。
     */
    var closes = full.map(function (x) { return x.c; });
    var maDefs = [{ p: 5, color: COLORS.ma5 }, { p: 10, color: COLORS.ma10 }, { p: 20, color: COLORS.ma20 }, { p: 60, color: COLORS.ma60 }];
    var maFull = maDefs.map(function (m) { return { p: m.p, color: m.color, data: sma(closes, m.p) }; });
    var bollFull = state.overlays.boll ? bollinger(closes, 20, 2) : null;

    var win = function (arr) {
      if (!arr) return arr;
      return (viewStart === 0 && viewCount === total) ? arr : arr.slice(viewStart, viewStart + viewCount);
    };
    var maSeries = maFull.map(function (m) { return { p: m.p, color: m.color, data: win(m.data) }; });
    var bollData = bollFull
      ? { mid: win(bollFull.mid), upper: win(bollFull.upper), lower: win(bollFull.lower) }
      : null;

    /**
     * 趨勢信號：在完整序列上算，再切出可見區間。
     *
     * `computeTrend` 自帶快取（見 trendCacheKey），所以在 hover／縮放的
     * 高頻重繪下不會每次重算 EMA/RSI。這裡只負責取用與切片。
     *
     * 注意 signal 的 idx 是**完整序列**索引，畫的時候要減去 absOffset
     * ——與 FVG 圖層同一個換算規則。
     */
    var trend = state.overlays.trend
      ? computeTrend(full, d.meta && d.meta.symbol)
      : null;
    var trendView = null;
    if (trend && trend.ok) {
      trendView = {
        emaFast: win(trend.emaFast),
        emaSlow: win(trend.emaSlow),
        maLong: win(trend.maLong),
        signals: trend.signals,
      };
    }

    // --- Y 軸範圍（A6：視口裁切） ---
    /**
     * 規格書 A6 的核心目的：不讓遠端技術位把 K 線壓成扁平帶。
     *
     * 舊做法把所有技術位（支撐、壓力、POC/VAH/VAL、買區、FVG）併入
     * lo/hi 計算。只要有一條半年前的支撐位，K 線實體就會被壓到只剩
     * 幾個像素──這是「圖表看不懂」的頭號成因，比配色問題嚴重得多。
     *
     * 新做法：lo/hi 只由「實際繪製的 K 線」高低點決定，再向外留 5%。
     * 超出視口的決策線不壓縮座標，改用邊緣箭頭提示（見 drawEdgeMarkers）。
     *
     * 註：規格書寫「近 N 根，N = min(可見根數, 120)」。但本圖實際繪製
     * 全部 250 根（測試亦以此為基準），若只取 120 根算範圍，前 130 根
     * 會被裁到畫布外。故這裡取「實際繪製的根數」為 N，同樣達成
     * 「技術位不得影響 lo/hi」這個可驗收目標（AC-06）。
     */
    var visHigh = -Infinity, visLow = Infinity;
    for (var vi0 = 0; vi0 < series.length; vi0++) {
      if (series[vi0].h > visHigh) visHigh = series[vi0].h;
      if (series[vi0].l < visLow) visLow = series[vi0].l;
    }
    var lo = visLow;
    var hi = visHigh;
    var spanY = hi - lo;
    if (!isFinite(spanY) || spanY <= 0) spanY = Math.abs(hi) * 0.02 || 1;
    lo = lo - spanY * 0.05;
    hi = hi + spanY * 0.05;
    // 現價若因資料異常落在範圍外（極少數），強制納入，否則 L0 會消失
    if (isFinite(d.meta.price)) {
      if (d.meta.price > hi) hi = d.meta.price + spanY * 0.02;
      if (d.meta.price < lo) lo = d.meta.price - spanY * 0.02;
    }
    if (hi <= lo) { hi = lo + 1; }

    /**
     * 進階圖層資料。
     *
     * FVG 的 `barsAgo` 是「距最後一根多少根」，與序列總長度無關，
     * 因此切換到更長的區間（5y）時仍能正確定位——只要把 n 換成
     * 實際繪製序列的總長度即可。
     */
    var advData = advChartData(d, total);

    var n = series.length;
    var slot = plotW / n;
    var bw = Math.max(1.2, Math.min(11, slot * 0.62));

    var xOf = function (i) { return padL + slot * i + slot / 2; };
    var yOf = function (v) { return padT + plotH * (1 - (v - lo) / (hi - lo)); };

    /**
     * 四工具必須在建立 geom **之前**算。
     *
     * 原本我把它放在繪製區塊（K 線之前），結果 `state.chartGeom.cm`
     * 在第一幀永遠是 undefined —— 因為 geom 物件在更上面就建立好了，
     * 那時 `cmTools` 還沒賦值（var 提升成 undefined）。
     *
     * 後果不明顯但很致命：圖其實畫對了（繪製區塊用的是後來的值），
     * 可是 hover 說明與圖例讀 geom.cm 全部拿不到東西 ——
     * 圖上看得到 Fib 線，滑過去卻不告訴你在哪一階。
     */
    var cmOn = state.overlays.cmma || state.overlays.fib
      || state.overlays.chan || state.overlays.gaps;
    var cmTools = cmOn ? computeCMTools(series, full, viewStart, viewCount) : null;

    /**
     * 通道會超出 K 線的 lo/hi，必須把 Y 軸擴張到能容納它。
     *
     * 為什麼非做不可：上軌是「平行上移到區間最高點」，它一定貼在
     * 最高點上；再加上畫布上下各 5% 的留白，上軌常常剛好落在
     * 邊界外 1–2 px。那時 `linePlot` 被 clip 裁掉，
     * 使用者看到的是「下軌有線、上軌不見」——比沒畫更像壞掉。
     *
     * 只擴張、不壓縮：若通道完全落在既有範圍內就不要動 lo/hi，
     * 否則會讓 K 線無謂地被壓扁（那正是規格書 A6 要防的事）。
     */
    if (cmTools && cmTools.channel && state.overlays.chan) {
      var chAll = cmTools.channel;
      var chLo = Infinity;
      var chHi = -Infinity;
      for (var ci = 0; ci < chAll.upper.length; ci++) {
        if (chAll.upper[ci] != null && isFinite(chAll.upper[ci])) {
          chHi = Math.max(chHi, chAll.upper[ci]);
        }
        if (chAll.lower[ci] != null && isFinite(chAll.lower[ci])) {
          chLo = Math.min(chLo, chAll.lower[ci]);
        }
      }
      if (isFinite(chHi) && isFinite(chLo)) {
        var spanC = hi - lo;
        if (!isFinite(spanC) || spanC <= 0) spanC = Math.abs(hi) * 0.02 || 1;
        /* 留 2% 邊距，避免線正好貼在畫布邊緣被判成「被裁掉」 */
        if (chHi > hi) hi = chHi + spanC * 0.02;
        if (chLo < lo) lo = chLo - spanC * 0.02;
      }
    }

    /**
     * 幾何契約（測試鎖定）。
     *
     * `series` 仍是「本幀繪製的序列」，所以 hover 與測試讀到的都是看得見的
     * 那一段；新增的 `full` / `viewStart` 只是讓時間軸標籤與縮放控制
     * 知道自己在完整序列的哪個位置，不改變任何既有欄位的語意。
     */
    state.chartGeom = {
      xOf: xOf, yOf: yOf, slot: slot, padL: padL, padT: padT,
      plotW: plotW, plotH: plotH, series: series, lo: lo, hi: hi, n: n,
      full: full, fullLen: total, viewStart: viewStart, viewCount: viewCount,
      padR: padR,
      /**
       * 本幀實際畫出的趨勢標記。
       *
       * 每次重繪都重置為空陣列——這是必要的：若沿用上一幀的值，
       * 關掉「趨勢」圖層後測試仍會讀到舊標記，於是「關閉圖層」
       * 這個行為在測試眼裡永遠是有效的，實際上卻可能已經壞掉。
       * 由 drawTrendMarkers 在畫完後覆寫。
       */
      trend: [],
      /**
       * 本幀實際畫出的見頂標記。理由同上：必須每幀重置。
       * 這一條特別重要，因為見頂圖層**預設關閉**——
       * 若沿用上一幀，開啟後再關閉，畫面上箭頭不見了，
       * 但 geom 裡仍留著舊資料，測試會誤判成「還開著」。
       * 由 drawPeakMarkers 在畫完後覆寫。
       */
      peaks: [],
      /**
       * 本幀實際畫出的進場型態標記。理由同上：必須每幀重置。
       *
       * 這一條同樣不能沿用上一幀的值——型態圖層預設關閉，
       * 若沿用，關閉後 geom 裡仍留著舊標記，測試會誤判成「還開著」，
       * 而實際畫面已經沒有菱形了。
       */
      patterns: [],
      /**
       * 本幀實際畫出的推介事件標記（P／B／X）。必須每幀重置，
       * 理由與 patterns 相同：圖層預設關閉，若沿用上一幀的值，
       * 關閉後 geom 裡仍留著舊標記，測試會誤判成「還開著」。
       */
      picks: [],
      /**
       * 本幀的四工具結果（五均線／Fib／通道／缺口）。
       *
       * 掛在 geom 上而不是另外開一個全域，理由與 trend/peaks 相同：
       * 測試要能斷言「圖層真的畫了什麼價位」，而 hover 提示要能
       * 講出「現價落在哪一階 Fib」。null 表示這一幀沒開任何四工具圖層
       * 或計算失敗——兩者都不該讓 drawChart 丟例外。
       */
      cm: cmTools || null,
    };
    // 供回歸測試斷言「技術位是否畫在正確的價格座標」。
    // 掛在元素上而非 window，避免汙染全域；不影響任何渲染行為。
    $('priceChart').__geom = state.chartGeom;

    /*
     * 每畫完一幀就同步縮放列的狀態。
     *
     * 之前只在「使用者動了」的處理器裡呼叫（縮放、平移、改週期），
     * 於是**首次載入後沒有任何一次呼叫**：標籤停在「—」、日期區間空白，
     * 而且四顆鈕（－、←、→、重置）在全幅狀態下仍是可點的樣子。
     * 使用者按下去沒反應，只能自己猜「是不是壞了」。
     *
     * 放在這裡而不是各別入口，是因為這裡是唯一同時滿足兩個條件的點：
     * state.chartGeom 剛設好（含 full 與 viewCount），而畫面還沒開始畫。
     * 既有處理器裡的那些呼叫留著也無妨 —— updateZoomUi 只讀狀態、
     * 只寫 DOM，重複呼叫無害，也不會再觸發重繪。
     */
    updateZoomUi();

    // --- 網格與 Y 軸標籤 ---
    ctx.font = '11px ui-monospace, monospace';
    ctx.textBaseline = 'middle';
    ctx.strokeStyle = COLORS.grid;
    ctx.lineWidth = 1;
    var ticks = 5;
    for (var t = 0; t <= ticks; t++) {
      var v = lo + ((hi - lo) * t) / ticks;
      var y = Math.round(yOf(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.fillStyle = COLORS.axis;
      ctx.textAlign = 'left';
      ctx.fillText(fmtPrice(v), padL + plotW + 6, y);
    }

    // --- X 軸日期 ---
    ctx.textAlign = 'center';
    ctx.fillStyle = COLORS.axis;
    var stepX = Math.max(1, Math.round(n / 5));
    for (var i = 0; i < n; i += stepX) {
      var dt = new Date(series[i].t);
      /*
       * 小時線的時間軸必須帶時刻。
       *
       * 一天有 6.5~24 根小時 K，只印「12/4」的話，X 軸上連續的
       * 標籤會是同一串「12/4」——使用者看到的是「軸壞了」，
       * 而不是「這幾根是同一天的不同時段」。
       */
      var lblX = isIntradayLike(state.tf) ? axisTimeLabel(dt) : (dt.getMonth() + 1) + '/' + dt.getDate();
      /*
       * 首末根的日期標籤會被畫布左／右緣切掉。
       *
       * 標籤是以刻度為中心畫的，而第一根的中心只離左邊界 padL(8px)
       * 加半個 slot，像「12/31」或小時線的「12/4 10:30」寬度遠大於
       * 這個距離，左半邊直接落到畫布外——看起來像「日期不見了」。
       * 這裡改成把標籤盒夾在 [2, W-2] 內，寧可離刻度幾像素，
       * 也不要把字切掉。
       */
      var lw = ctx.measureText(lblX).width;
      var lx = xOf(i);
      lx = Math.max(lw / 2 + 2, Math.min(W - lw / 2 - 2, lx));
      ctx.fillText(lblX, lx, H - padB / 2);
    }

    // --- 買入區間帶（L4 背景，最底層） ---
    if (state.overlays.levels) {
      var yUpper = yOf(d.buyZone.upper), yLower = yOf(d.buyZone.lower);
      var bandTop = Math.max(padT, Math.min(yUpper, yLower));
      var bandBot = Math.min(padT + plotH, Math.max(yUpper, yLower));
      if (bandBot > bandTop) {
        ctx.fillStyle = COLORS.zone;
        ctx.fillRect(padL, bandTop, plotW, bandBot - bandTop);
      }
    }

    // --- 進階圖層（L4 背景）：FVG 填色與 VP 柱，畫在 K 線之前 ---
    /**
     * FVG 以「絕對索引」定位（fromIdx 是從序列尾端回推），
     * 縮放後必須減去視窗起點才對得上畫布座標。
     * 完全落在視窗外就跳過，避免畫到畫布外被裁掉卻仍計算。
     */
    var advDataView = {
      vp: advData.vp,
      fvg: advData.fvg
        ? advData.fvg
          .map(function (g) { return Object.assign({}, g, { fromIdx: g.fromIdx - absOffset }); })
          // 減去視窗起點後可能變成負數（缺口整段落在視窗左側之外）。
          // 這種要一併濾掉：drawFVG 會把負索引夾成 padL，畫出一條從左邊界
          // 延伸到右邊界的假區間帶，看起來像「這裡有缺口」，實際上是錯的。
          .filter(function (g) { return g.fromIdx >= 0 && g.fromIdx < n; })
        : null,
    };
    if (state.overlays.fvg) drawFVG(ctx, advDataView.fvg, xOf, yOf, padL, plotW, padT, plotH);
    if (state.overlays.vp) drawVolumeProfile(ctx, advData.vp, yOf, padL, plotW, padT, plotH);

    /**
     * ==================== 四工具圖層 ====================
     *
     * 資料在這裡一次算齊（都走 CMTools），四個圖層共用同一份結果 ——
     * 分開算會讓「通道的錨點」與「Fib 的錨點」用不同的 K 線陣列，
     * 而兩者其實都應該由「本幀可見的這一段」決定。
     *
     * 只有真的有開啟任何一層才計算，避免 5y 區間的 O(n²) 缺口掃描
     * 在每次 hover 都白跑一遍。
     *
     * 繪製順序（由下到上）：
     *   通道填充 → Fib 水平線 → 缺口框 + Inside Bar → 五均線
     * 理由：
     *   · 通道填充最淡，必須最底層，否則會把 Fib 線染色
     *   · Fib 是「價位刻度」性質，壓在缺口框下面才不會蓋住缺口的
     *     上下沿（那兩條沿才是缺口的關鍵資訊）
     *   · 五均線最上層：它是本圖最主要的趨勢判讀依據，不能被任何
     *     背景元素切斷
     *
     * 註：`cmTools` 是在建立 geom 之前就算好的（見上方說明），
     * 這裡只負責畫。
     */
    var fibRightLabels = [];
    var fibOffCounts = { top: 0, bot: 0 };
    if (cmTools) {
      if (state.overlays.chan) drawChannel(ctx, cmTools.channel, xOf, yOf, n, padL, plotW, padT, plotH);
      if (state.overlays.fib) fibOffCounts = drawFib(ctx, cmTools.fib, xOf, yOf, n, padL, plotW, padT, plotH, lo, hi, fibRightLabels);
      if (state.overlays.gaps) drawGapsAndIB(ctx, cmTools, xOf, yOf, n, padL, plotW, padT, plotH);
    }

    // --- K 線 ---
    for (var k = 0; k < n; k++) {
      var bar = series[k];
      var x = xOf(k);
      var up = bar.c >= bar.o;
      var col = up ? COLORS.up : COLORS.down;
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.lineWidth = 1;
      // 影線
      ctx.beginPath();
      ctx.moveTo(x, yOf(bar.h));
      ctx.lineTo(x, yOf(bar.l));
      ctx.stroke();
      // 實體
      var yo = yOf(bar.o), yc = yOf(bar.c);
      var top = Math.min(yo, yc);
      var hgt = Math.max(1, Math.abs(yc - yo));
      ctx.fillRect(x - bw / 2, top, bw, hgt);
    }

    // --- 布林通道 ---
    if (bollData) {
      bandArea(ctx, bollData.upper, bollData.lower, xOf, yOf, n, 'rgba(168,85,247,.08)');
      linePlot(ctx, bollData.upper, xOf, yOf, COLORS.boll, 1.2, [4, 3]);
      linePlot(ctx, bollData.lower, xOf, yOf, COLORS.boll, 1.2, [4, 3]);
      linePlot(ctx, bollData.mid, xOf, yOf, COLORS.boll, 1.4, []);
    }

    // --- 均線（L4 背景） ---
    /*
     * 預設只畫 MA20 / MA60（回饋 #28：「圖層太亂了，顯示的內容不夠精練」）。
     *
     * ── 為什麼是收線而不是收圖層 ─────────────────────────────
     * 實測預設狀態：只開 2 個圖層（ma + levels），但圖例有 8 項、
     * 畫面上有 4 條均線。使用者說的「亂」不是「開了太多圖層」，
     * 而是「一層裡面塞了太多線」——尤其 MA5/MA10 貼著 K 線來回穿，
     * 在 250 根日線上幾乎是兩團毛線，卻幾乎不承載判讀價值：
     *
     *   MA20  月線 —— 短中期多空的基準，最常被引用
     *   MA60  季線 —— 中期趨勢的分界，跌破/站上是明確事件
     *   MA5   週線 —— 只有做極短線才看，且與 MA10 幾乎重疊
     *   MA10  兩週 —— 同上
     *
     * 所以預設留 20/60（回答「現在站在哪一邊」），
     * MA5/MA10 保留但預設關閉，且**可以從圖例點開**（見 renderLegend）。
     * 這樣「精練」不是刪功能，而是把預設值調到多數人真正會看的那兩條。
     */
    if (state.overlays.ma) {
      maSeries.forEach(function (m) {
        if (!maVisible(m.p)) return;
        linePlot(ctx, m.data, xOf, yOf, m.color, 1.5, []);
      });
    }

    /**
     * 四工具五均線。
     *
     * 畫在既有均線**之後**：兩組同時開啟時（「四工具」模式會這樣），
     * 四工具那組是判讀多空排列的主依據，必須壓在上面。
     * 兩組線型刻意不同（既有 1.5px 實線，四工具 SMA200 是 2.2px），
     * 疊在一起時仍看得出是兩組。
     */
    if (state.overlays.cmma && cmTools) {
      drawCMMa(ctx, cmTools.ma, xOf, yOf, n, padL, plotW, padT, plotH);
    }

    /**
     * ==================== 趨勢指標與信號標記 ====================
     *
     * 順序很重要：這三條線要壓在既有均線之上、但在 L1 決策線之下。
     * 理由：
     *   · 在均線之上 → 才看得出來「EMA 交叉」與「MA 排列」是兩組資訊
     *   · 在決策線之下 → L1（進場／止損）是使用者真正要據以行動的價位，
     *     任何背景線都不能蓋住它。這是規格書 B1 的五級層級契約。
     *
     * 裁剪：EMA 在極端行情下可能超出 lo/hi（尤其剛好是視窗最低點那根）。
     * 不裁的話線會畫到 Y 軸刻度區、蓋住價格數字。既有均線沒裁，
     * 這裡一併用 save/clip/restore 框進繪圖區——只影響新增圖層。
     */
    if (trendView) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(padL, padT, plotW, plotH);
      ctx.clip();

      /**
       * MA50 用紫色虛線。
       *
       * 注意它與 COLORS.boll（#a855f7）同色系——布林通道也是紫色虛線。
       * 兩者不會同時誤認：布林是「上下兩條 + 中間實線」的對稱帶狀，
       * MA50 是單一條。且布林預設關閉、需手動開啟。
       * 這裡刻意不改布林的顏色，避免動到既有視覺契約。
       */
      linePlot(ctx, trendView.maLong, xOf, yOf, TREND_STYLE.maLong, 1.4, [5, 4]);
      linePlot(ctx, trendView.emaSlow, xOf, yOf, TREND_STYLE.emaSlow, 1.5, []);
      linePlot(ctx, trendView.emaFast, xOf, yOf, TREND_STYLE.emaFast, 1.5, []);

      drawTrendMarkers(ctx, trendView.signals, {
        xOf: xOf, yOf: yOf,
        padL: padL, padT: padT, plotW: plotW, plotH: plotH,
        viewStart: viewStart, viewCount: viewCount,
        lo: lo, hi: hi,
      });

      ctx.restore();
    }

    /**
     * 見頂信號圖層。
     *
     * 刻意畫在趨勢信號**之後**：見頂箭頭與型態文字是更高階的結論
     *（「這裡是頂」比「這裡發生交叉」更接近決策），
     * 疊在上面才不會被三條均線壓住。
     *
     * 與趨勢圖層互不依賴：關掉趨勢仍然可以單獨看見頂。
     * 這也是把它們分成兩個 key 的原因——兩者回答的問題不同，
     * 使用者的操作也常常是「只想看頂」。
     */
    var peak = state.overlays.peak
      ? computePeaks(full, d.meta && d.meta.symbol)
      : null;
    if (peak && peak.ok && peak.peaks && peak.peaks.length) {
      drawPeakMarkers(ctx, peak.peaks, {
        xOf: xOf, yOf: yOf,
        padL: padL, padT: padT, plotW: plotW, plotH: plotH,
        viewStart: viewStart, viewCount: viewCount,
        lo: lo, hi: hi,
      });
    }

    /**
     * ==================== 見底信號（▲） ====================
     *
     * 與見頂同一層、同一個繪製位置，但**畫在見頂之後**。
     *
     * ── 為什麼順序是「先見頂後見底」 ────────────────────────
     * canvas 後畫的在上層。兩者極少重疊（見頂在價格上方、
     * 見底在下方），但真的重疊時（窄幅震盪的區間），
     * 讓見底蓋住見頂是錯的——風險提示被機會提示遮住，
     * 正好違反 R1「風險優先於機會」的視覺表達。
     *
     * 所以見頂先畫、見底後畫，看似違反 R1？不是。
     * 這裡畫的是**箭頭**，不是判讀。見底箭頭的 Y 在低點下方、
     * 見頂箭頭的 Y 在高點上方，兩者在正常價差下不會碰。
     * 唯一會碰的情況是「同一根 K 線既是頂又是底」——那在
     * 幾何上不可能（同一根的 high 與 low 相差至少一個 tick，
     * 而兩個標記各自偏移 2%）。所以這個順序只是防禦性寫法。
     *
     * 與趨勢、見頂圖層互不依賴：關掉其他層仍可單獨看底。
     */
    var trough = state.overlays.trough
      ? computeTroughs(full, d.meta && d.meta.symbol)
      : null;
    if (trough && trough.ok && trough.troughs && trough.troughs.length) {
      drawTroughMarkers(ctx, trough.troughs, {
        xOf: xOf, yOf: yOf,
        padL: padL, padT: padT, plotW: plotW, plotH: plotH,
        viewStart: viewStart, viewCount: viewCount,
        lo: lo, hi: hi,
      });
    }

    /**
     * ==================== 進場型態（◆） ====================
     *
     * 四種型態：VCP 突破、高緊旗形、回踩吞沒、威科夫震倉。
     *
     * ── 為什麼畫在見頂／見底「之後」 ─────────────────────────
     * canvas 後畫的在上層。型態標記貼在 K 線實體上（收盤價），
     * 而見頂／見底的箭頭在價格外側 2%——正常情況下不會重疊。
     * 真的重疊時（例如「高緊旗形突破」當天同時被標成見頂），
     * 讓型態蓋在上面是對的：型態是「今天發生的事」，
     * 見頂箭頭是「事後確認的轉折」，前者的時效性更強。
     *
     * ── 為什麼不與 peak / trough 共用圖層開關 ─────────────────
     * 三者回答的問題不同：
     *   · 見頂 = 「哪裡該減碼」
     *   · 見底 = 「哪裡止跌」
     *   · 型態 = 「哪裡可以進場」
     * 合併會讓「只想看進場機會」的人被迫連減碼訊號一起看，
     * 那是兩種相反的操作意圖，混在一起會互相干擾。
     */
    var pat = state.overlays.pattern
      ? computePatterns(full, d.meta && d.meta.symbol)
      : null;
    if (pat && pat.ok && pat.marks && pat.marks.length) {
      drawPatternMarkers(ctx, pat.marks, {
        xOf: xOf, yOf: yOf,
        padL: padL, padT: padT, plotW: plotW, plotH: plotH,
        viewStart: viewStart, viewCount: viewCount,
        lo: lo, hi: hi,
      });
    }

    /*
     * 推介事件標記（P／B／X）。
     *
     * 資料來自 /api/tracker/events?symbol=…，快取在 state.pickEvents。
     * 圖層關閉或該檔沒被推介過時，state.pickEvents 為空陣列，
     * drawPickMarkers 直接 return，不畫任何東西。
     *
     * 為什麼放在型態之後：兩者可能落在同一天（推介日剛好也是突破日）。
     * 型態往上畫、事件往下畫，先畫的在下層——事件要壓在型態之上，
     * 因為「這天是推介日」比「這天是什麼型態」更接近使用者的問題。
     */
    if (state.overlays.picks && state.pickEvents && state.pickEvents.length) {
      drawPickMarkers(ctx, state.pickEvents, {
        xOf: xOf, yOf: yOf,
        padL: padL, padT: padT, plotW: plotW, plotH: plotH,
        viewStart: viewStart, viewCount: viewCount,
        lo: lo, hi: hi,
        series: full,
      });
    }

    /**
     * ==================== 技術位水平線（L1–L3） ====================
     *
     * 依規格書 B1／B2 實作：
     *   L1  決策線：進場上緣、下緣、止損        → 配額 3，永不降級
     *   L1-T 目標線：目標①、目標②              → 配額 2，②可降級
     *   L2  結構線：POC/VAH/VAL                 → 未滿 5 才遞補
     *   L3  參考線：支撐、壓力                  → 僅 hover，或未滿 5 才畫
     *   L0  基準線：現價（最後畫，不佔配額）
     *
     * 超額時的降級鏈：L3 → L2 → L1-T②。L1 三條與 L0 永不降級。
     */
    var drawnLines = [];        // 實際畫出的水平線（供標籤與測試）
    var edgeMarks = [];         // 超出視口、改以邊緣箭頭呈現的線

    // L1 三條核心決策線（依 B2 優先序 1–3）
    var z = d.buyZone;
    var l1 = [
      { v: z.upper, key: 'zone-upper', label: '進場上緣' },
      { v: z.stopLoss, key: 'stoploss', label: '止損', action: '跌破即失效' },
      { v: z.lower, key: 'zone-lower', label: '進場下緣' },
    ];
    // L1-T 目標①＝POC（若可得），目標②＝target
    // tp1IsPoc 必須獨立記錄：不能靠「drawnLines 裡有沒有 key==='tp1'」反推，
    // 因為 POC 低於現價時 tp1 取的是 z.target，那時 POC 仍應以 L2 另行繪出，
    // 否則 POC 會被靜默跳過而完全消失（實測會從圖上消失）。
    var pocVal = (state.overlays.vp && advData.vp && isFinite(advData.vp.poc)) ? advData.vp.poc : null;
    var tp1IsPoc = pocVal != null && pocVal > d.meta.price;
    var tp1 = tp1IsPoc ? pocVal : (isFinite(z.target) ? z.target : null);
    var tp2 = (tp1IsPoc && isFinite(z.target) && z.target !== pocVal) ? z.target : null;

    if (state.overlays.levels) {
      l1.forEach(function (item) {
        if (!isFinite(item.v)) return;
        pushLine(item.v, 'L1', item.label, item.action, item.key);
      });
      if (tp1 != null) pushLine(tp1, 'L1T', '目標①', '減半倉', 'tp1');
      if (tp2 != null) pushLine(tp2, 'L1T', '目標②', '移止損至保本', 'tp2');
    }

    // L2 結構線：POC / VAH / VAL（僅在尚有配額時遞補）
    if (state.overlays.vp && advData.vp) {
      if (pocVal != null && !tp1IsPoc) {
        pushLine(advData.vp.poc, 'L2', 'POC', null, 'poc');
      }
      pushLine(advData.vp.vah, 'L2', 'VAH', null, 'vah');
      pushLine(advData.vp.val, 'L2', 'VAL', null, 'val');
    }

    // L3 參考線：支撐壓力（最後遞補，超出就只留 hover）
    if (state.overlays.levels) {
      d.levels.supports.forEach(function (s, i) {
        pushLine(s.price, 'L3', '支撐' + (i + 1), null, 'sup' + i);
      });
      d.levels.resistances.forEach(function (s, i) {
        pushLine(s.price, 'L3', '壓力' + (i + 1), null, 'res' + i);
      });
    }

    /**
     * 加入一條候選線：依配額決定「畫線 / 降級」。
     * 配額規則（B2）：L1 三條保留；其餘共用剩下名額，總數上限 5。
     */
    function pushLine(v, tier, label, action, key) {
      if (!isFinite(v)) return;
      // 超出視口 → 交給邊緣箭頭，不畫線、不佔配額
      if (v > hi || v < lo) {
        if (tier === 'L1' || tier === 'L1T') {
          edgeMarks.push({ v: v, tier: tier, label: label, action: action });
        }
        return;
      }
      var quota = (tier === 'L1') ? 3 : 5;
      if (drawnLines.length >= quota) return;   // 降級：不畫線
      drawnLines.push({ v: v, tier: tier, label: label, action: action, key: key });
    }

    // 依層級由低到高繪製（L3 → L2 → L1T → L1），確保決策線壓在最上層
    drawnLines.sort(function (a, b) { return TIER_ORDER[a.tier] - TIER_ORDER[b.tier]; });
    var drawnKeys = {};
    drawnLines.forEach(function (ln) {
      if (ln.key) drawnKeys[ln.key] = true;
      var st = TIER_STYLE[ln.tier];
      var y = Math.round(yOf(ln.v)) + 0.5;
      ctx.save();
      ctx.globalAlpha = st.alpha || 1;
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.lw;
      ctx.setLineDash(st.dash);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.restore();
    });

    // Volume Profile VAH / VAL 結構邊界線：若被 B2 總數配額擠掉，仍畫出淡灰虛線（不計入 tiers 配額）
    if (state.overlays.vp && advData.vp) {
      [
        { v: advData.vp.vah, key: 'vah' },
        { v: advData.vp.val, key: 'val' },
      ].forEach(function (vpLn) {
        if (drawnKeys[vpLn.key] || !isFinite(vpLn.v) || vpLn.v < lo || vpLn.v > hi) return;
        var vy = Math.round(yOf(vpLn.v)) + 0.5;
        ctx.save();
        ctx.strokeStyle = COLORS.l2;
        ctx.lineWidth = TIER_STYLE.L2.lw;
        ctx.setLineDash(TIER_STYLE.L2.dash);
        ctx.beginPath();
        ctx.moveTo(padL, vy);
        ctx.lineTo(padL + plotW, vy);
        ctx.stroke();
        ctx.restore();
      });
    }

    // --- 委員會裁決線（獨立繪製線條，標籤併入左側統一避讓） ---
    var cmLabelItems = [];
    if (window.SA && SA.cm && typeof SA.cm.chartLines === 'function') {
      var cmLines = null;
      try { cmLines = SA.cm.chartLines(); } catch (e) { cmLines = null; }
      if (cmLines && String(cmLines.symbol || '').toUpperCase() === String(d.meta.symbol || '').toUpperCase()) {
        drawCommitteeLevels(ctx, cmLines, yOf, padL, plotW, padT, plotH, hi, lo, cmLabelItems);
      }
    }

    // --- 左側標籤統一避讓（L0–L3 決策線 + 委員會確認／證偽膠囊） ---
    var leftMinY = (fibOffCounts && fibOffCounts.top > 0) ? padT + 18 : padT + 8;
    var leftMaxY = (fibOffCounts && fibOffCounts.bot > 0) ? padT + plotH - 18 : padT + plotH - 8;
    drawLeftEdgeLabels(ctx, drawnLines, cmLabelItems, yOf, padL, leftMinY, leftMaxY);

    // --- 右側標籤統一避讓（Fib 八階標籤 + 超出視口的決策線邊緣箭頭） ---
    drawRightEdgeLabels(ctx, fibRightLabels, edgeMarks, padL, plotW, padT, plotH, hi, lo);

    // --- L0 現價線（最高優先級，最後繪製；不佔配額） ---
    if (isFinite(d.meta.price) && d.meta.price >= lo && d.meta.price <= hi) {
      var yP = Math.round(yOf(d.meta.price)) + 0.5;
      ctx.save();
      ctx.strokeStyle = COLORS.l0;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.moveTo(padL, yP);
      ctx.lineTo(padL + plotW, yP);
      ctx.stroke();
      // 右側價格 pill
      var pillTxt = '現價 ' + fmtPrice(d.meta.price);
      ctx.font = '600 10px ui-monospace, monospace';
      var tw = ctx.measureText(pillTxt).width;
      /* 保守下限：字型量測在載入前後差很大，用「字元數 × 偏寬」兜底，
         寧可 pill 比文字寬一點，也不要背景比文字窄。 */
      var pillW = Math.max(tw + 12, 26 + String(pillTxt).length * 6.2);
      var pillX = padL + plotW + 3;
      /*
       * 最後一道保險：把 pill 夾回畫布內。
       *
       * 上面 padR 的 pillNeed 是用 measureText 量的，而 canvas 的字寬
       * 取決於字型是否已經載入——首次繪製若跑在字型載入前，
       * 量到的是 fallback 字寬（實測 53px），實際繪製時卻是 88px，
       * 而這條路徑的繪製結果會被 baseCache 快取住，於是「量得窄、畫得寬」，
       * pill 就超出畫布右緣被裁掉（變成「現價 132.8」）。
       * 與其依賴量測時機，不如在繪製當下把位置夾住：寧可與刻度標籤
       * 貼近一點，也不要讓金額少一位數。
       */
      if (pillX + pillW > W - 2) pillX = Math.max(padL + 8, W - 2 - pillW);
      ctx.fillStyle = COLORS.l0;
      /* padR 已把 pill 的實際寬度算進下限（見 renderBaseLayer 的 pillNeed），
         所以這裡不必再夾一次寬度——夾了只會切掉文字而不是縮小背景。 */
      roundRect(ctx, pillX, yP - 8, pillW, 16, 4);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(pillTxt, pillX + 6, yP + 0.5);
      ctx.restore();
    }

    // 供驗證用的本幀摘要（B2 配額 / B7 邊緣箭頭）。
    // 與 __geom 同樣只做「讀」，不改任何渲染行為。
    state.chartGeom.tiers = drawnLines.map(function (l) {
      return { tier: l.tier, label: l.label, v: l.v };
    });
    state.chartGeom.edge = edgeMarks.map(function (m) {
      return { tier: m.tier, label: m.label, v: m.v };
    });
    $('priceChart').__geom = state.chartGeom;
    /* 主圖這一幀畫完，把座標系推給副圖（唯一的同步點）。 */
    redrawSub();

    // --- 成交量 ---
    if (showVol) {
      var volTop = padT + plotH + 8;
      var maxV = Math.max.apply(null, series.map(function (x) { return x.v || 0; })) || 1;
      ctx.font = '10px ui-monospace, monospace';
      ctx.fillStyle = COLORS.axis;
      ctx.textAlign = 'left';
      ctx.fillText(fmtInt(maxV), padL + plotW + 6, volTop + 6);
      for (var vi = 0; vi < n; vi++) {
        var vv = series[vi].v || 0;
        var vh = (vv / maxV) * volH;
        ctx.fillStyle = series[vi].c >= series[vi].o ? 'rgba(217,43,43,.42)' : 'rgba(15,157,88,.42)';
        ctx.fillRect(xOf(vi) - bw / 2, volTop + volH - vh, bw, vh);
      }
      ctx.strokeStyle = COLORS.grid;
      ctx.beginPath();
      ctx.moveTo(padL, volTop + volH);
      ctx.lineTo(padL + plotW, volTop + volH);
      ctx.stroke();
    }

    return maSeries;
  }

  /* ==================== 最近一次研究的摘要 ==================== */

  /**
   * 把「研究覆蓋層」跑完的結論，摘要顯示在 K 線頁。
   *
   * ── 為什麼需要這個區塊 ────────────────────────────────────
   * 整合前，研究是一個關掉就消失的覆蓋層。使用者的動線是
   * 「看 K 線 → 按研究 → 讀完 → 關掉 → 回到 K 線」，
   * 回到 K 線時，剛剛那 60 秒得到的三個研究員結論只剩記憶。
   * 而圖上那些箭頭還在——兩個都還在畫面上，卻無法互相對照。
   *
   * ── 為什麼不自動觸發研究 ──────────────────────────────────
   * 一次研究要 20–60 秒、數次上游請求、以及 LLM 費用。
   * 換一檔就自動跑一次，等於把「使用者主動要求」變成「每次換股都扣錢」。
   * 所以只顯示**已存在的**摘要，沒有就整塊隱藏。
   *
   * ── 為什麼要能分辨「哪一檔的研究」────────────────────────
   * 這是這類快取最經典的錯誤：從 NVDA 換到 AAPL，摘要還是 NVDA 的，
   * 而畫面上沒有任何提示。使用者會把 NVDA 的結論讀成 AAPL 的。
   * 所以 symbol 必須嚴格比對，不符就隱藏。
   */
  function renderResearchDigest() {
    var box = $('researchDigest');
    if (!box) return;

    var d = window.SA && SA.research && typeof SA.research.lastDigest === 'function'
      ? SA.research.lastDigest()
      : null;

    /* 沒有摘要、或摘要不是這一檔 → 隱藏。後者是防「張冠李戴」。 */
    if (!d || !d.symbol) {
      box.hidden = true;
      /*
       * 隱藏時**必須清空內容**，不能只設 hidden。
       *
       * 三個理由，都不是理論問題：
       *   ① innerText 對 hidden 元素仍會回傳文字。任何讀取文字的功能
       *      （瀏覽器 Ctrl+F、朗讀、複製整頁、無障礙工具）都會拿到
       *      上一檔的結論——那正是這個區塊最該避免的事。
       *   ② 若日後有人加了 `[hidden]{display:block}` 這類覆蓋樣式，
       *      內容會直接漏出來，而測試只看 hidden 屬性是不會發現的。
       *   ③ 換檔後留在 DOM 裡的舊結論，是一個「看不見但存在」的狀態：
       *      任何人之後要排查「為什麼顯示錯的股票」，都會先被它誤導。
       *
       * 清空很便宜（這個區塊只有幾百字），而留著要付出解釋成本。
       */
      box.innerHTML = '';
      return;
    }

    var cur = currentDetailSymbol();
    if (!cur || String(cur).toUpperCase() !== String(d.symbol).toUpperCase()) {
      box.hidden = true;
      box.innerHTML = '';   /* 同上：隱藏就清空，不留殘影 */
      return;
    }

    box.hidden = false;
    box.className = 'trend-stats research-digest';

    var ago = Math.round((Date.now() - d.studiedAt) / 60000);
    var agoText = ago < 1 ? '剛剛' : (ago < 60 ? ago + ' 分鐘前' : Math.round(ago / 60) + ' 小時前');

    var badge = d.mode === 'rule'
      ? '<span class="ts-verdict weak">未經彙整</span>'
      : '<span class="ts-verdict ok">AI 已彙整</span>';

    var parts = [];
    parts.push('<div class="ts-head">最近一次研究結論'
      + '<span class="ts-scale">' + esc(d.symbol) + ' · ' + esc(agoText)
      + ' · ' + d.agents + ' 位研究員'
      + (d.failed ? '（' + d.failed + ' 位失敗）' : '')
      + '</span>' + badge + '</div>');

    /*
     * 訊號與研究結論的一致性提示。
     *
     * 這是整個整合的核心價值：使用者能一眼看出「研究員的判斷」
     * 與「圖上的箭頭」是否相符。若不符，那是他該去讀完整報告的訊號。
     * 相符也不要說「已驗證」——兩者都不保證未來。
     *
     * ── 為什麼一定要呼叫 SignalBundle，不能在這裡自己判斷 ──────
     * 這裡要比對的是「當時 SignalBundle 算出的 bias」與「現在 SignalBundle
     * 算出的 bias」。若現在這一半自己寫（例如「有見頂就看空」），
     * 那就變成拿 A 模組的輸出跟 B 模組的判定比——不一致時，
     * 畫面會說「方向已改變」，但真正改變的其實是**算法**。
     * 那種 bug 看起來像資料問題，實際上永遠不會自己好。
     */
    if (d.signals && d.signals.bias) {
      var nowBias = currentSignalBias();

      var same = nowBias && nowBias === d.signals.bias;
      parts.push('<p class="ts-note">研究時的方向判定：<b>'
        + esc(d.signals.biasLabel || d.signals.bias) + '</b>'
        + '，風險 <b>' + esc(SIG_RISK_TXT[d.signals.risk] || d.signals.risk) + '</b>'
        + (d.signals.conflicts ? '，當時有 ' + d.signals.conflicts + ' 項訊號衝突' : '')
        + '。'
        + (same
          ? '目前圖上的訊號方向與之一致。'
          : (nowBias ? '目前圖上的訊號方向已與研究時不同——請以最新圖形為準。' : ''))
        + '</p>');
    }

    if (d.lead) {
      /* 只顯示前兩段，全文在覆蓋層裡。用 <br> 保留段落感。 */
      parts.push('<p class="ts-note rd-lead">'
        + esc(d.lead).replace(/\n+/g, '<br>')
        + '</p>');
    }

    parts.push('<p class="ts-foot rd-foot">'
      + '<button type="button" class="rd-open" id="researchDigestOpen">重新開啟完整研究 →</button>'
      + '<span class="rd-hint">摘要僅保留結論前兩段。重新整理頁面後消失。</span>'
      + '</p>');

    box.innerHTML = parts.join('');

    var btn = $('researchDigestOpen');
    if (btn) {
      btn.addEventListener('click', function () {
        var sym = currentDetailSymbol();
        if (sym && window.SA && SA.research) SA.research.open(sym);
      });
    }
  }

  /** 風險等級的中文（與 signal-bundle 的 riskText 一致） */
  var SIG_RISK_TXT = { high: '高', elevated: '偏高', none: '未特別升高' };

  /** SignalBundle.build 的結果快取（理由見 currentSignalBundle） */
  var signalBundleCache = { key: null, res: null };

  /**
   * 用「與研究員完全相同的那一份判讀」算出目前圖上的 bias。
   *
   * ── 為什麼不沿用 state.peaks ───────────────────────────────
   * state.peaks 只有見頂，沒有趨勢轉折、沒有綜合評分，
   * 用它推 bias 等於「只看一半的證據卻下一個完整的結論」。
   * 整合的意義就在於此：比對的兩邊必須是**同一個函式**算出來的。
   *
   * ── 為什麼要自己快取 ──────────────────────────────────────
   * SignalBundle.build 會把整條序列的 EMA/RSI 與峰值重算一遍。
   * 這支函式被 renderResearchDigest 呼叫，而後者掛在 drawChart 尾巴——
   * drawChart 在滑鼠移動時每一幀都會跑。不快取就是每次 hover 都
   * 重算 250 根 K 線的指標，畫面會明顯卡頓，而且沒人看得出原因。
   *
   * 快取鍵與 peakCacheKey 同構（代碼 + 長度 + 首尾時間戳）：
   * 換股、換時間區間、或收到新的一根 K 線，三者任一發生就失效。
   * 這比「記得在每個換股的地方清快取」可靠——那種寫法一定會漏。
   */
  function currentSignalBundle() {
    var full = (state.kline && state.kline.candles && state.kline.candles.length)
      ? state.kline.candles
      : (state.data && state.data.series && state.data.series.daily) || null;
    if (!full || full.length < 30) return null;

    var SB = typeof window !== 'undefined' ? window.SignalBundle : null;
    if (!SB || typeof SB.build !== 'function') return null;

    var a = full[0] || {};
    var b = full[full.length - 1] || {};
    var key = ['sb', currentDetailSymbol(), full.length, a.t, b.t].join('|');
    if (signalBundleCache.key === key) return signalBundleCache.res;

    /*
     * 只傳 bars，不傳 score／scoreLevel。
     *
     * 這裡刻意不帶評分，讓面板的判讀建立在「趨勢 + 見頂」這兩個
     * 圖上真的畫得出來的訊號上——那是使用者眼睛能看到、能自己核對的部分。
     *
     * 研究員那一側不同：kline_signals 工具**接受**它自己傳入的 score，
     * 因此可能多出一條 'peak-vs-score' 衝突。這個不對稱是刻意的，
     * 且不會造成兩邊結論打架——評分衝突只往 conflicts 裡加一筆，
     * 不改寫 bias（見 signal-bundle.js 的 resolve：【與綜合評分的衝突】
     * 段落只 push 衝突，不重新指派 bias／risk）。
     * 摘要區塊的一致性比對讀的是 bias，所以兩邊比對仍然成立。
     */
    var res = SB.build({ bars: full });
    signalBundleCache.key = key;
    signalBundleCache.res = res;
    return res;
  }

  /** 目前圖上訊號的方向（給摘要區塊的一致性比對用）；取不到回 null */
  function currentSignalBias() {
    var b = currentSignalBundle();
    return b && b.bias ? b.bias : null;
  }

  /**
   * 估算 Y 軸刻度的最大字元長度，供 A4 動態計算 padR。
   * 取近期高點與現價的較大者——刻度上限就是這個量級。
   *
   * 注意這裡必須用**完整序列**的尾段，而非縮放後的可見區間：
   * padR 若隨縮放跳動，右側價格刻度會忽寬忽窄，整個繪圖區跟著位移。
   */
  function hiEstimate(series) {
    var m = -Infinity;
    for (var i = Math.max(0, series.length - 250); i < series.length; i++) {
      if (series[i].h > m) m = series[i].h;
    }
    var p = state.data && state.data.meta ? state.data.meta.price : null;
    if (isFinite(p) && p > m) m = p;
    return isFinite(m) ? m : 1;
  }

  /** 圓角矩形（不依賴 ctx.roundRect，舊版 Safari 沒有） */
  function roundRect(ctx, x, y, w, h, r) {    if (w <= 0 || h <= 0) return;
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  /**
   * B1：四層視覺樣式。層級靠「線寬 + 虛線節奏 + 透明度」區分，
   * 刻意不靠顏色——因為紅(#d92b2b)同時是「上漲」與「壓力」，
   * 綠(#0f9d58)同時是「下跌」與「支撐」，語義已飽和。
   * 必須定義在模組作用域：drawChart 與 drawLineLabels 兩邊都要用。
   */
  var TIER_STYLE = {
    L1:  { color: COLORS.l1,  lw: 2.0, dash: [] },            // 決策線：實線最粗
    L1T: { color: COLORS.l1t, lw: 1.6, dash: [6, 3] },        // 目標：長虛線
    L2:  { color: COLORS.l2,  lw: 1.2, dash: [5, 3] },        // 結構：中虛線
    L3:  { color: COLORS.l3,  lw: 1.0, dash: [2, 4], alpha: 0.45 }, // 參考：點線且淡
  };
  /** 繪製順序：數字越小越先畫（越靠底層） */
  var TIER_ORDER = { L3: 0, L2: 1, L1T: 2, L1: 3 };

  /**
   * B4：依容器寬度決定標籤詳略。
   *   ≥1024px：完整語義 + 價格，例「止損 331.80（跌破即失效）」
   *   640–1023px：語義 + 價格
   *   <640px：代號 + 價格，例「SL 331.80」
   */
  var TIER_CODE = {
    '進場上緣': 'EN↑', '進場下緣': 'EN↓', '止損': 'SL',
    '目標①': 'TP1', '目標②': 'TP2', 'POC': 'POC', 'VAH': 'VAH', 'VAL': 'VAL',
  };
  function labelMode() {
    var w = window.innerWidth;
    if (w >= 1024) return 'full';
    if (w >= 640) return 'mid';
    return 'short';
  }
  function buildLabel(ln) {
    var mode = labelMode();
    var code = TIER_CODE[ln.label] || (ln.label.length > 4 ? ln.label.slice(0, 4) : ln.label);
    var price = fmtPrice(ln.v);
    if (mode === 'full') {
      return ln.action ? (ln.label + ' ' + price + '（' + ln.action + '）')
        : (ln.label + ' ' + price);
    }
    if (mode === 'mid') {
      return ln.label + ' ' + price;
    }
    return code + ' ' + price;
  }

  function resolveLabelY(items, minY, maxY, minGap) {
    if (!items || !items.length) return items;
    var gap = minGap == null ? 14 : minGap;
    items.sort(function (a, b) { return a.y - b.y; });
    for (var i = 0; i < items.length; i++) {
      var prev = i > 0 ? items[i - 1].ty : -Infinity;
      var target = Math.max(items[i].y, prev + gap);
      items[i].ty = Math.max(minY, target);
    }
    var last = items[items.length - 1];
    if (last.ty > maxY) {
      last.ty = maxY;
      for (var j = items.length - 2; j >= 0; j--) {
        if (items[j].ty > items[j + 1].ty - gap) {
          items[j].ty = items[j + 1].ty - gap;
        }
      }
      if (items[0].ty < minY) {
        items[0].ty = minY;
        for (var k = 1; k < items.length; k++) {
          if (items[k].ty < items[k - 1].ty + gap) {
            items[k].ty = Math.min(maxY, items[k - 1].ty + gap);
          }
        }
      }
    }
    return items;
  }

  /**
   * 畫 AI 委員會裁決的兩條價位線（確認觸發 / 證偽停損）。
   * 線條與 __geom.committee 在此處繪製，左側膠囊交由 drawLeftEdgeLabels 統一避讓。
   */
  function drawCommitteeLevels(ctx, lines, yOf, padL, plotW, padT, plotH, hi, lo, outLabels) {
    var drawn = [];

    var specs = [
      { v: lines.trigger, key: 'cm-trigger', label: '確認', color: COLORS.l1, dash: [] },
      { v: lines.invalidation, key: 'cm-inval', label: '證偽', color: COLORS.down, dash: [] },
    ];

    for (var i = 0; i < specs.length; i++) {
      var sp = specs[i];
      var v = Number(sp.v);
      if (!isFinite(v) || v <= 0) continue;
      if (v > hi || v < lo) {
        drawn.push({ key: sp.key, v: v, offscreen: true });
        continue;
      }

      var y = Math.round(yOf(v)) + 0.5;

      ctx.save();
      ctx.strokeStyle = sp.color;
      ctx.lineWidth = 2;
      ctx.setLineDash(sp.dash);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();
      ctx.restore();

      var txt = sp.label + ' ' + fmtPrice(v);
      if (outLabels) {
        outLabels.push({ kind: 'cm', y: y, ty: y, color: sp.color, txt: txt });
      } else {
        ctx.save();
        ctx.font = '600 10px ui-monospace, monospace';
        var tw = ctx.measureText(txt).width;
        var boxW = tw + 10;
        var boxH = 15;
        var bx = padL + 4;
        var by = y - boxH - 2;
        if (by < padT) by = y + 3;
        ctx.fillStyle = sp.color;
        roundRect(ctx, bx, by, boxW, boxH, 3);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(txt, bx + 5, by + boxH / 2 + 0.5);
        ctx.restore();
      }

      drawn.push({ key: sp.key, v: v, y: y, label: sp.label });
    }

    if (state.chartGeom) state.chartGeom.committee = drawn;
    return drawn;
  }

  function drawLeftEdgeLabels(ctx, lines, cmLabelItems, yOf, padL, minY, maxY) {
    var items = [];
    (lines || []).forEach(function (ln) {
      var y = yOf(ln.v);
      items.push({ kind: 'ln', ln: ln, y: y, ty: y });
    });
    (cmLabelItems || []).forEach(function (cm) {
      items.push({ kind: 'cm', color: cm.color, txt: cm.txt, y: cm.y, ty: cm.ty });
    });
    if (!items.length) return;

    resolveLabelY(items, minY, maxY, 14);

    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    items.forEach(function (it) {
      if (it.kind === 'cm') {
        ctx.font = '600 10px ui-monospace, monospace';
        var twCm = ctx.measureText(it.txt).width;
        var boxW = twCm + 10;
        var boxH = 15;
        var bx = padL + 4;
        var by = it.ty - boxH / 2;
        if (Math.abs(it.ty - it.y) > 0.6) {
          ctx.save();
          ctx.globalAlpha = 0.45;
          ctx.strokeStyle = it.color;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(bx + boxW + 2, it.ty);
          ctx.lineTo(bx + boxW + 2, it.y);
          ctx.stroke();
          ctx.restore();
        }
        ctx.fillStyle = it.color;
        roundRect(ctx, bx, by, boxW, boxH, 3);
        ctx.fill();
        ctx.fillStyle = '#fff';
        ctx.fillText(it.txt, bx + 5, it.ty + 0.5);
        return;
      }

      var st = TIER_STYLE[it.ln.tier];
      var txt = buildLabel(it.ln);
      var labelX = padL + 6;
      ctx.font = '600 9.5px ui-monospace, monospace';
      var tw = ctx.measureText(txt).width;
      if (Math.abs(it.ty - it.y) > 0.6) {
        ctx.save();
        ctx.globalAlpha = 0.35;
        ctx.strokeStyle = st.color;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(labelX + tw + 2, it.ty);
        ctx.lineTo(labelX + tw + 2, it.y);
        ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.globalAlpha = 0.82;
      ctx.fillStyle = '#fff';
      roundRect(ctx, labelX - 3, it.ty - 6.5, tw + 6, 13, 3);
      ctx.fill();
      ctx.restore();
      ctx.globalAlpha = st.alpha || 1;
      ctx.fillStyle = st.color;
      ctx.fillText(txt, labelX, it.ty);
      ctx.globalAlpha = 1;
    });
    ctx.restore();
  }

  /**
   * 右側標籤統一避讓：合併 Fib 八階標籤與超出視口的決策線邊緣箭頭。
   */
  function drawRightEdgeLabels(ctx, fibItems, marks, padL, plotW, padT, plotH, hi, lo) {
    var items = [];
    var right = padL + plotW;
    (fibItems || []).forEach(function (f) {
      items.push({ kind: 'fib', y: f.y, ty: f.y, label: f.label, empha: f.empha });
    });

    var up = (marks || []).filter(function (m) { return m.v > hi; })
      .sort(function (a, b) { return b.v - a.v; });
    var dn = (marks || []).filter(function (m) { return m.v < lo; })
      .sort(function (a, b) { return a.v - b.v; });

    var addEdge = function (list, isTop) {
      var cap = 3;
      list.slice(0, cap).forEach(function (m, i) {
        var y = isTop ? padT + 8 + i * 15 : padT + plotH - 8 - i * 15;
        var solid = (m.tier === 'L1' || m.tier === 'L1T');
        var txt = (isTop ? '▲ ' : '▼ ') + (m.action === '跌破即失效' ? 'SL' : (TIER_CODE[m.label] || m.label)) + ' ' + fmtPrice(m.v);
        items.push({ kind: 'edge', y: y, ty: y, txt: txt, solid: solid });
      });
      if (list.length > cap) {
        var y2 = isTop ? padT + 8 + cap * 15 : padT + plotH - 8 - cap * 15;
        items.push({ kind: 'edgeMore', y: y2, ty: y2, txt: '+' + (list.length - cap) });
      }
    };
    addEdge(up, true);
    addEdge(dn, false);

    if (!items.length) return;
    resolveLabelY(items, padT + 8, padT + plotH - 8, 14);

    ctx.save();
    ctx.textBaseline = 'middle';
    items.forEach(function (it) {
      if (it.kind === 'fib') {
        ctx.font = '10px ui-monospace, monospace';
        ctx.textAlign = 'left';
        var twF = ctx.measureText(it.label).width;
        if (Math.abs(it.ty - it.y) > 0.6) {
          ctx.save();
          ctx.globalAlpha = 0.4;
          ctx.strokeStyle = it.empha ? COLORS.fibEmph : COLORS.fib;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(right - twF - 7, it.ty);
          ctx.lineTo(right - twF - 12, it.y);
          ctx.stroke();
          ctx.restore();
        }
        ctx.fillStyle = 'rgba(255,255,255,.85)';
        ctx.fillRect(right - twF - 6, it.ty - 7, twF + 5, 13);
        ctx.fillStyle = it.empha ? COLORS.fibEmph : COLORS.fib;
        ctx.fillText(it.label, right - twF - 3, it.ty);
        return;
      }
      var x = right - 14;
      ctx.font = '600 9px ui-monospace, monospace';
      ctx.textAlign = 'right';
      if (it.kind === 'edgeMore') {
        ctx.fillStyle = 'rgba(100,116,139,.75)';
        ctx.fillText(it.txt, x, it.ty);
        return;
      }
      var twE = ctx.measureText(it.txt).width;
      ctx.fillStyle = it.solid ? 'rgba(29,78,216,.92)' : 'rgba(100,116,139,.92)';
      roundRect(ctx, x - twE - 8, it.ty - 7, twE + 10, 14, 4);
      ctx.fill();
      ctx.fillStyle = '#fff';
      ctx.fillText(it.txt, x, it.ty + 0.5);
    });
    ctx.restore();
  }


  /**
   * 從 advancedTools 取出圖表需要的資料
   *
   * 這裡有一個容易錯的對應關係：後端算 FVG 用「全部 K 線」（lookback 120），
   * 而圖表只畫最近 250 根。FVG 的 barsAgo 是「距最後一根幾根」，
   * 所以換算成圖表索引就是 n - 1 - barsAgo。用這個方式對齊，
   * 不管後端 lookback 幾根都正確，不需要兩邊共用常數。
   */
  function advChartData(d, seriesLen) {
    var out = { vp: null, fvg: null };
    var at = d && d.advancedTools;
    if (!at || !at.modules) return out;

    at.modules.forEach(function (m) {
      if (!m.available || !m.data) return;

      if (m.key === 'vrvp') {
        var prof = m.data.profile || [];
        var val = prof.filter(function (b) { return b.volume > 0; });
        if (!val.length) return;
        var maxV = 0;
        val.forEach(function (b) { if (b.volume > maxV) maxV = b.volume; });
        out.vp = {
          poc: m.data.poc, vah: m.data.vah, val: m.data.val,
          profile: prof, maxV: maxV,
        };
      }

      if (m.key === 'fvg') {
        // 只畫未回補的缺口（已回補的畫上去只會變成雜訊），
        // 且只保留落在圖表可見範圍內的，避免右側延伸帶互相重疊。
        //
        // seriesLen 由呼叫方傳入「本幀實際繪製的序列長度」：
        // 預設是 250，切換到 5y 時會是 1200+。barsAgo 是相對最後一根的
        // 距離，所以 n 必須是「完整序列」的長度，不能是縮放後的可見根數。
        var n = seriesLen != null ? seriesLen
          : (d.series && d.series.daily ? d.series.daily.length : 0);
        out.fvg = (m.data.active || [])
          .map(function (g) {
            var idx = n - 1 - (g.barsAgo || 0);
            return { lower: g.lower, upper: g.upper, direction: g.direction, fromIdx: idx, fillRatio: g.fillRatio, label: g.label };
          })
          .filter(function (g) { return g.fromIdx >= 0 && g.fromIdx < n; });
      }
    });

    return out;
  }

  /** 成交量分佈：從左側（或右側）往內長的橫向柱狀，附 POC / VAH / VAL */
  function drawVolumeProfile(ctx, vp, yOf, padL, plotW, padT, plotH) {
    if (!vp || !vp.profile || !vp.profile.length || !vp.maxV) return;

    // 柱狀最寬佔繪圖區 18%，太寬會遮住 K 線，太窄看不出形狀
    var maxBarW = Math.min(plotW * 0.18, 96);
    /**
     * 靠「左側」往右長，而不是右側。
     *
     * 原因：FVG 區間帶是從缺口形成處「向右延伸到最新一根」，
     * 佔用的是畫面右半部。若成交量分佈也貼右側，兩者會疊在同一塊
     * 區域互相蓋掉（實測 FVG 的紅色填充被柱狀圖蓋成紫色）。
     * 慣例上 TradingView 的 Volume Profile 也預設畫在左側，
     * 左 VP + 右 FVG 正好分工，視覺上互不干擾。
     */
    var left = padL;

    ctx.save();
    vp.profile.forEach(function (bin) {
      if (!(bin.volume > 0)) return;
      var w = (bin.volume / vp.maxV) * maxBarW;
      if (w < 0.6) return;      // 極細的格省略，避免糊成一團

      var yTop = yOf(bin.to);
      var yBot = yOf(bin.from);
      var h = Math.max(1, Math.abs(yBot - yTop));

      var fill = bin.isPOC ? COLORS.vpBarPOC
        : bin.inVA ? COLORS.vpBarVA
          : COLORS.vpBar;
      ctx.fillStyle = fill;
      ctx.fillRect(left, Math.min(yTop, yBot), w, h);
    });

    // POC / VAH / VAL 的「線」不在這裡畫。
    // 舊版在此自行繪製三條線＋左側標籤，但同一價位又會被 pushLine() 以 L2
    // 再壓一次，結果是：同價位兩條線、兩處標籤，且這裡的版本繞過 B2 配額，
    // 讓「最多 5 條水平線」的約束形同失效（實測畫出 6 條以上）。
    // 現在只保留籌碼柱（L4 背景），線與標籤統一由 L1/L2 層級系統輸出，
    // 才能同時受 A6 視口裁切與 B2 配額管轄。
    ctx.restore();
  }

  /** FVG：從缺口形成的那根 K 線起，向右延伸成區間帶 */
  function drawFVG(ctx, gaps, xOf, yOf, padL, plotW, padT, plotH) {
    if (!gaps || !gaps.length) return;

    var right = padL + plotW;
    ctx.save();
    gaps.forEach(function (g) {
      if (!isFinite(g.lower) || !isFinite(g.upper)) return;

      var yTop = yOf(g.upper);
      var yBot = yOf(g.lower);
      if (yTop > padT + plotH || yBot < padT) return;   // 完全在畫面外

      var x = Math.max(padL, xOf(g.fromIdx));
      var w = right - x;
      if (w <= 1) return;

      var bull = g.direction === 'bullish';
      ctx.fillStyle = bull ? COLORS.fvgBull : COLORS.fvgBear;
      ctx.fillRect(x, Math.min(yTop, yBot), w, Math.max(1, Math.abs(yBot - yTop)));

      // 上下邊界線（虛線），讓區間的上下沿看得出來
      ctx.strokeStyle = bull ? COLORS.fvgBullEdge : COLORS.fvgBearEdge;
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      [yTop, yBot].forEach(function (y) {
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(right, y);
        ctx.stroke();
      });
      ctx.setLineDash([]);

      // 已回補比例：用一小段實線標在起點，一眼看出這個缺口被吃掉多少
      if (g.fillRatio > 0) {
        var full = Math.abs(yBot - yTop);
        var fh = full * Math.min(1, g.fillRatio);
        var fromBottom = bull;   // 看漲缺口由上方回補，看跌由下方回補
        var fy = fromBottom ? Math.min(yTop, yBot) : Math.min(yTop, yBot) + full - fh;
        ctx.fillStyle = bull ? 'rgba(217,43,43,.30)' : 'rgba(15,157,88,.30)';
        ctx.fillRect(x, fy, Math.min(14, w), Math.max(1, fh));
      }
    });
    ctx.restore();
  }

  function hline(ctx, y, x1, x2, color) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(x1, y);
    ctx.lineTo(x2, y);
    ctx.stroke();
  }

  function linePlot(ctx, data, xOf, yOf, color, lw, dash) {
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    if (dash && dash.length) ctx.setLineDash(dash);
    ctx.beginPath();
    var started = false;
    for (var i = 0; i < data.length; i++) {
      if (data[i] == null) { started = false; continue; }
      var x = xOf(i), y = yOf(data[i]);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    if (dash && dash.length) ctx.setLineDash([]);
  }

  /* ==================== 四工具圖層（五均線／Fib／通道／缺口） ==================== */
  /**
   * 為什麼這四個圖層要存在
   * ========================
   *
   * 跨市場共振頁（#/confluence）用的是「四工具」判讀法：五均線、八階
   * 斐波那契、平行通道、缺口與 Inside Bar。但個股 K 線頁原本只有
   * 「MA5/10/20/60 + 支撐壓力 + FVG」，等於兩張圖教使用者兩套語言。
   *
   * 使用者要的是「同一套方法套進所有互動圖表」，所以這裡把四工具
   * 搬進個股圖。**所有計算都走 CMTools（/lib/cm-tools.js）**，
   * 不在此另寫一份——否則同一根 K 線在兩張圖上會有兩個 Fib 錨點，
   * 而兩張圖都看起來合理。這正是 lib/trend-core.js 當年被抽出來的
   * 同一個理由，只是這次的後果更明顯（兩張圖擺在一起就能對照）。
   *
   * ── 這四個圖層預設全部關閉 ──────────────────────────────
   * 理由有兩個：
   *   ① 既有預設（均線 + 支撐壓力 + 籌碼 + FVG + 趨勢）是已經被
   *      測試鎖定、也被使用者習慣的樣貌，不能因為新增功能就變臉。
   *   ② 八階 Fib 是 8 條水平線、通道是 3 條斜線、缺口是數個框——
   *      全部預設開啟會把 K 線淹掉。四工具是「要主動打開來看的
   *      診斷工具」，不是常駐背景。
   *
   * 想一次看到四工具，用「四工具」模式按鈕（見 MODES）。
   */

  /**
   * 四工具的 hover 說明。
   *
   * ── 只講「這根 K 線上的位置關係」，不重複判讀結論 ──────────
   * 圖表右側的判讀面板已經在講「多頭排列／黃金區」這些結論了。
   * hover 再講一次會變成兩處措辭，遲早不一致。
   * 這裡只回答兩個純幾何問題：
   *   · 現價落在哪一階 Fib 之間（不講支撐或壓力，那要看 leg）
   *   · 現價相對通道中軸偏多少（偏離中軸 = 短線過熱/過冷）
   *
   * ── 為什麼用 bar.c 而不是最後一根收盤 ────────────────────
   * 使用者 hover 的是某一根歷史 K 線，講「那時候」的位置才有意義。
   * 用最後一根收盤會變成「不管你指哪裡都在講今天」，很容易誤導。
   */
  function hoverCMLines(bar) {
    var g = state.chartGeom;
    var cm = g && g.cm;
    if (!cm || !bar) return '';
    var out = '';
    var price = bar.c;

    /* ---- Fib：找出這根收盤落在哪兩階之間 ---- */
    if (state.overlays.fib && cm.fib && cm.fib.levels) {
      var keys = cm.fib.keys || [];
      var pairs = [];
      keys.forEach(function (k) {
        var v = cm.fib.levels[k];
        if (v != null && isFinite(v)) pairs.push({ k: k, v: v });
      });
      /* 階數由高到低（0 是高點、1 是低點） */
      pairs.sort(function (a, b) { return b.v - a.v; });
      if (pairs.length >= 2) {
        var where = null;
        for (var i = 0; i < pairs.length - 1; i++) {
          if (price <= pairs[i].v && price >= pairs[i + 1].v) {
            where = pairs[i].k + ' – ' + pairs[i + 1].k;
            break;
          }
        }
        if (!where) {
          where = price > pairs[0].v
            ? '高於 0 階（' + fmtPrice(pairs[0].v) + '）'
            : '低於 1 階（' + fmtPrice(pairs[pairs.length - 1].v) + '）';
        }
        out += '<br><span style="opacity:.75">Fib 區間 </span>' + where;
      }
    }

    /* ---- 通道：這根收盤相對中軸偏離多少 ---- */
    if (state.overlays.chan && cm.channel && cm.channel.mid) {
      var idx = g.series.indexOf(bar);
      var mid = (idx >= 0 && idx < cm.channel.mid.length) ? cm.channel.mid[idx] : null;
      if (mid != null && isFinite(mid) && mid !== 0) {
        var dev = ((price - mid) / mid) * 100;
        var side = dev >= 0 ? '中軸上' : '中軸下';
        out += '<br><span style="opacity:.75">通道 </span>' + side
          + ' ' + Math.abs(dev).toFixed(2) + '%';
      }
    }

    /* ---- 缺口：這根收盤是否落在某個未回補缺口內 ---- */
    if (state.overlays.gaps && cm.gaps && cm.gaps.length) {
      var hit = null;
      cm.gaps.forEach(function (gp) {
        if (price >= gp.bottom && price <= gp.top) hit = gp;
      });
      if (hit) {
        out += '<br><span style="opacity:.75">位於</span> '
          + (hit.dir === 'up' ? '向上' : '向下') + '缺口 '
          + fmtPrice(hit.bottom) + '~' + fmtPrice(hit.top);
      }
    }

    /* ---- 五均線：收盤在 EMA8 上或下（多空第一道分界） ---- */
    if (state.overlays.cmma && cm.ma) {
      var idx2 = g.series.indexOf(bar);
      var e8 = (idx2 >= 0 && cm.ma.ema8Arr) ? cm.ma.ema8Arr[idx2] : null;
      var e21 = (idx2 >= 0 && cm.ma.ema21Arr) ? cm.ma.ema21Arr[idx2] : null;
      if (e8 != null && e21 != null && isFinite(e8) && isFinite(e21)) {
        out += '<br><span style="opacity:.75">EMA8／21 </span>'
          + (price >= e8 ? '在上' : '在下') + '／'
          + (e8 >= e21 ? '多排' : '空排');
      }
    }

    return out;
  }

  /**
   * 把四工具算出來（帶快取）。
   *
   * ── 為什麼要快取 ────────────────────────────────────────────
   * drawChart 在 hover 時會高頻重繪（每次 mousemove），而
   * buildChannel 內含 O(n·w) 的峰偵測、detectGaps 是 O(n²) 的
   * 未回補掃描。250 根下還撐得住，但 5y 區間（1200+ 根）的
   * detectGaps 會變成 144 萬次比較——每 move 一次畫一次。
   *
   * 快取鍵包含「序列長度 + 頭尾時間戳 + 可見範圍 + 三檔缺口幅度」，
   * 任一改變就重算。因為這些就是四工具的全部輸入。
   */
  function cmCacheKey(series, full, viewStart, viewCount) {
    if (!series || !series.length) return '';
    var a = series[0], b = series[series.length - 1];
    return [
      series.length,
      a && a.t, b && b.t,
      full ? full.length : 0,
      viewStart, viewCount,
    ].join('|');
  }

  function computeCMTools(series, full, viewStart, viewCount) {
    if (!window.CMTools) return null;
    var key = cmCacheKey(series, full, viewStart, viewCount);
    if (state.cm && state.cm.key === key) return state.cm.data;

    var closesAll = null;
    var offset = 0;
    if (full && full.length && full.length !== series.length) {
      closesAll = full.map(function (x) { return x.c; });
      offset = viewStart;
    } else if (full && full.length) {
      closesAll = full.map(function (x) { return x.c; });
      offset = 0;
    }

    var data = null;
    try {
      data = window.CMTools.fourTools(series, {
        closesAll: closesAll,
        offset: offset,
      });
    } catch (e) {
      /**
       * 四工具算不出來不能讓整張圖消失。
       * 這是「附加診斷層」，主圖（K 線、均線、決策線）必須照常。
       */
      data = null;
    }
    state.cm = { key: key, data: data };
    return data;
  }

  /**
   * ① 五均線（EMA8 / EMA21 / SMA50 / SMA100 / SMA200）。
   *
   * 與現有 `ma` 圖層（MA5/10/20/60）**並存不取代**。
   * 理由：MA5/10/20/60 是「短中線節奏」，四工具的五均線是
   * 「多空排列判讀」（EMA8>EMA21>SMA50>SMA100>SMA200 才是完全多頭）。
   * 兩組回答的問題不同，硬要合併會讓原本习惯 MA20 的人找不到線。
   */
  function drawCMMa(ctx, ma, xOf, yOf, n, padL, plotW, padT, plotH) {
    if (!ma) return;
    var defs = [
      { arr: ma.ema8Arr, p: 'EMA8', color: COLORS.cEma8, lw: 1.4 },
      { arr: ma.ema21Arr, p: 'EMA21', color: COLORS.cEma21, lw: 1.4 },
      { arr: ma.sma50Arr, p: 'SMA50', color: COLORS.cSma50, lw: 1.3 },
      { arr: ma.sma100Arr, p: 'SMA100', color: COLORS.cSma100, lw: 1.3 },
      /* SMA200 加粗：年線是多空分界，視覺上必須最容易被找到 */
      { arr: ma.sma200Arr, p: 'SMA200', color: COLORS.cSma200, lw: 2.2 },
    ];
    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();
    defs.forEach(function (d) {
      if (!d.arr || !d.arr.length) return;
      linePlot(ctx, d.arr, xOf, yOf, d.color, d.lw, []);
    });
    ctx.restore();
  }

  /**
   * ② 八階斐波那契。
   *
   * ── 從「錨點往右延伸」改成「橫貫全寬」────────────────────
   * Python 版用 ax.hlines(xmin=ref_idx)，線只從錨點往右延伸幾根。
   * 在那張 2075px 寬的總圖上還看得出，但搬到 787px 的子圖後
   * 只剩 20–79px，實測稽核判定「8 階水平線 0 條」——等於沒畫。
   * 交易平台的慣例本來就是橫貫全寬，這裡照慣例。
   *
   * ── 落在 Y 軸外的階數 ────────────────────────────────────
   * Y 軸範圍只由 K 線高低點決定（規格 A6：技術位不得壓縮 K 線）。
   * 強行把 8 階全納入會把 K 線壓成細帶。所以框外的階數改在
   * 上下邊緣標一個箭頭價位，讓「8 階完整」的資訊不丟。
   */
  function drawFib(ctx, fib, xOf, yOf, n, padL, plotW, padT, plotH, lo, hi, outRightLabels) {
    var counts = { top: 0, bot: 0 };
    if (!fib || !fib.levels || !fib.anchor) return counts;
    var keys = fib.keys || ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1'];
    var right = padL + plotW;
    var bottom = padT + plotH;
    var offTop = [];
    var offBot = [];

    ctx.save();
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    keys.forEach(function (k) {
      var price = fib.levels[k];
      if (price == null || !isFinite(price)) return;
      var y = yOf(price);
      if (y < padT - 2) { offTop.push({ k: k, price: price }); return; }
      if (y > bottom + 2) { offBot.push({ k: k, price: price }); return; }

      var empha = (k === '0.5' || k === '0.618');
      ctx.strokeStyle = empha ? COLORS.fibEmph : COLORS.fib;
      ctx.lineWidth = empha ? 1.4 : 1;
      if (!empha) ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.setLineDash([]);

      var label = k + '  ' + fmtPrice(price);
      if (outRightLabels) {
        outRightLabels.push({ y: y, label: label, empha: empha });
      } else {
        var tw = ctx.measureText(label).width;
        ctx.fillStyle = 'rgba(255,255,255,.82)';
        ctx.fillRect(right - tw - 6, y - 7, tw + 5, 13);
        ctx.fillStyle = empha ? COLORS.fibEmph : COLORS.fib;
        ctx.fillText(label, right - tw - 3, y);
      }
    });

    /* 框外階數：上下邊緣各標最近兩階，帶箭頭表示「在更上面／下面」 */
    var topShown = offTop.slice(-2);
    var botShown = offBot.slice(0, 2);
    counts.top = topShown.length;
    counts.bot = botShown.length;
    topShown.forEach(function (o, i) {
      ctx.fillStyle = COLORS.fib;
      ctx.fillText('↑ ' + o.k + ' ' + fmtPrice(o.price), padL + 3 + i * 78, padT + 8);
    });
    botShown.forEach(function (o, i) {
      ctx.fillStyle = COLORS.fib;
      ctx.fillText('↓ ' + o.k + ' ' + fmtPrice(o.price), padL + 3 + i * 78, bottom - 8);
    });

    /* 錨點起算線：一條短的白線標出「較晚那一端」在哪根，不然 8 階沒有起點 */
    var refIdx = fib.anchor.refIdx;
    if (refIdx >= 0 && refIdx < n) {
      ctx.strokeStyle = COLORS.fibEmph;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(xOf(refIdx), padT);
      ctx.lineTo(xOf(refIdx), padT + 8);
      ctx.stroke();
    }
    ctx.restore();
    return counts;
  }

  /**
   * ③ 平行通道（轉折點包絡線版）。
   *
   * 上軌與下軌都各自錨定在 pivot 上（上升通道連兩個顯著低點為下軌，
   * 上軌平行上移到區間最高點）；中軸為兩軌中點，畫白色虛線。
   *
   * **startIdx 之前是 null**，`linePlot` 遇到 null 會斷線重起，
   * 所以左半邊自然不會有線 —— 這就是規格要求的「不能有左半邊懸空」。
   * 絕對不要在這裡把 null 補成 0 或補成第一根的值，
   * 那會畫出一條橫貫全寬的假線，看起來像懸空的通道。
   */
  function drawChannel(ctx, ch, xOf, yOf, n, padL, plotW, padT, plotH) {
    if (!ch || !ch.upper || !ch.upper.length) return;

    /* 實際有線的起點（null 不算） */
    var first = -1;
    for (var i = 0; i < n; i++) {
      if (ch.upper[i] != null) { first = i; break; }
    }
    if (first < 0) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();
    /* 半透明填充：震盪箱體填起來會像另一條支撐壓力帶，故只填斜向通道 */
    if (ch.kind !== 'range') {
      bandArea(ctx, ch.upper, ch.lower, xOf, yOf, n, 'rgba(29,78,216,.055)');
    }
    linePlot(ctx, ch.upper, xOf, yOf, COLORS.channel, 1.5, []);
    linePlot(ctx, ch.lower, xOf, yOf, COLORS.channel, 1.5, []);
    /* 規格第 3 點：加上白色／灰色虛線中軸 */
    linePlot(ctx, ch.mid, xOf, yOf, COLORS.channelMid, 1.1, [6, 4]);

    /* 起點標一個小圓點，讓「通道從這裡開始」看得出來 */
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    var y0 = yOf(ch.upper[first]);
    if (isFinite(y0)) {
      ctx.fillStyle = COLORS.channel;
      ctx.beginPath();
      ctx.arc(xOf(first), y0, 2.4, 0, Math.PI * 2);
      ctx.fill();
      var tag = ch.kind === 'up' ? '上升通道'
        : ch.kind === 'down' ? '下降通道'
          : '近期通道';
      var tw = ctx.measureText(tag).width;
      var ty0 = Math.max(padT + 8, Math.min(padT + plotH - 8, y0));
      ctx.fillStyle = 'rgba(255,255,255,.85)';
      ctx.fillRect(xOf(first) + 5, ty0 - 7, tw + 4, 13);
      ctx.fillStyle = COLORS.channel;
      ctx.fillText(tag, xOf(first) + 7, ty0);
    }
    ctx.restore();
  }

  /**
   * ④ 缺口與 Inside Bar。
   */
  function drawGapsAndIB(ctx, tools, xOf, yOf, n, padL, plotW, padT, plotH) {
    if (!tools) return;
    var right = padL + plotW;
    var bottomY = padT + plotH;

    ctx.save();
    ctx.beginPath();
    ctx.rect(padL, padT, plotW, plotH);
    ctx.clip();
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    var placedLabels = [];
    (tools.gaps || []).forEach(function (g) {
      if (g.idx == null || g.idx < 0 || g.idx >= n) return;
      var yTop = yOf(g.top);
      var yBot = yOf(g.bottom);
      if (yTop > bottomY || yBot < padT) return;

      var up = g.dir === 'up';
      var x = xOf(g.idx);
      var w = Math.max(2, right - x);

      var span = Math.min(w, Math.max(18, (right - padL) * 0.42));
      ctx.strokeStyle = up ? COLORS.gapUp : COLORS.gapDown;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(x, Math.min(yTop, yBot), span, Math.max(2, Math.abs(yBot - yTop)));
      ctx.setLineDash([]);

      var txt = (up ? '↑缺 ' : '↓缺 ') + fmtPrice(g.size);
      var tw = ctx.measureText(txt).width;
      var lx = Math.min(right - tw - 3, x + 2);
      var ly = Math.max(padT + 7, Math.min(bottomY - 7, Math.min(yTop, yBot) - 6));
      for (var p = 0; p < placedLabels.length; p++) {
        var b = placedLabels[p];
        if (lx < b.x1 + 3 && lx + tw > b.x0 - 3 && Math.abs(ly - b.y) < 12) {
          ly = Math.min(bottomY - 7, b.y + 12);
        }
      }
      var clashes = placedLabels.some(function (b) {
        return lx < b.x1 + 2 && lx + tw > b.x0 - 2 && Math.abs(ly - b.y) < 11;
      });
      if (!clashes) {
        placedLabels.push({ x0: lx, x1: lx + tw, y: ly });
        ctx.fillStyle = up ? COLORS.gapUp : COLORS.gapDown;
        ctx.fillText(txt, lx, ly);
      }
    });

    /* Inside Bar：青色三角，畫在 K 線下方（不遮實體） */
    (tools.insideBars || []).forEach(function (idx) {
      if (idx == null || idx < 0 || idx >= n) return;
      var x = xOf(idx);
      ctx.fillStyle = COLORS.ib;
      ctx.beginPath();
      ctx.moveTo(x, bottomY - 16);
      ctx.lineTo(x - 4, bottomY - 8);
      ctx.lineTo(x + 4, bottomY - 8);
      ctx.closePath();
      ctx.fill();
    });

    ctx.restore();
  }

  function bandArea(ctx, upper, lower, xOf, yOf, n, fill) {
    ctx.fillStyle = fill;
    ctx.beginPath();
    var started = false;
    for (var i = 0; i < n; i++) {
      if (upper[i] == null) continue;
      var x = xOf(i), y = yOf(upper[i]);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    }
    for (var j = n - 1; j >= 0; j--) {
      if (lower[j] == null) continue;
      ctx.lineTo(xOf(j), yOf(lower[j]));
    }
    ctx.closePath();
    ctx.fill();
  }

  function fmtPrice(v) {
    if (v >= 1000) return v.toFixed(0);
    if (v >= 100) return v.toFixed(1);
    if (v >= 10) return v.toFixed(2);
    return v.toFixed(3);
  }

  /**
   * hover 時補上「這根 K 線」與進階技術位的關係
   *
   * 純線圖看得到位置，但看不出「相對關係」。這裡直接算給你看：
   * 收盤價在不在價值區內、有沒有落在某個未回補缺口裡。
   * 這些判斷只用來輔助閱讀，不改變任何分析結論。
   */
  function hoverAdvLines(d, bar) {
    var at = d && d.advancedTools;
    if (!at || !at.modules) return '';
    var out = '';

    at.modules.forEach(function (m) {
      if (!m.available || !m.data) return;

      if (m.key === 'vrvp' && state.overlays.vp) {
        var vp = m.data;
        if (vp.vah == null || vp.val == null) return;
        var inside = bar.c >= vp.val && bar.c <= vp.vah;
        out += '<br><span style="opacity:.75">價值區 </span>'
          + (inside ? '區內' : bar.c > vp.vah ? '在上方' : '在下方')
          + '<span style="opacity:.5"> / POC ' + fmtPrice(vp.poc) + '</span>';
      }

      if (m.key === 'fvg' && state.overlays.fvg) {
        var hit = null;
        (m.data.active || []).forEach(function (g) {
          if (bar.c >= g.lower && bar.c <= g.upper) hit = g;
        });
        if (hit) {
          out += '<br><span style="opacity:.75">位於</span> '
            + (hit.direction === 'bullish' ? '看漲' : '看跌') + ' FVG '
            + fmtPrice(hit.lower) + '~' + fmtPrice(hit.upper);
        }
      }
    });

    return out;
  }

  function renderLegend(d, maSeries) {
    var items = [];
    /*
     * 均線圖例（回饋 #28）：**全部列出，但關掉的那幾條變灰、且可點**。
     *
     * 為什麼不「畫哪幾條就只列哪幾條」：
     *   那樣使用者永遠不知道 MA5/MA10 存在，也就無從打開。
     *   而且圖例會隨開關忽長忽短，版面會跳。
     *
     * 為什麼可點：
     *   既然預設只留 20/60 是「替他決定」，就必須給他一秒鐘改回來的方法。
     *   在圖例上點一下，比回頭去翻圖層面板找「均線」再想辦法細選快得多。
     *
     * 灰掉的用 opacity 而不是刪掉：它同時是「這裡有一條你沒開的線」的提示。
     *
     * ── 為什麼不再用 `if (state.overlays.ma)` 包住（v1.0.94）────────
     * 這裡原本是 `if (state.overlays.ma) maSeries.forEach(...)`，
     * 意思是「均線圖層關掉時，連圖例開關也一起收起來」。
     *
     * 那個條件在 v1.0.93 之後變成死路：`6feaba1`（自訂工具組）讓
     * `initGroup()` 在載入時**自動套用「結構」預設**，而該預設是
     * `ma: false`。於是任何人第一次打開個股頁，狀態就是 ma=false，
     * 圖例上的 MA 開關**從來沒有被渲染過**。
     *
     * 代價是回饋 #28 的整個設計失效：文件說「在圖例上點一下就能改回來」，
     * 但畫面上根本沒有那幾個可按的字。而兩件事都長得像「設計如此」——
     * `33bd67b` 同時加了 `tests/e2e-legend-position.cjs` 去守這個開關，
     * 測試紅了，但因為它跟同一個 commit 的其他 78 條一起看，沒人注意到
     * 「這條紅的是被下一個 commit 弄壞的」。
     *
     * 現在無條件渲染：均線關著時四個開關是灰的（.is-off），點一下就開。
     * 這才是原本註解寫的語意 —— 「全部列出，但關掉的變灰」。
     * 附帶好處：圖例項目數不會隨開關忽長忽短，版面不再跳。
     */
    maSeries.forEach(function (m) {
      var on = maVisible(m.p);
      items.push('<span class="lg-ma' + (on ? '' : ' is-off') + '" data-ma="' + m.p + '"'
        + ' role="button" tabindex="0" title="'
        + (on ? '點一下隱藏 MA' : '點一下顯示 MA') + m.p + '">'
        + '<i class="lg-line" style="background:' + m.color + '"></i>MA' + m.p + '</span>');
    });
    /**
     * 趨勢圖例。
     *
     * 只在「真的有算出信號」時才顯示——資料不足 50 根時畫一條不存在的線
     * 比不畫更糟。`state.trend` 是 computeTrend 寫入的快取，這裡只是讀。
     */
    if (state.overlays.trend && state.trend && state.trend.ok) {
      items.push('<span style="color:' + TREND_STYLE.emaFast + '"><i class="lg-line" style="background:' + TREND_STYLE.emaFast + '"></i>EMA' + TREND_CFG.emaFast + '</span>');
      items.push('<span style="color:' + TREND_STYLE.emaSlow + '"><i class="lg-line" style="background:' + TREND_STYLE.emaSlow + '"></i>EMA' + TREND_CFG.emaSlow + '</span>');
      items.push('<span style="color:' + TREND_STYLE.maLong + '"><i class="lg-dash"></i>MA' + TREND_CFG.maLong + '</span>');
      items.push('<span style="color:' + signalColor('UP') + '"><b>▲</b>' + TREND_CFG.labelUp + '</span>');
      items.push('<span style="color:' + signalColor('DOWN') + '"><b>▼</b>' + TREND_CFG.labelDown + '</span>');
    }
    if (state.overlays.boll) items.push('<span style="color:' + COLORS.boll + '"><i class="lg-dash"></i>布林通道 20,2</span>');
    /**
     * 見頂信號圖例。
     *
     * 四種型態各列一項，並且**照可靠度排序列出**（結構破壞 → 趨勢破線 →
     * 過熱噴出 → 失敗突破）。顏色深淺與排序一致，讓「越深越可靠」
     * 這件事在圖例上就能看出來，不必去猜。
     *
     * 只在真的畫了箭頭時才列（peak 有資料），否則圖例會出現
     * 「見頂」卻沒有任何箭頭，使用者會以為圖壞了。
     */
    if (state.overlays.peak && state.peaks && state.peaks.ok && state.peaks.peaks.length) {
      ['STRUCT', 'TREND', 'OVERHEAT', 'FAILED'].forEach(function (st) {
        var label = (window.PeakCore && window.PeakCore.PEAK_STAGES[st])
          ? window.PeakCore.PEAK_STAGES[st].label : st;
        items.push('<span style="color:' + peakColor(st) + '"><b>▼</b>' + label + '</span>');
      });
    }
    /**
     * 進場型態圖例。
     *
     * 只在「圖層開著 + 真的有命中」時才列。理由與見頂圖例相同：
     * 列了卻沒半個菱形，使用者會以為圖壞了。
     *
     * 四種型態各一項，順序照 PATTERN_ORDER（VCP → 高緊旗形 →
     * 回踩吞沒 → 威科夫震倉），也就是由「突破型」到「反轉型」。
     * 這個順序不是隨意的：它對應「訊號出現時趨勢的強度」，
     * 左邊最強、右邊最弱，讓圖例本身就是一張強度尺。
     */
    if (state.overlays.pattern && state.patterns && state.patterns.ok
        && state.patterns.marks && state.patterns.marks.length) {
      var ptCore = (typeof window !== 'undefined') ? window.PatternCore : null;
      var ptOrder = (ptCore && ptCore.PATTERN_ORDER) ? ptCore.PATTERN_ORDER : ['VCP', 'HTF', 'ENGULF', 'SPRING'];
      var ptTypes = (ptCore && ptCore.PATTERN_TYPES) ? ptCore.PATTERN_TYPES : {};
      var hitTypes = {};
      state.patterns.marks.forEach(function (m) { hitTypes[m.type] = true; });
      ptOrder.forEach(function (code) {
        if (!hitTypes[code]) return;
        var def = ptTypes[code] || {};
        items.push('<span style="color:' + (def.color || '#64748b') + '"><b>◆</b>'
          + (def.label || code) + '</span>');
      });
    }
    // 五級層級說明（規格書 B1）：以線寬／線型區分，不再用顏色承載語義
    items.push('<span class="lg-tier"><i class="lg-line" style="background:' + COLORS.l0 + ';height:2px"></i>現價（L0）</span>');
    if (state.overlays.levels) {
      items.push('<span class="lg-tier"><i class="lg-line" style="background:' + COLORS.l1 + ';height:2.5px"></i>決策線（L1）</span>');
      items.push('<span class="lg-tier"><i class="lg-line" style="background:' + COLORS.l1t + ';height:2px"></i>目標（L1-T）</span>');
    }
    if (state.overlays.vol) items.push('<span>下方柱狀為成交量</span>');
    if (state.overlays.vp) {
      items.push('<span><i class="lg-line" style="background:' + COLORS.l2 + '"></i>POC 控制點</span>');
      items.push('<span><i class="lg-dash" style="color:' + COLORS.l2 + '"></i>VAH 價值區上界</span>');
      items.push('<span><i class="lg-dash" style="color:' + COLORS.l2 + '"></i>VAL 價值區下界</span>');
      items.push('<span><i class="lg-box" style="background:' + COLORS.vpBarVA + '"></i>成交量分佈</span>');
    }
    if (state.overlays.levels) {
      items.push('<span><i class="lg-line" style="background:' + COLORS.l3 + ';opacity:.6"></i>支撐／壓力（L3）</span>');
    }
    if (state.overlays.fvg) {
      items.push('<span><i class="lg-box" style="background:' + COLORS.fvgBull + ';border-color:' + COLORS.fvgBullEdge + '"></i>看漲 FVG</span>');
      items.push('<span><i class="lg-box" style="background:' + COLORS.fvgBear + ';border-color:' + COLORS.fvgBearEdge + '"></i>看跌 FVG</span>');
    }
    /**
     * 四工具的圖例。
     *
     * 只在該層真的開了、且真的有算到東西時才列——圖例說「Fib 八階」
     * 但圖上一條都沒有（資料不足 2 根、錨點算不出來）比不列更糟。
     * `state.chartGeom.cm` 是本幀實際算出的結果，讀它最誠實。
     */
    var cmg = state.chartGeom && state.chartGeom.cm;
    if (state.overlays.cmma && cmg && cmg.ma) {
      items.push('<span style="color:' + COLORS.cEma8 + '"><i class="lg-line" style="background:' + COLORS.cEma8 + '"></i>EMA8</span>');
      items.push('<span style="color:' + COLORS.cEma21 + '"><i class="lg-line" style="background:' + COLORS.cEma21 + '"></i>EMA21</span>');
      items.push('<span style="color:' + COLORS.cSma50 + '"><i class="lg-line" style="background:' + COLORS.cSma50 + '"></i>SMA50</span>');
      items.push('<span style="color:' + COLORS.cSma100 + '"><i class="lg-line" style="background:' + COLORS.cSma100 + '"></i>SMA100</span>');
      items.push('<span style="color:' + COLORS.cSma200 + '"><i class="lg-line" style="background:' + COLORS.cSma200 + ';height:2.5px"></i>SMA200</span>');
    }
    if (state.overlays.fib && cmg && cmg.fib && cmg.fib.anchor) {
      items.push('<span style="color:' + COLORS.fibEmph + '"><i class="lg-line" style="background:' + COLORS.fibEmph + '"></i>Fib 0.5／0.618</span>');
      items.push('<span style="color:' + COLORS.fib + '"><i class="lg-dash" style="color:' + COLORS.fib + '"></i>Fib 其餘六階</span>');
    }
    if (state.overlays.chan && cmg && cmg.channel) {
      items.push('<span style="color:' + COLORS.channel + '"><i class="lg-line" style="background:' + COLORS.channel + '"></i>通道上下軌</span>');
      items.push('<span style="color:' + COLORS.channelMid + '"><i class="lg-dash" style="color:' + COLORS.channelMid + '"></i>通道中軸</span>');
    }
    if (state.overlays.gaps && cmg) {
      items.push('<span style="color:' + COLORS.gapUp + '"><i class="lg-dash" style="color:' + COLORS.gapUp + '"></i>向上缺口（支撐）</span>');
      items.push('<span style="color:' + COLORS.gapDown + '"><i class="lg-dash" style="color:' + COLORS.gapDown + '"></i>向下缺口（壓力）</span>');
      items.push('<span style="color:' + COLORS.ib + '"><b>▲</b>Inside Bar</span>');
    }
    /**
     * 消息層圖例（回饋 #21）。
     *
     * 只在「圖層開著 + 真的有對到 K 線的新聞」時才列。這個條件和前輩們
     * （見頂／進場型態）一致：列了卻一顆點都沒有，使用者會以為圖壞了，
     * 而實際上是「這檔最近沒新聞」——那句話應該由圖例說，不是由空白說。
     *
     * 兩種顏色分開列，因為紅色那顆是「重要」，灰色只是「有消息」。
     * 使用者要靠這張尺判斷該不該去讀，混成一項就沒有資訊了。
     */
    if (state.overlays.news && state.newsEvents && state.newsEvents.length) {
      items.push('<span style="color:#c0392b"><b>●</b>重要消息</span>');
      items.push('<span style="color:#5b7083"><b>●</b>一般消息</span>');
    }
    var lgEl = $('chartLegend');
    /*
     * ── 內容沒變就不要重寫（v1.0.94）─────────────────────────────
     * `renderLegend()` 現在也會在 hover 的「基礎層快取命中」早退分支
     * 被呼叫（為了讓消息層的圖例跟著 state 走，見 drawChart 裡那段
     * 說明）。但 hover 一秒可以觸發幾十次，而圖例內容在兩次 hover
     * 之間**通常完全沒變** —— 每次都 `innerHTML = ...` 等於每次
     * 都重建幾十個節點、丟掉它們的監聽器、再重新綁一次。
     *
     * 那不只是浪費：`tests/e2e-stage2-fixes.cjs` 用 MutationObserver
     * 守著「40 次 hover 零次重寫 #chartLegend」，而這條契約是對的 ——
     * hero 區每一次滑鼠移動都重建 DOM，在低階機上就是可見的掉幀。
     *
     * 比對字串而不是比對 items 陣列：innerHTML 才是真正被寫入的東西，
     * 而 join 的成本遠低於重建 DOM。
     */
    var html = items.join('');
    if (lgEl.innerHTML === html) return;
    lgEl.innerHTML = html;
    bindLegendMa(lgEl);
  }

  /**
   * 圖例上的均線開關（回饋 #28）。
   *
   * ── 為什麼每次重繪都重新綁 ───────────────────────────────
   * renderLegend() 用 innerHTML 整批換掉內容，舊節點與它的監聽器
   * 一起被丟掉。若不重綁，第一次點得動、之後就沒反應 ——
   * 而且沒有任何錯誤訊息，只會覺得「這個按鈕時好時壞」。
   *
   * ── 為什麼用委派而非逐個綁 ───────────────────────────────
   * 圖例項可能多達 20 個，逐個 addEventListener 是 20 個閉包；
   * 委派只要 1 個。而且用委派時，即使某次忘了呼叫這個函式，
   * 已存在的監聽器仍會處理新節點 —— 少一個失效模式。
   */
  function bindLegendMa(lgEl) {
    if (!lgEl || lgEl.__maBound) return;
    lgEl.__maBound = true;
    lgEl.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-ma]') : null;
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      toggleMa(Number(t.getAttribute('data-ma')));
    });
    /* 鍵盤也要能用：圖例項在 HTML 上是 role="button" tabindex="0"，
       沒有這一段它就只對滑鼠有反應，螢幕閱讀器使用者會遇到一個
       「說它是按鈕、按下去卻沒反應」的元素。 */
    lgEl.addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var t = e.target && e.target.closest ? e.target.closest('[data-ma]') : null;
      if (!t) return;
      e.preventDefault();
      toggleMa(Number(t.getAttribute('data-ma')));
    });
  }

  /* ==================== 趨勢信號的歷史表現 ==================== */
  /**
   * 回測統計的呈現。
   *
   * ── 這裡最容易做錯的一件事 ────────────────────────────────
   * 把「勝率」直接印出來，看起來專業，實際上會誤導。
   * 回測結果是：
   *   多頭 20 日勝率 57.7%，但同期基準（同檔股票非信號日）也有 55.2%。
   *   所以箭頭的真正價值是「+2.5% 的超額」，不是那個 57.7%。
   *   只寫 57.7%，使用者會以為「看到 ▲ 有 58% 會漲」，
   *   而大盤在那段時間本來就有 55% 在漲——那 58% 幾乎是借來的。
   *
   *   空頭更嚴重：20 日勝率 45.3% 看起來像「很準」（因為大家預期下跌），
   *   但基準是 44.7%——超額只有 +0.7%，統計上顯著、實務上接近雜訊。
   *   而且 60 日前瞻的超額是「負的」（−1.7%）。
   *   最致命的是：空頭信號後 20 日的原始平均報酬是 **+1.08%**，
   *   意思是真的照 ▼ 去做空，平均會虧 1.08%。
   *   所以 ▼ 只能讀成「短線轉弱」，絕不能當放空依據。
   *
   * 因此本區塊的設計原則是：
   *   1. 勝率與基準**並排**顯示，超額單獨列出——不讓使用者只看勝率。
   *   2. 多頭給 20 日；空頭**不給單一數字**，只給「是否優於基準」。
   *   3. 明確寫出「不做為放空依據」，並附上做空期望值。
   *   4. 每一步都有「樣本數」，讓使用者知道這是不是幾十筆的偶然。
   */

  /** 快取：整頁只抓一次。統計是批次產生的，同一份頁面生命週期內不會變。 */
  var trendStatsState = { loaded: false, data: null, error: null };

  /** 勝率顯示：0.5773 → "57.7%" */
  function ratePct(v) {
    if (v == null || !isFinite(v)) return '—';
    return (v * 100).toFixed(1) + '%';
  }

  /** 超額顯示：帶正負號，2 位小數（0.0245 → "+2.45%"） */
  function excessPct(v) {
    if (v == null || !isFinite(v)) return '—';
    var s = (v * 100).toFixed(2);
    return (v > 0 ? '+' : '') + s + '%';
  }

  /**
   * 把 z 值翻成「人話」。
   *
   * 為什麼不直接顯示 z：
   *   z = 4.66 對讀者沒有意義，而且很容易被當成「4.66% 的勝率」。
   *   這裡只分三級，並在標題上寫明是與**基準**比、不是與 50% 比。
   *
   *   這個區分是這次回測最重要的一個修正：
   *   對 50% 檢定，空頭 20 日會得到 z = −10.87（看起來「顯著地爛、該移除」）；
   *   對基準檢定，同一個資料得到 z = +3.10（略優於基準）。
   *   虛無假設選錯，結論會完全相反。
   */
  function zVerdict(z, n) {
    if (z == null || !isFinite(z)) return { lvl: 'na', text: '樣本不足' };
    if (n != null && n < 100) return { lvl: 'na', text: '樣本偏少' };
    if (Math.abs(z) < 1.96) return { lvl: 'weak', text: '與基準無明顯差異' };
    if (Math.abs(z) < 3) return { lvl: 'weak', text: '略優於基準（勉強顯著）' };
    return { lvl: 'ok', text: z > 0 ? '優於基準（統計顯著）' : '劣於基準（統計顯著）' };
  }

  /** 取得回測統計（只抓一次）。失敗不影響圖表本身。 */
  function loadTrendStats() {
    if (trendStatsState.loaded) return Promise.resolve(trendStatsState.data);
    return api('/api/trend-backtest').then(function (body) {
      trendStatsState.loaded = true;
      trendStatsState.data = body;
      return body;
    }).catch(function (err) {
      /**
       * 404 BACKTEST_ABSENT 是**正常狀態**（新環境還沒跑過批次回測），
       * 不該當成錯誤。記下來，渲染時顯示「尚未產生回測報告」並說明怎麼產生。
       * 其他錯誤（網路、500）也一樣不拋——這個區塊是附加資訊，
       * 它壞掉不該讓整個 K 線頁變紅。
       */
      trendStatsState.loaded = true;
      trendStatsState.error = err;
      return null;
    });
  }

  /**
   * 渲染統計區塊。
   *
   * 只有在「趨勢圖層開著」時才顯示——關掉趨勢卻還看到一堆箭頭統計，
   * 會讓人以為那些統計描述的是目前畫面上的其他東西。
   */
  function renderTrendStats() {
    var box = $('trendStats');
    if (!box) return;

    if (!state.overlays.trend) { box.hidden = true; return; }

    var rep = trendStatsState.data;
    var err = trendStatsState.error;

    if (err && err.code === 'BACKTEST_ABSENT') {
      box.hidden = false;
      box.className = 'trend-stats is-empty';
      box.innerHTML = '<div class="ts-head">趨勢信號的歷史表現</div>'
        + '<p class="ts-note">尚未產生回測報告，因此無法提供準確率。'
        + '箭頭僅代表規則條件成立，未經驗證。</p>';
      return;
    }
    if (!rep || !rep.headline) {
      // 還沒載完或載入失敗：整段不顯示，不要留一個空框在那裡
      box.hidden = true;
      return;
    }

    var hl = rep.headline;
    var up20 = hl.up && hl.up['20'];
    var dn20 = hl.down && hl.down['20'];
    var dn60 = hl.down && hl.down['60'];
    var shortExp = hl.downShortExpectancy;

    box.hidden = false;
    box.className = 'trend-stats';

    /*
     * 樣本規模先講，再講數字。
     * 一個「57.7%」放在 300 檔 × 10 年 × 8,899 筆上，
     * 和放在 20 筆上，是完全不同的兩句話。
     */
    var head = '<div class="ts-head">趨勢信號的歷史表現'
      + '<span class="ts-scale">'
      + esc(rep.universe ? rep.universe.kept : '—') + ' 檔美股 · '
      + esc(rep.signalCount ? rep.signalCount.toLocaleString() : '—') + ' 筆信號 · '
      + esc(String((rep.horizons || []).join('／'))) + ' 日前瞻 · 約 10 年日線'
      + '</span></div>';

    var rows = [];

    /* ---- 多頭：這一段的結論是「可用」 ---- */
    if (up20) {
      var upV = zVerdict(up20.zExcess, up20.n);
      rows.push(
        '<div class="ts-row">'
        + '<div class="ts-label"><b style="color:' + signalColor('UP') + '">▲</b>' + esc(TREND_CFG.labelUp) + '</div>'
        + '<div class="ts-metrics">'
        + '<span class="ts-m"><b>' + ratePct(up20.winRate) + '</b><i>20 日上漲機率</i></span>'
        + '<span class="ts-m"><b>' + ratePct(up20.benchWinRate) + '</b><i>同期基準</i></span>'
        + '<span class="ts-m ts-excess ' + (up20.excess > 0 ? 'pos' : 'neg') + '"><b>' + excessPct(up20.excess) + '</b><i>超額</i></span>'
        + '<span class="ts-m"><b>' + esc(up20.n.toLocaleString()) + '</b><i>樣本</i></span>'
        + '</div>'
        + '<div class="ts-verdict ' + upV.lvl + '">' + upV.text + '</div>'
        + '</div>'
        /* 關鍵說明：勝率的意義在超額，不在那個絕對值 */
        + '<p class="ts-note">「上漲機率」需與「同期基準」對照——'
        + '基準是同檔股票在非信號日的上漲比例，代表當時市場本身的環境。'
        + '箭頭的價值是兩者之差（超額），不是單看機率高低。</p>'
      );
    }

    /* ---- 空頭：這一段的結論是「不可作放空依據」 ---- */
    if (dn20) {
      var dnV = zVerdict(dn20.zExcess, dn20.n);
      rows.push(
        '<div class="ts-row">'
        + '<div class="ts-label"><b style="color:' + signalColor('DOWN') + '">▼</b>' + esc(TREND_CFG.labelDown) + '</div>'
        + '<div class="ts-metrics">'
        + '<span class="ts-m"><b>' + ratePct(dn20.winRate) + '</b><i>20 日下跌機率</i></span>'
        + '<span class="ts-m"><b>' + ratePct(dn20.benchWinRate) + '</b><i>同期基準</i></span>'
        + '<span class="ts-m ts-excess ' + (dn20.excess > 0 ? 'pos' : 'neg') + '"><b>' + excessPct(dn20.excess) + '</b><i>超額</i></span>'
        + '<span class="ts-m"><b>' + esc(dn20.n.toLocaleString()) + '</b><i>樣本</i></span>'
        + '</div>'
        + '<div class="ts-verdict ' + dnV.lvl + '">' + dnV.text + '</div>'
        + '</div>'
      );

      /*
       * 警語。這不是免責聲明的套話，是回測裡最硬的一個數字：
       * 信號後 20 日的平均報酬是正的（+1.08%），做空平均虧錢。
       * 而且 60 日前瞻的超額是負的（−1.7%，z = −4.86）。
       * 若不寫出來，使用者看到 45.3% 的「下跌機率」會直接去放空。
       */
      var warnBits = [];
      if (shortExp != null) {
        warnBits.push('依此放空的 20 日期望報酬為 <b>' + excessPct(-shortExp) + '</b>（平均虧損）');
      }
      if (dn60 && dn60.excess < 0) {
        warnBits.push('拉到 60 日反而 <b>劣於基準 ' + excessPct(dn60.excess) + '</b>');
      }
      if (warnBits.length) {
        rows.push('<p class="ts-warn">▼ 僅代表「短線趨勢轉弱」，<b>不可作為放空依據</b>：'
          + warnBits.join('；') + '。</p>');
      }
    }

    /* ---- 誠實邊界：這份統計沒有回答的問題 ---- */
    rows.push('<p class="ts-foot">'
      + '回測未做任何參數最佳化（參數即上方圖表實際使用的值），'
      + '並以第 121–500 檔為樣本外檢驗。'
      + '只含日線、不計交易成本、滑價與放空費用；'
      + '統計顯著不代表未來必然重現。'
      + '</p>');

    box.innerHTML = head + rows.join('');
  }

  /* ===================================================
     見頂信號的歷史表現（精確率／召回率）
     ===================================================
     與上面趨勢統計刻意長得不太一樣，因為它回答的問題不同：

       趨勢統計問「箭頭之後價格往哪走」→ 用勝率
       見頂統計問「箭頭指的地方是不是真的頂」→ 用精確率／召回率

     為什麼不能只報一個數字：
       精確率 42% 單獨看很像「很爛」，但它配著 73% 的召回率。
       這代表「寧可多標，不願漏掉」——對見頂信號是合理的取捨，
       因為漏掉一個頂（沒減碼）的代价遠大於多標一個（多看兩眼）。
       只報 42% 會讓使用者以為這功能沒用而關掉它。
  */
  var peakStatsState = { loaded: false, data: null, error: null };

  function loadPeakStats() {
    if (peakStatsState.loaded) return Promise.resolve(peakStatsState.data);
    return api('/api/peak-backtest').then(function (body) {
      peakStatsState.loaded = true;
      peakStatsState.data = body;
      return body;
    }).catch(function (err) {
      peakStatsState.loaded = true;
      peakStatsState.error = err;
      return null;
    });
  }

  /**
   * 把「檢查時已回落多少」翻成一句人話。
   *
   * 這個數字比精確率更影響實務決策：
   *   回落 2% → 還來得及，可以減碼
   *   回落 10% → 已經跌一段了，只能收緊停損
   * 若不講，使用者會把四種型態當成一樣即時的東西。
   */
  function ddVerdict(dd) {
    if (dd == null || !isFinite(dd)) return { lvl: 'na', text: '—' };
    var a = Math.abs(dd);
    if (a < 0.03) return { lvl: 'ok', text: '幾乎來得及' };
    if (a < 0.07) return { lvl: 'weak', text: '已回落一段' };
    return { lvl: 'bad', text: '事後確認' };
  }

  function renderPeakStats() {
    var box = $('peakStats');
    if (!box) return;

    if (!state.overlays.peak) { box.hidden = true; return; }

    var err = peakStatsState.error;
    if (err && err.code === 'BACKTEST_ABSENT') {
      box.hidden = false;
      box.className = 'trend-stats peak-stats is-empty';
      box.innerHTML = '<div class="ts-head">見頂信號的歷史表現</div>'
        + '<p class="ts-note">尚未產生回測報告，因此無法提供精確率。'
        + '箭頭僅代表規則條件成立，未經驗證。</p>';
      return;
    }

    var rep = peakStatsState.data;
    if (!rep || !rep.headline) { box.hidden = true; return; }

    var hl = rep.headline;
    box.hidden = false;
    box.className = 'trend-stats peak-stats';

    /*
     * 樣本規模先講。理由同趨勢統計：
     * 「42%」放在 23,748 筆信號上是統計量，放在 20 筆上只是巧合。
     */
    var scale = '';
    if (rep.universe) {
      scale = '<span class="ts-scale">'
        + esc(rep.universe.kept) + ' 檔美股 · '
        + esc((rep.signalCount || 0).toLocaleString()) + ' 筆信號 · '
        + '對照 ' + esc(String((rep.zigzagPcts || []).map(function (p) { return Math.round(p * 100) + '%'; }).join('／')))
        + ' 回撤定義的波段高點 · 約 5 年日線</span>';
    }

    var head = '<div class="ts-head">見頂信號的歷史表現' + scale + '</div>';
    var rows = [];

    /* ---- 主指標：精確率 + 召回率必須成對出現 ---- */
    rows.push(
      '<div class="ts-row">'
      + '<div class="ts-label"><b style="color:' + peakColor('STRUCT') + '">▼</b>階段性高點</div>'
      + '<div class="ts-metrics">'
      + '<span class="ts-m"><b>' + ratePct(hl.precision) + '</b><i>精確率</i></span>'
      + '<span class="ts-m"><b>' + ratePct(hl.recall) + '</b><i>召回率</i></span>'
      + '<span class="ts-m"><b>' + (hl.f1 != null ? hl.f1.toFixed(2) : '—') + '</b><i>F1</i></span>'
      + '<span class="ts-m"><b>' + ratePct(hl.medianDrawdown) + '</b><i>確認時回撤中位</i></span>'
      + '</div>'
      + '<div class="ts-verdict ' + (hl.precision >= 0.55 ? 'ok' : (hl.precision >= 0.42 ? 'weak' : 'bad')) + '">'
      + esc(hl.verdictTag || hl.verdict || '') + '</div>'
      + '</div>'
    );

    /**
     * 完整判定說明放在 pill 下方，而不是塞進 pill。
     *
     * pill 是 `white-space: nowrap` 的單行元素，塞長句會變成
     * 橫貫整個區塊的長條、窄螢幕還會溢出。
     * 舊版把 verdict（短句）直接放 pill 沒問題，
     * 但新版 verdict 變長了（因為要說明取捨），就必須拆開。
     *
     * 若報告是舊版（沒有 verdictTag），退回用 verdict 當 pill 文字，
     * 且不重複顯示說明——避免同一句話印兩次。
     */
    if (hl.verdictTag && hl.verdict) {
      rows.push('<p class="ts-note">' + esc(hl.verdict) + '</p>');
    }

    /* ---- 精確率與召回率的取捨（不講這段，42% 會被誤讀成「沒用」） ---- */
    rows.push(
      '<p class="ts-note"><b>精確率與召回率必須一起看。</b>'
      + '精確率 ' + ratePct(hl.precision) + ' 代表每 100 個箭頭約 '
      + Math.round(hl.precision * 100) + ' 個對應真實波段高點；'
      + '召回率 ' + ratePct(hl.recall) + ' 代表每 100 個真實高點約標出 '
      + Math.round(hl.recall * 100) + ' 個。'
      + '本組參數刻意偏向「寧可多標、不願漏掉」——'
      + '漏掉一個頂（沒減碼）的代價，通常大於多標一個（多看兩眼）。</p>'
    );

    /* ---- 分型態：這是四種箭頭可靠度不同的證據 ---- */
    var stages = rep.byStage || {};
    var order = ['STRUCT', 'TREND', 'OVERHEAT', 'FAILED'];
    var stageBits = [];
    for (var i = 0; i < order.length; i++) {
      var st = order[i];
      var d = stages[st];
      if (!d || !d.n) continue;
      stageBits.push(
        '<span class="ts-m">'
        + '<b style="color:' + peakColor(st) + '">' + esc(d.label || stageLabelOf(st)) + '</b>'
        + '<i>' + ratePct(d.precision) + ' · ' + ddVerdict(ddCell(d)).text + '</i>'
        + '</span>'
      );
    }
    if (stageBits.length) {
      rows.push(
        '<div class="ts-row"><div class="ts-label">分型態</div>'
        + '<div class="ts-metrics">' + stageBits.join('') + '</div></div>'
        + '<p class="ts-note">四種型態的可靠度與<b>速度</b>都不同：'
        + '過熱噴出最準且幾乎當天成立；結構破壞最慢，確認時通常已回落一段。'
        + '顏色越深代表越確定，不代表越即時。</p>'
      );
    }

    /* ---- 最重要的警語：這些箭頭不是賣在高點的訊號 ---- */
    rows.push(
      '<p class="ts-warn">這些箭頭<b>不是「賣在最高點」的訊號</b>。'
      + '所有判定都以收盤確認，確認時通常已從高點回落'
      + '（中位數 ' + ratePct(hl.medianDrawdown) + '）。'
      + '正確用法是<b>減碼、收緊停損、或暫緩加碼</b>的依據，'
      + '而不是當成放空進場點——那時往往已經跌完一段、容易反彈。</p>'
    );

    rows.push('<p class="ts-foot">'
      + '真值為 ZigZag 波段高點（回撤門檻 8%／10%／12% 三種並列，'
      + '三者方向一致才算結論穩健）。命中容許 ±'
      + esc(String(rep.tolerance || 5)) + ' 個交易日。'
      + '參數未經最佳化（即圖表實際使用值），不含交易成本。'
      + '</p>');

    box.innerHTML = head + rows.join('');
  }

  /** 取型態的回撤值（欄位名可能因版本而異，統一在這裡處理） */
  function ddCell(d) {
    if (d.medianDrawdown != null) return d.medianDrawdown;
    if (d.meanDrawdown != null) return d.meanDrawdown;
    return null;
  }

  /**
   * 見底信號的統計卡。與 renderPeakStats 對稱，但**刻意不同步照抄**。
   *
   * ── 為什麼這張卡不給精確率 ────────────────────────────────
   * 見頂卡的核心數字是「精確率 41.9%」，來自 496 檔、23,748 筆信號的
   * 母體回測。見底目前**沒有對應的回測報告**（scripts/trough-backtest
   * 是本輪才建的，reports/trough-backtest/latest.json 還不存在）。
   *
   * 在這種情況下把 TroughCore 宣告的先驗值（0.40~0.60）印成「精確率」，
   * 就是在編造統計——使用者會拿它跟見頂的 41.9% 比較，甚至做決策。
   * 所以這裡只講：① 型態構成 ② 可靠度來源是宣告值而非實測
   * ③ 該怎麼用。
   *
   * 等回測報告產生後，這個函式應該改成讀 /api/trough-backtest，
   * 結構與 renderPeakStats 一致。在那之前，讓它誠實地說「不知道」。
   */
  function renderTroughStats() {
    var box = $('troughStats');
    if (!box) return;

    if (!state.overlays.trough) { box.hidden = true; return; }

    var res = state.troughs;
    if (!res || !res.ok) {
      box.hidden = false;
      box.className = 'trend-stats trough-stats is-empty';
      box.innerHTML = '<div class="ts-head">見底信號</div>'
        + '<p class="ts-note">見底核心尚未就緒'
        + (res && res.note ? '（' + esc(res.note) + '）' : '')
        + '。請重新整理以取得最新版前端。</p>';
      return;
    }

    var list = res.troughs || [];
    if (!list.length) {
      box.hidden = false;
      box.className = 'trend-stats trough-stats is-empty';
      box.innerHTML = '<div class="ts-head">見底信號</div>'
        + '<p class="ts-note">這條序列上目前沒有任何見底型態成立。'
        + '這不代表不會見底，只代表四種規則都沒有觸發。</p>';
      return;
    }

    /* ---- 型態分佈（真正的證據是「哪些型態成立過」） ---- */
    var counts = { STRUCT: 0, RECLAIM: 0, OVERSOLD: 0, FAILED_BD: 0 };
    for (var i = 0; i < list.length; i++) {
      if (counts[list[i].stage] != null) counts[list[i].stage]++;
    }

    var ORDER = ['STRUCT', 'RECLAIM', 'OVERSOLD', 'FAILED_BD'];
    var PRIOR = (typeof window !== 'undefined' && window.TroughCore)
      ? window.TroughCore.TROUGH_STAGE_PRIOR : {};

    var bits = [];
    for (var j = 0; j < ORDER.length; j++) {
      var st = ORDER[j];
      if (!counts[st]) continue;
      bits.push(
        '<span class="ts-m">'
        + '<b style="color:' + troughColor(st) + '">' + esc(troughStageLabel(st)) + '</b>'
        + '<i>' + counts[st] + ' 次</i>'
        + '</span>'
      );
    }

    var last = list[list.length - 1];
    var rows = [];

    rows.push(
      '<div class="ts-row">'
      + '<div class="ts-label"><b style="color:' + troughColor('STRUCT') + '">▲</b>階段性低點</div>'
      + '<div class="ts-metrics">'
      + '<span class="ts-m"><b>' + list.length + '</b><i>本段序列</i></span>'
      + '<span class="ts-m"><b>' + esc(last.date) + '</b><i>最近一次確認</i></span>'
      + '<span class="ts-m"><b>' + (last.reboundFromTrough != null
        ? (last.reboundFromTrough * 100).toFixed(1) + '%' : '—') + '</b><i>該次已反彈</i></span>'
      + '</div>'
      + '<div class="ts-verdict weak">未回測</div>'
      + '</div>'
    );

    if (bits.length) {
      rows.push(
        '<div class="ts-row"><div class="ts-label">分型態</div>'
        + '<div class="ts-metrics">' + bits.join('') + '</div></div>'
      );
    }

    /*
     * 先驗值只以「排序依據」的形式出現，且明講它不是機率。
     * 若直接印「結構修復 60%」，讀者會理解成「六成會成功」——
     * 那是這個數字唯一不能代表的事。
     */
    var priorBits = [];
    for (var k = 0; k < ORDER.length; k++) {
      var s2 = ORDER[k];
      if (!counts[s2] || PRIOR[s2] == null) continue;
      priorBits.push(esc(troughStageLabel(s2)) + ' ' + PRIOR[s2].toFixed(2));
    }
    if (priorBits.length) {
      rows.push('<p class="ts-note">型態可靠度（<b>宣告的先驗值，非實測</b>）：'
        + priorBits.join('、') + '。'
        + '這些數字只用来決定「同一天多個型態成立時，標題敘述取哪一個」，'
        + '<b>不可以</b>讀成「有六成機率見底」。</p>');
    }

    rows.push(
      '<p class="ts-warn">這些箭頭<b>還沒有母體回測支持</b>。'
      + '見頂的四種型態有 496 檔、23,748 筆信號的實測精確率；'
      + '見底目前只有規則定義與先驗值，'
      + '尚未驗證「箭頭出現後實際上漲的比率」。'
      + '在回測報告產生之前，請把它當成<b>需要自己核對的觀察點</b>，'
      + '而不是進場依據。</p>'
    );

    rows.push(
      '<p class="ts-warn">也不要用它<b>對抗見頂訊號</b>。'
      + '兩者同時出現時，系統一律以見頂為準'
      + '（漏掉風險的代價不可逆，錯過進場可以再等），'
      + '而見底會留在觀察清單裡，等它被證實或否證。</p>'
    );

    box.hidden = false;
    box.className = 'trend-stats trough-stats';
    box.innerHTML = '<div class="ts-head">見底信號'
      + '<span class="ts-scale">四種型態：超賣恐慌／失敗破底／趨勢收復／結構修復</span>'
      + '</div>' + rows.join('');
  }

  /**
   * 型態代碼 → 中文標籤。
   *
   * ── 這個函式為什麼一定要收 side 參數 ──────────────────────
   * `STRUCT` 在見頂與見底**都存在，但意思相反**：
   *   見頂 STRUCT = 結構破壞（跌破前低）
   *   見底 STRUCT = 結構修復（站上前高）
   *
   * 一開始我寫成「先查 PEAK_STAGES，查不到再查 TROUGH_STAGES」，
   * 結果見底統計卡把「結構修復 5 次」印成「結構破壞 5 次」——
   * 意思剛好相反的兩個詞，而且畫面上看不出是錯的。
   * 這種錯誤只能靠明確區分方向來避免，不能靠查表順序。
   *
   * side: 'peak' | 'trough'（不給時兩邊都查，僅用於真的無方向語境的場合）
   */
  function stageLabelOf(code, side) {
    var P = (typeof window !== 'undefined' && window.PeakCore) ? window.PeakCore.PEAK_STAGES : null;
    var T = (typeof window !== 'undefined' && window.TroughCore) ? window.TroughCore.TROUGH_STAGES : null;
    if (side === 'trough') {
      if (T && T[code] && T[code].label) return T[code].label;
      if (P && P[code] && P[code].label) return P[code].label;
      return code;
    }
    if (side === 'peak') {
      if (P && P[code] && P[code].label) return P[code].label;
      if (T && T[code] && T[code].label) return T[code].label;
      return code;
    }
    if (P && P[code] && P[code].label) return P[code].label;
    if (T && T[code] && T[code].label) return T[code].label;
    return code;
  }

  /** 見底專用的型態標籤（`STRUCT` 必須是「結構修復」而不是「結構破壞」） */
  function troughStageLabel(code) {
    return stageLabelOf(code, 'trough');
  }

  /* ---- 指標（前端副本，供圖表用） ---- */
  /**
   * 簡單移動平均。
   *
   * 這一支留在前端是刻意的，不是漏刪：`bollinger()` 的通道要用它，
   * 而布林通道純粹是「畫圖用的視覺輔助」，沒有參與任何決策判定，
   * 所以不必為了同源而多繞一層。趨勢信號用的三條線（EMA12／EMA26／MA50）
   * 則完全走 TrendCore —— 那些數字會影響箭頭出不出現，必須與回測同源。
   *
   * 兩者定義一致（見 TrendCore.sma），所以就算拿來算同一組數也對得上。
   */
  function sma(vals, p) {
    var out = new Array(vals.length).fill(null), sum = 0;
    for (var i = 0; i < vals.length; i++) {
      sum += vals[i];
      if (i >= p) sum -= vals[i - p];
      if (i >= p - 1) out[i] = sum / p;
    }
    return out;
  }
  function bollinger(vals, p, mult) {
    var mid = sma(vals, p), up = [], low = [];
    for (var i = 0; i < vals.length; i++) {
      if (mid[i] == null) { up.push(null); low.push(null); continue; }
      var acc = 0;
      for (var j = i - p + 1; j <= i; j++) acc += Math.pow(vals[j] - mid[i], 2);
      var sd = Math.sqrt(acc / p);
      up.push(mid[i] + mult * sd);
      low.push(mid[i] - mult * sd);
    }
    return { mid: mid, upper: up, lower: low };
  }

  /**
   * 這裡原本有三支 `ema()` / `rsi()` / `volumeMA()` 的前端副本，已移除。
   *
   * 為什麼刪掉而不是留著「反正沒人用」：
   *   留著的副本會被下一個人當成「趨勢的算法在這裡」而順手改它，
   *   改完圖上箭頭變了、回測報告沒變，而且看起來一切正常。
   *   刪掉之後只有一個地方能改，改錯就會被 tests/trend-core-parity.cjs 擋下來。
   *
   * 唯一的使用者是 computeTrend，它現在直接呼叫 TrendCore。
   */

  /* ==================== 趨勢信號 ==================== */
  /**
   * 快取鍵。
   *
   * 為什麼不用「只在換標的時清空」就好：
   *   同一檔切 3m → 1y → 5y，`state.data` 沒變但序列長度變了。
   *   只按標的清快取，切回 5y 會拿到 250 根算出來的信號，
   *   而畫的是 1250 根——標記位置會全部錯位，而且錯得很安靜。
   *   所以鍵要包含「序列指紋」：長度 + 首尾日期。
   *
   * 參數也進鍵：使用者改了 cooldownBars 之後重新整理，
   * 不該還看到舊參數算出來的信號。
   */
  function trendCacheKey(full, symbol) {
    var a = full[0] || {}, b = full[full.length - 1] || {};
    return [
      symbol || '', full.length, a.t, b.t,
      TREND_CFG.emaFast, TREND_CFG.emaSlow, TREND_CFG.maLong,
      TREND_CFG.rsiPeriod, TREND_CFG.volPeriod,
      TREND_CFG.rsiUpLevel, TREND_CFG.volMultiplier, TREND_CFG.cooldownBars,
    ].join('|');
  }

  /**
   * 計算三條指標線與全部趨勢信號（在**完整序列**上算）。
   *
   * 回傳：
   *   { ok, key, emaFast, emaSlow, maLong, rsiArr, volArr, signals, note }
   *
   * signals 每筆：
   *   { idx, t, date, type: 'UP'|'DOWN', markerPrice, triggerReason }
   *
   * ── 為什麼算的部分不在這裡 ──────────────────────────────────
   * 實際的 EMA／RSI／交叉判斷全部在 `TrendCore.computeTrend`（/lib/trend-core.js）。
   * 這裡只做三件前端專屬的事：快取鍵、快取讀寫、把觸發原因寫成人看得的數字格式。
   *
   * 這樣切的理由很實際：
   *   回測腳本 `scripts/trend-backtest/run.cjs` 用 `require` 載入的是**同一支**
   *   trend-core.js。如果前端自己再算一遍，那麼回測說的「20 日勝率 57.7%」
   *   描述的是回測腳本裡那份程式，不是使用者螢幕上這些箭頭。
   *   兩份實作只要差一個 `>=` 與 `>`，數字就會不同，而且**沒有任何機制會發現**——
   *   兩份都跑得動、都畫得出箭頭，只有「報告對不上畫面」這件事悄悄壞掉。
   *   `tests/trend-core-parity.cjs` 的 B3／B4 就是在守這條線。
   *
   * 為什麼一定要在完整序列上算（而不是可見區間）：
   *   EMA 是遞推的，起點不同結果就不同。若只對「目前看得到的 60 根」算，
   *   放大到最後 60 根時 EMA12 會從那 60 根的第一根重新起算，
   *   於是同一根 K 線的 EMA 值在縮放前後不一樣、信號也會忽有忽無。
   *   這與既有 MA／布林「先全序列再切片」的作法一致（見 drawChart 註解）。
   */
  function computeTrend(full, symbol) {
    var key = trendCacheKey(full, symbol);
    if (state.trend && state.trend.key === key) return state.trend;

    /**
     * TrendCore 由 index.html 在 app.js 之前以 <script> 載入，正常情況一定存在。
     * 但如果快取裡還是舊的 index.html（沒有那一行 script），這裡就是 undefined。
     * 明確回報「缺模組」而不是讓例外往上冒：
     * 例外會讓 drawChart 中途爆掉，使用者看到的是「整個圖不見了」，
     * 那比「少了趨勢這一層」嚴重得多，而且查不到原因。
     */
    var core = typeof window !== 'undefined' ? window.TrendCore : null;
    if (!core || typeof core.computeTrend !== 'function') {
      var missing = {
        ok: false,
        key: key,
        emaFast: null, emaSlow: null, maLong: null,
        rsiArr: null, volArr: null,
        signals: [],
        note: '趨勢核心未載入（請重新整理以取得最新版前端）',
      };
      state.trend = missing;
      return missing;
    }

    var r = core.computeTrend(full, TREND_CFG);

    /**
     * 觸發原因的文字在核心裡是用 `toFixed(2)` 寫的（核心不能依賴前端的 fmtPrice）。
     * 這裡不改寫核心的輸出，只補上「這台裝置習慣的價格格式」的第二行說明——
     * 例如港股用 3 位小數、高價股用千分位。
     * 若日後核心改了口徑，這段只是附加資訊，不會掩蓋核心的判定。
     */
    var signals = r.signals;
    for (var i = 0; i < signals.length; i++) {
      var s = signals[i];
      if (s.type === 'DOWN' && r.maLong && r.maLong[s.idx] != null) {
        s.triggerReason += '（' + fmtPrice(r.maLong[s.idx]) + '）';
      }
    }

    var res = {
      ok: r.ok,
      key: key,
      emaFast: r.emaFast,
      emaSlow: r.emaSlow,
      maLong: r.maLong,
      rsiArr: r.rsiArr,
      volArr: r.volArr,
      signals: signals,
      note: r.note || '',
      /** 核心實際使用的參數（可能被 TREND_CFG 覆寫，回測統計要對得上） */
      cfg: r.cfg,
    };
    state.trend = res;
    return res;
  }

  /* ==================== 見頂信號 ==================== */

  /**
   * 見頂信號的快取鍵。
   *
   * 與 trendCacheKey 同一個理由（序列指紋 + 參數），但參數部分不能共用：
   * 見頂信號的參數集合完全不同。若挪用 trendCacheKey，
   * 改了峰值參數而沒動趨勢參數時，快取不會失效——會畫出舊的箭頭。
   */
  function peakCacheKey(full, symbol) {
    var a = full[0] || {}, b = full[full.length - 1] || {};
    var d = (typeof window !== 'undefined' && window.PeakCore)
      ? window.PeakCore.PEAK_DEFAULTS : {};
    return [
      'peak', symbol || '', full.length, a.t, b.t,
      d.trendMa, d.slopeLookback, d.highLookback, d.rsiOverheat, d.biasPct,
      d.swingLookback, d.closePosMax, d.upperWickMin, d.cooldownBars,
      d.priorGainLookback, d.priorGainPct, d.trendPeakLookback,
    ].join('|');
  }

  /**
   * 見底信號的快取鍵（與 peakCacheKey 同構，參數集合不同）。
   *
   * 單獨一個函式而不是給 peakCacheKey 加 side 參數，理由與
   * 「不做合併的 computePeaksAndTroughs」相同：兩邊的參數名
   * 有一半不一樣（biasPct vs biasPctDrop、closePosMax vs closePosMin、
   * trendPeakLookback vs trendTroughLookback）。合併會變成
   * 一個到處 if 的函式，而下一次改參數時很容易只改到一邊。
   */
  function troughCacheKey(full, symbol) {
    var a = full[0] || {}, b = full[full.length - 1] || {};
    var d = (typeof window !== 'undefined' && window.TroughCore)
      ? window.TroughCore.TROUGH_DEFAULTS : {};
    return [
      'trough', symbol || '', full.length, a.t, b.t,
      d.trendMa, d.slopeLookback, d.lowLookback, d.rsiOversold, d.biasPctDrop,
      d.swingLookback, d.closePosMin, d.lowerWickMin, d.cooldownBars,
      d.priorDropLookback, d.priorDropPct, d.trendTroughLookback,
    ].join('|');
  }

  /**
   * 計算階段低點（在完整序列上算）。與 computePeaks 精確對稱。
   *
   * 回傳 { ok, key, troughs, note }，每筆：
   *   { idx, t, date, stage, stageLabel, markerPrice,
   *     troughIdx, troughDate, troughPrice, reboundFromTrough, reason }
   *
   * ── 為什麼 idx 與 troughIdx 是兩個欄位（與見頂同一個理由）──
   * 觸發日與真正的最低點不是同一天：
   *   失敗破底／超賣恐慌 → 差 0~1 天（當天就看得出來）
   *   趨勢收復           → 差 5~25 天（等站上均線才確認）
   *   結構修復           → 差 5~20 天（等站上前高才確認）
   *
   * 箭頭畫在 troughIdx（真正的低點），文字寫觸發日 —— 雙軸資訊。
   * 若畫在觸發日，使用者會以為那天是最低點（其實已經反彈了）；
   * 若只寫 troughIdx，使用者不知道這個訊號是「事後」才確認的。
   */
  function computeTroughs(full, symbol) {
    var key = troughCacheKey(full, symbol);
    if (state.troughs && state.troughs.key === key) return state.troughs;

    var core = typeof window !== 'undefined' ? window.TroughCore : null;
    if (!core || typeof core.computeTroughs !== 'function') {
      var missing = {
        ok: false, key: key, troughs: [],
        note: '見底核心未載入（請重新整理以取得最新版前端）',
      };
      state.troughs = missing;
      return missing;
    }

    var r = core.computeTroughs(full, null);
    var res = {
      ok: r.ok,
      key: key,
      troughs: r.troughs || [],
      note: r.note || '',
      cfg: r.cfg,
    };
    state.troughs = res;
    return res;
  }

  /**
   * 計算階段高點（在完整序列上算）。
   *
   * 回傳同 TrendCore 的形狀，方便繪圖與 tooltip 共用同一套取值慣例：
   *   { ok, key, peaks, note }
   *
   * peaks 每筆：
   *   { idx, t, date, stage, stageLabel, markerPrice,
   *     peakIdx, peakDate, peakPrice, drawdownFromPeak, reason }
   *
   * ── 為什麼 idx 與 peakIdx 是兩個欄位 ──────────────────────
   * 「觸發日」與「頂」不是同一天，而且差很多：
   *   失敗突破／過熱噴出 → 差 0~1 天（當天就看得出來）
   *   趨勢破線           → 差 5~25 天（等跌破均線才確認）
   *   結構破壞           → 差 5~20 天（等跌破前低才確認）
   *
   * 箭頭畫在 peakIdx（真正的高點），文字寫在觸發日。
   * 若只用一個欄位，就必須二選一：
   *   畫在觸發日 → 使用者以為箭頭那天是最高點（錯的，那天已經跌了）
   *   畫在 peakIdx → 使用者不知道訊號是「事後」才確認的（也是錯的）
   * 所以兩個都給，讓畫面呈現雙軸資訊。
   */
  function computePeaks(full, symbol) {
    var key = peakCacheKey(full, symbol);
    if (state.peaks && state.peaks.key === key) return state.peaks;

    var core = typeof window !== 'undefined' ? window.PeakCore : null;
    if (!core || typeof core.computePeaks !== 'function') {
      var missing = {
        ok: false, key: key, peaks: [],
        note: '見頂核心未載入（請重新整理以取得最新版前端）',
      };
      state.peaks = missing;
      return missing;
    }

    var r = core.computePeaks(full, null);
    var res = {
      ok: r.ok,
      key: key,
      peaks: r.peaks || [],
      note: r.note || '',
      cfg: r.cfg,
    };
    state.peaks = res;
    return res;
  }

  /**
   * 進場型態的快取鍵。
   *
   * 與 peakCacheKey 同構，但參數集合完全不同（四種型態各有自己的門檻）。
   * 不給兩者加 side 參數合併，理由與見頂／見底那對相同：
   * 合併後每個參數都要 if 判斷屬於哪一邊，而下一次改參數時
   * 很容易只改到一邊的鍵、另一邊繼續用舊快取——那種 bug 的症狀是
   * 「改了門檻但圖沒變」，而且只有在「同一個標的、同一個區間」下
   * 才重現，非常難查。
   *
   * 週期（tf）也放進鍵：日線與週線是不同的序列，共用快取會讓
   * 切到週線時看到日線的標記。
   */
  function patternCacheKey(full, symbol) {
    var a = full[0] || {}, b = full[full.length - 1] || {};
    var d = (typeof window !== 'undefined' && window.PatternCore)
      ? window.PatternCore.PATTERN_DEFAULTS : {};
    return [
      'pattern', symbol || '', state.tf || 'day', full.length, a.t, b.t,
      d.vcpAtrPctMax, d.vcpRangePctMax, d.vcpDryUpCount, d.vcpVolExpansion,
      d.htfPoleGain, d.htfRetraceMax, d.htfBreakVol,
      d.pullbackEmaTouch, d.pullbackVolExpansion,
      d.springSupportPct, d.springBreakPct, d.springClosePosMin, d.springVolExpansion,
      d.cooldownBars, d.maxMarks,
    ].join('|');
  }

  /**
   * 計算進場型態（在完整序列上算，一次算完存在快取）。
   *
   * 回傳形狀刻意與 computePeaks / computeTroughs 一致：
   *   { ok, key, marks, note, cfg }
   *
   * 為什麼是 marks 而不是 patterns：四種型態在畫面上共用同一種標記
   * （菱形 + 標籤），把它們合成一個依索引排序的陣列，繪製端只需
   * 一個迴圈，也讓「同一天命中兩種型態」自然被表達出來。
   *
   * ── 為什麼不做「只算可見區間」的最佳化 ────────────────────
   * 型態判定需要往回看 40~252 根（旗桿、252 日新高、箱體）。
   * 只算可見區間就必須為每個可見點往前抓那些歷史，反而更慢，
   * 而且會出現「同一根 K 線在縮放前後判定不同」的矛盾。
   * 全序列算一次 + 快取是唯一能同時保證正確與效能的作法。
   */
  function computePatterns(full, symbol) {
    var key = patternCacheKey(full, symbol);
    if (state.patterns && state.patterns.key === key) return state.patterns;

    var core = typeof window !== 'undefined' ? window.PatternCore : null;
    if (!core || typeof core.scanPatterns !== 'function') {
      var missing = {
        ok: false, key: key, marks: [],
        note: '型態核心未載入（請重新整理以取得最新版前端）',
      };
      state.patterns = missing;
      return missing;
    }

    var r;
    try {
      r = core.scanPatterns(full, null);
    } catch (e) {
      /**
       * 掃描失敗不能讓整張圖畫不出來。
       *
       * 這裡刻意吞掉例外而不是往外丟：呼叫端是 drawChart，
       * 一個型態模組的問題不該讓 K 線、均線、決策線全部消失。
       * 但也不能安靜吞掉——note 會顯示在圖例上，使用者看得到
       * 「型態計算失敗」，而不是「這檔沒有任何型態」。
       */
      var bad = {
        ok: false, key: key, marks: [],
        note: '型態計算失敗（' + (e && e.message ? e.message : '未知錯誤') + '）',
      };
      state.patterns = bad;
      return bad;
    }

    var res = {
      ok: r.ok,
      key: key,
      marks: r.marks || [],
      counts: r.counts || null,
      note: r.note || '',
      cfg: r.cfg,
    };
    state.patterns = res;
    return res;
  }

  /** 序列用的固定格式日期（YYYY-MM-DD），供 tooltip 比對而不是靠索引硬猜 */
  function isoDate(t) {
    var dt = new Date(t);
    if (isNaN(dt.getTime())) return '';
    var mm = dt.getMonth() + 1, dd = dt.getDate();
    return dt.getFullYear() + '-' + (mm < 10 ? '0' : '') + mm + '-' + (dd < 10 ? '0' : '') + dd;
  }

  /**
   * 畫見頂信號標記（▼ + 型態名稱）。
   *
   * 與 drawTrendMarkers 的關鍵差異：
   *   **標記的位置是 peakIdx，不是 idx。**
   *   趨勢信號的箭頭畫在「發生交叉的那一天」，那正是使用者要看的點。
   *   見頂信號不是——趨勢破線發生在頂部之後 5~25 個交易日，
   *   若把箭頭畫在破線日，使用者會以為「那天是高點」，
   *   而實際上那天已經比高點低了 6~16%。
   *
   *   所以這裡畫在 peakIdx（真正的高點），並把「觸發日」寫進文字：
   *     ▼ 趨勢破線
   *       10/16 確認        ← 小字，說明這根箭頭是事後才成立的
   *
   * opts 全由 drawChart 傳入，理由與 drawTrendMarkers 相同（不重算座標）。
   */
  function drawPeakMarkers(ctx, peaks, opts) {
    if (!peaks || !peaks.length) return;

    var xOf = opts.xOf, yOf = opts.yOf;
    var padL = opts.padL, plotW = opts.plotW, padT = opts.padT, plotH = opts.plotH;
    var viewStart = opts.viewStart, viewCount = opts.viewCount;

    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    var lastLabelRight = -Infinity;
    var drawn = [];

    for (var i = 0; i < peaks.length; i++) {
      var p = peaks[i];
      /**
       * 用 peakIdx 換算可見位置。
       * 注意：peakIdx 可能是「觸發日之前」的索引，所以若頂部在左邊界外，
       * 這筆信號就自然被跳過——這是對的。
       * 把一個看不見的頂的箭頭釘在畫面邊緣，比不畫更容易誤導。
       */
      var vi = p.peakIdx - viewStart;
      if (vi < 0 || vi >= viewCount) continue;

      var x = xOf(vi);
      var y = yOf(p.markerPrice);
      if (y < padT - 2 || y > padT + plotH + 2) continue;

      var col = peakColor(p.stage);

      /* --- 三角形（尖端朝下，指向高點） --- */
      var tipY = y;
      var baseY = y - 9;
      ctx.beginPath();
      ctx.moveTo(x, tipY);
      ctx.lineTo(x - 5, baseY);
      ctx.lineTo(x + 5, baseY);
      ctx.closePath();
      ctx.fillStyle = col;
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      /* --- 文字膠囊 --- */
      var text = p.stageLabel;
      ctx.font = '600 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
      var tw = ctx.measureText(text).width;
      var pillW = tw + 10;
      var pillLeft = x - pillW / 2;
      var pillRight = x + pillW / 2;

      var fitsLeft = pillLeft > padL && pillRight < padL + plotW;
      var noOverlap = pillLeft >= lastLabelRight + PEAK_CFG.labelMinGap;
      var labeled = fitsLeft && noOverlap;

      if (labeled) {
        var ty = baseY - 9;

        ctx.fillStyle = 'rgba(255,255,255,.94)';
        roundRect(ctx, pillLeft, ty - 7.5, pillW, 15, 4);
        ctx.fill();
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.fillText(text, x, ty);

        /**
         * 第二行：確認日。
         *
         * 只在「確認日與峰值日不同」時才印。
         * 失敗突破與過熱噴出是當天成立（idx == peakIdx），
         * 再印一個一樣的日期只是製造視覺噪音。
         */
        if (p.stage !== 'OVERHEAT' && p.stage !== 'FAILED' && p.idx !== p.peakIdx) {
          var sub = '第' + (p.idx - p.peakIdx + 1) + '根後確認';
          ctx.font = '500 9px ui-sans-serif, system-ui, -apple-system, sans-serif';
          var sw = ctx.measureText(sub).width;
          ctx.fillStyle = 'rgba(255,255,255,.88)';
          roundRect(ctx, x - sw / 2 - 3, ty - 22, sw + 6, 12, 3);
          ctx.fill();
          ctx.fillStyle = '#6b7280';
          ctx.fillText(sub, x, ty - 16);
        }

        lastLabelRight = pillRight;
      }

      drawn.push({
        stage: p.stage,
        peakIdx: p.peakIdx,
        idx: p.idx,
        peakDate: p.peakDate,
        date: p.date,
        x: Math.round(x), y: Math.round(y),
        labeled: !!labeled,
      });
    }

    ctx.restore();

    if (state.chartGeom) state.chartGeom.peaks = drawn;
  }

  /**
   * 畫見底信號標記（▲ + 型態名稱）。與 drawPeakMarkers 精確對稱。
   *
   * 幾何上的三處鏡像（每一處都是「反過來」，不是複製貼上）：
   *
   *   ① 三角形朝上，尖端指著最低點：tipY = y，baseY = y + 9
   *      （見頂是 tipY = y，baseY = y - 9 —— 尖端也指著峰值，
   *        但身體在另一側）
   *   ② 文字膠囊在黑K下方：ty = baseY + 9
   *      （見頂在 baseY - 9，也就是箭頭上方）
   *   ③ 第二行「第 N 根後確認」再往下一層：ty + 22 / ty + 16
   *
   * 為什麼②③要往下：低點的標記若往上長，會蓋住 K 線本體；
   * 而低點通常是「下影線很長」的那根，往上蓋等於把最重要的
   * 視覺特徵遮掉。高點同理但方向相反。
   *
   * 定位與邊界規則與見頂完全一致：位置用 troughIdx，
   * 若真底在左邊界外就跳過（不釘在邊緣），Y 超出範圍就不畫。
   */
  function drawTroughMarkers(ctx, troughs, opts) {
    if (!troughs || !troughs.length) return;

    var xOf = opts.xOf, yOf = opts.yOf;
    var padL = opts.padL, plotW = opts.plotW, padT = opts.padT, plotH = opts.plotH;
    var viewStart = opts.viewStart, viewCount = opts.viewCount;

    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    var lastLabelRight = -Infinity;
    var drawn = [];

    for (var i = 0; i < troughs.length; i++) {
      var p = troughs[i];
      /* 用 troughIdx（真底日）換算可見位置，理由同見頂的 peakIdx */
      var vi = p.troughIdx - viewStart;
      if (vi < 0 || vi >= viewCount) continue;

      var x = xOf(vi);
      var y = yOf(p.markerPrice);
      if (y < padT - 2 || y > padT + plotH + 2) continue;

      var col = troughColor(p.stage);

      /* --- 三角形（尖端朝上，指向低點） --- */
      var tipY = y;
      var baseY = y + 9;
      ctx.beginPath();
      ctx.moveTo(x, tipY);
      ctx.lineTo(x - 5, baseY);
      ctx.lineTo(x + 5, baseY);
      ctx.closePath();
      ctx.fillStyle = col;
      ctx.fill();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      /* --- 文字膠囊（在箭頭下方） --- */
      var text = p.stageLabel;
      ctx.font = '600 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
      var tw = ctx.measureText(text).width;
      var pillW = tw + 10;
      var pillLeft = x - pillW / 2;
      var pillRight = x + pillW / 2;

      var fitsLeft = pillLeft > padL && pillRight < padL + plotW;
      var noOverlap = pillLeft >= lastLabelRight + PEAK_CFG.labelMinGap;
      var labeled = fitsLeft && noOverlap;

      if (labeled) {
        var ty = baseY + 9;

        ctx.fillStyle = 'rgba(255,255,255,.94)';
        roundRect(ctx, pillLeft, ty - 7.5, pillW, 15, 4);
        ctx.fill();
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.fillText(text, x, ty);

        /**
         * 第二行：確認日（往下）。
         *
         * 只在「確認日與真底日不同」時才印，理由同見頂：
         * 失敗破底與超賣恐慌是當天成立（idx == troughIdx），
         * 再印一個一樣的日期只是噪音。
         */
        if (p.stage !== 'OVERSOLD' && p.stage !== 'FAILED_BD' && p.idx !== p.troughIdx) {
          var sub = '第' + (p.idx - p.troughIdx + 1) + '根後確認';
          ctx.font = '500 9px ui-sans-serif, system-ui, -apple-system, sans-serif';
          var sw = ctx.measureText(sub).width;
          ctx.fillStyle = 'rgba(255,255,255,.88)';
          roundRect(ctx, x - sw / 2 - 3, ty + 10, sw + 6, 12, 3);
          ctx.fill();
          ctx.fillStyle = '#6b7280';
          ctx.fillText(sub, x, ty + 16);
        }

        lastLabelRight = pillRight;
      }

      drawn.push({
        stage: p.stage,
        troughIdx: p.troughIdx,
        idx: p.idx,
        troughDate: p.troughDate,
        date: p.date,
        x: Math.round(x), y: Math.round(y),
        labeled: !!labeled,
      });
    }

    ctx.restore();

    if (state.chartGeom) state.chartGeom.troughs = drawn;
  }

  /**
   * 畫進場型態標記（◆ + 型態簡稱）。
   *
   * ── 與見頂／見底標記的三個關鍵差異 ────────────────────────
   *
   * ① 位置在 K 線**實體中心**，不是上/下方。
   *    見頂箭頭畫在高點上方（往外），見底箭頭畫在低點下方（往外）——
   *    那是「標出一個轉折」的語意。
   *    型態標記指的是「這一天發生了值得注意的進場訊號」，
   *    它與那天 K 線是同一件事，所以貼在 K 線上、用半透明菱形
   *    蓋住實體，比釘在價格外更有「這裡」的感覺。
   *
   * ② 標記永遠畫在 idx（觸發日），沒有 peakIdx/troughIdx 那種雙軸。
   *    原因：型態的定義就是「觸發條件在今天成立」。VCP 突破是今天
   *    收盤突破、吞沒是今天吞了昨天。沒有「事後才確認」的延遲，
   *    所以不需要兩軸。
   *
   * ③ 菱形而非三角形。三角形在這個圖上已經被見頂（▼）、
   *    見底（▲）、趨勢（▲▼）三個圖層佔滿了。再用形狀會撞語意，
   *    所以型態改用菱形（rotate 45° 的方框），並搭配虛線外框，
   *    讓它一眼看得出來是「不同種類的資訊」。
   *
   * opts 全由 drawChart 傳入，理由與其他 draw*Markers 相同：
   * 不重算座標，避免與 drawChart 的區域變數各算一次而不同步。
   */
  function drawPatternMarkers(ctx, marks, opts) {
    if (!marks || !marks.length) return;

    var xOf = opts.xOf, yOf = opts.yOf;
    var padL = opts.padL, plotW = opts.plotW, padT = opts.padT, plotH = opts.plotH;
    var viewStart = opts.viewStart, viewCount = opts.viewCount;

    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    var lastLabelRight = -Infinity;
    var drawn = [];

    for (var i = 0; i < marks.length; i++) {
      var mk = marks[i];
      var vi = mk.idx - viewStart;
      if (vi < 0 || vi >= viewCount) continue;

      var x = xOf(vi);
      /**
       * 菱形的中心價：用該根 K 線的收盤價。
       *
       * 為什麼不用 (h+l)/2：收盤是型態判定實際使用的價位
       * （VCP 的「收盤 > 前 10 日最高」、吞沒的「收盤包覆」），
       * 畫在收盤上，使用者對照 tooltip 的數字時位置一致。
       */
      var y = yOf(mk.price);
      if (!isFinite(y) || y < padT - 2 || y > padT + plotH + 2) continue;

      var col = mk.color || '#64748b';

      /* --- 菱形（旋轉 45° 的方框） --- */
      var r = 7;
      ctx.beginPath();
      ctx.moveTo(x, y - r);
      ctx.lineTo(x + r, y);
      ctx.lineTo(x, y + r);
      ctx.lineTo(x - r, y);
      ctx.closePath();

      /**
       * 半透明填充 + 實線描邊。
       *
       * 透明度的取捨：太透（.10）在白底與紅綠 K 線上幾乎看不見；
       * 太濃（.30 以上）會蓋住那天的實體顏色——而「那天是陽線還是
       * 陰線」對型態判讀是有意義的（吞沒本身就是陽線）。
       * .18 是實測能同時看到菱形與 K 線的折衷值。
       */
      ctx.fillStyle = hexToRgba(col, 0.18);
      ctx.fill();
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.6;
      ctx.stroke();

      /* --- 文字膠囊：只放簡稱，完整名稱留給 tooltip --- */
      var text = mk.short || mk.type;
      ctx.font = '600 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
      var tw = ctx.measureText(text).width;
      var pillW = tw + 10;
      var pillLeft = x - pillW / 2;
      var pillRight = x + pillW / 2;

      /* 放在菱形上方，與見頂的膠囊方向一致（避免與下方成交量區重疊） */
      var py = y - r - 10;

      var fitsLeft = pillLeft > padL && pillRight < padL + plotW;
      var fitsTop = py - 7.5 > padT;
      var noOverlap = pillLeft >= lastLabelRight + 6;
      var labeled = fitsLeft && fitsTop && noOverlap;

      if (labeled) {
        ctx.fillStyle = 'rgba(255,255,255,.94)';
        roundRect(ctx, pillLeft, py - 7.5, pillW, 15, 4);
        ctx.fill();
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.fillText(text, x, py);

        lastLabelRight = pillRight;
      }

      drawn.push({
        type: mk.type,
        idx: mk.idx,
        date: mk.date,
        price: mk.price,
        stopLoss: mk.stopLoss,
        volRatio: mk.volRatio,
        x: Math.round(x), y: Math.round(y),
        labeled: !!labeled,
      });
    }

    ctx.restore();

    if (state.chartGeom) state.chartGeom.patterns = drawn;
  }

  /**
   * 畫「推介／進場／出場」事件標記在 K 線圖上。
   * ==================================================================
   *
   * ── 為什麼要有這支（使用者需求）────────────────────────────────
   * 推介追蹤頁原本用 `/api/tracker/chart.png` 產生一張**伺服器端 PNG**，
   * 上面已經有 P／B／X 標記。但那是靜態圖：不能縮放、不能平移、
   * 不能把游標移到某天看數值。使用者要對照「推介之後走了多久、
   * 在哪一天觸發」時，靜態圖只能靠眼睛在兩張圖之間來回比對。
   *
   * 這支把同一份事件資料畫到主圖的 canvas 上，於是：
   *   · 可以縮放／平移到推介那一段
   *   · 游標移到標記上時，既有 tooltip 會顯示該根的 OHLC
   *   · 與其他圖層（買區、均線、型態）疊在同一張圖上對照
   *
   * ── 座標系與去重：沿用 lib/candle-chart.js 的規則，但不共用程式 ──
   * 後端 PNG 用 `normalizeEvents`（日期→最近一根，含週末停牌降級）。
   * 這裡不能直接 require 它——`public/*.js` 是原生 ES5，沒有模組系統，
   * 而 `lib/` 在伺服器端。所以在前端重寫一份等價邏輯。
   *
   * 「重寫」而不是「共用」的風險是兩邊分岔，所以規則寫死在這裡並對齊：
   *   ① 日期不在可見區間 → 不畫（畫在錯的位置比不畫更糟）
   *   ② 同日同種類只留一個（重複畫只會讓圖更亂）
   *   ③ 週末／停牌 → 對到「該日或之前最近」的一根
   *
   * ②③ 在 `mapEventsToIndex` 完成，與 normalizeEvents 的規則一致。
   *
   * ── 視覺：方形徽章 + 字母，刻意與型態的菱形區分 ──────────────
   * 型態是菱形（◆），見頂是箭頭（▼），趨勢是三角（▲▼）。
   * 事件用**方形**，形狀本身就是分類線索——使用者不必先讀字母
   * 就知道「這是事件，不是型態」。
   */
  function drawPickMarkers(ctx, events, opts) {
    if (!events || !events.length) return;

    var xOf = opts.xOf, yOf = opts.yOf;
    var padL = opts.padL, plotW = opts.plotW, padT = opts.padT, plotH = opts.plotH;

    /* 與 lib/candle-chart.js EVENT_STYLE 對齊（同色同字母）。
       兩邊若分岔，網頁與手機推播會看到不同的顏色語彙。 */
    var STYLE = {
      pick: { tag: 'P', color: '#1866cc', label: '推介' },
      entry: { tag: 'B', color: '#d07814', label: '進場' },
      exit: { tag: 'X', color: '#7848a8', label: '出場' },
    };

    var mapped = mapEventsToIndex(events, opts.series, opts.viewStart, opts.viewCount);
    if (!mapped.length) return;

    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';

    var drawn = [];
    /* 標籤避讓：記錄「已經佔用到的右緣」。
       事件常與型態標記同一天，兩者若都往上畫會疊在一起；
       事件一律往下畫（見下），因此只需在事件之間避讓。 */
    var lastLabelRight = -Infinity;

    for (var i = 0; i < mapped.length; i++) {
      var ev = mapped[i];
      var st = STYLE[ev.type] || { tag: 'E', color: '#64748b', label: ev.type };

      var vi = ev.idx - opts.viewStart;
      if (vi < 0 || vi >= opts.viewCount) continue;

      var x = xOf(vi);
      /* 價位：事件有 price 就用它（進場／出場的真實成交價），
         沒有就用該根收盤（推介日只有 refPrice 時已由後端帶入）。
         兩者都沒有 → 退回該根收盤，仍然標得出「哪一天」。 */
      var bar = opts.series[ev.idx] || {};
      var price = isFinite(ev.price) ? ev.price : bar.c;
      var y = yOf(price);
      if (!isFinite(y) || y < padT - 2 || y > padT + plotH + 2) continue;

      /* --- 方形徽章（14×14，圓角 2）--- */
      var s = 7;
      ctx.beginPath();
      roundRect(ctx, x - s, y - s, s * 2, s * 2, 2.5);
      ctx.fillStyle = hexToRgba(st.color, 0.20);
      ctx.fill();
      ctx.strokeStyle = st.color;
      ctx.lineWidth = 1.7;
      ctx.stroke();

      /* 字母：13px 粗體白字。用 fillText 而非路徑，
         因為 10px 以下的路徑字在小螢幕上會糊掉。 */
      ctx.fillStyle = st.color;
      ctx.font = '700 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
      ctx.fillText(st.tag, x, y + 0.5);

      /* --- 文字膠囊：日期（MM-DD）---
         為什麼只放日期不放專有名詞：圖上已有字母，再寫「推介」
         會讓膠囊寬到 60px，在 1250 根日線的視野裡互相重疊。 */
      var text = String(ev.date || '').slice(5) || '';
      var labeled = false;
      if (text) {
        ctx.font = '600 9.5px ui-sans-serif, system-ui, -apple-system, sans-serif';
        var tw = ctx.measureText(text).width;
        var pillW = tw + 9;
        var pillLeft = x - pillW / 2;
        var pillRight = x + pillW / 2;
        /* 往下放：型態／見頂一律往上，事件往下，兩類自然分層。 */
        var py = y + s + 9;

        var fitsX = pillLeft > padL && pillRight < padL + plotW;
        var fitsY = py + 7 < padT + plotH;
        var noOverlap = pillLeft >= lastLabelRight + 5;

        if (fitsX && fitsY && noOverlap) {
          ctx.fillStyle = 'rgba(255,255,255,.94)';
          roundRect(ctx, pillLeft, py - 7, pillW, 14, 4);
          ctx.fill();
          ctx.strokeStyle = hexToRgba(st.color, 0.55);
          ctx.lineWidth = 1;
          ctx.stroke();

          ctx.fillStyle = st.color;
          ctx.fillText(text, x, py);
          lastLabelRight = pillRight;
          labeled = true;
        }
      }

      drawn.push({
        type: ev.type,
        tag: st.tag,
        idx: ev.idx,
        date: ev.date,
        price: price,
        x: Math.round(x),
        y: Math.round(y),
        labeled: labeled,
      });
    }

    ctx.restore();

    /* 掛回 geom，理由與 patterns 完全相同：測試要能斷言
       「圖層真的畫了什麼」，而關閉圖層後必須歸零，
       否則「關閉」這個行為在測試眼裡永遠有效、實際可能已壞。 */
    if (state.chartGeom) state.chartGeom.picks = drawn;
  }

  /**
   * 事件日期 → K 線索引（前端版，規則與 lib/candle-chart.js 一致）。
   *
   * ── 為什麼不能只做 `series.findIndex(b => b.date === ev.date)` ──
   * 那會在兩種真實情況下漏掉事件：
   *   ① 週末／停牌：推介日是週六，圖上沒有那根 → findIndex 回 -1，
   *      事件消失。使用者會以為「這檔沒被推介過」。
   *   ② 日期格式：後端可能是 `2026-12-03T00:00:00Z`，而 bar.date
   *      是 `2026-12-03`。嚴格相等比不到。
   *
   * 正確語意是「該日**或之前最近**的一根」——當天沒交易時，
   * 狀態只可能停在最後一個有交易的交易日。
   *
   * @returns {Array<{type,date,price,idx}>} 已去重、依 idx 排序
   */
  function mapEventsToIndex(events, series, viewStart, viewCount) {
    if (!events || !events.length || !series || !series.length) return [];

    /* 建日期 → 索引表。同一天多根時取**最後**一根
       （日線不該重複，但小時線聚合時可能出現同一天多根）。 */
    var byDay = {};
    for (var i = 0; i < series.length; i++) {
      var k = String((series[i] || {}).date || '').slice(0, 10);
      if (k) byDay[k] = i;
    }
    var days = Object.keys(byDay).sort();
    if (!days.length) return [];

    function idxFor(dateStr) {
      var key = String(dateStr || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return -1;
      if (byDay[key] != null) return byDay[key];
      /* 往前找最近的一根 */
      var best = -1;
      for (var d = 0; d < days.length; d++) {
        if (days[d] <= key) best = byDay[days[d]];
        else break;
      }
      return best;
    }

    var seen = {};
    var out = [];
    for (var e = 0; e < events.length; e++) {
      var ev = events[e] || {};
      if (!ev.date) continue;
      var idx = idxFor(ev.date);
      if (idx < 0) continue;

      var type = String(ev.type || '').trim();
      var dk = type + '@' + idx;
      if (seen[dk]) continue;          // 同日同種類只留一個
      seen[dk] = 1;

      out.push({
        type: type,
        date: String(ev.date).slice(0, 10),
        price: Number(ev.price),
        idx: idx,
      });
    }

    out.sort(function (a, b) { return a.idx - b.idx; });
    return out;
  }

  /**
   * 把 #rrggbb 轉成 rgba() 字串。
   *
   * 為什麼需要：型態的填充色要「同一個色相的半透明版」。
   * 直接寫死 rgba 會讓「改主色」變成要改兩處（描邊與填充），
   * 而兩處一旦不同步，菱形看起來就像壞掉的漸層。
   *
   * 只支援 3/6 位 hex（本專案色票全部是這兩種），
   * 遇到不認識的格式回傳原字串——寧可失去透明效果，
   * 也不要讓整段繪製因為解析失敗而丟例外。
   */
  function hexToRgba(hex, alpha) {
    var h = String(hex || '').trim();
    if (!/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(h)) return hex;
    if (h.length === 4) {
      h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
    }
    var r = parseInt(h.slice(1, 3), 16);
    var g = parseInt(h.slice(3, 5), 16);
    var b = parseInt(h.slice(5, 7), 16);
    return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
  }

  /**
   * 畫趨勢信號標記（▲▼ + 文字）。
   *
   * opts 由 drawChart 傳入，全部是繪圖座標系的參數；
   * 這裡不讀 state，避免與 drawChart 的區域變數（lo/hi/padL…）各算一次而不同步。
   *
   * 定位規則：
   *   UP   → 該 K 線 low   的「下方 2%」（markerPrice 已在 computeTrend 算好）
   *   DOWN → 該 K 線 high  的「上方 2%」
   *
   * 邊界處理（不擴張 lo/hi）：
   *   若標記價落在 Y 軸範圍外，不畫。
   *   這與 lib/candle-chart.js 既有做法一致（`if (y < plotY - 2 || y > plotY + plotH + 2) return`）。
   *
   *   為什麼不改 lo/hi 把標記納進來：
   *     lo/hi 是由「實際繪製的 K 線高低點 ±5%」決定的（規格 A6）。
   *     把它們撐大以容納標記，等於讓「有信號的股票 K 線被壓扁」——
   *     正好是 A6 要解決的問題。而且既有測試用 __geom 的 lo/hi
   *     反推 POC/VAH/VAL 的像素位置，改 lo/hi 會讓那些斷言全部失效。
   *     標記只是註解，不值得為它犧牲 K 線的可讀性。
   *
   * 反疊字（labelMinGap）：
   *   放量急跌時信號可能連續出現。文字若逐根都印，會疊成一團黑。
   *   做法：依 X 排序後，與上一個已印文字的水準距離不足門檻就只畫三角形。
   *   三角形本身仍完整保留——「這裡有信號」這件事永遠不會被省略。
   */
  function drawTrendMarkers(ctx, signals, opts) {
    if (!signals || !signals.length) return;

    var xOf = opts.xOf, yOf = opts.yOf;
    var padL = opts.padL, plotW = opts.plotW, padT = opts.padT, plotH = opts.plotH;
    var viewStart = opts.viewStart, viewCount = opts.viewCount;
    var viewEnd = viewStart + viewCount;

    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';

    var lastLabelRight = -Infinity;
    var drawn = [];

    for (var i = 0; i < signals.length; i++) {
      var s = signals[i];
      // 絕對索引 → 可見區間索引（與 FVG 圖層同一換算規則）
      var vi = s.idx - viewStart;
      if (vi < 0 || vi >= viewCount) continue;

      var x = xOf(vi);
      var y = yOf(s.markerPrice);

      // 超出繪圖區 → 不畫（見上方「邊界處理」）
      if (y < padT - 2 || y > padT + plotH + 2) continue;

      var col = signalColor(s.type);
      var isUp = s.type === 'UP';
      var off = isUp ? 9 : -9;   // 三角形尖端朝 K 線，底邊朝外
      var tipY = y;
      var baseY = y + off;

      /* --- 三角形 --- */
      ctx.beginPath();
      ctx.moveTo(x, tipY);
      ctx.lineTo(x - 5, baseY);
      ctx.lineTo(x + 5, baseY);
      ctx.closePath();
      ctx.fillStyle = col;
      ctx.fill();
      // 白色描邊：疊在實體 K 線上時，純色三角形容易與紅/綠實體融為一體
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      /* --- 文字 --- */
      ctx.font = '600 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
      var text = isUp ? TREND_CFG.labelUp : TREND_CFG.labelDown;
      var tw = ctx.measureText(text).width;
      var pillW = tw + 10;
      var pillLeft = x - pillW / 2;
      var pillRight = x + pillW / 2;
      /**
       * 反疊字：用「與上一個已印標籤的右邊界距離」判斷，而不是中心距離。
       *
       * 中心距離門檻在天真實作下最容易失效：門檻值必須大於標籤寬度才成立，
       * 而標籤寬度是依字串與字型算出來的，寫死一個常數必然有股票踩到。
       * 用邊界判斷則與寬度無關，改文案（例如把「多頭轉折」改成「多頭轉折確認」）
       * 也不需要回頭調參數。
       */
      var fitsLeft = pillLeft > padL && pillRight < padL + plotW;
      var noOverlap = pillLeft >= lastLabelRight + TREND_CFG.labelMinGap;
      var labeled = fitsLeft && noOverlap;
      if (labeled) {
        var ty = isUp ? baseY + 9 : baseY - 9;

        // 白底膠囊：圖上有網格線與均線，純文字會看不清
        var bx = pillLeft;
        var by = ty - 7.5;
        ctx.fillStyle = 'rgba(255,255,255,.92)';
        roundRect(ctx, bx, by, pillW, 15, 4);
        ctx.fill();
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.stroke();

        ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.fillText(text, x, ty);
        lastLabelRight = pillRight;
      }

      drawn.push({
        idx: s.idx, type: s.type,
        x: Math.round(x), y: Math.round(y),
        /**
         * 這一筆有沒有印出文字膠囊。
         *
         * 必須記錄：反疊字是「依序貪心」的，某一個沒印會讓下一個有機會印。
         * 測試若不知道哪些真的印了，就只能假設全部都有印，
         * 於是會對「本來就故意省略」的那些誤報成重疊。
         * 這也是我第一版驗證腳本踩到的坑——它報了兩個假陽性。
         */
        labeled: !!labeled,
      });
    }

    ctx.restore();

    /**
     * 供回歸測試斷言「標記真的畫在對的座標」。
     * 掛在本幀的 geom 上（__geom 是它的別名，見 drawChart 裡的賦值時機）。
     * 只做讀取用途，不影響渲染。
     */
    if (state.chartGeom) state.chartGeom.trend = drawn;
  }

  /**
   * hover 時找出「這根 K 線有沒有信號」。
   *
   * 為什麼用日期比對而不是索引：
   *   hoverIndex 是**可見區間**的索引，signals[].idx 是**完整序列**的索引。
   *   兩者只有未縮放時才相等。用索引比對在放大後會系統性偏移，
   *   使用者 hover 一根沒有信號的 K 線卻跳出信號說明——比不顯示更糟。
   *   日期是兩個座標系共用的識別，且一天一根，不會撞。
   */
  function hoverTrendLines(bar) {
    if (!bar || !state.overlays.trend) return '';
    var tr = state.trend;
    if (!tr || !tr.ok || !tr.signals || !tr.signals.length) return '';
    var key = isoDate(bar.t);
    var hit = null;
    for (var i = 0; i < tr.signals.length; i++) {
      if (tr.signals[i].date === key) { hit = tr.signals[i]; break; }
    }
    if (!hit) return '';
    var col = signalColor(hit.type);
    return '<br><span style="color:' + col + ';font-weight:600">'
      + (hit.type === 'UP' ? '▲ ' + TREND_CFG.labelUp : '▼ ' + TREND_CFG.labelDown)
      + '</span><br><span style="opacity:.75">觸發：</span>' + hit.triggerReason;
  }

  /**
   * hover 時找出「這根 K 線是不是某個見頂信號的頂」。
   *
   * 比對的是 peakIdx 對應的日期，不是觸發日。
   * 理由與繪圖一致：箭頭畫在頂上，所以使用者的滑鼠會落在頂上，
   * 而不是在 8 天後那個「已經跌了一段」的確認日。
   *
   * 但反過來也要能查：hover 到觸發日時，應該說明
   * 「這裡確認了 5 天前的那個頂」——否則使用者看到箭頭卻查不到說明。
   * 所以兩邊都比對，用不同措辭區分。
   */
  function hoverPeakLines(bar) {
    if (!bar || !state.overlays.peak) return '';
    var pk = state.peaks;
    if (!pk || !pk.ok || !pk.peaks || !pk.peaks.length) return '';
    var key = isoDate(bar.t);
    var hit = null, atPeak = false;
    for (var i = 0; i < pk.peaks.length; i++) {
      if (pk.peaks[i].peakDate === key) { hit = pk.peaks[i]; atPeak = true; break; }
      if (pk.peaks[i].date === key) { hit = pk.peaks[i]; atPeak = false; break; }
    }
    if (!hit) return '';

    var col = peakColor(hit.stage);
    var lines = '<br><span style="color:' + col + ';font-weight:600">▼ '
      + hit.stageLabel + '</span>';

    if (atPeak) {
      lines += '<br><span style="opacity:.75">峰值：</span>' + fmtPrice(hit.peakPrice);
      if (hit.idx !== hit.peakIdx) {
        lines += '<br><span style="opacity:.75">於 </span>' + hit.date
          + '<span style="opacity:.75"> 確認（' + (hit.idx - hit.peakIdx + 1) + ' 根後）</span>';
      }
    } else {
      lines += '<br><span style="opacity:.75">此處確認了 </span>' + hit.peakDate
        + '<span style="opacity:.75"> 的高點 ' + fmtPrice(hit.peakPrice) + '</span>';
    }

    /**
     * 從峰值到確認日的回撤幅度。
     *
     * 這個數字是這個圖層最有用的資訊之一：它告訴使用者
     * 「這個型態的訊號有多慢」——失敗突破通常只有 -1~-3%，
     * 結構破壞則已經跌了 15% 以上，那時再減碼為時已晚。
     * 不揭露這件事，使用者會以為四種箭頭一樣即時。
     */
    var dd = hit.drawdownFromPeak;
    if (dd != null && isFinite(dd) && dd < -0.001) {
      lines += '<br><span style="opacity:.75">確認時已回落 </span>'
        + (dd * 100).toFixed(1) + '%';
    }

    lines += '<br><span style="opacity:.7;font-size:11px">' + hit.reason + '</span>';
    return lines;
  }

  /**
   * hover 時找出「這根 K 線是不是某個見底信號的底」。與 hoverPeakLines 對稱。
   *
   * 比對 troughIdx 對應的日期（箭頭畫在真底上），也反查觸發日
   * （使用者 hover 到確認日時要能查到「這裡確認了 8 天前的底」）。
   *
   * ── 一個刻意的不對稱：這裡多印一行「未回測」 ─────────────
   * 見頂的數字（回落幅度）有回測支撐，直接給沒問題。
   * 見底的「已反彈 N%」只是一個事實描述（從低點算到確認日），
   * 但使用者很容易把它讀成「這訊號有效」的證據。
   * 所以在 tooltip 這種最容易被快速掃過的地方，明確標一次來源，
   * 成本是一行灰字，收益是不讓人把觀察當結論。
   */
  function hoverTroughLines(bar) {
    if (!bar || !state.overlays.trough) return '';
    var tr = state.troughs;
    if (!tr || !tr.ok || !tr.troughs || !tr.troughs.length) return '';
    var key = isoDate(bar.t);
    var hit = null, atTrough = false;
    for (var i = 0; i < tr.troughs.length; i++) {
      if (tr.troughs[i].troughDate === key) { hit = tr.troughs[i]; atTrough = true; break; }
      if (tr.troughs[i].date === key) { hit = tr.troughs[i]; atTrough = false; break; }
    }
    if (!hit) return '';

    var col = troughColor(hit.stage);
    var lines = '<br><span style="color:' + col + ';font-weight:600">▲ '
      + hit.stageLabel + '</span>';

    if (atTrough) {
      lines += '<br><span style="opacity:.75">谷值：</span>' + fmtPrice(hit.troughPrice);
      if (hit.idx !== hit.troughIdx) {
        lines += '<br><span style="opacity:.75">於 </span>' + hit.date
          + '<span style="opacity:.75"> 確認（' + (hit.idx - hit.troughIdx + 1) + ' 根後）</span>';
      }
    } else {
      lines += '<br><span style="opacity:.75">此處確認了 </span>' + hit.troughDate
        + '<span style="opacity:.75"> 的低點 ' + fmtPrice(hit.troughPrice) + '</span>';
    }

    /* 從谷值到確認日的反彈幅度（正數）。對稱見頂的 drawdownFromPeak。 */
    var rb = hit.reboundFromTrough;
    if (rb != null && isFinite(rb) && rb > 0.001) {
      lines += '<br><span style="opacity:.75">確認時已反彈 </span>'
        + (rb * 100).toFixed(1) + '%';
    }

    lines += '<br><span style="opacity:.7;font-size:11px">' + hit.reason + '</span>';
    lines += '<br><span style="opacity:.55;font-size:10px">未經回測，僅為規則觸發</span>';
    return lines;
  }

  /**
   * hover 時說明「這根 K 線上有哪些進場型態」。
   *
   * ── 與見頂／見底 tooltip 的關鍵差異 ────────────────────────
   * 那兩者要處理「箭頭畫在 peakIdx 但文字寫在觸發日」的雙軸問題，
   * 所以得比對兩個日期欄位。型態只有單一觸發日，比對一個就夠。
   *
   * ── 同一天可能有多個型態 ──────────────────────────────────
   * 實測會發生：VCP 突破當天同時符合「回踩吞沒」（放量陽線包覆
   * 前一天陰線，而那天的低點剛好碰到 EMA20）。這不是 bug，
   * 是兩個獨立規則同時成立——那天的訊號強度其實更高。
   * 所以這裡用迴圈收集全部，不是找到第一個就 break。
   */
  function hoverPatternLines(bar) {
    if (!bar || !state.overlays.pattern) return '';
    var pt = state.patterns;
    if (!pt || !pt.ok || !pt.marks || !pt.marks.length) return '';

    var key = isoDate(bar.t);
    var hits = [];
    for (var i = 0; i < pt.marks.length; i++) {
      if (pt.marks[i].date === key) hits.push(pt.marks[i]);
    }
    if (!hits.length) return '';

    var out = '';
    hits.forEach(function (h) {
      out += '<br><span style="color:' + h.color + ';font-weight:600">◆ '
        + h.label + '</span>';
      out += '<br><span style="opacity:.75">依據：</span>'
        + '<span style="font-size:11px">' + h.reason + '</span>';
      /* 止損參考：型態的實用價值一半在這裡，不能只說「有訊號」 */
      if (h.stopLoss != null && isFinite(h.stopLoss)) {
        out += '<br><span style="opacity:.75">止損參考：</span>' + fmtPrice(h.stopLoss);
        if (h.riskPct != null && isFinite(h.riskPct)) {
          out += '<span style="opacity:.55">（' + h.riskPct.toFixed(1) + '%）</span>';
        }
      }
      if (h.ref) {
        out += '<br><span style="opacity:.5;font-size:10px">' + h.ref + '</span>';
      }
    });
    out += '<br><span style="opacity:.55;font-size:10px">未經回測，僅為規則觸發</span>';
    return out;
  }

  /* ---- 滑鼠互動 ---- */
  /**
   * A1：三種模式對應框架的三層濾網。
   * 模式只決定「哪些圖層該開」，不改變任何計算。
   *
   * ⚠ 每個 preset 必須**完整列出 state.overlays 的每一個鍵**。
   *   這裡踩過一次：原本三種基本模式只寫了 7 個鍵
   *   （ma/trend/levels/vp/fvg/boll/vol），而 state.overlays 實際有 14 個。
   *   因為 applyMode 只覆寫 preset 裡存在的 key，沒寫到的鍵就**保留上一次的值**。
   *   於是「先按四工具（cmma/fib/chan/gaps 全開）→ 再按日線結構」
   *   之後，四工具的通道與 Fib 還留在圖上，而模式按鈕已經顯示「日線結構」。
   *   畫面看起來像模式壞了，其實是狀態沒被完整覆蓋。
   *
   *   這種 bug 特別難查，因為它只在「切換順序」上出錯：
   *   重新整理後直接按日線結構是正常的。所以修法不是補資料，是補齊鍵。
   *
   * ⚠ 唯一刻意不歸模式管的鍵是 `peak` / `trough`（見下方長註解），
   *   它們必須**明確寫成 false 或保留**，不能靠「沒寫到所以不動」來達成，
   *   否則讀 code 的人無法分辨「這是設計」還是「這是漏寫」。
   */
  var MODES = {
    // 第一層（日線）：看防守區在哪。留下結構與成本分佈，關掉短均線與布林。
    // trend 保留開啟：日線本來就是看「這波轉折發生在哪」的主要週期。
    structure: {
      ma: false, trend: true, levels: true, vp: true, fvg: true, boll: false, vol: false,
      cmma: false, fib: false, chan: false, gaps: false, pattern: false,
    },
    // 第二層（1H／15M）：看是真跌破還是掃損。留下支撐壓力與缺口。
    // trend 關閉：EMA 交叉在日線以下週期雜訊太多，短線容易被假信號誤導。
    confirm: {
      ma: false, trend: false, levels: true, vp: false, fvg: true, boll: false, vol: true,
      cmma: false, fib: false, chan: false, gaps: false, pattern: false,
    },
    // 第三層（5M）：看現在該不該扣扳機。幾乎全部關掉，只留決策線與缺口。
    execute: {
      ma: false, trend: false, levels: true, vp: false, fvg: true, boll: false, vol: false,
      cmma: false, fib: false, chan: false, gaps: false, pattern: false,
    },
    /**
     * 四工具模式：一次看齊「五均線 + 八階 Fib + 平行通道 + 缺口／內包」。
     *
     * ── 為什麼要關掉 ma（MA5/10/20/60）──────────────────────
     * 五均線（EMA8/21+SMA50/100/200）與原有四條短均線在畫面上是
     * 兩組獨立的線，全開就是 9 條線壓在 250 根 K 線上——那不是
     * 「資訊豐富」，是「看不出任何東西」。四工具模式要的是乾淨的
     * 多空排列判讀，所以只留四工具那一組。
     *
     * ── 為什麼關掉 vp（籌碼分佈）與 fvg ────────────────────
     * 兩者都是填色帶，會與通道的半透明填充、缺口的虛線框互相干擾。
     * 而且四工具模式的重點是「價位結構」，不是「成交密集區」。
     *
     * ── 為什麼留著 trend ──────────────────────────────────
     * 趨勢圖層畫的是 EMA12/26+MA50 與轉折箭頭，與四工具五均線
     * 高度重疊但**語義不同**（一個是「什麼時候轉折」，一個是
     * 「現在排列如何」）。留著會有點擠，但關掉會讓人失去轉折點
     * 的定位參考。折衷：留 trend，因為它的箭頭在均線上方，
     * 不會被線蓋住。
     */
    tools: {
      ma: false, trend: true, levels: true, vp: false, fvg: false, boll: false, vol: true,
      cmma: true, fib: true, chan: true, gaps: true, pattern: false,
    },
  };

  /**
   * 模式**刻意不控制**的圖層：`peak` / `trough` / `picks`。
   *
   * 理由：模式回答的是「我現在在做哪一層的決策」（日線結構／小時確認／
   * 分鐘進場），而見頂／見底信號回答的是「這檔股票目前的頭部或底部風險」——
   * 後者跟你在哪個週期操作無關。把一個三週前形成的結構破壞頂
   * 因為切到 5 分鐘模式就隱藏起來，會讓人在最需要警覺的時候看不到它。
   *
   * ── 為什麼 picks（推介標記）也屬於這一類 ────────────────────
   * 它標記的是「這檔股票曾在某日被推介、某日進場、某日出場」，
   * 那是**已發生的歷史事實**，不是當前週期上的技術訊號。
   * 若讓模式管它，切到 5 分鐘模式就會把「你在兩週前被推介買過這檔」
   * 這件事藏起來——那正好是最該被記得的資訊（決定要不要再加碼、
   * 或是否已經出場了）。所以與 peak／trough 同樣豁免。
   *
   * ⚠ 注意這與「圖層按鈕預設關閉」是兩件事：picks 在 state.overlays
   *   的初始值仍是 false（見 state 定義），使用者要自己開。豁免說的是
   *   「切換模式時不要去動它」，不是「預設幫他打開」。
   *   兩者混在一起會導致「切一次模式，推介標記就自己跳出來」。
   *
   * ⚠ 為什麼要寫成一份清單，而不是「preset 裡剛好沒寫到」：
   *   兩者在執行結果上一樣，在可維護性上完全相反。
   *   沒有這份清單時，讀 code 的人無法分辨某個鍵是「設計上不管」
   *   還是「改版時漏掉了」——而本檔已經真的漏過一次
   *   （見 MODES 上方的說明）。有了清單，`assertModesComplete()`
   *   才能把「除了這幾個，其餘每個鍵都必須被每個 preset 覆寫」
   *   變成一條會自己失敗的斷言，而不是一句註解。
   *
   * ── 為什麼 news 也在這份清單裡 ───────────────────────────
   * 消息層回答的是「這檔最近發生過什麼事」，與操作週期無關。
   * 切到 5 分鐘模式就把上週的重要新聞標記清掉，正好在最短線的
   * 時候遮住最需要知道的事。而且 news 開啟時會發一個額外請求，
   * 若讓模式去動它，切模式就會反覆打 /api/stock-news-ai。
   */
  var MODE_EXEMPT = ['peak', 'trough', 'news', 'picks'];

  /**
   * 開發期自我檢查：MODES 的每個 preset 必須覆寫所有非豁免的圖層鍵。
   *
   * 這條檢查的價值在於**它會失敗**。原本的 bug（切模式後殘留上一模式的
   * 圖層）不會讓任何測試紅燈、不會寫 console、畫面也只是「東西比較多」，
   * 只能靠人眼發現。把契約寫成斷言後，以後新增圖層鍵若忘了加進 preset，
   * 開啟 DevTools 就會立刻看到，而不是等使用者回報「模式壞了」。
   *
   * 只在有 console 的環境提示，不 throw：這是提示，不是防護牆，
   * 不該因為一個漏寫就讓整個圖表不畫。
   */
  function assertModesComplete() {
    var keys = Object.keys(state.overlays).filter(function (k) {
      return MODE_EXEMPT.indexOf(k) < 0;
    });
    var missing = [];
    Object.keys(MODES).forEach(function (name) {
      var preset = MODES[name];
      keys.forEach(function (k) {
        if (!Object.prototype.hasOwnProperty.call(preset, k)) missing.push(name + '.' + k);
      });
    });
    if (missing.length && typeof console !== 'undefined' && console.warn) {
      console.warn('[MODES] 下列圖層鍵未被模式覆寫，切換時會殘留上一模式的值：'
        + missing.join(', ')
        + '（若為刻意保留，請加入 MODE_EXEMPT）');
    }
    return missing;
  }

  /**
   * 更新 <details> 摺疊標題上的「N 項開啟」。
   *
   * 為什麼需要：13 顆圖層移進 <details> 之後，展開前看不到任何一顆
   * 的狀態。若標題寫死「4 項開啟」，使用者切到四工具模式（實際 7 顆開）
   * 或全關（0 顆開）時標題仍是 4，那個數字就成了錯的資訊——
   * 比不寫更糟，因為它看起來像量測結果。
   *
   * 分母刻意不放：13 顆的分母對「現在開幾顆」這個問題沒有幫助，
   * 反而讓標題變長。0 顆時改寫「全關」，避免出現「0 項開啟」這種
   * 兩個否定疊在一起的句子。
   */
  function updateLayersCount() {
    var el = $('chartLayersCount');
    if (!el) return;
    var on = Object.keys(state.overlays).filter(function (k) { return !!state.overlays[k]; }).length;
    el.textContent = on ? on + ' 項開啟' : '全關';
  }

  /**
   * 套用一個工具組。
   *
   * @param {string} idOrName  工具組 id（'mode:structure' / 'cg_xxx'）。
   *   也接受舊的裸名（'structure'），因為既有的測試與 cockpit 都還在用它。
   */
  function applyMode(idOrName) {
    var id = String(idOrName || '');
    if (id.indexOf('mode:') !== 0 && id.indexOf('cg_') !== 0) id = 'mode:' + id;

    var preset = null;
    if (id.indexOf('mode:') === 0) {
      preset = MODES[id.slice(5)] || null;
    } else {
      var hit = cgList().filter(function (g) { return g.id === id; })[0];
      preset = hit ? hit.preset : null;
    }
    if (!preset) return;

    /* 逐鍵覆寫 preset 的內容；若某鍵只存在於 state.overlays 而不在
       preset（且不在豁免清單），代表 MODES 漏寫——assertModesComplete
       會在啟動時警告。這裡不主動補 false，因為那會把「漏寫」掩蓋掉，
       讓同一個錯誤安靜地繼續存在。

       ⚠ 自訂模式走的是同一段程式。它的 preset 在 cgRead 裡已驗證
         「12 個鍵都是布林」，所以不會有缺鍵。這正是刻意的地方：
         出廠與自訂共用一條套用路徑，就不會出現「只有自己存過的模式
         才會漏套某個圖層」這種無法重現的 bug。 */
    Object.keys(preset).forEach(function (k) { state.overlays[k] = preset[k]; });
    // 同步 tab 按鈕的高亮狀態
    // 只同步「資料圖層」鈕：`#raToolBtn` 雖然也是 .tab，但它代表的是
    // 互動工具而非圖層，其 active 狀態由 range-analysis.js 的 paintToolBtn()
    // 管理。在這裡一起 toggle 會讓切模式把 AI 工具悄悄關掉（或打開），
    // 而使用者在那之前才剛按過它 —— 那是一次沒有任何理由的越權改動。
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
      var key = b.dataset.overlay;
      if (!key || !Object.prototype.hasOwnProperty.call(state.overlays, key)) return;
      b.classList.toggle('active', !!state.overlays[key]);
    });
    state.modeId = id;
    Array.prototype.forEach.call(document.querySelectorAll('.mode-btn'), function (b) {
      b.classList.toggle('active', b.dataset.modeId === id);
    });
    updateLayersCount();
    drawChart();
  }

  function clearModeActive() {
    Array.prototype.forEach.call(document.querySelectorAll('.mode-btn'), function (b) {
      b.classList.remove('active');
    });
  }

  /* ============================================================
     自訂工具組（回饋 #28 / #35）
     ------------------------------------------------------------
     使用者原話：
       #28「可不可以將四種模式改為自定義的模型, 將自己定好的工具自由組合?」
       #35「將工具欄的四個模式改為可以由使用者自定義的模式,可以自行將
            圖層組合並保存模式」

     也就是說：不是「再多給我三個模式」，而是「讓我刪掉你的、存我自己的」。

     ── 為什麼改的是 MODES 的來源，不是新增一組按鈕 ─────────────
     原本四個模式是 MODES 這個字面物件，applyMode 直接查它。
     若另外做一組「自訂模式」按鈕，使用者會同時看到「結構／確認／
     執行／四工具」+「我的1／我的2」，而 #28 的訴求正是「把四個模式
     改為自定義」—— 兩組並存等於沒解決。

     所以做法是：MODES 保留為**出廠預設**（不可刪，作為「恢復預設」
     的依據），實際渲染與套用一律走 groups() —— 它回傳
     「出廠預設 + 使用者自訂」合併後、且經使用者改名／排序／刪除的結果。

     ── 為什麼要能刪掉出廠的 ───────────────────────────────────
     使用者的原話是「將四個模式改為自定義」。若出廠四個不能動，
     那就還是「你的四個 + 我的」，不是「我的」。所以允許隱藏
     （hidden 清單），但資料本身留在 MODES 裡 ——
     「恢復預設」才有東西可還原，而且不必碰 localStorage 的相容性。

     ── 存哪裡 ────────────────────────────────────────────────
     localStorage。跟 SUB_TAB_KEY 同一套處理（try/catch，隱私模式下
     拿不到就退回出廠值，絕不因此報錯）。
     不寫進後端：這是純顯示偏好，且每位使用者的圖層組合只對他本人
     有意義；為它加一張表、一支 API、一次 migration 不划算。

     ── 一個模式存的是什麼 ────────────────────────────────────
     就是那 12 個圖層鍵的布林值（不含 MODE_EXEMPT 的 peak/trough/news）。
     與 MODES 的 preset 同一個形狀 —— 這樣 applyMode 完全不必改，
     自訂模式與出廠模式走同一條路徑，不會出現「自訂的某個鍵漏套用」
     這種只在使用者自己存過的模式上才會發生的 bug。
     ============================================================ */

  var CG_KEY = 'sa.chartGroups.v1';
  /** 可被模式控制的圖層鍵（與 MODES 的 preset 同構，MODE_EXEMPT 除外） */
  var CG_LAYER_KEYS = [
    'ma', 'trend', 'levels', 'vp', 'fvg', 'boll', 'vol',
    'cmma', 'fib', 'chan', 'gaps', 'pattern',
  ];
  /** 圖層的中文短名（給編輯器勾選清單用；沒列到的用 key 本身） */
  var CG_LAYER_LABEL = {
    ma: '均線', trend: '趨勢', levels: '支撐壓力', vp: '籌碼分佈',
    fvg: 'FVG 缺口', boll: '布林', vol: '量能',
    cmma: '五均線', fib: 'Fib 八階', chan: '通道', gaps: '缺口／內包',
    pattern: '進場型態',
  };

  /**
   * 讀取使用者設定。
   *
   * 回傳形狀一律補齊，呼叫端不必到處判斷 null：
   *   { version:1, hidden:[], custom:[{id,name,preset}], order:[] }
   *
   * ⚠ 這裡一定要「壞資料就整份丟掉、退回預設」。
   *   localStorage 是使用者可以手改的，也可能是上一個版本寫的。
   *   半殘的設定（例如 custom[0].preset 少了 keys）會讓某個模式
   *   切換時只套用一半圖層 —— 那正是 MODES 註解裡記載過的
   *   「切模式後殘留上一模式圖層」的老 bug，只是這次發生在
   *   使用者自己存過的模式上，更難重現。
   */
  function cgRead() {
    var empty = { version: 1, hidden: [], custom: [], order: [] };
    var raw = null;
    try { raw = window.localStorage.getItem(CG_KEY); } catch (e) { return empty; }
    if (!raw) return empty;
    var d = null;
    try { d = JSON.parse(raw); } catch (e) { return empty; }
    if (!d || typeof d !== 'object') return empty;

    var out = { version: 1, hidden: [], custom: [], order: [] };
    if (Object.prototype.toString.call(d.hidden) === '[object Array]') {
      out.hidden = d.hidden.filter(function (id) { return typeof id === 'string'; });
    }
    if (Object.prototype.toString.call(d.order) === '[object Array]') {
      out.order = d.order.filter(function (id) { return typeof id === 'string'; });
    }
    if (Object.prototype.toString.call(d.custom) === '[object Array]') {
      d.custom.forEach(function (g) {
        if (!g || typeof g !== 'object') return;
        if (typeof g.id !== 'string' || !/^cg_[A-Za-z0-9_]+$/.test(g.id)) return;
        if (typeof g.name !== 'string' || !g.name) return;
        var p = g.preset;
        /* preset 必須「每一個鍵都是布林」才算完整 —— 缺鍵就整組丟掉 */
        if (!p || typeof p !== 'object') return;
        for (var i = 0; i < CG_LAYER_KEYS.length; i += 1) {
          if (typeof p[CG_LAYER_KEYS[i]] !== 'boolean') return;
        }
        var preset = {};
        CG_LAYER_KEYS.forEach(function (k) { preset[k] = p[k]; });
        out.custom.push({ id: g.id, name: String(g.name).slice(0, 12), preset: preset });
      });
    }
    return out;
  }

  function cgWrite(cfg) {
    try { window.localStorage.setItem(CG_KEY, JSON.stringify(cfg)); } catch (e) { /* 忽略 */ }
  }

  /** 目前這台機器上「看得到」的工具組（出廠未隱藏 + 自訂），依 order 排序 */
  function cgList() {
    var cfg = cgRead();
    var all = [];

    // 出廠預設：id 用 'mode:xxx'，避免與自訂的 'cg_xxx' 撞
    Object.keys(MODES).forEach(function (name) {
      if (cfg.hidden.indexOf('mode:' + name) >= 0) return;
      all.push({ id: 'mode:' + name, name: MODE_LABEL[name] || name, preset: MODES[name], builtin: name });
    });
    cfg.custom.forEach(function (g) {
      if (cfg.hidden.indexOf(g.id) >= 0) return;
      all.push({ id: g.id, name: g.name, preset: g.preset, builtin: null });
    });

    /* order 只決定「有列到的」的先後；沒列到的（新加的出廠模式、
       剛存的自訂模式）接在後面，保持它們的存在感 ——
       若照 order 嚴格排序，新存一個模式會不知道跑到哪裡去。 */
    if (cfg.order.length) {
      var rank = {};
      cfg.order.forEach(function (id, i) { rank[id] = i; });
      all.sort(function (a, b) {
        var ra = rank[a.id] === undefined ? 1e6 : rank[a.id];
        var rb = rank[b.id] === undefined ? 1e6 : rank[b.id];
        return ra - rb;
      });
    }
    return all;
  }

  var MODE_LABEL = { structure: '結構', confirm: '確認', execute: '執行', tools: '四工具' };

  /**
   * 依目前設定重畫模式列。
   *
   * ── 為什麼是「重畫」而不是「隱藏既有 DOM」 ──────────────────
   * 順序可自訂、可以刪除、可以新增，隱藏式做法要處理
   * 「隱藏→又恢復」時原本的順序已經不對了。整組重建比較短，
   * 而且 cockpit 是**搬移節點**（不是複製），重建後必須重新
   * 交回 ckSlotMode —— 見下方 host 判斷。
   *
   * ⚠ 事件用委派，不逐顆綁。
   *   本專案已經在同一個地方踩過：renderRangeButtons 用 innerHTML
   *   重寫時間區間按鈕後，舊的 addEventListener 隨節點一起消失，
   *   新的按鈕完全沒有反應（而且要點一次才會發現）。
   */
  function cgRender() {
    var host = $('modeGroup');
    if (!host) return;
    var list = cgList();
    var cur = state.modeId || null;

    var html = '';
    list.forEach(function (g) {
      html += '<button type="button" class="mode-btn' + (g.id === cur ? ' active' : '')
        + '" data-mode-id="' + g.id + '" title="' + cgEsc(g.name) + '：'
        + cgSummary(g.preset) + '">' + cgEsc(g.name) + '</button>';
    });
    /* 一顆「自訂…」入口。刻意放在同一列最右，因為使用者的動作
       起點是「我想調一組」而不是「我要去設定頁」。
       它的 class 是 mode-btn 但沒有 data-mode-id —— 委派處理器
       靠這一點區分，不需要額外狀態。 */
    html += '<button type="button" class="mode-btn mode-btn-cfg" '
      + 'title="自訂工具組：勾選圖層、命名、儲存">自訂…</button>';
    host.innerHTML = html;

    /*
     * 重建後節點是新的。若現在處於 workbench（cockpit 已啟動），
     * 這組按鈕必須還待在 ckSlotMode 裡 —— innerHTML 只換了內容，
     * host 本身沒被搬走，所以位置是對的；這裡不必重搬。
     * 但 `is-expanded` 之類由 cockpit 加在祖先上的 class 仍有效。
     */
  }

  /** 一行摘要：把 preset 裡開啟的圖層名字串起來（給 title 用） */
  function cgSummary(preset) {
    var on = CG_LAYER_KEYS.filter(function (k) { return preset[k]; });
    if (!on.length) return '全部圖層關閉';
    return on.map(function (k) { return CG_LAYER_LABEL[k] || k; }).join('、');
  }

  function cgEsc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  /* ── 編輯器狀態 ────────────────────────────────────────────
     只存「正在編輯哪一組、那一組目前的勾選」。與 localStorage
     完全分離：沒按儲存就關掉，什麼都不會留下 —— 這是對話框應有的
     語意（相對於「即時生效」的圖層按鈕）。 */
  var cgEdit = null; /* { id, name, preset, builtin } */

  function openGroupEditor() {
    var modal = $('cgModal');
    if (!modal) return;
    /* 預設編輯「目前套用的那一組」，沒有就編輯第一組 */
    var list = cgList();
    var start = list.filter(function (g) { return g.id === state.modeId; })[0] || list[0];
    cgEditSelected(start ? start.id : null);
    modal.hidden = false;
    document.body.classList.add('cg-open');
    /* 焦點移到名稱輸入：使用者的第一個動作通常是改名或勾圖層 */
    var nm = $('cgName');
    if (nm) { try { nm.focus(); nm.select(); } catch (e) {} }
  }

  function closeGroupEditor() {
    var modal = $('cgModal');
    if (modal) modal.hidden = true;
    document.body.classList.remove('cg-open');
    cgEdit = null;
  }

  /**
   * 選取某一組來編輯。
   *
   * ⚠ 這裡刻意「複製」preset 而不是引用。
   *   若直接引用 MODES.structure，勾選的瞬間就改了出廠預設 ——
   *   關掉對話框不儲存也不會還原，因為出廠值已經被就地改掉了。
   *   那種 bug 在使用者重新整理後才發現「結構模式怎麼跟我印象不同」。
   */
  function cgEditSelected(id) {
    var list = cgList();
    var hit = list.filter(function (g) { return g.id === id; })[0] || null;
    if (!hit) { cgEdit = null; cgPaint(); return; }
    var preset = {};
    CG_LAYER_KEYS.forEach(function (k) { preset[k] = !!hit.preset[k]; });
    cgEdit = { id: hit.id, name: hit.name, preset: preset, builtin: hit.builtin };
    cgPaint();
  }

  /** 把 cgEdit 畫到編輯器上（清單 + 勾選 + 按鈕狀態） */
  function cgPaint() {
    var listEl = $('cgList');
    var layersEl = $('cgLayers');
    var nameEl = $('cgName');
    var delBtn = $('cgDelete');
    var saveBtn = $('cgSave');
    var hintEl = $('cgHint');

    if (listEl) {
      var list = cgList();
      var html = '';
      list.forEach(function (g) {
        var on = cgEdit && cgEdit.id === g.id;
        html += '<li><button type="button" class="cg-item' + (on ? ' is-on' : '')
          + '" data-cg-pick="' + g.id + '">'
          + '<span class="cg-item-n">' + cgEsc(g.name) + '</span>'
          + (g.builtin ? '<span class="cg-badge">出廠</span>' : '')
          + '</button></li>';
      });
      if (!list.length) html = '<li class="cg-empty">還沒有任何工具組</li>';
      listEl.innerHTML = html;
    }

    if (nameEl) nameEl.value = cgEdit ? cgEdit.name : '';
    if (nameEl) nameEl.disabled = !cgEdit;

    if (layersEl) {
      var lh = '';
      CG_LAYER_KEYS.forEach(function (k) {
        var on = cgEdit ? !!cgEdit.preset[k] : false;
        lh += '<label class="cg-layer' + (on ? ' is-on' : '') + '">'
          + '<input type="checkbox" data-cg-layer="' + k + '"'
          + (on ? ' checked' : '') + (cgEdit ? '' : ' disabled') + '>'
          + '<span>' + cgEsc(CG_LAYER_LABEL[k] || k) + '</span></label>';
      });
      layersEl.innerHTML = lh;
    }

    /* 出廠模式可以「隱藏」（等於刪掉），但不能真的消滅 ——
       恢復出廠模式靠的就是它還在 MODES 裡。所以按鈕文字要說清楚。 */
    if (delBtn) {
      delBtn.disabled = !cgEdit;
      delBtn.textContent = cgEdit && cgEdit.builtin ? '從清單移除' : '刪除這一組';
      delBtn.title = cgEdit && cgEdit.builtin
        ? '從你的清單移除（可用「恢復出廠模式」找回）'
        : '永久刪除這一組自訂工具組';
    }
    if (saveBtn) saveBtn.disabled = !cgEdit;

    if (hintEl) {
      if (!cgEdit) {
        hintEl.textContent = '按左邊「新增一組」開始，或選一組現有的來改。';
      } else if (cgEdit.builtin) {
        hintEl.textContent = '這是出廠模式。儲存會建立一份你自己的副本，不會改動出廠預設。';
      } else {
        var n = CG_LAYER_KEYS.filter(function (k) { return cgEdit.preset[k]; }).length;
        hintEl.textContent = n
          ? '已勾 ' + n + ' 個圖層。'
          : '還沒勾任何圖層 —— 存成空白組合也是合法的（等於「全部關掉」）。';
      }
    }
  }

  /** 儲存：新組 → 建新 id；出廠模式 → 另存副本；自訂組 → 就地更新 */
  function cgSave() {
    if (!cgEdit) return;
    var nameEl = $('cgName');
    var name = (nameEl ? String(nameEl.value || '') : '').trim().slice(0, 12);
    if (!name) {
      /* 不讓空名字存進去：按鈕會變成一個點不出東西的空白。
         用提示而不是 alert —— alert 會鎖住整個頁面，而且在
         使用者只是想清空重打時特別煩人。 */
      if (nameEl) { nameEl.focus(); nameEl.classList.add('is-bad'); }
      var hintEl = $('cgHint');
      if (hintEl) hintEl.textContent = '請先給這一組一個名字（1～12 字）。';
      return;
    }
    if (nameEl) nameEl.classList.remove('is-bad');

    var cfg = cgRead();

    /*
     * ⚠ 三種情況，不是兩種。
     *
     * 一開頭只寫了「出廠 → 另存副本 / 其他 → 就地更新」，於是
     * 「新增一組」的 cgEdit.id 是 null，走進更新分支後在
     * cfg.custom 裡找不到 id === null 的項目，`if (!found) return;`
     * 就直接返回了 —— 按鈕有按下去的反應（樣式沒變、對話框沒關），
     * 但**什麼都沒存**，localStorage 仍是 null。
     *
     * 這個 bug 是 e2e 抓到的：斷言「存好後模式列出現『我的短線』」
     * 轉紅，而此時 console 完全乾淨。純手動測試時很容易誤判成
     * 「我是不是沒按到儲存」。
     */
    if (cgEdit.builtin) {
      /* 出廠模式 → 建一份自訂副本，並把出廠那一個從清單隱藏。
         為什麼要隱藏而不是留著：使用者的訴求是「把四個模式改為
         自定義」，留著就還是「你的四個 + 我的」。 */
      var nid = 'cg_' + Date.now().toString(36);
      cfg.custom.push({ id: nid, name: name, preset: cgEdit.preset });
      if (cfg.hidden.indexOf(cgEdit.id) < 0) cfg.hidden.push(cgEdit.id);
      cgWrite(cfg);
      cgEditSelected(nid);
    } else if (!cgEdit.id) {
      /* 新增一組（id 還是 null）—— 直接建一個新 id */
      var nid2 = 'cg_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      cfg.custom.push({ id: nid2, name: name, preset: cgEdit.preset });
      cgWrite(cfg);
      cgEditSelected(nid2);
    } else {
      var found = false;
      cfg.custom.forEach(function (g) {
        if (g.id !== cgEdit.id) return;
        g.name = name;
        g.preset = cgEdit.preset;
        found = true;
      });
      if (!found) return;
      cgWrite(cfg);
      cgEdit.name = name;
      cgPaint();
    }
    cgRender();
    /* 存完立刻套用 —— 使用者剛設定的組合就是他想看的東西，
       還要再回去按一下按鈕才生效，是一個沒有理由的多餘步驟。 */
    applyMode(cgEdit.id);
  }

  function cgDelete() {
    if (!cgEdit) return;
    var cfg = cgRead();
    if (cgEdit.builtin) {
      if (cfg.hidden.indexOf(cgEdit.id) < 0) cfg.hidden.push(cgEdit.id);
      cgWrite(cfg);
      var wasActive = state.modeId === cgEdit.id;
      var list = cgList();
      cgEditSelected(list.length ? list[0].id : null);
      cgRender();
      /* 被移除的正好是套用中的那一組 → 退回第一組，不要留下
         「沒有高亮但圖層還是舊的」這種半套狀態 */
      if (wasActive && list.length) applyMode(list[0].id);
      return;
    }
    cfg.custom = cfg.custom.filter(function (g) { return g.id !== cgEdit.id; });
    cfg.order = cfg.order.filter(function (id) { return id !== cgEdit.id; });
    cgWrite(cfg);
    var rest = cgList();
    cgEditSelected(rest.length ? rest[0].id : null);
    cgRender();
    if (state.modeId === cgEdit.id && rest.length) applyMode(rest[0].id);
  }

  function cgRestore() {
    var cfg = cgRead();
    /* 只清 hidden，不動 custom。
       「恢復出廠模式」的語意是「把出廠那幾個找回來」，
       不是「把我存的全部刪掉」—— 後者使用者沒要求，
       而且刪掉就救不回來了。 */
    cfg.hidden = cfg.hidden.filter(function (id) { return id.indexOf('mode:') !== 0; });
    cgWrite(cfg);
    cgRender();
    var list = cgList();
    cgEditSelected(list.length ? list[0].id : null);
  }

  /** 綁定編輯器（只綁一次；節點由 index.html 提供，不會被重建） */
  function bindGroupEditor() {
    var modal = $('cgModal');
    if (!modal) return;

    var closeBtn = $('cgClose');
    if (closeBtn) closeBtn.addEventListener('click', closeGroupEditor);

    /* 點背景關閉：只在「按下的點就是背景本身」時關。
       用 click 而不是 mousedown 判斷，否則從對話框內拖到背景放開
       也會被當成「點背景」而關掉 —— 使用者在選字時很容易這樣。 */
    modal.addEventListener('click', function (ev) {
      if (ev.target === modal) closeGroupEditor();
    });

    var listEl = $('cgList');
    if (listEl) {
      listEl.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('[data-cg-pick]') : null;
        if (!btn) return;
        cgEditSelected(btn.dataset.cgPick);
      });
    }

    var layersEl = $('cgLayers');
    if (layersEl) {
      layersEl.addEventListener('change', function (ev) {
        var cb = ev.target;
        if (!cb || !cb.dataset || !cb.dataset.cgLayer) return;
        if (!cgEdit) return;
        cgEdit.preset[cb.dataset.cgLayer] = !!cb.checked;
        /* 立即反映勾選樣式與說明文字，但不重畫整份（重畫會讓
           checkbox 失焦，鍵盤使用者會被迫重新 Tab 到那一格） */
        var lab = cb.parentNode;
        if (lab && lab.classList) lab.classList.toggle('is-on', !!cb.checked);
        var hintEl = $('cgHint');
        if (hintEl) {
          var n = CG_LAYER_KEYS.filter(function (k) { return cgEdit.preset[k]; }).length;
          hintEl.textContent = n ? '已勾 ' + n + ' 個圖層。'
            : '還沒勾任何圖層 —— 存成空白組合也是合法的（等於「全部關掉」）。';
        }
      });
    }

    var nameEl = $('cgName');
    if (nameEl) {
      nameEl.addEventListener('input', function () {
        if (cgEdit) cgEdit.name = String(nameEl.value || '').slice(0, 12);
        nameEl.classList.remove('is-bad');
      });
    }

    var newBtn = $('cgNew');
    if (newBtn) {
      newBtn.addEventListener('click', function () {
        /* 新組的起點是「目前畫面上的圖層」——使用者通常是看到
           某個組合不錯，想把它存下來，而不是從空白開始勾 12 次。 */
        var preset = {};
        CG_LAYER_KEYS.forEach(function (k) { preset[k] = !!state.overlays[k]; });
        cgEdit = { id: null, name: '', preset: preset, builtin: null };
        cgPaint();
        var nm = $('cgName');
        if (nm) { nm.focus(); }
        var hintEl = $('cgHint');
        if (hintEl) hintEl.textContent = '這組的起點是「畫面上目前的圖層」，改完按儲存。';
        if (nm) nm.classList.remove('is-bad');
      });
    }

    var saveBtn = $('cgSave');
    if (saveBtn) saveBtn.addEventListener('click', cgSave);
    var delBtn = $('cgDelete');
    if (delBtn) delBtn.addEventListener('click', cgDelete);
    var resBtn = $('cgRestore');
    if (resBtn) resBtn.addEventListener('click', cgRestore);

    /* Esc 關閉。綁在 document 而不是 modal 上：
       焦點可能在對話框外（例如使用者剛按過圖表）。 */
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      var m = $('cgModal');
      if (m && !m.hidden) { closeGroupEditor(); }
    });
  }

  /* ==================== 副圖指標（WB-20261210-01 · P0）==================== */

  /**
   * 讓副圖與主圖同步重繪。
   *
   * 這是整個副圖功能**唯一**的繪製入口，所有會改變主圖座標系的操作
   * （平移、縮放、切週期、換區間、換標的）都必須經過這裡或 drawChart。
   * 分散在各處直接呼叫 drawSub 的話，只要漏一處，副圖就會停在
   * 上一幀的座標 —— 症狀是「拖久了副圖跟主圖錯開」，而且不會報錯。
   */
  function redrawSub() {
    if (!SA.chartSub || !state.chartGeom) return;
    var d = state.data;
    if (!d) return;
    var bars = null;
    try {
      bars = window.ChartSub.normalizeBars(state.chartGeom.full);
    } catch (e) {
      bars = null;
    }
    if (!bars) return;
    /*
     * 有 hover 時走 syncCrosshair（它會先重畫各層、再畫同一條垂直線），
     * 沒有 hover 時走單純的 render。
     *
     * 刻意做成 if/else 而不是「先 render 再 syncCrosshair」——
     * 後者會把每一層畫兩次（副圖最多 3 層 × 每次 hover 移動），
     * 而 hover 是最頻繁的路徑，浪費會直接反映在拖曳的滑順度上。
     */
    if (state.hoverIndex != null && SA.chartSub.syncCrosshair) {
      SA.chartSub.syncCrosshair(state.chartGeom, state.hoverIndex);
    } else {
      SA.chartSub.render(state.chartGeom, bars);
    }
  }

  /* ==================== 手動畫線（WB-20261210-01 · P0）==================== */

  /**
   * 畫線狀態。
   *
   * 為什麼狀態放在 app.js 而不是 chart-draw.js：
   *   畫線的「工具選擇」同時決定左鍵要做什麼（平移 / 框選 / 畫線），
   *   而那個仲裁已經在 bindChartInteraction 的 mousedown 裡。
   *   狀態放在同一個地方，仲裁條件才不會兩處各寫一份 ——
   *   本專案已經吃過「兩邊條件不一致」的虧（見手勢分工那段註解）。
   *
   * pending 是「這次畫線已經收到但還沒湊齊的點」：
   *   水平線／文字 → 1 點即完成，pending 幾乎是暫存的
   *   趨勢線／矩形   → 收第 2 點才成立
   *   平行線         → 收第 3 點才成立
   */
  var drawState = {
    tool: 'cursor',
    color: null,        /* null = 用 COLORS[0] */
    pending: [],
    selectedId: null,
    symbol: null,
    items: []
  };

  function drawColor() {
    if (drawState.color) return drawState.color;
    return (window.ChartDraw && window.ChartDraw.COLORS[0]) || '#2563eb';
  }

  /** 換標的時重載該檔的畫線。刻意不自動繪製 —— 由 drawChart 負責。 */
  function loadDrawings(symbol) {
    if (!window.SA || !SA.chartDraw) { drawState.items = []; return; }
    drawState.symbol = symbol || null;
    drawState.pending = [];
    drawState.selectedId = null;
    drawState.items = symbol ? SA.chartDraw.load(symbol) : [];
  }

  function persistDrawings() {
    if (!window.SA || !SA.chartDraw || !drawState.symbol) return false;
    return SA.chartDraw.save(drawState.symbol, drawState.items);
  }

  /**
   * 把目前這檔的畫線畫到主圖上。
   *
   * 由 drawChart 的兩條路徑各自呼叫一次（快取命中 / 重建底圖）。
   * 少任何一條，線都會在特定操作後消失 —— 而且不會報錯。
   */
  function paintDrawings(ctx) {
    if (!window.SA || !SA.chartDraw) return;
    if (!state.chartGeom) return;
    if (!drawState.items.length && !drawState.pending.length) return;

    var geom = state.chartGeom;
    SA.chartDraw.paint(ctx, geom, drawState.items, { selectedId: drawState.selectedId });

    /* 未完成的畫線：把已點的點連成預覽線，讓使用者知道系統收到了 */
    if (drawState.pending.length) {
      ctx.save();
      ctx.strokeStyle = drawColor();
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 1.5;
      if (drawState.tool === 'rect' && drawState.pending.length === 1) {
        var p0 = SA.chartDraw.toPixel(geom, drawState.pending[0]);
        if (p0) {
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.arc(p0.x, p0.y, 4, 0, Math.PI * 2);
          ctx.stroke();
        }
      } else if (drawState.pending.length >= 2) {
        var segs = [];
        for (var i = 0; i < drawState.pending.length; i++) {
          var pp = SA.chartDraw.toPixel(geom, drawState.pending[i]);
          if (pp) segs.push(pp);
        }
        if (segs.length >= 2) {
          ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(segs[0].x, segs[0].y);
          for (var k = 1; k < segs.length; k++) ctx.lineTo(segs[k].x, segs[k].y);
          ctx.stroke();
        }
      }
      ctx.restore();
    }
  }

  /** 主圖 canvas 上的座標 → 資料座標 */
  function drawPointFromEvent(cv, ev) {
    if (!window.SA || !SA.chartDraw || !state.chartGeom) return null;
    var r = cv.getBoundingClientRect();
    /* CSS 像素 → 畫布內部像素的比例。dpr 已在 geom 的 xOf/yOf 內處理，
       但 getBoundingClientRect 給的是 CSS px，需先換算成繪圖座標系。 */
    var W = cv.width, H = cv.height;
    if (!W || !H || !r.width || !r.height) return null;
    var x = (ev.clientX - r.left) * (W / r.width);
    var y = (ev.clientY - r.top) * (H / r.height);
    return SA.chartDraw.toData(state.chartGeom, x, y);
  }

  /**
   * 收一個畫線的點。回傳 true 表示「這一擊被畫線吃掉了」，
   * 呼叫端（mousedown 仲裁）據此跳過平移。
   */
  function drawTakePoint(cv, ev) {
    if (!window.SA || !SA.chartDraw) return false;
    var need = SA.chartDraw.pointsNeeded(drawState.tool);
    if (!need) return false;

    var pt = drawPointFromEvent(cv, ev);
    if (!pt) return false;

    drawState.pending.push({ time: pt.time, price: pt.price });

    if (drawState.pending.length < need) {
      /* 還沒湊齊：先畫預覽，提示「已收到 N/need 點」 */
      drawChart();
      setStatus('已取第 ' + drawState.pending.length + ' 點（共需 ' + need + ' 點）');
      return true;
    }

    /* 湊齊了 → 這才是真正要存的一筆 */
    if (drawState.tool === 'text') {
      var txt = window.prompt('文字註釋（最多 40 字）', '');
      if (txt === null) {           /* 使用者取消 → 整筆丟棄 */
        drawState.pending = [];
        drawChart();
        return true;
      }
      txt = String(txt).slice(0, (window.ChartDraw.TEXT_MAX || 40));
      if (!txt) { drawState.pending = []; drawChart(); return true; }
    }

    var raw = {
      id: window.ChartDraw.newId(),
      tool: drawState.tool,
      points: drawState.pending.slice(0, need),
      color: drawColor()
    };
    if (drawState.tool === 'text') raw.text = txt;

    var item = window.ChartDraw.normalizeItem(raw);
    drawState.pending = [];
    if (!item) { drawChart(); return true; }

    drawState.items.push(item);
    if (!persistDrawings()) {
      setStatus('畫線存不進本機儲存（可能是隱私模式）');
    } else {
      setStatus('已加入' + (window.ChartDraw.TOOL_BY_ID[item.tool] || {}).label);
    }
    drawChart();
    return true;
  }

  /** 點擊選取既有的線（游標模式下） */
  function drawTrySelect(cv, ev) {
    if (!window.SA || !SA.chartDraw || !state.chartGeom) return false;
    if (!drawState.items.length) return false;
    var r = cv.getBoundingClientRect();
    var W = cv.width, H = cv.height;
    if (!W || !r.width) return false;
    var x = (ev.clientX - r.left) * (W / r.width);
    var y = (ev.clientY - r.top) * (H / r.height);
    var idx = SA.chartDraw.hitTest(state.chartGeom, drawState.items, x, y, 7);
    if (idx < 0) {
      if (drawState.selectedId) { drawState.selectedId = null; drawChart(); }
      return false;
    }
    drawState.selectedId = drawState.items[idx].id;
    setStatus('已選取畫線（按 Delete 刪除）');
    drawChart();
    return true;
  }

  function drawDeleteSelected() {
    if (!drawState.selectedId) return false;
    var before = drawState.items.length;
    drawState.items = drawState.items.filter(function (it) {
      return it.id !== drawState.selectedId;
    });
    drawState.selectedId = null;
    if (drawState.items.length !== before) {
      persistDrawings();
      setStatus('已刪除選取的畫線');
      drawChart();
      return true;
    }
    return false;
  }

  /** 切換畫線工具（由左欄工具鈕呼叫） */
  function setDrawTool(id) {
    if (!window.SA || !SA.chartDraw) return;
    var t = SA.chartDraw.tool(id);
    if (!t) return;
    drawState.tool = t.id;
    drawState.pending = [];
    drawState.selectedId = null;

    /* 畫線模式與 AI 框選互斥：切到任何畫線工具時，先把框選工具關掉。
       不這樣做的話，左鍵會同時被兩邊認領 —— 實際結果是框選贏
       （pointerdown 比 mousedown 早），使用者會覺得「畫線壞了」。 */
    if (t.points > 0 && window.SA.rangeAnalysis
        && typeof SA.rangeAnalysis.isToolOn === 'function'
        && SA.rangeAnalysis.isToolOn()
        && typeof SA.rangeAnalysis.setTool === 'function') {
      SA.rangeAnalysis.setTool(false);
    }

    var cv = document.getElementById('priceChart');
    if (cv) cv.style.cursor = t.points > 0 ? 'crosshair' : '';
    syncDrawButtons();
    drawChart();
    if (t.points > 0) {
      setStatus(t.label + '：在圖上點 ' + t.points + ' 個點');
    }
  }

  /** 工具鈕的選中態 */
  function syncDrawButtons() {
    var bar = document.getElementById('drawTools');
    if (!bar) return;
    Array.prototype.forEach.call(bar.querySelectorAll('[data-draw-tool]'), function (b) {
      b.classList.toggle('is-on', b.getAttribute('data-draw-tool') === drawState.tool);
    });
    Array.prototype.forEach.call(bar.querySelectorAll('[data-draw-color]'), function (b) {
      var c = b.getAttribute('data-draw-color');
      b.classList.toggle('is-on', c === drawColor());
    });
  }

  /** 依「目前開了哪些副圖」更新快速晶片的可用狀態 */
  function syncSubButtons() {
    var bar = $('subChartBar');
    if (!bar || !SA.chartSub) return;
    var active = SA.chartSub.activeKeys();
    Array.prototype.forEach.call(bar.querySelectorAll('[data-sub-add]'), function (b) {
      var key = b.getAttribute('data-sub-add');
      var on = active.indexOf(key) >= 0;
      b.classList.toggle('is-on', on);
      /* 已開著的指標把鈕改文案，比「按了才說已經開了」更早一步 */
      var label = (window.ChartSub.DEFS[key] || {}).label || key;
      b.textContent = (on ? '✓ ' : '+ ') + label;
    });
    var cap = window.ChartSub.maxLayers();
    bar.setAttribute('data-sub-active', String(active.length));
    bar.setAttribute('data-sub-cap', String(cap));
    var more = $('subMore');
    if (more) {
      more.textContent = '更多 ▾（' + active.length + '/' + cap + '）';
    }
  }

  /** 點 ⚙ 就地展開參數編輯器（不彈窗，避免遮住圖表） */
  function openSubParams(idx, btn) {
    var layers = SA.chartSub.layers();
    var layer = layers[idx];
    if (!layer) return;
    var head = btn.parentNode && btn.parentNode.parentNode;
    if (!head) return;

    /* 已經開著就關掉（再點一次 ⚙ 是「取消」） */
    var existing = head.querySelector('.sub-params');
    if (existing) { existing.parentNode.removeChild(existing); return; }

    var editor = window.ChartSub.buildParamEditor(layer);
    if (!editor) { setStatus('這個指標沒有可調參數'); return; }

    var apply = document.createElement('button');
    apply.type = 'button';
    apply.className = 'sub-btn sub-param-apply';
    apply.textContent = '套用';
    apply.addEventListener('click', function () {
      var params = {};
      Array.prototype.forEach.call(editor.querySelectorAll('[data-sub-pkey]'), function (inp) {
        var key = inp.getAttribute('data-sub-pkey');
        var n = parseFloat(inp.value);
        if (isFinite(n) && n > 0) params[key] = Math.round(n);
      });
      SA.chartSub.setParams(idx, params);
      redrawSub();
      if (editor.parentNode) editor.parentNode.removeChild(editor);
    });
    editor.appendChild(apply);
    head.appendChild(editor);
  }

  /** 「更多」選單：其餘 4 個指標 */
  function openSubMenu(anchor) {
    var old = document.getElementById('subMenu');
    if (old) { old.parentNode.removeChild(old); return; }   /* 再點一次收起 */

    var menu = document.createElement('div');
    menu.className = 'sub-menu';
    menu.id = 'subMenu';

    var rest = [];
    window.ChartSub.KEYS.forEach(function (k) {
      if (['MACD', 'RSI', 'KDJ'].indexOf(k) < 0) rest.push(k);
    });

    rest.forEach(function (key) {
      var item = document.createElement('button');
      item.type = 'button';
      item.className = 'sub-menu-item';
      item.setAttribute('data-sub-add', key);
      var on = SA.chartSub.activeKeys().indexOf(key) >= 0;
      item.textContent = (on ? '✓ ' : '') + window.ChartSub.DEFS[key].label;
      if (on) item.classList.add('is-on');
      menu.appendChild(item);
    });

    document.body.appendChild(menu);
    /* 定位在「更多」鈕下方；用 fixed + getBoundingClientRect，
       不用 offsetTop —— 後者會被 scroll 容器影響，選單會飄走。 */
    var r = anchor.getBoundingClientRect();
    menu.style.position = 'fixed';
    menu.style.top = (r.bottom + 4) + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 150)) + 'px';
    anchor.setAttribute('aria-expanded', 'true');

    function close() {
      if (menu.parentNode) menu.parentNode.removeChild(menu);
      if (anchor.setAttribute) anchor.setAttribute('aria-expanded', 'false');
      document.removeEventListener('click', onDoc, true);
      document.removeEventListener('keydown', onKey, true);
    }
    function onDoc(ev) {
      if (menu.contains(ev.target) || anchor.contains(ev.target)) return;
      close();
    }
    function onKey(ev) {
      if (ev.key === 'Escape') close();
    }
    document.addEventListener('click', onDoc, true);
    document.addEventListener('keydown', onKey, true);

    menu.addEventListener('click', function (ev) {
      var b = ev.target.closest('[data-sub-add]');
      if (!b) return;
      var key = b.getAttribute('data-sub-add');
      if (SA.chartSub.canAdd(key)) {
        SA.chartSub.add(key);
        redrawSub();
      } else if (SA.chartSub.activeKeys().indexOf(key) >= 0) {
        setStatus('「' + window.ChartSub.DEFS[key].label + '」已經開著了');
      } else {
        setStatus('最多同時顯示 ' + window.ChartSub.maxLayers() + ' 個副圖');
      }
      close();
    });
  }

  /* ==================== 時間區間切換 ==================== */
  /**
   * 為什麼需要打 API 而不是只切前端：
   *   /api/analyze 只附 250 根日線（控制回應大小）。切到 2y 要 501 根、
   *   5y 要 1250 根，前端沒有更多資料可切。所以 1y 以內純前端切；
   *   2y / 5y 才去 /api/kline 取。
   */
  var RANGE_LABEL = { '3m': '3 個月', '6m': '6 個月', '1y': '1 年', '2y': '2 年', '5y': '5 年' };

  /*
   * 小時線的區間。與日線**不是同一組**，理由見 lib/kline.js 的
   * HOUR_RANGES 長註解：同一個字面區間在兩種週期下根數差一個數量級，
   * 而 Yahoo 對 interval=1h 只支援到 2y（5y/10y 回 422）。
   *
   * 若沿用日線那五顆按鈕，使用者在小時線下點「5 年」→ 後端白名單
   * 不認得 5y（小時線只收 5d/1mo/3mo）→ 退回預設值 → 畫面顯示
   * 「1 個月的小時線」，但按鈕停在「5 年」。這是最典型的一種
   * 「按鈕與資料不一致」，而且不報錯。
   */
  var HOUR_RANGE_LABEL = { 'h5d': '5 天', 'h1mo': '1 個月', 'h3mo': '3 個月' };
  var HOUR_DEFAULT_RANGE = 'h1mo';

  /* ── 分鐘級盤中（v1.0.92，回饋：補上 5m / 15m / 30m）──────────
   *
   * 與小時線**不是同一組區間**，理由與後端 INTRADAY_RANGES 一致：
   * 上游對每個週期的歷史上限差很多（實測見 lib/kline.js）。
   *
   *   interval   1d      5d      1mo      3mo
   *   ─────────────────────────────────────────
   *   1m         391    1951    422 ✗    422 ✗
   *   5m          79     391    1604     422 ✗
   *   15m         27     131     536     422 ✗
   *   30m         14      66     269     422 ✗
   *
   * 所以 1m 只給「1 天／5 天」，其餘給「1 天／5 天／1 個月」。
   * 前端這份表只是畫按鈕用；真正擋非法組合的是後端白名單
   * （normalizeRange 用 rangesOf(interval) 過濾）。兩邊都寫是刻意的：
   * 前端不畫出按了會失敗的按鈕，後端不信任前端。
   */
  var INTRADAY_RANGE_LABEL = {
    '1m': { 'i1d': '1 天', 'i5d': '5 天' },
    '5m': { 'i1d': '1 天', 'i5d': '5 天', 'i1mo': '1 個月' },
    '15m': { 'i1d': '1 天', 'i5d': '5 天', 'i1mo': '1 個月' },
    '30m': { 'i1d': '1 天', 'i5d': '5 天', 'i1mo': '1 個月' },
  };
  var INTRADAY_DEFAULT_RANGE = 'i5d';

  /** state.tf 是 'day'/'week'/'hour'/'5m'… 這裡判斷是否為盤中粒度 */
  function isIntradayTf(tf) {
    return tf === '1m' || tf === '5m' || tf === '15m' || tf === '30m';
  }

  /** state.tf → 給後端的 interval 字串 */
  function tfToInterval(tf) {
    if (tf === 'hour') return '1h';
    if (tf === 'week') return '1wk';
    if (isIntradayTf(tf)) return tf;
    return '1d';
  }

  /** 該週期可用的區間表（給 renderRangeButtons 用） */
  function rangeTableOf(tf) {
    if (isIntradayTf(tf)) return INTRADAY_RANGE_LABEL[tf] || INTRADAY_RANGE_LABEL['5m'];
    if (tf === 'hour') return HOUR_RANGE_LABEL;
    return RANGE_LABEL;
  }

  /** 該週期的預設區間 */
  function defaultRangeOf(tf) {
    if (isIntradayTf(tf)) return INTRADAY_DEFAULT_RANGE;
    if (tf === 'hour') return HOUR_DEFAULT_RANGE;
    return '1y';
  }

  /**
   * 這個區間 key 是否屬於分鐘級那一組（i1d / i5d / i1mo）。
   *
   * ⚠ 不能只靠前綴字元判斷。日線的 key 是 3m/6m/1y/2y/5y，小時線是
   *   h5d/h1mo/h3mo，分鐘級刻意用 i 前綴。三者互不重疊是刻意的設計，
   *   但把「互不重疊」寫成「看起來不像」就會在新增區間時壞掉，
   *   所以這裡實際去查表。
   */
  function isIntradayRangeKey(key) {
    var hit = false;
    Object.keys(INTRADAY_RANGE_LABEL).forEach(function (iv) {
      if (INTRADAY_RANGE_LABEL[iv][key]) hit = true;
    });
    return hit;
  }

  /** 盤中（含小時）統稱：都需要另外打 /api/kline，且都是未復權價 */
  function isIntradayLike(tf) {
    return tf === 'hour' || isIntradayTf(tf);
  }

  /**
   * 週期的中文名稱（給狀態文字用）。
   *
   * 為什麼不從按鈕的 textContent 抓：按鈕可能因為資料不足而被
   * 重建／改寫，而狀態文字要描述的是「這份資料的週期」，
   * 兩者來源不同就一定會漂移。
   *
   * ⚠ 開頭是數字時要自己帶一個前導空格。
   *   狀態文字是 `250 + ' 根' + name` 拼起來的，中文與中文之間
   *   不需要空格，但「根5 分鐘線」會黏成一串看起來像打錯字。
   *   e2e 實測抓到：「250 根5 分鐘線 · 每根代表5 分鐘」。
   */
  function tfLabel(tf) {
    if (tf === 'hour') return '小時線';
    if (tf === 'week') return '週線';
    if (isIntradayTf(tf)) return ' ' + tf.replace(/m$/, '') + ' 分鐘線';
    return '日線';
  }

  /** 一根 K 線代表多久（與 tfLabel 分開：一個是名詞、一個是量詞） */
  function barSpanLabel(tf) {
    if (tf === 'hour') return '一小時';
    if (tf === 'week') return '一週';
    if (isIntradayTf(tf)) return ' ' + tf.replace(/m$/, '') + ' 分鐘';
    return '一交易日';
  }

  /**
   * 復權狀態的補充說明。
   *
   * ── 為什麼一定要寫在畫面上，而不是只放在回傳欄位 ────────────
   * 日線走的是 yahoo-adjclose（已復權），盤中（小時與分鐘級）走的是
   * adj:'none'（未復權，見 lib/kline.js 的實測說明 —— Yahoo 對
   * interval=1h 根本不回 adjclose 陣列）。
   *
   * 兩種價位混在同一個畫面上，使用者很自然會拿盤中的價位去對照
   * 日線的均線／支撐壓力。除息日之前，未復權價會**系統性偏高**，
   * 於是「價格碰到壓力」這種判讀會整段偏移，而畫面完全正常、
   * console 完全乾淨 —— 又一個沉默的錯誤。
   *
   * 所以：只要這份序列不是復權價，狀態列就必須說出來。
   */
  function adjNote(res) {
    return (res && res.adj === 'none') ? ' · 未調整價' : '';
  }

  /**
   * 依週期決定「時間區間」那一組按鈕要顯示什麼。
   *
   * ── 為什麼用「換按鈕」而不是「把兩組合併」 ──────────────────
   * 合併會出現八顆按鈕，其中三顆在日線下無效、五顆在小時線下無效，
   * 使用者在按之前不可能知道。換一組等於讓 UI 自己說明
   * 「小時線的區間就是這三種」。
   *
   * 原地重建而非隱藏／顯示兩組 DOM：隱藏的那組仍會被
   * setRangeActive 的 querySelectorAll 選到，容易出現兩組同時高亮。
   */
  function renderRangeButtons() {
    var host = $('rangeGroup');
    if (!host) return;
    var tf = state.tf;
    var table = rangeTableOf(tf);
    var wantIv = tfToInterval(tf);
    var def = defaultRangeOf(tf);
    /* 只有「目前這份 kline 的週期與現在選的週期相同」時才沿用它的區間。
       否則切到 5m 卻還亮著日線的 1y，按鈕與資料就對不上了。 */
    var cur = (state.kline && state.kline.interval === wantIv && state.klineRange)
      ? state.klineRange
      : def;

    host.setAttribute('aria-label',
      isIntradayTf(tf) ? tf.replace(/m$/, '') + ' 分鐘線時間區間'
        : (tf === 'hour' ? '小時線時間區間' : '時間區間'));
    var html = '';
    Object.keys(table).forEach(function (k) {
      html += '<button class="range-btn' + (k === cur ? ' active' : '') + '" '
        + 'data-range="' + k + '">' + table[k] + '</button>';
    });
    host.innerHTML = html;
  }

  function setRangeActive(key) {
    Array.prototype.forEach.call(document.querySelectorAll('.range-btn'), function (b) {
      b.classList.toggle('active', b.dataset.range === (key || '1y'));
    });
  }

  /* ── 期間升跌幅（回饋 #18）──────────────────────────────────────
   * 使用者原話：「股票升跌應該添加一週、一個月、三個月、一年的升跌幅」。
   *
   * ── 為什麼用「交易日數」而不是日曆天 ──────────────────────────
   * series.daily 是一根一個交易日。用日曆天回推（今天 - 30 天）會撞到
   * 假日：週末與長假讓「一個月」實際上只取到 19～22 根，於是同一檔股票
   * 在不同日子算出不同的「一個月漲幅」，而使用者以為那是同一個指標。
   * 固定根數（5/21/63/252）讓這個數字在時間上是穩定的。
   *
   * 常數取 5 / 21 / 63 / 252：
   *   5   = 一週                 （美股一週 5 個交易日）
   *   21  = 一個月               （一個月約 21 個交易日）
   *   63  = 三個月               （21 × 3）
   *   252 = 一年                 （美股年化慣例，與 range-metrics 的
   *                                TRADING_DAYS 同值，不另立標準）
   *
   * ── 為什麼要「逐根往回找」而不是直接取 length-1-n ──────────────
   * 直接取 [-1-n] 只在樣本剛好夠長時才對。新股上市未滿一年時
   * length 可能只有 80 根，-253 會是 undefined，於是「一年漲幅」
   * 變成 null——那是對的，但錯在另一件事：**若 length 剛好是 200，
   * -253 取不到，但其實第 200 根往前數 199 根是有資料的**。
   * 這裡的規則：樣本不足以覆蓋整個期間時，就明說「不足以計算」，
   * 不拿「有資料的最長區間」冒充「一年」。寧可留空白。
   *
   * ── 用收盤價還是現價 ─────────────────────────────────────────
   * 分子用現價（meta.price）而不是最後一根的收盤：
   * 盤中時最後一根 K 線是「今天到目前為止」，它的 c 與現價可能差幾秒，
   * 而使用者眼睛看的是標題上的現價。兩者不一致會讓人懷疑數字。
   * 若沒有 meta.price 才退回最後一根收盤。
   */
  var CHG_PERIODS = [
    { key: '1w', label: '1週', bars: 5 },
    { key: '1m', label: '1月', bars: 21 },
    { key: '3m', label: '3月', bars: 63 },
    /*
     * ── 為什麼 1 年用 250 而不是 252 ──────────────────────────
     * 這是實測撞出來的坑：analyze 的 series.daily 固定回 **250 根**，
     * 而 252 個交易日 + 1 根基準 = 需要 253 根。結果「1年」這一格
     * 在**每一檔股票上都是「—」**，包含資料完整的大型股——
     * 因為它永遠差 3 根，而差 3 根的原因與這檔股票本身無關。
     *
     * 用 250 的取捨：算出來的區間是「250 個交易日前」而不是
     * 「整整一年」。250 個交易日 ≈ 11.9 個月，短了約 4 天。
     * 對「這檔最近一年漲多少」這個問題來說，4 天的誤差可接受；
     * 而「每一檔都顯示不出來」完全不可接受。
     *
     * 這裡的邊界是 idx = 250 - 1 - 250 = -1 → 仍取不到，
     * 所以另外允許 idx === -1 時用第 0 根（見下方 clamp）。
     * 也就是說 250 根時，「1年」= 從第一根到現價，這已經
     * 是這份資料能回答的最長區間，且標題會說明實際用了幾根。
     */
    { key: '1y', label: '1年', bars: 250, clampToFirst: true }
  ];

  function renderPeriodChanges(data) {
    var host = $('chgPeriods');
    if (!host) return;
    /*
     * 週線模式下，series.daily 仍然是日線（analyze 兩種都回傳），
     * 所以期間漲跌幅不分週期，一律用日線算。這是刻意的：
     * 「這檔過去一年漲多少」不該因為我現在切成週線就變一個數字。
     */
    var bars = (data && data.series && data.series.daily) || [];
    var meta = (data && data.meta) || {};
    var lastC = bars.length ? Number(bars[bars.length - 1].c) : NaN;
    var now = Number(meta.price);
    if (!isFinite(now) || now <= 0) now = lastC;

    if (!bars.length || !isFinite(now) || now <= 0) {
      host.hidden = true;
      return;
    }

    var html = '';
    var any = false;
    CHG_PERIODS.forEach(function (p) {
      /*
       * 需要 p.bars + 1 根：漲跌幅是「現在 vs 期間起點」。
       * 起點是倒數第 p.bars+1 根，這樣 1週（5 根）比的是
       * 「5 個交易日前的收盤」，而不是「今天開盤」。
       */
      var idx = bars.length - 1 - p.bars;
      /*
       * clampToFirst：資料長度剛好等於期間根數時的邊界處理。
       * 例：250 根要算「1年（250）」→ idx = -1。此時第 0 根
       * 就是最接近一年前的價格，用它比才有意義；若堅持 idx>=0，
       * 這一格會永遠空白（見 CHG_PERIODS 裡 1y 的長註解）。
       * 只有明確標了 clampToFirst 的期間才允許，其餘仍嚴格要求
       * idx>=0 —— 否則 1週在只有 3 根資料的新股上也會硬算。
       */
      if (idx < 0 && p.clampToFirst && bars.length > 1) idx = 0;
      var cls = '';
      var txt = '—';
      var usedBars = 0;
      if (idx >= 0) {
        var base = Number(bars[idx].c);
        if (isFinite(base) && base > 0) {
          var pct = (now / base - 1) * 100;
          if (isFinite(pct)) {
            any = true;
            txt = (pct > 0 ? '+' : '') + pct.toFixed(2) + '%';
            cls = pct > 0.005 ? 'up' : (pct < -0.005 ? 'down' : 'flat');
            usedBars = bars.length - 1 - idx;
          }
        }
      }
      /*
       * 資料不足時 title 說明原因，而不是留一個沒有解釋的「—」。
       * 使用者看到空白會以為壞了；看到「樣本不足 126 個交易日」
       * 才知道是這檔上市時間不夠。
       *
       * 有算出來時也標明**實際用了幾根**：1年那一格在 250 根資料下
       * 實際只用 250 個交易日（≈11.9 個月），不寫清楚就是謊報「一年」。
       */
      var tip;
      if (idx >= 0) {
        tip = p.label + '漲跌幅（' + usedBars + ' 個交易日'
          + (usedBars !== p.bars ? '，資料上限' : '') + '）';
      } else {
        tip = p.label + '：樣本不足（需 ' + (p.bars + 1) + ' 個交易日，現有 ' + bars.length + '）';
      }
      html += '<span class="chg-p ' + cls + '" data-chg-period="' + p.key + '" title="'
        + esc(tip) + '"><b>' + p.label + '</b><i>' + txt + '</i></span>';
    });

    host.innerHTML = html;
    /*
     * 全部期間都算不出來（例如剛上市 3 天）就整塊隱藏——
     * 一排「—」比不顯示更讓人困惑。
     */
    host.hidden = !any;
  }

  /* ── 標題改為股票名稱（回饋 #16）────────────────────────────────
   * 使用者原話：「價格與技術位標題應該改為股票名稱」。
   *
   * 顯示規則：
   *   有名稱 → 「Apple」+ 小字「AAPL · 價格走勢與技術位」
   *   只有代碼 → 「AAPL」+ 小字「價格走勢與技術位」
   *   都沒有   → 維持靜態的「價格走勢與技術位」（不清空）
   *
   * 為什麼把代碼放小字而不是留在主標題：
   *   主標題要回答「我在看哪一檔」，名稱比代碼更適合一眼辨識；
   *   但代碼不能丟——使用者要拿去複製、要用來確認是不是同一檔。
   *   放小字既保留又降級，不與名稱搶。
   *
   * 為什麼名稱與代碼相同時（AAPL 的 name 可能就是 AAPL）只顯示一次：
   *   某些指數回傳的 name 就是代碼（例如 ^SOX 的 name 是 PHLX Semiconductor，
   *   但部分來源會直接給 ^SOX）。重複顯示「^SOX ^SOX」很明顯是壞了。
   */
  function renderChartTitle(data) {
    var nameEl = $('chartTitleName');
    var subEl = $('chartTitleSub');
    if (!nameEl) return;
    var meta = (data && data.meta) || {};
    var sym = meta.symbol ? String(meta.symbol) : '';
    var nm = meta.name || meta.shortName || '';
    nm = String(nm).trim();

    /*
     * 指數優先顯示中文名（回饋 #20 的連帶需求）。
     *
     * 上游對指數給的 name 常常是英文全大寫或縮寫：
     *   ^TWII → "TSEC CAPITALIZATION WEIGHTED ST"（還被截斷）
     *   ^N225 → "Nikkei 225"
     *   ^HSI  → "HANG SENG INDEX"
     * 而右欄指數列顯示的是「台灣加權／日經 225／恒生指數」。
     * 同一個標的在兩處叫不同名字，使用者會懷疑是不是不同東西。
     *
     * 所以由 cockpit.js 的 INDICES 提供中文名（那是唯一一份清單，
     * 也是右欄顯示的來源），這裡只負責查表。查不到就退回上游名稱——
     * 使用者手動輸入 ^RUT 這類不在清單裡的指數時，仍要有東西顯示。
     */
    if (/^\^/.test(sym) && window.SA && SA.cockpit && typeof SA.cockpit.indexName === 'function') {
      var zh = SA.cockpit.indexName(sym);
      if (zh) nm = zh;
    }

    var fallback = '價格走勢與技術位';
    if (!sym && !nm) {
      nameEl.textContent = fallback;
      nameEl.title = fallback;
      if (subEl) subEl.hidden = true;
      return;
    }
    /* 名稱與代碼實質相同（忽略大小寫與前後空白）→ 只顯示一次 */
    var same = nm && sym && nm.toUpperCase() === sym.toUpperCase();
    var main = nm ? nm : sym;
    nameEl.textContent = main;
    /*
     * 標題在窄寬度下會以省略號收尾（styles.css 的 v1.0.94 標題直排修復：
     * 寧可截尾也不折成兩行）。截尾之後「Tencent Holdings Li…」看不出是
     * 哪一檔，所以完整名稱必須留在 title 屬性裡，滑鼠停留可讀。
     *
     * ⚠ 兩個分支都要設，包括上面 subEl 為 null 的早期 return ——
     *   漏掉任一條，「省略號 + 沒有 tooltip」就會同時發生在最窄的版面，
     *   而那正好是最需要 tooltip 的時候。
     */
    nameEl.title = main;
    if (subEl) {
      var tail = same ? '' : (sym ? sym + ' · ' : '');
      subEl.textContent = tail + '價格走勢與技術位';
      subEl.hidden = false;
    }
  }


  /**
   * 切換 K 線週期（日線／週線／小時）。
   *
   * ── 為什麼日線與週線不需要額外請求 ────────────────────────
   *
   * analyze 的回應本來就同時帶 `series.daily`（250 根）與
   * `series.weekly`（120 根）。先前沒有任何入口用到週線，
   * 等於每檔股票白傳約 30% 的資料。切週線只是換一個陣列來源。
   *
   * ── 為什麼小時線需要額外請求 ──────────────────────────────
   *
   * analyze 是「日線口徑的完整分析」：它的買區、回測、FP 預測
   * 全部建立在日線上。把盤中序列塞進 analyze 會讓回應膨脹，
   * 且會動到既有 14 項 AC-01 對 250 根日線的斷言。
   * 所以小時線與「3m/6m/2y/5y 區間」走同一條路：/api/kline。
   * 那條路徑本來就支援換週期取數（見 applyRange）。
   *
   * ── 為什麼要清掉視窗與趨勢快取 ──────────────────────────
   *
   * 視窗是「索引區間」：日線的 start=200 在週線裡是完全不同的日期。
   * 不清的話切過去會看到一段隨機的歷史——而且畫面上沒有任何提示
   * 告訴使用者他不是在看最近 120 週。
   *
   * 趨勢／見頂／見底快取同理：那些是「以日線為輸入」算出來的訊號，
   * 疊到週線上會出現價位對不上的標記。
   *
   * @param {'day'|'week'|'hour'|'1m'|'5m'|'15m'|'30m'} tf
   * @param {{silent?:boolean}} [opts] silent=true 時不重繪（由呼叫端負責）
   */
  function setTimeframe(tf, opts) {
    /*
     * ⚠ 白名單，不是 else 兜底。
     *
     * 這裡原本是 `tf === 'week' ? 'week' : 'day'`，加上 'hour' 之後
     * 那行程式會把 'hour' 靜默吃掉變成 'day' —— 按鈕高亮在「小時」
     * （class 照 dataset 設），但畫的是日線，rangeStatus 也說日線。
     * 三者互相矛盾卻沒有任何一處拋錯。
     * 現在再加 1m/5m/15m/30m，同一個坑會再踩一次，所以改成清單判斷。
     */
    var want = (tf === 'week' || tf === 'hour' || isIntradayTf(tf)) ? tf : 'day';
    var changed = state.tf !== want;
    state.tf = want;

    Array.prototype.forEach.call(document.querySelectorAll('.tf-btn'), function (b) {
      b.classList.toggle('active', b.dataset.tf === want);
    });
    if (window.SA && SA.rangeAnalysis && typeof SA.rangeAnalysis.syncTf === 'function') {
      SA.rangeAnalysis.syncTf();
    }

    if (opts && opts.silent) return;

    if (changed) {
      /* 週期換了，索引與訊號全部失效 */
      state.view = { start: 0, count: null };
      state.hoverIndex = null;
      state.trend = null;
      state.peaks = null;
      state.troughs = null;
    }

    var d = state.data;

    if (isIntradayLike(want)) {
      /*
       * 盤中粒度（小時 + 分鐘級）：向 /api/kline 取數。
       *
       * 已有同週期資料就直接重繪，不重複打上游 ——
       * 與 applyRange 的來回切換邏輯一致。
       *
       * ⚠ 這裡不傳 rangeKey，讓 loadIntraday 自己決定：
       *   同一個 interval 看過的區間就沿用，否則用該週期預設值。
       *   傳死預設值會讓「1m 只有 1 天/5 天」這種較窄的週期
       *   在切回來時掉回 5 天，即使使用者剛才看的是 1 天。
       */
      renderRangeButtons();
      /* tfLabel 對分鐘級會帶前導空格（「 5 分鐘線」），
         這裡直接接在「正在載入」後面正好通順；日線／週線沒有
         前導空格，所以補一個。 */
      setRangeStatus('正在載入'
        + (tfLabel(want).charAt(0) === ' ' ? '' : ' ')
        + tfLabel(want).trim() + '…');
      loadIntraday(want);
      return;
    }

    /* 離開小時線：把時間區間那組按鈕換回日線的五顆 */
    renderRangeButtons();

    if (want === 'week') {
      var w = d && d.series && d.series.weekly;
      if (!w || w.length < 2) {
        setRangeStatus('此標的沒有可用的週線資料，已顯示日線', 'warn');
        state.tf = 'day';
        Array.prototype.forEach.call(document.querySelectorAll('.tf-btn'), function (b) {
          b.classList.toggle('active', b.dataset.tf === 'day');
        });
        drawChart();
        updateZoomUi();
        return;
      }
      setRangeStatus(w.length + ' 根週線 · 每根代表一週', 'ok');
    } else {
      /*
       * 回到日線：狀態要反映「現在畫的是哪一段日線」。
       *
       * 若使用者之前點過 5y，state.kline 還在，切回日線畫的就是
       * 那份 1255 根。這裡不能一律清成空白——那會讓畫面看起來像
       * 「資料不見了」。重建同一段文字，語意才一致。
       */
      if (state.kline && state.klineRange && state.klineRange !== '1y' && state.kline.candles) {
        var kr = state.kline;
        setRangeStatus(kr.bars + ' 根日線 · ' + (kr.source === 'yahoo' ? 'Yahoo' : kr.source), 'ok');
      } else {
        setRangeStatus('');
      }
    }

    drawChart();
    updateZoomUi();
  }

  function setRangeStatus(text, kind) {
    var el = $('rangeStatus');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'range-status' + (kind ? ' ' + kind : '');
    el.hidden = !text;
  }

  /**
   * 載入盤中序列（小時線 + 分鐘級）。
   *
   * ── 為什麼與 applyRange 分開，而不共用同一段 ────────────────
   * 兩者的失敗處理不同：
   *   · applyRange 失敗 → 退回 1y（日線本來就在手邊，一定畫得出來）
   *   · 盤中失敗 → 退回**日線週期**（不能退回「1y 日線」，
   *     因為那會讓按鈕停在「小時／5 分」而圖是日 K，正是要防的錯配）
   *
   * ── 為什麼一定要有「正在載入」的中間狀態 ────────────────────
   * 使用者按下「小時」到資料回來之間有數秒空窗。這期間若不清畫面，
   * 他看到的仍是日線圖，但按鈕已高亮在「小時」——看起來像切換失敗。
   * 這裡先設 state.klineLoading 讓 drawChart 走「載入中」分支。
   *
   * ── 為什麼參數是 tf 而不是 interval ────────────────────────
   * 呼叫端手上有的是 state.tf（UI 粒度），而後端要的是 interval
   * （'1h' / '5m'…）。兩者用 tfToInterval 一對一轉換，
   * 讓「哪個按鈕 → 哪個 interval」只有一個定義。
   */
  function loadIntraday(tfParam, rangeKey) {
    var tf = isIntradayLike(tfParam) ? tfParam : 'hour';
    var wantIv = tfToInterval(tf);
    var table = rangeTableOf(tf);
    var def = defaultRangeOf(tf);
    /*
     * 沒指定區間時，沿用「同一個 interval 已經抓過的那個區間」。
     *
     * 為什麼不能直接跳回預設值：使用者可能正在看 15 分的「1 個月」，
     * 切去日線再切回 15 分 —— 若這裡跳回 i5d，按鈕（由
     * renderRangeButtons 依 state.klineRange 畫的）會停在「1 個月」
     * 而資料是 5 天。按鈕與資料不一致，且兩邊都不報錯。
     */
    var key = (rangeKey && table[rangeKey]) ? rangeKey
      : ((state.kline && state.kline.interval === wantIv
        && state.klineRange && table[state.klineRange]) ? state.klineRange : def);
    var sym = state.data && state.data.meta ? state.data.meta.symbol : null;
    var span = barSpanLabel(tf);
    var name = tfLabel(tf);

    /*
     * 已有同週期、同區間資料就直接重繪（來回切換不重複打上游）。
     *
     * ⚠ 條件必須同時比對 interval 與 range。
     * 只比 range 的話，5m 的 i5d 與 15m 的 i5d 會被當成同一份，
     * 於是按下「15 分」卻畫出 5 分線 —— 而狀態列寫的是 15 分，
     * 因為狀態文字是另外算的。這正是最難發現的那一類錯配。
     */
    if (state.kline && state.kline.interval === wantIv && state.klineRange === key) {
      setRangeActive(key);
      setRangeStatus(state.kline.bars + ' 根' + name + ' · 每根代表' + span
        + adjNote(state.kline), 'ok');
      drawChart();
      updateZoomUi();
      return;
    }

    if (!sym) {
      /* 沒有標的（理論上不會發生）—— 退回日線並說明 */
      fallbackToDay('取不到標的代碼，無法載入' + name);
      return;
    }

    state.klineLoading = true;
    setRangeStatus('正在載入 ' + (table[key] || key) + '的' + name + '…');

    SA.api('/api/kline?symbol=' + encodeURIComponent(sym)
        + '&interval=' + encodeURIComponent(wantIv)
        + '&range=' + encodeURIComponent(key))
      .then(function (res) {
        state.klineLoading = false;
        /*
         * 資料不足（少於 2 根）就算失敗 —— 畫不出任何東西。
         * 但「少於 250 根」**不是**失敗：規格要求不足 250 根仍要
         * 完整呈現，所以這裡只擋 2 根以下，240 根照畫。
         */
        if (!res || !res.candles || res.candles.length < 2) {
          var got = res && res.candles ? res.candles.length : 0;
          fallbackToDay('此標的的' + name + '資料不足（僅 ' + got + ' 根）');
          return;
        }
        /*
         * ⚠ 回來的 interval 必須與請求的一致。
         *
         * 後端已經有白名單（BAD_INTERVAL），理論上不會不符。但這裡
         * 再驗一次是刻意的：若哪天後端改成「不認識就退回日線」，
         * 前端就會把日 K 當成 5 分線畫出來，而 X 軸、提示框、
         * 狀態文字全部照 state.tf 顯示 —— 四處一致地錯。
         * 寧可退回日線並說明，也不要畫一份週期標錯的圖。
         */
        var gotIv = String(res.interval || '');
        if (gotIv && gotIv !== wantIv) {
          fallbackToDay('上游只回傳 ' + gotIv + ' 而非 ' + wantIv + ' 的資料');
          return;
        }
        state.kline = res;
        state.klineRange = key;
        state.view = { start: 0, count: null };
        state.hoverIndex = null;
        state.trend = null;
        state.peaks = null;
        state.troughs = null;
        /*
         * 狀態文字把三件事都講出來：根數、粒度、復權狀態。
         * 使用者要能一眼確認「這是 5 分線，不是日線」，
         * 也要知道「這裡的價位是未調整價，不能直接對照日線均線」。
         */
        setRangeStatus(res.bars + ' 根' + name + ' · 每根代表' + span
          + adjNote(res)
          + (res.shorter ? '（上游歷史僅及此）' : ''), 'ok');
        drawChart();
        updateZoomUi();
      })
      .catch(function (err) {
        state.klineLoading = false;
        var desc = SA.describeError(err);
        fallbackToDay('載入失敗：' + desc.message);
      });
  }

  /**
   * 舊名相容：小時線專用的呼叫端一律走 loadIntraday('hour', …)。
   *
   * 之所以保留這個轉接而不是把舊呼叫端全部改掉：applyRange 與
   * fallbackToDay 以外還有幾處在測式裡被直接呼叫，改名會讓那些
   * 呼叫點在執行期才炸（ReferenceError 在 Promise 裡會被吞掉）。
   */
  function loadHourly(rangeKey) {
    loadIntraday('hour', rangeKey);
  }

  /**
   * 小時線不可用時退回日線週期。
   *
   * 關鍵在於**同時**把按鈕、state.tf、state.kline 三者一起歸位：
   * 只改其中一項就會出現「按鈕說小時、圖說日線」的錯配。
   */
  function fallbackToDay(why) {
    state.kline = null;
    state.klineRange = '1y';
    state.tf = 'day';
    Array.prototype.forEach.call(document.querySelectorAll('.tf-btn'), function (b) {
      b.classList.toggle('active', b.dataset.tf === 'day');
    });
    if (window.SA && SA.rangeAnalysis && typeof SA.rangeAnalysis.syncTf === 'function') {
      SA.rangeAnalysis.syncTf();
    }
    setRangeActive('1y');
    setRangeStatus(why + '，已顯示日線', 'warn');
    drawChart();
    updateZoomUi();
  }

  function applyRange(rangeKey) {
    var key = rangeKey || '1y';

    /*
     * 盤中（小時線 h5d/h1mo/h3mo、分鐘級 i1d/i5d/i1mo）的區間走另一條路。
     *
     * 為什麼要在這裡分流而不是讓呼叫端各自判斷：
     * 時間區間按鈕是同一個點擊處理器（見底部的 .range-btn 綁定），
     * 它不知道現在是哪個週期。若不分流，在小時線下點「3 個月」
     * 會拿 'h3mo' 去打日線路徑 —— 那個 key 不在日線白名單裡，
     * 後端會退回 1y，於是使用者點「3 個月的小時線」得到「1 年的日線」。
     *
     * ⚠ 判斷要用「這個 key 屬於哪個週期的表」，不能只問
     *   「是不是小時線的 key」。分鐘級的 i5d 與日線的 5d 長得像，
     *   但語意完全不同（一個是 5 天份的 5 分 K，一個是 5 年的日 K）。
     */
    if (HOUR_RANGE_LABEL[key]) {
      state.view = { start: 0, count: null };
      state.hoverIndex = null;
      setRangeActive(key);
      loadIntraday('hour', key);
      return;
    }

    if (INTRADAY_DEFAULT_RANGE && isIntradayRangeKey(key)) {
      state.view = { start: 0, count: null };
      state.hoverIndex = null;
      setRangeActive(key);
      /*
       * 用目前選的 tf 決定 interval。若目前 tf 不支援這個區間
       * （例如停在 1m 卻收到 i1mo），loadIntraday 會退回該週期的預設值，
       * 但按鈕會停在 i1mo —— 所以這裡先擋下來。
       */
      var tfNow = isIntradayTf(state.tf) ? state.tf : '5m';
      if (!INTRADAY_RANGE_LABEL[tfNow][key]) {
        /* 不支援的組合：不換資料，只把按鈕歸位到目前真正在看的區間 */
        setRangeActive(state.klineRange || defaultRangeOf(tfNow));
        return;
      }
      loadIntraday(tfNow, key);
      return;
    }

    // 重置視窗：切換區間後「顯示全部」，否則使用者在 5y 放大到最後 60 根，
    // 再切回 3m 時會落在一个不存在的索引上，畫面變成空白。
    state.view = { start: 0, count: null };
    state.hoverIndex = null;

    if (key === '1y') {
      // 1y 與 analyze 附帶的 250 根等價，直接用現有資料，不必多一次請求
      state.kline = null;
      state.klineRange = '1y';
      setRangeActive('1y');
      setRangeStatus('');
      drawChart();
      updateZoomUi();
      return;
    }

    var sym = state.data && state.data.meta ? state.data.meta.symbol : null;
    if (!sym) return;

    // 已有同區間資料就直接重繪（來回切換不重複打上游）
    if (state.kline && state.klineRange === key) {
      setRangeActive(key);
      setRangeStatus('');
      drawChart();
      updateZoomUi();
      return;
    }

    state.klineLoading = true;
    setRangeActive(key);
    setRangeStatus('正在載入 ' + (RANGE_LABEL[key] || key) + ' 資料…');

    SA.api('/api/kline?symbol=' + encodeURIComponent(sym) + '&range=' + encodeURIComponent(key))
      .then(function (res) {
        state.klineLoading = false;
        if (!res.candles || res.candles.length < 2) {
          // 資料不足時退回 1y，不要留下空白圖表
          setRangeStatus((RANGE_LABEL[key] || key) + ' 資料不足（僅 ' + (res.candles ? res.candles.length : 0) + ' 根），已顯示 1 年', 'warn');
          state.kline = null;
          state.klineRange = '1y';
          setRangeActive('1y');
          drawChart();
          updateZoomUi();
          return;
        }
        state.kline = res;
        state.klineRange = key;
        state.view = { start: 0, count: null };
        /*
         * ⚠ 狀態文字必須描述「畫面上真正畫的東西」。
         *
         * 在週線模式下點 5y，圖上仍然是 120 根週線（週線優先於 kline，
         * 見 drawChart 的序列優先序）。若這裡照舊寫「1255 根日線」，
         * 那句話描述的是我們剛下載的資料，不是使用者看到的圖——
         * 而使用者會用它來判斷自己看的是哪個週期。
         *
         * 兩個數字都講出來，就不會有歧義：週線是主體，日線是「已備妥」。
         */
        var base = res.bars + ' 根日線 · ' + (res.source === 'yahoo' ? 'Yahoo' : res.source);
        setRangeStatus(state.tf === 'week'
          ? base + '（已備妥，切回日線即可查看；目前顯示 ' 
            + ((state.data && state.data.series && state.data.series.weekly)
              ? state.data.series.weekly.length : 0) + ' 根週線）'
          : base, 'ok');
        drawChart();
        updateZoomUi();
      })
      .catch(function (err) {
        state.klineLoading = false;
        var desc = SA.describeError(err);
        setRangeStatus('載入失敗：' + desc.message + '（仍顯示 1 年）', 'err');
        state.kline = null;
        state.klineRange = '1y';
        setRangeActive('1y');
        drawChart();
        updateZoomUi();
      });
  }

  /* ==================== 縮放與平移 ==================== */
  function minBarsFor(total) {
    return isIntradayLike(state.tf) ? Math.min(12, Math.max(8, Math.floor((total || 0) / 2))) : 30;
  }

  function seriesTotal() {
    return state.chartGeom ? state.chartGeom.fullLen : 0;
  }

  /** 限制視窗在合法範圍內，回傳是否有變動 */
  function clampView() {
    var total = seriesTotal();
    if (!total) return false;
    var minB = Math.min(minBarsFor(total), total);
    var count = state.view.count == null ? total : Math.max(minB, Math.min(total, Math.round(state.view.count)));
    var start = Math.max(0, Math.min(total - count, Math.round(state.view.start || 0)));
    var changed = count !== state.view.count || start !== state.view.start;
    state.view.count = count >= total ? null : count;
    state.view.start = start;
    return changed;
  }

  /**
   * 以某個「可見區間內的相對比例」為中心縮放。
   */
  function zoomAt(ratio, factor) {
    var total = seriesTotal();
    if (!total) return;
    var curCount = state.view.count == null ? total : state.view.count;
    var curStart = state.view.start || 0;

    var minB = Math.min(minBarsFor(total), total);
    var nextCount = Math.round(curCount * factor);
    nextCount = Math.max(minB, Math.min(total, nextCount));
    if (nextCount === curCount) return;

    var anchorAbs = curStart + curCount * ratio;
    var nextStart = Math.round(anchorAbs - nextCount * ratio);
    state.view.count = nextCount >= total ? null : nextCount;
    state.view.start = nextStart;
    clampView();
    drawChart();
    updateZoomUi();
  }

  function panBy(bars) {
    var total = seriesTotal();
    if (!total) return;
    var curCount = state.view.count == null ? total : state.view.count;
    if (curCount >= total) return;   // 全顯示時沒有可平移的內容
    state.view.start = (state.view.start || 0) + bars;
    clampView();
    drawChart();
    updateZoomUi();
  }

  function resetZoom() {
    state.view = { start: 0, count: null };
    drawChart();
    updateZoomUi();
  }

  /** 更新縮放控制列的文字與可用狀態 */
  function updateZoomUi() {
    var total = seriesTotal();
    var g = state.chartGeom;
    var bar = $('zoomBar');
    if (!bar || !g) return;
    bar.hidden = false;

    var count = state.view.count == null ? total : state.view.count;
    var start = state.view.start || 0;

    // 顯示「第 a–b 根，共 N 根」
    var label = total
      ? ('第 ' + (start + 1) + '–' + (start + count) + ' 根 · 共 ' + total + ' 根')
      : '—';
    var el = $('zoomLabel');
    if (el) el.textContent = label;

    var isFull = count >= total;
    var minB = Math.min(minBarsFor(total), total);
    var zi = $('zoomIn'), zo = $('zoomOut');
    if (zi) zi.disabled = count <= minB;
    if (zo) zo.disabled = count >= total;
    var pl = $('panLeft'), pr = $('panRight');
    if (pl) pl.disabled = isFull || start <= 0;
    if (pr) pr.disabled = isFull || start + count >= total;
    var rs = $('zoomReset');
    if (rs) rs.disabled = isFull && start === 0;

    // 可見區間的時間範圍（讓人知道現在看的是哪一段）
    var rangeEl = $('zoomRange');
    if (rangeEl) {
      if (g.full.length) {
        var a = g.full[Math.min(start, g.full.length - 1)];
        var b = g.full[Math.min(start + count - 1, g.full.length - 1)];
        rangeEl.textContent = fmtDate(a.t) + ' → ' + fmtDate(b.t);
      } else {
        rangeEl.textContent = '';
      }
    }

    /* ── 迷你導覽條同步（v1.0.89）──────────────────────────────
       放在 updateZoomUi 裡而不是 drawChart 裡，理由：

       updateZoomUi 是**所有**縮放路徑的共同出口 —— 滾輪、＋－、
       拖曳平移、觸控雙指、重設、切換區間，全部都會呼叫它。
       而 drawChart 會被 hover 之類的高頻事件重複觸發。
       導覽條只需要跟著「視窗變了」更新，不需要跟著每一幀更新。

       ⚠ 這裡是「單向」同步：只把主圖狀態推給導覽條，
         不從導覽條讀回來。反向由 onChange 回呼處理，
         避免兩邊同時寫 state.view 造成拖曳時抖動。 */
    if (window.SA && SA.chartNav) {
      try {
        SA.chartNav.update(g, start, count);
      } catch (e) {
        /* 導覽條是輔助元件，壞了不該讓主圖停擺 */
      }
    }
  }

  function fmtDate(t) {
    var dt = new Date(t);
    return (dt.getFullYear() % 100) + '/' + (dt.getMonth() + 1) + '/' + dt.getDate();
  }

  /* 補零到兩位。X 軸與提示框的時間都要用，抽出來避免兩處各寫一次。 */
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  /**
   * 小時線的 X 軸標籤：`12/4 09:00`。
   *
   * 為什麼要帶日期：只給「09:00」在跨日的區間（1mo 的小時線跨越
   * 二十幾個交易日）上會完全無法定位 —— 使用者的問題是
   * 「這個高點是哪一天哪個時段」，只回答時段等於沒回答。
   *
   * 24 小時制：與全站其他時間顯示一致（見 fmtDate / 提示框）。
   */
  function axisTimeLabel(dt) {
    if (!dt || isNaN(dt.getTime())) return '';
    return (dt.getMonth() + 1) + '/' + dt.getDate()
      + ' ' + pad2(dt.getHours()) + ':' + pad2(dt.getMinutes());
  }

  /**
   * 提示框裡的完整時間。
   * 盤中（小時線與分鐘級）帶時刻，其餘沿用原本的 YYYY/M/D（不改變既有外觀）。
   */
  /**
   * 固定 OHLCV 讀數列（WB-20261210-01 · P0 · 規格 §4.3）。
   *
   * ── 為什麼要記 last 狀態，而不是每次都寫 ──────────────────────
   * hover 是最高頻的路徑（60～1000Hz，已用 rAF 節流但仍可能每幀一次）。
   * 若每次都 textContent = ...，等於每幀產生 8 次字串比對 + 8 次
   * 可能觸發重排的寫入。這正是工單 §2 第 3 項明令要避免的事：
   * 「不得觸發 hover 每幀重寫 #chartLegend」——
   * 讀數列是同一類節點，用同一條紀律處理：
   *   ① 索引沒變 → 直接 return（最常見的情況）
   *   ② 索引變了 → 只寫值真的不同的那幾格
   *   ③ 永遠不碰 #chartLegend
   *
   * ── 為什麼用 textContent 而不是 innerHTML ────────────────────
   * 這裡的數字全部來自 API，理論上安全；但 innerHTML 會重建子節點，
   * 讓上面的 <b> 標籤每次都被丟掉重造。textContent 只換文字，
   * 不動結構，也不會有 XSS 面。
   */
  var ohlcvLast = { idx: -1, sym: '' };

  /**
   * 沒有 hover 時把讀數列填成「最新一根」。
   * 為什麼需要這支：規格 §4.3 要求預設就有內容，而使用者一開啟圖表
   * 是不會立刻移動滑鼠的 —— 那時 #ohlcvRow 應該已經有數字，
   * 否則看起來像「這個功能沒做」。
   */
  function syncOhlcvDefault() {
    if (state.hoverIndex != null && state.hoverIndex >= 0) return;
    var g = state.chartGeom;
    if (!g) return;
    /*
     * 為什麼用 g.full 而不是 g.series：
     *   g.series 是**本幀畫出來的可視區段**（viewStart 起算）。
     *   若使用者把視窗拉到 3 個月前，「g.series 的最後一根」是
     *   那個區段的末端，而不是真正的最新交易日。
     *   規格 §4.3 要的是「最新一根 K 線資訊」——那是 g.full 的末筆。
     *   用 series 會出現「明明在看最新資料，讀數列卻寫著半年前的收盤」，
     *   而且數字本身完全合理，看不出錯。
     */
    var full = g.full;
    if (!full || !full.length) return;
    var last = full.length - 1;
    var b = full[last];
    if (!b) return;
    var chg = b.o ? ((b.c - b.o) / b.o) * 100 : 0;
    /* 用負數索引代表「預設值」，與 hover 的正整數索引區分：
       hover 到最後一根（idx = last）與預設顯示最後一根，
       內容相同但來源不同，兩者都該允許各寫一次。 */
    updateOhlcvRow(-1 - last, b, chg, true);
  }

  function updateOhlcvRow(idx, bar, chg, force) {
    var row = document.getElementById('ohlcvRow');
    if (!row || !bar) return;

    var sym = (state.data && state.data.meta && state.data.meta.symbol) || '';
    /* ① 同一根、同一檔 → 什麼都不做（絕大多數的 hover 移動都在這裡結束） */
    if (!force && idx === ohlcvLast.idx && sym === ohlcvLast.sym) return;
    ohlcvLast.idx = idx;
    ohlcvLast.sym = sym;

    function put(id, text) {
      var el = document.getElementById(id);
      if (!el) return;
      /* ② 只寫真的不同的那一格 */
      if (el.textContent !== text) el.textContent = text;
    }

    put('ohlcvSym', sym || '—');
    put('ohlcvDate', fullTimeLabel(new Date(bar.t)));
    put('ohlcvO', fmt(bar.o));
    put('ohlcvH', fmt(bar.h));
    put('ohlcvL', fmt(bar.l));
    put('ohlcvC', fmt(bar.c));
    put('ohlcvPct', pct(chg, 2));
    put('ohlcvVol', fmtInt(bar.v));

    /* 漲跌上色：台／港／陸慣例＝漲紅跌綠。
       只在有變化時改 class，避免每幀都動 classList。 */
    var pctEl = document.getElementById('ohlcvPct');
    if (pctEl) {
      var want = chg > 0 ? 'is-up' : (chg < 0 ? 'is-down' : '');
      if (pctEl.className.indexOf('is-up') >= 0) {
        if (want !== 'is-up') pctEl.className = 'ohlcv-v' + (want ? ' ' + want : '');
      } else if (pctEl.className.indexOf('is-down') >= 0) {
        if (want !== 'is-down') pctEl.className = 'ohlcv-v' + (want ? ' ' + want : '');
      } else if (want) {
        pctEl.className = 'ohlcv-v ' + want;
      }
    }
  }

  function fullTimeLabel(dt) {
    if (!dt || isNaN(dt.getTime())) return '';
    var ymd = dt.getFullYear() + '/' + (dt.getMonth() + 1) + '/' + dt.getDate();
    if (isIntradayLike(state.tf)) {
      return ymd + ' ' + pad2(dt.getHours()) + ':' + pad2(dt.getMinutes());
    }
    return ymd;
  }

  function bindChartInteraction() {
    var cv = $('priceChart');
    var tip = $('chartTooltip');
    var infoBar = $('chartInfoBar');
    var infoBody = $('chartInfoBody');

    /** 是否為窄螢幕（資訊改用下方固定列，避免手指遮擋） */
    function isNarrow() { return window.innerWidth <= 900; }

    /**
     * hover 重繪的 rAF 節流。
     *
     * ── 為什麼只有這裡需要節流 ────────────────────────────────
     * mousemove 的觸發率由裝置決定：一般滑鼠 60～125Hz，
     * 高回報率電競滑鼠可到 1000Hz。每一次都同步呼叫 drawChart()，
     * 等於在一秒內把 250 根 K 線 + 14 個圖層重畫最多 1000 次，
     * 而其中 94% 的畫格使用者根本看不到（螢幕只更新 60 次）。
     *
     * 其餘 20 多個 drawChart() 呼叫點（切區間、切模式、載入完成）
     * 都是**低頻且需要同步生效**的：改完立刻要能讀到新的 __geom，
     * 否則測試與後續計算會拿到上一幀的幾何。所以節流只加在 hover，
     * 不動全域語義——這是「只修真正熱的那一條路」。
     *
     * ── 為什麼要記 pending 狀態而不是直接 return ───────────────
     * 若在同一幀內連續 mousemove 只畫第一次，游標會停在舊的 K 線
     * 位置上（畫面與滑鼠脫節）。正確做法是「一幀最多畫一次，
     * 但一定畫在最後一次的位置」，所以先更新 state.hoverIndex，
     * 再用 rAF 合併重繪。
     */
    var hoverRaf = 0;
    function scheduleHoverPaint() {
      if (hoverRaf) return;                 // 本幀已排入，等它執行
      hoverRaf = requestAnimationFrame(function () {
        hoverRaf = 0;
        drawChart();
      });
    }

    function onMove(clientX, clientY) {
      var g = state.chartGeom;
      if (!g) return;
      var rect = cv.getBoundingClientRect();
      var x = clientX - rect.left;
      // 吸附到最近 K 線中心，而非自由座標（A7）
      var idx = Math.round((x - g.padL - g.slot / 2) / g.slot);
      idx = Math.max(0, Math.min(g.n - 1, idx));
      var infoVisible = isNarrow() ? (infoBar && !infoBar.hidden) : !tip.hidden;
      if (idx === state.hoverIndex && infoVisible) return;
      state.hoverIndex = idx;
      /* 先更新 hoverIndex 再排程：即使本幀已排過，下一次執行時
         讀到的仍是「最新一次」的游標位置，不會漏掉最後一格。 */
      scheduleHoverPaint();
      showInfo(idx, rect, g);
    }

    function showInfo(idx, rect, g) {
      var b = g.series[idx];
      var dt = new Date(b.t);
      var chg = b.o ? ((b.c - b.o) / b.o) * 100 : 0;
      /* 固定讀數列（WB-20261210-01 · P0）。放在 head 之前算：
         它是「永遠看得到的那一行」，就算 tooltip 被手指擋住
         或跑出畫面，OHLC 仍然可讀。 */
      updateOhlcvRow(idx, b, chg);
      var head = '<strong>' + fullTimeLabel(dt) + '</strong>　'
        + '開 ' + fmt(b.o) + '　高 ' + fmt(b.h) + '　'
        + '低 ' + fmt(b.l) + '　收 ' + fmt(b.c) + '　'
        + '漲跌 ' + pct(chg, 2) + '　量 ' + fmtInt(b.v);
      var extra = hoverAdvLines(state.data, b);
      extra += hoverCMLines(b);
      extra += hoverTrendLines(b);
      extra += hoverPeakLines(b);
      extra += hoverTroughLines(b);
      extra += hoverPatternLines(b);

      if (isNarrow() && infoBar && infoBody) {
        // A7：行動端資訊置於圖表下方固定列，不遮擋手指
        infoBody.innerHTML = head + extra;
        infoBar.hidden = false;
        tip.hidden = true;
        return;
      }
      tip.innerHTML = head + extra;
      tip.style.transform = 'none';
      tip.hidden = false;
      var tw = tip.offsetWidth || 220;
      var th = tip.offsetHeight || 100;
      var x = g.xOf(idx);
      var y = g.yOf(b.c);
      var left = x + 12;
      if (left + tw > rect.width - 4) left = x - tw - 12;
      left = Math.max(4, Math.min(Math.max(4, rect.width - tw - 4), left));
      var top = y + 12;
      if (top + th > rect.height - 4) top = y - th - 12;
      top = Math.max(4, Math.min(Math.max(4, rect.height - th - 4), top));
      tip.style.left = Math.round(left) + 'px';
      tip.style.top = Math.round(top) + 'px';
    }

    /**
     * 視口切換同步（A7 的邊界條件）。
     * 桌面 hover 時浮動 tooltip 會定位在圖表座標的右半側（例如 left≈700px）；
     * 若使用者把視窗縮到手機寬度，那個絕對定位的浮層仍停在舊座標，
     * 直接把 scrollWidth 撐到 1000px 以上，產生水平滾動。
     * 因此尺寸變化時：窄螢幕一律收起浮層，改由下方固定列承載資訊。
     */
    function syncViewport() {
      if (!isNarrow()) return;
      tip.hidden = true;
      tip.style.left = '';
      tip.style.top = '';
    }
    window.addEventListener('resize', syncViewport);
    syncViewport();

    cv.addEventListener('mousemove', function (e) {
      // 拖拽平移中：不觸發 hover（否則十字線會跟著甩）
      if (dragState.active) { onDrag(e.clientX, e.clientY); return; }
      onMove(e.clientX, e.clientY);
    });
    // 桌面：mouseleave 立即清除（A7 規範 ≤50ms）
    cv.addEventListener('mouseleave', function () {
      if (isNarrow()) return;   // 觸控裝置不因 mouseleave 清除
      if (dragState.active) return;
      state.hoverIndex = null;
      tip.hidden = true;
      /* 取消尚未執行的 hover 重繪。若不做這件事，游標離開後
         那一幀的 rAF 仍會跑一次，畫出的卻是「hoverIndex 已被清空」
         的狀態——等於多畫一次空圖，而且會讓測試量到一個多餘的
         重繪（見 e2e 對重繪次數的斷言）。 */
      if (hoverRaf) { cancelAnimationFrame(hoverRaf); hoverRaf = 0; }
      drawChart();
    });

    /* ---------------- 滾輪縮放 ---------------- */
    /**
     * 為什麼要 preventDefault：
     *   圖表佔滿一屏高度時，滾輪在圖上滾動會連帶捲動整個頁面，
     *   使用者永遠縮放不到，只會覺得「這張圖滑不動」。
     *   因此僅在指標位於繪圖區內時攔截，其餘區域（含右側價格軸留白）
     *   仍讓頁面正常捲動，避免使用者被鎖在圖表上。
     *   必須 passive:false 才能 preventDefault。
     */
    cv.addEventListener('wheel', function (e) {
      var g = state.chartGeom;
      if (!g) return;
      var rect = cv.getBoundingClientRect();
      var x = e.clientX - rect.left;
      if (x < g.padL || x > g.padL + g.plotW) return;   // 在繪圖區外：讓頁面捲動
      e.preventDefault();
      var ratio = Math.max(0, Math.min(1, (x - g.padL) / g.plotW));
      // deltaY > 0 = 往下滾 = 縮小（顯示更多根）；< 0 = 放大
      var factor = e.deltaY > 0 ? 1.18 : 1 / 1.18;
      zoomAt(ratio, factor);
    }, { passive: false });

    /* ---------------- 拖拽平移 ---------------- */
    var dragState = { active: false, moved: false, x0: 0, startBars: 0, raf: 0, pendingX: 0 };

    function onDragStart(clientX) {
      var g = state.chartGeom;
      if (!g) return false;
      var total = g.fullLen;
      var count = state.view.count == null ? total : state.view.count;
      if (count >= total) return false;   // 全顯示時無可平移
      dragState.active = true;
      dragState.moved = false;
      dragState.x0 = clientX;
      dragState.startBars = state.view.start || 0;
      cv.classList.add('dragging');
      /*
       * 這裡**刻意不**清 hoverIndex。
       *
       * 按下去不等於要平移：觸控裝置的 tap 會合成一次 mousedown，
       * 若在按下時就清十字線，手指點在某一根 K 線上想看它，
       * 資訊會在 touchstart 剛填好、mousedown 立刻抹掉——使用者只會
       * 覺得「點了沒反應」。十字線改到**真的位移之後**才清（見 onDrag）。
       */
      return true;
    }

    function onDrag(clientX) {
      var g = state.chartGeom;
      if (!g || !dragState.active) return;
      var dx = clientX - dragState.x0;
      if (!dragState.moved && Math.abs(dx) >= 2) {
        dragState.moved = true;
        /* 真的開始拖了：十字線與浮層必須收掉。
           留下來的 pending hover 重繪也要取消，否則它會在下一幀
           用已經作廢的索引把十字線畫回去。 */
        state.hoverIndex = null;
        tip.hidden = true;
        if (hoverRaf) { cancelAnimationFrame(hoverRaf); hoverRaf = 0; }
      }
      // 換算成根數：往右拖 = 看更早的資料（start 減少）
      var bars = Math.round(dx / g.slot);
      state.view.start = dragState.startBars - bars;
      clampView();
      drawChart();
      updateZoomUi();
    }

    /**
     * mousemove → onDrag 的節流。
     *
     * ── 為什麼要 requestAnimationFrame 而不是直接呼叫 ──────
     * mousemove 在 144Hz 滑鼠下每秒可達 150~200 次，而 drawChart 是
     * 整張畫布重繪（14 圖層）。直接呼叫會讓每個事件都排一次重繪，
     * 主執行緒被塞滿之後指標反而跟不上手——拖起來「黏」。
     * 用 rAF 把同一幀內的多個事件合併成一次：重繪次數上限等於
     * 螢幕刷新率，且永遠用最新座標（pendingX 每次覆寫）。
     *
     * ── 為什麼不能只是「跳過」而是「記下最後座標」 ──────────
     * 若節流期間丟棄事件，指標停手的那一幀可能收不到最後一次
     * mousemove，圖會停在差一格的位置。記 pendingX 並在 rAF 裡
     * 用最後值補畫，才不會有「放手後圖再跳一格」的收尾修正。
     */
    function scheduleDrag(clientX) {
      if (!dragState.active) return;
      dragState.pendingX = clientX;
      if (dragState.raf) return;
      dragState.raf = requestAnimationFrame(function () {
        dragState.raf = 0;
        onDrag(dragState.pendingX);
      });
    }

    function onDragEnd() {
      if (!dragState.active) return;
      dragState.active = false;
      dragState.moved = false;
      cv.classList.remove('dragging');
      /* 還有一幀沒跑完：取消它，但先把最後座標補上，
         否則整套拖曳的位移會少最後一次事件。 */
      if (dragState.raf) {
        cancelAnimationFrame(dragState.raf);
        dragState.raf = 0;
        onDrag(dragState.pendingX);
      }
    }

    cv.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      /*
       * 手勢分工（WB-20261206-02 · R3-B 改版；WB-20261210-01 加入畫線）。
       *
       *   畫線工具開啟        → 左鍵＝落點（吃掉，不平移不框選）  ← 最高優先
       *   游標模式 + 點到線    → 左鍵＝選取該線
       *   工具關閉 · 無 Shift  → 左鍵拖曳＝平移        ← 預設
       *   工具關閉 · 有 Shift  → 左鍵拖曳＝框選（讓給 range-analysis）
       *   工具開啟 · 無 Alt    → 左鍵拖曳＝框選（讓給 range-analysis）
       *   工具開啟 · 有 Alt    → 左鍵拖曳＝平移
       *
       * ── 為什麼畫線排在最前面 ────────────────────────────
       * 使用者的意圖已經用「選了某個畫線工具」明確表達了。
       * 若還讓平移或框選先跑，會出現「點一下圖表就滑走」的錯覺，
       * 而畫線永遠畫不出來。三者的互斥必須在**同一個**判斷點做，
       * 分散判斷必然出現「畫線時圖表也在平移」。
       *
       * ── 為什麼預設改成平移 ──────────────────────────────
       * 看盤時最常做的是「把圖往前後推一點」，框選是要先想好問題的
       * 低頻動作。舊版把主手勢讓給框選，等於每次平移都要記得按 Alt。
       *
       * ── 為什麼不按 Shift 就完全不介入 ────────────────────
       * 這裡若不呼叫 onDragStart，事件會照常流向 range-analysis 的
       * pointerdown；而 pointerdown **比 mousedown 更早**。所以實際
       * 決策權在 range-analysis.beginDrag()：它對「工具關閉且無 Shift」
       * 直接回 false（不安靜跳提示），才會輪到這裡接管平移。
       * 兩邊的條件必須一致，改一邊就要改另一邊。
       */
      /* ① 畫線工具開啟 → 這一擊屬於畫線 */
      if (window.ChartDraw && SA.chartDraw && SA.chartDraw.pointsNeeded(drawState.tool) > 0) {
        if (drawTakePoint(cv, e)) { e.preventDefault(); return; }
      }
      /* ② 游標模式下，點到既有的線 → 選取（不平移） */
      if (window.ChartDraw && SA.chartDraw && drawState.selectedId !== null
          && drawTrySelect(cv, e)) {
        e.preventDefault();
        return;
      }
      if (window.ChartDraw && SA.chartDraw && drawState.items.length
          && drawState.tool === 'cursor' && drawTrySelect(cv, e)) {
        e.preventDefault();
        return;
      }
      /* ③ 其餘交給既有的平移／框選仲裁 */
      var toolOn = !!(window.SA && SA.rangeAnalysis
        && typeof SA.rangeAnalysis.isToolOn === 'function'
        && SA.rangeAnalysis.isToolOn());
      var wantPan = toolOn ? !!e.altKey : !e.shiftKey;
      if (!wantPan) return;
      if (onDragStart(e.clientX)) e.preventDefault();
    });
    window.addEventListener('mouseup', onDragEnd);
    window.addEventListener('mousemove', function (e) {
      if (dragState.active) scheduleDrag(e.clientX);
    });

    /* ---------------- 全螢幕（容器級，不用 Fullscreen API） ----------------
     *
     * ── 為什麼不是 element.requestFullscreen() ────────────────
     * 1. 各家瀏覽器離開全螢幕的時機不一致（Esc／系統手勢／切換 App），
     *    而圖表**離開後必須重算 canvas 尺寸**。時機不可靠就會留下一張
     *    按舊尺寸畫的圖，比不支援全螢幕更糟。
     * 2. iOS Safari 對非 video 元素支援不完整。
     * 3. #raPanel（z-index 58）與 #chartTooltip 都必須在全螢幕之上可見；
     *    用 class 控制堆疊脈絡，比跨 top-layer 可預期。
     *
     * 代價：技術上不是「真全螢幕」（還看得到瀏覽器網址列）。對「把圖
     * 看大、把其他卡片讓開」這個目的夠用，且跨瀏覽器行為一致。
     */
    var fsOn = false;

    function fsCard() {
      /* 06（看盤工作台）把 .chart-card 搬進 #cockpitChart 之後，
         `#panel-tech .chart-card` 這一條就查不到了。先看新容器，
         再退回舊路徑 —— 兩者都指同一張卡，只是位置不同。 */
      return document.querySelector('#cockpitChart .chart-card')
        || document.querySelector('#panel-tech .chart-card')
        || document.querySelector('.chart-card');
    }

    function fsApply(on) {
      var card = fsCard();
      if (!card) return;
      fsOn = !!on;
      card.classList.toggle('is-fs', fsOn);
      document.body.classList.toggle('is-chart-fs', fsOn);

      var b = $('chartFsBtn');
      if (b) {
        b.setAttribute('aria-pressed', fsOn ? 'true' : 'false');
        b.title = fsOn ? '退出全螢幕（F 或 Esc）' : '全螢幕（F）';
      }

      /* 尺寸變了。等一幀讓 layout 落地再重繪：同一個 frame 內讀
         clientHeight 會拿到切換前的值，畫出來的比例會是錯的。 */
      requestAnimationFrame(function () {
        if (state.data) {
          drawChart();
          layoutFibLabels();
        }
        /* 通知其他監聽 resize 的模組（range-analysis 的選取底色是
           fixed 定位，不會自己跟著圖走）。用真的 resize 事件而不是
           各別呼叫它們的私有函式，才不會多一套耦合。 */
        try { window.dispatchEvent(new Event('resize')); } catch (e) { /* 舊瀏覽器忽略 */ }
      });
    }

    function fsToggle() { fsApply(!fsOn); }

    var fsBtn = $('chartFsBtn');
    if (fsBtn) {
      fsBtn.addEventListener('click', function (ev) {
        ev.preventDefault();
        fsToggle();
      });
    }

    /* F 切換全螢幕。與 A／R 同樣的守門：輸入框內、組合鍵一律不攔。 */
    document.addEventListener('keydown', function (e) {
      var t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key !== 'f' && e.key !== 'F') return;
      var cvEl = $('priceChart');
      if (!cvEl || !cvEl.offsetParent) return;   /* 不在技術分頁就不搶按鍵 */
      e.preventDefault();
      fsToggle();
    });

    /* Esc 分層退出：先關 #raPanel，再退全螢幕。
     *
     * ── 為什麼要 capture 階段 ────────────────────────────────
     * range-analysis.js 也有一個 document 的 Esc 監聽（bubble 階段）
     * 負責關面板。若兩個都在 bubble 階段，誰先跑取決於註冊順序；
     * 而「先關面板」的判斷必須在面板還開著的時候做，否則同一按
     * 就會一次退兩層。
     *
     * capture 階段在 document 上一定比 bubble 階段早，所以在這裡
     * 看到 #raPanel 還開著 → 直接放行，讓 range-analysis 去關它。
     * 第二次 Esc 時面板已關 → 才輪到退出全螢幕。 */
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !fsOn) return;
      var p = $('raPanel');
      /* ⚠ 不能用 offsetParent 判斷可見：#raPanel 是 position:fixed，
         fixed 元素的 offsetParent 恆為 null —— 用這個條件會把「開著的
         面板」一律當成關著，於是第一次 Esc 就同時退兩層。改用
         hidden 屬性 + 實際高度。 */
      if (p && !p.hidden && p.getBoundingClientRect().height > 0) return;   /* 這一按是給面板的 */
      e.preventDefault();
      fsApply(false);
    }, true);

    /* ---------------- 觸控雙指縮放 / 單指平移 ---------------- */
    var touchState = {
      pinching: false, panning: false, moved: false,
      dist0: 0, count0: 0, start0: 0, ratio: 0.5, midX0: 0,
      x0: 0, startBars: 0,
    };
    var touchPinned = false;

    function touchDist(t) {
      var dx = t[0].clientX - t[1].clientX;
      var dy = t[0].clientY - t[1].clientY;
      return Math.sqrt(dx * dx + dy * dy);
    }

    function raToolActive() {
      return !!(window.SA && SA.rangeAnalysis && SA.rangeAnalysis.isToolOn && SA.rangeAnalysis.isToolOn());
    }

    cv.addEventListener('touchstart', function (e) {
      if (e.touches.length === 2) {
        // 進入雙指模式：取消 hover，記下起始距離、起始位置與中點
        var g = state.chartGeom;
        if (!g) return;
        var total = g.fullLen;
        touchState.pinching = true;
        touchState.panning = false;
        touchState.moved = false;
        touchState.dist0 = touchDist(e.touches);
        touchState.count0 = state.view.count == null ? total : state.view.count;
        touchState.start0 = state.view.start || 0;
        var rect = cv.getBoundingClientRect();
        var midX = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect.left;
        touchState.midX0 = midX;
        touchState.ratio = Math.max(0, Math.min(1, (midX - g.padL) / Math.max(1, g.plotW)));
        state.hoverIndex = null;
        tip.hidden = true;
        e.preventDefault();
        return;
      }
      if (e.touches.length === 1 && e.touches[0]) {
        touchPinned = true;
        if (!raToolActive()) {
          touchState.panning = true;
          touchState.moved = false;
          touchState.x0 = e.touches[0].clientX;
          touchState.startBars = state.view.start || 0;
        } else {
          touchState.panning = false;
        }
        onMove(e.touches[0].clientX, e.touches[0].clientY);
      }
    }, { passive: false });

    cv.addEventListener('touchmove', function (e) {
      if (touchState.pinching && e.touches.length === 2) {
        var g2 = state.chartGeom;
        var d = touchDist(e.touches);
        if (touchState.dist0 > 0 && d > 0 && g2) {
          var total = seriesTotal();
          var minB = Math.min(minBarsFor(total), total);
          var factor = touchState.dist0 / d;
          var nextCount = Math.round(touchState.count0 * factor);
          nextCount = Math.max(minB, Math.min(total, nextCount));

          var rect2 = cv.getBoundingClientRect();
          var midX2 = (e.touches[0].clientX + e.touches[1].clientX) / 2 - rect2.left;
          var dxMid = midX2 - touchState.midX0;
          var anchorAbs = touchState.start0 + touchState.count0 * touchState.ratio;
          var panBars = g2.plotW > 0 ? Math.round((dxMid / g2.plotW) * nextCount) : 0;
          var nextStart = Math.round(anchorAbs - nextCount * touchState.ratio) - panBars;

          var prevCount = state.view.count == null ? total : state.view.count;
          var prevStart = state.view.start || 0;
          state.view.count = nextCount >= total ? null : nextCount;
          state.view.start = nextStart;
          clampView();
          var curCount = state.view.count == null ? total : state.view.count;
          var curStart = state.view.start || 0;
          if (curCount !== prevCount || curStart !== prevStart) {
            drawChart();
            updateZoomUi();
          }
        }
        e.preventDefault();
        return;
      }
      if (e.touches.length === 1 && e.touches[0]) {
        if (!raToolActive() && touchState.panning) {
          var g3 = state.chartGeom;
          var total3 = seriesTotal();
          var curCount3 = state.view.count == null ? total3 : state.view.count;
          if (g3 && curCount3 < total3) {
            var dx = e.touches[0].clientX - touchState.x0;
            if (Math.abs(dx) > 4 || touchState.moved) {
              touchState.moved = true;
              e.preventDefault();
              var bars = Math.round(dx / g3.slot);
              state.view.start = touchState.startBars - bars;
              clampView();
              drawChart();
              updateZoomUi();
              return;
            }
          }
        }
        onMove(e.touches[0].clientX, e.touches[0].clientY);
      }
    }, { passive: false });

    cv.addEventListener('touchend', function () {
      touchState.pinching = false;
      touchState.panning = false;
      touchState.moved = false;
      // 保留十字線與資訊（不設 timeout）
    });

    document.addEventListener('touchstart', function (e) {
      if (touchPinned && !cv.contains(e.target)) {
        touchPinned = false;
        state.hoverIndex = null;
        if (infoBar) infoBar.hidden = true;
        drawChart();
      }
    }, { passive: true });
  }

  /* ==================== 通知 ==================== */
  function bindNotify() {
    var toggle = $('notifyToggle'), btn = $('notifyBtn');

    api('/api/config').then(function (c) {
      if (!c.telegramConfigured) {
        $('notifyStatus').innerHTML = 'Telegram 尚未設定，目前為<strong>模擬模式</strong>：可預覽通知內容，但不會實際發送。'
          + '設定方式：於專案根目錄建立 <code>config.json</code>（{"telegram":{"botToken":"...","chatId":"..."}}）或設定環境變數 <code>TELEGRAM_BOT_TOKEN</code> / <code>TELEGRAM_CHAT_ID</code>。';
      }
    }).catch(function () {});

    toggle.addEventListener('change', function () {
      btn.disabled = !toggle.checked || !state.data;
    });

    btn.addEventListener('click', function () {
      if (!state.data) return;
      var d = state.data;
      btn.disabled = true;
      btn.textContent = '發送中…';
      api('/api/news?symbol=' + encodeURIComponent(d.meta.symbol)
        + '&name=' + encodeURIComponent(d.meta.name || ''))
        .then(function (n) { return n.news || []; })
        .catch(function () { return []; })
        .then(function (news) {
          return api('/api/notify', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              symbol: d.meta.symbol, name: d.meta.name, price: d.meta.price,
              changePercent: d.meta.changePercent, currency: d.meta.currency,
              signals: {
                buyZone: d.buyZone, score: d.score,
                verdictLabel: d.verdict.label, probUp20: d.probabilities.probUp20,
              },
              news: news,
            }),
          });
        })
        .then(function (r) {
          var box = $('notifyPreview');
          box.hidden = false;
          // 依實際結果決定標題：舊版不論成敗都顯示「已發送」，會誤導使用者
          // 以為通知真的送到了（尤其出站網路被封鎖時）。
          var head = r.mode === 'simulated'
            ? '【模擬模式 · 未實際發送】'
            : (r.ok ? '【已發送至 Telegram】' : '【發送失敗 · 下列內容未送出】');
          box.textContent = head + '\n\n'
            + (r.message || '')
            + (r.error ? '\n\n錯誤：' + r.error : '')
            + (r.hint ? '\n\n' + r.hint : '')
            + (r.warning ? '\n\n' + r.warning : '');
        })
        .catch(function (e) {
          var box = $('notifyPreview');
          box.hidden = false;
          box.textContent = '發送失敗：' + e.message;
        })
        .then(function () {
          btn.textContent = '發送測試通知';
          btn.disabled = !toggle.checked;
        });
    });
  }

  /* ==================== 當前詳情標的 ==================== */

  /**
   * 「現在畫面上這一份分析是哪一檔」。
   *
   * ── 為什麼需要這個函式，而不是各處自己判斷 ──────────────────
   *
   * 這個問題在詳情頁有三個可能都對、也可能不一致的答案：
   *   ① location.hash 的 #/detail/XXX
   *   ② 輸入框裡的文字（使用者正在打字時已經跟內容不同步）
   *   ③ state.data.meta.symbol（實際顯示的圖表所屬標的）
   *
   * ② 直接排除：輸入框在使用者打字時就變了，而圖表沒變。用它在
   * 研究請求送出的瞬間會研究到一個畫面上根本不存在的股票。
   *
   * ── 為什麼是 ① 優先，而不是 ③ ─────────────────────────────
   *
   * 一開始寫的是「③ 優先，因為那才是真的畫出來的」，這個理由在
   * 單一標的下看不出問題，但在**換檔的瞬間**會出錯：
   *
   *   使用者從推介頁點另一檔 → hash 變成 #/detail/MSFT →
   *   onDetail('MSFT') 立刻把麵包屑改成「MSFT　個股詳情」，
   *   然後才送出查詢。請求回來之前（可能好幾秒），state.data
   *   還是 AAPL。此時按「研究」：麵包屑寫著 MSFT，跑出來的卻是
   *   AAPL 的完整研究報告。不會報錯、不會有任何異常提示，
   *   只是關於另一家公司——這是這個功能最危險的一種失效。
   *
   * ① 的語意剛好正確：「使用者此刻要求看的標的」。而且在請求完成後
   * analyze() 會用 replaceState 把 hash 對齊實際載入的代碼
   * （見 analyze 內 detail-mode 那段），所以兩個答案在穩定狀態下
   * 必然一致——只有在換檔的空窗期才分岔，而那正是 ① 該贏的時候。
   *
   * ③ 只在**沒有路由代碼**時當後備：帶 ?symbol= 進來、或 hash 壞掉
   * 時，畫面上確實有一份分析，但那時仍要求 detail-mode 成立，
   * 否則會替一個「詳情列已經收起來」的畫面回報代碼。
   *
   * @returns {string} 大寫代碼，或 ''
   */
  function currentDetailSymbol() {
    /* P2 之後站內只輸出一條個股路由 #/detail/（#/stock/ 會被 common.js
       的 redirectStock 正規化掉）。這裡仍接受 #/stock/ 作為後備：轉址是
       一次非同步的 replace，在那之前畫面已經可能是該檔詳情頁，
       少這一段「研究」按鈕會閃一下不見。 */
    var m = /^#\/(?:detail|stock)\/([^/?]+)/.exec(location.hash || '');
    if (m) {
      try {
        var fromHash = decodeURIComponent(m[1]).toUpperCase();
        if (fromHash) return fromHash;
      } catch (e) {
        // 壞掉的百分號編碼：往下退回 state.data，不要整個功能失效
      }
    }
    if (document.body.classList.contains('detail-mode')
        && state.data && state.data.meta && state.data.meta.symbol) {
      return String(state.data.meta.symbol).toUpperCase();
    }
    return '';
  }

  /**
   * 詳情頁麵包屑的文字。
   *
   * 為什麼需要這個函式，而不是沿用原本的 `sym + '　個股詳情'`：
   *   主圖合一（D20261209）之後，詳情頁不再只承載個股。#cockpit 的
   *   指數列（標普 500／納斯達克 100／道瓊／費半／VIX）點下去走的是
   *   `#/detail/^GSPC`，標的本身已經是指數。此時麵包屑若照舊寫
   *   「^GSPC　個股詳情」，就是**用畫面上的字否認畫面做的事**——
   *   使用者剛從「標普 500」那一列點進來，卻被告知這是「個股」。
   *
   * 判準取 `^` 前綴而不是查表：
   *   · `^` 是 Yahoo 的指數命名慣例（^GSPC / ^NDX / ^DJI / ^SOX / ^VIX），
   *     後端 normalizeSymbol() 也是用它放行指數（見 server.js 的指數分支），
   *     所以判準與「什麼東西會被當成指數送進 analyze()」完全一致。
   *   · 不寫死 INDICES 清單，是因為使用者可以直接在搜尋框輸入 ^RUT 這類
   *     不在 cockpit 指數列裡的代碼。查表會讓那些代碼退回「個股詳情」，
   *     但 `^` 前綴不會漏。
   *
   * 間距用全形空格（U+3000），與改動前一致——既有 e2e 雖只斷言
   * 「包含代碼」，但沒必要為了重構去動視覺節奏。
   */
  function detailCrumbText(sym) {
    var s = String(sym == null ? '' : sym).trim();
    if (!s) return '個股詳情';
    return s + (/^\^/.test(s) ? '　指數詳情' : '　個股詳情');
  }

  /**
   * 只有「確定在看某一檔」時才顯示研究按鈕。
   *
   * 直接導到 #/detail/（沒有代碼）時，返回列仍會顯示，但那時按
   * 「研究」不知道要研究什麼。顯示一顆按了沒反應的按鈕，比不顯示
   * 更糟：使用者會以為功能壞了，而它其實只是還沒選定標的。
   */
  function syncDetailResearchBtn() {
    var btn = $('detailResearch');
    if (!btn) return;
    btn.hidden = !currentDetailSymbol();
  }

  /* ==================== 事件綁定 ==================== */
  function bindEvents() {
    var input = $('symbolInput');

    $('searchForm').addEventListener('submit', function (e) { e.preventDefault(); analyze(); });

    input.addEventListener('input', function () {
      var raw = input.value;
      input.classList.remove('invalid');
      $('clearBtn').hidden = !raw;

      var v = validateInput(raw);
      if (v.message) {
        $('searchHint').textContent = v.message;
        $('searchHint').className = 'hint-line'
          + (v.level === 'error' ? ' hint-error' : v.level === 'warn' ? ' hint-warn' : ' hint-ok');
      } else {
        $('searchHint').textContent = '支援美股代碼（AAPL）、港股代碼（0700 或 0700.HK）與中英文名稱搜尋。';
        $('searchHint').className = 'hint-line';
      }

      clearTimeout(state.suggestTimer);
      state.suggestTimer = setTimeout(function () { fetchSuggestions(raw); }, 260);
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); moveSuggest(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); moveSuggest(-1); }
      else if (e.key === 'Escape') { hideSuggestions(); }
      else if (e.key === 'Enter' && state.suggestIndex >= 0 && state.suggestItems[state.suggestIndex]) {
        e.preventDefault();
        var it = state.suggestItems[state.suggestIndex];
        input.value = it.symbol;
        hideSuggestions();
        analyze(it.symbol);
      }
    });

    input.addEventListener('blur', function () { setTimeout(hideSuggestions, 160); });
    input.addEventListener('focus', function () {
      if (input.value.trim()) fetchSuggestions(input.value);
    });

    $('clearBtn').addEventListener('click', function () {
      input.value = '';
      input.focus();
      $('clearBtn').hidden = true;
      hideSuggestions();
      $('result').hidden = true;
      $('welcome').hidden = false;
      clearError();
      setStatus('就緒');
    });

    // 詳情頁返回：回到選股結果（若先前是從選股頁點進來）
    var back = $('detailBack');
    if (back) {
      back.addEventListener('click', function () {
        // 有歷史紀錄就回上一頁（保留篩選結果與捲動位置），否則退回選股頁
        if (history.length > 1 && /^#\/(?:detail|stock)\//.test(location.hash)) history.back();
        else SA.navigate('#/screen');
      });
    }

    /*
     * 詳情頁的「研究」按鈕（多智能體研究，單檔）。
     *
     * ── 為什麼不在這裡 new 一個研究面板 ────────────────────────
     *
     * 研究面板已經存在（public/research.js 的覆蓋層），且選股頁正在用。
     * 在這裡另外寫一份的後果不是「多寫幾行」，而是**兩份會漂移**：
     * 日後修了其中一份的錯誤處理、換了 API 參數、改了渲染格式，
     * 另一份不會跟著改，於是同一個功能在兩個頁面長得不一樣。
     *
     * 而且那份實作已經處理掉很多邊界：請求序號（連點兩列時舊回應
     * 不能蓋新的）、Esc 關閉、焦點還原、背景捲動鎖定、模型輸出
     * 的 XSS 轉義。重寫等於把這些全部再踩一次。
     *
     * 所以這裡只做一件事：把代碼交給它。
     *
     * ── 為什麼要偵測 SA.research 是否存在 ─────────────────────
     *
     * research.js 是獨立檔案。使用者的 service worker 可能還供應著
     * 舊版 shell（index.html 裡沒有 <script src="/research.js">），
     * 這時 SA.research 是 undefined。若不偵測，點擊會拋
     * 「Cannot read property 'open' of undefined」——使用者看到的是
     * 「按鈕壞了」，而真相是他需要重新整理。給一句人話才是誠實的。
     */
    var researchBtn = $('detailResearch');
    if (researchBtn) {
      researchBtn.addEventListener('click', function () {
        var sym = currentDetailSymbol();
        if (!sym) return;
        if (!window.SA || !SA.research || typeof SA.research.open !== 'function') {
          window.alert('研究功能尚未載入，請重新整理頁面（Ctrl/Cmd + Shift + R）。');
          return;
        }
        SA.research.open(sym);
      });
    }

    /*
     * 研究跑完 → 立刻更新 K 線頁的摘要區塊。
     *
     * ── 為什麼需要這個鉤子，而不是等下一次 drawChart ────────────
     * 使用者的動線是：按「研究」→ 等 20~60 秒 → 讀完 → 關掉覆蓋層
     * → 回到 K 線。若摘要只在 drawChart 時更新，而 drawChart 不會
     * 因為研究完成而被觸發，那麼回到 K 線時看到的是**上一次**的摘要
     * （或整塊空白）。使用者必須手動縮放一下圖表才會出現——
     * 他不可能知道要這樣做，只會覺得「研究結論沒有留下來」。
     *
     * ── 為什麼用覆寫而不是 addEventListener ───────────────────
     * SA.onResearchDone 是一個「單一接點」的設計（research.js 定義、
     * 這裡覆寫）。用事件監聽會讓任何一個掛上去的模組都能改動畫面，
     * 但這裡只需要本頁更新自己的一塊區域——一個函式欄位就夠，
     * 而且誰覆寫了它一眼就看得到。
     *
     * ── 為什麼要包 try/catch ─────────────────────────────────
     * 回呼是在 research.js 的請求完成路徑上執行的。這裡若拋錯，
     * 會讓「已經成功拿到的研究結果」看起來像失敗（面板不會渲染完）。
     * 監聽者的錯誤不該殃及主流程。
     */
    window.SA = window.SA || {};
    SA.onResearchDone = function () {
      try { renderResearchDigest(); } catch (e) { /* 摘要壞了不影響研究面板 */ }
    };

    /*
     * 對外暴露 state 與重繪入口，供 committee.js 使用。
     *
     * ── 為什麼要暴露 state（而不是給一個 getter）──────────
     *
     * committee.js 需要讀 snapshot / levels / peaks / troughs。
     * 若為每一項寫一個 getter，會有五個幾乎一樣的函式，而且
     * 每次新增欄位就要再加一個。state 本身是穩定的（它就是
     * 這支檔案的核心狀態），直接給比較誠實。
     *
     * 這裡不擔心外部改壞它：committee.js 只讀不寫
     * （它自己的狀態放在 SA.cm.state）。
     *
     * ── redrawChart 為什麼不直接給 drawChart ─────────────
     *
     * drawChart 假設 state.data 已存在，且不處理「只在需要時重繪」
     * 的判斷。包一層可以做防護：沒有資料時不重繪，避免 committee
     * 在頁面還沒載入完時呼叫而炸掉。
     */
    SA.state = state;
    SA.redrawChart = function () {
      if (!state.data) return;
      try { drawChart(); } catch (e) { /* 重繪失敗不該讓呼叫端崩潰 */ }
    };

    /*
     * 對外暴露行動建議卡的渲染函式。
     *
     * ── 為什麼要開這個口 ──────────────────────────────────
     *
     * 它是 e2e 測試唯一能驗證「卡片長什麼樣」的入口。
     * 卡片的外觀（哪一格用紅、否決時說不提供股數、窄螢幕怎麼折）
     * 全是 DOM 層的行為，在 Node 裡驗不到；而要走完整流程
     * （打 /api/analyze）就得連 Yahoo，測試會變成「網路好不好」
     * 的測試。
     *
     * 開放它等於讓測試能「模擬一份 API 回應」直接餵給渲染層——
     * 那正好是前端與後端唯一的交接面。
     *
     * ── 為什麼這不是「為了測試而破壞封裝」 ──────────────────
     *
     * 它本來就是純渲染：吃一個物件、寫 DOM、沒有副作用、不碰網路。
     * 這種函式暴露出去沒有風險（改不動 state，也改不動快取）。
     * 相較之下 SA.state 早就對外開放了，那個才真的危險。
     */
    SA.renderActionSummary = renderActionSummary;

    Array.prototype.forEach.call(document.querySelectorAll('.chip'), function (b) {
      b.addEventListener('click', function () {
        input.value = b.dataset.symbol;
        $('clearBtn').hidden = false;
        analyze(b.dataset.symbol);
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
      b.addEventListener('click', function () {
        var key = b.dataset.overlay;
        /**
         * 只處理「資料圖層」。
         *
         * `.tab` 這個 class 在 v1.0.51 之後同時被「AI 分析」工具鈕使用
         * （`#raToolBtn`），它刻意不帶 data-overlay —— 因為它 toggle 的
         * 是「能不能框選」，不是「畫不畫某條線」。
         *
         * 沒有這道守衛的後果很隱蔽：`state.overlays[undefined] = true`
         * 會成功，updateLayersCount() 於是數到一個不存在的圖層，
         * 摺疊標題寫「6 項開啟」而畫面上只有 5 條線 —— 沒有例外、
         * 沒有 console 訊息，只有一個對不上的數字。
         */
        if (!key || !Object.prototype.hasOwnProperty.call(state.overlays, key)) return;
        state.overlays[key] = !state.overlays[key];
        b.classList.toggle('active', state.overlays[key]);
        /* 消息層（#21）：打開時才去取新聞。
           放在 toggle 之後而不是啟動時：預設關閉，多數人不會為這個
           圖層多付一次 /api/stock-news-ai 請求。loadNewsEvents() 自己
           會用 symbol 去重，所以反覆開關不會重打。 */
        if (key === 'news' && state.overlays.news) loadNewsEvents();
        // 手動調整圖層後即離開模式預設（模式按鈕不再高亮）
        clearModeActive();
        state.modeId = null;
        updateLayersCount();
        drawChart();
      });
    });

    /**
     * A1：模式切換（回饋 #28／#35 改為可自訂）。
     *
     * ── 為什麼是事件委派，而不是逐顆 addEventListener ──────────
     * cgRender() 會在「儲存／刪除／改名／恢復預設」之後用 innerHTML
     * 整組重建。逐顆綁的話，重建後的新按鈕完全沒有監聽器 ——
     * 而且要**點一次才會發現**（按鈕看起來正常、hover 有反應）。
     * 本專案已經在 renderRangeButtons 上踩過同一個坑，那次也是
     * 「切到小時線後時間區間按鈕全部按不動」。
     *
     * 委派掛在 modeGroup 這個**不會被重建的容器**上，就沒有這個問題。
     */
    var modeHost = $('modeGroup');
    if (modeHost) {
      modeHost.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest
          ? ev.target.closest('.mode-btn') : null;
        if (!btn || !modeHost.contains(btn)) return;
        /* 沒有 data-mode-id 的那一顆是「自訂…」入口 */
        var id = btn.dataset.modeId;
        if (!id) { openGroupEditor(); return; }
        applyMode(id);
      });
    }

    /* ---------------- 副圖指標（WB-20261210-01 · P0）----------------
     *
     * ── 同樣用事件委派，理由與上面的 .range-btn 完全相同 ──────────
     * 副圖堆疊的每一層標題列都是**動態生成**的（開啟/關閉/調序都會重建）。
     * 對每一顆按鈕逐個 addEventListener，重建後的新按鈕就沒有監聽器
     * —— 而且要點一次才會發現。這個坑本檔已經踩過兩次
     * （renderRangeButtons、四工具模式列），不踩第三次。
     *
     * ── 為什麼副圖自己重繪而不是叫 drawChart 重畫 ────────────────
     * 副圖只依賴主圖算好的 geom。主圖沒變時重畫主圖是純浪費
     * （baseCache 會命中，但整個 drawChart 流程仍要跑一次）。
     * 但**主圖重繪時一定要把 geom 推給副圖**，否則平移後副圖會停在
     * 上一幀的座標系，看起來像「副圖跟主圖慢慢錯開」。
     */
    /*
     * 手動畫線模組掛載（WB-20261210-01 · P0）。
     *
     * ── 為什麼要另外掛 SA.chartDraw，而不是直接用 window.ChartDraw ──
     * 這是本專案的既有慣例（chartNav 也是 SA.chartNav）：
     * 全域 window.X 是「這個檔案載入了」，SA.X 是「這個功能已就緒」。
     * 兩者混用會出現最難查的一種 bug —— 檔案載入了、但初始化沒跑，
     * 於是 typeof 守衛全部放行，實際呼叫卻什麼都不做。
     *
     * ── 為什麼不 mount 任何 DOM ──
     * 畫線**沒有自己的容器**：它畫在主圖 #priceChart 上，
     * 事件也由 bindChartInteraction 統一仲裁（左鍵要同時服務平移／
     * 框選／畫線，只能有一個地方決定）。所以這裡只是把模組
     * 提升到 SA，不建立任何新節點。
     */
    if (window.ChartDraw) {
      SA.chartDraw = window.ChartDraw;
    }

    var subStackHost = $('subChartStack');
    if (subStackHost && window.ChartSub && window.ChartSub.Stack) {
      SA.chartSub = window.ChartSub.Stack.mount(subStackHost, function () {
        syncSubButtons();
      });
      /* 開啟 / 關閉 / 調序 / 改參數：全部走委派 */
      subStackHost.addEventListener('click', function (ev) {
        var btn = ev.target && ev.target.closest ? ev.target.closest('[data-sub-act]') : null;
        if (!btn || !subStackHost.contains(btn)) return;
        var act = btn.getAttribute('data-sub-act');
        var idx = parseInt(btn.getAttribute('data-sub-idx'), 10);
        if (isNaN(idx)) return;

        if (act === 'close') {
          SA.chartSub.remove(idx);
        } else if (act === 'up') {
          SA.chartSub.move(idx, -1);
        } else if (act === 'down') {
          SA.chartSub.move(idx, 1);
        } else if (act === 'params') {
          openSubParams(idx, btn);
        }
      });

      /* 快速晶片：+ MACD / + RSI / + KDJ / 更多 */
      var subBar = $('subChartBar');
      if (subBar) {
        subBar.addEventListener('click', function (ev) {
          var btn = ev.target && ev.target.closest ? ev.target.closest('[data-sub-add]') : null;
          if (btn) {
            var key = btn.getAttribute('data-sub-add');
            if (!SA.chartSub.canAdd(key)) {
              if (SA.chartSub.activeKeys().indexOf(key) >= 0) {
                toast('「' + (window.ChartSub.DEFS[key] || {}).label + '」已經開著了');
              } else {
                toast('最多同時顯示 ' + window.ChartSub.maxLayers() + ' 個副圖');
              }
              return;
            }
            SA.chartSub.add(key);
            redrawSub();
            return;
          }
          var more = ev.target && ev.target.closest ? ev.target.closest('#subMore') : null;
          if (more) openSubMenu(more);
        });
      }

      syncSubButtons();
      redrawSub();
    }

    /* ---------------- 手動畫線工具列（WB-20261210-01 · P0）----------------
     *
     * 用事件委派而不是逐顆綁：這組按鈕不會被 innerHTML 重寫，
     * 但顏色鈕有 5 顆、工具鈕有 6 顆，逐顆綁等於 11 個監聽器，
     * 而且之後加工具就要記得加監聽（漏了就「按了沒反應」）。
     * 委派只有一個入口，加按鈕不必改 JS。
     */
    function bindDrawTools() {
      var bar = $('drawTools');
      if (!bar) return;

      /* ── 手機／平板的畫線工具收合鈕（規格 §5.1「預設收合」）─────
         狀態放在 <html data-draw-open>，CSS 的預設值是「收合」。
         不把狀態存在 JS 變數裡是刻意的：
           · CSS 預設收合 → JS 還沒執行時就已經是收合的，不會 FOUC；
           · 若反過來（CSS 預設展開、JS 執行時才收合），JS 載入前
             那一瞬間圖表頭會是 417px，e2e 剛好在那時量就會誤判。
         ⚠ 這顆鈕在桌機是 display:none，但監聽器照綁 —— 成本是 0，
           而且視窗由窄拉寬時不需重新綁定。 */
      var toggle = $('drawToggle');
      if (toggle) {
        toggle.addEventListener('click', function () {
          var root = document.documentElement;
          var open = root.getAttribute('data-draw-open') === '1';
          if (open) root.removeAttribute('data-draw-open');
          else root.setAttribute('data-draw-open', '1');
          toggle.setAttribute('aria-expanded', open ? 'false' : 'true');
        });
      }

      bar.addEventListener('click', function (ev) {
        var t = ev.target && ev.target.closest ? ev.target.closest('[data-draw-tool]') : null;
        if (t) {
          setDrawTool(t.getAttribute('data-draw-tool'));
          return;
        }
        var c = ev.target && ev.target.closest ? ev.target.closest('[data-draw-color]') : null;
        if (c) {
          drawState.color = c.getAttribute('data-draw-color');
          syncDrawButtons();
          /* 已選取的線換色：這是使用者最自然的期待
             （選了一條線、點另一色 = 改它的顏色） */
          if (drawState.selectedId) {
            var hit = null;
            for (var i = 0; i < drawState.items.length; i++) {
              if (drawState.items[i].id === drawState.selectedId) { hit = drawState.items[i]; break; }
            }
            if (hit) {
              hit.color = drawState.color;
              persistDrawings();
              drawChart();
            }
          }
          return;
        }
        var clr = ev.target && ev.target.closest ? ev.target.closest('#drawClear') : null;
        if (clr) {
          if (!drawState.items.length) { setStatus('本股沒有畫線'); return; }
          if (!window.confirm('清除本股所有畫線（' + drawState.items.length + ' 筆）？')) return;
          drawState.items = [];
          drawState.selectedId = null;
          persistDrawings();
          drawChart();
          setStatus('已清除本股畫線');
        }
      });

      /* Delete / Backspace 刪除選取的線。
         綁在 document 上並排除輸入框 —— 否則使用者在搜尋框按 Backspace
         刪一個字，畫線會被一起刪掉。 */
      document.addEventListener('keydown', function (ev) {
        if (ev.key !== 'Delete' && ev.key !== 'Backspace') return;
        if (!drawState.selectedId) return;
        var t = ev.target;
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
        if (drawDeleteSelected()) ev.preventDefault();
      });

      syncDrawButtons();
    }

    bindDrawTools();

    /* ---------------- 時間區間切換 ----------------
     *
     * ── 為什麼改用事件委派（這是一個真的踩到的 bug）──────────────
     *
     * 原本是對每一顆 .range-btn 各自 addEventListener。加上小時線之後，
     * renderRangeButtons() 會在切週期時用 innerHTML 重寫這一組按鈕
     * （日線五顆 ↔ 小時三顆），於是：
     *
     *   切到小時 → 舊的五顆連同監聽器一起被消滅 → 新的三顆沒有監聽器
     *   → 點「5 天」完全沒反應，也沒有任何錯誤
     *   → 畫面繼續顯示 1 個月的資料（144 根），而按鈕已高亮在「5 天」
     *
     * 這個失效在 E2E 裡被抓到：h5d 的根數與 h1mo 完全相同（都是 144）。
     * 若只斷言「按鈕有高亮」就會通過——所以測試是量根數而不是量 class。
     *
     * 委派在容器上，內容怎麼重建都還有效。這與 index-kline.js 面板
     * 那組按鈕是同一個理由（見該檔 setPanelOpen 附近的長註解）。
     */
    var rangeHost = $('rangeGroup');
    if (rangeHost) {
      rangeHost.addEventListener('click', function (ev) {
        var b = ev.target.closest('.range-btn');
        if (!b || !rangeHost.contains(b)) return;
        if (state.klineLoading) return;
        applyRange(b.dataset.range);
      });
    }

    /* ---------------- K 線週期切換（日線／週線） ----------------
     * 週線不需要請求，所以不必像 range 那樣擋 klineLoading。
     * 但如果日線的長區間正在載入，切到週線再切回來時，
     * applyRange 的快取會自己接上（state.kline 仍在）。
     */
    Array.prototype.forEach.call(document.querySelectorAll('.tf-btn'), function (b) {
      b.addEventListener('click', function () {
        setTimeframe(b.dataset.tf);
      });
    });

    /* ---------------- 縮放 / 平移控制 ---------------- */
    var zoomIn = $('zoomIn'), zoomOut = $('zoomOut');
    var panLeft = $('panLeft'), panRight = $('panRight'), zoomReset = $('zoomReset');

    if (zoomIn) zoomIn.addEventListener('click', function () { zoomAt(0.5, 1 / 1.35); });
    if (zoomOut) zoomOut.addEventListener('click', function () { zoomAt(0.5, 1.35); });
    if (zoomReset) zoomReset.addEventListener('click', resetZoom);
    if (panLeft) panLeft.addEventListener('click', function () { panBy(-Math.round((state.view.count || 0) * 0.5)); });
    if (panRight) panRight.addEventListener('click', function () { panBy(Math.round((state.view.count || 0) * 0.5)); });

    // 鍵盤：+/- 縮放、方向鍵平移、0 重置。僅在圖表聚焦時生效，
    // 避免搶走輸入框的方向鍵行為。
    document.addEventListener('keydown', function (e) {
      if (!state.data) return;
      var cv = $('priceChart');
      if (!cv || document.activeElement !== cv) return;
      if (e.key === '+' || e.key === '=') { e.preventDefault(); zoomAt(0.5, 1 / 1.35); }
      else if (e.key === '-' || e.key === '_') { e.preventDefault(); zoomAt(0.5, 1.35); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); panBy(-Math.max(1, Math.round((state.view.count || 0) * 0.2))); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); panBy(Math.max(1, Math.round((state.view.count || 0) * 0.2))); }
      else if (e.key === '0') { e.preventDefault(); resetZoom(); }
    });

    var rt;
    window.addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(function () {
        if (state.data) {
          drawChart();
          layoutFibLabels();
        }
      }, 160);
    });

    // 快捷鍵：/ 聚焦搜尋
    document.addEventListener('keydown', function (e) {
      if (e.key === '/' && document.activeElement !== input) {
        e.preventDefault();
        input.focus();
      }
    });

    // 資料更新時間即時刷新
    setInterval(function () {
      if (state.data) {
        $('fUpdated').textContent = new Date(state.data.dataUpdatedAt)
          .toLocaleString('zh-TW', { hour12: false }) + '（' + timeAgo(state.data.dataUpdatedAt) + '）';
      }
    }, 30000);
  }

  /* ==================== 初始化 ==================== */
  /**
   * 個股頁子分頁（決策／技術／基本面／新聞）
   * ------------------------------------------------------------
   * 為什麼自己做而不是用 <details> 或現成元件：
   *   本專案零外部依賴，且需要「鍵盤可操作 + 記憶上次選擇」，
   *   這兩件事用 30 行原生 JS 就能做好。
   *
   * ARIA 要點（少一個就會讓螢幕閱讀器失去脈絡）：
   *   - tablist/tab/tabpanel 三者以 aria-controls / aria-labelledby 互指
   *   - 未選中的 tab 給 tabindex="-1"，讓 Tab 鍵只在「那一組」停一次
   *   - 左右方向鍵切換、Home/End 跳首尾
   */
  var SUB_TABS = ['decision', 'tech', 'fund', 'news'];
  var SUB_TAB_KEY = 'sa.detailTab';

  /*
   * ── 個股新聞改為「點到新聞分頁才載」（D20261208-02）──────────
   *
   * 原本 analyze 完成後就無條件呼叫 NewsAi.loadNewsAi()，而後端那支
   * 要先抓 4 個新聞來源再跑 AI（冷啟實測 10.5 秒、暖機 1.7 秒），
   * 個股頁因此多出一條與主角（報價＋K 線）無關的長尾。
   *
   * 使用者进来通常停在「決策」或「技術」，新聞分頁根本沒打開 ——
   * 也就是那個請求有很高的機率是白跑的。
   *
   * 現在改成：analyze 只記下「該載哪一檔」（pendingNews*），
   * 真正發請求的時機有兩個：
   *   ① 當前分頁本來就是「新聞」（使用者偏好停在那一頁）
   *   ② 使用者第一次切到「新聞」分頁
   * newsLoadedSymbol 用來保證「同一檔只自動載一次」；換股時歸 null，
   * 所以換到下一檔不會被上一檔的狀態擋掉。
   * 新聞面板內的「重新整理」按鈕走的是 news-ai.js 自己的 refresh:true
   * 路徑，不受這裡影響。
   */
  var pendingNewsSymbol = null;
  var pendingNewsName = null;
  var newsLoadedSymbol = null;
  var activeSubTab = 'decision';

  /** 發一次「待載個股」的新聞請求（同檔只發一次） */
  function loadPendingNews() {
    if (!pendingNewsSymbol || !window.NewsAi) return;
    if (newsLoadedSymbol === pendingNewsSymbol) return;
    newsLoadedSymbol = pendingNewsSymbol;
    window.NewsAi.loadNewsAi(pendingNewsSymbol, { name: pendingNewsName });
  }

  function readSavedTab() {
    try {
      var v = window.localStorage.getItem(SUB_TAB_KEY);
      return SUB_TABS.indexOf(v) >= 0 ? v : null;
    } catch (e) {
      // localStorage 可能被隱私模式或政策擋掉；拿不到就用預設值，不得因此報錯
      return null;
    }
  }

  function saveTab(name) {
    try { window.localStorage.setItem(SUB_TAB_KEY, name); } catch (e) { /* 忽略 */ }
  }

  /* ============================================================
     標籤內二級錨點列（規格 §4.3）
     ------------------------------------------------------------
     「決策」4 卡、「技術」9 卡，都超過一屏。原本使用者只能一路往下滾，
     不知道這個標籤到底有幾張卡、還剩幾張。錨點列把當前面板的 <h2>
     攤成一排，點了就跳過去。

     ── 為什麼是從 DOM 掃 <h2>，不是寫死一份清單 ──────────────────
     卡片會因降級路徑被隱藏（模組不可用時整張卡收起來），標題也會改。
     寫死清單就會出現「點了錨點卻跳到空白」。掃當下可見的 <h2> 才誠實。

     ── 為什麼要過濾掉不可見的 <h2> ─────────────────────────────
     面板用 hidden 切換，切走的面板裡 <h2> 仍在 DOM 裡且 offsetParent
     為 null。不過濾就會把「技術」的 9 個錨點也塞進「決策」的錨點列。

     ── 為什麼用 scroll-margin-top 而不是自己算位移 ───────────────
     頂部 pulse 列與子分頁列都是 sticky（top:62px），直接 scrollIntoView
     會把標題送到 sticky 列底下，使用者看到的是「跳過去但標題不見了」。
     scroll-margin-top 由 CSS 宣告，元素被捲到時自動留出那段高度，
     不必在 JS 裡硬減一個寫死的常數（那個常數一定會隨版面改動而過時）。
     ============================================================ */
  var ANCHOR_ATTR = 'data-anchor-for';

  function anchorItems(panel) {
    if (!panel) return [];
    var heads = panel.querySelectorAll('h2');
    var out = [];
    var i;
    for (i = 0; i < heads.length; i++) {
      var h = heads[i];
      // offsetParent 為 null = 祖先有 display:none 或被 hidden 收起來
      if (!h.offsetParent) continue;
      var text = (h.textContent || '').replace(/\s+/g, ' ').trim();
      if (!text || text === '—' || text === '-') continue;
      out.push({ el: h, text: text });
    }
    return out;
  }

  function buildAnchors(tabName) {
    var nav = $('subAnchors');
    if (!nav) return;
    var panel = $('panel-' + tabName);
    var items = anchorItems(panel);

    /* 只有一張卡的標籤不需要錨點列：那一排只會有一個按鈕，
       既不能導覽也佔掉一列高度（「基本面」就是這種情況）。 */
    if (items.length < 2) {
      nav.hidden = true;
      nav.innerHTML = '';
      return;
    }

    var html = '';
    var i;
    for (i = 0; i < items.length; i++) {
      var id = 'sec-' + tabName + '-' + i;
      items[i].el.id = id;
      /* 每個錨點附上序號，讓使用者知道「共幾張、現在第幾張」。
         aria-label 補上完整語意，因為按鈕上只顯示標題。 */
      html += '<button type="button" class="sub-anchor" ' + ANCHOR_ATTR + '="' + id + '"'
        + ' aria-label="跳到第 ' + (i + 1) + ' 張卡：' + esc(items[i].text) + '">'
        + '<span class="sa-n">' + (i + 1) + '</span>'
        + '<span class="sa-t">' + esc(items[i].text) + '</span>'
        + '</button>';
    }
    nav.innerHTML = html;
    nav.hidden = false;
    applyAnchorOffset(tabName);
    syncAnchorActive(tabName);
  }

  /**
   * 量出「釘住的列」佔掉的畫面下緣。
   *
   * ── 為什麼要抽成一支共用函式 ──────────────────────────────────
   * 這個數字有兩個消費者：applyAnchorOffset()（決定跳轉後標題停在哪）
   * 與 syncAnchorActive()（決定卡片捲到哪裡才觸發高亮）。
   * 兩邊原本各算各的，其中一邊用「錨點列自身位置」推算 —— 那是
   * 錨點列還 sticky 時的寫法，改成 static 之後就會失真，而且
   * 是**靜默**失真：高亮照樣會亮，只是亮得太早或太晚。
   * 兩邊共用同一支，就不會再各走各的。
   *
   * 只算「真的 sticky/fixed 且貼在上方」的列，static 的一律跳過 ——
   * 它們本來就會被內容捲走，不該佔用固定高度。
   */
  function stickyBandBottom(root) {
    var rootTop = root ? root.getBoundingClientRect().top : 0;
    var sels = ['.topbar', '#pulseBar', '.sub-tabs', '#subAnchors'];
    var bottom = 0;
    for (var i = 0; i < sels.length; i++) {
      var el = document.querySelector(sels[i]);
      if (!el || el.hidden) continue;
      var cs = window.getComputedStyle(el);
      if (cs.position !== 'sticky' && cs.position !== 'fixed') continue;
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      var r = el.getBoundingClientRect();
      if (r.height < 1) continue;
      // 只認「已經黏在上緣」的列：還在文件流中段的不算固定帶
      if (r.top - rootTop > 320) continue;
      var b = r.bottom - rootTop;
      if (b > bottom) bottom = b;
    }
    return bottom;
  }

  /**
   * 設定 scroll-margin-top，讓錨點目標不會被上方的 sticky 列遮住。
   *
   * ── 為什麼要動態量測，而不是在 CSS 寫一個常數 ──────────────
   * 我一開始在 CSS 寫死 scroll-margin-top:136px，實測卻是標題頂端
   * 停在 136px、錨點列底部在 167px —— 標題整整被遮住 31px。
   * 兩個常數各自看都「差不多」，疊起來就是錯的，而且只要字級、
   * 分頁列高度、或斷點改變，這個數字就會再度失真。
   *
   * 改成量測「上方所有 sticky/fixed 列」各自黏住時的底部：
   *   offset = max(每一列的 top + 該列高度) + 一點呼吸空間
   * 桌面是 分頁列(62+58) 與錨點列(124+43) 取大 → 167；
   * 手機（≤640px）錨點列改為 static，只剩分頁列，自然算得較小。
   * 這樣不必去猜、也不必維護兩份常數。
   *
   * ⚠ v1.0.87 起錨點列改為 static（回饋 #15/#27），
   *   這裡自動少算它 43px —— 這正是「量測而非常數」的回報：
   *   規則改了，數字自己跟上。
   */
  function applyAnchorOffset(tabName) {
    var panel = $('panel-' + tabName);
    if (!panel) return;
    var offset = Math.round(stickyBandBottom(null));
    if (!offset) { panel.style.removeProperty('--anchor-offset'); return; }
    // 8px 呼吸空間：標題貼齊列底看起來會像被切掉
    panel.style.setProperty('--anchor-offset', Math.round(offset + 8) + 'px');
  }

  /* 捲動時把「目前讀到的那張卡」標為 active。
   *
   * ── 為什麼從 IntersectionObserver 改成 scroll + 幾何判定 ──────
   * 舊註解寫「用 IO 避免每次捲動都 reflow」。立意對，但代價是
   * **高亮根本不亮**：IO 的 rootMargin 是一條固定窄帶
   * （'-181px 0px -40% 0px'，實測只有 407px 高），而卡片標題
   * 只有 24px、卡片間隔卻有 120~600px。捲動時整條帶常常直接
   * 「跳過」某張卡的標題，那張就永遠不亮。
   *
   * 實測證據：改版前後各量一次，active 恆為 −1（全部不亮）。
   * 對照組用同樣參數另開一個 IO，命中 0 次；把 rootMargin 放寬成
   * '0px' 立刻命中 —— 證明不是選擇器錯，是這條帶太窄收不到。
   *
   * 幾何判定（最後一張頂端已超過固定帶的卡）對任何捲動速度都成立，
   * 而且用 rAF 節流後每個 frame 最多量一次 rect，成本與 IO 相當。
   * 少一個 observer 物件、少一條要維護的 rootMargin 常數。 */
  var anchorScrollTarget = null;
  var anchorScrollHandler = null;

  /**
   * 找出卡片真正的捲動容器。
   *
   * ── 為什麼不能假設是視窗 ──────────────────────────────────
   * 看盤工作台（`cockpit.js`，≥1181px）把子分頁面板搬進 `#cockpitDock`，
   * 那是一個**獨立**的 `overflow-y:auto` 容器，而 `.wrap` 是
   * `overflow:hidden`、文件本身完全不可捲（實測
   * `documentElement.scrollHeight - clientHeight === 0`）。
   *
   * 原本的 observer 用預設 root（視窗）＋ `-110px … -40%` 的 rootMargin。
   * 在那個版面下，卡片「剛捲到錨點列下緣」時還在視窗 40% 之下，
   * 交集框永遠是空的 → 高亮永遠是 0 顆。點錨點捲動看起來正常
   * （`scrollIntoView` 會自己找最近的捲動祖先），只有高亮悄悄死掉，
   * 這種「功能在、回饋消失」的故障畫面完全不會報錯。
   *
   * 所以改成量測：卡片往上找到第一個「垂直方向真的能捲」的祖先，
   * 它就是 root；上緣內縮量改成「錨點列底緣 − root 頂端」。
   * 桌面（文件捲動）找不到容器 → root 傳 null → 行為與原本完全相同。
   */
  function scrollParent(el) {
    var n = el ? el.parentNode : null;
    while (n && n.nodeType === 1 && n !== document.body && n !== document.documentElement) {
      var cs = window.getComputedStyle(n);
      var scrollable = /(auto|scroll)/.test(cs.overflowY || '');
      /* 必須同時確認「真的捲得動」：`overflow-x:auto` 的元素
         computed overflow-y 也會變成 auto（CSS 規範去耦的副作用），
         `.sub-tabs` 就是這種情況 —— 只看 computed 值會誤判成捲動容器。 */
      if (scrollable && n.scrollHeight > n.clientHeight + 1) return n;
      n = n.parentNode;
    }
    return null;
  }

  function syncAnchorActive(tabName) {
    var nav = $('subAnchors');
    if (!nav || nav.hidden) return;

    /*
     * 拆掉上一輪的 scroll 監聽。
     * 切換分頁／跨斷點時會重建，若不解除，舊的處理器仍綁在
     * 舊容器上繼續跑 —— 它引用的 btns 已經被 innerHTML 換掉，
     * 於是每捲一次就對一批不存在的節點做 classList 操作。
     * 不會報錯（節點還在記憶體裡），但會白白燒 CPU。
     */
    if (anchorScrollTarget && anchorScrollHandler) {
      try {
        anchorScrollTarget.removeEventListener('scroll', anchorScrollHandler);
      } catch (e) { /* 舊容器已移除也要能繼續 */ }
    }
    anchorScrollTarget = null;
    anchorScrollHandler = null;

    var btns = nav.querySelectorAll('.sub-anchor');
    if (!btns.length) return;

    if (typeof IntersectionObserver !== 'function') return; // 舊瀏覽器：不做高亮，但不報錯

    var byId = {};
    var i;
    for (i = 0; i < btns.length; i++) {
      byId[btns[i].getAttribute(ANCHOR_ATTR)] = btns[i];
    }

    var root = null;
    var topInset = 110;
    for (i = 0; i < btns.length; i++) {
      var probe = $(btns[i].getAttribute(ANCHOR_ATTR));
      if (!probe) continue;
      root = scrollParent(probe);
      if (root) {
        /*
         * ── 為什麼量「釘住的列」，而不是量錨點列（回饋 #27）────────
         * 原本是 nav.bottom − root.top。那在錨點列**自己釘住**時是對的
         * （它永遠貼在固定帶最下緣）。但錨點列改成 static 之後，
         * 它會隨內容捲走：
         *   · 捲到內容中段時 nav 早已在畫面外，nav.bottom 變成負值，
         *     topInset 幾乎為 0 → 高亮會在卡片「根本還沒進畫面」時就亮。
         *   · 這是一次性量測（切分頁當下），所以之後不會自動修正。
         * 改成量真正固定的那幾條列（頂欄／脈動／分頁），
         * 和 applyAnchorOffset() 用同一組候選元素，語意一致。
         * 手機（≤640px）錨點列與分頁列本來就不是 sticky，量到誰算誰。
         */
        topInset = Math.max(0, Math.round(stickyBandBottom(root))) + 8;
      }
      break;
    }

    /*
     * ── 為什麼不用 IntersectionObserver（回饋 #27 順帶修掉的真缺陷）──
     *
     * 原本用 IO + rootMargin '-181px 0px -40% 0px'，只有「卡片的 24px
     * 標題剛好落在視窗 181–588px 這條窄帶裡」才會觸發。實測結果：
     * 錨點高亮**一次都亮不起來**（改版前後都是 0 顆），因為：
     *
     *   · 卡片標題只有 24px 高，帶高 407px —— 看比例好像會中，
     *     但卡片之間有 120~600px 的間隔，捲動時整條帶常常「跳過」
     *     某一張卡的標題，那張就永遠不亮；
     *   · 使用者用滾輪／拖曳快速捲動時，捲動是跳躍的，更容易整段錯過；
     *   · 切換分頁時 IO 只回報當下那一批交集變化，之後不會補。
     *
     * 我實測時對照組（同參數另開一個 IO）命中次數是 0，而放寬成
     * rootMargin:'0px' 立刻命中 —— 證明不是「選擇器寫錯」而是
     * 「這條帶太窄，實務上收不到」。
     *
     * 改成幾何判定：**最後一張「標題頂端已超過固定帶底線」的卡片**
     * 就是使用者正在讀的那張。這個定義對任何捲動速度、任何卡片間隔
     * 都成立，而且不需要 observer 也能算 —— 反而少一個需要維護的物件。
     */
    var activeByGeom = function () {
      var band = stickyBandBottom(root) + 8;
      var best = -1;
      for (var k = 0; k < btns.length; k++) {
        var el2 = $(btns[k].getAttribute(ANCHOR_ATTR));
        if (!el2) continue;
        var topRel = el2.getBoundingClientRect().top - (root ? root.getBoundingClientRect().top : 0);
        if (topRel - band <= 4) best = k;   // 已滑過固定帶 → 候選
      }
      // 一張都還沒滑過時，亮第一張（避免「全部不亮」看起來像壞掉）
      if (best < 0) best = 0;
      for (var m = 0; m < btns.length; m++) btns[m].classList.remove('is-active');
      if (btns[best]) btns[best].classList.add('is-active');
    };

    /* 節流：scroll 事件很密集，幾何判定要讀 getBoundingClientRect，
       每個 frame 最多算一次。用 rAF 而不是 setTimeout，
       因為它會跟瀏覽器繪製同步，不會在捲動結束後才奱一下。 */
    var pending = false;
    var onScroll = function () {
      if (pending) return;
      pending = true;
      var run = function () { pending = false; activeByGeom(); };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 60);
    };

    anchorScrollTarget = root || window;
    anchorScrollHandler = onScroll;
    anchorScrollTarget.addEventListener('scroll', onScroll, { passive: true });
    activeByGeom();
  }

  function initSubAnchors() {
    var nav = $('subAnchors');
    if (!nav) return;
    nav.addEventListener('click', function (ev) {
      var btn = ev.target;
      while (btn && btn !== nav && !btn.getAttribute(ANCHOR_ATTR)) btn = btn.parentNode;
      if (!btn || btn === nav) return;
      var el = $(btn.getAttribute(ANCHOR_ATTR));
      if (!el) return;
      /* 點擊當下再算一次偏移：使用者可能剛轉過手機、或剛把視窗拉窄，
         而 --anchor-offset 是切換分頁時量的。多算一次的代價只有一次
         offsetHeight 讀取（不會 reflow 整個文件），比跳到被遮住的位置好。 */
      applyAnchorOffset(currentAnchorTab());
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    /* 視窗尺寸變動會改變 sticky 列的高度（分頁列在窄螢幕會換行），
       原本量好的偏移就失效了。重新量一次即可，不必重建錨點。
       高亮也要重建：跨越 1181px 時卡片會在 `#panel-tech` 與
       `#cockpitDock` 之間搬移，捲動容器整個換人做。 */
    window.addEventListener('resize', function () {
      applyAnchorOffset(currentAnchorTab());
      syncAnchorActive(currentAnchorTab());
    });
  }

  /* 由現有按鈕反推目前是哪個分頁，避免再存一份 state。
     錨點 id 的格式是 sec-{tab}-{i}，取第二段即可。 */
  function currentAnchorTab() {
    var btn = document.querySelector('#subAnchors .sub-anchor');
    if (!btn) return 'decision';
    var id = btn.getAttribute(ANCHOR_ATTR) || '';
    var m = /^sec-([a-z]+)-\d+$/.exec(id);
    return m ? m[1] : 'decision';
  }

  function activateTab(name, opts) {
    var o = opts || {};
    var target = SUB_TABS.indexOf(name) >= 0 ? name : 'decision';
    activeSubTab = target;

    var i;
    for (i = 0; i < SUB_TABS.length; i++) {
      var key = SUB_TABS[i];
      var btn = $('tab-' + key);
      var panel = $('panel-' + key);
      var on = key === target;
      if (btn) {
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
        // 只有選中的分頁可以用 Tab 鍵聚焦，其餘靠方向鍵
        btn.setAttribute('tabindex', on ? '0' : '-1');
      }
      // 注意：這裡一定要用 hidden 屬性，不能只切 class。
      // 面板內有 chart，若只設 display:none，Canvas 尺寸會算成 0，
      // 切回來時圖表會空白（既有 chart 重繪邏輯依賴可見寬度）。
      if (panel) panel.hidden = !on;
    }

    if (!o.silent) saveTab(target);

    /* 重建二級錨點列。必須在 hidden 切換**之後**做：
       anchorItems() 靠 offsetParent 過濾不可見的 <h2>，
       若先建再切，掃到的會是上一個面板的標題。
       requestAnimationFrame 是為了等 hidden 造成的 layout 生效。 */
    if (!o.noAnchors) {
      requestAnimationFrame(function () { buildAnchors(target); });
    }

    /* 技術頁藏了 Canvas 圖表。它若在隱藏狀態被繪製，寬高會是 0，
       切回來必須重畫一次。同理，新聞頁的雙欄高度也依賴實際版面。 */
    if (target === 'tech' && state.data) {
      // 等瀏覽器完成 layout 再畫，否則量到的寬度仍是 0
      requestAnimationFrame(function () {
        if (typeof drawChart === 'function') drawChart();
        layoutFibLabels();
      });
    }

    /* 第一次切到「新聞」才把先前登記的那檔載進來（D20261208-02）。
       放在 hidden 切換之後：面板已可見，載入中的佔位文字不會閃在
       隱藏容器裡；同檔只發一次，換股由 render 重置。 */
    if (target === 'news') loadPendingNews();

    return target;
  }

  function initSubTabs() {
    var bar = document.querySelector('.sub-tabs');
    if (!bar) return;

    bar.addEventListener('click', function (ev) {
      var btn = ev.target;
      while (btn && btn !== bar && !btn.getAttribute('data-tab')) btn = btn.parentNode;
      if (!btn || btn === bar) return;
      activateTab(btn.getAttribute('data-tab'));
    });

    bar.addEventListener('keydown', function (ev) {
      var idx = SUB_TABS.indexOf(
        (document.activeElement && document.activeElement.getAttribute('data-tab')) || ''
      );
      if (idx < 0) return;

      var next = -1;
      if (ev.key === 'ArrowRight' || ev.key === 'Right') next = (idx + 1) % SUB_TABS.length;
      else if (ev.key === 'ArrowLeft' || ev.key === 'Left') next = (idx - 1 + SUB_TABS.length) % SUB_TABS.length;
      else if (ev.key === 'Home') next = 0;
      else if (ev.key === 'End') next = SUB_TABS.length - 1;
      else return;

      ev.preventDefault();
      var name = activateTab(SUB_TABS[next]);
      var btn = $('tab-' + name);
      if (btn) btn.focus();
    });

    // 還原上次看的分頁；首次進來用「決策」
    activateTab(readSavedTab() || 'decision', { silent: true });
  }

  function init() {
    bindEvents();
    bindChartInteraction();
    bindNotify();
    bindConnectionState();
    setStatus('就緒');
    /* 圖層計數要在第一幀就正確。
       靜態 HTML 寫的是「4 項開啟」，但 state.overlays 實際有 5 顆
       （ma/levels/vp/fvg/trend = true）。兩者一旦不同，摺疊標題
       就在說謊——而它是使用者在展開前唯一的資訊來源。 */
    updateLayersCount();
    /* 啟動時檢查一次模式契約：新增圖層鍵卻忘了加進 MODES 時，
       這裡會直接說出是哪個鍵漏了。放在 init 而非每次 applyMode，
       因為漏寫是「程式碼問題」，修一次就好，不必每次切模式都檢查。 */
    assertModesComplete();

    /* 自訂工具組（回饋 #28／#35）。
       順序很重要：
         ① bindGroupEditor — 先把編輯器接上
         ② cgRender       — 再畫出模式列（會重建 innerHTML）
         ③ applyMode      — 最後套用預設那一組，讓 state.modeId 與
                            高亮一致
       若把 ②③ 顛倒，高亮會在 cgRender 之後被洗掉（cgRender 依
       state.modeId 畫 class，而 applyMode 才是設定它的人）。
       若把 ①放到最後，第一次點「自訂…」不會有反應。 */
    bindGroupEditor();
    cgRender();
    /* 預設套用「結構」——與 HTML 靜態版的行為一致（原本那顆帶 active）。
       若使用者把結構從清單移除了，退回清單第一組，不要留下
       「沒有任何一組高亮」的空狀態。 */
    (function initGroup() {
      var list = cgList();
      var want = list.filter(function (g) { return g.id === 'mode:structure'; })[0]
        || list[0];
      if (want) applyMode(want.id);
    }());

    registerServiceWorker();
    maybeShowIOSTip();
    initSubTabs();
    initSubAnchors();

    /* ── 迷你導覽條（v1.0.89）──────────────────────────────────
       回饋：使用者要「可以左右拖拉」的時間區間控制。

       方向是單向的：導覽條只回報「使用者把視窗拖到哪了」，
       寫回 state.view 之後由 drawChart／updateZoomUi 負責重繪。
       導覽條自己**不畫主圖**，主圖也**不直接改導覽條的內部狀態**
       （只透過 update() 推資料過去）—— 兩邊各自持有自己的
       繪製邏輯，避免拖曳時互相覆寫造成抖動。

       count 傳 null 代表「全部」，這與 state.view.count 的語意一致
       （app.js 內部一律用 count == null 表示未縮放）。 */
    if (window.SA && SA.chartNav) {
      SA.chartNav.init(function (start, count) {
        state.view = { start: start, count: count };
        drawChart();
        updateZoomUi();
      });
    }

    /**
     * 回測統計的取得。
     *
     * 為什麼在 init 就抓，而不是等 analyze 成功之後：
     *   它是**與個股無關**的全域統計（496 檔的彙總），跟查哪一檔沒有關係。
     *   放在 analyze 裡就等於每換一檔重抓一次，而結果永遠一樣。
     *
     * 為什麼不 await：
     *   這個區塊是附加資訊，不該擋住 K 線圖。抓回來後直接重繪一次即可；
     *   抓不到（404 / 網路失敗）就顯示「尚未產生回測報告」或整段隱藏。
     *   圖表本身在任何情況下都要正常可用——這是「不破壞既有功能」的底線。
     */
    loadTrendStats().then(function () { renderTrendStats(); });

    /**
     * 見頂信號的回測統計（另一支端點、另一個統計單位）。
     *
     * 為什麼要獨立一支而不是接在 trendStats 後面：
     *   趨勢信號的統計單位是「訊號」，問的是「這根 K 之後會不會漲」；
     *   見頂信號的統計單位是「波段高點」，問的是「這個箭頭對不對」。
     *   兩者的母體、真值、指標定義都不同，混在同一份報告裡只會互相解釋錯。
     *   端點分開，前端也分開渲染，任一邊缺檔都不影響另一邊。
     */
    loadPeakStats().then(function () { renderPeakStats(); });

    /**
     * 路由註冊（common.js 提供）。
     *
     * predict：K 線預測頁，不自動查詢（顯示歡迎區）
     * detail ：詳情頁，依 hash 帶入的代碼自動查詢並顯示返回列
     *
     * 兩者共用同一份結果區塊，差別只在「有沒有返回列」與是否自動查詢。
     */
    SA.onRoute({
      onPredict: function () {
        /*
         * 首頁的指數 K 線圖跟著路由顯示／隱藏。
         *
         * 為什麼放在 handler 裡而不是純 CSS：
         *   #homeKline 在 index.html 是 hidden 的空容器，內容由
         *   index-kline.js 動態注入。若只靠 CSS 控制顯示，
         *   圖表資料會在詳情頁也被抓一次（使用者此時根本不看），
         *   而且從詳情頁返回時無法判斷「要不要重繪」。
         *
         * 為什麼要判斷存在：
         *   這個檔案（app.js）比 index-kline.js 先載入時的順序
         *   一旦被改動，SA.homeKline 就不存在。此時圖表消失、
         *   console 完全乾淨——先判斷可以讓其他區塊照常運作。
         */
        if (SA.homeKline && typeof SA.homeKline.show === 'function') {
          SA.homeKline.show();
        }
        $('detailBar').hidden = true;
        document.body.classList.remove('detail-mode');
        /*
         * 離開詳情模式時把研究按鈕明確關掉。
         *
         * 這一行在 currentDetailSymbol() 改成「hash 優先、且要求
         * detail-mode 成立才看 state.data」之後，其實已經是多餘的：
         * detail-mode 剛被移除、hash 也已經是 #/predict，
         * 函式會回空字串。留著是因為它是一條零成本的保險——
         * 只要有人日後把 detailBar 的隱藏與 detail-mode 的移除
         * 拆開（例如延遲移除 class 做轉場動畫），這裡就會立刻
         * 從「多餘」變成「必要」，而且那時沒有它就會出現
         * 「回到查詢頁，右上角還掛著一顆研究按鈕」。
         * 註解寫明它是保險而不是必要，免得下一個人以為可以
         * 順手刪掉、或以為它承擔著某個必要職責。
         */
        if ($('detailResearch')) $('detailResearch').hidden = true;
        // 從詳情頁返回時保留已載入的結果，不清空（使用者會期待畫面還在）
        setStatus(state.data ? '已更新' : '就緒', state.data ? 'ok' : null);
        // 財報卡跟著結果區塊一起顯示／隱藏，避免殘留上一檔的財報
        if (window.StockFin && !state.data) window.StockFin.clear();
      },
      onDetail: function (symbol) {
        /*
         * 詳情頁把首頁的指數圖收起來，但**不銷毀**。
         *
         * 理由：使用者點進來是要看「這一檔」，上方掛一張 NQ 走勢
         * 只會把個股圖往下擠。但從詳情頁按返回時，圖應該還在原處、
         * 停在原來的標的與區間 —— 所以 hide 只切 hidden，
         * 狀態與 canvas 都留著，show 時重繪一次即可。
         */
        if (SA.homeKline && typeof SA.homeKline.hide === 'function') {
          SA.homeKline.hide();
        }
        $('detailBar').hidden = false;
        document.body.classList.add('detail-mode');
        if (!symbol) {
          SA.navigate('#/predict');
          return;
        }
        // 麵包屑要說清楚「現在在看哪一檔」，否則從選股結果點進來後
        // 使用者無從確認自己點的是不是那一列。
        var crumb = $('detailCrumb');
        if (crumb) crumb.textContent = detailCrumbText(symbol);
        // 進入詳情模式 ⇒ 有明確標的，研究按鈕可以出現
        syncDetailResearchBtn();
        /*
         * 已經在看同一檔就不重複查詢（例如從選股頁點進來後再按上一頁）。
         *
         * ⚠ 這裡原本比對 `state.data.meta.symbol`，那是錯的來源。
         * state.data 只有在請求**回來之後**才會變，所以在快速切換標的時
         * 它一直是舊的（初始載入的 AAPL）。使用者連點 MSFT→NVDA→TSLA→META→AAPL，
         * 前四檔各發一次請求，第五檔卻因為「state.data 是 AAPL」而被
         * 判定成「已經在看 AAPL 了」直接 return —— 結果沒發請求，
         * 畫面停在 META 的分析上，而網址是 #/detail/AAPL。
         * 這是比競態更糟的一種：不是資料被蓋掉，是**請求根本沒發生**。
         *
         * 改用 activeSymbol（使用者最後指定的目標），它問的是
         * 「我們是不是已經在處理這一檔」，而不是「畫面目前顯示什麼」。
         */
        if (activeSymbol && activeSymbol === String(symbol).toUpperCase()) {
          return;
        }
        $('symbolInput').value = symbol;
        $('clearBtn').hidden = false;
        analyze(symbol);
      },
    });

    // 支援 ?symbol= 直接查詢（分享連結 / Power BI 連結）。
    // 這是既有契約：帶 symbol 進來就自動查，且視為詳情模式。
    var params = new URLSearchParams(location.search);
    var sym = params.get('symbol');
    if (sym) {
      $('symbolInput').value = sym;
      $('clearBtn').hidden = false;
      /*
       * 這條路徑不經過 router，所以詳情模式的所有 UI 狀態都要自己補。
       * 包括把首頁的指數圖收起來 —— 少了這行，用 ?symbol= 分享連結
       * 進來的人會看到「大盤圖 + 個股詳情」疊在同一頁，
       * 而這正是這條路徑最常見的用途（從 Power BI 或訊息點進來）。
       */
      if (SA.homeKline && typeof SA.homeKline.hide === 'function') {
        SA.homeKline.hide();
      }
      $('detailBar').hidden = false;
      document.body.classList.add('detail-mode');
      var crumb0 = $('detailCrumb');
      if (crumb0) crumb0.textContent = detailCrumbText(sym);
      syncDetailResearchBtn();
      // 先手動切到 detail 路由，再由 router 觸發查詢（避免重複請求）
      if (!/^#\/(?:detail|stock)\//.test(location.hash)) {
        location.replace('#/detail/' + encodeURIComponent(sym));
      }
      analyze(sym);
    } else {
      SA.startRouter();
    }

    /**
     * 冷啟動預設標的（TREND_CFG.symbol）。
     *
     * 條件寫得比較窄，刻意的：
     *   · 只有「完全沒有標的」才介入——?symbol= 已處理、#/detail/ 由路由處理，
     *     這裡再補一刀會變成重複請求（同一檔打兩次 /api/analyze）。
     *   · 使用者已經有 state.data 時不介入。
     *
     * 預設值是 ''，所以這段在出廠狀態下是死碼——不會改變任何既有行為。
     */
    if (!sym && TREND_CFG.symbol && !state.data && !/^#\/detail\//.test(location.hash)) {
      $('symbolInput').value = TREND_CFG.symbol;
      if ($('clearBtn')) $('clearBtn').hidden = false;
      analyze(TREND_CFG.symbol);
    }

    /**
     * 冷啟動預設時間區間（TREND_CFG.range）。
     *
     * 放在 analyze 之後不成立的——analyze 是非同步的，這裡呼叫 applyRange
     * 會因為 state.data 還是 null 而直接 return。
     * 所以改為「等第一份資料到位再套用」，且只套一次（rangeApplied 旗標）。
     * 預設 '1y' 與既有行為完全一致：applyRange('1y') 就是「用 250 根不動」。
     */
    if (TREND_CFG.range && TREND_CFG.range !== '1y') {
      var rangeApplied = false;
      var watchRange = setInterval(function () {
        if (rangeApplied) { clearInterval(watchRange); return; }
        if (!state.data) return;
        rangeApplied = true;
        clearInterval(watchRange);
        setRangeActive(TREND_CFG.range);
        applyRange(TREND_CFG.range);
      }, 300);
      // 60 秒後放棄：避免使用者一直不查任何標的時，這個 timer 永遠活著
      setTimeout(function () { clearInterval(watchRange); }, 60000);
    }

    if (sym) SA.startRouter();

    /*
     * ══════════════════════════════════════════════════════════
     *  開頁喚醒（Render 冷啟動）
     * ══════════════════════════════════════════════════════════
     *
     * 原本這裡只是一行 `api('/api/health')`：成功就綠燈、失敗就紅燈。
     * 問題是它在冷啟動時要等 25 秒才會變紅，而那 25 秒裡
     * 使用者看到的是「就緒」的綠燈——一個正在說謊的狀態燈。
     *
     * 現在交給 wake.js：
     *   · 立刻發 health，順便叫醒實例
     *   · 2 秒沒回應 → 琥珀燈 + 「正在喚醒（約 20–30 秒）」
     *   · 醒來 → 綠燈
     *   · 60 秒還沒醒 → 紅燈並說明可能是服務異常
     *
     * 這裡也順便把 swr 的統計印出來（僅在 console），
     * 方便排查「快取有沒有在運作」——沒有這個，快取失效時
     * 只能靠使用者回報「好像變慢了」。
     */
    if (window.SA && SA.wake) {
      SA.wake.start();
    } else {
      /* wake.js 沒載入（理論上不該發生）時退回舊行為，
         至少不要讓狀態燈永遠停在「就緒」。 */
      api('/api/health').then(function () { setStatus('就緒', 'ok'); })
        .catch(function () { setStatus('服務未連線', 'err'); });
    }
    if (window.SA && SA.swr && SA.swr.available) {
      var st = SA.swr.stats();
      if (st.count) {
        console.info('[swr] 本地快取 ' + st.count + ' / ' + st.max + ' 筆，'
          + Math.round(st.bytes / 1024) + ' KB');
      }
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
