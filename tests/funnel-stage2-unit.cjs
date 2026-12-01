#!/usr/bin/env node
'use strict';

/**
 * 漏斗的 stage2 逐條件診斷 — 單元測試（全離線、零依賴）
 * ================================================
 *
 * 這一支鎖的是「漏斗能不能回答『是哪一條在擋人』」。
 *
 * ── 為什麼這個能力值得一條測試 ────────────────────────────
 * `byCode` 只有一個 `stage2` 格。於是 370 檔被擋這件事，只呈現成
 * 一個數字，看不出是哪一條均線條件造成的。而「要放寬哪一條」
 * 完全取決於這個分佈——沒有它，任何放寬提案都是猜的。
 *
 * 本專案為此寫過一支一次性探針才拿到數字。探針不會有人再跑第二次，
 * 所以把它固化成 funnel 的一部分，並用測試鎖住語意。
 *
 * ── 最關鍵的一條語意 ──────────────────────────────────────
 * 分子只算「唯一障礙是 stage2」的列。若把同時因 adr / avgVol 被擋的
 * 列也算進來，數字會從 234 虛胖到 370，而放寬 stage2 對那些列
 * 毫無幫助（它們還有別的問題）。這個區分是整個統計的重點。
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const gateMod = require(path.join(ROOT, 'lib', 'gate.js'));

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

/** 造一列通過所有關卡、stage2 六條全過的基準 */
function mkRow(stage2Override = {}) {
  return {
    symbol: 'TEST',
    price: 100,
    bars: 400,
    gaps60: 0,
    lastBarOpen: false,
    priceAdj: 'adj',
    adrPct: 3.5,
    avgVol: 2e6,
    atrPct: 3,
    distAtr: 2,
    zoneLower: 95, zoneUpper: 98, zoneStop: 92, zoneTarget: 108,
    stage2: {
      aboveMa50: true, aboveMa150: true, aboveMa200: true,
      ma150AboveMa200: true, ma50AboveLong: true, ma200Rising: true,
      pctFrom52wHigh: 8, pctAbove52wLow: 42,
      ...stage2Override,
    },
  };
}

console.log('\n=== A gate() 回傳逐條件診斷 ===\n');

t('A1 六條全過 → missingStage2 為空陣列', () => {
  const g = gateMod.gate(mkRow());
  assert.deepStrictEqual(g.missingStage2, []);
  assert.strictEqual(g.pass, true);
});

t('A2 缺一條 → missingStage2 只含那一條', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false }));
  assert.deepStrictEqual(g.missingStage2, ['aboveMa50']);
  assert.ok(g.codes.includes('stage2'));
});

t('A3 缺三條 → 三條都列出，且順序固定', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false, ma200Rising: false, aboveMa150: false }));
  // 順序必須穩定，否則跨次比較的分佈無法對齊
  assert.deepStrictEqual(g.missingStage2, ['aboveMa150', 'ma200Rising', 'aboveMa50']);
});

t('A4 沒有均線資料 → missingStage2 為 null（不是空陣列）', () => {
  /*
   * 這個 null/[] 的分野是關鍵：
   *   []   = 評估過，六條全過
   *   null = 沒評估（缺資料）
   * 若把 null 當成 []，統計會把「資料不足」算成「趨勢很好」。
   */
  const row = mkRow();
  row.stage2 = null;
  const g = gateMod.gate(row);
  assert.strictEqual(g.missingStage2, null, 'noStage 時應為 null');
  assert.ok(g.codes.includes('noStage'));
});

t('A5 requireStage2 關閉時 → missingStage2 為 null', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false }), { requireStage2: false });
  assert.strictEqual(g.missingStage2, null, '未啟用檢查時不應產生診斷');
  assert.ok(!g.codes.includes('stage2'));
});

console.log('\n=== B 診斷不影響原有的通過／否決判定 ===\n');

t('B1 加了診斷後，六條全過者仍 pass', () => {
  const g = gateMod.gate(mkRow());
  assert.strictEqual(g.pass, true);
  assert.deepStrictEqual(g.codes, []);
});

t('B2 加了診斷後，缺一條者仍 fail 且 codes 只有 stage2', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false }));
  assert.strictEqual(g.pass, false);
  assert.deepStrictEqual(g.codes, ['stage2']);
});

t('B3 同時缺 stage2 與其他條件時，兩者都要回報', () => {
  // 模擬「缺均線 + 振幅不足」的組合：診斷不可吃掉其他代碼
  const row = mkRow({ aboveMa50: false });
  row.adrPct = 1.0;
  const g = gateMod.gate(row);
  assert.ok(g.codes.includes('stage2'), '應含 stage2');
  assert.ok(g.codes.includes('adr'), '應含 adr');
  assert.deepStrictEqual(g.missingStage2, ['aboveMa50'], '診斷仍應正確');
});

console.log('\n=== C 六個條件的 key 必須固定（統計才能跨日比較） ===\n');

t('C1 key 名稱固定且齊全', () => {
  const all = ['aboveMa150', 'aboveMa200', 'ma150AboveMa200', 'ma200Rising', 'ma50AboveLong', 'aboveMa50'];
  // 全部關掉 → 六個 key 全出現
  const off = {};
  for (const k of all) off[k] = false;
  const g = gateMod.gate(mkRow(off));
  assert.deepStrictEqual(g.missingStage2.slice().sort(), all.slice().sort());
});

t('C2 診斷只用這六個 key，不會冒出新的', () => {
  const allowed = new Set(['aboveMa150', 'aboveMa200', 'ma150AboveMa200',
    'ma200Rising', 'ma50AboveLong', 'aboveMa50']);
  const off = {};
  for (const k of allowed) off[k] = false;
  const g = gateMod.gate(mkRow(off));
  for (const k of g.missingStage2) {
    assert.ok(allowed.has(k), `出現了未定義的 key: ${k}`);
  }
});

console.log('\n=== D stage2Ignore 白名單（預設空 = 行為不變） ===\n');

t('D1 預設（無 stage2Ignore）→ stage2Ignored 為空陣列，判定與舊版相同', () => {
  /*
   * 這是整個白名單機制的**安全帶**。
   * 機制先落地、預設不放寬，所以任何既有行為都必須一字不改。
   * 若這條紅了，代表「加了參數」順手改到了預設路徑 —— 那是最危險的
   * 一種改動：沒有人要求放寬，篩選結果卻變了。
   */
  const g = gateMod.gate(mkRow({ aboveMa50: false }));
  assert.deepStrictEqual(g.stage2Ignored, [], '預設不該放行任何條件');
  assert.deepStrictEqual(g.missingStage2, ['aboveMa50'], '預設仍需如實回報缺哪條');
  assert.strictEqual(g.pass, false);
  assert.deepStrictEqual(g.codes, ['stage2']);
});

t('D2 白名單放行該條 → 不再淘汰，但仍如實記錄「放行了什麼」', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false }), { stage2Ignore: ['aboveMa50'] });
  assert.strictEqual(g.pass, true, '被放行的條件不該再造成淘汰');
  assert.deepStrictEqual(g.missingStage2, [], '沒有條件「造成淘汰」，故為空');
  /*
   * 這一欄是白名單的核心價值：
   * 放寬必須看得見。missingStage2=[] 會讓人以為「六條全過」，
   * stage2Ignored 才能區分「真的全過」與「有一條被放行」。
   */
  assert.deepStrictEqual(g.stage2Ignored, ['aboveMa50']);
});

t('D3 「真的全過」與「有一條被放行」必須可區分', () => {
  const clean = gateMod.gate(mkRow());
  const waived = gateMod.gate(mkRow({ aboveMa50: false }), { stage2Ignore: ['aboveMa50'] });
  // 兩者判定相同（都 pass）...
  assert.strictEqual(clean.pass, waived.pass);
  assert.deepStrictEqual(clean.missingStage2, waived.missingStage2);
  // ...但診斷必須不同，否則事後無法稽核放寬了多少
  assert.deepStrictEqual(clean.stage2Ignored, []);
  assert.deepStrictEqual(waived.stage2Ignored, ['aboveMa50']);
});

t('D4 白名單只放行指定的那條，其餘照擋', () => {
  const g = gateMod.gate(
    mkRow({ aboveMa50: false, ma200Rising: false }),
    { stage2Ignore: ['aboveMa50'] },
  );
  assert.strictEqual(g.pass, false, '還缺 ma200Rising，仍應淘汰');
  assert.deepStrictEqual(g.missingStage2, ['ma200Rising'], '只回報沒被放行的那條');
  assert.deepStrictEqual(g.stage2Ignored, ['aboveMa50']);
});

t('D5 非法 key 被忽略且不拋錯（設定檔可能被手改）', () => {
  const g = gateMod.gate(
    mkRow({ aboveMa50: false }),
    { stage2Ignore: ['notARealKey', 'above Ma50', null, 42] },
  );
  assert.strictEqual(g.pass, false, '非法 key 不該放行任何條件');
  assert.deepStrictEqual(g.missingStage2, ['aboveMa50']);
  assert.deepStrictEqual(g.stage2Ignored, []);
});

t('D6 stage2Ignore 非陣列時視為空（不得因此放行全部）', () => {
  /*
   * fail-open 的經典寫法陷阱：`new Set(g.stage2Ignore || [])` 在
   * stage2Ignore 是字串時會逐字元展開成集合，`'aboveMa50'` 變成
   * 8 個字元的集合 —— 看起來什麼都沒放行，但語意已經壞了。
   * 這裡明確要求：非陣列一律當空。
   */
  for (const bad of ['aboveMa50', true, {}, 3]) {
    const g = gateMod.gate(mkRow({ aboveMa50: false }), { stage2Ignore: bad });
    assert.strictEqual(g.pass, false, `stage2Ignore=${JSON.stringify(bad)} 不該放行任何條件`);
    assert.deepStrictEqual(g.stage2Ignored, []);
  }
});

t('D7 requireStage2 關閉時兩種診斷都是 null（不是 []）', () => {
  const g = gateMod.gate(mkRow({ aboveMa50: false }), { requireStage2: false, stage2Ignore: ['aboveMa50'] });
  assert.strictEqual(g.missingStage2, null);
  assert.strictEqual(g.stage2Ignored, null, '沒評估就不該聲稱「放行了什麼」');
});

t('D8 GATE 預設值必須是空白名單（放寬不能是預設）', () => {
  assert.ok(Array.isArray(gateMod.GATE.stage2Ignore), 'GATE.stage2Ignore 應為陣列');
  assert.strictEqual(gateMod.GATE.stage2Ignore.length, 0,
    '預設白名單必須為空 —— 放寬是獨立決策，不該隨版本預設生效');
});

t('D9 放行 aboveMa150/aboveMa200 是空操作（在可達狀態上窮舉）', () => {
  /*
   * ── 這條測試初版寫錯過，錯誤本身值得記錄 ─────────────────────
   *
   * 初版窮舉 64 種真值組合，結果 aboveMa150 放行改變了 1 種判定，
   * 看起來像「邏輯冗餘不成立」。但那 1 種是：
   *
   *     aboveMa150=false, aboveMa200=true, ma150AboveMa200=true, 其餘 true
   *
   * 這個組合**不可能由真實價格產生**：它要求 p<m150、m150≥m200、p≥m200，
   * 三者同時成立會逼出 p<m150 且 p≥m200 且 m150≥m200 ⇒ p<m150 且 p≥m150。
   *
   * 錯在哪：把六個布林當成彼此獨立。們不是——它們是 p、m50、m150、m200
   * **四個實數**的比較結果，因此只可能落在 4! = 24 種全序（其中 18 種
   * 產生不同的五元組）。窮舉不可達的狀態會製造假反例。
   *
   * 正確做法：窮舉 p/m50/m150/m200 的全序，由序關係反推布林，
   * 再驗「放行該條是否改變判定」。這也是 01-logic.cjs 用的方法。
   */
  const VALS = ['p', 'm50', 'm150', 'm200'];

  // 產生全序（rank 大 = 價格高）
  const perms = (a) => (a.length <= 1 ? [a.slice()] : a.flatMap((x, i) =>
    perms([...a.slice(0, i), ...a.slice(i + 1)]).map((q) => [x, ...q])));

  const bitsOf = (order) => {
    const rank = {};
    order.forEach((k, i) => { rank[k] = VALS.length - i; });
    const ge = (a, b) => rank[a] >= rank[b];
    return {
      aboveMa50: ge('p', 'm50'),
      aboveMa150: ge('p', 'm150'),
      aboveMa200: ge('p', 'm200'),
      ma150AboveMa200: ge('m150', 'm200'),
      ma50AboveLong: ge('m50', 'm150') && ge('m50', 'm200'),
      // ma200Rising 與序關係無關，獨立掃兩種值
    };
  };

  let changed150 = 0;
  let changed200 = 0;
  let sole150 = 0;
  let sole200 = 0;
  let tested = 0;

  for (const order of perms(VALS)) {
    for (const rising of [true, false]) {
      const t2 = { ...bitsOf(order), ma200Rising: rising };
      tested += 1;
      const base = gateMod.gate(mkRow(t2));
      const ig150 = gateMod.gate(mkRow(t2), { stage2Ignore: ['aboveMa150'] });
      const ig200 = gateMod.gate(mkRow(t2), { stage2Ignore: ['aboveMa200'] });
      if (base.pass !== ig150.pass) changed150 += 1;
      if (base.pass !== ig200.pass) changed200 += 1;
      if (!t2.aboveMa150 && ['aboveMa200', 'ma150AboveMa200', 'ma50AboveLong', 'aboveMa50']
        .every((k) => t2[k])) sole150 += 1;
      if (!t2.aboveMa200 && ['aboveMa150', 'ma150AboveMa200', 'ma50AboveLong', 'aboveMa50']
        .every((k) => t2[k])) sole200 += 1;
    }
  }

  assert.ok(tested >= 24, `應至少覆蓋 24 種全序，實得 ${tested}`);
  assert.strictEqual(sole150, 0,
    `存在 aboveMa150 單獨缺席的可達狀態（${sole150} 個）—— 與序關係矛盾`);
  assert.strictEqual(sole200, 0,
    `存在 aboveMa200 單獨缺席的可達狀態（${sole200} 個）—— 與序關係矛盾`);
  assert.strictEqual(changed150, 0,
    `放行 aboveMa150 改變了 ${changed150} 個可達狀態的判定 —— 邏輯冗餘不成立`);
  assert.strictEqual(changed200, 0,
    `放行 aboveMa200 改變了 ${changed200} 個可達狀態的判定 —— 邏輯冗餘不成立`);
});

t('D10 對照組：放行 ma50AboveLong 確實會改變判定（證明 D9 不是恆真）', () => {
  /*
   * D9 說「放行兩條什麼都不會變」。若白名單機制根本沒接上線，
   * D9 也會綠 —— 那是**假的綠**。所以需要一個對照組：某條被放行時
   * 判定真的會翻，才證明機制是活的。
   */
  const VALS = ['p', 'm50', 'm150', 'm200'];
  const perms = (a) => (a.length <= 1 ? [a.slice()] : a.flatMap((x, i) =>
    perms([...a.slice(0, i), ...a.slice(i + 1)]).map((q) => [x, ...q])));
  let changed = 0;
  for (const order of perms(VALS)) {
    const rank = {};
    order.forEach((k, i) => { rank[k] = VALS.length - i; });
    const ge = (a, b) => rank[a] >= rank[b];
    const t2 = {
      aboveMa50: ge('p', 'm50'), aboveMa150: ge('p', 'm150'),
      aboveMa200: ge('p', 'm200'), ma150AboveMa200: ge('m150', 'm200'),
      ma50AboveLong: ge('m50', 'm150') && ge('m50', 'm200'),
      ma200Rising: true,
    };
    if (gateMod.gate(mkRow(t2)).pass !== gateMod.gate(mkRow(t2), { stage2Ignore: ['ma50AboveLong'] }).pass) changed += 1;
  }
  assert.ok(changed > 0,
    '放行 ma50AboveLong 沒有改變任何可達狀態 —— 白名單機制可能沒接上（D9 的綠燈不可信）');
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
