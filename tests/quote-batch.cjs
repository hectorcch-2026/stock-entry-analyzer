'use strict';

/**
 * lib/quote-batch.js 單元測試（離線、決定性）
 * ================================================================
 *
 * 這個模組的風險是「不會拋錯但算錯」：
 *   · 漲跌用錯基準（用當日開盤而非前一日收盤）→ 盤後全變成 0.00%
 *   · sparkline 取錯長度 → 30×16px 畫成一坨雜訊
 *   · 單檔失敗讓整批 reject → 左欄整個消失，而其他 19 檔其實正常
 *   · 快取鍵沒排序 → AAPL,MSFT 與 MSFT,AAPL 各抓一次，白打上游
 *
 * 以上都不會讓程式失敗，只能靠斷言釘住。
 *
 * ── 為什麼完全離線 ──────────────────────────────────────────────
 * 用假的 intraday / daily 序列餵 dayStatsFromIntraday / cacheKeyOf
 * 等純函式。需要驗 getQuotes 的「單檔失敗不拖垮整批」時，把
 * datasource.chart 換成 stub（模組內部 require 的是同一個物件，
 * 這裡用 require.cache 取到同一個模組實例來替換）。
 *
 * 執行：node tests/quote-batch.cjs
 */

const assert = require('assert');
const path = require('path');

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, error: e });
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

async function okAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, error: e });
    console.log(`  ✗ ${name}\n      ${e.message}`);
  }
}

/* 取得 datasource 模組實例，以便替換 chart()（不影響其他測試） */
const dsPath = require.resolve('../lib/datasource');
const qbPath = require.resolve('../lib/quote-batch');
const datasource = require(dsPath);

/* 先載入 quote-batch（它會 require 同一個 datasource 實例） */
const qb = require(qbPath);

const origChart = datasource.chart;

/** 造一段 5 分鐘盤中序列：從 100 起，每根 +0.1 */
function mkIntraday(n, base) {
  const start = base == null ? 100 : base;
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const c = start + i * 0.1;
    out.push({ t: i * 300000, o: c - 0.05, h: c + 0.2, l: c - 0.2, c, v: 1000 });
  }
  return out;
}

/** 造一段日線序列（用於取前一日收盤） */
function mkDaily(closes) {
  return closes.map((c, i) => ({ t: i * 86400000, o: c, h: c + 1, l: c - 1, c, v: 5000 }));
}

(async () => {
  console.log('\n=== 1. dayStatsFromIntraday ===');

  ok('空序列回 null（不拋錯）', () => {
    assert.strictEqual(qb.dayStatsFromIntraday([]), null);
    assert.strictEqual(qb.dayStatsFromIntraday(null), null);
  });

  ok('spark 取最後 20 根，不多不少', () => {
    const st = qb.dayStatsFromIntraday(mkIntraday(78, 100));
    assert.strictEqual(st.spark.length, qb.SPARK_POINTS);
    assert.strictEqual(st.spark.length, 20);
  });

  ok('不足 20 根時 spark 原樣全給（不補洞）', () => {
    const st = qb.dayStatsFromIntraday(mkIntraday(8, 50));
    assert.strictEqual(st.spark.length, 8);
    /* 且必須是「最後那幾根」的收盤，不是從頭取 */
    assert.strictEqual(st.spark[0], 50 + 0 * 0.1);
    assert.strictEqual(st.spark[7], 50 + 7 * 0.1);
  });

  ok('高／低取整個序列的極值，不是只看最後 20 根', () => {
    /* 前 60 根從 100 漲到 105.9，後 20 根回落到 ~99；整體 high 應含 105.9+0.2 */
    const seq = mkIntraday(60, 100).concat(mkIntraday(20, 91));
    const st = qb.dayStatsFromIntraday(seq);
    assert.ok(st.high > 106, `high 應含前段高點，實得 ${st.high}`);
    assert.ok(st.low < 92, `low 應含後段低點，實得 ${st.low}`);
  });

  ok('close 是最後一根收盤', () => {
    const seq = mkIntraday(10, 200);
    const st = qb.dayStatsFromIntraday(seq);
    assert.strictEqual(st.close, seq[seq.length - 1].c);
  });

  console.log('\n=== 2. cacheKeyOf（排序後共用快取）===');

  ok('不同順序得到同一個快取鍵', () => {
    assert.strictEqual(
      qb.cacheKeyOf(['AAPL', 'MSFT']),
      qb.cacheKeyOf(['MSFT', 'AAPL'])
    );
  });

  ok('不同清單得到不同鍵', () => {
    assert.notStrictEqual(
      qb.cacheKeyOf(['AAPL', 'MSFT']),
      qb.cacheKeyOf(['AAPL', 'NVDA'])
    );
  });

  console.log('\n=== 3. getQuotes 的失敗隔離 ===');

  await okAsync('單檔失敗不拖垮整批（其餘仍回值）', async () => {
    qb.resetCache();
    datasource.chart = async (sym, range) => {
      if (sym === 'BADXX') throw new Error('查無此標的');
      if (range === '1d') {
        return { meta: { symbol: sym, longName: sym, regularMarketPrice: 100 }, candles: mkIntraday(40, 100) };
      }
      return { meta: { symbol: sym }, candles: mkDaily([90, 100]) };
    };
    const out = await qb.getQuotes(['AAPL', 'BADXX', 'MSFT']);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.quotes.length, 3, '三檔都要有一筆（失敗的填 error）');
    const bad = out.quotes.find((q) => q.symbol === 'BADXX');
    assert.ok(bad, '失敗那檔仍要出現，只是帶 error');
    assert.ok(bad.error, '失敗那檔要標 error');
    const aapl = out.quotes.find((q) => q.symbol === 'AAPL');
    /* 成功那檔要有價：應等於盤中序列的最後一根收盤（會隨序列長度變動） */
    assert.ok(typeof aapl.price === 'number' && isFinite(aapl.price) && aapl.price > 0,
      `成功那檔要有正的現價，實得 ${aapl.price}`);
    assert.ok(!aapl.error, '成功那檔不該帶 error');
  });

  await okAsync('漲跌以前一日收盤為基準（非當日開盤）', async () => {
    qb.resetCache();
    datasource.chart = async (sym, range) => {
      if (range === '1d') {
        /* 當日從 200 開盤、收到 210（22 根 5m 序列，最後一根 210.1）*/
        return { meta: { symbol: sym }, candles: mkIntraday(22, 200) };
      }
      /* 日線 [180, 190, 210]：最後一根是「今天」，前一日收盤＝倒數第二根＝190。
         若程式誤取第一根（180）或用當日開盤（200），這裡就會紅。 */
      return { meta: { symbol: sym }, candles: mkDaily([180, 190, 210]) };
    };
    const out = await qb.getQuotes(['X']);
    const q = out.quotes[0];
    assert.ok(q.price, '要有現價');
    assert.strictEqual(q.prevClose, 190, `prevClose 應為日線倒數第二根 190，實得 ${q.prevClose}`);
    const expectedPct = ((q.price - 190) / 190) * 100;
    assert.ok(Math.abs(q.changePct - expectedPct) < 1e-9, 'changePct 應以前日收盤為基準');
    assert.ok(q.changePct > 5, '210 對 190 約 +10%，不該是 0');
  });

  await okAsync('快取命中：第二次不再呼叫上游', async () => {
    qb.resetCache();
    let calls = 0;
    datasource.chart = async (sym, range) => {
      calls += 1;
      if (range === '1d') return { meta: { symbol: sym }, candles: mkIntraday(22, 100) };
      return { meta: { symbol: sym }, candles: mkDaily([99, 100]) };
    };
    await qb.getQuotes(['AA', 'BB']);
    const after1 = calls;
    const out2 = await qb.getQuotes(['BB', 'AA']);   // 順序顛倒，仍是同一份快取
    assert.strictEqual(out2.cached, true, '應命中快取');
    assert.strictEqual(calls, after1, '命中快取時不該再打上游');
  });

  await okAsync('force 繞過快取', async () => {
    qb.resetCache();
    let calls = 0;
    datasource.chart = async (sym, range) => {
      calls += 1;
      if (range === '1d') return { meta: { symbol: sym }, candles: mkIntraday(22, 100) };
      return { meta: { symbol: sym }, candles: mkDaily([99, 100]) };
    };
    await qb.getQuotes(['AA']);
    const after1 = calls;
    await qb.getQuotes(['AA'], { force: true });
    assert.ok(calls > after1, 'force 應重新打上游');
  });

  await okAsync('去重：重複代碼只算一次', async () => {
    qb.resetCache();
    let seen = [];
    datasource.chart = async (sym, range) => {
      if (range === '1d') seen.push(sym);
      if (range === '1d') return { meta: { symbol: sym }, candles: mkIntraday(22, 100) };
      return { meta: { symbol: sym }, candles: mkDaily([99, 100]) };
    };
    const out = await qb.getQuotes(['AAPL', 'AAPL', 'AAPL']);
    assert.strictEqual(out.quotes.length, 1, '重複代碼應去重成 1 筆');
    assert.strictEqual(seen.filter((s) => s === 'AAPL').length, 1, '上游只該被問一次');
  });

  await okAsync('上限 40 檔：超過截斷而非報錯', async () => {
    qb.resetCache();
    datasource.chart = async (sym, range) => {
      if (range === '1d') return { meta: { symbol: sym }, candles: mkIntraday(22, 100) };
      return { meta: { symbol: sym }, candles: mkDaily([99, 100]) };
    };
    const many = [];
    for (let i = 0; i < 60; i += 1) many.push('S' + i);
    const out = await qb.getQuotes(many);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.quotes.length, qb.MAX_SYMBOLS);
    assert.strictEqual(out.quotes.length, 40);
  });

  await okAsync('空清單回 ok:true、空陣列（不報錯）', async () => {
    qb.resetCache();
    const out = await qb.getQuotes([]);
    assert.strictEqual(out.ok, true);
    assert.deepStrictEqual(out.quotes, []);
  });

  /* 還原 datasource.chart，避免污染同進程的其他測試 */
  datasource.chart = origChart;

  console.log('\n────────────────────────────────────────');
  console.log(`  結果：${pass} 通過 / ${fail} 失敗`);
  console.log('────────────────────────────────────────\n');

  if (fail) {
    failures.forEach((f) => {
      console.log(`FAILED: ${f.name}`);
      console.log(f.error && f.error.stack ? f.error.stack.split('\n').slice(0, 5).join('\n') : f.error);
      console.log('');
    });
    process.exit(1);
  }
})();
