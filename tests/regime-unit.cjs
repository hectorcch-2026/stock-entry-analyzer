#!/usr/bin/env node
'use strict';

/**
 * 市場狀態判定 — 單元測試（全離線、零依賴）
 * ================================================
 *
 * ── 這一支要鎖住的三件事 ────────────────────────────────
 *
 * 1. **邊界**：price == ma200 時算多頭還是空頭？
 *    這個邊界每年會被踩到幾十次（指數在均線附近震盪），
 *    若定義模糊，同一份資料可能被兩個環境判成不同狀態。
 *
 * 2. **資料不足時必須回 unknown，不得猜**。
 *    最危險的失敗模式是「退回用較短均線代替」，那會讓同一個詞
 *    （「多頭」）在不同資料長度下代表不同嚴格度。
 *
 * 3. **四種狀態的映射必須完備且互斥**。
 *    (aboveLong × rising) 有 4 種組合，加上 rising 為 null 的情形，
 *    任何一組漏掉都會讓某些市場狀況得到 undefined。
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const regime = require(path.join(ROOT, 'lib', 'regime.js'));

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

console.log('\n=== A 四種狀態的映射 ===\n');

t('A1 價格在均線上 + 均線上升 → bull', () => {
  const r = regime.classify({ price: 110, ma50: 105, ma200: 100, ma200Slope: 0.02 });
  assert.strictEqual(r.key, 'bull');
  assert.strictEqual(r.label, '多頭');
});

t('A2 價格在均線上 + 均線下降 → caution（不是 bull）', () => {
  /*
   * 這是最容易被誤判的一格。價格還在均線上，看起來「沒事」，
   * 但均線已經下彎——那是趨勢轉弱的前兆。若歸成 bull，
   * 使用者會以為環境沒問題。
   */
  const r = regime.classify({ price: 110, ma50: 105, ma200: 100, ma200Slope: -0.01 });
  assert.strictEqual(r.key, 'caution');
  assert.strictEqual(r.label, '轉弱');
});

t('A3 價格在均線下 + 均線上升 → recovery（不是 bear）', () => {
  /*
   * 剛從底部翻揚，均線開始上彎但價格還沒站上。這是「復甦」，
   * 與「空頭」的操作含意完全不同——前者可小倉試單，後者該觀望。
   */
  const r = regime.classify({ price: 95, ma50: 96, ma200: 100, ma200Slope: 0.015 });
  assert.strictEqual(r.key, 'recovery');
  assert.strictEqual(r.label, '復甦');
});

t('A4 價格在均線下 + 均線下降 → bear', () => {
  const r = regime.classify({ price: 90, ma50: 95, ma200: 100, ma200Slope: -0.03 });
  assert.strictEqual(r.key, 'bear');
  assert.strictEqual(r.label, '空頭');
});

t('A5 四種狀態互斥且完備（2×2 全覆蓋）', () => {
  const cases = [
    { price: 110, above: true, rising: true, key: 'bull' },
    { price: 110, above: true, rising: false, key: 'caution' },
    { price: 90, above: false, rising: true, key: 'recovery' },
    { price: 90, above: false, rising: false, key: 'bear' },
  ];
  const seen = new Set();
  for (const c of cases) {
    const r = regime.classify({
      price: c.price, ma50: 100, ma200: 100,
      ma200Slope: c.rising ? 0.01 : -0.01,
    });
    assert.strictEqual(r.key, c.key, `price=${c.price} rising=${c.rising} 應為 ${c.key}`);
    seen.add(r.key);
  }
  assert.strictEqual(seen.size, 4, '四種狀態必須都能被觸發');
});

console.log('\n=== B 邊界：price === ma200 ===\n');

t('B1 price 恰等於 ma200 時算「在均線上」（>=）', () => {
  /*
   * 用 >= 而不是 >。理由：均線是「成本區」，價格等於成本區時，
   * 持有者不虧不賺，正是最容易繼續持有的位置。把它歸成「跌破」
   * 會讓 boundary 當天大量標的被判成空頭，而那是雜訊不是訊號。
   *
   * 重點是**定義必須明確**，且測試要把它釘住——否則未來有人
   * 改成 > 也不會有任何測試失敗。
   */
  const r = regime.classify({ price: 100, ma50: 100, ma200: 100, ma200Slope: 0.01 });
  assert.strictEqual(r.key, 'bull', 'price === ma200 應視為在均線上');
});

t('B2 斜率恰為 0 時不算上升', () => {
  // slope = 0 是「走平」，不是「上升」。走平的均線代表趨勢停滯。
  const r = regime.classify({ price: 110, ma50: 105, ma200: 100, ma200Slope: 0 });
  assert.strictEqual(r.key, 'caution', '斜率 0 應歸類為轉弱而非多頭');
});

console.log('\n=== C 缺資料時不得猜 ===\n');

t('C1 缺 ma200 → unknown', () => {
  const r = regime.classify({ price: 100, ma50: 100, ma200: null, ma200Slope: 0.01 });
  assert.strictEqual(r.key, 'unknown');
  assert.ok(/缺少/.test(r.detail), `detail 應說明缺什麼，實得「${r.detail}」`);
});

t('C2 缺 price → unknown', () => {
  const r = regime.classify({ price: null, ma50: 100, ma200: 100, ma200Slope: 0.01 });
  assert.strictEqual(r.key, 'unknown');
});

t('C3 斜率無法計算（null）但有價格與均線 → 仍可判定，歸 caution', () => {
  /*
   * 這是一個明確的設計選擇：斜率算不出來時，不能說「多頭」，
   * 因為「均線上升」是 bull 的必要條件之一。
   * 但也不能說 unknown——價格與均線的關係是已知的。
   * 折衷歸 caution（偏向謹慎），並在 detail 說明斜率不可得。
   */
  const r = regime.classify({ price: 110, ma50: 105, ma200: 100, ma200Slope: null });
  assert.strictEqual(r.key, 'caution');
  assert.ok(/無法計算均線斜率/.test(r.detail), `detail 應說明斜率不可得，實得「${r.detail}」`);
});

t('C4 K 線不足 220 根 → unknown，且不得退回短均線', () => {
  /*
   * 220 = 200（均線）+ 20（斜率回看）。
   * 不足時必須 unknown。若退回用 120 日均線代替，「多頭」這個詞
   * 就會隨資料長度代表不同嚴格度——那比沒有結論更危險。
   */
  const short = new Array(150).fill(0).map((_, i) => ({ c: 100 + i }));
  const r = regime.fromCandles(short);
  assert.strictEqual(r.key, 'unknown');
  assert.ok(/僅 150 根/.test(r.detail), `應說明根數不足，實得「${r.detail}」`);
});

t('C5 空陣列與非陣列輸入不得拋錯', () => {
  assert.strictEqual(regime.fromCandles([]).key, 'unknown');
  assert.strictEqual(regime.fromCandles(null).key, 'unknown');
  assert.strictEqual(regime.fromCandles(undefined).key, 'unknown');
});

t('C6 非數字型別（字串、空字串、NaN、undefined）一律視為缺值', () => {
  /*
   * 這條針對的是「守衛用錯 isFinite」這個具體陷阱。
   *
   * 全域 isFinite 的語意是「能否轉成有限數字」：
   *   isFinite('')    === true   （''→0）
   *   isFinite(null)  === true   （null→0）
   *   isFinite([])    === true   （[]→0）
   * 於是 `isFinite(x) ? x.toFixed(2) : null` 會在 ''、null、[] 上炸。
   *
   * 任何一個「看起來像數字但其實不是」的值進來，都必須得到 unknown，
   * 而不是拋錯、也不是被當成 0 而誤判成空頭。
   */
  const bad = ['', '   ', null, undefined, NaN, [], {}];
  for (const v of bad) {
    const r = regime.classify({ price: v, ma50: 100, ma200: 100, ma200Slope: 0.01 });
    assert.strictEqual(r.key, 'unknown',
      `price=${JSON.stringify(v)} 應為 unknown，實得 ${r.key}`);
  }
});

t('C7 數值 0 是合法價格，不得被當成缺值', () => {
  /*
   * 與 C6 是一對：C6 說「非數字不能當數字」，C7 說「真的 0 不能當缺值」。
   * 少了 C7，把守衛寫成 `if (!price)` 的實作也會全綠——但那是錯的，
   * 因為 0 是一個（雖然罕見）真實的價格。
   */
  const r = regime.classify({ price: 0, ma50: 0, ma200: 0, ma200Slope: 0.01 });
  assert.notStrictEqual(r.key, 'unknown', 'price=0 不應被判為缺值');
});

console.log('\n=== D 從 K 線計算（真實路徑） ===\n');

t('D1 穩定上升的序列 → bull', () => {
  // 每日 +0.1%，持續 260 天：價格在均線上、均線上升
  const candles = [];
  for (let i = 0; i < 260; i += 1) candles.push({ c: 100 * Math.pow(1.001, i) });
  const r = regime.fromCandles(candles);
  assert.strictEqual(r.key, 'bull', `實得 ${r.key}：${r.detail}`);
  assert.ok(isFinite(r.ma200));
  assert.ok(r.ma200Slope > 0);
});

t('D2 穩定下跌的序列 → bear', () => {
  const candles = [];
  for (let i = 0; i < 260; i += 1) candles.push({ c: 200 * Math.pow(0.999, i) });
  const r = regime.fromCandles(candles);
  assert.strictEqual(r.key, 'bear', `實得 ${r.key}：${r.detail}`);
});

t('D3 先漲後跌的序列 → 至少不是 bull', () => {
  /*
   * 模擬「頭部形成」：前 200 天漲，後 60 天跌。
   * 這種情況最需要正確判斷——使用者的體感還是「多頭」，
   * 但均線已經開始下彎。
   */
  const candles = [];
  for (let i = 0; i < 200; i += 1) candles.push({ c: 100 * Math.pow(1.002, i) });
  const peak = 100 * Math.pow(1.002, 199);
  for (let i = 1; i <= 60; i += 1) candles.push({ c: peak * Math.pow(0.99, i) });
  const r = regime.fromCandles(candles);
  assert.notStrictEqual(r.key, 'bull', `頭部形成後不應判為多頭，實得 ${r.key}`);
});

t('D4 回傳的數值欄位齊全且已四捨五入', () => {
  const candles = [];
  for (let i = 0; i < 260; i += 1) candles.push({ c: 100 * Math.pow(1.001, i) });
  const r = regime.fromCandles(candles);
  assert.ok(isFinite(r.price), 'price 應有值');
  assert.ok(isFinite(r.ma200), 'ma200 應有值');
  assert.ok(isFinite(r.ma200Slope), 'ma200Slope 應有值');
  assert.ok(isFinite(r.distPct), 'distPct 應有值');
  // 四捨五入到 2 位
  assert.strictEqual(+r.price.toFixed(2), r.price);
});

t('D5 每種狀態都要有 label / tone / hint', () => {
  for (const key of Object.keys(regime.REGIMES)) {
    const g = regime.REGIMES[key];
    assert.ok(g.label && typeof g.label === 'string', `${key} 缺 label`);
    assert.ok(g.tone && typeof g.tone === 'string', `${key} 缺 tone`);
    assert.ok(g.hint && typeof g.hint === 'string', `${key} 缺 hint`);
  }
});

console.log('\n=== E 髒資料不得污染根數與均線 ===\n');

t('E1 髒 K 線不得被計入根數（bars 必須是有效根數）', () => {
  /*
   * 這條針對 fromCandles 的 `.filter((v) => isFinite(v))`——
   * 與 C6 是同一個陷阱，但位置更隱蔽，後果也不同。
   *
   * 全域 isFinite 會讓 null / '' / [] 通關，於是：
   *   · `bars` 回報的根數是假的（把垃圾算成資料）
   *   · 而 bars 正是使用者判斷「這個結論可不可信」的唯一依據
   *
   * 建 200 根真資料 + 40 根垃圾：若垃圾被計入，總數 240 ≥ 220，
   * 看起來「資料充足」；實際上有效資料 200 根，算不出斜率。
   * 正確行為是 unknown 且 bars === 200。
   */
  const candles = [];
  for (let i = 0; i < 200; i += 1) candles.push({ c: 100 + i * 0.1 });
  for (let i = 0; i < 40; i += 1) candles.push({ c: null });
  const r = regime.fromCandles(candles);
  assert.strictEqual(r.bars, 200, `bars 應為 200（有效根數），實得 ${r.bars}`);
  assert.strictEqual(r.key, 'unknown', `有效資料不足 220 根，應為 unknown，實得 ${r.key}`);
});

t('E2 窗口內有缺值時必須回 unknown，不得縫出失真的均線', () => {
  /*
   * 這是本組最關鍵的一條。第一版的寫法是「濾掉 null 就安全了」——
   * 我當時以為濾掉就結束了，實測證明不是：
   * 260 根裡插 30 個 null，濾完剩 230 ≥ 220，於是照樣計算，
   * 而 ma200 從 379.75 變成 **367**。
   *
   * 原因是 sma() 只認位置、不認日期。濾掉 null 後陣列被**壓縮**，
   * 缺口之後的價格往前滑，於是「最近 200 日」實際上是
   * 「最近 230 日裡沒壞的那 200 根」——它橫跨的區間更長也更舊。
   *
   * 而且偏差**有方向**：缺口越靠近尾端，被排除的越是較新的價格，
   * 剩下的平均偏向較早（通常較低）的價格 → 均線偏低 →
   * 價格看起來站上均線 → 誤判成多頭。
   * 也就是說：**缺資料會系統性地讓結論更樂觀。**
   *
   * 所以正確行為不是「算出一個數字」，而是 unknown + 說明原因。
   * 一條算不準的均線比一句「算不出來」危險得多。
   */
  const clean = [];
  for (let i = 0; i < 260; i += 1) clean.push({ c: 300 + i * 0.5 });
  const dirty = clean.map((k, i) => (i >= 200 && i < 230 ? { c: null } : k));

  const a = regime.fromCandles(clean);
  assert.strictEqual(a.key, 'bull', `乾淨資料應判多頭，實得 ${a.key}：${a.detail}`);

  const b = regime.fromCandles(dirty);
  assert.strictEqual(b.key, 'unknown',
    `窗口內有 30 個缺值時必須 unknown，實得 ${b.key}：${b.detail}`);
  assert.ok(/無效值/.test(b.detail), `detail 應說明缺值，實得「${b.detail}」`);
});

t('E2b 缺值全在尾端時可以判定（算到最後一筆有效資料為止）', () => {
  /*
   * 與 E2 是一對，界定「unknown」的適用範圍。
   *
   * 缺口在**尾端**時，性質完全不同：我們沒有丟掉窗口內任何一個價格，
   * 只是把「今天」換成「最後一筆有資料的那天」。算出來的均線語意
   * 仍然一致（都是連續 200 根）。此時退回 unknown 是過度保守——
   * 那會讓「今天報價抓失敗」等同於「整體資料不可用」。
   *
   * 少了這一條，把所有缺值都擋掉的粗暴實作也會讓 E2 全綠，
   * 但代價是每天都在 unknown。
   */
  const candles = [];
  for (let i = 0; i < 260; i += 1) candles.push({ c: 300 + i * 0.5 });
  for (let i = 0; i < 5; i += 1) candles.push({ c: null });

  const r = regime.fromCandles(candles);
  assert.strictEqual(r.key, 'bull', `尾端缺值應仍可判定，實得 ${r.key}：${r.detail}`);
  assert.strictEqual(r.bars, 260, `bars 應為有效根數 260，實得 ${r.bars}`);
});

t('E2c 缺口遠在均線窗口之外時仍應判定（不得擴大成全歷史檢查）', () => {
  /*
   * 這一條界定了檢查的**範圍**，而範圍寫錯的後果比寫寬還難察覺。
   *
   * 缺口若落在 200 日窗口之外（例如第 5~9 天），它對今天的均線
   * 沒有任何影響——最近 200 根仍然是連續的。此時若也回 unknown，
   * 等於「這檔標的歷史上曾經缺過一次資料，就永遠無法判定環境」，
   * 那是把 unknown 變成常態，使用者會學會忽略這個欄位。
   *
   * 這一條是刻意用來抓「把 windowStart 寫成 0」的實作：
   * 那種寫法能通過 E2（窗口內有洞→unknown），卻在真實資料上
   * 幾乎每天都回 unknown。
   */
  const candles = [];
  for (let i = 0; i < 300; i += 1) {
    candles.push(i >= 5 && i < 10 ? { c: null } : { c: 300 + i * 0.5 });
  }
  const r = regime.fromCandles(candles);
  assert.strictEqual(r.key, 'bull',
    `缺口在窗口外應仍可判定，實得 ${r.key}：${r.detail}`);
});

t('E3 空字串價格不得被當成 0', () => {
  /*
   * `Number('') === 0`。若把字串直接丟進 Number() 就會把
   * 「沒有值」變成一個看起來合理的價格 0——而 0 會讓價格
   * 遠低於均線，被判成空頭。
   * 正確行為：空字串視為缺值，不是 0。
   */
  const base = [];
  for (let i = 0; i < 220; i += 1) base.push({ c: 300 + i * 0.5 });
  base.push({ c: '' });
  const r = regime.fromCandles(base);
  assert.strictEqual(r.bars, 220, `bars 應為 220（空字串不算），實得 ${r.bars}`);
  assert.notStrictEqual(r.price, 0, '空字串不應變成價格 0');
});

t('E4 數字字串是合法價格（上游偶有字串型報價）', () => {
  /*
   * 與 E3 是一對：E3 說「空字串不是 0」，E4 說「'123.4' 是 123.4」。
   * 少了 E4，把實作寫成「一律只接受 number」也會全綠——
   * 但那會丟掉真實資料。
   */
  const candles = [];
  for (let i = 0; i < 260; i += 1) candles.push({ c: String(300 + i * 0.5) });
  const r = regime.fromCandles(candles);
  assert.strictEqual(r.key, 'bull', `數字字串應能正常判定，實得 ${r.key}：${r.detail}`);
  assert.strictEqual(r.bars, 260);
});

t('E5 門檻 220 根不是隨意取的：219 根算不出斜率，220 根剛好可以', () => {
  /*
   * 220 = 200（均線長度）+ 20（斜率回看）。
   *
   * 這個數字看起來只是「差不多夠」，實際上它是精確的邊界。
   * sma(values, 200) 的輸出在索引 199 才有第一個有效值，
   * 而斜率需要比對「最後一根」與「往前 20 根」：
   *   最後一根索引 = n - 1
   *   往前 20 根    = n - 1 - 20
   *   兩者都要 ≥ 199  →  n ≥ 220
   *
   * n = 219 時，往前 20 根落在索引 198，是 null。此時若守衛寫錯
   * （用全域 isFinite），`(ma200 - null) / null` 不會拋錯，
   * 而是得到 -1，於是「斜率 -100%／20 日」→ 判成空頭。
   *
   * 換句話說：**門檻與守衛是同一件事的兩道防線**。這條測試把
   * 門檻釘住，E2 系列把守衛釘住，兩者都在才安全——
   * 這也是為什麼下面那兩個看似多餘的 Number.isFinite 要留著：
   * 它們在目前設定下走不到，但一旦有人把 220 調小就會立刻接手。
   */
  const mk = (n) => {
    const a = [];
    for (let i = 0; i < n; i += 1) a.push({ c: 300 + i * 0.5 });
    return a;
  };

  const at219 = regime.fromCandles(mk(219));
  assert.strictEqual(at219.key, 'unknown',
    `219 根必須 unknown，實得 ${at219.key}：${at219.detail}`);

  const at220 = regime.fromCandles(mk(220));
  assert.strictEqual(at220.key, 'bull',
    `220 根必須可判定，實得 ${at220.key}：${at220.detail}`);
  assert.ok(Number.isFinite(at220.ma200Slope), `220 根應算得出斜率，實得 ${at220.ma200Slope}`);
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
