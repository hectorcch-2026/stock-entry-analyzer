const pw = require('playwright');
(async () => {
  const b = await pw.chromium.launch();
  const page = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto('http://127.0.0.1:5199/#/stock/AAPL', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#result:not([hidden])', { timeout: 90000 });
  await page.waitForTimeout(2500);

  for (const tab of ['decision', 'tech', 'fund', 'news']) {
    await page.click('.sub-tab[data-tab="' + tab + '"]');
    await page.waitForTimeout(700);
    const info = await page.evaluate((t) => {
      const nav = document.getElementById('subAnchors');
      const btns = nav.querySelectorAll('.sub-anchor');
      const panel = document.getElementById('panel-' + t);
      const h2 = panel.querySelectorAll('h2').length;
      const ids = [...btns].map((x) => x.getAttribute('data-anchor-for'));
      const allExist = ids.every((id) => !!document.getElementById(id));
      return {
        tab: t, hidden: nav.hidden, count: btns.length, h2,
        labels: [...btns].map((x) => x.textContent.trim()).slice(0, 4),
        allExist,
        scrollerOpen: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    }, tab);
    console.log(JSON.stringify(info));
  }

  // 點第 3 個錨點，確認捲動真的發生
  await page.click('.sub-tab[data-tab="tech"]');
  await page.waitForTimeout(700);
  const before = await page.evaluate(() => window.scrollY);
  await page.click('#subAnchors .sub-anchor:nth-child(3)');
  await page.waitForTimeout(1400);
  const after = await page.evaluate(() => {
    const btn = document.querySelector('#subAnchors .sub-anchor:nth-child(3)');
    const el = document.getElementById(btn.getAttribute('data-anchor-for'));
    const r = el.getBoundingClientRect();
    return { scrollY: window.scrollY, headTop: Math.round(r.top), activeCount: document.querySelectorAll('#subAnchors .sub-anchor.is-active').length };
  });
  console.log('SCROLL', JSON.stringify({ before, after }));
  console.log('ERRORS', JSON.stringify(errs));
  await b.close();
})();
