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

console.log('\n' + '─'.repeat(58));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}: ${f.msg}`);
  process.exit(1);
}
