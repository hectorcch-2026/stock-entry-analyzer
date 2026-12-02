'use strict';

/**
 * 見頂信號 — 參數消融實驗（ablation）
 * ==================================
 *
 * 回答一個問題：**這次改動的效果，分別是哪一項貢獻的？**
 *
 * ── 為什麼這支必須存在 ──────────────────────────────────────
 * 「新版 F1 從 0.431 升到 0.533」是一個結論，但不是一個解釋。
 * 這次一共動了五個地方，若只報總分，下一個人（包括三個月後的自己）
 * 無法判斷哪一項是真的有效、哪一項只是搭便車。
 * 更糟的情況是：其中某一項其實有害，但被另一項的大幅改善蓋掉了。
 *
 * 所以這裡把改動拆成五個階段，逐項疊加，觀察每一項的邊際效果。
 * 這是唯一能區分「五項一起剛好有效」與「只有一項有效」的方法。
 *
 * ── 為什麼不是參數掃描 ──────────────────────────────────────
 * 參數掃描（grid search）挑最高分，得到的「最佳值」幾乎一定是過擬合。
 * 這裡的每一步都是**有理由的結構性改動**，不是為了分數好看：
 *   1 冷卻期改成「留下更高的頂」  —— 同一頂部區域內，高者才是頂
 *   2 回溯窗 20 → 25            —— 掃過 15–40，25 最穩（見 peak-core 註解）
 *   3 失敗突破接受「收黑」        —— 上影線不是唯一的賣壓語言
 *   4 過熱／失敗要求「先漲」      —— 頂的前面必須先是漲勢
 *   5 失敗突破也要求「先漲」      —— 這一項會提高分數，但**故意不採用**
 *
 * 第 5 項是刻意留下的反例：它把 F1 拉到 0.553（最高），
 * 但會讓 NVDA 2026-10-06 當天不再觸發（前 20 根漲幅僅 14.5%）。
 * 分數更好而需求不滿足，就是不能用。這種取捨必須寫在報告裡，
 * 否則日後有人照著「最高分」把參數改回去，基準日就悄悄失效了。
 *
 * ── 資料 ────────────────────────────────────────────────────
 * 與 scripts/peak-backtest/run.cjs 同一組母體（美股 500），
 * 同一個真值（ZigZag 10%）、同一個容許誤差（±5 根）。
 * 一次抓取、多次評分，避免 6 次全量抓取。
 *
 * 用法：
 *   node scripts/peak-backtest/ablation.cjs
 *   PEAK_BT_LIMIT=120 node scripts/peak-backtest/ablation.cjs   # 先驗流程
 *
 * 輸出：reports/peak-backtest/ablation.json
 */

const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..', '..');
const ds = require(path.join(ROOT, 'lib', 'datasource'));
const pc = require(path.join(ROOT, 'lib', 'peak-core'));

const ZIGZAG_PCT = 0.10;   // 主門檻：與 run.cjs 的 headline 一致
const TOL = 5;
const WARMUP = 60;
const MIN_BARS = 400;
const CONCURRENCY = 8;

/* ------------------------------------------------------------
   真值：ZigZag 波段高點（與 run.cjs 完全相同的實作）
   ------------------------------------------------------------ */
function zigzagHighs(bars, pct) {
  const out = [];
  let dir = 0, hi = 0, lo = 0;
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i];
    if (dir >= 0) {
      if (b.h > bars[hi].h) hi = i;
      if (b.l <= bars[hi].h * (1 - pct)) { out.push(hi); dir = -1; lo = i; }
    }
    if (dir <= 0) {
      if (b.l < bars[lo].l) lo = i;
      if (b.h >= bars[lo].l * (1 + pct)) { dir = 1; hi = i; }
    }
  }
  return out;
}

/* ------------------------------------------------------------
   五個階段：每一階段只比前一階段多一個改動
   ------------------------------------------------------------ */

/**
 * 階段 0 是「改動前的原樣」。
 *
 * 這裡的每一個值都必須是 peak-core 支援的參數，
 * 否則這支會變成「模擬一個不存在的舊版本」——那就失去意義了。
 * 已用 tests/peak-core-parity.cjs 鎖住這些參數名存在。
 */
const STAGES = [
  {
    id: 0,
    name: '原始（改動前）',
    why: '基線：冷卻期取先出現者、回溯窗 20、失敗突破只認長上影、不要求先漲',
    cfg: {
      cooldownReplace: false,
      trendPeakLookback: 20,
      failedNeedsGain: true,
      priorGainPct: 0,
    },
  },
  {
    id: 1,
    name: '+冷卻期取代更高頂',
    why: '同一頂部區域內留下更高的頂，而不是先出現的那個',
    cfg: {
      cooldownReplace: true,
      trendPeakLookback: 20,
      failedNeedsGain: true,
      priorGainPct: 0,
    },
  },
  {
    id: 2,
    name: '+回溯窗 25',
    why: '趨勢破線往回找 25 根內的最高點（掃過 15–40，25 最穩）',
    cfg: {
      cooldownReplace: true,
      trendPeakLookback: 25,
      failedNeedsGain: true,
      priorGainPct: 0,
    },
  },
  {
    id: 3,
    name: '+收黑也判為賣壓',
    why: '失敗突破除了長上影線，開高走低（c < o）同樣是上方賣壓的證據',
    cfg: {
      cooldownReplace: true,
      trendPeakLookback: 25,
      failedNeedsGain: false,
      priorGainPct: 0,
    },
  },
  {
    id: 4,
    name: '+過熱需先漲（20%）',
    why: '「頂」的前提是前面有漲勢；❗這就是**現行預設值**',
    cfg: {
      cooldownReplace: true,
      trendPeakLookback: 25,
      failedNeedsGain: false,
      priorGainPct: 20,
    },
    isDefault: true,
  },
  {
    id: 5,
    name: '+失敗突破也需先漲（未採用）',
    why: '分數最高，但會讓 NVDA 2026-10-06 當天不再觸發——需求優先於分數',
    cfg: {
      cooldownReplace: true,
      trendPeakLookback: 25,
      failedNeedsGain: true,
      priorGainPct: 20,
    },
    rejected: true,
  },
];

/* ------------------------------------------------------------
   評分
   ------------------------------------------------------------ */
function scoreStage(series, cfg) {
  let tp = 0, fp = 0, fn = 0, sigN = 0;
  const perSym = [];

  for (const s of series) {
    const r = pc.computePeaks(s.bars, cfg);
    if (!r.ok) continue;
    const used = r.peaks.filter((p) => p.peakIdx > WARMUP);
    const truth = s.truth.filter((t) => t > WARMUP);
    sigN += used.length;
    if (!truth.length && !used.length) continue;

    let symTp = 0, symFp = 0;
    for (const p of used) {
      if (s.truth.some((t) => Math.abs(t - p.peakIdx) <= TOL)) { tp++; symTp++; }
      else { fp++; symFp++; }
    }
    let cov = 0;
    for (const t of truth) if (used.some((p) => Math.abs(p.peakIdx - t) <= TOL)) cov++;
    fn += truth.length - cov;

    if (symTp + symFp > 0) perSym.push(symTp / (symTp + symFp));
  }

  const P = tp + fp > 0 ? tp / (tp + fp) : 0;
  const R = tp + fn > 0 ? tp / (tp + fn) : 0;
  const F = P + R > 0 ? (2 * P * R) / (P + R) : 0;
  const sorted = perSym.slice().sort((a, b) => a - b);
  return {
    precision: P, recall: R, f1: F,
    signalN: sigN,
    medianPerSymbolPrecision: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
    symbolsScored: perSym.length,
  };
}

/* ------------------------------------------------------------
   主流程
   ------------------------------------------------------------ */
(async function main() {
  const pool = require(path.join(ROOT, 'lib', 'pool-us-500.json'));
  const allSyms = pool.symbols.map((s) => s.symbol);
  const envLimit = Number(process.env.PEAK_BT_LIMIT || 0);
  const syms = envLimit > 0 ? allSyms.slice(0, Math.min(envLimit, allSyms.length)) : allSyms;

  console.log(`\n見頂信號消融實驗（ZigZag ${(ZIGZAG_PCT * 100).toFixed(0)}%，±${TOL} 根）`);
  console.log(`母體：${syms.length} 檔（上限 ${allSyms.length}）\n`);
  console.log('抓取資料中…');

  const series = [];
  let failed = 0;
  for (let i = 0; i < syms.length; i += CONCURRENCY) {
    const batch = syms.slice(i, i + CONCURRENCY);
    const got = await Promise.all(batch.map(async (sym) => {
      try {
        const r = await ds.chart(sym, '5y', '1d');
        const bars = (r && r.candles) || [];
        if (bars.length < MIN_BARS) return null;
        return { sym, bars, truth: zigzagHighs(bars, ZIGZAG_PCT) };
      } catch (e) { failed++; return null; }
    }));
    for (const g of got) if (g) series.push(g);
    process.stdout.write(`\r  已取得 ${Math.min(i + CONCURRENCY, syms.length)}／${syms.length}，可用 ${series.length} 檔`);
  }
  console.log(`\n  可用 ${series.length} 檔，失敗 ${failed} 檔\n`);

  const rows = STAGES.map((st) => {
    const r = scoreStage(series, st.cfg);
    return { ...st, ...r };
  });

  /* ---- 輸出 ---- */
  const W = 30;
  console.log('階段'.padEnd(W) + '精確率   召回率   F1      信號數');
  console.log('─'.repeat(W + 34));
  let prev = null;
  for (const r of rows) {
    const dF = prev ? (r.f1 - prev.f1) : null;
    const mark = r.isDefault ? ' ← 現行預設' : (r.rejected ? ' ← 最優但未採用' : '');
    const delta = dF == null ? '' : `  (ΔF ${dF >= 0 ? '+' : ''}${dF.toFixed(3)})`;
    console.log(
      `${String(r.id) + ' ' + r.name}`.padEnd(W)
      + `${(r.precision * 100).toFixed(1)}%`.padEnd(9)
      + `${(r.recall * 100).toFixed(1)}%`.padEnd(8)
      + `${r.f1.toFixed(3)}`.padEnd(8)
      + `${r.signalN}`.padEnd(9)
      + delta + mark
    );
    prev = r;
  }

  const base = rows[0];
  const best = rows.find((r) => r.isDefault);

  /**
   * 「最有貢獻」= 邊際 ΔF 最大的一步，不是絕對 F1 最高的那一步。
   *
   * 這裡很容易寫錯（第一版就錯了）：取 max(f1) 會挑到最後一個階段，
   * 因為它累積了前面所有的改動——那等於在問「哪一階段跑得最久」，
   * 而不是「哪一項改動最有用」。要看邊際，就得比前一階段。
   */
  let topMargin = null;
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i].f1 - rows[i - 1].f1;
    if (!topMargin || d > topMargin.delta) topMargin = { stage: rows[i], delta: d };
  }

  console.log('\n結論：');
  console.log(`  最有貢獻的一項：${topMargin.stage.name}（ΔF ${topMargin.delta >= 0 ? '+' : ''}${topMargin.delta.toFixed(3)}）`);
  console.log(`  現行預設（階段 ${best.id}）比原始 F1 ${base.f1.toFixed(3)} → ${best.f1.toFixed(3)}`
    + `（+${(best.f1 - base.f1).toFixed(3)}）`);

  /* 零貢獻的改動要如實說，不能含糊帶過 */
  const flat = [];
  for (let i = 1; i < rows.length; i++) {
    const d = rows[i].f1 - rows[i - 1].f1;
    if (Math.abs(d) < 0.002) flat.push(rows[i].name);
  }
  if (flat.length) {
    console.log(`  幾乎沒有貢獻（|ΔF| < 0.002）：${flat.join('、')}`);
    console.log('    這些改動仍然保留——它們的理由是「邏輯正確」（例如收黑也是賣壓），');
    console.log('    不是「分數更高」。若日後有人想刪，請確認理由已經不成立。');
  }

  const rej = rows.find((r) => r.rejected);
  if (rej && rej.f1 > best.f1) {
    console.log(`  階段 ${rej.id} 分數更高（F1 ${rej.f1.toFixed(3)}）但未採用：`);
    console.log(`    ${rej.why}`);
  }

  const outDir = path.join(ROOT, 'reports', 'peak-backtest');
  fs.mkdirSync(outDir, { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    zigzagPct: ZIGZAG_PCT,
    tolerance: TOL,
    warmup: WARMUP,
    universe: { requested: syms.length, used: series.length, failed },
    stages: rows,
  };
  fs.writeFileSync(path.join(outDir, 'ablation.json'), JSON.stringify(payload, null, 2));
  console.log(`\n  已寫出：reports/peak-backtest/ablation.json\n`);
})().catch((e) => {
  console.error('\n消融實驗失敗：', e && e.stack ? e.stack : e);
  process.exitCode = 1;
});
