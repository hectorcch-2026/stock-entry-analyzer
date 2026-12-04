#!/usr/bin/env node
'use strict';

/**
 * 準命中層（near-miss）實跑驗證
 * ===============================
 *
 * 回答一個問題：加了 near-miss 之後，「今天 0 檔」這件事還會不會
 * 是死路？如果 495 檔裡有幾檔顯示「差一條」，那使用者就有事可做
 * （放進觀察名單）；如果連 near 都是 0，那這層就沒有價值。
 *
 * 這支用真實母體跑，不 mock。
 */

const pool = require('../lib/pool');
const analyzer = require('../lib/analyzer');
const patternCore = require('../lib/pattern-core');

(async () => {
  const symbols = pool.all();
  console.log('');
  console.log('=== 準命中層實測：母體 ' + symbols.length + ' 檔 ===');
  console.log('');

  const hits = [];
  const nears = [];
  let scanned = 0, noCandles = 0, gateBlocked = 0;

  for (const sym of symbols) {
    let raw = null;
    try {
      raw = await analyzer.datasource.chartWithAdj(sym, '2y', '1d');
    } catch (e) { noCandles += 1; continue; }

    /*
     * chartWithAdj 回的是 { candles, adjClose, source }，不是純陣列。
     * 直接當陣列用會拿到 length 為 undefined → 全數被判「無 K 線」，
     * 掃描 0 檔卻不報錯。這裡必須走 analyzer 的 applyAdjSafe，
     * 才會同時拿到復權後的 OHLC，與正式管線一致。
     */
    const pack = analyzer.applyAdjSafe
      ? analyzer.applyAdjSafe(raw)
      : { candles: Array.isArray(raw) ? raw : (raw && raw.candles) || [] };
    const candles = pack.candles || [];
    if (!candles.length) { noCandles += 1; continue; }
    scanned += 1;

    const res = patternCore.scanLatest(candles, {});
    if (!res.ok) { noCandles += 1; continue; }
    if (res.gate && res.gate.liquidity && !res.gate.liquidity.ok) { gateBlocked += 1; continue; }

    if (res.marks && res.marks.length) {
      hits.push({ sym, types: res.types, today: res.today });
    }
    if (res.nearMiss && res.nearMiss.length) {
      nears.push({ sym, today: res.today, near: res.nearMiss });
    }
  }

  console.log('掃描 ' + scanned + ' 檔 · 無 K 線 ' + noCandles
    + ' · 被流動性擋 ' + gateBlocked);
  console.log('');

  console.log('── 完整命中：' + hits.length + ' 檔 ──');
  if (!hits.length) console.log('  （無）');
  for (const h of hits) console.log('  ' + h.sym + '  ' + h.types.join(',') + '  ' + h.today);
  console.log('');

  console.log('── 準命中（差 ≤3 條）：' + nears.length + ' 檔 ──');
  if (!nears.length) {
    console.log('  （無）—— 這代表 near-miss 層在當前行情下也找不到東西');
  }
  const byType = {};
  for (const n of nears) {
    for (const m of n.near) byType[m.type] = (byType[m.type] || 0) + 1;
  }
  for (const n of nears.slice(0, 25)) {
    for (const m of n.near) {
      /* 只列真正沒過的條件，並帶上實際值 / 門檻，讓人看得出「差多少」 */
      const failed = (m.conds || []).filter((c) => !c.pass);
      const detail = failed.map((c) =>
        c.label
        + (c.actual != null ? '（' + fmt(c.actual, c.unit) + ' / 需 '
          + fmt(c.threshold, c.unit) + '）' : '')
      ).join('；');
      console.log('  ' + n.sym.padEnd(8)
        + m.short.padEnd(6)
        + (' ' + m.met + '/' + m.total).padEnd(7)
        + ' 差 ' + m.remaining + ' 條：' + detail);
    }
  }
  if (nears.length > 25) console.log('  …其餘 ' + (nears.length - 25) + ' 檔略');
  console.log('');
  console.log('準命中型態分佈：' + JSON.stringify(byType));
  console.log('');
})();

function fmt(v, unit) {
  if (v == null) return '—';
  if (unit === 'pct') return v.toFixed(1) + '%';
  if (unit === 'mult') return v.toFixed(2) + '×';
  if (unit === 'ratio') return v.toFixed(2);
  if (unit === 'count') return String(Math.round(v));
  if (unit === 'price') return v.toFixed(2);
  return String(Math.round(v * 100) / 100);
}
