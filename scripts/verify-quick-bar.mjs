/**
 * Q4 精簡條件條 — 視覺與幾何實測（本機，需先開伺服器）
 * =================================================
 *
 * 這支不進 test:offline（要真實渲染），用於 G9 視覺驗收時手動跑。
 *
 * 量的是「重構到底有沒有真的把表單變矮」，而不是「有沒有新增 class」。
 * 幾何是唯一說不了謊的證據：class 加對了但 CSS 沒生效，看起來與沒做一樣。
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:5177 node scripts/verify-quick-bar.mjs
 */
import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5177';
const OUT = path.join(process.cwd(), 'tests');

let pass = 0; let fail = 0;
const ok = (c, n, d) => {
  if (c) { pass++; console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); }
  else { fail++; console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); }
};

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()); });

try {
  await page.goto(BASE + '/#/screen?tab=cond', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#screenForm', { state: 'visible', timeout: 60000 });
  await page.waitForTimeout(1200);

  console.log('\nA. 幾何：表單有沒有真的變矮');
  const g = await page.evaluate(() => {
    const card = document.querySelector('.screen-form-card');
    const adv = document.getElementById('sfAdv');
    const quick = document.querySelector('.sf-quick');
    const R = (e) => (e ? Math.round(e.getBoundingClientRect().height) : 0);
    const funnel = document.getElementById('screenFunnelWrap');
    return {
      cardH: R(card),
      quickH: R(quick),
      advH: R(adv),
      advHidden: adv ? adv.hidden : null,
      /* 漏斗頂緣：摺疊成功的話它會往上移，這是使用者真正感受到的差別 */
      funnelTop: funnel ? Math.round(funnel.getBoundingClientRect().top) : null,
      vh: window.innerHeight,
    };
  });
  /* 改動前實測 876px。這裡不寫死目標值，只要求「明顯小於改動前」，
     因為字型與縮放會讓絕對值有幾 px 漂移。 */
  ok(g.cardH < 420, '篩選表單卡高度已顯著下降（原 876px）', `${g.cardH}px`);
  ok(g.advHidden === true, '進階抽屜預設收合', `hidden=${g.advHidden}`);
  ok(g.advH === 0, '收合時抽屜佔 0 高度（不是只有視覺隱藏）', `${g.advH}px`);

  console.log('\nB. 展開抽屜：欄位回來、高度增加');
  await page.click('#sfAdvToggle');
  await page.waitForTimeout(320);
  const g2 = await page.evaluate(() => {
    const adv = document.getElementById('sfAdv');
    const btn = document.getElementById('sfAdvToggle');
    const R = (e) => (e ? Math.round(e.getBoundingClientRect().height) : 0);
    return {
      advH: R(adv),
      hidden: adv.hidden,
      aria: btn.getAttribute('aria-expanded'),
      minPriceVisible: (() => {
        const e = document.getElementById('fMinPrice');
        if (!e) return false;
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      })(),
    };
  });
  ok(g2.hidden === false && g2.advH > 80, '展開後抽屜有實際高度', `${g2.advH}px`);
  ok(g2.aria === 'true', 'aria-expanded 同步為 true', String(g2.aria));
  ok(g2.minPriceVisible, '展開後可見 #fMinPrice（欄位不是空的）');

  console.log('\nC. 策略代理：選 VCP 會勾上開關並展開抽屜');
  await page.click('#sfAdvToggle');   // 先收起來，驗「選策略會自動展開」
  await page.waitForTimeout(200);
  await page.selectOption('#fStrategy', 'vcp');
  await page.waitForTimeout(400);
  const s = await page.evaluate(() => ({
    vcp: document.getElementById('fVcp').checked,
    dist: document.getElementById('fMaxDistAtr').value,
    advOpen: !document.getElementById('sfAdv').hidden,
    strat: document.getElementById('fStrategy').value,
    badge: (() => {
      const b = document.getElementById('sfAdvCount');
      return b && !b.hidden ? b.textContent : '';
    })(),
  }));
  ok(s.vcp === true, '選「跳空突破 VCP」後 #fVcp 被勾上');
  ok(s.dist === '50', '距買區放開到 50', s.dist);
  ok(s.advOpen === true, '自動展開抽屜（否則看不到開關被勾）');
  ok(s.badge !== '', '徽章顯示已調整項數', `N=${s.badge}`);

  console.log('\nD. 手改欄位 → 策略退回自訂');
  await page.fill('#fMinScore', '77');
  await page.waitForTimeout(300);
  const s2 = await page.evaluate(() => document.getElementById('fStrategy').value);
  ok(s2 === 'custom', '手改評分後策略退回「自訂」', s2);

  console.log('\nE. 截圖');
  await page.selectOption('#fStrategy', 'daily');
  await page.waitForTimeout(300);
  await page.click('#sfAdvToggle');   // 收合
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, 'out-quickbar-1440.png'), fullPage: false });
  await page.click('#sfAdvToggle');
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(OUT, 'out-quickbar-1440-open.png'), fullPage: false });

  for (const w of [820, 390]) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.waitForTimeout(400);
    const ov = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    ok(ov <= 1, `${w}px 無水平溢出`, `overflow=${ov}`);
    await page.screenshot({ path: path.join(OUT, `out-quickbar-${w}.png`), fullPage: false });
  }

  console.log('\nF. Console');
  const real = errs.filter((e) => !/favicon|Failed to load resource.*(410|404)/i.test(e));
  ok(real.length === 0, '沒有 JS 例外', real.slice(0, 3).join(' | '));
} finally {
  await browser.close();
}

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);
if (fail) process.exit(1);
