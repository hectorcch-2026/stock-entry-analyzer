#!/usr/bin/env node
'use strict';

/**
 * VCP / HTF 為何從不命中 —— 門檻敏感度掃描（用真 detector，不重寫幾何）
 * ======================================================================
 *
 * 實跑 500 檔發現：ENGULF 命中 360 次、SPRING 241 次，
 * 但 **VCP 0 次、HTF 0 次**。兩者在合成資料上能命中
 * （tests/pattern-core-unit.cjs [5][6]），在真實資料上卻全滅。
 *
 * ── 為什麼不自己重算幾何 ────────────────────────────────────
 * 第一版就是自己重算 ATR／箱體／旗桿。那會得到「看起來合理但與
 * detector 不同」的數字——診斷工具一旦與被診斷的程式各算一遍，
 * 兩邊的差異就變成第三個謎。所以這裡**直接呼叫 scanPatterns**，
 * 只換 cfg。
 *
 * ── 為什麼 cfg 要用 spread ─────────────────────────────────
 * pattern-core 的 `o.cfg || PATTERN_DEFAULTS` 是**取代**不是合併。
 * 只傳 `{vcpAtrPctMax: 0.06}` 會讓其他所有門檻變成 undefined，
 * 於是 detector 拿 undefined 去比大小 → 全部 false → 得到「0 命中」，
 * 而那個 0 是假象。必須 `{...PATTERN_DEFAULTS, ...override}`。
 *
 * ── 掃描的意義 ────────────────────────────────────────────
 * 一次掃全序列（requireTrend=false）統計「歷史總命中數」。
 * 若放寬某一條門檻後命中數從 0 跳到幾十，那條就是掐死它的原因。
 * 這是唯一能區分「規格太嚴」與「實作寫錯」的量測方式。
 *
 * 用法：node scripts/diag-vcp-htf-conditions.cjs [檔數]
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
  console.log('=== VCP / HTF 門檻敏感度掃描（真 detector） ===');
  console.log('母體 ' + symbols.length + ' 檔 · 掃全序列 · requireTrend=false');
  console.log('');
  console.log('現行 v3.0 門檻：');
  console.log('  VCP: ATR% ≤ ' + D.vcpAtrPctMax + ' · 箱體 ≤ ' + D.vcpRangePctMax
    + ' · 枯竭 ' + D.vcpDryUpCount + '/' + D.vcpDryUpBars + ' 日 < ' + D.vcpDryUpRatio + '×'
    + ' · 放量 ≥ ' + D.vcpVolExpansion + '×');
  console.log('       ｜252 日新高需在近 ' + D.vcpHighRecent + ' 日內');
  console.log('  HTF: 旗桿 ≥ ' + (D.htfPoleGain * 100) + '% · 回撤 ≤ ' + (D.htfRetraceMax * 100) + '%'
    + ' · 旗面縮量 < ' + (D.htfFlagVolRatio * 100) + '% · 放量 ≥ ' + D.htfBreakVol + '×');
  console.log('  全域: 股價 ≥ $' + D.liquidityMinClose + ' · ADTV ≥ $' + (D.liquidityMinAdtv / 1e6) + 'M'
    + ' · 風險 ≤ ' + D.maxRiskPct + '%');
  console.log('');

  /* ── 先把資料抓下來（只抓一次，避免每組 cfg 重抓） ── */
  console.log('抓取日線…');
  const datasets = [];
  let idx = 0;
  let skipped = 0;
  const CONC = 8;
  async function fetchWorker() {
    for (;;) {
      const i = idx++;
      if (i >= symbols.length) return;
      try {
        const raw = await ds.chartWithAdj(symbols[i], '2y', '1d');
        const cleaned = PC.cleanBars((raw && raw.candles) || [], null);
        if (cleaned.reason) { skipped += 1; continue; }
        datasets.push({ sym: symbols[i], bars: cleaned.bars });
      } catch (e) { skipped += 1; }
    }
  }
  await Promise.all(Array.from({ length: CONC }, fetchWorker));
  console.log('可用 ' + datasets.length + ' 檔 · 跳過 ' + skipped);
  console.log('');

  /** 用一組 cfg 掃全部資料，回傳各型態數量。 */
  function scanWith(label, override) {
    const cfg = Object.assign({}, D, override || {});
    const byType = { HTF: 0, VCP: 0, ENGULF: 0, SPRING: 0 };
    let filesHit = 0;
    for (const { bars } of datasets) {
      const r = PC.scanPatterns(bars, { cfg, requireTrend: false });
      let hit = false;
      for (const m of (r.marks || [])) {
        if (byType[m.type] != null) { byType[m.type] += 1; hit = true; }
      }
      if (hit) filesHit += 1;
    }
    return { label, byType, filesHit };
  }

  const rows = [];

  rows.push(scanWith('① 現行 v3.0', null));

  /* ── VCP 逐條放寬 ── */
  rows.push(scanWith('② VCP: ATR% 3.5→6%', { vcpAtrPctMax: 0.06 }));
  rows.push(scanWith('③ VCP: 箱體 12→20%', { vcpRangePctMax: 0.20 }));
  rows.push(scanWith('④ VCP: 放量 1.8→1.3×', { vcpVolExpansion: 1.3 }));
  rows.push(scanWith('⑤ VCP: 枯竭 3/5日→2/5日', { vcpDryUpCount: 2 }));
  rows.push(scanWith('⑥ VCP: 新高窗 60→252日', { vcpHighRecent: 252 }));
  rows.push(scanWith('⑦ VCP: ①②③④ 全放寬', {
    vcpAtrPctMax: 0.06, vcpRangePctMax: 0.20,
    vcpVolExpansion: 1.3, vcpDryUpCount: 2, vcpHighRecent: 252,
  }));
  /* 只留放量 + 突破，其他全關（找出最寬鬆時能命中多少） */
  rows.push(scanWith('⑧ VCP: 只要求放量突破', {
    vcpAtrPctMax: 99, vcpRangePctMax: 99,
    vcpVolExpansion: 1.2, vcpDryUpCount: 0, vcpHighRecent: 9999,
  }));

  /* ── HTF 逐條放寬 ── */
  rows.push(scanWith('⑨ HTF: 旗桿 90→50%', { htfPoleGain: 0.50 }));
  rows.push(scanWith('⑩ HTF: 回撤 25→40%', { htfRetraceMax: 0.40 }));
  rows.push(scanWith('⑪ HTF: 旗面縮量 50→80%', { htfFlagVolRatio: 0.80 }));
  rows.push(scanWith('⑫ HTF: 放量 1.5→1.2×', { htfBreakVol: 1.2 }));
  rows.push(scanWith('⑬ HTF: 全部放寬', {
    htfPoleGain: 0.50, htfRetraceMax: 0.40,
    htfFlagVolRatio: 0.80, htfBreakVol: 1.2,
  }));
  rows.push(scanWith('⑭ HTF: 只要求旗桿+突破', {
    htfPoleGain: 0.40, htfRetraceMax: 0.99,
    htfFlagVolRatio: 0.99, htfBreakVol: 1.0,
  }));

  /* ── 全域濾網放開（確認不是全域擋死的） ── */
  rows.push(scanWith('⑮ 全域放開（不看流動性/風險）', {
    liquidityMinClose: 0, liquidityMinAdtv: 0, maxRiskPct: 99,
  }));

  console.log('─'.repeat(88));
  console.log(pad('情境', 30) + padL('HTF', 7) + padL('VCP', 7)
    + padL('ENGULF', 9) + padL('SPRING', 9) + padL('有命中的檔', 12));
  console.log('─'.repeat(88));
  for (const r of rows) {
    console.log(pad(r.label, 30)
      + padL(r.byType.HTF, 7) + padL(r.byType.VCP, 7)
      + padL(r.byType.ENGULF, 9) + padL(r.byType.SPRING, 9)
      + padL(r.filesHit, 12));
  }
  console.log('─'.repeat(88));
  console.log('');
  console.log('判讀：');
  const base = rows[0];
  const vcpRows = rows.slice(1, 8);
  const htfRows = rows.slice(8, 14);
  const relaxed = rows[13] || null;
  const globalOff = rows[14] || null;

  const vcpMax = Math.max.apply(null, vcpRows.map((r) => r.byType.VCP));
  const htfMax = Math.max.apply(null, htfRows.map((r) => r.byType.HTF));

  if (base.byType.VCP === 0 && vcpMax > 0) {
    console.log('  VCP：現行 0 次，但放寬單一條可到 ' + vcpMax + ' 次 → 門檻確實過嚴（不是寫錯）');
  } else if (base.byType.VCP === 0 && vcpMax === 0) {
    console.log('  VCP：連「只要求放量突破」都是 0 次 → **實作可能有 bug**，需檢查 detectVCP');
  }
  if (base.byType.HTF === 0 && htfMax > 0) {
    console.log('  HTF：現行 0 次，但放寬單一條可到 ' + htfMax + ' 次 → 門檻確實過嚴（不是寫錯）');
  } else if (base.byType.HTF === 0 && htfMax === 0) {
    console.log('  HTF：連「只要求旗桿+突破」都是 0 次 → **實作可能有 bug**，需檢查 detectHTF');
  }
  if (globalOff && (globalOff.byType.VCP > 0 || globalOff.byType.HTF > 0)) {
    console.log('  把全域濾網全關後 VCP=' + globalOff.byType.VCP
      + ' HTF=' + globalOff.byType.HTF + ' → 有一部分的阻礙來自全域濾網');
  }
  if (relaxed) {
    console.log('  對照（⑭/⑦ 兩組最寬鬆）：HTF=' + (rows[12] ? rows[12].byType.HTF : '?')
      + '  VCP=' + (rows[6] ? rows[6].byType.VCP : '?'));
  }
  console.log('');
})();
