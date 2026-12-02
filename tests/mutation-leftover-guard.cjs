#!/usr/bin/env node
'use strict';

/**
 * 變異測試殘留守門員
 * ==================
 * 執行：node tests/mutation-leftover-guard.cjs
 *
 * ── 為什麼需要這一支（這是一個真實發生過的意外）────────────────
 *
 * 變異測試的做法是：暫時把原始碼改壞 → 跑測試確認會紅 → 改回來。
 * 改回來的動作寫在 `finally` 裡，所以正常結束、拋錯都會還原。
 *
 * 但 `finally` 擋不住**行程被殺**。實際發生的是：
 *
 *   1. 我用 600 秒的上限跑 `npm run test:offline`，
 *      跑到 sector-flow-mutation 時被 SIGTERM 砍掉。
 *   2. `if (d < 0) {` 已經被改成 `if (false) {`，而 finally 沒機會執行。
 *   3. 我接著在背景重跑整套。**背景那一輪把改壞的檔案當成「原始檔」**，
 *      於是它盡忠職守地把「壞掉的版本」還原回去——等於把錯誤固化。
 *   4. 症狀是 gate-unit 的 H5 紅了。如果那時我剛好沒看 H5，
 *      或以為是斷言寫錯而去改斷言，這個 bug 就會以「跌破均線不加分」
 *      的形式活進正式環境——它不會拋錯，只會讓選股結果靜默變差。
 *
 * ── 這一支怎麼防 ──────────────────────────────────────────
 *
 * 兩道檢查，都很便宜：
 *
 *   A. **進行中標記**：變異工具在動手前寫下 `tests/.mutation-inflight`，
 *      還原後刪除。若標記存在 → 上一輪是被中斷的，原始碼不可信。
 *      這一項能抓到「殺在 restore 之前」的所有情況，
 *      包括跨檔案、跨行程，不怕忘記。
 *
 *   B. **殘留樣式掃描**：直接掃原始碼裡變異慣用的寫法
 *      （`if (false)`、`if (0)` 之類的短路）。標記只能防有寫標記的工具，
 *      掃描則是保底——就算有人手動改壞又忘了改回來，也會被擋下。
 *
 * B 刻意只掃「幾乎不可能是正常寫法」的樣式。像 `return null;`、
 * `void 0;` 這些在正常程式碼裡也會出現，拿來當特徵會有誤報，
 * 而誤報會讓人習慣性忽略這支測試——那比沒有這支測試更糟。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MARKER = path.join(__dirname, '.mutation-inflight');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}` + (detail ? `  ${detail}` : '')); }
  else { fail++; failures.push(name); console.log(`  ✗ ${name}` + (detail ? `  ${detail}` : '')); }
}

console.log('\n=== A 上一輪變異是否留下標記 ===\n');

if (fs.existsSync(MARKER)) {
  let info = '';
  try { info = fs.readFileSync(MARKER, 'utf8').trim(); } catch {}
  ok('沒有殘留的進行中標記', false, info.slice(0, 200));
  console.log('');
  console.log('  ⚠ 上一次變異測試沒有正常結束（很可能被中斷）。');
  console.log('    原始碼現在可能停在「被改壞」的狀態上。');
  console.log('');
  console.log('    這個情況真的發生過（2026-12-01）：整包被 SIGTERM 砍斷，');
  console.log('    lib/gate.js 停在 `else if (rvol > 5)` → `else if (false)`。');
  console.log('');
  console.log('    步驟一，看改了什麼：  git diff lib/ public/');
  console.log('    步驟二，從 git 取回（**不要**把現在的內容當原始檔寫回去，');
  console.log('            它已經是壞的，寫回去只會固化錯誤）：');
  console.log('              git checkout -- lib/gate.js lib/screener.js \\');
  console.log('                public/app.js public/tracker.js public/index.html \\');
  console.log('                public/styles.css public/sw.js');
  console.log('            只還原確定是變異造成的檔案；若同時有自己的改動，');
  console.log('            先 commit 或 git stash，否則會一起被丟掉。');
  console.log('    步驟三，刪標記並重跑：rm tests/.mutation-inflight');
  console.log('');
  console.log('    只在「確認程式碼已經乾淨」之後才刪標記——');
  console.log('    單獨刪標記會讓下一輪在壞掉的基準上做變異。');
} else {
  ok('沒有殘留的進行中標記', true);
}

console.log('\n=== B 原始碼是否留有變異樣式 ===\n');

/*
 * 只掃這幾種「正常程式碼不會這樣寫」的樣式。
 *
 * `if (false)` / `if (0)` / `while (false)`：變異工具把條件短路掉時
 * 的標準手法。正常程式碼若真的要停用一段邏輯，會直接刪掉或加註解，
 * 不會留一個恆假的分支——留下來的話，程式碼與行為會長期不一致。
 */
const PATTERNS = [
  { re: /\bif\s*\(\s*false\s*\)/, why: '恆假分支（變異未還原？）' },
  { re: /\bif\s*\(\s*0\s*\)\s*\{/, why: '恆假分支（變異未還原？）' },
  { re: /\bwhile\s*\(\s*false\s*\)/, why: '恆假迴圈（變異未還原？）' },
];

/**
 * 掃描前先把「註解裡的字」去掉，否則這個守衛會咬自己的說明文字。
 *
 * 為什麼必須做這件事（實際踩過）：
 *   寫一支解釋「`if (false)` 是變異手法」的腳本時，那段說明本身就會
 *   踩到樣式，於是 pre-commit 對一份完全正確的程式碼轉紅。
 *
 *   誤報比漏報更危險——它會訓練人用 `--no-verify` 跳過 hook，
 *   而一旦跳過成為習慣，這個守衛就等於不存在。
 *
 * 只處理兩種最常見的形態：單行 `//` 與區塊 `/* ... *\/`。
 * 不做完整的 JS 解析（字串裡的 `//` 會誤判），因為：
 *   ① 這是掃描器，不是編譯器；
 *   ② 寧可少擋（漏報由變異測試自己抓），也不要錯擋。
 * 行號保持不變（用空白取代被移除的字元），錯誤訊息才指得對位置。
 */
function stripComments(src) {
  let out = '';
  let i = 0;
  let mode = 'code'; // code | line | block | str | tpl
  let quote = '';

  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];

    if (mode === 'code') {
      if (c === '/' && n === '/') { mode = 'line'; out += '  '; i += 2; continue; }
      if (c === '/' && n === '*') { mode = 'block'; out += '  '; i += 2; continue; }
      if (c === '"' || c === "'") { mode = 'str'; quote = c; out += c; i++; continue; }
      if (c === '`') { mode = 'tpl'; out += c; i++; continue; }
      out += c; i++; continue;
    }

    if (mode === 'line') {
      if (c === '\n') { mode = 'code'; out += '\n'; i++; continue; }
      out += ' '; i++; continue;
    }

    if (mode === 'block') {
      if (c === '*' && n === '/') { mode = 'code'; out += '  '; i += 2; continue; }
      out += c === '\n' ? '\n' : ' '; i++; continue;
    }

    if (mode === 'str' || mode === 'tpl') {
      if (c === '\\') { out += c + (n || ''); i += 2; continue; }
      if ((mode === 'str' && c === quote) || (mode === 'tpl' && c === '`')) { mode = 'code'; out += c; i++; continue; }
      out += c; i++; continue;
    }
  }
  return out;
}

const DIRS = ['lib', 'public', 'scripts'];
const OWN_SKIP = new Set(['mutation-leftover-guard.cjs']);

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|cjs|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

const files = [];
for (const d of DIRS) {
  const p = path.join(ROOT, d);
  if (fs.existsSync(p)) walk(p, files);
}

const hits = [];
for (const f of files) {
  if (OWN_SKIP.has(path.basename(f))) continue;
  const src = fs.readFileSync(f, 'utf8');
  const lines = stripComments(src).split('\n');
  for (let i = 0; i < lines.length; i++) {
    for (const p of PATTERNS) {
      if (p.re.test(lines[i])) {
        hits.push({
          file: path.relative(ROOT, f).replace(/\\/g, '/'),
          line: i + 1,
          /*
           * 報告時印「原始」那一行，不是去註解後的那一行——
           * 去註解後只剩 `if (false) {`，看不出上下文；
           * 原始行才有辨識度（尤其兩者的片段在畫面上很像）。
           */
          text: src.split('\n')[i].trim().slice(0, 90),
          why: p.why,
        });
      }
    }
  }
}

ok('原始碼沒有恆假分支', hits.length === 0, hits.length ? `${hits.length} 處` : `掃了 ${files.length} 個檔案`);
for (const h of hits) {
  console.log(`      ${h.file}:${h.line}  ${h.why}`);
  console.log(`        ${h.text}`);
}

console.log('\n=== C 變異工具必須寫標記 ===\n');

/*
 * 標記機制只有在工具真的會寫的時候才有意義。
 * 這裡檢查每個變異檔案都提到 MARKER，避免有人重寫工具時漏掉，
 * 讓 A 段變成一個永遠通過的空殼。
 */
for (const mf of [
  'sector-flow-mutation.cjs',
  'pool-rules-mutation.cjs',
  /* 這支改的是 public/app.js 與 public/tracker.js（前端主檔）。
     一旦被固化成壞版本，症狀是「按鈕在某些情況點不動」——
     極難回報，也極難聯想到突變測試。 */
  'research-entry-mutation.cjs',
]) {
  const p = path.join(__dirname, mf);
  if (!fs.existsSync(p)) {
    ok(`${mf} 存在`, false);
    continue;
  }
  const src = fs.readFileSync(p, 'utf8');
  ok(`${mf} 會寫／刪進行中標記`,
    src.includes('mutation-inflight') && src.includes('unlink'),
    src.includes('mutation-inflight') ? '' : '找不到 mutation-inflight');
}

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
