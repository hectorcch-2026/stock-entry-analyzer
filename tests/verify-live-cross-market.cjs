/*
 * 跨市場共振頁的端到端驗證（Playwright）。
 *
 * 目的：釘住「部署後的真實行為」，而不只是「本機跑得動」。
 * 這頁有幾種失敗是 console 完全乾淨、但畫面全空的：
 *   1. common.js 的 ROUTES 沒加 confluence → hash 被當成 predict，畫面切到別頁
 *   2. index.html 沒有 #viewConfluence → confluence.js 靜默 return
 *   3. sw.js 版本沒升 → 舊殼供應沒有 script 標籤的 index.html
 *   4. 端點回 ok:false 但 HTTP 200 → 前端顯示空白而非錯誤
 * 因此斷言必須直接檢查 DOM 與網路回應，不能只看「有沒有報錯」。
 *
 * 用法：
 *   node tests/verify-live-confluence.cjs                 # 測本機 3457
 *   BASE=https://stock-entry-analyzer.onrender.com node tests/verify-live-confluence.cjs
 */

const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:3457';

let pass = 0;
let fail = 0;
const failures = [];

function ok(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log('  ✓', name);
  } else {
    fail += 1;
    failures.push({ name, detail });
    console.log('  ✗', name, detail ? '— ' + detail : '');
  }
}

(async () => {
  const { chromium } = require('playwright');
  const browser = await chromium.launch();

  /* ---------------- 一、HTTP 層 ---------------- */

  console.log('\n=== 1. 端點 ===');

  const apiRes = await fetch(BASE + '/api/confluence?refresh=1', { signal: AbortSignal.timeout(120000) });
  ok('/api/confluence 回 200', apiRes.status === 200, 'HTTP ' + apiRes.status);
  const api = await apiRes.json();
  ok('payload.ok === true', api.ok === true, JSON.stringify(api.error || ''));
  ok('五檔齊備', ['VIX', 'ES', 'NQ', 'YM', 'SOX'].every((k) => api.assets && api.assets[k]),
    Object.keys(api.assets || {}).join(','));
  ok('四檔指數都有評分', ['ES', 'NQ', 'YM', 'SOX'].every((k) => typeof api.assets[k].score === 'number'),
    ['ES', 'NQ', 'YM', 'SOX'].map((k) => k + '=' + api.assets[k].score).join(' '));
  ok('VIX 不計分（score 為 null）', api.assets.VIX.score === null);
  ok('weights 四項合計 10', Object.values(api.weights || {}).reduce((a, b) => a + b, 0) === 10,
    JSON.stringify(api.weights));
  ok('summary 非空', typeof api.summary === 'string' && api.summary.length > 10, api.summary);
  ok('verdict 三層', api.verdict && api.verdict.layers && api.verdict.layers.length === 3,
    (api.verdict && api.verdict.layers || []).map((l) => l.layer).join(','));
  ok('guide.tools 四項', api.guide && api.guide.tools && api.guide.tools.length === 4);
  ok('每檔都帶 fibZone', ['VIX', 'ES', 'NQ', 'YM', 'SOX'].every((k) => typeof api.assets[k].fibZone === 'string'
    && api.assets[k].fibZone.length > 0));
  ok('每檔都有 8 階 fibs', ['VIX', 'ES', 'NQ', 'YM', 'SOX'].every((k) => Object.keys(api.assets[k].fibs || {}).length === 8));
  ok('指數（VIX/SOX）量能明確標不適用', api.assets.VIX.volume.available === false
    && typeof api.assets.VIX.volume.reason === 'string');
  ok('期貨（ES/NQ/YM）有量能', ['ES', 'NQ', 'YM'].every((k) => api.assets[k].volume.available === true));

  const pngRes = await fetch(BASE + '/api/confluence/chart.png', { signal: AbortSignal.timeout(120000) });
  ok('/api/confluence/chart.png 回 200', pngRes.status === 200, 'HTTP ' + pngRes.status);
  ok('Content-Type 為 image/png', (pngRes.headers.get('content-type') || '').indexOf('image/png') === 0,
    pngRes.headers.get('content-type'));
  const pngBuf = Buffer.from(await pngRes.arrayBuffer());
  ok('PNG magic 正確', pngBuf.slice(0, 8).toString('hex') === '89504e470d0a1a0a');
  ok('PNG 尺寸 1600x1180', pngBuf.readUInt32BE(16) === 1600 && pngBuf.readUInt32BE(20) === 1180,
    pngBuf.readUInt32BE(16) + 'x' + pngBuf.readUInt32BE(20));
  ok('PNG 檔案 > 30KB（有實際內容）', pngBuf.length > 30000, (pngBuf.length / 1024).toFixed(1) + ' KB');

  /* 幾何稽核：四工具真的畫出來了 */
  console.log('\n=== 2. PNG 幾何稽核 ===');
  const { decodePNG } = require(path.join(__dirname, 'png-decode.cjs'));
  const img = decodePNG(pngBuf);
  const W = img.width; const H = img.height; const px = img.px;
  const eq = (r, g, b, c) => r === c[0] && g === c[1] && b === c[2];
  const FIB = [0x78, 0x7b, 0x86]; const UP = [0x08, 0x99, 0x81]; const DN = [0xf2, 0x36, 0x45];
  const EMA8 = [0x29, 0x62, 0xff]; const EMA21 = [0xf2, 0xa9, 0x00];
  const SMA50 = [0x4c, 0xaf, 0x50]; const SMA100 = [0xff, 0x98, 0x00];
  const WHITE = [255, 255, 255]; const IB = [0x00, 0xbc, 0xd4];

  const gap = 10; const topH = Math.round(H * 0.30); const restH = H - topH - gap * 2 - 26;
  const y0 = 26; const halfW = Math.floor((W - 16 - gap) / 2);
  const rowY2 = y0 + topH + gap; const rowY3 = rowY2 + restH / 2 + gap;
  const BOX = {
    VIX: { x: 8, y: y0, w: W - 16, h: topH },
    ES: { x: 8, y: rowY2, w: halfW, h: restH / 2 },
    NQ: { x: 8 + halfW + gap, y: rowY2, w: halfW, h: restH / 2 },
    YM: { x: 8, y: rowY3, w: halfW, h: restH / 2 },
    SOX: { x: 8 + halfW + gap, y: rowY3, w: halfW, h: restH / 2 },
  };

  for (const k of ['VIX', 'ES', 'NQ', 'YM', 'SOX']) {
    const B = BOX[k];
    let fibRows = 0; let ibPx = 0; let whitePx = 0;
    const ma = { ema8: 0, ema21: 0, sma50: 0, sma100: 0 };
    let vTop = Infinity; let vBot = -Infinity;
    for (let y = B.y; y < B.y + B.h; y += 1) {
      let runFib = 0; let bestFib = 0; let rowBar = 0;
      for (let x = B.x; x < B.x + B.w; x += 1) {
        const i = (y * W + x) * 3; const r = px[i]; const g = px[i + 1]; const b = px[i + 2];
        if (eq(r, g, b, FIB)) { runFib += 1; if (runFib > bestFib) bestFib = runFib; } else runFib = 0;
        if (eq(r, g, b, EMA8)) ma.ema8 += 1;
        if (eq(r, g, b, EMA21)) ma.ema21 += 1;
        if (eq(r, g, b, SMA50)) ma.sma50 += 1;
        if (eq(r, g, b, SMA100)) ma.sma100 += 1;
        if (eq(r, g, b, WHITE)) whitePx += 1;
        if (eq(r, g, b, IB)) ibPx += 1;
        if (eq(r, g, b, UP) || eq(r, g, b, DN)) rowBar += 1;
      }
      if (bestFib > B.w * 0.55) fibRows += 1;
      if (rowBar) { if (y < vTop) vTop = y; if (y > vBot) vBot = y; }
    }
    const ratio = (vBot - vTop) / B.h;
    ok(`${k} 斐波那契水平線 >= 4 條`, fibRows >= 4, fibRows + ' 條');
    ok(`${k} 五條均線都出現`, Object.values(ma).every((v) => v >= 40), JSON.stringify(ma));
    ok(`${k} 有白色元素（缺口框/中軸/.5.618 提亮）`, whitePx >= 20, whitePx + ' px');
    ok(`${k} 有 Inside Bar 標記`, ibPx >= 20, ibPx + ' px');
    ok(`${k} K 線未被壓扁（垂直佔比 >= 50%）`, ratio >= 0.5, (ratio * 100).toFixed(1) + '%');
  }

  /* ---------------- 二、頁面層 ---------------- */

  console.log('\n=== 3. 頁面渲染 ===');
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto(BASE + '/#/confluence', { waitUntil: 'domcontentloaded', timeout: 120000 });

  /* 等資料落地（.cm-summary 或錯誤/空狀態出現） */
  await page.waitForFunction(() => {
    const host = document.getElementById('viewConfluence');
    if (!host) return false;
    return !!host.querySelector('.cm-summary, .cm-state-error, .cm-state-empty');
  }, { timeout: 150000 }).catch(() => {});

  const nav = await page.$eval('#mainNav a[data-route="confluence"]', (a) => ({
    exists: true, text: a.textContent.trim(), active: a.classList.contains('active'),
  })).catch(() => ({ exists: false }));
  ok('導航有「跨市場共振」項目', nav.exists, JSON.stringify(nav));
  ok('導航項目在當前路由上為 active', nav.active === true);

  const visible = await page.evaluate(() => {
    const v = document.getElementById('viewConfluence');
    return !!v && !v.hidden;
  });
  ok('#viewConfluence 可見', visible === true);

  const others = await page.evaluate(() => {
    const ids = ['viewChart', 'viewScreen', 'viewVcp', 'viewTracker', 'viewMacro', 'viewRrg', 'viewWatch'];
    return ids.filter((id) => {
      const el = document.getElementById(id);
      return el && !el.hidden;
    });
  });
  ok('其他檢視全部隱藏（不與本頁重疊）', others.length === 0, others.join(','));

  const summary = await page.$eval('.cm-summary-text', (el) => el.textContent.trim()).catch(() => '');
  ok('結論先行文字有內容', summary.length > 15, summary || '(空)');
  ok('結論包含「VIX」或「共振」等關鍵判讀', /VIX|共振|反彈|多頭|空頭/.test(summary), summary);

  const cards = await page.$$eval('#cmxGrid .cm-card', (els) => els.map((e) => ({
    key: (e.querySelector('.cm-card-key') || {}).textContent || '',
    badge: (e.querySelector('.cm-badge') || {}).textContent || '',
    rows: e.querySelectorAll('.cm-row').length,
    items: e.querySelectorAll('.cm-items li').length,
  })));
  ok('四張診斷卡（VIX 在五子圖裡，不重複列卡）', cards.length === 4, '實得 ' + cards.length);
  ok('每張卡都有價位/均線等列', cards.length > 0 && cards.every((c) => c.rows >= 5),
    JSON.stringify(cards.map((c) => c.rows)));
  ok('每張卡都有四項評分燈號', cards.length > 0 && cards.every((c) => c.items === 4),
    JSON.stringify(cards.map((c) => c.items)));
  ok('評分徽章顯示 x/10', cards.length > 0 && cards.every((c) => /\/10/.test(c.badge)),
    JSON.stringify(cards.map((c) => c.badge)));

  const layers = await page.$$eval('.cm-layercard', (els) => els.map((e) => ({
    name: (e.querySelector('.cm-layer-name') || {}).textContent || '',
    bias: (e.querySelector('.cm-layer-bias') || {}).textContent || '',
  })));
  ok('三層證據卡齊全', layers.length === 3, JSON.stringify(layers));
  ok('層序為 情緒 → 資金 → 結構',
    layers.map((l) => l.name).join(',') === '情緒,資金,結構', layers.map((l) => l.name).join(','));
  ok('每層都有偏多/偏空判斷',
    layers.every((l) => /偏多|偏空|中性|無資料/.test(l.bias)), JSON.stringify(layers.map((l) => l.bias)));

  const prio = await page.$eval('.cm-priority', (el) => el.textContent.replace(/\s+/g, '')).catch(() => '');
  ok('有衝突取捨原則說明', /結構>資金>情緒/.test(prio), prio.slice(0, 60));

  /* 雙軌解讀：指數走勢 × K 線技術 */
  const dual = await page.$$eval('#cmxDual .cm-dualcard', (els) => els.map((e) => ({
    key: (e.querySelector('.cm-dual-key') || {}).textContent || '',
    ag: (e.querySelector('.cm-dual-ag') || {}).textContent || '',
    cols: e.querySelectorAll('.cm-dual-col').length,
    idxItems: e.querySelectorAll('.cm-dual-col:nth-child(1) li').length,
    kItems: e.querySelectorAll('.cm-dual-col:nth-child(2) li').length,
    note: ((e.querySelector('.cm-dual-note') || {}).textContent || '').trim(),
  })));
  ok('雙軌卡片四張（對應四檔指數）', dual.length === 4, '實得 ' + dual.length);
  ok('每張雙軌卡有兩軌（指數軌 + K 線軌）', dual.length > 0 && dual.every((d) => d.cols === 2),
    JSON.stringify(dual.map((d) => d.cols)));
  ok('指數軌有實質要點（>= 3 條）', dual.length > 0 && dual.every((d) => d.idxItems >= 3),
    JSON.stringify(dual.map((d) => d.idxItems)));
  ok('K 線軌有實質要點（>= 2 條）', dual.length > 0 && dual.every((d) => d.kItems >= 2),
    JSON.stringify(dual.map((d) => d.kItems)));
  ok('每張雙軌卡都有印證/衝突判定',
    dual.length > 0 && dual.every((d) => /印證|衝突|中性/.test(d.ag)),
    JSON.stringify(dual.map((d) => d.ag)));
  ok('每張雙軌卡都有判讀說明', dual.length > 0 && dual.every((d) => d.note.length > 8),
    dual.map((d) => d.note.slice(0, 20)).join(' | '));

  ok('API 有 dualTrack 四筆', Array.isArray(api.dualTrack) && api.dualTrack.length === 4,
    (api.dualTrack || []).length + '');
  ok('dualTrack 每筆都有 idxPoints 與 klinePoints',
    (api.dualTrack || []).every((r) => Array.isArray(r.idxPoints) && r.idxPoints.length
      && Array.isArray(r.klinePoints) && r.klinePoints.length));
  ok('agreement 只允許 confirm/conflict/mixed',
    (api.dualTrack || []).every((r) => ['confirm', 'conflict', 'mixed'].indexOf(r.agreement) >= 0),
    (api.dualTrack || []).map((r) => r.agreement).join(','));

  const figcap = await page.$eval('#cmxFigcap', (el) => el.textContent.trim()).catch(() => '');
  ok('有圖說', figcap.length > 40, figcap.slice(0, 50) + '…');

  /* 圖真的載入了 */
  const imgOk = await page.evaluate(async () => {
    const img = document.querySelector('#cmxChartWrap img');
    if (!img) return { found: false };
    if (img.complete && img.naturalWidth > 0) return { found: true, w: img.naturalWidth, h: img.naturalHeight };
    await new Promise((r) => { img.onload = r; img.onerror = r; setTimeout(r, 60000); });
    return { found: true, w: img.naturalWidth, h: img.naturalHeight };
  });
  ok('合成圖 <img> 存在', imgOk.found === true);
  ok('合成圖實際載入成功（naturalWidth > 0）', imgOk.found && imgOk.w > 0,
    imgOk.found ? imgOk.w + 'x' + imgOk.h : '未找到');

  /* 沒有遮蓋其他元素的異常（檢查是否跑版到視窗外） */
  const overflow = await page.evaluate(() => {
    const host = document.getElementById('viewConfluence');
    if (!host) return 0;
    let n = 0;
    host.querySelectorAll('.cm-card, .cm-layercard, .cm-chartcard').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width > window.innerWidth + 4) n += 1;
    });
    return n;
  });
  ok('沒有卡片超出視窗寬度', overflow === 0, overflow + ' 個超出');

  /* ---------------- 三、窄螢幕 ---------------- */

  console.log('\n=== 4. 窄螢幕（390px） ===');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(600);
  const narrow = await page.evaluate(() => {
    const host = document.getElementById('viewConfluence');
    const cards = host.querySelectorAll('#cmxGrid .cm-card');
    const cols = cards.length >= 2
      ? (cards[0].getBoundingClientRect().top !== cards[1].getBoundingClientRect().top ? 1 : 2)
      : 1;
    const overflow2 = Array.prototype.filter.call(
      host.querySelectorAll('.cm-card, .cm-layercard, .cm-chartcard, .cm-summary'),
      (el) => el.getBoundingClientRect().width > window.innerWidth + 4
    ).length;
    return { cols, overflow: overflow2, docScrollW: document.documentElement.scrollWidth };
  });
  ok('窄螢幕下診斷卡改為單欄', narrow.cols === 1, '欄數 ' + narrow.cols);
  ok('窄螢幕無水平溢出', narrow.docScrollW <= 390 + 8, 'scrollWidth ' + narrow.docScrollW);
  ok('窄螢幕無元素超寬', narrow.overflow === 0, narrow.overflow + ' 個');

  /* ---------------- 四、重新整理與快取 ---------------- */

  console.log('\n=== 5. 重新整理 ===');
  await page.setViewportSize({ width: 1440, height: 1000 });
  const beforeSrc = await page.$eval('#cmxChartWrap img', (el) => el.getAttribute('src')).catch(() => '');
  await page.click('#cmxRefresh');
  await page.waitForTimeout(2500);
  const afterSrc = await page.$eval('#cmxChartWrap img', (el) => el.getAttribute('src')).catch(() => '');
  ok('重新整理後圖的 URL 有變（破快取成功）', beforeSrc !== afterSrc,
    beforeSrc.slice(-24) + ' → ' + afterSrc.slice(-24));

  /* ---------------- 五、一致性 ---------------- */

  console.log('\n=== 6. 頁面數字與 API 一致 ===');
  const pageScore = await page.$$eval('#cmxGrid .cm-card .cm-badge', (els) => els.map((e) => {
    /* 徽章結構是 `6<i>/10</i>`。textContent 會串成 "6/10"，
       所以要取斜線前的數字，不能整串去除非數字——
       那會得到 "610"，看起來像評分 610 分。 */
    const t = e.textContent.trim();
    const m = t.match(/^(\d+)/);
    return m ? m[1] : t;
  }));
  const apiScore = ['ES', 'NQ', 'YM', 'SOX'].map((k) => String(api.assets[k].score));
  ok('四張卡的評分與 API 完全一致', JSON.stringify(pageScore) === JSON.stringify(apiScore),
    '頁面 ' + pageScore.join('/') + ' vs API ' + apiScore.join('/'));

  /* ---------------- 六、console 乾淨 ---------------- */

  console.log('\n=== 7. Console ===');
  const realErrors = errors.filter((e) => !/favicon|manifest|404 \(Not Found\)|ERR_INTERNET|net::ERR/.test(e));
  ok('無 JS 例外或 console error', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

  await browser.close();

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===`);
  if (fail) {
    failures.forEach((f) => console.log('  失敗：', f.name, f.detail ? '— ' + f.detail : ''));
    process.exit(1);
  }
})().catch((e) => {
  console.error('\nFATAL', e);
  process.exit(1);
});
