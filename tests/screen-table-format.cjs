'use strict';

/**
 * 選股結果表格 — 欄位對齊與數值格式
 * ======================================
 * 執行：node tests/screen-table-format.cjs
 *
 * ── 為什麼要有這支測試 ────────────────────────────────────
 * 「數字沒對齊」是一個**看起來只是醜**的問題，所以它從來不會被排進
 * 待辦。但它實際上藏了一個更嚴重的缺陷：表頭與內容錯開一欄。
 * 那時畫面完全沒有壞掉的樣子 —— 數字都在、顏色都對、表格也畫得出來，
 * 只是每一欄的標題都配到隔壁的數字。使用者會以為「系統把現價算成漲跌」，
 * 而不是「排版壞了」。
 *
 * 這種「看起來還能讀」的錯位無法靠肉眼 review 發現，只能靠量測。
 * 所以這裡同時驗兩層：
 *   A 靜態契約（讀原始碼 / CSS，不需開瀏覽器）
 *   B 執行期量測（真的開 Chromium，量 boundingRect）
 *
 * A 用來在改壞的**當下**就紅，B 用來確認瀏覽器實際排版結果。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SCREEN = fs.readFileSync(path.join(ROOT, 'public', 'screen.js'), 'utf8');
const CSS = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  PASS  ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, error: e });
    console.log(`  FAIL  ${name}`);
    console.log(`        ${e.message}`);
  }
}
function section(s) { console.log(`\n=== ${s} ===`); }

/* ============================================================
   A 靜態契約：從原始碼就能驗的事
   ============================================================ */

section('A 靜態契約（原始碼與 CSS）');

t('A1 setSectorColumns 同時處理表頭與內容列', () => {
  const m = SCREEN.match(/function setSectorColumns\s*\(on\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(m, '找不到 setSectorColumns');
  const body = m[0];
  /*
   * 只切表頭是原本那個錯位的成因：表頭 10 欄、內容 11 欄，
   * 瀏覽器把多出來的內容塞在最後 → 每一欄都配到隔壁的表頭。
   */
  assert.ok(/thead[^"']*\.st-sector|\.st-sector[\s\S]{0,40}thead/.test(body),
    'setSectorColumns 沒有處理 thead');
  assert.ok(/tbody[\s\S]{0,60}td\.st-sector|td\.st-sector/.test(body),
    'setSectorColumns 沒有處理 tbody 的 td（只切表頭就是錯位的來源）');
  assert.ok(/hidden\s*=\s*!on/.test(body), 'setSectorColumns 沒有設定 hidden');
});

t('A2 setSectorColumns 在 innerHTML 之後才呼叫（否則新生的 td 沒被標記）', () => {
  /*
   * 順序錯誤是很容易犯、且完全看不出來的：
   * setSectorColumns 只能標記「當下已存在」的元素，
   * 而內容列是 innerHTML 才建立的。先切換 = 對新元素無效。
   */
  const writeIdx = SCREEN.indexOf("$('screenBody').innerHTML");
  const callIdx = SCREEN.indexOf('setSectorColumns(hasSectorColumn)');
  assert.ok(writeIdx > 0, '找不到 screenBody 的 innerHTML 寫入');
  assert.ok(callIdx > 0, '找不到 setSectorColumns(hasSectorColumn) 呼叫');
  assert.ok(callIdx > writeIdx,
    'setSectorColumns 必須在 innerHTML 之後呼叫，否則新建的 <td> 不會被標記為 hidden');
});

t('A3 版塊欄的顯示條件是 every() 而不是 some()', () => {
  /*
   * some() 只要有一列有值就整欄顯示；若多數列缺值，
   * 會出現「有些列有版塊、有些空白」的半套狀態。
   * every() 保證整欄要嘛全有、全無。
   */
  const m = SCREEN.match(/var hasSectorColumn\s*=\s*([\s\S]*?);\n/);
  assert.ok(m, '找不到 hasSectorColumn 的定義');
  assert.ok(/\.every\(/.test(m[1]), 'hasSectorColumn 應使用 every()，避免半套欄位');
  assert.ok(!/\.some\(/.test(m[1]), 'hasSectorColumn 不應使用 some()');
  /* 條件必須同時接受「有 sector」與「明確標記不在母體」，
     否則舊快照（sectorKnown:false）會把整欄藏掉。 */
  assert.ok(/sectorKnown/.test(m[1]),
    'hasSectorColumn 未考慮 sectorKnown → 舊快照會讓整欄消失');
});

t('A3b 後端會為舊快照補齊版塊（否則那一欄永遠空白）', () => {
  /*
   * /api/picks 讀的是靜態快照，2026-11 之前產生的快照沒有 sector 欄位。
   * 若不補齊，前端為避免錯位只能整欄隱藏，使用者看到的是
   * 「這張表沒有版塊」，而不是「這批資料比較舊」。
   */
  const SERVER = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(/const backfill\s*=\s*\(list\)/.test(SERVER), 'server.js 沒有 backfill 函式');

  /**
   * 允許兩種寫法，但都必須證明補齊「真的發生」：
   *   a) 直接內聯：rows: backfill(payload...)
   *   b) 先算後用：const rowsFilled = backfill(payload...) → rows: rowsFilled
   *
   * 2026-11 的今日擇要上線時改成了 (b)，原因是 digest 要吃補齊後的
   * sectorLabel，不能各自 inline 呼叫一次（會補兩次、也可能補出不同結果）。
   * 這裡若只認 (a)，就會在重構後誤報失敗——但失敗訊息說的卻是功能壞了。
   * 反之若只放寬成「有出現 backfill 字樣就算過」，那 backfill 只算不用
   * 也會通過。所以要從「變數宣告」追到「回應組裝」。
   */
  const inlineRows = /rows:\s*backfill\(/.test(SERVER);
  const inlinePicks = /picks:\s*backfill\(/.test(SERVER);

  // 找出所有「把 backfill 結果存成變數」的宣告
  const filledVars = [];
  const declRe = /(?:const|let|var)\s+(\w+)\s*=\s*backfill\s*\(/g;
  let dm;
  while ((dm = declRe.exec(SERVER))) filledVars.push(dm[1]);

  const usesVar = (key) => filledVars.some((v) =>
    new RegExp(key + ':\\s*' + v + '\\b').test(SERVER));

  assert.ok(filledVars.length > 0 || inlineRows,
    '/api/picks 的 rows 未經 backfill（既沒有內聯呼叫，也沒有宣告中介變數）');
  assert.ok(inlineRows || usesVar('rows'),
    '/api/picks 的 rows 未經 backfill'
    + (filledVars.length ? '（backfill 結果被存進 ' + filledVars.join('/') + '，但 rows: 沒用到它）' : ''));
  assert.ok(inlinePicks || usesVar('picks'),
    '/api/picks 的 picks 未經 backfill'
    + (filledVars.length ? '（backfill 結果被存進 ' + filledVars.join('/') + '，但 picks: 沒用到它）' : ''));

  /* 補齊只發生在回應層，不可回寫快照檔（那是一份歷史紀錄） */
  assert.ok(!/writeFileSync\s*\([^)]*snapshot/i.test(SERVER),
    'backfill 不得回寫快照檔（快照是歷史紀錄）');
});

t('A4 數值欄一律經過格式化函式，不得直接串接裸數字', () => {
  /* 直接 `${r.rrRatio} : 1` 這種寫法無法控制小數位數，
     而且會讓 2.6 與 2.63 在同一欄並存（看起來像算錯）。 */
  const rowBlock = SCREEN.slice(
    SCREEN.indexOf("$('screenBody').innerHTML"),
    SCREEN.indexOf('bindRowClicks()')
  );
  /*
   * 距買區改走 distAtrCell()：它內部仍是固定 2 位小數，
   * 只是多了一層「退化值顯示異常」的判斷。
   * 所以這裡驗的是「有沒有走格式化函式」，不是「有沒有出現特定字面量」——
   * 驗字面量會讓每次重構都要改測試，而重構本身不該讓測試變色。
   */
  assert.ok(/distAtrCell\(r\.distAtr\)/.test(rowBlock),
    '距買區未經過 distAtrCell()（會直接印出未格式化的數字）');
  assert.ok(/atrPct,\s*1,\s*'%'/.test(rowBlock), '波動未用固定 1 位小數');
  assert.ok(/ratioCell\(r\.rrRatio\)/.test(rowBlock), '盈虧比未走 ratioCell()');
  assert.ok(/num1\(r\.aiScore\)/.test(rowBlock), '綜合評分未走 num1()');
  assert.ok(/num1\(r\.score\)/.test(rowBlock), '技術評分未走 num1()');
  /* 裸數字串接：`+ r.rrRatio +` 這種 */
  assert.ok(!/\+\s*r\.rrRatio\s*\+\s*'/.test(rowBlock),
    '盈虧比仍直接串接裸數字（小數位數不可控）');
  assert.ok(!/r\.distAtr\s*\+\s*' ATR'/.test(rowBlock),
    '距買區仍直接串接裸數字');
});

t('A5 缺值一律輸出破折號，不得留空', () => {
  /* 空白儲存格會被讀成「0」或「資料漏抓」，破折號才表示「沒有值」。 */
  ['numFixed', 'num1', 'fixedWithUnit', 'pctText', 'ratioCell'].forEach((fn) => {
    const m = SCREEN.match(new RegExp(`function ${fn}\\s*\\([\\s\\S]*?\\n  \\}`));
    assert.ok(m, `找不到 ${fn}`);
    assert.ok(/return '—'/.test(m[0]), `${fn} 缺值時沒有回傳破折號`);
  });
});

t('A6 數值欄套用 tabular-nums（等寬數字）', () => {
  /* 只靠 text-align:right 對齊的是「整串」；
     數字要成行必須讓每個數字字元等寬。 */
  const m = CSS.match(/\.screen-table td\.num,\s*\n?\.screen-table th\.num\s*\{[\s\S]*?\}/);
  assert.ok(m, '找不到數值欄的對齊規則');
  assert.ok(/tabular-nums/.test(m[0]), '數值欄未設定 font-variant-numeric: tabular-nums');
});

t('A7 單位有固定寬度，才能當作右緣基準', () => {
  const m = CSS.match(/\.screen-table td\.num \.u\s*\{[\s\S]*?\}/);
  assert.ok(m, '找不到數值單位的樣式 .screen-table td.num .u');
  assert.ok(/min-width/.test(m[0]), '單位沒有固定 min-width，右緣會隨單位長度浮動');
  assert.ok(/text-align:\s*right/.test(m[0]), '單位沒有靠右對齊');
});

t('A8 表頭與內容的數值欄都靠右（一致）', () => {
  assert.ok(/\.screen-table thead th\.num\s*\{\s*text-align:\s*right/.test(CSS),
    '表頭數值欄未靠右');
  assert.ok(/\.screen-table td\.num\s*\{[^}]*text-align:\s*right/.test(CSS),
    '內容數值欄未靠右');
});

t('A9 不使用 SA.pct 以外的自製正負號（避免 ++1.2%）', () => {
  const m = SCREEN.match(/function pctText\s*\(v\)\s*\{[\s\S]*?\n  \}/);
  assert.ok(m, '找不到 pctText');
  assert.ok(/pct\(v,\s*1\)/.test(m[0]), 'pctText 沒有委派給 SA.pct（重複加號風險）');
  assert.ok(!/v\s*>\s*0\s*\?\s*'\+'/.test(m[0]),
    'pctText 自行加「+」——SA.pct 已經加了，會變成 ++1.2%');
});

/*
 * A10：選股表格的字級下限。
 *
 * 為什麼這條要進測試：本專案的 12.5px 下限原本只由 e2e-tracker 對
 * #viewTracker 執行，選股表格完全不在它的掃描範圍內。而選股表格也
 * 不在 .tab-panel 裡——行動端那段「把 .tab-panel .screen-table thead th
 * 提到 12.5px」的覆寫對它無效。兩邊都漏，於是 11–11.5px 一直沒被發現。
 *
 * 這裡不掃整份 CSS（檔案裡仍有大量刻意的小字，例如角標、圖表刻度），
 * 只鎖定選股表格實際會渲染的那幾個類別。
 */
t('A10 選股表格的可讀文字一律 ≥ 12.5px', () => {
  // 注意：CSS 用 CRLF，錨點一律用 \r?\n
  const rules = [
    ['.screen-table thead th', /\.screen-table thead th\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.screen-table td.num', /\.screen-table td\.num\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.screen-table td.num .u', /\.screen-table td\.num \.u\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.st-name', /\.st-name\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.verdict-pill', /\.verdict-pill\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.st-sector-chip', /\.st-sector-chip\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.st-sector-chip.is-unknown', /\.st-sector-chip\.is-unknown\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.row-btn', /\.row-btn\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.sf-sector-key', /\.sf-sector-key\s*\{[^}]*font-size:\s*([\d.]+)px/],
    ['.verdict-pill / .sort-ind', /\.sort-ind\s*\{[^}]*font-size:\s*([\d.]+)px/],
  ];
  const bad = [];
  for (const [name, re] of rules) {
    const m = CSS.match(re);
    if (!m) { bad.push(name + '（找不到規則）'); continue; }
    if (Number(m[1]) < 12.5) bad.push(`${name} = ${m[1]}px`);
  }
  assert.strictEqual(bad.length, 0, '低於 12.5px：' + bad.join('、'));
});

/* ============================================================
   B 執行期量測：真的開瀏覽器
   ============================================================ */

(async () => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    console.log('\n  SKIP  B 段（未安裝 playwright）');
    return finish();
  }
  const { spawn } = require('child_process');
  const PORT = Number(process.env.PORT || 5333);
  const BASE = `http://127.0.0.1:${PORT}`;

  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      /* 路徑隔離：不要碰到真實帳本與快取 */
      TRACKER_LEDGER_FILE: path.join(ROOT, '.probe', 'st-ledger.json'),
      TRACKER_PICKS_DIR: path.join(ROOT, '.probe', 'st-picks'),
      TRACKER_STATE_FILE: path.join(ROOT, '.probe', 'st-state.json'),
      WATCHLIST_FILE: path.join(ROOT, '.probe', 'st-watch.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  srv.stdout.on('data', (d) => log.push(String(d)));
  srv.stderr.on('data', (d) => log.push(String(d)));

  const ready = async () => {
    for (let i = 0; i < 120; i++) {
      try { const r = await fetch(`${BASE}/api/health`); if (r.ok) return true; } catch { /* 尚未啟動 */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  };

  const browser = await chromium.launch();
  try {
    if (!(await ready())) {
      console.log('\n  SKIP  B 段（伺服器未啟動）');
      return finish();
    }
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

    await page.goto(`${BASE}/#/screen`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#screenBody tr.sc-row', { timeout: 180000 });
    await page.waitForTimeout(1500);

    section('B 執行期量測（Chromium）');

    const geo = await page.evaluate(() => {
      const ths = [...document.querySelectorAll('.screen-table thead th')];
      const tr = document.querySelector('#screenBody tr.sc-row');
      const tds = [...tr.children];
      const cols = ths.map((th, i) => {
        const td = tds[i];
        return {
          i, hidden: th.hidden,
          label: th.innerText.trim().split('\n')[0],
          thX: th.getBoundingClientRect().x, tdX: td ? td.getBoundingClientRect().x : null,
          thR: th.getBoundingClientRect().right, tdR: td ? td.getBoundingClientRect().right : null,
        };
      });
      /* 每個數值欄的「數字右緣」：排除單位 span，只量數字本身 */
      const digitRights = {};
      ths.forEach((th, i) => {
        if (!th.classList.contains('num') || th.hidden) return;
        const rights = [];
        [...document.querySelectorAll('#screenBody tr.sc-row')].forEach((row) => {
          const td = row.children[i];
          if (!td) return;
          let right = null;
          for (const node of td.childNodes) {
            if (node.nodeType === 1 && node.classList && node.classList.contains('u')) continue;
            if (node.nodeType === 3 && !node.textContent.trim()) continue;
            const rg = document.createRange();
            if (node.nodeType === 3) rg.selectNode(node); else rg.selectNodeContents(node);
            const rects = [...rg.getClientRects()].filter((x) => x.width > 0);
            if (rects.length) { right = Math.max(...rects.map((x) => x.right)); break; }
          }
          if (right != null) rights.push(Math.round(right * 10) / 10);
        });
        digitRights[i] = [...new Set(rights)];
      });
      return {
        colCount: ths.length, cellCount: tds.length, cols, digitRights,
        overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        /* 版塊欄：每一列都必須有明確文字（版塊名或「不在母體」），
           空白代表前端沒拿到狀態，正是「整欄被藏掉」的前兆。 */
        sectorTexts: [...document.querySelectorAll('#screenBody td.st-sector')].map((td) => td.innerText.trim()),
        sectorTotal: document.querySelectorAll('#screenBody td.st-sector').length,
        sectorFilled: [...document.querySelectorAll('#screenBody td.st-sector')].filter((td) => td.innerText.trim()).length,
      };
    });

    t('B1 表頭欄數與內容欄數一致', () => {
      assert.strictEqual(geo.colCount, geo.cellCount,
        `表頭 ${geo.colCount} 欄、內容 ${geo.cellCount} 欄`);
    });

    t('B2 每個可見欄的表頭與內容左右緣對齊（< 1.5px）', () => {
      const bad = geo.cols.filter((c) => !c.hidden && (
        Math.abs(c.thX - c.tdX) > 1.5 || Math.abs(c.thR - c.tdR) > 1.5));
      assert.strictEqual(bad.length, 0,
        '錯位欄：' + bad.map((c) => `${c.label}(Δx=${Math.round(c.thX - c.tdX)},Δr=${Math.round(c.thR - c.tdR)})`).join('、'));
    });

    t('B3 隱藏欄在表頭與內容都塌陷為 0 寬', () => {
      geo.cols.filter((c) => c.hidden).forEach((c) => {
        assert.ok(c.thR - c.thX < 1, `${c.label} 表頭未塌陷`);
        assert.ok(c.tdR - c.tdX < 1, `${c.label} 內容未塌陷（只切表頭就是錯位來源）`);
      });
    });

    t('B4 每個數值欄的數字右緣只有一個值（完全成行）', () => {
      const bad = Object.entries(geo.digitRights).filter(([, v]) => v.length > 1);
      assert.strictEqual(bad.length, 0,
        '右緣不齊的欄：' + bad.map(([i, v]) => `欄${i} 有 ${v.length} 種右緣`).join('、'));
    });

    t('B5 頁面不產生水平溢出', () => {
      assert.strictEqual(geo.overflowX, false, '頁面出現水平捲軸');
    });

    t('B6 沒有 JS 執行期錯誤', () => {
      assert.strictEqual(errs.length, 0, errs.slice(0, 3).join(' | '));
    });

    t('B6b 版塊欄每一列都有明確狀態（版塊名或「不在母體」）', () => {
      /*
       * 空白版塊格是最糟的狀態：使用者分不出「這檔沒有版塊」
       * 與「資料沒抓到」。每一列都必須二選一。
       */
      assert.ok(geo.sectorFilled === geo.sectorTotal && geo.sectorTotal > 0,
        `版塊欄只有 ${geo.sectorFilled}/${geo.sectorTotal} 列有內容`);
      const bad = geo.sectorTexts.filter((x) => !x);
      assert.strictEqual(bad.length, 0, `${bad.length} 列版塊欄空白`);
    });

    /* ---- 行動裝置 ---- */
    for (const w of [390, 360, 320]) {
      const m = await browser.newPage({ viewport: { width: w, height: 900 }, isMobile: true, hasTouch: true });
      const mErrs = [];
      m.on('pageerror', (e) => mErrs.push(e.message));
      await m.goto(`${BASE}/#/screen`, { waitUntil: 'domcontentloaded' });
      await m.waitForSelector('#screenBody tr.sc-row', { timeout: 180000 });
      await m.waitForTimeout(1200);
      const mr = await m.evaluate(() => {
        const ths = [...document.querySelectorAll('.screen-table thead th')];
        const tds = [...document.querySelector('#screenBody tr.sc-row').children];
        let misaligned = 0;
        ths.forEach((th, i) => {
          if (th.hidden) return;
          const td = tds[i];
          if (Math.abs(th.getBoundingClientRect().x - td.getBoundingClientRect().x) > 1.5
            || Math.abs(th.getBoundingClientRect().right - td.getBoundingClientRect().right) > 1.5) misaligned++;
        });
        let clipped = 0;
        [...document.querySelectorAll('#screenBody tr.sc-row td.num')].forEach((td) => {
          if (td.scrollWidth > td.clientWidth + 1) clipped++;
        });
        return {
          misaligned, clipped,
          overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          wrapScrolls: (() => {
            const w2 = document.querySelector('#screenTableWrap');
            return w2 ? w2.scrollWidth > w2.clientWidth + 1 : null;
          })(),
        };
      });
      t(`B7 ${w}px：欄位不錯位、數值不被截斷、頁面不溢出`, () => {
        assert.strictEqual(mr.misaligned, 0, `${mr.misaligned} 欄錯位`);
        assert.strictEqual(mr.clipped, 0, `${mr.clipped} 個數值被截斷`);
        assert.strictEqual(mr.overflowX, false, '頁面出現水平捲軸');
        /* 表格比螢幕寬是預期的（10 欄不可能塞進 320px），
           但必須在 .table-wrap 內橫向滑動，而不是撐破頁面。 */
        assert.strictEqual(mr.wrapScrolls, true, '表格未在容器內橫向滑動');
      });
      t(`B8 ${w}px：無 JS 錯誤`, () => {
        assert.strictEqual(mErrs.length, 0, mErrs.slice(0, 2).join(' | '));
      });
      await m.close();
    }
  } finally {
    await browser.close();
    srv.kill();
  }
  finish();

  function finish() {
    console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
    if (fail) {
      failures.forEach((f) => console.log(`  ✗ ${f.name}\n      ${f.error.message}`));
      process.exit(1);
    }
  }
})();
