#!/usr/bin/env node
/**
 * 區塊數量驗收腳本 —— 「不得刪減現有分析模型」的自動化防線。
 *
 * 為什麼需要這支腳本：
 *   重構最容易犯的錯不是「改壞程式碼」，而是「安靜地少了一個卡片」。
 *   畫面照樣跑、主控台沒有錯誤、測試照樣過，只是某張卡不見了。
 *   等使用者發現時，通常已經過了幾版，也沒有人記得原本長什麼樣。
 *
 *   所以把「現在的區塊數」變成一組可重跑的數字。重構後跑一次，
 *   少於基準線就 exit 1，CI 或 pre-commit 都能掛。
 *
 * 用法：
 *   node scripts/verify-blocks.js                    # 檢查 public/index.html
 *   node scripts/verify-blocks.js path/to/file.html  # 檢查指定檔案
 *   node scripts/verify-blocks.js --json             # 輸出 JSON（給 CI 用）
 *
 * 基準線來源：docs/ui-redesign-five-modules.md 附錄 A.0
 *   最後校準：2026-12-03，H2=43 / H3=20 / 合計=63
 */

'use strict';

var fs = require('fs');
var path = require('path');

/* 基準線。改這個數字必須同時改文件，兩者不一致就等於沒有基準。 */
var BASELINE = {
  h2: 43,
  h3: 20,
  total: 63,
};

/* 各視圖的基準，用來定位「是哪一頁少了東西」。
   只驗總數的話，某頁少一張、另一頁多一張也會過關——那不是我們要的。

   ── 2026-12 P3：viewScreen 吸收 viewVcp ──────────────────────
   規格 §5.2 把「跳空突破池」從獨立頁降級為篩選頁的第二個標籤，
   所以 viewVcp 這個容器不再存在，它的 5 個 H2 全部平移進 viewScreen。
   基準不能只是「把 viewVcp 那行刪掉」——那等於放行 5 張 VCP 卡被刪，
   而「一個都不能刪」正是這支腳本存在的理由。
   所以合併後的 viewScreen 基準提到 8 / 3（原 3 + VCP 5），
   VCP 那 5 張卡從此由 viewScreen 這一行看守。
 */
var VIEW_BASELINE = {
  viewChart: { h2: 18, h3: 12 },
  viewScreen: { h2: 8, h3: 3 },   // 篩選結果 + 篩選條件（3）+ VCP 候選（5）
  viewTracker: { h2: 3, h3: 0 },
  viewWatch: { h2: 1, h3: 0 },
  viewMacro: { h2: 7, h3: 0 },
  viewRrg: { h2: 6, h3: 5 },
};

function readTarget() {
  var arg = process.argv[2];
  if (arg && arg.charAt(0) !== '-') return path.resolve(arg);
  var guess = path.resolve(__dirname, '..', 'public', 'index.html');
  if (fs.existsSync(guess)) return guess;
  console.error('找不到 index.html。請把路徑當第一個參數傳進來。');
  process.exit(2);
}

/**
 * 把 HTML 切成「每個視圖一段」。
 *
 * 只認 <div id="viewXxx">，因為這是本站唯一的視圖容器慣例。
 * 用 regex 而非 DOM parser 是刻意的：這支腳本零依賴，
 * 要在任何一台機器上 `node scripts/verify-blocks.js` 就能跑，
 * 不該為了數標題而先 npm install。
 */
function splitViews(html) {
  var re = /<div id="(view[A-Za-z]+)"/g;
  var hits = [];
  var m;
  while ((m = re.exec(html)) !== null) {
    hits.push({ name: m[1], start: m.index });
  }
  var out = [];
  for (var i = 0; i < hits.length; i++) {
    var end = i + 1 < hits.length ? hits[i + 1].start : html.length;
    out.push({
      name: hits[i].name,
      body: html.slice(hits[i].start, end),
    });
  }
  return out;
}

/**
 * 數某一段裡的 h2 / h3。
 *
 * 排除條件：內容只有「—」或全空白的標題。這些是佔位元素
 * （載入中 / 無資料時的骨架），不是真的區塊，算進去會讓基準虛胖。
 */
function countHeadings(body) {
  function count(tag) {
    var re = new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)</' + tag + '>', 'gi');
    var n = 0;
    var m;
    while ((m = re.exec(body)) !== null) {
      var text = m[1]
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (text === '' || text === '—' || text === '-') continue;
      n++;
    }
    return n;
  }
  return { h2: count('h2'), h3: count('h3') };
}

function main() {
  var target = readTarget();
  var html = fs.readFileSync(target, 'utf8');
  var views = splitViews(html);

  var rows = [];
  var sum = { h2: 0, h3: 0 };

  views.forEach(function (v) {
    var c = countHeadings(v.body);
    sum.h2 += c.h2;
    sum.h3 += c.h3;
    var base = VIEW_BASELINE[v.name] || null;
    rows.push({
      view: v.name,
      h2: c.h2,
      h3: c.h3,
      base: base,
      ok: base ? c.h2 >= base.h2 && c.h3 >= base.h3 : null,
      delta: base ? { h2: c.h2 - base.h2, h3: c.h3 - base.h3 } : null,
    });
  });

  var total = sum.h2 + sum.h3;
  var pass =
    sum.h2 >= BASELINE.h2 &&
    sum.h3 >= BASELINE.h3 &&
    total >= BASELINE.total;

  if (process.argv.indexOf('--json') >= 0) {
    console.log(
      JSON.stringify(
        {
          file: target,
          baseline: BASELINE,
          actual: { h2: sum.h2, h3: sum.h3, total: total },
          pass: pass,
          views: rows,
        },
        null,
        2
      )
    );
    process.exit(pass ? 0 : 1);
  }

  console.log('');
  console.log('區塊驗收 · ' + path.relative(process.cwd(), target));
  console.log('');

  var pad = function (s, n) {
    s = String(s);
    while (s.length < n) s = ' ' + s;
    return s;
  };

  console.log('  視圖           H2       H3     基準        判定');
  console.log('  ' + '-'.repeat(58));

  rows.forEach(function (r) {
    var verdict;
    if (r.ok === null) {
      verdict = '（無基準）';
    } else if (r.ok) {
      verdict = r.delta.h2 === 0 && r.delta.h3 === 0 ? 'OK' : 'OK（多 ' +
        [r.delta.h2 ? r.delta.h2 + ' H2' : '', r.delta.h3 ? r.delta.h3 + ' H3' : '']
          .filter(Boolean).join(' / ') + '）';
    } else {
      verdict = 'FAIL（少 ' +
        [r.delta.h2 < 0 ? -r.delta.h2 + ' H2' : '', r.delta.h3 < 0 ? -r.delta.h3 + ' H3' : '']
          .filter(Boolean).join(' / ') + '）';
    }
    var baseTxt = r.base ? r.base.h2 + ' / ' + r.base.h3 : '—';
    console.log(
      '  ' + (r.view + '             ').slice(0, 13) +
      pad(r.h2, 4) + '    ' + pad(r.h3, 4) + '   ' +
      (baseTxt + '        ').slice(0, 10) + ' ' + verdict
    );
  });

  console.log('  ' + '-'.repeat(58));
  console.log(
    '  合計' + ' '.repeat(9) + pad(sum.h2, 4) + '    ' + pad(sum.h3, 4) +
    '   ' + (BASELINE.h2 + ' / ' + BASELINE.h3 + '      ').slice(0, 10) +
    ' ' + (total >= BASELINE.total ? 'OK' : 'FAIL')
  );
  console.log('');
  console.log(
    '  總區塊 ' + total + ' (基準 ' + BASELINE.total + ')' +
    (pass ? '　通過' : '　不足，可能刪到了既有功能')
  );
  console.log('');

  process.exit(pass ? 0 : 1);
}

main();
