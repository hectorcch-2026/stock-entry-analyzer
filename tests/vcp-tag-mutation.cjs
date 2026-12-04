#!/usr/bin/env node
'use strict';

/**
 * 變異測試：證明 tests/vcp-tag-unit.cjs 真的抓得到錯。
 *
 * 一個「全部回 hit」的假實作也能讓斷言全綠——如果斷言只驗端點。
 * 這支腳本把六個容易寫錯的地方逐一改壞，確認測試會紅。
 * 每個變異跑完立刻還原，最後再驗一次原始碼仍全綠。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const sleepSab = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepSab, 0, 0, ms);
}

const RETRY_CODES = ['UNKNOWN', 'EPERM', 'EBUSY', 'EACCES'];

/**
 * Windows 上短時間連續寫檔偶爾會遇到防毒／索引器短暫鎖檔，
 * 噴出 UNKNOWN / EPERM / EBUSY / EACCES。加上短退避重試，
 * 避免變異測試因為系統檔案鎖而假失敗或無法還原。
 */
function writeFileSafe(filePath, content, encoding = 'utf8') {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), encoding);
  let lastErr = null;
  for (let attempt = 0; attempt < 12; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'w');
      let written = 0;
      while (written < buf.length) {
        written += fs.writeSync(fd, buf, written, buf.length - written);
      }
      fs.closeSync(fd);
      fd = null;
      return;
    } catch (e) {
      lastErr = e;
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      if (!e || !RETRY_CODES.includes(e.code)) {
        throw e;
      }
      sleepSync(25 + attempt * 20);
    }
  }
  throw lastErr;
}

const ROOT = path.join(__dirname, '..');
const TAG = path.join(ROOT, 'lib', 'vcp-tag.js');
const SCR = path.join(ROOT, 'lib', 'screener.js');

const MUTATIONS = [
  {
    name: 'M1 near 門檻改成一失敗就 miss',
    file: TAG,
    from: 'failed.length === 1 && missing.length === 0',
    to: 'false',
  },
  {
    name: 'M2 把 unknown 併進 miss（布林化）',
    file: TAG,
    from: '} else if (failed.length === 0 && missing.length > 0) {',
    to: '} else if (false) {',
  },
  {
    name: 'M3 低於門檻給同情分 0.2',
    file: TAG,
    from: 'if (value <= lo) return 0;',
    to: 'if (value <= lo) return 0.2;',
  },
  {
    name: 'M4 移除分數上限（隨極端值上升）',
    file: TAG,
    from: 'if (value >= hi) return 1;',
    to: 'if (value >= hi) return Math.min(2, value / hi);',
  },
  {
    name: 'M5 BBW 方向寫反（越大越好）',
    file: TAG,
    from: "const rising = key !== 'bbwPct';",
    to: 'const rising = true;',
  },
  {
    name: 'M6 豁免不看開關（fail-open）',
    file: SCR,
    from: "row.vcpState === 'hit' && opts.vcpEnabled === true",
    to: "row.vcpState === 'hit'",
  },
  {
    name: 'M7 near 也一起豁免',
    file: SCR,
    from: "row.vcpState === 'hit' && opts.vcpEnabled === true",
    to: "(row.vcpState === 'hit' || row.vcpState === 'near') && opts.vcpEnabled === true",
  },
  {
    name: 'M8 豁免也放行評分下限',
    file: SCR,
    from: "} else if (row.score < opts.minScore) {",
    to: "} else if (row.score < opts.minScore && row.vcpState !== 'hit') {",
  },
];

const backups = new Map();
for (const f of [TAG, SCR]) backups.set(f, fs.readFileSync(f, 'utf8'));

function restoreAll() {
  for (const [f, s] of backups) writeFileSafe(f, s, 'utf8');
}

function runTests() {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tests', 'vcp-tag-unit.cjs')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: (e.stdout || '') + (e.stderr || '') };
  }
}

console.log('\n=== 變異測試：vcp-tag-unit ===\n');

const base = runTests();
if (!base.ok) {
  console.log('原始碼本身就不是綠的，先修好再談變異測試。');
  process.exit(1);
}
console.log('  基準：原始碼全綠\n');

let killed = 0;
const survivors = [];

try {
  for (const m of MUTATIONS) {
    const src = fs.readFileSync(m.file, 'utf8');
    if (!src.includes(m.from)) {
      console.log(`  ?? ${m.name}：找不到目標字串，跳過`);
      survivors.push(m.name + '（字串未命中）');
      continue;
    }
    let r;
    try {
      writeFileSafe(m.file, src.replace(m.from, m.to), 'utf8');
      r = runTests();
    } finally {
      restoreAll();
    }

    if (r.ok) {
      console.log(`  ✗ 存活：${m.name} —— 測試沒抓到`);
      survivors.push(m.name);
    } else {
      killed++;
      const line = (r.out.match(/結果：\d+ 通過 \/ (\d+) 失敗/) || [])[1] || '?';
      console.log(`  ✓ 擊殺：${m.name}（${line} 條測試轉紅）`);
    }
  }
} finally {
  restoreAll();
}
const after = runTests();
if (!after.ok) {
  console.log('\n⚠ 還原後測試不是綠的，請檢查 --- 這是嚴重問題');
  process.exit(1);
}

const total = MUTATIONS.length;
console.log(`\n=== 結果：${killed} / ${total} 個變異被殺 ===`);
if (survivors.length) {
  console.log('存活（測試覆蓋不足）：');
  for (const s of survivors) console.log('  · ' + s);
  process.exit(1);
}
console.log('還原後原始碼仍全綠。\n');
