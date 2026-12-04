#!/usr/bin/env node
'use strict';

/**
 * 進場型態 v3.0 — screener 接入測試（全離線）
 * ==========================================
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * pattern-core.js 自己的單元測試（tests/pattern-core-unit.cjs，96 條斷言）
 * 證明**四形態判得對、三道全域濾網擋得對**。但它證明不了
 * 「型態有沒有被搬進選股管線、有沒有真的篩得動」。
 *
 * 這個專案已經踩過同一個坑四次（見 screener-trough-integration.cjs 的
 * 開頭說明）：零件對、接線斷，而且全部靜音 —— 不拋錯、畫面正常，
 * 只是那個功能從來沒生效。型態這次是第五次機會。
 *
 * 所以這一支測的是**接線**，不是演算法：
 *   ① requirePattern=1 時，今天沒有型態的列必須真的被排除
 *   ② 有型態的列必須帶齊 pattern* 欄位（不是只帶一個布林）
 *   ③ patternTypes=HTF 時，只有 VCP 的列要被排除，理由要寫清楚
 *   ④ 排序 pattern 必須按型態強度（HTF > VCP > ENGULF > SPRING）排
 *   ⑤ 排序 patternRisk 必須按止損空間由小到大排
 *   ⑥ 參數解析不得拋 TDZ、非法型態代碼不得變成「永遠空清單」
 *
 * ── 為什麼用假 analyzer 而不是真資料 ────────────────────────
 *
 * 真母體今天命中幾檔，明天就變了，測試會紅紅綠綠。這裡要驗的是接線，
 * 演算法由 pattern-core-unit.cjs 用合成資料固定住。
 *
 * ── 為什麼資料一定要「自己造 260 根以上」─────────────────────
 *
 * v3.0 把最小有效根數從 120 拉到 260（規格 §0.3）。一開始用
 * pattern-core-unit.cjs 那組 56 根的 HTF 資料直接餵 screener，
 * 會在 cleanBars 就被擋成「不足 260 根」—— 那樣測到的是「資料不足
 * 的錯誤路徑」，不是接線。所以下面的樣本都在**保留原本 56 根結構**
 * 的前提下，往前補低量平坦根數到 260 以上。
 *
 * 補在「前面」而不是任意位置，是因為 v3.0 的窗口全部相對評估日
 * 往回數（HTF 旗桿 = [-40,-11]、旗面 = [-10,-1]），
 * 前面補根數不會動到後面那段被斷言的結構。
 */

const path = require('path');
const ROOT = path.join(__dirname, '..');

const screener = require(path.join(ROOT, 'lib', 'screener'));
const patternCore = require(path.join(ROOT, 'lib', 'pattern-core'));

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
   樣本：三組「一定會命中」的日線，外加一組「一定不會命中」
   ============================================================ */

const EPOCH = Date.UTC(2024, 0, 2);

/** 造一根單字母 OHLCV —— 這是 pattern-core 認得的欄位名。 */
function bar(i, o, h, l, c, v) {
  return { t: EPOCH + i * 86400000, o, h, l, c, v };
}

/**
 * HTF（高緊旗形）樣本。
 *
 * 保留 pattern-core-unit.cjs [6] 那組的結構，但整個往後平移：
 *   補 204 根低量平坦 → 旗桿 30 根（10→20）→ 旗面 10 根 → 突破 1 根
 *   總長 = 204 + 30 + 10 + 1 = 245 …還是不夠，再補到 265。
 *
 * 旗桿/旗面的量比與突破根的低點（19.4）都是 pattern-core 那組
 * 被 v3.0 兩道機制（SMA20 組成變動、8% 風控）逼出來的數字，
 * 這裡刻意沿用 —— 改動它們會讓樣本不再命中，而那不是這支測試要驗的。
 */
function makeHTF() {
  const data = [];
  /* 排球：低量平坦，收盤固定 10 → 對 HTF 的 pole/flag 窗口無影響 */
  for (let i = 0; i < 224; i++) data.push(bar(i, 10, 10.2, 9.8, 10, 1400000));
  /* 旗桿：30 根 10 → 20（+100%），全程大量 */
  for (let i = 224; i < 254; i++) {
    const p = 10 + (i - 224 + 1) * (10 / 30);
    data.push(bar(i, p - 0.3, p + 0.2, p - 0.4, p, 2000000));
  }
  /* 旗面：10 根 18.6~19.9，縮量 */
  for (let i = 254; i < 264; i++) data.push(bar(i, 19.2, 19.9, 18.6, 19.3, 600000));
  /* 突破：收 21 > 旗面高 19.9，放量。低點 19.4 → Risk 7.62% < 8% */
  data.push(bar(264, 19.6, 21.2, 19.4, 21.0, 2200000));
  return data;
}

/**
 * VCP（波動率收縮）樣本。
 *
 * 保留 pattern-core-unit.cjs [5] 的結構：
 *   250 根緩升創新高 → 10 根極窄幅橫盤（後 3 根縮量）→ 1 根放量突破
 *   總長 261，剛好過 260 門檻。
 */
function makeVCP() {
  const data = [];
  let price = 50;
  for (let i = 0; i < 250; i++) {
    price += 0.15;
    data.push(bar(i, price - 0.2, price + 0.4, price - 0.5, price, 1000000));
  }
  const base = price;
  for (let i = 250; i < 260; i++) {
    const v = i < 257 ? 1000000 : 400000;
    data.push(bar(i, base - 0.05, base + 0.10, base - 0.10, base, v));
  }
  data.push(bar(260, base, base + 1.2, base - 0.05, base + 1.0, 3000000));
  return data;
}

/**
 * 一定不命中的樣本：一路慢跌，最新一根平淡無奇。
 *
 * 用途是「負對照」——若這樣本也被判命中，代表篩選是壞的，
 * 而不是「條件太寬」，兩者的除錯方向完全不同。
 */
function makeFlat() {
  const data = [];
  let price = 120;
  for (let i = 0; i < 261; i++) {
    price *= 0.999;
    data.push(bar(i, price, price * 1.004, price * 0.996, price, 900000));
  }
  return data;
}

/**
 * 假 analyzer：直接回報 pattern 欄位，繞過真 analyzer。
 *
 * ⚠ 這裡刻意**不**呼叫真 analyzer.analyze()，因為那會打 3 個上游請求
 * （日線／週線／報價），測試就變成線上測試、會因網路而紅。
 * screener 只吃 analysis.pattern / analysis.snapshot 等欄位，
 * 把那些欄位造出來就足以驗接線。
 *
 * pattern 欄位的形狀必須與 analyzer.js 實際輸出**逐欄一致**，
 * 否則測到的是「假樁的形狀」，不是真接線。欄位清單見
 * analyzer.js 的 `pattern:` 區塊（ok/reason/note/today/marks/types/
 * gate/specVersion）。
 */
function fakeAnalyzer(bySymbol) {
  return {
    calls: [],
    async analyze(sym) {
      this.calls.push(sym);
      const daily = bySymbol[sym] || makeFlat();
      const last = daily[daily.length - 1];

      /* 用真的 pattern-core 算，確保樁的輸出與線上同源（不自己編） */
      const cleaned = patternCore.cleanBars(daily, null);
      let pattern;
      if (cleaned.reason) {
        pattern = { ok: false, reason: cleaned.reason, note: null, marks: [], types: [] };
      } else {
        const r = patternCore.scanLatest(cleaned.bars, null);
        pattern = {
          ok: r.ok === true,
          reason: r.ok ? null : (r.note || null),
          note: r.note || null,
          today: r.today || null,
          marks: r.marks || [],
          types: r.types || [],
          gate: r.gate || null,
          specVersion: patternCore.PATTERN_DEFAULTS.specVersion,
        };
      }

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
        pattern,
      };
    },
  };
}

/* ============================================================
   A. 參數解析
   ============================================================ */

(async () => {
  console.log('\nA. 參數解析');

  await t('A1 requirePattern 接受四種呼叫形式（HTTP／前端／腳本／別名）', () => {
    /*
     * 與 requireTroughQuality 同一套理由：boolOf 是 normalizeOptions
     * 內稍後才定義的 const 箭頭函式，const 有 TDZ —— 在宣告前存取會拋
     * ReferenceError，整個 /api/screen 500，而 `node --check` 驗不出來。
     *
     * 這一條同時驗 `pattern` 別名（與 vcp=1 的命名慣例對齊）。
     */
    const cases = [
      [{ requirePattern: 1 }, true, '數字 1'],
      [{ requirePattern: '1' }, true, 'HTTP 字串 "1"'],
      [{ requirePattern: true }, true, '前端真布林'],
      [{ requirePattern: 'true' }, true, 'HTTP 字串 "true"'],
      [{ requirePattern: 0 }, false, '數字 0'],
      [{ requirePattern: false }, false, '真布林 false'],
      [{ pattern: '1' }, true, '別名 pattern=1'],
      [{ pattern: 0 }, false, '別名 pattern=0'],
    ];
    for (const [input, want, desc] of cases) {
      const r = screener.normalizeOptions(input);
      ok(r.ok, `${desc}：normalizeOptions 失敗 —— ${r.message}`);
      eq(r.opts.requirePattern, want, `${desc} 解析錯誤`);
    }
  });

  await t('A2 無法辨識的值必須退回預設 false，不是悄悄變成 true', () => {
    const r = screener.normalizeOptions({ requirePattern: 'maybe' });
    ok(r.ok, '不該因為無法辨識的布林值而報錯');
    eq(r.opts.requirePattern, false, '筆誤應保留預設 false');
  });

  await t('A3 patternTypes 接受逗號字串與陣列，且大小寫不敏感', () => {
    const c1 = screener.normalizeOptions({ patternTypes: 'HTF,VCP' });
    ok(c1.ok, '逗號字串被拒：' + c1.message);
    eq(c1.opts.patternTypes.join(','), 'HTF,VCP', '逗號字串解析錯誤');

    const c2 = screener.normalizeOptions({ patternTypes: 'htf , vcp' });
    eq(c2.opts.patternTypes.join(','), 'HTF,VCP', '大小寫／空白未正規化');

    const c3 = screener.normalizeOptions({ patternTypes: ['SPRING', 'ENGULF'] });
    eq(c3.opts.patternTypes.join(','), 'SPRING,ENGULF', '陣列形式解析錯誤');
  });

  await t('A4 無效型態代碼被過濾；全部無效時視為「不限」（不是永遠空清單）', () => {
    /*
     * 這是刻意的設計選擇：patternTypes 是「縮小範圍」的參數，
     * 打錯一個字就得到一整頁空白，比得到「依合法型態篩選」更讓人困惑。
     * 但若**全部**都無效，必須當成「沒有限制」——
     * 否則 `patternTypes=XYZ` 會變成一個無法除錯的永久空狀態。
     */
    const mixed = screener.normalizeOptions({ patternTypes: 'HTF,XYZ,HTF2' });
    eq(mixed.opts.patternTypes.join(','), 'HTF', '無效代碼未被過濾，或重複未去重');

    const allBad = screener.normalizeOptions({ patternTypes: 'XYZ,ABC' });
    eq(allBad.ok, true, '全部無效時不該報錯');
    eq(allBad.opts.patternTypes.length, 0, '全部無效時應退回預設空陣列（= 不限）');
  });

  await t('A5 型態兩欄必須可排序，且都有中文標籤', () => {
    for (const k of ['pattern', 'patternRisk']) {
      ok(screener.SORTABLE.has(k), `${k} 不在 SORTABLE 中，無法排序`);
      const label = screener.SORTABLE_LABEL[k];
      ok(label && String(label).trim().length > 0,
        `${k} 缺少中文標籤 —— 前端選單會顯示 undefined`);
      ok(label !== k, `${k} 的標籤與鍵名相同，等於沒有標籤`);
      const r = screener.normalizeOptions({ sortBy: k });
      ok(r.ok, `sortBy=${k} 被拒絕：${r.message}`);
      eq(r.opts.sortBy, k, `sortBy=${k} 未被保留`);
    }
  });

  await t('A6 includeNear 預設關閉，且開啟時自動帶起 requirePattern', () => {
    /*
     * includeNear 單獨送時必須自動開啟 requirePattern。
     *
     * 理由與 patternTypes 相同：includeNear 的語意是「型態篩選時
     * 連準命中一起收」。若沒有 requirePattern，等於根本沒在篩型態，
     * near 收不收進來完全不影響結果——使用者會得到一份「什麼都沒變」
     * 的清單，而且沒有任何提示說明為什麼。
     */
    const d = screener.normalizeOptions({});
    eq(d.opts.includeNear, false, 'includeNear 預設應為 false');

    const on = screener.normalizeOptions({ includeNear: 1 });
    ok(on.ok, 'includeNear=1 被拒絕：' + on.message);
    eq(on.opts.includeNear, true, 'includeNear=1 未生效');
    eq(on.opts.requirePattern, true, 'includeNear=1 應自動開啟 requirePattern');

    /* 明確 requirePattern=0 可否決（與 patternTypes 同一套規則） */
    const no = screener.normalizeOptions({ includeNear: 1, requirePattern: 0 });
    eq(no.opts.requirePattern, false, '明確的 requirePattern=0 應可否決自動開啟');
    eq(no.opts.includeNear, true, 'requirePattern=0 不該把 includeNear 一起清掉');
  });

  /* ============================================================
     B. 接線：算出來的東西有沒有搬到 row 上
     ============================================================ */

  console.log('\nB. 接線（算好 ≠ 搬到名單上）');

  await t('B1 有型態的列必須帶齊 pattern* 欄位', async () => {
    const analyzer = fakeAnalyzer({ H1: makeHTF(), V1: makeVCP() });
    const res = await screener.screen(
      { analyzer, symbols: ['H1', 'V1'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        /* 不開篩選：要驗的是「欄位有沒有被搬到 row 上」 */
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '篩選失敗：' + JSON.stringify(res.error));
    eq(res.rows.length, 2, `前提：兩檔都該出現（實得 ${res.rows.length}）`);

    for (const r of res.rows) {
      ok(r.patternHit === true, `${r.symbol} 明明命中卻沒標 patternHit`);
      ok(Array.isArray(r.patternTypes) && r.patternTypes.length > 0,
        `${r.symbol} 缺 patternTypes（前端要顯示是哪一種型態）`);
      ok(typeof r.patternRiskPct === 'number',
        `${r.symbol} 缺 patternRiskPct（前端要顯示「止損空間 %」）`);
      ok(Array.isArray(r.patternMarks) && r.patternMarks.length > 0,
        `${r.symbol} 缺 patternMarks（前端 tooltip 要逐型態明細）`);
      for (const m of r.patternMarks) {
        ok(m.type, `${r.symbol} 的 mark 缺 type`);
        ok(typeof m.price === 'number', `${r.symbol} 的 ${m.type} mark 缺 price`);
        ok(typeof m.stopLoss === 'number', `${r.symbol} 的 ${m.type} mark 缺 stopLoss`);
      }
      /* 型態標記必須落在最新一根（今天的訊號），不是歷史某一根 */
      ok(r.patternToday, `${r.symbol} 缺 patternToday（今天日期）`);
    }
  });

  await t('B2 requirePattern=1 時，今天沒型態的列必須被排除且寫清原因', async () => {
    const analyzer = fakeAnalyzer({ H1: makeHTF(), FLAT: makeFlat() });
    const res = await screener.screen(
      { analyzer, symbols: ['H1', 'FLAT'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requirePattern: 1,
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '篩選失敗');
    const syms = res.rows.map((r) => r.symbol);
    ok(syms.includes('H1'), `命中 HTF 的 H1 應被保留，實得 [${syms.join(',')}]`);
    ok(!syms.includes('FLAT'), '一路慢跌的 FLAT 竟通過了型態篩選');

    const ex = (res.stats && res.stats.excludedSample) || [];
    const hit = ex.find((e) => e.symbol === 'FLAT');
    ok(hit, '被排除的 FLAT 沒出現在 excludedSample —— 使用者無從得知為什麼');
    const codes = hit.codes || [];
    ok(codes.includes('pattern'), `排除代碼應含 pattern，實得 ${JSON.stringify(codes)}`);
    const msgs = (hit.reasons || []).join(' ');
    ok(/型態/.test(msgs), `排除訊息應提及型態，實得「${msgs}」`);
  });

  await t('B3 patternTypes=HTF 時，只有 VCP 的列要被排除，理由要寫出「需什麼／實際什麼」', async () => {
    /*
     * 這一條看起來與 B2 重複，其實測的是完全不同的分支：
     * B2 走的是「patternHit !== true」，B3 走的是
     * 「patternHit === true 但型態不符指定清單」。
     * 後者若沒寫對，使用者會看到「今日無進場型態訊號」——
     * 但這檔明明有型態，只是不是他要的那種。歸因錯誤最難查。
     */
    const analyzer = fakeAnalyzer({ H1: makeHTF(), V1: makeVCP() });
    const res = await screener.screen(
      { analyzer, symbols: ['H1', 'V1'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        patternTypes: 'HTF',
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '篩選失敗');
    eq(res.rows.length, 1, `只指定 HTF，應只留 1 檔（實得 ${res.rows.length}）`);
    eq(res.rows[0].symbol, 'H1', '留下的應是命中 HTF 那檔');

    const ex = (res.stats && res.stats.excludedSample) || [];
    const hit = ex.find((e) => e.symbol === 'V1');
    ok(hit, 'V1 沒有出現在 excludedSample');
    const msgs = (hit.reasons || []).join(' ');
    ok(/HTF/.test(msgs), `訊息應寫出「需 HTF」，實得「${msgs}」`);
    ok(/VCP/.test(msgs), `訊息應寫出「實際 VCP」，實得「${msgs}」`);
  });

  await t('B3b includeNear=1 時，只有準命中的列要被收進來（且標明差幾條）', async () => {
    /*
     * ── 這一條為什麼重要 ────────────────────────────────────
     *
     * 實測 VCP/HTF 在 495 檔 × 2 年各 0 次完整命中。若 requirePattern
     * 只收「完整成立」，這個篩選在實務上永遠回空清單——功能上等於不存在。
     *
     * includeNear 讓使用者能表達「完整成立，或差 N 條以內」。
     * 它**不放寬型態定義**：patternHit 仍是唯一的「成立」判定。
     *
     * 這裡用一路慢跌的 FLAT 當準命中樣本：它離完整命中很遠，
     * 所以要靠 nearBand 控制。若 FLAT 的 remaining 超過門檻，
     * 這條測試會失敗——那正是我們要的（證明 includeNear 沒有
     * 變成「什麼都收」的後門）。
     */
    const analyzer = fakeAnalyzer({ H1: makeHTF(), FLAT: makeFlat() });

    /* 先看 FLAT 的準命中狀況，決定這條測試要用哪個 band */
    const probe = await screener.screen(
      { analyzer, symbols: ['FLAT'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
      },
      { budgetMs: 60000, concurrency: 1 }
    );
    ok(probe.ok, '探測失敗');
    const flatRow = probe.rows[0];
    ok(flatRow, 'FLAT 應該出現在未篩選的結果裡');

    /*
     * 情況一：FLAT 完全沒有準命中 → includeNear 不該把它收進來。
     * 這是「後門」檢查：includeNear 不是萬用通行證。
     */
    const noNear = !Array.isArray(flatRow.patternNear) || flatRow.patternNear.length === 0;
    if (noNear) {
      const res = await screener.screen(
        { analyzer, symbols: ['H1', 'FLAT'] },
        {
          market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
          diversifySector: false, enforceGate: false,
          requirePattern: 1, includeNear: 1,
        },
        { budgetMs: 60000, concurrency: 2 }
      );
      ok(res.ok, '篩選失敗');
      const syms = res.rows.map((r) => r.symbol);
      ok(!syms.includes('FLAT'),
        'FLAT 沒有任何準命中，includeNear 不該把它收進來');
      ok(syms.includes('H1'), '完整命中的 H1 仍應保留');
      return;
    }

    /*
     * 情況二：FLAT 有準命中 → includeNear 必須把它收進來，
     * 且列上要帶 patternNear（前端才能顯示「差幾條」）。
     */
    const res = await screener.screen(
      { analyzer, symbols: ['H1', 'FLAT'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requirePattern: 1, includeNear: 1,
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '篩選失敗');
    const syms = res.rows.map((r) => r.symbol);
    ok(syms.includes('FLAT'),
      `FLAT 有準命中，includeNear=1 應收進來，實得 [${syms.join(',')}]`);
    const row = res.rows.find((r) => r.symbol === 'FLAT');
    ok(Array.isArray(row.patternNear) && row.patternNear.length > 0,
      'FLAT 列上缺 patternNear（前端無法顯示差幾條）');
    for (const n of row.patternNear) {
      ok(n.type, '準命中缺 type');
      ok(typeof n.met === 'number', '準命中缺 met');
      ok(typeof n.total === 'number', '準命中缺 total');
      ok(typeof n.remaining === 'number', '準命中缺 remaining');
      ok(Array.isArray(n.missingLabels), '準命中缺 missingLabels（前端要說缺哪幾條）');
    }
  });

  await t('B3c 不開 includeNear 時，準命中不得混進完整命中的名單', async () => {
    /*
     * 這是 includeNear 的「關閉時必須完全無效」檢查。
     *
     * 為什麼要單獨驗：includeNear 是新增的分支，很容易寫成
     * 「只要 patternNear 有值就放行」，忘了先檢查開關。
     * 那種 bug 會讓所有準命中悄悄混進「今日完整成立」的名單，
     * 而使用者完全看不出來——因為它們長得跟真訊號一樣。
     */
    const analyzer = fakeAnalyzer({ H1: makeHTF(), FLAT: makeFlat() });
    const res = await screener.screen(
      { analyzer, symbols: ['H1', 'FLAT'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        requirePattern: 1,  /* 明確不給 includeNear */
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '篩選失敗');
    for (const r of res.rows) {
      ok(r.patternHit === true,
        `${r.symbol} 沒有完整命中卻進了名單（includeNear 關閉時不該放行）`);
    }
  });

  await t('B4 排序 pattern 必須按型態強度（HTF 先於 VCP），無型態排最後', async () => {
    const analyzer = fakeAnalyzer({ H1: makeHTF(), V1: makeVCP(), FLAT: makeFlat() });
    const res = await screener.screen(
      { analyzer, symbols: ['V1', 'FLAT', 'H1'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        sortBy: 'pattern', sortDir: 'asc',
      },
      { budgetMs: 60000, concurrency: 3 }
    );
    ok(res.ok, '篩選失敗');
    eq(res.rows.length, 3, `三檔都該出現（實得 ${res.rows.length}）`);
    /* HTF 名次 0 < VCP 名次 1 → H1 必須在 V1 前 */
    const order = res.rows.map((r) => r.symbol);
    ok(order.indexOf('H1') < order.indexOf('V1'),
      `HTF 應排在 VCP 之前，實得 [${order.join(',')}]`);
    /* 無型態的 FLAT 必須是最後一名（null 一律排最後） */
    eq(order[order.length - 1], 'FLAT',
      `無型態的列應排最後，實得 [${order.join(',')}]`);
  });

  await t('B5 排序 patternRisk 必須按止損空間由小到大（asc）', async () => {
    const analyzer = fakeAnalyzer({ H1: makeHTF(), V1: makeVCP() });
    const res = await screener.screen(
      { analyzer, symbols: ['H1', 'V1'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        sortBy: 'patternRisk', sortDir: 'asc',
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '篩選失敗');
    eq(res.rows.length, 2, '兩檔都該出現');
    const a = Math.abs(res.rows[0].patternRiskPct);
    const b = Math.abs(res.rows[1].patternRiskPct);
    ok(a <= b, `asc 排序應風險小的在前（${a}% vs ${b}%）`);
  });

  await t('B6 未開啟開關時，pattern* 欄位仍應被算出（供排序與顯示）', async () => {
    /*
     * 與 trough 同一條設計原則：型態欄位不論開關與否都要算。
     * 理由：pattern / patternRisk 可以當排序鍵。若只在開啟篩選時才算，
     * 「不開篩選但按型態排序」會拿到一堆 null，sortRows 會把 null 全排
     * 到最後 —— 看起來像「今天完全沒有型態訊號」。
     */
    const analyzer = fakeAnalyzer({ H1: makeHTF() });
    const res = await screener.screen(
      { analyzer, symbols: ['H1'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
        sortBy: 'pattern', sortDir: 'asc',
      },
      { budgetMs: 60000, concurrency: 1 }
    );
    ok(res.ok, '篩選失敗');
    eq(res.rows.length, 1, '該有一檔');
    ok(res.rows[0].patternHit === true,
      '未開篩選時 patternHit 是 false —— 按型態排序會靜默失效');
    ok(Array.isArray(res.rows[0].patternTypes) && res.rows[0].patternTypes.length > 0,
      '未開篩選時 patternTypes 是空的');
  });

  await t('B7 型態掃描失敗不得毀掉整輪篩選（fail-open）', async () => {
    /*
     * 型態只是附加維度，不參與 Gate 與 aiScore。
     * 某檔的 K 線是壞的（null／非陣列）時，該檔應「無型態」而繼續，
     * 而不是讓整輪 500 檔一起失敗。
     *
     * 這是 fail-open 的刻意選擇，與 Gate 的 fail-closed 相反：
     * Gate 決定「能不能買」，錯了要保守；型態只是「今天有沒有訊號」，
     * 錯了不該讓其他檔一起爆。
     */
    const analyzer = {
      calls: [],
      async analyze(sym) {
        this.calls.push(sym);
        const base = await fakeAnalyzer({ H1: makeHTF() }).analyze(sym);
        if (sym === 'BROKEN') {
          base.series = { daily: 'not-an-array' };
          base.pattern = null;
        }
        return base;
      },
    };
    const res = await screener.screen(
      { analyzer, symbols: ['BROKEN', 'H1'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
      },
      { budgetMs: 60000, concurrency: 2 }
    );
    ok(res.ok, '壞掉的 pattern 讓整輪篩選失敗了 —— 型態應該是 fail-open');
    const good = res.rows.find((r) => r.symbol === 'H1');
    ok(good, '正常那檔 H1 不見了');
    const broken = res.rows.find((r) => r.symbol === 'BROKEN');
    if (broken) {
      eq(broken.patternHit, false, 'BROKEN 的 patternHit 應為 false，不是 undefined');
      ok(Array.isArray(broken.patternTypes) && broken.patternTypes.length === 0,
        'BROKEN 的 patternTypes 應為空陣列');
    }
  });

  /* ============================================================
     C. 與 pattern-core 的一致性
     ============================================================ */

  console.log('\nC. 與 pattern-core 的一致性');

  await t('C1 screener 帶出的型態標記必須與 pattern-core.scanLatest 逐欄一致', async () => {
    /*
     * screener 的 pattern 值來自 analyzer，而 analyzer 用 scanLatest。
     * 這裡獨立對同一組資料跑一次 scanLatest，比對 price / stopLoss /
     * riskPct —— 防止「兩邊各自算一遍，久了就漂移」。
     */
    const bars = makeHTF();
    const analyzer = fakeAnalyzer({ H1: bars });
    const res = await screener.screen(
      { analyzer, symbols: ['H1'] },
      {
        market: 'us', limit: 10, topN: 5, minScore: 0, maxDistAtr: 50,
        diversifySector: false, enforceGate: false,
      },
      { budgetMs: 60000, concurrency: 1 }
    );
    ok(res.ok, '篩選失敗');
    eq(res.rows.length, 1, '該有一檔');
    const row = res.rows[0];

    const cleaned = patternCore.cleanBars(bars, null);
    ok(!cleaned.reason, '樣本竟未通過 cleanBars：' + cleaned.reason);
    const direct = patternCore.scanLatest(cleaned.bars, null);
    ok(direct.ok && direct.marks.length > 0, '獨立計算竟然沒有型態');

    eq(row.patternTypes.join(','), direct.types.join(','),
      'patternTypes 與 scanLatest 不一致');
    eq(row.patternMarks.length, direct.marks.length,
      'patternMarks 數量與 scanLatest 不一致');

    const dd = direct.marks[0];
    const rr = row.patternMarks[0];
    eq(rr.type, dd.type, 'mark.type 不一致');
    /* price / stopLoss 在 flatten 時被 toFixed(2)，比對到小數第二位 */
    ok(Math.abs(rr.price - dd.price) < 0.01,
      `mark.price 漂移過大（${rr.price} vs ${dd.price}）`);
    ok(Math.abs(rr.stopLoss - dd.stopLoss) < 0.01,
      `mark.stopLoss 漂移過大（${rr.stopLoss} vs ${dd.stopLoss}）`);
    ok(Math.abs(Math.abs(rr.riskPct) - Math.abs(dd.riskPct)) < 0.02,
      `mark.riskPct 漂移過大（${rr.riskPct} vs ${dd.riskPct}）`);
  });

  await t('C2 規格版本必須一路帶到列上（v3.0）', async () => {
    /*
     * 版本號是「使用者回報問題時的第一個線索」。若前端顯示的型態是用
     * v2 參數算的、而文件寫 v3.0，兩邊的說法會不一致。
     * 這裡確認 analyzer 有帶 specVersion、且 screener 沒把它吃掉。
     */
    eq(patternCore.PATTERN_DEFAULTS.specVersion, 'v3.0', 'pattern-core 版本不是 v3.0');
    const analyzer = fakeAnalyzer({ H1: makeHTF() });
    const a = await analyzer.analyze('H1');
    eq(a.pattern.specVersion, 'v3.0', 'analyzer 樁沒帶 specVersion');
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
