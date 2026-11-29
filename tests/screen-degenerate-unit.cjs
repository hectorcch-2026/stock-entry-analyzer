#!/usr/bin/env node
'use strict';

/**
 * 退化數值的前端防護 — 單元測試（全離線、零依賴）
 * ================================================
 *
 * 這一支鎖的是「SSNLF 事故」在使用者畫面上的那一層。
 *
 * ── 為什麼後端 Gate 修好了，前端還要再擋一次 ──────────────
 *
 * 選股表格讀的是**靜態快照**。Gate 修好之後，已經產生的舊快照
 * 仍然帶著那些值，而且快照刻意不重算（那是歷史紀錄）。
 * 所以只要有一份舊快照還在被供應，畫面就會出現
 * 「-21554244.18 ATR」這種數字。
 *
 * 前端是唯一能保證「無論資料多舊，畫面都不會出現荒謬數字」的一層。
 *
 * ── 這一支驗三件事 ────────────────────────────────────────
 *   1. 退化值顯示為「異常」，不是硬算出來的數字
 *   2. 合法值（含極端但可解釋的值）不被誤標
 *   3. 退化列不會被塗上 in-zone 底色（把錯誤結論標成最正面狀態）
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SCREEN = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');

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
  }
}

/**
 * 從 screen.js 抽出格式化函式，用真實程式碼驗證，而不是複製一份邏輯。
 * 複製邏輯的測試只能證明「我寫了兩次一樣的東西」。
 */
function buildDistAtrCell() {
  const pick = (name) => {
    const re = new RegExp(`function ${name}\\([^)]*\\)[\\s\\S]*?\\n  \\}`);
    const m = SCREEN.match(re);
    assert.ok(m, `screen.js 找不到 ${name}()`);
    return m[0];
  };
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const body = pick('numFixed') + pick('unit') + pick('distAtrCell');
  // eslint-disable-next-line no-new-func
  return new Function('esc', `'use strict';${body};return distAtrCell;`)(esc);
}

const distAtrCell = buildDistAtrCell();
const plain = (html) => html.replace(/<[^>]*>/g, '');

console.log('\n=== A 退化值：顯示「異常」而不是天文數字 ===\n');

t('A1 SSNLF 的實際值 -21554244.18 顯示為「異常」', () => {
  /*
   * 這是事故現場的原值。ATR = 6.03e-9 時，
   * (65.21 - 65.34) / 6.03e-9 = -21554244.18。
   * 舊版會原樣印出，長度把整欄撐開，且毫無交易意義。
   */
  assert.strictEqual(plain(distAtrCell(-21554244.18)), '異常');
});

t('A2 正方向的退化值同樣顯示「異常」', () => {
  // 只擋負向會漏掉「價格高於買區上緣 + ATR 退化」這種組合
  assert.strictEqual(plain(distAtrCell(21554244.18)), '異常');
});

t('A3 邊界：|50| 顯示原值，|51| 顯示「異常」', () => {
  // 兩側都測，否則「全部顯示異常」的實作也會讓 A1 綠
  assert.strictEqual(plain(distAtrCell(50)), '50.00ATR');
  assert.strictEqual(plain(distAtrCell(51)), '異常');
});

t('A4 退化值帶 title 說明，不是靜默替換成「異常」二字', () => {
  /*
   * 只寫「異常」而不解釋，使用者會去猜是資料錯還是程式錯。
   * title 讓滑鼠停留時能看到原因。
   */
  const html = distAtrCell(-21554244.18);
  assert.ok(/title="[^"]*ATR[^"]*"/.test(html), `缺少 ATR 相關的 title，實際：${html}`);
});

console.log('\n=== B 合法值不得被誤標 ===\n');

t('B1 正常距買區 -3.5 保留原值與單位', () => {
  assert.strictEqual(plain(distAtrCell(-3.5)), '-3.50ATR');
});

t('B2 極端但可解釋的值（49.9 ATR，價格已大漲）不被誤標', () => {
  /*
   * 這是 A3 門檻存在的理由：真正的「離買區很遠」是合法狀態，
   * 成因是價格大幅上漲，仍屬可解釋範圍。把它標成「異常」
   * 等於把一個正確的計算結果說成錯誤。
   */
  assert.strictEqual(plain(distAtrCell(49.9)), '49.90ATR');
});

t('B3 缺值顯示破折號（不是 0、不是「異常」）', () => {
  // 缺值是「沒算出來」，退化是「算出來但沒意義」，兩者不可混
  assert.strictEqual(plain(distAtrCell(null)), '—');
  assert.strictEqual(plain(distAtrCell(undefined)), '—');
  assert.strictEqual(plain(distAtrCell(NaN)), '—');
});

t('B4 0 本身是合法的（剛好貼在買區上緣）', () => {
  /*
   * distAtr = 0 代表價格正好等於買區上緣。
   * 這是最理想的位置之一，絕不能被門檻誤殺成「異常」。
   */
  assert.strictEqual(plain(distAtrCell(0)), '0.00ATR');
});

console.log('\n=== C 退化列不得被塗成「已進買區」 ===\n');

t('C1 dirCls 對退化值必須是空字串（不是 in-zone）', () => {
  /*
   * 這是事故中最陰險的一層：
   *   dirCls 原式 = distAtr <= 0 ? 'in-zone' : ...
   * 而 -2155 萬 也 <= 0，所以那一格會被塗成「已進買區」的藍底。
   * 等於用正確的樣式呈現錯誤的結論 —— 比空白更糟，
   * 因為它主動告訴使用者「這檔值得注意」。
   *
   * 這條刻意**直接執行 screen.js 裡的那段程式碼**，而不是比對原始碼字串。
   * 理由：字串比對驗不出「宣告了 degenerate 卻沒拿去用」——
   * 變數名還在，正則照樣匹配。實際做過這個變異，C1 當時是綠的。
   * 只有把程式碼抽出來跑，才驗得到它真的生效。
   */
  const m = SCREEN.match(/var degenerate = [\s\S]*?var dirCls = [^;]+;/);
  assert.ok(m, 'screen.js 找不到 dirCls 與 degenerate 的計算');

  /*
   * 抽出的片段用了 r.distAtr，這裡用參數 r 餵值直接執行，
   * 確保驗的是檔案裡真正的那段邏輯，不是我重寫的一份。
   */
  const fn = new Function('r', `'use strict';${m[0]};return dirCls;`);
  assert.strictEqual(fn({ distAtr: -21554244.18 }), '', '退化值不該得到 in-zone');
  assert.strictEqual(fn({ distAtr: 21554244.18 }), '', '正向退化值也不該有樣式');
  assert.strictEqual(fn({ distAtr: -3.5 }), 'in-zone', '合法負值仍應是 in-zone');
  assert.strictEqual(fn({ distAtr: 0.5 }), 'near', '合法接近值仍應是 near');
  assert.strictEqual(fn({ distAtr: null }), '', '缺值不該有樣式');
  /*
   * 門檻必須與 distAtrCell 同源（都是 50）。
   * 兩處各寫一個數字，改了一邊就會出現「表格顯示異常、
   * 但格子仍是藍底」這種自相矛盾的狀態。
   */
  assert.ok(/Math\.abs\(r\.distAtr\)\s*>\s*50/.test(m[0]),
    'dirCls 的退化門檻不是 50，與 distAtrCell 不一致');
});

t('C2 表格該用 distAtrCell 而不是 fixedWithUnit 渲染距買區欄', () => {
  /*
   * 只加函式但沒接上去是最常見的「修了但沒生效」。
   * 這一條鎖住呼叫點。
   */
  assert.ok(/distAtrCell\(r\.distAtr\)/.test(SCREEN),
    '距買區欄沒有經過 distAtrCell');
  assert.ok(!/fixedWithUnit\(r\.distAtr/.test(SCREEN),
    '距買區欄仍在用 fixedWithUnit（會原樣印出天文數字）');
});

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
  process.exit(1);
}
