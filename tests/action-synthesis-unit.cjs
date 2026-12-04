#!/usr/bin/env node
'use strict';

/**
 * Action Synthesis（行動建議統合引擎）— 單元測試（全離線、零依賴）
 * ================================================================
 * 執行：node tests/action-synthesis-unit.cjs
 *
 * ── 這支測試為什麼必須存在 ────────────────────────────────
 *
 * synthesize() 的全部價值都在「順序」與「否決」上，而這兩件事
 * **在畫面上看不出來**：
 *
 *   · 一檔 95 分但見頂的股票，若否決沒生效，卡片會顯示
 *     「🟢 多頭回測 / 分批佈局」——看起來完全正常，甚至更好看。
 *   · 一檔盈虧比 0.7 的突破股，若第二條否決漏了，會顯示
 *     「🟢 突破確認」——也是看起來合理。
 *
 * 也就是說，**接錯線的版本比正確版本更好看**。這類 bug 不會被
 * 肉眼發現，只會被專門餵反例的測試抓到。
 *
 * ── 每個斷言都同時檢查兩件事 ──────────────────────────────
 *   ① 結論（actionCode 是什麼）
 *   ② 歸因（為什麼是它 —— vetoes / setup.why / caveats）
 * 只看結論的話，「否決」與「劇本匹配」碰巧給出同一個代碼時，
 * 邏輯整個反了也測不出來。
 */

const assert = require('assert');
const AS = require('../lib/action-synthesis');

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

function section(title) {
  console.log(`\n${title}`);
}

/**
 * 一支「什麼條件都剛好滿足」的股票。
 *
 * 刻意讓每個數字都貼著門檻內側（評分 75 > 70、盈虧比 2.0 > 1.2、
 * 距 MA20 1.0 < 1.5、距底 8% < 15%），這樣任何一項「往壞的方向
 * 只改一點」的變體都能精準驗證單一條件的作用——
 * 而不是一次改三項，然後說「反正它變了」。
 */
function baseInput(over) {
  const o = over || {};
  const analysis = Object.assign({
    meta: { symbol: 'TEST', price: 100, name: 'Test Inc' },
    snapshot: { price: 100, distMa20Atr: 1.0, atr: 2 },
    score: 75,
    verdict: { level: 'buy', label: '可分批佈局', tone: 'positive' },
    buyZone: {
      lower: 96,
      upper: 98,
      stopLoss: 92,
      target: 110,
      riskReward: 2.0,
      targetSource: 'atr',
    },
    /* 預設不給 vcp / troughQuality，讓各測試自己加 */
  }, o.analysis || {});

  /*
   * equity / riskPct 也走 top，不是獨立參數。
   *
   * 這裡原本寫成 `equity: 100000`（固定值），於是呼叫端傳
   * `{equity: undefined}` 或 `{equity: 100}` 都被無聲覆蓋，
   * 三條測試因此誤報失敗——**是測試的錯，不是實作的錯**。
   * 這正是「測試也要當成被測物來檢查」的理由：
   * 一個永遠用固定輸入的測試，驗不到它宣稱要驗的東西。
   */
  return Object.assign({
    analysis,
    bundle: o.bundle !== undefined ? o.bundle : { risk: 'none', bias: 'bullish', conflicts: [] },
    thermometer: o.thermometer !== undefined ? o.thermometer : { riskMultiplier: 1, riskPct: 1, temperature: 'warm', label: '偏熱' },
    equity: o.equity,
    riskPct: o.baseRiskPct,
    troughQuality: o.troughQuality,
    cfg: o.cfg,
  }, o.top || {});
}

/* 明確注入 positionSize，不依賴 require('./gate') 的副作用。
   理由：這支測試要驗的是「synthesize 有沒有正確使用 sizer」，
   不是「gate 裡的 positionSize 對不對」（那由 gate-unit 負責）。
   用真的 gate 會讓兩支測試的失敗原因糾纏在一起。 */
const deps = { positionSize: require('../lib/gate').positionSize };

/* ============================================================
   一、空輸入與防禦
   ============================================================ */

section('一、空輸入與防禦');

t('A1 沒有 analysis 時回 ok:false 而不是拋錯', () => {
  const r = AS.synthesize(null, deps);
  assert.strictEqual(r.ok, false);
  assert.ok(r.reason.includes('缺少分析結果'));
  /* 空殼也要有這幾個鍵，否則前端 r.caveats.map 會炸 */
  assert.deepStrictEqual(r.caveats, ['缺少分析結果']);
  assert.strictEqual(r.actionCode, null);
  assert.strictEqual(r.primaryConflict, null);
});

t('A2 只有 analysis 沒有任何訊號源時，仍能產出結論並揭露缺值', () => {
  const r = AS.synthesize({
    analysis: {
      meta: { price: 100 },
      snapshot: { price: 100, distMa20Atr: 0.5 },
      score: 80,
      buyZone: { lower: 97, upper: 99, stopLoss: 94, target: 108, riskReward: 2.2 },
    },
    equity: 100000,
    riskPct: 1,
  }, deps);

  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.vetoed, false);
  assert.ok(r.caveats.length >= 3, `應該有多條缺值揭露，實得 ${r.caveats.length}`);
  /* 缺 bundle 要明確說「未套用見頂風險否決」，不能靜默放行 */
  assert.ok(r.caveats.some((c) => c.includes('未套用見頂風險否決')),
    '必須揭露「沒有套用否決」——靜默放行會讓人以為檢查過了');
  /* 缺 thermometer 要揭露「未套用環境係數」 */
  assert.ok(r.caveats.some((c) => c.includes('未套用環境係數')));
});

t('A3 全空 analysis（只有空物件）不拋錯，且不謊報任何數字', () => {
  const r = AS.synthesize({ analysis: {} }, deps);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.levels.price, null);
  assert.strictEqual(r.levels.stop, null);
  assert.strictEqual(r.inputs.score, null);
  /* 關鍵：不能是 0。0 的意思是「算出來是 0」，null 是「不知道」 */
  assert.notStrictEqual(r.levels.price, 0);
});

/* ============================================================
   二、第一層：風險一票否決
   ============================================================ */

section('二、第一層：風險一票否決');

t('B1 bundle.risk=high 時，95 分的高分股仍被判 AVOID_CHASE', () => {
  /* 這是整個模組最重要的一條。刻意給 95 分 + 完美盈虧比，
     確認風控能翻掉它。若這條失效，使用者會在高分股做頭時被建議買進。 */
  const r = AS.synthesize(baseInput({
    analysis: { score: 95 },
    bundle: { risk: 'high', bias: 'bearish', conflicts: [], winner: { label: '過熱噴出' } },
  }), deps);

  assert.strictEqual(r.actionCode, 'AVOID_CHASE', '高分不能抵消見頂否決');
  assert.strictEqual(r.vetoed, true);
  assert.strictEqual(r.primaryVeto.id, 'signal-risk-high');
  assert.ok(r.actionLabel.includes('暫緩追價'));
  /* 否決理由要帶出見頂型態名稱，讓使用者知道是什麼頂 */
  assert.ok(r.primaryVeto.why.includes('過熱噴出'), `why 應含型態名：${r.primaryVeto.why}`);
});

t('B2 bundle.risk=elevated 不否決，只降級成 caveat', () => {
  /* 'elevated' 的意思是「訊號不夠新鮮」，那是注意事項不是否決。
     若這裡也否決，會把大量正常標的誤殺。 */
  const r = AS.synthesize(baseInput({
    bundle: { risk: 'elevated', bias: 'bullish', conflicts: [], winner: { label: '多頭轉折' } },
  }), deps);

  assert.strictEqual(r.vetoed, false);
  assert.notStrictEqual(r.actionCode, 'AVOID_CHASE');
  assert.ok(r.caveats.some((c) => c.includes('偏高')), 'elevated 要進 caveats');
});

t('B3 盈虧比 0.8 < 1.2 時判 WAIT_PULLBACK', () => {
  const r = AS.synthesize(baseInput({
    analysis: { buyZone: { lower: 96, upper: 98, stopLoss: 92, target: 100, riskReward: 0.8 } },
  }), deps);

  assert.strictEqual(r.actionCode, 'WAIT_PULLBACK');
  assert.strictEqual(r.vetoed, true);
  assert.strictEqual(r.primaryVeto.id, 'low-risk-reward');
  assert.ok(r.primaryVeto.why.includes('0.8'));
});

t('B4 盈虧比剛好 1.2（門檻值）不否決', () => {
  /* 邊界：門檻是「< 1.2」不是「<=」。等於時放行。
     這條與 analyzer 的 positionHint 同一門檻，必須一致。 */
  const r = AS.synthesize(baseInput({
    analysis: { buyZone: { lower: 96, upper: 98, stopLoss: 92, target: 100, riskReward: 1.2 } },
  }), deps);
  assert.strictEqual(r.vetoed, false);
});

t('B5 盈虧比 1.19（差 0.01）就否決', () => {
  const r = AS.synthesize(baseInput({
    analysis: { buyZone: { lower: 96, upper: 98, stopLoss: 92, target: 100, riskReward: 1.19 } },
  }), deps);
  assert.strictEqual(r.actionCode, 'WAIT_PULLBACK');
});

t('B6 盈虧比為 null 時**不**否決，但明確揭露「沒做把關」', () => {
  /* 這是本專案最反覆犯的錯：null 不是 0。
     若把 null 當 0 處理，所有「目標價缺值」的股票都會被誤判成
     「盈虧比太低」，使用者看到的是「系統建議等回檔」，
     而真相是「系統不知道盈虧比」。 */
  const r = AS.synthesize(baseInput({
    analysis: { buyZone: { lower: 96, upper: 98, stopLoss: 92, target: null, riskReward: null } },
  }), deps);

  assert.strictEqual(r.vetoed, false, 'rr=null 不可以被當成 rr=0 去否決');
  assert.strictEqual(r.inputs.riskReward, null);
  assert.ok(r.caveats.some((c) => c.includes('未做盈虧比把關')),
    '必須說「沒把關」，不能靜默');
});

t('B7 兩條否決同時成立時，兩條都保留且 severity 高的在前', () => {
  /* signal-bundle 的原則：衝突不做消解，做成揭露。
     只顯示第一條會讓使用者「解決了一條才發現還有第二條」。 */
  const r = AS.synthesize(baseInput({
    bundle: { risk: 'high', bias: 'bearish', conflicts: [], winner: { label: '頭肩頂' } },
    analysis: { buyZone: { lower: 96, upper: 98, stopLoss: 92, target: 99, riskReward: 0.6 } },
  }), deps);

  assert.strictEqual(r.vetoes.length, 2, `應有兩條否決，實得 ${r.vetoes.length}`);
  assert.strictEqual(r.vetoes[0].id, 'signal-risk-high', 'severity 2 的要在前');
  assert.strictEqual(r.vetoes[1].id, 'low-risk-reward');
  /* 最終代碼跟隨最嚴重那條 */
  assert.strictEqual(r.actionCode, 'AVOID_CHASE');
});

t('B8 否決時仍揭露「本來會是哪一種劇本」（shadowed）', () => {
  /* 這不是安慰獎：使用者需要知道「值不值得放回觀察名單」。
     被盈虧比否決的突破股，等回檔後仍是好標的；
     被見頂否決的，可能結構已經壞了。處置不同。 */
  const r = AS.synthesize(baseInput({
    analysis: {
      buyZone: { lower: 96, upper: 98, stopLoss: 92, target: 99, riskReward: 0.6 },
      vcpBreakout: { hit: true, state: 'hit', conditionsMet: 4, conditionsTotal: 4 },
    },
  }), deps);

  assert.strictEqual(r.actionCode, 'WAIT_PULLBACK');
  assert.strictEqual(r.setup.code, 'BREAKOUT_CONFIRM', '被否決但劇本仍要算出來');
  assert.strictEqual(r.setup.shadowed, true);
});

/* ============================================================
   三、第二層：交易劇本
   ============================================================ */

section('三、第二層：交易劇本');

t('C1 vcpBreakout.hit=true → BREAKOUT_CONFIRM', () => {
  const r = AS.synthesize(baseInput({
    analysis: { vcpBreakout: { hit: true, state: 'hit', conditionsMet: 4, conditionsTotal: 4 } },
  }), deps);
  assert.strictEqual(r.actionCode, 'BREAKOUT_CONFIRM');
  assert.ok(r.setup.why.includes('四條門檻'));
});

t('C2 見底 qualified 且距底 8% → TROUGH_RECOVERY', () => {
  const r = AS.synthesize(baseInput({
    analysis: { score: 60, snapshot: { price: 100, distMa20Atr: 3 } },
    troughQuality: { qualified: true, score: 88, stageLabel: '破底翻', aboveTroughPct: 8 },
  }), deps);
  assert.strictEqual(r.actionCode, 'TROUGH_RECOVERY');
});

t('C3 見底 qualified 但距底 25% > 15% → 不採用見底劇本', () => {
  /* 距底 25% 已經是「追高」，不是「支撐區低吸」。
     若這裡仍判 TROUGH_RECOVERY，等於叫使用者去追一個已漲 25% 的底。 */
  const r = AS.synthesize(baseInput({
    troughQuality: { qualified: true, score: 88, stageLabel: '破底翻', aboveTroughPct: 25 },
  }), deps);
  assert.notStrictEqual(r.actionCode, 'TROUGH_RECOVERY');
});

t('C4 見底 qualified 但距底為負（已跌破底部）→ 不採用見底劇本', () => {
  /* ⚠ 這條是關鍵反例：aboveTroughPct = -5 在數值上「< 15」，
     若不卡 >= 0，一根破底長黑會被標成「見底修復 / 支撐區低吸」，
     結論完全相反。 */
  const r = AS.synthesize(baseInput({
    analysis: { score: 50, snapshot: { price: 100, distMa20Atr: 4 } },
    troughQuality: { qualified: true, score: 88, aboveTroughPct: -5 },
  }), deps);
  assert.strictEqual(r.actionCode, 'NEUTRAL_WATCH',
    '破底不可以被讀成「更貼底所以更好」');
});

t('C5 qualified=false 就算距底 3% 也不算見底劇本', () => {
  const r = AS.synthesize(baseInput({
    analysis: { score: 55, snapshot: { price: 100, distMa20Atr: 4 } },
    troughQuality: { qualified: false, score: null, aboveTroughPct: 3, reason: '趨勢階梯未過' },
  }), deps);
  assert.strictEqual(r.actionCode, 'NEUTRAL_WATCH');
});

t('C6 評分 75 且距 MA20 1.0 ATR → BULL_PULLBACK', () => {
  const r = AS.synthesize(baseInput({}), deps);
  assert.strictEqual(r.actionCode, 'BULL_PULLBACK');
});

t('C7 評分 69（差 1 分）→ NEUTRAL_WATCH', () => {
  const r = AS.synthesize(baseInput({ analysis: { score: 69 } }), deps);
  assert.strictEqual(r.actionCode, 'NEUTRAL_WATCH');
});

t('C8 距 MA20 1.6 ATR（超過 1.5）→ NEUTRAL_WATCH', () => {
  const r = AS.synthesize(baseInput({
    analysis: { snapshot: { price: 100, distMa20Atr: 1.6 } },
  }), deps);
  assert.strictEqual(r.actionCode, 'NEUTRAL_WATCH');
});

t('C9 距 MA20 為負（跌破均線）→ 不算多頭回測', () => {
  /* 「回測」的前提是還在均線上方。跌破 MA20 是趨勢破壞，
     不是更好的進場點。 */
  const r = AS.synthesize(baseInput({
    analysis: { snapshot: { price: 100, distMa20Atr: -1.0 } },
  }), deps);
  assert.strictEqual(r.actionCode, 'NEUTRAL_WATCH');
});

t('C10 劇本優先序：跳空突破優先於見底修復', () => {
  /* 兩者同時成立時，突破的證據更硬（四條可量測門檻 vs 型態先驗）。
     註：vcpBreakout 欄位是跳空突破（跳空+RVOL+CLV+BBW），
     與 v3.0 型態層的 VCP 不同；欄位名保留、顯示名已改。 */
  const r = AS.synthesize(baseInput({
    analysis: { vcpBreakout: { hit: true, state: 'hit', conditionsMet: 4, conditionsTotal: 4 } },
    troughQuality: { qualified: true, score: 92, aboveTroughPct: 5 },
  }), deps);
  assert.strictEqual(r.actionCode, 'BREAKOUT_CONFIRM', '同分時突破優先');
});

/* ============================================================
   四、第三層：倉位試算
   ============================================================ */

section('四、第三層：倉位試算');

t('D1 正常情況算出股數與金額，且兩者一致', () => {
  const r = AS.synthesize(baseInput({}), deps);
  const s = r.sizing;
  assert.strictEqual(s.applicable, true);
  assert.ok(s.shares > 0, `股數應 > 0，實得 ${s.shares}`);
  assert.ok(s.amount > 0);
  /* 金額必須等於 股數 × 進場價（進場價 = buyZone.upper = 98） */
  assert.strictEqual(s.amount, Math.round(s.shares * 98 * 100) / 100);
  /* riskPct 1% × 100000 = 1000 預算；riskPerShare = 98 - 92 = 6 → 166 股 */
  assert.strictEqual(s.shares, 166, `1% × 100k / 6 = 166 股，實得 ${s.shares}`);
});

t('D2 否決時不提供部位（shares=0、applicable=false）', () => {
  /* ⚠ 這是最容易寫錯、也最危險的一處。
     若不論否決與否都照算，畫面會同時出現：
       🔴 暫緩追價 / 逢高減碼
       建議部位：166 股（約 $16,268）
     使用者會讀後面那一行——因為它是數字，看起來更具體。 */
  const r = AS.synthesize(baseInput({
    bundle: { risk: 'high', bias: 'bearish', conflicts: [], winner: { label: '過熱噴出' } },
  }), deps);

  assert.strictEqual(r.actionCode, 'AVOID_CHASE');
  assert.strictEqual(r.sizing.applicable, false);
  assert.strictEqual(r.sizing.shares, 0);
  assert.strictEqual(r.sizing.amount, 0);
  assert.strictEqual(r.suggestedShares, 0);
  assert.ok(r.sizing.note.includes('風控已否決'));
});

t('D3 環境係數 0.5 時風險預算減半，股數也減半', () => {
  const full = AS.synthesize(baseInput({}), deps);
  const half = AS.synthesize(baseInput({
    thermometer: { riskMultiplier: 0.5, riskPct: 0.5, temperature: 'cold', label: '壓力' },
  }), deps);

  assert.strictEqual(half.sizing.riskPct, 0.5);
  assert.strictEqual(half.regime.capped, true);
  assert.ok(half.sizing.shares < full.sizing.shares,
    `係數 0.5 應讓股數變少（${half.sizing.shares} vs ${full.sizing.shares}）`);
  /* 0.5% × 100000 / 6 = 83 股 */
  assert.strictEqual(half.sizing.shares, 83);
});

t('D4 環境係數不存在時退回 1，不懲罰使用者', () => {
  /* 這是 market-thermometer 自己的原則：不因為「我們取不到資料」
     而建議使用者縮手。一次 FRED 逾時就砍半倉位，這種功能會被關掉。 */
  const r = AS.synthesize(baseInput({ thermometer: null }), deps);
  assert.strictEqual(r.regime.multiplier, 1);
  assert.strictEqual(r.regime.capped, false);
  assert.strictEqual(r.regime.known, false);
});

t('D5 停損高於進場價時不試算，並說明原因', () => {
  const r = AS.synthesize(baseInput({
    analysis: { buyZone: { lower: 96, upper: 98, stopLoss: 105, target: 110, riskReward: 2 } },
  }), deps);
  assert.strictEqual(r.sizing.applicable, false);
  assert.strictEqual(r.sizing.shares, 0);
  assert.ok(r.sizing.note.includes('未低於進場價'));
});

t('D6 未提供帳戶規模時用預設值，並明確標記「假設」', () => {
  const r = AS.synthesize(baseInput({ equity: undefined }), deps);
  assert.strictEqual(r.sizing.equity, 100000);
  assert.strictEqual(r.sizing.equityAssumed, true);
  assert.ok(r.caveats.some((c) => c.includes('假設')), '必須標記是假設值');
});

t('D7 沒有 positionSize 可注入時誠實降級（瀏覽器情境）', () => {
  /* 瀏覽器拿不到 lib/gate.js（不在靜態白名單），所以 positionSize 缺席。
     這時要說「只提供價位不提供股數」，而不是偷偷回 0 股
     ——0 股的意思是「風控算過了，答案是 0」。 */
  const r = AS.synthesize(baseInput({}), { positionSize: null });
  assert.strictEqual(r.sizing.applicable, false);
  assert.strictEqual(r.sizing.shares, 0);
  assert.ok(r.sizing.note.includes('未載入倉位計算模組'));
});

t('D8 風險預算過小時，positionSize 回 0 股並帶原因', () => {
  /* 帳戶 100 元、停損距離 6 元 → 1% = 1 元，買不到 1 股。
     這是 gate.positionSize 的既有行為，這裡確認統合層有把它傳遞出去。 */
  const r = AS.synthesize(baseInput({ equity: 100 }), deps);
  assert.strictEqual(r.sizing.applicable, true, '參數合法，算得出結論');
  assert.strictEqual(r.sizing.shares, 0, '結論就是 0 股');
  assert.ok(r.sizing.note.length > 0, '必須說明為什麼是 0');
});

/* ============================================================
   五、第三層（續）：人話摘要與衝突
   ============================================================ */

section('五、人話摘要與衝突');

t('E1 摘要不超過 60 字', () => {
  const r = AS.synthesize(baseInput({}), deps);
  assert.ok(r.oneLineSummary.length <= 60,
    `摘要 ${r.oneLineSummary.length} 字超過上限：${r.oneLineSummary}`);
  assert.ok(r.oneLineSummary.length > 5, '摘要不該是空的');
});

t('E2 摘要同時包含優勢與風險（有「但」）', () => {
  /* 只說好話是廣告。使用者的決策品質取決於他知不知道最可能虧錢的原因。 */
  const r = AS.synthesize(baseInput({}), deps);
  assert.ok(r.oneLineSummary.includes('但'), `摘要應含轉折：${r.oneLineSummary}`);
});

t('E3 否決時摘要說明「為什麼被否決」', () => {
  const r = AS.synthesize(baseInput({
    bundle: { risk: 'high', bias: 'bearish', conflicts: [], winner: { label: '過熱噴出' } },
  }), deps);
  assert.ok(r.oneLineSummary.includes('見頂') || r.oneLineSummary.includes('風險'),
    `否決摘要應點出原因：${r.oneLineSummary}`);
});

t('E4 primaryConflict 取 severity 最高的一條', () => {
  const r = AS.synthesize(baseInput({
    bundle: {
      risk: 'none',
      bias: 'neutral',
      conflicts: [
        { id: 'a', severity: 'low', resolution: '低', why: 'w1', sides: [] },
        { id: 'b', severity: 'high', resolution: '高', why: 'w2', sides: [{ kind: 'peak', label: '見頂' }] },
        { id: 'c', severity: 'medium', resolution: '中', why: 'w3', sides: [] },
      ],
    },
  }), deps);

  assert.ok(r.primaryConflict);
  assert.strictEqual(r.primaryConflict.id, 'b');
  assert.strictEqual(r.primaryConflict.resolution, '高');
  assert.strictEqual(r.primaryConflict.sides.length, 1);
});

t('E5 沒有 conflicts 時 primaryConflict 是 null（不是空物件）', () => {
  const r = AS.synthesize(baseInput({ bundle: { risk: 'none', bias: 'neutral', conflicts: [] } }), deps);
  assert.strictEqual(r.primaryConflict, null);
});

t('E6 conflicts 為 undefined 時不拋錯', () => {
  const r = AS.synthesize(baseInput({ bundle: { risk: 'none', bias: 'neutral' } }), deps);
  assert.strictEqual(r.primaryConflict, null);
  assert.strictEqual(r.ok, true);
});

t('E7 現價高於進場上緣時，明確揭露「需等回檔」', () => {
  /* ⚠ 實測 AAPL（2026-12）踩到的真問題：
     買區 333.59–339.33、現價 351.19，結論「🟢 見底修復 / 支撐區低吸」，
     建議 72 股。每個欄位都對，但**建議不可執行**——
     你不可能在 351 元低吸一個 339 元的區間。

     若不明說，使用者只有兩條路：追價買進（破壞風控前提），
     或看著卡片不知道從何下手。 */
  const r = AS.synthesize({
    analysis: {
      meta: { price: 351.19 },
      snapshot: { price: 351.19, distMa20Atr: 0.13 },
      score: 60,
      buyZone: { lower: 333.59, upper: 339.33, stopLoss: 325.61, target: 363.26, riskReward: 1.74 },
    },
    troughQuality: { qualified: true, score: 60.9, aboveTroughPct: 8 },
    equity: 100000,
    riskPct: 1,
  }, deps);

  assert.ok(r.caveats.some((c) => c.includes('需等回檔')),
    `必須揭露「現價高於進場區」：${r.caveats.join(' | ')}`);
  /* 而且要在最前面——它是唯一「不處理就不能下單」的資訊 */
  assert.ok(r.caveats[0].includes('需等回檔'), '這一條必須排在 caveats 第一位');
});

t('E8 現價在進場區內時不誤報「需等回檔」', () => {
  /* 對照組。沒有這條，「永遠都報」的實作也會讓 E7 全綠。 */
  const r = AS.synthesize(baseInput({
    analysis: { meta: { price: 97 }, snapshot: { price: 97, distMa20Atr: 1.0 } },
  }), deps);
  assert.ok(!r.caveats.some((c) => c.includes('需等回檔')),
    `不該誤報：${r.caveats.join(' | ')}`);
});

t('E8b 現價只高出上緣 0.9%（低於 1% 門檻）時不報', () => {
  /* ── 這條釘住一個「狼來了」隱患 ────────────────────────────
   *
   * analyzer 的 buyZone.upper = min(anchor*1.004, price*0.999)。
   * 那個 `price*0.999` 讓 upper **幾何上永遠略低於現價**，
   * 所以門檻若設成 0.1%，每一檔股票都會被標上「需等回檔」。
   *
   * 實測（2026-12）四檔：門檻 0.1% → 4/4 全中（MSFT 只差 0.9%）；
   * 門檻 1% → 3/4 中，MSFT 正確放行。
   *
   * 一個永遠成立的警示會訓練使用者忽略整個 caveats 區塊，
   * 連帶把「見頂」「盈虧比不足」這些真警示也一起忽略。
   *
   * 若有人把 priceAboveZonePct 調回 0.1，這條會立刻變紅。 */
  const r = AS.synthesize({
    analysis: {
      meta: { price: 106.7 },
      snapshot: { price: 106.7, distMa20Atr: 1.0 },
      score: 75,
      buyZone: { lower: 100, upper: 105.75, stopLoss: 98, target: 118, riskReward: 2.4 },
    },
    equity: 100000,
  }, deps);
  /* (106.7 - 105.75) / 105.75 = 0.90% */
  assert.ok(!r.caveats.some((c) => c.includes('需等回檔')),
    `差 0.9% 不該警示：${r.caveats.join(' | ')}`);

  /* 對照：差 3% 就該報 */
  const r2 = AS.synthesize({
    analysis: {
      meta: { price: 108.9 },
      snapshot: { price: 108.9, distMa20Atr: 1.0 },
      score: 75,
      buyZone: { lower: 100, upper: 105.75, stopLoss: 98, target: 120, riskReward: 2.4 },
    },
    equity: 100000,
  }, deps);
  assert.ok(r2.caveats.some((c) => c.includes('需等回檔')), '差 3% 就該警示');
});

t('E9 低評分但結論正向時，給出「兩把尺」的說明', () => {
  /* 47 分 + 🟢 低吸 在畫面上看起來像 bug，實際上是兩個不同的尺。
     不解釋的話，使用者會以為系統算錯，然後開始不信任所有數字。 */
  const r = AS.synthesize({
    analysis: {
      meta: { price: 100 },
      snapshot: { price: 100, distMa20Atr: 0.5 },
      score: 47.1,
      buyZone: { lower: 96, upper: 98, stopLoss: 92, target: 110, riskReward: 2.0 },
    },
    troughQuality: { qualified: true, score: 88, aboveTroughPct: 5 },
    equity: 100000,
  }, deps);

  assert.strictEqual(r.actionCode, 'TROUGH_RECOVERY');
  assert.ok(r.scoreConsistency, '低分 + 正向結論 必須有說明');
  assert.strictEqual(r.scoreConsistency.gap, true);
  assert.ok(r.scoreConsistency.note.includes('不同'));
});

t('E10 高分但被否決時，說明「時效性優先於評分」', () => {
  const r = AS.synthesize(baseInput({
    analysis: { score: 88 },
    bundle: { risk: 'high', bias: 'bearish', conflicts: [], winner: { label: '過熱噴出' } },
  }), deps);

  assert.strictEqual(r.actionCode, 'AVOID_CHASE');
  assert.ok(r.scoreConsistency, '高分 + 否決 必須有說明');
  assert.ok(r.scoreConsistency.note.includes('時效'));
});

t('E11 評分與結論一致時 scoreConsistency 是 null', () => {
  const r = AS.synthesize(baseInput({}), deps);  /* 75 分 + 綠色 */
  assert.strictEqual(r.scoreConsistency, null, '沒有落差就不要無病呻吟');
});

/* ============================================================
   六、輸出契約
   ============================================================ */

section('六、輸出契約');

t('F1 成功結果包含前端需要的每一個鍵', () => {
  const r = AS.synthesize(baseInput({}), deps);
  const required = [
    'ok', 'actionCode', 'actionLabel', 'actionShort', 'actionIcon', 'actionTone',
    'actionHint', 'oneLineSummary', 'setup', 'vetoed', 'vetoes', 'primaryVeto',
    'regime', 'sizing', 'suggestedShares', 'suggestedAmount', 'levels',
    'primaryConflict', 'caveats', 'inputs',
  ];
  for (const k of required) {
    assert.ok(Object.prototype.hasOwnProperty.call(r, k), `缺少欄位 ${k}`);
  }
  /* 巢狀物件的子鍵 */
  for (const k of ['applicable', 'shares', 'amount', 'note', 'equity', 'riskPct']) {
    assert.ok(Object.prototype.hasOwnProperty.call(r.sizing, k), `sizing 缺少 ${k}`);
  }
  for (const k of ['entryLower', 'entryUpper', 'stop', 'target', 'riskReward', 'stopDistancePct']) {
    assert.ok(Object.prototype.hasOwnProperty.call(r.levels, k), `levels 缺少 ${k}`);
  }
});

t('F2 actionCode 一定是六種之一，不會是 undefined', () => {
  const codes = Object.keys(AS.ACTIONS);
  const samples = [
    baseInput({}),
    baseInput({ bundle: { risk: 'high', conflicts: [], winner: {} } }),
    baseInput({ analysis: { score: 30, snapshot: { price: 100, distMa20Atr: 9 } } }),
    { analysis: {} },
  ];
  for (const s of samples) {
    const r = AS.synthesize(s, deps);
    if (!r.ok) continue;
    assert.ok(codes.includes(r.actionCode), `非法 actionCode: ${r.actionCode}`);
  }
});

t('F3 停損距離與上漲空間算得正確', () => {
  const r = AS.synthesize(baseInput({}), deps);
  /* price 100、stop 92 → 8%；target 110 → 10% */
  assert.strictEqual(r.levels.stopDistancePct, 8);
  assert.strictEqual(r.levels.upsidePct, 10);
});

t('F4 所有數值欄位缺值時是 null 不是 0', () => {
  const r = AS.synthesize({ analysis: {} }, deps);
  assert.strictEqual(r.levels.stopDistancePct, null);
  assert.strictEqual(r.levels.upsidePct, null);
  assert.strictEqual(r.levels.riskReward, null);
  assert.strictEqual(r.sizing.positionPct, null);
  assert.strictEqual(r.inputs.troughScore, null);
});

t('F5 inputs 完整反映「用了哪些輸入」以便追問', () => {
  const r = AS.synthesize(baseInput({
    troughQuality: { qualified: true, score: 88, aboveTroughPct: 8 },
  }), deps);
  assert.strictEqual(r.inputs.score, 75);
  assert.strictEqual(r.inputs.bundleRisk, 'none');
  assert.strictEqual(r.inputs.troughQualified, true);
  assert.strictEqual(r.inputs.troughScore, 88);
  assert.strictEqual(r.inputs.vcpHit, null, '沒有 vcp 時是 null，不是 false');
});

t('F6 雙棲匯出：module.exports 與 window.SA 都掛到同一份', () => {
  assert.ok(AS.synthesize);
  assert.ok(AS.ACTIONS);
  /* 只驗 Node 側；瀏覽器側由 e2e 驗 */
});

/* ============================================================
   七、穩健性
   ============================================================ */

section('七、穩健性');

t('G1 輸入全是垃圾型別也不拋錯', () => {
  const junk = [
    { analysis: { score: 'abc', snapshot: { price: 'x' }, buyZone: { riskReward: {} } } },
    { analysis: { score: null, snapshot: null, buyZone: null } },
    { analysis: { meta: { price: '' } } },
    { analysis: { score: NaN, buyZone: { riskReward: NaN } } },
  ];
  for (const j of junk) {
    const r = AS.synthesize(j, deps);
    assert.strictEqual(r.ok, true, '垃圾輸入應該得到「不知道」的結論，而不是崩潰');
    assert.ok(typeof r.oneLineSummary === 'string');
  }
});

t('G2 cfg 可覆寫門檻，但不接受未定義的鍵', () => {
  /* 門檻可調是為了讓未來能校準，不是讓呼叫端亂塞參數。 */
  const r = AS.synthesize(baseInput({ cfg: { rrMin: 3 } }), deps);
  /* rrMin=3 時，盈虧比 2.0 就變成不合格 */
  assert.strictEqual(r.actionCode, 'WAIT_PULLBACK');

  const r2 = AS.synthesize(baseInput({ cfg: { nonexistentKey: 999 } }), deps);
  assert.strictEqual(r2.ok, true, '未知的 cfg 鍵應被忽略而不是報錯');
});

t('G3 摘要截斷不會把字截掉一半造成亂碼', () => {
  /* 極長的 why 應該被截到 60 字以內並帶省略號 */
  const r = AS.synthesize(baseInput({
    analysis: { score: 75 },
    bundle: {
      risk: 'none', bias: 'neutral', conflicts: [],
      winner: { label: '這是一個非常非常非常非常長的見頂型態名稱用來測試截斷行為' },
    },
    troughQuality: { qualified: true, score: 99, aboveTroughPct: 5, stageLabel: '極長的型態名稱測試用' },
  }), deps);
  assert.ok(r.oneLineSummary.length <= 60, `實得 ${r.oneLineSummary.length} 字`);
});

/* ============================================================
   收尾
   ============================================================ */

console.log(`\n${'─'.repeat(52)}`);
console.log(`  通過 ${pass} / ${pass + fail}`);
if (fail) {
  console.log(`  失敗 ${fail}：`);
  for (const f of failures) console.log(`    · ${f.name}\n      ${f.msg}`);
  process.exit(1);
}
console.log('  全部通過 ✓');
