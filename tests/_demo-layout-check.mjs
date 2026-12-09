/** 版面檢查：面板內是否有溢出、裁切、重疊 */
import { chromium } from 'playwright';
const BASE = 'http://127.0.0.1:5600';
const browser = await chromium.launch();

for (const vp of [{ w: 1440, h: 900 }, { w: 1280, h: 800 }, { w: 390, h: 844 }]) {
  const ctx = await browser.newContext({ viewport: { width: vp.w, height: vp.h } });
  const p = await ctx.newPage();
  await p.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForTimeout(8000);
  await p.click('#dfFab');
  await p.waitForTimeout(700);

  const r = await p.evaluate(() => {
    const panel = document.getElementById('dfPanel');
    const pb = panel.getBoundingClientRect();
    const body = document.getElementById('dfBody');
    const foot = document.getElementById('dfFoot');
    const issues = [];

    // 面板是否超出視窗
    if (pb.right > window.innerWidth + 1) issues.push('panel 右溢 ' + Math.round(pb.right - window.innerWidth));
    if (pb.left < -1) issues.push('panel 左溢');
    if (pb.top < -1) issues.push('panel 上溢 ' + Math.round(-pb.top));

    // 每列按鈕是否被擠出容器
    document.querySelectorAll('.df-c').forEach((c) => {
      const cb = c.getBoundingClientRect();
      c.querySelectorAll('.btns button').forEach((b) => {
        const bb = b.getBoundingClientRect();
        if (bb.right > cb.right + 0.6) {
          issues.push(c.getAttribute('data-comp') + ' 按鈕超出 ' + Math.round(bb.right - cb.right) + 'px');
        }
        if (bb.height < 20) issues.push(c.getAttribute('data-comp') + ' 按鈕太扁');
      });
      const nm = c.querySelector('.nm');
      if (nm && nm.scrollWidth > nm.clientWidth + 1) {
        issues.push(c.getAttribute('data-comp') + ' 標題被截斷：' + nm.textContent);
      }
    });

    // 頁尾是否被面板切掉
    const fb = foot.getBoundingClientRect();
    if (fb.bottom > pb.bottom + 1) issues.push('頁尾溢出 panel');

    return {
      vp: window.innerWidth + '×' + window.innerHeight,
      panel: { w: Math.round(pb.width), h: Math.round(pb.height), left: Math.round(pb.left), right: Math.round(pb.right) },
      bodyScrollable: body.scrollHeight > body.clientHeight,
      bodyScrollH: body.scrollHeight,
      bodyClientH: body.clientHeight,
      rows: document.querySelectorAll('.df-c').length,
      sendBtn: (() => { const b = document.getElementById('dfSend').getBoundingClientRect(); return { w: Math.round(b.width), h: Math.round(b.height) }; })(),
      issues: issues.slice(0, 8),
      overflowXpage: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  console.log(JSON.stringify(r));
  await ctx.close();
}
await browser.close();
