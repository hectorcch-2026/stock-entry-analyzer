'use strict';

/**
 * 見底信號核心 — 階段性低點偵測
 * ================================
 *
 * 這支是 lib/peak-core.js 的**鏡像**。刻意不共用程式碼，理由在下面
 * 「為什麼不把兩者合併成一支」一節——那是本檔案最重要的設計決策。
 *
 * ── 為什麼不能只靠 EMA 黃金交叉找底 ────────────────────────
 *   EMA12/26 黃金交叉是「趨勢已轉」的確認，不是底。
 *   它需要快線先站上慢線，而那時價格通常已從低點反彈 8~15%。
 *   這與見頂端完全對稱：等確認出現時，最好的位置已經過去了。
 *
 *   反過來把參數調快，多出來的幾乎都是盤整期的來回洗盤。
 *   單一交叉規則無法表達「底部」，因為底部不是一個交叉事件。
 *
 * ── 底部實際上長什麼樣（四種型態，與見頂一一對應）──────────
 *
 *   見頂                         見底
 *   ─────────────────────────    ─────────────────────────
 *   ① 過熱噴出 (OVERHEAT)    ←→   ① 超賣恐慌 (OVERSOLD)
 *      末段加速、乖離極大            末段急殺、乖離極負
 *      → 創新高+RSI>72+乖離>10%      → 破新低+RSI<28+乖離<-10%
 *
 *   ② 失敗突破 (FAILED)      ←→   ② 失敗破底 (FAILED_BD)
 *      創新高但收在下緣              破新低但收在上緣
 *      （衝高被賣回）                （殺低被買回）
 *
 *   ③ 結構破壞 (STRUCT)      ←→   ③ 結構修復 (STRUCT)
 *      跌破前波段低點                站上前波段高點
 *      （更高低點結構被破）          （更低高點結構被破）
 *
 *   ④ 趨勢破線 (TREND)       ←→   ④ 趨勢收復 (RECLAIM)
 *      收盤跌破上行中的 EMA20        收盤站上下行中的 EMA20
 *
 *   四種都必須**收盤確認**，不用盤中價。理由與見頂相同：
 *   盤中低點極易被單筆大單刺穿，用盤中價會產生大量假信號。
 *
 * ── 為什麼不把兩者合併成一支（鏡像 vs 抽象）────────────────
 *
 *   合併的誘惑很強：四種型態一一對應，看起來只差一個正負號。
 *   但實際上不對稱的地方比對稱的多：
 *
 *     1. **RSI 門檻不對稱**。超買 72 / 超賣 28 不是鏡像的 72/28 就夠了。
 *        實測上，RSI 低檔的持續性比高檔更長——股票可以「跌到很便宜
 *        然後更便宜」，但「漲到很貴」通常維持不了幾週。
 *        所以超賣門檻放得比 28 更低（見 rsiOversold 的註解）。
 *
 *     2. **乖離的不對稱更明顯**。上漲的乖離受限於估值與獲利了結，
 *        下跌的乖離會被恐慌與強制平倉放大。同一個 10% 在兩邊
 *        代表的「極端程度」不同。
 *
 *     3. **結構的定義方向相反**。見頂看「跌破前低」（破壞支撐），
 *        見底看「站上前高」（收復壓力）。前者只要跌破就算，
 *        後者要站上——**站上比跌破難**，因為壓力區有套牢賣壓。
 *        這使得 STRUCT 在兩邊的觸發頻率天生不同。
 *
 *     4. **冷卻期取代條件相反**。見頂是同區內「更高者勝」（找最高點），
 *        見底是同區內「更低者勝」（找最低點）。寫成通用規則時
 *        一定會有人把比較方向寫錯，而錯了不會報錯——只會安靜地
 *        標在錯的價位上。
 *
 *   把這四點差異塞進一支帶 `side: 'peak'|'trough'` 的函式，
 *   結果會是一個每個 if 都要判斷方向、每個門檻都要乘正負號的函式。
 *   那種程式碼讀起來像對稱，改起來處處是陷阱，而測試很難覆蓋
 *   所有方向組合。
 *
 *   選擇鏡像：兩支各自完整、各自可讀、各自測試。代價是重複，
 *   但重複的是**結構**不是**邏輯**——兩邊的門檻值與比較方向
 *   本來就不該相同。共用一支反而會誘使人把它們改成相同。
 *
 * ── 這支模組刻意不做的事 ───────────────────────────────────
 *   · 不預測未來。所有條件只用第 i 根及之前的資料（無未來函數）。
 *   · 不給「機率」。準確率由回測產生（scripts/trough-backtest/run.cjs），
 *     寫死在程式裡會變成沒人驗證過的宣傳數字。
 *   · 不改動見頂信號（peak-core.js），兩者是完全獨立的訊號源。
 *     這一點有測試釘住：改這支不該讓見頂輸出任一位元改變。
 *
 * 純 ES5：前端是零依賴 ES5 IIFE，這支必須能直接被瀏覽器載入。
 */

/* eslint-disable no-var */

/**
 * 預設參數。
 *
 * 與見頂一樣，每個數字後面都寫「為什麼是這個值」與「改大改小會怎樣」。
 * 特別標註哪些是**刻意不對稱**的——那些是最容易被後人「順手對齊」
 * 而改壞的地方。
 */
var TROUGH_DEFAULTS = {
  /* ---- ④ 趨勢收復 ---- */
  /** 收復用的均線週期。與見頂同為 20（月線），保持圖上兩組信號同一把尺。 */
  trendMa: 20,
  /**
   * EMA20 的斜率觀察窗。與見頂同為 5。
   * 用「現在 vs N 根前」判方向，不用逐根差分——後者在盤整時會頻繁翻正負。
   */
  slopeLookback: 5,
  /**
   * 趨勢收復時，往回找「真正的低點」的窗口。
   *
   * 與見頂的 trendPeakLookback 對稱取 25。理由相同：
   * 收復發生在低點之後，緩慢盤底時這段距離可以長達 6~10 週。
   * 窗口太窄會停在中途的反彈低點上，箭頭標錯位置。
   */
  trendTroughLookback: 25,
  /**
   * 趨勢收復信號的最低「低點前跌幅」（%）。0 = 不要求。
   *
   * 與見頂的 trendMinGainPct 對稱，預設同樣關閉。
   *
   * ── 為什麼預設關閉，而不是先設一個看起來合理的值 ──────────
   * 見頂端已經證實：在子集上有效的過濾條件，放進完整信號集後
   * 可能讓總體 F 下降（見 peak-core 的 trendMinGainPct 註解）。
   * 在沒有 trough 回測數據之前，加上任何門檻都是憑感覺。
   * 留 0 讓回測去回答這個問題，而不是現在猜。
   */
  trendMinDropPct: 0,
  /** RSI 週期。14 標準值，與 peak-core／trend-core 一致。 */
  rsiPeriod: 14,

  /* ---- ① 超賣恐慌 ---- */
  /** 創新低回看窗。20 根 ≈ 一個月，抓「月度新低」。 */
  lowLookback: 20,
  /**
   * RSI 超賣門檻。
   *
   * ── 這裡是第一個刻意不對稱的地方 ──────────────────────────
   * 見頂用 72（比教科書 70 更嚴），因為強勢股一個月會觸發 3~4 次超買，
   * 放寬會全是中繼。
   *
   * 但超賣不能照鏡像用 28。原因：**下跌的 RSI 分佈比上漲更偏**。
   * 股票可以連續數週 RSI 在 30 以下陰跌（財報暴雷、產業衰退），
   * 也可以一天從 35 殺到 18。若用 28，會在緩跌段反覆觸發，
   * 而那段根本不是底，只是下跌的中途。
   *
   * 用 25 而不是 28：要求「更極端」才認定是恐慌，寧可漏掉
   * 溫和整理底，也不要在一片陰跌裡插滿箭頭。
   * 這個值必須由 scripts/trough-backtest 驗證後才能定案，
   * 現在寫 25 是起始值，不是結論。
   */
  rsiOversold: 25,
  /**
   * 負乖離門檻（收盤相對 EMA20 的百分比，單位 %）。
   *
   * ── 第二個刻意不對稱的地方 ────────────────────────────────
   * 見頂用 +10%。這裡用 -12% 而不是 -10%。
   *
   * 理由：下跌的乖離會被「恐慌賣壓 + 強制平倉 + 停損連鎖」放大。
   * 一檔正常股票跌到 -10% 乖離不罕見（一週的壞消息就夠），
   * 但 -12% 以下通常需要真正的恐慌事件。
   * 用更深的門檻，是為了讓「超賣恐慌」真的對應到恐慌。
   */
  biasPctDrop: 12,

  /* ---- ③ 結構修復 ---- */
  /**
   * 前波高點的回看窗。
   * 10 根 ≈ 兩週，與見頂的 swingLookback 對稱。
   *
   * 但兩者的「難度」不同：跌破前低只需賣壓，站上前高需要
   * 吃掉整個壓力區的套牢賣壓。所以同一個窗口下，
   * 結構修復的觸發頻率天生低於結構破壞——這是型態本身的性質，
   * 不是參數問題，不該為了「次數對齊」去調它。
   */
  swingLookback: 10,

  /* ---- ② 失敗破底 ---- */
  /**
   * 收盤在當日區間的位置門檻（0=最低，1=最高）。
   *
   * 見頂用 0.4（收在下四成）。這裡用 0.6（收在上六成），
   * 是精確的鏡像：0.4 的鏡像就是 0.6。
   * 意思是「殺到新低但收回當日振幅的上半部」——下方有買盤承接。
   */
  closePosMin: 0.6,
  /**
   * 下影線佔當日全幅的比例門檻。0.4 = 下影線比實體加上影還長，
   * 代表「下方支撐明顯」。與 closePosMin 同時要求，
   * 避免「開高收平」被誤判為長下影。
   */
  lowerWickMin: 0.4,

  /**
   * 冷卻期（交易日）。與見頂同 10 根。
   * 同一個底部區域內四種型態可能連續觸發，全部標出來會一團亂，
   * 而且對使用者是同一個決策點。
   */
  cooldownBars: 10,
  /**
   * 冷卻期內遇到「更低的底」時的行為。
   *
   * true  = 用更低的底取代舊的（預設）
   * false = 一律丟棄新信號
   *
   * ── 為什麼預設 true，以及它與見頂的對稱關係 ────────────────
   * 見頂端的教訓：第一版「距離不足就丟棄」導致 2026-10-06
   * 這個更高、更正確的頂被丟掉。修正為「更高者勝」。
   *
   * 見底是它的鏡像：**更低者勝**。
   * 若沿用「丟棄新信號」，強勢反轉的底部會永遠標不到——
   * 因為真正的底幾乎都是「先假跌破、再真跌破、然後才拉」。
   * 先觸發的那個（較高）反而是雜訊，後觸發的（較低）才是底。
   *
   * 注意比較方向是 `troughPrice < last.troughPrice`，
   * 與見頂的 `peakPrice > last.peakPrice` 相反。
   * 這是全模組最容易寫錯的一行。
   */
  cooldownReplace: true,

  /* ---- 共通前提：底的前提是「先有跌」 ---- */
  /**
   * 前段跌幅的回看窗。20 根，與見頂的 priorGainLookback 對稱。
   *
   * 為什麼需要這個前提（與見頂完全同構的理由）：
   *   原始的 ①② 只要求「創 20 日新低」。但在下跌趨勢裡，
   *   創新低幾乎是常態。於是「破新低 + 收在上緣」會抓到大量
   *   下跌中繼的反彈，而不是底。
   *   底的定義裡有一個沒寫出來的條件：**必須先跌過**。
   *   沒有前段跌幅就沒有「底」可言，只有「震盪」。
   */
  priorDropLookback: 20,
  /**
   * 前段跌幅門檻（%）。0 = 關閉此前提。
   *
   * 與見頂的 priorGainPct=20 對稱取 20。
   * 同樣要提醒：這個門檻對總體分數的影響可能比看起來小很多，
   * 且必須在完整信號集上驗證，不能只看子集。
   */
  priorDropPct: 20,
  /**
   * 失敗破底（②）是否也要求前段跌幅。
   *
   * 與見頂的 failedNeedsGain=false 對稱，預設 false。
   * 理由同構：② 的定義本身已包含「創 20 日新低」，
   * 創新低就是「跌過」的直接證據，再加一條跌幅門檻是重複要求，
   * 只會懲罰「陰跌型」的底。
   * 代價是 ② 的誤報率較高，但換來不會漏掉「跌幅溫和、
   * 但單日殺低全數收回」的底。
   */
  failedNeedsDrop: false,

  /* ---- ③ 結構修復的確認條件 ---- */
  /**
   * 結構修復要求站上前高多少（比例）。0 = 觸及即算。
   * 與見頂的 structBufferPct 對稱。
   *
   * 但要注意：這裡的「緩衝」方向是往**上**（要求站得更穩），
   * 而見頂是往**下**（要求跌破更深）。同一個參數名稱，
   * 兩邊的語意相反。這也是不合併成一支的理由之一。
   */
  structBufferPct: 0,

  /* ---- 標記外觀 ---- */
  /**
   * 標記相對當根最低價的偏移（比例）。0.02 = 下方 2%。
   *
   * 見頂是往上偏移（箭頭在高點上方），見底是往下偏移
   * （箭頭在低點下方）。方向相反，數值相同。
   */
  markerOffsetPct: 0.02,
};

/**
 * 四種型態的代碼與顯示文字。
 *
 * 為什麼保留型態而不統一叫「見底」：
 *   四種型態的可靠度與時間性不同。失敗破底（②）常常當天就成立，
 *   但也很常只是下跌中繼；結構修復（③）慢，可是一旦成立
 *   代表壓力被吃掉。使用者需要知道手上這個箭頭是哪一種。
 */
var TROUGH_STAGES = {
  OVERSOLD: { code: 'OVERSOLD', label: '超賣恐慌', order: 2 },
  FAILED_BD: { code: 'FAILED_BD', label: '失敗破底', order: 4 },
  RECLAIM: { code: 'RECLAIM', label: '趨勢收復', order: 1 },
  STRUCT: { code: 'STRUCT', label: '結構修復', order: 3 },
};

/**
 * 各型態的相對可信度（0~1）。
 *
 * ── 為什麼見底需要這個，而見頂用另一個機制 ──────────────────
 * 見頂的可靠度來自回測精確率（signal-bundle 的 stageReliability）。
 * 見底目前還沒有回測數據，所以這裡放的是**待驗證的先驗值**，
 * 不是實測結果。
 *
 * 這很重要：如果把它當成實測值顯示給使用者，就是在編造統計。
 * 所以 signal-bundle 在引用時會標記 `reliabilitySource: 'prior'`，
 * 前端據此顯示「未經回測」而不是當成精確率。
 *
 * 先驗值的排序理由（純邏輯，非數據）：
 *   ③ 結構修復 0.60 —— 需要吃掉整個壓力區，最難成立，成立則最可靠
 *   ④ 趨勢收復 0.50 —— 需要站回均線並讓均線轉平/轉上
 *   ① 超賣恐慌 0.45 —— 極端讀數容易出現在半山腰，可靠性中等
 *   ② 失敗破底 0.40 —— 最靈敏，也最容易只是下跌中繼
 *
 * 這個順序在回測後**可能完全改變**，那是預期中的事。
 */
var TROUGH_STAGE_PRIOR = {
  STRUCT: 0.60,
  RECLAIM: 0.50,
  OVERSOLD: 0.45,
  FAILED_BD: 0.40,
};

/** 給使用者看的一句話，說明為什麼必須收盤確認 */
var TROUGH_NOTE = '所有見底信號都以「收盤價」確認，盤中破底不算。'
  + '理由是盤中低點極易被單筆大單刺穿，用盤中價會產生大量假信號。';

/* ==================== 指標（與 peak-core 同定義） ==================== */

/** 簡單移動平均 */
function sma(vals, p) {
  var out = new Array(vals.length).fill(null);
  var sum = 0;
  for (var i = 0; i < vals.length; i++) {
    sum += vals[i];
    if (i >= p) sum -= vals[i - p];
    if (i >= p - 1) out[i] = sum / p;
  }
  return out;
}

/** 指數移動平均（種子 = 第一根收盤，與 lib/indicators.js 一致） */
function ema(vals, p) {
  var out = new Array(vals.length).fill(null);
  var k = 2 / (p + 1);
  var prev = null;
  for (var i = 0; i < vals.length; i++) {
    var v = vals[i];
    if (v == null || !isFinite(v)) { out[i] = prev; continue; }
    prev = (prev == null) ? v : v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/**
 * RSI（Wilder 平滑）。
 *
 * 與 peak-core 的 rsi() 必須逐位相同——兩邊用同一個 RSI 定義，
 * 圖上兩組信號才不會互相矛盾。有測試（trough-core-parity）
 * 直接比對兩支的 rsi 輸出。
 */
function rsi(vals, p) {
  var out = new Array(vals.length).fill(null);
  p = p || 14;
  if (vals.length <= p) return out;
  var gain = 0, loss = 0;
  for (var i = 1; i <= p; i++) {
    var ch = vals[i] - vals[i - 1];
    if (ch > 0) gain += ch; else loss -= ch;
  }
  var ag = gain / p, al = loss / p;
  out[p] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (var j = p + 1; j < vals.length; j++) {
    var d = vals[j] - vals[j - 1];
    var g = d > 0 ? d : 0;
    var l = d < 0 ? -d : 0;
    ag = (ag * (p - 1) + g) / p;
    al = (al * (p - 1) + l) / p;
    out[j] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}

/** 時間戳 → YYYY-MM-DD（UTC，與圖表座標一致） */
function isoDate(t) {
  var d = new Date(t);
  var m = d.getUTCMonth() + 1;
  var x = d.getUTCDate();
  return d.getUTCFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (x < 10 ? '0' : '') + x;
}

/* ==================== 主函式 ==================== */

/**
 * 偵測階段性低點。
 *
 * @param {Array} full  完整 K 線序列 [{t,o,h,l,c,v}, ...]
 * @param {Object} [cfg] 參數覆寫
 * @returns {Object} { ok, note, cfg, emaTrend, maTrend, rsiArr, troughs }
 *
 * 回傳結構與 computePeaks 對稱：把 peaks 換成 troughs，
 * 其餘欄位完全相同。這是刻意的——signal-bundle 可以用同一段
 * 邏輯處理兩邊，而不需要為「底」寫一套特例。
 */
function computeTroughs(full, cfg) {
  var C = {};
  var k;
  for (k in TROUGH_DEFAULTS) if (Object.prototype.hasOwnProperty.call(TROUGH_DEFAULTS, k)) C[k] = TROUGH_DEFAULTS[k];
  if (cfg) for (k in cfg) if (Object.prototype.hasOwnProperty.call(cfg, k)) C[k] = cfg[k];

  var empty = {
    ok: false, note: '', cfg: C,
    emaTrend: null, maTrend: null, rsiArr: null, troughs: [],
  };
  if (!full || !full.length) { empty.note = '序列為空'; return empty; }

  var closes = full.map(function (b) {
    var c = b && b.c;
    return (c != null && isFinite(c)) ? c : null;
  });

  var valid = 0;
  for (var q = 0; q < closes.length; q++) if (closes[q] != null) valid++;

  /* 需要：EMA20 + RSI14 + 斜率窗 + 一個前高窗，取最寬的作為下限 */
  var need = Math.max(C.trendMa, C.rsiPeriod || 14, C.lowLookback, C.swingLookback) + C.slopeLookback + 2;
  if (valid < need) {
    empty.note = '資料不足（有效 ' + valid + ' 根，見底偵測至少需 ' + need + ' 根）';
    return empty;
  }

  var clean = closes.map(function (v) { return v == null ? 0 : v; });
  var emaTrend = ema(closes, C.trendMa);
  var rsiArr = rsi(clean, 14);

  var troughs = [];

  for (var i = 1; i < full.length; i++) {
    var bar = full[i];
    if (!bar || closes[i] == null) continue;
    if (emaTrend[i] == null || emaTrend[i - 1] == null) continue;

    var c = closes[i];
    var stage = null;
    var reason = '';
    /** 這個信號對應的「真正低點」索引，預設就是觸發日 */
    var troughIdx = i;

    /* ---------- 共同前提：底必須先有跌幅 ---------- */
    /**
     * priorDropPct = 0 時這一段等同不存在（相容關閉狀態）。
     * 大於 0 時，①② 只有在「前 priorDropLookback 根跌幅 ≥ 門檻」才成立。
     *
     * 跌幅基準用**前一段的最高點**而不是這根收盤——
     * 與見頂對稱（見頂用前段最低點算漲幅）。
     */
    var priorDrop = null;
    if (C.priorDropPct > 0) {
      var baseIdx = i - C.priorDropLookback;
      var hiBase = -Infinity;
      for (var g2 = Math.max(0, baseIdx); g2 < i; g2++) {
        if (full[g2] && isFinite(full[g2].h)) hiBase = Math.max(hiBase, full[g2].h);
      }
      if (isFinite(hiBase) && hiBase > 0) priorDrop = (c / hiBase - 1) * 100;
    }
    var dropOk = C.priorDropPct <= 0 || (priorDrop != null && priorDrop <= -C.priorDropPct);

    /* ---------- ① 超賣恐慌：創新低 + RSI 極低 + 負乖離大 ---------- */
    var loWin = Infinity;
    for (var a = Math.max(0, i - C.lowLookback + 1); a <= i; a++) {
      if (full[a] && isFinite(full[a].l)) loWin = Math.min(loWin, full[a].l);
    }
    var isNewLow = isFinite(loWin) && bar.l <= loWin + 1e-9;
    var bias = (c / emaTrend[i] - 1) * 100;
    var rsiNow = rsiArr[i];

    if (isNewLow && dropOk && rsiNow != null && rsiNow < C.rsiOversold && bias < -C.biasPctDrop) {
      stage = 'OVERSOLD';
      reason = '創 ' + C.lowLookback + ' 日新低 + RSI ' + rsiNow.toFixed(1)
        + ' < ' + C.rsiOversold + ' + 乖離 ' + bias.toFixed(1) + '% < -' + C.biasPctDrop + '%'
        + (priorDrop != null ? '（前 ' + C.priorDropLookback + ' 根跌 ' + priorDrop.toFixed(0) + '%）' : '');
    }

    /* ---------- ② 失敗破底：創新低但收在區間上緣，且下方有支撐 ---------- */
    if (!stage && isNewLow && (dropOk || !C.failedNeedsDrop)) {
      var rng = (bar.h - bar.l);
      if (rng > 0) {
        var closePos = (c - bar.l) / rng;
        var lowerWick = (Math.min(bar.o, c) - bar.l) / rng;
        /**
         * 「下方有支撐」有兩種等效的 K 線語言，任一成立即可：
         *   ① 長下影線 —— 殺下去被買回（lowerWick > lowerWickMin）
         *   ② 收紅     —— 開低走高（c > o）
         *
         * 與見頂端的 rejection 完全對稱。
         * 同樣不能只要求長下影：跳空開低後翻紅的型態，
         * 下影線可能很短（開盤就接近最低），但它是更強的
         * 失敗破底——整個交易日的賣方都虧錢。
         */
        var absorption = lowerWick > C.lowerWickMin || c > bar.o;
        if (closePos > C.closePosMin && absorption) {
          stage = 'FAILED_BD';
          reason = '創 ' + C.lowLookback + ' 日新低但收在當日區間 '
            + (closePos * 100).toFixed(0) + '%（>' + (C.closePosMin * 100) + '%）'
            + (lowerWick > C.lowerWickMin
              ? '，下影線佔 ' + (lowerWick * 100).toFixed(0) + '%'
              : '，收紅（開 ' + bar.o.toFixed(2) + ' → 收 ' + c.toFixed(2) + '）')
            + (priorDrop != null ? '（前 ' + C.priorDropLookback + ' 根跌 ' + priorDrop.toFixed(0) + '%）' : '');
        }
      }
    }

    /* ---------- ③ 結構修復：站上前 N 根的最高點 ---------- */
    if (!stage) {
      var hiWin2 = -Infinity, hiIdx = -1;
      for (var b2 = Math.max(0, i - C.swingLookback); b2 < i; b2++) {
        if (full[b2] && isFinite(full[b2].h) && full[b2].h > hiWin2) { hiWin2 = full[b2].h; hiIdx = b2; }
      }
      /**
       * 注意門檻方向：見頂是 `c < loWin * (1 - buffer)`（跌破更深），
       * 見底是 `c > hiWin * (1 + buffer)`（站上更高）。
       * 這是第二個最容易寫錯的地方——把減號抄過來就全錯。
       */
      var breakThr = hiWin2 * (1 + (C.structBufferPct || 0));
      if (isFinite(hiWin2) && c > breakThr) {
        stage = 'STRUCT';
        /* 結構修復對應的低點 = 這個前高之前的那段低點 */
        var ll = Infinity, llIdx = i;
        for (var c2 = Math.max(0, hiIdx - C.lowLookback); c2 <= hiIdx; c2++) {
          if (full[c2] && isFinite(full[c2].l) && full[c2].l < ll) { ll = full[c2].l; llIdx = c2; }
        }
        troughIdx = llIdx;
        reason = '收盤 ' + c.toFixed(2) + ' 站上前 ' + C.swingLookback + ' 根最高 '
          + hiWin2.toFixed(2) + '（' + isoDate(full[hiIdx].t) + '）→ 下跌結構結束';
      }
    }

    /* ---------- ④ 趨勢收復：收盤站上向下中的 EMA20 ---------- */
    if (!stage) {
      var prevEma = emaTrend[Math.max(0, i - C.slopeLookback)];
      /**
       * 斜率條件：見頂要求 EMA 仍在上行（slopeUp），
       * 見底要求 EMA 仍在下行（slopeDown）。
       * 這確保標記的是「下跌趨勢中的第一次收復」，
       * 而不是上漲趨勢裡隨便一次回踩。
       */
      var slopeDown = prevEma != null && emaTrend[i] < prevEma;
      if (slopeDown && closes[i - 1] != null && closes[i - 1] <= emaTrend[i - 1] && c > emaTrend[i]) {
        stage = 'RECLAIM';
        /**
         * 對應低點 = 觸發日往回 trendTroughLookback 根內的最低點。
         * 與見頂端一樣，這是固定窗口而不是「最後一次跌破 EMA 的起點」——
         * 後者在緩漲行情裡會把邊界拉太遠，框進上一個底。
         */
        var ll2 = Infinity, llIdx2 = i;
        for (var d2 = Math.max(0, i - C.trendTroughLookback); d2 <= i; d2++) {
          if (full[d2] && isFinite(full[d2].l) && full[d2].l < ll2) { ll2 = full[d2].l; llIdx2 = d2; }
        }
        troughIdx = llIdx2;
        reason = '收盤 ' + c.toFixed(2) + ' 站上下行中的 EMA' + C.trendMa
          + '（' + emaTrend[i].toFixed(2) + '）→ 短中期趨勢轉強';

        /**
         * 可選的跌幅下限（預設關閉，見 trendMinDropPct 的註解）。
         * 檢查的是「低點之前」的跌幅，不是觸發日——觸發日已經漲了，
         * 用它算跌幅會把正確的底誤殺。
         */
        if (C.trendMinDropPct > 0) {
          var tHi = -Infinity;
          for (var t2 = Math.max(0, troughIdx - C.priorDropLookback); t2 < troughIdx; t2++) {
            if (full[t2] && isFinite(full[t2].h)) tHi = Math.max(tHi, full[t2].h);
          }
          if (!isFinite(tHi) || tHi <= 0) { stage = null; }
          else if ((troughPrice0(full, troughIdx) / tHi - 1) * 100 > -C.trendMinDropPct) { stage = null; }
        }
      }
    }

    if (!stage) continue;

    var troughBar = full[troughIdx] || bar;
    var troughPrice = isFinite(troughBar.l) ? troughBar.l : c;
    var st = TROUGH_STAGES[stage];

    /**
     * 冷卻期的合併規則：**同一區內更低者勝出**。
     *
     * 與見頂的「更高者勝」精確對稱，但比較方向相反：
     * 這裡是 `troughPrice < last.troughPrice`。
     *
     * 若沿用「丟棄新信號」，強勢反轉的底會永遠標不到——
     * 真正的底幾乎都是「先假跌破 → 再真跌破 → 然後拉」，
     * 先觸發的那個（較高）是雜訊，後觸發的（較低）才是底。
     */
    var last = troughs.length ? troughs[troughs.length - 1] : null;
    if (last && troughIdx - last.troughIdx < C.cooldownBars) {
      if (C.cooldownReplace && troughPrice < last.troughPrice) {
        troughs.pop();                 // 用更低的點取代同區內較高的點
      } else {
        continue;                      // 新信號在更高的位置，視為同一個底的雜訊
      }
    }

    troughs.push({
      idx: i,
      t: bar.t,
      date: isoDate(bar.t),
      stage: stage,
      stageLabel: st ? st.label : stage,
      /**
       * 箭頭畫在真正低點下方 2%，而不是觸發日下方。
       * 與見頂對稱：箭頭位置回答「哪裡是底」，
       * 觸發日寫在說明文字裡（雙軸資訊）。
       */
      markerPrice: troughPrice * (1 - C.markerOffsetPct),
      troughIdx: troughIdx,
      troughDate: isoDate(troughBar.t),
      troughPrice: troughPrice,
      /** 確認時已反彈多少（正數）。與見頂的 drawdownFromPeak 對稱。 */
      reboundFromTrough: (c / troughPrice - 1),
      reason: reason,
    });
  }

  return {
    ok: true,
    note: '',
    cfg: C,
    emaTrend: emaTrend,
    maTrend: sma(clean, C.trendMa),
    rsiArr: rsiArr,
    troughs: troughs,
  };
}

/** 取某根的最低價（給 trendMinDropPct 用，避免重複取值邏輯） */
function troughPrice0(full, idx) {
  var b = full[idx];
  if (b && isFinite(b.l)) return b.l;
  if (b && isFinite(b.c)) return b.c;
  return 0;
}

/* ==================== 匯出 ==================== */

var TROUGH_CORE = {
  TROUGH_DEFAULTS: TROUGH_DEFAULTS,
  TROUGH_STAGES: TROUGH_STAGES,
  TROUGH_STAGE_PRIOR: TROUGH_STAGE_PRIOR,
  TROUGH_NOTE: TROUGH_NOTE,
  sma: sma,
  ema: ema,
  rsi: rsi,
  isoDate: isoDate,
  computeTroughs: computeTroughs,
};

if (typeof module !== 'undefined' && module.exports) module.exports = TROUGH_CORE;
if (typeof window !== 'undefined') window.TroughCore = TROUGH_CORE;
