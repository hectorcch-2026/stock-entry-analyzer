#!/usr/bin/env node
'use strict';

/**
 * 多智能體匯總 — 瀏覽器實測
 * ==========================
 *
 * 執行：node tests/e2e-consensus.cjs
 * 前提：本機伺服器已在跑（BASE，預設 5188）。**不需要 LLM**。
 *
 * ── 為什麼這支測試要攔截 /api/research，而不是真的跑一次研究 ──
 *
 * 真的跑一次研究要 20–60 秒、要 LLM 配額、而且**輸出每次都不一樣**。
 * 那三件事加起來會讓這支測試變成「偶爾紅、偶爾綠，看不出哪裡壞」——
 * 比沒有測試更糟（它訓練人忽略紅色）。
 *
 * 這裡要驗的是一個**純呈現契約**：
 *   給定一份已知的 consensus 結構，畫面上是否出現對應的區塊與文字。
 * 那是前端 renderConsensus 的職責，與 LLM 完全無關。
 *
 * 所以作法是：用 page.route 攔下 /api/research，回一份固定 JSON。
 * 這份 JSON 的每個欄位都對應 renderConsensus 的某個分支，包含：
 *   · lean = 'divided'          → 分歧必須畫成警示色，不能畫成偏多
 *   · againstRole 有一位         → 「逆著角色講」區塊要出現
 *   · disagreements 一組         → 證據面相反要列出
 *   · answer.relation = 'diverge' → 彙整與證據面相反要高亮
 *   · vsRules.relation = 'oppose' → 與圖形訊號相反要說明
 *   · 一位 failed                → 「未完成」欄要出現，且不計入分母
 *
 * ── 兩個必須先處理的坑（本專案踩過）────────────────────────
 * ① Service Worker 會繞過 page.route：Playwright 的 route 攔截在
 *    頁面發出的請求上生效，但 SW 自己發的 fetch 走的是另一條路。
 *    必須 serviceWorkers: 'block'，否則攔截永遠不會命中，
 *    而畫面會因為離線快取而「看起來正常」——一個假綠。
 * ② 攔截是否真的命中要斷言。若 route 註冊失敗（路徑寫錯、
 *    或 SW 搶先），測試照樣會通過（因為畫面可能來自快取）。
 *    所以計數 intercepted，並斷言 >= 1。
 */

const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const BASE = process.env.BASE || 'http://127.0.0.1:5188';
const ROOT = path.join(__dirname, '..');

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, msg) {
  if (cond) { pass++; console.log(`  ✓ ${msg}`); }
  else { fail++; failures.push(msg); console.log(`  ✗ ${msg}`); }
}
function section(s) { console.log(`\n=== ${s} ===`); }

/* ==================== 固定回應 ==================== */

/*
 * 資料抽到 tests/consensus-fixture.cjs，與幾何檢測共用。
 *
 * 為什麼要抽：幾何檢測驗的是「同一份資料畫出來的版面」，
 * 若兩邊各抄一份，改了一邊另一邊就會開始驗一個不存在的畫面——
 * 那種測試會一直是綠的，直到有人真的去看。
 *
 * 內容刻意選 divided + diverge + oppose 這個最壞組合：
 * 一致的樣本容易畫對（全部同一個顏色），而分歧的樣本才會逼出
 * 「有沒有把分歧畫成偏多」這個真正的問題。
 */
const FIXTURE = require('./consensus-fixture.cjs');

/* ==================== 主流程 ==================== */

(async () => {
  const browser = await chromium.launch();
  /*
   * serviceWorkers: 'block' 是**必要**選項，不是保險。
   *
   * 本專案有 Service Worker（public/sw.js）會攔截 fetch 並回快取。
   * 那個攔截發生在 SW 執行緒裡，**不經過 Playwright 的 page.route**。
   * 少了這一行，route 永遠不會命中（intercepted 停在 0），
   * 頁面會真的去打伺服器、等 20–60 秒，最後停在 loading——
   * 而測試的斷言會全部指向「前端沒渲染」，與真正的原因無關。
   *
   * 這個坑本專案在 e2e-trough-layer 已經踩過一次，這裡沿用同樣設法。
   */
  const context = await browser.newContext({
    viewport: { width: 1280, height: 960 },
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

  let intercepted = 0;

  try {
    /*
     * SW 必須擋掉。理由見上方 serviceWorkers: 'block'：
     * SW 的 fetch 不經過 page.route，攔截會靜默失效。
     */
    await page.route('**/api/research*', async (route) => {
      intercepted++;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FIXTURE),
      });
    });

    await page.goto(`${BASE}/#/screen`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(900);

    /* 用 SA.research.open 走完整路徑（含 loading → renderResult） */
    const hasApi = await page.evaluate(() => !!(window.SA && window.SA.research));
    ok(hasApi, 'SA.research 已載入（research.js 有送到瀏覽器）');

    await page.evaluate(() => window.SA.research.open('TEST'));

    const got = await page.waitForSelector('.rs-consensus', { timeout: 15000 })
      .then(() => true).catch(() => false);
    ok(got, '匯總區塊 .rs-consensus 有渲染出來');
    ok(intercepted >= 1, `攔截真的命中（intercepted=${intercepted}）`);

    if (!got) {
      /* 沒有匯總區塊時，把 body 的前 500 字印出來，否則完全不知道
         是「沒渲染」還是「渲染成別的形狀」。 */
      const dump = await page.evaluate(() => {
        const b = document.getElementById('rsBody');
        return b ? b.innerHTML.slice(0, 500) : '(no #rsBody)';
      });
      console.log('    → #rsBody 前 500 字：', dump);
    }

    section('A 匯總區塊的內容');

    const A = await page.evaluate(() => {
      const q = (s) => document.querySelector(s);
      const qa = (s) => Array.from(document.querySelectorAll(s));
      const txt = (s) => { const e = q(s); return e ? e.innerText.trim() : ''; };
      return {
        leanCls: (q('.rs-cons-lean') || {}).className || '',
        leanText: txt('.rs-cons-lean'),
        leanSub: txt('.rs-cons-lean-text'),
        colCount: qa('.rs-cons-col').length,
        evTotal: txt('.rs-cons-col-ev .rs-cons-col-n'),
        advTotal: txt('.rs-cons-col-adv .rs-cons-col-n'),
        advNote: txt('.rs-cons-col-adv .rs-cons-col-note'),
        evNote: txt('.rs-cons-col-ev .rs-cons-col-note'),
        badCol: !!q('.rs-cons-col-bad'),
        against: txt('.rs-cons-against'),
        diverge: txt('.rs-cons-diverge'),
        answerBox: !!q('.rs-cons-answer'),
        answerCls: (q('.rs-cons-answer') || {}).className || '',
        answerNote: txt('.rs-cons-answer-note'),
        rulesBox: !!q('.rs-cons-rules'),
        rulesCls: (q('.rs-cons-rules') || {}).className || '',
        rulesLine: txt('.rs-cons-rules-line'),
        how: qa('.rs-cons-how-list li').length,
        headNote: txt('.rs-consensus .rs-h3-note'),
      };
    });

    ok(A.leanText === '證據面分歧', `傾向標籤為「證據面分歧」（實際「${A.leanText}」）`);
    ok(/div/.test(A.leanCls),
      `分歧必須用 div 樣式而不是 pos/neg（實際 class="${A.leanCls}"）。`
      + '把分歧畫成偏多或偏空，是這個區塊最嚴重的誤讀。');
    ok(!/pos|neg/.test(A.leanCls), '分歧標籤不得帶 pos/neg 色');

    ok(A.colCount >= 3, `有三個以上的計數欄（實際 ${A.colCount}）`);
    ok(/2 份/.test(A.evTotal), `證據面分母為 2（實際「${A.evTotal}」）`);
    ok(/不計入/.test(A.advTotal), `對抗面標明「不計入」（實際「${A.advTotal}」）`);
    ok(/不構成投票|各算一票|不存在的共識/.test(A.advNote),
      '對抗面有說明「不能各算一票」');
    ok(A.badCol, '失敗／截斷時出現「未完成」欄');

    ok(/逆著角色講/.test(A.against), '「逆著角色講」區塊有出現');
    ok(/多方論點/.test(A.against) && /偏空/.test(A.against),
      '「逆著角色講」有指出是哪一位、結論是什麼');
    ok(/方向相反/.test(A.diverge), '證據面分歧有列出');

    ok(A.answerBox, '「彙整結論」對照區塊有出現');
    ok(/warn/.test(A.answerCls),
      `彙整與證據面相反時要用警示樣式（實際 class="${A.answerCls}"）`);
    ok(/最該被追問|相反/.test(A.answerNote), '彙整相反的說明文字有渲染');

    ok(A.rulesBox, '「與 K 線訊號的關係」區塊有出現');
    ok(/warn/.test(A.rulesCls),
      `與規則層相反時要用警示樣式（實際 class="${A.rulesCls}"）`);
    ok(/偏空/.test(A.rulesLine), '有印出規則層判定');

    ok(A.how === 3, `「怎麼讀」有 3 條（實際 ${A.how}）`);
    ok(/僅 2 份計入方向/.test(A.headNote),
      `標題右側標明「僅 N 份計入方向」（實際「${A.headNote}」）`);

    section('B 逐份報告卡片');

    const B = await page.evaluate(() => {
      const runs = Array.from(document.querySelectorAll('.rs-run'));
      return {
        n: runs.length,
        roles: runs.map((r) => {
          const e = r.querySelector('.rs-role');
          return e ? e.innerText.trim() : '';
        }),
        stances: runs.map((r) => {
          const e = r.querySelector('.rs-stance');
          return e ? e.innerText.trim() : '';
        }),
        against: runs.filter((r) => r.querySelector('.rs-against')).length,
        excerpts: runs.filter((r) => r.querySelector('.rs-run-excerpt')).length,
        details: runs.filter((r) => r.querySelector('.rs-run-more')).length,
        empty: runs.filter((r) => r.querySelector('.rs-run-empty')).length,
      };
    });

    ok(B.n === 6, `六位研究員都渲染（實際 ${B.n}）`);
    ok(B.roles.filter((r) => r === '被指派立場').length === 2,
      `bull/bear 標為「被指派立場」（實際 ${JSON.stringify(B.roles)}）`);
    ok(B.roles.filter((r) => r === '不給方向').length === 1,
      'risk 標為「不給方向」');
    ok(B.roles.filter((r) => r === '證據面').length === 3,
      `technical/fundamental/news 標為「證據面」（實際 ${JSON.stringify(B.roles)}）`);
    ok(B.stances.filter((s) => /偏空/.test(s)).length >= 2, '有研究員顯示偏空立場');
    ok(B.stances.filter((s) => /偏多/.test(s)).length >= 1, '有研究員顯示偏多立場');
    ok(B.against === 1, `恰有一位標「逆著角色講」（實際 ${B.against}）`);
    ok(B.excerpts === 5, `有報告的 5 位都有摘要（實際 ${B.excerpts}）`);
    ok(B.details === 5, `有報告的 5 位都有「展開完整報告」（實際 ${B.details}）`);
    ok(B.empty === 1, `失敗的那一位顯示「沒有產出報告」（實際 ${B.empty}）`);

    section('C 展開完整報告');

    /* 點開第一位有報告的 <details>，確認報告正文真的被渲染成區塊。
       不能只斷言 <details> 存在——內容可能是空的。 */
    const opened = await page.evaluate(() => {
      const d = document.querySelector('.rs-run-more');
      if (!d) return { ok: false, why: '找不到 details' };
      d.open = true;
      const full = d.querySelector('.rs-run-full');
      return {
        ok: true,
        hasFull: !!full,
        paras: full ? full.querySelectorAll('p, h4, h5, li').length : 0,
        text: full ? full.innerText.trim().slice(0, 40) : '',
      };
    });
    ok(opened.ok && opened.hasFull, '展開後有 .rs-run-full 容器');
    ok(opened.paras > 0, `報告正文有渲染成區塊（${opened.paras} 個元素）`);

    section('D 匯總不得影響既有的訊號與統計');

    const D = await page.evaluate(() => ({
      /* 訊號區塊是上一輪加的，不能被新的匯總擠掉 */
      sig: !!document.querySelector('.rs-signals'),
      stat: !!document.querySelector('.rs-block-stats'),
      report: !!document.querySelector('.rs-report'),
    }));
    ok(D.sig, 'K 線訊號區塊仍在');
    ok(D.stat, '統計區塊仍在');
    ok(D.report, '研究結論正文仍在');

    /*
     * 順序：匯總必須在逐份報告之前。這是資訊架構的主張，
     * 不是實作細節——反過來會讓使用者先讀六份才看到匯總。
     *
     * ⚠ 兩個 index 必須取自**同一份節點清單**。
     * 第一版分別用 `#rsBody > .rs-block` 與
     * `#rsBody > .rs-block, .rs-meta, .rs-note` 各查一次，
     * 於是 .rs-meta / .rs-note 讓兩邊差了一格，程式完全正確
     * 而斷言仍然失敗——一個會誤報的測試比沒有測試更糟。
     */
    const order = await page.evaluate(() => {
      const blocks = Array.from(document.querySelectorAll('#rsBody > .rs-block'));
      return {
        cons: blocks.findIndex((b) => b.classList.contains('rs-consensus')),
        runs: blocks.findIndex((b) => !!b.querySelector('.rs-runs')),
        total: blocks.length,
      };
    });
    ok(order.cons >= 0 && order.runs >= 0 && order.cons < order.runs,
      `匯總排在逐份報告之前（匯總 #${order.cons} vs 逐份 #${order.runs}，共 ${order.total} 個區塊）`);

    section('E 無 JS 錯誤');

    /* 排除已知的、與本功能無關的網路錯誤（攔截掉的 API 之外的請求
       在測試環境可能失敗）。只抓真正的 JS 例外。 */
    const jsErrs = errs.filter((e) => !/Failed to fetch|net::ERR|404/.test(e));
    ok(jsErrs.length === 0,
      jsErrs.length ? `有 JS 錯誤：\n      ${jsErrs.slice(0, 5).join('\n      ')}` : '沒有 JS 錯誤');

    /* 截圖存證：這是唯一能看出「版面有沒有壞」的方式。
       純文字斷言抓不到「兩個區塊疊在一起」。 */
    const shot = path.join(ROOT, 'tests', 'out-consensus.png');
    await page.evaluate(() => {
      const b = document.getElementById('rsBody');
      if (b) b.scrollTop = 0;
    });
    await page.screenshot({ path: shot, fullPage: false });
    console.log(`\n  → 已截圖 ${path.relative(ROOT, shot)}`);

    /* 再截一張手機寬度，確認兩欄會堆疊而不是擠成細條 */
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(350);
    const stacked = await page.evaluate(() => {
      const cols = Array.from(document.querySelectorAll('.rs-cons-col'));
      if (cols.length < 2) return null;
      const a = cols[0].getBoundingClientRect();
      const b = cols[1].getBoundingClientRect();
      /* 堆疊時第二欄的 top 會在第一欄底部之下 */
      return { aLeft: Math.round(a.left), bLeft: Math.round(b.left),
        aTop: Math.round(a.top), bTop: Math.round(b.top), aW: Math.round(a.width) };
    });
    ok(stacked && stacked.bTop >= stacked.aTop,
      `手機寬度下計數欄改為堆疊（${JSON.stringify(stacked)}）`);
    await page.screenshot({ path: path.join(ROOT, 'tests', 'out-consensus-mobile.png') });
    console.log(`  → 已截圖 tests/out-consensus-mobile.png`);

  } catch (e) {
    fail++;
    failures.push('執行時例外：' + e.message);
    console.log('  ✗ 執行時例外：' + e.message);
    console.log(e.stack);
  } finally {
    await context.close();
    await browser.close();
  }

  console.log('\n' + '='.repeat(56));
  console.log(`  結果：${pass} 通過 / ${fail} 失敗`);
  if (failures.length) {
    console.log('\n  失敗項目：');
    failures.forEach((f, i) => console.log(`   ${i + 1}. ${f}`));
  }
  console.log('='.repeat(56));
  process.exit(fail ? 1 : 0);
})();
