'use strict';

/**
 * 四工具技術分析核心 — 前端圖表與伺服器儀表板的唯一定義
 * ==========================================================
 *
 * 「四工具」指本專案反覆使用的那四組判讀：
 *   ① 五均線        EMA8 / EMA21 / SMA50 / SMA100 / SMA200
 *   ② 八階斐波那契  0 / .236 / .382 / .5 / .618 / .786 / .886 / 1
 *   ③ 平行通道      最近兩個峰連線為上軌，平行下移為下軌，中點為中軸
 *   ④ 缺口與內包    未回補的跳空 + Inside Bar
 *
 * ── 為什麼要抽成獨立模組（而不是 app.js 一份、cross-market.js 一份）──
 *
 * 這兩處算的是**同一件事**，而且會同時出現在使用者眼前：
 *   · 個股 K 線頁（public/app.js 的 drawChart）畫一套 Fib 與通道
 *   · 跨市場共振頁（lib/cross-market.js）畫另一套 Fib 與通道
 *
 * 如果各寫一份，很快就會出現這種情況：同一根 K 線，個股頁標的
 * 斐波那契錨點是 10/28 的高點，共振頁標的是 10/30 的高點——
 * 兩張圖都「看起來合理」，卻互相矛盾，而沒有任何機制會發現。
 * 這正是 lib/trend-core.js 當年抽出來的同一個理由。
 *
 * 所以：**前端載入 /lib/cm-tools.js（瀏覽器 script），伺服器 require
 * 同一支檔案（CommonJS）**。單一實作，不可能漂移。
 *
 * ── 這支模組刻意不做的事 ─────────────────────────────────
 *   · 不讀 DOM、不碰 canvas、不知道顏色（顏色留在繪圖端）
 *   · 不發網路請求（K 線由呼叫端給）
 *   · 不決定要畫幾根（PLOT_BARS 的截尾是繪圖端的決定，不是分析的）
 *
 * ── 與 index-confluence.js 的關係 ────────────────────────
 * 那邊是「共振評分 + 大盤濾網」（11 分制、含整數關卡），
 * 這支只提供**工具本身**（價位、線、標記），不含任何評分權重。
 * 評分留在各自的呼叫端，因為兩邊的評分目的不同。
 *
 * 純 ES5 語法：前端是零依賴 ES5 IIFE，這支必須能直接被瀏覽器載入。
 */

/* eslint-disable no-var */

var CM_DEFAULTS = {
  /**
   * 缺口最小幅度，以「佔現價百分比」表示。
   *
   * 跨市場儀表板用的是絕對點數（ES 15 點、NQ 40 點…），因為那幾檔
   * 指數的價位量級固定。但個股從 8 元到 800 元都有，用固定點數會讓
   * 低價股滿圖缺口、高價股一個都標不出來。
   *
   * 0.5% 是「看得出來、又不會把正常跳動當缺口」的折衷：
   * 台股/美股單日跳空超過 0.5% 已屬明確的真空區。
   * 呼叫端要絕對點數時傳 opt.minGap 即可覆寫。
   */
  minGapPct: 0.5,
  fibRatios: [0, 0.236, 0.382, 0.5, 0.618, 0.786, 0.886, 1],
  fibKeys: ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1'],
  /**
   * 通道貼合度門檻：右緣中軸與現價偏離超過「視窗振幅 × 12%」，
   * 就判定通道外推失真，退回近 20 根水平帶。
   *
   * 這個數字是實測調出來的：0.12 能讓四檔指數都保留斜向通道，
   * 同時擋掉 ES 那種「斜率 +1.59、外推後上軌懸空 500 點」的失敗案例。
   */
  channelFitPct: 0.12,
  /** 斜率標籤門檻：20 根累積 0.25%。見 candleStructure 的說明。 */
  trendEps: 0.25,
};

/* ============================================================
   一、數值工具
   ============================================================ */

/**
 * 把任意輸入轉成有限數，非數值一律回 null。
 *
 * ── 這段為什麼不能只寫 Number.isFinite(Number(v)) ──────────
 * `Number(null)` 是 **0**、`Number('')` 是 **0**、`Number(false)` 是 **0**、
 * `Number([])` 也是 **0**。所以那個看似安全的寫法會把
 *   · 缺少的開盤價（null）
 *   · 空字串欄位（''）
 *   · 布林誤值（false）
 * 全部當成「價格 = 0」。
 *
 * 後果不是崩潰，而是**靜默算錯**：
 *   · 一根 l=null 的 K 線被當成最低價 0 → 整張圖的 Y 軸從 0 拉到現價，
 *     K 線被壓成一條細帶（正是規格 A6 要防的事）
 *   · Fib 錨點的低點變成 0 → 八階全部落在荒謬價位
 *   · 缺口偵測把 null 當 0 → 每一根都是「巨大的向下跳空」
 * 這些都不會報錯，圖還是畫得出來，只是全錯。
 *
 * 所以先明確擋掉 null / undefined / '' / 布林，再驗有限性。
 */
function cmNum(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  var n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function cmRound(v, d) {
  var n = cmNum(v);
  if (n === null) return null;
  var p = Math.pow(10, d == null ? 2 : d);
  return Math.round(n * p) / p;
}

function cmMean(arr) {
  if (!arr.length) return null;
  var s = 0;
  for (var i = 0; i < arr.length; i += 1) s += arr[i];
  return s / arr.length;
}

function cmPercentile(arr, p) {
  if (!arr.length) return null;
  var s = arr.slice().sort(function (a, b) { return a - b; });
  var idx = (s.length - 1) * p;
  var lo = Math.floor(idx);
  var hi = Math.ceil(idx);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

/** 線性迴歸斜率（最小平方法，x 為 0..n-1） */
function cmSlopeOf(arr) {
  var n = arr.length;
  if (n < 2) return 0;
  var mx = (n - 1) / 2;
  var my = cmMean(arr);
  var acc = 0;
  var den = 0;
  for (var i = 0; i < n; i += 1) {
    acc += (i - mx) * (arr[i] - my);
    den += (i - mx) * (i - mx);
  }
  return den === 0 ? 0 : acc / den;
}

function cmDateOf(candle) {
  var t = cmNum(candle && candle.t);
  if (t === null) return '';
  var d = new Date(t);
  if (isNaN(d.getTime())) return '';
  /* 用 UTC 避免時區把日期推前後一天 */
  return d.toISOString().slice(0, 10);
}

/* ============================================================
   二、指標
   ============================================================ */

/**
 * EMA：adjust=false 的遞迴式（與 Python pandas 的 ewm 一致）。
 *
 * 注意它**沒有暖機期**——第一根就直接用該根收盤價起算。
 * 這與 SMA 不同（SMA 前 period-1 根回 null），是刻意的：
 * pandas 的 ewm(adjust=False) 就是這樣，而回測基準是 pandas。
 */
function cmEma(values, span) {
  var out = [];
  if (!values.length) return out;
  var k = 2 / (span + 1);
  var prev = values[0];
  out.push(prev);
  for (var i = 1; i < values.length; i += 1) {
    prev = values[i] * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

/** SMA：前 period-1 根為 null */
function cmSma(values, period) {
  var out = new Array(values.length).fill(null);
  var sum = 0;
  for (var i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/**
 * 五均線一次算齊。
 *
 * ── 呼叫端必讀：指標一定要在「完整序列」上算，再截尾 ──────────
 * 若只在最後 160 根上算 SMA200，rolling(200) 永遠湊不滿 →
 * sma200 恆為 null，連帶讓「站穩年線 +2」這項永久失分。
 * 這個 bug 在移植 Python 版時真的發生過（YM 從 8 分掉到 6 分）。
 *
 * 所以本函式接受 closesAll（完整收盤序列）＋ offset（畫面起點），
 * 內部在完整序列上算、再切出畫面那一段回傳。呼叫端不必自己處理。
 */
function cmMaSet(closesAll, offset, len) {
  var all = Array.isArray(closesAll) ? closesAll : [];
  var off = Math.max(0, offset || 0);
  var n = len == null ? Math.max(0, all.length - off) : len;
  var tail = function (arr) { return arr.slice(off, off + n); };
  return {
    ema8Arr: tail(cmEma(all, 8)),
    ema21Arr: tail(cmEma(all, 21)),
    sma50Arr: tail(cmSma(all, 50)),
    sma100Arr: tail(cmSma(all, 100)),
    sma200Arr: tail(cmSma(all, 200)),
  };
}

/* ============================================================
   三、斐波那契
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
 * 回檔與反彈都適用同一條式子，差別只在「回撤位是支撐還是壓力」——
 * 那個差別由 leg 表達，不改變價位。
 */
function cmFindSwingAnchors(candles) {
  if (!candles || !candles.length) return null;
  var n = candles.length;
  var highIdx = 0;
  var lowIdx = 0;
  var highP = -Infinity;
  var lowP = Infinity;
  for (var i = 0; i < n; i += 1) {
    var h = cmNum(candles[i].h);
    var l = cmNum(candles[i].l);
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

  var leg = 'flat';
  if (highIdx < lowIdx) leg = 'down';
  else if (lowIdx < highIdx) leg = 'up';

  return {
    highIdx: highIdx,
    highPrice: highP,
    highDate: cmDateOf(candles[highIdx]),
    lowIdx: lowIdx,
    lowPrice: lowP,
    lowDate: cmDateOf(candles[lowIdx]),
    leg: leg,
    /* 較晚的那一端：繪圖端拿它當「階數起算線」的位置 */
    refIdx: Math.max(highIdx, lowIdx),
    valid: highP > lowP,
  };
}

function cmComputeFibs(lowP, highP, ratios, keys) {
  var rs = ratios || CM_DEFAULTS.fibRatios;
  var ks = keys || CM_DEFAULTS.fibKeys;
  var diff = highP - lowP;
  var out = {};
  for (var i = 0; i < ks.length; i += 1) {
    out[ks[i]] = highP - rs[i] * diff;
  }
  return out;
}

/* ============================================================
   四、缺口與內包
   ============================================================ */

/** 把 minGap / minGapPct 解析成實際的點數門檻 */
function cmResolveMinGap(candles, opt) {
  var o = opt || {};
  if (cmNum(o.minGap) !== null && o.minGap > 0) return cmNum(o.minGap);
  var ref = 0;
  if (candles && candles.length) {
    var c = cmNum(candles[candles.length - 1].c);
    if (c !== null) ref = Math.abs(c);
  }
  if (!ref) return 0;
  var pct = cmNum(o.minGapPct);
  if (pct === null) pct = CM_DEFAULTS.minGapPct;
  return ref * (pct / 100);
}

/**
 * 未回補缺口。
 * 向下：prevLow − curHigh >= minGap；向上：curLow − prevHigh >= minGap。
 * 未回補 = 缺口形成後，後續 K 線沒有走進真空區。
 *
 * idx 是「相對於傳入陣列的索引」，不是絕對索引。
 * 呼叫端若傳入的是完整序列的子集，要自己加偏移。
 */
function cmDetectGaps(candles, opt) {
  var out = [];
  var n = candles ? candles.length : 0;
  if (n < 2) return out;
  var g = cmResolveMinGap(candles, opt);
  if (g === null || g <= 0) return out;

  for (var i = 1; i < n; i += 1) {
    var prevL = cmNum(candles[i - 1].l);
    var prevH = cmNum(candles[i - 1].h);
    var curH = cmNum(candles[i].h);
    var curL = cmNum(candles[i].l);
    if (prevL === null || prevH === null || curH === null || curL === null) continue;

    /* 向下跳空：今日最高仍低於昨日最低 */
    if (prevL - curH >= g) {
      var topD = prevL;
      var botD = curH;
      var filledD = false;
      for (var j = i + 1; j < n; j += 1) {
        var hj = cmNum(candles[j].h);
        if (hj !== null && hj >= topD) { filledD = true; break; }
      }
      if (!filledD) {
        out.push({
          idx: i,
          dir: 'down',
          top: cmRound(topD, 2),
          bottom: cmRound(botD, 2),
          size: cmRound(topD - botD, 2),
          date: cmDateOf(candles[i]),
          barsAgo: n - 1 - i,
        });
      }
    }

    /* 向上跳空：今日最低仍高於昨日最高 */
    if (curL - prevH >= g) {
      var topU = curL;
      var botU = prevH;
      var filledU = false;
      for (var k2 = i + 1; k2 < n; k2 += 1) {
        var lk = cmNum(candles[k2].l);
        if (lk !== null && lk <= botU) { filledU = true; break; }
      }
      if (!filledU) {
        out.push({
          idx: i,
          dir: 'up',
          top: cmRound(topU, 2),
          bottom: cmRound(botU, 2),
          size: cmRound(topU - botU, 2),
          date: cmDateOf(candles[i]),
          barsAgo: n - 1 - i,
        });
      }
    }
  }
  out.sort(function (a, b) { return a.idx - b.idx; });
  return out;
}

/**
 * Inside Bar：當根高點低於前根高點、低點高於前根低點（完全被包住）。
 *
 * 連續內包只標**最新一根**。
 * 理由是畫圖：盤整期可能連 5 根都在前一根的範圍內，
 * 全部標出來會灑滿三角，反而看不出「壓縮到極致」這個訊息。
 * 記最新的那根，語意就是「壓縮到現在還沒解決」。
 */
function cmDetectInsideBars(candles) {
  var out = [];
  var n = candles ? candles.length : 0;
  for (var i = 1; i < n; i += 1) {
    var h = cmNum(candles[i].h);
    var l = cmNum(candles[i].l);
    var ph = cmNum(candles[i - 1].h);
    var pl = cmNum(candles[i - 1].l);
    if (h === null || l === null || ph === null || pl === null) continue;
    if (h < ph && l > pl) {
      if (out.length && i - out[out.length - 1] <= 2) out[out.length - 1] = i;
      else out.push(i);
    }
  }
  return out;
}

/** 連續內包根數（供文字判讀用，與 cmDetectInsideBars 的標記是兩件事） */
function cmConsecutiveInside(candles) {
  var n = candles ? candles.length : 0;
  var cnt = 0;
  for (var i = n - 1; i >= 1; i -= 1) {
    var h = cmNum(candles[i].h);
    var l = cmNum(candles[i].l);
    var ph = cmNum(candles[i - 1].h);
    var pl = cmNum(candles[i - 1].l);
    if (h === null || l === null || ph === null || pl === null) break;
    if (h < ph && l > pl) cnt += 1;
    else break;
  }
  return cnt;
}

/* ============================================================
   五、平行通道
   ============================================================ */

/**
 * 找「最近的兩個」顯著波段高點。
 *
 * 為什麼是「最近」而不是「最高」：Python 版第一版取高度前 2 名，
 * 實測 ES 選到 6 月與 10 月兩峰，斜率 +1.59，外推到最後一根得
 * 上軌 7961 —— 而視窗最高才 7897、現價 7390，通道整條懸空 500 點。
 * 規格寫的是「近期兩個」，近期 = 靠近現在，外推才不失真。
 */
function cmFindRecentPeaks(highs, gap) {
  var n = highs.length;
  var g = gap == null ? 15 : gap;
  if (n < g * 2) return [];
  var w = 3;
  var cand = [];
  for (var i = w; i < n - w; i += 1) {
    var v = highs[i];
    if (v === null) continue;
    var isMax = true;
    var sawSelf = 0;
    for (var j = i - w; j <= i + w; j += 1) {
      var x = highs[j];
      if (x === null) continue;
      if (x > v) { isMax = false; break; }
      if (x === v) sawSelf += 1;
    }
    if (isMax && sawSelf === 1) cand.push(i);
  }
  if (cand.length < 2) return [];

  var picked = [];
  for (var c = cand.length - 1; c >= 0; c -= 1) {
    var cc = cand[c];
    var far = true;
    for (var p = 0; p < picked.length; p += 1) {
      if (Math.abs(cc - picked[p]) < g) { far = false; break; }
    }
    if (far) picked.push(cc);
    if (picked.length === 2) break;
  }
  if (picked.length < 2) return [];
  return picked.sort(function (a, b) { return a - b; });
}

/**
 * 平行通道。
 * 上軌 = 最近兩個峰連線；下軌 = 上軌平行下移；中軸 = 兩軌中點。
 * 寬度取低點偏離上軌的 10% 分位（不是最大值——最大值會被單一暴跌撐爆）。
 * 有效性：右緣中軸與現價偏離 > 視窗振幅 × 12% 就退回水平帶。
 *
 * @param {Array}  candles
 * @param {number} [highIdx] 單峰退化時的錨點；不給就用最後一根
 * @param {object} [opt]     { channelFitPct }
 */
function cmBuildChannel(candles, highIdx, opt) {
  var n = candles ? candles.length : 0;
  if (!n) return null;
  var o = opt || {};
  var fitPct = cmNum(o.channelFitPct);
  if (fitPct === null) fitPct = CM_DEFAULTS.channelFitPct;

  var highs = [];
  var lows = [];
  var closes = [];
  var valid = [];
  for (var i0 = 0; i0 < n; i0 += 1) {
    var hi = cmNum(candles[i0].h);
    var lo = cmNum(candles[i0].l);
    highs.push(hi);
    lows.push(lo);
    closes.push(cmNum(candles[i0].c));
    /* 峰偵測不能吃 null，用 -Infinity 讓它自然不成為峰 */
    valid.push(hi === null ? -Infinity : hi);
  }

  var anchorIdx = cmNum(highIdx);
  if (anchorIdx === null || anchorIdx < 0 || anchorIdx >= n) anchorIdx = n - 1;

  var peaks = cmFindRecentPeaks(valid, 15);

  var slope;
  var anchorX;
  var anchorY;
  var src;
  var anchorDates;

  if (peaks.length === 2) {
    var x1 = peaks[0];
    var x2 = peaks[1];
    slope = (valid[x2] - valid[x1]) / Math.max(1, x2 - x1);
    anchorX = x1;
    anchorY = valid[x1];
    src = 'two_swing_highs';
    anchorDates = [cmDateOf(candles[x1]), cmDateOf(candles[x2])];
  } else {
    var seg = [];
    for (var i1 = anchorIdx; i1 < n; i1 += 1) if (highs[i1] !== null) seg.push(highs[i1]);
    slope = seg.length >= 5 ? cmSlopeOf(seg) : 0;
    anchorX = anchorIdx;
    anchorY = highs[anchorIdx];
    src = 'single_high_regression';
    anchorDates = [cmDateOf(candles[anchorIdx])];
  }
  if (anchorY === null || !Number.isFinite(anchorY)) return null;

  /* upper 必須可重新指派：通道不貼合現價時整個退回水平帶 */
  var upper = [];
  for (var i2 = 0; i2 < n; i2 += 1) upper.push(anchorY + slope * (i2 - anchorX));

  var dev = [];
  for (var i3 = anchorX; i3 < n; i3 += 1) {
    if (lows[i3] === null) continue;
    var dv = upper[i3] - lows[i3];
    if (Number.isFinite(dv) && dv > 0) dev.push(dv);
  }

  var hiMax = -Infinity;
  var loMin = Infinity;
  for (var i4 = 0; i4 < n; i4 += 1) {
    if (highs[i4] !== null) hiMax = Math.max(hiMax, highs[i4]);
    if (lows[i4] !== null) loMin = Math.min(loMin, lows[i4]);
  }
  if (!Number.isFinite(hiMax) || !Number.isFinite(loMin)) return null;
  var span = hiMax - loMin;

  var width;
  if (dev.length >= 5) width = cmPercentile(dev, 0.1);
  else if (dev.length) width = Math.min.apply(null, dev);
  else width = span * 0.5;
  if (!Number.isFinite(width) || width < span * 0.08) width = span * 0.25;

  var lower = [];
  var mid = [];
  for (var i5 = 0; i5 < n; i5 += 1) {
    lower.push(upper[i5] - width);
    mid.push((upper[i5] + lower[i5]) / 2);
  }

  var spanAll = Math.max(1e-9, hiMax - loMin);
  var lastMid = mid[n - 1];
  var lastClose = closes[n - 1];
  var deviation = (lastMid === null || lastClose === null)
    ? Infinity
    : Math.abs(lastMid - lastClose);
  var fits = deviation <= spanAll * fitPct;

  if (!fits) {
    /* 退回近 20 根水平帶 */
    var from = Math.max(0, n - 20);
    var top = -Infinity;
    var bot = Infinity;
    for (var i6 = from; i6 < n; i6 += 1) {
      if (highs[i6] !== null) top = Math.max(top, highs[i6]);
      if (lows[i6] !== null) bot = Math.min(bot, lows[i6]);
    }
    if (!Number.isFinite(top) || !Number.isFinite(bot)) return null;
    upper = new Array(n).fill(top);
    lower = new Array(n).fill(bot);
    mid = new Array(n).fill((top + bot) / 2);
    width = top - bot;
    slope = 0;
    src = 'horizontal_recent_band';
    anchorDates = [cmDateOf(candles[from]), cmDateOf(candles[n - 1])];
  }

  return {
    upper: upper,
    lower: lower,
    mid: mid,
    slope: slope,
    width: width,
    source: src,
    anchorDates: anchorDates,
    fitsPrice: fits,
    deviationPctOfSpan: Number.isFinite(deviation) ? (deviation / spanAll) * 100 : null,
    startIdx: src === 'horizontal_recent_band'
      ? Math.max(0, n - 20)
      : (peaks.length === 2 ? peaks[0] : anchorIdx),
  };
}

/* ============================================================
   六、K 線結構（文字判讀用）
   ============================================================ */

function cmCandleStructure(candles) {
  var n = candles ? candles.length : 0;
  if (!n) {
    return {
      trend20: null, trend60: null,
      trend20Label: '資料不足', trend60Label: '資料不足',
      trendEps: CM_DEFAULTS.trendEps,
      support60: null, resistance60: null,
      distToSupportPct: null, distToResistancePct: null,
      insideLast: false, consecutiveInside: 0,
      bullEngulf: false, bearEngulf: false,
      lastShadow: null, range20Pct: null,
    };
  }
  var closes = [];
  var opens = [];
  var highs = [];
  var lows = [];
  for (var i = 0; i < n; i += 1) {
    closes.push(cmNum(candles[i].c));
    opens.push(cmNum(candles[i].o));
    highs.push(cmNum(candles[i].h));
    lows.push(cmNum(candles[i].l));
  }
  var close = closes[n - 1];

  var trendPct = function (seg) {
    var clean = seg.filter(function (v) { return v !== null; });
    if (clean.length < 5) return null;
    var m = cmMean(clean);
    if (!m) return null;
    return (cmSlopeOf(clean) / m) * 100;
  };

  var t20 = trendPct(closes.slice(-20));
  var t60 = n >= 60 ? trendPct(closes.slice(-60)) : null;

  /**
   * 斜率標籤門檻。0.25 的意思是「20 根累積 0.25%」——
   * 不是「一天 0.25%」。用過大於 0.5 的門檻會讓幾乎所有盤整期
   * 都被標成「橫向」，反而失去區分力；用 0.25 剛好把
   * -0.24%（真橫向）與 -0.41%（緩跌）分開。
   *
   * 這個常數同時被雙軌解讀的偏向判定引用（透過對外揭露的 trendEps），
   * 避免兩處各寫一個數字而出現「標籤寫下行、偏向判中性」的矛盾。
   */
  var TREND_EPS = CM_DEFAULTS.trendEps;
  var label = function (t) {
    if (t === null) return '資料不足';
    if (t > TREND_EPS) return '上行';
    if (t < -TREND_EPS) return '下行';
    return '橫向';
  };

  var w = Math.min(60, n);
  var hiSeg = highs.slice(-w).filter(function (v) { return v !== null; });
  var loSeg = lows.slice(-w).filter(function (v) { return v !== null; });
  var res = hiSeg.length ? Math.max.apply(null, hiSeg) : null;
  var sup = loSeg.length ? Math.min.apply(null, loSeg) : null;

  var inside = n >= 2 && highs[n - 1] < highs[n - 2] && lows[n - 1] > lows[n - 2];
  var bullEngulf = n >= 2
    && closes[n - 1] > opens[n - 1] && closes[n - 2] < opens[n - 2]
    && closes[n - 1] >= opens[n - 2] && opens[n - 1] <= closes[n - 2];
  var bearEngulf = n >= 2
    && closes[n - 1] < opens[n - 1] && closes[n - 2] > opens[n - 2]
    && closes[n - 1] <= opens[n - 2] && opens[n - 1] >= closes[n - 2];

  var shadowKind = function (i) {
    if (i < 0 || highs[i] === null || lows[i] === null) return null;
    var rng = highs[i] - lows[i];
    if (rng <= 0) return null;
    var body = Math.abs(closes[i] - opens[i]);
    if (body / rng > 0.35) return null;
    var upSh = highs[i] - Math.max(opens[i], closes[i]);
    var dnSh = Math.min(opens[i], closes[i]) - lows[i];
    if (upSh / rng >= 0.55) return '長上影（上方賣壓）';
    if (dnSh / rng >= 0.55) return '長下影（下方承接）';
    return null;
  };

  var h20 = highs.slice(-20).filter(function (v) { return v !== null; });
  var l20 = lows.slice(-20).filter(function (v) { return v !== null; });

  return {
    trend20: t20,
    trend60: t60,
    trend20Label: label(t20),
    trend60Label: label(t60),
    /* 對外揭露門檻，讓雙軌解讀用同一套標準判偏向 */
    trendEps: TREND_EPS,
    support60: cmRound(sup, 2),
    resistance60: cmRound(res, 2),
    distToSupportPct: (close && sup) ? ((close - sup) / close) * 100 : null,
    distToResistancePct: (close && res) ? ((res - close) / close) * 100 : null,
    insideLast: inside,
    consecutiveInside: cmConsecutiveInside(candles),
    bullEngulf: bullEngulf,
    bearEngulf: bearEngulf,
    lastShadow: shadowKind(n - 1),
    range20Pct: (close && h20.length && l20.length)
      ? ((Math.max.apply(null, h20) - Math.min.apply(null, l20)) / close) * 100
      : null,
  };
}

/* ============================================================
   七、對外：一次算齊四工具
   ============================================================ */

/**
 * 在給定的 K 線陣列上一次算齊四工具。
 *
 * ── 參數的兩種用法 ────────────────────────────────────────
 * 【伺服器／儀表板】只需傳 candles，一切在該陣列上算：
 *     cmFourTools(bars)
 *
 * 【前端圖表】要避免縮放改變均線數值，需補 warmup：
 *     cmFourTools(visibleSeries, { closesAll: fullCloses, offset: viewStart })
 *
 * closesAll 是「完整序列的收盤價陣列」，offset 是 visibleSeries[0]
 * 在完整序列中的位置。給了這兩個，五均線就在完整序列上算再截尾，
 * 放大到最後 60 根時 SMA200 不會突然變成 null。
 *
 * 但 notice：**斐波那契與通道不吃 warmup**。
 * 這兩者的錨點（視窗高低點、最近兩個峰）本來就是「由可見範圍決定」，
 * 換了縮放範圍就該換一組價位——那是它們的定義，不是 bug。
 * 均線是移動平均，與視窗無關；斐波那契是波段比例，與視窗有關。
 * 兩者性質不同，不能為了「看起來一致」而強制同源。
 *
 * @param {Array}  candles  [{t,o,h,l,c,v}]
 * @param {object} [opt]    { closesAll, offset, minGap, minGapPct, channelFitPct }
 */
function cmFourTools(candles, opt) {
  var o = opt || {};
  var bars = Array.isArray(candles) ? candles : [];
  var n = bars.length;
  if (!n) {
    return { ok: false, reason: '無 K 線資料', n: 0 };
  }

  var closes = [];
  for (var i = 0; i < n; i += 1) closes.push(cmNum(bars[i].c));
  var close = closeOf(closes);

  /* ---- ① 五均線 ---- */
  var closesAll = Array.isArray(o.closesAll) && o.closesAll.length
    ? o.closesAll
    : closes;
  var offset = cmNum(o.offset);
  if (offset === null || offset < 0) offset = Math.max(0, closesAll.length - n);
  var ma = cmMaSet(closesAll, offset, n);
  var last = function (arr) {
    for (var k = arr.length - 1; k >= 0; k -= 1) {
      if (arr[k] !== null && arr[k] !== undefined) return arr[k];
    }
    return null;
  };

  /* ---- ② 斐波那契 ---- */
  var anchor = cmFindSwingAnchors(bars);
  var fibs = anchor ? cmComputeFibs(anchor.lowPrice, anchor.highPrice, o.fibRatios, o.fibKeys) : {};

  /* ---- ③ 平行通道 ---- */
  var channel = cmBuildChannel(bars, anchor ? anchor.highIdx : n - 1, o);

  /* ---- ④ 缺口與內包 ---- */
  var gaps = cmDetectGaps(bars, o);
  var insideBars = cmDetectInsideBars(bars);

  return {
    ok: true,
    n: n,
    close: close,
    ma: {
      ema8: last(ma.ema8Arr),
      ema21: last(ma.ema21Arr),
      sma50: last(ma.sma50Arr),
      sma100: last(ma.sma100Arr),
      sma200: last(ma.sma200Arr),
      ema8Arr: ma.ema8Arr,
      ema21Arr: ma.ema21Arr,
      sma50Arr: ma.sma50Arr,
      sma100Arr: ma.sma100Arr,
      sma200Arr: ma.sma200Arr,
    },
    fib: { anchor: anchor, levels: fibs, keys: o.fibKeys || CM_DEFAULTS.fibKeys },
    channel: channel,
    gaps: gaps,
    insideBars: insideBars,
    candle: cmCandleStructure(bars),
    minGap: cmResolveMinGap(bars, o),
  };
}

/** 取最後一個有效收盤價（尾端偶有 null） */
function closeOf(closes) {
  for (var i = closes.length - 1; i >= 0; i -= 1) {
    if (closes[i] !== null) return closes[i];
  }
  return null;
}

/* ==================== 匯出 ==================== */

var CM_TOOLS = {
  CM_DEFAULTS: CM_DEFAULTS,
  num: cmNum,
  round: cmRound,
  mean: cmMean,
  percentile: cmPercentile,
  slopeOf: cmSlopeOf,
  dateOf: cmDateOf,
  ema: cmEma,
  sma: cmSma,
  maSet: cmMaSet,
  findSwingAnchors: cmFindSwingAnchors,
  computeFibs: cmComputeFibs,
  resolveMinGap: cmResolveMinGap,
  detectGaps: cmDetectGaps,
  detectInsideBars: cmDetectInsideBars,
  consecutiveInside: cmConsecutiveInside,
  findRecentPeaks: cmFindRecentPeaks,
  buildChannel: cmBuildChannel,
  candleStructure: cmCandleStructure,
  fourTools: cmFourTools,
};

if (typeof module !== 'undefined' && module.exports) module.exports = CM_TOOLS;
if (typeof window !== 'undefined') window.CMTools = CM_TOOLS;
