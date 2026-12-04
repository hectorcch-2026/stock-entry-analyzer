#!/usr/bin/env node
'use strict';

/**
 * 變異測試：證明 tests/pool-rules.cjs 的斷言真的會失敗
 *
 * 為什麼需要這一支：
 *   「恰好 500 檔」這種斷言有一百種意外通過的方式（池子是空的也會通過
 *   某些形式的檢查、排除規則根本沒接上也會通過）。變異測試的做法是
 *   刻意把實作改壞，看測試是否轉紅；若改壞了測試還是綠的，
 *   那條斷言就是裝飾品。
 *
 * 每個變異都會：備份 → 改壞 → 跑測試 → 還原 → 檢查結果。
 * 還原一律在 finally 裡做，避免測試中途崩潰留下壞掉的檔案。
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const sleepSab = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  Atomics.wait(sleepSab, 0, 0, ms);
}

/**
 * Windows 上短時間連續寫檔偶爾會遇到防毒／索引器短暫鎖檔，
 * 噴出 UNKNOWN (errno -4094) / EPERM / EBUSY。加上短退避重試，
 * 避免變異測試因為系統檔案鎖而假失敗或無法還原。
 */
function writeFileSafe(filePath, content, encoding = 'utf8') {
  const buf = Buffer.from(String(content), encoding);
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
      if (!e || !['UNKNOWN', 'EPERM', 'EBUSY', 'EACCES'].includes(e.code)) {
        throw e;
      }
      sleepSync(25 + attempt * 20);
    }
  }
  throw lastErr;
}

const ROOT = path.join(__dirname, '..');
const POOL = path.join(ROOT, 'lib', 'pool.js');
const SCREENER = path.join(ROOT, 'lib', 'screener.js');
const SNAPSHOT = path.join(ROOT, 'lib', 'pool-us-500.json');
const TEST = path.join(ROOT, 'tests', 'pool-rules.cjs');

function runTest() {
  /*
   * 用 spawnSync 而不是 execFileSync：後者成功時只回傳 stdout 的值、
   * 失敗時則丟例外，兩條路徑的回傳形狀不同。這裡需要「不論成功或失敗
   * 都拿得到完整輸出」，才能解析出「N 通過 / M 失敗」。
   */
  const r = spawnSync(process.execPath, [TEST], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 20 * 1024 * 1024,
  });
  const out = String(r.stdout || '') + String(r.stderr || '');
  return { ok: r.status === 0, out };
}

/** 統計測試輸出中的「N 通過 / M 失敗」 */
function counts(out) {
  const m = String(out || '').match(/(\d+)\s*通過\s*\/\s*(\d+)\s*失敗/);
  if (!m) return null;
  return { pass: Number(m[1]), fail: Number(m[2]) };
}

const mutations = [];

/** 檔案層級的變異：整段字串替換 */
function fileMutation(label, file, from, to) {
  mutations.push({
    label,
    apply() {
      const orig = fs.readFileSync(file, 'utf8');
      if (!orig.includes(from)) throw new Error(`找不到替換目標：${from.slice(0, 60)}`);
      writeFileSafe(file, orig.replace(from, to), 'utf8');
      return () => writeFileSafe(file, orig, 'utf8');
    },
  });
}

/* ---- 1. 移除中概股閘門 ---- */
/*
 * ⚠ 這裡的目標字串在 Phase 3 之後改過。
 *
 * 原本 screener 只有一條路徑：
 *     const gate = require('./pool').enforceUniverse(requestedPool);
 *     const pool = gate.kept;
 *
 * 港股母體上線後，這段被拆成 if (isHKRequest) {去重} else {閘門}。
 * 那個舊字串已不存在，所以本變異套用失敗——而「套用失敗」在跑
 * 變異測試時是**靜默計為未捕捉**，看起來像斷言無效，其實是變異
 * 根本沒生效。這種假陰性會讓人以為測試變弱了而去亂改測試。
 *
 * 現在的目標改成 else 分支的那一行：把它換成「直接放行」，
 * 測試的意圖完全不變——中概股/港股不該繞過非美股的閘門。
 */
fileMutation(
  '篩選器不呼叫 enforceUniverse（中概股直接進分析）',
  SCREENER,
  "  } else {\n    gate = require('./pool').enforceUniverse(requestedPool);\n  }",
  "  } else {\n    gate = { kept: requestedPool, removed: [], removedHK: [] };\n  }"
);

/* ---- 2. 中概股黑名單失效 ---- */
fileMutation(
  'CHINA_ADR 黑名單被清空',
  POOL,
  "'BABA', 'BIDU', 'BILI', 'BEKE', 'EDU', 'IQ', 'JD', 'LI', 'NIO', 'NTES',",
  ''
);

/* ---- 3. 港股不擋 ---- */
fileMutation(
  'enforceUniverse 不排除港股',
  POOL,
  'if (isHK(s)) { removedHK.push(s); continue; }',
  '/* 港股不擋（變異） */'
);

/* ---- 4. .HK 正規化被破壞 ---- */
fileMutation(
  'normalizeTicker 把 .HK 也換成連字號',
  POOL,
  "if (/\\.HK$/.test(s)) return s;      // 港股：點是格式的一部分，不可動",
  '/* 港股不保留（變異） */'
);

/* ---- 5. 名稱比對失去詞邊界 ---- */
fileMutation(
  'CHINA_NAME_RE 拿掉詞邊界（會誤傷 Dominion）',
  POOL,
  'const CHINA_NAME_RE = /\\b(china|chinese|prc|beijing|shanghai|shenzhen|hong\\s*kong)\\b/i;',
  'const CHINA_NAME_RE = /(china|chinese|prc|beijing|shanghai|shenzhen|nio|cn)/i;'
);

/* ---- 6. summary 的中概股語意退回「排除」 ----
   2026-11 之後規則反轉：不再回報「排掉幾檔」，改成「納入幾檔」並用
   included:true 明講語意。這條變異把旗標拿掉——前端於是無從得知
   該顯示「已排除 0 檔」還是「含 0 檔」，最可能的結果是沿用舊文案，
   把「母體本來就沒有」講成「我們把它們排掉了」。 */
fileMutation(
  'summary 的 chinaAdr 拿掉 included 旗標（語意退回「排除」）',
  POOL,
  'chinaAdr: {\n      included: true,',
  'chinaAdr: {\n      includedLegacy: true,'
);

/* ---- 7. byMarket 讓 hk 回全池 ---- */
/* ---- 7. 港股池被誤併進美股母體 ----
 *
 * 這個變異在 2026-12 改過。舊版是「byMarket(hk) 誤回全池」，
 * 但那個時候 hk 分支是 `return []`。現在 hk 回的是真的港股池，
 * 所以變異目標必須跟著換成**新的失效模式**：
 * 把港股聯集進 all()，讓篩選多掃 147 檔、美股統計失真。
 *
 * 為什麼不是繼續測「hk 回空」：那個行為已經是正確的相反面，
 * 測它等於在確認「港股池沒有被接上」——與需求背道而馳。
 */
fileMutation(
  '港股池被併進美股母體（all() 混入 .HK）',
  POOL,
  "if (m === 'hk') return loadHKPool().rows.map((r) => r.symbol);\n  return all();",
  "if (m === 'hk') return loadHKPool().rows.map((r) => r.symbol);\n  return all().concat(loadHKPool().rows.map((r) => r.symbol));"
);

/* ---- 8. 快照多一檔（破壞 500） ---- */
mutations.push({
  label: '快照被加入第 501 檔（GOOG，雙類股重複）',
  apply() {
    const orig = fs.readFileSync(SNAPSHOT, 'utf8');
    const obj = JSON.parse(orig);
    obj.symbols.push({ symbol: 'GOOG', name: 'Alphabet Inc. (Class C)', sector: 'Communication Services' });
    writeFileSafe(SNAPSHOT, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    return () => writeFileSafe(SNAPSHOT, orig, 'utf8');
  },
});

/* ---- 9. 快照混入中概股 ---- */
mutations.push({
  label: '快照被混入 BABA（中概股）',
  apply() {
    const orig = fs.readFileSync(SNAPSHOT, 'utf8');
    const obj = JSON.parse(orig);
    obj.symbols.push({ symbol: 'BABA', name: 'Alibaba Group', sector: 'Consumer Discretionary' });
    writeFileSafe(SNAPSHOT, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    return () => writeFileSafe(SNAPSHOT, orig, 'utf8');
  },
});

/* ---- 10. stats 的中概股計數失效 ----
   同一件事在篩選結果層也要有斷言：D11 檢查 stats.chinaAdr.symbols
   確實包含 BABA/NIO。把 count 固定成 0 模擬「標記沒接上」——
   這是最典型的寫壞方式（旗標欄位在，但沒人算它）。 */
fileMutation(
  'stats.chinaAdr.count 被固定成 0（標記沒接上）',
  SCREENER,
  'count: rows.filter((r) => r.chinaAdr).length,',
  'count: 0,'
);

/* ---- 11. 預設 market 改回 all ---- */
fileMutation(
  'DEFAULTS.market 改回 all',
  SCREENER,
  "market: 'us',         // us（母體僅美股；all 等同 us，hk 回空）",
  "market: 'all',"
);

/* ---- 12. 篩選參數被偷改 ---- */
fileMutation(
  'minScore 預設值被改動（55 → 60）',
  SCREENER,
  'minScore: 55,',
  'minScore: 60,'
);

/* ---- 13. 兩份中概股名單漂移 ---- */
fileMutation(
  'build-pool.js 的名單少一檔（與執行期漂移）',
  path.join(ROOT, 'scripts', 'build-pool.js'),
  "'BABA', 'BIDU', 'BILI', 'BEKE', 'EDU', 'IQ', 'JD', 'LI', 'NIO', 'NTES',",
  "'BIDU', 'BILI', 'BEKE', 'EDU', 'IQ', 'JD', 'LI', 'NIO', 'NTES',"
);

console.log('\n=== 變異測試：標的池規則 ===\n');

/*
 * ── 進行中標記（跨行程的還原保證）───────────────────────────
 *
 * `finally { restore() }` 擋得住拋錯，擋不住**行程被殺**。
 * 實際發生過：整包測試跑在 600 秒上限下被 SIGTERM 砍掉，
 * 當時某個檔案正處於「改壞」狀態，而下一輪把壞檔當成原始檔
 * 還原回去，於是把錯誤固化進工作區。
 *
 * 所以動手前先寫一個標記，正常收尾才刪。若下次啟動時標記還在，
 * 就代表上一輪沒有正常結束，原始碼不可信 —— 直接拒絕執行，
 * 而不是在不可信的基準上做變異（那會產生一整批假結果）。
 */
const fsM = require('fs');
const pathM = require('path');
const MARK = pathM.join(__dirname, '.mutation-inflight');
if (fsM.existsSync(MARK)) {
  console.log('✗ 發現殘留的進行中標記 tests/.mutation-inflight');
  console.log('  上一輪變異測試沒有正常結束，原始碼可能停在改壞的狀態。');
  console.log('  請先確認：git diff lib/ public/');
  process.exit(1);
}
fsM.writeFileSync(MARK, `pool-rules-mutation started ${new Date().toISOString()}\n`, 'utf8');
const clearMark = () => { try { fsM.unlinkSync(MARK); } catch {} };
process.on('exit', clearMark);
process.on('SIGINT', () => { clearMark(); process.exit(130); });
process.on('SIGTERM', () => { clearMark(); process.exit(143); });

const baseline = runTest();
const baseCounts = counts(baseline.out);
if (!baseline.ok) {
  console.log('✗ 基準測試未通過，無法進行變異測試');
  console.log(baseline.out.split('\n').slice(-15).join('\n'));
  process.exit(1);
}
console.log(`基準：${baseCounts.pass} 通過 / ${baseCounts.fail} 失敗\n`);

let caught = 0;
const missed = [];

for (const m of mutations) {
  let restore = null;
  try {
    restore = m.apply();
    const res = runTest();
    if (res.ok) {
      missed.push(m.label);
      console.log(`  ✗ 未捕捉：${m.label}`);
    } else {
      caught++;
      const c = counts(res.out);
      const detail = c ? `（${c.pass} 通過 / ${c.fail} 失敗）` : '';
      console.log(`  ✓ 已捕捉：${m.label} ${detail}`);
    }
  } catch (e) {
    missed.push(`${m.label}（套用變異時出錯：${e.message}）`);
    console.log(`  ! 套用失敗：${m.label} — ${e.message}`);
  } finally {
    if (restore) restore();
  }
}

// 還原後必須回到全綠
const after = runTest();
const afterCounts = counts(after.out);
console.log(`\n還原後：${afterCounts ? afterCounts.pass : '?'} 通過 / ${afterCounts ? afterCounts.fail : '?'} 失敗`);
if (!after.ok) {
  console.log('✗ 還原後測試未通過 —— 變異未完全還原，請檢查工作區');
  process.exit(1);
}

console.log(`\n=== 變異測試結果：捕捉 ${caught} / ${mutations.length} ===\n`);
if (missed.length) {
  console.log('未被捕捉的變異（代表對應斷言無效）：');
  missed.forEach((x) => console.log('  - ' + x));
  process.exit(1);
}
