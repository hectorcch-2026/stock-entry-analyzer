'use strict';

/**
 * 委員會伺服器端上下文組裝與 K 線圖產出（由 server.js 抽出）
 * ============================================================
 */

const committeeChart = require('./chart');
const signalBundle = require('../signal-bundle');

function safe(fn, fallback) {
  try {
    const v = fn();
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

/**
 * 由 analyzer.analyze() 結果組裝委員會需要的量化上下文。
 */
function buildServerQuantContext(d) {
  const snap = d.snapshot || {};
  const levels = d.levels || {};
  const price = Number(d.meta && d.meta.price);

  const mas = (Array.isArray(snap.mas) ? snap.mas : []).map((m) => {
    const v = Number(m.value);
    let dist = Number(m.distancePct);
    if (!isFinite(dist) && isFinite(v) && isFinite(price) && price > 0) {
      dist = ((price - v) / v) * 100;
    }
    return {
      period: m.period,
      label: m.label || ('MA' + m.period),
      value: isFinite(v) ? v : null,
      distancePct: isFinite(dist) ? Math.round(dist * 100) / 100 : null,
      slopePct: isFinite(Number(m.slopePct)) ? Math.round(Number(m.slopePct) * 100) / 100 : null,
    };
  });

  const sup = (Array.isArray(levels.supports) ? levels.supports : [])
    .slice(0, 5).map((s) => ({ price: Number(s.price), touches: Number(s.touches) || 0 }));
  const res = (Array.isArray(levels.resistances) ? levels.resistances : [])
    .slice(0, 5).map((s) => ({ price: Number(s.price), touches: Number(s.touches) || 0 }));

  let signals = { peakCount: 0, troughCount: 0, bias: null, risk: null, lastPeak: null, lastTrough: null };
  const daily = safe(() => (d.series && d.series.daily) || [], []);

  if (signalBundle && typeof signalBundle.build === 'function' && daily.length > 20) {
    const bundle = safe(() => signalBundle.build(daily, { symbol: d.meta && d.meta.symbol }), null);
    if (bundle) {
      const peaks = Array.isArray(bundle.peaks) ? bundle.peaks : [];
      const troughs = Array.isArray(bundle.troughs) ? bundle.troughs : [];
      signals = {
        peakCount: peaks.length,
        troughCount: troughs.length,
        bias: (bundle.bias && (bundle.bias.side || bundle.bias)) || null,
        risk: (bundle.risk && (bundle.risk.level || bundle.risk)) || null,
        lastPeak: peaks.length ? {
          date: peaks[peaks.length - 1].date || peaks[peaks.length - 1].t || null,
          price: peaks[peaks.length - 1].price || peaks[peaks.length - 1].c || null,
          stage: peaks[peaks.length - 1].stage || null,
        } : null,
        lastTrough: troughs.length ? {
          date: troughs[troughs.length - 1].date || troughs[troughs.length - 1].t || null,
          price: troughs[troughs.length - 1].price || troughs[troughs.length - 1].c || null,
          stage: troughs[troughs.length - 1].stage || null,
        } : null,
      };
      if (signals.bias && typeof signals.bias === 'object') {
        signals.bias = signals.bias.side || signals.bias.code || null;
      }
      if (signals.risk && typeof signals.risk === 'object') {
        signals.risk = signals.risk.level || signals.risk.code || null;
      }
    }
  }

  const fvg = [];
  const adv = safe(() => (d.advancedTools && d.advancedTools.fvg) || null, null);
  const gaps = adv && (Array.isArray(adv.gaps) ? adv.gaps : (Array.isArray(adv.zones) ? adv.zones : []));
  if (Array.isArray(gaps)) {
    for (const g of gaps.slice(-6)) {
      const low = Number(g.low != null ? g.low : g.bottom);
      const high = Number(g.high != null ? g.high : g.top);
      if (!isFinite(low) || !isFinite(high)) continue;
      fvg.push({ low, high, side: g.side === 'bear' || g.type === 'bear' ? 'bear' : 'bull' });
    }
  }

  return {
    meta: {
      symbol: d.meta && d.meta.symbol,
      name: d.meta && (d.meta.name || d.meta.shortName),
      price: isFinite(price) ? price : null,
      currency: d.meta && d.meta.currency,
      changePercent: Number(d.meta && d.meta.changePercent) || null,
      dayHigh: Number(d.meta && d.meta.dayHigh) || null,
      dayLow: Number(d.meta && d.meta.dayLow) || null,
      volume: Number(d.meta && d.meta.volume) || null,
    },
    snapshot: {
      rsi: isFinite(Number(snap.rsi)) ? Number(snap.rsi) : null,
      atr: isFinite(Number(snap.atr)) ? Number(snap.atr) : null,
      atrPct: isFinite(Number(snap.atrPct)) ? Number(snap.atrPct) : null,
      macd: isFinite(Number(snap.macd)) ? Number(snap.macd) : null,
    },
    mas,
    supports: sup.filter((x) => isFinite(x.price)),
    resistances: res.filter((x) => isFinite(x.price)),
    signals,
    fvg,
    news: { loaded: false, bull: [], bear: [], sentiment: null, focus: null },
  };
}

/**
 * 後端產生委員會用的 K 線 PNG（純 base64，不含 data: 前綴）。
 */
function buildServerChart(symbol, d) {
  try {
    const daily = (d && d.series && Array.isArray(d.series.daily)) ? d.series.daily : [];
    if (daily.length < 20) return null;

    const bars = 120;
    const view = daily.slice(-bars);
    const offset = daily.length - view.length;
    const toLocal = (arr) => (Array.isArray(arr) ? arr : [])
      .map((p) => {
        const abs = Number(p.index != null ? p.index : p.i);
        if (!isFinite(abs)) return null;
        const local = abs - offset;
        if (local < 0 || local >= view.length) return null;
        return { index: local, price: Number(p.price != null ? p.price : p.c) };
      })
      .filter(Boolean);

    let peaks = [];
    let troughs = [];
    if (signalBundle && typeof signalBundle.build === 'function') {
      const bundle = signalBundle.build(daily, { symbol });
      if (bundle) {
        peaks = toLocal(bundle.peaks);
        troughs = toLocal(bundle.troughs);
      }
    }

    const levels = (d && d.levels) || {};
    const png = committeeChart.renderCommitteeChart({
      symbol: String(symbol || '').replace(/\.HK$/i, ''),
      candles: view,
      bars: view.length,
      peaks,
      troughs,
      supports: (Array.isArray(levels.supports) ? levels.supports : []).slice(0, 3),
      resistances: (Array.isArray(levels.resistances) ? levels.resistances : []).slice(0, 3),
    });

    return png && png.length ? png.toString('base64') : null;
  } catch {
    return null;
  }
}

module.exports = { buildServerQuantContext, buildServerChart };
