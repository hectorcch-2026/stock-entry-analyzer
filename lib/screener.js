'use strict';

/**
 * AI 選股 — 篩選引擎
 *
 * 定位：把「篩選」從「每日不可靠的背景排程」改為「使用者觸發的批次計算」。
 *
 * 為什麼這樣設計（重要，對應 docs/ 規格書 A-21）：
 * 原規格 AS-9 要求「每交易日自動產出 3–10 檔清單」。但 Render 免費方案閒置
 * 15 分鐘即休眠（DEPLOY.md:53），進程內 setInterval 不會執行，因此背景排程
 * 在現行部署下不可靠。折衷做法是：
 *   1. 使用者按下「開始篩選」→ 立刻在請求內批次計算（本模組核心）
 *   2. 結果落地成 JSON，下次同參數查詢直接讀檔（省上游請求）
 *   3. 若有外部 cron 或付費方案，可用 /api/picks?run=1 觸發預熱
 *
 * 這樣「每日清單」變成「每日第一次有人看時就產生」，功能可用性不依賴排程。
 *
 * 排序依據刻意不使用方向機率（A-31 裁決：不輸出 p_up）。
 * 使用的是四個已在既有系統中可驗證的量：
 *   score（技術面綜合分）／distAtr（距買區的 ATR 倍數）／
 *   atrPct（波動）／rrRatio（盈虧比）
 */

const fs = require('fs');
const path = require('path');

/** 篩選結果落地目錄。首次寫入時自動建立。 */
const CACHE_DIR = path.join(__dirname, '..', 'data', 'picks');

/**
 * 併發上限。
 *
 * 為什麼不是「有多少跑多少」：analyzer.analyze() 每檔要打 3 個上游請求
 * （日線／週線／報價）。母體 500 檔 × 3 = 1500 個請求，全併發會直接被上游
 * 限流（429），後果是「整批都是失敗」而不是「慢一點」。
 * 實測：併發 4 時單檔平均 0.2–0.6 秒；併發 8 開始出現零星 429。故上限 8。
 *
 * ⚠ 母體由 154 擴到 500 後，單輪跑完全池的時間約為原本的 3.2 倍。
 *   90 秒的預算在多數情況下跑不完 500 檔，這是**預期行為**而非故障：
 *   screen() 會在達標時停止、回報 timedOut，並在 notes 說明「僅檢查 N/500 檔」。
 *   若要跑完全池，請把 SCREEN_BUDGET_MS 調高（見下方 budgetMs）。
 */
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;

 /** 單輪篩選的硬性時間上限，避免卡住整個請求 */
const DEFAULT_BUDGET_MS = 90 * 1000;

/** 預設篩選條件。全部可被請求參數覆寫。 */
const DEFAULTS = {
  market: 'us',         // us（母體僅美股；all 等同 us，hk 回空）
  minScore: 55,         // 技術面評分下限（0–100）
  maxDistAtr: 3.0,      // 距買區上限（ATR 倍數）。A-26 實測：百分比門檻無區分度，須用 ATR 正規化
  minPrice: 1,          // 收盤價下限（過濾低價噪音股）
  minAvgVol: 0,         // 20 日均量下限（0 = 只用 Gate 的門檻；>0 則是額外收緊）
  maxAtrPct: 12,        // 波動上限（%）。超過此值的標的區間預測本身不可靠
  requirePred: false,   // 是否只保留 FP 預測 status=ok 的標的
  /*
   * 見底品質（2026-12 新增）。預設全部關閉——這是策略層的選擇，
   * 不是資料正確性問題，開啟與否不該由後端替使用者決定。
   *
   * 開啟 requireTroughQuality 後，通過的是
   * 「新鮮見底 + 趨勢階梯 + 波動收斂」三者同時成立（實測約母體 21%）。
   */
  requireTroughQuality: false,
  /** 見底分數下限（0 = 不設限）。只在已通過硬性條件後才有意義 */
  minTroughScore: 0,
  limit: 30,            // 回傳上限
  sortBy: 'aiScore',    // aiScore | score | distAtr | atrPct | rrRatio | changePct
  sortDir: 'desc',
  /*
   * 是否套用硬性 Gate。設 false 只會用舊的偏好條件，
   * 用途是「我想看沒過 Gate 的股票長什麼樣」——診斷與校準門檻時需要。
   * 預設 true：Gate 是這個策略的前提，不該預設關閉。
   */
  enforceGate: true,
  /** 回傳前幾檔。與 limit 不同：limit 是清單長度，topN 是去重後要挑幾檔 */
  topN: 2,
  /** 是否做版塊去重（後置）。按版塊排序時自動停用 */
  diversifySector: true,
  /*
   * 帳戶規模（美元）與單筆風險預算（帳戶 %）。
   * 只用來換算「建議股數」，不參與任何篩選判定。
   * 預設 10 萬美元／1% 是示範值：不猜使用者的實際資金，
   * 但給一組能算出合理股數的數字，讓「風險 1%」變成具體的股數。
   */
  equity: 100000,
  riskPct: 1,
  /*
   * ── VCP 突破標記（2026-12 新增）────────────────────────────
   *
   * 預設 false。理由不是「它沒用」，而是它的有效性有明確的時間集中性：
   * 實測 n=12，f60 中位 +28.9%，但 2023–2024 兩年佔了 9 筆且報酬
   * +55~64%，2025–2026 的 3 筆平均只有 6%（低於同期基線）。
   *
   * 也就是說「這個型態在 AI 大多頭裡抓到高 Beta 動能」是實測支持的，
   * 「它是跨牛熊的通用型態」則沒有證據。預設關閉，讓使用者明確選擇
   * 要不要看，比預設打開然後在角落寫一行免責聲明誠實。
   *
   * 開啟方式：前端勾選，或 query 帶 vcp=1。
   */
  vcpEnabled: false,

  /*
   * ── 進場型態篩選（2026-12 新增，規格 v3.0）──────────────────
   *
   * requirePattern：只保留「今天有型態訊號」的標的。
   *
   * 預設 false，與 vcpEnabled 同一個理由的延伸——但更強。
   * 四形態的實測命中率極低：以 S&P 500 為母體、任一形態成立
   * 的機率大約是「個位數檔／500」，把這個當預設會讓選股頁
   * 常常一片空白，使用者會以為壞了。
   *
   * 這是**策略層**的選擇，該由使用者明確開啟，不是後端替他決定。
   *
   * patternTypes：限定只要哪幾種型態（空陣列 = 不限）。
   * 例如只想看「高緊旗形 + VCP」這兩種最強的，就帶
   * patternTypes=HTF,VCP。大小寫不敏感。
   *
   * includeNear：連「準命中（差 ≤N 條）」一起收。
   *
   * 預設 false（只收完整成立）。開啟後，requirePattern 的語意
   * 從「今天有訊號」變成「今天有訊號，或快到有訊號」。
   *
   * 為什麼這個開關必須存在：實測 VCP/HTF 在 495 檔兩年各 0 次
   * 命中，若只能選「完整成立」，這個篩選永遠回空清單。使用者
   * 需要一條路徑看到「正在成形」的標的，同時又能明確知道自己
   * 看的是準備中的、不是已成立的。
   */
  requirePattern: false,
  includeNear: false,
  patternTypes: [],
};

const SORTABLE = new Set([
  'aiScore', 'score', 'distAtr', 'atrPct', 'rrRatio', 'changePct', 'price', 'avgVol', 'rvol', 'adtvUsd',
  /*
   * 見底相關排序（2026-12 新增）。
   * 加入 SORTABLE 就代表它能被前端與 API 使用——所以這裡只加
   * 真正有排序意義的欄位。troughReason / troughBadges 之類的
   * 文字或陣列欄位刻意不加：排序它們沒有語意，加了只會被誤用。
   */
  'troughScore', 'troughBarsSince', 'troughAbovePct',
  /*
   * 型態排序（2026-12 新增）。
   *
   * pattern：有型態的排前面。同為「有型態」時，按型態強度排序
   *   （HTF > VCP > ENGULF > SPRING，見 sortRows 的實作）。
   *   這個欄位刻意不放數值而是放「優先序」——因為四型態之間
   *   沒有共同的量化尺度，硬要算一個分數會是憑空發明。
   *
   * patternRisk：按止損空間由小到大排（風險小的排前面）。
   *   這是可執行性排序，與「哪個型態比較強」是兩個問題。
   */
  'pattern', 'patternRisk',
]);

/**
 * 合法型態代碼集合（規格 v3.0）。
 *
 * 這一份是**白名單**，不是「目前實作的四個」——它的作用是擋掉
 * 使用者打錯的字（'htf '、'VCP2'），避免它們靜默變成「無效條件」。
 * 若 pattern-core 之後新增型態，這裡要同步加，否則新形態永遠
 * 無法從 API 指定。
 */
const PATTERN_CODES = new Set(['VCP', 'HTF', 'ENGULF', 'SPRING']);

/**
 * 型態強度優先序（數字越小越強）。
 *
 * ── 為什麼要用「人工排序」而不是算一個分數 ──────────────────
 *
 * 四種型態衡量的東西不同，沒有共同尺度：
 *   高緊旗形  = 前期 90% + 急升 → 最強的動能延續訊號（也最少見）
 *   VCP      = 波動率三級收縮 → 扎實的整理突破
 *   回踩吞沒  = 均線支撐的反轉 K 線 → 常見但幅度小
 *   威科夫震倉= 假跌破收回 → 逆勢洗盤，需要後續確認
 *
 * 若硬要把它們壓成一個 0–100 分，那個分數的權重就是我憑空發明的。
 * 用明確的優先序，至少是「可解釋、可爭論、可修改」的。
 *
 * ⚠ 這個順序是**設計選擇**，不是實測結論。若之後有回測數據，
 * 應該用它取代這裡的判斷，而不是繼續沿用。
 */
const PATTERN_RANK = { HTF: 0, VCP: 1, ENGULF: 2, SPRING: 3 };

/**
 * 已移除但仍需被友善處理的排序鍵。
 *
 * 為什麼要有一份「墳場表」而不是直接讓它變非法：
 *   `sortBy=sector` 曾經是合法參數，而且是**前端預設會送的值**。
 *   直接從 SORTABLE 拿掉，舊版前端（或使用者書籤、外部 cron）就會拿到
 *   400 BAD_PARAMS。那句話是「參數錯誤」，但錯的不是使用者的參數，
 *   是我們的介面。使用者看到「排序欄位必須是…之一」只會困惑——
 *   他明明什麼都沒改。
 *
 *   所以在這裡把它接住、退回 aiScore、並在 notes 寫清楚發生什麼事。
 *   這比 400 誠實：結果仍然是對的（aiScore 就是新的預設排序），
 *   而使用者知道「版塊優先」這個模式已經不存在了。
 */
const DEPRECATED_SORTS = {
  sector: {
    to: 'aiScore',
    reason: '「版塊優先」排序已移除：版塊不再是前置篩選器，改為後置去重標籤。'
      + '現在所有個股都先過 Gate 再按五因子評分排序，版塊只用來避免同一個風險押兩次。',
  },
};

const SORTABLE_LABEL = {
  aiScore: '綜合評分',
  score: '技術評分',
  distAtr: '距買區（ATR）',
  atrPct: '波動（ATR%）',
  rrRatio: '盈虧比',
  rvol: '相對量能（RVOL）',
  adtvUsd: '成交金額',
  changePct: '當日漲跌',
  price: '價格',
  avgVol: '均量',
  /*
   * 見底三欄的顯示名稱。
   *
   * 這張表是「排序鍵 → 中文標籤」的唯一來源，前端下拉選單直接讀它。
   * 一旦 SORTABLE 加了鍵而這裡沒加，選單就會出現一格空白或 undefined——
   * 使用者點得到、也排得動，只是不知道那是什麼欄位。
   * 這種缺陷在 API 層完全看不出來（排序結果是對的），只在畫面上。
   */
  troughScore: '見底分數',
  troughBarsSince: '距見底根數',
  troughAbovePct: '高於底部（%）',
  /*
   * 型態兩欄的顯示名稱（2026-12 新增）。
   * 理由同上：SORTABLE 加了鍵，這裡就必須同步，否則前端下拉會出現空白格。
   */
  pattern: '進場型態',
  patternRisk: '型態止損空間',
};

/**
 * 參數正規化與驗證。
 *
 * 為什麼要獨立成一個函式：篩選條件全部來自 URL query，使用者可能傳
 * `minScore=abc`、`limit=99999`、`sortBy=../../etc/passwd`。
 * 這裡一次擋掉，不讓非法值滲進計算層。
 *
 * @returns {{ok:true, opts:object} | {ok:false, code:string, message:string}}
 */
function normalizeOptions(raw) {
  const q = raw || {};
  const opts = { ...DEFAULTS };
  const errs = [];

  /*
   * 「requirePattern 是否被明確指定過」。
   *
   * 用途：讓 patternTypes 能在「使用者只指定型態種類、沒說要不要開篩選」
   * 時自動開啟 requirePattern；但若使用者明確寫了 requirePattern=0，
   * 就不能被覆蓋。詳見下方 patternTypes 的解析。
   *
   * 為什麼是區域變數而非 opts 上的欄位：opts 會整包回傳到 API 的
   * stats.opts，多一個 `_patternExplicit` 只是給使用者看一個看不懂的鍵。
   */
  let patternExplicit = false;

  const num = (key, min, max, label) => {
    if (q[key] === undefined || q[key] === '') return;
    const v = Number(q[key]);
    if (!isFinite(v)) {
      errs.push(`${label}必須是數字（收到「${q[key]}」）`);
      return;
    }
    if (v < min || v > max) {
      errs.push(`${label}必須介於 ${min} 與 ${max} 之間（收到 ${v}）`);
      return;
    }
    opts[key] = v;
  };

  if (q.market !== undefined && q.market !== '') {
    const m = String(q.market).toLowerCase();
    if (!['all', 'us', 'hk'].includes(m)) {
      errs.push(`市場必須是 all／us／hk 之一（收到「${q.market}」）`);
    } else {
      opts.market = m;
    }
  }

  num('minScore', 0, 100, '評分下限');
  num('maxDistAtr', 0, 50, '距買區上限（ATR 倍數）');
  num('minPrice', 0, 1e7, '價格下限');
  num('minAvgVol', 0, 1e12, '均量下限');
  num('maxAtrPct', 0.1, 100, '波動上限');
  num('limit', 1, 200, '回傳筆數');

  if (q.requirePred !== undefined && q.requirePred !== '') {
    opts.requirePred = q.requirePred === '1' || q.requirePred === 'true';
  }

  /* ---- 見底品質（2026-12 新增）---- */
  num('minTroughScore', 0, 100, '見底分數下限');
  /*
   * ⚠ requireTroughQuality 的解析**不能放在這裡**。
   *
   * 它需要 boolOf，而 boolOf 是下面第 255 行才定義的 const 箭頭函式。
   * const 有 TDZ（暫時性死區）：在宣告之前存取不是拿到 undefined，
   * 而是直接拋 ReferenceError —— 一個讓整個 /api/screen 掛掉、
   * 而且只有實跑才會發現的錯（`node --check` 只看語法，驗不出 TDZ）。
   *
   * 所以它排在 boolOf 定義之後、與其他三個布林開關放在一起。
   */

  /* ---- Gate / 評分 / 去重的控制參數 ---- */

  num('topN', 1, 20, '回傳檔數（topN）');
  /* 帳戶規模與風險預算：只用於部位換算，不影響篩選 */
  num('equity', 1000, 1e9, '帳戶規模');
  num('riskPct', 0.1, 10, '單筆風險（帳戶 %）');

  /*
   * enforceGate=0 是**診斷用途**：想看「沒過 Gate 的股票長什麼樣」、
   * 或在校準門檻時比較前後差異。預設開啟，不可預設關閉——
   * Gate 是這個策略的前提，關掉就不是同一個策略了。
   */
  /*
   * ── 布林參數的解析：字串要寬鬆，型別要嚴格 ────────────────
   *
   * 這個函式同時服務兩種呼叫端：
   *   ① HTTP query（值一定是字串 '1' / '0' / 'true' / 'false'）
   *   ② 程式內部與測試（值可能是真正的 boolean true / false）
   *
   * 舊寫法 `q.x === '1' || q.x === 'true'` 對 ① 正確，
   * 但對 ② 是災難：傳 `false` 會得到 `false === '1'` → 不匹配 →
   * 但因為 `!== undefined` 成立，所以還是進到分支，然後**被賦值為 false**
   * ——看起來對。真正出錯的是傳 `true`：`true === '1'` 是 false、
   * `true === 'true'` 也是 false，於是 `diversifySector: true` 被
   * 解析成 **false**。
   *
   * 症狀：程式內部呼叫（scheduler、測試、未來的端點）想開啟去重，
   * 傳了 true 卻得到關閉，而且沒有任何錯誤。HTTP 路徑完全正常，
   * 只有非字串呼叫端受影響 —— 最難察覺的那一種。
   *
   * 正確做法：先分辨型別。boolean 直接用，其餘才按字串比對。
   */
  const boolOf = (v) => {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return v !== 0;
    const s = String(v).trim().toLowerCase();
    if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
    if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
    /*
     * 無法辨識 → 回 null，讓呼叫端保留預設值。
     *
     * 這裡原本寫 `return false`，與上面那段註解（「保留預設值才是安全的方向」）
     * 以及兩個呼叫點的 `if (b != null)` 判空互相矛盾——
     * 呼叫端顯然預期得到 null，而實作永遠不給，
     * 於是 `diversifySector: 'maybe'` 這種筆誤會**默默關掉風險去重**。
     * 註解、呼叫端、實作三者必須一致；回 null 才讓那個判空有意義。
     */
    return null;
  };
  if (q.enforceGate !== undefined && q.enforceGate !== '') {
    const b = boolOf(q.enforceGate);
    if (b != null) opts.enforceGate = b;
  }
  if (q.diversifySector !== undefined && q.diversifySector !== '') {
    const b = boolOf(q.diversifySector);
    if (b != null) opts.diversifySector = b;
  }
  /*
   * VCP 突破標記開關。預設關閉（理由見 DEFAULTS.vcpEnabled 的註解）。
   *
   * 用同一個 boolOf，理由也同：這個開關會被三種呼叫端用到——
   * HTTP query（'1'）、前端 JS（true）、測試（true/false）。
   * 三種都必須正確解析，不能只服務 HTTP。
   */
  if (q.vcp !== undefined && q.vcp !== '') {
    const b = boolOf(q.vcp);
    if (b != null) opts.vcpEnabled = b;
  }
  /* 也接受完整的 vcpEnabled 名稱，讓 API 與內部欄位一致 */
  if (q.vcpEnabled !== undefined && q.vcpEnabled !== '') {
    const b = boolOf(q.vcpEnabled);
    if (b != null) opts.vcpEnabled = b;
  }

  /*
   * 進場型態篩選（2026-12 新增，規格 v3.0）。
   *
   * requirePattern：只要今天有型態訊號的標的。
   * 與 vcp 同一個 boolOf，理由相同（HTTP '1'／前端 true／測試 true 都要吃）。
   */
  if (q.requirePattern !== undefined && q.requirePattern !== '') {
    const b = boolOf(q.requirePattern);
    if (b != null) {
      opts.requirePattern = b;
      patternExplicit = true;
    }
  }
  /* 別名：pattern=1，與 vcp=1 的命名慣例對齊，避免使用者要記兩個名字 */
  if (q.pattern !== undefined && q.pattern !== '') {
    const b = boolOf(q.pattern);
    if (b != null) {
      opts.requirePattern = b;
      patternExplicit = true;
    }
  }

  /*
   * patternTypes：限定型態種類。
   *
   * 接受 "HTF,VCP" 這種逗號分隔字串，也接受 ["HTF","VCP"] 陣列
   * （後者是 scheduler 內部呼叫的形式）。
   *
   * ── 為什麼 patternTypes 會自動開啟 requirePattern ────────────
   *
   * 這一條原本漏了，是整合測試 B3 抓出來的：只送 patternTypes=HTF
   * 而不送 requirePattern=1 時，篩選**完全失效**。
   *
   * 症狀最惡劣的地方是它完全靜音 —— 使用者送了「我只要 HTF」，
   * API 回 200、清單裡卻滿是 VCP 與沒有型態的股票，畫面一切正常。
   * 這正是本專案反覆踩到的失敗模式（看起來有接、其實沒接），
   * 而且它比「參數被忽略」更糟：使用者會以為那批 VCP 也是 HTF。
   *
   * 語意上「指定要哪幾種型態」本來就蘊含「要有型態」，所以讓它
   * 自動成立 requirePattern=true 是**修正語意**，不是放寬行為。
   *
   * ⚠ 但明確的 requirePattern=0 可以否決這個自動開啟。否則使用者
   *   無法表達「型態算給我看、也讓我排序，但不要用它篩」。
   *   這個「是否明確指定」的旗標用區域變數而非寫進 opts ——
   *   opts 會整包回傳到 API 的 stats.opts，寫進去等於多一個
   *   使用者看不懂的 `_patternExplicit` 欄位。
   */
  if (q.patternTypes !== undefined && q.patternTypes !== '') {
    const raw = Array.isArray(q.patternTypes)
      ? q.patternTypes
      : String(q.patternTypes).split(',');
    const valid = [];
    for (const t of raw) {
      const code = String(t).trim().toUpperCase();
      if (PATTERN_CODES.has(code) && !valid.includes(code)) valid.push(code);
    }
    if (valid.length) {
      opts.patternTypes = valid;
      if (!patternExplicit) opts.requirePattern = true;
    }
  }

  /*
   * includeNear：連準命中一起收（2026-12 新增）。
   *
   * 同樣走 boolOf，理由與 requirePattern 一致。
   *
   * ⚠ 這個參數**單獨送也能生效**：它會自動開啟 requirePattern。
   *   原因與 patternTypes 相同——「includeNear=1 但 requirePattern=0」
   *   在語意上是矛盾的（既然不用型態篩，near 有沒有收進來都一樣），
   *   使用者真正的意思是「給我看型態，包含準備中的」。
   *   若不自動開啟，他會得到一份毫無變化的清單，而且不會有任何提示。
   */
  if (q.includeNear !== undefined && q.includeNear !== '') {
    const b = boolOf(q.includeNear);
    if (b != null) {
      opts.includeNear = b;
      if (b && !patternExplicit) opts.requirePattern = true;
    }
  }
  /*
   * 見底品質總開關。用同一個 boolOf，理由與上面三個完全相同——
   * 而且這一支尤其重要：它會被「HTTP query（'1'）、
   * 前端 JS（true）、scheduler 內部呼叫（true）、腳本（1）」
   * 四種形式打到。若各自解析，遲早會出現「排程開啟了但線上沒開」
   * 這種連不起來的差異。
   */
  if (q.requireTroughQuality !== undefined && q.requireTroughQuality !== '') {
    const b = boolOf(q.requireTroughQuality);
    if (b != null) opts.requireTroughQuality = b;
  }

  if (q.sortBy !== undefined && q.sortBy !== '') {
    const s = String(q.sortBy);
    if (DEPRECATED_SORTS[s]) {
      /*
       * 已移除的排序鍵，明確退回並留下痕跡。
       *
       * 為什麼不是 400 錯誤：
       *   `sortBy=sector` 是**我們自己**曾經提供的合法參數（前端預設還會送）。
       *   使用者沒有做錯事，是介面變了。對舊呼叫端丟 400 等於「因為我們改版，
       *   所以你的書籤現在會報錯」——那是把我們的遷移成本轉嫁給使用者。
       *
       * 為什麼也不是默默接受：
       *   若接受但實際按 aiScore 排，前端會顯示「版塊優先」標籤卻是分數順序，
       *   使用者以為自己在看版塊集中度，實際上不是。所以退回 + 在 notes 明說。
       */
      opts.sortBy = DEPRECATED_SORTS[s].to;
      opts.deprecatedSort = { requested: s, applied: opts.sortBy, reason: DEPRECATED_SORTS[s].reason };
    } else if (!SORTABLE.has(s)) {
      errs.push(`排序欄位必須是 ${[...SORTABLE].join('／')} 之一（收到「${s}」）`);
    } else {
      opts.sortBy = s;
    }
  }

  if (q.sortDir !== undefined && q.sortDir !== '') {
    const d = String(q.sortDir).toLowerCase();
    if (!['asc', 'desc'].includes(d)) {
      errs.push('排序方向必須是 asc 或 desc');
    } else {
      opts.sortDir = d;
    }
  }

  if (errs.length) {
    return { ok: false, code: 'BAD_PARAMS', message: errs.join('；') };
  }
  return { ok: true, opts };
}

/**
 * 把 analyzer 的評分明細壓成可長期保存的精簡陣列。
 *
 * 為什麼不直接存原物件：detail 內的 note 是給人看的長句，七項加起來
 * 約 1KB／檔。帳本每天 append，長期下來是無謂的膨脹。這裡只留
 * 「哪一項、得幾分、滿分多少」，讓前端能畫出「85 分怎麼來的」，
 * 需要完整說明時再回個股分析頁看。
 *
 * @returns {Array<{k:string,l:string,s:number|null,m:number|null}>}
 */
function snapshotScore(detail) {
  if (!Array.isArray(detail)) return [];
  return detail.slice(0, 12).map((d) => ({
    k: String((d && d.key) || '').slice(0, 24),
    l: String((d && d.label) || '').slice(0, 24),
    s: isFinite(d && d.score) ? +(+d.score).toFixed(1) : null,
    m: isFinite(d && d.max) ? +(+d.max).toFixed(1) : null,
  }));
}

/** 從 analyzer 的單檔輸出抽出篩選所需的扁平欄位。缺值一律回 null，不補 0。 */
function flatten(analysis) {
  // 注意：analyzer.analyze() 的成功結果**沒有** ok 欄位（ok 是 server.js
  // 在送出路徑上才補的）。若在這裡檢查 analysis.ok，會把所有成功結果
  // 都判成失敗——這正是第一版「70 檔全部失敗」的原因。
  // 正確的判準是「有沒有 meta 與 score」這些必然存在的欄位。
  if (!analysis || typeof analysis !== 'object') return null;
  if (!analysis.meta || analysis.score == null) return null;
  const snap = analysis.snapshot || {};
  const dq = analysis.dataQuality || {};

  const zone = analysis.buyZone || {};
  const bt = analysis.backtest || {};
  const meta = analysis.meta || {};

  const price = snap.price != null ? snap.price : meta.price;
  // distAtr：距買區上緣的 ATR 倍數。ATR 缺值時回 null（不猜）
  const atr = snap.atr;
  let distAtr = null;
  if (isFinite(price) && isFinite(zone.upper) && isFinite(atr) && atr > 0) {
    distAtr = +((price - zone.upper) / atr).toFixed(2);
  }
  // rrRatio：盈虧比。停損或目標缺值時回 null
  let rrRatio = null;
  const stop = zone.stopLoss != null ? zone.stopLoss : zone.stop;
  if (isFinite(zone.target) && isFinite(stop) && isFinite(price)) {
    const reward = zone.target - price;
    const risk = price - stop;
    if (risk > 0) rrRatio = +(reward / risk).toFixed(2);
  }

  /*
   * ── 為什麼這裡全部改用 num() 而不是 isFinite() ──────────────
   *
   * `isFinite(null) === true`（null 先被轉成 0），所以
   * `isFinite(snap.adrPct) ? +snap.adrPct.toFixed(2) : null`
   * 在 adrPct 為 null 時會**通過檢查、然後在 null 上呼叫 toFixed()**
   * 直接拋 TypeError，整檔被丟進 failures。
   *
   * 這個 bug 的實際症狀極具誤導性：上游若沒給振幅資料（新上市、盤前、
   * 資料源缺欄位），該股不是「被 Gate 淘汰」，而是「分析失敗」。
   * 使用者在漏斗上看到「失敗 +1」，會去查網路或資料源，
   * 但真正的原因是我們自己的型別假設。而且它不是 fail-closed，
   * 是 fail-crash —— 一樣不會進榜，但歸因錯誤。
   *
   * num() 的語意：null / undefined / '' / NaN → null，其餘轉數字。
   * 這是 Gate 需要的語意（缺值 ≠ 0），也是唯一能安全 toFixed 的寫法。
   */
  const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);
  const fix = (v, d) => { const n = num(v); return n == null ? null : +n.toFixed(d); };

  return {
    symbol: analysis.meta?.symbol || meta.symbol || null,
    name: meta.name || null,
    market: meta.market || null,
    currency: meta.currency || null,
    price: fix(price, 3),
    changePct: fix(snap.changePct, 2) != null ? fix(snap.changePct, 2) : fix(meta.changePercent, 2),
    score: num(analysis.score) == null ? null : Math.round(num(analysis.score)),
    verdict: analysis.verdict || null,
    atrPct: fix(snap.atrPct, 2),
    distAtr,
    rrRatio,
    zoneLower: fix(zone.lower, 3),
    zoneUpper: fix(zone.upper, 3),
    zoneStop: fix(stop, 3),
    zoneTarget: fix(zone.target, 3),
    /*
     * ── 目標價的來源（2026-11 新增）────────────────────────
     *
     * 目標價是 `max(ATR×3, 最近的壓力位)`：ATR 倍數是下限，
     * 壓力位更遠時才採用壓力位。使用者看到一個數字一定會問
     * 「這怎麼來的」，而這兩種來源的可信度不同——
     * ATR 是統計推估，壓力位是實際成交密集區。
     *
     * ⚠ 這一行是補的。analyzer 的 buyZone 早就帶了 targetSource，
     *   但 flatten() 沒搬進列物件，前端讀 r.targetSource 拿到
     *   undefined，於是「ATR×3 / 壓力位」的標籤從來沒顯示過。
     *   與 vcp 那次是同一類錯誤：算好了、也傳到 API 了，
     *   但中間有一層沒有搬運，而**沒有任何錯誤訊息**。
     */
    targetSource: zone.targetSource || null,
    atrTarget: fix(zone.atrTarget, 3),
    nearestResistance: fix(zone.nearestResistance, 3),
    /*
     * ── 買區盈虧比（2026-12 新增）──────────────────────────
     *
     * ⚠ 這與上面的 rrRatio**不是同一個數字**，雖然名字很像：
     *
     *   rrRatio   = (target − price) / (price − stop)
     *               以「現價」為基準，回答「現在買，賺賠比多少」
     *
     *   zoneRiskReward = (target − upper) / (upper − stopLoss)
     *               analyzer.buyZone.riskReward 的原始定義，
     *               以「買區上緣」為基準，回答「區間成立時，賺賠比多少」
     *
     * 為什麼兩個都要有：
     *   rrRatio 給表格排序與顯示（使用者看的是「現在」）；
     *   zoneRiskReward 給行動建議的風控閘門（1.2 門檻）。
     *   若拿 rrRatio 去過 1.2 的門檻，同一檔股票會因為「現價離買區
     *   多遠」而翻轉結論——那不是盈虧比變了，是分母變了。
     *   用錯欄位的後果是靜音的：卡片仍然顯示得很有道理。
     *
     * 舊快照沒有這個欄位 → null → 不套用盈虧比否決並明確揭露。
     * 這比「用另一個指標代替」誠實，也比「當成 0 去否決」安全。
     */
    zoneRiskReward: fix(zone.riskReward, 2),
    avgVol: num(snap.volume?.vol20) == null ? null : Math.round(num(snap.volume.vol20)),

    /* ---- 流動性與量能（Gate 與評分的輸入） ----
       adtvUsd 是「20 日均額」，由均量 × 價格推得，不是上游直接給的欄位。
       用金額而不是股數，是因為 $0.45×90萬股與 $14.20×31萬股看起來
       股數差不多，可交易性卻差十倍。 */
    adtvUsd: (() => {
      const v = num(snap.volume?.vol20);
      const p = num(price);
      if (v == null || p == null || v <= 0 || p <= 0) return null;
      return Math.round(v * p);
    })(),
    rvol: fix(snap.volume?.rvol, 2),
    adrPct: fix(snap.adrPct, 2),

    /* ---- 趨勢結構（Stage 2 第 1–5 條當閘門，第 6–8 條進評分） ---- */
    stage2: snap.stage2 || null,
    distMa20Atr: fix(snap.distMa20Atr, 2),
    ret63: num(snap.ret63),

    /*
     * ── VCP 收窄與逼近新高速度（趨勢因子的新材料） ────────────────
     *
     * 這兩個取代舊的 pctAbove52wLow / pctFrom52wHigh。舊指標在通過
     * Stage 2 的股票上幾乎必然滿分（實測 14.4/15、σ 1.08），
     * 等於「通過 G9 送 15 分」，對「哪檔更好」毫無區辨力。
     *
     * vcpTightening：0–1，1 代表每次回檔都比上次淺（理想的 VCP）
     * vcpFallback ：true 代表回檔次數不足，改用區間緊度推算
     * highConvPct ：正 = 距 52 週高點的距離正在縮小（動能增強）
     *
     * 三者都可能 null。null 不是「0 分」，是「無從判斷」——
     * 由 gate.score() 決定怎麼處理，flatten 只負責忠實搬運。
     */
    vcpTightening: fix(snap.vcp?.tightening, 3),
    vcpPairs: num(snap.vcp?.pairs),
    vcpFallback: snap.vcp ? snap.vcp.fallback === true : null,
    vcpRangePct: fix(snap.vcp?.rangePct, 2),
    highConvPct: fix(snap.convergence?.delta, 2),
    distFrom52wHighNow: fix(snap.convergence?.now, 2),

    /* ---- 資料完整度（Gate 用） ----
       這些欄位缺值時必須是 null，不能補 0：gate() 會依此 fail-closed。
       補 0 會讓「資料不足」偽裝成「資料合格但數值很差」，兩者的處理不同。 */
    bars: num(dq.bars),
    gaps60: num(dq.gaps60),
    /*
     * 最後一根的跳空幅度（%）。2026-12 新增，**只記錄，不進 Gate、不進評分**。
     *
     * 為什麼要記：案例研究裡「重估延續」與「一日脈衝」的當日漲幅幾乎相同
     * （+13.4% vs +12.6%），唯一能事前區分的是「開盤跳空」或「盤中拉升」。
     * 但缺口幅度的五分位 +60d 中位並不單調，樣本也只有 30 檔，
     * 放進評分等於用未驗證的假設調權重。先記錄，等完整標的池回測後再決定。
     *
     * 缺值必須是 null 不是 0：0 代表「平盤開出」，與「算不出來」是兩件事。
     */
    gapPct: fix(dq.gapPct, 2),
    lastBarOpen: typeof dq.lastBarOpen === 'boolean' ? dq.lastBarOpen : null,
    /*
     * 收盤判定的可診斷欄位（2026-12 新增）。
     *
     * 只給一個 lastBarOpen 布林值，使用者看到「未收盤」無法分辨是
     * 「真的在盤中」還是「上游沒給交易所時區，所以走保守的 UTC 退回」。
     * 兩者的處置完全不同：前者等收盤就好，後者要補資料源。
     *
     * 與 targetSource / vcp 同一類教訓：analyzer 算好了、也放進回傳物件了，
     * 但 flatten() 沒搬進列物件，前端讀到 undefined，而且**沒有任何錯誤**。
     */
    lastBarSettled: typeof dq.lastBarSettled === 'boolean' ? dq.lastBarSettled : null,
    sessionCloseAt: dq.sessionCloseAt || null,
    clockSource: dq.clockSource || null,
    priceAdj: analysis.priceData?.adj || null,
    winRate20: fix(bt.horizons?.[20]?.winRate, 4),
    samples: num(bt.samples),
    predStatus: analysis.pred?.status || null,
    predAdj: analysis.pred?.adj || null,

    /* ---- 推薦原因與參數 ----
       rationale 是 analyzer 產生的六段自然語言判斷依據（技術位、均線、量價、
       波動、歷史模型、綜合結論）。它原本**只存在於個股分析結果裡**，選股
       這條路徑完全沒帶上，於是帳本只能記下分數與幾個價位——使用者問
       「當初為什麼推薦這檔」時無從回答。

       為什麼不在帳本裡「事後重算」：
         帳本要回答的是「當時為什麼推薦」，重算會用到今天的線圖，
         等於用後見之明改寫歷史。必須在建立推介的當下就存下來。

       為什麼用 slice 截斷：rationale 六段全文約 2–3KB，五檔就是 15KB，
       帳本是每天都會 append 的檔案，長期會明顯膨脹。這裡只保留
       每段的前段文字（完整內容仍可在個股分析頁重看）。 */
    rationale: Array.isArray(analysis.rationale)
      ? analysis.rationale.map((r) => ({
        title: String(r.title || '').slice(0, 40),
        body: String(r.body || '').slice(0, 400),
      }))
      : [],

    // 推薦參數：分子項讓使用者看得出「85 分是怎麼來的」，而不是只有一個數字
    scoreBreakdown: snapshotScore(analysis.scoreBreakdown),
    /*
     * 機率欄位一律走 fix()，不可以用 isFinite() 當守衛。
     *
     * ── 為什麼（2026-11 實測） ──────────────────────────────
     * 原本寫法是 `isFinite(p.probUp20) ? +p.probUp20.toFixed(4) : null`。
     * 但 `baseRate20` 在「回測樣本不足」時是 **null**，而
     * `isFinite(null) === true`（null 先被轉成 0）—— 守衛看起來通過了，
     * 接著在 null 上呼叫 toFixed()，直接拋 TypeError。
     *
     * 後果不是「這一欄留空」，而是**整檔從榜上消失**，還被記成
     * failures（失敗）而不是 excluded（不合格）。500 檔母體實測 27 檔
     * 因此消失，錯誤訊息是 "Cannot read properties of null"。
     * 這種失敗最難查，因為它長得不像資料問題，像程式壞了。
     *
     * ── 附帶抓到一個更隱蔽的錯 ────────────────────────────
     * probUp20／probProfit 沒這個問題（它們在 confidence=insufficient
     * 時仍有值），但 baseRate20 = null 若用 `+v` 會變成 **0**。
     * 於是「信心不足、算不出基準率」在畫面上會顯示成「基準率 0.0%」——
     * 那是在說「勝率比亂猜還差」，而事實是「不知道」。
     * 用 fix() 才會留 null，前端才能顯示「—」。
     *
     * 註：這裡與本檔 flatten 開頭那段「全部改用 num()」的註解是同一個
     * 教訓。當初只改了 adrPct 那批欄位，漏了最下面這三個。
     */
    probUp20: fix(analysis.probabilities?.probUp20, 4),
    probProfit: fix(analysis.probabilities?.probProfit, 4),
    baseRate20: fix(analysis.probabilities?.baseRate20, 4),

    /* ---- VCP 突破標記（2026-12 新增）----
     *
     * ⚠ 必須逐欄搬運，不能整個物件塞進來。
     *
     * flatten() 的輸出是**前端與帳本的契約**：欄位一旦多一個巢狀物件，
     * 前端就要多一層解析，而帳本每天 append 會把整包結構寫進歷史檔。
     * 這裡只搬「顯示與排序真正用得到的」六個欄位。
     *
     * 與 snapshot.vcp 的差別（這裡是第二處容易混淆的地方）：
     *   vcpTightening / vcpPairs（上方趨勢區）= 回檔是否逐次收窄，
     *      進 gate 的 trend 分數，**不是突破**。
     *   vcpBreakout*（本區）= 四條硬門檻是否成立，**不進任何分數**。
     *
     * 兩者可以同時存在且不矛盾：一檔股票可以「型態在收窄且今天突破了」
     * （tightening 高 + breakout hit），也可以「收窄得很好但今天沒突破」
     * （tightening 高 + breakout miss）。前者才是完整的 VCP 突破。
     *
     * 為什麼 vcpState 用字串而不是布林：
     *   'hit' / 'near' / 'miss' / 'unknown' 是四種不同的事，
     *   壓成布林會把「資料不足」和「明確不合格」混為一談（見 vcp-tag.js）。
     */
    vcpState: analysis.vcpBreakout?.state || null,
    vcpHit: analysis.vcpBreakout?.hit === true,
    vcpNear: analysis.vcpBreakout?.near === true,
    vcpScore: fix(analysis.vcpBreakout?.score, 1),
    vcpLabel: analysis.vcpBreakout?.label || '',
    vcpConditionsMet: num(analysis.vcpBreakout?.conditionsMet),
    /*
     * 條件明細只保留「顯示需要的」四個數值，不搬說明文字。
     * 四條 × 每條約 200 字說明 = 800 字/檔，500 檔就是 400KB 的常駐記憶體，
     * 而說明文字是規格不是當天資料 —— 它應該寫在前端常數裡（見 public/screen.js）。
     */
    vcpBreakdown: Array.isArray(analysis.vcpBreakout?.breakdown)
      ? analysis.vcpBreakout.breakdown.map((b) => ({
        key: b.key,
        value: b.value == null ? null : b.value,
        threshold: b.threshold == null ? null : b.threshold,
        state: b.state,
        score: b.score == null ? null : +(b.score * 100).toFixed(0),
        display: b.display || null,
      }))
      : null,

    /*
     * ── 進場型態 v3.0（2026-12 新增）────────────────────────
     *
     * 四個形態：VCP 突破 / 高緊旗形 / 回踩吞沒 / 威科夫震倉。
     * 由 lib/pattern-core.js 在 analyzer 端算好（那裡有 candles），
     * 這裡只搬「篩選與顯示需要的」欄位。
     *
     * ── patternHit 的語意 ──────────────────────────────────
     *
     * true 表示「今天（最新一根）至少有一種型態成立」。
     * 這是**布林**，但與 vcpState 的設計哲學不同——因為型態的
     * 「資料不足」狀態在 analyzer 端已經被 cleanBars 處理掉了：
     * 不足 260 根的股票會拿到 ok:false，不會走到這裡。
     * 所以到這一層，「有沒有」就是真正的二元問題。
     *
     * ── patternTypes 為什麼要留（不只留布林）────────────────
     *
     * 使用者要看到「哪一種」型態。四種型態的強度與操作方式差很多
     * （高緊旗形最強但罕見、回踩吞沒最常見但幅度小），壓成一個
     * 布林等於把最有用的資訊丟掉。用陣列是因為**同日可能多型態**。
     *
     * ── patternRiskPct 的用途 ──────────────────────────────
     *
     * 止損空間（%）。v3.0 已用 8% 護欄擋掉過寬的訊號，這裡留著
     * 是給使用者看「這個訊號實際要承擔多少初始風險」——
     * 兩個都過 8% 的訊號，風險是 7.9% 還是 2%，操作價值差很多。
     */
    patternHit: analysis.pattern?.ok === true && (analysis.pattern.types || []).length > 0,
    patternTypes: Array.isArray(analysis.pattern?.types) ? analysis.pattern.types.slice() : [],
    patternReason: analysis.pattern?.ok === false ? (analysis.pattern.reason || null) : null,
    /*
     * patternNote：「掃描成功但沒有型態」時的原因說明，可能來自兩處：
     *   · scanLatest 真的掃完，今天沒訊號 → 「今日無進場型態訊號」
     *   · scanLatest 的前置濾網擋住     → 「最新一根不符合流動性門檻：…」
     *
     * 留下的理由是：這兩種在 requirePattern 篩選時都會被排除，但
     * **原因完全不同**（一個是策略判定，一個是資料／門檻問題）。
     * 不帶這個欄位，前端與 excludedSample 就只能顯示一句
     * 「今日無進場型態訊號」，讓使用者去查一個不是問題的地方。
     */
    patternNote: analysis.pattern?.ok === true ? (analysis.pattern.note || null) : null,
    patternToday: analysis.pattern?.today || null,
    /* 取最強的一個型態代表整檔的風險（同日多型態時，取風險最大的那個） */
    patternRiskPct: (function () {
      var ms = analysis.pattern?.marks || [];
      if (!ms.length) return null;
      var worst = null;
      for (var i = 0; i < ms.length; i++) {
        var rp = ms[i].riskPct;
        if (rp == null) continue;
        if (worst === null || Math.abs(rp) > Math.abs(worst)) worst = rp;
      }
      return worst == null ? null : +worst.toFixed(2);
    })(),
    /* 供前端 tooltip 與徽章顯示的逐型態明細。
     *
     * 這裡刻意連 short / color 都帶出去（它們由 pattern-core 的
     * PATTERN_TYPES 定義）。若只帶 type 與 label，前端就得自己再
     * 維護一份「型態 → 顏色／簡稱」的對照表 —— 而那份表遲早會與
     * pattern-core 漂移，症狀是前端顯示的顏色與圖表圖層不一致。
     * 從單一來源帶出去，兩邊永遠同色。
     */
    patternMarks: Array.isArray(analysis.pattern?.marks) && analysis.pattern.marks.length
      ? analysis.pattern.marks.map((m) => ({
        type: m.type,
        label: m.label || m.type,
        short: m.short || m.type,
        color: m.color || null,
        price: m.price == null ? null : +m.price.toFixed(2),
        stopLoss: m.stopLoss == null ? null : +m.stopLoss.toFixed(2),
        volRatio: m.volRatio == null ? null : +m.volRatio.toFixed(2),
        riskPct: m.riskPct == null ? null : +m.riskPct.toFixed(2),
      }))
      : null,
    /**
     * 準命中（near-miss）—— 「還差幾條」就成立。
     *
     * ── 為什麼這個欄位是必要的，不是補充 ──────────────────────
     *
     * v3.0 的 VCP/HTF 極嚴：實測 495 檔 × 2 年日線各 0 次命中。
     * 若只帶 patternHit，使用者永遠看到「今日無進場型態」，無法
     * 分辨「市場真的沒有」與「門檻寫死」。帶上 near 之後，同一批
     * 資料會有 12 檔顯示「VCP 5/8、差 3 條」，那是可操作的觀察名單。
     *
     * ── 只帶 remaining 與缺少條目的標籤，不帶完整 conds ────────
     *
     * conds 有 8 條 × 每檔，全帶會讓 500 檔的回應多出數百 KB，
     * 而畫面只用得到「差幾條 + 缺哪幾條」。完整 conds 留在後端，
     * 需要時再用 detail 端點取（與 trough 的 breakdown 同一策略）。
     */
    patternNear: Array.isArray(analysis.pattern?.nearMiss) && analysis.pattern.nearMiss.length
      ? analysis.pattern.nearMiss.map((n) => ({
        type: n.type,
        label: n.label || n.type,
        short: n.short || n.type,
        color: n.color || null,
        met: n.met,
        total: n.total,
        remaining: n.remaining,
        missingLabels: Array.isArray(n.missingLabels) ? n.missingLabels : [],
      }))
      : null,
  };
}

/**
 * 把「行動建議」掛到已建好的列物件上（2026-12 新增）。
 *
 * ── 為什麼是一個獨立函式，而不是寫在 flatten() 裡 ────────────
 *
 * synthesize() 需要 troughQuality 當輸入，而 trough 是在 flatten()
 * **之後**才算的（見呼叫端那段：flatten → trough → ensureFxRate → gate）。
 * 若硬要寫進 flatten()，就得把整段 trough 計算往前搬 100 行，
 * 而那段有它自己的註解與失敗降級邏輯，搬動的風險遠大於收益。
 *
 * 拆成一個函式後，順序變成 flatten() → trough → attachAction()，
 * 每一步都還在它原本的位置上。
 *
 * ── 這一段絕不拋錯 ──────────────────────────────────────
 *
 * 呼叫端會把拋出的錯誤記成「分析失敗」，使用者在大漏斗上看到
 * 「失敗 +1」，然後去查網路或資料源——而真正的原因是我們自己的
 * 一個附加欄位算壞了。所以整段包在 try 裡，失敗就全 null。
 *
 * ── 為什麼這裡一定要算 bundle ───────────────────────────────
 *
 * synthesize() 的第一層是風險否決，第一條規則是 bundle.risk === 'high'。
 * 若只傳 analysis 不傳 bundle，**否決規則完全不會觸發**——
 * 於是一個已經見到頂部型態的高分股，在選股表上會得到
 * 「🟢 多頭回測」的綠色徽章。那正好是這個功能要防止的情況，
 * 而且完全靜音：表格看起來一切正常，甚至比其他股票更吸引人。
 *
 * 成本實測：1.45ms/檔（250 根 K 線），500 檔 = 725ms，
 * 相對整輪 60–90 秒的篩選約 1%。用 1% 換「表上與詳情頁一致」值得。
 *
 * @param {object} row       flatten() 的輸出（會被就地修改）
 * @param {object} analysis  analyzer.analyze() 的結果
 * @param {object} troughQ   trough-quality.evaluate() 的結果（可為 null）
 */
function attachAction(row, analysis, troughQ) {
  if (!row || !analysis) return;
  try {
    const AS = require('./action-synthesis');
    const daily = (analysis.series && Array.isArray(analysis.series.daily))
      ? analysis.series.daily : [];

    let bundle = null;
    if (daily.length > 20) {
      const SB = require('./signal-bundle');
      bundle = SB.build(daily, {
        symbol: analysis.meta && analysis.meta.symbol,
        score: analysis.score != null ? analysis.score : null,
        scoreLevel: analysis.verdict ? analysis.verdict.level : null,
      });
    }

    const plan = AS.synthesize({
      analysis,
      bundle,
      /*
       * 溫度計不傳：它是全市場屬性，而這裡是 500 檔的迴圈。
       * 逐檔傳等於 500 次同樣的計算，且真實值取不到（那要打 FRED）。
       * 合成層會標記 regime.known=false，前端據此顯示「未套用環境係數」。
       */
      thermometer: null,
      troughQuality: troughQ || null,
      /*
       * 帳戶規模與風險預算用預設（10 萬 / 1%）。
       *
       * 表格顯示的股數因此只是「以 10 萬帳戶計」的相對大小，
       * 不是使用者的實際部位——帳戶設定存在前端，後端拿不到。
       * 這正是為什麼表格只用徽章（actionShort）而**不顯示股數**：
       * 一個不是他帳戶算出來的股數，比不給還危險。
       * 真實股數只在個股詳情頁（/api/analyze）給。
       */
    });

    if (plan && plan.ok) {
      row.actionCode = plan.actionCode;
      row.actionLabel = plan.actionShort;
      row.actionIcon = plan.actionIcon;
      row.actionTone = plan.actionTone;
      row.actionSummary = plan.oneLineSummary;
      row.actionVetoed = plan.vetoed === true;
      /*
       * 把 bundle 的方向/風險留在 row 上，供 attachConfluence 使用。
       *
       * 為什麼要留：attachConfluence 需要 bias / risk 才能決定
       * block / downgrade / pass。若它自己去重建一次 bundle，
       * 同一檔股票會被計算兩次（0.45ms × 500），而且兩次結果若有
       * 任何差異，就會出現「表格說可買、共振標籤說見頂」這種
       * 自相矛盾的畫面——而兩個都是我們算的。
       */
      row.bundleBias = bundle ? (bundle.bias || 'neutral') : null;
      row.bundleRisk = bundle ? (bundle.risk || 'none') : null;
    } else {
      row.actionCode = null;
      row.actionLabel = null;
      row.actionIcon = null;
      row.actionTone = null;
      row.actionSummary = null;
      row.actionVetoed = null;
      row.bundleBias = null;
      row.bundleRisk = null;
    }
  } catch (e) {
    console.warn('[screener] action 合成失敗（' + (row.symbol || '?') + '）：' + e.message);
    row.actionCode = null;
    row.actionLabel = null;
    row.actionIcon = null;
    row.actionTone = null;
    row.actionSummary = null;
    row.actionVetoed = null;
    row.bundleBias = null;
    row.bundleRisk = null;
  }
}

/**
 * 大盤共振標註（2026-12 新增）。
 *
 * ── 為什麼這不是「濾網」而是「標註」────────────────────────
 *
 * 大盤濾網有兩種落地方式：
 *   a) 真的把不合格的檔從 rows 裡刪掉
 *   b) 留在榜上，但標明「大盤沒幫你」並附帶部位建議
 *
 * 這裡選 (b)，而且是刻意的。原因與 signal-bundle 的不對稱性同源：
 * 漏掉一個頂的代價是已實現的虧損，錯過一檔股票只是再等一次。
 * 但反過來說，**指數不該有權決定個股的存亡**——
 * 若指數共振不足就刪掉一檔技術面完好的股票，使用者永遠看不到它，
 * 也就永遠不知道「原來那檔其實漲了」。而指數與個股的相關性
 * 本來就不是 1（半導體對 SOX 約 0.7，一般股對 ES 更低）。
 *
 * 所以這裡只做三件事：
 *   ① 算出這檔該看哪個指數（半導體→SOX、科技→NQ、其餘→ES）
 *   ② 把 verdict 寫進 row，前端可用徽章顯示
 *   ③ 半導體且 SOX 共振 >= 7 且無見頂時，加一個順風標籤
 *
 * ── 為什麼快照要用參數傳，不在這裡抓 ────────────────────────
 *
 * screener 一次跑 500 檔。若每檔都去 /api/index-confluence，
 * 就是 500 次 × 5 個上游代碼。快照是「全市場屬性」，
 * 一輪只需要一份——由呼叫端取得後傳進來。
 * 沒傳就完全跳過（deps 裡沒有就是沒有），既有測試一字不動。
 *
 * @param {object} row      已完成的列
 * @param {object} snapshot index-confluence 的快照（可為 null）
 */
function attachConfluence(row, snapshot) {
  if (!row) return;

  /*
   * 整個函式包在 try 裡，連「寫預設值」也不例外。
   *
   * ── 為什麼預設值也要保護（測試 J8 揭露的實際缺陷）──────────
   *
   * 第一版把七行 `row.xxx = null` 寫在 try 外面，理由是「給預設值
   * 不可能失敗」。那是錯的：screener.js 是 'use strict'，
   * 對 frozen / sealed / 唯讀 getter 的物件賦值會**丟 TypeError**，
   * 不是靜默失敗。
   *
   * 而 attachConfluence 是在 `for (const r of limited)` 裡呼叫的。
   * 一列丟錯 → 整輪標註中斷 → 排在後面的股票全部沒有共振資訊，
   * 而且錯誤訊息只會出現在伺服器日誌，畫面看起來只是「有些格子空白」。
   *
   * 這種失敗最難查：它的症狀是「部分資料缺失」，不像程式壞了。
   * 寧可單列沒有標註，也不要讓一個異常物件毀掉整張表。
   */
  try {
    /* 無論有沒有快照，先給一組完整的預設值。
       前端讀 row.confluenceVerdict 時永遠拿得到值，
       不必寫 `row.confluenceVerdict || '-'` 這種散落的防禦。 */
    row.confluenceVerdict = null;
    row.confluenceLabel = null;
    row.confluenceTag = null;
    row.confluenceIndex = null;
    row.confluenceScore = null;
    row.confluenceMaxScore = null;
    row.confluenceWhy = null;
    row.confluenceSizeMult = null;
  } catch (e) {
    /* 連預設值都寫不進去（物件不可寫），這一列就放棄標註 */
    return;
  }

  if (!snapshot || !snapshot.ok) return;

  try {
    const IC = require('./index-confluence');
    const r = IC.applyFilter({
      symbol: row.symbol,
      bias: row.bundleBias || 'neutral',
      risk: row.bundleRisk || 'none',
      score: row.aiScore != null ? row.aiScore : null,
      sector: row.sectorGics || row.sector || null,
      subIndustry: row.subIndustry || null,
      subIndustryEn: row.subIndustryEn || null,
      subIndustryKey: row.subIndustryKey || null,
      sectorLabel: row.sectorLabel || null,
    }, snapshot);

    row.confluenceVerdict = r.verdict || null;
    row.confluenceLabel = r.label || null;
    row.confluenceTag = r.tag || null;
    row.confluenceWhy = r.why || null;
    row.confluenceIndex = r.index ? r.index.key : null;
    row.confluenceScore = r.index ? r.index.score : null;
    row.confluenceMaxScore = r.index ? r.index.maxScore : null;
    /*
     * sizeMultiplier 只寫在 row 上供前端顯示，**不改 position**。
     *
     * 為什麼不改：position 是 gate.positionSize() 依「實際停損寬度」
     * 算出來的股數，那是這一筆交易的風險敞口。大盤共振不足是
     * 「環境情緒」，把它乘進去會讓同一個風險預算算出不同的股數，
     * 而使用者要對照「我的 1% 風險到底買幾股」時會對不上。
     * 讓兩個數字並存、各自標明來源，比合併成一個無法解釋的數字好。
     */
    row.confluenceSizeMult = Number.isFinite(r.sizeMultiplier) ? r.sizeMultiplier : null;
  } catch (e) {
    /* 靜默降級：大盤標註失敗不該讓一檔已經算完的股票從榜上消失 */
    console.warn('[screener] 共振標註失敗（' + (row.symbol || '?') + '）：' + e.message);
  }
}

/**
 * 排除原因的類別標籤。
 *
 * 彙總時必須用「類別」分組，不能拿訊息字串硬把數字換成 N —— 那樣
 * 前端會直接顯示「評分 N 低於 N」這種像壞掉的字，使用者讀不出意思。
 * 這裡為每個原因保留一個代碼，訊息本身仍帶真實數值（給單檔說明用）。
 */
const REASON_LABEL = {
  market: '市場不符',
  noScore: '缺少評分',
  score: '評分低於下限',
  noZone: '無法計算距買區',
  distAtr: '距買區超過上限',
  noPrice: '缺少價格',
  price: '價格低於下限',
  avgVol: '均量低於下限',
  atrPct: '波動超過上限',
  pred: '區間預測不可用',
  /* ---- Gate 新增的排除原因 ---- */
  noBars: '缺少 K 線根數',
  bars: 'K 線根數不足',
  gaps: '近期有缺值',
  openBar: '當日 K 線尚未收盤',
  noAdtv: '無法計算成交金額',
  adtv: '成交金額低於下限',
  noAdr: '無法計算平均振幅',
  adr: '平均振幅低於下限',
  noStage: '缺少均線資料',
  stage2: '不在第二階段上升趨勢',
  /* ---- 見底品質與進場型態（2026-12 新增的選用篩選）---- */
  trough: '未通過見底品質',
  troughScore: '見底分數低於下限',
  pattern: '今日無進場型態',
  patternTypes: '型態不符指定清單',
};

/**
 * 對單一標的套用硬性條件。
 *
 * 回傳 { pass, reasons[], codes[] }。reasons 會累積，讓前端能顯示
 * 「為什麼這檔被排除」，而不是只給一個空清單；codes 與 reasons 一一
 * 對應，供 topReasons() 彙總時使用。
 *
 * ## 兩層結構，順序固定
 *
 * ① **Gate（資格）** —— 流動性、資料完整度、趨勢階段。
 *    這些是「這檔股票能不能用這個策略評估」，不是「它有多好」。
 *    任一不過即淘汰，不進入評分。
 *
 * ② **Filters（偏好）** —— 評分下限、距買區、波動上限。
 *    這些是使用者可調的偏好，不是硬道理。
 *
 * 為什麼 gate 一定要在 filters 之前、且 gate 的失敗不看其他項：
 *   舊版把流動性寫成 `opts.minAvgVol > 0 && row.avgVol != null && ...`，
 *   意思是「量取不到就放行」。那讓最不確定的一批標的優先通過，
 *   而流動性正是這個策略的前提。現在改為 fail-closed：
 *   **取不到資料就是不合格**，並明確說明缺什麼。
 */
/**
 * 確保匯率表裡有這個幣別。取不到就寫 null（由 gate fail-closed），不寫 1。
 *
 * 為什麼寫 null 而不是不寫：
 *   `fxRates[cur] === undefined` 與 `null` 在 gate 裡要能區分——
 *   前者是「根本沒問過」（不該發生），後者是「問了但拿不到」。
 *   兩者都該擋，但只有後者應該告訴使用者「匯率取不到，請檢查資料源」。
 *
 * @param {object} deps
 * @param {object} fxRates 可變的對照表，key = 幣別，value = 每美元原幣數
 * @param {string} currency
 */
async function ensureFxRate(deps, fxRates, currency) {
  const cur = String(currency || 'USD').toUpperCase();
  /* USD 與已解析過的直接返回；null 也是「已解析過」 */
  if (cur in fxRates) return fxRates[cur];
  try {
    const fx = require('./fx');
    const ds = deps.datasource || require('./datasource');
    const r = await fx.ratePerUsd(cur, ds);
    fxRates[cur] = r && Number.isFinite(Number(r.rate)) && Number(r.rate) > 0 ? Number(r.rate) : null;
  } catch (_) {
    fxRates[cur] = null;
  }
  return fxRates[cur];
}

function applyFilters(row, opts) {
  const reasons = [];
  const codes = [];

  /** 同時記錄訊息與代碼，避免兩邊索引對不上。 */
  const add = (code, text) => {
    codes.push(code);
    reasons.push(text);
  };

  /* ================= ① Gate：資格 ================= */
  const gateOpts = opts.gate || {};
  if (opts.enforceGate !== false) {
    /*
     * fxRates 一定要傳進 gate：G4/G5 是美元門檻，而 row.price 與
     * avgVol×price 是原幣。不傳的話 gate 會假設 1:1，在非美元市場
     * 上方向不確定地錯（港幣高估 7.8 倍、人民幣 7.2 倍）。
     * 詳見 screen() 內 fxRates 的說明。
     */
    const g = require('./gate').gate(row, { ...gateOpts, fxRates: opts.fxRates || null });
    if (!g.pass) {
      for (let i = 0; i < g.codes.length; i += 1) add(g.codes[i], g.reasons[i]);
      // Gate 未過就不再套用偏好條件：資格都不符，討論「偏好」沒有意義，
      // 而且會讓排除原因混在一起，使用者看不出真正的原因
      /*
       * missingStage2 一併往上帶。
       * 只帶 codes 的話，下游只知道「stage2 沒過」，不知道缺哪一條——
       * 而「哪一條最常擋人」正是決定要放寬哪條的依據。詳見 gate.js 的說明。
       */
      return { pass: false, reasons, codes, missingStage2: g.missingStage2 || null };
    }
  }

  /* ================= ② Filters：偏好 ================= */
  if (opts.market !== 'all') {
    if (String(row.market || '').toLowerCase() !== opts.market) add('market', `市場不符（${row.market || '未知'}）`);
  }
  if (row.score == null) {
    add('noScore', '缺少評分');
  } else if (row.score < opts.minScore) {
    add('score', `評分 ${row.score} 低於 ${opts.minScore}`);
  }
  if (row.distAtr == null) {
    add('noZone', '無法計算距買區（缺 ATR 或買區）');
  } else if (row.distAtr > opts.maxDistAtr) {
    /*
     * ── VCP 突破豁免「距買區」上限（2026-12 新增）──────────────
     *
     * 為什麼需要這條豁免 —— 這是實測逼出來的，不是為了讓 VCP 好看：
     *
     * 「距買區」計算的是「現價離下方買區多遠」，買區錨點一定在現價
     * 之下（buildBuyZone 只考慮 ≤ 現價 1.005 倍的技術位）。而 VCP
     * 突破的定義就是**當日跳空 2.5% 以上**，收盤落在近期高位。
     *
     * 490 檔 × 5 年實測（169 個突破日）：
     *   突破日收盤距 MA20 中位 3.24 ATR
     *   若買區錨在 MA20      → 58% 的突破日 distAtr > 3.0，會被濾掉
     *   若買區錨在 MA20 −2%  → 82% 會被濾掉
     *
     * 也就是說，不豁免的話，畫面上看到的 VCP 標記只會是**跳空最小的
     * 那批**——那恰恰是最不典型的突破，是典型的選擇偏差。
     *
     * ── 豁免的邊界（重要，這裡刻意寫得很窄）──────────────────
     *
     * 只豁免 maxDistAtr 這一條，而且只在 state === 'hit' 時生效：
     *
     *   · Gate 完全不動。流動性、K 線根數、未收盤、缺值仍然 fail-closed。
     *   · 評分下限（minScore）不動。突破不等於好股票。
     *   · 'near' 不豁免。接近但未成立沒有理由放寬任何條件。
     *   · 價格下限、波動上限不動。
     *
     * 豁免會在 _vcpExempt 上留痕，前端必須顯示，讓使用者知道
     * 「這檔沒過距買區那一關，是因為它是突破型態」——
     * 而不是以為它通過了所有條件。
     *
     * ── 為什麼條件寫成 opts.vcpEnabled === true（嚴格等於）──────
     *
     * screen() 裡已經把未啟用時的 vcpState 清成 'off'，所以走主流程
     * 時這裡看起來多餘。但 applyFilters 是**匯出函式**——測試、以及
     * 日後任何直接呼叫它的地方，都會繞過那段清空。
     *
     * 那種情況下若只檢查 row.vcpState，開關明明是關的、豁免卻照樣生效，
     * 就是「關掉的功能仍在改變結果」。嚴格等於 true 是 fail-closed：
     * 只有明確要求豁免才豁免，欄位缺席一律不豁免。
     */
    if (row.vcpState === 'hit' && opts.vcpEnabled === true) {
      row._vcpExempt = 'distAtr';
    } else {
      add('distAtr', `距買區 ${row.distAtr} ATR 超過 ${opts.maxDistAtr}`);
    }
  }
  if (row.price == null) {
    add('noPrice', '缺少價格');
  } else if (row.price < opts.minPrice) {
    add('price', `價格 ${row.price} 低於 ${opts.minPrice}`);
  }

  /*
   * ⚠ 這一行是舊版明確的缺陷所在，修法記錄如下。
   *
   * 舊寫法：
   *   if (opts.minAvgVol > 0 && row.avgVol != null && row.avgVol < opts.minAvgVol)
   *
   * 問題：`row.avgVol != null` 讓「取不到均量」直接跳過整段判斷 →
   * 缺資料的標的**不會被淘汰**。但缺量能資料的股票正是最不該放行的。
   *
   * 現況：均量的硬門檻已移到 gate() 的 G6，且那裡是 fail-closed
   * （gate 內的 G5 對 adtv 缺值直接 fail）。這裡保留 minAvgVol 僅作為
   * **額外的偏好收緊**（使用者可以把門檻調得比 Gate 更嚴），
   * 且缺值一律視為不合格。
   */
  if (opts.minAvgVol > 0) {
    if (row.avgVol == null) {
      add('noAdtv', '無法計算均量（缺資料，不視為合格）');
    } else if (row.avgVol < opts.minAvgVol) {
      add('avgVol', `均量 ${row.avgVol} 低於 ${opts.minAvgVol}`);
    }
  }

  if (row.atrPct != null && row.atrPct > opts.maxAtrPct) {
    add('atrPct', `波動 ${row.atrPct}% 超過 ${opts.maxAtrPct}%`);
  }
  if (opts.requirePred && row.predStatus !== 'ok') {
    add('pred', `區間預測不可用（${row.predStatus || 'none'}）`);
  }

  /*
   * ── 見底品質門檻（2026-12 新增）─────────────────────────────
   *
   * 這是一個**選用**的收窄條件，預設關閉。
   *
   * 為什麼預設關閉：這是策略層的選擇，不是資料正確性問題。
   *   預設開啟會讓原本的篩選結果突然少掉一大半，而且理由是
   *   「你沒有見底訊號」——那對只想看技術面強勢股的使用者是意外。
   *
   * 開啟後的語意：只要「通過見底品質硬性條件」的標的。
   * 那不是「有沒有見底」（那太寬，79%），而是
   * 「見底 + 趨勢階梯 + 波動收斂」三者同時成立（實測約 21%）。
   *
   * minTroughScore 是另一層：在已通過硬性條件的標的裡，
   * 再按分數切一刀。用途是「我只要最好的那幾檔」。
   */
  if (opts.requireTroughQuality && !row.troughQualified) {
    /*
     * 訊息分兩種，因為原因完全不同：
     *   · 根本沒有見底訊號 → 「無見底信號」
     *   · 有訊號但品質不夠 → 寫出是哪一關沒過
     * 混在一起會讓使用者以為「這檔沒見底」，其實它有，只是不夠好。
     */
    add('trough', row.troughScore == null
      ? `未通過見底品質（${row.troughReason || '無見底信號'}）`
      : `見底分數 ${row.troughScore} 低於門檻 ${opts.minTroughScore}`);
  } else if (opts.minTroughScore > 0 && (row.troughScore == null || row.troughScore < opts.minTroughScore)) {
    add('troughScore', row.troughScore == null
      ? `無見底評分（${row.troughReason || '未評估'}）`
      : `見底分數 ${row.troughScore} 低於 ${opts.minTroughScore}`);
  }

  /*
   * ── 進場型態 v3.0 篩選（2026-12 新增）──────────────────────
   *
   * 這是把 lib/pattern-core.js 的四形態（VCP 突破／高緊旗形／回踩吞沒
   * ／威科夫震倉）接進選股管線的**篩選端**。型態值由 analyzer 端算好，
   * 經 flatten() 帶到 row.patternHit / row.patternTypes。
   *
   * ── 為什麼 requirePattern 寫成嚴格等於 true ────────────────
   *
   * 與 vcpEnabled 的豁免採同一套 fail-closed 哲學：只有明確要求才篩選。
   * 欄位缺席（undefined）一律不篩，避免「開關明明沒開、結果卻變了」。
   *
   * ── 為什麼與 requireTroughQuality 分開，不合併 ──────────────
   *
   * 見底品質問的是「底部結構好不好」，型態問的是「今天是不是進場點」。
   * 一檔股票可以底部結構極佳但今天沒有訊號（還沒突破），也可以今天
   * 剛突破但底部結構普通。合併成一個開關會讓使用者無法表達
   * 「我只要今天有訊號的」這個獨立需求。
   *
   * ── 訊息分三種，因為原因不同 ──────────────────────────────
   *
   *   · 抓不到 K 線（patternReason 有值）→ 說清楚是資料問題
   *   · 抓到了但今天沒訊號          → 「今日無進場型態」
   *   · 有訊號但型態不符指定清單    → 寫出「要什麼／實際是什麼」
   *
   * 混成一句會讓使用者以為「這檔沒型態」，其實它有，只是不是你要的那種。
   */
  if (opts.requirePattern === true) {
    if (row.patternHit !== true) {
      /*
       * ── includeNear 分支（2026-12 新增）────────────────────────
       *
       * 為什麼需要「連準命中一起收」這個選項：
       *
       * 實測 VCP/HTF 在 495 檔 × 2 年各 0 次命中。若開了
       * requirePattern 就只收「今天完整成立」的，結果幾乎永遠是
       * 空清單——功能上等於不存在。
       *
       * includeNear 的語意是「完整成立，或差 N 條以內」。
       * 它**沒有放寬型態定義**：patternHit 仍然是唯一的「成立」
       * 判定，準命中是另一個集合，只是被一起收進來。
       * 這樣使用者可以明確選擇「我只要真訊號」或「給我看準備中的」，
       * 而不是被迫在「空清單」與「改門檻」之間二選一。
       */
      if (opts.includeNear === true && Array.isArray(row.patternNear) && row.patternNear.length) {
        /*
         * 準命中進來後，若使用者還指定了 patternTypes，
         * 仍要檢查「準命中的型態」是否在清單裡——
         * 否則「我要 HTF」會放進一檔只接近 VCP 的股票。
         */
        if (Array.isArray(opts.patternTypes) && opts.patternTypes.length) {
          const anyNear = row.patternNear.some((n) => opts.patternTypes.includes(n.type));
          if (!anyNear) {
            const have = row.patternNear.map((n) => n.type + '(' + n.met + '/' + n.total + ')').join('/');
            add('patternTypes', `型態不符（需 ${opts.patternTypes.join('/')}，實際準命中 ${have || '無'}）`);
          }
        }
      } else {
        /*
         * 三種失敗要分開講，因為歸因完全不同：
         *   · patternReason 有值 → 根本沒掃成（K 線不足／有斷層）→ 資料問題
         *   · patternNote  有值 → 掃成了，但被前置濾網擋或今天沒訊號
         *   · 兩者皆空       → 上游沒給 pattern 欄位 → 接線問題（不該發生）
         */
        const why = row.patternReason || row.patternNote;
        add('pattern', why ? `無進場型態（${why}）` : '今日無進場型態訊號');
      }
    } else if (Array.isArray(opts.patternTypes) && opts.patternTypes.length) {
      const hit = (row.patternTypes || []).some((t) => opts.patternTypes.includes(t));
      if (!hit) {
        add('patternTypes', `型態不符（需 ${opts.patternTypes.join('/')}，實際 ${(row.patternTypes || []).join('/') || '無'}）`);
      }
    }
  }

  return { pass: reasons.length === 0, reasons, codes };
}

/**
 * 單欄位排序。null 一律排到最後（不論 asc 或 desc），避免「空值佔滿第一頁」。
 *
 * ── 舊版的四鍵「版塊優先」排序已移除 ──────────────────────
 * 舊版在 `sortBy === 'sector'` 時走四鍵排序：版塊名次 → 個股評分 →
 * 距買區 → 盈虧比。移除理由有三個，任何一個都足夠：
 *
 *   1. **第一鍵的尺度錯了**。版塊名次是 11 個 ETF 之間的相對排名，
 *      個股評分是技術面絕對分。讓 11 個樣本的排名去支配 500 檔股票的
 *      顯示順序，等於用最不可靠的訊號決定最重要的順序。
 *
 *   2. **它製造的集中度是 bug 而不是特性**。前 10 名常常全部來自同一個
 *      版塊，然後再用「集中度提示」去解釋它。正確做法是後置去重
 *      （`gate.diversifyBySector`），而不是先製造集中再解釋集中。
 *
 *   3. **它依賴一條已經被刪掉的路徑**。版塊名次來自 sector-flow 階段二，
 *      那條路徑已停用。留著四鍵排序等於留著一個永遠拿到 null 排序鍵的
 *      分支——那種分支不會報錯，只會靜默退化，最難發現。
 */
function sortRows(rows, sortBy, sortDir) {
  const dir = sortDir === 'asc' ? 1 : -1;

  /*
   * ── 型態排序鍵的派生（2026-12 新增）────────────────────────
   *
   * `pattern` 與 `patternRisk` 都不是 row 上現成的數字欄位，要先派生成
   * 可比較的數值。這裡刻意集中在一個 key 函式裡，而不是在 sortRows 內
   * 塞 if 分支——因為排序必須「同一個 key 函式餵給兩個比較對象」，
   * 任何分支寫法只要對 a 與 b 走不同路徑，就會產生不一致的比較，
   * 症狀是排序結果不穩定（同樣輸入兩次跑出不同順序）。
   *
   *   · pattern     → 取命中的「最強型態」名次（PATTERN_RANK 越小越強）。
   *                   同日多型態時取最強的那個當代表。無型態 → null
   *                   （由下方的 null 規則排到最後，不論 asc/desc）。
   *                     asc  = 最強型態在前
   *                     desc = 最弱型態在前（罕用，但保留語意一致）
   *
   *   · patternRisk → 止損空間絕對值（%）。asc = 風險小的在前，這是最
   *                   有操作意義的一種排法（同為合格訊號時，先看誰虧得少）。
   *                   無型態 → null 排最後。
   *
   * 為什麼 pattern 用「名次」而不是原始字串：字串排序是字典序
   * （ENGULF < HTF < SPRING < VCP），與型態強度無關，排出來沒有意義。
   */
  const keyOf = (row) => {
    if (sortBy === 'pattern') {
      const types = row.patternTypes;
      if (row.patternHit !== true || !Array.isArray(types) || !types.length) return null;
      let best = null;
      for (let i = 0; i < types.length; i += 1) {
        const rank = PATTERN_RANK[types[i]];
        if (rank == null) continue;
        if (best === null || rank < best) best = rank;
      }
      return best;
    }
    if (sortBy === 'patternRisk') {
      if (row.patternRiskPct == null) return null;
      return Math.abs(row.patternRiskPct);
    }
    return row[sortBy];
  };

  return rows.slice().sort((a, b) => {
    const av = keyOf(a);
    const bv = keyOf(b);
    const aNull = av == null || !isFinite(av);
    const bNull = bv == null || !isFinite(bv);
    if (aNull && bNull) return 0;
    if (aNull) return 1;
    if (bNull) return -1;
    if (av === bv) return 0;
    return (av - bv) * dir;
  });
}

/**
 * 移除記錄：attachSector() 與 concentration()
 * =============================================
 *
 * 這兩個函式原本在這裡，各有明確用途，現在都被新版流程取代。留下這段
 * 說明是因為「程式碼消失」與「功能消失」是兩件事，未來的人需要知道
 * 原本的東西去哪裡了、以及為什麼不能直接搬回來。
 *
 * ── attachSector(rows, sectorMeta) ───────────────────────────
 *   原用途：把版塊代碼／名次注入每一列，供「版塊優先」排序與前端兩欄使用。
 *   取代者：`screen()` 內注入 GICS 標籤的那段（讀 lib/pool-us-500.json 的
 *           `sector` 欄位，`sectorSource: 'pool'`）。
 *
 *   為什麼不能只把 attachSector 留著當相容層：
 *     它的資料來源是 sector-flow 階段二的動態池（`deps.sectorMeta`），
 *     那條路徑已停用。留著等於留一個永遠拿到空 Map 的相容層，而所有
 *     呼叫端會以為「版塊欄位有在注入」，實際上一個值都沒有。
 *     這正是本專案反覆踩到的失敗模式：看起來有接、其實沒接。
 *
 *   新做法的關鍵差異：**資料來源不再是外部爬取**。sectorMeta 需要
 *   sector-holdings 去抓 11 檔 SPDR ETF 的成分股，那會靜默失敗；
 *   pool-us-500.json 是靜態檔，且本來就帶 GICS 分類。同一個目的，
 *   一個依賴網路、一個依賴版本控制。
 *
 * ── concentration(sorted) ──────────────────────────────────
 *   原用途：算出「前 10 名有 N 檔來自同一個版塊；若改按個股評分排序會
 *           變動 M 檔」，用來明示版塊優先排序的集中度代價。
 *   取代者：`gate.diversifyBySector()` 的 `conflict` / `skipped` / `note`。
 *
 *   為什麼不是「留著當另一種資訊」：
 *     集中度提示存在的唯一理由是「版塊優先排序會製造集中」。當排序
 *     不再以版塊為第一鍵、並且去重會主動阻止同版塊重複時，這個指標
 *     算出來的永遠是「沒有集中」，是一行恆為 0 的噪音。
 *     而「這個指標恆為 0」比「沒有這個指標」更糟：使用者會以為
 *     系統在監控集中度並確認沒問題。
 *
 *   新的問題是「這兩檔是不是押同一個風險」，答案在 `sectorDiversify`
 *   欄位裡，直接回答，不必再從分佈去推論。
 */

/**
 * 併發受限的批次執行器。
 *
 * 不用 Promise.all(pool.map(...))：那會同時對 500 檔 × 3 個上游請求
 * 開火，直接被限流。這裡維持固定 worker 數，一個完成才接下一個。
 */
async function runPool(items, worker, concurrency) {
  const limit = Math.max(1, Math.min(MAX_CONCURRENCY, concurrency || DEFAULT_CONCURRENCY));
  let cursor = 0;
  const runners = new Array(Math.min(limit, items.length)).fill(0).map(async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

/**
 * 產生「N 檔總分低於門檻、未列入推介」那句註解。
 * ------------------------------------------------------------------
 *
 * ── 為什麼要抽成獨立純函式 ──────────────────────────────────────
 * 這段原本內聯在 `screen()` 裡，而 `screen()` 需要注入 analyzer／
 * 跑整個母體才能執行，導致這句文案**完全無法被單測覆蓋**——
 * 它因此在線上帶著一個語意矛盾的 bug 活了下來（見下）。
 *
 * 抽出來之後：輸入 rows 與門檻、輸出字串，零 I/O、零依賴，
 * 可以用構造資料把每個邊界都釘死。
 *
 * ── 修掉的那個 bug ────────────────────────────────────────────
 * 舊版括號內是 `rows.reduce(max)`，掃的是**全部 rows**。但 rows 同時
 * 含「已過門檻」與「未過門檻」兩群，於是文案長成：
 *
 *   「5 檔通過 Gate 但總分低於 52，未列入推介（最高 85.1 分）」
 *
 * 括號裡的 85.1 是**通過者**的分數，卻緊接在「低於 52」後面——
 * 讀者只會得到「這段程式前後矛盾」的結論。`MIN_SCORE = 52`
 * （`lib/gate.js:275`），所以這不是罕見邊界，是每次有檔被刷掉就出現。
 *
 * 使用者真正想知道的是「被刷掉那群差最多差幾分」，那個數字必然
 * < 門檻，才能回答「要不要放寬」。所以取「未過門檻」子集。
 *
 * ── 邊界 ──────────────────────────────────────────────────────
 * aiScore 非有限值的列既不算通過也不算有分數。若被刷掉那群全是
 * NaN，則無從報「最高分」，此時改報「分數無法計算」，
 * 避免印出「（最高 -Infinity 分）」。
 *
 * @param {Array<{aiScore:number}>} rows  全體已評分列
 * @param {number} minScore               門檻（通常 gate.MIN_SCORE）
 * @returns {string}
 */
function describeBelowMinScore(rows, minScore) {
  const list = Array.isArray(rows) ? rows : [];
  const isPass = (r) => isFinite(r && r.aiScore) && r.aiScore >= minScore;
  const below = list.filter((r) => !isPass(r));
  const finiteBelow = below.filter((r) => isFinite(r && r.aiScore));
  const peakBelow = finiteBelow.length
    ? finiteBelow.reduce((m, r) => Math.max(m, r.aiScore), -Infinity)
    : null;
  return `${below.length} 檔通過 Gate 但總分低於 ${minScore}，未列入推介`
    + (peakBelow != null ? `（其中最高 ${peakBelow.toFixed(1)} 分）` : '（分數無法計算）');
}

/**
 * 主流程：逐一分析 → 過濾 → 排序 → 截斷。
 *
 * @param {object} deps   { analyzer, forecast?, symbols }
 *                        由呼叫方注入，方便測試替換
 * @param {object} rawQuery  原始 query 參數
 * @param {object} hooks  { onProgress(done,total,row), concurrency, budgetMs }
 */
async function screen(deps, rawQuery, hooks = {}) {
  const norm = normalizeOptions(rawQuery);
  if (!norm.ok) {
    return {
      ok: false,
      error: { code: norm.code, message: norm.message },
      opts: null,
      rows: [],
      stats: null,
    };
  }
  const opts = norm.opts;
  const requestedPool = Array.isArray(deps.symbols) ? deps.symbols : [];

  /*
   * 母體閘門 —— 現在只剩「擋港股」。
   *
   * ══════════════════════════════════════════════════════════
   * 2026-11：中概股排除規則已撤銷
   * ══════════════════════════════════════════════════════════
   * 需求改為「不排除中概股，並保留其納入篩選與顯示結果」。
   * 因此這裡不再有 `gate.removed`（被排掉的中概股），中概股會照常
   * 進入 analyze()、照常過 Gate、照常被評分、照常出現在 rows 與 picks。
   *
   * 為什麼閘門呼叫本身留著，而不是整段刪掉：
   *   港股那條規則還在（「母體僅納入美國交易所上市個股」）。若把
   *   enforceUniverse() 一起拿掉，港股會流進分析流程，每檔白打
   *   3 個上游請求，而且被排除時理由會顯示成「市場不符」——
   *   使用者會以為把 market 改成 all 就能看到港股。
   *
   * 為什麼這裡不再組「已排除中概股」的 notes：
   *   那句話已經沒有事實依據。留著一句「已排除中概股 0 檔」是最糟的
   *   選擇：它讀起來像規則還在、只是沒命中，而事實是規則被撤銷了。
   *   取而代之的是「池中含中概股 N 檔」——只有真的 >0 才說，因為那
   *   才是使用者需要知道的資訊（而 0 的時候什麼都不必說，母體本來
   *   就沒有，講了只是多一句噪音）。
   */
  /*
   * ══════════════════════════════════════════════════════════
   * 母體閘門必須依市場分流
   * ══════════════════════════════════════════════════════════
   *
   * enforceUniverse() 的職責是「擋港股」，前提是母體只含美股。
   * 支援港股之後，若對 market=hk 的請求也跑這道閘門，147 檔
   * 港股會被全部擋掉 → pool:0、rows:[]，而原因會寫成
   * 「已排除非美股 147 檔」。使用者切到港股看到一片空白，
   * 而且訊息告訴他「港股被排除了」——功能等於沒有接通。
   *
   * 分流規則：
   *   market=hk  → **跳過**閘門（母體本身就已經是港股，沒東西要擋），
   *                僅做去重。
   *   us / all   → 照舊跑閘門（擋港股那條規則仍然有效）。
   *
   * 為什麼港股路徑仍然要去重：
   *   去重不是「排除」，它是防止上游清單有重複導致同一檔算兩次。
   *   跳過閘門不該連去重一起跳過。
   */
  const isHKRequest = String(opts.market || '').toLowerCase() === 'hk';
  let gate;
  if (isHKRequest) {
    const seen = new Set();
    const kept = [];
    for (const raw of requestedPool) {
      const s = require('./pool').normalizeTicker(raw);
      if (!s || seen.has(s)) continue;
      seen.add(s);
      kept.push(s);
    }
    gate = { kept, removedHK: [] };
  } else {
    gate = require('./pool').enforceUniverse(requestedPool);
  }
  const pool = gate.kept;

  // requirePred 需要逐檔計算 FP（多一次 10y 取數），沒有 forecast 就明確關閉，
  // 不要靜默回傳「0 檔」讓使用者以為市場上沒有符合條件的標的。
  let notes = [];
  if (gate.removedHK.length) {
    notes.push(`已排除非美股 ${gate.removedHK.length} 檔（母體僅納入美國交易所上市個股）`);
  }
  let requirePred = opts.requirePred;
  if (requirePred && !deps.forecast) {
    requirePred = false;
    notes.push('未提供預測模組，本次已忽略「僅保留預測可用」條件');
  }

  /*
   * 已移除的排序鍵退回說明。
   *
   * 這段只在呼叫端送了 `sortBy=sector` 時觸發（見 normalizeOptions 的
   * DEPRECATED_SORTS）。它必須留下痕跡而不是靜默退回，理由與舊版
   * 「沒有 sectorMeta 就退回 score」一致：使用者以為自己在看一種排序，
   * 實際上看到的是另一種，這種沉默的替換比報錯更難發現。
   */
  if (opts.deprecatedSort) {
    notes.push(`「${opts.deprecatedSort.requested}」排序已移除，本次改用「${SORTABLE_LABEL[opts.deprecatedSort.applied] || opts.deprecatedSort.applied}」：`
      + opts.deprecatedSort.reason);
  }

  const effectiveSortBy = opts.sortBy;
  const effectiveOpts = { ...opts, requirePred, sortBy: effectiveSortBy };

  /*
   * ── 匯率：必須在 Gate 之前拿到，而且只能拿一次 ─────────────────
   *
   * 問題：G4（minPrice $5）與 G5（ADTV ≥ $50M）都是**美元**門檻，
   * 但 `row.price` 與 `avgVol × price` 都是**原幣**。
   *
   * 實測被誤擋的例子：
   *   601899.SS 收 29.4 CNY ≈ $4.1 → 被 G4 當成低價股剔除（實際約 $4.1，確實低，但
   *                                門檻判斷用的是「29.4 比 5 大」→ 反而**放行**）
   *   300255.SZ 收 23.5 CNY ≈ $3.2 → 同理被放行
   *   反過來，港股 0005.HK 收 78 HKD ≈ $10 → 以 78 比 5，放行（結果正確但理由錯）
   *
   * 也就是說：G4 在非美元市場上**方向不確定**，不是單純偏嚴或偏鬆。
   * G5 更嚴重：`avgVol × price` 得到的是原幣金額，直接比 `minAdtvUsd`，
   * 港幣會高估約 7.8 倍（放行不該放的），人民幣約 7.2 倍。
   * **這是實際的 bug，不是設計取捨。**
   *
   * 為什麼不在 gate() 裡呼叫 fx.ratePerUsd：
   *   `ratePerUsd` 是 async（要打上游），而 `gate()` 是同步的純函式，
   *   且被 1687 行的 module.exports 與多個單元測試直接呼叫。
   *   把它改成 async 會讓整條呼叫鏈與既有斷言全部失效，
   *   而這個 bug 的修法不需要付出那個代價。
   *
   * 為什麼用「可變的對照表 + 逐檔惰性填入」而不是開跑前一次算完：
   *   開跑前還不知道這一輪會出現哪些幣別——幣別來自各檔的 Yahoo meta，
   *   要打完報價才知道。若先猜（例如「池是 S&P 500 所以全是 USD」），
   *   就會在跨市場時靜默地用錯匯率，那正是這個 bug 本身。
   *   惰性填入的成本可忽略：一次批次只有 1～3 種幣別，且 fx.js 內建 6 小時快取，
   *   同幣別第二檔起不會再打上游。
   */
  const fxRates = Object.create(null);
  fxRates.USD = 1;

  const rows = [];
  const excluded = [];
  const failures = [];
  /*
   * analyzed = 「flatten 成功」的全部列，不論有沒有通過 Gate。
   *
   * ── 為什麼需要留著這一批 ────────────────────────────────
   * RS 百分位的分母若只取「通過 Gate 的列」，會造成兩個方向的錯誤：
   *
   *   1. **量尺會自我干擾**。放寬任何一道 Gate → 候選池變大 → 納入較弱
   *      的標的 → 所有人的名次被往後推 → 所有人的分數上升。實測：放寬
   *      stage2 後，55 檔共同成員的分數「全部」上升，平均 +2.69 分。
   *      於是調整 A 條件會改變 B 條件的判定結果，效果無法歸因。
   *
   *   2. **系統性低估**。通過五道以上硬門檻的 55 檔，在「只跟自己人比」
   *      的情況下，百分位期望值必然落在中位數 50 —— 也就是 RS 這項
   *      只拿到 15/30 分，而不是應得的 30/30。放到全母體 500 檔裡比，
   *      同一批人其實位居前 11%。實測：改用全母體後 rsPct 平均 +20.5。
   *
   * 所以分母固定為「本輪分析成功的全母體」，與門檻鬆緊完全脫鉤。
   * 這樣的分數才有絕對意義，跨日、跨門檻都可比。
   *
   * 記憶體成本：500 列 × 約 2KB ≈ 1MB，可接受。
   */
  const analyzed = [];
  let done = 0;
  const startedAt = Date.now();
  const budgetMs = hooks.budgetMs || DEFAULT_BUDGET_MS;
  let timedOut = false;

  /*
   * ── 為什麼 regime 一定要有硬性逾時 ──────────────────────────
   *
   * 這一段程式碼在 `startedAt` 之後、母體迴圈之前執行，所以它花的
   * 每一毫秒都是從 90 秒的篩選預算裡扣的。
   *
   * 而 datasource.chartWithAdj() 本身**沒有總體上限**：
   *   · Yahoo 內部有 3s / 6s 的單次 timeout
   *   · 但失敗後會 failover 到下一個 provider，每個都各有一段
   *   · 若多家同時卡住，最壞情況是把 90 秒預算的一大半吃掉
   *
   * 後果很具體：使用者看到的是「篩選跑很久、結果只分析了 300 檔」，
   * 而真正的原因是一個**只為了顯示一行環境說明**的呼叫。
   * 一個裝飾性資訊吃掉篩選額度，是嚴重的優先級錯置。
   *
   * 所以這裡給它 8 秒的上限。超過就當作取不到資料——
   * regime 的價值遠低於把它換成 8 秒的個股分析時間。
   * 8 秒的選擇：正常一次 SPY 日線抓取約 0.5–2 秒，
   * 8 秒足夠涵蓋一次 failover，又不足以吃掉可觀的預算。
   */
  const REGIME_TIMEOUT_MS = 8000;

  /*
   * ── 市場狀態（regime）：只判定一次，且**不改變通過名單** ──────
   *
   * 為什麼要在迴圈之前算：regime 是「環境」，整輪只有一個值。
   * 放在迴圈裡逐檔算會得到 500 個相同的結論——那不只是浪費，
   * 更糟的是會讓人誤以為它是個股屬性。
   *
   * ── 為什麼不用它當門禁 ──────────────────────────────────
   * 這是最重要的設計決定。把 regime 當硬門檻（空頭就回空清單）
   * 會有兩個問題：
   *
   *   1. **它會讓「今天有沒有資料」與「市場好不好」混成同一件事。**
   *      使用者看到空清單，無法分辨是「市場真的一檔都沒有」
   *      還是「regime 判定說不要做」。兩者的下一步完全不同。
   *   2. **regime 判定本身可能錯。** 它只用了價格與 200 日均線，
   *      是一個簡化模型。用它否決 500 檔的篩選結果，等於讓一個
   *      粗略的判斷支配整個流程。當它與個股訊號衝突時，
   *      使用者應該看得到衝突，而不是被系統代為決定。
   *
   * 所以這裡只**標註**：環境如何、通過名單在該環境下該怎麼解讀。
   * 使用者可以自己決定要不要理會。
   *
   * ── 為什麼是 SPY（美股）／^HSI（港股）────────────────────
   * 母體是 S&P 500 成分股，SPY 就是母體本身的指數。
   * 用 SPY 的 regime 對這批股票有直接的解釋力；用其他基準
   * （例如 IWM 或 ACWI）會引入「基準與母體不一致」的雜訊。
   *
   * 港股同理必須用恆生指數。若港股母體仍用 SPY 判定 regime，
   * 會出現「恆指跌破 200 日線、但 SPY 在多頭 → 系統說可以正常部位」
   * 這種荒謬結論——而那正是這個模組存在的目的要避免的事。
   *
   * 失敗時（取不到資料／上游限流）回 unknown，並在 notes 說明。
   * 絕不讓 regime 的失敗影響篩選本身——它是加分資訊，不是必要條件。
   */
  let marketRegime = null;
  /*
   * 這裡的 candles 要留給後面的市場寬度用（派發日統計需要 SPY 日線）。
   * 原本它是 try 區塊內的區域變數，出了區塊就沒了，於是寬度模組
   * 只能再抓一次 SPY —— 那會多一個上游請求，而它在失敗路徑下
   * 還拿不到（寬度會在沒有 SPY 的情況下瞎猜）。
   * 提出來共用，順帶讓「寬度用的 SPY」與「regime 用的 SPY」保證是同一份。
   */
  let regimeCandles = [];
  const regimeStart = Date.now();
  /* 基準隨市場切換。兩個市場的趨勢經常脫鉤，用錯基準等於沒判。 */
  const regimeBenchmark = isHKRequest ? '^HSI' : 'SPY';
  try {
    const regimeMod = require('./regime');
    const ds = deps.datasource || require('./datasource');
    const spy = await Promise.race([
      ds.chartWithAdj(regimeBenchmark, '2y', '1d'),
      new Promise((_, reject) => setTimeout(
        () => reject(new Error(`逾時 ${REGIME_TIMEOUT_MS}ms`)), REGIME_TIMEOUT_MS
      )),
    ]);
    const candles = (spy && (spy.candles || spy.data)) || [];
    regimeCandles = candles;
    marketRegime = regimeMod.fromCandles(candles);
    if (marketRegime.key === 'unknown') {
      notes.push(`市場狀態無法判定：${marketRegime.detail}`);
    }
  } catch (e) {
    const regimeMod = require('./regime');
    marketRegime = {
      ...regimeMod.REGIMES.unknown,
      detail: `取用 ${regimeBenchmark} 資料失敗（${e.message}）`,
    };
    /*
     * 這一句一定要說出來。沉默地不顯示 regime，使用者會以為
     * 「這輪沒有環境資訊可用」是常態，而事實是一次上游失敗。
     */
    notes.push(`市場狀態無法判定：取用 SPY 資料失敗（${e.message}）`);
  }
  /*
   * ── 把 regime 花掉的時間從篩選預算裡扣回來 ──────────────────
   *
   * 迴圈的逾時判定是 `Date.now() - startedAt > budgetMs`。
   * 若照原樣，上面那 0～8 秒會被算成「已經用掉的篩選時間」，
   * 使用者於是不明所以地少分析了十幾檔股票——而少掉的額度
   * 完全不是因為行情抓得慢，而是因為一個顯示用的標註。
   *
   * 補償方式是把基準點後推同樣的時間（而不是把 budgetMs 加大）：
   * 後者會讓總耗時超過使用者設定的上限，前者才是「這 90 秒專心
   * 做篩選」的正確語意。
   */
  const regimeCost = Date.now() - regimeStart;
  const poolStart = startedAt + regimeCost;

  await runPool(pool, async (sym) => {
    if (timedOut) return;
    if (Date.now() - poolStart > budgetMs) { timedOut = true; return; }
    done++;
    try {
      const analysis = await deps.analyzer.analyze(sym);
      const row = flatten(analysis);
      if (!row) {
        failures.push({ symbol: sym, reason: '分析無結果' });
      } else {
        /*
         * ── 見底品質（2026-12 新增）────────────────────────────────
         *
         * ── 為什麼算在這裡，而不是另開一次取數 ────────────────────
         *
         * analyze() 的回應本來就帶 series.daily（250 根），
         * 而 computeTroughs 與 trough-quality 都是純函式。
         * 實測：500 檔 × 250 根的完整計算只要 160ms，單檔 0.32ms。
         *
         * 相對地，若為了「見底」另外呼叫一次取數，500 檔就是 500 次
         * 額外上游請求——在免費方案上會直接拖垮整個篩選。
         * 所以這裡是「搭便車」：資料已經在手邊，只是先前算完被丟掉。
         *
         * ── 為什麼必須先算，而且不論開關都要算 ────────────────────
         *
         * trough 會影響排序（sortBy=troughScore），而排序是在
         * applyFilters 之後才做的。若只在「有開見底篩選」時才算，
         * 那些沒開篩選但按見底分數排序的請求就會拿到一堆 null。
         *
         * 成本只有 0.32ms/檔，不值得為它做條件式計算——
         * 條件式計算會讓「為什麼這檔是 null」變成需要推理的問題。
         *
         * ── 失敗不影響主流程 ──────────────────────────────────────
         * 見底只是一個附加維度。它算不出來時（資料不足、型態異常）
         * 寫入 null 並繼續，不能讓一檔的見底失敗毀掉整輪篩選。
         */
        try {
          const TroughCore = require('./trough-core');
          const TroughQuality = require('./trough-quality');
          const daily = (analysis.series && analysis.series.daily) || [];
          if (daily.length >= 60) {
            const tr = TroughCore.computeTroughs(daily, {});
            const lastTrough = (tr.ok && tr.troughs && tr.troughs.length)
              ? tr.troughs[tr.troughs.length - 1] : null;
            const q = TroughQuality.evaluate(daily, lastTrough);
            if (q.qualified) {
              row.troughQualified = true;
              row.troughScore = q.score;
              row.troughStage = q.stage;
              row.troughStageLabel = q.stageLabel;
              row.troughBarsSince = q.barsSinceTrough;
              row.troughDate = q.troughDate;
              row.troughPrice = q.troughPrice;
              row.troughAbovePct = q.aboveTroughPct;
              row.troughStopLoss = q.stopLoss;
              row.troughStopLossPct = q.stopLossPct;
              row.troughContraction = q.contraction;
              row.troughBadges = q.badges;
              row.troughBreakdown = q.breakdown;
              row.troughRvol = q.rvol;
              /*
               * 口袋支點的明細（2026-12）。與 troughRvol 並列而不是合併：
               * 兩者量的東西不同（對均量 vs 對近期賣壓峰值），
               * 合併成一個「有量」布林會讓前端無法解釋是哪一種。
               * badge 已經在 q.badges 裡，這裡給的是可追問的數字。
               */
              row.troughPocketPivot = q.pocketPivot;
            } else {
              row.troughQualified = false;
              row.troughScore = null;
              row.troughStage = lastTrough ? lastTrough.stage : null;
              row.troughStageLabel = lastTrough ? lastTrough.stageLabel : null;
              row.troughBarsSince = (lastTrough && lastTrough.idx != null && daily.length)
                ? (daily.length - 1 - lastTrough.idx) : null;
              /*
               * 保留不通過的原因。
               * 「這檔有沒有見底」與「見底了但品質不夠」是兩件事，
               * 使用者需要分得出來——前者是沒訊號，後者是訊號不夠好。
               */
              row.troughReason = q.reason;
            }
          } else {
            row.troughQualified = false;
            row.troughScore = null;
            row.troughReason = '日線不足 60 根';
          }
        } catch (e) {
          /* 靜默降級，但明確標記成「算不出來」而不是「不合格」 */
          row.troughQualified = false;
          row.troughScore = null;
          row.troughReason = '見底評估失敗：' + (e && e.message ? e.message : '未知');
        }

        /*
         * ── 行動建議（2026-12 新增）────────────────────────────────
         *
         * 放在 trough 之後，因為 synthesize() 需要 troughQuality 當輸入。
         * 這裡把 row 上已經算好的見底結論**包成 trough-quality 的形狀**
         * 傳進去，而不是重算一次（重算要多花 0.45ms/檔，而且兩次結果
         * 理論上可能不一致——那就會出現「表格說見底、卡片說沒有」）。
         *
         * troughQualified 為 false 時傳 null：那代表「沒有可用的見底結論」，
         * 合成層會走「不評估見底劇本」並揭露，語意正確。
         */
        if (row.troughQualified === true) {
          attachAction(row, analysis, {
            qualified: true,
            score: row.troughScore,
            stage: row.troughStage,
            stageLabel: row.troughStageLabel,
            aboveTroughPct: row.troughAbovePct,
            barsSinceTrough: row.troughBarsSince,
          });
        } else {
          attachAction(row, analysis, null);
        }

        /*
         * 先把這一檔的幣別匯率備妥，再過 Gate。
         *
         * 為什麼在這裡而不是更早：幣別是 analyze() 從 Yahoo meta 帶回來的，
         * 在拿到 analysis 之前無從得知。而 Gate 的 G4/G5 是美元門檻，
         * 必須在呼叫之前就把匯率準備好，否則又會退回「原幣比美元」的舊 bug。
         *
         * 取不到匯率時**不放行、也不假裝 1:1**：寫入 null，
         * 由 gate() 標記 noFx 並 fail-closed。用 1 代替等於把 7.8 港幣當 1 美元，
         * 寧可這一輪少一檔，也不要讓錯的數字進榜。
         */
        await ensureFxRate(deps, fxRates, row.currency);

        /*
         * ── VCP 標記的開關（2026-12 新增）──────────────────────────
         *
         * 為什麼要「清空」而不是「不搬」：
         *
         * analyzer 一律會算 vcpBreakout（它不知道使用者有沒有開這個功能），
         * 所以 row 上一定帶著標記。若這裡只是「不顯示」，那個值仍然存在於
         * 物件裡，會一路流進 rows → API 回應 → 帳本 → Telegram 通知。
         *
         * 後果不是「多一個欄位」，而是**兩件不該發生的事**：
         *   ① 帳本會記下一個使用者當時沒看到的判定。日後回頭比對
         *     「當初為什麼推這檔」時，會看到一個他從未看過的標記。
         *   ② 若日後有人把這個欄位接進篩選邏輯，關閉這個開關就不再有效。
         *
         * 所以明確覆寫成 off 狀態，讓「未啟用」是一個**真實的資料狀態**，
         * 而不是「欄位剛好不存在」。
         */
        if (!effectiveOpts.vcpEnabled) {
          row.vcpState = 'off';
          row.vcpHit = false;
          row.vcpNear = false;
          row.vcpScore = null;
          row.vcpLabel = '未啟用';
          row.vcpConditionsMet = null;
          row.vcpBreakdown = null;
        }

        /*
         * 先收進 analyzed，再做任何過濾。
         * 順序很重要：ret63 必須在 applyFilters 之前就存在，
         * 否則 rsPct 就只有「通過 Gate 的那批」算得出來（回到舊行為）。
         */
        analyzed.push(row);
        if (requirePred && deps.forecast) {
          try {
            // withBacktest:false —— 篩選只需要「有沒有可用區間」，
            // 不需要整份 walk-forward 回測（那會讓每檔多花 300–800ms）
            const pred = await deps.forecast.buildPrediction(
              deps.datasource || require('./datasource'),
              row.symbol || sym,
              { atrPct: row.atrPct, withBacktest: false }
            );
            row.predStatus = pred.status || null;
            row.predAdj = pred.adj || null;
          } catch (e) {
            row.predStatus = 'error';
          }
        }
        const verdict = applyFilters(row, { ...effectiveOpts, fxRates });
        if (verdict.pass) {
          row._reasons = [];
          /*
           * 版塊欄位不再在這裡注入。
           *
           * 舊版在這裡呼叫 attachSector(row, deps.sectorMeta)，資料來自
           * sector-flow 階段二。那條路徑已停用，所以這段改成在批次迴圈
           * **之後**統一從 pool-us-500.json 注入 GICS 標籤。
           *
           * 為什麼要移到迴圈之後：
           *   版塊去重需要「全母體評分完成」才知道誰是前 N 名，
           *   而版塊標籤只是去重的輸入，不需要逐檔即時取得。
           *   放在迴圈外還有一個好處：500 次 require('./pool').get()
           *   變成只在通過 Gate 的那幾十檔上做。
           */
          rows.push(row);
        } else {
          excluded.push({
            symbol: row.symbol || sym,
            name: row.name,
            reasons: verdict.reasons,
            codes: verdict.codes,
            // 逐條件的 stage2 診斷（僅 stage2 未過時有值，其餘為 null）
            missingStage2: verdict.missingStage2 || null,
          });
        }
      }
    } catch (e) {
      // 單檔失敗不得中斷整批：這是「部分成功優於全部失敗」原則
      failures.push({ symbol: sym, reason: e.message });
    }
    if (typeof hooks.onProgress === 'function') {
      try { hooks.onProgress(done, pool.length, rows[rows.length - 1] || null); } catch (_) { /* 進度回呼不得影響主流程 */ }
    }
  }, hooks.concurrency || DEFAULT_CONCURRENCY);

  /*
   * ── 相對強度百分位：必須在「所有通過 Gate 的列」都收齊後才算 ──
   *
   * 這是整個流程唯一的全母體運算，也是它必須放在批次迴圈之外的原因：
   * 百分位的分母是「同一輪有多少檔、它們的報酬如何」，逐檔計算是算不出來的。
   *
   * 為什麼分母不隨 limit / topN 變動：若用「回傳的那 30 檔」當母體，
   * 使用者的條件一放寬，同一檔股票的百分位就會變——那不是它變強了，
   * 是分母變了。分母必須是「本輪通過 Gate 的全部標的」。
   *
   * 失敗的標的（ret63 為 null）記在 missing 裡，不從分母移除：
   * 移除會讓「資料不足」偽裝成「不在母體」，兩者在報表上的處理不同。
   */
  const gateMod = require('./gate');

  /*
   * ── 注入 GICS 版塊標籤（供後置去重使用）──
   *
   * 為什麼從 pool 讀而不是從 sector-flow 的 sectorMeta 讀：
   *   sectorMeta 來自「爬取 11 檔 SPDR ETF 成分股」，那是一個會靜默失敗的
   *   外部依賴——它一失敗，所有股票都會「查無版塊」，去重就等於沒做。
   *   而 lib/pool-us-500.json 本身就自帶 sector 欄位（Industrials 83、
   *   IT 76、Financials 76…），是靜態檔、零外部依賴、可 review。
   *
   *   這是本次重構的核心改變：版塊從「前置篩選器」降級為「後置去重標籤」。
   *   它不再決定誰能進池，只負責避免「同一個風險押兩次」。
   *
   * ⚠ 不再讀 deps.sectorMeta。
   *   舊版留有「若呼叫端注入 sectorMeta 則優先採用」的相容分支。現在移除，
   *   因為那條資料來源（sector-flow 階段二）已停用：留著它等於留一個
   *   「有值就覆寫、永遠沒有值」的死分支。死分支不會報錯，只會讓人
   *   以後誤以為那條路還在用——這正是本專案反覆踩到的失敗模式。
   */
  const poolMod = require('./pool');
  const gicsMod = require('./gics');
  let sectorTagged = 0;
  let sectorUntagged = 0;
  let subTagged = 0;
  for (const r of rows) {
    const p = poolMod.get(r.symbol);
    /*
     * 母體裡查不到這檔（例如港股、或快照與代碼寫法不一致）。
     *
     * 這裡不再留空：留空的後果不只是「這一格沒資料」——
     * 前端要靠 r.sector 決定整欄要不要顯示，只要有一列空白，
     * 那一欄的內容與表頭就會對不起來（見 public/screen.js 的說明）。
     * 所以這裡明確標成「不在母體」，讓前端能區分
     * 「有版塊」與「查不到版塊」，而不是兩者都當成 null。
     */
    if (!p || !p.sector) {
      r.sector = null;
      r.sectorLabel = '〔不在母體〕';
      r.sectorKnown = false;
      sectorUntagged += 1;
    } else {
      const sec = gicsMod.sectorByGics(p.sector);
      r.sector = p.sector;
      /* 版塊標籤改成中文：熱力圖與篩選表顯示的是中文，若這裡給英文，
         同一檔股票在兩個頁面會出現兩種版塊名，使用者會以為是不同分類。
         英文原名留在 sectorGics，供需要比對上游資料的呼叫端使用。 */
      r.sectorLabel = sec ? sec.label : p.sector;
      r.sectorGics = p.sector;
      r.sectorKey = sec ? sec.key : null;
      r.sectorSource = 'pool';
      r.sectorKnown = true;
      sectorTagged += 1;
    }

    /* 子產業：熱力圖的可視單位，也是「同版塊去重」的第二層依據。
       缺它不是錯誤（舊快照、退路模式都可能沒有），但必須計數，
       否則「子產業全都顯示不出來」會沒有任何徵兆。 */
    if (p && p.subIndustry) {
      r.subIndustryEn = p.subIndustry;
      r.subIndustry = gicsMod.subIndustryZh(p.subIndustry);
      r.subIndustryKey = gicsMod.subKey(p.subIndustry);
      subTagged += 1;
    } else {
      r.subIndustryEn = null;
      r.subIndustry = null;
      r.subIndustryKey = null;
    }

    /* 中概股：標記，不是排除。命中者照常留在 rows / picks。
       需求要求「保留其納入篩選與顯示結果」，所以這個欄位只影響
       顯示（前端可加註「中概股」），不影響任何判斷。

       ⚠ 不能寫成 `!!(p && p.chinaAdr)`。
         母體（S&P 500）裡沒有中概股，所以 p 會是 null —— 那樣寫會讓
         「使用者自己查 BABA」與「呼叫端自訂 symbols」兩種情況都把中概股
         標成 false，標籤整個失效且沒有任何錯誤訊息。
         改用 isChinaAdr(symbol, name)：不依賴是否在母體裡。
         （這個 bug 是 D3 測試抓到的：count 顯示 0，但 BABA 明明在結果列。） */
    r.chinaAdr = poolMod.isChinaAdr(r.symbol, r.name || (p && p.name));
  }

  const rsMod = gateMod.relativeStrength;
  /*
   * ── RS 百分位：分母固定為「本輪分析成功的全母體」 ──────────
   *
   * 舊做法用 `rows`（已通過 Gate 的列）當分母。那會讓 RS 這項評分
   * 隨門檻鬆緊變動，且系統性低估所有通過者。詳見上方 analyzed 的說明。
   *
   * 為什麼分母是 analyzed 而不是「母體 500」：
   *   分析失敗或資料不足（ret63 為 null）的標的無法參與排名。
   *   用「實際算得出報酬的檔數」當分母，語意是「在可比較的同儕之間」，
   *   而不是「在名義母體之間」——後者會讓資料缺漏的那幾檔憑空壓低
   *   所有人的名次，等於讓資料品質問題偽裝成相對強度問題。
   *
   * 同時保留「舊算法的值」放進 stats.comparison，讓使用者能自己看
   * 兩種分母差多少，而不是只能相信一個數字。
   */
  const rsPcts = rsMod.percentileRank(analyzed.map((r) => (isFinite(r.ret63) ? r.ret63 : null)));

  /** 舊算法（分母 = 通過 Gate 的列）的百分位，僅供對照 */
  const rsPctsGateOnly = rsMod.percentileRank(rows.map((r) => (isFinite(r.ret63) ? r.ret63 : null)));
  const gateOnlyBySym = new Map();
  rows.forEach((r, i) => {
    const p = rsPctsGateOnly[i];
    gateOnlyBySym.set(r.symbol, isFinite(p) ? p : null);
  });

  /* 先建立 symbol → 全母體百分位 的索引，再回填到 rows */
  const pctBySymbol = new Map();
  analyzed.forEach((r, i) => {
    const p = rsPcts[i];
    pctBySymbol.set(r.symbol, isFinite(p) ? p : null);
  });

  const rsMissing = [];
  for (const r of rows) {
    /*
     * 用 symbol 查而不是用索引對齊：
     * analyzed 的順序是「完成分析的次序」（併發下不確定），
     * rows 是「通過 Gate 的次序」，兩者索引不對應。
     * 用索引對齊會把 A 檔的百分位配給 B 檔——而且不會報錯。
     */
    const pct = pctBySymbol.has(r.symbol) ? pctBySymbol.get(r.symbol) : null;
    r.rsPct = pct;
    r.rsPctGateOnly = gateOnlyBySym.has(r.symbol) ? gateOnlyBySym.get(r.symbol) : null;
    r.rsRet = isFinite(r.ret63) ? r.ret63 : null;
    if (pct == null) rsMissing.push({ symbol: r.symbol, reason: '缺少 3 個月報酬' });
  }

  /*
   * ── 五因子評分 ──
   * 這時 rsPct 已就位，所有因子都算得出來。
   * 評分只在通過 Gate 的列上做——沒過資格的不需要分數，
   * 那個分數只會誤導使用者以為「差一點就過了」。
   */
  for (const r of rows) {
    const sc = gateMod.score(r, { rsPct: r.rsPct });
    r.aiScore = sc.score;
    r.aiScoreDetail = sc.detail;
  }

  /*
   * ── 部位大小與出場規則（純計算，不改變任何判定） ──────────────
   *
   * 這兩項是本次新增的風險控制，補上「停損有了但買多少沒有」
   * 與「只處理進場、沒有出場」兩個洞。
   *
   * ⚠ 為什麼放在評分之後、排序之前：
   *   它們只是把既有的 zoneUpper / zoneStop 換算成可執行的數字，
   *   不參與任何篩選或排序。放在這裡是因為那時所有價位都已確定。
   *
   * ⚠ 帳戶規模從 query 取（equity 參數），預設 100000。
   *   這是刻意的：不猜使用者的實際資金，但給一個能算出合理股數的
   *   示範值，讓「風險 1%」從概念變成具體數字。
   *
   * ⚠ 為什麼 baseRiskPct 預設 1 而分析報告用 2.5：
   *   這是**兩個不同用途的數字**，不是不一致。
   *   · 這裡是**產品預設值**：單筆風險 1% 是通用風控常識，使用者可用
   *     `riskPct` 覆寫；預設值要能被多數人直接接受，不能太激進。
   *   · 報告裡是**分析假設**：評估「這筆交易的邊際值不值得」時，
   *     若假設 1% 會讓成本門檻（margin）虛高 2.5 倍，所以報告用 2.5% 對比。
   *   兩者換算關係：margin 與 riskPct 成正比，所以
   *   `margin@2.5% = margin@1% × 2.5`。讀報告數字時務必確認用的是哪一個，
   *   否則會得出「報告說能買、系統說不能」這種假衝突。
   */
  const equity = Number.isFinite(Number(opts.equity)) && Number(opts.equity) > 0
    ? Number(opts.equity) : 100000;
  const baseRiskPct = Number.isFinite(Number(opts.riskPct)) && Number(opts.riskPct) > 0
    ? Number(opts.riskPct) : 1;

  /*
   * regime 建議倍率必須在逐檔計算之前算好——它是「環境」，
   * 整輪只有一個值，與個股無關。
   */
  const advice = gateMod.regimeAdvice(marketRegime, baseRiskPct);
  /*
   * ⚠ 這裡原本寫 `advice.riskPct > 0 ? advice.riskPct : baseRiskPct`，
   * 那是錯的：空頭時 regimeAdvice 回 **0**（「只觀察」），
   * 而 `0 > 0` 為 false，於是退回 baseRiskPct —— 空頭環境被
   * 悄悄改成 1% 的正常部位。
   *
   * 這個 bug 在美股多頭時完全看不出來（兩邊都是 1），
   * 但港股目前是空頭，實測就會看到 regimeMultiplier:0 卻
   * riskPct:1，兩者自相矛盾。
   *
   * 正確做法：只有當值「不是有限數字」時才退回預設；
   * 0 是一個**有效的、有強制力的**建議，必須被尊重。
   */
  let effRiskPct = Number.isFinite(advice.riskPct) ? advice.riskPct : baseRiskPct;

  /*
   * ── 環境溫度計（信用利差 + VIX）對風險預算的第二層約束 ──────
   *
   * regime 只看價格與均線；溫度計補上信用市場與波動率。
   * 兩者是**不同側面**，所以取較保守的那一個，不是相乘
   * （相乘會重複懲罰同一件事，詳見 market-thermometer.combineWithRegime）。
   *
   * 為什麼由呼叫端傳進來（deps.thermometer）而不是在這裡自己抓：
   *   溫度計要打 FRED 兩個序列，加上 SPY，是三次網路往返。
   *   篩選流程本身已經很重（500 檔逐檔分析），不該再多三次。
   *   由 server 層在請求進來時抓一次、傳進來，同一輪共用。
   *
   * 沒傳就當作沒有這一層——不是錯誤，「只有 regime」是合法狀態。
   */
  let riskBudget = {
    riskPct: effRiskPct,
    source: 'regime',
    note: advice.reason || null,
  };
  const thermo = deps.thermometer || null;
  if (thermo && typeof thermo.riskPct === 'number') {
    try {
      const merged = require('./market-thermometer').combineWithRegime(
        thermo,
        { riskPct: effRiskPct, label: advice.label }
      );
      riskBudget = merged;
      effRiskPct = merged.riskPct;
    } catch (_) {
      /* 合併失敗就維持 regime 的結論。這裡刻意吞掉錯誤：
         溫度計是加分資訊，讓它的例外中斷整輪篩選並不合理。 */
    }
  } else if (thermo && thermo.temperature === 'unknown') {
    /* 溫度計明確回 unknown 時，也要讓使用者知道「有這個模組但這次沒結論」，
       而不是讓它靜默消失——靜默會讓人以為功能不存在。 */
    riskBudget.note = [riskBudget.note, '環境溫度計本次無法判定，僅採用部位建議']
      .filter(Boolean).join('；');
  }

  for (const r of rows) {
    /*
     * 進場價的取法：用 buyZone 的上緣。
     * 為什麼不是現價：買區是「建議掛單的區間」，用上緣是保守估計
     * （假設你買在區間最壞的價位）。用現價會讓停損距離失真——
     * 現價可能已經偏離買區好幾個 ATR。
     */
    const entry = Number.isFinite(r.zoneUpper) ? r.zoneUpper : r.price;
    const stop = Number.isFinite(r.zoneStop) ? r.zoneStop : null;

    /*
     * 風控否決 → 不提供建議股數（與 /api/analyze 契約一致，2026-12-09）。
     *
     * attachAction() 已在本列更早執行（見上方 flatten 迴圈），所以此處
     * r.actionVetoed 必定已就緒。過去這裡無條件算 r.position，造成
     * 「列表顯示 19 股、點進詳情卻是風控否決／不提供股數」的信任斷裂。
     * 即使 stop 有效，被否決的列也必須讓 shares 消失——保留風控說明
     * （r.actionSummary / r.actionVetoed）但 position 設 null，前端
     * planCell 會據此顯示「—」並標註原因。
     */
    const vetoed = r.actionVetoed === true;
    r.position = (!vetoed && entry != null && stop != null)
      ? gateMod.positionSize({ equity, riskPct: effRiskPct, entry, stop })
      : null;

    const ma20 = r.stage2 && Number.isFinite(r.stage2.ma20) ? r.stage2.ma20 : null;
    r.exitPlan = (entry != null && stop != null)
      ? gateMod.exitPlan({ entry, stop, target: r.zoneTarget, ma20 })
      : null;
  }

  /*
   * 總分下限：低於門檻寧可不推。
   *
   * 為什麼要有這道而不是「反正取前 2 名」：
   * 如果當天所有股票都只有 45 分，「前 2 名」與「最好的 2 檔」是兩件事。
   * 使用者看到清單會以為「這 2 檔值得買」，但實際上它們連及格都沒有。
   * 寧可回空清單並說明原因，也不要給一份沒有意義的名單。
   */
  const passScore = rows.filter((r) => isFinite(r.aiScore) && r.aiScore >= gateMod.MIN_SCORE);
  const belowMinScore = rows.length - passScore.length;
  if (belowMinScore > 0 && passScore.length < rows.length) {
    notes.push(describeBelowMinScore(rows, gateMod.MIN_SCORE));
  }

  /*
   * 排序。預設按 aiScore，可由 sortBy 覆寫。
   *
   * 決勝規則（aiScore 時）：分數降冪 → 均額降冪 → 代碼升冪。
   * 均額排第二鍵的理由：同分時，可執行性比「哪一檔稍微好一點」更確定。
   * 代碼升冪是為了讓同分標的的輸出穩定，不依賴陣列順序。
   */
  let sorted;
  if (effectiveSortBy === 'aiScore') {
    const descOf = (v) => (v == null || !isFinite(v) ? -Infinity : +v);
    sorted = passScore.slice().sort((a, b) => {
      const s = descOf(b.aiScore) - descOf(a.aiScore);
      if (s !== 0) return s;
      const l = descOf(b.adtvUsd) - descOf(a.adtvUsd);
      if (l !== 0) return l;
      return String(a.symbol || '').localeCompare(String(b.symbol || ''));
    });
  } else {
    sorted = sortRows(passScore, effectiveSortBy, opts.sortDir);
  }
  const limited = sorted.slice(0, opts.limit);

  /*
   * 大盤共振標註。
   *
   * ⚠ 只標註 limited（會上榜的列），不對 analyzed 全量做。
   *
   * 理由一：applyFilter 是純計算（沒 I/O），但它要讀 row 的
   *   bias / risk / 產業欄位，那些欄位只有經過 flatten 的列才有。
   * 理由二：這份標註的唯一用途是「畫面上的徽章」，沒有上榜的列
   *   不會被看到。對 500 檔全做只是浪費。
   *
   * 快照來源是 deps.indexConfluence（由呼叫端決定要不要提供）。
   * 沒提供就整段跳過，既有測試與既有行為一字不變。
   */
  if (deps && deps.indexConfluence) {
    for (const r of limited) attachConfluence(r, deps.indexConfluence);
    /* 順風標籤也要計數，否則「標籤全都沒出來」不會有任何徵兆 */
    const confluenceTagged = limited.filter((r) => r.confluenceTag).length;
    const confluenceBlocked = limited.filter((r) => r.confluenceVerdict === 'block').length;
    if (confluenceBlocked > 0) {
      notes.push(`${confluenceBlocked} 檔多方訊號與指數見頂衝突（僅標註，未從榜上移除）`);
    }
    if (confluenceTagged > 0) {
      notes.push(`${confluenceTagged} 檔附帶指數共振標籤`);
    }
  }

  /*
   * 版塊去重（後置）→ 產生「推介名單」。
   *
   * 為什麼是後置而不是前置：前置（先選版塊再選股）會把 500 檔縮成 92 檔，
   * 資訊損失 82%，而這個縮減還依賴「爬取 ETF 成分股」這個會靜默失敗的
   * 外部依賴。後置的資訊損失是 0：所有股票都評分了，只在最後一步
   * 避免同一個風險押兩次。
   *
   * ── ⚠ 這裡有一個必須說清楚的語意分野 ────────────────────
   *
   * `limited`（去重前，最多 limit 檔）與 `picks`（去重後，最多 topN 檔）
   * 是**兩個不同的東西**，絕對不可以合併成一個 rows：
   *
   *   limited  是「排行榜」—— 使用者排序、瀏覽、找自己感興趣的標的。
   *            它必須完整。砍成 2 檔會讓表格只剩兩列，排序功能形同虛設。
   *
   *   picks    是「推介名單」—— 系統願意背書、要進帳本追蹤的那幾檔。
   *            它必須去重。兩檔同版塊就等於同一個風險押兩次。
   *
   * 我第一版把 rows 直接設成 div.picked，結果是：
   *   · 前端表格永遠只有 2 列（limit 參數等於失效）
   *   · 篩選結果頁看不出「還有哪些股票通過了」
   *   · 而帳本仍然只追蹤 2 檔 —— 這個副作用是對的，主效果是錯的
   *
   * 正確的分工：
   *   rows   = limited      （排行榜，前端用）
   *   picks  = div.picked   （推介名單，帳本用）
   *
   * 這也解釋了為什麼 D7b 那條測試會紅：三個不同版塊的股票在排行榜上
   * 應該全部看得到（3 檔），但推介名單只有 2 檔（topN）。兩者都對，
   * 差別只在「你在看哪一份」。
   */
  const needDiversify = opts.diversifySector !== false;
  const topN = Math.max(1, Math.min(Number(opts.topN) || 1, limited.length || 1));
  const div = needDiversify
    ? gateMod.diversifyBySector(limited, topN)
    : { picked: limited.slice(0, topN), skipped: [], conflict: false, note: null };
  if (div.note) notes.push(div.note);

  if (timedOut) {
    notes.push(`已達單輪時間上限（${Math.round(budgetMs / 1000)} 秒），本輪僅檢查 ${done} / ${pool.length} 檔`);
  }

  /*
   * Gate 漏斗：每一關淘汰幾檔。
   *
   * 這是門檻校準的唯一依據。沒有這個數字，任何門檻都只是猜測：
   * 存活太少（<50）代表門檻過嚴，太多（>400）代表沒有在篩選。
   * 必須每天都看得到，才能發現「市場狀態變了」與「資料源壞了」。
   *
   * ── 三個數字必須各自有意義，不能互相頂替 ─────────────────
   *
   *   passedGate  通過**資格**的檔數（= rows，Gate 之後、評分之前）
   *   survived    其中總分及格的檔數（= sorted，分數門檻之後）
   *   (rows 回傳)  再經 limit 截斷
   *
   * 為什麼不能用 sorted.length 當 passedGate：
   *   那會把「資格不足」與「總分不夠」混成同一件事。使用者看到存活率
   *   偏低，會去調鬆 **Gate 的流動性門檻** —— 但真正擋掉那些股票的
   *   可能是**評分**。兩者的調整方向完全不同，而且調錯的方向
   *   會讓一堆不該進場的標的浮上來。
   *
   *   這種混淆不會報錯，只會讓校準一直是錯的。所以三個數字都必須
   *   出現在 stats 裡，讓「哪一關擋掉最多」可以被分別觀察。
   */
  const funnel = (() => {
    const byCode = {};
    for (const e of excluded) {
      for (const c of (e.codes || [])) byCode[c] = (byCode[c] || 0) + 1;
    }
    const total = pool.length;

    /*
     * ── stage2 逐條件否決分佈 ────────────────────────────────
     *
     * byCode 只有一個 stage2 格，回答得了「幾檔被擋」，回答不了
     * 「是哪一條在擋」。後者才是調整門檻的依據，所以另外統計。
     *
     * ── 為什麼分子只算「僅因 stage2 被擋」的列 ──────────────
     * 一檔若同時因 adr 或 avgVol 被擋，它本來就過不了別的關。
     * 把它算進「stage2 這條擋了多少人」會虛胖——那些數字看起來
     * 很嚇人，但放寬 stage2 對它們毫無幫助，因為它們還有別的問題。
     * 只統計唯一障礙是 stage2 的列，量到的才是放寬 stage2 的真實
     * 可挽回數量。這個區分在實測上差很多（370 vs 234）。
     *
     * ── 為什麼是「可複選」而不是加總等於分母 ────────────────
     * 一檔可以同時缺 3 條。加總會超過分母，這是正常的。
     * 因此另外提供 soleMissing：只缺這一條的檔數，那才是
     * 「單獨放寬這一條能救回多少」的直接答案。
     */
    const stage2Conditional = (() => {
      const condKeys = ['aboveMa150', 'aboveMa200', 'ma150AboveMa200',
        'ma200Rising', 'ma50AboveLong', 'aboveMa50'];
      const byCondition = {};
      for (const k of condKeys) byCondition[k] = 0;
      const soleMissing = {};
      for (const k of condKeys) soleMissing[k] = 0;
      let onlyStage2 = 0;
      let missingDistribution = {};

      for (const e of excluded) {
        const codes = e.codes || [];
        if (!codes.includes('stage2')) continue;
        if (codes.length !== 1) continue;   // 還有其他障礙 → 不計入
        const miss = Array.isArray(e.missingStage2) ? e.missingStage2 : null;
        if (miss == null) continue;          // 舊快照沒有這個欄位
        onlyStage2 += 1;
        for (const k of miss) {
          if (byCondition[k] != null) byCondition[k] += 1;
        }
        missingDistribution[miss.length] = (missingDistribution[miss.length] || 0) + 1;
        if (miss.length === 1) soleMissing[miss[0]] = (soleMissing[miss[0]] || 0) + 1;
      }

      /*
       * 邊際分析：若放寬成「缺 N 條以內仍通過」，額外可通過幾檔。
       *
       * ⚠ 這裡刻意從 allow=1 起算，不給 allow=0。
       * 分母是**已被 stage2 擋掉**的列，缺 0 條的列不在其中，
       * 所以 allow=0 永遠是 0。那個 0 會被讀成「現行放寬後沒有增加」，
       * 但現行就是 allow=0 —— 兩者意思完全不同。給一個恆為 0 的鍵
       * 只會製造誤讀，所以不給。
       *
       * allow1 = 現行規則下「缺 1 條」的檔數，也就是「六取五」的上限增量。
       * 只算 Gate 資格、不含評分，所以是**上限**而非預期上榜數。
       * 實測（500 檔）：allow1 = 43 檔通過 Gate，但真正達 60 分的只有 6 檔。
       */
      const relaxUplift = {};
      for (let allow = 1; allow <= 3; allow += 1) {
        let n = 0;
        for (const [missed, cnt] of Object.entries(missingDistribution)) {
          if (Number(missed) <= allow) n += cnt;
        }
        relaxUplift[`allow${allow}`] = n;
      }

      return {
        /** 唯一障礙是 stage2 的檔數（以下比例的母體） */
        onlyStage2,
        byCondition,
        soleMissing,
        missingDistribution,
        relaxUplift,
        /** 這些是 Gate 資格的上限增量，不含評分門檻，勿當成預期上榜數 */
        relaxUpliftNote: 'relaxUplift 僅計 Gate 資格；實際還須通過五因子評分 ≥ MIN_SCORE',
        note: onlyStage2
          ? `僅 ${onlyStage2} 檔的唯一障礙是 stage2；同時有其他問題者不計入`
          : '沒有「唯一障礙為 stage2」的標的',
      };
    })();

    return {
      universe: total,
      /** 通過 Gate 的檔數：this is the right numerator for 門檻校準 */
      passedGate: rows.length,
      /** 其中總分及格的檔數。與 passedGate 的差額 = 被評分擋掉的 */
      survived: sorted.length,
      /** 因總分低於 MIN_SCORE 而未列入推介的檔數 */
      belowMinScore,
      excluded: excluded.length,
      failed: failures.length,
      byCode,
      stage2Conditional,
      /*
       * 存活率的分母是母體、分子是**通過 Gate** 的檔數。
       * 這才是「Gate 門檻有沒有在工作」的答案；用 survived 會把
       * 評分門檻的效果也算進來，於是兩個旋鈕被混成一個讀數。
       */
      survivalRate: total ? +((rows.length / total) * 100).toFixed(1) : null,
      healthy: total ? (rows.length >= 50 && rows.length <= total * 0.9) : null,
      note: (() => {
        if (!total) return null;
        const rate = (rows.length / total) * 100;
        if (rate < 10) return `僅 ${rows.length}/${total} 檔通過 Gate（${rate.toFixed(1)}%），門檻可能過嚴`;
        if (rate > 90) return `${rows.length}/${total} 檔通過 Gate（${rate.toFixed(1)}%），門檻可能過鬆，沒有在篩選`;
        return null;
      })(),
    };
  })();

  /*
   * ════════════════════════════════════════════════════════════
   * 大盤內部寬度（2026-12 新增）
   * ════════════════════════════════════════════════════════════
   *
   * 純記憶體計算，零額外請求：母體是上面已經跑完的 analyzed 陣列。
   *
   * ── 為什麼不把它做成篩選條件 ──────────────────────────────
   * 與 marketRegime 同一個理由：把環境狀態當硬門檻，會讓
   * 「上游抓不到資料」與「大盤真的轉壞」在結果上長得一樣。
   * 使用者看到「今天 0 檔」，無法分辨是市場不好還是程式壞了。
   *
   * 所以這一層只輸出判斷與建議，不否決任何標的。
   * 真正的否決權留給使用者在畫面上點那個開關。
   *
   * ── 為什麼要包 try ──────────────────────────────────────
   * 寬度是「敘述性」資訊，不是篩選的必要條件。它若拋錯，
   * 整輪 90 秒的掃描結果會全部丟掉——代價遠大於它提供的價值。
   * 失敗時明確記錄原因，而不是靜靜地留一個 null。
   */
  let marketBreadth = null;
  try {
    const Breadth = require('./market-breadth');
    marketBreadth = Breadth.compute({
      analyzed: analyzed,
      spyBars: regimeCandles,
    });
  } catch (e) {
    notes.push(`市場寬度計算失敗：${e.message}`);
    marketBreadth = null;
  }

  /*
   * ════════════════════════════════════════════════════════════
   * 板塊共振（2026-12 新增）
   * ════════════════════════════════════════════════════════════
   *
   * 回答的問題：「今天的資金是不是集中在某幾個板塊見底？」
   *
   * 單檔看，一檔見底只是那檔的事；但如果同一板塊同時出現三、四檔
   * 高品質見底，那通常是板塊層級的資金轉向，個股的續航力會比
   * 孤立的單檔好得多。這是「共振」而不是「相關性」——
   * 不做統計檢定，只做計數。
   *
   * 只統計通過 troughQuality 的檔（qualified=true），因為混進
   * 不合格的檔會讓「家數多」變成「篩得寬」的同義詞，失去意義。
   */
  let sectorResonance = null;
  try {
    const bySector = new Map();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r || r.troughQualified !== true) continue;
      /*
       * 用 sectorLabel（中文）而不是 sector（英文 GICS 原名）。
       *
       * 統計結果直接顯示給使用者，給英文名會讓同一份報告出現
       * 「Industrials 3 檔」這種半中半英的字串，而畫面上其他
       * 地方都是「工業」。分組的鍵也該用同一個，否則
       * 「Industrials」與「工業」會被當成兩個不同板塊各算一次。
       *
       * 退回 sector 是為了不在母體裡的股票（sectorLabel 會是
       * 〔不在母體〕）——那時用英文原名還是比用假標籤誠實。
       */
      const label = r.sectorLabel && r.sectorKnown !== false ? r.sectorLabel : r.sector;
      if (!label) continue;
      if (!bySector.has(label)) bySector.set(label, { sector: label, count: 0, sum: 0, symbols: [] });
      const agg = bySector.get(label);
      agg.count += 1;
      agg.sum += (typeof r.troughScore === 'number' ? r.troughScore : 0);
      if (agg.symbols.length < 8) agg.symbols.push(r.symbol);
    }

    const ranked = Array.from(bySector.values())
      .map((a) => ({
        sector: a.sector,
        count: a.count,
        avgScore: a.count ? +(a.sum / a.count).toFixed(1) : null,
        symbols: a.symbols,
      }))
      /*
       * 排序：先比家數，同家數再比平均分。
       *
       * 為什麼家數優先而不是平均分：共振的意義在「幾檔同時」，
       * 一檔 95 分不能算共振。但若只看家數，兩個板塊各有 3 檔時
       * 就無法分高下，所以第二順位用平均分。
       */
      .sort((a, b) => (b.count - a.count) || ((b.avgScore || 0) - (a.avgScore || 0)))
      .slice(0, 3);

    sectorResonance = {
      totalSectors: bySector.size,
      totalQualified: Array.from(bySector.values()).reduce((s, a) => s + a.count, 0),
      top: ranked,
      note: ranked.length
        ? null
        : '本輪沒有合格見底標的，無法統計板塊共振',
    };
  } catch (e) {
    notes.push(`板塊共振統計失敗：${e.message}`);
    sectorResonance = null;
  }

  /*
   * ════════════════════════════════════════════════════════════
   * 見底漏斗計數（2026-12 新增）
   * ════════════════════════════════════════════════════════════
   *
   * ── 為什麼不從 rows 統計 ──────────────────────────────────
   *
   * 開了 requireTroughQuality 之後，applyFilters 會把不合格的列
   * **直接濾掉**，它們不在 rows 裡。於是任何「掃 rows 統計被擋原因」
   * 的寫法在開關打開時都會得到一片 0——而開關打開正是使用者最想知道
   * 「另外那 400 檔怎麼了」的時候。
   *
   * excludeReasons 也不行：topReasons 只保留前 6 名，而實跑時前 6 名
   * 全被 Gate 原因（不在第二階段、振幅太低…）佔滿，見底的原因根本
   * 擠不進去。
   *
   * 所以只能從 analyzed 統計。analyzed 是「所有成功分析過的檔」，
   * 不論有沒有通過任何篩選，而且 trough 欄位在 analyze 後就寫進去了
   * （見上面「見底品質」那段，不受開關影響）。
   */
  let troughFunnel = null;
  try {
    let evaluated = 0;
    let qualifiedCount = 0;
    let blockedTrend = 0;
    let blockedStale = 0;
    let blockedContraction = 0;
    let blockedOther = 0;
    let notEvaluated = 0;

    for (let i = 0; i < analyzed.length; i++) {
      const r = analyzed[i];
      if (!r) continue;

      /* 沒有 troughScore 也沒有 troughReason → 根本沒評估（日線不足等） */
      if (typeof r.troughScore !== 'number' && !r.troughReason) {
        notEvaluated += 1;
        continue;
      }
      evaluated += 1;

      if (r.troughQualified === true) { qualifiedCount += 1; continue; }

      const why = String(r.troughReason || '');
      if (/趨勢階梯/.test(why)) blockedTrend += 1;
      else if (/見底已/.test(why)) blockedStale += 1;
      else if (/波動未收斂|收斂/.test(why)) blockedContraction += 1;
      else blockedOther += 1;
    }

    troughFunnel = {
      analyzed: analyzed.length,
      evaluated: evaluated,
      qualified: qualifiedCount,
      notEvaluated: notEvaluated,
      blockedBy: {
        trendLadder: blockedTrend,
        staleTrough: blockedStale,
        notContracted: blockedContraction,
        other: blockedOther,
      },
    };
  } catch (e) {
    notes.push(`見底漏斗統計失敗：${e.message}`);
  }

  return {
    ok: true,
    opts: effectiveOpts,
    /*
     * rows = 排行榜（去重前，最多 limit 檔），給前端表格與使用者瀏覽。
     *
     * 為什麼不是 div.picked：那會讓表格永遠只有 topN（預設 2）列。
     * 使用者明明設了 limit=30，卻只看到 2 列，而且排序功能變成
     * 「在 2 列之間排序」—— 那不是功能，那是壞掉。
     * 詳見上方 limited / picks 的語意分野說明。
     */
    rows: limited,
    /*
     * picks = 推介名單（去重後，最多 topN 檔），給帳本追蹤與通知使用。
     *
     * 為什麼要獨立一個欄位而不是讓呼叫端自己切前 N 名：
     *   呼叫端不知道去重規則（同版塊順延）。它若自己取前 2 名，
     *   不但會拿到未去重的名單，還會與這裡的 topN 語意衝突。
     *   把結果算好一次、放進回應，呼叫端就不必重複實作規則。
     */
    picks: div.picked,
    stats: {
      pool: pool.length,
      requestedPool: requestedPool.length,
      checked: done,
      analyzed: done - failures.length,
      passed: sorted.length,
      /*
       * returned 是排行榜長度，picked 是推介名單長度。
       *
       * 兩個分開報，因為前端徽章顯示「N / M 檔」時問的是排行榜，
       * 而帳本與通知問的是推介名單。若只有一個 returned，兩者必然
       * 有一邊說謊——過去那個謊言是「顯示 2 / 180 檔」，看起來像
       * 篩選器只回 2 檔，實際上前端表格當時拿到的是 2 列。
       */
      returned: limited.length,
      picked: div.picked.length,
      topN,
      excluded: excluded.length,
      failed: failures.length,
      truncated: sorted.length > limited.length,
      timedOut,
      elapsedMs: Date.now() - startedAt,
      /* ---- 新增：門檻漏斗、相對強度、版塊去重 ---- */
      funnel,
      relativeStrength: {
        lookback: rsMod.DEFAULT_LOOKBACK,
        /*
         * universe 現在是「全母體的已分析檔數」，不是「通過 Gate 的檔數」。
         * 這個欄位的語意變了，所以同時給 gateOnlyUniverse，
         * 讓看儀表的人知道兩個分母各是多少、差多少。
         */
        universe: analyzed.length,
        /*
         * resolved 必須用「analyzed 之中算得出報酬的檔數」，
         * 不能寫成 `analyzed.length - rsMissing.length`——
         * rsMissing 只記錄 rows（通過 Gate）的缺值，兩者分母不同。
         * 那樣的算式會在通過 Gate 者全都有報酬時給出「全部解析成功」，
         * 但 analyzed 裡其實還有幾十檔缺報酬。量綱錯配的減法，
         * 結果看起來永遠很健康。
         */
        resolved: analyzed.filter((r) => isFinite(r.ret63)).length,
        gateOnlyUniverse: rows.length,
        missing: rsMissing.slice(0, 30),
        /*
         * ── 兩種分母的差額，讓使用者自己判斷 ──────────────
         *
         * 這裡不主張「新的一定比較好」，只把差距攤開：
         *   meanShift      平均位移幾個百分位（正 = 新算法給較高分）
         *   maxShift       最大位移
         *   changedCount   位移超過 0.1 的檔數
         *   crossedMinScore 因這個位移而跨過 MIN_SCORE 的檔數
         *
         * 為什麼要報 crossedMinScore：那是「分數改變是否真的影響了
         * 推介名單」的唯一直接證據。若這個數字是 0，那麼無論位移多大，
         * 對結果都沒有實質影響——這比平均位移更能回答「我該在意嗎」。
         */
        comparison: (() => {
          const shifts = rows
            .filter((r) => r.rsPct != null && r.rsPctGateOnly != null)
            .map((r) => r.rsPct - r.rsPctGateOnly);
          if (!shifts.length) {
            return { note: '無可比對的樣本（缺 3 個月報酬）' };
          }
          const mean = shifts.reduce((a, b) => a + b, 0) / shifts.length;
          /*
           * crossedMinScore 必須用「重算總分」才準。
           *
           * 第一版我拿 RS 子項得分去比 MIN_SCORE —— 那是量綱錯配：
           * RS 滿分只有 30，而 MIN_SCORE 是 60 以上，永遠不可能跨過。
           * 那樣的檢查會恆回 0，看起來像「沒有影響」，實際是算錯了。
           * 這裡改成用舊的 rsPct 重跑一次完整 score()，才是真的對照。
           */
          let crossed = 0;
          for (const r of rows) {
            if (r.rsPct == null || r.rsPctGateOnly == null) continue;
            const oldScore = gateMod.score(r, { rsPct: r.rsPctGateOnly }).score;
            const newScore = isFinite(r.aiScore) ? r.aiScore : gateMod.score(r, { rsPct: r.rsPct }).score;
            if (oldScore < gateMod.MIN_SCORE && newScore >= gateMod.MIN_SCORE) crossed += 1;
          }
          return {
            meanShift: +mean.toFixed(1),
            maxShift: +Math.max(...shifts).toFixed(1),
            minShift: +Math.min(...shifts).toFixed(1),
            changedCount: shifts.filter((s) => Math.abs(s) > 0.1).length,
            sampleSize: shifts.length,
            crossedMinScore: crossed,
            note: `分母由「通過 Gate 的 ${rows.length} 檔」改為「已分析的 ${analyzed.length} 檔」，`
              + `rsPct 平均位移 ${mean >= 0 ? '+' : ''}${mean.toFixed(1)} 個百分位`,
          };
        })(),
      },
      sectorDiversify: {
        applied: needDiversify,
        conflict: div.conflict,
        skipped: div.skipped,
        note: div.note,
        /*
         * 版塊標籤的覆蓋率。tagged 應該等於「通過 Gate 的檔數」，
         * 若不是，代表 pool-us-500.json 與實際母體對不上——那會讓去重
         * 靜默失效（查不到版塊 → 全部視為「無版塊」→ 不去重也不報錯）。
         * 這個數字是去重機制本身的健康檢查。
         */
        sectorTagged,
        sectorUntagged,
        sectorCoverageRate: rows.length ? +((sectorTagged / rows.length) * 100).toFixed(1) : null,
        /* 子產業覆蓋率：熱力圖可以只靠持股表畫，但篩選表要顯示子產業
           就得靠這裡的標籤。覆蓋率低代表快照缺子產業欄位（舊版快照）
           或退回退路模式，而不是「這些股票剛好沒分類」。 */
        subIndustryTagged: subTagged,
        subIndustryCoverageRate: rows.length ? +((subTagged / rows.length) * 100).toFixed(1) : null,
      },
      /* ---- 五因子評分的權重，讓前端能解釋分數組成 ---- */
      scoreWeights: gateMod.WEIGHTS,
      minAiScore: gateMod.MIN_SCORE,
      /*
       * 市場狀態。放在 stats 而不是頂層，因為它是「這一輪的環境描述」，
       * 與 rows / picks 這些結果本身不同類。
       *
       * 附上 applied:false 明講「它沒有參與篩選判定」。
       * 少了這個欄位，看 API 的人會合理懷疑「這個 regime 是不是把某些
       * 股票擋掉了」——而它其實完全沒有。把「沒有作用」明寫出來，
       * 比讓人去讀程式碼確認可靠。
       */
      marketRegime: marketRegime
        ? { ...marketRegime, applied: false, benchmark: regimeBenchmark }
        : null,
      /*
       * 大盤內部寬度紅綠燈。
       *
       * 與 marketRegime 的分工（兩者都保留，不是取代）：
       *   marketRegime → 外部宏觀（SPY 200MA / HY 利差 / VIX），慢訊號
       *   marketBreadth → 內部寬度（500 檔 MA 覆蓋率 + 派發日），快訊號
       *
       * 兩者會分歧：SPY 還在 200MA 上但寬度掉到 30%，就是典型的
       * 「指數假強」。這種時候使用者需要看到兩個數字並列，
       * 而不是讓其中一個取代另一個。
       *
       * applied:false 同樣明講它沒有參與篩選判定。
       */
      marketBreadth: marketBreadth
        ? { ...marketBreadth, applied: false }
        : null,
      /*
       * 板塊共振：哪些板塊同時出現多檔合格見底。
       * 同上，只是描述不否決。
       */
      sectorResonance: sectorResonance,
      /*
       * 見底漏斗的直接計數（從 analyzed，不受篩選開關影響）。
       * digest 用它建立「為什麼只剩 N 檔」的說明。
       */
      troughFunnel: troughFunnel,
      /*
       * ── 市場狀態的「建議」而不只是「標註」 ────────────────────
       *
       * 上一輪刻意讓 regime 只標註、不作用，理由是對的：把它當硬門檻
       * 會讓「沒資料」與「市場不好」混成同一件事。
       *
       * 但「只標註、不行動」也少了價值。折衷是給一個**建議風險倍率**：
       * 名單仍然完整（不否決任何標的），但使用者知道在當前環境下
       * 該用多少倉位。這樣既不越權否決，又讓資訊有用。
       *
       * 對應 2026-11 貼文的由上而下邏輯：
       *   200 日均線 = 反轉分界、短均線 = 力道測試、突破需追價量。
       *
       * ⚠ unknown 給倍率 1.0 而不是 0：缺資料是我們的問題，
       *   不該讓一次上游失敗變成「今天不要做」的建議。
       */
      regimeAdvice: {
        ...advice,
        applied: 'position-sizing-only',
        baseRiskPct,
        effectiveRiskPct: effRiskPct,
        /* 這一行以前只提 regime 的倍率。現在風險預算可能被溫度計
           進一步壓縮，若還寫「基準 × regime 倍率」就會與
           effectiveRiskPct 對不上——使用者拿計算機一算就發現矛盾。 */
        note: `依市場狀態與環境溫度計建議單筆風險 ${effRiskPct}%（基準 ${baseRiskPct}%）；`
          + '通過名單不受影響',
        /* 風險預算的來源與理由，讓「為什麼是這個數字」可追溯 */
        riskBudget: {
          ...riskBudget,
          regimeMultiplier: advice.multiplier,
          regimeLabel: advice.label,
          regimeReason: advice.reason,
        },
      },
      /* 部位換算的假設，讓使用者知道那個股數是怎麼算出來的 */
      positionAssumptions: {
        equity,
        baseRiskPct,
        effectiveRiskPct: effRiskPct,
        note: '帳戶規模與風險預算只影響「建議股數」，不影響篩選與評分',
      },
      /*
       * 已移除的排序鍵（目前只有 sector）。null 代表呼叫端沒有送舊參數，
       * 前端據此決定要不要顯示「你的排序已被取代」的說明。
       */
      deprecatedSort: opts.deprecatedSort || null,
      /*
       * 中概股 —— 2026-11 起是「納入」而不是「排除」。
       *
       * 舊欄位 chinaExcluded 已移除：它表達的是「被排掉幾檔」，而現在
       * 沒有任何一檔會因為是中概股而被排掉。留著它只會讓前端繼續顯示
       * 「已排除中概股 0 檔」，那句話是錯的（不是沒命中，是規則沒了）。
       *
       * 新欄位 chinaAdr 表達「本次結果裡有幾檔中概股」，並附上 included:true
       * 明講語意。因為 S&P 500 結構上不含中概股，實測通常是 0；
       * 這個 0 是母體的事實，不是規則的結果。
       */
      chinaAdr: {
        included: true,
        count: rows.filter((r) => r.chinaAdr).length,
        symbols: rows.filter((r) => r.chinaAdr).slice(0, 60).map((r) => r.symbol),
        inRequestedPool: requestedPool.filter((s) => poolMod.isChinaAdr(s)).length,
        note: '中概股不再排除：照常納入篩選、評分與顯示，僅加註標記',
      },
      nonUsExcluded: {
        count: gate.removedHK.length,
        symbols: gate.removedHK.slice(0, 60),
        note: '固定規則：母體僅納入在美國交易所上市的個股',
      },
      // 被排除的原因分佈，讓使用者知道「放寬哪個條件最有效」
      excludeReasons: topReasons(excluded),
      failures: failures.slice(0, 20),
      excludedSample: excluded.slice(0, 40),
      sortLabel: SORTABLE_LABEL[effectiveSortBy] || effectiveSortBy,
      notes,
    },
  };
}

/**
 * 統計排除原因出現次數，取前 6 名。用來回答「為什麼只有 N 檔」。
 *
 * 以原因代碼分組（而非把訊息裡的數字換成 N），輸出的是「評分低於下限」
 * 這類可直接閱讀的標籤。若拿不到代碼（例如舊快取），退回用訊息本身。
 */function topReasons(excluded) {
  const m = new Map();
  for (const e of excluded) {
    const codes = Array.isArray(e.codes) ? e.codes : [];
    const list = Array.isArray(e.reasons) ? e.reasons : [];
    // 以較長的一邊為準，避免兩個欄位長度不一致時漏計
    const n = Math.max(codes.length, list.length);
    for (let i = 0; i < n; i += 1) {
      const code = codes[i];
      const label = (code && REASON_LABEL[code]) || list[i];
      if (!label) continue; // 兩邊都缺就跳過，不要產生空字串條目
      const prev = m.get(label) || { count: 0, code: code || null };
      prev.count += 1;
      m.set(label, prev);
    }
  }
  return [...m.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 6)
    .map(([reason, meta]) => ({ reason, count: meta.count, code: meta.code }));
}

/* ==================== 落地快取 ==================== */

function cacheKey(opts) {
  const o = { ...opts };
  return Object.keys(o).sort().map((k) => `${k}=${o[k]}`).join('&');
}

function ensureDir() {
  try {
    if (!fs.existsSync(CACHE_DIR)) fs.mkdirSync(CACHE_DIR, { recursive: true });
  } catch (_) { /* 唯讀檔案系統下靜默失敗，快取屬加分項 */ }
}

function readCache(opts, ttlMs) {
  try {
    const file = path.join(CACHE_DIR, `${cacheKey(opts).replace(/[^a-z0-9=&.-]/gi, '_')}.json`);
    if (!fs.existsSync(file)) return null;
    const st = fs.statSync(file);
    if (Date.now() - st.mtimeMs > ttlMs) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeCache(opts, payload) {
  try {
    ensureDir();
    const file = path.join(CACHE_DIR, `${cacheKey(opts).replace(/[^a-z0-9=&.-]/gi, '_')}.json`);
    fs.writeFileSync(file, JSON.stringify(payload), 'utf8');
  } catch (_) { /* 快取失敗不影響回應 */ }
}

/**
 * 從環境變數取單輪時間上限。
 *
 * 為什麼要可設定：母體從 154 擴到 500 後，90 秒在多數情況下跑不完全池。
 * 對「使用者按下開始篩選」而言，90 秒已經太長（沒人會等）；但對
 * 「每日清單」的背景批次而言，跑完 500 檔才有意義。同一個常數要服務
 * 兩種情境是不可能的，所以讓部署端用 SCREEN_BUDGET_MS 決定背景批次的野心，
 * 互動查詢仍走較短的預設值。
 */
function budgetFromEnv(def) {
  const v = Number(process.env.SCREEN_BUDGET_MS);
  if (!isFinite(v) || v <= 0) return def;
  return Math.max(5000, Math.min(15 * 60 * 1000, v));
}

module.exports = {
  DEFAULTS,
  SORTABLE,
  SORTABLE_LABEL,
  DEPRECATED_SORTS,
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
  DEFAULT_BUDGET_MS,
  budgetFromEnv,
  screen,
  normalizeOptions,
  flatten,
  attachAction,
  attachConfluence,
  applyFilters,
  sortRows,
  topReasons,
  describeBelowMinScore,
  runPool,
  readCache,
  writeCache,
  cacheKey,
  CACHE_DIR,
  /* Gate 與評分的代理匯出：呼叫端（server、scheduler、測試）不必多一層 require */
  gate: require('./gate').gate,
  scoreRow: require('./gate').score,
  diversifyBySector: require('./gate').diversifyBySector,
  GATE: require('./gate').GATE,
  WEIGHTS: require('./gate').WEIGHTS,
  relativeStrength: require('./relative-strength'),
};
