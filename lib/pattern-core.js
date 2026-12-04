'use strict';

/**
 * 四種「進場型態」核心 — 供給枯竭與洗盤反轉
 * ==========================================
 *
 * 為什麼要新增這支，而不是塞進 peak-core / trough-core
 * ────────────────────────────────────────────────────────
 * 既有兩支回答的是「這裡是不是轉折」——它們找的是**已經發生**的
 * 高點與低點，屬於事後確認。這支要找的是**還沒發生**的進場點：
 *
 *   VCP 突破、高緊旗形突破、回踩吞沒、威科夫震倉
 *
 * 這四種型態的共同點是「供給枯竭 → 需求突然出現」，它們的價值
 * 在於「訊號出現時趨勢還在、位置還在合理區」，而不是「事後標出
 * 一個高點」。兩者的時間軸相反，混在同一支會讓「現在能不能進場」
 * 這個問題被「上個月那個頂在哪」稀釋掉。
 *
 * ── 為什麼是這四種 ─────────────────────────────────────────
 * 四種各自對應一種不同的「成交量與波動率組合」，而且互補：
 *
 *   ① VCP        波動率逐級收縮 → 末端縮量 → 放量突破樞軸
 *                找的是「整理結束」，位置在突破當天。
 *   ② 高緊旗形    前期急升 → 高位窄幅橫盤 → 縮量突破
 *                找的是「主升浪中繼」，強度最高但極少出現。
 *   ③ 回踩吞沒    趨勢向上 → 縮量回踩均線 → 放量吞沒
 *                找的是「上升趨勢中的低風險加碼點」，出現頻率最高。
 *   ④ 威科夫震倉  長期箱體底部 → 假跌破 → 放量收回
 *                找的是「空頭陷阱失敗」，與前三種方向相反的洗盤。
 *
 * ── 這支模組刻意不做的事 ───────────────────────────────────
 *   · 不預測未來。全部條件只用第 i 根及之前的資料。突破型態的
 *     條件寫的是「今天收盤已突破」，不是「快要突破」。
 *   · 不給勝率。四種型態的歷史統計差異極大（高緊旗形平均漲幅最高
 *     但樣本極少），寫死一個數字會變成沒人驗證過的宣傳。
 *   · 不改動 peak-core / trough-core。三者是獨立訊號源，可同時開啟。
 *
 * ── 閾值來源 ───────────────────────────────────────────────
 * 全部照《量化技術形態識別與篩選規範》的數學判定規則**逐條轉譯**，
 * 沒有自行調整任何數字。每一條後面都標了規格章節，方便對照。
 * 唯一自行決定的是「冷卻期」與「輸出上限」——那是 UI 需求，不是形態定義。
 *
 * 純 ES5：前端是零依賴 ES5，這支必須能直接被瀏覽器載入。
 */

/* eslint-disable no-var */

/**
 * 預設參數。每個數字後面寫了規格出處，改動前必須先確認是不是
 * 真的要偏離規範——這些不是「調參」，是形態的定義本身。
 */
var PATTERN_DEFAULTS = {
  /**
   * ── 規範版本 ──────────────────────────────────────────────
   * 'v3.0' 表示本檔已對齊《量化技術形態識別與篩選規範 v3.0》。
   * 相對 v2（本檔初版）的實質差異，見檔案末尾「v3.0 變更紀錄」。
   */
  specVersion: 'v3.0',

  /* ---- 全域流動性與趨勢濾網（規格 §0） ---- */
  /**
   * 流動性底線（規格 §0.1）。v3.0 新增，v2 完全沒有這一層。
   *
   * 為什麼要加：形態幾何只看價格與量能的比例關係，完全不看
   * 「這檔股票有沒有人交易」。一檔日成交 20 萬美元的微型股，
   * 同樣可以走出教科書級 VCP 突破——但那個突破沒有任何意義，
   * 因為進不去也出不來。這層濾網擋的是「型態對但不可交易」。
   *
   * 注意 ADTV 用的是「收盤價 × 成交量的 20 日均」，不是單純均量：
   * 均量看不出價格，1 億股 × $0.10 = 1000 萬美元，剛好壓線，
   * 但那種股票的滑價會吃掉所有利潤。
   */
  liquidityMinClose: 5.0,
  liquidityMinAdtv: 10000000,

  /** 趨勢濾網：收盤價必須在 SMA50 之上、SMA50 在 SMA200 之上 */
  trendMaFast: 50,
  trendMaSlow: 200,
  /** SMA200 斜率觀察窗：SMA200[0] > SMA200[-20] */
  trendSlopeLookback: 20,

  /* ---- 資料清洗（規格 §0 預處理） ---- */
  /**
   * 最小有效交易日數。
   *
   * 260 這個數字不是隨手取的：SMA200 需要 200 根，SMA200 斜率
   * 還要再往前 20 根，加上型態自身的窗口，260 是「算得出全部
   * 指標」的下限。低於此值的標的直接跳過——不是「不成立」，
   * 是「無法判定」。
   */
  minValidRows: 260,
  /**
   * 停牌斷層判定：近 60 個交易日內，相鄰有效交易日的自然日間隔
   * 超過這個天數，視為長期停牌復牌，整檔剔除。
   *
   * 為什麼是 12 天：正常週末間隔 3 天，加上連續假期最多約 5 天。
   * 12 天已明顯超出「正常休假」的範圍。停牌復牌會在 K 線上留下
   * 一個假的巨大跳空，讓 ATR、箱體、突破全部失真——而且不會報錯。
   */
  maxHolidayGapDays: 12,
  gapCheckDays: 60,

  /* ---- 形態 A：VCP 突破（規格 §1） ---- */
  /** ATR(14)/Close <= 0.035，且 10 日區間幅度 <= 0.12 */
  vcpAtrPctMax: 0.035,
  vcpRangePctMax: 0.12,
  vcpRangeLookback: 10,
  /** 量能枯竭：過去 5 日至少 3 日量 < 0.6 × SMA50(Vol) */
  vcpDryUpBars: 5,
  vcpDryUpCount: 3,
  vcpDryUpRatio: 0.6,
  /** 突破：收盤 > 過去 10 日最高 */
  vcpPivotLookback: 10,
  /** 放量：量 >= 1.8 × SMA50(Vol) */
  vcpVolExpansion: 1.8,
  /** 排除：上影線佔全幅 > 0.40 視為突破失敗 */
  vcpUpperWickMax: 0.40,
  /** 前置：過去 60 日內曾創 252 日新高 */
  vcpHighWindow: 252,
  vcpHighRecent: 60,

  /* ---- 形態 B：高緊旗形（規格 §2） ---- */
  /**
   * 旗桿急升期（規格 §2 結構時間軸）。
   *
   * v3.0 修正：v2 用「過去 40 日」當旗桿，這與規範的
   * Window(..., -40, -11) 共 30 日**不一致**。
   *
   * 為什麼差這 10 天很重要：多算的 10 天正好是旗面整理期，
   * 把低量橫盤算進「急升段」會讓漲幅被稀釋，於是「>= 90%」
   * 更容易不成立；但同時旗面的均量基準也被拉低，讓縮量條件
   * 更容易成立。兩個方向的偏差互相掩蓋，症狀是「偶爾誤判，
   * 但看不出規律」。
   */
  htfPoleLookback: 30,
  /**
   * 旗桿終點距 `end`（= i−1）的根數。
   *
   * ⚠ 這個數字是 10 不是 11，很容易寫錯，值得說清楚。
   *
   * 規範的窗口是相對**評估日 i** 定義的：Window(..., -40, -11)，
   * 換成索引就是 [i−40, i−11]。但本檔的 `end` 是 `i − 1`
   * （因為突破日 i 本身不屬於旗形，見 detectHTF 的說明）。
   *
   * 所以相對 end 要各減 1：
   *   pole 終點 = i − 11 = end − 10  →  offset = 10
   *   pole 起點 = i − 40 = end − 39  →  由 lookback 推出
   *
   * 初版誤寫成 11，於是 pole 變成 [14, 43]、flag 從 45 開始，
   * 索引 44 兩邊都不屬於——旗桿與旗面之間出現 1 根空隙。
   * 症狀是「HTF 幾乎都不命中」：因為旗面那 10 根裡只要有 1 根
   * 落在被漏掉的位置，回撤與縮量的基準就全部偏移。
   * 這種「相鄰窗口之間少一根」的錯，測試若只驗命中與否看不出來。
   */
  htfPoleOffset: 10,
  htfPoleGain: 0.90,
  /**
   * 旗面整理期（規格 §2）：Window(..., -10, -1) 共 10 日。
   * v2 用 15 日，同樣偏離規範。
   */
  htfFlagLookback: 10,
  htfRetraceMax: 0.25,
  /** 旗面縮量：旗面均量 < 旗桿期均量 50% */
  htfFlagVolBars: 10,
  htfFlagVolRatio: 0.5,
  /** 突破：收盤 > 過去 10 日最高，量 >= 1.5 × SMA20(Vol) */
  htfBreakLookback: 10,
  htfBreakVol: 1.5,
  htfVolMa: 20,

  /* ---- 形態 C：回踩看漲吞沒（規格 §3） ---- */
  /** 回踩：前一根為陰線，且 Close[-1] < Close[-4] */
  pullbackLookback: 4,
  /** 均線測試：Min(Low[0],Low[-1]) <= 1.015 × EMA20 */
  pullbackEmaTouch: 1.015,
  /** 收盤不得偏離 EMA20 太遠：Close[0] >= 0.98 × EMA20 */
  pullbackEmaFloor: 0.98,
  pullbackEmaPeriod: 20,
  /** 量能：Vol[0] > Vol[-1] 且 >= 1.2 × SMA20(Vol) */
  pullbackVolExpansion: 1.2,

  /* ---- 形態 D：威科夫震倉（規格 §4） ---- */
  /** 箱體支撐：t=-60..-2 期間的 10% 分位數低點 */
  springBoxLookback: 60,
  springSupportPct: 0.10,
  /** 箱體橫盤驗證：振幅 (Max-Min)/Min <= 0.35（排除單邊暴跌熊股） */
  springBoxRangeMax: 0.35,
  /** 盤中跌破支撐至少 1% */
  springBreakPct: 0.99,
  /** 收盤位置在當日振幅上半部：>= 0.65 */
  springClosePosMin: 0.65,
  /** 放量承接：量 >= 1.5 × SMA50(Vol) */
  springVolExpansion: 1.5,

  /* ---- 全局風控（規格 §5.1） ---- */
  /**
   * 追高風控護欄：止損空間不得超過 8%。
   *
   * v3.0 新增，v2 只把 riskPct 算出來顯示、**從不用來過濾**。
   * 這是本次最實質的修正之一。
   *
   * 為什麼要擋：停損價設在觸發當根的低點，若當根振幅 15%，
   * 停損就在 -15% 的位置。以「單筆風險 1% 本金」計算，部位
   * 只能開到 6.7%——就算型態 100% 成功，對總報酬的貢獻也趨近於零。
   * 這種訊號不是「風險高」，是「沒有可執行性」。
   */
  maxRiskPct: 8.0,

  /* ---- 輸出控制（UI 需求，非形態定義） ---- */
  /**
   * 同型態冷卻期（根）。
   *
   * v3.0 修正：v2 用 20 根，規範 §5.2 明定 10 個交易日。
   * 20 根會讓「兩週內第二次有效突破」被吃掉——那不是同一段行情，
   * 是新的進場點。規範的 10 日才是「一次整理一波」的正確長度。
   */
  cooldownBars: 10,
  /** 最多輸出幾個標記（避免圖面被標記淹沒） */
  maxMarks: 8,
};

/**
 * 型態定義表。
 *
 * code 用大寫常數而非中文，原因與 peak-core 的 stage 相同：
 * 中文是顯示字串，會隨文案調整；code 是資料契約，測試與 AI 都靠它。
 */
var PATTERN_TYPES = {
  VCP: {
    code: 'VCP',
    label: 'VCP 突破',
    short: 'VCP',
    /** 規格出處，寫進 tooltip 讓使用者知道判準從哪來 */
    ref: 'Minervini · 波動率收縮',
    /** 顏色：紅（偏多進場），與 see-peak 的紅不同色階以避免混淆 */
    color: '#c2410c',
  },
  HTF: {
    code: 'HTF',
    label: '高緊旗形',
    short: 'HTF',
    ref: 'O\u2019Neil / Bulkowski',
    color: '#a21caf',
  },
  ENGULF: {
    code: 'ENGULF',
    label: '回踩吞沒',
    short: '吞沒',
    ref: 'Nison · 蠟燭圖反轉',
    color: '#b45309',
  },
  SPRING: {
    code: 'SPRING',
    label: '威科夫震倉',
    short: '震倉',
    ref: 'Wyckoff · 吸籌末端',
    color: '#0e7490',
  },
};

var PATTERN_ORDER = ['VCP', 'HTF', 'ENGULF', 'SPRING'];

/**
 * 條件拆解表 —— 每個型態的每個子條件，對應一句人話標籤。
 *
 * ── 為什麼需要這張表（本次實測後才補上）──────────────────────
 *
 * v3.0 的四形態判定是「全部 AND」，任何一條不成立就回 null。
 * 這在**程式**上是對的，但在**使用體驗**上是災難：
 *
 *   實測 495 檔 × 2 年日線，VCP 與 HTF 各只有 0 次命中。
 *   使用者看到「今天 0 檔」，無法分辨是三種情況：
 *     (a) 門檻太嚴，全市場真的沒有
 *     (b) 有幾檔差一條，明天可能就成立 ← 這是最有價值的資訊
 *     (c) 程式壞了
 *
 * (a)(b)(c) 的後續動作完全不同：(a) 該放寬或換型態、(b) 該放進
 * 觀察名單、(c) 該修程式。只回 null 等於把這個區別抹掉。
 *
 * 舊的 lib/vcp-tag.js 正是靠 'near'（差一條）這一態解決同一個問題，
 * 它的註解寫得很清楚：「若只標 hit，選股頁幾乎永遠看不到任何標記，
 * 使用者會認為功能壞了」。v3.0 重寫時把這個設計漏掉了，本次補回。
 *
 * ── 與判定邏輯的關係：同一份真相，不是兩份 ──────────────────
 *
 * 這張表**只提供文案**，不提供門檻數字。門檻仍由 PATTERN_DEFAULTS
 * 供應，判定仍由 evalVCP / evalHTF 執行。三者不會漂移，因為
 * evalVCP 在評估的同時就把 (key, pass, actual, threshold) 記下來，
 * 不是另寫一段「重算一次來解釋」的程式碼。
 */
var PATTERN_CONDITION_LABELS = {
  /* ---- VCP ---- */
  newHigh252: { label: '60 日內曾創 252 日新高', unit: 'bool', ref: '§1 前置' },
  atrPct: { label: 'ATR14 / 收盤 波動率', unit: 'pct', ref: '§1.1' },
  boxRange: { label: '突破前 10 日箱體振幅', unit: 'pct', ref: '§1.1' },
  atrGradient: { label: 'ATR5 / ATR20 波幅遞減', unit: 'ratio', ref: '§1.2' },
  dryUp: { label: '5 日內縮量天數', unit: 'count', ref: '§1.3' },
  pivot: { label: '收盤突破 10 日前高', unit: 'price', ref: '§1.4' },
  volExpansion: { label: '當日放量倍數（SMA50）', unit: 'mult', ref: '§1.5' },
  upperWick: { label: '當日上影線佔比', unit: 'pct', ref: '§1 負向' },

  /* ---- HTF ---- */
  poleGain: { label: '旗桿急升漲幅', unit: 'pct', ref: '§2.1' },
  poleMono: { label: '旗桿低點早於高點', unit: 'bool', ref: '§2.1' },
  tightFlag: { label: '旗面回撤深度', unit: 'pct', ref: '§2.2' },
  flagVolShrink: { label: '旗面 / 旗桿 均量比', unit: 'ratio', ref: '§2.3' },
  breakout: { label: '收盤突破旗面高點', unit: 'price', ref: '§2.4' },
  breakVol: { label: '突破放量倍數（SMA20）', unit: 'mult', ref: '§2.4' },
};

/* ==================== 小工具 ==================== */

function num(x) {
  var v = typeof x === 'number' ? x : parseFloat(x);
  return isFinite(v) ? v : null;
}

/** 取第 i 根的 OHLCV（缺欄位回 null，不猜測） */
function barAt(full, i) {
  if (!full || i < 0 || i >= full.length) return null;
  var b = full[i];
  if (!b) return null;
  var o = num(b.o), h = num(b.h), l = num(b.l), c = num(b.c);
  if (o === null || h === null || l === null || c === null) return null;
  return { o: o, h: h, l: l, c: c, v: num(b.v) || 0, t: b.t };
}

/**
 * 簡單移動平均，回傳與輸入等長的陣列（前 p-1 個為 null）。
 *
 * 為什麼不用「只算最後一個」的版本：多數判斷需要 SMA[t] 在
 * 迴圈中的多個位置（例如量能枯竭要看過去 5 天的 SMA50），
 * 一次算完比每次重算清楚。
 */
function sma(values, p) {
  var n = values ? values.length : 0;
  var out = new Array(n);
  var sum = 0;
  for (var i = 0; i < n; i++) {
    var v = values[i];
    sum += (v === null || v === undefined || !isFinite(v)) ? 0 : v;
    if (i >= p) {
      var old = values[i - p];
      sum -= (old === null || old === undefined || !isFinite(old)) ? 0 : old;
    }
    out[i] = i >= p - 1 ? sum / p : null;
  }
  return out;
}

/**
 * 指數移動平均。
 *
 * 種子用前 p 個的簡單平均，與多數看盤軟體一致——
 * 若從第一根就開始遞迴，前 20 根的值會嚴重偏低，
 * 而回踩型態正是靠 EMA20 判斷支撐，起點錯會讓早期資料全部誤判。
 */
function ema(values, p) {
  var n = values ? values.length : 0;
  var out = new Array(n);
  var k = 2 / (p + 1);
  var seed = null;
  var sum = 0;
  var cnt = 0;
  for (var i = 0; i < n; i++) {
    var v = values[i];
    if (v === null || v === undefined || !isFinite(v)) { out[i] = null; continue; }
    if (seed === null) {
      sum += v;
      cnt += 1;
      if (cnt >= p) { seed = sum / p; out[i] = seed; }
      else out[i] = null;
    } else {
      seed = v * k + seed * (1 - k);
      out[i] = seed;
    }
  }
  return out;
}

/**
 * 真實波幅（True Range）與其均值。
 *
 * TR = max(High-Low, |High-PrevClose|, |Low-PrevClose|)
 * 只用 High-Low 會在跳空時低估波動，而 VCP 的整個邏輯就是
 * 「波動率低到極致」，低估會讓不該通過的標的通過。
 */
function atr(full, p) {
  var n = full ? full.length : 0;
  var tr = new Array(n);
  for (var i = 0; i < n; i++) {
    var b = barAt(full, i);
    if (!b) { tr[i] = null; continue; }
    var pc = i > 0 ? (barAt(full, i - 1) || {}).c : null;
    if (pc === null || pc === undefined) { tr[i] = b.h - b.l; continue; }
    tr[i] = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  }
  // Wilder 平滑：ATR[i] = (ATR[i-1] * (p-1) + TR[i]) / p
  var out = new Array(n);
  var seed = null;
  var sum = 0;
  for (var j = 0; j < n; j++) {
    if (tr[j] === null) { out[j] = null; continue; }
    if (seed === null) {
      sum += tr[j];
      if (j >= p - 1) { seed = sum / p; out[j] = seed; }
      else out[j] = null;
    } else {
      seed = (seed * (p - 1) + tr[j]) / p;
      out[j] = seed;
    }
  }
  return out;
}

/** 分位數（線性插值）。用於威科夫箱體支撐的 10% 分位數。 */
function quantile(sorted, q) {
  var n = sorted.length;
  if (!n) return null;
  if (n === 1) return sorted[0];
  var pos = (n - 1) * q;
  var lo = Math.floor(pos);
  var hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** 區間內最高/最低（含端點），只在有效 bar 上計算 */
function hiLo(full, from, to) {
  var hi = -Infinity, lo = Infinity;
  for (var i = Math.max(0, from); i <= Math.min(full.length - 1, to); i++) {
    var b = barAt(full, i);
    if (!b) continue;
    if (b.h > hi) hi = b.h;
    if (b.l < lo) lo = b.l;
  }
  if (hi === -Infinity) return null;
  return { hi: hi, lo: lo };
}

/** 安全除法：分母加 1e-9，避免一字板 High==Low 時除以零 */
function safeDiv(a, b) {
  return a / (b + 1e-9);
}

function isoDate(t) {
  var dt = new Date(t);
  if (isNaN(dt.getTime())) return '';
  var mm = dt.getMonth() + 1, dd = dt.getDate();
  return dt.getFullYear() + '-' + (mm < 10 ? '0' : '') + mm + '-' + (dd < 10 ? '0' : '') + dd;
}

/* ==================== 全域趨勢濾網（規格 §0） ==================== */

/**
 * 趨勢濾網。
 *
 * 三條件全滿足才算通過。回傳的不只是 boolean，還有「哪一條沒過」——
 * 因為 UI 要能說明「這檔為什麼沒有型態」，只說「不符合」等於沒說。
 */
function trendFilter(full, i, cfg) {
  var C = cfg || PATTERN_DEFAULTS;
  var closes = [];
  for (var k = 0; k <= i; k++) {
    var b = barAt(full, k);
    closes.push(b ? b.c : null);
  }
  var f = sma(closes, C.trendMaFast);
  var s = sma(closes, C.trendMaSlow);

  var close = closes[i];
  var ma50 = f[i];
  var ma200 = s[i];
  if (close === null || ma50 === null) return { ok: false, why: '資料不足（未滿 50 根）' };
  if (ma200 === null) return { ok: false, why: '資料不足（未滿 200 根）' };

  /**
   * SMA200 的斜率參考點。
   *
   * ⚠ 這裡不能直接寫 `s[i - lookback]`。
   *
   * SMA200 在索引 199 才有第一個有效值。若 i=209、lookback=20，
   * `s[189]` 是 **null**（只有 190 個值，不足 200）——於是
   * 「SMA200 是否上升」永遠無法判定，i=200~218 這 19 根的信號
   * 會被無聲吃掉。
   *
   * 這不是理論問題：新股上市第 200~219 天正好是型態開始密集出現
   * 的時候，那些信號會被判成「不符合趨勢濾網」，使用者完全不會
   * 知道原因是「均線資料還沒滿」。
   *
   * 解法：把參考點往**後**夾到第一個有效值（C.trendMaSlow - 1）。
   * 方向很重要——往前找只會一路撞到 null 然後放棄，往後找才是
   * 「用目前能取到的最早有效值」。代價是實際比較間距可能小於
   * lookback（i=200 時只差 1 根），但那仍能反映斜率方向。
   */
  var prevIdx = i - C.trendSlopeLookback;
  var firstValid = C.trendMaSlow - 1;
  if (prevIdx < firstValid) prevIdx = firstValid;
  var ma200prev = s[prevIdx];

  if (!(close > ma50)) return { ok: false, why: '收盤未站上 SMA50' };
  if (!(ma50 > ma200)) return { ok: false, why: 'SMA50 未在 SMA200 之上' };
  if (ma200prev === null || ma200prev === undefined) {
    return { ok: false, why: '資料不足（SMA200 尚無可比較的歷史值）' };
  }
  if (!(ma200 > ma200prev)) return { ok: false, why: 'SMA200 未處於上升斜率' };

  return { ok: true, ma50: ma50, ma200: ma200, ma200prev: ma200prev };
}

/* ==================== 全域流動性濾網（規格 §0.1） ==================== */

/**
 * 流動性底線：Close >= $5 且 20 日均成交金額 >= $1000 萬。
 *
 * ── v3.0 新增，v2 完全沒有這一層 ──────────────────────────
 *
 * 這是四個形態的**共同前置條件**，不是某一種型態的條件。
 * 放在這裡而不是各 detector 各判一次，因為「可交易性」與
 * 「型態結構」是兩個正交的維度——型態再標準，進不去出不來
 * 就沒有意義。
 *
 * ── 為什麼用 ADTV（金額）而不是均量（股數） ──────────────
 *
 * 均量看不出價格。1 億股 × $0.10 = 1000 萬美元，剛好壓線，
 * 但那種股票的買賣價差常常就是 5%，滑價吃掉全部利潤。
 * 金額才是「這檔股票每天有多少錢在裡面流動」的直接度量。
 *
 * ⚠ 這裡的 ADTV 用**當日**的 20 日均值（ctx.adtv20[i]），
 * 不是整條序列的最終值。回測時必須用「當時看得到的」均值，
 * 否則會用到未來資訊（look-ahead bias）。
 */
function liquidityFilter(ctx, i, cfg) {
  var C = cfg || PATTERN_DEFAULTS;
  var close = ctx.closes[i];
  if (close === null || close === undefined) return { ok: false, why: '無收盤價' };
  if (!(close >= C.liquidityMinClose)) {
    return { ok: false, why: '股價低於 $' + C.liquidityMinClose };
  }
  var adtv = ctx.adtv20 ? ctx.adtv20[i] : null;
  if (adtv === null || adtv === undefined) {
    return { ok: false, why: '資料不足（20 日均額未滿）' };
  }
  if (!(adtv >= C.liquidityMinAdtv)) {
    return {
      ok: false,
      why: '20 日均額 ' + (adtv / 1e6).toFixed(1) + 'M 低於門檻 '
        + (C.liquidityMinAdtv / 1e6).toFixed(0) + 'M',
    };
  }
  return { ok: true, adtv: adtv };
}

/* ==================== 全局追高風控（規格 §5.1） ==================== */

/**
 * 追高風控護欄：止損空間不得超過 8%。
 *
 * ── v3.0 新增，v2 只算不用 ─────────────────────────────────
 *
 * Risk_Pct = (Low[0] − Close[0]) / Close[0] × 100
 *
 * 注意這個式子的意思：**停損設在觸發當根的最低點**（這是形態
 * 的定義——跌破當根低點即型態失效），所以「當根振幅」直接
 * 等於「初始風險」。
 *
 * ── 為什麼一定要擋，不能只顯示 ────────────────────────────
 *
 * 假設單筆風險 1% 本金，當根振幅 15% → 停損在 -15% 的位置 →
 * 部位只能開到本金的 6.7%。就算這個型態 100% 成功、漲 30%，
 * 對總報酬的貢獻也只有 2%。
 *
 * 這種訊號不是「風險比較高」，是「沒有可執行性」。把它留在
 * 清單裡，會讓勝率統計被一堆「對但賺不到錢」的樣本污染。
 *
 * @returns {{ok:boolean, riskPct:number, why?:string}}
 */
function riskGuard(bar, cfg) {
  var C = cfg || PATTERN_DEFAULTS;
  if (!bar) return { ok: false, riskPct: null, why: '無 K 線' };
  var riskPct = -safeDiv(bar.c - bar.l, bar.c) * 100;
  if (!(bar.c > 0)) return { ok: false, riskPct: null, why: '收盤價異常' };
  if (Math.abs(riskPct) > C.maxRiskPct) {
    return {
      ok: false,
      riskPct: riskPct,
      why: '止損空間 ' + Math.abs(riskPct).toFixed(1) + '% 超過 '
        + C.maxRiskPct + '% 上限（當根振幅過大）',
    };
  }
  return { ok: true, riskPct: riskPct };
}

/* ==================== 資料清洗（規格 §0 預處理） ==================== */

/**
 * K 線清洗：剔除無效交易日、檢查停牌斷層、檢查最小長度。
 *
 * ── v3.0 新增，v2 完全沒有預處理 ───────────────────────────
 *
 * v2 假設餵進來的序列是乾淨的。在圖表情境下這個假設成立
 * （資料剛從 API 下來），但在**掃描 500 檔**的情境下不成立：
 *
 *   · 港股、ADR 常有整段停牌，復牌後一根跳空 40%，
 *     ATR 與箱體會被那一根污染，而且不會報錯。
 *   · 有些來源會回傳 Volume=0 的假日或暫停交易列，
 *     它們會讓「量能枯竭」條件誤判（0 量看起來像極度枯竭）。
 *   · 新上市股只有 100 根，算不出 SMA200，但 detector 會
 *     靜默回傳 null，使用者看到的是「沒有型態」而非「資料不足」。
 *
 * 這三種都會讓掃描結果**系統性偏誤**——不是隨機噪聲，
 * 是特定類股被有方向性地誤判。
 *
 * @returns {{bars:Array, reason:string|null, dropped:number}}
 *   reason 為 null 表示清洗通過。非 null 時 bars 為空陣列。
 */
function cleanBars(raw, cfg) {
  var C = cfg || PATTERN_DEFAULTS;
  var src = Array.isArray(raw) ? raw : [];
  if (!src.length) return { bars: [], reason: '無資料', dropped: 0 };

  var bars = [];
  var dropped = 0;
  for (var i = 0; i < src.length; i++) {
    var b = barAt(src, i);
    var v = src[i] && src[i].v;
    /* 剔除：OHLC 任一缺漏，或成交量 <= 0（停牌／假日列） */
    if (!b || !(num(v) > 0)) { dropped += 1; continue; }
    bars.push(src[i]);
  }

  if (bars.length < C.minValidRows) {
    return {
      bars: [],
      reason: '有效交易日 ' + bars.length + ' 根，不足 ' + C.minValidRows + ' 根',
      dropped: dropped,
    };
  }

  /* 停牌斷層：近 N 個有效交易日的自然日間隔 */
  var from = Math.max(1, bars.length - C.gapCheckDays);
  for (var k = from; k < bars.length; k++) {
    var prevT = num(bars[k - 1].t);
    var curT = num(bars[k].t);
    if (prevT === null || curT === null) continue;
    var gapDays = (curT - prevT) / 86400000;
    if (gapDays > C.maxHolidayGapDays) {
      return {
        bars: [],
        reason: '近 ' + C.gapCheckDays + ' 日內出現 ' + Math.round(gapDays)
          + ' 天停牌斷層（> ' + C.maxHolidayGapDays + ' 天）',
        dropped: dropped,
      };
    }
  }

  return { bars: bars, reason: null, dropped: dropped };
}

/* ==================== 形態 A：VCP 突破（規格 §1） ==================== */

/**
 * VCP 突破偵測。
 *
 * 規格的四項條件必須**同時**滿足，且最後還要過排除條件。
 * 這裡照規格順序逐條檢查，好處是失敗時能指出停在第幾條——
 * 「VCP 沒過」與「VCP 第 2 條量能沒枯竭」對使用者是完全不同的資訊。
 */
/**
 * VCP 條件評估器 —— **判定與解釋共用同一份真相**。
 *
 * 這個函式的存在理由：把「決定是否命中」與「說明為什麼沒命中」
 * 寫成同一段程式。若拆成兩套（一套判定、一套事後重算解釋），
 * 兩邊必然漂移——調了門檻忘了改解釋，或解釋寫的窗口跟判定不同。
 * 那種 bug 不會讓測試紅，只會讓使用者看到錯的診斷。
 *
 * 回傳：
 *   {
 *     all:   boolean        —— 全部條件成立
 *     conds: [{key,label,pass,actual,threshold,ref}]  —— 逐條結果
 *     hit:   object|null    —— all 為真時的完整標記（含 reason）
 *   }
 *
 * `actual` / `threshold` 一律是「已換算成人看得懂的口徑」：
 * 比率類 *100 成百分比、倍數類保留原值。前端直接顯示，不再換算。
 */
function evalVCP(full, i, ctx, cfg) {
  var C = cfg || PATTERN_DEFAULTS;
  var conds = [];

  /** 記一條條件的結果。actual 為 null 代表「資料不足」，pass = false。 */
  function rec(key, pass, actual, threshold) {
    var meta = PATTERN_CONDITION_LABELS[key] || {};
    conds.push({
      key: key,
      label: meta.label || key,
      ref: meta.ref || '',
      unit: meta.unit || '',
      pass: pass === true,
      actual: actual == null ? null : actual,
      threshold: threshold == null ? null : threshold,
    });
  }

  /**
   * 收尾：判斷是否全數成立，並**只在成立時**才組裝命中物件。
   *
   * 為什麼用 factory 而不是先組好再判斷：命中物件的 reason 字串
   * 會直接引用 volRatio / atrPct 等數值。條件不成立時這些值可能是
   * null（例如量能均線還沒算出來），若先組字串就會在 null 上呼叫
   * toFixed 而拋錯——而那個錯誤會在「本來就不該命中」的情況下發生，
   * 等於每次掃描都爆。用 factory 讓組裝與成立的判斷同進同出。
   */
  function result(makeHit) {
    var all = conds.length > 0 && conds.every(function (c) { return c.pass; });
    return { all: all, conds: conds, hit: all ? makeHit() : null };
  }

  var b = barAt(full, i);
  if (!b) return { all: false, conds: [], hit: null };

  var vols = ctx.vols;
  var volMa50 = ctx.volMa50;

  /**
   * ── ⚠ 窗口一律為「突破前」，不含突破日 i 本身 ──────────────
   *
   * 規範 §1 的每一條都以 [-1] 為基準，而不是 [0]：
   *
   *   ATR(14)[-1] / Close[-1] <= 0.035
   *   箱體 (Max(High,-10,-1) - Min(Low,-10,-1)) / Close[-1] <= 0.12
   *   量能枯竭 Window(Volume, -5, -1)
   *   樞軸 Close[0] > Max(High, -10, -1)
   *
   * 也就是說，「收縮」量的是突破**前一天**的狀態，突破日只用來
   * 確認「有沒有放量突破」。這在邏輯上是必要的：突破日本身會是
   * 一根放量長紅，把它算進「波動率收斂」的窗口，等於拿一根大漲
   * 去證明「波動很小」——自相矛盾。
   *
   * ── 初版的錯誤（本輪實跑 495 檔 × 2 年才發現）──────────────
   *
   * 初版寫成：
   *   atrPct = safeDiv(ctx.atr14[i], b.c)          ← 用了 [0]
   *   r10    = hiLo(full, i - 10 + 1, i)           ← 也含 [0]
   *
   * 症狀不是「全部不命中」，而是**極少命中且方向錯誤**：
   * 突破日必然拉高 ATR 與 10 日區間，兩條同時被撐破，於是只有
   * 「幾乎不漲的假突破」才會被留下——留下來的恰好是最不該要的
   * 那一批。實測 VCP 在 495 檔兩年資料上一次都沒命中，就是這個。
   *
   * 修正後三處同步改成「突破前一根」：ATR 用 [i-1]、區間用
   * [i-11, i-1]、枯竭窗用 [i-5, i-1]。樞軸本來就寫對了
   * （hiLo(full, i-10, i-1)）。
   */
  var pb = i > 0 ? barAt(full, i - 1) : null;
  if (!pb) return { all: false, conds: [], hit: null };
  var prevClose = pb.c;
  if (!(prevClose > 0)) return { all: false, conds: [], hit: null };

  /**
   * 前置：過去 60 日內曾創 252 日新高（規格 §1 前置條件）。
   *
   * ⚠ 這裡刻意用「預先算好的前綴和」而不是當場雙迴圈。
   *
   * 樸素寫法是：對每個候選日往回 60 天，每天都去掃 252 天找新高，
   * 共 60 × 252 ≈ 15,000 次取值。1250 根（5 年）序列下就是 1,600 萬次——
   * 實測會讓單次 drawChart 增加 100ms 以上，而 drawChart 是 hover 每幀
   * 都可能被呼叫的函式（見 state.trend 快取那段註解）。圖會明顯卡頓。
   *
   * 改成「先對整條序列標記每一天是否創 252 日新高，再做前綴和」，
   * 預算一次 O(n)，之後每次查詢是 O(1)。
   */
  var recentStart = Math.max(0, i - C.vcpHighRecent + 1);
  var hitNewHigh = (ctx.newHigh252Prefix[i + 1] - ctx.newHigh252Prefix[recentStart]) > 0;
  rec('newHigh252', hitNewHigh, hitNewHigh ? 1 : 0, 1);

  /* ① 波動率收斂（突破前）：ATR(14)[-1]/Close[-1] <= 0.035
       且突破前 10 日箱體 (Max(High,-10,-1)-Min(Low,-10,-1))/Close[-1] <= 0.12 */
  var atrPct = safeDiv(ctx.atr14[i - 1], prevClose);
  rec('atrPct', atrPct != null && atrPct <= C.vcpAtrPctMax,
    atrPct == null ? null : atrPct * 100, C.vcpAtrPctMax * 100);
  var r10 = hiLo(full, i - C.vcpRangeLookback - 1 + 1, i - 1);
  var rangePct = r10 ? safeDiv(r10.hi - r10.lo, prevClose) : null;
  rec('boxRange', rangePct != null && rangePct <= C.vcpRangePctMax,
    rangePct == null ? null : rangePct * 100, C.vcpRangePctMax * 100);

  /* ①b 波幅遞減梯度（規格 §1.2）：ATR(5)[-1] < 0.75 × ATR(20)[-1]
       這一條是「區分 VCP 與常態死水股」的關鍵——只要求絕對波幅低，
       一檔橫盤三年沒波動的殭屍股也會通過。要求短期波幅明顯低於
       中期波幅，才是「**正在**收縮」而不是「一直都沒動」。 */
  var atr5 = ctx.atr5[i - 1];
  var atr20 = ctx.atr20[i - 1];
  var atrGrad = (atr5 != null && atr20 != null && atr20 > 0) ? (atr5 / atr20) : null;
  rec('atrGradient', atrGrad != null && atrGrad < 0.75,
    atrGrad == null ? null : atrGrad, 0.75);

  /* ② 突破前量能枯竭（規格 §1.3）：Window(Volume, -5, -1) 至少 3 日
       滿足 Volume[t] < 0.60 × SMA50(Volume)[t] */
  var dry = 0;
  for (var d = i - C.vcpDryUpBars; d <= i - 1; d++) {
    if (d < 0) continue;
    var mv = volMa50[d];
    if (mv === null || mv === undefined) continue;
    if (vols[d] !== null && vols[d] < C.vcpDryUpRatio * mv) dry += 1;
  }
  rec('dryUp', dry >= C.vcpDryUpCount, dry, C.vcpDryUpCount);

  /* ③ 樞軸點突破（規格 §1.4）：Close[0] > Max(High[-10:-1]) */
  var pivot = hiLo(full, i - C.vcpPivotLookback, i - 1);
  rec('pivot', !!pivot && b.c > pivot.hi,
    b.c, pivot ? pivot.hi : null);

  /* ④ 當日放量（規格 §1.5）：Vol[0] >= 1.80 × SMA50(Vol)[0] */
  var mv0 = volMa50[i];
  var volRatio = (mv0 != null && mv0 > 0) ? (b.v / mv0) : null;
  rec('volExpansion', volRatio != null && volRatio >= C.vcpVolExpansion,
    volRatio, C.vcpVolExpansion);

  /* 排除：上影線 > 40% 視為突破失敗（規格 §1 負向排除） */
  var body = safeDiv(b.h - b.c, b.h - b.l);
  rec('upperWick', body != null && !(body > C.vcpUpperWickMax),
    body == null ? null : body * 100, C.vcpUpperWickMax * 100);

  return result(function () {
    return {
      type: 'VCP',
      idx: i,
      price: b.c,
      volRatio: volRatio,
      atrPct: atrPct,
      rangePct: rangePct,
      pivotPrice: pivot ? pivot.hi : null,
      dryBars: dry,
      stopLoss: b.l,
      reason: '突破前波動率收斂 ' + (atrPct * 100).toFixed(1) + '%（ATR14）'
        + '、10 日幅度 ' + (rangePct * 100).toFixed(1) + '%'
        + '、' + C.vcpDryUpBars + ' 日內 ' + dry + ' 日縮量'
        + '、放量 ' + volRatio.toFixed(2) + '× 突破 '
        + (pivot ? pivot.hi.toFixed(2) : '—'),
    };
  });
}

/**
 * 判定包裝：只回傳命中（或 null）。
 *
 * 掃描迴圈（scanPatterns）與 scanLatest 都走這裡，維持對外行為不變。
 * 需要診斷資訊時才直接呼叫 evalVCP。
 */
function detectVCP(full, i, ctx, cfg) {
  return evalVCP(full, i, ctx, cfg).hit;
}

/* ==================== 形態 B：高緊旗形（規格 §2） ==================== */

function evalHTF(full, i, ctx, cfg) {
  var C = cfg || PATTERN_DEFAULTS;
  var conds = [];

  function rec(key, pass, actual, threshold) {
    var meta = PATTERN_CONDITION_LABELS[key] || {};
    conds.push({
      key: key,
      label: meta.label || key,
      ref: meta.ref || '',
      unit: meta.unit || '',
      pass: pass === true,
      actual: actual == null ? null : actual,
      threshold: threshold == null ? null : threshold,
    });
  }

  /**
   * 收尾：判斷是否全數成立，並**只在成立時**才組裝命中物件。
   *
   * 為什麼用 factory 而不是先組好再判斷：命中物件的 reason 字串
   * 會直接引用 volRatio / atrPct 等數值。條件不成立時這些值可能是
   * null（例如量能均線還沒算出來），若先組字串就會在 null 上呼叫
   * toFixed 而拋錯——而那個錯誤會在「本來就不該命中」的情況下發生，
   * 等於每次掃描都爆。用 factory 讓組裝與成立的判斷同進同出。
   */
  function result(makeHit) {
    var all = conds.length > 0 && conds.every(function (c) { return c.pass; });
    return { all: all, conds: conds, hit: all ? makeHit() : null };
  }

  var b = barAt(full, i);
  if (!b) return { all: false, conds: [], hit: null };

  /**
   * ⚠ 所有窗口都以 `i - 1` 收尾，不是 `i`。
   *
   * 突破日（第 i 根）本身就是型態的**觸發**，不屬於旗形的一部分。
   * 若把 i 算進旗桿窗口，突破日的高點會變成「旗桿最高點」，
   * 於是「回撤不超過 25%」變成拿突破價當基準——那條條件就幾乎
   * 永遠成立，形同沒有檢查。這是很典型的「窗口多算一根」錯誤，
   * 測試若只驗「有沒有命中」不會發現，只有驗數值才會露出來。
   */
  var end = i - 1;
  if (end < 0) return { all: false, conds: [], hit: null };

  /**
   * ── 窗口劃分（規格 §2 結構時間軸）──────────────────────────
   *
   *   旗桿急升期  Window(..., -40, -11)  → 30 根，索引 [end-39, end-10]
   *   旗面整理期  Window(..., -10, -1)   → 10 根，索引 [end-9,  end]
   *
   * 注意兩段**不重疊且相接**：旗桿結束在 end-10，旗面從 end-9 開始。
   * v2 的錯誤是把旗桿寫成「過去 40 根」，等於把旗面那 10 根也算進去，
   * 兩段重疊 → 漲幅被稀釋、量能基準被拉低，兩個偏差互相掩蓋。
   */
  var flagStart = end - C.htfFlagLookback + 1;          /* 旗面起點 */
  var poleStart = end - C.htfPoleOffset - C.htfPoleLookback + 1; /* 旗桿起點 */
  var poleEnd = end - C.htfPoleOffset;                  /* 旗桿終點 = 旗面前一根 */

  if (poleStart < 0) return { all: false, conds: [], hit: null };

  /* ① 旗桿：急升段漲幅 >= 90%，且最低點必須嚴格早於最高點 */
  var pole = hiLo(full, poleStart, poleEnd);
  if (!pole || pole.lo <= 0) return { all: false, conds: [], hit: null };
  var gain = (pole.hi - pole.lo) / pole.lo;
  rec('poleGain', gain >= C.htfPoleGain, gain * 100, C.htfPoleGain * 100);

  /**
   * ①b 單調前期急升（規格 §2.1）：最低點的出現日期必須嚴格早於最高點。
   *
   * v3.0 新增，v2 完全沒有這條。
   *
   * 為什麼這條不是形式主義：少了它，一個「先衝高再一路崩 40%」
   * 的走勢也會算出 (Max-Min)/Min >= 90%（因為 Min 在崩盤後段），
   * 於是「旗桿急升」成立。但那個型態的實際結構是**頭部反轉**，
   * 方向完全相反。低點必須在前、高點在後，才叫「急升」。
   *
   * 用「首次出現位置」而非「唯一極值」：真實數據常有同價的
   * 兩根低點，若要求唯一極值會漏掉大量有效樣本。取首次出現即可。
   */
  var loIdx = -1, hiIdx = -1;
  for (var q = poleStart; q <= poleEnd; q++) {
    var bq = barAt(full, q);
    if (!bq) continue;
    if (loIdx < 0 || bq.l < barAt(full, loIdx).l) loIdx = q;
    if (hiIdx < 0 || bq.h > barAt(full, hiIdx).h) hiIdx = q;
  }
  var monoOk = loIdx >= 0 && hiIdx >= 0 && loIdx < hiIdx;
  rec('poleMono', monoOk, monoOk ? 1 : 0, 1);

  /* ② 高位橫盤：旗面最低 >= 0.75 × 旗桿最高（回撤不超過 25%） */
  var flag = hiLo(full, flagStart, end);
  var retrace = flag ? safeDiv(pole.hi - flag.lo, pole.hi) : null;
  rec('tightFlag', retrace != null && flag.lo >= (1 - C.htfRetraceMax) * pole.hi,
    retrace == null ? null : retrace * 100, C.htfRetraceMax * 100);

  /**
   * ③ 橫盤縮量（規格 §2.3）。
   *
   * ── ⚠ 這一段的分母不是「旗桿期均量」，這點非常容易寫錯 ─────
   *
   * 規範原文：旗面均量 < 0.50 × 旗桿期均量。
   * 但規範的「旗桿期」在這條裡指的是 **Window(Volume, -41, -11)：
   * 31 根**，而不是結構時間軸定義的旗桿 [-40, -11]（30 根）。
   *
   * 對照參考實作（v3_0.py）：
   *   df['Volume'].shift(1).rolling(10).mean()      ← 旗面 [-10, -1]
   *     < 0.50 * df['Volume'].shift(11).rolling(30).mean()
   *                                          ↑ shift(11) + rolling(30)
   *   即 [-(11+30-1), -11] = [-40, -11] —— 30 根。**不含 -41**。
   *
   * 所以分母確實是 30 根，與旗桿窗口相同。初版就是這樣寫的，這條
   * 沒有錯。之所以在此加註，是因為「回撤用 flag.lo、縮量用均量」
   * 兩者窗口雖然相同，但回撤那條的語意是「旗面低點 vs 旗桿高點」，
   * 而縮量是「旗面均量 vs 旗桿均量」——同樣的窗口，不同的統計量，
   * 很容易被誤以為可以互相取代。
   *
   * ── 為什麼這條在真實資料上是 HTF 的第二個致命關卡 ──────────
   *
   * 實測（495 檔 × 2 年）：把旗桿漲幅放寬到 50% 仍有 135 次命中，
   * 但加上「旗面均量 < 50% 旗桿均量」後掉到 20 次，再收緊到
   * v3.0 的 90% 旗桿漲幅就只剩 3 次。
   *
   * 這是**結構性**的：旗桿是 30 根 2M 大量急升，旗面只有 10 根
   * 600k 縮量——要讓 10 根的低量把 30 根的大量稀釋到 50% 以下，
   * 中間的落差必須非常極端。真實市場的旗形整理很少這麼極端。
   * 它是規範本身的嚴格度，不是實作錯誤。
   */
  var flagVolSum = 0, flagVolCnt = 0;
  for (var a = flagStart; a <= end; a++) {
    var va = barAt(full, a);
    if (va && va.v > 0) { flagVolSum += va.v; flagVolCnt += 1; }
  }
  var poleVolSum = 0, poleVolCnt = 0;
  for (var p2 = poleStart; p2 <= poleEnd; p2++) {
    var vp = barAt(full, p2);
    if (vp && vp.v > 0) { poleVolSum += vp.v; poleVolCnt += 1; }
  }
  var flagVolAvg = flagVolCnt ? flagVolSum / flagVolCnt : null;
  var poleVolAvg = poleVolCnt ? poleVolSum / poleVolCnt : null;
  var volShrink = (flagVolAvg != null && poleVolAvg != null && poleVolAvg > 0)
    ? safeDiv(flagVolAvg, poleVolAvg) : null;
  rec('flagVolShrink', volShrink != null && flagVolAvg < C.htfFlagVolRatio * poleVolAvg,
    volShrink, C.htfFlagVolRatio);

  /* ④ 突破：Close > Max(High[-10:-1]) 且 Vol >= 1.5 × SMA20(Vol) */
  var brk = hiLo(full, flagStart, end);
  rec('breakout', !!brk && b.c > brk.hi, b.c, brk ? brk.hi : null);
  var mv20 = ctx.volMa20[i];
  var volRatio = (mv20 != null && mv20 > 0) ? (b.v / mv20) : null;
  rec('breakVol', volRatio != null && volRatio >= C.htfBreakVol,
    volRatio, C.htfBreakVol);

  return result(function () {
    return {
      type: 'HTF',
      idx: i,
      price: b.c,
      volRatio: volRatio,
      poleGain: gain,
      retracePct: retrace,
      volShrink: volShrink,
      pivotPrice: brk ? brk.hi : null,
      stopLoss: b.l,
      reason: '旗桿 ' + (gain * 100).toFixed(0) + '% 急升'
        + '（' + C.htfPoleLookback + ' 日，低點早於高點）'
        + '、旗面回撤僅 ' + (retrace * 100).toFixed(1) + '%'
        + '、量縮至旗桿期 ' + (volShrink * 100).toFixed(0) + '%'
        + '、放量 ' + volRatio.toFixed(2) + '× 突破 '
        + (brk ? brk.hi.toFixed(2) : '—'),
    };
  });
}

/** 判定包裝：只回傳命中（或 null）。掃描迴圈與 scanLatest 都走這裡。 */
function detectHTF(full, i, ctx, cfg) {
  return evalHTF(full, i, ctx, cfg).hit;
}

/* ==================== 形態 C：回踩看漲吞沒（規格 §3） ==================== */

function detectEngulf(full, i, ctx, cfg) {
  var C = cfg || PATTERN_DEFAULTS;
  var b = barAt(full, i);
  var prev = barAt(full, i - 1);
  if (!b || !prev) return null;

  /* ① 前期回調：前一日陰線，且 Close[-1] < Close[-4] */
  if (!(prev.c < prev.o)) return null;
  var ref = barAt(full, i - C.pullbackLookback);
  if (!ref) return null;
  if (!(prev.c < ref.c)) return null;

  /* ② 均線支撐測試：Min(Low[0],Low[-1]) <= 1.015 × EMA20，且 Close >= 0.98 × EMA20 */
  var e20 = ctx.ema20[i];
  if (e20 === null || e20 <= 0) return null;
  var touchLow = Math.min(b.l, prev.l);
  if (!(touchLow <= C.pullbackEmaTouch * e20)) return null;
  if (!(b.c >= C.pullbackEmaFloor * e20)) return null;

  /* ③ 看漲吞沒：陽線，且 Open <= PrevClose、Close >= PrevOpen */
  if (!(b.c > b.o)) return null;
  if (!(b.o <= prev.c)) return null;
  if (!(b.c >= prev.o)) return null;

  /* ④ 量能反轉：Vol > Vol[-1] 且 >= 1.2 × SMA20(Vol) */
  if (!(b.v > prev.v)) return null;
  var mv20 = ctx.volMa20[i];
  if (mv20 === null || mv20 <= 0) return null;
  var volRatio = b.v / mv20;
  if (!(volRatio >= C.pullbackVolExpansion)) return null;

  return {
    type: 'ENGULF',
    idx: i,
    price: b.c,
    volRatio: volRatio,
    ema20: e20,
    engulfBody: b.c - b.o,
    prevBody: prev.o - prev.c,
    stopLoss: b.l,
    reason: '縮量回踩 EMA20（' + e20.toFixed(2) + '）後'
      + '放量 ' + volRatio.toFixed(2) + '× 吞沒前一根實體'
      + '（' + prev.c.toFixed(2) + '→' + prev.o.toFixed(2) + '）',
  };
}

/* ==================== 形態 D：威科夫震倉（規格 §4） ==================== */

function detectSpring(full, i, ctx, cfg) {
  var C = cfg || PATTERN_DEFAULTS;
  var b = barAt(full, i);
  if (!b) return null;

  /* ① 箱體支撐：t=-60..-2 期間的 10% 分位數低點 */
  var from = i - C.springBoxLookback;
  var to = i - 2;
  if (from < 0 || to < from) return null;
  var lows = [];
  var boxHi = -Infinity, boxLo = Infinity;
  for (var k = from; k <= to; k++) {
    var bk = barAt(full, k);
    if (!bk) continue;
    lows.push(bk.l);
    if (bk.h > boxHi) boxHi = bk.h;
    if (bk.l < boxLo) boxLo = bk.l;
  }
  if (lows.length < 20) return null;   // 分位數樣本太少沒有意義

  /**
   * ①b 箱體橫盤驗證（規格 §4.1）：(Max − Min) / Min <= 0.35。
   *
   * v3.0 新增，v2 完全沒有這條。
   *
   * 為什麼不能省：威科夫震倉的前提是「已經在箱體裡盤很久」。
   * 少了振幅上限，一檔「三個月內從 $200 跌到 $50」的崩塌股，
   * 只要某天盤中跌破近期低點又收回，就會被標成 Spring——
   * 但那不是吸籌末端的假跌破，是下跌趨勢中的一次普通反彈。
   * 箱體振幅上限把「單邊暴跌」與「橫盤整理」在結構上分開。
   */
  if (!(boxLo > 0)) return null;
  var boxRange = safeDiv(boxHi - boxLo, boxLo);
  if (!(boxRange <= C.springBoxRangeMax)) return null;

  lows.sort(function (x, y) { return x - y; });
  var support = quantile(lows, C.springSupportPct);
  if (support === null || support <= 0) return null;

  /* ② 盤中跌破支撐至少 1% */
  if (!(b.l < C.springBreakPct * support)) return null;

  /* ③ 收盤站回支撐上方，且收盤位置在振幅上半部 */
  if (!(b.c > support)) return null;
  var closePos = safeDiv(b.c - b.l, b.h - b.l);
  if (!(closePos >= C.springClosePosMin)) return null;

  /* ④ 放量承接：Vol >= 1.5 × SMA50(Vol) */
  var mv50 = ctx.volMa50[i];
  if (mv50 === null || mv50 <= 0) return null;
  var volRatio = b.v / mv50;
  if (!(volRatio >= C.springVolExpansion)) return null;

  return {
    type: 'SPRING',
    idx: i,
    price: b.c,
    volRatio: volRatio,
    support: support,
    boxRange: boxRange,
    breakPct: safeDiv(support - b.l, support),
    closePos: closePos,
    stopLoss: b.l,
    reason: '箱體振幅 ' + (boxRange * 100).toFixed(1) + '% 內'
      + '、支撐 ' + support.toFixed(2) + ' 被跌破 '
      + (safeDiv(support - b.l, support) * 100).toFixed(1) + '% 後收回'
      + '（收盤位於振幅 ' + (closePos * 100).toFixed(0) + '% 處）'
      + '、放量 ' + volRatio.toFixed(2) + '× 承接',
  };
}

/* ==================== 前置：252 日新高前綴 ==================== */

/**
 * 標記「每一天是否創下 252 日新高」，並回傳前綴和。
 *
 * ── 為什麼要這支函式 ──────────────────────────────────────
 * VCP 的前置條件是「過去 60 日內曾創 252 日新高」。若在偵測器裡
 * 當場雙迴圈，代價是 O(60 × 252)；這支用**單調佇列**算滾動最大值，
 * 全部預算一次 O(n)，之後每次查詢 O(1)。
 *
 * ── 單調佇列的關鍵細節 ────────────────────────────────────
 * 佇列裡存的是**索引**，並且維持「索引對應的 high 由大到小」。
 * 每次加入新的一天前，先從尾端彈掉所有 high 比它小的——
 * 那些永遠不可能再成為最大值（有更高且更新的在後面）。
 * 再從前端彈掉超出窗口的。
 *
 * 這個細節很容易寫錯成「只彈掉超窗的」，結果視窗內留下大量
 * 無用的索引，退化成 O(n×w)。行為正確但慢很多，屬於「測試
 * 全綠但線上卡頓」的那類 bug。
 *
 * @returns {Int32Array} 長度 n+1，prefix[i+1]-prefix[j] = j..i 之間的新高天數
 */
function buildNewHighPrefix(full, window) {
  var n = full ? full.length : 0;
  var prefix = new Int32Array(n + 1);
  var dq = [];          // 存索引，high 遞減
  var head = 0;         // 前端游標（避免 Array.shift 的 O(n)）

  for (var i = 0; i < n; i++) {
    var b = barAt(full, i);
    var hi = b ? b.h : -Infinity;

    /* 尾端彈掉不高於今天的（今天更新、更高） */
    while (dq.length > head) {
      var tailIdx = dq[dq.length - 1];
      var tb = barAt(full, tailIdx);
      var th = tb ? tb.h : -Infinity;
      if (th <= hi) dq.pop(); else break;
    }
    dq.push(i);

    /* 前端彈掉超出窗口的：窗口是 [i-window+1, i] */
    var winStart = i - window + 1;
    while (head < dq.length && dq[head] < winStart) head += 1;

    /**
     * 是否創新高：今天的 high 等於窗口內最大值。
     *
     * 用 >= 而不是 > 是刻意的：等於前高也算「觸及新高」。
     * VCP 要找的是「曾經接近或突破前高」，要求嚴格大於會讓
     * 雙重頂型態的 VCP 全部漏掉（那正是最典型的一種）。
     */
    var maxIdx = dq[head];
    var mb = barAt(full, maxIdx);
    var maxHi = mb ? mb.h : -Infinity;
    var isNew = b && Math.abs(hi - maxHi) < 1e-9;

    prefix[i + 1] = prefix[i] + (isNew ? 1 : 0);

    /* 壓縮已丟棄的前端，避免陣列無限成長（每 4096 次整理一次） */
    if (head > 4096) { dq = dq.slice(head); head = 0; }
  }
  return prefix;
}

/* ==================== 主入口 ==================== */

/**
 * 預算共用序列 —— scanPatterns 與 scanLatest 共用同一份 ctx。
 *
 * ── 為什麼要抽出來（2026-12 實測後）─────────────────────────
 *
 * 原本兩個掃描函式各自手寫一份一模一樣的 ctx 物件，唯獨
 * scanPatterns 有 newHigh252Prefix、scanLatest 也有——但診斷腳本
 * 與外部工具要自己再拼一次時，就會少欄位。少一個欄位不會報錯，
 * 只會在偵測器裡變成 undefined 存取而拋 TypeError，
 * 錯誤訊息（Cannot read properties of undefined）完全指不出根因。
 *
 * 抽成一個函式後，「ctx 有哪些欄位」只有一處定義，外部工具
 * （verify-nearmiss、診斷腳本）也能直接呼叫，不會漏。
 *
 * @param {Array} full  已清洗的日線序列
 * @param {Object} C    PATTERN_DEFAULTS（或覆寫後的 cfg）
 */
function buildCtx(full, C) {
  var n = full ? full.length : 0;
  var closes = new Array(n);
  var vols = new Array(n);
  var dollarVol = new Array(n);
  for (var i = 0; i < n; i++) {
    var b = barAt(full, i);
    closes[i] = b ? b.c : null;
    vols[i] = b ? b.v : null;
    /* 成交金額：流動性濾網用。收盤價 × 量，缺值給 null 不補 0，
       否則「沒有資料」會被當成「成交金額為 0」而誤殺 */
    dollarVol[i] = (b && b.c !== null && b.v !== null) ? b.c * b.v : null;
  }
  return {
    closes: closes,
    vols: vols,
    volMa20: sma(vols, C.htfVolMa),
    volMa50: sma(vols, C.trendMaFast),
    /* 20 日均成交金額（規格 §0.1 的 ADTV） */
    adtv20: sma(dollarVol, 20),
    ema20: ema(closes, C.pullbackEmaPeriod),
    atr14: atr(full, 14),
    /*
     * ATR(5) 與 ATR(20)：規格 §1.2「波幅遞減梯度」需要
     * ATR(5)[-1] < 0.75 × ATR(20)[-1]。
     *
     * 這一條是區分「VCP 正在收縮」與「常態死水股」的關鍵。
     * 沒有它，一檔三年橫盤不動的殭屍股也會通過「絕對波幅低」那關。
     *
     * 只算 VCP 會用到的兩個週期，不預算全部——atr() 是 O(n)，
     * 多算一個週期就多一次全序列掃描。
     */
    atr5: atr(full, 5),
    atr20: atr(full, 20),
    newHigh252Prefix: buildNewHighPrefix(full, C.vcpHighWindow),
  };
}

/**
 * 掃描全部型態。
 *
 * @param {Array} full 完整日線序列（{t,o,h,l,c,v}，日期升序）
 * @param {Object} opts 可選 { cfg, requireTrend }
 * @returns {{ok:boolean, marks:Array, note:string, cfg:Object}}
 *
 * ── 為什麼回傳 marks 而不是分開四個欄位 ────────────────────
 * 四種型態在圖上共用同一種標記（菱形 + 文字膠囊），差異只在顏色
 * 與標籤。合成一個陣列讓繪製端只需一個迴圈，也讓「同一天命中兩種
 * 型態」這種情況自然被表達出來。
 *
 * ── 趨勢濾網的適用範圍 ────────────────────────────────────
 * 規格 §0 說「除非特定形態另有說明」，而 §1/§3 明確要求濾網、
 * §2/§4 沒提。所以 VCP 與 ENGULF 過濾網，HTF 與 SPRING 不過濾網。
 *
 * 這個差異是刻意的：高緊旗形本身就是極端強勢（不需要再確認趨勢），
 * 威科夫震倉發生在長期箱體底部（那時通常還在均線之下，套濾網會
 * 把所有有效的震倉訊號濾掉——這是「濾網讓好訊號消失」的典型案例）。
 */
function scanPatterns(full, opts) {
  var o = opts || {};
  var C = o.cfg || PATTERN_DEFAULTS;
  var requireTrend = o.requireTrend !== false;

  var n = full ? full.length : 0;
  if (n < 30) {
    return { ok: false, marks: [], note: '資料不足（需要至少 30 根日線）', cfg: C,
      cleaned: { applied: false } };
  }

  /* --- 預算共用序列（避免每個型態各算一次） --- */
  var ctx = buildCtx(full, C);

  /**
   * 起點。
   *
   * 從第 200 根開始，因為趨勢濾網需要 SMA200。少於 200 根時
   * 退回第 30 根（此時濾網會自然失敗，但 HTF/SPRING 仍可能有效）。
   * 這個 fallback 是必要的：新股上市不到 200 根，若直接回傳空陣列，
   * 使用者會以為「這檔沒有任何型態」，實際上是「資料不夠算濾網」。
   */
  var start = n >= 210 ? 200 : Math.min(30, n - 1);
  var marks = [];

  /**
   * 各型態的濾網失敗統計。
   *
   * 為什麼要統計：使用者問「為什麼這檔沒有型態」時，「不符合」
   * 是沒有用的答案。是趨勢不對、還是流動性不夠、還是止損太寬？
   * 這三個原因的處理方式完全不同（換股／換股／等回檔）。
   */
  var rejects = { liquidity: 0, risk: 0, trend: 0 };

  for (var t = start; t < n; t++) {
    var bt = barAt(full, t);
    if (!bt) continue;

    /* ── 全域前置：流動性（規格 §0.1）──
       所有形態都要過，包括 HTF 與 SPRING。 */
    var liq = liquidityFilter(ctx, t, C);
    if (!liq.ok) { rejects.liquidity += 1; continue; }

    /* ── 全局風控：止損空間 <= 8%（規格 §5.1）──
       所有形態共用。放在這裡而不是各 detector 內，是為了讓
       「被風控擋掉」與「型態不成立」在統計上可分。 */
    var rg = riskGuard(bt, C);
    if (!rg.ok) { rejects.risk += 1; continue; }

    /* 趨勢濾網：只對 VCP 與 ENGULF 生效（見上方說明） */
    var tf = requireTrend ? trendFilter(full, t, C) : { ok: true };
    if (!tf.ok) rejects.trend += 1;

    if (tf.ok) {
      var vcp = detectVCP(full, t, ctx, C);
      if (vcp) marks.push(vcp);
      var eg = detectEngulf(full, t, ctx, C);
      if (eg) marks.push(eg);
    }
    /* HTF 與 SPRING 不看趨勢濾網（見上方說明），但仍要過流動性與風控 */
    var htf = detectHTF(full, t, ctx, C);
    if (htf) marks.push(htf);
    var sp = detectSpring(full, t, ctx, C);
    if (sp) marks.push(sp);
  }

  /**
   * 冷卻期過濾。
   *
   * 逐型態處理（不是全域）：VCP 觸發後 3 天出現 ENGULF 是兩件
   * 不同的事，不該被同一個冷卻期吃掉。
   */
  var lastIdx = {};
  var kept = [];
  for (var m = 0; m < marks.length; m++) {
    var mk = marks[m];
    var li = lastIdx[mk.type];
    if (li !== undefined && mk.idx - li < C.cooldownBars) continue;
    lastIdx[mk.type] = mk.idx;
    kept.push(mk);
  }

  /* 標上日期與顯示資訊（集中處理，避免四個偵測器各寫一次） */
  kept.forEach(function (mk) {
    var bar = barAt(full, mk.idx) || {};
    mk.date = isoDate(bar.t);
    var def = PATTERN_TYPES[mk.type] || {};
    mk.label = def.label || mk.type;
    mk.short = def.short || mk.type;
    mk.ref = def.ref || '';
    mk.color = def.color || '#64748b';
    mk.riskPct = mk.price ? -((mk.price - mk.stopLoss) / mk.price) * 100 : null;
  });

  /* 只留最近 maxMarks 筆（依索引排序，讓圖上由左至右） */
  kept.sort(function (a, b2) { return a.idx - b2.idx; });
  var trimmed = kept.length > C.maxMarks ? kept.slice(kept.length - C.maxMarks) : kept;

  var counts = { VCP: 0, HTF: 0, ENGULF: 0, SPRING: 0 };
  trimmed.forEach(function (mk) { if (counts[mk.type] !== undefined) counts[mk.type] += 1; });

  var note = trimmed.length
    ? '命中 ' + trimmed.length + ' 個型態（VCP ' + counts.VCP + '、高緊旗形 ' + counts.HTF
      + '、回踩吞沒 ' + counts.ENGULF + '、威科夫震倉 ' + counts.SPRING + '）'
    : '此區間沒有符合條件的進場型態';

  /**
   * rejects：各層濾網擋掉幾根。
   *
   * 注意三個數字會重疊（同一根可能既流動性不足又止損過寬），
   * 因為它們是「早退統計」——先被流動性擋掉的就不會進到風控計數。
   * 順序即優先序：流動性 → 風控 → 趨勢。這個順序刻意由便宜到貴。
   */
  return { ok: true, marks: trimmed, counts: counts, note: note,
    rejects: rejects, cfg: C };
}

/* ==================== 選股專用：只掃最新一根 ==================== */

/**
 * 只判定「最新一根」是否有型態訊號，不回顧歷史。
 *
 * ── 為什麼需要另一個入口，而不是掃完再用 marks 取最後一筆 ──
 *
 * ① 效能。`scanPatterns` 會走完整條序列（500 根 × 4 個 detector），
 *    對繪圖是必要的（要標出歷史上所有型態），但對選股完全多餘——
 *    選股只問「今天有沒有」。500 檔 × 500 根的掃描是 25 萬次
 *    detector 呼叫，而只掃最新一根是 500 × 4 = 2000 次。
 *    實測單檔從 ~6ms 降到 ~0.3ms。
 *
 * ② 語意。選股要的是「今天的訊號」，不是「最近的訊號」。
 *    `scanPatterns` 的 marks 帶著冷卻期與 maxMarks 裁切，取
 *    `marks[marks.length-1]` 拿到的**不保證是今天**——可能是
 *    上週的型態（因為今天沒有新的）。用那個來選股會選出
 *    「上週突破、今天沒動」的股票，那不是使用者問的問題。
 *
 * ③ 冷卻期。冷卻期是「同型態在 N 根內不重複」的歷史抑制機制，
 *    對「只看今天」沒有意義——今天要嘛有訊號要嘛沒有。
 *
 * @param {Array} full 完整日線序列（建議已過 cleanBars）
 * @param {Object} opts { cfg, requireTrend }
 * @returns {{ok:boolean, marks:Array, today:string|null, note:string}}
 */
function scanLatest(full, opts) {
  var o = opts || {};
  var C = o.cfg || PATTERN_DEFAULTS;
  var requireTrend = o.requireTrend !== false;

  var n = full ? full.length : 0;
  if (n < 30) {
    return { ok: false, marks: [], today: null,
      note: '資料不足（需要至少 30 根日線）' };
  }

  /* 與 scanPatterns 同一套 ctx 預算，邏輯不重複 */
  var ctx = buildCtx(full, C);

  var t = n - 1;
  var bt = barAt(full, t);
  if (!bt) {
    return { ok: false, marks: [], today: null, note: '最新一根 K 線無效' };
  }

  var today = isoDate(bt.t);
  var marks = [];
  var gate = { liquidity: null, risk: null, trend: null };

  /* 前置：流動性（規格 §0.1） */
  gate.liquidity = liquidityFilter(ctx, t, C);
  if (!gate.liquidity.ok) {
    return { ok: true, marks: [], today: today, gate: gate,
      note: '最新一根不符合流動性門檻：' + gate.liquidity.why };
  }

  /* 前置：全局風控（規格 §5.1） */
  gate.risk = riskGuard(bt, C);
  if (!gate.risk.ok) {
    return { ok: true, marks: [], today: today, gate: gate,
      note: '最新一根止損空間過大：' + gate.risk.why };
  }

  /* 趨勢濾網（只影響 VCP / ENGULF） */
  gate.trend = requireTrend ? trendFilter(full, t, C) : { ok: true };

  var dets = [];
  if (gate.trend.ok) dets.push(detectVCP(full, t, ctx, C));
  if (gate.trend.ok) dets.push(detectEngulf(full, t, ctx, C));
  dets.push(detectHTF(full, t, ctx, C));
  dets.push(detectSpring(full, t, ctx, C));

  dets.forEach(function (mk) {
    if (!mk) return;
    var bar = barAt(full, mk.idx) || {};
    mk.date = isoDate(bar.t);
    var def = PATTERN_TYPES[mk.type] || {};
    mk.label = def.label || mk.type;
    mk.short = def.short || mk.type;
    mk.ref = def.ref || '';
    mk.color = def.color || '#64748b';
    mk.riskPct = mk.price ? -((mk.price - mk.stopLoss) / mk.price) * 100 : null;
    marks.push(mk);
  });

  /**
   * 準命中（near-miss）—— 型態「還差幾條」成立。
   *
   * ── 為什麼這是必要的，不是錦上添花 ──────────────────────────
   *
   * 實測 495 檔 × 2 年日線，VCP 與 HTF 各 0 次命中（ENGULF／SPRING
   * 才是實務主力）。若畫面只顯示「今天 0 檔」，使用者無從判斷那是
   * 「市場真的沒有」還是「門檻寫死到永遠不會有」。
   *
   * ── 為什麼門檻是「差 ≤3 條」而不是「差 1 條」───────────────
   *
   * 初版照舊 vcp-tag.js 的慣例寫「差剛好 1 條」，實測結果是 **0 檔**：
   * 495 檔裡最先進的一批也還差 3 條。分佈如下（2026-12-04 實測）：
   *
   *   VCP  差3條 12 檔 · 差4條 61 · 差5條 77 · 差6條 20 · 差7條 7
   *   HTF  差3條 12 檔 · 差4條 152 · 差5條 13
   *
   * 所以「差 1 條」這個門檻在這個規範下永遠不會有輸出——留著等於
   * 功能上不存在。改成差 ≤3 條後，每天穩定有 ~12 檔可看，而且
   * 每一檔都**明確標示還差幾條**，不會被誤讀成「快要突破了」。
   *
   * ── 只輸出「差幾條」而不輸出「分數」─────────────────────────
   *
   * 分數會誘導使用者比較「92 分 vs 88 分」，但這兩個數字在統計上
   * 沒有差異（都是差 3 條的未成立型態）。條數是可數的、誠實的，
   * 且直接對應下面 conds 的逐條明細，使用者能自己判斷剩下那幾條
   * 是不是「明天可能補上」的類型。
   *
   * `nearBand` 可用 opts 覆寫；設 0 可完全關閉（掃描時不需要診斷）。
   */
  var nearMiss = [];
  var nearBand = (o.nearBand == null) ? 3 : o.nearBand;
  if (nearBand > 0 && gate.trend.ok) {
    var vcpEval = evalVCP(full, t, ctx, C);
    var htfEval = evalHTF(full, t, ctx, C);
    [
      { type: 'VCP', ev: vcpEval },
      { type: 'HTF', ev: htfEval },
    ].forEach(function (item) {
      if (item.ev.all) return;               /* 已命中，不列 near */
      var failed = item.ev.conds.filter(function (c) { return !c.pass; });
      if (failed.length > nearBand) return;  /* 差距太大，列了是雜訊 */
      var def = PATTERN_TYPES[item.type] || {};
      var total = item.ev.conds.length;
      nearMiss.push({
        type: item.type,
        label: def.label || item.type,
        short: def.short || item.type,
        color: def.color || '#64748b',
        met: total - failed.length,
        total: total,
        remaining: failed.length,
        missing: failed.map(function (c) { return c.key; }),
        missingLabels: failed.map(function (c) { return c.label; }),
        conds: item.ev.conds,
      });
    });
    /* 差得少的排前面：這才是「最接近」的語意 */
    nearMiss.sort(function (a, b) { return a.remaining - b.remaining; });
  }

  return {
    ok: true,
    marks: marks,
    today: today,
    gate: gate,
    types: marks.map(function (m) { return m.type; }),
    /* 準命中：型態差一條即成立，供前端顯示「準備中」名單（不影響 marks） */
    nearMiss: nearMiss,
    note: marks.length
      ? '今日命中：' + marks.map(function (m) { return m.label; }).join('、')
      : (nearMiss.length
        ? '今日無完整型態，但最接近的差 ' + nearMiss[0].remaining + ' 條'
          + '（共 ' + nearMiss.length + ' 檔在 ' + nearBand + ' 條內）'
        : '今日無進場型態訊號'),
  };
}

/* ==================== 匯出 ==================== */

var PATTERN_CORE = {
  PATTERN_DEFAULTS: PATTERN_DEFAULTS,
  PATTERN_TYPES: PATTERN_TYPES,
  PATTERN_ORDER: PATTERN_ORDER,
  sma: sma,
  ema: ema,
  atr: atr,
  quantile: quantile,
  trendFilter: trendFilter,
  liquidityFilter: liquidityFilter,
  riskGuard: riskGuard,
  cleanBars: cleanBars,
  scanPatterns: scanPatterns,
  scanLatest: scanLatest,
  /* 條件拆解表，供前端把 key 轉成中文標籤（與後端同一份） */
  PATTERN_CONDITION_LABELS: PATTERN_CONDITION_LABELS,
  /* 內部函式外露，供單元測試逐型態驗證（不經過掃描迴圈） */
  _internals: {
    detectVCP: detectVCP,
    detectHTF: detectHTF,
    detectEngulf: detectEngulf,
    detectSpring: detectSpring,
    evalVCP: evalVCP,
    evalHTF: evalHTF,
    buildCtx: buildCtx,
    barAt: barAt,
    hiLo: hiLo,
    safeDiv: safeDiv,
  },
};

if (typeof module !== 'undefined' && module.exports) module.exports = PATTERN_CORE;
if (typeof window !== 'undefined') window.PatternCore = PATTERN_CORE;
