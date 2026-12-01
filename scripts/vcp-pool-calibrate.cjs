#!/usr/bin/env node
'use strict';

/**
 * VCP 候選池校準腳本（Calibration）
 * =================================
 *
 * 這支腳本回答兩個問題，兩者都必須用資料回答、不能憑感覺：
 *
 *   ① 【權重】候選池內部的 3 條排序特徵，各自到底有沒有排序能力？
 *      → 對已通過 4 條硬門檻的樣本，算各特徵與 60 日前瞻報酬（f60）的
 *        相關係數、t 值、三分位分組報酬、逐年一致性。
 *      → lib/vcp-pool.js 的 RANK_WEIGHTS 就是這支腳本的輸出結果，
 *        不是憑空配的。改權重前請先跑這支腳本。
 *
 *   ② 【稀疏度】候選池實際上多久才會有候選？每次幾檔？
 *      → 若「排序」在實務上幾乎不會發生（每次只有 1 檔），
 *        那排序功能再精緻也是空的。這個數字必須先知道。
 *
 * ── 用法 ───────────────────────────────────────────────────
 *
 *   node scripts/vcp-pool-calibrate.cjs                 # 全部 500 檔 × 5 年
 *   node scripts/vcp-pool-calibrate.cjs --limit 120     # 只跑前 120 檔（快）
 *   node scripts/vcp-pool-calibrate.cjs --range 2y      # 改抓 2 年
 *   node scripts/vcp-pool-calibrate.cjs --cache         # 使用磁碟快取（重跑快很多）
 *   node scripts/vcp-pool-calibrate.cjs --cache --limit 120
 *
 * ── 為什麼要有 --cache ─────────────────────────────────────
 *
 * 500 檔 × 5 年日線 = 500 次網路請求。沒有快取時每次重跑都要重抓，
 * 實測耗時十幾分鐘；有快取時只要幾秒。快取存在 .tmpv/calibrate-cache/，
 * 已被 .gitignore 排除，不會進版控。
 *
 * ⚠ 快取會讓「資料」停在抓取當天。若要做嚴謹的時點回測，
 *   請在改動前刪掉快取重抓，或直接不要加 --cache。
 */

const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const ds = require(path.join(ROOT, 'lib', 'datasource'));
const vcp = require(path.join(ROOT, 'lib', 'vcp'));
const { HARD_FILTERS, RANK_FEATURES } = require(path.join(ROOT, 'lib', 'vcp-pool'));

/* ============================================================
   參數
   ============================================================ */

function parseArgs(argv) {
  const out = { limit: Infinity, range: '5y', cache: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--limit') out.limit = Number(argv[++i]) || Infinity;
    else if (a === '--range') out.range = argv[++i] || '5y';
    else if (a === '--cache') out.cache = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log('用法: node scripts/vcp-pool-calibrate.cjs [--limit N] [--range 5y|2y] [--cache]');
  process.exit(0);
}

const CACHE_DIR = path.join(ROOT, '.tmpv', 'calibrate-cache');

/**
 * 抓 K 線，可選磁碟快取。
 *
 * 快取檔名帶 range 與 symbol，避免 2y / 5y 互相污染。
 * 讀取失敗（JSON 壞掉、檔案被截斷）一律視為快取未命中，重新抓取——
 * 寧可多抓一次，也不要讓壞掉的快取檔讓整支腳本靜默回傳空資料。
 */
async function getCandles(symbol) {
  if (args.cache) {
    const f = path.join(CACHE_DIR, `${symbol}.${args.range}.json`);
    try {
      const raw = fs.readFileSync(f, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch (_) { /* 未命中或壞檔 → 往下抓 */ }
  }

  let candles = [];
  try {
    const r = await ds.chart(symbol, args.range, '1d');
    candles = (r && r.candles) || [];
  } catch (_) {
    return [];
  }

  if (args.cache && candles.length > 0) {
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(path.join(CACHE_DIR, `${symbol}.${args.range}.json`), JSON.stringify(candles));
    } catch (_) { /* 快取寫不進去不影響主流程 */ }
  }
  return candles;
}

/* ============================================================
   統計小工具
   ============================================================ */

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

function median(a) {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * 皮爾森相關係數。
 *
 * 回傳 { r, n, t }。任一方差為 0（全部同值）時回 null——
 * 分母為 0 的相關係數沒有定義，不是 0。
 *
 * t = r·√((n−2)/(1−r²))，這是相關係數的標準顯著性檢定。
 */
function pearson(rows, key) {
  const ok = rows.filter((x) => Number.isFinite(x[key]) && Number.isFinite(x.f60));
  if (ok.length < 3) return null;
  const xs = ok.map((x) => x[key]);
  const ys = ok.map((x) => x.f60);
  const mx = mean(xs);
  const my = mean(ys);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < xs.length; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    dx += (xs[i] - mx) ** 2;
    dy += (ys[i] - my) ** 2;
  }
  if (dx === 0 || dy === 0) return null;
  const r = num / Math.sqrt(dx * dy);
  // r 接近 ±1 時 1−r² 會逼近 0，t 會爆掉。夾住避免輸出 Infinity。
  const denom = Math.max(1e-12, 1 - r * r);
  const t = r * Math.sqrt((ok.length - 2) / denom);
  return { r, n: ok.length, t };
}

/**
 * 三分位分組報酬。
 *
 * 依特徵值排序切成低/中/高三組，看各組平均 f60。
 * 「低－高」的差（pp）是最直觀的判讀：若某特徵真的有用，
 * 這個差距應該穩定為正（特徵越大越好）或穩定為負（越小越好）。
 *
 * ⚠ 這裡按**原始特徵值**由小到大切，不是按「好壞」切。
 *   所以「低－高」對 asc 特徵（越大越好）應為負值。
 */
function terciles(rows, key) {
  const ok = rows.filter((x) => Number.isFinite(x[key]) && Number.isFinite(x.f60));
  if (ok.length < 6) return null;
  const sorted = ok.slice().sort((a, b) => a[key] - b[key]);
  const n = sorted.length;
  const lo = sorted.slice(0, Math.floor(n / 3));
  const mid = sorted.slice(Math.floor(n / 3), Math.floor((2 * n) / 3));
  const hi = sorted.slice(Math.floor((2 * n) / 3));
  const mLo = mean(lo.map((x) => x.f60));
  const mMid = mean(mid.map((x) => x.f60));
  const mHi = mean(hi.map((x) => x.f60));
  return {
    lo: { mean: mLo, n: lo.length },
    mid: { mean: mMid, n: mid.length },
    hi: { mean: mHi, n: hi.length },
    spread: mLo - mHi, // 低減高
  };
}

/* ============================================================
   主流程
   ============================================================ */

async function main() {
  const poolData = require(path.join(ROOT, 'lib', 'pool-us-500.json'));
  const allSymbols = poolData.symbols.map((x) => x.symbol);
  const symbols = allSymbols.slice(0, args.limit);

  console.log('='.repeat(72));
  console.log('VCP 候選池校準');
  console.log('='.repeat(72));
  console.log(`母體：${symbols.length} 檔（池內共 ${allSymbols.length} 檔）｜期間 ${args.range}`
    + `｜快取 ${args.cache ? '開' : '關'}`);
  console.log('');

  // ── 硬門檻取自模組定義，不在此處寫死 ──────────────────────
  // 若有人改了 lib/vcp-pool.js 的門檻，這支腳本的母體會跟著變，
  // 不會出現「校準用一套門檻、上線用另一套」的錯位。
  const qualify = (f) => HARD_FILTERS.every((hf) => {
    const raw = f[hf.key];
    if (!Number.isFinite(raw)) return false;
    return hf.cmp === 'gt' ? raw > hf.threshold : raw < hf.threshold;
  });

  console.log('使用的硬門檻（讀自 lib/vcp-pool.js，非本檔寫死）：');
  for (const hf of HARD_FILTERS) {
    const op = hf.cmp === 'gt' ? '>' : '<';
    const val = hf.unit === '%' ? `${(hf.threshold * 100).toFixed(1)}%` : hf.threshold;
    console.log(`  · ${hf.label.padEnd(8)} ${op} ${val}`);
  }
  console.log('');

  // ── 掃描 ──────────────────────────────────────────────────
  const cands = [];        // 通過硬門檻的樣本（權重校準母體）
  const allDays = new Set(); // 所有被檢視過的 (標的,日)，算稀疏度分母用
  const perDay = {};        // 日期 → 當日候選檔數
  let scanned = 0;
  let skipped = 0;

  for (let si = 0; si < symbols.length; si++) {
    const s = symbols[si];
    const c = await getCandles(s);
    if (c.length < 260) { skipped++; continue; }

    // i 從 250 起：確保 BBW 的 120 日分位與 200 日均線都有足夠歷史。
    // i 到 length−61 止：確保 f60（第 i+60 根）真的存在，否則那筆樣本
    // 會用 undefined 參與統計，靜默污染相關係數。
    for (let i = 250; i < c.length - 60; i++) {
      const f = vcp.features(c, i);
      if (!f) continue;
      scanned++;
      const date = new Date(c[i].t).toISOString().slice(0, 10);
      allDays.add(date);

      if (!qualify(f)) continue;

      cands.push({
        symbol: s,
        date,
        year: date.slice(0, 4),
        atrRatio: f.atrRatio,
        maSqueeze: f.maSqueeze,
        volDryUp: f.volDryUp,
        f60: c[i + 60].c / c[i].c - 1,
      });
      perDay[date] = (perDay[date] || 0) + 1;
    }

    if ((si + 1) % 50 === 0) {
      process.stdout.write(`\r  掃描進度 ${si + 1}/${symbols.length}（候選 ${cands.length} 筆）   `);
    }
  }
  process.stdout.write('\r'.padEnd(60) + '\r');

  console.log(`掃描 ${scanned.toLocaleString()} 個（標的,日）組合`
    + (skipped ? `，跳過 ${skipped} 檔（歷史不足 260 根）` : ''));
  console.log(`通過 4 條硬門檻的樣本：n = ${cands.length}`);
  console.log('');

  if (cands.length < 30) {
    console.log(`樣本 n = ${cands.length} 太少（< 30），不足以評估排序能力。`);
    console.log('建議加大 --limit，或改用 --range 5y。');
    console.log('（樣本不足時硬給權重，就是把雜訊當訊號。）');
    return;
  }

  /* ============================================================
     ① 權重校準
     ============================================================ */

  console.log('='.repeat(72));
  console.log('① 排序特徵的預測能力（與 f60 的關係）');
  console.log('='.repeat(72));
  console.log('');

  const baseMean = mean(cands.map((x) => x.f60));
  const baseMed = median(cands.map((x) => x.f60));
  console.log(`候選池內 f60 基準：平均 ${(baseMean * 100).toFixed(2)}%｜中位數 ${(baseMed * 100).toFixed(2)}%`);
  console.log('（這是「什麼都不排、全買」的報酬，排序必須打敗它才有意義）');
  console.log('');

  const featureKeys = RANK_FEATURES.map((rf) => rf.key);

  console.log('── 相關係數與顯著性 ─────────────────────────────────────');
  console.log('  特徵          n      r        t      判定');
  const corrAll = {};
  for (const rf of featureKeys) {
    const p = pearson(cands, rf);
    corrAll[rf] = p;
    if (!p) { console.log(`  ${rf.padEnd(12)} —    無法計算（變異為 0 或樣本不足）`); continue; }
    const sig = Math.abs(p.t) > 1.96 ? '95% 顯著' : '不顯著';
    console.log(`  ${rf.padEnd(12)} ${String(p.n).padStart(4)}  `
      + `${p.r >= 0 ? '+' : ''}${p.r.toFixed(3)}  ${p.t.toFixed(2).padStart(6)}   ${sig}`);
  }
  console.log('');

  console.log('── 逐年一致性（顯著但逐年正負亂跳 = 不穩，不可信）────────');
  const years = [...new Set(cands.map((x) => x.year))].sort();
  {
    const head = '  年      n   ' + featureKeys.map((k) => k.padStart(11)).join('');
    console.log(head);
    for (const y of years) {
      const sub = cands.filter((x) => x.year === y);
      if (sub.length < 12) {
        console.log(`  ${y}  ${String(sub.length).padStart(4)}   （樣本 ${sub.length} < 12，不列入判讀）`);
        continue;
      }
      const cells = featureKeys.map((k) => {
        const p = pearson(sub, k);
        return (p ? (p.r >= 0 ? '+' : '') + p.r.toFixed(3) : 'n/a').padStart(11);
      }).join('');
      console.log(`  ${y}  ${String(sub.length).padStart(4)}   ${cells}`);
    }
  }
  console.log('');

  console.log('── 三分位分組報酬（最直觀的判讀）───────────────────────');
  console.log('  特徵          低 1/3      中 1/3      高 1/3     低−高');
  const tercAll = {};
  for (const rf of featureKeys) {
    const t3 = terciles(cands, rf);
    tercAll[rf] = t3;
    if (!t3) { console.log(`  ${rf.padEnd(12)}  樣本不足`); continue; }
    console.log(`  ${rf.padEnd(12)}`
      + `${((t3.lo.mean * 100).toFixed(1) + '%').padStart(8)}`
      + `${((t3.mid.mean * 100).toFixed(1) + '%').padStart(11)}`
      + `${((t3.hi.mean * 100).toFixed(1) + '%').padStart(11)}`
      + `${((t3.spread * 100).toFixed(1) + 'pp').padStart(10)}`);
  }
  console.log('');
  console.log('  讀法：特徵按原始值由小到大切三組。「低−高」若明顯偏離 0，代表有分組能力。');
  console.log('        方向比大小重要——正值代表「值越小越好」，負值代表「值越大越好」。');
  console.log('');

  /* ============================================================
     ② 稀疏度校準
     ============================================================ */

  console.log('='.repeat(72));
  console.log('② 候選池稀疏度（排序功能實務上會不會用到）');
  console.log('='.repeat(72));
  console.log('');

  const tradingDays = [...allDays].sort();
  const daysWithCand = Object.keys(perDay).length;
  const counts = Object.values(perDay).sort((a, b) => b - a);
  const rate = tradingDays.length ? (daysWithCand / tradingDays.length) * 100 : 0;

  console.log(`涵蓋交易日：${tradingDays.length} 天`);
  console.log(`有候選的交易日：${daysWithCand} 天（${rate.toFixed(1)}%）`);
  if (counts.length) {
    console.log(`每日候選檔數：平均 ${(counts.reduce((a, b) => a + b, 0) / counts.length).toFixed(2)} 檔`
      + `｜中位數 ${median(counts)} 檔｜最多 ${counts[0]} 檔`);
    const dist = {};
    counts.forEach((n) => { dist[n] = (dist[n] || 0) + 1; });
    console.log('分布（檔數: 出現天數）：'
      + Object.keys(dist).sort((a, b) => a - b).map((k) => `${k}:${dist[k]}`).join('  '));
    const multi = counts.filter((n) => n >= 2).length;
    console.log(`其中 ${multi} 天有 2 檔以上（只有這些日子，排序才真的在做事）`);
  }
  console.log('');

  if (daysWithCand > 0 && counts.every((n) => n === 1)) {
    console.log('⚠ 結論：每一次都恰好只有 1 檔候選。');
    console.log('  這代表「池內排序」在實務上幾乎不會發生——沒有第二檔可以比。');
    console.log('  排序分數會回 null（無法比較），這不是 bug，是母體太稀疏。');
    console.log('  若要讓排序真的有用，需要放寬硬門檻或擴大母體，而不是改權重。');
    console.log('');
  }

  /* ============================================================
     ③ 建議權重（僅供參考，仍需人工判斷）
     ============================================================ */

  console.log('='.repeat(72));
  console.log('③ 由本次測算得出的權重建議');
  console.log('='.repeat(72));
  console.log('');

  const advice = featureKeys.map((k) => {
    const p = corrAll[k];
    const t3 = tercAll[k];
    if (!p || !t3) return { key: k, weight: 0, reason: '無法計算' };

    const sig = Math.abs(p.t) > 1.96;
    const spreadPp = t3.spread * 100;

    // 只有「顯著」且「分組差距 ≥ 3pp」才給權重。
    // 3pp 是刻意保守的門檻：低於這個量級的分組差距，
    // 在 n 這個規模下很容易只是少數幾筆極端值撐出來的。
    if (!sig) {
      return { key: k, weight: 0, reason: `t=${p.t.toFixed(2)} 不顯著` };
    }
    if (Math.abs(spreadPp) < 3) {
      return { key: k, weight: 0, reason: `顯著但分組差距僅 ${spreadPp.toFixed(1)}pp，太小` };
    }
    // 方向：spread < 0 代表「值越大越好」→ desc；spread > 0 → asc
    const dir = spreadPp < 0 ? 'desc' : 'asc';
    return {
      key: k,
      weight: 1,
      dir,
      reason: `t=${p.t.toFixed(2)} 顯著、分組差距 ${spreadPp.toFixed(1)}pp（${dir === 'asc' ? '值越小越好' : '值越大越好'}）`,
    };
  });

  const totalW = advice.reduce((a, b) => a + b.weight, 0);
  for (const a of advice) {
    const w = totalW > 0 ? (a.weight / totalW).toFixed(2) : '0.00';
    const mark = a.weight > 0 ? '●' : '○';
    console.log(`  ${mark} ${a.key.padEnd(12)} 權重 ${w}   ${a.reason}`);
  }
  console.log('');

  // 與現行設定比對——避免「跑完校準卻沒發現與程式碼不一致」
  const { RANK_WEIGHTS } = require(path.join(ROOT, 'lib', 'vcp-pool'));
  let mismatch = false;
  for (const rf of RANK_FEATURES) {
    const cur = RANK_WEIGHTS[rf.key] || 0;
    const sug = advice.find((a) => a.key === rf.key);
    const sugW = totalW > 0 && sug.weight > 0 ? sug.weight / totalW : 0;
    if (Math.abs(cur - sugW) > 0.01) {
      if (!mismatch) console.log('與現行 lib/vcp-pool.js 的 RANK_WEIGHTS 比對：');
      mismatch = true;
      console.log(`  ⚠ ${rf.key}: 現行 ${cur} vs 本次建議 ${sugW.toFixed(2)}`);
    } else if (cur > 0) {
      const dirNow = rf.direction || 'desc';
      if (sug.dir && dirNow !== sug.dir) {
        if (!mismatch) console.log('與現行 lib/vcp-pool.js 的 RANK_WEIGHTS 比對：');
        mismatch = true;
        console.log(`  ⚠ ${rf.key}: 方向不符——現行 ${dirNow} vs 本次 ${sug.dir}`);
      }
    }
  }
  if (!mismatch) {
    console.log('與現行 lib/vcp-pool.js 的 RANK_WEIGHTS 一致（無需調整）。');
  }
  console.log('');

  console.log('─'.repeat(72));
  console.log('提醒：這裡全部是「相關」，不是「因果」。且母體是已通過硬門檻的候選，');
  console.log('      結論只在這個子集內成立，不能外推到全市場。');
  console.log('─'.repeat(72));
}

main().catch((e) => {
  console.error('校準失敗：', e && e.stack ? e.stack : e);
  process.exit(1);
});
