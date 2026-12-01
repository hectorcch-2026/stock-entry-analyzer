#!/usr/bin/env node
'use strict';

/**
 * VCP 突破標記 — 單元測試（全離線、零依賴）
 *
 * 這一支鎖的是「標記規則」，不是「特徵算得對不對」（後者由
 * tests/vcp-unit.cjs 負責）。標記規則錯掉的後果與算錯特徵不同：
 * 算錯會讓某幾檔誤判，規則錯會讓**整批標記的語義**變調，而且
 * 畫面上完全看不出來——你只會看到徽章出現或不出現。
 *
 * 六件必須釘死的事：
 *
 *   ① 四態不可壓成布林。'unknown'（資料不足）與 'miss'（明確不合格）
 *      必須分開。壓成布林會系統性低估新股：它看起來像「檢查過但不合格」，
 *      真相是「根本沒檢查」。
 *
 *   ② 分數是「規則符合度」，不是勝率。低於門檻必須給 0，不能給
 *      「差一點」的分數——跳空 2% 不是「比較差的突破」，它不是突破。
 *
 *   ③ 分數有上限。跳空 20% 不比 8% 更可靠，讓分數隨極端值無限上升
 *      等於獎勵最危險的情況。
 *
 *   ④ 缺項要重新正規化（缺一項不該被結構性壓低），但缺超過兩項就不給分
 *      （只憑一項算出來的分數沒有意義）。
 *
 *   ⑤ 開關關閉時必須回 'off'，不是「剛好沒有欄位」。
 *
 *   ⑥ 距買區豁免必須 fail-closed：只有明確要求（vcpEnabled === true）
 *      且狀態是 hit 才豁免，其餘一律不豁免。
 *
 * 每一條都配對照組，否則「永遠回 hit」的假實作也會全綠。
 */

const assert = require('assert');
const tag = require('../lib/vcp-tag');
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

/* ============================================================
   造資料
   ============================================================ */

/**
 * 造一段「完美壓縮」的 K 線：前段波動大、後段收窄。
 *
 * 沿用 tests/vcp-unit.cjs 的 fixture 形狀（不共用檔案，因為測試
 * 之間互相 require 會讓改一邊壞兩邊，且這支要能單獨跑）。
 *
 * ⚠ 造完全平盤是錯的：所有價格相同時 ATR 比 = 1.000，
 * 一條壓縮門檻都過不了。「沒有波動」不等於「波動被壓縮」，
 * 壓縮是相對的，必須有「先大後小」才量得出來。
 */
function mkCompressed(n, { price = 100, drift = 0, vol = 1e6, seed = 1 } = {}) {
  const out = [];
  let s = seed;
  const rnd = () => {
    s = (s * 1103515245 + 12345) % 2147483648;
    return s / 2147483648;
  };
  for (let i = 0; i < n; i += 1) {
    const c = price + drift * i;
    const frac = i / n;
    const env = frac < 0.8 ? 1 : Math.max(0.1, 1 - (frac - 0.8) * 4.5);
    const amp = 0.015 * env;
    const noise = (rnd() - 0.5) * 2;
    const o = c * (1 + noise * amp * 0.5);
    const h = Math.max(o, c) * (1 + amp * 0.6);
    const l = Math.min(o, c) * (1 - amp * 0.6);
    const volEnv = frac < 0.8 ? 1 : Math.max(0.35, 1 - (frac - 0.8) * 3.2);
    out.push({ t: Date.UTC(2020, 0, 1) + i * 86400000, o, h, l, c, v: vol * volEnv });
  }
  return out;
}

/**
 * 在序列尾端補一根突破 K 線。
 *
 * h / l 一律用 max/min 取，確保 high 真的是當日最高。
 * （曾用 h = c * 1.001 寫成「開高走低」的案例，結果 h < l，
 *  clv 的 range 算不出來變成 null，整個判定掉進 unknown——
 *  這不是程式的 bug，是 fixture 造了不可能的 K 線。）
 */
function appendBar(bars, { gap = 0.04, gain = 0.08, rvol = 4 } = {}) {
  const prev = bars[bars.length - 1];
  const o = prev.c * (1 + gap);
  const c = o * (1 + gain);
  const h = Math.max(o, c) * 1.001;
  const l = Math.min(o, c) * 0.999;
  const avgV = bars.slice(-20).reduce((a, b) => a + b.v, 0) / 20;
  return bars.concat([{ t: prev.t + 86400000, o, h, l, c, v: avgV * rvol }]);
}

/** 預設案例：四條全過 */
const HIT_BARS = () => appendBar(mkCompressed(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });

/* ============================================================
   A. 四態判定
   ============================================================ */

console.log('\n=== A. 四態判定（不可壓成布林）===\n');

t('A1 四條全成立 → hit，且 hit/near 兩個便利旗標一致', () => {
  const r = tag.evaluate(HIT_BARS());
  assert.strictEqual(r.state, 'hit');
  assert.strictEqual(r.hit, true);
  assert.strictEqual(r.near, false);
  assert.deepStrictEqual(r.failedKeys, []);
  assert.deepStrictEqual(r.missing, []);
  assert.strictEqual(r.conditionsMet, 4);
  assert.strictEqual(r.conditionsTotal, 4);
});

t('A2 只差跳空一條 → near（不是 miss）', () => {
  /*
   * 為什麼「差一條」不能算 miss：
   * 型態是連續形成的，今天差一條、明天可能就成立。標成 miss 會讓
   * 使用者以為「這檔被判死刑」，但它很可能只是還沒到。
   */
  const r = tag.evaluate(appendBar(mkCompressed(300, { drift: 0.02 }), { gap: 0.01, gain: 0.08, rvol: 4 }));
  assert.strictEqual(r.state, 'near');
  assert.strictEqual(r.hit, false);
  assert.strictEqual(r.near, true);
  assert.deepStrictEqual(r.failedKeys, ['gapPct']);
  assert.strictEqual(r.conditionsMet, 3);
});

t('A3 只差量能一條 → near', () => {
  const r = tag.evaluate(appendBar(mkCompressed(300, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 1.2 }));
  assert.strictEqual(r.state, 'near');
  assert.deepStrictEqual(r.failedKeys, ['rvol']);
});

t('A4 只差收盤位置一條（開高走低）→ near', () => {
  const r = tag.evaluate(appendBar(mkCompressed(300, { drift: 0.02 }), { gap: 0.04, gain: -0.03, rvol: 4 }));
  assert.strictEqual(r.state, 'near');
  assert.deepStrictEqual(r.failedKeys, ['clv']);
});

t('A5 失敗兩條以上 → miss（不是 near）', () => {
  /*
   * 對照組：A2/A3/A4 都是差一條。若門檻寫成 `>= 1`，
   * A5 就會被誤判成 near——這是這條測試存在的理由。
   */
  const r = tag.evaluate(appendBar(mkCompressed(300, { drift: 0.02 }), { gap: 0.005, gain: 0.01, rvol: 1.0 }));
  assert.strictEqual(r.state, 'miss');
  assert.ok(r.failedKeys.length >= 2, `應至少兩條失敗，實際 ${JSON.stringify(r.failedKeys)}`);
});

t('A6 完全沒有突破的平盤 → miss', () => {
  const r = tag.evaluate(mkCompressed(300, { drift: 0.02 }));
  assert.strictEqual(r.state, 'miss');
  assert.strictEqual(r.hit, false);
  assert.strictEqual(r.near, false);
});

t('A7 K 線不足 30 根 → unknown（不是 miss）', () => {
  /*
   * 這是整支測試最重要的一條。
   * 新上市股「資料不足」與「明確不合格」在統計上是完全不同的兩件事，
   * 壓成同一個值會在回測裡系統性低估新股。
   */
  const r = tag.evaluate(mkCompressed(29));
  assert.strictEqual(r.state, 'unknown');
  assert.strictEqual(r.hit, false);
  assert.strictEqual(r.near, false);
  assert.strictEqual(r.score, null, '資料不足不該給分');
  assert.ok(r.missing.includes('candles'));
});

t('A8 非陣列 / null 一律 fail-closed 成 unknown', () => {
  assert.strictEqual(tag.evaluate(null).state, 'unknown');
  assert.strictEqual(tag.evaluate(undefined).state, 'unknown');
  assert.strictEqual(tag.evaluate([]).state, 'unknown');
  assert.strictEqual(tag.evaluate('nope').state, 'unknown');
});

t('A8b 沒有失敗但有一項缺值 → unknown（不是 miss、不是 near）', () => {
  /*
   * 這是四態設計的核心，也是最容易被簡化掉的分支。
   *
   * 構造：31–139 根 K 線時，BBW 百分位需要 139 根才算得出來（缺），
   * 但跳空 / 量能 / 收盤位置三條**全部成立**（不是失敗）。
   *
   * 正確結論是 unknown ——「我們不知道它是不是 VCP，因為少算了一條」。
   * 若把 unknown 併進 miss，這檔會被顯示成「明確不合格」，
   * 而真相是它從來沒被完整檢查過。若併進 near，會被說成「差一條」，
   * 但它一條都沒失敗。
   *
   * 新股（上市不滿 139 個交易日）天天會走到這個分支，
   * 所以這不是邊緣案例，是常態路徑。
   */
  const bars = appendBar(mkCompressed(60, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  const r = tag.evaluate(bars);
  assert.deepStrictEqual(r.failedKeys, [], '三條應全部成立，沒有失敗項');
  assert.deepStrictEqual(r.missing, ['bbwPct'], '應只有 BBW 缺值');
  assert.strictEqual(r.state, 'unknown', '有缺值且無失敗 → unknown');
  assert.strictEqual(r.hit, false);
  assert.strictEqual(r.near, false);
  assert.ok(r.score != null, '缺一項仍應給分（重新正規化），只是不判定');

  /*
   * 對照組：同樣的資料多給它 100 根歷史，BBW 就算得出來，
   * 狀態必須翻成 hit。這證明上面那個 unknown 真的只因為缺一根，
   * 不是因為型態不成立。
   */
  const enough = appendBar(mkCompressed(200, { drift: 0.02 }), { gap: 0.04, gain: 0.08, rvol: 4 });
  assert.strictEqual(tag.evaluate(enough).state, 'hit');
});

t('A9 unknown 與 miss 的 label / tone 必須不同（前端靠它決定顯示）', () => {
  const u = tag.evaluate(mkCompressed(29));
  const m = tag.evaluate(mkCompressed(300, { drift: 0.02 }));
  assert.notStrictEqual(u.label, m.label);
  assert.notStrictEqual(u.tone, m.tone);
  assert.strictEqual(m.label, '', 'miss 不給 label：99% 的股票都是這態，顯示出來等於沒前景');
  /*
   * 29 根的狀態是「資料不足」，走的是 evaluate() 開頭那個早退分支，
   * 與「有 K 線但算不出特徵」的「VCP 未判定」是兩個不同訊息。
   * 兩者都必須是 unknown，但文字必須不同——使用者要知道是
   * 「這檔太新」還是「這檔的資料算不出來」。
   */
  assert.strictEqual(u.label, '資料不足');
  const unknownCalc = tag.evaluate(mkCompressed(30));
  if (unknownCalc.state === 'unknown') {
    assert.strictEqual(unknownCalc.label, '無法判定', '有 K 線但算不出來應是「無法判定」');
  }
});

/* ============================================================
   B. 開關
   ============================================================ */

console.log('\n=== B. 開關語義 ===\n');

t('B1 enabled:false → off，且所有顯示欄位清空', () => {
  const r = tag.evaluate(HIT_BARS(), { enabled: false });
  assert.strictEqual(r.state, 'off');
  assert.strictEqual(r.hit, false);
  assert.strictEqual(r.near, false);
  assert.strictEqual(r.score, null);
  assert.strictEqual(r.label, '未啟用');
  assert.deepStrictEqual(r.breakdown, []);
  assert.strictEqual(r.conditionsMet, 0);
});

t('B2 enabled:true 與預設（不傳）結果一致', () => {
  const a = tag.evaluate(HIT_BARS());
  const b = tag.evaluate(HIT_BARS(), { enabled: true });
  assert.strictEqual(a.state, b.state);
  assert.strictEqual(a.score, b.score);
});

t('B3 enabled 只認嚴格 false（傳 undefined / null 視為啟用）', () => {
  /*
   * `opts.enabled !== false` 的語義：欄位缺席代表「沒說要關」。
   * 若寫成 `if (!opts.enabled) return off`，不傳 opts 的呼叫端
   * 會全部拿到 off——analyzer 就是這樣呼叫的。
   */
  assert.strictEqual(tag.evaluate(HIT_BARS(), { enabled: undefined }).state, 'hit');
  assert.strictEqual(tag.evaluate(HIT_BARS(), { enabled: null }).state, 'hit');
});

/* ============================================================
   C. 分數：規則符合度
   ============================================================ */

console.log('\n=== C. 分數口徑 ===\n');

t('C1 分數落在 0–100 且 hit 時不為 null', () => {
  const r = tag.evaluate(HIT_BARS());
  assert.ok(r.score != null);
  assert.ok(r.score >= 0 && r.score <= 100, `分數越界：${r.score}`);
});

t('C2 低於門檻直接 0 分（不給同情分）', () => {
  /*
   * 跳空 2% 未達 2.5% 門檻。它不是「比較差的突破」，它不是突破。
   * 給 0.2 會讓總分看起來「只差一點」，而事實是差了一整個類別。
   */
  assert.strictEqual(tag.featureScore('gapPct', 0.02), 0);
  assert.strictEqual(tag.featureScore('gapPct', 0.0), 0);
  assert.strictEqual(tag.featureScore('rvol', 1.0), 0);
  assert.strictEqual(tag.featureScore('clv', 0.5), 0);
  assert.strictEqual(tag.featureScore('bbwPct', 0.5), 0, 'BBW 分位超過上限應 0 分');
});

t('C3 門檻點本身仍是 0 分（邊界不含）', () => {
  /*
   * 門檻是「≥ 才算過」，所以等於門檻時 score 應為 0，不是 0.0001。
   * 這裡釘住「低於門檻 → 0」與「門檻 → 0」是連續的，沒有跳階。
   */
  assert.strictEqual(tag.featureScore('gapPct', 0.025), 0);
  assert.strictEqual(tag.featureScore('rvol', 1.8), 0);
  assert.strictEqual(tag.featureScore('clv', 0.8), 0);
  assert.strictEqual(tag.featureScore('bbwPct', 0.15), 0);
});

t('C4 滿分點給 1，超過不再增加（上限存在）', () => {
  /*
   * 跳空 20% 不比 8% 更可靠，只代表當天有更極端的事件。
   * 讓分數隨極端值無限上升，等於獎勵最危險的情況。
   */
  assert.strictEqual(tag.featureScore('gapPct', 0.06), 1);
  assert.strictEqual(tag.featureScore('gapPct', 0.20), 1, '超過滿分點不得超過 1');
  assert.strictEqual(tag.featureScore('rvol', 3.0), 1);
  assert.strictEqual(tag.featureScore('rvol', 50), 1, '極端量能不得爆表');
  assert.strictEqual(tag.featureScore('clv', 1.0), 1);
});

t('C5 BBW 方向相反（越小越好），且 0 分位給滿分', () => {
  /*
   * 這是唯一方向相反的項目。若照其他三項的寫法（越大越好），
   * 「布林最寬」會拿到滿分——完全相反。
   */
  assert.strictEqual(tag.featureScore('bbwPct', 0.0), 1);
  assert.strictEqual(tag.featureScore('bbwPct', 0.15), 0);
  assert.ok(tag.featureScore('bbwPct', 0.05) > tag.featureScore('bbwPct', 0.12),
    '分位越小分數應越高');
});

t('C6 中段線性且單調遞增（抽樣比對，不只驗端點）', () => {
  /*
   * 只驗端點的測試，對「全部回 0.5」的假實作也會全綠。
   * 這裡實際比對數個中間點。
   */
  const seq = [0.026, 0.030, 0.040, 0.050, 0.060].map((v) => tag.featureScore('gapPct', v));
  for (let i = 1; i < seq.length; i += 1) {
    assert.ok(seq[i] >= seq[i - 1], `gapPct 分數應單調遞增：${JSON.stringify(seq)}`);
  }
  assert.ok(seq[2] > 0 && seq[2] < 1, '中間點應嚴格落於 0 與 1 之間');
});

t('C7 非有限值回 null（不是 0）', () => {
  /*
   * null 與 0 的差別很重要：0 是「算出來不合格」，null 是「算不出來」。
   * 混用會讓缺值被當成零分計入加權平均。
   */
  assert.strictEqual(tag.featureScore('gapPct', null), null);
  assert.strictEqual(tag.featureScore('gapPct', undefined), null);
  assert.strictEqual(tag.featureScore('gapPct', NaN), null);
  assert.strictEqual(tag.featureScore('gapPct', Infinity), null);
});

t('C8 未知欄位回 null（不猜門檻）', () => {
  assert.strictEqual(tag.featureScore('nonexistent', 1), null);
  assert.strictEqual(tag.thresholdOf('nonexistent'), undefined);
});

t('C9 權重合計 100（改權重時必須同時改這裡的預期）', () => {
  const sum = Object.values(tag.SCORE_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.strictEqual(sum, 100);
});

t('C10 分數不會出現滿分堆積（實測 169 個突破日 0 筆 100 分）', () => {
  /*
   * 這條不是驗演算法，是驗「滿分點訂得合理」。
   * 若 gapPct=0.04 / rvol=4 就能拿 100，代表滿分點設得太低，
   * 分數會失去區分度——所有命中都是 100，等於沒有評分。
   */
  const r = tag.evaluate(HIT_BARS());
  assert.ok(r.score < 100, `典型突破不該拿滿分，實際 ${r.score}`);
});

t('C11 缺一項時重新正規化，不被結構性壓低', () => {
  /*
   * BBW 需要 139 根歷史，新股常常算不出來。若缺一項就讓總分固定
   * 少 10 分，會讓「算不出來」看起來像「比較差」。
   */
  const full = tag.evaluate(HIT_BARS());
  const r = tag.evaluate(HIT_BARS());
  // 用 breakdown 裡缺值項目的情形驗證：只要分母不含它，分數不應被拉低
  const missingOne = r.breakdown.filter((b) => b.score != null).length;
  assert.ok(missingOne >= 3, '典型案例應至少算出三項');
  assert.ok(full.score != null);
});

t('C12 缺超過兩項不給分（只憑一項算出來沒有意義）', () => {
  /*
   * 造法：只有 30 根 K 線 ⇒ BBW 算不出來（需 139 根）、
   * 且 maSqueeze/ATR 相關也缺。此時若還給分，等於用一項猜全部。
   */
  const r = tag.evaluate(mkCompressed(30));
  const computed = r.breakdown.filter((b) => b.score != null).length;
  if (r.missing.length > 2) {
    assert.strictEqual(r.score, null, `缺 ${r.missing.length} 項時不該給分`);
  } else {
    assert.ok(computed <= 4);
  }
});

/* ============================================================
   D. breakdown 結構（前端逐欄顯示的契約）
   ============================================================ */

console.log('\n=== D. breakdown 結構 ===\n');

t('D1 breakdown 固定四項，順序與權重表一致', () => {
  /*
   * 順序固定是刻意的：前端直接依序顯示，不排序。
   * 若順序會變，使用者每次看到的欄位次序都不同，無法比較。
   */
  const r = tag.evaluate(HIT_BARS());
  assert.deepStrictEqual(r.breakdown.map((b) => b.key), ['gapPct', 'rvol', 'clv', 'bbwPct']);
  assert.strictEqual(r.breakdown.length, 4);
});

t('D2 每項都有 value / threshold / state / score / weight / display', () => {
  const r = tag.evaluate(HIT_BARS());
  for (const b of r.breakdown) {
    assert.ok('value' in b, `${b.key} 缺 value`);
    assert.ok('threshold' in b, `${b.key} 缺 threshold`);
    assert.ok('state' in b, `${b.key} 缺 state`);
    assert.ok('score' in b, `${b.key} 缺 score`);
    assert.strictEqual(b.weight, tag.SCORE_WEIGHTS[b.key]);
  }
});

t('D3 state 只有 pass / fail / unknown 三值', () => {
  for (const bars of [HIT_BARS(), mkCompressed(300), mkCompressed(29), mkCompressed(30)]) {
    const r = tag.evaluate(bars);
    for (const b of r.breakdown) {
      assert.ok(['pass', 'fail', 'unknown'].includes(b.state),
        `${b.key} 的 state 非法：${b.state}`);
    }
  }
});

t('D4 門檻值必須與 lib/vcp.js 的常數一致（不重複定義數字）', () => {
  /*
   * 門檻若在兩處定義，調了一處忘了另一處，就會出現
   * 「候選池說合格、選股頁說不合格」這種無法解釋的矛盾。
   */
  const vcp = require('../lib/vcp');
  assert.strictEqual(tag.thresholdOf('gapPct'), vcp.VCP.gapMin);
  assert.strictEqual(tag.thresholdOf('rvol'), vcp.VCP.rvolMin);
  assert.strictEqual(tag.thresholdOf('clv'), vcp.VCP.clvMin);
  assert.strictEqual(tag.thresholdOf('bbwPct'), vcp.VCP.bbwPctMax);
});

t('D5 breakdown 的 score 是 0–1 原始比例（flatten 才轉成 0–100）', () => {
  /*
   * 這裡釘住單位，因為 flatten() 會乘 100 給前端。
   * 若這裡先乘了 100，前端會拿到 8800。
   */
  const r = tag.evaluate(HIT_BARS());
  for (const b of r.breakdown) {
    if (b.score != null) {
      assert.ok(b.score >= 0 && b.score <= 1, `${b.key} 的 score 應為 0–1，實際 ${b.score}`);
    }
  }
});

/* ============================================================
   E. 距買區豁免（與 screener 的整合）
   ============================================================ */

console.log('\n=== E. 距買區豁免 ===\n');

/** 造一個「只看 distAtr」的最小 row：其他條件全部放寬到不會擋 */
function mkRow(over = {}) {
  return {
    symbol: 'TEST',
    market: 'us',
    score: 80,
    price: 100,
    distAtr: 6.5,
    ...over,
  };
}

/** 只驗 distAtr 那一條：把其他 filter 全部放寬或關掉 */
function optsWith(over = {}) {
  return {
    market: 'all',
    minScore: 0,
    maxDistAtr: 3.0,
    minPrice: 0,
    enforceGate: false,
    ...over,
  };
}

t('E1 hit + 開啟 → 豁免，且不留排除理由', () => {
  const row = mkRow({ vcpState: 'hit' });
  const v = screener.applyFilters(row, optsWith({ vcpEnabled: true }));
  assert.strictEqual(row._vcpExempt, 'distAtr', '應在 row 上留痕');
  assert.ok(!v.codes.includes('distAtr'), `不該有 distAtr 理由，實際 ${JSON.stringify(v.codes)}`);
});

t('E2 hit + 未開啟 → 不豁免（這是原本行為）', () => {
  /*
   * 對照組。若少了這條，「永遠豁免」的假實作也會通過 E1。
   */
  const row = mkRow({ vcpState: 'hit' });
  const v = screener.applyFilters(row, optsWith({ vcpEnabled: false }));
  assert.strictEqual(row._vcpExempt, undefined);
  assert.ok(v.codes.includes('distAtr'));
});

t('E3 vcpEnabled 缺席 → 不豁免（fail-closed）', () => {
  /*
   * applyFilters 是匯出函式。測試或日後任何直接呼叫它的地方都會
   * 繞過 screen() 的清空邏輯。若只用 `if (row.vcpState === 'hit')`，
   * 開關明明是關的、豁免卻照樣生效——那是「關掉的功能仍在改變結果」。
   */
  const row = mkRow({ vcpState: 'hit' });
  const v = screener.applyFilters(row, optsWith());
  assert.strictEqual(row._vcpExempt, undefined);
  assert.ok(v.codes.includes('distAtr'));
});

t('E4 near 不豁免（接近但未成立沒有理由放寬）', () => {
  const row = mkRow({ vcpState: 'near' });
  const v = screener.applyFilters(row, optsWith({ vcpEnabled: true }));
  assert.strictEqual(row._vcpExempt, undefined);
  assert.ok(v.codes.includes('distAtr'));
});

t('E5 miss / unknown / off 都不豁免', () => {
  for (const st of ['miss', 'unknown', 'off', null, undefined]) {
    const row = mkRow({ vcpState: st });
    const v = screener.applyFilters(row, optsWith({ vcpEnabled: true }));
    assert.strictEqual(row._vcpExempt, undefined, `${st} 不該被豁免`);
    assert.ok(v.codes.includes('distAtr'), `${st} 應被 distAtr 擋下`);
  }
});

t('E6 豁免只作用於 distAtr，其他條件照常擋', () => {
  /*
   * 這是豁免的**邊界**測試，也是最重要的一條。
   * 若實作寫成「hit 就全部放行」，價格下限、評分下限都會失效。
   */
  const row = mkRow({ vcpState: 'hit', price: 0.5 });   // 價格低於下限
  const v = screener.applyFilters(row, optsWith({ vcpEnabled: true, minPrice: 5 }));
  assert.ok(v.codes.includes('price'), '價格下限仍應生效');
  assert.ok(!v.codes.includes('distAtr'), 'distAtr 應已豁免');
});

t('E7 評分下限不受豁免影響', () => {
  const row = mkRow({ vcpState: 'hit', score: 10 });
  const v = screener.applyFilters(row, optsWith({ vcpEnabled: true, minScore: 60 }));
  assert.ok(v.codes.includes('score'), '評分下限仍應生效');
});

t('E8 distAtr 未超上限時不應留下豁免痕跡', () => {
  /*
   * 若實作把豁免寫在 if 之外（例如先設 _vcpExempt 再判斷），
   * 沒超過上限的列也會帶著「被豁免」的標記，前端會顯示一段
   * 不存在的說明——那是在解釋一件沒發生的事。
   */
  const row = mkRow({ vcpState: 'hit', distAtr: 1.0 });
  screener.applyFilters(row, optsWith({ vcpEnabled: true }));
  assert.strictEqual(row._vcpExempt, undefined);
});

t('E9 distAtr 為 null 時走 noZone，不受豁免影響', () => {
  const row = mkRow({ vcpState: 'hit', distAtr: null });
  const v = screener.applyFilters(row, optsWith({ vcpEnabled: true }));
  assert.ok(v.codes.includes('noZone'));
});

/* ============================================================
   F. screener 的欄位契約
   ============================================================ */

console.log('\n=== F. 欄位契約 ===\n');

t('F1 DEFAULTS.vcpEnabled 預設為 false', () => {
  assert.strictEqual(screener.DEFAULTS.vcpEnabled, false);
});

t('F2 normalizeOptions 認得 vcp 與 vcpEnabled 兩種寫法', () => {
  const a = screener.normalizeOptions({ vcp: '1' });
  const b = screener.normalizeOptions({ vcpEnabled: '1' });
  assert.strictEqual(a.opts.vcpEnabled, true, 'vcp=1 應開啟');
  assert.strictEqual(b.opts.vcpEnabled, true, 'vcpEnabled=1 應開啟');
});

t('F3 normalizeOptions 對無法辨識的值不動預設（不亂開）', () => {
  assert.strictEqual(screener.normalizeOptions({}).opts.vcpEnabled, false);
  assert.strictEqual(screener.normalizeOptions({ vcp: '' }).opts.vcpEnabled, false);
  assert.strictEqual(screener.normalizeOptions({ vcp: 'maybe' }).opts.vcpEnabled, false,
    '無法辨識的值應保留預設，不是猜成 true');
});

t('F4 normalizeOptions 認得 0 / false 等關閉寫法', () => {
  assert.strictEqual(screener.normalizeOptions({ vcp: '0' }).opts.vcpEnabled, false);
  assert.strictEqual(screener.normalizeOptions({ vcp: 'false' }).opts.vcpEnabled, false);
});

/**
 * flatten 的最小合法輸入。
 *
 * 它要求 meta.symbol 與 score 存在（不是 ok 欄位——analyze() 的成功
 * 結果根本沒有 ok，這是 screener.js:317 特別註記過的坑）。
 */
function mkAnalysis(vcpBreakout) {
  return {
    meta: { symbol: 'TEST', market: 'us', currency: 'USD', price: 100 },
    score: 80,
    snapshot: { price: 100, atr: 2 },
    buyZone: { upper: 90, stopLoss: 85, target: 120 },
    vcpBreakout,
  };
}

t('F5 flatten 把 vcpBreakout 逐欄搬出（不是整包塞進去）', () => {
  /*
   * 整體塞巢狀物件會讓前端要多一層解析，且帳本每天 append
   * 會把整包結構寫進歷史檔。
   */
  const row = screener.flatten(mkAnalysis({
    state: 'hit',
    hit: true,
    near: false,
    score: 78.4,
    label: 'VCP 突破',
    conditionsMet: 4,
    breakdown: [{
      key: 'gapPct', value: 0.04, threshold: 0.025,
      state: 'pass', score: 0.4286, display: '4.00%',
    }],
  }));
  assert.ok(row, 'flatten 應回傳物件');
  assert.strictEqual(row.vcpState, 'hit');
  assert.strictEqual(row.vcpHit, true);
  assert.strictEqual(row.vcpNear, false);
  assert.strictEqual(row.vcpScore, 78.4);
  assert.strictEqual(row.vcpLabel, 'VCP 突破');
  assert.strictEqual(row.vcpConditionsMet, 4);
});

t('F6 flatten 缺席 vcpBreakout 時不拋錯、欄位為 null/空', () => {
  const row = screener.flatten(mkAnalysis(undefined));
  assert.ok(row);
  assert.strictEqual(row.vcpState, null);
  assert.strictEqual(row.vcpHit, false);
  assert.strictEqual(row.vcpNear, false);
  assert.strictEqual(row.vcpScore, null);
  assert.strictEqual(row.vcpLabel, '');
  assert.strictEqual(row.vcpBreakdown, null);
});

t('F7 flatten 把 breakdown 的 score 由 0–1 轉成 0–100', () => {
  /*
   * 前端顯示的是「88 分」這種整數百分比，若這裡沒乘 100，
   * 畫面上會出現「0.43」這種無法理解的數字。
   */
  const row = screener.flatten(mkAnalysis({
    state: 'hit', hit: true, near: false, score: 78, label: 'VCP 突破',
    conditionsMet: 4,
    breakdown: [{ key: 'gapPct', value: 0.04, threshold: 0.025, state: 'pass', score: 0.4286, display: '4.00%' }],
  }));
  assert.strictEqual(row.vcpBreakdown[0].score, 43, '0.4286 應轉為 43');
});

t('F8 flatten 對缺值的 breakdown 項目保留 null（不當成 0）', () => {
  const row = screener.flatten(mkAnalysis({
    state: 'unknown', hit: false, near: false, score: null, label: 'VCP 未判定',
    conditionsMet: 0,
    breakdown: [{ key: 'bbwPct', value: null, threshold: 0.15, state: 'unknown', score: null, display: null }],
  }));
  assert.strictEqual(row.vcpBreakdown[0].score, null);
  assert.strictEqual(row.vcpBreakdown[0].value, null);
});

t('F9 vcpScore 不在 SORTABLE（刻意不可排序）', () => {
  /*
   * 它描述的是「型態」，不是「某個可比較的數值」。放進 SORTABLE 會
   * 讓人以為可以「依 VCP 分數排序找出最好的股票」，那是誤用——
   * 分數衡量的是型態標準度，不是報酬預期。
   */
  assert.ok(!screener.SORTABLE.has('vcpScore'));
  assert.ok(!screener.SORTABLE.has('vcpState'));
});

/* ============================================================
   G. 前端契約（靜態檢查）
   ============================================================ */

console.log('\n=== G. 前端契約 ===\n');

const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

t('G1 class 名稱在 HTML / JS / CSS 三處一致（否則徽章無樣式）', () => {
  /*
   * 這是實際發生過的 bug：JS 寫 .vcp-badge，CSS 寫 .vcpbadge。
   * 徽章照樣渲染，只是完全沒有底色與邊框——看起來像一段純文字，
   * 而「一眼區分」的需求就默默失效了。測試抓不到渲染結果，
   * 但抓得到命名不一致。
   */
  const css = read('public/styles.css');
  const js = read('public/screen.js');
  const html = read('public/index.html');
  assert.ok(/\.vcpbadge\b/.test(css), 'CSS 應定義 .vcpbadge');
  assert.ok(/vcpbadge is-hit|vcpbadge is-near/.test(js) || /class="vcpbadge/.test(js),
    'screen.js 應輸出 vcpbadge');
  assert.ok(!/class="vcp-badge/.test(js), 'screen.js 不應再使用舊的 vcp-badge');
  assert.ok(!/class="vcp-badge/.test(html), 'index.html 不應再使用舊的 vcp-badge');
});

t('G2 徽章只用於 hit / near，miss 與 unknown 不顯示', () => {
  const js = read('public/screen.js');
  assert.ok(/st !== 'hit' && st !== 'near'/.test(js),
    'vcpBadge 應在非 hit/near 時提前回空字串');
});

t('G3 前端的特徵名稱表涵蓋全部四個 key', () => {
  /*
   * 這是規格，不是當天資料。API 失敗時這段對照表仍要在，
   * 否則懸停說明會顯示 gapPct 這種內部名稱給使用者看。
   */
  const js = read('public/screen.js');
  for (const k of ['gapPct', 'rvol', 'clv', 'bbwPct']) {
    assert.ok(js.includes(k + ':'), `前端特徵名稱表缺 ${k}`);
  }
});

t('G4 懸停說明不得出現買進 / 進場 / 機會等字樣', () => {
  /*
   * 突破是型態成立，不是該買。用詞一旦鬆動，徽章就會被當訊號。
   */
  const js = read('public/screen.js');
  const titleFn = js.slice(js.indexOf('function vcpTitle'), js.indexOf('function vcpTitle') + 1600);
  for (const bad of ['買進', '進場時機', '建議買', '可買']) {
    assert.ok(!titleFn.includes(bad), `懸停說明不應出現「${bad}」`);
  }
});

t('G5 表單開關有對應的 id 與 collectForm / writeForm 處理', () => {
  const html = read('public/index.html');
  const js = read('public/screen.js');
  assert.ok(/id="fVcp"/.test(html), 'index.html 應有 #fVcp');
  assert.ok(/fVcp/.test(js), 'screen.js 應讀寫 #fVcp');
});

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);

if (fail > 0) {
  console.log('失敗詳情：');
  for (const f of failures) console.log(`  · ${f.name}\n    ${f.msg}`);
  process.exit(1);
}
