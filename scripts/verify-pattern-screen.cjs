#!/usr/bin/env node
'use strict';

/**
 * 進場型態 v3.0 掃描 — 實跑驗證（打真實資料，非離線）
 * =====================================================
 *
 * 這支不是單元測試，是**校準工具**。用途是在改動 pattern-core 的
 * 參數或三道全域濾網之後，用真實母體回答四個問題：
 *
 *   1. 今天到底有幾檔命中？（v3.0 的預期是「個位數／500」）
 *   2. 四種型態各佔幾檔？有沒有哪一種從來不命中（= 門檻寫死了）？
 *   3. 命中的檔是不是都通過三道濾網（流動性 / 8% 風控 / 260 根）？
 *   4. 被擋掉的檔，主要卡在哪一條？（回答「為什麼今天這麼少」）
 *
 * ── 為什麼不寫進 package.json 的 test:all ──────────────────
 * 與 verify-trough-screen.cjs 同理：它會打 500 檔的 2 年日線，
 * 跑一轮要好幾分鐘，而且結果隨行情變動。放進 CI 會讓
 * 「程式沒改但測試紅了」變成常態。它是人要看名單時手動跑的。
 *
 * 用法：
 *   node scripts/verify-pattern-screen.cjs            # 全池
 *   node scripts/verify-pattern-screen.cjs 120        # 只跑前 120 檔（快）
 *   node scripts/verify-pattern-screen.cjs 0 HTF,VCP  # 全池，只看這兩種型態
 *   node scripts/verify-pattern-screen.cjs 0 "" US    # 全池、不限型態、只美股
 */

const path = require('path');

const pool = require('../lib/pool');
const screener = require('../lib/screener');
const analyzer = require('../lib/analyzer');

const LIMIT = Number(process.argv[2] || 0) || 0;
const TYPES = String(process.argv[3] || '').trim();
const MARKET = String(process.argv[4] || 'US').trim().toLowerCase();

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
function pctLabel(v) {
  if (v == null) return '—';
  return (v > 0 ? '+' : '') + v.toFixed(2) + '%';
}

(async () => {
  const all = pool.all();
  let symbols = all;
  if (MARKET === 'us') symbols = pool.byMarket ? pool.byMarket('us') : all;
  else if (MARKET === 'hk') symbols = pool.byMarket ? pool.byMarket('hk') : all;
  if (LIMIT > 0) symbols = symbols.slice(0, LIMIT);

  console.log('');
  console.log('=== 進場型態 v3.0 掃描實跑 ===');
  console.log('市場 ' + MARKET + ' · 母體 ' + symbols.length + ' 檔'
    + (LIMIT > 0 ? '（前 ' + LIMIT + ' 檔取樣）' : '（全池）'));
  console.log('型態限制 ' + (TYPES || '不限') + '（三道全域濾網一律套用）');
  console.log('');

  const t0 = Date.now();

  /*
   * deps 只給 analyzer 與 symbols。forecast / datasource / thermometer
   * 都不給——順便驗證「少了這三個依賴，型態與其他欄位仍算得出來」。
   */
  const res = await screener.screen(
    { analyzer, symbols },
    {
      market: MARKET === 'hk' ? 'hk' : 'us',
      limit: 200,
      topN: 20,
      minScore: 0,          // 關掉技術評分下限：這裡要看的是型態層本身
      maxDistAtr: 50,       // 用到上限，避免買區距離擋掉樣本（合法值域 0–50）
      diversifySector: false, // 不去重：要看型態層的完整通過名單
      enforceGate: false,   // 關掉 Gate：否則會混進「Gate 淘汰」與「型態不合格」兩種原因
      requirePattern: 1,
      patternTypes: TYPES || [],
      sortBy: 'pattern',
      sortDir: 'asc',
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
    console.log('（今天沒有任何一檔命中）');
  } else {
    console.log(pad('代碼', 8) + pad('型態', 22)
      + padL('現價', 9) + '  ' + padL('觸發價', 9) + '  ' + padL('停損', 9)
      + '  ' + padL('風險%', 7) + '  ' + padL('量比', 6) + '  評估日');
    console.log('-'.repeat(104));
    for (const r of rows) {
      const marks = Array.isArray(r.patternMarks) ? r.patternMarks : [];
      for (let i = 0; i < marks.length; i++) {
        const m = marks[i];
        /* 第一行帶代碼，後續行留白，讓「一檔多型態」看得出來 */
        const sym = i === 0 ? pad(r.symbol, 8) : pad('', 8);
        console.log(
          sym
          + pad(m.short || m.label || m.type, 22)
          + padL(m.price == null ? '—' : m.price.toFixed(2), 9) + '  '
          + padL(m.price == null ? '—' : m.price.toFixed(2), 9) + '  '
          + padL(m.stopLoss == null ? '—' : m.stopLoss.toFixed(2), 9) + '  '
          + padL(m.riskPct == null ? '—' : Math.abs(m.riskPct).toFixed(2), 7) + '  '
          + padL(m.volRatio == null ? '—' : m.volRatio.toFixed(2), 6) + '  '
          + (r.patternToday || '—')
        );
      }
    }
    console.log('');

    /* ---- 型態分佈：哪一種最常／最少命中 ---- */
    const byType = new Map();
    for (const r of rows) {
      for (const t of (r.patternTypes || [])) {
        byType.set(t, (byType.get(t) || 0) + 1);
      }
    }
    const order = ['HTF', 'VCP', 'ENGULF', 'SPRING'];
    console.log('型態分佈：');
    for (const t of order) {
      const n = byType.get(t) || 0;
      console.log('  ' + pad(t, 8) + padL(n, 4) + ' 檔   ' + '#'.repeat(Math.min(n, 40)));
    }
    const multi = rows.filter((r) => (r.patternTypes || []).length > 1).length;
    console.log('  同日多型態：' + multi + ' 檔');
    console.log('');

    /* ---- 風險分佈：8% 是硬上限，看實際落在哪 ---- */
    const risks = rows.map((r) => r.patternRiskPct).filter((v) => v != null).map(Math.abs);
    if (risks.length) {
      risks.sort((a, b) => a - b);
      const med = risks[Math.floor(risks.length / 2)];
      console.log('止損空間（|%|）：最小 ' + risks[0].toFixed(2)
        + ' · 中位 ' + med.toFixed(2)
        + ' · 最大 ' + risks[risks.length - 1].toFixed(2)
        + '（護欄上限 8.00）');
      const over5 = risks.filter((v) => v > 5).length;
      console.log('  其中 > 5% 的有 ' + over5 + ' 檔（這些操作價值相對低）');
    }
  }

  /* ---- 排序正確性：自己驗一次，不信任 sortRows ---- */
  const RANK = { HTF: 0, VCP: 1, ENGULF: 2, SPRING: 3 };
  let sortOk = true;
  for (let i = 1; i < rows.length; i++) {
    const rank = (r) => {
      let b = null;
      for (const t of (r.patternTypes || [])) {
        const v = RANK[t];
        if (v == null) continue;
        if (b === null || v < b) b = v;
      }
      return b;
    };
    const a = rank(rows[i - 1]), b = rank(rows[i]);
    if (a != null && b != null && a > b) { sortOk = false; break; }
  }
  console.log('');
  console.log('排序（pattern 強度 asc，HTF 最前）：' + (sortOk ? '正確' : '✗ 亂序'));

  /* ---- 被排除的原因分佈：回答「為什麼今天這麼少」 ---- */
  const ex = (res.stats && res.stats.excludedSample) || [];
  const byReason = new Map();
  for (const e of ex) {
    const codes = Array.isArray(e.codes) ? e.codes : [];
    const list = Array.isArray(e.reasons) ? e.reasons : [];
    for (let i = 0; i < Math.max(codes.length, list.length); i++) {
      if (codes[i] !== 'pattern' && codes[i] !== 'patternTypes') continue;
      const msg = String(list[i] || '');
      const key = msg.replace(/\d+(\.\d+)?/g, 'N').replace(/：.*$/, '').slice(0, 60);
      byReason.set(key, (byReason.get(key) || 0) + 1);
    }
  }
  if (byReason.size) {
    console.log('');
    console.log('未通過原因（僅取樣本，非全母體）：');
    const sorted = [...byReason.entries()].sort((a, b) => b[1] - a[1]);
    for (const [k, n] of sorted) console.log('  ' + padL(n, 4) + '  ' + k);
  }

  console.log('');
})();
