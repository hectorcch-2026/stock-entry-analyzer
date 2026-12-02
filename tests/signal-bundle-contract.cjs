#!/usr/bin/env node
'use strict';

/**
 * signal-bundle 呼叫契約 — 入口形式與出口鍵值
 * =============================================
 *
 * 執行：node tests/signal-bundle-contract.cjs
 *       npm run test:signal-contract
 *
 * ── 這支測試在防什麼 ─────────────────────────────────────────
 *
 * signal-bundle.build() 有兩個互相獨立的失效點，而且兩者的症狀
 * 完全一樣：**回傳看起來正常，但一個信號都沒有。**
 *
 *   ① 入口參數形式不一致
 *      前端與腳本用 `build({ bars })`，server.js 用 `build(bars, opts)`。
 *      陣列沒有 .bars 屬性 → bars 變 [] → 命中「序列為空」early return
 *      → ok:false，所有信號歸零。
 *
 *   ② 出口缺 peaks / troughs 鍵
 *      就算參數餵對，build() 原本只回 observations（用 kind 區分的
 *      混合陣列），沒有 peaks / troughs。而 server.js 兩處都在讀
 *      `bundle.peaks` / `bundle.troughs` → 永遠 undefined。
 *
 * ── 為什麼這個 bug 能活這麼久（測試的設計依據）──────────────
 *
 * 三重靜音讓它幾乎不可能被發現：
 *
 *   · build() 不拋錯。它回一個 ok:false 的空結果，這是合法回傳值。
 *   · 呼叫端都用 `bundle.peaks || []` 兜底。undefined 變空陣列，
 *     連 TypeError 都不會有。
 *   · 前端 K 線圖自己用正確寫法算過一遍，所以**圖上有箭頭**。
 *
 * 於是使用者看到的一切都正常，只有兩處默默壞掉：
 *   · AI 委員會的量化上下文（signals 全歸零，模型看不到任何信號）
 *   · 伺服器重繪的委員會圖表（一個箭頭都不畫）
 *
 * 所以這裡的斷言全部是「必須拿到非空的真實信號」，
 * 而不是「函式沒拋錯」——後者在這兩個 bug 下完全會通過。
 *
 * 資料：tests/fixtures/nvda-daily.json（2511 根，離線可重現）。
 * 選 NVDA 是因為它的歷史足夠長，必然同時含見頂與見底信號；
 * 若用短序列，可能剛好沒有任何信號，斷言就會變成空轉。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SB = require(path.join(ROOT, 'lib', 'signal-bundle.js'));

const RAW = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'nvda-daily.json'), 'utf8')
);
/* fixture 可能是 {bars:[...]} 或直接陣列，兩種都容錯 */
const BARS = Array.isArray(RAW) ? RAW : (RAW.bars || RAW.candles || RAW);

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; failures.push({ name, msg: e.message }); console.log(`  ✗ ${name}\n      ${e.message}`); }
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg}（期望 ${b}，實得 ${a}）`); }

console.log('\nA. 前置：fixture 可用且確實含信號');
t('A1 fixture 有足夠的日線', () => {
  ok(BARS.length > 200, `fixture 只有 ${BARS.length} 根，不足以產生信號`);
});
t('A2 基準呼叫（物件形式）確實產出信號', () => {
  const b = SB.build({ bars: BARS });
  ok(b.ok === true, `ok=false：${b.note}`);
  const n = (b.peaks || []).length + (b.troughs || []).length;
  ok(n > 0, '這個 fixture 一個信號都沒有，後續斷言會變成空轉');
});

console.log('\nB. 入口：陣列與物件兩種形式必須等價');
t('B1 build(bars) 不得回「序列為空」', () => {
  const b = SB.build(BARS);
  eq(b.ok, true, `build(bars) 失敗：${b.note}`);
  ok(b.note === '', `不該有 note，實得「${b.note}」`);
  eq(b.bars, BARS.length, 'bars 數量不符');
});
t('B2 build({bars}) 與 build(bars) 的計數完全一致', () => {
  const a = SB.build(BARS);
  const c = SB.build({ bars: BARS });
  eq(a.bars, c.bars, 'bars 不一致');
  eq((a.peaks || []).length, (c.peaks || []).length, 'peaks 數量不一致');
  eq((a.troughs || []).length, (c.troughs || []).length, 'troughs 數量不一致');
  eq((a.observations || []).length, (c.observations || []).length, 'observations 數量不一致');
});
t('B3 第二個參數（opts）在陣列形式下仍然有效', () => {
  /*
   * server.js 的實際寫法是 sb.build(daily, { symbol })。
   * 若正規化時把第二個參數吃掉，symbol 會消失。
   */
  const a = SB.build(BARS, { symbol: 'NVDA' });
  ok(a.ok === true, `opts 在陣列形式下失效：${a.note}`);
  eq(a.asOf && a.asOf.idx != null, true, 'asOf 缺失');
});
t('B4 空陣列仍走 early return（正規化不得掩蓋真的沒資料）', () => {
  const b = SB.build([]);
  eq(b.ok, false, '空陣列不該回 ok:true');
  ok(/序列為空/.test(b.note), `空陣列的 note 應說明序列為空，實得「${b.note}」`);
});
t('B5 空結果也要有 peaks / troughs 陣列（不是 undefined）', () => {
  /*
   * `欄位不存在` 與 `欄位是空陣列` 在下游是兩種語意：
   * 前者 JSON 序列化時整個鍵會消失，呼叫端拿到 undefined。
   */
  const b = SB.build([]);
  ok(Array.isArray(b.peaks), 'peaks 不是陣列');
  ok(Array.isArray(b.troughs), 'troughs 不是陣列');
});

console.log('\nC. 出口：peaks / troughs 必須存在且與 observations 一致');
t('C1 成功回傳含 peaks 與 troughs 鍵', () => {
  const b = SB.build({ bars: BARS });
  ok(Array.isArray(b.peaks), 'peaks 不是陣列（server.js 直接讀這個鍵）');
  ok(Array.isArray(b.troughs), 'troughs 不是陣列（server.js 直接讀這個鍵）');
});
t('C2 peaks/troughs 與 observations 的 kind 分布一致', () => {
  const b = SB.build({ bars: BARS });
  const obsPeak = b.observations.filter((o) => o.kind === 'peak').length;
  const obsTrough = b.observations.filter((o) => o.kind === 'trough').length;
  eq(b.peaks.length, obsPeak, 'peaks 與 observations 的 peak 數不符');
  eq(b.troughs.length, obsTrough, 'troughs 與 observations 的 trough 數不符');
});
t('C3 陣列形式也拿得到非空 peaks 或 troughs', () => {
  /*
   * 這是本次修復的核心斷言：server.js 那兩處就是這個形式。
   * 修復前這裡必定是 0。
   */
  const b = SB.build(BARS);
  const n = b.peaks.length + b.troughs.length;
  ok(n > 0, `陣列形式下 peaks/troughs 全空（修復前就是這樣），共 ${n} 個`);
});
t('C4 couch 出來的元素帶 age 與 fresh 欄位', () => {
  /*
   * server.js 的 toLocal() 讀 price / date / stage。
   * 前端摘要卡讀 age / fresh。缺了這些，下游只能顯示 undefined。
   */
  const b = SB.build(BARS);
  const all = b.peaks.concat(b.troughs);
  ok(all.length > 0, '沒有樣本可驗證');
  for (const o of all) {
    ok(o.age != null && isFinite(o.age), `信號 ${o.label} 缺 age`);
    ok(o.fresh === true || o.fresh === false, `信號 ${o.label} 的 fresh 不是布林`);
    ok(o.date != null, `信號 ${o.label} 缺 date`);
  }
});
t('C5 troughs 帶真底價位（與見頂的真頂價位對稱）', () => {
  const b = SB.build(BARS);
  ok(b.troughs.length > 0, '沒有見底樣本可驗證');
  for (const tr of b.troughs) {
    ok(tr.troughPrice != null && isFinite(tr.troughPrice),
      `見底 ${tr.label} 缺 troughPrice（前端標記與風報比都要用它）`);
    ok(tr.reboundFromTrough != null && isFinite(tr.reboundFromTrough),
      `見底 ${tr.label} 缺 reboundFromTrough（immediacy 判定要用它）`);
  }
});

console.log('\nD. 不得為了修契約而改變既有判定');
t('D1 bias / risk / winner 與修復前語意相同', () => {
  /*
   * 這支測試不驗「算得對不對」（那是 signal-bundle.cjs 的責任），
   * 只驗「補欄位沒有意外動到判定結果」。
   *
   * ⚠ risk 的合法值域包含 'elevated'，不是只有 none/low/medium/high。
   *   我第一版照直覺寫了四級，測試當場就以「risk 值異常：elevated」
   *   失敗——而那是**測試的假設錯了，不是程式錯了**。
   *   這正是這類斷言該做的事：它逼我去讀實際值域，而不是憑印象。
   */
  const b = SB.build({ bars: BARS });
  ok(['bullish', 'bearish', 'neutral'].includes(b.bias), `bias 值異常：${b.bias}`);
  ok(['none', 'low', 'medium', 'high', 'elevated'].includes(b.risk), `risk 值異常：${b.risk}`);
  ok(b.winner == null || ['peak', 'trough', 'trend'].includes(b.winner.kind),
    'winner.kind 異常');
});
t('D2 toPromptBlock 仍可運作（它讀 observations，不是 peaks）', () => {
  const b = SB.build({ bars: BARS });
  const txt = SB.toPromptBlock(b);
  ok(typeof txt === 'string' && txt.length > 0, 'toPromptBlock 回傳空字串');
});

console.log(`\n${'='.repeat(56)}`);
console.log(`通過 ${pass} / 失敗 ${fail}`);
if (fail) {
  console.log('\n失敗明細：');
  for (const f of failures) console.log(`  · ${f.name}\n      ${f.msg}`);
  process.exit(1);
}
console.log('全部通過');
