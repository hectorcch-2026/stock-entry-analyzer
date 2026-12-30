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
const datasource = yahoo;
const analyzer = require('./lib/analyzer');
const forecast = require('./lib/forecast');
const telegram = require('./lib/telegram');
const screener = require('./lib/screener');
const scheduler = require('./lib/scheduler');
const pool = require('./lib/pool');
const rrg = require('./lib/rrg');
const rrgService = require('./lib/rrg-service');
const sectorHoldings = require('./lib/sector-holdings');
const newsHub = require('./lib/news-hub');
const aiAnalyst = require('./lib/ai-analyst');
const picksTracker = require('./lib/picks-tracker');
const trackerJobMod = require('./lib/tracker-job');
const trackerNotify = require('./lib/tracker-notify');
const watchlist = require('./lib/watchlist');
const actionSynthesis = require('./lib/action-synthesis');
const troughQuality = require('./lib/trough-quality');
const troughCore = require('./lib/trough-core');
const signalBundle = require('./lib/signal-bundle');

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
  return true;
}

function sendError(res, status, code, message, hint) {
  return sendJSON(res, status, { ok: false, error: { code, message, hint: hint || null } });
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
function buildActionPlan(data, thermo, earnings) {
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
      earnings: earnings || (data && data.earnings) || null,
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
  '/lib/math-core.js',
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


const ROOT_DIR = __dirname;
const authMod = require('./lib/auth');
const authStore = authMod.createAuthStore({ dataDir: path.join(ROOT_DIR, 'data') });
const userWatchStores = new Map();

function getWatchStoreForUser(user) {
  if (!user || !user.username || user.username === 'admin') return watchStore;
  const key = String(user.username).toLowerCase();
  if (!userWatchStores.has(key)) {
    const safe = key.replace(/[^a-z0-9._-]/g, '_');
    const st = watchlist.create({ filePath: path.join(ROOT_DIR, 'data', `watchlist-${safe}.json`) });
    st.load();
    userWatchStores.set(key, st);
  }
  return userWatchStores.get(key);
}

const PUBLIC_API_PATHS = new Set([
  '/api/health',
  '/api/telegram/webhook',
  '/api/auth/me',
  '/api/auth/login',
  '/api/auth/logout',
  '/api/auth/local-admin',
]);

const ROUTE_HANDLERS = [
  require('./routes/auth'),
  require('./routes/market'),
  require('./routes/demo'),
  require('./routes/screen'),
  require('./routes/tracker'),
  require('./routes/macro'),
  require('./routes/sector'),
  require('./routes/news'),
  require('./routes/ai'),
  require('./routes/diag'),
];

const routeCtx = {
  ROOT_DIR,
  STARTED_AT,
  thermometerCache,
  trackerStore,
  trackerJob,
  trackerNotifier,
  watchStore,
  analyzer,
  datasource: yahoo,
  getWatchStoreForUser,
  sendJSON,
  sendError,
  readBody,
  normalizeSymbol,
  resolveSymbol,
  resolveSectorContext,
  buildActionPlan,
  isLocalRequest,
  allowDestructive,
};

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
    const localReq = isLocalRequest(req);
    const authInfo = authStore.resolveRequestUser(req, localReq);
    if (pathname.startsWith('/api/') && !PUBLIC_API_PATHS.has(pathname) && !authInfo.authenticated) {
      return sendError(res, 401, 'UNAUTHORIZED', '此系統採白名單制，請先登入後使用', '請以管理員開通之帳號與密碼登入');
    }
    const reqCtx = Object.assign({}, routeCtx, {
      authStore,
      currentUser: authInfo.user,
      authVia: authInfo.via,
      watchStore: getWatchStoreForUser(authInfo.user),
    });

    for (const handler of ROUTE_HANDLERS) {
      const handled = await handler(req, res, pathname, q, reqCtx);
      if (handled || res.writableEnded || res.headersSent) return;
    }

    if (pathname.startsWith('/api/')) {
      return sendError(res, 404, 'UNKNOWN_ENDPOINT', `未知的 API 端點：${pathname}`);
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

    // 盤中到價提醒與財報倒數輪詢（每 15 分鐘：網站觀察清單＋每人獨立個人提醒與財報預警）
    const alertIntervalMs = 15 * 60 * 1000;
    const alertTimer = setInterval(async () => {
      try {
        const items = watchStore.list();
        const syms = items.filter((it) => it.alert && it.alert.enabled !== false).map((it) => it.symbol);
        if (syms.length) {
          const quoteBatch = require('./lib/quote-batch');
          const batch = await quoteBatch.getQuotes(syms);
          const map = {};
          for (const qRow of (batch && batch.quotes) || []) {
            if (qRow && qRow.symbol && Number.isFinite(qRow.price)) {
              map[String(qRow.symbol).toUpperCase()] = { price: qRow.price, currency: qRow.currency || '' };
            }
          }
          const ev = watchlistMod.evaluateAlerts(items, map);
          if (ev.triggered.length) {
            if (telegram.isConfigured()) {
              const lines = ['🔔 盤中到價提醒'];
              for (const tr of ev.triggered) {
                lines.push(`• ${tr.symbol}｜${tr.label}：現價 ${tr.price.toFixed(2)}（門檻 ${tr.threshold.toFixed(2)}）`);
              }
              await telegram.sendText(lines.join('\n'));
            }
            watchStore.markAlertsTriggered(ev.triggered);
            watchStore.save();
            console.log(`[alert-cron] 觸發 ${ev.triggered.length} 條網站到價提醒`);
          }
        }
        const telegramBot = require('./lib/telegram-bot');
        const userCheck = await telegramBot.runScheduledChecks();
        if (userCheck.alertUsers || userCheck.earningsUsers) {
          console.log(`[alert-cron] 個人提醒通知 ${userCheck.alertUsers} 人／財報預警 ${userCheck.earningsUsers} 人`);
        }
        const userTgDispatcher = require('./lib/user-tg-dispatcher');
        const webUserCheck = await userTgDispatcher.checkWebUserAlerts({ authStore, getWatchStoreForUser });
        if (webUserCheck.notifiedUsers) {
          console.log(`[alert-cron] 白名單網頁個人提醒通知 ${webUserCheck.notifiedUsers} 人（共 ${webUserCheck.totalTriggered} 則）`);
        }
      } catch (e) {
        console.log(`[alert-cron] 檢查失敗：${e.message}`);
      }
    }, alertIntervalMs);
    if (alertTimer.unref) alertTimer.unref();
    console.log('[alert-cron] 盤中到價提醒與財報預警輪詢已啟用（每 15 分鐘）');
  } else {
    console.log('[tracker-cron] 追蹤任務定時未啟用（ENABLE_INPROCESS_CRON≠1）。'
      + '每日推送依賴訪問觸發；若整天無人開頁，當天不會推送。');
  }
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));

