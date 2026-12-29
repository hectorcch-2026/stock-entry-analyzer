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
 *   ② 通道只用 pivot 錨定，且只描述「最近一個結構」（不全寬補線）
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

/*
 * ── 這支現在只服務「互動 K 線圖」─────────────────────────────
 *
 * 原本它同時產出五格 10 分制評分卡、雙軌解讀、三層證據裁決與
 * 五子圖 PNG，服務 #/confluence 整頁儀表板。該頁已下線，
 * 改為首頁的指數互動 K 線圖（public/index-kline.js），
 * 因此評分、裁決文字與 PNG 繪圖一併移除 —— 留著它們會讓
 * 每次請求都白算四檔的分數與一張 1600×1180 的點陣圖。
 *
 * 保留的是「取 K 線 + 算四工具」：互動圖需要每一根的 OHLC
 * 與 Fib／通道／缺口／均線價位，這些仍在這裡算，
 * 前端只負責畫，不在瀏覽器重算（避免兩地算法漂移）。
 */

const indexFeed = require('./index-feed');
const { createTtlCache } = require('./ttl-cache');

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

/*
 * ── 期指 vs 現貨（dataDateSpot 的判定依據）────────────────────
 *
 * ES / NQ / YM 是 CME 的**期貨**（ticker 帶 `=F`），交易時段比現貨長、
 * 而且美股收盤後仍在跳動，所以它們的最後一根 K 線常常是「隔天」的日期。
 * VIX（^VIX）與 SOX（^SOX）是**現貨指數**，最後一根永遠是現貨收盤日。
 *
 * 為什麼要分開：頁首寫「資料至 12/08」時，使用者會理解成「今天的美股
 * 現貨已經收盤」——但 12/08 其實只來自期指的盤後 bar，現貨最後收盤
 * 是 12/07。同一個畫面上個股報價卡卻寫 12/07，兩個日期打架。
 * 因此保留 `dataDate`（五檔取最新，指數頁靠它避免盤中誤報落後）原值不動，
 * 另外提供 `dataDateSpot`（只掃現貨）讓前端標明「現貨至 M/D」。
 */
const FUTURES_KEYS = ['ES', 'NQ', 'YM'];

const PLOT_BARS = 160;

/*
 * ── 小時線的繪製根數上限 ──────────────────────────────────────
 *
 * 為什麼不直接沿用 PLOT_BARS = 160：
 *   160 根日線 ≈ 8 個月，但 160 根小時線只有約 1 個月（一天 6.5~24 根），
 *   畫面上會顯得「只有一小段」，而使用者的期待是「小時層級看更多細節」。
 *   規格明確要求小時層級最多 250 根，所以就給 250。
 *
 * 為什麼是上限而不是定值：
 *   上游歷史不足時（新上市、指數端點只有近期盤中資料），
 *   bars 會小於這個數 —— analyzeAsset 的 slice 本來就不補洞，
 *   少於 250 根時原樣回傳，畫面照畫。規格要求「不足 250 根仍完整呈現」。
 *
 * ⚠ 日線與週線維持 160 不動。
 *   既有測試（verify-live-cm-tools / cross-market）明確斷言
 *   `assets[k].bars === 160`，而且註解裡說明了這條約定。
 *   改成 250 會讓那些斷言失敗，且會改變既有的指標尾段對齊。
 */
const HOUR_PLOT_BARS = 250;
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
   二、數值工具與指標 —— 全部委派 lib/cm-tools.js
   ============================================================ */

/**
 * 為什麼這些函式改成「委派」而不是「留在這裡」：
 *
 * 原本這個檔案自己有一份 ema / sma / fib 錨點 / 通道 / 缺口 / 內包。
 * 但 public/app.js 的個股 K 線圖也要畫同樣的四個工具——如果那邊
 * 再寫一份，就會出現「同一根 K 線，個股頁與共振頁標的斐波那契錨點
 * 不同」的漂移，而兩張圖各自都看起來合理，沒有任何機制會發現。
 *
 * 所以抽到 lib/cm-tools.js：伺服器 require 它，瀏覽器載入 /lib/cm-tools.js。
 * 單一實作。這裡只保留**本儀表板專屬**的東西（絕對點數缺口門檻、
 * 10 分制評分、PNG 繪圖），工具本身一行都不重複。
 *
 * 命名維持原樣（num / round / ema / …）是刻意的：下游上千行繪圖與
 * 判讀程式都在用這些名字，改名的風險遠大於收益。
 */
const CM = require('./cm-tools');

const num = CM.num;
const round = CM.round;
const mean = CM.mean;
const dateOf = CM.dateOf;
const ema = CM.ema;
const sma = CM.sma;

function lastClose(candles) {
  if (!candles || !candles.length) return null;
  return num(candles[candles.length - 1].c);
}

/**
 * 斐波那契錨點（委派）。
 *
 * 這裡包一層只是為了保留「回傳 null 而不是丟例外」的既有契約——
 * 下游有 `anchor ? … : {}` 的寫法。
 */
function findSwingAnchors(candles) {
  return CM.findSwingAnchors(candles);
}

function computeFibs(lowP, highP) {
  return CM.computeFibs(lowP, highP, FIB_RATIOS, FIB_KEYS);
}

/**
 * 缺口（委派）。
 *
 * 本儀表板用的是**絕對點數**門檻（ES 15 點、NQ 40 點…），
 * 因為這幾檔指數的價位量級固定；cm-tools 的預設是百分比，
 * 那是給個股用的（8 元到 800 元都有）。
 * 兩者共用同一個偵測器，只差門檻的算法——這正是參數化的目的。
 */
function detectGaps(candles, minGap) {
  return CM.detectGaps(candles, { minGap, minGapPct: null });
}

/** 平行通道（委派至 cm-tools 的「轉折點包絡線」實作） */
function buildChannel(candles, highIdx) {
  return CM.buildChannel(candles, highIdx);
}

/* ============================================================
   三、量能（本儀表板專屬）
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

/** K 線結構（委派，欄位名稱沿用既有契約） */
function candleStructure(candles) {
  return CM.candleStructure(candles);
}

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
 * @param {object} [opt]   { vixCooling, interval }
 */
function analyzeAsset(key, candles, opt) {
  const cfg = ASSETS[key];
  if (!cfg) throw new Error(`未知標的：${key}`);
  const bars = Array.isArray(candles) ? candles : [];
  if (!bars.length) {
    return { key, cfg, ok: false, reason: '無 K 線資料' };
  }

  /* 週期決定繪製根數：小時線 250，日線／週線維持 160（見上方說明） */
  const plotBars = (opt && opt.interval === '1h') ? HOUR_PLOT_BARS : PLOT_BARS;
  const plot = bars.slice(-plotBars);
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
 * @param {object} [opt]     { interval }
 */
function buildSnapshot(assetMap, opt) {
  const map = assetMap || {};
  const interval = (opt && opt.interval) || '1d';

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
    const d = analyzeAsset(k, map[k] || [], { vixCooling, interval });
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
   九、對外：一鍵讀取（含快取）
   ============================================================ */

const CACHE_TTL_MS = 10 * 60 * 1000;

/*
 * 快取改成 Map，鍵是「range|interval」。
 *
 * 原本只有一個 cache 變數 —— 在「只有日線」的年代完全正確，
 * 但首頁互動圖新增了「日線／週線」切換之後就變成真 bug：
 * 使用者先看日線（寫入快取），再切週線時 readDashboard 會發現
 * 快取還新鮮，直接把**日線**的 snapshot 回給他，於是週線按鈕
 * 按下去毫無反應。反過來也一樣。
 *
 * 而這個 bug 在畫面上完全看不出是 bug：圖有畫、資料有值、
 * 只有週期標籤與 K 線數量悄悄對不上。
 */
const cacheMap = new Map();

function cacheKeyOf(range, interval) {
  return `${dayKeyNow()}|${range}|${interval}`;
}

/**
 * 快取所屬的「資料日」（UTC）。
 *
 * ── 為什麼鍵要帶日期，光有 TTL 不夠 ──────────────────────────
 * 原本鍵只有 `range|interval`，另有 10 分鐘 TTL。TTL 本身沒錯，
 * 但它擋不住**跨交易日**：
 *
 *   · 伺服器在 23:58Z 抓了一份快照，跨過 UTC 換日後，
 *     只要新請求還落在 10 分鐘內，拿到的仍是「昨天的最後一根」；
 *   · 更常見的是一整個交易日都開著的服務：美股收盤後資料不再變動，
 *     於是隔天開盤前的請求持續命中前一日快照。此時唯一的
 *     新鮮度線索是 snapshot 上的 cached 旗標 —— 而它又被
 *     ohlcPayload 濾掉了，前端連「這是快取」都看不到。
 *
 * 把資料日放進鍵裡，換日就自然失效，不需要額外的清除排程。
 *
 * 為什麼用 UTC 日期而不是美東：美股收盤 20:00/21:00Z 之後才換日，
 * 換日點正好落在「當日資料已經定稿」之後，不會把有效的當日
 * 快照提前作廢。
 */
function dayKeyNow() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * 這份 snapshot 的「資料日」：五檔裡最新的 window[1]。
 *
 * 為什麼取最大值而不是逐檔：五檔的收盤時間不同（VIX／SOX 常見
 * 比期指早一天），逐檔各自標日期會讓副標在切換標的時跳來跳去。
 * 圖上只顯示一行，用「整體最新可到哪一天」最不會誤導。
 *
 * @param {object} snap
 * @param {object} [opts]
 * @param {boolean} [opts.spotOnly] 只掃非期指的現貨資產（VIX / SOX）。
 *   期指的盤後 bar 會把整體最大值推到「隔天」，若前端要標
 *   「現貨至 M/D」，就必須排除 ES / NQ / YM —— 否則印出來的仍是
 *   期指日期，與個股報價卡的現貨日期依然打架。
 * @returns {string|null} YYYY-MM-DD；現貨全缺 bar 時回 null
 */
function latestDataDate(snap, opts) {
  const spotOnly = !!(opts && opts.spotOnly);
  const assets = (snap && snap.assets) ? snap.assets : {};
  let best = null;
  for (const key of ORDER) {
    if (spotOnly && FUTURES_KEYS.indexOf(key) >= 0) continue;
    const d = assets[key];
    if (!d || !d.ok || !Array.isArray(d.window)) continue;
    const w = d.window[1];
    if (typeof w === 'string' && (!best || w > best)) best = w;
  }
  return best;
}

function cacheAgeMs() {
  if (cacheMap.size === 0) return null;
  let newest = 0;
  for (const v of cacheMap.values()) {
    if (v.at > newest) newest = v.at;
  }
  return newest ? Date.now() - newest : null;
}

function clearCache() {
  cacheMap.clear();
  indexFeed.clearCache();
}

/**
 * 從 datasource 抓五檔 K 線並產生快照。
 *
 * 任一檔失敗都不讓整體失敗：缺的那檔在 assets 裡是 ok:false，
 * 並列進 missing。只有少於 2 檔成功時才回 ok:false。
 *
 * @param {object} opt { datasource, refresh, range, interval }
 */
async function readDashboard(opt) {
  const o = opt || {};
  const ds = o.datasource;
  if (!ds || typeof ds.chartWithAdj !== 'function') {
    throw new Error('缺少 datasource');
  }

  const range = o.range || '1y';
  const interval = o.interval || '1d';
  /*
   * 小時線的取數視窗。
   *
   * 為什麼不能沿用日線的 1y：Yahoo 對 interval=1h 只支援到 2y
   * （實測 5y/10y 回 422）；而 1y 的小時線是 1751 根（AAPL）、
   * 5738 根（ES=F），抓下來遠超過畫面需要的 250 根，只是浪費頻寬與
   * 指標暖機時間。1mo ≈ 144~474 根，正好落在 250 根附近，
   * 不足時（如 VIX）就照實回少於 250 根。
   */
  const wantRange = interval === '1h' ? (o.range || '1mo') : range;
  const ck = cacheKeyOf(wantRange, interval);

  const force = o.refresh === true;
  const hit = cacheMap.get(ck);
  if (!force && hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return Object.assign({}, hit.snap, {
      cached: true,
      cacheAgeMs: Date.now() - hit.at,
    });
  }
  const started = Date.now();

  const results = await Promise.all(
    ORDER.map(async (key) => {
      const cfg = ASSETS[key];
      try {
        const res = await indexFeed.fetchIndexBars(ds, cfg.ticker, wantRange, interval, { refresh: force });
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

  const snap = buildSnapshot(map, { interval });
  snap.sources = sources;
  snap.errors = errors;
  snap.elapsedMs = Date.now() - started;
  snap.range = wantRange;
  snap.interval = interval;
  snap.cached = false;
  snap.cacheAgeMs = 0;
  /*
   * 這份 snapshot 是「哪一天」的資料 —— 取五檔裡最新的最後一根
   * （UTC 日期）。前端副標要拿它顯示「資料至 12/04」，
   * 因為光是 cached 旗標不足以讓人看出過期：
   * 命中快取時資料本來就是同一天的，看不出來。
   */
  snap.dataDate = latestDataDate(snap);
  // 現貨口徑的資料日（排除期指的盤後 bar），供前端標「現貨至 M/D」
  snap.dataDateSpot = latestDataDate(snap, { spotOnly: true });

  if (snap.ok) {
    /*
     * 只保留最近 4 組（= 日／週 × 常用 range）。
     * 若無上限，使用者每試一個 range 就多留一整包五檔 K 線在記憶體裡，
     * 而舊的那些永遠不會再被用到。
     */
    cacheMap.set(ck, { snap, at: Date.now() });
    while (cacheMap.size > 4) {
      const oldest = cacheMap.keys().next().value;
      cacheMap.delete(oldest);
    }
  }

  return snap;
}

/**
 * 給瀏覽器互動圖表用的 OHLC 序列。
 *
 * ── 為什麼獨立一支，而不是塞進 readDashboard 的回傳 ──────────
 * readDashboard 的 snapshot 帶著整包分析中間產物與設定物件，
 * 直接丟給前端既肥又會洩漏內部結構；ohlcPayload 只挑圖上真的
 * 會畫到的欄位，並把每根 K 線壓成 [t,o,h,l,c] 五個數字的陣列。
 *
 * ── 為什麼不讓前端自己抓行情 ────────────────────────────
 * 前端打 Yahoo 會被 CORS 擋，而走自家代理等於把「抓取 + 清洗 + 補洞」
 * 的邏輯在後端再實作一次。這裡直接複用已經算好的 snapshot，
 * 保證「首頁互動圖的 K 線」與「個股頁 K 線圖」用同一套清洗規則。
 *
 * ── 為什麼降精度到 2 位 ─────────────────────────────────
 * 指數的 tick 就到小數點後兩位（ES 0.25、NQ 0.25）。
 * 保留 float64 全精度會讓 JSON 多出一倍位元組，而圖上畫不出差異。
 *
 * @param {object} snap  buildSnapshot 的結果
 * @param {string} [only] 只回傳某一檔（ES/NQ/YM/SOX/VIX），不給就全部
 */
function ohlcPayload(snap, only) {
  const assets = (snap && snap.assets) ? snap.assets : {};
  const keys = only ? [only] : ORDER;
  const out = {
    ok: !!(snap && snap.ok),
    vixCooling: snap ? snap.vixCooling : null,
    generatedAt: snap ? snap.generatedAt : null,
    /*
     * ── 為什麼這三個欄位一定要帶出去 ──────────────────────────
     * 前端 subLine() 有一段 `state.data.cached ? ' · 快取' : ''`，
     * 但 cached / cacheAgeMs 原本只存在於 readDashboard 的
     * snapshot 上，ohlcPayload 逐欄挑選時把它們漏掉了。
     * 結果是那個「快取」標記永遠不會出現 —— 不是前端寫錯，
     * 是它要讀的欄位在傳輸途中被丟包。於是使用者無法分辨
     * 「這是剛抓的」與「這是十分鐘前的快照」，而後者在金融
     * 資料上是要命的資訊。
     *
     * dataDate 是同樣道理的新增欄位：它是「這批資料的交易日」，
     * 讓畫面上能直接寫「資料至 12/04」。cached 說的是
     * 「有沒有命中快取」，dataDate 說的是「內容是哪一天的」，
     * 兩者互補 —— 換日但仍在 TTL 內時，只有 dataDate 看得出來。
     */
    cached: !!(snap && snap.cached),
    cacheAgeMs: snap && Number.isFinite(snap.cacheAgeMs) ? snap.cacheAgeMs : 0,
    dataDate: (snap && snap.dataDate) || latestDataDate(snap),
    /*
     * 現貨口徑的資料日（排除 ES / NQ / YM 期指）。
     *
     * dataDate 刻意取五檔最大值（避免指數頁在盤中誤報落後），
     * 但那個最大值常常是期指的隔日 bar。前端頁首要顯示
     * 「行情 · 現貨至 M/D」，就必須有這個獨立欄位；
     * 前端也有 fallback（自己從 data.assets 的非期指項目取最大），
     * 兩邊一致的定義見 FUTURES_KEYS。
     */
    dataDateSpot: (snap && snap.dataDateSpot) || latestDataDate(snap, { spotOnly: true }),
    dataDay: dayKeyNow(),
    assets: {},
  };
  for (const key of keys) {
    const d = assets[key];
    if (!d || !d.ok || !Array.isArray(d.candles)) {
      out.assets[key] = {
        key,
        ok: false,
        reason: (d && d.reason) || '無資料',
        label: (ASSETS[key] && ASSETS[key].titleZh) || key,
      };
      continue;
    }
    out.assets[key] = {
      key,
      ok: true,
      label: d.cfg.titleZh,
      ticker: d.cfg.ticker,
      role: d.cfg.role,
      minGap: d.cfg.minGap,
      bars: d.bars,
      window: d.window,
      /*
       * 每根六個數字：[t, o, h, l, c, v]。
       *
       * ── 為什麼第六個一定要有 v ────────────────────────────
       * 這裡原本只回五個（沒有成交量），而前端的「量能」圖層
       * 讀的是 r[6] —— 那個索引永遠是 undefined，於是
       * 「量能」開關按下去毫無反應，而且不報錯。
       * 這個 bug 在舊版一直存在，因為當時沒人真的去按那顆按鈕、
       * 也沒有人斷言過陣列長度。
       *
       * v 放在第六位（而不是插在中間）的另一個理由：
       * 前端既有程式用 r[1]..r[4] 取開高低收，插在中間會讓
       * 所有索引位移，是很難察覺的破壞性變更。
       */
      ohlc: d.candles.map((c) => [
        Math.round(num(c.t) || 0),
        round(num(c.o), 2),
        round(num(c.h), 2),
        round(num(c.l), 2),
        round(num(c.c), 2),
        /*
         * 成交量不四捨五入到 2 位 —— 那是股數（千萬級），
         * round(v, 2) 會回原值但多一次浮點運算；這裡直接取整。
         * VIX 的 v 常是 0 或 null，原樣保留讓前端能判斷「這檔沒量」。
         */
        num(c.v) == null ? null : Math.round(num(c.v)),
      ]),
      /* 四工具的分析結果：互動圖層直接畫這些，不在前端重算 */
      tools: {
        fibs: Object.keys(d.fibs).reduce((a, k) => {
          a[k] = round(d.fibs[k], 2);
          return a;
        }, {}),
        anchor: d.anchor
          ? {
            highIdx: d.anchor.highIdx,
            lowIdx: d.anchor.lowIdx,
            refIdx: d.anchor.refIdx,
            highPrice: round(d.anchor.highPrice, 2),
            lowPrice: round(d.anchor.lowPrice, 2),
            leg: d.anchor.leg,
          }
          : null,
        gaps: d.gaps,
        insideBars: d.insideBars,
        channel: {
          source: d.channel.source,
          /*
           * startIdx 之前是 null（不補線 = 不懸空）。
           * round() 會把 null 原樣回傳，所以下面 map 不會把 null 變成 0
           * ——這一點很關鍵：若變成 0，前端會畫出一條衝到 Y 軸底部的
           * 假線，比不畫更糟。
           */
          upper: d.channel.upper.map((v) => round(v, 2)),
          lower: d.channel.lower.map((v) => round(v, 2)),
          mid: d.channel.mid.map((v) => round(v, 2)),
          fitsPrice: d.channel.fitsPrice,
          slope: round(d.channel.slope, 2),
          /* 新增：讓前端能標示型態、畫出正確的起點，並供測試斷言包絡 */
          kind: d.channel.kind,
          segment: d.channel.segment,
          startIdx: d.channel.startIdx,
          anchorDates: d.channel.anchorDates,
          enclosed: d.channel.enclosed,
          breachUp: round(d.channel.breachUp, 4),
          breachDown: round(d.channel.breachDown, 4),
        },
        /* 五均線整條序列，互動圖要連續的線而不是只有尾值 */
        ma: {
          ema8: d.ema8Arr.map((v) => round(v, 2)),
          ema21: d.ema21Arr.map((v) => round(v, 2)),
          sma50: d.sma50Arr.map((v) => round(v, 2)),
          sma100: d.sma100Arr.map((v) => round(v, 2)),
          sma200: d.sma200Arr.map((v) => round(v, 2)),
        },
      },
    };
  }

  /*
   * ok 的語意刻意與 snap.ok 不同。
   *
   * snap.ok = 「至少兩檔有分數」（共振判斷要有可比對象才有意義），
   * 但互動圖是**逐檔看 K 線**，只要有一檔畫得出來就該畫。
   * 若沿用 snap.ok，某天只有 ES 一檔取到資料時，整張互動圖會被
   * 判成失敗、四檔全部不畫——使用者看到「載入失敗」，
   * 但其實 ES 的 K 線是好的。
   */
  const drawable = ORDER.filter((k) => out.assets[k] && out.assets[k].ok);
  out.ok = drawable.length > 0;
  out.drawable = drawable;

  /*
   * 全部標的都取不到資料時，要給前端一句**看得懂**的話。
   *
   * 少了這個 error 物件，client 的 SA.api() 只能組出
   * 「請求失敗（HTTP 200）」——狀態碼是 200 卻說失敗，
   * 使用者完全無法判斷是網路、限流、還是上游掛了。
   * 這是實際發生過的畫面（本機 datasource 打不到上游行情時）。
   */
  if (!out.ok) {
    const reasons = ORDER
      .map((k) => {
        const a = out.assets[k];
        return a && a.reason ? `${k}:${a.reason}` : null;
      })
      .filter(Boolean);
    out.error = {
      code: 'NO_CANDLES',
      message: '五檔指數的 K 線資料都取不到，互動圖無法繪製。',
      hint: reasons.length
        ? `上游回報：${reasons.join('；')}。多為行情來源暫時限流或休市，請稍後按「重試」。`
        : '多為行情來源暫時限流或休市，請稍後按「重試」。',
    };
  }

  return out;
}

module.exports = {
  ASSETS,
  ORDER,
  INDEX_KEYS,
  FUTURES_KEYS,
  PLOT_BARS,
  FIB_KEYS,
  analyzeAsset,
  buildSnapshot,
  readDashboard,
  ohlcPayload,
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
  latestDataDate,
  get cacheKeyOf() { return (range, interval) => cacheKeyOf(range, interval); },
  get cacheAgeMs() { return cacheAgeMs(); },
  get cached() {
    if (cacheMap.size === 0) return null;
    let newest = null;
    for (const v of cacheMap.values()) {
      if (!newest || v.at > newest.at) newest = v;
    }
    return newest ? { data: newest.snap, at: newest.at } : null;
  },
};
