#!/usr/bin/env node
'use strict';

/**
 * VCP 不可命中的「致命組合」定位
 * ================================
 *
 * 已知：VCP 在 495 檔 × 2 年資料上**從未命中**，但把門檻全放寬到
 * 「只要求放量突破」時可命中 2320 次。所以是**某一組條件的交集**
 * 在真實資料上不可能同時成立。
 *
 * 這支工具做**逐條加入（incremental）**測試：從最寬鬆開始，
 * 一條一條把門檻收回 v3.0 規範值，看命中數在哪一步崩到 0。
 * 崩掉的那一條，就是致命條件。
 *
 * 方法論上的重點：每次只動一條，其他保持最寬鬆。這樣「崩掉」
 * 才能歸因到剛收回的那一條，而不是一組交互作用。
 *
 * 用法：node scripts/diag-vcp-critical.cjs [檔數]
 */

const pool = require('../lib/pool');
const PC = require('../lib/pattern-core');
const ds = require('../lib/datasource');

const LIMIT = Number(process.argv[2] || 0) || 0;
const D = PC.PATTERN_DEFAULTS;

function pad(s, n) { s = String(s == null ? '—' : s); while (s.length < n) s += ' '; return s; }
function padL(s, n) { s = String(s == null ? '—' : s); while (s.length < n) s = ' ' + s; return s; }

(async () => {
  let symbols = pool.byMarket ? pool.byMarket('us') : pool.all();
  if (LIMIT > 0) symbols = symbols.slice(0, LIMIT);

  console.log('');
  console.log('=== VCP 致命條件定位（逐條收回） ===');
  console.log('母體 ' + symbols.length + ' 檔 · 掃全序列 · requireTrend=false');
  console.log('');

  const datasets = [];
  let idx = 0, skipped = 0;
  async function w() {
    for (;;) {
      const i = idx++;
      if (i >= symbols.length) return;
      try {
        const raw = await ds.chartWithAdj(symbols[i], '2y', '1d');
        const c = PC.cleanBars((raw && raw.candles) || [], null);
        if (c.reason) { skipped += 1; continue; }
        datasets.push(c.bars);
      } catch (e) { skipped += 1; }
    }
  }
  await Promise.all(Array.from({ length: 8 }, w));
  console.log('可用 ' + datasets.length + ' 檔 · 跳過 ' + skipped);
  console.log('');

  /* 最寬鬆的起始：所有 VCP 門檻放開，只留「突破前 10 根高點」 */
  const LOOSE = {
    vcpAtrPctMax: 99,
    vcpRangePctMax: 99,
    vcpDryUpCount: 0,
    vcpVolExpansion: 0,
    vcpHighRecent: 99999,
    vcpUpperWickMax: 1,
  };

  /**
   * 逐條收回順序。
   * 每一項 = [標籤, 要覆寫的鍵]。
   * 累積套用（前面已收回的保持收回），這樣才是「逐步收緊」。
   */
  const steps = [
    ['開始：只要求突破前 10 根高點', {}],
    ['＋ 量能 ≥ 1.2×（先給一個寬鬆量能）', { vcpVolExpansion: 1.2 }],
    ['＋ 上影線 ≤ 40%', { vcpUpperWickMax: D.vcpUpperWickMax }],
    ['＋ ATR% ≤ 3.5%', { vcpAtrPctMax: D.vcpAtrPctMax }],
    ['＋ 10 日區間 ≤ 12%', { vcpRangePctMax: D.vcpRangePctMax }],
    ['＋ 252 日新高需在 60 日內', { vcpHighRecent: D.vcpHighRecent }],
    ['＋ 量能收緊到 1.8×', { vcpVolExpansion: D.vcpVolExpansion }],
    ['＋ 量能枯竭 3/5 日 < 0.6×', { vcpDryUpCount: D.vcpDryUpCount }],
  ];

  const accum = Object.assign({}, LOOSE);
  console.log('─'.repeat(74));
  console.log(pad('步驟（累積收緊）', 40) + padL('VCP 命中', 10) + padL('相對前步', 10));
  console.log('─'.repeat(74));

  let prev = null;
  for (const [label, over] of steps) {
    Object.assign(accum, over);
    const cfg = Object.assign({}, D, accum);
    let n = 0;
    for (const bars of datasets) {
      const r = PC.scanPatterns(bars, { cfg, requireTrend: false });
      n += (r.marks || []).filter((m) => m.type === 'VCP').length;
    }
    const delta = prev == null ? '' : (n === 0 ? '✗ 歸零' : (n - prev >= 0 ? '+' : '') + (n - prev));
    console.log(pad(label, 40) + padL(n, 10) + padL(delta, 10));
    prev = n;
  }
  console.log('─'.repeat(74));
  console.log('');
  console.log('同樣方法看 HTF：');
  console.log('');

  const LOOSE_H = {
    htfPoleGain: 0.01, htfRetraceMax: 99,
    htfFlagVolRatio: 99, htfBreakVol: 0,
  };
  const stepsH = [
    ['開始：只要求旗桿 + 突破旗面高', {}],
    ['＋ 旗桿漲幅 ≥ 50%', { htfPoleGain: 0.50 }],
    ['＋ 回撤 ≤ 40%', { htfRetraceMax: 0.40 }],
    ['＋ 放量 ≥ 1.2×', { htfBreakVol: 1.2 }],
    ['＋ 旗面縮量 < 80%', { htfFlagVolRatio: 0.80 }],
    ['＋ 旗桿漲幅收緊到 90%', { htfPoleGain: D.htfPoleGain }],
    ['＋ 回撤收緊到 25%', { htfRetraceMax: D.htfRetraceMax }],
    ['＋ 旗面縮量收緊到 50%', { htfFlagVolRatio: D.htfFlagVolRatio }],
    ['＋ 放量收緊到 1.5×', { htfBreakVol: D.htfBreakVol }],
  ];
  const accumH = Object.assign({}, LOOSE_H);
  console.log('─'.repeat(74));
  console.log(pad('步驟（累積收緊）', 40) + padL('HTF 命中', 10) + padL('相對前步', 10));
  console.log('─'.repeat(74));
  prev = null;
  for (const [label, over] of stepsH) {
    Object.assign(accumH, over);
    const cfg = Object.assign({}, D, accumH);
    let n = 0;
    for (const bars of datasets) {
      const r = PC.scanPatterns(bars, { cfg, requireTrend: false });
      n += (r.marks || []).filter((m) => m.type === 'HTF').length;
    }
    const delta = prev == null ? '' : (n === 0 ? '✗ 歸零' : (n - prev >= 0 ? '+' : '') + (n - prev));
    console.log(pad(label, 40) + padL(n, 10) + padL(delta, 10));
    prev = n;
  }
  console.log('─'.repeat(74));
  console.log('');
})();
