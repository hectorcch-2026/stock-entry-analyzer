/* 縮放列版面穩定性契約（v1.0.73）
 * ================================
 *
 * 擋的是一個「看起來只是換行」、實際會讓整個頁面往下跳的回歸：
 *
 *   載入時圖表頭 96px → 第一次縮放 198px（+102px），
 *   下方所有內容連帶位移，文件總高 7080 → 7181。
 *   使用者只按了一下「放大」，畫面卻像被換了一頁。
 *
 * 根因：狀態文字（#zoomLabel / #zoomRange）初始是「—」，
 * 第一次縮放才填入「第 18–229 根 · 共 250 根」與日期區間。
 * 文字一出現 #zoomBar 就變寬，.chart-tools 這一行放不下 → 斷成兩列。
 *
 * 所以契約不是「文字別太長」，而是**列高與文字內容完全無關**。
 *
 * 為什麼要自己 mock 行情：
 * `tests/fixtures/README.md` 已經寫過這件事——依賴外部 API 的測試
 * 在離線環境是「跳過」而不是「失敗」，那種測試等於不存在。
 * 版面契約更是如此：它與今天的股價毫無關係，卻會因為連不到 Yahoo
 * 而整支紅掉。這裡用倉庫內的 fixtures 餵資料，斷言只落在幾何上。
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

/* 只 mock 個股頁科技分頁真正會打的端點。
 * 其餘一律回 404：如果哪天版面測試偷偷依賴了新端點，
 * 這裡會明確失敗，而不是靠「剛好連得到網路」蒙過去。 */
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
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          symbol: u.searchParams.get('symbol') || 'AAPL',
          interval: u.searchParams.get('interval') || '1d',
          range: u.searchParams.get('range') || '1y',
          bars: candles.length,
          candles,
        }),
      });
    }
    if (p === '/api/quote') {
      const syms = (u.searchParams.get('symbols') || 'AAPL').split(',').filter(Boolean);
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          quotes: syms.map((s) => ({ symbol: s, price: 200, changePct: 0.5, prevClose: 199, spark: [195, 198, 200, 202, 201, 205] })),
        }),
      });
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

async function openTech(br, viewport) {
  const ctx = await br.newContext({ viewport, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  await installMocks(p);
  await p.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForSelector('#tab-tech', { timeout: 60000 });
  await p.click('#tab-tech');
  await p.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return c && c.__geom && c.__geom.n > 0;
  }, { timeout: 60000 });
  await p.waitForTimeout(900);
  return { ctx, p, errs };
}

/* 量圖表頭與工具列幾何。head 是判準，tools 用來看斷列。 */
function measure(p) {
  return p.evaluate(() => {
    const h = (s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return Math.round(r.height);
    };
    const w = (s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      return Math.round(el.getBoundingClientRect().width);
    };
    return { head: h('.chart-head'), tools: h('.chart-tools'), zoomBar: w('#zoomBar') };
  });
}

/* 把狀態文字換成指定內容。這是本測試的核心手段：
 * 不去猜「資料什麼時候到」，直接控制文字的長短，
 * 就能斷言「列高與文字內容無關」。 */
function setLabels(p, label, range) {
  return p.evaluate(([a, b]) => {
    const l = document.getElementById('zoomLabel');
    const r = document.getElementById('zoomRange');
    if (l) l.textContent = a;
    if (r) r.textContent = b;
  }, [label, range]);
}

const TEXT = {
  empty: ['—', ''],
  short: ['第 1–60 根 · 共 60 根', '26/1/2 → 26/3/2'],
  // 2500 根母體下最長的真實字串：四位數不會再加千分位
  long: ['第 2441–2520 根 · 共 2520 根', '16/12/2 → 26/11/30'],
};

(async () => {
  const br = await chromium.launch();

  /* ═══════════════════════════════════════════════════════════
     A / B. 桌面：列高必須與文字長度無關
     ═══════════════════════════════════════════════════════════ */
  for (const vp of [{ w: 1440, h: 900 }, { w: 1024, h: 800 }]) {
    console.log(`\n[A/B] ${vp.w}×${vp.h} 圖表頭不隨狀態文字換行而變高`);
    const { ctx, p } = await openTech(br, { width: vp.w, height: vp.h });

    await setLabels(p, ...TEXT.empty);
    await p.waitForTimeout(120);
    const mEmpty = await measure(p);

    await setLabels(p, ...TEXT.short);
    await p.waitForTimeout(120);
    const mShort = await measure(p);

    await setLabels(p, ...TEXT.long);
    await p.waitForTimeout(120);
    const mLong = await measure(p);

    ok(mEmpty.head === mShort.head && mShort.head === mLong.head,
      '空字串／短字串／最長字串下圖表頭等高',
      `空 ${mEmpty.head}px／短 ${mShort.head}px／長 ${mLong.head}px`);

    ok(mEmpty.zoomBar === mLong.zoomBar,
      '#zoomBar 寬度也不隨文字變動（絕對定位不參與內在寬度）',
      `${mEmpty.zoomBar}px → ${mLong.zoomBar}px`);

    /* 102px 那次就是 .chart-tools 自己斷成兩列。
     * 只要它還是單列，head 就算穩定。 */
    ok(mLong.tools === mShort.tools,
      '.chart-tools 沒有斷成兩列',
      `${mShort.tools}px → ${mLong.tools}px`);

    /* 真的按一次縮放：這是使用者實際觸發的路徑，
     * 前面的手動填字只是把因果隔離出來。 */
    const before = await measure(p);
    await p.evaluate(() => document.getElementById('zoomIn').click());
    await p.waitForTimeout(600);
    await p.evaluate(() => document.getElementById('zoomIn').click());
    await p.waitForTimeout(600);
    const after = await measure(p);
    ok(after.head === before.head,
      '連續兩次縮放後圖表頭高度不變（真實點擊路徑）',
      `${before.head}px → ${after.head}px`);

    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     C. 桌面：最長的真實字串不能被省略號吃掉
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[C] 1440 最長的真實狀態文字完整可讀');
  {
    const { ctx, p } = await openTech(br, { width: 1440, height: 900 });
    await setLabels(p, ...TEXT.long);
    await p.waitForTimeout(150);
    const v = await p.evaluate(() => {
      const get = (id) => {
        const el = document.getElementById(id);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          text: el.textContent.trim(),
          scrollW: el.scrollWidth,
          clientW: el.clientWidth,
          h: Math.round(r.height),
          pos: getComputedStyle(el).position,
        };
      };
      const bar = document.getElementById('zoomBar').getBoundingClientRect();
      const lab = document.getElementById('zoomLabel').getBoundingClientRect();
      const rng = document.getElementById('zoomRange').getBoundingClientRect();
      return {
        label: get('zoomLabel'),
        range: get('zoomRange'),
        overflowing: lab.right > bar.right - 2 || rng.right > bar.right - 2,
        onOneRow: Math.abs(lab.top - rng.top) < 6,
      };
    });
    ok(v.label.scrollW <= v.label.clientW + 1, '「第 … 根 · 共 … 根」沒有被截斷',
      `${v.label.text}（scroll ${v.label.scrollW} / client ${v.label.clientW}）`);
    ok(v.range.scrollW <= v.range.clientW + 1, '日期區間沒有被截斷',
      `${v.range.text}（scroll ${v.range.scrollW} / client ${v.range.clientW}）`);
    ok(v.overflowing === false, '兩段文字都在膠囊內，沒有溢出邊界');
    ok(v.onOneRow === true, '兩段文字在同一橫帶上（不是各自換行）');
    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     D. 390：手機版維持現狀，桌面那組規則不准滲進來
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[D] 390×844 手機版維持現狀（桌面規則不生效）');
  {
    const { ctx, p } = await openTech(br, { width: 390, height: 844 });
    await setLabels(p, ...TEXT.long);
    await p.waitForTimeout(150);
    const v = await p.evaluate(() => {
      const bar = document.getElementById('zoomBar');
      const lab = document.getElementById('zoomLabel');
      const cs = getComputedStyle(bar);
      const ls = getComputedStyle(lab);
      const r = bar.getBoundingClientRect();
      return {
        labelPosition: ls.position,
        barPaddingBottom: cs.paddingBottom,
        barOverflowX: bar.scrollWidth > bar.clientWidth + 1,
        docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        barW: Math.round(r.width),
      };
    });
    /* 絕對定位與 22px 底帶是桌面專用的解法。
     * 手機原本就靠換行處理，讓它繼續換行才是「維持現狀」。 */
    ok(v.labelPosition === 'static', '手機上狀態文字仍在正常流向（未被絕對定位）', v.labelPosition);
    ok(parseFloat(v.barPaddingBottom) < 8, '手機上沒有多出桌面專用的 22px 底帶', v.barPaddingBottom);
    ok(v.docOverflowX === false, '手機版沒有水平溢出（390 寬不橫向捲動）');
    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     E. 首次載入就要同步縮放列（不能等使用者動一下才對）
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[E] 1440 首次載入的縮放列狀態');
  {
    const { ctx, p } = await openTech(br, { width: 1440, height: 900 });
    /* openTech 已經等到 __geom 且有資料，這裡不再額外等待 ——
     * 要驗的正是「資料到的那一刻 UI 就已經對了」。 */
    const v = await p.evaluate(() => {
      const b = (id) => {
        const el = document.getElementById(id);
        return el ? { disabled: el.disabled === true } : null;
      };
      return {
        label: document.getElementById('zoomLabel').textContent.trim(),
        range: document.getElementById('zoomRange').textContent.trim(),
        zoomIn: b('zoomIn'), zoomOut: b('zoomOut'),
        panLeft: b('panLeft'), panRight: b('panRight'), reset: b('zoomReset'),
        count: window.SA.state.view.count,
      };
    });
    /* 載入時是全幅（count=null 代表全部），標籤必須立即反映這件事。
     * 停在「—」等於告訴使用者「還不知道顯示了幾根」，但圖早就畫完了。 */
    ok(/^第 1–\d+ 根 · 共 \d+ 根$/.test(v.label), '載入後標籤立即顯示範圍（不是「—」）', v.label);
    ok(/\d+\/\d+\/\d+ → \d+\/\d+\/\d+/.test(v.range), '載入後日期區間已填入', v.range);
    /* 全幅狀態下這四顆本來就無事可做，卻長得可以按 ——
     * 使用者按了沒反應，只會得到「這功能壞了」的結論。 */
    ok(v.zoomOut && v.zoomOut.disabled === true, '全幅時「－」為停用（按了不會有反應）');
    ok(v.panLeft && v.panLeft.disabled === true, '全幅時「←」為停用');
    ok(v.panRight && v.panRight.disabled === true, '全幅時「→」為停用');
    ok(v.reset && v.reset.disabled === true, '全幅時「重置」為停用');
    ok(v.zoomIn && v.zoomIn.disabled === false, '「＋」可用（還有縮小空間）');
    await ctx.close();
  }

  await br.close();

  console.log('\n' + '='.repeat(52));
  console.log(`  縮放列版面穩定性：${pass} 通過 / ${fail} 失敗`);
  if (fail) {
    console.log('  失敗項目：');
    failures.forEach((f) => console.log('   · ' + f));
  }
  console.log('='.repeat(52));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n[E2E 崩潰]', e && e.stack ? e.stack : e);
  process.exit(2);
});
