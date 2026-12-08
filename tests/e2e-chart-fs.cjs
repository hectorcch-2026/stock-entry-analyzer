/* WB-20261206-02 · 車道 C（R3-B）端到端驗證
 * ==========================================
 *
 * 這支擋的是「按下去有反應、但反應是錯的」那一類失效：
 *
 *   1. 全螢幕只是加了個 class，canvas 沒重算 → 圖被拉扁／文字變形，
 *      而畫面上「看起來有變大」，肉眼很難判斷對不對。
 *   2. Esc 一次退兩層（面板與全螢幕同時關）。使用者只按一下，
 *      卻連分析結果一起消失，而且沒有任何提示。
 *   3. #actionPx 與 #qPrice 不同源 → 首屏兩個價格。這種錯最難發現，
 *      因為兩個數字都合理，只是差了幾秒的報價。
 *   4. #qAsOf 用 new Date() 推算 → 週末顯示「資料至今天」，
 *      而圖上其實是上週五的收盤。
 *
 * 所以驗的都是「幾何、狀態、字串是否同源」，不是「元素存不存在」。
 */
'use strict';

const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://127.0.0.1:5177';
const SYMBOL = process.env.SYMBOL || 'AAPL';

let pass = 0, fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

async function boot(br, viewport) {
  const ctx = await br.newContext({ viewport, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  return { ctx, p, errs };
}

(async () => {
  const br = await chromium.launch();

  /* ═══════════════════════════════════════════════════════════
     A. 390×844 個股頁首屏：#actionPx 與 #qAsOf
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[A] 390×844 個股頁首屏：行動卡現價與報價資料日');
  {
    const { ctx, p, errs } = await boot(br, { width: 390, height: 844 });
    await p.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForSelector('#actionSummaryCard:not([hidden])', { timeout: 90000 }).catch(() => null);
    await p.waitForTimeout(1200);

    const v = await p.evaluate(() => {
      const card = document.getElementById('actionSummaryCard');
      const px = document.getElementById('actionPx');
      const qp = document.getElementById('qPrice');
      const asof = document.getElementById('qAsOf');
      const rect = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
      };
      return {
        cardHidden: !card || card.hidden,
        pxHidden: !px || px.hidden,
        pxText: px ? px.textContent.replace(/\s+/g, ' ').trim() : '',
        pxPrice: px ? (px.querySelector('.apx-price') || {}).textContent : '',
        pxChg: px ? (px.querySelector('.apx-chg') || {}).textContent : '',
        pxChgClass: px && px.querySelector('.apx-chg') ? px.querySelector('.apx-chg').className : '',
        qPrice: qp ? qp.textContent.trim() : '',
        pxRect: rect(px),
        asofHidden: !asof || asof.hidden,
        asofText: asof ? asof.textContent.trim() : '',
        asofTitle: asof ? (asof.getAttribute('title') || '') : '',
        vh: window.innerHeight,
      };
    });

    ok(v.cardHidden === false, '行動建議卡已渲染');
    ok(v.pxHidden === false, '#actionPx 可見（不是 hidden）');
    ok(!!v.pxPrice && v.pxPrice.replace(/[^\d.]/g, '') !== '',
      '行動卡標頭有現價數字', v.pxPrice);
    /* 同源：兩邊的數字必須逐字相同（只差幣別符號） */
    const digits = (s) => String(s || '').replace(/[^\d.]/g, '');
    ok(digits(v.pxPrice) === digits(v.qPrice), '#actionPx 的現價與 #qPrice 同源（逐字相同）',
      v.pxPrice + ' vs ' + v.qPrice);
    ok(/^[+\-]?\d+(\.\d+)?%$/.test(v.pxChg.trim()), '漲跌為百分比格式', v.pxChg);
    ok(/pos|neg|flat/.test(v.pxChgClass), '漲跌帶方向 class（紅漲綠跌）', v.pxChgClass);
    ok(v.pxRect && v.pxRect.bottom <= v.vh,
      '首屏（y < ' + v.vh + '）內就看得見，不必捲動',
      v.pxRect ? ('bottom=' + v.pxRect.bottom) : 'null');

    ok(v.asofHidden === false, '#qAsOf 可見');
    ok(/^資料至 \d{1,2}\/\d{1,2}$/.test(v.asofText), '資料日格式為「資料至 M/D」', v.asofText);
    ok(/^\d{4}-\d{2}-\d{2}$/.test(String(v.asofTitle).replace(/^行情資料日（交易所收盤）：/, '')),
      'title 帶可核對的完整日期（不是只給 M/D）', v.asofTitle);

    const hard = errs.filter((e) => !/favicon|404|Failed to load resource/i.test(e));
    ok(hard.length === 0, '390 寬度下無 console 錯誤', hard.slice(0, 2).join(' | '));
    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     B. 宏觀頁標頭正名：生成於
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[B] #/macro 標頭改說「生成於」');
  {
    const { ctx, p } = await boot(br, { width: 1440, height: 900 });
    await p.goto(BASE + '/#/macro', { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForTimeout(4000);
    const s = await p.evaluate(() => {
      const el = document.getElementById('macroStamp') || document.querySelector('.macro-stamp');
      return el ? el.textContent.trim() : '';
    });
    ok(/^生成於 /.test(s), '標頭以「生成於」開頭', s.slice(0, 60));
    ok(!/^資料時間 /.test(s), '不再寫成「資料時間」（避免與表格各列的真實資料日混淆）', s.slice(0, 40));
    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     C. 全螢幕：F 進、F 出；Esc 分層退出
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[C] 主 K 線全螢幕：F 切換、Esc 分層退出');
  {
    const { ctx, p } = await boot(br, { width: 1440, height: 900 });
    await p.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForSelector('#tab-tech', { timeout: 60000 });
    await p.click('#tab-tech');
    await p.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      return c && c.__geom && c.__geom.n > 0;
    }, { timeout: 90000 });
    await p.waitForTimeout(800);

    const before = await p.evaluate(() => {
      const card = document.querySelector('#priceChart').closest('.chart-card');
      const cv = document.getElementById('priceChart');
      const r = cv.getBoundingClientRect();
      return { fs: card.classList.contains('is-fs'), h: Math.round(r.height), w: Math.round(r.width), hasBtn: !!document.getElementById('chartFsBtn') };
    });
    ok(before.hasBtn, '#chartFsBtn 存在於工具列');
    ok(before.fs === false, '初始不在全螢幕');

    /* --- F 進入 --- */
    await p.evaluate(() => document.getElementById('priceChart').focus());
    await p.keyboard.press('f');
    await p.waitForTimeout(900);
    const inFs = await p.evaluate(() => {
      const card = document.querySelector('#priceChart').closest('.chart-card');
      const cv = document.getElementById('priceChart');
      const r = cv.getBoundingClientRect();
      const cr = card.getBoundingClientRect();
      return {
        fs: card.classList.contains('is-fs'),
        bodyLock: document.body.classList.contains('is-chart-fs'),
        pressed: document.getElementById('chartFsBtn').getAttribute('aria-pressed'),
        h: Math.round(r.height),
        w: Math.round(r.width),
        cardTop: Math.round(cr.top),
        cardH: Math.round(cr.height),
        vh: window.innerHeight,
        geomN: cv.__geom ? cv.__geom.n : 0,
        /* __geom 沒有 dpr 欄位（那是繪圖內部的事，不該外洩成契約），
           所以這裡讀瀏覽器實際的 devicePixelRatio。headless 是 1。 */
        dpr: window.devicePixelRatio || 1,
        pixelH: cv.height,
      };
    });
    ok(inFs.fs === true, 'F 鍵進入全螢幕（.chart-card.is-fs）');
    ok(inFs.bodyLock === true, 'body 加上 is-chart-fs（鎖住頁面捲動）');
    ok(inFs.pressed === 'true', 'aria-pressed 同步為 true');
    ok(inFs.cardTop === 0 && Math.abs(inFs.cardH - inFs.vh) <= 2,
      '卡片撐滿視窗', 'top=' + inFs.cardTop + ' h=' + inFs.cardH + ' vh=' + inFs.vh);
    ok(inFs.h > before.h + 80, 'canvas 真的變高（不是只放大周圍空白）', before.h + ' → ' + inFs.h);
    /* 關鍵：canvas 的像素尺寸必須跟著重算，否則圖會被拉扁 */
    ok(Math.abs(inFs.pixelH - inFs.h * inFs.dpr) <= 2 * inFs.dpr,
      'canvas 像素高度與 CSS 高度一致（有重算，沒被拉伸）',
      'pixel=' + inFs.pixelH + ' css=' + inFs.h + ' dpr=' + inFs.dpr);
    ok(inFs.geomN > 0, '全螢幕後圖已重繪（__geom 仍有效）', String(inFs.geomN));

    /* --- Esc 分層：先開面板，第一次 Esc 只關面板 --- */
    await p.evaluate(() => window.SA.rangeAnalysis._selectForTest(60, 99));
    await p.waitForFunction(() => !document.getElementById('raPanel').hidden, { timeout: 20000 }).catch(() => null);
    const panelOpen = await p.evaluate(() => !document.getElementById('raPanel').hidden);
    ok(panelOpen, '分析面板已開啟（準備驗分層退出）');

    await p.keyboard.press('Escape');
    await p.waitForTimeout(500);
    const afterEsc1 = await p.evaluate(() => ({
      panel: !document.getElementById('raPanel').hidden,
      fs: document.querySelector('#priceChart').closest('.chart-card').classList.contains('is-fs'),
    }));
    ok(afterEsc1.panel === false, '第一次 Esc 關閉分析面板');
    ok(afterEsc1.fs === true, '第一次 Esc 沒有連帶退出全螢幕（分層正確）');

    /* 面板與提示框在全螢幕中必須可見（z-index 不被壓住） */
    const zorder = await p.evaluate(() => {
      const panel = document.getElementById('raPanel');
      const cs = getComputedStyle(panel);
      const card = document.querySelector('#priceChart').closest('.chart-card');
      return { panelZ: parseInt(cs.zIndex, 10), cardZ: parseInt(getComputedStyle(card).zIndex, 10) };
    });
    ok(zorder.panelZ > zorder.cardZ,
      '#raPanel 的 z-index 高於全螢幕卡片（面板不會被蓋住）',
      'panel=' + zorder.panelZ + ' card=' + zorder.cardZ);

    /* --- 第二次 Esc 退出全螢幕 --- */
    await p.keyboard.press('Escape');
    await p.waitForTimeout(700);
    const afterEsc2 = await p.evaluate(() => {
      const card = document.querySelector('#priceChart').closest('.chart-card');
      const cv = document.getElementById('priceChart');
      return {
        fs: card.classList.contains('is-fs'),
        bodyLock: document.body.classList.contains('is-chart-fs'),
        pressed: document.getElementById('chartFsBtn').getAttribute('aria-pressed'),
        h: Math.round(cv.getBoundingClientRect().height),
        pixelH: cv.height,
        dpr: window.devicePixelRatio || 1,
      };
    });
    ok(afterEsc2.fs === false, '第二次 Esc 退出全螢幕');
    ok(afterEsc2.bodyLock === false, '解除 body 捲動鎖');
    ok(afterEsc2.pressed === 'false', 'aria-pressed 回到 false');
    ok(Math.abs(afterEsc2.h - before.h) <= 3, 'canvas 高度回到進全螢幕前', before.h + ' → ' + afterEsc2.h);
    ok(Math.abs(afterEsc2.pixelH - afterEsc2.h * afterEsc2.dpr) <= 2 * afterEsc2.dpr,
      '退出後像素高度同樣有重算', 'pixel=' + afterEsc2.pixelH + ' css=' + afterEsc2.h);

    /* --- 按鈕點擊也要能進出（鍵盤不是唯一入口） --- */
    await p.click('#chartFsBtn');
    await p.waitForTimeout(600);
    const byBtn = await p.evaluate(() => document.querySelector('#priceChart').closest('.chart-card').classList.contains('is-fs'));
    ok(byBtn === true, '點 #chartFsBtn 也能進入全螢幕');
    await p.click('#chartFsBtn');
    await p.waitForTimeout(600);
    const byBtn2 = await p.evaluate(() => document.querySelector('#priceChart').closest('.chart-card').classList.contains('is-fs'));
    ok(byBtn2 === false, '再點一次退出全螢幕');

    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     D. 首頁指數圖也有全螢幕
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[D] 首頁指數圖（#homeKline）全螢幕');
  {
    const { ctx, p } = await boot(br, { width: 1440, height: 900 });
    /* #homeKline 由 app.js 的 onPredict 顯示（見 SA.onRoute 註解），
       所以要走 #/predict 而不是 #/home —— #/home 上那張是 home.js
       自己畫的市場表，不是同一個元件。 */
    await p.goto(BASE + '/#/predict', { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForSelector('#hkFs', { timeout: 60000 }).catch(() => null);
    await p.waitForFunction(() => {
      const cv = document.getElementById('cmxCanvas');
      return cv && cv.getBoundingClientRect().height > 50;
    }, { timeout: 60000 }).catch(() => null);
    const has = await p.evaluate(() => !!document.getElementById('hkFs'));
    ok(has, '#homeKline 工具列有全螢幕鈕（#hkFs）');
    if (has) {
      await p.click('#hkFs');
      await p.waitForTimeout(1200);
      const fs1 = await p.evaluate(() => {
        const w = document.querySelector('#homeKline .hk-wrap');
        const cv = document.getElementById('cmxCanvas');
        return {
          fs: !!w && w.classList.contains('is-fs'),
          pressed: document.getElementById('hkFs').getAttribute('aria-pressed'),
          h: cv ? Math.round(cv.getBoundingClientRect().height) : 0,
          vh: window.innerHeight,
        };
      });
      ok(fs1.fs === true, '首頁指數圖進入全螢幕');
      ok(fs1.pressed === 'true', 'aria-pressed 同步');
      ok(fs1.h > fs1.vh * 0.45, '指數圖佔用大半視窗高度', fs1.h + ' / ' + fs1.vh);
      await p.keyboard.press('Escape');
      await p.waitForTimeout(700);
      const fs2 = await p.evaluate(() => {
        const w = document.querySelector('#homeKline .hk-wrap');
        return { fs: !!w && w.classList.contains('is-fs'), lock: document.body.classList.contains('is-chart-fs') };
      });
      ok(fs2.fs === false, 'Esc 退出首頁指數圖全螢幕');
      ok(fs2.lock === false, 'body 捲動鎖一併解除');
    }
    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     E. 第一次縮放不得讓圖表頭跳高（v1.0.73）
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[E] 縮放列的狀態文字不得改變列高');
  {
    const { ctx, p } = await boot(br, { width: 1440, height: 900 });
    await p.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForSelector('#tab-tech', { timeout: 60000 });
    await p.click('#tab-tech');
    await p.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      return c && c.__geom && c.__geom.n > 0;
    }, { timeout: 90000 });
    await p.waitForTimeout(1200);

    const geom = () => p.evaluate(() => {
      const h = (sel) => { const el = document.querySelector(sel); return el ? Math.round(el.getBoundingClientRect().height) : 0; };
      const cv = document.getElementById('priceChart').getBoundingClientRect();
      const lab = document.getElementById('zoomLabel');
      return {
        head: h('.chart-head'), tools: h('.chart-tools'), zoom: h('#zoomBar'),
        cvTop: Math.round(cv.top), docH: Math.round(document.documentElement.scrollHeight),
        label: lab ? lab.textContent.trim() : '',
        radius: getComputedStyle(document.getElementById('zoomBar')).borderRadius,
      };
    });

    const before = await geom();
    await p.evaluate(() => document.getElementById('zoomIn').click());
    await p.waitForTimeout(700);
    const after = await geom();
    await p.evaluate(() => document.getElementById('zoomIn').click());
    await p.waitForTimeout(700);
    const after2 = await geom();

    ok(Math.abs(after.head - before.head) <= 2,
      '第一次縮放後圖表頭高度不變', before.head + ' → ' + after.head);
    ok(Math.abs(after2.head - before.head) <= 2,
      '第二次縮放後仍不變', before.head + ' → ' + after2.head);
    ok(Math.abs(after.cvTop - before.cvTop) <= 2,
      '圖表本身不下移', before.cvTop + ' → ' + after.cvTop);
    ok(Math.abs(after.docH - before.docH) <= 4,
      '頁面總高不變（下方內容不跳）', before.docH + ' → ' + after.docH);
    /* 反向確認「真的縮放了」—— 否則上面三條在一個壞掉的縮放功能上也會全綠。 */
    ok(after.label !== before.label && /根/.test(after.label),
      '狀態文字確實已從「—」填入範圍', JSON.stringify(before.label) + ' → ' + JSON.stringify(after.label));
    ok(before.radius === '12px',
      '桌面上縮放列為圓角矩形（雙行不再用膠囊）', before.radius);
    await ctx.close();
  }

  /* 手機：本次不動它，確認規則真的沒有外溢到 ≤820px。 */
  {
    const { ctx, p } = await boot(br, { width: 390, height: 844 });
    await p.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForSelector('#tab-tech', { timeout: 60000 });
    await p.click('#tab-tech');
    await p.waitForFunction(() => {
      const c = document.getElementById('priceChart');
      return c && c.__geom && c.__geom.n > 0;
    }, { timeout: 90000 });
    await p.waitForTimeout(1000);
    const m = await p.evaluate(() => ({
      radius: getComputedStyle(document.getElementById('zoomBar')).borderRadius,
      zw: Math.round(document.getElementById('zoomBar').getBoundingClientRect().width),
      cw: Math.round(document.getElementById('priceChart').getBoundingClientRect().width),
    }));
    ok(m.radius !== '12px', '手機縮放列維持原膠囊樣式', m.radius);
    ok(m.zw <= m.cw, '手機縮放列不超出圖寬（無橫向溢出）', m.zw + ' / ' + m.cw);
    await ctx.close();
  }

  await br.close();

  console.log('\n結果：' + pass + ' 通過 / ' + fail + ' 失敗');
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
  }
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n[E2E 崩潰] ' + (e && e.stack ? e.stack : e));
  process.exit(2);
});
