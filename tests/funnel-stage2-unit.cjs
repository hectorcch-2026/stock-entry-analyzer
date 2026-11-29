#!/usr/bin/env node
'use strict';

/**
 * 漏斗的 stage2 逐條件診斷 — 單元測試（全離線、零依賴）
 * ================================================
 *
 * 這一支鎖的是「漏斗能不能回答『是哪一條在擋人』」。
 *
 * ── 為什麼這個能力值得一條測試 ────────────────────────────
 * `byCode` 只有一個 `stage2` 格。於是 370 檔被擋這件事，只呈現成
 * 一個數字，看不出是哪一條均線條件造成的。而「要放寬哪一條」
 * 完全取決於這個分佈——沒有它，任何放寬提案都是猜的。
 *
 * 本專案為此寫過一支一次性探針才拿到數字。探針不會有人再跑第二次，
 * 所以把它固化成 funnel 的一部分，並用測試鎖住語意。
 *
 * ── 最關鍵的一條語意 ──────────────────────────────────────
 * 分子只算「唯一障礙是 stage2」的列。若把同時因 adr / avgVol 被擋的
 * 列也算進來，數字會從 234 虛胖到 370，而放寬 stage2 對那些列
 * 毫無幫助（它們還有別的問題）。這個區分是整個統計的重點。
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const gateMod = require(path.join(ROOT, 'lib', 'gate.js'));

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

/** 造一列通過所有關卡、stage2 六條全過的基準 */
function mkRow(stage2Override = {}) {
  return {
    symbol: 'TEST',
    price: 100,
    bars: 400,
    gaps60: 0,
    lastBarOpen: false,
    priceAdj: 'adj',
    adrPct: 3.5,
    avgVol: 2e6,
    atrPct: 3,
    distAtr: 2,
    zoneLower: 95, zoneUpper: 98, zoneStop: 92, zoneTarget: 108,
    stage2: {
      aboveMa50: true, aboveMa150: true, aboveMa200: true,
      ma150AboveMa200: true, ma50AboveLong: true, ma200Rising: true,
      pctFrom52wHigh: 8, pctAbove52wLow: 42,
      ...stage2Override,
    },
  };
}

console.log('\n=== A gate() 回傳逐條件診斷 ===\n');

t('A1 六條全過 → missingStage2 為空陣列', () => {
  const g = gateMod.gate(mkRow());
  assert.deepStrictEqual(g.missingStage2, []);
  assert.strictEqual(g.pass, true);
});

t('A2 缺一條 → missingStage2 只含那一條', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false }));
  assert.deepStrictEqual(g.missingStage2, ['aboveMa50']);
  assert.ok(g.codes.includes('stage2'));
});

t('A3 缺三條 → 三條都列出，且順序固定', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false, ma200Rising: false, aboveMa150: false }));
  // 順序必須穩定，否則跨次比較的分佈無法對齊
  assert.deepStrictEqual(g.missingStage2, ['aboveMa150', 'ma200Rising', 'aboveMa50']);
});

t('A4 沒有均線資料 → missingStage2 為 null（不是空陣列）', () => {
  /*
   * 這個 null/[] 的分野是關鍵：
   *   []   = 評估過，六條全過
   *   null = 沒評估（缺資料）
   * 若把 null 當成 []，統計會把「資料不足」算成「趨勢很好」。
   */
  const row = mkRow();
  row.stage2 = null;
  const g = gateMod.gate(row);
  assert.strictEqual(g.missingStage2, null, 'noStage 時應為 null');
  assert.ok(g.codes.includes('noStage'));
});

t('A5 requireStage2 關閉時 → missingStage2 為 null', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false }), { requireStage2: false });
  assert.strictEqual(g.missingStage2, null, '未啟用檢查時不應產生診斷');
  assert.ok(!g.codes.includes('stage2'));
});

console.log('\n=== B 診斷不影響原有的通過／否決判定 ===\n');

t('B1 加了診斷後，六條全過者仍 pass', () => {
  const g = gateMod.gate(mkRow());
  assert.strictEqual(g.pass, true);
  assert.deepStrictEqual(g.codes, []);
});

t('B2 加了診斷後，缺一條者仍 fail 且 codes 只有 stage2', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false }));
  assert.strictEqual(g.pass, false);
  assert.deepStrictEqual(g.codes, ['stage2']);
});

t('B3 同時缺 stage2 與其他條件時，兩者都要回報', () => {
  // 模擬「缺均線 + 振幅不足」的組合：診斷不可吃掉其他代碼
  const row = mkRow({ aboveMa50: false });
  row.adrPct = 1.0;
  const g = gateMod.gate(row);
  assert.ok(g.codes.includes('stage2'), '應含 stage2');
  assert.ok(g.codes.includes('adr'), '應含 adr');
  assert.deepStrictEqual(g.missingStage2, ['aboveMa50'], '診斷仍應正確');
});

console.log('\n=== C 六個條件的 key 必須固定（統計才能跨日比較） ===\n');

t('C1 key 名稱固定且齊全', () => {
  const all = ['aboveMa150', 'aboveMa200', 'ma150AboveMa200', 'ma200Rising', 'ma50AboveLong', 'aboveMa50'];
  // 全部關掉 → 六個 key 全出現
  const off = {};
  for (const k of all) off[k] = false;
  const g = gateMod.gate(mkRow(off));
  assert.deepStrictEqual(g.missingStage2.slice().sort(), all.slice().sort());
});

t('C2 診斷只用這六個 key，不會冒出新的', () => {
  const allowed = new Set(['aboveMa150', 'aboveMa200', 'ma150AboveMa200',
    'ma200Rising', 'ma50AboveLong', 'aboveMa50']);
  const off = {};
  for (const k of allowed) off[k] = false;
  const g = gateMod.gate(mkRow(off));
  for (const k of g.missingStage2) {
    assert.ok(allowed.has(k), `出現了未定義的 key: ${k}`);
  }
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
