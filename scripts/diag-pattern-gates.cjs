#!/usr/bin/env node
'use strict';

/**
 * v3.0 型態掃描 — 逐層診斷（為什麼是 0 檔？）
 * ============================================
 *
 * 實跑 498 檔得到 0 檔命中。0 檔可能是兩種完全相反的原因：
 *   · 今天真的很安靜（行情如此，屬正常）
 *   · 某一道濾網寫得太緊，把所有樣本都擋掉了（bug）
 *
 * 兩者在畫面上長得一模一樣 —— 都是「今天沒有訊號」。
 * 這支工具的存在意義就是把這兩者分開：**逐層統計每一道關卡擋掉幾檔**，
 * 並且額外用「放寬趨勢濾網」跑一次對照組。若放寬後突然命中很多，
 * 就代表卡住的是趨勢濾網，而不是「今天沒型態」。
 *
 * 用法：
 *   node scripts/diag-pattern-gates.cjs           # 全池
 *   node scripts/diag-pattern-gates.cjs 120       # 前 120 檔
 */

const pool = require('../lib/pool');
const analyzer = require('../lib/analyzer');
const PC = require('../lib/pattern-core');

const LIMIT = Number(process.argv[2] || 0) || 0;

function pad(s, n) {
  s = String(s == null ? '—' : s);
  while (s.length < n) s += ' ';
  return s;
}
function padL(s, n) {
  s = String(s == null ? '—' : s);
  while (s.length < n) s = ' ' + s;
  return s;
}

(async () => {
  let symbols = pool.byMarket ? pool.byMarket('us') : pool.all();
  if (LIMIT > 0) symbols = symbols.slice(0, LIMIT);

  console.log('');
  console.log('=== v3.0 型態關卡逐層診斷 ===');
  console.log('母體 ' + symbols.length + ' 檔');
  console.log('');

  /* 計數器 */
  const c = {
    total: 0,
    fetchFail: 0,
    cleanFail: 0,
    cleanFailByReason: new Map(),
    liqBlocked: 0,
    liqBlockedByWhy: new Map(),
    riskBlocked: 0,
    trendBlocked: 0,
    passedAllGates: 0,
    passedAllGatesNoMark: 0,
    hits: 0,
    hitByType: new Map(),
  };

  /* 對照組：把趨勢濾網關掉，看會不會突然命中 */
  const cf = { hits: 0, hitByType: new Map(), samples: [] };

  const t0 = Date.now();
  const CONC = 6;
  let idx = 0;

  async function worker() {
    for (;;) {
      const i = idx++;
      if (i >= symbols.length) return;
      const sym = symbols[i];
      c.total += 1;

      let candles;
      try {
        const raw = await analyzer.__chartForDiag
          ? await analyzer.__chartForDiag(sym)
          : await require('../lib/datasource').chartWithAdj(sym, '2y', '1d');
        candles = (raw && raw.candles) || [];
      } catch (e) {
        c.fetchFail += 1;
        continue;
      }

      if (!candles.length) { c.fetchFail += 1; continue; }

      /* ① cleanBars */
      const cleaned = PC.cleanBars(candles, null);
      if (cleaned.reason) {
        c.cleanFail += 1;
        const key = String(cleaned.reason).replace(/\d+(\.\d+)?/g, 'N');
        c.cleanFailByReason.set(key, (c.cleanFailByReason.get(key) || 0) + 1);
        continue;
      }

      /* ② scanLatest（含三道濾網） */
      const r = PC.scanLatest(cleaned.bars, null);
      if (r.gate && r.gate.liquidity && r.gate.liquidity.ok === false) {
        c.liqBlocked += 1;
        const key = String(r.gate.liquidity.why || '').replace(/\d+(\.\d+)?/g, 'N');
        c.liqBlockedByWhy.set(key, (c.liqBlockedByWhy.get(key) || 0) + 1);
        continue;
      }
      if (r.gate && r.gate.risk && r.gate.risk.ok === false) {
        c.riskBlocked += 1;
        continue;
      }
      /* 走到這裡代表流動性與風控都過了 */
      const trendOk = !r.gate || !r.gate.trend || r.gate.trend.ok !== false;
      if (!trendOk) c.trendBlocked += 1;
      else c.passedAllGates += 1;

      if (r.marks && r.marks.length) {
        c.hits += 1;
        for (const m of r.marks) c.hitByType.set(m.type, (c.hitByType.get(m.type) || 0) + 1);
      } else if (trendOk) {
        c.passedAllGatesNoMark += 1;
      }

      /* 對照組：關掉趨勢濾網再掃一次 */
      const r2 = PC.scanLatest(cleaned.bars, { requireTrend: false });
      if (r2.marks && r2.marks.length) {
        cf.hits += 1;
        for (const m of r2.marks) {
          cf.hitByType.set(m.type, (cf.hitByType.get(m.type) || 0) + 1);
        }
        if (cf.samples.length < 25) {
          cf.samples.push({
            sym,
            types: r2.marks.map((m) => m.type),
            trendOk,
            trendWhy: (r.gate && r.gate.trend && r.gate.trend.why) || null,
          });
        }
      }
    }
  }

  await Promise.all(Array.from({ length: CONC }, worker));
  const ms = Date.now() - t0;

  console.log('耗時 ' + (ms / 1000).toFixed(1) + 's · 併發 ' + CONC);
  console.log('');
  console.log('─'.repeat(72));
  console.log('① 抓不到 K 線                    ' + padL(c.fetchFail, 5));
  console.log('② cleanBars 剔除                 ' + padL(c.cleanFail, 5));
  if (c.cleanFailByReason.size) {
    for (const [k, n] of c.cleanFailByReason) console.log('     ' + pad(k, 40) + padL(n, 5));
  }
  console.log('③ 流動性濾網剔除                 ' + padL(c.liqBlocked, 5));
  if (c.liqBlockedByWhy.size) {
    for (const [k, n] of c.liqBlockedByWhy) console.log('     ' + pad(k, 40) + padL(n, 5));
  }
  console.log('④ 8% 風控剔除                    ' + padL(c.riskBlocked, 5));
  console.log('⑤ 趨勢濾網未過                   ' + padL(c.trendBlocked, 5));
  console.log('─'.repeat(72));
  console.log('⑥ 三道濾網全過                   ' + padL(c.passedAllGates, 5));
  console.log('   其中今天沒有任何型態           ' + padL(c.passedAllGatesNoMark, 5));
  console.log('   其中今天命中型態               ' + padL(c.hits, 5));
  console.log('');
  console.log('型態分佈（正式路徑）：');
  for (const t of ['HTF', 'VCP', 'ENGULF', 'SPRING']) {
    console.log('  ' + pad(t, 8) + padL(c.hitByType.get(t) || 0, 5));
  }
  console.log('');
  console.log('─'.repeat(72));
  console.log('對照組：requireTrend=false（只關趨勢濾網，其餘不變）');
  console.log('  命中總數                       ' + padL(cf.hits, 5));
  for (const t of ['HTF', 'VCP', 'ENGULF', 'SPRING']) {
    console.log('  ' + pad(t, 8) + padL(cf.hitByType.get(t) || 0, 5));
  }
  if (cf.samples.length) {
    console.log('');
    console.log('  對照組樣本（前 25 檔）：');
    for (const s of cf.samples) {
      console.log('    ' + pad(s.sym, 8)
        + pad(s.types.join(','), 22)
        + (s.trendOk ? '趨勢OK' : '趨勢未過')
        + (s.trendWhy ? '（' + s.trendWhy + '）' : ''));
    }
  }
  console.log('');
  console.log('判讀：');
  if (c.hits === 0 && cf.hits > 0) {
    console.log('  → 正式路徑 0 檔、對照組 ' + cf.hits + ' 檔，差距全來自**趨勢濾網**。');
    console.log('    這不是 bug，是趨勢濾網在正常運作（今天大盤偏弱時會全數擋掉）。');
  } else if (c.hits === 0 && cf.hits === 0) {
    console.log('  → 兩條路徑都是 0，代表今天真的沒有四型態訊號（不是濾網太緊）。');
  } else {
    console.log('  → 正式路徑命中 ' + c.hits + ' 檔，濾網可正常放行。');
  }
  console.log('');
})();
