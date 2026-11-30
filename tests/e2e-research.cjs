#!/usr/bin/env node
'use strict';

/**
 * 研究覆蓋層 — 瀏覽器實測（版面、字級、對齊、互動）
 *
 * 執行：node tests/e2e-research.cjs
 *
 * 前提：目標伺服器已在跑（預設 5433），且 LLM 可用。
 * 這一支**不進 npm test:offline**（要連網），但它是唯一能證明
 * 覆蓋層真的「畫得出來」的測試；單元測試只證明接線與轉義正確。
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:5433';
const ROOT = path.join(__dirname, '..');

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, msg) {
  if (cond) { pass++; console.log(`  ✓ ${msg}`); }
  else { fail++; failures.push(msg); console.log(`  ✗ ${msg}`); }
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

  try {
    await page.goto(`${BASE}/#/screen`, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1200);

    console.log('\n=== A 模組載入 ===');

    const loaded = await page.evaluate(() => !!(
      window.SA && window.SA.research && typeof window.SA.research.open === 'function'
    ));
    ok(loaded, 'SA.research.open 存在（research.js 已載入並掛上 SA）');

    console.log('\n=== B 覆蓋層初始狀態 ===');

    ok(await page.evaluate(() => document.getElementById('rsOverlay') === null),
      '尚未開啟時不建立覆蓋層（不佔 DOM、不影響既有版面）');

    // 直接呼叫 API 開啟（模擬點「研究」按鈕後的結果）
    await page.evaluate(() => window.SA.research.open('AAPL'));
    await page.waitForTimeout(400);

    ok(await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      return !!el && el.hidden === false;
    }), '開啟後 #rsOverlay 顯示');

    ok(await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      return el && el.getAttribute('role') === 'dialog' && el.getAttribute('aria-modal') === 'true';
    }), '覆蓋層有 role=dialog + aria-modal（螢幕閱讀器不會讀到背後的表格）');

    ok(await page.evaluate(() => document.body.classList.contains('rs-locked')),
      '開啟時鎖住背景捲動（body.rs-locked）');

    // 載入中要有可見文字，不能只有轉圈
    const loadingText = await page.evaluate(() => {
      const t = document.querySelector('.rs-loading-title');
      return t ? t.innerText.trim() : '';
    });
    ok(loadingText.includes('AAPL'), `載入中顯示標的（實際：「${loadingText}」）`);

    console.log('\n=== C 版面量測 ===');

    const geo = await page.evaluate(() => {
      const panel = document.querySelector('.rs-panel');
      const foot = document.querySelector('.rs-foot');
      const close = document.querySelector('.rs-close');
      const r = panel.getBoundingClientRect();
      const fr = foot.getBoundingClientRect();
      const cr = close.getBoundingClientRect();
      return {
        panelW: r.width, panelH: r.height,
        panelTop: r.top, panelBottom: r.bottom,
        vw: window.innerWidth, vh: window.innerHeight,
        footVisible: fr.height > 0 && fr.bottom <= window.innerHeight + 1,
        closeW: cr.width, closeH: cr.height,
        bodyOverflow: getComputedStyle(document.querySelector('.rs-body')).overflowY,
      };
    });

    ok(geo.panelW <= geo.vw, `面板不超出視窗寬（${Math.round(geo.panelW)} ≤ ${geo.vw}）`);
    ok(geo.panelH <= geo.vh, `面板不超出視窗高（${Math.round(geo.panelH)} ≤ ${geo.vh}）`);
    ok(geo.panelTop >= -1 && geo.panelBottom <= geo.vh + 1,
      `面板完整落在視窗內（top ${Math.round(geo.panelTop)}, bottom ${Math.round(geo.panelBottom)}）`);
    ok(geo.footVisible, '底部按鈕列在視窗內（不必捲到最底才找得到「關閉」）');
    ok(geo.bodyOverflow === 'auto', `內文可獨立捲動（overflow-y: ${geo.bodyOverflow}）`);
    ok(geo.closeW >= 28 && geo.closeH >= 28,
      `關閉鈕觸控目標足夠（${Math.round(geo.closeW)}×${Math.round(geo.closeH)}）`);

    // 字級：面板內的可讀文字一律 >= 12.5px
    const smallText = await page.evaluate(() => {
      const bad = [];
      const els = document.querySelectorAll('#rsOverlay h2, #rsOverlay h3, #rsOverlay p, #rsOverlay li, #rsOverlay dt, #rsOverlay dd, #rsOverlay button, #rsOverlay span');
      for (const el of els) {
        const t = (el.innerText || '').trim();
        if (!t) continue;
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (fs < 12.5) bad.push(`${el.className || el.tagName}=${fs}px`);
      }
      return bad.slice(0, 6);
    });
    ok(smallText.length === 0, `可讀文字一律 ≥ 12.5px${smallText.length ? '（違規：' + smallText.join(', ') + '）' : ''}`);

    console.log('\n=== D 真實研究並渲染 ===');

    // 用 rule 模式最快（不呼叫 LLM），先驗證渲染管線
    await page.evaluate(() => window.SA.research.close());
    await page.waitForTimeout(200);

    // 直接打 API 取一份 rule 結果，再用它餵渲染（避免等 30 秒）
    const ruleData = await page.evaluate(async () => {
      const r = await fetch('/api/research?symbol=AAPL&mode=rule&agents=1&dataCalls=1');
      return r.json();
    });
    ok(ruleData && ruleData.ok === true && ruleData.mode === 'rule',
      `API 回傳 rule 模式（mode=${ruleData && ruleData.mode}）`);

    // 開啟並注入結果，驗證渲染
    await page.evaluate((data) => {
      window.SA.research.open('AAPL');
      // 等 DOM 建立後，用模組內部的渲染路徑
      const ev = new CustomEvent('__rs_test_render', { detail: data });
      document.dispatchEvent(ev);
    }, ruleData);
    await page.waitForTimeout(300);

    // 因為內部渲染函式不對外，改用「真的發一次 rule 請求」走完整路徑
    await page.evaluate(() => window.SA.research.close());
    await page.waitForTimeout(200);
    await page.evaluate(() => window.SA.research.open('AAPL'));
    // 等載入層出現
    await page.waitForSelector('.rs-loading', { timeout: 10000 });
    ok(true, '載入層有渲染出來');
    await page.screenshot({ path: path.join(ROOT, 'tests/out-research-loading.png') });
    console.log('  → 已截圖 tests/out-research-loading.png');

    // 等真實結果回來（auto 模式，最多 120 秒）
    const gotResult = await page.waitForSelector('.rs-meta, .rs-error', { timeout: 150000 })
      .then(() => true).catch(() => false);
    ok(gotResult, '研究在 150 秒內回傳並渲染（.rs-meta 或 .rs-error 出現）');

    if (gotResult) {
      const info = await page.evaluate(() => {
        const badge = document.querySelector('.rs-badge');
        const rp = document.querySelector('.rs-report');
        const kv = document.querySelectorAll('.rs-kv > div');
        const runs = document.querySelectorAll('.rs-run');
        return {
          badge: badge ? badge.innerText.trim() : '',
          reportLen: rp ? rp.innerText.trim().length : 0,
          kvCount: kv.length,
          runCount: runs.length,
          footBtns: document.querySelectorAll('.rs-foot .rs-btn').length,
        };
      });
      ok(info.badge === 'AI 已彙整' || info.badge === '未經彙整',
        `模式標記有顯示（「${info.badge}」）`);
      ok(info.reportLen > 200 || info.runCount > 0,
        `有實質內容（報告 ${info.reportLen} 字、研究員 ${info.runCount} 位）`);
      ok(info.footBtns === 3, `底部有 3 個動作（實際 ${info.footBtns}）`);
      await page.screenshot({ path: path.join(ROOT, 'tests/out-research-result.png') });
      console.log('  → 已截圖 tests/out-research-result.png');
    }

    console.log('\n=== E 關閉與焦點回復 ===');

    await page.evaluate(() => window.SA.research.close());
    await page.waitForTimeout(200);
    ok(await page.evaluate(() => {
      const el = document.getElementById('rsOverlay');
      return el && el.hidden === true;
    }), '關閉後 #rsOverlay 隱藏');
    ok(await page.evaluate(() => !document.body.classList.contains('rs-locked')),
      '關閉後解除背景捲動鎖定');

    // Esc 鍵
    await page.evaluate(() => window.SA.research.open('AAPL'));
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await page.waitForTimeout(200);
    ok(await page.evaluate(() => document.getElementById('rsOverlay').hidden === true),
      'Esc 鍵可關閉');

    console.log('\n=== F 手機版面 ===');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => window.SA.research.open('AAPL'));
    await page.waitForTimeout(400);
    const mobile = await page.evaluate(() => {
      const panel = document.querySelector('.rs-panel');
      const r = panel.getBoundingClientRect();
      return {
        w: r.width, h: r.height, bottom: r.bottom,
        vh: window.innerHeight,
        radius: getComputedStyle(panel).borderTopLeftRadius,
      };
    });
    ok(mobile.w >= 380 && mobile.w <= 391, `手機上面板佔滿寬（${Math.round(mobile.w)}px）`);
    ok(mobile.bottom <= mobile.vh + 1, `面板底部不被切掉（${Math.round(mobile.bottom)} ≤ ${mobile.vh}）`);
    ok(parseFloat(mobile.radius) > 0, '手機上保留頂部圓角（底部彈出式）');
    await page.screenshot({ path: path.join(ROOT, 'tests/out-research-mobile.png') });
    console.log('  → 已截圖 tests/out-research-mobile.png');

    ok(errs.length === 0, `全程無 JS 錯誤${errs.length ? '：' + errs.slice(0, 3).join(' | ') : ''}`);

  } finally {
    await browser.close();
  }

  console.log('\n' + '='.repeat(56));
  console.log(`  結果：${pass} 通過 / ${fail} 失敗`);
  console.log('='.repeat(56));
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
  }
  process.exit(fail ? 1 : 0);
})();
