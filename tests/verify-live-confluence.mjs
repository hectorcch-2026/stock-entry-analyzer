#!/usr/bin/env node
/**
 * 四大股指共振 × K 線引擎 — 線上驗證
 *
 * ── 為什麼需要這一支 ────────────────────────────────────────
 *
 * 單元測試（tests/index-confluence.cjs）證明的是「純函式算得對」，
 * 它完全不碰網路、不碰 DOM。而這個功能有兩個環節是單元測試
 * 結構上驗不到的：
 *
 *   ① /api/index-confluence 這條路徑——快取、備援換算、回應裁剪
 *      都在這裡發生。若少 export 一個欄位，單元測試仍全綠。
 *
 *   ② 前端五格卡片是否真的畫出來了。digest.js 的渲染函式可以被
 *      單元測試呼叫，但「它有沒有被接到 render() 裡」、
 *      「CSS 有沒有生效」、「五格有沒有擠成一格」——
 *      只有真的開瀏覽器看得到。
 *
 * 這支腳本用 Playwright 開真實頁面，兩件事都驗。
 *
 * ── 用法 ──────────────────────────────────────────────────
 *   BASE=https://stock-entry-analyzer.onrender.com node tests/verify-live-confluence.mjs
 *   BASE=http://127.0.0.1:5177 node tests/verify-live-confluence.mjs   # 本機驗證
 *
 * ── 為什麼斷言分「硬」「軟」兩級 ────────────────────────────
 *
 * 硬斷言（FAIL）：功能契約。錯了就是功能壞了，必須修。
 * 軟斷言（WARN）：受外部資料影響的量測（例如「今天有幾檔共振」
 *   會隨市場變動）。這類數字硬編碼會讓測試每天紅一次，
 *   久了就沒人看——那比沒有測試更糟。
 *
 *   軟斷言仍然會印出實測值，讓「數字不對勁」仍然看得見，
 *   只是不會讓整支測試失敗。
 */

import { chromium } from 'playwright';

const BASE = (process.env.BASE || 'https://stock-entry-analyzer.onrender.com').replace(/\/$/, '');

let pass = 0;
let fail = 0;
let warn = 0;
const failures = [];
const warnings = [];

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail++;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function soft(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    warn++;
    warnings.push({ name, detail });
    console.log(`  ⚠ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

console.log(`\n四大股指共振驗證：${BASE}\n`);

/* ============================================================
   一、API 契約（不開瀏覽器，先確認資料層）
   ============================================================ */

console.log('[1] /api/index-confluence 契約');

let snap = null;
try {
  const res = await fetch(`${BASE}/api/index-confluence`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (verify-live-confluence)' },
  });
  ok('端點回應 200', res.status === 200, `status=${res.status}`);
  snap = await res.json();
} catch (e) {
  ok('端點可連線', false, e.message);
}

if (snap) {
  ok('回傳 ok 布林', typeof snap.ok === 'boolean', `ok=${snap.ok}`);

  /*
   * 五大資產都要有鍵，即使其中幾檔取數失敗。
   *
   * 為什麼這條是硬斷言：前端五格是**固定**渲染 VIX/ES/NQ/YM/SOX，
   * 若某個鍵消失，那一格會顯示「—」而不是「無資料」，
   * 使用者分不出「今天沒訊號」與「我們漏了它」。
   */
  const keys = ['VIX', 'ES', 'NQ', 'YM', 'SOX'];
  const missingKeys = keys.filter((k) => !snap.assets || !(k in snap.assets));
  ok('assets 含全部五檔', missingKeys.length === 0,
    missingKeys.length ? `缺 ${missingKeys.join(',')}` : keys.join('/'));

  const missingScores = keys.filter((k) => !snap.scores || !(k in snap.scores));
  ok('scores 含全部五檔', missingScores.length === 0,
    missingScores.length ? `缺 ${missingScores.join(',')}` : keys.join('/'));

  if (snap.scores) {
    for (const k of keys) {
      const s = snap.scores[k];
      if (!s) continue;
      /*
       * 每檔的分數上限必須是「自己的」。
       * VIX 沒有 vixCooling 項，上限 8；四大股指上限 11。
       * 若全部都是 11，表示 VIX 被當成股指評分——那會讓 VIX
       * 永遠拿不到滿分，看起來像「恐慌指標很弱」。
       */
      const expectMax = k === 'VIX' ? 8 : 11;
      if (s.maxScore !== expectMax) {
        ok(`${k} maxScore 應為 ${expectMax}`, false, `實得 ${s.maxScore}`);
      }
      /* 分數不該超過上限，也不該是負數 */
      if (!(s.score >= 0 && s.score <= s.maxScore)) {
        ok(`${k} 分數在 [0, maxScore] 內`, false, `score=${s.score} max=${s.maxScore}`);
      }
    }
    pass++;
    console.log('  ✓ 各檔 maxScore 與分數範圍正確（VIX=8、其餘=11）');
  }

  /* thresholds 是前端顯示門檻的來源，少了它前端就得寫死 4 與 1.5 */
  ok('回傳 thresholds', snap.thresholds
    && typeof snap.thresholds.filterWeakScore === 'number'
    && typeof snap.thresholds.gapApproachPct === 'number',
    snap.thresholds ? `weakScore=${snap.thresholds.filterWeakScore} gapPct=${snap.thresholds.gapApproachPct}` : '缺');

  /* labels 讓前端不必自己維護中文名對照表 */
  ok('回傳 labels（五檔中文名）', snap.labels && keys.every((k) => snap.labels[k] && snap.labels[k].labelZh),
    snap.labels ? keys.map((k) => snap.labels[k] && snap.labels[k].labelZh).filter(Boolean).join('/') : '缺');

  /* 平均分只算有效的四大股指 */
  if (snap.ok) {
    ok('avgConfluenceScore 為 0–11 的數字',
      typeof snap.avgConfluenceScore === 'number'
      && snap.avgConfluenceScore >= 0 && snap.avgConfluenceScore <= 11,
      `avg=${snap.avgConfluenceScore} scoredCount=${snap.scoredCount}`);
    ok('scoredCount 與 avg 一致（不是 0 卻有平均）',
      snap.avgConfluenceScore === null || snap.scoredCount > 0,
      `scoredCount=${snap.scoredCount}`);
  }

  /* 缺口預警清單結構 */
  ok('gapAlerts 是陣列', Array.isArray(snap.gapAlerts),
    Array.isArray(snap.gapAlerts) ? `${snap.gapAlerts.length} 筆` : typeof snap.gapAlerts);
  if (Array.isArray(snap.gapAlerts) && snap.gapAlerts.length) {
    const g = snap.gapAlerts[0];
    ok('缺口項目帶 bottom/top/distancePct',
      g && g.bottom != null && g.top != null && g.distancePct != null,
      g ? `${g.key} ${g.bottom}–${g.top} (${g.distancePct}%)` : '');
    ok('缺口依距離遞增排序',
      snap.gapAlerts.every((x, i, a) => i === 0 || a[i - 1].distancePct <= x.distancePct),
      snap.gapAlerts.map((x) => x.distancePct).join(','));
  }

  /* 逐檔摘要（軟斷言：市場每天不同） */
  if (snap.ok && snap.scores) {
    for (const k of keys) {
      const s = snap.scores[k];
      const a = snap.assets[k];
      if (!s) continue;
      console.log(`      ${k.padEnd(4)} ${String(s.score).padStart(2)}/${s.maxScore}`
        + `  ${s.grade.padEnd(6)} flags=${JSON.stringify(s.flags)}`
        + `  used=${a && a.usedSymbol} bars=${a && a.bars}`);
    }
    soft('至少三檔股指取數成功', snap.scoredCount >= 3, `scoredCount=${snap.scoredCount}`);
  }
}

/* ============================================================
   二、快取行為
   ============================================================ */

console.log('\n[2] 快取');

try {
  const t0 = Date.now();
  const r1 = await fetch(`${BASE}/api/index-confluence`);
  const j1 = await r1.json();
  const ms1 = Date.now() - t0;
  ok('第二次請求命中快取', j1.cached === true,
    `cached=${j1.cached} cacheAgeMs=${j1.cacheAgeMs} 回應 ${ms1}ms`);
  ok('cacheAgeMs 是非負數', typeof j1.cacheAgeMs === 'number' && j1.cacheAgeMs >= 0,
    `cacheAgeMs=${j1.cacheAgeMs}`);
} catch (e) {
  ok('快取查詢不拋錯', false, e.message);
}

/* ============================================================
   三、前端五格卡片
   ============================================================ */

console.log('\n[3] 前端五格卡片');

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

const jsErrors = [];
page.on('pageerror', (e) => jsErrors.push(e.message));
page.on('console', (m) => {
  if (m.type() === 'error') jsErrors.push(m.text());
});

try {
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });

  /*
   * 等 .cf-wrap 出現。
   *
   * 為什麼要等這麼久（45 秒）：Render 免費實例冷啟動要 20–30 秒，
   * 而共振資料是「先畫快取、後補網路」。第一次開頁（無快取）
   * 必須等 /api/index-confluence 回來。
   * 若這裡用短逾時，測試會在冷啟動時偶發失敗——那種間歇性紅燈
   * 比沒有測試更難處理。
   */
  let appeared = false;
  try {
    await page.waitForSelector('.cf-wrap', { timeout: 45000 });
    appeared = true;
  } catch (_) { appeared = false; }

  ok('.cf-wrap 出現在今日擇要裡', appeared);

  if (appeared) {
    const info = await page.evaluate(() => {
      const wrap = document.querySelector('.cf-wrap');
      const cards = Array.from(document.querySelectorAll('.cf-card'));
      const digest = document.getElementById('daily-digest');
      return {
        cardCount: cards.length,
        names: cards.map((c) => {
          const el = c.querySelector('.cf-card-name');
          return el ? el.textContent.trim() : '';
        }),
        scores: cards.map((c) => {
          const n = c.querySelector('.cf-score-num');
          const m = c.querySelector('.cf-score-max');
          const num = n ? n.textContent.trim() : '?';
          /*
           * .cf-score-max 的 textContent 本身**已含前導斜線**（HTML 寫的是 '/11'）。
           * 這裡不要再補一個 '/'，否則日誌會印成「0//8」——
           * 頁面是對的，只有測試輸出多一個斜線，但看日誌的人會以為版面壞了。
           */
          let max = m ? m.textContent.trim() : '?';
          if (max.charAt(0) === '/') max = max.slice(1);
          return num + '/' + max;
        }),
        prices: cards.map((c) => {
          const p = c.querySelector('.cf-price');
          return p ? p.textContent.trim() : '';
        }),
        /* 幾何：五格是否真的並排（同一列） */
        tops: cards.map((c) => Math.round(c.getBoundingClientRect().top)),
        widths: cards.map((c) => Math.round(c.getBoundingClientRect().width)),
        heights: cards.map((c) => Math.round(c.getBoundingClientRect().height)),
        wrapVisible: wrap ? wrap.getBoundingClientRect().height > 0 : false,
        /* 置頂：卡片必須在 digest 的第一個子節點 */
        isFirstChild: digest && digest.firstElementChild === wrap,
        digestH: digest ? Math.round(digest.getBoundingClientRect().height) : 0,
        title: (() => {
          const t = wrap && wrap.querySelector('.cf-title');
          return t ? t.textContent.trim() : '';
        })(),
        avg: (() => {
          const a = wrap && wrap.querySelector('.cf-avg');
          return a ? a.textContent.trim() : '';
        })(),
      };
    });

    ok('五格卡片都存在', info.cardCount === 5, `實得 ${info.cardCount} 格`);
    ok('卡片有可見高度', info.wrapVisible, `wrap 高度 > 0`);

    /*
     * 五格必須在第一個子節點。
     *
     * 這是規格要求的「置頂」——但這裡只驗結構位置，不驗像素位置。
     * 因為 #daily-digest 本身在頁面上有固定的位置（在 #result 之上），
     * 而它離視窗頂端多遠取決於 header 高度，那不是這次改動能控制的。
     * 結構置頂是我們能保證且真正有意義的部分。
     */
    ok('五格卡片位於今日擇要最頂端', info.isFirstChild === true,
      `firstElementChild=${info.isFirstChild ? 'cf-wrap' : '其他'}`);

    ok('標題為「四大股指共振」', info.title === '四大股指共振', `實得「${info.title}」`);
    ok('顯示平均分', /\/11/.test(info.avg), `實得「${info.avg}」`);

    /* 五檔名稱都要有對應的中文標籤 */
    const expectNames = ['VIX', 'ES', 'NQ', 'YM', 'SOX'];
    const gotNames = info.names.join(' ');
    const missingNames = expectNames.filter((k) => gotNames.indexOf(k) < 0);
    ok('五格名稱涵蓋 VIX/ES/NQ/YM/SOX', missingNames.length === 0,
      missingNames.length ? `缺 ${missingNames.join(',')}｜實得 ${gotNames}` : gotNames);

    /* 每格都要有分數（可能是 x/? 表示該檔無資料，但不能是空字串） */
    const emptyScores = info.scores.filter((s) => !s || s === '/');
    ok('每格都有分數標記', emptyScores.length === 0, info.scores.join(' '));

    /* 現價不能全是「—」（全空代表資料根本沒進來） */
    const withPrice = info.prices.filter((p) => p && p !== '—').length;
    soft('至少三格有現價', withPrice >= 3, `${withPrice}/5`);

    /*
     * 幾何：1280px 寬下五格應在同一列。
     *
     * 若 CSS 的 grid-template-columns 沒生效，五格會堆成一列一個，
     * top 就會遞增。這是最容易「看起來像壞了但其實是 CSS 沒載到」
     * 的失效模式。
     */
    const uniqueTops = [...new Set(info.tops)];
    ok('1280px 下五格並排（同一列）', uniqueTops.length === 1,
      `tops=${info.tops.join(',')}`);
    soft('每格寬度足夠（>= 150px）', info.widths.every((w) => w >= 150),
      `widths=${info.widths.join(',')}`);
    soft('每格高度不塌陷（>= 60px）', info.heights.every((h) => h >= 60),
      `heights=${info.heights.join(',')}`);
  }

  /* ---- 窄螢幕：不溢出 ---- */
  console.log('\n[4] 窄螢幕（360 / 320px）');
  for (const w of [360, 320]) {
    await page.setViewportSize({ width: w, height: 800 });
    await page.waitForTimeout(400);
    const m = await page.evaluate(() => {
      const docW = document.documentElement.scrollWidth;
      const vw = window.innerWidth;
      const wrap = document.querySelector('.cf-wrap');
      const cards = Array.from(document.querySelectorAll('.cf-card'));
      return {
        docW, vw,
        wrapW: wrap ? Math.round(wrap.getBoundingClientRect().width) : 0,
        overflowCards: cards.filter((c) => c.getBoundingClientRect().right > vw + 1).length,
        cardCount: cards.length,
      };
    });
    ok(`${w}px 不水平溢出`, m.docW <= m.vw + 1,
      `docW=${m.docW} vw=${m.vw}`);
    ok(`${w}px 卡片不超出視窗`, m.overflowCards === 0,
      `超出的卡片數=${m.overflowCards}（共 ${m.cardCount} 格）`);
    soft(`${w}px 卡片仍全部渲染`, m.cardCount === 5, `${m.cardCount} 格`);
  }

  /* ---- 無 JS 錯誤 ---- */
  /*
   * 過濾掉與本次無關的雜訊：
   *   · 502/504：Render 冷啟動或 Telegram 等外部 API 被限流
   *   · Failed to load resource：同上
   * 這些在既有測試裡也是同樣處理（見 e2e-flow 的既有行為）。
   */
  const realErrors = jsErrors.filter((e) =>
    !/502|504|Failed to load resource|net::ERR_/i.test(e));
  ok('無 JS 錯誤', realErrors.length === 0,
    realErrors.length ? realErrors.slice(0, 3).join(' | ') : '');

} catch (e) {
  ok('前端驗證可執行', false, e.message);
} finally {
  await browser.close();
}

/* ============================================================
   結果
   ============================================================ */

console.log(`\n${'─'.repeat(58)}`);
console.log(`四大股指共振驗證：${pass} 通過 / ${fail} 失敗 / ${warn} 警告`);
if (warn) {
  console.log('\n警告（不影響通過，但值得看一眼）：');
  warnings.forEach((w) => console.log(`  ⚠ ${w.name}${w.detail ? ' — ' + w.detail : ''}`));
}
if (fail) {
  console.log('\n失敗：');
  failures.forEach((f) => console.log(`  ✗ ${f.name}${f.detail ? ' — ' + f.detail : ''}`));
  process.exit(1);
}
console.log('全部通過。\n');
