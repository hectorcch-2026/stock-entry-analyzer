#!/usr/bin/env node
'use strict';

/**
 * 變異測試：證明 tests/research-ui-unit.cjs 的 F 段真的抓得到錯。
 * ==============================================================
 *
 * 執行：node tests/research-entry-mutation.cjs
 *
 * ── 為什麼需要這一支 ──────────────────────────────────────────
 * F 段的斷言幾乎都是「某個字串存在於某個檔案」。這種測試有一個
 * 典型的失效方式：斷言寫得太寬，於是**任何**實作都能通過。
 * 例如 F6 只看「有沒有 data-act="research"」的話，把按鈕改成
 * <a href="#/research"> 也一樣全綠——而那個做法會產生一條不存在的
 * 路由，右鍵新分頁會開出空白頁。
 *
 * 唯一能證明斷言不是空轉的方法：把每一條斷言所依賴的行為逐一改壞，
 * 確認測試真的會紅。全部都被抓到才代表這些斷言有約束力。
 *
 * ── 每個變異都立刻還原 ────────────────────────────────────────
 * 任何一個變異若中途拋錯而沒還原，就會把壞掉的程式碼留在工作區。
 * 這裡用 try/finally 保證還原，並在全部跑完後再驗一次原始碼全綠。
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
const UNIT = 'tests/research-ui-unit.cjs';

/*
 * ── 進行中標記（跨行程的還原保證）───────────────────────────
 *
 * 與 sector-flow-mutation.cjs 同一套約定，理由也一模一樣：
 *
 * 這裡的 `finally { restore() }` 在行程被 SIGTERM／SIGKILL 砍斷時
 * 完全沒有機會執行，工作區就會留著改壞的檔案。更糟的是：
 * 下一輪變異會把那個壞檔讀成「原始檔」，還原時忠實地寫回壞版本，
 * 錯誤於是被固化——而變異測試本身還會顯示全綠。
 *
 * 這一支改的是 public/app.js、public/tracker.js 這些**前端主檔**，
 * 一旦被固化成壞版本，症狀會是「按鈕在某些情況點不動」這種
 * 極難回報、也極難聯想到突變測試的問題。
 *
 * 所以：動手前寫標記，正常收尾才刪。標記還在就代表上一輪沒收乾淨，
 * 直接拒絕執行，不要在不可信的基准上做變異。
 */
const MARK = path.join(__dirname, '.mutation-inflight');
if (fs.existsSync(MARK)) {
  /*
   * 這個分支真的被觸發過：2026-12-01 跑 test:offline 時，整包被
   * SIGTERM 砍斷，sector-flow-mutation 停在 lib/gate.js 的
   * `else if (rvol > 5)` → `else if (false)`，標記留在原地。
   *
   * 當時的提示只寫「請先確認 git diff」，但「確認」之後要做什麼
   * 才是關鍵，而且很容易做錯：**不能**把現在檔案裡的內容當成
   * 原始檔再寫回去——它已經是壞的，寫回去只會把錯誤固化。
   * 唯一安全的做法是從 git 取回那個檔案的已提交版本。
   *
   * 所以這裡把具體指令寫出來，並列出本工具會改到的檔案。
   * 提示的目的是讓人六十秒內修好，不是讓人再去讀原始碼。
   */
  console.log('✗ 發現殘留的進行中標記 tests/.mutation-inflight');
  console.log('  ' + fs.readFileSync(MARK, 'utf8').trim());
  console.log('');
  console.log('  上一輪變異測試沒有正常結束（多半是被 SIGTERM／逾時砍斷），');
  console.log('  原始碼可能停在「被改壞」的狀態。**不要**直接重跑：');
  console.log('  下一輪會把壞檔讀成原始檔，還原時寫回壞版本，錯誤被固化。');
  console.log('');
  console.log('  修法（先看改了什麼，再從 git 取回）：');
  console.log('    git diff public/ lib/');
  console.log('    git checkout -- public/app.js public/tracker.js public/index.html public/styles.css public/sw.js');
  console.log('    rm -f tests/.mutation-inflight');
  console.log('');
  console.log('  注意：只還原你確定是變異造成的檔案。若同時有自己的改動，');
  console.log('  先 git stash 或先 commit，再還原，否則會一起被丟掉。');
  process.exit(1);
}
fs.writeFileSync(MARK, `research-entry-mutation started ${new Date().toISOString()}\n`, 'utf8');
const clearMark = () => { try { fs.unlinkSync(MARK); } catch (e) { /* 已不存在 */ } };
process.on('exit', clearMark);
process.on('SIGINT', () => { clearMark(); process.exit(130); });
process.on('SIGTERM', () => { clearMark(); process.exit(143); });

const MUTATIONS = [
  {
    name: 'M1 詳情頁按鈕改成 <a href>（會產生假路由）',
    file: 'public/index.html',
    from: '<button type="button" id="detailResearch" class="db-research" hidden>',
    to: '<a href="#/research" id="detailResearch" class="db-research" hidden>',
    expect: 'F2',
  },
  {
    name: 'M2 詳情頁按鈕移除預設 hidden（無標的時可按）',
    file: 'public/app.js',
    /* 從程式面改：讓同步函式永遠顯示按鈕。
       改 HTML 的 hidden 屬性也可以，但那只測到「起始狀態」；
       改程式才能測到「狀態由判斷決定」這件更重要的事。 */
    from: 'btn.hidden = !currentDetailSymbol();',
    to: 'btn.hidden = false;',
    expect: 'F10b',
  },
  {
    name: 'M3 詳情頁移除 SA.research 存在性防護（靜默失敗）',
    file: 'public/app.js',
    re: /(var sym = currentDetailSymbol\(\);\s*if \(!sym\) return;)[\s\S]{0,300}?SA\.research\.open\(sym\);/,
    to: '$1\n        SA.research.open(sym);',
    expect: 'F3',
  },
  {
    name: 'M4 當前標的改回「state.data 優先」（換檔會研究到上一檔）',
    file: 'public/app.js',
    re: /(function currentDetailSymbol\(\)\s*\{[\s\S]{0,400}?)(var m = \/\^#\\\/\(\?:detail\|stock\)\\\/\(\[\^\/\?\]\+\)\/\.exec\(location\.hash \|\| ''\);)/,
    to: '$1if (state.data && state.data.meta && state.data.meta.symbol) '
      + 'return String(state.data.meta.symbol).toUpperCase();\n    $2',
    expect: 'F4',
  },
  {
    name: 'M5 當前標的退回 state.data 時不檢查 detail-mode',
    file: 'public/app.js',
    from: "    if (document.body.classList.contains('detail-mode')\n        && state.data && state.data.meta && state.data.meta.symbol) {",
    to: '    if (state.data && state.data.meta && state.data.meta.symbol) {',
    expect: 'F4',
  },
  {
    name: 'M6 推介列研究按鈕改成 <a href>',
    file: 'public/tracker.js',
    from: '+ \'<button type="button" class="tr-op tr-op-research" data-act="research" data-symbol="\'',
    to: '+ \'<a class="tr-op tr-op-research" href="#/research" data-act="research" data-symbol="\'',
    expect: 'F6',
  },
  {
    name: 'M7 推介頁研究按鈕不帶 data-symbol',
    file: 'public/tracker.js',
    /* 用 regex 而不是精確字串：字串拼接的縮排與引號很容易在
       日後格式化時變動，精確字串會變成「找不到目標」而靜默跳過。 */
    re: /(class="tr-op tr-op-research"[^']*data-symbol=")'\s*\n\s*\+ esc\(r\.symbol\) \+ '(")/,
    to: '$1$2',
    expect: 'F5',
  },
  {
    name: 'M8 推介頁移除 stopPropagation（會被列點擊吃掉）',
    file: 'public/tracker.js',
    re: /(closest\('\[data-act="research"\]'\)[\s\S]{0,400}?)e\.stopPropagation\(\);/,
    to: '$1',
    expect: 'F8',
  },
  {
    name: 'M9 推介頁移除 SA.research 未載入時的提示（靜默失敗）',
    file: 'public/tracker.js',
    re: /(if \(!window\.SA[\s\S]{0,200}?\) \{\s*)window\.alert\('[^']*'\);/,
    to: '$1',
    expect: 'F7',
  },
  {
    name: 'M10 研究分支漏掉 return（會繼續 fall through 到 watch）',
    file: 'public/tracker.js',
    /* 把研究分支結尾的 SA.research.open(sym) 之後那個 return 拿掉。
       少了它，事件會繼續往下走進 watch 分支，於是點「研究」
       同時把股票加進觀察清單——使用者不會知道為什麼清單多了一檔。 */
    /* 用 \r?\n 而不是 \n：本專案的檔案是 CRLF，只寫 \n 的 regex
       在這裡一行都不會匹配——變異會靜默變成「找不到目標」，
       看起來像通過，實際上根本沒驗到。 */
    re: /(SA\.research\.open\(sym\);)\r?\n\s*return;\r?\n(\s*\})/,
    to: '$1\r\n$2',
    expect: 'F7',
  },
  {
    name: 'M11 「個股分析」被改成 <button>（失去真路由語意）',
    file: 'public/tracker.js',
    from: '<a class="tr-op tr-op-detail" href="#/detail/\' + encodeURIComponent(r.symbol) + \'">個股分析</a>',
    to: '<button type="button" class="tr-op tr-op-detail">個股分析</button>',
    expect: 'F6',
  },
  {
    name: 'M12 移除 .tr-op-research 樣式（與其他操作鈕無區別）',
    file: 'public/styles.css',
    from: '.tr-op-research {\n  border-style: dashed;\n}',
    to: '',
    expect: 'F9',
  },
  {
    name: 'M13 .db-research 字級降到 11px',
    file: 'public/styles.css',
    from: '  font-size: 12.5px; font-weight: 600; font-family: inherit;',
    to: '  font-size: 11px; font-weight: 600; font-family: inherit;',
    expect: 'F9',
  },
  {
    name: 'M14 返回查詢頁時不隱藏研究按鈕',
    file: 'public/app.js',
    from: "        if ($('detailResearch')) $('detailResearch').hidden = true;",
    to: '',
    expect: 'F10',
  },
  {
    name: 'M15 Service Worker 版本沒升（舊殼會蓋掉新按鈕）',
    file: 'public/sw.js',
    /*
     * 用 regex 從「目前版本」動態往前退一版，而不是寫死字串。
     *
     * 原本這裡是 from: "const VERSION = 'v1.0.27';" —— 每次正常升版
     * （v1.0.28、v1.0.29…）這一條就會變成「找不到變異目標」而靜默跳過。
     * 那是最糟的失效方式：變異測試仍然印出「原始碼復原後全綠」，
     * 但這條斷言其實已經很久沒被驗證過了。
     *
     * 改成「把 patch 號減 1」之後，無論版本升到哪裡，變異都成立，
     * 而 F11（版本 >= v1.0.27）必然會紅。
     */
    re: /const VERSION = 'v(\d+)\.(\d+)\.(\d+)';/,
    to: "const VERSION = 'v$1.$2.0';",
    expect: 'F11',
  },
];

function runUnit() {
  try {
    const out = execFileSync(process.execPath, [UNIT], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe' });
    return { code: 0, out };
  } catch (e) {
    return { code: e.status || 1, out: String(e.stdout || '') + String(e.stderr || '') };
  }
}

let killed = 0;
const survived = [];

console.log('研究接入點 — 變異測試\n');

for (const m of MUTATIONS) {
  const p = path.join(ROOT, m.file);
  const orig = fs.readFileSync(p, 'utf8');

  const canApply = m.re ? m.re.test(orig) : orig.indexOf(m.from) > -1;
  if (!canApply) {
    console.log(`  ?  ${m.name}`);
    console.log(`       找不到變異目標（實作已變動，這條斷言需要重新確認）`);
    survived.push(m.name + '（找不到目標）');
    continue;
  }

  const mutated = m.re ? orig.replace(m.re, m.to) : orig.replace(m.from, m.to);
  if (mutated === orig) {
    console.log(`  ?  ${m.name}\n       變異沒有實際改變內容`);
    survived.push(m.name + '（無變化）');
    continue;
  }

  try {
    writeFileSafe(p, mutated, 'utf8');
    const r = runUnit();
    const caught = r.code !== 0 && r.out.indexOf('✗ ' + m.expect) > -1;
    if (caught) {
      killed++;
      console.log(`  ✓ ${m.name}  → 被 ${m.expect} 抓到`);
    } else {
      survived.push(m.name);
      console.log(`  ✗ ${m.name}  → 存活（期望 ${m.expect} 失敗，exit=${r.code}）`);
      const reds = r.out.split('\n').filter((l) => l.indexOf('✗') > -1).slice(0, 3);
      reds.forEach((l) => console.log('       ' + l.trim()));
    }
  } finally {
    /* 無論如何都要還原：一個沒還原的變異會把壞程式碼留在工作區 */
    writeFileSafe(p, orig, 'utf8');
  }
}

/* 全部跑完後確認原始碼仍是全綠 */
const final = runUnit();
const restored = final.code === 0;

console.log('\n' + '='.repeat(56));
console.log(`  變異：${killed}/${MUTATIONS.length} 被殺`);
console.log(`  原始碼復原後：${restored ? '全綠 ✓' : '仍有失敗 ✗'}`);
console.log('='.repeat(56));

if (survived.length) {
  console.log('\n存活／未驗證的變異：');
  survived.forEach((s) => console.log('  · ' + s));
}
if (!restored) {
  console.log('\n警告：還原後的原始碼測試未全綠，請檢查工作區是否被改壞。');
  console.log(final.out.split('\n').filter((l) => l.indexOf('✗') > -1).join('\n'));
}

process.exit(survived.length || !restored ? 1 : 0);
