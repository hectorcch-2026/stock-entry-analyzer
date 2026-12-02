'use strict';

/**
 * market-breadth 單元測試
 * ================================================================
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * 三個具體的失敗模式，全部都不會拋錯：
 *
 * ① **`pctAbove` 把「不知道」算成「全面看空」**
 *    ma50 為 null 的股票若進分母，`price >= null` 在 JS 是 `price >= 0`，
 *    恆真 → 寬度虛高；反之若把 null 當 false → 寬度虛低。
 *    兩個方向都會讓燈號錯，而且都不報錯。
 *
 * ② **紅燈的「或」條件讓單一指標獨裁**
 *    規格原文的 `spyDistDays25 >= 6` 是或條件。照字面實作，
 *    寬度 62.7% 的健康市場會因為 25 天內累積 9 個派發日被判「不開新倉」。
 *    這是實跑資料抓到的，見 A8。
 *
 * ③ **門檻邊界差一**
 *    `>=` 與 `>` 混用會讓 50% 這種剛好落在門檻上的值被判到錯誤的燈號。
 *    這種錯在行情剛好走到邊界時才出現，平常看不出來。
 */

const B = require('../lib/market-breadth');

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`  ✗ ${name}${detail ? '\n      ' + detail : ''}`);
  }
}

function eq(got, want, name) {
  ok(got === want, name, `期望 ${JSON.stringify(want)}，實得 ${JSON.stringify(got)}`);
}

/* 造 n 根單調序列，可指定收盤價生成函式 */
function makeBars(n, closeFn, volFn) {
  const bars = [];
  for (let i = 0; i < n; i++) {
    const c = closeFn(i);
    bars.push({
      t: Date.UTC(2026, 0, 1) + i * 86400000,
      o: c, h: c * 1.005, l: c * 0.995, c,
      v: volFn ? volFn(i) : 1000,
    });
  }
  return bars;
}

console.log('\n=== A. 單檔均線判定（pctAbove）===');

/* ---- A1：正常情況 ---- */
{
  const analyzed = [
    { price: 100, stage2: { ma20: 90, ma50: 95 } },
    { price: 80, stage2: { ma20: 90, ma50: 85 } },
    { price: 100, stage2: { ma20: 90, ma50: 85 } },
    { price: 70, stage2: { ma20: 90, ma50: 95 } },
  ];
  const r = B.pctAbove(analyzed, 'ma50');
  eq(r.pct, 50, 'A1 四檔中兩檔站上 MA50 → 50%');
  eq(r.rated, 4, 'A1 rated 應為 4');
  eq(r.missing, 0, 'A1 無缺資料');
}

/* ---- A2：null 不得進分母（§5.4 #2 的同型陷阱）---- */
{
  const analyzed = [
    { price: 100, stage2: { ma50: 95 } },
    { price: 100, stage2: { ma50: null } },   // 缺均線
    { price: 100, stage2: null },             // 沒有 stage2
    { price: null, stage2: { ma50: 95 } },    // 缺價格
    { price: 100, stage2: { ma50: 0 } },      // 均線為 0（退化）
    { price: 80, stage2: { ma50: 85 } },
  ];
  const r = B.pctAbove(analyzed, 'ma50');
  eq(r.rated, 2, 'A2 只有 2 檔可判定（null / stage2 缺 / price 缺 / ma=0 全排除）');
  eq(r.pct, 50, 'A2 兩檔中一檔站上 → 50%（不是把 null 當 false 的 16.7%）');
  eq(r.missing, 4, 'A2 四檔缺資料');
}

/* ---- A3：全缺 → null 而不是 0 ---- */
{
  const r = B.pctAbove([{ price: 1, stage2: { ma50: null } }], 'ma50');
  eq(r.pct, null, 'A3 無有效樣本時 pct 必須是 null（0% 會被讀成「全面看空」）');
  eq(r.rated, 0, 'A3 rated 為 0');
}

/* ---- A4：空陣列與非陣列 ---- */
{
  eq(B.pctAbove([], 'ma50').pct, null, 'A4 空陣列 → null');
  eq(B.pctAbove(null, 'ma50').pct, null, 'A4 null 輸入 → null（不拋錯）');
  eq(B.pctAbove(undefined, 'ma50').pct, null, 'A4 undefined 輸入 → null');
}

console.log('\n=== B. 派發日（distributionDays）===');

/* ---- B1：跌幅達標且量放大才算 ---- */
{
  const bars = makeBars(30, (i) => 100 + i * 0.1, () => 1000);
  /* 第 27 根：跌 0.5% + 量放大 → 算 */
  bars[27] = { t: bars[27].t, o: 100, h: 101, l: 99, c: bars[26].c * 0.995, v: 1500 };
  /* 第 28 根：跌 0.1%（未達 0.2%）+ 量放大 → 不算 */
  bars[28] = { t: bars[28].t, o: 100, h: 101, l: 99, c: bars[27].c * 0.999, v: 2000 };
  /* 第 29 根：跌 0.3% 但量縮 → 不算 */
  bars[29] = { t: bars[29].t, o: 100, h: 101, l: 99, c: bars[28].c * 0.997, v: 100 };
  const r = B.distributionDays(bars);
  eq(r.count, 1, 'B1 只有第一根同時滿足「跌 ≥0.2%」與「量放大」');
  eq(r.available, true, 'B1 available 為 true');
}

/* ---- B2：量持平不算（IBD 定義是 higher volume）---- */
{
  const bars = makeBars(30, (i) => 100 + i * 0.1, () => 1000);
  bars[29] = { t: bars[29].t, o: 100, h: 101, l: 99, c: bars[28].c * 0.99, v: 1000 };
  const r = B.distributionDays(bars);
  eq(r.count, 0, 'B2 跌幅達標但量持平 → 不算派發日');
}

/* ---- B3：剛好 -0.2% 要算（邊界）---- */
{
  const bars = makeBars(30, (i) => 100 + i * 0.1, () => 1000);
  const prev = bars[28].c;
  bars[29] = { t: bars[29].t, o: prev, h: prev, l: prev, c: prev * 0.998, v: 1200 };
  const r = B.distributionDays(bars);
  eq(r.count, 1, 'B3 跌幅剛好 0.2% 應計入（門檻用 <=）');
}

/* ---- B4：資料不足 → available:false（不是「0 個派發日」）---- */
{
  const r = B.distributionDays(makeBars(10, (i) => 100, () => 1000));
  eq(r.count, 0, 'B4 資料不足時 count 為 0');
  eq(r.available, false, 'B4 資料不足時 available 必須是 false（0 個與「不知道」不同）');
}

/* ---- B5：只統計窗口內，不把更早的算進來 ---- */
{
  /* 前 20 根每天都跌 1% 且量放大，但只落在窗口外 */
  const bars = makeBars(60, (i) => 200 - i * 0.1, () => 1000);
  for (let i = 5; i < 30; i++) {
    bars[i] = { t: bars[i].t, o: 100, h: 101, l: 90, c: bars[i - 1].c * 0.99, v: 3000 };
  }
  const r = B.distributionDays(bars);
  /* 窗口是最近 25 根（index 35..59），上面造的都在 5..29，全部落在窗外 */
  eq(r.count, 0, 'B5 窗口外的派發日不計入（distWindow=25）');
  eq(r.window, 25, 'B5 回報的 window 為 25');
}

console.log('\n=== C. 燈號判定（classify）===');

const C = B.BREADTH;

function level(spy, p50, p20, dist) {
  return B.classify({
    spyAboveMA50: spy, pctAboveMA50: p50, pctAboveMA20: p20, distCount: dist,
  }).level;
}

/* ---- C1：綠燈需要三項全過 ---- */
ok(level(true, 62, 70, 2) === 'UPTREND', 'C1 SPY上 + 62% + 2 派發日 → UPTREND');
ok(level(true, C.uptrendPct, 60, C.distUptrendMax) === 'UPTREND',
  `C1 邊界：pct50 剛好 ${C.uptrendPct}、派發日剛好 ${C.distUptrendMax} → 仍為 UPTREND`);

/* ---- C2：任一項不過就降級 ---- */
ok(level(true, C.uptrendPct - 1, 60, 2) === 'PRESSURE',
  `C2 pct50 = ${C.uptrendPct - 1}（差 1）→ PRESSURE`);
ok(level(false, 60, 70, 2) === 'PRESSURE', 'C2 SPY 跌破 MA50 但寬度健康 → PRESSURE');
ok(level(true, 55, 60, C.distUptrendMax + 1) === 'PRESSURE',
  'C2 派發日超標但寬度健康 → PRESSURE（不是 UPTREND）');

/* ---- C3：背離 ---- */
{
  const r = B.classify({ spyAboveMA50: true, pctAboveMA50: 40, pctAboveMA20: 55, distCount: 2 });
  eq(r.level, 'PRESSURE', 'C3 SPY 在上但僅 40% 站上 MA50 → PRESSURE');
  eq(r.breadthDivergence, true, 'C3 應標記 breadthDivergence');
}
{
  const r = B.classify({ spyAboveMA50: true, pctAboveMA50: 62, pctAboveMA20: 70, distCount: 2 });
  eq(r.breadthDivergence, false, 'C3 寬度足夠時不該標記背離');
}

/* ---- C4：紅燈需要「SPY 破 + 寬度崩」或「派發日超標且寬度不健康」---- */
ok(level(false, C.pressurePct - 1, 40, 2) === 'CORRECTION',
  `C4 SPY 破 + 寬度 ${C.pressurePct - 1}% → CORRECTION`);
ok(level(false, C.pressurePct, 40, 2) === 'PRESSURE',
  `C4 邊界：寬度剛好 ${C.pressurePct}%（門檻用 <，等於不算崩）→ PRESSURE`);
ok(level(false, 30, 40, 9) === 'CORRECTION', 'C4 派發日超標 + 寬度崩 → CORRECTION');

/* ---- C5：資料不足 → UNKNOWN ---- */
{
  eq(level(null, 60, 70, 2), 'UNKNOWN', 'C5 spyAboveMA50 為 null → UNKNOWN');
  eq(level(true, null, 70, 2), 'UNKNOWN', 'C5 pct50 為 null → UNKNOWN');
}

/* ---- C6：reasons 必須非空，否則使用者看不出為什麼 ---- */
{
  const r = B.classify({ spyAboveMA50: true, pctAboveMA50: 40, pctAboveMA20: 55, distCount: 2 });
  ok(r.reasons.length > 0, 'C6 非綠燈時 reasons 必須說明原因');
  ok(typeof r.advice === 'string' && r.advice.length > 0, 'C6 advice 必須有內容');
}

/* ---- C7：紅燈的 advice 要提到「觀察」保護 ---- */
{
  const r = B.classify({ spyAboveMA50: false, pctAboveMA50: 20, pctAboveMA20: 30, distCount: 8 });
  ok(/觀察/.test(r.advice), 'C7 紅燈建議應含「僅限觀察」的保護語意', r.advice);
}

console.log('\n=== D. 實跑反例（2026-12 抓到的邏輯錯誤）===');

/*
 * ---- D1：這是真實在 500 檔掃描上跑出來的數字 ----
 *
 * 2026-12-02 實跑：寬度 62.7%（遠高於綠燈門檻 50%）、
 * 54.4% 的股票在 MA20 之上、SPY 在 MA50 下方一點點、
 * 25 天內累積 9 個派發日。
 *
 * 照規格字面（派發日 >= 6 就是紅燈）會判成「不開新倉」。
 * 但一個寬度 62% 的市場不是空頭市場——那 9 個派發日描述的是
 * 「這裡經常有獲利了結」，不是「機構在全面出貨」。
 *
 * 修正後：寬度健康時，派發日單獨不足以判紅燈。
 */
{
  const r = B.classify({ spyAboveMA50: false, pctAboveMA50: 62.7, pctAboveMA20: 54.4, distCount: 9 });
  eq(r.level, 'PRESSURE', 'D1 寬度 62.7% 時，9 個派發日只能判黃燈');
  ok(r.reasons.some((x) => /寬度仍有 62\.7%/.test(x)),
    'D1 reasons 必須說明「因為寬度健康所以不判紅燈」', JSON.stringify(r.reasons));
  ok(r.reasons.some((x) => /9 個派發日/.test(x)),
    'D1 reasons 仍要揭露派發日數量（不能因為降級就藏起來）');
}

/* ---- D2：同樣 9 個派發日，但寬度崩了 → 必須判紅燈 ---- */
{
  const r = B.classify({ spyAboveMA50: false, pctAboveMA50: 28, pctAboveMA20: 35, distCount: 9 });
  eq(r.level, 'CORRECTION', 'D2 派發日 9 且寬度崩到 28% → 紅燈');
}

console.log('\n=== E. compute 整合 ===');

/* ---- E1：完整輸入 ---- */
{
  const analyzed = [];
  for (let i = 0; i < 120; i++) {
    analyzed.push({
      price: 100,
      stage2: { ma20: i < 80 ? 90 : 110, ma50: i < 60 ? 90 : 110 },
    });
  }
  const spyBars = makeBars(60, (i) => 100 + i * 0.5, () => 1000);
  const r = B.compute({ analyzed, spyBars });
  eq(r.pctAboveMA50, 50, 'E1 120 檔中 60 檔站上 MA50 → 50%');
  eq(r.sampleSize, 120, 'E1 sampleSize 為 120');
  eq(r.reliable, true, 'E1 樣本 120 ≥ 100 → reliable');
  ok(typeof r.level === 'string' && r.level !== 'UNKNOWN', 'E1 有足夠資料時不該是 UNKNOWN');
}

/* ---- E2：樣本太小要標示不可信 ---- */
{
  const analyzed = [];
  for (let i = 0; i < 20; i++) analyzed.push({ price: 100, stage2: { ma20: 90, ma50: 90 } });
  const r = B.compute({ analyzed, spyBars: makeBars(60, (i) => 100 + i, () => 1000) });
  eq(r.reliable, false, 'E2 樣本 20 < 100 → reliable 必須是 false');
  ok(/僅供參考/.test(r.universeNote), 'E2 universeNote 要說明僅供參考', r.universeNote);
}

/* ---- E3：完全沒有 analyzed → 不得拋錯 ---- */
{
  const r = B.compute({ analyzed: [], spyBars: [] });
  eq(r.pctAboveMA50, null, 'E3 無 analyzed 時 pct50 為 null');
  eq(r.level, 'UNKNOWN', 'E3 無資料 → UNKNOWN');
  eq(r.reliable, false, 'E3 reliable 為 false');
}

/* ---- E4：spyBars 不足 → spyDistDays25 為 null 而不是 0 ---- */
{
  const analyzed = [{ price: 100, stage2: { ma20: 90, ma50: 90 } }];
  const r = B.compute({ analyzed, spyBars: makeBars(5, (i) => 100, () => 1000) });
  eq(r.spyDistDays25, null, 'E4 SPY 資料不足時派發日為 null（0 會被讀成「沒有派發」）');
}

/* ---- E5：applied 不在這裡（由 screener 加），確認不誤加 ---- */
{
  const r = B.compute({ analyzed: [{ price: 100, stage2: { ma20: 90, ma50: 90 } }], spyBars: [] });
  ok(r.applied === undefined, 'E5 compute 本身不設 applied（由 screener 統一標註）');
}

console.log('\n' + '─'.repeat(58));
console.log(`market-breadth： ${pass} / ${pass + fail} 通過`);
if (fail) {
  console.log(`有 ${fail} 項失敗：`);
  failures.forEach((f) => console.log('  · ' + f));
  process.exitCode = 1;
} else {
  console.log('全部通過。');
}
