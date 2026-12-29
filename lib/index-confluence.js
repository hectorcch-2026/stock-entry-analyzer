'use strict';

/**
 * 指數共振 × K 線引擎 —— 雙向融合層
 * ====================================
 *
 * 這個模組存在的理由，是兩個既有能力**各自都看不到對方**：
 *
 *   ① 經典共振指標（EMA 排列、斐波那契回檔、心理整數關卡、未回補跳空）
 *      只看「價格在哪裡」，不知道「這個位置剛發生了什麼事」。
 *      於是它會在一個剛確認見頂的指數上，因為「貼近 0.618 且站上 SMA200」
 *      給出 10/11 的高分——那是把「正在崩的強勢股」讀成「回檔買點」。
 *
 *   ② 系統 K 線引擎（signal-bundle / peak-core / trough-core / advtools）
 *      只看「發生了什麼事」，不知道「價格在哪個結構位置」。
 *      於是它會說「型態已成立」，卻說不出「成立在 0.618 還是半空中」。
 *
 * 兩者互補，但不是簡單相加——方向一的濾網必須**有權否決**方向二的結論，
 * 否則高分會永遠壓過風險警示。這是本模組最重要的設計約束。
 *
 * ── 雙向的定義 ─────────────────────────────────────────────
 *
 *   方向一（大盤濾網, applyFilter）
 *     用指數共振結果去**約束**個股訊號。輸出 通過 / 降級 / 攔截 / 資料不足。
 *     它是一條**單向**的權力關係：指數可以否決個股，個股不能否決指數。
 *
 *   方向二（轉折診斷, analyzeAsset 的 engine 段）
 *     用 K 線引擎去**診斷**四大股指本身的轉折。輸出方向、強度、
 *     關鍵價位、時間視窗。這是把指數當成標的來分析，而不是當成背景。
 *
 *   兩者共用同一份資料：readIndexConfluence() 抓一次、算一次、
 *   analyzeAsset() 產出的 asset 物件同時餵給兩個方向。
 *   signal-bundle 的封包只在 analyzeAsset 裡呼叫一次——不是每個方向各算一遍。
 *
 * ── 為什麼不進瀏覽器 ───────────────────────────────────────
 * 本模組依賴 lib/datasource.js（含 fetch 與多來源熔斷），那是 Node 專屬。
 * 純計算的部分（analyzeAsset / scoreAsset / applyFilter / detectUnfilledGap）
 * 刻意寫成 ES5 風格且不碰 I/O，讓它們可以被單獨 require 進測試，
 * 但整個模組不掛到 window.SA，也不進 sw.js 的 SHELL_ASSETS。
 *
 * ── 對既有模組的承諾 ───────────────────────────────────────
 * 不修改 indicators / signal-bundle / advtools 的任何一行。
 * 只讀它們的匯出，只依賴已存在的欄位。若某個欄位不存在，
 * 走降級路徑並在 sources 標記——絕不讓「少一個欄位」變成整個功能壞掉。
 */

const indexFeed = require('./index-feed');

/* ============================================================
   一、資產配置
   ============================================================ */

/**
 * 五大基準資產。
 *
 * ── 為什麼要備援，而且備援不是「可有可無」────────────────────
 * 期貨連續合約（ES=F / NQ=F / YM=F）在資料源切換時**經常整段消失**：
 * 騰訊沒有期貨、東方財富的期貨代碼寫法不同、Yahoo 偶爾把連續合約
 * 換月期的資料清空。若沒有備援，整個共振面板會在換月那幾天變成空白。
 *
 * ── 備援必須換算，這不是可選的優化 ──────────────────────────
 * 實測（2026-12）：SPY 收 739.83，ES 期貨收 7430.75，比值 10.043。
 * 若把期貨的 step=100 直接套在 SPY 上：
 *   · nearRound：Math.round(739.83 / 100) * 100 = 700，距現價 5.38%
 *     → 永遠大於 ±0.5% 門檻 → **這個因子永遠是 false**
 *   · minGap=15：SPY 一天的真實跳空很少超過 15 美元（約 2%）
 *     → 250 根裡偵測到 **0 個**缺口 → 未回補缺口功能整個靜音
 * 兩者都不會報錯。使用者看到的是「這檔指數很乾淨」，而事實是
 * 「我們根本沒有在量它」。
 *
 * 正確做法：effStep = step / ratio、effMinGap = minGap / ratio。
 * 實測換算後 nearRound 距離與期貨基準**逐位吻合**
 * （0.40% vs 0.40%、0.04% vs 0.04%、0.24% vs 0.24%、0.31% vs 0.31%），
 * 缺口數也從 0 恢復到 7 / 14 / 14 / 20 個。
 *
 * fallbackRatio 是「指數 / ETF」的乘數，2026-12 實測值。
 * 它只影響 step 與 minGap 的尺度，1% 的漂移不影響判定；
 * 若漂移超過 5%，這裡的註解就該更新。
 *
 * ── VIX 的備援為什麼不是 `VIX` ─────────────────────────────
 * 規格書寫備援是 `VIX`，但實測 `VIX` 在目前資料源**回 404**。
 * 改用 `^VIX9D`（9 天期 VIX）：它與 ^VIX 同為波動率點數、
 * 同一個數量級（實測 19.58 vs 19.37），因此 step / minGap
 * **不需要換算**。選它而不是 VXX/UVXY，是因為後兩者是 ETN，
 * 有槓桿衰減與發行風險，價格行為與 VIX 本身不同源。
 */
const ASSETS = {
  VIX: {
    key: 'VIX',
    label: 'VIX',
    labelZh: 'VIX 恐慌指數',
    primary: '^VIX',
    fallback: '^VIX9D',
    fallbackRatio: 1,          // 同為波動率點數，不換算
    step: 2.5,
    minGap: 0.5,
    /* VIX 不參與「vixCooling」計分（不能自己證明自己），
       所以結構上最多 8 分而非 11 分。見 scoreAsset。 */
    maxScore: 8,
  },
  ES: {
    key: 'ES', label: 'ES', labelZh: 'ES 標普 500',
    primary: 'ES=F', fallback: 'SPY', fallbackRatio: 10.043,
    step: 100, minGap: 15, maxScore: 11,
  },
  NQ: {
    key: 'NQ', label: 'NQ', labelZh: 'NQ 納斯達克 100',
    primary: 'NQ=F', fallback: 'QQQ', fallbackRatio: 41.274,
    step: 250, minGap: 40, maxScore: 11,
  },
  YM: {
    key: 'YM', label: 'YM', labelZh: 'YM 道瓊',
    primary: 'YM=F', fallback: 'DIA', fallbackRatio: 100.023,
    step: 500, minGap: 80, maxScore: 11,
  },
  SOX: {
    key: 'SOX', label: 'SOX', labelZh: 'SOX 費城半導體',
    primary: '^SOX', fallback: 'SOXX', fallbackRatio: 68.114,
    step: 100, minGap: 20, maxScore: 11,
  },
};

/** 計分順序（也是畫面上五格卡片的順序） */
const ASSET_KEYS = ['VIX', 'ES', 'NQ', 'YM', 'SOX'];

/** 參與「平均共振分」的四大股指（不含 VIX：它是濾網，不是被濾的對象） */
const INDEX_KEYS = ['ES', 'NQ', 'YM', 'SOX'];

/* ============================================================
   二、參數
   ============================================================ */

const IC_DEFAULTS = {
  /* 取數：250 根 ≈ 一年交易日。斐波那契需要「近一年波段高低」，
     少於 200 根時 SMA200 與年線 fib 都會失真。 */
  range: '1y',
  interval: '1d',
  minBars: 210,

  /* 斐波那契：雙週期防鈍化。
     只用 250 日會讓「半年前的高點」主導回檔位，當指數已經橫盤
     四個月時那個 fib 完全沒有參考價值；只用 120 日則會在急跌時
     把回檔位畫得太近。兩個都算、任一個命中就算命中。 */
  fibLongBars: 250,
  fibShortBars: 120,
  fibTolerancePct: 1.5,

  /* 心理整數關卡 */
  roundTolerancePct: 0.5,

  /* 缺口預警：距離缺口下緣多近要亮燈 */
  gapApproachPct: 1.5,

  /* 計分權重（規格 §3，合計 3+3+2+2+1 = 11） */
  wVixCooling: 3,
  wNearFib: 3,
  wAboveSma200: 2,
  wEmaBullish: 2,
  wNearRound: 1,

  /* 引擎修正項 */
  penaltyRiskHigh: -2,
  bonusFreshTrough: 1,

  /* 濾網門檻 */
  filterWeakScore: 4,        // 低於此分視為「共振不足」
  filterStrongScore: 8,      // 高於此分且無風險視為「強力順風」
  downgradeSizeMult: 0.6,    // 降級時的建議部位倍率

  /* 快取 */
  cacheTtlMs: 10 * 60 * 1000,
};

/* ============================================================
   三、小工具
   ============================================================ */

/**
 * 嚴格數值守衛。
 *
 * 為什麼不用 Number() 或 isFinite()：
 *   isFinite(null) === true、+null === 0、+'' === 0。
 * 這三個在本專案已經造成三次「缺值被當成 0」的誤判
 * （見 lib/screener.js 的 fix() 註解）。這裡一律先驗型別。
 */
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 取到指定小數位；null 保持 null（不變 0） */
function fix(v, digits) {
  const n = num(v);
  if (n === null) return null;
  const p = Math.pow(10, digits == null ? 2 : digits);
  return Math.round(n * p) / p;
}

/** 兩個價格的距離百分比（相對 base）。任一缺值回 null。 */
function pctBetween(price, base) {
  const p = num(price);
  const b = num(base);
  if (p === null || b === null || b === 0) return null;
  return Math.abs((p - b) / b) * 100;
}

/** 時間戳 → YYYY-MM-DD（不依賴 trend-core，避免多拉一個依賴） */
function isoDate(t) {
  const n = num(t);
  if (n === null) return null;
  const d = new Date(n);
  if (isNaN(d.getTime())) return null;
  const iso = d.toISOString();
  return iso.slice(0, 10);
}

/** 取序列中最後一根的收盤價 */
function lastClose(candles) {
  if (!Array.isArray(candles) || !candles.length) return null;
  return num(candles[candles.length - 1].c);
}

/* ============================================================
   四、未回補向下跳空（純函式，本模組的核心測試點）
   ============================================================ */

/**
 * 偵測「尚未回補的向下跳空」。
 *
 * ── 缺口幾何 ───────────────────────────────────────────────
 * 向下跳空：前一根的最低價 高於 現在這根的最高價。
 * 中間那道真空帶就是缺口：
 *      top    = candles[i-1].l     （缺口上緣）
 *      bottom = candles[i].h       （缺口下緣）
 * 價格要「回補」就是漲回 top；只要還沒漲到 top，缺口就是壓力。
 *
 * ── 為什麼「未回補」的驗證要從 i+1 起算 ─────────────────────
 * 若從 i 起算，candles[i].h 必然 < candles[i-1].l（這是缺口的定義），
 * 於是「Max(High) < top」永遠成立 → 每個缺口都會被標成未回補。
 * 那是一個恆真的判斷，等於沒有判斷。必須從 i+1 開始。
 *
 * ── 為什麼用嚴格小於 ───────────────────────────────────────
 * 收盤剛好等於 top 算不算回補？實務上算——價格已經摸到缺口上緣。
 * 但這裡比的是 High，只要有一根的 High 觸及 top 就算回補。
 * 用 `<` 意味著「等於就算已回補」，這是刻意的保守：
 * 寧可少報一個壓力，不要讓使用者在已經回補的缺口上等突破。
 *
 * @param {Array<{t,o,h,l,c,v}>} candles
 * @param {number} minGap 有效缺口的最小點數（沿用期貨值時必須先換算）
 * @returns {{found:boolean, gap:object|null, all:object[], scannedBars:number}}
 *   gap 是「最近一組」未回補缺口（規格 §1.A.4）；
 *   all 是全部未回補缺口，新到舊（供「最接近的那個」與前端清單使用）。
 */
function detectUnfilledGap(candles, minGap) {
  const bars = Array.isArray(candles) ? candles : [];
  const out = { found: false, gap: null, all: [], scannedBars: bars.length };

  const g = num(minGap);
  if (g === null || g <= 0 || bars.length < 2) return out;

  const close = lastClose(bars);

  for (let i = 1; i < bars.length; i++) {
    const prevL = num(bars[i - 1].l);
    const curH = num(bars[i].h);
    if (prevL === null || curH === null) continue;

    const size = prevL - curH;
    if (size < g) continue;

    /*
     * 未回補驗證：自 i+1 起到最新一根，最高價是否曾觸及 top。
     * 用迴圈而不是 Math.max(...slice)，因為序列可能長達 250 根，
     * 展開成參數沒有必要，而且 slice 會多配一份記憶體。
     */
    let filled = false;
    let maxHighAfter = null;
    for (let j = i + 1; j < bars.length; j++) {
      const h = num(bars[j].h);
      if (h === null) continue;
      if (maxHighAfter === null || h > maxHighAfter) maxHighAfter = h;
      if (h >= prevL) { filled = true; break; }
    }
    if (filled) continue;

    const bottom = curH;
    const top = prevL;
    out.all.push({
      /* 缺口的「日期」取跳空那根的日期——那是事件發生日 */
      date: isoDate(bars[i].t),
      idx: i,
      bottom: fix(bottom, 2),
      top: fix(top, 2),
      size: fix(size, 2),
      /* 距離缺口下緣：現價還在缺口下方時為正數（代表「還要漲多少才碰到」） */
      distancePct: close !== null ? fix(((bottom - close) / close) * 100, 2) : null,
      /* 現價是否已經進入缺口區間（bottom <= close <= top） */
      insideGap: close !== null ? (close >= bottom && close <= top) : false,
      barsSince: bars.length - 1 - i,
    });
  }

  if (!out.all.length) return out;

  /* 新到舊：idx 大者較新 */
  out.all.sort((a, b) => b.idx - a.idx);
  out.found = true;
  out.gap = out.all[0];       // 規格要的「最近一組」
  return out;
}

/**
 * 從全部未回補缺口中挑「最接近現價的那一個」。
 *
 * 為什麼需要這個而不是只用 gap（最近一組）：
 * 最近的缺口可能在現價上方 12% 處（沒有預警意義），
 * 而半年前那個缺口剛好在現價上方 1.2%（這才是真正要盯的壓力）。
 * 兩個都有用，所以兩個都給：gap 回答「最近發生了什麼」，
 * nearest 回答「現在頭頂最近的那道牆在哪」。
 */
function nearestGap(gaps, close) {
  const list = Array.isArray(gaps) ? gaps : [];
  const c = num(close);
  if (!list.length || c === null) return null;

  let best = null;
  let bestDist = Infinity;
  for (const g of list) {
    const b = num(g.bottom);
    if (b === null) continue;
    /* 只考慮在現價上方的缺口（下方的缺口是支撐，不是壓力） */
    if (b <= c) continue;
    const d = (b - c) / c;
    if (d < bestDist) { bestDist = d; best = g; }
  }
  /* 全部缺口都在現價下方時，退回最近一組，讓欄位不至於是 null
     ——但 distancePct 會是負數，前端可據此判斷「壓力已在身後」。 */
  return best || list[0];
}

/* ============================================================
   五、經典共振指標（純函式）
   ============================================================ */

/**
 * 計算均線、斐波那契、心理整數關卡。
 *
 * @param {Array} candles
 * @param {object} cfg 已合併的設定（step / minGap 必須是**換算後**的有效值）
 * @returns {object}
 */
function computeClassic(candles, cfg) {
  const C = Object.assign({}, IC_DEFAULTS, cfg || {});
  const ind = require('./indicators');

  const bars = Array.isArray(candles) ? candles : [];
  const closes = bars.map((b) => num(b.c));
  const highs = bars.map((b) => num(b.h));
  const lows = bars.map((b) => num(b.l));

  const close = closes.length ? closes[closes.length - 1] : null;

  const out = {
    ok: false,
    bars: bars.length,
    close: fix(close, 2),
    ema8: null, ema21: null, sma50: null, sma200: null,
    emaBullish: null,
    aboveSma200: null,
    fib: null,
    nearFib618: null,
    round: null,
    nearRound: null,
    note: '',
  };

  if (close === null) { out.note = '序列為空或收盤價無效'; return out; }
  if (bars.length < 40) {
    out.note = `K 線不足（${bars.length} 根，至少需要 40 根才算均線）`;
    return out;
  }

  /* ---- 均線 ---- */
  const e8 = ind.ema(closes, 8);
  const e21 = ind.ema(closes, 21);
  const s50 = ind.sma(closes, 50);
  const s200 = ind.sma(closes, 200);

  const at = (arr) => (arr && arr.length ? num(arr[arr.length - 1]) : null);
  out.ema8 = fix(at(e8), 2);
  out.ema21 = fix(at(e21), 2);
  out.sma50 = fix(at(s50), 2);
  out.sma200 = fix(at(s200), 2);

  /* null 傳播：均線還沒回足夠根數時是 null，此時判定必須是 null 而不是 false。
     false 會被計分當成「明確不成立」而扣分，null 只是「不知道」。
     這個區別在 SMA200 上尤其重要——新股或資料短缺時它幾乎永遠是 null。 */
  out.emaBullish = (out.ema8 !== null && out.ema21 !== null)
    ? out.ema8 > out.ema21 : null;
  out.aboveSma200 = (out.sma200 !== null) ? close > out.sma200 : null;

  /* ---- 斐波那契（雙週期）---- */
  const fibWindows = [
    { bars: C.fibLongBars, tag: 'y1' },
    { bars: C.fibShortBars, tag: 'm6' },
  ];
  const fibs = [];
  for (const w of fibWindows) {
    if (bars.length < Math.min(w.bars, 60)) continue;
    const rng = ind.recentRange(highs, lows, w.bars);
    if (rng.high === null || rng.low === null || rng.high <= rng.low) continue;
    const f = ind.fibonacci(rng.high, rng.low);
    if (!f) continue;
    const l618 = f.levels.find((x) => x.ratio === 0.618);
    const l382 = f.levels.find((x) => x.ratio === 0.382);
    fibs.push({
      window: w.tag,
      bars: Math.min(w.bars, bars.length),
      high: fix(f.high, 2),
      low: fix(f.low, 2),
      fib618: fix(l618 ? l618.price : null, 2),
      fib382: fix(l382 ? l382.price : null, 2),
      distTo618Pct: l618 ? fix(pctBetween(close, l618.price), 2) : null,
      near618: l618 ? (pctBetween(close, l618.price) <= C.fibTolerancePct) : null,
    });
  }
  out.fib = fibs;

  /* 任一波段命中即為命中。null 不參與「或」運算——
     若兩個週期都算不出來，nearFib618 必須是 null 而不是 false。 */
  const fibVals = fibs.map((f) => f.near618).filter((v) => v !== null);
  out.nearFib618 = fibVals.length ? fibVals.some(Boolean) : null;

  /* ---- 心理整數關卡 ---- */
  const step = num(C.step);
  if (step !== null && step > 0) {
    const nearest = Math.round(close / step) * step;
    const dist = pctBetween(close, nearest);
    out.round = {
      step: fix(step, 2),
      nearest: fix(nearest, 2),
      distPct: fix(dist, 2),
      /* 距離 0 時 dist 為 0，0 <= 0.5 成立 → 命中，正確 */
      near: dist !== null ? dist <= C.roundTolerancePct : null,
    };
    out.nearRound = out.round.near;
  } else {
    out.note = '缺少 step 參數，無法計算心理整數關卡';
    out.nearRound = null;
  }

  out.ok = true;
  return out;
}

/* ============================================================
   六、K 線引擎診斷（方向二）
   ============================================================ */

/**
 * 把指數序列餵進現有引擎，取得轉折診斷。
 *
 * ── 這一段為什麼「什麼都不改」────────────────────────────
 * signal-bundle.build() 的判定鏈（R1 見頂優先、staleBars 過濾、
 * freshBars 分級）是經過回測校準的。這裡若自己重寫一遍判斷，
 * 兩邊遲早會漂移——然後使用者會發現「指數卡片說見頂、
 * 個股頁說沒見頂」，而兩個都是我們算的。
 *
 * 所以這裡只做三件事：餵資料、讀欄位、轉成診斷輸出。
 * 任何判定邏輯都留在 signal-bundle 裡。
 *
 * @param {Array} candles
 * @param {object} opts { atr }
 * @returns {object}
 */
function computeEngine(candles, opts) {
  const o = opts || {};
  const bars = Array.isArray(candles) ? candles : [];

  const out = {
    ok: false,
    bundle: null,
    vwap: null,
    vp: null,
    note: '',
    /* 診斷輸出（規格 §2）：方向 / 強度 / 關鍵價位 / 時間視窗 */
    direction: null,
    strength: null,
    keyLevels: null,
    timeWindow: null,
  };

  if (bars.length < 30) {
    out.note = `K 線不足（${bars.length} 根，指數診斷至少需要 30 根）`;
    return out;
  }

  /* ---- ① 訊號融合 ---- */
  let bundle = null;
  try {
    const SB = require('./signal-bundle');
    /* 用陣列形式呼叫（與 server.js 的兩處呼叫端一致）。
       build() 兩種形式都認得，但這裡刻意選陣列，
       因為這是「一份現成的序列」，不是「一個帶 bars 的選項包」。 */
    bundle = SB.build(bars, {});
  } catch (e) {
    out.note = '訊號融合失敗：' + (e && e.message ? e.message : String(e));
    return out;
  }
  out.bundle = bundle;

  if (!bundle || bundle.ok !== true) {
    /*
     * ok:false 不算「沒有訊號」，而是「我們不知道」。
     * 部分來源不可用時 bundle 仍可能有 observations，
     * 所以這裡不直接 return——先看有沒有東西可讀，再決定。
     */
    if (!bundle || !bundle.observations || !bundle.observations.length) {
      out.note = (bundle && bundle.note) || '訊號融合沒有產出觀察項';
      return out;
    }
  }

  /* ---- ② 進階籌碼 ---- */
  let adv = null;
  try { adv = require('./advtools'); } catch (e) { adv = null; }

  if (adv && typeof adv.buildAnchoredVWAP === 'function') {
    try {
      /* atr 沒有現成值就讓 advtools 自己處理（它接受 null） */
      out.vwap = adv.buildAnchoredVWAP(bars, { atr: num(o.atr) });
    } catch (e) {
      out.vwap = { available: false, reason: 'AVWAP 計算失敗：' + (e.message || e) };
    }
  } else {
    out.vwap = { available: false, reason: 'advtools 未載入' };
  }

  if (adv && typeof adv.buildVolumeProfile === 'function') {
    try {
      out.vp = adv.buildVolumeProfile(bars, { lookback: 120 });
    } catch (e) {
      out.vp = { available: false, reason: 'VRVP 計算失敗：' + (e.message || e) };
    }
  } else {
    out.vp = { available: false, reason: 'advtools 未載入' };
  }

  /* ---- ③ 轉成診斷輸出 ---- */

  /*
   * 方向：直接採用 bundle.bias，不自己加判斷。
   * bias 的四種值（bullish / bearish / neutral / conflict）語意已定義清楚，
   * 這裡若再映射一次只會多一個漂移點。
   */
  out.direction = {
    bias: bundle.bias || 'neutral',
    risk: bundle.risk || 'none',
    confidence: bundle.confidence || 'low',
    reasons: Array.isArray(bundle.reasons) ? bundle.reasons.slice(0, 3) : [],
  };

  /*
   * 強度：由「主要訊號」的可靠度與新鮮度組成，不是憑感覺給星等。
   *
   *   reliability 是回測精確率（peak）或先驗值（trough），
   *   已經有明確來源；fresh 是「5 根內」的二元判斷。
   *   兩者相乘得到 0–1 的強度，再乘上 immediacy 係數：
   *   'immediate' 表示還來得及（強度高一點，因為可操作性高），
   *   'late' 表示已經走了（強度打折，因為現在才動是追高或追空）。
   *
   * 為什麼不用「訊號數量」當強度：三個弱訊號不代表強度高，
   * 那只代表市場很吵。可靠度才是強度的合理代理。
   */
  const w = bundle.winner;
  let strengthScore = null;
  let strengthLabel = '無明確訊號';
  if (w) {
    const rel = num(w.reliability);
    const imm = w.immediacy === 'immediate' ? 1 : 0.75;
    if (rel !== null) {
      strengthScore = Math.round(rel * imm * 100) / 100;
    }
    strengthLabel = w.fresh
      ? (w.immediacy === 'immediate' ? '新鮮且可操作' : '新鮮但已走過')
      : '已過保鮮期但仍在有效期內';
  }
  out.strength = {
    score: strengthScore,          // 0–1，null 表示無法量化
    label: strengthLabel,
    winner: w ? {
      kind: w.kind || null,
      label: w.label || null,
      date: w.date || null,
      age: num(w.age),
      fresh: w.fresh === true,
      immediacy: w.immediacy || null,
      reliability: num(w.reliability),
      /* 見頂帶峰值與回撤、見底帶谷值與反彈，兩者欄位名不同——
         這裡原樣搬運不重命名，避免下游多一層對照表 */
      stage: w.stage || null,
      peakDate: w.peakDate || null,
      peakPrice: num(w.peakPrice),
      drawdownFromPeak: num(w.drawdownFromPeak),
      troughDate: w.troughDate || null,
      troughPrice: num(w.troughPrice),
      reboundFromTrough: num(w.reboundFromTrough),
    } : null,
    /* 衝突：指數同時出現多空訊號時，必須讓使用者看到，不能只給一個總結論 */
    conflicts: Array.isArray(bundle.conflicts)
      ? bundle.conflicts.map((c) => ({
        id: c.id, severity: c.severity,
        resolution: c.resolution, why: c.why,
      }))
      : [],
    observations: Array.isArray(bundle.observations)
      ? bundle.observations.map((x) => ({
        kind: x.kind, label: x.label, date: x.date,
        age: x.age, fresh: x.fresh,
      }))
      : [],
  };

  /*
   * 關鍵價位：把三個來源的數字收在一個物件裡，並標明每個的語意。
   *
   * 這些數字的「方向性」完全不同，混在一起會誤導：
   *   · poc / vah / val  → 支撐壓力（價格在此反覆成交）
   *   · avwap            → 套牢解套線（現價在上 = 多數持倉獲利）
   *   · fib618           → 回檔位（趨勢中的可能轉折）
   *   · nearestRound     → 心理關卡（掛單密集）
   * 所以每個都帶 `role` 與 `distPct`，讓呼叫端不必自己猜。
   */
  const close = lastClose(bars);
  const levels = [];
  const vp = out.vp && out.vp.available ? out.vp : null;
  if (vp) {
    levels.push({ role: 'poc', label: 'POC 最大成交量', price: num(vp.poc), distPct: num(vp.distToPOCPct) });
    levels.push({ role: 'vah', label: '價值區上緣', price: num(vp.vah), distPct: num(vp.distToVAHPct) });
    levels.push({ role: 'val', label: '價值區下緣', price: num(vp.val), distPct: num(vp.distToVALPct) });
  }
  /*
   * 為什麼 vp 不可用時要塞一個帶 reason 的物件而不是 null：
   *
   * ^SOX 這類「純指數」在資料源沒有成交欄位（成交量恆 0 或缺失），
   * buildVolumeProfile 會回 available:false。此時前端若收到裸 null，
   * 只能顯示空白——使用者會以為「這檔指數很乾淨、沒有套牢區」，
   * 事實是「我們根本沒在量它」。
   *
   * 這與交易量維度無關，是資料本質差異（指數 vs 期貨 vs ETF），
   * 不是錯誤，所以必須能區分「沒有值」與「值為空」。
   */
  const vw = out.vwap && out.vwap.available ? out.vwap : null;
  if (vw && vw.primary) {
    levels.push({
      role: 'avwap',
      label: '錨定均價（' + (vw.primary.anchor ? vw.primary.anchor.type : '') + '）',
      price: num(vw.primary.vwap),
      distPct: num(vw.primary.distPct),
      above: vw.primary.aboveVWAP === true,
    });
  }

  out.keyLevels = {
    close: fix(close, 2),
    levels,
    /* 只用結構化的三大塊，不把 fib / round 混進來——
       那些屬於 computeClassic，呼叫端要合併時自己合併，
       這樣「哪個數字從哪來」永遠可追溯。 */
    vp: vp ? {
      available: true,
      poc: num(vp.poc), vah: num(vp.vah), val: num(vp.val),
      posInVA: vp.posInVA,
      pocTouches: num(vp.pocTouches),
      volRatio: num(vp.volRatio),
      facts: vp.facts || null,
    } : {
      available: false,
      poc: null, vah: null, val: null, posInVA: null,
      reason: (out.vp && out.vp.reason) || '此標的無有效成交量資料',
    },
    avwap: vw ? {
      available: true,
      aboveCount: num(vw.aboveCount),
      count: num(vw.count),
      primary: vw.primary ? {
        price: num(vw.primary.vwap),
        distPct: num(vw.primary.distPct),
        above: vw.primary.aboveVWAP === true,
        holding: vw.primary.holding === true,
        near: vw.primary.nearVWAP === true,
      } : null,
    } : { available: false, reason: (out.vwap && out.vwap.reason) || '無錨點' },
  };

  /*
   * 時間視窗：訊號「還能有效多久」。
   *
   * staleBars（20 根）之後 signal-bundle 就不再計入這個訊號，
   * 所以 remainingBars 是一個真實的、有程式依據的數字，
   * 不是行銷文案。使用者可以據此決定「要不要現在處理」。
   */
  const C = bundle.cfg || {};
  const staleBars = num(C.staleBars);
  const freshBars = num(C.freshBars);
  const wAge = w ? num(w.age) : null;
  const remaining = (staleBars !== null && wAge !== null)
    ? Math.max(0, staleBars - wAge) : null;

  out.timeWindow = {
    staleBars,
    freshBars,
    winnerAge: wAge,
    remainingBars: remaining,
    fresh: w ? w.fresh === true : null,
    /* 幣別無關的說明句，讓前端不必自己組 */
    note: (remaining === null)
      ? '目前沒有可計時的有效訊號'
      : (remaining <= 0
        ? '訊號已過有效期，只剩歷史參考價值'
        : `訊號在 ${remaining} 根 K 線內仍有效（約 ${Math.max(1, Math.round(remaining / 5))} 週）`),
  };

  out.ok = true;
  return out;
}

/* ============================================================
   七、單一資產完整分析
   ============================================================ */

/**
 * 對單一資產同時跑「經典共振指標」與「K 線引擎」。
 *
 * 這是兩個方向的**共用資料源**：回傳的物件同時包含
 * classic（方向一的輸入）與 engine（方向二的輸出）。
 *
 * @param {Array} candles 日線序列
 * @param {object} cfg 資產設定（來自 ASSETS，可含 step / minGap 覆寫）
 * @returns {object}
 */
function analyzeAsset(candles, cfg) {
  const C = Object.assign({}, IC_DEFAULTS, cfg || {});
  const bars = Array.isArray(candles) ? candles : [];

  const key = C.key || null;
  const isVix = key === 'VIX';

  const classic = computeClassic(bars, C);

  /*
   * VIX 不跑 K 線引擎。
   *
   * 理由不是「省時間」，而是語意：VIX 的 K 線型態（見頂/見底）
   * 對「恐慌退潮」這件事沒有增量資訊——VIX 上升本身就是恐慌，
   * 它的「見頂」在別的資產上是賣出訊號，在 VIX 上卻是買進環境。
   * 硬套會產生一個方向相反的解讀，比沒有更糟。
   */
  const engine = isVix
    ? { ok: false, skipped: true, note: 'VIX 為情緒濾網，不適用 K 線轉折診斷' }
    : computeEngine(bars, { atr: C.atr });

  const gap = detectUnfilledGap(bars, C.minGap);
  const ng = nearestGap(gap.all, classic.close);

  /*
   * 前收與漲跌幅。
   *
   * ── 為什麼要補這兩個欄位 ────────────────────────────────
   * 主頁「市場」分頁的共振表要顯示「現價 / 漲跌」，但這個回應裡
   * 原本只有 classic.close，沒有前收，於是前端只能拿到現價、
   * 漲跌永遠是「—」。（前端曾經去讀 effective.price，但 effective
   * 是取整設定，那邊根本不會有價格。）
   *
   * 用**同一份 bars** 算，不另外打一次行情請求：這條路徑的資料已經
   * 在手，再抓一次只會多一個會失敗的環節，還可能跟前一根 K 線
   * 不同步（盤中抓兩次，前收卻變了）。
   *
   * 只有一根 K 線、或前收為 0（除零）時回 null —— 前端據此印「—」。
   * 回 0 會變成「今天平盤」，那是一個憑空的結論。
   */
  const lastClose = bars.length ? num(bars[bars.length - 1].c) : null;
  const prevClose = bars.length > 1 ? num(bars[bars.length - 2].c) : null;
  let changePct = null;
  if (lastClose !== null && prevClose !== null && prevClose !== 0) {
    changePct = +(((lastClose - prevClose) / prevClose) * 100).toFixed(2);
  }

  return {
    key,
    label: C.label || key,
    labelZh: C.labelZh || C.label || key,
    symbol: C.symbol || null,
    usedSymbol: C.usedSymbol || null,
    isFallback: C.isFallback === true,
    fallbackRatio: C.isFallback === true ? num(C.fallbackRatio) : null,
    /* step / minGap 是**實際生效**的值（備援時已換算），
       原始期貨值留在 requested 裡，方便除錯時對照 */
    effective: {
      step: fix(C.step, 2),
      minGap: fix(C.minGap, 2),
      requestedStep: fix(C.requestedStep, 2),
      requestedMinGap: fix(C.requestedMinGap, 2),
    },
    bars: bars.length,
    asOf: bars.length ? isoDate(bars[bars.length - 1].t) : null,
    /* 前收 / 漲跌幅：主頁共振表的「現價・漲跌」用。
       缺值為 null（不是 0），前端要誠實印「—」。 */
    prevClose: fix(prevClose, 2),
    changePct,
    classic,
    engine,
    gap: {
      found: gap.found,
      latest: gap.gap,
      nearest: ng,
      all: gap.all,
      count: gap.all.length,
    },
    ok: classic.ok,
    note: classic.note || '',
  };
}

/* ============================================================
   八、共振評分（0–11）
   ============================================================ */

/**
 * 依規格 §3 計分。
 *
 * ── 為什麼 null 不當 false ──────────────────────────────────
 * 若 `aboveSma200` 是 null（資料不足算不出 SMA200），
 * 當成 false 會讓這檔指數白扣 2 分，而使用者看到低分會以為
 * 「指數很弱」——事實是「我們沒算出來」。
 * 所以 null 的項目**不計分也不扣分**，並在 breakdown 明確標成
 * `null`，maxScore 也相應下調（`maxScore` 只算「實際可評」的權重）。
 *
 * 這讓「8/11」與「8/8」在畫面上是不同意思：前者是「11 分都評了，
 * 拿到 8」，後者是「只評得出 8 分的項目，全拿」。
 * 把兩者都寫成 8/11 會掩蓋資料缺口。
 *
 * @param {object} asset analyzeAsset 的回傳
 * @param {{vixCooling:boolean|null}} opts
 * @returns {object}
 */
function scoreAsset(asset, opts) {
  const C = IC_DEFAULTS;
  const o = opts || {};
  const a = asset || {};
  const cl = a.classic || {};
  const eng = a.engine || {};

  const isVix = a.key === 'VIX';
  const vixCooling = o.vixCooling;

  const items = [];
  let score = 0;
  let maxScore = 0;

  function add(id, label, weight, hit, detail) {
    /*
     * null 的項目：不計分、不加權重上限，但要留一筆在 items 裡，
     * 否則前端會顯示「8/8 滿分」而看不出「有一項缺席」。
     */
    if (hit === null || hit === undefined) {
      items.push({ id, label, weight, hit: null, got: 0, detail: detail || '此項無法判定' });
      return;
    }
    maxScore += weight;
    if (hit) score += weight;
    items.push({ id, label, weight, hit: hit === true, got: hit === true ? weight : 0, detail: detail || '' });
  }

  /* VIX 濾網：只對四大股指生效，VIX 自己不評這一項 */
  if (!isVix) {
    add('vixCooling', 'VIX 恐慌退潮', C.wVixCooling, vixCooling === null ? null : vixCooling === true,
      vixCooling === null ? 'VIX 資料不可用' : (vixCooling ? 'VIX 跌破 EMA8，恐慌退潮' : 'VIX 站上 EMA8，情緒未退'));
  }
  add('nearFib618', '貼近 0.618 回檔位', C.wNearFib, cl.nearFib618,
    cl.nearFib618 === true ? '現價在任一週期 0.618 的 ±1.5% 內' : '');
  add('aboveSma200', '站上 SMA200', C.wAboveSma200, cl.aboveSma200,
    cl.aboveSma200 === true ? '長期趨勢仍在多頭一側' : '');
  add('emaBullish', 'EMA8 > EMA21', C.wEmaBullish, cl.emaBullish,
    cl.emaBullish === true ? '短期動能向上' : '');
  add('nearRound', '貼近心理整數關卡', C.wNearRound, cl.nearRound,
    cl.nearRound === true && cl.round
      ? `距 ${cl.round.nearest} 僅 ${cl.round.distPct}%` : '');

  /* ---- 引擎修正項 ---- */

  /*
   * 見頂扣分：這是「方向一有權否決方向二」的具體落點。
   * 一個剛確認見頂的指數，就算它站在 0.618 上、站上 SMA200、
   * EMA 多頭排列，也不該給高分——那正是「強勢股崩盤前」的樣子。
   *
   * 扣 2 分的量級是刻意的：不足以把 10 分打成 4 分（那會讓
   * 所有回檔中的指數一律被掃掉），但足以讓 9 分掉到 7 分，
   * 在「>= 8 才算強力順風」的門檻上剛好失去資格。
   */
  const risk = eng.direction ? eng.direction.risk : null;
  if (risk === 'high') {
    score += C.penaltyRiskHigh;
    items.push({
      id: 'engineRiskHigh', label: '指數見頂警示', weight: 0,
      hit: true, got: C.penaltyRiskHigh,
      detail: '訊號層判定風險為「高」' + (eng.strength && eng.strength.winner
        ? '（' + eng.strength.winner.label + '）' : '') + '——見頂型態已成立',
      flag: '⚠️ 指數見頂警示',
    });
  }

  /* 新鮮見底加分：對稱於見頂，但只加 1 分。
     見底的可靠度目前是未經回測的先驗值（見 signal-bundle 的
     troughStagePrior 說明），用它加太多分等於用弱證據推強結論。 */
  const w = eng.strength ? eng.strength.winner : null;
  if (w && w.kind === 'trough' && w.fresh === true) {
    score += C.bonusFreshTrough;
    items.push({
      id: 'engineFreshTrough', label: '指數新鮮見底', weight: 0,
      hit: true, got: C.bonusFreshTrough,
      detail: '剛出現新鮮見底修復（' + (w.label || '') + '）',
      flag: '🟢 指數見底修復',
    });
  }

  /* 上下界：下限 0、上限 = 這個資產結構上能拿的最高分。
     VIX 沒有 vixCooling 項，上限就是 8 而不是 11。
     若不夾住，VIX 永遠顯示 x/11，看起來像「VIX 只有 8 分很弱」，
     而事實是它根本沒有那 3 分可拿。 */
  const structuralMax = isVix ? C.wNearFib + C.wAboveSma200 + C.wEmaBullish + C.wNearRound : 11;
  score = Math.max(0, Math.min(score, structuralMax));

  const flags = items.filter((x) => x.flag).map((x) => x.flag);

  /*
   * 等級必須被「見頂」壓制，不能只看分數。
   *
   * 一個剛確認見頂的指數，就算站在 0.618 上、站上 SMA200、EMA 多頭排列，
   * 扣完 2 分後仍可能是 9 分——而 9 分的門檻是「極強共振」。
   * 於是卡片上會同時出現「極強共振」與「⚠️ 指數見頂警示」。
   * 那不只是文案突兀：使用者讀到的會是「很強」，而我們想說的是「很危險」。
   *
   * 分數保持誠實（它反映的是結構條件的滿足程度），
   * 但等級是給人看的一句話，必須反映最終判斷。
   * 所以見頂時等級一律壓到「中性」，並在 scoreNote 說明壓制原因——
   * 讓「9 分卻只算中性」這件事本身可被追溯，而不是看起來像算錯。
   */
  let grade = score >= 9 ? '極強共振' : score >= 7 ? '強共振' : score >= C.filterWeakScore ? '中性' : '共振不足';
  let gradeCapped = '';

  if (risk === 'high' && (grade === '極強共振' || grade === '強共振')) {
    gradeCapped = `分數 ${score}/${structuralMax} 原本對應「${grade}」，因見頂警示壓制為「中性」`;
    grade = '中性';
  }

  /*
   * 可評權重太少時，等級必須是「資料不足」，不能是「共振不足」。
   *
   * 這是同一個病的最後一個出口：若 11 分裡只有 vixCooling（3 分）評得出來，
   * 而它剛好命中，分數是 3/11 → 落在「共振不足」。
   * 使用者讀到會以為「這檔指數很弱」，事實是「我們只量了 3 分的東西」。
   * 門檻取結構上限的一半：評不到一半，就沒有資格下「強／弱」的結論。
   *
   * 這道守衛放在見頂壓制之後，因為見頂是「已確認的危險」，
   * 優先於「資料不夠」——寧可報危險，不要報未知。
   */
  if (risk !== 'high' && maxScore < structuralMax * 0.5) {
    gradeCapped = gradeCapped || `只有 ${maxScore}/${structuralMax} 分的項目評得出來，不下強弱結論`;
    grade = '資料不足';
  }

  return {
    score,
    maxScore: structuralMax,
    evaluatedMax: maxScore,   // 實際可評的權重合計（可能小於 structuralMax）
    items,
    flags,
    /* 標籤：讓前端不必自己 if-else 一串 */
    grade,
    /* 壓制說明與資料不足說明可能同時成立，兩者都要能顯示 */
    scoreNote: [gradeCapped, maxScore < structuralMax
      ? `有 ${structuralMax - maxScore} 分的項目因資料不足未評，實際評分基準為 ${maxScore} 分`
      : ''].filter(Boolean).join('；'),
  };
}

/* ============================================================
   九、快照組裝
   ============================================================ */

/**
 * 把五個資產的分析結果組成一份快照。
 *
 * 這份快照就是兩個方向共用的「同一份資料」：
 *   · 方向二（轉折診斷）＝ 直接讀 snapshot.assets[*].engine
 *   · 方向一（大盤濾網）＝ applyFilter(stockSignal, snapshot)
 *
 * @param {object} assets { VIX: asset, ES: asset, ... }
 * @param {object} meta 取數資訊
 * @returns {object}
 */
function buildSnapshot(assets, meta) {
  const A = assets || {};
  const m = meta || {};

  /*
   * VIX 退潮的判定。
   *
   * 規格寫 `vixCooling = !results.VIX.emaBullish`。
   * 這個式子的語意是「VIX 的 EMA8 沒有高於 EMA21」→ 恐慌動能轉弱 → 退潮。
   * 注意 emaBullish 可能是 null（資料不足），此時取反會得到 true——
   * 那會把「不知道」讀成「確定退潮」，是最危險的誤判方向。
   * 所以顯式判 null，讓它保持 null。
   */
  const vixAsset = A.VIX;
  const vixEmaBull = vixAsset && vixAsset.classic ? vixAsset.classic.emaBullish : null;
  const vixCooling = (vixEmaBull === null || vixEmaBull === undefined)
    ? null : (vixEmaBull === false);

  /* 逐資產評分 */
  const scored = {};
  for (const k of ASSET_KEYS) {
    const a = A[k];
    if (!a) { scored[k] = null; continue; }
    scored[k] = scoreAsset(a, { vixCooling });
  }

  /* 平均共振分：只算四大股指，且只算「有效」的。
     若某檔取不到資料，它的 score 不該以 0 進入平均——
     那會讓「取數失敗一檔」變成「大盤轉弱」。 */
  const valid = INDEX_KEYS
    .map((k) => (A[k] && A[k].ok ? scored[k] : null))
    .filter((s) => s !== null);

  const avg = valid.length
    ? Math.round((valid.reduce((acc, s) => acc + s.score, 0) / valid.length) * 10) / 10
    : null;

  /* 上方缺口阻力清單：跨資產彙總，只留 1.5% 內的（有預警意義的） */
  const gapAlerts = [];
  for (const k of ASSET_KEYS) {
    const a = A[k];
    if (!a || !a.gap) continue;
    const ng = a.gap.nearest;
    if (!ng) continue;
    const d = num(ng.distancePct);
    if (d === null) continue;
    gapAlerts.push({
      key: k,
      label: a.labelZh || k,
      bottom: ng.bottom,
      top: ng.top,
      distancePct: d,
      date: ng.date,
      size: ng.size,
      /* 1.5% 內才亮燈；負數代表缺口已在現價下方（壓力已過） */
      alert: d >= 0 && d <= IC_DEFAULTS.gapApproachPct,
      insideGap: ng.insideGap === true,
    });
  }
  gapAlerts.sort((x, y) => x.distancePct - y.distancePct);

  const missing = ASSET_KEYS.filter((k) => !A[k] || !A[k].ok);
  const usingFallback = ASSET_KEYS.filter((k) => A[k] && A[k].isFallback);

  return {
    ok: valid.length > 0,
    vixCooling,
    avgConfluenceScore: avg,
    /* 有幾檔參與平均（讓使用者知道平均是幾檔算的） */
    scoredCount: valid.length,
    assets: A,
    scores: scored,
    gapAlerts,
    gapAlertCount: gapAlerts.filter((g) => g.alert).length,
    missing,
    usingFallback,
    generatedAt: m.generatedAt || new Date().toISOString(),
    elapsedMs: num(m.elapsedMs),
    sources: m.sources || null,
    /* 一句話總結，讓前端不必自己組 */
    summary: (avg === null)
      ? `四大股指都取不到資料，無法計算共振（缺 ${missing.join('、')}）`
      : `四大股指平均共振 ${avg}/11`
        + (usingFallback.length ? `（${usingFallback.join('、')} 使用備援代碼）` : '')
        + (gapAlerts.some((g) => g.alert) ? '；有指數逼近上方缺口阻力' : ''),
  };
}

/* ============================================================
   十、方向一：大盤濾網
   ============================================================ */

/**
 * 決定某檔股票該看哪個指數。
 *
 * ── 為什麼要分，而不是一律看 ES ────────────────────────────
 * 半導體股的日內相關性最高的是 SOX，不是標普。
 * 若一律用 ES，那些「SOX 崩了但 ES 還好」的日子裡，
 * 半導體股會被判成「大盤沒問題，可以買」——那正是最該縮手的時候。
 *
 * @param {{sector?:string, subIndustry?:string, subIndustryEn?:string}} stock
 * @returns {{primary:string, secondary:string|null, why:string}}
 */
function pickPrimaryIndex(stock) {
  const s = stock || {};
  const subEn = String(s.subIndustryEn || s.subIndustry || '').toLowerCase();
  const sector = String(s.sector || '').toLowerCase();

  /* 半導體：subKey 是 'semiconductors'，中文是「半導體晶片」。
     兩種寫法都認，因為上游可能給英文 GICS 原名或已翻好的中文標籤。 */
  const isSemi = /semiconductor/.test(subEn)
    || s.subIndustryKey === 'semiconductors'
    || /半導體/.test(String(s.subIndustry || ''))
    || /半導體/.test(String(s.subIndustryZh || ''));

  if (isSemi) {
    return { primary: 'SOX', secondary: 'NQ', why: '半導體子產業，主導指數為 SOX，次要為 NQ' };
  }

  /*
   * 科技與通訊服務：NQ 的權重集中度遠高於 ES。
   *
   * 三種寫法都要認，因為 sector 的來源不只一個：
   *   · GICS 全名  'Information Technology'（screener 內部用這個）
   *   · ETF 代碼    'XLK'（sector-flow / treemap 用這個）
   *   · 簡寫        'Technology'（Yahoo 的 sector 欄位就是這樣回的）
   * 只認第一種的話，Yahoo 來源的股票會全部落到 ES，
   * 而科技股跟著 NQ 走的相關性會被白白丟掉——這是靜音失效。
   */
  if (/information technology|communication services/.test(sector)
    || sector === 'xlk' || sector === 'xlc'
    || /^technology$|^telecommunication/.test(sector)
    || /資訊科技|通訊服務|科技/.test(String(s.sectorLabel || ''))) {
    return { primary: 'NQ', secondary: 'ES', why: '科技／通訊類股，主導指數為 NQ' };
  }

  return { primary: 'ES', secondary: null, why: '一般類股，主導指數為 ES' };
}

/**
 * 方向一：用指數共振結果去約束個股訊號。
 *
 * ── 輸入契約（個股訊號）───────────────────────────────────
 *   {
 *     symbol:        string
 *     bias:          'bullish' | 'bearish' | 'neutral' | 'conflict'   // 來自 signal-bundle
 *     risk:          'high' | 'elevated' | 'none'                     // 來自 signal-bundle
 *     score:         number | null                                    // 技術面評分
 *     actionCode:    string | null    // 可選，來自 action-synthesis
 *     sector:        string | null    // GICS 英文原名
 *     subIndustry:   string | null
 *     subIndustryEn: string | null
 *   }
 *
 * ── 判定規則（刻意不對稱）─────────────────────────────────
 *   個股做多 vs 指數見頂  → **攔截**。這是唯一會擋人的情況。
 *       理由：漏掉一個頂的損失是已實現的，錯過一檔股票可以再等。
 *       這個不對稱性與 signal-bundle 的 R1 同源，不是這裡新發明的。
 *
 *   個股做多 vs 指數共振不足 → **降級**。不擋，但建議縮小部位。
 *       理由：共振不足代表「大盤沒幫你」，不是「大盤要害你」。
 *
 *   個股做空 vs 指數強多 → **降級**（不是攔截）。
 *       理由：逆勢做空確實危險，但放空的時機判斷本來就該由個股
 *       自己的訊號主導；指數只能提醒，不該代替個股做決定。
 *
 *   neutral / conflict → 一律 **通過**。沒有方向就沒有衝突可濾。
 *
 *   指數資料不足 → **unavailable**，且明確不是 pass。
 *       這是最重要的一條：把「不知道」報成「通過」，
 *       等於讓整個濾網在取數失敗時靜音失效，而使用者會以為
 *       「今天大盤沒問題」。寧可喧鬧，不要靜音。
 *
 * @param {object} stockSignal
 * @param {object} snapshot buildSnapshot 的結果
 * @param {object} [opts] { vixEmaBullish }
 * @returns {object}
 */
function applyFilter(stockSignal, snapshot, opts) {
  const s = stockSignal || {};
  const snap = snapshot || null;
  const C = IC_DEFAULTS;

  const bias = s.bias || 'neutral';
  const stockRisk = s.risk || 'none';

  const base = {
    ok: true,
    verdict: 'unavailable',
    label: '指數資料不足',
    tag: null,
    reasons: [],
    warnings: [],
    sizeMultiplier: 1,
    scoreDelta: 0,
    primaryIndex: null,
    index: null,
    secondary: null,
    bias: bias,
    stockRisk: stockRisk,
  };

  if (!snap || !snap.ok) {
    base.reasons.push('指數共振快照不可用（取數失敗或全部資產缺資料）');
    /* 明確標記「這不是通過」。呼叫端若把 unavailable 當 pass，
       必須是它自己的決定，而不是這裡偷偷放行。 */
    base.notPass = true;
    return base;
  }

  const pick = pickPrimaryIndex(s);
  const pk = pick.primary;
  const asset = snap.assets ? snap.assets[pk] : null;
  const sc = snap.scores ? snap.scores[pk] : null;

  /* 主導指數缺失時退回次要，再退回 ES。
     每一步都記錄，讓使用者知道實際是用哪一檔在判。 */
  let usedKey = pk;
  let usedAsset = asset;
  let usedScore = sc;
  const chain = [pk, pick.secondary, 'ES'].filter(Boolean);
  for (const cand of chain) {
    const a2 = snap.assets ? snap.assets[cand] : null;
    if (a2 && a2.ok) {
      usedKey = cand;
      usedAsset = a2;
      usedScore = snap.scores ? snap.scores[cand] : null;
      break;
    }
  }

  if (!usedAsset || !usedAsset.ok) {
    base.reasons.push(`主導指數 ${pk} 及其備援都取不到資料`);
    base.notPass = true;
    return base;
  }

  const eng = usedAsset.engine || {};
  const dir = eng.direction || {};
  const idxBias = dir.bias || 'neutral';
  const idxRisk = dir.risk || 'none';
  const idxScore = usedScore ? usedScore.score : null;
  const idxMax = usedScore ? usedScore.maxScore : null;

  base.primaryIndex = usedKey;
  base.index = {
    key: usedKey,
    label: usedAsset.labelZh || usedKey,
    score: idxScore,
    maxScore: idxMax,
    bias: idxBias,
    risk: idxRisk,
    vixCooling: snap.vixCooling,
    isFallback: usedAsset.isFallback === true,
    usedSymbol: usedAsset.usedSymbol,
    /* 主導與實際使用不同時要說明，否則使用者會以為 SOX 也一起看了 */
    substituted: usedKey !== pk ? `原定 ${pk}，改用 ${usedKey}` : null,
    why: pick.why,
  };
  if (pick.secondary) {
    const s2 = snap.assets ? snap.assets[pick.secondary] : null;
    base.secondary = (s2 && s2.ok) ? {
      key: pick.secondary,
      score: snap.scores[pick.secondary] ? snap.scores[pick.secondary].score : null,
      bias: (s2.engine && s2.engine.direction) ? s2.engine.direction.bias : null,
    } : null;
  }

  /* ==================== 判定 ==================== */

  const idxDesc = `${usedKey} ${idxScore == null ? '?' : idxScore}/${idxMax == null ? '?' : idxMax} 分`;

  if (bias === 'neutral' || bias === 'conflict') {
    base.verdict = 'pass';
    base.label = '無方向，不套用大盤濾網';
    base.reasons.push(`個股訊號為 ${bias}，沒有可被指數否決的方向`);
    base.reasons.push(`參考：${idxDesc}，偏向 ${idxBias}`);
    return base;
  }

  /* ---- 做多 ---- */
  if (bias === 'bullish') {
    /*
     * 攔截條件只有一個：指數剛確認見頂。
     * 這是最強的矛盾——個股說買、指數說見頂。
     */
    if (idxRisk === 'high') {
      base.verdict = 'block';
      base.label = '指數見頂，暫緩做多';
      base.sizeMultiplier = 0;
      base.reasons.push(`${usedKey} 訊號層判定風險為「高」`
        + (eng.strength && eng.strength.winner ? `（${eng.strength.winner.label}）` : '')
        + '——指數見頂型態已成立');
      base.reasons.push('個股多方訊號與指數見頂直接衝突，此處以指數為準');
      base.tag = `[${usedKey} 指數見頂]`;
      /* 反向提醒：若個股本身風險也高，要說明這不是「等回檔」而是「別碰」 */
      if (stockRisk === 'high') {
        base.warnings.push('個股本身也有見頂風險，兩者同向——這是疊加而非抵銷');
      }
      return base;
    }

    /* 共振不足 → 降級。門檻用 avg 還是單一指數？
       用單一（主導）指數，因為它才是這檔股票的相關性來源。
       avg 只用在「全體環境」的敘述上。 */
    if (idxScore !== null && idxScore < C.filterWeakScore) {
      base.verdict = 'downgrade';
      base.label = '指數共振不足，建議縮小部位';
      base.sizeMultiplier = C.downgradeSizeMult;
      base.reasons.push(`${usedKey} 共振僅 ${idxScore}/${idxMax} 分，低於 ${C.filterWeakScore} 分門檻`);
      base.warnings.push('個股訊號成立，但大盤沒有提供順風——不是不能做，是不該重倉');
      base.tag = `[${usedKey} 共振不足]`;
      return base;
    }

    if (idxBias === 'bearish') {
      base.verdict = 'downgrade';
      base.label = '指數偏空，建議縮小部位';
      base.sizeMultiplier = C.downgradeSizeMult;
      base.reasons.push(`${usedKey} 偏向 ${idxBias}（風險 ${idxRisk}），與個股多方不同向`);
      base.tag = `[${usedKey} 偏空]`;
      return base;
    }

    /* 半導體順風標籤（規格 §2.2） */
    const soxScore = snap.scores && snap.scores.SOX ? snap.scores.SOX.score : null;
    const soxAsset = snap.assets ? snap.assets.SOX : null;
    const soxRisk = (soxAsset && soxAsset.engine && soxAsset.engine.direction)
      ? soxAsset.engine.direction.risk : null;
    if (pick.primary === 'SOX' && soxScore !== null
      && soxScore >= 7 && soxRisk !== 'high') {
      base.tag = '[SOX 費半共振順風]';
      base.reasons.push(`SOX 共振 ${soxScore}/${snap.scores.SOX.maxScore} 分且無見頂訊號，半導體順風`);
    }

    base.verdict = 'pass';
    base.label = '大盤順風，通過';
    base.reasons.push(`${idxDesc}，偏向 ${idxBias}，與個股多方同向`);
    if (snap.vixCooling === true) base.reasons.push('VIX 已跌破 EMA8，恐慌退潮');
    return base;
  }

  /* ---- 做空 ---- */
  if (idxBias === 'bullish' && idxRisk === 'none'
    && idxScore !== null && idxScore >= C.filterStrongScore) {
    base.verdict = 'downgrade';
    base.label = '指數強多，做空風險偏高';
    base.sizeMultiplier = C.downgradeSizeMult;
    base.reasons.push(`${idxDesc} 且無風險訊號，逆勢做空的環境不利`);
    base.warnings.push('指數只提醒、不代替個股決定——若個股訊號明確，仍可執行但應縮小部位');
    base.tag = `[${usedKey} 強多逆風]`;
    return base;
  }

  base.verdict = 'pass';
  base.label = '大盤未阻擋空方';
  base.reasons.push(`${idxDesc}，偏向 ${idxBias}，未構成空方阻力`);
  return base;
}

/* ============================================================
   十一、溫度計因子（供 market-thermometer 使用）
   ============================================================ */

/**
 * 把共振快照轉成 market-thermometer 認得的因子物件。
 *
 * ── 為什麼用「轉成因子」而不是直接改 thermometer ──────────────
 * thermometer 的 compose(factors) 本來就接受任意因子陣列，
 * 它只讀 state / vote / label / detail 四個欄位。
 * 所以這裡回傳一個同構物件，呼叫端把它塞進 factors 即可，
 * **thermometer 一行都不用改**。
 *
 * 這比在 thermometer 裡 require('index-confluence') 好得多：
 *   · 沒有循環依賴風險（index-confluence 不 require thermometer）
 *   · thermometer 的單元測試完全不受影響（沒有注入就沒有新因子）
 *   · 「要不要採用這個因子」變成呼叫端的決定，可開可關
 *
 * ── 規則（規格 §2.2）──────────────────────────────────────
 *   四大股指平均共振分 < 4 且 VIX 站上 EMA8 → 投 1 票逆風。
 *   兩個條件都要成立：只有共振低但 VIX 已退潮，說明是「輪動」不是「風險」；
 *   只有 VIX 高但共振仍強，說明是「避險成本上升」但趨勢還在。
 *
 * @param {object} snapshot
 * @returns {object} 因子物件（state 一律有值，unavailable 時 vote=0）
 */
function asThermometerFactor(snapshot) {
  const snap = snapshot;
  const C = IC_DEFAULTS;

  const factor = {
    key: 'confluence',
    label: '指數共振',
    state: 'unavailable',
    vote: 0,
    value: null,
    detail: '指數共振資料不可用',
    thresholds: { weakScore: C.filterWeakScore },
  };

  if (!snap || !snap.ok) return factor;

  const avg = num(snap.avgConfluenceScore);
  factor.value = avg;
  if (avg === null) return factor;

  /* snap.vixCooling === false 代表 VIX 的 EMA8 高於 EMA21（恐慌動能向上）。
     null 代表算不出來——此時**不投票**，而不是投逆風。
     把「不知道」投成逆風，等於一次取數失敗就讓使用者砍倉，
     這與 thermometer 自己的 compose() 對 available<2 的處理原則是同一個。 */
  const vixUp = snap.vixCooling === false;

  if (avg < C.filterWeakScore && vixUp) {
    factor.state = 'headwind';
    factor.vote = 1;
    factor.detail = `四大股指平均共振僅 ${avg}/11，且 VIX 站上 EMA8`;
  } else if (avg >= 8 && snap.vixCooling === true) {
    factor.state = 'tailwind';
    factor.vote = 0;
    factor.detail = `四大股指平均共振 ${avg}/11，且 VIX 退潮`;
  } else {
    factor.state = 'neutral';
    factor.vote = 0;
    factor.detail = `四大股指平均共振 ${avg}/11`
      + (snap.vixCooling === null ? '（VIX 資料不足，未計入）' : (vixUp ? '，VIX 未退潮' : ''));
  }
  return factor;
}

/* ============================================================
   十二、取數 + 快取
   ============================================================ */

/** 記憶體快取：與 market-thermometer 同一個模式（10 分鐘） */
let cache = null;             // { data, at }
let inflight = null;          // Promise，避免併發重複抓

function cacheAgeMs() {
  return cache ? Date.now() - cache.at : null;
}

/** 測試用：清掉快取 */
function clearCache() {
  cache = null;
  inflight = null;
  indexFeed.clearCache();
}

/**
 * 抓單一資產，主源失敗時自動換備援並換算 step / minGap。
 *
 * @param {object} cfg ASSETS 的某一項
 * @param {object} deps { datasource, range, interval }
 * @returns {Promise<object>} analyzeAsset 的結果（永不拋錯）
 */
async function fetchOne(cfg, deps) {
  const ds = deps.datasource;
  const range = deps.range || IC_DEFAULTS.range;
  const interval = deps.interval || IC_DEFAULTS.interval;

  const attempt = async (symbol) => {
    const res = await indexFeed.fetchIndexBars(ds, symbol, range, interval, { refresh: Boolean(deps.refresh) });
    const candles = (res && res.candles) || [];
    if (!candles.length) {
      const e = new Error('查無資料');
      e.notFound = true;
      throw e;
    }
    return { candles, res };
  };

  const baseCfg = {
    key: cfg.key, label: cfg.label, labelZh: cfg.labelZh,
    requestedStep: cfg.step, requestedMinGap: cfg.minGap,
  };

  /* ---- 主源 ---- */
  let primaryErr = null;
  try {
    const { candles } = await attempt(cfg.primary);
    return analyzeAsset(candles, Object.assign({}, baseCfg, {
      symbol: cfg.primary, usedSymbol: cfg.primary, isFallback: false,
      step: cfg.step, minGap: cfg.minGap,
    }));
  } catch (e) {
    primaryErr = e;
  }

  /* ---- 備援 ---- */
  if (cfg.fallback) {
    try {
      const { candles } = await attempt(cfg.fallback);
      const ratio = num(cfg.fallbackRatio) || 1;

      /*
       * 關鍵：把期貨尺度的 step / minGap 換算成 ETF 尺度。
       *
       * effStep   = step   / ratio
       * effMinGap = minGap / ratio
       *
       * 實測（2026-12）：SPY ratio 10.043 → effStep 9.96、effMinGap 1.49。
       * 換算後 nearRound 距離 0.40%，與期貨基準 0.40% 逐位吻合。
       * 若不換算，SPY 的 nearRound 距離是 5.38%（永遠不命中），
       * 缺口偵測是 0 個（整段功能靜音）。
       */
      const effStep = cfg.step / ratio;
      const effMinGap = cfg.minGap / ratio;

      return analyzeAsset(candles, Object.assign({}, baseCfg, {
        symbol: cfg.primary,
        usedSymbol: cfg.fallback,
        isFallback: true,
        fallbackRatio: ratio,
        step: effStep,
        minGap: effMinGap,
        fallbackNote: `主源 ${cfg.primary} 不可用（${primaryErr && primaryErr.message ? primaryErr.message : '未知'}），`
          + `改用 ${cfg.fallback}，step ${cfg.step} → ${effStep.toFixed(2)}、`
          + `minGap ${cfg.minGap} → ${effMinGap.toFixed(2)}（依 ratio ${ratio} 換算）`,
      }));
    } catch (e2) {
      /* 兩個都失敗：回一個明確失敗的 asset，而不是 null。
         null 會讓下游每個地方都要判空；有結構的失敗物件
         可以帶原因，前端能顯示「VIX 取不到：上游 404」。 */
      return {
        key: cfg.key, label: cfg.label, labelZh: cfg.labelZh,
        symbol: cfg.primary, usedSymbol: null, isFallback: false,
        ok: false,
        bars: 0, asOf: null,
        classic: { ok: false, note: '取數失敗' },
        engine: { ok: false, note: '取數失敗' },
        gap: { found: false, latest: null, nearest: null, all: [], count: 0 },
        effective: { step: fix(cfg.step, 2), minGap: fix(cfg.minGap, 2) },
        note: `主源 ${cfg.primary} 與備援 ${cfg.fallback} 都取不到資料`
          + `（主源：${primaryErr && primaryErr.message ? primaryErr.message : '未知'}；`
          + `備援：${e2 && e2.message ? e2.message : '未知'}）`,
        error: true,
      };
    }
  }

  return {
    key: cfg.key, label: cfg.label, labelZh: cfg.labelZh,
    symbol: cfg.primary, usedSymbol: null, isFallback: false,
    ok: false, bars: 0, asOf: null,
    classic: { ok: false, note: '取數失敗' },
    engine: { ok: false, note: '取數失敗' },
    gap: { found: false, latest: null, nearest: null, all: [], count: 0 },
    effective: { step: fix(cfg.step, 2), minGap: fix(cfg.minGap, 2) },
    note: `主源 ${cfg.primary} 取不到資料，且未設定備援`,
    error: true,
  };
}

/**
 * 抓取五大資產並組出共振快照（含 10 分鐘快取）。
 *
 * @param {{datasource:object, refresh?:boolean, range?:string, assets?:object}} deps
 * @returns {Promise<object>} buildSnapshot 的結果（永不拋錯）
 */
async function readIndexConfluence(deps) {
  const d = deps || {};
  const ds = d.datasource;

  /* 沒有 datasource：直接回一份明確失敗的快照，不拋錯。
     拋錯會讓呼叫端（server.js 的路由）要用 try/catch 包，
     而那個 catch 通常只會回 500——使用者看到的是「壞了」，
     而不是「今天取不到指數」。 */
  if (!ds || typeof ds.chartWithAdj !== 'function') {
    return buildSnapshot({}, {
      generatedAt: new Date().toISOString(),
      sources: { error: 'datasource 不可用' },
    });
  }

  /* 快取命中（refresh 時略過） */
  if (!d.refresh && cache && (Date.now() - cache.at) < IC_DEFAULTS.cacheTtlMs) {
    return Object.assign({}, cache.data, { cached: true, cacheAgeMs: Date.now() - cache.at });
  }

  /* 併發去重：同時有 5 個請求進來時，只跑一輪取數。
     這在「首頁 + 5 個使用者同時開」的場景下能省掉 4/5 的上游請求。 */
  if (inflight) return inflight;

  const started = Date.now();
  inflight = (async () => {
    const keys = Object.keys(d.assets || ASSETS);
    const results = await Promise.all(keys.map(async (k) => {
      const cfg = Object.assign({}, ASSETS[k], (d.assets || {})[k] || {}, {
        range: d.range, interval: d.interval,
      });
      try {
        return [k, await fetchOne(cfg, { datasource: ds, range: d.range, interval: d.interval })];
      } catch (e) {
        /* fetchOne 內部已經 try/catch 到底，這裡是雙保險 */
        return [k, {
          key: k, label: cfg.label, labelZh: cfg.labelZh, ok: false, error: true,
          note: '未預期錯誤：' + (e && e.message ? e.message : String(e)),
          classic: { ok: false }, engine: { ok: false },
          gap: { found: false, latest: null, nearest: null, all: [], count: 0 },
        }];
      }
    }));

    const assets = {};
    for (const [k, v] of results) assets[k] = v;

    const snap = buildSnapshot(assets, {
      generatedAt: new Date().toISOString(),
      elapsedMs: Date.now() - started,
      sources: {
        provider: typeof ds.lastSource !== 'undefined' ? ds.lastSource : null,
        range: d.range || IC_DEFAULTS.range,
        bars: keys.map((k) => `${k}:${assets[k] && assets[k].bars ? assets[k].bars : 0}`).join(' '),
      },
    });

    cache = { data: snap, at: Date.now() };
    return snap;
  })();

  try {
    return await inflight;
  } finally {
    inflight = null;
  }
}

/* ============================================================
   十三、匯出
   ============================================================ */

module.exports = {
  /* 設定（可讀，便於測試與前端取標籤） */
  ASSETS,
  ASSET_KEYS,
  INDEX_KEYS,
  DEFAULTS: IC_DEFAULTS,

  /* 純函式（方向二 + 方向一共用的計算核心） */
  analyzeAsset,
  computeClassic,
  computeEngine,
  detectUnfilledGap,
  nearestGap,
  scoreAsset,
  buildSnapshot,

  /* 方向一 */
  applyFilter,
  pickPrimaryIndex,

  /* 溫度計接縫 */
  asThermometerFactor,

  /* I/O */
  readIndexConfluence,
  clearCache,
  get cacheAgeMs() { return cacheAgeMs(); },
  get cached() { return cache; },
};
