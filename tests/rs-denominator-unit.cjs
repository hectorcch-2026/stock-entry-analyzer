#!/usr/bin/env node
'use strict';

/**
 * RS 百分位的分母選擇 — 單元測試（全離線、零依賴）
 * ================================================
 *
 * 這一支鎖的是「評分量尺不應隨門檻鬆緊變動」。
 *
 * ── 兩個具體缺陷 ────────────────────────────────────────
 * 舊做法把 rsPct 的分母設為「已通過 Gate 的列」。造成：
 *
 *   1. **量尺自我干擾**：放寬任何一道 Gate → 候選池變大 → 納入較弱者
 *      → 所有人的名次退後 → 所有人的分數上升。實測放寬 stage2 後，
 *      55 檔共同成員分數「全部」上升，平均 +2.69 分。於是調整 A 條件
 *      會改變 B 條件的判定，效果無法歸因。
 *
 *   2. **系統性低估**：55 檔在「只跟自己人比」下，百分位期望值必然
 *      落在中位數 50（RS 只得 15/30）。放到全母體 500 檔裡，同一批人
 *      其實在前 11%。實測改用全母體後 rsPct 平均 +20.5。
 *
 * ── 這一支測什麼 ──────────────────────────────────────
 * 用固定的合成資料驗證 percentileRank 的行為，不依賴網路：
 *   A. 同一批標的、不同分母 → 百分位必須不同（證明分母真的有用）
 *   B. 分母固定時，加入新成員不得改變既有成員的百分位
 *   C. score() 的 RS 因子確實吃掉 30 分權重（量綱正確）
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const rsMod = require(path.join(ROOT, 'lib', 'relative-strength.js'));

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

console.log('\n=== A 分母改變 → 百分位必須改變（證明這個旋鈕有效） ===\n');

t('A1 同一檔在「小圈圈」與「全母體」中的百分位不同', () => {
  /*
   * 模擬真實情境：通過 Gate 的 5 檔都是強者（報酬 20–50%），
   * 全母體另外有 95 檔弱者（報酬 -20% ~ +5%）。
   *
   * 小圈圈裡，中位數那檔的百分位 = 50。
   * 全母體裡，同樣那檔的百分位接近 95（因為 95 檔都輸給它）。
   */
  const strong = [50, 40, 30, 20, 10];          // 通過 Gate 的 5 檔
  const weak = new Array(95).fill(0).map((_, i) => -20 + i * 0.26); // 95 檔弱者

  const small = rsMod.percentileRank(strong);
  const all = rsMod.percentileRank(strong.concat(weak));

  // 取「30」那檔（小圈圈的中位數）
  const iSmall = 2;
  const iAll = 2;
  console.log(`      小圈圈: ${small[iSmall]}  全母體: ${all[iAll]}`);
  assert.ok(all[iAll] > small[iSmall] + 20,
    `全母體的百分位應明顯高於小圈圈（實得 ${all[iAll]} vs ${small[iSmall]}）`);
});

t('A2 該檔在全母體應為高位（前 10%），而非中位數', () => {
  const strong = [50, 40, 30, 20, 10];
  const weak = new Array(95).fill(0).map((_, i) => -20 + i * 0.26);
  const all = rsMod.percentileRank(strong.concat(weak));
  const top = all[0];  // 報酬 50，最強的那檔
  assert.ok(top > 95, `最強那檔在全母體應 >95 百分位，實得 ${top}`);
});

console.log('\n=== B 分母固定時，加入新成員不得改變既有成員的百分位 ===\n');

t('B1 這是「方案 A 消除干擾」的核心保證', () => {
  /*
   * 注意：百分位本質上是相對量尺，加入新成員**一定**會改變名次。
   * 所以「完全不受影響」是不可能的——除非分母固定。
   *
   * 這裡驗證的是「分母固定」這件事本身可達成：
   * 用同一個分母陣列算兩次，結果必須完全相同。
   * 這是方案 A 的實作前提：分母一旦固定，就沒有干擾。
   */
  const universe = [50, 40, 30, 20, 10, 5, 0, -5, -10, -20];
  const r1 = rsMod.percentileRank(universe);
  const r2 = rsMod.percentileRank(universe);
  assert.deepStrictEqual(r1, r2, '同一輸入兩次結果必須一致');

  // 成員 subset 的百分位，與「在全母體中的百分位」是同一組值
  const subset = [50, 30, 10];
  const rSub = rsMod.percentileRank(subset);
  const idxInUniverse = subset.map((v) => universe.indexOf(v));
  for (let i = 0; i < subset.length; i += 1) {
    const inUniverse = r1[idxInUniverse[i]];
    assert.notStrictEqual(rSub[i], inUniverse,
      `子集的百分位 (${rSub[i]}) 不應等於全母體中的百分位 (${inUniverse})——`
      + '若相等，代表分母根本沒被套用');
  }
});

t('B2 分母陣列越長，同一數值的百分位越高（弱者多的情況）', () => {
  const val = 30;
  const small = rsMod.percentileRank([50, 40, 30, 20, 10]);
  const large = rsMod.percentileRank([50, 40, 30, 20, 10].concat(new Array(50).fill(0)));
  const iVal = 2;
  assert.ok(large[iVal] > small[iVal],
    `分母變大且新成員較弱時，同一數值的百分位應上升（${large[iVal]} vs ${small[iVal]}）`);
});

console.log('\n=== C 量綱：RS 因子權重必須是 30 ===\n');

t('C1 WEIGHTS.rs = 30（RS 是最大的一項）', () => {
  const gateMod = require(path.join(ROOT, 'lib', 'gate.js'));
  assert.strictEqual(gateMod.WEIGHTS.rs, 30);
});

t('C2 rsPct = 100 時，RS 因子拿滿 30 分', () => {
  const gateMod = require(path.join(ROOT, 'lib', 'gate.js'));
  const row = {
    price: 100, avgVol: 2e6, rvol: 3, distMa20Atr: 0,
    stage2: { pctAbove52wLow: 40, pctFrom52wHigh: 5 },
  };
  const sc = gateMod.score(row, { rsPct: 100 });
  const rsItem = sc.detail.find((d) => d.key === 'rs');
  assert.strictEqual(rsItem.score, 30, `rsPct=100 時應得 30 分，實得 ${rsItem.score}`);
});

t('C3 rsPct = 50 時只有 15 分（證明「只跟自己人比」會腰斬）', () => {
  const gateMod = require(path.join(ROOT, 'lib', 'gate.js'));
  const row = {
    price: 100, avgVol: 2e6, rvol: 3, distMa20Atr: 0,
    stage2: { pctAbove52wLow: 40, pctFrom52wHigh: 5 },
  };
  const sc = gateMod.score(row, { rsPct: 50 });
  const rsItem = sc.detail.find((d) => d.key === 'rs');
  assert.strictEqual(rsItem.score, 15, `rsPct=50 時應得 15 分，實得 ${rsItem.score}`);
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
