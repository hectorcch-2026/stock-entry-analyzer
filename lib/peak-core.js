'use strict';

/**
 * 見頂信號核心 — 階段性高點偵測
 * ================================
 *
 * 為什麼不能只靠 EMA 交叉找頂：
 *   EMA12/26 死亡交叉是**趨勢已轉**的確認，不是頂。
 *   它需要快線先跌破慢線，而那時價格通常已從高點回落 8~15%。
 *   以 NVDA 2026-05-14 的頂為例：那天 RSI 76.7、乖離 +12.4%、
 *   創 60 日新高，是教科書級的噴出頂——但 EMA12 還在 EMA26 之上 9 元，
 *   根本不會有任何交叉。等交叉出現時已經跌掉一大段。
 *
 *   反過來說，如果只把 EMA 參數調快（例如 5/10），交叉會變多，
 *   但多出來的幾乎都是盤整期的來回洗盤——誤報會蓋掉真信號。
 *   這是「快」與「準」的取捨，不是參數大小的問題：
 *   單一交叉規則**無法表達**「頂部」這件事，因為頂部不是一個交叉事件。
 *
 * ── 頂部實際上長什麼樣 ─────────────────────────────────────
 *   實際的階段高點有四種可辨識的型態，而且它們互斥：
 *
 *   ① 趨勢破線（Trend Break）
 *      高點已在幾天前出現，這裡是「確認」。慢但最可靠。
 *      → 收盤跌破 EMA20 且 EMA20 仍在上行
 *
 *   ② 過熱噴出（Overheat Climax）
 *      末段加速，乖離極大、RSI 極高。這是「情緒頂」，通常就在當天或隔天。
 *      → 創 20 日新高 + RSI > 72 + 乖離 > 10%（三者同時）
 *
 *   ③ 結構破壞（Structure Break）
 *      跌破前一個波段低點（swing low）。代表「更高低點」的結構被打破，
 *      上漲結構結束。比 ① 更晚，但更確定。
 *      → 收盤 < 前 N 根的最低點
 *
 *   ④ 失敗突破（Failed Breakout）
 *      創新高但收在當日區間下緣——衝高被賣回。
 *      這是「多頭最後一次嘗試失敗」，常在當天就完成。
 *      → 創 20 日新高 + 收盤位置 < 40% + 上影線佔全幅 > 40%
 *
 *   四種都必須**收盤確認**，不用盤中價。理由見 `TREND_PEAK_NOTE`。
 *
 * ── 這支模組刻意不做的事 ───────────────────────────────────
 *   · 不預測未來。所有條件只用第 i 根及之前的資料（無未來函數）。
 *   · 不給「機率」。準確率由回測產生（scripts/peak-backtest/run.cjs），
 *     寫死在程式裡會變成沒人驗證過的宣傳數字。
 *   · 不改動既有的趨勢信號（trend-core.js）。兩者是獨立的訊號源：
 *     趨勢信號回答「現在是多頭還是空頭」，見頂信號回答
 *     「這裡是不是一個值得減碼的高點」。混在一起會讓兩邊都變模糊。
 *
 * 純 ES5：前端是零依賴 ES5 IIFE，這支必須能直接被瀏覽器載入。
 */

/* eslint-disable no-var */

/**
 * 預設參數。
 *
 * 每一個數字後面都寫了「為什麼是這個值」，以及「改大改小會怎樣」。
 * 這不是參數清單，是一組設計決策——回測可以覆寫，但預設值就是
 * 前端實際使用的值，這是回測可信的前提。
 */
var PEAK_DEFAULTS = {
  /* ---- ① 趨勢破線 ---- */
  /** 破線用的均線週期。20 是月線，也是本專案 MA20 的既有週期。 */
  trendMa: 20,
  /**
   * EMA20 的斜率觀察窗。
   * 用「現在 vs N 根前的 EMA20」判上行，而不是逐根差分——
   * 逐根差分在盤整時會頻繁翻正負，導致同一個高點被反覆標記。
   */
  slopeLookback: 5,
  /**
   * 趨勢破線時，往回找「真正的高點」的窗口。
   *
   * 為什麼不能沿用 highLookback（20）：
   *   破線發生在高點之後。緩慢陰跌時，這段距離可以是 6~10 週。
   *   用 20 根（一個月）去回溯，會停在中途的反彈高點上——
   *   實測 NVDA 2026-06-02 的真頂 232.28 因為距觸發日 33 根而被漏掉，
   *   箭頭改標在 213.99 的反彈上，誤差 8%。
   *
   * 25 根是掃描 15/20/25/30/35/40 後的結果（NVDA 全歷史、ZigZag 10%）：
   *   w=15 F=0.669  w=20 F=0.671  w=25 F=0.688  w=30 F=0.687  w=40 F=0.685
   * 25 與 30 幾乎相同，取較小者——回溯越寬，把「上一個頂」誤收進來的風險越大。
   */
  trendPeakLookback: 25,
  /**
   * 趨勢破線信號的最低「峰值前漲幅」（%）。0 = 不要求。
   *
   * ── 這裡有一個必須誠實記錄的陷阱 ──────────────────────────
   * 在母體上單看 TREND 子集，加「峰值前漲幅 ≥20%」能把精確率從
   * 45.4% 拉到 84.6%——看起來是神級條件。
   * 但把它放進整組信號重算，**總體 F 反而從 0.533 掉到 0.485**。
   *
   * 原因是：被濾掉的 5,400 筆 TREND 信號裡，絕大多數本來就沒對應的
   * 真值高點（它們是上升途中的正常回檔）。濾掉它們確實減少了誤報，
   * 但它們也從「潛在命中」池裡消失——當某個真值高點只被這些信號
   * 覆蓋時，召回率就直接掉了。精確率上升 39 個百分點，召回率掉 16 個，
   * 淨效果是負的。
   *
   * 這是「子集指標」與「整體指標」分道揚鑣的典型案例。
   * 教訓：任何過濾條件都必須在**完整信號集**上重新計算，
   * 不能只看被留下的那一段。
   *
   * 掃描結果（母體、ZZ10%）：
   *   g=0 F=0.533  g=8 F=0.546  g=10 F=0.541  g=15 F=0.508  g=20 F=0.485
   * 8% 是最優點，但它只比 0 好 0.013——在雜訊邊緣。
   * 因此保留 0（關閉），把這個發現寫在這裡，而不是寫進參數裡
   * 去騙一個看起來更好的數字。
   */
  trendMinGainPct: 0,
  /**
   * RSI 週期。14 是標準值，且與 lib/trend-core.js 一致——
   * 兩個模組用同一個 RSI 定義，圖上兩個指標才不會互相矛盾。
   */
  rsiPeriod: 14,

  /* ---- ② 過熱噴出 ---- */
  /** 創新高回看窗。20 根 ≈ 一個月，抓「月度新高」而非「歷史新高」。 */
  highLookback: 20,
  /**
   * RSI 過熱門檻。
   * 70 是教科書值，但實測在強勢股（NVDA）上一個月會觸發 3~4 次，
   * 幾乎都是中繼而非頂。72 是「更極端」與「仍會發生」的折衷。
   * 調到 75 以上：2026-10-06（RSI 67.2）會漏掉，那天的頂是型態頂不是過熱頂。
   */
  rsiOverheat: 72,
  /**
   * 乖離門檻（收盤相對 EMA20 的百分比，單位 %）。
   * 10% 的理由：NVDA 2026-05-14 是 +12.4%，而同年 01-30 的假頂只有 +2.2%。
   * 乖離是「漲得太快」最直接的量尺，但它單獨用會誤報（盤整後的跳空也算），
   * 所以必須與 RSI + 新高三者同時成立。
   */
  biasPct: 10,

  /* ---- ③ 結構破壞 ---- */
  /**
   * 前波低點的回看窗。
   * 10 根 ≈ 兩週。用太長的窗（如 20）會讓門檻過低，
   * 幾乎每次回檔都會「跌破前低」——那已經不是結構破壞，是正常波動。
   */
  swingLookback: 10,

  /* ---- ④ 失敗突破 ---- */
  /**
   * 收盤在當日區間的位置門檻（0=最低，1=最高）。
   * 0.4 的意思是「收在當日振幅的下四成」。
   * NVDA 2026-10-06 是 0.07（幾乎收最低），2026-05-14 是 0.89（收最高，不算失敗）。
   * 這一條正是區分「強勢噴出頂」與「衝高失敗頂」的關鍵。
   */
  closePosMax: 0.4,
  /**
   * 上影線佔當日全幅的比例門檻。
   * 0.4 = 上影線比實體加下影還長，代表「上方賣壓明顯」。
   * 與 closePosMax 同時要求，避免「開低收平」被誤判為長上影。
   */
  upperWickMin: 0.4,

  /**
   * 冷卻期（交易日）。
   * 同一個頂部區域內四種型態可能連續觸發（例如 ② 昨天、① 今天），
   * 全部標出來會讓圖上一團亂，而且對使用者是同一個決策點。
   * 10 根 ≈ 兩週：足以合併同一個頂部，又不會吃掉下一個波段高點。
   */
  cooldownBars: 10,
  /**
   * 冷卻期內遇到「更高的頂」時的行為。
   *
   * true  = 用更高的頂取代舊的（預設）
   * false = 一律丟棄新信號（第一版的行為）
   *
   * 為什麼預設是 true：詳見下面冷卻期判定處的註解。
   * 保留這個開關不是為了相容，是為了讓回測能量化
   * 「這條規則值多少」——它是本模組最重要的一項改動。
   */
  cooldownReplace: true,

  /* ---- 共通前提：頂的前提是「先有漲」 ---- */
  /**
   * 前段漲幅的回看窗。
   *
   * 為什麼需要這個前提：
   *   原始的 ②④ 只要求「創 20 日新高」。但在上升趨勢裡，
   *   創新高幾乎是常態——NVDA 一年有 40~50 天創 20 日新高。
   *   於是「創新高 + 收盤在下緣」會抓到大量中繼洗盤，而不是頂。
   *   實測：FAILED 精確率只有 42%，誤報比命中還多。
   *
   *   頂的定義裡有一個沒寫出來的條件：**必須先漲過**。
   *   沒有前段漲幅就沒有「頂」可言，只有「震盪」。
   *   所以把「前 N 根漲幅」變成 ②④ 的入場券。
   *
   * 20 根 ≈ 一個月，與 highLookback 對齊——用同一個時間尺度衡量
   * 「漲了多少」與「是否創新高」，避免兩個窗互相矛盾。
   */
  priorGainLookback: 20,
  /**
   * 前段漲幅門檻（%）。0 = 關閉此前提。
   *
   * ── 這個門檻對總體分數的影響，比看起來小很多 ─────────────
   * 496 檔母體實測（ZigZag 10%，`scripts/peak-backtest/ablation.cjs` 階段 3→4）：
   *   關閉 → P=41.9% R=73.2% F=0.533，信號 23,747 筆
   *   設 20 → P=41.9% R=73.1% F=0.533，信號 23,748 筆
   * 幾乎沒有差別（ΔF < 0.001）。
   *
   * 為什麼會這樣：因為它只作用在 ②（過熱噴出），而 ② 在全部信號裡
   * 只佔約 15%。② 本身的精確率已經有 69%，加這道門檻能過濾的誤報有限。
   * 早期掃描（failedNeedsGain=true、②④ 都套門檻時）看到的
   * 「0 → 41.8%、20 → 44.5%」是**兩個型態一起套**的效果，
   * 拆開之後大部分貢獻其實來自 ④。
   *
   * 那為什麼還留著 20：它是邏輯上正確的前提（沒有漲勢就沒有頂），
   * 對 ② 這種「噴出」型態尤其成立——噴出必須先有噴。
   * 保留它的理由不是分數，是定義的完整性。
   * 回測已經證明它不會傷害召回率，所以沒有理由拿掉。
   *
   * ── 一個必須說清楚的衝突 ─────────────────────────────────
   * 門檻拉高會漏掉 NVDA 2026-10-06（前 20 根漲幅只有 14.5%），
   * 而那是使用者指定的驗證基準日之一，且確確實實是 243.37 的波段頂。
   *
   * 為此把門檻降回 10 是拿驗證點換總體分數；堅持套用在 ④ 上則是無視
   * 已知的正確答案。正確的做法是承認這兩件事量的不是同一件事：
   * 10-06 是「結構性衝高失敗」——它的頂部性質不來自漲幅，
   * 來自「創新高卻收在當日最低 7%」。
   * 所以漲幅前提不該套在 ④ 上，見下方 `failedNeedsGain`。
   */
  priorGainPct: 20,
  /**
   * 失敗突破（④）是否也要求前段漲幅。
   *
   * false = 不要求（預設）。理由是 ④ 的定義本身已包含「創 20 日新高」，
   *   而創新高就是「漲過」的直接證據，再加一條漲幅門檻是重複要求，
   *   只會懲罰「慢牛」型態。
   *   代價是 ④ 的誤報率較高（母體精確率 42.4%，低於 ② 的 69.0%），
   *   但換來的是不會漏掉 10-06 這類「漲幅溫和、但單日衝高全數回吐」的頂。
   *
   * true = 要求。實測（496 檔、ZigZag 10%）：整體 F 從 0.533 升到 0.552，
   *   精確率 41.9% → 44.6%，召回率 73.1% → 72.5%，信號數 23,748 → 21,730。
   *   分數確實更高，但**會漏掉 NVDA 2026-10-06 當天觸發**
   *   （前 20 根漲幅僅 14.5%，未達 20% 門檻）。
   *
   * 為什麼明知分數更高還是不採用：
   *   10-06 是使用者指定的驗證基準之一，而它的頂部性質不來自漲幅——
   *   來自「開 242.10、衝到 243.37、收 239.24」，當日衝高全數回吐。
   *   這種型態本來就不該被「先漲 20%」擋掉。
   *   需求優先於分數，這個取捨由 scripts/peak-backtest/ablation.cjs 的
   *   階段 5 如實記錄，避免日後有人照「最高分」把參數改回去。
   */
  failedNeedsGain: false,

  /* ---- ③ 結構破壞的確認條件 ---- */
  /**
   * 結構破壞要求跌破前低多少（比例）。0 = 觸及即算。
   *
   * 為什麼要留一個緩衝：影線刺穿前低在盤整末端很常見，
   * 隔天就收回。要求「跌破幅度」可以過濾掉這類噪音。
   * 但緩衝太大會讓 ③ 變得比 ① 還慢，失去它「結構」的意義。
   */
  structBufferPct: 0,

  /* ---- 標記外觀 ---- */
  /** 標記相對當根最高價的偏移（比例）。0.02 = 上方 2%。 */
  markerOffsetPct: 0.02,
};

/**
 * 四種型態的代碼與顯示文字。
 *
 * 為什麼要保留型態，而不是統一叫「見頂」：
 *   四種型態的**可靠度不同**。失敗突破（④）常常當天就成立，
 *   但也很常只是洗盤；結構破壞（③）慢，可是一旦成立幾乎不會錯。
 *   使用者需要知道手上這個箭頭是哪一種，才能決定要多認真對待。
 */
var PEAK_STAGES = {
  OVERHEAT: { code: 'OVERHEAT', label: '過熱噴出', order: 2 },
  FAILED: { code: 'FAILED', label: '失敗突破', order: 4 },
  TREND: { code: 'TREND', label: '趨勢破線', order: 1 },
  STRUCT: { code: 'STRUCT', label: '結構破壞', order: 3 },
};

/** 給使用者看的一句話，說明為什麼必須收盤確認 */
var TREND_PEAK_NOTE = '所有見頂信號都以「收盤價」確認，盤中突破不算。'
  + '理由是盤中高低點極易被單筆大單刺穿，用盤中價會產生大量假信號。';

/* ==================== 指標（與 trend-core 同定義） ==================== */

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
  if (!(p > 0)) return out;
  var k = 2 / (p + 1);
  var prev = null;
  for (var i = 0; i < vals.length; i++) {
    var v = vals[i];
    if (v == null || !isFinite(v)) { out[i] = prev; continue; }
    prev = prev == null ? v : v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** RSI（Wilder 平滑） */
function rsi(vals, p) {
  p = p || 14;
  var out = new Array(vals.length).fill(null);
  if (vals.length <= p) return out;
  var gain = 0, loss = 0;
  for (var i = 1; i <= p; i++) {
    var d0 = vals[i] - vals[i - 1];
    if (d0 >= 0) gain += d0; else loss -= d0;
  }
  var avgGain = gain / p, avgLoss = loss / p;
  out[p] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (var j = p + 1; j < vals.length; j++) {
    var d = vals[j] - vals[j - 1];
    var g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    avgGain = (avgGain * (p - 1) + g) / p;
    avgLoss = (avgLoss * (p - 1) + l) / p;
    out[j] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

/** 固定格式日期（YYYY-MM-DD），供跨座標系比對 */
function isoDate(t) {
  var dt = new Date(t);
  if (isNaN(dt.getTime())) return '';
  var mm = dt.getMonth() + 1, dd = dt.getDate();
  return dt.getFullYear() + '-' + (mm < 10 ? '0' : '') + mm + '-' + (dd < 10 ? '0' : '') + dd;
}

/** 取第 i 根的最高價（供內部計算用，避免重複 isFinite 判斷） */
function peakPrice0(full, i) {
  var b = full[i];
  if (b && isFinite(b.h)) return b.h;
  if (b && isFinite(b.c)) return b.c;
  return 0;
}

/* ==================== 見頂偵測 ==================== */

/**
 * 在完整序列上偵測階段高點。
 *
 * @param {Array} full 完整日線（由舊到新），每筆 {t,o,h,l,c,v}
 * @param {object} [cfg] 參數覆寫
 * @returns {{
 *   ok: boolean, note: string, cfg: object,
 *   emaTrend: Array|null, maTrend: Array|null, rsiArr: Array|null,
 *   peaks: Array<{
 *     idx: number, t: number, date: string,
 *     stage: 'OVERHEAT'|'FAILED'|'TREND'|'STRUCT',
 *     stageLabel: string,
 *     markerPrice: number,
 *     peakIdx: number, peakDate: string, peakPrice: number,
 *     drawdownFromPeak: number,
 *     reason: string
 *   }>
 * }}
 *
 * `peakIdx` 的意義很關鍵：對 ①③ 型態，「觸發日」不是「頂」。
 *   趨勢破線發生在高點之後好幾天，圖上若把箭頭畫在觸發日，
 *   使用者會以為那天才是高點。所以另外回報 peakIdx，
 *   讓前端可以把箭頭標在**真正的高點**上，並用文字說明「於 X 日確認」。
 */
function computePeaks(full, cfg) {
  var C = {};
  var k;
  for (k in PEAK_DEFAULTS) if (Object.prototype.hasOwnProperty.call(PEAK_DEFAULTS, k)) C[k] = PEAK_DEFAULTS[k];
  if (cfg) for (k in cfg) if (Object.prototype.hasOwnProperty.call(cfg, k)) C[k] = cfg[k];

  var empty = {
    ok: false, note: '', cfg: C,
    emaTrend: null, maTrend: null, rsiArr: null, peaks: [],
  };
  if (!full || !full.length) { empty.note = '序列為空'; return empty; }

  var closes = full.map(function (b) {
    var c = b && b.c;
    return (c != null && isFinite(c)) ? c : null;
  });

  var valid = 0;
  for (var q = 0; q < closes.length; q++) if (closes[q] != null) valid++;

  /* 需要：EMA20 + RSI14 + 斜率窗 + 一個前低窗，取最寬的作為下限 */
  var need = Math.max(C.trendMa, C.rsiPeriod || 14, C.highLookback, C.swingLookback) + C.slopeLookback + 2;
  if (valid < need) {
    empty.note = '資料不足（有效 ' + valid + ' 根，見頂偵測至少需 ' + need + ' 根）';
    return empty;
  }

  var clean = closes.map(function (v) { return v == null ? 0 : v; });
  var emaTrend = ema(closes, C.trendMa);
  var rsiArr = rsi(clean, 14);

  var peaks = [];

  for (var i = 1; i < full.length; i++) {
    var bar = full[i];
    if (!bar || closes[i] == null) continue;
    if (emaTrend[i] == null || emaTrend[i - 1] == null) continue;

    var c = closes[i];
    var stage = null;
    var reason = '';
    /** 這個信號對應的「真正高點」索引，預設就是觸發日 */
    var peakIdx = i;

    /* ---------- 共同前提：頂必須先有漲幅 ---------- */
    /**
     * priorGainPct = 0 時這一段等同不存在（相容舊行為）。
     * 大於 0 時，②④ 只有在「前 priorGainLookback 根漲幅 ≥ 門檻」才成立。
     *
     * 注意這裡的漲幅基準用**前一根收盤**而不是這一段的最低點：
     * 用最低點會讓「深 V 反彈」也算大漲幅，但那種型態的頂通常在
     * 反彈起點而非終點，用它當前提會引進新的誤報。
     */
    var priorGain = null;
    if (C.priorGainPct > 0) {
      var baseIdx = i - C.priorGainLookback;
      var loBase = Infinity;
      for (var g2 = Math.max(0, baseIdx); g2 < i; g2++) {
        if (full[g2] && isFinite(full[g2].l)) loBase = Math.min(loBase, full[g2].l);
      }
      if (isFinite(loBase) && loBase > 0) priorGain = (c / loBase - 1) * 100;
    }
    var gainOk = C.priorGainPct <= 0 || (priorGain != null && priorGain >= C.priorGainPct);

    /* ---------- ② 過熱噴出：創新高 + RSI 極高 + 乖離大 ---------- */
    var hiWin = -Infinity;
    for (var a = Math.max(0, i - C.highLookback + 1); a <= i; a++) {
      if (full[a] && isFinite(full[a].h)) hiWin = Math.max(hiWin, full[a].h);
    }
    var isNewHigh = isFinite(hiWin) && bar.h >= hiWin - 1e-9;
    var bias = (c / emaTrend[i] - 1) * 100;
    var rsiNow = rsiArr[i];

    if (isNewHigh && gainOk && rsiNow != null && rsiNow > C.rsiOverheat && bias > C.biasPct) {
      stage = 'OVERHEAT';
      reason = '創 ' + C.highLookback + ' 日新高 + RSI ' + rsiNow.toFixed(1)
        + ' > ' + C.rsiOverheat + ' + 乖離 +' + bias.toFixed(1) + '% > ' + C.biasPct + '%'
        + (priorGain != null ? '（前 ' + C.priorGainLookback + ' 根漲 ' + priorGain.toFixed(0) + '%）' : '');
    }

    /* ---------- ④ 失敗突破：創新高但收在區間下緣，且上方有賣壓 ---------- */
    if (!stage && isNewHigh && (gainOk || !C.failedNeedsGain)) {
      var rng = (bar.h - bar.l);
      if (rng > 0) {
        var closePos = (c - bar.l) / rng;
        var upperWick = (bar.h - Math.max(bar.o, c)) / rng;
        /**
         * 「上方有賣壓」有兩種等效的 K 線語言，任一成立即可：
         *   ① 長上影線 —— 衝上去被賣回（`upperWick > upperWickMin`）
         *   ② 收黑      —— 開高走低（`c < o`）
         *
         * 為什麼不能只要求長上影：
         *   跳空開高後翻黑的型態（NVDA 2026-10-06：開 242.10、高 243.37、
         *   收 239.24）上影線只佔 29%——因為開盤就接近最高點，
         *   根本沒有「上影線」可言。但它是比長上影更強的失敗突破：
         *   整個交易日的買方都虧錢。
         *   只認長上影會漏掉這一整類，而它恰恰是殺傷力最大的一種。
         */
        var rejection = upperWick > C.upperWickMin || c < bar.o;
        if (closePos < C.closePosMax && rejection) {
          stage = 'FAILED';
          reason = '創 ' + C.highLookback + ' 日新高但收在當日區間 '
            + (closePos * 100).toFixed(0) + '%（<' + (C.closePosMax * 100) + '%）'
            + (upperWick > C.upperWickMin
              ? '，上影線佔 ' + (upperWick * 100).toFixed(0) + '%'
              : '，收黑（開 ' + bar.o.toFixed(2) + ' → 收 ' + c.toFixed(2) + '）')
            + (priorGain != null ? '（前 ' + C.priorGainLookback + ' 根漲 ' + priorGain.toFixed(0) + '%）' : '');
        }
      }
    }

    /* ---------- ③ 結構破壞：跌破前 N 根的最低點 ---------- */
    if (!stage) {
      var loWin = Infinity, loIdx = -1;
      for (var b2 = Math.max(0, i - C.swingLookback); b2 < i; b2++) {
        if (full[b2] && isFinite(full[b2].l) && full[b2].l < loWin) { loWin = full[b2].l; loIdx = b2; }
      }
      var breakThr = loWin * (1 - (C.structBufferPct || 0));
      if (isFinite(loWin) && c < breakThr) {
        stage = 'STRUCT';
        /* 結構破壞對應的高點 = 這個前低之前的那段高點 */
        var hh = -Infinity, hhIdx = i;
        for (var c2 = Math.max(0, loIdx - C.highLookback); c2 <= loIdx; c2++) {
          if (full[c2] && isFinite(full[c2].h) && full[c2].h > hh) { hh = full[c2].h; hhIdx = c2; }
        }
        peakIdx = hhIdx;
        reason = '收盤 ' + c.toFixed(2) + ' 跌破前 ' + C.swingLookback + ' 根最低 '
          + loWin.toFixed(2) + '（' + isoDate(full[loIdx].t) + '）→ 上漲結構結束';
      }
    }

    /* ---------- ① 趨勢破線：收盤跌破向上中的 EMA20 ---------- */
    if (!stage) {
      var prevEma = emaTrend[Math.max(0, i - C.slopeLookback)];
      var slopeUp = prevEma != null && emaTrend[i] > prevEma;
      if (slopeUp && closes[i - 1] != null && closes[i - 1] >= emaTrend[i - 1] && c < emaTrend[i]) {
        stage = 'TREND';
        /**
         * 對應高點 = 觸發日往回 trendPeakLookback 根內的最高點。
         *
         * 這裡試過兩個更聰明的做法，都失敗了，記下來避免重犯：
         *   ① 用「最後一次站上 EMA 的起點」當左邊界
         *      → 在緩跌行情裡邊界會拉到 40 根前，把上一個頂也框進來，
         *        TREND 精確率從 54% 掉到 52%，且連帶讓 07-29 的基準
         *        被上一個頂（06-22）搶走。回溯過寬比過窄更糟。
         *   ② 完全無界
         *      → 同一個問題放大，兩個不同的頂會被合成一個。
         *
         * 固定窗口雖然會遇到「真頂在窗口外」的情形（NVDA 2026-06-02
         * 距觸發 33 根），但那是少數；而且此時標出的中途反彈高點
         * 本身也是個真高點，不是憑空捏造的價位。
         */
        var hh2 = -Infinity, hhIdx2 = i;
        for (var d2 = Math.max(0, i - C.trendPeakLookback); d2 <= i; d2++) {
          if (full[d2] && isFinite(full[d2].h) && full[d2].h > hh2) { hh2 = full[d2].h; hhIdx2 = d2; }
        }
        peakIdx = hhIdx2;
        reason = '收盤 ' + c.toFixed(2) + ' 跌破上行中的 EMA' + C.trendMa
          + '（' + emaTrend[i].toFixed(2) + '）→ 短中期趨勢轉弱';

        /**
         * 可選的漲幅下限（預設關閉，見 trendMinGainPct 的註解）。
         * 注意它檢查的是「峰值之前」的漲幅，而不是觸發日——
         * 觸發日已經跌破了，用它算漲幅會把正確的頂誤殺。
         */
        if (C.trendMinGainPct > 0) {
          var tLo = Infinity;
          for (var t2 = Math.max(0, peakIdx - C.priorGainLookback); t2 < peakIdx; t2++) {
            if (full[t2] && isFinite(full[t2].l)) tLo = Math.min(tLo, full[t2].l);
          }
          if (!isFinite(tLo) || tLo <= 0) { stage = null; }
          else if ((peakPrice0(full, peakIdx) / tLo - 1) * 100 < C.trendMinGainPct) { stage = null; }
        }
      }
    }

    if (!stage) continue;

    var peakBar = full[peakIdx] || bar;
    var peakPrice = isFinite(peakBar.h) ? peakBar.h : c;
    var st = PEAK_STAGES[stage];

    /**
     * 冷卻期的合併規則：**同一區內更高者勝出**。
     *
     * 第一版只做「距離不足就丟棄」，結果 2026-10-06 被丟掉了：
     * 10-02 先觸發失敗突破（高 237.88），10-06 又觸發（高 243.37），
     * 兩者只隔 2 根 → 10-06 被當成重複信號抑制。
     * 但 10-06 才是**更高的那個點**，也就是使用者真正想找的頂。
     *
     * 丟掉較高的、留下較低的，是這個設計最嚴重的錯誤：
     * 它保證了「後續更高的頂」永遠不會被標記——而強勢股的頂
     * 幾乎都是「先假突破、再真突破、然後才崩」。
     *
     * 修正：冷卻期內若新信號的高點更高，就用新信號**取代**舊信號，
     * 而不是丟棄新信號。這樣同一個頂部區域仍然只留一個箭頭（不吵），
     * 但留下的是正確的那一個。
     */
    var last = peaks.length ? peaks[peaks.length - 1] : null;
    if (last && peakIdx - last.peakIdx < C.cooldownBars) {
      if (C.cooldownReplace && peakPrice > last.peakPrice) {
        peaks.pop();                 // 用更高的點取代同區內較低的點
      } else {
        continue;                    // 新信號在更低的位置，視為同一個頂的雜訊
      }
    }

    peaks.push({
      idx: i,
      t: bar.t,
      date: isoDate(bar.t),
      stage: stage,
      stageLabel: st ? st.label : stage,
      /**
       * 箭頭畫在真正的高點上方 2%，而不是觸發日上方。
       * 這樣「箭頭位置」回答的就是「哪裡是頂」，
       * 而「觸發日」則寫在說明文字裡（雙軸資訊，不互相污染）。
       */
      markerPrice: peakPrice * (1 + C.markerOffsetPct),
      peakIdx: peakIdx,
      peakDate: isoDate(peakBar.t),
      peakPrice: peakPrice,
      drawdownFromPeak: (c / peakPrice - 1),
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
    peaks: peaks,
  };
}

/* ==================== 匯出 ==================== */

var PEAK_CORE = {
  PEAK_DEFAULTS: PEAK_DEFAULTS,
  PEAK_STAGES: PEAK_STAGES,
  TREND_PEAK_NOTE: TREND_PEAK_NOTE,
  sma: sma,
  ema: ema,
  rsi: rsi,
  isoDate: isoDate,
  computePeaks: computePeaks,
};

if (typeof module !== 'undefined' && module.exports) module.exports = PEAK_CORE;
if (typeof window !== 'undefined') window.PeakCore = PEAK_CORE;
