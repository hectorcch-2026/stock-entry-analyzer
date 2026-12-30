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

/**
 * 純函式：結合「分部業績構成 × 市場一致預測 × 歷史公佈驚喜 × 現行定價倍數」，
 * 產出：
 *   1) growthComparison（實際增速 vs 市場預期增速：加速或減速）
 *   2) pricedIn（是否已計入股價定性：priced_in / contested / underpriced / neutral）
 *   3) scenarios（樂觀／基準／悲觀三情景 EPS 與隱含合理價位區間）
 */
function assessPricingAndExpectations({ consensus, segments, fundamentals } = {}) {
  const cons = consensus && consensus.available ? consensus : null;
  const seg = segments && segments.available ? segments : null;
  const fm = (fundamentals && fundamentals.available && fundamentals.metrics) || {};
  if (!cons && !seg) return { available: false };

  const val = (cons && cons.valuation) || {};
  const tgt = (cons && cons.analystTargets) || {};
  const ss = (cons && cons.surpriseSummary) || {};
  const fwd = (cons && cons.forward) || {};
  const fwd0y = fwd['0y'] || fwd['+1y'] || fwd['0q'] || null;
  const fwd0q = fwd['0q'] || null;

  // 1) 實際增速 vs 市場一致預期增速（加速 / 減速 / 持平）
  const actualRevYoyPct = (seg && seg.totalRevenueYoyPct != null)
    ? seg.totalRevenueYoyPct
    : (fm.revenue && fm.revenue.yoy != null ? fix(fm.revenue.yoy, 1) : null);
  const expectedRevYoyPct = fwd0y && fwd0y.revGrowthPct != null
    ? fix(fwd0y.revGrowthPct, 1)
    : (fwd0q && fwd0q.revGrowthPct != null ? fix(fwd0q.revGrowthPct, 1) : null);
  const expectedEpsYoyPct = fwd0y && fwd0y.epsGrowthPct != null
    ? fix(fwd0y.epsGrowthPct, 1)
    : (fwd0q && fwd0q.epsGrowthPct != null ? fix(fwd0q.epsGrowthPct, 1) : null);

  let growthStance = 'unknown';
  let growthLabel = '暫無增速對照';
  let deltaPct = null;
  if (actualRevYoyPct != null && expectedRevYoyPct != null) {
    deltaPct = fix(expectedRevYoyPct - actualRevYoyPct, 1);
    if (deltaPct >= 3) {
      growthStance = 'reaccelerating';
      growthLabel = `市場押注增速加快（預期 +${expectedRevYoyPct}% vs 近期實際 ${actualRevYoyPct >= 0 ? '+' : ''}${actualRevYoyPct}%）`;
    } else if (deltaPct <= -3) {
      growthStance = 'decelerating';
      growthLabel = `市場已提前計入減速（預期 ${expectedRevYoyPct >= 0 ? '+' : ''}${expectedRevYoyPct}% vs 近期實際 +${actualRevYoyPct}%）`;
    } else {
      growthStance = 'steady';
      growthLabel = `市場預期增速與近期大致持平（預期 ${expectedRevYoyPct >= 0 ? '+' : ''}${expectedRevYoyPct}% vs 實際 ${actualRevYoyPct >= 0 ? '+' : ''}${actualRevYoyPct}%）`;
    }
  }

  // 2) 是否已計入股價（Priced-In 檢驗）
  const pe = val.forwardPE;
  const peg = val.pegRatio;
  const up = tgt.upsidePct;
  const disp = tgt.dispersionPct;
  const price = val.price;

  let status = 'neutral';
  let label = '合理定價';
  let rationale = '現行估值與市場一致預期大致匹配，後續走勢取決於業績指引兌現程度。';

  if ((peg != null && peg >= 2.5)
      || (pe != null && pe >= 28 && up != null && up < 5)
      || (up != null && up <= -5)) {
    status = 'priced_in';
    label = '高度計價（容錯率低）';
    const bits = [];
    if (pe != null) bits.push(`遠期 P/E ${pe}x`);
    if (peg != null) bits.push(`PEG ${peg}`);
    if (up != null) bits.push(`距一致目標價空間 ${up >= 0 ? '+' : ''}${up}%`);
    rationale = `${bits.join('、')}，市場已將核心業務增長高度計入股價；即使業績小幅超預期，亦須防範「利好出盡」引發估值回調。`;
  } else if (disp != null && disp >= 45 && (up == null || (up >= 5 && up < 15))) {
    status = 'contested';
    label = '分歧定價（方向待定）';
    rationale = `華爾街目標價區間離散度達 ${disp}%（$${tgt.low}–$${tgt.high}），市場對核心業務增速延續性分歧顯著，業績公布將成為催化分水嶺。`;
  } else if ((peg != null && peg > 0 && peg <= 1.35)
      || (up != null && up >= 15 && (pe == null || pe <= 28))) {
    status = 'underpriced';
    label = '尚未充分計價（具修復空間）';
    const bits = [];
    if (pe != null) bits.push(`遠期 P/E ${pe}x`);
    if (peg != null) bits.push(`PEG ${peg}`);
    if (up != null) bits.push(`距一致目標價隱含空間 +${up}%`);
    rationale = `${bits.join('、')}，若核心引擎維持增長與利潤率韌性，具備業績兌現與估值修復雙重空間。`;
  } else if (pe != null || up != null) {
    const bits = [];
    if (pe != null) bits.push(`遠期 P/E ${pe}x`);
    if (up != null) bits.push(`距一致目標價空間 ${up >= 0 ? '+' : ''}${up}%`);
    rationale = `${bits.join('、')}，整體估值處於中性合理區間，宜以業績指引與分部利潤率變化確認趨勢。`;
  }

  // 3) 業績敏感度三情景推演（樂觀／基準／悲觀，統一口徑以確保嚴格單調）
  const baseEps = (fwd['0y'] && fwd['0y'].epsAvg != null && fwd['0y'].epsAvg > 0)
    ? fwd['0y'].epsAvg
    : ((fwd['+1y'] && fwd['+1y'].epsAvg != null && fwd['+1y'].epsAvg > 0) ? fwd['+1y'].epsAvg : null);

  let scenarios = null;
  if (baseEps != null && price != null && price > 0) {
    const basePx = tgt.mean != null && tgt.mean > 0 ? tgt.mean : fix(price, 2);
    const impliedMultiple = basePx / baseEps;
    const bullEps = fix(baseEps * 1.08, 2);
    const bullPx = fix(bullEps * impliedMultiple * 1.05, 2);
    const bearEps = fix(baseEps * 0.92, 2);
    const bearPx = fix(bearEps * impliedMultiple * 0.92, 2);
    const vs = (p) => fix(((p - price) / price) * 100, 1);

    scenarios = {
      basisPeriod: fwd['0y'] && fwd['0y'].epsAvg != null ? '本財年一致預期' : '下財年一致預期',
      methodology: '以一致目標價隱含倍數與市場一致預測 EPS 作 ±8% 業績敏感度推演（非目標價保證）',
      rows: [
        { key: 'bull', label: '樂觀情景（核心超預期 +8%）', eps: bullEps, impliedPrice: bullPx, vsPricePct: vs(bullPx) },
        { key: 'base', label: '基準情景（符合市場一致預期）', eps: baseEps, impliedPrice: basePx, vsPricePct: vs(basePx) },
        { key: 'bear', label: '悲觀情景（核心失速 −8%）', eps: bearEps, impliedPrice: bearPx, vsPricePct: vs(bearPx) },
      ],
    };
  }

  return {
    available: true,
    growthComparison: {
      actualRevYoyPct,
      expectedRevYoyPct,
      expectedEpsYoyPct,
      deltaPct,
      stance: growthStance,
      label: growthLabel,
    },
    surpriseTrack: ss.quarters > 0 ? {
      quarters: ss.quarters,
      beatCount: ss.beatCount,
      missCount: ss.missCount,
      avgSurprisePct: ss.avgSurprisePct,
    } : null,
    pricedIn: { status, label, rationale },
    scenarios,
  };
}

module.exports = {
  getConsensus,
  parseConsensus,
  assessPricingAndExpectations,
  _clearCache: () => cache.clear(),
};
