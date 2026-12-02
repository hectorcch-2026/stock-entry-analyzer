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

const DEFAULT_RANGE = '1y';

/** 預設切片根數：與 analyzer.buildSeries 的 250 完全一致，確保預設畫面不變 */
const DEFAULT_BARS = 250;

/** 快取 TTL。上游本身有 60 秒快取，這裡再保一層避免同時多個分頁重複打 */
const TTL_MS = 60 * 1000;
const cache = new Map();

function normalizeRange(raw) {
  const r = String(raw || '').trim().toLowerCase();
  if (!r || r === 'default' || r === '250') return { ok: true, key: null };
  if (RANGES[r]) return { ok: true, key: r };
  return {
    ok: false,
    code: 'BAD_RANGE',
    message: `不支援的時間區間「${raw}」`,
    hint: `可用值：${Object.keys(RANGES).join('、')}`,
  };
}

/** 只保留繪圖需要的欄位，並把 t 轉成毫秒數（前端 new Date(t) 直接可用） */
function slim(c) {
  return { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v };
}

/**
 * 取得指定區間的日線。
 *
 * @param {object} datasource lib/datasource
 * @param {string} symbol
 * @param {string} rangeKey  '3m' | '6m' | '1y' | '2y' | '5y' 或空（= 預設 250 根）
 * @param {number} fallbackPrice 當上游回傳空序列時，至少讓前端知道現價（可選）
 */
async function getSeries(datasource, symbol, rangeKey, fallbackPrice) {
  const norm = normalizeRange(rangeKey);
  if (!norm.ok) return norm;

  const key = norm.key;
  const meta = key ? RANGES[key] : null;
  const yahooRange = meta ? meta.yahoo : '2y';
  const bars = meta ? meta.approxBars : DEFAULT_BARS;

  const cacheKey = `${symbol}:${yahooRange}:${bars}`;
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
    raw = await datasource.chartWithAdj(symbol, yahooRange, '1d');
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
      raw = await datasource.chart(symbol, yahooRange, '1d');
      candles = (raw && raw.candles) || [];
      adj = 'none';
    } catch (e2) {
      candles = [];
    }
  }

  if (!candles.length) {
    return {
      ok: false,
      code: 'NO_DATA',
      message: `查無 ${symbol} 在此區間的日線資料`,
      hint: '此標的可能新上市或該區間無交易紀錄，請改用其他時間區間',
    };
  }

  // 統一切到「最後 N 根」，確保不同區間的最後一根都是同一天（今日），
  // 否則切換區間時最後一根會跳動，使用者會誤以為資料更新了。
  const slice = candles.length > bars ? candles.slice(-bars) : candles;
  const lastClose = slice.length ? slice[slice.length - 1].c : null;
  const value = {
    symbol,
    range: key || 'default',
    rangeLabel: meta ? meta.label : `${DEFAULT_BARS} 根日線`,
    bars: slice.length,
    requestedBars: bars,
    // shorter 表示上游歷史本身不足（新上市），不是錯誤，前端據此顯示提示
    shorter: candles.length < bars,
    source: datasource.lastSource || 'yahoo',
    /*
     * 這份序列的復權狀態。呼叫端（前端）據此決定是否能與主分析的
     * 價位直接比較：'none' 表示這是未復權價，除息日前的價位會偏高。
     *
     * 選擇把狀態外露而不是只寫在註解裡，是因為「沒有復權」不是錯誤、
     * 不該讓請求失敗，但它會改變數字的意義——這種狀態必須能被看見。
     */
    adj,
    adjFactor,
    candles: slice.map(slim),
    first: slice.length ? slice[0].t : null,
    last: slice.length ? slice[slice.length - 1].t : null,
    // 注意：不能用 isFinite(fallbackPrice) 判斷——isFinite(null) === true，
    // 會把「沒傳」誤判成「傳了 0」。必須明確檢查型別。
    price: typeof fallbackPrice === 'number' && isFinite(fallbackPrice) ? fallbackPrice : lastClose,
    ranges: Object.keys(RANGES).map((k) => ({ key: k, label: RANGES[k].label })),
  };

  cache.set(cacheKey, { at: Date.now(), value });
  if (cache.size > 200) {
    const oldest = [...cache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 50);
    for (const [k] of oldest) cache.delete(k);
  }
  return { ok: true, ...value, cached: false };
}

module.exports = { RANGES, DEFAULT_RANGE, DEFAULT_BARS, normalizeRange, getSeries };
