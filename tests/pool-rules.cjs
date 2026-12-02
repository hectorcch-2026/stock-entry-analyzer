#!/usr/bin/env node
'use strict';

/**
 * 標的池規則測試（美股限定、恰好 500 檔、中概股**納入**、子產業齊備）
 *
 * ── 2026-11 規則變更：中概股從「排除」改為「納入」─────────
 * 這份測試的 A5/A6/C1/D1/D3/D5/D6 原本驗的是「中概股被擋掉」。
 * 規則撤銷後它們全部必須反轉，否則會出現最糟的情況：
 * **一組永遠紅的測試被註解掉，然後沒有人再相信這支測試。**
 *
 * 反轉不是把斷言刪掉，而是改成驗「新規則真的生效」：
 *   舊：`assert(!pool.all().includes('BABA'))`  ← 證明排除有效
 *   新：`assert(kept.includes('BABA'))`           ← 證明納入有效
 * 兩者強度相同，都要求實作真的動了，只是一個驗「擋住」一個驗「放行」。
 *
 * 為什麼這些測試要「同時」驗正向與負向：
 *   像「恰好 500 檔」這種斷言，只要池子是空的、或任何錯誤讓它變成 500，
 *   都會通過。所以每一個正向斷言旁邊都要有「它不會意外通過」的證據。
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
  /* schemaVersion 由 1 → 2：新增 subIndustry / chinaAdr / chinaBy 三個欄位。
     升版號不是儀式 —— 它讓「舊快照被新程式讀到」變成明確錯誤，
     而不是讓那些欄位安靜地是 undefined，然後子產業全部消失卻沒有徵兆。 */
  assert.strictEqual(snap.schemaVersion, 2, '快照版本應為 2（含子產業與中概股標記）');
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

/*
 * ── A5/A6 在 2026-11 被反轉 ──────────────────────────────
 * 舊版：
 *   A5「快照不含任何中概股代碼」 assert hit.length === 0
 *   A6「快照不含名稱帶中國字樣的標的」 assert hit.length === 0
 *
 * 那兩條驗的是「排除規則有效」。規則撤銷後，如果只把它們刪掉，
 * 就沒有東西在驗「中概股真的被納入了」——而「納入」正是新需求的核心。
 *
 * 所以改成驗**標記機制**，這比原本的斷言更難作假：
 *   它不只看「有沒有被擋」（現在無論如何都不會擋，恆真），
 *   而是看「被納入的每一檔，標記欄位是不是正確」。
 *   若哪天有人把標記邏輯寫壞（例如 chinaAdr 永遠 false），這兩條會紅。
 */
t('A5 中概股代碼若在快照中就必須被標記（不排除，但要標對）', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const inPool = snap.symbols.filter((x) => pool.CHINA_ADR.has(pool.normalizeTicker(x.symbol)));
  /* 現況：S&P 500 結構上不含中概股，實測 0 檔。這裡不寫死 0，
     因為哪天換母體時中概股就該出現 —— 寫死 0 會讓那次變更直接紅，
     而那不是 bug。改驗「有就必須標記」。 */
  const notFlagged = inPool.filter((x) => !x.chinaAdr);
  assert.strictEqual(notFlagged.length, 0,
    `以下中概股未被標記：${notFlagged.map((x) => x.symbol).join(',')}`);
});

t('A6 名稱帶中國字樣的標的必須被標記（不排除，但要標對）', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const hit = snap.symbols.filter((x) => pool.CHINA_NAME_RE.test(x.name || ''));
  const notFlagged = hit.filter((x) => !x.chinaAdr);
  assert.strictEqual(notFlagged.length, 0,
    `名稱命中但未標記：${notFlagged.map((x) => x.symbol).join(',')}`);
});

t('A10 快照每一列都有 GICS 子產業（熱力圖的可視單位不可缺）', () => {
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const missing = snap.symbols.filter((x) => !x.subIndustry);
  assert.strictEqual(missing.length, 0,
    `${missing.length} 檔缺子產業：${missing.slice(0, 10).map((x) => x.symbol).join(',')}`);
});

t('A11 子產業數量為 126，且全部有中文標籤', () => {
  const gics = require('../lib/gics');
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const subs = [...new Set(snap.symbols.map((x) => x.subIndustry).filter(Boolean))];
  assert.strictEqual(subs.length, 126, `實際 ${subs.length} 個子產業`);
  const noZh = subs.filter((en) => !gics.hasZh(en));
  assert.strictEqual(noZh.length, 0, `缺中文標籤：${noZh.join('、')}`);
  /* 字典自我檢查：slug 不可重複、筆數正確、11 版塊 */
  const probs = gics.audit();
  assert.strictEqual(probs.length, 0, probs.join('；'));
});

t('A12 每個子產業都屬於它宣稱的版塊（欄位抓錯會在這裡紅）', () => {
  const gics = require('../lib/gics');
  const snap = JSON.parse(fs.readFileSync(pool.SNAPSHOT_FILE, 'utf8'));
  const badSector = [...new Set(snap.symbols.map((x) => x.sector))]
    .filter((s) => !gics.sectorByGics(s));
  assert.strictEqual(badSector.length, 0, `未知版塊：${badSector.join('、')}`);
  /* 抓錯欄位的典型症狀：subIndustry 的值其實是總部地點（含逗號與城市名）。
     用「子產業必須在字典裡」來擋 —— 漏抓會得到空字串，抓錯欄位會得到
     字典外的字串，兩種都會紅。 */
  const unknownSub = [...new Set(snap.symbols.map((x) => x.subIndustry))]
    .filter((en) => en && !gics.hasZh(en));
  assert.strictEqual(unknownSub.length, 0, `字典外的子產業：${unknownSub.join('、')}`);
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

/* ══════════════════════════════════════════════════════════════
   2026-12 契約變更：byMarket('hk') 不再回空
   ══════════════════════════════════════════════════════════════
   舊斷言是「hk 回空陣列」，那是「母體只有美股」時代的如實反映。
   需求補上港股核心池後，那條斷言變成在鎖住一個已被撤銷的行為，
   必須改。改的方式不是刪掉它，而是改成鎖**新契約**：
   hk 有成員、且成員全是 .HK、且不污染美股母體。
   三者一起斷言，才不會有人「為了讓 hk 有東西」而把港股灌進 all()。 */
t('B5 byMarket(hk) 回港股核心池（120–150 檔，全為 .HK）', () => {
  const hk = pool.byMarket('hk');
  assert.ok(hk.length >= 120 && hk.length <= 150, `港股池應在 120–150 檔之間，實得 ${hk.length}`);
  assert.ok(hk.every((s) => /\.HK$/.test(s)), '港股池成員必須全部以 .HK 結尾');
});

t('B5b byMarket(hk) 不污染美股母體（all() 仍無港股）', () => {
  /* 這條是 B5 的守門員。若有人把港股聯集進 all()，
     篩選掃描時間會膨脹 30%，而熱力圖與漏斗的美股統計會失真。 */
  assert.strictEqual(pool.all().filter((s) => /\.HK$/.test(s)).length, 0);
  assert.strictEqual(pool.all().length, 500);
});

t('B5c 港股池無重複、無 ETF（ETF 沒有 PE/PB/股息率）', () => {
  const rows = pool.hkRows();
  const syms = rows.map((r) => r.symbol);
  assert.deepStrictEqual(syms, [...new Set(syms)], '港股池有重複代碼');
  assert.ok(!rows.some((r) => r.sector === 'ETF'), '港股池不應含 ETF');
});

t('B5d get() 能查到港股，且 has() 一致', () => {
  const t0 = pool.get('0700.HK');
  assert.ok(t0, 'get(0700.HK) 不應回 null');
  assert.strictEqual(t0.name, '騰訊控股');
  assert.strictEqual(pool.has('0700.HK'), true);
  assert.strictEqual(pool.has('8888.HK'), false, '不存在的港股應回 false');
});

t('B6 summary 回報 total=500、hk=0', () => {
  const s = pool.summary();
  assert.strictEqual(s.total, 500);
  assert.strictEqual(s.hk, 0);
  assert.strictEqual(s.us, 500);
});

t('B7 summary 標註中概股「納入」而非「排除」（欄位語意已反轉）', () => {
  const s = pool.summary();
  /*
   * 這條測試擋的是「欄位改名但語意沒改」這種半套修改。
   * 舊欄位是 s.excluded.chinaAdr.count（被排掉幾檔）。
   * 新欄位必須是 s.chinaAdr.count（納入幾檔），且 included 為 true。
   *
   * 為什麼一定要 included 這個旗標：
   *   光看 count 無法分辨「納入 0 檔」與「排除 0 檔」——
   *   兩者的數字一樣，語意相反。前端要決定顯示哪一句話，只能靠旗標。
   */
  assert.ok(s.chinaAdr, '缺少 chinaAdr 區塊');
  assert.strictEqual(s.chinaAdr.included, true, '中概股應標示為「納入」');
  assert.strictEqual(typeof s.chinaAdr.count, 'number');
  assert.ok(typeof s.chinaAdr.note === 'string' && s.chinaAdr.note.length > 0);
  /* 舊欄位必須真的消失，不能只是不再使用（留著會讓人以為它還有意義） */
  assert.strictEqual(s.excluded.chinaAdr, undefined,
    'excluded.chinaAdr 應該已移除（語意已改為 chinaAdr.included）');
});

t('B7b summary 回報子產業統計（熱力圖健康指標）', () => {
  const s = pool.summary();
  assert.ok(s.subIndustry, '缺少 subIndustry 區塊');
  assert.strictEqual(s.subIndustry.count, 126, `實際 ${s.subIndustry.count} 個子產業`);
  assert.strictEqual(s.subIndustry.available, true);
  assert.ok(/GICS/.test(s.subIndustry.label), '標籤應說明是 GICS 子產業');
});

t('B8 summary 未處於 degraded 模式', () => {
  assert.strictEqual(pool.summary().degraded, false, '母體快照應可正常載入');
});

/* ---------- 閘門本身 ---------- */

/* ── C1 在 2026-11 被反轉 ──────────────────────────────────
   舊版：`enforceUniverse(['AAPL','BABA','MSFT','PDD'])` → kept 只有 AAPL/MSFT
   新版：BABA/PDD 必須被**保留**。這正是需求「不排除中概股」的直接驗證。

   為什麼還要保留一條「去重」斷言在旁邊（C3/C4）：
     閘門現在只剩兩件事（擋港股、去重）。若中概股那行被誤刪成
     「整段刪掉」，C2（港股）會紅；若去重那行被誤刪，C3 會紅。
     兩條一起看，才知道閘門還完整。 */
t('C1 enforceUniverse 保留中概股（規則已撤銷，不可再排除）', () => {
  const r = pool.enforceUniverse(['AAPL', 'BABA', 'MSFT', 'PDD']);
  assert.deepStrictEqual(r.kept, ['AAPL', 'BABA', 'MSFT', 'PDD'],
    '中概股必須被保留，實際被擋掉了');
  /* 舊的回傳欄位 removed 必須消失 —— 它代表「被排掉的中概股」，
     留著一個恆為空的陣列，會讓人以為這條規則還在，只是沒命中。 */
  assert.strictEqual(r.removed, undefined,
    'removed 欄位應已移除（中概股不再被排除，留著會誤導）');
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

t('C4 enforceUniverse 不把去重算成「排除」（去重不該有任何回報）', () => {
  const r = pool.enforceUniverse(['AAPL', 'AAPL']);
  assert.deepStrictEqual(r.kept, ['AAPL']);
  /* 去重是「同一檔出現兩次」，不是「排除某檔」。若它出現在 removedHK
     裡，統計會顯示「已排除非美股 1 檔」，那是錯的。 */
  assert.strictEqual(r.removedHK.length, 0, '去重不應計入非美股排除');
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
 *
 * ── 2026-11 補上 vcp / convergence ────────────────────────
 * 這一輪把「趨勢品質」從兩個 52 週靜態指標換成 VCP 收窄 + 高點收斂。
 * 那兩個新欄位由 analyzer 的 snapshot 產出（vcpPattern 只要 30 根
 * K 線就能算），所以**任何** 500 根 K 線的真實分析結果都一定有值。
 *
 * 樁若沒有這兩個欄位，就不是「一支合格的股票」，而是「一支資料
 * 殘缺的股票」——趨勢因子會拿 0 分，總分掉到 55 分左右而過不了
 * MIN_SCORE。那時 D6/D7 會紅，看起來像「中概股排除規則壞了」，
 * 但實際上排除規則完全正常，只是樁不像真實資料。
 * 這正是上面那段註解警告過的同一種假象，只是換了一個欄位。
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
  /* ── D1/D3/D4/D5/D6 在 2026-11 全部反轉 ──────────────────
     這五條原本驗「中概股被擋在分析之外」。規則撤銷後它們必須改成
     驗「中概股真的被送進分析並出現在結果裡」。

     為什麼不能只是刪掉：
       刪掉之後，「中概股會被納入」這件事就沒有任何測試在守。
       而這正是本次需求最重要的一句話。 */

  await ta('D1 中概股會被送去分析（不再於閘門被擋）', async () => {
    const { analyzed } = await runScreen(['AAPL', 'BABA', 'PDD']);
    assert.deepStrictEqual(analyzed.sort(), ['AAPL', 'BABA', 'PDD'],
      '中概股必須進入分析流程，實際被擋掉了');
  });

  await ta('D2 港股仍不會被送去分析（這是另一條規則，不可一起刪）', async () => {
    const { analyzed } = await runScreen(['AAPL', '0700.HK', '9988.HK']);
    assert.deepStrictEqual(analyzed.sort(), ['AAPL']);
  });

  await ta('D3 stats 回報中概股「納入」數與代碼', async () => {
    const { out } = await runScreen(['AAPL', 'BABA', 'NIO']);
    /*
     * 這裡刻意用 rows 的中概股計數，而不是 requested pool 的 ——
     * 需求要的是「保留其納入篩選與顯示結果」，所以使用者應該看到的是
     * 「結果裡有幾檔中概股」，而不是「我送進來幾檔」。
     *
     * 三檔都通過 Gate（樁是完整合格股），所以結果裡應有 2 檔中概股。
     */
    assert.strictEqual(out.stats.chinaAdr.included, true, '應標示為納入');
    assert.strictEqual(out.stats.chinaAdr.count, 2, `實際 ${out.stats.chinaAdr.count} 檔`);
    assert.deepStrictEqual(out.stats.chinaAdr.symbols.sort(), ['BABA', 'NIO']);
    /* 舊欄位必須消失，否則前端會繼續顯示「已排除中概股 0 檔」。 */
    assert.strictEqual(out.stats.chinaExcluded, undefined, '舊欄位 chinaExcluded 應已移除');
  });

  await ta('D4 stats 仍回報非美股的排除數（母體規則未被破壞）', async () => {
    const { out } = await runScreen(['AAPL', 'BABA', '0700.HK', 'MSFT']);
    assert.strictEqual(out.stats.requestedPool, 4);
    /* 只剩港股被擋：4 進、1 出 → 有效母體 3 檔（含 BABA） */
    assert.strictEqual(out.stats.pool, 3, `有效母體應為 3 檔，實際 ${out.stats.pool}`);
    assert.strictEqual(out.stats.nonUsExcluded.count, 1);
    assert.deepStrictEqual(out.stats.nonUsExcluded.symbols, ['0700.HK']);
  });

  await ta('D5 notes 不再聲稱「已排除中概股」（那句話現在是假的）', async () => {
    const { out } = await runScreen(['AAPL', 'BABA']);
    const joined = out.stats.notes.join(' ');
    assert.ok(!/已排除中概股/.test(joined), `notes 仍聲稱排除中概股：${joined}`);
    /* 也不能出現「0 檔」那種「規則還在但沒命中」的說法 */
    assert.ok(!/中概股\s*0\s*檔/.test(joined), `notes 出現中概股 0 檔：${joined}`);
  });

  await ta('D6 全為中概股時正常產出結果（不再回空清單）', async () => {
    /*
     * 這是舊版 D6 的反轉。舊版驗「全中概股 → 0 檔、不崩潰」。
     * 新版必須驗「全中概股 → 3 檔都通過」，否則就等於中概股仍被擋。
     */
    const { out, analyzed } = await runScreen(['BABA', 'PDD', 'NIO']);
    assert.strictEqual(out.ok, true);
    assert.strictEqual(analyzed.length, 3, `三檔都該被分析，實際 ${analyzed.length}`);
    assert.strictEqual(out.stats.pool, 3);
    assert.strictEqual(out.stats.passed, 3, `三檔都該通過 Gate，實際 ${out.stats.passed}`);
    assert.strictEqual(out.rows.length, 3, `排行榜應有 3 檔，實際 ${out.rows.length}`);
  });

  await ta('D6b 中概股與美股在同一次篩選中一視同仁（不得有隱性降權）', async () => {
    /*
     * 「納入」不等於「形式上放進來、實際上排在最後」。
     * 這條驗的是：中概股與美股用完全相同的樁時，得到的 aiScore 必須相同，
     * 排序只由分數（與同分時的均額、代碼）決定，不含任何「是不是中概股」
     * 的判斷。若哪天有人在排序裡偷偷懲罰中概股，這裡會紅。
     */
    const { out } = await runScreen(['AAPL', 'BABA'], { topN: 2 });
    const scores = out.rows.map((r) => r.aiScore);
    assert.strictEqual(new Set(scores).size, 1,
      `同品質的樁應得到同分，實際 ${JSON.stringify(out.rows.map((r) => [r.symbol, r.aiScore]))}`);
    assert.ok(out.rows.some((r) => r.symbol === 'BABA'), '中概股必須出現在排行榜裡');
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
    assert.strictEqual(analyzed.length, 3, '三檔都該被送去分析');
    assert.strictEqual(out.stats.chinaAdr.count, 0, '這三檔都不是中概股');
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
    assert.strictEqual(r.removedHK.length, 0);
  });

  await ta('D11 中概股在別名表裡也必須能進母體（不再被身分擋下）', async () => {
    /*
     * 這條是舊版 D11 的反轉。
     *
     * 舊版驗「BABA/PDD 在 alias 表但不在母體」，用來證明排除規則生效。
     * 新版要驗的剛好相反：代碼**能不能進母體**現在只取決於兩件事
     * （是不是港股、有沒有重複），與「是不是中概股」無關。
     *
     * 為什麼還要透過 enforceUniverse 走一遍、而不是直接斷言
     * 「pool.all() 應該包含 BABA」：
     *   後者會紅，因為 S&P 500 母體本身就沒有中概股 —— 那是母體的事實，
     *   不是規則的結果。硬要它包含 BABA，等於在要求一個錯的東西。
     *   真正該驗的是「閘門不會因為它是中概股而擋」，所以直接把 BABA
     *   餵進閘門，看它出不出得來。
     */
    const r = pool.enforceUniverse(['BABA', 'PDD', 'NIO', 'BIDU']);
    assert.strictEqual(r.kept.length, 4, `中概股被閘門擋掉了：${JSON.stringify(r)}`);
    assert.strictEqual(r.removedHK.length, 0, '中概股不該被算成非美股');
  });

  await ta('D12 子產業標籤會注入到篩選結果（熱力圖與表格共用同一份分類）', async () => {
    /*
     * 需求要求「資料結構支援板塊 → 主營業務子領域的層級關係」。
     * 這條驗的是資料真的走到了結果列，而不是只存在於 pool 裡。
     * 若哪天有人把 subIndustry 的注入拿掉，子產業欄位會全部變 null，
     * 而篩選、排序、去重都照常運作 —— 也就是說，沒有這條測試時，
     * 整個子領域功能可以靜默消失。
     */
    const { out } = await runScreen(['AAPL', 'JPM', 'XOM'], { topN: 3 });
    for (const r of out.rows) {
      assert.ok(r.subIndustry, `${r.symbol} 缺子產業中文標籤`);
      assert.ok(r.subIndustryEn, `${r.symbol} 缺子產業英文原名`);
      assert.ok(r.subIndustryKey, `${r.symbol} 缺子產業鍵`);
      assert.ok(r.sectorKey, `${r.symbol} 缺版塊鍵（熱力圖要用它對應顏色）`);
    }
    /* 覆蓋率必須 100%：這三檔都在母體裡，沒有理由缺分類 */
    assert.strictEqual(out.stats.sectorDiversify.subIndustryCoverageRate, 100,
      `子產業覆蓋率 ${out.stats.sectorDiversify.subIndustryCoverageRate}%，應為 100%`);
  });

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
  if (fail) {
    failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
    process.exit(1);
  }
})();
