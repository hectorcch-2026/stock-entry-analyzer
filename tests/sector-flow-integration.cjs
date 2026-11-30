#!/usr/bin/env node
'use strict';

/**
 * 選股流程 — 端到端整合測試（全離線）
 *
 * ── 這一支原本測什麼，現在測什麼 ──────────────────────────
 * 原本：階段一（版塊）→ 階段二（動態池）→ 階段三（個股）真的接得起來。
 * 現在：那條決策路徑**已被移除**（lib/sector-flow.js 的 DECISION_PATH_ENABLED）。
 *       若繼續測它，測的是一段不存在的程式；若直接刪檔，就失去覆蓋。
 *
 * 保留這一支、改測新管線的理由是「接線」本身仍然會壞，而且壞法一模一樣：
 * 單元測試證明每個零件對（Gate 判得對、評分算得對、去重挑得對），
 * 但證明不了**這幾個零件真的被串在一起**。最典型的靜默失敗是：
 *
 *   · screen() 回傳 picks，而 tracker-job 仍只讀 rows → 去重只在畫面上生效
 *   · 去重結果有 note，而 stats 沒有把 note 傳出去 → 使用者看不到發生什麼
 *   · scheduler 算得出漏斗，卻沒把 funnelLog 寫進 payload → 隔天無從診斷
 *   · 舊連結帶 sectorFlow=1，而伺服器回 200 空清單 → 使用者以為「今天沒標的」
 *
 * 這些都是「每個零件都對、整條線不動」。所以這一支測的是**跨模組契約**，
 * 不是演算法。
 *
 * ── 關於 aiScore 與 analyzer 的 score ──────────────────────
 * screen() 的 `aiScore` 是**五因子現算的**（RS／流動性／量能／趨勢／進場），
 * 不是 analyzer 回報的 `score`。所以想控制排序，必須調**因子輸入**
 * （ret63、rvol、distMa20Atr…），改 `score: 99` 完全沒用 —— 那只是
 * 顯示用的舊欄位。這一點若搞錯，測試會「看起來在測排序，其實全同分」。
 *
 * 全離線做法：
 *   1. analyzer 用注入的假物件，不碰 Yahoo
 *   2. 母體代碼取自真實 pool（真實代碼才有真實 GICS 版塊可驗證去重）
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const pool = require('../lib/pool');
const screener = require('../lib/screener');
const gate = require('../lib/gate');
const scheduler = require('../lib/scheduler');
const trackerJob = require('../lib/tracker-job');
const picksTracker = require('../lib/picks-tracker');
const sectorFlow = require('../lib/sector-flow');

let pass = 0;
let fail = 0;
const failures = [];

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

/* ============================================================
   輔助：可控制通過／不通過的假 analyzer
   ============================================================ */

/**
 * 造一檔「真的能過 Gate」的分析結果。
 *
 * 為什麼每個欄位都要給足：
 *   Gate 是 fail-closed 的 —— 缺 avgVol / adtv / bars / adrPct / stage2
 *   任何一項都直接淘汰，而不是「當作 0 分」。所以一個「只填了 price 和 score」
 *   的假物件會讓所有股票都被淘汰，於是「去重有沒有生效」這種測試
 *   會因為「根本沒有列」而假通過（0 檔去重後還是 0 檔）。
 *
 * @param {string} sym
 * @param {object} over 覆寫欄位（用來刻意製造不合格或高分／低分的股票）
 * @param {number} over.ret63 3 個月報酬 → 決定 RS 百分位 → 決定 aiScore
 *
 * ── 2026-11 補上 vcp / convergence ────────────────────────
 * 這一輪把「趨勢品質」從兩個 52 週靜態指標，換成 VCP 收窄 + 高點收斂，
 * 兩者都由 analyzer 的 snapshot 產出（vcpPattern 只需 30 根 K 線）。
 *
 * 所以一份「500 根 K 線的真實分析結果」一定帶這兩個欄位；樁若不給，
 * 它代表的就不是「一支合格的股票」而是「一支資料殘缺的股票」——
 * 趨勢因子拿 0 分，總分掉到 55 左右而過不了 MIN_SCORE。
 *
 * 這種失敗特別容易誤導：B3/B4 會紅成「去重規則壞了」，
 * 但去重完全正常，只是根本沒有列可以去重。與上面那段註解
 * 警告的是同一種假象，換了一個欄位而已。
 */
function mkAnalysis(sym, over = {}) {
  const base = {
    meta: { symbol: sym, name: sym, market: 'us', currency: 'USD', price: 100 },
    score: 80,
    verdict: 'watch-buy',
    snapshot: {
      price: 100,
      atr: 2,
      atrPct: 2,
      changePct: 1,
      // vol20 = 2,000 萬股 → ADTV = 20M × $100 = $2B，遠超 $50M 門檻
      volume: { vol20: 2e7, vol5: 2e7, ratio: 1.0, rvol: 3 },
      adrPct: 3.0,
      distMa20Atr: 0.1,
      ret63: 0.10,
      stage2: {
        aboveMa50: true, aboveMa150: true, aboveMa200: true,
        ma150AboveMa200: true, ma50AboveLong: true, ma200Rising: true,
        ma50: 98, ma150: 95, ma200: 92,
        pctFrom52wHigh: 4, pctAbove52wLow: 45,
      },
      /* 回檔逐次收窄（20% → 12% → 7%）＝ 理想的 VCP 收縮 */
      vcp: {
        tightening: 1, pairs: 3, contractingPairs: 2,
        firstDepth: 20, lastDepth: 7.06, fallback: false,
        depths: [20, 12, 7.06], rangePct: 8,
      },
      /* 距 52 週高點的距離在 20 根內縮小 8 個百分點 → 動能仍在增強 */
      convergence: { now: 4, prev: 12, delta: 8 },
    },
    buyZone: { lower: 95, upper: 98, stopLoss: 90, target: 110 },
    backtest: { horizons: { 20: { winRate: 0.6 } }, samples: 50 },
    dataQuality: { bars: 500, gaps60: 0, lastBarOpen: false },
    priceData: { adj: 'none', covered: 0, bars: 500, adjusted: false },
  };
  if (over.meta) Object.assign(base.meta, over.meta);
  if (over.snapshot) Object.assign(base.snapshot, over.snapshot);
  if (over.dataQuality) Object.assign(base.dataQuality, over.dataQuality);
  if (over.score != null) base.score = over.score;
  return base;
}

/**
 * 依「報酬率」產生 analyzer。
 *
 * 這是唯一能控制 aiScore 排序的槓桿：RS 佔 30 分權重，
 * 而 rsPct 是母體內 ret63 的百分位。報酬越高 → 百分位越高 → aiScore 越高。
 *
 * @param {object} retMap  { symbol: 報酬率 }
 * @param {Set}    badSet  這些代碼回傳「缺成交量」→ 應被 Gate 淘汰
 */
function fakeAnalyzer(retMap, badSet) {
  return {
    calls: [],
    async analyze(sym) {
      this.calls.push(sym);
      if (badSet && badSet.has(sym)) {
        return mkAnalysis(sym, { snapshot: { volume: null, adrPct: null } });
      }
      return mkAnalysis(sym, { snapshot: { ret63: retMap[sym] != null ? retMap[sym] : 0 } });
    },
  };
}

/* ============================================================
   A. 母體與版塊標籤 — 去重的前提
   ============================================================ */

(async () => {
  console.log('\n=== A. 母體與版塊標籤 ===\n');

  await ta('A1 母體每檔都能查到 GICS 版塊（否則去重靜默失效）', async () => {
    /*
     * 這一條是去重機制的**前提**，不是無關的環境檢查。
     * diversifyBySector 對「沒有 sector 的列」的處理是「不參與去重但保留」，
     * 所以如果版塊標籤全部查不到，去重會**安靜地什麼都不做**——
     * 名單照樣產出、畫面照樣正常、只有風險集中這件事沒被處理。
     */
    const symbols = pool.all().slice(0, 80);
    assert.ok(symbols.length > 0, '母體不可為空');
    for (const s of symbols) {
      const rec = pool.get(s);
      assert.ok(rec, `${s} 在母體中查不到`);
      assert.ok(rec.sector, `${s} 缺少 sector 欄位 —— 去重會靜默失效`);
    }
  });

  await ta('A2 母體至少有 5 個不同版塊（否則「同版塊」測試沒有意義）', async () => {
    const sectors = new Set(pool.all().map((s) => (pool.get(s) || {}).sector).filter(Boolean));
    assert.ok(sectors.size >= 5, `只找到 ${sectors.size} 個版塊，不足以驗證去重`);
  });

  /* ============================================================
     B. screen() 的兩份名單 — rows 與 picks
     ============================================================ */

  console.log('=== B. rows / picks 兩份名單 ===\n');

  /**
   * 找出一組「同版塊兩檔 + 另一版塊一檔」的真實代碼。
   *
   * 為什麼一定要用真實代碼：sector 是從 pool-us-500.json 注入的，
   * 自己編的代碼查不到版塊 → 全部 untagged → 去重無從發生 →
   * 「去重有沒有生效」的測試會假通過（沒東西可去重）。
   */
  function pickSymbols() {
    const bySector = new Map();
    for (const s of pool.all()) {
      const sec = (pool.get(s) || {}).sector;
      if (!sec) continue;
      if (!bySector.has(sec)) bySector.set(sec, []);
      bySector.get(sec).push(s);
    }
    const entries = [...bySector.entries()].filter(([, a]) => a.length >= 2);
    if (entries.length < 2) throw new Error('母體中找不到兩個各有 ≥2 檔的版塊，無法測去重');
    const [secA, listA] = entries[0];
    const [secB, listB] = entries[1];
    return { same: [listA[0], listA[1]], other: listB[0], secA, secB };
  }

  await ta('B1 rows 是排行榜（不受 topN 限制），picks 是推介名單（受 topN 限制）', async () => {
    /*
     * 這是本次重構最容易被後續改壞的一條契約。
     * rows 若被誤設為 div.picked，使用者在畫面設「顯示 30 檔」卻只看到 2 檔，
     * 而且沒有任何錯誤 —— 看起來就像「今天只有 2 檔通過篩選」。
     *
     * 注意查核的是 stats.passedGate（= sorted.length）而不是 rows.length：
     * limit 會截斷 rows，但通過 Gate 的檔數不該被 limit 影響。
     */
    const g = pickSymbols();
    const symbols = [...g.same, g.other];
    const out = await screener.screen(
      { analyzer: fakeAnalyzer({}), symbols },
      { limit: 30, topN: 2, minScore: 0 },
      { concurrency: 3 }
    );

    assert.strictEqual(out.ok, true, `screen 失敗：${out.error && out.error.message}`);
    assert.strictEqual(out.stats.funnel.passedGate, 3,
      `3 檔都該通過 Gate，實際 ${out.stats.funnel.passedGate}`);
    assert.strictEqual(out.rows.length, 3, `rows 應為 3 檔，實際 ${out.rows.length}`);
    assert.ok(out.picks.length <= 2, `picks 不可超過 topN=2，實際 ${out.picks.length}`);
    assert.strictEqual(out.stats.returned, out.rows.length, 'stats.returned 應等於 rows 長度');
    assert.strictEqual(out.stats.picked, out.picks.length, 'stats.picked 應等於 picks 長度');
    assert.strictEqual(out.stats.topN, 2,
      'stats 必須帶 topN，否則前端無法解釋為何 picks 少於 rows');
  });

  await ta('B2 picks ⊆ rows（推介名單必須是排行榜的子集，不是另一份計算）', async () => {
    const g = pickSymbols();
    const out = await screener.screen(
      { analyzer: fakeAnalyzer({}), symbols: [...g.same, g.other] },
      { limit: 30, topN: 2, minScore: 0 },
      { concurrency: 3 }
    );
    const rowSyms = new Set(out.rows.map((r) => r.symbol));
    for (const p of out.picks) {
      assert.ok(rowSyms.has(p.symbol), `${p.symbol} 出現在 picks 但不在 rows —— 兩份名單必須同源`);
    }
    assert.ok(out.picks.length <= out.rows.length, 'picks 不可能多於 rows');
  });

  await ta('B3 同版塊兩檔分數都高於第三檔時，去重把第二名換掉', async () => {
    /*
     * 這是整條管線的核心行為。要讓它有意義，必須讓
     * 「同版塊的兩檔」aiScore 都高於「別的版塊那檔」——
     * 否則即使不去重，picks 也會剛好是 (同A, 別B)，測試就假通過了。
     *
     * ret63：same[0]=0.50 > same[1]=0.40 > other=0.01
     *   → RS 百分位：100 / 50 / 0 → RS 得分 30 / 15 / 0
     *   → 去重前 topN=2 會是 (same[0], same[1])，去重後必須是 (same[0], other)
     */
    const g = pickSymbols();
    const retMap = { [g.same[0]]: 0.50, [g.same[1]]: 0.40, [g.other]: 0.01 };
    const out = await screener.screen(
      { analyzer: fakeAnalyzer(retMap), symbols: [...g.same, g.other] },
      { limit: 30, topN: 2, minScore: 0, diversifySector: true },
      { concurrency: 3 }
    );

    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.rows.length, 3, '三檔都該通過 Gate（排行榜不去重）');

    // 先確認「若不去重，前兩名確實是同版塊那兩檔」——否則這條測試沒測到東西
    const noDiv = await screener.screen(
      { analyzer: fakeAnalyzer(retMap), symbols: [...g.same, g.other] },
      { limit: 30, topN: 2, minScore: 0, diversifySector: false },
      { concurrency: 3 }
    );
    assert.deepStrictEqual(noDiv.picks.map((p) => p.symbol), [g.same[0], g.same[1]],
      '前提不成立：不去重時前兩名應為同版塊那兩檔，否則本測試無法證明去重有效');

    const pickSyms = out.picks.map((p) => p.symbol);
    assert.deepStrictEqual(pickSyms, [g.same[0], g.other],
      `去重後應為 [${g.same[0]}, ${g.other}]，實際 [${pickSyms.join(', ')}]`);
    assert.strictEqual(out.stats.sectorDiversify.conflict, true,
      'conflict 應為 true —— 去重規則確實改變了名單');
    assert.ok(out.stats.sectorDiversify.note,
      '去重生效時必須有可讀說明，否則使用者不知道為何第二名沒進');
    assert.ok(/去重/.test(out.stats.sectorDiversify.note));
    /*
     * 說明必須具名列出「被跳過的是誰」。
     * 只說「已按版塊去重」而不說跳過了哪一檔，使用者無從判斷
     * 這是規則生效還是名單剛好只有這樣 —— 而這兩種情況的後續動作
     * 完全不同（前者是正常，後者是資料有問題）。
     */
    assert.ok(out.stats.sectorDiversify.note.includes(g.same[1]),
      `去重說明應列出被跳過的 ${g.same[1]}，實際：${out.stats.sectorDiversify.note}`);
  });

  await ta('B4 不同版塊時不去重（規則不可過度觸發）', async () => {
    /*
     * 反向對照。若 diversifyBySector 永遠跳過第二檔（例如把
     * `usedSectors.has(sec)` 誤寫成 `picked.length > 0`），B3 仍會綠，
     * 但使用者永遠只拿到 1 檔。這一條專門抓那種錯。
     */
    const g = pickSymbols();
    const out = await screener.screen(
      { analyzer: fakeAnalyzer({ [g.same[0]]: 0.5, [g.other]: 0.01 }), symbols: [g.same[0], g.other] },
      { limit: 30, topN: 2, minScore: 0, diversifySector: true },
      { concurrency: 3 }
    );
    assert.strictEqual(out.picks.length, 2, `兩檔不同版塊都該入選，實際 ${out.picks.length}`);
    assert.strictEqual(out.stats.sectorDiversify.conflict, false, '沒有衝突時 conflict 應為 false');
  });

  await ta('B5 版塊標籤覆蓋率是去重機制的自檢（tagged 應等於通過數）', async () => {
    const g = pickSymbols();
    const out = await screener.screen(
      { analyzer: fakeAnalyzer({}), symbols: [...g.same, g.other] },
      { limit: 30, topN: 2, minScore: 0 },
      { concurrency: 3 }
    );
    const d = out.stats.sectorDiversify;
    assert.strictEqual(d.sectorTagged, out.rows.length,
      `所有列都該有版塊標籤（tagged=${d.sectorTagged}, rows=${out.rows.length}）`);
    assert.strictEqual(d.sectorUntagged, 0, '不該有查不到版塊的列');
    assert.strictEqual(d.sectorCoverageRate, 100, `覆蓋率應為 100，實際 ${d.sectorCoverageRate}`);
  });

  await ta('B6 查不到版塊的列會被**保留**且計入 untagged（不靜默丟掉也不靜默去重）', async () => {
    /*
     * 這條同時防兩種相反的錯誤：
     *   ① 沒有版塊的列被丟掉 → 使用者的名單莫名變短，而「少了誰」看不出來
     *   ② 沒有版塊的列被當成同一個版塊 → 它們會互相去重，錯誤地只剩一檔
     *
     * 正確行為是「不參與去重，但要保留並計數」。
     * 計數是關鍵：untagged 突然變大代表 pool 檔壞了或代碼對不上，
     * 而那會讓整個去重機制靜默失效。
     *
     * 用一個母體外的代碼（ZZZZ）製造「查不到版塊」的列。
     */
    const g = pickSymbols();
    const unknown = 'ZZZZ';
    const out = await screener.screen(
      { analyzer: fakeAnalyzer({}), symbols: [...g.same, g.other, unknown] },
      { limit: 30, topN: 5, minScore: 0 },
      { concurrency: 3 }
    );

    const d = out.stats.sectorDiversify;
    assert.strictEqual(d.sectorUntagged, 1,
      `應有 1 檔查不到版塊，實際 ${d.sectorUntagged}`);
    assert.ok(d.sectorCoverageRate < 100, `覆蓋率應低於 100，實際 ${d.sectorCoverageRate}`);

    assert.ok(out.rows.some((r) => r.symbol === unknown),
      `${unknown} 查不到版塊，不該從排行榜被丟掉 —— 它只是「無法去重」，不是「不合格」`);

    /*
     * 關鍵：也要在 picks 裡。
     * 排行榜不去重，所以「有版塊」與「沒版塊」的列都會在 rows 裡 ——
     * 丟掉 untagged 的變異因此在 rows 上完全看不出來。
     * 只有 picks 會經過 diversifyBySector，那裡才是丟棄發生的地方。
     */
    assert.ok(out.picks.some((p) => p.symbol === unknown),
      `${unknown} 應出現在推介名單裡（topN=5 有位置），實際 [${out.picks.map((p) => p.symbol).join(', ')}]`);
  });

  /* ============================================================
     C. 漏斗 — 診斷資訊必須跨模組送達
     ============================================================ */

  console.log('=== C. Gate 漏斗的跨模組傳遞 ===\n');

  await ta('C1 被 Gate 淘汰的檔數會出現在 stats.funnel，且數字自洽', async () => {
    const g = pickSymbols();
    const symbols = [g.same[0], g.same[1], g.other];
    const bad = new Set([g.other]);
    const out = await screener.screen(
      { analyzer: fakeAnalyzer({}, bad), symbols },
      { limit: 30, topN: 2, minScore: 0 },
      { concurrency: 3 }
    );

    const f = out.stats.funnel;
    assert.ok(f, 'stats.funnel 必須存在，否則每日漏斗無法診斷');
    assert.strictEqual(f.universe, 3, `母體應為 3，實際 ${f.universe}`);
    assert.strictEqual(f.passedGate, 2, `應有 2 檔通過 Gate，實際 ${f.passedGate}`);
    assert.strictEqual(f.excluded, 1, `應淘汰 1 檔，實際 ${f.excluded}`);
    assert.strictEqual(f.failed, 0, `不該有分析失敗，實際 ${f.failed}`);
    assert.ok(f.byCode && Object.keys(f.byCode).length > 0,
      'byCode 不可為空 —— 否則看不出門檻卡在哪一關');
    assert.strictEqual(f.universe, f.passedGate + f.excluded,
      '母體必須等於通過 + 淘汰（漏斗數字自洽）');
    /*
     * 存活率的分母是母體、分子是**通過 Gate 的檔數**（sorted.length），
     * 不是排行榜長度（會被 limit 截斷）。
     * 兩者混用會讓存活率看起來偏低而沒有任何錯誤 —— 使用者會去
     * 調鬆門檻，但真正的問題是 limit 設太小。
     */
    assert.strictEqual(f.survivalRate, +((2 / 3) * 100).toFixed(1),
      `存活率應為 2/3 = 66.7，實際 ${f.survivalRate}`);
    assert.strictEqual(f.excluded, 1,
      '淘汰數是實際被 Gate 擋下的檔數，不隨 limit 變動');
  });

  await ta('C2 存活率的分母是母體、分子是通過 Gate 數（不是最終入榜數）', async () => {
    /*
     * 為什麼需要「通過 Gate 但總分不及格」的股票才測得出來：
     *   存活率若誤用 `rows.length`（已套分數門檻與 limit 之後的名單）
     *   而不是 `sorted.length`（通過 Gate 的總數），在沒有低分股票時
     *   兩者剛好相等，測試永遠綠。
     *
     * 這個錯誤的實際後果：使用者看到偏低的存活率，以為 **Gate 門檻**
     * 太嚴而去調鬆流動性要求 —— 但真正擋掉那些股票的是 **評分**，
     * 兩者的調整方向完全不同。漏斗的三個數字必須各自有意義：
     *   passedGate   = 通過資格的人數（門檻校準看這個）
     *   survived     = 其中總分及格的（推介品質看這個）
     *   rows         = 實際回給前端的（還受 limit 截斷）
     *
     * 這裡刻意造三種股票：
     *   ① good  —— 高 RS 高分 → 通過 Gate 且入榜
     *   ② dull  —— 通過 Gate 但 RS 低、遠離均線、量能平庸 → 總分 < 60
     *   ③ bad   —— 缺成交量 → 被 Gate 淘汰
     */
    const g = pickSymbols();
    const symbols = [g.same[0], g.same[1], g.other];
    const dull = g.other;
    const bad = g.same[1];

    const analyzer = {
      async analyze(sym) {
        if (sym === bad) return mkAnalysis(sym, { snapshot: { volume: null, adrPct: null } });
        if (sym === dull) {
          /*
           * 用合法但平庸的因子值：通過 Gate，但五因子拿不到 MIN_SCORE。
           *
           * ⚠ 這組數字必須「顯著低於門檻」，不能只是剛好低於。
           * MIN_SCORE 是會重新校準的（2026-11-30 由 60 → 52），
           * 若這裡只做到 57 分，門檻一降它就會跟著及格，
           * 於是 C2 的前置條件（只有 1 檔入榜）失效而紅。
           *
           * 那個紅是**測試樁太鬆**，不是存活率算錯——但兩者看起來一樣。
           * 所以刻意把四個因子同時壓到接近最低：
           *   · ret63 = -0.30  → RS 百分位墊底
           *   · distMa20Atr = 4.5 → 進場位置幾乎 0 分
           *   · rvol = 0.3     → 量能 0 分
           *   · VCP 不收窄     → 趨勢因子接近 0 分
           * 這樣即使門檻降到 50 也不會誤過。
           */
          return mkAnalysis(sym, {
            snapshot: {
              ret63: -0.30,          // RS 百分位最低
              distMa20Atr: 4.5,      // 遠離均線 → 進場位置近 0 分
              volume: { vol20: 2e7, vol5: 2e7, ratio: 1, rvol: 0.3 },  // 量能 0 分
              /* 回檔越收越寬（反 VCP）→ 趨勢因子低分 */
              vcp: {
                tightening: 0, pairs: 3, contractingPairs: 0,
                firstDepth: 5, lastDepth: 30, fallback: false,
                depths: [5, 15, 30], rangePct: 35,
              },
              /* 距高點越來越遠 → 收斂為負 */
              convergence: { now: 30, prev: 10, delta: -20 },
              stage2: {
                aboveMa50: true, aboveMa150: true, aboveMa200: true,
                ma150AboveMa200: true, ma50AboveLong: true, ma200Rising: true,
                pctFrom52wHigh: 25, pctAbove52wLow: 30,
              },
            },
          });
        }
        return mkAnalysis(sym, { snapshot: { ret63: 0.6 } });
      },
    };

    const out = await screener.screen(
      { analyzer, symbols },
      { limit: 30, topN: 5, minScore: 0 },
      { concurrency: 3 }
    );

    assert.strictEqual(out.stats.funnel.universe, 3, '母體應為 3');
    assert.strictEqual(out.stats.funnel.excluded, 1, '前提：應有 1 檔被 Gate 淘汰');
    assert.strictEqual(out.stats.funnel.passedGate, 2, '前提：應有 2 檔通過 Gate');
    assert.strictEqual(out.rows.length, 1,
      `前提：只有 1 檔總分及格並入榜（實際 ${out.rows.length}，dull 的分數為 ${out.rows.map((r) => r.aiScore).join(',')}）`);

    assert.strictEqual(out.stats.funnel.survivalRate, +((2 / 3) * 100).toFixed(1),
      `存活率應為 2/3=66.7（用通過 Gate 數），不是 1/3=33.3（用入榜數）。
       實際 ${out.stats.funnel.survivalRate}`);
  });

  await ta('C2b 流動性不足的股票不會進排行榜（fail-closed，不是 0 分放行）', async () => {    /*
     * 這是 P0 的核心修正。原本 applyFilters 寫的是
     * `row.avgVol != null && ...`，意思是「有值才檢查」——
     * 缺值的股票因此被**放行**。對一個「先過資格門檻再評分」的流程，
     * 這是致命的：缺資料的股票拿到 0 分但仍然入選。
     *
     * 這裡刻意斷言「完全不在 rows 裡」，而不只是「分數低」。
     */
    const g = pickSymbols();
    const bad = new Set([g.other]);
    const out = await screener.screen(
      { analyzer: fakeAnalyzer({}, bad), symbols: [g.same[0], g.other] },
      { limit: 30, topN: 5, minScore: 0 },
      { concurrency: 3 }
    );
    const syms = out.rows.map((r) => r.symbol);
    assert.ok(!syms.includes(g.other),
      `${g.other} 缺少成交量資料，仍出現在排行榜（fail-open 回歸）`);
    assert.ok(syms.includes(g.same[0]), '合格股票應入榜');
    assert.ok(out.stats.funnel.byCode.noAdtv > 0,
      '淘汰原因應記為 noAdtv（缺均額），而不是被算成「分數太低」');
  });

  await ta('C3 漏斗可被 scheduler 格式化為單行（可 grep 的運維產出）', async () => {
    const g = pickSymbols();
    const bad = new Set([g.other]);
    const out = await screener.screen(
      { analyzer: fakeAnalyzer({}, bad), symbols: [g.same[0], g.same[1], g.other] },
      { limit: 30, topN: 2, minScore: 0 },
      { concurrency: 3 }
    );

    const funnelLog = scheduler.buildFunnelLog('2026-01-05', out.stats);
    assert.ok(funnelLog, 'buildFunnelLog 必須回物件（stats.funnel 存在時）');
    assert.strictEqual(funnelLog.universe, out.stats.funnel.universe);
    assert.strictEqual(funnelLog.passed, out.stats.funnel.passedGate);

    /*
     * 關鍵：formatFunnelLine 讀的是 payload.funnelLog，不是 payload.stats。
     * 若 scheduler 忘了把 funnelLog 寫進 payload，這裡拿到的就是
     * 「無資料（screen 未回傳 stats）」—— 那正是這個測試要抓的接線錯誤。
     */
    const payload = { ok: true, key: '2026-01-05', durationMs: 1234, funnelLog };
    const line = scheduler.formatFunnelLine('2026-01-05', payload);
    assert.ok(typeof line === 'string' && line.length > 0, 'formatFunnelLine 必須回非空字串');
    assert.ok(!/無資料/.test(line), `漏斗有資料時不該說「無資料」，實際：${line}`);
    assert.ok(/2026-01-05/.test(line), `日期應出現在日誌行，實際：${line}`);
    assert.ok(/母體 3/.test(line), `應帶母體數，實際：${line}`);
    assert.ok(/通過 2/.test(line), `應帶通過數，實際：${line}`);
    assert.ok(/noAdtv/.test(line), `應帶淘汰原因代碼（可 grep），實際：${line}`);
  });

  await ta('C4 篩選失敗時漏斗行仍有意義（證明跑過但沒產出）', async () => {
    /*
     * 「排程沒觸發」與「跑過但失敗」的排查方向完全相反。
     * 兩者都不該是一片空白。
     */
    const payload = { ok: false, key: '2026-01-06', funnelLog: null, error: { code: 'TIMEOUT', message: '上游逾時' } };
    const line = scheduler.formatFunnelLine('2026-01-06', payload);
    assert.ok(/無資料/.test(line), `失敗時應明說無資料，實際：${line}`);
    assert.ok(/失敗/.test(line), `應標明是 screen 失敗（不是未觸發），實際：${line}`);
    assert.ok(/TIMEOUT/.test(line), `應帶錯誤代碼，實際：${line}`);
  });

  /* ============================================================
     D. 帳本 — 必須追蹤 picks，而非 rows
     ============================================================ */

  console.log('=== D. 帳本讀 picks ===\n');

  /**
   * 用**真的** picks-tracker，不是假物件。
   *
   * 為什麼不用 stub：
   *   「帳本收到什麼」這個問題的答案，取決於兩邊 —— tracker-job 傳什麼、
   *   以及 addPicks 怎麼處理它（它會自己套 minScore 與 dailyLimit、
   *   自己排序、自己擋重複開倉）。用 stub 只驗證了前半段，
   *   而後半段才是「使用者實際看到什麼」。
   *
   *   用真的 tracker 還有一個好處：state.processedPickDates 的互動
   *   會真的發生，接線錯誤（例如 markProcessed 沒被呼叫）就會暴露。
   */
  /**
   * 造一列「帳本願意收」的推介。
   *
   * 為什麼不能只給 symbol 與 score：
   *   addPick 會拒絕缺買區／止賺／止蝕價的列，理由是「缺價格的記錄
   *   不可能結算，收進來只會讓帳本長出一堆死列」。所以一份只寫了
   *   {symbol, score} 的假清單在本測試裡會全部變成 invalid，
   *   而「帳本收到哪幾檔」的答案就永遠是空陣列 —— 那不是去重失效，
   *   是測試資料不合格。這種假紅比假綠更浪費時間。
   */
  function row(sym, score, sector) {
    return {
      symbol: sym,
      name: sym,
      score,
      aiScore: score,
      price: 100,
      // 必須滿足 stop < buyLow <= buyHigh < target，否則 addPick 判為「區間不合理」
      zoneLower: 96,
      zoneUpper: 99,
      zoneStop: 90,
      zoneTarget: 115,
      sector,
      atrPct: 2,
      rrRatio: 2.5,
    };
  }

  function mkJob(payload, key) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-int-'));
    const ledgerDir = path.join(tmp, 'ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(path.join(tmp, `${key}.json`), JSON.stringify(payload), 'utf8');

    const tracker = picksTracker.create({ filePath: path.join(ledgerDir, 'ledger.json') });
    tracker.load();

    const job = trackerJob.createJob(
      { tracker, newsAi: null, notifier: null },
      {
        picksDir: tmp,
        stateFile: path.join(ledgerDir, 'job-state.json'),
        throttleMs: 0,
        backfillDays: 5,
      }
    );
    return {
      tmp,
      tracker,
      job,
      symbols: () => tracker.records.map((r) => r.symbol).sort(),
      cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
    };
  }

  await ta('D1 帳本收到的是 picks（已去重），不是 rows（未去重）', async () => {
    /*
     * 這條線若接錯，去重就只在畫面上生效、在帳本上完全失效 ——
     * 「有做但沒生效」的典型。而它不會報錯：帳本照樣有紀錄，
     * 只是把同一個風險押了兩次。
     */
    const key = '2026-01-05';
    const h = mkJob({
      ok: true,
      key,
      rows: [
        row('AAA', 90, 'Information Technology'),
        row('BBB', 88, 'Information Technology'),
        row('CCC', 60, 'Utilities'),
      ],
      picks: [
        row('AAA', 90, 'Information Technology'),
        row('CCC', 60, 'Utilities'),
      ],
    }, key);

    try {
      await h.job.dailyRun({ force: true });
      const got = h.symbols();
      assert.deepStrictEqual(got, ['AAA', 'CCC'],
        `帳本應追蹤去重後的 [AAA, CCC]，實際 [${got.join(', ')}]`);
      assert.ok(!got.includes('BBB'),
        'BBB 與 AAA 同版塊、已在 rows 但不在 picks —— 它不該進帳本（去重必須在帳本生效）');
    } finally {
      h.cleanup();
    }
  });

  await ta('D2 只有 rows 的歷史檔案仍可回溯（fallback 不可移除）', async () => {    /*
     * data/picks/ 底下有大量改版前產生的檔案，那些只有 rows。
     * 若移除 fallback，回溯處理舊日期時會全部變成「清單為空」，
     * 已建倉的紀錄就永遠補不進來 —— 而且錯誤訊息是「清單為空」，
     * 完全看不出是「這份檔案產生的時代還沒有 picks 這個欄位」。
     */
    const key = '2026-01-06';
    const h = mkJob({
      ok: true,
      key,
      // 刻意沒有 picks —— 模擬改版前的檔案
      rows: [
        row('OLD1', 80, 'Health Care'),
        row('OLD2', 79, 'Health Care'),
      ],
    }, key);

    try {
      await h.job.dailyRun({ force: true });
      const got = h.symbols();
      assert.deepStrictEqual(got, ['OLD1', 'OLD2'],
        `應從 rows 補進 [OLD1, OLD2]，實際 [${got.join(', ')}]`);
      assert.ok(h.tracker.state.processedPickDates.includes(key),
        '處理過的日期必須記進 processedPickDates，否則每次都會重新補錄');

      /*
       * 冪等性：同一天再跑一次不該新增任何記錄。
       * 這比「有沒有記錄 processedPickDates」更根本 —— 前者是手段，
       * 後者是目的。若只斷言手段，實作改用別的機制（例如 id 去重）
       * 就會假紅；若只斷言目的，實作漏記 processedPickDates 但碰巧
       * 被 id 去重救到，就抓不到真正想防的問題。兩者都斷言。
       */
      const before = h.symbols().length;
      await h.job.dailyRun({ force: true });
      assert.strictEqual(h.symbols().length, before,
        `重跑不該新增記錄（前 ${before} 檔，後 ${h.symbols().length} 檔）`);
    } finally {
      h.cleanup();
    }
  });

  await ta('D3 有 picks 但為空陣列時，退回 rows 而不是記成「清單為空」', async () => {
    /*
     * `picks: []` 是「今天沒有任何股票通過去重前的分數門檻」。
     * 但若 rows 有內容，代表當天確實分析出東西了 ——
     * 直接標成「清單為空」會讓這一天從帳本上消失。
     *
     * 實作上 `(picks && picks.length) ? picks : rows` 已經處理了，
     * 但這種「邊界剛好被短路運算子救到」的行為必須有斷言釘住，
     * 否則後人把三元式改寫成 `picks || rows` 就會靜默改變語意
     * （`[] || rows` → `rows`，看起來一樣，但 `picks ?? rows` 就不同了）。
     */
    const key = '2026-01-07';
    const h = mkJob({
      ok: true,
      key,
      picks: [],
      rows: [row('FALL1', 70, 'Utilities')],
    }, key);

    try {
      await h.job.dailyRun({ force: true });
      assert.deepStrictEqual(h.symbols(), ['FALL1'],
        'picks 為空但 rows 有內容時應退回 rows，否則這一天會從帳本上消失');
    } finally {
      h.cleanup();
    }
  });

  /* ============================================================
     E. 已移除的決策路徑 — 呼叫端會得到明確答案
     ============================================================ */

  console.log('=== E. 決策路徑的移除面 ===\n');

  await ta('E1 buildSectorFlow 回結構化失敗，且帶「該改去哪裡」的說明', async () => {
    const off = await sectorFlow.buildSectorFlow({ datasource: {} }, {});
    assert.strictEqual(off.ok, false, '停用的路徑不可回 ok:true');
    assert.strictEqual(off.disabled, true,
      '必須明確標記 disabled，否則呼叫端以為是暫時故障而重試');
    assert.strictEqual(off.code, sectorFlow.DISABLED_CODE);
    assert.ok(off.message, '必須帶可讀訊息');
    assert.ok(off.hint, '必須告訴使用者該改用什麼');
    assert.ok(off.migration && off.migration.screening,
      '必須提供遷移對照，否則舊呼叫端無從修改');
    // 不可以洩漏一份空清單當成「今天沒標的」
    assert.ok(!Array.isArray(off.rows) || off.rows.length === 0);
    assert.ok(!off.pool, '停用時不該回一份看起來可用的池');
  });

  await ta('E2 決策路徑停用不影響 RRG 等純展示端點（模組仍在）', async () => {
    /*
     * 停用「決策路徑」不等於刪掉版塊功能。
     * RRG、treemap、sector-macro-ai 仍是純展示，且被前端使用；
     * 若有人把整個 sector-flow.js 連同 requirement 一起清掉，
     * 這些端點會 require 失敗 —— 那是另一種形式的回歸。
     */
    const rrg = require('../lib/rrg');
    const smAi = require('../lib/sector-macro-ai');
    assert.ok(typeof rrg.buildRRG === 'function' || typeof rrg.rankSectors === 'function',
      'RRG 模組應仍可載入');
    assert.ok(smAi, 'sector-macro-ai 應仍可載入');
    assert.strictEqual(typeof sectorFlow.DECISION_PATH_ENABLED, 'boolean');
    assert.strictEqual(sectorFlow.DECISION_PATH_ENABLED, false);
  });

  await ta('E3 純函式仍保留（判定知識沒有跟著決策路徑一起被刪）', async () => {
    /*
     * 停用決策路徑的理由是「不該用它來決定誰能進池」，
     * 不是「這些判定知識是錯的」。classifySectors 的象限／降級規則
     * 在未來若要用於展示或重新校準，仍然需要 —— 所以純函式必須留著。
     */
    assert.strictEqual(typeof sectorFlow.classifySectors, 'function');
    assert.strictEqual(typeof sectorFlow.pickFavored, 'function');
    assert.strictEqual(typeof sectorFlow.normTopN, 'function');
  });

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
    process.exit(1);
  }
})();
