'use strict';

/**
 * E2E：資料新鮮度晶片與面板（規格 §3.3 / §3.4 / §7.2）
 * =====================================================
 * 執行：node tests/e2e-freshness.cjs
 *       或 BASE_URL=http://127.0.0.1:5301 node tests/e2e-freshness.cjs
 *
 * ── 這個測試在防什麼 ──────────────────────────────────────────
 *
 * 這個功能的失敗模式幾乎全部是「畫面看起來正常」：
 *
 *   ① **首屏先閃綠燈。** 資料還沒到就先畫綠，等於在「還不知道」的
 *      時候說「沒問題」。這種錯只出現在前 200–800ms，肉眼看不到、
 *      截圖也常抓到已經變色的版本。只有「延遲 API 後立刻讀 data-level」
 *      才抓得到。
 *
 *   ② **1180 把導覽擠成兩行。** 晶片多了一段文字，導覽 7 項就在臨界點。
 *      擠成兩行不會報錯，只會讓 topbar 變高、pulseBar 的 sticky 偏移
 *      算錯（--header-h 由 JS 量測，量到的是變高後的值，看起來反而正確）。
 *
 *   ③ **手機抽屜貼錯位置。** 面板若留在 .topbar 內，`bottom:0` 指的是
 *      topbar 的底部而不是視窗底部——抽屜會變成頁首下方一條 20px 的
 *      細縫。桌面預覽完全正常，只有 390 看得到。
 *
 *   ④ **面板 opaue 但按不到。** z-index 低於 .rail-left(60) 或 #pulseBar
 *      時，面板會被壓在下面：看得見、點不到。所以除了「可見」還要驗
 *      「點下去真的關得掉」。
 *
 * ── 為什麼量幾何而不是看 class ───────────────────────────────
 * 「.freshness-panel 存在」不代表「它貼在晶片右下角」。位置、寬度、
 * 是否溢出視口，全部要讀 getBoundingClientRect。
 *
 * 截圖寫到系統暫存目錄，不落在 repo（倉庫衛生閘門禁止 tests/out-*.png 殘留）。
 */

const { chromium } = require('playwright');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5301';
const ROOT = path.join(__dirname, '..');
const SHOT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'freshness-e2e-'));

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log(`  ✗ ${name}${detail ? '\n      ' + detail : ''}`);
  }
}

function section(t) { console.log('\n' + t); }

/* ================================================================
   1. 靜態契約（不需要瀏覽器，先跑——它壞了後面都不用談）
   ================================================================ */
function staticChecks() {
  section('1. 靜態契約');

  const sw = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
  /*
   * 這條原本寫死 /const VERSION = 'v1.0.67'/，意思是「資料新鮮度
   * 晶片這一版必須升版」。問題是它把「當下的版本號」當成不變式寫進
   * 測試：之後每一次發版（v1.0.68、v1.0.69…）都會讓這條變紅，
   * 而變紅的原因不是功能壞了，只是版本前進了——最後的結果一定是
   * 有人直接把數字改成最新版，守門於是不再守任何東西。
   *
   * 它真正要守的是「不准停在比 freshness 更舊的版本」，所以改成
   * 版本號下限比較。升版紀律由閘門 5（每次前端改動必須升版）與
   * sw.js 的版本記錄段落負責，不該由一支 E2E 釘死數字。
   */
  const swVer = (sw.match(/const VERSION = '(v\d+\.\d+\.\d+)'/) || [])[1];
  const verNum = (v) => v.replace(/^v/, '').split('.').map(Number);
  const verCmp = (a, b) => {
    const pa = verNum(a);
    const pb = verNum(b);
    for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
  };
  ok('sw.js VERSION 不低於 v1.0.67（紅線 4：前端改動必升版）',
    !!swVer && verCmp(swVer, 'v1.0.67') >= 0, swVer || '找不到 VERSION');
  ok("SHELL_ASSETS 已收錄 '/freshness.js'（否則離線時晶片永遠停在檢查中）",
    /'\/freshness\.js'/.test(sw));

  const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  ok('index.html 有 #freshnessChip', /id="freshnessChip"/.test(html));
  ok('index.html 有 #freshnessPanel 且為 role="dialog"',
    /id="freshnessPanel"[^>]*role="dialog"|role="dialog"[^>]*id="freshnessPanel"/.test(html));
  ok('index.html 已載入 /freshness.js', /<script src="\/freshness\.js"><\/script>/.test(html));

  /* 硬約束：晶片與面板內不得有 <h2>/<h3>。這裡用「取出這兩段 HTML 再掃」，
     避免整份 index.html 的其他區塊干擾判斷。 */
  /* ⚠ 掃描範圍必須是「元素本身」，不能用固定字元數去切。
     第一次寫這條斷言時用 `chipStart - 400` 取上下文，結果切點落在
     說明註解的中間——而那段註解正好寫著「不得用 <h2>/<h3>」，
     於是斷言永遠紅。一條永遠紅的斷言最後一定會被刪掉，
     等於這個硬約束根本沒被守住。
     現在改成：用標籤邊界取出元素本體，再剝掉註解後掃描。 */
  const stripComments = (x) => x.replace(/<!--[\s\S]*?-->/g, '');
  const chipMatch = html.match(/<button[^>]*id="freshnessChip"[\s\S]*?<\/button>/);
  const panelStart = html.indexOf('<div id="freshnessPanel"');
  const panelEnd = html.indexOf('id="freshnessBackdrop"');
  const chipBlock = chipMatch ? stripComments(chipMatch[0]) : '';
  const panelBlock = stripComments(html.slice(panelStart, panelEnd > panelStart ? panelEnd : panelStart + 3000));
  ok('已成功取出晶片元素本體（否則下面兩條會是假綠）', chipMatch !== null);
  ok('晶片區塊不含 <h2>/<h3>', !/<h[23][\s>]/.test(chipBlock));
  ok('面板區塊不含 <h2>/<h3>', !/<h[23][\s>]/.test(panelBlock));
  ok('面板標題使用 <p class="fp-title">', /<p class="fp-title"/.test(panelBlock));

  /* #statusDot 必須原封不動：它代表連線狀態，晶片代表資料新鮮度。
     兩者共用節點的話，連線斷掉時晶片會跟著變色，語意會混在一起。 */
  ok('#statusDot 仍存在且未被改寫成晶片',
    /<span class="dot" id="statusDot"><\/span>/.test(html));
  ok('晶片有自己的 id，沒有借用 statusDot 的 class="dot"',
    !/id="freshnessChip"[^>]*class="[^"]*\bdot\b/.test(html));

  const fresh = fs.readFileSync(path.join(ROOT, 'public', 'freshness.js'), 'utf8');
  ok('freshness.js 未使用 innerHTML 拼動態資料（紅線 2：防 XSS）',
    !/\.innerHTML\s*=/.test(fresh));
  ok('freshness.js 只呼叫 /api/tracker/status，不含裸 /api/tracker',
    !/['"]\/api\/tracker['"]/.test(fresh));
  /* 只掃程式碼，不掃註解：註解裡為了說明而引用的片段（例如把舊寫法
     用反引號標出來）不是語法，掃進去只會讓這條斷言變成誤報。 */
  const freshCode = fresh
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  ok('freshness.js 為 ES5（無 const/let/=>/模板字串）',
    !/\b(const|let)\s+[A-Za-z_$]/.test(freshCode) && !/=>/.test(freshCode) && !/`/.test(freshCode),
    (freshCode.match(/(=>|`|\b(?:const|let)\s)/) || [])[0] || '');
}

/* ================================================================
   2. 首屏不得先綠（延遲 API，在資料回來前讀狀態）
   ================================================================ */
async function firstPaintCheck(browser) {
  section('2. 首屏不得先綠（規格 §1.3 原則 1）');

  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  /* 把兩支端點都延後 3 秒：模擬冷啟動／慢網。這段時間內晶片必須是「檢查中」。 */
  await page.route('**/api/health', async (route) => {
    await new Promise((r) => setTimeout(r, 3000));
    await route.continue();
  });
  await page.route('**/api/tracker/status', async (route) => {
    await new Promise((r) => setTimeout(r, 3000));
    await route.continue();
  });

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForSelector('#freshnessChip', { state: 'visible', timeout: 15000 });

  const early = await page.evaluate(() => {
    const c = document.getElementById('freshnessChip');
    return {
      level: c ? c.getAttribute('data-level') : null,
      text: (document.getElementById('freshnessText') || {}).textContent || '',
      panelHidden: (document.getElementById('freshnessPanel') || {}).hidden
    };
  });
  ok('資料回來前 data-level 為 unknown（灰）', early.level === 'unknown', `實際 ${early.level}`);
  ok('資料回來前文字為「檢查中」，不得顯示「正常」', /檢查中/.test(early.text), early.text);
  ok('首屏預設面板為關閉', early.panelHidden === true, String(early.panelHidden));

  /* 等資料回來，確認它會自己變色（不是永遠卡在檢查中） */
  await page.waitForFunction(
    () => {
      const c = document.getElementById('freshnessChip');
      return c && c.getAttribute('data-level') !== 'unknown';
    },
    null,
    { timeout: 20000 }
  );
  const settled = await page.evaluate(() => {
    const c = document.getElementById('freshnessChip');
    return { level: c.getAttribute('data-level'), label: c.getAttribute('aria-label') };
  });
  ok('資料回來後進入四種合法狀態之一',
    ['healthy', 'stale', 'degraded'].indexOf(settled.level) >= 0, settled.level);
  ok('aria-label 有實際狀態文字（手機只看得到圓點時的唯讀來源）',
    /^資料新鮮度：/.test(settled.label || '') && settled.label.length > 10, settled.label);

  await ctx.close();
  return settled.level;
}

/* ================================================================
   3. 四視口幾何與互動
   ================================================================ */
async function viewportCase(browser, width, height, tag) {
  section(`3.${tag} 視口 ${width}×${height}`);

  const ctx = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(BASE + '/', { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForFunction(
    () => {
      const c = document.getElementById('freshnessChip');
      return c && c.getAttribute('data-level') !== 'unknown' && !c.hasAttribute('data-loading');
    },
    null,
    { timeout: 25000 }
  ).catch(() => { /* 逾時仍繼續量測，下面的斷言會指出問題 */ });

  const geo = await page.evaluate(() => {
    const de = document.documentElement;
    const chip = document.getElementById('freshnessChip');
    const dot = chip ? chip.querySelector('.freshness-dot') : null;
    const full = document.getElementById('freshnessText');
    const short = document.getElementById('freshnessShort');
    const caret = chip ? chip.querySelector('.freshness-caret') : null;
    const vis = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const r = chip ? chip.getBoundingClientRect() : null;
    const tb = document.querySelector('.topbar');
    return {
      overflowX: de.scrollWidth - de.clientWidth,
      level: chip ? chip.getAttribute('data-level') : null,
      chip: r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), right: Math.round(r.right) } : null,
      chipInViewport: r ? (r.left >= 0 && r.right <= de.clientWidth + 1) : false,
      dotVisible: vis(dot),
      fullVisible: vis(full),
      shortVisible: vis(short),
      caretVisible: vis(caret),
      fullText: full ? full.textContent.trim() : '',
      shortText: short ? short.textContent.trim() : '',
      topbarH: tb ? Math.round(tb.getBoundingClientRect().height) : 0,
      statusDotExists: !!document.getElementById('statusDot'),
      navRows: (() => {
        /* 導覽在哪一列：用 nav 的 top 與 topbar 的 top 比較，
           同一列代表差 < 4px。 */
        const nav = document.querySelector('.main-nav');
        if (!nav || !tb) return 0;
        return Math.round(nav.getBoundingClientRect().top - tb.getBoundingClientRect().top);
      })()
    };
  });

  ok('晶片存在且已取得狀態', geo.level !== null, `level=${geo.level}`);
  ok('晶片在視口內（未溢出左右緣）', geo.chipInViewport, JSON.stringify(geo.chip));
  ok('圓點可見', geo.dotVisible);
  ok('#statusDot 仍在（晶片沒有取代連線狀態）', geo.statusDotExists);

  if (width >= 1181) {
    ok('1440：顯示完整文字「資料 MM-DD · 狀態」',
      geo.fullVisible && /^資料\s?(\d{2}-\d{2}|時間不明)\s?·\s?(正常|延遲|降級)$/.test(geo.fullText),
      geo.fullText);
    ok('1440：不顯示短版日期（避免重複）', !geo.shortVisible);
    ok('1440：顯示展開箭頭 ▾', geo.caretVisible);
  } else if (width > 820) {
    ok('1180：只顯示 MM-DD，不顯示完整句子', geo.shortVisible && !geo.fullVisible, `short=${geo.shortText} full=${geo.fullVisible}`);
    ok('1180：短版為 MM-DD（無日期時為「不明」）', /^(\d{2}-\d{2}|不明)$/.test(geo.shortText), geo.shortText);
    ok('1180：導覽與晶片仍同一列（晶片不得把 nav 擠成兩行）', geo.navRows < 40, `nav top 差 ${geo.navRows}px`);
  } else {
    ok(`${width}：文字全部隱藏，只留圓點`, !geo.fullVisible && !geo.shortVisible && !geo.caretVisible,
      `full=${geo.fullVisible} short=${geo.shortVisible} caret=${geo.caretVisible}`);
    ok(`${width}：晶片觸控區至少 44×44`, geo.chip && geo.chip.h >= 44 && geo.chip.w >= 44, JSON.stringify(geo.chip));
  }

  if (width === 390) {
    ok('390：無水平溢位（scrollWidth <= clientWidth）', geo.overflowX <= 1, `overflowX=${geo.overflowX}`);
  }

  /* ── 互動：點開面板 ── */
  await page.click('#freshnessChip');
  await page.waitForTimeout(250);

  const opened = await page.evaluate(() => {
    const p = document.getElementById('freshnessPanel');
    const de = document.documentElement;
    if (!p || p.hidden) return { hidden: true };
    const r = p.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rows = Array.prototype.map.call(p.querySelectorAll('.fp-row'), (li) => ({
      k: (li.querySelector('.fp-k') || {}).textContent || '',
      v: (li.querySelector('.fp-v') || {}).textContent || '',
      n: (li.querySelector('.fp-n') || {}).textContent || ''
    }));
    const chip = document.getElementById('freshnessChip').getBoundingClientRect();
    return {
      hidden: false,
      rect: { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) },
      vw, vh,
      inViewport: r.left >= -1 && r.right <= vw + 1 && r.top >= -1 && r.bottom <= vh + 1,
      chipRight: Math.round(chip.right),
      chipBottom: Math.round(chip.bottom),
      rows,
      bodyLocked: document.body.classList.contains('freshness-lock'),
      expanded: document.getElementById('freshnessChip').getAttribute('aria-expanded'),
      backdropShown: (() => {
        const b = document.getElementById('freshnessBackdrop');
        return !!(b && !b.hidden);
      })()
    };
  });

  ok('點晶片 → 面板展開', opened.hidden === false);
  ok('aria-expanded 同步為 true', opened.expanded === 'true', String(opened.expanded));
  ok('面板在視口內（不溢出）', opened.inViewport, JSON.stringify(opened.rect));
  ok('面板固定四列：資料截止／排程／推播／服務',
    opened.rows.length === 4 &&
    opened.rows[0].k === '資料截止' && opened.rows[1].k === '排程' &&
    opened.rows[2].k === '推播' && opened.rows[3].k === '服務',
    JSON.stringify(opened.rows.map((x) => x.k)));
  ok('四列的值皆非空（紅線：失敗也要寫「無法取得」，不得留白）',
    opened.rows.every((x) => x.v.trim().length > 0), JSON.stringify(opened.rows.map((x) => x.v)));
  ok('排程列寫「名單日」而非「今日已執行」',
    /^名單日 (\d{2}-\d{2}|—)$/.test(opened.rows[1].v) && !/今日|今天/.test(opened.rows[1].v),
    opened.rows[1].v);

  if (width >= 1181 || width === 1180) {
    if (width > 640) {
      ok(`${width}：面板貼齊晶片右緣（誤差 ≤ 6px）`,
        Math.abs(opened.rect.right - opened.chipRight) <= 6,
        `panelRight=${opened.rect.right} chipRight=${opened.chipRight}`);
      ok(`${width}：面板在晶片下方 8px 內`,
        opened.rect.top - opened.chipBottom >= 4 && opened.rect.top - opened.chipBottom <= 12,
        `gap=${opened.rect.top - opened.chipBottom}`);
    }
  }

  if (width <= 640) {
    ok(`${width}：底部抽屜貼齊視窗底部（bottom ≈ viewport 高）`,
      Math.abs(opened.rect.bottom - opened.vh) <= 2, `panelBottom=${opened.rect.bottom} vh=${opened.vh}`);
    ok(`${width}：抽屜左右各貼 0（寬度 ≈ 視口寬）`,
      opened.rect.left <= 1 && opened.rect.w >= opened.vw - 2, JSON.stringify(opened.rect));
    ok(`${width}：遮罩已顯示`, opened.backdropShown);
    ok(`${width}：面板開啟時鎖背景滾動`, opened.bodyLocked);
  }

  await page.screenshot({ path: path.join(SHOT_DIR, `panel-${width}.png`) });

  /* ── 互動：Esc 關閉 ── */
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  const afterEsc = await page.evaluate(() => {
    const p = document.getElementById('freshnessPanel');
    return { hidden: p.hidden, lock: document.body.classList.contains('freshness-lock'), expanded: document.getElementById('freshnessChip').getAttribute('aria-expanded') };
  });
  ok('Esc → 面板關閉', afterEsc.hidden === true);
  ok('Esc → aria-expanded 回到 false', afterEsc.expanded === 'false');
  ok('Esc → 背景滾動鎖已解除', afterEsc.lock === false);

  /* ── 互動：點面板外關閉 ──
     ⚠ 不能用「畫面中央往下 120px」當「面板外」：390px 的底部抽屜最高
     80vh，那個點其實落在面板裡面，於是「點了沒反應」被誤判成 bug。
     改成先取面板實際矩形，再挑一個確定在它外面的點。 */
  await page.click('#freshnessChip');
  await page.waitForTimeout(150);
  const outside = await page.evaluate(() => {
    const p = document.getElementById('freshnessPanel');
    const b = document.getElementById('freshnessBackdrop');
    const r = p.getBoundingClientRect();
    /* 遮罩鋪滿視窗且 z-index 高於 topbar，點它就等於「點面板外」 */
    if (b && !b.hidden) return { kind: 'backdrop' };
    /* 桌機：卡片右下角定位，取卡片左側的空白處 */
    return { kind: 'point', x: Math.max(4, Math.round(r.left / 2)), y: Math.round(r.top) + 20 };
  });
  if (outside.kind === 'backdrop') {
    await page.mouse.click(6, 6);
  } else {
    await page.mouse.click(outside.x, outside.y);
  }
  await page.waitForTimeout(250);
  const afterOutside = await page.evaluate(() => document.getElementById('freshnessPanel').hidden);
  ok('點面板外 → 面板關閉', afterOutside === true);

  /* ── 互動：重新檢查冷卻 ── */
  await page.click('#freshnessChip');
  await page.waitForTimeout(150);
  await page.click('#fpRecheck');
  await page.waitForTimeout(400);
  const recheck = await page.evaluate(() => {
    const b = document.getElementById('fpRecheck');
    return { disabled: b.disabled, text: (b.textContent || '').trim() };
  });
  ok('按「重新檢查」→ 按鈕進入冷卻（disabled）', recheck.disabled === true);
  ok('冷卻期間顯示剩餘秒數', /重新檢查（\d+s）/.test(recheck.text), recheck.text);

  ok('Console 無 pageerror', errors.length === 0, errors.join(' | '));

  await page.keyboard.press('Escape');
  await ctx.close();
}

/* ================================================================
   主流程
   ================================================================ */
(async () => {
  console.log(`=== 資料新鮮度 E2E（${BASE}）===`);
  console.log(`截圖目錄：${SHOT_DIR}`);

  staticChecks();

  const browser = await chromium.launch();
  let settledLevel = null;
  try {
    settledLevel = await firstPaintCheck(browser);
    await viewportCase(browser, 1440, 900, 'a');
    await viewportCase(browser, 1180, 800, 'b');
    await viewportCase(browser, 820, 1180, 'c');
    await viewportCase(browser, 390, 844, 'd');
  } finally {
    await browser.close();
  }

  /* ── 與真實資料對帳（規格 §3.2 的「今日實況」案例）──
     若伺服器是本地且帳本久未更新，晶片應為 degraded；若資料新鮮但推播
     很久沒發，應為 stale。這裡只驗「狀態與資料一致」，不硬編某個值——
     硬編會讓測試在資料真的變動時變成假紅。 */
  section('4. 狀態與資料的一致性');
  const res = await fetch(BASE + '/api/tracker/status', { signal: AbortSignal.timeout(15000) });
  const body = await res.json();
  const updatedAt = body.ledger && body.ledger.updatedAt;
  const ageH = updatedAt ? (Date.now() - new Date(updatedAt).getTime()) / 3600000 : null;
  if (ageH !== null && ageH > 72) {
    ok('帳本已超過 72h → 晶片應為 degraded（紅）', settledLevel === 'degraded',
      `updatedAt=${updatedAt}（${Math.round(ageH)}h 前）但晶片顯示 ${settledLevel}`);
  } else if (settledLevel === 'healthy') {
    const lastSent = body.notifier && body.notifier.lastSent;
    const sentH = lastSent && lastSent.at ? (Date.now() - new Date(lastSent.at).getTime()) / 3600000 : null;
    ok('顯示 healthy 時，推播心跳必須在 72h 內（否則就是假綠）',
      sentH !== null && sentH <= 72, `lastSent ${sentH === null ? '無' : Math.round(sentH) + 'h 前'}`);
  } else {
    console.log(`  · 目前狀態 ${settledLevel}（資料 ${ageH === null ? '無時間戳' : Math.round(ageH) + 'h'}）—— 無需比對`);
    pass += 0;
  }

  console.log('\n────────────────────────────');
  console.log(`通過 ${pass} / 失敗 ${fail}`);
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
    process.exit(1);
  }
  console.log('EXIT 0');
})().catch((err) => {
  console.error('\n✗ E2E 異常中斷：', err && err.stack ? err.stack : err);
  process.exit(1);
});
