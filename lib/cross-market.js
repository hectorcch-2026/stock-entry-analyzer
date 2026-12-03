'use strict';

/**
 * 跨市場四工具分析（VIX × ES / NQ / YM / SOX）
 * ================================================
 *
 * 把 Python 版 `cross_market_dashboard.py` 的分析邏輯移植成純 JS，
 * 讓 Render（Node runtime，無 Python）能直接算，且**不引入任何 npm 套件**。
 *
 * ── 與 Python 版的關係 ─────────────────────────────────────
 * 演算法逐行對齊，包含五個「會靜默出錯」的修正：
 *   ① Fib 錨點不假設低點在前（四檔實際都是高點在前）
 *   ② 通道用「最近兩個」峰而非「最高兩個」（後者外推會飛出畫面）
 *   ③ 通道有效性檢查，不貼合價格就退回水平帶
 *   ④ 缺口同時偵測向上與向下，且只留未回補的
 *   ⑤ Inside Bar 連續內包只標最新一根
 * 這些細節在 Python 版的註解裡有完整記錄，此處不重複長篇說明，
 * 只標出 JS 端因語言差異而不同的地方。
 *
 * ── 為什麼不直接呼叫既有的 lib/index-confluence.js ──────────
 * 那個模組算的是「共振評分 + 大盤濾網」，用的是另一組權重
 * （VIX 退潮 +3、斐波那契 +3、SMA200 +2、EMA 多排 +2、整數關卡 +1，
 * 滿分 11）。本模組要的是規格書的**四工具圖表 + 10 分制**，
 * 權重與輸出結構都不同（滿分 10、不含整數關卡）。
 * 兩者刻意並存：index-confluence 服務個股濾網，本模組服務
 * 跨市場儀表板。硬要合併會讓其中一邊的評分失真。
 */

const { createCanvas, encodePNG } = require('./png');

/* ============================================================
   一、標的設定（與規格書 §二 一致）
   ============================================================ */

const ASSETS = {
  VIX: {
    key: 'VIX',
    ticker: '^VIX',
    title: 'CBOE Volatility Index (VIX) · Sentiment Filter',
    titleZh: 'VIX 恐慌指數',
    minGap: 0.5,
    role: '全局情緒驗證濾網（反向指標）',
  },
  ES: {
    key: 'ES',
    ticker: 'ES=F',
    title: 'S&P 500 E-mini Futures (ES)',
    titleZh: 'ES 標普 500 期貨',
    minGap: 15.0,
    role: '大盤基準錨點',
  },
  NQ: {
    key: 'NQ',
    ticker: 'NQ=F',
    title: 'Nasdaq 100 E-mini Futures (NQ)',
    titleZh: 'NQ 納斯達克 100 期貨',
    minGap: 40.0,
    role: '高貝塔科技動能先鋒',
  },
  YM: {
    key: 'YM',
    ticker: 'YM=F',
    title: 'Dow Jones E-mini Futures (YM)',
    titleZh: 'YM 道瓊期貨',
    minGap: 80.0,
    role: '價值與防禦板塊指標',
  },
  SOX: {
    key: 'SOX',
    ticker: '^SOX',
    title: 'PHLX Semiconductor Index (SOX)',
    titleZh: 'SOX 費城半導體',
    minGap: 20.0,
    role: '景氣循環與風險偏好領先指標',
  },
};

const ORDER = ['VIX', 'ES', 'NQ', 'YM', 'SOX'];
const INDEX_KEYS = ['ES', 'NQ', 'YM', 'SOX'];

const PLOT_BARS = 160;
const FIB_RATIOS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 0.886, 1];
const FIB_KEYS = ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1'];

/* 配色：TradingView 深色主題 */
const C = {
  bg: { r: 0x13, g: 0x17, b: 0x22 },
  grid: { r: 0x2a, g: 0x2e, b: 0x39 },
  up: { r: 0x08, g: 0x99, b: 0x81 },
  dn: { r: 0xf2, g: 0x36, b: 0x45 },
  wick: { r: 0x78, g: 0x7b, b: 0x86 },
  ema8: { r: 0x29, g: 0x62, b: 0xff },
  ema21: { r: 0xf2, g: 0xa9, b: 0x00 },
  sma50: { r: 0x4c, g: 0xaf, b: 0x50 },
  sma100: { r: 0xff, g: 0x98, b: 0x00 },
  sma200: { r: 0xf2, g: 0x36, b: 0x45 },
  fib: { r: 0x78, g: 0x7b, b: 0x86 },
  label: { r: 0xb2, g: 0xb5, b: 0xbe },
  ib: { r: 0x00, g: 0xbc, b: 0xd4 },
  white: { r: 255, g: 255, b: 255 },
  panel: { r: 0x1a, g: 0x1f, b: 0x2c },
};

/* ============================================================
   二、數值工具
   ============================================================ */

function num(v) {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function round(v, d) {
  const n = num(v);
  if (n === null) return null;
  const p = Math.pow(10, d == null ? 2 : d);
  return Math.round(n * p) / p;
}

function lastClose(candles) {
  return candles.length ? num(candles[candles.length - 1].c) : null;
}

function dateOf(candle) {
  const t = num(candle && candle.t);
  if (t === null) return '';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return '';
  /* 用 UTC 避免時區把日期推前後一天 */
  return d.toISOString().slice(0, 10);
}

function mean(arr) {
  if (!arr.length) return null;
  return arr.reduce((s, v) => s + v, 0) / arr.length;
}

function percentile(arr, p) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const idx = (s.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

/** 線性迴歸斜率（最小平方法，x 為 0..n-1） */
function slopeOf(arr) {
  const n = arr.length;
  if (n < 2) return 0;
  const mx = (n - 1) / 2;
  const my = mean(arr);
  let num2 = 0;
  let den = 0;
  for (let i = 0; i < n; i += 1) {
    num2 += (i - mx) * (arr[i] - my);
    den += (i - mx) * (i - mx);
  }
  return den === 0 ? 0 : num2 / den;
}

/* ============================================================
   三、指標
   ============================================================ */

/** EMA：adjust=false 的遞迴式（與 Python pandas 的 ewm 一致） */
function ema(values, span) {
  const out = [];
  if (!values.length) return out;
  const k = 2 / (span + 1);
  let prev = values[0];
  out.push(prev);
  for (let i = 1; i < values.length; i += 1) {
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

/** SMA：前 period-1 根為 null */
function sma(values, period) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/* ============================================================
   四、結構偵測
   ============================================================ */

/**
 * 斐波那契錨點：視窗內全域高點與全域低點，不重新配對。
 *
 * Python 版踩過的坑：第一版假設「低點在前、高點在後」（上漲波段），
 * 高點在前就強制把 high_idx 改成最後一根。結果四檔實際都是
 * 「10 月高點 → 11 月低點」，fib 全被壓在圖最右側 8 根內。
 *
 * Fib 的定義與波段方向無關：
 *   0 = 高點、1 = 低點、level(r) = high − r × (high − low)
 * 回檔與反彈都適用同一條式子，差別只在「回撤位是支撐還是壓力」。
 */
function findSwingAnchors(candles) {
  if (!candles.length) return null;
  let highIdx = 0;
  let lowIdx = 0;
  let highP = -Infinity;
  let lowP = Infinity;
  for (let i = 0; i < candles.length; i += 1) {
    const h = num(candles[i].h);
    const l = num(candles[i].l);
    if (h !== null && h > highP) {
      highP = h;
      highIdx = i;
    }
    if (l !== null && l < lowP) {
      lowP = l;
      lowIdx = i;
    }
  }
  if (!Number.isFinite(highP) || !Number.isFinite(lowP)) return null;

  let leg = 'flat';
  if (highIdx < lowIdx) leg = 'down';
  else if (lowIdx < highIdx) leg = 'up';

  return {
    highIdx,
    highPrice: highP,
    highDate: dateOf(candles[highIdx]),
    lowIdx,
    lowPrice: lowP,
    lowDate: dateOf(candles[lowIdx]),
    leg,
    refIdx: Math.max(highIdx, lowIdx),
    valid: highP > lowP,
  };
}

function computeFibs(lowP, highP) {
  const diff = highP - lowP;
  const out = {};
  FIB_KEYS.forEach((k, i) => {
    out[k] = highP - FIB_RATIOS[i] * diff;
  });
  return out;
}

/**
 * 未回補缺口。
 * 向下：prevLow − curHigh >= minGap；向上：curLow − prevHigh >= minGap。
 * 未回補 = 缺口形成後，後續 K 線沒有走進真空區。
 */
function detectGaps(candles, minGap) {
  const out = [];
  const n = candles.length;
  const g = num(minGap);
  if (g === null || g <= 0 || n < 2) return out;

  for (let i = 1; i < n; i += 1) {
    const prevL = num(candles[i - 1].l);
    const prevH = num(candles[i - 1].h);
    const curH = num(candles[i].h);
    const curL = num(candles[i].l);
    if (prevL === null || prevH === null || curH === null || curL === null) continue;

    /* 向下跳空 */
    if (prevL - curH >= g) {
      const top = prevL;
      const bottom = curH;
      let filled = false;
      for (let j = i + 1; j < n; j += 1) {
        const h = num(candles[j].h);
        if (h !== null && h >= top) {
          filled = true;
          break;
        }
      }
      if (!filled) {
        out.push({
          idx: i,
          dir: 'down',
          top: round(top, 2),
          bottom: round(bottom, 2),
          size: round(top - bottom, 2),
          date: dateOf(candles[i]),
          barsSince: n - 1 - i,
        });
      }
    }

    /* 向上跳空 */
    if (curL - prevH >= g) {
      const top = curL;
      const bottom = prevH;
      let filled = false;
      for (let j = i + 1; j < n; j += 1) {
        const l = num(candles[j].l);
        if (l !== null && l <= bottom) {
          filled = true;
          break;
        }
      }
      if (!filled) {
        out.push({
          idx: i,
          dir: 'up',
          top: round(top, 2),
          bottom: round(bottom, 2),
          size: round(top - bottom, 2),
          date: dateOf(candles[i]),
          barsSince: n - 1 - i,
        });
      }
    }
  }
  out.sort((a, b) => a.idx - b.idx);
  return out;
}

/**
 * 找「最近的兩個」顯著波段高點。
 *
 * 為什麼是「最近」而不是「最高」：Python 版第一版取高度前 2 名，
 * 實測 ES 選到 6 月與 10 月兩峰，斜率 +1.59，外推到最後一根得
 * 上軌 7961 —— 而視窗最高才 7897、現價 7390，通道整條懸空 500 點。
 * 規格寫的是「近期兩個」，近期 = 靠近現在，外推才不失真。
 */
function findRecentPeaks(highs, gap) {
  const n = highs.length;
  const g = gap == null ? 15 : gap;
  if (n < g * 2) return [];
  const w = 3;
  const cand = [];
  for (let i = w; i < n - w; i += 1) {
    const v = highs[i];
    if (v === null) continue;
    let isMax = true;
    let sawSelf = 0;
    for (let j = i - w; j <= i + w; j += 1) {
      const x = highs[j];
      if (x === null) continue;
      if (x > v) {
        isMax = false;
        break;
      }
      if (x === v) sawSelf += 1;
    }
    if (isMax && sawSelf === 1) cand.push(i);
  }
  if (cand.length < 2) return [];

  const picked = [];
  for (let i = cand.length - 1; i >= 0; i -= 1) {
    const c = cand[i];
    if (picked.every((p) => Math.abs(c - p) >= g)) picked.push(c);
    if (picked.length === 2) break;
  }
  if (picked.length < 2) return [];
  return picked.sort((a, b) => a - b);
}

/**
 * 平行通道。
 * 上軌 = 最近兩個峰連線；下軌 = 上軌平行下移；中軸 = 兩軌中點。
 * 寬度取低點偏離上軌的 10% 分位（不是最大值——最大值會被單一暴跌撐爆）。
 * 有效性：右緣中軸與現價偏離 > 視窗振幅 12% 就退回水平帶。
 */
function buildChannel(candles, highIdx) {
  const n = candles.length;
  const highs = candles.map((c) => num(c.h));
  const lows = candles.map((c) => num(c.l));
  const closes = candles.map((c) => num(c.c));

  const valid = highs.map((v) => (v === null ? -Infinity : v));
  const peaks = findRecentPeaks(valid, 15);

  let slope;
  let anchorX;
  let anchorY;
  let src;
  let anchorDates;

  if (peaks.length === 2) {
    const x1 = peaks[0];
    const x2 = peaks[1];
    slope = (valid[x2] - valid[x1]) / Math.max(1, x2 - x1);
    anchorX = x1;
    anchorY = valid[x1];
    src = 'two_swing_highs';
    anchorDates = [dateOf(candles[x1]), dateOf(candles[x2])];
  } else {
    const seg = [];
    for (let i = highIdx; i < n; i += 1) if (highs[i] !== null) seg.push(highs[i]);
    slope = seg.length >= 5 ? slopeOf(seg) : 0;
    anchorX = highIdx;
    anchorY = highs[highIdx];
    src = 'single_high_regression';
    anchorDates = [dateOf(candles[highIdx])];
  }

  /* upper 必須是 let：通道不貼合現價時整個退回水平帶，會被重新指派 */
  let upper = [];
  for (let i = 0; i < n; i += 1) upper.push(anchorY + slope * (i - anchorX));

  const dev = [];
  for (let i = anchorX; i < n; i += 1) {
    if (lows[i] === null) continue;
    const d = upper[i] - lows[i];
    if (Number.isFinite(d) && d > 0) dev.push(d);
  }

  let hiMax = -Infinity;
  let loMin = Infinity;
  for (let i = 0; i < n; i += 1) {
    if (highs[i] !== null) hiMax = Math.max(hiMax, highs[i]);
    if (lows[i] !== null) loMin = Math.min(loMin, lows[i]);
  }
  const span = hiMax - loMin;

  let width;
  if (dev.length >= 5) width = percentile(dev, 0.1);
  else if (dev.length) width = Math.min(...dev);
  else width = span * 0.5;
  if (!Number.isFinite(width) || width < span * 0.08) width = span * 0.25;

  let lower = upper.map((v) => v - width);
  let mid = upper.map((v, i) => (v + lower[i]) / 2);

  const spanAll = Math.max(1e-9, hiMax - loMin);
  const lastMid = mid[n - 1];
  const lastCloseVal = closes[n - 1];
  const deviation = Math.abs(lastMid - lastCloseVal);
  const fits = deviation <= spanAll * 0.12;

  if (!fits) {
    /* 退回近 20 根水平帶 */
    const from = Math.max(0, n - 20);
    let top = -Infinity;
    let bot = Infinity;
    for (let i = from; i < n; i += 1) {
      if (highs[i] !== null) top = Math.max(top, highs[i]);
      if (lows[i] !== null) bot = Math.min(bot, lows[i]);
    }
    upper = new Array(n).fill(top);
    lower = new Array(n).fill(bot);
    mid = new Array(n).fill((top + bot) / 2);
    width = top - bot;
    slope = 0;
    src = 'horizontal_recent_band';
    anchorDates = [dateOf(candles[from]), dateOf(candles[n - 1])];
  }

  return {
    upper,
    lower,
    mid,
    slope,
    width,
    source: src,
    anchorDates,
    fitsPrice: fits,
    deviationPctOfSpan: (deviation / spanAll) * 100,
    startIdx: src === 'horizontal_recent_band'
      ? Math.max(0, n - 20)
      : (peaks.length === 2 ? peaks[0] : highIdx),
  };
}

/* ============================================================
   五、量能與 K 線結構
   ============================================================ */

/**
 * 量能。指數（^VIX / ^SOX）沒有成交量，這是資料本質不是抓取失敗，
 * 必須明確回 unavailable + reason，不能回 0 假裝「量很小」。
 */
function volumeContext(candles) {
  const vols = candles.map((c) => num(c.v)).filter((v) => v !== null);
  if (!vols.length || Math.max(...vols) <= 0) {
    return {
      available: false,
      reason: '指數標的無成交量欄位（由成分股計算，本身不成交）',
    };
  }
  const tail = (k) => vols.slice(-k);
  const v5 = mean(tail(5));
  const v20 = mean(tail(20));
  const v60 = vols.length >= 60 ? mean(tail(60)) : null;
  const ratio = v20 > 0 ? v5 / v20 : null;
  let state = 'unknown';
  if (ratio !== null) {
    if (ratio >= 1.25) state = '放量';
    else if (ratio <= 0.8) state = '縮量';
    else state = '持平';
  }
  return {
    available: true,
    avg5: v5,
    avg20: v20,
    avg60: v60,
    ratio5v20: ratio,
    state,
    last: vols[vols.length - 1],
  };
}

function candleStructure(candles) {
  const n = candles.length;
  const closes = candles.map((c) => num(c.c));
  const opens = candles.map((c) => num(c.o));
  const highs = candles.map((c) => num(c.h));
  const lows = candles.map((c) => num(c.l));
  const close = closes[n - 1];

  const trendPct = (seg) => {
    const clean = seg.filter((v) => v !== null);
    if (clean.length < 5) return null;
    const m = mean(clean);
    if (!m) return null;
    return (slopeOf(clean) / m) * 100;
  };

  const t20 = trendPct(closes.slice(-20));
  const t60 = n >= 60 ? trendPct(closes.slice(-60)) : null;

  /* 斜率標籤門檻。0.25 的意思是「20 根累積 0.25%」——
     不是「一天 0.25%」。用過大於 0.5 的門檻會讓幾乎所有盤整期
     都被標成「橫向」，反而失去區分力；用 0.25 剛好把
     -0.24%（真橫向）與 -0.41%（緩跌）分開。
     這個常數同時被 buildDualTrack 的偏向判定引用（透過 d.candle.trendEps），
     避免兩處各寫一個數字而出現「標籤寫下行、偏向判中性」的矛盾。 */
  const TREND_EPS = 0.25;
  const label = (t) => {
    if (t === null) return '資料不足';
    if (t > TREND_EPS) return '上行';
    if (t < -TREND_EPS) return '下行';
    return '橫向';
  };

  const w = Math.min(60, n);
  const sup = Math.min(...lows.slice(-w).filter((v) => v !== null));
  const res = Math.max(...highs.slice(-w).filter((v) => v !== null));

  const inside = n >= 2 && highs[n - 1] < highs[n - 2] && lows[n - 1] > lows[n - 2];
  const bullEngulf = n >= 2
    && closes[n - 1] > opens[n - 1] && closes[n - 2] < opens[n - 2]
    && closes[n - 1] >= opens[n - 2] && opens[n - 1] <= closes[n - 2];
  const bearEngulf = n >= 2
    && closes[n - 1] < opens[n - 1] && closes[n - 2] > opens[n - 2]
    && closes[n - 1] <= opens[n - 2] && opens[n - 1] >= closes[n - 2];

  let consecIb = 0;
  for (let i = n - 1; i >= 1; i -= 1) {
    if (highs[i] < highs[i - 1] && lows[i] > lows[i - 1]) consecIb += 1;
    else break;
  }

  const shadowKind = (i) => {
    if (i < 0 || highs[i] === null || lows[i] === null) return null;
    const rng = highs[i] - lows[i];
    if (rng <= 0) return null;
    const body = Math.abs(closes[i] - opens[i]);
    if (body / rng > 0.35) return null;
    const upSh = highs[i] - Math.max(opens[i], closes[i]);
    const dnSh = Math.min(opens[i], closes[i]) - lows[i];
    if (upSh / rng >= 0.55) return '長上影（上方賣壓）';
    if (dnSh / rng >= 0.55) return '長下影（下方承接）';
    return null;
  };

  const h20 = highs.slice(-20).filter((v) => v !== null);
  const l20 = lows.slice(-20).filter((v) => v !== null);

  return {
    trend20: t20,
    trend60: t60,
    trend20Label: label(t20),
    trend60Label: label(t60),
    /* 對外揭露門檻，讓 buildDualTrack 用同一套標準判偏向 */
    trendEps: TREND_EPS,
    support60: sup,
    resistance60: res,
    distToSupportPct: close ? ((close - sup) / close) * 100 : null,
    distToResistancePct: close ? ((res - close) / close) * 100 : null,
    insideLast: inside,
    consecutiveInside: consecIb,
    bullEngulf,
    bearEngulf,
    lastShadow: shadowKind(n - 1),
    range20Pct: close && h20.length && l20.length
      ? ((Math.max(...h20) - Math.min(...l20)) / close) * 100
      : null,
  };
}

/* ============================================================
   六、評分與區帶
   ============================================================ */

/**
 * 斐波那契區帶。
 * 同一個價位在兩種波段裡意義相反：leg="up"（回檔）時 0.382–0.618 是支撐，
 * leg="down"（反彈）時是壓力。稱呼必須隨 leg 改變。
 */
function zoneOf(close, fibs, leg) {
  const f382 = fibs['0.382'];
  const f618 = fibs['0.618'];
  const hi = Math.max(f382, f618);
  const lo = Math.min(f382, f618);
  let zone;
  if (close > fibs['0']) zone = '突破 0（高於波段高點）';
  else if (close > fibs['0.236']) zone = '0 – 0.236（波段最強區）';
  else if (close > hi) zone = '0.236 – 0.382（淺區）';
  else if (close >= lo && close <= hi) zone = '0.382 – 0.618（黃金區）';
  else if (close > fibs['0.786']) zone = '0.618 – 0.786（深區）';
  else if (close > fibs['0.886']) zone = '0.786 – 0.886（弱勢區）';
  else if (close > fibs['1']) zone = '0.886 – 1（瀕臨破底）';
  else zone = '跌破 1（低於波段低點）';

  if (zone.indexOf('黃金區') >= 0 || zone.indexOf('深區') >= 0) {
    zone += leg === 'up' ? '｜回檔支撐' : '｜反彈壓力';
  }
  return zone;
}

function maOrder(d) {
  if (d.ema8 === null || d.ema21 === null) return '均線資料不足';
  const emaOk = d.ema8 > d.ema21;
  if (d.sma50 !== null && d.sma100 !== null && d.sma200 !== null) {
    const fullBull = d.ema8 > d.ema21 && d.ema21 > d.sma50
      && d.sma50 > d.sma100 && d.sma100 > d.sma200;
    const fullBear = d.ema8 < d.ema21 && d.ema21 < d.sma50
      && d.sma50 < d.sma100 && d.sma100 < d.sma200;
    if (fullBull) return '完全多頭排列（EMA8>EMA21>SMA50>SMA100>SMA200）';
    if (fullBear) return '完全空頭排列（EMA8<EMA21<SMA50<SMA100<SMA200）';
    const above200 = d.close > d.sma200;
    return `${emaOk ? '短均多' : '短均空'}、${above200 ? '站上年線' : '跌破年線'}，中長均線糾結（未完全排列）`;
  }
  return emaOk ? '短均多' : '短均空';
}

/**
 * 多頭共振評分（滿分 10，規格書 §二）
 *   +3 VIX 恐慌退潮
 *   +3 位於 Fib 0.618 / 0.5 支撐區 或 觸及未補缺口支撐帶
 *   +2 收盤站穩 SMA200
 *   +2 EMA8 > EMA21
 */
function scoreIndex(d, vixCooling) {
  const items = [];

  items.push({
    code: 'vixCooling',
    label: 'VIX 恐慌退潮',
    hit: vixCooling === true,
    weight: 3,
  });

  const close = d.close;
  const fibs = d.fibs;
  const near618 = Math.abs(close - fibs['0.618']) / fibs['0.618'] * 100 <= 2.5;
  const near500 = Math.abs(close - fibs['0.5']) / fibs['0.5'] * 100 <= 2.5;

  let nearGap = false;
  let gapWhich = null;
  for (const g of d.gaps) {
    if (close >= g.bottom * 0.985 && close <= g.top * 1.015) {
      nearGap = true;
      gapWhich = g;
      break;
    }
  }

  items.push({
    code: 'fibZone',
    label: '位於 Fib 0.618 / 0.5 支撐區或未補缺口支撐帶',
    hit: near618 || near500 || nearGap,
    weight: 3,
    detail: { near618, near500, nearGap, leg: d.anchor ? d.anchor.leg : null },
  });

  items.push({
    code: 'aboveSma200',
    label: '收盤站穩 SMA200 年線上方',
    hit: d.sma200 !== null && close > d.sma200,
    weight: 2,
    detail: { sma200: round(d.sma200, 2), close: round(close, 2) },
  });

  items.push({
    code: 'emaBull',
    label: '短期均線多頭排列（EMA8 > EMA21）',
    hit: d.ema8 > d.ema21,
    weight: 2,
  });

  const score = items.reduce((s, i) => s + (i.hit ? i.weight : 0), 0);
  return { score, items };
}

function gradeOf(score, max) {
  const pct = max ? score / max : 0;
  if (pct >= 0.8) return { grade: '極強共振', cls: 'cf-strong' };
  if (pct >= 0.6) return { grade: '強共振', cls: 'cf-strong' };
  if (pct >= 0.4) return { grade: '中性', cls: 'cf-mid' };
  return { grade: '共振不足', cls: 'cf-weak' };
}

/* ============================================================
   七、主分析
   ============================================================ */

/**
 * 分析單一標的。
 * @param {string} key    VIX / ES / NQ / YM / SOX
 * @param {Array}  candles  K 線 [{t,o,h,l,c,v}]
 * @param {object} [opt]   { vixCooling }
 */
function analyzeAsset(key, candles, opt) {
  const cfg = ASSETS[key];
  if (!cfg) throw new Error(`未知標的：${key}`);
  const bars = Array.isArray(candles) ? candles : [];
  if (!bars.length) {
    return { key, cfg, ok: false, reason: '無 K 線資料' };
  }

  const plot = bars.slice(-PLOT_BARS);
  const n = plot.length;

  /* ── 指標必須在「完整資料」上算，再截尾對齊畫面 ──────────────
   * Python 版是 add_indicators(整年 df) → df.tail(160)。
   * 若直接在 160 根上算 SMA200，rolling(200) 永遠湊不滿 →
   * sma200 恆為 null，連帶讓「站穩 SMA200 +2」這項永久失分
   * （YM 會從 8 分掉到 6 分）。EMA 雖然暖機快、160 根已接近收斂，
   * 但同樣應在完整序列上遞推才算對得上 pandas 的 ewm。
   */
  const closesAll = bars.map((c) => num(c.c));
  const cut = bars.length - n;
  const tailOf = (arr) => arr.slice(cut);

  const ema8Arr = tailOf(ema(closesAll, 8));
  const ema21Arr = tailOf(ema(closesAll, 21));
  const sma50Arr = tailOf(sma(closesAll, 50));
  const sma100Arr = tailOf(sma(closesAll, 100));
  const sma200Arr = tailOf(sma(closesAll, 200));

  const closes = plot.map((c) => num(c.c)).filter((v) => v !== null);
  const close = closes[closes.length - 1];

  /* 連續內包只標最新一根（否則盤整期會灑滿三角） */
  const ibIdx = [];
  for (let i = 1; i < n; i += 1) {
    const h = num(plot[i].h);
    const l = num(plot[i].l);
    const ph = num(plot[i - 1].h);
    const pl = num(plot[i - 1].l);
    if (h === null || l === null || ph === null || pl === null) continue;
    if (h < ph && l > pl) {
      if (ibIdx.length && i - ibIdx[ibIdx.length - 1] <= 2) ibIdx[ibIdx.length - 1] = i;
      else ibIdx.push(i);
    }
  }

  const anchor = findSwingAnchors(plot);
  const fibs = anchor ? computeFibs(anchor.lowPrice, anchor.highPrice) : {};
  const gaps = detectGaps(plot, cfg.minGap);
  const channel = buildChannel(plot, anchor ? anchor.highIdx : n - 1);

  const d = {
    key,
    cfg,
    ok: true,
    bars: n,
    candles: plot,
    window: [dateOf(plot[0]), dateOf(plot[n - 1])],
    close,
    open: num(plot[n - 1].o),
    high: num(plot[n - 1].h),
    low: num(plot[n - 1].l),
    ema8: ema8Arr[ema8Arr.length - 1],
    ema21: ema21Arr[ema21Arr.length - 1],
    sma50: sma50Arr[sma50Arr.length - 1],
    sma100: sma100Arr[sma100Arr.length - 1],
    sma200: sma200Arr[sma200Arr.length - 1],
    ema8Arr,
    ema21Arr,
    sma50Arr,
    sma100Arr,
    sma200Arr,
    fibs,
    anchor,
    gaps,
    channel,
    insideBars: ibIdx,
    volume: volumeContext(plot),
    candle: candleStructure(plot),
  };

  d.fibZone = anchor ? zoneOf(close, fibs, anchor.leg) : null;
  d.maOrder = maOrder(d);
  d.distEma8Pct = d.ema8 ? ((close - d.ema8) / d.ema8) * 100 : null;
  d.distSma200Pct = d.sma200 ? ((close - d.sma200) / d.sma200) * 100 : null;

  if (key !== 'VIX') {
    const { score, items } = scoreIndex(d, opt && opt.vixCooling);
    d.score = score;
    d.maxScore = 10;
    d.scoreItems = items;
    const g = gradeOf(score, 10);
    d.grade = g.grade;
    d.gradeCls = g.cls;
  } else {
    d.score = null;
    d.maxScore = null;
    d.scoreItems = [];
    d.grade = opt && opt.vixCooling ? 'VIX 退潮' : 'VIX 警戒';
    d.gradeCls = opt && opt.vixCooling ? 'cf-strong' : 'cf-weak';
  }

  return d;
}

/**
 * 建立完整快照。
 * @param {object} assetMap  { VIX:[...], ES:[...], ... }
 */
function buildSnapshot(assetMap) {
  const map = assetMap || {};

  /* VIX 退潮：收盤 < EMA8。先算 VIX，因為其他四檔的評分要用它。 */
  let vixCooling = null;
  let vixDetail = null;
  if (Array.isArray(map.VIX) && map.VIX.length) {
    /* 同 analyzeAsset：EMA 在完整序列上遞推再取尾值 */
    const all = map.VIX.map((x) => num(x.c)).filter((v) => v !== null);
    if (all.length) {
      const e8 = ema(all, 8);
      const e21 = ema(all, 21);
      const last = all[all.length - 1];
      vixCooling = last < e8[e8.length - 1];
      vixDetail = {
        close: last,
        ema8: e8[e8.length - 1],
        ema21: e21[e21.length - 1],
        distEma8Pct: ((last - e8[e8.length - 1]) / e8[e8.length - 1]) * 100,
      };
    }
  }

  const assets = {};
  const missing = [];
  for (const k of ORDER) {
    const d = analyzeAsset(k, map[k] || [], { vixCooling });
    assets[k] = d;
    if (!d.ok) missing.push(k);
  }

  const scored = INDEX_KEYS.map((k) => assets[k]).filter((d) => d && d.ok && d.score !== null);
  const avgScore = scored.length
    ? scored.reduce((s, d) => s + d.score, 0) / scored.length
    : null;

  return {
    ok: scored.length >= 2,
    vixCooling,
    vixDetail,
    assets,
    avgScore: avgScore === null ? null : round(avgScore, 2),
    scoredCount: scored.length,
    missing,
    gapAlertCount: INDEX_KEYS.reduce((s, k) => s + (assets[k] && assets[k].ok ? assets[k].gaps.length : 0), 0),
    generatedAt: new Date().toISOString(),
  };
}

/* ============================================================
   八、PNG 繪圖
   ============================================================ */

/* 5x7 點陣字（只涵蓋圖上會用到的字元；資本市場圖表不需要完整字型） */
const GLYPHS = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  '3': ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  D: ['11100', '10010', '10001', '10001', '10001', '10010', '11100'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01111'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '00010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  a: ['00000', '00000', '01110', '00001', '01111', '10001', '01111'],
  b: ['10000', '10000', '11110', '10001', '10001', '10001', '11110'],
  c: ['00000', '00000', '01110', '10000', '10000', '10001', '01110'],
  d: ['00001', '00001', '01111', '10001', '10001', '10001', '01111'],
  e: ['00000', '00000', '01110', '10001', '11111', '10000', '01110'],
  f: ['00110', '01000', '11100', '01000', '01000', '01000', '01000'],
  g: ['00000', '01111', '10001', '10001', '01111', '00001', '01110'],
  h: ['10000', '10000', '11110', '10001', '10001', '10001', '10001'],
  i: ['00100', '00000', '01100', '00100', '00100', '00100', '01110'],
  j: ['00010', '00000', '00110', '00010', '00010', '10010', '01100'],
  k: ['10000', '10000', '10010', '10100', '11000', '10100', '10010'],
  l: ['01100', '00100', '00100', '00100', '00100', '00100', '01110'],
  m: ['00000', '00000', '11010', '10101', '10101', '10001', '10001'],
  n: ['00000', '00000', '11110', '10001', '10001', '10001', '10001'],
  o: ['00000', '00000', '01110', '10001', '10001', '10001', '01110'],
  p: ['00000', '11110', '10001', '10001', '11110', '10000', '10000'],
  q: ['00000', '01111', '10001', '10001', '01111', '00001', '00001'],
  r: ['00000', '00000', '10110', '11001', '10000', '10000', '10000'],
  s: ['00000', '00000', '01111', '10000', '01110', '00001', '11110'],
  t: ['01000', '01000', '11100', '01000', '01000', '01001', '00110'],
  u: ['00000', '00000', '10001', '10001', '10001', '10011', '01101'],
  v: ['00000', '00000', '10001', '10001', '10001', '01010', '00100'],
  w: ['00000', '00000', '10001', '10001', '10101', '10101', '01010'],
  x: ['00000', '00000', '10001', '01010', '00100', '01010', '10001'],
  y: ['00000', '10001', '10001', '10001', '01111', '00001', '01110'],
  z: ['00000', '00000', '11111', '00010', '00100', '01000', '11111'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ',': ['00000', '00000', '00000', '00000', '01100', '00100', '01000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '(': ['00110', '01000', '10000', '10000', '10000', '01000', '00110'],
  ')': ['01100', '00010', '00001', '00001', '00001', '00010', '01100'],
  '%': ['11001', '11010', '00010', '00100', '01000', '01011', '10011'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
  '?': ['01110', '10001', '00001', '00010', '00100', '00000', '00100'],
  '!': ['00100', '00100', '00100', '00100', '00100', '00000', '00100'],
  '&': ['01100', '10010', '10100', '01000', '10101', '10010', '01101'],
};

/** 畫 5x7 文字，scale 為放大倍率，回傳實際寬度 */
function drawText(cv, x, y, text, color, scale) {
  const s = Math.max(1, Math.round(scale || 1));
  const str = String(text == null ? '' : text);
  let cx = Math.round(x);
  const cy = Math.round(y);
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const g = GLYPHS[ch] || GLYPHS['?'];
    for (let row = 0; row < 7; row += 1) {
      const bits = g[row];
      for (let col = 0; col < 5; col += 1) {
        if (bits[col] === '1') {
          cv.rect(cx + col * s, cy + row * s, s, s, color);
        }
      }
    }
    cx += 6 * s;
  }
  return str.length * 6 * s;
}

function textWidthOf(text, scale) {
  const s = Math.max(1, Math.round(scale || 1));
  return String(text == null ? '' : text).length * 6 * s;
}

/** 畫線（Bresenham，用於均線與通道） */
function drawLine(cv, x0, y0, x1, y1, color, thick) {
  const t = Math.max(1, Math.round(thick || 1));
  let x = Math.round(x0);
  let y = Math.round(y0);
  const xe = Math.round(x1);
  const ye = Math.round(y1);
  const dx = Math.abs(xe - x);
  const dy = Math.abs(ye - y);
  const sx = x < xe ? 1 : -1;
  const sy = y < ye ? 1 : -1;
  let err = dx - dy;
  for (let guard = 0; guard < 100000; guard += 1) {
    cv.rect(x, y, t, t, color);
    if (x === xe && y === ye) break;
    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      x += sx;
    }
    if (e2 < dx) {
      err += dx;
      y += sy;
    }
  }
}

/** 畫虛線（白色中軸用） */
function drawDashedLine(cv, x0, y0, x1, y1, color, dash, gap, thick) {
  const d = Math.max(1, dash || 6);
  const g = Math.max(1, gap || 4);
  const total = Math.hypot(x1 - x0, y1 - y0);
  if (total <= 0) return;
  const ux = (x1 - x0) / total;
  const uy = (y1 - y0) / total;
  let pos = 0;
  while (pos < total) {
    const segEnd = Math.min(pos + d, total);
    drawLine(
      cv,
      x0 + ux * pos,
      y0 + uy * pos,
      x0 + ux * segEnd,
      y0 + uy * segEnd,
      color,
      thick
    );
    pos = segEnd + g;
  }
}

/** 空心矩形（缺口框） */
function drawRectOutline(cv, x, y, w, h, color) {
  cv.hline(x, x + w, y, color, 1);
  cv.hline(x, x + w, y + h, color, 1);
  cv.vline(x, y, y + h, color, 1);
  cv.vline(x + w, y, y + h, color, 1);
}

/** 倒三角（Inside Bar 標記） */
function drawTriangle(cv, cx, cy, size, color) {
  const s = Math.max(2, Math.round(size || 4));
  for (let r = 0; r < s; r += 1) {
    const half = (s - r) * 0.9;
    cv.hline(cx - half, cx + half, cy + r, color, 1);
  }
}

/**
 * 繪製單一子圖。
 *
 * @param {object} cv    canvas
 * @param {object} d     analyzeAsset 的結果
 * @param {object} box   {x,y,w,h} 繪圖區
 * @param {number} vixCooling
 */
function drawPanel(cv, d, box, vixCooling) {
  /* ── 缺檔守衛 ────────────────────────────────────────────
   * 任何一檔行情暫時抓不到時，analyzeAsset 回的是
   * {ok:false, reason}，沒有 candles 欄位。
   * 若不在此攔下，drawPanel 會在第一行 d.candles.length 就丟
   * TypeError，而 renderDashboard 沒有 try/catch ——
   * 結果是「一檔失敗、整張圖都出不來」，連另外四檔也看不到。
   * 正確行為：該子圖畫一個「缺資料」提示框，其餘照畫。
   */
  const plot = (d && Array.isArray(d.candles)) ? d.candles : null;
  if (!plot || !plot.length) {
    const label = (d && d.cfg && d.cfg.titleZh) || (d && d.key) || '本檔';
    cv.rect(box.x, box.y, box.w, box.h, C.panel);
    drawText(cv, box.x + 10, box.y + 10, `${label} · NO DATA`, C.dn, 1);
    const reason = (d && d.reason) || '本次未取得 K 線資料';
    drawText(cv, box.x + 10, box.y + 24, reason.slice(0, 48), C.label, 1);
    drawText(cv, box.x + 10, box.y + 38, '其餘標的照常顯示', C.label, 1);
    return;
  }
  const n = plot.length;

  /* ---- 版面配置 ---- */
  const padL = 6;
  const padR = 118;          /* 右側留給 Fib 標籤 */
  const padT = 20;
  const padB = 14;
  const plotX = box.x + padL;
  const plotY = box.y + padT;
  const plotW = box.w - padL - padR;
  const plotH = box.h - padT - padB;
  if (plotW < 60 || plotH < 40) return;

  /* ---- 價格範圍（輔助線只在不失真時納入）---- */
  let pLo = Infinity;
  let pHi = -Infinity;
  for (const c of plot) {
    const h = num(c.h);
    const l = num(c.l);
    if (h !== null) pHi = Math.max(pHi, h);
    if (l !== null) pLo = Math.min(pLo, l);
  }
  for (const arr of [d.ema8Arr, d.ema21Arr, d.sma50Arr, d.sma100Arr, d.sma200Arr]) {
    for (const v of arr) {
      if (v !== null) {
        pLo = Math.min(pLo, v);
        pHi = Math.max(pHi, v);
      }
    }
  }
  if (!Number.isFinite(pLo) || !Number.isFinite(pHi)) return;
  const span0 = pHi - pLo || Math.max(1, Math.abs(pHi) * 0.02);

  const cand = [pLo, pHi];
  const consider = (v) => {
    if (v === null || !Number.isFinite(v)) return;
    if (v >= pLo - span0 * 0.4 && v <= pHi + span0 * 0.4) cand.push(v);
  };
  FIB_KEYS.forEach((k) => consider(d.fibs[k]));
  for (const arr of [d.channel.upper, d.channel.lower, d.channel.mid]) {
    consider(Math.min(...arr.filter((x) => Number.isFinite(x))));
    consider(Math.max(...arr.filter((x) => Number.isFinite(x))));
  }

  let yLo = Math.min(...cand);
  let yHi = Math.max(...cand);
  const yPad = (yHi - yLo) * 0.06;
  yLo -= yPad;
  yHi += yPad;

  const px = (i) => plotX + ((i + 0.5) / n) * plotW;
  const py = (price) => plotY + ((yHi - price) / (yHi - yLo)) * plotH;

  const clampY = (v) => Math.max(plotY, Math.min(plotY + plotH, v));

  /* ---- 背景與框線 ---- */
  cv.rect(box.x, box.y, box.w, box.h, C.panel);

  /* ---- 網格 ---- */
  for (let g = 1; g < 5; g += 1) {
    const gy = plotY + (plotH / 5) * g;
    cv.dashedH(plotX, plotX + plotW, Math.round(gy), C.grid, 3, 4, 1);
  }
  for (let g = 1; g < 6; g += 1) {
    const gx = plotX + (plotW / 6) * g;
    cv.dashedV(Math.round(gx), plotY, plotY + plotH, C.grid, 3, 4, 1);
  }

  /* ---- K 線 ---- */
  const cw = Math.max(1, Math.round((plotW / n) * 0.55));
  for (let i = 0; i < n; i += 1) {
    const c = plot[i];
    const o = num(c.o);
    const h = num(c.h);
    const l = num(c.l);
    const cl = num(c.c);
    if (o === null || h === null || l === null || cl === null) continue;
    const x = Math.round(px(i));
    cv.vline(x, clampY(py(h)), clampY(py(l)), C.wick, 1);
    const yo = py(o);
    const yc = py(cl);
    const top = clampY(Math.min(yo, yc));
    const bot = clampY(Math.max(yo, yc));
    cv.rect(x - Math.floor(cw / 2), top, cw, Math.max(1, bot - top), cl >= o ? C.up : C.dn);
  }

  /* ---- ① 五條均線 ---- */
  const drawMa = (arr, color, thick) => {
    let prev = null;
    for (let i = 0; i < n; i += 1) {
      const v = arr[i];
      if (v === null || !Number.isFinite(v)) {
        prev = null;
        continue;
      }
      const cur = { x: px(i), y: clampY(py(v)) };
      if (prev) drawLine(cv, prev.x, prev.y, cur.x, cur.y, color, thick);
      prev = cur;
    }
  };
  drawMa(d.ema8Arr, C.ema8, 1);
  drawMa(d.ema21Arr, C.ema21, 1);
  drawMa(d.sma50Arr, C.sma50, 1);
  drawMa(d.sma100Arr, C.sma100, 1);
  drawMa(d.sma200Arr, C.sma200, 2);

  /* ---- ③ 平行通道（只畫錨點之後）---- */
  const ch = d.channel;
  const from = ch.startIdx;
  const chX0 = px(from);
  const chX1 = px(n - 1);
  const drawCh = (arr, color, dashed) => {
    if (dashed) {
      drawDashedLine(cv, chX0, py(arr[from]), chX1, py(arr[n - 1]), color, 6, 4, 1);
    } else {
      drawLine(cv, chX0, py(arr[from]), chX1, py(arr[n - 1]), color, 1);
    }
  };
  drawCh(ch.upper, C.ema8, false);
  drawCh(ch.lower, C.ema8, false);
  drawCh(ch.mid, C.white, true);

  /* ---- ② 八階斐波那契 ----
   * Python 版用 ax.hlines(xmin=ref_idx, xmax=n+3)，線只從錨點往右
   * 延伸幾根。在那張 2075px 寬的圖上還看得出，搬到 787px 的子圖後
   * 只剩 20–79px，實測稽核判定「8 階水平線 0 條」——等於工具②沒畫。
   * 交易平台的斐波那契慣例是橫貫全寬，這裡照慣例改：
   * 全寬灰線 + 0.5/0.618 兩階提亮，右側留白處標價位。
   *
   * 框外的階數不強行納入 Y 軸（會把 K 線壓扁成細帶），
   * 改在上下邊緣標一個箭頭價位，讓「8 階完整」的資訊不丟。
   */
  const refX = d.anchor ? px(d.anchor.refIdx) : plotX;
  const offTop = [];
  const offBot = [];
  FIB_KEYS.forEach((k) => {
    const price = d.fibs[k];
    if (price === undefined || !Number.isFinite(price)) return;
    const y = py(price);
    if (y < plotY - 2) { offTop.push({ k, price }); return; }
    if (y > plotY + plotH + 2) { offBot.push({ k, price }); return; }
    const empha = k === '0.5' || k === '0.618';
    cv.hline(plotX, plotX + plotW, Math.round(y), empha ? C.white : C.fib, 1);
    const label = `${k} (${round(price, 2)})`;
    drawText(cv, plotX + plotW + 4, Math.round(y) - 3, label, empha ? C.white : C.label, 1);
  });
  /* 框外階數：在邊界標「↑ k」提示還有更高/更低的階 */
  offTop.slice(-2).forEach((o, i) => {
    drawText(cv, plotX + 2 + i * 74, plotY + 1, `^ ${o.k} ${round(o.price, 2)}`, C.fib, 1);
  });
  offBot.slice(0, 2).forEach((o, i) => {
    drawText(cv, plotX + 2 + i * 74, plotY + plotH - 9, `v ${o.k} ${round(o.price, 2)}`, C.fib, 1);
  });
  /* 錨點處加一小段提亮，指示「這是斐波那契的起算位置」 */
  if (d.anchor) {
    cv.vline(Math.round(refX), plotY, plotY + 6, C.white, 1);
  }

  /* ---- ④A 未回補缺口（白色矩形框）---- */
  for (const g of d.gaps) {
    const gx = px(g.idx);
    const yTop = py(g.top);
    const yBot = py(g.bottom);
    const w = Math.max(4, Math.min(plotW * 0.08, (plotW / n) * Math.min(9, g.barsSince + 1)));
    drawRectOutline(cv, Math.round(gx), Math.round(yTop), Math.round(w), Math.round(Math.abs(yBot - yTop)), C.white);
    drawText(cv, Math.round(gx) + 2, Math.round(yTop) - 8,
      `Gap ${round(g.bottom, 0)}-${round(g.top, 0)}`, C.white, 1);
  }

  /* ---- ④B Inside Bar ---- */
  for (const i of d.insideBars) {
    const h = num(plot[i].h);
    if (h === null) continue;
    drawTriangle(cv, Math.round(px(i)), clampY(py(h)) - 7, 4, C.ib);
  }

  /* ---- 標題與徽章 ---- */
  drawText(cv, box.x + 6, box.y + 5, `${d.cfg.title} · 1D`, C.white, 1);
  const lastTxt = `Last: ${round(d.close, 2)}`;
  drawText(cv, box.x + box.w - textWidthOf(lastTxt, 1) - 8, box.y + 5, lastTxt, C.label, 1);

  if (d.key === 'VIX') {
    const ok = vixCooling === true;
    const txt = ok ? 'VIX Cooling (+3)' : 'VIX Elevated';
    drawText(cv, plotX + 3, plotY + 4, txt, ok ? C.up : C.dn, 1);
  } else {
    const col = d.score >= 7 ? C.up : (d.score >= 5 ? C.ema21 : C.dn);
    drawText(cv, plotX + 3, plotY + 4, `Confluence ${d.score}/10`, col, 1);
    drawText(cv, plotX + 3, plotY + 14, d.grade || '', col, 1);
  }

  /* ---- 均線圖例 ---- */
  const legend = [
    ['EMA8', C.ema8],
    ['EMA21', C.ema21],
    ['SMA50', C.sma50],
    ['SMA100', C.sma100],
    ['SMA200', C.sma200],
  ];
  let lx = box.x + 6;
  const ly = box.y + box.h - 9;
  for (const [name, col] of legend) {
    cv.rect(lx, ly + 2, 6, 2, col);
    drawText(cv, lx + 9, ly, name, C.label, 1);
    lx += 9 + textWidthOf(name, 1) + 8;
  }
}

/**
 * 繪製五合一儀表板 PNG。
 * @param {object} snap  buildSnapshot 的結果
 * @returns {Buffer}
 */
function renderDashboard(snap) {
  const W = 1600;
  const H = 1180;
  const cv = createCanvas(W, H, C.bg);

  const gap = 10;
  const topH = Math.round(H * 0.30);
  const restH = H - topH - gap * 2 - 26;

  /* 缺 snap 時也要能出圖：這個函式是 HTTP 端點的直接呼叫對象，
     丟例外等於整個 /api/confluence/chart.png 回 500。 */
  const assets = (snap && snap.assets) ? snap.assets : {};
  const cooling = snap ? snap.vixCooling : null;

  /* 主標題 */
  drawText(cv, 12, 8,
    'Cross-Market Confluence · VIX / ES / NQ / YM / SOX · MA / Fib / Channel / Gap',
    C.white, 1);
  const gen = `Generated ${String((snap && snap.generatedAt) || '').slice(0, 19).replace('T', ' ')}`;
  drawText(cv, W - textWidthOf(gen, 1) - 12, 8, gen, C.label, 1);

  const y0 = 26;
  drawPanel(cv, assets.VIX, { x: 8, y: y0, w: W - 16, h: topH }, cooling);

  const halfW = Math.floor((W - 16 - gap) / 2);
  const rowY2 = y0 + topH + gap;
  const rowY3 = rowY2 + restH / 2 + gap;

  drawPanel(cv, assets.ES, { x: 8, y: rowY2, w: halfW, h: restH / 2 }, cooling);
  drawPanel(cv, assets.NQ, { x: 8 + halfW + gap, y: rowY2, w: halfW, h: restH / 2 }, cooling);
  drawPanel(cv, assets.YM, { x: 8, y: rowY3, w: halfW, h: restH / 2 }, cooling);
  drawPanel(cv, assets.SOX, { x: 8 + halfW + gap, y: rowY3, w: halfW, h: restH / 2 }, cooling);

  return encodePNG(cv.width, cv.height, cv.raw);
}

/* ============================================================
   九、對外：一鍵讀取（含快取）
   ============================================================ */

const CACHE_TTL_MS = 10 * 60 * 1000;
let cache = null;
let cacheAt = 0;

function cacheAgeMs() {
  return cacheAt ? Date.now() - cacheAt : null;
}

function clearCache() {
  cache = null;
  cacheAt = 0;
}

/**
 * 從 datasource 抓五檔 K 線並產生快照。
 *
 * 任一檔失敗都不讓整體失敗：缺的那檔在 assets 裡是 ok:false，
 * 並列進 missing。只有少於 2 檔成功時才回 ok:false。
 *
 * @param {object} opt { datasource, refresh }
 */
async function readDashboard(opt) {
  const o = opt || {};
  const ds = o.datasource;
  if (!ds || typeof ds.chartWithAdj !== 'function') {
    throw new Error('缺少 datasource');
  }

  const force = o.refresh === true;
  if (!force && cache && Date.now() - cacheAt < CACHE_TTL_MS) {
    return Object.assign({}, cache, { cached: true, cacheAgeMs: cacheAgeMs() });
  }

  const started = Date.now();
  const range = o.range || '1y';
  const interval = o.interval || '1d';

  const results = await Promise.all(
    ORDER.map(async (key) => {
      const cfg = ASSETS[key];
      try {
        const res = await ds.chartWithAdj(cfg.ticker, range, interval);
        const candles = (res && Array.isArray(res.candles)) ? res.candles : [];
        return { key, candles, source: res ? res.source : null };
      } catch (e) {
        return { key, candles: [], source: null, error: e.message };
      }
    })
  );

  const map = {};
  const sources = {};
  const errors = {};
  for (const r of results) {
    map[r.key] = r.candles;
    sources[r.key] = r.source;
    if (r.error) errors[r.key] = r.error;
  }

  const snap = buildSnapshot(map);
  snap.sources = sources;
  snap.errors = errors;
  snap.elapsedMs = Date.now() - started;
  snap.cached = false;
  snap.cacheAgeMs = 0;

  if (snap.ok) {
    cache = snap;
    cacheAt = Date.now();
  }

  return snap;
}

/**
 * 一句話結論。
 *
 * 刻意不用「平均分數高/低」這種單維說法：這套評分的四項權重是
 * 情緒(3) + 位置(3) + 結構(2+2)，其中前三項可以同時成立而第四項
 * 全滅——那正是「空頭反彈」的典型長相。只報平均分會把這個矛盾藏起來。
 */
/**
 * 雙軌解讀：指數走勢軌 vs K 線技術軌，逐檔標註「印證 / 衝突」。
 *
 * 為什麼要拆成兩軌而不是合併成一個結論：
 *   兩軌看的東西不同——指數軌看「相對位置」（均線結構、Fib 區間、量能），
 *   K 線軌看「當下這根」的形態（Inside Bar、吞噬、影線、區間壓縮）。
 *   合併會讓「位置偏空但當根出現吞噬」這種重要組合被壓成一句模糊的話。
 *   實戰上真正要問的是「兩軌有沒有互相打臉」，這必須分開講才看得出來。
 *
 * agreement 三態：
 *   'confirm' —— 兩軌同向
 *   'conflict' —— 兩軌反向（最需要注意，通常是轉折或假訊號）
 *   'mixed'   —— 至少一軌中性
 */
function buildDualTrack(snap) {
  if (!snap || !snap.ok) return [];
  const rows = [];

  for (const key of INDEX_KEYS) {
    const d = snap.assets[key];
    if (!d || !d.ok) continue;
    const c = d.candle || {};

    /* ---- 軌 A：指數走勢（相對位置） ---- */
    const above200 = d.sma200 !== null && d.close > d.sma200;
    const emaBull = d.ema8 > d.ema21;
    let idxBias = 'neutral';
    if (above200 && emaBull) idxBias = 'bull';
    else if (!above200 && !emaBull) idxBias = 'bear';

    const idxPoints = [];
    idxPoints.push(emaBull
      ? `EMA8(${round(d.ema8, 2)}) > EMA21(${round(d.ema21, 2)})，短均多排`
      : `EMA8(${round(d.ema8, 2)}) < EMA21(${round(d.ema21, 2)})，短均空排`);
    idxPoints.push(d.sma200 === null
      ? 'SMA200 資料不足'
      : (above200
        ? `站穩 SMA200(${round(d.sma200, 2)})，距 +${round(d.distSma200Pct, 2)}%`
        : `跌破 SMA200(${round(d.sma200, 2)})，距 ${round(d.distSma200Pct, 2)}%`));
    idxPoints.push(`斐波那契位於 ${d.fibZone || '—'}`);
    if (d.volume && d.volume.available) {
      idxPoints.push(`量能 ${d.volume.state}（5/20 日 ${round(d.volume.ratio5v20, 2)}）`);
    } else if (d.volume && d.volume.available === false) {
      idxPoints.push('指數標的無成交量，量能維度不適用');
    }
    if (d.gaps && d.gaps.length) {
      idxPoints.push(`頭頂 ${d.gaps.length} 個未回補向下缺口（最近 ${d.gaps[d.gaps.length - 1].bottom}–${d.gaps[d.gaps.length - 1].top}）`);
    }

    /* ---- 軌 B：K 線技術（當根形態） ---- */
    let klineBias = 'neutral';
    const kPoints = [];
    if (c.trend20Label) {
      kPoints.push(`20 根斜率 ${c.trend20Label}（${round(c.trend20, 2)}%）`);
    }
    if (c.insideLast) {
      kPoints.push(c.consecutiveInside > 1
        ? `連續 ${c.consecutiveInside} 根 Inside Bar，波動收縮待變盤`
        : '最新一根為 Inside Bar，多空暫歇');
    }
    if (c.bullEngulf) kPoints.push('出現看漲吞噬，當根買盤壓過賣盤');
    if (c.bearEngulf) kPoints.push('出現看跌吞噬，當根賣盤壓過買盤');
    if (c.lastShadow) kPoints.push(`最新 K 線${c.lastShadow}`);
    if (c.distToResistancePct !== null && c.distToResistancePct !== undefined) {
      kPoints.push(`距 60 根壓力 ${round(c.resistance60, 2)}（+${round(c.distToResistancePct, 2)}%）、`
        + `距支撐 ${round(c.support60, 2)}（${round(c.distToSupportPct, 2)}%）`);
    }
    if (c.range20Pct !== null && c.range20Pct !== undefined) {
      kPoints.push(`20 根區間振幅 ${round(c.range20Pct, 2)}%`);
    }

    /* K 線軌的偏向：以吞噬與斜率為主，Inside Bar 只算「待變」不給方向。
     *
     * 門檻直接沿用 candleStructure 的 trendEps，不另寫數字。
     * 踩過的坑：這裡原本寫 0.8，而 label() 用 0.25，於是出現
     * 「文字寫 20 根斜率下行（-0.41%）」但偏向判定卻是「中性」——
     * 同一張卡自相矛盾，使用者會覺得程式在亂講。
     * 兩處共用同一個常數後，標籤與偏向永遠一致。 */
    const TREND_EPS = (typeof c.trendEps === 'number') ? c.trendEps : 0.25;
    if (c.bullEngulf) klineBias = 'bull';
    else if (c.bearEngulf) klineBias = 'bear';
    else if (typeof c.trend20 === 'number') {
      if (c.trend20 > TREND_EPS) klineBias = 'bull';
      else if (c.trend20 < -TREND_EPS) klineBias = 'bear';
    }

    /* ---- 兩軌對照 ---- */
    let agreement;
    let note;
    if (idxBias === 'neutral' || klineBias === 'neutral') {
      agreement = 'mixed';
      note = '其中一軌未給出明確方向，無法交叉驗證';
    } else if (idxBias === klineBias) {
      agreement = 'confirm';
      note = idxBias === 'bull'
        ? '位置與當根形態同向偏多，訊號可信度較高'
        : '位置與當根形態同向偏空，弱勢訊號可信度較高';
    } else {
      agreement = 'conflict';
      note = idxBias === 'bear'
        ? '位置偏空但當根形態偏多 —— 屬反彈初期或假突破，需等 K 線軌跟上才可視為轉強'
        : '位置偏多但當根形態偏空 —— 屬多頭回檔，未破關鍵支撐前不必提前離場';
    }

    rows.push({
      key,
      label: d.cfg.titleZh,
      score: d.score,
      idxBias,
      klineBias,
      agreement,
      note,
      idxPoints,
      klinePoints: kPoints,
    });
  }
  return rows;
}

function buildSummary(snap) {
  if (!snap || !snap.ok) return '跨市場資料不足，本次無法判定大盤環境';
  const idx = INDEX_KEYS.map((k) => snap.assets[k]).filter((d) => d && d.ok);
  if (!idx.length) return '跨市場資料不足，本次無法判定大盤環境';

  const total = idx.reduce((s, d) => s + (d.score || 0), 0);
  const avg = total / idx.length;
  const above200 = idx.filter((d) => d.sma200 !== null && d.close > d.sma200).length;
  const emaBull = idx.filter((d) => d.ema8 > d.ema21).length;
  const cooling = snap.vixCooling === true;

  /* 情緒 vs 結構的背離，是這套分析最該講出來的一句話 */
  if (cooling && emaBull === 0 && above200 <= 1) {
    return `VIX 退潮但四檔均線全空頭、僅 ${above200} 檔站穩 SMA200 —— 恐慌退潮後的技術性反彈，不是多頭共振`;
  }
  if (cooling && emaBull >= 3 && above200 >= 3) {
    return `VIX 退潮 + ${emaBull} 檔 EMA 多排 + ${above200} 檔站穩 SMA200 —— 多頭共振成立`;
  }
  if (!cooling && emaBull === 0) {
    return 'VIX 未退潮且四檔均線全空頭 —— 風險偏好收縮，環境偏空';
  }
  return `四檔平均 ${avg.toFixed(1)}/10，EMA 多排 ${emaBull}/4、站穩 SMA200 ${above200}/4`
    + `${cooling ? '、VIX 退潮' : '、VIX 未退潮'} —— 多空分歧，方向待確認`;
}

/**
 * 三層證據裁決：情緒 / 資金 / 結構。
 *
 * 衝突時誰讓誰，是實戰最常問的問題。這裡的優先序是
 * 「結構 > 資金 > 情緒」：情緒是最快翻轉的一層，結構最慢。
 * 只有當三層同向才給「共振」字樣，任一層反對就降級。
 */
function buildVerdict(snap) {
  if (!snap || !snap.ok) {
    return { layers: [], resolved: 'unknown', text: '資料不足，無法裁決' };
  }
  const idx = INDEX_KEYS.map((k) => snap.assets[k]).filter((d) => d && d.ok);
  const layers = [];

  /* ① 情緒層：VIX 相對 EMA8 */
  const cooling = snap.vixCooling === true;
  layers.push({
    layer: '情緒',
    source: 'VIX vs EMA8',
    bias: cooling ? 'bull' : 'bear',
    weight: '低（最快翻轉）',
    detail: cooling
      ? `VIX ${round(snap.vixDetail.close, 2)} 低於 EMA8 ${round(snap.vixDetail.ema8, 2)}，恐慌退潮`
      : `VIX ${round(snap.vixDetail.close, 2)} 未低於 EMA8 ${round(snap.vixDetail.ema8, 2)}，恐慌未退`,
  });

  /* ② 資金層：只有期貨有成交量，指數無量是資料本質 */
  const withVol = idx.filter((d) => d.volume && d.volume.available);
  let volBias = 'na';
  let volDetail = '可用量能樣本不足';
  if (withVol.length) {
    const shrink = withVol.filter((d) => d.volume.ratio5v20 < 0.85).length;
    const expand = withVol.filter((d) => d.volume.ratio5v20 > 1.1).length;
    volBias = shrink > expand ? 'bear' : (expand > shrink ? 'bull' : 'neutral');
    volDetail = withVol
      .map((d) => `${d.key} 5/20 日量比 ${d.volume.ratio5v20.toFixed(2)}`)
      .join('、')
      + (shrink > expand ? ' → 反彈縮量，追價意願不足' : (expand > shrink ? ' → 放量推進' : ' → 量能持平'));
  }
  layers.push({
    layer: '資金',
    source: '期貨 5 日 / 20 日量比',
    bias: volBias,
    weight: '中',
    detail: volDetail,
  });

  /* ③ 結構層：EMA 排列 + SMA200 位置 */
  const emaBull = idx.filter((d) => d.ema8 > d.ema21).length;
  const above200 = idx.filter((d) => d.sma200 !== null && d.close > d.sma200).length;
  const structBias = emaBull >= 3 ? 'bull' : (emaBull === 0 ? 'bear' : 'neutral');
  layers.push({
    layer: '結構',
    source: 'EMA8>EMA21 / 站穩 SMA200',
    bias: structBias,
    weight: '高（最慢翻轉）',
    detail: `EMA 多排 ${emaBull}/${idx.length}、站穩 SMA200 ${above200}/${idx.length}`,
  });

  const bulls = layers.filter((l) => l.bias === 'bull').length;
  const bears = layers.filter((l) => l.bias === 'bear').length;

  let resolved;
  let text;
  if (bulls >= 2 && bears === 0) {
    resolved = 'bull';
    text = '三層同向偏多，共振成立，可順勢而為';
  } else if (bears >= 2 && bulls === 0) {
    resolved = 'bear';
    text = '三層同向偏空，反彈即減碼，不接刀';
  } else if (layers[0].bias === 'bull' && structBias === 'bear') {
    /* 最常見、也最容易被誤讀的一種：情緒先轉、結構沒轉 */
    resolved = 'bear-rally';
    text = '情緒已轉多但結構仍空 —— 這是空頭反彈，不是趨勢反轉；'
      + '依「結構 > 資金 > 情緒」的優先序，以結構為準，反彈視為減碼機會';
  } else if (layers[0].bias === 'bear' && structBias === 'bull') {
    resolved = 'bull-pullback';
    text = '結構仍多但情緒轉空 —— 視為多頭回檔，等 VIX 重新退潮再進場';
  } else {
    resolved = 'mixed';
    text = '三層證據互相扞格，無方向優勢，應降低部位、等訊號收斂';
  }

  return { layers, resolved, bulls, bears, text };
}

/** 診斷報告的資料（給 /api/confluence 的 JSON 用，剔除大陣列） */
function describe(snap) {
  if (!snap) return null;
  const out = {
    ok: snap.ok,
    vixCooling: snap.vixCooling,
    vixDetail: snap.vixDetail,
    avgScore: snap.avgScore,
    scoredCount: snap.scoredCount,
    missing: snap.missing,
    gapAlertCount: snap.gapAlertCount,
    generatedAt: snap.generatedAt,
    elapsedMs: snap.elapsedMs,
    cached: snap.cached === true,
    cacheAgeMs: snap.cacheAgeMs,
    sources: snap.sources,
    errors: snap.errors || {},
    assets: {},
  };

  /* 一句話結論：前端置頂與報告開頭都用它，避免兩處各寫一套措辭 */
  out.summary = buildSummary(snap);
  out.verdict = buildVerdict(snap);
  out.dualTrack = buildDualTrack(snap);

  for (const key of ORDER) {
    const d = snap.assets[key];
    if (!d || !d.ok) {
      out.assets[key] = {
        key,
        ok: false,
        reason: d && d.reason ? d.reason : '無資料',
        label: ASSETS[key].titleZh,
        ticker: ASSETS[key].ticker,
      };
      continue;
    }
    out.assets[key] = {
      key,
      ok: true,
      ticker: d.cfg.ticker,
      label: d.cfg.titleZh,
      title: d.cfg.title,
      role: d.cfg.role,
      minGap: d.cfg.minGap,
      bars: d.bars,
      window: d.window,
      close: round(d.close, 2),
      open: round(d.open, 2),
      high: round(d.high, 2),
      low: round(d.low, 2),
      ema8: round(d.ema8, 2),
      ema21: round(d.ema21, 2),
      sma50: round(d.sma50, 2),
      sma100: round(d.sma100, 2),
      sma200: round(d.sma200, 2),
      distEma8Pct: round(d.distEma8Pct, 2),
      distSma200Pct: round(d.distSma200Pct, 2),
      fibs: Object.keys(d.fibs).reduce((a, k) => {
        a[k] = round(d.fibs[k], 2);
        return a;
      }, {}),
      anchor: d.anchor
        ? {
          highPrice: round(d.anchor.highPrice, 2),
          highDate: d.anchor.highDate,
          lowPrice: round(d.anchor.lowPrice, 2),
          lowDate: d.anchor.lowDate,
          leg: d.anchor.leg,
        }
        : null,
      fibZone: d.fibZone,
      gaps: d.gaps,
      gapCount: d.gaps.length,
      insideBarCount: d.insideBars.length,
      ibLastIdx: d.insideBars.length ? d.insideBars[d.insideBars.length - 1] : null,
      channel: {
        source: d.channel.source,
        slope: round(d.channel.slope, 2),
        width: round(d.channel.width, 2),
        anchorDates: d.channel.anchorDates,
        upperNow: round(d.channel.upper[d.channel.upper.length - 1], 2),
        lowerNow: round(d.channel.lower[d.channel.lower.length - 1], 2),
        midNow: round(d.channel.mid[d.channel.mid.length - 1], 2),
        fitsPrice: d.channel.fitsPrice,
        deviationPctOfSpan: round(d.channel.deviationPctOfSpan, 1),
      },
      maOrder: d.maOrder,
      volume: d.volume.available
        ? {
          available: true,
          avg5: Math.round(d.volume.avg5),
          avg20: Math.round(d.volume.avg20),
          avg60: d.volume.avg60 === null ? null : Math.round(d.volume.avg60),
          ratio5v20: round(d.volume.ratio5v20, 2),
          state: d.volume.state,
          last: Math.round(d.volume.last),
        }
        : { available: false, reason: d.volume.reason },
      candle: {
        trend20: round(d.candle.trend20, 3),
        trend60: round(d.candle.trend60, 3),
        trend20Label: d.candle.trend20Label,
        trend60Label: d.candle.trend60Label,
        trendEps: d.candle.trendEps,
        support60: round(d.candle.support60, 2),
        resistance60: round(d.candle.resistance60, 2),
        distToSupportPct: round(d.candle.distToSupportPct, 2),
        distToResistancePct: round(d.candle.distToResistancePct, 2),
        insideLast: d.candle.insideLast,
        consecutiveInside: d.candle.consecutiveInside,
        bullEngulf: d.candle.bullEngulf,
        bearEngulf: d.candle.bearEngulf,
        lastShadow: d.candle.lastShadow,
        range20Pct: round(d.candle.range20Pct, 2),
      },
      score: d.score,
      maxScore: d.maxScore,
      scoreItems: d.scoreItems,
      grade: d.grade,
      gradeCls: d.gradeCls,
    };
  }

  return out;
}

module.exports = {
  ASSETS,
  ORDER,
  INDEX_KEYS,
  PLOT_BARS,
  FIB_KEYS,
  analyzeAsset,
  buildSnapshot,
  describe,
  buildSummary,
  buildVerdict,
  readDashboard,
  renderDashboard,
  detectGaps,
  findSwingAnchors,
  computeFibs,
  buildChannel,
  volumeContext,
  candleStructure,
  zoneOf,
  scoreIndex,
  gradeOf,
  ema,
  sma,
  clearCache,
  get cacheAgeMs() { return cacheAgeMs(); },
  get cached() { return cache ? { data: cache, at: cacheAt } : null; },
};
