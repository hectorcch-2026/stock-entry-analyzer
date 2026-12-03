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
   五、平行通道（轉折點包絡線 ＋ 結構分段）
   ============================================================ */

/**
 * ── 為什麼要整段換掉 ────────────────────────────────────────
 *
 * 舊版是「最近兩個峰連線為上軌，再平行下移一個固定寬度為下軌」。
 * 實際畫在圖上有三個結構性缺陷，而且是互相加乘的：
 *
 * ① **下軌不是支撐線**。它是上軌平移出來的數學副產品，從頭到尾
 *    沒碰過任何一根 K 線的低點。使用者看到「價格一直貼著上軌、
 *    下軌遠在天邊」，那不是通道，那是一條線加一條裝飾線。
 *
 * ② **斜率由兩個峰決定**。若最近兩個峰高度相近（高檔震盪），
 *    斜率接近 0，整條通道變成水平帶，看不出主升段的角度；
 *    若兩峰高度差大，斜率又被單一事件綁死。
 *
 * ③ **三條線都從第 0 根畫起**。起漲前的底部橫盤區在左邊，
 *    那一段根本沒有通道可言，但線照樣畫過去 —— 就是「左半邊懸空」。
 *
 * ── 新版的三個規則（對應規格） ────────────────────────────
 *
 * 規則一：**Pivot 偵測**。左右各 3 根皆低於該點 = Pivot High，
 *         左右各 3 根皆高於該點 = Pivot Low（w=3，可調）。
 *         用 pivot 而不是「區間最高/最低」，是因為最高點常常是
 *         一根孤立的插針，連上去的線毫無代表性。
 *
 * 規則二：**結構分段**。先找最近一個主要波段（從極值 pivot 起算），
 *         再判斷這一段是「單向推進」還是「高檔震盪」：
 *           · 極值 pivot 必須落在視窗後 55% 內，否則視為「舊高點 +
 *             之後一路下跌」，那種情況畫上升通道沒有意義
 *           · 若最近 35% 的區間高度 ≤ 全段 45%，判定為高檔震盪，
 *             改畫「近期微調通道」（拒絕採納過度外推的遠端極值）
 *         通道只從結構起點開始畫，**左邊不補線**。
 *
 * 規則三：**Pivot 錨定上下軌**。
 *           · 上升通道：連 2 個以上顯著波段低點為下軌（支撐），
 *             再平行上移到區間最高點為上軌（阻力）
 *           · 下降通道：連 2 個以上顯著波段高點為上軌，平行下移到最低點
 *           · 橫盤：直接取區間高低
 *         錨定完成後強制微調，保證 100% 的 K 線實體與影線都在通道內
 *         （見 envelopeNudge）。
 *
 * @param {Array}  candles
 * @param {number} [highIdx] 保留參數（舊呼叫端會傳），新版不使用
 * @param {object} [opt] { channelFitPct, pivotWidth, ... }
 */

/**
 * 序列對時間的回歸斜率，除以 span 正規化成「每根走掉多少振幅」。
 *
 * 為什麼要正規化：原始斜率單位是「每根多少錢」，同一段走勢
 * 換成指數（8000 點）與個股（150 元）數字差 50 倍，門檻沒法共用。
 * 除以 span 之後就變成無因次量，兩邊可以共用同一個門檻。
 *
 * 為什麼用中價而不是收盤價：收盤價會被最後一根的跳空綁死；
 * 中價（(h+l)/2）對稱地看當根的上下邊界，對單根異常不敏感。
 */
function cmNormalizedSlope(series, span) {
  var n = series ? series.length : 0;
  if (n < 3) return 0;
  if (!(span > 0)) return 0;
  var cnt = 0;
  var sumX = 0;
  var sumY = 0;
  for (var i = 0; i < n; i += 1) {
    if (series[i] === null) continue;
    sumX += i;
    sumY += series[i];
    cnt += 1;
  }
  if (cnt < 3) return 0;
  var mx = sumX / cnt;
  var my = sumY / cnt;
  var num = 0;
  var den = 0;
  for (var j = 0; j < n; j += 1) {
    if (series[j] === null) continue;
    var dx = j - mx;
    num += dx * (series[j] - my);
    den += dx * dx;
  }
  if (!(den > 0)) return 0;
  var m = num / den;
  if (!Number.isFinite(m)) return 0;
  return m / span;
}

/** 找 pivot 高點／低點。索引只在 [w, n-1-w] 之間，邊界不可能成 pivot。 */
function cmPivotPoints(highs, lows, w) {
  var n = highs.length;
  var out = { highs: [], lows: [] };
  if (n < w * 2 + 1) return out;

  for (var i = w; i <= n - 1 - w; i += 1) {
    var h = highs[i];
    if (h !== null) {
      var isHigh = true;
      for (var a = i - w; a <= i + w; a += 1) {
        if (a === i) continue;
        var ha = highs[a];
        if (ha !== null && ha > h) { isHigh = false; break; }
      }
      if (isHigh) out.highs.push({ idx: i, price: h });
    }

    var l = lows[i];
    if (l !== null) {
      var isLow = true;
      for (var b = i - w; b <= i + w; b += 1) {
        if (b === i) continue;
        var lb = lows[b];
        if (lb !== null && lb < l) { isLow = false; break; }
      }
      if (isLow) out.lows.push({ idx: i, price: l });
    }
  }
  return out;
}

/**
 * 在一組 pivot 中挑「顯著」的幾個。
 *
 * 顯著 = 相對前一個被選中的 pivot 有足夠位移（>= span * minMove）。
 * 為什麼需要：一段平滑上漲裡每 7 根就有一個 pivot，全部連起來
 * 等於沿著價格走，斜率被噪音主導。只留「轉折幅度夠大」的，
 * 線才代表結構。
 */
function cmPickSignificant(pivots, span, minMove, fromIdx) {
  var arr = pivots.slice().sort(function (a, b) { return a.idx - b.idx; });
  var picked = [];
  for (var i = 0; i < arr.length; i += 1) {
    var p = arr[i];
    if (fromIdx !== undefined && fromIdx !== null && p.idx < fromIdx) continue;
    var prev = picked[picked.length - 1];
    if (!prev || Math.abs(p.price - prev.price) >= span * minMove) picked.push(p);
    else if (p.price > prev.price && picked.length) picked[picked.length - 1] = p; /* 同向推進取更高者 */
  }
  return picked;
}

/**
 * 用一組 pivot 擬合直線，再「平移」到包絡所有 K 線。
 *
 * 這是規則三的核心。作法：
 *   ① 對 pivot 做最小平方擬合得到初始斜率 m
 *   ② 算出所有 pivot 相對該線的殘差，取「最外側」那個當偏移量
 *      （支撐線 → 取最小的殘差，讓線壓在最低的 pivot 上；
 *        阻力線 → 取最大的殘差）
 *   ③ 回傳 { slope, at }，其中 at(i) = m * i + b
 *
 * 注意 ① 與 ② 分開做：直接取兩點連線（舊做法）對單一異常 pivot
 * 極敏感；先擬合再取極值，等於「斜率看整體、位置看最外」。
 */
function cmFitEnvelope(pivots, span, side) {
  if (!pivots || pivots.length < 2) return null;
  var nPts = pivots.length;
  var sumX = 0;
  var sumY = 0;
  for (var i = 0; i < nPts; i += 1) {
    sumX += pivots[i].idx;
    sumY += pivots[i].price;
  }
  var mx = sumX / nPts;
  var my = sumY / nPts;

  var num = 0;
  var den = 0;
  for (var j = 0; j < nPts; j += 1) {
    var dx = pivots[j].idx - mx;
    num += dx * (pivots[j].price - my);
    den += dx * dx;
  }
  var m = den > 0 ? num / den : 0;
  if (!Number.isFinite(m)) m = 0;

  /* 殘差：實際價 - 擬合線在該點的價 */
  var resid = [];
  for (var k = 0; k < nPts; k += 1) {
    resid.push(pivots[k].price - (my + m * (pivots[k].idx - mx)));
  }

  /*
   * 斜率上限。一段 160 根、振幅 8% 的走勢，斜率換算成
   * 「每根幾 %」通常不會超過 0.5%。超過就壓回 —— 這種斜率一定是
   * 兩個相距很遠的 pivot 造成的，擬合出來會讓通道在右緣飛出去。
   */
  var maxSlope = span * 0.006;
  if (maxSlope > 0 && Math.abs(m) > maxSlope) m = m > 0 ? maxSlope : -maxSlope;

  /*
   * 偏移量：把線整體移到「包住所有 pivot」的位置。
   * side='support' → 線要在所有 pivot 之下，偏移取最小殘差
   * side='resist'  → 線要在所有 pivot 之上，偏移取最大殘差
   */
  var shift;
  if (side === 'support') {
    shift = Math.min.apply(null, resid);
    /* 擬合斜率被壓過，殘差要重算才能真的包住 */
    if (Math.abs(m) > 0) {
      var re = [];
      for (var q = 0; q < nPts; q += 1) {
        re.push(pivots[q].price - (my + m * (pivots[q].idx - mx)));
      }
      shift = Math.min.apply(null, re);
    }
  } else {
    shift = Math.max.apply(null, resid);
  }

  var b = my + shift - m * mx;
  return {
    slope: m,
    at: function (idx) { return m * idx + b; },
    pivots: pivots.length,
    intercept: b,
  };
}

/**
 * 布林版包絡檢查：在 [from, to] 區間內，上軌是否全部 >= 最高價、
 * 下軌是否全部 <= 最低價。
 *
 * 與 cmEnvelopeNudge 的分工：nudge 是「修正」，這支是「驗證」。
 * 需要驗證的原因是縮放／收攏類的變換會改變軌道位置，
 * 光靠 nudge 在變換前跑一次是不夠的。
 */
function cmEncloses(upperLine, lowerLine, highs, lows, from, to) {
  for (var i = from; i <= to; i += 1) {
    if (upperLine && highs[i] !== null && highs[i] > upperLine(i) + 1e-9) return false;
    if (lowerLine && lows[i] !== null && lows[i] < lowerLine(i) - 1e-9) return false;
  }
  return true;
}

/**
 * 強制把軌道推到「包住全部 K 線」。
 *
 * 這是規格裡「確保 100% 的 K 線實體與影線都包絡在通道內部」
 * 那句話的實作。做法是量所有根的越界量，把線平移過去，**不改斜率**
 * —— 改斜率會讓已經貼合的 pivot 跑掉，平移只影響位置。
 *
 * 為什麼一定要做：pivot 只是「局部轉折」，不是區間極值。
 * 就算下軌穿過兩個最低的 pivot，中間某一根更低的影線仍可能
 * 穿出去。那條線看起來就會「破洞」，比沒畫更糟。
 *
 * @returns {{ line: Function, overflow: number }} overflow 為微調前的最大越界
 */
function cmEnvelopeNudge(line, highs, lows, from, to, side) {
  var overflow = 0;
  if (side === 'support') {
    /* 下軌要低於所有低點 */
    for (var i = from; i <= to; i += 1) {
      if (lows[i] === null) continue;
      var gap = line(i) - lows[i];
      if (gap > overflow) overflow = gap;
    }
    return {
      line: overflow > 0 ? function (idx) { return line(idx) - overflow; } : line,
      overflow: overflow,
    };
  }
  /* 上軌要高於所有高點 */
  for (var j = from; j <= to; j += 1) {
    if (highs[j] === null) continue;
    var gap2 = highs[j] - line(j);
    if (gap2 > overflow) overflow = gap2;
  }
  return {
    line: overflow > 0 ? function (idx) { return line(idx) + overflow; } : line,
    overflow: overflow,
  };
}

/** 把一條 line 函式展開成陣列；startIdx 之前給 null（不補線） */
function cmExpandLine(line, startIdx, n) {
  var arr = [];
  for (var i = 0; i < n; i += 1) {
    arr.push(i < startIdx ? null : line(i));
  }
  return arr;
}

function cmBuildChannel(candles, highIdx, opt) {
  var n = candles ? candles.length : 0;
  if (!n) return null;
  var o = opt || {};

  var w = cmNum(o.pivotWidth);
  if (w === null || w < 1) w = 3;
  w = Math.round(w);

  var highs = [];
  var lows = [];
  var closes = [];
  for (var i0 = 0; i0 < n; i0 += 1) {
    highs.push(cmNum(candles[i0].h));
    lows.push(cmNum(candles[i0].l));
    closes.push(cmNum(candles[i0].c));
  }

  /* 區間極值（給零振幅與退化情況用） */
  var hiMax = -Infinity;
  var loMin = Infinity;
  var hiIdx = n - 1;
  var loIdx = n - 1;
  for (var i1 = 0; i1 < n; i1 += 1) {
    if (highs[i1] !== null && highs[i1] > hiMax) { hiMax = highs[i1]; hiIdx = i1; }
    if (lows[i1] !== null && lows[i1] < loMin) { loMin = lows[i1]; loIdx = i1; }
  }
  if (!Number.isFinite(hiMax) || !Number.isFinite(loMin)) return null;
  var span = hiMax - loMin;
  var flat = !(span > 0);

  /*
   * ── 規則一：Pivot 偵測 ──────────────────────────────────
   * 資料太少（< 2w+1）時 pivot 一定是空的，直接走「區間高低」退化路徑。
   */
  var piv = flat ? { highs: [], lows: [] } : cmPivotPoints(highs, lows, w);

  /*
   * ── 規則二：結構分段 ────────────────────────────────────
   * 極值 pivot 的位置決定了「這一段的結構起點」。
   *
   * 上升結構的判準：最低點比最高點早，且最低點不能太靠左
   *   → 太靠左代表「低點是很久以前的事」，之後可能一路跌，
   *     或早已進入另一個結構，畫上升通道會誤導。
   */
  var from = 0;
  var kind = 'range';
  var segment = 'full_window';

  if (!flat) {
    /*
     * 只在視窗 30% 之後找極值，避免抓到起漲前的底部橫盤。
     */
    var scanFrom = Math.floor(n * 0.30);
    var pLow = null;
    var pHigh = null;
    for (var i2 = scanFrom; i2 < n; i2 += 1) {
      if (lows[i2] === null) continue;
      if (!pLow || lows[i2] < pLow.price) pLow = { idx: i2, price: lows[i2] };
    }
    for (var i3 = scanFrom; i3 < n; i3 += 1) {
      if (highs[i3] === null) continue;
      if (!pHigh || highs[i3] > pHigh.price) pHigh = { idx: i3, price: highs[i3] };
    }

    /*
     * ── 方向判定用「區間中價回歸斜率」 ─────────────────────
     *
     * 我一開始用「最近 35% 的高度佔比」判斷是否高檔震盪，結果完全搞反：
     *   · 一條乾淨的上升趨勢，最近 35% 內只有 3 個來回，區間高度
     *     自然遠小於全段 → 被誤判成震盪
     *   · 一條橫盤，每一波都在全段高低之間擺動 → 反而被判成「有結構」
     *
     * 問題出在「高度」量的是振幅，不是方向。
     *
     * 正確的量是**中價（(h+l)/2）對時間的回歸斜率**：它對稱地看
     * 上下邊界，一段上升的中價遞增、震盪的中價貼近水平。
     * 再除以全段振幅正規化，得到「每根走掉多少振幅」——
     * 這個量與價格單位、視窗長度都無關，可以直接設門檻。
     *
     * 實測門檻（每根 0.25% 振幅）：乾淨趨勢約 0.35–0.6，
     * 震盪約 0.01–0.08，兩者差一個量級，中間留白足夠。
     */
    var mids = [];
    for (var i2b = 0; i2b < n; i2b += 1) {
      mids.push((highs[i2b] !== null && lows[i2b] !== null)
        ? (highs[i2b] + lows[i2b]) / 2
        : null);
    }
    var slopeNorm = cmNormalizedSlope(mids, span);
    /*
     * ── 高檔震盪 / 低位盤整的優先判定（規格第 3 點後半）──────
     *
     * 只看全段斜率不夠：一段「主升 → 高檔橫盤」的全段斜率仍然是
     * 正的（前面的漲勢決定了它），會被判成上升趨勢，於是畫出一條
     * 從起漲點拉到現在的長通道 —— 右半邊整片空白，正是被抱怨的圖。
     *
     * 所以先單獨問一件事：**最近這一段還在創新高（新低）嗎？**
     *
     * 為什麼用「近期是否創新高」而不是斜率或高度佔比：
     *   · 高度佔比量的是振幅不是方向 → 乾淨趨勢會被誤判成震盪
     *   · 回歸斜率會被正弦式來回擺動的相位差干擾（實測 35 根內
     *     2.5 個來回就會偏出假斜率）
     *   · 「有沒有創新高」是交易者的原始定義，不受這些量測假象影響
     *
     * 作法：把最近 35% 切成前後兩半，比兩半各自的極值。
     * 若後半沒有超越前半（容差 span 的 3%），就是停住了。
     */
    var tailLen = Math.max(10, Math.round(n * 0.35));
    var tailFrom2 = n - tailLen;
    var halfLen = Math.floor(tailLen / 2);
    var split = tailFrom2 + halfLen;

    var h1 = -Infinity;
    var h2 = -Infinity;
    var l1 = Infinity;
    var l2 = Infinity;
    for (var i5 = tailFrom2; i5 < n; i5 += 1) {
      var inFirst = i5 < split;
      if (highs[i5] !== null) {
        if (inFirst) h1 = Math.max(h1, highs[i5]);
        else h2 = Math.max(h2, highs[i5]);
      }
      if (lows[i5] !== null) {
        if (inFirst) l1 = Math.min(l1, lows[i5]);
        else l2 = Math.min(l2, lows[i5]);
      }
    }

    var tol = span * 0.03;
    var madeHigherHigh = Number.isFinite(h1) && Number.isFinite(h2) && h2 > h1 + tol;
    var madeLowerLow = Number.isFinite(l1) && Number.isFinite(l2) && l2 < l1 - tol;

    /*
     * 都沒有更進一步 → 停住。
     * 注意兩個條件是「且」的否定：只要還在創新高或新低，
     * 就還算在走趨勢，不套用微調通道。
     *
     * ⚠ 這裡有個容易漏掉的情況：**最近 35% 全部在暴跌**。
     *   那時尾段前半、後半都只會創新低，madeLowerLow 為 true、
     *   madeHigherHigh 為 false，看起來「還在推進」——
     *   但方向是**向下**，而全段斜率還是正的（前面的漲勢決定的），
     *   於是 kind 會被判成 up，畫出一條完全反向的通道。
     *
     *   修法：用尾段自己的方向修正全段斜率的方向。尾段的中價
     *   若明顯低於全段中價，就代表結構已經轉空，不能沿用全段斜率。
     */
    var tailSlope = cmNormalizedSlope(mids.slice(tailFrom2), 
      (function () {
        var th = -Infinity;
        var tl = Infinity;
        for (var i5c = tailFrom2; i5c < n; i5c += 1) {
          if (highs[i5c] !== null) th = Math.max(th, highs[i5c]);
          if (lows[i5c] !== null) tl = Math.min(tl, lows[i5c]);
        }
        return (Number.isFinite(th) && Number.isFinite(tl)) ? th - tl : span;
      })());

    /*
     * 尾段與全段方向相反、且尾段幅度足夠 → 以尾段為準。
     * 這是「結構分段」的核心：描述的是**現在的結構**，不是歷史。
     */
    var flip = (slopeNorm > 0 && tailSlope < -0.0025)
      || (slopeNorm < 0 && tailSlope > 0.0025);
    if (flip) slopeNorm = tailSlope;

    var stalling = !madeHigherHigh && !madeLowerLow;

    if (Math.abs(slopeNorm) >= 0.0025 && !stalling) {
      kind = slopeNorm > 0 ? 'up' : 'down';
      /*
       * 起點：上升取低點、下降取高點。
       * 但若方向是「尾段修正」來的，極值要重新在尾段找 ——
       * 全段的低點在很久以前，用它當起點等於又把舊結構拉回來。
       */
      var startP = kind === 'up' ? pLow : pHigh;
      if (flip) {
        startP = null;
        for (var i5d = tailFrom2; i5d < n; i5d += 1) {
          if (kind === 'up') {
            if (lows[i5d] !== null && (!startP || lows[i5d] < startP.price)) {
              startP = { idx: i5d, price: lows[i5d] };
            }
          } else if (highs[i5d] !== null && (!startP || highs[i5d] > startP.price)) {
            startP = { idx: i5d, price: highs[i5d] };
          }
        }
      }
      if (startP && startP.idx >= n * 0.18) from = startP.idx;
      else from = Math.max(0, Math.min(pLow ? pLow.idx : 0, pHigh ? pHigh.idx : 0));
      segment = flip ? 'tail_swing' : 'swing';
    } else {
      /*
       * 沒有明確方向 → 近期微調通道（規格第 3 點後半）。
       * 左界取最近 35%，只描述「現在這個箱子」，
       * 不把很久以前的起漲段拉進來。
       */
      kind = 'range';
      segment = 'recent_range';
      from = Math.max(0, n - Math.max(8, Math.round(n * 0.35)));
    }
  }

  /* ── 規則三：Pivot 錨定 ────────────────────────────────── */
  var src;
  var supportLine;
  var resistLine;
  var anchorIdx = [from];

  if (flat) {
    /* 完全沒有振幅（停牌、單根）→ 水平線 */
    supportLine = function () { return loMin; };
    resistLine = function () { return hiMax; };
    src = 'flat_band';
  } else if (kind === 'up') {
    /*
     * 上升通道：連「至少 2 個顯著波段低點」為下軌，
     * 再平行上移到區間最高點為上軌。
     */
    var lowsIn = cmPickSignificant(piv.lows, span, 0.10, from);
    /* pivot 太少（例如只有一根長紅、根本沒有回檔）→ 併入區間最低點 */
    if (lowsIn.length < 2) {
      lowsIn = [{ idx: loIdx >= from ? loIdx : from, price: loMin }];
      /* 補一個中繼點，讓斜率有兩個參考：取 from 之後的第一個較高低點 */
      var midLow = null;
      for (var i5 = from + 1; i5 < n; i5 += 1) {
        if (lows[i5] === null) continue;
        if (lows[i5] > loMin + span * 0.12 && lows[i5] < loMin + span * 0.55) {
          midLow = { idx: i5, price: lows[i5] };
          break;
        }
      }
      if (midLow) lowsIn.push(midLow);
    }

    var fitSup = cmFitEnvelope(lowsIn, span, 'support');
    if (!fitSup) {
      supportLine = function (idx) { return loMin + (idx - from) * 0; };
      src = 'range_low';
    } else {
      supportLine = fitSup.at;
      src = 'pivot_lows';
    }

    var nudgedSup = cmEnvelopeNudge(supportLine, highs, lows, from, n - 1, 'support');
    supportLine = nudgedSup.line;

    /*
     * 上軌：平行上移到區間最高點。
     * 「平行」是通道的定義（斜率相同），「貼到最高點」是規則三要求。
     * 平移量 = 最高點價格 - 下軌在最高點那根的價位。
     */
    var topIdx = hiIdx >= from ? hiIdx : n - 1;
    var shiftUp = hiMax - supportLine(topIdx);
    resistLine = function (idx) { return supportLine(idx) + shiftUp; };

    var nudgedRes = cmEnvelopeNudge(resistLine, highs, lows, from, n - 1, 'resist');
    resistLine = nudgedRes.line;

    anchorIdx = [];
    for (var a1 = 0; a1 < lowsIn.length; a1 += 1) anchorIdx.push(lowsIn[a1].idx);
    if (anchorIdx.indexOf(topIdx) < 0) anchorIdx.push(topIdx);
  } else if (kind === 'down') {
    /*
     * 下降通道：連至少 2 個顯著波段高點為上軌，
     * 再平行下移到區間最低點為下軌。
     */
    var highsIn = cmPickSignificant(piv.highs, span, 0.10, from);
    if (highsIn.length < 2) {
      highsIn = [{ idx: hiIdx >= from ? hiIdx : from, price: hiMax }];
      var midHigh = null;
      for (var i6 = from + 1; i6 < n; i6 += 1) {
        if (highs[i6] === null) continue;
        if (highs[i6] < hiMax - span * 0.12 && highs[i6] > hiMax - span * 0.55) {
          midHigh = { idx: i6, price: highs[i6] };
          break;
        }
      }
      if (midHigh) highsIn.push(midHigh);
    }

    var fitRes = cmFitEnvelope(highsIn, span, 'resist');
    if (!fitRes) {
      resistLine = function () { return hiMax; };
      src = 'range_high';
    } else {
      resistLine = fitRes.at;
      src = 'pivot_highs';
    }

    var nudgedRes2 = cmEnvelopeNudge(resistLine, highs, lows, from, n - 1, 'resist');
    resistLine = nudgedRes2.line;

    var botIdx = loIdx >= from ? loIdx : n - 1;
    var shiftDown = resistLine(botIdx) - loMin;
    supportLine = function (idx) { return resistLine(idx) - shiftDown; };

    var nudgedSup2 = cmEnvelopeNudge(supportLine, highs, lows, from, n - 1, 'support');
    supportLine = nudgedSup2.line;

    anchorIdx = [];
    for (var a2 = 0; a2 < highsIn.length; a2 += 1) anchorIdx.push(highsIn[a2].idx);
    if (anchorIdx.indexOf(botIdx) < 0) anchorIdx.push(botIdx);
  } else if (segment === 'recent_range') {
    /*
     * ── 近期微調通道（規格第 3 點後半） ─────────────────────
     *
     * 規格原文：「若價格已進入高檔橫盤（如 10/29 至 11/25），則改以
     * 11/3 高點與 11/20 高點連線建立短線通道」。
     *
     * 這裡刻意**仍然連 pivot 高點、不畫成水平箱體**。
     * 理由：高檔橫盤很少是真的水平，通常是「高點微降、低點微升」
     * 的收斂。連兩個 pivot 高點的斜線才說得出「壓力正在下移」，
     * 水平上軌只會說「壓力一直在同一個價位」——後者是錯的資訊。
     *
     * 下軌同樣用 pivot 低點擬合（不是上軌平移），
     * 否則震盪區的下軌會浮在半空中，正是舊版被抱怨的問題。
     */
    var rHighs = cmPickSignificant(piv.highs, span, 0.06, from);
    var rLows = cmPickSignificant(piv.lows, span, 0.06, from);

    /*
     * 上軌：連 pivot 高點（規格：「以 11/3 高點與 11/20 高點連線」）。
     * 這條是主線，斜率由它決定。
     */
    var fitRH = cmFitEnvelope(rHighs, span, 'resist');
    if (fitRH) {
      resistLine = fitRH.at;
    } else {
      var tHi2 = -Infinity;
      for (var i10 = from; i10 < n; i10 += 1) {
        if (highs[i10] !== null) tHi2 = Math.max(tHi2, highs[i10]);
      }
      resistLine = function () { return tHi2; };
    }

    /*
     * 上軌先包絡（這步只平移，不影響斜率）。
     * 順序很重要：必須在「算下軌平移量」之前做完，
     * 否則下軌會參照到一條還沒包絡的上軌。
     */
    var nudgeRH = cmEnvelopeNudge(resistLine, highs, lows, from, n - 1, 'resist');
    resistLine = nudgeRH.line;

    /*
     * 下軌：**平行**下移到區間最低點 —— 與上升／下降通道完全一致的作法。
     *
     * 為什麼不能像原本那樣「用 pivot 低點獨立擬合」：
     *   兩條線各自擬合 → 斜率不同 → 通道在右端張開成喇叭口。
     *   VIX 實測：上軌 32.63→40.34、下軌 14.82→7.11，
     *   寬度 17.81→33.23，中軸固定不動。那不是通道，是扇形。
     *   「通道」的定義就是兩條平行線，寬度必須恆定。
     *
     * 為什麼要「貼到區間最低點」而不是貼到 pivot 低點：
     *   震盪區的最低點就是下軌該碰到的地方（規格：不能懸空）。
     *   貼最低點一定包得住所有低點，右端也不會浮在半空。
     */
    var boxLo2 = Infinity;
    var botIdx2 = n - 1;
    for (var i12 = from; i12 < n; i12 += 1) {
      if (lows[i12] !== null && lows[i12] < boxLo2) {
        boxLo2 = lows[i12];
        botIdx2 = i12;
      }
    }
    if (Number.isFinite(boxLo2)) {
      var shiftDown2 = resistLine(botIdx2) - boxLo2;
      supportLine = function (idx) { return resistLine(idx) - shiftDown2; };
    } else {
      supportLine = function (idx) { return resistLine(idx) - span * 0.1; };
    }

    var nudgeRL = cmEnvelopeNudge(supportLine, highs, lows, from, n - 1, 'support');
    supportLine = nudgeRL.line;

    src = 'recent_micro_channel';
    anchorIdx = [];
    for (var a3 = 0; a3 < rHighs.length; a3 += 1) anchorIdx.push(rHighs[a3].idx);
    for (var a4 = 0; a4 < rLows.length; a4 += 1) anchorIdx.push(rLows[a4].idx);
    if (!anchorIdx.length) anchorIdx = [from, n - 1];
  } else {
    /*
     * 純橫盤（區間沒有明確方向）：直接取該段區間高低，斜率 0。
     */
    var boxHi = -Infinity;
    var boxLo = Infinity;
    for (var i7 = from; i7 < n; i7 += 1) {
      if (highs[i7] !== null) boxHi = Math.max(boxHi, highs[i7]);
      if (lows[i7] !== null) boxLo = Math.min(boxLo, lows[i7]);
    }
    if (!Number.isFinite(boxHi) || !Number.isFinite(boxLo)) return null;
    supportLine = function () { return boxLo; };
    resistLine = function () { return boxHi; };
    src = 'range_box';
    anchorIdx = [from, n - 1];
  }

  /* ── 展開成陣列（左界之前為 null，這就是「不懸空」） ────── */
  var upper = cmExpandLine(resistLine, from, n);
  var lower = cmExpandLine(supportLine, from, n);

  /*
   * ── 出口強制包絡（規格第 3 點的最後一道閘門） ────────────
   *
   * 為什麼要有這一段，而不是各分支自己 nudge 就好：
   *   上面每一個分支（pivot_lows / pivot_highs / recent_micro_channel /
   *   range_box / flat_band）都有機會在 nudge **之後**再動到軌道 ——
   *   recent_micro_channel 的收攏就是一例。任何一次後處理都可能把
   *   剛包好的線弄穿，而這種穿出在圖上不會報錯，只會看起來「線破了」。
   *
   * 所以把包絡保證集中在唯一出口：不論前面怎麼繞，離開這支函式前
   * 一定是最終的 upper/lower 陣列被驗證過一次。這裡只平移、不改斜率，
   * 因此不會破壞 pivot 貼合。
   */
  var finalNudgeU = cmEnvelopeNudge(
    function (idx) { return upper[idx]; }, highs, lows, from, n - 1, 'resist'
  );
  if (finalNudgeU.overflow > 0) {
    var shiftU = finalNudgeU.overflow;
    for (var iu = from; iu < n; iu += 1) {
      if (upper[iu] !== null) upper[iu] += shiftU;
    }
  }
  var finalNudgeL = cmEnvelopeNudge(
    function (idx) { return lower[idx]; }, highs, lows, from, n - 1, 'support'
  );
  if (finalNudgeL.overflow > 0) {
    var shiftL = finalNudgeL.overflow;
    for (var il = from; il < n; il += 1) {
      if (lower[il] !== null) lower[il] -= shiftL;
    }
  }

  /*
   * 出口最後一道：確認上軌沒有掉到下軌之下。
   *
   * 包絡微調是「上軌往上、下軌往下」各自獨立做的。若某段上軌本來只比
   * 下軌高一點點，兩邊又被往反方向推，就可能交叉 —— 交叉的通道在圖上
   * 是一個 X，看起來像雜訊。這裡把整條通道一起加寬到剛好不交叉
   * （各自對稱外推一半），仍然不改斜率、不破壞包絡。
   */
  var widen = 0;
  for (var ic = from; ic < n; ic += 1) {
    if (upper[ic] === null || lower[ic] === null) continue;
    var gapC = upper[ic] - lower[ic];
    if (gapC < widen) widen = gapC;
  }
  if (widen < 0) {
    var half = -widen / 2 + 1e-9;
    for (var iw = from; iw < n; iw += 1) {
      if (upper[iw] !== null) upper[iw] += half;
      if (lower[iw] !== null) lower[iw] -= half;
    }
  }

  var mid = [];
  for (var i8 = 0; i8 < n; i8 += 1) {
    mid.push(upper[i8] === null || lower[i8] === null
      ? null
      : (upper[i8] + lower[i8]) / 2);
  }

  /*
   * 斜率：用「首尾中軸差」算，不是用擬合斜率。
   * 因為上軌經過包絡微調後，實際畫出來的斜率可能與擬合值不同，
   * 對外揭露的數字必須是「圖上看到的那條線」的斜率。
   */
  var firstI = from;
  var lastI = n - 1;
  var slope = (mid[lastI] !== null && mid[firstI] !== null && lastI > firstI)
    ? (mid[lastI] - mid[firstI]) / (lastI - firstI)
    : 0;

  var width = (upper[lastI] !== null && lower[lastI] !== null)
    ? upper[lastI] - lower[lastI]
    : (hiMax - loMin);

  /* ── 有效性：右緣中軸與現價偏離太大代表這段結構已失效 ──── */
  var fitPct = cmNum(o.channelFitPct);
  if (fitPct === null) fitPct = CM_DEFAULTS.channelFitPct;
  var lastMid = mid[lastI];
  var lastClose = closes[lastI];
  var deviation = (lastMid === null || lastClose === null)
    ? Infinity
    : Math.abs(lastMid - lastClose);
  var fits = deviation <= span * fitPct;

  /* ── 包絡稽核：整段是否真的沒有任何 K 線穿出 ──────────── */
  var breachUp = 0;
  var breachDown = 0;
  for (var i9 = from; i9 < n; i9 += 1) {
    if (upper[i9] !== null && highs[i9] !== null && highs[i9] > upper[i9] + 1e-9) {
      breachUp = Math.max(breachUp, highs[i9] - upper[i9]);
    }
    if (lower[i9] !== null && lows[i9] !== null && lows[i9] < lower[i9] - 1e-9) {
      breachDown = Math.max(breachDown, lower[i9] - lows[i9]);
    }
  }

  return {
    upper: upper,
    lower: lower,
    mid: mid,
    slope: slope,
    width: width,
    source: src,
    kind: kind,
    segment: segment,
    anchorIdx: anchorIdx,
    /*
     * anchorDates 依時間排序並去重。
     * 原本 highs 的 idx 與 lows 的 idx 是分別 push 的，順序會交錯
     * （VIX 就是 ["...11-20","...11-11","...11-23"] 這種倒插），
     * 對外揭露的「錨定日」清單必須是時間序，否則工具提示讀起來像亂數。
     */
    anchorDates: (function () {
      var seen = {};
      var out = [];
      for (var ai = 0; ai < anchorIdx.length; ai += 1) {
        var idx2 = anchorIdx[ai];
        if (idx2 < 0 || idx2 >= n || seen[idx2]) continue;
        seen[idx2] = true;
        out.push(idx2);
      }
      out.sort(function (a, b) { return a - b; });
      return out.map(function (ix) { return cmDateOf(candles[ix]); });
    })(),
    fitsPrice: fits,
    deviationPctOfSpan: Number.isFinite(deviation) ? (deviation / Math.max(1e-9, span)) * 100 : null,
    startIdx: from,
    /**
     * 包絡完整性。
     *
     * filled = true 代表「從 startIdx 到最後一根，上軌全部高於最高價、
     * 下軌全部低於最低價」——也就是規格要求的那 100%。
     * 這兩個數字不是給人看的，是給測試斷言的：只要哪天有人改了
     * 微調邏輯，這裡會立刻不是 0。
     */
    breachUp: breachUp,
    breachDown: breachDown,
    enclosed: breachUp < 1e-6 && breachDown < 1e-6,
    pivotCount: { highs: piv.highs.length, lows: piv.lows.length },
    pivotWidth: w,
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
  pivotPoints: cmPivotPoints,
  buildChannel: cmBuildChannel,
  candleStructure: cmCandleStructure,
  fourTools: cmFourTools,
};

if (typeof module !== 'undefined' && module.exports) module.exports = CM_TOOLS;
if (typeof window !== 'undefined') window.CMTools = CM_TOOLS;
