#!/usr/bin/env node
'use strict';

/**
 * 首頁「四大股指共振」分數取值 — 單元測試（B1 / vHmObj）
 * ====================================================
 * 執行：node tests/home-conf-score-unit.cjs
 *
 * ── 這一支在防什麼 ────────────────────────────────────────
 *
 * 首頁市場分頁曾顯示 `[object Object]/11`。
 *
 * 根因不在格式化，而在取值：`/api/index-confluence` 的
 * `scores[k]` 是**物件**（`{score, maxScore, items…}`），舊版
 * `renderMarket` 把整個物件存進 `row.score`，畫面再 `score + '/11'`
 * —— 物件加字串就是 `[object Object]/11`。
 *
 * 第二個錯誤是分母：一律寫死 11，但 VIX 的 `maxScore` 是 8。
 * 2 分在 `/11` 下看起來比 `/8` 差一截，而使用者無從發現。
 *
 * 所以測試的重點是 `readScore()`：
 *   · 物件 → `{score, max}`，max 讀 maxScore（缺省 11）
 *   · 數字 → `{score, max: 11}`（舊快取或未來扁平化格式）
 *   · null／缺欄／非數值／NaN → null（畫面「—」，不是 0）
 *
 * 為什麼「缺資料顯示 0」是錯的：共振 0 分會被讀成「極弱」，
 * 那是一個**結論**，不是「沒有資料」。缺資料要顯示「—」。
 *
 * ── 為什麼用「抽函式出來跑」而不是 require ────────────────
 * public/home.js 是瀏覽器腳本，載入即操作 DOM，Node 直接 require
 * 會炸在 `document` 上。這裡只抽出純函式 `readScore` 求值，
 * 既不啟動 DOM，也測到真正的實作而不是複製品。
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

const src = fs.readFileSync(SRC, 'utf8');

/* 註解裡會提到函式名（本檔的說明就是），先剝註解再定位，
   否則 indexOf 可能命中說明文字而不是實作。 */
const stripped = src
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

/** 從原始碼切出 `function name(...) { ... }`（含大括號配對） */
function extractFn(text, name) {
  const start = text.indexOf('function ' + name + '(');
  assert.ok(start >= 0, `找不到 function ${name}`);
  const bodyStart = text.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} 大括號未閉合`);
}

const api = new Function('return (function(){'
  + extractFn(stripped, 'readScore')
  + '; return { readScore: readScore }; })()')();

console.log('=== A readScore：三態輸入 ===');

t('物件格式（現行 API）取 .score，分母讀 maxScore', () => {
  assert.deepStrictEqual(api.readScore({ score: 7, maxScore: 11, items: [] }), { score: 7, max: 11 });
});

t('VIX 的 maxScore 是 8，不是寫死的 11', () => {
  assert.deepStrictEqual(api.readScore({ score: 2, maxScore: 8 }), { score: 2, max: 8 });
});

t('物件缺 maxScore → 分母回退 11', () => {
  assert.deepStrictEqual(api.readScore({ score: 5 }), { score: 5, max: 11 });
});

t('maxScore 非數值 → 分母回退 11', () => {
  assert.deepStrictEqual(api.readScore({ score: 5, maxScore: '8' }), { score: 5, max: 11 });
});

t('純數字（舊快取／扁平化）→ max 11', () => {
  assert.deepStrictEqual(api.readScore(9), { score: 9, max: 11 });
});

t('0 分是有效分數（不是缺資料）', () => {
  assert.deepStrictEqual(api.readScore({ score: 0, maxScore: 8 }), { score: 0, max: 8 });
  assert.deepStrictEqual(api.readScore(0), { score: 0, max: 11 });
});

t('null / undefined → null', () => {
  assert.strictEqual(api.readScore(null), null);
  assert.strictEqual(api.readScore(undefined), null);
});

t('物件內 score 非數值 → null（不能字串化上畫面）', () => {
  assert.strictEqual(api.readScore({ score: '7' }), null);
  assert.strictEqual(api.readScore({}), null);
});

t('NaN / Infinity → null（不讓 NaN/11 這種假數字上畫面）', () => {
  assert.strictEqual(api.readScore(NaN), null);
  assert.strictEqual(api.readScore(Infinity), null);
  assert.strictEqual(api.readScore({ score: NaN }), null);
});

t('物件必定不會被字串化（回歸守門）', () => {
  const r = api.readScore({ score: 7, maxScore: 11 });
  const shown = r.score + '/' + r.max;
  assert.strictEqual(shown, '7/11');
  assert.ok(shown.indexOf('object') < 0, `不得出現 [object Object]，實際：${shown}`);
});

console.log('\n=== B 原始碼契約（防止有人改回去）===');

t('renderMarket 以 readScore 取值，不再直接存 scores[k] 整個物件', () => {
  assert.ok(/score:\s*readScore\(conf\.scores && conf\.scores\[k\]\)/.test(stripped),
    'renderMarket 未使用 readScore(...) 取值');
  assert.ok(!/score:\s*\(conf\.scores && conf\.scores\[k\] != null\)/.test(stripped),
    '舊的「整個物件存進 score」寫法仍在');
});

t('confRow 不再對 score 直接串接 /11', () => {
  assert.ok(!/a\.score\s*\+\s*'\/11'/.test(stripped), "仍有 a.score + '/11' 的硬串接");
  assert.ok(/sc\.score\s*\+\s*'\/'\s*\+\s*sc\.max/.test(stripped), 'confRow 未改用 sc.score + "/" + sc.max');
});

console.log(`\n結果：${pass} 通過 / ${fail} 失敗`);
if (fail) process.exit(1);
