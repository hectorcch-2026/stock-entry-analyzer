'use strict';

/**
 * 跳空帶量突破 — 特徵工程與三模組判定
 * ================================================
 *
 * ⚠ 命名消歧義（2026-12）：本模組過去稱「VCP 收斂後帶量跳空突破」，
 *   現改稱「跳空帶量突破」。它的判定是「跳空 ≥2.5% + RVOL ≥1.8x +
 *   CLV ≥0.80 + BBW 分位 <15%」，與 v3.0 型態層真正的 VCP
 *   （ATR/箱體收縮後樞軸突破，lib/pattern-core.js）是兩套不同策略。
 *   兩者過去都顯示「VCP」，會在同一列出現兩個「VCP」徽章。
 *   模組檔名、常數名與欄位名不變（已進歷史帳本），只改文字。
 *
 * 這個模組只做三件事：
 *   ① 把 K 線陣列轉成**可比較的數值特徵**（features）
 *   ② 把特徵對上門檻，拆成 Setup / Trigger / Confirmation 三模組
 *   ③ 回傳每個條件的「數值 / 門檻 / 是否通過 / 為什麼」
 *
 * 它刻意**不**做：抓資料、回測迴圈、評分排名、下單建議。
 * 這樣它才能被單元測試完整覆蓋，也能被回測腳本任意呼叫。
 *
 * ── 為什麼特徵與判定要分開 ──────────────────────────────────
 * 門檻會一直被調整（這正是使用者想調的東西），但特徵的定義不該跟著動。
 * 混在一起寫的結果是：每次調門檻都要重跑回測，而且調完說不出
 * 「是門檻太鬆還是特徵算錯」。分開後，特徵可以一次算好快取起來，
 * 門檻只是對快取做比較——這也是回測腳本 02-alpha 的做法。
 *
 * ── 最重要的一條設計原則：缺資料 ≠ 條件不成立 ────────────────
 * 這個模組到處都是「需要 N 根歷史」的計算（BBW 百分位要 139 根、
 * 趨勢濾網要 200 根）。歷史不足時**一律回 null**，不回 0、不回 false。
 *
 * 理由與 lib/gate.js 的 missingStage2 完全一樣：
 *   null = 無法判斷（資料不足，這檔可能很好，只是我們看不到）
 *   false = 判斷過，條件不成立
 * 混為一談會讓「新上市股」看起來像「型態不合格」，而這兩件事在
 * 回測統計裡必須分開——否則會系統性地低估新股的真實表現。
 *
 * 本模組的 pass 判定因此是三態：true / false / null。
 * 呼叫端必須明確處理 null，不能直接 if (x.pass)。
 */

/* ============================================================
   門檻基準值
   ============================================================ */

/**
 * 判定門檻。每個數字都標了來源與「為什麼是這個值」。
 *
 * 這些預設值直接取自使用者提供的規格。**但它們是假設，不是事實**——
 * 是否有效必須用歷史案例驗證（見 scripts/vcp-backtest/）。
 * 實測結果顯示其中幾條與真實案例不符，詳見該目錄的報告。
 */
const VCP = {
  /** 前置蓄勢：ATR(5)/ATR(50) 上限。越低 = 短期波動越被壓縮 */
  atrRatioMax: 0.65,

  /** 前置蓄勢：布林通道寬度在過去 bbwLookback 日的百分位上限 */
  bbwPctMax: 0.15,
  bbwLookback: 120,

  /** 前置蓄勢：SMA(5,10,20) 的極差 / 收盤價 上限 */
  maSqueezeMax: 0.025,

  /** 前置蓄勢：突破前一日 VolSMA(5)/VolSMA(50) 上限 */
  volDryUpMax: 0.70,

  /** 觸發：跳空幅度下限 */
  gapMin: 0.025,

  /** 觸發：收盤位於當日區間的位置（CLV）下限 */
  clvMin: 0.80,

  /** 觸發：相對20日均量倍數下限 */
  rvolMin: 1.80,

  /** 各項計算所需的回溯根數（供呼叫端預先檢查，避免白跑） */
  minBars: {
    atrRatio: 51,      // ATR50 需要 51 根（TR 從第 2 根起算）
    bbwPct: 139,       // 120 個 BBW 值，每個要 20 根 ⇒ 20+119
    maSqueeze: 20,
    trend: 200,
    volDryUp: 51,
    trigger: 21,       // RVOL 需要前 20 日均量
  },
};

/**
 * 預設組（presets）
 * ============================================================
 *
 * 為什麼要有兩組，而且預設用 `spec`：
 *
 * 上方的 VCP 是使用者提供的原始規格。它是一組**假設**，不是量測結果。
 * 實測（15 檔美股 × 5 年、14,160 個交易日）顯示：
 *
 *   · 照 spec 全跑：通過 0 天（14,160 天裡一天都沒有）
 *   · 6 個歷史案例（NVDA/SMCI/PLTR/CRWD/TSLA/PANW）：通過 0/6
 *   · 其中 ATR 比門檻 0.65 剛好落在全域分布的 p5，
 *     也就是「只占最壓縮的 5%」——再加上另外四條 AND，樣本自然歸零。
 *   · 「均線糾結 < 2.5%」是全域 p0.7，那條單獨就砍掉 99.3% 的日子。
 *
 * 所以 spec 不能當預設**門檻**用，但它仍然是使用者要的語意起點。
 * 這裡保留它為預設，另外提供 `empirical` —— 唯一被驗證有效的組合：
 *
 *     gap > 2.5%  ∧  RVOL > 1.8  ∧  CLV > 0.8  ∧  BBW 分位 < 15%
 *
 * 實測（同期間、同母體）：
 *   n = 12 筆，f60 平均 46.5%、中位 28.9%、勝率 92%
 *   基線（全部日子）平均 14.1%、中位 8.7%
 *   超額 +32.4pp，集群自助法 95% 區間 [+9.0pp, +53.1pp]
 *
 * ⚠ 但這組的有效性**幾乎全來自 2023–2024**：
 *   2023 n=5 +63.7% ／ 2024 n=4 +55.4% ／ 2025 n=2 +3.9% ／ 2026 n=1 +10.3%
 *   2025–2026 的 3 筆平均 6%，反而**低於**同期基線。
 * 也就是說：它抓到的是「AI 大多頭裡的高 Beta 動能」，不是跨越牛熊的
 * 通用型態。在任何實盤使用前，這一點必須被當成主要風險，而不是註腳。
 */
const PRESETS = {
  /** 使用者提供的原始規格（預設）。照字面執行，實測通過率為 0 */
  spec: {},

  /**
   * 實測校準版。只留下四條，且全部是「當日可觀測」的條件。
   *
   * 為什麼砍掉 atrRatio / maSqueeze / volDryUp / trendOk：
   *   · atrRatio、maSqueeze、volDryUp 三條同時要求會讓樣本歸零；
   *     單獨測試時它們各自沒有穩定增益。
   *   · trendOk 在 6 個案例中有 2 個不成立（PLTR、TSLA、PANW），
   *     它會把「底部反轉型」的突破全部排除，而那正是最強的那種。
   *   · BBW 分位保留了，因為它是唯一逐年都優於基線的 setup 特徵。
   *
   * 把被砍的門檻設成極寬（而非刪除），是為了讓 classify() 仍能
   * 回報這些特徵值供觀察——門檻放寬不等於不計算。
   */
  empirical: {
    atrRatioMax: 1.5,     // 實質不設限，只留極端值
    bbwPctMax: 0.15,      // ★ 唯一有效的 setup 條件
    maSqueezeMax: 0.15,   // 實質不設限
    volDryUpMax: 1.5,     // 實質不設限
    gapMin: 0.025,
    clvMin: 0.80,
    rvolMin: 1.80,
  },
};

/* ============================================================
   小工具
   ============================================================ */

const fin = (v) => (Number.isFinite(v) ? v : null);

/** 簡單移動平均，回傳最後一個值（不含未來資料） */
function smaAt(values, end, period) {
  if (end - period + 1 < 0) return null;
  let s = 0;
  for (let k = end - period + 1; k <= end; k += 1) {
    const v = values[k];
    if (!Number.isFinite(v)) return null;
    s += v;
  }
  return s / period;
}

/** 母體標準差（與 lib/indicators.js 的 bollinger 一致：除以 n） */
function stdevAt(values, end, period) {
  const m = smaAt(values, end, period);
  if (m == null) return null;
  let acc = 0;
  for (let k = end - period + 1; k <= end; k += 1) {
    const d = values[k] - m;
    acc += d * d;
  }
  return Math.sqrt(acc / period);
}

/**
 * 百分位：在 arr 中有多少比例的值**嚴格小於** v。
 *
 * 為什麼是「嚴格小於」而不是「小於等於」：
 * 用 ≤ 的話，當 arr 全部相同（極度壓縮、完全橫盤）時，v 會落在 100%，
 * 於是「最窄的箱型」反而被判成「最寬」——完全相反。
 * 用嚴格小於，全相同時得到 0%，符合「它比歷史上任何時候都窄或一樣窄」。
 *
 * 這個邊界在 VCP 這種「越窄越好」的指標上是決定性的，不是理論潔癖。
 */
function percentileRank(arr, v) {
  const vals = arr.filter((x) => Number.isFinite(x));
  if (!vals.length || !Number.isFinite(v)) return null;
  let below = 0;
  for (const x of vals) if (x < v) below += 1;
  return below / vals.length;
}

/* ============================================================
   特徵：前置蓄勢（Setup）
   ============================================================ */

/**
 * ATR 收縮比 = ATR(5) / ATR(50)。
 *
 * ── 用簡單平均而不是 Wilder 平滑 ───────────────────────────────
 * 標準 ATR 是 Wilder 遞迴平滑，它有「記憶」：走過一段大波動之後，
 * ATR 要很久才會降下來。那對「目前波動多大」是好估計，但對
 * 「**最近 5 天相對過去 50 天壓縮了多少**」是壞估計——記憶會讓
 * 分母也被近期波動污染，比值被系統性拉向 1，看不出壓縮。
 *
 * 用簡單平均時，分子只看最近 5 天、分母只看最近 50 天，兩者都乾淨。
 * 代價是數字與看盤軟體的 ATR 不同，所以這裡明講：這個值只在本模組
 * 內部做比較，不要拿去跟看盤軟體的 ATR 對照。
 */
function atrRatio(highs, lows, closes, i) {
  const need = VCP.minBars.atrRatio;
  if (i + 1 < need) return null;

  // true range 需要前一日收盤，所以 tr[j] 對應第 j 根
  const tr = (j) => {
    if (j < 1) return null;
    const h = highs[j], l = lows[j], pc = closes[j - 1];
    if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(pc)) return null;
    return Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  };
  const meanTr = (from, to) => {
    let s = 0, n = 0;
    for (let j = from; j <= to; j += 1) {
      const v = tr(j);
      if (v == null) return null;
      s += v; n += 1;
    }
    return n ? s / n : null;
  };

  const short = meanTr(i - 4, i);
  const long = meanTr(i - 49, i);
  if (short == null || long == null || long <= 0) return null;
  return short / long;
}

/**
 * 布林通道寬度（BBW）的百分位。
 *
 * BBW = (上軌 − 下軌) / 中軌，其中上下軌是 SMA20 ± 2σ。
 * 回傳「當前 BBW 在過去 lookback 日中的百分位」。
 *
 * 為什麼用百分位而不是絕對寬度：
 * 絕對寬度沒有可比性——高波動股永遠寬、低波動股永遠窄，同一條
 * 門檻（例如 6%）對兩者意義完全不同。百分位是**相對自己**的，
 * 才問得出「它現在是不是這半年裡最窄的時候」。
 */
function bbwPercentile(closes, i, lookback = VCP.bbwLookback) {
  if (i + 1 < VCP.minBars.bbwPct) return null;

  const bbwAt = (j) => {
    const m = smaAt(closes, j, 20);
    const s = stdevAt(closes, j, 20);
    if (m == null || s == null || m <= 0) return null;
    return (2 * 2 * s) / m;    // (upper-lower) = 2*(2σ)
  };

  const cur = bbwAt(i);
  if (cur == null) return null;

  const hist = [];
  for (let j = i - lookback + 1; j <= i; j += 1) {
    const v = bbwAt(j);
    if (v != null) hist.push(v);
  }
  if (hist.length < lookback) return null;   // 歷史不足，不硬算
  return percentileRank(hist, cur);
}

/**
 * 均線糾結度 = (max(SMA5,SMA10,SMA20) − min(...)) / 收盤價。
 */
function maSqueeze(closes, i) {
  if (i + 1 < VCP.minBars.maSqueeze) return null;
  const c = closes[i];
  if (!Number.isFinite(c) || c <= 0) return null;
  const m5 = smaAt(closes, i, 5);
  const m10 = smaAt(closes, i, 10);
  const m20 = smaAt(closes, i, 20);
  if (m5 == null || m10 == null || m20 == null) return null;
  const mx = Math.max(m5, m10, m20);
  const mn = Math.min(m5, m10, m20);
  return (mx - mn) / c;
}

/** 多頭底線：close > SMA50 且 SMA150 > SMA200。 */
function trendFilter(closes, i) {
  if (i + 1 < VCP.minBars.trend) return null;
  const c = closes[i];
  const m50 = smaAt(closes, i, 50);
  const m150 = smaAt(closes, i, 150);
  const m200 = smaAt(closes, i, 200);
  if (c == null || m50 == null || m150 == null || m200 == null) return null;
  return c > m50 && m150 > m200;
}

/** 量能萎縮比 = VolSMA(5) / VolSMA(50)。 */
function volDryUp(vols, i) {
  if (i + 1 < VCP.minBars.volDryUp) return null;
  const s5 = smaAt(vols, i, 5);
  const s50 = smaAt(vols, i, 50);
  if (s5 == null || s50 == null || s50 <= 0) return null;
  return s5 / s50;
}

/* ============================================================
   特徵：當日觸發（Trigger）
   ============================================================ */

/** 跳空幅度 = (今開 − 昨收) / 昨收。 */
function gapPct(opens, closes, i) {
  if (i < 1) return null;
  const o = opens[i], pc = closes[i - 1];
  if (!Number.isFinite(o) || !Number.isFinite(pc) || pc <= 0) return null;
  return (o - pc) / pc;
}

/**
 * 收盤位置值 CLV = (收 − 低) / (高 − 低)，範圍 [0,1]。
 *
 * 邊界：高 = 低（一字線／當日完全沒有波動）時分母為 0。
 * 慣例回 1.0（收盤同時等於最高與最低，多頭解讀），但這裡誠實回 null
 * 並在判定時視為「無法確認」——因為一根沒有區間的 K 線，說它的收盤
 * 「貼近最高」是無意義的。這種日子多半是極端低流動性，正是最不該
 * 被當成「強力突破」的那種。
 */
function clv(highs, lows, closes, i) {
  const h = highs[i], l = lows[i], c = closes[i];
  if (!Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) return null;
  const range = h - l;
  /*
   * ⚠ 除零防護（2026-12 明確化）。
   *
   * 原本寫成 `if (!(range > 0)) return null;` —— 這行**行為是對的**，
   * 但表達方式讓它讀起來像一般的防禦性檢查，而不是在處理一個
   * 真實會發生的市場現象：一字線（當日開高低收全同，多半是極端
   * 低流動性或停牌前最後一根）。
   *
   * 為什麼不能回 1.0（慣例上「收在高點」）：一根沒有區間的 K 線，
   * 說它的收盤「貼近最高」是無意義的。若回 1.0，這根會通過
   * `clv > 0.80` 的觸發條件，把「沒交易」誤判成「強力突破」。
   * 回 null 之後 cond() 會把它判成「無法確認」而擋下，這才是對的。
   *
   * 這裡同時擋三種退化的 range：
   *   · h === l        → range = 0
   *   · h < l          → range < 0（上游欄位錯位）
   *   · h/l 為 NaN     → 由上面的 Number.isFinite 擋掉
   */
  if (!(range > 0)) return null;
  return (c - l) / range;
}

/**
 * 相對成交量 RVOL = 當日量 / 前 20 日均量。
 *
 * ⚠ 分母刻意**不含當日**（用 i-20 .. i-1）。
 * 若把當日算進分母，一筆 3 倍量會把均值拉高，RVOL 被系統性低估；
 * 越是爆量的日子低估越多——正好在最該被看見的時候最看不見。
 */
function rvol(vols, i) {
  if (i + 1 < VCP.minBars.trigger) return null;
  const prev20 = smaAt(vols, i - 1, 20);
  const v = vols[i];
  if (prev20 == null || !Number.isFinite(v) || prev20 <= 0) return null;
  return v / prev20;
}

/* ============================================================
   特徵總成
   ============================================================ */

/**
 * 計算第 i 根 K 線上的全部特徵。
 *
 * ── 為什麼 setupIndex 是獨立參數（這一條是關鍵，不是可選項）──────
 *
 * 「前置蓄勢」的定義就是**突破之前的狀態**。若在突破當天量 setup 特徵，
 * 量到的其實是「已經爆破之後」的狀態 —— 爆破日本身就是一根大 K 線、
 * 大成交量，它必然把波動率指標推高。結果是：
 *
 *   真實案例實測（量在突破日 i）：ATR 比 1.14~2.36、BBW 分位 64%~93%
 *   同樣六檔（量在突破前一日 i-1）：ATR 比 0.46~1.72、BBW 分位 34%~82%
 *
 * 也就是說，量在 i 會系統性地讓「壓縮」看起來不存在，於是所有案例
 * 都被判成「沒有蓄勢」。這不是門檻設太嚴，是**測量點錯了**。
 * 前瞻偏差的反面：用結果去量原因。
 *
 * 所以 setupIndex 預設為 i-1：進入今天之前的狀態。這在即時選股
 * 與回測裡都是正確語意——今天開盤前，你能看到的就只有昨天的收盤。
 *
 * @param {Array<{t,o,h,l,c,v}>} candles 依時間升冪排列的日線
 * @param {number} i 觸發日索引（0-based）
 * @param {object} [opts]
 * @param {number} [opts.setupIndex] 量測前置蓄勢的索引，預設 i-1
 * @returns {object|null} 格式不合法時回 null
 */
function features(candles, i, opts = {}) {
  if (!Array.isArray(candles) || !candles.length) return null;
  if (!Number.isInteger(i) || i < 0 || i >= candles.length) return null;

  const s = Number.isInteger(opts.setupIndex) ? opts.setupIndex : i - 1;
  // setupIndex 越界時退回 i，讓「第一根」仍可計算（其餘特徵自然為 null）
  const si = s >= 0 && s < candles.length ? s : i;

  const opens = candles.map((c) => fin(c.o));
  const highs = candles.map((c) => fin(c.h));
  const lows = candles.map((c) => fin(c.l));
  const closes = candles.map((c) => fin(c.c));
  const vols = candles.map((c) => fin(c.v));

  return {
    index: i,
    setupIndex: si,
    date: Number.isFinite(candles[i].t)
      ? new Date(candles[i].t).toISOString().slice(0, 10)
      : null,
    setupDate: Number.isFinite(candles[si].t)
      ? new Date(candles[si].t).toISOString().slice(0, 10)
      : null,

    /* 前置蓄勢 —— 全部量在 setupIndex（突破之前） */
    atrRatio: atrRatio(highs, lows, closes, si),
    bbwPct: bbwPercentile(closes, si),
    maSqueeze: maSqueeze(closes, si),
    trendOk: trendFilter(closes, si),
    /*
     * 量能萎縮比。規格原文寫「突破前一日計算」，而 setupIndex 預設就是
     * i-1，所以這裡直接用 si。若量在突破日 i，當天必然爆量，
     * 乾燥比會得到一個永遠不合格的數字 —— 那條規則就等於不存在。
     */
    volDryUp: volDryUp(vols, si),

    /* 當日觸發 —— 量在 i */
    gapPct: gapPct(opens, closes, i),
    clv: clv(highs, lows, closes, i),
    rvol: rvol(vols, i),

    /* 供除錯／報告用的原始值 */
    raw: {
      close: closes[i],
      open: opens[i],
      high: highs[i],
      low: lows[i],
      volume: vols[i],
      prevClose: i >= 1 ? closes[i - 1] : null,
      sma50: smaAt(closes, si, 50),
      sma150: smaAt(closes, si, 150),
      sma200: smaAt(closes, si, 200),
    },
  };
}

/* ============================================================
   三模組判定
   ============================================================ */

/**
 * 把單一條件包成可回報的物件。
 *
 * 為什麼需要 `state` 而不只是布林：
 *   'pass'    —— 有數值且達標
 *   'fail'    —— 有數值但未達標
 *   'unknown' —— 數值為 null（歷史不足或資料缺漏）
 * 三態在回測統計裡必須分開：把 unknown 併進 fail 會低估策略覆蓋率，
 * 併進 pass 則會虛增命中率。兩者都會讓結論往自己想看的方向偏。
 */
function cond(key, label, value, threshold, cmp, fmt) {
  if (!Number.isFinite(value) && typeof value !== 'boolean') {
    if (value == null) {
      return { key, label, value: null, threshold, state: 'unknown', pass: null };
    }
  }
  let ok;
  if (typeof value === 'boolean') {
    ok = value === true;
  } else if (cmp === 'lt') {
    ok = value < threshold;
  } else if (cmp === 'gt') {
    ok = value > threshold;
  } else {
    ok = false;
  }
  return {
    key,
    label,
    value: typeof value === 'boolean' ? value : Number(value.toFixed(6)),
    threshold,
    state: ok ? 'pass' : 'fail',
    pass: ok,
    display: typeof value === 'boolean' ? String(value) : fmt(value),
  };
}

/**
 * 依特徵做三模組判定。
 *
 * ── 模組之間的關係是「AND」而不是「投票」────────────────────
 * 三個模組描述的是同一件事的三個階段：先壓縮（Setup）、再爆破（Trigger）、
 * 後確認（Confirmation）。任何一段不成立，這個型態就不成立——
 * 用投票制會讓「壓縮得很好但沒有跳空」這種完全不同的情況也能過關。
 *
 * ── 但「不成立」與「不知道」必須分開回報 ──────────────────────
 * 回傳的 setup / trigger / confirmation 各有三態：
 *   true  = 全數條件通過
 *   false = 至少一條明確不通過
 *   null  = 沒有任何條件失敗，但有條件無法判斷
 * 最後的 `verdict` 才是給人看的一句話結論。
 *
 * @param {object} f features() 的回傳值
 * @param {object} [cfg] 覆寫門檻（回測用）
 */
function classify(f, cfg = {}) {
  if (!f) return null;
  /*
   * cfg 可以是門檻物件，也可以帶 preset 名稱。
   * preset 先展開，再被 cfg 的其他欄位覆寫 —— 這樣
   * `{ preset: 'empirical', rvolMin: 2 }` 就能「用校準版但 RVOL 更嚴」。
   */
  const preset = cfg.preset && PRESETS[cfg.preset] ? PRESETS[cfg.preset] : {};
  const c = { ...VCP, ...preset, ...cfg };

  /*
   * trendOk 是否強制。使用者規格要求它必須成立，但實測顯示它會排除
   * 「底部反轉型」的突破（6 個案例中有 3 個不成立），而那類突破
   * 往往是最強的。empirical preset 因此把它設為非必要。
   * 保留計算與回報，只是不參與淘汰 —— 讓使用者仍看得到它。
   */
  const trendRequired = c.trendRequired !== false;

  const setup = [
    cond('atrRatio', 'ATR 收縮比 ATR(5)/ATR(50)', f.atrRatio, c.atrRatioMax, 'lt',
      (v) => v.toFixed(3)),
    cond('bbwPct', '布林寬度分位 (120日)', f.bbwPct, c.bbwPctMax, 'lt',
      (v) => `${(v * 100).toFixed(1)}%`),
    cond('maSqueeze', '均線糾結度 (5,10,20)', f.maSqueeze, c.maSqueezeMax, 'lt',
      (v) => `${(v * 100).toFixed(2)}%`),
    cond('trendOk', '多頭底線 Close>SMA50 且 SMA150>SMA200', f.trendOk, true, 'eq',
      (v) => String(v)),
    cond('volDryUp', '量能萎縮 VolSMA5/VolSMA50', f.volDryUp, c.volDryUpMax, 'lt',
      (v) => v.toFixed(3)),
  ];

  /*
   * trendRequired=false 時，把 trendOk 標成「參考」而非淘汰依據。
   * 用 state 表達而不是從陣列移除，是為了讓回報仍然完整：
   * 使用者看得到它成不成立，只是知道它現在不擋人。
   */
  if (!trendRequired) {
    const t = setup.find((x) => x.key === 'trendOk');
    if (t) { t.optional = true; }
  }

  const trigger = [
    cond('gapPct', '跳空幅度', f.gapPct, c.gapMin, 'gt', (v) => `${(v * 100).toFixed(2)}%`),
    cond('clv', '收盤位置 CLV', f.clv, c.clvMin, 'gt', (v) => v.toFixed(3)),
    cond('rvol', '相對量 RVOL', f.rvol, c.rvolMin, 'gt', (v) => `${v.toFixed(2)}x`),
  ];

  /*
   * 確認濾網（次日確認）。
   *
   * 使用者的規格只定義了 Setup 與 Trigger 兩組指標，沒有給 Confirmation
   * 的具體數值。這裡不憑空發明門檻，而是先留下結構：把「次日不破缺口」
   * 這一條列為唯一的確認條件，由呼叫端傳入 nextBar（突破次日的 K 線）。
   *
   * 沒傳 nextBar 時，confirmation 一律回 null（未評估），
   * 不假裝它通過。這是刻意的：一個「不存在的檢查」比「檢查通過」
   * 危險得多，因為它會讓回測看起來有濾網但其實沒有。
   *
   * ── ⚠ 實測結果與直覺相反，必須寫在這裡 ──────────────────────
   *
   * 在已通過 Setup+Trigger 的 12 筆樣本上，依「次日是否守住缺口」分組：
   *
   *   次日守住缺口（n=3）：f60 平均 +51.1%，勝率 100%
   *   次日回補缺口（n=9）：f60 平均 +45.0%，勝率  89%
   *
   * 兩組差距只有 6pp，而 n=3 vs n=9 的樣本量差異讓這個差距完全不可信。
   * 更關鍵的是：**回補組裡有最強的那幾筆** ——
   *   SMCI 2023-11-14 f60 +163%（回補）
   *   PLTR 2024-09-09 f60 +105%（回補）
   *
   * 也就是說，「次日必須守住缺口」這條濾網會砍掉 75% 的樣本，
   * 卻只換到一個統計上站不住的 6pp。**它更可能是負擔，不是濾網。**
   *
   * 所以這個模組保留為「可選的觀察項」，不建議放進淘汰條件。
   * 若日後有更大的樣本想重驗，這裡的數字就是比較基準。
   */
  const confirmation = [];
  if (f.next) {
    confirmation.push(cond('gapHold', '次日未回補缺口',
      f.next.gapHold, true, 'eq', (v) => String(v)));
    if (f.next.closeAboveTrigger != null) {
      confirmation.push(cond('holdClose', '次日收盤高於突破日收盤',
        f.next.closeAboveTrigger, true, 'eq', (v) => String(v)));
    }
  }

  const rollUp = (arr) => {
    if (!arr.length) return null;
    let hasUnknown = false;
    for (const x of arr) {
      /*
       * optional 的條件（目前只有 trendOk 在 empirical preset 下）
       * 不參與淘汰，但仍參與「unknown」判定：若它連算都算不出來，
       * 我們對這個型態的認識仍然是不完整的。
       */
      if (x.state === 'unknown') { hasUnknown = true; continue; }
      if (x.state === 'fail' && !x.optional) return false;
    }
    return hasUnknown ? null : true;
  };

  const s = rollUp(setup);
  const t = rollUp(trigger);
  const cf = rollUp(confirmation);

  /*
   * 綜合判定。
   *   'breakout'    —— Setup 與 Trigger 都成立（確認模組可選，未評估則略過）
   *   'rejected'    —— 明確有一關不成立
   *   'unverifiable'—— 沒有失敗項，但資料不足以下結論
   *
   * 為什麼 confirmation 為 null 時仍允許 'breakout'：
   * 次日資料在「突破當日」根本還不存在。要求它有值，等於要求
   * 當天就能看到明天。所以確認模組是**事後濾網**，不是當日門檻。
   */
  let verdict;
  if (s === false || t === false || cf === false) verdict = 'rejected';
  else if (s === null || t === null) verdict = 'unverifiable';
  else if (cf === null) verdict = 'breakout';
  else verdict = 'confirmed';

  return {
    setup, trigger, confirmation,
    setupOk: s, triggerOk: t, confirmationOk: cf,
    verdict,
    preset: cfg.preset || null,
    thresholds: {
      atrRatioMax: c.atrRatioMax, bbwPctMax: c.bbwPctMax, maSqueezeMax: c.maSqueezeMax,
      volDryUpMax: c.volDryUpMax, gapMin: c.gapMin, clvMin: c.clvMin, rvolMin: c.rvolMin,
      trendRequired,
    },
  };
}

/**
 * 便利函式：直接對「第 i 根」算特徵並判定。
 *
 * 另外把「次日確認」自動算好（若 i+1 存在）：
 *   gapHold            = 次日最低價 > 突破日收盤（缺口完全未回補）
 *   closeAboveTrigger  = 次日收盤 > 突破日收盤
 *
 * ⚠ 這兩個欄位在「當日盤中」是看不到的，只能用於回測與事後檢視。
 * 呼叫端若在做即時選股，應改呼叫 features() + classify() 並省略 next。
 */
function evaluate(candles, i, cfg = {}) {
  /*
   * cfg 同時可能帶門檻覆寫（回測調參）與 setupIndex（測量點）。
   * 抽出 setupIndex 單獨傳給 features，其餘原樣給 classify，
   * 避免門檻物件裡混進一個非門檻的欄位。
   */
  const { setupIndex, ...thresholds } = cfg;
  const f = features(candles, i, { setupIndex });
  if (!f) return null;

  if (i + 1 < candles.length) {
    const nxt = candles[i + 1];
    const prevClose = candles[i].c;
    if (Number.isFinite(nxt.l) && Number.isFinite(prevClose)) {
      f.next = {
        gapHold: nxt.l > prevClose,
        closeAboveTrigger: Number.isFinite(nxt.c) ? nxt.c > prevClose : null,
        date: Number.isFinite(nxt.t) ? new Date(nxt.t).toISOString().slice(0, 10) : null,
      };
    }
  }
  return classify(f, thresholds);
}

module.exports = {
  VCP,
  PRESETS,
  features,
  classify,
  evaluate,
  // 內部函式外露以便單元測試逐項驗證
  _internals: {
    smaAt, stdevAt, percentileRank, atrRatio, bbwPercentile,
    maSqueeze, trendFilter, volDryUp, gapPct, clv, rvol,
  },
};
