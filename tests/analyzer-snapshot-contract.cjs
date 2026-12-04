#!/usr/bin/env node
'use strict';

/**
 * 分析結果 → 篩選欄位 的「白名單契約」測試（全離線、零依賴）
 * ==========================================================
 * 執行：node tests/analyzer-snapshot-contract.cjs
 *
 * ── 這支測試存在的理由 ────────────────────────────────────
 *
 * analyzer.analyze() 的輸出物件是**手寫的白名單**：
 *
 *     snapshot: {
 *       mas: s.mas, rsi: s.rsi, ...        // ← 只有列出來的欄位會出去
 *     }
 *
 * 任何在 buildSnapshot() 裡算好、但**忘了列進這份白名單**的欄位，
 * 都會被靜默丟棄。而下游的 flatten() 讀不到就給 null，
 * 於是分數整體偏低、畫面出現破折號——**完全不會報錯**。
 *
 * ── 實際發生過的事故（2026-11-30）────────────────────────
 *
 * 我把趨勢因子從「52 週靜態指標」換成 VCP 收窄 + 高點收斂，
 * 在 buildSnapshot() 裡正確算出 s.vcp / s.convergence，
 * 也在 flatten() 裡正確讀取 snap.vcp / snap.convergence。
 * 兩端都對，但**中間的白名單沒加**。
 *
 * 後果：
 *   · 趨勢因子固定 0 分（15 分權重作廢）
 *   · 總分最高只到 67.4，於是我設的 MIN_SCORE=68 讓 55 檔全數落榜
 *   · 前端顯示「0 列」，看起來像「今天沒有好股票」
 *
 * 我當時的第一反應是「門檻太嚴，把它調鬆」——那會把真正的 bug
 * 埋進一個看起來已修好的設定值裡。真正該修的是這條接線。
 *
 * 同一次事故還發現 snapshot 少了 `price`，導致 distAtr / rrRatio
 * 全部算不出來。兩個缺失、同一個根因、同樣靜默。
 *
 * ── 測法 ─────────────────────────────────────────────────
 * 不連網、不呼叫 analyze()（那要 3–10 秒且依賴上游）。
 * 直接檢查白名單是否涵蓋 flatten() 需要的每一個欄位——
 * 這是唯一能在「改壞的當下」就變紅的檢法。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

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

const ANALYZER = fs.readFileSync(path.join(ROOT, 'lib', 'analyzer.js'), 'utf8');
const SCREENER = fs.readFileSync(path.join(ROOT, 'lib', 'screener.js'), 'utf8');

/** 取出 analyzer.js 裡最終回傳的 snapshot 白名單區塊 */
function snapshotBlock() {
  const m = ANALYZER.match(/\n    snapshot: \{([\s\S]*?)\n    \},\n/);
  assert.ok(m, 'analyzer.js 找不到最終 snapshot 白名單區塊');
  return m[1];
}

/** 取出 buildSnapshot 內回傳物件的欄位名 */
function builtSnapshotKeys() {
  /*
   * buildSnapshot 的 return 有兩種寫法：
   *   · 簡寫      price,           → 只是一個識別字加分號
   *   · 具名      mas: ...,        → name: expr
   * 兩種都要抓到，否則 price 這種簡寫欄位會被漏掉。
   */
  const m = ANALYZER.match(/return \{\s*\n\s*price,([\s\S]*?)\n  \};\n\}/);
  assert.ok(m, 'analyzer.js 找不到 buildSnapshot 的 return');
  const body = 'price,\n' + m[1];
  const keys = [];
  const re = /^\s{4}([a-zA-Z_$][\w$]*)\s*(?=[,:])/gm;
  let k;
  while ((k = re.exec(body))) keys.push(k[1]);
  return keys;
}

/** 取出 flatten() 讀取 snap.xxx 的所有欄位名 */
function flattenReads() {
  const m = SCREENER.match(/function flatten\(analysis\) \{([\s\S]*?)\n\}/);
  assert.ok(m, 'screener.js 找不到 flatten()');
  const names = new Set();
  const re = /\bsnap\.([a-zA-Z_$][\w$]*)/g;
  let k;
  while ((k = re.exec(m[1]))) names.add(k[1]);
  return [...names];
}

console.log('\n=== A 白名單完整性 ===\n');

t('A1 白名單涵蓋 flatten() 讀取的每一個 snapshot 欄位', () => {
  /*
   * 這是本檔的核心。flatten() 是唯一把分析結果轉成篩選列的地方，
   * 所以它讀的欄位就是「必須存在於白名單」的最小集合。
   * 少一個，那個欄位在整條管線上就等於不存在。
   *
   * ── 為什麼要排除有 meta fallback 的欄位 ──────────────────
   * flatten() 有兩處是「先讀 snap，沒有再讀 meta」：
   *     price   : snap.price ?? meta.price
   *     changePct: snap.changePct ?? meta.changePercent
   * 這兩個即使 snapshot 沒帶，仍然拿得到值（來自 meta）。
   *
   * 所以它們不是白名單的硬性義務——但 price 我仍然加進了白名單，
   * 因為 meta.price 是「最後成交價」，而 snapshot.price 是同一輪
   * 計算用的價，兩者理論上一致、實務上曾經不同步。用計算當下的
   * 那個價，才能保證 distAtr 與畫面上的價格是同一個基準。
   * 這一段用註解記下來，避免後人以為它只是多餘的重複。
   */
  const block = snapshotBlock();
  const HAS_META_FALLBACK = new Set(['price', 'changePct']);
  const needed = flattenReads().filter((n) => !HAS_META_FALLBACK.has(n));
  assert.ok(needed.length >= 4, `flatten() 讀到的欄位太少（${needed.length}），解析可能有問題`);

  const missing = needed.filter((name) => {
    /* 白名單寫法有 `name,` 與 `name: expr,` 兩種 */
    return !new RegExp(`(^|[\\s{,])${name}\\s*[,:]`, 'm').test(block);
  });
  assert.strictEqual(missing.length, 0,
    `白名單漏了 flatten() 需要的欄位：${missing.join('、')}`);
});

t('A1b 巢狀欄位（volume.xxx / vcp.xxx）的父層必須在白名單裡', () => {
  /*
   * flatten() 讀的是 `snap.volume.vol20` 與 `snap.vcp.tightening`。
   * 白名單漏掉父層 volume / vcp 時，子欄位全部變成 undefined，
   * 而錯誤完全靜默——這正是 vcp 那次事故的形態。
   */
  const block = snapshotBlock();
  const parents = [...new Set((SCREENER.match(/\bsnap\.([a-zA-Z_$][\w$]*)\s*\??\./g) || [])
    .map((s) => s.replace(/^snap\./, '').replace(/\s*\??\.$/, '')))];
  assert.ok(parents.length >= 1, '沒有偵測到任何巢狀欄位讀取');
  const missing = parents.filter((p) => !new RegExp(`(^|[\\s{,])${p}\\s*[,:]`, 'm').test(block));
  assert.strictEqual(missing.length, 0, `白名單漏了巢狀父層：${missing.join('、')}`);
});

t('A2 vcp 與 convergence 必須在白名單裡', () => {
  /*
   * 具名鎖住 2026-11-30 那次事故。
   * 趨勢因子的材料換成這兩個之後，它們就是評分的一部分；
   * 少了它們，趨勢因子 15 分直接歸零。
   */
  const block = snapshotBlock();
  for (const key of ['vcp', 'convergence']) {
    assert.ok(new RegExp(`(^|[\\s{,])${key}\\s*[,:]`, 'm').test(block),
      `snapshot 白名單缺少 ${key}（趨勢因子會固定 0 分）`);
  }
});

t('A3 price 必須在白名單裡', () => {
  /*
   * flatten() 的 distAtr 與 rrRatio 都以 snap.price 為基準。
   * 少了它這兩個關鍵數字全部變 null，而畫面只會是「—」。
   */
  const block = snapshotBlock();
  assert.ok(/(^|[\s{,])price\s*[,:]/m.test(block),
    'snapshot 白名單缺少 price（distAtr 與 rrRatio 會全部算不出來）');
});

t('A4 buildSnapshot 確實產出下游需要的欄位', () => {
  /*
   * 反向檢查：白名單寫了 `vcp,` 但如果 buildSnapshot 根本沒算出 s.vcp，
   * 那傳出去的仍然是 undefined——兩端都要有才行。
   *
   * 註：`price` 以簡寫形式出現在 return 的最前面，解析器不一定抓得到，
   * 所以 price 由 A3 單獨驗（白名單層）＋ 這裡用原始碼直接確認。
   */
  const keys = builtSnapshotKeys();
  assert.ok(keys.length >= 8, `buildSnapshot 回傳欄位只有 ${keys.length} 個，解析可能失效`);
  for (const key of ['vcp', 'convergence']) {
    assert.ok(keys.includes(key), `buildSnapshot 沒有產出 ${key}（白名單寫了也傳不出東西）`);
  }
  /* price 以簡寫出現，用原始碼確認它真的在 return 物件裡 */
  assert.ok(/return \{\s*\n\s*price,/.test(ANALYZER), 'buildSnapshot 的 return 沒有產出 price');
});

console.log('\n=== B 下游確實在讀 ===\n');

t('B1 flatten() 會把 vcp / convergence 放進列物件', () => {
  /* 白名單有、flatten 有讀、但沒寫進列物件 → 前端與評分仍拿不到。 */
  const m = SCREENER.match(/function flatten\(analysis\) \{([\s\S]*?)\n\}/);
  const body = m[1];
  assert.ok(/vcpTightening\s*:/.test(body), 'flatten() 沒有輸出 vcpTightening');
  assert.ok(/highConvPct\s*:/.test(body), 'flatten() 沒有輸出 highConvPct');
});

t('B1b flatten() 會把 targetSource 搬進列物件', () => {
  /*
   * 這是第三次「算好了但沒搬運」的同類事故。
   *
   * analyzer 的 buyZone 早就有 targetSource（'atr' / 'resistance'），
   * API 也確實回傳了它——但 flatten() 沒把它放進列物件，
   * 於是前端 r.targetSource 永遠是 undefined，
   * 「ATR×3 / 壓力位」的來源標籤從來沒顯示過。
   *
   * 這類錯誤的共通點：**沒有任何一端報錯**。
   * 上游算對了、API 有帶、前端也有寫渲染邏輯，
   * 就中間少了一行賦值。所以只能靠契約測試鎖住。
   */
  const m = SCREENER.match(/function flatten\(analysis\) \{([\s\S]*?)\n\}/);
  const body = m[1];
  assert.ok(/targetSource\s*:/.test(body),
    'flatten() 沒有輸出 targetSource（前端來源標籤會永遠空白）');
  assert.ok(/zone\.targetSource/.test(body),
    'flatten() 的 targetSource 應取自 zone.targetSource');

  /* analyzer 端真的要產出它 */
  assert.ok(/targetSource,/.test(ANALYZER), 'analyzer 的 buyZone 沒有產出 targetSource');
});

t('B2 gate.score 會讀這兩個欄位', () => {
  const GATE = fs.readFileSync(path.join(ROOT, 'lib', 'gate.js'), 'utf8');
  assert.ok(/row\.vcpTightening/.test(GATE), 'gate.score 沒有讀 vcpTightening');
  assert.ok(/row\.highConvPct/.test(GATE), 'gate.score 沒有讀 highConvPct');
});

t('B3 趨勢因子缺值時給 0 分而不是中間分', () => {
  /*
   * 缺資料代表無從判斷。給中間分等於假裝「它還不錯」，
   * 會讓一檔「資料不全」的股票看起來像「表現普通」。
   */
  const gate = require(path.join(ROOT, 'lib', 'gate.js'));
  const base = {
    price: 100, avgVol: 2e7, rvol: 1.2, distAtr: 1, atrPct: 4, distMa20Atr: 1,
  };
  const withVcp = gate.score({ ...base, vcpTightening: 0.8, vcpPairs: 3, highConvPct: 5 }, { rsPct: 70 });
  const noVcp = gate.score(base, { rsPct: 70 });

  const tWith = withVcp.detail.find((d) => d.key === 'trend');
  const tNo = noVcp.detail.find((d) => d.key === 'trend');
  assert.ok(tWith.score > tNo.score,
    `有 VCP 的趨勢分應高於缺值：${tWith.score} vs ${tNo.score}`);
  assert.strictEqual(tNo.score, 0, `缺值時趨勢因子應為 0，實得 ${tNo.score}`);
});

console.log('\n=== C 門檻與分數尺度 ===\n');

t('C1 MIN_SCORE 必須落在「滿分 100」的合理區間', () => {
  /*
   * 這一條擋的是「門檻設得比實際最高分還高」這種災難。
   *
   * 2026-11-30 我把 MIN_SCORE 設成 68，而當時因為 vcp 接線斷掉，
   * 全母體最高只有 67.4 —— 門檻高於天花板，於是**永遠回空清單**。
   * 而空清單的畫面是「今天沒有符合條件的標的」，完全看不出是設定錯誤。
   *
   * 這裡不驗絕對值（那需要真實分佈，見下面的說明），只驗：
   *   · 不是 0（那就沒有門檻）
   *   · 不超過 80（一個「幾乎不可能達到」的門檻等於關閉功能）
   */
  const gate = require(path.join(ROOT, 'lib', 'gate.js'));
  assert.ok(gate.MIN_SCORE > 0, 'MIN_SCORE 不可為 0（等於沒有門檻）');
  assert.ok(gate.MIN_SCORE <= 80,
    `MIN_SCORE=${gate.MIN_SCORE} 過高，可能高於實際可達分數而讓清單永遠為空`);
});

t('C2 五個因子的權重加總為 100', () => {
  /* 權重不等於 100 時，「幾分算及格」會失去絕對意義。 */
  const gate = require(path.join(ROOT, 'lib', 'gate.js'));
  const full = gate.score({
    price: 100, avgVol: 5e9, rvol: 1.5, distDtr: 0, distAtr: 0, atrPct: 1,
    distMa20Atr: 0.5, vcpTightening: 1, vcpPairs: 3, highConvPct: 20,
  }, { rsPct: 100 });
  const total = full.detail.reduce((s, d) => s + d.max, 0);
  assert.strictEqual(total, 100, `五因子權重合計應為 100，實得 ${total}`);
});

t('C3 量能因子在 1 倍量時給中位分（不是 0，也不是滿分）', () => {
  /*
   * 「1 倍量」是完全正常的一天。舊版給 0 分（92% 的股票掛零，
   * 20 分權重形同作廢）；若改成給滿分，又變成「正常＝最好」，
   * 失去了「量增確認」的意義。正確的是中位。
   */
  const gate = require(path.join(ROOT, 'lib', 'gate.js'));
  const s = gate.score({
    price: 100, avgVol: 2e7, rvol: 1.0, distAtr: 1, atrPct: 4,
    distMa20Atr: 1, vcpTightening: 0.6, vcpPairs: 3, highConvPct: 0,
  }, { rsPct: 70 });
  const v = s.detail.find((d) => d.key === 'volume');
  const frac = v.score / v.max;
  assert.ok(frac > 0.3 && frac < 0.7,
    `1 倍量應落在中位區間（0.3–0.7），實得 ${frac.toFixed(2)}（${v.score}/${v.max}）`);

  /* 單調性：量增必須更好 */
  const more = gate.score({
    price: 100, avgVol: 2e7, rvol: 1.4, distAtr: 1, atrPct: 4,
    distMa20Atr: 1, vcpTightening: 0.6, vcpPairs: 3, highConvPct: 0,
  }, { rsPct: 70 });
  assert.ok(more.detail.find((d) => d.key === 'volume').score > v.score,
    '量增應該得分更高（單調性被破壞）');
});

console.log('\n=== D 見底品質與寬度欄位的契約（2026-12 新增）===\n');

/*
 * ── 為什麼 trough* 不能套用 A1 的檢法 ─────────────────────
 *
 * A1 驗的是「flatten() 讀了 snap.X，所以白名單要有 X」。
 * 但 trough* 這批欄位**不是從 snapshot 來的**：
 *
 *   analyze() 回傳的 snapshot 不含見底資訊，trough-quality 是在
 *   screener 的迴圈裡、analyze() 之後另外算好、再手動寫進 row 的
 *   （見 screener.js「見底品質」那段，有 try/catch 包住）。
 *
 * 所以對它們來說，「漏搬」不會發生在 snapshot 白名單，而是會發生在
 * 「算好了卻沒寫進 row」——也就是本專案已經踩過三次的同一個坑
 * （targetSource / vcp badge / signal-bundle 的 peaks）。
 *
 * 這裡改用原始碼層的雙向檢查：算的端有沒有寫進 row、
 * 輸出的 RowObject 有沒有涵蓋這些欄位。
 * 真正的端到端驗證在 tests/screener-trough-integration.cjs 與
 * scripts/prod-smoke.cjs 第 7 節。
 */
const TROUGH_FIELDS = [
  'troughQualified',
  'troughScore',
  'troughStage',
  'troughStageLabel',
  'troughBarsSince',
  'troughDate',
  'troughPrice',
  'troughAbovePct',
  'troughStopLoss',
  'troughStopLossPct',
  'troughContraction',
  'troughBadges',
  'troughBreakdown',
  'troughRvol',
  'troughPocketPivot',
];

t('D1 screener 在 analyze 之後把見底結果寫進 row', () => {
  /*
   * 這是「算好 ≠ 搬到名單上」的守衛。
   * 只驗 trough-core / trough-quality 有沒有被 require 不夠——
   * 那兩支一直都在，問題從來不是它們算不出來，而是算完沒人搬。
   */
  assert.ok(/require\('\.\/trough-quality'\)/.test(SCREENER),
    'screener 沒有 require trough-quality');
  assert.ok(/row\.troughScore\s*=/.test(SCREENER),
    'screener 沒有把 troughScore 寫進 row（算了但沒搬）');
  assert.ok(/row\.troughQualified\s*=/.test(SCREENER),
    'screener 沒有把 troughQualified 寫進 row');
});

t('D2 見底欄位必須有 null 防護（不得被 +v 或 isFinite 轉成 0）', () => {
  /*
   * troughScore 可能是 null（未通過品質層）。
   * 若某處寫成 `+row.troughScore` 或 `Number(row.troughScore)`，
   * null 會變成 0——而 0 分的意思是「品質極差」，
   * 與「沒有評估」完全相反。
   *
   * 這正是 §5.4 #2 那個 `+null === 0` 陷阱。這裡用原始碼掃描攔住。
   */
  const bad = [];
  const re = /(?:\+\s*row\.trough|Number\(\s*row\.trough)/g;
  let m;
  while ((m = re.exec(SCREENER))) bad.push(m[0]);
  assert.strictEqual(bad.length, 0,
    `見底欄位被強制轉數字（null 會變 0）：${bad.join('、')}`);
});

t('D3 pocket_pivot badge 必須在 trough-quality 裡產生', () => {
  /*
   * badge 是「算好卻沒掛上」的典型受害者（vcp badge 就中過一次）。
   * 這裡確認 key 與中文標籤都存在，且真的有 push 進 badges。
   */
  const TQ = fs.readFileSync(path.join(ROOT, 'lib', 'trough-quality.js'), 'utf8');
  assert.ok(/key:\s*'pocket_pivot'/.test(TQ), 'trough-quality 沒有產生 pocket_pivot badge');
  assert.ok(/label:\s*'口袋支點'/.test(TQ), 'pocket_pivot badge 缺少中文標籤');
  assert.ok(/badges\.push\(\{\s*key:\s*'pocket_pivot'/.test(TQ),
    'pocket_pivot 有定義但沒有 push 進 badges');
});

t('D4 pocketPivot 必須匯出（否則前端與測試都拿不到）', () => {
  const TQ = require(path.join(ROOT, 'lib', 'trough-quality.js'));
  assert.strictEqual(typeof TQ.pocketPivot, 'function', 'pocketPivot 沒有匯出');
  assert.ok(TQ.TQS_DEFAULTS.ppLookback > 0, 'ppLookback 預設值缺失');
  assert.ok(TQ.TQS_DEFAULTS.ppMaxBonus > 0, 'ppMaxBonus 預設值缺失');
  /*
   * 上限必須低於 rvol 的 8：兩者常同時命中，都給 8 會讓「有量」
   * 壓過「結構」。這條防的是「隨手把數字調大」。
   */
  assert.ok(TQ.TQS_DEFAULTS.ppMaxBonus < 8,
    `ppMaxBonus 應小於 rvol 的 8 分，實得 ${TQ.TQS_DEFAULTS.ppMaxBonus}`);
});

t('D5 market-breadth 模組匯出完整且零外部請求', () => {
  const B = require(path.join(ROOT, 'lib', 'market-breadth.js'));
  for (const fn of ['compute', 'classify', 'distributionDays', 'pctAbove']) {
    assert.strictEqual(typeof B[fn], 'function', `market-breadth 沒有匯出 ${fn}`);
  }
  /*
   * 零外部請求是硬性約束：若 market-breadth 引了 datasource / yahoo，
   * 它就從「純記憶體計算」變成「再打一輪 500 檔」，在 Render 的
   * 30 秒連線上限下會直接讓篩選跑不完。
   */
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'market-breadth.js'), 'utf8');
  assert.ok(!/require\(['"]\.\/(datasource|yahoo|eastmoney|tencent)['"]\)/.test(src),
    'market-breadth 不得引用資料源模組（必須是純記憶體計算）');
});

t('D6 screener 的 stats 有掛上寬度與板塊共振', () => {
  assert.ok(/marketBreadth:/.test(SCREENER), 'stats 沒有 marketBreadth 欄位');
  assert.ok(/sectorResonance:/.test(SCREENER), 'stats 沒有 sectorResonance 欄位');
  /*
   * 兩者都必須標 applied:false。這個旗標的用途是讓讀 API 的人
   * 一眼知道「它沒有參與篩選判定」，不必去讀程式碼確認。
   */
  assert.ok(/marketBreadth[\s\S]{0,200}applied:\s*false/.test(SCREENER),
    'marketBreadth 缺少 applied:false 標註');
});

console.log('\n=== E 行動建議的搬運契約（2026-12 新增）===\n');

t('E1 flatten() 有搬運 zoneRiskReward（風控閘門要用的那個盈虧比）', () => {
  /*
   * ⚠ 這一條防的是「用錯欄位」而不是「忘記搬」。
   *
   * flatten() 有兩個長得很像的盈虧比：
   *   rrRatio        = (target − price) / (price − stop)      ← 現價基準
   *   zoneRiskReward = (target − upper) / (upper − stopLoss)  ← 買區上緣基準
   *
   * 行動建議的 1.2 門檻用的是後者（analyzer.buyZone.riskReward 的原義）。
   * 若有人圖方便拿 rrRatio 去過門檻，同一檔股票會因為「現價離買區
   * 多遠」而翻轉結論——那不是盈虧比變了，是分母變了。
   * 而後果完全靜音：卡片仍然顯示得很有道理。
   */
  assert.ok(/zoneRiskReward:\s*fix\(zone\.riskReward/.test(SCREENER),
    'flatten() 沒有搬運 zone.riskReward 到 zoneRiskReward');
});

t('E2 attachAction 有把 actionCode / actionLabel 寫進列物件', () => {
  assert.ok(/function attachAction\(/.test(SCREENER), '找不到 attachAction()');
  for (const f of ['actionCode', 'actionLabel', 'actionIcon', 'actionTone', 'actionSummary', 'actionVetoed']) {
    assert.ok(new RegExp('row\\.' + f + '\\s*=').test(SCREENER),
      `attachAction 沒有寫入 ${f}`);
  }
});

t('E3 attachAction 有算 bundle（否則風險否決永遠不會觸發）', () => {
  /*
   * ── 這是本輪最重要的一條靜音陷阱 ─────────────────────────
   *
   * synthesize() 的第一層是風險否決，第一條規則是
   * `bundle.risk === 'high'`。若 attachAction 只傳 analysis 不傳 bundle，
   * 否決規則**完全不會觸發**——一個已經見到頂部型態的高分股，
   * 會在選股表上得到「🟢 多頭回測」的綠色徽章。
   *
   * 那正好是這個功能要防止的情況，而且看起來一切正常，
   * 甚至比其他股票更吸引人。所以用原始碼層面的斷言釘住它。
   */
  const m = SCREENER.match(/function attachAction\([\s\S]*?\n\}\n/);
  assert.ok(m, '找不到 attachAction 本體');
  const body = m[0];

  assert.ok(/require\(['"]\.\/signal-bundle['"]\)/.test(body),
    'attachAction 沒有 require signal-bundle');
  assert.ok(/let bundle = null|var bundle = null/.test(body),
    'attachAction 沒有初始化 bundle 變數');
  assert.ok(/SB\.build\(/.test(body), 'attachAction 沒有呼叫 SB.build()');

  /*
   * 斷言「synthesize(...) 的參數物件裡有 bundle」。
   * 這裡不能只搜 'bundle' 這個字（變數宣告也會命中），
   * 要抓 synthesize({ ... }) 那一段再檢查 key。
   */
  const call = body.match(/synthesize\(\{([\s\S]*?)\}\)/);
  assert.ok(call, 'attachAction 沒有呼叫 synthesize');
  assert.ok(/(^|\n)\s*bundle\s*,/.test(call[1]) || /(^|\n)\s*bundle\s*:\s*bundle/.test(call[1]),
    'synthesize 呼叫沒有帶上 bundle（風險否決會完全失效）');
});

t('E4 呼叫端在 trough 之後才呼叫 attachAction（順序不可顛倒）', () => {
  /*
   * synthesize() 需要 troughQuality 當輸入，而 trough 是在 flatten()
   * 之後才算的。若 attachAction 被搬到 flatten 旁邊，
   * 見底劇本（TROUGH_RECOVERY）就永遠不會成立——而且是靜音的：
   * 那一類股票會退回 NEUTRAL_WATCH，看起來只是「今天沒機會」。
   *
   * ⚠ 這裡不能用 indexOf('attachAction(row, analysis')：
   * 那會先命中**函式定義**處的註解與簽名，而函式定義在檔案很前面，
   * 於是「順序」的斷言永遠失敗——這是測試自己寫錯，不是程式碼的錯。
   * 正確做法是定位「呼叫點」（結尾有分號、前面有 if/else 縮排）。
   */
  /* 找呼叫點：attachAction(row, analysis, ...) 後面接 ; 或 ) */
  const callRe = /attachAction\(row,\s*analysis,\s*[^)]*\);/g;
  const calls = [];
  let mm;
  while ((mm = callRe.exec(SCREENER))) calls.push(mm.index);
  assert.ok(calls.length >= 1, '找不到 attachAction 的呼叫點');

  /* 找 trough 計算的「寫入點」：row.troughQualified = true 只在計算成功時發生 */
  const iTrough = SCREENER.indexOf('row.troughScore = q.score');
  assert.ok(iTrough > 0, '找不到 trough 寫入點');

  for (const c of calls) {
    assert.ok(c > iTrough,
      `attachAction 呼叫點在 trough 之前（${c} < ${iTrough}）；見底劇本會永遠不成立`);
  }
});

t('E5 合成失敗時不讓整檔變成「分析失敗」', () => {
  /*
   * flatten/attachAction 的呼叫端會把拋出的錯誤記成 failures，
   * 使用者在大漏斗上看到「失敗 +1」然後去查網路——
   * 而真正的原因是我們自己的一個附加欄位算壞了。
   */
  const m = SCREENER.match(/function attachAction\([\s\S]*?\n\}\n/);
  assert.ok(m, '找不到 attachAction 本體');
  assert.ok(/try\s*\{/.test(m[0]) && /catch\s*\(/.test(m[0]),
    'attachAction 沒有包 try/catch，失敗會拖垮整檔');
});

console.log('\n=== F 指標 → 解讀段落 的映射契約（2026-12 新增）===\n');

/*
 * ── 這一節在防什麼 ────────────────────────────────────────
 *
 * 規格 §3.5 要求主頁 CHART 態有「圖下指標解讀帶」：橫向列出
 * analyze.snapshot 的各項指標，點任一個就展開它的解讀段落。
 *
 * 實作方式是給 buildRationale 的每一段加 keys: ['rsi','macd']，
 * 建立「指標 → 段落」的多對多映射。前端只做查表，不重算任何東西。
 *
 * 這種映射的失敗模式跟本檔前面那幾條一模一樣：**完全靜音**。
 *   · 段落忘了寫 keys → 點指標沒反應，畫面不會有任何錯誤
 *   · keys 寫了一個 snapshot 沒有的名字 → 那個指標永遠查不到段落
 *   · 某個指標不在任何段落的 keys 裡 → 它在解讀帶上點了不會展開
 *
 * 三種都不會 throw、不會 console.error，只是功能默默不存在。
 * 所以必須用契約測試釘住。
 */

/** 取出 buildRationale 本體（到 return lines 為止） */
function rationaleSource() {
  const start = ANALYZER.indexOf('function buildRationale(');
  assert.ok(start > 0, 'analyzer.js 找不到 buildRationale');
  const end = ANALYZER.indexOf('return lines;', start);
  assert.ok(end > start, '找不到 buildRationale 的 return lines');
  return ANALYZER.slice(start, end);
}

/** 解析出每一段的 { title, keys } —— 用原始碼順序配對 */
function rationaleSections() {
  const src = rationaleSource();
  const out = [];
  /* 逐個 lines.push({...}) 區塊解析：title 必有，keys 可能漏 */
  const re = /lines\.push\(\{\s*\n\s*title:\s*'([^']+)',\s*\n(\s*)keys:\s*\[([^\]]*)\],/g;
  let m;
  while ((m = re.exec(src))) {
    out.push({
      title: m[1],
      keys: m[3].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean),
    });
  }
  return out;
}

/** 所有 lines.push({ 的數量（用來確認沒有段落漏寫 keys） */
function pushCount() {
  return (rationaleSource().match(/lines\.push\(\{/g) || []).length;
}

/** snapshot 白名單裡的鍵名 */
function snapshotKeys() {
  const block = snapshotBlock();
  const keys = new Set();
  const re = /^\s{6}([a-zA-Z_$][\w$]*)\s*(?=[,:])/gm;
  let m;
  while ((m = re.exec(block))) keys.add(m[1]);
  return keys;
}

t('F1 每一段 rationale 都有 keys（漏一段就有一個指標點不動）', () => {
  const sections = rationaleSections();
  const total = pushCount();
  assert.ok(total >= 6, `buildRationale 的段落數異常（${total}），解析可能失效`);
  assert.strictEqual(sections.length, total,
    `有 ${total - sections.length} 段漏寫 keys（解析到 ${sections.length} / 共 ${total} 段）`);
});

t('F2 keys 只能引用 snapshot 真的有的指標', () => {
  /*
   * keys 寫成 snapshot 不存在名字（例如誤寫 'rsiValue' 而非 'rsi'），
   * 前端用 snapshot 的鍵去查表就永遠查不到。而畫面上那個指標
   * 照樣會出現在解讀帶裡（它是從 snapshot 長出來的），
   * 只是點下去沒有任何反應。
   */
  const allowed = snapshotKeys();
  assert.ok(allowed.size >= 10, `snapshot 白名單解析到的鍵太少（${allowed.size}）`);
  const bad = [];
  for (const s of rationaleSections()) {
    for (const k of s.keys) {
      if (!allowed.has(k)) bad.push(`${s.title} → ${k}`);
    }
  }
  assert.strictEqual(bad.length, 0,
    `keys 引用了 snapshot 沒有的指標：${bad.join('、')}`);
});

t('F3 規格指定的 15 項指標都至少對應到一段解讀', () => {
  /*
   * 規格 §3.5 明確列出 15 項：price / mas / rsi / macd / atr / atrPct /
   * adrPct / stage2 / distMa20Atr / ret63 / vcp / convergence / boll /
   * volume / trendSlope。
   *
   * 少對應一項，解讀帶上就會有一顆膠囊「點了不會展開」——
   * 那比不顯示更糟：使用者會以為是壞了。
   */
  const SPEC_KEYS = [
    'price', 'mas', 'rsi', 'macd', 'atr', 'atrPct', 'adrPct', 'stage2',
    'distMa20Atr', 'ret63', 'vcp', 'convergence', 'boll', 'volume', 'trendSlope',
  ];
  const covered = new Set();
  for (const s of rationaleSections()) s.keys.forEach((k) => covered.add(k));
  const missing = SPEC_KEYS.filter((k) => !covered.has(k));
  assert.strictEqual(missing.length, 0,
    `這些指標沒有任何解讀段落可展開：${missing.join('、')}`);
});

t('F4 keys 是新增欄位，title / body 契約不受影響', () => {
  /*
   * 前端 app.js 的判斷依據卡只讀 r.title / r.body，
   * screener.js 的帳本也只搬這兩個。加 keys 不可以動到它們。
   * 這裡直接從原始碼確認三段式結構仍在。
   */
  const src = rationaleSource();
  const withBody = (src.match(/body:\s*/g) || []).length;
  assert.ok(withBody >= 6, `rationale 的 body 段數異常（${withBody}）`);
  assert.strictEqual((src.match(/title:\s*'/g) || []).length, withBody,
    'title 與 body 的段數不一致（有段落缺其中一個）');
});

t('F5 前端有消費 keys（否則標記等於白做）', () => {
  /*
   * 「算好卻沒搬」是本專案踩過四次的坑。keys 加在後端但如果
   * 前端 home.js 從沒讀過它，整個映射就只是幾個沒人看的字串。
   */
  const home = path.join(ROOT, 'public', 'home.js');
  assert.ok(fs.existsSync(home), '找不到 public/home.js（CHART 態指標解讀帶應在此）');
  const src = fs.readFileSync(home, 'utf8');
  assert.ok(/\.keys\b/.test(src), 'home.js 沒有讀 rationale 的 keys（指標對不到段落）');
});

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
