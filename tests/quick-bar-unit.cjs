/**
 * 精簡條件條 ＋ 進階 ▾ 抽屜 — 單元／靜態契約測試（規格 Q4）
 * =================================================================
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * Q4 把「14 欄一長串」的表單拆成「精簡條 ＋ 進階抽屜」。這種重構有
 * 五種會靜默壞掉的方式，而且每一種畫面都看起來正常：
 *
 *   ① 抽屜收合了，但裡面的欄位其實還是可見的（hidden 沒生效）——
 *      使用者看到的是「明明沒展開卻有一堆欄位」，於是精簡完全沒發生。
 *   ② 抽屜展開鈕沒有 aria-expanded / aria-controls——鍵盤與螢幕
 *      閱讀器使用者完全不知道這裡有個可展開的東西。
 *   ③ 「預設策略」只是好看：選了它，欄位沒被套用，或套用了卻
 *      不會因為手動改動而退回「自訂」。後者最惡劣——畫面持續宣稱
 *      一個已經不成立的策略名。
 *   ④ 抽屜裡有非預設值，但沒有徽章提示。使用者改了股價下限、
 *      收合抽屜、隔天再來，完全不知道有一條暗條件在生效。
 *   ⑤ 最重要的：把 #screenBtn / #fMinScore / #fMaxDistAtr / #fLimit
 *      / #fMarket 收進抽屜。這五個是六支既有 e2e 直接 fill/click
 *      的目標，收進去會讓那些測試從「驗行為」退化成「驗可見性」，
 *      而 Playwright 對 hidden 元素 fill 會直接逾時——
 *      表面上「測試紅了」，代價卻是整批驗收邏輯被掏空。
 *
 * ── 為什麼 A 段要「解析 HTML 而不是跑瀏覽器」────────────────
 * ①②⑤ 都是靜態結構事實，不需要真實渲染就能確定。用 Playwright
 * 起一台瀏覽器只為了數 div 的 hidden 屬性，會讓這支測試從「毫秒級、
 * 每次 commit 都跑」變成「十幾秒、只在 E2E 才跑」——而它防的正是
 * 那種「改 HTML 時手滑」的錯誤，必須在最快的循環裡攔下來。
 *
 * ── 為什麼 C/D 段要「從原始碼抽出函式再執行」────────────────
 * applyStrategy / syncStrategyFromForm 依賴 DOM，但依賴非常薄
 * （只有 $() 取值與賦值）。與其在瀏覽器裡驗，不如提供一個 minimal
 * stub DOM 直接執行真實原始碼——這樣測到的是**真的那份邏輯**，
 * 不是測試裡重寫的一份，日後改動才會真的被抓到。
 *
 * 用法：
 *   node tests/quick-bar-unit.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const JS = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');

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
    failures.push(name + ' — ' + e.message);
    console.log(`  ✗ ${name} — ${e.message}`);
  }
}

/* ── 取表單區段 ────────────────────────────────────────────────
 *
 * ⚠ 這裡不能用「剝掉註解後的 HTML」去找切片邊界。
 *
 * 抽屜的結束位置是靠 `<!-- /#sfAdv -->` 這類標記定位的，而註解剝離
 * 會把標記本身一起刪掉——於是邊界找不到，ADV 會變成 0 字元，
 * 後面「抽屜裡有欄位」的斷言就變成在驗一個空字串（永遠紅）。
 *
 * 所以順序必須是：先從**原始 HTML** 取邊界 → 再對切片剝註解。
 */
const rawFormStart = HTML.indexOf('id="screenForm"');
const rawFormEnd = HTML.indexOf('</form>', rawFormStart);
const RAW_FORM = (rawFormStart > -1 && rawFormEnd > rawFormStart)
  ? HTML.slice(rawFormStart, rawFormEnd) : '';

const stripComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '');

const FORM = stripComments(RAW_FORM);

/* 抽屜範圍：從 #sfAdv 的開標籤之後，到它的結束註解之前 */
const rawAdvIdx = RAW_FORM.indexOf('id="sfAdv"');
const rawAdvTagEnd = rawAdvIdx > -1 ? RAW_FORM.indexOf('>', rawAdvIdx) + 1 : -1;
const rawAdvEndMark = RAW_FORM.indexOf('<!-- /#sfAdv');
const ADV = (rawAdvTagEnd > -1 && rawAdvEndMark > rawAdvTagEnd)
  ? stripComments(RAW_FORM.slice(rawAdvTagEnd, rawAdvEndMark)) : '';

/* 抽屜之外＝整份表單扣掉抽屜那一段。
   ⚠ 不能用「#sfAdv 之前的部分」當「外面」——#screenBtn 等元素
   在抽屜**之後**，只取前面那段會把它們誤判成「在抽屜裡」。 */
const OUTSIDE = (rawAdvTagEnd > -1 && rawAdvEndMark > rawAdvTagEnd)
  ? stripComments(RAW_FORM.slice(0, rawAdvIdx) + RAW_FORM.slice(rawAdvEndMark))
  : FORM;

/* ══════════════════════════════════════════════════════════════
   A. 靜態結構契約
   ══════════════════════════════════════════════════════════════ */
console.log('\nA. 靜態結構契約');

t('A1 表單區段可定位', () => {
  assert.ok(FORM.length > 2000, `表單區段只有 ${FORM.length} 字元，定位失敗`);
});

t('A2 精簡條與進階抽屜都存在，且抽屜預設收合', () => {
  assert.ok(/class="sf-quick"/.test(FORM), '找不到 .sf-quick（精簡條）');
  assert.ok(/id="sfAdv"/.test(FORM), '找不到 #sfAdv（進階抽屜）');
  /* hidden 必須就寫在 HTML 上，不能只靠 JS 在 init 時收。
     理由：JS 若載入失敗或被延後，使用者會看到一整片展開的欄位，
     而「精簡」這件事從來沒發生過。 */
  const advTag = FORM.match(/<div[^>]*id="sfAdv"[^>]*>/);
  assert.ok(advTag, '#sfAdv 標籤不存在');
  assert.ok(/\bhidden\b/.test(advTag[0]), '進階抽屜沒有在 HTML 上預設 hidden');
});

t('A3 抽屜開關是 button（不是 div），且帶 aria-expanded 與 aria-controls', () => {
  const tag = FORM.match(/<button[^>]*id="sfAdvToggle"[^>]*>/);
  assert.ok(tag, '找不到 #sfAdvToggle 的 <button>');
  assert.ok(/aria-expanded\s*=\s*"false"/.test(tag[0]),
    '預設 aria-expanded 應為 "false"');
  assert.ok(/aria-controls\s*=\s*"sfAdv"/.test(tag[0]),
    '缺少 aria-controls="sfAdv"（螢幕閱讀器不知道它控制哪一塊）');
  assert.ok(/type\s*=\s*"button"/.test(tag[0]), '必須是 type="button"，否則會誤觸送出');
});

t('A4 抽屜內確實有進階欄位（不是空殼）', () => {
  assert.ok(ADV.length > 200, `抽屜區段只有 ${ADV.length} 字元`);
  for (const id of ['fMinPrice', 'fMaxAtrPct', 'fVcp', 'fTrough', 'fPattern']) {
    assert.ok(new RegExp('id="' + id + '"').test(ADV),
      `#${id} 不在抽屜內（進階區被掏空了）`);
  }
});

/*
 * A5 是這支測試最重要的一條。
 *
 * 這五個 id 被既有測試直接 fill / selectOption / click。把它們收進
 * hidden 抽屜，Playwright 會等元素「可見」等到逾時，而那些測試
 * 原本驗的是「篩選結果正確」——它們會變成在驗「按鈕可見」，
 * 但錯誤訊息看起來完全像「功能壞了」。
 */
t('A5 五個被既有測試直接操作的目標必須留在抽屜外', () => {
  for (const id of ['fMarket', 'fMinScore', 'fMaxDistAtr', 'fLimit', 'screenBtn']) {
    assert.ok(new RegExp('id="' + id + '"').test(OUTSIDE),
      `#${id} 被收進 hidden 抽屜了——六支既有 e2e 會從「驗行為」退化成「驗可見性」`);
    assert.ok(!new RegExp('id="' + id + '"').test(ADV),
      `#${id} 同時出現在抽屜內，定位會產生歧義`);
  }
});

t('A6 #fStrategy 在精簡條內，且四個 option 齊全', () => {
  assert.ok(/id="fStrategy"/.test(OUTSIDE), '#fStrategy 不在精簡條內');
  const sel = OUTSIDE.match(/<select[^>]*id="fStrategy"[\s\S]*?<\/select>/);
  assert.ok(sel, '找不到 #fStrategy 的 <select>');
  const vals = [...sel[0].matchAll(/value="(\w+)"/g)].map((m) => m[1]);
  assert.deepStrictEqual(vals, ['daily', 'vcp', 'trough', 'custom'],
    `策略選項應為 daily/vcp/trough/custom，實際 ${vals.join('/')}`);
});

/* ══════════════════════════════════════════════════════════════
   B. 樣式契約
   ══════════════════════════════════════════════════════════════ */
console.log('\nB. 樣式契約');

t('B1 .sf-adv 有左側細線與內距（展開後看得出從屬關係）', () => {
  const blk = CSS.match(/\.sf-adv\s*\{[\s\S]*?\}/);
  assert.ok(blk, '找不到 .sf-adv 樣式');
  assert.ok(/border-left\s*:/.test(blk[0]), '.sf-adv 沒有左側線，展開後與主列分不開');
  assert.ok(/padding/.test(blk[0]), '.sf-adv 沒有內距');
});

t('B2 開關鈕高度與輸入框一致（38px），不會矮一截', () => {
  const blk = CSS.match(/\.sf-adv-toggle\s*\{[\s\S]*?\}/);
  assert.ok(blk, '找不到 .sf-adv-toggle 樣式');
  assert.ok(/height\s*:\s*38px/.test(blk[0]),
    '開關鈕高度應為 38px（與 .sf-input 的 9px padding × 2 + 14px 行高對齊）');
});

t('B3 箭頭旋轉有 prefers-reduced-motion 降級', () => {
  assert.ok(/\.sf-adv-ico\s*\{[\s\S]*?transition/.test(CSS),
    '.sf-adv-ico 沒有 transition（旋轉不會動）');
  const rm = CSS.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]{0,300}?\.sf-adv-ico[\s\S]{0,80}?\}/);
  assert.ok(rm, '箭頭旋轉沒有 prefers-reduced-motion 降級');
});

t('B4 徽章用品牌色而非警示色（描述「設定過」不是「錯誤」）', () => {
  const blk = CSS.match(/\.sf-adv-n\s*\{[\s\S]*?\}/);
  assert.ok(blk, '找不到 .sf-adv-n 樣式');
  assert.ok(/var\(--brand\)/.test(blk[0]),
    '徽章底色應為 var(--brand)，用警示紅會讓使用者以為出錯');
});

/* ══════════════════════════════════════════════════════════════
   C. 策略代理邏輯（執行真實原始碼）
   ══════════════════════════════════════════════════════════════ */
console.log('\nC. 策略代理邏輯（真實原始碼 + stub DOM）');

/**
 * 從 screen.js 原封不動抽出這些函式與常數，餵給一個 minimal stub DOM。
 *
 * ── 為什麼要「抽原始碼」而不是在測試裡重寫一份等價邏輯 ────────
 * 重寫一份的話，測試驗的是「我理解的行為」而不是「程式實際的行為」。
 * 那就會出現「測試全綠但功能壞了」——這正是本專案一再踩到的
 * 代理斷言錯誤。抽原始碼，測到的就是會上線的那份。
 */
function loadQuickBar(initial) {
  const start = JS.indexOf('var STRATEGY_PRESETS');
  const end = JS.indexOf('function bindEvents()');
  assert.ok(start > -1 && end > start, '無法從 screen.js 定位 STRATEGY_PRESETS 區段');
  const src = JS.slice(start, end);

  /*
   * stub DOM。
   *
   * ⚠ 兩處保真度必須跟真實 DOM 一致，否則會誤報紅燈：
   *
   * ① `value` 一律回字串。真實 `<input>.value` 即使是 `el.value = 50`
   *    也會變成 "50"；stub 若存成 number，程式裡 `Number(...)` 之後
   *    看起來沒事，但斷言 `'50' !== 50` 就會紅——那是 stub 不夠像，
   *    不是程式錯。
   * ② `checked` 一律回布林（真實 DOM 的 .checked 永遠是 true/false）。
   *
   * 用 getter/setter 模擬，讓「寫入時轉型」這件事跟瀏覽器一致。
   */
  const els = {};
  function mkEl(mod) {
    let v = String(mod);
    let c = mod === true;
    return {
      get value() { return v; },
      set value(x) { v = String(x); },
      get checked() { return c; },
      set checked(x) { c = !!x; },
    };
  }
  for (const [id, v] of Object.entries(initial)) els[id] = mkEl(v);
  function $(id) { return els[id] || null; }

  /* 徽章與抽屜是 DOM 節點，這裡給最小可回報物件 */
  els.sfAdvCount = { hidden: true, textContent: '' };
  els.sfAdv = { hidden: true };
  els.sfAdvToggle = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };

  /*
   * `els` 必須**當參數傳進工廠函式**，不能只在外層宣告。
   * new Function 的函式體是獨立作用域，看不到 loadQuickBar 的區域變數；
   * 只寫 `return {... , els}` 會在外層求值，得到 ReferenceError。
   */
  const factory = new Function('$', 'document', 'els',
    src + '\nreturn { STRATEGY_PRESETS, applyStrategy, syncStrategyFromForm,'
    + ' advDirty, syncAdvBadge, setAdvOpen, els: els };');
  return factory($, { querySelectorAll: () => [] }, els);
}

const baseForm = {
  fMarket: 'us', fMinScore: 55, fMaxDistAtr: 3, fLimit: 30,
  fMinPrice: 1, fMaxAtrPct: 12,
  fVcp: false, fTrough: false, fTroughMin: 0,
  fPattern: false, fPatternNear: false, fRequirePred: false,
  fStrategy: 'daily',
};

t('C1 三組預設都存在且含全部受管欄位', () => {
  const api = loadQuickBar({ ...baseForm });
  const need = ['minScore', 'maxDistAtr', 'limit', 'minPrice', 'maxAtrPct',
    'vcp', 'trough', 'troughMin', 'pattern', 'patternNear'];
  for (const name of ['daily', 'vcp', 'trough']) {
    const p = api.STRATEGY_PRESETS[name];
    assert.ok(p, `缺少策略 ${name}`);
    for (const k of need) {
      assert.ok(Object.prototype.hasOwnProperty.call(p, k),
        `策略 ${name} 缺少欄位 ${k}`);
    }
  }
});

t('C2 applyStrategy("vcp") 真的勾上 fVcp 並放開距買區', () => {
  const api = loadQuickBar({ ...baseForm });
  api.applyStrategy('vcp');
  assert.strictEqual(api.els.fVcp.checked, true, 'applyStrategy 沒有勾 fVcp');
  assert.strictEqual(api.els.fMaxDistAtr.value, '50',
    '距買區沒放開，跳空突破當日的標的會被自己擋掉');
  assert.strictEqual(api.els.fMinScore.value, '50', '評分門檻沒套用');
});

t('C3 daily 預設與表單初始值一致 → 回推結果為 daily', () => {
  const api = loadQuickBar({ ...baseForm });
  api.syncStrategyFromForm();
  assert.strictEqual(api.els.fStrategy.value, 'daily',
    '初始值應被回推為 daily（預設策略與 HTML 初始值必須對得上）');
});

t('C4 手動改一格 → 回推為 custom（不得繼續宣稱舊策略）', () => {
  const f = { ...baseForm };
  const api = loadQuickBar(f);
  api.els.fMinScore.value = '80';
  api.syncStrategyFromForm();
  assert.strictEqual(api.els.fStrategy.value, 'custom',
    '改了評分門檻卻仍顯示「每日精選」，等於畫面在說謊');
});

t('C5 只改 fVcp 也必須退回 custom', () => {
  const f = { ...baseForm };
  const api = loadQuickBar(f);
  api.els.fVcp.checked = true;
  api.syncStrategyFromForm();
  assert.strictEqual(api.els.fStrategy.value, 'custom',
    '勾了跳空突破卻顯示「每日精選」');
});

t('C6 完全符合某組策略時，回推要找回那個名字（不是一律 custom）', () => {
  const f = { ...baseForm };
  const api = loadQuickBar(f);
  const p = api.STRATEGY_PRESETS.trough;
  api.els.fMinScore.value = String(p.minScore);
  api.els.fMaxDistAtr.value = String(p.maxDistAtr);
  api.els.fLimit.value = String(p.limit);
  api.els.fMinPrice.value = String(p.minPrice);
  api.els.fMaxAtrPct.value = String(p.maxAtrPct);
  api.els.fTrough.checked = p.trough;
  api.els.fTroughMin.value = String(p.troughMin);
  api.els.fPattern.checked = p.pattern;
  api.syncStrategyFromForm();
  assert.strictEqual(api.els.fStrategy.value, 'trough',
    '欄位剛好等於「見底結構」時，下拉應顯示 trough 而非 custom');
});

t('C7 advDirty 在純預設值時為 0', () => {
  const api = loadQuickBar({ ...baseForm });
  assert.strictEqual(api.advDirty(), 0, '預設狀態下不該有任何「已調整」項');
});

t('C8 advDirty 逐項計數正確（改 2 個欄位 → 2）', () => {
  const f = { ...baseForm };
  const api = loadQuickBar(f);
  api.els.fMinPrice.value = '5';
  api.els.fVcp.checked = true;
  assert.strictEqual(api.advDirty(), 2, '應計為 2 項');
});

t('C9 徽章：有非預設值時顯示數字，否則隱藏', () => {
  /* 預設狀態 → 隱藏、無文字 */
  const api = loadQuickBar({ ...baseForm });
  api.syncAdvBadge();
  assert.strictEqual(api.els.sfAdvCount.hidden, true, '預設狀態徽章應隱藏');
  assert.strictEqual(api.els.sfAdvCount.textContent, '', '隱藏時不應殘留數字');

  /* 改一格 → 顯示 1 */
  const api2 = loadQuickBar({ ...baseForm });
  api2.els.fMaxAtrPct.value = '8';
  api2.syncAdvBadge();
  assert.strictEqual(api2.els.sfAdvCount.hidden, false, '有非預設值時徽章應顯示');
  assert.strictEqual(api2.els.sfAdvCount.textContent, '1', '應顯示 1');
});

t('C10 setAdvOpen 同步 hidden 與 aria-expanded', () => {
  const api = loadQuickBar({ ...baseForm });
  api.setAdvOpen(true);
  assert.strictEqual(api.els.sfAdv.hidden, false, '展開時 #sfAdv 不該 hidden');
  assert.strictEqual(api.els.sfAdvToggle.attrs['aria-expanded'], 'true',
    '展開時 aria-expanded 應為 true');
  api.setAdvOpen(false);
  assert.strictEqual(api.els.sfAdv.hidden, true, '收合時 #sfAdv 應 hidden');
  assert.strictEqual(api.els.sfAdvToggle.attrs['aria-expanded'], 'false',
    '收合時 aria-expanded 應為 false');
});

/* ══════════════════════════════════════════════════════════════
   D. 接線契約（防「函式寫好但沒人呼叫」）
   ══════════════════════════════════════════════════════════════ */
console.log('\nD. 接線契約');

t('D1 bindEvents 有呼叫 bindQuickBar', () => {
  const be = JS.slice(JS.indexOf('function bindEvents()'));
  assert.ok(/bindQuickBar\(\)/.test(be.slice(0, 800)),
    'bindQuickBar 沒有被呼叫——整組邏輯等於死碼');
});

t('D2 resetForm 會重推策略與徽章', () => {
  const rf = JS.slice(JS.indexOf('function resetForm()'),
    JS.indexOf('function bindEvents()'));
  assert.ok(/syncStrategyFromForm\(\)/.test(rf),
    '重置後沒重推策略：欄位回預設但下拉仍顯示舊策略');
  assert.ok(/syncAdvBadge\(\)/.test(rf),
    '重置後沒重推徽章：抽屜已無非預設值卻仍顯示 N');
});

t('D3 applyMeta 會重推策略與徽章', () => {
  const am = JS.slice(JS.indexOf('function applyMeta('),
    JS.indexOf('function loadMeta('));
  assert.ok(/syncStrategyFromForm\(\)/.test(am),
    'applyMeta 套用 defaults 後沒重推策略下拉');
  assert.ok(/syncAdvBadge\(\)/.test(am), 'applyMeta 沒重推徽章');
});

t('D4 策略切換時，若動到抽屜欄位就自動展開抽屜', () => {
  const bq = JS.slice(JS.indexOf('function bindQuickBar()'),
    JS.indexOf('function bindEvents()'));
  assert.ok(/if\s*\(advDirty\(\)\s*>\s*0\)\s*setAdvOpen\(true\)/.test(bq),
    '切策略後沒自動展開抽屜——使用者看不到「標記跳空突破」被勾起來');
});

t('D5 手動改欄位事件同時綁 input 與 change', () => {
  const bq = JS.slice(JS.indexOf('function bindQuickBar()'),
    JS.indexOf('function bindEvents()'));
  assert.ok(/addEventListener\('input'/.test(bq), '缺 input 事件（打字時下拉不會退回自訂）');
  assert.ok(/addEventListener\('change'/.test(bq), '缺 change 事件（勾選框不會退回自訂）');
});

t('D6 #fStrategy 不出現在 readForm 的送出路徑（純前端代理）', () => {
  const rf = JS.slice(JS.indexOf('function readForm()'),
    JS.indexOf('function readPatternTypes('));
  assert.ok(!/strategy/i.test(rf),
    'readForm 讀了 strategy——後端契約不該因 UI 代理而變動');
});

/* ══════════════════════════════════════════════════════════════ */
console.log(`\n=== 結果：${pass} 通過，${fail} 失敗 ===\n`);
if (fail) {
  failures.forEach((f) => console.log('  ✗ ' + f));
  process.exit(1);
}
