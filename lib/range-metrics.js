'use strict';

/* ================================================================
   區域選取的計量參數
   ================================================================

   ── 為什麼是雙棲模組（前後端同一份）──────────────────────────
   框選放開滑鼠時，面板必須「立刻」出現數字，不能先轉圈等伺服器。
   但若前端自己寫一份算法、後端再寫一份給 AI 用，兩邊遲早不一致，
   而「面板顯示 9.77%、AI 說 9.8%」這種矛盾比沒有數字更糟。

   所以算一次、兩邊共用：瀏覽器用 window.RangeMetrics，
   伺服器用 require('./range-metrics')。與 trend-core / peak-core
   同一套慣例（見 README 的「雙棲模組」說明）。

   ── 這裡只算數字，不解讀 ──────────────────────────────────────
   趨勢方向、支撐壓力、型態判讀留在 range-analysis.js。
   這支的每個欄位都要能回答「你怎麼算的」，因此每個都附 definition。

   ── 單位一律寫進欄位名或 definition ──────────────────────────
   「振幅 16」到底是 16% 還是 16 元，不寫清楚就會被誤讀。
   ================================================================ */

/* 選取區間的最低要求。
 * 少於 2 根連「變化率」都無法計算（沒有前一根可比），
 * 因此硬底線是 2；但 2 根算出來的波動率毫無統計意義，
 * 所以另外給 MIN_RELIABLE 供 UI 提示「樣本偏少」。 */
var MIN_BARS = 2;
var MIN_RELIABLE = 10;

/* 交易日年化係數。台股／美股都用 252 個交易日，
 * 港股約 247，差異在年化波動率上小於 2%，不值得為此分市場。 */
var TRADING_DAYS = 252;

function isNum(v) {
  return typeof v === 'number' && isFinite(v);
}

/** 樣本標準差（除以 n-1）。n<2 回 null——單點沒有離散度可言。 */
function stdev(arr) {
  var n = arr.length;
  if (n < 2) return null;
  var sum = 0;
  for (var i = 0; i < n; i++) sum += arr[i];
  var mean = sum / n;
  var acc = 0;
  for (var j = 0; j < n; j++) {
    var d = arr[j] - mean;
    acc += d * d;
  }
  return Math.sqrt(acc / (n - 1));
}

function mean(arr) {
  if (!arr.length) return null;
  var s = 0;
  for (var i = 0; i < arr.length; i++) s += arr[i];
  return s / arr.length;
}

function round(v, d) {
  if (!isNum(v)) return null;
  var p = Math.pow(10, d == null ? 4 : d);
  return Math.round(v * p) / p;
}

/**
 * 由一段 K 線計算所有計量參數。
 *
 * @param {Array} candles  [{t,o,h,l,c,v}]，必須是**已依時間排序**的連續區間
 * @returns {Object} { ok, bars, metrics:[...], values:{...}, notes:[] }
 *
 * 回傳同時給兩種消費者是刻意的：
 *   metrics[] 是「給人看的」，每個都有 label / value / unit / definition
 *   values{}  是「給程式用的」，扁平數值，供 AI facts 與測試斷言
 */
function compute(candles, opts) {
  var o = opts || {};
  var cs = Array.isArray(candles) ? candles.filter(function (b) {
    return b && isNum(b.c) && isNum(b.h) && isNum(b.l);
  }) : [];

  var notes = [];

  if (cs.length < MIN_BARS) {
    return {
      ok: false,
      reasonCode: 'TOO_FEW_BARS',
      bars: cs.length,
      minBars: MIN_BARS,
      reason: cs.length === 0
        ? '選取範圍內沒有任何 K 線'
        : '選取範圍只有 ' + cs.length + ' 根 K 線，至少需要 ' + MIN_BARS + ' 根才能計算變化率',
      metrics: [],
      values: {},
      notes: notes,
    };
  }

  var n = cs.length;
  var closes = cs.map(function (b) { return b.c; });
  var highs = cs.map(function (b) { return b.h; });
  var lows = cs.map(function (b) { return b.l; });
  var vols = cs.map(function (b) { return b.v; }).filter(isNum);

  var first = cs[0];
  var last = cs[n - 1];

  /* 高低點用「最高價的最大值」與「最低價的最小值」，
     不是收盤價——K 線的極值是影線，用收盤會系統性低估振幅。 */
  var hi = Math.max.apply(null, highs);
  var lo = Math.min.apply(null, lows);
  var hiIdx = highs.indexOf(hi);
  var loIdx = lows.indexOf(lo);

  var meanClose = mean(closes);
  var changePct = first.c ? ((last.c - first.c) / first.c) * 100 : null;
  var rangePct = lo ? ((hi - lo) / lo) * 100 : null;

  /* 日報酬率：用「前一根收盤」。第一根沒有前一根，所以是 n-1 個樣本。
     用簡單報酬而非對數報酬——面板是給人讀的，5.31% 比 ln 值直觀。 */
  var rets = [];
  for (var i = 1; i < n; i++) {
    if (cs[i - 1].c) rets.push(((cs[i].c - cs[i - 1].c) / cs[i - 1].c) * 100);
  }
  var volDaily = stdev(rets);
  var annVol = isNum(volDaily) ? volDaily * Math.sqrt(TRADING_DAYS) : null;

  /* 變異係數（變異程度的口徑之一）：標準差 ÷ 平均數。
     跨標的比較「相對波動」時比絕對標準差有用，因為高價股的
     標準差天生就大。 */
  var closeSd = stdev(closes);
  var cv = (isNum(closeSd) && isNum(meanClose) && meanClose !== 0)
    ? (closeSd / Math.abs(meanClose)) * 100
    : null;

  /* 「變異程度」同時給兩個角度：
   *   priceSdPct  價格本身的離散度（元→%），描述「這段價格散不散」
   *   volDaily    日報酬波動率（%），描述「這段每天震多大」
   * 只給其中一個都會誤導：前者受趨勢影響，後者受單日跳空影響。 */
  var upBars = 0;
  var downBars = 0;
  for (var k = 1; k < n; k++) {
    if (cs[k].c > cs[k - 1].c) upBars++;
    else if (cs[k].c < cs[k - 1].c) downBars++;
  }

  var avgVol = vols.length ? mean(vols) : null;

  /* 前後半段均量比：使用者最常問的「量有沒有變大」。
     前半取 floor(n/2)，後半取剩下——不整除時後半多一根，
     這比隨機丟掉一根可預期。 */
  var volRatio = null;
  if (vols.length >= 4) {
    var half = Math.floor(vols.length / 2);
    var v1 = mean(vols.slice(0, half));
    var v2 = mean(vols.slice(vols.length - half));
    if (isNum(v1) && v1 > 0 && isNum(v2)) volRatio = v2 / v1;
  }

  /* 平均真實波幅（ATR 的簡化版，逐根平均）。
     真實波幅 = max(高-低, |高-前收|, |低-前收|)，
     三個取最大是為了涵蓋跳空——只算高-低會漏掉「開盤就跳空」的波動。 */
  var trs = [];
  for (var m = 1; m < n; m++) {
    var pc = cs[m - 1].c;
    var tr = Math.max(
      cs[m].h - cs[m].l,
      Math.abs(cs[m].h - pc),
      Math.abs(cs[m].l - pc)
    );
    trs.push(tr);
  }
  var atr = trs.length ? mean(trs) : null;
  var atrPct = (isNum(atr) && last.c) ? (atr / last.c) * 100 : null;

  if (n < MIN_RELIABLE) {
    notes.push('樣本僅 ' + n + ' 根，少於 ' + MIN_RELIABLE + ' 根，波動率與量比的統計意義有限');
  }
  if (!vols.length) {
    notes.push('這段資料沒有成交量欄位，量能相關指標無法計算');
  }

  /* metrics[] 是面板的顯示順序，刻意排成「先看規模、再看波動、最後看量」：
     使用者框完一段，第一個想知道的是「這段漲跌多少」，不是標準差。 */
  var metrics = [
    {
      key: 'bars',
      label: '資料筆數',
      value: n,
      display: String(n),
      unit: '根',
      definition: '選取範圍內實際有的 K 線根數（已排除休市日）',
    },
    {
      key: 'span',
      label: '期間',
      value: n,
      display: n,
      unit: '',
      definition: null,   /* 由呼叫端補上日期字串，這裡不猜格式 */
      skip: true,
    },
    {
      key: 'changePct',
      label: '變化率',
      value: round(changePct, 2),
      display: changePct == null ? '—' : (changePct > 0 ? '+' : '') + round(changePct, 2) + '%',
      unit: '%',
      definition: '（最後一根收盤 − 第一根收盤）÷ 第一根收盤 × 100',
      tone: changePct > 0 ? 'up' : (changePct < 0 ? 'down' : 'flat'),
    },
    {
      key: 'meanClose',
      label: '收盤均值',
      value: round(meanClose, 3),
      display: round(meanClose, 3),
      unit: '價格',
      definition: '區間內所有收盤價的算術平均',
    },
    {
      key: 'high',
      label: '最高',
      value: round(hi, 3),
      display: round(hi, 3),
      unit: '價格',
      definition: '區間內最高價（取影線高點，非收盤）',
      note: cs[hiIdx] ? '出現在第 ' + (hiIdx + 1) + ' 根' : null,
    },
    {
      key: 'low',
      label: '最低',
      value: round(lo, 3),
      display: round(lo, 3),
      unit: '價格',
      definition: '區間內最低價（取影線低點，非收盤）',
      note: cs[loIdx] ? '出現在第 ' + (loIdx + 1) + ' 根' : null,
    },
    {
      key: 'rangePct',
      label: '振幅',
      value: round(rangePct, 2),
      display: round(rangePct, 2) + '%',
      unit: '%',
      definition: '（最高 − 最低）÷ 最低 × 100',
    },
    {
      key: 'priceSdPct',
      label: '價格離散度',
      value: round(cv, 2),
      display: isNum(cv) ? round(cv, 2) + '%' : '—',
      unit: '%',
      definition: '收盤價標準差 ÷ 收盤均值 × 100（變異係數，相對離散程度）',
    },
    {
      key: 'volDaily',
      label: '日波動率',
      value: round(volDaily, 3),
      display: isNum(volDaily) ? round(volDaily, 3) + '%' : '—',
      unit: '%',
      definition: '日報酬率的樣本標準差（除以 n−1），衡量每天震動幅度',
    },
    {
      key: 'annVol',
      label: '年化波動率',
      value: round(annVol, 2),
      display: isNum(annVol) ? round(annVol, 2) + '%' : '—',
      unit: '%',
      definition: '日波動率 × √252（一年交易日數）',
    },
    {
      key: 'atr',
      label: '平均真實波幅',
      value: round(atr, 3),
      display: isNum(atr) ? round(atr, 3) + (isNum(atrPct) ? '（' + round(atrPct, 2) + '%）' : '') : '—',
      unit: '價格',
      definition: '逐根 max(高−低, |高−前收|, |低−前收|) 的平均，涵蓋跳空',
    },
    {
      key: 'upBars',
      label: '上漲根數',
      value: upBars,
      display: upBars + ' / ' + (n - 1),
      unit: '根',
      definition: '收盤高於前一根的次數（分母為 n−1，第一根無從比較）',
    },
    {
      key: 'downBars',
      label: '下跌根數',
      value: downBars,
      display: downBars + ' / ' + (n - 1),
      unit: '根',
      definition: '收盤低於前一根的次數',
    },
  ];

  if (isNum(avgVol)) {
    metrics.push({
      key: 'avgVolume',
      label: '平均成交量',
      value: Math.round(avgVol),
      display: Math.round(avgVol).toLocaleString('en-US'),
      unit: '股',
      definition: '區間內各根成交量的算術平均',
    });
  }
  if (isNum(volRatio)) {
    metrics.push({
      key: 'volRatio',
      label: '量能變化',
      value: round(volRatio, 3),
      display: round(volRatio, 2) + ' 倍',
      unit: '倍',
      definition: '後半段均量 ÷ 前半段均量（>1 表示量增）',
      tone: volRatio > 1.05 ? 'up' : (volRatio < 0.95 ? 'down' : 'flat'),
    });
  }

  metrics = metrics.filter(function (m) { return !m.skip; });

  var values = {
    bars: n,
    firstClose: round(first.c, 4),
    lastClose: round(last.c, 4),
    changePct: round(changePct, 2),
    meanClose: round(meanClose, 4),
    high: round(hi, 4),
    low: round(lo, 4),
    rangePct: round(rangePct, 2),
    priceSdPct: round(cv, 2),
    volDaily: round(volDaily, 3),
    annVol: round(annVol, 2),
    atr: round(atr, 4),
    atrPct: round(atrPct, 2),
    upBars: upBars,
    downBars: downBars,
    avgVolume: isNum(avgVol) ? Math.round(avgVol) : null,
    volRatio: round(volRatio, 3),
    firstT: first.t,
    lastT: last.t,
    highT: cs[hiIdx] ? cs[hiIdx].t : null,
    lowT: cs[loIdx] ? cs[loIdx].t : null,
  };

  return {
    ok: true,
    bars: n,
    minBars: MIN_BARS,
    minReliable: MIN_RELIABLE,
    thin: n < MIN_RELIABLE,
    values: values,
    metrics: metrics,
    notes: notes,
  };
}

var API = {
  MIN_BARS: MIN_BARS,
  MIN_RELIABLE: MIN_RELIABLE,
  TRADING_DAYS: TRADING_DAYS,
  compute: compute,
  stdev: stdev,
  mean: mean,
};

if (typeof module !== 'undefined' && module.exports) module.exports = API;
if (typeof window !== 'undefined') window.RangeMetrics = API;
