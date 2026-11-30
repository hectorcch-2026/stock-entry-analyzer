'use strict';

/**
 * 技術指標計算模組（純函式，無外部依賴）
 * 所有輸入皆為由舊到新的時間序列陣列；輸出長度與輸入一致，資料不足處為 null。
 */

/** 簡單移動平均 */
function sma(values, period) {
  const out = new Array(values.length).fill(null);
  if (period <= 0) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    sum += v == null ? 0 : v;
    if (i >= period) sum -= values[i - period] == null ? 0 : values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** 指數移動平均 */
function ema(values, period) {
  const out = new Array(values.length).fill(null);
  const k = 2 / (period + 1);
  let prev = null;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null) { out[i] = prev; continue; }
    prev = prev == null ? v : v * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** 標準差（用於布林通道） */
function stdev(values, period, means) {
  const out = new Array(values.length).fill(null);
  for (let i = period - 1; i < values.length; i++) {
    const m = means[i];
    if (m == null) continue;
    let acc = 0;
    for (let j = i - period + 1; j <= i; j++) acc += Math.pow(values[j] - m, 2);
    out[i] = Math.sqrt(acc / period);
  }
  return out;
}

/** 相對強弱指標 RSI（Wilder 平滑） */
function rsi(closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= period) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  let avgGain = gain / period, avgLoss = loss / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const g = d > 0 ? d : 0, l = d < 0 ? -d : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

/** MACD（12,26,9） */
function macd(closes, fast = 12, slow = 26, signalPeriod = 9) {
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  const dif = closes.map((_, i) =>
    emaFast[i] == null || emaSlow[i] == null ? null : emaFast[i] - emaSlow[i]
  );
  const clean = dif.map((v) => (v == null ? 0 : v));
  const dea = ema(clean, signalPeriod);
  const hist = dif.map((v, i) =>
    v == null || dea[i] == null ? null : (v - dea[i]) * 2
  );
  return { dif, dea, hist };
}

/** 真實波幅 ATR（Wilder） */
function atr(highs, lows, closes, period = 14) {
  const out = new Array(closes.length).fill(null);
  const tr = [null];
  for (let i = 1; i < closes.length; i++) {
    tr.push(Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1])
    ));
  }
  if (closes.length <= period) return out;
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let prev = sum / period;
  out[period] = prev;
  for (let i = period + 1; i < closes.length; i++) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

/** 布林通道 */
function bollinger(closes, period = 20, mult = 2) {
  const mid = sma(closes, period);
  const sd = stdev(closes, period, mid);
  const upper = mid.map((m, i) => (m == null || sd[i] == null ? null : m + mult * sd[i]));
  const lower = mid.map((m, i) => (m == null || sd[i] == null ? null : m - mult * sd[i]));
  return { upper, mid, lower, sd };
}

/** 成交量移動平均 */
function volumeMA(volumes, period = 20) {
  return sma(volumes.map((v) => (v == null ? 0 : v)), period);
}

/**
 * 擺動高低點（swing high / low）
 * 以左右各 lookback 根作為確認窗，回傳由舊到新的 {index, price, type}
 */
function swingPoints(highs, lows, lookback = 5) {
  const points = [];
  for (let i = lookback; i < highs.length - lookback; i++) {
    let isHigh = true, isLow = true;
    for (let j = i - lookback; j <= i + lookback; j++) {
      if (j === i) continue;
      if (highs[j] >= highs[i]) isHigh = false;
      if (lows[j] <= lows[i]) isLow = false;
    }
    if (isHigh) points.push({ index: i, price: highs[i], type: 'high' });
    if (isLow) points.push({ index: i, price: lows[i], type: 'low' });
  }
  return points;
}

/** 近 N 根的最高 / 最低 */
function recentRange(highs, lows, n) {
  const h = highs.slice(-n), l = lows.slice(-n);
  if (!h.length) return { high: null, low: null };
  return { high: Math.max(...h), low: Math.min(...l) };
}

/** 斐波那契回撤位 */
function fibonacci(high, low) {
  if (high == null || low == null || high <= low) return null;
  const diff = high - low;
  return {
    high, low,
    levels: [
      { ratio: 0, price: high, label: '0% (高點)' },
      { ratio: 0.236, price: high - diff * 0.236, label: '23.6%' },
      { ratio: 0.382, price: high - diff * 0.382, label: '38.2%' },
      { ratio: 0.5, price: high - diff * 0.5, label: '50.0%' },
      { ratio: 0.618, price: high - diff * 0.618, label: '61.8%' },
      { ratio: 0.786, price: high - diff * 0.786, label: '78.6%' },
      { ratio: 1, price: low, label: '100% (低點)' },
    ],
  };
}

/**
 * 由擺動點聚類出支撐 / 壓力帶
 * 原理：把相近價位的擺動點合併成一個價位帶，觸及次數越多權重越高。
 */
function clusterLevels(points, currentPrice, tolerancePct = 0.02) {
  const sorted = [...points].sort((a, b) => a.price - b.price);
  const clusters = [];
  for (const p of sorted) {
    const last = clusters[clusters.length - 1];
    if (last && Math.abs(p.price - last.center) / last.center <= tolerancePct) {
      last.prices.push(p.price);
      last.touches += 1;
      last.center = last.prices.reduce((a, b) => a + b, 0) / last.prices.length;
      last.lastIndex = Math.max(last.lastIndex, p.index);
      last.types.add(p.type);
    } else {
      clusters.push({
        center: p.price,
        prices: [p.price],
        touches: 1,
        lastIndex: p.index,
        types: new Set([p.type]),
      });
    }
  }
  return clusters.map((c) => ({
    price: c.center,
    touches: c.touches,
    lastIndex: c.lastIndex,
    role: c.center < currentPrice ? 'support' : 'resistance',
    // 權重：觸及次數 + 越近期越重要
    weight: c.touches * 1.0,
  }));
}

/** 由高到低排序的主要支撐（低於現價） */
function pickSupports(clusters, currentPrice, count = 3) {
  return clusters
    .filter((c) => c.price < currentPrice * 0.999)
    .sort((a, b) => (b.touches - a.touches) || (b.price - a.price))
    .slice(0, count)
    .sort((a, b) => b.price - a.price);
}

/** 由低到高排序的主要壓力（高於現價） */
function pickResistances(clusters, currentPrice, count = 3) {
  return clusters
    .filter((c) => c.price > currentPrice * 1.001)
    .sort((a, b) => (b.touches - a.touches) || (a.price - b.price))
    .slice(0, count)
    .sort((a, b) => a.price - b.price);
}

/** 線性回歸斜率（正規化為每日百分比變化），用於趨勢判斷 */
function linregSlope(values, period = 60) {
  const arr = values.slice(-period).filter((v) => v != null);
  const n = arr.length;
  if (n < 10) return null;
  let sx = 0, sy = 0, sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sx += i; sy += arr[i]; sxy += i * arr[i]; sxx += i * i; }
  const denom = n * sxx - sx * sx;
  if (denom === 0) return null;
  const slope = (n * sxy - sx * sy) / denom;
  const mean = sy / n;
  return mean === 0 ? null : (slope / mean) * 100;
}

/**
 * VCP 波動收窄偵測（Volatility Contraction Pattern）
 * ====================================================
 *
 * ── 為什麼需要這個指標 ────────────────────────────────────
 *
 * 舊版的「趨勢品質」因子用 `pctAbove52wLow ≥ 40%` 與
 * `pctFrom52wHigh ≤ 5%` 兩個條件，各給一半權重、合計 15 分。
 *
 * 但通過 Stage 2 的股票**幾乎必然**同時滿足這兩條。2026-11-30 實測
 * （25 檔）：`pctAbove52wLow ≥ 40` 命中 23/25，`pctFrom52wHigh ≤ 5`
 * 命中 15/25，合計平均得分 **14.4 / 15、標準差僅 1.08**。
 * 也就是 15 分的權重實際上是「通過 G9 就送 14.4 分」的定額補貼，
 * 對「這檔比那檔好多少」毫無區辨力。
 *
 * ── VCP 是什麼 ───────────────────────────────────────────
 *
 * 它是動能／突破策略裡最強的單一型態特徵（Minervini 的核心概念）：
 * 股票在創新高前，往往會經歷**數次回檔，而每次回檔的幅度都比上一次淺**
 * （例如 20% → 12% → 6%），同時成交量逐步萎縮。
 * 這個「越收越窄」的過程代表賣壓被逐步消化，突破時所需的買盤更少。
 *
 * 關鍵在於它**必然會分歧**：正在收窄的股票與在 15% 外徘徊的股票，
 * 這個指標的值完全不同，不像舊指標那樣一律滿分。
 *
 * ── 演算法 ───────────────────────────────────────────────
 *
 * 1. 取最近 `maxBars` 根，用 swingPoints 找出擺動高低點
 * 2. 依時間順序配對「高點 → 其後的低點」，算出每次回檔深度（%）
 * 3. 比較相鄰深度：後一次是否比前一次淺（且差距 ≥ 8%，避免雜訊）
 * 4. tightening = 收窄次數 / 可比較次數（0–1）
 *
 * ── 為什麼需要 fallback ──────────────────────────────────
 *
 * 若只找到 0–1 次回檔（強勢股常見：一路走高、幾乎不回檔），
 * 就無從比較「是否越收越窄」。此時若直接給 0 分，會**懲罰最強的股票**
 * ——這正是舊版 entry 因子犯過的錯（見 gate.js 的 distMa20Atr 說明）。
 *
 * 所以 fallback 改用「最近 40 根的高低區間佔比」：區間越窄代表整理越緊，
 * 突破潛力越大。並回傳 `fallback: true`，讓評分端知道這個值不是
 * 由收窄序列算出來的。
 *
 * @param {number[]} highs 最高價序列（由舊到新）
 * @param {number[]} lows  最低價序列
 * @param {number} lookback 擺動點的確認窗（左右各幾根）
 * @param {number} maxBars  最多回看幾根
 * @returns {null|{tightening:number, pairs:number, contractingPairs:number,
 *                 firstDepth:number|null, lastDepth:number|null,
 *                 fallback:boolean, depths:number[], rangePct:number|null}}
 */
function vcpPattern(highs, lows, lookback = 3, maxBars = 90) {
  const n = Array.isArray(highs) ? highs.length : 0;
  if (n < 30 || !Array.isArray(lows) || lows.length !== n) return null;

  const start = Math.max(0, n - maxBars);
  const hs = highs.slice(start);
  const ls = lows.slice(start);

  const pts = swingPoints(hs, ls, lookback).slice().sort((a, b) => a.index - b.index);

  /* 依時間順序配對「高點 → 其後的低點」，得到每次回檔深度 */
  const depths = [];
  let pendingHigh = null;
  for (const p of pts) {
    if (p.type === 'high') {
      pendingHigh = p;
    } else if (p.type === 'low' && pendingHigh && p.index > pendingHigh.index) {
      const d = ((pendingHigh.price - p.price) / pendingHigh.price) * 100;
      if (Number.isFinite(d) && d > 0) {
        depths.push(+d.toFixed(2));
      }
      pendingHigh = null;
    }
  }

  /* fallback 用的區間緊度：最近 40 根的 (高−低)/高 */
  const rHighs = highs.slice(-40).filter((v) => Number.isFinite(v));
  const rLows = lows.slice(-40).filter((v) => Number.isFinite(v));
  let rangePct = null;
  if (rHighs.length && rLows.length) {
    const hi = Math.max(...rHighs);
    const lo = Math.min(...rLows);
    if (hi > 0) rangePct = +(((hi - lo) / hi) * 100).toFixed(2);
  }

  if (depths.length >= 2) {
    let contracting = 0;
    for (let i = 1; i < depths.length; i += 1) {
      /* 需比前一次淺至少 8%，否則視為同一次整理（雜訊） */
      if (depths[i] <= depths[i - 1] * 0.92) contracting += 1;
    }
    const pairs = depths.length - 1;
    return {
      tightening: +(contracting / pairs).toFixed(3),
      pairs,
      contractingPairs: contracting,
      firstDepth: depths[0],
      lastDepth: depths[depths.length - 1],
      fallback: false,
      depths,
      rangePct,
    };
  }

  /*
   * 回檔次數不足 → 用區間緊度代替。
   * 為什麼門檻是 18%：20 日 ATR 3% 的股票，40 根內自然波動約 12%，
   * 18% 以上代表區間偏寬（不是整理，是震盪），給 0 分。
   */
  let tightening = null;
  if (rangePct != null) {
    tightening = +Math.max(0, Math.min(1, (18 - rangePct) / 12)).toFixed(3);
  }
  return {
    tightening,
    pairs: 0,
    contractingPairs: 0,
    firstDepth: depths.length ? depths[0] : null,
    lastDepth: depths.length ? depths[depths.length - 1] : null,
    fallback: true,
    depths,
    rangePct,
  };
}

/**
 * 逼近 52 週新高的速度
 * ====================================================
 *
 * 「距 52 週高點 4%」是一個靜態快照，它無法區分兩種完全不同的情況：
 *
 *   · 三個月前就在 15% 外徘徊，最近才衝上來 → 動能**正在增強**
 *   · 一直卡在 4% 附近上不去 → 動能**已經停滯**
 *
 * 兩者的分數在舊版完全相同。這個函式量測的是「收斂速度」：
 * 過去 `bars` 根之內，距高點的距離縮小了多少個百分點。
 *
 * 正值 = 正在逼近新高（好），負值 = 正在遠離（壞）。
 *
 * @param {number[]} highs 最高價序列
 * @param {number[]} closes 收盤價序列
 * @param {number} lookbackHigh 計算「區間高點」的回看根數（252 ≈ 52 週）
 * @param {number} bars 比較基準要往回幾根
 * @returns {null|{now:number, prev:number, delta:number}}
 */
function highConvergence(highs, closes, lookbackHigh = 252, bars = 20) {
  const n = Array.isArray(closes) ? closes.length : 0;
  if (n < bars + 10) return null;
  if (!Array.isArray(highs) || highs.length !== n) return null;

  /** 在索引 i 當天，「距離區間高點多少 %」 */
  const at = (i) => {
    if (i < 0 || i >= n) return null;
    if (!Number.isFinite(closes[i])) return null;
    const from = Math.max(0, i - lookbackHigh + 1);
    let hi = -Infinity;
    for (let j = from; j <= i; j += 1) {
      const h = highs[j];
      if (Number.isFinite(h) && h > hi) hi = h;
    }
    if (!Number.isFinite(hi) || hi <= 0) return null;
    return ((hi - closes[i]) / hi) * 100;
  };

  const now = at(n - 1);
  const prev = at(n - 1 - bars);
  if (now == null || prev == null) return null;

  return {
    now: +now.toFixed(2),
    prev: +prev.toFixed(2),
    /* 正 = 距離縮小（逼近新高） */
    delta: +(prev - now).toFixed(2),
  };
}

module.exports = {
  sma, ema, stdev, rsi, macd, atr, bollinger, volumeMA,
  swingPoints, recentRange, fibonacci, clusterLevels,
  pickSupports, pickResistances, linregSlope,
  vcpPattern, highConvergence,
};
