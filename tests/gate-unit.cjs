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

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.msg}`));
  process.exit(1);
}
