#!/usr/bin/env node
'use strict';

/**
 * 首頁「市場」分頁共振表：現價／漲跌取值 — 單元測試（R3-D）
 * ============================================================
 * 執行：`node tests/home-conf-price-unit.cjs`
 *
 * ── 這一支在防什麼 ────────────────────────────────────────
 *
 * 首頁市場分頁的共振表，`.hm-conf-px`（現價）與 `.hm-conf-chg`（漲跌）
 * 從上線起**恆為「—」**。
 *
 * 根因是取值：舊版讀 `a.effective.price` / `a.effective.changePct`，
 * 但 `/api/index-confluence` 的 `effective` 是**取整設定**
 * （`{step, minGap, requestedStep…}`），裡面永遠不會有價格。
 * 錯得很安靜——畫面只有「—」，看起來像資料還沒到，等多久都不會好。
 *
 * ── 三態原則 ──────────────────────────────────────────────
 *   · 有值          → 回數值
 *   · 缺值／非數值  → 回 **null**（顯示端印「—」）
 *   · 0 與 0%       → **是有效值**（平盤是一個結論，不是缺資料）
 * 把 null 退化成 0 會讓「沒有資料」變成「今天沒漲沒跌」，那是一個
 * 憑空的市場結論。
 *
 * ── 為什麼用「抽函式出來跑」而不是 require ────────────────
 * `public/home.js` 是瀏覽器腳本，載入即操作 DOM，Node 直接 require
 * 會炸在 `document` 上。這裡只抽出 `confPriceOf` 求值 —— 它本身不碰
 * DOM，測到的是真函式而不是複製品。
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

/* 註解裡會出現函式名（本檔的說明就是），先剝註解再定位 */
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
  + extractFn(stripped, 'confPriceOf')
  + '; return { confPriceOf: confPriceOf }; })()')();

console.log('=== A confPriceOf：三態輸入 ===');

t('有現價與漲跌 → 原樣回傳', () => {
  const r = api.confPriceOf({
    effective: { step: 100, minGap: 15 },
    classic: { close: 7305 },
    changePct: -1.49,
  });
  assert.deepStrictEqual(r, { close: 7305, changePct: -1.49 });
});

t('只有 classic 沒有 changePct → 漲跌為 null（不是 0%）', () => {
  const r = api.confPriceOf({ classic: { close: 7305 } });
  assert.strictEqual(r.close, 7305);
  assert.strictEqual(r.changePct, null);
});

t('完全沒有 classic（取數失敗）→ 現價 null', () => {
  assert.deepStrictEqual(api.confPriceOf({ classic: { ok: false, note: '取數失敗' } }),
    { close: null, changePct: null });
});

t('缺 assets 物件／null → 全部 null（不得拋錯）', () => {
  assert.deepStrictEqual(api.confPriceOf(null), { close: null, changePct: null });
  assert.deepStrictEqual(api.confPriceOf(undefined), { close: null, changePct: null });
  assert.deepStrictEqual(api.confPriceOf({}), { close: null, changePct: null });
});

t('0 是有效值（現價 0 與 平盤 0% 都不得變成 null）', () => {
  assert.deepStrictEqual(api.confPriceOf({ classic: { close: 0 }, changePct: 0 }),
    { close: 0, changePct: 0 });
});

t('非數值（字串、NaN、Infinity）→ null', () => {
  assert.strictEqual(api.confPriceOf({ classic: { close: '7305' } }).close, null);
  assert.strictEqual(api.confPriceOf({ classic: { close: NaN } }).close, null);
  assert.strictEqual(api.confPriceOf({ classic: { close: Infinity } }).close, null);
  assert.strictEqual(api.confPriceOf({ classic: { close: 1 }, changePct: '1.2' }).changePct, null);
});

t('舊欄位 effective.price 不再被當成價格（回歸守門）', () => {
  const r = api.confPriceOf({ effective: { price: 7305, changePct: -1.49 } });
  assert.deepStrictEqual(r, { close: null, changePct: null },
    '仍然從 effective 取價 —— 那永遠是 undefined');
});

console.log('\n=== B 原始碼契約（防止改回去） ===');

t('confRow 透過 confPriceOf 取值', () => {
  assert.ok(/confPriceOf\(a\)/.test(stripped), 'confRow 未使用 confPriceOf(a)');
});

t('confRow 不再讀 effective 的價格欄位', () => {
  assert.ok(!/a\.effective\.price/.test(stripped), '仍有 a.effective.price');
  assert.ok(!/ef\.price/.test(stripped), '仍有 ef.price');
  assert.ok(!/ef\.changePct/.test(stripped), '仍有 ef.changePct');
});

t('缺值顯示「—」而不是 0', () => {
  assert.ok(/px\.close == null \? '—'/.test(stripped), '現價缺值未顯示「—」');
  assert.ok(/px\.changePct == null \? '—'/.test(stripped), '漲跌缺值未顯示「—」');
});

/* ── 這一組是在補上一次的教訓 ─────────────────────────────
   confPriceOf 寫對、單測全綠，畫面卻還是整片「—」：因為
   renderMarket 把 assets 投影成新物件時，根本沒把 classic /
   changePct 帶下來。純函式測得再好，也測不到「呼叫端沒傳參數」。
   所以要釘的是**投影本身**，不是被呼叫的函式。 */
t('renderMarket 的列投影有把 classic 帶下來', () => {
  const m = stripped.match(/var rows = Object\.keys\(conf\.assets\)[\s\S]{0,700}?\}\);/);
  assert.ok(m, '找不到 renderMarket 的 rows 投影');
  assert.ok(/classic:\s*a\.classic/.test(m[0]), 'rows 投影漏了 classic: a.classic（現價會永遠是「—」）');
  assert.ok(/changePct:\s*a\.changePct/.test(m[0]), 'rows 投影漏了 changePct: a.changePct（漲跌會永遠是「—」）');
});

t('投影後的列物件能把真值送到 confRow', () => {
  /* 端到端：把 renderMarket 的投影片段真的跑一次，餵一份長得像
     /api/index-confluence 的資產，再過 confPriceOf。
     兩段各自為政時（函式對、呼叫端漏參數）只有這條會紅。 */
  const projStart = stripped.indexOf('var rows = Object.keys(conf.assets)');
  assert.ok(projStart >= 0, '找不到 rows 投影');
  const projEnd = stripped.indexOf('});', stripped.indexOf('isFallback', projStart)) + 3;
  const projSrc = stripped.slice(projStart, projEnd);

  const makeRows = new Function(
    'var conf = arguments[0]; var readScore = function (s) { return s || null; };'
    + projSrc + 'return rows;');

  const rows = makeRows({
    ok: true,
    assets: { ES: { key: 'ES', classic: { ok: true, close: 7305 }, changePct: -1.49, effective: { step: 100 } } },
    scores: { ES: { score: 2, maxScore: 8 } },
  });
  assert.strictEqual(rows.length, 1, '投影後列數不對');

  const px = api.confPriceOf(rows[0]);
  assert.strictEqual(px.close, 7305, '現價沒有送到終點（投影漏了 classic）');
  assert.strictEqual(px.changePct, -1.49, '漲跌沒有送到終點（投影漏了 changePct）');
});

console.log(`\n結果：${pass} 通過 / ${fail} 失敗`);
if (fail) process.exit(1);
