#!/usr/bin/env node
'use strict';

/**
 * VCP 候選池 — 命令列入口
 * ================================================================
 *
 * 用法：
 *   node scripts/vcp-pool.cjs                      # 用 S&P 500 池、最新一日
 *   node scripts/vcp-pool.cjs --limit 10           # 只印前 10 檔
 *   node scripts/vcp-pool.cjs --date 2026-11-28    # 指定日期
 *   node scripts/vcp-pool.cjs --symbols NVDA,PLTR  # 指定標的（除錯用）
 *   node scripts/vcp-pool.cjs --json               # 輸出 JSON
 *
 * ⚠ 輸出是【候選清單】，不是買進訊號。
 */

const path = require('path');
const ROOT = path.join(__dirname, '..');
const ds = require(path.join(ROOT, 'lib', 'datasource'));
const poolBuilder = require(path.join(ROOT, 'lib', 'vcp-pool'));
const fmt = require(path.join(ROOT, 'lib', 'vcp-pool-format'));

function arg(flag, def = null) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

(async () => {
  const limit = Number(arg('--limit', 20)) || 20;
  const date = typeof arg('--date') === 'string' ? arg('--date') : undefined;
  const symbolArg = typeof arg('--symbols') === 'string' ? arg('--symbols') : null;
  const asJson = process.argv.includes('--json');

  let symbols;
  if (symbolArg) {
    symbols = symbolArg.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  } else {
    symbols = require(path.join(ROOT, 'lib', 'pool-us-500.json')).symbols.map((x) => x.symbol);
  }

  process.stderr.write(`抓取 ${symbols.length} 檔日線…\n`);

  const universe = [];
  let failed = 0;
  for (let k = 0; k < symbols.length; k += 1) {
    const sym = symbols[k];
    try {
      const r = await ds.chart(sym, date ? '5y' : '2y', '1d');
      const candles = (r && r.candles) || [];
      if (candles.length) universe.push({ symbol: sym, candles });
      else failed += 1;
    } catch (e) {
      failed += 1;
    }
    if ((k + 1) % 50 === 0) {
      process.stderr.write(`  ${k + 1}/${symbols.length}\n`);
    }
  }
  if (failed) process.stderr.write(`  ${failed} 檔抓取失敗\n`);

  const pool = poolBuilder.buildPool(universe, { date, thresholds: {} });

  if (asJson) {
    process.stdout.write(JSON.stringify(pool, null, 2) + '\n');
  } else {
    process.stdout.write(fmt.render(pool, { limit }) + '\n');
  }
})();
