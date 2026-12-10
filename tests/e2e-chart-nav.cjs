/* 全歷史迷你導覽條契約（v1.0.89 · 回饋「可以左右拖拉」）
 * ====================================================
 *
 * 擋的是兩類失敗，兩類都是**靜默**的：
 *
 *  ── ① 畫得出來但不能拖 ──────────────────────────────────────
 *     實作時真的踩到：導覽條加進 .chart-wrap 之後，wrap 的內容高度
 *     變成「主圖 100% + 導覽條 34px」，比容器多 34px。
 *     多出來的部分往下溢出，被下面 11px 的 .ck-splitter 蓋住。
 *
 *     症狀極具欺騙性：
 *       · 導覽條**看得見**（畫在溢出區，確實有渲染）
 *       · console **完全乾淨**
 *       · elementFromPoint 在帶狀中心回傳 SPAN.ck-splitter-t
 *       · pointerdown 一次都收不到 → 拖曳完全沒反應
 *
 *     只斷言「元素存在」「有畫出像素」是抓不到的 ——
 *     必須斷言「事件真的送達」與「拖曳後視窗真的變了」。
 *
 *  ── ② 帶狀與主圖不同步 ──────────────────────────────────────
 *     導覽條自己算一套 viewStart/viewCount，主圖另外算一套。
 *     兩邊若各自維護，滾輪縮放後帶狀會停在舊位置 ——
 *     使用者看到的是「導覽條在說謊」，而且不會有任何錯誤訊息。
 *     斷言方式：主圖滾輪縮放後，帶狀寬度必須跟著變。
 *
 * ── 為什麼用「帶狀寬度」而不是截圖比對 ──────────────────────
 * 截圖比對對 1px 的抗鋸齒差異敏感，卻對「帶狀沒更新」不敏感
 * （只要整體看起來差不多就過）。直接讀 canvas 像素找藍色把手，
 * 量的正是「帶狀現在佔多寬」這個語意本身。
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

/* 讀導覽條 canvas 中央那一列，找出藍色把手的左右邊界。
   帶狀 = rgba(47,111,237,.85) 的兩根 3px 直條 + 淡藍底。 */
function bandMetrics(page) {
  return page.evaluate(() => {
    const cv = document.getElementById('chartNav');
    if (!cv) return null;
    const ctx = cv.getContext('2d');
    const H = cv.height, W = cv.width;
    if (!W || !H) return { W: 0, H: 0 };
    const data = ctx.getImageData(0, Math.floor(H / 2), W, 1).data;
    let first = -1, last = -1;
    for (let x = 0; x < W; x++) {
      const r = data[x * 4], g = data[x * 4 + 1], b = data[x * 4 + 2], a = data[x * 4 + 3];
      if (a > 100 && b > 150 && r < 140) { if (first < 0) first = x; last = x; }
    }
    return { W, H, first, last, width: last >= 0 ? last - first : 0 };
  });
}

function geom(page) {
  return page.evaluate(() => {
    const c = document.getElementById('priceChart');
    const g = c && c.__geom;
    return g ? { start: g.viewStart, count: g.viewCount, total: g.fullLen } : null;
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

  /* ── 桌面 1528×742（使用者實測尺寸）────────────────────── */
  console.log('\n[導覽條] 1528×742');
  {
    const { ctx, p, errs } = await open(br, { width: 1528, height: 742 });

    const exists = await p.evaluate(() => !!document.getElementById('chartNav'));
    ok(exists, '導覽條 canvas 存在');

    const box = await p.evaluate(() => {
      const w = document.getElementById('chartNavWrap');
      if (!w) return null;
      const r = w.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    });
    ok(!!box && box.w > 200 && box.h >= 30,
      '導覽條有實際尺寸', box ? `${box.w}×${box.h}` : 'null');

    /* ⚠ 關鍵斷言：不能被 .ck-splitter 蓋住。
       這是實作時真正的 bug —— 導覽條往下溢出 34px，
       正好落在拉桿的位置，事件全部被拉桿吃掉。 */
    const covered = await p.evaluate((b) => {
      const cx = b.x + b.w / 2;
      const cy = b.y + b.h / 2;
      const at = document.elementFromPoint(cx, cy);
      const cv = document.getElementById('chartNav');
      return { tag: at ? at.tagName : null, id: at ? (at.id || '') : null,
        cls: at ? String(at.className || '') : null, isCanvas: at === cv };
    }, box);
    ok(covered.isCanvas,
      '導覽條沒有被其他元素蓋住（事件收得到）',
      `中心命中 ${covered.tag}${covered.id ? '#' + covered.id : ''}${covered.cls ? '.' + covered.cls.split(' ')[0] : ''}`);

    /* 先縮放，才有帶狀可拖 */
    await p.click('#zoomIn'); await p.waitForTimeout(350);
    await p.click('#zoomIn'); await p.waitForTimeout(800);

    const b0 = await bandMetrics(p);
    ok(b0 && b0.first >= 0 && b0.width > 20,
      '帶狀已畫出（找得到左右把手）', b0 ? `first=${b0.first} last=${b0.last} 寬=${b0.width}` : 'null');

    const g0 = await geom(p);
    ok(g0 && g0.count < g0.total, '已進入縮放狀態（有別於全幅）',
      g0 ? `count=${g0.count}/${g0.total}` : 'null');

    /* ① 拖帶狀中間 → 平移：count 不變、start 變小 */
    const cy = box.y + box.h / 2;
    const midX = (b0.first + b0.last) / 2;
    await p.mouse.move(box.x + midX, cy);
    await p.mouse.down();
    await p.mouse.move(box.x + midX - 120, cy, { steps: 10 });
    await p.mouse.up();
    await p.waitForTimeout(700);

    const g1 = await geom(p);
    ok(g1 && g1.start < g0.start && g1.count === g0.count,
      '拖帶狀中間 → 平移（count 不變、start 變小）',
      g1 ? `start ${g0.start} → ${g1.start}，count ${g0.count} → ${g1.count}` : 'null');

    /* ② 拖右把手 → 放大：count 變大 */
    const b1 = await bandMetrics(p);
    const dpr = await p.evaluate(() => window.devicePixelRatio || 1);
    const rhX = b1.last / dpr;
    await p.mouse.move(box.x + rhX - 1, cy);
    await p.mouse.down();
    await p.mouse.move(box.x + rhX + 90, cy, { steps: 10 });
    await p.mouse.up();
    await p.waitForTimeout(700);

    const g2 = await geom(p);
    ok(g2 && g2.count > g1.count,
      '拖右把手 → 縮放（count 變大）',
      g2 ? `count ${g1.count} → ${g2.count}` : 'null');

    /* ③ 主圖滾輪縮放 → 帶狀必須跟著變 */
    const before = await bandMetrics(p);
    const pc = await p.evaluate(() => {
      const r = document.getElementById('priceChart').getBoundingClientRect();
      return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    });
    await p.mouse.move(pc.cx, pc.cy);
    await p.mouse.wheel(0, -240);
    await p.waitForTimeout(900);
    const after = await bandMetrics(p);

    ok(after && before && after.width !== before.width,
      '主圖滾輪縮放後，帶狀寬度跟著變（單向同步有效）',
      `帶狀 ${before.width} → ${after ? after.width : 'null'}`);

    /* ④ 點空白處 → 置中跳轉 */
    const g3 = await geom(p);
    const b2 = await bandMetrics(p);
    /* 點最左邊（帶狀一定不在那裡） */
    await p.mouse.click(box.x + 6, cy);
    await p.waitForTimeout(700);
    const g4 = await geom(p);
    ok(g4 && g4.start !== g3.start,
      '點導覽條空白處 → 跳到該處',
      g4 ? `start ${g3.start} → ${g4.start}` : 'null');

    /* ⑤ 導覽條不得造成水平溢出 */
    const overflowX = await p.evaluate(() =>
      document.documentElement.scrollWidth > window.innerWidth + 1);
    ok(!overflowX, '導覽條沒有造成水平溢出');

    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');

    await ctx.close();
  }

  /* ── 其他桌面尺寸：只要存在且能拖就好 ───────────────────── */
  for (const vp of [{ w: 1440, h: 900 }, { w: 1366, h: 768 }, { w: 1181, h: 742 }]) {
    console.log(`\n[導覽條] ${vp.w}×${vp.h}`);
    const { ctx, p, errs } = await open(br, { width: vp.w, height: vp.h });

    const box = await p.evaluate(() => {
      const w = document.getElementById('chartNavWrap');
      if (!w) return null;
      const cs = getComputedStyle(w);
      const r = w.getBoundingClientRect();
      return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width),
        h: Math.round(r.height), display: cs.display };
    });
    ok(!!box && box.display !== 'none' && box.h >= 30,
      '導覽條可見且有高度', box ? `${box.w}×${box.h} (${box.display})` : 'null');

    const covered = await p.evaluate((b) => {
      const at = document.elementFromPoint(b.x + b.w / 2, b.y + b.h / 2);
      return at === document.getElementById('chartNav');
    }, box);
    ok(covered, '導覽條中心命中自己（沒被拉桿蓋住）');

    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');
    await ctx.close();
  }

  /* ── 手機 ≤820px：必須完全不出現 ────────────────────────── */
  for (const vp of [{ w: 820, h: 1180 }, { w: 390, h: 844 }]) {
    console.log(`\n[導覽條 · 手機] ${vp.w}×${vp.h}`);
    const { ctx, p, errs } = await open(br, { width: vp.w, height: vp.h });

    /* ⚠ 手機版預設停在「基本面」分頁，#panel-tech 是 display:none，
       所以 #priceChart 的寬高本來就是 0 —— 那不是壞掉。
       要量圖表就必須先切到技術頁（使用者的必經操作）。
       漏了這一步，下面那條「canvas > 200px」會永遠紅，
       而且紅的理由跟導覽條毫無關係。 */
    await p.evaluate(() => {
      const t = document.getElementById('tab-tech');
      if (t) t.click();
    });
    await p.waitForTimeout(1800);

    const m = await p.evaluate(() => {
      const w = document.getElementById('chartNavWrap');
      if (!w) return { display: 'missing', h: -1 };
      const cs = getComputedStyle(w);
      const r = w.getBoundingClientRect();
      return { display: cs.display, h: Math.round(r.height) };
    });
    ok(m.display === 'none' || m.h === 0,
      '導覽條完全隱藏（display:none，不佔高度）',
      `display=${m.display} height=${m.h}`);

    /* 不能只「看不見」—— 還不能佔位把下面的內容推走。
       visibility:hidden 就是這個錯：仍佔 34px。 */
    const canvasH = await p.evaluate(() => {
      const c = document.getElementById('priceChart');
      return c ? Math.round(c.getBoundingClientRect().height) : 0;
    });
    ok(canvasH > 200, '主圖高度未受影響（導覽條沒佔位）', `canvas ${canvasH}px`);

    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');
    await ctx.close();
  }

  await br.close();

  console.log('\n' + '='.repeat(52));
  console.log(`  導覽條契約：${pass} 通過 / ${fail} 失敗`);
  if (fail) { console.log('  失敗項：'); failures.forEach((f) => console.log('    · ' + f)); }
  console.log('='.repeat(52));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('[E2E 崩潰]', e && e.stack ? e.stack : e);
  process.exit(1);
});
