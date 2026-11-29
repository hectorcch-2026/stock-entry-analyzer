#!/usr/bin/env node
'use strict';

/**
 * 版塊輪動選股流程 — 單元測試
 *
 * 測試策略：全部用「注入的假資料」，不打任何上游。
 *   理由：這支模組的價值在**判定邏輯**（哪個版塊算優勢、哪檔進池），
 *   而判定邏輯的正確性必須能在不看真實行情的情況下被證明。
 *   若測試依賴即時行情，市場一變測試就紅，久了就沒人看。
 *
 * 每個斷言都配一個「反向對照」：像「leading 版塊應該入選」這種斷言，
 * 如果 classifySectors 永遠回 FAVORED 也會通過，所以旁邊必須有
 * 「山頂領先者應被降級」的斷言，兩者才構成真正的證明。
 */

const assert = require('assert');
const sectorFlow = require('../lib/sector-flow');
const smAi = require('../lib/sector-macro-ai');
// G 段測的是「screener 這一側的移除面」——sector 排序、attachSector、concentration
// 都不該再存在。這裡刻意 require 整個 screener 而非只挑函式，
// 因為「匯出清單裡沒有它」本身就是被斷言的行為。
const screener = require('../lib/screener');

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

/** 造一個版塊物件（模擬 rankSectors 的輸出）。 */
function sec(key, opts = {}) {
  return {
    key,
    label: opts.label || key,
    short: opts.short || key,
    color: '#888',
    rank: opts.rank || 1,
    ratio: opts.ratio != null ? opts.ratio : 105,
    momentum: opts.momentum != null ? opts.momentum : 104,
    quadrant: opts.quadrant || 'leading',
    quadrantLabel: opts.quadrantLabel || '領先',
    strengthScore: opts.strengthScore != null ? opts.strengthScore : 90,
    cross: opts.cross !== undefined ? opts.cross : null,
  };
}

function cross(next, confidence) {
  return { next, nextCn: next, distance: confidence === 'high' ? 0.4 : 3.0, axis: 'momentum', confidence };
}

console.log('\n=== 版塊輪動選股流程 單元測試 ===\n');

/* ============================================================
   A. topN 正規化
   ============================================================ */

t('A1 預設 topN 為 2（每日成本可控）', () => {
  assert.strictEqual(sectorFlow.DEFAULT_TOP_N, 2);
  assert.strictEqual(sectorFlow.normTopN(undefined), 2);
  assert.strictEqual(sectorFlow.normTopN(null), 2);
  assert.strictEqual(sectorFlow.normTopN(''), 2);
});

t('A2 非法值一律退回預設，不拋錯', () => {
  assert.strictEqual(sectorFlow.normTopN('abc'), 2);
  assert.strictEqual(sectorFlow.normTopN(NaN), 2);
  assert.strictEqual(sectorFlow.normTopN(0), 2);
  assert.strictEqual(sectorFlow.normTopN(-3), 2);
});

t('A3 上限 6，且向下取整', () => {
  assert.strictEqual(sectorFlow.MAX_TOP_N, 6);
  assert.strictEqual(sectorFlow.normTopN(9), 6);
  assert.strictEqual(sectorFlow.normTopN(2.9), 2);
  assert.strictEqual(sectorFlow.normTopN('3'), 3);
  assert.strictEqual(sectorFlow.normTopN(1), 1);
});

/* ============================================================
   B. classifySectors — 象限判定
   ============================================================ */

t('B1 leading 且未指向弱化 → 優勢', () => {
  const r = sectorFlow.classifySectors([sec('XLK', { quadrant: 'leading' })]);
  assert.strictEqual(r[0].verdict, sectorFlow.VERDICT.FAVORED);
  assert.ok(/領先象限/.test(r[0].verdictReason));
});

t('B2 improving → 優勢（佈局期，不是次等）', () => {
  const r = sectorFlow.classifySectors([
    sec('XLF', { quadrant: 'improving', ratio: 97, momentum: 103 }),
  ]);
  assert.strictEqual(r[0].verdict, sectorFlow.VERDICT.FAVORED);
  assert.ok(/改善象限/.test(r[0].verdictReason), '應說明是佈局期而非落後');
});

t('B3【關鍵】leading 但接近轉弱且信心高 → 降級為觀察', () => {
  // 這是整條流程最容易看起來「什麼都沒做」的規則：
  // 若 rankSectors 把 cross 弄丟，這裡會誤判成 FAVORED。
  const r = sectorFlow.classifySectors([
    sec('XLK', { quadrant: 'leading', cross: cross('weakening', 'high') }),
  ]);
  assert.strictEqual(r[0].verdict, sectorFlow.VERDICT.WATCH, '山頂領先者必須降級');
  assert.ok(/弱化/.test(r[0].verdictReason));
  assert.ok(/信心高/.test(r[0].verdictReason), '必須說明降級依據是信心高');
});

t('B4 同為 leading+weakening，但信心非 high → 不降級', () => {
  // 反向對照：證明 B3 的降級不是「只要 next=weakening 就降」，
  // 而是真的看了信心程度。少了這條，B3 可能因為條件寫太寬而假通過。
  for (const conf of ['medium', 'low', 'none']) {
    const r = sectorFlow.classifySectors([
      sec('XLK', { quadrant: 'leading', cross: cross('weakening', conf) }),
    ]);
    assert.strictEqual(r[0].verdict, sectorFlow.VERDICT.FAVORED, `信心 ${conf} 不應降級`);
  }
});

t('B5 weakening 且下一步就是 lagging → 迴避', () => {
  const r = sectorFlow.classifySectors([
    sec('XLE', { quadrant: 'weakening', cross: cross('lagging', 'high') }),
  ]);
  assert.strictEqual(r[0].verdict, sectorFlow.VERDICT.AVOID);
});

t('B6 weakening 但未指向 lagging → 觀察（不是直接砍掉）', () => {
  // 弱化象限但下一步不是落後（例如動能回升、準備轉回領先）→ 留著觀察。
  // 規格 §1.3：WATCH 的條件是「weakening 但 cross.next !== 'lagging'」。
  const r = sectorFlow.classifySectors([
    sec('XLE', { quadrant: 'weakening', cross: cross('leading', 'low') }),
  ]);
  assert.strictEqual(r[0].verdict, sectorFlow.VERDICT.WATCH);
  assert.ok(/尚未跌向落後/.test(r[0].verdictReason));
});

t('B7 lagging 但強力轉向 improving → 觀察；否則迴避', () => {
  const up = sectorFlow.classifySectors([
    sec('XLU', { quadrant: 'lagging', cross: cross('improving', 'high') }),
  ]);
  assert.strictEqual(up[0].verdict, sectorFlow.VERDICT.WATCH);

  const down = sectorFlow.classifySectors([
    sec('XLU', { quadrant: 'lagging', cross: cross('weakening', 'low') }),
  ]);
  assert.strictEqual(down[0].verdict, sectorFlow.VERDICT.AVOID);
});

t('B8 缺象限 → 迴避並說明，不靜默給優勢', () => {
  const r = sectorFlow.classifySectors([{ key: 'XX', ratio: 100, momentum: 100 }]);
  assert.strictEqual(r[0].verdict, sectorFlow.VERDICT.AVOID);
  assert.ok(/資料不足/.test(r[0].verdictReason));
});

t('B9 classifySectors 保留原欄位（rank/strengthScore 不可丟）', () => {
  const r = sectorFlow.classifySectors([
    sec('XLK', { rank: 1, strengthScore: 92.4, ratio: 105.5 }),
  ]);
  assert.strictEqual(r[0].rank, 1);
  assert.strictEqual(r[0].strengthScore, 92.4);
  assert.strictEqual(r[0].ratio, 105.5);
});

t('B10 空輸入不崩', () => {
  assert.deepStrictEqual(sectorFlow.classifySectors([]), []);
  assert.deepStrictEqual(sectorFlow.classifySectors(null), []);
  assert.deepStrictEqual(sectorFlow.classifySectors(undefined), []);
});

/* ============================================================
   C. pickFavored — 取前 N
   ============================================================ */

t('C1 只從 FAVORED 取，且依原排序（不重排）', () => {
  const cls = sectorFlow.classifySectors([
    sec('A', { rank: 1, quadrant: 'leading' }),
    sec('B', { rank: 2, quadrant: 'weakening', cross: cross('lagging', 'high') }),
    sec('C', { rank: 3, quadrant: 'improving' }),
    sec('D', { rank: 4, quadrant: 'lagging', cross: cross('weakening', 'low') }),
  ]);
  const r = sectorFlow.pickFavored(cls, 2);
  assert.deepStrictEqual(r.favored.map((s) => s.key), ['A', 'C']);
  assert.strictEqual(r.eligibleCount, 2);
});

t('C2 降級可讓名次不連續（第 1 名被跳過，第 2、3 名入選）', () => {
  const cls = sectorFlow.classifySectors([
    sec('A', { rank: 1, quadrant: 'leading', cross: cross('weakening', 'high') }),
    sec('B', { rank: 2, quadrant: 'leading' }),
    sec('C', { rank: 3, quadrant: 'improving' }),
  ]);
  const r = sectorFlow.pickFavored(cls, 2);
  assert.deepStrictEqual(r.favored.map((s) => s.key), ['B', 'C']);
  assert.ok(!r.favored.some((s) => s.key === 'A'), '第 1 名不該因為名次高就無條件入選');
});

t('C3 eligibleCount > topN 時要讓人知道「還有名額被成本卡掉」', () => {
  const cls = sectorFlow.classifySectors([
    sec('A', { rank: 1, quadrant: 'leading' }),
    sec('B', { rank: 2, quadrant: 'leading' }),
    sec('C', { rank: 3, quadrant: 'leading' }),
    sec('D', { rank: 4, quadrant: 'improving' }),
  ]);
  const r = sectorFlow.pickFavored(cls, 2);
  assert.strictEqual(r.favored.length, 2);
  assert.strictEqual(r.eligibleCount, 4, '合格數要回全部，不是截斷後的');
});

t('C4 沒有合格版塊 → 空陣列（由呼叫端報 NO_FAVORED_SECTOR）', () => {
  const cls = sectorFlow.classifySectors([
    sec('A', { quadrant: 'lagging', cross: cross('weakening', 'low') }),
    sec('B', { quadrant: 'weakening', cross: cross('lagging', 'high') }),
  ]);
  const r = sectorFlow.pickFavored(cls, 2);
  assert.strictEqual(r.favored.length, 0);
  assert.strictEqual(r.eligibleCount, 0);
});

/* ============================================================
   D. buildDynamicPool — 階段二
   ============================================================ */

/** 造一個 Map<symbol, [{sector, weight, rank}]> 模擬 getSectorIndex().map */
function indexOf(entries) {
  const m = new Map();
  for (const [sym, sector, weight, rank] of entries) {
    if (!m.has(sym)) m.set(sym, []);
    m.get(sym).push({ sector, weight: weight || 10, rank: rank || 1 });
  }
  return m;
}

t('D1 只收優勢版塊成員', () => {
  const index = indexOf([
    ['AAPL', 'XLK', 20, 1], ['MSFT', 'XLK', 18, 2],
    ['CAT', 'XLI', 15, 1], ['JPM', 'XLF', 12, 1],
  ]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['AAPL', 'MSFT', 'CAT', 'JPM'],
    sectorIndex: index,
    favoredSectors: [{ key: 'XLK' }, { key: 'XLI' }],
  });
  assert.deepStrictEqual(r.symbols.sort(), ['AAPL', 'CAT', 'MSFT'].sort());
  assert.strictEqual(r.bySector.XLK, 2);
  assert.strictEqual(r.bySector.XLI, 1);
});

t('D2【關鍵】無版塊歸屬與版塊未入選分開計數', () => {
  // 這兩者的除錯方向完全相反：一個是資料管線異常，一個是策略正常結果。
  // 若合併成一個數字，管線壞掉時使用者只看到一個大數字，無從發現異常。
  const index = indexOf([['AAPL', 'XLK', 20, 1], ['JPM', 'XLF', 12, 1]]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['AAPL', 'JPM', 'GHOST'],   // GHOST 查不到歸屬
    sectorIndex: index,
    favoredSectors: [{ key: 'XLK' }],
  });
  assert.strictEqual(r.excluded.sectorUnknown.count, 1);
  assert.deepStrictEqual(r.excluded.sectorUnknown.symbols, ['GHOST']);
  assert.strictEqual(r.excluded.sectorNotFavored.count, 1);
  assert.strictEqual(r.symbols.length, 1);
  assert.deepStrictEqual(r.symbols, ['AAPL']);
});

t('D3 無歸屬為 0 時，note 要說明「全部成功歸屬」而非留空', () => {
  const index = indexOf([['AAPL', 'XLK', 20, 1]]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['AAPL'], sectorIndex: index, favoredSectors: [{ key: 'XLK' }],
  });
  assert.strictEqual(r.excluded.sectorUnknown.count, 0);
  assert.ok(/全部母體成員皆已成功歸屬/.test(r.excluded.sectorUnknown.note));
});

t('D4 漏斗數字必須自洽（universe = dynamicPool + unknown + notFavored）', () => {
  const index = indexOf([
    ['AAPL', 'XLK', 20, 1], ['MSFT', 'XLK', 18, 2], ['JPM', 'XLF', 12, 1],
  ]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['AAPL', 'MSFT', 'JPM', 'GHOST'],
    sectorIndex: index,
    favoredSectors: [{ key: 'XLK' }],
  });
  const f = r.funnel;
  assert.strictEqual(f.universe, 4);
  assert.strictEqual(f.unknownSector, 1);
  assert.strictEqual(f.notFavored, 1);
  assert.strictEqual(f.dynamicPool, 2);
  assert.strictEqual(f.withSector, 3);
  assert.strictEqual(
    f.dynamicPool + f.unknownSector + f.notFavored, f.universe,
    '三個分類加起來必須等於母體，否則有成員被靜默丟棄'
  );
});

t('D5 版塊代碼大小寫不敏感（xlk 與 XLK 等效）', () => {
  const index = indexOf([['AAPL', 'xlk', 20, 1]]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['AAPL'], sectorIndex: index, favoredSectors: [{ key: 'XLK' }],
  });
  assert.strictEqual(r.symbols.length, 1);
  assert.strictEqual(r.members[0].sector, 'XLK', '輸出一律大寫，避免前端分組出兩個 XLK');
});

t('D6 一檔多版塊時取權重最高者為主場', () => {
  const index = indexOf([
    ['AMZN', 'XLY', 22, 1],
    ['AMZN', 'XLK', 5, 9],     // 次要歸屬，權重較低
  ]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['AMZN'], sectorIndex: index, favoredSectors: [{ key: 'XLY' }],
  });
  assert.strictEqual(r.symbols.length, 1);
  assert.strictEqual(r.members[0].sector, 'XLY');
  assert.deepStrictEqual(r.members[0].otherSectors, ['XLK']);
});

t('D7 主場不在優勢版塊時，不可因為「次要歸屬有中」就收進池', () => {
  // 反向對照 D6：若用「任一個版塊入選就收」，會把主場在弱勢版塊的
  // 股票混進來，等於版塊閘門失效。
  const index = indexOf([
    ['XYZ', 'XLE', 25, 1],      // 主場：能源（未入選）
    ['XYZ', 'XLK', 3, 20],      // 次要：科技（入選）
  ]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['XYZ'], sectorIndex: index, favoredSectors: [{ key: 'XLK' }],
  });
  assert.strictEqual(r.symbols.length, 0, '主場不在優勢版塊就該排除');
  assert.strictEqual(r.excluded.sectorNotFavored.count, 1);
});

t('D8 成員依權重由大到小排序（大市值流動性佳者優先）', () => {
  const index = indexOf([
    ['SMALL', 'XLK', 1, 70], ['BIG', 'XLK', 30, 1], ['MID', 'XLK', 10, 20],
  ]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['SMALL', 'BIG', 'MID'], sectorIndex: index, favoredSectors: [{ key: 'XLK' }],
  });
  assert.deepStrictEqual(r.symbols, ['BIG', 'MID', 'SMALL']);
});

t('D9 代碼正規化：BRK.B 收斂為 BRK-B', () => {
  const index = indexOf([['BRK-B', 'XLF', 15, 1]]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['BRK.B'], sectorIndex: index, favoredSectors: [{ key: 'XLF' }],
  });
  assert.deepStrictEqual(r.symbols, ['BRK-B']);
});

t('D10 空母體／缺 sectorIndex 不崩', () => {
  const a = sectorFlow.buildDynamicPool({ universe: [], sectorIndex: new Map(), favoredSectors: [] });
  assert.strictEqual(a.symbols.length, 0);
  assert.strictEqual(a.funnel.universe, 0);

  const b = sectorFlow.buildDynamicPool({ universe: ['AAPL'], favoredSectors: [{ key: 'XLK' }] });
  assert.strictEqual(b.symbols.length, 0);
  assert.strictEqual(b.excluded.sectorUnknown.count, 1, '沒有 index 時應歸類為「無歸屬」而非崩潰');
});

t('D11 重複代碼只收一次', () => {
  const index = indexOf([['AAPL', 'XLK', 20, 1]]);
  const r = sectorFlow.buildDynamicPool({
    universe: ['AAPL', 'AAPL', 'aapl'], sectorIndex: index, favoredSectors: [{ key: 'XLK' }],
  });
  assert.strictEqual(r.symbols.length, 1);
});

/* ============================================================
   E. cross 傳遞鏈（rankSectors → classifySectors）
   ============================================================ */

t('E1【關鍵】rankSectors 必須保留 cross', () => {
  /*
   * 這條測試存在的理由：rankSectors 早期是「挑欄位重建物件」，
   * 於是 cross 在傳遞中消失，下游 s.cross 永遠 undefined。
   * 後果是 classifySectors 的降級規則變成永不觸發的死碼 ——
   * 沒有任何錯誤、輸出看起來完全正常，只是「山頂領先者不會被降級」。
   * 這種靜默失效只能靠測試釘住。
   */
  const r = smAi.rankSectors([
    sec('XLK', { quadrant: 'leading', cross: cross('weakening', 'high') }),
    sec('XLI', { quadrant: 'leading', ratio: 101, momentum: 101, cross: null }),
  ]);
  const xlk = r.find((s) => s.key === 'XLK');
  assert.ok(xlk.cross, 'cross 不得遺失');
  assert.strictEqual(xlk.cross.confidence, 'high');
  assert.strictEqual(xlk.cross.next, 'weakening');
});

t('E2 rankSectors 的輸出可直接餵給 classifySectors 並觸發降級', () => {
  // 端到端：證明兩個函式串起來語意一致（E1 只證明欄位在，這條證明它有用）
  const ranked = smAi.rankSectors([
    sec('XLK', { quadrant: 'leading', ratio: 106, momentum: 105, cross: cross('weakening', 'high') }),
    sec('XLI', { quadrant: 'leading', ratio: 103, momentum: 102, cross: null }),
  ]);
  const cls = sectorFlow.classifySectors(ranked);
  const byKey = Object.fromEntries(cls.map((s) => [s.key, s]));
  assert.strictEqual(byKey.XLK.verdict, sectorFlow.VERDICT.WATCH, '最高分但山頂 → 觀察');
  assert.strictEqual(byKey.XLI.verdict, sectorFlow.VERDICT.FAVORED);
});

t('E3 rankSectors 保留 analysis 與 trail（資金流向需要）', () => {
  const trail = [{ ratio: 100, momentum: 99 }, { ratio: 104, momentum: 103 }];
  const r = smAi.rankSectors([
    { ...sec('XLK'), trail, analysis: { length: 2 } },
    sec('XLI', { ratio: 101, momentum: 101 }),
  ]);
  const xlk = r.find((s) => s.key === 'XLK');
  assert.ok(Array.isArray(xlk.trail), 'trail 不得遺失');
  assert.strictEqual(xlk.trail.length, 2);
  assert.ok(xlk.analysis, 'analysis 不得遺失');
});

/* ============================================================
/* ============================================================
   F. 決策路徑停用（P0-6）
   ============================================================

   舊版 F/G/H 三節測的是「四鍵版塊排序、attachSector、concentration、
   screen() 的版塊模式整合」。這四樣東西已全部移除，所以那些斷言
   不是在測「程式對不對」，而是在測「程式還存不存在」——留著它們
   只會得到一堆 is not a function。

   但「移除」本身需要被釘住。理由：
     移除一個決策路徑最危險的失敗模式是「有人把它接回去，而且沒有人發現」。
     因為它不會報錯——它會安靜地產出一份看起來正常的清單，
     只是有 408 檔股票從此不再被檢查。

   所以這一節測四件事：
     ① 斷路器真的會斷（回傳結構化失敗，而不是空清單）
     ② 斷路器不花任何上游請求（停用的意思是不做事，不是做完再丟）
     ③ 純函式仍可用（規則知識沒有被一起刪掉）
     ④ 已移除的排序鍵有墊場處理（舊呼叫端不會收到 400）
*/

/** async 版測試。舊版把 async 函式塞進同步的 t()，Promise 被丟棄 → 假綠。 */
async function ta(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

async function runRemovalTests() {
  console.log('\n=== 決策路徑停用 ===\n');

  await ta('F1 開關是 false（不是環境變數可覆寫的）', async () => {
    assert.strictEqual(sectorFlow.DECISION_PATH_ENABLED, false);
    /*
     * 這裡刻意只斷言 false，不去讀 process.env。
     *
     * 為什麼：若哪天有人加了 `|| process.env.ENABLE_SECTOR_FLOW === '1'`，
     * 那條斷言會在某台設了環境變數的機器上靜默通過、在 CI 上紅。
     * 「看環境決定對錯」的測試沒有價值。開關是 const，改它必然要改
     * 這一行，而改這一行就會看到這段說明。
     */
  });

  await ta('F2 buildSectorFlow 回傳結構化失敗，不是空清單', async () => {
    const r = await sectorFlow.buildSectorFlow({}, {});
    assert.strictEqual(r.ok, false, '停用的路徑不可以回 ok:true');
    assert.strictEqual(r.code, sectorFlow.DISABLED_CODE);
    assert.strictEqual(r.disabled, true);
    assert.ok(r.message, '必須有可讀訊息');
    assert.ok(r.hint, '必須告訴使用者該改用什麼');
    assert.ok(r.migration && r.migration.screening, '必須附替代端點');
    /*
     * 關鍵：不可以回空陣列假裝成功。
     * { ok: true, rows: [] } 會被前端畫成「今天沒有符合條件的股票」——
     * 那是市場訊息，而這裡是程式狀態。兩者混淆是最糟的失敗模式。
     */
    assert.ok(!('rows' in r), '失敗結果不該帶 rows（會被誤當成「今天沒股票」）');
    assert.ok(!('picks' in r), '失敗結果不該帶 picks');
  });

  await ta('F3 斷路器不碰上游（停用是不做事，不是做完再丟）', async () => {
    /*
     * 用「會爆炸的 deps」來證明。
     *
     * 若 buildSectorFlow 內部還有任何一行去呼叫 deps.datasource，
     * 這裡就會拋錯。這比「量測耗時」可靠得多：耗時受快取、GC、
     * 機器負載影響，而一個 throw 不會說謊。
     */
    const boom = new Proxy({}, {
      get(_, prop) {
        throw new Error(`停用的路徑不該存取 deps.${String(prop)}`);
      },
    });
    const r = await sectorFlow.buildSectorFlow(boom, { topN: 2, timeframe: 'weekly' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.code, sectorFlow.DISABLED_CODE);
  });

  await ta('F4 停用後仍保留純函式的判定知識（不是把規則一起刪掉）', async () => {
    /*
     * classifySectors / pickFavored / buildDynamicPool 不依賴任何外部模組，
     * 只做陣列運算。留著它們的理由：若未來真的取得可靠的版塊資金流資料，
     * 這些判定規則可以直接重用，不必重新推導「山頂領先者該降級」。
     *
     * 這條確保「移除決策路徑」不等於「清空整個模組」——兩者差很多：
     * 前者是拿掉入口，後者是燒掉圖紙。
     */
    const ranked = [sec('XLK', { quadrant: 'leading', rank: 1 })];
    const cls = sectorFlow.classifySectors(ranked);
    assert.strictEqual(cls.length, 1);
    assert.strictEqual(cls[0].verdict, sectorFlow.VERDICT.FAVORED);

    const picked = sectorFlow.pickFavored(cls, 2);
    assert.strictEqual(picked.favored.length, 1);
    assert.strictEqual(picked.topN, 2);
  });

  await ta('F5 normTopN 仍可用（純函式，供未來重用）', async () => {
    assert.strictEqual(sectorFlow.normTopN(undefined), 2);
    assert.strictEqual(sectorFlow.normTopN(99), sectorFlow.MAX_TOP_N);
    assert.strictEqual(sectorFlow.normTopN(-1), 2);
    assert.strictEqual(sectorFlow.normTopN(2.7), 2);
  });

  /* ============================================================
     G. screener 的移除面：排序鍵退場與欄位語意
     ============================================================ */

  console.log('\n=== screener 移除面 ===\n');

  await ta('G1 sortBy=sector 不再合法，但不會害舊呼叫端拿到 400', async () => {
    /*
     * 這兩件事必須同時成立：
     *   ① SORTABLE 不含 sector  → 新程式碼不會再產生這個值
     *   ② DEPRECATED_SORTS 接住 → 舊的請求不會 400
     *
     * 只做①：舊書籤 / 舊 service worker / 外部 cron 全部壞掉。
     * 只做②：新程式碼仍可能寫出 sortBy='sector' 而沒有人警告。
     */
    assert.strictEqual(screener.SORTABLE.has('sector'), false, '不該還是合法排序鍵');
    assert.ok(screener.DEPRECATED_SORTS.sector, '必須有墊場處理');

    const old = screener.normalizeOptions({ sortBy: 'sector' });
    assert.strictEqual(old.ok, true, '舊參數不該讓請求失敗');
    assert.strictEqual(old.opts.sortBy, 'aiScore');
    assert.strictEqual(old.opts.deprecatedSort.requested, 'sector');
    assert.ok(/版塊/.test(old.opts.deprecatedSort.reason),
      '說明必須提到版塊，否則使用者看不懂為什麼被換掉');
  });

  await ta('G2 真正非法的排序鍵仍然擋下（墊場表不是萬用後門）', async () => {
    const bad = screener.normalizeOptions({ sortBy: 'sectorRank' });
    assert.strictEqual(bad.ok, false, 'sectorRank 不在墊場表裡，必須擋');
    assert.strictEqual(bad.code, 'BAD_PARAMS');
  });

  await ta('G3 attachSector 與 concentration 已從匯出移除', async () => {
    /*
     * 斷言「已移除」而不是「不存在」——兩者不同。
     * typeof x === 'undefined' 對「從未存在」與「刻意刪除」都成立。
     * 這裡寫明測試意圖是「我們刻意刪了它」：未來若有人加回來，
     * 這條會紅，強迫他說明為什麼。
     */
    assert.strictEqual(typeof screener.attachSector, 'undefined',
      'attachSector 的資料來源（sector-flow 動態池）已停用，不該復活');
    assert.strictEqual(typeof screener.concentration, 'undefined',
      'concentration 只在版塊優先排序下有意義，排序移除後它恆為 0');
  });

  await ta('G4 sortRows 只剩單欄位語意（四鍵分支已移除）', async () => {
    const rows = [
      { symbol: 'A', score: 70 },
      { symbol: 'B', score: 90 },
      { symbol: 'C', score: null },
    ];
    const desc = screener.sortRows(rows, 'score', 'desc').map((r) => r.symbol);
    assert.deepStrictEqual(desc, ['B', 'A', 'C'], 'null 必須沉底，不是當成 0');

    const asc = screener.sortRows(rows, 'score', 'asc').map((r) => r.symbol);
    assert.deepStrictEqual(asc, ['A', 'B', 'C'], 'null 在 asc 也要沉底');
  });
}

runRemovalTests().then(() => {
  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    failures.forEach((f2) => console.log(`  ✗ ${f2.name}\n      ${f2.msg}`));
    process.exit(1);
  }
}).catch((e) => {
  console.error('測試崩潰：', e.message);
  process.exit(1);
});
