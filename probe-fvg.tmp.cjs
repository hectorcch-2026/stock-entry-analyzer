const pw = require('playwright');
(async () => {
  const b = await pw.chromium.launch();
  const page = await b.newPage({ viewport: { width: 1280, height: 1000 } });
  await page.goto('http://127.0.0.1:5199/?symbol=AAPL', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#result:not([hidden])', { timeout: 90000 });
  const tech = await page.$('#tab-tech');
  if (tech) { await page.click('#tab-tech'); await page.waitForTimeout(300); }
  await page.evaluate(() => { const d = document.getElementById('chartLayers'); if (d) d.open = true; });
  await page.waitForTimeout(1200);

  const geo = await page.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    if (!g) return { noGeom: true };
    return {
      dpr: window.devicePixelRatio || 1,
      cvW: cv.width, cvH: cv.height, clientW: cv.clientWidth,
      keys: Object.keys(g),
      lo: g.lo, hi: g.hi, padT: g.padT, plotH: g.plotH, plotW: g.plotW, padL: g.padL,
      n: g.n, slot: g.slot, padR: g.padR, viewStart: g.viewStart, viewCount: g.viewCount,
    };
  });
  console.log('GEOM', JSON.stringify(geo, null, 1));

  const fvg = await page.evaluate(async () => {
    const p = await (await fetch('/api/analyze?symbol=AAPL')).json();
    const m = p.advancedTools.modules.find((x) => x.key === 'fvg');
    if (!m) return { missing: true };
    if (!m.available) return { unavailable: m.reason };
    return { active0: m.data.active[0], nActive: m.data.active.length, bars: m.data.bars, hasBarsAgo: m.data.active.map(function(a){return a.barsAgo;}).slice(0,5) };
  });
  console.log('FVG', JSON.stringify(fvg, null, 1));
  await b.close();
})();
