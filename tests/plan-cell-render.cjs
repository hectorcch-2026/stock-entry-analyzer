#!/usr/bin/env node
'use strict';

/**
 * 「部位 / 目標」欄 — 前端渲染測試（全離線、零依賴）
 * ================================================
 * 執行：node tests/plan-cell-render.cjs
 *
 * ── 為什麼這一欄特別需要測渲染 ────────────────────────────
 *
 * 這一欄的資訊全部來自後端算好的 r.position / r.exitPlan，
 * 前端只負責排版。這代表它有**兩種完全不同**的失效方式，
 * 而且兩種都不會拋錯、不會報警、既有測試也不會紅：
 *
 *   ① 欄位名不一致（後端給 shares，前端讀 share）
 *      → 每一列都渲染成「—」。畫面看起來像「這批股票都不適合」，
 *        但實際上是接線斷了。而我原本的測試全部在後端跑，
 *        完全測不到這件事。
 *
 *   ② 排版退化（缺值渲染成空白）
 *      → 空白會被讀成「0 股」。那是與事實相反的結論：
 *        空白代表「沒有計算」，0 股代表「算出來不該買」。
 *
 * 所以這支測試做兩件事：
 *   A 直接餵**真實的 positionSize()/exitPlan() 輸出**給前端渲染，
 *     鎖住前後端的欄位契約（這就是上面 ① 的防線）
 *   B 逐一檢查每一種退化狀態的輸出字串
 *
 * ── 為什麼不開瀏覽器 ─────────────────────────────────────
 * planCell 是純字串函式，沒有 DOM 依賴。載入 vm + 最小 shim 就能
 * 跑真正的程式碼；開 Chromium 只會讓這個測試從 0.2 秒變成 20 秒，
 * 而且它驗的仍然是同一段字串。真正的瀏覽器排版由
 * tests/screen-table-format.cjs 的 B 段負責，兩者分工。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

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

function makeEl(id) {
  return {
    id, hidden: false, textContent: '', className: '', innerHTML: '', value: '',
    style: {}, children: [], dataset: {},
    setAttribute() {}, getAttribute() { return null; },
    appendChild(c) { this.children.push(c); return c; },
    removeChild() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
}

/**
 * 建立乾淨環境，載入 common.js + screen.js，並把 planCell 交出來。
 *
 * 注入方式與 regime-render-unit.cjs 相同（在 IIFE 收尾前插一行），
 * 理由也相同：grep 原始碼只能證明「程式碼裡有這段字串」，
 * 不能證明傳進去的資料會變成正確的 HTML。實際呼叫才有意義。
 */
function boot() {
  const els = Object.create(null);
  const getEl = (id) => (els[id] || (els[id] = makeEl(id)));

  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    document: {
      getElementById: (id) => getEl(id),
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: (tag) => makeEl('new-' + tag),
      addEventListener() {},
      documentElement: makeEl('html'),
      body: makeEl('body'),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: () => new Promise(() => {}),
    setTimeout, clearTimeout, setInterval, clearInterval,
    Math, JSON, Date, Number, String, Boolean, Array, Object, RegExp, Error,
    Map, Set, Promise, Symbol, Infinity, NaN,
    parseInt, parseFloat, isNaN, isFinite,
    encodeURIComponent, decodeURIComponent, encodeURI, decodeURI,
    addEventListener() {},
    location: { search: '', pathname: '/', href: 'http://localhost/' },
    matchMedia: () => ({ matches: false, addListener() {}, addEventListener() {} }),
  };
  /* window 必須就是 global 本身（見 regime-render-unit.cjs 的長註解） */
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.top = sandbox;
  sandbox.parent = sandbox;

  const ctx = vm.createContext(sandbox);

  const commonSrc = fs.readFileSync(path.join(ROOT, 'public', 'common.js'), 'utf8');
  let screenSrc = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');

  const EXPOSE = '\n  globalThis.__renderTest = { planCell: planCell, renderResult: renderResult };\n';
  const tail = /\}\)\(\);\s*$/;
  assert.ok(tail.test(screenSrc), 'screen.js 應以 })(); 收尾，否則無法注入測試鉤子');
  screenSrc = screenSrc.replace(tail, EXPOSE + '})();\n');

  vm.runInContext(commonSrc, ctx, { filename: 'common.js' });
  vm.runInContext(screenSrc, ctx, { filename: 'screen.js' });

  return { els, getEl, sandbox, planCell: sandbox.__renderTest.planCell };
}

/* 真實的後端模組 —— 用來鎖前後端欄位契約 */
const gate = require(path.join(ROOT, 'lib', 'gate.js'));

const strip = (html) => html.replace(/<[^>]*>/g, '');
/**
 * 取出 title="..." 的內容，並還原 HTML 實體。
 *
 * ── 為什麼要還原，而不是直接比對轉義後的字串 ──────────────
 * 出場規則的觸發條件本身含 `<`（例如「收盤 < 97.50（MA20）」）。
 * esc() 把它轉成 `&lt;` —— 這是**正確且必要**的行為（不轉義就是
 * 屬性注入面，見 C1）。所以測試不能要求原始字串，只能要求
 * 「解碼後等於原字串」。
 *
 * 若這裡改成「原始字串必須出現」，唯一能讓它通過的方法就是
 * 拿掉 esc()，而那會開一個安全洞。測試不該逼出錯誤的修法。
 */
function titleOf(html) {
  const m = html.match(/title="([^"]*)"/);
  if (!m) return '';
  return m[1]
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    /* &amp; 必須最後解，否則 &amp;lt; 會被解成 &lt; 之後又被前一行誤解 */
    .replace(/&amp;/g, '&');
}

console.log('\n=== A 前後端欄位契約 ===\n');

t('A1 真實 positionSize 輸出餵進前端 → 股數看得到（不是「—」）', () => {
  /*
   * 這是本檔最重要的一條。
   *
   * 後端算完 r.position = { shares: 142, ... }，前端讀 pos.shares。
   * 只要任一邊改名（position.share / shares / qty），
   * 所有列都會渲染成「—」，而**後端測試仍然全綠**——
   * 因為後端算得完全正確，只是沒人讀它。
   *
   * 所以這裡刻意不手寫 position 物件，而是呼叫真正的
   * positionSize()，讓欄位名的不一致立刻變成紅燈。
   */
  const { planCell } = boot();
  const pos = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 93 });
  assert.ok(pos && pos.shares === 142, `後端應算出 142 股，實得 ${pos && pos.shares}`);

  const html = planCell({ position: pos, zoneUpper: 100, zoneTarget: 115, targetSource: 'resistance' });
  assert.ok(/class="st-shares"/.test(html), '股數未用 .st-shares 包起來（前端讀不到 shares？）');
  assert.ok(/>142</.test(html), `股數 142 沒有出現，實際輸出：${strip(html)}`);
  assert.ok(!/^—$/.test(strip(html)), '渲染成破折號＝欄位名接不上');
});

t('A2 真實 exitPlan 輸出餵進前端 → 三條規則都進到 tooltip', () => {
  /*
   * 出場規則是這一欄存在的第二個理由。若前端只讀 position 而漏掉
   * exitPlan，畫面上完全看不出來（欄位照樣有股數），
   * 但使用者永遠不知道什麼時候該賣——而「什麼時候賣」正是
   * 本次補上的最大缺口。
   */
  const { planCell } = boot();
  const pos = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 93 });
  const ex = gate.exitPlan({ entry: 100, stop: 93, target: 115, ma20: 97.5 });
  assert.ok(Array.isArray(ex) && ex.length === 3, `出場規則應有 3 條，實得 ${ex && ex.length}`);

  const html = planCell({ position: pos, exitPlan: ex, zoneUpper: 100, zoneTarget: 115, targetSource: 'atr' });
  const tip = titleOf(html);
  for (const r of ex) {
    assert.ok(tip.includes(r.label), `tooltip 缺少規則標題「${r.label}」`);
    assert.ok(tip.includes(r.trigger), `tooltip 缺少觸發條件「${r.trigger}」`);
    assert.ok(tip.includes(r.action), `tooltip 缺少動作「${r.action}」`);
  }
  /* 三條 → 三個【】，確認不是只渲染第一條 */
  assert.strictEqual((tip.match(/【/g) || []).length, 3, '應有 3 條規則，實得 ' + (tip.match(/【/g) || []).length);
});

t('A3 部位金額與帳戶佔比有進 tooltip', () => {
  /* 股數是可執行的，金額是可驗算的。少了金額，使用者無法
     判斷這筆部位是否超過他的實際可用資金。 */
  const { planCell } = boot();
  const pos = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 93 });
  const html = planCell({ position: pos, zoneUpper: 100, zoneTarget: 115, targetSource: 'atr' });
  const tip = titleOf(html);
  assert.ok(/\$14,200/.test(tip), `tooltip 應含部位金額 $14,200，實得「${tip}」`);
  assert.ok(/14\.2%/.test(tip), `tooltip 應含帳戶佔比 14.2%，實得「${tip}」`);
  assert.ok(/每股風險 \$7/.test(tip), `tooltip 應含每股風險，實得「${tip}」`);
});

console.log('\n=== B 退化狀態 ===\n');

t('B1 沒有 position 時顯示「—」，不得空白、不得 0', () => {
  /*
   * 空白會被讀成 0 股，0 股則是「算出來不值得買」。
   * 兩者都是結論，而事實是「這檔沒有算」——三者必須在畫面上可分。
   */
  const { planCell } = boot();
  const html = planCell({ zoneUpper: 100, zoneTarget: 115, targetSource: 'atr' });
  assert.ok(html.includes('—'), `缺值應顯示破折號，實得「${strip(html)}」`);
  assert.ok(!/st-shares/.test(html), '沒有部位時不該出現 .st-shares（會被讀成 0 股）');
});

t('B2 0 股要用灰色 .is-zero，且說明是預算不足', () => {
  /*
   * 0 股不是「這檔不好」，是「風險預算買不起 1 股」。
   * 用紅色會讓它被讀成負面評價；用空白則會被讀成漏資料。
   * 所以：灰色 + 明確文字 + tooltip 說明原因。
   */
  const { planCell } = boot();
  /* 停損距離 30 元、預算 1000 元 → 33 股；再用極小預算逼出 0 股 */
  const pos = gate.positionSize({ equity: 10000, riskPct: 0.1, entry: 500, stop: 400 });
  assert.ok(pos && pos.shares === 0, `應算出 0 股，實得 ${pos && pos.shares}`);
  const html = planCell({ position: pos, zoneUpper: 500, zoneTarget: 700, targetSource: 'atr' });
  assert.ok(/st-shares is-zero/.test(html), '0 股未套用 .is-zero（會被誤讀成負面評價）');
  assert.ok(/>0</.test(html), '0 股沒有顯示數字 0');
  assert.ok(/風險預算不足以買進 1 股/.test(titleOf(html)), '0 股沒有說明原因');
});

t('B3 目標價的來源標籤要分得出來（壓力位 / ATR×3）', () => {
  /*
   * 目標價是本次改動的核心：ATR×3 當下限，壓力位更遠才採用。
   * 使用者一定會問「這個目標怎麼來的」，所以標籤不能省。
   * 若兩者渲染成同一個字串，使用者就無從判斷這個數字可不可信。
   */
  const { planCell } = boot();
  const pos = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 93 });

  const hRes = planCell({ position: pos, zoneUpper: 100, zoneTarget: 115, targetSource: 'resistance' });
  const hAtr = planCell({ position: pos, zoneUpper: 100, zoneTarget: 121, targetSource: 'atr' });

  assert.ok(hRes.includes('壓力位'), `targetSource=resistance 應標「壓力位」，實得「${strip(hRes)}」`);
  assert.ok(hAtr.includes('ATR×3'), `targetSource=atr 應標「ATR×3」，實得「${strip(hAtr)}」`);
  assert.ok(!hAtr.includes('壓力位'), 'atr 來源不得誤標為壓力位');
  assert.ok(/12?1\.00/.test(strip(hAtr)), `目標價數字應出現，實得「${strip(hAtr)}」`);
});

t('B4 目標價缺值時不留半截標籤', () => {
  /* 若 zoneTarget 是 null 卻仍印出「ATR×3」，使用者會看到一個
     沒有數字的來源說明——那比什麼都不印更令人困惑。 */
  const { planCell } = boot();
  const html = planCell({ zoneUpper: 100, targetSource: 'atr' });
  assert.ok(!/ATR×3/.test(html), '沒有目標價卻印出來源標籤');
  assert.ok(!/壓力位/.test(html), '沒有目標價卻印出來源標籤');
});

t('B5 受部位上限壓縮時要講', () => {
  /*
   * 停損很窄 → 算出來的股數會超過帳戶可承受的部位。
   * 被上限壓縮代表人為干預，必須明講；否則使用者會以為
   * 那就是「1% 風險」算出來的結果，而實際風險其實更低。
   */
  const { planCell } = boot();
  const pos = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 99.5 });
  assert.ok(pos && pos.capped === true, '此情境應觸發部位上限');
  const html = planCell({ position: pos, zoneUpper: 100, zoneTarget: 130, targetSource: 'atr' });
  assert.ok(/已受部位上限壓縮/.test(titleOf(html)), `未說明部位被上限壓縮，tooltip＝「${titleOf(html)}」`);
});

t('B6 完全沒有可渲染內容時仍是合法 HTML（不可拋錯）', () => {
  /* 後端若整批缺欄位（舊快照），planCell 會被呼叫到 r = {}。
     拋錯會讓整個 renderResult 中斷 → 整張表變空白，
     而且錯誤會出現在 console 而不是畫面上。 */
  const { planCell } = boot();
  for (const bad of [{}, null, undefined, { position: null, zoneTarget: null }]) {
    const html = planCell(bad);
    assert.strictEqual(typeof html, 'string', `planCell(${JSON.stringify(bad)}) 應回傳字串`);
    assert.ok(html.includes('st-plan-wrap'), '應仍包在 .st-plan-wrap 內（維持欄位寬度）');
  }
});

console.log('\n=== C 安全性與整合 ===\n');

t('C1 tooltip 內容必須轉義（不得讓股票名稱或註記注入屬性）', () => {
  /*
   * tooltip 被放進 title="..." 屬性。若內容含雙引號而未轉義，
   * 屬性會提早結束，剩下的字串變成新的 HTML 屬性——
   * 這是一個真實的注入面。這裡用帶引號與尖括號的字串驗證。
   */
  const { planCell } = boot();
  const html = planCell({
    position: gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 93 }),
    zoneUpper: 100, zoneTarget: 115, targetSource: 'atr',
    exitPlan: [{ key: 'x', label: 'bad" onmouseover="alert(1)', trigger: '<script>', action: 'x' }],
  });
  assert.ok(!/onmouseover="alert/.test(html), '屬性注入：雙引號未被轉義');
  assert.ok(!/<script>/.test(html), '<script> 未被轉義');
  assert.ok(/&quot;/.test(html) || /&#39;/.test(html), '應看到轉義後的引號');
});

t('C2 表格列把這一欄插在盈虧比與判定之間（欄數與表頭一致）', () => {
  /*
   * 表頭多一欄、內容少一欄 → 每一欄配到隔壁的表頭。
   * 這個專案已經踩過一次（版塊欄），成因就是表頭與內容分開維護。
   * 這裡確認 planCell 真的被寫進列裡，而不是只有函式存在。
   */
  const src = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');
  const row = src.slice(src.indexOf("$('screenBody').innerHTML"), src.indexOf('bindRowClicks()'));
  const iRr = row.indexOf('ratioCell(r.rrRatio)');
  const iPlan = row.indexOf('planCell(r)');
  const iVerdict = row.indexOf('verdictPill(r.verdict)');
  assert.ok(iPlan > 0, '列裡沒有 planCell(r)');
  assert.ok(iRr > 0 && iVerdict > 0, '找不到盈虧比或判定欄');
  assert.ok(iRr < iPlan && iPlan < iVerdict, '部位欄必須在盈虧比與判定之間');
  assert.ok(/<td class="num st-plan">/.test(row), '部位欄未套用 st-plan 類別（表頭靠它對齊）');
});

t('C3 表頭有這個欄位，且沒有 data-sort（股數不是品質指標）', () => {
  /*
   * 股數取決於帳戶規模與停損距離，與「這檔股票好不好」無關。
   * 給它一個可點的排序鍵，會讓使用者以為「股數多的比較值得買」。
   */
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const m = html.match(/<th[^>]*class="num st-plan"[^>]*>([\s\S]*?)<\/th>/);
  assert.ok(m, 'index.html 缺少「部位 / 目標」表頭');
  assert.ok(/部位\s*\/\s*目標/.test(m[1]), `表頭文字應為「部位 / 目標」，實得「${m[1].trim()}」`);
  assert.ok(!/data-sort/.test(m[0]), '部位欄不該有 data-sort（股數不是品質指標）');
  assert.ok(!/sort-ind/.test(m[0]), '部位欄不該有排序指示箭頭（沒有 data-sort 卻有箭頭會引誘點擊）');
});

t('C4 前端必須把 equity / riskPct 送進 query', () => {
  /*
   * 股數在後端算（停損距離要用 zoneStop）。若前端沒把帳戶規模送出去，
   * 後端只能用預設 100000，使用者改輸入框完全沒反應——
   * 而且畫面不會報錯，只會一直顯示同一組數字。
   */
  const src = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');
  const readFn = src.slice(src.indexOf('function readForm()'), src.indexOf('function writeForm('));
  assert.ok(/equity:\s*num\('fEquity'/.test(readFn), 'readForm 沒有讀 fEquity');
  assert.ok(/riskPct:\s*num\('fRiskPct'/.test(readFn), 'readForm 沒有讀 fRiskPct');
  const writeFn = src.slice(src.indexOf('function writeForm('), src.indexOf('function toQuery('));
  assert.ok(/fEquity/.test(writeFn), 'writeForm 沒有回填 fEquity（按「重試」會把值洗掉）');
  assert.ok(/fRiskPct/.test(writeFn), 'writeForm 沒有回填 fRiskPct');

  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(/id="fEquity"/.test(html), 'index.html 缺少 fEquity 輸入框');
  assert.ok(/id="fRiskPct"/.test(html), 'index.html 缺少 fRiskPct 輸入框');
  /* 標籤必須講清楚是「帳戶百分比」，否則會被讀成「部位佔比」 */
  assert.ok(/單筆最大虧損（帳戶 %）/.test(html),
    'riskPct 的標籤必須明講「帳戶 %」——誤讀成部位 % 會差 7 倍');
});

console.log('\n=== D 樣式 ===\n');

t('D1 這一欄可見文字一律 ≥ 12.5px', () => {
  /* 12.5px 是本專案對表格文字的下限（見 tests/screen-table-format.cjs A10）。
     這一欄是新加的，不在那支測試的掃描清單裡。 */
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  const blocks = css.match(/\.st-(plan-main|shares|tgt)[^{]*\{[^}]*\}/g) || [];
  assert.ok(blocks.length >= 3, `應找到 3 條樣式規則，實得 ${blocks.length}`);
  for (const b of blocks) {
    const fm = b.match(/font-size:\s*([0-9.]+)px/);
    if (fm) {
      assert.ok(parseFloat(fm[1]) >= 12.5, `字級 ${fm[1]}px 小於 12.5px：${b.slice(0, 50).replace(/\s+/g, ' ')}`);
    }
  }
});

t('D2 .st-shares.is-zero 用灰色而不是紅色', () => {
  /* 0 股是預算不足，不是負面評價。用 --down（綠色）或紅字都會誤導。 */
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  const m = css.match(/\.st-shares\.is-zero\s*\{([^}]*)\}/);
  assert.ok(m, '缺少 .st-shares.is-zero 規則');
  assert.ok(/var\(--text-3\)/.test(m[1]), `0 股應使用次要文字色，實得「${m[1].trim()}」`);
  assert.ok(!/--down|--up/.test(m[1]), '0 股不得使用漲跌色（會被讀成負面評價）');
});

t('D3 用到的 CSS 變數都真的存在', () => {
  /* 本專案踩過 var(--ok) 未定義仍「看起來還行」的坑：
     實際顏色其實是 fallback，設計意圖沒有生效。 */
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  const defined = new Set();
  const defRe = /(--[a-zA-Z0-9-]+)\s*:/g;
  let m;
  while ((m = defRe.exec(css))) defined.add(m[1]);
  const blocks = css.match(/\.st-(plan|shares|tgt)[^{]*\{[^}]*\}/g) || [];
  for (const b of blocks) {
    const varRe = /var\((--[a-zA-Z0-9-]+)/g;
    let v;
    while ((v = varRe.exec(b))) {
      assert.ok(defined.has(v[1]), `使用了未定義的 CSS 變數 ${v[1]}`);
    }
  }
});

t('D4 儲存格有 cursor: help（暗示可以懸停看規則）', () => {
  /*
   * 出場規則藏在 title 裡。若沒有任何視覺暗示，沒有使用者會
   * 想到要去懸停一行數字——那三條規則等於不存在。
   */
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  const m = css.match(/\.st-plan-wrap\s*\{[^}]*\}/);
  assert.ok(m, '缺少 .st-plan-wrap 規則');
  assert.ok(/cursor:\s*help/.test(m[0]), '缺少 cursor: help 提示（tooltip 不會被發現）');
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
