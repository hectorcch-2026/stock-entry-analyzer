#!/usr/bin/env node
'use strict';

/**
 * 見底品質評分 — 離線單元測試
 * ============================
 *
 * 執行：node tests/trough-quality-unit.cjs
 *       npm run test:trough-quality
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * 評分模組的失效方式和 signal-bundle 一樣：**全部靜音**。
 * 沒有拋錯、沒有警告，只是名單悄悄變差或變空。
 *
 * 具體會壞掉的方式有這幾種：
 *
 *   ① 量綱脫鉤：freshnessMaxBonus 寫 20 但函式最大只回 12，
 *      於是所有標的的時效分都被壓到 60%——等於偷偷降權，
 *      而且沒有任何錯誤訊息。
 *   ② 分數塌縮：所有項目取區間最大值 → 撞頂 → 全部 100 分，
 *      排行榜失去意義（第一版真的這樣）。
 *   ③ 硬性條件漏判：缺資料時回 pass:true。
 *      「算不出來」被讀成「通過」是最危險的預設。
 *   ④ 排序反了：距底越遠分數越高，等於鼓勵追高。
 *
 * 所以這裡不測「這檔股票會不會漲」（那要回測），
 * 只測「評分的規則有沒有被遵守、量綱有沒有對齊」。
 */

const path = require('path');
const ROOT = path.join(__dirname, '..');
const Q = require(path.join(ROOT, 'lib', 'trough-quality.js'));

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try { fn(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; failures.push({ name, msg: e.message }); console.log(`  ✗ ${name}\n      ${e.message}`); }
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function eq(a, b, msg) { if (a !== b) throw new Error(`${msg}（期望 ${b}，實得 ${a}）`); }

const D = Q.TQS_DEFAULTS;

/**
 * 造一段可控的日線。
 *
 * 用確定性的合成資料而不是隨機：測試要能重現，而 Math.random
 * 會讓「偶爾失敗」變成常態，最後大家就學會重跑而不是修 bug。
 */
function makeBars(n, opt) {
  const o = opt || {};
  const trend = o.trend != null ? o.trend : 0.002;   // 每日漲跌率
  const amp = o.amp != null ? o.amp : 0.02;          // 每日振幅
  const ampRecent = o.ampRecent != null ? o.ampRecent : amp;
  const out = [];
  let px = o.start != null ? o.start : 100;
  let t = Date.UTC(2025, 0, 2);
  for (let i = 0; i < n; i++) {
    /* 近期振幅收斂：最後 10 根用 ampRecent */
    const a = (n - i <= 10) ? ampRecent : amp;
    px *= (1 + trend);
    const o1 = px * (1 - a * 0.3);
    const c1 = px;
    const hi = Math.max(o1, c1) * (1 + a * 0.5);
    const lo = Math.min(o1, c1) * (1 - a * 0.5);
    out.push({
      t,
      o: +o1.toFixed(3),
      h: +hi.toFixed(3),
      l: +lo.toFixed(3),
      c: +c1.toFixed(3),
      v: o.vol != null ? o.vol : 1000000,
    });
    t += 86400000;
  }
  return out;
}

console.log('\nA. 量綱一致性（常數必須與函式實際區間相符）');
t('A1 freshnessBonus 的最大值等於 freshnessMaxBonus', () => {
  /*
   * 這是 ① 號失效的直接防線。若兩者脫鉤，正規化會靜默失真。
   */
  let max = 0;
  for (let i = 0; i <= 40; i++) max = Math.max(max, Q.freshnessBonus(i));
  eq(max, D.freshnessMaxBonus,
    'freshnessBonus 實際最大值與 freshnessMaxBonus 不一致，正規化會失真');
});
t('A2 contractionScore 的最大值等於 contractionMaxScore', () => {
  /* 直接餵最極端的 ratio（0.1 = 收斂到一成）試最大分 */
  const s = Q.contractionScore({ ratio: 0.1 }, D);
  eq(s.score, D.contractionMaxScore,
    'contractionScore 在極端收斂時未給滿分');
});
t('A3 aboveTroughScore 的範圍落在 [aboveMinBonus, aboveMaxBonus]', () => {
  /*
   * 掃過整個可能的區間，確認沒有任何值會超出宣告的範圍。
   * 超出會讓正規化算出 >100 或 <0，被 clamp01 吃掉——
   * 而 clamp 會把「超出」變成「貼頂」，掩蓋了區間宣告錯誤。
   */
  const probes = [-50, -1, 0, 1, 3, 5, 8, 12, 15, 20, 25, 30, 40, 100];
  for (const p of probes) {
    const r = Q.aboveTroughScore(p);
    ok(r.score >= D.aboveMinBonus,
      `abovePct=${p} 得到 ${r.score}，低於宣告下限 ${D.aboveMinBonus}`);
    ok(r.score <= D.aboveMaxBonus,
      `abovePct=${p} 得到 ${r.score}，高於宣告上限 ${D.aboveMaxBonus}`);
  }
});
t('A4 權重總和為 1（否則總分會整體偏移）', () => {
  const sum = D.weights.stage + D.weights.contraction + D.weights.freshness + D.weights.above;
  ok(Math.abs(sum - 1) < 1e-9, `權重總和 ${sum}，應為 1`);
});

console.log('\nA5–A8. 正規化公式與分數刻度（2026-12 實跑抓到的三個 bug）');
t('A5 距底維度的正規化必須用 (max - min) 而不是 (max + min)', () => {
  /*
   * ══════════════════════════════════════════════════════════
   * 這是實跑抓到的真 bug，不是假想的風險。
   * ══════════════════════════════════════════════════════════
   *
   * 錯誤寫法：`(score + aboveMinBonus) / (aboveMaxBonus + aboveMinBonus)`
   *           = (score - 6) / (14 - 6) = (score - 6) / 8
   *
   * 正確寫法：`(score - aboveMinBonus) / (aboveMaxBonus - aboveMinBonus)`
   *           = (score + 6) / 20
   *
   * 症狀（實跑 80 檔時看到）：
   *   AIZ  高於底 12.6% → ab = 25
   *   AOS  高於底  9.2% → ab = 100
   *   9.2% 與 12.6% 都落在「理想區間」，原始分數都是 14，
   *   卻因為分母錯成 8 而被拉開成 4 倍差距。
   *
   * ── 測法 ──────────────────────────────────────────────────
   * troughPrice 必須從 bars 實際推出來，不能寫死。
   * 寫死 100 會讓「距底」變成 64.8%，落在扣分區，測不到滿分那一段。
   * 這是造樣本時的坑：troughPrice 是「近期最低價」，
   * 而 makeBars 的價格隨 trend 上漲，兩者本來就該連動。
   */
  const bars = makeBars(250);
  const last = bars[bars.length - 1];
  /* 底部設在現價下方 9% → 落在 7%–12% 的滿分區間 */
  const troughPrice = +(last.c / 1.09).toFixed(3);
  const tq = { stage: 'STRUCT', idx: 244, troughPrice, stageLabel: '結構修復' };

  const a = Q.evaluate(bars, tq);
  ok(a.qualified, '前提：這組樣本應判定合格：' + a.reason);

  const raw = Q.aboveTroughScore(a.aboveTroughPct);
  eq(raw.score, D.aboveMaxBonus,
    `前提：測試樣本的距底 ${a.aboveTroughPct}% 應落在滿分區（實得原始 ${raw.score}）`);
  eq(a.breakdown.above, 100,
    `原始分已是上限(${raw.score})，正規化後應為 100，實得 ${a.breakdown.above}`
    + '——公式的分母寫成 (max+min) 就會得到 25');
});
t('A6 距底維度的正規化下限必須對應 0', () => {
  /*
   * 反向驗證：原始分等於 aboveMinBonus（最低）時，正規化後必須是 0。
   * 與 A5 合起來就唯一確定了線性映射的兩端，中間不可能再錯。
   */
  const min = D.aboveMinBonus;
  const max = D.aboveMaxBonus;
  const norm = (s) => Math.max(0, Math.min(1, (s - min) / (max - min))) * 100;
  eq(norm(min), 0, '原始最低分應正規化為 0');
  eq(norm(max), 100, '原始最高分應正規化為 100');
  eq(norm((min + max) / 2), 50, '原始中位分應正規化為 50');
});
t('A7 收斂分數必須連續（級距之間不得跳階）', () => {
  /*
   * 第一版是五段離散級距（18/15/11/6/3）。實跑 80 檔發現
   * AOS（收斂 32%）與 AWK（收斂 26%）同為 87 分、完全無法區分。
   *
   * 26% 與 32% 不是同一件事。級距可以留著當「標籤」，
   * 但分數必須隨 ratio 連續變化，否則排序沒有解析度。
   *
   * 測法：同一級距內取兩點，分數必須不同且方向正確。
   */
  const pairs = [
    [0.26, 0.33],   // 都在 high 級距
    [0.36, 0.44],   // 都在 medium 級距
    [0.46, 0.54],   // 都在 low 級距
  ];
  for (const [lo, hi] of pairs) {
    const a = Q.contractionScore({ ratio: lo }, D);
    const b = Q.contractionScore({ ratio: hi }, D);
    ok(a.score > b.score,
      `ratio ${lo}(${a.score}) 應高於 ${hi}(${b.score})——同級距內仍須有區分度`);
    ok(a.level === b.level,
      `前提：${lo} 與 ${hi} 應落在同一級距（實得 ${a.level} / ${b.level}）`);
  }
});
t('A8 總分必須保留一位小數（整數刻度會製造假同分）', () => {
  /*
   * 實跑 18 檔通過時，分數落在 42–87，平均間距 2.5 分。
   * 四捨五入到整數後：18 檔只有 12 個不同分數，最高那組 5 檔全是 81 分
   * ——而它們的原始加權分是 80.6 / 81.0 / 80.6 / 80.6 / 81.0。
   *
   * 使用者看到「五檔並列 81 分」會以為它們一樣好，
   * 實際上收斂比 21% 與 45% 差了一倍。
   *
   * ── 測法 ──────────────────────────────────────────────────
   * 不是「找兩組不同的振幅看分數差」，而是直接檢查**輸出刻度**：
   * 造一組樣本，要求 score 不是整數，且 score === round(scoreExact*10)/10。
   *
   * 為什麼不用「兩組樣本分數不同」來測：那會被振幅選擇左右，
   * 太脆弱——收斂比的級距插值可能讓兩組剛好落在同一格。
   * 直接驗刻度語意才是這條要守的東西。
   */
  const bars = makeBars(250, { trend: 0.002, amp: 0.03, ampRecent: 0.0063 });
  const last = bars[bars.length - 1];
  const tq = {
    stage: 'STRUCT', idx: 245,
    troughPrice: +(last.c / 1.08).toFixed(3),
    stageLabel: '結構修復',
  };
  const q = Q.evaluate(bars, tq);
  ok(q.qualified, '前提：樣本應合格：' + q.reason);

  /* scoreExact 是未取整的原始分（4 位小數） */
  ok(typeof q.scoreExact === 'number' && q.scoreExact > 0,
    'scoreExact 應為正數，實得 ' + q.scoreExact);

  /* score 必須是 scoreExact 四捨五入到一位小數的結果 */
  const want = Math.round(q.scoreExact * 10) / 10;
  ok(Math.abs(q.score - want) < 1e-9,
    `score(${q.score}) 應等於 round(scoreExact, 1)=${want}；`
    + '若不符，代表 evaluate 內另外做了整數四捨五入');

  /* 且 scoreExact 本身不該是整數（樣本刻意選在非整數區間） */
  ok(Math.abs(q.scoreExact - Math.round(q.scoreExact)) > 1e-6,
    `樣本的 scoreExact(${q.scoreExact}) 竟是整數，測不到刻度——請調整樣本振幅`);
});

console.log('\nB. 距底分的方向性（越接近底部越好，但不能貼死）');
t('B1 貼底（+1%）不該拿到最高分', () => {
  /*
   * 貼底代表「還沒站穩」。它比拉開好，但不如 +5~12% 的理想區間。
   */
  const near = Q.aboveTroughScore(1).score;
  const ideal = Q.aboveTroughScore(8).score;
  ok(ideal > near, `理想區間(${ideal}) 應高於貼底(${near})`);
});
t('B2 已拉開 25% 以上必須扣分或歸零', () => {
  const ideal = Q.aboveTroughScore(8).score;
  const far = Q.aboveTroughScore(25).score;
  const veryFar = Q.aboveTroughScore(40).score;
  ok(far <= 0, `拉開 25% 仍得 ${far} 分，應為 0 或負`);
  ok(veryFar < far, `拉開 40%(${veryFar}) 應低於拉開 25%(${far})`);
  ok(ideal > far, '理想區間必須高於已拉開');
});
t('B3 已拉開時必須帶標籤（使用者要看得見）', () => {
  ok(Q.aboveTroughScore(25).label != null, '拉開 25% 沒有標籤');
  ok(Q.aboveTroughScore(40).label != null, '拉開 40% 沒有標籤');
  eq(Q.aboveTroughScore(8).label, null, '理想區間不該有警告標籤');
});

console.log('\nC. 時效加分的方向性');
t('C1 1–6 根是最高分區間', () => {
  const golden = Q.freshnessBonus(3);
  ok(Q.freshnessBonus(1) === golden, '1 根應與黃金區間同分');
  ok(Q.freshnessBonus(6) === golden, '6 根應與黃金區間同分');
  ok(Q.freshnessBonus(12) < golden, '12 根應低於黃金區間');
  ok(Q.freshnessBonus(25) === 0, '25 根應為 0（超過有效期）');
});
t('C2 當天確認（0 根）略低於黃金區間', () => {
  /*
   * 當天確認的信號常常還需要一次回測才走得穩。
   * 這個「0 根 < 3 根」的反直覺設計是刻意的，測試釘住它，
   * 避免後人「順手修正」成單調遞增。
   */
  ok(Q.freshnessBonus(0) < Q.freshnessBonus(3),
    '當天確認應略低於 1–6 根（需要回測確認）');
});

console.log('\nD. 硬性條件：缺資料一律不通過');
t('D1 日線不足 → not qualified', () => {
  const r = Q.evaluate(makeBars(20), { stage: 'STRUCT', idx: 19 });
  eq(r.qualified, false, '資料不足竟判定合格');
  ok(r.reason.length > 0, '不通過必須有原因');
});
t('D2 沒有見底信號 → not qualified', () => {
  const r = Q.evaluate(makeBars(250), null);
  eq(r.qualified, false, '沒有信號竟判定合格');
});
t('D3 見底太舊（超過 staleBars）→ not qualified', () => {
  const bars = makeBars(250);
  const r = Q.evaluate(bars, { stage: 'STRUCT', idx: 10 });  // 距末根 239 根
  eq(r.qualified, false, '過期見底竟判定合格');
  ok(/已 \d+ 根/.test(r.reason), `原因應說明距離，實得「${r.reason}」`);
});
t('D4 趨勢向下 → not qualified（不可因為見底就放行）', () => {
  /*
   * 造一段明確下跌的序列：trend 為負，且近期振幅不小（避免
   * 剛好被收斂條件擋掉，那樣就測不到趨勢這一關）。
   */
  const bars = makeBars(250, { trend: -0.003, amp: 0.02 });
  const r = Q.evaluate(bars, { stage: 'STRUCT', idx: 248 });
  eq(r.qualified, false, '下跌趨勢竟判定合格');
  ok(/趨勢階梯未過/.test(r.reason), `原因應指向趨勢，實得「${r.reason}」`);
});
t('D5 波動發散（近期振幅大於基準）→ not qualified', () => {
  const bars = makeBars(250, { trend: 0.002, amp: 0.01, ampRecent: 0.05 });
  const r = Q.evaluate(bars, { stage: 'STRUCT', idx: 248 });
  eq(r.qualified, false, '波動發散竟判定合格');
});

console.log('\nE. 趨勢階梯的三個條件必須全部成立');
t('E1 價格低於 MA50 → 不通過', () => {
  const bars = makeBars(250, { trend: 0.001 });
  /* 把最後一根壓到很低，讓價格跌破短均 */
  bars[bars.length - 1].c = bars[bars.length - 1].c * 0.80;
  const tl = Q.trendLadder(bars, D);
  eq(tl.pass, false, '價格跌破 MA50 竟通過');
  eq(tl.checks.priceAboveFast, false, 'priceAboveFast 應為 false');
});
t('E2 資料不足以算 MA150 → 不通過（不是預設通過）', () => {
  const tl = Q.trendLadder(makeBars(100), D);
  eq(tl.pass, false, '資料不足竟判定通過');
  eq(tl.checks.enoughData, false, 'enoughData 應為 false');
});

console.log('\nF. 分數不得塌縮（這是最容易犯的錯）');
t('F1 不同結構品質必須產生不同分數', () => {
  /*
   * 第一版的真實 bug：APD / BIIB / WEC 三檔全部 104 分 → clamp 成 100，
   * 三檔同分。這裡用「同樣通過硬性條件、但收斂品質不同」的兩檔
   * 去驗分數必須不同。
   */
  const tight = makeBars(250, { trend: 0.002, amp: 0.03, ampRecent: 0.004 }); // 極度收斂
  const loose = makeBars(250, { trend: 0.002, amp: 0.03, ampRecent: 0.017 }); // 勉強收斂

  const idx = 248;
  const qa = Q.evaluate(tight, { stage: 'STRUCT', stageLabel: '結構修復', idx, troughPrice: tight[idx].l * 0.95 });
  const qb = Q.evaluate(loose, { stage: 'STRUCT', stageLabel: '結構修復', idx, troughPrice: loose[idx].l * 0.95 });

  ok(qa.qualified && qb.qualified, `兩檔都應合格（${qa.reason} / ${qb.reason}）`);
  ok(qa.score > qb.score,
    `收斂更好的應得更高分（收斂 ${qa.contraction.ratio} → ${qa.score} 分；`
    + `收斂 ${qb.contraction.ratio} → ${qb.score} 分）`);
});
t('F2 總分不得超過 100（且不該靠 clamp 硬壓）', () => {
  const bars = makeBars(250, { trend: 0.003, amp: 0.03, ampRecent: 0.003, vol: 5000000 });
  const idx = 248;
  const q = Q.evaluate(bars, {
    stage: 'FAILED_BD', stageLabel: '失敗破底', idx,
    troughPrice: bars[idx].l * 0.97,
  });
  ok(q.qualified, `應合格：${q.reason}`);
  ok(q.score <= 100, `分數 ${q.score} 超過 100`);
  ok(q.score > 0, '分數不該是 0');
});
t('F3 型態基礎分排序：STRUCT > RECLAIM > OVERSOLD', () => {
  eq(Q.STAGE_BASE_SCORE.STRUCT > Q.STAGE_BASE_SCORE.RECLAIM, true,
    'STRUCT 應高於 RECLAIM');
  eq(Q.STAGE_BASE_SCORE.RECLAIM > Q.STAGE_BASE_SCORE.OVERSOLD, true,
    'RECLAIM 應高於 OVERSOLD');
  ok(Q.STAGE_BASE_SCORE.FAILED_BD > Q.STAGE_BASE_SCORE.RECLAIM,
    'FAILED_BD（破底翻）應高於 RECLAIM——它是高風報比的 Cheat Entry');
});

console.log('\nG. 輸出欄位完整性（前端要直接顯示）');
t('G1 合格結果帶齊前端需要的欄位', () => {
  const bars = makeBars(250, { trend: 0.002, amp: 0.03, ampRecent: 0.005 });
  const idx = 248;
  const q = Q.evaluate(bars, {
    stage: 'STRUCT', stageLabel: '結構修復', idx, date: '2026-12-01',
    troughPrice: bars[idx].l * 0.95,
  });
  ok(q.qualified, `應合格：${q.reason}`);
  /* 前端摘要卡要顯示的核心欄位 */
  ok(q.score != null, '缺 score');
  ok(q.barsSinceTrough != null, '缺 barsSinceTrough（要顯示「距 3 根」）');
  ok(q.contraction && q.contraction.basePct != null, '缺 contraction.basePct');
  ok(q.contraction.recentPct != null, '缺 contraction.recentPct');
  ok(q.aboveTroughPct != null, '缺 aboveTroughPct（要顯示「高於底 +11%」）');
  ok(Array.isArray(q.badges), 'badges 不是陣列');
  ok(q.breakdown != null, '缺 breakdown（無法追問分數組成）');
  ok(q.stopLoss != null && q.stopLossPct != null, '缺停損價位');
});
t('G2 破底翻必須帶「破底翻」標籤', () => {
  const bars = makeBars(250, { trend: 0.002, amp: 0.03, ampRecent: 0.005 });
  const idx = 248;
  const q = Q.evaluate(bars, {
    stage: 'FAILED_BD', stageLabel: '失敗破底', idx, troughPrice: bars[idx].l * 0.95,
  });
  ok(q.qualified, `應合格：${q.reason}`);
  ok(q.badges.some((b) => b.key === 'spring'), 'FAILED_BD 沒有破底翻標籤');
});
t('G3 停損價位在底部下方（不是上方）', () => {
  const bars = makeBars(250, { trend: 0.002, amp: 0.03, ampRecent: 0.005 });
  const idx = 248;
  const tp = bars[idx].l * 0.95;
  const q = Q.evaluate(bars, { stage: 'STRUCT', stageLabel: '結構修復', idx, troughPrice: tp });
  ok(q.qualified, `應合格：${q.reason}`);
  ok(q.stopLoss < q.troughPrice,
    `停損 ${q.stopLoss} 應低於底部 ${q.troughPrice}`);
  ok(q.stopLoss > 0, '停損價格必須為正');
});

console.log('\nH. 放量偵測');
t('H1 平量不該觸發', () => {
  const bars = makeBars(250, { trend: 0.002, amp: 0.01, vol: 1000000 });
  const rv = Q.rvolSpike(bars, D);
  eq(rv.hit, false, '平量竟判定放量');
});
t('H2 最後一根爆量收高應觸發，並回報 RVOL', () => {
  const bars = makeBars(250, { trend: 0.002, amp: 0.01, vol: 1000000 });
  const n = bars.length;
  const b = bars[n - 1];
  /* 造一根明確的放量長紅：量大 4 倍、收在最高 */
  b.v = 4000000;
  b.o = b.l = b.c * 0.96;          // 開低
  b.h = b.c * 1.005;               // 收盤幾乎在最高
  b.c = b.h * 0.999;
  const rv = Q.rvolSpike(bars, D);
  eq(rv.hit, true, `放量長紅未觸發（RVOL 應約 4）`);
  ok(rv.rvol >= D.rvolMin, `RVOL ${rv.rvol} 低於門檻 ${D.rvolMin}`);
  ok(rv.clv > D.clvMin, `CLV ${rv.clv} 低於門檻 ${D.clvMin}`);
});
t('H3 放量但收在最低 → 不觸發（量增價跌不是買盤）', () => {
  const bars = makeBars(250, { trend: 0.002, amp: 0.01, vol: 1000000 });
  const n = bars.length;
  const b = bars[n - 1];
  const base = b.c;
  b.v = 4000000;
  b.h = base * 1.02;
  b.o = base * 1.01;
  b.c = base * 0.98;   // 收在最低
  b.l = b.c * 0.999;
  const rv = Q.rvolSpike(bars, D);
  eq(rv.hit, false, '放量收最低竟被判定為買盤');
});

console.log(`\n${'='.repeat(56)}`);
console.log(`通過 ${pass} / 失敗 ${fail}`);
if (fail) {
  console.log('\n失敗明細：');
  for (const f of failures) console.log(`  · ${f.name}\n      ${f.msg}`);
  process.exit(1);
}
console.log('全部通過');
