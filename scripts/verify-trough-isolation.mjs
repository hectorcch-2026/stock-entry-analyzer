/**
 * 驗證：signal-bundle 整合見底後，「見頂判斷」是否逐位元不變。
 *
 * 每個 (切點 × 開/關見底) 組合都跑一個**獨立子行程**，
 * 徹底排除模組快取污染——這是前一版假綠的根因。
 *
 * 判準：
 *   · 停用組必須自檢通過（trough 全為 0），否則該組數據作廢
 *   · troughs 為空的切點 → 兩組判讀欄位逐字元相同
 *   · troughs 非空的切點 → 只驗三條硬性質（見頂不被推翻）
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';

const ROOT = process.cwd();
const RUNNER = path.join(ROOT, 'scripts', 'lib-run-one-signal.cjs');

function run(cutDate, withTrough) {
  const out = execFileSync(process.execPath, [RUNNER, cutDate, withTrough ? '1' : '0'], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26,
  });
  return JSON.parse(out.trim().split('\n').pop());
}

const CUTS = [
  '2026-05-14', '2026-07-29', '2026-10-06', '2026-05-20',
  '2024-09-26', '2019-08-22', '2018-06-12',
  '2026-08-07', '2026-11-20', '2025-04-08', '2021-03-15', '2023-01-05',
  '2019-01-02', '2022-06-16', '2020-03-18',
];

/* 只比判讀欄位。observations 會多出 trough 項，不在回歸範圍。 */
function fingerprint(b) {
  return JSON.stringify({
    bias: b.bias,
    risk: b.risk,
    confidence: b.confidence,
    winner: b.winner ? { k: b.winner.kind, l: b.winner.label, d: b.winner.date } : null,
    conflicts: b.conflicts,
    reasons: b.reasons,
    counts: { b: b.counts.bullish, s: b.counts.bearish, p: b.counts.peak },
    ok: b.ok,
    note: b.note,
  });
}

let fails = 0;
let skipped = 0;
let emptyN = 0;
let activeN = 0;

console.log('=== 逐切點比對（A=含見底 / B=停用見底，各自獨立行程）===');

for (const d of CUTS) {
  const A = run(d, true);
  const B = run(d, false);
  if (A.error || B.error) { console.log(`  ${d}  切點不存在，跳過`); continue; }

  /* 先驗對照組：它必須真的沒有見底 */
  if (!B.selfCheck || !B.selfCheck.ok) {
    fails++;
    console.log(`  ${d}  ✗ 對照組自檢失敗 → 這組比對作廢`);
    console.log('      ', JSON.stringify(B.selfCheck));
    continue;
  }

  const nt = A.counts.trough;
  if (nt > 0) activeN++; else emptyN++;

  if (nt === 0) {
    const fa = fingerprint(A);
    const fb = fingerprint(B);
    if (fa !== fb) {
      fails++;
      console.log(`  ${d}  trough=0  ✗ 不一致`);
      console.log('    B:', fb);
      console.log('    A:', fa);
    } else {
      console.log(`  ${d}  trough=0  ✓ 一致  (${A.bias}/${A.risk}/${A.confidence})`);
    }
  } else {
    const flags = [];
    /* 硬性質 1：B 的見頂 winner 不得被見底取代 */
    if (B.winner && B.winner.kind === 'peak' && (!A.winner || A.winner.kind !== 'peak')) {
      flags.push('見頂 winner 被取代');
    }
    /* 硬性質 2：B 的 high 風險不得被調降 */
    if (B.risk === 'high' && A.risk !== 'high') flags.push('high 風險被調降');
    /* 硬性質 3：B 為 high 風險時，A 的 bias 不得轉多 */
    if (B.risk === 'high' && A.bias !== 'bearish') flags.push('high 風險下 bias 轉多');
    /* 硬性質 4：B 原有的 peak 衝突必須全部保留（可新增，不可消失） */
    const NEW_IDS = ['peak-vs-trough', 'peak-stale-vs-trough', 'trough-multi'];
    const bIds = B.conflicts.map((c) => c.id);
    const aIds = A.conflicts.map((c) => c.id);
    const lost = bIds.filter((id) => aIds.indexOf(id) < 0);
    if (lost.length) flags.push('既有衝突消失 [' + lost + ']');
    /* 硬性質 5：新增的衝突只能是與見底相關的那兩種 */
    const added = aIds.filter((id) => bIds.indexOf(id) < 0);
    const unexpected = added.filter((id) => NEW_IDS.indexOf(id) < 0);
    if (unexpected.length) flags.push('冒出未預期的衝突 [' + unexpected + ']');

    console.log(`  ${d}  trough=${String(nt).padEnd(2)} `
      + `bias ${B.bias}→${A.bias}  risk ${B.risk}→${A.risk}  `
      + `winner ${B.winner ? B.winner.kind : '-'}→${A.winner ? A.winner.kind : '-'}`
      + (flags.length ? '  ✗ ' + flags.join(' / ') : '  ✓'));
    if (flags.length) fails++;
  }
}

/* ---------- 全序列 ---------- */
console.log('\n=== 全序列 ===');
const F = run('__FULL__', true);
console.log('  bias       =', F.bias);
console.log('  risk       =', F.risk);
console.log('  confidence =', F.confidence);
console.log('  counts     =', JSON.stringify(F.counts));
console.log('  winner     =', F.winner ? `${F.winner.kind}/${F.winner.label}/${F.winner.date}/age=${F.winner.age}` : null);
console.log('  sources.trough =', JSON.stringify(F.sourcesTrough));
console.log('  conflicts  =', F.conflicts.map((c) => c.id + '(' + c.severity + ')').join(', ') || '(無)');
if (F.reasons.length) { console.log('  reasons:'); for (const r of F.reasons) console.log('    · ' + r); }

/* 抽樣：見底最多的切點 */
console.log('\n=== 見底活躍切點樣本 ===');
for (const d of ['2026-05-14', '2026-10-06', '2025-04-08']) {
  const A = run(d, true);
  if (A.error) continue;
  console.log(`  ${d}:`);
  for (const t of A.troughDetail) {
    console.log(`    ${t.date}  ${t.label}  age=${t.age} fresh=${t.fresh ? 'Y' : 'N'}  imm=${t.immediacy}  rel=${t.reliability}(prior)`);
  }
}

console.log('\n=== 結論 ===');
console.log(fails === 0 ? '✓ 全部通過（見頂判斷未被影響）' : `✗ ${fails} 項異常`);
console.log(`切點：有見底 ${activeN} / 無見底 ${emptyN}`);
process.exit(fails === 0 ? 0 : 1);
