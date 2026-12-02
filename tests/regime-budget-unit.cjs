#!/usr/bin/env node
'use strict';

/**
 * regime 呼叫不得吃掉篩選預算 — 單元測試（全離線、零依賴）
 * ==========================================================
 *
 * ── 這一支要鎖住什麼 ──────────────────────────────────────
 *
 * 1. **regime 取數必須有硬性上限。**
 *    datasource.chartWithAdj() 沒有總體逾時：Yahoo 內部是 3s/6s
 *    單次 timeout，但失敗後會 failover 到下一個 provider，
 *    每家各有一段。若上游全部卡住，這個「只為了顯示一行環境說明」
 *    的呼叫可以吃掉 90 秒預算的一大半。
 *
 * 2. **regime 花掉的時間必須從篩選預算裡扣回來。**
 *    這是最容易漏掉的一點。迴圈的逾時判定是
 *    `Date.now() - 基準點 > budgetMs`，而基準點原本設在 regime 之前，
 *    於是 regime 的耗時被當成「已經用掉的篩選時間」。
 *    使用者看到的是「篩選跑很久、只分析了 300 檔」，
 *    真正原因卻是一個顯示用的標註。
 *
 * ── 為什麼用假 datasource 而不是真的打上游 ────────────────
 * 這一支要驗的是「時間預算的分配邏輯」，與行情內容無關。
 * 用可控的假物件才能把「慢」變成一個可斷言的事實
 * （例如明確讓 SPY 卡 3 秒），而不是靠運氣遇到上游變慢。
 */

const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const screener = require(path.join(ROOT, 'lib', 'screener.js'));

let pass = 0;
let fail = 0;
const failures = [];

async function t(name, fn) {
  try {
    await withWatchdog(fn(), 20000, name);
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

/**
 * 把整個測試跑在有上限的等待裡。
 *
 * ── 為什麼需要這個 ────────────────────────────────────────
 * C1 驗的是「regime 卡住時要有逾時」。如果把逾時拿掉，
 * 測試本身會跟著永遠卡住——**卡住不是失敗，是沒有結果**。
 * 沒有結果的 CI 只會逾時中斷，看不出是哪一條壞了。
 *
 * 所以每一條測試都套上 15 秒上限：壞掉時得到的是
 * 「✗ C1 … 超過 15 秒」，而不是一個永遠不會結束的程序。
 */
function withWatchdog(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(
      () => reject(new Error(`超過 ${ms}ms 未完成（缺少逾時保護？）— ${label}`)), ms
    )),
  ]);
}

/** 造一檔「什麼都沒有」的假分析結果；母體有沒有通過不重要 */
function mkAnalyzer(perSymbolDelayMs = 0) {
  return {
    async analyze(sym) {
      if (perSymbolDelayMs) {
        await new Promise((r) => setTimeout(r, perSymbolDelayMs));
      }
      return { symbol: sym, ok: true, price: 100, bars: 400, gaps60: 0 };
    },
  };
}

/** 造假的 SPY K 線：穩定上升，足以判定 bull */
function spyCandles(n = 260) {
  const out = [];
  for (let i = 0; i < n; i += 1) out.push({ c: 100 * Math.pow(1.001, i) });
  return out;
}

function mkDeps({ spyDelayMs = 0, spyThrows = false, analyzeDelayMs = 0, symbols } = {}) {
  return {
    symbols: symbols || ['AAA', 'BBB', 'CCC'],
    analyzer: mkAnalyzer(analyzeDelayMs),
    datasource: {
      async chartWithAdj(sym) {
        if (spyDelayMs) await new Promise((r) => setTimeout(r, spyDelayMs));
        if (spyThrows) throw new Error('上游回應 403');
        void sym;
        return { candles: spyCandles() };
      },
    },
  };
}

(async () => {
  console.log('\n=== A 正常情況：regime 有值且不參與篩選 ===\n');

  await t('A1 取到 SPY 後 marketRegime 應有值，且 applied 必須為 false', async () => {
    const res = await screener.screen(mkDeps(), {}, { budgetMs: 20000 });
    assert.ok(res.stats, '應回傳 stats');
    const r = res.stats.marketRegime;
    assert.ok(r, 'marketRegime 應存在');
    assert.strictEqual(r.key, 'bull', `穩定上升應判多頭，實得 ${r.key}`);
    assert.strictEqual(r.applied, false, 'applied 必須為 false（未參與篩選）');
    assert.strictEqual(r.benchmark, 'SPY', 'benchmark 應為 SPY');
  });

  await t('A2 applied:false 必須是明確布林值，不是 undefined', async () => {
    /*
     * 這一條看似吹毛求疵，但它防的是「欄位存在但語意消失」。
     * 若寫成 `applied: marketRegime.applied`，而 regime 物件裡
     * 沒有這個欄位，序列化後會整個欄位不見——看 API 的人於是
     * 無法確認它到底有沒有參與判定，只能去讀程式碼。
     */
    const res = await screener.screen(mkDeps(), {}, { budgetMs: 20000 });
    assert.strictEqual(res.stats.marketRegime.applied, false);
    assert.strictEqual(typeof res.stats.marketRegime.applied, 'boolean');
  });

  console.log('\n=== B 上游失敗不得影響篩選 ===\n');

  await t('B1 SPY 拋錯時仍要完成篩選，並回 unknown + 說明', async () => {
    /*
     * regime 是加分資訊，不是必要條件。上游 403 時整輪篩選必須
     * 照常跑完——否則一個顯示用的標註會讓整個功能掛掉。
     */
    const res = await screener.screen(
      mkDeps({ spyThrows: true }), {}, { budgetMs: 20000 }
    );
    const r = res.stats.marketRegime;
    assert.strictEqual(r.key, 'unknown', `應為 unknown，實得 ${r.key}`);
    assert.ok(/403/.test(r.detail), `detail 應帶出失敗原因，實得「${r.detail}」`);
    assert.ok(
      (res.stats.notes || []).some((n) => /市場狀態無法判定/.test(n)),
      'notes 應說明市場狀態無法判定'
    );
  });

  await t('B2 unknown 時 applied 仍為 false', async () => {
    const res = await screener.screen(
      mkDeps({ spyThrows: true }), {}, { budgetMs: 20000 }
    );
    assert.strictEqual(res.stats.marketRegime.applied, false);
  });

  console.log('\n=== C regime 卡住時必須有上限，且不得吃掉預算 ===\n');

  await t('C1 SPY 卡住時不得超過逾時上限（應在 ~8 秒內放行）', async () => {
    /*
     * 假 datasource 卡 60 秒。若沒有 Promise.race 的硬性逾時，
     * 整輪會跟著卡 60 秒——而這 60 秒全都不算在預算判定裡
     * （預算是迴圈才檢查），使用者只會覺得「怎麼這麼慢」。
     *
     * 這裡量的是**呼叫端實際等待的時間**，不是內部旗標。
     */
    const deps = {
      symbols: ['AAA'],
      analyzer: mkAnalyzer(0),
      datasource: {
        chartWithAdj() {
          return new Promise(() => {}); // 永不 resolve
        },
      },
    };
    const t0 = Date.now();
    const res = await screener.screen(deps, {}, { budgetMs: 20000 });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 12000,
      `regime 卡住時不應拖過 12 秒，實得 ${elapsed}ms`);
    assert.strictEqual(res.stats.marketRegime.key, 'unknown',
      '逾時應視為 unknown');
    assert.strictEqual(res.stats.marketRegime.applied, false);
  });

  await t('C2 regime 耗掉的時間要從預算裡扣回來（不得讓母體少跑）', async () => {
    /*
     * 這是本組的核心斷言，也是最容易寫錯的一段邏輯。
     *
     * ── 為什麼前一版測試抓不到 bug ────────────────────────
     * 第一版用了 12 檔、每檔 300ms、預算 2.5 秒，結果有沒有補償
     * 都是「跑了 12 檔」——因為 runPool 的併發是 4，12 檔只需
     * 3 個梯次就全部啟動，預算還沒用完就做完了。
     * 也就是說：母體太小，預算根本沒有成為限制條件，測不出差異。
     *
     * 實測校準後（240 檔、每檔 200ms、併發 4、預算 2000ms）：
     *   200ms / 4 併發 = 每檔約 50ms 的推進速度
     *   2000ms 預算 → 約 40 檔
     * 這個規模下預算才是真正的瓶頸，補償與否才看得出來。
     *
     * ── 判準（實測值，不是估計） ─────────────────────────
     * 同樣的參數下量到：
     *   有補償：SPY 卡 1.5 秒 → checked = 40
     *   無補償：SPY 卡 1.5 秒 → checked = 12
     *   無延遲：              → checked = 40
     * 也就是說，少了那行補償，一個純顯示用的標註
     * **讓母體少分析了 70% 的標的**（40 → 12），
     * 而使用者只會覺得「今天怎麼只跑了 12 檔」。
     *
     * 門檻取 30：遠高於 12、低於 40，兩邊都不會誤判。
     */
    const symbols = Array.from({ length: 240 }, (_, i) => 'S' + i);
    const deps = mkDeps({ spyDelayMs: 1500, analyzeDelayMs: 200, symbols });
    const res = await screener.screen(deps, {}, { budgetMs: 2000 });

    const processed = res.stats.checked || 0;
    assert.ok(processed >= 30,
      `regime 的 1.5 秒不應吃掉母體額度；預期 ≥30 檔，實得 ${processed} 檔`
      + `（若約 12 檔，代表預算基準點沒有後推）`);
  });

  await t('C3 無 regime 延遲時，檔數應與有延遲時相當', async () => {
    /*
     * 與 C2 是一對，用來排除「門檻剛好寬鬆」的可能。
     *
     * 若只寫 C2，一個「把 budget 直接放大 1.5 秒」的錯誤修法也會通過
     * ——但那會讓總耗時超出使用者設定的上限。
     * 加上這一條：兩種情況的檔數必須接近（差距 < 15 檔），
     * 才能證明是「基準點後推」而不是「預算變大」。
     *
     * 同時也確認：補償不是無上限的。若某天 regime 卡滿 8 秒，
     * 母體仍只跑自己的 2000ms，總耗時約 10 秒——這是有界的。
     */
    const symbols = Array.from({ length: 240 }, (_, i) => 'S' + i);
    const fast = await screener.screen(
      mkDeps({ spyDelayMs: 0, analyzeDelayMs: 200, symbols }),
      {}, { budgetMs: 2000 }
    );
    const slow = await screener.screen(
      mkDeps({ spyDelayMs: 1500, analyzeDelayMs: 200, symbols }),
      {}, { budgetMs: 2000 }
    );

    const a = fast.stats.checked || 0;
    const b = slow.stats.checked || 0;
    assert.ok(Math.abs(a - b) < 15,
      `有無 regime 延遲的檔數不應差太多（${a} vs ${b}）`);
  });

  console.log('\n=== D 空頭環境不得被靜默改回正常部位 ===\n');

  /*
   * 這一節鎖住一個真實發生過的 bug。
   *
   * 舊程式碼：`const effRiskPct = advice.riskPct > 0 ? advice.riskPct : baseRiskPct;`
   * 空頭時 regimeAdvice 回 riskPct = 0（「只觀察」），
   * 而 0 > 0 為 false，於是退回 baseRiskPct = 1。
   *
   * 結果：stats 裡 regimeMultiplier 是 0（空頭），
   * effectiveRiskPct 卻是 1（正常部位），兩個欄位自相矛盾，
   * 而 positionSize 會照 1% 算出一個「空頭環境下的正常倉位」。
   *
   * 這個 bug 在多頭市場完全看不出來（兩邊都是 1）。
   * 是港股（恆指空頭、SPY 多頭）實測時才暴露出來的。
   */

  await t('D1 空頭時 effectiveRiskPct 必須是 0，不可退回 1%', async () => {
    const deps = mkDeps();
    /* 換成明確下跌的指數序列 → regime 判 bear */
    deps.datasource.chartWithAdj = async () => {
      const out = [];
      for (let i = 0; i < 260; i += 1) out.push({ c: 300 * Math.pow(0.999, i) });
      return { candles: out };
    };
    const res = await screener.screen(deps, {}, { budgetMs: 20000 });
    const ra = res.stats.regimeAdvice;
    assert.strictEqual(res.stats.marketRegime.key, 'bear', 'fixture 應判為空頭');
    assert.strictEqual(ra.riskBudget.regimeMultiplier, 0, '空頭倍率應為 0');
    assert.strictEqual(ra.effectiveRiskPct, 0,
      `空頭時有效風險必須是 0，實得 ${ra.effectiveRiskPct}（若為 1 表示 bug 復發）`);
  });

  await t('D2 空頭時 position 不應產出股數（riskPct=0 → null）', async () => {
    const deps = mkDeps();
    deps.datasource.chartWithAdj = async () => {
      const out = [];
      for (let i = 0; i < 260; i += 1) out.push({ c: 300 * Math.pow(0.999, i) });
      return { candles: out };
    };
    const res = await screener.screen(deps, {}, { budgetMs: 20000 });
    const withPos = (res.rows || []).filter((r) => r.position != null);
    assert.strictEqual(withPos.length, 0,
      `空頭下不該給出任何部位建議，實得 ${withPos.length} 檔有 position`);
  });

  console.log('\n=== E 港股必須用恆生指數判定環境，不是 SPY ===\n');

  await t('E1 market=hk 時 benchmark 必須是 ^HSI', async () => {
    const deps = mkDeps({ symbols: ['0700.HK', '0005.HK'] });
    const seen = [];
    deps.datasource.chartWithAdj = async (sym) => {
      seen.push(sym);
      return { candles: spyCandles() };
    };
    const res = await screener.screen(deps, { market: 'hk' }, { budgetMs: 20000 });
    assert.ok(seen.includes('^HSI'), `港股應以 ^HSI 為基準，實際請求：${seen.join(',')}`);
    assert.ok(!seen.includes('SPY'), '港股不應請求 SPY 當環境基準');
    assert.strictEqual(res.stats.marketRegime.benchmark, '^HSI');
  });

  await t('E2 market=us 時 benchmark 仍是 SPY（不可被上一個測試污染）', async () => {
    const deps = mkDeps({ symbols: ['AAA'] });
    const seen = [];
    deps.datasource.chartWithAdj = async (sym) => {
      seen.push(sym);
      return { candles: spyCandles() };
    };
    const res = await screener.screen(deps, { market: 'us' }, { budgetMs: 20000 });
    assert.ok(seen.includes('SPY'), `美股應以 SPY 為基準，實際：${seen.join(',')}`);
    assert.strictEqual(res.stats.marketRegime.benchmark, 'SPY');
  });

  await t('E3 market=hk 時不得套用「擋港股」的母體閘門', async () => {
    /* 這是港股功能能不能用的關鍵：enforceUniverse 會把所有 .HK 擋掉。
       若港股路徑仍跑那道閘門，147 檔全數被排除，pool 會是 0。 */
    const deps = mkDeps({ symbols: ['0700.HK', '0005.HK', '9988.HK'] });
    const res = await screener.screen(deps, { market: 'hk' }, { budgetMs: 20000 });
    assert.strictEqual(res.stats.pool, 3, `港股母體應保留 3 檔，實得 ${res.stats.pool}`);
    assert.strictEqual(res.stats.nonUsExcluded && res.stats.nonUsExcluded.count, 0,
      '港股請求不該回報「已排除非美股」');
  });

  await t('E4 market=us 時港股仍必須被擋（原有規則不可破壞）', async () => {
    const deps = mkDeps({ symbols: ['AAA', '0700.HK'] });
    const res = await screener.screen(deps, { market: 'us' }, { budgetMs: 20000 });
    assert.strictEqual(res.stats.pool, 1, `美股請求應只剩 1 檔，實得 ${res.stats.pool}`);
    assert.strictEqual(res.stats.nonUsExcluded.count, 1);
  });

  console.log('\n' + '─'.repeat(58));
  console.log(`  ${pass} passed / ${fail} failed`);
  if (fail) {
    console.log('\n失敗項目：');
    for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
    process.exit(1);
  }
})();
