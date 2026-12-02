'use strict';

/**
 * 見底品質評分（Trough Quality Score）
 * ====================================
 *
 * 這支模組回答一個很具體的問題：
 *
 *   **在已經出現見底信號的股票裡，哪幾檔現在是「結構完整、風報比合理」
 *   的左側進場點？**
 *
 * ── 為什麼需要這支：79% 的問題 ──────────────────────────────
 *
 * 實測 500 檔母體取樣 42 檔，發現 **33 檔（79%）在過去 20 根內都有
 * 見底信號**。三個型態橫跨「超賣」「收復」「結構修復」三種完全不同的
 * 處境，加上 20 根的有效期，結果就是幾乎每檔股票都「見底過一次」。
 *
 * 一個命中 79% 的篩選器，篩完等於沒篩。使用者會很快不再相信它。
 *
 * 加了趨勢階梯與波動收斂後：
 *   ① 新鮮見底                33 檔 (79%)
 *   ② ＋趨勢階梯              13 檔 (31%)
 *   ③ ＋波動收斂               9 檔 (21%)
 *
 * 9 檔才是可以真的拿來看的清單。這支模組就是做 ②③ 這兩層，
 * 再加上排序用的加分項，把「哪幾檔更值得先看」排出來。
 *
 * ── 設計原則：這裡只做「品質」，不做「該不該買」 ─────────────
 *
 * 這很重要，也是我刻意劃的界線。
 *
 * trough-core 已經回答「有沒有見底事件」。這支回答「這個見底好不好」。
 * 它**不**回答「現在該不該買」——那要考慮部位規模、帳戶風險、
 * 整體市場環境（見 market-thermometer），那些是 gate.js 與
 * 委員會的責任。
 *
 * 所以這裡輸出的是 score（0–100）與 badges（標籤），
 * 而不是 buy / sell 這種結論。分數低不代表不能買，只代表
 * 「這個左側結構沒那麼漂亮」。
 *
 * ── 為什麼不做成硬性過濾 ────────────────────────────────────
 *
 * 硬性條件只有三個（見 qualify）：新鮮見底、趨勢階梯、波動收斂。
 * 其餘全部是加分項。
 *
 * 理由是實測逼出來的：如果把「近 3 日 RVOL≥2 且收紅」也設成硬性條件，
 * 符合的檔數是 **0**。這條規則當每日篩選條件會讓清單永遠是空的。
 * 但它作為加分標記很有價值——它說明「資金已經開始進場」。
 *
 * 這種「不可硬性、但值得標記」的條件，只能放在加分層。
 *
 * 純 ES5、零依賴，CommonJS + window 雙棲（與 trough-core 一致）。
 */

/* eslint-disable no-var */

/**
 * 參數。
 *
 * 每個數字都寫「為什麼是這個值」。這些都是實測出來的起始值，
 * 不是定論——真正的定案要等 trough-backtest 的回測數據。
 */
var TQS_DEFAULTS = {
  /* ---- 硬性條件 1：新鮮度 ---- */
  /**
   * 見底信號的有效期（根）。
   *
   * 20 根 ≈ 一個月。與 signal-bundle 的 staleBars 刻意相同——
   * 兩處不一致會導致「單檔頁面顯示有見底、選股頁卻篩不到」，
   * 而這種不一致最難查，因為兩邊各自看起來都對。
   *
   * 為什麼是 20 而不是 10：實測發現 freshBars(5) 太嚴，
   * 會把「兩週前見底、現在正在整理」的標的排除掉，而那正是
   * 左側進場最典型的位置。20 根內都算「近期底部」。
   */
  staleBars: 20,

  /* ---- 硬性條件 2：趨勢階梯 ---- */
  /**
   * 趨勢階梯的均線週期。
   *
   * MA50 > MA150 > MA150[t-20]。
   *
   * 為什麼不用教科書的 50/150/200 三線：200 日線需要 200 根資料，
   * 而 screener 用的日線是 250 根——扣掉前面暖機，200 日線的
   * 斜率比較只能用 30 個點，太短。
   *
   * 實測 50/150 這一組在 250 根資料上穩定，且能有效把 79% 篩到 31%。
   * 加 200 會再篩掉一批，但邊際效益不高（31% → 約 26%），
   * 而且會排除剛從長期底翻起來的標的——那正是我們想找的。
   */
  trendFast: 50,
  trendSlow: 150,
  /**
   * 慢線斜率觀察窗（根）。
   *
   * 20 根 ≈ 一個月。用「現在 vs 20 根前」判方向，不用逐根差分——
   * 後者在盤整時會頻繁翻正負，導致同一檔股票每天在「通過/不通過」
   * 之間跳動，清單變得不穩定。
   */
  trendSlopeLookback: 20,

  /* ---- 硬性條件 3：波動收斂 ---- */
  /**
   * 近期窗口（根）。10 根 ≈ 兩週，足夠涵蓋一個完整的短期整理。
   */
  contractionRecent: 10,
  /**
   * 基準窗口（根）。40 根 ≈ 兩個月，涵蓋見底前的下跌段。
   */
  contractionBase: 40,
  /**
   * 收斂比門檻。近期振幅 / 基準振幅 < 0.6 才算收斂。
   *
   * 0.6 是實測值：0.5 會只剩 5 檔（太少，容易漏掉合理的 setup），
   * 0.7 會回到 15 檔以上（又開始混進還在震盪的）。
   * 0.6 在 500 檔母體上給出 9 檔，是「能人工複核」的規模。
   */
  contractionRatio: 0.6,

  /* ---- 加分項：動態放量 ---- */
  /**
   * 放量轉折的觀察窗（根）。3 根 ≈ 見底後 1–3 天內。
   *
   * 為什麼是 3 而不是 1：實測「當天 RVOL≥2 且收紅」是 0 檔。
   * 放量通常發生在見底後 1–3 天，而不是見底當天。
   */
  rvolWindow: 3,
  /**
   * RVOL 門檻。1.8 而不是 2.0。
   *
   * 2.0 是「明確放量」的定義，但在 3 根窗口內要求 2.0 仍然很嚴
   * （實測 42 檔樣本裡 0 檔）。1.8 抓得到「明顯高於均量」，
   * 而 1.5 就太寬——那在正常交易日也會出現。
   *
   * 注意：這是**加分**門檻，不是硬性條件。放寬它只影響排序，
   * 不會讓不該進榜的股票進榜。
   */
  rvolMin: 1.8,
  /**
   * CLV（收盤位置）門檻。
   *
   * CLV = ((C-L) - (H-C)) / (H-L)，範圍 -1（收最低）到 +1（收最高）。
   * 0.5 = 收在當日振幅的上半部。
   *
   * 為什麼要 CLV 而不是只看收紅：收紅只說 c > o，但「開低收平」
   * 也是收紅，卻沒有任何買盤力道。CLV > 0.5 要求收盤站上中線，
   * 才代表當天的買方真的掌握了尾盤。
   */
  clvMin: 0.5,

  /* ---- 加分項：口袋支點 ---- */
  /**
   * 口袋支點的比較窗（根）。10 個交易日 ≈ 兩週。
   *
   * 這是 IBD 原始定義的數字，沒有調整。窗口拉長到 20 根會讓
   * 「近期最兇的下跌日」變成一個月前的舊事，失去「最近的賣壓峰值」
   * 這個意思；縮短到 5 根則容易在量能本來就小的橫盤裡誤判命中。
   */
  ppLookback: 10,
  /**
   * 口袋支點的額外加分上限。
   *
   * 刻意比 rvol 的 8 分低（給 6）。理由：
   *   · 口袋支點只看「一根 vs 十天」，樣本比 RVOL 的 20 日均量少，
   *     單日雜訊的影響更大。
   *   · 它與 rvol 會同時命中（爆量上漲通常兩者都成立），
   *     兩項都給 8 分會讓「有量」這件事壓過「結構」。
   * 6 分足以在排序上區分「有支點」與「沒支點」，但不足以翻轉結構差異。
   */
  ppMaxBonus: 6,

  /* ---- 總分的加權與量綱 ---- */
  /**
   * 四個維度的權重。總和必須是 1。
   *
   * 理由見 evaluate() 裡「為什麼放棄相加」那一段。
   */
  weights: {
    stage: 0.35,
    contraction: 0.30,
    freshness: 0.20,
    above: 0.15,
  },
  /**
   * 各項的名目最大值，用來把原始分數正規化到 0–100。
   *
   * ⚠ 這些數字**必須與實際函式的區間一致**，否則正規化會失真。
   *   例如 freshnessBonus 最大回傳 12，這裡就必須是 12；
   *   若這裡寫 20，所有標的的時效分都會被壓到 60% 以下，
   *   等於偷偷給時效降權——而且不會有任何錯誤訊息。
   *
   * 這類「常數與實作區間脫鉤」的 bug 極難察覺，因為它不會拋錯，
   * 只會讓分數分布悄悄偏向某個方向。所以下面有一支測試釘住它們。
   */
  freshnessMaxBonus: 12,
  contractionMaxScore: 18,
  /**
   * 距底分的區間：aboveTroughScore 的回傳範圍是 -6 ~ 14。
   * 平移 +6 之後變成 0–20，再除以 20 就是 0–100。
   */
  aboveMinBonus: -6,
  aboveMaxBonus: 14,
};

/** 把值夾在 0–1（非數值視為 0） */
function clamp01(v) {
  if (v == null || !isFinite(v)) return 0;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

/**
 * 型態的基礎分數（0–100 的起評分）。
 *
 * ── 為什麼 FAILED_BD 給高分，而它的先驗可靠度卻最低 ─────────
 *
 * 這是兩個不同的問題，很容易混在一起：
 *
 *   prior 可靠度（trough-core）  = 「這個信號事後證明是真底的機率」
 *   這裡的基礎分               = 「這個型態作為進場點，結構有多好」
 *
 * FAILED_BD（破底翻）的先驗可靠度只有 0.40，因為它最靈敏、
 * 也最容易只是下跌中繼。**但一旦它出現在已經通過趨勢階梯
 * 的標的上**，它的意義完全不同——那代表「多頭通道裡的假跌破」，
 * 是最經典的高風報比進場點（Cheat Entry）。
 *
 * 所以這裡的分數排序與 trough-core 的先驗可靠度**刻意不同**，
 * 而且不同得有道理：前者問「是不是真底」，後者問「這個位置的
 * 風報比好不好」。兩者都對，只是回答不同問題。
 *
 * STRUCT 給最高，因為它需要吃掉整個壓力區——成立則結構最完整。
 */
var STAGE_BASE_SCORE = {
  STRUCT: 78,
  FAILED_BD: 74,
  RECLAIM: 62,
  /* OVERSOLD 最低：極端讀數容易出現在半山腰。
     而且它通常還沒出現任何「止跌」的證據，只是「跌得很深」。 */
  OVERSOLD: 48,
};

/**
 * 距見底根數的時效加分。
 *
 * 1–6 根內是「剛啟動」，加分最多；越遠越少。
 *
 * ── 為什麼要按距離給分，而不是一律加分 ─────────────────────
 * 見底後第 1 根和第 18 根是完全不同的處境：
 *   · 第 1 根：剛確認，最佳位置，但可能還會回測
 *   · 第 6 根：已站穩，進場風險最低
 *   · 第 18 根：要嘛已經漲上去了（追高），要嘛根本沒動（結構失效）
 *
 * 實測發現 1–6 根的區間最理想。所以刻意做成「1–6 最高，之後遞減」，
 * 而不是單調遞減——第 0 根（當天確認）反而略低於第 1–6 根，
 * 因為當天確認的信號常常還需要一次回測才走得穩。
 */
function freshnessBonus(barsSinceTrough) {
  if (barsSinceTrough == null || !isFinite(barsSinceTrough)) return 0;
  if (barsSinceTrough <= 0) return 6;          // 當天確認：好，但要留意隔日回測
  if (barsSinceTrough <= 6) return 12;         // 1–6 根：黃金區間
  if (barsSinceTrough <= 12) return 8;         // 7–12 根：仍有效
  if (barsSinceTrough <= 20) return 4;         // 13–20 根：偏舊
  return 0;
}

/**
 * 距離底部安全邊際的評分（風報比代理指標），連續版（-6 ~ 14）。
 *
 * ── 這個函數在回答什麼 ──────────────────────────────────────
 * 「現價比底部高多少」。這是風報比最直接的代理：
 *   · +2%  → 停損很近（若設在底部下方 1%），風險小，但可能還沒站穩
 *   · +8%  → 理想區間：已確認止跌，但還沒漲太多
 *   · +25% → 已經拉開，追高風險明顯，風報比變差
 *
 * ── 為什麼要有「貼底不加滿」的凹陷 ──────────────────────────
 * 純單調遞減會讓「剛好在底部」拿到最高分，但 +0~3% 這個位置
 * 常常是還沒確認站穩（見底信號可能再失效）。所以峰值放在
 * 3–12% 這一段，兩側遞減——這是非單調的，必須用錨點表達。
 *
 * ── 為什麼級距改成插值 ────────────────────────────────────
 * 第一版是硬級距（6 / 14 / 8 / 0 / -6）。實跑發現它製造懸崖：
 * 11.9% 拿 14 分、12.1% 拿 8 分，一步之差的兩檔被拉開
 * 6 分（正規化後 30 分）。而 12.6% 與 12.8% 這種真正的近似值
 * 卻又完全同分。級距的「有意義」與「可排序」是兩件事，
 * 排序需要連續性。
 *
 * 錨點（保留原級距的語意，只是不再跳階）：
 *      0%  →  0      （貼底：位置有吸引力，但還沒確認）
 *      3%  →  6
 *      7%  → 14      （理想區間中段，滿分）
 *     12%  → 14      （理想區間上緣，仍滿分）
 *     20%  →  0      （「已拉開」的起點：安全邊際已吃掉一半以上）
 *     30%  → -4      ← 標籤「已拉開」到這裡結束
 *     45%  → -6      ← 標籤「追高風險」
 *
 * ⚠ 12% → 20% 這一段掉得很快（14 分掉到 0 分），這是刻意的：
 *   安全邊際的價值不是線性遞減的。+10% 進場、停損在底部下 1%，
 *   風報比還有 10:1；+20% 進場只剩 5:1，而在 ATR 3 倍的目標下
 *   這已經接近「不值得為了左側進場而承擔的時間風險」。
 *
 *   第一版因為是硬級距，這一段是 14 → 8 → 0 的階梯；
 *   改成插值後曲線變陡但**仍然連續**，25% 會落在負值區（約 -2 分），
 *   符合「拉開超過 20% 就該扣分」的原意。
 *   這個凹折有測試釘住（B2：25% 必須 ≤ 0）。
 *
 * ── 為什麼超過 20% 要扣分而不是直接排除 ─────────────────────
 * 排除會漏掉真正的強勢股——有些標的見底後直接走主升段，
 * 回檔到 +10% 就再也等不到。扣分只是讓它排在後面，
 * 使用者仍看得到，並由 badge 明確標示「已拉開」。
 * 這比默默排除誠實得多。
 */
var ABOVE_ANCHORS = [
  { x: 0, y: 0 },
  { x: 3, y: 6 },
  { x: 7, y: 14 },
  { x: 12, y: 14 },
  { x: 20, y: 0 },
  { x: 30, y: -4 },
  { x: 45, y: -6 },
];

function aboveTroughScore(abovePct) {
  if (abovePct == null || !isFinite(abovePct)) return { score: 0, label: null };
  if (abovePct < 0) {
    /* 現價低於底部：資料異常（底部應該是近期最低），不給分也不扣 */
    return { score: 0, label: '價格異常' };
  }

  /*
   * 標籤沿用原本的硬門檻，因為 badge 是給人讀的、需要明確語意。
   * 分數則走插值，讓排序有解析度。
   */
  var label = null;
  if (abovePct > 30) label = '追高風險';
  else if (abovePct > 20) label = '已拉開';

  var score = interp(ABOVE_ANCHORS, abovePct);
  /* 錨點首尾已夾住值域，這裡只是防浮點誤差超出 [-6, 14] */
  if (score < -6) score = -6;
  if (score > 14) score = 14;

  return { score: score, label: label };
}

/** 取樣本區間的最高、最低（給振盪幅度用） */
function rangePct(bars) {
  var hi = -Infinity;
  var lo = Infinity;
  for (var i = 0; i < bars.length; i++) {
    var b = bars[i];
    if (!b) continue;
    if (isFinite(b.h) && b.h > hi) hi = b.h;
    if (isFinite(b.l) && b.l < lo) lo = b.l;
  }
  if (!isFinite(hi) || !isFinite(lo) || lo <= 0) return null;
  return (hi - lo) / lo;
}

/** 簡單移動平均（取最後一根的 MA） */
function smaAt(closes, period, atIdx) {
  if (atIdx < period - 1) return null;
  var sum = 0;
  for (var i = atIdx - period + 1; i <= atIdx; i++) {
    var v = closes[i];
    if (v == null || !isFinite(v)) return null;
    sum += v;
  }
  return sum / period;
}

/**
 * 趨勢階梯：價格 > MA50，MA50 > MA150，MA150 斜率為正。
 *
 * ── 為什麼這個條件能把 79% 篩到 31% ────────────────────────
 * 因為它同時排除了三種「見底但不該買」的情況：
 *   ① 空頭趨勢中的反彈（MA50 在 MA150 之下）
 *   ② 均線仍在下彎（斜率為負）
 *   ③ 價格已跌破短均（趨勢正在轉弱）
 *
 * 這三種都是「看起來見底，其實是下跌中繼」的典型。
 * 實測證明它有效，而且它排除的理由是**結構性的**，
 * 不是靠調參數硬湊出來的。
 */
function trendLadder(bars, cfg) {
  var C = cfg || TQS_DEFAULTS;
  var n = bars.length;
  var last = n - 1;

  var closes = [];
  for (var i = 0; i < n; i++) {
    var b = bars[i];
    closes.push(b && isFinite(b.c) ? b.c : null);
  }

  var px = closes[last];
  var maFast = smaAt(closes, C.trendFast, last);
  var maSlow = smaAt(closes, C.trendSlow, last);
  var maSlowPrev = smaAt(closes, C.trendSlow, last - C.trendSlopeLookback);

  var checks = {
    /* 資料不足時一律 false——缺資料不代表通過 */
    enoughData: maFast != null && maSlow != null && maSlowPrev != null,
    priceAboveFast: px != null && maFast != null && px > maFast,
    fastAboveSlow: maFast != null && maSlow != null && maFast > maSlow,
    slowRising: maSlow != null && maSlowPrev != null && maSlow > maSlowPrev,
  };

  var pass = checks.enoughData && checks.priceAboveFast
    && checks.fastAboveSlow && checks.slowRising;

  return {
    pass: pass,
    checks: checks,
    price: px,
    maFast: maFast,
    maSlow: maSlow,
    maSlowSlopePct: (maSlow != null && maSlowPrev != null && maSlowPrev > 0)
      ? +(((maSlow / maSlowPrev) - 1) * 100).toFixed(2) : null,
  };
}

/**
 * 波動收斂：近 10 根振幅 / 近 40 根振幅 < 0.6。
 *
 * ── 為什麼用「振幅比」而不是「波動率」 ──────────────────────
 * 振幅（高低差 / 低點）是**無量綱**的：不管股價是 5 元還是 5000 元，
 * 同一個百分比代表同樣的收斂程度。ATR 或標準差有同樣性質，
 * 但振幅更直觀——它直接對應「這一段走了多寬」。
 *
 * 而且振幅比不需要暖機期（20 根 ATR 要 20 根資料），
 * 在只有 40 根窗口時更可靠。
 */
function contraction(bars, cfg) {
  var C = cfg || TQS_DEFAULTS;
  var n = bars.length;
  if (n < C.contractionBase) {
    return { pass: false, reason: '資料不足（需 ' + C.contractionBase + ' 根，實得 ' + n + '）' };
  }

  var recent = bars.slice(n - C.contractionRecent);
  var base = bars.slice(n - C.contractionBase);

  var rRecent = rangePct(recent);
  var rBase = rangePct(base);

  if (rRecent == null || rBase == null || rBase <= 0) {
    return { pass: false, reason: '振幅無法計算' };
  }

  var ratio = rRecent / rBase;

  return {
    pass: ratio < C.contractionRatio,
    ratio: +ratio.toFixed(2),
    recentPct: +(rRecent * 100).toFixed(1),
    basePct: +(rBase * 100).toFixed(1),
    reason: '',
  };
}

/**
 * 近期放量轉折紅 K 偵測。
 *
 * ── 為什麼看「近 N 根任一」而不是「見底當天」 ───────────────
 * 實測結論：見底當天同時 RVOL≥2 且收紅，在 500 檔母體裡是 **0 檔**。
 *
 * 原因是時序：見底信號本身是「收盤確認」，而在確認那天，
 * 成交量通常還沒起來——資金是在確認後 1–3 天才進場。
 * 所以把窗口開到 3 根，才抓得到真實的資金動向。
 *
 * ── 回傳那一天的細節，而不只是布林 ──────────────────────────
 * 因為前端要顯示「RVOL 2.3x」，而不只是「有放量」。
 * 具體數字讓使用者能自己判斷這波量夠不夠。
 */
function rvolSpike(bars, cfg) {
  var C = cfg || TQS_DEFAULTS;
  var n = bars.length;
  if (n < 22) return { hit: false };

  var start = Math.max(20, n - C.rvolWindow);
  var best = { hit: false };

  for (var k = start; k < n; k++) {
    var bar = bars[k];
    if (!bar || !isFinite(bar.v) || bar.v <= 0) continue;

    /* 前 20 根均量（不含當根，避免自己稀釋自己） */
    var sum = 0;
    var cnt = 0;
    for (var j = k - 20; j < k; j++) {
      var pb = bars[j];
      if (pb && isFinite(pb.v) && pb.v > 0) { sum += pb.v; cnt++; }
    }
    if (!cnt) continue;
    var avg = sum / cnt;
    if (!(avg > 0)) continue;

    var rvol = bar.v / avg;
    var range = bar.h - bar.l;
    var clv = range > 0 ? ((bar.c - bar.l) - (bar.h - bar.c)) / range : 0;
    /* 收紅用「相對前一根收盤」判定，而不是 c > o：
       跳空開低後翻紅的型態，c > o 可能成立但整體仍下跌。 */
    var prevClose = (k > 0 && bars[k - 1] && isFinite(bars[k - 1].c)) ? bars[k - 1].c : null;
    var isRed = prevClose != null ? bar.c > prevClose : bar.c > bar.o;

    if (rvol >= C.rvolMin && clv > C.clvMin && isRed) {
      /* 取窗口內 RVOL 最大的那天，而不是第一個命中的——
         使用者想知道的是「最強的那一波」。 */
      if (!best.hit || rvol > best.rvol) {
        best = {
          hit: true,
          rvol: +rvol.toFixed(2),
          clv: +clv.toFixed(2),
          date: isoDate(bar.t),
          barsAgo: n - 1 - k,
          close: bar.c,
        };
      }
    }
  }

  return best;
}

/**
 * 口袋支點（Pocket Pivot）—— 2026-12 新增，加分項，不是硬門檻。
 *
 * ── 定義 ────────────────────────────────────────────────
 * IBD 原始的定義：當日收紅，且成交量**大於過去 10 個交易日內所有
 * 下跌日的最大成交量**。意思是「今天上漲的量，比最近十天任何一次
 * 下跌的量都大」——買方第一次壓過賣方最兇的那一天。
 *
 * ── 為什麼是「比下跌日的量」而不是「比均量」 ──────────────
 * rvolSpike 用的是「對 20 日均量」。那個指標回答的是「今天比平常熱」，
 * 但盤整末期常常整段量都枯竭，均量很低，於是「比均量多 1.8 倍」
 * 仍然可能只是很小的量。
 *
 * 口袋支點回答的是完全不同的問題：「買盤有沒有超過賣壓的峰值」。
 * 它自帶一個內部基準（近期下跌日的量），所以不受整段量能水位影響。
 * 這也是為什麼它和 rvolSpike 並存而不是取代它——兩者量的東西不同。
 *
 * ── 門檻的選法 ──────────────────────────────────────────
 * 嚴格照原始定義是「大於所有下跌日」，那是硬性的。但實測發現
 * 完全相等的情況不少（橫盤時下跌日本來就沒量），所以用
 * `>=` 並要求至少有一根下跌日可比。沒有下跌日可比時回 hit:false，
 * 而不是回 true——「無從比較」不等於「通過」。這是本專案反覆
 * 強調的原則：不存在的檢查比檢查通過危險得多。
 *
 * @param {Array} bars 日線（至少需要 lookback + 2 根）
 * @param {object} cfg
 * @returns {{hit:boolean, ratio?:number, vol?:number, maxDownVol?:number, date?:string, barsAgo?:number}}
 */
function pocketPivot(bars, cfg) {
  var C = cfg || TQS_DEFAULTS;
  var n = bars.length;
  var need = C.ppLookback + 2;
  if (!Array.isArray(bars) || n < need) return { hit: false };

  var last = n - 1;
  var today = bars[last];
  if (!today || !isFinite(today.v) || today.v <= 0) return { hit: false };
  if (!isFinite(today.c) || !isFinite(today.o)) return { hit: false };

  /*
   * 收紅的判定：c > o（當日陽線）。
   *
   * 這裡刻意與 rvolSpike 不同 —— rvolSpike 用「c > 前一根 c」，
   * 因為它看的是「轉折」（跳空開低後翻紅仍是轉折）。
   * 口袋支點看的是「當天的買方力道」，IBD 原始定義就是 c > o。
   * 兩者語意不同，不要為了「一致性」而統一，那會讓其中一個失去意義。
   */
  if (!(today.c > today.o)) return { hit: false };

  /* 掃過去 lookback 根，找出所有下跌日的最大量 */
  var maxDownVol = null;
  var maxDownDate = null;
  for (var k = last - C.ppLookback; k < last; k++) {
    if (k < 1) continue;
    var bar = bars[k];
    var prev = bars[k - 1];
    if (!bar || !prev) continue;
    if (!isFinite(bar.v) || bar.v <= 0) continue;
    if (!isFinite(bar.c) || !isFinite(prev.c)) continue;
    /* 下跌日 = 收盤低於前一根收盤（不是 c < o，理由同 rvolSpike） */
    if (!(bar.c < prev.c)) continue;
    if (maxDownVol == null || bar.v > maxDownVol) {
      maxDownVol = bar.v;
      maxDownDate = isoDate(bar.t);
    }
  }

  /* 窗口內沒有任何下跌日 → 無從比較，不算命中 */
  if (maxDownVol == null) return { hit: false };

  if (!(today.v >= maxDownVol)) return { hit: false };

  return {
    hit: true,
    /* 今天的量是「近期最兇那根下跌日」的幾倍。1.0 = 剛好打平 */
    ratio: +(today.v / maxDownVol).toFixed(2),
    vol: today.v,
    maxDownVol: maxDownVol,
    maxDownDate: maxDownDate,
    date: isoDate(today.t),
    barsAgo: 0,
  };
}

/**
 * 分段線性插值。
 *
 * 為什麼需要它：級距（分群）能給人看，但**不能給排序用**。
 * 詳見 contractionScore 與 aboveTroughScore 的說明。
 */
function interp(anchors, x) {
  if (x == null || !isFinite(x)) return anchors[0].y;
  if (x <= anchors[0].x) return anchors[0].y;
  var last = anchors[anchors.length - 1];
  if (x >= last.x) return last.y;
  for (var i = 1; i < anchors.length; i++) {
    if (x <= anchors[i].x) {
      var a = anchors[i - 1];
      var b = anchors[i];
      var span = b.x - a.x;
      /* 兩個錨點重合時直接取後者，避免除以零 */
      if (span <= 0) return b.y;
      return a.y + (b.y - a.y) * ((x - a.x) / span);
    }
  }
  return last.y;
}

/**
 * 收斂品質分數（連續，0–18）。
 *
 * ── 為什麼需要這個：硬性條件把「好」和「非常好」壓成同一個布林 ──
 *
 * contraction() 只回傳 pass / fail（ratio < 0.6）。但在實測的 9 檔裡：
 *
 *   WEC   18.6% →  3.7%   收斂到 20%   ← 賣壓幾乎完全枯竭
 *   APD   17.9% →  8.0%   收斂到 45%   ← 只是「有收斂」
 *
 * 兩者在硬性條件眼中完全一樣，可是結構品質差很多。
 *
 * ── 級距只是「標籤」，分數必須連續 ─────────────────────────
 *
 * 第一版是五段離散級距（18 / 15 / 11 / 6 / 3）。級距本身是對的——
 * 它對應實測 9 檔的自然分群。但**只用級距當分數**會出問題：
 * 實跑 80 檔後發現 AOS（收斂 32%）與 AWK（收斂 26%）同為 87 分，
 * APD（45%）與 BIIB（43%）同為 81 分。
 *
 * 26% 和 32% 不是同一件事——一個是賣壓接近枯竭，另一個只是「有收斂」。
 * 但落在同一個級距（≤35%）就拿到一模一樣的分數。
 *
 * 所以現在的做法是：**用錨點做分段線性插值**。
 * 錨點沿用原本的級距邊界（它們是有實測依據的），但級距之間不再跳階，
 * 而是依 ratio 連續給分。level 標籤仍然按原本的門檻判斷，
 * 所以「極度收斂 / 高度收斂 / …」的語意完全保留。
 *
 * 錨點：        ratio   分數
 *                0.00 → 18      （不可能更好）
 *                0.25 → 18      （≤25% 都給滿分）
 *                0.35 → 15
 *                0.45 → 11
 *                0.55 →  6
 *                0.60 →  3      （勉強通過硬性門檻）
 *                0.75 →  0      （未收斂）
 */
var CT_ANCHORS = [
  { x: 0.00, y: 18 },
  { x: 0.25, y: 18 },
  { x: 0.35, y: 15 },
  { x: 0.45, y: 11 },
  { x: 0.55, y: 6 },
  { x: 0.60, y: 3 },
  { x: 0.75, y: 0 },
];

function contractionScore(ct, cfg) {
  var C = cfg || TQS_DEFAULTS;
  if (!ct || ct.ratio == null) return { score: 0, level: 'unknown' };
  var r = ct.ratio;

  /*
   * level 標籤：按原本的門檻判斷，不插值。
   * 這是給人看的「這一檔屬於哪一級」，四捨五入到級距才有語意。
   */
  var level;
  if (r <= 0.25) level = 'extreme';
  else if (r <= 0.35) level = 'high';
  else if (r <= 0.45) level = 'medium';
  else if (r <= 0.55) level = 'low';
  else if (r < C.contractionRatio) level = 'marginal';
  else level = 'fail';

  var score = (level === 'fail') ? 0 : interp(CT_ANCHORS, r);

  return { score: score, level: level };
}

/** 時間戳轉 ISO 日期（與 trough-core 同格式） */
function isoDate(t) {
  if (t == null) return null;
  var d = new Date(t);
  if (isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

/**
 * 主入口：評估一檔股票的見底品質。
 *
 * @param {Array}  bars  日線 OHLCV（與圖表同一份，通常 250 根）
 * @param {object} trough  見底信號物件（trough-core 的 troughs[i]）
 * @param {object} [cfg]   參數覆寫
 * @returns {object}
 */
function evaluate(bars, trough, cfg) {
  var C = {};
  var k;
  for (k in TQS_DEFAULTS) {
    if (Object.prototype.hasOwnProperty.call(TQS_DEFAULTS, k)) C[k] = TQS_DEFAULTS[k];
  }
  if (cfg) {
    for (k in cfg) if (Object.prototype.hasOwnProperty.call(cfg, k)) C[k] = cfg[k];
  }

  var miss = { qualified: false, score: null, reason: '', badges: [] };

  if (!Array.isArray(bars) || bars.length < C.contractionBase) {
    miss.reason = '日線不足 ' + C.contractionBase + ' 根';
    return miss;
  }
  if (!trough || !trough.stage) {
    miss.reason = '無見底信號';
    return miss;
  }

  var n = bars.length;
  var lastIdx = n - 1;
  var price = bars[lastIdx] && bars[lastIdx].c;

  /*
   * ── 距確認日的根數 ────────────────────────────────────────
   * 用 trough.idx（確認日），不是 troughIdx（真底日）。
   * 與 signal-bundle 的理由完全一致：資訊新鮮度從確認日起算。
   * 若用真底日，一個三週前確認的信號會被算成「一個月前的舊聞」。
   */
  var barsSince = (trough.idx != null) ? (lastIdx - trough.idx) : null;

  /* ---- 硬性條件 1：新鮮度 ---- */
  if (barsSince == null || barsSince > C.staleBars) {
    miss.reason = barsSince == null ? '缺確認日' : '見底已 ' + barsSince + ' 根（>' + C.staleBars + '）';
    return miss;
  }

  /* ---- 硬性條件 2：趨勢階梯 ---- */
  var tl = trendLadder(bars, C);
  if (!tl.pass) {
    var why = [];
    if (!tl.checks.enoughData) why.push('均線資料不足');
    else {
      if (!tl.checks.priceAboveFast) why.push('價格低於 MA' + C.trendFast);
      if (!tl.checks.fastAboveSlow) why.push('MA' + C.trendFast + ' 低於 MA' + C.trendSlow);
      if (!tl.checks.slowRising) why.push('MA' + C.trendSlow + ' 未上升');
    }
    miss.reason = '趨勢階梯未過：' + why.join('、');
    miss.trend = tl;
    return miss;
  }

  /* ---- 硬性條件 3：波動收斂 ---- */
  var ct = contraction(bars, C);
  if (!ct.pass) {
    miss.reason = ct.reason || ('波動未收斂（近 ' + C.contractionRecent + ' 根振幅 '
      + ct.recentPct + '% / 近 ' + C.contractionBase + ' 根 ' + ct.basePct + '% = '
      + ct.ratio + '，需 < ' + C.contractionRatio + '）');
    miss.contraction = ct;
    miss.trend = tl;
    return miss;
  }

  /* ============ 通過硬性條件，開始計分 ============ */
  var stage = String(trough.stage);
  var base = STAGE_BASE_SCORE[stage] != null ? STAGE_BASE_SCORE[stage] : 55;
  var badges = [];

  /* 型態標籤：破底翻單獨標，因為它是 Cheat Entry 的關鍵型態 */
  if (stage === 'FAILED_BD') badges.push({ key: 'spring', label: '破底翻' });

  /* ---- 加分 1：時效 ---- */
  var fBonus = freshnessBonus(barsSince);

  /* ---- 加分 2：距底部安全邊際 ---- */
  var above = null;
  if (trough.troughPrice != null && isFinite(trough.troughPrice) && trough.troughPrice > 0 && isFinite(price)) {
    above = +(((price / trough.troughPrice) - 1) * 100).toFixed(1);
  }
  var at = aboveTroughScore(above);
  if (at.label) badges.push({ key: 'extended', label: at.label });

  /* ---- 加分 3：近期放量轉折（額外加分，見總分那一段的說明）---- */
  var rv = rvolSpike(bars, C);
  if (rv.hit) badges.push({ key: 'rvol', label: '放量表態' });

  /*
   * ---- 加分 3b：口袋支點（2026-12 新增）----
   *
   * 與 rvol 是兩個不同的問題，不是兩個版本的同一件事：
   *   rvol      → 今天的量比「平常」大多少（對 20 日均量）
   *   pocketPivot → 今天的量有沒有超過「近期賣壓的峰值」
   * 盤整末期均量很低時，rvol 可能輕鬆達標卻只是很小的量；
   * 反之量能水位高時，一支真正的口袋支點可能 rvol 只勉強及格。
   * 所以兩者都算、都給分，而不是二選一。
   */
  var pp = pocketPivot(bars, C);
  if (pp.hit) badges.push({ key: 'pocket_pivot', label: '口袋支點' });

  /* ---- 加分 4：收斂品質（連續級距，見收斂分數的說明）---- */
  var cn = contractionScore(ct, C);

  /*
   * ---- 總分：加權平均，不是逐項相加 ----
   *
   * ── 為什麼放棄「基礎分 + 加分」的算法 ──────────────────────
   *
   * 第一版是相加：型態 78 + 時效 12 + 距底 14 + 收斂 18 = 122。
   * 結果是 APD / BIIB / WEC 三檔全部撞在 100 分上限，三檔同分。
   * 我當時的修法是「補一個收斂維度把同分打開」——但那只讓**更多**
   * 標的撞頂（連原本 88 分的 CTSH 都變成 99）。
   *
   * 真正的原因是量綱錯了，不是維度不夠：
   *   上限拉得再高，只要所有項目都取區間最大值，還是會撞。
   *   而「基礎分 78 起跳」意味著一檔只是「勉強合格」的標的
   *   也會拿到 78+ 的分數——這讓 60 分和 90 分失去語意差別。
   *
   * 改成加權平均後，每個項目都是 0–100 的量綱，總分自然落在
   * 同一區間，不需要 clamp，也不會因為「項目變多」而整體膨脹。
   *
   * ── 權重的理由 ────────────────────────────────────────────
   *   型態 35%  —— 最重要。破底翻／結構修復與「只是超賣」的
   *                進場價值差距最大，這是最該被反映的維度。
   *   收斂 30%  —— 次重要。賣壓是否枯竭，直接決定進場後會不會
   *                再破底。這是 VCP 理論的核心，也是實測裡
   *                區分度最高的一項（20% vs 45%）。
   *   時效 20%  —— 位置好不好。太早（還沒站穩）與太晚（追高）
   *                都要扣分，中間才是黃金區間。
   *   距底 15%  —— 風報比代理。重要但可被其他維度補償：
   *                一檔已拉開 25% 的結構修復股，仍可能是好標的，
   *                只是要接受較差的風報比。
   *
   * 放量是**額外加分**而不是權重項，因為它的可用率太低
   * （實測 42 檔樣本裡 0 檔命中）。把它放進權重分母會讓
   * 所有標的都被同一個缺口壓低分數，等於沒區分度。
   */
  var W = C.weights;
  var scoreParts = {
    stage: base,
    contraction: (cn.score / C.contractionMaxScore) * 100,
    freshness: (fBonus / C.freshnessMaxBonus) * 100,
    /*
     * 距底分的正規化：(score - min) / (max - min)。
     *
     * ⚠ 這裡原本寫成 `(at.score + C.aboveMinBonus) / (C.aboveMaxBonus + C.aboveMinBonus)`,
     *   也就是 `(score - 6) / (14 - 6) = (score - 6) / 8`。
     *
     *   兩個地方同時錯：
     *     ① 平移量錯號。min 是 -6，平移應該是 +6 而不是 -6。
     *     ② 分母算錯。max - min 是 20，不是 14 + (-6) = 8。
     *
     *   後果不是「分數偏低」而是「整個維度被壓成懸崖」：
     *   實跑時 AIZ 高於底 12.6% 拿到 ab=25，AOS 高於底 9.2% 拿到 ab=100。
     *   9.2% 與 12.6% 都落在「理想區間」，本來應該幾乎同分
     *   （14 vs 11 左右的原始分），卻因為錯誤的分母被拉開成 4 倍差距。
     *   而 >12% 的標的幾乎一律歸零，等於「距底」這一項實際只判了
     *   「有沒有落在 ≤12% 的窄門」，完全失去風報比代理的作用。
     *
     *   這種錯不會拋錯、不會回 null、分數看起來也像個正常分數，
     *   只有把 breakdown 印出來對照原始欄位才看得出來。所以有測試釘住它。
     */
    above: clamp01((at.score - C.aboveMinBonus) / (C.aboveMaxBonus - C.aboveMinBonus)) * 100,
  };

  var weighted =
      scoreParts.stage * W.stage
    + scoreParts.contraction * W.contraction
    + scoreParts.freshness * W.freshness
    + scoreParts.above * W.above;

  /*
   * 放量額外加分：直接加在最終分數上，上限 8 分。
   * 8 分足以把一檔「結構好但沒量」的標的推到「結構好又有量」之上，
   * 但不足以讓一檔結構普通的標的靠爆量衝到第一。
   */
  var rvExtra = rv.hit ? Math.min(8, 4 + Math.round((rv.rvol - C.rvolMin) * 3)) : 0;

  /*
   * 口袋支點的額外加分：命中即給固定的 ppMaxBonus（6 分）。
   *
   * 為什麼不像 rvol 那樣做連續級距（4 + (rvol - 門檻) × 3）：
   *   · pp 的比值在實務上分布很窄（多數命中落在 1.0–1.4），
   *     用連續刻度會讓 1.0 與 1.3 差 0 到 1 分，看起來有意義其實是雜訊。
   *   · 「有沒有超過近期賣壓峰值」本質上是布林判斷，不是程度問題。
   * 所以固定給分，讓它只影響「有沒有」而不是「多強」。
   */
  var ppExtra = pp.hit ? C.ppMaxBonus : 0;

  var raw = weighted + rvExtra + ppExtra;
  /*
   * ── 為什麼分數保留一位小數，而不是四捨五入成整數 ────────────
   *
   * 實跑 80 檔、18 檔通過時，分數落在 42–87。表面看區間夠寬，
   * 但實際平均間距只有 2.5 分。四捨五入到整數後：
   *
   *   18 檔只有 12 個不同分數，最高分那一群 5 檔全部是 81 分。
   *
   * 而這 5 檔的原始加權分其實是 80.6 / 81.0 / 80.6 / 80.6 / 81.0——
   * 差別藏在被丟掉的小數裡。使用者看到「五檔並列 81 分」，
   * 會以為它們一樣好；實際上收斂比 21% 和 45% 差了一倍。
   *
   * 保留一位小數不會讓排序變「更準」，它讓**同分這件事誠實**：
   * 真的同分才是同分。而且 0.1 的刻度在這個量級足夠，
   * 不會製造出「82.3 比 82.1 好」這種過度解讀的假精度——
   * 若要更保守，應該調整權重而不是調整刻度。
   *
   * score 與 scoreExact 兩個都回傳：前者給顯示（一位小數），
   * 後者給需要做精確比較的地方（例如未來的回測除重）。
   */
  var scoreExact = Math.max(0, Math.min(100, raw));
  var score = Math.round(scoreExact * 10) / 10;

  /* ---- 風報比提示（停損設在底部下方 1%）---- */
  var stopLoss = null;
  var stopPct = null;
  if (trough.troughPrice != null && isFinite(trough.troughPrice) && isFinite(price)) {
    stopLoss = +(trough.troughPrice * 0.99).toFixed(2);
    stopPct = +(((price / stopLoss) - 1) * 100).toFixed(1);
  }

  return {
    qualified: true,
    reason: '',
    score: score,
    /* 未取整的原始分數。score 是它四捨五入到一位小數的結果。
       需要「兩檔到底有沒有一樣」時看這個，不要看 score。 */
    scoreExact: +scoreExact.toFixed(4),
    /*
     * 分數是否貼頂。貼頂時使用者該知道「這幾檔在分數上無法再區分」，
     * 而不是以為第一名真的比第二名好。這是誠實性問題：
     * 一個 100 分與另一個 100 分，實際上是同一級，不是「並列第一」。
     */
    scoreCapped: raw > 100,
    stage: stage,
    stageLabel: trough.stageLabel || stage,
    barsSinceTrough: barsSince,
    troughDate: trough.date || null,
    troughPrice: trough.troughPrice != null ? +Number(trough.troughPrice).toFixed(3) : null,
    price: price != null ? +Number(price).toFixed(3) : null,
    aboveTroughPct: above,
    stopLoss: stopLoss,
    stopLossPct: stopPct,
    contraction: {
      recentPct: ct.recentPct,
      basePct: ct.basePct,
      ratio: ct.ratio,
      /* 收斂到基準的百分比：越小越好。20% = 振幅只剩原本的五分之一 */
      shrinkPct: +(ct.ratio * 100).toFixed(0),
    },
    trend: {
      maFast: tl.maFast != null ? +tl.maFast.toFixed(2) : null,
      maSlow: tl.maSlow != null ? +tl.maSlow.toFixed(2) : null,
      maSlowSlopePct: tl.maSlowSlopePct,
    },
    rvol: rv.hit ? rv : null,
    pocketPivot: pp.hit ? pp : null,
    badges: badges,
    /* 分數的組成明細：讓「為什麼這檔 88 分那檔 71 分」可被追問。
       這裡給的是**正規化後的分項得分（0–100）**，不是原始加減分，
       因為使用者要比較的是「哪一維拖低了它」，而不是加減法過程。 */
    breakdown: {
      stage: Math.round(scoreParts.stage),
      contraction: Math.round(scoreParts.contraction),
      freshness: Math.round(scoreParts.freshness),
      above: Math.round(scoreParts.above),
      rvolExtra: rvExtra,
      ppExtra: ppExtra,
      weighted: +weighted.toFixed(1),
    },
  };
}

/* ==================== 匯出 ==================== */

var TROUGH_QUALITY = {
  TQS_DEFAULTS: TQS_DEFAULTS,
  STAGE_BASE_SCORE: STAGE_BASE_SCORE,
  evaluate: evaluate,
  trendLadder: trendLadder,
  contraction: contraction,
  contractionScore: contractionScore,
  rvolSpike: rvolSpike,
  pocketPivot: pocketPivot,
  freshnessBonus: freshnessBonus,
  aboveTroughScore: aboveTroughScore,
};

if (typeof module !== 'undefined' && module.exports) module.exports = TROUGH_QUALITY;
if (typeof window !== 'undefined') window.TroughQuality = TROUGH_QUALITY;
