#!/usr/bin/env node
'use strict';

/**
 * 統一測試執行器
 * ==============
 * 取代 package.json 裡手工以 `&&` 串接 60～90 支測試的巨長單行腳本，
 * 確保 `test:offline` 與 `test:all` 共用同一份清單來源，不再漏跑漂移。
 *
 * 用法：
 *   node scripts/run-tests.cjs --offline           執行全部離線單元／變異／整合測試
 *   node scripts/run-tests.cjs --all               執行完整測試套組（含 E2E）
 *   node scripts/run-tests.cjs --unit              只跑離線單元測試（不含變異測試，快速驗證）
 *   node scripts/run-tests.cjs --mutation          只跑變異測試
 *   node scripts/run-tests.cjs --filter <關鍵字>   依檔名子字串篩選
 *   node scripts/run-tests.cjs --list              僅列出待執行項目
 */

const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

const OFFLINE_UNIT_TESTS = [
  "tests/sw-syntax-guard.cjs",
  "tests/mutation-leftover-guard.cjs",
  "tests/home-conf-score-unit.cjs",
  "tests/static-contracts-unit.cjs",
  "tests/funnel-consolidation-p1-unit.cjs",
  "tests/funnel-p2-nav-unit.cjs",
  "tests/notify-escape.cjs",
  "tests/macro-unit.cjs",
  "tests/macro-charts-unit.cjs",
  "tests/rrg-unit.cjs",
  "tests/holdings-unit.cjs",
  "tests/treemap-unit.cjs",
  "tests/rrg-treemap-color-unit.cjs",
  "tests/macro-axis-labels-unit.cjs",
  "tests/news-ai-unit.cjs",
  "tests/econ-store-unit.cjs",
  "tests/picks-tracker-unit.cjs",
  "tests/tracker-job-paths.cjs",
  "tests/tracker-notify-unit.cjs",
  "tests/tracker-notify-integration.cjs",
  "tests/tracker-notify-guard.cjs",
  "tests/candle-chart-unit.cjs",
  "tests/candle-event-markers.cjs",
  "tests/watchlist-unit.cjs",
  "tests/pool-rules.cjs",
  "tests/gate-unit.cjs",
  "tests/vcp-unit.cjs",
  "tests/vcp-pool-unit.cjs",
  "tests/vcp-store-unit.cjs",
  "tests/vcp-tag-unit.cjs",
  "tests/regime-render-unit.cjs",
  "tests/plan-cell-render.cjs",
  "tests/analyzer-snapshot-contract.cjs",
  "tests/sector-flow-unit.cjs",
  "tests/sector-flow-integration.cjs",
  "tests/agent-file-unit.cjs",
  "tests/agent-delegation-unit.cjs",
  "tests/agent-orchestrator-unit.cjs",
  "tests/research-ui-unit.cjs",
  "tests/fx-clock-gap-unit.cjs",
  "tests/trend-core-parity.cjs",
  "tests/signal-bundle.cjs",
  "tests/signal-bundle-contract.cjs",
  "tests/consensus-unit.cjs",
  "tests/range-metrics-unit.cjs",
  "tests/freshness-contract.cjs",
  "tests/freshness-unit.cjs",
  "tests/notify-observability.cjs",
  "tests/news-digest.cjs",
  "tests/home-conf-price-unit.cjs",
  "tests/sector-macro-thesis-value-unit.cjs",
  "tests/screen-footer-note-unit.cjs",
  "tests/pick-markers-unit.cjs",
  "tests/quick-bar-unit.cjs",
  "tests/integration-conflicts-unit.cjs",
  "tests/wb-20261210-02-contract.cjs",
  "tests/investor-tools-unit.cjs"
];

const MUTATION_TESTS = [
  "tests/picks-tracker-mutation.cjs",
  "tests/tracker-notify-mutation.cjs",
  "tests/candle-chart-mutation.cjs",
  "tests/candle-event-mutation.cjs",
  "tests/watchlist-mutation.cjs",
  "tests/pool-rules-mutation.cjs",
  "tests/vcp-tag-mutation.cjs",
  "tests/sector-flow-mutation.cjs",
  "tests/research-entry-mutation.cjs"
];

const OFFLINE_E2E_TESTS = [
  "tests/e2e-sector-flow.cjs"
];

const FULL_EXTRA_TESTS = [
  "tests/funnel-stage2-unit.cjs",
  "tests/rs-denominator-unit.cjs",
  "tests/regime-unit.cjs",
  "tests/regime-budget-unit.cjs",
  "tests/market-thermometer-unit.cjs",
  "tests/screen-degenerate-unit.cjs",
  "tests/flatten-null-guard-unit.cjs",
  "tests/tracker-smoke.cjs",
  "tests/rename-and-move.cjs",
  "tests/e2e-rec-basis.cjs",
  "tests/design-qa-rr-cell.cjs",
  "tests/g9-kline-label-clamp.cjs",
  "tests/granularity-guard.cjs",
  "scripts/run-e2e-suite.cjs",
  "tests/trough-quality-unit.cjs",
  "tests/screener-trough-integration.cjs",
  "tests/pattern-core-unit.cjs",
  "tests/screener-pattern-integration.cjs",
  "tests/pattern-nearmiss.cjs",
  "tests/market-breadth-unit.cjs",
  "tests/e2e-daily-digest.cjs",
  "tests/risk-reward-basis-unit.cjs",
  "tests/action-synthesis-unit.cjs",
  "tests/index-confluence.cjs",
  "tests/cross-market.cjs",
  "tests/cm-tools.cjs"
];

function dedupe(list) {
  return [...new Set(list)];
}

function parseArgs(argv) {
  const args = { mode: 'offline', filter: '', listOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all') args.mode = 'all';
    else if (a === '--offline') args.mode = 'offline';
    else if (a === '--unit') args.mode = 'unit';
    else if (a === '--mutation') args.mode = 'mutation';
    else if (a === '--list') args.listOnly = true;
    else if (a === '--filter' && argv[i + 1]) { args.filter = argv[++i]; }
  }
  return args;
}

function selectTests(args) {
  let list;
  if (args.mode === 'unit') {
    list = OFFLINE_UNIT_TESTS;
  } else if (args.mode === 'mutation') {
    list = ['tests/mutation-leftover-guard.cjs', ...MUTATION_TESTS];
  } else if (args.mode === 'all') {
    list = dedupe([
      ...OFFLINE_UNIT_TESTS,
      ...MUTATION_TESTS,
      ...OFFLINE_E2E_TESTS,
      ...FULL_EXTRA_TESTS,
    ]);
  } else {
    list = dedupe([
      ...OFFLINE_UNIT_TESTS,
      ...MUTATION_TESTS,
      ...OFFLINE_E2E_TESTS,
    ]);
  }
  if (args.filter) {
    const q = args.filter.toLowerCase();
    list = list.filter((f) => f.toLowerCase().includes(q));
  }
  return list;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const tests = selectTests(args);

  if (args.listOnly) {
    tests.forEach((t, idx) => console.log(`${String(idx + 1).padStart(2)}. ${t}`));
    console.log(`\n共 ${tests.length} 項（mode=${args.mode}）`);
    return;
  }

  console.log(`\n[run-tests] mode=${args.mode} 共 ${tests.length} 項測試\n`);
  const t0 = Date.now();
  let passed = 0;

  for (let i = 0; i < tests.length; i++) {
    const rel = tests[i];
    const abs = path.join(ROOT, rel);
    const label = `[${i + 1}/${tests.length}] ${rel}`;
    const s0 = Date.now();
    const res = spawnSync(process.execPath, [abs], {
      cwd: ROOT,
      stdio: 'inherit',
      env: process.env,
    });
    const sec = ((Date.now() - s0) / 1000).toFixed(1);
    if (res.status !== 0) {
      console.error(`\n[run-tests] 失敗：${label}（exit=${res.status}, ${sec}s）`);
      process.exit(res.status || 1);
    }
    passed += 1;
    console.log(`[run-tests] ✓ ${label} (${sec}s)`);
  }

  const totalSec = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n[run-tests] 全部通過：${passed}/${tests.length}（${totalSec}s）\n`);
}

if (require.main === module) {
  main();
} else {
  module.exports = {
    OFFLINE_UNIT_TESTS,
    MUTATION_TESTS,
    OFFLINE_E2E_TESTS,
    FULL_EXTRA_TESTS,
    selectTests,
  };
}
