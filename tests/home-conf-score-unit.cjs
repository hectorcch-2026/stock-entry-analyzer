#!/usr/bin/env node
'use strict';

/**
 * 首頁「指數共振」分數格式 — 單元測試
 * =====================================
 * 執行：node tests/home-conf-score-unit.cjs
 *
 * ── 這一支在防什麼 ────────────────────────────────────────
 *
 * 線上首頁市場分頁曾顯示 `[object Object]/11`。
 *
 * 根因不在格式化，而在取值：`/api/index-confluence` 的
 * `scores[k]` 是**物件**（`{score, …}`），舊版 `renderMarket`
 * 直接把整個物件存進 `row.score`，畫面再做 `a.score + '/11'`
 * —— 物件與字串相加就是 `[object Object]/11`。
 *
 * 所以測試的重點是 `scoreOf()`：
 *   · 物件 → 取 `.score`
 *   · 數字 → 原樣（舊快取或未來扁平化格式）
 *   · null／缺欄／非數值 → null（畫面「—」，不是 0）
 *
 * 為什麼「缺資料顯示 0」是錯的：共振 0 分會被讀成「極弱」，
 * 那是一個**結論**，不是「沒有資料」。缺資料要顯示「—」。
 *
 * ── 為什麼用「抽函式出來跑」而不是 require ────────────────
 * public/home.js 是瀏覽器腳本，載入即操作 DOM，Node 直接 require
 * 會炸在 `document` 上。這裡只抽出兩個純函式（scoreOf / fmtScore11）
 * 求值，既不啟動 DOM，也測到真正的實作而不是複製品。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'public', 'home.js');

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

/** 從原始碼切出 `function name(...) { ... }`（含大括號配對） */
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

const src = fs.readFileSync(SRC, 'utf8');
const code = extractFn(src, 'scoreOf') + '\n' + extractFn(src, 'fmtScore11');
const api = new Function('return (function(){' + code + '; return { scoreOf: scoreOf, fmtScore11: fmtScore11 }; })()')();

console.log('=== A scoreOf：三態輸入 ===');

t('物件格式（現行 API）取 .score', () => {
  assert.strictEqual(api.scoreOf({ sh: { score: 7, label: '強' } }, 'sh'), 7);
});

t('數字格式（舊快取／扁平化）原樣回傳', () => {
  assert.strictEqual(api.scoreOf({ sh: 9 }, 'sh'), 9);
});

t('缺鍵 → null（不是 0）', () => {
  assert.strictEqual(api.scoreOf({ sh: { score: 7 } }, 'sz'), null);
});

t('scores 整體為 null → null', () => {
  assert.strictEqual(api.scoreOf(null, 'sh'), null);
  assert.strictEqual(api.scoreOf(undefined, 'sh'), null);
});

t('物件內 score 非數值 → null', () => {
  assert.strictEqual(api.scoreOf({ sh: { score: '7' } }, 'sh'), null);
  assert.strictEqual(api.scoreOf({ sh: {} }, 'sh'), null);
});

t('NaN / Infinity → null（不能讓 NaN/11 上畫面）', () => {
  assert.strictEqual(api.scoreOf({ sh: NaN }, 'sh'), null);
  assert.strictEqual(api.scoreOf({ sh: Infinity }, 'sh'), null);
});

console.log('\n=== B fmtScore11：輸出格式 ===');

t('數值 → N/11', () => {
  assert.strictEqual(api.fmtScore11(7), '7/11');
  assert.strictEqual(api.fmtScore11(0), '0/11');
  assert.strictEqual(api.fmtScore11(11), '11/11');
});

t('null → —（缺資料不顯示 0 分）', () => {
  assert.strictEqual(api.fmtScore11(null), '—');
  assert.strictEqual(api.fmtScore11(undefined), '—');
});

t('物件絕不會被字串化（回歸守門）', () => {
  const out = api.fmtScore11({ score: 7 });
  assert.strictEqual(out, '—');
  assert.ok(out.indexOf('object') < 0, `不得出現 [object Object]，實際：${out}`);
});

console.log('\n=== C 原始碼契約 ===');

/* 註解裡會引用舊寫法當說明（例如「舊版是 a.score + '/11'」），
   所以契約檢查必須先剝掉註解，否則會把說明文字當成違規。 */
const codeOnly = src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

t('renderMarket 用 scoreOf 取值，不再直接存 scores[k]', () => {
  assert.ok(/score:\s*scoreOf\(conf\.scores,\s*k\)/.test(src),
    'renderMarket 未使用 scoreOf(conf.scores, k)');
  assert.ok(!/score:\s*\(conf\.scores && conf\.scores\[k\] != null\)\s*\?\s*conf\.scores\[k\]/.test(src),
    '舊的「整個物件存進 score」寫法仍在');
});

t('confRow 不再直接對 score 做字串相加', () => {
  assert.ok(!/a\.score\s*\+\s*'\/11'/.test(codeOnly),
    "仍有 a.score + '/11' 的直接串接");
  assert.ok(/fmtScore11\(a\.score\)/.test(codeOnly), 'confRow 未改用 fmtScore11');
});

console.log(`\n結果：${pass} 通過 / ${fail} 失敗`);
if (fail) process.exit(1);
