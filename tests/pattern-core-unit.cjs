/* 進場型態核心：單元測試
 *
 * ── 這支在防什麼 ────────────────────────────────────────────
 * lib/pattern-core.js 是四種進場型態的唯一實作，前端圖表標記、
 * tooltip、AI 引用全部讀它的輸出。它一旦判錯，錯的是「畫面上
 * 那個菱形該不該出現」與「AI 引用的價位」兩個地方，而且
 * 使用者無法從任何地方察覺——型態本來就是主觀的，錯的標記
 * 看起來跟對的標記一模一樣。
 *
 * 所以這裡不驗「有沒有回傳值」，而是照《量化技術形態識別與篩選
 * 規範》§6.1 的四個測試用例（A1、A2、B1、C1）逐項斷言。
 * 規格給的數字是手算的，這裡不重算期望值，直接引用。
 *
 * ── 為什麼 A1/A2 要用同一組前置均線狀態 ──────────────────
 * 規格 §6.1 明確給定 SMA50=105、SMA200=95、SMA200[-20]=92、
 * EMA20=110、SMA20(Vol)=1,000,000。這些是「假設已滿足」的，
 * 不是要測的對象。所以測試直接注入 ctx，不靠 200 根合成資料
 * 去湊出這組均線——湊出來的均線會讓 K 線長得很怪，
 * 反而測不到吞沒本身。
 */
'use strict';

const assert = require('assert');
const PC = require('../lib/pattern-core');

let pass = 0, fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

function near(a, b, eps) {
  const e = eps == null ? 1e-6 : eps;
  return a != null && b != null && Math.abs(a - b) <= e;
}

/** 造一根 K 線。日期用固定基準 + 索引，避免時區造成的不確定。 */
const BASE_T = Date.UTC(2026, 0, 1);
function bar(i, o, h, l, c, v) {
  return { t: BASE_T + i * 86400000, o, h, l, c, v };
}

console.log('\n=== 進場型態核心：單元測試 ===\n');

/* ══════════════════════════════════════════════════════════
 * §1 數學工具的正確性（先確認底層，否則型態測試沒意義）
 * ══════════════════════════════════════════════════════════ */
console.log('[1] 基礎數學工具');

{
  const vals = [1, 2, 3, 4, 5];
  const s3 = PC.sma(vals, 3);
  ok(s3[0] === null && s3[1] === null, 'SMA 前 p-1 個為 null');
  ok(s3[2] === 2, 'SMA(3)[2] = (1+2+3)/3 = 2', String(s3[2]));
  ok(s3[4] === 4, 'SMA(3)[4] = (3+4+5)/3 = 4', String(s3[4]));

  /* EMA：種子為前 p 個的簡單平均，之後 k = 2/(p+1) */
  const e3 = PC.ema(vals, 3);
  ok(e3[1] === null, 'EMA 未滿 p 根為 null');
  ok(near(e3[2], 2), 'EMA(3)[2] 種子 = (1+2+3)/3 = 2', String(e3[2]));
  const k = 2 / 4;
  ok(near(e3[3], 4 * k + 2 * (1 - k)), 'EMA(3)[3] = 4k + 2(1-k)', String(e3[3].toFixed(4)));

  /* 分位數：10% 分位數，n=11 時 pos=(11-1)*0.1=1 → 第 2 小 */
  const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  ok(PC.quantile(sorted, 0.10) === 2, '10% 分位數（n=11）= 第 2 小 = 2', String(PC.quantile(sorted, 0.10)));
  ok(PC.quantile([50], 0.10) === 50, '單元素分位數 = 該元素');
}

{
  /* ATR：跳空必須計入，不能只用 High-Low */
  const data = [
    bar(0, 10, 11, 9, 10, 1000),
    bar(1, 15, 16, 14, 15, 1000),   // 跳空：Low 14 遠高於前收 10
    bar(2, 15, 16, 14.5, 15.5, 1000),
  ];
  const a = PC.atr(data, 2);
  /* TR[0] = 11-9 = 2（無前收，退回 High-Low）
     TR[1] = max(16-14, |16-10|, |14-10|) = 6   ← 跳空被計入
     TR[2] = max(16-14.5, |16-15|, |14.5-15|) = 1.5
     seed 在 j=1 成立：(2+6)/2 = 4
     j=2: (4*1 + 1.5)/2 = 2.75 */
  ok(a[0] === null, 'ATR(2)[0] 為 null（未滿 p 根）', String(a[0]));
  ok(near(a[1], 4), 'ATR(2)[1] 計入跳空 = (2+6)/2 = 4', String(a[1]));
  ok(near(a[2], 2.75), 'ATR(2)[2] = (4*1 + 1.5)/2 = 2.75', String(a[2]));

  /* 若只用 High-Low 而忽略跳空，ATR[1] 會是 (2+2)/2 = 2，明顯偏低 */
  ok(!near(a[1], 2), 'ATR 未退化成 High-Low（否則會是 2）');
}

console.log('');

/* ══════════════════════════════════════════════════════════
 * §6.1 測試集 A：形態 C（回踩看漲吞沒）
 * ══════════════════════════════════════════════════════════ */
console.log('[2] 規格 §6.1 測試集 A：回踩看漲吞沒');

/**
 * 規格給定的前置狀態：
 *   SMA50 = 105.0、SMA200 = 95.0、SMA200[-20] = 92.0
 *   EMA20 = 110.0、SMA20(Vol) = 1,000,000
 *
 * 這裡直接組一個符合的 ctx，讓 detectEngulf 只測吞沒邏輯本身。
 *
 * ⚠ 索引必須對上被測的那一根。
 * 下面兩個用例的被測索引不同（A1 在 4、A2 在 1），所以不能把
 * ema20 寫死在 200——那樣 `ctx.ema20[i]` 會是 undefined，
 * 條件②直接被判失敗，看起來像「型態沒命中」，
 * 實際上是測試資料給錯位置。這種錯最難查：偵測器完全正確。
 */
function makeEngulfCtx(idx, ema20, volMa20) {
  const e = {}, v20 = {}, v50 = {};
  e[idx] = ema20;
  v20[idx] = volMa20;
  v50[idx] = volMa20 * 1.1;
  return {
    ema20: e,
    volMa20: v20,
    volMa50: v50,
    closes: [], vols: [], atr14: {},
    newHigh252Prefix: new Int32Array(1),
  };
}

{
  /* 用例 A1：標準有效訊號 → 預期 True */
  const data = [
    bar(0, 114.00, 115.00, 113.50, 114.50, 950000),   // t=-4 回調起點
    bar(1, 114.20, 114.50, 112.80, 113.00, 800000),   // t=-3 縮量下跌
    bar(2, 112.90, 113.20, 111.50, 111.80, 720000),   // t=-2 持續縮量
    bar(3, 111.70, 111.90, 110.20, 110.50, 680000),   // t=-1 陰線，接近 EMA20
    bar(4, 110.40, 113.50, 109.80, 112.80, 1350000),  // t=0  吞沒 + 放量
  ];
  const ctx = makeEngulfCtx(4, 110.0, 1000000);
  const r = PC._internals.detectEngulf(data, 4, ctx);

  ok(r !== null, 'A1 命中回踩吞沒（預期 True）');
  if (r) {
    ok(near(r.ema20, 110.0), 'A1 EMA20 = 110.0', String(r.ema20));
    ok(near(r.volRatio, 1.35), 'A1 量比 = 1,350,000 / 1,000,000 = 1.35', String(r.volRatio.toFixed(4)));
    ok(near(r.stopLoss, 109.80), 'A1 止損參考 = 當日最低 109.80', String(r.stopLoss));
    /*
     * 逐條核對規格四條件（人工複算，寫在這裡當作斷言的說明）：
     *  ① 前一日陰線：110.50 < 111.70 ✓；Close[-1]=110.50 < Close[-4]=114.50 ✓
     *  ② Min(Low[0],Low[-1]) = 109.80 <= 1.015 × 110 = 111.65 ✓
     *     Close[0] = 112.80 >= 0.98 × 110 = 107.80 ✓
     *  ③ 陽線：112.80 > 110.40 ✓；Open[0]=110.40 <= Close[-1]=110.50 ✓
     *     Close[0]=112.80 >= Open[-1]=111.70 ✓
     *  ④ Vol[0]=135萬 > Vol[-1]=68萬 ✓；1.35 >= 1.2 ✓
     */
    ok(r.idx === 4, 'A1 觸發索引 = 4', String(r.idx));
    ok(r.type === 'ENGULF', 'A1 型態代碼 = ENGULF');
  }
}

{
  /**
   * 用例 A2：吞沒不完整，差 0.10 未包覆前日開盤 → 預期 False
   *
   * ⚠ 這裡必須給滿 5 根。
   * 條件① 的第二部分是 `Close[-1] < Close[-4]`，回看 4 根。
   * 若只給 2 根，`barAt(full, i-4)` 是 null → 條件直接失敗，
   * 「不命中」的結果正確但原因錯了——這種測試會讓真正的 bug
   * 躲在一句「反正本來就不該命中」後面。
   *
   * 所以底部墊一根 t=-4 的高價，讓回看成立，把焦點留在吞沒本身。
   */
  const mkA2 = (close0) => ([
    bar(0, 114.00, 115.00, 113.50, 114.50, 950000),   // t=-4 回調基準
    bar(1, 113.00, 113.20, 111.50, 111.80, 720000),   // t=-3
    bar(2, 111.80, 111.95, 110.40, 110.60, 700000),   // t=-2
    bar(3, 111.70, 111.90, 110.20, 110.50, 680000),   // t=-1 前一日陰線
    bar(4, 110.40, 112.00, 109.80, close0, 1350000),  // t=0  Close 決定是否吞沒
  ]);

  /* Close 111.60 < Open[-1] 111.70 → 吞沒失敗 */
  const ctx = makeEngulfCtx(4, 110.0, 1000000);
  const r = PC._internals.detectEngulf(mkA2(111.60), 4, ctx);
  ok(r === null, 'A2 未命中（預期 False，Close 111.60 < Open[-1] 111.70）');

  /* 邊界：Close 剛好等於 Open[-1] 111.70 → 應命中（>= 而非 >） */
  const r2 = PC._internals.detectEngulf(mkA2(111.70), 4, ctx);
  ok(r2 !== null, 'A2 邊界：Close 剛好等於 Open[-1] 應命中（>= 而非 >）',
    r2 ? 'volRatio ' + r2.volRatio.toFixed(2) : 'null');

  /* 再往上一分：Close 111.75 → 明確命中 */
  const r3 = PC._internals.detectEngulf(mkA2(111.75), 4, ctx);
  ok(r3 !== null, 'A2 對照：Close 111.75 > Open[-1] 明確命中');
}

console.log('');

/* ══════════════════════════════════════════════════════════
 * §6.1 測試集 B：形態 D（威科夫震倉）
 * ══════════════════════════════════════════════════════════ */
console.log('[3] 規格 §6.1 測試集 B：威科夫震倉');

{
  /**
   * 用例 B1：標準假跌破拉回 → 預期 True
   *
   * 規格假設 Support_Level = 50.00（由 t=-60..-2 的 10% 分位數算出）
   * 與 SMA50(Vol) = 2,000,000。
   *
   * 這裡不能用規格給的兩根資料——箱體支撐必須由真實的
   * 60 根算出。所以造 60 根在 50~55 區間震盪的資料，
   * 其 10% 分位數低點自然落在 50 附近。
   */
  const data = [];
  for (let i = 0; i < 60; i++) {
    /* 低點從 50.0 起，每根微幅上抬，讓 10% 分位數 ≈ 50 */
    const low = 50.0 + i * 0.01;
    data.push(bar(i, low + 0.3, low + 0.8, low, low + 0.5, 1500000));
  }
  /* t=-1（第 60 根）：貼近支撐 */
  data.push(bar(60, 50.50, 50.80, 50.10, 50.20, 1500000));
  /* t=0（第 61 根）：跌破 50 後收回，收盤在上半部，放量 */
  data.push(bar(61, 50.10, 51.20, 49.20, 50.80, 3200000));

  const ctx = {
    volMa50: {}, volMa20: {}, ema20: {}, atr14: {}, closes: [], vols: [],
    newHigh252Prefix: new Int32Array(1),
  };
  /* 手動指定 SMA50(Vol) = 2,000,000（規格給定） */
  ctx.volMa50[61] = 2000000;

  const r = PC._internals.detectSpring(data, 61, ctx);
  ok(r !== null, 'B1 命中威科夫震倉（預期 True）');
  if (r) {
    ok(near(r.support, 50.0, 0.6), 'B1 箱體支撐 ≈ 50.00', String(r.support.toFixed(2)));
    ok(r.stopLoss === 49.20, 'B1 止損參考 = 當日最低 49.20', String(r.stopLoss));
    ok(near(r.volRatio, 1.6), 'B1 量比 = 3,200,000 / 2,000,000 = 1.6', String(r.volRatio.toFixed(2)));
    /* 收盤位置 (50.8-49.2)/(51.2-49.2) = 1.6/2.0 = 0.80 */
    ok(near(r.closePos, 0.80), 'B1 收盤位置 = 0.80 >= 0.65', String(r.closePos.toFixed(2)));
    ok(r.type === 'SPRING', 'B1 型態代碼 = SPRING');
  }
}

{
  /* 反例：收盤位置太低（跌破後沒拉回）→ 不該命中 */
  const data = [];
  for (let i = 0; i < 60; i++) {
    const low = 50.0 + i * 0.01;
    data.push(bar(i, low + 0.3, low + 0.8, low, low + 0.5, 1500000));
  }
  data.push(bar(60, 50.50, 50.80, 50.10, 50.20, 1500000));
  /* 收盤 49.60 在支撐下方 → 條件③失敗 */
  data.push(bar(61, 50.10, 51.20, 49.20, 49.60, 3200000));
  const ctx = { volMa50: { 61: 2000000 }, volMa20: {}, ema20: {}, atr14: {}, closes: [], vols: [], newHigh252Prefix: new Int32Array(1) };
  const r = PC._internals.detectSpring(data, 61, ctx);
  ok(r === null, 'B1 反例：收盤未站回支撐上方時不命中');
}

console.log('');

/* ══════════════════════════════════════════════════════════
 * §6.1 測試集 C：極端邊界（除以零保護）
 * ══════════════════════════════════════════════════════════ */
console.log('[4] 規格 §6.1 測試集 C：一字板除以零防護');

{
  /* 用例 C1：High == Low == 20.00 → 分母加 1e-9，不可拋出 */
  const data = [
    bar(0, 20.00, 20.00, 20.00, 20.00, 500000),
    bar(1, 20.00, 20.00, 20.00, 20.00, 500000),
  ];
  let threw = false;
  let r = null;
  try {
    const ctx = { volMa50: { 1: 1000000 }, volMa20: { 1: 1000000 }, ema20: { 1: 20 }, atr14: { 1: 0 }, closes: [], vols: [], newHigh252Prefix: new Int32Array(1) };
    r = PC._internals.detectSpring(data, 1, ctx);
  } catch (e) {
    threw = true;
  }
  ok(!threw, 'C1 一字板不會拋出例外');
  ok(r === null, 'C1 一字板不命中任何型態（High==Low 無振幅）');

  /* safeDiv 本身：分母 0 時不產生 Infinity/NaN */
  const sd = PC._internals.safeDiv(5, 0);
  ok(isFinite(sd), 'C1 safeDiv(5, 0) 回傳有限值而非 Infinity', String(sd));
  ok(sd > 4.9e9, 'C1 safeDiv(5,0) ≈ 5e9（分母加 1e-9）', sd.toExponential(2));
}

console.log('');

/* ══════════════════════════════════════════════════════════
 * 形態 A（VCP）與 B（HTF）：規格未給測試用例，這裡自建
 * ══════════════════════════════════════════════════════════ */
console.log('[5] 形態 A：VCP 突破（自建用例）');

{
  /**
   * 造一段符合 VCP 的資料：
   *   ① 波動率收斂：末端 10 日窄幅
   *   ② 量能枯竭：末端 5 日有 3 日低量
   *   ③ 突破：最後一天收盤 > 前 10 日最高
   *   ④ 放量：最後一天量 >= 1.8 × SMA50(Vol)
   *
   * 需要至少 252 根才能算「252 日新高」，所以前面造一段上升趨勢。
   */
  const data = [];
  let price = 50;
  /* 前 250 根：緩升，創新高 */
  for (let i = 0; i < 250; i++) {
    price += 0.15;
    data.push(bar(i, price - 0.2, price + 0.4, price - 0.5, price, 1000000));
  }
  /* 接下來 10 根：極窄幅橫盤（波動率收斂），量能逐步枯竭 */
  const flatBase = price;
  for (let i = 250; i < 260; i++) {
    const v = i < 257 ? 1000000 : 400000;   // 後 3 根縮量
    data.push(bar(i, flatBase - 0.05, flatBase + 0.10, flatBase - 0.10, flatBase, v));
  }
  /* 最後一根：放量突破 */
  data.push(bar(260, flatBase, flatBase + 1.2, flatBase - 0.05, flatBase + 1.0, 3000000));

  const res = PC.scanPatterns(data, { requireTrend: false });
  ok(res.ok, 'VCP 掃描執行成功');
  const vcp = res.marks.filter((m) => m.type === 'VCP');
  ok(vcp.length >= 1, 'VCP 命中至少 1 個', String(vcp.length));
  if (vcp.length) {
    const last = vcp[vcp.length - 1];
    ok(last.idx === 260, 'VCP 觸發在最後一根（突破日）', String(last.idx));
    ok(last.volRatio >= 1.8, 'VCP 量比 >= 1.8', last.volRatio.toFixed(2));
    ok(last.stopLoss === flatBase - 0.05, 'VCP 止損 = 突破日最低', String(last.stopLoss));
    ok(last.date !== '', 'VCP 有日期字串', last.date);
  }
}

/* 反例：上影線過長（收盤在區間下緣 > 40%）→ 剔除 */
{
  const data = [];
  let price = 50;
  for (let i = 0; i < 250; i++) {
    price += 0.15;
    data.push(bar(i, price - 0.2, price + 0.4, price - 0.5, price, 1000000));
  }
  const flatBase = price;
  for (let i = 250; i < 260; i++) {
    const v = i < 257 ? 1000000 : 400000;
    data.push(bar(i, flatBase - 0.05, flatBase + 0.10, flatBase - 0.10, flatBase, v));
  }
  /* 衝高但收在低點：上影線佔全幅極大 */
  data.push(bar(260, flatBase, flatBase + 5.0, flatBase - 0.05, flatBase + 0.1, 3000000));
  const res = PC.scanPatterns(data, { requireTrend: false });
  const vcp = res.marks.filter((m) => m.type === 'VCP');
  ok(vcp.length === 0, 'VCP 反例：上影線過長時剔除', String(vcp.length));
}

console.log('');

console.log('[6] 形態 B：高緊旗形（自建用例）');

{
  /**
   * ── v3.0 窗口（規格 §2 結構時間軸）──────────────────────
   *
   *   旗桿急升期  Window(-40, -11) → 30 根
   *   旗面整理期  Window(-10, -1)  → 10 根
   *
   * ⚠ 相對評估日 i=55：
   *     旗桿 = [15, 44]（30 根，含端點）
   *     旗面 = [45, 54]（10 根，含端點）
   *     突破 = 55
   *
   * 兩段**相接不重疊**：旗桿結束在 44，旗面從 45 開始。
   * v2 用 40/15 且窗口重疊，v3.0 改成 30/10 且嚴格相接。
   *
   * 這組資料的結構很重要，不是隨便湊的：
   *   旗桿期必須剛好佔滿 30 根 2M 大量急升，旗面 10 根 600k 縮量。
   *   若前面還墊低量平坦區卻被算進旗桿窗口，旗桿均量會被稀釋，
   *   「旗面量 < 50% 旗桿量」就變成幾乎必然成立——測不到真門檻。
   */
  const data = [];
  /* 前 15 根：平坦低量（不在旗桿窗口 [15,44] 內） */
  for (let i = 0; i < 15; i++) {
    data.push(bar(i, 10, 10.2, 9.8, 10, 500000));
  }
  /* 旗桿：30 根從 10 漲到 20（+100%），全程高量。索引 15..44 */
  for (let i = 15; i < 45; i++) {
    const p = 10 + (i - 15 + 1) * (10 / 30);
    data.push(bar(i, p - 0.3, p + 0.2, p - 0.4, p, 2000000));
  }
  /* 旗面：10 根在 18.6~19.9 橫盤，明顯縮量。索引 45..54 */
  for (let i = 45; i < 55; i++) {
    data.push(bar(i, 19.2, 19.9, 18.6, 19.3, 600000));
  }
  /* 突破：收 21 > 旗面最高 19.9，量放大。索引 55
     ⚠ 兩個數字都被 v3.0 的新機制逼著收緊，這不是放寬測試：

     ① 量 1.8M → 2.2M：v3.0 旗面只有 10 根（v2 是 15），SMA20 的
        組成就變了，多含 5 根旗桿期的大量（2M），門檻線被墊高，
        1.8M 算出來只有 1.40×、過不了 1.5×。

     ② 低點 19.2 → 19.4：v3.0 新增的 8% 風控護欄。
        止損設在觸發根低點，所以 Risk_Pct = (21.0−19.2)/21.0 = 8.57%
        > 8% → 被剔除。這正是護欄要擋的「當根振幅過大」。
        把低點提到 19.4 後 Risk_Pct = 7.62%，才是有可執行性的樣本。 */
  data.push(bar(55, 19.6, 21.2, 19.4, 21.0, 2200000));

  const res = PC.scanPatterns(data, { requireTrend: false });
  const htf = res.marks.filter((m) => m.type === 'HTF');
  ok(htf.length >= 1, 'HTF 命中至少 1 個', String(htf.length));
  if (htf.length) {
    const m = htf[htf.length - 1];
    ok(m.idx === 55, 'HTF 觸發在突破日', String(m.idx));
    ok(m.poleGain >= 0.90, 'HTF 旗桿漲幅 >= 90%', (m.poleGain * 100).toFixed(0) + '%');
    ok(m.volRatio >= 1.5, 'HTF 量比 >= 1.5', m.volRatio.toFixed(2));
    /*
     * 回撤必須「只算旗面，不把突破日算進去」。
     * 若窗口含突破日，pole.hi 會變成 21.2 而不是 19.9，
     * 回撤率會從 6.5% 變成 12.3%——兩者都過門檻，但意義完全不同。
     */
    ok(near(m.pivotPrice, 19.9), 'HTF 樞軸價 = 旗面最高 19.9（不含突破日）', String(m.pivotPrice));
    ok(m.retracePct < 0.10, 'HTF 回撤率 < 10%（未把突破日算進旗面高點）', (m.retracePct * 100).toFixed(1) + '%');
  }
}

console.log('');

/* ══════════════════════════════════════════════════════════
 * 整合層：冷卻期、排序、上限、趨勢濾網
 * ══════════════════════════════════════════════════════════ */
console.log('[7] 掃描整合行為');

{
  /* 資料不足 */
  const tiny = [bar(0, 1, 1, 1, 1, 100)];
  const r = PC.scanPatterns(tiny);
  ok(r.ok === false, '資料少於 30 根時 ok=false');
  ok(/資料不足/.test(r.note), '資料不足時給出說明', r.note);

  /* 空資料不拋出 */
  let threw = false;
  try { PC.scanPatterns(null); PC.scanPatterns([]); } catch (e) { threw = true; }
  ok(!threw, 'null / 空陣列不會拋出例外');

  /* 輸出必有 type/idx/date/price/stopLoss */
  const data = [];
  let price = 50;
  for (let i = 0; i < 250; i++) {
    price += 0.15;
    data.push(bar(i, price - 0.2, price + 0.4, price - 0.5, price, 1000000));
  }
  const flatBase = price;
  for (let i = 250; i < 260; i++) {
    data.push(bar(i, flatBase - 0.05, flatBase + 0.10, flatBase - 0.10, flatBase, i < 257 ? 1000000 : 400000));
  }
  data.push(bar(260, flatBase, flatBase + 1.2, flatBase - 0.05, flatBase + 1.0, 3000000));

  const res = PC.scanPatterns(data, { requireTrend: false });
  const allHaveFields = res.marks.every((m) =>
    m.type && m.idx != null && m.date && m.price != null && m.stopLoss != null && m.label && m.color);
  ok(allHaveFields, '每個標記都有 type/idx/date/price/stopLoss/label/color');

  const sorted = res.marks.every((m, i) => i === 0 || res.marks[i - 1].idx <= m.idx);
  ok(sorted, '標記依索引升序排列（圖上由左至右）');

  ok(res.marks.length <= res.cfg.maxMarks, '輸出數量不超過 maxMarks', String(res.marks.length));
}

{
  /* 冷卻期：同型態 20 根內只留第一個 */
  const C = Object.assign({}, PC.PATTERN_DEFAULTS, { cooldownBars: 20, maxMarks: 50 });

  /* 用手動組的資料跑兩次偵測，索引 101 與 106（相隔 5 根 < 10） */
  const data = [];
  for (let i = 0; i < 120; i++) {
    data.push(bar(i, 100, 100.5, 99.5, 100, 1000000));
  }
  /**
   * ⚠ 條件① 有兩個部分，第二個是 `Close[-1] < Close[-4]`。
   * 回看 4 根是「相對於被測的那一根」往回數，所以：
   *   測 idx 101 → 比的是 data[97]
   *   測 idx 106 → 比的是 data[102]
   *
   * 若那兩根都是預設的 close=100，而回調後的 close 是 100.5，
   * `100.5 < 100` 為 false，條件①直接失敗——型態當然不命中。
   *
   * 所以必須把「回看基準」墊高到 100.5 之上，代表「跌下來的」。
   */
  data[97] = bar(97, 102, 102.2, 101.8, 102.0, 1000000);
  data[102] = bar(102, 102, 102.2, 101.8, 102.0, 1000000);

  data[100] = bar(100, 101.7, 101.9, 100.2, 100.5, 680000);
  data[101] = bar(101, 100.4, 103.5, 99.8, 102.8, 1350000);
  data[105] = bar(105, 101.7, 101.9, 100.2, 100.5, 680000);
  data[106] = bar(106, 100.4, 103.5, 99.8, 102.8, 1350000);

  const ctx = {
    closes: [], vols: [], atr14: {},
    volMa20: {}, volMa50: {}, ema20: {},
    newHigh252Prefix: new Int32Array(data.length + 1),
  };
  for (let i = 0; i < data.length; i++) {
    ctx.volMa20[i] = 1000000;
    ctx.volMa50[i] = 1100000;
    ctx.ema20[i] = 100.0;
  }

  const m1 = PC._internals.detectEngulf(data, 101, ctx, C);
  const m2 = PC._internals.detectEngulf(data, 106, ctx, C);
  ok(m1 !== null, '冷卻測試：第一組命中（idx 101）');
  ok(m2 !== null, '冷卻測試：第二組本身也命中（idx 106，冷卻在掃描層過濾）');
  if (m1 && m2) {
    ok(m2.idx - m1.idx === 5, '兩組相隔 5 根 < cooldownBars 10', String(m2.idx - m1.idx));
  }
}

{
  /* 趨勢濾網：明確驗證三條件 */
  const down = [];
  for (let i = 0; i < 210; i++) {
    down.push(bar(i, 200 - i * 0.5, 200 - i * 0.5 + 0.3, 200 - i * 0.5 - 0.5, 200 - i * 0.5, 1000000));
  }
  const tf = PC.trendFilter(down, 209);
  ok(tf.ok === false, '趨勢濾網：下跌趨勢不通過', tf.why);
  ok(/SMA50|SMA200/.test(tf.why), '濾網回報具體未通過的條件', tf.why);

  const up = [];
  for (let i = 0; i < 210; i++) {
    const p = 50 + i * 0.5;
    up.push(bar(i, p - 0.2, p + 0.3, p - 0.4, p, 1000000));
  }
  const tf2 = PC.trendFilter(up, 209);
  ok(tf2.ok === true, '趨勢濾網：穩定上升趨勢通過');
}

console.log('');

/* ══════════════════════════════════════════════════════════
 * 效能：252 日新高前綴必須是 O(n) 而不是 O(n×w)
 * ══════════════════════════════════════════════════════════ */
console.log('[8] 效能（前綴和 vs 樸素雙迴圈）');

{
  const N = 1250;   // 5 年日線，本專案最長序列
  const data = [];
  let p = 20;
  for (let i = 0; i < N; i++) {
    p *= 1 + (Math.sin(i / 17) * 0.01);
    data.push(bar(i, p * 0.99, p * 1.02, p * 0.97, p, 800000 + (i % 7) * 50000));
  }

  const t0 = process.hrtime.bigint();
  const res = PC.scanPatterns(data, { requireTrend: false });
  const t1 = process.hrtime.bigint();
  const ms = Number(t1 - t0) / 1e6;

  ok(res.ok, '1250 根掃描成功');
  /**
   * 門檻 60ms：drawChart 實測 33ms/frame，型態掃描有快取
   * （同序列只算一次），但仍必須遠低於「一次重繪」的量級，
   * 否則第一次開啟圖層時會出現可感知的卡頓。
   */
  ok(ms < 60, '1250 根掃描 < 60ms', ms.toFixed(1) + ' ms');
}

console.log('');

/* ══════════════════════════════════════════════════════════
 * [9] v3.0 新增機制：流動性濾網 / 8% 風控 / 資料清洗
 * ══════════════════════════════════════════════════════════ */
console.log('[9] v3.0 全域濾網');

{
  const C = PC.PATTERN_DEFAULTS;

  /* ---- 流動性濾網（規格 §0.1）---- */
  ok(C.liquidityMinClose === 5.0, '流動性：最低股價 $5', C.liquidityMinClose);
  ok(C.liquidityMinAdtv === 10000000, '流動性：最低 20 日均額 $1000 萬', C.liquidityMinAdtv);

  const mkCtx = (close, adtv) => ({ closes: [close], adtv20: [adtv] });

  /* 簽章是 (ctx, i, cfg) —— 索引不可省。初版漏傳 i，ctx.closes[undefined]
     回 undefined，全部被判成「無收盤價」，四項斷言一起紅。
     這正是「函式簽章改了但測試沒跟上」的典型症狀。 */
  const liq1 = PC.liquidityFilter(mkCtx(10, 5e7), 0, C);
  ok(liq1.ok === true, '流動性：$10 股價 + $5000 萬均額通過');

  const liq2 = PC.liquidityFilter(mkCtx(4.9, 5e7), 0, C);
  ok(liq2.ok === false && /股價低於/.test(liq2.why), '流動性：$4.9 低於門檻被擋', liq2.why);

  /* 低價高量的陷阱：1 億股 × $0.10 = 1000 萬，剛好壓線。
     這正是「用金額而非股數」的理由——若是用均量，
     這檔會被誤判為高流動性。 */
  const liq3 = PC.liquidityFilter(mkCtx(0.1, 1e7), 0, C);
  ok(liq3.ok === false, '流動性：$0.10 股價即使均額達標也被擋（先卡股價）', liq3.why);

  const liq4 = PC.liquidityFilter(mkCtx(50, 9.9e6), 0, C);
  ok(liq4.ok === false && /9\.9M/.test(liq4.why), '流動性：均額 $990 萬差一點也被擋', liq4.why);

  const liq5 = PC.liquidityFilter(mkCtx(50, null), 0, C);
  ok(liq5.ok === false && /資料不足/.test(liq5.why), '流動性：均額未滿 20 日 → 資料不足（不是不符合）', liq5.why);

  /* ---- 8% 風控護欄（規格 §5.1）---- */
  ok(C.maxRiskPct === 8.0, '風控：上限 8%', C.maxRiskPct);

  /* 振幅 5%：c=100, l=95 → riskPct = -5% */
  const rg1 = PC.riskGuard({ o: 99, h: 101, l: 95, c: 100, v: 1e6 }, C);
  ok(rg1.ok === true, '風控：振幅 5% 通過');
  ok(Math.abs(rg1.riskPct + 5) < 1e-9, '風控：riskPct 算對（-5%）', rg1.riskPct);

  /* 振幅 10%：c=100, l=90 → -10% > 8% → 擋 */
  const rg2 = PC.riskGuard({ o: 99, h: 101, l: 90, c: 100, v: 1e6 }, C);
  ok(rg2.ok === false && /10\.0%/.test(rg2.why), '風控：振幅 10% 被剔除', rg2.why);

  /* 邊界：剛好 8% 應通過（規範寫「> 8.0 剔除」） */
  const rg3 = PC.riskGuard({ o: 99, h: 101, l: 92, c: 100, v: 1e6 }, C);
  ok(rg3.ok === true, '風控：剛好 8% 不被剔除（規範為 > 8.0）', String(rg3.riskPct));

  const rg4 = PC.riskGuard(null, C);
  ok(rg4.ok === false, '風控：無 K 線時不通過');

  /* ---- 資料清洗（規格 §0 預處理）---- */
  ok(C.minValidRows === 260, '清洗：最小 260 根', C.minValidRows);
  ok(C.maxHolidayGapDays === 12, '清洗：停牌斷層 > 12 天剔除', C.maxHolidayGapDays);

  /* 建立 n 根有效 K 線（間隔 1 天） */
  const mkSeries = (n, startT) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      out.push({ t: startT + i * 86400000, o: 50, h: 51, l: 49, c: 50, v: 1000000 });
    }
    return out;
  };

  const T0 = Date.UTC(2023, 0, 2);

  /* 不足 260 根 → 剔除並說明 */
  const cl1 = PC.cleanBars(mkSeries(100, T0), C);
  ok(cl1.bars.length === 0 && /不足 260/.test(cl1.reason), '清洗：100 根被剔除', cl1.reason);

  /* 剛好 260 根 → 通過 */
  const cl2 = PC.cleanBars(mkSeries(260, T0), C);
  ok(cl2.bars.length === 260 && cl2.reason === null, '清洗：260 根通過', String(cl2.bars.length));

  /* Volume=0 的列被剔除 */
  const withZero = mkSeries(265, T0);
  withZero[200].v = 0;
  withZero[201].v = 0;
  const cl3 = PC.cleanBars(withZero, C);
  ok(cl3.bars.length === 263, '清洗：剔除 2 根零量列', String(cl3.bars.length));
  ok(cl3.dropped === 2, '清洗：dropped 計數正確', String(cl3.dropped));

  /* OHLC 缺漏的列被剔除 */
  const withNaN = mkSeries(265, T0);
  withNaN[100].c = null;
  const cl4 = PC.cleanBars(withNaN, C);
  ok(cl4.bars.length === 264, '清洗：剔除收盤價缺漏列', String(cl4.bars.length));

  /* 停牌斷層：近 60 日內插入一個 30 天間隔 → 整檔剔除 */
  const withGap = mkSeries(265, T0);
  for (let i = 240; i < 265; i++) withGap[i].t += 30 * 86400000;
  const cl5 = PC.cleanBars(withGap, C);
  ok(cl5.bars.length === 0, '清洗：30 天停牌斷層 → 整檔剔除');
  ok(/停牌斷層/.test(cl5.reason), '清洗：斷層原因有說明', cl5.reason);

  /* 斷層若發生在很久以前（> 60 日之前）→ 不剔除 */
  const oldGap = mkSeries(300, T0);
  for (let i = 100; i < 300; i++) oldGap[i].t += 40 * 86400000;
  const cl6 = PC.cleanBars(oldGap, C);
  ok(cl6.bars.length === 300, '清洗：斷層在 60 日之外不影響（只看近期）', String(cl6.bars.length));

  /* 空輸入 */
  const cl7 = PC.cleanBars(null, C);
  ok(cl7.bars.length === 0 && /無資料/.test(cl7.reason), '清洗：null 輸入回無資料');
  const cl8 = PC.cleanBars([], C);
  ok(cl8.bars.length === 0, '清洗：空陣列回空');
}

console.log('');

/* ══════════════════════════════════════════════════════════
 * [10] scanLatest：選股專用（只掃最新一根）
 * ══════════════════════════════════════════════════════════ */
console.log('[10] scanLatest 選股入口');

{
  /* 用 HTF 那組資料（已知第 55 根命中），把它當作「最新一根」 */
  const data = [];
  for (let i = 0; i < 15; i++) data.push(bar(i, 10, 10.2, 9.8, 10, 500000));
  for (let i = 15; i < 45; i++) {
    const p = 10 + (i - 15 + 1) * (10 / 30);
    data.push(bar(i, p - 0.3, p + 0.2, p - 0.4, p, 2000000));
  }
  for (let i = 45; i < 55; i++) data.push(bar(i, 19.2, 19.9, 18.6, 19.3, 600000));
  data.push(bar(55, 19.6, 21.2, 19.4, 21.0, 2200000));

  const r = PC.scanLatest(data, { requireTrend: false });
  ok(r.ok === true, 'scanLatest：成功執行');
  ok(!!r.today, 'scanLatest：回傳今日日期', String(r.today));
  ok(r.marks.length >= 1, 'scanLatest：最新一根命中', String(r.marks.length));

  const types = r.marks.map((m) => m.type);
  ok(types.includes('HTF'), 'scanLatest：命中 HTF', types.join(','));
  ok(r.marks.every((m) => m.idx === data.length - 1),
    'scanLatest：所有標記都在最新一根（不像 scanPatterns 會回顧歷史）');
  ok(Array.isArray(r.types), 'scanLatest：回傳 types 陣列供選股欄位用');

  /* 關鍵差異：中段有型態但最新一根沒有 → scanLatest 應該回空 */
  const data2 = [];
  for (let i = 0; i < 15; i++) data2.push(bar(i, 10, 10.2, 9.8, 10, 500000));
  for (let i = 15; i < 45; i++) {
    const p = 10 + (i - 15 + 1) * (10 / 30);
    data2.push(bar(i, p - 0.3, p + 0.2, p - 0.4, p, 2000000));
  }
  for (let i = 45; i < 55; i++) data2.push(bar(i, 19.2, 19.9, 18.6, 19.3, 600000));
  data2.push(bar(55, 19.6, 21.2, 19.4, 21.0, 2200000));
  /* 之後 10 根平淡，讓「最新一根」不再是突破日 */
  for (let i = 56; i < 66; i++) data2.push(bar(i, 21, 21.3, 20.8, 21.1, 900000));

  const r2 = PC.scanLatest(data2, { requireTrend: false });
  ok(r2.ok === true, 'scanLatest：第二組成功執行');
  ok(r2.marks.length === 0,
    'scanLatest：型態在 10 根前、最新一根平淡 → 回空（不是取最近一筆）', String(r2.marks.length));

  /* scanPatterns 對同一組資料仍會回顧到那個型態——這正是兩者差異 */
  const r3 = PC.scanPatterns(data2, { requireTrend: false });
  const htfHist = r3.marks.filter((m) => m.type === 'HTF');
  ok(htfHist.length >= 1,
    'scanPatterns：同一組資料仍回顧到歷史型態（與 scanLatest 的關鍵差異）',
    String(htfHist.length));

  /* 資料不足 */
  const r4 = PC.scanLatest([bar(0, 1, 1, 1, 1, 100)], {});
  ok(r4.ok === false && /資料不足/.test(r4.note), 'scanLatest：資料不足時 ok=false');

  /* 流動性擋在最前面：低價股即使型態成立也回空 */
  const cheap = [];
  for (let i = 0; i < 15; i++) cheap.push(bar(i, 1.0, 1.02, 0.98, 1.0, 500000));
  for (let i = 15; i < 45; i++) {
    const p = 1.0 + (i - 15 + 1) * (1.0 / 30);
    cheap.push(bar(i, p - 0.03, p + 0.02, p - 0.04, p, 2000000));
  }
  for (let i = 45; i < 55; i++) cheap.push(bar(i, 1.92, 1.99, 1.86, 1.93, 600000));
  cheap.push(bar(55, 1.96, 2.12, 1.94, 2.10, 2200000));
  const r5 = PC.scanLatest(cheap, { requireTrend: false });
  ok(r5.marks.length === 0, 'scanLatest：$2 低價股被流動性擋下', String(r5.marks.length));
  ok(r5.gate && r5.gate.liquidity && r5.gate.liquidity.ok === false,
    'scanLatest：gate.liquidity 記錄被擋原因', r5.gate && r5.gate.liquidity && r5.gate.liquidity.why);
}

console.log('');

/* ══════════════════════════════════════════════════════════ */
console.log('─'.repeat(58));
if (fail) {
  console.log('進場型態核心單元測試：' + pass + ' 通過 / ' + fail + ' 失敗');
  console.log('\n失敗項目：');
  failures.forEach((f) => console.log('  · ' + f));
  process.exit(1);
} else {
  console.log('進場型態核心單元測試：' + pass + ' 通過 / 0 失敗');
}
