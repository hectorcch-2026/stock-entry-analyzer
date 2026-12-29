/**
 * 專案更名與「個股財報」模塊搬移 — 驗收測試
 * ===========================================
 * 執行：node tests/rename-and-move.cjs
 *
 * 這支測試存在的理由：
 *   改名與搬功能的缺陷都是「靜默」的 —— 頁面照樣跑得動，
 *   只是某處還寫著舊名字，或某個入口已經失效。這種問題不會拋錯，
 *   只能靠逐項比對。因此這裡把每一項需求都變成一條斷言。
 *
 * 涵蓋：
 *   A. 舊名零殘留（全庫掃描，含文件與設定檔）
 *   B. 新名出現在所有「使用者看得到 / 系統會讀到」的位置
 *   C. 個股財報確實已從宏觀模塊移除
 *   D. 個股財報確實已在個股模塊呈現
 *   E. 路由與選單歸屬正確（含舊網址轉址）
 *   F. 快取與資源清單同步
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const failures = [];

function t(name, fn) {
  try { fn(); pass++; console.log(`  PASS  ${name}`); }
  catch (e) { fail++; failures.push({ name, error: e }); console.log(`  FAIL  ${name}`); console.log(`        ${e.message}`); }
}
function section(s) { console.log(`\n=== ${s} ===`); }
function ok(c, m) { if (!c) throw new Error(m); }
function eq(a, b, m) { if (a !== b) throw new Error(m || `期望 ${b}，實際 ${a}`); }

function read(p) { return fs.readFileSync(path.join(ROOT, p), 'utf8'); }

/** 遞迴列出專案內所有文字檔（排除依賴、版控、暫存） */
function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === '.verify' || name === '.probe') continue;
    const full = path.join(dir, name);
    const st = fs.statSync(full);
    if (st.isDirectory()) { walk(full, out); continue; }
    if (!/\.(js|mjs|cjs|html|css|json|md|webmanifest|yml|yaml|txt)$/.test(name)) continue;
    if (/\.log$/.test(name)) continue;
    out.push(full);
  }
  return out;
}

const NEW = '股票量化分析專業介面';
/* 舊產品名。注意：「買入位判斷依據」是這套分析的真實技術概念
   （一張卡片的標題、README 的一節），不是產品名稱，必須保留。
   同理 lib/analyzer.js 的「買入位分析引擎」描述的是引擎算什麼，
   而不是產品叫什麼。這兩者已在 A1 的白名單與 A2 的反向斷言中分別處理。 */
const OLD_NAMES = ['買入位與技術位分析系統', '買入位與技術位分析', '買入位分析'];

const files = walk(ROOT);

const html = read('public/index.html');
const css = read('public/styles.css');
const appJs = read('public/app.js');
const commonJs = read('public/common.js');
const macroJs = read('public/macro.js');
const finJs = read('public/stock-fin.js');
const swJs = read('public/sw.js');
const manifest = JSON.parse(read('public/manifest.webmanifest'));
const pkg = JSON.parse(read('package.json'));
const serverJs = read('server.js');

/* ============================================================
   A. 舊名零殘留
   ============================================================ */
section('A 舊名零殘留');

t('A1 全庫不含任何舊產品名', () => {
  /* 掃描範圍排除本檔案自己：它必須把舊名當成「待偵測的字串」寫在程式裡，
     而且註解裡也舉了技術概念的例子，這些都不是產品名殘留。
     檢查工具不該把自己算成違規。 */
  const SELF = path.join(__dirname, 'rename-and-move.cjs');
  /* lib/analyzer.js 的「買入位分析引擎」是引擎職責描述，不是產品名，白名單排除。
     注意 path.relative 在 Windows 回傳反斜線，必須先正規化再比對，
     否則白名單永遠匹配不到，會變成形同虛設。 */
  const WHITELIST = ['lib/analyzer.js'];

  const hits = [];
  for (const f of files) {
    if (f === SELF) continue;
    const rel = path.relative(ROOT, f).replace(/\\/g, '/');
    if (WHITELIST.includes(rel)) continue;
    const txt = fs.readFileSync(f, 'utf8');
    for (const old of OLD_NAMES) {
      if (txt.includes(old)) {
        const line = txt.split('\n').findIndex((l) => l.includes(old));
        hits.push(`${rel}:${line + 1} -> ${old}`);
      }
    }
  }
  ok(hits.length === 0, `仍有 ${hits.length} 處舊名：\n${hits.join('\n')}`);
});

t('A2 技術概念「買入位」必須保留（不可過度替換）', () => {
  // 這是防反向錯誤：把產品名換掉時，連技術概念一起換會讓文案失去意義
  ok(html.includes('買入位判斷依據'), 'index.html 的「買入位判斷依據」被誤刪');
  ok(read('README.md').includes('買入位判斷依據'), 'README 的技術章節被誤刪');
  ok(appJs.includes('彙整買入位建議'), '載入提示的「彙整買入位建議」被誤刪');
});

/* ============================================================
   B. 新名出現在該出現的地方
   ============================================================ */
section('B 新名覆蓋所有可見與可讀位置');

t('B1 瀏覽器分頁 title', () => {
  ok(html.includes(`<title>${NEW}`), `title 未更新：${(html.match(/<title>([^<]*)<\/title>/) || [])[1]}`);
});

t('B2 meta description 與 iOS 主畫面名稱', () => {
  const desc = (html.match(/<meta name="description" content="([^"]*)"/) || [])[1] || '';
  ok(desc.includes('股票量化分析'), `meta description 未更新：${desc}`);
  const apple = (html.match(/<meta name="apple-mobile-web-app-title" content="([^"]*)"/) || [])[1] || '';
  ok(apple.length > 0 && !OLD_NAMES.some((o) => apple.includes(o)), `iOS 名稱仍為舊名：${apple}`);
});

t('B3 頁首品牌文字', () => {
  const brand = (html.match(/<div class="brand-text">\s*<strong>([^<]*)<\/strong>/) || [])[1] || '';
  eq(brand, NEW, `頁首品牌為「${brand}」`);
});

t('B4 PWA manifest（name / short_name / description）', () => {
  eq(manifest.name, NEW, `manifest.name 為 ${manifest.name}`);
  ok(manifest.short_name && manifest.short_name.length <= 12,
    `short_name 過長（會被系統截斷）：${manifest.short_name}`);
  ok(!OLD_NAMES.some((o) => (manifest.description || '').includes(o)),
    'manifest.description 含舊名');
});

t('B5 package.json description', () => {
  ok(pkg.description.includes('股票量化分析'), `package.json description 為「${pkg.description}」`);
});

t('B6 伺服器啟動橫幅', () => {
  ok(serverJs.includes(NEW), 'server.js 啟動訊息未更新（使用者開機就看得到）');
});

t('B7 各檔頭部註解（品牌標示）', () => {
  ok(appJs.includes(NEW), 'app.js 檔頭未更新');
  ok(css.includes(NEW), 'styles.css 檔頭未更新');
  ok(swJs.includes(NEW), 'sw.js 檔頭未更新');
  ok(serverJs.includes(NEW), 'server.js 檔頭未更新');
});

t('B8 推播通知預設標題', () => {
  ok(swJs.includes('股票量化分析'), 'sw.js 推播標題未更新');
  ok(!swJs.includes('買入位'), 'sw.js 仍有舊名殘留');
});

t('B9 文件與部署說明', () => {
  ok(read('README.md').split('\n')[0].includes('股票量化分析'), 'README 標題未更新');
  ok(read('DEPLOY.md').includes('股票量化分析'), 'DEPLOY.md 未更新');
  ok(read('GITHUB-UPLOAD.md').includes('股票量化分析'), 'GITHUB-UPLOAD.md 未更新');
  ok(read('docs/NAS部署評估.md').includes('股票量化分析'), 'NAS 部署評估未更新');
});

/* ============================================================
   C. 個股財報已離開宏觀模塊
   ============================================================ */
section('C 個股財報已從宏觀模塊移除');

t('C1 宏觀頁不再有股票代碼輸入表單', () => {
  ok(!html.includes('macroSymbolForm'), 'index.html 仍有 #macroSymbolForm');
  ok(!html.includes('id="macroSymbol"'), 'index.html 仍有 #macroSymbol');
  ok(!macroJs.includes('macroSymbolForm'), 'macro.js 仍綁定該表單');
});

t('C2 macro.js 不再有財報渲染邏輯', () => {
  ok(!/function\s+loadSymbol/.test(macroJs), 'macro.js 仍有 loadSymbol');
  ok(!/function\s+renderFundamentalsTable/.test(macroJs), 'macro.js 仍有 renderFundamentalsTable');
  ok(!macroJs.includes("'/api/macro/'"), 'macro.js 仍直接呼叫個股財報端點');
});

t('C3 macro.js 不再保留 scope / symbol 狀態（避免誤導）', () => {
  ok(!/scope:\s*'macro'\s*\|\s*'symbol'/.test(macroJs), 'state 仍宣告 scope');
  ok(!macroJs.includes('state.scope'), 'macro.js 仍讀寫 state.scope');
  ok(!macroJs.includes('state.pendingSymbol'), 'macro.js 仍保留 pendingSymbol');
});

t('C4 宏觀頁保留全市場功能（不可誤刪）', () => {
  ok(html.includes('id="macroTableBody"'), '宏觀指標表被刪了');
  ok(html.includes('id="fomcList"'), 'FOMC 清單被刪了');
  ok(html.includes('id="dictBody"'), '資料字典被刪了');
  ok(html.includes('id="interpList"'), 'AI 解讀被刪了');
  ok(html.includes('id="macroRefresh"'), '重新整理被刪了');
});

t('C5 宏觀頁有說明為何沒有個股財報', () => {
  ok(/mh-scope-note/.test(html), '缺少範圍說明（使用者會以為功能消失了）');
  ok(/全市場/.test(html), '說明未講清楚本頁是全市場粒度');
  ok(/個股詳情頁/.test(html), '說明未指引到新位置');
});

/* ============================================================
   D. 個股財報已在個股模塊
   ============================================================ */
section('D 個股財報已在個股模塊');

t('D1 財報卡位於 #result 之內（個股模塊）', () => {
  const resultStart = html.indexOf('<div id="result"');
  ok(resultStart > -1, '找不到 #result');
  const resultEnd = html.indexOf('</div><!-- /#result -->');
  ok(resultEnd > resultStart, '找不到 #result 結束標記');
  const cardPos = html.indexOf('id="stockFinCard"');
  ok(cardPos > resultStart && cardPos < resultEnd,
    '財報卡不在 #result 內（仍留在模塊外）');
});

t('D2 財報卡在 #viewMacro 之外', () => {
  const macroStart = html.indexOf('<div id="viewMacro"');
  const macroEnd = html.indexOf('</div><!-- /#viewMacro -->');
  const cardPos = html.indexOf('id="stockFinCard"');
  ok(cardPos < macroStart || cardPos > macroEnd,
    '財報卡仍在宏觀 view 內（等於沒搬）');
});

t('D3 財報卡必要元素齊全', () => {
  for (const id of ['stockFinCard', 'stockFinTitle', 'stockFinBadge', 'stockFinRefresh',
    'stockFinSub', 'stockFinLoading', 'stockFinEmpty', 'stockFinEmptyTitle',
    'stockFinEmptyMsg', 'stockFinBody', 'stockFinTableBody', 'stockFinMeta']) {
    ok(html.includes(`id="${id}"`), `缺少 #${id}`);
  }
});

t('D4 前端模組實作載入、渲染、空狀態與錯誤', () => {
  ok(finJs.includes("'/api/macro/'"), '未呼叫個股財報端點');
  ok(finJs.includes('StockFin'), '未匯出全域介面');
  ok(/seq !== state\.seq/.test(finJs), '缺少競態防護（快速切換股票會顯示錯的財報）');
  ok(finJs.includes('describeError'), '缺少錯誤描述');
  ok(/stockFinEmpty/.test(finJs), '缺少空狀態處理');
});

t('D5 前端為 ES5（與全站一致）', () => {
  ok(!/=>/.test(finJs), '出現箭頭函式');
  ok(!/\bconst\s/.test(finJs), '出現 const');
  ok(!/\blet\s/.test(finJs), '出現 let');
  ok(!/`/.test(finJs), '出現模板字串');
});

t('D6 動態字串一律轉義', () => {
  // innerHTML 拼接處的動態值必須包在 esc() 內
  ok(finJs.includes('function esc('), '缺少 esc 包裝');
  const innerHtmlLines = finJs.split('\n').filter((l) => l.includes('innerHTML'));
  ok(innerHtmlLines.length > 0, '找不到 innerHTML 賦值');
  ok(!/innerHTML\s*=\s*[^;']*\+\s*(?:m|r|fund|d)\./.test(finJs),
    '有 innerHTML 直接拼接未轉義的物件屬性');
});

t('D7 index.html 已載入 stock-fin.js，且在 app.js 之後', () => {
  ok(html.includes('/stock-fin.js'), 'HTML 未載入模組');
  ok(html.indexOf('/stock-fin.js') > html.indexOf('/app.js'),
    '必須在 app.js 之後載入（app.js 的 render 會呼叫 window.StockFin）');
});

t('D8 app.js 在分析成功後觸發財報載入', () => {
  ok(appJs.includes('window.StockFin'), 'app.js 未呼叫 StockFin');
  ok(appJs.includes('StockFin.onStock'), '未以當前代碼載入財報');
});

t('D9 財報卡有樣式，且只用真實存在的 CSS 變數', () => {
  ok(css.includes('.stock-fin-card'), '缺少 .stock-fin-card 樣式');
  ok(css.includes('.stock-fin-empty'), '缺少空狀態樣式');
  const block = css.slice(css.indexOf('.stock-fin-card'));
  const used = [...block.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]);

  /*
   * 宣告的偵測必須抓「區塊內任意位置」，不能只抓行首。
   *
   * 為什麼：本專案有一批 CSS 變數是**局部 scoped** 宣告的，例如
   *   .action-card.is-pos  { --accent: var(--down); }
   *   .action-card.is-warn { --accent: var(--warn); }
   * 它們出現在 `{` 之後，不在行首，舊正則（/^\s+--x:/m）抓不到，
   * 於是 `var(--accent)` 被誤判成「不存在的變數」。
   *
   * 這個假陽性不只讓 D9 失敗 —— 它會讓 `npm run test:all`（以 && 串接）
   * 在這裡短路，**後面 60 支套件全部不執行**。所以修的不只是斷言本身。
   *
   * 正則改為「行首或 `{`／`;` 之後 + 可選空白 + --name:」即可同時涵蓋
   * 根層宣告與 scoped 宣告。
   */
  const declared = new Set(
    [...css.matchAll(/(?:^|[{;])\s*(--[a-z0-9-]+)\s*:/gm)].map((m) => m[1]));
  const missing = [...new Set(used)].filter((v) => !declared.has(v));
  ok(missing.length === 0, `用了不存在的 CSS 變數：${missing.join(', ')}`);
});

/* ============================================================
   E. 路由與選單歸屬
   ============================================================ */
section('E 路由與選單歸屬');

t('E1 路由仍能解析 #/macro（不帶代碼）', () => {
  ok(/head === 'macro'/.test(commonJs), 'common.js 不再解析 macro');
  ok(/name:\s*'macro',\s*symbol:\s*parts\[1\]/.test(commonJs),
    'macro 路由的 symbol 解析被破壞');
});

t('E2 舊網址 #/macro/:symbol 會轉到個股詳情', () => {
  ok(/if\s*\(symbol\)\s*\{\s*SA\.navigate\('#\/detail\//.test(macroJs.replace(/\n\s*/g, '')),
    'macro.js 未把帶代碼的舊網址轉到 #/detail');
  // 轉址不能只是註解，必須是實際執行的程式碼
  const idx = macroJs.indexOf("SA.navigate('#/detail/'");
  ok(idx > -1, '找不到轉址呼叫');
  const before = macroJs.slice(Math.max(0, idx - 200), idx);
  ok(/if\s*\(symbol\)/.test(before), '轉址未包在 if (symbol) 內（會把宏觀頁也轉走）');
});

/* 這條測試的**意圖**是「導航與頁面真的接得上，而且財報不是獨立選單」，
   不是「導航剛好四項」。原本把 4 寫死，於是每次新增功能（RRG 版塊輪動）
   都會誤報一次——那不是回歸，是測試跟不上產品。

   改成驗證真正的失敗模式：**加了導航卻忘了接頁面**（點了會空白）。
   導航的 data-route 與頁面容器的對應寫在 public/common.js 的 dispatch()/showView()。 */
t('E3 每個導航都接到真實頁面，且不含已搬移的財報', () => {
  const nav = [...html.matchAll(/<a href="#\/(\w+)" data-route="(\w+)" class="nav-item[^"]*">([^<]+)<\/a>/g)]
    .map((m) => ({ route: m[2], text: m[3].trim() }));
  const visible = nav.filter((n) => n.route !== 'detail');
  ok(visible.length >= 3, `可見導航至少 3 項，實際 ${visible.length}`);

  // 路由 → 頁面容器的實際對應（predict 走預設分支，容器是 viewChart）
  const EXPECT = {
    /*
     * home 於 2026-12 加入（規格 §2 的主頁模組）。
     *
     * 為什麼它只加在這個 EXPECT 就夠、不必改 viewExpr 的斷言：
     *   home 的容器是 #viewHome，獨立於 #viewChart（個股分析）——
     *   兩者的資料粒度與失敗模式不同（全市場新聞 vs 單檔分析），
     *   共用容器會在切換時互相清掉對方的內容。
     *
     * ⚠ 這一行同時讓下面三個檢查一起生效：
     *     ① index.html 有 id="viewHome"
     *     ② common.js 的 showView 有 getElementById('viewHome')
     *     ③ dispatch 的 view 映射有 r.name === 'home'
     *   任一項漏掉，導覽列上的「主頁」就會指向一個切不過去的路由。
     */
    home: 'viewHome',
    predict: 'viewChart', screen: 'viewScreen', tracker: 'viewScreen',
    macro: 'viewMacro', rrg: 'viewRrg', watch: 'viewWatch',
    vcp: 'viewScreen', confluence: 'viewConfluence',
  };
  const common = read('public/common.js');

  /* 只取「view 變數被決定的那一段」，不能整檔亂搜。
     踩過的坑：dispatch 裡有兩處 r.name === 'rrg'——一處決定要顯示哪個 view
     （209 行），一處決定要叫哪個 handler（220 行）。整檔搜尋的話，
     就算把 view 映射拿掉，handler 那行仍會讓斷言通過，於是這個測試
     永遠不會失敗——一個不會失敗的測試等於沒有測試。 */
  const mapStart = common.indexOf('var view = r.name');
  const mapEnd = common.indexOf('showView(view)', mapStart);
  const viewExpr = mapStart > -1 && mapEnd > mapStart ? common.slice(mapStart, mapEnd) : '';
  ok(viewExpr.length > 0, '找不到 dispatch() 中決定 view 的映射區塊');

  for (const n of visible) {
    const container = EXPECT[n.route];
    ok(container, `導航「${n.text}」指向未知路由 ${n.route}，請在測試的 EXPECT 補上對應容器`);
    if (!container) continue;

    // ① 容器真的存在於 HTML
    ok(new RegExp(`id="${container}"`).test(html),
      `導航「${n.text}」需要容器 #${container}，但 index.html 找不到`);
    // ② showView 真的有處理它（否則切過去不會顯示）
    ok(new RegExp(`getElementById\\('${container}'\\)`).test(common),
      `#${container} 沒有出現在 common.js 的 showView 中（切換時不會顯示）`);
    // ③ view 映射把它指到正確的 view（predict 是預設分支，不寫字面值）
    if (n.route !== 'predict') {
      ok(new RegExp(`r\\.name === '${n.route}'`).test(viewExpr),
        `dispatch() 的 view 映射沒有處理 r.name === '${n.route}'，導航會落到預設視圖`);
    }
  }

  ok(visible.some((n) => /宏觀/.test(n.text)), '缺少宏觀導航');
  ok(!visible.some((n) => /財報/.test(n.text)),
    '導航仍把財報當獨立入口（財報屬於個股模塊，不該另立選單）');

  /* P2：頂欄收斂為 4 個主入口後，版塊輪動與推介追蹤不再各佔一顆。
     覆蓋深度不能因此下降——改驗「它仍然可達」：
     ① 版塊輪動仍從母頁的子頁膠囊進去（#viewRrg 容器 + href="#/rrg"）；
     ② 推介追蹤在 Q4 之後從「獨立容器」再降一級，變成篩選頁的第三個
        標籤，所以驗的是 #panel-sc-tracker 容器 + data-sctab="tracker"
        的標籤按鈕（子頁膠囊已移除，見 index.html 的說明）；
     ③ 路由仍在 common.js 註冊（舊連結靠它轉址）。
     三條都成立才算「收斂但沒弄丟」。 */
  ok(visible.length === 4, `頂欄應為 4 個主入口，實際 ${visible.length}`);
  ok(html.includes('id="viewRrg"'), '版塊輪動容器 #viewRrg 不見了');
  ok(/href="#\/rrg"/.test(html), '找不到任何指向 #/rrg 的入口（子頁膠囊掉了就真的走不到）');
  ok(html.includes('id="panel-sc-tracker"'), '推介追蹤面板 #panel-sc-tracker 不見了');
  ok(/data-sctab="tracker"/.test(html), '找不到推介追蹤標籤（標籤掉了就真的走不到）');
  ok(/if \(head === 'rrg'\)/.test(common), 'common.js 不再註冊 rrg 路由');
  ok(/if \(head === 'tracker'\)/.test(common), 'common.js 不再註冊 tracker 路由（舊連結會失效）');
});

t('E4 宏觀導航指向 #/macro（不帶代碼）', () => {
  const m = html.match(/<a href="#\/([^"]*)" data-route="macro"/);
  ok(m, '找不到宏觀導航');
  eq(m[1], 'macro', `宏觀導航指向 #/${m[1]}，應為 #/macro`);
});

/* P2 之前的 E5 驗「#mainNav 裡有一顆動態的個股詳情」，那顆正是頂欄在
   個股頁寬度忽大忽小、造成 1440 裁切的來源，已依工單刪除。

   直接拿掉這條會讓「個股頁到底還進不進得去」失去契約保護，所以改成驗
   真正該成立的事：① 路由仍註冊（#/detail 與別名 #/stock）、② 正規化
   轉址存在（否則站內會繼續產出舊格式）、③ 站內連結不再輸出 #/stock/、
   ④ 導覽群組讓個股頁高亮「看盤工作台」。 */
t('E5 個股詳情可達，且站內只輸出 #/detail/', () => {
  const common = read('public/common.js');
  ok(/if \(head === 'detail'\)/.test(common), 'common.js 不再註冊 detail 路由');
  ok(/redirectStock/.test(common), '缺少 #/stock/ → #/detail/ 的正規化轉址');
  ok(/fromStock/.test(common), 'parseHash 沒有標記 fromStock（dispatch 無從得知要轉址）');

  /* 站內動態連結不得再產出舊格式。
     只認「輸出」的兩種形式：`href="#/stock/` 與字串拼接的 `'#/stock/'`。
     刻意不把 `indexOf('#/stock/')` 算進來——那是**讀取**（相容判斷：
     轉址還沒完成時仍要知道自己在個股頁），不是產生連結。 */
  const linkFiles = ['public/home.js', 'public/pulse.js', 'public/vcp.js', 'public/cockpit.js'];
  const offenders = linkFiles.filter((f) => {
    /* 逐行判斷，而且先剔除 indexOf／startsWith 這類「讀取」用法：
       它們是在判斷「我現在是不是在個股頁」，不是在建連結。 */
    const lines = read(f).split('\n').filter((ln) => !/indexOf|startsWith/.test(ln));
    const src = lines.join('\n');
    return /href="#\/stock\//.test(src) || /['"]#\/stock\/['"]/.test(src);
  });
  ok(offenders.length === 0, `仍有檔案輸出舊格式 #/stock/：${offenders.join(', ')}`);

  /* 高亮：NAV_GROUP 要把 detail 歸到 predict（看盤工作台），
     否則進個股頁時頂欄四顆全滅，使用者不知道自己在哪一區。 */
  ok(/detail:\s*'predict'/.test(common), 'NAV_GROUP 未把 detail 歸到 predict 群組');
  ok(/navGroup/.test(common), '缺少 navGroup 匯出（子頁高亮契約）');
});

/* ============================================================
   F. 快取與資源清單
   ============================================================ */
section('F 快取同步');

t('F1 Service Worker 已收錄 stock-fin.js', () => {
  ok(swJs.includes("'/stock-fin.js'"), 'SHELL_ASSETS 未含 /stock-fin.js（離線時財報會抓不到）');
});

t('F2 Service Worker 版本已升（避免舊殼蓋新頁）', () => {
  const m = swJs.match(/VERSION = '([^']+)'/);
  ok(m, '找不到 VERSION');
  const num = (v) => (v.match(/\d+/g) || []).map(Number);
  const cmp = (a, b) => {
    const x = num(a), y = num(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] || 0) - (y[i] || 0);
      if (d) return d;
    }
    return 0;
  };
  ok(cmp(m[1], 'v1.0.11') >= 0, `版本應 >= v1.0.11，實際 ${m[1]}`);
});

t('F3 後端端點未被破壞（財報資料仍可取）', () => {
  const macroRoute = read('routes/macro.js');
  ok((serverJs + '\n' + macroRoute).includes("'/api/macro/'"), '後端 /api/macro/:symbol 端點不見了');
  ok(/getSymbolOverview/.test(serverJs + '\n' + macroRoute), '後端不再呼叫 getSymbolOverview');
});

/* ============================================================ */

console.log('\n' + '='.repeat(56));
console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
console.log('='.repeat(56));
if (fail) {
  console.log('\n失敗詳情：');
  for (const f of failures) console.log(`\n· ${f.name}\n  ${f.error.message}`);
}
process.exit(fail ? 1 : 0);
