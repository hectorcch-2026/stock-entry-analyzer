'use strict';

/*
 * E2E：分鐘級盤中（5 分 / 15 分 / 30 分）
 * ================================================================
 *
 * ── 這個測試在防什麼 ────────────────────────────────────────
 *
 * 週期切換這個功能有三層「看起來正常」的失敗模式，全部不會報錯：
 *
 *   ① **按鈕高亮，但圖是別的週期。**
 *      setTimeframe 原本是 `tf === 'week' ? 'week' : 'day'`，
 *      加上新值之後會被靜默吃掉。所以不能只斷言 class，
 *      必須斷言「畫出來的相鄰兩根相差幾分鐘」。
 *
 *   ② **後端把週期換掉，前端不知道。**
 *      server.js 的 interval 白名單原本手寫 ['1d','1h','1wk']，
 *      新增的分鐘級不在裡面 → 送 5m 被改成 '1d'，回一份 **200 OK、
 *      250 根、價位正確** 的日 K。根數與價位全部合理，
 *      唯一的判據是相鄰兩根的時間間隔。這是本檔的核心斷言。
 *
 *   ③ **快取把不同週期當成同一份。**
 *      「已有同週期資料就直接重繪」若只比 range 不比 interval，
 *      5m 的 i5d 與 15m 的 i5d 會被當成同一份 → 按「15 分」
 *      畫出 5 分線，而狀態列寫「15 分」（因為狀態文字另外算）。
 *      所以必須做 5m → 15m → 30m 的連續切換並逐次驗間隔。
 *
 * ── 為什麼用「時間間隔」當核心判據 ──────────────────────────
 * 根數會受上游歷史長度影響而浮動（1m/i1d 只有 250 根、
 * 5m/i1d 只有 79 根），拿它當斷言會很脆。
 * 但「5 分 K 的中位間隔是 5 分鐘」是穩定的性質，
 * 而且正是使用者看圖時真正在意的東西。
 *
 * ── 復權狀態（使用者的明確要求）────────────────────────────
 * 日線走 yahoo-adjclose，盤中走 adj:'none'。兩種價位畫在同一個
 * 地方，使用者一定會拿盤中價去對照日線均線 —— 除息日之前未復權
 * 價系統性偏高，判讀會整段偏移。所以狀態列必須寫「未調整價」，
 * 這是本測試的一條硬斷言，不是「有最好」。
 *
 * ── 按鈕可見性 ──────────────────────────────────────────────
 * 六顆按鈕在 1180px 以下會換行，把圖表頭從 162px 撐到 201px
 * （+39px = 少一整排 K 線）。垂直預算是 e2e-layout-budget 的
 * 硬契約，所以 ≥1181px 顯示、以下隱藏，兩邊都要驗。
 *
 * ── 執行前提 ────────────────────────────────────────────────
 *   需要一個跑起來的伺服器。預設 5177，可用 BASE 覆寫。
 *   需要對外網路（要打 Yahoo 取真實盤中資料）。
 *
 * 執行：node tests/e2e-intraday.cjs
 */

const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://127.0.0.1:5177';

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass += 1;
    console.log('  ✓ ' + name + (detail ? ' — ' + detail : ''));
  } else {
    fail += 1;
    failures.push(name + (detail ? ' — ' + detail : ''));
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}

/**
 * 相鄰兩根的中位時間間隔（分鐘）。
 *
 * 為什麼用中位數而不是平均：盤中序列會跨交易日，收盤到隔天開盤
 * 是一段 17 小時以上的空檔，平均值會被它拉歪；中位數不受影響。
 * 只看前 60 根是為了避開「最後一根是當日未完成 K」造成的尾部異常。
 */
function medianGapMin(ts) {
  if (!ts || ts.length < 3) return null;
  const gaps = [];
  for (let i = 1; i < Math.min(ts.length, 60); i += 1) gaps.push(ts[i] - ts[i - 1]);
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] / 60000;
}

(async () => {
  const browser = await chromium.launch();

  /* ══════════ A. 後端契約（不經瀏覽器，直接打端點）══════════ */
  console.log('\nA. 後端 — interval 白名單與區間組合');

  const page = await browser.newPage();
  /* 用瀏覽器 context 打 API 是為了共用「真的伺服器」，
     不需要另外引入 http 模組；而且 response.ok 與 status 都拿得到。 */
  async function api(path) {
    const r = await page.request.get(BASE + path);
    let j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    return { status: r.status(), body: j };
  }

  const allowed = [
    ['5m', 'i5d', 5], ['5m', 'i1mo', 5], ['5m', 'i1d', 5],
    ['1m', 'i1d', 1], ['1m', 'i5d', 1],
    ['15m', 'i1mo', 15], ['30m', 'i1mo', 30],
    ['1h', 'h1mo', 60],
  ];
  for (const [iv, rg, wantGap] of allowed) {
    const r = await api(`/api/kline?symbol=AAPL&interval=${iv}&range=${rg}`);
    const b = r.body || {};
    const gap = medianGapMin((b.candles || []).map((c) => c.t));
    ok(r.status === 200 && b.ok === true,
      `${iv}/${rg} 回 200`,
      `status=${r.status}`);
    ok(b.interval === iv,
      `${iv}/${rg} 回傳的 interval 是 ${iv}（不是被偷換）`,
      `實得 ${b.interval}`);
    ok(Math.abs(gap - wantGap) < 0.51,
      `${iv}/${rg} 相鄰兩根相差 ${wantGap} 分鐘`,
      `實得 ${gap === null ? 'n/a' : gap.toFixed(0)} 分 · ${b.bars} 根`);
    ok(b.adj === 'none',
      `${iv}/${rg} 標記為未復權（adj=none）`,
      `adj=${b.adj}`);
  }

  /* 不支援的組合必須明確報錯，不能靜默退回日線 */
  const rejected = [
    ['1m', 'i1mo', 'BAD_RANGE'],
    ['5m', 'i3mo', 'BAD_RANGE'],
    ['30m', '5y', 'BAD_RANGE'],
    ['7m', 'i5d', 'BAD_INTERVAL'],
  ];
  for (const [iv, rg, wantCode] of rejected) {
    const r = await api(`/api/kline?symbol=AAPL&interval=${iv}&range=${rg}`);
    const code = r.body && r.body.error ? r.body.error.code : null;
    ok(r.status === 400 && code === wantCode,
      `${iv}/${rg} 被拒且錯誤碼是 ${wantCode}`,
      `status=${r.status} code=${code}`);
    /* 關鍵：拒絕時不能回一份「看起來能用」的日 K */
    ok(!(r.body && r.body.ok === true && r.body.candles && r.body.candles.length),
      `${iv}/${rg} 被拒時沒有偷回一份資料`,
      `candles=${r.body && r.body.candles ? r.body.candles.length : 'none'}`);
  }

  /* ══════════ B. 按鈕可見性（媒體查詢契約）══════════ */
  console.log('\nB. 按鈕 — 寬螢幕顯示、窄螢幕收合');

  async function btnsAt(width) {
    const p = await browser.newPage();
    await p.setViewportSize({ width, height: 900 });
    await p.goto(BASE + '/?symbol=AAPL', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(4500);
    await p.evaluate(() => { const t = document.getElementById('tab-tech'); if (t) t.click(); });
    await p.waitForTimeout(700);
    const m = await p.evaluate(() => {
      const all = [].slice.call(document.querySelectorAll('.tf-btn'));
      const vis = all.filter((b) => b.getBoundingClientRect().width > 0);
      return {
        total: all.length,
        visCount: vis.length,
        visTf: vis.map((b) => b.dataset.tf),
        intradayVis: vis.filter((b) => /^(1m|5m|15m|30m)$/.test(b.dataset.tf)).length,
        headH: (() => {
          const h = document.querySelector('.chart-head');
          return h ? Math.round(h.getBoundingClientRect().height) : -1;
        })(),
      };
    });
    await p.close();
    return m;
  }

  for (const w of [1528, 1366, 1181]) {
    const m = await btnsAt(w);
    ok(m.intradayVis === 3,
      `${w}px：3 顆分鐘級按鈕都顯示`,
      `實得 ${m.intradayVis}（可見 ${m.visTf.join(',')}）`);
    ok(m.visCount === 6, `${w}px：可見週期按鈕共 6 顆`, `實得 ${m.visCount}`);
  }
  for (const w of [1180, 1000, 900, 390]) {
    const m = await btnsAt(w);
    ok(m.intradayVis === 0,
      `${w}px：分鐘級按鈕收合（不佔垂直預算）`,
      `實得 ${m.intradayVis}`);
    ok(m.visCount === 3 && m.visTf.indexOf('day') >= 0
      && m.visTf.indexOf('week') >= 0 && m.visTf.indexOf('hour') >= 0,
      `${w}px：日／週／小時三顆仍在`,
      `可見 ${m.visTf.join(',')}`);
  }

  /* ══════════ C. 互動：切週期 → 圖真的換了 ══════════ */
  console.log('\nC. 互動 — 逐一切換並驗證畫出來的間隔');

  const gp = await browser.newPage();
  const pageErrors = [];
  gp.on('pageerror', (e) => pageErrors.push(e.message));
  gp.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });
  await gp.setViewportSize({ width: 1528, height: 900 });
  await gp.goto(BASE + '/?symbol=AAPL', { waitUntil: 'domcontentloaded' });
  await gp.waitForTimeout(5000);
  await gp.evaluate(() => { const t = document.getElementById('tab-tech'); if (t) t.click(); });
  await gp.waitForTimeout(800);

  /** 讀圖上實際畫的序列（__geom.full 是完整序列，不受縮放影響） */
  async function geom() {
    return gp.evaluate(() => {
      const el = document.getElementById('priceChart');
      const g = el && el.__geom;
      const c = (g && (g.full || g.series)) || [];
      const act = document.querySelector('.tf-btn.active');
      const st = document.getElementById('rangeStatus');
      const rgBtns = [].slice.call(document.querySelectorAll('#rangeGroup .range-btn'));
      return {
        n: c.length,
        ts: c.map((x) => x.t),
        tf: act ? act.dataset.tf : null,
        status: st ? st.textContent : '',
        statusHidden: st ? st.hidden : null,
        rangeKeys: rgBtns.map((b) => b.dataset.range),
        rangeActive: (rgBtns.filter((b) => b.classList.contains('active'))[0] || {}).dataset
          ? rgBtns.filter((b) => b.classList.contains('active'))[0].dataset.range : null,
      };
    });
  }

  async function clickTf(tf) {
    await gp.click(`.tf-btn[data-tf="${tf}"]`);
    await gp.waitForTimeout(3200);
  }

  /* 基準：日線 */
  const day0 = await geom();
  ok(day0.tf === 'day', '預設週期是日線', `tf=${day0.tf}`);
  const dayGap = medianGapMin(day0.ts);
  ok(dayGap !== null && dayGap >= 1000,
    '日線相鄰兩根相隔一天以上',
    `${dayGap === null ? 'n/a' : dayGap.toFixed(0)} 分 · ${day0.n} 根`);

  /* 5 分 */
  await clickTf('5m');
  const m5 = await geom();
  ok(m5.tf === '5m', '按「5 分」後按鈕高亮在 5m', `tf=${m5.tf}`);
  const g5 = medianGapMin(m5.ts);
  ok(g5 !== null && Math.abs(g5 - 5) < 0.51,
    '5 分：圖上相鄰兩根真的相差 5 分鐘',
    `${g5 === null ? 'n/a' : g5.toFixed(0)} 分 · ${m5.n} 根`);
  ok(/未調整價/.test(m5.status),
    '5 分：狀態列標明「未調整價」',
    `「${m5.status}」`);
  ok(/5 分/.test(m5.status), '5 分：狀態列說明粒度是 5 分', `「${m5.status}」`);
  /* 區間按鈕要換成 i1d/i5d/i1mo 三顆，不能留著日線的 3m/6m/… */
  ok(m5.rangeKeys.indexOf('i5d') >= 0 && m5.rangeKeys.indexOf('3m') < 0,
    '5 分：時間區間按鈕換成盤中那一組',
    `按鈕=${m5.rangeKeys.join(',')}`);

  /* 15 分 —— 這裡專門抓「快取只比 range 不比 interval」的錯配 */
  await clickTf('15m');
  const m15 = await geom();
  const g15 = medianGapMin(m15.ts);
  ok(m15.tf === '15m', '按「15 分」後按鈕高亮在 15m', `tf=${m15.tf}`);
  ok(g15 !== null && Math.abs(g15 - 15) < 0.51,
    '15 分：圖上相鄰兩根真的相差 15 分鐘（不是沿用 5 分那份）',
    `${g15 === null ? 'n/a' : g15.toFixed(0)} 分 · ${m15.n} 根`);
  ok(Math.abs(g15 - g5) > 1,
    '15 分與 5 分是不同的序列（防快取錯配）',
    `5m=${g5.toFixed(0)} 分 vs 15m=${g15.toFixed(0)} 分`);

  /* 30 分 */
  await clickTf('30m');
  const m30 = await geom();
  const g30 = medianGapMin(m30.ts);
  ok(m30.tf === '30m', '按「30 分」後按鈕高亮在 30m', `tf=${m30.tf}`);
  ok(g30 !== null && Math.abs(g30 - 30) < 0.51,
    '30 分：圖上相鄰兩根真的相差 30 分鐘',
    `${g30 === null ? 'n/a' : g30.toFixed(0)} 分 · ${m30.n} 根`);

  /* 切回日線 —— 這裡抓「殘留分鐘級序列」的錯配 */
  await clickTf('day');
  const day1 = await geom();
  const gDay1 = medianGapMin(day1.ts);
  ok(day1.tf === 'day', '切回日線：按鈕高亮在 day', `tf=${day1.tf}`);
  ok(gDay1 !== null && gDay1 >= 1000,
    '切回日線：圖上不再是分鐘級序列',
    `${gDay1 === null ? 'n/a' : gDay1.toFixed(0)} 分 · ${day1.n} 根`);
  ok(!/未調整價/.test(day1.status),
    '切回日線：狀態列不再說「未調整價」（日線是已復權）',
    `「${day1.status}」`);
  ok(day1.rangeKeys.indexOf('3m') >= 0 && day1.rangeKeys.indexOf('i5d') < 0,
    '切回日線：時間區間按鈕換回日線那一組',
    `按鈕=${day1.rangeKeys.join(',')}`);

  /* 30 分 → 切到 1 個月（區間切換要打對 interval）*/
  await clickTf('30m');
  await gp.waitForTimeout(400);
  const beforeRange = await geom();
  await gp.click('#rangeGroup .range-btn[data-range="i1mo"]');
  await gp.waitForTimeout(3200);
  const afterRange = await geom();
  const gAfter = medianGapMin(afterRange.ts);
  ok(afterRange.rangeActive === 'i1mo',
    '30 分下點「1 個月」，按鈕停在 i1mo',
    `active=${afterRange.rangeActive}`);
  ok(gAfter !== null && Math.abs(gAfter - 30) < 0.51,
    '30 分 + 1 個月：仍然是 30 分鐘間隔（沒有被偷換週期）',
    `${gAfter === null ? 'n/a' : gAfter.toFixed(0)} 分 · ${afterRange.n} 根`);
  ok(/未調整價/.test(afterRange.status),
    '30 分 + 1 個月：狀態列仍標明「未調整價」',
    `「${afterRange.status}」`);

  ok(pageErrors.length === 0,
    '整個過程沒有 console / page 錯誤',
    pageErrors.slice(0, 3).join(' | ') || 'clean');

  /* ══════════ D. 手機不受影響 ══════════ */
  console.log('\nD. 手機（390px）— 視覺與行為不變');

  const mp = await browser.newPage();
  const mErrors = [];
  mp.on('pageerror', (e) => mErrors.push(e.message));
  await mp.setViewportSize({ width: 390, height: 844 });
  await mp.goto(BASE + '/?symbol=AAPL', { waitUntil: 'domcontentloaded' });
  await mp.waitForTimeout(4500);
  const mob = await mp.evaluate(() => {
    const doc = document.documentElement;
    const all = [].slice.call(document.querySelectorAll('.tf-btn'));
    const vis = all.filter((b) => b.getBoundingClientRect().width > 0);
    return {
      overflowX: doc.scrollWidth > doc.clientWidth + 1,
      docW: doc.scrollWidth,
      winW: doc.clientWidth,
      visTf: vis.map((b) => b.dataset.tf),
      anyIntradayVisible: vis.some((b) => /^(1m|5m|15m|30m)$/.test(b.dataset.tf)),
    };
  });
  ok(mob.overflowX === false,
    '手機無水平溢出', `doc ${mob.docW} / win ${mob.winW}`);
  ok(mob.anyIntradayVisible === false,
    '手機看不到任何分鐘級按鈕', `可見 ${mob.visTf.join(',')}`);
  ok(mErrors.length === 0, '手機無 page 錯誤', mErrors.slice(0, 2).join(' | ') || 'clean');

  await browser.close();

  console.log('\n' + '─'.repeat(64));
  if (fail === 0) {
    console.log(`結果：${pass} passed / 0 failed`);
  } else {
    console.log(`結果：${pass} passed / ${fail} failed`);
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
    process.exitCode = 1;
  }
})();
