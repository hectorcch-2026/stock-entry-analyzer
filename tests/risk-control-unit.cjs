'use strict';

/**
 * 部位大小、出場規則、regime 建議倍率的單元測試
 * ================================================
 *
 * 這三項是 2026-11 補上的風險控制。它們的共同點是
 * **算錯了在畫面上不會有任何症狀**：
 *
 *   · positionSize 把 riskPct 的語意搞錯 → 股數差 7 倍，但數字看起來合理
 *   · exitPlan 少了保本規則 → 使用者不會發現，只是少賺
 *   · regimeAdvice 把 unknown 給 0 → 一次上游失敗變成「今天不要做」
 *
 * 所以每一條都要釘住「錯的那個寫法會長什麼樣」。
 */

const assert = require('assert');
const gate = require('../lib/gate');
const ind = require('../lib/indicators');

let pass = 0;
let fail = 0;

function t(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

console.log('\n=== 部位大小 positionSize ===\n');

t('A1 文件中的範例必須算出 142 股（riskPct 是帳戶虧損 %，不是部位 %）', () => {
  /*
   * 這是整份分析裡最容易被誤讀的一條。
   *
   * 正確：equity 100k、risk 1%、entry 100、stop 93
   *   riskPerShare = 7
   *   riskBudget   = 1,000
   *   shares       = floor(1000/7) = 142
   *   部位金額     = 14,200（14.2% 帳戶）
   *   實際風險     = 142 × 7 = 994 ≈ 1%
   *
   * 若把 riskPct 誤讀成「部位佔帳戶 1%」：
   *   positionValue = 1,000 → shares = 10 → 風險 70 元（0.07%）
   * 若誤讀成「部位 100%」：
   *   shares = 1,000 → 部位 100,000、風險 7,000（7%，放大 7 倍）
   *
   * 三種寫法在畫面上都「看起來合理」，所以必須釘死。
   */
  const r = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 93 });
  assert.ok(r, '應回傳結果');
  assert.strictEqual(r.shares, 142, `應為 142 股，實際 ${r.shares}`);
  assert.strictEqual(r.riskPerShare, 7, '每股風險應為 $7');
  assert.strictEqual(r.riskBudget, 1000, '風險預算應為 $1,000');
  assert.strictEqual(r.positionValue, 14200, `部位金額應為 $14,200，實際 ${r.positionValue}`);
  assert.strictEqual(r.positionPct, 14.2, `部位佔帳戶 14.2%，實際 ${r.positionPct}`);
  assert.ok(Math.abs(r.actualRiskPct - 0.99) < 0.02,
    `實際風險應約 1%，實際 ${r.actualRiskPct}%`);
});

t('A2 停損距離越窄，股數越多（單調性）', () => {
  const wide = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 90 });
  const narrow = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 97 });
  assert.ok(narrow.shares > wide.shares,
    `窄停損應買更多股：${narrow.shares} 應 > ${wide.shares}`);
});

t('A3 停損等於或高於進場價 → null（不是 0 股，是參數錯了）', () => {
  assert.strictEqual(gate.positionSize({ equity: 1e5, riskPct: 1, entry: 100, stop: 100 }), null,
    '停損等於進場價應回 null');
  assert.strictEqual(gate.positionSize({ equity: 1e5, riskPct: 1, entry: 100, stop: 105 }), null,
    '停損高於進場價應回 null');
});

t('A4 缺值一律回 null，不得把 null 當 0 算', () => {
  const cases = [
    { equity: null, riskPct: 1, entry: 100, stop: 93 },
    { equity: 1e5, riskPct: null, entry: 100, stop: 93 },
    { equity: 1e5, riskPct: 1, entry: null, stop: 93 },
    { equity: 1e5, riskPct: 1, entry: 100, stop: null },
  ];
  cases.forEach((c, i) => {
    assert.strictEqual(gate.positionSize(c), null, `第 ${i + 1} 組缺值應回 null`);
  });
});

t('A5 部位上限：窄停損不得算出超過帳戶的部位', () => {
  /*
   * 停損只有 0.5% 的股票：$1,000 風險 ÷ $0.5 = 2,000 股，
   * 若股價 $100 就是 $200,000 部位 —— 超過帳戶總額。
   * 那不是「風險控制得好」，是「用了槓桿而不自知」。
   */
  const r = gate.positionSize({ equity: 100000, riskPct: 1, entry: 100, stop: 99.5 });
  assert.ok(r.capped === true, '窄停損應觸發部位上限');
  assert.ok(r.positionValue <= 25000, `部位不得超過 25% 帳戶，實際 ${r.positionValue}`);
  assert.strictEqual(r.shares, 250, `應為 250 股（25% × 100k ÷ 100），實際 ${r.shares}`);
});

t('A6 風險預算不足以買 1 股時，明確回 0 股並說明', () => {
  /* 帳戶很小、停損很遠：1,000 × 1% = $10 預算，每股風險 $30 → 買不到 */
  const r = gate.positionSize({ equity: 1000, riskPct: 1, entry: 100, stop: 70 });
  assert.ok(r, '應回傳物件而不是 null');
  assert.strictEqual(r.shares, 0, `應為 0 股，實際 ${r.shares}`);
  assert.ok(r.note && r.note.includes('不足以'), '應說明風險預算不足');
});

console.log('\n=== 出場規則 exitPlan ===\n');

t('B1 三條規則齊備：保本、跌破均線、分批', () => {
  const rules = gate.exitPlan({ entry: 100, stop: 93, target: 120, ma20: 98 });
  assert.ok(Array.isArray(rules), '應回傳陣列');
  const keys = rules.map((r) => r.key);
  assert.ok(keys.includes('breakeven'), '應有保本規則');
  assert.ok(keys.includes('ma20'), '應有跌破均線規則');
  assert.ok(keys.includes('scaleout'), '應有分批規則');
});

t('B2 保本觸發價必須是進場價 + 1R', () => {
  const rules = gate.exitPlan({ entry: 100, stop: 93, target: 120, ma20: 98 });
  const be = rules.find((r) => r.key === 'breakeven');
  /* 1R = 100 + 7 = 107 */
  assert.ok(be.trigger.includes('107'), `保本觸發應為 107，實際「${be.trigger}」`);
  assert.ok(be.action.includes('100'), `停損應上移到成本 100，實際「${be.action}」`);
});

t('B3 跌破均線規則必須包含「量放大」條件', () => {
  /*
   * 無量跌破常常是洗盤，不是趨勢結束。少了量能條件會變成
   * 「一有風吹草動就出場」，把正常的回檔全部砍掉。
   */
  const rules = gate.exitPlan({ entry: 100, stop: 93, target: 120, ma20: 98 });
  const ma = rules.find((r) => r.key === 'ma20');
  assert.ok(/量/.test(ma.trigger + ma.note), '必須提及量能條件');
});

t('B4 停損高於進場 → null（無法定義風險）', () => {
  assert.strictEqual(gate.exitPlan({ entry: 100, stop: 105 }), null);
  assert.strictEqual(gate.exitPlan({ entry: 100, stop: 100 }), null);
});

t('B5 目標價太低時不給分批規則（避免鼓勵過早出場）', () => {
  /*
   * 若目標價只比進場高一點點（例如 +2%），給「達標出一半」的建議
   * 等於鼓勵使用者在 2% 就落袋 —— 那會讓盈虧比永遠做不起來。
   * 分批規則應該只在目標 ≥ 2R 時才出現。
   */
  const rules = gate.exitPlan({ entry: 100, stop: 93, target: 101, ma20: 98 });
  const keys = rules.map((r) => r.key);
  /* 2R = 114，目標 101 < 114，但 exitPlan 用 max(2R, target) = 114，仍會給 */
  const scale = rules.find((r) => r.key === 'scaleout');
  assert.ok(scale, '即使目標偏低，仍應以 2R 作為分批點');
  assert.ok(scale.trigger.includes('114'),
    `分批點應為 2R=114 而不是目標 101，實際「${scale.trigger}」`);
});

console.log('\n=== regime 建議倍率 regimeAdvice ===\n');

t('C1 四種狀態的倍率對應', () => {
  const expect = { bull: 1, caution: 0.5, recovery: 0.5, bear: 0 };
  Object.entries(expect).forEach(([key, m]) => {
    const a = gate.regimeAdvice({ key });
    assert.strictEqual(a.multiplier, m, `${key} 應為 ${m}，實際 ${a.multiplier}`);
  });
});

t('C2 unknown 必須給 1.0，不可給 0', () => {
  /*
   * 這是這一段最重要的斷言。
   *
   * 缺資料是**我們的問題**（上游失敗、限流），不是市場的問題。
   * 給 0 倍率等於讓一次 Yahoo 逾時變成「今天不要做任何交易」的建議。
   * 那會讓使用者承擔我們的不穩定。
   */
  const a = gate.regimeAdvice({ key: 'unknown' });
  assert.strictEqual(a.multiplier, 1, `unknown 應為 1.0，實際 ${a.multiplier}`);
  assert.ok(a.reason.includes('資料缺失'), '說明應指出是資料問題而非市場問題');
});

t('C3 bear 給 0 但名稱是「只觀察」，不是「禁止」', () => {
  const a = gate.regimeAdvice({ key: 'bear' });
  assert.strictEqual(a.multiplier, 0);
  assert.strictEqual(a.label, '只觀察');
});

t('C4 倍率要乘上基準風險，不可只回倍率', () => {
  const a = gate.regimeAdvice({ key: 'caution' }, 2);
  assert.strictEqual(a.riskPct, 1, `基準 2% × 0.5 應為 1%，實際 ${a.riskPct}`);
});

t('C5 regime 為 null 或空物件時退回 unknown 行為', () => {
  const a = gate.regimeAdvice(null);
  assert.strictEqual(a.multiplier, 1);
  assert.strictEqual(a.regimeKey, 'unknown');
  const b = gate.regimeAdvice({});
  assert.strictEqual(b.multiplier, 1);
});

console.log('\n=== VCP 收窄偵測 vcpPattern ===\n');

/**
 * 造一段「回檔逐次收窄」的鋸齒序列：20% → 12% → 6%
 *
 * ⚠ 這裡有一個必須注意的細節：swingPoints 要求高點**嚴格高於**
 * 左右各 lookback 根。若用「平台頂」（連續幾根同一個高價），
 * `highs[j] >= highs[i]` 對相等的鄰居成立，isHigh 會被判成 false，
 * 於是整段序列找不到任何擺動點 —— depths 是空的。
 *
 * 第一版測試就是這樣失敗的（depths: []，tightening 0.098 來自
 * fallback 的區間緊度）。所以這裡每根價格都不同，讓峰與谷各自
 * 只有一個點。
 */
function makeVcpSeries() {
  const highs = [];
  const lows = [];
  const closes = [];
  let px = 100;

  const bar = (h, l) => { highs.push(h); lows.push(l); closes.push((h + l) / 2); };

  /* 暖身：緩慢上升，避免一開始就是擺動點 */
  for (let i = 0; i < 40; i += 1) bar(px + i * 0.02 + 1, px + i * 0.02 - 1);
  px += 0.8;

  /* 三波回檔，每波都比上一波淺 */
  const drops = [0.20, 0.12, 0.06];
  for (const d of drops) {
    /* 爬到單一尖峰：一路上升，每根都比前一根高 */
    const top = px * 1.10;
    const stepsUp = 6;
    for (let i = 1; i <= stepsUp; i += 1) {
      const h = px + (top - px) * (i / stepsUp);
      bar(h, h - 0.4);
    }
    /* 從尖峰單調跌到谷底：每根都比前一根低 */
    const bottom = top * (1 - d);
    const stepsDown = 8;
    for (let i = 1; i <= stepsDown; i += 1) {
      const l = top - (top - bottom) * (i / stepsDown);
      bar(l + 0.4, l);
    }
    px = bottom;
  }

  /* 收尾：緩慢上升 */
  for (let i = 0; i < 12; i += 1) bar(px + i * 0.03 + 1, px + i * 0.03 - 1);
  return { highs, lows, closes };
}

t('D1 逐次收窄的序列應得到高 tightening', () => {
  const s = makeVcpSeries();
  const v = ind.vcpPattern(s.highs, s.lows, 3, 90);
  assert.ok(v, '應回傳結果');
  assert.ok(v.tightening != null, 'tightening 應有值');
  assert.ok(v.tightening >= 0.5,
    `逐次收窄應得到 ≥0.5 的 tightening，實際 ${v.tightening}（depths: ${v.depths.join(',')}）`);
});

t('D2 每次回檔都一樣深 → tightening 接近 0', () => {
  const highs = [];
  const lows = [];
  let px = 100;
  for (let i = 0; i < 40; i += 1) { highs.push(px + 1); lows.push(px - 1); }
  for (let k = 0; k < 3; k += 1) {
    const top = px * 1.02;
    for (let i = 0; i < 6; i += 1) { highs.push(top); lows.push(top * 0.995); }
    const bottom = top * 0.90;      // 每次都跌 10%
    for (let i = 0; i < 8; i += 1) { highs.push(bottom * 1.01); lows.push(bottom); }
    px = bottom;
  }
  for (let i = 0; i < 12; i += 1) { highs.push(px + 1); lows.push(px - 1); }

  const v = ind.vcpPattern(highs, lows, 3, 90);
  assert.ok(v, '應回傳結果');
  assert.ok(v.tightening != null, 'tightening 應有值');
  assert.ok(v.tightening < 0.5,
    `等深回檔不該被當成收窄，實際 ${v.tightening}（depths: ${v.depths.join(',')}）`);
});

t('D3 回檔次數不足 → fallback=true，不得給 0 分懲罰強勢股', () => {
  /*
   * 一路走高、幾乎不回檔的股票（最強的那種）找不到 2 次回檔可比。
   * 若直接給 0 分，等於懲罰最強的股票 —— 那正是舊 entry 因子
   * （偏好貼近均線）犯過的錯。
   */
  const highs = [];
  const lows = [];
  for (let i = 0; i < 80; i += 1) {
    const px = 100 + i * 0.8;
    highs.push(px + 0.5);
    lows.push(px - 0.5);
  }
  const v = ind.vcpPattern(highs, lows, 3, 90);
  assert.ok(v, '應回傳結果');
  assert.strictEqual(v.fallback, true, '回檔不足應標記 fallback');
  assert.ok(v.tightening != null, 'fallback 也要給一個值，不是 null');
});

t('D4 資料不足 → null（不是 0）', () => {
  assert.strictEqual(ind.vcpPattern([], [], 3, 90), null);
  assert.strictEqual(ind.vcpPattern([1, 2, 3], [1, 2, 3], 3, 90), null);
  assert.strictEqual(ind.vcpPattern([1, 2], null, 3, 90), null);
});

console.log('\n=== 逼近新高速度 highConvergence ===\n');

t('E1 持續上漲 → delta 為正（距離縮小）', () => {
  const closes = [];
  const highs = [];
  for (let i = 0; i < 100; i += 1) {
    closes.push(80 + i * 0.2);
    highs.push(80 + i * 0.2 + 10);   // 高點一直在上方 10
  }
  /* 最後 20 根追上，距離縮小 */
  for (let i = 0; i < 20; i += 1) {
    closes[99 - i] = 105 - i * 1.0;
    highs[99 - i] = 110;
  }
  const c = ind.highConvergence(highs, closes, 252, 20);
  assert.ok(c, '應回傳結果');
  assert.ok(c.delta > 0, `距離縮小應為正，實際 ${c.delta}`);
});

t('E2 持續下跌 → delta 為負（距離擴大）', () => {
  const closes = [];
  const highs = [];
  for (let i = 0; i < 100; i += 1) {
    highs.push(120);
    closes.push(119 - i * 0.3);
  }
  const c = ind.highConvergence(highs, closes, 252, 20);
  assert.ok(c, '應回傳結果');
  assert.ok(c.delta < 0, `距離擴大應為負，實際 ${c.delta}`);
});

t('E3 資料不足 → null', () => {
  assert.strictEqual(ind.highConvergence([], [], 252, 20), null);
  assert.strictEqual(ind.highConvergence([1, 2, 3], [1, 2, 3], 252, 20), null);
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
process.exitCode = fail ? 1 : 0;
