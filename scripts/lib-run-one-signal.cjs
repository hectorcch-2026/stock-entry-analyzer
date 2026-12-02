/**
 * 單次 build 的執行器（由 scripts/verify-trough-isolation.mjs 以子行程呼叫）。
 *
 * 為什麼要拆成子行程：見底核心的載入狀態是 signal-bundle 的模組級
 * 變數，同一行程內反覆「載入／卸載」會互相污染，導致對照組
 * 其實仍帶著見底資料——那會讓驗證變成假綠。
 * 每個組合一個乾淨行程，是唯一不會騙人的做法。
 *
 * 用法：node scripts/lib-run-one-signal.cjs <cutDate|__FULL__> <withTrough:0|1>
 * 輸出：一行 JSON（bundle 的判讀欄位）
 */
'use strict';

const path = require('path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const TC = require(ROOT + '/lib/trend-core.js');
const ALL = require(ROOT + '/tests/fixtures/nvda-daily.json');

const cutDate = process.argv[2];
const withTrough = process.argv[3] !== '0';

/* ---- 停用見底：把 trough-core 換成空 exports ---- */
if (!withTrough) {
  const TR_PATH = require.resolve(ROOT + '/lib/trough-core.js');
  const m = new Module(TR_PATH, null);
  m.filename = TR_PATH;
  m.loaded = true;
  m.exports = {};
  require.cache[TR_PATH] = m;
}

const SB = require(ROOT + '/lib/signal-bundle.js');

function cutAt(d) {
  const out = [];
  for (const b of ALL) {
    out.push(b);
    if (TC.isoDate(b.t) === d) return out.slice();
  }
  return null;
}

const bars = cutDate === '__FULL__' ? ALL : cutAt(cutDate);
if (!bars) {
  console.log(JSON.stringify({ error: 'CUT_NOT_FOUND', cutDate }));
  process.exit(0);
}

const b = SB.build({ bars });

/* 自檢：停用組不該有任何 trough 訊號，否則這個對照組是假的 */
const selfCheck = withTrough ? null : {
  troughCoreAbsent: b.sources.trough.ok === false,
  troughSignals: b.counts.trough,
  ok: b.sources.trough.ok === false && b.counts.trough === 0
    && b.sources.trough.note.indexOf('未載入') >= 0,
};

console.log(JSON.stringify({
  cutDate,
  withTrough,
  selfCheck,
  bias: b.bias,
  risk: b.risk,
  confidence: b.confidence,
  winner: b.winner ? { kind: b.winner.kind, label: b.winner.label, date: b.winner.date, age: b.winner.age } : null,
  conflicts: b.conflicts.map((c) => ({ id: c.id, severity: c.severity, resolution: c.resolution })),
  reasons: b.reasons,
  counts: b.counts,
  ok: b.ok,
  note: b.note,
  sourcesTrough: b.sources.trough,
  troughDetail: b.observations.filter((o) => o.kind === 'trough').map((o) => ({
    date: o.date, label: o.label, age: o.age, fresh: o.fresh,
    immediacy: o.immediacy, reliability: o.reliability,
  })),
}));
