'use strict';

/**
 * 四層漏斗整合 Phase 3（WB-20261209-S03）契約單測 —— 純 Node、不開瀏覽器。
 * ==========================================================================
 *
 * ── 這支測試在守什麼 ─────────────────────────────────────────────
 * `lib/screener.js` 會產生一句頁尾註解：
 *
 *   「N 檔通過 Gate 但總分低於 52，未列入推介（最高 XX.X 分）」
 *
 * 舊版括號內取的是 **全部 rows** 的最高分，而 rows 同時含「已過 52 分」
 * 與「未過 52 分」兩群。於是只要當天有通過者，這句話就會自相矛盾：
 *
 *   5 檔總分低於 52，未列入推介（最高 85.1 分）   ← 85.1 是通過者的分
 *
 * 那個 85.1 必然 >= 52，與前半句直接衝突。使用者的合理反應是「這頁壞了」。
 *
 * ── 為什麼這支必須是「呼叫函式」而不是「讀原始碼字串」──────────────
 * 這個 bug 的形狀是**集合取錯**，不是文字寫錯。若測試用正則去比對原始碼
 * 裡有沒有 `reduce((m, r) => Math.max`，那它在 bug 版本也會通過（字串一樣），
 * 在修好版本也可能因為重新命名而誤報。唯一能抓到「取錯集合」的方式，
 * 就是餵它構造資料、看輸出數字落在哪個區間。
 *
 * 所以 `describeBelowMinScore` 被抽成純函式並匯出——不是為了測試方便
 * 而犧牲封裝，而是這段邏輯本來就該是純的（輸入 rows + 門檻 → 字串）。
 *
 * 執行：node tests/screen-footer-note-unit.cjs
 */

const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const screener = require(path.join(ROOT, 'lib', 'screener.js'));
const gate = require(path.join(ROOT, 'lib', 'gate.js'));

const MIN = gate.MIN_SCORE;

let pass = 0;
const fails = [];
function t(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { fails.push({ name, msg: e.message }); console.log('  FAIL  ' + name + '\n        ' + e.message); }
}
function section(s) { console.log('\n' + s); }

/** 從文案中抽出「最高 XX.X 分」的數字；抽不到回 null。 */
function peakFrom(text) {
  const m = /其中最高\s*(-?[\d.]+)\s*分/.exec(String(text));
  return m ? Number(m[1]) : null;
}

console.log('四層漏斗 Phase 3 · 頁尾統計文案單測');
console.log('MIN_SCORE = ' + MIN);

section('A. 匯出契約');

t('describeBelowMinScore 已匯出且為函式', () => {
  assert.strictEqual(typeof screener.describeBelowMinScore, 'function');
});

t('MIN_SCORE 是有限正數（否則下面所有門檻判斷都無意義）', () => {
  assert.ok(Number.isFinite(MIN) && MIN > 0, 'MIN_SCORE 應為有限正數，實際 ' + MIN);
});

section('B. 核心回歸：括號內數字必須 < 門檻');

t('「低分群最高 48.4、通過群最高 85.1」→ 括號報 48.4 而非 85.1', () => {
  const rows = [
    { aiScore: 85.1 }, { aiScore: 60 },      // 通過群
    { aiScore: 48.4 }, { aiScore: 40 },      // 未通過群，48.4 是其中最高
    { aiScore: 35 }, { aiScore: 22 },
  ];
  const text = screener.describeBelowMinScore(rows, MIN);
  const peak = peakFrom(text);
  assert.notStrictEqual(peak, null, '應報出最高分，實際文案：' + text);
  assert.strictEqual(peak, 48.4, '括號應取「未通過群」的最高分 48.4，實際 ' + peak);
  assert.ok(peak < MIN, '括號數字必須 < 門檻，否則與前半句矛盾（peak=' + peak + '）');
});

t('通過群分數再高也不能影響括號（把通過群拉到 99 分）', () => {
  const rows = [{ aiScore: 99 }, { aiScore: 98 }, { aiScore: 30 }];
  const peak = peakFrom(screener.describeBelowMinScore(rows, MIN));
  assert.strictEqual(peak, 30, '通過群 99／98 不得滲入括號，實際 ' + peak);
});

t('檔數只算未通過群（通過者不計入 N 檔）', () => {
  const rows = [{ aiScore: 90 }, { aiScore: 30 }, { aiScore: 20 }];
  const text = screener.describeBelowMinScore(rows, MIN);
  assert.ok(/^2 檔/.test(text), '應為「2 檔」，實際：' + text);
});

section('C. 邊界：不得印出 -Infinity / NaN');

t('未通過群全是 NaN → 報「分數無法計算」，不報最高分', () => {
  const rows = [{ aiScore: 85 }, { aiScore: NaN }, { aiScore: undefined }];
  const text = screener.describeBelowMinScore(rows, MIN);
  assert.ok(/分數無法計算/.test(text), '應提示無法計算，實際：' + text);
  assert.ok(!/Infinity|NaN/.test(text), '輸出不得含 Infinity/NaN，實際：' + text);
});

t('rows 為空陣列 → 不拋錯，且不含 Infinity/NaN', () => {
  const text = screener.describeBelowMinScore([], MIN);
  assert.strictEqual(typeof text, 'string');
  assert.ok(!/Infinity|NaN/.test(text), '輸出不得含 Infinity/NaN，實際：' + text);
});

t('rows 非陣列（undefined）→ 不拋錯', () => {
  assert.doesNotThrow(() => screener.describeBelowMinScore(undefined, MIN));
});

t('aiScore 恰等於門檻 → 算通過，不得進未通過群', () => {
  const rows = [{ aiScore: MIN }, { aiScore: MIN - 5 }];
  const text = screener.describeBelowMinScore(rows, MIN);
  assert.ok(/^1 檔/.test(text), '恰等於門檻應算通過，故只剩 1 檔未過。實際：' + text);
  assert.strictEqual(peakFrom(text), MIN - 5);
});

section('D. 門檻參數化：不得寫死 52');

t('傳入自訂門檻 70 → 文案與判斷都以 70 為準', () => {
  const rows = [{ aiScore: 75 }, { aiScore: 60 }, { aiScore: 55 }];
  const text = screener.describeBelowMinScore(rows, 70);
  assert.ok(/低於 70/.test(text), '文案應顯示 70，實際：' + text);
  assert.strictEqual(peakFrom(text), 60, '未通過群最高應為 60，實際 ' + peakFrom(text));
});

t('不寫死數字 52（換門檻後輸出不得殘留 52）', () => {
  const text = screener.describeBelowMinScore([{ aiScore: 50 }], 88);
  assert.ok(/低於 88/.test(text));
  assert.ok(!/52/.test(text), '文案不得殘留硬編碼的 52，實際：' + text);
});

section('E. 端到端接線：screen() 真的用了這個函式');

/*
 * 上面全部在驗純函式。但「函式改好、呼叫端還在用舊寫法」是很容易漏的
 * 一種退步——純函式測試會全綠，線上文案照樣矛盾。所以再驗一次接線：
 * screen() 的原始碼裡，那句 notes.push 必須走 describeBelowMinScore。
 */
t('screen() 內的 notes.push 不再直接 rows.reduce(max)', () => {
  const fs = require('fs');
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'screener.js'), 'utf8');
  assert.ok(/notes\.push\(describeBelowMinScore\(/.test(src),
    'screen() 應以 describeBelowMinScore(rows, MIN_SCORE) 產生文案');
  // 舊寫法：括號內直接對 rows 取 max
  assert.ok(!/未列入推介`\s*\n?\s*\+\s*`（最高 \$\{rows\.reduce/.test(src),
    '不得殘留「直接對全部 rows 取 max」的舊寫法');
});

console.log('\n' + '─'.repeat(62));
if (fails.length) {
  console.log('結果：' + pass + ' 通過 / ' + fails.length + ' 失敗');
  fails.forEach((f) => console.log('  ✗ ' + f.name + '：' + f.msg));
  process.exit(1);
}
console.log('結果：' + pass + ' 全部通過');
