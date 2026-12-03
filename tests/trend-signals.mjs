/**
 * 趨勢信號 — 端到端驗證（真實瀏覽器，需本地伺服器）
 *
 * 為什麼要這支：
 *   「有畫東西」不代表「畫對」。趨勢標記最危險的失敗模式不是「沒畫」，
 *   而是**畫在錯的價格上**——使用者會依箭頭位置判斷轉折點。
 *   所以本測試不看「有沒有綠色像素」，而是：
 *
 *     1. 從瀏覽器裡把 computeTrend 的結果取出來，獨立重算一次
 *        EMA/RSI/均量與交叉條件，逐筆比對。
 *     2. 把 markerPrice 換算成該有的像素列，去那列取樣，
 *        確認真的有顏色（而且顏色是該方向的顏色）。
 *     3. 冷卻期、±2% 偏移、type 與 markerPrice 的方向一致性。
 *
 * 用法：
 *   PORT=5177 node server.js &
 *   node tests/trend-signals.mjs
 *   BASE=https://xxx.onrender.com/ node tests/trend-signals.mjs
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5177/';
const SYMBOL = process.env.SYMBOL || 'AAPL';

const results = [];
const pass = (n, d = '') => { results.push({ ok: true, n }); console.log(`  ✓ ${n}${d ? ' — ' + d : ''}`); };
const fail = (n, d = '') => { results.push({ ok: false, n }); console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`); };

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });

const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });

/** 在某個 CSS 像素列取樣，統計紅/綠飽和像素 */
const SAMPLE_ROW = `(cssY, x0, x1) => {
  const cv = document.getElementById('priceChart');
  const ctx = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const yPx = Math.round(cssY * dpr);
  const a0 = Math.max(0, Math.round(x0 * dpr));
  const a1 = Math.min(cv.width, Math.round(x1 * dpr));
  if (yPx < 0 || yPx >= cv.height || a1 <= a0) return null;
  const img = ctx.getImageData(a0, yPx, a1 - a0, 1).data;
  let red = 0, green = 0, bluish = 0, orange = 0, purple = 0, total = 0;
  for (let x = 0; x < a1 - a0; x++) {
    const i = x * 4, r = img[i], g = img[i+1], b = img[i+2], a = img[i+3];
    if (a < 40) continue;
    total++;
    if (r > 170 && g < 100 && b < 100) red++;
    else if (g > 110 && r < 110 && b < 140) green++;
    else if (b > 140 && r < 110) bluish++;
    else if (r > 190 && g > 70 && g < 150 && b < 90) orange++;
    else if (r > 110 && r < 190 && b > 170 && g < 110) purple++;
  }
  return { red, green, bluish, orange, purple, total };
}`;

try {
  console.log(`\n趨勢信號驗證 — ${BASE} (${SYMBOL})\n`);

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

  await page.waitForTimeout(1000);

  /* ---- 1. 圖層按鈕 ---- */
  const tabInfo = await page.$$eval('.tab[data-overlay]', (els) =>
    els.map((e) => ({ key: e.dataset.overlay, on: e.classList.contains('active'), text: e.textContent.trim() }))
  );
  const trendTab = tabInfo.find((t) => t.key === 'trend');
  trendTab
    ? pass('新增「趨勢」圖層切換鈕', trendTab.text)
    : fail('新增「趨勢」圖層切換鈕', JSON.stringify(tabInfo.map((t) => t.key)));
  trendTab?.on ? pass('「趨勢」圖層預設開啟') : fail('「趨勢」圖層預設開啟', String(trendTab?.on));

  /* ---- 2. 取出前端算出的信號，獨立重算比對 ---- */
  const geom = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    return g ? {
      lo: g.lo, hi: g.hi, padT: g.padT, plotH: g.plotH, plotW: g.plotW,
      padL: g.padL, n: g.n, fullLen: g.fullLen, viewStart: g.viewStart, viewCount: g.viewCount,
      trend: g.trend,
    } : null;
  });
  geom ? pass('圖表幾何可用', `n=${geom.n} full=${geom.fullLen} trend標記=${geom.trend?.length}`)
       : fail('圖表幾何可用');

  // 從 fetch 拿到同一份序列，在 Node 端獨立重算
  const candles = await page.evaluate(async (sym) => {
    // 直接讀前端用的那條序列（不重打 API，避免兩份資料不同步）
    const g = document.getElementById('priceChart').__geom;
    return g && g.full ? g.full.map((b) => ({ t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })) : null;
  }, SYMBOL);
  !candles ? fail('取得序列') : pass('取得序列', `${candles.length} 根`);

  /* ---- 3. 獨立重算（Node 端，不共用前端程式碼） ---- */
  function emaCalc(vals, p) {
    const k = 2 / (p + 1);
    const out = new Array(vals.length).fill(null);
    let prev = null;
    for (let i = 0; i < vals.length; i++) {
      const v = vals[i];
      if (v == null || !isFinite(v)) { out[i] = prev; continue; }
      prev = prev == null ? v : v * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }
  function smaCalc(vals, p) {
    const out = new Array(vals.length).fill(null);
    let sum = 0;
    for (let i = 0; i < vals.length; i++) {
      sum += vals[i];
      if (i >= p) sum -= vals[i - p];
      if (i >= p - 1) out[i] = sum / p;
    }
    return out;
  }
  function rsiCalc(vals, p) {
    const out = new Array(vals.length).fill(null);
    if (vals.length <= p) return out;
    let gain = 0, loss = 0;
    for (let i = 1; i <= p; i++) { const d = vals[i] - vals[i - 1]; if (d >= 0) gain += d; else loss -= d; }
    let ag = gain / p, al = loss / p;
    out[p] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    for (let i = p + 1; i < vals.length; i++) {
      const d = vals[i] - vals[i - 1];
      ag = (ag * (p - 1) + (d > 0 ? d : 0)) / p;
      al = (al * (p - 1) + (d < 0 ? -d : 0)) / p;
      out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
    }
    return out;
  }

  const CFG = { emaFast: 12, emaSlow: 26, maLong: 50, rsiPeriod: 14, volPeriod: 20, rsiUp: 50, mult: 1, cooldown: 5, offPct: 0.02 };

  const closes = candles.map((b) => (isFinite(b.c) ? b.c : null));
  const emaF = emaCalc(closes, CFG.emaFast);
  const emaS = emaCalc(closes, CFG.emaSlow);
  const maL = smaCalc(closes.map((v) => (v == null ? 0 : v)), CFG.maLong);
  const rsiA = rsiCalc(closes.map((v) => (v == null ? 0 : v)), CFG.rsiPeriod);
  const volA = smaCalc(candles.map((b) => (isFinite(b.v) ? b.v : 0)), CFG.volPeriod);

  const expect = [];
  const last = { UP: -1e9, DOWN: -1e9 };
  for (let i = 1; i < candles.length; i++) {
    const f0 = emaF[i - 1], s0 = emaS[i - 1], f1 = emaF[i], s1 = emaS[i];
    if (f0 == null || s0 == null || f1 == null || s1 == null) continue;
    if (closes[i] == null) continue;
    const up = f0 <= s0 && f1 > s1;
    const dn = f0 >= s0 && f1 < s1;
    if (!up && !dn) continue;
    const bar = candles[i];
    let type, markerPrice;
    if (up) {
      if (rsiA[i] == null || !(rsiA[i] > CFG.rsiUp)) continue;
      if (volA[i] == null || !((bar.v || 0) > volA[i] * CFG.mult)) continue;
      type = 'UP';
      markerPrice = bar.l * (1 - CFG.offPct);
    } else {
      if (maL[i] == null || !(closes[i] < maL[i])) continue;
      type = 'DOWN';
      markerPrice = bar.h * (1 + CFG.offPct);
    }
    if (i - last[type] < CFG.cooldown) continue;
    last[type] = i;
    expect.push({ idx: i, type, markerPrice, t: bar.t });
  }

  const uiSignals = geom && geom.trend ? geom.trend : [];
  const uiCount = uiSignals.length;
  /*
   * 只比對「畫得出來」的那些：落在視窗外或超出 lo/hi 的標記
   * 依設計不畫（見 drawTrendMarkers 的邊界處理），
   * 所以 count 可能小於 expect.length。比對的是「畫出來的那些都對」，
   * 而不是「一個都不能少」——後者會把正確的邊界裁剪誤報成失敗。
   */
  const expectVisible = expect.filter((e) => {
    const y = geom.padT + geom.plotH * (1 - (e.markerPrice - geom.lo) / (geom.hi - geom.lo));
    const vi = e.idx - geom.viewStart;
    return y >= geom.padT - 2 && y <= geom.padT + geom.plotH + 2
      && vi >= 0 && vi < geom.viewCount;
  });

  expect.length > 0
    ? pass('獨立重算得到信號', `${expect.length} 筆（視窗內應畫 ${expectVisible.length} 筆）`)
    : fail('獨立重算得到信號', '0 筆——條件可能過嚴或資料不足');

  uiCount === expectVisible.length
    ? pass('前端畫出的信號數與獨立重算一致', `${uiCount} 筆`)
    : fail('前端畫出的信號數與獨立重算一致', `前端 ${uiCount} vs 期望 ${expectVisible.length}`);

  /* 逐筆比對 type 與座標 */
  let mismatched = 0;
  uiSignals.forEach((u, k) => {
    const e = expectVisible[k];
    if (!e) { mismatched++; return; }
    if (u.type !== e.type) mismatched++;
    if (Math.abs(u.x - (geom.padL + (geom.plotW / geom.n) * (e.idx - geom.viewStart) + (geom.plotW / geom.n) / 2)) > 1.5) mismatched++;
    if (Math.abs(u.y - (geom.padT + geom.plotH * (1 - (e.markerPrice - geom.lo) / (geom.hi - geom.lo)))) > 1.5) mismatched++;
  });
  mismatched === 0
    ? pass('每筆標記的方向與像素座標都正確')
    : fail('每筆標記的方向與像素座標都正確', `${mismatched} 筆不符`);

  /* ---- 4. ±2% 偏移 ---- */
  let offBad = 0;
  uiSignals.forEach((u) => {
    const bar = candles[u.idx];
    if (!bar) return;
    if (u.type === 'UP') {
      const want = bar.l * 0.98;
      const got = geom.lo + (geom.hi - geom.lo) * (1 - (u.y - geom.padT) / geom.plotH);
      if (Math.abs(got - want) / want > 0.004) offBad++;
    } else {
      const want = bar.h * 1.02;
      const got = geom.lo + (geom.hi - geom.lo) * (1 - (u.y - geom.padT) / geom.plotH);
      if (Math.abs(got - want) / want > 0.004) offBad++;
    }
  });
  offBad === 0
    ? pass('標記距高低點 2% 偏移正確')
    : fail('標記距高低點 2% 偏移正確', `${offBad} 筆偏移錯誤`);

  /* ---- 5. 冷卻期 ---- */
  const upIdx = expect.filter((e) => e.type === 'UP').map((e) => e.idx);
  const dnIdx = expect.filter((e) => e.type === 'DOWN').map((e) => e.idx);
  const tooClose = (arr) => arr.some((v, i) => i > 0 && v - arr[i - 1] < CFG.cooldown);
  !tooClose(upIdx) && !tooClose(dnIdx)
    ? pass('同方向信號間隔 ≥ 5 個交易日', `UP ${upIdx.length} 筆 / DOWN ${dnIdx.length} 筆`)
    : fail('同方向信號間隔 ≥ 5 個交易日', `UP=${JSON.stringify(upIdx)} DOWN=${JSON.stringify(dnIdx)}`);

  /* ---- 6. 三條線真的畫出來（取樣顏色） ---- */
  const lineProbe = await page.evaluate(
    ({ geo, sample }) => {
      const g = document.getElementById('priceChart').__geom;
      const out = { ema: null, ma50: null };
      // 取最後 20 根的區段，沿水平掃描找藍色（EMA12）與紫色（MA50）
      const x0 = g.padL + g.plotW * 0.72;
      const x1 = g.padL + g.plotW * 0.99;
      let blue = 0, purple = 0;
      for (let y = g.padT; y < g.padT + g.plotH; y += 1) {
        const px = eval(sample)(y, x0, x1);
        if (!px) continue;
        blue += px.bluish;
        purple += px.purple;
      }
      out.ema = blue;
      out.ma50 = purple;
      return out;
    },
    { geo: { padL: geom.padL, padT: geom.padT, plotW: geom.plotW, plotH: geom.plotH }, sample: SAMPLE_ROW }
  );
  lineProbe.ema > 30
    ? pass('EMA12 藍色實線已繪製', `藍色像素 ${lineProbe.ema}`)
    : fail('EMA12 藍色實線已繪製', `藍色像素僅 ${lineProbe.ema}`);
  lineProbe.ma50 > 10
    ? pass('MA50 紫色虛線已繪製', `紫色像素 ${lineProbe.ma50}`)
    : fail('MA50 紫色虛線已繪製', `紫色像素僅 ${lineProbe.ma50}`);

  /* ---- 7. 圖例 ---- */
  const legend = await page.$eval('#chartLegend', (e) => e.textContent);
  ['EMA12', 'EMA26', 'MA50', '多頭轉折', '空頭轉折'].every((k) => legend.includes(k))
    ? pass('圖例含三條線與兩種信號', legend.replace(/\s+/g, ' ').slice(0, 80))
    : fail('圖例含三條線與兩種信號', legend.replace(/\s+/g, ' ').slice(0, 120));

  /* ---- 8. hover tooltip 顯示觸發條件 ---- */
  await page.$eval('#priceChart', (e) => e.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);

  let tipHit = null;
  if (expectVisible.length) {
    const target = expectVisible[Math.floor(expectVisible.length / 2)];
    const vi = target.idx - geom.viewStart;
    const slot = geom.plotW / geom.n;
    const cssX = geom.padL + slot * vi + slot / 2;
    const box = await page.$eval('#priceChart', (e) => {
      const r = e.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    });
    await page.mouse.move(box.x + cssX, box.y + box.h * 0.5);
    await page.waitForTimeout(350);
    tipHit = await page.evaluate(() => {
      const t = document.getElementById('chartTooltip');
      return { hidden: t.hidden, text: t.textContent || '' };
    });
  }

  if (!expectVisible.length) {
    pass('無視窗內信號，跳過 tooltip 驗證（非失敗）');
  } else if (tipHit && !tipHit.hidden && /多頭轉折|空頭轉折/.test(tipHit.text) && /觸發/.test(tipHit.text)) {
    pass('hover 顯示信號與觸發條件', tipHit.text.replace(/\s+/g, ' ').slice(0, 70));
  } else {
    fail('hover 顯示信號與觸發條件', `${JSON.stringify(tipHit)}`);
  }

  /* ---- 9. 關閉圖層後標記消失 ---- */
  await page.click('.tab[data-overlay="trend"]');
  await page.waitForTimeout(400);
  const afterOff = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    return { count: g && g.trend ? g.trend.length : -1, n: g ? g.n : 0 };
  });
  afterOff.count === 0
    ? pass('關閉「趨勢」後標記清空')
    : fail('關閉「趨勢」後標記清空', `仍有 ${afterOff.count}`);
  await page.click('.tab[data-overlay="trend"]');
  await page.waitForTimeout(400);
  const afterOn = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    return g && g.trend ? g.trend.length : -1;
  });
  afterOn === uiCount
    ? pass('重新開啟後標記恢復', `${afterOn} 筆`)
    : fail('重新開啟後標記恢復', `${afterOn} vs ${uiCount}`);

  /* ---- 10. 縮放後標記仍對齊 ---- */
  await page.click('#zoomIn');
  await page.click('#zoomIn');
  await page.waitForTimeout(500);
  const zoomed = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    if (!g || !g.trend) return null;
    const slot = g.plotW / g.n;
    // 每個標記的 x 必須落在某根 K 線的中心上
    const bad = g.trend.filter((m) => {
      const vi = Math.round((m.x - g.padL - slot / 2) / slot);
      const wantX = g.padL + slot * vi + slot / 2;
      return Math.abs(m.x - wantX) > 2 || vi < 0 || vi >= g.n;
    });
    return { total: g.trend.length, bad: bad.length, n: g.n, viewCount: g.viewCount };
  });
  zoomed && zoomed.bad === 0
    ? pass('縮放後標記仍吸附在 K 線中心', `${zoomed.total} 筆 / 顯示 ${zoomed.viewCount} 根`)
    : fail('縮放後標記仍吸附在 K 線中心', JSON.stringify(zoomed));

  await page.screenshot({ path: 'tests/out-trend-signals.png', fullPage: false });
  pass('已截圖', 'tests/out-trend-signals.png');

  /**
   * ---- 12. 文字膠囊不重疊 ----
   *
   * 這一條不是「nice to have」。第一版的反疊字用「中心點距離 > 44px」判斷，
   * 而膠囊實測寬 50px——中心相距 44 時仍有 6px 重疊。當下只有 MSFT 踩到，
   * 而且重疊的是兩個同色膠囊，肉眼看起來只是「字有點糊」，很難發現。
   *
   * 這裡只驗 labeled === true 的那些：反疊字是依序貪心的，
   * 被省略的標籤本來就沒有矩形，把它們算進來會產生假陽性
   * ——第一版驗證腳本就這樣誤報了兩筆。
   */
  const overlap = await page.evaluate(() => {
    const g = document.getElementById('priceChart').__geom;
    if (!g || !g.trend) return null;
    const ctx = document.getElementById('priceChart').getContext('2d');
    ctx.font = '600 10px ui-sans-serif, system-ui, -apple-system, sans-serif';
    // 兩種文案取較寬的當保守估計
    const w = Math.max(ctx.measureText('多頭轉折').width, ctx.measureText('空頭轉折').width) + 10;
    const boxes = g.trend.filter((m) => m.labeled).map((m) => {
      const baseY = m.type === 'UP' ? m.y + 9 : m.y - 9;
      const cy = m.type === 'UP' ? baseY + 9 : baseY - 9;
      return { cx: m.x, cy, w, h: 15 };
    });
    const hits = [];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], c = boxes[j];
        if (Math.abs(a.cx - c.cx) < (a.w + c.w) / 2 && Math.abs(a.cy - c.cy) < (a.h + c.h) / 2) {
          hits.push([Math.round(a.cx), Math.round(c.cx)]);
        }
      }
    }
    return { signals: g.trend.length, labeled: boxes.length, hits };
  });
  overlap && overlap.hits.length === 0
    ? pass('文字膠囊互不重疊', `${overlap.signals} 筆信號，${overlap.labeled} 筆印字`)
    : fail('文字膠囊互不重疊', JSON.stringify(overlap));

  /* ---- 11. 無 JS 錯誤 ---- */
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
