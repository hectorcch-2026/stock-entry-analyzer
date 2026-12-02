#!/usr/bin/env node
'use strict';

/**
 * flatten() 缺值守衛 — 單元測試（全離線、零依賴）
 * ================================================
 *
 * 這一支鎖的是 `isFinite(null) === true` 這個語言陷阱造成的兩件事：
 *
 *   1. **fail-crash**：守衛放行 null，接著在 null 上呼叫 toFixed()，
 *      整檔被丟進 failures。500 檔母體實測 27 檔因此從榜上消失
 *      （4.7% 的母體被靜默丟棄，且訊息長得像程式壞了而不是資料問題）。
 *
 *   2. **靜默歸零**：`+null === 0`。當 baseRate20 為 null 時，
 *      畫面會顯示「基準率 0.0%」—— 意思是「勝率比亂猜還差」，
 *      而事實是「回測樣本不足，算不出來」。看起來正常的錯誤值
 *      比明顯的錯誤值危險得多。
 *
 * ── 為什麼一定要呼叫真的 flatten()，不能只檢查原始碼字串 ──────
 * 前一次的教訓：有個測試用 regex 比對「宣告了 degenerate 變數」，
 * 於是就算把「使用處」刪掉，測試依然是綠的。守衛這種東西的價值
 * 在**行為**，只有在缺值當下實際執行，才能證明它真的擋住了。
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const screener = require(path.join(ROOT, 'lib', 'screener.js'));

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

/**
 * 造一個「最小但合法」的 analysis 物件。
 *
 * flatten() 的入口守衛是 `if (!analysis.meta || analysis.score == null) return null`，
 * 所以這兩個欄位必須存在，否則什麼都測不到（會拿到 null 而不是拋錯）。
 */
function mkAnalysis(overrides = {}) {
  const base = {
    meta: { symbol: 'TEST', name: 'Test Inc', price: 100 },
    score: 75,
    snapshot: {
      price: 100,
      atr: 3,
      atrPct: 3,
      volume: { vol20: 2e6, rvol: 1.4 },
      adrPct: 3.2,
      distMa20Atr: 0.4,
      ret63: 0.12,
      changePct: 1.1,
      stage2: {
        aboveMa50: true, aboveMa150: true, aboveMa200: true,
        ma150AboveMa200: true, ma50AboveLong: true, ma200Rising: true,
        pctFrom52wHigh: 8, pctAbove52wLow: 42,
      },
    },
    dataQuality: { bars: 400, gaps60: 0, lastBarOpen: false },
    buyZone: { lower: 95, upper: 98, stopLoss: 92, target: 108 },
    backtest: { samples: 40, horizons: { 20: { winRate: 0.6 } } },
    probabilities: { probUp20: 0.62, probProfit: 0.55, baseRate20: 0.5 },
  };
  return { ...base, ...overrides };
}

console.log('\n=== A baseRate20 為 null 時不得崩潰 ===\n');

t('A1 舊版會炸的實際情境：baseRate20 = null', () => {
  /*
   * 這是 ACGL / AIZ / AMD 的真實形狀：
   *   {"confidence":"insufficient","sampleSize":0,"baseRate20":null}
   * 舊版 screener.js:384-389 會在這裡拋
   *   TypeError: Cannot read properties of null (reading 'toFixed')
   */
  const a = mkAnalysis({
    probabilities: { confidence: 'insufficient', sampleSize: 0, probUp20: 0.35, probProfit: 0.26, baseRate20: null },
  });
  let row;
  assert.doesNotThrow(() => { row = screener.flatten(a); }, 'flatten 不得因 baseRate20=null 拋錯');
  assert.ok(row, 'flatten 應回傳列而非 null');
});

t('A2 baseRate20 = null 必須保留 null，不能變成 0', () => {
  /*
   * 這是本測試最重要的一條。
   * `+null === 0`，所以任何寫成 `+v` 或 `Number(v)` 的實作都會
   * 讓「算不出來」變成「0%」——後者在畫面上是一個有意義的壞消息，
   * 前者只是不知道。兩者绝不能混。
   */
  const a = mkAnalysis({ probabilities: { probUp20: 0.35, probProfit: 0.26, baseRate20: null } });
  const row = screener.flatten(a);
  assert.strictEqual(row.baseRate20, null, `baseRate20 應為 null，實得 ${JSON.stringify(row.baseRate20)}`);
});

t('A3 probUp20 / probProfit 為 null 時同樣不得崩潰', () => {
  // 現行資料源這兩個欄位一直有值，但守衛不該建立在「上游剛好都有給」上
  const a = mkAnalysis({ probabilities: { probUp20: null, probProfit: null, baseRate20: null } });
  const row = screener.flatten(a);
  assert.strictEqual(row.probUp20, null);
  assert.strictEqual(row.probProfit, null);
  assert.strictEqual(row.baseRate20, null);
});

t('A4 probabilities 整個缺漏（undefined）不得崩潰', () => {
  const a = mkAnalysis({ probabilities: undefined });
  const row = screener.flatten(a);
  assert.strictEqual(row.probUp20, null);
  assert.strictEqual(row.baseRate20, null);
});

console.log('\n=== B 正常值必須照常通過（防止「一律回 null」的假修好） ===\n');

t('B1 有值時保留 4 位小數', () => {
  const a = mkAnalysis({ probabilities: { probUp20: 0.6234567, probProfit: 0.5512398, baseRate20: 0.50123 } });
  const row = screener.flatten(a);
  assert.strictEqual(row.probUp20, 0.6235);
  assert.strictEqual(row.probProfit, 0.5512);
  assert.strictEqual(row.baseRate20, 0.5012);
});

t('B2 真正的 0 要保留為 0，不能被當成缺值', () => {
  /*
   * 這條與 A2 是一對：A2 說 null 不能變 0，B2 說 0 不能變 null。
   * 少了 B2，「全部回 null」的實作會讓 A 全綠——
   * 那是最容易誤判為成功的假修好。
   */
  const a = mkAnalysis({ probabilities: { probUp20: 0, probProfit: 0, baseRate20: 0 } });
  const row = screener.flatten(a);
  assert.strictEqual(row.probUp20, 0);
  assert.strictEqual(row.probProfit, 0);
  assert.strictEqual(row.baseRate20, 0);
});

t('B3 空字串與 NaN 視為缺值（這是 num() 的既定語意）', () => {
  const a = mkAnalysis({ probabilities: { probUp20: '', probProfit: NaN, baseRate20: '0.4' } });
  const row = screener.flatten(a);
  assert.strictEqual(row.probUp20, null);
  assert.strictEqual(row.probProfit, null);
  assert.strictEqual(row.baseRate20, 0.4, '數字字串應被接受');
});

console.log('\n=== C 原始碼層面：不得再出現 isFinite 直呼 toFixed 的寫法 ===\n');

t('C1 flatten 內不得有 isFinite(...) ? ...toFixed(...) 的守衛', () => {
  /*
   * 行為測試只能覆蓋到「我想得到的情境」。這條是防復發的籠子：
   * 任何人把守衛改回 isFinite 版本，這裡就會紅。
   *
   * 允許 Number.isFinite（它對 null 回 false，語意正確）。
   *
   * ── 為什麼必須先移除註解 ────────────────────────────────
   * 第一版沒有移除，結果比對到的是**註解裡引用的錯誤寫法**
   * （那段註解正是為了告誡後人而寫的）。測試紅在一段
   * 本來就該存在的說明文字上——這跟「測試只驗字串、不驗行為」
   * 是同一類毛病：分不清「程式碼」與「談論程式碼的文字」。
   */
  const fs = require('fs');
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'screener.js'), 'utf8');
  const start = src.indexOf('function flatten(');
  assert.ok(start >= 0, '找不到 flatten()');
  const raw = src.slice(start, src.indexOf('\nfunction ', start + 10));
  const body = raw
    .replace(/\/\*[\s\S]*?\*\//g, '')   // 區塊註解
    .replace(/^\s*\/\/.*$/gm, '');      // 行註解
  // 抓「isFinite 且同一行內有 toFixed」的行，排除 Number.isFinite
  const bad = body.split(/\r?\n/).filter((line) => {
    if (!/toFixed/.test(line)) return false;
    if (/Number\.isFinite/.test(line)) return false;
    return /(?<!\.)\bisFinite\(/.test(line);
  });
  assert.strictEqual(bad.length, 0,
    `flatten 內仍有 isFinite + toFixed 的守衛：\n${bad.map((l) => '        ' + l.trim()).join('\n')}`);
});

console.log('\n=== D 行動建議欄位的缺值語意（2026-12 新增）===\n');

t('D1 zoneRiskReward 為 null 時保留 null，不會變成 0', () => {
  /*
   * 這個欄位是行動建議風控閘門（盈虧比 < 1.2 否決）的輸入。
   *
   * ⚠ 若它變成 0，**每一檔股票都會被否決**——因為 0 < 1.2。
   * 使用者會看到整張表都是「🟡 等回檔」，而真相是「分析層沒給
   * riskReward」（舊快照、或 buyZone 算不出目標價）。
   *
   * 這正是本專案反覆踩的坑：把「不知道」寫成「0」，
   * 然後讓一個有意義的結論（等回檔）建立在虛構的數字上。
   */
  const a = mkAnalysis({ buyZone: { lower: 95, upper: 98, stopLoss: 92, target: 108 } });
  const row = screener.flatten(a);
  assert.strictEqual(row.zoneRiskReward, null,
    `riskReward 缺值應為 null，實得 ${JSON.stringify(row.zoneRiskReward)}`);
});

t('D2 zoneRiskReward 有值時正確搬運（與 rrRatio 是不同的數）', () => {
  /*
   * 兩個欄位必須並存且數值不同，否則「用錯欄位」這件事無從發現。
   *   rrRatio        = (108 − 100) / (100 − 92)  = 1.00   ← 現價基準
   *   zoneRiskReward = (108 − 98)  / (98 − 92)   = 1.67   ← 買區上緣基準
   */
  const a = mkAnalysis({ buyZone: { lower: 95, upper: 98, stopLoss: 92, target: 108, riskReward: 1.67 } });
  const row = screener.flatten(a);
  assert.strictEqual(row.zoneRiskReward, 1.67);
  assert.strictEqual(row.rrRatio, 1);
  assert.notStrictEqual(row.zoneRiskReward, row.rrRatio,
    '兩者分母不同，數值不該恰好相等（若相等，可能是搬錯了欄位）');
});

t('D3 action 相關欄位在沒有 series 時全為 null（不拋錯）', () => {
  /*
   * flatten() 本身不產生 action 欄位——那是由 attachAction() 掛上去的。
   * 但舊快照（沒有 attachAction 跑過）的列物件不該有這些鍵，
   * 前端讀到 undefined 要能安全顯示「—」。
   * 這裡驗的是「不會拋錯」這一件最基本的事。
   */
  const a = mkAnalysis({ series: undefined });
  let row;
  assert.doesNotThrow(() => { row = screener.flatten(a); });
  assert.ok(row, 'flatten 應回傳列');
  /* 尚未 attachAction，欄位不存在是正常的 */
  assert.strictEqual(row.actionCode, undefined);
});

t('D4 attachAction 在 series 缺漏時安全降級', () => {
  /*
   * attachAction 需要 series.daily 才能算 bundle。沒有 K 線時
   * bundle 為 null → 合成層揭露「未套用見頂風險否決」。
   * 它絕不能拋錯，否則整檔會被記成「分析失敗」。
   */
  const a = mkAnalysis({ series: undefined });
  const row = screener.flatten(a);
  assert.doesNotThrow(() => { screener.attachAction(row, a, null); });
  /* 有 analysis 與 buyZone，所以應該合成出一個結論 */
  assert.ok(row.actionCode, `應產出 actionCode，實得 ${JSON.stringify(row.actionCode)}`);
  assert.ok(['AVOID_CHASE', 'WAIT_PULLBACK', 'BREAKOUT_CONFIRM', 'TROUGH_RECOVERY', 'BULL_PULLBACK', 'NEUTRAL_WATCH']
    .includes(row.actionCode), `非法 actionCode: ${row.actionCode}`);
});

t('D5 attachAction 對 null/undefined 輸入不拋錯', () => {
  assert.doesNotThrow(() => screener.attachAction(null, null, null));
  const row = screener.flatten(mkAnalysis({}));
  assert.doesNotThrow(() => screener.attachAction(row, null, null));
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
