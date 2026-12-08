#!/usr/bin/env node
'use strict';

/**
 * Stage 2 綜合回歸測試（Playwright + 新啟動伺服器）
 * ============================================================
 * 覆蓋 SPEC.md Milestone M5 全部端到端契約（100% 離線可跑）：
 *   A. 1H 小時線區域分析保護：拖曳不發 /api/range-analysis（0 次 400），#raStatus 顯示阻擋說明
 *   B. 路由感知 .workbench 幾何：1280x800 下 #/screen 與 #/home 隱藏右欄且中欄 > 700px；
 *      1440x900 下 / (predict) 維持 3 欄
 *   C. 手機/平板 sticky 與 z-index：880x800 與 390x844 捲動後 .topbar 不遮擋標籤列；
 *      .ra-panel.is-bottom z-index > .rail-toggle z-index
 *   D. #priceChart 離屏靜態緩衝＋縮放單指點按：40 次 hover 零 cv.width 重設、零 #chartLegend 重寫、
 *      平均 hover < 10ms；放大後單指 tap 觸發 hoverIndex
 *   E. 委員會新聞上下文整合：NewsAi.lastSides() 有資料且 #panel-news 隱藏時，
 *      collectQuantContext().news.loaded === true
 *   F. 跨模組工作流：
 *      - home.js 快速連點 klineSeq 防覆寫 + #hcExpand 開啟 #homeChartOverlay
 *      - macro.js 切換頁再回 #/macro 保留原分頁
 *      - vcp.js 候選連結 .vcp-sym-link
 *      - #/watch #wtAddForm 直接新增標的
 *      - server.js 對 Accept-Encoding: gzip 回傳 Content-Encoding: gzip + ETag（含 304 / HEAD）
 */

const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const ANALYZE_FIXTURE = require(path.join(ROOT, 'tests/fixtures/analyze-aapl.json'));
const FRESH_PORT = Number(process.env.STAGE2_PORT || 5329);
const EXPLICIT_BASE = process.env.BASE_URL || '';
const IS_REMOTE = /^https?:\/\/(?!(?:127\.0\.0\.1|localhost)(?::\d+)?)/i.test(EXPLICIT_BASE);

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitUp(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return true;
    } catch { /* retry */ }
    await sleep(250);
  }
  throw new Error(`本機伺服器在 ${timeoutMs / 1000}s 內未就緒（port ${port}）`);
}

function startFreshServer(port) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), ENABLE_INPROCESS_CRON: '0' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  return child;
}

function buildHourlyCandles(count = 145) {
  const out = [];
  const end = Date.UTC(2026, 11, 4, 20, 0, 0);
  let p = 350;
  for (let i = count - 1; i >= 0; i--) {
    const t = end - i * 3600 * 1000;
    const o = +(p + Math.sin(i / 5) * 0.6).toFixed(2);
    const c = +(o + Math.cos(i / 4) * 0.8).toFixed(2);
    const h = +(Math.max(o, c) + 0.7).toFixed(2);
    const l = +(Math.min(o, c) - 0.7).toFixed(2);
    out.push({ t, o, h, l, c, v: 420000 + (i % 7) * 25000 });
    p = c;
  }
  return out;
}

function makeAnalyzePayload(sym) {
  const d = JSON.parse(JSON.stringify(ANALYZE_FIXTURE));
  const s = String(sym || 'AAPL').toUpperCase();
  d.symbol = s;
  if (d.meta) {
    d.meta.symbol = s;
    d.meta.name = `${s} Corp.`;
    d.meta.shortName = s;
  }
  return d;
}

function makePulsePayload() {
  return {
    ok: true,
    avgScore: 6.8,
    grade: '中性偏多',
    items: [
      { key: 'ES', label: 'S&P 500 期指', price: 6050.25, changePct: 0.42, score: 7.2, ok: true },
      { key: 'NQ', label: 'Nasdaq 100 期指', price: 21420.5, changePct: 0.68, score: 7.8, ok: true },
      { key: 'YM', label: '道瓊期指', price: 44810.0, changePct: 0.15, score: 6.1, ok: true },
      { key: 'SOX', label: '費城半導體', price: 5120.4, changePct: 0.91, score: 7.4, ok: true },
      { key: 'VIX', label: '恐慌指數', price: 14.25, changePct: -2.1, score: 5.5, ok: true },
    ],
  };
}

function httpGetRaw(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  let spawned = null;
  const needFresh = !EXPLICIT_BASE || !IS_REMOTE;
  if (needFresh) {
    spawned = startFreshServer(FRESH_PORT);
    await waitUp(FRESH_PORT);
  }
  const BASE = EXPLICIT_BASE ? EXPLICIT_BASE.replace(/\/$/, '') : `http://127.0.0.1:${FRESH_PORT}`;
  const SERVER_TEST_BASE = IS_REMOTE ? BASE : `http://127.0.0.1:${FRESH_PORT}`;

  const browser = await chromium.launch();

  /* 共用狀態供各段測試檢驗 */
  let rangeAnalysisRequests = [];
  let klineDelays = {};
  let screenMockRows = [];
  let watchlistRows = [
    { symbol: 'AAPL', name: 'Apple Inc.', addedAt: '2026-12-01', source: 'manual' },
    { symbol: 'MSFT', name: 'Microsoft Corp.', addedAt: '2026-12-02', source: 'manual' },
  ];

  async function installApiMocks(page) {
    await page.route('**/api/**', async (route) => {
      const req = route.request();
      const u = new URL(req.url());
      const p = u.pathname;
      const method = req.method();

      if (p === '/api/health') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, uptimeSec: 60 }) });
      }
      if (p === '/api/pulse') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makePulsePayload()) });
      }
      if (p === '/api/quote') {
        const syms = (u.searchParams.get('symbols') || '').split(',').filter(Boolean);
        const quotes = syms.map((s, i) => ({
          symbol: s,
          price: 200 + i * 25,
          changePct: 0.85 - i * 0.3,
          spark: [195, 198, 200, 202, 201, 205],
        }));
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, quotes }) });
      }
      if (p === '/api/watchlist') {
        if (method === 'GET') {
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, items: watchlistRows }) });
        }
        if (method === 'POST') {
          const body = JSON.parse(req.postData() || '{}');
          const sym = String(body.symbol || '').trim().toUpperCase();
          let item = watchlistRows.find((x) => x.symbol === sym);
          if (sym && !item) {
            item = { symbol: sym, name: `${sym} Corp.`, addedAt: '2026-12-05', source: body.source || 'manual' };
            watchlistRows.push(item);
          }
          return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, item, items: watchlistRows }) });
        }
      }
      if (p === '/api/analyze') {
        const sym = u.searchParams.get('symbol') || 'AAPL';
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeAnalyzePayload(sym)) });
      }
      if (p === '/api/kline') {
        const sym = (u.searchParams.get('symbol') || 'AAPL').toUpperCase();
        const iv = u.searchParams.get('interval') || '1d';
        const range = u.searchParams.get('range') || '1y';
        const delay = klineDelays[sym] || 0;
        if (delay) await sleep(delay);
        const candles = iv === '1h' ? buildHourlyCandles(145) : ANALYZE_FIXTURE.series.daily.slice();
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, symbol: sym, interval: iv, range, bars: candles.length, candles }),
        });
      }
      if (p === '/api/range-analysis') {
        rangeAnalysisRequests.push(u.search);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, analyzeOk: true, narrative: { sections: [] } }) });
      }
      if (p === '/api/stock-news-ai') {
        const sym = (u.searchParams.get('symbol') || 'AAPL').toUpperCase();
        const nowIso = new Date().toISOString();
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            symbol: sym,
            generatedAt: nowIso,
            priceContextAvailable: true,
            news: {
              count: 1,
              totalBeforeLimit: 1,
              tiers: { tier1: 1 },
              window: { days: 7, from: nowIso, to: nowIso },
              items: [{ index: 1, title: `${sym} news item`, publisher: 'Bloomberg', ageText: '1h', tier: 1, tierShort: 'T1', link: 'https://example.com/n1', excerpt: 'Stable demand.' }],
            },
            ai: {
              mode: 'rule',
              sentiment: 'positive',
              score: 0.35,
              confidence: 'medium',
              summary: `${sym} 服務與 AI 動能支撐基本面。`,
              keyEvents: [{ event: 'AI 功能落地', impact: 'positive', horizon: 'medium' }],
              priceImpact: { direction: 'up', magnitude: 'moderate', alreadyPricedIn: 'partially', reasoning: '部分反映於股價。' },
              drivers: [{ factor: '服務動能', weight: 1, direction: 'positive' }],
            },
            sides: {
              mode: 'rule',
              sentiment: 'positive',
              focus: `${sym} AI 與服務成長`,
              bull: [{ text: '服務毛利韌性支撐盈利。', refs: [1] }],
              bear: [{ text: '估值位處高檔區間。', refs: [1] }],
              financial: { read: '現金流充沛。' },
              financialFacts: { available: false, facts: [] },
            },
            provenance: { sources: [{ name: 'Yahoo', count: 1 }], publishers: [{ name: 'Bloomberg', tier: 1, count: 1 }], generatedAt: nowIso, hantOk: true },
          }),
        });
      }
      if (p === '/api/vcp-pool') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            state: 'ready',
            dateKey: '2026-12-03',
            universe: 500,
            evaluated: 495,
            elapsedMs: 1200,
            candidates: [
              {
                symbol: 'NVDA',
                close: 142.5,
                rankScore: 84,
                hardFilters: [
                  { key: 'gapPct', value: 0.036, pass: true },
                  { key: 'rvol', value: 2.35, pass: true },
                  { key: 'clv', value: 0.88, pass: true },
                  { key: 'bbwPct', value: 0.09, pass: true },
                ],
              },
            ],
            rejectedCounts: { gapPct: 470, rvol: 465, clv: 290, bbwPct: 375 },
          }),
        });
      }
      if (p === '/api/macro') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            generatedAt: new Date().toISOString(),
            status: { degraded: false, unavailableKeys: [] },
            series: [],
            fomc: null,
            limitations: [],
            interpretation: null,
          }),
        });
      }
      if (p === '/api/news/digest') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            narrative: '美股今日由大型科技與半導體領漲，市場情緒維持中性偏多。',
            topics: [{ title: 'AI 資本支出延續', summary: '雲端巨頭維持高強度算力採購。', symbols: ['NVDA', 'AAPL'] }],
            generatedAt: new Date().toISOString(),
          }),
        });
      }
      if (p === '/api/index-confluence') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ok: true, rows: [], items: [] }),
        });
      }
      if (p === '/api/market-thermometer') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true, available: true, temperature: 'warm', label: '中性', tone: 'neutral',
            riskPct: 1, riskMultiplier: 1, headwindCount: 0, tailwindCount: 2, neutralCount: 1,
            availableCount: 3, factors: [], summary: '多數指標平穩',
          }),
        });
      }
      if (p === '/api/picks') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, rows: [], picks: [], stats: {} }) });
      }
      if (p === '/api/screen') {
        const rows = screenMockRows.slice();
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            rows,
            stats: {
              pool: 500,
              checked: 500,
              passed: rows.length,
              returned: rows.length,
              elapsedMs: 120,
            },
          }),
        });
      }
      if (p === '/api/screen/meta') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            pool: { total: 500, chinaAdr: { included: false, count: 0 } },
            defaults: { market: 'us', minScore: 55, maxDistAtr: 3, minPrice: 1, maxAtrPct: 12, limit: 30 },
          }),
        });
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
    });
  }

  try {
    /* ============================================================
       A. 1H 小時線區域分析保護
       ============================================================ */
    console.log('\nA. 1H 小時線區域分析保護');
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
      const page = await ctx.newPage();
      await installApiMocks(page);
      rangeAnalysisRequests = [];

      await page.goto(`${BASE}/#/stock/AAPL`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#result:not([hidden])', { timeout: 30000 });
      await page.click('#tab-tech');
      await page.waitForFunction(() => {
        const cv = document.getElementById('priceChart');
        return cv && cv.__geom && cv.__geom.n > 0;
      }, { timeout: 30000 });

      await page.click('.tf-btn[data-tf="hour"]');
      await page.waitForFunction(() => window.SA && SA.state && SA.state.tf === 'hour'
        && document.getElementById('priceChart').__geom
        && document.getElementById('priceChart').__geom.n === 145, { timeout: 30000 });

      /* 確認工具開啟後在圖上實際拖曳 */
      await page.evaluate(() => {
        if (window.SA && SA.rangeAnalysis && typeof SA.rangeAnalysis.setTool === 'function') {
          SA.rangeAnalysis.setTool(true);
        }
        document.getElementById('priceChart').scrollIntoView({ block: 'center' });
      });
      await page.waitForTimeout(200);

      const box = await page.locator('#priceChart').boundingBox();
      await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.5);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.5, { steps: 6 });
      await page.mouse.up();
      await page.waitForTimeout(400);

      const statusText = await page.locator('#raStatus').innerText();
      ok(rangeAnalysisRequests.length === 0,
        '1H 模式下拖曳不發送 /api/range-analysis（0 次 400 BAD_RANGE）',
        `requests=${rangeAnalysisRequests.length}`);
      ok(/小時線|不支援|日線/.test(statusText),
        '#raStatus 顯示清楚的阻擋提示',
        statusText.trim());
      await ctx.close();
    }

    /* ============================================================
       B. 路由感知 .workbench 幾何
       ============================================================ */
    console.log('\nB. 路由感知 .workbench 幾何');
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
      const page = await ctx.newPage();
      await installApiMocks(page);

      for (const route of ['#/screen', '#/home']) {
        await page.goto(`${BASE}/${route}`, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(600);
        const geo = await page.evaluate(() => {
          const right = document.getElementById('railRight');
          const center = document.getElementById('railCenter');
          const csRight = getComputedStyle(right);
          return {
            rightHidden: right.hidden || csRight.display === 'none' || right.getBoundingClientRect().width === 0,
            centerW: Math.round(center.getBoundingClientRect().width),
          };
        });
        ok(geo.rightHidden, `1280×800 ${route} 隱藏 #railRight`);
        ok(geo.centerW > 700, `1280×800 ${route} #railCenter 寬度 > 700px`, `${geo.centerW}px`);
      }

      await page.setViewportSize({ width: 1440, height: 900 });
      /*
       * 這一段測的是「看盤工作台（predict）」維持三欄 —— 見下面斷言
       * 自己的訊息就寫著 `(predict)`。
       *
       * 原本用裸路徑 `/`，那是靠「空 hash 的預設路由＝predict」這個
       * 巧合才成立的。P2 把預設路由改成 home 之後，裸路徑進的是主頁，
       * 而主頁在 pulse.js 的 HIDE_RIGHT_RAIL_ROUTES 裡（右欄本來就該
       * 收起來），waitForFunction 等不到 is-rail-right-on 就超時。
       *
       * 所以這裡要修的是位址、不是程式：把作者原本的意圖明寫出來。
       */
      await page.goto(`${BASE}/#/predict`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => {
        const wb = document.getElementById('workbench');
        return wb && wb.classList.contains('is-rail-right-on');
      }, { timeout: 20000 });
      const predGeo = await page.evaluate(() => {
        const wb = document.getElementById('workbench');
        const right = document.getElementById('railRight');
        return {
          cols: getComputedStyle(wb).gridTemplateColumns.split(/\s+/).length,
          rightW: Math.round(right.getBoundingClientRect().width),
        };
      });
      ok(predGeo.cols === 3 && predGeo.rightW > 0,
        '1440×900 / (predict) 維持 3 欄且 #railRight 可見',
        `cols=${predGeo.cols} rightW=${predGeo.rightW}px`);
      await ctx.close();
    }

    /* ============================================================
       C. 手機/平板 sticky 碰撞與 z-index
       ============================================================ */
    console.log('\nC. 手機/平板 sticky 碰撞與 z-index');
    {
      for (const vp of [{ width: 880, height: 800 }, { width: 390, height: 844 }]) {
        const ctx = await browser.newContext({ viewport: vp, hasTouch: vp.width < 500, serviceWorkers: 'block' });
        const page = await ctx.newPage();
        await installApiMocks(page);

        await page.goto(`${BASE}/#/stock/AAPL`, { waitUntil: 'domcontentloaded' });
        await page.waitForSelector('#result:not([hidden])', { timeout: 30000 });
        await page.waitForTimeout(500);
        await page.evaluate(() => window.scrollTo(0, 600));
        await page.waitForTimeout(250);

        const st = await page.evaluate(() => {
          const tb = document.querySelector('.topbar').getBoundingClientRect();
          const checkEl = (sel) => {
            const el = document.querySelector(sel);
            if (!el || el.hidden) return { ok: true, pos: 'hidden' };
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            const overlapsFixed = (cs.position === 'sticky' || cs.position === 'fixed')
              && r.height > 0 && r.top < tb.bottom - 1 && r.bottom > tb.top + 1;
            return { ok: !overlapsFixed, pos: cs.position, top: Math.round(r.top), tbBottom: Math.round(tb.bottom) };
          };
          const ra = document.getElementById('raPanel');
          const toggle = document.querySelector('.rail-toggle');
          let zCheck = null;
          if (ra && toggle) {
            ra.classList.add('is-bottom');
            ra.hidden = false;
            zCheck = {
              raZ: parseInt(getComputedStyle(ra).zIndex, 10) || 0,
              toggleZ: parseInt(getComputedStyle(toggle).zIndex, 10) || 0,
            };
            ra.hidden = true;
          }
          return {
            pulse: checkEl('#pulseBar'),
            subTabs: checkEl('.sub-tabs'),
            subAnchors: checkEl('.sub-anchors'),
            zCheck,
          };
        });

        ok(st.pulse.ok && st.subTabs.ok && st.subAnchors.ok,
          `${vp.width}×${vp.height} 捲動後 .topbar 不重疊 #pulseBar / .sub-tabs / .sub-anchors`,
          `pulse=${st.pulse.pos} tabs=${st.subTabs.pos} anchors=${st.subAnchors.pos}`);
        if (vp.width === 390 && st.zCheck) {
          ok(st.zCheck.raZ > st.zCheck.toggleZ,
            '390×844 下 .ra-panel.is-bottom z-index 高於 .rail-toggle',
            `ra=${st.zCheck.raZ} vs toggle=${st.zCheck.toggleZ}`);
        }
        await ctx.close();
      }
    }

    /* ============================================================
       D. #priceChart 離屏緩衝＋縮放後單指 tap
       ============================================================ */
    console.log('\nD. #priceChart 離屏緩衝與縮放單指 tap');
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, hasTouch: true, serviceWorkers: 'block' });
      const page = await ctx.newPage();
      await installApiMocks(page);

      await page.goto(`${BASE}/#/stock/AAPL`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#result:not([hidden])', { timeout: 30000 });
      await page.click('#tab-tech');
      await page.waitForFunction(() => {
        const cv = document.getElementById('priceChart');
        return cv && cv.__geom && cv.__geom.n > 0;
      }, { timeout: 30000 });
      await page.evaluate(() => document.getElementById('priceChart').scrollIntoView({ block: 'center' }));
      await page.waitForTimeout(300);

      const hoverPerf = await page.evaluate(async () => {
        const cv = document.getElementById('priceChart');
        const legend = document.getElementById('chartLegend');
        const desc = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width');
        let widthWrites = 0;
        Object.defineProperty(cv, 'width', {
          configurable: true,
          get() { return desc.get.call(this); },
          set(v) { widthWrites += 1; return desc.set.call(this, v); },
        });

        let legendMutations = 0;
        const mo = new MutationObserver(() => { legendMutations += 1; });
        mo.observe(legend, { childList: true, subtree: true, characterData: true });

        const r = cv.getBoundingClientRect();
        let cpuTotal = 0;
        for (let i = 0; i < 40; i++) {
          const s0 = performance.now();
          cv.dispatchEvent(new MouseEvent('mousemove', {
            clientX: r.left + 60 + i * 12,
            clientY: r.top + r.height * 0.5,
            bubbles: true,
          }));
          cpuTotal += performance.now() - s0;
          const f0 = performance.now();
          await new Promise((res) => requestAnimationFrame((ts) => {
            const paintStart = performance.now();
            setTimeout(() => { cpuTotal += performance.now() - paintStart; res(); }, 0);
          }));
          void f0;
        }
        mo.disconnect();
        delete cv.width;
        return { widthWrites, legendMutations, avgMs: +(cpuTotal / 40).toFixed(2) };
      });

      ok(hoverPerf.widthWrites === 0, '40 次 hover 零次重設 cv.width', `writes=${hoverPerf.widthWrites}`);
      ok(hoverPerf.legendMutations === 0, '40 次 hover 零次重寫 #chartLegend', `mutations=${hoverPerf.legendMutations}`);
      ok(hoverPerf.avgMs < 10, '離屏緩衝單次 hover 渲染耗時 < 10ms', `avg=${hoverPerf.avgMs}ms`);

      /* 放大後單指 tap 仍更新 hoverIndex（以實際觸控行動視口驗證） */
      const tCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
      const tPage = await tCtx.newPage();
      await installApiMocks(tPage);
      await tPage.goto(`${BASE}/#/stock/AAPL`, { waitUntil: 'domcontentloaded' });
      await tPage.waitForSelector('#result:not([hidden])', { timeout: 30000 });
      await tPage.click('#tab-tech');
      await tPage.waitForFunction(() => {
        const cv = document.getElementById('priceChart');
        return cv && cv.__geom && cv.__geom.n > 0;
      }, { timeout: 30000 });
      await tPage.click('#zoomIn');
      await tPage.waitForTimeout(200);
      await tPage.evaluate(() => {
        document.getElementById('priceChart').scrollIntoView({ block: 'center' });
        window.SA.state.hoverIndex = null;
      });
      await tPage.waitForTimeout(150);
      const tBox = await tPage.locator('#priceChart').boundingBox();
      await tPage.touchscreen.tap(tBox.x + tBox.width * 0.5, tBox.y + tBox.height * 0.5);
      await tPage.waitForTimeout(200);
      const tapIdx = await tPage.evaluate(() => window.SA && SA.state ? SA.state.hoverIndex : null);
      ok(tapIdx != null && tapIdx >= 0, '縮放後單指 tap 仍觸發 hoverIndex', `hoverIndex=${tapIdx}`);
      await tCtx.close();
      await ctx.close();
    }

    /* ============================================================
       E. 委員會讀取隱藏新聞上下文
       ============================================================ */
    console.log('\nE. 委員會與新聞上下文整合');
    {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
      const page = await ctx.newPage();
      await installApiMocks(page);

      await page.goto(`${BASE}/#/stock/AAPL`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#result:not([hidden])', { timeout: 30000 });
      /* D20261208-02：新聞改成「點到新聞分頁才載」，所以得先點一次分頁把資料
         載進來，再切回技術頁。這條要驗的是「面板隱藏時委員會仍吃得到已載入的
         新聞」，不是「新聞會不會自己載」——後者已由 e2e-news-ai 的 A0 鎖住
         （未點分頁 0 請求、點了才發）。 */
      await page.click('#tab-news');
      await page.waitForFunction(() => window.NewsAi && typeof window.NewsAi.lastSides === 'function'
        && window.NewsAi.lastSides() && window.NewsAi.lastSides().symbol === 'AAPL', { timeout: 20000 });

      await page.click('#tab-tech');
      await page.waitForTimeout(200);
      const newsCtx = await page.evaluate(() => ({
        panelNewsHidden: document.getElementById('panel-news').hidden,
        quantCtx: window.SA && SA.cm ? SA.cm.collectQuantContext() : null,
      }));
      ok(newsCtx.panelNewsHidden === true, '#panel-news 已切回隱藏態');
      ok(Boolean(newsCtx.quantCtx && newsCtx.quantCtx.news && newsCtx.quantCtx.news.loaded === true),
        'collectQuantContext().news.loaded === true（即使新聞面板隱藏）',
        JSON.stringify(newsCtx.quantCtx && newsCtx.quantCtx.news));
      await ctx.close();
    }

    /* ============================================================
       F. 跨模組工作流＋伺服器壓縮
       ============================================================ */
    console.log('\nF. 跨模組工作流與伺服器壓縮');
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
      const page = await ctx.newPage();
      await installApiMocks(page);

      /* F1. home.js 快速連點 klineSeq 防覆寫 + #hcExpand 開啟 #homeChartOverlay */
      klineDelays = { AAPL: 450, MSFT: 40 };
      await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#railWtList .rail-item', { timeout: 20000 });
      await page.click('#railWtList .rail-item[data-symbol="AAPL"]');
      await page.click('#railWtList .rail-item[data-symbol="MSFT"]');
      await page.waitForTimeout(700);
      const homeSym = await page.locator('#hcSym').innerText();
      ok(homeSym.trim() === 'MSFT',
        'home.js 快速連點後最終保留最後點擊的 MSFT（不被慢回應 AAPL 覆寫）',
        `hcSym=${homeSym.trim()}`);
      klineDelays = {};

      await page.click('#hcExpand');
      await page.waitForTimeout(200);
      const ovOpen = await page.evaluate(() => {
        const ov = document.getElementById('homeChartOverlay');
        return Boolean(ov && !ov.hidden);
      });
      ok(ovOpen, '#hcExpand 成功開啟 #homeChartOverlay');
      await page.keyboard.press('Escape');
      await page.waitForTimeout(150);
      const afterEsc = await page.evaluate(() => {
        const ov = document.getElementById('homeChartOverlay');
        const wrap = document.getElementById('homeChartWrap');
        return {
          ovHidden: Boolean(ov && ov.hidden === true),
          wrapHidden: wrap ? wrap.hidden : null,
        };
      });
      ok(afterEsc.ovHidden === true,
        '單次 Escape 關閉 #homeChartOverlay（hidden === true）',
        JSON.stringify(afterEsc));
      ok(afterEsc.wrapHidden === false,
        '單次 Escape 後 #homeChartWrap 維持顯示（hidden === false，不呼叫 backToNews）',
        JSON.stringify(afterEsc));

      /* F2. macro.js 切換頁再回 #/macro 保留分頁 */
      await page.goto(`${BASE}/#/macro`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.mh-tab[data-mtab="dict"]', { timeout: 20000 });
      await page.click('.mh-tab[data-mtab="dict"]');
      await page.waitForTimeout(200);
      await page.goto(`${BASE}/#/home`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(200);
      await page.goto(`${BASE}/#/macro`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(300);
      const dictActive = await page.evaluate(() => {
        const b = document.querySelector('.mh-tab[data-mtab="dict"]');
        return Boolean(b && b.classList.contains('active'));
      });
      ok(dictActive, 'macro.js 離開再切回 #/macro 仍保留 dict 分頁');

      /* F3. vcp.js 候選表含 .vcp-sym-link
       *
       * 連結目標由 `#/stock/` 改為 `#/detail/`，是 P2 規格明定的收斂：
       * funnel-consolidation-2026-12.md §Q2 寫「統一 `#/detail/<SYM>`
       * 淘汰 `#/stock/<SYM>`」。這裡要守的是「候選代碼可點且指向該檔
       * 的詳情頁」，而不是留戀某一個字串——舊路由仍由 parseHash 的
       * stock 分支相容（別名到 detail），但新產出的連結不該再用它。 */
      await page.goto(`${BASE}/#/screen?tab=vcp`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#vcpRows a.vcp-sym-link', { timeout: 20000 });
      const vcpHref = await page.getAttribute('#vcpRows a.vcp-sym-link', 'href');
      ok(/^#\/detail\/NVDA$/.test(vcpHref), 'vcp.js 候選代碼含 .vcp-sym-link（統一 #/detail）', vcpHref);

      /* F4. #/watch #wtAddForm 提交並新增標的 */
      await page.goto(`${BASE}/#/watch`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#wtAddForm', { timeout: 20000 });
      await page.fill('#wtAddInput', 'NVDA');
      await page.click('#wtAddBtn');
      await page.waitForFunction(() => {
        const tb = document.getElementById('wtBody');
        return tb && tb.textContent.includes('NVDA');
      }, { timeout: 15000 });
      ok(watchlistRows.some((r) => r.symbol === 'NVDA'),
        '#/watch #wtAddForm 提交後成功新增 NVDA 到觀察清單');

      /* F5. #/screen 曾顯示 1 列後，重跑篩選回傳 0 列應顯示 #screenEmpty 並清空 #screenBody tr.sc-row */
      screenMockRows = [{
        symbol: 'AAPL',
        name: 'Apple Inc.',
        sector: 'Information Technology',
        aiScore: 80,
        price: 220,
        currency: 'USD',
        changePct: 1.2,
        score: 78,
        distAtr: 0.5,
        atrPct: 2.4,
        rrRatio: 2.5,
        verdict: { tone: 'positive', label: '偏多' },
        position: { shares: 40, positionValue: 8800, positionPct: 8.8, riskPerShare: 5, actualRiskPct: 0.2 },
        zoneTarget: 240,
        targetSource: 'resistance',
      }];
      await page.goto(`${BASE}/#/screen?tab=cond`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#tab-sc-cond', { timeout: 20000 });
      await page.click('#tab-sc-cond');
      await page.waitForSelector('#screenBtn', { timeout: 20000 });
      await page.click('#screenBtn');
      await page.waitForSelector('#screenBody tr.sc-row', { timeout: 15000 });
      const beforeEmptyRows = await page.locator('#screenBody tr.sc-row').count();

      screenMockRows = [];
      await page.click('#tab-sc-cond');
      await page.waitForSelector('#screenBtn', { timeout: 15000 });
      await page.click('#screenBtn');
      await page.waitForSelector('#screenEmpty:not([hidden])', { timeout: 15000 });
      const afterEmpty = await page.evaluate(() => {
        const emptyEl = document.getElementById('screenEmpty');
        return {
          emptyVisible: Boolean(emptyEl && !emptyEl.hidden),
          rowCount: document.querySelectorAll('#screenBody tr.sc-row').length,
        };
      });
      ok(beforeEmptyRows === 1 && afterEmpty.emptyVisible && afterEmpty.rowCount === 0,
        '#/screen 1 筆結果後重跑回傳 0 筆時顯示 #screenEmpty 且清空 #screenBody tr.sc-row',
        `before=${beforeEmptyRows} emptyVisible=${afterEmpty.emptyVisible} afterRows=${afterEmpty.rowCount}`);

      await ctx.close();
    }

    /* F5. server.js gzip 壓縮 + ETag / 304 / HEAD */
    {
      const r1 = await httpGetRaw(`${SERVER_TEST_BASE}/app.js`, { 'Accept-Encoding': 'gzip' });
      const etag = r1.headers.etag || '';
      const gunzipped = r1.headers['content-encoding'] === 'gzip'
        ? zlib.gunzipSync(r1.body).toString('utf8')
        : '';
      ok(r1.status === 200 && r1.headers['content-encoding'] === 'gzip' && Boolean(etag),
        'server.js 對 Accept-Encoding: gzip 回傳 Content-Encoding: gzip 與 ETag',
        `status=${r1.status} enc=${r1.headers['content-encoding']} etag=${etag}`);
      ok(/vary/i.test(Object.keys(r1.headers).join(',')) && /Accept-Encoding/i.test(String(r1.headers.vary || '')),
        'server.js 設定 Vary: Accept-Encoding',
        String(r1.headers.vary || ''));
      ok(gunzipped.includes('currentDetailSymbol'), 'gzip 解壓後內容完整無損');

      const r304 = await httpGetRaw(`${SERVER_TEST_BASE}/app.js`, {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag,
      });
      ok(r304.status === 304 && r304.body.length === 0,
        'server.js 帶對應 ETag 回傳 304 Not Modified',
        `status=${r304.status}`);

      const rHead = await httpGetRaw(`${SERVER_TEST_BASE}/app.js`, { 'Accept-Encoding': 'gzip' }, 'HEAD');
      ok(rHead.status === 200 && rHead.body.length === 0 && Number(rHead.headers['content-length']) > 0,
        'server.js HEAD 請求僅送 header 不寫 body',
        `status=${rHead.status} cl=${rHead.headers['content-length']}`);
    }
  } finally {
    await browser.close();
    if (spawned) {
      try { spawned.kill('SIGTERM'); } catch { /* ignore */ }
      await sleep(300);
      try { spawned.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  console.log('\n' + '='.repeat(52));
  console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
  console.log('='.repeat(52));
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  - ' + f));
  }
  process.exit(fail ? 1 : 0);
})();
