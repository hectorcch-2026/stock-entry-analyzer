#!/usr/bin/env node
'use strict';

/**
 * VCP 特徵工程 — 單元測試（全離線、零依賴）
 *
 * 這一支的重點不是「看起來算對了」，而是三件容易錯且錯了不起眼的事：
 *
 *   ① **測量點**：前置蓄勢必須量在突破之前。量在突破日會讓所有案例
 *      看起來都沒有壓縮（實測 ATR 比從 0.46~1.72 變成 1.14~2.36）。
 *   ② **三態**：pass / fail / unknown。缺資料不等於不成立。
 *   ③ **百分位的邊界**：全部相同時必須是 0%，不是 100%。
 *      用「小於等於」會讓「極度壓縮」被判成「極度擴張」——完全相反。
 *
 * 每一條斷言都配一個對照組，否則「全部回 true」的假實作也會全綠。
 */

const assert = require('assert');
const vcp = require('../lib/vcp');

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

/* ------------------------------------------------------------
   造資料：可控的合成 K 線
   ------------------------------------------------------------ */

/**
 * 造一段「完美壓縮」的 K 線：價格幾乎不動、量很小。
 * 用來驗證「該通過的東西真的會通過」。
 *
 * ⚠ 初版這裡寫成完全平盤（所有價格相同），結果 ATR(5)/ATR(50) = 1.000、
 * VolSMA5/VolSMA50 = 1.000 —— 一條壓縮門檻都過不了。
 * 教訓：**「完全沒有波動」不等於「波動被壓縮」**。壓縮是相對的，
 * 必須有「先大後小」的過程才量得出來。這也正好對應真實 VCP：
 * 前面有一段較大的波動，然後逐漸收窄。
 *
 * 所以這個 fixture 造的是：前段隨機震盪（波動大）、後段收窄（波動小）。
 */
function mkFlat(n, { price = 100, drift = 0, vol = 1e6, seed = 1 } = {}) {
  const out = [];
  // 固定種子的偽隨機，確保測試可重現（不用 Math.random）
  let s = seed;
  const rnd = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;   // [0,1)
  };

  for (let i = 0; i < n; i += 1) {
    const c = price + drift * i;
    /*
     * 波動包絡：前 80% 振幅 1.5%，最後 20% 衰減到 0.15%。
     * 這樣 ATR(5) 只看到尾端的低波動，ATR(50) 還記得前面的高波動，
     * 比值才會真的 < 1。量能同理衰減。
     */
    const frac = i / n;
    const env = frac < 0.8 ? 1 : Math.max(0.1, 1 - (frac - 0.8) * 4.5);
    const amp = 0.015 * env;
    const noise = (rnd() - 0.5) * 2;      // [-1,1]
    const o = c * (1 + noise * amp * 0.5);
    const h = Math.max(o, c) * (1 + amp * 0.6);
    const l = Math.min(o, c) * (1 - amp * 0.6);
    const volEnv = frac < 0.8 ? 1 : Math.max(0.35, 1 - (frac - 0.8) * 3.2);
    out.push({ t: Date.UTC(2020, 0, 1) + i * 86400000,
      o, h, l, c, v: vol * volEnv });
  }
  return out;
}

/** 在既有序列的最後補一根「跳空爆量長紅」 */
function appendBreakout(bars, { gap = 0.04, gain = 0.07, rvol = 3 } = {}) {
  const prev = bars[bars.length - 1];
  const o = prev.c * (1 + gap);
  const c = o * (1 + gain);
  const h = c * 1.001;
  const l = o * 0.999;
  const avgV = bars.slice(-20).reduce((a, b) => a + b.v, 0) / 20;
  const out = bars.concat([{ t: prev.t + 86400000, o, h, l, c, v: avgV * rvol }]);
  return out;
}

console.log('\n=== A 測量點：前置蓄勢必須量在突破之前 ===\n');

t('A1 setupIndex 預設為 i-1，且 date 與 setupDate 可區分', () => {
  const bars = appendBreakout(mkFlat(300));
  const i = bars.length - 1;
  const f = vcp.features(bars, i);
  assert.strictEqual(f.index, i);
  assert.strictEqual(f.setupIndex, i - 1, 'setupIndex 應預設為突破前一日');
  assert.notStrictEqual(f.date, f.setupDate, '突破日與蓄勢日不該是同一天');
});

t('A2 突破日自身的波動會污染 setup 特徵（證明量在 i 是錯的）', () => {
  /*
   * 這是整個模組最重要的一條。
   * 同一份資料、同一個門檻，只改測量點，結論就從「有壓縮」變成「沒壓縮」。
   */
  const bars = appendBreakout(mkFlat(300), { gap: 0.05, gain: 0.10, rvol: 5 });
  const i = bars.length - 1;

  const before = vcp.features(bars, i);                    // 量在 i-1
  const onDay = vcp.features(bars, i, { setupIndex: i });   // 量在 i（錯的）

  assert.ok(before.atrRatio != null && onDay.atrRatio != null);
  assert.ok(onDay.atrRatio > before.atrRatio * 1.5,
    `量在突破日應使 ATR 比顯著變大（${onDay.atrRatio.toFixed(3)} vs ${before.atrRatio.toFixed(3)}）`);
  // 而且大到會直接讓「壓縮」這條規則失效
  assert.ok(before.atrRatio < 0.65, '量在突破前一日時，合成的平盤應判為壓縮');
  assert.ok(onDay.atrRatio > 0.65, '量在突破當日時，同一份資料應判為沒有壓縮');
});

t('A3 setupIndex 越界時退回 i，不拋錯也不回 null', () => {
  const bars = mkFlat(300);
  const f = vcp.features(bars, 0, { setupIndex: -5 });
  assert.ok(f, '越界的 setupIndex 不該讓整個計算失敗');
  assert.strictEqual(f.setupIndex, 0, '應退回 i');
});

console.log('\n=== B 三態：缺資料不等於條件不成立 ===\n');

t('B1 歷史不足 → 特徵回 null，判定為 unknown（不是 fail）', () => {
  /*
   * 這是型態篩選最常犯的錯：新上市股歷史不夠，於是被算成
   * 「不符合型態」。但真相是「看不到」，這兩者在統計上必須分開，
   * 否則會系統性低估新股。
   */
  const bars = appendBreakout(mkFlat(30));   // 只有 30 根，遠不足 200
  const res = vcp.evaluate(bars, bars.length - 1);

  const byKey = {};
  for (const x of res.setup) byKey[x.key] = x;
  assert.strictEqual(byKey.trendOk.state, 'unknown', 'trendOk 需要 200 根，應為 unknown');
  assert.strictEqual(byKey.trendOk.pass, null, 'unknown 的 pass 必須是 null，不能是 false');
  assert.strictEqual(byKey.bbwPct.state, 'unknown', 'bbwPct 需要 139 根，應為 unknown');
  assert.strictEqual(res.verdict, 'unverifiable', '有 unknown 但無 fail → unverifiable');
});

t('B2 明確不達標 → fail（與 unknown 必須可區分）', () => {
  /*
   * 造一段「持續寬幅震盪」的資料：均線彼此距離很遠 ⇒ 明確不符合糾結。
   *
   * ⚠ 初版用 drift 造趨勢，結果 maSqueeze 只有 2.26%，**通過**了 2.5% 門檻。
   * 原因是均線糾結度只看「三條均線彼此的距離 / 價格」，在低波動的
   * 緩漲行情裡它們一樣靠得很近。要讓它明確不合格，必須讓振幅夠大
   * （實測振幅 12% ⇒ 3.16%），而不是讓價格走得遠。
   */
  const wide = mkFlat(300, { drift: 0 });
  // 把振幅放大：直接重寫成高振幅隨機盤整
  let s = 7;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const bars = wide.map((b, i) => {
    const amp = 0.12;
    const noise = (rnd() - 0.5) * 2;
    const c = 100 * (1 + noise * amp);
    const o = c * (1 + (rnd() - 0.5) * amp * 0.4);
    return { t: b.t, o, h: Math.max(o, c) * (1 + amp * 0.3), l: Math.min(o, c) * (1 - amp * 0.3), c, v: 1e6 };
  });

  const res = vcp.evaluate(bars, bars.length - 1);
  const byKey = {};
  for (const x of res.setup) byKey[x.key] = x;
  assert.strictEqual(byKey.maSqueeze.state, 'fail',
    `寬幅震盪應明確 fail，實得 ${byKey.maSqueeze.state} (${byKey.maSqueeze.value})`);
  assert.strictEqual(res.verdict, 'rejected');
});

t('B3 全數通過 → setupOk 為 true（對照組，證明 B1/B2 不是恆真）', () => {
  const bars = appendBreakout(mkFlat(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  const res = vcp.evaluate(bars, bars.length - 1);
  assert.strictEqual(res.setupOk, true, `setup 應全過，實際：${JSON.stringify(
    res.setup.filter((x) => x.state !== 'pass').map((x) => [x.key, x.state, x.value]))}`);
  assert.strictEqual(res.triggerOk, true, 'trigger 應全過');
});

console.log('\n=== C 百分位的邊界（越窄越好的指標，邊界必須正確） ===\n');

t('C1 全部相同 → 百分位 0%（不是 100%）', () => {
  /*
   * 用「小於等於」時，完全橫盤（所有值相同）會得到 100%，
   * 也就是「最窄的箱型被判成最寬」——結論完全相反。
   * 這個 bug 不會拋錯，只會讓整個 VCP 篩選反向運作。
   */
  const { percentileRank } = vcp._internals;
  assert.strictEqual(percentileRank([5, 5, 5, 5], 5), 0);
});

t('C2 最小值 → 0%，最大值 → 1−1/n', () => {
  const { percentileRank } = vcp._internals;
  const arr = [1, 2, 3, 4, 5];
  assert.strictEqual(percentileRank(arr, 1), 0);
  assert.ok(Math.abs(percentileRank(arr, 5) - 0.8) < 1e-12, '最大值應為 4/5');
});

t('C3 空陣列或非有限值 → null（不可回 0 假裝是最窄）', () => {
  const { percentileRank } = vcp._internals;
  assert.strictEqual(percentileRank([], 3), null);
  assert.strictEqual(percentileRank([1, 2], NaN), null);
});

console.log('\n=== D RVOL 的分母不含當日 ===\n');

t('D1 RVOL 分母用前 20 日，當日爆量不得抬高自己的分母', () => {
  /*
   * 若把當日算進分母，3 倍量會被稀釋成約 2.95 倍——而且爆量越大、
   * 低估越多。正好在最該被看見的時候最看不見。
   */
  const { smaAt } = vcp._internals;
  const vols = [];
  for (let i = 0; i < 21; i += 1) vols.push(100);
  vols.push(300);   // 第 21 根（index 21）爆量 3 倍
  const prev20 = smaAt(vols, 20, 20);
  assert.strictEqual(prev20, 100, '前 20 日均量應為 100，不含當日');
  assert.strictEqual(300 / prev20, 3, 'RVOL 應精確為 3.00');
});

t('D2 CLV 邊界：高=低（一字線）→ null，不假裝是強力收盤', () => {
  const { clv } = vcp._internals;
  // 一根完全沒有區間的 K 線
  assert.strictEqual(clv([10], [10], [10], 0), null,
    '沒有區間時，說「收盤貼近最高」是無意義的，應回 null');
  // 正常情況：收在最高
  assert.strictEqual(clv([11], [10], [11], 0), 1);
  // 收在最低
  assert.strictEqual(clv([11], [10], [10], 0), 0);
});

t('D3 ATR 比的方向性：先大後小 → <1；先小後大 → >1', () => {
  /*
   * 對照組設計：同一組振幅，只把「大波動」放在前段或後段。
   * 前段大、後段小 ⇒ 分子（近 5 日）小、分母（近 50 日）大 ⇒ 比值 < 1
   * 前段小、後段大 ⇒ 剛好相反 ⇒ 比值 > 1
   * 這才是「壓縮」在數值上的定義，比單點斷言可靠得多。
   */
  const { atrRatio } = vcp._internals;
  const build = (wideAtEnd) => {
    const n = 60;
    const hs = [], ls = [], cs = [];
    for (let i = 0; i < n; i += 1) {
      const isRecent = i >= n - 5;
      const wide = wideAtEnd ? isRecent : !isRecent;
      const c = 100;
      hs.push(c * (wide ? 1.10 : 1.001));
      ls.push(c * (wide ? 0.90 : 0.999));
      cs.push(c);
    }
    return atrRatio(hs, ls, cs, n - 1);
  };

  const compressed = build(false);   // wideAtEnd=false ⇒ 近期窄 ⇒ 壓縮
  const expanded = build(true);      // wideAtEnd=true  ⇒ 近期寬 ⇒ 擴張
  assert.ok(compressed < 0.5, `近期收窄時 ATR 比應遠小於 1，實得 ${compressed}`);
  assert.ok(expanded > 1.5, `近期放大時 ATR 比應遠大於 1，實得 ${expanded}`);
  assert.ok(compressed < expanded, '壓縮必須小於擴張（方向性檢查）');
});

console.log('\n=== E 判定結構：三模組是 AND，不是投票 ===\n');

t('E1 Trigger 缺一項 → 整體 rejected（不得因 Setup 很好而放行）', () => {
  const bars = appendBreakout(mkFlat(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  const i = bars.length - 1;
  // 把跳空改成 0.5%：遠低於 2.5% 門檻
  bars[i] = { ...bars[i], o: bars[i - 1].c * 1.005 };
  const res = vcp.evaluate(bars, i, { setupIndex: i - 1 });
  assert.strictEqual(res.triggerOk, false, '跳空不足應使 trigger 明確 false');
  assert.strictEqual(res.verdict, 'rejected', '即使 setup 全過，trigger 失敗仍應 rejected');
});

t('E2 確認模組未提供資料時為 null，不假裝通過', () => {
  const bars = appendBreakout(mkFlat(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  // 只算到最後一根，沒有次日
  const f = vcp.features(bars, bars.length - 1);
  const res = vcp.classify(f);          // 不經 evaluate，故無 f.next
  assert.strictEqual(res.confirmationOk, null, '沒有次日資料時應為 null');
  assert.strictEqual(res.confirmation.length, 0, '不該憑空產生確認條件');
  assert.strictEqual(res.verdict, 'breakout', 'Setup+Trigger 成立即可判 breakout');
});

t('E3 有次日資料時才產生確認條件，且 verdict 升級為 confirmed', () => {
  const bars = appendBreakout(mkFlat(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  // 補一根「次日不破缺口且收更高」的 K 線
  const last = bars[bars.length - 1];
  bars.push({ t: last.t + 86400000, o: last.c * 1.01, h: last.c * 1.03,
    l: last.c * 1.005, c: last.c * 1.02, v: last.v * 0.8 });
  const res = vcp.evaluate(bars, bars.length - 2);
  assert.strictEqual(res.confirmationOk, true, '次日守住缺口應為 true');
  assert.strictEqual(res.verdict, 'confirmed');
});

t('E4 次日回補缺口 → confirmed 變 false，整體 rejected', () => {
  const bars = appendBreakout(mkFlat(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  const last = bars[bars.length - 1];
  // 次日跌破突破日收盤（回補）
  bars.push({ t: last.t + 86400000, o: last.c * 0.98, h: last.c * 0.99,
    l: last.c * 0.95, c: last.c * 0.96, v: last.v * 0.7 });
  const res = vcp.evaluate(bars, bars.length - 2);
  assert.strictEqual(res.confirmationOk, false, '回補缺口應為 false');
  assert.strictEqual(res.verdict, 'rejected', '確認失敗應使整體 rejected');
});

console.log('\n=== F 門檻可覆寫（回測調參的前提） ===\n');

t('F1 覆寫門檻後判定會改變，且回報的 thresholds 跟著變', () => {
  const bars = appendBreakout(mkFlat(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  const i = bars.length - 1;
  const strict = vcp.evaluate(bars, i);
  // 把跳空門檻放寬到 100% ⇒ 任何跳空都不合格
  const loose = vcp.evaluate(bars, i, { gapMin: 1.0 });
  assert.strictEqual(strict.triggerOk, true);
  assert.strictEqual(loose.triggerOk, false, '放寬門檻後應該反而不通過（門檻被改成 100%）');
  assert.strictEqual(loose.thresholds.gapMin, 1.0, '回報的門檻應反映覆寫值');
});

t('F2 defaults 未被覆寫污染（每次呼叫都從乾淨的 VCP 開始）', () => {
  const bars = appendBreakout(mkFlat(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  vcp.evaluate(bars, bars.length - 1, { gapMin: 1.0 });
  assert.strictEqual(vcp.VCP.gapMin, 0.025, '覆寫不得改動模組層級的預設值');
});

t('F3 非法輸入一律回 null（fail-closed）', () => {
  assert.strictEqual(vcp.features(null, 0), null);
  assert.strictEqual(vcp.features([], 0), null);
  assert.strictEqual(vcp.features([{ t: 1, o: 1, h: 1, l: 1, c: 1, v: 1 }], 5), null);
  assert.strictEqual(vcp.features(mkFlat(10), 1.5), null);
  assert.strictEqual(vcp.evaluate(mkFlat(10), 999), null);
});

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
  process.exit(1);
}
