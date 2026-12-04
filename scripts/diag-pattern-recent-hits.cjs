#!/usr/bin/env node
'use strict';

/**
 * 真實資料上的「最近命中」時間軸
 * ================================
 *
 * 前面已確認：兩條路徑一致（scanLatest 無 bug）、detector 放寬後會命中
 * （不是實作寫錯）。剩下的問題是：
 *
 *   1. 這套型態掃描在**真實資料上最後一次命中是哪一天**？
 *      （若最近 30 天內有命中，代表管線是通的，今天沒訊號只是行情）
 *   2. 四型態各自的最近命中日？
 *   3. 命中是否集中在某些日子（= 大盤同步反應），而不是隨機分布？
 *
 * ── 為什麼這比「今天 0 檔」有用 ────────────────────────────
 * 「今天 0 檔」只能回答一天。「最近一次是什麼時候」才能判斷
 * 這個功能是「偶爾真的會亮」還是「永遠不會亮」。
 * 後者等於功能不存在，前者只是今天沒亮。
 *
 * 用法：node scripts/diag-pattern-recent-hits.cjs [檔數]
 */

const pool = require('../lib/pool');
const PC = require('../lib/pattern-core');
const ds = require('../lib/datasource');

const LIMIT = Number(process.argv[2] || 0) || 0;

function pad(s, n) { s = String(s == null ? '—' : s); while (s.length < n) s += ' '; return s; }

(async () => {
  let symbols = pool.byMarket ? pool.byMarket('us') : pool.all();
  if (LIMIT > 0) symbols = symbols.slice(0, LIMIT);

  console.log('');
  console.log('=== 真實資料上的型態最近命中時間軸 ===');
  console.log('母體 ' + symbols.length + ' 檔');
  console.log('');

  /* 每型態的「最近命中日」與「近 60 交易日命中次數」 */
  const perType = {};
  for (const t of ['HTF', 'VCP', 'ENGULF', 'SPRING']) {
    perType[t] = { lastDate: null, lastSym: null, lastIdx: null, n60: 0, nAll: 0 };
  }
  /* 日期 → 命中數（看是否群聚） */
  const byDate = new Map();
  let lastBarDate = null;
  let files = 0;

  const CONC = 8;
  let idx = 0;
  const t0 = Date.now();

  async function worker() {
    for (;;) {
      const i = idx++;
      if (i >= symbols.length) return;
      let candles = [];
      try {
        const raw = await ds.chartWithAdj(symbols[i], '2y', '1d');
        candles = (raw && raw.candles) || [];
      } catch (e) { continue; }
      const cleaned = PC.cleanBars(candles, null);
      if (cleaned.reason) continue;
      const bars = cleaned.bars;
      files += 1;
      const n = bars.length;
      const lastDate = new Date(bars[n - 1].t).toISOString().slice(0, 10);
      if (!lastBarDate || lastDate > lastBarDate) lastBarDate = lastDate;

      /* 用正式路徑（含趨勢濾網）掃全序列 —— 與生產一致 */
      const r = PC.scanPatterns(bars, null);
      for (const m of (r.marks || [])) {
        const p = perType[m.type];
        if (!p) continue;
        p.nAll += 1;
        if (m.idx >= n - 60) p.n60 += 1;
        const d = m.date || null;
        if (d && (!p.lastDate || d > p.lastDate)) {
          p.lastDate = d;
          p.lastSym = symbols[i];
          p.lastIdx = m.idx;
        }
        if (d) byDate.set(d, (byDate.get(d) || 0) + 1);
      }
    }
  }

  await Promise.all(Array.from({ length: CONC }, worker));
  const ms = Date.now() - t0;

  console.log('耗時 ' + (ms / 1000).toFixed(1) + 's · 檔案 ' + files
    + ' · 最新交易日 ' + (lastBarDate || '—'));
  console.log('');
  console.log('─'.repeat(78));
  console.log(pad('型態', 9) + pad('最近命中日', 13) + pad('代碼', 8)
    + pad('距今幾根', 10) + pad('近60根次數', 12) + pad('全期次數', 10));
  console.log('─'.repeat(78));
  for (const t of ['HTF', 'VCP', 'ENGULF', 'SPRING']) {
    const p = perType[t];
    const untilLatest = (p.lastDate && lastBarDate)
      ? '(以日曆日計) ' + Math.round((new Date(lastBarDate) - new Date(p.lastDate)) / 86400000)
      : '—';
    console.log(pad(t, 9) + pad(p.lastDate || '從未命中', 13)
      + pad(p.lastSym || '—', 8)
      + pad(untilLatest, 10)
      + pad(p.n60, 12) + pad(p.nAll, 10));
  }
  console.log('─'.repeat(78));
  console.log('');

  /* 群聚分析：命中日有多少天，最多的一天幾檔 */
  if (byDate.size) {
    const sorted = [...byDate.entries()].sort((a, b) => b[1] - a[1]);
    console.log('命中日分布（前 10 名，看是否群聚在大盤轉折日）：');
    for (const [d, n] of sorted.slice(0, 10)) {
      console.log('  ' + pad(d, 12) + String(n).padStart(4) + ' 檔  ' + '#'.repeat(Math.min(n, 40)));
    }
    console.log('  共 ' + byDate.size + ' 個不同日期有命中');
  } else {
    console.log('全期沒有任何命中（含放寬前的正式路徑）');
  }

  console.log('');
  console.log('判讀：');
  const anyRecent = ['HTF', 'VCP', 'ENGULF', 'SPRING']
    .some((t) => perType[t].n60 > 0);
  if (anyRecent) {
    console.log('  → 近 60 根內有命中，管線是通的；今天 0 檔屬於行情，不是故障。');
  } else {
    console.log('  → 近 60 根內四型態全無命中。最近命中日見上表。');
  }
  const neverFired = ['HTF', 'VCP'].filter((t) => perType[t].nAll === 0);
  if (neverFired.length) {
    console.log('  → ⚠ ' + neverFired.join('、') + ' 在 ' + files
      + ' 檔 × 約 2 年資料上**從未命中**。門檻組合過嚴，實務上等於不可用。');
  }
  console.log('');
})();
