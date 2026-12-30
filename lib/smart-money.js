'use strict';

/**
 * 機構承接量價足跡與真假空間評定引擎（lib/smart-money.js）
 * ============================================================
 * 純計算模組（零網路 I/O），供三池選股引擎（順勢強勢／急跌錯殺機構承接／
 * 估值預期差修復）與個股分析共用。
 *
 * 量化 4 個機構吸籌 vs 散戶接飛刀足跡：
 *   1. CLV（收盤位置係數）× 量比：區分「放量承接 (Stopping Volume)」與「放量派發」
 *   2. 縮量守底測試（Wyckoff Secondary Test）：放量恐慌日後縮量不破前低
 *   3. CMF(20) 資金流與資金底背離（Chaikin Money Flow）
 *   4. 相對大盤抗跌度（5D RS）與 Beta 錯殺 vs Alpha 獨跌歸因
 */

const fix = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Number(v.toFixed(d)));

function normBar(b) {
  if (!b || typeof b !== 'object') return null;
  const high = Number(b.high != null ? b.high : b.h);
  const low = Number(b.low != null ? b.low : b.l);
  const close = Number(b.close != null ? b.close : b.c);
  const volume = Number(b.volume != null ? b.volume : (b.v != null ? b.v : 0));
  if (!Number.isFinite(close)) return null;
  return {
    date: b.date || (b.t ? new Date(b.t).toISOString().slice(0, 10) : null),
    high: Number.isFinite(high) ? high : close,
    low: Number.isFinite(low) ? low : close,
    close,
    volume: Number.isFinite(volume) ? volume : 0,
  };
}

function calcClv(b) {
  if (!b || !Number.isFinite(b.high) || !Number.isFinite(b.low) || !Number.isFinite(b.close)) return null;
  const span = b.high - b.low;
  if (span <= 1e-9) return 0.5;
  return Math.max(0, Math.min(1, (b.close - b.low) / span));
}

function calcCmf(slice) {
  let num = 0;
  let den = 0;
  for (const b of slice) {
    if (!b || !Number.isFinite(b.volume) || b.volume <= 0) continue;
    const span = (b.high || 0) - (b.low || 0);
    const mfm = span > 1e-9 ? (((b.close - b.low) - (b.high - b.close)) / span) : 0;
    num += mfm * b.volume;
    den += b.volume;
  }
  return den > 0 ? num / den : null;
}

/**
 * 分析單檔股票近 20–30 日的機構量價足跡。
 * @param {Array<object>} rawBars  日線 OHLCV（支援 {open,high,low,close,volume} 與 {o,h,l,c,v}）
 * @param {Array<object>} [rawBenchBars] 大盤基準日線（如 SPY），用於 Beta vs Alpha 歸因
 */
function analyzeSmartMoney(rawBars, rawBenchBars = null) {
  const bars = Array.isArray(rawBars) ? rawBars.map(normBar).filter(Boolean) : [];
  if (bars.length < 20) {
    return { available: false, signal: 'neutral', label: '—', institutionalScore: 0, isOversoldCandidate: false };
  }
  const benchmarkBars = Array.isArray(rawBenchBars) ? rawBenchBars.map(normBar).filter(Boolean) : null;

  const n = bars.length;
  const latest = bars[n - 1];
  const recent20 = bars.slice(n - 20);
  const avgVol20 = recent20.reduce((s, b) => s + (Number(b.volume) || 0), 0) / recent20.length;

  const clv = calcClv(latest);
  const volRatio = avgVol20 > 0 ? (Number(latest.volume) || 0) / avgVol20 : null;

  // 近 20 日高點至現價回撤（負值 %）
  let peak20 = -Infinity;
  for (const b of recent20) {
    if (Number.isFinite(b.high) && b.high > peak20) peak20 = b.high;
  }
  const drawdown20Pct = (peak20 > 0 && Number.isFinite(latest.close))
    ? fix(((latest.close - peak20) / peak20) * 100, 1) : null;

  // 1) 偵測近 6 個交易日內的「恐慌出清 / 放量承接 (Stopping Volume)」與「放量派發」
  let stoppingVolume = null;
  let distributionWarn = null;
  const lookbackStart = Math.max(1, n - 6);
  for (let i = n - 1; i >= lookbackStart; i--) {
    const b = bars[i];
    const bClv = calcClv(b);
    const bVr = avgVol20 > 0 ? (Number(b.volume) || 0) / avgVol20 : null;
    if (bVr == null || bClv == null) continue;
    if (!stoppingVolume && bVr >= 1.65 && bClv >= 0.58) {
      stoppingVolume = {
        found: true,
        idx: i,
        daysAgo: (n - 1) - i,
        date: b.date || null,
        low: fix(b.low, 2),
        volRatio: fix(bVr, 2),
        clv: fix(bClv, 2),
      };
    }
    if (!distributionWarn && i >= n - 3 && bVr >= 1.75 && bClv <= 0.25) {
      distributionWarn = {
        found: true,
        date: b.date || null,
        volRatio: fix(bVr, 2),
        clv: fix(bClv, 2),
      };
    }
  }

  // 2) 威科夫縮量守底確認（恐慌日後 1–5 天內縮量且收盤不破恐慌日低點）
  let wyckoffTest = { passed: false, holdLow: null, dryUpRatio: null };
  if (stoppingVolume && stoppingVolume.daysAgo >= 1 && stoppingVolume.daysAgo <= 5) {
    const after = bars.slice(stoppingVolume.idx + 1);
    const held = after.every((b) => Number.isFinite(b.close) && b.close >= stoppingVolume.low * 0.99);
    const avgAfterVol = after.reduce((s, b) => s + (Number(b.volume) || 0), 0) / after.length;
    const dryUpRatio = avgVol20 > 0 ? avgAfterVol / avgVol20 : null;
    if (held && dryUpRatio != null && dryUpRatio <= 0.9) {
      wyckoffTest = {
        passed: true,
        holdLow: stoppingVolume.low,
        dryUpRatio: fix(dryUpRatio, 2),
      };
    }
  }

  // 3) CMF(20) 資金流與資金底背離
  const cmf20 = calcCmf(recent20);
  const prevCmf = n >= 30 ? calcCmf(bars.slice(n - 30, n - 10)) : null;
  let low5 = Infinity;
  for (const b of bars.slice(n - 5)) if (Number.isFinite(b.low) && b.low < low5) low5 = b.low;
  let lowPrev15 = Infinity;
  for (const b of bars.slice(n - 20, n - 5)) if (Number.isFinite(b.low) && b.low < lowPrev15) lowPrev15 = b.low;
  const cmfDivergence = !!(cmf20 != null && prevCmf != null && low5 < lowPrev15 && cmf20 > prevCmf + 0.04);

  // 4) 5 日／10 日相對大盤抗跌度（RS）與 Beta 錯殺 vs Alpha 獨跌歸因
  let rs5d = null;
  let dropAttribution = 'normal';
  if (Array.isArray(benchmarkBars) && benchmarkBars.length >= 11 && n >= 11) {
    const bn = benchmarkBars.length;
    const s5 = ((bars[n - 1].close - bars[n - 6].close) / bars[n - 6].close) * 100;
    const b5 = ((benchmarkBars[bn - 1].close - benchmarkBars[bn - 6].close) / benchmarkBars[bn - 6].close) * 100;
    const s10 = ((bars[n - 1].close - bars[n - 11].close) / bars[n - 11].close) * 100;
    const b10 = ((benchmarkBars[bn - 1].close - benchmarkBars[bn - 11].close) / benchmarkBars[bn - 11].close) * 100;
    if (Number.isFinite(s5) && Number.isFinite(b5)) rs5d = fix(s5 - b5, 1);
    if (Number.isFinite(s10) && Number.isFinite(b10) && s10 <= -8) {
      if (b10 <= -2.5) dropAttribution = 'beta_selloff';
      else if (b10 >= -1.0) dropAttribution = 'alpha_drop';
    }
  }

  // 綜合訊號與機構承接分數（0–100）
  let signal = 'neutral';
  let label = '常態量價';
  let score = 45;

  if (distributionWarn && !wyckoffTest.passed) {
    signal = 'distribution';
    label = '⚠️ 放量派發';
    score = 15;
  } else if (wyckoffTest.passed) {
    signal = 'wyckoff_confirmed';
    label = '🟢 縮量守底確認';
    score = 92;
  } else if (stoppingVolume) {
    signal = 'stopping_volume';
    label = '🟢 放量長下影承接';
    score = 78;
  } else if (cmfDivergence) {
    signal = 'cmf_divergence';
    label = '🟢 資金底背離';
    score = 74;
  } else if (rs5d != null && rs5d >= 2.5 && drawdown20Pct != null && drawdown20Pct <= -6) {
    signal = 'rs_resilient';
    label = '🟡 相對大盤抗跌';
    score = 68;
  } else if (cmf20 != null && cmf20 >= 0.1) {
    score = 60;
    label = '溫和淨流入';
  }

  if (dropAttribution === 'beta_selloff') score = Math.min(100, score + 6);
  if (dropAttribution === 'alpha_drop') score = Math.max(0, score - 18);

  const isOversoldCandidate = !!(
    drawdown20Pct != null && drawdown20Pct <= -8
    && signal !== 'distribution'
    && (wyckoffTest.passed || stoppingVolume || cmfDivergence || (rs5d != null && rs5d >= 2.0))
  );

  return {
    available: true,
    clv: fix(clv, 2),
    volRatio: fix(volRatio, 2),
    drawdown20Pct,
    cmf20: fix(cmf20, 3),
    cmfDivergence,
    stoppingVolume: stoppingVolume || { found: false },
    distributionWarn: distributionWarn || { found: false },
    wyckoffTest,
    rs5d,
    dropAttribution,
    signal,
    label,
    institutionalScore: Math.round(score),
    isOversoldCandidate,
  };
}

/**
 * 結合技術空間、市場一致目標空間、計價狀態、業績驚喜、財報風險與機構量價足跡，
 * 區分「真空間」與「假空間（價值陷阱／高度計價）」。
 */
function assessUpsideQuality({
  price,
  techTarget,
  riskReward,
  consensus,
  expectationGap,
  earnings,
  smartMoney,
  sectorQuadrant,
} = {}) {
  const techUpsidePct = (Number.isFinite(price) && price > 0 && Number.isFinite(techTarget))
    ? fix(((techTarget - price) / price) * 100, 1) : null;
  const cons = consensus && consensus.available ? consensus : null;
  const tgt = cons && cons.analystTargets ? cons.analystTargets : null;
  const ss = cons && cons.surpriseSummary ? cons.surpriseSummary : null;
  const consensusUpsidePct = tgt && tgt.upsidePct != null ? fix(tgt.upsidePct, 1) : null;
  const gap = expectationGap && expectationGap.available ? expectationGap : null;
  const piStatus = gap && gap.pricedIn ? gap.pricedIn.status : null;
  const sm = smartMoney && smartMoney.available ? smartMoney : null;

  const fakeReasons = [];
  const catalysts = [];

  if (sm && sm.signal === 'distribution') fakeReasons.push('近期放量派發');
  if (sm && sm.dropAttribution === 'alpha_drop') fakeReasons.push('個股獨跌防基本面爆雷');
  if (ss && ss.quarters >= 2 && ss.missCount >= 2) fakeReasons.push(`近 ${ss.quarters} 季 ${ss.missCount} 次不及預期`);
  if (tgt && tgt.dispersionPct != null && tgt.dispersionPct >= 55) fakeReasons.push('分析師目標價分歧過大');
  if (earnings && earnings.available && !earnings.estimated && earnings.tradingDaysUntil != null && earnings.tradingDaysUntil >= 0 && earnings.tradingDaysUntil <= 5) {
    fakeReasons.push(`${earnings.tradingDaysUntil} 個交易日內業績公布`);
  }

  if (sectorQuadrant === 'leading' || sectorQuadrant === 'improving') catalysts.push('版塊資金領先');
  if (ss && ss.quarters >= 3 && ss.beatCount >= 3) catalysts.push(`近 ${ss.quarters} 季 ${ss.beatCount} 季超預期`);
  if (sm && (sm.signal === 'wyckoff_confirmed' || sm.signal === 'stopping_volume' || sm.signal === 'cmf_divergence')) {
    catalysts.push(sm.label.replace(/^[^\u4e00-\u9fffA-Za-z]+/, ''));
  }
  if (piStatus === 'underpriced') catalysts.push('尚未充分計價');

  // 有效上升空間：技術與共識雙基準取保守加權；若觸發假空間警示則打折 35%
  let rawUpside = null;
  if (techUpsidePct != null && consensusUpsidePct != null) {
    rawUpside = fix(Math.min(techUpsidePct, consensusUpsidePct) * 0.6 + Math.max(techUpsidePct, consensusUpsidePct) * 0.4, 1);
  } else {
    rawUpside = consensusUpsidePct != null ? consensusUpsidePct : techUpsidePct;
  }
  const effectiveUpsidePct = rawUpside != null
    ? fix(fakeReasons.length > 0 ? rawUpside * 0.65 : rawUpside, 1) : null;

  let qualityCode = 'neutral';
  let qualityLabel = '⚪ 中性空間';
  if (fakeReasons.length >= 2 || (sm && sm.signal === 'distribution')) {
    qualityCode = 'fake_upside';
    qualityLabel = '⚠️ 假空間警示';
  } else if (piStatus === 'priced_in') {
    qualityCode = 'priced_in';
    qualityLabel = '🔴 高度計價';
  } else if (sm && sm.isOversoldCandidate && fakeReasons.length === 0) {
    qualityCode = 'oversold_rebound';
    qualityLabel = '🛡️ 錯殺承接';
  } else if ((effectiveUpsidePct != null && effectiveUpsidePct >= 12) && catalysts.length >= 1 && fakeReasons.length === 0) {
    qualityCode = 'high_conviction';
    qualityLabel = '🟢 真空間';
  } else if (fakeReasons.length === 1) {
    qualityCode = 'caution';
    qualityLabel = '🟡 空間附條件';
  }

  const oneLineReason = fakeReasons.length
    ? `警示：${fakeReasons.slice(0, 2).join('、')}`
    : (catalysts.length ? `驅動：${catalysts.slice(0, 2).join('＋')}` : '常態結構觀察');

  return {
    techUpsidePct,
    consensusUpsidePct,
    effectiveUpsidePct,
    riskReward: fix(riskReward, 2),
    qualityCode,
    qualityLabel,
    catalysts,
    fakeReasons,
    oneLineReason,
  };
}

module.exports = {
  analyzeSmartMoney,
  assessUpsideQuality,
};
