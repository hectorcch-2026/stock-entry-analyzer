#!/usr/bin/env node
'use strict';

/**
 * 市場環境區塊 — 前端渲染測試（全離線、零依賴）
 * ================================================
 *
 * ── 為什麼要專門測「渲染」而不只測判定 ────────────────────
 *
 * 判定正確但畫面不顯示，對使用者而言等於沒做。而這一塊特別容易
 * 靜默失效，因為它的可見性是三段的 AND：
 *
 *   1. 後端有把 marketRegime 放進 stats
 *   2. #screenRegimeWrap 有 hidden=false
 *   3. 文字有塞進 pill / sub / detail / hint
 *
 * 任何一段斷了，使用者看到的都是「這頁沒有這個功能」——
 * 沒有錯誤、沒有警告、也沒有測試會紅。所以這裡直接跑真實的
 * screen.js，並斷言最終寫進去的內容。
 *
 * ── 為什麼要載入 common.js ──────────────────────────────
 * screen.js 的開頭 `var fmt = SA.fmt ...` 在載入時就求值，
 * SA 不存在會直接拋錯。真實頁面的載入順序是 common.js → screen.js，
 * 這裡照抄，才能測到真正的路徑而不是一個簡化過的假版本。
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

/** 最小 DOM shim：只實作 screen.js 真正用到的那幾個屬性 */
function makeEl(id) {
  return {
    id,
    hidden: false,
    textContent: '',
    className: '',
    innerHTML: '',
    value: '',
    style: {},
    children: [],
    setAttribute() {},
    getAttribute() { return null; },
    appendChild(c) { this.children.push(c); return c; },
    removeChild() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
  };
}

/**
 * 建立一個乾淨的執行環境，載入 common.js + screen.js。
 * 每次呼叫都重新建立，避免測試之間互相污染（同一個元素被前一個
 * 測試寫過，會讓後面的斷言看起來通過但其實是殘留值）。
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
  /*
   * ── window 必須就是 global 本身 ─────────────────────────
   *
   * common.js 的結尾是 `(function (global) { ... })(window)`，
   * 裡面寫 `global.SA = SA`。在瀏覽器裡 window 就是全域物件，
   * 所以這一行等於「建立一個全域 SA」，之後 screen.js 才能直接用
   * 裸名 `SA` 取用。
   *
   * 第一版把 window 寫成一個獨立物件，於是 SA 只掛在
   * sandbox.window 上、沒有掛到全域 → screen.js 載入時就
   * `SA is not defined`。
   *
   * 這不是測試寫錯而已——它正好證明**裸名解析走的是全域物件**，
   * 所以在 shim 裡也必須讓 window === global，否則測到的
   * 是一個瀏覽器不會出現的環境，測了也不算數。
   */
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.top = sandbox;
  sandbox.parent = sandbox;

  const ctx = vm.createContext(sandbox);

  /* 依真實載入順序：common.js 先（提供 SA），再 screen.js */
  const commonSrc = fs.readFileSync(path.join(ROOT, 'public', 'common.js'), 'utf8');
  let screenSrc = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');

  /*
   * ── 為什麼要在載入前注入一行測試鉤子 ──────────────────────
   *
   * screen.js 是一個完全封閉的 IIFE `(function(){ ... })()`，
   * 不掛任何東西到 window 上。這在正式環境是好事（不污染全域），
   * 但測試就只能靠 grep 原始碼來「假裝驗證」——而 grep 到
   * `pill.className = ...` 並不等於按下按鈕後 pill 真的變色。
   *
   * 這裡在 IIFE 的收尾之前注入一行，把 renderRegime 交出來，
   * 就能呼叫**真正的渲染函式**並斷言真正寫進 DOM 的值。
   * 注入的字串在正式檔案裡不存在，所以不影響部署產物；
   * 而一旦 renderRegime 被改名或刪除，注入後的程式會解析失敗，
   * A1 會立刻變紅——這正是我們要的。
   */
  const EXPOSE = '\n  globalThis.__renderTest = { renderRegime: renderRegime, renderResult: renderResult };\n';
  const tail = /\}\)\(\);\s*$/;
  assert.ok(tail.test(screenSrc), 'screen.js 應以 })(); 收尾，否則無法注入測試鉤子');
  screenSrc = screenSrc.replace(tail, EXPOSE + '})();\n');

  vm.runInContext(commonSrc, ctx, { filename: 'common.js' });
  vm.runInContext(screenSrc, ctx, { filename: 'screen.js' });

  return { els, getEl, sandbox };
}

console.log('\n=== A 載入 ===\n');

t('A1 common.js + screen.js 依真實順序載入不拋錯', () => {
  /*
   * 這一條看似廢話，實測價值很高：screen.js 在**載入時**就求值
   * `SA.fmt` 等，任何一個 SA 方法被改名，這裡會立刻紅，
   * 而不是等到使用者按下篩選才發現整個頁面不動。
   */
  const { sandbox } = boot();
  assert.strictEqual(typeof sandbox.SA, 'object', 'window.SA 應存在');
  assert.ok(sandbox.SA.fmt, 'SA.fmt 應存在');
});

t('A2 區塊元素存在於 public/index.html', () => {
  /*
   * screen.js 的 renderRegime 開頭是 `var wrap = $('screenRegimeWrap');
   * if (!wrap) return;`——元素不存在時它會**安靜地**什麼都不做。
   * 這種「靜默提前 return」是最容易漏掉的失效模式，
   * 所以在原始碼層面確認 id 有被寫進 HTML。
   */
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  for (const id of [
    'screenRegimeWrap', 'screenRegimeSub',
    'screenRegimePill', 'screenRegimeDetail', 'screenRegimeHint',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 id="${id}"`);
  }
});

t('A3 市場環境區塊排在資格漏斗之前', () => {
  /*
   * 順序是設計的一部分，不是排版偏好：先看環境、再看本輪結果，
   * 才符合因果。若把 regime 放到漏斗之後，使用者會先看到
   * 「500 檔只剩 3 檔」的挫折，才被告知「因為市場在空頭」——
   * 同一份資訊，順序不同，結論的體感完全不同。
   */
  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const iRegime = html.indexOf('id="screenRegimeWrap"');
  const iFunnel = html.indexOf('id="screenFunnel"');
  assert.ok(iRegime > 0 && iFunnel > 0, '兩個區塊都應存在');
  assert.ok(iRegime < iFunnel, 'regime 必須在漏斗之前');
});

console.log('\n=== B 渲染內容 ===\n');

t('B1 多頭：實際渲染後 pill 文字與 tone 類別都要正確', () => {
  /*
   * 這一條測**真正的 renderRegime**，不是 grep 原始碼。
   *
   * 差別很重要：grep 只能證明「程式碼裡有寫 pill.className = ...」，
   * 但 r.tone 拼錯、label 忘記取、元素 id 打錯，grep 全都會通過。
   * 直接跑一次、然後讀那個 DOM 元素的值，才是使用者真正會看到的東西。
   */
  const { getEl, sandbox } = boot();

  const err = (() => {
    try {
      sandbox.__renderTest.renderRegime({
        marketRegime: {
          key: 'bull', label: '多頭', tone: 'good',
          benchmark: 'SPY', applied: false,
          detail: '指數 600.00，200 日均線 550.00（高於 9.1%）',
          hint: '指數在長期均線之上且均線上揚，個股突破的成功率較高',
        },
      });
      return null;
    } catch (e) { return e; }
  })();
  assert.strictEqual(err, null, `renderRegime 不應拋錯：${err && err.message}`);

  const wrap = getEl('screenRegimeWrap');
  assert.strictEqual(wrap.hidden, false, '多頭時區塊應顯示');

  const pill = getEl('screenRegimePill');
  assert.strictEqual(pill.textContent, '多頭', `pill 文字應為「多頭」，實得「${pill.textContent}」`);
  assert.strictEqual(pill.className, 'regime-pill is-good',
    `pill 類別應為 regime-pill is-good，實得「${pill.className}」`);

  const sub = getEl('screenRegimeSub');
  assert.ok(/SPY/.test(sub.textContent), `副標應含基準 SPY，實得「${sub.textContent}」`);
  assert.ok(/未參與篩選/.test(sub.textContent), `副標應明講未參與篩選，實得「${sub.textContent}」`);

  assert.ok(/600\.00/.test(getEl('screenRegimeDetail').textContent), 'detail 應帶出具體數字');
  assert.ok(/成功率較高/.test(getEl('screenRegimeHint').textContent), 'hint 應顯示');
});

t('B1b 四種 tone 都要渲染出對應的樣式類別', () => {
  /*
   * tone 是資料驅動的。若某一個 tone 因為拼字錯誤而落到 CSS 沒定義的
   * 類別，pill 會變成沒有背景色的裸文字——畫面「看起來像壞掉」，
   * 而且不會有任何錯誤訊息。
   */
  const cases = [
    { key: 'bull', label: '多頭', tone: 'good' },
    { key: 'caution', label: '轉弱', tone: 'warn' },
    { key: 'recovery', label: '復甦', tone: 'warn' },
    { key: 'bear', label: '空頭', tone: 'bad' },
    { key: 'unknown', label: '無法判定', tone: 'muted' },
  ];
  for (const c of cases) {
    const { getEl, sandbox } = boot();
    sandbox.__renderTest.renderRegime({ marketRegime: { ...c, detail: 'x', hint: 'y' } });
    const pill = getEl('screenRegimePill');
    assert.strictEqual(pill.className, 'regime-pill is-' + c.tone,
      `${c.key} 的類別應為 is-${c.tone}，實得「${pill.className}」`);
    assert.strictEqual(pill.textContent, c.label, `${c.key} 文字應為「${c.label}」`);
    assert.strictEqual(getEl('screenRegimeWrap').hidden, false, `${c.key} 應顯示（含 unknown）`);
  }
});

t('B1c 完全沒有 marketRegime 時才隱藏', () => {
  const { getEl, sandbox } = boot();
  getEl('screenRegimeWrap').hidden = false; // 先假裝顯示過
  sandbox.__renderTest.renderRegime({});
  assert.strictEqual(getEl('screenRegimeWrap').hidden, true, '無資料時應隱藏');
});

t('B2 unknown 也必須顯示，不得隱藏', () => {
  /*
   * 這是本區塊最重要的行為約定。
   *
   * 「無法判定」是一個結論，不是「沒有資訊」。若對 unknown 隱藏整塊，
   * 使用者會以為功能不存在；顯示「無法判定 + 原因」，他才知道
   * 是資料問題、而且知道去哪裡查。沉默是最糟的失敗模式。
   *
   * 對應 screen.js：`if (!r || !r.key) { wrap.hidden = true; return; }`
   * 只有在「整個物件不存在」時才隱藏；unknown 是有 key 的合法狀態。
   */
  const src = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');
  assert.ok(/if \(!r \|\| !r\.key\) \{[\s\S]{0,80}wrap\.hidden = true/.test(src),
    '只在 marketRegime 完全缺失時隱藏');
  assert.ok(!/r\.key === 'unknown'[\s\S]{0,40}hidden = true/.test(src),
    'unknown 不得被特殊處理成隱藏');
});

t('B3 必須明講「未參與篩選」', () => {
  /*
   * 少了這句話，看畫面的人會合理假設「這個 regime 把某些股票擋掉了」。
   * 它其實完全沒有影響通過名單。把「這個資訊沒有作用」明寫出來，
   * 比讓人去讀程式碼確認可靠。
   */
  const src = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');
  assert.ok(/僅供參考，未參與篩選/.test(src), '副標應明講未參與篩選');
});

t('B4 renderRegime 不可被漏斗的提前 return 影響', () => {
  /*
   * renderFunnel 開頭有 `if (!f || !f.universe) { hide; return; }`。
   * 若把 regime 併進那個函式，一旦漏斗資料缺失（預算用盡、跑了 0 檔），
   * regime 也會跟著消失——但 regime 是獨立於篩選結果的資訊。
   *
   * 測法：確認 renderRegime 是一個獨立函式，且在 renderResult 中
   * **先於** renderFunnel 被呼叫。
   */
  const src = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');
  assert.ok(/function renderRegime\(/.test(src), 'renderRegime 應為獨立函式');
  const iCall = src.indexOf('renderRegime(st)');
  const iFunnel = src.indexOf('renderFunnel(st)');
  assert.ok(iCall > 0, 'renderResult 應呼叫 renderRegime');
  assert.ok(iCall < iFunnel, 'renderRegime 應在 renderFunnel 之前呼叫');
});

console.log('\n=== B2 建議倉位（regimeAdvice）===\n');

t('B5 有 regimeAdvice 時，副標改說「只用於建議倉位」', () => {
  /*
   * ── 為什麼這句話非改不可 ─────────────────────────────────
   *
   * 舊文案是「僅供參考，未參與篩選」。2026-11 之後 regime 開始影響
   * **建議股數**（regimeAdvice → positionSize 的 riskPct）。
   * 若文案還停在「僅供參考」，那句話就不再是保守的描述，而是**錯的**：
   * 它明明影響了部位大小。
   *
   * 但也不能改口成「會影響篩選」——它確實不否決任何標的。
   * 所以正確的表述是同時講清楚作用範圍：不影響名單、只影響倉位。
   * 這兩件事必須都在，缺一句就會誤導到相反的方向。
   */
  const { getEl, sandbox } = boot();
  sandbox.__renderTest.renderRegime({
    marketRegime: {
      key: 'caution', label: '轉弱', tone: 'warn',
      benchmark: 'SPY', detail: '指數 600.00', hint: '均線走平',
    },
    regimeAdvice: {
      multiplier: 0.5, riskPct: 0.5, label: '減半部位',
      reason: '指數雖在均線之上，但均線走平或下彎',
      baseRiskPct: 1, effectiveRiskPct: 0.5,
    },
  });
  const sub = getEl('screenRegimeSub').textContent;
  assert.ok(/不影響名單/.test(sub), `副標應明講不影響名單，實得「${sub}」`);
  assert.ok(/只用於建議倉位/.test(sub), `副標應明講作用於倉位，實得「${sub}」`);
  assert.ok(!/僅供參考/.test(sub),
    `有 regimeAdvice 時不得再說「僅供參考」——它確實影響了股數，實得「${sub}」`);
});

t('B6 建議風險必須給出可執行的數字（含基準 × 倍率）', () => {
  /*
   * 「減半」還要自己換算成 0.5% —— 而換算正是出錯的地方。
   * 使用者要的是「這筆該用多少 %」，不是形容詞。
   * 同時要揭露基準與倍率，否則那個 0.5% 是憑空出現的。
   */
  const { getEl, sandbox } = boot();
  sandbox.__renderTest.renderRegime({
    marketRegime: { key: 'caution', label: '轉弱', tone: 'warn', detail: 'x', hint: 'y' },
    regimeAdvice: {
      multiplier: 0.5, riskPct: 0.5, label: '減半部位',
      reason: '均線走平', baseRiskPct: 1, effectiveRiskPct: 0.5,
    },
  });
  const hint = getEl('screenRegimeHint').textContent;
  assert.ok(/建議單筆風險 0\.5%/.test(hint), `應給出 0.5% 這個可執行數字，實得「${hint}」`);
  assert.ok(/基準 1%/.test(hint), `應揭露基準，實得「${hint}」`);
  assert.ok(/× 0\.5/.test(hint), `應揭露倍率，實得「${hint}」`);
  assert.ok(/均線走平/.test(hint), `應說明原因，實得「${hint}」`);
});

t('B7 unknown 的建議必須是「不調整」，不得是 0%', () => {
  /*
   * 這是本區塊第二重要的行為（第一重要的是 unknown 不隱藏）。
   *
   * 缺資料 → 倍率 0 → 建議風險 0% → 股數 0。
   * 使用者會讀成「系統叫你今天不要買」。但真相是「我們的資料源掛了」，
   * 那是我們的問題，不是市場的判斷。把上游失敗偽裝成市場結論，
   * 是最不該出現的一種錯誤。
   */
  const { getEl, sandbox } = boot();
  const adv = require(path.join(ROOT, 'lib', 'gate.js')).regimeAdvice({ key: 'unknown' }, 1);
  assert.strictEqual(adv.multiplier, 1, `unknown 的倍率應為 1，實得 ${adv.multiplier}`);
  assert.strictEqual(adv.riskPct, 1, `unknown 的建議風險應維持基準 1%，實得 ${adv.riskPct}`);

  sandbox.__renderTest.renderRegime({
    marketRegime: { key: 'unknown', label: '無法判定', tone: 'muted', detail: 'SPY 取數失敗', hint: '' },
    regimeAdvice: { ...adv, baseRiskPct: 1, effectiveRiskPct: 1 },
  });
  const hint = getEl('screenRegimeHint').textContent;
  assert.ok(/建議單筆風險 1%/.test(hint), `unknown 時不應把風險降到 0，實得「${hint}」`);
  assert.ok(!/建議單筆風險 0%/.test(hint), 'unknown 不得建議 0% 風險');
  assert.strictEqual(getEl('screenRegimeWrap').hidden, false, 'unknown 仍須顯示');
});

t('B8 沒有 regimeAdvice（舊快照 / 舊 API）時要退回「僅供參考」', () => {
  /*
   * 舊快照裡沒有這個欄位。若強制顯示「建議單筆風險 X%」，
   * 那個 X 會是 undefined 或 NaN —— 畫面上出現「建議單筆風險 undefined%」，
   * 比什麼都不說更糟。
   * 所以兩個欄位都缺時，必須完整退回舊文案，一個字都不能殘留。
   */
  const { getEl, sandbox } = boot();
  sandbox.__renderTest.renderRegime({
    marketRegime: { key: 'bull', label: '多頭', tone: 'good', benchmark: 'SPY', detail: 'x', hint: 'y' },
  });
  const sub = getEl('screenRegimeSub').textContent;
  const hint = getEl('screenRegimeHint').textContent;
  assert.ok(/僅供參考，未參與篩選/.test(sub), `缺 regimeAdvice 時應退回舊文案，實得「${sub}」`);
  assert.ok(!/建議單筆風險/.test(hint), `缺 regimeAdvice 時不得出現建議風險，實得「${hint}」`);
  assert.ok(!/undefined|NaN/.test(sub + hint), `畫面出現 undefined/NaN：「${sub}｜${hint}」`);
});

console.log('\n=== C 樣式 ===\n');
t('C1 四種 tone 的樣式類別都有定義（且必須是完整選擇器）', () => {
  /*
   * tone 值是資料驅動的（來自 lib/regime.js 的 REGIMES）。
   * 樣式若缺一類，該狀態會渲染成沒有背景色的裸文字——
   * 看起來像壞掉，而且不會有任何錯誤。
   *
   * ── 為什麼不能用 includes() 判斷 ──────────────────────
   * 第一版寫 `css.includes('.regime-pill.is-' + tone)`。
   * 但把選擇器改成 `.regime-pill.is-goodX` 之後，測試仍然是綠的——
   * 因為 `.regime-pill.is-good` 是 `.regime-pill.is-goodX` 的子字串。
   * 而 is-goodX 在 CSS 裡對應不到任何元素，pill 會變成裸文字，
   * 也就是說測試在最需要它的情況下失效了。
   *
   * mutation 測出來之後改成「選擇器後面必須接 { 或空白或逗號」，
   * 這樣 is-goodX 就不再被視為定義。
   */
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  for (const tone of ['good', 'warn', 'bad', 'muted']) {
    const re = new RegExp(`\\.regime-pill\\.is-${tone}(?![\\w-])`);
    assert.ok(re.test(css), `styles.css 缺少完整的 .regime-pill.is-${tone} 規則`);
  }
});

t('C2 用到的 CSS 變數必須真的存在', () => {
  /*
   * 這個專案踩過一次：寫了 var(--ok)、var(--ok-soft)、var(--chip-bg)，
   * 三個都沒定義過。因為有給 fallback，畫面「看起來還行」，
   * 但那意味著實際顏色是 fallback 而不是設計意圖——而設計意圖
   * 才是「紅漲綠跌」這類約定能被正確表達的地方。
   *
   * 這裡把 regime 相關規則裡出現的所有 var() 抽出來，逐一確認
   * 有 --xxx: 的定義。
   */
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  const defined = new Set();
  const defRe = /(--[a-zA-Z0-9-]+)\s*:/g;
  let m;
  while ((m = defRe.exec(css))) defined.add(m[1]);

  const regimeBlocks = css.match(/\.regime-[^{]*\{[^}]*\}/g) || [];
  assert.ok(regimeBlocks.length > 0, '應找到 regime 相關規則');

  const used = new Set();
  for (const b of regimeBlocks) {
    const varRe = /var\((--[a-zA-Z0-9-]+)/g;
    let v;
    while ((v = varRe.exec(b))) used.add(v[1]);
  }
  for (const name of used) {
    assert.ok(defined.has(name), `使用了未定義的 CSS 變數 ${name}`);
  }
});

t('C3 可見文字不得小於 12.5px', () => {
  /*
   * 12.5px 是本專案對「表格與說明文字」的下限共識。
   * 低於這個尺寸在 1080p 上會讓中文筆畫糊在一起。
   */
  const css = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
  const blocks = css.match(/\.regime-(pill|detail|line)[^{]*\{[^}]*\}/g) || [];
  assert.ok(blocks.length > 0, '應找到 regime 樣式規則');
  for (const b of blocks) {
    const fm = b.match(/font-size:\s*([0-9.]+)px/);
    if (fm) {
      assert.ok(parseFloat(fm[1]) >= 12.5,
        `字級 ${fm[1]}px 小於 12.5px：${b.slice(0, 60).replace(/\s+/g, ' ')}`);
    }
  }
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
