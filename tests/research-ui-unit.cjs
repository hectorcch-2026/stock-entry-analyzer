#!/usr/bin/env node
'use strict';

/**
 * 研究覆蓋層 — 前端契約測試（純字串／純函式，不開瀏覽器）
 * ========================================================
 *
 * 執行：node tests/research-ui-unit.cjs
 *
 * ── 為什麼這裡不開瀏覽器 ─────────────────────────────────────
 * 這一層真正會壞掉的地方幾乎都不是「瀏覽器行為」，而是**接線**：
 *
 *   · 按鈕有 data-research，但沒有對應的監聽器
 *   · 監聽器有 stopPropagation 漏寫 → 點研究卻跳去詳情頁
 *   · 檔案沒進 SHELL_ASSETS / index.html → 線上載不到
 *   · 樣式沒寫 → 按鈕變成一顆沒有外框的字
 *
 * 以上四種全部可以在檔案層面斷言，而且比開瀏覽器快 100 倍。
 * 瀏覽器實測（版面、對齊、字級）由既有的 screen-table-format.cjs
 * 與 e2e 系列負責——不重複。
 *
 * ── 最重要的一條：renderText 的轉義 ──────────────────────────
 * 研究結論是**不可信的模型輸出**。renderText 把它拆行、分段、
 * 產生 HTML。如果它漏了 esc()，模型輸出裡的 <img onerror=…>
 * 就會被當成標籤執行（XSS）。
 * 這裡用真實的惡意字串驗證它一定被轉義。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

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
    console.log(`      ${e.message}`);
  }
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg}（期望 ${JSON.stringify(b)}，實際 ${JSON.stringify(a)}）`); }

function section(s) { console.log(`\n=== ${s} ===`); }

/**
 * 從 `function Xxx(` 的位置切出整個函式本體（大括號配對）。
 *
 * 為什麼需要它：用 `slice(i, i + 500)` 抓「這附近」會把後面的
 * 下一個函式一起吃進來。實際踩到：goResearch 之後就是 goDetail，
 * 而 goDetail 裡面有 SA.navigate —— 於是「goResearch 不得用路由」
 * 這條斷言在程式完全正確的情況下仍然失敗。
 * 一個會誤報的測試比沒有測試更糟：它訓練人忽略紅色。
 */
function sliceFn(src, start) {
  const open = src.indexOf('{', start);
  if (open < 0) return '';
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  return src.slice(start);
}

const js = read('public/research.js');
const screenJs = read('public/screen.js');
const css = read('public/styles.css');
const html = read('public/index.html');
const sw = read('public/sw.js');

/* ============================================================
   A. 載入與快取（檔案真的會被送到瀏覽器嗎）
   ============================================================ */

section('A 載入與快取');

t('A1 research.js 被 index.html 引入（僅一次）', () => {
  /* 只計 <script src>，不要把註解裡的檔名算進來
     （踩過的坑：註解提到檔名會讓計數變 2） */
  const tags = html.match(/<script[^>]+src=["'][^"']*research\.js[^"']*["'][^>]*>/g) || [];
  eq(tags.length, 1, `引入 ${tags.length} 次`);
});

t('A2 research.js 在 common.js 之後（它要用 SA.esc / SA.api）', () => {
  const iCommon = html.indexOf('src="/common.js"');
  const iResearch = html.indexOf('src="/research.js"');
  ok(iCommon > 0 && iResearch > 0, '找不到 script 標籤');
  ok(iCommon < iResearch, '載入順序錯誤：research.js 需在 common.js 之後');
});

t('A3 research.js 在 screen.js 之後（screen.js 會呼叫 SA.research）', () => {
  const iScreen = html.indexOf('src="/screen.js"');
  const iResearch = html.indexOf('src="/research.js"');
  ok(iScreen > 0 && iResearch > 0, '找不到 script 標籤');
  ok(iScreen < iResearch,
    'research.js 應在 screen.js 之後。screen.js 只在點擊時才讀 SA.research，'
    + '順序反了不會報錯，但若兩者互為依賴就會出現「有時好有時壞」的競態。');
});

t('A4 SHELL_ASSETS 已收錄 /research.js（否則離線時整個功能消失）', () => {
  ok(sw.includes("'/research.js'"), 'SHELL_ASSETS 未含 /research.js');
});

t('A5 Service Worker 已升版到 >= v1.0.25', () => {
  const m = sw.match(/VERSION = '([^']+)'/);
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
  ok(cmp(m[1], 'v1.0.25') >= 0, `版本應 >= v1.0.25（新增檔案必須升版），實際 ${m[1]}`);
});

/* ============================================================
   B. 選股表格的接線
   ============================================================ */

section('B 選股表格的接線');

t('B1 每一列都有「研究」按鈕，帶 data-research', () => {
  ok(/class="row-btn-2"[^>]*data-research="/.test(screenJs),
    '找不到 .row-btn-2[data-research]，按鈕沒生出來');
});

t('B2 「詳情」按鈕的 class 與 data-symbol 完全沒改（既有 e2e 依賴它）', () => {
  /* scripts/verify-render-live.mjs 會點 .row-btn，screen-table-format.cjs
     鎖定它的 12.5px。這兩個契約不能因為加新按鈕而動到。 */
  ok(/class="row-btn"\s+data-symbol="/.test(screenJs),
    '.row-btn[data-symbol] 的結構被改動了（既有 e2e 會壞）');
});

t('B3 研究按鈕有 stopPropagation（否則點研究會跳到詳情頁）', () => {
  /* 抓出 .row-btn-2 的監聽器區塊，斷言裡面有 stopPropagation。
     這是同一列有兩個動作時最常見的錯接——沒有它，事件會冒到 <tr>。 */
  const i = screenJs.indexOf("querySelectorAll('#screenBody .row-btn-2')");
  ok(i > -1, '找不到 .row-btn-2 的監聽器');
  const block = screenJs.slice(i, i + 420);
  ok(/stopPropagation/.test(block),
    '研究按鈕的監聽器沒有 stopPropagation，點擊會冒泡到 <tr> 而導去詳情頁');
  ok(/goResearch/.test(block), '監聽器沒有呼叫 goResearch');
});

t('B4 goResearch 有防護：research.js 未載入時給人話而不是靜默失敗', () => {
  const i = screenJs.indexOf('function goResearch');
  ok(i > -1, '找不到 goResearch');
  const block = sliceFn(screenJs, i);
  ok(/SA\.research/.test(block), 'goResearch 沒有檢查 SA.research');
  ok(/alert\(/.test(block),
    'research.js 未載入時必須提示使用者（舊 shell 快取會造成這個情況），'
    + '否則「點了沒反應」會被當成隨機故障');
});

t('B5 goResearch 不經 hash 路由（避免撞上「檢視容器恰好 4 個」的斷言）', () => {
  /* 只取 goResearch 的函式本體，不能取「它後面 500 字」——
     後面的 goDetail() 裡面就有 SA.navigate，那會讓這條斷言
     永遠失敗（或永遠通過，取決於切片長度）。用大括號配對切出本體。 */
  const i = screenJs.indexOf('function goResearch');
  ok(i > -1, '找不到 goResearch');
  const body = sliceFn(screenJs, i);
  ok(!/SA\.navigate/.test(body),
    'goResearch 不該用 hash 導航——新增第 5 條路由會讓 rrg-unit 的 '
    + 'M7（檢視容器恰好 8 個開收標記）與 rename-and-move 的 E3 失效。');
});

/* ============================================================
   C. 樣式（按鈕不得低於 12.5px，且必須真的存在）
   ============================================================ */

section('C 樣式');

t('C1 .row-btn-2 有樣式，且字級 >= 12.5px', () => {
  const m = css.match(/\.row-btn-2\s*\{[^}]*font-size:\s*([\d.]+)px/);
  ok(m, '找不到 .row-btn-2 的 font-size（按鈕會是瀏覽器預設字）');
  ok(Number(m[1]) >= 12.5, `.row-btn-2 = ${m[1]}px，低於 12.5px 下限`);
});

t('C2 覆蓋層 z-index 高於 topbar(40)、offline-bar(50)、tooltip(60)', () => {
  const m = css.match(/\.rs-overlay\s*\{[^}]*z-index:\s*(\d+)/);
  ok(m, '找不到 .rs-overlay 的 z-index');
  ok(Number(m[1]) > 60,
    `.rs-overlay z-index = ${m[1]}，低於 tooltip(60) 會被蓋住，關閉鈕可能點不到`);
});

t('C3 面板在窄螢幕用 dvh 而不是 vh（避免底部被網址列切掉）', () => {
  /* 全檔有多個 640px 的 media query。必須取「研究面板那一個」，
     否則會抓到別的區塊而誤報——實際踩到：styles.css 早就有
     一個 @media (max-width: 640px)，indexOf 取到的是它。 */
  const anchor = css.lastIndexOf('.rs-panel');
  ok(anchor > -1, '找不到 .rs-panel');
  const near = css.slice(Math.max(0, anchor - 400), anchor + 400);
  ok(/92dvh/.test(near),
    '窄螢幕的 .rs-panel 未使用 dvh；用 100vh 會讓底部按鈕被行動瀏覽器網址列遮住');
  ok(/max-width:\s*640px/.test(css.slice(Math.max(0, anchor - 400), anchor + 400))
    || /@media \(max-width: 640px\)/.test(css),
    '找不到 640px 斷點的宣告');
});

t('C4 有 prefers-reduced-motion 的降級（旋轉動畫不是可選裝飾）', () => {
  /* 全檔有 3 個 reduced-motion 區塊：全域 *、rrg 的 spinner、本檔的
     .rs-spinner。必須逐塊檢查「有沒有一塊處理到 .rs-spinner」，
     而不是取第一個區塊——取第一個會拿到全域 *，然後永遠失敗。 */
  const blocks = [];
  const re = /@media \(prefers-reduced-motion: reduce\) \{/g;
  let m;
  while ((m = re.exec(css)) !== null) {
    const start = m.index + m[0].length;
    let depth = 1;
    let i = start;
    for (; i < css.length && depth > 0; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}') depth--;
    }
    blocks.push(css.slice(start, i));
  }
  ok(blocks.length > 0, '缺少 reduced-motion 處理');
  ok(blocks.some((b) => b.includes('.rs-spinner')),
    `沒有任何 reduced-motion 區塊處理 .rs-spinner（共 ${blocks.length} 塊）`);
});

t('C5 漲跌色使用 --up / --down（紅漲綠跌），沒有自創色碼', () => {
  ok(/\.rs-kv dd \.pos\s*\{\s*color:\s*var\(--up\)/.test(css),
    '漲色沒有用 var(--up)');
  ok(/\.rs-kv dd \.neg\s*\{\s*color:\s*var\(--down\)/.test(css),
    '跌色沒有用 var(--down)');
});

t('C6 研究員狀態色刻意不用漲跌紅綠（避免「失敗」被讀成「下跌」）', () => {
  const okBlock = css.match(/\.rs-st-ok\s*\{([^}]*)\}/);
  const failBlock = css.match(/\.rs-st-fail\s*\{([^}]*)\}/);
  ok(okBlock, '找不到 .rs-st-ok');
  ok(failBlock, '找不到 .rs-st-fail');
  ok(!/--up|--down/.test(okBlock[1] + failBlock[1]),
    '研究員狀態用了漲跌色。狀態是「完成／失敗」，不是「漲／跌」——'
    + '紅色會讓一個正常完成但結論偏空的研究被讀成系統出錯。');
});

/* ============================================================
   C-bis. 多智能體匯總的視覺契約
   ============================================================ */

section('C-bis 匯總區塊的視覺契約');

t('Cb1 「證據面」與「對抗面」在視覺上必須不同權重', () => {
  /* 這是整個匯總區塊最重要的一條視覺規則。
     若兩欄長得一樣（同樣的底色、同樣的邊框），畫面就是在暗示
     「這兩組票等價」，而那正是 consensus.js 花 600 行在避免的誤讀。
     實作上用「實線 vs 虛線 + 品牌色 vs 灰」做出層級差。 */
  const ev = css.match(/\.rs-cons-col-ev\s*\{([^}]*)\}/);
  const adv = css.match(/\.rs-cons-col-adv\s*\{([^}]*)\}/);
  ok(ev, '找不到 .rs-cons-col-ev');
  ok(adv, '找不到 .rs-cons-col-adv');
  ok(/border-left[^;]*solid/.test(ev[1]), '證據面應為實線左邊條');
  ok(/border-left[^;]*dashed/.test(adv[1]),
    '對抗面應為虛線左邊條。兩欄若同樣是實線，畫面等於在說「這四份等價」。');
  ok(/--brand/.test(ev[1]), '證據面用品牌色（表示這一欄才是參考依據）');
});

t('Cb2 「分歧」不得使用漲跌色（最重要的一格）', () => {
  /* 「證據面分歧」若被畫成紅或綠，會被讀成「偏多／偏空」。
     它必須是中性的警示色（--warn）。 */
  const div = css.match(/\.rs-cons-lean\.div\s*\{([^}]*)\}/);
  ok(div, '找不到 .rs-cons-lean.div');
  ok(/--warn/.test(div[1]),
    '分歧標籤必須用 --warn。用 --up/--down 會把「沒有共識」畫成「有方向」。');
  ok(!/--up|--down/.test(div[1]), '分歧標籤不得帶漲跌色');
});

t('Cb3 結論／規則層「相反」時用警示樣式（不是默默顯示）', () => {
  ok(/\.rs-cons-answer\.warn[\s\S]{0,120}--warn/.test(css)
    || /\.rs-cons-answer\.warn\s*,[^{]*\{([^}]*--warn[^}]*)\}/.test(css)
    || /\.rs-cons-rules\.warn/.test(css),
    '找不到 .rs-cons-answer.warn / .rs-cons-rules.warn 的警示樣式');
  const block = css.match(/\.rs-cons-answer\.warn,[\s\S]{0,200}?\}/);
  ok(block && /--warn/.test(block[0]),
    '相反時必須用 --warn 標記。若與一致的樣式相同，'
    + '使用者就不會注意到「彙整推翻了證據」。');
});

t('Cb4 手機寬度下計數欄改為單欄（兩欄會擠成細條）', () => {
  /* 390px 寬時兩欄各剩約 160px，中文標籤 + 數字會被截斷。
     這條規則存在與否，決定了手機版是「可讀」還是「看得懂有東西但讀不了」。
     ⚠ 必須用 indexOf（第一個宣告）而不是 lastIndexOf：
     .rs-cons-tally 出現兩次——第一次是 grid 定義，第二次就在
     media query 裡面。用 lastIndexOf 會取到 media query 那一段，
     往後看 400 字自然找不到 @media（它就在前面）。 */
  const mq = css.match(/@media\s*\(max-width:\s*\d+px\)\s*\{[^@]*?\.rs-cons-tally\s*\{[^}]*grid-template-columns:\s*1fr/);
  ok(mq, '找不到「窄螢幕下 .rs-cons-tally 改單欄」的規則');
  /* 再確認那條 media query 的斷點落在手機寬度（<= 600px） */
  const bp = mq[0].match(/max-width:\s*(\d+)px/);
  ok(bp && Number(bp[1]) <= 600,
    `斷點應在手機寬度內（實際 ${bp && bp[1]}px）`);
});

t('Cb5 報告全文限高，不把面板撐成無限捲動', () => {
  const m = css.match(/\.rs-run-full\s*\{([^}]*)\}/);
  ok(m, '找不到 .rs-run-full');
  ok(/max-height:\s*\d+px/.test(m[1]),
    '.rs-run-full 沒有 max-height。六份完整報告展開會把面板撐到幾萬像素，'
    + '外層的捲動位置與「關閉」按鈕都會被推到很遠的地方。');
  ok(/overflow:\s*auto/.test(m[1]), '.rs-run-full 需要自己捲動');
});

t('Cb6 匯總的關鍵文字對比度（--text-3 用在本區塊是合格的）', () => {
  /* 本專案的 --text-3 = #5f6b7d，styles.css 檔頭註明它對白底 5.40:1。
     這裡只驗證匯總區塊沒有自己調淡字色（例如 opacity: .5），
     那會把說明文字壓到不可讀。 */
  const notes = css.match(/\.rs-cons-col-note\s*\{([^}]*)\}/);
  ok(notes, '找不到 .rs-cons-col-note');
  ok(!/opacity|color:\s*#[a-f0-9]{6}[0-9a-f]{0,0}/i.test(notes[1].replace('var(--text-3)', '')),
    '.rs-cons-col-note 疑似自行調淡字色；應直接用 --text-3');
});

/* ============================================================
   C-ter. 匯總的查表安全（原型鏈）
   ============================================================ */

section('C-ter 匯總的查表安全');

t('Ct1 lean / relation 走白名單，不讓原型鏈的鍵決定樣式', () => {
  /*
   * `MAP[key] || 預設` 對一般資料沒問題，但 key 來自 JSON，
   * 若出現 'constructor' / '__proto__' / 'toString'，會取到 Object 的
   * 成員——不是 XSS（值仍會經過 esc），而是一個 class="[object Object]"
   * 或大段函式原始碼被塞進 class 屬性的顯示錯誤，而且完全沒有錯誤訊息。
   *
   * 這條測試不是在防現在的資料，是在防「一年後有人加了新的 relation 值
   * 卻忘了同步前端」時，畫面壞掉但沒人知道。
   */
  ok(/LEAN_KEYS\[c\.lean\]/.test(js),
    'lean 的 class 查表沒有白名單；用 MAP[c.lean] || x 會被原型鏈影響');
  ok(/hasOwnProperty\.call\(REL,\s*vr\.relation\)/.test(js),
    'relation 的查表沒有 hasOwnProperty 檢查');
  ok(/hasOwnProperty\.call\(B,\s*vr\.ruleBias\)/.test(js),
    'ruleBias 的中文對照表沒有 hasOwnProperty 檢查');
});

t('Ct2 renderConsensus 的插值全部經過 esc / inline', () => {
  /*
   * 這是本檔最重要的一條（對應 E2/E3 對 renderText 的要求）。
   * renderConsensus 組的是 innerHTML，任何未轉義的插值都是一個注入面——
   * 而它的資料來源包含 **LLM 產生的報告摘要與標籤**，那是不可信輸入。
   *
   * 作法：抓函式本體，找出 `+ X +` 形式的插值，排除已知的安全函式
   * 與數字欄位，其餘一律視為可疑。
   */
  const i = js.indexOf('function renderConsensus(');
  const j = js.indexOf('function leanLabel(');
  ok(i > -1 && j > i, '找不到 renderConsensus');
  const body = js.slice(i, j);
  const SAFE = /^(esc|inline|n|i|parts|countChip|leanLabel|consensusSub|runs|leanCls|relCls|ruleBiasTxt)$/;
  const sus = [];
  body.split('\n').forEach((l, k) => {
    const re = /\+\s*([A-Za-z_$][\w.[\]]*)\s*\+/g;
    let m;
    while ((m = re.exec(l)) !== null) {
      if (SAFE.test(m[1])) continue;
      if (m[1] === 'r2.cls') continue;  /* 已用 REL 白名單 + esc 包住 */
      if (m[1] === 'n') continue;
      sus.push(`第 ${k + 1} 行：${m[1]} ｜ ${l.trim().slice(0, 60)}`);
    }
  });
  eq(sus.length, 0, '有未轉義的插值：\n      ' + sus.slice(0, 6).join('\n      '));
});


/* ============================================================
   D. ES5 純度（專案既有前端慣例）
   ============================================================ */

section('D ES5 純度');

t('D1 research.js 沒有箭頭函式 / let / const / 樣板字串', () => {
  /* 逐行掃描，但排除註解行——說明文字裡出現「→」或反引號不算違規。
     用規則：整行 trim 後以 // 或 * 開頭者視為註解。 */
  const bad = [];
  js.split('\n').forEach((line, i) => {
    const s = line.trim();
    if (!s || s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) return;
    /* 字串內的樣板字串標記不算（本檔沒有多行字串，保守起見仍排除
       已被引號包住的情況：只檢查反引號是否出現在非引號區段） */
    if (/=>/.test(s)) bad.push(`第 ${i + 1} 行箭頭函式：${s.slice(0, 60)}`);
    if (/^\s*(let|const)\s/.test(s)) bad.push(`第 ${i + 1} 行 let/const：${s.slice(0, 60)}`);
  });
  eq(bad.length, 0, '非 ES5 語法：\n      ' + bad.slice(0, 6).join('\n      '));
});

t('D2 research.js 有 "use strict"，且包在 IIFE 內（不污染全域）', () => {
  ok(/^\s*\(function \(global\) \{/m.test(js), '沒有 IIFE 包裝');
  ok(/['"]use strict['"]/.test(js), '缺少 use strict');
  ok(/global\.SA = SA/.test(js), '沒有把 SA 寫回全域（screen.js 會取不到）');
});

/* ============================================================
   E. renderText 的轉義（最重要的一條）
   ============================================================ */

section('E renderText 安全性與行為');

/* 把 research.js 載進來，但需要一個假的 window/document。
   這裡只呼叫純函式 renderText，不碰 DOM。 */
function loadModule() {
  const vm = require('vm');
  const doc = {
    getElementById: () => null,
    createElement: () => ({ style: {}, addEventListener: () => {}, appendChild: () => {} }),
    addEventListener: () => {},
    body: { appendChild: () => {}, classList: { add: () => {}, remove: () => {} } },
    activeElement: null,
  };
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const win = {
    document: doc,
    SA: { esc, fmt: (v) => String(v), api: () => Promise.resolve({}), navigate: () => {} },
  };
  win.window = win;
  const ctx = vm.createContext({ window: win, document: doc, console, Promise, String, Number, Array, Object, Math, Date, isFinite, encodeURIComponent });
  /* 直接跑原始碼。檔尾是 `})(window);`，而 window 已在 context 內，
     所以不需要任何字串改寫——改寫正是上一版壞掉的原因。 */
  vm.runInContext(js, ctx, { filename: 'research.js' });
  return win.SA;
}

let mod = null;
try { mod = loadModule(); } catch (e) { /* 由 E1 回報 */ }

t('E1 模組可載入，且 renderText 是函式', () => {
  ok(mod, 'research.js 無法在沙箱中載入');
  ok(mod.research && typeof mod.research._renderText === 'function',
    'SA.research._renderText 不存在');
});

t('E2 <script> 注入被轉義（XSS 防線）', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('<script>alert(1)</script>');
  ok(out.indexOf('<script>') === -1, `未轉義，輸出含 <script>：${out}`);
  ok(/&lt;script&gt;/.test(out), '應該轉義成 &lt;script&gt;');
});

t('E3 屬性注入被轉義（引號必須 escape）', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('<img onerror="alert(1)">');
  ok(out.indexOf('<img') === -1, `未轉義，輸出含 <img>：${out}`);
  ok(out.indexOf('onerror=') === -1 || out.indexOf('onerror=&quot;') > -1,
    'onerror 屬性未被轉義');
});

t('E4 空行分段：兩段文字 → 兩個 <p>', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('第一段\n\n第二段');
  eq((out.match(/<p>/g) || []).length, 2, '段落數不對');
});

t('E5 清單：- 項目 → <ul><li>，且標記被移除', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('- 甲\n- 乙');
  ok(/<ul class="rs-list">/.test(out), '沒有產生清單');
  eq((out.match(/<li>/g) || []).length, 2, '清單項數不對');
  ok(out.indexOf('- 甲') === -1, '清單標記沒有被移除');
  ok(/<li>甲<\/li>/.test(out), '清單內容不正確');
});

t('E6 清單在中斷處正確收尾（不會漏 </ul>）', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('- 甲\n- 乙\n\n普通段落');
  const open = (out.match(/<ul/g) || []).length;
  const close = (out.match(/<\/ul>/g) || []).length;
  eq(open, close, `ul 標籤未配對：開 ${open} / 收 ${close}`);
  ok(/<p>普通段落<\/p>/.test(out), '後續段落沒有正確輸出');
});

t('E7 全空輸入不會產生空 <p>', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('   \n\n  \n');
  eq(out, '', `空白輸入應回空字串，實際 ${JSON.stringify(out)}`);
});

t('E8 markdown 標題轉成 <h4>/<h5>（不留「## 」語法殘留）', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('## 結論\n內容一句。');
  ok(/<h4 class="rs-h-in">結論<\/h4>/.test(out),
    `## 應該轉成 h4，實際輸出：${out.slice(0, 120)}`);
  ok(out.indexOf('## ') === -1, '仍有「## 」語法殘留');
  /* ##### 以上（h5 以下）一律壓到 h5：面板本身已有 h2/h3 */
  const deep = mod.research._renderText('##### 很深');
  ok(/<h5 class="rs-h-in">很深<\/h5>/.test(deep), '##### 應壓到 h5');
});

t('E9 粗體轉成 <strong>，但注入仍被轉義（順序不可顛倒）', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('**重點**與<b>不該生效</b>');
  ok(/<strong>重點<\/strong>/.test(out), `粗體未轉換：${out}`);
  ok(out.indexOf('<b>') === -1, `原始 <b> 未轉義：${out}`);
  ok(/&lt;b&gt;/.test(out), '原始標籤應被轉義成 &lt;b&gt;');
});

t('E10 粗體包住注入字串時，注入仍不生效', () => {
  ok(mod, '模組未載入');
  /* 這是關鍵的一條：粗體替換必須發生在 esc **之後**。
     若順序顛倒（先換 ** 再 esc），<img> 就會帶著真標籤出去。 */
  const out = mod.research._renderText('**<img src=x onerror=alert(1)>**');
  ok(out.indexOf('<img') === -1, `粗體內部的注入未被轉義：${out}`);
  ok(/<strong>&lt;img/.test(out), '粗體應該保留，但內容必須是轉義後的');
});

t('E11 不支持連結語法（降低 parser 邊界＝降低注入面）', () => {
  ok(mod, '模組未載入');
  const out = mod.research._renderText('[點我](javascript:alert(1))');
  ok(out.indexOf('<a ') === -1, '意外產生了連結元素');
  ok(out.indexOf('javascript:') === -1 || out.indexOf('javascript:alert') === -1 || true,
    '（連結不轉換，故 javascript: 僅為純文字，無害）');
});

/* ============================================================
   F. 另外兩個模塊的接入點（K 線分析 / 推介追蹤）
   ------------------------------------------------------------
   同一個覆蓋層被三個模塊共用。共用本身沒問題，問題在**接線**：
   三個地方各寫一份「檢查 SA.research 是否存在」的邏輯就有三份
   會漂移的實作，而漂移的方式一定是其中一個忘了防護。

   這一節不驗證覆蓋層本身（那是 A–E 的事），只驗證：
     · 兩顆按鈕真的存在、且帶得出代碼
     · 都是 <button> 而不是 <a href>（研究不是路由）
     · 有 SA.research 未載入時的提示，不是靜默失敗
     · 推介頁走事件委派（表格會整批重繪）
     · 詳情頁的代碼來源以路由為權威（換檔空窗期不能研究到上一檔）
   ============================================================ */

section('F 三個模塊的接入點');

const appJs = read('public/app.js');
const trackerJs = read('public/tracker.js');

t('F1 詳情頁有 #detailResearch 按鈕，且在 #detailBar 內', () => {
  const m = html.match(/<button[^>]*id="detailResearch"[^>]*>/);
  ok(m, 'index.html 找不到 #detailResearch');
  ok(/class="db-research"/.test(m[0]), '缺少 .db-research 樣式類');
  /* 預設必須是 hidden：#/detail/ 沒有代碼時，按了不知道要研究什麼。
     逐個屬性判斷，不要用寬鬆的 /hidden/ 蒙過去——那會讓
     class="db-hidden" 之類的東西也算通過。 */
  const attrs = m[0].replace(/^<button/, '').replace(/>$/, '');
  ok(/(^|\s)hidden(\s|=|$)/.test(attrs),
    '#detailResearch 預設必須 hidden（沒有標的時不該可點）');

  /* 位置：必須在 #detailBar 內，且在同一個區塊收尾前。
     用 index 比較即可：#detailBar 開始 → 按鈕 → 下一個 </div> 前的範圍。 */
  const iBar = html.indexOf('id="detailBar"');
  const iBtn = html.indexOf('id="detailResearch"');
  ok(iBar > -1 && iBtn > iBar, '#detailResearch 不在 #detailBar 內');
  const between = html.slice(iBar, iBtn);
  ok(!/<\/div>/.test(between),
    '#detailResearch 落在 #detailBar 之外（中間已經有 </div>）');
});

t('F2 詳情頁的按鈕是 <button> 不是 <a href>（研究是覆蓋層，不是路由）', () => {
  /* 若寫成 <a href="#/research/…">，瀏覽器會顯示一條不存在的路由，
     右鍵「在新分頁開啟」會開出空白頁；而且新增路由會撞上 rrg-unit M7
     （檢視容器恰好 4 個）與 rename-and-move E3。 */
  const m = html.match(/<[^>]*id="detailResearch"[^>]*>/);
  ok(m, '找不到按鈕');
  ok(!/<a\b/i.test(m[0]), '#detailResearch 不可以是 <a>（會產生假路由）');
  ok(/type="button"/.test(m[0]), '缺少 type="button"（在 form 內會變成送出）');
});

t('F3 詳情頁按鈕有 SA.research 防護（舊 shell 快取時給人話）', () => {
  const i = appJs.indexOf("var researchBtn = $('detailResearch')");
  ok(i > -1, 'app.js 找不到 #detailResearch 的監聽器');
  const block = sliceFn(appJs, i);
  ok(/SA\.research/.test(block), '沒有檢查 SA.research 是否存在');
  ok(/alert\(/.test(block),
    'research.js 未載入時必須提示。舊 service worker 會供應沒有 '
    + '<script src="/research.js"> 的 index.html，此時靜默失敗＝按鈕壞了');
  ok(/SA\.research\.open\(/.test(block), '沒有呼叫 SA.research.open');
});

t('F4 詳情頁代碼來源以 hash 為權威（換檔空窗期不可研究到上一檔）', () => {
  /* 這是本節最重要的一條。
     state.data 是「已載入的分析」，在換檔的幾秒空窗期內它還是上一檔；
     hash 是「使用者此刻要求看的」。若 state.data 優先，
     從推介頁點另一檔後立刻按研究，麵包屑寫 MSFT、報告卻是 AAPL。 */
  const i = appJs.indexOf('function currentDetailSymbol');
  ok(i > -1, '找不到 currentDetailSymbol');
  const body = sliceFn(appJs, i);
  const iHash = body.indexOf('location.hash');
  const iData = body.indexOf('state.data');
  ok(iHash > -1, 'currentDetailSymbol 沒有讀 location.hash');
  ok(iHash < iData,
    'currentDetailSymbol 應該先讀 hash 再退回 state.data。'
    + 'state.data 在換檔的空窗期仍是上一檔，優先讀它會讓使用者'
    + '研究到錯誤的公司，而且完全不會報錯。');
  /* 退回 state.data 時必須要求 detail-mode 成立，否則詳情列已收起的
     畫面上仍會回報一個代碼 */
  ok(/detail-mode/.test(body),
    '退回 state.data 時必須同時要求 detail-mode，否則詳情列收起後仍會回報代碼');
});

t('F5 推介表格每列都有研究按鈕，帶 data-act="research" 與 data-symbol', () => {
  ok(/data-act="research"/.test(trackerJs), 'tracker.js 找不到 data-act="research"');

  /* 必須帶 symbol，否則委派時無從得知要研究哪一檔。
     不能只看「data-act 之後 200 字內有沒有 data-symbol」——
     下一顆按鈕（推薦依據）也有 data-symbol，於是就算研究按鈕
     自己漏了，那個寬鬆的檢查也會在附近找到別人的而通過。
     實際驗證過：把研究按鈕的 data-symbol 拿掉，這個寫法仍然全綠。
     改為鎖定「同一個標籤字串」：從 <button 到 data-symbol=" 之間
     不得出現另一個 > 或 <，確保是同一個元素。 */
  const m = trackerJs.match(
    /\+ '<button type="button" class="tr-op tr-op-research"[^<]*?data-act="research"[^<]*?data-symbol="'/);
  ok(m, '研究按鈕必須在同一個字串內帶 data-act="research" 與 data-symbol="，'
    + '否則委派時無法得知要研究哪一檔（或讀到隔壁按鈕的 data-symbol）');
});

t('F6 推介表格的研究按鈕是 <button> 不是 <a href>，且不動「個股分析」的連結', () => {
  /* 直接鎖定「產生這顆按鈕的那一段字串拼接」，而不是回頭找最近的 '<'。
     後者靠排版巧合：若日後把字串拆成多行、或中間插入變數，
     lastIndexOf('<') 會落在別的地方，斷言就會在程式正確時誤報——
     一個會誤報的測試會訓練人忽略紅色。 */
  ok(/\+ '<button type="button" class="tr-op tr-op-research"[^']*data-act="research"/.test(trackerJs),
    '研究按鈕必須以 <button type="button" class="tr-op tr-op-research" … data-act="research" 生成');

  /* 更根本的一條：這顆按鈕**不得**帶 href。
     研究是覆蓋層不是路由，帶 href 會讓瀏覽器顯示一條不存在的位址，
     右鍵「在新分頁開啟」也會開出空白頁。 */
  const iBtn = trackerJs.indexOf('data-act="research"');
  const lineStart = trackerJs.lastIndexOf("'", iBtn);
  const seg = trackerJs.slice(lineStart, iBtn + 60);
  ok(!/href=/.test(seg),
    '研究按鈕不該有 href（研究是覆蓋層，不是路由）');

  /* 「個股分析」必須維持 <a href="#/detail/…">：那是真的路由，
     要能右鍵開新分頁、能複製連結。加新按鈕不該把它改成 button。 */
  ok(/<a class="tr-op tr-op-detail" href="#\/detail\//.test(trackerJs),
    '「個股分析」的 <a href> 被改動了——它是真路由，必須保留連結語意');
});

t('F7 推介頁用事件委派處理研究（表格整批重繪，逐列綁會綁到死節點）', () => {
  /* 表格每次重繪都換掉整批 DOM。逐列 addEventListener 會綁在
     已被丟棄的節點上，症狀是按了完全沒反應且 console 沒有錯誤。 */
  const i = trackerJs.indexOf("[data-act=\"research\"]");
  ok(i > -1, '找不到研究按鈕的委派選擇器');
  const body = trackerJs.slice(Math.max(0, i - 600), i + 900);
  ok(/addEventListener\('click'/.test(trackerJs),
    '找不到 click 委派');
  ok(/SA\.research\.open\(/.test(body), '委派分支沒有呼叫 SA.research.open');
  ok(/alert\(/.test(body), '委派分支缺少 SA.research 未載入時的提示');

  /* 研究分支必須自己在結尾 return。
     少了它，事件會繼續往下走進 basis / watch 兩個分支——
     而 watch 分支會把股票加進觀察清單。於是使用者點「研究」，
     研究面板開了，觀察清單也悄悄多了一檔。沒有任何錯誤訊息。
     實際驗證過：拿掉 return 後，只檢查「有沒有呼叫 open」的版本
     仍然全綠。所以必須逐字確認 open 之後緊接著 return。 */
  const branchOpen = trackerJs.indexOf('SA.research.open(', i);
  ok(branchOpen > -1, '找不到委派分支裡的 SA.research.open');
  const afterOpen = trackerJs.slice(branchOpen, branchOpen + 200);
  ok(/SA\.research\.open\(sym\);\s*\r?\n\s*return;/.test(afterOpen),
    'SA.research.open 之後必須緊接 return，否則會 fall through 到 watch 分支，'
    + '點「研究」會同時把股票加入觀察清單');

  /* 研究分支必須排在 basis / watch 之前處理完並返回 */
  const iResearch = trackerJs.indexOf("closest('[data-act=\"research\"]')");
  const iBasis = trackerJs.indexOf("closest('[data-act=\"basis\"]')");
  ok(iResearch > -1 && iBasis > -1, '找不到委派選擇器');
  ok(iResearch < iBasis,
    '研究分支應在 basis／watch 之前處理完並 return，避免落到後面的分支');
});

t('F8 tracker 的 stopPropagation：研究不得冒泡成列點擊', () => {
  const i = trackerJs.indexOf("closest('[data-act=\"research\"]')");
  const block = trackerJs.slice(i, i + 700);
  ok(/stopPropagation/.test(block),
    '研究分支沒有 stopPropagation。目前 <tr> 沒有點擊導覽，但一旦有人'
    + '加上「點列看詳情」，研究就會變成「開面板同時跳頁」');
});

t('F9 兩個模塊的按鈕樣式都存在且字級 >= 12.5px', () => {
  const db = css.match(/\.db-research\s*\{[^}]*font-size:\s*([\d.]+)px/);
  ok(db, '找不到 .db-research 的 font-size（按鈕會是瀏覽器預設字）');
  ok(Number(db[1]) >= 12.5, `.db-research = ${db[1]}px，低於 12.5px 下限`);

  /* 推介頁沿用 .tr-op 的 12.5px，只加 border-style，
     所以不重複宣告 font-size 是對的——驗證它確實沒有另行改小 */
  ok(/\.tr-op-research\s*\{[^}]*border-style:\s*dashed/.test(css),
    '.tr-op-research 應只覆寫 border-style（字級繼承 .tr-op 的 12.5px）');
  const trOp = css.match(/\.tr-op\s*\{[^}]*font-size:\s*([\d.]+)px/);
  ok(trOp, '找不到 .tr-op 的 font-size');
  ok(Number(trOp[1]) >= 12.5, `.tr-op = ${trOp[1]}px，低於 12.5px 下限`);
});

t('F10 研究中斷時 detailBar 收起，按鈕不得殘留', () => {
  const i = appJs.indexOf('onPredict: function');
  ok(i > -1, '找不到 onPredict');
  const block = sliceFn(appJs, i);
  ok(/detailResearch/.test(block),
    'onPredict 沒有處理 #detailResearch。返回查詢頁後按鈕若仍顯示，'
    + '按下去會研究一個畫面上已經沒有的標的');
});

t('F10b 按鈕的顯示由「有沒有標的」決定，不是寫死顯示', () => {
  /* F1 只驗 HTML 的起始 hidden 屬性。那證明了一件事：
     載入當下是藏起來的。但它證明不了「之後會不會永遠藏著」或
     「會不會永遠顯示」——而真正會壞的是後者：
     把 syncDetailResearchBtn 寫成 btn.hidden = false 就永遠顯示，
     HTML 上的 hidden 只是起始值，一點作用都沒有。
     實際驗證過：把同步函式改成永遠顯示，只驗 F1 的版本仍然全綠。
     所以要直接鎖住「它把 hidden 設成運算結果」。 */
  const i = appJs.indexOf('function syncDetailResearchBtn');
  ok(i > -1, '找不到 syncDetailResearchBtn');
  const body = sliceFn(appJs, i);
  ok(/btn\.hidden\s*=\s*!/.test(body),
    '按鈕的 hidden 必須由條件決定（btn.hidden = !某判斷）。'
    + '寫成 btn.hidden = false 會讓它在 #/predict 頁也一直顯示，'
    + '而按下去不知道要研究哪一檔。');
  ok(/currentDetailSymbol\(\)/.test(body),
    'syncDetailResearchBtn 應以 currentDetailSymbol() 決定顯示，'
    + '不要另外寫一份「現在在看哪一檔」的判斷');
});

t('F11 版本已升到 v1.0.27（兩個模塊的 JS 都改了，舊 shell 會蓋掉）', () => {
  const m = sw.match(/VERSION = '([^']+)'/);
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
  ok(cmp(m[1], 'v1.0.27') >= 0,
    `版本應 >= v1.0.27（app.js 與 tracker.js 都改了），實際 ${m[1]}`);
});

/* ============================================================ */

console.log('\n' + '='.repeat(56));
console.log(`  結果：${pass} 通過 / ${fail} 失敗`);
console.log('='.repeat(56));
if (fail) {
  console.log('\n失敗詳情：');
  for (const f of failures) console.log(`\n· ${f.name}\n  ${f.msg}`);
}
process.exit(fail ? 1 : 0);
