#!/usr/bin/env node
'use strict';

/**
 * 盈虧比口徑（標準 S5 · R1 主線）— 單元測試（全離線、零依賴）
 * ============================================================
 * 執行：node tests/risk-reward-basis-unit.cjs
 *
 * ── 這支測試為什麼必須存在 ────────────────────────────────
 *
 * 盈虧比有兩個算法，而且**兩個都「看起來合理」**：
 *
 *   · 買區口徑 (target − upper) / (upper − stop)
 *     → 回答「回到我的價位後划不划算」
 *   · 現價口徑 (target − price) / (price − stop)
 *     → 回答「我現在進場划不划算」
 *
 * 卡片上兩者都是一個漂亮的小數，差別只在分母用哪個價。這種 bug
 * 在畫面上**完全看不出來**——1.78 和 0.20 都是合法數字，只有拿真實
 * 價位重算一次才會露出來（VRSN：買區 1.78 vs 現價 0.20）。
 *
 * ── 為什麼測純函式而不是整份 /api/analyze ─────────────────
 *
 * buildBuyZone 的買區本身是「以現價為輸入」算出來的，所以想構造
 * 「現價剛好在買區上緣外 0.1%」這種定點，改 price 會同時把買區推走，
 * 測不到。rrBasis 把邊界判定抽成純函式後，五種狀態可以直接餵。
 *
 * ── 為什麼連「不適用」也要測 ──────────────────────────────
 *
 * 現價貼在停損上時，分母趨零會生出 30:1 這種假的好數字。
 * 那不是「很好的機會」，是「隔天跳空就停損」。所以邊界情況必須
 * 回 null + 原因，而不是回一個大數字——這條規則一旦退化成
 * 「有值就顯示」，使用者會在最危險的價位看到最漂亮的盈虧比。
 */

const assert = require('assert');
const { buildBuyZone, rrBasis } = require('../lib/analyzer');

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
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

/* 固定盤面：現價 100、ATR 4、最近支撐 100/96、遠方壓力 120。
   跑出來的買區 92.80 ~ 95.38、停損 88.80、目標 120（壓力位比 3 ATR
   更遠，所以採用壓力位）。用例共用同一組價位，避免每個測試自己編
   一套，導致「換一組盤面就測不到」。 */
const Z = { lower: 92.8, upper: 95.38, stop: 88.8, target: 120 };

function mk(price) {
  return {
    price: price,
    atr: 4,
    supports: [{ price: 100 }, { price: 96 }],
    mas: [{ period: 20, value: 101 }, { period: 60, value: 95 }],
    boll: { mid: 102, lower: 94 },
    fib: null,
    resistances: [{ price: 120 }],
  };
}

const round2 = (n) => Math.round(n * 100) / 100;

console.log('\n盈虧比口徑（標準 S5）');

/* ── 1. 追高：現價高於買區上緣 ─────────────────────────── */
t('S5 現價高於買區：state=above，現價口徑 1.79 遠低於買區口徑 3.74', () => {
  const b = rrBasis(100, Z.lower, Z.upper, Z.stop, Z.target);
  assert.strictEqual(b.entryZoneState, 'above', `實得 ${b.entryZoneState}`);
  assert.strictEqual(b.rrStatus, 'ok', `實得 ${b.rrStatus}`);
  assert.strictEqual(b.riskRewardAtPrice, 1.79, `實得 ${b.riskRewardAtPrice}`);
  const zone = round2((Z.target - Z.upper) / (Z.upper - Z.stop));
  assert.strictEqual(zone, 3.74, `買區口徑前提失效：${zone}`);
  assert.ok(b.riskRewardAtPrice < zone, '追高時現價口徑必須低於買區口徑');
});

/* ── 2. 區間內：兩個口徑都有效，現價口徑更高 ──────────── */
t('S5 現價在買區內：state=inside，現價口徑 5 高於買區口徑', () => {
  const b = rrBasis(94, Z.lower, Z.upper, Z.stop, Z.target);
  assert.strictEqual(b.entryZoneState, 'inside', `實得 ${b.entryZoneState}`);
  assert.strictEqual(b.rrStatus, 'ok', `實得 ${b.rrStatus}`);
  assert.strictEqual(b.riskRewardAtPrice, 5, `實得 ${b.riskRewardAtPrice}`);
});

/* ── 3. 低於買區：更便宜，但一樣要能算 ────────────────── */
t('S5 現價低於買區：state=below 且照常計算（13.18）', () => {
  const b = rrBasis(91, Z.lower, Z.upper, Z.stop, Z.target);
  assert.strictEqual(b.entryZoneState, 'below', `實得 ${b.entryZoneState}`);
  assert.strictEqual(b.rrStatus, 'ok', `實得 ${b.rrStatus}`);
  assert.strictEqual(b.riskRewardAtPrice, 13.18, `實得 ${b.riskRewardAtPrice}`);
});

/* ── 4. 邊界：現價已達目標 → 不給數字 ─────────────────── */
t('S5 現價等於目標價：riskRewardAtPrice=null、rrStatus=above_target', () => {
  const b = rrBasis(120, Z.lower, Z.upper, Z.stop, Z.target);
  assert.strictEqual(b.riskRewardAtPrice, null, `實得 ${b.riskRewardAtPrice}`);
  assert.strictEqual(b.rrStatus, 'above_target', `實得 ${b.rrStatus}`);
});

/* ── 5. 邊界：現價跌破停損 → 不給數字 ─────────────────── */
t('S5 現價等於停損：riskRewardAtPrice=null、rrStatus=below_stop', () => {
  const b = rrBasis(88.8, Z.lower, Z.upper, Z.stop, Z.target);
  assert.strictEqual(b.riskRewardAtPrice, null, `實得 ${b.riskRewardAtPrice}`);
  assert.strictEqual(b.rrStatus, 'below_stop', `實得 ${b.rrStatus}`);
});

/* ── 6. 邊界：分母趨零 → 判不適用，不得輸出假的高盈虧比 ── */
t('S5 停損距離 < 0.5%：判 stop_too_close 而不是給出 311:1', () => {
  const b = rrBasis(88.9, Z.lower, Z.upper, Z.stop, Z.target);
  const denomPct = (88.9 - Z.stop) / 88.9;
  assert.ok(denomPct < 0.005, `前提失效：停損距離 ${(denomPct * 100).toFixed(2)}% 應 < 0.5%`);
  assert.strictEqual(b.riskRewardAtPrice, null, `實得 ${b.riskRewardAtPrice}`);
  assert.strictEqual(b.rrStatus, 'stop_too_close', `實得 ${b.rrStatus}`);
});

/* ── 7. 缺值：不得假裝 ok ─────────────────────────────── */
t('S5 價格／目標／停損缺值：rrStatus=unavailable 而不是 ok', () => {
  assert.strictEqual(rrBasis(0, Z.lower, Z.upper, Z.stop, Z.target).rrStatus, 'unavailable');
  assert.strictEqual(rrBasis(100, Z.lower, Z.upper, Z.stop, 0).rrStatus, 'unavailable');
  assert.strictEqual(rrBasis(100, Z.lower, Z.upper, 0, Z.target).rrStatus, 'unavailable');
  assert.strictEqual(rrBasis(0, Z.lower, Z.upper, Z.stop, Z.target).riskRewardAtPrice, null);
});

/* ── 8. 整合：buildBuyZone 真的有把四個欄位吐出來 ───────── */
t('S5 buildBuyZone 輸出四個欄位，且買區口徑與 legacy riskReward 同值', () => {
  const z = buildBuyZone(mk(100));
  ['riskRewardAtPrice', 'riskRewardAtZone', 'rrStatus', 'entryZoneState'].forEach((k) => {
    assert.ok(Object.prototype.hasOwnProperty.call(z, k), `buyZone 缺少欄位 ${k}`);
  });
  assert.strictEqual(z.riskRewardAtZone, z.riskReward,
    'riskRewardAtZone 必須等於 legacy riskReward（同一口徑兩個名字）');
  assert.strictEqual(z.rrStatus, 'ok', `實得 ${z.rrStatus}`);
  assert.ok(z.riskRewardAtPrice < z.riskReward,
    `現價 ${mk(100).price} 高於買區上緣 ${z.upper}，現價口徑(${z.riskRewardAtPrice})應低於買區口徑(${z.riskReward})`);
});

/* ── 9. 整合：同一檔股票，兩個口徑都必須可被前端取得 ───── */
t('S5 buildBuyZone 的現價口徑可用回傳價位重算（誤差 < 0.02）', () => {
  const z = buildBuyZone(mk(94));
  const manual = (z.target - 94) / (94 - z.stopLoss);
  assert.ok(Math.abs(z.riskRewardAtPrice - manual) < 0.02,
    `手算 ${round2(manual)} vs 回傳 ${z.riskRewardAtPrice}`);
});

/* ── 10. 不變式：買區定義在現價下方，所以「追高」是常態不是例外 ──
   upper = min(anchor × 1.004, price × 0.999)，恆小於 price。
   這代表每次分析時，現價幾乎一定高於買區上緣 —— 買區口徑的
   盈虧比因此系統性偏高，不是偶發誤差。這條不變式一旦被改掉
   （例如允許買區高於現價），上面的結論與文案都要重算，所以鎖在這裡。 */
t('S5 不變式：買區上緣恆低於現價（追高是常態，故現價口徑必須是主口徑）', () => {
  [60, 94, 100, 155].forEach((p) => {
    const z = buildBuyZone(mk(p));
    assert.ok(z.upper < p,
      `現價 ${p} 時買區上緣 ${z.upper} 未低於現價（不變式被破壞）`);
    assert.strictEqual(z.entryZoneState, 'above', `現價 ${p} 時 state=${z.entryZoneState}`);
  });
});

console.log(`\n結果：${pass} 通過 / ${fail} 失敗`);
if (fail) {
  failures.forEach((f) => console.log(`  · ${f.name}\n    ${f.msg}`));
  process.exit(1);
}
