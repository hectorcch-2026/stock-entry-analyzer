#!/usr/bin/env node
'use strict';

/**
 * 交叉驗證：scanLatest 在「最新一根」的判定是否與 scanPatterns 一致
 * ==================================================================
 *
 * 實跑 500 檔發現「最新一根 0 檔命中」。這有兩種可能：
 *   A. 今天真的沒有訊號（行情如此）
 *   B. scanLatest 有 bug，它的 ctx 或窗口與 scanPatterns 不一致
 *
 * ── 怎麼分辨 ────────────────────────────────────────────────
 * 對每一檔同時跑兩者：
 *   · scanPatterns  → 看它有沒有在 idx === n-1 產生標記
 *   · scanLatest    → 看它是否回報同樣的標記
 * 兩者若不一致，就是 B（而且是很難發現的 B，因為兩條路徑
 * 都「看起來有跑」）。若一致，就是 A。
 *
 * 同時統計**歷史命中率**當作基準線：若 scanPatterns 在過去 250 根
 * 內平均命中 X 次／檔，那「最新一根命中 0 檔」的機率大約是
 * (1 - X/250)^500，可以用來判斷 0 檔到底離不離譜。
 *
 * 用法：node scripts/diag-pattern-latest-parity.cjs [限制檔數]
 */

const pool = require('../lib/pool');
const PC = require('../lib/pattern-core');
const ds = require('../lib/datasource');

const LIMIT = Number(process.argv[2] || 0) || 0;

(async () => {
  let symbols = pool.byMarket ? pool.byMarket('us') : pool.all();
  if (LIMIT > 0) symbols = symbols.slice(0, LIMIT);

  console.log('');
  console.log('=== scanLatest vs scanPatterns 一致性檢查 ===');
  console.log('母體 ' + symbols.length + ' 檔');
  console.log('');

  let checked = 0;
  let skipped = 0;
  let agreeBothNone = 0;
  let agreeBothHit = 0;
  let conflict = 0;
  const conflicts = [];

  /* 歷史命中率基準 */
  let histMarks = 0;
  let histBars = 0;
  const histByType = new Map();
  /* 每檔「最後一根」的型態分佈（掃歷史時看） */
  const lastBarTypes = new Map();

  const CONC = 6;
  let idx = 0;
  const t0 = Date.now();

  async function worker() {
    for (;;) {
      const i = idx++;
      if (i >= symbols.length) return;
      const sym = symbols[i];

      let candles = [];
      try {
        const raw = await ds.chartWithAdj(sym, '2y', '1d');
        candles = (raw && raw.candles) || [];
      } catch (e) { skipped += 1; continue; }

      const cleaned = PC.cleanBars(candles, null);
      if (cleaned.reason) { skipped += 1; continue; }

      const bars = cleaned.bars;
      const n = bars.length;
      checked += 1;

      /* ── scanPatterns：掃全序列 ── */
      const full = PC.scanPatterns(bars, { requireTrend: false });
      histBars += n;
      const marksAll = full.marks || [];
      histMarks += marksAll.length;
      for (const m of marksAll) histByType.set(m.type, (histByType.get(m.type) || 0) + 1);

      const atLast = marksAll.filter((m) => m.idx === n - 1);
      for (const m of atLast) lastBarTypes.set(m.type, (lastBarTypes.get(m.type) || 0) + 1);

      /* ── scanLatest：只掃最新一根 ── */
      const latest = PC.scanLatest(bars, null);
      const latestTypes = (latest.types || []).slice().sort();
      const patternsTypes = atLast.map((m) => m.type).sort();

      const same = latestTypes.join(',') === patternsTypes.join(',');
      if (same) {
        if (latestTypes.length === 0) agreeBothNone += 1;
        else agreeBothHit += 1;
      } else {
        conflict += 1;
        if (conflicts.length < 15) {
          conflicts.push({
            sym,
            n,
            latest: latestTypes,
            patterns: patternsTypes,
            latestGate: latest.gate,
            note: latest.note,
          });
        }
      }
    }
  }

  await Promise.all(Array.from({ length: CONC }, worker));
  const ms = Date.now() - t0;

  console.log('耗時 ' + (ms / 1000).toFixed(1) + 's · 檢查 ' + checked + ' 檔 · 跳過 ' + skipped);
  console.log('');
  console.log('─'.repeat(72));
  console.log('兩者皆無（一致）      ' + agreeBothNone);
  console.log('兩者皆命中（一致）    ' + agreeBothHit);
  console.log('不一致                ' + conflict + (conflict ? '  ← 這個必須是 0' : ''));
  console.log('─'.repeat(72));
  console.log('');
  console.log('歷史基準（掃全序列，requireTrend=false）：');
  console.log('  總標記 ' + histMarks + ' 個 / ' + histBars + ' 根 = '
    + (histBars ? (histMarks / histBars * 100).toFixed(2) : '—') + '% 的 K 線有型態');
  console.log('  平均每檔 ' + (checked ? (histMarks / checked).toFixed(2) : '—') + ' 個標記');
  console.log('  型態分佈：');
  for (const t of ['HTF', 'VCP', 'ENGULF', 'SPRING']) {
    const v = histByType.get(t) || 0;
    console.log('    ' + t.padEnd(8) + String(v).padStart(5)
      + '  ' + (checked ? (v / checked).toFixed(2) : '—') + '/檔');
  }
  console.log('');
  console.log('「最後一根」的型態（用 scanPatterns 掃出來的）：');
  for (const t of ['HTF', 'VCP', 'ENGULF', 'SPRING']) {
    console.log('  ' + t.padEnd(8) + String(lastBarTypes.get(t) || 0).padStart(5) + ' 檔');
  }
  const lastTotal = [...lastBarTypes.values()].reduce((a, b) => a + b, 0);
  console.log('  合計 ' + lastTotal + ' 檔在最新一根有型態');

  if (conflicts.length) {
    console.log('');
    console.log('不一致樣本：');
    for (const c of conflicts) {
      console.log('  ' + c.sym.padEnd(8) + 'n=' + c.n
        + '  scanLatest=[' + c.latest.join(',') + ']'
        + '  scanPatterns=[' + c.patterns.join(',') + ']');
      if (c.note) console.log('      note: ' + c.note);
      if (c.latestGate) {
        console.log('      gate: liq=' + JSON.stringify(c.latestGate.liquidity)
          + ' risk=' + JSON.stringify(c.latestGate.risk)
          + ' trend=' + (c.latestGate.trend ? c.latestGate.trend.ok : 'n/a'));
      }
    }
  }

  console.log('');
  console.log('判讀：');
  if (conflict === 0) {
    console.log('  → 兩條路徑完全一致，scanLatest 沒有 bug。');
    if (lastTotal === 0) {
      console.log('  → 且最新一根真的 0 檔有型態（' + checked + ' 檔全掃過）。');
      console.log('    以歷史基準 ' + (histBars ? (histMarks / histBars * 100).toFixed(2) : '0') + '% 推算，');
      console.log('    ' + checked + ' 檔同時都空手的機率並不算離譜 —— 這是行情，不是程式。');
    } else {
      console.log('  → 但最新一根有 ' + lastTotal + ' 檔命中，掃描路徑需要檢查（Gate 或型態限制）。');
    }
  } else {
    console.log('  → 有 ' + conflict + ' 檔不一致，scanLatest 與 scanPatterns 的判定分歧，');
    console.log('    這是 bug，必須修正。');
  }
  console.log('');
})();
