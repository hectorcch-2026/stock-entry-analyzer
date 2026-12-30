'use strict';

/**
 * 市場一致預期、業績驚喜與定價隱含預期（lib/consensus.js）
 * ============================================================
 * 資料來源：Yahoo Finance `quoteSummary`
 *   - earningsHistory      近 4 季實際 EPS vs 一致預測（Earnings Surprise）
 *   - earningsTrend        未來當季／下季／當財年／下財年一致 EPS 與營收預測
 *   - financialData        分析師一致目標價（均價／最高／最低）、評級與覆蓋人數
 *   - defaultKeyStatistics Forward P/E、PEG、EV/EBITDA、股息率
 */

const yahoo = require('./yahoo');
const { createTtlCache } = require('./ttl-cache');

const OK_TTL_MS = 4 * 60 * 60 * 1000;
const MISS_TTL_MS = 20 * 60 * 1000;
const cache = createTtlCache({ ttlMs: OK_TTL_MS, maxSize: 300 });

function rawNum(obj) {
  if (obj == null) return null;
  const v = typeof obj === 'object' ? obj.raw : obj;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fix(v, d = 2) {
  return v == null || !Number.isFinite(v) ? null : Number(v.toFixed(d));
}

/**
 * 純函式：解析 Yahoo quoteSummary 為結構化預期差資料。
 */
function parseConsensus(summary, spotPrice = null) {
  if (!summary || typeof summary !== 'object') {
    return { available: false, reason: '無市場一致預期資料' };
  }

  // 1) 近 4 季實際 vs 預測（Earnings Surprise）
  const histRaw = (summary.earningsHistory && Array.isArray(summary.earningsHistory.history))
    ? summary.earningsHistory.history : [];
  const history = histRaw
    .map((h) => {
      const epsActual = rawNum(h.epsActual);
      const epsEstimate = rawNum(h.epsEstimate);
      const surpRaw = rawNum(h.surprisePercent);
      return {
        quarter: (h.quarter && h.quarter.fmt) || null,
        epsActual: fix(epsActual, 2),
        epsEstimate: fix(epsEstimate, 2),
        surprisePct: surpRaw != null ? fix(surpRaw * 100, 2) : null,
      };
    })
    .filter((h) => h.epsActual != null || h.epsEstimate != null);

  const validSurp = history.filter((h) => h.surprisePct != null);
  const beatCount = validSurp.filter((h) => h.surprisePct > 0).length;
  const missCount = validSurp.filter((h) => h.surprisePct < 0).length;
  const avgSurprisePct = validSurp.length
    ? fix(validSurp.reduce((s, h) => s + h.surprisePct, 0) / validSurp.length, 2)
    : null;

  // 2) 未來一致預測（0q / +1q / 0y / +1y）
  const trendRaw = (summary.earningsTrend && Array.isArray(summary.earningsTrend.trend))
    ? summary.earningsTrend.trend : [];
  const forward = {};
  for (const t of trendRaw) {
    if (!t || !t.period) continue;
    const epsAvg = rawNum(t.earningsEstimate && t.earningsEstimate.avg);
    const revAvg = rawNum(t.revenueEstimate && t.revenueEstimate.avg);
    const growth = rawNum(t.growth);
    const revGrowth = rawNum(t.revenueEstimate && t.revenueEstimate.growth);
    if (epsAvg == null && revAvg == null) continue;
    forward[t.period] = {
      period: t.period,
      endDate: t.endDate || null,
      epsAvg: fix(epsAvg, 2),
      revAvg: revAvg != null ? Math.round(revAvg) : null,
      epsGrowthPct: growth != null ? fix(growth * 100, 2) : null,
      revGrowthPct: revGrowth != null ? fix(revGrowth * 100, 2) : null,
    };
  }

  // 3) 市場定價估值倍數與分析師目標價區間
  const fd = summary.financialData || {};
  const ks = summary.defaultKeyStatistics || {};
  const px = rawNum(spotPrice) ?? rawNum(fd.currentPrice);

  const targetMean = fix(rawNum(fd.targetMeanPrice), 2);
  const targetHigh = fix(rawNum(fd.targetHighPrice), 2);
  const targetLow = fix(rawNum(fd.targetLowPrice), 2);
  const analystCount = rawNum(fd.numberOfAnalystOpinions);
  const upsidePct = targetMean != null && px != null && px > 0
    ? fix(((targetMean - px) / px) * 100, 2) : null;
  const dispersionPct = targetHigh != null && targetLow != null && targetMean != null && targetMean > 0
    ? fix(((targetHigh - targetLow) / targetMean) * 100, 1) : null;

  const forwardPE = fix(rawNum(ks.forwardPE), 2);
  const pegRatio = fix(rawNum(ks.pegRatio), 2);
  const evToEbitda = fix(rawNum(ks.enterpriseToEbitda), 2);
  const ebitda = rawNum(fd.ebitda);
  const divRaw = rawNum(ks.lastDividendValue) != null && px > 0 ? null : null; // reserved
  const recKey = fd.recommendationKey ? String(fd.recommendationKey) : null;

  const hasAny = history.length > 0 || Object.keys(forward).length > 0
    || targetMean != null || forwardPE != null || evToEbitda != null;

  if (!hasAny) return { available: false, reason: '此標的暫無分析師預期與估值數據' };

  return {
    available: true,
    source: 'Yahoo Finance Consensus',
    history,
    surpriseSummary: {
      quarters: validSurp.length,
      beatCount,
      missCount,
      avgSurprisePct,
    },
    forward,
    valuation: {
      forwardPE,
      pegRatio,
      evToEbitda,
      ebitda: ebitda != null ? Math.round(ebitda) : null,
      price: px != null ? fix(px, 2) : null,
    },
    analystTargets: {
      mean: targetMean,
      high: targetHigh,
      low: targetLow,
      count: analystCount != null ? Math.round(analystCount) : null,
      recommendationKey: recKey,
      upsidePct,
      dispersionPct,
    },
    fetchedAt: new Date().toISOString(),
  };
}

async function getConsensus(symbol, opts = {}) {
  const sym = String(symbol || '').trim().toUpperCase();
  if (!sym || sym.startsWith('^')) {
    return { available: false, reason: '指數無分析師預期數據' };
  }
  const key = `cons:${sym}`;
  if (!opts.force) {
    const hit = cache.get(key);
    if (hit) return hit;
  }

  const yClient = opts.yahooClient || yahoo;
  let result = { available: false, reason: '暫時無法取得市場預期資料' };
  try {
    const summary = await yClient.quoteSummary(sym, [
      'earningsHistory', 'earningsTrend', 'financialData', 'defaultKeyStatistics',
    ]);
    result = parseConsensus(summary, opts.spotPrice);
  } catch (e) {
    result = { available: false, reason: `無法取得市場預期：${e.message}` };
  }

  cache.set(key, result, result.available ? OK_TTL_MS : MISS_TTL_MS);
  return result;
}

module.exports = {
  getConsensus,
  parseConsensus,
  _clearCache: () => cache.clear(),
};
