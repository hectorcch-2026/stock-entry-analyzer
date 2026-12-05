'use strict';

/**
 * RRG 熱力圖色階 — 對比度契約（WCAG AA 4.5:1）
 * ============================================================
 *
 * ── 為什麼要有這支 ─────────────────────────────────────────
 *
 * 熱力圖的方塊是「大面積色 + 上面一行字」。底色一深、字一黑，
 * 整張圖就糊掉，但**沒有任何執行期錯誤**：畫面照樣出來，
 * 只有人眼看得出「這幾個字讀不動」。所以它跟 [object Object]
 * 那類 bug 一樣，只能靠斷言擋。
 *
 * 上一版就是這樣：綠色基色 #0f9d58 的白字對比只有 3.51，
 * 亮度公式於是選了深字，於是「深綠底配黑字」。
 *
 * ── 為什麼用「解析原始碼」而不是 require ───────────────────
 *
 * public/rrg-treemap.js 是瀏覽器端的 IIFE（用到 document / window），
 * Node 端 require 不起來。但這裡要守的只是**常數值**與**分級規則**，
 * 而常數就寫在原始碼裡、規則也是一行 if。
 * 解析那幾個宣告 → 用同一套 WCAG 公式重算 → 斷言。
 * 改色的人只要把某一級改到 4.5 以下，這支就會紅。
 */

const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'rrg-treemap.js'), 'utf8');

let pass = 0;
let fail = 0;
const fails = [];
function t(name, ok, detail) {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; fails.push(name); console.log(`  ✗ ${name}${detail ? '\n      ' + detail : ''}`); }
}

/* ── 從原始碼抓常數 ─────────────────────────────────────── */
function grab(name) {
  const re = new RegExp('var\\s+' + name + "\\s*=\\s*'(#[0-9a-fA-F]{6})'");
  const m = re.exec(SRC);
  return m ? m[1].toLowerCase() : null;
}
function grabTriplet(name) {
  const re = new RegExp('var\\s+' + name + '\\s*=\\s*\\[\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*\\]');
  const m = re.exec(SRC);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

const C = {
  TEXT_DARK: grab('TEXT_DARK'),
  TEXT_LIGHT: grab('TEXT_LIGHT'),
  DOWN_DEEP2: grab('DOWN_DEEP2'),
  DOWN_DEEP: grab('DOWN_DEEP'),
  UP_DEEP2: grab('UP_DEEP2'),
  UP_DEEP: grab('UP_DEEP'),
};
const BASE = { up: grabTriplet('UP_BASE'), down: grabTriplet('DOWN_BASE') };

console.log('\n一、常數可解析');
t('四個深色與文字色都抓得到', Object.keys(C).every((k) => C[k]),
  JSON.stringify(C));
t('UP_BASE / DOWN_BASE 是 RGB 三元組', !!BASE.up && !!BASE.down, JSON.stringify(BASE));

/* ── WCAG 計算 ─────────────────────────────────────────── */
function srgb(c) {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
function lumRgb([r, g, b]) {
  return 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
}
function lumHex(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  return lumRgb([(n >> 16) & 255, (n >> 8) & 255, n & 255]);
}
function contrast(a, b) {
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

/* 複刻 levelColor 的內插（maxLv = 5），用來檢查 1–3 級 */
function interpColor(level, sign, maxLv) {
  const t = maxLv > 1 ? (level - 1) / (maxLv - 1) : 1;
  const base = sign > 0 ? BASE.up : BASE.down;
  const minA = 0.18;
  const a = minA + (1 - minA) * t;
  return [0, 1, 2].map((i) => Math.round(255 + (base[i] - 255) * a));
}

console.log('\n二、最深兩級：固定深色 + 白字必須達 AA 4.5');
for (const [name, hex] of [
  ['綠 lv4 DOWN_DEEP2', C.DOWN_DEEP2],
  ['綠 lv5 DOWN_DEEP', C.DOWN_DEEP],
  ['紅 lv4 UP_DEEP2', C.UP_DEEP2],
  ['紅 lv5 UP_DEEP', C.UP_DEEP],
]) {
  if (!hex) { t(name + '：常數存在', false); continue; }
  const cr = contrast(lumHex(hex), lumHex(C.TEXT_LIGHT));
  t(`${name} ${hex} 對白字 ≥ 4.5`, cr >= 4.5, `實得 ${cr.toFixed(2)}`);
}

console.log('\n三、深淺次序不可顛倒（lv4 必須比 lv5 淺）');
for (const [label, lighter, darker] of [
  ['綠', C.DOWN_DEEP2, C.DOWN_DEEP],
  ['紅', C.UP_DEEP2, C.UP_DEEP],
]) {
  if (!lighter || !darker) { t(label + '：常數存在', false); continue; }
  const dl = lumHex(lighter);
  const dd = lumHex(darker);
  t(`${label}：lv4 亮度 ${dl.toFixed(4)} > lv5 ${dd.toFixed(4)}`, dl > dd,
    `lv4=${dl.toFixed(4)} lv5=${dd.toFixed(4)}`);
}

console.log('\n四、1–3 級（內插色）配深字也要達 AA 4.5');
for (const sign of [1, -1]) {
  const tag = sign > 0 ? '漲紅' : '跌綠';
  for (const lv of [1, 2, 3]) {
    const rgb = interpColor(lv, sign, 5);
    const cr = contrast(lumRgb(rgb), lumHex(C.TEXT_DARK));
    t(`${tag} lv${lv} rgb(${rgb.join(',')}) 對深字 ≥ 4.5`, cr >= 4.5, `實得 ${cr.toFixed(2)}`);
  }
}

console.log('\n五、程式碼本身的分級規則');
t('levelColor 對 level >= maxLv 回最深色', /if\s*\(level\s*>=\s*maxLv\)\s*return\s+sign\s*>\s*0\s*\?\s*UP_DEEP\s*:\s*DOWN_DEEP/.test(SRC));
t('levelColor 對 level >= maxLv-1 回次深色', /if\s*\(level\s*>=\s*maxLv\s*-\s*1\)\s*return\s+sign\s*>\s*0\s*\?\s*UP_DEEP2\s*:\s*DOWN_DEEP2/.test(SRC));
t('textColorFor 對 level >= max-1 固定回白字', /if\s*\(bgCssOrLevel\s*>=\s*mx\s*-\s*1\)\s*return\s+TEXT_LIGHT/.test(SRC));

console.log('\n六、小方塊的孤兒百分比只在觸控裝置出現');
t('有 hasCoarsePointer() 判斷', /function\s+hasCoarsePointer\s*\(\)/.test(SRC));
t('孤兒百分比分支改成 coarse 才畫', /else if\s*\(coarse\)\s*\{/.test(SRC));
t('該分支用 9px 字級', /pctFontSm\s*=\s*'9px/.test(SRC));
t('舊的「w0 > 22 && h0 > 12 就畫」已移除', !/else if\s*\(w0\s*>\s*22\s*&&\s*h0\s*>\s*12\)/.test(SRC));

console.log('\n' + '='.repeat(52));
console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
console.log('='.repeat(52));
if (fail) {
  console.log('\n失敗項目：');
  fails.forEach((f) => console.log('  - ' + f));
}
process.exit(fail ? 1 : 0);
