#!/usr/bin/env node
'use strict';

/**
 * 四工具全面套用 — 端到端驗證（真實瀏覽器 + 真實行情）
 * ======================================================
 *
 * 執行：
 *   PORT=5188 node server.js          （另一個終端）
 *   node tests/verify-live-cm-tools.cjs
 *
 * 可用 BASE 環境變數覆寫，例如驗線上：
 *   BASE=https://stock-entry-analyzer.onrender.com node tests/verify-live-cm-tools.cjs
 *
 * ── 這支測試在防什麼 ──────────────────────────────────────
 *
 * 1. **「四工具」模式按鈕存在但按下去沒反應**
 *    最可能的成因：index.html 有按鈕、app.js 有 MODES.tools，
 *    但 drawChart 裡的繪製分支漏了，或 window.CMTools 沒載到。
 *    這三種情況都不會報錯，畫面就是不變。
 *    → 斷言：按下後 overlays 的四個 key 全為 true，且 geom.cm 非 null。
 *
 * 2. **同一個 Fib 在兩張圖上算出不同價位**
 *    這是最難發現的錯：兩張圖各自都「看起來合理」。
 *    → 斷言：/lib/cm-tools.js（前端載入的那份）與
 *      lib/cross-market.js（伺服器算的那份）對同一組 K 線
 *      給出完全相同的 Fib 八階、通道、缺口。
 *    這是「單一來源」這個設計承諾的直接驗證。
 *
 * 3. **互動圖的 Fib 與 PNG 的 Fib 不一致**
 *    → 斷言：/api/confluence/ohlc 的 ES.fibs 與 /api/confluence
 *      的 ES.fibs 逐項相等。
 *
 * 4. **互動圖畫布是空白（但沒有錯誤）**
 *    → 逐像素稽核：畫布上必須同時出現紅、綠（K 線）、
 *      五種均線色、Fib 灰、通道藍、青色 Inside Bar。
 *
 * 5. **切標的後畫面全白**
 *    若 view.start 沒重置，切到根數較少的標的會切片成空陣列。
 *    → 斷言：連點四個標的，每次 geom.n > 0 且畫布非空白。
 */

const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:5188';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail += 1;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function section(t) {
  console.log(`\n=== ${t} ===`);
}

async function getJSON(p) {
  const res = await fetch(BASE + p);
  if (!res.ok) throw new Error(`${p} → HTTP ${res.status}`);
  return res.json();
}

async function getText(p) {
  const res = await fetch(BASE + p);
  if (!res.ok) throw new Error(`${p} → HTTP ${res.status}`);
  return res.text();
}

/* ============================================================
   主流程
   ============================================================ */

(async () => {
  console.log(`目標：${BASE}\n`);

  /* ---------------------------------------------------------
     一、靜態資產與白名單
     --------------------------------------------------------- */
  section('一、靜態資產與 lib 白名單');

  {
    const r = await fetch(BASE + '/lib/cm-tools.js');
    ok('GET /lib/cm-tools.js → 200（四工具核心可供瀏覽器載入）', r.status === 200,
      'status ' + r.status);
    const txt = await r.text();
    ok('cm-tools.js 內容含 fourTools 匯出', txt.indexOf('fourTools') >= 0);
    ok('cm-tools.js 掛上 window.CMTools（瀏覽器可用）',
      txt.indexOf('window.CMTools') >= 0);
    ok('cm-tools.js 同時支援 CommonJS（伺服器可用）',
      txt.indexOf('module.exports') >= 0);
  }

  {
    /*
     * 這條是安全斷言，不是功能斷言。
     * lib/ 底下有 datasource.js / analyzer.js / llm.js —— 裡面有
     * 上游 API 的呼叫方式。白名單若被誤寫成「/lib/ 前綴放行」，
     * 整個 lib/ 就變成可下載的原始碼。這裡把它釘住。
     */
    const r = await fetch(BASE + '/lib/cross-market.js');
    ok('GET /lib/cross-market.js → 404（不得外流，它會打上游行情）',
      r.status === 404, 'status ' + r.status);
    const r2 = await fetch(BASE + '/lib/datasource.js');
    ok('GET /lib/datasource.js → 404', r2.status === 404, 'status ' + r2.status);
  }

  {
    const r = await fetch(BASE + '/confluence-chart.js');
    ok('GET /confluence-chart.js → 200', r.status === 200, 'status ' + r.status);
  }

  {
    const css = await getText('/styles.css');
    ok('styles.css 含 .cmx-wrap', css.indexOf('.cmx-wrap') >= 0);
    ok('styles.css 含 .cmx-tab', css.indexOf('.cmx-tab') >= 0);
    ok('styles.css 含 .cmx-state-error（故障狀態有獨立樣式）',
      css.indexOf('.cmx-state-error') >= 0);
    /*
     * 變數存在性：我在 .cmx-* 初稿用了 --text-1，那個變數不存在
     * （正確是 --text），結果標題會繼承到非預期的顏色。
     * 這種錯 CSS 不會報，只會「看起來有點不對」。
     */
    ok('styles.css 的 .cmx-* 段落不使用不存在的 --text-1',
      css.indexOf('cmx-wrap') >= 0 && !/\.cmx-[^}]*var\(--text-1\)/.test(css));
  }

  {
    const html = await getText('/');
    ok('index.html 載入 /lib/cm-tools.js',
      html.indexOf('/lib/cm-tools.js') >= 0);
    ok('index.html 載入 /confluence-chart.js',
      html.indexOf('/confluence-chart.js') >= 0);
    /* 載入順序：cm-tools 必須在 app.js 之前 */
    const iTools = html.indexOf('/lib/cm-tools.js');
    const iApp = html.indexOf('src="/app.js"');
    ok('cm-tools.js 排在 app.js 之前（app.js 載入時就要用）',
      iTools >= 0 && iApp > iTools, `tools@${iTools} app@${iApp}`);
    /* confluence-chart 必須在 confluence 之後 */
    const iConf = html.indexOf('src="/confluence.js"');
    const iChart = html.indexOf('src="/confluence-chart.js"');
    ok('confluence-chart.js 排在 confluence.js 之後（容器才存在）',
      iConf >= 0 && iChart > iConf, `conf@${iConf} chart@${iChart}`);

    for (const k of ['cmma', 'fib', 'chan', 'gaps']) {
      ok(`index.html 有 data-overlay="${k}" 按鈕`,
        html.indexOf(`data-overlay="${k}"`) >= 0);
    }
    ok('index.html 有「四工具」模式按鈕', html.indexOf('data-mode="tools"') >= 0);
  }

  /* ---------------------------------------------------------
     二、OHLC 端點
     --------------------------------------------------------- */
  section('二、/api/confluence/ohlc 端點');

  let ohlc = null;
  {
    const r = await fetch(BASE + '/api/confluence/ohlc');
    ok('GET /api/confluence/ohlc → 200', r.status === 200, 'status ' + r.status);
    ohlc = await r.json();
    ok('payload.ok 為 true', ohlc.ok === true);
    ok('五檔都在 assets 裡',
      ['VIX', 'ES', 'NQ', 'YM', 'SOX'].every((k) => !!ohlc.assets[k]),
      Object.keys(ohlc.assets).join(','));
  }

  {
    const bad = await fetch(BASE + '/api/confluence/ohlc?symbol=ZZZ');
    ok('未知標的回 400（不當成任意字串查詢的入口）', bad.status === 400,
      'status ' + bad.status);
  }

  {
    let checked = 0;
    for (const k of ['VIX', 'ES', 'NQ', 'YM', 'SOX']) {
      const a = ohlc.assets[k];
      if (!a || !a.ok) continue;
      checked += 1;
      ok(`${k} ohlc 陣列長度 === bars（${a.bars}）`,
        a.ohlc.length === a.bars, `${a.ohlc.length} vs ${a.bars}`);
      /* 每根 5 或 6 欄：[t,o,h,l,c] + 選配 v */
      const r0 = a.ohlc[0];
      ok(`${k} 每根 5–6 欄位`, Array.isArray(r0) && r0.length >= 5 && r0.length <= 6,
        JSON.stringify(r0));
      ok(`${k} OHLC 滿足 h >= max(o,c) 且 l <= min(o,c)`,
        a.ohlc.every((r) => r[2] >= Math.max(r[1], r[4]) - 1e-6
          && r[3] <= Math.min(r[1], r[4]) + 1e-6));
      ok(`${k} 有 8 階 Fib`, Object.keys(a.tools.fibs).length === 8,
        Object.keys(a.tools.fibs).length + ' 階');
      ok(`${k} 五均線序列長度都 === bars`,
        a.tools.ma.ema8.length === a.bars
        && a.tools.ma.sma200.length === a.bars,
        `ema8=${a.tools.ma.ema8.length} sma200=${a.tools.ma.sma200.length}`);
      ok(`${k} 通道三條線長度都 === bars`,
        a.tools.channel.upper.length === a.bars
        && a.tools.channel.mid.length === a.bars,
        `upper=${a.tools.channel.upper.length}`);
    }
    ok('至少四檔取得 OHLC', checked >= 4, checked + ' 檔');
  }

  /* ---------------------------------------------------------
     三、單一來源驗證（本測試最重要的一段）
     --------------------------------------------------------- */
  section('三、單一來源：前端與伺服器算出的四工具必須逐項相同');

  {
    /*
     * 直接 require 兩支模組並餵同一組 K 線。
     *
     * 這比「比對 API 回應」更嚴格：API 回應是 cross-market 算完再
     * 序列化的，若前端那份有 bug，API 看起來仍是對的。
     * 這裡讓兩份程式跑同一組輸入，逐數字比對。
     */
    const cmTools = require(path.join(__dirname, '..', 'lib', 'cm-tools.js'));
    const cm = require(path.join(__dirname, '..', 'lib', 'cross-market.js'));

    /* 造一組有波動、有缺口的 K 線，讓四工具都能算出東西 */
    const bars = [];
    let price = 7000;
    for (let i = 0; i < 260; i += 1) {
      const drift = Math.sin(i / 11) * 60 + Math.sin(i / 37) * 130;
      const c = price + drift;
      const o = c - Math.sin(i / 5) * 12;
      const h = Math.max(o, c) + 8;
      const l = Math.min(o, c) - 8;
      /* 每 40 根插一個向上跳空，確保缺口偵測真的被觸發 */
      const gap = (i % 40 === 0 && i > 0) ? 60 : 0;
      bars.push({
        t: Date.UTC(2026, 0, 1) + i * 86400000,
        o: o + gap, h: h + gap, l: l + gap, c: c + gap, v: 10000 + i * 10,
      });
    }

    /*
     * ── 關鍵：兩邊要吃「同一段」K 線 ──────────────────────
     * cross-market 的 analyzeAsset 會先 slice(-PLOT_BARS) 再算四工具
     * （斐波那契與通道的錨點由「可見範圍」決定，換了範圍就該換一組價位）。
     * 所以要讓前端那份也吃同樣的 160 根，否則比的是兩個不同視窗——
     * 那不是「兩份實作不一致」，是「輸入不同」。
     *
     * 但**均線不吃截尾**：它必須在完整序列上算再切尾（否則 SMA200
     * 在 160 根上永遠湊不滿）。所以 closesAll 給完整 260 根、
     * offset 給 100，重現 analyzeAsset 的 warmup 行為。
     */
    const PLOT = 160;
    const viewBars = bars.slice(-PLOT);
    const closesAll = bars.map((b) => b.c);

    const A = cmTools.fourTools(viewBars, {
      closesAll,
      offset: bars.length - PLOT,
      minGapPct: 0.5,
    });
    /* cross-market 的 analyzeAsset 是它對外的入口，內部走同一支 cm-tools */
    const B = cm.analyzeAsset('ES', bars);

    ok('兩邊的 Fib 錨點高低點相同',
      A.fib.anchor.highPrice === B.anchor.highPrice
      && A.fib.anchor.lowPrice === B.anchor.lowPrice,
      `${A.fib.anchor.highPrice}/${A.fib.anchor.lowPrice} vs ${B.anchor.highPrice}/${B.anchor.lowPrice}`);
    ok('兩邊的 Fib 錨點索引相同',
      A.fib.anchor.highIdx === B.anchor.highIdx
      && A.fib.anchor.lowIdx === B.anchor.lowIdx,
      `hi ${A.fib.anchor.highIdx}/${B.anchor.highIdx} lo ${A.fib.anchor.lowIdx}/${B.anchor.lowIdx}`);

    let fibSame = true;
    const fibDiff = [];
    for (const k of ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1']) {
      if (Math.abs(A.fib.levels[k] - B.fibs[k]) > 1e-6) {
        fibSame = false;
        fibDiff.push(`${k}: ${A.fib.levels[k]} vs ${B.fibs[k]}`);
      }
    }
    ok('八階 Fib 價位逐項相同', fibSame, fibDiff.join('; '));

    ok('通道上軌序列完全相同',
      A.channel.upper.length === B.channel.upper.length
      && A.channel.upper.every((v, i) => Math.abs(v - B.channel.upper[i]) < 1e-6),
      `len ${A.channel.upper.length} vs ${B.channel.upper.length}`);
    ok('通道來源判定相同',
      A.channel.source === B.channel.source,
      `${A.channel.source} vs ${B.channel.source}`);
    ok('通道貼合判定相同',
      A.channel.fitsPrice === B.channel.fitsPrice,
      `${A.channel.fitsPrice} vs ${B.channel.fitsPrice}`);

    /*
     * 缺口：這裡刻意用「百分比門檻」對「絕對點數門檻」，
     * 所以不比數量，只比「同一組門檻下結果一致」。
     * 用視窗最後一根收盤 × 0.5% 換算成點數餵給 cross-market 那側。
     */
    const absGap = viewBars[viewBars.length - 1].c * 0.005;
    const gapsB = cm.detectGaps(viewBars, absGap);
    const gapsA = cmTools.detectGaps(viewBars, { minGap: absGap });
    ok('缺口偵測結果完全一致（相同門檻下）',
      gapsA.length === gapsB.length
      && gapsA.every((g, i) => g.idx === gapsB[i].idx && g.dir === gapsB[i].dir),
      `${gapsA.length} vs ${gapsB.length}`);

    ok('Inside Bar 偵測結果完全一致',
      A.insideBars.length === B.insideBars.length
      && A.insideBars.every((v, i) => v === B.insideBars[i]),
      `${A.insideBars.length} vs ${B.insideBars.length}`);

    ok('五均線尾值一致',
      Math.abs(A.ma.ema8 - B.ema8) < 1e-6
      && Math.abs(A.ma.sma200 - B.sma200) < 1e-6,
      `ema8 ${A.ma.ema8}/${B.ema8} sma200 ${A.ma.sma200}/${B.sma200}`);
  }

  /* ---------------------------------------------------------
     四、互動圖資料與 PNG 資料同源
     --------------------------------------------------------- */
  section('四、互動圖與合成圖的 Fib 價位同源');

  {
    const conf = await getJSON('/api/confluence');
    let same = 0;
    let diff = 0;
    const diffs = [];
    for (const k of ['VIX', 'ES', 'NQ', 'YM', 'SOX']) {
      const a = ohlc.assets[k];
      const b = conf.assets[k];
      if (!a || !a.ok || !b || !b.ok) continue;
      for (const fk of Object.keys(b.fibs)) {
        if (Math.abs(a.tools.fibs[fk] - b.fibs[fk]) > 0.011) {
          diff += 1;
          diffs.push(`${k}.${fk} ${a.tools.fibs[fk]} vs ${b.fibs[fk]}`);
        } else same += 1;
      }
    }
    ok('兩支端點的 Fib 價位一致（容差 0.011，僅來自四捨五入）',
      diff === 0 && same > 0, `${same} 項相符 / ${diff} 項不符 ${diffs.slice(0, 3).join('; ')}`);
  }

  /* ---------------------------------------------------------
     五、瀏覽器端：互動圖與個股圖的四工具
     --------------------------------------------------------- */
  section('五、瀏覽器端渲染');

  const { chromium } = require('playwright');
  const browser = await chromium.launch();
  const consoleErrors = [];
  let page = null;

  try {
    page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on('console', (m) => {
      if (m.type() === 'error') consoleErrors.push(m.text());
    });
    page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

    /* ---- 5a 共振頁的互動圖 ---- */
    await page.goto(BASE + '/#/confluence', { waitUntil: 'domcontentloaded' });

    await page.waitForSelector('#cmxCanvas', { timeout: 25000 })
      .catch(() => null);
    ok('共振頁出現互動圖畫布 #cmxCanvas', !!(await page.$('#cmxCanvas')));

    /* 等資料載入（canvas 從 display:none 變可見） */
    await page.waitForFunction(() => {
      const c = document.getElementById('cmxCanvas');
      if (!c) return false;
      if (c.style.display === 'none') return false;
      const g = window.SA && window.SA.cmx && window.SA.cmx.geom;
      return !!g && g.n > 0;
    }, { timeout: 30000 }).catch(() => null);

    const g1 = await page.evaluate(() => {
      const g = window.SA && window.SA.cmx && window.SA.cmx.geom;
      if (!g) return null;
      return {
        n: g.n, total: g.total, start: g.start, count: g.count,
        hasFib: !!(window.SA.cmx.state.data
          && window.SA.cmx.state.data.assets[window.SA.cmx.state.key]),
      };
    });
    ok('互動圖有幾何資料（geom.n > 0）', !!g1 && g1.n > 0,
      g1 ? `n=${g1.n} total=${g1.total}` : 'geom 為 null');
    ok('互動圖預設顯示 120 根（不是全部 160）', !!g1 && g1.count === 120,
      g1 ? 'count=' + g1.count : '');

    /*
     * 預設視窗必須「貼齊最新」，不是從最左邊數 120 根。
     *
     * 這是個不會報錯的缺陷：原本 state.view.start 寫死 0，
     * 160 根資料下畫面停在 4/16 ~ 10/6，而最新資料是 12/3。
     * 使用者一打開看到的是兩個月前為止的走勢；更糟的是通道是從
     * 「最近一個結構」起畫（startIdx 常 > 100），整條通道只剩
     * 右邊一欄 —— 像素量到 70 px，看起來像「這檔沒通道」。
     *
     * 斷言寫成「可見區間右緣就是資料尾端」，而非比對固定 start 值，
     * 這樣資料根數改變（160 → 250）時測試不會假性失敗。
     */
    ok('預設視窗貼齊最新一根（不是顯示最舊的 120 根）',
      !!g1 && g1.start + g1.count === g1.total,
      g1 ? `start=${g1.start} count=${g1.count} total=${g1.total}`
        + `（右緣必須等於 total，否則看到的是舊資料）` : '');

    /*
     * 逐像素稽核：畫布上必須同時出現
     *   紅、綠（K 線）、五均線色、Fib 灰、通道藍、青（Inside Bar）
     * 這比「canvas 有內容」嚴格得多——只畫了均線也會過前者。
     */
    const px = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const ctx = c.getContext('2d');
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      const want = {
        up: [217, 43, 43],
        down: [15, 157, 88],
        ema8: [41, 98, 255],
        ema21: [242, 169, 0],
        sma50: [76, 175, 80],
        sma100: [255, 152, 0],
        sma200: [242, 54, 69],
        fib: [148, 163, 184],
        channel: [29, 78, 216],
        ib: [0, 188, 212],
      };
      const hit = {};
      Object.keys(want).forEach((k) => { hit[k] = 0; });
      let nonWhite = 0;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2], a = d[i + 3];
        if (a < 10) continue;
        if (!(r > 248 && g > 248 && b > 248)) nonWhite += 1;
        for (const k of Object.keys(want)) {
          const w = want[k];
          if (Math.abs(r - w[0]) <= 12 && Math.abs(g - w[1]) <= 12 && Math.abs(b - w[2]) <= 12) {
            hit[k] += 1;
            break;
          }
        }
      }
      return { hit, nonWhite, total: (c.width * c.height) };
    });

    ok('畫布非空白（非白像素 > 畫布 1%）',
      px.nonWhite > px.total * 0.01,
      `${((px.nonWhite / px.total) * 100).toFixed(1)}%`);
    ok('K 線上漲用紅（紅漲綠跌慣例）', px.hit.up > 200, px.hit.up + ' px');
    ok('K 線下跌用綠', px.hit.down > 200, px.hit.down + ' px');
    ok('EMA8 藍線畫出', px.hit.ema8 > 60, px.hit.ema8 + ' px');
    ok('EMA21 橙黃線畫出', px.hit.ema21 > 60, px.hit.ema21 + ' px');
    ok('SMA50 綠線畫出', px.hit.sma50 > 60, px.hit.sma50 + ' px');
    ok('SMA100 橙線畫出', px.hit.sma100 > 60, px.hit.sma100 + ' px');
    ok('SMA200 紅線畫出', px.hit.sma200 > 60, px.hit.sma200 + ' px');
    ok('Fib 八階灰線畫出', px.hit.fib > 400, px.hit.fib + ' px');
    ok('通道藍線畫出', px.hit.channel > 200, px.hit.channel + ' px');
    ok('Inside Bar 青色標記畫出', px.hit.ib > 20, px.hit.ib + ' px');

    /* ---- 5b 圖層開關真的有效 ---- */
    const ovBefore = await page.evaluate(() => window.SA.cmx.state.overlays.fib);
    await page.click('.cmx-ov[data-ov="fib"]');
    await page.waitForTimeout(220);
    const pxNoFib = await page.evaluate(() => {
      const c = document.getElementById('cmxCanvas');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 10) continue;
        if (Math.abs(d[i] - 148) <= 12 && Math.abs(d[i + 1] - 163) <= 12
          && Math.abs(d[i + 2] - 184) <= 12) n += 1;
      }
      return n;
    });
    ok('關掉 Fib 圖層後灰線大幅減少', ovBefore === true && pxNoFib < px.hit.fib * 0.5,
      `開 ${px.hit.fib} px → 關 ${pxNoFib} px`);
    /* 開回來，供後續斷言 */
    await page.click('.cmx-ov[data-ov="fib"]');
    await page.waitForTimeout(200);

    /* ---- 5c 切標的 ---- */
    for (const k of ['NQ', 'YM', 'SOX', 'ES']) {
      await page.click(`.cmx-tab[data-key="${k}"]`);
      await page.waitForTimeout(260);
      const gk = await page.evaluate(() => {
        const g = window.SA.cmx.geom;
        const c = document.getElementById('cmxCanvas');
        if (!g || !c) return null;
        const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let nonWhite = 0;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 10 && !(d[i] > 248 && d[i + 1] > 248 && d[i + 2] > 248)) nonWhite += 1;
        }
        return { n: g.n, key: window.SA.cmx.state.key, nonWhite };
      });
      ok(`切到 ${k} 後有 K 線（geom.n > 0 且非空白）`,
        !!gk && gk.n > 0 && gk.nonWhite > 500,
        gk ? `n=${gk.n} 非白=${gk.nonWhite}` : 'null');
    }

    /* ---- 5d hover 提示 ---- */
    {
      const cv = await page.$('#cmxCanvas');
      const box = await cv.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.waitForTimeout(200);
      const tip = await page.evaluate(() => {
        const t = document.getElementById('cmxTip');
        return { hidden: t.hidden, text: t.textContent || '' };
      });
      ok('hover 時提示框顯示', !tip.hidden, tip.hidden ? '仍隱藏' : '已顯示');
      ok('提示框含開高低收',
        tip.text.indexOf('開') >= 0 && tip.text.indexOf('收') >= 0,
        tip.text.slice(0, 40));
    }

    /* ---- 5e 區間切換 ---- */
    {
      await page.click('.cmx-range[data-count="60"]');
      await page.waitForTimeout(260);
      const g60 = await page.evaluate(() => {
        const g = window.SA.cmx.geom;
        return g ? { n: g.n, count: g.count } : null;
      });
      ok('切到 60 根後 geom.n === 60', !!g60 && g60.n === 60,
        g60 ? 'n=' + g60.n : 'null');
      await page.click('.cmx-range[data-count=""]');
      await page.waitForTimeout(260);
      const gAll = await page.evaluate(() => {
        const g = window.SA.cmx.geom;
        return g ? { n: g.n, total: g.total } : null;
      });
      ok('切到「全部」後 geom.n === total', !!gAll && gAll.n === gAll.total,
        gAll ? `n=${gAll.n} total=${gAll.total}` : 'null');
    }

    /* ---- 5f PNG 合成圖仍在（互動圖沒有取代它） ---- */
    {
      const img = await page.$('.cm-chart-wrap img');
      ok('合成圖 PNG 仍在頁面上（互動圖是並存不是取代）', !!img);
    }

    /* ---- 5g 個股 K 線頁的四工具 ---- */
    section('六、個股 K 線頁的四工具圖層');

    await page.goto(BASE + '/#/predict', { waitUntil: 'domcontentloaded' });

    /*
     * 個股頁進站時是「空圖」——必須先查一支股票才會畫。
     * 這裡走真實使用者的路徑（輸入代碼 → 送出表單），
     * 不用任何內部函式，確保測到的就是使用者會遇到的流程。
     */
    await page.fill('#symbolInput', 'AAPL');
    await page.press('#symbolInput', 'Enter');

    /*
     * K 線圖在「技術」分頁（#panel-tech），而個股頁預設顯示的是
     * 「決策」分頁（#panel-decision）。不先切分頁，canvas 的
     * getBoundingClientRect 是 0×0、__geom 也永遠不會有值，
     * 而且不會有任何錯誤——這正是 Playwright 回報
     * 「element is not visible」時最容易誤判成「按鈕壞了」的情況。
     */
    await page.waitForFunction(() => {
      const btn = document.querySelector('#tab-tech');
      return !!btn;
    }, { timeout: 20000 }).catch(() => null);
    await page.click('#tab-tech');
    await page.waitForTimeout(600);

    /* 等 canvas 從 hidden 變可見（分析完成才會 drawChart） */
    await page.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      if (!c) return false;
      const box = c.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && !!(c.__geom);
    }, { timeout: 90000 }).catch(() => null);

    const hasGeom = await page.evaluate(() => {
      const c = document.getElementById('priceChart');
      return !!(c && c.__geom && c.__geom.n > 0);
    });
    ok('個股圖已繪製（__geom.n > 0）', hasGeom);

    /* CMTools 是否可用 */
    const toolsAvail = await page.evaluate(() => !!(window.CMTools && window.CMTools.fourTools));
    ok('瀏覽器上 window.CMTools 可用', toolsAvail);

    /*
     * 按「四工具」模式。
     * 這正是最容易壞的一條：按鈕存在、MODES 存在，
     * 但 drawChart 若沒讀 overlays 的新 key，畫面完全不動也不報錯。
     */
    await page.click('.mode-btn[data-mode="tools"]');
    await page.waitForTimeout(700);

    const ovState = await page.evaluate(() => {
      const s = window.SA && window.SA.state;
      return s && s.overlays ? JSON.parse(JSON.stringify(s.overlays)) : null;
    });
    ok('四工具模式把四個圖層全打開',
      !!ovState && ovState.cmma === true && ovState.fib === true
      && ovState.chan === true && ovState.gaps === true,
      JSON.stringify(ovState));
    ok('四工具模式關掉原有 MA5/10/20/60（避免 9 條線糊在一起）',
      !!ovState && ovState.ma === false, ovState ? 'ma=' + ovState.ma : '');

    const cmGeom = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      if (!g || !g.cm) return null;
      return {
        hasFib: !!(g.cm.fib && g.cm.fib.levels && g.cm.fib.anchor),
        fibCount: g.cm.fib && g.cm.fib.levels ? Object.keys(g.cm.fib.levels).length : 0,
        hasChan: !!(g.cm.channel && g.cm.channel.upper),
        chanLen: g.cm.channel && g.cm.channel.upper ? g.cm.channel.upper.length : 0,
        maEma8: g.cm.ma && g.cm.ma.ema8Arr ? g.cm.ma.ema8Arr.length : 0,
        gaps: g.cm.gaps ? g.cm.gaps.length : 0,
        ib: g.cm.insideBars ? g.cm.insideBars.length : 0,
        n: g.n,
      };
    });
    ok('個股圖的四工具已算出（geom.cm 非 null）', !!cmGeom);
    ok('個股圖有 8 階 Fib', !!cmGeom && cmGeom.fibCount === 8,
      cmGeom ? cmGeom.fibCount + ' 階' : '');
    ok('個股圖有通道序列（長度 === 繪製根數）',
      !!cmGeom && cmGeom.chanLen === cmGeom.n,
      cmGeom ? `${cmGeom.chanLen} vs n=${cmGeom.n}` : '');
    ok('個股圖有五均線序列', !!cmGeom && cmGeom.maEma8 === cmGeom.n,
      cmGeom ? `${cmGeom.maEma8} 點` : '');

    /* 逐像素：個股圖上真的畫出 Fib 灰與通道藍嗎 */
    const ppx = await page.evaluate(() => {
      const c = document.getElementById('priceChart');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const want = {
        fib: [148, 163, 184],
        fibEmph: [16, 24, 40],
        channel: [29, 78, 216],
        sma200: [242, 54, 69],
        ema8: [41, 98, 255],
        ib: [0, 188, 212],
      };
      const hit = {};
      Object.keys(want).forEach((k) => { hit[k] = 0; });
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 10) continue;
        for (const k of Object.keys(want)) {
          const w = want[k];
          if (Math.abs(d[i] - w[0]) <= 10 && Math.abs(d[i + 1] - w[1]) <= 10
            && Math.abs(d[i + 2] - w[2]) <= 10) { hit[k] += 1; break; }
        }
      }
      return hit;
    });
    ok('個股圖畫出 Fib 灰線', ppx.fib > 300, ppx.fib + ' px');
    ok('個股圖畫出 Fib 重點階（0.5／0.618 深色）', ppx.fibEmph > 80, ppx.fibEmph + ' px');
    ok('個股圖畫出通道藍線', ppx.channel > 150, ppx.channel + ' px');

    /* 圖例是否列出四工具 */
    const legendTxt = await page.evaluate(() => {
      const el = document.getElementById('chartLegend');
      return el ? el.textContent : '';
    });
    ok('圖例列出 EMA8', legendTxt.indexOf('EMA8') >= 0, legendTxt.slice(0, 60));
    ok('圖例列出 Fib', legendTxt.indexOf('Fib') >= 0);
    ok('圖例列出通道', legendTxt.indexOf('通道') >= 0);

    /* ---- 5h 關閉圖層後真的消失 ---- */
    await page.click('.tab[data-overlay="fib"]');
    await page.waitForTimeout(500);
    const ppxOff = await page.evaluate(() => {
      const c = document.getElementById('priceChart');
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 10) continue;
        if (Math.abs(d[i] - 148) <= 10 && Math.abs(d[i + 1] - 163) <= 10
          && Math.abs(d[i + 2] - 184) <= 10) n += 1;
      }
      return n;
    });
    ok('關掉 Fib 圖層後個股圖灰線減少', ppxOff < ppx.fib * 0.6,
      `開 ${ppx.fib} → 關 ${ppxOff}`);

    /* ---- 5i hover 的四工具說明 ---- */
    await page.click('.tab[data-overlay="fib"]');
    await page.waitForTimeout(400);
    {
      const cv = await page.$('#priceChart');
      const box = await cv.boundingBox();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5);
      await page.waitForTimeout(300);
      const tipTxt = await page.evaluate(() => {
        const t = document.getElementById('chartTooltip');
        const bar = document.getElementById('chartInfoBar');
        return ((t && !t.hidden ? t.textContent : '') + ' '
          + (bar && !bar.hidden ? bar.textContent : '')).trim();
      });
      ok('個股 hover 說明含四工具資訊（Fib 區間或通道或 EMA8）',
        tipTxt.indexOf('Fib') >= 0 || tipTxt.indexOf('通道') >= 0
        || tipTxt.indexOf('EMA8') >= 0,
        tipTxt.slice(0, 80));
    }
  } finally {
    await browser.close();
  }

  /* ---------------------------------------------------------
     七、Console 乾淨
     --------------------------------------------------------- */
  section('七、Console 乾淨');

  {
    /* 過濾掉與本次無關的既有噪音（行情來源的 4xx 是常態） */
    const real = consoleErrors.filter((t) => {
      if (/favicon/i.test(t)) return false;
      if (/Failed to load resource/i.test(t)) return false;
      if (/net::ERR_/i.test(t)) return false;
      return true;
    });
    ok('無 JavaScript 例外或 console.error', real.length === 0,
      real.slice(0, 3).join(' | '));
  }

  /* ---------------------------------------------------------
     結果
     --------------------------------------------------------- */
  console.log('\n' + '='.repeat(56));
  console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
  console.log('='.repeat(56));

  if (fail) {
    console.log('\n失敗詳情：');
    failures.forEach((f) => {
      console.log(`\n· ${f.name}`);
      if (f.detail) console.log(`  ${f.detail}`);
    });
    process.exit(1);
  }
})().catch((e) => {
  console.error('\nFATAL', e && e.stack ? e.stack : e);
  process.exit(1);
});
