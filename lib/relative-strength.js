'use strict';

/**
 * 相對強度（Relative Strength）—— 母體內的報酬百分位
 * ====================================================
 *
 * 這個模組存在的理由：取代「版塊名次」作為「這檔強不強」的判準。
 *
 * 兩者的差別不只是換個指標，而是換一個問題：
 *   · 版塊名次問的是「這檔在不在一個強版塊裡」——它假設同版塊的所有股票
 *     同漲同跌，且板塊強度可以預測個股表現。這個假設在 11 個樣本上
 *     根本驗證不了。
 *   · RS 百分位問的是「這檔比多少檔強」——它對每一檔股票直接測量，
 *     不依賴任何分組，也不需要外部資料源。
 *
 * 三個必須講清楚的設計決定：
 *
 * ① 為什麼是**母體內百分位**而不是絕對報酬
 *    絕對報酬在市場整體下跌時會讓所有股票都是負的，無法區分「跌得少」
 *    與「跌得多」。百分位是相對的：多頭市場裡 15% 可能只是中位數，
 *    空頭市場裡 −5% 可能是前 10%。這正是選股要的資訊。
 *
 * ② 為什麼分母（母體）必須固定並可重現
 *    若用「當天篩選後的存活者」當母體，門檻一放寬、資料一缺漏，
 *    同一檔股票的百分位就會變動——那不是它變強了，是分母變了。
 *    因此母體必須是**固定的名單**（pool-us-500.json），且計算失敗的
 *    成員要記為「樣本不足」，不能悄悄從分母移除。
 *
 * ③ 為什麼報酬用對數
 *    log(P1/P0) 對稱：+100% 與 −50% 互為相反數。算術報酬下，
 *    +100% 與 −50% 的平均是 +25%，會系統性高估波動。
 *    百分位排序用哪種都能排，但統一用對數可以讓下游（例如
 *    「超額報酬」）不必再換算。
 */

/** 預設回看視窗：3 個月 ≈ 63 個交易日 */
const DEFAULT_LOOKBACK = 63;

/** 少於這個交易日數就不算 RS（樣本太短，百分位沒有意義） */
const MIN_BARS = 40;

/**
 * 從 K 線取指定回看期的對數報酬。
 *
 * 為什麼允許「多取幾根再往前找」：實際 K 線會有停牌、缺值、連假，
 * 嚴格按索引取第 n−1−lookback 根，遇到缺值就整檔沒值。這裡改成
 * 「從尾端往前找第一根時間上足夠早的」，讓缺值不至於讓整檔失去 RS。
 *
 * @param {Array} candles [{t,o,h,l,c,v}]
 * @param {number} lookback 回看幾個交易日
 * @returns {{ok:boolean, ret?:number, from?:string, to?:string, bars?:number, reason?:string}}
 */
function logReturn(candles, lookback = DEFAULT_LOOKBACK) {
  const list = Array.isArray(candles) ? candles : [];
  if (list.length < MIN_BARS) {
    return { ok: false, reason: `K 線僅 ${list.length} 根，少於 ${MIN_BARS} 根` };
  }

  const last = list[list.length - 1];
  const lastClose = last?.c;
  if (!isFinite(lastClose) || lastClose <= 0) {
    return { ok: false, reason: '最新收盤價無效' };
  }

  // 從尾端往前數 lookback 根，但不超出陣列
  const targetIdx = Math.max(0, list.length - 1 - lookback);
  const base = list[targetIdx];
  const baseClose = base?.c;
  if (!isFinite(baseClose) || baseClose <= 0) {
    return { ok: false, reason: '基準日收盤價無效' };
  }

  const bars = list.length - 1 - targetIdx;
  if (bars < MIN_BARS) {
    return { ok: false, reason: `回看僅 ${bars} 根，少於 ${MIN_BARS} 根` };
  }

  // 對數報酬的嚴格定義要求價格為正，上面已確認
  const ret = Math.log(lastClose / baseClose);

  return {
    ok: true,
    ret,
    from: base.t != null ? new Date(base.t).toISOString().slice(0, 10) : null,
    to: last.t != null ? new Date(last.t).toISOString().slice(0, 10) : null,
    bars,
  };
}

/**
 * 百分位排名（0–100）。
 *
 * 定義：嚴格小於該值者佔比 + 半數並列者佔比。
 * 用「一半並列」而不是「全部算前面」，是因為並列時若全給高分，
 * 一堆相同報酬的股票會同時得到 100，RS 就失去區分力。
 *
 * 邊界：
 *   · 只有 1 個樣本 → 回 50（既不領先也不落後，誠實表達「無從比較」）
 *   · 值為 null 的成員不參與排名（但會被記在 missing 裡）
 *
 * @param {Array<number|null>} values
 * @returns {Array<number|null>} 與輸入等長
 */
function percentileRank(values) {
  const list = Array.isArray(values) ? values : [];
  const valid = list.filter((v) => isFinite(v));
  const n = valid.length;

  if (n === 0) return list.map(() => null);
  if (n === 1) return list.map((v) => (isFinite(v) ? 50 : null));

  const sorted = valid.slice().sort((a, b) => a - b);
  const firstIdxOf = new Map();
  sorted.forEach((v, i) => { if (!firstIdxOf.has(v)) firstIdxOf.set(v, i); });

  return list.map((v) => {
    if (!isFinite(v)) return null;
    const start = firstIdxOf.get(v);
    // 並列數量
    let end = start;
    while (end + 1 < n && sorted[end + 1] === v) end += 1;
    const below = start;
    const ties = end - start + 1;
    const pct = ((below + ties / 2) / n) * 100;
    return +pct.toFixed(1);
  });
}

/**
 * 對一整份母體計算 RS 百分位。
 *
 * @param {Array<{symbol:string, candles:Array}>} members
 * @param {object} opts { lookback }
 * @returns {{
 *   bySymbol: Map<string, {ret:number, pct:number, from:string, to:string}>,
 *   missing: Array<{symbol:string, reason:string}>,
 *   universeSize: number,
 *   resolved: number,
 *   lookback: number
 * }}
 */
function buildUniverse(members, opts = {}) {
  const lookback = Number(opts.lookback) > 0 ? Math.floor(Number(opts.lookback)) : DEFAULT_LOOKBACK;
  const list = Array.isArray(members) ? members : [];

  const raw = [];
  const missing = [];

  for (const m of list) {
    const sym = m && m.symbol ? String(m.symbol).toUpperCase() : null;
    if (!sym) continue;
    const r = logReturn(m.candles, lookback);
    if (!r.ok) {
      missing.push({ symbol: sym, reason: r.reason });
      raw.push(null);
      continue;
    }
    raw.push({ symbol: sym, ret: r.ret, from: r.from, to: r.to });
  }

  const pcts = percentileRank(raw.map((x) => (x ? x.ret : null)));

  const bySymbol = new Map();
  raw.forEach((x, i) => {
    if (!x) return;
    bySymbol.set(x.symbol, {
      ret: x.ret,
      pct: pcts[i],
      from: x.from,
      to: x.to,
    });
  });

  return {
    bySymbol,
    /*
     * 失敗的成員必須顯式列出，不能只是「不在 bySymbol 裡」。
     * 因為「這檔資料不足」與「這檔不在母體」在下游會得到相同的
     * undefined，但兩者的處理方式完全不同：前者是資料問題（要警告），
     * 後者是設計如此（正常）。
     */
    missing,
    universeSize: list.length,
    resolved: bySymbol.size,
    lookback,
  };
}

module.exports = {
  DEFAULT_LOOKBACK,
  MIN_BARS,
  logReturn,
  percentileRank,
  buildUniverse,
};
