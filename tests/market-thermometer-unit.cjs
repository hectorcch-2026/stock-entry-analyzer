'use strict';

/**
 * 市場環境溫度計單元測試
 * ================================================================
 *
 * 這些測試全部是**純函式**測試：餵固定的因子狀態進去，檢查合成結果。
 * 不碰網路、不碰資料源。
 *
 * 為什麼要這樣切：溫度計的核心價值不在「抓得到 FRED」，
 * 而在「三個因子怎麼合成一個風險預算」。抓取失敗是很容易看到的
 * （value 是 null），但合成邏輯錯了會給出一個看起來完全正常的
 * 錯誤建議——那種錯沒有症狀，只能靠測試擋。
 */

const assert = require('assert');
const T = require('../lib/market-thermometer');

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}\n      ${e.message.split('\n')[0]}`);
  }
}

/** 造一個因子 */
function f(key, state, value) {
  return {
    key, label: key, state,
    vote: state === 'headwind' ? 1 : 0,
    value: value == null ? null : value,
    detail: `${key}=${value}`,
  };
}

console.log('\nA. 單因子評估 —— 趨勢');

t('A1 站上 200 日線且均線上揚 → 順風、不投票', () => {
  /* 造一段穩定的上升序列：足夠長、斜率明顯為正 */
  const candles = [];
  for (let i = 0; i < 300; i++) candles.push({ c: 100 + i * 0.5 });
  const r = T.evalTrend(candles);
  assert.strictEqual(r.state, 'tailwind');
  assert.strictEqual(r.vote, 0);
  assert.strictEqual(r.regime, 'bull');
});

t('A2 跌破 200 日線且均線下彎 → 逆風、投 1 票', () => {
  const candles = [];
  for (let i = 0; i < 300; i++) candles.push({ c: 300 - i * 0.5 });
  const r = T.evalTrend(candles);
  assert.strictEqual(r.state, 'headwind');
  assert.strictEqual(r.vote, 1);
  assert.strictEqual(r.regime, 'bear');
});

t('A3 資料不足 → unavailable 且不投票（不猜）', () => {
  const r = T.evalTrend([{ c: 100 }, { c: 101 }]);
  assert.strictEqual(r.state, 'unavailable');
  assert.strictEqual(r.vote, 0);
});

t('A4 空資料不拋錯', () => {
  assert.doesNotThrow(() => T.evalTrend([]));
  assert.strictEqual(T.evalTrend([]).state, 'unavailable');
  assert.strictEqual(T.evalTrend(null).state, 'unavailable');
});

console.log('\nB. 單因子評估 —— 信用利差');

/** 造一段 FRED 回應。spread 控制極差，用來測百分位是否被跳過 */
function fredOf(values, startDate) {
  const base = startDate || '2024-01-01';
  return {
    ok: true,
    points: values.map((v, i) => {
      const d = new Date(base);
      d.setDate(d.getDate() + i);
      return { date: d.toISOString().slice(0, 10), value: v };
    }),
  };
}

t('B1 利差 3.0pp → 偏緊、順風', () => {
  const vals = [];
  for (let i = 0; i < 800; i++) vals.push(2.5 + (i / 800) * 2.0);  // 2.5 → 4.5
  const r = T.evalCredit(fredOf(vals));
  assert.strictEqual(r.state, 'tailwind');
  assert.strictEqual(r.vote, 0);
});

t('B2 利差 6.0pp → 偏寬、逆風、triggeredBy=absolute', () => {
  const vals = [];
  for (let i = 0; i < 800; i++) vals.push(2.5 + (i / 800) * 4.0);  // 到 6.5
  vals[vals.length - 1] = 6.0;
  const r = T.evalCredit(fredOf(vals));
  assert.strictEqual(r.state, 'headwind');
  assert.strictEqual(r.vote, 1);
  assert.ok(r.triggeredBy === 'absolute' || r.triggeredBy === 'absolute+percentile');
});

t('B3 利差 7.5pp → 壓力水位，仍只有 1 票（不能重複計票）', () => {
  const vals = [];
  for (let i = 0; i < 800; i++) vals.push(3 + (i / 800) * 4.5);
  vals[vals.length - 1] = 7.5;
  const r = T.evalCredit(fredOf(vals));
  assert.strictEqual(r.state, 'headwind');
  assert.strictEqual(r.vote, 1, '一個因子最多只能投一票');
});

/*
 * ── 這三條是本模組最重要的一組測試 ────────────────────────────
 *
 * 它們鎖住一個曾經真實發生過的 bug：百分位用一個窄窗口計算，
 * 讓「正常」的利差被誤判成歷史極端。
 */
t('B4 觀測數不足 750 → 不計算百分位（避免窄窗口失真）', () => {
  const vals = [];
  for (let i = 0; i < 300; i++) vals.push(3.0 + (i / 300) * 1.0);
  const r = T.evalCredit(fredOf(vals));
  assert.strictEqual(r.percentile, null, '觀測數不足時 percentile 必須是 null');
  assert.ok(r.percentileSkipped && r.percentileSkipped.length > 0, '必須說明為什麼跳過');
});

t('B5 窗口極差過窄（<2.5pp）→ 不計算百分位', () => {
  /* 800 個觀測、但全在 3.0–3.4 之間。若照算百分位，
     最後一筆 3.4 會變成 100 百分位 → 誤判成逆風。 */
  const vals = [];
  for (let i = 0; i < 800; i++) vals.push(3.0 + (i / 800) * 0.4);
  const r = T.evalCredit(fredOf(vals));
  assert.strictEqual(r.percentile, null);
  assert.ok(/極差/.test(r.percentileSkipped || ''), '應指明是極差不足');
  assert.notStrictEqual(r.state, 'headwind', '3.4pp 不該被判成逆風');
});

t('B6 窄窗口的真實情境：3.60pp 不得被判成逆風（回歸鎖）', () => {
  /* 復刻 FRED 實際回傳的形狀：784 點、區間 2.59–4.61、最後一筆 3.60。
     修好之前這會被判成 headwind（百分位 94.4%）。 */
  const vals = [];
  for (let i = 0; i < 783; i++) {
    /* 在 2.59–4.61 之間來回，製造一個窄幅震盪的窗口 */
    vals.push(2.59 + (Math.sin(i / 12) + 1) / 2 * 2.02);
  }
  vals.push(3.6);
  const r = T.evalCredit(fredOf(vals));
  assert.strictEqual(r.value, 3.6);
  assert.notStrictEqual(r.state, 'headwind', '3.60pp 在窄窗口下不該被判成逆風');
  assert.strictEqual(r.state, 'tailwind');
});

t('B7 缺資料 → unavailable，不投票', () => {
  assert.strictEqual(T.evalCredit(null).state, 'unavailable');
  assert.strictEqual(T.evalCredit({ ok: false, message: 'x' }).state, 'unavailable');
  assert.strictEqual(T.evalCredit({ ok: true, points: [] }).vote, 0);
});

t('B8 最後一筆不是數字 → unavailable（不是 0）', () => {
  const r = T.evalCredit({ ok: true, points: [{ date: '2026-01-01', value: null }] });
  assert.strictEqual(r.state, 'unavailable');
  assert.strictEqual(r.value, null);
});

console.log('\nC. 單因子評估 —— VIX');

t('C1 VIX 12 → 順風', () => {
  const r = T.evalVol({ ok: true, points: [{ date: '2026-01-01', value: 12 }] });
  assert.strictEqual(r.state, 'tailwind');
});

t('C2 VIX 22 → 中性（不是逆風）', () => {
  const r = T.evalVol({ ok: true, points: [{ date: '2026-01-01', value: 22 }] });
  assert.strictEqual(r.state, 'neutral');
  assert.strictEqual(r.vote, 0);
});

t('C3 VIX 26 → 逆風（門檻 25）', () => {
  const r = T.evalVol({ ok: true, points: [{ date: '2026-01-01', value: 26 }] });
  assert.strictEqual(r.state, 'headwind');
  assert.strictEqual(r.vote, 1);
});

t('C4 VIX 45 → 恐慌，但仍是 1 票', () => {
  const r = T.evalVol({ ok: true, points: [{ date: '2026-01-01', value: 45 }] });
  assert.strictEqual(r.vote, 1);
  assert.ok(/恐慌/.test(r.detail));
});

/* ══════════════════════════════════════════════════════════
   D. 合成 —— 這是整個功能的核心
   ══════════════════════════════════════════════════════════ */
console.log('\nD. 合成與風險預算');

t('D1 零逆風 → hot、順風、風險 1%', () => {
  const r = T.compose([f('trend', 'tailwind'), f('credit', 'tailwind'), f('vol', 'tailwind')]);
  assert.strictEqual(r.temperature, 'hot');
  assert.strictEqual(r.riskPct, 1);
  assert.strictEqual(r.action, 'none');
  assert.strictEqual(r.headwindCount, 0);
});

t('D2 一個逆風 → 不砍半（單一雜訊，維持 1%）', () => {
  const r = T.compose([f('trend', 'headwind'), f('credit', 'tailwind'), f('vol', 'neutral')]);
  assert.strictEqual(r.headwindCount, 1);
  assert.strictEqual(r.riskPct, 1, '只有一個逆風時不該砍半');
  assert.strictEqual(r.action, 'none');
  assert.strictEqual(r.temperature, 'warm');
});

t('D3 兩個逆風 → 砍半到 0.5%', () => {
  const r = T.compose([f('trend', 'headwind'), f('credit', 'headwind'), f('vol', 'neutral')]);
  assert.strictEqual(r.headwindCount, 2);
  assert.strictEqual(r.riskPct, 0.5);
  assert.strictEqual(r.action, 'halve');
  assert.strictEqual(r.temperature, 'cool');
});

t('D4 三個逆風 → 全面逆風，仍是 0.5%（不是 0.25%）', () => {
  const r = T.compose([f('trend', 'headwind'), f('credit', 'headwind'), f('vol', 'headwind')]);
  assert.strictEqual(r.temperature, 'cold');
  assert.strictEqual(r.riskPct, 0.5, '多一個逆風不該再砍一次');
  assert.strictEqual(r.label, '全面逆風');
});

t('D5 可用因子少於 2 個 → unknown，且風險維持 1%', () => {
  const r = T.compose([f('trend', 'headwind'), f('credit', 'unavailable'), f('vol', 'unavailable')]);
  assert.strictEqual(r.temperature, 'unknown');
  assert.strictEqual(r.riskPct, 1, '資料不足不得懲罰使用者');
  assert.strictEqual(r.action, 'none');
  assert.ok(/至少需要 2 個/.test(r.summary));
});

t('D6 全部 unavailable → unknown、1%、不拋錯', () => {
  const r = T.compose([
    f('trend', 'unavailable'), f('credit', 'unavailable'), f('vol', 'unavailable'),
  ]);
  assert.strictEqual(r.temperature, 'unknown');
  assert.strictEqual(r.riskPct, 1);
});

t('D7 空陣列不拋錯', () => {
  assert.doesNotThrow(() => T.compose([]));
  assert.strictEqual(T.compose([]).riskPct, 1);
});

t('D8 只有 2 個逆風、第 3 個 unavailable → 仍應砍半', () => {
  /* 這條擋的是「用 availableCount 當分母」這種實作。
     分母不重要，重要的是「逆風的絕對個數」。 */
  const r = T.compose([f('trend', 'headwind'), f('credit', 'headwind'), f('vol', 'unavailable')]);
  assert.strictEqual(r.riskPct, 0.5);
  assert.strictEqual(r.action, 'halve');
});

t('D9 自訂 baseRiskPct=2 → 砍半後是 1%，不是 0.5%', () => {
  const r = T.compose(
    [f('trend', 'headwind'), f('credit', 'headwind')],
    { baseRiskPct: 2 }
  );
  assert.strictEqual(r.riskPct, 1);
  assert.strictEqual(r.riskMultiplier, 0.5);
});

t('D10 base 很小時，砍半只會更小、絕不放大風險', () => {
  /* base=0.3 砍半應是 0.15。這裡的不變式是「砍半後 <= base」，
     而不是某個固定數字——若哪天改成「減固定 0.5pp」，base=0.3
     會被夾成 0（過度保守），base=1 則是 0.5（正確）。
     用 <= base 斷言，才鎖得住「逆風不會讓你下更大的注」。 */
  const r = T.compose(
    [f('trend', 'headwind'), f('credit', 'headwind')],
    { baseRiskPct: 0.3 }
  );
  assert.strictEqual(r.riskPct, 0.15);
  assert.ok(r.riskPct <= 0.3, '砍半後不得大於 base');
});

console.log('\nE. conflicts（背離）必須明列，不能平均掉');

t('E1 趨勢順風 + 信用逆風 → 產生背離說明', () => {
  const r = T.compose([f('trend', 'tailwind'), f('credit', 'headwind'), f('vol', 'neutral')]);
  assert.strictEqual(r.conflicts.length >= 1, true);
  assert.ok(/信用市場/.test(r.conflicts[0]));
});

t('E2 趨勢順風 + VIX 逆風 → 產生背離說明', () => {
  const r = T.compose([f('trend', 'tailwind'), f('credit', 'tailwind'), f('vol', 'headwind')]);
  assert.ok(r.conflicts.some((c) => /VIX/.test(c)));
});

t('E3 全部同向時 conflicts 為空陣列（不是 null）', () => {
  const r = T.compose([f('trend', 'tailwind'), f('credit', 'tailwind'), f('vol', 'tailwind')]);
  assert.deepStrictEqual(r.conflicts, []);
});

t('E4 趨勢逆風 + 信用順風 → 說明這是技術性回檔', () => {
  const r = T.compose([f('trend', 'headwind'), f('credit', 'tailwind'), f('vol', 'neutral')]);
  assert.ok(r.conflicts.some((c) => /技術性回檔/.test(c)));
});

t('E5 conflicts 是字串陣列（前端要直接 map 渲染）', () => {
  const r = T.compose([f('trend', 'tailwind'), f('credit', 'headwind'), f('vol', 'headwind')]);
  assert.ok(Array.isArray(r.conflicts));
  r.conflicts.forEach((c) => assert.strictEqual(typeof c, 'string'));
});

console.log('\nF. 與 regime 建議合併');

t('F1 兩者一致 → source=both', () => {
  const r = T.combineWithRegime({ riskPct: 0.5 }, { riskPct: 0.5, label: '減半' });
  assert.strictEqual(r.riskPct, 0.5);
  assert.strictEqual(r.source, 'both');
});

t('F2 取較保守者（溫度計更保守）', () => {
  const r = T.combineWithRegime({ riskPct: 0.5 }, { riskPct: 1, label: '正常' });
  assert.strictEqual(r.riskPct, 0.5);
  assert.strictEqual(r.source, 'thermometer');
});

t('F3 取較保守者（regime 更保守）', () => {
  const r = T.combineWithRegime({ riskPct: 1 }, { riskPct: 0.5, label: '減半' });
  assert.strictEqual(r.riskPct, 0.5);
  assert.strictEqual(r.source, 'regime');
});

t('F4 不是相乘（1% × 0.5 × 0.5 不該變成 0.25%）', () => {
  const r = T.combineWithRegime({ riskPct: 0.5 }, { riskPct: 0.5 });
  assert.strictEqual(r.riskPct, 0.5, '相同值合併後仍是 0.5，不可相乘成 0.25');
});

t('F5 regime 為 0（只觀察）時採用 0', () => {
  const r = T.combineWithRegime({ riskPct: 1 }, { riskPct: 0, label: '只觀察' });
  assert.strictEqual(r.riskPct, 0);
  assert.strictEqual(r.source, 'regime');
});

t('F6 兩邊都 null → 回預設並說明', () => {
  const r = T.combineWithRegime(null, null);
  assert.strictEqual(r.riskPct, 1);
  assert.strictEqual(r.source, 'default');
});

t('F7 單邊 null 時用另一邊', () => {
  assert.strictEqual(T.combineWithRegime(null, { riskPct: 0.5 }).riskPct, 0.5);
  assert.strictEqual(T.combineWithRegime({ riskPct: 0.5 }, null).riskPct, 0.5);
});

console.log('\nG. 契約不變式');

t('G1 風險預算永遠不小於 0、不大於 base', () => {
  const cases = [
    [f('trend', 'headwind'), f('credit', 'headwind'), f('vol', 'headwind')],
    [f('trend', 'tailwind'), f('credit', 'tailwind'), f('vol', 'tailwind')],
    [f('trend', 'unavailable'), f('credit', 'unavailable'), f('vol', 'unavailable')],
  ];
  cases.forEach((list, i) => {
    const r = T.compose(list, { baseRiskPct: 1 });
    assert.ok(r.riskPct >= 0, `case ${i}: riskPct 不可為負`);
    assert.ok(r.riskPct <= 1, `case ${i}: riskPct 不可超過 base`);
  });
});

t('G2 headwindCount 與 factors 的狀態自洽', () => {
  const list = [f('trend', 'headwind'), f('credit', 'neutral'), f('vol', 'headwind')];
  const r = T.compose(list);
  const counted = list.filter((x) => x.state === 'headwind').length;
  assert.strictEqual(r.headwindCount, counted);
});

t('G3 沒有單一分數欄位（與全站契約一致）', () => {
  const r = T.compose([f('trend', 'headwind'), f('credit', 'tailwind'), f('vol', 'neutral')]);
  assert.strictEqual(r.score, undefined, '不得輸出單一綜合分數');
  assert.strictEqual(r.totalScore, undefined);
});

t('G4 summary 一定是非空字串（前端直接顯示）', () => {
  [
    [f('trend', 'headwind'), f('credit', 'headwind'), f('vol', 'headwind')],
    [f('trend', 'unavailable'), f('credit', 'unavailable'), f('vol', 'unavailable')],
    [f('trend', 'tailwind'), f('credit', 'neutral'), f('vol', 'tailwind')],
  ].forEach((list) => {
    const r = T.compose(list);
    assert.strictEqual(typeof r.summary, 'string');
    assert.ok(r.summary.length > 10, 'summary 應有實質內容');
  });
});

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) {
  failures.forEach((x, i) => console.log(`  ${i + 1}. ${x.name}`));
  process.exit(1);
}
