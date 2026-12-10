/* 圖例位置契約（v1.0.90 · 回饋 #12 / #15 / #17）
 * ================================================
 *
 * 擋的是「修好又被後來的重構弄回去」這類回歸。
 *
 * ── 背景 ────────────────────────────────────────────────────
 *   #12（v1.0.80 修過）：「圖例應該放到價格走勢和技術位互動圖表中」
 *   #15／#17：「這個圖層會擋住我視線」「放到標題那裡去，不要擋著我看」
 *
 *   v1.0.75 建立看盤工作台時，cockpit.js 的 noteIds 清單把
 *   #chartLegend 跟 trendStats / peakStats 這些「統計類」節點
 *   一起搬進下艙。於是：
 *     · 圖例確實回到使用者抱怨的位置（下艙，要往下捲）
 *     · console 完全乾淨 —— 節點存在、有內容、只是不在要求的地方
 *     · CSS 裡那條 `.chart-wrap .chart-legend{position:absolute}`
 *       變成永不生效的死規則，而且沒有任何警告
 *
 *   這是本專案最典型的失敗型態：DOM 還在、文字還在、沒有錯誤，
 *   只有「相對於其他元素的位置」錯了。所以契約必須量幾何。
 *
 * ── 三條同時成立才算通過 ────────────────────────────────────
 *   ① 圖例在 .chart-wrap 內       → 滿足 #12「放進互動圖表」
 *   ② 圖例與畫布不重疊           → 滿足 #15／#17「不要擋視線」
 *   ③ 圖例全部項目可見、未被裁切   → 「搬進去了但被裁掉」也是壞的
 *
 *   ② 特別容易做錯：最直覺的實作是 position:absolute 疊在畫布左下角，
 *   那確實「在圖表裡」，但 723×18px 的圖例疊在 1041×219px 的畫布上
 *   就是 #15 抱怨的遮擋。所以我們改成放在畫布下方、與導覽條同列。
 */
'use strict';

const { chromium } = require('playwright');
const ANALYZE_FIXTURE = require('./fixtures/analyze-aapl.json');

const BASE = process.env.BASE || 'http://127.0.0.1:5177';

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass += 1;
    console.log('  ✓ ' + name + (detail ? ' — ' + detail : ''));
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}

function makeAnalyze(sym) {
  const d = JSON.parse(JSON.stringify(ANALYZE_FIXTURE));
  d.symbol = sym;
  if (d.meta) { d.meta.symbol = sym; d.meta.name = sym + ' Corp.'; d.meta.shortName = sym; }
  return d;
}

async function installMocks(page) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p === '/api/health') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, uptimeSec: 60 }) });
    }
    if (p === '/api/analyze') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeAnalyze(u.searchParams.get('symbol') || 'AAPL')) });
    }
    if (p === '/api/kline') {
      const candles = (ANALYZE_FIXTURE.series && ANALYZE_FIXTURE.series.daily) || [];
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, symbol: u.searchParams.get('symbol') || 'AAPL',
          interval: u.searchParams.get('interval') || '1d', range: u.searchParams.get('range') || '1y',
          bars: candles.length, candles }) });
    }
    if (p === '/api/quote') {
      const syms = (u.searchParams.get('symbols') || 'AAPL').split(',').filter(Boolean);
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, quotes: syms.map((s) => ({ symbol: s, price: 200, changePct: 0.5, prevClose: 199, spark: [195, 198, 200, 202, 201, 205] })) }) });
    }
    if (p === '/api/pulse') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, avgScore: 6.8, grade: '中性偏多', items: [] }) });
    }
    if (p === '/api/range-analysis') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, analyzeOk: true, narrative: { sections: [] } }) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }) });
  });
}

function measure(page) {
  return page.evaluate(() => {
    const rect = (sel) => {
      const e = document.querySelector(sel);
      if (!e) return null;
      const b = e.getBoundingClientRect();
      return { l: b.left, r: b.right, t: b.top, b: b.bottom, w: b.width, h: b.height };
    };
    const overlaps = (a, b) => (a && b)
      ? !(a.b <= b.t || b.b <= a.t || a.r <= b.l || b.r <= a.l)
      : null;

    const lg = document.getElementById('chartLegend');
    const wrap = document.querySelector('.chart-wrap');
    const nav = document.getElementById('chartNav');
    const navWrap = document.getElementById('chartNavWrap');
    const dock = document.getElementById('cockpitDock');

    const lr = rect('#chartLegend');
    const cr = rect('#priceChart');
    const nr = rect('#chartNav');
    const wr = rect('.chart-wrap');

    return {
      legendExists: !!lg,
      legendInWrap: !!(lg && wrap && wrap.contains(lg)),
      legendInDock: !!(lg && dock && dock.contains(lg)),
      legendInNotes: !!document.querySelector('#ckNotesBody #chartLegend'),
      /* 中間帶（821–1180px）工作台不啟動，是這次漏測的那一段 */
      isCockpit: document.body.classList.contains('is-cockpit'),
      legendPos: lg ? getComputedStyle(lg).position : 'none',
      legend: lr, canvas: cr, nav: nr, wrap: wr,
      legendOverlapsCanvas: overlaps(lr, cr),
      legendOverlapsNav: overlaps(lr, nr),
      /* 「看不見」也算失敗：display:none 或 0 高度 */
      legendVisible: !!(lg && getComputedStyle(lg).display !== 'none'
        && lr && lr.w > 0 && lr.h > 0),
      /* 搬進去但內容被裁掉，同樣是壞的 */
      legendClipped: !!(lg && lg.scrollHeight > lg.clientHeight + 1),
      legendItemCount: lg ? lg.children.length : 0,
      legendText: lg ? String(lg.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120) : '',
      canvasH: cr ? Math.round(cr.h) : 0,
      navVisible: !!(nav && navWrap && getComputedStyle(navWrap).display !== 'none'),
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
}

async function open(br, viewport) {
  const ctx = await br.newContext({ viewport, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/i.test(m.text())) errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  await installMocks(p);
  await p.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return c && c.__geom && c.__geom.n > 0;
  }, { timeout: 60000 });
  await p.waitForTimeout(900);
  return { ctx, p, errs };
}

(async () => {
  const br = await chromium.launch();

  for (const vp of [{ w: 1528, h: 742 }, { w: 1440, h: 900 }, { w: 1366, h: 768 }, { w: 1181, h: 742 }]) {
    console.log(`\n[圖例位置] ${vp.w}×${vp.h}`);
    const { ctx, p, errs } = await open(br, { width: vp.w, height: vp.h });
    const m = await measure(p);

    ok(m.legendExists && m.legendVisible,
      '圖例存在且可見', m.legend ? `${Math.round(m.legend.w)}×${Math.round(m.legend.h)}` : 'null');

    /* ① #12：必須在互動圖表內，而不是下艙 */
    ok(m.legendInWrap && !m.legendInDock,
      '圖例在互動圖表的容器內（不是下艙）',
      m.legendInDock ? '仍在下艙 #cockpitDock' : 'in .chart-wrap');
    ok(!m.legendInNotes, '圖例不在下艙的說明卡裡', m.legendInNotes ? '#ckNotesBody' : 'ok');

    /* ② #15／#17：不得與畫布或導覽條重疊 */
    ok(m.legendOverlapsCanvas === false,
      '圖例不與 K 線畫布重疊（不擋視線）',
      m.legendOverlapsCanvas ? '與 #priceChart 重疊' : '無重疊');
    ok(m.legendOverlapsNav === false,
      '圖例不與導覽條重疊',
      m.legendOverlapsNav ? '與 #chartNav 重疊' : '無重疊');

    /* ③ 搬進去了但要完整可見 */
    ok(!m.legendClipped,
      '圖例內容未被裁切',
      m.legendClipped ? 'scrollHeight > clientHeight' : `${m.legendItemCount} 項完整`);
    ok(m.legendItemCount >= 4,
      '圖例有實際項目（不是空殼假綠）',
      `${m.legendItemCount} 項：${m.legendText.slice(0, 60)}`);

    /* 版面不得因此被撐爆 */
    ok(m.canvasH >= 130,
      '畫布仍高於可讀下限 130px', `${m.canvasH}px`);
    ok(!m.overflowX, '無水平溢出');

    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');

    await ctx.close();
  }

  /* ── 821–1180px：工作台**不啟動**，但圖例同樣不得壓在導覽條上 ────
     這一段是我自己在 v1.0.90 製造出來的 bug，第一輪完全沒測到。

     cockpit 在 min-width:1181px 才啟動，所以 821–1180px 仍是
     「桌面版 + 舊的 position:absolute; bottom:4px」。舊規則在只有
     畫布的 .chart-wrap 裡貼的是畫布左下角；我把 34px 導覽條放進
     同一個容器後，它貼的就是導覽條。實測（未修前）：
       1180px legend y1305–1326  nav y1296–1330
       1100px legend y1380–1421  nav y1391–1425
       1000px y1369–1411 / 1381–1415   900px y1501–1542 / 1512–1546
       821px  y1501–1542 / 1512–1546
     五個寬度全中，而 console 乾淨、沒有任何既有斷言會紅 ——
     導覽條只是被蓋住，它仍然「存在、有尺寸、有畫出像素」。

     ⚠ 為什麼漏掉：我只測了 1181／1366／1440／1528（工作台開）
       和 390／820（手機），剛好空出中間這段。
       「只在某個寬度區間壞掉」的 bug，看頭尾兩種狀態看不出來。 */
  for (const w of [1180, 1100, 1000, 900, 821]) {
    console.log(`\n[圖例位置 · 中間帶] ${w}×900`);
    const { ctx, p, errs } = await open(br, { width: w, height: 900 });
    await p.evaluate(() => {
      const t = document.getElementById('tab-tech');
      if (t) t.click();
    });
    await p.waitForTimeout(1500);

    const m = await measure(p);
    ok(m.isCockpit === false, '此寬度下工作台確實未啟動（前提正確）',
      m.isCockpit ? '工作台有開，這一段測不到' : 'cockpit off');
    ok(m.legendPos === 'static',
      '圖例已脫離絕對定位', 'position=' + m.legendPos);
    ok(m.legendOverlapsNav === false,
      '圖例不壓在導覽條上（v1.0.90 迴歸）',
      m.legendOverlapsNav ? `與 #chartNav 重疊 nav y${Math.round(m.nav.t)}–${Math.round(m.nav.b)}` : '無重疊');
    ok(m.legendOverlapsCanvas === false,
      '圖例不壓在畫布上', m.legendOverlapsCanvas ? '與 #priceChart 重疊' : '無重疊');
    ok(m.legendItemCount >= 4, '圖例有實際項目', `${m.legendItemCount} 項`);
    ok(m.navVisible && m.nav && m.nav.h >= 30,
      '導覽條仍存在且有可拖的高度', m.nav ? `${Math.round(m.nav.w)}×${Math.round(m.nav.h)}` : 'null');
    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');
    await ctx.close();
  }

  /* ── 圖例上那四個 MA 是可按鈕（回饋 #28），必須真的按得動 ────────
     這是另一個「幾何全對但功能死了」的失敗型態：
     app.js 的 bindLegendMa() 用事件委派，監聽器掛在 #chartLegend
     本身。父層只要 pointer-events:none，點擊就穿透到 .chart-foot，
     監聽器永遠收不到 —— 圖例看起來是可按鈕（cursor:pointer 還在、
     灰階樣式還在），按下去毫無反應，console 一句話都不說。

     我第一次把舊絕對定位規則的 pointer-events:none 一起抄了過來，
     實測 1440px 八個項目全是 MISS、top=DIV.chart-foot。
     所以這條不能只斷言「有沒有 pointer-events:auto」，要斷言
     「點下去狀態真的變了」。 */
  for (const w of [{ w: 1528, h: 742 }, { w: 1180, h: 900 }, { w: 1000, h: 900 }]) {
    console.log(`\n[圖例可操作性] ${w.w}×${w.h}`);
    const { ctx, p, errs } = await open(br, { width: w.w, height: w.h });
    await p.evaluate(() => {
      const t = document.getElementById('tab-tech');
      if (t) t.click();
    });
    await p.waitForTimeout(1500);

    const probe = await p.evaluate(() => {
      const lg = document.getElementById('chartLegend');
      const ms = lg ? lg.querySelectorAll('[data-ma]') : [];
      if (!ms.length) return { count: 0 };
      const el = ms[0];
      /* elementFromPoint 只認視窗內座標：中間帶的圖例在 y≈1390，
         視窗只有 900，不捲進來量到的是 null，會誤判成「點不到」。 */
      lg.scrollIntoView({ block: 'center' });
      const b = el.getBoundingClientRect();
      const hit = document.elementFromPoint(
        Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2));
      return {
        count: ms.length,
        selfHit: !!(hit && (hit === el || el.contains(hit) || el.contains(hit.parentNode))),
        hitTag: hit ? hit.tagName + '.' + (hit.className || '') : 'null',
        pe: getComputedStyle(lg).pointerEvents,
        before: el.className,
      };
    });

    ok(probe.count >= 4, '圖例上有均線開關（回饋 #28）', `${probe.count} 個 [data-ma]`);
    ok(probe.selfHit === true,
      '均線開關的點擊命中自己（不會被容器吃掉）',
      probe.selfHit ? 'hit=' + probe.hitTag : 'hit=' + probe.hitTag + ' pe=' + probe.pe);

    if (probe.selfHit) {
      await p.click('#chartLegend [data-ma]', { timeout: 5000 }).catch(() => {});
      await p.waitForTimeout(700);
      const after = await p.evaluate(() => {
        const el = document.querySelector('#chartLegend [data-ma]');
        return el ? el.className : null;
      });
      ok(after !== probe.before,
        '點擊均線圖例真的切換了狀態（不是空按鈕）',
        `"${probe.before}" → "${after}"`);
    } else {
      ok(false, '點擊均線圖例真的切換了狀態（不是空按鈕）', '命中判定失敗，跳過');
    }

    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');
    await ctx.close();
  }

  /* ── 手機：圖例必須是畫布下方的獨立區塊，不得疊在 K 線上 ──
     （這條從 v1.0.80 就在，這裡一起守，避免這次改版把它弄壞） */
  console.log('\n[圖例位置 · 手機] 390×844');
  {
    const { ctx, p, errs } = await open(br, { width: 390, height: 844 });
    await p.evaluate(() => {
      const t = document.getElementById('tab-tech');
      if (t) t.click();
    });
    await p.waitForTimeout(1800);

    const m = await measure(p);
    ok(m.legendVisible, '手機上圖例仍可見', m.legend ? `${Math.round(m.legend.w)}×${Math.round(m.legend.h)}` : 'null');
    ok(m.legendOverlapsCanvas === false,
      '手機上圖例不覆蓋 K 線',
      m.legendOverlapsCanvas ? '與畫布重疊' : '在畫布下方');
    ok(m.canvasH > 200, '手機主圖高度不受影響', `${m.canvasH}px`);
    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');
    await ctx.close();
  }

  await br.close();

  console.log('\n' + '='.repeat(52));
  console.log(`  圖例位置契約：${pass} 通過 / ${fail} 失敗`);
  if (fail) { console.log('  失敗項：'); failures.forEach((f) => console.log('    · ' + f)); }
  console.log('='.repeat(52));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('[E2E 崩潰]', e && e.stack ? e.stack : e);
  process.exit(1);
});
