#!/usr/bin/env node
/* ===================================================
   上線前端程式碼語法守門（R2 / B4）

   ── 為什麼要有這支 ────────────────────────────────────
   v1.0.68 上線時，public/sw.js 其實是壞的：有人在區塊註解的
   結束符之後又追加了一段版本記錄，整支檔案因此
   SyntaxError: Unexpected token '*'。

   後果比一般 JS 錯誤嚴重得多，而且完全靜默：
   Service Worker 解析失敗 → 瀏覽器不會安裝 / 更新它 →
   舊壳（v1.0.67）繼續供應快取資產。也就是說 v1.0.68 的盈虧比
   修正對「有快取的使用者」從頭到尾沒有生效，而畫面上一切正常，
   沒有任何錯誤訊息，使用者也不會回報。

   為什麼既有的閘門沒抓到：
     · 閘門 2（verify-blocks）只數文件標題區塊，不碰 JS。
     · 閘門 7（verify-render-live）驗的是 HTTP 200、內容比對與
       主要端點，不會去 parse 一支「有回 200 就算過」的 sw.js。
     · 單元測試全在 Node 裡跑 lib/，前端腳本沒有任何一支被 parse。

   所以補這支：把 public/ 與 lib/ 底下所有會上線的 .js 逐一用
   vm.Script 編譯（只編譯、不執行，不會碰到 DOM 或網路）。

   ── 額外守的兩件事 ────────────────────────────────────
   ① sw.js 的 VERSION 必須是單一 `const VERSION = '...'`，
      且 SHELL_ASSETS 內每個路徑都要真的存在（漏檔會造成離線開頁
      全部 fetch 失敗，同樣是靜默故障）。
   ② 版本記錄必須留在區塊註解內（本次 P0 就是記錄跑到註解外）。
   =================================================== */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log('  \u2713 ' + name); }
  else { fail += 1; console.log('  \u2717 ' + name + (detail ? '  \u2192 ' + detail : '')); }
}

function listJs(dir) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs)
    .filter((f) => f.endsWith('.js'))
    .sort()
    .map((f) => path.join(dir, f));
}

const files = listJs('public').concat(listJs('lib'));

console.log(`\n[1] 編譯所有上線 JS（共 ${files.length} 支，只編譯不執行）`);
{
  const broken = [];
  files.forEach((rel) => {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    try {
      /* vm.Script 只做 parse + compile，不會執行頂層程式碼，
         所以不需要 DOM / 網路 / 環境變數。 */
      // eslint-disable-next-line no-new
      new vm.Script(src, { filename: rel });
    } catch (e) {
      broken.push(`${rel}: ${e.message}`);
    }
  });
  ok('public/ 與 lib/ 全部 JS 語法正確', broken.length === 0, broken.slice(0, 5).join('\n      '));
  ok('至少掃到 20 支檔案（避免 glob 失效造成空掃描誤判為通過）', files.length >= 20,
    `實際 ${files.length} 支`);
}

console.log('\n[2] sw.js 版本常數');
{
  const swPath = path.join(ROOT, 'public', 'sw.js');
  const sw = fs.readFileSync(swPath, 'utf8');
  const m = sw.match(/^const VERSION = '([^']+)';$/m);
  ok('VERSION 是單行 const 字面值', !!m, m ? m[1] : '找不到');
  if (m) {
    ok('VERSION 格式為 vX.Y.Z', /^v\d+\.\d+\.\d+$/.test(m[1]), m[1]);
    /* 版本記錄必須寫在註解裡：這是本次 P0 的成因，故直接鎖住
       「VERSION 之前不得出現未被註解包住的內容」。 */
    const beforeVersion = sw.slice(0, sw.indexOf(m[0]));
    const open = (beforeVersion.match(/\/\*/g) || []).length;
    const close = (beforeVersion.match(/\*\//g) || []).length;
    ok('VERSION 之前的區塊註解成對（版本記錄沒有跑到註解外）', open === close,
      `/* ${open} 個、*/ ${close} 個`);
  }
}

console.log('\n[3] SHELL_ASSETS 的檔案都真的存在');
{
  const sw = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
  const block = sw.match(/const SHELL_ASSETS = \[([\s\S]*?)\];/);
  ok('找到 SHELL_ASSETS 陣列', !!block);
  if (block) {
    const entries = [...block[1].matchAll(/'([^']+)'/g)]
      .map((x) => x[1])
      .filter((p) => p !== '/');
    const missing = entries.filter((p) => {
      /* 兩種來源：靜態資產在 public/ 下；/lib/*.js 走 server.js 的
         瀏覽器白名單，直接從專案根目錄的 lib/ 供應（見 server.js
         「允許由瀏覽器直接載入的 lib/ 檔案」註解）。兩邊都要找。 */
      const rel = p.replace(/^\//, '');
      return !fs.existsSync(path.join(ROOT, 'public', rel))
        && !fs.existsSync(path.join(ROOT, rel));
    });
    ok('所有預快取資產都存在（public/ 或根目錄 lib/）', missing.length === 0, missing.join('、'));
    ok('清單非空', entries.length > 10, `${entries.length} 筆`);
  }
}

console.log(`\n結果：${pass} passed / ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
