#!/usr/bin/env node
'use strict';

/**
 * 匯總區塊 — 幾何檢測（不靠肉眼）
 *
 * 執行：BASE=http://127.0.0.1:5188 node tests/verify-consensus-geometry.cjs
 *
 * 檢查四件純文字斷言抓不到的事：
 *   ① 重疊   —— 兩個元素佔到同一塊像素（典型：絕對定位沒算好）
 *   ② 裁切   —— 子元素寬度超出父容器（典型：flex 沒換行）
 *   ③ 溢出   —— 面板出現水平捲軸
 *   ④ 對齊   —— 兩欄底部是否等高、徽章是否同一基線
 */

const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:5188';
const ROOT = path.join(__dirname, '..');
const FIXTURE = require('./consensus-fixture.cjs');

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 960 }, serviceWorkers: 'block' });
  const page = await ctx.newPage();
  await page.route('**/api/research*', (r) => r.fulfill({
    status: 200, contentType: 'application/json', body: JSON.stringify(FIXTURE),
  }));
  await page.goto(`${BASE}/#/screen`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  await page.evaluate(() => window.SA.research.open('TEST'));
  await page.waitForSelector('.rs-consensus', { timeout: 15000 });
  await page.waitForTimeout(400);

  const geo = await page.evaluate(() => {
    const R = (el) => { const b = el.getBoundingClientRect(); return {
      x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height),
      r: Math.round(b.right), bot: Math.round(b.bottom),
    }; };

    /* ① 重疊：只比較「同一個父層的兄弟」，跨層必然重疊（父子必然重疊），
       所以限定 parent 相同才有意義。 */
    const overlaps = [];
    const cols = Array.from(document.querySelectorAll('.rs-cons-col'));
    for (let i = 0; i < cols.length; i++) {
      for (let j = i + 1; j < cols.length; j++) {
        const a = cols[i].getBoundingClientRect(), b = cols[j].getBoundingClientRect();
        const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        if (ox > 1 && oy > 1) {
          overlaps.push({ i, j, ox: Math.round(ox), oy: Math.round(oy) });
        }
      }
    }

    /* ② 裁切：子元素 right 超出父的 right，或 width > 父 width */
    const clipped = [];
    document.querySelectorAll('.rs-consensus *').forEach((el) => {
      const p = el.parentElement;
      if (!p) return;
      const a = el.getBoundingClientRect(), b = p.getBoundingClientRect();
      if (a.width === 0) return;
      const over = Math.round(a.right - b.right);
      if (over > 1) {
        clipped.push({ tag: el.tagName, cls: (el.className || '').toString().slice(0, 40), over });
      }
    });

    /* ③ 水平溢出：面板本身、以及 #rsBody */
    const body = document.getElementById('rsBody');
    const panel = document.querySelector('.rs-panel');
    const overflow = {
      bodySX: body ? body.scrollWidth - body.clientWidth : null,
      panelSX: panel ? panel.scrollWidth - panel.clientWidth : null,
      docSX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };

    /* ④ 對齊：兩欄（證據面/對抗面）底部是否同高（grid 預設 stretch，應該同高） */
    const ev = document.querySelector('.rs-cons-col-ev');
    const adv = document.querySelector('.rs-cons-col-adv');
    const heights = (ev && adv) ? { ev: Math.round(ev.getBoundingClientRect().height),
      adv: Math.round(adv.getBoundingClientRect().height) } : null;

    /* ⑤ 徽章基線：同一列裡的 .rs-role / .rs-stance / .rs-run-st 是否大致同高 */
    const head = document.querySelector('.rs-run-head');
    const badges = head ? Array.from(head.children).map((c) => {
      const b = c.getBoundingClientRect();
      return { cls: (c.className || '').toString().slice(0, 30), midY: Math.round(b.y + b.height / 2), h: Math.round(b.height) };
    }) : [];

    /* ⑥ 對比度：WCAG 2.x 相對亮度（含 sRGB gamma 展開）
       ────────────────────────────────────────────────────
       第一版漏了 gamma 展開，直接對 0–255 線性平均，
       於是 --text-3 (#5f6b7d) 對白底算出 2.26:1，
       但那個色在本專案 styles.css 的註解裡明確記為 5.40:1
       （它是照 WCAG 公式算的）。錯的是檢查本身，不是樣式。
       所以這裡照 WCAG 的定義寫：每個通道先 /255，再依
       c <= 0.03928 分流做 gamma 展開，最後加權。
       一個算錯的檢查會把所有正確的樣式判成錯的——那是假紅，
       比沒有檢查更糟。 */
    const lum = (c) => {
      const m = String(c).match(/[\d.]+/g);
      if (!m) return null;
      const ch = m.slice(0, 3).map((v) => {
        const s = Number(v) / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
    };
    const contrastTargets = ['.rs-cons-lean', '.rs-cons-col-note', '.rs-cons-chip-pos',
      '.rs-cons-chip-neg', '.rs-cons-rel', '.rs-cons-how-list li'];
    const contrast = contrastTargets.map((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { sel, missing: true };
      const cs = getComputedStyle(el);
      /* 背景可能是透明的，往上找第一個非透明背景 */
      let bgEl = el, bg = cs.backgroundColor;
      while (bgEl && (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent')) {
        bgEl = bgEl.parentElement;
        if (!bgEl) break;
        bg = getComputedStyle(bgEl).backgroundColor;
      }
      const fg = lum(cs.color), bl = lum(bg || 'rgb(255,255,255)');
      if (fg == null || bl == null) return { sel, unknown: true };
      const ratio = (Math.max(fg, bl) + 0.05) / (Math.min(fg, bl) + 0.05);
      return { sel, ratio: Math.round(ratio * 100) / 100, fg: cs.color, bg: bg || 'rgb(255,255,255)' };
    });

    return { overlaps, clipped: clipped.slice(0, 8), overflow, heights, badges, contrast,
      cons: R(document.querySelector('.rs-consensus')) };
  });

  console.log(JSON.stringify(geo, null, 2));

  /* ---- 判定 ---- */
  let bad = 0;
  const say = (okc, m) => { console.log((okc ? '  ✓ ' : '  ✗ ') + m); if (!okc) bad++; };

  console.log('\n=== 判定 ===');
  say(geo.overlaps.length === 0,
    `計數欄互不重疊${geo.overlaps.length ? '：' + JSON.stringify(geo.overlaps) : ''}`);
  say(geo.clipped.length === 0,
    `沒有子元素超出父容器${geo.clipped.length ? '：' + JSON.stringify(geo.clipped) : ''}`);
  say(geo.overflow.bodySX <= 0, `#rsBody 無水平捲動（${geo.overflow.bodySX}px）`);
  say(geo.overflow.panelSX <= 0, `面板無水平捲動（${geo.overflow.panelSX}px）`);
  say(geo.overflow.docSX <= 0, `整頁無水平捲動（${geo.overflow.docSX}px）`);
  say(geo.heights && Math.abs(geo.heights.ev - geo.heights.adv) <= 1,
    `兩欄等高（證據 ${geo.heights && geo.heights.ev} / 對抗 ${geo.heights && geo.heights.adv}）`);

  if (geo.badges.length) {
    const mids = geo.badges.map((b) => b.midY);
    const spread = Math.max.apply(null, mids) - Math.min.apply(null, mids);
    say(spread <= 4, `徽章同一基線（中線散佈 ${spread}px，${geo.badges.length} 個）`);
  }

  const lowContrast = geo.contrast.filter((c) => c.ratio != null && c.ratio < 3.0);
  say(lowContrast.length === 0,
    `關鍵文字對比度 >= 3.0${lowContrast.length ? '：' + JSON.stringify(lowContrast) : ''}`);

  await ctx.close();
  await browser.close();
  process.exit(bad ? 1 : 0);
})();
