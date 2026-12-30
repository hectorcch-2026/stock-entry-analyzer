'use strict';

/**
 * 三池選股引擎（lib/three-pool-screener.js）
 * ============================================================
 * 將選股拆分為三大互不衝突的實戰策略池，並採「兩段式漏斗」：
 *   1. trend    🚀 順勢強勢池（趨勢向上＋貼近買區＋RRG 強勢版塊優先）
 *   2. oversold 🛡️ 急跌錯殺機構承接池（高流動性急跌＋CLV/縮量守底/CMF/RS 確認＋排雷）
 *   3. value    💎 估值預期差修復池（尚未充分計價＋目標空間≥10%＋業績連勝）
 *
 * 第 0 層：Yahoo 批次報價 2–3 秒全母體掃描（解決 500 檔逾時偏誤）
 * 第 1 層：完整技術分析 + 機構承接量價足跡（lib/smart-money.js）
 * 第 2 層：僅對入圍 Top 16 並行補抓財報日曆 + 市場一致預期 + 真假空間評定
 */

const yahoo = require('./yahoo');
const poolMod = require('./pool');
const rrg = require('./rrg');
const rrgService = require('./rrg-service');
const earningsCalendar = require('./earnings-calendar');
const consensus = require('./consensus');
const smartMoney = require('./smart-money');
const { createTtlCache } = require('./ttl-cache');

const RESULT_CACHE = createTtlCache({ ttlMs: 10 * 60 * 1000, maxSize: 30 });

const GICS_TO_ETF = {
  'Information Technology': 'XLK',
  'Financials': 'XLF',
  'Health Care': 'XLV',
  'Consumer Discretionary': 'XLY',
  'Consumer Staples': 'XLP',
  'Energy': 'XLE',
  'Industrials': 'XLI',
  'Materials': 'XLB',
  'Real Estate': 'XLRE',
  'Utilities': 'XLU',
  'Communication Services': 'XLC',
};

const POOL_META = {
  trend: {
    id: 'trend',
    label: '🚀 順勢強勢池',
    desc: '趨勢向上、貼近買區且順應 RRG 領先／改善版塊的動能標的',
    defaultStrongSector: true,
  },
  oversold: {
    id: 'oversold',
    label: '🛡️ 急跌錯殺機構承接池',
    desc: '優質股急跌後出現放量長下影承接、縮量守底或資金底背離的右側低吸標的',
    defaultStrongSector: false,
  },
  value: {
    id: 'value',
    label: '💎 估值預期差修復池',
    desc: '尚未充分計價、具顯著共識目標空間且業績穩健的戴維斯雙擊候選',
    defaultStrongSector: false,
  },
};

function fix(v, d = 2) {
  return v == null || !Number.isFinite(Number(v)) ? null : Number(Number(v).toFixed(d));
}

async function getSectorQuadrants(datasource) {
  const map = {};
  try {
    const mat = await Promise.race([
      rrgService.getMatrix(datasource, { timeframe: 'weekly', benchmarkKey: 'SPY' }).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), 3000)),
    ]);
    if (mat && mat.ok) {
      const built = rrg.buildRRG({
        dates: mat.dates, t: mat.t, rows: mat.rows, benchmarkKey: 'SPY',
        period: rrg.normPeriod(null, 'weekly').value,
        windowBars: rrg.normWindow(null, 'weekly').bars,
        trail: rrg.normTrail(null).value,
        meta: { sectors: rrg.SECTORS },
      });
      if (built && built.ok && Array.isArray(built.points)) {
        for (const p of built.points) {
          map[p.key] = { key: p.key, label: p.label, quadrant: p.quadrant, quadrantLabel: p.quadrantLabel };
        }
      }
    }
  } catch {}
  return map;
}

/**
 * 純函式：第 0 層批次報價預篩與分池評分。
 */
function preFilterCandidates(quotes, { strategyPool, sectorQuadrants = {}, strongSectorOnly = false, limit = 36 }) {
  const scored = [];
  for (const q of quotes || []) {
    if (!q || !q.symbol) continue;
    const sym = String(q.symbol).toUpperCase();
    const px = Number(q.regularMarketPrice);
    const ma50 = Number(q.fiftyDayAverage);
    const ma200 = Number(q.twoHundredDayAverage);
    const vol = Number(q.averageDailyVolume3Month || q.regularMarketVolume || 0);
    const adtv = Number.isFinite(px) && Number.isFinite(vol) ? px * vol : 0;
    const fpe = Number(q.forwardPE);
    const mcap = Number(q.marketCap || 0);
    const dd52 = Number(q.fiftyTwoWeekHighChangePercent); // negative ratio e.g. -0.18

    if (!Number.isFinite(px) || px < 5 || adtv < 15e6) continue;

    const pInfo = poolMod.get ? poolMod.get(sym) : null;
    const gicsSector = (pInfo && pInfo.sector) || null;
    const etfKey = gicsSector ? GICS_TO_ETF[gicsSector] : null;
    const secQ = etfKey && sectorQuadrants[etfKey] ? sectorQuadrants[etfKey] : null;
    const isStrongSector = !!(secQ && (secQ.quadrant === 'leading' || secQ.quadrant === 'improving'));

    if (strongSectorOnly && Object.keys(sectorQuadrants).length > 0 && !isStrongSector) continue;

    let preScore = 0;
    if (strategyPool === 'trend') {
      if (!Number.isFinite(ma200) || px < ma200 * 0.98) continue;
      const dist50 = Number.isFinite(ma50) && ma50 > 0 ? ((px - ma50) / ma50) * 100 : 0;
      // 貼近 50MA 向上回調最佳（-2% 至 +12%）
      if (dist50 < -5 || dist50 > 22) continue;
      preScore = 60 + (isStrongSector ? 20 : 0) + Math.max(0, 15 - Math.abs(dist50 - 3)) + Math.min(10, Math.log10(adtv / 1e6) * 2);
    } else if (strategyPool === 'oversold') {
      const below50 = Number.isFinite(ma50) && ma50 > 0 ? ((px - ma50) / ma50) * 100 : 0;
      const ddPct = Number.isFinite(dd52) ? dd52 * 100 : 0;
      // 須有明顯回調（低於 50MA 至少 4% 或距 52 週高點回撤 ≥ 12%），且具機構流動性
      if (below50 > -4 && ddPct > -12) continue;
      if (adtv < 30e6) continue;
      // 排除崩盤腰斬過深（> -55%）的疑似基本面毀滅股
      if (ddPct < -55) continue;
      preScore = 50 + Math.min(25, Math.abs(Math.min(below50, -4))) + (mcap >= 10e9 ? 15 : 5) + Math.min(10, Math.log10(adtv / 1e6) * 2);
    } else if (strategyPool === 'value') {
      if (!Number.isFinite(fpe) || fpe <= 0 || fpe > 30) continue;
      if (Number.isFinite(ma200) && px < ma200 * 0.85) continue;
      const ddPct = Number.isFinite(dd52) ? dd52 * 100 : 0;
      preScore = 50 + Math.max(0, 30 - fpe) + (ddPct <= -8 && ddPct >= -35 ? 12 : 0) + (isStrongSector ? 8 : 0);
    }

    scored.push({
      symbol: sym,
      preScore,
      sector: gicsSector,
      sectorEtf: etfKey,
      sectorQuadrant: secQ ? secQ.quadrant : null,
      sectorQuadrantLabel: secQ ? secQ.quadrantLabel : null,
    });
  }

  scored.sort((a, b) => b.preScore - a.preScore);
  return scored.slice(0, limit);
}

/**
 * 執行三池選股。
 */
async function runThreePoolScreen(deps, opts = {}) {
  const strategyPool = POOL_META[opts.strategyPool] ? opts.strategyPool : 'trend';
  const meta = POOL_META[strategyPool];
  const market = String(opts.market || 'us').toLowerCase() === 'hk' ? 'hk' : 'us';
  const excludeImminentEarnings = opts.excludeImminentEarnings !== false;
  const strongSectorOnly = opts.strongSectorOnly !== undefined
    ? !!opts.strongSectorOnly
    : meta.defaultStrongSector;
  const limit = Math.max(1, Math.min(30, Number(opts.limit) || 15));

  const cacheKey = `3p:${strategyPool}:${market}:${excludeImminentEarnings ? 1 : 0}:${strongSectorOnly ? 1 : 0}`;
  if (!opts.force) {
    const hit = RESULT_CACHE.get(cacheKey);
    if (hit) return Object.assign({}, hit, { cached: true });
  }

  const t0 = Date.now();
  const { analyzer, datasource } = deps;
  const symbols = Array.isArray(deps.symbols) && deps.symbols.length
    ? deps.symbols
    : poolMod.byMarket(market);

  const notes = [];
  const [sectorQuadrants, spyChart, batchQuotes] = await Promise.all([
    market === 'us' ? getSectorQuadrants(datasource) : Promise.resolve({}),
    datasource && datasource.chart
      ? datasource.chart(market === 'hk' ? '^HSI' : 'SPY', '3mo', '1d').catch(() => null)
      : Promise.resolve(null),
    (deps.quoteBatch || yahoo.quoteBatch)(symbols).catch(() => []),
  ]);

  const spyBars = spyChart && Array.isArray(spyChart.candles) ? spyChart.candles : null;

  // 第 0 層：批次報價預篩
  let candidates = [];
  if (Array.isArray(batchQuotes) && batchQuotes.length > 0) {
    candidates = preFilterCandidates(batchQuotes, {
      strategyPool,
      sectorQuadrants,
      strongSectorOnly: market === 'us' && strongSectorOnly,
      limit: 36,
    });
    notes.push(`第 0 層全母體快篩：檢視 ${batchQuotes.length}/${symbols.length} 檔，挑出 ${candidates.length} 檔進入深度分析`);
  } else {
    // 備援：若批次報價暫不可用，依版塊均勻抽樣 36 檔（避免順序偏誤）
    const step = Math.max(1, Math.floor(symbols.length / 36));
    for (let i = 0; i < symbols.length && candidates.length < 36; i += step) {
      candidates.push({ symbol: symbols[i], preScore: 50 });
    }
    notes.push('批次報價暫時不可用，改採全池均勻抽樣 36 檔分析');
  }

  // 第 1 層：完整技術分析 + 機構量價足跡（併發 6）
  const stage1 = [];
  const concurrency = 6;
  let cursor = 0;
  async function worker() {
    while (cursor < candidates.length) {
      const item = candidates[cursor++];
      try {
        const [data, daily] = await Promise.all([
          analyzer.analyze(item.symbol),
          datasource && datasource.chart ? datasource.chart(item.symbol, '3mo', '1d').catch(() => null) : Promise.resolve(null),
        ]);
        if (!data || !data.meta) continue;
        const bars = daily && Array.isArray(daily.candles) ? daily.candles : [];
        const sm = smartMoney.analyzeSmartMoney(bars, spyBars);
        const snap = data.snapshot || {};
        const bz = data.buyZone || {};
        const price = data.meta.price;
        const distAtr = snap.distMa20Atr != null ? fix(snap.distMa20Atr, 2) : null;
        const rrRatio = bz.riskReward != null ? fix(bz.riskReward, 2) : null;

        // 各池技術與量價過濾
        if (sm.signal === 'distribution') continue;
        if (strategyPool === 'trend') {
          if ((data.score || 0) < 55) continue;
          if (distAtr != null && distAtr > 2.8) continue;
        } else if (strategyPool === 'oversold') {
          const deepEnough = (sm.drawdown20Pct != null && sm.drawdown20Pct <= -6) || (distAtr != null && distAtr <= -0.8);
          if (!deepEnough) continue;
        } else if (strategyPool === 'value') {
          if ((data.score || 0) < 42) continue;
        }

        const pInfo = poolMod.get ? poolMod.get(item.symbol) : null;
        const secName = item.sector || (pInfo && pInfo.sector) || null;
        const etfKey = item.sectorEtf || (secName ? GICS_TO_ETF[secName] : null);
        const secQ = etfKey && sectorQuadrants[etfKey] ? sectorQuadrants[etfKey] : null;

        stage1.push({
          symbol: item.symbol,
          name: data.meta.name || item.symbol,
          price: fix(price, 2),
          changePct: fix(data.meta.changePercent, 2),
          currency: data.meta.currency || (market === 'hk' ? 'HKD' : 'USD'),
          score: Math.round(data.score || 0),
          aiScore: Math.round(data.score || 0),
          distAtr,
          atrPct: snap.atrPct != null ? fix(snap.atrPct, 2) : null,
          rrRatio,
          zoneLower: fix(bz.lower, 2),
          zoneUpper: fix(bz.upper, 2),
          zoneStop: fix(bz.stopLoss, 2),
          zoneTarget: fix(bz.target, 2),
          sector: secName,
          sectorEtf: etfKey,
          sectorQuadrant: secQ ? secQ.quadrant : null,
          sectorQuadrantLabel: secQ ? secQ.quadrantLabel : null,
          smartMoney: sm,
        });
      } catch {
        // 單檔失敗跳過
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  // 第 1 層初排，取 Top 16 進入第 2 層深度補全
  stage1.sort((a, b) => {
    if (strategyPool === 'oversold') {
      return (b.smartMoney.institutionalScore - a.smartMoney.institutionalScore) || (b.score - a.score);
    }
    return (b.score - a.score) || ((b.rrRatio || 0) - (a.rrRatio || 0));
  });
  const topForEnrich = stage1.slice(0, 16);

  // 第 2 層：並行補抓財報日曆 + Yahoo 一致預期 + 真假空間評定（上限 3 秒）
  let excludedEarnings = 0;
  const enriched = [];
  await Promise.all(topForEnrich.map(async (row) => {
    const [earn, cons] = await Promise.all([
      Promise.race([
        earningsCalendar.getUpcoming(row.symbol).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 2800)),
      ]),
      Promise.race([
        consensus.getConsensus(row.symbol, { spotPrice: row.price }).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 2800)),
      ]),
    ]);

    const isImminent = !!(earn && earn.available && !earn.estimated
      && earn.tradingDaysUntil != null && earn.tradingDaysUntil >= 0 && earn.tradingDaysUntil <= 5);
    if (excludeImminentEarnings && isImminent) {
      excludedEarnings++;
      return;
    }

    const gap = consensus.assessPricingAndExpectations({ consensus: cons });
    const uq = smartMoney.assessUpsideQuality({
      price: row.price,
      techTarget: row.zoneTarget,
      riskReward: row.rrRatio,
      consensus: cons,
      expectationGap: gap,
      earnings: earn,
      smartMoney: row.smartMoney,
      sectorQuadrant: row.sectorQuadrant,
    });

    // 估值池二次過濾：剔除已高度計價或無顯著空間標的
    if (strategyPool === 'value') {
      if (gap && gap.available && gap.pricedIn && gap.pricedIn.status === 'priced_in') return;
      if (uq.effectiveUpsidePct != null && uq.effectiveUpsidePct < 8) return;
    }

    // 計算各池最終綜合排序分
    const effUp = uq.effectiveUpsidePct != null ? Math.max(-10, Math.min(50, uq.effectiveUpsidePct)) : 8;
    let poolRankScore = row.score;
    if (strategyPool === 'trend') {
      poolRankScore = row.score * 0.65 + effUp * 0.8 + (row.sectorQuadrant === 'leading' ? 8 : 0);
    } else if (strategyPool === 'oversold') {
      poolRankScore = row.smartMoney.institutionalScore * 0.6 + effUp * 0.9 + (uq.qualityCode === 'oversold_rebound' ? 12 : 0);
    } else if (strategyPool === 'value') {
      poolRankScore = effUp * 1.4 + row.score * 0.45 + (gap && gap.pricedIn && gap.pricedIn.status === 'underpriced' ? 12 : 0);
    }
    if (uq.qualityCode === 'fake_upside') poolRankScore -= 25;

    enriched.push(Object.assign({}, row, {
      poolRankScore: fix(poolRankScore, 1),
      earnings: earn && earn.available ? {
        nextDate: earn.nextDate,
        tradingDaysUntil: earn.tradingDaysUntil,
        estimated: !!earn.estimated,
        risk: earn.risk,
      } : null,
      pricedIn: gap && gap.available ? gap.pricedIn : null,
      consensusSummary: cons && cons.available ? {
        forwardPE: cons.valuation && cons.valuation.forwardPE,
        pegRatio: cons.valuation && cons.valuation.pegRatio,
        targetMean: cons.analystTargets && cons.analystTargets.mean,
        upsidePct: cons.analystTargets && cons.analystTargets.upsidePct,
        beatCount: cons.surpriseSummary && cons.surpriseSummary.beatCount,
        quarters: cons.surpriseSummary && cons.surpriseSummary.quarters,
      } : null,
      upsideQuality: uq,
    }));
  }));

  enriched.sort((a, b) => (b.poolRankScore || 0) - (a.poolRankScore || 0));
  const finalRows = enriched.slice(0, limit);

  if (excludedEarnings > 0) {
    notes.push(`已自動避開 ${excludedEarnings} 檔 5 個交易日內發布業績之標的`);
  }

  const out = {
    ok: true,
    strategyPool,
    poolMeta: meta,
    market,
    opts: { strategyPool, market, excludeImminentEarnings, strongSectorOnly, limit },
    rows: finalRows,
    picks: finalRows.slice(0, 3),
    stats: {
      pool: symbols.length,
      preFiltered: candidates.length,
      checked: stage1.length,
      enriched: topForEnrich.length,
      excludedEarnings,
      returned: finalRows.length,
      elapsedMs: Date.now() - t0,
      notes,
    },
    generatedAt: new Date().toISOString(),
  };

  if (finalRows.length > 0) RESULT_CACHE.set(cacheKey, out);
  return out;
}

module.exports = {
  runThreePoolScreen,
  preFilterCandidates,
  POOL_META,
  GICS_TO_ETF,
  _clearCache: () => RESULT_CACHE.clear(),
};
