#!/usr/bin/env node
'use strict';

/**
 * 進場型態 v3.0 — 條件拆解與準命中層（全離線）
 * ============================================
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * 2026-12-04 的實測發現：v3.0 四形態裡 VCP 與 HTF 在 495 檔 × 2 年
 * 真實日線上**各 0 次命中**（ENGULF／SPRING 才是實務主力）。用
 * pandas 獨立重寫同一套條件跑同一批資料，結果一致 → 不是實作錯誤，
 * 是規範本身的嚴格度。
 *
 * 但「0 命中」在使用體驗上是死路：畫面只說「今天 0 檔」，使用者
 * 無法分辨「市場真的沒有」與「程式壞了」。所以補上兩樣東西：
 *
 *   ① evalVCP / evalHTF —— 把 AND 短路改成逐條記錄結果
 *   ② scanLatest.nearMiss —— 列出「還差幾條」的準備中名單
 *
 * 這支測試要固定住這兩個新增契約，避免下一個人重構時又把它們
 * 退回「只回 null」的形態（那會讓功能再次變成死路，但測試不會紅）。
 *
 * ── 為什麼斷言「條件數量」而不是「條件名稱全部正確」──────────
 *
 * 名稱是文案，會隨措辭調整；數量是契約（規格 §1 有 5 條 + 前置 +
 * 負向 = 8 條），少一條代表漏了檢查，那是真的 bug。
 * 具體名稱另外用「關鍵 key 必須存在」抽查，兩個層次分開。
 */

const path = require('path');
const ROOT = path.join(__dirname, '..');

const pc = require(path.join(ROOT, 'lib', 'pattern-core'));
const D = pc.PATTERN_DEFAULTS;
const I = pc._internals;

let pass = 0, fail = 0;
const failures = [];
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; failures.push({ name, msg: e.message }); console.log('  ✗ ' + name + '\n      ' + e.message); }
}
function ok(c, m) { if (!c) throw new Error(m); }
function eq(a, b, m) { if (a !== b) throw new Error(m + '（期望 ' + b + '，實得 ' + a + '）'); }

/* ============================================================
   樣本：與 pattern-core-unit.cjs 同款的合成資料
   ============================================================ */

/** 平坦 + 緩跌，用來製造「明確不命中」 */
function makeFlat(n) {
  const out = [];
  let t0 = Date.UTC(2025, 0, 2);
  for (let i = 0; i < n; i++) {
    const c = 100 - i * 0.05;
    out.push({ t: t0 + i * 86400000, o: c, h: c * 1.005, l: c * 0.995, c: c, v: 1e6 });
  }
  return out;
}

/**
 * 造一檔 VCP：長期橫盤收縮 → 最後一根放量突破。
 *
 * ── 成交量必須「真的遞減」，不能是常數 ──────────────────────
 *
 * 初版讓收縮段的量固定 4e5，結果 dryUp 條件（5 日內至少 3 日
 * 量 < 0.6 × SMA50）永遠不成立：量等於均量，比值恆為 1.0。
 *
 * 真實 VCP 的量能枯竭是「越收越乾」——所以這裡讓量從 1.2e6
 * 線性遞減到 3e5。這樣 SMA50 會落在區間中段，後段自然有多日
 * 低於 0.6 × SMA50，才是規格 §1.3 想抓的樣子。
 */
function makeVCP(n) {
  const out = [];
  let t0 = Date.UTC(2025, 0, 2);
  const nFlat = n - 1;
  for (let i = 0; i < nFlat; i++) {
    const isDry = i >= nFlat - 40;
    /* 前段緩漲到高位（造 252 日新高），後段價格幾乎不動 */
    const c = isDry ? 100 + (nFlat - 40) * 0.15 : 100 + i * 0.15;
    /* 波幅收縮：前段 ±0.6，後段 ±0.15 */
    const half = isDry ? 0.15 : 0.6;
    /* 量能枯竭：前段 1.2e6，後段逐日遞減到 3e5 */
    const v = isDry
      ? 1.2e6 - (i - (nFlat - 40)) * ((1.2e6 - 3e5) / 40)
      : 1.2e6;
    out.push({ t: t0 + i * 86400000, o: c, h: c + half, l: c - half, c, v });
  }
  /* 突破日：收盤高於前 10 日高點，量放大到 ~13x 枯竭期均量 */
  const last = out[out.length - 1];
  const pivotHi = Math.max(...out.slice(-10).map((b) => b.h));
  out.push({
    t: t0 + nFlat * 86400000,
    o: last.c, h: pivotHi + 1.5, l: last.c - 0.1,
    c: pivotHi + 1.0, v: 9e6,
  });
  return out;
}

function ctxOf(full) {
  /*
   * 直接呼叫 pattern-core 的 buildCtx，不自己拼。
   *
   * 初版這裡手寫了一份 ctx，漏掉 newHigh252Prefix，結果 evalVCP 在
   * ctx.newHigh252Prefix[i+1] 上拋 TypeError —— 錯誤訊息只說
   * 「Cannot read properties of undefined」，完全指不出根因。
   * 這正是 pattern-core 內部把 buildCtx 抽出來的理由：ctx 的欄位
   * 只能有一處定義。測試也共用同一份，就不會再漂移。
   */
  return I.buildCtx(full, D);
}

/* ============================================================
   A. evalVCP / evalHTF 的基本契約
   ============================================================ */

console.log('\nA. 條件拆解契約');

t('A1 evalVCP 回傳 {all, conds, hit} 三欄', () => {
  const full = makeFlat(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  ok(typeof r.all === 'boolean', 'all 必須是布林');
  ok(Array.isArray(r.conds), 'conds 必須是陣列');
  ok('hit' in r, 'hit 欄位必須存在');
});

t('A2 evalVCP 的 conds 數量 = 8（規格 §1 五條 + 前置 + 梯度 + 負向）', () => {
  const full = makeFlat(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  eq(r.conds.length, 8, 'VCP 條件數');
});

t('A3 evalHTF 的 conds 數量 = 6（旗桿兩個 + 旗面兩個 + 突破兩個）', () => {
  const full = makeFlat(300);
  const r = I.evalHTF(full, full.length - 1, ctxOf(full), D);
  eq(r.conds.length, 6, 'HTF 條件數');
});

t('A4 每條 cond 都有 key / label / pass', () => {
  const full = makeFlat(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  for (const c of r.conds) {
    ok(typeof c.key === 'string' && c.key, 'key 必須是非空字串');
    ok(typeof c.label === 'string' && c.label, c.key + ' 的 label 必須是非空字串');
    ok(typeof c.pass === 'boolean', c.key + ' 的 pass 必須是布林');
  }
});

t('A5 關鍵條件 key 必須存在（防止漏檢查）', () => {
  const full = makeFlat(300);
  const vcp = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  const keys = new Set(vcp.conds.map((c) => c.key));
  for (const k of ['atrPct', 'boxRange', 'atrGradient', 'dryUp', 'pivot', 'volExpansion', 'upperWick']) {
    ok(keys.has(k), 'VCP 缺條件 ' + k);
  }
  const htf = I.evalHTF(full, full.length - 1, ctxOf(full), D);
  const hkeys = new Set(htf.conds.map((c) => c.key));
  for (const k of ['poleGain', 'poleMono', 'tightFlag', 'flagVolShrink', 'breakout', 'breakVol']) {
    ok(hkeys.has(k), 'HTF 缺條件 ' + k);
  }
});

t('A6 平坦緩跌股：all=false 且 hit=null', () => {
  const full = makeFlat(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  eq(r.all, false, '平坦股不該命中 VCP');
  eq(r.hit, null, '未成立時 hit 必須是 null');
});

t('A7 平坦緩跌股：至少有一條不通過', () => {
  const full = makeFlat(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  const bad = r.conds.filter((c) => !c.pass);
  ok(bad.length > 0, '應該有條件不通過');
});

t('A8 人造 VCP：all=true 且 hit.type=VCP', () => {
  const full = makeVCP(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  eq(r.all, true, '人造 VCP 應該成立（不成立代表 sample 或條件有問題）');
  ok(r.hit && r.hit.type === 'VCP', 'hit.type 必須是 VCP');
});

t('A9 命中時每一條 cond 都必須 pass（all 與 conds 不得矛盾）', () => {
  const full = makeVCP(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  const allPass = r.conds.every((c) => c.pass);
  eq(allPass, r.all, 'all 必須等於 conds 全部 pass');
});

t('A10 detectVCP 仍是 evalVCP 的薄包裝（行為不得分歧）', () => {
  const full = makeVCP(300);
  const i = full.length - 1;
  const ev = I.evalVCP(full, i, ctxOf(full), D);
  const det = I.detectVCP(full, i, ctxOf(full), D);
  eq(!!det, ev.all, 'detectVCP 是否有值，必須等於 evalVCP.all');
  if (det) eq(det.type, ev.hit.type, '兩者型態代碼必須一致');
});

/* ============================================================
   B. nearMiss 契約
   ============================================================ */

console.log('\nB. 準命中層（scanLatest.nearMiss）');

t('B1 scanLatest 一定有 nearMiss 陣列', () => {
  const r = pc.scanLatest(makeFlat(320), {});
  ok(Array.isArray(r.nearMiss), 'nearMiss 必須是陣列');
});

t('B2 已命中的型態不得再出現在 near（按型態去重，不是按股票）', () => {
  /*
   * 注意去重的粒度是「型態」不是「股票」。
   *
   * 同一檔完全可能「命中 VCP」同時「接近 HTF」——那是兩種獨立的
   * 結構判定，同時成立並不矛盾，也沒有理由把 HTF 的 near 藏起來。
   * 初版把斷言寫成 nearMiss.length === 0，等於要求整檔股票只能
   * 命中或只能 near，語意過強；正確的契約是：**marks 裡已出現的
   * 型態代碼**，不得在 nearMiss 裡再出現一次。
   */
  const r = pc.scanLatest(makeVCP(320), {});
  ok(r.marks.length > 0, '前提：sample 必須有命中');
  const hitTypes = new Set(r.marks.map((m) => m.type));
  for (const n of r.nearMiss) {
    ok(!hitTypes.has(n.type),
      n.type + ' 已命中，不該同時出現在 nearMiss');
  }
});

t('B3 nearBand=0 時完全關閉準命中', () => {
  const r = pc.scanLatest(makeFlat(320), { nearBand: 0 });
  eq(r.nearMiss.length, 0, 'nearBand=0 必須回空陣列');
});

t('B4 nearMiss 每筆必帶 met / total / remaining / conds', () => {
  /* 用真實形狀掃一批，找到至少一筆 near */
  const cands = [makeFlat(320), makeVCP(320)];
  let found = null;
  for (const c of cands) {
    const r = pc.scanLatest(c, { nearBand: 99, requireTrend: false });
    if (r.nearMiss && r.nearMiss.length) { found = r.nearMiss[0]; break; }
  }
  ok(found, '前提：nearBand=99 時應該找得到 near 樣本');
  ok(typeof found.met === 'number', 'met 必須是數字');
  ok(typeof found.total === 'number', 'total 必須是數字');
  ok(typeof found.remaining === 'number', 'remaining 必須是數字');
  ok(Array.isArray(found.conds), 'conds 必須是陣列');
});

t('B5 remaining 必須等於 conds 中不通過的條數', () => {
  const r = pc.scanLatest(makeFlat(320), { nearBand: 99, requireTrend: false });
  for (const m of r.nearMiss) {
    const bad = m.conds.filter((c) => !c.pass).length;
    eq(m.remaining, bad, m.type + ' 的 remaining 必須等於失敗條數');
    eq(m.met, m.total - bad, m.type + ' 的 met 必須等於 total - 失敗條數');
  }
});

t('B6 remaining 不得超過 nearBand（否則就是門檻失效）', () => {
  const r = pc.scanLatest(makeFlat(320), { nearBand: 3, requireTrend: false });
  for (const m of r.nearMiss) {
    ok(m.remaining <= 3, m.type + ' 的 remaining=' + m.remaining + ' 超過 nearBand=3');
  }
});

t('B7 nearMiss 依 remaining 由小到大排序（最接近的在前）', () => {
  const r = pc.scanLatest(makeFlat(320), { nearBand: 99, requireTrend: false });
  for (let i = 1; i < r.nearMiss.length; i++) {
    ok(r.nearMiss[i - 1].remaining <= r.nearMiss[i].remaining,
      'nearMiss 未依 remaining 升序');
  }
});

t('B8 nearMiss 不影響 marks（純附加資訊）', () => {
  const full = makeFlat(320);
  const a = pc.scanLatest(full, { nearBand: 0 });
  const b = pc.scanLatest(full, { nearBand: 99 });
  eq(a.marks.length, b.marks.length, 'nearBand 不該改變命中數');
  eq(a.types.join(','), b.types.join(','), 'nearBand 不該改變型態清單');
});

t('B9 note 在無命中但有 near 時要提到「差幾條」', () => {
  const r = pc.scanLatest(makeFlat(320), { nearBand: 99, requireTrend: false });
  if (r.marks.length === 0 && r.nearMiss.length > 0) {
    ok(/差\s*\d+\s*條/.test(r.note), 'note 應說明差幾條，實得：' + r.note);
  }
});

t('B10 資料不足時不得拋錯，nearMiss 仍為陣列', () => {
  const r = pc.scanLatest([], {});
  eq(r.ok, false, '空資料 ok 必須是 false');
  ok(Array.isArray(r.nearMiss) || r.nearMiss === undefined,
    'nearMiss 不得是 null/undefined 以外的型別');
});

/* ============================================================
   C. 與 v3.0 規範的一致性
   ============================================================ */

console.log('\nC. 與規範一致性');

t('C1 VCP 的 ATR 梯度門檻必須是 0.75（規格 §1.2）', () => {
  const full = makeVCP(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  const c = r.conds.find((x) => x.key === 'atrGradient');
  ok(c, '必須有 atrGradient 條件');
  eq(c.threshold, 0.75, 'ATR 梯度門檻');
});

t('C2 VCP 的 ATR14 門檻 3.5%、箱體 12%、放量 1.8x（規格 §1.1 §1.5）', () => {
  const full = makeVCP(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  const atr = r.conds.find((x) => x.key === 'atrPct');
  const box = r.conds.find((x) => x.key === 'boxRange');
  const vol = r.conds.find((x) => x.key === 'volExpansion');
  ok(Math.abs(atr.threshold - 3.5) < 1e-9, 'ATR % 門檻應為 3.5，實得 ' + atr.threshold);
  ok(Math.abs(box.threshold - 12) < 1e-9, '箱體門檻應為 12，實得 ' + box.threshold);
  ok(Math.abs(vol.threshold - 1.8) < 1e-9, '放量門檻應為 1.8，實得 ' + vol.threshold);
});

t('C3 HTF 的旗桿漲幅 90%、回撤 25%、縮量 50%、放量 1.5x（規格 §2）', () => {
  const full = makeFlat(320);
  const r = I.evalHTF(full, full.length - 1, ctxOf(full), D);
  const gain = r.conds.find((x) => x.key === 'poleGain');
  const tight = r.conds.find((x) => x.key === 'tightFlag');
  const shrink = r.conds.find((x) => x.key === 'flagVolShrink');
  const vol = r.conds.find((x) => x.key === 'breakVol');
  ok(Math.abs(gain.threshold - 90) < 1e-9, '旗桿漲幅應為 90，實得 ' + gain.threshold);
  ok(Math.abs(tight.threshold - 25) < 1e-9, '回撤上限應為 25，實得 ' + tight.threshold);
  ok(Math.abs(shrink.threshold - 0.5) < 1e-9, '縮量比應為 0.5，實得 ' + shrink.threshold);
  ok(Math.abs(vol.threshold - 1.5) < 1e-9, '放量應為 1.5，實得 ' + vol.threshold);
});

t('C4 百分比類條件的 actual 必須已換算成百分比（不是小數）', () => {
  const full = makeVCP(300);
  const r = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  const atr = r.conds.find((x) => x.key === 'atrPct');
  ok(atr.actual != null, 'atrPct.actual 不該是 null');
  ok(atr.actual > 0.01, 'atrPct.actual 應為百分比（例如 1.5），實得 ' + atr.actual);
});

t('C5 條件標籤表與 eval 的 key 完全對得上（無孤兒）', () => {
  const labels = pc.PATTERN_CONDITION_LABELS;
  const full = makeVCP(300);
  const vcp = I.evalVCP(full, full.length - 1, ctxOf(full), D);
  for (const c of vcp.conds) {
    ok(labels[c.key], 'VCP 的 key ' + c.key + ' 在 PATTERN_CONDITION_LABELS 裡找不到');
  }
  const htf = I.evalHTF(full, full.length - 1, ctxOf(full), D);
  for (const c of htf.conds) {
    ok(labels[c.key], 'HTF 的 key ' + c.key + ' 在 PATTERN_CONDITION_LABELS 裡找不到');
  }
});

/* ============================================================ */

console.log('\n' + '='.repeat(56));
console.log('條件拆解與準命中層：' + pass + ' 通過 / ' + fail + ' 失敗');
if (fail) {
  console.log('\n失敗明細：');
  for (const f of failures) console.log('  · ' + f.name + '\n    ' + f.msg);
  process.exitCode = 1;
} else {
  console.log('全部通過');
}
console.log('='.repeat(56) + '\n');
