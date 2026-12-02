#!/usr/bin/env node
'use strict';

/**
 * 見底品質 — screener 接入測試（全離線）
 * ========================================
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * trough-quality.js 自己的單元測試（tests/trough-quality-unit.cjs）
 * 證明「評分算得對」。但它證明不了**評分有沒有被搬到名單上**。
 *
 * 這個專案已經踩過同一個坑三次：
 *   · targetSource 算好了、傳到 API 了，但 flatten() 沒搬 → 前端永遠 undefined
 *   · vcp 算好了，但同一層沒搬 → badge 從來沒顯示過
 *   · signal-bundle 算對了，但輸出沒有 peaks/troughs 鍵 → 委員會盲飛
 *
 * 三次都是「零件對、接線斷」，而且全部靜音：不拋錯、不回 null、
 * 畫面照樣正常，只是那個功能從來沒生效。
 *
 * 所以這一支測的是接線：
 *   ① requireTroughQuality=1 時，不合格的列必須真的被排除
 *   ② 合格的列必須帶齊 trough* 欄位（不是只帶分數）
 *   ③ 排序 troughScore 必須拿到值（否則全 null 會靜默退回原順序）
 *   ④ 參數解析不得拋 TDZ（boolOf 宣告在後面 —— 這真的炸過一次）
 *
 * 為什麼用假 analyzer 而不是真資料：
 *   真資料會隨行情變動，「今天 18 檔」明天可能是 5 檔，測試就會
 *   紅紅綠綠。而這裡要驗的是接線，不是演算法對不對。
 *   演算法由 trough-quality-unit.cjs 用合成資料固定住。
 */

const path = require('path');
const ROOT = path.join(__dirname, '..');

const screener = require(path.join(ROOT, 'lib', 'screener'));
const troughCore = require(path.join(ROOT, 'lib', 'trough-core'));
const troughQuality = require(path.join(ROOT, 'lib', 'trough-quality'));

let pass = 0;
let fail = 0;
const failures = [];

async function t(name, fn) {
  try { await fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; failures.push({ name, msg: e.message }); console.log(`  ✗ ${name}\n      ${e.message}`); }
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg}（期望 ${b}，實得 ${a}）`); }

/* ============================================================
   造一段「一定會通過見底品質」的日線
   ============================================================ */

/**
 * 合成日線：三段式「多頭通道裡的假跌破」。
 *
 * ══════════════════════════════════════════════════════════
 * 為什麼不能用「先跌 40% 再漲」的兩段式樣本
 * ══════════════════════════════════════════════════════════
 *
 * 第一版就是兩段式（前 40% 跌、後 60% 漲）。結果：
 *   · 底部固定在 150 根前 → 全部「見底已 150 根（>20）」被擋
 *   · 把下跌段拉長到 240 根讓底部變新鮮 → MA150 斜率翻負
 *     → 全部「趨勢階梯未過」
 *
 * 兩者其實是**同一個結構性限制**：
 *   底部要新鮮（≤20 根）→ 上升段就短 → MA150 的 20 根斜率觀察窗
 *   幾乎全落在下跌段裡 → 斜率必然是負的。
 *
 * 所以「新鮮見底 + MA150 向上」在合成資料裡必須靠三段式才成立：
 *
 *   ① 200 根 長期緩漲  ── MA150 在這個基礎上就是向上的
 *   ②  25 根 急速回檔  ── 造出「近期低點」→ 見底信號
 *   ③  25 根 反彈      ── 價格回到 MA50 之上、已站穩幾根
 *
 * 這不是為了讓測試好過而硬湊的形狀——它正是 trough-quality
 * 註解裡寫的「多頭通道裡的假跌破，最經典的高風報比進場點」。
 * 真實的 FTV / MTD / TRV 都是這個形狀（見實跑名單）。
 *
 * @param {object} o
 * @param {number} o.n          總根數（預設 250）
 * @param {number} o.upTrend    ① 段的每日漲幅（預設 0.0015）
 * @param {number} o.dipLen     ② 段根數（預設 20）
 * @param {number} o.dipRate    ② 段的每日跌幅（預設 0.006）
 * @param {number} o.rebLen     ③ 段根數（預設 12）
 * @param {number} o.rebRate    ③ 段的每日漲幅（預設 0.006）
 * @param {number} o.amp        常態振幅（預設 0.03）→ 決定收斂比的**分母**
 * @param {number} o.ampRecent  末 10 根振幅（預設 0.005）→ 決定收斂比的**分子**
 * @param {number} o.start      起始價
 *
 * ── 這組預設值是掃出來的，不是猜的 ────────────────────────
 * 掃過 rebLen ∈ [8,12,16,20] × rebRate ∈ [0.003,0.006,0.010]
 * × ampRecent ∈ [0.003,0.010] 之後，只有少數組合能同時滿足：
 *   ① 見底在 20 根內（新鮮）      ② 趨勢階梯過
 *   ③ 收斂比 < 0.6                ④ 距底落在有利區間
 * 預設那組給出 80 分左右（ratio 0.33、距 12 根、高於底 10.6%），
 * 是實跑 500 檔母體中「前 10 名」的典型形狀。
 */
function makeBars(o) {
  const opt = o || {};
  const n = opt.n || 250;
  const upTrend = opt.upTrend != null ? opt.upTrend : 0.0015;
  const dipLen = opt.dipLen != null ? opt.dipLen : 20;
  const dipRate = opt.dipRate != null ? opt.dipRate : 0.006;
  const rebLen = opt.rebLen != null ? opt.rebLen : 12;
  const rebRate = opt.rebRate != null ? opt.rebRate : 0.006;
  const amp = opt.amp != null ? opt.amp : 0.03;
  const ampRecent = opt.ampRecent != null ? opt.ampRecent : 0.003;
  const start = opt.start != null ? opt.start : 100;
  const vol = opt.vol != null ? opt.vol : 1e6;

  const upLen = Math.max(10, n - dipLen - rebLen);
  const out = [];
  let px = start;
  let t = Date.UTC(2025, 0, 2);

  for (let i = 0; i < n; i++) {
    let a;
    if (i < upLen) {
      /* ① 長期緩漲 */
      px *= (1 + upTrend);
      a = amp;
    } else if (i < upLen + dipLen) {
      /* ② 急速回檔 */
      px *= (1 - dipRate);
      a = amp * 1.2;
    } else {
      /* ③ 反彈：最後 10 根收斂振幅 */
      px *= (1 + rebRate);
      a = (n - i <= 10) ? ampRecent : amp;
    }
    const o1 = px * (1 - a * 0.3);
    const c1 = px;
    const hi = Math.max(o1, c1) * (1 + a * 0.5);
    const lo = Math.min(o1, c1) * (1 - a * 0.5);
    /* 成交量：回檔段放大（恐慌賣壓），反彈段縮量（賣壓枯竭） */
    let v = vol;
    if (i >= upLen && i < upLen + dipLen) v = vol * 1.6;
    else if (i >= upLen + dipLen) v = vol * 0.85;
    out.push({
      t,
      o: +o1.toFixed(3),
      h: +hi.toFixed(3),
      l: +lo.toFixed(3),
      c: +c1.toFixed(3),
      v,
    });
    t += 86400000;
  }
  return out;
}

/**
 * 假 analyzer：每個代碼回一份「能通過見底品質」的分析結果。
 *
 * 關鍵是 analysis.series.daily —— screener 的見底計算是從這裡搭便車的。
 * 若樁沒給 series，整批都會變成「日線不足 60 根」，測試就測不到接線。
 */
function fakeAnalyzer(bySymbol) {
  return {
    calls: [],
    async analyze(sym) {
      this.calls.push(sym);
      const daily = bySymbol[sym] || makeBars({});
      const last = daily[daily.length - 1];
      return {
        meta: { symbol: sym, name: sym, market: 'us', currency: 'USD', price: last.c },
        score: 70,
        verdict: 'watch-buy',
        snapshot: {
          price: last.c,
          atr: last.c * 0.02,
          atrPct: 2,
          changePct: 0.5,
          volume: { vol20: 2e7, vol5: 2e7, ratio: 1, rvol: 1.2 },
          adrPct: 2.5,
          distMa20Atr: 0.2,
          ret63: 0.05,
          stage2: {
            aboveMa50: true, aboveMa150: true, aboveMa200: true,
            ma150AboveMa200: true, ma50AboveLong: true, ma200Rising: true,
            ma50: last.c * 0.97, ma150: last.c * 0.94, ma200: last.c * 0.92,
            pctFrom52wHigh: 8, pctAbove52wLow: 30,
          },
          vcp: { tightening: 1, pairs: 3, contractingPairs: 2, firstDepth: 10, lastDepth: 4, fallback: false, depths: [10, 6, 4], rangePct: 5 },
          convergence: { now: 8, prev: 14, delta: 6 },
        },
        buyZone: { lower: last.c * 0.95, upper: last.c * 0.98, stopLoss: last.c * 0.9, target: last.c * 1.12 },
        backtest: { horizons: { 20: { winRate: 0.6 } }, samples: 50 },
        dataQuality: { bars: daily.length, gaps60: 0, lastBarOpen: false },
        priceData: { adj: 'none', covered: 0, bars: daily.length, adjusted: false },
        series: { daily },
      };
    },
  };
}

/* ============================================================
   A. 參數解析（含 TDZ 迴歸）
   ============================================================ */

(async () => {
  console.log('\nA. 參數解析');

  await t('A1 requireTroughQuality 接受四種呼叫形式（HTTP／前端／腳本／內部）', () => {
    /*
     * 這一條不是形式主義。它真的炸過：
     *
     *   boolOf 是 normalizeOptions 內第 255 行才定義的 const 箭頭函式，
     *   而第一版的 requireTroughQuality 解析寫在第 219 行。
     *   const 有 TDZ —— 在宣告前存取不是拿到 undefined，而是拋
     *   ReferenceError: Cannot access 'boolOf' before initialization。
     *
     * 後果：整個 /api/screen 500，而且 `node --check` 完全驗不出來
     * （它只看語法，不看執行時序）。只有真的呼叫一次才會發現。
     *
     * 所以這裡四種形式全部跑一次 —— 任何一種掉進 TDZ 都會立刻紅。
     */
    const cases = [
      [1, true, '腳本常寫的數字 1'],
      ['1', true, 'HTTP query 字串 "1"'],
      [true, true, '前端 JS 的真布林'],
      ['true', true, 'HTTP query 字串 "true"'],
      [0, false, '數字 0'],
      ['0', false, '字串 "0"'],
      [false, false, '真布林 false'],
    ];
    for (const [input, want, desc] of cases) {
      const r = screener.normalizeOptions({ requireTroughQuality: input });
      ok(r.ok, `${desc}：normalizeOptions 失敗 —— ${r.message}`);
      eq(r.opts.requireTroughQuality, want, `${desc} 解析錯誤`);
    }
  });

  await t('A2 無法辨識的值必須退回預設 false，不是悄悄變成 true', () => {
    /*
     * boolOf 對無法辨識的字串回 null（保留預設）。
     * 這裡驗證「筆誤不會意外開啟或關閉策略層開關」。
     */
    const r = screener.normalizeOptions({ requireTroughQuality: 'maybe' });
    ok(r.ok, '不該因為無法辨識的布林值而報錯');
    eq(r.opts.requireTroughQuality, false, '筆誤應保留預設 false');
  });

  await t('A3 minTroughScore 的合法值域是 0–100', () => {
    eq(screener.normalizeOptions({ minTroughScore: 0 }).opts.minTroughScore, 0, '0 應合法');
    eq(screener.normalizeOptions({ minTroughScore: 88 }).opts.minTroughScore, 88, '88 應合法');
    eq(screener.normalizeOptions({ minTroughScore: 100 }).opts.minTroughScore, 100, '100 應合法');
    const bad = screener.normalizeOptions({ minTroughScore: 101 });
    eq(bad.ok, false, '101 應被擋下');
  });

  await t('A4 見底三欄必須可排序，且都有中文標籤', () => {
    /*
     * SORTABLE 加了鍵但 SORTABLE_LABEL 沒加，前端下拉選單就會出現
     * 一格空白 —— 使用者點得到、也排得動，只是不知道那是什麼。
     * 這個缺陷在 API 層完全看不出來（排序結果是對的），只在畫面上。
     */
    for (const k of ['troughScore', 'troughBarsSince', 'troughAbovePct']) {
      ok(screener.SORTABLE.has(k), `${k} 不在 SORTABLE 中，無法排序`);
      const label = screener.SORTABLE_LABEL[k];
      ok(label && String(label).trim().length > 0,
        `${k} 缺少中文標籤 —— 前端選單會顯示 undefined`);
      ok(label !== k, `${k} 的標籤與鍵名相同，等於沒有標籤`);
    }
    /* 排序鍵必須被 normalizeOptions 接受 */
    for (const k of ['troughScore', 'troughBarsSince', 'troughAbovePct']) {
      const r = screener.normalizeOptions({ sortBy: k });
      ok(r.ok, `sortBy=${k} 被拒絕：${r.message}`);
      eq(r.opts.sortBy, k, `sortBy=${k} 未被保留`);
    }
  });

  /* ============================================================
     B. 接線：算出來的東西有沒有搬到 row 上
     ============================================================ */

  console.log('\nB. 接線（算好 ≠ 搬到名單上）');

  await t('B1 開啟 requireTroughQuality 後，合格列必須帶齊 trough* 欄位', async () => {
    const analyzer = fakeAnalyzer({});
    const res = await screener.screen(
      { analyzer, symbols: ['AAA', 'BBB'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requireTroughQuality: 1, sortBy: 'troughScore', sortDir: 'desc',
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '篩選失敗：' + JSON.stringify(res.error));
    ok(res.rows.length > 0,
      '合成的「教科書級見底」竟然一檔都沒通過 —— 檢查 makeBars 是否真的造出三條件');

    for (const r of res.rows) {
      ok(r.troughQualified === true, `${r.symbol} 通過了卻沒標 troughQualified`);
      ok(typeof r.troughScore === 'number', `${r.symbol} 缺 troughScore`);
      ok(r.troughStage, `${r.symbol} 缺 troughStage（前端要顯示「STRUCT」）`);
      ok(typeof r.troughBarsSince === 'number', `${r.symbol} 缺 troughBarsSince（前端要顯示「距 3 根」）`);
      ok(typeof r.troughAbovePct === 'number', `${r.symbol} 缺 troughAbovePct（前端要顯示「高於底 +11.1%」）`);
      ok(r.troughContraction && typeof r.troughContraction.shrinkPct === 'number',
        `${r.symbol} 缺 troughContraction.shrinkPct（前端要顯示「振幅 18.6% → 3.7%」）`);
      ok(typeof r.troughStopLoss === 'number', `${r.symbol} 缺 troughStopLoss（停損試算）`);
      ok(typeof r.troughStopLossPct === 'number', `${r.symbol} 缺 troughStopLossPct`);
      ok(Array.isArray(r.troughBadges), `${r.symbol} 缺 troughBadges（必須是陣列，可為空）`);
      ok(r.troughBreakdown && typeof r.troughBreakdown.stage === 'number',
        `${r.symbol} 缺 troughBreakdown（使用者要能追問「為什麼是這個分數」）`);
    }
  });

  await t('B2 不合格的列必須被排除，且排除原因要寫清楚', async () => {
    /*
     * 造一檔「有見底信號，但趨勢階梯不過」的股票。
     *
     * ⚠ 這裡有個造樣本的坑：三段式的參數是 upTrend，不是 trend。
     *   寫成 `{ trend: -0.002 }` 會被**靜默忽略**（物件多餘的鍵不報錯），
     *   於是造出來的還是預設的正常樣本，測試反而紅在錯的地方。
     *   要讓趨勢向下，必須把 ① 段的 upTrend 直接改成負值。
     */
    const bad = makeBars({ upTrend: -0.004 });
    const analyzer = fakeAnalyzer({ BAD: bad });
    const res = await screener.screen(
      { analyzer, symbols: ['BAD'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requireTroughQuality: 1,
      },
      { budgetMs: 60000, concurrency: 1 }
    );
    ok(res.ok, '篩選失敗');
    eq(res.rows.length, 0, '趨勢向下的股票竟通過了見底品質');

    /* 排除原因必須存在，而且指向見底那一層 */
    const ex = (res.stats && res.stats.excludedSample) || [];
    const hit = ex.find((e) => e.symbol === 'BAD');
    ok(hit, '被排除的股票沒有出現在 excludedSample 裡，使用者無從得知原因');
    const codes = hit.codes || [];
    ok(codes.includes('trough') || codes.includes('troughScore'),
      `排除原因代碼應指向見底層，實得 ${JSON.stringify(codes)}`);
    const msgs = (hit.reasons || []).join(' ');
    ok(/見底|趨勢|收斂|日線/.test(msgs),
      `排除訊息應說明見底層的原因，實得「${msgs}」`);
  });

  await t('B3 未開啟開關時，見底欄位仍應被算出（供排序與顯示）', async () => {
    /*
     * 這是一個容易做錯的設計決定，所以用測試釘住：
     * 見底計算**不論開關與否都要算**。
     *
     * 理由：troughScore 可以當排序鍵。若只在開啟篩選時才算，
     * 「不開篩選但按見底分數排序」的請求會拿到一堆 null，
     * 而 sortRows 會把 null 全排到最後 —— 看起來像「沒有任何一檔有見底」。
     */
    const analyzer = fakeAnalyzer({});
    const res = await screener.screen(
      { analyzer, symbols: ['AAA'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        /* 刻意不開 requireTroughQuality */
        sortBy: 'troughScore', sortDir: 'desc',
      },
      { budgetMs: 60000, concurrency: 1 }
    );
    ok(res.ok, '篩選失敗');
    ok(res.rows.length > 0, '沒有任何列，測不到');
    const r = res.rows[0];
    ok(typeof r.troughScore === 'number',
      '未開啟開關時 troughScore 是 null —— 按見底分數排序會靜默失效');
  });

  await t('B4 minTroughScore 必須真的切一刀', async () => {
    /*
     * 造兩檔：一檔收斂好（分數高），一檔只是剛好及格（分數低）。
     * 門檻設在兩者之間，只能留一檔。
     *
     * 用 ampRecent 控制分數：它是收斂比的分子，越小 → ratio 越小 → 分越高。
     * 其餘參數固定，確保「唯一變因是收斂品質」。
     */
    const map = {
      GREAT: makeBars({ ampRecent: 0.003 }),   // ratio 0.33 → 高分
      OK2: makeBars({ ampRecent: 0.010 }),     // ratio 0.39 → 低分
    };
    const analyzer = fakeAnalyzer(map);

    /* 先不設門檻，拿到兩檔的實際分數 */
    const base = await screener.screen(
      { analyzer, symbols: ['GREAT', 'OK2'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requireTroughQuality: 1, sortBy: 'troughScore', sortDir: 'desc',
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(base.ok, '篩選失敗：' + JSON.stringify(base.error));
    eq(base.rows.length, 2,
      `前提：兩檔都該通過（實得 ${base.rows.length} 檔）—— 檢查 makeBars 的預設值是否仍能通過三條件`);

    const hi = base.rows[0].troughScore;
    const lo = base.rows[1].troughScore;
    ok(hi > lo,
      `前提：收斂好的分數應較高（${hi} vs ${lo}）—— ampRecent 對 ratio 的影響消失了`);

    /* 門檻設在兩者之間 → 只剩一檔 */
    const cut = await screener.screen(
      { analyzer, symbols: ['GREAT', 'OK2'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requireTroughQuality: 1, minTroughScore: lo + 0.1,
        sortBy: 'troughScore', sortDir: 'desc',
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(cut.ok, '篩選失敗');
    eq(cut.rows.length, 1, `門檻 ${lo + 0.1} 應只留下 1 檔（分數 ${hi} / ${lo}）`);
    eq(cut.rows[0].troughScore, hi, '留下的應是高分那檔');
  });

  await t('B5 排序 troughScore 必須真的按分數降冪', async () => {
    /*
     * 四檔不同收斂度 → 不同分數。
     *
     * 注意：不能用「同一個 makeBars 換 ampRecent」硬拉四檔，
     * 因為分數差距小時排序測試會變成「測 sortRows 有沒有寫錯」，
     * 而不是「troughScore 有沒有被正確搬運」。
     * 這裡刻意讓 ampRecent 拉開足夠差距，確保四檔分數互不相同。
     */
    const map = {
      S1: makeBars({ ampRecent: 0.003 }),   // ratio 0.33
      S2: makeBars({ ampRecent: 0.006 }),   // ratio 0.36
      S3: makeBars({ ampRecent: 0.009 }),   // ratio 0.38
      S4: makeBars({ ampRecent: 0.012 }),   // ratio 0.41
    };
    const a2 = fakeAnalyzer(map);
    const res = await screener.screen(
      { analyzer: a2, symbols: ['S1', 'S2', 'S3', 'S4'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requireTroughQuality: 1, sortBy: 'troughScore', sortDir: 'desc',
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '篩選失敗');
    ok(res.rows.length >= 3,
      `只通過 ${res.rows.length} 檔，測不到排序（至少要 3 檔才有意義）`);
    for (let i = 1; i < res.rows.length; i++) {
      ok(res.rows[i - 1].troughScore >= res.rows[i].troughScore,
        `排序錯誤：第 ${i} 列 ${res.rows[i].troughScore} 大於前一列 ${res.rows[i - 1].troughScore}`);
    }
    /* 而且必須真的不是全部同分（否則排序測試會假通過） */
    const uniq = new Set(res.rows.map((r) => r.troughScore));
    ok(uniq.size > 1,
      `四檔分數全為 ${[...uniq][0]}，排序測試等於沒測 —— 請拉開 ampRecent 的差距`);
  });

  await t('B6 日線不足 60 根時必須標「日線不足」，不是「無見底信號」', async () => {
    /*
     * 兩種失敗的歸因完全不同：
     *   · 資料不足 → 上游問題，換一檔或等資料補齊
     *   · 無見底信號 → 策略判定，這檔就是不該進場
     * 混在一起會讓使用者去查錯的地方。
     */
    const analyzer = fakeAnalyzer({ SHORT: makeBars({ n: 40 }) });
    const res = await screener.screen(
      { analyzer, symbols: ['SHORT'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requireTroughQuality: 1,
      },
      { budgetMs: 60000, concurrency: 1 }
    );
    ok(res.ok, '篩選失敗');
    eq(res.rows.length, 0, '只有 40 根的股票竟通過見底品質');
    const ex = (res.stats && res.stats.excludedSample) || [];
    const hit = ex.find((e) => e.symbol === 'SHORT');
    ok(hit, '被排除的股票沒有出現在 excludedSample');
    const msgs = (hit.reasons || []).join(' ');
    ok(/不足|60/.test(msgs),
      `原因應說明日線不足，實得「${msgs}」—— 若寫「無見底信號」會讓使用者查錯方向`);
  });

  await t('B7 見底計算失敗不得毀掉整輪篩選', async () => {
    /*
     * 見底只是附加維度。若某檔的 series 是壞的（null / 空物件），
     * 該檔應該「沒有見底評分」而繼續走完流程，而不是讓整輪篩選爆掉。
     *
     * 這是 fail-open 的刻意選擇，與 Gate 的 fail-closed 相反：
     * Gate 決定「能不能買」，錯了要保守；見底只是「哪個更好」，
     * 錯了不該讓其他 499 檔一起失敗。
     */
    const analyzer = {
      calls: [],
      async analyze(sym) {
        this.calls.push(sym);
        const base = await fakeAnalyzer({}).analyze(sym);
        if (sym === 'BROKEN') {
          /* 壞掉的 series：不是陣列 */
          base.series = { daily: 'not-an-array' };
        }
        return base;
      },
    };
    const res = await screener.screen(
      { analyzer, symbols: ['BROKEN', 'GOOD'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        /* 不開見底篩選：要驗的是「壞資料不會讓整輪失敗」 */
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '壞掉的 series 讓整輪篩選失敗了 —— 見底應該是 fail-open');
    ok(res.rows.length >= 1, '正常的那檔應該還在名單裡');
    const good = res.rows.find((r) => r.symbol === 'GOOD');
    ok(good, 'GOOD 不見了');
    ok(typeof good.troughScore === 'number' || good.troughScore == null,
      'GOOD 的 troughScore 型別異常');
  });

  /* ============================================================
     C. 與 trough-core 的一致性
     ============================================================ */

  console.log('\nC. 與 trough-core 的一致性');

  await t('C1 screener 算出的見底根數必須與 trough-core 一致', async () => {
    /*
     * screener 內部呼叫 trough-core.computeTroughs，取最後一個 trough。
     * 這裡獨立算一次，比對 troughBarsSince 是否相同。
     *
     * 為什麼要驗：兩邊都用「24 幾天前的那個 trough」聽起來很自然，
     * 但很容易一邊用 idx（確認日）、一邊用 troughIdx（真底日），
     * 差幾根就讓「距 3 根」變成「距 8 根」。
     */
    const bars = makeBars({});
    const analyzer = fakeAnalyzer({ ONE: bars });
    const res = await screener.screen(
      { analyzer, symbols: ['ONE'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requireTroughQuality: 1,
      },
      { budgetMs: 60000, concurrency: 1 }
    );
    ok(res.ok, '篩選失敗');
    ok(res.rows.length === 1, `前提：合成資料應通過（實得 ${res.rows.length} 檔）`);
    const row = res.rows[0];

    /* 獨立算一次 */
    const tr = troughCore.computeTroughs(bars, {});
    ok(tr.ok && tr.troughs && tr.troughs.length > 0, '獨立計算竟然沒有見底');
    const lt = tr.troughs[tr.troughs.length - 1];
    const want = bars.length - 1 - lt.idx;
    eq(row.troughBarsSince, want,
      `troughBarsSince 應為 ${want}（用 idx 算），實得 ${row.troughBarsSince}`);
    eq(row.troughStage, lt.stage, 'troughStage 與 trough-core 不一致');
  });

  /* ============================================================ */

  console.log('\n' + '='.repeat(56));
  console.log(`通過 ${pass} / 失敗 ${fail}`);
  if (fail) {
    console.log('\n失敗明細：');
    for (const f of failures) console.log(`  · ${f.name}\n      ${f.msg}`);
    process.exit(1);
  } else {
    console.log('全部通過');
  }
  console.log('='.repeat(56));
})();
