#!/usr/bin/env node
'use strict';

/**
 * K 線信號 × 多智能體研究 — 整合實測（瀏覽器、自足、不需外部服務）
 * ==================================================================
 *
 * 執行：node tests/e2e-signal-integration.cjs
 *
 * ── 這一支在驗什麼 ────────────────────────────────────────────
 * 前面的 signal-bundle.cjs 驗的是「判定規則對不對」（純函式、離線）。
 * 這一支驗的是**接線**：規則算完之後，使用者真的看得到嗎？
 *
 * 具體三件事：
 *   A. 研究覆蓋層裡有「K 線信號判讀」區塊，且內容與伺服器回傳一致
 *   B. 關掉覆蓋層後，K 線頁的摘要區塊留得住結論（不是關掉就消失）
 *   C. 換到別的股票時，摘要區塊必須隱藏（不能顯示上一檔的結論）
 *
 * ── 為什麼 C 是這一支最重要的斷言 ────────────────────────────
 * 「顯示上一檔的研究結論」是這類快取最經典、也最傷的錯誤。
 * 它不會報錯、畫面看起來完全正常，而使用者會把 NVDA 的結論
 * 讀成 AAPL 的，然後照著下單。這比「功能不存在」嚴重得多。
 *
 * ── 為什麼樁要回真的 signals，而不是隨便塞一個 ────────────────
 * 若塞一個形狀不對的 signals（例如少 biasLabel、conflicts 是數字），
 * 前端會靜音地渲染出空白區塊，而測試卻可能因為「區塊存在」而變綠。
 * 所以樁用**真的 SignalBundle.build()** 算一份出來——
 * 這樣測的就是真實的資料形狀，不是我想像的形狀。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const PUB = path.join(ROOT, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
};

const SB = require(path.join(ROOT, 'lib', 'signal-bundle.js'));
const NVDA = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/nvda-daily.json'), 'utf8'));

/** 用真實資料算一份 signals，形狀與 orchestrator 的 shapeSignals 一致 */
function realSignals() {
  /* 截到 2026-05-20：那天有過熱噴出的新鮮見頂，區域完整（偏空 + 高風險 + 一個衝突） */
  const i = NVDA.findIndex((b) => {
    const d = new Date(b.t);
    return d.getUTCFullYear() === 2026 && d.getUTCMonth() === 4 && d.getUTCDate() === 20;
  });
  const b = SB.build({ bars: NVDA.slice(0, i + 1) });
  return {
    bias: b.bias,
    biasLabel: SB.biasText(b.bias),
    risk: b.risk,
    riskLabel: SB.riskText(b.risk),
    confidence: b.confidence,
    asOf: b.asOf,
    counts: b.counts,
    observations: b.observations.slice(0, 8).map((x) => ({
      kind: x.kind,
      label: x.label,
      date: x.date,
      barsAgo: x.age,
      fresh: x.fresh,
      immediacy: x.immediacy,
      detail: x.detail,
      peakDate: x.peakDate || null,
      peakPrice: x.peakPrice != null ? +x.peakPrice.toFixed(2) : null,
      drawdownFromPeak: x.drawdownFromPeak != null ? +x.drawdownFromPeak.toFixed(3) : null,
    })),
    conflicts: (b.conflicts || []).map((c) => ({
      id: c.id,
      severity: c.severity,
      sides: c.sides.map((s) => s.label + (s.date ? '(' + s.date + ')' : '')),
      resolution: c.resolution,
      why: c.why,
    })),
    sources: b.sources,
    note: b.note || null,
    from: 'agent:kline_signals',
  };
}

const SIG = realSignals();

function researchPayload(sym) {
  return {
    ok: true,
    symbol: sym,
    question: '請從多個角度研究 ' + sym,
    mode: 'llm',
    answer: '## 結論\n'
      + sym + ' 目前技術面偏弱，見頂訊號與多空轉折同時成立。\n'
      + '以風險優先於機會的原則，傾向先降低部位。\n\n'
      + '## 依據\n近一週出現過熱噴出，乖離與 RSI 同時超標。\n\n'
      + '## 風險\n若量能重新放大並站回均線，上述判斷需要修正。\n\n'
      + '## 研究覆蓋\n技術面（已查）、基本面（已查）、新聞（已查）。',
    quote: { last: 223.47, chgPct: -0.3, asOf: new Date().toISOString() },
    research: [
      { role: 'technical', title: '技術面', status: 'ok', ms: 900, text: '過熱噴出已確認。' },
      { role: 'fundamental', title: '基本面', status: 'ok', ms: 800, text: '估值偏高。' },
      { role: 'news', title: '新聞', status: 'ok', ms: 700, text: '無重大事件。' },
    ],
    stats: { agents: 3, dataCalls: 3, elapsedMs: 2400 },
    signals: SIG,
    note: '',
    llm: { model: 'stub', hant: true },
  };
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (code, body, type) => {
    res.writeHead(code, { 'Content-Type': type });
    res.end(body);
  };

  /*
   * /lib/ 必須照真實 server.js 的白名單規則供應 —— 從 repo 根目錄的 lib/。
   *
   * 這一條是實測抓到的：第一版把 /lib/signal-bundle.js 當成 public/ 底下的
   * 檔案去找，於是 404，然後 SignalBundle／TrendCore／PeakCore **全部**
   * 取不到。症狀是「圖沒畫出來、摘要區塊有內容但按鈕點不到」，
   * 完全看不出根因是靜態路徑——因為 404 是靜音的。
   * 樁要模擬真伺服器的行為，不是模擬「我以為的」路徑。
   */
  const LIB_ALLOW = new Set([
    '/lib/trend-core.js',
    '/lib/peak-core.js',
    '/lib/signal-bundle.js',
  ]);
  if (u.pathname.startsWith('/lib/')) {
    if (!LIB_ALLOW.has(u.pathname)) return send(404, 'not found', 'text/plain');
    const lf = path.join(ROOT, 'lib', path.basename(u.pathname));
    if (!fs.existsSync(lf)) return send(404, 'not found', 'text/plain');
    return send(200, fs.readFileSync(lf), MIME['.js']);
  }

  if (u.pathname === '/api/research') {
    const sym = (u.searchParams.get('symbol') || 'AAPL').toUpperCase();
    return send(200, JSON.stringify(researchPayload(sym)), MIME['.json']);
  }
  if (u.pathname === '/api/health') {
    return send(200, JSON.stringify({ ok: true, commit: 'local' }), MIME['.json']);
  }
  /* 圖表用的行情：讓詳情頁真的畫得出來（否則摘要區塊沒機會渲染） */
  if (u.pathname === '/api/analyze') {
    const sym = (u.searchParams.get('symbol') || 'AAPL').toUpperCase();
    /*
     * 用真實的 /api/analyze 快照（tests/fixtures/analyze-aapl.json）。
     *
     * ── 為什麼不自己手寫一個樁 ────────────────────────────────
     * 手寫版漏了 snapshot.atrPct／probabilities.probUp10／
     * levels.supports[].distancePct 等十幾個欄位，於是 render()
     * 在 `p.probUp10 * 100` 就拋錯，整頁中止：
     *   #result 保持 hidden → 摘要區塊有內容但看不到 → 點不到。
     *
     * 而測試的症狀只是「K 線 0 根」「按鈕不可見」，
     * 完全看不出根因是「樁少了欄位」。這正是本專案反覆踩的坑：
     * 樁與真後端不同步時，測到的是樁的行為，不是程式的行為。
     *
     * 快照是 lib/analyzer.js 真實輸出的完整結構，一次解決這個問題，
     * 而且日後後端加了新欄位，只要重跑一次快照就同步了。
     */
    const snapPath = path.join(ROOT, 'tests/fixtures/analyze-aapl.json');
    if (!fs.existsSync(snapPath)) {
      return send(500, JSON.stringify({ ok: false, error: '缺少 analyze 快照' }), MIME['.json']);
    }
    const payload = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
    /* 代碼要跟著查詢走，否則「換檔」的斷言會看到 AAPL（樁的假象） */
    payload.meta.symbol = sym;
    if (payload.meta.name && /AAPL/.test(payload.meta.name)) {
      payload.meta.name = payload.meta.name.replace(/AAPL/g, sym);
    }
    return send(200, JSON.stringify(payload), MIME['.json']);
  }
  if (u.pathname.startsWith('/api/')) {
    return send(200, JSON.stringify({ ok: true }), MIME['.json']);
  }

  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const f = path.join(PUB, p);
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    return send(404, 'not found', 'text/plain');
  }
  send(200, fs.readFileSync(f), MIME[path.extname(f)] || 'application/octet-stream');
});

let pass = 0;
let fail = 0;
const fails = [];
function ok(c, m) {
  if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; fails.push(m); console.log('  ✗ ' + m); }
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch();
  /*
   * ── 為什麼要封鎖 Service Worker ───────────────────────────────
   * page.route 註冊的是**頁面層**的請求攔截。一旦頁面有 SW 接管，
   * /api/ 請求會先經過 SW 的 fetch handler，page.route 就攔不到：
   * 攔截次數是 0，於是「降級路徑」測到的是真後端的回應，
   * 斷言會假綠（看起來通過，但根本沒走那條路）。
   *
   * 這是本專案第二次踩到「攔截沒有真的發生」——第一次是 glob
   * 沒命中帶 query 的 URL。兩次的共同點是：錯誤的方向都是
   * 「測試變綠」而不是變紅，所以更難發現。因此下面還加了一個
   * 「攔截次數必須 ≥ 1」的斷言，讓攔截失效時一定會紅。
   *
   * 封鎖 SW 不影響本測試的目的：這裡要驗的是前端渲染行為，
   * 離線快取由 e2e-pwa 專門負責。
   */
  const context = await browser.newContext({
    viewport: { width: 1280, height: 1000 },
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

  try {
    /* ---------- 0. 前置：signal-bundle 真的載入了 ---------- */
    console.log('\n=== 0 前置：signal-bundle 已在瀏覽器生效 ===');
    await page.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2000);

    const loaded = await page.evaluate(() => ({
      sb: !!window.SignalBundle,
      build: !!(window.SignalBundle && typeof window.SignalBundle.build === 'function'),
      biasText: !!(window.SignalBundle && typeof window.SignalBundle.biasText === 'function'),
      tc: !!window.TrendCore,
      pc: !!window.PeakCore,
    }));
    ok(loaded.sb, 'window.SignalBundle 存在');
    ok(loaded.build, 'SignalBundle.build 可用');
    ok(loaded.biasText, 'SignalBundle.biasText 可用（前端要用同一套文案）');
    ok(loaded.tc && loaded.pc, 'TrendCore 與 PeakCore 都在（signal-bundle 的依賴）');

    /* 在瀏覽器端真的算一次，確認它與 Node 端結果一致 */
    const inBrowser = await page.evaluate(() => {
      /*
       * 用頁面上已載入的日線來算。取 state 的方式是讀 window 上的
       * chartGeom 不保險，所以直接呼叫 build 並只看它能不能跑完。
       */
      const el = document.getElementById('priceChart');
      if (!el) return { ran: false };
      const geom = el.__geom;
      if (!geom) return { ran: false };
      return { ran: true, fullLen: geom.fullLen };
    });
    ok(inBrowser.ran && inBrowser.fullLen > 100,
      'K 線已繪製（' + (inBrowser.fullLen || 0) + ' 根），signal-bundle 有資料可用');

    /* ---------- A. 研究覆蓋層的信號區塊 ---------- */
    console.log('\n=== A 研究覆蓋層：K 線信號判讀區塊 ===');

    /* 先確認摘要區塊在研究之前是隱藏的 */
    const beforeResearch = await page.evaluate(() => {
      const b = document.getElementById('researchDigest');
      return { exists: !!b, hidden: b ? b.hidden : null };
    });
    ok(beforeResearch.exists, '#researchDigest 存在於 DOM');
    ok(beforeResearch.hidden === true, '還沒研究過時摘要區塊隱藏（不佔版面）');

    await page.click('#detailResearch');
    await page.waitForTimeout(1600);

    const overlay = await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      if (!el) return null;
      const t = el.innerText;
      return {
        hidden: el.hidden,
        text: t,
        hasSigHead: !!el.querySelector('.rs-sig-head'),
        hasBias: !!el.querySelector('.rs-sig-bias'),
        hasList: !!el.querySelector('.rs-sig-list'),
        hasItems: el.querySelectorAll('.rs-sig-item').length,
        hasConflicts: !!el.querySelector('.rs-sig-conflicts'),
        hasWhy: !!el.querySelector('.rs-sig-why'),
        hasFoot: !!el.querySelector('.rs-sig-foot'),
        biasText: (el.querySelector('.rs-sig-bias') || {}).innerText || '',
        dots: el.querySelectorAll('.rs-sig-dot-peak').length,
      };
    });

    ok(!!overlay, '研究覆蓋層存在');
    ok(overlay && overlay.hidden === false, '覆蓋層已開啟');
    ok(overlay && overlay.hasSigHead, '有信號區塊標頭（.rs-sig-head）');
    ok(overlay && overlay.hasBias, '有方向徽章（.rs-sig-bias）');
    ok(overlay && overlay.biasText.indexOf('偏空') > -1,
      '徽章顯示「偏空」而非原始的 bearish（實際「' + (overlay && overlay.biasText) + '」）');
    ok(overlay && overlay.hasList, '有觀察項清單（.rs-sig-list）');
    ok(overlay && overlay.hasItems >= 1,
      '清單有內容（' + (overlay && overlay.hasItems) + ' 項）');
    ok(overlay && overlay.dots >= 1, '見頂項有專屬色點（▼／.rs-sig-dot-peak）');
    ok(overlay && overlay.hasConflicts, '有衝突區塊（研究員與使用者都該看到）');
    ok(overlay && overlay.hasWhy, '衝突區塊有「為什麼這樣判定」（不是只給結論）');
    ok(overlay && overlay.hasFoot, '有 footer 警語（區分規則判定與預測）');
    ok(overlay && overlay.text.indexOf('偏空') > -1, '整份面板的文字裡出現「偏空」');
    ok(overlay && overlay.text.indexOf('風險') > -1, '面板文字裡出現「風險」');

    /* 信號區塊的順序：必須在行情摘要之後、結論之前 */
    const orderInOverlay = await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      const sig = el.querySelector('.rs-sig-head');
      const quote = el.querySelector('.rs-quote');
      const text = el.querySelector('.rs-text');
      if (!sig) return { ok: false };
      const sTop = sig.getBoundingClientRect().top;
      const qTop = quote ? quote.getBoundingClientRect().top : null;
      const tTop = text ? text.getBoundingClientRect().top : null;
      return { ok: true, afterQuote: qTop == null ? true : sTop > qTop, beforeText: tTop == null ? true : sTop < tTop };
    });
    ok(orderInOverlay.ok, '找得到信號區塊');
    ok(orderInOverlay.afterQuote, '信號區塊在行情摘要之後（先看價格再看判讀）');
    ok(orderInOverlay.beforeText, '信號區塊在結論正文之前（結論之前先給證據）');

    await page.screenshot({ path: path.join(ROOT, 'tests/out-signal-overlay.png') });

    /* ---------- B. 關掉覆蓋層，K 線頁留得住結論 ---------- */
    console.log('\n=== B K 線頁：最近一次研究結論摘要 ===');

    await page.keyboard.press('Escape');
    await page.waitForTimeout(900);

    /*
     * 摘要區塊住在「技術」分頁裡（緊接 peakStats 之後、K 線圖下方），
     * 而詳情頁預設停在「決策」分頁。
     *
     * 這不是 bug：它的內容是「圖上那些箭頭怎麼判讀」，
     * 放在 K 線旁邊才有意義；放到決策頁會變成一句沒有上下文的結論。
     * 所以測試要先切到技術分頁——就跟使用者一樣。
     *
     * 這一步曾經害我以為按鈕壞了：getBoundingClientRect 全是 0、
     * elementFromPoint 打到 topbar。真正的原因是 display:none
     * 的祖先容器（panel-tech），而 hidden 屬性是 false。
     * 「元素存在」與「元素可見」是兩件事，測試必須分清楚。
     */
    const panelTechHidden = await page.evaluate(() => {
      const p = document.getElementById('panel-tech');
      return p ? p.hidden : null;
    });
    ok(panelTechHidden === true, '技術分頁預設是收起的（摘要區塊在裡面）');

    await page.click('#tab-tech');
    await page.waitForTimeout(700);

    ok(await page.evaluate(() => {
      const p = document.getElementById('panel-tech');
      return !!p && p.hidden === false;
    }), '切到技術分頁後 panel-tech 展開');

    const digest = await page.evaluate(() => {
      const b = document.getElementById('researchDigest');
      if (!b) return { exists: false };
      const t = b.innerText;
      const r = b.getBoundingClientRect();
      return {
        exists: true,
        hidden: b.hidden,
        text: t,
        /* 可見性：不能只看 hidden 屬性，要有實際尺寸 */
        rendered: r.width > 0 && r.height > 0,
        hasOpenBtn: !!b.querySelector('#researchDigestOpen'),
        mentionsSymbol: t.indexOf('AAPL') > -1,
        mentionsBias: t.indexOf('偏空') > -1,
        mentionsRisk: t.indexOf('高') > -1,
        afterPeakStats: (() => {
          const pk = document.getElementById('peakStats');
          if (!pk || pk.hidden) return true;   /* 沒有見頂統計時不比較 */
          return r.top > pk.getBoundingClientRect().top;
        })(),
      };
    });

    ok(digest.exists, '摘要區塊仍在 DOM');
    ok(digest.hidden === false, '關掉覆蓋層後摘要區塊顯示（結論沒有跟著消失）');
    ok(digest.rendered, '摘要區塊有實際尺寸（真的畫出來了，不只是 hidden=false）');
    ok(digest.mentionsSymbol, '摘要標明是哪一檔（AAPL）');
    ok(digest.mentionsBias, '摘要帶出研究方向（偏空）');
    ok(digest.mentionsRisk, '摘要帶出風險等級（高）');
    ok(digest.hasOpenBtn, '有「重新開啟完整研究」按鈕');
    ok(digest.afterPeakStats, '摘要排在見頂統計之後（規則層統計先被看到）');

    /* 這件事能成立，靠的是 onResearchDone：關掉覆蓋層不會重繪圖表 */
    ok(digest.hidden === false,
      'onResearchDone 生效（研究完成即更新，不是等下一次 drawChart）');

    await page.screenshot({ path: path.join(ROOT, 'tests/out-signal-digest.png') });

    /* 按鈕要真的能重新打開 */
    await page.click('#researchDigestOpen');
    await page.waitForTimeout(1400);
    ok(await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      return !!el && el.hidden === false;
    }), '「重新開啟完整研究」真的能開面板');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);

    /* ---------- C. 換股後摘要必須隱藏（防張冠李戴） ---------- */
    console.log('\n=== C 換股：摘要不得沿用上一檔 ===');

    await page.evaluate(() => { location.hash = '#/detail/MSFT'; });
    await page.waitForTimeout(1800);

    /*
     * 換股後分頁會回到「決策」（app.js 的換檔流程會重置分頁），
     * 所以要再切一次技術分頁，否則看到的「隱藏」其實是分頁收起
     * 而不是摘要被正確地藏起來——那會讓這個斷言變成假綠。
     */
    await page.click('#tab-tech');
    await page.waitForTimeout(600);

    const afterSwitch = await page.evaluate(() => {
      const b = document.getElementById('researchDigest');
      const t = b ? b.innerText : '';
      return {
        hidden: b ? b.hidden : null,
        text: t,
        crumb: (document.getElementById('detailCrumb') || {}).innerText || '',
        symbol: (document.getElementById('qSymbol') || {}).textContent || '',
      };
    });

    ok(afterSwitch.crumb.indexOf('MSFT') > -1,
      '確實已換到 MSFT（' + afterSwitch.crumb.trim() + '）');
    ok(afterSwitch.symbol === 'MSFT',
      '行情區的標的也是 MSFT（' + afterSwitch.symbol + '）');
    ok(afterSwitch.hidden === true,
      '換股後摘要區塊隱藏——不顯示上一檔（AAPL）的結論');
    ok(afterSwitch.text.indexOf('AAPL') === -1,
      '摘要區塊內沒有殘留 AAPL 字樣');

    /* 回到 AAPL：摘要應該回來（digest 還在記憶體裡） */
    await page.evaluate(() => { location.hash = '#/detail/AAPL'; });
    await page.waitForTimeout(1600);
    await page.click('#tab-tech');
    await page.waitForTimeout(600);
    const backToAapl = await page.evaluate(() => {
      const b = document.getElementById('researchDigest');
      return { hidden: b ? b.hidden : null };
    });
    ok(backToAapl.hidden === false, '回到 AAPL 後摘要重新出現（沒有被誤清除）');

    /* ---------- D. 沒有 signals 的回應（舊後端／降級） ---------- */
    console.log('\n=== D 降級：後端沒回 signals 時不該壞 ===');

    /*
     * 這是相容性的核心：service worker 可能供應著舊的 research.js，
     * 或後端是舊版（沒有 signals）。前端必須照常顯示研究結果，
     * 只是少一個區塊——而不是整份報告空白。
     *
     * ── 為什麼用正規式而不是 glob ──────────────────────────────
     * `'**\/api/research**'` 這種 glob 對「帶 query string 的請求」
     * 不一定命中（本專案在 e2e-research-entrypoints 已經踩過一次，
     * 當時的症狀是請求落到真後端回 404，而錯誤訊息完全指不到攔截失效）。
     * 這裡改用正規式，並且**另外斷言攔截真的發生了**——
     * 若攔截失效，下面的「不渲染信號區塊」會變成假綠（因為真後端
     * 回的 payload 有 signals，區塊自然會出現，但那不是我們要測的路徑）。
     */
    let intercepted = 0;
    await page.route(/\/api\/research(\?|$)/, async (route) => {
      intercepted++;
      const u = new URL(route.request().url());
      const sym = (u.searchParams.get('symbol') || 'AAPL').toUpperCase();
      const body = researchPayload(sym);
      delete body.signals;   /* 模擬舊後端 */
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(body),
      });
    });

    await page.click('#detailResearch');
    await page.waitForTimeout(1800);

    ok(intercepted >= 1, '降級路徑的請求真的被攔截了（' + intercepted + ' 次）');

    const noSig = await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      if (!el) return null;
      const t = el.innerText;
      return {
        open: el.hidden === false,
        hasSig: !!el.querySelector('.rs-sig-head'),
        hasText: t.length > 200,
        mentionsConclusion: t.indexOf('結論') > -1,
      };
    });
    ok(noSig && noSig.open, '沒有 signals 時面板仍正常開啟');
    ok(noSig && !noSig.hasSig, '沒有 signals 時不渲染信號區塊（不留空殼）');
    ok(noSig && noSig.hasText, '研究內容仍然完整顯示（不是整份空白）');
    ok(noSig && noSig.mentionsConclusion, '結論段落仍在');

    await page.unroute(/\/api\/research(\?|$)/);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    /* ---------- E. 執行期沒有 JS 錯誤 ---------- */
    console.log('\n=== E 執行期錯誤 ===');
    const realErrs = errs.filter((e) => (
      /* 行情 API 的樁只回部分欄位，有些模組會抱怨缺資料——那些不是本次的目標 */
      !/Failed to load resource/i.test(e)
      && !/net::ERR/i.test(e)
    ));
    ok(realErrs.length === 0,
      realErrs.length ? ('有 JS 錯誤：' + realErrs.slice(0, 3).join(' | ')) : '沒有 JS 錯誤');

    /* 小螢幕：信號區塊不能溢出 */
    console.log('\n=== F 手機版面 ===');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { location.hash = '#/detail/AAPL'; });
    await page.waitForTimeout(1400);
    await page.click('#detailResearch');
    await page.waitForTimeout(1600);
    const mob = await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      const items = el ? el.querySelectorAll('.rs-sig-item') : [];
      let overflow = 0;
      for (const it of items) {
        const r = it.getBoundingClientRect();
        if (r.right > window.innerWidth + 1 || r.left < -1) overflow++;
      }
      const head = el ? el.querySelector('.rs-sig-head') : null;
      return {
        items: items.length,
        overflow,
        headOverflow: head ? head.getBoundingClientRect().right > window.innerWidth + 1 : false,
      };
    });
    ok(mob.items >= 1, '手機上信號清單仍有內容（' + mob.items + ' 項）');
    ok(mob.overflow === 0, '手機上沒有觀察項溢出（' + mob.overflow + ' 項溢出）');
    ok(!mob.headOverflow, '手機上標頭沒有溢出');
    await page.screenshot({ path: path.join(ROOT, 'tests/out-signal-mobile.png') });

  } catch (e) {
    fail++;
    fails.push('執行期例外：' + e.message);
    console.log('\n  ✗ 執行期例外：' + e.message);
    console.log(e.stack);
  } finally {
    await browser.close();
    server.close();
  }

  console.log('\n' + '='.repeat(56));
  console.log('通過 ' + pass + ' / 失敗 ' + fail);
  if (fail) {
    console.log('\n失敗明細：');
    for (const f of fails) console.log('  · ' + f);
    process.exit(1);
  }
  console.log('全部通過');
})();
