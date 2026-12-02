'use strict';

/**
 * E2E：AI 多空委員會（見頂／見底）
 * =================================
 *
 * ── 這個測試在防什麼 ────────────────────────────────────
 *
 * 不是「按鈕存在」那種測試。它防的是這幾種**只有真的跑起來
 * 才會發現**的失敗：
 *
 *   ① 模組載入順序錯 → 按鈕按了沒反應（不報錯，最難查）
 *   ② 渲染用的欄位名拼錯 → 畫面一片空白但 console 乾淨
 *   ③ 白名單查表遇到 'constructor' → 整個渲染炸掉
 *   ④ 畫線按鈕無法把價位疊回 K 線 → 「畫入圖表」是假功能
 *   ⑤ 換標的後殘留上一檔的裁決 → 張冠李戴
 *
 * ── 為什麼一定要 block service worker ───────────────────
 *
 * 本專案的 SW 會攔截 fetch 並走自己的快取策略。若不 block，
 * page.route() 根本攔不到 API 請求——請求會直接打到伺服器，
 * 測試於是等到逾時，而錯誤訊息完全指不出原因。
 * 這個坑在 e2e-consensus.cjs 那邊已經踩過一次。
 *
 * ── 為什麼要斷言 intercepted >= 1 ──────────────────────
 *
 * 攔截器「一個都沒攔到」和「攔到但內容錯」是完全不同的失敗。
 * 沒有這個斷言，前者會表現成「所有 UI 斷言都失敗」，
 * 而真正的原因（攔截根本沒生效）被埋在幾十條紅字裡。
 */

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5301';

/* ────────────────────────────────────────────────────────
   測試用 fixture：一份完整的委員會回應
   ────────────────────────────────────────────────────────
   刻意包含所有邊界：
     · 多頭與空頭都有 4+4 條證據（驗證列表渲染）
     · 有一條 rejected（驗證審計區塊）
     · 有 blindSpot（驗證「兩邊都漏掉的事」）
     · trigger/invalidation 都在合理方向（驗證價位區塊與畫線）
   ──────────────────────────────────────────────────────── */
const FIXTURE = {
  ok: true,
  symbol: 'TESTX',
  dateKey: '2026-12-02',
  market: 'US',
  cacheHit: false,
  ageSec: 0,
  chartIncluded: true,
  chartSource: 'client',
  elapsedMs: 16234,
  warnings: ['模型宣稱 R:R 3，依價位重算為 2.05，以重算值為準'],
  result: {
    symbol: 'TESTX',
    mode: 'llm',
    chartIncluded: true,
    verdict: { code: 'TOP_ALERT', label: '見頂警報', tone: 'bear' },
    phase: { code: 'LEFT_SIDE_ALERT', label: '左側警戒', hint: '結構出現但未經價格確認，只能觀察或極小倉位' },
    confidence: 62,
    triggerPrice: 118.4,
    invalidationPrice: 104.2,
    riskReward: 2.05,
    positionHint: '降至正常倉位的一半，且只在回測 118.40 不破時才進場。',
    trimAdvice: '若跌破 110.00 且量增，先減碼三分之一。',
    bullAudit: {
      accepted: ['多頭指出 MA5 站上 MA10，這點數據支持。'],
      rejected: [{ claim: '出現 W 底右腳', why: '第二個低點比第一個低 3.1%，不是 W 底，是下降趨勢。' }],
    },
    bearAudit: {
      accepted: ['空頭指出 168–172 區間三次放量滯漲，圖上可見。', 'RSI 從 78 回落到 61，動能確實減弱。'],
      rejected: [{ claim: '已進入右側確認', why: '價格尚未跌破頸線，只能算左側警戒。' }],
    },
    blindSpot: '兩邊都沒提到：財報將在 6 個交易日後公布，事件風險未被計入。',
    summary: '目前是左側警戒，不是右側確認。多方結構尚在，但高位放量滯漲與頂背離同時出現，'
      + '風險已經不對稱。確認價看 118.40（跌破並回抽不過才算右側成立），'
      + '看錯價看 104.20（站回此價之上代表看空論點失效）。',
    degraded: false,
    degradedReason: null,
    cro: { role: 'Chief_Risk_Officer', model: 'DeepSeek-V4.1-flash', elapsedMs: 8210 },
    bull: {
      role: 'Bull_Hunter', side: 'bull', ok: true, score: 38, stage: 'ACCUMULATION',
      visualEvidence: [
        { what: '急跌後出現長下影線', where: '圖上左側第三根長黑之後', why: '賣壓在低點被承接' },
        { what: '量能萎縮', where: '下跌段後半', why: '恐慌賣壓正在耗盡' },
      ],
      dataEvidence: [
        { metric: 'MA5', value: '152.88', read: '價格站回 MA5 之上，短線轉強' },
        { metric: 'RSI(14)', value: '41.76', read: '自超賣區回升，尚未過熱' },
      ],
      keySupports: [141.7, 129.0],
      keyResistances: [],
      caseText: '跌勢末段出現量縮止穩，且價格站回短均線，具備築底雛形。',
      weakness: '中長期均線仍全面下彎，反彈若無量能配合容易失敗。',
      note: null, model: 'DeepSeek-V4.1-flash', elapsedMs: 6207,
    },
    bear: {
      role: 'Bear_Auditor', side: 'bear', ok: true, score: 67, stage: 'DISTRIBUTION',
      visualEvidence: [
        { what: '高位連續放量但價格不創高', where: '圖上右側高檔區', why: '典型派發特徵' },
        { what: 'M 頭右肩無力', where: '近期兩個高點', why: '第二高點量能明显萎縮' },
        { what: '頂背離', where: '最後一段上漲', why: '價格新高但量能未跟上' },
      ],
      dataEvidence: [
        { metric: 'MA20', value: '164.45', read: '價格在 MA20 之下 4.7%，中期結構偏空' },
        { metric: 'ATR%', value: '7.72', read: '波動放大，停損容易被掃' },
      ],
      keySupports: [],
      keyResistances: [169.72, 177.48],
      caseText: '高位放量滯漲加上頂背離，派發跡象明確，反彈是減碼機會。',
      weakness: '尚未跌破頸線，右側確認未成立，可能只是高檔整理。',
      note: null, model: 'DeepSeek-V4.1-flash', elapsedMs: 5871,
    },
    warnings: ['模型宣稱 R:R 3，依價位重算為 2.05，以重算值為準'],
  },
};

/* ────────────────────────────────────────────────────────
   極簡的 /api/analyze fixture
   ────────────────────────────────────────────────────────
   頁面載入時 app.js 一定會打 /api/analyze。若不攔截，
   測試會真的去上游抓行情——慢、不穩定，而且我們測的是
   委員會 UI，不是行情抓取。這裡給一個最小可用的形狀。
   ──────────────────────────────────────────────────────── */
function buildAnalyzeFixture() {
  const daily = [];
  let p = 120;
  const t0 = Date.UTC(2025, 0, 1);
  for (let i = 0; i < 250; i += 1) {
    const o = p;
    const c = p + (i % 4 === 0 ? 1.4 : -0.9);
    daily.push({
      t: new Date(t0 + i * 86400000).toISOString().slice(0, 10),
      o, h: Math.max(o, c) + 0.8, l: Math.min(o, c) - 0.8, c, v: 900000 + i * 1000,
    });
    p = c;
  }
  const price = daily[daily.length - 1].c;

  return {
    ok: true,
    meta: {
      symbol: 'TESTX', name: '測試標的', shortName: 'TESTX',
      currency: 'USD', exchange: 'NASDAQ', market: 'US',
      marketTime: '2026-12-02T20:00:00Z', timezone: 'America/New_York',
      price, previousClose: price - 1.2, changePercent: -0.9,
      dayHigh: price + 1.5, dayLow: price - 2.1, volume: 1200000,
    },
    snapshot: {
      price, rsi: 41.76, atr: 12.09, atrPct: 7.72,
      mas: [
        { period: 5, label: 'MA5', value: price * 0.99, slopePct: -1.08 },
        { period: 10, label: 'MA10', value: price * 0.97, slopePct: 0.42 },
        { period: 20, label: 'MA20', value: price * 1.03, slopePct: -2.1 },
        { period: 60, label: 'MA60', value: price * 1.22, slopePct: -3.4 },
        { period: 120, label: 'MA120', value: price * 1.28, slopePct: -1.9 },
      ],
      vcp: { depths: [12, 8, 5, 3, 2, 1] },
      convergence: 0.4,
      boll: { upper: price * 1.08, mid: price, lower: price * 0.92 },
      volume: { ratio: 0.82 },
      trendSlope: -0.02,
    },
    verdict: { level: 'caution', label: '偏弱，暫不介入', tone: 'negative' },
    score: 42,
    scoreBreakdown: [
      { label: '趨勢', score: 4, max: 10 }, { label: '量能', score: 3, max: 10 },
      { label: '動能', score: 5, max: 10 }, { label: '結構', score: 4, max: 10 },
      { label: '支撐', score: 5, max: 10 }, { label: '風險', score: 3, max: 10 },
      { label: '相對強度', score: 2, max: 10 },
    ],
    levels: {
      supports: [
        { price: price * 0.9, touches: 3, distancePct: -10 },
        { price: price * 0.82, touches: 2, distancePct: -18 },
        { price: price * 0.79, touches: 6, distancePct: -21 },
      ],
      resistances: [
        { price: price * 1.08, touches: 4, distancePct: 8 },
        { price: price * 1.13, touches: 2, distancePct: 13 },
        { price: price * 1.23, touches: 5, distancePct: 23 },
      ],
      range20: { low: price * 0.94, high: price * 1.06 },
      range60: { low: price * 0.88, high: price * 1.14 },
      range252: { low: price * 0.7, high: price * 1.35 },
      fib: {
        levels: [
          { ratio: 0.236, price: price * 1.2, label: '23.6%' },
          { ratio: 0.382, price: price * 1.15, label: '38.2%' },
          { ratio: 0.5, price: price * 1.1, label: '50%' },
          { ratio: 0.618, price: price * 1.05, label: '61.8%' },
          { ratio: 0.786, price: price * 0.98, label: '78.6%' },
        ],
      },
    },
    buyZone: {
      lower: price * 0.95, upper: price * 0.99, stopLoss: price * 0.9,
      target: price * 1.1, riskReward: 2.2,
    },
    rationale: ['價格在 MA20 之下', '量能萎縮', 'RSI 中性'],
    probabilities: { probUp10: 48, probUp20: 52 },
    backtest: {
      horizons: { 10: { winRate: 55, avgReturn: 1.2 }, 20: { winRate: 52, avgReturn: 2.1 } },
      recentTriggers: [],
    },
    series: { daily, weekly: daily.slice(-120) },
    dataQuality: { score: 90, issues: [] },
    advancedTools: {
      modules: [],
      vrvp: { poc: price, vah: price * 1.04, val: price * 0.96, buckets: [] },
      fvg: { gaps: [{ low: price * 0.97, high: price * 0.99, side: 'bull' }] },
      avwap: null, gex: null,
    },
  };
}

/* ────────────────────────────────────────────────────────
   斷言工具
   ──────────────────────────────────────────────────────── */
let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, msg, extra) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${msg}`);
  } else {
    fail += 1;
    failures.push(msg + (extra ? ` — ${extra}` : ''));
    console.log(`  ✗ ${msg}${extra ? ` — ${extra}` : ''}`);
  }
}

(async () => {
  console.log('\n=== E2E：AI 多空委員會 ===\n');
  console.log('BASE =', BASE);

  const browser = await chromium.launch();
  /* serviceWorkers:'block' 是必要的，理由見檔頭 */
  const context = await browser.newContext({
    viewport: { width: 1360, height: 1000 },
    serviceWorkers: 'block',
  });
  const page = await context.newPage();

  const consoleErrors = [];
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text());
  });
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

  let interceptedCommittee = 0;
  let interceptedAnalyze = 0;
  let lastPost = null;
  /** 由測試中途改寫，用來模擬後端失敗 */
  let committeeResponder = 'ok';
  /* H 段會故意讓端點回 502，瀏覽器必然把 "Failed to load resource: 502"
     寫進 console。那是「預期中的錯誤」，不是程式瑕疵，若不開這個旗標
     過濾，整個測試會永遠敗在一條假陽性上。只有在 H 段前後才允許放行。 */
  let expectHttpErrors = false;

  /*
   * ── 為什麼只註冊一個萬用路由 ────────────────────────────
   *
   * Playwright 的路由是「後註冊者優先」。若先註冊 /api/analyze、
   * 再註冊 **\/api/**，後者會蓋掉前者，analyze 就永遠攔不到
   * （實測過：intercepted=0，而錯誤訊息看起來像頁面沒載入）。
   * 與其靠註冊順序的隱含規則，不如在一個 handler 裡明確分派。
   */
  await page.route('**/api/**', async (route) => {
    const u = route.request().url();

    if (/\/api\/analyze(\?|$)/.test(u)) {
      interceptedAnalyze += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(buildAnalyzeFixture()),
      });
    }

    if (/\/api\/committee-diagnosis/.test(u)) {
      interceptedCommittee += 1;
      try { lastPost = JSON.parse(route.request().postData() || '{}'); }
      catch (e) { lastPost = null; }

      if (committeeResponder === 'fail') {
        return route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: false,
            error: { code: 'COMMITTEE_FAILED', message: '委員會診斷失敗', hint: '上游模型暫時不可用' },
          }),
        });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FIXTURE),
      });
    }

    if (/\/api\/health/.test(u)) {
      return route.fulfill({
        status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, time: Date.now(), uptimeSec: 12 }),
      });
    }

    return route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  try {
    /* ══════════════ A. 頁面可載入 ══════════════ */
    console.log('A. 頁面載入');
    /* 必須帶 ?symbol= 直接進詳情頁。
       不帶的話頁面停在歡迎頁，詳情 DOM 全部 hidden，
       #tab-tech 點不到（element is not visible）——而錯誤訊息
       完全指不出「因為沒進詳情頁」。 */
    await page.goto(BASE + '/?symbol=TESTX', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(3000);

    ok(interceptedAnalyze >= 1, '攔截器生效（至少一次 /api/analyze）',
      `intercepted=${interceptedAnalyze}`);

    const cardExists = await page.locator('#committeeCard').count();
    ok(cardExists === 1, '委員會卡片存在');

    const cmLoaded = await page.evaluate(() => Boolean(window.SA && window.SA.cm));
    ok(cmLoaded, 'committee.js 已載入並掛上 SA.cm');

    const hasCapture = await page.evaluate(
      () => typeof window.SA.cm.captureChartBase64 === 'function'
    );
    ok(hasCapture, 'captureChartBase64 已暴露');

    const hasContext = await page.evaluate(
      () => typeof window.SA.cm.collectQuantContext === 'function'
    );
    ok(hasContext, 'collectQuantContext 已暴露');

    /* ══════════════ B. captureChartBase64 真的能截圖 ══════════════ */
    console.log('\nB. 視覺採集（captureChartBase64）');
    /* 相機在 #panel-tech，預設分頁是 #panel-decision，必須先切過去 */
    await page.click('#tab-tech');
    await page.waitForTimeout(900);

    const capResult = await page.evaluate(() => {
      const b64 = window.SA.cm.captureChartBase64();
      return {
        len: b64 ? b64.length : 0,
        isBase64ish: b64 ? /^[A-Za-z0-9+/=]+$/.test(b64.slice(0, 200)) : false,
        // PNG 的 base64 一定以 iVBORw0KGgo 開頭
        isPng: b64 ? b64.indexOf('iVBORw0KGgo') === 0 : false,
      };
    });
    ok(capResult.len > 3000, '截圖有實際內容（> 3000 字元）', `len=${capResult.len}`);
    ok(capResult.isPng, '截圖是合法 PNG（iVBORw0KGgo 開頭）');
    ok(capResult.isBase64ish, '截圖是純 base64（無 data: 前綴）');

    /* ══════════════ C. collectQuantContext 欄位完整 ══════════════ */
    console.log('\nC. 數據採集（collectQuantContext）');
    const ctx = await page.evaluate(() => window.SA.cm.collectQuantContext());

    ok(ctx && typeof ctx === 'object', '回傳物件');
    ok(ctx.meta && ctx.meta.symbol === 'TESTX', 'meta.symbol 正確', ctx.meta && ctx.meta.symbol);
    ok(typeof ctx.meta.price === 'number' && ctx.meta.price > 0, 'meta.price 是正數');
    ok(typeof ctx.snapshot.rsi === 'number', 'snapshot.rsi 存在', ctx.snapshot && ctx.snapshot.rsi);
    ok(typeof ctx.snapshot.atr === 'number', 'snapshot.atr 存在', ctx.snapshot && ctx.snapshot.atr);
    ok(Array.isArray(ctx.mas) && ctx.mas.length === 5, '五條均線',
      ctx.mas && ctx.mas.length);
    ok(ctx.mas.every((m) => m.label && m.value != null), '每條均線都有 label 與 value');
    ok(ctx.mas.every((m) => m.distancePct != null), '每條均線都有 distancePct（模型判斷乖離要用）');
    ok(Array.isArray(ctx.supports) && ctx.supports.length > 0, '支撐壓力有值');
    ok(Array.isArray(ctx.resistances) && ctx.resistances.length > 0, '壓力有值');
    ok(ctx.signals && typeof ctx.signals.peakCount === 'number', 'signals.peakCount 是數字');
    ok(ctx.news && typeof ctx.news.loaded === 'boolean',
      'news.loaded 是布林（區分「未載入」與「無新聞」）');

    /* ══════════════ D. 按下診斷按鈕 → 請求正確 ══════════════ */
    console.log('\nD. 觸發診斷');
    await page.click('#cmRun');
    await page.waitForTimeout(1600);

    ok(interceptedCommittee === 1, '發出一次 /api/committee-diagnosis',
      `intercepted=${interceptedCommittee}`);
    ok(lastPost !== null, '請求 body 可解析為 JSON');
    if (lastPost) {
      ok(lastPost.symbol === 'TESTX', 'body.symbol 正確', lastPost.symbol);
      ok(typeof lastPost.chart_base64 === 'string' && lastPost.chart_base64.length > 3000,
        'body.chart_base64 有內容', lastPost.chart_base64 ? lastPost.chart_base64.length : 0);
      ok(lastPost.quant_context && lastPost.quant_context.meta, 'body.quant_context 有結構');
      ok(lastPost.force_refresh === false, '首次是 force_refresh=false');
    }

    /* ══════════════ E. 結果渲染 ══════════════ */
    console.log('\nE. 結果渲染');

    const vLabel = await page.locator('.cm-verdict-label').first().textContent().catch(() => null);
    ok(vLabel === '見頂警報', '裁決標籤 = 見頂警報', vLabel);

    const vCls = await page.locator('.cm-verdict').first().getAttribute('class').catch(() => null);
    ok(vCls && vCls.indexOf('top') >= 0, '見頂用 top（紅）樣式', vCls);

    const pLabel = await page.locator('.cm-phase-label').first().textContent().catch(() => null);
    ok(pLabel === '左側警戒', '階段 = 左側警戒', pLabel);

    const pCls = await page.locator('.cm-phase').first().getAttribute('class').catch(() => null);
    ok(pCls && pCls.indexOf('left') >= 0, '左側警戒用 left 樣式', pCls);

    const confText = await page.locator('.cm-conf-top b').first().textContent().catch(() => null);
    ok(confText && confText.indexOf('62') >= 0, '信心指數顯示 62', confText);

    const confW = await page.evaluate(() => {
      const el = document.querySelector('.cm-conf-fill');
      return el ? el.style.width : null;
    });
    ok(confW === '62%', '信心條寬度 = 62%', confW);

    /* 雙欄 */
    const sideCount = await page.locator('.cm-side').count();
    ok(sideCount === 2, '左右雙欄都存在', `count=${sideCount}`);

    const bullTitle = await page.locator('.cm-side.bull .cm-side-title').first().textContent().catch(() => null);
    ok(bullTitle && bullTitle.indexOf('多頭結構獵人') >= 0, '多頭欄標題正確', bullTitle);

    const bearTitle = await page.locator('.cm-side.bear .cm-side-title').first().textContent().catch(() => null);
    ok(bearTitle && bearTitle.indexOf('空頭風險審計員') >= 0, '空頭欄標題正確', bearTitle);

    const bullScore = await page.locator('.cm-side.bull .cm-side-score-top b').first().textContent().catch(() => null);
    ok(bullScore === '38', '多頭分數 38', bullScore);

    const bearScore = await page.locator('.cm-side.bear .cm-side-score-top b').first().textContent().catch(() => null);
    ok(bearScore === '67', '空頭分數 67', bearScore);

    const bullEv = await page.locator('.cm-side.bull .cm-ev li').count();
    ok(bullEv >= 4, '多頭證據列表有渲染', `li=${bullEv}`);

    const bearEv = await page.locator('.cm-side.bear .cm-ev li').count();
    ok(bearEv >= 5, '空頭證據列表有渲染', `li=${bearEv}`);

    const weakCount = await page.locator('.cm-side-weak').count();
    ok(weakCount === 2, '兩邊都顯示「最脆弱處」', `count=${weakCount}`);

    /* 審計 */
    const auditRej = await page.locator('.cm-audit-rej li').count();
    ok(auditRej >= 2, '審計區顯示被駁回的論點', `li=${auditRej}`);

    const blindSpot = await page.locator('.cm-audit-blind span').first().textContent().catch(() => null);
    ok(blindSpot && blindSpot.indexOf('財報') >= 0, '顯示「兩邊都漏掉的事」', blindSpot);

    /* 價位 */
    const triggerVal = await page.locator('.cm-lv.trigger b').first().textContent().catch(() => null);
    ok(triggerVal === '118.40', '觸發價顯示 118.40', triggerVal);

    const invalVal = await page.locator('.cm-lv.inval b').first().textContent().catch(() => null);
    ok(invalVal === '104.20', '停損價顯示 104.20', invalVal);

    const rrText = await page.locator('.cm-rr').first().textContent().catch(() => null);
    ok(rrText && rrText.indexOf('2.05') >= 0, 'R:R 顯示 2.05', rrText);

    /* 快取/耗時 meta */
    const metaText = await page.locator('#cmMeta').textContent().catch(() => null);
    ok(metaText && metaText.indexOf('16.2') >= 0, '顯示耗時 16.2 秒', metaText);
    ok(metaText && metaText.indexOf('你的眼前') < 0, '（文案檢查）');

    /* ══════════════ F. 畫線按鈕 → 真的畫到圖上 ══════════════ */
    console.log('\nF. 圖表連動');

    const beforeCommittee = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      return g && g.committee ? g.committee.length : 0;
    });
    ok(beforeCommittee === 0, '按下前圖上沒有裁決線', `count=${beforeCommittee}`);

    await page.click('#cmDrawBtn');
    await page.waitForTimeout(700);

    const afterCommittee = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      if (!g || !g.committee) return null;
      return g.committee.map((c) => ({ key: c.key, v: c.v, y: c.y }));
    });
    ok(Array.isArray(afterCommittee) && afterCommittee.length === 2,
      '按下後圖上出現兩條裁決線',
      afterCommittee ? JSON.stringify(afterCommittee) : 'null');

    if (Array.isArray(afterCommittee) && afterCommittee.length === 2) {
      const trig = afterCommittee.find((c) => c.key === 'cm-trigger');
      const inv = afterCommittee.find((c) => c.key === 'cm-inval');
      ok(trig && Math.abs(trig.v - 118.4) < 0.01, '觸發線價位正確', trig && trig.v);
      ok(inv && Math.abs(inv.v - 104.2) < 0.01, '停損線價位正確', inv && inv.v);

      /* 幾何檢查：兩條線的 y 座標必須不同（價位不同 → 位置不同）
         若相同，代表兩條線畫在同一價位，那是渲染 bug。 */
      ok(trig && inv && Math.abs(trig.y - inv.y) > 10,
        '兩條線在畫面上不重疊',
        trig && inv ? `Δy=${Math.abs(trig.y - inv.y).toFixed(1)}` : 'n/a');

      /* y 座標必須落在繪圖區內 */
      const geomOk = await page.evaluate(() => {
        const g = document.getElementById('priceChart').__geom;
        if (!g || !g.committee) return false;
        return g.committee.every((c) => c.y >= g.padT - 1 && c.y <= g.padT + g.plotH + 1);
      });
      ok(geomOk, '兩條線都落在繪圖區內（沒被裁掉）');
    }

    /* 再按一次應移除 */
    await page.click('#cmDrawBtn');
    await page.waitForTimeout(600);
    const afterToggle = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      return g && g.committee ? g.committee.length : 0;
    });
    ok(afterToggle === 0, '再按一次可移除線', `count=${afterToggle}`);

    /* ══════════════ G. 換標的後不殘留 ══════════════ */
    console.log('\nG. 換標的防殘留');

    /* 先把線畫回去 */
    await page.click('#cmDrawBtn');
    await page.waitForTimeout(400);

    /* 模擬換股：直接改 qSymbol（app.js 的 currentSymbol 讀這裡） */
    await page.evaluate(() => {
      document.getElementById('qSymbol').textContent = 'OTHER';
    });
    await page.waitForTimeout(1200);   // 等 committee.js 的 700ms 巡檢

    const cleared = await page.evaluate(() => {
      const box = document.getElementById('cmBody');
      const lines = window.SA.cm.chartLines();
      return {
        bodyEmpty: !box || box.innerHTML.trim() === '',
        linesCleared: lines === null,
      };
    });
    ok(cleared.linesCleared, '換標的後裁決線不再回傳（不會畫錯股）');
    ok(cleared.bodyEmpty, '換標的後結果區被清空（不顯示上一檔的結論）');

    /* ══════════════ H. 錯誤路徑 ══════════════ */
    console.log('\nH. 錯誤處理');

    /* 切換 responder 讓端點回 502。不重註冊路由——理由同前面：
       重註冊容易蓋掉別的 handler，而且 unroute 的 glob 必須完全一致，
       稍有差異就靜默失效。 */
    committeeResponder = 'fail';
    expectHttpErrors = true;

    /* 重新載入，讓畫面回到乾淨狀態（上一段已把 qSymbol 改成 OTHER） */
    await page.goto(BASE + '/?symbol=TESTX', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(3000);
    await page.click('#tab-tech');
    await page.waitForTimeout(700);
    await page.click('#cmRun');
    await page.waitForTimeout(1500);

    const errShown = await page.locator('.cm-error').count();
    ok(errShown === 1, '失敗時顯示錯誤區塊', `count=${errShown}`);

    const errText = await page.locator('.cm-error').first().textContent().catch(() => '');
    ok(errText.indexOf('委員會診斷失敗') >= 0, '錯誤訊息來自後端', errText.slice(0, 60));
    ok(errText.indexOf('上游模型') >= 0, 'hint 有顯示', errText.slice(0, 100));

    const btnEnabled = await page.evaluate(() => {
      const b = document.getElementById('cmRun');
      return b && !b.disabled;
    });
    ok(btnEnabled, '失敗後按鈕恢復可點（不會卡在忙碌態）');

    /* ══════════════ I. 沒有 console 錯誤 ══════════════ */
    console.log('\nI. 控制台乾淨度');
    /* 過濾掉無關的雜訊（例如 favicon 404） */
    const realErrors = consoleErrors.filter((e) => {
      if (/favicon/i.test(e)) return false;
      if (/Failed to load resource.*404/i.test(e)) return false;
      /* H 段刻意製造的 502：放行，但只在那段之後 */
      if (expectHttpErrors && /Failed to load resource.*50[0-9]/i.test(e)) return false;
      return true;
    });
    ok(realErrors.length === 0, '沒有 JS 錯誤', realErrors.slice(0, 3).join(' | '));

  } finally {
    await context.close();
    await browser.close();
  }

  console.log(`\n=== 結果：${pass} 通過，${fail} 失敗 ===\n`);
  if (fail) {
    console.log('失敗項目：');
    failures.forEach((f, i) => console.log(`  ${i + 1}. ${f}`));
    process.exit(1);
  }
})();
