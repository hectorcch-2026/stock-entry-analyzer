/** 驗證元件評分板：清單是否依頁面出現、點評分、送出、落檔 */
import { chromium } from 'playwright';
const BASE = process.env.BASE || 'http://127.0.0.1:5600';
const OUT = 'C:/Users/user/WorkBuddy/_bridge/DEMO-v1.0.80';

await fetch(BASE + '/api/demo-feedback', { method: 'DELETE' });

const browser = await chromium.launch();
const errs = [];
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const p = await ctx.newPage();
p.on('pageerror', (e) => errs.push('pageerror: ' + e.message.slice(0, 160)));
p.on('console', (m) => {
  if (m.type() === 'error' && !/Failed to load resource|favicon|manifest/i.test(m.text())) {
    errs.push('console: ' + m.text().slice(0, 160));
  }
});

await p.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
await p.waitForTimeout(9000);

await p.click('#dfFab');
await p.waitForTimeout(800);

const list = await p.evaluate(() => {
  const cards = [...document.querySelectorAll('.df-c')];
  return {
    count: cards.length,
    groups: [...document.querySelectorAll('#dfBody .grp')].map((g) => g.textContent),
    comps: cards.map((c) => ({
      comp: c.getAttribute('data-comp'),
      label: c.querySelector('.nm').textContent,
    })),
    panelH: Math.round(document.getElementById('dfPanel').getBoundingClientRect().height),
    stat: document.getElementById('dfStat').textContent,
  };
});
console.log('[1] 個股頁元件清單：', JSON.stringify(list, null, 0));
await p.screenshot({ path: OUT + '-rate-list.png' });

// 點兩個評分
await p.click('.df-c[data-comp="ckRail"] .btns button[data-r="bad"]');
await p.waitForTimeout(200);
await p.click('.df-c[data-comp="ckChart"] .btns button[data-r="good"]');
await p.waitForTimeout(300);
const afterRate = await p.evaluate(() => ({
  badge: document.getElementById('dfCount').textContent,
  badgeHidden: document.getElementById('dfCount').hidden,
  stat: document.getElementById('dfStat').textContent,
  railOn: document.querySelector('.df-c[data-comp="ckRail"] button[data-r="bad"]').className,
  railTextareaShown: getComputedStyle(document.querySelector('.df-c[data-comp="ckRail"] textarea')).display,
  chartTextareaShown: getComputedStyle(document.querySelector('.df-c[data-comp="ckChart"] textarea')).display,
}));
console.log('[2] 評分後：', JSON.stringify(afterRate));

// 寫一句補充
await p.fill('.df-c[data-comp="ckRail"] textarea', '右欄數字偏小，1440 寬時要靠近才看得清');
await p.waitForTimeout(300);

// 整體意見
await p.fill('#dfGeneral', '整體節奏不錯，但一開頁資訊量偏多，不知道先看哪。');
await p.click('#dfSend');
await p.waitForTimeout(1800);

const afterSend = await p.evaluate(() => ({
  toast: document.getElementById('dfToast').textContent,
  badgeHidden: document.getElementById('dfCount').hidden,
  stat: document.getElementById('dfStat').textContent,
  stillRated: document.querySelectorAll('.df-c.rated').length,
  general: document.getElementById('dfGeneral').value,
}));
console.log('[3] 送出後：', JSON.stringify(afterSend));

// 後端確認
const saved = await (await fetch(BASE + '/api/demo-feedback')).json();
console.log('[4] 後端存到', saved.items.length, '筆：');
saved.items.forEach((it) => console.log('    ', JSON.stringify({
  comp: it.comp, rating: it.rating, text: it.text.slice(0, 30), vp: it.viewport,
})));

// 換到選股頁 → 清單應換成選股元件
await p.evaluate(() => { location.hash = '#/screen'; });
await p.waitForTimeout(6000);
const screenList = await p.evaluate(() => ({
  comps: [...document.querySelectorAll('.df-c')].map((c) => c.getAttribute('data-comp')),
  groups: [...document.querySelectorAll('#dfBody .grp')].map((g) => g.textContent),
}));
console.log('[5] 選股頁元件清單：', JSON.stringify(screenList));
await p.screenshot({ path: OUT + '-rate-screen.png' });

// 手機版 390
await ctx.close();
const c2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
const p2 = await c2.newPage();
p2.on('pageerror', (e) => errs.push('390 pageerror: ' + e.message.slice(0, 160)));
await p2.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
await p2.waitForTimeout(7000);
await p2.click('#dfFab');
await p2.waitForTimeout(800);
const mob = await p2.evaluate(() => {
  const panel = document.getElementById('dfPanel');
  const b = panel.getBoundingClientRect();
  return {
    comps: [...document.querySelectorAll('.df-c')].map((c) => c.getAttribute('data-comp')),
    fits: b.left >= 0 && b.right <= window.innerWidth + 1,
    overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
});
console.log('[6] 手機 390：', JSON.stringify(mob));
await p2.screenshot({ path: OUT + '-rate-390.png' });
await c2.close();

console.log('=== errors ===', errs.length);
errs.slice(0, 8).forEach((e) => console.log('  ', e));
await browser.close();
