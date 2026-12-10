'use strict';

/**
 * 資料來源調度層 —— 對外提供與 lib/yahoo 相同的介面，
 * 內部自動在多個行情來源之間選擇，讓上層（analyzer / server）無須感知來源差異。
 *
 * 來源優先序：
 *   1. Yahoo Finance  —— 資料最完整（含新聞）
 *   2. 東方財富       —— 涵蓋美股與港股，無 IP 限制
 *   3. 騰訊行情       —— 最後備援；實測部署沙箱僅放行此來源
 *
 * 自適應排序：記住上次成功的來源並優先嘗試，
 * 讓「某來源在當前網路環境不可用」的情況只需付一次探測成本。
 *
 * 為何需要多來源：不同部署環境的對外網路政策不同。
 * 實測本機可直連三者；雲端沙箱則僅騰訊可達（Yahoo 回 429、東方財富連線被拒）。
 */

const yahoo = require('./yahoo');
const em = require('./eastmoney');
const tencent = require('./tencent');
const alias = require('./alias');

/**
 * 強制指定來源（除錯／驗證用）：DATA_SOURCE=yahoo|eastmoney|tencent。
 * 未設定時為自動模式。
 */
const FORCE = String(process.env.DATA_SOURCE || '').toLowerCase();

const ALL = [
  { name: 'yahoo', mod: yahoo },
  { name: 'eastmoney', mod: em },
  { name: 'tencent', mod: tencent },
];

// 上一次成功使用的來源
let lastSource = null;

/**
 * 首選來源（未冷卻時固定排第一）。
 * 見 orderedProviders() 的註解：避免暫時降級變成永久降級。
 */
const PRIMARY = 'yahoo';

/**
 * 復權能力等級（數值越高越可信）：
 *   yahoo     → 2：提供 adjClose，可換算完整復權序列
 *   eastmoney → 1：端點本身就是前復權（qfq-native）
 *   tencent   → 0：`adj: 'none'`，拆股日前後會出現 10–20 倍斷崖
 *                   （規格 v1.3 §4.1 FP-2-R1：嚴禁餵進 forecast.predict）
 * 未列出的來源一律視為 0，讓它們只能當最後備援。
 */
const ADJ_RANK = { yahoo: 2, eastmoney: 1, tencent: 0 };

/**
 * 來源熔斷（circuit breaker）
 *
 * 部署環境常會「整體封鎖」某個來源（例如沙箱對 Yahoo 一直回 429、
 * 對東方財富連線被拒）。若每次都從頭嘗試，每個請求都要付出數秒逾時代價。
 * 這裡在來源失敗後將其冷卻一段時間，冷卻期內直接略過，改由其他來源接手。
 */
const PENALTY_MS = 5 * 60 * 1000;   // 冷卻 5 分鐘
const penalty = new Map();          // name -> 解除時間戳

function isPenalized(name) {
  const until = penalty.get(name);
  if (!until) return false;
  if (Date.now() > until) { penalty.delete(name); return false; }
  return true;
}
function penalize(name) { penalty.set(name, Date.now() + PENALTY_MS); }
function clearPenalty(name) { penalty.delete(name); }

/** 依「首選未冷卻者優先 → 上次成功者 → 未冷卻者 → 冷卻者」重排來源順序 */
function orderedProviders() {
  if (FORCE) return ALL.filter((p) => p.name === FORCE);

  /*
   * ── 為什麼首選來源要「無條件回歸第一位」─────────────────────
   *
   * 舊版是「上次成功者優先」，本意是省下探測成本。但 Yahoo 被限流
   * （429）冷卻 5 分鐘、備援 tencent 成功後 `lastSource` 就變成
   * 'tencent'；5 分鐘後冷卻解除，Yahoo 明明恢復了，卻仍因為
   * `lastSource` 排在 tencent 後面 —— 於是只要沒人重啟行程，
   * 全站就**永久**跑在騰訊源上（新聞、復權價一併失效）。
   *
   * 現在改為：首選來源只要「不在冷卻期」就固定排第一；
   * 冷卻期內自然落到後面（維持原本避免重複付逾時代價的行為）。
   * 冷卻到期後 `isPenalized` 會自動清除，不需要任何人重啟。
   */
  const healthy = ALL.filter((p) => !isPenalized(p.name));
  const cooled = ALL.filter((p) => isPenalized(p.name));

  const head = [];
  const rest = healthy.slice();
  const pi = rest.findIndex((p) => p.name === PRIMARY);
  if (pi >= 0) head.push(rest.splice(pi, 1)[0]);

  if (lastSource) {
    const li = rest.findIndex((p) => p.name === lastSource);
    if (li > 0) rest.unshift(rest.splice(li, 1)[0]);
  }

  return head.concat(rest, cooled);
}

/**
 * 以「復權能力」重排來源（僅供 chartWithAdj 使用）。
 *
 * 與 orderedProviders() 的差別只有一點：健康來源之間改按 ADJ_RANK
 * 降冪排序，冷卻者一律墊底（冷卻中的來源即使有復權能力也接不上，
 * 排前面只會多付一次逾時代價）。首選 yahoo 本身 rank 最高，
 * 因此在正常情況下結果與 orderedProviders() 的首位一致。
 */
function orderedProvidersByAdj() {
  if (FORCE) return ALL.filter((p) => p.name === FORCE);
  const all = orderedProviders();
  const healthy = all.filter((p) => !isPenalized(p.name));
  const cooled = all.filter((p) => isPenalized(p.name));
  const rank = (p) => (ADJ_RANK[p.name] === undefined ? 0 : ADJ_RANK[p.name]);
  // Array#sort 在 Node 11+ 為穩定排序：同等級者維持 orderedProviders 的相對順序
  healthy.sort((a, b) => rank(b) - rank(a));
  return healthy.concat(cooled);
}

/* ================================================================
 * 週期粒度守衛（granularity guard）
 * ================================================================
 *
 * ── 為什麼需要這一段 ──────────────────────────────────────────
 * 「小時線」上線後發現一個**靜默錯誤**：騰訊行情在使用者要求 1h 時，
 * 一律回傳**日線**（實測 AAPL 3mo：iv=1h 與 iv=1d 都是 66 根、
 * 中位間隔都是 24.00 小時）。它的 API 只認 day/week/month，
 * 收到不認識的 period 就默默退回 day，HTTP 200、資料完整、無錯誤。
 *
 * 這個錯誤為什麼特別危險：
 *   使用者按下「小時」，圖上出現的仍是日 K，而**副標寫著「小時線」**。
 *   兩者都看起來正常，沒有任何機制會發現 —— 正是本專案反覆防堵的
 *   「靜默語意替換」（cf. 附錄 E.8）。
 *
 * ── 為什麼不在各 provider 裡修 ────────────────────────────────
 * 在 tencent.js 裡丟一個錯誤當然也能擋住，但那只修了一個來源。
 * 這是**契約層**的問題：任何來源只要「無法提供比日線更細的粒度」，
 * 就該被視為「這個請求失敗」，讓調度層換下一個來源。
 * 放在這裡，未來新增來源自動受保護。
 *
 * ── 判定方式：中位數間隔 ──────────────────────────────────────
 * 用中位數而非平均數：日線在週末有 72 小時的空檔、美股有假日，
 * 平均數會被這些長間隔拉高。中位數對「絕大多數相鄰間隔」有代表性，
 * 週末的長間隔只是少數樣本，不會影響判定。
 *
 * 只檢查「比日線細」的週期（1m/5m/15m/30m/1h）。日線及以上不檢查 ——
 * 那時「間隔比預期短」反而是正常的（盤中即時報價會多一根未收盤的 K），
 * 而且日線是既有行為，多加一道判斷只會增加誤殺風險。
 */

/** 各週期的名目間隔（毫秒） */
const INTERVAL_MS = {
  '1m': 60 * 1000,
  '5m': 5 * 60 * 1000,
  '15m': 15 * 60 * 1000,
  '30m': 30 * 60 * 1000,
  '1h': 60 * 60 * 1000,
};

/** 容許倍數：中位間隔超過「名目間隔 × 這個倍數」即判定粒度不符 */
const GAP_TOLERANCE = 3;

/**
 * 相鄰 K 線的中位間隔（毫秒）。少於 2 根時無法判斷，回 null。
 * @param {Array<{t:number}>} candles
 * @returns {number|null}
 */
function medianGapMs(candles) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const gaps = [];
  for (let i = 1; i < candles.length; i += 1) {
    const a = Number(candles[i - 1].t);
    const b = Number(candles[i].t);
    if (!isFinite(a) || !isFinite(b)) continue;
    const d = b - a;
    if (d > 0) gaps.push(d);
  }
  if (!gaps.length) return null;
  gaps.sort((x, y) => x - y);
  return gaps[Math.floor(gaps.length / 2)];
}

/**
 * 這份 K 線是否真的符合請求的週期。
 *
 * @param {string} interval 使用者請求的週期（1d / 1wk / 1h …）
 * @param {Array} candles
 * @returns {{ok:boolean, reason?:string, medianGapMs?:number}}
 */
function checkGranularity(interval, candles) {
  const nominal = INTERVAL_MS[interval];
  // 日線及以上：不檢查（見上方說明）
  if (!nominal) return { ok: true };
  if (!Array.isArray(candles) || candles.length < 2) {
    // 只有一根時無法算間隔，不因此拒絕（可能真的只抓到一根）
    return { ok: true };
  }
  const med = medianGapMs(candles);
  if (med === null) return { ok: true };
  const limit = nominal * GAP_TOLERANCE;
  if (med <= limit) return { ok: true };
  return {
    ok: false,
    medianGapMs: med,
    reason: `要求 ${interval}，但回傳的中位間隔為 ${(med / 3600000).toFixed(2)} 小時`,
  };
}

/** 判斷錯誤是否屬於「可換來源重試」的類型（限流 / 連線 / 上游故障） */
function isFailoverWorthy(e) {
  if (!e) return false;
  // 明確標記（解析失敗、被代理攔截等）優先採用
  if (e.failover) return true;
  if (e.status === 429) return true;
  if (e.status >= 500 && e.status < 600) return true;
  // 連線類錯誤（ECONNRESET / 逾時 / DNS / 連線被拒）沒有 status
  if (e.status === undefined) {
    const msg = (e.message || '') + ' ' + (e.cause?.code || '') + ' ' + (e.name || '');
    if (/fetch failed|timeout|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|aborted|UND_ERR_SOCKET|SyntaxError|not valid JSON|Unexpected token/i.test(msg)) return true;
  }
  return false;
}

/**
 * 依序嘗試多個來源，回傳第一個成功的結果。
 * 業務性錯誤（找不到標的、資料不足）不換來源，直接拋出。
 */
async function firstSuccess(method, args) {
  const providers = orderedProviders();
  if (!providers.length) throw new Error(`未知的 DATA_SOURCE：${FORCE}`);

  let lastErr = null;
  const failed = [];
  for (const p of providers) {
    const fn = p.mod[method];
    if (typeof fn !== 'function') continue;
    try {
      const value = await fn.apply(p.mod, args);
      // 空陣列（例：搜尋無結果）不算成功，讓下一個來源有機會嘗試
      if (method === 'search' && Array.isArray(value) && value.length === 0) {
        /* 標記成業務性結果，而不是「上游故障」。
           差別在呼叫端：前者要回 200 + 空清單（使用者查了一個
           不存在的代碼，這是正常操作），後者才該回 5xx。
           沒有這個標記時，server.js 的 /api/search 那段
           「查無結果 → 200」永遠到不了，因為這個 Error 會先
           被最外層的 catch 當成未知錯誤吞成 500。

           刻意**不**設 badInput：那會讓 server.js 的
           `if (e.badInput) return 400` 分支把「查無結果」講成
           「輸入有誤」。這兩件事不同——前者是查得到但沒有，
           後者是根本不能查。

           ── 為什麼只有 `code`，沒有 `noResults`（v1.0.94）──────
           合併 demo/feedback 時我曾在這裡同時設 `code` 與
           `noResults` 兩個旗標，理由是「兩邊各自認一個，都設最保險」。
           那個判斷是錯的：專案裡從頭到尾**只有 `code` 一個消費端**
           （下面 search() 的轉換，以及 server.js 的 /api/search），
           `noResults` 是我自己憑空加的第二個旗標，沒有任何讀者。
           留著它不會壞，但會讓下一個讀這段的人以為有兩種慣例要同步維護，
           於是去查一份不存在的差異。
           真正的合併風險是「少設了 `code`」，所以只留一個就夠了——
           而且 tests/integration-conflicts-unit.cjs 的 E2 正是靠
           `code === 'NOT_FOUND'` 這個精確形狀守著的。 */
        const e = new Error('查無結果');
        e.code = 'NOT_FOUND';
        e.hint = '查無相關結果，請嘗試其他關鍵字或確認代碼是否正確';
        lastErr = e;
        continue;
      }
      lastSource = p.name;
      clearPenalty(p.name);            // 成功即解除冷卻
      return value;
    } catch (e) {
      lastErr = e;
      if (!isFailoverWorthy(e)) throw e;
      failed.push(p.name);
    }
  }
  // 全部可換來源都失敗 → 冷卻它們，避免後續請求重複付逾時代價
  for (const name of failed) penalize(name);
  throw lastErr;
}

/* 搜尋：
 * 中文一律優先查本地別名索引（最穩定且零延遲），
 * 其次才走上游；英文 / 代碼直接走上游多來源。
 */
async function search(q) {
  const trimmed = String(q || '').trim();
  if (!trimmed) return [];

  if (alias.hasChinese(trimmed)) {
    const local = alias.suggestions(trimmed);
    if (local.length) { lastSource = 'local-alias'; return local; }
  }

  try {
    return await firstSuccess('search', [q]);
  } catch (e) {
    const local = alias.suggestions(trimmed);
    if (local.length) { lastSource = 'local-alias'; return local; }
    /*
     * 「查無結果」不是故障，是**正常的查詢結果**。
     *
     * 這裡回空陣列，讓 /api/search 走它原本就寫好的那條路
     * （count: 0 + 「查無 X 相關結果」的提示 → HTTP 200）。
     *
     * 先前不轉換的後果：這個 Error 沒有任何 status，
     * 於是落到 server.js 最外層的通用 catch，回 500
     * 「取得資料時發生問題，請稍後重試」——使用者打錯一個字母，
     * 看到的是「伺服器壞了」，而 console 也多一條紅色 500。
     * 前端那條查無結果的提示因為拿不到 200 而永遠不會顯示。
     *
     * firstSuccess 會在所有來源都回空時丟出帶標記的例外
     * （見上方的標記說明）。這裡把它轉回空陣列，讓 server.js 那段
     * 「查無「q」相關結果」的 200 分支真的跑得到——那段程式碼本來就
     * 寫好了、文案也是對的，只是被這個例外擋在前面從未執行。
     *
     * 條件就是 `code === 'NOT_FOUND'` 一條。合併時我曾經加上第二個
     * 旗標 `noResults` 並在這裡一起檢查，但那個旗標沒有任何生產者
     * 也沒有第二個消費者（詳見上方 firstSuccess 的說明），
     * 留著只會讓人以為要維護兩套慣例。單一條件也讓
     * tests/integration-conflicts-unit.cjs 的 E2 能用精確形狀守住它。
     *
     * 沒有這個標記的例外照樣往上拋：那才是真的上游故障，
     * 本來就該是 5xx。
     */
    if (e && e.code === 'NOT_FOUND') return [];
    throw e;
  }
}

/* K 線 */
async function chart(symbol, range, interval) {
  const providers = orderedProviders();
  if (!providers.length) throw new Error(`未知的 DATA_SOURCE：${FORCE}`);

  let lastErr = null;
  const failed = [];
  for (const p of providers) {
    const fn = p.mod.chart;
    if (typeof fn !== 'function') continue;
    try {
      const value = await fn(symbol, range, interval);
      const candles = (value && value.candles) || [];
      /*
       * 粒度守衛：不認識 1h 的來源會回日線（見上方長註解）。
       * 這種回應不算成功，換下一個來源試。
       */
      const g = checkGranularity(interval, candles);
      if (!g.ok) {
        const e = new Error(`${p.name} 無法提供 ${interval} 粒度（${g.reason}）`);
        e.failover = true;
        e.granularity = g;
        throw e;
      }
      lastSource = p.name;
      clearPenalty(p.name);
      return value;
    } catch (e) {
      lastErr = e;
      if (!isFailoverWorthy(e)) throw e;
      failed.push(p.name);
    }
  }
  for (const name of failed) penalize(name);
  throw lastErr;
}
/**
 * K 線（附復權資訊）—— 供 FP 使用
 *
 * 與 chart() 的差異：額外回傳 adjClose（Yahoo）或標記 adj（其他來源），
 * 讓上層能判斷「這份序列是否可用於計算報酬」。
 *
 * 為什麼不重用 firstSuccess：
 *   一般 K 線取數「有資料就可用」，但 FP 對復權的要求是硬性的。
 *   若沿用 firstSuccess，Yahoo 失敗時會自動落到騰訊，回傳一份
 *   **未復權**的序列；上層若沒檢查 adj 就會算出跨拆股日 -90% 的
 *   假報酬。這裡改為把 adj 一併帶出，讓 predict() 依 adj 決定
 *   是否預測（規格 §4.1 FP-2-R1）。
 *
 * 沒有 chartWithAdj 的來源直接略過（目前 Yahoo / 東方財富 / 騰訊皆有）。
 *
 * ── 為什麼來源順序要「按復權能力」重排而不是照一般順序 ──────────
 * 一般取數是「有資料就可用」，所以沿用 `orderedProviders()` 的
 * 「上次成功者優先」很合理。但復權序列的需求相反：
 * 騰訊排第一時**一定**回 `adj: 'none'`，呼叫端只能誠實降級成
 * `adj_unavailable` —— 明明 Yahoo 就在旁邊活著，卻因為一次限流
 * 讓全站預測功能連續失效好幾個小時。
 * 所以這裡把「具復權能力」的來源提前（yahoo → eastmoney），
 * 不復權的 tencent 只當最後備援（K 線檢視仍可用，僅不預測）。
 *
 * @param {string} symbol
 * @param {string} range 預設 10y：FP 需要 ≥250 根訓練樣本，
 *                       且 10y 與既有 2y 管線的尾部逐位元相同，
 *                       不影響 AC-01
 * @param {string} interval
 * @param {object} [opts]
 * @param {boolean} [opts.requireAdj=true] 是否要求復權能力。
 *   設 false 時退回一般來源順序（供只畫 K 線的呼叫端省一次探測）。
 * @returns {Promise<{candles:Array, adjClose:Array|null, adj:string, source:string, bars:number}>}
 */
async function chartWithAdj(symbol, range = '10y', interval = '1d', opts) {
  const requireAdj = !opts || opts.requireAdj !== false;
  const providers = requireAdj ? orderedProvidersByAdj() : orderedProviders();
  if (!providers.length) throw new Error(`未知的 DATA_SOURCE：${FORCE}`);

  let lastErr = null;
  const failed = [];
  const empty = [];
  for (const p of providers) {
    const fn = p.mod.chartWithAdj;
    if (typeof fn !== 'function') continue;
    try {
      const value = await fn(symbol, range, interval);
      if (!value || !Array.isArray(value.candles) || !value.candles.length) {
        /*
         * 空結果**不得短路**。
         *
         * 實例：tencent 的 lmt 超過 2000 時上游回 200 + 空 data，
         * 看起來就是「查無此標的」；舊版在這裡把 lastErr 標成
         * notFound 後 continue，本身不算錯 —— 但它同時讓
         * `lastSource` 保持在上一個來源，後續請求繼續從同一顆
         * 地雷開始踩。這裡改為明確記錄「這一源回空」，
         * 其他健康來源照樣要試過一輪，全部回空才宣告查無此標的。
         */
        empty.push(p.name);
        const e = new Error(`${p.name} 回傳空資料`);
        e.failover = true;
        throw e;
      }
      /*
       * 粒度守衛 —— 這條是「小時線」上線的必要條件。
       *
       * 騰訊收到 1h 會靜默回日線（實測中位間隔 24.00 小時、HTTP 200、
       * 資料完整）。若不攔下，使用者按「小時」看到的是日 K，
       * 而副標寫著「小時線」—— 兩邊都看起來正常。這種錯誤本專案
       * 沒有別的機制可以發現，只能在契約層擋。
       *
       * 標成 failover 讓調度層換來源（Yahoo 有真正的小時線），
       * 全部來源都不支援時才拋錯，由呼叫端顯示「此標的無小時線」。
       */
      const g = checkGranularity(interval, value.candles);
      if (!g.ok) {
        const e = new Error(`${p.name} 無法提供 ${interval} 粒度（${g.reason}）`);
        e.failover = true;
        e.granularity = g;
        throw e;
      }
      lastSource = p.name;
      clearPenalty(p.name);
      return {
        candles: value.candles,
        adjClose: value.adjClose || null,
        // 來源若自行標記 adj（如騰訊 'none'）則沿用，否則交由 adjust 判定
        adj: value.adj || null,
        source: p.name,
        bars: value.candles.length,
        meta: value.meta || null,
      };
    } catch (e) {
      lastErr = e;
      /*
       * 「查無此標的」是**單一來源**的結論，不是調度層的結論。
       * 上游對不認得的代碼後綴、超出筆數上限、暫時缺資料，
       * 都可能回空或 404；此時必須讓其他健康來源再試一次，
       * 直接拋出會讓「騰訊不認得但 Yahoo 認得」的標的整檔消失。
       */
      if (e && (e.notFound || e.status === 404)) { empty.push(p.name); continue; }
      if (!isFailoverWorthy(e)) throw e;
      failed.push(p.name);
    }
  }
  for (const name of failed) penalize(name);
  // 全部來源都回空 → 才是真的查無此標的（保留 notFound 旗標給上層判斷）
  if (empty.length === providers.length) {
    const e = new Error('查無此標的的行情資料');
    e.notFound = true;
    e.tried = empty.slice();
    throw e;
  }
  throw lastErr;
}

/* 即時報價 */
async function quote(symbol) {
  return firstSuccess('quote', [symbol]);
}

/**
 * 新聞：僅 Yahoo 提供。
 * 新聞屬加分項，任何失敗都回空陣列，不應導致整體分析失敗。
 */
async function news(symbol, count = 5, name = null) {
  /*
   * 只有 Yahoo 提供新聞，所以判斷條件必須是「Yahoo 在不在冷卻期」，
   * 不是「上一次成功的來源是不是 Yahoo」。
   *
   * 後者會在 Yahoo 恢復後仍然回空：一次限流把 lastSource 變成
   * 'tencent'，而騰訊永遠不會是 'yahoo' —— 於是新聞區塊整段消失，
   * 直到行程重啟。改成查冷卻表，5 分鐘後自動恢復。
   */
  if (isPenalized('yahoo')) return [];
  try {
    return await yahoo.news(symbol, count, name);
  } catch {
    return [];
  }
}

/**
 * 期權鏈：僅 Yahoo 提供（東方財富 / 騰訊皆無此端點）。
 *
 * 回傳契約（重要，上層據此區分不同的「不可用」原因）：
 *   - 回傳物件 → 取得期權鏈
 *   - 回傳 null → 上游明確表示「此標的無期權市場」（如港股）
 *   - 擲出錯誤 → 取用失敗（限流 / 連線 / 逾時），屬暫時性問題
 *
 * 差異很關鍵：前者是「本來就沒有」，後者是「這次沒抓到」，
 * 若混為一談，使用者會誤以為美股沒有期權鏈。
 * 期權屬進階加分項，無論哪種情況都不影響整體分析。
 */
async function options(symbol, expiration = null) {
  if (FORCE && FORCE !== 'yahoo') {
    const e = new Error(`目前資料來源（${FORCE}）不提供期權鏈，僅 Yahoo 提供。`);
    e.noOptionsProvider = true;
    throw e;
  }
  if (lastSource && lastSource !== 'yahoo') {
    // Yahoo 已知不可用（被冷卻或最後成功者非 Yahoo），不必白等一次逾時
    const e = new Error('目前連線環境無法連上 Yahoo，期權鏈暫時無法取得。');
    e.noOptionsProvider = true;
    throw e;
  }
  return yahoo.options(symbol, expiration);
}

module.exports = {
  search,
  chart,
  chartWithAdj,
  quote,
  news,
  options,
  marketOf: yahoo.marketOf,
  /* 粒度守衛對外開放：測試要能直接斷言「騰訊的日線被擋下」 */
  checkGranularity,
  medianGapMs,
  INTERVAL_MS,
  get lastSource() { return lastSource; },
  get providers() { return ALL.map((p) => p.name); },
  /*
   * ── 測試用內部介面（勿在業務路徑使用）──────────────────────
   *
   * 「冷卻恢復後首選來源要回歸第一位」這件事，是**時間相依**的行為：
   * 必須先讓某個來源被冷卻、把 lastSource 改成備援，再模擬「冷卻到期」。
   * 用真實網路與 5 分鐘等待去驗它是不可能的（測試會跑到天亮），
   * 所以把排序與冷卻表開放給測試直接操作 —— 這是唯一能離線驗證
   * 「永久降級」不會復發的方式。業務程式碼一律走 chart/chartWithAdj。
   */
  __test: {
    orderedProviders,
    orderedProvidersByAdj,
    penalize,
    clearPenalty,
    isPenalized,
    setLastSource(name) { lastSource = name || null; },
    reset() { lastSource = null; penalty.clear(); },
    ADJ_RANK,
  },
};
