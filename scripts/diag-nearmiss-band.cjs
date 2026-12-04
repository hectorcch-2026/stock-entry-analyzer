#!/usr/bin/env node
'use strict';

/**
 * 準命中門檻校準：今天每檔 VCP/HTF 各「差幾條」？
 *
 * near-miss 只列「差一條」時今天為 0。這支要回答：
 * 差 2 條、3 條各有幾檔？藉此判斷門檻該放寬到幾條
 * 才既能給出候選、又不至於變成雜訊。
 *
 * 同時列出「各條件今天在母體上的通過率」—— 找出真正的瓶頸條件。
 */

const pool = require('../lib/pool');
const analyzer = require('../lib/analyzer');
const pc = require('../lib/pattern-core');

(async () => {
  const symbols = pool.all();
  const D = pc.PATTERN_DEFAULTS;

  const failDist = { VCP: {}, HTF: {} };
  const condFail = { VCP: {}, HTF: {} };
  const condTotal = { VCP: 0, HTF: 0 };
  const bandHits = { VCP: {}, HTF: {} };
  const examples = { VCP: [], HTF: [] };
  let scanned = 0;

  for (const sym of symbols) {
    let raw = null;
    try { raw = await analyzer.datasource.chartWithAdj(sym, '2y', '1d'); } catch (e) { continue; }
    const candles = analyzer.applyAdjSafe(raw).candles;
    if (!candles.length) continue;

    const full = pc.cleanBars(candles, D).bars;
    if (!full || !full.length) continue;
    scanned += 1;

    /* 建 ctx：直接借用 scanLatest 內部會用的欄位（透過一次呼叫取得 gate） */
    const res = pc.scanLatest(candles, {});
    if (!res.ok || !res.gate || !res.gate.trend || !res.gate.trend.ok) continue;

    const ctx = buildCtx(full, D);
    const n = full.length;
    const t = n - 1;

    for (const type of ['VCP', 'HTF']) {
      const ev = type === 'VCP'
        ? pc._internals.evalVCP(full, t, ctx, D)
        : pc._internals.evalHTF(full, t, ctx, D);
      const failed = ev.conds.filter((c) => !c.pass);
      const f = failed.length;
      failDist[type][f] = (failDist[type][f] || 0) + 1;
      bandHits[type][f] = (bandHits[type][f] || 0) + 1;
      condTotal[type] += 1;
      for (const c of failed) condFail[type][c.key] = (condFail[type][c.key] || 0) + 1;
      if (f === 1 && examples[type].length < 12) {
        examples[type].push(sym + ' 缺 ' + failed[0].label);
      }
      if (f === 2 && examples[type].length < 12) {
        examples[type].push(sym + ' 缺 2：' + failed.map((c) => c.label).join(' + '));
      }
    }
  }

  console.log('');
  console.log('=== 準命中門檻校準（通過趨勢濾網的 ' + scanned + ' 檔）===');
  console.log('');

  for (const type of ['VCP', 'HTF']) {
    console.log('── ' + type + '：差 N 條的分佈 ──');
    const keys = Object.keys(failDist[type]).map(Number).sort((a, b) => a - b);
    let cum = 0;
    for (const k of keys) {
      cum += failDist[type][k];
      console.log('  差 ' + k + ' 條：' + String(failDist[type][k]).padStart(4)
        + ' 檔   累計差<=' + k + '：' + cum);
    }
    console.log('  （0 條＝完整命中）');
    console.log('  各條件今日失敗次數：');
    const cf = Object.entries(condFail[type]).sort((a, b) => b[1] - a[1]);
    for (const [k, v] of cf) {
      const pct = (v / condTotal[type] * 100).toFixed(0);
      console.log('    ' + k.padEnd(16) + String(v).padStart(4) + ' 次 (' + pct + '%)');
    }
    console.log('');
  }

  console.log('=== 差 1–2 條的樣本 ===');
  for (const type of ['VCP', 'HTF']) {
    console.log(type + ':');
    if (!examples[type].length) console.log('  （無）');
    for (const e of examples[type]) console.log('  ' + e);
  }
  console.log('');
})().catch((e) => { console.error(e); process.exit(1); });

/* 複製 scanPatterns/scanLatest 建 ctx 的最小邏輯（不改動原始碼） */
function buildCtx(full, D) {
  const closes = full.map((b) => b.c);
  const vols = full.map((b) => b.v);
  return {
    closes,
    vols,
    volMa20: pc.sma(vols, 20),
    volMa50: pc.sma(vols, 50),
    ema20: pc.ema(closes, D.pullbackEmaPeriod),
    atr14: pc.atr(full, 14),
    atr5: pc.atr(full, 5),
    atr20: pc.atr(full, 20),
    newHigh252Prefix: buildNewHigh(full, D.vcpHighWindow),
  };
}

function buildNewHigh(full, win) {
  const n = full.length;
  const out = new Array(n + 1).fill(0);
  const highs = full.map((b) => b.h);
  let isNew = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (i < win - 1) continue;
    let mx = -Infinity;
    for (let k = i - win + 1; k <= i; k++) if (highs[k] > mx) mx = highs[k];
    if (highs[i] >= mx) isNew[i] = 1;
  }
  for (let i = 0; i < n; i++) out[i + 1] = out[i] + isNew[i];
  return out;
}
