'use strict';

/* ================================================================
   區間走勢分析（Range Analysis）
   ================================================================

   ── 這個模組解決什麼問題 ─────────────────────────────────────
   使用者框一段時間（例如 2026-03-01 ~ 2026-06-30），想知道
   「這段在漲還是在跌、哪裡有撐、量有沒有異常」。

   ── 核心原則：AI 不負責算，只負責講 ────────────────────────
   把 K 線丟給 LLM 說「分析這段走勢」是最常見也最危險的做法：
   它會算出看起來合理但實際不存在的高低點，而且**沒有任何機制
   會發現它算錯了**。

   本模組的職責是先把所有數字算成**可核對的結論**，
   LLM 只拿到這些結論做「換句話說」。這與 lib/interpret.js 的
   polishWithLlm 是同一套模式，也是本站既有的慣例。

   ── 防臆測的第一道門：資料不足就明確回報 ────────────────────
   每個結論都帶 `status`：
     ok        有足夠資料，結論可用
     thin      資料偏少，結論可用但標註可信度低
     none      無法判斷，**必須說明原因**，不得猜

   呼叫端（API）與前端都不需要自己判斷「夠不夠」，
   判斷邏輯只有這裡一份。
   ================================================================ */

const indicators = require('./indicators');
/* 計量參數與前端共用同一份（雙棲模組）。
 * 前端要在框選放開的當下就顯示數字，不可能等伺服器；
 * 若前端自己再寫一份，就會與 AI 引用的數字不一致。 */
const rangeMetrics = require('./range-metrics');
const anomaly = require('./anomaly');

/* 判斷各項結論所需的最少根數。
 * 這些數字不是隨便定的，各自對應到一個「低於此數就必然失真」的機制：
 *   3  根 —— 連頭尾都無法比較，什麼都算不出
 *   10 根 —— linregSlope 內部要求 n>=10，少於此斜率為 null
 *   20 根 —— 支撐壓力至少要能抓到兩個 swing point 才有意義
 *   30 根 —— 量能均值需要一個月才不會被單日暴量帶偏 */
const MIN = {
  overall: 3,
  trend: 10,
  levels: 20,
  volume: 10,
  pattern: 20,
};

const STATUS = { OK: 'ok', THIN: 'thin', NONE: 'none' };

/* 趨勢判定的斜率門檻（每日百分比）。
 * 為什麼是 0.05：以 100 元的標的計，一個月約 0.05×20 = 1%，
 * 低於這個幅度的「趨勢」在實務上等於盤整，硬講成上漲會誤導。 */
const TREND_SLOPE_FLAT = 0.05;

function isoDate(t) {
  if (!t) return null;
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function round(v, d) {
  if (v == null || !isFinite(v)) return null;
  const p = Math.pow(10, d == null ? 2 : d);
  return Math.round(v * p) / p;
}

/* 把外部進來的 K 線正規化成統一結構。
 *
 * 為什麼要這一步：/api/kline 回的是 {t,o,h,l,c,v}（物件），
 * 而 analyze 的 series.daily 也是物件，但 cm-tools 內部用的是
 * 陣列 [t,o,h,l,c,v]。這個模組只吃物件形式，陣列形式在邊界轉換，
 * 避免兩套索引慣例在函式內交錯（本專案踩過索引位移的坑）。 */
function normalize(candles) {
  if (!Array.isArray(candles)) return [];
  const out = [];
  for (const c of candles) {
    if (!c) continue;
    let t, o, h, l, cl, v;
    if (Array.isArray(c)) {
      [t, o, h, l, cl, v] = c;
    } else {
      t = c.t; o = c.o; h = c.h; l = c.l; cl = c.c; v = c.v;
    }
    /* 缺值或非正的收盤價直接丟棄：留著會讓後續所有均值與斜率失真，
       而且錯誤會以「數字怪怪的」形式散佈到每個結論裡，難以追查。 */
    if (!isFinite(cl) || cl <= 0) continue;
    out.push({
      t: Number(t) || 0,
      o: isFinite(o) ? o : cl,
      h: isFinite(h) ? h : cl,
      l: isFinite(l) ? l : cl,
      c: cl,
      v: isFinite(v) && v >= 0 ? v : 0,
    });
  }
  /* 依時間排序：上游理論上已排序，但區間查詢會切片，
     切片後若遇到夏令時間或補資料，順序可能亂。排序成本 O(n log n)，
     遠低於「順序錯了導致斜率反向」的代價。 */
  out.sort((a, b) => a.t - b.t);
  return out;
}

/* ---------------------------------------------------------------
   1. 價格趨勢方向
   --------------------------------------------------------------- */

function analyzeTrend(bars) {
  const n = bars.length;
  if (n < MIN.overall) {
    return {
      status: STATUS.NONE,
      reason: `只有 ${n} 根 K 線，無法判斷趨勢（至少需要 ${MIN.overall} 根）`,
    };
  }

  const closes = bars.map((b) => b.c);
  const first = closes[0];
  const last = closes[n - 1];
  const changePct = first ? ((last - first) / first) * 100 : null;

  /* 斜率在樣本不足時為 null —— 這是 indicators 的既有契約，
     不是錯誤，必須如實反映成「無法判斷」而不是 0。 */
  const slope = n >= MIN.trend ? indicators.linregSlope(closes, Math.min(n, 60)) : null;

  let direction = null;
  let directionLabel = null;
  if (n < MIN.trend) {
    direction = 'unknown';
    directionLabel = '樣本不足，無法判定';
  } else if (slope == null) {
    direction = 'unknown';
    directionLabel = '資料不足以計算斜率';
  } else if (slope > TREND_SLOPE_FLAT) {
    direction = 'up';
    directionLabel = '上行';
  } else if (slope < -TREND_SLOPE_FLAT) {
    direction = 'down';
    directionLabel = '下行';
  } else {
    direction = 'flat';
    directionLabel = '盤整';
  }

  /* 區間內高低點及其發生位置（相對位置 0–1） */
  let hi = -Infinity, lo = Infinity, hiIdx = -1, loIdx = -1;
  bars.forEach((b, i) => {
    if (b.h > hi) { hi = b.h; hiIdx = i; }
    if (b.l < lo) { lo = b.l; loIdx = i; }
  });

  const atrArr = n >= 15 ? indicators.atr(
    bars.map((b) => b.h), bars.map((b) => b.l), closes, 14
  ) : [];
  const atrLast = atrArr.length ? atrArr[atrArr.length - 1] : null;
  const atrPct = atrLast != null && last ? (atrLast / last) * 100 : null;

  /* 波動幅度：區間高低差相對起點。
     用「(高-低)/起點」而不是標準差，因為使用者問的是「這段震多大」，
     高低差是他看圖就能驗證的數字。 */
  const rangePct = first ? ((hi - lo) / first) * 100 : null;

  return {
    status: n >= MIN.trend ? STATUS.OK : STATUS.THIN,
    reason: n >= MIN.trend ? null : `只有 ${n} 根，趨勢結論僅供參考`,
    bars: n,
    startDate: isoDate(bars[0].t),
    endDate: isoDate(bars[n - 1].t),
    firstClose: round(first),
    lastClose: round(last),
    changePct: round(changePct),
    slopePerDay: round(slope, 4),
    direction,
    directionLabel,
    high: round(hi),
    highDate: isoDate(bars[hiIdx] && bars[hiIdx].t),
    highPos: n > 1 ? round(hiIdx / (n - 1), 3) : null,
    low: round(lo),
    lowDate: isoDate(bars[loIdx] && bars[loIdx].t),
    lowPos: n > 1 ? round(loIdx / (n - 1), 3) : null,
    rangePct: round(rangePct),
    atr: round(atrLast),
    atrPct: round(atrPct),
  };
}

/* ---------------------------------------------------------------
   2. 關鍵支撐與壓力
   --------------------------------------------------------------- */

function analyzeLevels(bars) {
  const n = bars.length;
  if (n < MIN.levels) {
    return {
      status: STATUS.NONE,
      reason: `只有 ${n} 根 K 線，不足以辨識支撐壓力（至少需要 ${MIN.levels} 根）`,
      supports: [],
      resistances: [],
    };
  }

  const highs = bars.map((b) => b.h);
  const lows = bars.map((b) => b.l);
  const last = bars[n - 1].c;

  /* lookback 隨樣本長度調整：
     5 根適合 60 根以上的視窗（局部極值才有意義）；
     樣本少時用 3，否則一個極值都抓不到。 */
  const lookback = n >= 60 ? 5 : 3;
  const swings = indicators.swingPoints(highs, lows, lookback);

  if (!swings.length) {
    return {
      status: STATUS.NONE,
      reason: '區間內沒有可辨識的轉折點（走勢過於單調或樣本太短）',
      supports: [],
      resistances: [],
    };
  }

  /* clusterLevels 會把相近的轉折點併成一個「被觸及 N 次」的價位。
     容差 2%：太窄會把同一個關卡拆成三條，太寬會把支撐與壓力併成一條。 */
  const clusters = indicators.clusterLevels(swings, last, 0.02);
  const sup = indicators.pickSupports(clusters, last, 3);
  const res = indicators.pickResistances(clusters, last, 3);

  const shape = (arr) => arr.map((c) => ({
    price: round(c.price),
    touches: c.touches,
    distancePct: round(last ? ((c.price - last) / last) * 100 : null),
  }));

  return {
    status: clusters.length ? STATUS.OK : STATUS.NONE,
    reason: clusters.length ? null : '轉折點不足以形成有意義的價位叢集',
    lastClose: round(last),
    swingCount: swings.length,
    clusterCount: clusters.length,
    supports: shape(sup),
    resistances: shape(res),
  };
}

/* ---------------------------------------------------------------
   3. 成交量變化
   --------------------------------------------------------------- */

function analyzeVolume(bars) {
  const n = bars.length;
  if (n < MIN.volume) {
    return {
      status: STATUS.NONE,
      reason: `只有 ${n} 根 K 線，無法比較量能變化（至少需要 ${MIN.volume} 根）`,
    };
  }

  const vols = bars.map((b) => b.v || 0);
  const hasVol = vols.some((v) => v > 0);
  if (!hasVol) {
    return {
      status: STATUS.NONE,
      reason: '這批資料沒有成交量欄位（上游未提供），無法分析量能',
    };
  }

  /* 前後半段的平均量：用「後半 / 前半」而不是「最後一根 / 全部平均」，
     因為單根的量受消息面影響極大，容易得到誤導性的倍數。 */
  const mid = Math.floor(n / 2);
  const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const firstHalf = avg(vols.slice(0, mid));
  const secondHalf = avg(vols.slice(mid));
  const ratio = firstHalf > 0 ? secondHalf / firstHalf : null;

  /* 量價配合：上漲且量增 = 有共識；上漲且量縮 = 動能不足。
     這裡只描述「同時發生了什麼」，不推論後市。 */
  const priceUp = bars[n - 1].c > bars[0].c;
  const volUp = ratio != null && ratio > 1.05;
  const volDown = ratio != null && ratio < 0.95;
  let relation = '持平';
  let relationDetail = '前後半段量能差異在 5% 以內，沒有明顯變化';
  if (volUp) {
    relation = priceUp ? '價漲量增' : '價跌量增';
    relationDetail = priceUp
      ? '後半段均量高於前半段，且價格收高'
      : '後半段均量高於前半段，但價格收低（賣壓較重）';
  } else if (volDown) {
    relation = priceUp ? '價漲量縮' : '價跌量縮';
    relationDetail = priceUp
      ? '後半段均量低於前半段，價格雖收高但動能轉弱'
      : '後半段均量低於前半段，跌勢有趨緩跡象';
  }

  /* 異常量：沿用 anomaly.js 的門檻與判定，不另立一套標準。
     兩套標準會導致「圖上標了異常、分析說沒有」的矛盾。 */
  const volArr = vols.filter((v) => v > 0).slice().sort((a, b) => a - b);
  const medVol = volArr.length ? volArr[Math.floor(volArr.length / 2)] : 0;
  const spikes = [];
  bars.forEach((b, i) => {
    if (!medVol || !b.v) return;
    const mult = b.v / medVol;
    if (mult >= 2) {
      spikes.push({
        date: isoDate(b.t),
        volume: b.v,
        medianVolume: medVol,
        multiple: round(mult, 2),
        changePct: round(i > 0 && bars[i - 1].c ? ((b.c - bars[i - 1].c) / bars[i - 1].c) * 100 : null),
      });
    }
  });

  return {
    status: STATUS.OK,
    bars: n,
    medianVolume: medVol,
    firstHalfAvg: Math.round(firstHalf),
    secondHalfAvg: Math.round(secondHalf),
    changeRatio: round(ratio, 3),
    relation,
    relationDetail,
    spikes,
    spikeCount: spikes.length,
  };
}

/* ---------------------------------------------------------------
   4. 型態與異常波動
   --------------------------------------------------------------- */

function analyzePatterns(bars) {
  const n = bars.length;
  if (n < MIN.pattern) {
    return {
      status: STATUS.NONE,
      reason: `只有 ${n} 根 K 線，不足以辨識型態（至少需要 ${MIN.pattern} 根）`,
      anomalies: [],
    };
  }

  const report = anomaly.inspect(bars);

  /* anomaly.inspect 需要 250 根才回 ok:true（它原本是給「整檔掃描」用的）。
     區間分析經常只有 60–120 根，因此不能直接把 ok:false 當成「沒有異常」，
     要區分「資料不足以判斷」與「判斷過且沒有異常」——這兩件事對使用者
     的意義完全不同。 */
  const insufficient = report.ok === false;

  const outliers = (report.outliers || []).map((o) => ({
    date: o.date,
    logRet: o.logRet,
    changePct: round(o.logRet != null ? (Math.exp(o.logRet) - 1) * 100 : null),
  }));

  /* 跳空：只保留仍在區間內的，並標明方向與幅度 */
  const gaps = (report.gaps || []).slice(0, 10).map((g) => ({
    date: g.date || null,
    gapPct: round(g.gapPct != null ? g.gapPct : null),
    direction: g.direction || null,
  }));

  /* 連續單向（使用者說的「明顯型態」中最可驗證的一種）：
     用連續同色 K 線的長度，不推論頭肩頂之類的幾何型態。
     理由：幾何型態辨識誤報率高，畫在圖上會被當成確定判斷；
     而「連續 6 根收黑」是使用者自己能在圖上數出來的。 */
  let runDir = 0, runLen = 0, bestDir = 0, bestLen = 0, bestEndIdx = -1;
  for (let i = 0; i < n; i++) {
    const up = i > 0 ? bars[i].c >= bars[i - 1].c : null;
    if (up == null) continue;
    const dir = up ? 1 : -1;
    if (dir === runDir) {
      runLen += 1;
    } else {
      runDir = dir;
      runLen = 1;
    }
    if (runLen > bestLen) {
      bestLen = runLen;
      bestDir = dir;
      bestEndIdx = i;
    }
  }

  const streaks = bestLen >= 5 ? [{
    direction: bestDir > 0 ? 'up' : 'down',
    bars: bestLen,
    endDate: isoDate(bars[bestEndIdx] && bars[bestEndIdx].t),
  }] : [];

  /* 停滯：區間內有多少根幾乎沒動。用 ATR 的 20% 當門檻，
     與 anomaly 的邏輯一致（那邊是 0.0015 的對數報酬，此處改用
     相對 ATR 更符合「這段走勢」的語境）。 */
  const atrArr = indicators.atr(
    bars.map((b) => b.h), bars.map((b) => b.l), bars.map((b) => b.c), 14
  );
  const atrLast = atrArr.length ? atrArr[atrArr.length - 1] : null;
  let stagnant = 0;
  if (atrLast && atrLast > 0) {
    for (let i = 1; i < n; i++) {
      if (Math.abs(bars[i].c - bars[i - 1].c) < atrLast * 0.2) stagnant += 1;
    }
  }
  const stagnantPct = n > 1 ? (stagnant / (n - 1)) * 100 : null;

  return {
    status: insufficient ? STATUS.THIN : STATUS.OK,
    reason: insufficient
      ? `樣本 ${n} 根低於完整掃描需求（${anomaly.MIN_BARS} 根），異常偵測僅涵蓋部分項目`
      : null,
    anomalyQuality: report.quality || null,
    outliers,
    outlierCount: outliers.length,
    gaps,
    gapCount: gaps.length,
    streaks,
    stagnantBars: stagnant,
    stagnantPct: round(stagnantPct, 1),
  };
}

/* ---------------------------------------------------------------
   主入口
   --------------------------------------------------------------- */

/**
 * 分析指定區間。
 *
 * @param {Array} rawCandles   K 線（物件 {t,o,h,l,c,v} 或陣列 [t,o,h,l,c,v]）
 * @param {Object} opts
 * @param {string} opts.from   起始日期 YYYY-MM-DD（含）
 * @param {string} opts.to     結束日期 YYYY-MM-DD（含）
 * @param {string} opts.symbol 標的代碼（僅用於回傳，不參與計算）
 * @returns {Object} 結構化的分析結果，每一段都帶 status 與 reason
 */
function analyzeRange(rawCandles, opts) {
  const o = opts || {};
  const all = normalize(rawCandles);

  /* 先做時間篩選，再做任何計算。
   *
   * 順序很重要：若先算指標再切片，指標會吃到區間外的資料
   * （例如 MA20 用了區間開始前的 20 根），使用者看到的數字
   * 就與「只框這段」的預期不符。 */
  let bars = all;
  let clipped = { from: null, to: null, outOfRange: 0 };

  if (o.from || o.to) {
    const fromTs = o.from ? Date.parse(o.from + 'T00:00:00Z') : -Infinity;
    const toTs = o.to ? Date.parse(o.to + 'T23:59:59Z') : Infinity;
    const before = all.length;
    bars = all.filter((b) => b.t >= fromTs && b.t <= toTs);
    clipped.outOfRange = before - bars.length;
  }

  const n = bars.length;
  const trend = analyzeTrend(bars);
  const levels = analyzeLevels(bars);
  const volume = analyzeVolume(bars);
  const patterns = analyzePatterns(bars);

  /* 整體可用性：只要趨勢能算，就算「有分析」；
     其餘各段各自帶 status，前端可逐段顯示或說明。 */
  const usable = trend.status !== STATUS.NONE;

  /* 明確的「不能分析」原因清單。
     使用者要求「不足時說明原因」，所以這裡不是一句「資料不足」，
     而是列出每一項各自缺什麼。 */
  const blockers = [];
  if (!usable) {
    if (!all.length) {
      blockers.push('選定的區間內沒有任何 K 線資料（可能遇到假日、停牌或該標的無報價）');
    } else if (clipped.outOfRange === all.length) {
      blockers.push('區間外的資料被完全排除，選定範圍內沒有交易日');
    } else {
      blockers.push(`區間內只有 ${n} 根 K 線，少於最低需求 ${MIN.overall} 根`);
    }
  }

  /* 沒有明顯走勢時，也要說清楚「不是沒資料，是真的在盤整」 */
  const flatNotice = usable && trend.direction === 'flat'
    ? `區間內價格變動 ${trend.changePct}%，斜率 ${trend.slopePerDay}%/日，未達 ${TREND_SLOPE_FLAT}%/日 的趨勢門檻，判定為盤整`
    : null;

  return {
    ok: usable,
    symbol: o.symbol || null,
    range: {
      from: o.from || (bars.length ? isoDate(bars[0].t) : null),
      to: o.to || (bars.length ? isoDate(bars[n - 1].t) : null),
      requestedFrom: o.from || null,
      requestedTo: o.to || null,
      actualFrom: bars.length ? isoDate(bars[0].t) : null,
      actualTo: bars.length ? isoDate(bars[n - 1].t) : null,
      bars: n,
      totalAvailable: all.length,
      outOfRange: clipped.outOfRange,
    },
    thresholds: {
      minOverall: MIN.overall,
      minTrend: MIN.trend,
      minLevels: MIN.levels,
      minVolume: MIN.volume,
      minPattern: MIN.pattern,
      trendSlopeFlat: TREND_SLOPE_FLAT,
    },
    trend,
    levels,
    volume,
    patterns,
    /* 計量參數：與前端面板顯示的是同一支雙棲模組算出來的。
     * 放在這裡是為了讓 AI 引用的數字與畫面完全一致——
     * 兩邊各算一次遲早會出現「面板 9.77%、AI 說 9.8%」。 */
    metrics: rangeMetrics.compute(bars),
    blockers,
    flatNotice,
    generatedAt: new Date().toISOString(),
  };
}

/* ---------------------------------------------------------------
   給 LLM 的輸入：只餵「已算好的結論」，不餵原始 K 線
   --------------------------------------------------------------- */

/**
 * 把分析結果壓成 LLM 可引用的條列。
 *
 * 為什麼不直接餵 bars：一旦把 250 根 K 線丟給模型，它就會
 * 「自己找高低點」，而那些數字無法核對。壓成結論後，
 * 模型能講的數字全部都在這裡，超出範圍的一律違規。
 */
function toPromptFacts(result) {
  if (!result || !result.ok) {
    return {
      usable: false,
      blockers: (result && result.blockers) || ['無可用資料'],
      instruction: '資料不足，請只說明原因，不要臆測走勢。',
    };
  }
  const t = result.trend;
  const l = result.levels;
  const v = result.volume;
  const p = result.patterns;

  const facts = [];

  facts.push({
    section: '時間範圍',
    lines: [
      `實際涵蓋 ${result.range.actualFrom} 至 ${result.range.actualTo}（${result.range.bars} 根 K 線）`,
      result.range.requestedFrom
        ? `使用者指定 ${result.range.requestedFrom} 至 ${result.range.requestedTo}`
        : null,
    ].filter(Boolean),
  });

  /* 框選的計量參數（雙棲模組算出來的，與面板顯示同一份）。
   * 放在最前面是因為「這段漲了多少」是摘要段最需要的事實，
   * 模型若沒有它就會自己想辦法描述，那正是幻覺的來源。 */
  const mm = result.metrics;
  if (mm && mm.ok && mm.values) {
    const x = mm.values;
    facts.push({
      section: '計量參數',
      lines: [
        `資料筆數 ${x.bars} 根`,
        `變化率 ${x.changePct}%（首根收盤 ${x.firstClose} → 末根收盤 ${x.lastClose}）`,
        `收盤均值 ${x.meanClose}、最高 ${x.high}、最低 ${x.low}、振幅 ${x.rangePct}%`,
        `價格離散度 ${x.priceSdPct}%、日波動率 ${x.volDaily}%、年化波動率 ${x.annVol}%`,
        `平均真實波幅 ${x.atr}${x.atrPct != null ? `（${x.atrPct}%）` : ''}`,
        `上漲 ${x.upBars} 根、下跌 ${x.downBars} 根`,
        x.avgVolume != null ? `平均成交量 ${x.avgVolume}` : null,
        x.volRatio != null ? `後半段均量為前半段的 ${x.volRatio} 倍` : null,
      ].filter(Boolean),
    });
  }

  facts.push({
    section: '價格趨勢',
    lines: [
      `起點收盤 ${t.firstClose}，終點收盤 ${t.lastClose}，區間變動 ${t.changePct}%`,
      `線性回歸斜率 ${t.slopePerDay}%/日，判定為「${t.directionLabel}」`,
      `區間最高 ${t.high}（${t.highDate}）、最低 ${t.low}（${t.lowDate}）`,
      `高低振幅 ${t.rangePct}%，ATR ${t.atr}（${t.atrPct}%）`,
    ],
  });

  if (l.supports.length || l.resistances.length) {
    facts.push({
      section: '關鍵價位',
      lines: [
        l.supports.length
          ? '支撐：' + l.supports.map((s) => `${s.price}（觸及 ${s.touches} 次，距現價 ${s.distancePct}%）`).join('、')
          : '支撐：區間內未形成有意義的支撐叢集',
        l.resistances.length
          ? '壓力：' + l.resistances.map((s) => `${s.price}（觸及 ${s.touches} 次，距現價 ${s.distancePct}%）`).join('、')
          : '壓力：區間內未形成有意義的壓力叢集',
      ],
    });
  }

  if (v.status === STATUS.OK) {
    facts.push({
      section: '成交量',
      lines: [
        `前後半段均量比 ${v.changeRatio}（前半 ${v.firstHalfAvg} / 後半 ${v.secondHalfAvg}）`,
        `量價關係：${v.relation} — ${v.relationDetail}`,
        v.spikeCount
          ? `異常量 ${v.spikeCount} 次：` + v.spikes.slice(0, 5)
            .map((s) => `${s.date} 為中位量的 ${s.multiple} 倍（當日 ${s.changePct}%）`).join('；')
          : '區間內沒有達到中位量 2 倍的異常量',
      ],
    });
  } else {
    facts.push({ section: '成交量', lines: [v.reason || '無法分析量能'] });
  }

  const patternLines = [];
  if (p.status !== STATUS.NONE) {
    if (p.outlierCount) {
      patternLines.push(`單日異常波動 ${p.outlierCount} 次：` + p.outliers.slice(0, 5)
        .map((o) => `${o.date}（${o.changePct}%）`).join('；'));
    } else {
      patternLines.push('沒有偵測到單日異常波動');
    }
    if (p.streaks.length) {
      patternLines.push('連續同向：' + p.streaks
        .map((s) => `${s.direction === 'up' ? '連續收高' : '連續收低'} ${s.bars} 根，至 ${s.endDate}`).join('；'));
    }
    patternLines.push(`近乎停滯的 K 線佔 ${p.stagnantPct}%`);
    if (p.reason) patternLines.push(`（限制：${p.reason}）`);
  } else {
    patternLines.push(p.reason || '無法辨識型態');
  }
  facts.push({ section: '型態與異常', lines: patternLines });

  return {
    usable: true,
    range: result.range,
    facts,
    flatNotice: result.flatNotice,
    instruction: [
      '只能使用下列已計算完成的數字，不可新增、推算或猜測任何數值。',
      '必須輸出三個段落，標題照抄：【重點摘要】【異常或趨勢說明】【可行建議】。',
      '【重點摘要】回答「這段發生什麼」，涵蓋範圍、漲跌、方向與極值。',
      '【異常或趨勢說明】回答「為什麼」與「哪裡不尋常」，涵蓋斜率、量價、異常量、價位叢集。',
      '【可行建議】只能寫「值得觀察的重點」與「需要留意的風險」，不可寫成買進／賣出指令。',
      '不得預測未來價格。',
      result.flatNotice
        ? '本區間判定為盤整，請明確說明「沒有明顯趨勢」，不可硬講成上漲或下跌。'
        : '若某一段的事實不足以支撐結論，請直接說明該段無法判斷。',
    ].join(''),
  };
}

module.exports = {
  STATUS,
  MIN,
  TREND_SLOPE_FLAT,
  normalize,
  analyzeTrend,
  analyzeLevels,
  analyzeVolume,
  analyzePatterns,
  analyzeRange,
  toPromptFacts,
  isoDate,
};
