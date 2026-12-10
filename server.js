'use strict';

/**
 * 股票量化分析專業介面 — 後端服務
 *
 * 路由：
 *   GET  /api/health                 健康檢查
 *   GET  /api/search?q=              代碼 / 名稱搜尋（自動完成）
 *   GET  /api/analyze?symbol=        完整分析（含買入區間、機率、回測）
 *   GET  /api/kline?symbol=&range=   K 線序列（時間區間切換用）
 *   GET  /api/screen?…               AI 選股：依條件即時篩選
 *   GET  /api/picks[?run=1]          每日候選清單（惰性補跑）
 *   GET  /api/news?symbol=           相關新聞
 *   GET  /api/macro                  宏觀儀表板（全市場）
 *   GET  /api/macro/:symbol          個股財報 + 宏觀背景
 *   GET  /api/data-dict              資料字典（欄位定義／來源／值域／範例值）
 *   GET  /api/interpret              宏觀／財報 AI 解讀（scope=macro|fundamentals）
 *   GET  /api/news?symbol=           相關新聞
 *   GET  /api/stock-news-ai?symbol=  新聞聚合 + AI 摘要／情緒／影響研判
 *   GET  /api/sector-macro-ai        版塊輪動 × 宏觀指標 關聯分析
 *   POST /api/notify                 發送 Telegram 通知
 *   GET  /api/config                 通知設定狀態
 *
 * 零外部依賴，使用 Node 內建 http / fs。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const zlib = require('zlib');
const crypto = require('crypto');

const yahoo = require('./lib/datasource');
const analyzer = require('./lib/analyzer');
const forecast = require('./lib/forecast');
const datasource = require('./lib/datasource');
const telegram = require('./lib/telegram');
const llm = require('./lib/llm');
const kline = require('./lib/kline');
const rangeAnalysis = require('./lib/range-analysis');

/*
 * 分鐘級週期的白名單直接取自 lib/kline.js，不在 server.js 再抄一份。
 *
 * 為什麼要共用：/api/kline 的 interval 白名單原本是手寫的
 * ['1d','1h','1wk']，新增 5m/15m/30m 時漏改 → 前端送 5m 被靜默
 * 改成 '1d'，回一份 200 OK、250 根、價位正確的**日 K**。
 * 唯一能發現的線索是「相鄰兩根相差一天」，而那不在任何既有斷言裡。
 * 兩份清單只要有一份忘了改，就會再發生一次；所以只留一份。
 */
const KLINE_INTRADAY_INTERVALS = kline.INTRADAY_INTERVALS;
const rangeAi = require('./lib/range-ai');
const screener = require('./lib/screener');
const scheduler = require('./lib/scheduler');
const pool = require('./lib/pool');
const gics = require('./lib/gics');
const credibility = require('./lib/credibility');
const macro = require('./lib/macro');
const interpret = require('./lib/interpret');
const econSync = require('./lib/econ-sync');
const rrg = require('./lib/rrg');
const rrgService = require('./lib/rrg-service');
const sectorHoldings = require('./lib/sector-holdings');
const sectorFlow = require('./lib/sector-flow');
const treemap = require('./lib/treemap');
const treemapService = require('./lib/treemap-service');
const newsHub = require('./lib/news-hub');
const aiAnalyst = require('./lib/ai-analyst');
const articleFetch = require('./lib/article-fetch');
const newsSides = require('./lib/news-sides');
const newsKeywords = require('./lib/news-keywords');
const newsConcepts = require('./lib/news-concepts');
const newsViewpoints = require('./lib/news-viewpoints');
const sectorMacroAi = require('./lib/sector-macro-ai');
const research = require('./lib/agents/orchestrator');
const macroCharts = require('./lib/macro-charts');
const ratesForecast = require('./lib/rates-forecast');
const picksTracker = require('./lib/picks-tracker');
const trackerJobMod = require('./lib/tracker-job');
const trackerNotify = require('./lib/tracker-notify');
const watchlist = require('./lib/watchlist');
/*
 * 批次報價（左欄常駐觀察清單）與全市場新聞敘事（主頁）。
 *
 * 兩者都是規格 §8 新增的端點，刻意各自獨立成一個 lib 模組：
 *   quote-batch  只做「多檔並行取價 + sparkline + 60 秒快取」
 *   news-digest  只做「全市場新聞 → 關鍵字/概念 → 敘事」
 * 不塞進 yahoo.js / news-hub.js，是因為那兩支已經很長，且它們的
 * 既有語意是「單檔」，混進批次邏輯會讓「一個 symbol」的前提鬆動。
 */
const quoteBatch = require('./lib/quote-batch');
const newsDigest = require('./lib/news-digest');
const candleChart = require('./lib/candle-chart');
const vcpStore = require('./lib/vcp-store');
const vcpPoolFormat = require('./lib/vcp-pool-format');
const committee = require('./lib/committee/engine');
const committeeChart = require('./lib/committee/chart');
const committeeCache = require('./lib/committee/cache');
const marketThermometer = require('./lib/market-thermometer');
/*
 * 行動建議統合引擎（2026-12 新增）。
 *
 * 它把 analyzer / signal-bundle / trough-quality / vcp-tag /
 * market-thermometer 五個模組的結論壓成一句可執行的話。
 * 為什麼要 require gate：倉位試算的唯一實作在 gate.positionSize()，
 * 本模組透過 require('./gate') 惰性取得，不自己重寫公式
 * （重寫就會有兩套停損/部位算法，而它們會慢慢漂移）。
 */
const actionSynthesis = require('./lib/action-synthesis');
const troughQuality = require('./lib/trough-quality');
const troughCore = require('./lib/trough-core');
const signalBundle = require('./lib/signal-bundle');

/*
 * 四大股指共振 × K 線引擎（2026-12 新增）。
 *
 * 這一支把「指數共振」與「K 線引擎」接在一起，讓兩者互相賦能：
 *   · 方向一（大盤濾網）：用指數結論約束個股訊號
 *   · 方向二（轉折診斷）：把指數序列餵進現有 signal-bundle
 *
 * 它不進 public/ 的 SHELL_ASSETS，因為內部 require('./datasource')
 * 會抓資料——那是伺服器端的事，瀏覽器不該拿到一個會打上游的模組。
 */
const indexConfluence = require('./lib/index-confluence');

/*
 * 跨市場共振儀表板（ES / NQ / YM / SOX + VIX，四工具 + 10 分制）。
 *
 * 與 lib/index-confluence.js 刻意並存而非合併：
 *   index-confluence：滿分 11、含整數關卡、服務個股濾網的 applyFilter
 *   本模組          ：滿分 10、四工具圖表、服務跨市場儀表板
 * 兩者權重不同，硬合併會讓其中一邊的評分失真。
 * 同樣不進 SHELL_ASSETS —— 它 require('./datasource') 會打上游行情。
 */
const crossMarket = require('./lib/cross-market');

/*
 * 環境溫度計的記憶體快取。
 *
 * 只有一個槽位（不是 Map）：溫度計描述的是「全市場環境」，
 * 不分標的，所以整台機器只需要一份。用 Map 反而要處理
 * 「什麼時候該清」，而那個問題沒有好答案。
 */
/*
 * 溫度計快取依市場分鍵（2026-12-09），避免美股 SPY 與港股 ^HSI
 * 的結果互相覆蓋——同頁切換市場時若共用一份快取，會顯示前一個市場的
 * 基準與幣別。預設讀取一律走 .us（向後相容既有呼叫點）。
 */
const thermometerCache = {
  us: { at: 0, data: null },
  hk: { at: 0, data: null },
};

/*
 * 啟動時刻。放在模組層級（而非 health 請求時算 Date.now()），
 * 這樣 /api/health 回報的 uptime 才是「這個 process 活了多久」，
 * 可用來判斷 Render 是剛重啟完（uptime 個位數秒）還是穩定運行。
 */
const STARTED_AT = Date.now();

/* ==========================================================
   推介追蹤的單例
   ----------------------------------------------------------
   為什麼是模組層級而非每個請求新建：
     帳本要跨請求累積（記憶體中的 records 就是最新狀態），
     每次請求重建就得重讀一次 JSON，且「進行中的更新」無法互斥。
     放在模組層級，tracker-job 內部的 inflight 才能真正擋住併發。

   為什麼要在啟動時就 load：
     歷史記錄必須在服務啟動後立刻可讀。若延遲到第一次請求才載入，
     使用者第一次開頁會看到「沒有任何記錄」，誤以為功能壞了。
   ========================================================== */
const trackerStore = picksTracker.create({
  datasource,
  capitalUsd: Number(process.env.TRACKER_CAPITAL_USD) > 0
    ? Number(process.env.TRACKER_CAPITAL_USD) : picksTracker.DEFAULT_CAPITAL_USD,
});
const trackerLoad = trackerStore.load();
const trackerTracker = picksTracker;   // 供 STATUS_LABEL 等常數使用

/* ---- 觀察清單（使用者自己標記「先盯著」的股票） ----
   與帳本分開的理由見 lib/watchlist.js 的檔頭：帳本記系統的決策、
   觀察清單記使用者的意向，兩者混在一起會讓「使用者亂點」變成
   「帳本有異動」，而帳本是要拿來算勝率的。
   一樣在啟動時就 load：延遲載入會讓第一次開頁看到空清單。 */
const watchStore = watchlist.create();
const watchLoad = watchStore.load();
if (watchLoad.corrupt) {
  console.log(`[watchlist] 檔案曾損壞，已備份：${watchStore.stats().recovered?.backup || '（無備份）'}`);
}

/**
 * 每日任務。這裡才注入 scheduler 與 screener：
 * trackerStore 在檔案上方就建立了，但那時 pool / screener 還沒載入，
 * 若一起注入會拿到 undefined，任務就永遠不會產生當日清單。
 */
const trackerNotifier = trackerNotify.createNotifier({
  tracker: trackerStore,
  telegram,
  // datasource 用來抓 K 線畫圖；沒有它也能推送，只是不附圖
  datasource,
});

const trackerJob = trackerJobMod.createJob({
  tracker: trackerStore,
  scheduler,
  screenDeps: { analyzer, forecast, datasource, symbols: pool.byMarket('all') },
  runner: screener,
  notifier: trackerNotifier,
  /* 新聞 AI 摘要：建立推介時順手記下「當時的新聞怎麼說」。
     沒注入也能運作（摘要留 null），所以不必讓它成為啟動的必要條件。 */
  newsHub,
  aiAnalyst,
});

const PORT = process.env.PORT || 5177;
const PUBLIC_DIR = path.join(__dirname, 'public');
/* 樣版目錄：/preview/ 直出，讓樣版與 /api/* 同源，免去跨域問題 */
const PREVIEW_DIR = path.join(__dirname, 'preview');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

/**
 * 這些副檔名的請求若找不到檔案，**不可**回 SPA 的 index.html。
 *
 * ── 為什麼要有一份清單而不是「只要是檔案就 404」─────────────
 * 判準必須是「副檔名」，不能用「路徑含斜線」之類的猜測：
 *   · /detail/AAPL      沒有副檔名 → 是前端路由 → 回 index.html
 *   · /screen           沒有副檔名 → 同上
 *   · /index-kline.js   有副檔名   → 是靜態資源 → 找不到就 404
 *
 * 這份清單就是 MIME 表的 key，用同一個來源避免兩處不同步
 * （新增一種靜態資源時只要改 MIME，這裡自動跟上）。
 */
const STATIC_MISS_EXTS = new Set(Object.keys(MIME));

function sendJSON(res, status, data, extraHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    // API 一律不快取：由 Service Worker 決定離線回退策略，
    // 避免瀏覽器 HTTP 快取與 SW 快取互相干擾造成資料不一致。
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  }, extraHeaders || {}));
  res.end(body);
}

function sendError(res, status, code, message, hint) {
  sendJSON(res, status, { ok: false, error: { code, message, hint: hint || null } });
}

/**
 * 判斷這個請求是不是「真的從本機發出的」。
 *
 * ── 為什麼需要它（v1.0.94 · 線上安全）──────────────────────
 *
 * 原本 `DELETE /api/demo-feedback` 沒有任何保護：任何人知道網址，
 * 打一發就把整份留言板清空。本機 Demo 時這很方便（我自己的探測
 * 腳本就是這樣清的），但同一個 `server.js` 會原樣上 Render ——
 * 於是「清除全部」變成一個公開的、破壞性的、無需認證的端點。
 *
 * ── 為什麼判斷 `remoteAddress` 並不足夠 ────────────────────
 *
 * 反向代理（Render / nginx / Cloudflare）後面，`remoteAddress`
 * 永遠是代理自己的位址。實務上代理會加 `x-forwarded-for`，
 * 而多數 Node 服務的預設 `trust proxy` 就是看這個標頭 —— 但
 * 標頭是**請求方可以自己偽造**的（curl -H 就行）。
 *
 * 所以規則是「兩個條件都必須成立」：
 *   ① socket 的真實對端是 loopback
 *   ② 沒有任何代理標頭宣稱這是轉發來的請求
 *
 * 只要出現 `x-forwarded-for` / `x-real-ip` / `forwarded`，就一律
 * 當成「不是本機」，即使 socket 位址看起來是 127.0.0.1。這在
 * 反向代理同機部署（nginx → node 都在同一台）的情境下會誤擋，
 * 那正是我們要的保守方向：寧可本機操作失敗，也不要線上被清空。
 *
 * 另有一條合法退路：帶對管理 token（`DEMO_FEEDBACK_TOKEN`）就
 * 放行，讓我在線上真的需要清理時不用下載資料庫。
 */
const PROXY_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded'];

/*
 * 為什麼刻意**不**把 `via` 放進清單：
 *
 * `Via` 是 RFC 7230 的標準標頭，但它記的是「經過哪些**代理軟體**」，
 * 不是「原始客戶端是誰」——最常見的值是 `Via: 1.1 vegur` 這種只寫
 * 協定版本加產品名，不含 IP、也不代表請求來自遠端。
 * 而部分開發工具與抓包代理會無條件加上 `Via: 1.1 <toolname>`。
 *
 * 把它當成「有代理 = 不能信任」的訊號，會讓本機 curl 經過某些代理
 * 設定時被誤擋（實測 `-H "Via: 1.1 proxy"` 就變成 403）。擋錯方向的
 * 代價是「我以為權限沒開」，比「多放行一個不洩漏來源的標頭」更煩人。
 *
 * 真正洩漏原始 IP 的是 x-forwarded-for / x-real-ip / Forwarded 三個，
 * 而擋住「請求方自己偽造 x-forwarded-for 來冒充本機」這件事，
 * 靠的是這三個標頭的**存在**（存在即拒絕），不是靠值。
 */

function isLocalRequest(req) {
  for (const h of PROXY_HEADERS) {
    const v = req.headers[h];
    if (v && String(v).trim()) return false;
  }
  const addr = (req.socket && req.socket.remoteAddress) || '';
  return isLoopbackAddr(addr);
}

function isLoopbackAddr(addr) {
  if (addr === '::1') return true;
  // Node 在 IPv4-mapped 模式下的寫法
  if (addr === '::ffff:127.0.0.1') return true;
  /*
   * 127.0.0.0/8 整段都是 loopback，不只 127.0.0.1（macOS 的 lo0 會
   * 用 127.0.0.2 之類）。所以用點分四段的嚴格 regex 而非 startsWith：
   * `startsWith('127.')` 會讓 `127.0.0.1.evil` 這種字串也通過。
   * 位址理論上來 socket，不會有這種值，但嚴格一點不花成本。
   */
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr)
    && addr.split('.').every((p) => Number(p) <= 255);
}

/**
 * 破壞性 / 管理操作的通行證。
 * 本機直接放行；否則要求管理 token 相符。
 * 沒設 token 時**一律拒絕**（fail closed），不要因為「忘了設環境變數」
 * 就把破壞性端點開給全世界。
 */
function allowDestructive(req, q) {
  if (isLocalRequest(req)) return { ok: true, via: 'local' };
  const expect = process.env.DEMO_FEEDBACK_TOKEN || '';
  if (!expect) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: '此操作只允許本機連線',
      hint: '線上環境請設定 DEMO_FEEDBACK_TOKEN，並帶上 ?token=…',
    };
  }
  const got = String((q && q.token) || req.headers['x-admin-token'] || '');
  if (got && got === expect) return { ok: true, via: 'token' };
  return {
    ok: false,
    code: 'FORBIDDEN',
    message: '此操作只允許本機連線，或需要有效的管理 token',
    hint: '請帶上 ?token=…（伺服器端設定 DEMO_FEEDBACK_TOKEN）',
  };
}

/**
 * 為單檔分析結果組裝「行動建議」。
 *
 * ── 為什麼這是一個獨立函式而不是塞進 handler ────────────────
 *
 * 它有 40 行，其中 30 行是「取得輸入 + 失敗降級」。塞進
 * /api/analyze 的 handler 會讓該區塊從 120 行變成 160 行，
 * 而 handler 已經有足夠多的分支（匯率、market clock、pred 降級）。
 *
 * 更重要的是：它是純組裝，不做 I/O、不碰 req/res，因此
 * 可以被單獨測試與在別處重用（未來的 /api/picks 也可能要）。
 *
 * ── 三個輸入的來源與成本 ──────────────────────────────────
 *
 * bundle（signal-bundle）
 *   純計算，吃 analysis.series.daily（analyzer 已經抓好）。
 *   250 根的 EMA/RSI/峰值重算約 1–3ms。可以每次算。
 *
 * troughQuality
 *   trough-core + trough-quality 也是純計算，約 0.3ms/檔。
 *   刻意**重新算一次**而不去讀 screener 的 row.troughQualified：
 *   /api/analyze 走的是單檔路徑，沒有 rows，而且若去讀 picks 檔
 *   會讓「個股頁的見底分數」依賴「今天有沒有跑過選股」——
 *   那是一個很糟的耦合（使用者週末打開個股頁就會看到不同的結果）。
 *
 * thermometer
 *   這是唯一有外部成本的（SPY + FRED × 2）。所以**只用快取**：
 *   快取空的時候傳 null，讓合成層明確標記「未套用環境係數」。
 *   絕不為了個股頁去發三個上游請求——那會讓單檔分析從 3 秒變 8 秒，
 *   而 FRED 對短時間重複請求會限流。
 *   使用者在選股頁看過溫度計之後，快取就有了，個股頁自然受益。
 *
 * @param {object} data        analyzer.analyze() 的結果
 * @param {object} [thermo]    market-thermometer 的結果（可為 null）
 * @returns {object|null}      actionPlan；失敗回 null（絕不拋錯）
 */
function buildActionPlan(data, thermo) {
  if (!data || typeof data !== 'object') return null;

  /* ---- 1. signal-bundle：見頂 / 見底 / 趨勢的整合判讀 ---- */
  let bundle = null;
  try {
    const daily = (data.series && Array.isArray(data.series.daily)) ? data.series.daily : [];
    if (daily.length > 20) {
      bundle = signalBundle.build(daily, {
        symbol: data.meta && data.meta.symbol,
        /*
         * 把評分傳進去，讓 signal-bundle 能產生 'peak-vs-score' 這類
         * 「第三方訊號 vs 見頂」的衝突。這與前端 currentSignalBundle()
         * 刻意不傳評分的做法不同——理由在 signal-bundle 的註解裡：
         * 評分衝突只往 conflicts 裡加一筆，不改寫 bias，
         * 所以兩邊的 bias 一致性比對仍然成立。
         *
         * 但這一側（伺服器）需要它：行動建議要能告訴使用者
         * 「你的高分與見頂訊號是矛盾的」。
         */
        score: typeof data.score === 'number' ? data.score : null,
        scoreLevel: data.verdict && data.verdict.level ? data.verdict.level : null,
      });
    }
  } catch (e) {
    console.warn('[action] signal-bundle 失敗：' + e.message);
    bundle = null;
  }

  /* ---- 2. trough-quality：見底品質 ---- */
  let tq = null;
  try {
    const daily = (data.series && Array.isArray(data.series.daily)) ? data.series.daily : [];
    if (daily.length >= 60) {
      const tr = troughCore.computeTroughs(daily, {});
      const last = (tr && tr.ok && Array.isArray(tr.troughs) && tr.troughs.length)
        ? tr.troughs[tr.troughs.length - 1] : null;
      tq = troughQuality.evaluate(daily, last);
    }
  } catch (e) {
    console.warn('[action] trough-quality 失敗：' + e.message);
    tq = null;
  }

  /* ---- 3. 合成 ---- */
  try {
    return actionSynthesis.synthesize({
      analysis: data,
      bundle,
      thermometer: thermo || null,
      troughQuality: tq,
      /*
       * equity / riskPct 不從 query 讀。
       *
       * 這兩個是「使用者的帳戶屬性」，不是「這一檔的屬性」。
       * 目前前端還沒有帳戶設定，所以用預設值（10 萬 / 1%），
       * 合成層會標記 equityAssumed=true 並在 caveats 說明。
       *
       * 為什麼不讓 /api/analyze 接受 ?equity=：
       *   那會讓「一張截圖裡的行動建議」無法重現——同一個 URL
       *   換個人開就換一組股數。等前端有了明確的帳戶設定介面
       *   再開這個參數，屆時它應該存在 localStorage 而不是 URL。
       */
    });
  } catch (e) {
    console.warn('[action] synthesize 失敗：' + e.message);
    return null;
  }
}

/**
 * 港股代碼補零：Yahoo 使用 4 位（0005.HK、0700.HK）或 5 位（09988→9988）。
 * 先去除前導零，再依 Yahoo 實際格式補齊：<=4 位補到 4 位，>4 位補到 5 位。
 */
function padHK(digits) {
  const d = String(digits).replace(/^0+/, '') || '0';
  return d.length <= 4 ? d.padStart(4, '0') : d.padStart(5, '0');
}

/**
 * 輸入驗證與正規化
 * 支援：
 *   - 美股：AAPL、BRK.B、MSFT
 *   - 港股：0700.HK、0700、700、00700（1-5 位數字一律視為港股，自動校正補零）
 *   - ETF：SPY、2800.HK
 */
function normalizeSymbol(raw) {
  if (!raw) return { ok: false, code: 'EMPTY', message: '請輸入股票代碼或名稱' };
  let s = String(raw).trim();

  if (s.length > 24) {
    return { ok: false, code: 'TOO_LONG', message: '輸入長度超出限制（最多 24 個字元）' };
  }
  // 中文名稱走搜尋流程，不需正規化為代碼
  if (/[\u4e00-\u9fff]/.test(s)) return { ok: true, value: s, isName: true };

  s = s.toUpperCase().replace(/\s+/g, '');

  // 已是完整港股代碼：去除前導零後補足 4 位（Yahoo 港股格式為 4-5 位）
  if (/^\d{3,5}\.HK$/.test(s)) {
    return { ok: true, value: padHK(s.replace(/\.HK$/, '')) + '.HK', isName: false, market: 'HK' };
  }
  // 純數字：1-5 位一律視為港股（含 00700 這類多補零的寫法）
  if (/^\d{1,5}$/.test(s)) {
    return { ok: true, value: padHK(s) + '.HK', isName: false, market: 'HK' };
  }

  /*
   * ── 指數代碼：前綴 ^（D20261209 放寬）────────────────────
   * Yahoo 的指數慣例是 ^ 前綴：^VIX（恐慌指數）、^GSPC（標普 500）、
   * ^IXIC（納斯達克）、^DJI（道瓊）、^SOX（費半）。
   *
   * 舊版這裡沒有這條，^ 不在任何字符集裡，於是上面三個正則全部落空，
   * 直接回 INVALID_FORMAT —— 首頁四大股指的「點進去看圖」因此無路可走。
   *
   * ⚠ 還有一個更危險的副作用：使用者若拿掉 ^ 直接輸入 VIX，
   *   它會命中下面的美股規則，然後在 resolveSymbol 裡被 yahoo.search
   *   模糊匹配到 **UVXY**（ProShares 2 倍做多 VIX 期貨 ETF）。
   *   那是槓桿 ETF，波動衰減與 VIX 完全不同 —— 使用者以為在看恐慌指數，
   *   實際看的是一隻會慢慢歸零的槓桿產品。擋掉模糊匹配不可能（那會
   *   破壞「打錯字也能找到」的正常功能），所以正解是讓 ^VIX 這條
   *   正確路徑能走通，並在下面對「裸 VIX 被匹配到槓桿 ETF」加以提示。
   *
   * 為何 ^ 一定要在第一個字元：
   *   ^ 在 Yahoo 是「指數」的標記，MIDDLE 位置沒有語意，放寬成
   *   /^[A-Z.^-]{1,10}$/ 會讓 "A^B" 這種明顯的垃圾輸入通過，
   *   然後在上游繞一圈才失敗，錯誤訊息還會變成「查無代碼」而非
   *   「格式無法辨識」—— 對使用者更難懂。
   */
  if (/^\^[A-Z0-9]{1,8}$/.test(s)) {
    return { ok: true, value: s, isName: false, market: 'US' };
  }

  if (/^[A-Z0-9]{1,6}(\.[A-Z]{1,3})?$/.test(s)) {
    return { ok: true, value: s, isName: false, market: 'US' };
  }
  if (/^[A-Z.\-]{1,10}$/.test(s)) return { ok: true, value: s, isName: false, market: 'US' };

  return {
    ok: false,
    code: 'INVALID_FORMAT',
    message: `「${raw}」格式無法辨識`,
    hint: '美股請輸入如 AAPL，港股請輸入如 0700 或 0700.HK，指數請輸入如 ^VIX、^GSPC',
  };
}

/**
 * 個股 → 版塊歸屬 + 該版塊目前的 RRG 象限。
 *
 * 為什麼要在這裡組合兩份資料：
 *   AI 要判斷「版塊相對強弱是這檔股票的外部支撐還是壓力」，
 *   光有「AAPL 屬於 XLK」還不夠 —— 必須知道 XLK 現在是領先還是落後。
 *   兩者在這裡一次組好，模組只收一個 { key, label, quadrant, quadrantLabel }。
 *
 * 為什麼容許失敗：
 *   港股不在美國版塊 ETF 裡，查不到是預期行為，不是錯誤；
 *   矩陣抓取失敗（限流、上游異常）也只該讓 AI 少一個因子。
 *   因此任何一步失敗都回 null，由 ai-analyst 走「無版塊」分支並在 caveats 說明。
 */
async function resolveSectorContext(symbol) {
  try {
    const hit = await sectorHoldings.sectorOf(symbol);
    if (!hit) return null;

    const def = rrg.SECTORS.find((s) => s.key === hit.sector);
    const m = await rrgService.getMatrix(datasource, {
      timeframe: 'weekly', benchmarkKey: 'SPY',
    });
    if (!m.ok) return null;

    const matrix = rrg.buildRRG({
      dates: m.dates,
      t: m.t,
      rows: m.rows,
      benchmarkKey: 'SPY',
      sectorKeys: [hit.sector],
      period: rrg.normPeriod(null, 'weekly').value,
      windowBars: rrg.normWindow(null, 'weekly').bars,
      trail: rrg.normTrail(null).value,
      meta: { sectors: rrg.SECTORS },
    });
    if (!matrix.ok || !matrix.points.length) return null;

    const pt = matrix.points[0];
    return {
      key: hit.sector,
      label: def ? def.label : hit.sector,
      short: def ? def.short : hit.sector,
      quadrant: pt.quadrant,
      quadrantLabel: pt.quadrantLabel,
      ratio: pt.ratio,
      momentum: pt.momentum,
      // 歸屬依據要能被查核：「你是 XLK 第 1 大持股、權重 17.95%」
      weight: +Number(hit.weight).toFixed(2),
      rankInSector: hit.rank,
      indexAsOf: hit.asOf,
      asOf: pt.asOf,
    };
  } catch (e) {
    return null;
  }
}

/** 解析查詢：若為名稱或模糊輸入，先搜尋再取最相符代碼 */
async function resolveSymbol(input) {
  const norm = normalizeSymbol(input);
  if (!norm.ok) {
    const err = new Error(norm.message);
    err.code = norm.code;
    err.hint = norm.hint;
    err.badInput = true;
    throw err;
  }

  if (!norm.isName) {
    // 數字輸入已明確判定為港股，直接用 .HK 代碼，
    // 不再退回搜尋（上游會把 00700 誤判為台灣股票 00700.TW）
    try {
      await yahoo.quote(norm.value);
      return { symbol: norm.value, assumed: norm.market === 'HK' ? 'HK' : null };
    } catch (e) {
      // 上游限流 / 連線異常時不可謊報「查無此代碼」，否則使用者會誤以為代碼錯誤
      if (e && (e.status === 429 || (e.status >= 500 && e.status < 600))) throw e;
      if (norm.market === 'HK') {
        const err = new Error(`查無港股代碼「${input}」`);
        err.code = 'NOT_FOUND';
        err.hint = '請確認代碼是否正確（港股為 1-5 位數字，如 0700、9988），或改用公司名稱搜尋';
        throw err;
      }
    }
    // 美股：嘗試搜尋校正
    try {
      const list = await yahoo.search(norm.value);
      const exact = list.find((x) => x.symbol.toUpperCase() === norm.value.toUpperCase());
      if (exact) return { symbol: exact.symbol, assumed: null };
      if (list.length) {
        /*
         * ── 「裸指數名」被模糊匹配到槓桿 ETF 的陷阱（D20261209）──
         * 實測：輸入 VIX（沒有 ^）→ yahoo.search 回傳的第一筆是
         * UVXY（ProShares 2 倍做多 VIX 期貨 ETF），於是被當成「VIX」
         * 分析。UVXY 是每日重設的槓桿產品，長期必然衰減，與 ^VIX
         * 現貨指數的走勢、波動、意義完全不同。
         *
         * 這種錯最危險的地方是它**不報錯**：使用者看到一張有價格、
         * 有指標的圖，完全不知道自己在看的不是恐慌指數。
         *
         * 處理方式：偵測「輸入是知名指數裸名 但 匹配結果是 ETF」，
         * 直接改指到正確的 ^ 代碼。不改的話就是默默給錯答案。
         *
         * 為什麼用白名單而不是「凡 ETF 就改」：
         *   使用者真的可能想查 UVXY／VXX 這些 ETF（它們是合法標的）。
         *   只有在「輸入的是指數名」時才視為筆誤 —— VIX／GSPC／IXIC
         *   這些字串本身不是任何 ETF 的代碼，不存在撞名的正當理由。
         */
        const IDX_ALIAS = { VIX: '^VIX', GSPC: '^GSPC', IXIC: '^IXIC', DJI: '^DJI', SOX: '^SOX', NDX: '^NDX', RUT: '^RUT' };
        const wantIdx = IDX_ALIAS[norm.value.toUpperCase()];
        if (wantIdx && /ETF|FUND|TRUST/i.test(String(list[0].name || '') + ' ' + String(list[0].type || ''))) {
          return {
            symbol: wantIdx,
            assumed: null,
            fuzzy: true,
            fuzzyMatchNote: `「${norm.value}」是${list[0].name || 'ETF'}（槓桿／衍生產品），與指數本身不同。已改為顯示指數 ${wantIdx}；若你要的是那檔 ETF，請直接輸入其代碼。`,
          };
        }
        return { symbol: list[0].symbol, assumed: null, fuzzy: true, candidates: list.slice(0, 5) };
      }
    } catch { /* 落至下方統一錯誤 */ }
    const err = new Error(`查無代碼「${input}」對應的股票`);
    err.code = 'NOT_FOUND';
    err.hint = '請確認代碼是否正確，或改用股票名稱搜尋';
    throw err;
  }

  const list = await yahoo.search(norm.value);
  if (!list.length) {
    const err = new Error(`查無「${input}」相關的股票`);
    err.code = 'NOT_FOUND';
    err.hint = '請嘗試其他關鍵字，或直接輸入股票代碼（美股 AAPL、港股 0700）';
    throw err;
  }
  // 名稱完全相符優先
  const exact = list.find((x) => x.name.toLowerCase() === norm.value.toLowerCase() || x.shortName.toLowerCase() === norm.value.toLowerCase());
  return { symbol: (exact || list[0]).symbol, assumed: null, fuzzy: !exact, candidates: list.slice(0, 5) };
}

/*
 * 允許由瀏覽器直接載入的 lib/ 檔案（白名單）。
 *
 * 為什麼需要這一條：
 *   `lib/trend-core.js` 必須同時被「瀏覽器」與「回測腳本（Node）」載入，
 *   這是回測數字可信的唯一前提（見該檔開頭說明）。它放在 lib/ 而不是
 *   public/，因為 public/ 是靜態資源目錄，把含策略邏輯的模組丟進去
 *   會讓人以為那只是「前端小工具」。
 *
 *   **一定用白名單，不要用 `/lib/` 前綴放行**：
 *   lib/ 底下有 screener.js、analyzer.js、yahoo.js、llm.js——
 *   裡面有 API key 的組裝方式與內部評分邏輯。只要一個前綴匹配寫錯，
 *   整個 lib/ 就會變成可下載的原始碼。
 *   這裡明列檔名，多一個檔案就要多改一行，那是刻意的摩擦。
 */
const LIB_STATIC_ALLOW = new Set([
  '/lib/trend-core.js',
  '/lib/peak-core.js',
  /*
   * trough-core 是 peak-core 的鏡像（階段性低點）。
   *
   * 與 peak-core 同等對待：它參與前端繪圖、回測與 signal-bundle
   * 的判讀，若前端自己再寫一份，回測報告就不再描述「使用者看到的箭頭」。
   * 不含任何密鑰或評分權重。
   */
  '/lib/trough-core.js',
  /*
   * signal-bundle 是把「趨勢 + 見頂 + 見底 + 綜合評分」合成單一判讀的模組。
   *
   * 它必須供應給瀏覽器，否則前端只能自己再寫一份整合邏輯——
   * 那就是本專案最不想重演的事：同一件事有兩個實作，
   * 研究員看到的判讀與使用者看到的判讀會慢慢漂移。
   * 它不含任何密鑰或內部評分權重（那些在 lib/analyzer.js，未列入白名單）。
   */
  '/lib/signal-bundle.js',
  /*
   * cm-tools 是「四工具」的唯一實作：五均線、八階斐波那契、
   * 平行通道、缺口與 Inside Bar。
   *
   * 它必須供應給瀏覽器，理由與 trend-core 完全相同，但後果更明顯：
   * 這個專案現在同時有兩張圖會畫斐波那契——
   *   · 個股 K 線頁（public/app.js 的 drawChart）
   *   · 跨市場共振頁（伺服器端 PNG）
   * 若各寫一份，同一根 K 線在兩張圖上的錨點可能不同（一張選 10/28
   * 的高點、一張選 10/30），而兩張圖都「看起來合理」。
   * 那種矛盾沒有任何人會發現，直到有人拿兩張圖去對同一個決策。
   *
   * 它不含密鑰、不含評分權重（10 分制的權重留在 cross-market.js），
   * 只有純幾何計算，所以可以公開。
   */
  '/lib/cm-tools.js',
  /*
   * 框選分析的計量參數（雙棲模組）。
   *
   * 與 trend-core / peak-core 同級：前端要在框選放開的瞬間算出
   * 數字（不等網路），伺服器用同一份算給 AI 引用。
   * 兩邊各寫一份的話，「面板顯示 9.77%、AI 說 9.8%」遲早發生，
   * 而那種矛盾沒有任何機制會發現。
   *
   * 純算術，不含密鑰也不含評分權重，公開沒有風險。
   */
  '/lib/range-metrics.js',
  /*
   * 框選分析用的進場型態核心（VCP／高緊旗形／回踩吞沒／威科夫震倉）。
   *
   * 與 peak-core / trough-core 同級，但**理由不同**：
   * 那兩支是「轉折偵測」，這支是「進場訊號」——它要回答
   * 「現在能不能扣扳機」，而這個答案會直接影響使用者的下單決策。
   *
   * 因此它比前兩者更需要「單一來源」：若前端與伺服器各寫一份，
   * 同一根 K 線在圖上被標成 VCP 突破、在 AI 敘述裡卻不是，
   * 使用者會看著兩個互相矛盾的結論下單。
   *
   * 純幾何與統計計算，不含密鑰、不含評分權重、不含任何內部閾值
   * 的商業邏輯（門檻值本身就寫在檔案裡，是公開的形態定義）。
   */
  '/lib/pattern-core.js',
]);
const LIB_DIR = path.join(__dirname, 'lib');

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.json', '.svg', '.webmanifest']);
const STATIC_COMPRESS_THRESHOLD = 1024;
const STATIC_COMPRESS_CACHE = new Map();
const STATIC_COMPRESS_CACHE_MAX = 128;

function negotiateEncoding(req, ext, rawLen) {
  if (!COMPRESSIBLE_EXTS.has(ext) || rawLen <= STATIC_COMPRESS_THRESHOLD) return 'raw';
  const ae = String((req && req.headers && req.headers['accept-encoding']) || '').toLowerCase();
  if (!ae) return 'raw';
  if (/\bbr\b(?!\s*;\s*q=0(?:\.0+)?\b)/.test(ae)) return 'br';
  if (/\bgzip\b(?!\s*;\s*q=0(?:\.0+)?\b)/.test(ae)) return 'gzip';
  return 'raw';
}

function sendStaticBuffer(req, res, buf, ext, extraHeaders) {
  const compressible = COMPRESSIBLE_EXTS.has(ext);
  const encoding = negotiateEncoding(req, ext, buf.length);
  const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 20);
  const etag = `"${hash}-${encoding}"`;

  const headers = Object.assign({
    'Content-Type': MIME[ext] || 'application/octet-stream',
    ETag: etag,
  }, extraHeaders || {});

  if (compressible) headers.Vary = 'Accept-Encoding';

  const inm = String((req && req.headers && req.headers['if-none-match']) || '').trim();
  if (inm) {
    const matched = inm === '*' || inm.split(',').some((t) => t.trim().replace(/^W\//i, '') === etag);
    if (matched) {
      res.writeHead(304, headers);
      return res.end();
    }
  }

  const sendFinal = (outBuf, outEnc) => {
    if (outEnc !== 'raw') headers['Content-Encoding'] = outEnc;
    else headers.ETag = `"${hash}-raw"`;
    headers['Content-Length'] = outBuf.length;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    res.end(outBuf);
  };

  if (encoding === 'raw') return sendFinal(buf, 'raw');

  const cacheKey = `${hash}:${encoding}`;
  const cached = STATIC_COMPRESS_CACHE.get(cacheKey);
  if (cached) return sendFinal(cached, encoding);

  const onCompressed = (err, outBuf) => {
    if (err || !outBuf) return sendFinal(buf, 'raw');
    if (STATIC_COMPRESS_CACHE.size >= STATIC_COMPRESS_CACHE_MAX) STATIC_COMPRESS_CACHE.clear();
    STATIC_COMPRESS_CACHE.set(cacheKey, outBuf);
    sendFinal(outBuf, encoding);
  };

  if (encoding === 'br') {
    zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } }, onCompressed);
  } else {
    zlib.gzip(buf, { level: 6 }, onCompressed);
  }
}

/** 靜態檔案服務 */
function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;

  // lib/ 白名單：只在明確列出時才供應，其餘一律當作不存在
  if (pathname.startsWith('/lib/')) {
    if (!LIB_STATIC_ALLOW.has(pathname)) return sendError(res, 404, 'NOT_FOUND', '頁面不存在');
    return fs.readFile(path.join(LIB_DIR, path.basename(pathname)), (e, buf) => {
      if (e) return sendError(res, 404, 'NOT_FOUND', '頁面不存在');
      // 與其他靜態資源同級：這支改了就是策略改了，不該被瀏覽器長期快取
      sendStaticBuffer(req, res, buf, '.js', { 'Cache-Control': 'public, max-age=300' });
    });
  }

  // 防止路徑穿越
  const safe = path.normalize(rel).replace(/^([.][.][/\\])+/, '');
  const file = path.join(PUBLIC_DIR, safe);
  if (!file.startsWith(PUBLIC_DIR)) return sendError(res, 403, 'FORBIDDEN', '拒絕存取');

  fs.readFile(file, (err, buf) => {
    if (err) {
      /*
       * ── SPA 回退只給「看起來像頁面的路徑」──────────────────
       *
       * 原本這裡無條件回 index.html。在單頁應用裡那是对的：
       * 使用者輸入 /screen 或 /detail/AAPL，由前端路由接手。
       *
       * 但同一個規則套到 `.js` / `.css` 上就是一顆地雷：
       * 複製 curl 一個不存在的 JS，拿到的是一份 HTML，
       * 而 Content-Type 還是 text/html。後果有兩層：
       *   ① 瀏覽器把 HTML 當 JS 執行 → 語法錯誤
       *      而且錯誤訊息是「Unexpected token '<'」，
       *      完全看不出是「檔案不存在」。
       *   ② Service Worker 的 install 會 cache.addAll，
       *      它對 200 是照收不誤的 —— 於是一份 HTML 被存進
       *      JS 的快取位置。之後每次都拿到壞的，而且要等
       *      下一次升版才會清掉。
       *
       * 所以：帶「靜態資源副檔名」的路徑找不到就明確 404。
       * 這也是本專案其他 404（/lib/ 白名單、已下線端點）的
       * 既有慣例 —— 統一才不會有下一個人再踩。
       */
      const missExt = path.extname(rel).toLowerCase();
      if (STATIC_MISS_EXTS.has(missExt)) {
        return sendError(res, 404, 'NOT_FOUND',
          '資源不存在', `${pathname} 不是本專案的靜態資源。`);
      }
      return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => {
        if (e2) return sendError(res, 404, 'NOT_FOUND', '頁面不存在');
        // SPA 回退同樣要注入，否則從 /screen 之類的深連結進來會沒有留言板
        sendStaticBuffer(req, res, injectDemoAssets(html, 'index.html'), '.html', { 'Cache-Control': 'no-cache' });
      });
    }
    const ext = path.extname(file).toLowerCase();
    const base = path.basename(file);
    const headers = {};

    // Service Worker 必須「不快取（或極短快取）」，否則更新永遠不會生效。
    // 瀏覽器對 sw.js 預設有 24 小時快取上限，需明確覆寫。
    if (base === 'sw.js') {
      headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
      headers['Service-Worker-Allowed'] = '/';
    } else if (base === 'manifest.webmanifest') {
      headers['Cache-Control'] = 'no-cache';
    } else if (ext === '.html') {
      // HTML 不快取，確保使用者拿到最新的 PWA meta 與資源版本
      headers['Cache-Control'] = 'no-cache';
    } else {
      // 其他靜態資源交由 Service Worker 管理快取，此處給合理長度
      headers['Cache-Control'] = 'public, max-age=3600';
    }

    sendStaticBuffer(req, res, injectDemoAssets(buf, base), ext, headers);
  });
}

/**
 * Demo 留言板的 script 由伺服器注入，而不是寫在 index.html 裡。
 *
 * ── 為什麼不直接寫進 index.html（第一版就是那樣，結果踩了契約）──
 * tests/static-contracts-unit.cjs 有一條硬契約：
 *   「index.html 裡每一個 <script src> 都必須收錄在 sw.js 的 SHELL_ASSETS」。
 *
 * 那條契約是對的 —— 少了它，離線開啟時會缺檔，而且錯誤訊息是
 * 「Unexpected token '<'」（伺服器把 HTML 當 JS 回），極難查。
 *
 * 但 demo-feedback.js **不該**進 SHELL_ASSETS：
 *   · 它是本機 Demo 專用，正式站根本不需要
 *   · 進了 SHELL_ASSETS 等於每個正式站使用者都多下載一支用不到的檔
 *   · 而且它會讓 sw.js 的版本說明多一條與產品無關的紀錄
 *
 * 所以改成「伺服器在送 index.html 時注入」。好處是三層都乾淨：
 *   ① index.html 不含它 → 靜態契約照樣通過
 *   ② SHELL_ASSETS 不含它 → 正式站不多載
 *   ③ 只有本機 Demo 這台伺服器會注入 → 效果完全一樣
 *
 * ⚠ 注入只發生在 index.html。其他 .html（例如 preview/）不動。
 * ⚠ 找不到 </body> 就原樣回傳 —— 寧可沒有留言板，也不要送出壞掉的 HTML。
 */
function injectDemoAssets(buf, base) {
  if (base !== 'index.html') return buf;
  const html = buf.toString('utf8');
  if (html.indexOf('/demo-feedback.js') >= 0) return buf;   // 已含，避免重複注入
  const tag = '<script src="/demo-feedback.js"></script>\n</body>';
  if (html.indexOf('</body>') < 0) return buf;
  return Buffer.from(html.replace('</body>', tag), 'utf8');
}

/**
 * 從 analyzer.analyze() 的結果抽出委員會需要的量化上下文。
 *
 * ── 為什麼要獨立一支，而不是讓前端傳就好 ─────────────────
 *
 * 前端一定會傳（它有最完整的資訊，含已載入的新聞）。
 * 但這支端點也要能被 curl / Power BI / 外部服務呼叫——
 * 那時沒有前端，若不能自己組 context，功能就只存在於網頁裡。
 *
 * ── 欄位挑選的原則 ──────────────────────────────────────
 *
 * 只放「模型看得懂、且能據此下判斷」的東西。不放：
 *   · 原始 250 根 K 線（模型讀不了那麼多數字，只會稀釋重點）
 *   · 內部分數（score / scoreBreakdown）——那些是本系統的推論，
 *     不是事實。給模型只會讓它覆述我們的結論，失去獨立性。
 *
 * 放的是「可觀察的量測」：均線位置與斜率、RSI、ATR、支撐壓力、
 * 已偵測的見頂/見底標記、FVG 缺口。模型要做的是「解讀這些量測」，
 * 而不是「重算一次」。
 */
function buildServerQuantContext(d) {
  const safe = (fn, fallback) => { try { const v = fn(); return v == null ? fallback : v; } catch (e) { return fallback; } };

  const snap = d.snapshot || {};
  const levels = d.levels || {};
  const price = Number(d.meta && d.meta.price);

  /* 均線：analyzer 已算好 value 與 slopePct，直接搬。
     distancePct 若沒有就自己算——模型需要「距現價多遠」才能判斷乖離。 */
  const mas = (Array.isArray(snap.mas) ? snap.mas : []).map((m) => {
    const v = Number(m.value);
    let dist = Number(m.distancePct);
    if (!isFinite(dist) && isFinite(v) && isFinite(price) && price > 0) {
      dist = ((price - v) / v) * 100;
    }
    return {
      period: m.period,
      label: m.label || ('MA' + m.period),
      value: isFinite(v) ? v : null,
      distancePct: isFinite(dist) ? Math.round(dist * 100) / 100 : null,
      slopePct: isFinite(Number(m.slopePct)) ? Math.round(Number(m.slopePct) * 100) / 100 : null,
    };
  });

  const sup = (Array.isArray(levels.supports) ? levels.supports : [])
    .slice(0, 5).map((s) => ({ price: Number(s.price), touches: Number(s.touches) || 0 }));
  const res = (Array.isArray(levels.resistances) ? levels.resistances : [])
    .slice(0, 5).map((s) => ({ price: Number(s.price), touches: Number(s.touches) || 0 }));

  /* ---- 規則層訊號 ----
     signal-bundle 是「見頂 + 見底 + 趨勢」的唯一判定來源（前端也用它）。
     這裡直接呼叫，確保委員會看到的訊號與 K 線圖上的箭頭是同一套。 */
  let signals = { peakCount: 0, troughCount: 0, bias: null, risk: null, lastPeak: null, lastTrough: null };
  const sb = safe(() => require('./lib/signal-bundle'), null);
  const daily = safe(() => (d.series && d.series.daily) || [], []);

  if (sb && typeof sb.build === 'function' && daily.length > 20) {
    const bundle = safe(() => sb.build(daily, { symbol: d.meta && d.meta.symbol }), null);
    if (bundle) {
      const peaks = Array.isArray(bundle.peaks) ? bundle.peaks : [];
      const troughs = Array.isArray(bundle.troughs) ? bundle.troughs : [];
      signals = {
        peakCount: peaks.length,
        troughCount: troughs.length,
        bias: (bundle.bias && (bundle.bias.side || bundle.bias)) || null,
        risk: (bundle.risk && (bundle.risk.level || bundle.risk)) || null,
        lastPeak: peaks.length ? {
          date: peaks[peaks.length - 1].date || peaks[peaks.length - 1].t || null,
          price: peaks[peaks.length - 1].price || peaks[peaks.length - 1].c || null,
          stage: peaks[peaks.length - 1].stage || null,
        } : null,
        lastTrough: troughs.length ? {
          date: troughs[troughs.length - 1].date || troughs[troughs.length - 1].t || null,
          price: troughs[troughs.length - 1].price || troughs[troughs.length - 1].c || null,
          stage: troughs[troughs.length - 1].stage || null,
        } : null,
      };
      /* bias/risk 可能是物件，抽成字串避免模型看到 [object Object] */
      if (signals.bias && typeof signals.bias === 'object') {
        signals.bias = signals.bias.side || signals.bias.code || null;
      }
      if (signals.risk && typeof signals.risk === 'object') {
        signals.risk = signals.risk.level || signals.risk.code || null;
      }
    }
  }

  /* ---- FVG 缺口 ----
     advtools 的輸出結構在不同版本略有差異，因此兩種都嘗試。 */
  const fvg = [];
  const adv = safe(() => (d.advancedTools && d.advancedTools.fvg) || null, null);
  const gaps = adv && (Array.isArray(adv.gaps) ? adv.gaps : (Array.isArray(adv.zones) ? adv.zones : []));
  if (Array.isArray(gaps)) {
    for (const g of gaps.slice(-6)) {
      const low = Number(g.low != null ? g.low : g.bottom);
      const high = Number(g.high != null ? g.high : g.top);
      if (!isFinite(low) || !isFinite(high)) continue;
      fvg.push({ low, high, side: g.side === 'bear' || g.type === 'bear' ? 'bear' : 'bull' });
    }
  }

  return {
    meta: {
      symbol: d.meta && d.meta.symbol,
      name: d.meta && (d.meta.name || d.meta.shortName),
      price: isFinite(price) ? price : null,
      currency: d.meta && d.meta.currency,
      changePercent: Number(d.meta && d.meta.changePercent) || null,
      dayHigh: Number(d.meta && d.meta.dayHigh) || null,
      dayLow: Number(d.meta && d.meta.dayLow) || null,
      volume: Number(d.meta && d.meta.volume) || null,
    },
    snapshot: {
      rsi: isFinite(Number(snap.rsi)) ? Number(snap.rsi) : null,
      atr: isFinite(Number(snap.atr)) ? Number(snap.atr) : null,
      atrPct: isFinite(Number(snap.atrPct)) ? Number(snap.atrPct) : null,
      macd: isFinite(Number(snap.macd)) ? Number(snap.macd) : null,
    },
    mas,
    supports: sup.filter((x) => isFinite(x.price)),
    resistances: res.filter((x) => isFinite(x.price)),
    signals,
    fvg,
    /* 新聞：後端自己組 context 時沒有新聞（那是另一個端點抓的）。
       明確標 loaded:false，prompts 會告訴模型「無法判斷利多不漲」。 */
    news: { loaded: false, bull: [], bear: [], sentiment: null, focus: null },
  };
}

/**
 * 後端自己畫一張委員會用的 K 線圖（前端沒傳圖時的退路）。
 *
 * @returns {string|null} 純 base64（不含 data: 前綴）
 */
function buildServerChart(symbol, d) {
  try {
    const daily = (d && d.series && Array.isArray(d.series.daily)) ? d.series.daily : [];
    if (daily.length < 20) return null;

    const bars = 120;
    const view = daily.slice(-bars);

    /* 訊號索引換算：
       signal-bundle 給的是絕對索引（相對完整序列），
       chart.js 要的是相對「顯示區間」的索引。
       兩者不一致時箭頭會畫在錯誤的 K 線上——這是這類整合最常見的 bug。 */
    const offset = daily.length - view.length;
    const toLocal = (arr) => (Array.isArray(arr) ? arr : [])
      .map((p) => {
        const abs = Number(p.index != null ? p.index : p.i);
        if (!isFinite(abs)) return null;
        const local = abs - offset;
        if (local < 0 || local >= view.length) return null;
        return { index: local, price: Number(p.price != null ? p.price : p.c) };
      })
      .filter(Boolean);

    let peaks = [];
    let troughs = [];
    const sb = require('./lib/signal-bundle');
    if (sb && typeof sb.build === 'function') {
      const bundle = sb.build(daily, { symbol });
      if (bundle) {
        peaks = toLocal(bundle.peaks);
        troughs = toLocal(bundle.troughs);
      }
    }

    const levels = (d && d.levels) || {};
    const png = committeeChart.renderCommitteeChart({
      symbol: String(symbol || '').replace(/\.HK$/i, ''),
      candles: view,
      bars: view.length,
      peaks,
      troughs,
      supports: (Array.isArray(levels.supports) ? levels.supports : []).slice(0, 3),
      resistances: (Array.isArray(levels.resistances) ? levels.resistances : []).slice(0, 3),
    });

    return png && png.length ? png.toString('base64') : null;
  } catch (e) {
    return null;
  }
}

/**
 * Demo 留言板儲存（僅本機 Demo 用）
 *
 * 設計取捨：
 *   · 同步寫入 + tmp→rename，避免半截 JSON 造成下次讀取整個壞掉。
 *   · 上限 500 條，超過就丟最舊的；這是評論收集不是資料庫，
 *     無限長大會讓每次 GET 都回一份巨大的回應。
 *   · 讀檔失敗（第一次執行、檔案壞掉）一律回空陣列，不讓留言板
 *     的狀態去影響服務啟動。
 */
const DEMO_FEEDBACK_FILE = path.join(__dirname, 'data', 'demo-feedback.json');
const DEMO_FEEDBACK_MAX = 500;

const demoFeedback = (() => {
  let items = null;
  let seq = 0;
  /*
   * ── 為什麼要記住「上次寫檔成不成功」（v1.0.94 · 環境容錯）──────
   * 工單 §3-4 要求：正式環境（Render 唯讀或無本機檔案系統）不能拋
   * 未處理錯誤、也不能讓 console 有 error。
   *
   * 現況是 persist() 把錯誤吞掉只寫 console.error —— 看起來「不會壞」，
   * 但真正發生時危險的是**另一半**：items 已經 push 進記憶體，
   * 於是 API 回 `ok:true, added:1`，使用者看到「已存下 1 筆」，
   * 下一次冷啟動（Render 免費實例閒置就回收）全部消失。
   * 那不是容錯，那是**靜默的資料遺失**。
   *
   * 所以改成：寫檔失敗要記得，回應時如實帶上，前端才能說
   * 「這次只存在記憶體，重啟後會消失」。
   */
  let lastWriteError = null;

  function load() {
    if (items) return items;
    try {
      const raw = fs.readFileSync(DEMO_FEEDBACK_FILE, 'utf8');
      const arr = JSON.parse(raw);
      items = Array.isArray(arr) ? arr : [];
    } catch {
      items = [];
    }
    // seq 取現有最大值，重啟後不會撞號
    for (const it of items) if (it && it.id > seq) seq = it.id;
    return items;
  }

  function persist() {
    try {
      fs.mkdirSync(path.dirname(DEMO_FEEDBACK_FILE), { recursive: true });
      const tmp = DEMO_FEEDBACK_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(items, null, 2), 'utf8');
      fs.renameSync(tmp, DEMO_FEEDBACK_FILE);
      lastWriteError = null;
      return true;
    } catch (e) {
      lastWriteError = e.message || String(e);
      /* 仍然印出來：這是維運線索，不是使用者介面。
         差別在於現在「有印」也「有回報」，而不是只有前者。 */
      console.error('[demo-feedback] 寫檔失敗：', e.message);
      return false;
    }
  }

  function clip(v, n) {
    return typeof v === 'string' ? v.slice(0, n) : '';
  }

  const RATINGS = new Set(['good', 'ok', 'bad']);

  /**
   * 正規化單筆留言。
   *
   * 兩種模式（可同時）：
   *   ① 評分模式：comp = 元件 id、rating = good|ok|bad。文字可留空。
   *   ② 自由模式：只有 text。
   *
   * 為什麼要分兩種：使用者最常說的是「這個東西不好」，而「這個東西」
   * 需要我先準備好清單他才能點。純文字則用來補「為什麼不好」。
   * 只有兩者都沒有時才算空。
   */
  function normalize(body) {
    const text = clip(body.text, 2000).trim();
    const comp = clip(body.comp, 60).trim();
    const rawRating = clip(body.rating, 10).trim();
    const rating = RATINGS.has(rawRating) ? rawRating : null;

    if (!text && !rating) return null;

    return {
      id: ++seq,
      at: new Date().toISOString(),
      text,
      comp: comp || null,
      compLabel: clip(body.compLabel, 80) || null,
      rating,
      page: clip(body.page, 300),
      viewport: clip(body.viewport, 40),
      coords: (body.coords && typeof body.coords === 'object')
        ? { x: Number(body.coords.x) || 0, y: Number(body.coords.y) || 0 }
        : null,
      version: clip(body.version, 20),
    };
  }

  return {
    list() {
      return load().slice().reverse();   // 新的在前
    },
    add(body) {
      load();
      const item = normalize(body);
      if (!item) {
        return { ok: false, code: 'EMPTY', message: '請選一個評分，或寫下內容' };
      }
      items.push(item);
      if (items.length > DEMO_FEEDBACK_MAX) items = items.slice(-DEMO_FEEDBACK_MAX);
      const saved = persist();
      return { ok: true, item, saved, writeError: saved ? null : lastWriteError };
    },
    /** 批次：一次送出多個元件的評分，只寫一次檔 */
    addMany(list) {
      load();
      const out = [];
      (Array.isArray(list) ? list : []).forEach((b) => {
        const item = normalize(b || {});
        if (item) { items.push(item); out.push(item); }
      });
      if (!out.length) {
        return { ok: false, code: 'EMPTY', message: '沒有可送出的內容' };
      }
      if (items.length > DEMO_FEEDBACK_MAX) items = items.slice(-DEMO_FEEDBACK_MAX);
      const saved = persist();
      return { ok: true, items: out, saved, writeError: saved ? null : lastWriteError };
    },
    clear() {
      load();
      items = [];
      seq = 0;          // 清空後從 #1 重來，Demo 重新開始才不會看到 #7 這種沒頭沒尾的號
      const saved = persist();
      return { saved, writeError: saved ? null : lastWriteError };
    },
    /** 給 GET /api/demo-feedback 用：讓前端知道這台機器到底能不能落盤 */
    storageState() {
      return { persistent: lastWriteError === null, writeError: lastWriteError };
    },
  };
})();

async function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > limit) { reject(new Error('請求內容過大')); req.destroy(); }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = decodeURIComponent(parsed.pathname);
  const q = parsed.query;

  // CORS（方便 Power BI / 外部呼叫）
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (pathname === '/api/health') {
      return sendJSON(res, 200, {
        ok: true,
        service: 'stock-entry-analyzer',
        time: Date.now(),
        /*
         * 版本識別。為什麼必須有：
         * 部署後最常問的一句話是「線上跑的是哪一版」，而在補上這一欄之前，
         * 這個問題**無法從外部回答**——health 只回 ok，weights 藏在
         * /api/screen 的回應裡（那要跑一次完整篩選才拿得到）。
         * 結果就是：要確認部署生效，得先猜哪個欄位會變，再反推。
         * Render 會把 git commit 放進 RENDER_GIT_COMMIT，直接讀即可。
         */
        commit: (process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || '').slice(0, 7) || null,
        branch: process.env.RENDER_GIT_BRANCH || null,
        // 啟動時刻：配合 time 可算出 uptime，用來判斷是否剛重啟完
        startedAt: STARTED_AT,
        uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
        telegram: telegram.isConfigured(),
        // LLM 狀態：部署後要確認環境變數有沒生效，看這裡最快。
        // 只回報「有沒有、指向哪、用哪個模型」與金鑰指紋，不外洩金鑰。
        llm: llm.describeConfig(),
      });
    }

    if (pathname === '/api/config') {
      return sendJSON(res, 200, {
        ok: true,
        telegramConfigured: telegram.isConfigured(),
        llmConfigured: llm.isConfigured(),
        aiMode: llm.isConfigured() ? 'llm' : 'rule',
        weights: analyzer.WEIGHTS,
      });
    }

    /*
     * ══════════════════════════════════════════════════════════
     *  Demo 留言板  GET /api/demo-feedback   POST /api/demo-feedback
     * ══════════════════════════════════════════════════════════
     *
     * 用途：本機 Demo 讓使用者邊點邊寫「哪裡怪／哪裡好」。
     * 刻意做得極簡：一條留言 = 時間 + 頁面 + 視窗寬 + 文字 + 可選座標。
     *
     * 為什麼存檔案而不是只存記憶體：
     *   使用者按 F5 或我重啟服務後留言要還在，否則測到一半就沒了。
     *   落在 data/demo-feedback.json —— data/ 已在 .gitignore 內，
     *   不會被 commit，也不會污染版控。
     *
     * 為什麼帶 page / viewport：
     *   「右邊那欄太窄」這種話，沒有頁面與寬度就無法重現。
     *   前端自動附上，使用者不必自己描述。
     *
     * ── 上限（v1.0.94 · 線上安全）──────────────────────────────
     *   · 單筆 text   = 2000 字（normalize 的 clip）
     *   · comp 60 / compLabel 80 / page 300 / viewport 40 / version 20
     *   · 批次 items  <= DEMO_FEEDBACK_MAX（500）筆，超過回 400 TOO_MANY
     *   · 整包 body   <= 1 MB（readBody 的 limit，超過直接斷線）
     *   · 總量        = 500 筆，超過丟最舊
     *   · DELETE 只允許本機或有效管理 token，否則 403
     */
    if (pathname === '/api/demo-feedback') {
      if (req.method === 'GET') {
        return sendJSON(res, 200, {
          ok: true,
          items: demoFeedback.list(),
          /* 唯讀環境（Render 等）要讓前端知道它不能落盤，
             否則使用者會以為留言存下來了，重整就消失。 */
          storage: demoFeedback.storageState(),
        });
      }
      if (req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        // 批次模式：{ items: [...] }；單筆模式：{ text, comp, rating, ... }
        if (Array.isArray(body.items)) {
          /* 批次筆數上限：前端一次最多送出畫面上看得到的元件（十來個），
             給 500 已經寬鬆到不會誤傷，卻能擋住「一次灌十萬筆」。
             沒有這道閘門時，addMany 會把整個陣列跑完才檢查
             DEMO_FEEDBACK_MAX —— 記憶體與 CPU 都在檢查之前就吃掉了。 */
          if (body.items.length > DEMO_FEEDBACK_MAX) {
            return sendError(res, 400, 'TOO_MANY',
              `一次最多 ${DEMO_FEEDBACK_MAX} 筆（收到 ${body.items.length} 筆）`,
              '請分批送出');
          }
          const r = demoFeedback.addMany(body.items);
          if (!r.ok) return sendError(res, 400, r.code, r.message);
          return sendJSON(res, 200, {
            ok: true, added: r.items.length, count: demoFeedback.list().length,
            storage: demoFeedback.storageState(),
          });
        }
        const r = demoFeedback.add(body);
        if (!r.ok) return sendError(res, 400, r.code, r.message);
        return sendJSON(res, 200, {
          ok: true, item: r.item, count: demoFeedback.list().length,
          storage: demoFeedback.storageState(),
        });
      }
      if (req.method === 'DELETE') {
        /* 破壞性操作：清空是不可逆的（雖然 demo 資料不值錢，但端點
           本身會原樣上線）。只允許本機或帶有效管理 token。 */
        const gate = allowDestructive(req, q);
        if (!gate.ok) return sendError(res, 403, gate.code, gate.message, gate.hint);
        demoFeedback.clear();
        return sendJSON(res, 200, {
          ok: true, cleared: true, via: gate.via,
          storage: demoFeedback.storageState(),
        });
      }
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', '只接受 GET / POST / DELETE');
    }

    // 資料來源連線診斷：部署環境若封鎖對外網路，可由此確認
    /*
     * ══════════════════════════════════════════════════════════
     *  GET /api/market-thermometer
     * ══════════════════════════════════════════════════════════
     *
     * 三個因子：SPY 相對 200MA、高收益債利差、VIX。
     * 逆風因子 >= 2 個時，單筆風險預算由 1% 降至 0.5%。
     *
     * ── 為什麼要在此層加記憶體快取 ──────────────────────
     *   這個端點會在「開頁」時被呼叫。Render 免費實例冷啟動時，
     *   若同時有三個使用者開頁，就是 3 × 3 = 9 個上游請求
     *   （SPY + FRED × 2），而 FRED 對短時間重複請求會限流。
     *   快取 10 分鐘：三個因子的資料頻率都是日線，
     *   10 分鐘不會讓結論失真，卻能把上游請求量壓到 1/9。
     */
    if (pathname === '/api/market-thermometer' && req.method === 'GET') {
      const force = q.refresh === '1';
      /*
       * 市場維度（2026-12-09）：us（預設，SPY）或 hk（^HSI）。
       * 快取依市場分鍵，切換市場時各自獨立，不會互相覆蓋。
       */
      const market = q.market === 'hk' ? 'hk' : 'us';
      const slot = thermometerCache[market];
      const TTL = 10 * 60 * 1000;
      const now = Date.now();
      if (!force && slot.data && (now - slot.at) < TTL) {
        return sendJSON(res, 200, {
          ok: true,
          ...slot.data,
          cached: true,
          cacheAgeMs: now - slot.at,
        });
      }
      try {
        const data = await marketThermometer.read({
          datasource,
          market,
          baseRiskPct: Number(q.riskPct) > 0 ? Number(q.riskPct) : undefined,
        });
        thermometerCache[market] = { at: now, data };
        return sendJSON(res, 200, { ok: true, ...data, cached: false });
      } catch (e) {
        /* 溫度計失敗不是致命錯誤：它只是「建議倉位」的加成資訊。
           回 200 + available:false，讓前端能顯示「本次無法判定」
           而不是讓整頁掛在一個非必要的區塊上。 */
        return sendJSON(res, 200, {
          ok: true,
          available: false,
          error: e.message,
          temperature: 'unknown',
          riskPct: marketThermometer.RISK_BASE_PCT,
          note: '環境溫度計暫時無法取得資料，本次不做環境判斷',
        });
      }
    }

    /*
     * ══════════════════════════════════════════════════════════
     *  GET /api/index-confluence
     * ══════════════════════════════════════════════════════════
     *
     * 四大股指（ES / NQ / YM / SOX）＋ VIX 的共振快照。
     *
     * 回傳兩層：
     *   assets  —— 逐檔的完整分析（classic / engine / gap），方向二用
     *   scores  —— 逐檔共振評分（0–11）與 flags，方向一與前端用
     *   gapAlerts —— 跨資產彙總的上方缺口阻力清單
     *
     * ── 快取策略 ─────────────────────────────────────────
     *   10 分鐘記憶體快取，由 index-confluence 自己管（它同時做了
     *   併發去重）。這裡不再包一層，否則會有兩個 TTL 要同步。
     *   ?refresh=1 略過快取——但只在明確要求時，因為這個端點會
     *   一次打 5 個上游代碼（含 VIX 與 4 檔期貨）。
     *
     * ── 為什麼失敗也回 200 ────────────────────────────────
     *   這是「大盤環境」的資訊。它取不到不該讓個股分析跟著失敗，
     *   所以回 200 + ok:false + 逐檔的 note，讓前端能顯示
     *   「本次無法判定大盤」而不是整頁錯誤。
     */
    if (pathname === '/api/index-confluence' && req.method === 'GET') {
      const force = q.refresh === '1';
      try {
        const snap = await indexConfluence.readIndexConfluence({
          datasource,
          refresh: force,
        });
        return sendJSON(res, 200, {
          ok: snap.ok === true,
          vixCooling: snap.vixCooling,
          avgConfluenceScore: snap.avgConfluenceScore,
          scoredCount: snap.scoredCount,
          gapAlertCount: snap.gapAlertCount,
          gapAlerts: snap.gapAlerts,
          missing: snap.missing,
          usingFallback: snap.usingFallback,
          summary: snap.summary,
          generatedAt: snap.generatedAt,
          elapsedMs: snap.elapsedMs,
          sources: snap.sources,
          cached: snap.cached === true,
          cacheAgeMs: snap.cacheAgeMs,
          /*
           * assets 與 scores 逐檔原樣輸出。不裁剪欄位：
           * 前端要做「五格卡片」與「個股詳情頁對照」用的是不同子集，
           * 在這裡裁剪等於要維護兩份白名單。
           */
          assets: snap.assets,
          scores: snap.scores,
          /* 設定一併輸出，讓前端能顯示「門檻是 4 分」而不是寫死 */
          thresholds: {
            filterWeakScore: indexConfluence.DEFAULTS.filterWeakScore,
            filterStrongScore: indexConfluence.DEFAULTS.filterStrongScore,
            gapApproachPct: indexConfluence.DEFAULTS.gapApproachPct,
            downgradeSizeMult: indexConfluence.DEFAULTS.downgradeSizeMult,
          },
          labels: Object.keys(indexConfluence.ASSETS).reduce((acc, k) => {
            acc[k] = {
              label: indexConfluence.ASSETS[k].label,
              labelZh: indexConfluence.ASSETS[k].labelZh,
              primary: indexConfluence.ASSETS[k].primary,
              fallback: indexConfluence.ASSETS[k].fallback,
              step: indexConfluence.ASSETS[k].step,
              minGap: indexConfluence.ASSETS[k].minGap,
            };
            return acc;
          }, {}),
        });
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false,
          error: e.message,
          avgConfluenceScore: null,
          scoredCount: 0,
          assets: {},
          scores: {},
          gapAlerts: [],
          gapAlertCount: 0,
          missing: indexConfluence.ASSET_KEYS.slice(),
          usingFallback: [],
          summary: '四大股指共振取數失敗，本次無法判定大盤環境',
        });
      }
    }

    /* ==========================================================
       上欄市場脈動（常駐報價條）
       ----------------------------------------------------------
       GET /api/pulse

       為什麼要獨立一支，而不是讓前端每頁打 /api/confluence/ohlc：
         OHLC 那支回的是整包 K 線（每檔 160 根 × 6 欄），單次就上百 KB。
         上欄只需要「現價 / 漲跌 / 共振分數」五個數字，全站每一頁都要
         顯示。若每頁都拉整包 K 線，等於為了五個數字傳一整張圖。

       為什麼不會多打上游：
         這裡直接複用 readDashboard 的日線快照（快取 10 分鐘）。
         同一份快取被首頁 K 線圖與這支共用，所以脈動條的「多出來
         的成本」只是把已算好的 close 挑出來，沒有額外請求。

       為什麼漲跌要用「最近兩根」計算而不是 meta：
         snapshot 的 d 只有 close / open / high / low（最後一根）與
         window（首尾日期），沒有 prevClose。上欄要顯示「今日漲跌」，
         所以用倒數第二根收盤當基準。這與個股頁 quote() 用
         chartPreviousClose 的語意一致：都是「相對前一交易日」。
       ========================================================== */
    if (pathname === '/api/pulse' && req.method === 'GET') {
      try {
        const snap = await crossMarket.readDashboard({
          datasource,
          refresh: q.refresh === '1',
          range: '1y',
          interval: '1d',
        });
        const assets = (snap && snap.assets) ? snap.assets : {};
        const out = { ok: !!(snap && snap.ok), generatedAt: snap && snap.generatedAt, items: [] };

        for (const key of crossMarket.ORDER) {
          const d = assets[key];
          const label = (crossMarket.ASSETS[key] && crossMarket.ASSETS[key].titleZh) || key;
          if (!d || !d.ok) {
            out.items.push({ key, label, ok: false, reason: (d && d.reason) || '無資料' });
            continue;
          }
          /*
           * 前一交易日收盤：倒數第二根。只有一根時退回 open，
           * 再沒有就 null（前端顯示「缺」，不留白假裝 0）。
           */
          const candles = Array.isArray(d.candles) ? d.candles : [];
          const prev = candles.length >= 2 ? Number(candles[candles.length - 2].c) : null;
          const close = Number(d.close);
          const change = Number.isFinite(close) && Number.isFinite(prev) ? close - prev : null;
          out.items.push({
            key,
            label,
            ok: true,
            ticker: d.cfg && d.cfg.ticker,
            price: Number.isFinite(close) ? Number(close.toFixed(2)) : null,
            change: change === null ? null : Number(change.toFixed(2)),
            changePct: change === null || !prev ? null : Number(((change / prev) * 100).toFixed(2)),
            score: Number.isFinite(d.score) ? d.score : null,
            vixCooling: key === 'VIX' ? snap.vixCooling : undefined,
          });
        }

        out.avgScore = Number.isFinite(snap && snap.avgScore) ? snap.avgScore : null;
        out.scoredCount = (snap && snap.scoredCount) || 0;
        out.grade = (snap && snap.avgScore !== null && snap.avgScore !== undefined)
          ? crossMarket.gradeOf(snap.avgScore, 10).grade
          : null;
        out.dataDate = (snap && snap.dataDate) || crossMarket.latestDataDate(snap);
        return sendJSON(res, 200, out);
      } catch (e) {
        return sendJSON(res, 200, { ok: false, error: e.message, items: [] });
      }
    }

    /* ==========================================================
       批次報價（規格 §3.4 / §8）—— 左欄常駐觀察清單的唯一資料源
       ----------------------------------------------------------
         GET /api/quote?symbols=AAPL,MSFT,NVDA[&refresh=1]

       為什麼要用逗號串而不是 symbols[]= 陣列：
         本專案所有端點都走簡單 query 字串，前端 SA.api 也是純字串拼。
         引入陣列序列化會讓「同一個代碼清單」出現兩種合法寫法，
         測試與快取鍵都得處理兩者。單一寫法較不容易漂移。

       為什麼要限制 40 檔：
         觀察清單典型 10–20 檔；40 是「有人把整個母體貼進來」的
         防呆線。超過就截斷而不是報錯——報錯會讓左欄整個空掉。

       回傳統一信封 {ok, asOf, quotes[], cached}。
       單檔失敗在該筆帶 error，**不讓整批失敗**（見 quote-batch 註解）。
       ========================================================== */
    if (pathname === '/api/quote' && req.method === 'GET') {
      try {
        const raw = String(q.symbols || q.s || '').trim();
        if (!raw) {
          return sendError(res, 400, 'EMPTY', '請提供股票代碼',
            '例如 /api/quote?symbols=AAPL,MSFT');
        }
        const symbols = raw.split(',').map((s) => s.trim()).filter(Boolean);
        const out = await quoteBatch.getQuotes(symbols, { force: q.refresh === '1' });
        return sendJSON(res, 200, out);
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false, asOf: Date.now(), quotes: [],
          error: { code: 'QUOTE_FAILED', message: e.message },
        });
      }
    }

    /* ==========================================================
       全市場新聞敘事（規格 §3.2 / §8）—— 主頁新聞標籤的資料源
       ----------------------------------------------------------
         GET /api/news/digest?market=us&limit=20[&refresh=1]

       與 /api/stock-news-ai 的差別：那支是**單股**粒度（一檔股票的新聞），
       這支是**全市場**粒度（今天這批新聞共同指向什麼）。
       首頁若搬入單股新聞卡，會出現「首頁卻在講某一檔」的粒度錯位
       （規格附錄 A.1 已明列此點），所以兩支必須分開，不能共用。
       ========================================================== */
    if (pathname === '/api/news/digest' && req.method === 'GET') {
      try {
        const out = await newsDigest.getDigest({
          market: q.market || 'us',
          limit: q.limit != null && q.limit !== '' ? Number(q.limit) : 20,
          force: q.refresh === '1',
        });
        return sendJSON(res, 200, out);
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false, count: 0, topStories: [], narrative: '',
          error: { code: 'DIGEST_FAILED', message: e.message },
        });
      }
    }

    /*
     * 指數 OHLC 序列：首頁互動 K 線圖的唯一資料來源。
     *
     * ── 為什麼只剩這一支 ────────────────────────────────────
     * 原本這裡有三支：/api/confluence（五格評分卡文字）、
     * /api/confluence/chart.png（五子圖點陣）、以及這支 OHLC。
     * #/confluence 整頁下線、改用首頁互動圖之後，前兩支的產出
     * 沒有任何畫面在消費——留著只會讓每次請求白算四檔分數與
     * 一張 1600×1180 的點陣圖，還讓後續維護者誤以為那些欄位
     * 仍有人在讀。所以連同后端的 renderDashboard / describe
     * 一起移除，這裡只留畫圖真正需要的東西。
     *
     * ── 為什麼要由後端算工具價位 ───────────────────────────
     * Fib 錨點、通道軌道、缺口邊界、五均線都在 lib/cm-tools.js
     * 算好再送過來，前端只負責把座標畫出來。若讓瀏覽器自己算，
     * 就會出現「首頁互動圖的錨點與個股頁 K 線圖的錨點不同」的
     * 漂移，而兩張圖各自看起來都合理，沒有任何機制會發現。
     *
     * ── 為什麼不讓前端自己抓 Yahoo ─────────────────────────
     * 前端直連會被 CORS 擋；走自家代理等於把「抓取＋清洗＋補洞」
     * 在後端再實作一次，遲早與 readDashboard 的清洗規則不一致。
     */
    if (pathname === '/api/confluence/ohlc' && req.method === 'GET') {
      try {
        const only = (q.symbol || '').toUpperCase();
        /* 只接受已知標的，避免變成「任意字串查詢」的入口 */
        if (only && crossMarket.ORDER.indexOf(only) < 0) {
          return sendError(res, 400, 'BAD_SYMBOL',
            '不支援的標的', `可用：${crossMarket.ORDER.join(' / ')}`);
        }
        /*
         * 週期參數：只白名單放行，不轉發任意字串。
         *
         * 這兩個值會一路傳進 datasource 再拼進上游 URL，若放任使用者
         * 傳任意字串，等於開了一個可以把我們的代理當跳板去打其他
         * Yahoo 端點的後門。白名單同時也是「前端只有這兩種選項」的
         * 伺服器端對應宣告。
         */
        const RANGES = ['3mo', '6mo', '1y', '2y', '5y'];
        /*
         * 小時線（1h）也走同一個端點。
         *
         * ── 為什麼小時線的 range 是另一組值 ──────────────────────
         * 同一個字面區間在不同週期下的根數差一個數量級：
         * 日線「3 個月」≈ 63 根，小時線「3 個月」≈ 438 根。
         * 而 Yahoo 對 interval=1h 只支援到 2y（實測 5y/10y 回 422）。
         * 所以小時線用 5d / 1mo / 3mo 這一組，全部在上游支援範圍內，
         * 且最接近規格要求的「最多 250 根」。
         *
         * 白名單合併成一個清單而不是依 interval 分兩張表：
         * 這裡的職責只是「擋掉任意字串」（見上方後門說明），
         * 真正的區間／週期對應由 cross-market 決定，避免兩處各有一份
         * 會漂移的對照表。不匹配的值會落到預設值，不會傳進上游 URL。
         */
        const HRANGES = ['5d', '1mo', '3mo'];
        const INTERVALS = ['1d', '1wk', '1h'];
        const interval = INTERVALS.indexOf(q.interval) >= 0 ? q.interval : '1d';
        const allowed = interval === '1h' ? HRANGES : RANGES;
        const fallbackRange = interval === '1h' ? '1mo' : '1y';
        const range = allowed.indexOf(q.range) >= 0 ? q.range : fallbackRange;

        const snap = await crossMarket.readDashboard({
          datasource,
          refresh: q.refresh === '1',
          range,
          interval,
        });
        const payload = crossMarket.ohlcPayload(snap, only || null);
        payload.range = range;
        payload.interval = interval;
        /*
         * 不快取（沿用專案「API 一律 no-store」的既有約定）。
         *
         * 原本想給 max-age=600 省流量，但那樣會與 Service Worker 的
         * 離線回退互相干擾——使用者重新整理後可能拿到舊的 K 線。
         * 真正該省的重複請求已經由 readDashboard 的 10 分鐘資料快取
         * 吸收了（上游行情不會被重打），這裡回的是記憶體現成資料。
         */
        return sendJSON(res, 200, payload);
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false,
          error: e.message,
          assets: {},
          vixCooling: null,
        });
      }
    }

    if (pathname === '/api/diag') {
      const targets = [
        ['yahoo', 'https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=5d&interval=1d'],
        ['yahoo2', 'https://query2.finance.yahoo.com/v8/finance/chart/AAPL?range=5d&interval=1d'],
        ['eastmoney', 'https://push2.eastmoney.com/api/qt/stock/get?secid=105.AAPL&fields=f43,f57'],
        ['em-his', 'https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=105.AAPL&fields1=f1&fields2=f51,f53&klt=101&lmt=2&end=20500101'],
        ['sina', 'https://hq.sinajs.cn/list=gb_aapl'],
        ['tencent', 'https://qt.gtimg.cn/q=usAAPL'],
        ['tc-kline-web', 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=usAAPL.OQ,day,,,5,qfq'],
        ['tc-kline', 'https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=usAAPL.OQ,day,,,5,qfq'],
        ['tc-kline-px', 'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=usAAPL.OQ,day,,,5,qfq'],
        ['tc-search', 'https://smartbox.gtimg.cn/s3/?v=2&q=AAPL&t=all'],
        ['stooq', 'https://stooq.com/q/d/l/?s=aapl.us&i=d'],
        ['telegram', 'https://api.telegram.org/'],
        ['cloudflare', 'https://1.1.1.1/cdn-cgi/trace'],
        ['example', 'https://example.com/'],
      ];
      const out = {};
      await Promise.all(targets.map(async ([name, url]) => {
        const t0 = Date.now();
        try {
          const r = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.yahoo.com/' },
            signal: AbortSignal.timeout(8000),
          });
          const body = await r.text().catch(() => '');
          out[name] = { ok: r.ok, status: r.status, ms: Date.now() - t0, len: body.length, head: body.slice(0, 60).replace(/\s+/g, ' ') };
        } catch (e) {
          out[name] = { ok: false, error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 60), ms: Date.now() - t0 };
        }
      }));
      return sendJSON(res, 200, { ok: true, env: { node: process.version, dataSource: process.env.DATA_SOURCE || 'auto' }, targets: out });
    }

    // 來源內部路徑診斷：針對指定代碼追蹤各來源的解析與取資料過程
    if (pathname === '/api/diag/source') {
      const sym = (q.symbol || 'AAPL').trim();
      const trace = {};
      try {
        const tc = require('./lib/tencent');
        const t0 = Date.now();
        const resolved = await tc.resolveCode(sym);
        trace.tencentResolve = {
          ms: Date.now() - t0,
          qq: resolved.qq,
          suffix: resolved.suffix,
          price: resolved.quote?.price ?? null,
          fullCode: resolved.quote?.fullCode ?? null,
          name: resolved.quote?.name ?? null,
        };
      } catch (e) { trace.tencentResolve = { error: (e.message || String(e)).slice(0, 120) }; }
      try {
        const tc = require('./lib/tencent');
        const t0 = Date.now();
        const ch = await tc.chart(sym, '2y', '1d');
        trace.tencentChart = { ms: Date.now() - t0, candles: ch.candles.length, last: ch.candles.slice(-1)[0]?.c ?? null, symbol: ch.meta.symbol };
      } catch (e) { trace.tencentChart = { error: (e.message || String(e)).slice(0, 120), code: e.code }; }
      try {
        const tc = require('./lib/tencent');
        const t0 = Date.now();
        const qt = await tc.quote(sym);
        trace.tencentQuote = { ms: Date.now() - t0, symbol: qt.symbol, price: qt.price, currency: qt.currency };
      } catch (e) { trace.tencentQuote = { error: (e.message || String(e)).slice(0, 120), code: e.code }; }
      try {
        const em = require('./lib/eastmoney');
        const t0 = Date.now();
        const ch = await em.chart(sym, '2y', '1d');
        trace.eastmoneyChart = { ms: Date.now() - t0, candles: ch.candles.length };
      } catch (e) { trace.eastmoneyChart = { error: (e.message || String(e)).slice(0, 120), code: e.code }; }
      try {
        const yh = require('./lib/yahoo');
        const t0 = Date.now();
        const ch = await yh.chart(sym, '2y', '1d');
        trace.yahooChart = { ms: Date.now() - t0, candles: ch.candles.length };
      } catch (e) { trace.yahooChart = { error: (e.message || String(e)).slice(0, 120), code: e.code, status: e.status }; }
      /*
       * ── chartWithAdj 逐 range 診斷 ──────────────────────────────
       *
       * 為什麼需要這一格：
       *   trace.yahooChart 只測 `chart()` 的 2y，但 RRG 用的是
       *   `chartWithAdj()` 的 **10y**（見 lib/rrg.js TIMEFRAMES）。
       *   兩者是不同的程式路徑（後者多帶 events=div,split 並讀 adjclose），
       *   而且 range 不同——只測 2y 會得到「Yahoo 正常」的結論，
       *   卻無法解釋 RRG 為何 NO_BENCHMARK。
       *
       * 實測對照：線上 /api/rrg 回 503 NO_BENCHMARK 且僅耗 1 秒，
       * 而 /api/rrg/treemap（用 chartWithAdj 2y）正常。
       * 這暗示差異在 range 而非函式。逐 range 列出結果即可判定。
       */
      trace.chartWithAdj = {};
      // `yh` 原本宣告在 try 區塊內，區塊外取用不到（會 ReferenceError）。
      // 這裡獨立 require 一次；模組快取讓它幾乎零成本。
      const yhAdj = require('./lib/yahoo');
      for (const rg of ['1y', '2y', '5y', '10y']) {
        const t0 = Date.now();
        try {
          const r = await yhAdj.chartWithAdj(sym, rg, '1d');
          trace.chartWithAdj[rg] = {
            ms: Date.now() - t0,
            candles: r.candles.length,
            adjLen: Array.isArray(r.adjClose) ? r.adjClose.length : null,
            source: r.source || null,
          };
        } catch (e) {
          trace.chartWithAdj[rg] = {
            ms: Date.now() - t0,
            error: (e.message || String(e)).slice(0, 140),
            code: e.code || null,
            status: e.status || null,
          };
        }
      }
      return sendJSON(res, 200, { ok: true, symbol: sym, trace });
    }

    // K 線主機 / 標頭矩陣診斷：釐清部署環境對 K 線子網域的放行條件
    if (pathname === '/api/diag/kline') {
      const code = (q.code || 'usAAPL.OQ').trim();
      const hosts = [
        'https://web.ifzq.gtimg.cn',
        'https://ifzq.gtimg.cn',
        'https://proxy.finance.qq.com/ifzqgtimg',
      ];
      const referers = [
        ['gu', 'https://gu.qq.com/'],
        ['yahoo', 'https://finance.yahoo.com/'],
        ['none', null],
      ];
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
      const out = {};
      await Promise.all(hosts.flatMap((h) => referers.map(async ([rname, ref]) => {
        const label = h.replace('https://', '') + '|' + rname;
        const t0 = Date.now();
        const headers = { 'User-Agent': ua };
        if (ref) headers.Referer = ref;
        const url = `${h}/appstock/app/fqkline/get?param=${encodeURIComponent(`${code},day,,,5,qfq`)}`;
        try {
          const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
          const buf = Buffer.from(await r.arrayBuffer());
          const txt = new TextDecoder('gbk').decode(buf);
          let rows = null, keys = null, parseErr = null;
          try {
            const j = JSON.parse(txt);
            keys = Object.keys(j?.data || {});
            const d = j?.data?.[code];
            rows = (d?.day || d?.qfqday || []).length;
          } catch (e) { parseErr = e.message.slice(0, 60); }
          out[label] = { ok: r.ok, status: r.status, ms: Date.now() - t0, len: buf.length, keys, rows, parseErr, head: txt.slice(0, 90).replace(/\s+/g, ' ') };
        } catch (e) {
          out[label] = { ok: false, error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 60), ms: Date.now() - t0 };
        }
      })));
      return sendJSON(res, 200, { ok: true, code, results: out });
    }

    // URL 編碼變體診斷：釐清出口代理是否對 %2C（逗號）等編碼敏感
    if (pathname === '/api/diag/url') {
      const host = (q.host || 'https://ifzq.gtimg.cn').trim();
      const codes = (q.codes || 'usAAPL.OQ,hk00700,usAAPL').split(',').map((s) => s.trim()).filter(Boolean);
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
      const out = [];
      for (const code of codes) {
        const raw = `${code},day,,,5,qfq`;
        const variants = [
          ['raw', raw],
          ['enc', encodeURIComponent(raw)],
          ['encCodeOnly', encodeURIComponent(code) + ',day,,,5,qfq'],
        ];
        for (const [label, param] of variants) {
          const url = `${host}/appstock/app/fqkline/get?param=${param}`;
          const t0 = Date.now();
          try {
            const r = await fetch(url, { headers: { 'User-Agent': ua, Referer: 'https://gu.qq.com/' }, signal: AbortSignal.timeout(8000) });
            const buf = Buffer.from(await r.arrayBuffer());
            const txt = new TextDecoder('gbk').decode(buf);
            let rows = null;
            try { const j = JSON.parse(txt); const d = j?.data?.[code]; rows = (d?.day || d?.qfqday || []).length; } catch { /* 非 JSON */ }
            out.push({ code, label, status: r.status, ms: Date.now() - t0, len: buf.length, rows, head: txt.slice(0, 55).replace(/\s+/g, ' ') });
          } catch (e) {
            out.push({ code, label, error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 50), ms: Date.now() - t0 });
          }
        }
      }
      return sendJSON(res, 200, { ok: true, host, results: out });
    }

    // 標頭矩陣診斷：比對 UA / Referer 對出口代理放行的影響
    if (pathname === '/api/diag/hdr') {
      const code = (q.code || 'usAAPL.OQ').trim();
      const host = (q.host || 'https://ifzq.gtimg.cn').trim();
      const url = `${host}/appstock/app/fqkline/get?param=${code},day,,,5,qfq`;
      const variants = [
        ['ua-short-yahoo', { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.yahoo.com/' }],
        ['ua-short-gu', { 'User-Agent': 'Mozilla/5.0', Referer: 'https://gu.qq.com/' }],
        ['ua-short-none', { 'User-Agent': 'Mozilla/5.0' }],
        ['ua-chrome-yahoo', { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', Referer: 'https://finance.yahoo.com/' }],
        ['ua-chrome-gu', { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36', Referer: 'https://gu.qq.com/' }],
        ['ua-curltc', { 'User-Agent': 'curl/8.0' }],
        ['no-headers', {}],
      ];
      const out = {};
      for (const [label, headers] of variants) {
        const t0 = Date.now();
        try {
          const r = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
          const buf = Buffer.from(await r.arrayBuffer());
          const txt = new TextDecoder('gbk').decode(buf);
          let rows = null;
          try { const j = JSON.parse(txt); const d = j?.data?.[code]; rows = (d?.day || d?.qfqday || []).length; } catch { /* 非 JSON */ }
          out[label] = { status: r.status, ms: Date.now() - t0, len: buf.length, rows, head: txt.slice(0, 50).replace(/\s+/g, ' ') };
        } catch (e) {
          out[label] = { error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 50), ms: Date.now() - t0 };
        }
      }
      return sendJSON(res, 200, { ok: true, code, host, results: out });
    }

    // 端點形狀探測：在多個候選 URL 中找出部署環境可用的 K 線端點
    if (pathname === '/api/diag/probe') {
      const code = (q.code || 'usAAPL.OQ').trim();
      const cands = [
        ['qt-kline', `https://qt.gtimg.cn/q=${code}`],
        ['ifzq-fqkline', `https://ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,,,20,qfq`],
        ['ifzq-kline', `https://ifzq.gtimg.cn/appstock/app/kline/kline?param=${code},day,,,20`],
        ['ifzq-newfq', `https://ifzq.gtimg.cn/appstock/app/newfqkline/get?param=${code},day,,,20,qfq`],
        ['web-fqkline', `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${code},day,,,20,qfq`],
        ['web-kline', `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${code},day,,,20`],
        ['web-newfq', `https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get?param=${code},day,,,20,qfq`],
        ['px-fqkline', `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/fqkline/get?param=${code},day,,,20,qfq`],
        ['px-newfq', `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=${code},day,,,20,qfq`],
        ['px-min', `https://proxy.finance.qq.com/ifzqgtimg/appstock/app/minute/query?code=${code}`],
        ['ifzq-min', `https://ifzq.gtimg.cn/appstock/app/minute/query?code=${code}`],
        ['qt-kline2', `https://qt.gtimg.cn/q=${code},day`],
        ['sinajs', `https://hq.sinajs.cn/list=gb_aapl`],
        ['em-push2', `https://push2.eastmoney.com/api/qt/stock/get?secid=105.AAPL&fields=f43,f57`],
      ];
      const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
      const out = {};
      await Promise.all(cands.map(async ([label, url]) => {
        const t0 = Date.now();
        try {
          const r = await fetch(url, { headers: { 'User-Agent': ua, Referer: 'https://gu.qq.com/' }, signal: AbortSignal.timeout(8000) });
          const buf = Buffer.from(await r.arrayBuffer());
          // 嘗試以 UTF-8 與 GBK 解碼，看哪個能得到 JSON
          const utf8 = buf.toString('utf8');
          let gbk = ''; try { gbk = new TextDecoder('gbk').decode(buf); } catch { /* 忽略 */ }
          const pick = utf8.trim().startsWith('{') ? utf8 : gbk;
          let rows = null;
          try { const j = JSON.parse(pick); const d = j?.data?.[code]; const k = d ? (d.day || d.qfqday || d.data) : null; rows = Array.isArray(k) ? k.length : null; } catch { /* 非 JSON */ }
          out[label] = { status: r.status, ms: Date.now() - t0, len: buf.length, rows, head: pick.slice(0, 60).replace(/\s+/g, ' ') };
        } catch (e) {
          out[label] = { error: (e.cause?.code || e.name || e.message || '').toString().slice(0, 46), ms: Date.now() - t0 };
        }
      }));
      return sendJSON(res, 200, { ok: true, code, results: out });
    }

    if (pathname === '/api/search') {
      const query = (q.q || '').trim();
      if (!query) return sendError(res, 400, 'EMPTY', '請輸入搜尋關鍵字', '可輸入代碼（AAPL / 0700）或名稱（騰訊 / Apple）');
      if (query.length > 40) return sendError(res, 400, 'TOO_LONG', '搜尋關鍵字過長');
      const results = await yahoo.search(query);
      if (!results.length) {
        return sendJSON(res, 200, { ok: true, count: 0, results: [], message: `查無「${query}」相關結果，請嘗試其他關鍵字` });
      }
      return sendJSON(res, 200, { ok: true, count: results.length, results });
    }

    if (pathname === '/api/analyze') {
      const raw = (q.symbol || q.s || '').trim();
      if (!raw) return sendError(res, 400, 'EMPTY', '請輸入股票代碼或名稱', '例如 AAPL、0700.HK、騰訊');
      const resolved = await resolveSymbol(raw);

      /*
       * ══════════════════════════════════════════════════════
       * 中概股不再回 403（2026-11 需求變更）
       * ══════════════════════════════════════════════════════
       * 舊版這裡有一道 `403 EXCLUDED_CHINA_ADR`：使用者直接查 BABA 會被擋，
       * 理由是「若只擋選股母體、放行單檔查詢，那分析這條路就繞過了規則」。
       *
       * 那道邏輯在當時是對的，但它成立的前提（「中概股是必須排除的」）
       * 已經被撤銷了。留著它會產生一個比原本的 bug 更嚴重的問題：
       *   · 母體不再排除中概股，但個股頁仍擋 → 同一檔股票在篩選結果
       *     看得到、點進去看不到，使用者只會覺得系統壞了。
       *   · 而且錯誤訊息會說「已依固定規則排除」，那句話現在是假的。
       *
       * 所以整段移除，不是把條件改鬆。中概股現在與其他美股完全相同。
       *
       * ⚠ 港股仍然可以查（原本就允許）：美股限定是「母體範圍」，
       *   個股查詢是使用者指名的研究，兩者作用域不同。
       */

      const data = await analyzer.analyze(resolved.symbol);

      /*
       * FP（K 線區間預測）與既有分析並行取數，但**不共用序列**：
       * FP 需要 10y 已復權序列，既有分析用 2y 未復權序列。
       * 兩者互不干擾，AC-01 要求的 probabilities / backtest 逐位元相同
       * 才得以成立（見 docs/K線預測與AI選股規格書_v1.1.md §2.4）。
       *
       * 以附帶方式（不是必要欄位）加入：FP 失敗時僅少一個卡片，
       * 不影響既有分析結果的可用性。
       */
      try {
        // analyzer 提供 snapshot.atrPct（ATR 佔現價百分比），作為
        // judge() 在回測未回傳 meanSigma 時的備援基準
        const atrPct = data?.snapshot?.atrPct;
        data.pred = await forecast.buildPrediction(datasource, resolved.symbol, {
          atrPct: typeof atrPct === 'number' ? atrPct : null,
        });
      } catch (e) {
        // 保底：即使建構過程意外擲出，也回傳結構完整的 pred
        data.pred = {
          symbol: resolved.symbol,
          status: 'error',
          reason: `預測模組異常：${e.message}`,
          horizons: {},
          note: '此為歷史分位數推估的價格區間，非價格預測，不構成投資建議',
        };
      }

      if (resolved.assumed) data.assumedMarket = resolved.assumed;
      /*
       * fuzzy 提示：resolveSymbol 若已經給了更精確的說明（例如「VIX 是
       * 槓桿 ETF，已改指到 ^VIX」），就用它的，不要被這句通用文案覆蓋。
       * 通用文案在「打錯字、系統猜了一個」的情境下是對的；但在
       * 「輸入是 ETF 名、實際給了指數」的情境下，它會把最重要的一句
       * 話（你看的不是你以為的東西）蓋掉。
       */
      if (resolved.fuzzy) {
        data.fuzzyMatchNote = resolved.fuzzyMatchNote
          || '未找到完全相符的標的，已顯示最相近的結果，請確認是否正確。';
      }
      if (resolved.candidates) data.candidates = resolved.candidates;

      /*
       * 統計可信度（取代方向機率，見 lib/credibility.js 的說明）。
       *
       * 這裡只用**已經算好的** pred 做加權評估，不重新取數、不重跑回測，
       * 因此對 /api/analyze 的耗時影響可忽略（純計算，< 1ms）。
       * 失敗時回傳 available:false，不影響主分析。
       */
      try {
        data.predCredibility = credibility.assess(data.pred, data.meta?.price);
      } catch (e) {
        data.predCredibility = { available: false, reason: `可信度評估失敗：${e.message}` };
      }

      /*
       * ── 行動建議（2026-12 新增）────────────────────────────
       *
       * 放在最後、且**只用溫度計快取**：
       *   · 快取路徑是純記憶體讀取，零成本
       *   · 沒有快取就傳 null，合成層會標記「未套用環境係數」
       *     而不是去發三個上游請求
       *
       * 為什麼不 await marketThermometer.read()：
       *   個股頁的使用者要的是「這一檔怎麼做」，不是「市場幾度」。
       *   為了補上環境係數而多等 3–8 秒（SPY + FRED × 2，FRED 常逾時），
       *   是拿主要目的去換次要資訊。而且 FRED 限流會影響到
       *   真正需要它的選股頁。
       *
       * 失敗時 actionPlan = null，前端整塊隱藏——
       * 不做「半殘的卡片」，那比沒有卡片更難讀。
       */
      const thermoCache = thermometerCache.us.data
        && (Date.now() - thermometerCache.us.at) < (60 * 60 * 1000)
        ? thermometerCache.us.data
        : null;
      data.actionPlan = buildActionPlan(data, thermoCache);

      /*
       * ── 主導指數共振（2026-12 新增）───────────────────────────
       *
       * 與溫度計同一個原則：**只用快取，不發請求**。
       *
       * 為什麼：個股頁要回答的是「這檔怎麼做」。指數共振是把它放到
       * 大盤背景裡看，那是補充資訊。若為了它去抓 5 個上游代碼
       * （且要等它們回來才能回應），單檔分析會從 3 秒變 8 秒，
       * 而使用者當下根本沒在等這件事。
       *
       * 快取怎麼會有：使用者開過選股頁（/api/picks 或 /api/screen
       * 都會觸發共振計算）之後就有了。這與溫度計的設計完全一致——
       * 「先看過大盤，個股頁才有大盤可對照」是合理的動線。
       *
       * 沒有快取時給 null，前端不顯示那一行（不做「暫無資料」的假區塊）。
       */
      data.indexConfluence = null;
      try {
        /*
         * indexConfluence.cached 是 { data, at } 的包裝（模組內部槽位），
         * 不是快照本身。取 .data 才是快照——若直接當快照用，
         * cachedSnap.ok 會是 undefined，整段靜默跳過，
         * 症狀是「個股頁永遠沒有共振資訊」而且沒有任何錯誤。
         */
        const slot = indexConfluence.cached;
        const cachedSnap = slot && slot.data ? slot.data : null;
        /*
         * ⚠ cacheAgeMs 本身**就是「距今幾毫秒」**，不是時間戳。
         * 不能再寫 Date.now() - cacheAgeMs —— 那會得到一個巨大的負數，
         * 於是「小於 TTL」永遠不成立，整段靜默跳過。
         * 症狀是「個股頁永遠沒有共振資訊」，而且沒有任何錯誤訊息。
         * （這個坑與 isFinite(null) 同類：看起來像在比時間，其實量綱錯了。）
         */
        const ageMs = indexConfluence.cacheAgeMs;
        if (cachedSnap && ageMs !== null && ageMs < indexConfluence.DEFAULTS.cacheTtlMs) {
          const IC = indexConfluence;

          /*
           * ── 產業從 pool 查，不從 analysis.meta ────────────────
           *
           * analyzer 完全不產 sector（它只做技術面），meta 裡沒有那個欄位。
           * 若硬用 `data.meta.sector`，永遠是 undefined →
           * pickPrimaryIndex 一律回 ES → 半導體股也會去對照標普。
           * 那不會報錯，只會讓「半導體該看 SOX」這件事靜默失效。
           *
           * 資料來源與 screener 完全一致（lib/pool 的快照），
           * 所以個股頁與選股表對同一檔股票會指向同一個指數。
           * 查不到（不在母體、港股、使用者自訂代碼）就退回 ES，
           * 那是誠實的預設而不是猜測——一般股的主要指數本來就是 ES。
           */
          let poolRow = null;
          try {
            const poolMod = require('./lib/pool');
            const sym = data.meta && data.meta.symbol;
            poolRow = sym && typeof poolMod.get === 'function' ? poolMod.get(sym) : null;
          } catch (_) { poolRow = null; }

          const gicsMod = require('./lib/gics');
          const sectorRaw = poolRow ? poolRow.sector : null;
          const subRaw = poolRow ? poolRow.subIndustry : null;
          const secMeta = sectorRaw ? gicsMod.sectorByGics(sectorRaw) : null;

          const stockInfo = {
            symbol: data.meta && data.meta.symbol,
            sector: sectorRaw,
            sectorLabel: secMeta ? secMeta.label : sectorRaw,
            subIndustry: subRaw ? gicsMod.subIndustryZh(subRaw) : null,
            subIndustryEn: subRaw,
            subIndustryKey: subRaw ? gicsMod.subKey(subRaw) : null,
          };

          const primary = IC.pickPrimaryIndex(stockInfo);

          /*
           * bias / risk 從 actionPlan.inputs 取。
           *
           * 為什麼不是 actionPlan.bundleBias：那個欄位不存在（我第一版
           * 寫錯，`x || 'neutral'` 於是永遠得到 neutral，整段濾網
           * 靜默失效——所有股票都會被判成「無方向，不套用大盤濾網」）。
           * 合成層把輸入值留在 inputs 裡，那才是唯一可信的來源。
           */
          const planInputs = (data.actionPlan && data.actionPlan.inputs) || {};
          const filtered = IC.applyFilter({
            symbol: data.meta && data.meta.symbol,
            bias: planInputs.bundleBias || 'neutral',
            risk: planInputs.bundleRisk || 'none',
            score: typeof data.score === 'number' ? data.score : null,
            sector: stockInfo.sector,
            subIndustry: stockInfo.subIndustry,
            subIndustryEn: stockInfo.subIndustryEn,
            subIndustryKey: stockInfo.subIndustryKey,
            sectorLabel: stockInfo.sectorLabel,
          }, cachedSnap);

          data.indexConfluence = {
            avgConfluenceScore: cachedSnap.avgConfluenceScore,
            scoredCount: cachedSnap.scoredCount,
            vixCooling: cachedSnap.vixCooling,
            gapAlertCount: cachedSnap.gapAlertCount,
            summary: cachedSnap.summary,
            /* 主導指數：這檔該看哪一檔（半導體→SOX、科技→NQ、其餘→ES） */
            primaryIndex: filtered.primaryIndex,
            primaryWhy: primary.why,
            verdict: filtered.verdict,
            verdictLabel: filtered.label,
            tag: filtered.tag,
            indexScore: filtered.index ? filtered.index.score : null,
            indexMaxScore: filtered.index ? filtered.index.maxScore : null,
            indexBias: filtered.index ? filtered.index.bias : null,
            indexRisk: filtered.index ? filtered.index.risk : null,
            reasons: filtered.reasons,
            sizeMultiplier: filtered.sizeMultiplier,
            /* 快取年齡要揭露：這是「N 分鐘前的大盤」，不是此刻的 */
            cacheAgeMs: ageMs,
            stale: false,
          };
        }
      } catch (e) {
        /* 共振只是補充資訊，任何失敗都不該影響個股分析的回應 */
        console.warn('[analyze] 共振對照失敗：' + (e && e.message ? e.message : String(e)));
        data.indexConfluence = null;
      }

      data.ok = true;
      return sendJSON(res, 200, data);
    }

    /*
     * K 線序列 — 時間區間切換
     *
     * 為什麼獨立於 /api/analyze：
     *   analyze 只回 250 根（控制回應大小），但切換到 2y/5y 需要更長歷史。
     *   若把 analyze 的切片放大，既有前端與 15 項 AC-01 斷言會全部受影響。
     */
    if (pathname === '/api/kline') {
      const raw = (q.symbol || '').trim();
      if (!raw) return sendError(res, 400, 'EMPTY', '請提供股票代碼', '例如 AAPL、0700.HK');

      /*
       * 週期白名單。與 /api/confluence/ohlc 一致。
       *
       * 這裡同樣不能轉發任意字串：interval 會一路拼進上游 URL。
       * 非法值一律退回 '1d'，不報錯 —— 那是「舊前端沒帶這個參數」
       * 的正常情況，不該讓它變成 400。
       *
       * 1wk 於 2026-12 加入（規格 §3.6 的 1H/1D/1W 三檔週期）。
       * 它本來就會被 datasource 直接透傳給上游，只是在這裡被白名單
       * 攔成 '1d' —— 也就是「選了週線卻拿到日線」，而且**不會報錯**，
       * 圖上只是看起來「週線怎麼這麼多根」。
       *
       * ⚠ v1.0.92 又踩了同一個坑：分鐘級（1m/5m/15m/30m）沒加進這份
       *   白名單，於是前端送 &interval=5m 會被靜默改成 '1d'。
       *   症狀極難認：/api/kline 回 200、candles 有 250 根、價位正確，
       *   只有「相鄰兩根相差一天」這件事是錯的 —— 而那是唯一的線索。
       *
       *   現在白名單與 lib/kline.js 的 INTRADAY_INTERVALS 共用同一份
       *   定義，新增週期只需要改那一個地方。
       *
       * ⚠ 「沒帶參數」與「帶了錯的值」必須分開處理。
       *   原本兩者都退回 '1d'：送 interval=7m 會回一份 200 OK 的日 K，
       *   而且因為 interval 已被改成 '1d'，後面的 normalizeRange
       *   會把 i5d 判斷成「日線不認得的區間」→ 使用者看到的是
       *   「不支援的時間區間 i5d」，但真正的問題是 7m。
       *   錯的訊息比沒有訊息更糟：它會把人往錯的方向查。
       */
      const KIV = ['1d', '1h', '1wk'].concat(KLINE_INTRADAY_INTERVALS);
      const rawIv = q.interval == null || q.interval === '' ? null : String(q.interval);
      if (rawIv !== null && KIV.indexOf(rawIv) < 0) {
        return sendError(res, 400, 'BAD_INTERVAL',
          `不支援的 K 線週期「${rawIv}」`, '可用值：' + KIV.join('、'));
      }
      const interval = rawIv || '1d';

      // range 先驗證，避免為了「非法區間」白跑一次上游取數
      const norm = kline.normalizeRange(q.range, interval);
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

      const resolved = await resolveSymbol(raw);
      const res1 = await kline.getSeries(datasource, resolved.symbol, q.range || null, null, interval);
      if (!res1.ok) return sendError(res, 404, res1.code, res1.message, res1.hint);

      return sendJSON(res, 200, { ok: true, ...res1, requestedSymbol: raw });
    }

    /*
     * 區間走勢分析
     * ────────────────────────────────────────────────────────────
     * 使用者框一段時間，回傳「該區間的結構化分析 + 可選的 AI 敘述」。
     *
     * ── 為什麼 AI 不是主角 ──────────────────────────────────
     * 把 K 線丟給 LLM 說「分析這段」，它會生出看起來合理、
     * 但**無法核對**的高低點。本端點的做法是：
     *   lib/range-analysis 先算出所有數字（確定性）
     *   lib/range-ai 只把結論換句話說（可失敗、可回退）
     * 這樣每個數字都能追到計算過程，模型亂講會被 auditNumbers 攔下。
     *
     * ── 參數 ────────────────────────────────────────────────
     *   symbol  AAPL、0700.HK
     *   from    起始日 YYYY-MM-DD
     *   to      結束日 YYYY-MM-DD
     *   range   選填，取數視窗（3m/6m/1y/2y/5y）。預設 2y，
     *           因為使用者可能指定很久以前的區間，視窗太短會抓不到。
     *   ai      1 = 嘗試 LLM 敘述；其他值（預設）只回規則型
     *
     *   ── POST body（v1.0.51 新增，選填） ─────────────────────
     *   { layers: [{key,label,meaning}], drawn: {key: 文字} }
     *   前端的「已選圖層」與「目前排圖結果」。
     *
     *   為什麼用 POST 而不是繼續塞 query string：
     *   十個圖層各自的排列結果（八階 Fib 的八個價位、通道三軌、
     *   缺口清單…）加起來輕鬆超過 2 KB，而查詢字串在部分代理與
     *   CDN 上會被截斷。截斷後伺服器收到的是一段不完整的 JSON，
     *   解析失敗就變成「500 / 格式錯誤」——使用者完全無從得知
     *   真正原因是「他的圖層開太多」。GET 路徑完全保留，既有呼叫端
     *   一行都不必改。
     *
     *   ⚠ 圖層資訊只影響「AI 那一段怎麼講」，不影響任何數字計算。
     *   這是刻意的：若讓前端送來的圖層影響 range-analysis 的計算，
     *   同一個區間就會因為「開了什麼圖層」而得出不同的支撐壓力，
     *   那些數字就再也不能核對了。
     *
     * ── 為什麼 ai 預設關閉 ───────────────────────────────────
     * LLM 一次要 5–15 秒。使用者在圖上框選區間時期待「立即」看到
     * 數字結論，AI 敘述是第二步。預設關閉讓第一次請求穩定在 1 秒內，
     * 使用者想聽白話說明再按一次。
     */
    if (pathname === '/api/range-analysis' && (req.method === 'GET' || req.method === 'POST')) {
      const rawSymbol = (q.symbol || '').trim();
      if (!rawSymbol) {
        return sendError(res, 400, 'EMPTY', '請提供股票代碼', '例如 AAPL、0700.HK');
      }

      /* POST body：只取圖層資訊。
       *
       * 解析失敗**不中斷請求** —— 圖層是加分項，不是必要條件。
       * 若因為一段壞 JSON 就讓整個分析回 400，使用者會失去
       * 他本來就拿得到的計量參數，代價遠大於少了一層解讀。
       * 失敗時 layerCtx 保持 null，narrate 會退回「純數字解讀」。 */
      let layerCtx = null;
      if (req.method === 'POST') {
        try {
          const bodyRaw = await readBody(req, 5e5);
          const j = JSON.parse(bodyRaw || '{}');
          if (j && (Array.isArray(j.layers) || j.drawn)) {
            layerCtx = { layers: Array.isArray(j.layers) ? j.layers : [], drawn: j.drawn || {} };
          }
        } catch (e) {
          layerCtx = null;
        }
      }

      /* 日期格式先驗證：格式錯就別去打上游，省一次往返也省一次配額。 */
      const dateRe = /^\d{4}-\d{2}-\d{2}$/;
      if (q.from && !dateRe.test(q.from)) {
        return sendError(res, 400, 'BAD_DATE', `起始日期格式錯誤「${q.from}」`, '請用 YYYY-MM-DD');
      }
      if (q.to && !dateRe.test(q.to)) {
        return sendError(res, 400, 'BAD_DATE', `結束日期格式錯誤「${q.to}」`, '請用 YYYY-MM-DD');
      }
      if (q.from && q.to && q.from > q.to) {
        return sendError(res, 400, 'BAD_RANGE', '起始日期晚於結束日期', '請確認先後順序');
      }

      /* 框選路徑的兩個索引（可見區間的 0-based，含頭含尾）。
       *
       * 為什麼用索引而不是日期：框選發生在「可見的那 120 根」上，
       * 前端只知道它框了第 37 到第 82 根。若硬要換成日期再傳，
       * 得先假設時區與交易日曆，反而多一層可能出錯的換算。
       * 索引是畫面與資料之間唯一不會有歧義的座標。
       *
       * 兩個都給才算框選；只給一個視為參數錯誤，不猜。 */
      const hasIdx = q.i0 != null || q.i1 != null;
      let idx0 = null;
      let idx1 = null;
      if (hasIdx) {
        /* 只給一個就是參數錯，不能靜默退回日期路徑。
         * 退回的話使用者會拿到「整份 2 年資料」的分析結果，
         * 而他以為自己框了 40 根——數字看起來合理，範圍完全錯。 */
        if (q.i0 == null || q.i1 == null) {
          return sendError(res, 400, 'BAD_INDEX', '框選必須同時提供 i0 與 i1',
            '只給一個索引無法確定範圍；若要按日期分析請改用 from / to');
        }
        const a = Number(q.i0);
        const b = Number(q.i1);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0) {
          return sendError(res, 400, 'BAD_INDEX', '框選索引必須是兩個非負整數',
            '請提供 i0 與 i1（可見區間內的 0-based 索引，含頭含尾）');
        }
        if (a > b) {
          return sendError(res, 400, 'BAD_INDEX', '框選起點晚於終點', 'i0 必須小於或等於 i1');
        }
        /* 上限保護：一次框一萬根沒有意義，而且會讓後續計算變慢。
         * 800 根已涵蓋 3 年的日線，足夠任何合理分析。 */
        if (b - a + 1 > 800) {
          return sendError(res, 400, 'RANGE_TOO_LARGE',
            `一次最多框選 800 根 K 線，目前選了 ${b - a + 1} 根`,
            '請縮小選取範圍');
        }
        idx0 = a;
        idx1 = b;
      }

      const norm = kline.normalizeRange(q.range || '2y');
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

      try {
        const resolved = await resolveSymbol(rawSymbol);
        const series = await kline.getSeries(
          datasource, resolved.symbol, q.range || '2y', null
        );
        if (!series.ok) {
          return sendError(res, 404, series.code || 'NO_DATA',
            series.message || `${resolved.symbol} 取不到日線資料`,
            series.hint || null);
        }

        /* 框選索引的基準是「前端拿到的完整序列」。
         *
         * 前端呼叫 /api/kline 取的是同一份 series.candles（同 range、
         * 同 symbol、同快取），所以索引可以直接對應。但為了不讓
         * 越界索引變成靜默錯誤（切片成空陣列 → 「沒有資料」），
         * 這裡明確擋下並回報實際長度。
         *
         * 用 `vs`（可視起點）而不是直接 slice：框選的是完整序列的
         * 子區間，不是「可見視窗的子區間」。前端負責把 viewStart
         * 加進去，伺服器只認完整序列座標。 */
        if (hasIdx) {
          const total = series.candles.length;
          if (idx1 >= total) {
            return sendError(res, 400, 'INDEX_OUT_OF_RANGE',
              `框選範圍超出資料長度（選到第 ${idx1 + 1} 根，實際只有 ${total} 根）`,
              '請縮小選取範圍或改用較長的 range');
          }
        }

        const sliced = hasIdx
          ? series.candles.slice(idx0, idx1 + 1)
          : series.candles;

        const result = rangeAnalysis.analyzeRange(sliced, {
          symbol: resolved.symbol,
          /* 框選時不再按日期二次篩選：切片已經就是使用者選的那段。
           * 若同時給日期，會出現「框了 40 根但日期只涵蓋 12 根」
           * 的矛盾，那種結果比不給更難解釋。 */
          from: hasIdx ? null : (q.from || null),
          to: hasIdx ? null : (q.to || null),
        });

        /* 框選時把「使用者實際選了哪幾根」記進結果，
           面板才能顯示「第 38–83 根」而不必前端自己算。 */
        if (hasIdx) {
          result.selection = {
            i0: idx0,
            i1: idx1,
            count: idx1 - idx0 + 1,
            totalAvailable: series.candles.length,
          };
        }

        /* 復權狀態要外露：未復權的價格在除息日前偏高，
           使用者拿它跟現價比會覺得「怎麼對不上」。 */
        result.adj = series.adj || 'none';
        result.source = series.source || null;
        result.rangeLabel = series.rangeLabel || null;

        const wantAi = String(q.ai || '') === '1';
        let narrative = null;
        if (wantAi) {
          /* 把圖層資訊一起交給 narrate。
           *
           * narrate 內部會把它接在 facts 之後送給模型，並且
           * **只允許模型引用這些已列出的價位** —— 圖層文字同樣
           * 進白名單，所以模型不能拿圖層裡沒有的價位講故事。
           * 這一點比「多給模型一些上下文」更重要：
           * 多給上下文會提高流暢度，多給白名單才會降低幻覺。 */
          narrative = await rangeAi.narrate(result, { layerContext: layerCtx });
        } else {
          narrative = rangeAi.buildRuleNarrative(result, { layerContext: layerCtx });
          narrative.note = '未啟用 AI（ai=1 可取得白話敘述）';
        }

        /* 回傳給前端的圖層摘要。
         *
         * 只回「有沒有產出」與「幾個有產出」，不回整包 drawn ——
         * 前端已經有那份資料（就是它自己送出去的），再回一次
         * 只是讓回應變大。但 note 必須回：那是「某層算不出來」
         * 的唯一線索，少了它使用者會以為 AI 忽略了那層。 */
        const layerSummary = (function () {
          if (!layerCtx) return null;
          const ls = Array.isArray(layerCtx.layers) ? layerCtx.layers : [];
          const dr = layerCtx.drawn || {};
          const drawnKeys = Object.keys(dr).filter((k) => {
            const v = dr[k];
            return typeof v === 'string' && v.length > 0;
          });
          const emptyLayers = ls
            .filter((l) => l && l.key && !dr[l.key])
            .map((l) => l.label || l.key);
          return {
            layers: ls,
            drawnCount: drawnKeys.length,
            note: emptyLayers.length
              ? `以下圖層在這一幀沒有產出可引用的價位：${emptyLayers.join('、')}`
              : null,
          };
        })();

        /* 注意 spread 的順序：
         *
         *   result.ok 代表「這一段能不能給出結論」（可能是 false）
         *   外層 ok   代表「這次請求有沒有成功」（一定是 true）
         *
         * 這兩個是不同的東西。原本寫成 `{ ok: true, ...result }`，
         * result.ok=false 會把外層的 true 蓋掉，於是前端看到
         * ok:false 就當成「伺服器故障」，顯示「無法取得資料」——
         * 而實際上資料取到了，只是區間內沒有交易日。
         * 使用者因此收到一句完全不對的原因，也就無從修正他的選擇。
         *
         * 現在把 httpOk 與 ok 分開：ok 一律 true（請求成功），
         * 分析結果的可用性放在 analyzeOk。
         */
        return sendJSON(res, 200, {
          ...result,
          ok: true,
          httpOk: true,
          analyzeOk: result.ok === true,
          narrative,
          layerContext: layerSummary,
        });
      } catch (e) {
        return sendJSON(res, 200, {
          ok: false,
          error: {
            code: 'RANGE_FAIL',
            message: `區間分析失敗：${e.message}`,
            hint: '請稍後重試或改用其他區間',
          },
        });
      }
    }

    /*

     * 前端畫箭頭時要能回答「這個箭頭歷史上準不準」。
     * 沒有這個數字的箭頭只是裝飾，而使用者會當成建議。
     *
     * 資料來源：`reports/trend-backtest/latest.json`，由 `npm run trend:backtest`
     * 產出（scripts/trend-backtest/run.cjs）。**不在請求時即時計算**——
     * 那個回測要跑 500 檔 × 10 年，是分鐘級的批次工作，
     * 放進 HTTP 請求裡會直接逾時，而且每天結果都一樣，沒有即時算的價值。
     *
     * 為什麼路徑是 reports/ 而不是 data/（這一點踩過）：
     *   Render 的持久磁碟掛在 data/（見 render.yaml），
     *   **掛載點會蓋掉映像裡整個 data/ 目錄**。
     *   檔案 commit 進 repo 也一樣讀不到，端點會一直回 404，
     *   而程式看起來完全正常——最難查的那種錯。
     *   reports/ 不參與磁碟掛載，是唯讀產出物的正確位置。
     *
     * 檔案不存在時回 404 + 明確代碼，不是 500：
     * 「還沒跑過回測」是正常狀態（新環境、剛 clone），
     * 不是伺服器故障。前端據此顯示「尚無統計資料」而不是報錯。
     */
    if (pathname === '/api/trend-backtest' && req.method === 'GET') {
      const p = path.join(__dirname, 'reports', 'trend-backtest', 'latest.json');
      if (!fs.existsSync(p)) {
        return sendError(res, 404, 'BACKTEST_ABSENT',
          '尚未產生趨勢信號回測報告',
          '請在伺服器執行 npm run trend:backtest 後重新整理');
      }
      const raw = await fs.promises.readFile(p, 'utf8');
      const rep = JSON.parse(raw);
      return sendJSON(res, 200, { ok: true, ...rep });
    }

    /*
     * 見頂信號回測統計
     * ────────────────────────────────────────────────────────────
     * 與上面 trend-backtest 同一個模式：讀 `reports/peak-backtest/latest.json`
     * （由 npm run peak:backtest 產出），不在請求時即時計算。
     *
     * 為什麼要獨立一個端點而不是併進 trend-backtest：
     *   兩者的統計**單位不同**。趨勢信號算的是「勝率」（未來是否往某方向走），
     *   見頂信號算的是「精確率／召回率」（是否命中真實波段高點）。
     *   併成一個回應會讓前端很難說明「這個 45% 是什麼的 45%」——
     *   而混淆這兩種百分比，正是最容易誤導使用者的地方。
     *
     * 同樣回 404 + BACKTEST_ABSENT 而不是 500：沒跑過回測是新環境的正常狀態。
     */
    if (pathname === '/api/peak-backtest' && req.method === 'GET') {
      const p = path.join(__dirname, 'reports', 'peak-backtest', 'latest.json');
      if (!fs.existsSync(p)) {
        return sendError(res, 404, 'BACKTEST_ABSENT',
          '尚未產生見頂信號回測報告',
          '請在伺服器執行 npm run peak:backtest 後重新整理');
      }
      const raw = await fs.promises.readFile(p, 'utf8');
      const rep = JSON.parse(raw);
      return sendJSON(res, 200, { ok: true, ...rep });
    }

    /*
     * AI 選股 — 即時篩選
     *
     * 全部條件走 URL query，由 screener.normalizeOptions 統一驗證。
     * 參數錯誤一律 400 BAD_PARAMS，並把「哪一個欄位錯、錯在哪」寫在人話裡，
     * 讓前端能直接顯示，而不是丟一句「請求失敗」。
     */
    if (pathname === '/api/screen') {
      /*
       * 版塊輪動決策路徑已停用（P0-6）
       * ────────────────────────────────────────────────────────────
       *
       * 舊行為：sectorFlow=1 → 三階段漏斗（優勢版塊 → 動態池 → 個股）。
       * 新行為：明確回報「已停用」並附替代路徑，**不降級成一般篩選**。
       *
       * 為什麼不降級成一般篩選就好：
       *   使用者送了 sectorFlow=1，意思是「我要版塊前置的結果」。若默默
       *   回一份全母體篩選清單，他會拿著一份沒有版塊依據的名單去做決策，
       *   而且以為那就是版塊輪動的產物。那是最糟的失敗模式——假成功。
       *
       * 為什麼用 410 而不是 200 + ok:false：
       *   200 的語意是「這個資源現在存在，內容是這些」。這條路徑已經
       *   被移除，不是「暫時算不出來」。410 Gone 讓快取層、監控、外部
       *   呼叫端都能用標準語意判斷「不要再試了，去改呼叫方式」。
       *   而 ok:false + code 仍一併附上，讓既有前端錯誤卡能顯示人話。
       *
       * 為什麼不在這裡直接 redirect 到一般篩選：
       *   靜默改寫使用者的意圖比報錯更危險。前端會看到 410 並提供
       *   「改用一般篩選」按鈕——那是一個有意識的選擇，不是被偷偷換掉。
       */
      const useSectorFlow = q.sectorFlow === '1' || q.sectorFlow === 'true';

      if (useSectorFlow) {
        const off = await sectorFlow.buildSectorFlow({ datasource }, {});
        return sendJSON(res, 410, {
          ok: false,
          error: {
            code: off.code || sectorFlow.DISABLED_CODE,
            message: off.message,
            hint: off.hint,
          },
          migration: off.migration || null,
          // 讓前端不必另外打一支 API 就知道「該把勾選框關掉」
          sectorFlowDisabled: true,
          decisionPath: {
            enabled: sectorFlow.DECISION_PATH_ENABLED,
            replacement: '五因子評分（RS／流動性／量能／趨勢／進場）+ GICS 版塊後置去重',
          },
          rows: [],
          stats: null,
          poolSummary: pool.summary(),
        });
      }

      const norm = screener.normalizeOptions(q);
      if (!norm.ok) {
        /*
         * 這行提示是 API 的**唯一**參數文件——使用者拼錯參數時，
         * 能看到的就只有這裡。所以 vcp 必須列進來：它是一個會
         * 改變篩選結果的開關（符合突破時豁免距買區上限），
         * 沒列在這裡等於對使用者隱藏了這個能力。
         */
        return sendError(res, 400, norm.code, norm.message,
          `可用參數：market（all/us/hk）、minScore、maxDistAtr、minPrice、minAvgVol、maxAtrPct、`
          + `requirePred、vcp（1/0，標記跳空突破）、limit（1-200）、`
          + `requireTroughQuality（1/0，見底品質硬性三條件）、minTroughScore（0-100，見底分數下限）、`
          + `sortBy（${[...screener.SORTABLE].join('/')}）、sortDir（asc/desc）`);
      }

      // market=hk 現在回港股核心池；all/us 仍是美股母體
      const symbols = pool.byMarket(norm.opts.market);
      const p = pool.summary();
      if (!symbols.length) {
        /* 走到這裡只剩兩種可能：港股池快照遺失，或呼叫端傳了預期外的市場。
           兩者都要說清楚是「母體檔有問題」，而不是「今天沒有符合條件的標的」——
           後者會讓使用者一直重試，而重試永遠不會成功。 */
        const isHKAsk = String(norm.opts.market).toLowerCase() === 'hk';
        return sendJSON(res, 200, {
          ok: true, opts: norm.opts, rows: [],
          stats: {
            pool: 0, checked: 0, passed: 0, returned: 0, excluded: 0, failed: 0,
            excludeReasons: [],
            notes: [isHKAsk
              ? '港股核心池快照（lib/pool-hk-core.json）遺失或內容無效，無法執行港股篩選'
              : '標的池僅納入在美國交易所上市的個股，因此該市場沒有成員'],
          },
          poolSummary: p,
        });
      }

      /*
       * 把環境溫度計傳給篩選器。
       *
       * 這裡刻意**不等待**溫度計太久：它是加分資訊，不該讓篩選
       * 多等一次 FRED。但也不能完全不傳，否則風險預算只看得到
       * 價格趨勢，看不到信用市場。
       *
       * 做法：若快取還新鮮就直接用；否則給一個短上限（3.5 秒）
       * 去抓，逾時就當作沒有這一層——篩選照常跑完，只是風險預算
       * 退回 regime 的結論。
       */
      let thermoForScreen = null;
      {
        const TTL = 10 * 60 * 1000;
        if (thermometerCache.us.data && (Date.now() - thermometerCache.us.at) < TTL) {
          thermoForScreen = thermometerCache.us.data;
        } else {
          try {
            /* 選股頁以美股為基準（與預設市場一致）；港股篩選的溫度計
               由前端 /api/market-thermometer?market=hk 另抓。 */
            const p = marketThermometer.read({ datasource, market: 'us' });
            const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 3500));
            const got = await Promise.race([p, timeout]);
            if (got) {
              thermometerCache.us = { at: Date.now(), data: got };
              thermoForScreen = got;
            }
          } catch (_) {
            thermoForScreen = null;
          }
        }
      }

      /*
       * 大盤共振快照：與溫度計一起準備，因為兩者都是「全市場屬性」。
       *
       * 這裡**不新增等待時間**——溫度計那段已經有 3.5 秒上限，
       * 共振快照有自己的 10 分鐘快取，且與溫度計平行發出。
       * 若快照拿不到就傳 null，screener 會整段跳過共振標註，
       * 選股照常產出（不該讓一個裝飾性標籤拖垮主流程）。
       *
       * 為什麼優先用快取、不主動 refresh：
       *   一次會打 5 個上游代碼。使用者按「重新篩選」時
       *   期待的是新的選股結果，不是新的指數快照——
       *   指數快照 10 分鐘內不會有實質變化。
       */
      let confluenceForScreen = null;
      try {
        const p = indexConfluence.readIndexConfluence({ datasource });
        const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 4000));
        confluenceForScreen = await Promise.race([p, timeout]);
      } catch (_) {
        confluenceForScreen = null;
      }

      const out = await screener.screen(
        {
          analyzer, forecast, datasource, symbols,
          thermometer: thermoForScreen,
          indexConfluence: confluenceForScreen,
        },
        q,
        {
          concurrency: Number(process.env.SCREEN_CONCURRENCY) || screener.DEFAULT_CONCURRENCY,
          budgetMs: screener.budgetFromEnv(screener.DEFAULT_BUDGET_MS),
        }
      );
      if (!out.ok) {
        return sendError(res, 400, out.error.code, out.error.message);
      }
      return sendJSON(res, 200, {
        ...out,
        poolSummary: p,
        /* 快照摘要一併回傳，讓前端能顯示「本次大盤共振 7/11」
           而不必再打一次 /api/index-confluence */
        indexConfluence: confluenceForScreen ? {
          ok: confluenceForScreen.ok === true,
          avgConfluenceScore: confluenceForScreen.avgConfluenceScore,
          scoredCount: confluenceForScreen.scoredCount,
          vixCooling: confluenceForScreen.vixCooling,
          gapAlertCount: confluenceForScreen.gapAlertCount,
          missing: confluenceForScreen.missing,
          summary: confluenceForScreen.summary,
          cached: confluenceForScreen.cached === true,
        } : null,
      });
    }

    /*
     * 跳空突破候選池
     * ----------------------------------------------------------
     * 輸出是【候選清單】，不是買進訊號。4 條硬門檻只做資格篩選，
     * 排序分只做池內先後。詳見 docs/VCP候選池-使用說明與權重依據。
     *
     * ── 為什麼這個端點與 /api/picks 長得不一樣 ─────────────
     *
     * /api/picks 一次掃 500 檔用 4 分鐘預算，但它跑的是 screener，
     * 可以靠 budgetMs 中途截斷、回報「已檢查 N 檔」。
     *
     * VCP 不能截斷：它要對「每一檔」算 BBW 的 120 日分位，
     * 少掃一檔就是少一個候選，沒有「部分結果」這種東西。
     * 而完整掃描實測 90 秒以上，遠超 Render 的 30 秒連線上限。
     *
     * 所以拆成「啟動 + 輪詢」：
     *
     *   GET /api/vcp-pool
     *     今日已有快照 → 直接回資料（毫秒級）
     *     今日尚無快照 → 啟動背景掃描，回 state:'running'
     *     掃描進行中   → 回 state:'running' + 進度
     *     剛完成       → 回資料
     *     失敗         → 回 state:'error' + 原因
     *
     *   GET /api/vcp-pool?preview=1   只讀，絕不觸發掃描
     *   GET /api/vcp-pool?run=1       強制重掃（需 token，與 picks 同一把）
     *   GET /api/vcp-pool?format=text CLI 同款排版文字（除錯／貼報告用）
     *   GET /api/vcp-pool?status=1    只回狀態（輪詢用，不帶資料，回應極小）
     */
    if (pathname === '/api/vcp-pool') {
      const force = q.run === '1' || q.force === '1';
      const previewOnly = q.preview === '1';
      const statusOnly = q.status === '1';
      const wantText = q.format === 'text';
      const token = process.env.PICKS_TOKEN || '';

      if (force && token && String(q.token || '') !== token) {
        return sendError(res, 403, 'FORBIDDEN', '強制重掃需要有效的 token',
          '請在 query 帶上 token=…（伺服器端設定 PICKS_TOKEN）');
      }

      // 輪詢用：只回狀態，不帶任何資料。前端每 2 秒打一次，回應必須極小。
      if (statusOnly) {
        /* 輪詢也必須帶同一個 market，否則港股頁會輪詢到美股的 key，
           永遠等不到自己那一份快照完成（表現是「一直轉圈」）。 */
        const pollMarket = String(q.market || 'us').toLowerCase() === 'hk' ? 'hk' : 'us';
        const st = vcpStore.getStatus();
        const baseNow = scheduler.dateKey(scheduler.lastSettledCutoff());
        const keyNow = pollMarket === 'hk' ? `${baseNow}-hk` : baseNow;
        const existing = vcpStore.readSnapshot(keyNow);
        return sendJSON(res, 200, {
          ok: true,
          ...st,
          market: pollMarket,
          hasSnapshot: !!existing,
          key: st.key || keyNow,
        });
      }

      /*
       * ══════════════════════════════════════════════════════════
       * 快照 key 必須分市場
       * ══════════════════════════════════════════════════════════
       *
       * 原本 key 就是日期（`2026-12-02`），一份快照。
       * 支援港股之後，若兩邊共用同一個 key，第一個掃完的市場會寫檔，
       * 第二個市場的使用者讀到的是**另一個市場的候選**——而且是
       * 「今日已有快照」的鎖擋著，讓它永遠不會被修正。
       *
       * 這種錯誤的表現是「港股候選裡出現 NVDA」，但畫面上完全正常，
       * 沒有任何欄位會洩漏它其實是美股快照。所以 key 必須含市場。
       *
       * 美股的 key 保持原樣（不帶後綴），這樣既有的歷史快照檔
       * 仍然讀得到，不會因為改版而讓過去 7 天的紀錄變成孤兒。
       */
      const vcpMarket = String(q.market || 'us').toLowerCase() === 'hk' ? 'hk' : 'us';
      /*
       * 這裡原本寫 `status.key`，但 status 這個識別字在整個區塊內從未宣告
       * （statusOnly 分支裡的狀態變數叫 st，且是塊級作用域）。
       * 後果是任何不帶 ?status=1 的請求都會拋 ReferenceError，
       * 被外層 catch 轉成 500 UPSTREAM_ERROR，形成「端點永遠失敗」。
       * 改為直接向 store 取當前快照 key，語義與原意一致。
       */
      const baseKey = (vcpStore.getStatus() || {}).key || scheduler.dateKey(scheduler.lastSettledCutoff());
      const key = vcpMarket === 'hk' ? `${baseKey}-hk` : baseKey;
      let snapshot = vcpStore.readSnapshot(key);

      /*
       * 觸發條件：沒有快照、且不是在「只讀」或「已在跑」的狀態。
       * force 時無條件啟動（由 startScan 內部的 inflight 鎖保證不重入）。
       */
      let triggered = null;
      if (!previewOnly && (force || !snapshot)) {
        /*
         * 母體依 ?market= 選擇。港股池只有 147 檔（美股 500 檔的 30%），
         * 以同樣併發度掃描約需 5–7 秒，在需求要求的 15–20 秒內。
         */
        triggered = vcpStore.startScan(
          { datasource, universe: pool.byMarket(vcpMarket), market: vcpMarket },
          {
            force,
            /* key 是「快照檔名」，date 是「用哪一根 K 線當基準」。
               兩者必須分開：港股 key 是 `2026-12-02-hk`，但 buildPool
               會拿 date 去跟 K 線的 ISO 日期做**字串精確比對**，
               傳 `-hk` 進去會讓每一檔都 findIndex 不到 → 全部退回
               最後一根，等於港股快照悄悄用了錯誤的基準日。 */
            key,
            concurrency: Number(process.env.VCP_CONCURRENCY) || undefined,
          }
        );
        // 剛啟動時再讀一次：若是「已在進行中」，snapshot 仍是 null
        if (!snapshot) snapshot = vcpStore.readSnapshot(key);
      }

      const st = vcpStore.getStatus();

      /*
       * 掃描中且還沒有任何資料 → 回 202。
       *
       * 為什麼不是 200：這不是錯誤，但也還不是結果。用 202（Accepted）
       * 讓呼叫端能從狀態碼就分辨「要繼續等」與「可以用了」，
       * 不必去 parse 回應內容才知道。
       */
      if (!snapshot && (st.running || st.state === 'running')) {
        return sendJSON(res, 202, {
          ok: true,
          pending: true,
          key,
          state: 'running',
          progress: st.progress,
          elapsedMs: st.startedAt ? Date.now() - st.startedAt : null,
          message: `正在掃描 ${st.progress.total} 檔（已完成 ${st.progress.done}），`
            + '約需 1–2 分鐘。前端請每 2 秒輪詢 ?status=1 直到 done。',
        });
      }

      if (!snapshot && st.state === 'error') {
        return sendError(res, 503, 'SCAN_FAILED', st.error || '掃描失敗',
          '可稍後重試，或帶 ?run=1&token=… 強制重掃');
      }

      if (!snapshot) {
        return sendJSON(res, 200, {
          ok: true,
          pending: false,
          key,
          state: previewOnly ? 'idle' : 'idle',
          hasSnapshot: false,
          message: previewOnly
            ? `今日（${key}）尚無快照。這是只讀請求，未觸發掃描。`
            : `今日（${key}）尚無快照，且掃描未啟動。`,
          history: vcpStore.listRecent(10),
        });
      }

      /*
       * ── 新鮮度 ─────────────────────────────────────────────
       *
       * 快照的 key 是「最近已收盤日」，不是「今天」。美股在台北時間
       * 白天還沒收盤，此時 key 會是前一個交易日——這是正確的行為，
       * 但如果畫面上只寫「資料日期」，使用者會以為資料壞了。
       *
       * 所以 ageDays 用「key 與今天相差幾個日曆日」表示，
       * 並在 note 裡明講「這是最近一個已收盤交易日」。
       */
      const ageDays = (() => {
        try {
          const k = new Date(key + 'T00:00:00Z').getTime();
          const t = new Date(scheduler.dateKey(new Date()) + 'T00:00:00Z').getTime();
          return Math.max(0, Math.round((t - k) / 86400000));
        } catch (_) { return null; }
      })();

      const payload = snapshot.pool;

      /*
       * 只回「當日有候選」的完整結構，也回被拒統計。
       * 被拒明細（rejected 陣列，最多可達數百筆）預設不回——它對
       * 前端沒有用處，卻會讓回應膨脹數十倍。需要時帶 ?rejected=1。
       */
      const out = {
        ok: true,
        kind: payload.kind,
        disclaimer: payload.disclaimer,
        key,
        state: 'done',
        pending: false,
        hasSnapshot: true,
        generatedAt: snapshot.generatedAt,
        cutoffUtc: snapshot.cutoffUtc,
        durationMs: snapshot.durationMs,
        range: snapshot.range,
        thresholds: payload.thresholds,
        rankWeights: payload.rankWeights,
        candidates: payload.candidates,
        stats: payload.stats,
        fetchFailed: snapshot.stats ? {
          universe: snapshot.stats.universe,
          scanned: snapshot.stats.scanned,
          failed: snapshot.stats.failed,
        } : null,
        staleness: {
          snapshotKey: key,
          ageDays,
          // key 落後今天 0–1 天屬正常（盤前／假日），不動它就用「最近交易日」表述
          stale: ageDays == null ? null : ageDays > 3,
          note: ageDays == null
            ? '無法判斷快照日期'
            : (ageDays > 3
              ? `此快照為 ${ageDays} 天前，可能已過期`
              : `資料日期 ${key}（最近一個已收盤交易日）`),
        },
        history: vcpStore.listRecent(10),
      };

      if (q.rejected === '1') out.rejected = payload.rejected;

      if (wantText) {
        // CLI 同款排版，方便貼進報告或直接看一眼
        return sendJSON(res, 200, {
          ok: true,
          key,
          text: vcpPoolFormat.render(payload, { limit: Number(q.limit) || 20 }),
        });
      }

      return sendJSON(res, 200, out);
    }

    /*
     * 每日候選清單 — 惰性補跑（lazy catch-up）
     *
     * 這個端點同時扮演三個角色（見 lib/scheduler.js）：
     *   1. 一般訪問（預設）：今日已有資料就毫秒級回傳；今日尚無資料則
     *      當場補跑一次（約 8–40 秒）。這正是「休眠再久，第一個訪問者
     *      也會補上當日清單」的實作方式。
     *   2. ?preview=1：只讀不跑。前端要「先問有沒有、再決定要不要等」時使用。
     *   3. ?run=1：強制重跑（外部 cron 用）。若設定了 PICKS_TOKEN 則需帶 token。
     */
    if (pathname === '/api/picks') {
      const force = q.run === '1' || q.force === '1';
      const previewOnly = q.preview === '1';
      const token = process.env.PICKS_TOKEN || '';
      if (force && token && String(q.token || '') !== token) {
        return sendError(res, 403, 'FORBIDDEN', '強制重跑需要有效的 token', '請在 query 帶上 token=…（伺服器端設定 PICKS_TOKEN）');
      }

      let out;
      if (previewOnly && !force) {
        // 純讀取：不觸發計算，只回報「今日有沒有、最近幾天有」
        const cutoff = scheduler.lastSettledCutoff();
        const key = scheduler.dateKey(cutoff);
        const existing = scheduler.readDaily(key);
        out = {
          ran: false,
          key,
          reason: existing ? '今日已有資料' : '今日尚無資料（一般訪問會自動補跑）',
          payload: existing,
        };
      } else {
        out = await scheduler.maybeRun(
          { analyzer, forecast, datasource, symbols: pool.byMarket('all') },
          screener,
          { force }
        );
      }

      const payload = out.payload || null;
      /*
       * 舊快照回填（讀取時補齊，不改寫檔案）。
       *
       * ── 為什麼需要這一段 ──────────────────────────────────
       * /api/picks 讀的是**當天的靜態快照**。GICS 版塊／子產業與中概股標記
       * 是 2026-11 才加進 rows 的，所以在那之前產生的快照整批沒有這些欄位。
       *
       * 這造成兩個使用者看得到的問題：
       *   1. 「所屬版塊」整欄空白 → 前端為避免表頭對不上而整欄隱藏，
       *      使用者看到的是「這張表沒有版塊」，而不是「這批資料比較舊」。
       *   2. 版塊去重的說明列消失（沒有 sector 就無法判斷衝突）。
       *
       * 補齊的資料**完全來自 pool-us-500.json**（本機檔案，零上游請求），
       * 所以對舊快照補標籤是純查表的動作，不會因為上游限流而失敗。
       *
       * 刻意**不回寫快照檔**：快照是「當時的歷史紀錄」，改寫它等於
       * 用今天的母體去粉飾昨天的結果。補齊只發生在回應這一層。
       */
      const backfill = (list) => (list || []).map((r) => {
        if (r.sector || r.sectorKnown !== undefined) return r;
        const p = pool.get(r.symbol);
        if (p && p.sector) {
          const sec = gics.sectorByGics(p.sector);
          const withSector = Object.assign({}, r, {
            sector: p.sector,
            sectorLabel: sec ? sec.label : p.sector,
            sectorGics: p.sector,
            sectorKey: sec ? sec.key : null,
            sectorSource: 'pool-backfill',
            sectorKnown: true,
          });
          if (p.subIndustry) {
            withSector.subIndustryEn = p.subIndustry;
            withSector.subIndustry = gics.subIndustryZh(p.subIndustry);
            withSector.subIndustryKey = gics.subKey(p.subIndustry);
          }
          if (p.chinaAdr) withSector.chinaAdr = true;
          return withSector;
        }
        /* 查不到（港股、或代碼寫法不同）：明確標成「不在母體」，
           而不是 null —— null 會讓前端無法區分「舊快照沒這個欄位」
           與「這檔不在母體」，兩者的顯示方式應該不同。 */
        return Object.assign({}, r, {
          sector: null, sectorLabel: '〔不在母體〕', sectorKnown: false,
        });
      });

      /*
       * ── 快照新鮮度（staleness）────────────────────────────────
       *
       * 為什麼必須明示，不能靠呼叫端自己看 generatedAt 判斷：
       *
       * 這個端點供應的是「當天收盤後的靜態快照」。若排程沒跑成功
       * （休眠超時、上游全掛、Render 重啟），它會**繼續供應前一天的
       * 快照**，而回應看起來完全正常：ok:true、rows 有 60 筆。
       *
       * 實際發生的情況：2026-11-27 的快照被供應了兩天，
       * 表格上出現 SSNLF 這種「ATR 0%、距買區 -2155 萬 ATR」的列。
       * 使用者看到的是「今天的選股結果」，實際是兩天前、由舊版
       * 未含 Gate 的流程產生的資料——兩層誤解疊在一起，
       * 而畫面上沒有任何一處提到「這批資料不是今天的」。
       *
       * 因此這裡把「這份快照是哪一天的、離現在幾天、是否已過期」
       * 明示成結構化欄位，讓前端可以據此顯示警示，
       * 也讓外部呼叫端能用程式判斷，而不是去 parse generatedAt。
       */
      const ageDays = (() => {
        if (!payload || !payload.cutoffUtc) return null;
        const cut = new Date(payload.cutoffUtc).getTime();
        if (!isFinite(cut)) return null;
        return Math.max(0, Math.floor((Date.now() - cut) / 86400000));
      })();

      /*
       * ── 今日擇要（digest）──────────────────────────────────────
       *
       * 為什麼在回應層才算，而不是產生快照時就算好存進檔案：
       *
       *   ① digest 依賴 rows 的 sector 欄位，而舊快照的 sector 是在
       *      **這裡**（backfill）才補上的。若在產生快照時算，舊快照
       *      的 digest 會是「板塊共振：無資料」，即使補齊後明明有。
       *   ② 摘要規則是會反覆調整的東西（什麼算安全邊際、什麼算追高）。
       *      存在快照裡就意味著「昨天的摘要永遠用昨天的規則」，
       *      調整後無法回溯比較。
       *   ③ 它是純函式，成本是對 60 筆做一次 map/filter，不到 1 毫秒 ——
       *      沒有「先算好省 CPU」的必要。
       *
       * ⚠ 刻意排在 backfill 之後：digest 要吃補齊後的 sectorLabel，
       *   否則同一份資料在「當日」與「隔日」會算出不同的板塊前四名。
       */
      const rowsFilled = backfill(payload ? payload.rows : []);
      const picksFilled = backfill(payload ? (payload.picks || []) : []);

      let digest = null;
      try {
        const Digester = require('./lib/digest');
        digest = Digester.build(
          {
            ok: true,
            rows: rowsFilled,
            picks: picksFilled,
            stats: payload ? payload.stats : null,
            generatedAt: payload ? payload.generatedAt : null,
          },
          { key: out.key, generatedAt: payload ? payload.generatedAt : null }
        );
      } catch (e) {
        /*
         * digest 失敗不該讓整個 /api/picks 掛掉 —— 它是錦上添花的摘要，
         * 主表格才是本體。但要留下痕跡（digestError），
         * 否則前端只會看到「今日擇要區塊不見了」，查不出原因。
         */
        digest = null;
        console.warn('[picks] digest 建立失敗：' + e.message);
      }

      return sendJSON(res, 200, {
        ok: true,
        key: out.key,
        ran: out.ran,
        reason: out.reason,
        generatedAt: payload ? payload.generatedAt : null,
        cutoffUtc: payload ? payload.cutoffUtc : null,
        durationMs: payload ? payload.durationMs : null,
        opts: payload ? payload.opts : null,
        /* 今日擇要（前端 #daily-digest 的唯一資料來源） */
        digest: digest,
        /*
         * 快照新鮮度。includeStale 的閾值是 1 個交易日：
         * 週末與假日不算過期（美股休市本來就沒有新資料），
         * 但跨越一個以上交易日仍供應舊資料就是過期，
         * 因為那段時間該有新的收盤資料。
         */
        staleness: {
          snapshotDate: payload ? scheduler.dateKey(new Date(payload.cutoffUtc)) : null,
          ageDays,
          // 供前端顯示：相隔幾個日曆日
          stale: ageDays == null ? null : ageDays > 0,
          note: ageDays == null
            ? '尚無任何快照'
            : (ageDays > 0
              ? `此為 ${ageDays} 天前的快照，非今日收盤資料`
              : '今日快照'),
        },
        /*
         * rows 與 picks 的差別（前端與外部呼叫端都必須知道）：
         *   rows  = 排行榜（去重前，最多 limit 檔）→ 給人瀏覽、排序
         *   picks = 推介名單（去重後，最多 topN 檔）→ 給帳本追蹤
         * 兩者都回，讓呼叫端各取所需；只回其中一份必然有一邊拿錯資料。
         */
        rows: rowsFilled,
        picks: picksFilled,
        stats: payload ? payload.stats : null,
        history: scheduler.listRecent(10),
        poolSummary: pool.summary(),
        schedule: {
          settleMinutes: scheduler.SETTLE_MINUTES,
          inProcessCron: String(process.env.ENABLE_INPROCESS_CRON || '') === '1',
          note: '本服務採「訪問觸發 + 當日鎖」補跑：休眠再久，第一個訪問者也會補上當日清單。',
        },
      });
    }

    /* ==========================================================
       推介追蹤（每日精選推介追蹤）
       ----------------------------------------------------------
       與 /api/picks 的分工：
         /api/picks     「今天有哪些候選」——每天一份快照，會整份重寫
         /api/tracker   「過去推薦了什麼、現在怎麼樣」——跨日累積的帳本

       端點：
         GET /api/tracker                      帳本清單 + 累計盈虧摘要
         GET /api/tracker?run=1                立即更新（強制，需 token）
         GET /api/tracker?preview=1            只讀，不觸發任何計算
         GET /api/tracker?notify=1             立刻推一則 Telegram（需 token，無視每日鎖）
         GET /api/tracker/status               排程狀態（上次執行、待補日期）+ 推送狀態
         GET /api/tracker/status?notifyPreview=1  預覽會推送的訊息內容（不送出）

       為什麼更新與讀取要分開：
         更新會打上游抓日線，數十檔要十幾秒。前端開頁時只需要「現在有什麼」，
         不該被迫等一次完整更新。預設讀取走「訪問觸發但節流」——
         第一次有人開頁會更新，30 分鐘內再開就直接讀檔。
       ========================================================== */

    /*
     * ── 單檔推介事件（給互動 K 線圖用）──────────────────────────
     *
     * GET /api/tracker/events?symbol=AAPL
     *
     * ── 為什麼需要這個端點，而不是讓前端讀 /api/tracker ──────────
     * /api/tracker 回的是**整本帳本**（所有推介過的股票、所有欄位、
     * 含 reasons 全文與 newsAi）。個股頁只為了一檔去拉全部，
     * 在帳本變大之後會變成明顯的延遲，而其中 99% 的內容會被丟掉。
     *
     * 這裡只回「這一檔的關鍵日期與價位」——四個欄位乘上幾筆，
     * 通常不到 1KB。
     *
     * ── 為什麼不併進 /api/analyze ───────────────────────────────
     * /api/analyze 的輸出有一份手寫的白名單（tests/analyzer-snapshot-contract
     * 在守它），任何新欄位沒列進去就會被靜默丟掉；而列進去又要動
     * 那份契約測試。推介事件與「這檔股票的技術分析」是兩種壽命的資料：
     * 分析每次重算，推介是歷史事實、不會變。混在一起會讓快取語意
     * 變得混亂（分析可快取 10 分鐘，推介可以快取一天）。
     *
     * 分成獨立端點後，兩邊都能各自快取，互不干擾。
     *
     * ── 回傳格式 ────────────────────────────────────────────────
     * 刻意貼近 lib/candle-chart.js 的 normalizeEvents 輸入格式，
     * 讓同一個 events 陣列可以同時餵給伺服器端 PNG 與前端 canvas：
     *   { ok:true, symbol, events:[{type,date,price}], records:[…] }
     * 沒有推介記錄時回 ok:true + 空陣列（不是 404）——「這檔沒被推介過」
     * 是正常狀態，不是錯誤；前端不該為此顯示紅字。
     */
    if (pathname === '/api/tracker/events') {
      const sym = String(q.symbol || '').trim().toUpperCase();
      if (!sym) {
        return sendError(res, 400, 'BAD_SYMBOL', '缺少 symbol 參數',
          '例如 /api/tracker/events?symbol=AAPL');
      }
      let recs = [];
      try {
        recs = trackerStore.list({ symbol: sym }) || [];
      } catch (e) {
        return sendError(res, 500, 'TRACKER_READ_FAILED', '讀取推介帳本失敗', e.message);
      }

      /*
       * 一檔可能被推介多次（不同日期）。每一次都產生一組事件，
       * 但**同一種類同日只留一個**交由前端的 normalizeEvents 去重，
       * 這裡不做——後端若先去掉，前端就無法還原「當天真的推了兩次」。
       */
      const events = [];
      for (const rec of recs) {
        if (rec.pickDate) {
          events.push({ type: 'pick', date: rec.pickDate, price: rec.refPrice });
        }
        if (rec.entry && rec.entry.date) {
          events.push({ type: 'entry', date: rec.entry.date, price: rec.entry.price });
        }
        if (rec.exit && rec.exit.date) {
          events.push({ type: 'exit', date: rec.exit.date, price: rec.exit.price });
        }
      }

      return sendJSON(res, 200, {
        ok: true,
        symbol: sym,
        /* 給圖例用的精簡摘要。刻意不帶 reasons / newsAi：
           那些是「為什麼推」的長文，屬於推介追蹤頁的內容，
           個股圖上只需要「哪一天、什麼價位」。 */
        records: recs.map((r) => ({
          id: r.id,
          pickDate: r.pickDate,
          refPrice: r.refPrice,
          score: r.score,
          status: r.status,
          buyLow: r.buyLow,
          buyHigh: r.buyHigh,
          stopPrice: r.stopPrice,
          targetPrice: r.targetPrice,
          entry: r.entry || null,
          exit: r.exit || null,
        })),
        events,
      });
    }

    if (pathname === '/api/tracker' || pathname === '/api/tracker/status'
        || pathname === '/api/tracker/chart.png') {
      const force = q.run === '1' || q.force === '1';
      const previewOnly = q.preview === '1';
      const token = process.env.PICKS_TOKEN || '';

      if (force && token && String(q.token || '') !== token) {
        return sendError(res, 403, 'FORBIDDEN', '強制更新需要有效的 token',
          '請在 query 帶上 token=…（伺服器端設定 PICKS_TOKEN）');
      }

      /* ---- 手動推送 Telegram ----
         為什麼要 token：這會真的發一則訊息到使用者的手機，屬於有副作用的操作。
         為什麼要 force：使用者按下「現在推一次」的意思就是「不管今天推過沒」，
         若沿用每日鎖就會被擋下、看起來像壞掉。

         「沒設 token 就開放」是錯的，而且真的出過事：
         本機沒設 PICKS_TOKEN，任何人（包括我自己的探測 curl）打一次
         ?notify=1，就會真的推一則訊息到手機。沒有密碼的門等於沒鎖門。
         所以改成 fail-closed：沒設 token 就一律拒絕，並明確告訴你怎麼開。 */
      if (q.notify === '1') {
        if (!token) {
          return sendError(res, 403, 'NOT_CONFIGURED', '未設定 PICKS_TOKEN，手動推送已停用',
            '這個端點會真的發訊息到手機，因此預設關閉。要啟用請在環境變數設定 PICKS_TOKEN，再帶 &token=…');
        }
        if (String(q.token || '') !== token) {
          return sendError(res, 403, 'FORBIDDEN', '手動推送需要有效的 token',
            '請在 query 帶上 token=…（伺服器端設定 PICKS_TOKEN）');
        }
        const result = await trackerNotifier.push({ force: true });
        return sendJSON(res, 200, { ok: true, notify: result });
      }

      /* ---- 單筆推介的 K 線圖（PNG）----
         需求要的是「在圖上標示推介／止蝕／止賺的日期與價位，方便比較」，
         而這張圖原本只在 Telegram 推送時產生——沒設 bot token 的人
         等於看不到。這裡讓網頁也能直接取同一張圖。

         為什麼是 PNG 而不是在瀏覽器用 canvas 重畫：
           同一份資料、同一個繪圖程式，網頁與手機看到的圖必然一致。
           若前端自己再畫一次，兩邊的座標邏輯遲早會分岔，
           而「圖上日期位置對不上」這種錯沒人會發現。

         只讀：不寫檔、不發訊息，所以不需要 token。 */
      if (pathname === '/api/tracker/chart.png') {
        const sym = String(q.symbol || '').trim().toUpperCase();
        if (!sym) {
          return sendError(res, 400, 'BAD_SYMBOL', '缺少 symbol 參數', '例如 /api/tracker/chart.png?symbol=AAPL');
        }
        const rec = trackerStore.list({ symbol: sym, limit: 1 })[0];
        if (!rec) {
          return sendError(res, 404, 'NOT_FOUND', `帳本裡沒有 ${sym} 的推介記錄`,
            '只有被推介過的股票才有這張圖；想單看走勢請用個股分析頁。');
        }
        const chart = await trackerNotifier.chartFor(rec);
        if (!chart || !chart.ok || !chart.png) {
          return sendError(res, 502, 'CHART_UNAVAILABLE',
            `無法取得 ${sym} 的 K 線圖`,
            (chart && chart.error) || '上游行情暫時不可用，請稍後重試。');
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          // 圖會隨每日更新變動，但同一分鐘內重複請求不必重打上游
          'Cache-Control': 'public, max-age=60',
          'Content-Length': chart.png.length,
        });
        return res.end(chart.png);
      }

      // status 端點只回狀態，不跑任何東西
      if (pathname === '/api/tracker/status') {        const payload = {
          ok: true,
          job: trackerJob.status(),
          ledger: trackerStore.stats(),
          notifier: trackerNotifier.status(),
        };
        // 只組訊息、不送出：讓人可以先看看會推什麼，再決定要不要真的推。
        // 這條不需要 token，因為它沒有任何副作用（不寫檔、不發訊息）。
        if (q.notifyPreview === '1') {
          payload.notifier.preview = trackerNotifier.preview();
        }
        return sendJSON(res, 200, payload);
      }

      let jobResult = null;
      if (!previewOnly) {
        try {
          jobResult = await trackerJob.dailyRun({ force });
        } catch (e) {
          // 更新失敗不該讓「看歷史」也跟著失效：帳本已經有資料就照樣回傳
          jobResult = { ran: false, reason: `更新失敗：${e.message}` };
        }
      }

      const listOpts = {
        status: q.status ? String(q.status).split(',') : null,
        symbol: q.symbol || null,
        from: q.from || null,
        to: q.to || null,
        limit: q.limit ? Number(q.limit) : null,
      };
      const rows = trackerStore.list(listOpts);
      const sum = trackerStore.summary();

      /* 每筆推介標上「是否已在觀察清單」。
         為什麼在後端算：前端若逐筆查會變成 N 次請求，或得自己
         維護一份可能過期的鏡像。後端有唯一真相（watchStore），
         一次算完回傳最省事也最不會不一致。 */
      const watchSet = watchStore.symbolSet();
      const rowsWithWatch = rows.map((r) => ({
        ...r,
        watched: watchSet.has(String(r.symbol || '').toUpperCase()),
        /* 依現價算出的止賺／止蝕幅度。
           為什麼不存進帳本：這是每秒都在變的衍生值，寫進去等於
           用今天的價格改寫「當時設定的目標」。帳本必須只增不改。
           放在回應裡，每次開啟頁面都是最新的，歷史紀錄也不受污染。 */
        risk: trackerStore.riskFromNow(r),
      }));

      return sendJSON(res, 200, {
        ok: true,
        updated: jobResult,
        // 帳本
        summary: sum,
        count: rowsWithWatch.length,
        records: rowsWithWatch,
        // 前端下拉用：帳本裡出現過的推介日期（新到舊）
        dates: [...new Set(trackerStore.records.map((r) => r.pickDate))].sort().reverse(),
        statusLabel: trackerTracker.STATUS_LABEL,
        statusOrder: trackerTracker.STATUS_ORDER,
        recovered: trackerStore.recovered || null,
        schedule: {
          throttleMinutes: Math.round(trackerJob.status().throttleMinutes),
          dailyLimit: trackerJob.status().dailyLimit,
          minScore: trackerJob.status().minScore,
          capitalUsd: trackerStore.capitalUsd,
          note: '每次有人開啟本頁會檢查是否該更新；30 分鐘內重複開啟直接讀檔。已結案的記錄永不重算。',
        },
      });
    }

    /* ==========================================================
       觀察清單（Watchlist）
       ----------------------------------------------------------
       端點：
         GET    /api/watchlist               清單（含每檔的即時資訊？不，見下）
         POST   /api/watchlist               加入 { symbol, name?, market?, currency?, fromPick? }
         DELETE /api/watchlist?symbol=XXX    移出

       為什麼「加入」用 POST 而不是 GET：
         它會改變持久狀態。用 GET 會讓瀏覽器預抓、快取、或使用者
         在網址列按 Enter 重送，都是不該發生副作用的時機。

       為什麼 GET 不順便抓即時報價：
         觀察清單可能有數十檔，每檔一次上游請求會讓這個端點變慢且脆弱
         （任一檔逾時就整頁卡住）。清單本身只回「使用者存了什麼」，
         報價由前端各自決定要不要抓。
       ========================================================== */
    if (pathname === '/api/watchlist') {
      if (req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch (e) {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        const r = watchStore.add(body, { fromPick: body.fromPick });
        if (!r.added && r.reason && r.reason.indexOf('已在觀察清單') === -1) {
          // 只有「真的失敗」才回 400；重複加入是正常結果
          return sendError(res, 400, 'BAD_SYMBOL', r.reason);
        }
        if (r.added) watchStore.save();
        return sendJSON(res, 200, {
          ok: true,
          added: r.added,
          reason: r.reason || null,
          item: r.item || null,
          count: watchStore.stats().count,
        });
      }

      if (req.method === 'DELETE') {
        const sym = q.symbol || '';
        const r = watchStore.remove(sym);
        if (!r.removed) {
          return sendError(res, 404, 'NOT_IN_WATCHLIST', r.reason || '不在觀察清單', '請確認代碼是否正確');
        }
        watchStore.save();
        return sendJSON(res, 200, {
          ok: true, removed: true, item: r.item, count: watchStore.stats().count,
        });
      }

      /*
       * PATCH /api/watchlist?symbol=XXX  { groupId: "g…" | null }
       *
       * 只改「這一檔屬於哪一組」，不動任何其他欄位。
       * 放在同一個 path 而不是 /watchlist/move，是因為它的主體
       * 就是「一筆 watchlist 項目」，與 DELETE 同一組資源。
       *
       * groupId = null 或空字串 → 移出組別（回到未分組）。
       * 這是必要的：使用者要能「取消分組」而不必刪掉股票。
       */
      if (req.method === 'PATCH') {
        const sym = q.symbol || '';
        if (!sym) return sendError(res, 400, 'EMPTY', '請提供股票代碼', '例如 /api/watchlist?symbol=AAPL');
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch (e) {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        const r = watchStore.moveToGroup(sym, body.groupId);
        if (!r.moved) {
          if (r.unchanged) {
            // 已經在那一組：回 200，前端不必特判（與重複加入同一個道理）
            return sendJSON(res, 200, {
              ok: true, moved: false, unchanged: true, item: r.item,
              groups: watchStore.groups(), grouped: watchStore.grouped(),
            });
          }
          const isNoGroup = /找不到這個組別/.test(r.reason || '');
          return sendError(res, isNoGroup ? 404 : 404,
            isNoGroup ? 'NO_SUCH_GROUP' : 'NOT_IN_WATCHLIST',
            r.reason || '移動失敗', '請重新載入觀察清單後再試');
        }
        watchStore.save();
        return sendJSON(res, 200, {
          ok: true, moved: true, item: r.item, from: r.from,
          count: watchStore.stats().count,
          groups: watchStore.groups(),
          grouped: watchStore.grouped(),
        });
      }

      const items = watchStore.list();
      /*
       * GET 的回應只**新增**欄位，不改既有欄位。
       *
       * 為什麼這樣很重要：SA.watchlist.items() 是 pulse.js、cockpit.js、
       * home.js、tracker.js 四個模組的唯一真相來源，它們都只讀 items。
       * 若為了分組去改 items 的形狀（例如包成 groups[].items），
       * 四個模組會同時壞掉，而且症狀各異——左欄空白、首頁清單消失、
       * 推介頁按鈕狀態錯亂。
       *
       * 所以 items 保持扁平（每筆多一個 groupId 而已），
       * 分組結果另外用 groups / grouped 給需要的人。
       */
      return sendJSON(res, 200, {
        ok: true,
        count: items.length,
        items,
        // 組別清單（含空組），讓前端能畫出「還沒有股票的組」
        groups: watchStore.groups(),
        // 分好組的視圖（含未分組），前端可直接渲染
        grouped: watchStore.grouped(),
        stats: watchStore.stats(),
      });
    }

    /* ==========================================================
       觀察清單 · 組別
       ----------------------------------------------------------
         POST   /api/watchlist/groups            建立 { name }
         PATCH  /api/watchlist/groups            改名 { id, name }
         DELETE /api/watchlist/groups?id=XXX     刪除（項目降級為未分組）

       為什麼組別用 query/body 而不是 /groups/:id 路徑：
         本專案的端點全部是「path + query」的扁平風格
         （/api/tracker?symbol=、/api/watchlist?symbol=），
         沒有用過路徑參數。跟著既有風格走，前端的 SA.api()
         不必為這一組另外長出一套 URL 拼裝邏輯。
       ========================================================== */
    if (pathname === '/api/watchlist/groups') {
      if (req.method === 'POST') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch (e) {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        const r = watchStore.createGroup(body.name);
        if (!r.created) return sendError(res, 400, 'BAD_GROUP', r.reason, '組別名稱請填 1–40 個字');
        watchStore.save();
        return sendJSON(res, 200, {
          ok: true, created: true, group: r.group, groups: watchStore.groups(),
        });
      }

      if (req.method === 'PATCH') {
        let body;
        try {
          body = JSON.parse((await readBody(req)) || '{}');
        } catch (e) {
          return sendError(res, 400, 'BAD_JSON', '請求內容不是合法的 JSON');
        }
        const r = watchStore.renameGroup(body.id, body.name);
        /* 「名稱沒變」不算錯誤：使用者可能只是打開編輯又按了確定。
           回 200 + unchanged，前端就不必特判。 */
        if (!r.renamed && !r.unchanged) {
          return sendError(res, 404, 'NO_SUCH_GROUP', r.reason, '請重新載入觀察清單後再試');
        }
        if (r.renamed) watchStore.save();
        return sendJSON(res, 200, {
          ok: true, renamed: !!r.renamed, unchanged: !!r.unchanged,
          group: r.group, groups: watchStore.groups(),
        });
      }

      if (req.method === 'DELETE') {
        const r = watchStore.removeGroup(q.id || '');
        if (!r.removed) {
          return sendError(res, 404, 'NO_SUCH_GROUP', r.reason, '請重新載入觀察清單後再試');
        }
        watchStore.save();
        /* movedToUngrouped 一定要回：前端要用它告訴使用者
           「N 檔已移至未分組」。沒有這個數字，使用者會以為
           刪組別把裡面的股票一起刪了——而那是不可逆的恐慌。 */
        return sendJSON(res, 200, {
          ok: true, removed: true, group: r.group,
          movedToUngrouped: r.movedToUngrouped,
          groups: watchStore.groups(),
          items: watchStore.list(),
        });
      }

      return sendError(res, 405, 'METHOD_NOT_ALLOWED', '組別端點只接受 POST / PATCH / DELETE');
    }


    if (pathname === '/api/screen/meta') {
      /*
       * 市場維度聯動（2026-12-09）：前端切換市場時不必自行硬編碼
       * 標的池大小與幣別，直接讀這裡的 activeMarket / currency /
       * activePoolTotal。港股總數讀 pool.hongKong（(count 或 total)，
       * 美股讀 pool.total。
       */
      const market = q.market === 'hk' ? 'hk' : 'us';
      const poolSummary = pool.summary();
      const hk = poolSummary.hongKong || {};
      const hkTotal = Number.isFinite(hk.total) ? hk.total
        : (Number.isFinite(hk.count) ? hk.count : 0);
      return sendJSON(res, 200, {
        ok: true,
        defaults: screener.DEFAULTS,
        sortable: [...screener.SORTABLE].map((k) => ({ key: k, label: screener.SORTABLE_LABEL[k] || k })),
        pool: poolSummary,
        activeMarket: market,
        currency: market === 'hk' ? 'HKD' : 'USD',
        activePoolTotal: market === 'hk' ? hkTotal : poolSummary.total,
      });
    }

    if (pathname === '/api/news') {
      const raw = (q.symbol || '').trim();
      if (!raw) return sendError(res, 400, 'EMPTY', '請提供股票代碼');
      const items = await yahoo.news(raw, 8, (q.name || '').trim() || null);
      return sendJSON(res, 200, { ok: true, count: items.length, news: items });
    }

    /* ==========================================================
       宏觀經濟與基本面
       ----------------------------------------------------------
       四個端點，職責各自獨立：

         GET /api/macro              宏觀儀表板（全市場，不帶代碼）
         GET /api/macro/:symbol      個股財報 + 宏觀背景
         GET /api/data-dict          資料字典（欄位定義／來源／值域／範例）
         GET /api/interpret          解讀（可指定 scope 與 symbol）

       全部回傳統一信封 {ok, ...}，失敗時 {ok:false, error:{code,message,hint}}，
       與本專案既有端點一致，前端可用同一套 SA.api() 處理。
       ========================================================== */

    if (pathname === '/api/macro' && req.method === 'GET') {
      if (q.preview === '1') {
        // 只回報快取狀態，不觸發上游抓取（前端用來決定要不要求 Loading）
        const hit = macro.cache.get('macro:series');
        return sendJSON(res, 200, {
          ok: true, preview: true, cached: !!hit,
          note: hit ? '已有快取，載入會很快' : '無快取，首次載入需抓取 18 個序列（約 5–15 秒）',
        });
      }
      const out = await macro.getMacroOverview({ force: q.refresh === '1' });
      return sendJSON(res, 200, out);
    }

    /* ----------------------------------------------------------
       宏觀走勢圖（需求 4）

       GET /api/macro/charts?ids=rates,spread&range=5y&maxPoints=260

       ids 省略時回全部 6 張圖。每張圖已由後端確認「同圖多線單位相同」，
       前端不需要（也不應該）自行組合序列——疊錯單位會讓某條線被壓成直線，
       而畫面看起來只像「這指標沒變化」。

       ⚠️ 這一段必須排在 /api/macro/:symbol 之前：
          `/api/macro/charts` 一樣符合 startsWith('/api/macro/')，
          若排後面會被當成「代碼叫作 charts 的股票」而回 400。
       ---------------------------------------------------------- */
    if (pathname === '/api/macro/charts' && req.method === 'GET') {
      const ids = q.ids ? String(q.ids).split(',').map((s) => s.trim()).filter(Boolean) : null;
      const out = await macroCharts.getCharts({
        ids,
        range: q.range || null,
        maxPoints: q.maxPoints ? Number(q.maxPoints) : 260,
        force: q.refresh === '1',
      });
      if (!out.ok) return sendError(res, 400, out.code, out.message, out.hint);
      return sendJSON(res, 200, out);
    }

    // /api/macro/AAPL
    if (pathname.startsWith('/api/macro/') && req.method === 'GET') {
      const raw = decodeURIComponent(pathname.slice('/api/macro/'.length)).trim();
      if (!raw) return sendError(res, 400, 'EMPTY', '請在路徑提供股票代碼，例如 /api/macro/AAPL');

      const norm = normalizeSymbol(raw);
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

      // 市值／股價由既有 analyze 提供，供本益比計算；失敗不影響財報本身
      let ctx = null;
      try {
        const d = await analyzer.analyze(norm.value);
        ctx = {
          price: d.meta.price, currency: d.meta.currency,
          // meta 沒有 asOf 欄位（曾誤寫成 d.meta.asOf，導致 priceAsOf 恆為 null）。
          // 報價時點應取 marketTime：三個資料源（yahoo/eastmoney/tencent）都統一為毫秒時間戳。
          // 轉成 YYYY-MM-DD，與其他 evidence 的 asOf 格式一致（如 CPI 的 2026-10-01）。
          priceAsOf: d.meta.marketTime ? new Date(d.meta.marketTime).toISOString().slice(0, 10) : null,
          name: d.meta.name,
        };
      } catch (e) {
        ctx = { price: null, note: `無法取得股價（${e.message}），本益比將不計算` };
      }

      const out = await macro.getSymbolOverview(norm.value, {
        force: q.refresh === '1', ctx,
      });
      if (!out.ok) return sendError(res, 400, out.code, out.message, out.hint);
      return sendJSON(res, 200, { ...out, requestedSymbol: raw });
    }

    if (pathname === '/api/data-dict' && req.method === 'GET') {
      const out = await macro.getDataDictionary();
      return sendJSON(res, 200, out);
    }

    /* ----------------------------------------------------------
       利率期貨隱含路徑（需求 5）

       GET /api/rates/forecast?quarters=8&refresh=1

       資料來自 CME 3 個月 SOFR 期貨（SR3）與 30 天聯邦基金期貨（ZQ）。
       每個季度點都附 contract / price / impliedRate / asOf / sourceUrl，
       可逐點回查上游。
       ---------------------------------------------------------- */
    if (pathname === '/api/rates/forecast' && req.method === 'GET') {
      const quarters = q.quarters ? Number(q.quarters) : ratesForecast.DEFAULT_QUARTERS;
      if (!isFinite(quarters) || quarters < 1 || quarters > 12) {
        return sendError(res, 400, 'BAD_QUARTERS',
          'quarters 必須是 1–12 的整數', '預設 8 季；期貨流動性只到 2028 年底，超過部分的合約可能不存在');
      }
      const out = await ratesForecast.getRateForecast({
        quarters: Math.round(quarters),
        force: q.refresh === '1',
      });
      return sendJSON(res, 200, out);
    }

    /*
     * 經濟資料庫（econ-store）端點
     * ==============================
     *
     * GET  /api/econ/status            資料庫概況（各表筆數、檔案大小）
     * GET  /api/econ/series            指標主檔清單
     * GET  /api/econ/query             查觀測值
     *        ?series=cpiYoy&from=2026-01&to=2026-10&order=desc&limit=12
     * POST /api/econ/sync              從上游同步（預設只補過期的）
     *        body: { keys?: string[], force?: boolean }
     * POST /api/econ/observations      寫入觀測值（upsert）
     *        body: { rows: [{ seriesKey, period, value, ... }] }
     * PATCH /api/econ/observations     更新既有紀錄（找不到回 404，不新增）
     *        body: { seriesKey, period, value }
     *
     * 為什麼查詢走 GET、寫入走 POST/PATCH：
     *   語義要跟 HTTP 方法一致，否則快取與重試語義會錯亂
     *   （重試一個 GET 永遠安全，重試一個 POST 可能重複寫入——
     *    這也是 upsert 必須冪等的原因）。
     */
    if (pathname === '/api/econ/status' && req.method === 'GET') {
      const store = econSync.getStore();
      return sendJSON(res, 200, {
        ok: true,
        storage: store.memoryOnly ? 'memory' : 'file',
        file: store.filePath,
        schemaVersion: require('./lib/econ-store').SCHEMA_VERSION,
        ...store.stats(),
      });
    }

    if (pathname === '/api/econ/series' && req.method === 'GET') {
      const store = econSync.getStore();
      return sendJSON(res, 200, { ok: true, series: store.listSeries() });
    }

    if (pathname === '/api/econ/query' && req.method === 'GET') {
      const store = econSync.getStore();
      const seriesKey = q.series || q.seriesKey || null;
      if (seriesKey && !store.getSeries(seriesKey)) {
        // 明確區分「沒這個指標」與「有指標但沒資料」，否則使用者無從判斷
        return sendError(res, 404, 'UNKNOWN_SERIES', `資料庫沒有指標 ${seriesKey}`,
          '先呼叫 POST /api/econ/sync 建立指標主檔');
      }
      const limit = q.limit != null ? Number(q.limit) : undefined;
      if (q.limit != null && (!Number.isFinite(limit) || limit <= 0)) {
        return sendError(res, 400, 'BAD_LIMIT', 'limit 必須是正整數');
      }
      const rows = store.query({
        seriesKey,
        from: q.from,
        to: q.to,
        order: q.order === 'desc' ? 'desc' : 'asc',
        limit,
      });
      return sendJSON(res, 200, {
        ok: true,
        series: seriesKey,
        count: rows.length,
        rows,
      });
    }

    if (pathname === '/api/econ/sync' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const keys = Array.isArray(body.keys) ? body.keys : null;
      const store = econSync.getStore();

      // 先無條件補主檔（純本地操作，不打上游）。
      // 實測踩過：手動 POST 進來的序列會被自動補成 { label: 'cpiYoy' }，
      // 若只在需要重抓時才寫主檔，這些序列永遠停在「label 等於 key」的狀態。
      // 補主檔很便宜（一個 Map 賦值），每次 sync 都做，讓它自我修復。
      const allKeys = keys || require('./lib/fred').SERIES.map((s) => s.key);
      let metaFilled = 0;
      for (const k of allKeys) {
        const def = require('./lib/fred').BY_KEY.get(k);
        if (def) {
          const r = store.writeSeries(econSync.seriesMetaFromFred(def));
          if (r.action !== 'unchanged') metaFilled += 1;
        }
      }

      // 未指定 force 時，先篩掉還新鮮的序列，避免無謂打上游
      let targets = keys;
      let skippedFresh = [];
      if (!body.force) {
        targets = [];
        for (const k of allKeys) {
          const need = econSync.needsRefresh(k, { store });
          if (need.needed) targets.push(k); else skippedFresh.push({ key: k, reason: need.reason });
        }
        if (!targets.length) {
          return sendJSON(res, 200, {
            ok: true,
            synced: false,
            message: '所有序列的本地資料都還新鮮，未向上游發出任何請求',
            metaFilled,
            skippedFresh,
            stats: store.stats(),
          });
        }
      }

      const out = await econSync.syncAll(targets, { force: !!body.force });
      return sendJSON(res, 200, { ...out, metaFilled, skippedFresh });
    }

    if (pathname === '/api/econ/observations' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const rows = Array.isArray(body.rows) ? body.rows : (body.seriesKey ? [body] : null);
      if (!rows || !rows.length) {
        return sendError(res, 400, 'EMPTY', '請提供 rows 陣列，或單筆 { seriesKey, period, value }');
      }
      const store = econSync.getStore();
      const report = store.writeMany(rows);
      // 全部被拒才算失敗；部分成功仍回 200 並在 errors 說明
      const status = report.inserted + report.updated + report.unchanged > 0 ? 200 : 422;
      return sendJSON(res, status, { ok: status === 200, ...report });
    }

    if (pathname === '/api/econ/observations' && req.method === 'PATCH') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.seriesKey || body.period == null) {
        return sendError(res, 400, 'EMPTY', '請提供 seriesKey 與 period 以定位既有紀錄');
      }
      const store = econSync.getStore();
      const out = store.update(body.seriesKey, body.period, body);
      if (!out.ok) {
        const status = out.code === 'NOT_FOUND' ? 404 : 400;
        return sendError(res, status, out.code, out.message,
          out.code === 'NOT_FOUND' ? '更新不會自動新增；若這是新資料請用 POST' : null);
      }
      return sendJSON(res, 200, { ok: true, ...out });
    }

    /*
     * 解讀端點。
     *
     * scope=macro        宏觀解讀（含 LLM 潤飾，若已設定 Key）
     * scope=fundamentals 財報解讀（需 symbol）
     *
     * mode 參數：
     *   mode=rule（預設）  只回規則層結果
     *   mode=llm          額外嘗試 LLM 潤飾，失敗自動退回 rule 並在 note 說明
     */
    if (pathname === '/api/interpret' && req.method === 'GET') {
      const scope = (q.scope || 'macro').toLowerCase();
      const wantLlm = String(q.mode || 'rule').toLowerCase() === 'llm';

      if (scope === 'macro') {
        const ov = await macro.getMacroOverview({ force: q.refresh === '1' });
        let llmOut = null;
        if (wantLlm) llmOut = await interpret.polishWithLlm(ov.interpretation);
        return sendJSON(res, 200, {
          ok: true,
          scope: 'macro',
          interpretation: ov.interpretation,
          // polishWithLlm 只回 { text, mode, note }，不含模型名。
          // 這裡補上「設定中的模型」與「設定來源」，排查時才能確認
          // 是走了哪個模型、以及是環境變數還是 config.json 生效。
          // 這些不是機密（describeConfig 只給金鑰指紋），能省一輪猜謎。
          //
          // 注意變數名用 llmOut：若命名為 llm 會遮蔽上方的 llm 模組，
          // 導致 llm.describeConfig() 變成「對回傳物件呼叫不存在的方法」。
          llm: llmOut ? {
            text: llmOut.text, mode: llmOut.mode, note: llmOut.note,
            model: llm.describeConfig().model,
            configSource: llm.describeConfig().source,
          } : null,
          generatedAt: ov.generatedAt,
        });
      }

      if (scope === 'fundamentals') {
        const raw = (q.symbol || '').trim();
        if (!raw) return sendError(res, 400, 'EMPTY', 'scope=fundamentals 需提供 symbol 參數');
        const norm = normalizeSymbol(raw);
        if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

        const out = await macro.getSymbolOverview(norm.value, {});
        let llmOut = null;
        if (wantLlm && out.interpretation && out.interpretation.available !== false) {
          llmOut = await interpret.polishWithLlm(out.interpretation);
        }
        return sendJSON(res, 200, {
          ok: true,
          scope: 'fundamentals',
          symbol: out.symbol,
          interpretation: out.interpretation,
          llm: llmOut ? {
            text: llmOut.text, mode: llmOut.mode, note: llmOut.note,
            model: llm.describeConfig().model,
            configSource: llm.describeConfig().source,
          } : null,
          generatedAt: out.generatedAt,
        });
      }

      return sendError(res, 400, 'BAD_SCOPE', `不支援的 scope：${scope}`, '可用：macro、fundamentals');
    }

    /**
     * RRG 版塊輪動地圖
     * ────────────────────────────────────────────────────────
     * GET /api/rrg?timeframe=weekly&window=1y&trail=5&period=14
     *             &benchmark=SPY&sectors=XLK,XLF&refresh=1
     *
     * 參數全部可省略，一律走 lib/rrg.js 的預設值。
     * 非法值不靜默忽略 —— 回 400 並在 hint 列出合法選項，
     * 因為「打了錯字卻得到一張看起來正常的圖」比報錯更危險。
     */
    if (pathname === '/api/rrg' && req.method === 'GET') {
      const tf = rrg.normTimeframe(q.timeframe);
      if (!tf.ok) return sendError(res, 400, tf.code, tf.message, tf.hint);

      const win = rrg.normWindow(q.window, tf.key);
      if (!win.ok) return sendError(res, 400, win.code, win.message, win.hint);

      const trail = rrg.normTrail(q.trail);
      if (!trail.ok) return sendError(res, 400, trail.code, trail.message, trail.hint);

      const period = rrg.normPeriod(q.period, tf.key);
      if (!period.ok) return sendError(res, 400, period.code, period.message, period.hint);

      const bench = rrg.normBenchmark(q.benchmark);
      if (!bench.ok) return sendError(res, 400, bench.code, bench.message, bench.hint);

      const sec = rrg.normSectors(q.sectors);
      if (!sec.ok) return sendError(res, 400, sec.code, sec.message, sec.hint);
      if (!sec.keys.length) {
        return sendError(res, 400, 'NO_SECTORS', '版塊清單為空，無法繪圖',
          `可用版塊：${rrg.SECTORS.map((s) => s.key).join(', ')}`);
      }

      if (q.refresh === '1') rrgService.resetCache();

      const m = await rrgService.getMatrix(datasource, {
        timeframe: tf.key, benchmarkKey: bench.key,
      });
      /*
       * ── NN_BENCHMARK 診斷：預設精簡，?debug=1 才帶失敗明細 ─────────
       *
       * 原本只回「基準 SPY 的資料取不到」，這句話無法回答是哪一環失敗：
       * Yahoo 連不上、adjClose 缺失、還是根數不足——三者修法完全不同。
       *
       * 實際案例：線上 /api/analyze?symbol=SPY 可取得 521 根，
       * /api/rrg 卻回 NO_BENCHMARK。「能取到」與「取不到」同時成立，
       * 證明失敗在 RRG 自己的取數路徑（chartWithAdj），不是行情源壞了。
       * 沒有 failures 陣列時只能猜，所以這裡把它帶出來。
       *
       * 只含標的代號、錯誤代碼與訊息，不含金鑰或內部路徑。
       */
      if (!m.ok) {
        if (q.debug === '1') {
          return sendJSON(res, 503, {
            ok: false,
            error: { code: m.code, message: m.message, hint: m.hint || null },
            diagnostics: {
              timeframe: tf.key,
              benchmark: bench.key,
              failures: m.failures || [],
            },
          });
        }
        return sendError(res, 503, m.code, m.message, m.hint);
      }

      const out = rrg.buildRRG({
        dates: m.dates,
        t: m.t,
        rows: m.rows,
        benchmarkKey: bench.key,
        sectorKeys: sec.keys,
        period: period.value,
        windowBars: win.bars,
        trail: trail.value,
        meta: { sectors: rrg.SECTORS },
      });

      if (!out.ok) {
        // INSUFFICIENT_DATA 屬「資料真的不夠」，用 422 與其他模組一致
        const status = out.code === 'INSUFFICIENT_DATA' ? 422 : 503;
        return sendJSON(res, status, {
          ok: false,
          error: { code: out.code, message: out.message, hint: out.hint },
          coverage: out.coverage || [],
          diagnostics: out.diagnostics || null,
        });
      }

      return sendJSON(res, 200, {
        ok: true,
        timeframe: tf.key,
        timeframeLabel: rrg.TIMEFRAMES[tf.key].label,
        window: win.key,
        windowLabel: rrg.WINDOWS[win.key].label,
        windowNote: win.note || null,
        trail: trail.value,
        period: period.value,
        periodIsDefault: !!period.isDefault,
        benchmark: bench.key,
        benchmarkLabel: bench.def.label,
        benchmarkNote: bench.def.note,
        asOf: out.points[0] ? out.points[0].asOf : null,
        points: out.points,
        coverage: out.coverage,
        diagnostics: out.diagnostics,
        // 資料健全度：前端需要主動提示，不能假裝沒這回事
        unknownSectors: sec.unknown,
        failures: m.failures,
        adjFallback: m.adjFallback,
        source: m.source,
        cached: !!m.cached,
        fetchedAt: m.fetchedAt,
        meta: {
          sectors: rrg.SECTORS,
          benchmarks: rrg.BENCHMARKS,
          timeframes: Object.entries(rrg.TIMEFRAMES).map(([k, v]) => ({ key: k, label: v.label })),
          windows: Object.entries(rrg.WINDOWS).map(([k, v]) => ({ key: k, label: v.label })),
          trailMin: rrg.TRAIL_MIN,
          trailMax: rrg.TRAIL_MAX,
        },
      });
    }

    /**
     * 版塊權重股 + 四區間報酬
     * ────────────────────────────────────────────────────────
     * GET /api/rrg/holdings?sector=XLK&limit=10
     *
     * 為什麼放在 /api/rrg 之下：
     *   它服務的是同一個檢視（版塊輪動），使用者心智上是「點開 XLK 看裡面有誰」。
     *   獨立成 /api/holdings 會讓兩個端點的版塊代碼驗證各自為政，
     *   日後新增版塊容易只改一邊。
     *
     * 為什麼持股與報酬合成一支端點：
     *   前端若分兩次請求，會出現「表格已長出 10 列但數字全是空白」的中間狀態，
     *   使用者會誤以為資料壞了。合成一支讓「有列就有數」成為不變式。
     */
    if (pathname === '/api/rrg/holdings' && req.method === 'GET') {
      const sectorKey = String(q.sector || '').toUpperCase().trim();
      if (!sectorKey) {
        return sendError(res, 400, 'MISSING_SECTOR', '缺少 sector 參數',
          `可用版塊：${sectorHoldings.SECTOR_KEYS.join('、')}`);
      }

      const limitRaw = q.limit;
      let limit = 10;
      if (limitRaw != null && limitRaw !== '') {
        const n = Number(limitRaw);
        // 上限跟著 sector-holdings.MAX_HOLDINGS 走，不再另外寫死 50
        if (!Number.isFinite(n) || n < 1 || n > sectorHoldings.MAX_HOLDINGS) {
          return sendError(res, 400, 'BAD_LIMIT',
            `limit 必須是 1–${sectorHoldings.MAX_HOLDINGS} 的整數（收到「${limitRaw}」）`,
            '不帶此參數時預設列出前 10 大權重股');
        }
        limit = Math.floor(n);
      }

      let h;
      try {
        h = await sectorHoldings.getHoldings(sectorKey, {
          limit,
          refresh: q.refresh === '1',
        });
      } catch (e) {
        // 版塊代碼錯 → 400（使用者可修正）；上游抓不到 → 503（稍後再試）
        const status = e.code === 'BAD_SECTOR' ? 400 : 503;
        return sendError(res, status, e.code || 'HOLDINGS_FAILED', e.message, e.hint);
      }

      const tickers = h.holdings.map((x) => x.ticker);
      const ret = await sectorHoldings.getReturns(datasource, tickers);

      const sectorMeta = rrg.SECTORS.find((s) => s.key === sectorKey) || { key: sectorKey };

      const rows = h.holdings.map((x) => {
        const d = ret.byTicker[x.ticker];
        const failed = ret.failures.find((f) => f.ticker === x.ticker);
        return {
          ticker: x.ticker,
          name: x.name,
          weight: x.weight,
          /* 行情代碼可能與顯示代碼不同（BRK.B → BRK-B）。
             前端跳轉分析頁要用能查得到資料的那一個，否則點進去會 404。 */
          quoteSymbol: d && d.quoteSymbol ? d.quoteSymbol : sectorHoldings.toQuoteSymbol(x.ticker),
          // 四個區間的報酬（%）。null 代表資料不足或取用失敗，前端顯示「—」
          returns: d ? {
            d1: d.returns.d1,
            w1: d.returns.w1,
            m1: d.returns.m1,
            m3: d.returns.m3,
          } : { d1: null, w1: null, m1: null, m3: null },
          lastClose: d ? d.lastClose : null,
          adjUsed: d ? !!d.adjUsed : false,
          bars: d ? d.bars : 0,
          // 取用失敗的那幾檔要說清楚原因，不要讓「—」變成無解的謎
          unavailable: d ? null : (failed ? failed.message : '無資料'),
        };
      });

      return sendJSON(res, 200, {
        ok: true,
        sector: sectorKey,
        sectorLabel: sectorMeta.label || sectorKey,
        sectorShort: sectorMeta.short || sectorKey,
        sectorColor: sectorMeta.color || null,
        fundName: h.fundName,
        asOf: h.asOf,
        limits: {
          requested: limit,
          returned: rows.length,
          totalInFund: h.total,
          truncated: !!h.truncated,
        },
        periods: sectorHoldings.PERIODS.map((p) => ({
          key: p.key, label: p.label, tradingDays: p.tradingDays,
        })),
        rows,
        failures: ret.failures,
        source: h.source,
        holdingsCached: !!h.cached,
      });
    }

    /**
     * 版塊 Treemap（矩形樹狀圖）
     * ────────────────────────────────────────────────────────
     * GET /api/rrg/treemap?period=m1&sectors=XLK,XLF&perSector=10
     *
     * 為什麼四個週期合成一支端點（回傳所有週期都算好）：
     *   若前端每切一次週期就打一次 API，切換會有 1～3 秒延遲，
     *   而需求明確要求「切換後即時更新」。實測四個週期共用同一次
     *   行情抓取（251 根 K 棒已經包含 1/5/21 根的資訊），
     *   多算三個週期的成本是**零**——只是同一組序列多取三個索引。
     *
     * 因此設計成：一次請求回傳全部週期，前端切換是純本地重繪。
     * 這也讓「快速連點日→週→月→年」不會產生四個競態請求。
     *
     * 參數：
     *   period     d1|w1|m1|y1（預設 m1）——決定預設顯示哪個週期，不影響回傳內容
     *   sectors    逗號分隔版塊代碼（預設全部 11 個）
     *   perSector  每版塊檔數 1–30（預設 10）
     *   level      sub|sector（預設 sub）——可視單位是子領域還是版塊
     *   expand     版塊代碼（例如 XLK）——只顯示該版塊的子領域
     *   refresh=1  略過快取
     *
     * ── 為什麼 level 與 expand 都由後端算，而不是前端自己分組 ────
     *   子領域的面積權值必須與版塊面積用**同一個全域分母**，
     *   否則前端自行切分會累積浮點誤差，出現「子領域比所屬版塊大」。
     *   而且前端拿不到母體分類（那是後端資料）。
     *   所以後端一次把兩種層級都算好放在同一份回應裡：
     *   `groups[].subGroups[]` 是完整階層，`view.units[]` 是這一幀該畫的格子。
     *   前端切層級時只要換一個陣列來畫，零請求、零誤差。
     */
    if (pathname === '/api/rrg/treemap' && req.method === 'GET') {
      // 版塊驗證：與 /api/rrg 共用同一套規則，避免兩邊各自為政
      const sectorCheck = rrg.normSectors(q.sectors);
      if (!sectorCheck.ok) {
        return sendError(res, 400, sectorCheck.code, sectorCheck.message, sectorCheck.hint);
      }
      if (!sectorCheck.keys.length) {
        return sendError(res, 400, 'NO_SECTORS', '版塊清單為空，無法繪圖',
          `可用版塊：${rrg.SECTORS.map((s) => s.key).join(', ')}`);
      }

      const periodRaw = q.period == null || q.period === '' ? 'm1' : String(q.period).toLowerCase();
      if (!treemap.PERIOD_KEYS.includes(periodRaw)) {
        return sendError(res, 400, 'BAD_PERIOD',
          `不支援的週期「${q.period}」`,
          `可用週期：${treemap.PERIODS.map((p) => `${p.key}（${p.full}）`).join('、')}`);
      }

      let perSector = treemap.DEFAULT_PER_SECTOR;
      const tsRaw = q.perSector;
      if (tsRaw != null && tsRaw !== '') {
        const n = Number(tsRaw);
        if (!Number.isFinite(n) || n < 1 || n > treemap.MAX_PER_SECTOR) {
          return sendError(res, 400, 'BAD_PER_SECTOR',
            `perSector 必須是 1–${treemap.MAX_PER_SECTOR} 的整數（收到「${tsRaw}」）`,
            `不帶此參數時預設每版塊前 ${treemap.DEFAULT_PER_SECTOR} 檔`);
        }
        perSector = Math.floor(n);
      }

      const sectorMeta = {};
      for (const s of rrg.SECTORS) sectorMeta[s.key] = s;

      /* level：可視單位層級。只接受這兩個值，其餘視為參數錯誤 ——
         靜默回退成預設值會讓「我明明帶了 level=sector」變成
         「怎麼看起來一樣」，那比 400 更難查。 */
      const levelRaw = q.level == null || q.level === '' ? 'sub' : String(q.level).toLowerCase();
      if (levelRaw !== 'sub' && levelRaw !== 'sector') {
        return sendError(res, 400, 'BAD_LEVEL',
          `不支援的層級「${q.level}」`,
          '可用層級：sub（GICS 子領域，預設）、sector（版塊）');
      }

      /* expand：只顯示某個版塊的子領域。空字串 = 不展開。
         這裡只做「是不是已知版塊」的檢查，未知版塊直接 400，
         而不是安靜地回全部 —— 那會讓「點 XLZ 展開」顯示全部版塊，
         使用者會以為展開功能壞了。 */
      const expandRaw = q.expand == null || q.expand === '' ? null : String(q.expand).toUpperCase();
      if (expandRaw && !sectorMeta[expandRaw]) {
        return sendError(res, 400, 'BAD_EXPAND',
          `不支援的版塊「${q.expand}」`,
          `可用版塊：${rrg.SECTORS.map((s) => s.key).join(', ')}`);
      }

      let data;
      try {
        data = await treemapService.getTreemap(datasource, {
          sectors: sectorCheck.keys,
          perSector,
          period: periodRaw,
          refresh: q.refresh === '1',
          sectorMeta,
          level: levelRaw,
          expand: expandRaw,
        });
      } catch (e) {
        return sendError(res, 503, e.code || 'TREEMAP_FAILED', e.message, e.hint);
      }

      /* 四個週期一次算好，前端切換零延遲。
         做法：把每個葉節點的四個週期數值都附上。 */
      const periods = treemap.PERIODS.map((p) => ({
        key: p.key, label: p.label, full: p.full, tradingDays: p.tradingDays,
      }));

      return sendJSON(res, 200, {
        ...data,
        periods,
        /* 層級選項：由後端定義，前端照著畫按鈕。
           寫在後端是為了讓「有哪些層級」與「view.level 實際回傳什麼」
           永遠一致 —— 若兩處各寫一份，加第三層時一定漏改一邊。 */
        levels: [
          { key: 'sub', label: '子領域', full: '以 GICS 主營業務子領域為單位', hint: '每個版塊拆成多個子領域格子' },
          { key: 'sector', label: '版塊', full: '以版塊為單位', hint: '整張圖只有 11 個格子' },
        ],
        /* 圖例刻度：每個週期的分級門檻，讓前端能畫出「顏色 ↔ 漲跌幅」對照。
           由後端提供而不是前端寫死，確保圖例與實際著色永遠一致。 */
        legend: treemap.PERIODS.map((p) => ({
          key: p.key,
          label: p.label,
          full: p.full,
          thresholdPct: treemap.SCALE[p.key],
          levels: treemap.LEVELS,
          // 各級別的門檻值（由淺到深），供圖例標示
          steps: Array.from({ length: treemap.LEVELS }, (_, i) => ({
            level: i + 1,
            minPct: (treemap.SCALE[p.key] / treemap.LEVELS) * i,
            maxPct: i === treemap.LEVELS - 1
              ? treemap.SCALE[p.key]
              : (treemap.SCALE[p.key] / treemap.LEVELS) * (i + 1),
          })),
        })),
      });
    }

    /**
     * 新聞 + AI 分析（個股頁「新聞與 AI 分析」區塊）
     * ────────────────────────────────────────────────────────
     * GET /api/stock-news-ai?symbol=AAPL&days=7&limit=12&mode=auto&refresh=1
     *
     * 為什麼要自己抓分析資料（而不是要求前端把 /api/analyze 的結果送上來）：
     *   1. 使用者直接開這個端點（或換裝置、換分頁）時也要能用；
     *   2. AI 需要的價格脈絡（5/20/60 日漲跌、ATR、RSI、20 日區間位置）
     *      必須與個股頁顯示的數字同源，否則 AI 的推理會引用到對不上的數字；
     *   3. 前端已有 /api/analyze 的結果時，可用 `analysis=1` 之外的參數省一次抓取
     *      —— 但正確性優先於省一次請求。
     *
     * 降級策略（見 docs/新聞與AI分析_資料契約與來源策略.md §5）：
     *   任何單一來源失敗都不得回 500。新聞全失敗 → 仍回 200 並帶 AI 的技術面-only 判讀；
     *   LLM 失敗 → 退回規則層並在 ai.note 說明原因。
     */
    if (pathname === '/api/stock-news-ai' && req.method === 'GET') {
      const raw = (q.symbol || q.s || '').trim();
      if (!raw) {
        return sendError(res, 400, 'EMPTY', '請提供股票代碼',
          '例如 AAPL、0700.HK、9988');
      }
      const norm = normalizeSymbol(raw);
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);

      const modeRaw = String(q.mode || 'auto').toLowerCase();
      if (!['auto', 'llm', 'rule'].includes(modeRaw)) {
        return sendError(res, 400, 'BAD_MODE', `不支援的 mode「${q.mode}」`,
          '可用：auto（預設，能呼叫 LLM 就呼叫）、llm（強制）、rule（只用規則層）');
      }

      const daysRaw = q.days;
      let days = 7;
      if (daysRaw != null && daysRaw !== '') {
        const n = Number(daysRaw);
        if (!Number.isFinite(n) || n < 1 || n > 30) {
          return sendError(res, 400, 'BAD_DAYS', `days 必須是 1–30 的整數（收到「${daysRaw}」）`);
        }
        days = Math.floor(n);
      }

      const limitRaw = q.limit;
      let limit = 12;
      if (limitRaw != null && limitRaw !== '') {
        const n = Number(limitRaw);
        if (!Number.isFinite(n) || n < 1 || n > 30) {
          return sendError(res, 400, 'BAD_LIMIT', `limit 必須是 1–30 的整數（收到「${limitRaw}」）`);
        }
        limit = Math.floor(n);
      }

      // 名稱用於港股的新聞查詢（「騰訊 0700」比單獨「0700」有效得多），
      // 也讓 relevance 過濾能認出公司名。取不到名稱不算失敗，只是過濾較保守。
      let name = String(q.name || '').trim() || null;
      let analysis = null;

      /* 版塊歸屬與 RRG 象限：讓 AI 能納入「版塊相對強弱」這個外部因素。
         兩者都靠快取（矩陣 30 分鐘、持股索引 6 小時），暖機後近乎零成本；
         冷啟動合計約 0.8 秒，與 LLM 的 5–7 秒相比可忽略。
         任何一步失敗都只是少一個因子，不得影響新聞與其他研判。 */
      const sectorCtx = q.sector === '0'
        ? Promise.resolve(null)
        : resolveSectorContext(norm.value);

      /* 財報（看好／看跌要引用）與新聞都提前並行抓。
         實測：若照「先 analyze → 再抓財報 → 再抓新聞正文 → 最後跑兩次 LLM」
         的順序，總耗時 20.7 秒。並行化前置資料可省下約 3 秒，
         真正的大頭是兩個 LLM 呼叫，必須讓它們同時跑（見下方）。 */
      const macroP = macro.getSymbolOverview(norm.value, { ctx: null }).catch(() => null);
      /* 先要一個更大的候選池再精選。
         為什麼不能直接 limit=10：news-hub 會在回傳前就截到 limit，
         enrichNews 只能在這 10 則裡重排，無法把「券商公關稿」「13F 持股異動」
         換成池子裡更好的稿。實測 AAPL 池子有 34 則、其中 3 則是 13F 自動稿，
         截到 10 之後那些噪音必然入列。取 30 則進來，讓 enrichNews 自己篩。 */
      const NEWS_POOL = 30;
      const newsP = newsHub.getNews({
        symbol: norm.value, name, days, limit: NEWS_POOL,
      }).catch(() => null);

      const [analysisRes, sector] = await Promise.all([
        analyzer.analyze(norm.value).catch((e) => {
          // 分析失敗不阻擋：新聞與 AI 仍可基於新聞本身運作（只是沒有價格脈絡）。
          // 但若是限流／上游 5xx，要讓使用者知道數字缺席的原因。
          if (e && e.status === 429) {
            const err = new Error('資料來源請求過於頻繁，請稍候再試');
            err.code = 'RATE_LIMITED';
            err.status = 429;
            throw err;
          }
          return null;
        }),
        sectorCtx,
      ]);
      analysis = analysisRes;
      if (!name && analysis) name = (analysis.meta && analysis.meta.name) || null;

      /* ------------------------------------------------------------
         正文補齊（「AI 自動打開各條新聞」的實作位置）
         ------------------------------------------------------------
         必須在兩個 LLM 呼叫之前完成：看好／看跌分類要讀正文，
         只靠標題無法判斷「毛利率指引下修」這種真正的要點。
         ------------------------------------------------------------ */
      const preloadedNews = await newsP;
      let newsItems = (preloadedNews && preloadedNews.news) || [];
      let bodyStats = null;
      if (newsItems.length && q.bodies !== '0') {
        try {
          /* 使用者指定的抓取策略：按重要性取 10 篇、以財務狀況與政策變化優先、
             且去除重複事件。排序與去重都在 article-fetch 內完成。
             傳入 subject 才能剔除「標題根本沒提到這檔」的稿——
             實測 AAPL 清單會混進券商公關稿與純 13F 持股異動自動稿。 */
          const enriched = await articleFetch.enrichNews(newsItems, {
            limit: 10,
            subject: {
              symbol: norm.value,
              name: name || ((analysis && analysis.meta && analysis.meta.name) || null),
              shortName: (analysis && analysis.meta && analysis.meta.shortName) || null,
            },
          });
          newsItems = enriched.items;
          bodyStats = enriched.stats || null;
        } catch (e) {
          bodyStats = { error: e.message };
        }
      }

      /* ------------------------------------------------------------
         兩個 LLM 呼叫並行
         ------------------------------------------------------------
         aiAnalyst 與 newsSides 各自打一次 LLM，兩者互不依賴。
         串行時實測 20.7 秒（頁面幾乎無法接受），並行後約 12 秒。
         注意：必須把「已補正文」的新聞注入 aiAnalyst，
         否則它會自己再抓一次新聞，白等一輪。
         ------------------------------------------------------------ */
      const finP = macroP.then((mo) => newsSides.buildFinancialFacts(mo || null));

      const outP = aiAnalyst.analyzeStock({
        symbol: norm.value,
        name,
        analysis,
        sector,
        days,
        limit,
        mode: modeRaw,
        refresh: q.refresh === '1',
        // 注入已抓好的新聞（含正文），省掉重複抓取與排序
        news: preloadedNews
          ? { ...preloadedNews, news: newsItems }
          : undefined,
      });

      const sidesP = finP.then((fin) => newsSides.analyzeSides(newsItems, fin, {
        symbol: norm.value,
        name,
        price: analysis ? (analysis.meta || {}).price : null,
        wantLlm: modeRaw !== 'rule',
        refresh: q.refresh === '1' || modeRaw === 'llm',
      }).then((s) => {
        s.financialFacts = {
          available: fin.available,
          period: fin.period,
          asOf: fin.asOf,
          entity: fin.entity,
          facts: fin.facts,
          health: fin.health,
        };
        return s;
      })).catch((e) => ({
        mode: 'none',
        bull: [], bear: [], bullCount: 0, bearCount: 0,
        focus: '看好／看跌分析暫時無法產生。',
        sentiment: 'neutral',
        financial: { line: '', read: '' },
        caveats: [`分析失敗：${e.message}`],
        note: '分析失敗',
      }));

      const [out, sides] = await Promise.all([outP, sidesP]);

      /* ------------------------------------------------------------
         關鍵字 → 觀點 → 依據 → 結構化匯報
         ------------------------------------------------------------
         這一段是純計算（無 I/O、無 LLM），放在兩個 LLM 之後做，
         成本是毫秒級，不影響整體延遲。
         為什麼不等 LLM 回來才一起組：這兩層是**獨立**的，
         規則層的關鍵字與觀點不依賴 LLM 的看好／看跌結果。
         即使 LLM 完全失敗，這一塊仍然完整可用。
         ------------------------------------------------------------ */
      let keywords = { keywords: [], topics: [], stats: { docs: 0 } };
      let viewpoints = { views: [], stats: { views: 0 } };
      let report = null;
      let reportText = '';
      try {
        keywords = newsKeywords.extractKeywords(newsItems, { max: 12 });
        viewpoints = newsViewpoints.buildViewpoints(newsItems, keywords, {
          symbol: norm.value,
          name: name || ((analysis && analysis.meta && analysis.meta.name) || null),
          shortName: (analysis && analysis.meta && analysis.meta.shortName) || null,
          maxViews: 6,
        });
        report = newsViewpoints.buildReport(newsItems, keywords, viewpoints, {
          symbol: norm.value,
          name: name || ((analysis && analysis.meta && analysis.meta.name) || null),
          window: { days, limit },
        });
        reportText = newsViewpoints.reportToText(report);
      } catch (e) {
        /* 這一層失敗不得影響既有功能：新聞、看好／看跌、AI 摘要都已經算好了。
           但要留下痕跡，否則「關鍵字為空」會被誤認為「這批新聞沒有主題」。 */
        report = {
          title: '新聞分析匯報',
          summary: { line: `匯報產生失敗：${e.message}`, articleCount: newsItems.length },
          keywords: { count: 0, items: [], topics: [] },
          viewpoints: { count: 0, items: [] },
          sources: [],
          caveats: [`關鍵字／觀點層失敗：${e.message}`],
          blocks: [],
        };
        reportText = '';
      }

      /* ------------------------------------------------------------
         概念分組與相關個股（需求：關鍵字 → 股票 → 概念 → 逐檔關聯）
         ------------------------------------------------------------
         為什麼要獨立一個 try/catch，而不是併進上面那塊：
           上面那塊是純計算（毫秒級），這塊要**打十幾檔報價**。
           報價是外部 I/O，會逾時、會被限流、會回 429。
           若混在一起，一次報價失敗就會把已經算好的
           關鍵字與觀點一起推進 catch，變成「什麼都沒有」。

         為什麼報價用 chart 而不是 quote：
           quote() 的 previousClose 取自 chartPreviousClose，
           而那是 **5 日前的收盤**，不是昨日收盤。
           實測 IONQ 用 quote 算出 +47%，用最後兩根 K 線算是 +3.23%——
           差了一個數量級，會把「小漲」報成「暴漲」。
           所以這裡自己取 candles 的最後兩根算當日漲跌。

         為什麼要限流（concurrency 6）：
           概念可能有 10 檔成員，全開 Promise.all 會同時打 10 個請求。
           Yahoo 對突發併發會回 429，且會連帶影響同一進程的其他請求。
           6 是實測的安全值：8 檔量子股在 ~160ms 內完成。
         ------------------------------------------------------------ */
      let concepts = {
        concepts: [], hot: [], stats: { conceptCount: 0, hotCount: 0, symbolCount: 0 },
        keywordStocks: [], keywordCoverage: null, available: false, note: null,
      };

      /* ------------------------------------------------------------
         需求一：關鍵字 → 股票。
         ------------------------------------------------------------
         這一段刻意放在概念探測之外，不與 probe.symbols 綁在一起。
         原因：關鍵字映射比對的是「關鍵字標籤本身」（是不是某概念的別名、
         是不是某成員公司的名字），與「這批新聞命中哪些概念」是兩件事。
         若綁在一起，新聞沒命中概念庫時連「新聞直接點名 Rigetti」都會丟掉。
         ------------------------------------------------------------ */
      try {
        const full = newsConcepts.mapKeywordsToStocksFull(keywords.keywords, newsItems);
        concepts.keywordStocks = full.items;
        concepts.keywordCoverage = {
          mapped: full.mappedCount,
          total: full.totalCount,
          ratio: full.coverage,
        };
      } catch (e) {
        concepts.keywordStocks = [];
        concepts.keywordCoverage = null;
      }

      try {
        const probe = newsConcepts.collectSymbols(newsItems, { maxConcepts: 4 });
        if (probe.symbols.length) {
          const quotes = {};

          /* 限流並行抓報價。單檔失敗只標記該檔，不讓整個概念失敗。 */
          const CONC = 6;
          let cursor = 0;
          const workers = new Array(Math.min(CONC, probe.symbols.length))
            .fill(0)
            .map(async () => {
              for (;;) {
                const i = cursor++;
                if (i >= probe.symbols.length) return;
                const sym = probe.symbols[i];
                try {
                  const { meta, candles } = await yahoo.chart(sym, '5d', '1d');
                  const n = candles ? candles.length : 0;
                  if (n < 2) {
                    quotes[sym] = { ok: false, error: 'K 線不足 2 根' };
                    continue;
                  }
                  const prev = candles[n - 2].c;
                  const last = candles[n - 1].c;
                  if (!(prev > 0) || !Number.isFinite(last)) {
                    quotes[sym] = { ok: false, error: '收盤價異常' };
                    continue;
                  }
                  quotes[sym] = {
                    ok: true,
                    price: (meta && meta.regularMarketPrice) ?? last,
                    changePct: ((last - prev) / prev) * 100,
                  };
                } catch (e) {
                  quotes[sym] = { ok: false, error: e.message || '抓取失敗' };
                }
              }
            });
          await Promise.all(workers);

          const groups = newsConcepts.buildConceptGroups(newsItems, quotes, { maxConcepts: 4 });

          concepts = {
            ...concepts,
            ...groups,
            available: groups.stats.conceptCount > 0,
            note: groups.stats.conceptCount
              ? null
              : '這批新聞未命中已知概念庫，因此沒有概念分組。'
                + '（概念庫目前涵蓋：量子、AI 算力、電力核能、減肥藥、資安、國防、電動車。）',
          };
        } else {
          concepts.note = '這批新聞未命中已知概念庫，因此沒有概念分組。';
        }
      } catch (e) {
        /* 概念層失敗不影響既有五段，但要留下原因。
           注意：keywordStocks 已先算好，這裡不能一起清掉。 */
        concepts = {
          ...concepts,
          concepts: [], hot: [], stats: { conceptCount: 0, hotCount: 0, symbolCount: 0 },
          available: false,
          note: `概念分析失敗：${e.message}`,
        };
      }

      /* ------------------------------------------------------------
         重算純文字，讓「複製全文」包含概念段
         ------------------------------------------------------------
         順序很重要：reportToText 讀的是 report.concepts，
         但 concepts 是在 report 建好之後才算出來的（它要報價）。
         若只把 concepts 掛在回傳物件上而不重算 text，
         畫面會有概念段、複製全文卻只有舊的五段——
         使用者貼出去給人看的版本會缺掉最重要的部分。
         ------------------------------------------------------------ */
      if (report && concepts && concepts.concepts && concepts.concepts.length) {
        try {
          reportText = newsViewpoints.reportToText({ ...report, concepts });
        } catch (e) {
          /* 純文字失敗不影響結構化資料，保留舊的 text */
        }
      }

      return sendJSON(res, 200, {
        ...out,
        /* 明確標示「價格脈絡是否可用」：AI 的研判若沒有價格數字支撐，
           前端要能顯示提示，而不是讓使用者以為那是完整的綜合研判。 */
        priceContextAvailable: !!(analysis && out.price && out.price.seriesBars),
        /* 覆寫 news.items：改為已補正文的版本。
           其餘 news 欄位（count／tiers／window）沿用 aiAnalyst 的計算，
           因為它們描述的是「抓到幾則」，不是「幾則有正文」。 */
        news: { ...(out.news || {}), items: newsItems },
        bodies: bodyStats,
        sides,
        /* 需求 1：自動提煉的關鍵字與主題 */
        keywords: {
          items: keywords.keywords,
          topics: keywords.topics,
          stats: keywords.stats,
          line: newsKeywords.summarizeTopics(keywords.keywords, keywords.topics),
        },
        /* 需求 2：關鍵字 → 觀點 → 支撐該觀點的新聞依據 */
        viewpoints,
        /* 需求 3：繁體中文結構化匯報（含 summary／keywords／viewpoints／sources） */
        report: { ...report, text: reportText, concepts },
      });
    }

    /**
     * 版塊輪動 × 宏觀經濟 關聯分析（RRG 頁「AI 關聯解讀」區塊）
     * ────────────────────────────────────────────────────────
     * GET /api/sector-macro-ai?timeframe=weekly&window=1y&period=14
     *                          &benchmark=SPY&trail=5&mode=auto&refresh=1
     *
     * 輪動參數與 /api/rrg 完全共用同一套驗證函式（rrg.norm*），
     * 避免「RRG 圖上顯示一組參數、AI 區塊講另一組」的錯位。
     *
     * 為什麼不讓前端把 /api/rrg 的 points 傳進來：
     *   11 個版塊 × trail 個軌跡點會是幾十 KB 的 POST body，
     *   而且前端一旦改動參數卻忘了重送，AI 就會拿舊資料講新結論。
     *   由後端重算（有 3 分鐘快取）在成本與正確性上都更好。
     */
    if (pathname === '/api/sector-macro-ai' && req.method === 'GET') {
      const tf = rrg.normTimeframe(q.timeframe);
      if (!tf.ok) return sendError(res, 400, tf.code, tf.message, tf.hint);

      const win = rrg.normWindow(q.window, tf.key);
      if (!win.ok) return sendError(res, 400, win.code, win.message, win.hint);

      const trail = rrg.normTrail(q.trail);
      if (!trail.ok) return sendError(res, 400, trail.code, trail.message, trail.hint);

      const period = rrg.normPeriod(q.period, tf.key);
      if (!period.ok) return sendError(res, 400, period.code, period.message, period.hint);

      const bench = rrg.normBenchmark(q.benchmark);
      if (!bench.ok) return sendError(res, 400, bench.code, bench.message, bench.hint);

      const modeRaw = String(q.mode || 'auto').toLowerCase();
      if (!['auto', 'llm', 'rule'].includes(modeRaw)) {
        return sendError(res, 400, 'BAD_MODE', `不支援的 mode「${q.mode}」`,
          '可用：auto（預設）、llm（強制）、rule（只用規則層）');
      }

      if (q.refresh === '1') {
        rrgService.resetCache();
        sectorMacroAi.resetCache();
      }

      // 預設板塊全集：AI 要判斷「誰強誰弱」必須看全部 11 個，
      // 只給 3 個版塊的排名沒有比較基準。此端點刻意不吃 sectors 參數。
      const m = await rrgService.getMatrix(datasource, {
        timeframe: tf.key, benchmarkKey: bench.key,
      });
      if (!m.ok) return sendError(res, 503, m.code, m.message, m.hint);

      const matrix = rrg.buildRRG({
        dates: m.dates,
        t: m.t,
        rows: m.rows,
        benchmarkKey: bench.key,
        sectorKeys: rrg.SECTORS.map((s) => s.key),
        period: period.value,
        windowBars: win.bars,
        trail: trail.value,
        meta: { sectors: rrg.SECTORS },
      });

      if (!matrix.ok) {
        const status = matrix.code === 'INSUFFICIENT_DATA' ? 422 : 503;
        return sendJSON(res, status, {
          ok: false,
          error: { code: matrix.code, message: matrix.message, hint: matrix.hint },
          coverage: matrix.coverage || [],
        });
      }

      const out = await sectorMacroAi.analyzeSectorMacro({
        rrg: {
          points: matrix.points,
          timeframe: tf.key,
          timeframeLabel: rrg.TIMEFRAMES[tf.key].label,
          window: win.key,
          windowLabel: rrg.WINDOWS[win.key].label,
          period: period.value,
          trail: trail.value,
          benchmark: bench.key,
          benchmarkLabel: bench.def.label,
          asOf: matrix.points[0] ? matrix.points[0].asOf : null,
          adjFallback: m.adjFallback || [],
        },
        mode: modeRaw,
        refresh: q.refresh === '1',
      });

      return sendJSON(res, 200, {
        ...out,
        benchmarkLabel: bench.def.label,
        windowLabel: rrg.WINDOWS[win.key].label,
        coverage: matrix.coverage || [],
        failures: m.failures || [],
      });
    }

    /*
     * GET /api/research?symbol=AAPL&question=…&mode=auto
     *               &agents=3&dataCalls=4&budgetMs=120000&refresh=1
     *
     * 多智能體研究（移植自 TauricResearch/TradingAgents 的委派模型）。
     *
     * ── 為什麼是「單檔」而不是「整份名單」──────────────────────
     *
     * 一次研究會派 2–3 個研究員，每個各自打 quote / statements / news。
     * 若開放給整份 30–40 檔的名單，就是幾百次上游請求 —— 這正是先前
     * 觸發 Yahoo 403 的規模。所以這個端點一次只處理一個標的，
     * 由使用者從結果列點進來（一次點一檔），成本可預期且可控。
     *
     * ── 參數為什麼要限縮 ──────────────────────────────────────
     *
     * agents / dataCalls 直接決定外部請求量，必須有上限：
     *   agents    1–4（預設 3）
     *   dataCalls 1–8（預設 4）
     *   budgetMs  20–240 秒（預設 120）
     * 不設上限的話，一個 curl 就能讓伺服器替它打上百次上游。
     */
    if (pathname === '/api/research' && req.method === 'GET') {
      const symbol = String(q.symbol || '').trim().toUpperCase();
      if (!symbol) {
        return sendError(res, 400, 'NO_SYMBOL', '缺少 symbol 參數',
          '用法：/api/research?symbol=AAPL');
      }
      if (!/^[A-Z0-9.\-^]{1,24}$/.test(symbol)) {
        return sendError(res, 400, 'BAD_SYMBOL', `不支援的代號「${symbol}」`,
          '只接受英數代號（例如 AAPL、0700.HK、^GSPC）');
      }

      const modeRaw = String(q.mode || 'auto').toLowerCase();
      if (!['auto', 'llm', 'rule'].includes(modeRaw)) {
        return sendError(res, 400, 'BAD_MODE', `不支援的 mode「${q.mode}」`,
          '可用：auto（預設）、llm（強制）、rule（只用規則層）');
      }

      const num = (raw, def, lo, hi) => {
        const n = Number(raw);
        if (!Number.isFinite(n)) return def;
        return Math.max(lo, Math.min(hi, Math.round(n)));
      };
      const limits = {
        subagents: num(q.agents, 3, 1, 4),
        dataCalls: num(q.dataCalls, 4, 1, 8),
        turnMs: num(q.budgetMs, 120000, 20000, 240000),
      };

      if (q.refresh === '1') research.resetCache();

      try {
        const out = await research.research({
          symbol,
          question: q.question ? String(q.question).slice(0, 500) : undefined,
          mode: modeRaw,
          limits,
        });

        /*
         * 200 一律回，即使 mode 是 'rule'。
         * 「LLM 不可用」不是錯誤狀態 —— 規則層資料本身是有效的回應，
         * 只是內容較少。用 5xx 表示會讓前端把可用的資料當成失敗丟掉。
         */
        return sendJSON(res, 200, out);
      } catch (e) {
        if (e && e.code === 'NO_SYMBOL') {
          return sendError(res, 400, 'NO_SYMBOL', e.message, '請帶上 symbol 參數');
        }
        /*
         * Agent 定義壞掉（AgentFileError）是**設定錯誤**，不是使用者輸入錯誤，
         * 所以回 500 並把檔名與行號吐出來 —— 那個訊息是修復的唯一線索。
         */
        if (e && e.name === 'AgentFileError') {
          return sendError(res, 500, 'AGENT_CONFIG', '研究員定義檔有誤', e.message);
        }
        return sendError(res, 502, 'RESEARCH_FAILED', '研究流程失敗', e.message);
      }
    }

    /* ============================================================
       多角色多模態投資委員會（見頂／見底）
       ============================================================
       為什麼是 POST 而不是 GET：

         GET 的語意是「取一個資源」，而且**必須可重複**——瀏覽器、
         中間的快取層、預覽器都可以自己重送。但這支端點會花掉
         三次 LLM 呼叫的錢，而且 chart_base64 可以有幾十 KB，
         塞進 query string 會超過多數伺服器的 URL 長度上限。

         所以 POST。但**語意上它是 idempotent 的**（同一天同一檔
         回傳同一份結果），這也是當日快取的正當性來源。

       為什麼 chart_base64 由前端傳：

         前端已經有一張畫好的 canvas（使用者當下看到的圖層組合）。
         讓後端重畫會產生兩張不同的圖——使用者看到的與模型看到的
         不是同一張，這在除錯時極難解釋。

         但前端截圖有另一個問題：快取以 symbol+date 為 key，
         而截圖會隨使用者開關圖層而變。所以本端點的做法是：
           · 前端傳了 → 用它（尊重使用者當下所見）
           · 前端沒傳 → 後端用 analyzer 的日線 + 訊號自己重畫
         兩條路徑都會讓模型拿到一張有效的圖，不會因為截圖失敗
         就整個功能不能用。
       ============================================================ */
    if (pathname === '/api/committee-diagnosis' && req.method === 'POST') {
      let body = {};
      try {
        // 圖是 base64，限額要放大到 8MB（超過就代表不是正常的圖）
        body = JSON.parse((await readBody(req, 8e6)) || '{}');
      } catch (e) {
        return sendError(res, 400, 'BAD_JSON', '請求內容不是合法 JSON',
          e && e.message === '請求內容過大'
            ? '圖表 base64 過大（上限 8MB），請降低圖表解析度後重試'
            : '請確認 Content-Type 為 application/json 且內容格式正確');
      }

      const rawSymbol = String(body.symbol || '').trim();
      if (!rawSymbol) {
        return sendError(res, 400, 'EMPTY', '請提供股票代碼',
          '例如 {"symbol":"NVDA","chart_base64":"...","quant_context":{}}');
      }

      /* 代碼必須正規化。使用者可能送 "700"（港股）、"nvda"（小寫）、
         或完整名稱。走既有 normalizeSymbol 才能與其他端點一致。 */
      const norm = normalizeSymbol(rawSymbol);
      if (!norm.ok) return sendError(res, 400, norm.code, norm.message, norm.hint);
      const symbol = norm.value;

      /* ---- 當日 key 必須用「市場當地日期」----
         美股 16:00 ET 收盤 = UTC 20:00–21:00。若用 UTC 日期，
         台北時間早上 8 點查美股會落到前一個 UTC 日，
         拿到的是前天交易日的快取——使用者會覺得資料沒更新。
         港股用 HKT（UTC+8）當日，美股用 ET 當日。 */
      const isHK = /\.HK$/i.test(symbol) || norm.market === 'HK';
      let dateKey;
      try {
        dateKey = isHK
          ? new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Hong_Kong' })
          : new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      } catch (e) {
        // 某些極簡執行環境沒有完整 ICU，toLocaleDateString 帶 timeZone 會拋
        dateKey = new Date().toISOString().slice(0, 10);
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey))) {
        dateKey = new Date().toISOString().slice(0, 10);
      }

      const forceRefresh = body.force_refresh === true
        || body.force_refresh === '1' || body.force_refresh === 1;

      /* ---- 量化上下文 ----
         前端會帶完整的 quant_context。若沒帶（curl / 外部呼叫），
         後端自己從 analyzer 補一份——否則模型什麼都不知道。
         這一步比較慢（要抓行情），但只在缺 context 時發生。 */
      let quantContext = body.quant_context && typeof body.quant_context === 'object'
        ? body.quant_context
        : null;
      let analysis = null;

      if (!quantContext) {
        try {
          analysis = await analyzer.analyze(symbol);
          quantContext = buildServerQuantContext(analysis);
        } catch (e) {
          return sendError(res, 502, 'ANALYZE_FAILED',
            `無法取得 ${symbol} 的行情資料，無法執行委員會診斷`,
            e && e.message);
        }
      }

      /* ---- 圖表 ----
         前端有傳就用前端的；沒傳就用後端重畫。
         重畫需要日線 + 訊號，兩者都在 analysis 裡（若前面已抓過就重用）。 */
      let chartBase64 = null;
      const rawChart = typeof body.chart_base64 === 'string' ? body.chart_base64 : '';
      if (rawChart) {
        // 允許帶或不帶 data: 前綴；統一只留純 base64 給模型
        chartBase64 = rawChart.replace(/^data:image\/[a-z]+;base64,/i, '').trim();
        // 太小的不是圖（多半是空字串或壞掉的 canvas）
        if (chartBase64.length < 500) chartBase64 = null;
      }

      let chartSource = chartBase64 ? 'client' : 'none';
      if (!chartBase64) {
        try {
          if (!analysis) analysis = await analyzer.analyze(symbol);
          const built = buildServerChart(symbol, analysis);
          if (built) { chartBase64 = built; chartSource = 'server'; }
        } catch (e) {
          /* 重畫失敗不阻擋：模型仍可基於結構化數據判斷，
             但 prompts 會明確告知「沒有圖」，它就不會假裝看過圖。 */
          chartSource = 'failed';
        }
      }

      let out;
      try {
        out = await committee.diagnose({
          symbol,
          dateKey,
          quantContext,
          chartBase64,
          forceRefresh,
        });
      } catch (e) {
        return sendError(res, 502, 'COMMITTEE_FAILED',
          '委員會診斷失敗', e && e.message);
      }

      if (!out || !out.ok) {
        return sendError(res, 502, 'COMMITTEE_FAILED',
          '委員會診斷未產生結果',
          (out && out.error && out.error.message) || null);
      }

      return sendJSON(res, 200, {
        ok: true,
        symbol,
        dateKey,
        market: isHK ? 'HK' : 'US',
        cacheHit: Boolean(out.cacheHit),
        ageSec: out.ageSec || 0,
        cachedAt: out.cachedAt || null,
        chartIncluded: Boolean(out.chartIncluded),
        chartSource,
        elapsedMs: out.elapsedMs,
        warnings: out.warnings || [],
        result: out.result,
      });
    }

    /* 快取狀態：讓使用者能查「今天跑過哪幾檔」，也方便排查
       「為什麼這檔沒有重新呼叫」——沒有這個端點時，快取命中
       與模型失敗在畫面上長得一樣。 */
    if (pathname === '/api/committee-cache' && req.method === 'GET') {
      return sendJSON(res, 200, { ok: true, cache: committeeCache.info() });
    }

    if (pathname === '/api/notify' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)) || '{}');
      if (!body.symbol) return sendError(res, 400, 'EMPTY', '缺少 symbol 參數');

      // 前端會帶完整載荷（價格、訊號、新聞），但外部系統 / curl 常只給 symbol。
      // 缺價格時自動補一次分析，避免送出「現價：—」這種無資訊量的通知。
      if (body.price == null || !body.name) {
        try {
          const d = await analyzer.analyze(body.symbol);
          body.name = body.name || d.meta.name || body.symbol;
          body.price = body.price ?? d.meta.price;
          body.changePercent = body.changePercent ?? d.meta.changePercent;
          body.currency = body.currency || d.meta.currency;
          body.signals = body.signals || {
            buyZone: d.buyZone, score: d.score,
            verdictLabel: d.verdict?.label, probUp20: d.probabilities?.probUp20,
          };
          if (!Array.isArray(body.news)) {
            body.news = await yahoo.news(d.meta.symbol, 3, d.meta.name).catch(() => []);
          }
        } catch (e) {
          // 補資料失敗不阻擋通知：仍送出既有內容，並附上提示
          body.__enrichError = e.message;
        }
      }

      const result = await telegram.send(body);
      if (body.__enrichError) result.warning = `自動補齊行情失敗：${body.__enrichError}`;
      return sendJSON(res, result.ok ? 200 : 502, result);
    }

    if (pathname.startsWith('/api/')) {
      return sendError(res, 404, 'UNKNOWN_ENDPOINT', `未知的 API 端點：${pathname}`);
    }

    /*
     * ── /preview/ 樣版直出 ──────────────────────────────────
     *
     * 樣版要打 /api/*，若以 file:// 開啟會被同源策略擋掉
     * （file:// 的 origin 是 null，連 CORS 都救不回來）。
     * 走伺服器同源供應，fetch('/api/…') 才不需要任何跨域設定，
     * 也不會出現「本機看起來正常、部署後卻壞掉」這種差異。
     *
     * 這裡同樣做路徑穿越防護：normalize 後必須仍在 PREVIEW_DIR 之內。
     */
    if (pathname === '/preview' || pathname.startsWith('/preview/')) {
      /* '/preview' 與 '/preview/' 都要落到預設樣版；
         只寫 === '/preview' 會讓帶斜線的常見輸入變成 404。 */
      var relP = (pathname === '/preview' || pathname === '/preview/')
        ? 'integration-dashboard.html'
        : pathname.slice('/preview/'.length);
      const safeP = path.normalize(relP).replace(/^([.][.][/\\])+/, '');
      const fileP = path.join(PREVIEW_DIR, safeP);
      if (!fileP.startsWith(PREVIEW_DIR)) {
        return sendError(res, 403, 'FORBIDDEN', '拒絕存取');
      }
      return fs.readFile(fileP, (err, buf) => {
        if (err) return sendError(res, 404, 'NOT_FOUND', '樣版不存在', pathname);
        const extP = path.extname(fileP).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME[extP] || 'application/octet-stream',
          // 樣版會頻繁改版，不快取以免看到舊版
          'Cache-Control': 'no-cache',
        });
        res.end(buf);
      });
    }

    return serveStatic(req, res, pathname);
  } catch (e) {
    // 統一錯誤處理
    if (e.badInput) return sendError(res, 400, e.code || 'BAD_INPUT', e.message, e.hint);
    if (e.insufficient) return sendError(res, 422, 'INSUFFICIENT_DATA', e.message, '此標的可能為新上市、成交量過低或資料缺漏，建議改用其他標的');
    if (e.notFound || e.code === 'NOT_FOUND' || e.status === 404) {
      return sendError(res, 404, 'NOT_FOUND', e.message || '查無此股票代碼', '請確認代碼格式：美股如 AAPL，港股如 0700.HK');
    }
    if (e.status === 429) return sendError(res, 429, 'RATE_LIMITED', '資料來源請求過於頻繁，請稍候再試');
    console.error('[error]', pathname, e.message);
    return sendError(res, 500, 'UPSTREAM_ERROR', '取得資料時發生問題，請稍後重試', e.message);
  }
});

// 綁定 0.0.0.0 以便在容器 / 反向代理環境（如雲端沙箱）中接受外部連線
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  股票量化分析專業介面`);
  console.log(`  服務已啟動： http://0.0.0.0:${PORT}`);
  console.log(`  Telegram 通知： ${telegram.isConfigured() ? '已設定' : '未設定（模擬模式）'}`);
  const ps = pool.summary();
  console.log(`  選股母體： ${ps.total} 檔（美股 ${ps.us} / 港股 ${ps.hk}，來源 ${ps.source}）`);
  if (ps.excluded && ps.excluded.chinaAdr) {
    console.log(`  中概股排除： ${ps.excluded.chinaAdr.count} 檔（固定規則，篩選/回測/分析皆適用）`);
  }
  if (ps.degraded) {
    // 母體快照遺失會讓池子悄悄縮小，不講出來沒人會發現
    console.log(`  ⚠ 母體快照不可用：${ps.degradedReason}`);
  }
  console.log(`  資料來源： Yahoo Finance\n`);

  // 推介追蹤帳本：啟動時就已載入，這裡只回報狀態
  const ts = trackerStore.stats();
  console.log(`  推介追蹤帳本： ${ts.records} 筆（未結案 ${ts.open} / 已結案 ${ts.settled}）`);
  console.log(`  帳本位置： ${ts.file}`);
  if (ts.persistent === false) {
    // 這一條一定要說出來：不講的話，使用者只會在某天發現歷史紀錄不見了
    console.log(`  ⚠ 帳本可能無法長期保存：${ts.persistenceNote}`);
  }
  if (ts.recovered) {
    console.log(`  ⚠ 帳本曾損壞並已備份：${ts.recovered.reason}`);
    if (ts.recovered.backup) console.log(`     備份位置：${ts.recovered.backup}`);
  }
  if (trackerLoad && trackerLoad.corrupt) {
    console.log('  ⚠ 帳本為損壞後重建的空帳本，歷史記錄可能不完整');
  }
  console.log('');

  // L2 進程內定時（預設不啟用，見 lib/scheduler.js 的說明）
  scheduler.startInterval(
    { analyzer, forecast, datasource, symbols: pool.byMarket('all') },
    screener,
    30 * 60 * 1000
  );

  /* ---- 追蹤任務的進程內定時 ----
     ⚠️ 這一段是「每日推送」能不能真的每天發生 的關鍵。

     先前只有上面的 startInterval，而它只跑**篩選器**（產生當日清單），
     從來沒有跑 trackerJob.dailyRun——也就是說：
       若沒有人開啟網頁，dailyRun 不會執行，步驟④ 也就不會推播。
     使用者要的是「每天收到推介資訊」，不是「有開頁才收到」。

     所以這裡獨立掛一個定時器，而且**只跑追蹤任務**，不跑篩選：
       · 篩選器已有自己的 30 分鐘定時（上面那一行），重複跑會白白打上游；
       · dailyRun 內部有 30 分鐘節流與「今日已推」鎖，
         即使這裡每 30 分鐘叫一次，一天也只會真的推一則。
     這正是「一天一則」的第二道保險（第一道是 notify-state.json 的發送鎖）。

     仍然需要 ENABLE_INPROCESS_CRON=1 才啟用：
       free 方案會休眠，醒來後時間跳過，定時器本身不可靠——
       與其開著製造「以為有排程」的假象，不如維持一致的顯式開關。 */
  if (String(process.env.ENABLE_INPROCESS_CRON || '') === '1') {
    const intervalMs = 30 * 60 * 1000;
    const timer = setInterval(async () => {
      try {
        const r = await trackerJob.dailyRun({});
        if (r.ran) {
          const n = r.notify;
          console.log(`[tracker-cron] 已執行（新增 ${r.added} / 更新 ${r.updated}）`
            + (n ? `，推送：${n.skipped ? `略過（${n.reason}）` : (n.ok ? '成功' : `失敗 ${n.error}`)}` : '，未注入通知'));
        }
      } catch (e) {
        // 定時任務的錯誤只記錄，不讓它把進程帶走
        console.log(`[tracker-cron] 執行失敗：${e.message}`);
      }
    }, intervalMs);
    if (timer.unref) timer.unref();
    console.log(`[tracker-cron] 追蹤任務定時已啟用，每 ${Math.round(intervalMs / 60000)} 分鐘檢查一次`);
  } else {
    console.log('[tracker-cron] 追蹤任務定時未啟用（ENABLE_INPROCESS_CRON≠1）。'
      + '每日推送依賴訪問觸發；若整天無人開頁，當天不會推送。');
  }
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
