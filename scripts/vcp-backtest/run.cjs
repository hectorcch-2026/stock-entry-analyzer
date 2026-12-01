#!/usr/bin/env node
'use strict';

/**
 * VCP 突破模型 — 歷史案例驗證與負樣本對照
 * ==========================================
 *
 * 這支腳本回答一個問題，而且只回答這一個：
 *
 *   「使用者給的那組門檻，到底能不能把 6 個歷史大波段抓出來？」
 *
 * ── 為什麼必須有負樣本 ──────────────────────────────────────
 * 只有 6 個正樣本時，「全部通過」和「全部不通過」都無法判斷模型好壞：
 *   · 6/6 通過   —— 可能門檻太鬆，隨便什麼跳空都算
 *   · 0/6 通過   —— 可能門檻太嚴，但看不出嚴在哪
 * 所以同時對**同一批標的的其他跳空日**跑一次。那些日子大多沒有走出
 * 大波段，正好當負樣本。若模型對正負樣本的區分力接近 0，
 * 那它只是一組「描述性的數字」，不是選股條件。
 *
 * ── 這支腳本刻意不做的事 ────────────────────────────────────
 *   · 不做參數最佳化（那會把結論擬合到這 6 個案例上）
 *   · 不調門檻去讓正樣本全過（那就是事後挑參數）
 * 它只做「照原樣跑一遍，然後誠實報告漏了哪幾條」。
 *
 * 用法：node scripts/vcp-backtest/run.cjs
 */

const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const ds = require(path.join(ROOT, 'lib', 'datasource'));
const vcp = require(path.join(ROOT, 'lib', 'vcp'));

/* ------------------------------------------------------------
   正樣本：使用者提供的 6 個案例
   ------------------------------------------------------------ */

const CASES = [
  { sym: 'NVDA', date: '2023-05-25', note: 'AI 財報跳空 +24%，RVOL 3.8x' },
  { sym: 'SMCI', date: '2024-01-19', note: '上調財測 +36%，RVOL 4.5x' },
  { sym: 'PLTR', date: '2024-08-06', note: '杯柄突破 +10%，量 2.5x' },
  { sym: 'CRWD', date: '2023-11-29', note: '雙底墊高 +10%，CLV 0.92' },
  { sym: 'TSLA', date: '2024-10-24', note: '跳空 +22%，量 2.6x' },
  { sym: 'PANW', date: '2026-05-07', note: '使用者指定的原型案例' },
];

/* ------------------------------------------------------------
   工具
   ------------------------------------------------------------ */

const iso = (t) => new Date(t).toISOString().slice(0, 10);
const pct = (v) => (v == null ? '  n/a' : `${(v * 100).toFixed(2)}%`);
const num = (v, d = 3) => (v == null ? 'n/a' : v.toFixed(d));

function findIndex(candles, date) {
  for (let i = 0; i < candles.length; i += 1) {
    if (iso(candles[i].t) === date) return i;
  }
  return -1;
}

/** 前向報酬：從第 i 根收盤算起，n 根之後的收盤報酬 */
function fwd(candles, i, n) {
  if (i + n >= candles.length) return null;
  const a = candles[i].c;
  const b = candles[i + n].c;
  if (!(a > 0)) return null;
  return b / a - 1;
}

/** 最大有利／不利偏移（MAE/MFE），以進場日收盤為基準 */
function excursions(candles, i, n) {
  const base = candles[i].c;
  let maxUp = -Infinity;
  let maxDown = Infinity;
  for (let j = i + 1; j <= Math.min(i + n, candles.length - 1); j += 1) {
    maxUp = Math.max(maxUp, candles[j].h / base - 1);
    maxDown = Math.min(maxDown, candles[j].l / base - 1);
  }
  return Number.isFinite(maxUp)
    ? { mfe: maxUp, mae: maxDown }
    : { mfe: null, mae: null };
}

const cache = new Map();
async function bars(sym) {
  if (!cache.has(sym)) {
    const r = await ds.chart(sym, '5y', '1d');
    cache.set(sym, (r && r.candles) || []);
  }
  return cache.get(sym);
}

/* ------------------------------------------------------------
   主流程
   ------------------------------------------------------------ */

(async () => {
  const W = 78;
  const line = '═'.repeat(W);

  console.log(`\n${line}`);
  console.log('  VCP 突破模型 — 歷史案例驗證（門檻照原樣，不做調參）');
  console.log(`${line}\n`);

  /* ============ 第一部分：正樣本逐案檢視 ============ */
  console.log('【1】正樣本：6 個案例在突破日的條件通過情況\n');

  const posResults = [];

  for (const c of CASES) {
    const candles = await bars(c.sym);
    const i = findIndex(candles, c.date);
    if (i < 0) {
      console.log(`  ${c.sym} ${c.date}  ← 查無此交易日，跳過\n`);
      continue;
    }

    const res = vcp.evaluate(candles, i);
    const all = [...res.setup, ...res.trigger];
    const fails = all.filter((x) => x.state === 'fail');
    const unknowns = all.filter((x) => x.state === 'unknown');

    posResults.push({ ...c, i, candles, res, fails });

    console.log(`  ${c.sym.padEnd(5)} ${c.date}  →  ${res.verdict}`);
    console.log(`        ${c.note}`);
    console.log(`        Setup ${res.setupOk === true ? '✓' : res.setupOk === false ? '✗' : '?'}`
      + `  Trigger ${res.triggerOk === true ? '✓' : res.triggerOk === false ? '✗' : '?'}`
      + `  ${fails.length} 條不合格${unknowns.length ? `、${unknowns.length} 條無法判定` : ''}`);
    if (fails.length) {
      console.log('        未通過：');
      for (const f of fails) {
        console.log(`          · ${f.label} = ${f.display || f.value}（需 ${f.key === 'trendOk' ? '=' : '<'} ${f.threshold}）`);
      }
    }
    console.log('');
  }

  /* ============ 第二部分：每個條件在 6 個案例上的實際值 ============ */
  console.log('【2】各條件的實際量測值 vs 門檻（看出門檻偏離多遠）\n');

  const KEYS = ['atrRatio', 'bbwPct', 'maSqueeze', 'volDryUp', 'gapPct', 'clv', 'rvol'];
  const LABEL = {
    atrRatio: 'ATR(5)/ATR(50)', bbwPct: 'BBW 分位', maSqueeze: '均線糾結',
    volDryUp: '量能萎縮', gapPct: '跳空', clv: 'CLV', rvol: 'RVOL',
  };

  const flat = posResults.map((p) => {
    const m = {};
    for (const x of [...p.res.setup, ...p.res.trigger]) m[x.key] = x;
    return { sym: p.sym, m };
  });

  process.stdout.write('  條件'.padEnd(16));
  for (const f of flat) process.stdout.write(f.sym.padStart(9));
  console.log('    門檻    通過');
  console.log('  ' + '─'.repeat(W - 4));

  for (const k of KEYS) {
    process.stdout.write(`  ${LABEL[k].padEnd(14)}`);
    let passN = 0; let total = 0;
    for (const f of flat) {
      const x = f.m[k];
      const v = x ? x.display || x.value : 'n/a';
      process.stdout.write(String(v).padStart(9));
      if (x && x.state !== 'unknown') { total += 1; if (x.state === 'pass') passN += 1; }
    }
    const thr = flat[0].m[k] ? flat[0].m[k].threshold : null;
    const thrTxt = typeof thr === 'boolean' ? String(thr) : (thr == null ? 'n/a' : num(thr));
    console.log(`    ${String(thrTxt).padStart(7)}   ${passN}/${total}`);
  }
  console.log('');

  /* ============ 第三部分：負樣本對照 ============ */
  /*
   * 負樣本 = 同一批標的的「其他跳空日」，排除正樣本本身，
   * 且排除正樣本前後 60 個交易日（避免把同一段行情的餘波算成獨立樣本）。
   */
  console.log('【3】負樣本對照：同批標的的其他跳空日\n');
  console.log('  做法：對每檔掃過 5 年日線，取出所有「跳空 ≥ 2.5%」的日子，');
  console.log('        排除正樣本 ±60 交易日，再跑同一組門檻。');
  console.log('        這些日子大多沒有走出大波段，正好檢驗門檻的區分力。\n');

  const negRows = [];
  for (const c of CASES) {
    const candles = await bars(c.sym);
    const posIdx = findIndex(candles, c.date);

    for (let i = 200; i < candles.length - 60; i += 1) {
      if (posIdx >= 0 && Math.abs(i - posIdx) <= 60) continue;
      const prev = candles[i - 1];
      if (!(prev.c > 0)) continue;
      const gap = (candles[i].o - prev.c) / prev.c;
      if (gap < 0.025) continue;

      const res = vcp.evaluate(candles, i);
      if (!res) continue;
      const passed = res.verdict === 'breakout' || res.verdict === 'confirmed';
      const f60 = fwd(candles, i, 60);
      negRows.push({ sym: c.sym, date: iso(candles[i].t), i, candles, passed, f60 });
    }
  }

  const negPass = negRows.filter((r) => r.passed);
  console.log(`  掃到 ${negRows.length} 個非正樣本跳空日，其中 ${negPass.length} 個通過全部 Setup+Trigger`
    + ` （通過率 ${(negPass.length / negRows.length * 100).toFixed(1)}%）\n`);

  /* ============ 第四部分：區分力 ============ */
  console.log('【4】區分力：通過 vs 未通過 的 60 日前瞻報酬\n');

  const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
  const posPassed = posResults.filter((p) => p.res.verdict === 'breakout' || p.res.verdict === 'confirmed');

  const groupPass = negPass.map((r) => r.f60).filter((v) => v != null);
  const groupFail = negRows.filter((r) => !r.passed).map((r) => r.f60).filter((v) => v != null);

  console.log('  組別                   樣本   平均 f60    中位數    勝率(>0)');
  console.log('  ' + '─'.repeat(W - 4));
  const stat = (name, arr) => {
    if (!arr.length) { console.log(`  ${name.padEnd(22)} ${'0'.padStart(6)}        n/a       n/a        n/a`); return; }
    const sorted = arr.slice().sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    const win = arr.filter((v) => v > 0).length / arr.length;
    console.log(`  ${name.padEnd(22)} ${String(arr.length).padStart(6)}   ${pct(avg(arr))}   ${pct(med)}     ${(win * 100).toFixed(1)}%`);
  };
  stat('通過門檻（負樣本）', groupPass);
  stat('未通過（負樣本）', groupFail);

  /*
   * 正樣本的前瞻報酬：這是「模型有沒有抓到東西」的關鍵。
   * 若正樣本通過率低，那它的 f60 再高也與模型無關。
   */
  const posF60 = posResults.map((p) => fwd(p.candles, p.i, 60)).filter((v) => v != null);
  stat('正樣本（6 案例）', posF60);
  console.log('');

  /* ============ 第五部分：結論 ============ */
  console.log(`${line}`);
  console.log('  結論');
  console.log(`${line}\n`);

  const posRate = posPassed.length / posResults.length;
  console.log(`  · 正樣本通過率：${posPassed.length}/${posResults.length}；`
    + `負樣本通過率：${(negPass.length / negRows.length * 100).toFixed(1)}%`);

  if (posRate === 0 && negRows.length && negPass.length / negRows.length < 0.1) {
    console.log('  · 兩邊都幾乎不通過 ⇒ 門檻不是「太嚴」就是「量錯了」。');
    console.log('    若正樣本連一半都不到，這組門檻無法用來選股，只能當觀察清單。');
  } else if (posRate > 0 && negPass.length / negRows.length > posRate) {
    console.log('  · ⚠ 負樣本通過率高於正樣本 ⇒ 門檻沒有區分力，不建議直接採用。');
  }

  console.log('\n  ⚠ 樣本量警告：正樣本只有 6 個。任何由此得出的「勝率」都沒有統計意義，');
  console.log('    只能用來檢查「門檻與現實是否相容」，不能當成策略績效。\n');
})();
