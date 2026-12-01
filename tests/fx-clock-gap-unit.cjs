'use strict';

/**
 * 2026-12 四項修正的單元測試
 * ================================================================
 * 對應 docs/估值重估案例研究與模組調整建議-2026-12-01.md §8 的前四項
 * （「純 bug，不需回測」的那四項）：
 *
 *   6.9  lastBarOpen 改為「已收盤」語意      → lib/market-clock.js
 *   6.6  G4/G5 接入 fx.js（ADTV 幣別）       → lib/gate.js
 *   6.5  移除 G6（100 萬股門檻）             → lib/gate.js
 *   6.2  新增 gapPct 欄位                    → lib/analyzer.js + screener.flatten
 *
 * 為什麼這四項可以有單元測試而不需要回測：
 *   它們都是「口徑對不對」的問題，不是「策略好不好」的問題。
 *   口徑有唯一正確答案，可以直接構造輸入斷言輸出；
 *   策略沒有唯一答案，只能靠樣本外報酬驗證。
 */

const assert = require('assert');
const clock = require('../lib/market-clock');
const gateMod = require('../lib/gate');

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    fn();
    pass++;
    console.log('  ✓', name);
  } catch (e) {
    fail++;
    console.log('  ✗', name);
    console.log('     ', e.message);
  }
};

const H = 3600 * 1000;
const D = 24 * H;

/* ================================================================
 * A. market-clock：交易所時區的收盤判定
 * ================================================================ */
console.log('\n=== A. lastBarOpen 改為「已收盤」語意 ===\n');

/*
 * 構造一個具體情境：港股 2026-11-30（週一）16:00 HKT 收盤。
 * 收盤時刻 = 08:00 UTC。gmtoffset 為 +28800 秒（+8 小時）。
 */
const HK_OFFSET = 8 * H;
const hkMeta = { gmtoffset: 28800 };
/* 2026-11-30 00:00 UTC 的毫秒數 */
const nov30Utc = Date.UTC(2026, 10, 30, 0, 0, 0);
/* 港股當日最後一根 K 線的時間戳：Yahoo 給的是開盤時刻 01:30 UTC */
const hkBarTs = nov30Utc + 1.5 * H;
/* 當日收盤 08:00 UTC，加上 5 分鐘緩衝 */
const hkCloseSettled = nov30Utc + 8 * H + 5 * 60 * 1000;

t('A1 港股：收盤後、UTC 尚未換日 → 應判為已收盤（舊版會誤判為盤中）', () => {
  /*
   * 這是整個修正的核心案例。
   * 查詢時刻 = 10:00 UTC = 18:00 HKT，港股已收盤 2 小時。
   * 但 UTC 日期仍是 11-30（同一天），舊寫法「sameUtcDay → lastBarOpen=true」
   * 會把它判成「未收盤」→ G3 剔除。
   */
  const now = nov30Utc + 10 * H;
  assert.strictEqual(clock.isBarSettled(hkBarTs, now, hkMeta), true);
});

t('A2 港股：盤中（當地 12:00）→ 應判為未收盤', () => {
  /* 12:00 HKT = 04:00 UTC */
  const now = nov30Utc + 4 * H;
  assert.strictEqual(clock.isBarSettled(hkBarTs, now, hkMeta), false);
});

t('A3 港股：收盤瞬間但未過 5 分鐘緩衝 → 仍未定稿', () => {
  const justClosed = nov30Utc + 8 * H + 60 * 1000; // 收盤後 1 分鐘
  assert.strictEqual(clock.isBarSettled(hkBarTs, justClosed, hkMeta), false);
});

t('A4 港股：過了緩衝 → 已收盤', () => {
  assert.strictEqual(clock.isBarSettled(hkBarTs, hkCloseSettled, hkMeta), true);
});

t('A5 美股：收盤後（21:00 UTC，冬令時）→ 已收盤', () => {
  /* 美東 EST = UTC−5，16:00 ET = 21:00 UTC。gmtoffset = −18000 秒 */
  const usMeta = { gmtoffset: -18000 };
  const bar = nov30Utc + 14.5 * H;          // 09:30 ET 開盤
  const now = nov30Utc + 22 * H;            // 17:00 ET，收盤後 1 小時
  assert.strictEqual(clock.isBarSettled(bar, now, usMeta), true);
});

t('A6 美股：盤中（12:00 ET）→ 未收盤', () => {
  const usMeta = { gmtoffset: -18000 };
  const bar = nov30Utc + 14.5 * H;
  const now = nov30Utc + 17 * H;            // 12:00 ET
  assert.strictEqual(clock.isBarSettled(bar, now, usMeta), false);
});

t('A7 前一交易日的 K 線，不論現在幾點 → 一律已收盤', () => {
  /* 這是 L1 的作用：當地日早於今天，不需要比收盤時刻 */
  const prevBar = nov30Utc - D + 1.5 * H;   // 11-27 的 K 線
  const now = nov30Utc + 2 * H;             // 11-30 當地 10:00
  assert.strictEqual(clock.isBarSettled(prevBar, now, hkMeta), true);
});

t('A8 半日市：currentTradingPeriod.regular.end 為 13:00 ET → 13:30 即已收盤', () => {
  /*
   * 感恩節後、聖誕夜等半日市。收盤是 13:00 ET = 18:00 UTC。
   * 若用預設 16:00 會多等 3 小時，把已完成的 K 線當成盤中。
   */
  const halfDayMeta = {
    gmtoffset: -18000,
    currentTradingPeriod: {
      regular: { start: (nov30Utc + 14.5 * H) / 1000, end: (nov30Utc + 18 * H) / 1000 },
    },
  };
  const bar = nov30Utc + 14.5 * H;
  const now = nov30Utc + 18.5 * H;          // 13:30 ET
  assert.strictEqual(clock.isBarSettled(bar, now, halfDayMeta), true);
  /* 對照：同一時刻若忽略半日市、用預設 16:00，會判成未收盤 */
  const noPeriodMeta = { gmtoffset: -18000 };
  assert.strictEqual(clock.isBarSettled(bar, now, noPeriodMeta), false);
});

t('A9 沒有 meta（測試樁／上游缺欄位）→ 退回舊行為，且標記 utc-fallback', () => {
  const bar = nov30Utc + 1.5 * H;
  /* 同一 UTC 日 → 舊行為判為未收盤 */
  assert.strictEqual(clock.isBarSettled(bar, nov30Utc + 10 * H, null), false);
  /* 不同 UTC 日 → 已收盤 */
  assert.strictEqual(clock.isBarSettled(bar, nov30Utc + 30 * H, null), true);
  const st = clock.lastBarState(bar, nov30Utc + 10 * H, null);
  assert.strictEqual(st.clockSource, 'utc-fallback');
});

t('A10 lastBarState 回報可診斷欄位，且 lastBarOpen 與 lastBarSettled 互補', () => {
  const now = nov30Utc + 10 * H;
  const settled = clock.lastBarState(hkBarTs, now, hkMeta);
  assert.strictEqual(settled.lastBarSettled, true);
  assert.strictEqual(settled.lastBarOpen, false);
  assert.strictEqual(settled.clockSource, 'exchange-tz');
  /* sessionCloseAt 應等於 08:00 UTC */
  assert.strictEqual(settled.sessionCloseAt, new Date(nov30Utc + 8 * H).toISOString());

  const open = clock.lastBarState(hkBarTs, nov30Utc + 4 * H, hkMeta);
  assert.strictEqual(open.lastBarSettled, false);
  assert.strictEqual(open.lastBarOpen, true);
});

t('A11 無效時間戳 → null，不是 false（無法判斷 ≠ 未收盤）', () => {
  assert.strictEqual(clock.isBarSettled(null, Date.now(), hkMeta), null);
  assert.strictEqual(clock.isBarSettled(NaN, Date.now(), hkMeta), null);
});

/* ================================================================
 * B. G4/G5 接入匯率
 * ================================================================ */
console.log('\n=== B. G4/G5 接入 fx.js（ADTV 幣別）===\n');

/*
 * 測試樁：必須是一個「全部關卡都通過」的基準列。
 * 缺 stage2 的均線欄位會觸發 noStage，讓所有「應該放行」的斷言變成假失敗
 * ——而那不是被測邏輯的問題，是樁不完整。基準值取自 tests/gate-unit.cjs。
 */
const mkRow = (over = {}) => ({
  symbol: 'TEST',
  price: 100,
  avgVol: 2e7,
  adrPct: 3.0,
  atrPct: 2.0,
  rvol: 3.0,
  distMa20Atr: 0.1,
  ret63: 0.1,
  bars: 500,
  gaps60: 0,
  lastBarOpen: false,
  currency: 'USD',
  /* stage2 需要的是巢狀物件 row.stage2，不是散落的均線欄位 */
  stage2: {
    aboveMa150: true,
    aboveMa200: true,
    ma150AboveMa200: true,
    ma200Rising: true,
    ma50AboveLong: true,
    aboveMa50: true,
  },
  ...over,
});

t('B1 未提供 fxRates → 假設 1:1（舊呼叫端與測試不受影響）', () => {
  const row = mkRow({ currency: 'HKD', price: 4, avgVol: 1e6 });
  /* 4 × 1e6 = $4M < $50M → 應該被 adtv 擋 */
  const r = gateMod.gate(row);
  assert.ok(r.codes.includes('adtv'), `實際 ${r.codes.join(',')}`);
});

t('B2 港股 $50M 等值：78 HKD × 100 萬股 = 78M HKD ≈ $10M → 應被擋', () => {
  /*
   * 舊行為：78 × 1e6 = 78M，比 $50M 大 → 放行（錯，高估 7.8 倍）
   * 新行為：78M / 7.8 = $10M < $50M → 擋
   */
  const row = mkRow({ currency: 'HKD', price: 78, avgVol: 1e6 });
  const r = gateMod.gate(row, { fxRates: { USD: 1, HKD: 7.8 } });
  assert.ok(r.codes.includes('adtv'), `港股 $10M 應被擋，實際 ${r.codes.join(',')}`);
});

t('B3 港股真正的高流動性：780 HKD × 100 萬股 = 780M HKD ≈ $100M → 放行', () => {
  const row = mkRow({ currency: 'HKD', price: 780, avgVol: 1e6 });
  const r = gateMod.gate(row, { fxRates: { USD: 1, HKD: 7.8 } });
  assert.strictEqual(r.pass, true, `應通過，實際 ${r.codes.join(',')}`);
});

t('B4 港股 G4：29 HKD ≈ $3.72 低於 $5 → 應觸發 price（舊版會放行）', () => {
  /* 舊行為：29 > 5 → 放行。但 29 HKD 只值 $3.72，是低價股 */
  const row = mkRow({ currency: 'HKD', price: 29, avgVol: 5e7 });
  const r = gateMod.gate(row, { fxRates: { USD: 1, HKD: 7.8 } });
  assert.ok(r.codes.includes('price'), `應觸發 price，實際 ${r.codes.join(',')}`);
  /* 對照：不提供匯率表時，29 > 5 會放行（舊行為） */
  const old = gateMod.gate(row);
  assert.strictEqual(old.codes.includes('price'), false);
});

t('B5 幣別無法折算 → noFx，且不重複記 noAdtv', () => {
  const row = mkRow({ currency: 'TWD', price: 500, avgVol: 1e6 });
  const r = gateMod.gate(row, { fxRates: { USD: 1, TWD: null } });
  assert.ok(r.codes.includes('noFx'), `應記 noFx，實際 ${r.codes.join(',')}`);
  assert.strictEqual(r.codes.includes('noAdtv'), false, 'noFx 已是根因，不該再記 noAdtv');
});

t('B5b 匯率缺值不得被當成 1:1（原幣均額低於門檻時才觀測得到）', () => {
  /*
   * 為什麼需要這個案例：
   *   B5 用 price 500 → 原幣均額 500M，遠高於 $50M 門檻，
   *   所以「把 null 當成 1:1」的錯誤版本也**不會**多記 adtv，B5 對它完全盲。
   *   （變異測試就是靠這一點逃掉的：38/39 捕捉，漏的就是這一項。）
   *
   *   這裡刻意讓原幣均額落在門檻以下：30 × 1e6 = 30M < $50M。
   *   正確版本：匯率未知 → 只記 noFx，絕不拿原幣金額去比美元門檻。
   *   錯誤版本：adtv = 30M < $50M → 多記一筆 adtv，斷言即失敗。
   *
   * 用嚴格的「恰好等於 ['noFx']」而不是 includes，因為多餘的 adtv 正是要抓的訊號。
   */
  const row = mkRow({ currency: 'TWD', price: 30, avgVol: 1e6 });   // adtvLocal = 30M
  const r = gateMod.gate(row, { fxRates: { USD: 1, TWD: null } });
  assert.deepStrictEqual(r.codes, ['noFx'],
    `匯率未知時只能記 noFx，不得用原幣金額比美元門檻，實際 ${JSON.stringify(r.codes)}`);
});

t('B6 美元標的完全不受影響（回歸對照組）', () => {
  const row = mkRow({ currency: 'USD', price: 100, avgVol: 1e6 });
  const withFx = gateMod.gate(row, { fxRates: { USD: 1 } });
  const without = gateMod.gate(row);
  assert.strictEqual(withFx.pass, without.pass);
  assert.deepStrictEqual(withFx.codes, without.codes);
});

t('B7 流動性評分同樣用美元金額（港股不因幣別而虛高）', () => {
  const usdRow = mkRow({ currency: 'USD', price: 78, avgVol: 1e6 });   // $78M
  const hkdRow = mkRow({ currency: 'HKD', price: 78, avgVol: 1e6 });   // $10M
  const usdScore = gateMod.score(usdRow, { rsPct: 50 });
  const hkdScore = gateMod.score(hkdRow, { rsPct: 50, fxRates: { USD: 1, HKD: 7.8 } });
  const pick = (s) => s.detail.find((d) => d.key === 'liquidity');
  assert.ok(pick(hkdScore).score < pick(usdScore).score,
    `港股流動性分應低於同數字的美股：${pick(hkdScore).score} vs ${pick(usdScore).score}`);
  assert.ok(pick(hkdScore).note.includes('原幣'), '說明應標出原幣金額');
});

/* ================================================================
 * C. G6 移除
 * ================================================================ */
console.log('\n=== C. 移除 G6（100 萬股門檻）===\n');

t('C1 GATE 不再有 minAvgVol', () => {
  assert.strictEqual('minAvgVol' in gateMod.GATE, false);
});

t('C2 AXON 型標的（89 萬股 × $497）不再被剔除', () => {
  const axon = mkRow({ price: 497, avgVol: 890000 });  // ADTV $442M
  assert.strictEqual(gateMod.gate(axon).pass, true);
});

t('C3 RHM.DE 型標的（歐元高價低股數）在換算後通過', () => {
  /* 53 萬股 × €1007 = €534M / 0.92 ≈ $580M */
  const rhm = mkRow({ currency: 'EUR', price: 1007, avgVol: 530000 });
  assert.strictEqual(gateMod.gate(rhm, { fxRates: { USD: 1, EUR: 0.92 } }).pass, true);
});

t('C4 極低價股仍由 G4 擋下（移除 G6 後不開後門）', () => {
  const penny = mkRow({ price: 2.5, avgVol: 1e8 });    // ADTV $250M 但價格 $2.5
  const r = gateMod.gate(penny);
  assert.ok(r.codes.includes('price'), `實際 ${r.codes.join(',')}`);
});

/* ================================================================
 * D. gapPct
 * ================================================================ */
console.log('\n=== D. gapPct 欄位（只記錄，不進 Gate／評分）===\n');

const ind = require('../lib/indicators');
t('D1 gapPct 不影響 gate 結果（未進 Gate）', () => {
  const base = mkRow({ price: 100, avgVol: 1e6, adrPct: 5 });
  const withGap = { ...base, gapPct: 9.5 };
  assert.deepStrictEqual(gateMod.gate(withGap).codes, gateMod.gate(base).codes);
});

t('D2 gapPct 不影響 score（未進評分）', () => {
  const base = mkRow({ price: 100, avgVol: 1e6, adrPct: 5 });
  const a = gateMod.score(base, { rsPct: 50 });
  const b = gateMod.score({ ...base, gapPct: 9.5 }, { rsPct: 50 });
  assert.strictEqual(a.score, b.score);
});

t('D3 gate 沒有把 gapPct 當成淘汰理由', () => {
  const row = mkRow({ gapPct: -12 });
  const r = gateMod.gate(row);
  const allCodes = r.codes.join(',');
  assert.ok(!allCodes.includes('gap'), `gapPct 不應產生任何 code，實際 ${allCodes}`);
});

/* ================================================================ */
console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail > 0) process.exit(1);
