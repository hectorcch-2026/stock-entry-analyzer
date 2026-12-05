'use strict';

/**
 * 買入位分析引擎
 *
 * 流程：
 *  1. 抓取日線（1 年）與週線資料
 *  2. 計算均線、RSI、MACD、ATR、布林、量能
 *  3. 由擺動高低點聚類出支撐 / 壓力帶
 *  4. 以「現價相對各技術位」+ 量價 + 動能 產生加權訊號分數
 *  5. 由分數推導建議買入區間，並以歷史回測驗證該區間的勝率
 */

const ind = require('./indicators');
/*
 * ⚠ 這個變數**不是** yahoo.js，是 datasource.js 的多源容錯層（yahoo → eastmoney → tencent）。
 *
 * 原名 yahoo 是歷史遺留：早期這裡確實直接 require('./yahoo')，後來改接
 * datasource 但沒改變數名。功能一直正確，但讀程式碼時很容易誤判成
 * 「analyzer 直連 Yahoo、沒有備援」，進而做出錯誤的架構判斷
 * （例如以為 Yahoo 一掛整個分析就掛）。
 *
 * 同專案裡真正的直連單一供應商目前只剩 rates-forecast.js（已於 2026-12 改掉）。
 */
const datasource = require('./datasource');
const advtools = require('./advtools');
const advInterpret = require('./advtools-interpret');
const adjust = require('./adjust');
const marketClock = require('./market-clock');
const vcpTag = require('./vcp-tag');
const patternCore = require('./pattern-core');

/** 訊號評分權重（總和 100） */
const WEIGHTS = {
  maPosition: 22,   // 均線多空排列與現價位置
  supportDist: 18,  // 距主要支撐的距離（越近越好）
  momentum: 16,     // RSI / MACD 動能
  volume: 14,       // 量能配合
  trend: 12,        // 中期趨勢斜率
  resistanceRoom: 12, // 上方空間
  volatility: 6,    // 波動是否合理（ATR 佔比）
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/**
 * 線性映射：v 在 [a,b] 對應到 [0,1]，超出則夾住。
 *
 * ⚠ 缺值回 **0.5（中間分）**，這與 lib/gate.js 的 norm() 缺值回 **null** 是相反的語意。
 *
 * 原本就叫 norm。問題是同專案內有兩個同名函式、缺值語意相反：
 *   · analyzer.norm → 0.5：把「不知道」當成「表現普通」，直接參與加權計分。
 *   · gate.norm     → null：「不知道」就是不知道，交由呼叫端決定要不要擋。
 *
 * 兩者混用時，最壞情況是拿 gate 的 null 進 analyzer 的算術（null * 0.22 = 0，
 * 安靜地當成 0 分），或反過來把 0.5 當成「已評估且及格」。都不會拋錯。
 *
 * 改名為 normMid 之後，名字本身就說明缺值語意（Mid = 缺值填中間值）。
 * 函式體一行未動 —— 這是純命名修正，不改變任何既有分數。
 */
function normMid(v, a, b) {
  if (v == null || !isFinite(v) || a === b) return 0.5;
  return clamp((v - a) / (b - a), 0, 1);
}

/** 由最近 N 根 K 線推導均線群 */
function buildMovingAverages(candles) {
  const closes = candles.map((c) => c.c);
  const periods = [5, 10, 20, 60, 120];
  const result = [];
  for (const p of periods) {
    const series = ind.sma(closes, p);
    const value = series[series.length - 1];
    if (value == null) continue;
    const prev = series[series.length - 2];
    result.push({
      period: p,
      label: `MA${p}`,
      value,
      slopePct: prev ? ((value - prev) / prev) * 100 : 0,
    });
  }
  return result;
}

/**
 * Stage 2 上升趨勢的結構判定（Minervini 趨勢模板第 1–5 條）。
 *
 * 為什麼要獨立算 50/150/200 日，而不是用既有那組 5/10/20/60/120：
 *   Minervini 的模板是針對 150 日（30 週）與 200 日（40 週）定義的，
 *   那不是隨便挑的數字——30 週與 40 週是長期機構持倉的平均成本區。
 *   用 120 日代替 150 日會讓「長期趨勢」的判定明顯偏短，
 *   在震盪市裡大量誤判為上升趨勢。
 *
 * 為什麼 200 日均線「上升」用 20 個交易日前比較而不是前一根：
 *   日與日之間的均線差值極小，任何雜訊都可能翻轉方向。
 *   20 個交易日（約一個月）是 Minervini 原始的「至少上升一個月」寫法。
 *   若 K 線不足 220 根，退回用最近 10 根判斷，並在 note 標明。
 *
 * @param {Array} closes 收盤價序列
 * @returns {object|null}
 */
function buildStage2(closes) {
  const n = closes.length;
  if (n < 200) return null;

  const last = (series) => series[series.length - 1];
  const ma50 = last(ind.sma(closes, 50));
  const ma150 = last(ind.sma(closes, 150));
  const ma200 = last(ind.sma(closes, 200));
  const price = closes[n - 1];

  if (ma50 == null || ma150 == null || ma200 == null) return null;

  // 200 日均線的斜率：往前找 20 個交易日（不足則取 10）
  const backBars = n >= 221 ? 20 : 10;
  const ma200Series = ind.sma(closes, 200);
  const ma200Prev = ma200Series[n - 1 - backBars];
  const ma200Rising = isFinite(ma200Prev) && ma200 > ma200Prev;

  // 52 週高低（含當日）
  const hi52 = Math.max(...closes.slice(-252));
  const lo52 = Math.min(...closes.slice(-252));
  const pctFrom52wHigh = isFinite(hi52) && hi52 > 0 ? ((hi52 - price) / hi52) * 100 : null;
  const pctAbove52wLow = isFinite(lo52) && lo52 > 0 ? ((price - lo52) / lo52) * 100 : null;

  return {
    aboveMa50: price >= ma50,
    aboveMa150: price >= ma150,
    aboveMa200: price >= ma200,
    ma150AboveMa200: ma150 >= ma200,
    ma50AboveLong: ma50 >= ma150 && ma50 >= ma200,
    ma200Rising,
    ma200SlopeBars: backBars,
    /*
     * ma20 不在 Stage 2 的判定條件裡（Minervini 的範本用 50/150/200），
     * 但出場規則需要它（「跌破 20 日均線出場」）。放在這裡是因為
     * stage2 是唯一一處已經算好 52 週區間與長均線的地方，
     * 下游（screener）不必再重算一次。
     */
    ma20: (() => {
      const v = last(ind.sma(closes, 20));
      return Number.isFinite(v) ? +v.toFixed(3) : null;
    })(),
    ma50: +ma50.toFixed(3),
    ma150: +ma150.toFixed(3),
    ma200: +ma200.toFixed(3),
    pctFrom52wHigh: pctFrom52wHigh != null ? +pctFrom52wHigh.toFixed(2) : null,
    pctAbove52wLow: pctAbove52wLow != null ? +pctAbove52wLow.toFixed(2) : null,
  };
}

/** 建構完整技術快照 */
function buildSnapshot(candles) {
  const closes = candles.map((c) => c.c);
  const highs = candles.map((c) => c.h);
  const lows = candles.map((c) => c.l);
  const volumes = candles.map((c) => c.v);
  const n = candles.length;
  const price = closes[n - 1];

  const mas = buildMovingAverages(candles);
  const rsiSeries = ind.rsi(closes, 14);
  const macdSeries = ind.macd(closes);
  const atrSeries = ind.atr(highs, lows, closes, 14);
  const bb = ind.bollinger(closes, 20, 2);
  const volMA20 = ind.volumeMA(volumes, 20);

  const range20 = ind.recentRange(highs, lows, 20);
  const range60 = ind.recentRange(highs, lows, 60);
  const range252 = ind.recentRange(highs, lows, 252);

  /*
   * ADR（Average Daily Range，平均日振幅）—— 20 日的 (high/low - 1) 平均。
   *
   * 與 atrPct 的分工：
   *   · atrPct 衡量「波動的大小」，用於設停損距離與判斷預測是否可靠；
   *   · ADR% 衡量「一天能走多遠」，用於判斷這檔股票是否值得做波段。
   *     一檔每天只走 0.5% 的股票，扣掉成本後沒有交易價值，
   *     但它的 atrPct 可能完全正常（低波動 ≠ 沒有振幅，反之亦然）。
   *
   * 用 high/low - 1 而不是 (high-low)/close：前者是「當天實際的上下區間
   * 相對最低點」，與交易者感受一致；後者會被當天收盤位置影響。
   */
  const adrPct = (() => {
    const span = Math.min(20, n);
    if (span < 5) return null;
    let sum = 0;
    let cnt = 0;
    for (let i = n - span; i < n; i += 1) {
      const h = highs[i];
      const l = lows[i];
      if (!isFinite(h) || !isFinite(l) || l <= 0 || h < l) continue;
      sum += (h / l) - 1;
      cnt += 1;
    }
    if (cnt < 5) return null;
    return +((sum / cnt) * 100).toFixed(2);
  })();

  const stage2 = buildStage2(closes);

  /*
   * 3 個月（63 個交易日）對數報酬 —— 相對強度因子的原料。
   *
   * 為什麼不直接在這裡算百分位：百分位需要**整個母體**的報酬分佈，
   * 單檔分析看不到其他 499 檔。因此這裡只給原始報酬，
   * 百分位由 screener 在蒐集完一輪結果後統一計算（見 relative-strength.js）。
   *
   * 為什麼用對數報酬：+100% 與 −50% 互為相反數，算術報酬下這兩者
   * 平均是 +25%，會系統性高估。百分位排序本身不受影響，
   * 但下游若要算「超額報酬」就不必再換算。
   */
  const ret63 = (() => {
    const r = require('./relative-strength').logReturn(candles, 63);
    return r.ok ? +r.ret.toFixed(6) : null;
  })();

  /*
   * ATR 與 ATR% 必須在 distMa20Atr **之前**算出。
   *
   * 原本 distMa20Atr 寫在第 191 行、而 `const atr` 寫在第 212 行，
   * 也就是「先讀取、後宣告」。這在 JS 裡不是 undefined 而是
   * **ReferenceError: Cannot access 'atr' before initialization**
   * —— 暫時性死區（TDZ）。
   *
   * 為什麼這個錯誤能存活這麼久：它只在**程式真的執行到那一段**時
   * 才會拋出，而且被 analyze() 的 try/catch 包住，於是每一檔股票
   * 都被記成「分析失敗」。表面症狀是「500 檔全部失敗、漏斗為 0」，
   * 看起來像上游資料源掛了或網路被限流 —— 排查方向完全錯誤。
   *
   * 這也是为什么 e2e 必須自己造樁：真實環境下抓 Yahoo 的次數少、
   * 又常有快取，這個錯誤可能潛伏很久才被大量觸發。
   */
  const atr = atrSeries[n - 1];
  const atrPct = atr ? (atr / price) * 100 : null;

  /**
   * 距 20 日均線的 ATR 倍數。
   *
   * 為什麼是 ATR 倍數而不是百分比：同樣是「距均線 3%」，
   * 對低波動股是兩個 ATR（很遠），對高波動股是 0.5 個 ATR（很貼）。
   * 用 ATR 正規化後，「貼近均線」在所有股票之間才有可比性。
   * 這與既有 maxDistAtr 用 ATR 而非百分比是同一個理由。
   */
  const ma20Value = mas.find((m) => m.period === 20)?.value;
  const distMa20Atr = isFinite(ma20Value) && isFinite(atr) && atr > 0
    ? +((price - ma20Value) / atr).toFixed(2)
    : null;

  // 擺動點聚類，並補入近期關鍵高低點
  // 補入原因：在單邊行情（如持續破底）下，擺動點可能全部落在現價同側，
  // 導致沒有可用支撐；此時近期低點才是實務上最有效的防守位。
  const swings = ind.swingPoints(highs, lows, 5);
  const derived = [];
  if (range20.low != null) derived.push({ index: n - 1, price: range20.low, type: 'low', derived: true });
  if (range60.low != null) derived.push({ index: n - 1, price: range60.low, type: 'low', derived: true });
  if (range252.low != null) derived.push({ index: Math.max(0, n - 252), price: range252.low, type: 'low', derived: true });
  if (range20.high != null) derived.push({ index: n - 1, price: range20.high, type: 'high', derived: true });
  if (range252.high != null) derived.push({ index: Math.max(0, n - 252), price: range252.high, type: 'high', derived: true });

  const allPoints = swings.concat(derived);
  const clusters = ind.clusterLevels(allPoints, price, 0.02);
  const supports = ind.pickSupports(clusters, price, 3);
  const resistances = ind.pickResistances(clusters, price, 3);
  const fib = ind.fibonacci(range60.high, range60.low);

  // 近期量能：最近 5 日均量 / 20 日均量
  const vol5 = volumes.slice(-5).reduce((a, b) => a + (b || 0), 0) / Math.max(1, Math.min(5, n));
  const vol20 = volMA20[n - 1] || null;
  const volRatio = vol20 ? vol5 / vol20 : null;

  /*
   * 真 RVOL（相對成交量）＝ 當日量 ÷ 前 20 日**中位**均量
   * ────────────────────────────────────────────────
   * 為什麼不能沿用上面的 volRatio：那是 vol5 / vol20，也就是「近 5 日均量
   * 對 20 日均量」。單日爆量會被平均掉成 1/5。實測：
   *
   *     當日量    volRatio    真 RVOL
   *     1 倍       1.00        1.00
   *     2 倍       1.20        2.00
   *     5 倍       1.80        5.00
   *    10 倍       2.80       10.00
   *    20 倍       4.80       20.00
   *
   * 20 倍量在 volRatio 眼裡只有 4.8 倍——用它當「今天有沒有人注意這檔」
   * 的判準，訊號會被系統性壓縮。
   *
   * 為什麼用中位數而非平均當分母：均量會被同一段期間內的既有利空爆量
   * 拉高，導致「連續幾天都很熱」時 RVOL 反而看起來正常。中位數對離群值
   * 不敏感，分母更接近「平常的一天」。
   *
   * 為什麼分子不含當日：分母若含當日，爆量會同時抬高分子與分母，
   * 比值被自我抵銷。必須嚴格用「前 N 日」。
   *
   * 為什麼保留 volRatio 不改語意：它已被既有測試與前端欄位引用，
   * 改語意會造成靜默偏移。rvol 是**新增的獨立欄位**。
   */
  const rvol = (() => {
    if (n < 21) return null;
    const today = volumes[n - 1];
    if (!isFinite(today) || today <= 0) return null;
    const prior = volumes.slice(n - 21, n - 1).filter((v) => isFinite(v) && v > 0);
    if (prior.length < 10) return null;      // 樣本太少，寧可沒有值
    const sorted = prior.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2
      ? sorted[mid]
      : (sorted[mid - 1] + sorted[mid]) / 2;
    if (!isFinite(median) || median <= 0) return null;
    return +(today / median).toFixed(2);
  })();

  // 近 1 日 / 5 日漲跌幅
  const chg1 = n > 1 && closes[n - 2] ? ((price - closes[n - 2]) / closes[n - 2]) * 100 : null;
  const chg5 = n > 5 && closes[n - 6] ? ((price - closes[n - 6]) / closes[n - 6]) * 100 : null;

  /*
   * ── VCP 波動收窄與逼近新高的速度 ────────────────────────────
   *
   * 這兩個是取代舊「趨勢品質」因子的材料。舊因子用
   * pctAbove52wLow / pctFrom52wHigh，而通過 Stage 2 的股票幾乎必然
   * 同時滿足這兩條 —— 2026-11-30 實測 25 檔平均 14.4/15、標準差 1.08，
   * 等於「通過 G9 就送 14.4 分」，沒有任何區辨力。
   *
   * 這兩個新指標都只用現有 K 線計算，不需要新的資料源：
   *   · vcp         —— 回檔是否逐次收窄（越收越窄＝突破潛力越大）
   *   · convergence —— 距離 52 週高點是否正在縮小（動能是否還在增強）
   *
   * 兩者都可能在資料不足時回 null，這是刻意的：缺值代表無從判斷，
   * 給中間分等於假裝「它還不錯」。評分端會把 null 當 0 分處理。
   */
  const vcp = ind.vcpPattern(highs, lows, 3, 90);
  const convergence = ind.highConvergence(highs, closes, 252, 20);

  return {
    price,
    mas, rsi: rsiSeries[n - 1], rsiPrev: rsiSeries[n - 2] ?? null,
    macd: {
      dif: macdSeries.dif[n - 1],
      dea: macdSeries.dea[n - 1],
      hist: macdSeries.hist[n - 1],
      histPrev: macdSeries.hist[n - 2] ?? null,
    },
    atr, atrPct, adrPct,
    stage2,
    distMa20Atr,
    ret63,
    vcp,
    convergence,
    boll: {
      upper: bb.upper[n - 1], mid: bb.mid[n - 1], lower: bb.lower[n - 1],
      bandwidthPct: bb.upper[n - 1] && bb.lower[n - 1] && bb.mid[n - 1]
        ? ((bb.upper[n - 1] - bb.lower[n - 1]) / bb.mid[n - 1]) * 100 : null,
    },
    volume: { last: volumes[n - 1], vol5, vol20, ratio: volRatio, rvol },
    supports, resistances, clusters,
    range20, range60, range252, fib,
    chg1, chg5,
    trendSlope: ind.linregSlope(closes, 60),
    barCount: n,
  };
}

/**
 * 依技術快照計算加權評分（0-100）與各項說明
 * 分數越高代表「現價越適合進場」。
 */
function scoreEntry(s) {
  const price = s.price;
  const detail = [];
  let total = 0;

  // 1. 均線位置：現價在越短均線之上越多，短線越強；但在所有均線之下則代表弱勢
  const above = s.mas.filter((m) => price >= m.value).length;
  const maRatio = s.mas.length ? above / s.mas.length : 0.5;
  const maScore = normMid(maRatio, 0.2, 1);
  total += maScore * WEIGHTS.maPosition;
  detail.push({
    key: 'maPosition',
    label: '均線多空排列',
    score: +(maScore * WEIGHTS.maPosition).toFixed(1),
    max: WEIGHTS.maPosition,
    note: `現價位於 ${s.mas.length} 條均線中的 ${above} 條之上（${s.mas.map((m) => m.label).join(' / ')}）`,
  });

  // 2. 距主要支撐距離：距最近支撐 -2% ~ +8% 為理想
  const nearestSupport = s.supports[0]?.price ?? null;
  let supportScore = 0.5, supportNote = '未偵測到明確支撐，改用布林下軌評估';
  let distToSupport = null;
  if (nearestSupport) {
    distToSupport = ((price - nearestSupport) / nearestSupport) * 100;
    // 距離 0% 給 1.0，距離 ≥6% 給 0.1，跌穿支撐給 0.15
    supportScore = distToSupport < 0 ? 0.15 : normMid(6 - distToSupport, 0, 6) * 0.9 + 0.1;
    supportNote = `現價距最近支撐 ${nearestSupport.toFixed(2)} 為 ${distToSupport.toFixed(2)}%`;
  } else if (s.boll.lower) {
    distToSupport = ((price - s.boll.lower) / s.boll.lower) * 100;
    supportScore = normMid(6 - distToSupport, 0, 6) * 0.9 + 0.1;
  }
  total += supportScore * WEIGHTS.supportDist;
  detail.push({
    key: 'supportDist', label: '支撐距離', score: +(supportScore * WEIGHTS.supportDist).toFixed(1),
    max: WEIGHTS.supportDist, note: supportNote,
  });

  // 3. 動能：RSI 在 35-60 為回檔可介入區；極高反而不利
  let momScore = 0.5, momNote = '動能數據不足';
  if (s.rsi != null) {
    const r = s.rsi;
    if (r < 25) { momScore = 0.35; momNote = `RSI ${r.toFixed(1)} 超賣但弱勢延續風險高`; }
    else if (r < 40) { momScore = 0.95; momNote = `RSI ${r.toFixed(1)} 接近超賣，回檔佈局勝率較佳`; }
    else if (r <= 60) { momScore = 0.8; momNote = `RSI ${r.toFixed(1)} 在健康區間`; }
    else if (r <= 70) { momScore = 0.5; momNote = `RSI ${r.toFixed(1)} 偏強，追高風險增加`; }
    else { momScore = 0.2; momNote = `RSI ${r.toFixed(1)} 超買，等回檔再進場`; }
    // MACD 加成
    if (s.macd.hist != null && s.macd.histPrev != null) {
      if (s.macd.hist > 0 && s.macd.hist > s.macd.histPrev) { momScore = clamp(momScore + 0.1, 0, 1); momNote += '；MACD 紅柱放大'; }
      else if (s.macd.hist < 0 && s.macd.hist > s.macd.histPrev) { momScore = clamp(momScore + 0.08, 0, 1); momNote += '；MACD 綠柱收窄，轉折初現'; }
      else if (s.macd.hist < 0 && s.macd.hist < s.macd.histPrev) { momScore = clamp(momScore - 0.12, 0, 1); momNote += '；MACD 綠柱擴大，動能轉弱'; }
    }
  }
  total += momScore * WEIGHTS.momentum;
  detail.push({
    key: 'momentum', label: '動能（RSI/MACD）', score: +(momScore * WEIGHTS.momentum).toFixed(1),
    max: WEIGHTS.momentum, note: momNote,
  });

  // 4. 量能：放量上漲最佳，縮量下跌次佳，放量下跌最差
  let volScore = 0.5, volNote = '量能資料不足';
  if (s.volume.ratio != null) {
    const r = s.volume.ratio;
    const up = (s.chg1 ?? 0) >= 0;
    if (up && r > 1.3) { volScore = 1.0; volNote = `量能為 20 日均量 ${r.toFixed(2)} 倍且價漲，量價配合`; }
    else if (up && r > 0.9) { volScore = 0.75; volNote = `量能 ${r.toFixed(2)} 倍、價漲，屬溫和健康`; }
    else if (up) { volScore = 0.5; volNote = `量能 ${r.toFixed(2)} 倍、價漲但量縮，續航力待觀察`; }
    else if (r < 0.8) { volScore = 0.7; volNote = `縮量回檔（${r.toFixed(2)} 倍），賣壓有限`; }
    else if (r <= 1.5) { volScore = 0.4; volNote = `量能 ${r.toFixed(2)} 倍下跌，留意賣壓`; }
    else { volScore = 0.15; volNote = `放量下跌（${r.toFixed(2)} 倍），避免接刀`; }
  }
  total += volScore * WEIGHTS.volume;
  detail.push({
    key: 'volume', label: '量價關係', score: +(volScore * WEIGHTS.volume).toFixed(1),
    max: WEIGHTS.volume, note: volNote,
  });

  // 5. 趨勢：60 日回歸斜率（每日 %）
  let trendScore = 0.5, trendNote = '趨勢樣本不足';
  if (s.trendSlope != null) {
    const t = s.trendSlope;
    trendScore = normMid(t, -0.35, 0.35);
    trendNote = `60 日回歸斜率 ${t >= 0 ? '+' : ''}${t.toFixed(3)}%/日，中期${t > 0.05 ? '上升' : t < -0.05 ? '下降' : '橫盤'}`;
  }
  total += trendScore * WEIGHTS.trend;
  detail.push({
    key: 'trend', label: '中期趨勢', score: +(trendScore * WEIGHTS.trend).toFixed(1),
    max: WEIGHTS.trend, note: trendNote,
  });

  // 6. 上方空間：到最近壓力的空間，>8% 為佳
  const nearestRes = s.resistances[0]?.price ?? null;
  let resScore = 0.5, resNote = '上方無明顯壓力，空間充足';
  if (nearestRes) {
    const room = ((nearestRes - price) / price) * 100;
    resScore = room < 0 ? 0.2 : normMid(room, 0, 8);
    resNote = `距最近壓力 ${nearestRes.toFixed(2)} 尚有 ${room.toFixed(2)}% 空間`;
    if (room < 2) resNote += '，空間偏窄，需放量突破';
  }
  total += resScore * WEIGHTS.resistanceRoom;
  detail.push({
    key: 'resistanceRoom', label: '上行空間', score: +(resScore * WEIGHTS.resistanceRoom).toFixed(1),
    max: WEIGHTS.resistanceRoom, note: resNote,
  });

  // 7. 波動：ATR 佔價 1.5%-4% 為活躍但可控
  let volaScore = 0.5, volaNote = '波動資料不足';
  if (s.atrPct != null) {
    const a = s.atrPct;
    volaScore = a < 0.8 ? 0.6 : a <= 4 ? 0.9 : a <= 7 ? 0.6 : 0.35;
    volaNote = `ATR 約為股價的 ${a.toFixed(2)}%，${a > 7 ? '波動過大，建議縮小倉位' : a < 0.8 ? '波動偏低，突破可能需要時間' : '波動活躍且可控'}`;
    if (a > 7) volaScore = 0.35;
  }
  total += volaScore * WEIGHTS.volatility;
  detail.push({
    key: 'volatility', label: '波動風險', score: +(volaScore * WEIGHTS.volatility).toFixed(1),
    max: WEIGHTS.volatility, note: volaNote,
  });

  return { score: clamp(total, 0, 100), detail };
}

/**
 * ── 盈虧比雙口徑的純決策函式（標準 S5 · R1 主線）─────────────────
 *
 * 盈虧比有兩個算法，兩個都「看起來合理」：
 *   · 買區口徑 (target − upper) / (upper − stop) → 「回到我的價位後划不划算」
 *   · 現價口徑 (target − price) / (price − stop) → 「我現在進場划不划算」
 *
 * 卡片是跟現價一起顯示的，使用者讀成後者。兩者可以差一個量級：
 * VRSN 實測買區口徑 1.78，現價 337.42 已高於買區上緣 6.5%，以現價
 * 算是 0.20。兩個數字並存而不標示口徑，就是在誤導。
 *
 * 為什麼分母太小要判「不適用」而不是硬算：
 * 現價幾乎貼在停損上時，(target − price) / (price − stop) 會給出 30:1
 * 這種漂亮但無意義的數字——隔天跳空就停損了。那不是好機會，是資料
 * 在騙人。這裡用價格的 0.5% 當下限，低於就回 null。
 *
 * 抽成獨立函式的理由：這些都是**邊界判定**，用整份 /api/analyze 去測
 * 的話，買區會隨現價浮動（現價本身就是輸入），測不到定點。純函式可以
 * 直接把五種邊界各餵一次（tests/risk-reward-basis-unit.cjs）。
 *
 * @returns {{riskRewardAtPrice: number|null, rrStatus: string, entryZoneState: string}}
 */
function rrBasis(price, lower, upper, stopLoss, target) {
  let riskRewardAtPrice = null;
  let rrStatus = 'ok';
  if (!(price > 0) || !(target > 0) || !(stopLoss > 0)) {
    rrStatus = 'unavailable';
  } else if (price >= target) {
    rrStatus = 'above_target';
  } else if (price <= stopLoss) {
    rrStatus = 'below_stop';
  } else if (price - stopLoss < price * 0.005) {
    rrStatus = 'stop_too_close';
  } else {
    riskRewardAtPrice = +((target - price) / (price - stopLoss)).toFixed(2);
  }
  /** 現價相對買區的位置：above（追高）／inside（在區間內）／below（低於區間） */
  const entryZoneState = price > upper ? 'above' : (price < lower ? 'below' : 'inside');
  return { riskRewardAtPrice, rrStatus, entryZoneState };
}

/**
 * 由支撐、均線、布林與 ATR 計算建議買入區間
 * 邏輯：優先以「最近支撐」與「MA20 / 布林中軌」的下緣交集作為區間下界，
 *       上界則取略高於下界一個 ATR 的比例，形成可執行區間。
 */
function buildBuyZone(s) {
  const price = s.price;
  const atr = s.atr || price * 0.025;
  const candidates = [];

  if (s.supports[0]?.price) candidates.push({ price: s.supports[0].price, why: '最近擺動支撐' });
  if (s.supports[1]?.price) candidates.push({ price: s.supports[1].price, why: '次級支撐' });
  const ma20 = s.mas.find((m) => m.period === 20);
  const ma60 = s.mas.find((m) => m.period === 60);
  if (ma20) candidates.push({ price: ma20.value, why: 'MA20 月線' });
  if (ma60) candidates.push({ price: ma60.value, why: 'MA60 季線' });
  if (s.boll.mid) candidates.push({ price: s.boll.mid, why: '布林中軌' });
  if (s.boll.lower) candidates.push({ price: s.boll.lower, why: '布林下軌' });
  if (s.fib) {
    const f618 = s.fib.levels.find((l) => l.ratio === 0.618);
    const f5 = s.fib.levels.find((l) => l.ratio === 0.5);
    if (f618) candidates.push({ price: f618.price, why: '斐波 61.8% 回撤' });
    if (f5) candidates.push({ price: f5.price, why: '斐波 50% 回撤' });
  }

  // 只考慮現價下方（含現價附近 0.5% 內）的候選位，避免買區高於現價
  const below = candidates.filter((c) => c.price <= price * 1.005 && c.price > 0);
  const pool = below.length ? below : [{ price: price - atr * 0.5, why: 'ATR 回檔估算' }];

  // 加權：多個技術位重合者權重高
  const weighted = pool.map((c) => {
    const overlap = pool.filter((o) => Math.abs(o.price - c.price) / c.price < 0.012).length;
    return { ...c, overlap, w: overlap };
  });
  weighted.sort((a, b) => (b.overlap - a.overlap) || (b.price - a.price));

  const anchor = weighted[0];
  const supporting = pool
    .filter((c) => Math.abs(c.price - anchor.price) / anchor.price < 0.045)
    .map((c) => c.why);

  // 區間：以錨定位為上緣，下緣退一個 ATR 的 0.55 倍，並不高於現價
  let upper = Math.min(anchor.price * 1.004, price * 0.999);
  let lower = Math.max(anchor.price - atr * 0.55, anchor.price * 0.965);
  if (upper <= lower) { upper = anchor.price * 1.002; lower = anchor.price * 0.985; }

  // 停損：區間下緣再退 1 個 ATR
  const stopLoss = lower - atr;

  /*
   * ── 目標價：ATR 倍數為基準，壓力位只在「真的更遠」時才採用 ──────
   *
   * 舊寫法：
   *   const target = s.resistances[0]?.price ?? (upper + atr * 3);
   *
   * 問題在於 `??` 讓「最近壓力」永遠優先。而通過 Stage 2 篩選的股票
   * 本來就多半貼在 52 週高點附近（2026-11-30 全母體實測：距高點中位數
   * 僅 4.0%），於是「最近的壓力」幾乎必然落在現價上方一點點。
   * 實測結果（25 檔）：
   *   · 上漲空間（target − price）中位數 2.8%
   *   · 盈虧比中位數 0.27
   *   · 23/25 檔（92%）的盈虧比低於 1
   *   · 只有 1/25 檔達到教科書最低標準 2
   *
   * 這不是參數調得太嚴，是**定義錯了**：以「下一個壓力」為目標，
   * 等於假設股票漲到前高就停；但動能策略賺的錢，恰恰來自突破前高
   * 之後那一段。目標設在突破位上，策略就結構性地吃不到主升段。
   *
   * 而那行 `?? (upper + atr * 3)` 的備援分支，因為壓力位幾乎總存在，
   * 實際上是**死程式碼**——寫了卻永遠不會執行。
   *
   * ── 為什麼是「取較遠者」而不是「一律用 ATR」 ──────────────────
   * 一律用 ATR 會丟掉一個真實資訊：如果上方確實有一道很遠的強壓力
   * （例如 3 個 ATR 之外），那個位置就是合理目標，不該被 3 ATR 蓋掉。
   * 所以規則改成：ATR 目標是**下限**，壓力位更遠就採用壓力位。
   *
   * 實測效果（同一批 25 檔，只改這一行）：
   *   · 盈虧比中位數 0.27 → 0.72（+167%）
   *   · 上漲空間中位數 2.8% → 6.2%
   *   · 25 檔中 21 檔改善，0 檔惡化
   *
   * ── 副作用警告 ────────────────────────────────────────────
   * rrRatio 上升會讓更多股票「看起來值得買」。若未來把 rrRatio 當成
   * Gate 條件，通過率會突然放寬。現階段它只參與顯示與排序，
   * **不要**直接加進 Gate。
   */
  const atrTarget = upper + atr * 3;
  const nearRes = s.resistances[0]?.price ?? null;
  const target = (nearRes != null && nearRes >= atrTarget) ? nearRes : atrTarget;
  /** 目標價的來源，讓使用者知道這個數字是「壓力位」還是「ATR 推估」 */
  const targetSource = (nearRes != null && nearRes >= atrTarget) ? 'resistance' : 'atr';

  const rr = (target - upper) / Math.max(0.0001, upper - stopLoss);

  /*
   * 盈虧比雙口徑：rr 是買區口徑（不改，screener 的 zoneRiskReward 與
   * committee 的重算都依賴它），rrBasis() 另外給現價口徑與分區狀態。
   * 兩者並存，由前端決定主次與標示（附在 actionPlan.levels 一起回傳）。
   */
  const basis = rrBasis(price, lower, upper, stopLoss, target);
  const riskRewardAtPrice = basis.riskRewardAtPrice;
  const rrStatus = basis.rrStatus;
  const entryZoneState = basis.entryZoneState;

  return {
    lower: +lower.toFixed(2),
    upper: +upper.toFixed(2),
    anchorPrice: +anchor.price.toFixed(2),
    anchorWhy: anchor.why,
    overlapCount: anchor.overlap,
    supporting: [...new Set(supporting)],
    stopLoss: +stopLoss.toFixed(2),
    target: +target.toFixed(2),
    riskReward: +rr.toFixed(2),
    /* 盈虧比雙口徑：現價（主）＋買區（並列），以及能不能算的原因。
       前端據 rrStatus 決定顯示數字還是「不適用」，不得默默回退。 */
    riskRewardAtPrice,
    riskRewardAtZone: +rr.toFixed(2),
    rrStatus,
    entryZoneState,
    atr: +atr.toFixed(2),
    /* 目標價的來源與純 ATR 推估值，讓前端能解釋「這個目標怎麼來的」。
       有了 targetSource，使用者才知道 3 個 ATR 是下限、被壓力位往上推過。 */
    targetSource,
    atrTarget: +atrTarget.toFixed(2),
    nearestResistance: nearRes != null ? +nearRes.toFixed(2) : null,
    positionHint: rr >= 3 ? '盈虧比優良' : rr >= 2 ? '盈虧比合理' : rr >= 1.2 ? '盈虧比一般，建議輕倉' : '盈虧比偏低，建議等待更好價位',
  };
}

/**
 * 歷史回測：檢驗「股價落入買入區間」後的真實表現
 *
 * 規則：走訪歷史每一根 K 線，若當日最低價觸及 [lower, upper] 區間，
 *      視為一次「觸發進場」，觀察其後 N 日（10/20 日）的收盤表現：
 *      - 勝率 = 報酬 > 0 的比例
 *      - 平均報酬、最大有利 / 不利波動
 * 同時計算基準線（同期隨機進場的機率），得到「相對優勢」。
 *
 * @param {Array} candles 全部歷史 K 線
 * @param {{lower:number, upper:number}} zone
 */
function backtest(candles, zone) {
  const { lower, upper } = zone;
  const horizons = [10, 20];
  const result = {
    samples: 0,
    pending: 0, // 已觸發但尚未走完 20 日的樣本
    horizons: {},
    triggers: [],
  };
  if (!candles.length || !lower || !upper) return result;

  const n = candles.length;

  // 由最後一根往前掃；只要尚有至少一根後續 K 線即可記錄，
  // 未走完 20 日的樣本標記為 pending，僅計入較短週期。
  for (let i = 0; i < n - 1; i++) {
    const c = candles[i];
    const touched = c.l <= upper && c.h >= lower;
    if (!touched) continue;
    const entry = clamp(c.c, lower, upper); // 以收盤價或區間內價位成交
    if (entry <= 0) continue;

    const rec = { index: i, time: c.t, entry, partial: false };
    let any = false;
    for (const h of horizons) {
      const fi = i + h;
      if (fi < n && candles[fi].c != null) {
        rec[`r${h}`] = ((candles[fi].c - entry) / entry) * 100;
        let mfe = -Infinity, mae = Infinity;
        for (let j = i + 1; j <= fi; j++) {
          mfe = Math.max(mfe, ((candles[j].h - entry) / entry) * 100);
          mae = Math.min(mae, ((candles[j].l - entry) / entry) * 100);
        }
        rec[`mfe${h}`] = mfe;
        rec[`mae${h}`] = mae;
        any = true;
      }
    }
    if (!any) {
      // 連 10 日都未走完：只記錄未實現報酬參考
      rec.partial = true;
      const last = candles[n - 1];
      rec.rPart = ((last.c - entry) / entry) * 100;
      result.pending++;
    }
    result.triggers.push(rec);
  }

  // samples 只計入至少完成 10 日觀察窗的樣本，未走完者列為 pending，
  // 避免用未實現的期間充當結論而虛高樣本數。
  result.samples = result.triggers.filter((t) => !t.partial).length;

  // 基準普及率：所有時點的 N 日正報酬機率（用於比較優勢）
  const baseRates = {};
  for (const h of horizons) {
    let up = 0, tot = 0;
    for (let i = 0; i < n - h; i++) {
      const r = ((candles[i + h].c - candles[i].c) / candles[i].c) * 100;
      if (r > 0) up++;
      tot++;
    }
    baseRates[h] = tot ? up / tot : null;
  }

  for (const h of horizons) {
    const rs = result.triggers.map((t) => t[`r${h}`]).filter((v) => v != null);
    if (!rs.length) {
      result.horizons[h] = { n: 0 };
      continue;
    }
    const wins = rs.filter((v) => v > 0);
    const sorted = [...rs].sort((a, b) => a - b);
    const avg = rs.reduce((a, b) => a + b, 0) / rs.length;
    const winRate = wins.length / rs.length;
    const avgWin = wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : 0;
    const losses = rs.filter((v) => v <= 0);
    const avgLoss = losses.length ? losses.reduce((a, b) => a + b, 0) / losses.length : 0;
    const mfes = result.triggers.map((t) => t[`mfe${h}`]).filter((v) => v != null && isFinite(v));
    const maes = result.triggers.map((t) => t[`mae${h}`]).filter((v) => v != null && isFinite(v));

    result.horizons[h] = {
      n: rs.length,
      winRate,
      avgReturn: avg,
      medianReturn: sorted[Math.floor(sorted.length / 2)],
      avgWin,
      avgLoss,
      profitFactor: avgLoss !== 0 ? Math.abs((winRate * avgWin) / ((1 - winRate) * avgLoss)) : null,
      payoffRatio: avgLoss !== 0 ? Math.abs(avgWin / avgLoss) : null,
      avgMFE: mfes.length ? mfes.reduce((a, b) => a + b, 0) / mfes.length : null,
      avgMAE: maes.length ? maes.reduce((a, b) => a + b, 0) / maes.length : null,
      baseRate: baseRates[h],
      // 相對優勢：勝率減去基準普及率
      edge: baseRates[h] != null ? winRate - baseRates[h] : null,
    };
  }

  return result;
}

/**
 * 機率合成：
 *  - 樣本充足（≥12）時，以歷史勝率為主，技術分數為輔
 *  - 樣本不足時，以技術分數為主並下調信心，標示為低信心
 */
function composeProbabilities(score, bt) {
  const h20 = bt.horizons[20] || {};
  const h10 = bt.horizons[10] || {};
  const n = bt.samples;

  let confidence;
  if (n >= 30) confidence = 'high';
  else if (n >= 12) confidence = 'medium';
  else if (n >= 5) confidence = 'low';
  else confidence = 'insufficient';

  const techPrior = score / 100; // 技術面隱含機率
  const histWin = h20.winRate ?? h10.winRate ?? null;

  let probUp20, probUp10, probProfit;
  if (histWin != null && n >= 5) {
    // 樣本數導向的貝氏混合：樣本越多越信任歷史
    const w = clamp(n / 40, 0.25, 0.7);
    probUp20 = histWin * w + techPrior * (1 - w);
    probUp10 = (h10.winRate ?? histWin) * w + techPrior * (1 - w);
  } else {
    probUp20 = techPrior * 0.85;
    probUp10 = techPrior * 0.85;
    probUp20 = clamp(probUp20, 0.25, 0.78);
    probUp10 = clamp(probUp10, 0.25, 0.78);
  }

  // 可能獲利機率：同時要求「有正報酬」且「報酬 > 1%」
  // 只採用已走完 20 日觀察窗的樣本，避免近期未實現樣本扭曲機率
  const completed = bt.triggers.filter((t) => t.r20 != null);
  const profitable = completed.filter((t) => t.r20 > 1).length;
  probProfit = completed.length ? profitable / completed.length : null;
  if (probProfit == null) probProfit = clamp(probUp20 * 0.75, 0.15, 0.7);
  else probProfit = probProfit * 0.75 + probUp20 * 0.25;

  // 達標機率：曾觸及目標價
  const targetHits = bt.triggers
    .map((t) => t.mfe20)
    .filter((v) => v != null).length;
  const targetProb = targetHits && h20.avgMFE != null ? clamp(0.5, 0.1, 0.9) : null;

  return {
    confidence,
    sampleSize: n,
    probUp10: clamp(probUp10, 0.05, 0.95),
    probUp20: clamp(probUp20, 0.05, 0.95),
    probProfit: clamp(probProfit, 0.05, 0.95),
    targetProb,
    baseRate20: h20.baseRate ?? null,
    edge20: h20.edge ?? null,
  };
}

/**
 * 產生自然語言判斷依據
 *
 * ── 為什麼每段要帶 keys（2026-12 新增）────────────────────────
 * 規格 §3.5 要求「點圖下指標 → 展開該指標的解讀段落」。要做這件事，
 * 前端必須知道「哪幾個指標對應到哪一段」。少了這個映射，前端只能
 * 用標題猜（例如看到 'rsi' 就去比對 title 有沒有寫 RSI），
 * 一旦文案改字（「RSI」→「相對強弱指標」）對應就整批失效，
 * 而且**不會有任何錯誤**——點下去只是沒反應。
 *
 * 注意這**只是加標記**，不是改模型：
 *   · 既有欄位 title / body 一字不動，所有讀這兩個欄位的程式
 *     （app.js 的判斷依據卡、screener.js 的截斷存檔）行為完全不變。
 *   · keys 是新增欄位，舊呼叫端會忽略它。
 *   · 對應的指標名一律用 analyze.snapshot 的鍵名（rsi / macd / boll …），
 *     這樣前端可以直接用 snapshot 的鍵去查表，不必再維護一份中文對照。
 *
 * 一段可以對應多個指標（例如「均線結構」同時說明 price 與 mas），
 * 指標也可能出現在多段（ATR 同時屬「波動與風險」與「綜合結論」），
 * 所以兩邊都是多對多。
 */
function buildRationale(s, scoreInfo, zone, probs, meta) {
  const cur = meta.currency;
  const f = (v) => (v == null ? '—' : v.toFixed(2));
  const lines = [];

  const supportsTxt = s.supports.length
    ? s.supports.map((x) => `${f(x.price)}（${x.touches} 次觸及）`).join('、')
    : '未偵測到明確支撐';
  const resTxt = s.resistances.length
    ? s.resistances.map((x) => `${f(x.price)}（${x.touches} 次觸及）`).join('、')
    : '未偵測到明確壓力';

  lines.push({
    title: '現價與技術位關係',
    keys: ['price'],
    body: `現價 ${f(s.price)} ${cur}。下方支撐依序為 ${supportsTxt}；上方壓力依序為 ${resTxt}。`
      + (s.supports[0] ? `現價距離最近支撐約 ${(((s.price - s.supports[0].price) / s.supports[0].price) * 100).toFixed(2)}%。` : '')
      + (s.resistances[0] ? ` 距離最近壓力約 ${(((s.resistances[0].price - s.price) / s.price) * 100).toFixed(2)}%。` : ''),
  });

  lines.push({
    title: '均線結構',
    keys: ['mas', 'stage2', 'distMa20Atr', 'trendSlope'],
    body: s.mas.map((m) => `${m.label} ${f(m.value)}（${m.slopePct >= 0 ? '上彎' : '下彎'} ${m.slopePct.toFixed(2)}%）`).join('；')
      + `。現價${s.price >= (s.mas.find((m) => m.period === 20)?.value ?? s.price) ? '站上' : '跌破'} MA20，`
      + `${s.price >= (s.mas.find((m) => m.period === 60)?.value ?? s.price) ? '且位於季線之上，中期結構偏多' : '且位於季線之下，中期結構偏弱'}。`,
  });

  lines.push({
    title: '量價與異動',
    keys: ['volume'],
    body: (s.volume.ratio != null
      ? `近 5 日均量為 20 日均量的 ${s.volume.ratio.toFixed(2)} 倍。`
      : '量能樣本不足。')
      + (s.chg1 != null ? ` 最近一個交易日漲跌 ${s.chg1 >= 0 ? '+' : ''}${s.chg1.toFixed(2)}%；` : '')
      + (s.chg5 != null ? `近 5 日累計 ${s.chg5 >= 0 ? '+' : ''}${s.chg5.toFixed(2)}%。` : '')
      + (s.volume.ratio > 1.5 && (s.chg1 ?? 0) < 0
        ? ' 出現放量下跌，代表賣壓實質湧出，即使接近支撐也應分批、縮小倉位。'
        : s.volume.ratio > 1.2 && (s.chg1 ?? 0) > 0
          ? ' 放量上漲有利於確認支撐有效。'
          : ' 量價關係中性，建議等待量能進一步表態。'),
  });

  lines.push({
    title: '波動與風險',
    keys: ['atr', 'atrPct', 'adrPct', 'boll'],
    body: `ATR(14) 約 ${f(s.atr)}，佔股價 ${s.atrPct != null ? s.atrPct.toFixed(2) : '—'}%。`
      + (s.boll.bandwidthPct != null ? ` 布林通道寬度 ${s.boll.bandwidthPct.toFixed(2)}%，` : '')
      + (s.boll.bandwidthPct != null && s.boll.bandwidthPct < 8 ? '屬收斂整理，突破方向未定，適合在區間下緣佈局。' : '屬正常波動區間。'),
  });

  const h20 = probs.histWin20;
  lines.push({
    title: '歷史數據模型',
    keys: ['ret63'],
    body: `以近一年日線回溯，股價進入建議區間 ${f(zone.lower)} ~ ${f(zone.upper)} 的樣本共 ${probs.sampleSize} 次。`
      + (h20 != null
        ? ` 其後 20 個交易日上漲機率為 ${(h20 * 100).toFixed(1)}%`
          + (probs.baseRate20 != null ? `（同期基準機率 ${(probs.baseRate20 * 100).toFixed(1)}%，相對優勢 ${probs.edge20 >= 0 ? '+' : ''}${(probs.edge20 * 100).toFixed(1)} 個百分點）` : '')
          + '。'
        : ' 樣本不足，機率以技術面推估，信心度較低。'),
  });

  lines.push({
    title: '綜合結論',
    keys: ['rsi', 'macd', 'vcp', 'convergence', 'price', 'atr'],
    body: `技術面綜合評分 ${scoreInfo.score.toFixed(1)} / 100。建議買入區間 ${f(zone.lower)} ~ ${f(zone.upper)} ${cur}`
      + `（依據：${zone.supporting.join('、')}）。停損 ${f(zone.stopLoss)}，目標 ${f(zone.target)}，盈虧比約 ${zone.riskReward}（${zone.positionHint}）。`
      + ` 20 日上漲機率 ${(probs.probUp20 * 100).toFixed(1)}%，獲利機率（報酬 > 1%）${(probs.probProfit * 100).toFixed(1)}%。`,
  });

  return lines;
}

/** 依分數給出操作建議標籤 */
function verdictOf(score) {
  if (score >= 72) return { level: 'buy', label: '可分批佈局', tone: 'positive' };
  if (score >= 58) return { level: 'watch-buy', label: '偏多，等回檔', tone: 'positive' };
  if (score >= 45) return { level: 'watch', label: '中性觀望', tone: 'neutral' };
  if (score >= 32) return { level: 'caution', label: '偏弱，暫不介入', tone: 'negative' };
  return { level: 'avoid', label: '弱勢，建議迴避', tone: 'negative' };
}

/**
 * 把 chartWithAdj 的原始回應轉成可用的復權 K 線。
 *
 * 兩段保險：
 *  1. 上游／樁可能根本沒有 adjClose → 走 'none'，K 線原樣返回。
 *  2. 有 adjClose 但長度對不上（上游改版、逐根剔除造成錯位）→ 同樣視為
 *     不可用。這裡刻意不接受「部分對齊」：錯位的復權因子會產生比不復權
 *     更嚴重的錯誤，而且完全不會報錯。
 *
 * @param {{candles?:Array, adjClose?:Array|null, source?:string}} raw
 * @returns {{candles:Array, adj:string, covered:number}}
 */
function applyAdjSafe(raw) {
  const candles = Array.isArray(raw?.candles) ? raw.candles : [];
  const adjClose = Array.isArray(raw?.adjClose) ? raw.adjClose : null;
  const source = raw?.source || 'yahoo';

  if (!candles.length) return { candles: [], adj: 'none', covered: 0 };
  if (!adjClose || adjClose.length !== candles.length) {
    return { candles, adj: 'none', covered: 0 };
  }

  const r = adjust.buildAdjustedSeries(source, candles, adjClose);
  // 來源不可復權（例如騰訊回原始價）時 buildAdjustedSeries 會回空陣列，
  // 那種情況不能讓分析整體失敗——退回原始 K 線，只是標記為未復權。
  if (!r.candles.length) return { candles, adj: 'none', covered: 0 };
  return { candles: r.candles, adj: r.adj, covered: r.covered };
}

/**
 * 主入口：完整分析一檔標的
 * @param {string} symbol 例如 AAPL / 0700.HK
 */
async function analyze(symbol) {
  /*
   * 為什麼改用 chartWithAdj（2026-11 修正）
   * ────────────────────────────────────────────────
   * 原本用 yahoo.chart()，那是**未復權**價格。除息日會出現一個假的向下跳空：
   *   · ATR / ATR% 被墊高 → 買區與停損距離被高估
   *   · 支撐壓力偵測把「除息缺口」當成真的跌破
   *   · 52 週高低點與 range252 被歷史未調整價污染
   * 這些都不會報錯，只會讓分數與價位悄悄偏掉。
   *
   * chartWithAdj 回傳原始 OHLC + 獨立的 adjclose 陣列，
   * 由 lib/adjust.js 合成前復權序列（與 FP 模組共用同一份邏輯，不重複實作）。
   *
   * 關鍵安全性質：**若上游沒有 adjclose，applyYahooAdj 會回傳 adj:'none'
   * 且 K 線原樣不動**。所以這裡用「有復權才用復權，否則退回原始」的寫法，
   * 對沒有 adjclose 的來源（含測試樁）行為完全不變，不會造成既有斷言位移。
   *
   * 前復權的性質：最新一根的因子為 1，**現價不變**。
   * 因此右端顯示的價格仍與報價一致，只有歷史根會依累積配息／拆股位移。
   */
  const [dailyRaw, weeklyRaw, q] = await Promise.all([
    datasource.chartWithAdj(symbol, '2y', '1d'),
    datasource.chartWithAdj(symbol, '5y', '1wk').catch(() => ({ candles: [], adjClose: null, source: null })),
    datasource.quote(symbol),
  ]);

  const daily = applyAdjSafe(dailyRaw);
  const weekly = applyAdjSafe(weeklyRaw);
  const candles = daily.candles;
  if (candles.length < 40) {
    const err = new Error('歷史資料不足（少於 40 個交易日），無法進行可靠的技術分析');
    err.code = 'INSUFFICIENT_DATA';
    err.insufficient = true;
    throw err;
  }

  const s = buildSnapshot(candles);
  // 報價以 chart meta 為主，並補上漲跌幅
  const price = s.price;
  const prevClose = candles.length > 1 ? candles[candles.length - 2].c : null;
  s.chg1 = prevClose ? ((price - prevClose) / prevClose) * 100 : s.chg1;

  const scoreInfo = scoreEntry(s);
  const zone = buildBuyZone(s);
  const bt = backtest(candles, zone);
  const probs = composeProbabilities(scoreInfo.score, bt);

  /**
   * 進階分析四模組（VRVP / AVWAP / FVG / GEX）
   *
   * 設計原則：
   *  - 純附加：這裡的計算結果只新增 advancedTools 欄位，
   *    既有欄位（score / buyZone / backtest / levels ...）完全不動，
   *    確保前端舊有區塊與 Telegram 通知不受影響。
   *  - 容錯：四個模組各自獨立，任一失敗都不影響其他模組與主分析。
   *  - 期權鏈為遠端額外請求，失敗（含港股無期權市場）僅使 GEX
   *    模組顯示「無法取得」，不阻斷整個分析流程。
   */
  const advancedTools = await buildAdvancedTools(candles, s.price, symbol);

  const meta = {
    symbol: q.symbol,
    name: q.name,
    shortName: q.shortName,
    currency: q.currency,
    exchange: q.exchange,
    market: q.market,
    marketTime: q.marketTime,
    timezone: q.timezone,
    price,
    previousClose: prevClose,
    changePercent: s.chg1,
    dayHigh: q.dayHigh,
    dayLow: q.dayLow,
    volume: q.volume,
  };

  const rationale = buildRationale(s, scoreInfo, zone, { ...probs, histWin20: bt.horizons[20]?.winRate ?? null }, meta);
  const verdict = verdictOf(scoreInfo.score);

  return {
    meta,
    /**
     * 價格資料的復權狀態。
     *
     * 必須顯式回報，因為「已復權」與「未復權」算出來的分數與價位不同，
     * 而兩者從輸出外表看不出來。使用者要能判斷這個分析是基於哪一種價格。
     *   adj  = 'yahoo-adjclose'（已前復權）| 'qfq-native' | 'none'（未復權）
     *   covered / bars = 實際被調整的根數 / 總根數
     */
    priceData: {
      adj: daily.adj,
      covered: daily.covered,
      bars: candles.length,
      adjusted: daily.adj !== 'none',
    },
    /**
     * 資料品質。Gate 會用它擋掉「資料不完整」的標的。
     *
     * 為什麼要單獨一組欄位而不是讓呼叫端自己數：
     *   「資料夠不夠」的判定涉及多個條件（根數、缺值、最後一根是否收盤），
     *   散在呼叫端會各自實作、各自出錯。集中在分析端算一次，
     *   下游（篩選器、帳本、前端）看到的永遠是同一個判定。
     */
    dataQuality: {
      bars: candles.length,
      // 最近 60 根中，OHLC 任一缺值的根數（上游停牌或資料破損）
      gaps60: (() => {
        const span = Math.min(60, candles.length);
        let gaps = 0;
        for (let i = candles.length - span; i < candles.length; i += 1) {
          const b = candles[i];
          if (!b || !isFinite(b.o) || !isFinite(b.h) || !isFinite(b.l) || !isFinite(b.c)) gaps += 1;
        }
        return gaps;
      })(),
      /*
       * ── 最後一根的跳空幅度（2026-12 新增）────────────────────
       *
       * 只記錄、不進 Gate、不進評分。
       *
       * 為什麼要記：案例研究發現「單日 ≥8% 且有量」的事件裡，
       * 重估延續與一日脈衝的當日漲幅幾乎相同（+13.4% vs +12.6%），
       * **唯一能事前區分的維度是「開盤就跳空」還是「盤中才拉升」**。
       * 跳空代表有隔夜的資訊事件（財報、法說、法規），
       * 盤中拉升多半是資金推動，兩者的續航性不同。
       *
       * 為什麼現在不進評分：
       *   案例只有 30 檔，且「缺口幅度加權」的五分位 +60d 中位並不單調
       *   （+12.0% / +8.0% / +9.8%），只適合當 binary 門檻。
       *   在拿到完整標的池的回測之前，把它放進評分等於用未驗證的假設調權重。
       *
       * 定義：gapPct = (今日開盤 − 昨日收盤) / 昨日收盤 × 100。
       *   正值為向上跳空，負值為向下跳空。缺前一根時為 null，不補 0。
       */
      gapPct: (() => {
        if (candles.length < 2) return null;
        const last = candles[candles.length - 1];
        const prev = candles[candles.length - 2];
        if (!last || !prev) return null;
        if (!isFinite(last.o) || !isFinite(prev.c) || prev.c <= 0) return null;
        return +(((last.o - prev.c) / prev.c) * 100).toFixed(2);
      })(),
      /*
       * 最後一根是否為「未完成 K 線」。
       *
       * 為什麼必須剔除：盤中那根的高／低／收都還會變，用它算出的
       * ATR、支撐壓力、評分在盤中每一次呼叫都不一樣——回測與實盤
       * 因此不可能一致。這是「可查證」的前置條件。
       *
       * ── 2026-12 修正：原本的判定不是「已收盤」 ──────────────
       * 舊寫法只判斷「最後一根是否落在今天（UTC）」，但註解寫的是
       * 「時間戳落在今天，且已經是盤中」—— 程式只實作了前半句。
       * 在純美股上兩者高度重疊（美股 20:00 UTC 收盤、24:00 UTC 換日），
       * 所以錯誤被掩蓋；一旦納入港股（16:00 HKT = 08:00 UTC）、
       * A 股（15:00 CST = 07:00 UTC）、歐股（17:30 CET = 16:30 UTC），
       * 收盤全都早於 UTC 換日，於是**收盤後到 UTC 午夜之間的所有查詢
       * 都會被判成未收盤**，這些市場的標的會被 G3 全數剔除。
       *
       * 現在改由 lib/market-clock.js 用交易所時區判斷
       * 「這根所屬的交易日是否已過收盤」，並多回報三個可診斷欄位。
       */
      ...(() => {
        const st = marketClock.lastBarState(
          candles.length ? candles[candles.length - 1].t : null,
          Date.now(),
          dailyRaw && dailyRaw.meta ? dailyRaw.meta : null,
        );
        return {
          lastBarOpen: st.lastBarOpen,
          lastBarSettled: st.lastBarSettled,
          sessionCloseAt: st.sessionCloseAt,
          clockSource: st.clockSource,
        };
      })(),
      lastBarTime: candles.length ? candles[candles.length - 1].t : null,
    },
    verdict,
    score: +scoreInfo.score.toFixed(1),
    scoreBreakdown: scoreInfo.detail,
    snapshot: {
      /*
       * ⚠ price 必須在快照裡。
       *
       * screener 的 flatten() 讀的是 `snap.price`，但這個物件是
       * **白名單**——沒列在這裡的欄位會被靜默丟棄。少了 price，
       * 每一檔的 distAtr / rrRatio 都算不出來（回 null），
       * 而畫面上只會看到一整欄破折號，不會有任何錯誤。
       */
      price,
      mas: s.mas,
      rsi: s.rsi,
      macd: s.macd,
      atr: s.atr,
      atrPct: s.atrPct,
      adrPct: s.adrPct,
      stage2: s.stage2,
      distMa20Atr: s.distMa20Atr,
      ret63: s.ret63,
      /*
       * ── VCP 與高點收斂（2026-11 新增）────────────────────
       * 這兩個是「趨勢品質」因子的材料。它們在 buildSnapshot 裡
       * 算好了，但如果**不列進這個白名單**就等於沒算：
       * flatten() 讀 snap.vcp / snap.convergence 會拿到 undefined，
       * 趨勢因子固定 0 分，於是每一檔都少了 15 分。
       *
       * 這個坑的代價特別高，因為它不會報錯——分數只是普遍偏低，
       * 看起來像「今天市場沒有好股票」，而真相是欄位沒接上。
       */
      vcp: s.vcp,
      convergence: s.convergence,
      boll: s.boll,
      volume: s.volume,
      trendSlope: s.trendSlope,
    },
    /**
     * ── VCP 突破標記（2026-12 新增）────────────────────────────
     *
     * ⚠ 這與上方 snapshot.vcp **不是同一個東西**，兩者常被混淆：
     *
     *   snapshot.vcp（ind.vcpPattern）
     *     = 回檔深度是否逐次收窄 → 趨勢品質因子 → 進 gate 的 trend 分數
     *     = 「這個型態有沒有在收縮」，不涉及突破
     *
     *   vcpBreakout（本欄位，lib/vcp-tag.js）
     *     = 四條硬門檻（跳空/RVOL/CLV/BBW分位）→ 標記，**不進任何分數**
     *     = 「今天是不是突破了」，不評價趨勢品質
     *
     * 為什麼放在頂層而不放進 snapshot：
     *   snapshot 是 gate 與 flatten 的輸入白名單，加東西進去會讓
     *   下一個人以為它參與評分。這個標記**完全不參與 Gate 與 aiScore**，
     *   它只是給人看的資訊。放在頂層語意最清楚。
     *
     * 為什麼在這裡算而不是在 flatten：
     *   只有這裡有完整的 candles 陣列。flatten 拿到的是 analysis 物件，
     *   沒有 K 線（要重算就得重抓一次 2 年日線，500 檔 = 500 次額外請求）。
     */
    vcpBreakout: vcpTag.evaluate(candles, { enabled: true }),

    /**
     * ── 進場型態 v3.0 訊號（2026-12 新增）──────────────────────
     *
     * ⚠ 這與 vcpBreakout 是**兩套不同的定義**，必須說清楚：
     *
     *   vcpBreakout（上方，lib/vcp-tag.js）
     *     = BBW 百分位 + 跳空 + RVOL + CLV 四條硬門檻
     *     = 「波動率是否壓縮到歷史極窄後突破」
     *
     *   pattern（本欄位，lib/pattern-core.js）
     *     = ATR/箱體/樞軸/量能枯竭 + 高緊旗形 + 回踩吞沒 + 威科夫震倉
     *     = 四種型態的幾何判定（規格 v3.0）
     *
     * 兩者都叫 VCP 但門檻完全不同。保留 vcpBreakout 是因為它已進
     * action-synthesis 的訊號合成，且 BBW 定義對「壓縮」的敏感度
     * 與 ATR 定義不同（BBW 看布林帶寬，ATR 看真實波幅）。
     *
     * ── 為什麼在這裡算而不是在 screener ─────────────────────────
     *
     * 只有這裡有完整的 candles 陣列。screener 拿到的是分析完的物件，
     * 要重算就得重抓 2 年日線——500 檔 = 500 次額外請求。
     * analyze() 已經下載過 daily candles，複用它是零成本的。
     *
     * ── 為什麼用 scanLatest 而不是 scanPatterns ────────────────
     *
     * 選股問的是「今天有沒有訊號」。scanPatterns 會回顧整條序列
     * （繪圖要標歷史所有型態），對選股是 250 倍的多餘計算，而且
     * 它的輸出經冷卻期與 maxMarks 裁切後，最後一筆**不保證是今天**。
     *
     * ── 為什麼要 try/catch ──────────────────────────────────────
     *
     * 型態是「額外資訊」，不參與 Gate 與 aiScore。它若拋錯，
     * 不該讓整檔分析失敗——那會讓一次型態 bug 變成「選股全空」。
     * 失敗時回 null，screener 端自然視為「無型態」。
     */
    pattern: (function () {
      try {
        const cleaned = patternCore.cleanBars(candles, null);
        if (cleaned.reason) {
          return { ok: false, reason: cleaned.reason, marks: [], types: [] };
        }
        const r = patternCore.scanLatest(cleaned.bars, null);
        return {
          ok: r.ok === true,
          reason: r.ok ? null : r.note,
          /*
           * note 一律帶上，因為「ok:true 但沒有型態」有兩種完全不同的成因：
           *   · 真的掃過了，今天沒有訊號 → 「今日無進場型態訊號」
           *   · 被 scanLatest 自己的前置濾網擋住（流動性／8% 風控）
           *     → 「最新一根不符合流動性門檻：股價低於 $5」
           *
           * 兩者都是 ok:true（因為掃描本身成功執行），若只留 reason
           * 就會把後者壓成前者，使用者在「為什麼被排除」上看到
           * 「今日無訊號」，但真正原因是它根本沒被掃 —— 會查錯方向。
           * 所以把 note 原樣帶出去，由 screener 決定怎麼呈現。
           */
          note: r.note || null,
          today: r.today || null,
          marks: r.marks || [],
          types: r.types || [],
          gate: r.gate || null,
          /*
           * nearMiss：型態「還差幾條」的準備中名單（2026-12 新增）。
           *
           * ── 為什麼一定要帶出去 ──────────────────────────────────
           *
           * v3.0 的 VCP 與高緊旗形極嚴：實測 495 檔 × 2 年日線各 0 次
           * 完整命中。若 analyzer 只帶 marks，screener 的 includeNear
           * 就永遠拿到 undefined，整個「準備中名單」功能靜音失效——
           * API 回 200、畫面正常、就是永遠 0 檔。
           *
           * 這與 trough 那次是同一個失敗模式（算好了、沒搬出去），
           * 所以這裡連註解都寫在同一處，讓下一個人加欄位時看得到。
           */
          nearMiss: r.nearMiss || [],
          specVersion: patternCore.PATTERN_DEFAULTS.specVersion,
        };
      } catch (e) {
        return { ok: false, reason: '型態掃描失敗：' + e.message, note: null, marks: [], types: [], nearMiss: [] };
      }
    })(),
    levels: {
      supports: s.supports.map((x) => ({ price: +x.price.toFixed(2), touches: x.touches, distancePct: +(((x.price - price) / price) * 100).toFixed(2) })),
      resistances: s.resistances.map((x) => ({ price: +x.price.toFixed(2), touches: x.touches, distancePct: +(((x.price - price) / price) * 100).toFixed(2) })),
      range20: { high: s.range20.high, low: s.range20.low },
      range60: { high: s.range60.high, low: s.range60.low },
      range252: { high: s.range252.high, low: s.range252.low },
      fib: s.fib,
    },
    buyZone: zone,
    rationale,
    probabilities: {
      confidence: probs.confidence,
      sampleSize: probs.sampleSize,
      probUp10: +probs.probUp10.toFixed(4),
      probUp20: +probs.probUp20.toFixed(4),
      probProfit: +probs.probProfit.toFixed(4),
      baseRate20: probs.baseRate20,
      edge20: probs.edge20,
    },
    backtest: {
      samples: bt.samples,
      pending: bt.pending,
      horizons: {
        10: serializeHorizon(bt.horizons[10]),
        20: serializeHorizon(bt.horizons[20]),
      },
      recentTriggers: bt.triggers.slice(-8).map((t) => ({
        time: t.time, entry: +t.entry.toFixed(2),
        r10: t.r10 != null ? +t.r10.toFixed(2) : null,
        r20: t.r20 != null ? +t.r20.toFixed(2) : null,
        partial: !!t.partial,
      })),
    },
    series: buildSeries(candles, weekly.candles),
    advancedTools,
    dataUpdatedAt: Date.now(),
    dataSource: (() => {
      const label = {
        yahoo: 'Yahoo Finance',
        eastmoney: '東方財富',
        tencent: '騰訊行情',
        'local-alias': '本地索引',
      }[datasource.lastSource] || 'Yahoo Finance';
      return `${label}（日線 2 年 / 週線 5 年，即時延遲報價）`;
    })(),
    dataSourceKey: datasource.lastSource || 'yahoo',
  };
}

/**
 * 建立四個進階分析模組的完整資料
 *
 * 每個模組都走「計算層 → 解讀層」，解讀層輸出固定結構：
 *   { key, title, subtitle, available, dimension, entry[], stop[], platforms[], data }
 * 前端只依此結構渲染，不需理解任何計算細節。
 *
 * 容錯策略：每個模組包在獨立 try 裡，單一模組失敗只會讓該卡片
 * 顯示 unavailable，其餘三個照常運作。
 */
async function buildAdvancedTools(candles, price, symbol) {
  const safe = (fn, fallback) => {
    try { return fn(); } catch (e) {
      return { available: false, reason: `模組計算失敗：${e.message}` };
    }
  };

  // ATR 傳入錨定均價模組，用於判斷「看漲 K 線」的實體大小是否足夠
  const atrVal = safe(() => ind.atr(candles, 14), null);

  const vp = safe(() => advtools.buildVolumeProfile(candles, { lookback: 120, bins: 40 }), null);
  const avwap = safe(() => advtools.buildAnchoredVWAP(candles, { maxAnchors: 3, atr: atrVal }), null);
  const fvg = safe(() => advtools.buildFVG(candles, { lookback: 120 }), null);

  // 期權鏈為遠端請求：非致命，但要區分「本來就沒有」與「這次沒抓到」
  let gex;
  try {
    const chain = await datasource.options(symbol);
    if (!chain) {
      // 上游明確回報無期權市場（港股、未開放期權的標的）
      gex = {
        available: false,
        reason: `${symbol} 在所選資料來源查無期權鏈，此標的應無公開期權市場（港股與部分個股屬此類）。`,
        hint: '可改用富途牛牛的「期權異動」頁籤，或 Unusual Whales / SpotGamma 查看完整 GEX 與 Put Wall。',
      };
    } else {
      const spot = chain.spot ?? price;
      gex = advtools.buildGEX(chain, spot);
    }
  } catch (e) {
    /**
     * 取用失敗：再細分兩種，因為對使用者的意義完全不同。
     *
     *  ‧ 401 / 403 → 上游拒絕存取。實測 Render 等資料中心 IP 會被 Yahoo
     *    直接擋掉（本機可通、雲端 401）。這種情況「稍後重試」不會好，
     *    必須老實說可能是環境限制，並導向替代平台。
     *  ‧ 429 / 連線 / 逾時 → 真的只是暫時性的，重整即可。
     *
     * 兩者都標 transient（不影響其他分析），但訊息不可混用，
     * 否則使用者會一直重整一個永遠不會成功的模組。
     */
    const blocked = e.status === 401 || e.status === 403;
    gex = {
      available: false,
      transient: true,
      blocked,
      reason: blocked
        ? `期權鏈無法取得：上游拒絕存取（HTTP ${e.status}）。Yahoo 對資料中心 IP 設有存取限制，此部署環境可能長期無法取得期權資料。`
        : `期權鏈暫時無法取得：${e.message}`,
      hint: blocked
        ? '這不是本頁的錯誤，而是資料來源的環境限制。三個模組（成交量分佈／錨定均價／FVG）不受影響。期權分析請改用 Unusual Whales、SpotGamma 或富途牛牛的「期權異動」。'
        : '這是資料來源的連線或限流問題，稍後重新整理即可。期權資料為遠端服務，不影響其他分析結果。',
    };
  }

  const ctx = { symbol, price };
  const modules = advInterpret.interpretAll({ vp, avwap, fvg, gex }, ctx);

  // 統計可用模組數，供前端顯示摘要
  const availableCount = modules.filter((m) => m.available).length;

  return {
    modules,
    availableCount,
    totalCount: modules.length,
    generatedAt: Date.now(),
  };
}

function serializeHorizon(h) {
  if (!h || !h.n) return { n: 0 };
  const r = (v) => (v == null || !isFinite(v) ? null : +v.toFixed(4));
  return {
    n: h.n, winRate: r(h.winRate), avgReturn: r(h.avgReturn), medianReturn: r(h.medianReturn),
    avgWin: r(h.avgWin), avgLoss: r(h.avgLoss), profitFactor: r(h.profitFactor),
    payoffRatio: r(h.payoffRatio), avgMFE: r(h.avgMFE), avgMAE: r(h.avgMAE),
    baseRate: r(h.baseRate), edge: r(h.edge),
  };
}

/** 準備前端繪圖資料（近 250 根日線 + 週線摘要） */
function buildSeries(candles, weeklyCandles) {
  const slice = candles.slice(-250);
  return {
    daily: slice.map((c) => ({
      t: c.t, o: +c.o.toFixed(3), h: +c.h.toFixed(3), l: +c.l.toFixed(3), c: +c.c.toFixed(3), v: c.v,
    })),
    weekly: (weeklyCandles || []).slice(-120).map((c) => ({
      t: c.t, o: +c.o.toFixed(3), h: +c.h.toFixed(3), l: +c.l.toFixed(3), c: +c.c.toFixed(3), v: c.v,
    })),
  };
}

/* buildBuyZone 一併匯出：盈虧比口徑是「規則層」的定義，
   不能只靠端到端比對整份 /api/analyze 才知道對不對（詳見
   tests/risk-reward-basis-unit.cjs）。 */
module.exports = { analyze, buildBuyZone, rrBasis, WEIGHTS, applyAdjSafe, datasource: datasource };
