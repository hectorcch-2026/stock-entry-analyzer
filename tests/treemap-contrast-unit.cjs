#!/usr/bin/env node
'use strict';

/**
 * 版塊熱力圖 — 文字對比度守門（D-A 裁決的落地）
 * ===============================================
 * 執行：node tests/treemap-contrast-unit.cjs
 *
 * ── 為什麼要有這一支 ──────────────────────────────────────
 *
 * 線上熱力圖被抓到「深綠底配黑字」。查下去發現**不是算法算錯**：
 * 舊版 `textColorFor` 是逐格比對黑／白哪個對比高，問題在於
 * 兩個候選值太接近：
 *
 *   lv5 綠 #0f9d58 → 黑字 5.10 ｜ 白字 3.51   （選黑字，觀感差）
 *   lv4 紅 #e15656 → 黑字 4.83 ｜ 白字 3.71   （只能配黑字）
 *
 * 兩害相權的結果就是「中高飽和卻用黑字」。
 *
 * 裁決的做法是**把底色加深**，讓 lv>=4 一律白字也能穩過 4.5，
 * 而不是放寬規則或照字面「一律白字」（那會讓 lv4 掉到 3.71）。
 *
 * 這支測試把那個承諾釘住：
 *   1. 每一級 × 漲／跌，文字與底色的對比 >= 4.5（WCAG AA）
 *   2. lv>=4 必須白字、lv<=3 必須深字（不得逐格漂移）
 *   3. 色階必須單調（越高等級越深），否則「等級」失去視覺意義
 *   4. 紅漲綠跌
 *
 * 它會直接抽 public/rrg-treemap.js 的實作來跑，不是複製一份色票，
 * 所以任何人改色階都會被立刻擋下。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'public', 'rrg-treemap.js');

let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    fail++;
    console.log(`  FAIL  ${name}`);
    console.log(`        ${e.message}`);
  }
}

/** 從原始碼切出 `function name(...) { ... }` */
function extractFn(src, name) {
  const start = src.indexOf('function ' + name + '(');
  assert.ok(start >= 0, `找不到 function ${name}`);
  const bodyStart = src.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} 大括號未閉合`);
}

/** 取出 `var NAME = ...;` 這一行的右值（支援物件字面值） */
function extractVar(src, name) {
  const m = new RegExp('var\\s+' + name + '\\s*=\\s*([\\s\\S]*?);\\s*(?:/\\*|//|\\r?\\n)').exec(src);
  assert.ok(m, `找不到 var ${name}`);
  return m[1].trim();
}

const src = fs.readFileSync(SRC, 'utf8');

/* ── 把實作用沙箱跑起來 ── */
const constNames = ['LEVEL_FILL', 'UP_BASE', 'DOWN_BASE', 'FLAT_BG', 'NODATA_BG', 'TEXT_DARK', 'TEXT_LIGHT'];
const consts = constNames.map((n) => 'var ' + n + ' = ' + extractVar(src, n) + ';').join('\n');
const code = [
  consts,
  extractFn(src, 'parseCssRgb'),
  extractFn(src, 'relLuminance'),
  extractFn(src, 'levelColor'),
  extractFn(src, 'textColorFor'),
].join('\n');

const state = { levels: 5 };
const api = new Function('state', 'return (function(){' + code
  + '; return { levelColor: levelColor, textColorFor: textColorFor, parseCssRgb: parseCssRgb, relLuminance: relLuminance,'
  + ' TEXT_DARK: TEXT_DARK, TEXT_LIGHT: TEXT_LIGHT, LEVEL_FILL: LEVEL_FILL }; })()')(state);

/* ── 獨立實作的 WCAG 對比（不呼叫被測程式，避免自證）── */
function srgb(c) {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}
function lum(rgb) {
  return 0.2126 * srgb(rgb[0]) + 0.7152 * srgb(rgb[1]) + 0.0722 * srgb(rgb[2]);
}
function ratio(a, b) {
  const la = lum(a);
  const lb = lum(b);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}
function rgbOf(css) {
  const p = api.parseCssRgb(css);
  assert.ok(p, `無法解析顏色：${css}`);
  return p;
}

console.log('=== A 對比度：lv1–lv5 × 漲／跌 全部 >= 4.5 ===');

for (const [nm, sign] of [['漲（紅）', 1], ['跌（綠）', -1]]) {
  for (let lv = 1; lv <= 5; lv++) {
    t(`${nm} lv${lv}：文字對比 >= 4.5`, () => {
      const bg = api.levelColor(lv, sign);
      const fg = api.textColorFor(lv, sign);
      const r = ratio(rgbOf(bg), rgbOf(fg));
      assert.ok(r >= 4.5,
        `${bg} 配 ${fg} 只有 ${r.toFixed(2)}（需 >= 4.5）`);
    });
  }
}

console.log('\n=== B 選色規則：lv>=4 白字、lv<=3 深字 ===');

t('lv4／lv5 一律白字（不得逐格擇優）', () => {
  for (const sign of [1, -1]) {
    assert.strictEqual(api.textColorFor(4, sign), api.TEXT_LIGHT, `lv4 sign=${sign}`);
    assert.strictEqual(api.textColorFor(5, sign), api.TEXT_LIGHT, `lv5 sign=${sign}`);
  }
});

t('lv1–lv3 一律深字（淺底配白字會看不見）', () => {
  for (const sign of [1, -1]) {
    for (let lv = 1; lv <= 3; lv++) {
      assert.strictEqual(api.textColorFor(lv, sign), api.TEXT_DARK, `lv${lv} sign=${sign}`);
    }
  }
});

t('無資料／平盤：深字（兩者都是淺底）', () => {
  assert.strictEqual(api.textColorFor(0, 0), api.TEXT_DARK);
  const r = ratio(rgbOf(api.levelColor(0, 0)), rgbOf(api.TEXT_DARK));
  assert.ok(r >= 4.5, `無資料底色對比 ${r.toFixed(2)}`);
  const rf = ratio(rgbOf(api.levelColor(3, 0)), rgbOf(api.TEXT_DARK));
  assert.ok(rf >= 4.5, `平盤底色對比 ${rf.toFixed(2)}`);
});

console.log('\n=== C 色階單調：等級越高越深 ===');

t('漲／跌各自亮度隨等級遞減', () => {
  for (const sign of [1, -1]) {
    let prev = Infinity;
    for (let lv = 1; lv <= 5; lv++) {
      const L = lum(rgbOf(api.levelColor(lv, sign)));
      assert.ok(L < prev - 0.005,
        `sign=${sign} lv${lv} 亮度 ${L.toFixed(3)} 未比 lv${lv - 1}（${prev.toFixed(3)}）更深`);
      prev = L;
    }
  }
});

console.log('\n=== D 語義：紅漲綠跌 ===');

t('lv5 漲為紅（R 最大）、跌為綠（G 最大）', () => {
  const up = rgbOf(api.levelColor(5, 1));
  const dn = rgbOf(api.levelColor(5, -1));
  assert.ok(up[0] > up[1] && up[0] > up[2], `漲應為紅，實際 rgb(${up})`);
  assert.ok(dn[1] > dn[0] && dn[1] > dn[2], `跌應為綠，實際 rgb(${dn})`);
});

console.log('\n=== E 小方塊標籤：桌機不印孤兒百分比、觸控保留小字 ===');

t('原始碼有分流失控（COARSE_POINTER）', () => {
  assert.ok(src.includes('COARSE_POINTER'), '缺少 COARSE_POINTER 偵測');
  assert.ok(/matchMedia\('\(pointer: coarse\)'\)/.test(src), '未偵測 pointer: coarse');
});

t('不再有「放不下代碼仍印 pct」的無條件分支', () => {
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');
  assert.ok(!/else if \(w0 > 22 && h0 > 12\)/.test(codeOnly),
    '舊的孤兒百分比分支仍在：else if (w0 > 22 && h0 > 12)');
});

console.log(`\n結果：${pass} 通過 / ${fail} 失敗`);
if (fail) process.exit(1);
