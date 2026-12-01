#!/usr/bin/env node
'use strict';

/**
 * Gate 與五因子評分 — 單元測試（全離線、零依賴）
 *
 * 為什麼這一支必須存在，而整合測試不足以取代它：
 *   整合測試問的是「整條線串起來了嗎」，它會刻意用**合格**的資料
 *   讓流程跑得通。但 Gate 的價值全在**不合格的那一側**：
 *   差一根 K 線、差一分錢、差 0.1% 振幅 —— 這些邊界只有專門餵
 *   不合格資料才驗得到。
 *
 * 這一支的每個斷言都同時檢查兩件事：
 *   ① 結論（pass 或 reject）
 *   ② **歸因**（哪一個 code 觸發）
 *
 * 為什麼歸因同等重要：
 *   Gate 是 fail-closed 的，所以「缺值」與「數值太低」都會被淘汰。
 *   只斷言「被淘汰」的話，`isFinite(null) === true` 這種 bug 永遠
 *   抓不到 —— 缺值的股票走進「數值太低」分支，結論碰巧一樣。
 *   但漏斗統計是拿 code 做分佈的，歸因錯了，門檻該往哪調就無從判斷。
 *
 * 每個「應該通過」的斷言旁邊都有一個「只差一項」的對照，
 * 否則「全部通過」的實作也會讓測試全綠。
 */

const assert = require('assert');
const gate = require('../lib/gate');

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

/**
 * 一檔「剛好通過所有門檻」的股票。
 *
 * 每個數值都貼著門檻下限設定，這樣任何一項「只差一點」的變體
 * 都能用同一個基底 + 單一覆寫表達。若基底設得遠高於門檻，
 * 測試就得同時改好幾個欄位才測得到邊界，容易改錯而測到別的東西。
 *
 *   價格   $100          （門檻 $5）
 *   avgVol 2,000 萬股    （門檻 100 萬股）
 *   ADTV   $20 億        （門檻 $5,000 萬）
 *   ADR    3.0%          （門檻 2.5%）
 *   bars   500           （門檻 250）
 *   ATR    2%            （上限 8%）
 */
function mkRow(over = {}) {
  return Object.assign({
    symbol: 'TEST',
    price: 100,
    avgVol: 2e7,
    adrPct: 3.0,
    atrPct: 2.0,
    rvol: 3.0,
    distMa20Atr: 0.1,
    ret63: 0.1,
    bars: 500,
    gaps60: 0,
    lastBarOpen: false,
    /*
     * 買區的「結構正確」基準：停損嚴格低於下緣、目標嚴格高於上緣。
     * J 段（ATR 退化與買區坍塌）會逐項破壞其中一個條件來看是否被擋，
     * 所以基準必須先是一個合法區間，否則對照組不成立。
     */
    zoneLower: 95,
    zoneUpper: 98,
    zoneStop: 92,
    zoneTarget: 108,
    /*
     * VCP 收窄與逼近新高速度 —— 2026-11 取代 pctAbove52wLow /
     * pctFrom52wHigh 的新趨勢因子材料。
     *
     * 為什麼基準要給「理想值」（tightening 1、收斂 +8）：
     *   H2 是「滿分情境接近 100」的測試，它需要一個所有因子都拿滿的
     *   基準列。若這裡給 null，趨勢因子的 15 分會拿不到，H2 就無法
     *   驗證「權重總和 100 且能真的達到」。
     *   各因子缺值的行為由 H6/H7 單獨測試。
     */
    vcpTightening: 1,
    vcpPairs: 3,
    vcpFallback: false,
    vcpRangePct: 8,
    highConvPct: 8,
    stage2: {
      aboveMa50: true, aboveMa150: true, aboveMa200: true,
      ma150AboveMa200: true, ma50AboveLong: true, ma200Rising: true,
      pctFrom52wHigh: 4, pctAbove52wLow: 45,
    },
  }, over);
}

/** 取得 gate 結果的 code 集合（排序後，方便 deepStrictEqual） */
function codesOf(row, opts) {
  return gate.gate(row, opts).codes.slice().sort();
}

console.log('\n=== Gate：基本通過與否 ===\n');

t('A1 合格的股票會通過，且不產生任何淘汰代碼', () => {
  const r = gate.gate(mkRow());
  assert.strictEqual(r.pass, true, `應通過，卻被 ${r.codes.join(',')} 擋下`);
  assert.deepStrictEqual(r.codes, [], '通過時不該留下任何代碼');
  assert.deepStrictEqual(r.reasons, [], '通過時不該有理由');
});

console.log('\n=== Gate G1：K 線根數 ===\n');

t('B1 249 根被淘汰（邊界下緣）', () => {
  assert.deepStrictEqual(codesOf(mkRow({ bars: 249 })), ['bars']);
});

t('B2 250 根通過（邊界本身算通過）', () => {
  assert.strictEqual(gate.gate(mkRow({ bars: 250 })).pass, true);
});

t('B3 缺 K 線根數記為 noBars，不是 bars', () => {
  /*
   * 這是 `isFinite(null) === true` 的具體防線。
   * 若實作寫成 `if (!isFinite(bars)) fail('noBars')`，null 會落到
   * `bars < 250`（null < 250 也是 true），於是 code 變成 'bars' ——
   * 結論對、歸因錯，漏斗上「資料源沒回欄位」與「股票歷史太短」
   * 混成一格，門檻該往哪調就無從判斷。
   */
  assert.deepStrictEqual(codesOf(mkRow({ bars: null })), ['noBars']);
  assert.deepStrictEqual(codesOf(mkRow({ bars: undefined })), ['noBars']);
});

console.log('\n=== Gate G2/G3：缺值與未完成 K 線 ===\n');

t('C1 缺值 1 根可接受，2 根淘汰', () => {
  assert.strictEqual(gate.gate(mkRow({ gaps60: 1 })).pass, true);
  assert.deepStrictEqual(codesOf(mkRow({ gaps60: 2 })), ['gaps']);
});

t('C2 未收盤的當日 K 線一律淘汰（指標不可重現）', () => {
  assert.deepStrictEqual(codesOf(mkRow({ lastBarOpen: true })), ['openBar']);
});

console.log('\n=== Gate G4：價格 ===\n');

t('D1 $4.99 被淘汰，$5.00 通過（邊界精確）', () => {
  assert.deepStrictEqual(codesOf(mkRow({ price: 4.99 })), ['price']);
  assert.strictEqual(gate.gate(mkRow({ price: 5 })).pass, true);
});

t('D2 缺價格記為 noPrice，不是 price', () => {
  assert.deepStrictEqual(codesOf(mkRow({ price: null })), ['noPrice']);
});

console.log('\n=== Gate G5/G6：流動性（fail-closed 的核心）===\n');

t('E1 缺均量時只記 noAdtv（不重複記 avgVol / noAdr）', () => {
  /*
   * 為什麼要斷言「只有一個代碼」而不是「包含 noAdtv」：
   *   同一檔股票在 byCode 裡被計三次，會讓淘汰原因分佈的總和
   *   超過實際淘汰數，於是「哪一關最常擋人」的判讀被稀釋。
   *   缺值只該記在**最上游**那一關，因為那才是根因。
   */
  const codes = codesOf(mkRow({ avgVol: null }));
  assert.deepStrictEqual(codes, ['noAdtv'],
    `只該記 noAdtv，實際記了 ${codes.join(',')}`);
});

t('E2 ADTV 邊界：$50M 通過，$49.99M 淘汰', () => {
  // avgVol × price = 均額。用價格控制金額，保持股數在門檻之上
  const at50m = mkRow({ price: 100, avgVol: 500000 });      // $50M，但股數 50 萬 < 100 萬
  const r = gate.gate(at50m);
  // 股數不足會另外觸發 avgVol，這裡只確認金額那一關過了
  assert.ok(!r.codes.includes('adtv'), `$50M 不該觸發 adtv，實際 ${r.codes.join(',')}`);

  const below = mkRow({ price: 100, avgVol: 499000 });      // $49.9M
  assert.ok(gate.gate(below).codes.includes('adtv'),
    `$49.9M 應觸發 adtv，實際 ${gate.gate(below).codes.join(',')}`);
});

t('E3 G6 已移除：低股數但高均額的標的不再被剔除', () => {
  /*
   * 這條原本測「100 萬股通過、99.9 萬股淘汰」。
   *
   * ── 為什麼測試改成相反斷言（2026-12）──────────────────
   * G6 是**股數**門檻，與價格成反比，等於假設所有股票價格相同。
   * 實測被它誤擋的標的：
   *   AXON   89 萬股 × $497  = $444M 均額（G5 門檻的 8.9 倍）
   *   RHM.DE 53 萬股 × $1007 = $534M 均額（G5 門檻的 10.7 倍）
   * 兩者流動性都遠超 $50M，卻因為股數不到 100 萬被剔除。
   * G5 的均額門檻已完整覆蓋流動性，G6 是重複且口徑錯誤的約束。
   *
   * 現在的正確行為：股數少於 100 萬但均額足夠 → **通過**。
   * 這裡刻意留著 99.9 萬股這個數字，用同一個輸入見證行為改變，
   * 而不是把測試刪掉——刪掉就沒有人知道這條規則曾經存在、為何消失。
   */
  const okRow = mkRow({ price: 100, avgVol: 1e6 });         // ADTV $100M
  assert.strictEqual(gate.gate(okRow).pass, true);

  const low = mkRow({ price: 100, avgVol: 999000 });        // ADTV $99.9M，股數不足 100 萬
  assert.deepStrictEqual(codesOf(low), [],
    `股數不再是門檻，應無任何 code 被觸發，實際 ${codesOf(low).join(',')}`);

  /* 反向對照：真正該擋的是「均額不足」，與股數無關 */
  const thin = mkRow({ price: 100, avgVol: 400000 });       // ADTV $40M < $50M
  assert.deepStrictEqual(codesOf(thin), ['adtv']);

  /* 高價低股數：$1000 × 6 萬股 = $60M，舊規則會擋，現在應通過 */
  const highPriced = mkRow({ price: 1000, avgVol: 60000 });
  assert.strictEqual(gate.gate(highPriced).pass, true,
    '高價低股數但均額足夠，不應被股數門檻剔除');
});

console.log('\n=== Gate G7/G8：振幅與波動 ===\n');

t('F1 振幅 2.4% 淘汰，2.6% 通過（邊界 2.5%）', () => {
  assert.deepStrictEqual(codesOf(mkRow({ adrPct: 2.4 })), ['adr']);
  assert.strictEqual(gate.gate(mkRow({ adrPct: 2.6 })).pass, true);
});

t('F2 有量但缺振幅時記 noAdr（真正的根因）', () => {
  /*
   * 與 E1 對照：同樣是缺值，但這裡量是有的，
   * 所以「缺振幅」就是唯一且真正的根因，必須記下來。
   */
  assert.deepStrictEqual(codesOf(mkRow({ adrPct: null })), ['noAdr']);
});

t('F3 ATR 8% 通過，8.1% 淘汰（上限）', () => {
  assert.strictEqual(gate.gate(mkRow({ atrPct: 8 })).pass, true);
  assert.deepStrictEqual(codesOf(mkRow({ atrPct: 8.1 })), ['atrPct']);
});

console.log('\n=== Gate G9：Stage 2 趨勢結構 ===\n');

t('G1 六條均線條件全部必要（逐條失效都會被擋）', () => {
  /*
   * 為什麼要逐條測而不是只測一條：
   *   只測 aboveMa200 的話，實作把其餘五條刪掉測試仍然全綠 ——
   *   而「價格站上 200 日均線但 50 日在長期均線之下」正是最該
   *   被擋的型態（下跌中的反彈）。
   */
  const keys = ['aboveMa50', 'aboveMa150', 'aboveMa200', 'ma150AboveMa200', 'ma50AboveLong', 'ma200Rising'];
  for (const k of keys) {
    const row = mkRow();
    row.stage2 = Object.assign({}, row.stage2, { [k]: false });
    const codes = gate.gate(row).codes;
    assert.ok(codes.includes('stage2'), `${k}=false 未被擋下（codes=${codes.join(',')}）`);
  }
});

t('G2 缺 stage2 記為 noStage，不是 stage2', () => {
  assert.deepStrictEqual(codesOf(mkRow({ stage2: null })), ['noStage']);
});

console.log('\n=== 五因子評分 ===\n');

t('H1 各項缺值給 0 分（不是中間分）', () => {
  /*
   * 缺資料代表無法判斷。給中間分等於假裝「它還不錯」，
   * 會讓缺資料的股票浮到中段，而那些正是最不該被推薦的。
   */
  const s = gate.score(mkRow({ avgVol: null, rvol: null, distMa20Atr: null }), { rsPct: null });
  const byKey = Object.fromEntries(s.detail.map((d) => [d.key, d]));
  assert.strictEqual(byKey.liquidity.score, 0, '缺均額的流動性應為 0 分');
  assert.strictEqual(byKey.volume.score, 0, '缺 RVOL 的量能應為 0 分');
  assert.strictEqual(byKey.entry.score, 0, '缺均線的進場位置應為 0 分');
  assert.strictEqual(byKey.rs.score, 0, '缺報酬的 RS 應為 0 分');
});

t('H2 滿分情境接近 100（權重總和正確）', () => {
  const s = gate.score(mkRow({ rvol: 3, distMa20Atr: 0, ret63: 0.5 }), { rsPct: 100 });
  assert.ok(s.score > 95, `滿分情境應接近 100，實際 ${s.score}`);
  const sum = s.detail.reduce((a, d) => a + d.max, 0);
  assert.strictEqual(sum, 100, `權重總和應為 100，實際 ${sum}`);
});

t('H3 RS 百分位線性對應權重（50 分位 → 15 分）', () => {
  const s = gate.score(mkRow(), { rsPct: 50 });
  const rs = s.detail.find((d) => d.key === 'rs');
  assert.strictEqual(rs.score, 15, `50 百分位應得 30 的一半即 15，實際 ${rs.score}`);
});

t('H4 極端量（RVOL > 5）反而扣分，但不會歸零', () => {
  /*
   * 極端量通常伴隨事件（財報、併購、指數調整），事件日的走勢
   * 在次日極易反向。所以「量很大」不等於「更好」。
   * 但也不能歸零 —— 那會與「完全沒量」同分，掩蓋了「它有量、只是時機不對」。
   */
  const volOf = (rvol) => gate.score(mkRow({ rvol }), { rsPct: 50 })
    .detail.find((d) => d.key === 'volume').score;

  assert.strictEqual(volOf(3), 20, 'RVOL 3 倍應拿滿分 20');
  const extreme = volOf(8);
  assert.ok(extreme < 20, `RVOL 8 倍應低於滿分，實際 ${extreme}`);
  assert.ok(extreme >= 10, `RVOL 8 倍的衰減應有下限（不低於 50%），實際 ${extreme}`);
  assert.ok(volOf(8) <= volOf(5), 'RVOL 越大不該越高分');
});

t('H5 進場位置不再對稱：貼近均線最高，跌破均線與追高都不好', () => {
  /*
   * ── 為什麼這條從「絕對值」改成「不對稱」 ──────────────────
   *
   * 舊版斷言 entryOf(0.2) === entryOf(-0.2)，理由是「上下兩側同距離
   * 應該同分」。但那個對稱性是**錯的**，而且是本系統的一個策略矛盾：
   *
   *   站上均線 0.2 ATR  → 貼著支撐的強勢股（好）
   *   跌破均線 0.2 ATR  → 剛剛失守的股票（壞）
   *
   * 兩者的後續期望值不同，同分等於放棄區分。舊版之所以那樣寫，
   * 是因為它把「距均線的絕對距離」當成「追高程度」，但那混淆了
   * 「上方偏離」與「下方偏離」——前者是追高風險，後者是趨勢轉壞。
   *
   * 新規則（見 gate.js 的說明）：
   *   · |dist| ≤ 1.5 ATR  → 0.75–1.0（回檔型最佳）
   *   · 1.5–3 ATR        → 0.5–0.75（突破型可接受，不再直接歸零）
   *   · 3–5 ATR          → 0.2–0.5（追高）
   *   · > 5 ATR          → 0
   *   · 跌破均線          → 上限 0.3（趨勢可能已壞）
   *
   * 這也修正了「最強勢的股票被扣分」的問題：一檔剛從整理突破、
   * 離 20 日線 2 ATR 的股票，在舊公式下拿 0 分，現在拿約 0.67。
   */
  const entryOf = (d) => gate.score(mkRow({ distMa20Atr: d }), { rsPct: 50 })
    .detail.find((x) => x.key === 'entry').score;

  assert.ok(entryOf(0.2) > entryOf(-0.2),
    `站上均線應高於跌破均線（前者是強勢，後者是轉壞）：${entryOf(0.2)} vs ${entryOf(-0.2)}`);
  assert.ok(entryOf(0.2) > entryOf(2.5), '貼近均線應高於偏離均線');
  assert.ok(entryOf(2.0) > 0,
    `偏離 2 ATR 不該歸零（剛突破的股票離均線 2 ATR 是正常的）：實際 ${entryOf(2.0)}`);
  assert.ok(entryOf(-1) <= 4.5,
    `跌破均線 1 ATR 應被壓低（上限 0.3 × 15 = 4.5）：實際 ${entryOf(-1)}`);
  assert.ok(entryOf(-4) < entryOf(-1), '跌破越多應該越低分');
  assert.ok(entryOf(6) === 0, '偏離 6 ATR 應為 0 分（明顯追高）');
});

t('H6 趨勢因子用 VCP 收窄，不再用 52 週區間（會分歧）', () => {
  /*
   * 為什麼要有這一條：舊趨勢因子用 pctAbove52wLow / pctFrom52wHigh，
   * 而通過 Stage 2 的股票幾乎必然同時滿足這兩條（實測 25 檔平均
   * 14.4/15、標準差 1.08、得分率 96%）—— 它對「哪檔更好」毫無區辨力。
   *
   * 新因子用 VCP 收窄（回檔是否逐次變淺）與逼近新高速度，
   * 兩者都必然分歧。這條測試釘住「同樣通過 Stage 2、但 VCP 不同的
   * 兩檔股票，趨勢分數必須不同」。
   */
  const trendOf = (over) => gate.score(mkRow(over), { rsPct: 50 })
    .detail.find((d) => d.key === 'trend').score;

  const tight = trendOf({ vcpTightening: 1, highConvPct: 8 });
  const loose = trendOf({ vcpTightening: 0, highConvPct: -8 });

  /*
   * 這裡原本寫死 `assert.strictEqual(tight, 15)`。2026-12 把
   * WEIGHTS.trend 從 15 調到 25 之後它就紅了——但紅的原因不是
   * 趨勢因子壞了，是斷言把「權重」與「因子行為」綁在一起了。
   *
   * 改成從模組讀權重：這個測試要驗的本來就是
   * 「滿分時拿到全部權重」，而「權重是多少」是另一個問題
   * （屬於 RS 那條 C1 測試與 WEIGHTS 註解的範疇）。
   * 硬編碼的斷言會在每次調權重時假失敗，久了就會被當成雜訊忽略——
   * 那比沒有測試更糟。
   */
  const W = gate.WEIGHTS.trend;
  assert.strictEqual(tight, W, `理想 VCP 應拿滿 trend 的全部權重 ${W} 分，實際 ${tight}`);
  assert.strictEqual(loose, 0, `無收窄且遠離新高應拿 0 分，實際 ${loose}`);
  assert.ok(tight - loose >= W * (2 / 3),
    `VCP 差異應造成明顯分數差異（≥ ${(W * 2 / 3).toFixed(1)} 分），實際 ${tight - loose}`);

  /*
   * 關鍵回歸保護：舊版的兩個 52 週欄位**不得**再影響趨勢分數。
   * 若有人把舊公式加回來，這條會紅。
   */
  const withOld = trendOf({ pctFrom52wHigh: 4, pctAbove52wLow: 45, vcpTightening: 0, highConvPct: -8 });
  assert.strictEqual(withOld, 0,
    '52 週區間欄位不應再影響趨勢分數（53 週高低已被 Gate 的 G9 涵蓋）');
});

t('H7 趨勢因子缺值時給 0 分，不是給中間分', () => {
  /*
   * 缺資料代表無從判斷。給中間分等於假裝「它還不錯」，
   * 那會讓資料缺漏的股票排在有完整資料的股票前面。
   * 這與本檔其他因子的缺值策略一致。
   */
  const trendOf = (over) => gate.score(mkRow(over), { rsPct: 50 })
    .detail.find((d) => d.key === 'trend').score;

  assert.strictEqual(trendOf({ vcpTightening: null, highConvPct: null }), 0,
    '兩項都缺值應為 0 分');
  assert.ok(trendOf({ vcpTightening: null, highConvPct: 8 }) > 0,
    '只有 VCP 缺值時，逼近新高仍應給分');
});

console.log('\n=== 選項解析：布林參數 ===\n');

t('I1 布林參數接受真 boolean / 字串 / 數字，三種型別都正確', () => {
  /*
   * 這個函式同時服務 HTTP query（值一定是字串）與程式內部呼叫
   * （值可能是真正的 boolean）。舊寫法 `q.x === '1' || q.x === 'true'`
   * 對 '1' 正確，但對 `true` 會得到 false —— 也就是程式內部
   * 想「開啟」的功能被靜默關閉，而 HTTP 路徑完全正常。
   * 那是最難察覺的一種錯：只有非字串呼叫端受影響。
   */
  const screener = require('../lib/screener');
  const check = (input, expected, label) => {
    const got = screener.normalizeOptions({ diversifySector: input }).opts.diversifySector;
    assert.strictEqual(got, expected, `${label}：應為 ${expected}，實際 ${got}`);
  };
  check(true, true, '真 boolean true');
  check(false, false, '真 boolean false');
  check('1', true, '字串 "1"');
  check('true', true, '字串 "true"');
  check('0', false, '字串 "0"');
  check('false', false, '字串 "false"');
  check(1, true, '數字 1');
  check(0, false, '數字 0');
});

t('I2 無法辨識的布林字串不覆寫預設值（不是默默當成 false）', () => {
  /*
   * 為什麼「無法辨識」不能當成 false：
   *   `diversifySector=maybe` 是使用者或呼叫端的筆誤。
   *   當成 false 會**關掉一個安全機制**（風險去重），而使用者
   *   以為自己只是填錯一個無關緊要的參數。
   *   保留預設值（開啟）才是安全的方向。
   */
  const screener = require('../lib/screener');
  const got = screener.normalizeOptions({ diversifySector: 'maybe' }).opts.diversifySector;
  assert.strictEqual(got, screener.DEFAULTS.diversifySector,
    `無法辨識的值應保留預設（${screener.DEFAULTS.diversifySector}），實際 ${got}`);
});

/* ============================================================
   J. ATR 退化與買區坍塌（SSNLF 事故的回歸鎖）
   ------------------------------------------------------------
   背景：2026-11-27 的快照出現一列
     SSNLF / atrPct 0 / distAtr -21,554,244.18 / verdict 偏多，等回檔
   根因是 ATR 被算成 6.03e-9（OTC 零成交股的浮點噪音），
   而 Gate 只有 ATR 上限、沒有下限，於是：
     · atrPct 顯示 0.00（四捨五入掩蓋了異常）
     · distAtr = (65.21-65.34)/6.03e-9 放大成千萬級
     · zoneStop 等於 zoneLower、zoneTarget 等於 zoneUpper
       → 區間坍縮成一個點，卻仍算得出 rrRatio = 0.13
   整條鏈沒有任何一關攔下它。
   ============================================================ */

t('J1 ATR 趨近於零（退化）必須被擋下，且歸因是 atrDegenerate', () => {
  /*
   * 0.00000001 就是 SSNLF 的實際值（ATR/price*100）。
   * 這個值以前完全合法：`atr > 0` 成立、`atrPct > 8` 不成立。
   * 現在必須 fail-closed，而且 code 不能混進 'atrPct'（那是「太大」）。
   */
  const codes = codesOf(mkRow({ atrPct: 0.00000001 }));
  assert.ok(codes.includes('atrDegenerate'),
    `ATR 退化未被攔下，codes=${JSON.stringify(codes)}`);
  assert.ok(!codes.includes('atrPct'),
    '退化不應歸因為 atrPct（那是波動「過大」的 code），否則漏斗判讀會失真');
});

t('J2 ATR 下限的邊界：0.29 擋、0.31 放行（門檻 0.3）', () => {
  // 兩側都要測，否則「全部擋下」的實作也會讓 J1 綠
  assert.ok(codesOf(mkRow({ atrPct: 0.29 })).includes('atrDegenerate'),
    '0.29% 應低於下限而被擋');
  assert.ok(!codesOf(mkRow({ atrPct: 0.31 })).includes('atrDegenerate'),
    '0.31% 應高於下限而放行（不可誤殺低波動的正常股）');
});

t('J3 atrPct 為 null 時不記 atrDegenerate（缺值 ≠ 退化）', () => {
  /*
   * 兩者的處置都是淘汰，但原因完全不同：
   *   null      → 資料源沒給，該去查上游
   *   退化      → 上游給了，但這個標的沒有波動
   * 混成一格就無從判斷要修資料還是修門檻。
   */
  const codes = codesOf(mkRow({ atrPct: null }));
  assert.ok(!codes.includes('atrDegenerate'),
    'atrPct 缺值不應被標成「退化」——那是資料缺漏，不是數值異常');
});

t('J4 停損等於買區下緣 → zoneCollapsed（一進場即觸及停損）', () => {
  const codes = codesOf(mkRow({ zoneLower: 64.23, zoneStop: 64.23 }));
  assert.ok(codes.includes('zoneCollapsed'),
    `停損與買區下緣重合未被攔下，codes=${JSON.stringify(codes)}`);
});

t('J5 目標價等於買區上緣 → zoneCollapsed（區間無延伸空間）', () => {
  const codes = codesOf(mkRow({ zoneTarget: 65.34, zoneUpper: 65.34 }));
  assert.ok(codes.includes('zoneCollapsed'),
    `目標價與買區上緣重合未被攔下，codes=${JSON.stringify(codes)}`);
});

t('J6 買區上下緣相等 → zoneCollapsed（區間坍縮成一個點）', () => {
  const codes = codesOf(mkRow({ zoneLower: 65.0, zoneUpper: 65.0 }));
  assert.ok(codes.includes('zoneCollapsed'),
    `上下緣相等未被攔下，codes=${JSON.stringify(codes)}`);
});

t('J7 結構正常的買區不得被誤殺（下限與坍塌檢查的對照組）', () => {
  /*
   * 這一條是 J4–J6 的對照：若實作寫成「只要 stop <= lower 就擋」，
   * 而正常情況下 stop **本來就該**低於 lower，那所有股票都會被淘汰。
   * 必須確認一個結構正確的買區仍然通過。
   */
  const g = gate.gate(mkRow({
    zoneLower: 64.23, zoneUpper: 65.34, zoneStop: 62.5, zoneTarget: 68.0,
  }));
  assert.deepStrictEqual(g.codes, [], `正常買區被誤殺：${JSON.stringify(g.codes)}`);
});

/* ============================================================
 * 成本門檻 costGate
 *
 * 這一組的寫法和其他組不同：其他組斷言「結論對不對」，
 * 這一組斷言「**代數恆等式成不成立**」。
 *
 * 為什麼：costGate 的核心是一個可以化簡的式子。化簡錯了，
 * 在單一標的上仍可能給出「看起來合理」的數字（這就是初版
 * 三個 bug 全部活下來的原因）。所以驗收必須包含**不變量**——
 * 換一個不會改變答案的輸入，答案必須一格都不動；
 * 換一個會改變答案的輸入，答案必須往正確方向動。
 *
 * 初版實際寫錯、且被這一組抓到的三處：
 *   ① 可用 edge 寫成 ε，漏乘 p₀  ⇒ 低 p₀ 的標的 margin 虛高（CBOE 3.6→1.9）
 *   ② requiredPp 分母用 span 對、但 margin 用 tolPp/requiredPp
 *      與 ① 同源：等於假設 p₀=1
 *   ③ criticalStopDollars 寫成 (c)/(ε)，得 0.05 —— 一個沒有單位的純數
 * ============================================================ */

// 文件 §2.6-13 的四檔實測值。costPS 固定 $0.07/股（未查證的那個數）。
const COST_CASES = [
  { name: 'CBOE',    price: 400.75, stop: 388.05, target: 426.10, docMargin: 3.63 },
  { name: 'Agilent', price: 181.25, stop: 176.04, target: 188.99, docMargin: 1.49 },
  { name: 'GILD',    price: 175.06, stop: 170.16, target: 179.68, docMargin: 1.40 },
  { name: 'EW',      price: 106.00, stop: 102.76, target: 108.00, docMargin: 0.93 },
];

t('K1 四檔 margin 必須復現文件值（$0.07/股）', () => {
  for (const c of COST_CASES) {
    const r = gate.costGate({ price: c.price, stop: c.stop, target: c.target, costPS: 0.07 });
    assert.ok(r, `${c.name} 回傳 null`);
    assert.ok(Math.abs(r.margin - c.docMargin) < 0.005,
      `${c.name} margin=${r.margin}，文件值 ${c.docMargin}`);
  }
});

t('K2 可用 edge 必須是 ε·p₀，不是 ε 本身', () => {
  /*
   * 這一條專門抓初版 bug ①。若實作把可用 edge 當成常數 2pp，
   * 四檔的 availablePp 會全部等於 2.0000 —— 一個換標的不變的數字，
   * 那它就不是量測，是定義。
   */
  const vals = COST_CASES.map((c) => {
    const r = gate.costGate({ price: c.price, stop: c.stop, target: c.target, costPS: 0.07 });
    return r.availablePp;
  });
  assert.strictEqual(new Set(vals.map((v) => v.toFixed(3))).size, 4,
    `四檔可用 edge 出現重複值 ${JSON.stringify(vals)}，疑似寫成常數 ε`);
  for (const c of COST_CASES) {
    const r = gate.costGate({ price: c.price, stop: c.stop, target: c.target, costPS: 0.07 });
    const expect = 0.02 * r.p0 * 100;
    // 容差配合回傳值四捨五入（availablePp 到小數 4 位、p0 到 6 位）
    assert.ok(Math.abs(r.availablePp - expect) < 1e-4,
      `${c.name} availablePp=${r.availablePp} 應為 ε·p₀·100=${expect}`);
  }
});

t('K3 臨界停損必須是美元（F$/ε），不是無單位的比率', () => {
  /*
   * 初版 bug ③ 的指紋就是「不管股價多少都得到 0.05」。
   * 真正的臨界值必須隨 F$ 線性放大：$0.07/2% = $3.50、$0.14/2% = $7.00。
   */
  const a = gate.costGate({ price: 100, stop: 95, target: 110, costPS: 0.07 });
  const b = gate.costGate({ price: 100, stop: 95, target: 110, costPS: 0.14 });
  assert.ok(Math.abs(a.criticalStopDollars - 3.5) < 1e-9,
    `$0.07/股下臨界停損=${a.criticalStopDollars}，應為 3.50`);
  assert.ok(Math.abs(b.criticalStopDollars - 7.0) < 1e-9,
    `$0.14/股下臨界停損=${b.criticalStopDollars}，應為 7.00（須隨 F$ 線性放大）`);
  // 且它與這筆交易的幾何完全無關（只依賴 F$ 與 ε）
  const c = gate.costGate({ price: 500, stop: 400, target: 700, costPS: 0.07 });
  assert.ok(Math.abs(c.criticalStopDollars - a.criticalStopDollars) < 1e-9,
    '臨界停損被交易幾何污染了，它應該只由 F$ 與 ε 決定');
});

t('K4 不變量：拉遠目標不改變 margin（b 在分子分母精確相消）', () => {
  /*
   * 這是整套化簡最反直覺、也最容易被「優化」掉的一條。
   * 拉遠目標讓 requiredPp 變小，會讓人以為 margin 變好；
   * 但可用 edge 的分子 a 沒動、分母 (a+b) 一起變大，兩者相消。
   * 若實作把 margin 寫成「可用 ÷ 所需」而其中一邊漏了 (a+b)，這一條必紅。
   */
  const margins = [426.10, 438.78, 451.45].map((target) => {
    const r = gate.costGate({ price: 400.75, stop: 388.05, target, costPS: 0.07 });
    return r.margin;
  });
  const spread = Math.max(...margins) - Math.min(...margins);
  assert.ok(spread < 1e-3,
    `拉遠目標後 margin 變動了 ${spread.toFixed(6)}（值 ${JSON.stringify(margins)}），b 未正確相消`);
});

t('K5 不變量：bp 與 costPS 兩種輸入必須等價', () => {
  for (const c of COST_CASES) {
    const bp = (0.07 / c.price) * 10000;
    const r1 = gate.costGate({ price: c.price, stop: c.stop, target: c.target, costPS: 0.07 });
    const r2 = gate.costGate({ price: c.price, stop: c.stop, target: c.target, costBp: bp });
    assert.ok(Math.abs(r1.margin - r2.margin) < 1e-3,
      `${c.name} costPS 與 ${bp.toFixed(2)}bp 不等價：${r1.margin} vs ${r2.margin}`);
  }
});

t('K6 固定每股美元時高價股佔優；固定 bp 時股價完全消掉', () => {
  /*
   * 這一條原本被我寫成「固定 10bp 下 margin 應隨股價遞增」——**那是錯的**，
   * 而且測試紅了才發現。原因在代數裡：
   *
   *   固定 F$（每股美元）：margin = ε·a$ / F$ ，a$ = 停損% × S ⇒ 隨 S 線性放大。
   *   固定 bp（比例）：     margin = ε·(停損%·S) / (c·S) = ε·停損% / c ⇒ S 精確消掉。
   *
   * 所以「篩選器偏好高價股」**只在成本以每股美元計價時成立**。
   * 若成本是純比例（無最低手續費），高價股沒有任何優勢。
   * 這是兩種計價模型的實質差異，不是誤差——把它寫進測試，免得日後被
   * 「簡化」成單一模型。
   */
  const stopPct = 0.0306;
  const at = (price, extra) => gate.costGate({
    price, stop: price * (1 - stopPct), target: price * 1.03, ...extra,
  }).margin;

  // ① 固定 $0.07/股：必須嚴格遞增（文件附帶發現五的 $80/$106/$300 表）
  const fixedPS = [80, 106, 300].map((p) => at(p, { costPS: 0.07 }));
  assert.ok(fixedPS[0] < fixedPS[1] && fixedPS[1] < fixedPS[2],
    `固定 F$ 下 margin 未隨股價遞增：${JSON.stringify(fixedPS)}`);
  assert.ok(Math.abs(fixedPS[1] - 0.9267) < 0.001,
    `$106 的 margin=${fixedPS[1]}，文件值 0.93`);

  // ② 固定 10bp：三者必須完全相同（S 精確消項）
  const fixedBp = [80, 106, 300].map((p) => at(p, { costBp: 10 }));
  const spread = Math.max(...fixedBp) - Math.min(...fixedBp);
  assert.ok(spread < 1e-9,
    `固定 bp 下 margin 隨股價變動了 ${spread}（值 ${JSON.stringify(fixedBp)}），S 未消項`);
});

t('K6b 固定 bp 時 margin 只由停損百分比與 bp 決定', () => {
  /*
   * 接 K6 ②：`margin = 0.02 × 停損% ÷ (bp/10000)`。
   * 這個式子裡沒有 S、沒有 R、沒有目標 —— 所以換股價、拉遠目標都不動它。
   * 用三個價格差三個數量級的標的驗證同一條式子成立。
   */
  const costBp = 10;
  const c = costBp / 10000;
  for (const [price, stopPct] of [[400.75, 0.0317], [33.33, 0.05], [1234.5, 0.008]]) {
    const r = gate.costGate({
      price,
      stop: price * (1 - stopPct),
      target: price * 1.2,
      costBp,
    });
    const expect = (0.02 * stopPct) / c;
    assert.ok(Math.abs(r.margin - expect) / expect < 0.005,
      `$${price} 停損 ${(stopPct * 100).toFixed(2)}% 的 margin=${r.margin}`
      + `，應為 ε·停損%/c=${expect.toFixed(4)}`);
  }
});

t('K7 maxCostPS 必須等於 ε·a$（可向券商核對的那個數）', () => {
  for (const c of COST_CASES) {
    const r = gate.costGate({ price: c.price, stop: c.stop, target: c.target, costPS: 0.07 });
    assert.ok(Math.abs(r.maxCostPS - 0.02 * r.a) < 1e-6,
      `${c.name} maxCostPS=${r.maxCostPS} 應為 0.02×${r.a}`);
  }
  const ew = gate.costGate({ price: 106, stop: 102.76, target: 108, costPS: 0.07 });
  assert.ok(Math.abs(ew.maxCostPS - 0.0648) < 1e-4,
    `EW 可承受成本=${ew.maxCostPS}，文件值 0.065`);
});

t('K8 pass 判準：margin ≥ 1，且與 margin 同向', () => {
  for (const c of COST_CASES) {
    const r = gate.costGate({ price: c.price, stop: c.stop, target: c.target, costPS: 0.07 });
    assert.strictEqual(r.pass, r.margin >= 1, `${c.name} pass 與 margin 不一致`);
  }
  // EW 是四檔唯一不過的（0.93），其餘三檔過
  const passes = COST_CASES.map((c) => gate.costGate({
    price: c.price, stop: c.stop, target: c.target, costPS: 0.07,
  }).pass);
  assert.deepStrictEqual(passes, [true, true, true, false],
    `判定序列=${JSON.stringify(passes)}，應為 [過,過,過,不過]`);
});

t('K9 成本門檻隨 F$ 移動：$0.02 全過、$0.14 只剩 CBOE', () => {
  const at = (costPS) => COST_CASES.filter((c) => gate.costGate({
    price: c.price, stop: c.stop, target: c.target, costPS,
  }).pass).length;
  assert.strictEqual(at(0.02), 4, '$0.02/股下應四檔全過');
  assert.strictEqual(at(0.14), 1, '$0.14/股下應只剩 CBOE');
  assert.strictEqual(at(0.30), 0, '$0.30/股下應全不過');
});

t('K10 不合格輸入一律回 null（fail-closed，不得回 NaN 物件）', () => {
  const bad = [
    {},
    { price: 100, stop: 95 },                        // 缺 target
    { price: 100, target: 110 },                     // 缺 stop
    { price: 100, stop: 105, target: 110 },          // 停損高於進場 → a<0
    { price: 100, stop: 95, target: 99 },            // 目標低於進場 → b<0
    { price: 100, stop: 100, target: 110 },          // 停損等於進場 → a=0
    { price: 0, stop: 95, target: 110 },             // 零價
    { price: -5, stop: -10, target: 10 },            // 負價
    { price: 100, stop: 95, target: 110, tolPct: 0 },      // 邊際為 0 → 除零
    { price: 100, stop: 95, target: 110, tolPct: 1 },      // 邊際 100% 無意義
    { price: 100, stop: 95, target: 110, costPS: -0.01 },  // 負成本
  ];
  bad.forEach((p, i) => {
    const r = gate.costGate(p);
    assert.strictEqual(r, null, `第 ${i} 組不合格輸入未被攔下，回傳 ${JSON.stringify(r)}`);
  });
});

t('K11 零成本 → margin 無限大而非 NaN（成本為 0 是合法輸入）', () => {
  const r = gate.costGate({ price: 100, stop: 95, target: 110, costPS: 0 });
  assert.ok(r, '零成本被當成不合格輸入');
  assert.strictEqual(r.requiredPp, 0, `零成本下 requiredPp=${r.requiredPp} 應為 0`);
  assert.ok(r.pass, '零成本應該通過');
  assert.strictEqual(r.margin, null,
    '零成本時 margin 應為 null（以 Infinity 表示無限餘裕），不得是 NaN');
});

t('K12 對照組：幾乎不過的邊界確實會被擋（margin 略低於 1）', () => {
  /*
   * K8 已經證明四檔的判定。這一條補「1 的附近」：
   * 把 EW 的停損稍微收窄，margin 必須掉到 1 以下。
   * 否則「margin>=1」這個判準可能只是個從未在邊界被觸發的字面。
   */
  const looser = gate.costGate({ price: 106, stop: 102.9, target: 108, costPS: 0.07 });
  const wider = gate.costGate({ price: 106, stop: 102.5, target: 108, costPS: 0.07 });
  assert.ok(looser.margin < 1, `停損收窄後 margin=${looser.margin} 應 < 1`);
  assert.ok(wider.margin > looser.margin, '停損放寬後 margin 未改善');
});

t('K13 ε 是偏好參數：判定完全由它決定，必須線性可預測', () => {
  /*
   * 這一條記錄本輪最深的一個發現：**「幾檔能買」不是量測結果，是偏好選擇。**
   *
   *   ε=1.0%（產品預設 riskPct）→ 只有 CBOE 過（1/4）
   *   ε=2.0%（costGate 預設）    → CBOE/Agilent/GILD 過（3/4）
   *   ε=2.5%（分析報告採用）      → 四檔全過（4/4）
   *
   * 而 ε 本身沒有任何市場依據——它問的是「你願意把停損距離的幾成
   * 讓給摩擦成本」，那是胃口，不是事實。
   *
   * 所以「成本測試否決了幾檔」這句話，在不標明 ε 的情況下是**無意義的**。
   * 報告寫「0 檔」，正確的理由不是成本（ε=2.5% 下四檔全過成本測試），
   * 而是 dP* 未被量測、催化劑日曆、以及 §2.6-13 的其餘項目。
   *
   * 線性關係：margin ∝ ε ⇒ margin@2% = margin@1% × 2。
   */
  const at = (eps) => COST_CASES.map((c) => gate.costGate({
    price: c.price, stop: c.stop, target: c.target, costPS: 0.07, tolPct: eps,
  }));

  const e1 = at(0.01);
  const e2 = at(0.02);
  const e25 = at(0.025);

  // ① 線性：每一檔的比值都必須是 2.000
  e1.forEach((r, i) => {
    assert.ok(Math.abs(e2[i].margin / r.margin - 2) < 1e-3,
      `${COST_CASES[i].name} margin 對 ε 非線性：${r.margin} → ${e2[i].margin}`);
  });

  // ② 三種 ε 下的通過檔數必須分別是 1 / 3 / 4
  const count = (rs) => rs.filter((r) => r.pass).length;
  assert.strictEqual(count(e1), 1, `ε=1% 通過 ${count(e1)} 檔，應為 1（僅 CBOE）`);
  assert.strictEqual(count(e2), 3, `ε=2% 通過 ${count(e2)} 檔，應為 3`);
  assert.strictEqual(count(e25), 4, `ε=2.5% 通過 ${count(e25)} 檔，應為 4（全過）`);

  // ③ ε=2.5% 時四檔全過 ⇒ 報告的「0 檔」不可能以成本為理由
  assert.ok(e25.every((r) => r.pass),
    'ε=2.5% 下仍有檔未過成本測試，與報告「成本不是 0 檔的理由」矛盾');
});

t('K14 ε 與 margin 成正比、與 requiredPp 無關（ε 只動供給端）', () => {
  /*
   * 另一個容易搞混的區分：ε 只改變「可用 edge」，不改變「所需 edge」。
   * requiredPp 完全由成本與幾何決定，與 ε 無關。
   */
  const a = gate.costGate({ price: 400.75, stop: 388.05, target: 426.10, costPS: 0.07, tolPct: 0.01 });
  const b = gate.costGate({ price: 400.75, stop: 388.05, target: 426.10, costPS: 0.07, tolPct: 0.03 });
  assert.strictEqual(a.requiredPp, b.requiredPp,
    `requiredPp 隨 ε 變動了（${a.requiredPp} vs ${b.requiredPp}），它不該依賴 ε`);
  assert.ok(Math.abs(b.availablePp / a.availablePp - 3) < 1e-3,
    'availablePp 未隨 ε 等比放大');
});

t('K15 固定 bp 時 margin 退化成「停損寬度過濾器」，邊界恰為 c/ε', () => {
  /*
   * ── 這條測的是一個**退化**，不是一個功能 ─────────────────────
   *
   * 固定 bp 時 costPS = c·S，代入 margin = ε·a$ / F$ 得到
   *
   *     margin = ε·(a/S) / c        （S 精確消項）
   *
   * 於是「margin ≥ 1」等價於
   *
   *     a/S ≥ c/ε
   *
   * 右邊是**常數**，左邊只跟停損寬度有關。也就是說：在固定 bp 的
   * 計價模型下，costGate 名義上是成本模型，實際上是一個「停損必須
   * 寬於 c/ε」的寬度過濾器 —— 目標價、盈虧比、股價全部不參與。
   *
   * 這個退化很容易被誤讀成 bug，但它是代數上正確的結果，所以用
   * 測試把它釘住：日後若有人「修」出一個會看目標價的行為，這裡會紅。
   *
   * c=10bp、ε=2.5% ⇒ c/ε = 0.001/0.025 = 4%
   */
  const S = 100;
  const at = (stopPct, tolPct) => gate.costGate({
    price: S, stop: S * (1 - stopPct), target: S * 1.5, costBp: 10, tolPct,
  });

  const boundary = 0.001 / 0.025;   // 0.04
  /*
   * ⚠ 這裡必須顯式傳 tolPct。漏傳不會報錯 —— costGate 會靜默套用
   * 預設 0.02，於是邊界變成 5% 而非 4%，斷言就在「差一點」的地方紅。
   * 這正是預設參數最典型的陷阱：忘記傳的那個參數永遠不會吵。
   */
  const BELOW = at(boundary * 0.999, 0.025);
  const ABOVE = at(boundary * 1.001, 0.025);
  assert.ok(Math.abs(BELOW.margin - 1) < 0.01,
    `停損略窄於 c/ε 時 margin 應略低於 1，實得 ${BELOW.margin}`);
  assert.strictEqual(BELOW.pass, false);
  assert.strictEqual(ABOVE.pass, true);

  /*
   * ε 放大 2.5 倍 → 邊界等比例放寬 2.5 倍（4% → 10%）。
   *
   * ⚠ 這裡刻意用 10.1% 而不是「剛好 10%」。
   * 在邊界上 margin 理論值恰為 1，但 costPS/span 與 tolPct*p0 兩條
   * 浮點路徑不會算出同一個數，實測 margin = 0.9999999…，於是 pass=false。
   * 也就是說「margin ≥ 1」在邊界上是**不可靠**的 —— 這不是 bug，
   * 任何純浮點實作都一樣。與其寫一個靠捨入碰運氣的斷言，不如
   * 測「明確在邊界哪一側」，那才是呼叫端真正會遇到的情況。
   */
  const below10 = gate.costGate({ price: S, stop: S * (1 - 0.10), target: S * 1.5, costBp: 10, tolPct: 0.01 });
  const above10 = gate.costGate({ price: S, stop: S * (1 - 0.101), target: S * 1.5, costBp: 10, tolPct: 0.01 });
  assert.ok(Math.abs(above10.margin - 1) < 0.02,
    `ε=1%、停損 10.1% 時 margin 應貼近 1，實得 ${above10.margin}`);
  assert.strictEqual(below10.pass, false, 'ε=1%、停損 10% 恰在邊界，浮點下應為不通過');
  assert.strictEqual(above10.pass, true, 'ε=1%、停損 10.1% 應通過');
});

t('K16 固定 bp 時 margin 對停損寬度嚴格成比例，與股價目標完全無關', () => {
  /*
   * K15 說「只跟停損寬度有關」，這條把「只」量化：
   * margin / (a/S) 對任何股價、任何目標都必須是同一個常數 ε/c。
   * 若不是常數，就代表某個變數偷偷影響了結果。
   */
  const stopPct = 0.08, tolPct = 0.025, costBp = 10;
  const slope = tolPct / (costBp / 10000);     // ε/c = 25
  const cases = [
    { price: 20, target: 30 },
    { price: 106, target: 120 },
    { price: 400.75, target: 426.10 },
  ];
  const ratios = cases.map(({ price, target }) => {
    const cg = gate.costGate({ price, stop: price * (1 - stopPct), target, costBp, tolPct });
    return cg.margin / (cg.a / price);
  });
  const spread = Math.max(...ratios) - Math.min(...ratios);
  assert.ok(spread < 1e-3,
    `margin/(a/S) 不是常數（spread=${spread}），固定 bp 下不該有變數影響它`);
  assert.ok(Math.abs(ratios[0] - slope) / slope < 1e-3,
    `斜率應為 ε/c=${slope}，實得 ${ratios[0]}`);
});

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
  process.exit(1);
}
