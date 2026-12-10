'use strict';

const adjust = require('./adjust');

/**
 * K 線時間區間取數
 *
 * 為什麼需要獨立一支：
 *   analyzer.analyze() 只回傳最後 250 根日線（lib/analyzer.js:buildSeries），
 *   這是為了控制 /api/analyze 的回應大小（該端點還帶 4 個進階模組與回測明細）。
 *   但「時間區間切換」本質上需要更長的歷史，若直接放大 analyze 的切片，
 *   會讓既有端點的回應膨脹 10 倍，且會改變既有前端與測試對 250 根的假設。
 *
 *   因此改為獨立端點：預設仍是 250 根（與既有行為逐位元相同），
 *   只有使用者主動切換區間時才另外取數。
 *
 * 復權：使用 datasource.chartWithAdj()（前復權），與 analyzer 的 2y 管線一致。
 *
 *   ⚠ 2026-12 修正。原本這裡用 datasource.chart()（**未復權**），
 *     而註解聲稱「與 analyzer 的 2y 管線一致」——那句話在 analyzer 於
 *     2026-11 改用 chartWithAdj 之後就不再成立，但註解沒跟著改，
 *     於是它反而掩蓋了問題：同一檔股票，詳情頁的 K 線（未復權）
 *     與主分析的買區／回測（復權）是兩套價位。
 *
 *     症狀很隱蔽：除息日之前的所有歷史 K 線都偏高（未復權價高於復權價），
 *     於是「現價」看起來離買區很遠，但主分析卻說就在買區內。
 *     圖上不會有任何錯誤，只有兩邊數字對不起來。
 *
 *     現在兩端都走 chartWithAdj + lib/adjust.js，同一份序列。
 *     adjust 不可用時（adjClose 缺失、長度對不上、來源為不支援的第三方）
 *     退回原始 K 線並在回傳的 adj 欄位標明 'none'——讓「沒有復權」
 *     變成看得見的狀態，而不是靜默地換一套價位。
 *
 *   需要復權價的區間預測（FP）走的是同一支 chartWithAdj，管線已統一。
 */

const RANGES = {
  '3m': { yahoo: '3mo', label: '3 個月', approxBars: 63 },
  '6m': { yahoo: '6mo', label: '6 個月', approxBars: 126 },
  '1y': { yahoo: '1y', label: '1 年', approxBars: 250 },
  '2y': { yahoo: '2y', label: '2 年', approxBars: 501 },
  '5y': { yahoo: '5y', label: '5 年', approxBars: 1255 },
};

/*
 * ── 週線（1wk）為什麼要獨立一組區間表 ────────────────────────
 *
 * 規格 §3.6 要求主頁 CHART 態提供「1H / 1D / 1W」三檔週期。1W 若沿用
 * 上面的日線區間表，會有兩個問題：
 *
 *   ① **根數對不上**。日線的「1 年」是 250 根；換成週線同樣要 250 根
 *      得回看約 5 年。若沿用 `1y` 這個鍵，使用者選「1W」卻拿到 52 根，
 *      圖看起來像「資料抓到一半」。
 *   ② **語意對不上**。同一個 `1y` 在日線與週線下是完全不同的東西，
 *      若共用快取鍵的組成方式（symbol:interval:yahooRange:bars），
 *      因為 interval 已經入鍵所以不會撞——但**讀程式的人**會以為
 *      兩者共用一張表，於是很容易在改動時誤刪。
 *
 * 所以照 HOUR_RANGES 的做法給週線自己的表，每個都保證在上游支援範圍內，
 * 且預設落在 250 根附近（與小時線的處理一致）。
 *
 * 實測根數（AAPL）：w1y → 52、w2y → 104、w5y → 260、w10y → 521
 */
const WEEK_RANGES = {
  'w1y': { yahoo: '1y', label: '1 年', approxBars: 52 },
  'w2y': { yahoo: '2y', label: '2 年', approxBars: 104 },
  'w5y': { yahoo: '5y', label: '5 年', approxBars: 260 },
  'w10y': { yahoo: '10y', label: '10 年', approxBars: 521 },
};

/** 週線的預設區間（5 年 ≈ 260 根，最接近 250 根的規格基準） */
const WEEK_DEFAULT_RANGE = 'w5y';

/*
 * ── 小時線的時間區間與其他週期**不是同一組** ──────────────────
 *
 * 為什麼必須分開：日線的「3 個月」約 63 根，而小時線的 3 個月
 * 是 438 根（AAPL 實測）——同一個字面區間在不同週期下的根數
 * 差一個數量級。若沿用同一組，選「5 年」會直接向上游要
 * 5y 的小時線，而 Yahoo 對 1h 只支援到 2y（實測 5y/10y 回 422）。
 * 那會變成「按下去就失敗」，且失敗原因（上游不支援這個組合）
 * 與使用者的直覺（5 年就是 5 年）完全對不上。
 *
 * 所以小時線用自己的區間表，每個都保證在上游支援範圍內，
 * 且**預設落在 250 根附近**（規格要求小時層級最多 250 根）。
 *
 * 實測根數（AAPL / ES=F / 0700.HK）：
 *   5d → 33 / 99 / 32      1mo → 144 / 474 / 155
 *   3mo → 438 / 1439 / 442
 */
const HOUR_RANGES = {
  'h5d': { yahoo: '5d', label: '5 天', approxBars: 40 },
  'h1mo': { yahoo: '1mo', label: '1 個月', approxBars: 200 },
  'h3mo': { yahoo: '3mo', label: '3 個月', approxBars: 480 },
};

/** 小時線的預設區間（1 個月 ≈ 200 根，最接近 250 根的規格上限） */
const HOUR_DEFAULT_RANGE = 'h1mo';

/** 小時層級的硬上限：規格要求最多 250 根 */
const HOUR_MAX_BARS = 250;

/**
 * ── 分鐘級盤中週期（v1.0.92，回饋：補上 5m / 15m / 30m）─────────
 *
 * 為什麼不沿用 HOUR_RANGES：上游對每個週期的**歷史上限不同**，
 * 而且差距很大。實測（AAPL，2026-12-10，lib/datasource.chart）：
 *
 *   interval   1d      5d      1mo      3mo
 *   ─────────────────────────────────────────
 *   1m         391    1951    422 ✗    422 ✗
 *   5m          79     391    1604     422 ✗
 *   15m         27     131     536     422 ✗
 *   30m         14      66     269     422 ✗
 *   60m          8      36     145      445
 *
 * 三個結論直接決定了這張表：
 *   ① 1m 只到 5d（1mo 就 422）。若要支援 1m，只能給「5 天」。
 *   ② 5m/15m/30m 只到 1mo，3mo 一律 422。
 *   ③ 60m 可以到 3mo —— 這就是為什麼小時線至今有 h3mo，
 *      而分鐘級沒有。不是我們不想給更長的歷史，是上游不給。
 *
 * ── 為什麼 5m/15m/30m 都只放 5d 與 1mo ──────────────────────
 *   可以只放 1mo（最多根數），但「5 天」在盤中看盤是實際需求：
 *   1mo 的 5m 有 1604 根，整段壓在螢幕上時一根 K 線不到 1px，
 *   根本看不出形態。5 天（391 根）才是「今天在整個禮拜裡怎麼走」
 *   那個尺度。
 *
 *   approxBars 取「最壞情況」而不是平均值 —— 它只用來切預設根數，
 *   取大了會被上游實際根數夾住（無害），取小了會白白丟掉資料。
 */
const INTRADAY_RANGES = {
  'i1d': { yahoo: '1d', label: '1 天', approxBars: 400 },
  'i5d': { yahoo: '5d', label: '5 天', approxBars: 400 },
  'i1mo': { yahoo: '1mo', label: '1 個月', approxBars: 400 },
};

/** 分鐘級預設區間：5 天在盤中看盤是最實用的尺度（見上方註解） */
const INTRADAY_DEFAULT_RANGE = 'i5d';

/** 分鐘級允許的上游 interval。白名單而不是「不等於 1h 就放行」 */
const INTRADAY_INTERVALS = ['1m', '5m', '15m', '30m'];

/** 各分鐘週期實際可用的區間（上游限制，實測見上表） */
const INTRADAY_SUPPORTED = {
  '1m': ['i1d', 'i5d'],
  '5m': ['i1d', 'i5d', 'i1mo'],
  '15m': ['i1d', 'i5d', 'i1mo'],
  '30m': ['i1d', 'i5d', 'i1mo'],
};

/** 週期 → 是否為小時層級 */
function isHourInterval(interval) {
  return String(interval || '') === '1h';
}

/** 週期 → 是否為分鐘級（1m / 5m / 15m / 30m） */
function isIntradayInterval(interval) {
  return INTRADAY_INTERVALS.indexOf(String(interval || '')) >= 0;
}

/** 週期 → 是否為週線層級 */
function isWeekInterval(interval) {
  return String(interval || '') === '1wk';
}

/**
 * 依週期挑選區間表。
 *
 * 四張表，不是一張：日線、週線、小時線、分鐘級的「同一個字面區間」
 * 根數差一個數量級，而且可用範圍也不同（見 INTRADAY_RANGES）。
 * 回傳值一律是 { key: {yahoo,label,approxBars} }。
 *
 * @param {string} interval
 * @returns {object} RANGES / WEEK_RANGES / HOUR_RANGES / INTRADAY_RANGES
 */
function rangesOf(interval) {
  if (isHourInterval(interval)) return HOUR_RANGES;
  if (isIntradayInterval(interval)) {
    const allow = INTRADAY_SUPPORTED[String(interval)] || [];
    const out = {};
    allow.forEach((k) => { out[k] = INTRADAY_RANGES[k]; });
    return out;
  }
  if (isWeekInterval(interval)) return WEEK_RANGES;
  return RANGES;
}

const DEFAULT_RANGE = '1y';

/** 預設切片根數：與 analyzer.buildSeries 的 250 完全一致，確保預設畫面不變 */
const DEFAULT_BARS = 250;

/** 快取 TTL。上游本身有 60 秒快取，這裡再保一層避免同時多個分頁重複打 */
const TTL_MS = 60 * 1000;
const cache = new Map();

/**
 * 驗證時間區間。
 *
 * ⚠ 必須帶上 interval：小時線的區間是**另一組鍵**（h5d / h1mo / h3mo）。
 * 若只驗日線那組，前端傳 range=h1mo&interval=1h 會被判成非法區間，
 * 於是「小時」按鈕一按就顯示「不支援的時間區間」。
 */
function normalizeRange(raw, interval) {
  const table = rangesOf(interval);
  const r = String(raw || '').trim().toLowerCase();
  if (!r || r === 'default' || r === '250') return { ok: true, key: null };
  if (table[r]) return { ok: true, key: r };
  return {
    ok: false,
    code: 'BAD_RANGE',
    message: `不支援的時間區間「${raw}」`,
    hint: `可用值：${Object.keys(table).join('、')}`,
  };
}

/** 只保留繪圖需要的欄位，並把 t 轉成毫秒數（前端 new Date(t) 直接可用） */
function slim(c) {
  return { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v };
}

/**
 * 取得指定區間的 K 線。
 *
 * @param {object} datasource lib/datasource
 * @param {string} symbol
 * @param {string} rangeKey  '3m'|'6m'|'1y'|'2y'|'5y'（日線）
 *                           或 'h5d'|'h1mo'|'h3mo'（小時線）
 *                           或 'w1y'|'w2y'|'w5y'|'w10y'（週線）
 *                           或空（= 該週期的預設）
 * @param {number} fallbackPrice 當上游回傳空序列時，至少讓前端知道現價（可選）
 * @param {string} interval  '1d'（預設）| '1h' | '1wk'
 */
async function getSeries(datasource, symbol, rangeKey, fallbackPrice, interval) {
  /*
   * ⚠ 用白名單決定 iv，不要用「不是我就當日線」。
   *   原本是 `isHourInterval ? '1h' : (isWeek ? '1wk' : '1d')`，
   *   傳 5m 進來會靜默變成日線 —— 前端以為拿到 5 分鐘 K，
   *   實際是 250 根日線，而且**回傳的 interval 欄位會說謊**
   *   （說 '1d'，前端若拿它判斷就會以為自己切回了日線）。
   *   現在先驗證，不認得的週期直接回錯誤，不猜。
   */
  const rawIv = String(interval || '1d');
  const iv = isHourInterval(rawIv) ? '1h'
    : (isIntradayInterval(rawIv) ? rawIv
      : (isWeekInterval(rawIv) ? '1wk' : '1d'));
  if (!isHourInterval(rawIv) && !isIntradayInterval(rawIv)
      && !isWeekInterval(rawIv) && rawIv !== '1d' && rawIv !== '') {
    return {
      ok: false,
      code: 'BAD_INTERVAL',
      message: `不支援的 K 線週期「${rawIv}」`,
      hint: '可用值：1d、1wk、1h、' + INTRADAY_INTERVALS.join('、'),
    };
  }
  const norm = normalizeRange(rangeKey, iv);
  if (!norm.ok) return norm;

  const key = norm.key;
  const table = rangesOf(iv);
  const meta = key ? table[key] : null;
  /*
   * 預設（沒指定區間）時：日線沿用 2y（確保 SMA200 有足夠暖機樣本，
   * 且與既有行為逐位元相同）；小時線用 1mo —— 約 200 根，
   * 最接近規格要求的 250 根上限，且上游一定支援；週線用 5y —— 約 260 根，
   * 同樣對齊 250 根的基準。
   * 分鐘級用 5d —— 1mo 的 5m 有 1604 根，壓在螢幕上一根不到 1px。
   */
  const defaultYahoo = iv === '1h'
    ? HOUR_RANGES[HOUR_DEFAULT_RANGE].yahoo
    : (isIntradayInterval(iv)
      ? INTRADAY_RANGES[INTRADAY_DEFAULT_RANGE].yahoo
      : (iv === '1wk' ? WEEK_RANGES[WEEK_DEFAULT_RANGE].yahoo : '2y'));
  const defaultBars = iv === '1h'
    ? HOUR_MAX_BARS
    : (isIntradayInterval(iv)
      ? INTRADAY_RANGES[INTRADAY_DEFAULT_RANGE].approxBars
      : (iv === '1wk' ? WEEK_RANGES[WEEK_DEFAULT_RANGE].approxBars : DEFAULT_BARS));
  const yahooRange = meta ? meta.yahoo : defaultYahoo;
  const bars = meta ? meta.approxBars : defaultBars;

  /*
   * ⚠ 快取鍵必須含 interval。
   *
   * 原本是 `${symbol}:${yahooRange}:${bars}`，而小時線與日線可能
   * 撞到同一個 yahooRange（例如 h1mo 與日線無關，但一旦日後新增
   * 同名鍵就會撞）。更關鍵的是：兩者的**根數與價位粒度完全不同**，
   * 共用鍵等於把小時線的快取回給日線請求 —— 圖上不會報錯，
   * 只是「切回日線看到小時 K」。這種錯誤沒有畫面線索。
   */
  const cacheKey = `${symbol}:${iv}:${yahooRange}:${bars}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < TTL_MS) {
    return { ok: true, ...hit.value, cached: true };
  }

  /*
   * 走 chartWithAdj，與 analyzer 的 2y 管線同一套復權。
   *
   * 復權合成不自己寫：lib/adjust.js 已經在 analyzer 與 FP 兩處使用，
   * 這裡再實作一次就等於製造第三套規則。直接呼叫同一支。
   *
   * 失敗時退回未復權序列而不是拋錯 —— 圖表畫得出來比畫得精準重要，
   * 但必須把 adj 標成 'none' 讓呼叫端知道。靜默換價位才是真正的危險。
   */
  let candles = [];
  let adj = 'none';
  let adjFactor = null;
  let raw = null;

  try {
    raw = await datasource.chartWithAdj(symbol, yahooRange, iv);
    const rc = (raw && raw.candles) || [];
    if (rc.length) {
      const adjClose = Array.isArray(raw.adjClose) ? raw.adjClose : null;
      if (adjClose && adjClose.length === rc.length) {
        const built = adjust.buildAdjustedSeries(raw.source, rc, adjClose);
        if (built && Array.isArray(built.candles) && built.candles.length) {
          candles = built.candles;
          adj = built.adj || 'none';
          adjFactor = built.factor || null;
        }
      }
      /* adjust 不可用（長度不符 / 來源不支援）→ 原樣用，但 adj 保持 'none' */
      if (!candles.length) {
        candles = rc;
        adj = (raw && raw.adj) || 'none';
      }
    }
  } catch (e) {
    /*
     * chartWithAdj 在多源容錯後仍失敗（全部來源都沒復權能力或都掛了）。
     * 再試一次未復權的 chart()：至少讓圖畫得出來。
     */
    try {
      raw = await datasource.chart(symbol, yahooRange, iv);
      candles = (raw && raw.candles) || [];
      adj = 'none';
    } catch (e2) {
      candles = [];
    }
  }

  if (!candles.length) {
    /*
     * 錯誤文案要說對週期。原本是 `iv === '1h' ? '小時' : '日'` 的二選一，
     * 週線接進來之後會變成「查無 X 在此區間的日線資料」——但使用者
     * 剛選的是「1W」。訊息說錯週期比不說更糟：他會以為是自己點錯。
     */
    const ivLabel = iv === '1h' ? '小時'
      : (isIntradayInterval(iv) ? `${iv.replace(/m$/, '')} 分鐘`
        : (iv === '1wk' ? '週' : '日'));
    return {
      ok: false,
      code: 'NO_DATA',
      message: `查無 ${symbol} 在此區間的${ivLabel}線資料`,
      hint: (iv === '1h' || isIntradayInterval(iv))
        ? '盤中粒度只涵蓋近期時間（分鐘級最多 1 個月）；請改用較短的區間或切回日線'
        : iv === '1wk'
          ? '此標的可能新上市或該區間無交易紀錄，請改用其他時間區間'
          : '此標的可能新上市或該區間無交易紀錄，請改用其他時間區間',
    };
  }

  // 統一切到「最後 N 根」，確保不同區間的最後一根都是同一天（今日），
  // 否則切換區間時最後一根會跳動，使用者會誤以為資料更新了。
  /*
   * 小時線的硬上限。
   *
   * 為什麼要另外夾一次：HOUR_RANGES 的 approxBars 只是「大概」，
   * 實際上 3mo 的小時線實測 438 根（AAPL）甚至 1439 根（ES=F）。
   * 規格要求「小時層級最多顯示 250 根」，所以不論請求哪個區間，
   * 一律再夾到 HOUR_MAX_BARS —— 這是規格約束，不是估算值。
   *
   * 注意：這裡只是限制**回傳根數**，不影響既有的「切到最後 N 根」
   * 語意（最後一根永遠是最近的，不會因為夾住而變成舊資料）。
   */
  /*
   * 分鐘級同樣套用 250 根上限：1mo 的 5m 有 1604 根，不夾的話
   * 前端要畫 1604 根 —— 一根 K 線不到 1px，畫不出東西又拖慢重繪。
   * 「250 根」是本專案對所有盤中粒度的統一可讀上限，不是小時線專屬。
   */
  const effBars = (iv === '1h' || isIntradayInterval(iv))
    ? Math.min(bars, HOUR_MAX_BARS) : bars;
  const slice = candles.length > effBars ? candles.slice(-effBars) : candles;
  const lastClose = slice.length ? slice[slice.length - 1].c : null;
  const value = {
    symbol,
    /* 這份序列的週期。前端據此決定時間軸怎麼排版（日期 or 日期+時:分）。 */
    interval: iv,
    range: key || 'default',
    rangeLabel: meta
      ? meta.label
      : (iv === '1h' ? `${HOUR_MAX_BARS} 根小時線`
        : (isIntradayInterval(iv) ? `${HOUR_MAX_BARS} 根 ${iv.replace(/m$/, '')} 分鐘 K`
          : (iv === '1wk' ? '約 260 根週線' : `${DEFAULT_BARS} 根日線`))),
    bars: slice.length,
    requestedBars: effBars,
    // shorter 表示上游歷史本身不足（新上市），不是錯誤，前端據此顯示提示
    shorter: candles.length < effBars,
    source: datasource.lastSource || 'yahoo',
    /*
     * 這份序列的復權狀態。呼叫端（前端）據此決定是否能與主分析的
     * 價位直接比較：'none' 表示這是未復權價，除息日前的價位會偏高。
     *
     * 選擇把狀態外露而不是只寫在註解裡，是因為「沒有復權」不是錯誤、
     * 不該讓請求失敗，但它會改變數字的意義——這種狀態必須能被看見。
     *
     * ⚠ 小時線必然為 'none'：Yahoo 對 interval=1h **不回傳 adjclose**
     *   陣列（實測 indicators 裡只有 quote），因此 lib/adjust 走不到
     *   復權分支。這不是缺陷而是上游限制 —— 盤中區間極少跨除息日，
     *   影響有限，但狀態必須照實揭露，不能讓使用者以為這是復權價。
     */
    adj,
    adjFactor,
    candles: slice.map(slim),
    first: slice.length ? slice[0].t : null,
    last: slice.length ? slice[slice.length - 1].t : null,
    // 注意：不能用 isFinite(fallbackPrice) 判斷——isFinite(null) === true，
    // 會把「沒傳」誤判成「傳了 0」。必須明確檢查型別。
    price: typeof fallbackPrice === 'number' && isFinite(fallbackPrice) ? fallbackPrice : lastClose,
    /*
     * 可用區間清單依週期而異 —— 前端拿它直接畫按鈕，
     * 不必在瀏覽器再維護一份（那是兩份會漂移的清單）。
     */
    ranges: Object.keys(table).map((k) => ({ key: k, label: table[k].label })),
  };

  cache.set(cacheKey, { at: Date.now(), value });
  if (cache.size > 200) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 50);
    for (const [k] of oldest) cache.delete(k);
  }
  return { ok: true, ...value, cached: false };
}

module.exports = {
  RANGES,
  HOUR_RANGES,
  WEEK_RANGES,
  INTRADAY_RANGES,
  INTRADAY_INTERVALS,
  INTRADAY_DEFAULT_RANGE,
  HOUR_DEFAULT_RANGE,
  WEEK_DEFAULT_RANGE,
  HOUR_MAX_BARS,
  DEFAULT_RANGE,
  DEFAULT_BARS,
  normalizeRange,
  isHourInterval,
  isWeekInterval,
  isIntradayInterval,
  rangesOf,
  getSeries,
};
