#!/usr/bin/env node
'use strict';

/**
 * 研究按鈕的三個接入點 — 瀏覽器實測（自足，不需外部伺服器）
 * ==========================================================
 *
 * 執行：node tests/e2e-research-entrypoints.cjs
 *
 * 驗證：K 線分析（詳情頁）與推介追蹤（表格操作欄）兩處的「研究」按鈕
 * 真的存在、真的能按、按了真的開出**正確那一檔**的面板。
 *
 * ── 為什麼這一支不進 test:offline，但也不依賴任何外部服務 ──────
 * 它需要 Chromium（Playwright），比純字串斷言慢兩個數量級；
 * 但它在**本檔內建了一個 http 伺服器**，供應 public/ 並用假資料
 * 回應 /api/research 與 /api/tracker。所以它不需要後端、不需要
 * LLM、不連外網——任何時候都能重跑，結果穩定。
 *
 * ── 為什麼 API 樁要做進伺服器，而不是用 page.route ────────────
 * 先前踩過：page.route('**\/api/**') 對帶 query string 的請求
 * （/api/research?symbol=AAPL&agents=3…）沒有命中，請求直接落到
 * 真實後端回 404。錯的是「攔截」，但錯誤訊息說的是「後端回 404」，
 * 完全指不到真正的原因，白白排查很久。
 * 樁做在伺服器裡就沒有「有沒有攔到」這個問題——請求一定先經過它。
 *
 * ── 樁必須依查詢參數回應，不可寫死 ────────────────────────────
 * 這條是實測中真正抓到的一次誤判：樁寫死回 symbol:'AAPL'，
 * 於是「換檔後研究 MSFT」的斷言在面板裡看到 AAPL，測試失敗——
 * 而實作其實是正確的（面板只顯示 MSFT，MSFT 也只被請求一次）。
 * 一個會誤報的測試比沒有測試更糟，所以樁要模擬真實後端的行為。
 *
 * ── 為什麼要驗「換檔」這個情境 ────────────────────────────────
 * 詳情頁的當前標的有三個可能不一致的來源（hash／輸入框／已載入
 * 的 state.data）。換檔的空窗期最容易出錯：麵包屑已經是 MSFT，
 * 但 state.data 還是 AAPL。若按鈕讀錯來源，就會在研究請求送出時
 * 拿到上一檔——一份關於另一家公司的完整報告，而且不會報任何錯。
 * 這一支用真實的換檔流程把那個情境重現出來。
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const PUB = path.join(ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

const RESEARCH = {
  ok: true, symbol: 'AAPL',
  question: '請從多個角度研究 AAPL',
  mode: 'rule',
  answer: '## 結論\n多方與空方各有論據，整體偏中性。\n\n- 需求端仍穩\n- 估值偏高',
  quote: { last: 231.4, chgPct: 0.82, asOf: new Date().toISOString() },
  research: [
    { role: 'bull', title: '多方論點', status: 'ok', ms: 900, text: '服務業務成長支撐毛利。' },
    { role: 'bear', title: '空方論點', status: 'ok', ms: 800, text: '硬體換機週期拉長。' },
  ],
  stats: { agents: 2, dataCalls: 2, elapsedMs: 1700 },
  note: '未經彙整（測試樁）',
  llm: { model: null, hant: true },
};

function trackerPayload() {
  return {
    records: [
      { id: 'r1', symbol: 'AAPL', name: 'Apple Inc.', pickDate: '2026-11-20', status: 'holding',
        buyZone: { low: 225, high: 232 }, targetPrice: 250, stopPrice: 210,
        entry: { price: 228, shares: 4 }, last: 231.4, chgPct: 0.82,
        pnlUsd: 13.6, returnPct: 1.49, holdDays: 5, watched: false,
        reasons: ['服務業務成長'], params: { maxDistAtr: 2 } },
      { id: 'r2', symbol: 'MSFT', name: 'Microsoft', pickDate: '2026-11-21', status: 'pending',
        buyZone: { low: 400, high: 412 }, targetPrice: 450, stopPrice: 380,
        entry: null, last: 405.2, chgPct: -0.3, pnlUsd: null, returnPct: null,
        holdDays: 0, watched: true },
    ],
    summary: { totalPnlUsd: 13.6, realizedReturnPct: null, openCount: 2 },
    statusLabel: { pending: '待買入', holding: '持倉中', target_hit: '已止賺', stop_hit: '已止蝕' },
    statusOrder: ['pending', 'holding', 'target_hit', 'stop_hit'],
    updatedAt: new Date().toISOString(),
  };
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const send = (code, body, type) => { res.writeHead(code, { 'Content-Type': type }); res.end(body); };
  /* 樁必須依查詢的 symbol 回應，不可寫死。
     寫死 AAPL 會讓「換檔後研究 MSFT」的斷言出現 AAPL——
     那是樁的假象，會把一個正確的實作判成錯的。 */
  if (u.pathname === '/api/research') {
    const sym = (u.searchParams.get('symbol') || 'AAPL').toUpperCase();
    const r = JSON.parse(JSON.stringify(RESEARCH));
    r.symbol = sym;
    r.question = '請從多個角度研究 ' + sym;
    r.answer = '## 結論\n' + sym + ' 多方與空方各有論據，整體偏中性。\n\n- 需求端仍穩\n- 估值偏高';
    r.research = r.research.map((x) => Object.assign({}, x, { text: x.text + '（' + sym + '）' }));
    return send(200, JSON.stringify(r), MIME['.json']);
  }
  if (u.pathname === '/api/tracker') return send(200, JSON.stringify(trackerPayload()), MIME['.json']);
  if (u.pathname === '/api/health') return send(200, JSON.stringify({ ok: true, commit: 'local' }), MIME['.json']);
  if (u.pathname.startsWith('/api/')) return send(200, JSON.stringify({ ok: true }), MIME['.json']);

  let p = u.pathname === '/' ? '/index.html' : u.pathname;
  const f = path.join(PUB, p);
  if (!f.startsWith(PUB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    return send(404, 'not found', 'text/plain');
  }
  send(200, fs.readFileSync(f), MIME[path.extname(f)] || 'application/octet-stream');
});

let pass = 0, fail = 0; const fails = [];
function ok(c, m) { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; fails.push(m); console.log('  ✗ ' + m); } }

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const BASE = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

  try {
    /* ---------- A. K 線分析（詳情頁） ---------- */
    console.log('\n=== A K 線分析：詳情頁的研究按鈕 ===');
    await page.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);

    const barVisible = await page.evaluate(() => {
      const b = document.getElementById('detailBar');
      return !!b && !b.hidden;
    });
    ok(barVisible, '#detailBar 在詳情頁顯示');

    const btn = await page.evaluate(() => {
      const b = document.getElementById('detailResearch');
      if (!b) return null;
      const r = b.getBoundingClientRect();
      const cs = getComputedStyle(b);
      return { hidden: b.hidden, text: b.innerText.trim(), w: r.width, h: r.height,
        fontSize: parseFloat(cs.fontSize), display: cs.display, tag: b.tagName,
        href: b.getAttribute('href'), cursor: cs.cursor };
    });
    ok(!!btn, '#detailResearch 存在');
    ok(btn && btn.tag === 'BUTTON', '是 <button> 而不是 <a>（' + (btn && btn.tag) + '）');
    ok(btn && btn.href === null, '沒有 href（研究不是路由）');
    ok(btn && btn.hidden === false, '有標的時顯示');
    ok(btn && btn.text === '研究', '按鈕文字為「研究」（實際「' + (btn && btn.text) + '」）');
    ok(btn && btn.w > 0 && btn.h && btn.h >= 28, '觸控目標足夠（' + (btn && Math.round(btn.w)) + '×' + (btn && Math.round(btn.h)) + '）');
    ok(btn && btn.fontSize >= 12.5, '字級 ' + (btn && btn.fontSize) + 'px ≥ 12.5px');
    ok(btn && btn.display !== 'none', 'display 不是 none（hidden 屬性生效中會是 none）');

    /* 位置：必須在返回列、麵包屑之後 */
    const order = await page.evaluate(() => {
      const bar = document.getElementById('detailBar');
      const back = document.getElementById('detailBack');
      const crumb = document.getElementById('detailCrumb');
      const rb = document.getElementById('detailResearch');
      const rbBox = rb.getBoundingClientRect();
      const barBox = bar.getBoundingClientRect();
      return { inside: bar.contains(rb), afterBack: rbBox.left > back.getBoundingClientRect().left,
        afterCrumb: rbBox.left > crumb.getBoundingClientRect().left,
        inBarRow: Math.abs(rbBox.top - barBox.top) < barBox.height };
    });
    ok(order.inside, '按鈕在 #detailBar 內');
    ok(order.afterBack, '在「返回」右側');
    ok(order.afterCrumb, '在麵包屑右側');

    /* 點擊 → 開面板 */
    await page.click('#detailResearch');
    await page.waitForTimeout(900);
    const opened = await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      return { exists: !!el, hidden: el ? el.hidden : null,
        sym: el ? (el.innerText.match(/AAPL/) || [null])[0] : null };
    });
    ok(opened.exists && opened.hidden === false, '點擊後研究面板開啟');
    ok(opened.sym === 'AAPL', '面板顯示的標的是 AAPL（不是別的股票）');
    await page.screenshot({ path: path.join(ROOT, 'tests/out-detail-research.png') });

    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
    ok(await page.evaluate(() => document.getElementById('rsOverlay').hidden === true), 'Esc 可關閉');

    /* 換檔情境：hash 改變後按研究，必須研究新的一檔 */
    await page.evaluate(() => { location.hash = '#/detail/MSFT'; });
    await page.waitForTimeout(1200);
    const afterSwitch = await page.evaluate(() => {
      const b = document.getElementById('detailResearch');
      return { hidden: b.hidden, crumb: document.getElementById('detailCrumb').innerText.trim() };
    });
    ok(afterSwitch.hidden === false, '換檔後按鈕仍顯示');
    ok(afterSwitch.crumb.indexOf('MSFT') > -1, '麵包屑已變成 MSFT（' + afterSwitch.crumb + '）');
    await page.click('#detailResearch');
    await page.waitForTimeout(900);
    const sym2 = await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      const t = el ? el.innerText : '';
      return { msft: t.indexOf('MSFT') > -1, aapl: t.indexOf('AAPL') > -1 };
    });
    ok(sym2.msft, '換檔後研究的是 MSFT（與麵包屑一致）');
    ok(!sym2.aapl, '換檔後面板中沒有殘留 AAPL');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);

    /* 非詳情頁：按鈕必須隱藏 */
    await page.evaluate(() => { location.hash = '#/predict'; });
    await page.waitForTimeout(800);
    ok(await page.evaluate(() => document.getElementById('detailResearch').hidden === true),
      '回到 #/predict 後按鈕隱藏（不殘留）');

    /* ---------- B. 推介追蹤 ---------- */
    console.log('\n=== B 推介追蹤：表格操作欄的研究按鈕 ===');
    await page.evaluate(() => { location.hash = '#/tracker'; });
    await page.waitForTimeout(1500);

    const trInfo = await page.evaluate(() => {
      const rows = document.querySelectorAll('#trBody tr.tr-row');
      const btns = document.querySelectorAll('#trBody [data-act="research"]');
      const first = btns[0];
      if (!first) return { rows: rows.length, btns: 0 };
      const r = first.getBoundingClientRect();
      const cs = getComputedStyle(first);
      return { rows: rows.length, btns: btns.length, tag: first.tagName,
        href: first.getAttribute('href'), text: first.innerText.trim(),
        sym: first.getAttribute('data-symbol'),
        w: r.width, h: r.height, fontSize: parseFloat(cs.fontSize),
        borderStyle: cs.borderStyle };
    });
    ok(trInfo.rows >= 2, '表格有資料列（' + trInfo.rows + ' 列）');
    ok(trInfo.btns === trInfo.rows, '每一列都有研究按鈕（' + trInfo.btns + '/' + trInfo.rows + '）');
    ok(trInfo.tag === 'BUTTON', '是 <button> 而不是 <a>（' + trInfo.tag + '）');
    ok(trInfo.href === null, '沒有 href（不會產生假路由）');
    ok(trInfo.text === '研究', '文字為「研究」（實際「' + trInfo.text + '」）');
    ok(trInfo.sym === 'AAPL', '帶 data-symbol（' + trInfo.sym + '）');
    ok(trInfo.h >= 28, '觸控高度 ' + Math.round(trInfo.h) + 'px ≥ 28');
    ok(trInfo.fontSize >= 12.5, '字級 ' + trInfo.fontSize + 'px ≥ 12.5px');
    ok(trInfo.borderStyle === 'dashed', '虛線邊框與其他操作鈕區分（' + trInfo.borderStyle + '）');

    /* 「個股分析」仍是連結 */
    const detailLink = await page.evaluate(() => {
      const a = document.querySelector('#trBody a.tr-op-detail');
      return a ? { tag: a.tagName, href: a.getAttribute('href') } : null;
    });
    ok(detailLink && detailLink.tag === 'A' && /^#\/detail\//.test(detailLink.href || ''),
      '「個股分析」維持 <a href="#/detail/…">（可右鍵開新分頁）');

    /* 點第二列（MSFT）的研究 → 必須研究 MSFT */
    await page.evaluate(() => {
      const b = document.querySelectorAll('#trBody [data-act="research"]')[1];
      b.scrollIntoView({ block: 'center' });
      b.click();
    });
    await page.waitForTimeout(900);
    const trOpen = await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      const t = el ? el.innerText : '';
      return { hidden: el ? el.hidden : null, msft: t.indexOf('MSFT') > -1, aapl: t.indexOf('AAPL') > -1 };
    });
    ok(trOpen.hidden === false, '點擊推介列的研究 → 面板開啟');
    ok(trOpen.msft, '研究的是該列的 MSFT');
    ok(!trOpen.aapl, '不是別列的 AAPL');
    await page.screenshot({ path: path.join(ROOT, 'tests/out-tracker-research.png') });

    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    /* 重繪後按鈕仍可點（事件委派的關鍵驗證） */
    const redrawOk = await page.evaluate(async () => {
      const before = document.querySelectorAll('#trBody [data-act="research"]').length;
      // 觸發重繪：切狀態篩選
      const tab = document.querySelector('.tr-st-tab');
      if (tab) tab.click();
      await new Promise((r) => setTimeout(r, 500));
      const btns = document.querySelectorAll('#trBody [data-act="research"]');
      if (!btns.length) return { ok: false, before, after: 0 };
      btns[0].click();
      await new Promise((r) => setTimeout(r, 700));
      const el = document.getElementById('rsOverlay');
      return { ok: !!el && el.hidden === false, before, after: btns.length };
    });
    ok(redrawOk.ok, '表格重繪後研究按鈕仍可點（事件委派有效）');
    await page.evaluate(() => { const el = document.getElementById('rsOverlay'); if (el) window.SA.research.close(); });
    await page.waitForTimeout(300);

    /* ---------- C. 手機 ---------- */
    console.log('\n=== C 手機版面 ===');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => { location.hash = '#/detail/AAPL'; });
    await page.waitForTimeout(1200);
    const mob = await page.evaluate(() => {
      const b = document.getElementById('detailResearch');
      const bar = document.getElementById('detailBar');
      if (!b) return null;
      const r = b.getBoundingClientRect(), br = bar.getBoundingClientRect();
      return { hidden: b.hidden, w: r.width, h: r.height, right: r.right,
        barRight: br.right, overflow: r.right > window.innerWidth + 1,
        barOverflowX: br.scrollWidth > br.clientWidth + 1 };
    });
    ok(mob && mob.hidden === false, '手機上詳情頁按鈕顯示');
    ok(mob && !mob.overflow, '按鈕沒有超出視窗（right ' + (mob && Math.round(mob.right)) + ' ≤ 390）');
    ok(mob && mob.h >= 28, '手機觸控高度 ' + (mob && Math.round(mob.h)) + 'px ≥ 28');
    await page.screenshot({ path: path.join(ROOT, 'tests/out-mobile-detail-research.png') });

    console.log('\n=== D 無 JS 錯誤 ===');
    const realErrs = errs.filter((e) => !/favicon|manifest|404 \(Not Found\)/i.test(e));
    ok(realErrs.length === 0, '全程無 JS 錯誤' + (realErrs.length ? '：' + realErrs.slice(0, 3).join(' | ') : ''));

  } finally {
    await browser.close();
    server.close();
  }

  console.log('\n' + '='.repeat(56));
  console.log(`  結果：${pass} 通過 / ${fail} 失敗`);
  console.log('='.repeat(56));
  if (fail) { console.log('\n失敗：'); fails.forEach((f) => console.log('  · ' + f)); }
  process.exit(fail ? 1 : 0);
})();
