'use strict';

/**
 * 四層漏斗整合 Phase 2（WB-20261209-02）契約單測 —— 純 Node、不開瀏覽器。
 * ==========================================================================
 *
 * ── 為什麼這些規則需要一支「讀原始碼」的測試 ────────────────────────
 * Phase 2 改的全部是「路由與共用層」——它們的失敗模式是**靜默**的：
 *   · 預設路由改錯 → 使用者開站看到空白頁，但 console 完全乾淨
 *   · 導覽多一顆    → 1440 上只是尾巴被裁掉，沒有紅字
 *   · digest 條件寫反 → 每頁都多一塊摘要，看起來「只是有點長」
 * 這些都不是 E2E 抓不到（E2E 抓得到，但要開瀏覽器、跑幾十秒），
 * 而是「改動的當下就該有紅燈」。所以把規格逐條釘成靜態斷言：
 * 改壞了立刻知道，不必等整套 E2E。
 *
 * ── 為什麼不斷言「原文長什麼樣」 ─────────────────────────────────
 * 直接比對程式碼字串會讓測試變成「版本快照」，任何重排都會誤報。
 * 這裡只斷言**語意要件**：某段程式碼是否出現在對應的函式區塊內、
 * 某個屬性是否存在、某個輸出是否還留著舊格式。
 *
 * 執行：node tests/funnel-p2-nav-unit.cjs
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const html = read('public/index.html');
const common = read('public/common.js');
const digest = read('public/digest.js');
const css = read('public/styles.css');
const sw = read('public/sw.js');
const pulse = read('public/pulse.js');

let pass = 0;
const fails = [];
function t(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { fails.push({ name, msg: e.message }); console.log('  FAIL  ' + name + '\n        ' + e.message); }
}
function section(s) { console.log('\n' + s); }

/* ==========================================================================
   A. 預設路由 = #/home
   ========================================================================== */

section('A 預設路由（空 hash → 市場總覽）');

t('A1 parseHash 空 hash 回 home', () => {
  /* 抓 parseHash 函式本體，避免誤命中 dispatch 或其他地方的 home 字樣。 */
  const start = common.indexOf('function parseHash()');
  const end = common.indexOf('SA.currentRoute = parseHash', start);
  assert.ok(start > -1 && end > start, '找不到 parseHash 函式本體');
  const body = common.slice(start, end);
  assert.ok(/if\s*\(!h\)\s*return\s*\{\s*name:\s*'home'/.test(body),
    "空 hash 未回傳 { name: 'home' }（使用者開站會落到錯誤的頁面）");
});

t('A2 未知路由回 home，不是 predict', () => {
  const start = common.indexOf('function parseHash()');
  const end = common.indexOf('SA.currentRoute = parseHash', start);
  const body = common.slice(start, end);
  const tail = body.slice(body.lastIndexOf('if (head === \'stock\')'));
  assert.ok(/return\s*\{\s*name:\s*'home'/.test(tail),
    '未知路由的 fallback 不是 home（會停在一個沒有容器的路由上）');
  assert.ok(!/return\s*\{\s*name:\s*'predict'/.test(tail),
    'parseHash 仍把未知路由 fallback 到 predict（P2 之後 predict 不該再是預設）');
});

t('A3 主頁容器與 view 映射都在', () => {
  assert.ok(/id="viewHome"/.test(html), 'index.html 缺 #viewHome');
  const m = common.indexOf('var view = r.name');
  const n = common.indexOf('showView(view)', m);
  const viewExpr = common.slice(m, n);
  assert.ok(/r\.name === 'home'/.test(viewExpr), 'dispatch 的 view 映射沒有處理 home');
});

/* ==========================================================================
   B. 頂欄 = 4 個主入口
   ========================================================================== */

section('B 頂欄收斂為 4 個主入口');

t('B1 #mainNav 恰好 4 個 nav-item，且沒有 nav-detail', () => {
  const navStart = html.indexOf('id="mainNav"');
  assert.ok(navStart > -1, '找不到 #mainNav');
  const navEnd = html.indexOf('</nav>', navStart);
  const nav = html.slice(navStart, navEnd);
  const items = nav.match(/class="nav-item[^"]*"/g) || [];
  assert.strictEqual(items.length, 4, `#mainNav 應有 4 個 nav-item，實際 ${items.length}`);
  assert.ok(!/nav-detail/.test(nav), '#mainNav 仍有動態 nav-detail（會在個股頁改變寬度並造成裁切）');
  assert.ok(!/data-route="detail"/.test(nav), '#mainNav 仍有 detail 入口（個股頁改由看盤工作台高亮）');
});

t('B2 4 個入口的 data-route 與順序固定', () => {
  const navStart = html.indexOf('id="mainNav"');
  const nav = html.slice(navStart, html.indexOf('</nav>', navStart));
  const routes = [...nav.matchAll(/data-route="(\w+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(routes, ['home', 'macro', 'screen', 'predict'],
    `主入口應為 home/macro/screen/predict，實際 ${routes.join('/')}`);
});

t('B3 每個入口都指向真實存在的頁面容器', () => {
  const EXPECT = { home: 'viewHome', macro: 'viewMacro', screen: 'viewScreen', predict: 'viewChart' };
  for (const [route, box] of Object.entries(EXPECT)) {
    assert.ok(new RegExp('id="' + box + '"').test(html),
      `導航 ${route} 的容器 #${box} 不存在（點了會空白）`);
    assert.ok(common.includes("getElementById('" + box + "')"),
      `#${box} 不在 showView 中（切換時不會顯示）`);
  }
});

t('B4 NAV_GROUP 讓子頁沿用母入口高亮', () => {
  assert.ok(/NAV_GROUP/.test(common), '缺少 NAV_GROUP 群組映射');
  const pairs = [
    ['rrg', 'macro'], ['tracker', 'screen'], ['vcp', 'screen'], ['detail', 'predict'],
  ];
  for (const [child, parent] of pairs) {
    assert.ok(new RegExp(child + ":\\s*'" + parent + "'").test(common),
      `NAV_GROUP 未把 ${child} 歸到 ${parent}（該頁會四顆全滅、使用者不知自己在哪）`);
  }
  assert.ok(/setActiveNav[\s\S]{0,400}NAV_GROUP\[name\]/.test(common),
    'setActiveNav 沒有使用 NAV_GROUP（等於白寫了一份映射）');
});

t('B5 被移出頂欄的頁面仍有可達入口', () => {
  /* 收斂不等於刪功能。這幾條就是「收斂但沒弄丟」的契約。 */
  assert.ok(/href="#\/rrg"/.test(html), '版塊輪動沒有任何連結入口');
  /*
   * Q4（v1.0.84）之後，推介追蹤不再是頂欄連結，而是 `#/screen` 的第三個標籤
   * （`[data-sctab="tracker"]`）。這條契約要守的是「收斂但沒弄丟」，
   * 不是「必須維持舊的 href 形狀」——所以兩種入口都算通過。
   * 這不是放寬：若標籤與連結同時消失，這條仍會紅。
   */
  assert.ok(/href="#\/tracker"/.test(html) || /data-sctab="tracker"/.test(html),
    '推介追蹤沒有任何入口（Q4 之後應為 #/screen 的「推介追蹤」標籤）');
  assert.ok(/id="railLeft"[\s\S]{0,3000}href="#\/watch"/.test(html),
    '觀察清單抽屜裡沒有「管理觀察清單 →」連結');
  assert.ok(/if \(head === 'watch'\)/.test(common), 'common.js 不再註冊 watch 路由');
  assert.ok(/id="viewWatch"/.test(html), '#viewWatch 容器被刪了（管理頁功能會整個消失）');
});

/* ==========================================================================
   C. #daily-digest 只在主頁顯示
   ========================================================================== */

section('C 共用層減法：摘要只在主頁');

t('C1 syncRouteVisibility 在「非主頁」時收起', () => {
  const start = digest.indexOf('function syncRouteVisibility()');
  assert.ok(start > -1, '找不到 syncRouteVisibility');
  const body = digest.slice(start, digest.indexOf('/* ====================', start));
  assert.ok(/if\s*\(!isHomeRoute\(\)\)\s*\{[\s\S]{0,120}box\.hidden\s*=\s*true/.test(body),
    '非主頁時沒有把 #daily-digest 收起（會重複佔位、把該頁主角推下去）');
  /* 舊版是「isHomeRoute() 就藏起來」，若那個形狀還在，代表條件沒真的反轉。 */
  assert.ok(!/if\s*\(isHomeRoute\(\)\)\s*\{[\s\S]{0,80}box\.hidden\s*=\s*true/.test(body),
    '仍是舊條件（主頁藏、其他頁顯示），P2 的顯示規則沒有生效');
});

t('C2 render 後的 hidden 也依主頁判斷', () => {
  assert.ok(/box\.hidden\s*=\s*!isHomeRoute\(\)/.test(digest),
    'render() 沒有同步套用「只在主頁顯示」（首次載入會閃一下再收）');
});

t('C3 .cf-wrap 首子節點契約未被破壞', () => {
  /* .cf-wrap 不是靜態 HTML，是 digest.js 用字串組出來的（render() 的
     html 陣列第一段）。所以契約要驗兩件事：
     ① 它仍被產生（不是被誰刪掉了）
     ② 它仍被**最先** push 進 html 陣列（是首子節點的前提）
     若哪天有人把它移到陣列中間或包一層 wrapper，這裡會先紅，
     不必等 verify-live-confluence 那類瀏覽器測試跑幾十秒才發現。 */
  assert.ok(/cf-wrap/.test(digest), 'digest.js 不再產生 .cf-wrap（五格共振區塊消失了）');
  assert.ok(/firstElementChild/.test(digest),
    'digest.js 不再提 firstElementChild —— 首子節點契約的說明被刪，容易被後續改動破壞');

  const start = digest.indexOf('function render(');
  assert.ok(start > -1, '找不到 render()');
  const body = digest.slice(start, start + 6000);
  const idxCf = body.indexOf('cf-wrap');
  assert.ok(idxCf > -1, 'render() 內沒有產生 .cf-wrap');
  /* 在第一個 push 出現之前就要有 .cf-wrap，代表它是陣列的第一段。 */
  const firstPush = body.indexOf('html.push(');
  assert.ok(firstPush > -1, 'render() 找不到 html.push');
  const between = body.slice(firstPush, idxCf);
  assert.ok(!/<\/div>/.test(between) || idxCf < firstPush + 400,
    '.cf-wrap 可能已被移到 html 陣列較後面的位置（不再是首子節點）');
});

/* ==========================================================================
   D. 個股路由單一化
   ========================================================================== */

section('D #/stock/ → #/detail/ 正規化');

t('D1 parseHash 標記 fromStock', () => {
  assert.ok(/fromStock:\s*true/.test(common), "parseHash 沒有帶 fromStock 旗標（dispatch 無從得知要轉址）");
});

t('D2 redirectStock 用 location.replace（不留歷史紀錄）', () => {
  const start = common.indexOf('function redirectStock');
  assert.ok(start > -1, '找不到 redirectStock');
  const body = common.slice(start, start + 900);
  assert.ok(/location\.replace/.test(body),
    'redirectStock 沒有用 location.replace（會多一筆歷史，按上一頁會彈回來）');
  assert.ok(/'#\/detail\/'/.test(body), 'redirectStock 的目標不是 #/detail/');
});

t('D3 dispatch 真的呼叫了 redirectStock', () => {
  const start = common.indexOf('function dispatch()');
  const body = common.slice(start, start + 2500);
  assert.ok(/if\s*\(r\.fromStock\s*&&\s*redirectStock\(r\.symbol\)\)\s*return/.test(body),
    'dispatch 沒有在轉址後 return（同一輪會繼續派發，造成兩個 handler 搶 DOM）');
});

t('D4 站內不再輸出 #/stock/ 連結', () => {
  const files = ['public/home.js', 'public/pulse.js', 'public/vcp.js', 'public/cockpit.js'];
  for (const f of files) {
    const lines = read(f).split('\n').filter((ln) => !/indexOf|startsWith/.test(ln));
    const bad = lines.filter((ln) => /href="#\/stock\//.test(ln) || /['"]#\/stock\/['"]/.test(ln));
    assert.strictEqual(bad.length, 0,
      `${f} 仍輸出舊格式 #/stock/：${bad[0] ? bad[0].trim().slice(0, 80) : ''}`);
  }
});

/* ==========================================================================
   E. 手機版：★ 自選抽屜 + 脈動列
   ========================================================================== */

section('E 手機版抽屜與脈動列');

t('E1 #railToggle 在頂欄，不在左下角', () => {
  const topbar = html.slice(html.indexOf('class="topbar"'), html.indexOf('</header>'));
  assert.ok(/id="railToggle"/.test(topbar),
    '#railToggle 不在 .topbar 內（就會回到會遮住表單的左上/左下懸浮位置）');
  assert.ok(/topbar-rail-btn/.test(topbar), '#railToggle 沒有套用新的頂欄樣式');
  /* 舊的固定定位樣式必須消失，否則即使搬進 DOM 仍會被 position:fixed 拉走。 */
  assert.ok(!/\.rail-toggle\s*\{[\s\S]{0,200}position:\s*fixed/.test(css),
    'CSS 仍有 .rail-toggle { position: fixed }（按鈕會被拉回懸浮位置）');
});

t('E2 抽屜有 ✕ 關閉鈕且綁了事件', () => {
  assert.ok(/id="railClose"/.test(html), '#railLeft 缺少 ✕ 關閉鈕');
  assert.ok(/aria-label="關閉觀察清單"/.test(html), '✕ 按鈕缺少 aria-label（螢幕閱讀器只有「✕」）');
  assert.ok(/railClose/.test(pulse), 'pulse.js 沒有綁定 #railClose 的關閉事件');
  assert.ok(/railAdd|\.rail-add/.test(pulse),
    'pulse.js 沒有處理「管理觀察清單 →」的收抽屜（手機會看到抽屜壓在新頁面上）');
});

t('E3 脈動列可橫向捲動', () => {
  const start = css.indexOf('.pulse-inner');
  const body = css.slice(start, start + 800);
  assert.ok(/overflow-x:\s*auto/.test(body), '.pulse-inner 沒有 overflow-x:auto（窄視口會截斷 YM/SOX）');
  assert.ok(/scrollbar-width:\s*none/.test(body), '.pulse-inner 沒有隱藏捲軸（觸控裝置上會多一條細線）');
});

/* ==========================================================================
   F. 橫幅不遮導覽列
   ========================================================================== */

section('F 橫幅層級');

t('F1 .offline-bar 不是 sticky 在頂端', () => {
  const start = css.indexOf('.offline-bar {');
  assert.ok(start > -1, '找不到 .offline-bar 樣式');
  const body = css.slice(start, css.indexOf('}', start));
  assert.ok(!/position:\s*sticky/.test(body),
    '.offline-bar 仍是 sticky top:0（會與 .topbar 疊在同一位置，蓋住導覽列）');
});

t('F2 .wake-banner 同步改為文件流', () => {
  const start = css.indexOf('.wake-banner {');
  const body = css.slice(start, css.indexOf('}', start));
  assert.ok(!/position:\s*sticky/.test(body),
    '.wake-banner 仍是 sticky top:0（冷啟動時同樣會蓋住導覽列）');
});

/* ==========================================================================
   G. PWA 升版
   ========================================================================== */

section('G PWA 快取同步');

t('G1 sw.js VERSION 已升到 v1.0.77 或更高', () => {
  /*
   * ── 為什麼不是 strictEqual('v1.0.77') ────────────────────
   * 這裡要守的不變式是「P2 動了 public/ 就必須升版」，而不是
   * 「版本永遠停在 v1.0.77」。原本寫死字串，會讓後續每一輪
   * 只要按規矩升版就必然踩紅——那會訓練人「看到這條紅就改
   * 測試」，反而讓紅線失去意義。
   *
   * 改成「不低於 v1.0.77」：P2 之後任何一輪都必須 ≥ 這個版本，
   * 而沒升版（停在 v1.0.76）仍然會被抓到。
   */
  const m = sw.match(/const VERSION = '([^']+)'/);
  assert.ok(m, '找不到 VERSION');
  const cur = m[1];
  const num = (v) => Number(String(v).replace(/^v/, '').split('.').reduce((a, x) => a * 1000 + Number(x), 0));
  assert.ok(num(cur) >= num('v1.0.77'),
    `版本應 ≥ v1.0.77（P2 起點），實際 ${cur}`);
});

t('G2 版本註記說明了「為什麼要升」', () => {
  /* 註記必須存在且指明 P2 這件事（WB-20261209-02 或後續的 S02 皆可）。
     判斷的是「有沒有人留下升版理由」，不綁定特定單號。 */
  assert.ok(/v1\.0\.77（WB-20261209-(?:S)?02/.test(sw),
    'sw.js 缺少 P2 的版本註記（下一個人會不知道這次升版是為了什麼）');
});

/* ========================================================================== */

console.log('\n' + '='.repeat(56));
console.log(`  通過 ${pass}　失敗 ${fails.length}　共 ${pass + fails.length}`);
console.log('='.repeat(56));

if (fails.length) {
  console.log('\n失敗詳情：');
  fails.forEach((f) => console.log(`  · ${f.name}\n    ${f.msg}`));
  process.exit(1);
}
