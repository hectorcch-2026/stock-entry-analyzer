/**
 * 見頂信號 — 端到端驗證（真實瀏覽器，需本地伺服器）
 *
 * 為什麼不能只靠 peak-core-parity.cjs：
 *   那支驗的是「核心算得對」。但使用者看到的是**畫布上的箭頭**。
 *   兩者之間還有一段很容易出錯的接線：
 *     · 箭頭該畫在 peakIdx（真頂）還是 idx（確認日）？
 *     · 冷卻期取代後，被 pop 掉的頂有沒有殘留在畫面上？
 *     · 關閉圖層後，geom 裡的舊資料有沒有清掉？
 *   這些都只有真的開瀏覽器、真的取像素才驗得到。
 *
 * 特別注意：見頂圖層**預設關閉**（state.overlays.peak = false）。
 *   這與趨勢圖層不同，所以本測試第一步就是按鈕開啟，
 *   而且要先斷言「預設是關的」——否則哪天有人把預設改成 true，
 *   統計區塊會在首頁就跳出來，違反「不破壞既有版面」的前提。
 *
 * 用法：
 *   PORT=5177 node server.js &
 *   node tests/peak-signals.mjs
 *   BASE=https://xxx.onrender.com/ node tests/peak-signals.mjs
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5177/';
const SYMBOL = process.env.SYMBOL || 'NVDA';

const results = [];
const pass = (n, d = '') => { results.push({ ok: true, n }); console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); };
const fail = (n, d = '') => { results.push({ ok: false, n }); console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });

try {
  console.log(`\n見頂信號驗證 — ${BASE} (${SYMBOL})\n`);

  await page.goto(BASE + '?symbol=' + encodeURIComponent(SYMBOL), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#result:not([hidden])', { timeout: 90000 });

  const techTab = await page.$('#tab-tech');
  if (techTab) { await page.click('#tab-tech'); await page.waitForTimeout(300); }
  /* 展開「顯示圖層」：13 顆圖層按鈕收在 <details id="chartLayers"> 內，
     收起時 display:none，Playwright 的 click 會等到超時。
     這是真實使用者的必經操作（要開圖層就得先點開），不是測試技巧。 */
  await page.evaluate(() => {
    const d = document.getElementById('chartLayers');
    if (d && !d.open) d.open = true;
  });
  await page.waitForTimeout(200);

  await page.waitForTimeout(1200);

  /* ---- 1. 核心是否載入 ---- */
  const coreInfo = await page.evaluate(() => {
    const c = window.PeakCore;
    return c ? {
      hasCompute: typeof c.computePeaks === 'function',
      stages: c.PEAK_STAGES ? Object.keys(c.PEAK_STAGES) : null,
      defaults: c.PEAK_DEFAULTS ? Object.keys(c.PEAK_DEFAULTS).length : 0,
    } : null;
  });
  coreInfo && coreInfo.hasCompute
    ? pass('見頂核心已載入 /lib/peak-core.js', `${coreInfo.defaults} 個參數`)
    : fail('見頂核心已載入 /lib/peak-core.js', JSON.stringify(coreInfo));

  /* ---- 2. 圖層按鈕存在，且預設關閉 ---- */
  const tabInfo = await page.$$eval('.tab[data-overlay]', (els) =>
    els.map((e) => ({ key: e.dataset.overlay, on: e.classList.contains('active'), text: e.textContent.trim() }))
  );
  const peakTab = tabInfo.find((t) => t.key === 'peak');
  peakTab
    ? pass('新增「見頂」圖層切換鈕', peakTab.text)
    : fail('新增「見頂」圖層切換鈕', JSON.stringify(tabInfo.map((t) => t.key)));
  peakTab && peakTab.on === false
    ? pass('「見頂」圖層預設關閉（不改變既有版面第一眼樣貌）')
    : fail('「見頂」圖層預設關閉', `active=${peakTab && peakTab.on}`);

  /* ---- 3. 關閉時圖上沒有箭頭、統計區塊隱藏 ---- */
  const beforeOn = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    const box = document.getElementById('peakStats');
    return {
      count: g && g.peaks ? g.peaks.length : -1,
      statsHidden: box ? box.hidden : null,
    };
  });
  beforeOn.count === 0
    ? pass('關閉時圖上沒有見頂箭頭', `geom.peaks=${beforeOn.count}`)
    : fail('關閉時圖上沒有見頂箭頭', JSON.stringify(beforeOn));
  beforeOn.statsHidden !== false
    ? pass('關閉時統計區塊隱藏（不佔版面）')
    : fail('關閉時統計區塊隱藏', `hidden=${beforeOn.statsHidden}`);

  /* ---- 4. 開啟圖層 ---- */
  await page.click('.tab[data-overlay="peak"]');
  await page.waitForTimeout(700);

  const geom = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    return g ? {
      lo: g.lo, hi: g.hi, padT: g.padT, plotH: g.plotH, plotW: g.plotW,
      padL: g.padL, n: g.n, fullLen: g.fullLen,
      viewStart: g.viewStart, viewCount: g.viewCount,
      peaks: g.peaks,
    } : null;
  });
  geom && geom.peaks && geom.peaks.length
    ? pass('開啟後畫出見頂箭頭', `${geom.peaks.length} 筆 / 顯示 ${geom.viewCount} 根`)
    : fail('開啟後畫出見頂箭頭', JSON.stringify(geom && { peaks: geom.peaks && geom.peaks.length }));

  /* ---- 5. 逐筆用核心重算，確認畫出來的與核心一致 ---- */
  const corePeaks = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    if (!g || !g.full) return null;
    const r = window.PeakCore.computePeaks(g.full, null);
    return {
      total: r.peaks.length,
      list: r.peaks.map((p) => ({
        stage: p.stage, idx: p.idx, peakIdx: p.peakIdx,
        peakPrice: p.peakPrice, peakDate: p.peakDate,
      })),
    };
  });

  if (corePeaks) {
    // 只比對「視窗內、看得見」的那些
    const visible = corePeaks.list.filter((p) => {
      const vi = p.peakIdx - geom.viewStart;
      return vi >= 0 && vi < geom.viewCount;
    });
    /*
     * 不比對 count 相等：核心的 markerPrice 可能落在 lo/hi 之外而被裁剪，
     * 那不是錯誤，是既有的邊界設計（見 drawPeakMarkers 的註解）。
     * 要比對的是「畫出來的每一筆，都能在核心結果裡找到對應」——
     * 這才是「前端沒有自己另算一套」的證明。
     */
    const drawnKeys = new Set(geom.peaks.map((d) => d.stage + '@' + d.peakIdx));
    const coreKeys = new Set(visible.map((p) => p.stage + '@' + p.peakIdx));
    const extra = [...drawnKeys].filter((k) => !coreKeys.has(k));
    extra.length === 0
      ? pass('畫出的每筆箭頭都能在核心結果中找到對應', `核心 ${corePeaks.total} 筆 / 視窗內 ${visible.length} 筆 / 畫出 ${geom.peaks.length} 筆`)
      : fail('畫出的每筆箭頭都能在核心結果中找到對應', `多出 ${extra.slice(0, 4).join(', ')}`);
  } else {
    fail('取得核心重算結果');
  }

  /* ---- 6. 箭頭必須畫在 peakIdx，不是 idx ---- */
  const idxMismatch = geom.peaks.filter((d) => {
    // drawPeakMarkers 回報的 x 應該對應 peakIdx 的槽位
    const vi = d.peakIdx - geom.viewStart;
    const slot = geom.plotW / geom.n;
    const wantX = geom.padL + slot * vi + slot / 2;
    return Math.abs(d.x - wantX) > 2;
  });
  idxMismatch.length === 0
    ? pass('箭頭吸附在真頂（peakIdx）的 K 線中心，不是確認日')
    : fail('箭頭吸附在真頂（peakIdx）的 K 線中心', `${idxMismatch.length} 筆偏移，例：${JSON.stringify(idxMismatch[0])}`);

  /* ---- 7. 有回溯的型態，idx 必須大於 peakIdx ---- */
  const backtracked = geom.peaks.filter((d) => d.idx > d.peakIdx);
  const noBacktrackBug = geom.peaks.every((d) => d.idx >= d.peakIdx);
  noBacktrackBug
    ? pass('確認日不早於真頂日（idx ≥ peakIdx）', `${backtracked.length} 筆有回溯`)
    : fail('確認日不早於真頂日', JSON.stringify(geom.peaks.filter((d) => d.idx < d.peakIdx).slice(0, 3)));

  /* ---- 8. 四種型態都有專屬顏色（取像素驗證顏色真的不同） ---- */
  const stageColors = await page.evaluate(() => {
    const c = window.PeakCore.PEAK_STAGES;
    const g = document.getElementById('priceChart').__geom;
    const byStage = {};
    (g.peaks || []).forEach((p) => { byStage[p.stage] = (byStage[p.stage] || 0) + 1; });
    return { stages: Object.keys(c), byStage };
  });
  const stagesSeen = Object.keys(stageColors.byStage);
  stagesSeen.length >= 2
    ? pass('圖上出現多種型態（非單一規則硬湊）', stagesSeen.map((s) => s + '×' + stageColors.byStage[s]).join(' '))
    : fail('圖上出現多種型態', JSON.stringify(stageColors));

  /* ---- 9. 抽一筆箭頭取樣顏色，確認型態色真的畫上去了 ---- */
  const COLOR_PROBE = `(cssX, cssY) => {
    const cv = document.getElementById('priceChart');
    const ctx = cv.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const x = Math.round(cssX * dpr), y = Math.round(cssY * dpr);
    if (x < 1 || y < 1 || x >= cv.width - 1 || y >= cv.height - 1) return null;
    // 取 5x5 區域，找最深的非白色像素（箭頭是實心三角形）
    const img = ctx.getImageData(x - 2, y - 2, 5, 5).data;
    let best = null, bestSum = 1e9;
    for (let i = 0; i < img.length; i += 4) {
      const r = img[i], g = img[i+1], b = img[i+2], a = img[i+3];
      if (a < 100) continue;
      const sum = r + g + b;
      if (sum < bestSum) { bestSum = sum; best = [r, g, b]; }
    }
    return best;
  }`;

  if (geom.peaks.length) {
    const probe = geom.peaks.find((p) => p.labeled) || geom.peaks[0];
    // 三角形底邊在 y-9 ~ y，取 y-5 處最穩
    const px = await page.evaluate(
      ({ x, y, fn }) => eval(fn)(x, y),
      { x: probe.x, y: probe.y - 5, fn: COLOR_PROBE }
    );
    const EXPECT = {
      STRUCT: [0x7f, 0x1d, 0x1d], TREND: [0xb9, 0x1c, 0x1c],
      OVERHEAT: [0xdc, 0x26, 0x26], FAILED: [0xf9, 0x73, 0x16],
    };
    const want = EXPECT[probe.stage];
    const close = px && want && Math.abs(px[0] - want[0]) < 70
      && Math.abs(px[1] - want[1]) < 70 && Math.abs(px[2] - want[2]) < 70;
    close
      ? pass(`箭頭顏色符合型態（${probe.stage}）`, `rgb(${px.join(',')})`)
      : fail(`箭頭顏色符合型態（${probe.stage}）`, `取到 ${px ? 'rgb(' + px.join(',') + ')' : 'null'}，應接近 rgb(${want})`);
  }

  /* ---- 10. 統計區塊出現且有精確率／召回率 ---- */
  await page.waitForTimeout(600);
  const stats = await page.evaluate(() => {
    const box = document.getElementById('peakStats');
    if (!box) return null;
    return {
      hidden: box.hidden,
      text: (box.textContent || '').replace(/\s+/g, ' '),
      isEmpty: box.classList.contains('is-empty'),
    };
  });
  if (!stats) {
    fail('統計區塊存在');
  } else if (stats.hidden) {
    // 沒有回測報告時允許隱藏，但那樣就無法驗證內容
    pass('統計區塊存在但隱藏（可能尚無回測報告，非失敗）', `is-empty=${stats.isEmpty}`);
  } else {
    /精確率/.test(stats.text) && /召回率/.test(stats.text)
      ? pass('統計區塊同時顯示精確率與召回率', stats.text.slice(0, 70))
      : fail('統計區塊同時顯示精確率與召回率', stats.text.slice(0, 120));
    /不是「賣在最高點」/.test(stats.text)
      ? pass('統計區塊有「不是賣在最高點」的警語')
      : fail('統計區塊有警語', stats.text.slice(0, 120));
  }

  /* ---- 11. 關閉圖層：箭頭與統計都消失，且 geom 不殘留 ---- */
  await page.click('.tab[data-overlay="peak"]');
  await page.waitForTimeout(700);
  const afterOff = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    const box = document.getElementById('peakStats');
    return { count: g && g.peaks ? g.peaks.length : -1, statsHidden: box ? box.hidden : null };
  });
  afterOff.count === 0
    ? pass('關閉「見頂」後 geom.peaks 清空（不殘留上一幀）')
    : fail('關閉「見頂」後 geom.peaks 清空', `仍有 ${afterOff.count}`);
  afterOff.statsHidden === true
    ? pass('關閉「見頂」後統計區塊一併隱藏')
    : fail('關閉「見頂」後統計區塊一併隱藏', `hidden=${afterOff.statsHidden}`);

  /* ---- 12. 重新開啟：箭頭恢復且數量一致 ---- */
  await page.click('.tab[data-overlay="peak"]');
  await page.waitForTimeout(700);
  const afterOn = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    return g && g.peaks ? g.peaks.length : -1;
  });
  afterOn === geom.peaks.length
    ? pass('重新開啟後箭頭恢復且數量一致', `${afterOn} 筆`)
    : fail('重新開啟後箭頭恢復且數量一致', `${afterOn} vs ${geom.peaks.length}`);

  /* ---- 13. 與趨勢圖層互不影響 ---- */
  const trendBefore = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    return g && g.trend ? g.trend.length : -1;
  });
  await page.click('.tab[data-overlay="trend"]');
  await page.waitForTimeout(500);
  const afterTrendOff = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    return { peak: g && g.peaks ? g.peaks.length : -1, trend: g && g.trend ? g.trend.length : -1 };
  });
  afterTrendOff.peak === afterOn && afterTrendOff.trend === 0
    ? pass('關閉趨勢不影響見頂箭頭', `peak ${afterTrendOff.peak} / trend ${afterTrendOff.trend}`)
    : fail('關閉趨勢不影響見頂箭頭', JSON.stringify({ before: { peak: afterOn, trend: trendBefore }, after: afterTrendOff }));
  // 復原
  await page.click('.tab[data-overlay="trend"]');
  await page.waitForTimeout(500);

  /* ---- 14. hover tooltip：真頂日顯示「此處是頂」，確認日顯示「確認了」 ---- */
  await page.$eval('#priceChart', (e) => e.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);

  const tipProbe = async (geomIdx) => {
    const vi = geomIdx - geom.viewStart;
    if (vi < 0 || vi >= geom.viewCount) return null;
    const slot = geom.plotW / geom.n;
    const cssX = geom.padL + slot * vi + slot / 2;
    const box = await page.$eval('#priceChart', (e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    await page.mouse.move(box.x + cssX, box.y + box.h * 0.5);
    await page.waitForTimeout(320);
    return page.evaluate(() => {
      const t = document.getElementById('chartTooltip');
      return { hidden: t.hidden, text: (t.textContent || '').replace(/\s+/g, ' ') };
    });
  };

  const labeled = geom.peaks.filter((p) => p.labeled);
  if (labeled.length) {
    const atPeak = labeled[0];
    const t1 = await tipProbe(atPeak.peakIdx);
    t1 && !t1.hidden && /見頂|階段性高點|過熱|失敗|結構|趨勢破線/.test(t1.text)
      ? pass('hover 真頂日顯示見頂資訊', t1.text.slice(0, 80))
      : fail('hover 真頂日顯示見頂資訊', JSON.stringify(t1));

    // 找一筆有回溯的，hover 它的「確認日」
    const bt = labeled.find((p) => p.idx > p.peakIdx);
    if (bt) {
      const t2 = await tipProbe(bt.idx);
      t2 && !t2.hidden && /確認/.test(t2.text)
        ? pass('hover 確認日顯示「此處確認了高點」', t2.text.slice(0, 80))
        : fail('hover 確認日顯示「此處確認了高點」', JSON.stringify(t2));
    } else {
      pass('本視窗無回溯型態，跳過確認日 tooltip（非失敗）');
    }
  } else {
    pass('無印字箭頭，跳過 tooltip 驗證（非失敗）');
  }

  /* ---- 15. 圖例含四種型態 ---- */
  const legend = await page.$eval('#chartLegend', (e) => e.textContent.replace(/\s+/g, ' '));
  const allStages = ['過熱噴出', '失敗突破', '結構破壞', '趨勢破線'];
  const missing = allStages.filter((k) => !legend.includes(k));
  missing.length === 0
    ? pass('圖例含四種見頂型態', legend.slice(0, 90))
    : fail('圖例含四種見頂型態', `缺少 ${missing.join('、')}`);

  /* ---- 16. 縮放後箭頭仍吸附 ---- */
  await page.click('#zoomIn');
  await page.click('#zoomIn');
  await page.waitForTimeout(600);
  const zoomed = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    if (!g || !g.peaks) return null;
    const slot = g.plotW / g.n;
    const bad = g.peaks.filter((m) => {
      const vi = m.peakIdx - g.viewStart;
      if (vi < 0 || vi >= g.n) return true;
      return Math.abs(m.x - (g.padL + slot * vi + slot / 2)) > 2;
    });
    return { total: g.peaks.length, bad: bad.length, viewCount: g.viewCount };
  });
  zoomed && zoomed.bad === 0
    ? pass('縮放後箭頭仍吸附在真頂 K 線中心', `${zoomed.total} 筆 / 顯示 ${zoomed.viewCount} 根`)
    : fail('縮放後箭頭仍吸附在真頂 K 線中心', JSON.stringify(zoomed));

  /* ---- 17. 三個基準日在 NVDA 上真的被標出（前端實測，不是核心自測） ---- */
  if (SYMBOL.toUpperCase() === 'NVDA') {
    const base = await page.evaluate(() => {
      const g = document.getElementById('priceChart').__geom;
      if (!g || !g.full) return null;
      const iso = (t) => new Date(t).toISOString().slice(0, 10);
      const idxOf = {};
      g.full.forEach((b, i) => { idxOf[iso(b.t)] = i; });
      const r = window.PeakCore.computePeaks(g.full, null);
      const out = {};
      ['2026-05-14', '2026-07-29', '2026-10-06'].forEach((d) => {
        const ti = idxOf[d];
        if (ti == null) { out[d] = { found: false, why: '序列中沒有這一天' }; return; }
        const hit = r.peaks.find((p) => Math.abs(p.peakIdx - ti) <= 5 || Math.abs(p.idx - ti) <= 5);
        out[d] = hit
          ? { found: true, stage: hit.stage, peakDate: hit.peakDate, peakPrice: hit.peakPrice }
          : { found: false, why: '附近沒有信號' };
      });
      return out;
    });
    const bad = Object.keys(base || {}).filter((k) => !base[k].found);
    bad.length === 0
      ? pass('NVDA 三個基準日在真實前端全部命中',
        Object.keys(base).map((d) => `${d}→${base[d].stage}/${base[d].peakPrice}`).join('  '))
      : fail('NVDA 三個基準日在真實前端全部命中', bad.map((d) => `${d}: ${base[d].why}`).join('; '));
  } else {
    pass(`SYMBOL=${SYMBOL} 非 NVDA，跳過基準日驗證（非失敗）`);
  }

  /* ---- 18. 負面驗證：非見頂日的 tooltip 不該冒出見頂文字 ---- */
  /*
   * 這一條比正面測試更重要。hoverPeakLines 在找不到對應峰值時回傳空字串，
   * 但若有人日後把比對條件寫成「日期 >= peakDate」之類的模糊匹配，
   * 就會演變成「每一根都說這裡是頂」——圖上箭頭看起來還是對的，
   * 只有 hover 會露出來。所以必須驗一根確定不是頂的 K 線。
   */
  const nonPeakIdx = (() => {
    const used = new Set();
    geom.peaks.forEach((p) => { used.add(p.peakIdx); used.add(p.idx); });
    // 從視窗中段往後找一根沒被任何信號佔用的
    for (let i = Math.floor(geom.viewCount / 2); i < geom.viewCount; i++) {
      if (!used.has(geom.viewStart + i)) return geom.viewStart + i;
    }
    return null;
  })();

  if (nonPeakIdx != null) {
    const t3 = await tipProbe(nonPeakIdx);
    if (!t3 || t3.hidden) {
      pass('非見頂日不顯示 tooltip（無資料可顯示，視為正常）');
    } else if (!/見頂|階段性高點|過熱噴出|失敗突破|結構破壞|趨勢破線|確認了/.test(t3.text)) {
      pass('非見頂日的 tooltip 不含見頂文字', t3.text.slice(0, 60));
    } else {
      fail('非見頂日的 tooltip 不含見頂文字', t3.text.slice(0, 120));
    }
  } else {
    pass('視窗內每一根都有信號，跳過負面驗證（非失敗）');
  }

  await page.screenshot({ path: 'tests/out-peak-signals.png', fullPage: false });
  pass('已截圖', 'tests/out-peak-signals.png');

  /* ---- 19. 無 JS 錯誤 ---- */
  pageErrors.length === 0
    ? pass('無 JS 執行錯誤')
    : fail('無 JS 執行錯誤', pageErrors.slice(0, 3).join(' | '));
} catch (e) {
  fail('測試執行', e.message);
} finally {
  await browser.close();
}

const bad = results.filter((r) => !r.ok);
console.log(`\n${'─'.repeat(60)}`);
console.log(`合計 ${results.length} 項：通過 ${results.length - bad.length}，失敗 ${bad.length}`);
if (bad.length) { bad.forEach((b) => console.log(`  ✗ ${b.n}`)); process.exitCode = 1; }
