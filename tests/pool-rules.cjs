#!/usr/bin/env node
'use strict';

/**
 * 標的池規則測試（美股限定、恰好 500 檔、排除中概股）
 *
 * 為什麼這些測試要「同時」驗證正向與負向：
 *   像「恰好 500 檔」這種斷言，只要池子是空的、或任何錯誤讓它變成 500，
 *   都會通過。所以每一個正向斷言旁邊都要有「它不會意外通過」的證據：
 *   例如池子裡確實有 AAPL（證明不是空集合），也確實沒有 BABA
 *   （證明排除規則真的有作用，而不是資料本來就少）。
 */

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const pool = require('../lib/pool');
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

console.log('\n=== 標的池規則 ===\n');

/* ---------- 快照檔本身 ---------- */

t('A1 快照檔存在且可解析', () => {
  assert.ok(fs.existsSync(pool.SNAPSHOT_FILE), '找不到 lib/pool-us-500.json');
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  assert.strictEqual(snap.schemaVersion, 1);
  assert.ok(Array.isArray(snap.symbols));
});

t('A2 快照恰好 500 檔', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  assert.strictEqual(snap.symbols.length, 500, `實際 ${snap.symbols.length} 檔`);
});

t('A3 快照無重複代碼', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const syms = snap.symbols.map((x) => x.symbol);
  assert.strictEqual(new Set(syms).size, syms.length, '存在重複代碼');
});

t('A4 快照全部是美股格式（無 .HK）', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const hk = snap.symbols.filter((x) => /\.HK$/i.test(x.symbol));
  assert.strictEqual(hk.length, 0, `含港股：${hk.map((x) => x.symbol).join(',')}`);
});

t('A5 快照不含任何中概股代碼', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const hit = snap.symbols.filter((x) => pool.CHINA_ADR.has(pool.normalizeTicker(x.symbol)));
  assert.strictEqual(hit.length, 0, `仍有中概股：${hit.map((x) => x.symbol).join(',')}`);
});

t('A6 快照不含名稱帶中國字樣的標的', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const hit = snap.symbols.filter((x) => pool.CHINA_NAME_RE.test(x.name || ''));
  assert.strictEqual(hit.length, 0, `名稱命中：${hit.map((x) => x.symbol).join(',')}`);
});

t('A7 同一公司第二類股只留一個（Alphabet 留 GOOGL）', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const syms = new Set(snap.symbols.map((x) => x.symbol));
  assert.ok(syms.has('GOOGL'), '應保留 GOOGL');
  assert.ok(!syms.has('GOOG'), '不應同時保留 GOOG（同一公司 C 股）');
  assert.ok(syms.has('FOXA') && !syms.has('FOX'), 'Fox 應留 FOXA 而非 FOX');
  assert.ok(syms.has('NWSA') && !syms.has('NWS'), 'News Corp 應留 NWSA 而非 NWS');
});

t('A8 兩份中概股名單一致（腳本與執行期不可漂移）', () => {
  /*
   * 名單刻意寫兩份：一份在 build-pool.js（產生快照時用）、一份在 pool.js
   * （執行期閘門用）。分開寫是為了避免「改了名單卻沒生效」的誤會 ——
   * 快照是靜態檔。但分開寫就有漂移風險，所以用這條測試釘住兩者相等。
   * 只改一份，這裡就會紅。
   */
  const builder = require('../scripts/build-pool.js');
  const a = [...pool.CHINA_ADR].sort();
  const b = [...new Set(builder.CHINA_ADR.map(pool.normalizeTicker))].sort();
  assert.deepStrictEqual(b, a, 'build-pool.js 與 pool.js 的中概股名單不一致');
});

t('A9 中概股名單本身無重複項', () => {
  const builder = require('../scripts/build-pool.js');
  assert.strictEqual(
    builder.CHINA_ADR.length,
    new Set(builder.CHINA_ADR).size,
    'build-pool.js 的 CHINA_ADR 有重複項（會讓「排除 N 檔」的數字失真）'
  );
});

/* ---------- pool 模組行為 ---------- */

t('B1 all() 回 500 檔', () => {
  assert.strictEqual(pool.all().length, 500);
});

t('B2 all() 包含代表性美股（證明不是空集合）', () => {
  const a = pool.all();
  ['AAPL', 'MSFT', 'NVDA', 'JPM', 'XOM'].forEach((s) => {
    assert.ok(a.includes(s), `缺少 ${s}`);
  });
});

t('B3 類股代碼以連字號表示（BRK-B，非 BRK.B）', () => {
  const a = pool.all();
  assert.ok(a.includes('BRK-B'), 'BRK-B 應存在');
  assert.ok(!a.includes('BRK.B'), '不應存在點號形式 BRK.B');
});

t('B4 byMarket(us) 與 all() 相同', () => {
  assert.deepStrictEqual(pool.byMarket('us'), pool.all());
});

t('B5 byMarket(hk) 回空陣列（母體不含港股）', () => {
  assert.deepStrictEqual(pool.byMarket('hk'), []);
});

t('B6 summary 回報 total=500、hk=0', () => {
  const s = pool.summary();
  assert.strictEqual(s.total, 500);
  assert.strictEqual(s.hk, 0);
  assert.strictEqual(s.us, 500);
});

t('B7 summary 標註中概股排除數（即使為 0 也要有欄位）', () => {
  const s = pool.summary();
  assert.ok(s.excluded && s.excluded.chinaAdr, '缺少 excluded.chinaAdr');
  assert.strictEqual(typeof s.excluded.chinaAdr.count, 'number');
  assert.ok(typeof s.adjustedNote === 'string' && s.adjustedNote.length > 0);
  assert.ok(/中概股/.test(s.adjustedNote), '調整說明須提到中概股');
});

t('B8 summary 未處於 degraded 模式', () => {
  assert.strictEqual(pool.summary().degraded, false, '母體快照應可正常載入');
});

/* ---------- 閘門本身 ---------- */

t('C1 enforceUniverse 移除中概股', () => {
  const r = pool.enforceUniverse(['AAPL', 'BABA', 'MSFT', 'PDD']);
  assert.deepStrictEqual(r.kept, ['AAPL', 'MSFT']);
  assert.deepStrictEqual(r.removed, ['BABA', 'PDD']);
});

t('C2 enforceUniverse 移除港股', () => {
  const r = pool.enforceUniverse(['AAPL', '0700.HK', '9988.HK']);
  assert.deepStrictEqual(r.kept, ['AAPL']);
  assert.deepStrictEqual(r.removedHK, ['0700.HK', '9988.HK']);
});

t('C3 enforceUniverse 去重（大小寫視為同一檔）', () => {
  const r = pool.enforceUniverse(['AAPL', 'aapl', 'AaPl']);
  assert.deepStrictEqual(r.kept, ['AAPL']);
});

t('C4 enforceUniverse 不把去重算成「排除中概股」', () => {
  const r = pool.enforceUniverse(['AAPL', 'AAPL']);
  assert.strictEqual(r.removed.length, 0, '去重不應計入中概股排除數');
});

t('C5 enforceUniverse 保留港股點號（不可變成 0700-HK）', () => {
  const r = pool.enforceUniverse(['0700.HK']);
  assert.deepStrictEqual(r.removedHK, ['0700.HK'], '.HK 必須原樣保留，否則會被誤判為美股');
});

t('C6 normalizeTicker 把 BRK.B 轉為 BRK-B', () => {
  assert.strictEqual(pool.normalizeTicker('BRK.B'), 'BRK-B');
});

t('C7 名稱比對不會誤傷 Dominion / Union Pacific（詞邊界）', () => {
  assert.strictEqual(pool.CHINA_NAME_RE.test('Dominion Energy'), false, 'Dominion 不應命中');
  assert.strictEqual(pool.CHINA_NAME_RE.test('Union Pacific Corporation'), false, 'Union Pacific 不應命中');
  assert.strictEqual(pool.CHINA_NAME_RE.test('Yum! Brands'), false, 'Yum 不應命中');
  assert.strictEqual(pool.CHINA_NAME_RE.test('China Mobile Ltd'), true, '真正的中國公司應命中');
});

/* ---------- 篩選器層的強制執行 ---------- */

console.log('\n=== 篩選器強制排除 ===\n');

/**
 * 造一份「完全合格」的分析結果。
 *
 * ── 為什麼這支樁要補這麼多欄位 ────────────────────────
 * 這支測試的主題是「中概股排除」，不是「Gate」。但 Gate 現在是
 * fail-closed：缺 bars / gaps60 / adrPct / stage2 就會被淘汰，而不是放行。
 *
 * 這個組合會製造一個很危險的假象：若樁不齊，D7「正常美股仍可通過」
 * 就會紅，而那看起來像「排除規則壞了」。實際上排除規則完全正常，
 * 是樁的資料不足以通過資格審查。兩者的排查方向完全相反。
 *
 * 所以樁必須代表一支「在真實世界裡真的會通過 Gate 的股票」：
 * 500 根 K 線、無缺值、$100 股價、2,000 萬股均量（ADTV = $2B）、
 * 3% 平均振幅、ATR 2%、完整多頭排列。
 */
function mkAnalysis(sym) {
  return {
    meta: { symbol: sym, name: sym, market: /\.HK$/i.test(sym) ? 'HK' : 'US', currency: 'USD', price: 100 },
    score: 80,
    snapshot: {
      price: 100,
      atr: 2,
      atrPct: 2,
      changePct: 1,
      // vol20 = 2,000 萬股 → ADTV = 20M × $100 = $2B（遠超 $50M 門檻）
      volume: { vol20: 2e7, vol5: 2e7, ratio: 1.0, rvol: 1.5 },
      adrPct: 3.0,
      distMa20Atr: 0.5,
      ret63: 0.12,
      stage2: {
        aboveMa50: true, aboveMa150: true, aboveMa200: true,
        ma150AboveMa200: true, ma50AboveLong: true, ma200Rising: true,
        ma50: 98, ma150: 95, ma200: 92,
        pctFrom52wHigh: 4, pctAbove52wLow: 45,
      },
    },
    buyZone: { lower: 95, upper: 98, stopLoss: 90, target: 110 },
    backtest: { horizons: { 20: { winRate: 0.6 } }, samples: 50 },
    dataQuality: { bars: 500, gaps60: 0, lastBarOpen: false },
    priceData: { adj: 'none', covered: 0, bars: 500, adjusted: false },
  };
}

async function runScreen(symbols, query) {
  const analyzed = [];
  const deps = {
    symbols,
    analyzer: {
      analyze: async (sym) => { analyzed.push(sym); return mkAnalysis(sym); },
    },
  };
  const out = await screener.screen(deps, query || { minScore: 50 }, { concurrency: 2 });
  return { out, analyzed };
}

(async () => {
  await ta('D1 中概股不會被送去分析（連上游請求都不該發生）', async () => {
    const { analyzed } = await runScreen(['AAPL', 'BABA', 'PDD']);
    assert.deepStrictEqual(analyzed.sort(), ['AAPL']);
  });

  await ta('D2 港股不會被送去分析', async () => {
    const { analyzed } = await runScreen(['AAPL', '0700.HK', '9988.HK']);
    assert.deepStrictEqual(analyzed.sort(), ['AAPL']);
  });

  await ta('D3 stats 回報中概股排除數與代碼', async () => {
    const { out } = await runScreen(['AAPL', 'BABA', 'NIO']);
    assert.strictEqual(out.stats.chinaExcluded.count, 2);
    assert.deepStrictEqual(out.stats.chinaExcluded.symbols.sort(), ['BABA', 'NIO']);
  });

  await ta('D4 stats 回報 requestedPool 與有效 pool 的差額', async () => {
    const { out } = await runScreen(['AAPL', 'BABA', '0700.HK', 'MSFT']);
    assert.strictEqual(out.stats.requestedPool, 4);
    assert.strictEqual(out.stats.pool, 2);
    assert.strictEqual(out.stats.chinaExcluded.count + out.stats.nonUsExcluded.count, 2);
  });

  await ta('D5 notes 明講「已排除中概股」與檔數', async () => {
    const { out } = await runScreen(['AAPL', 'BABA']);
    const joined = out.stats.notes.join(' ');
    assert.ok(/已排除中概股\s*1\s*檔/.test(joined), `notes 未說明：${joined}`);
  });

  await ta('D6 全為中概股時回 0 檔而不是崩潰', async () => {
    const { out, analyzed } = await runScreen(['BABA', 'PDD', 'NIO']);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.rows.length, 0);
    assert.strictEqual(analyzed.length, 0);
    assert.strictEqual(out.stats.pool, 0);
  });

  await ta('D7 正常美股仍可通過（證明排除沒有過度攔截）', async () => {
    const { out, analyzed } = await runScreen(['AAPL', 'MSFT', 'NVDA']);

    /*
     * ── 這條斷言被改寫過兩次，兩次的原因都值得記錄 ──────────
     *
     * 第一次：原本斷言 `out.rows.length === 3`。加入版塊去重後它紅了，
     * 因為 AAPL / MSFT / NVDA **全部屬於 Information Technology**，
     * 去重後只剩 1 檔。但那是對的 —— 去重就是要避免同一風險押兩次。
     *
     * 第二次：我把 rows 直接設成去重結果，於是「排行榜」也被砍成 1 檔。
     * 那讓這條測試暫時變綠，卻是真正的 bug：使用者設 limit=30 卻只看到
     * 1 列，排序功能形同虛設。現在 rows 恢復為排行榜、picks 才是推介名單。
     *
     * 所以這條測試現在驗的是**三件彼此獨立的事**：
     *   ① 三檔都被送去分析 → 排除規則沒誤傷（本意）
     *   ② 三檔都通過 Gate → 是「資格」問題，不是「被誤判為中概股」
     *   ③ 排行榜 3 檔、推介名單 1 檔 → 去重只在推介名單生效，不影響瀏覽
     */
    assert.strictEqual(analyzed.length, 3, '三檔都該被送去分析（排除規則不該誤傷）');
    assert.strictEqual(out.stats.chinaExcluded.count, 0, '沒有中概股被誤判');
    assert.strictEqual(out.stats.passed, 3, '三檔都該通過 Gate 進入評分');

    /*
     * 排行榜必須完整：三檔都在，讓使用者能看到全部通過資格的標的。
     * 若這裡只剩 1 檔，代表去重污染了排行榜。
     */
    assert.strictEqual(out.rows.length, 3, `排行榜應保留全部 3 檔，實際 ${out.rows.length} 檔`);

    /*
     * 推介名單必須去重：三檔同屬一個 GICS 版塊 → 只推 1 檔。
     * 這是「不要兩檔押同一個風險」的實際效果。
     */
    const sectors = new Set(out.rows.map((r) => r.sector));
    assert.strictEqual(sectors.size, 1, `三檔應同屬一個版塊，實際 ${[...sectors].join('/')}`);
    assert.strictEqual(out.picks.length, 1,
      `同屬 ${[...sectors].join('/')} 的 3 檔，推介名單應只留 1 檔，實際 ${out.picks.length} 檔`);
    assert.strictEqual(out.picks[0].sectorSource, 'pool', '版塊標籤必須來自 pool 的 GICS 欄位');
  });

  await ta('D7b 不同版塊時去重不介入（不會無謂地砍名單）', async () => {
    /*
     * 這是 D7 的反向對照。
     *
     * 若沒有這一條，一個「永遠只回 1 檔」的實作也能讓 D7 通過——
     * 而那會是災難：使用者永遠只看到一檔，卻沒有任何錯誤訊息。
     *
     * 選 AAPL（IT）+ JPM（Financials）+ XOM（Energy），三者版塊互異，
     * 因此推介名單不該跳過任何一檔（topN=2 的預設下最多 2 檔，
     * 所以這裡把 topN 設成 3 才能真正驗證「沒有無謂地砍」）。
     */
    const { out } = await runScreen(['AAPL', 'JPM', 'XOM'], { topN: 3, limit: 30 });
    assert.strictEqual(out.stats.passed, 3);
    assert.strictEqual(out.rows.length, 3, '排行榜應有 3 檔');
    assert.strictEqual(out.picks.length, 3, '三個不同版塊 + topN=3 → 推介名單應全部保留');
    const secs = new Set(out.picks.map((r) => r.sector));
    assert.strictEqual(secs.size, 3, `應涵蓋 3 個版塊，實際 ${[...secs].join('/')}`);
    assert.strictEqual(out.stats.sectorDiversify.conflict, false, '沒有重複版塊，不該觸發去重');
  });

  await ta('D7c 排行榜與推介名單的長度關係恆成立（picks ⊆ rows 且 ≤ topN）', async () => {
    /*
     * 這是一條「結構不變式」，不是特定情境的斷言。
     *
     * 它防的是我在本次重構中真正犯過的錯：把 rows 與 picks 混成一個欄位。
     * 那種錯誤在任何單一情境下都可能看起來正常（例如全市場只有 2 檔通過），
     * 只有在「通過檔數多於 topN」時才會暴露。
     *
     * 三個不變式：
     *   ① picks 每個成員都必須出現在 rows 裡（picks 是 rows 的子集）
     *   ② picks.length ≤ topN
     *   ③ picks.length ≤ rows.length
     */
    const { out } = await runScreen(['AAPL', 'JPM', 'XOM', 'JNJ'], { topN: 2, limit: 30 });
    const rowSyms = new Set(out.rows.map((r) => r.symbol));
    for (const p of out.picks) {
      assert.ok(rowSyms.has(p.symbol), `${p.symbol} 在推介名單裡，卻不在排行榜裡`);
    }
    assert.ok(out.picks.length <= 2, `picks 不該超過 topN=2，實際 ${out.picks.length}`);
    assert.ok(out.picks.length <= out.rows.length, 'picks 不該比 rows 長');
  });

  await ta('D8 預設 market 為 us', async () => {
    assert.strictEqual(screener.DEFAULTS.market, 'us');
  });

  await ta('D9 篩選參數未被改動（minScore/maxDistAtr 等維持原值）', async () => {
    assert.strictEqual(screener.DEFAULTS.minScore, 55);
    assert.strictEqual(screener.DEFAULTS.maxDistAtr, 3.0);
    assert.strictEqual(screener.DEFAULTS.minPrice, 1);
    assert.strictEqual(screener.DEFAULTS.maxAtrPct, 12);
    assert.strictEqual(screener.DEFAULTS.limit, 30);
    /*
     * 預設排序由 'score' 改為 'aiScore'（2026-11 選股邏輯重構）。
     *
     * 為什麼這個改動是必要的而不是偏好問題：
     *   'score' 是 analyzer 的技術面絕對分（七個維度加權），它不包含
     *   流動性、相對強度、量能確認——而這三項正是新策略的核心。
     *   若預設仍按 score 排，通過 Gate 的股票會按一個「不知道它流不流動」
     *   的數字排序，等於新加的因子只影響資格、不影響順序。
     *
     * 這條斷言刻意寫死字串，不用 `!== 'score'`：
     *   若哪天有人把預設改成別的值，`!== 'score'` 會靜默通過。
     *   釘死值才會強迫下一個人來改這一行，並看到上面這段理由。
     */
    assert.strictEqual(screener.DEFAULTS.sortBy, 'aiScore');
    assert.strictEqual(screener.DEFAULT_CONCURRENCY, 4);
    assert.strictEqual(screener.MAX_CONCURRENCY, 8);
  });

  await ta('D9b 已移除的排序鍵仍在墳場表裡（不會回 400 嚇到舊呼叫端）', async () => {
    /*
     * 'sector' 曾是合法參數且是前端預設值。它現在不在 SORTABLE 裡，
     * 但必須被 DEPRECATED_SORTS 接住——否則舊書籤、舊 service worker
     * 快取、外部 cron 會全部收到 400 BAD_PARAMS。
     * 那不是使用者的錯，是介面變了。
     */
    assert.strictEqual(screener.SORTABLE.has('sector'), false, 'sector 不該還在合法清單裡');
    assert.ok(screener.DEPRECATED_SORTS.sector, 'sector 必須在墳場表裡');

    const n = screener.normalizeOptions({ sortBy: 'sector' });
    assert.strictEqual(n.ok, true, '舊參數不該讓整個請求失敗');
    assert.strictEqual(n.opts.sortBy, 'aiScore', '必須退回新的預設排序');
    assert.strictEqual(n.opts.deprecatedSort.requested, 'sector', '必須記錄使用者原本要什麼');
    assert.ok(n.opts.deprecatedSort.reason, '必須說明為什麼被換掉');
  });

  await ta('D10 母體 500 檔全部通過閘門（不會被誤攔）', async () => {
    const r = pool.enforceUniverse(pool.all());
    assert.strictEqual(r.kept.length, 500, `閘門誤攔 ${500 - r.kept.length} 檔`);
    assert.strictEqual(r.removed.length, 0);
    assert.strictEqual(r.removedHK.length, 0);
  });

  await ta('D11 快照與 alias 的一致性：母體不含中概股別名', async () => {
    // BABA/PDD 等仍在 alias 表裡（搜尋要用），但不可出現在母體
    const alias = require('../lib/alias');
    const aliasCodes = new Set(Object.values(alias.EN).map(pool.normalizeTicker));
    const cnInAlias = ['BABA', 'PDD', 'NIO', 'BIDU'].filter((s) => aliasCodes.has(s));
    assert.ok(cnInAlias.length > 0, '前提：別名表仍保留中概股（供搜尋）');
    const inPool = cnInAlias.filter((s) => pool.all().includes(s));
    assert.strictEqual(inPool.length, 0, `母體不應含 ${inPool.join(',')}`);
  });

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
    process.exit(1);
  }
})();
