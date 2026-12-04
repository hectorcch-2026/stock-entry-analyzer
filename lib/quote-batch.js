'use strict';

/**
 * 批次報價 + 當日 sparkline（規格 §3.4 / §8）
 * ================================================================
 *
 * 給「左欄常駐觀察清單」用：一次問多檔，回每檔的現價、漲跌、當日走勢。
 *
 * ── 為什麼要獨立一支，不直接用 yahoo.quote() ─────────────────────
 *
 * yahoo.quote() 走 chart(sym, '5d', '1d')：一天一根，拿得到「現價」，
 * 但拿不到「當日走勢」——5 個點畫不出 sparkline（那會是 5 段折線，
 * 看起來像亂碼而不是走勢）。sparkline 需要盤中分鐘線。
 *
 * 所以這裡走 chart(sym, '1d', '5m')：當天 5 分鐘一根，約 78 根（含盤前
 * 收 0 根的情況）。取最後 20 根足夠畫 30×16px 的火花線。
 *
 * ── 為什麼要自己算漲跌，不用 meta.chartPreviousClose ──────────────
 *
 * 實測 Yahoo 的 meta.chartPreviousClose 在「盤中」是「前一交易日收盤」，
 * 在「盤後」會變成「當日收盤」——同一個欄位在一天之內語意會變。
 * 用它算漲跌，盤後會得到 0.00% 的假持平。
 *
 * 這裡改用「1d/5m 序列的第一根開盤 vs 最後一根收盤」算日內漲跌，
 * 並另外用 '5d'/'1d' 取前一日收盤作為 changePct 的基準（規格要求
 * 「單日漲跌」＝對前一日收盤，不是對當日開盤）。
 *
 * ── 快取策略 ────────────────────────────────────────────────────
 *
 * 60 秒。觀察清單可能有 10–20 檔，全站每一頁都掛著它；若不快取，
 * 每切一頁就是 20 個上游請求。60 秒對「看個大概」足夠，且與
 * 手動「更新」的語意相容（使用者要更精確就自己按更新）。
 *
 * ── 失敗策略：單檔失敗不拖垮整批 ────────────────────────────────
 *
 * 觀察清單裡常見「已下市 / 代碼打錯」的殘留項。一檔失敗就整批 500，
 * 會讓使用者連其他 19 檔都看不到。所以逐檔 catch，失敗的填空值
 * 並在該筆標記 error，前端顯示「—」而不是讓整塊空白。
 */

const datasource = require('./datasource');

/** 快取：key 是排序後的代碼字串，值含取得時間 */
const cache = new Map();
const TTL_MS = 60 * 1000;
const MAX_SYMBOLS = 40;
const SPARK_POINTS = 20;

/** 取排序後的字串當鍵：AAPL,MSFT 與 MSFT,AAPL 應共用同一份快取 */
function cacheKeyOf(symbols) {
  return symbols.slice().sort().join(',');
}

function toNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 從 5m 序列算出當日 OHLC 與 sparkline。
 *
 * 為什麼 sparkline 取「最後 20 根」而不是全部：
 *   30×16px 的畫布放 78 個點會讓相鄰點不足 0.4px，視覺上等同一團雜訊。
 *   20 個點是「看得出形狀、又不會糊」的折衷（實測）。
 */
function dayStatsFromIntraday(candles) {
  if (!Array.isArray(candles) || !candles.length) return null;
  const closes = candles.map((c) => c.c);
  const spark = closes.slice(-SPARK_POINTS);
  let hi = -Infinity;
  let lo = Infinity;
  for (const c of candles) {
    if (c.h != null && c.h > hi) hi = c.h;
    if (c.l != null && c.l < lo) lo = c.l;
  }
  return {
    open: candles[0].o ?? null,
    close: closes[closes.length - 1] ?? null,
    high: Number.isFinite(hi) ? hi : null,
    low: Number.isFinite(lo) ? lo : null,
    spark,
  };
}

/**
 * 取單一標的的報價。
 *
 * 兩次請求（1d/5m 取盤中走勢、5d/1d 取前一日收盤基準）並行。
 * 任一失敗都退回另一個，只有在兩個都失敗時才算該檔失敗。
 */
async function oneQuote(symbol) {
  const intraP = datasource.chart(symbol, '1d', '5m').catch(() => null);
  const dailyP = datasource.chart(symbol, '5d', '1d').catch(() => null);
  const [intra, daily] = await Promise.all([intraP, dailyP]);

  if (!intra && !daily) {
    const e = new Error('查無行情');
    e.noData = true;
    throw e;
  }

  const day = intra ? dayStatsFromIntraday(intra.candles) : null;
  const meta = (intra && intra.meta) || (daily && daily.meta) || {};

  /* 前一日收盤：日線序列倒數第二根；只有一根時退回 meta。 */
  let prevClose = null;
  if (daily && Array.isArray(daily.candles) && daily.candles.length >= 2) {
    prevClose = daily.candles[daily.candles.length - 2].c;
  }
  if (prevClose == null) {
    prevClose = toNum(meta.chartPreviousClose) ?? toNum(meta.previousClose);
  }

  const price = (day && day.close) ?? toNum(meta.regularMarketPrice)
    ?? (daily && daily.candles.length ? daily.candles[daily.candles.length - 1].c : null);

  let change = null;
  let changePct = null;
  if (price != null && prevClose != null && prevClose !== 0) {
    change = price - prevClose;
    changePct = (change / prevClose) * 100;
  }

  return {
    symbol: meta.symbol || symbol,
    name: meta.longName || meta.shortName || symbol,
    shortName: meta.shortName || meta.longName || symbol,
    currency: meta.currency || 'USD',
    price,
    prevClose,
    change,
    changePct,
    dayHigh: (day && day.high) ?? toNum(meta.regularMarketDayHigh),
    dayLow: (day && day.low) ?? toNum(meta.regularMarketDayLow),
    spark: (day && day.spark) || [],
    marketTime: meta.regularMarketTime ? meta.regularMarketTime * 1000 : null,
  };
}

/**
 * 批次取報價。
 *
 * @param {string[]} symbols 代碼陣列（會去重、上限 MAX_SYMBOLS）
 * @param {object} [opts]
 * @param {boolean} [opts.force] 繞過快取
 * @returns {Promise<{ok:boolean, asOf:number, quotes:Array, cached:boolean}>}
 */
async function getQuotes(symbols, opts) {
  const opt = opts || {};
  const uniq = Array.from(new Set(
    (Array.isArray(symbols) ? symbols : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean)
  )).slice(0, MAX_SYMBOLS);

  if (!uniq.length) {
    return { ok: true, asOf: Date.now(), quotes: [], cached: false };
  }

  const key = cacheKeyOf(uniq);
  const hit = cache.get(key);
  if (!opt.force && hit && Date.now() - hit.at < TTL_MS) {
    return { ok: true, asOf: hit.at, quotes: hit.quotes, cached: true };
  }

  /*
   * 逐檔並行但各自 catch。
   *
   * 為什麼不 Promise.all：一檔失敗（已下市代碼）會讓整批 reject，
   * 使用者就看到「整條左欄消失」——而其他 19 檔其實都正常。
   */
  const settled = await Promise.all(uniq.map(async (sym) => {
    try {
      return await oneQuote(sym);
    } catch (e) {
      return {
        symbol: sym,
        name: sym,
        shortName: sym,
        price: null,
        prevClose: null,
        change: null,
        changePct: null,
        dayHigh: null,
        dayLow: null,
        spark: [],
        marketTime: null,
        error: (e && e.message) || '查無資料',
      };
    }
  }));

  /* 保持呼叫端的順序：Promise.all 保留位置，但明確按 uniq 重排一次更安全。 */
  const bySym = new Map(settled.map((q) => [String(q.symbol || ''), q]));
  const quotes = uniq.map((s) => bySym.get(s) || bySym.get(String(s).toUpperCase()) || {
    symbol: s, price: null, spark: [], error: '查無資料',
  });

  const at = Date.now();
  cache.set(key, { at, quotes });
  /* 簡易上限：超過 50 組就丟掉最舊的一筆，避免長期駐留無限成長 */
  if (cache.size > 50) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }

  return { ok: true, asOf: at, quotes, cached: false };
}

/** 測試用：清快取 */
function resetCache() {
  cache.clear();
}

module.exports = {
  getQuotes,
  oneQuote,
  dayStatsFromIntraday,
  cacheKeyOf,
  resetCache,
  TTL_MS,
  MAX_SYMBOLS,
  SPARK_POINTS,
};
