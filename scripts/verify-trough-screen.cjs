#!/usr/bin/env node
'use strict';

/**
 * 見底品質篩選 — 實跑驗證（打真實資料，非離線）
 * ===============================================
 *
 * 這支不是單元測試，是**校準工具**。用途是在改動 trough-quality 的
 * 參數之後，用真實母體回答三個問題：
 *
 *   1. 開啟 requireTroughQuality 之後還剩幾檔？（目標 5–15 檔）
 *   2. 分數有沒有區分度？（不能一堆同分）
 *   3. 每檔的 badge / 收斂比 / 距底% 是不是都真的有值？
 *
 * ── 為什麼不寫進 package.json 的 test:all ──────────────────
 * 因為它會打 500 檔 × 3 個上游請求，跑一轮要好幾分鐘，而且結果
 * 隨行情變動。放進 CI 會讓「程式沒改但測試紅了」變成常態。
 * 它是人要看名單時手動跑的。
 *
 * 用法：
 *   node scripts/verify-trough-screen.cjs              # 全池
 *   node scripts/verify-trough-screen.cjs 120          # 只跑前 120 檔（快）
 *   node scripts/verify-trough-screen.cjs 0 55         # 全池且 minTroughScore=55
 */

const path = require('path');

const pool = require('../lib/pool');
const screener = require('../lib/screener');
const analyzer = require('../lib/analyzer');

const LIMIT = Number(process.argv[2] || 0) || 0;
const MIN_SCORE = Number(process.argv[3] || 0) || 0;

function pct(v) {
  return v == null ? '—' : (v > 0 ? '+' : '') + v.toFixed(1) + '%';
}

function pad(s, n) {
  s = String(s == null ? '—' : s);
  while (s.length < n) s += ' ';
  return s;
}

function padL(s, n) {
  s = String(s == null ? '—' : s);
  while (s.length < n) s = ' ' + s;
  return s;
}

(async () => {
  const all = pool.all();
  const symbols = LIMIT > 0 ? all.slice(0, LIMIT) : all;

  console.log('');
  console.log('=== 見底品質篩選實跑 ===');
  console.log('母體 ' + symbols.length + ' 檔' + (LIMIT > 0 ? '（前 ' + LIMIT + ' 檔取樣）' : '（全池）'));
  console.log('門檻 minTroughScore=' + MIN_SCORE);
  console.log('');

  const t0 = Date.now();

  /*
   * deps 只給 analyzer 與 symbols。
   * forecast / datasource / thermometer 都是選配（screener 內部有防護），
   * 這裡刻意不給——順便驗證「少了這三個依賴，見底計算仍然成立」。
   */
  const res = await screener.screen(
    { analyzer, symbols },
    {
      market: 'us',
      limit: 200,           // 上限就是 200，比這更大的值會被 BAD_PARAMS 擋掉
      topN: 20,
      minScore: 0,          // 關掉技術評分下限：這裡要看的是見底層本身
      maxDistAtr: 50,       // 用到上限，避免買區距離擋掉樣本（合法值域是 0–50）
      diversifySector: false, // 不去重：要看見底層的完整通過名單，不是去重後的精選
      enforceGate: false,   // 關掉 Gate：否則會混進「Gate 淘汰」與「見底不合格」兩種原因
      requireTroughQuality: 1,
      minTroughScore: MIN_SCORE,
      sortBy: 'troughScore',
      sortDir: 'desc',
    },
    { budgetMs: 10 * 60 * 1000, concurrency: 6 }
  );

  const ms = Date.now() - t0;

  if (!res.ok) {
    console.log('篩選失敗：' + JSON.stringify(res.error));
    process.exit(1);
  }

  const rows = res.rows || [];
  console.log('耗時 ' + (ms / 1000).toFixed(1) + 's · 通過 ' + rows.length + ' 檔'
    + ' · 分析 ' + (res.stats && res.stats.analyzed) + ' 檔'
    + (res.stats && res.stats.timedOut ? ' · ⚠ 逾時（僅檢查部分母體）' : ''));
  console.log('');

  if (!rows.length) {
    console.log('（沒有任何一檔通過）');
  } else {
    console.log(pad('代碼', 7) + padL('分數', 5) + '  ' + pad('型態', 10)
      + padL('距底', 5) + '  ' + pad('振幅收斂', 16)
      + padL('高於底', 8) + '  ' + padL('停損%', 7) + '  標籤');
    console.log('-'.repeat(96));
    for (const r of rows) {
      const c = r.troughContraction || {};
      const ct = (c.basePct != null && c.recentPct != null)
        ? (c.basePct + '% → ' + c.recentPct + '% (' + c.shrinkPct + '%)') : '—';
      const badges = (r.troughBadges || []).map((b) => '[' + b.label + ']').join(' ');
      console.log(
        pad(r.symbol, 7)
        + padL(r.troughScore, 5) + '  '
        + pad(r.troughStage, 10)
        + padL('距 ' + r.troughBarsSince, 5) + '  '
        + pad(ct, 16)
        + padL(pct(r.troughAbovePct), 8) + '  '
        + padL(r.troughStopLossPct == null ? '—' : r.troughStopLossPct + '%', 7) + '  '
        + badges
      );
    }
    console.log('');
  }

  /* ---- 分數分布：檢查有沒有「一堆同分」 ---- */
  const scores = rows.map((r) => r.troughScore).filter((v) => v != null);
  if (scores.length) {
    const uniq = new Set(scores);
    const max = Math.max.apply(null, scores);
    const min = Math.min.apply(null, scores);
    const dup = scores.length - uniq.size;
    console.log('分數 ' + min + '–' + max + ' · 不重複 ' + uniq.size + '/' + scores.length
      + (dup > 0 ? ' · ⚠ ' + dup + ' 檔與他人同分' : ' · 無同分'));
  }

  /* ---- 未通過原因分布：回答「為什麼只有這幾檔」 ---- */
  const ex = (res.stats && res.stats.excludedSample) || [];
  const byReason = new Map();
  for (const e of ex) {
    const codes = Array.isArray(e.codes) ? e.codes : [];
    const list = Array.isArray(e.reasons) ? e.reasons : [];
    for (let i = 0; i < Math.max(codes.length, list.length); i++) {
      if (codes[i] !== 'trough' && codes[i] !== 'troughScore') continue;
      const msg = String(list[i] || '');
      /* 把訊息裡的具體數字抽掉，只留原因骨架，才能統計 */
      const key = msg.replace(/\d+(\.\d+)?/g, 'N').replace(/：.*$/, '');
      byReason.set(key, (byReason.get(key) || 0) + 1);
    }
  }
  if (byReason.size) {
    console.log('');
    console.log('未通過原因：');
    const sorted = [...byReason.entries()].sort((a, b) => b[1] - a[1]);
    for (const [k, n] of sorted) console.log('  ' + padL(n, 4) + '  ' + k);
  }

  /* ---- 排序正確性：自己驗一次，不信任 sortRows ---- */
  let sortOk = true;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i - 1].troughScore < rows[i].troughScore) { sortOk = false; break; }
  }
  console.log('');
  console.log('排序（troughScore desc）：' + (sortOk ? '正確' : '✗ 亂序'));

  const emptyBadge = rows.filter((r) => !Array.isArray(r.troughBadges)).length;
  console.log('badges 欄位：' + (emptyBadge ? '✗ ' + emptyBadge + ' 檔缺欄位' : '全部有值（可為空陣列）'));
  console.log('');
})();
