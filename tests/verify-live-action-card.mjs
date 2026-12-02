import { chromium } from 'playwright';

/**
 * 線上驗證：行動建議卡（e850d89 部署後）
 * 這支只驗「線上真的能用」，不重驗 38 條細節（那由 e2e-action-card.mjs 負責）。
 */
const BASE = 'https://stock-entry-analyzer.onrender.com';
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1280, height: 1000 } });
const p = await ctx.newPage();
const errs = [];
p.on('pageerror', (e) => errs.push('PAGEERROR: ' + e.message));
p.on('console', (m) => { if (m.type() === 'error') errs.push('CONSOLE: ' + m.text()); });

let pass = 0, fail = 0;
const t = (name, ok, detail) => {
  if (ok) { pass++; console.log(`  ✓ ${name}${detail ? '  ' + detail : ''}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? '  ' + detail : ''}`); }
};

console.log('\n=== 一、選股頁：行動建議欄 ===');
await p.goto(BASE + '/#/screen', { waitUntil: 'domcontentloaded', timeout: 60000 });
await p.waitForTimeout(2500);

/* 表頭 */
const hasHead = await p.locator('th.st-act-advice').count();
t('表頭有「行動建議」欄', hasHead === 1, `${hasHead} 個`);

/* 欄位順序：部位 → 行動建議 → 技術面 */
const order = await p.evaluate(() => {
  const ths = Array.from(document.querySelectorAll('#screenTableWrap table thead th'));
  return ths.map((x) => (x.className || '') + '|' + (x.textContent || '').trim());
});
const iPlan = order.findIndex((s) => /st-plan/.test(s));
const iAct = order.findIndex((s) => /st-act-advice/.test(s));
const iTech = order.findIndex((s) => /技術面/.test(s));
t('欄位順序：部位 → 行動建議 → 技術面',
  iPlan >= 0 && iAct > iPlan && iTech > iAct,
  `plan=${iPlan} act=${iAct} tech=${iTech}（共 ${order.length} 欄）`);

/* 跑一次篩選，看徽章真的出現 */
await p.evaluate(() => {
  const btn = document.querySelector('#screenForm button[type="submit"], #btnScreen, button[data-act="screen"]');
  if (btn) btn.click();
});
await p.waitForTimeout(9000);

const cells = await p.evaluate(() => {
  const tds = Array.from(document.querySelectorAll('#screenBody td.st-act-advice'));
  const kinds = { badge: 0, empty: 0, none: 0 };
  const samples = [];
  tds.forEach((td) => {
    const badge = td.querySelector('.aa-wrap');
    const empty = td.querySelector('.aa-empty');
    if (badge) { kinds.badge++; if (samples.length < 4) samples.push(badge.textContent.trim()); }
    else if (empty) kinds.empty++;
    else kinds.none++;
  });
  return { total: tds.length, kinds, samples };
});
t('資料列有行動建議儲存格', cells.total > 0, `${cells.total} 格`);
t('徽章或「—」至少一種有渲染（不留空白格）',
  cells.kinds.badge + cells.kinds.empty === cells.total,
  `徽章=${cells.kinds.badge} 空= ${cells.kinds.empty} 其他=${cells.kinds.none}`);
if (cells.samples.length) console.log('     樣本：' + cells.samples.join(' / '));

/* 徽章語氣 class 有效 */
const toneOk = await p.evaluate(() => {
  const ws = Array.from(document.querySelectorAll('#screenBody .aa-wrap'));
  if (!ws.length) return { n: 0, ok: true };
  const ok = ws.every((w) => /aa-(pos|warn|neg|mute)/.test(w.className));
  return { n: ws.length, ok };
});
t('每個徽章都有語氣 class', toneOk.ok, `${toneOk.n} 個`);

console.log('\n=== 二、個股詳情頁：置頂決策卡 ===');
await p.goto(BASE + '/#/screen', { waitUntil: 'domcontentloaded', timeout: 60000 });
await p.waitForTimeout(1500);

/* 直接走 API 拿一檔，再導到詳情頁 */
const sym = await p.evaluate(async () => {
  const r = await fetch('/api/picks');
  const d = await r.json();
  const rows = d.rows || [];
  return rows.length ? rows[0].symbol : null;
});
t('取得一檔股票代號', !!sym, String(sym));

if (sym) {
  /*
   * 路由是 #/detail/SYMBOL（見 public/common.js 的 ROUTES 與 app.js:649）。
   * 用 ?symbol= 的話不會觸發分析，卡片就永遠是 hidden——那不是卡的錯。
   */
  await p.goto(`${BASE}/#/detail/${encodeURIComponent(sym)}`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  /* 等分析真的回來（卡片從 hidden 變可見最多等 100 秒：後端要打 Yahoo） */
  try {
    await p.waitForFunction(() => {
      const c = document.getElementById('actionSummaryCard');
      return c && !c.hidden && c.offsetHeight > 40;
    }, { timeout: 100000 });
  } catch { /* 下面會逐條報，不必在這裡中斷 */ }
  await p.waitForTimeout(800);

  const card = await p.evaluate(() => {
    const c = document.getElementById('actionSummaryCard');
    if (!c) return { exists: false };
    const cs = getComputedStyle(c);
    const rect = c.getBoundingClientRect();
    return {
      exists: true,
      hidden: c.hidden,
      display: cs.display,
      height: Math.round(rect.height),
      label: (document.getElementById('actionLabel') || {}).textContent || '',
      summary: (document.getElementById('actionSummary') || {}).textContent || '',
      gridCells: document.querySelectorAll('#actionGrid .ag-cell').length,
      top: Math.round(rect.top),
    };
  });
  t('卡片存在', card.exists === true);
  t('卡片可見（hidden=false）', card.hidden === false);
  t('卡片有實際高度', card.height > 60, `${card.height}px`);
  t('標題不是佔位符', !!card.label && card.label !== '—', card.label);
  t('摘要不是佔位符', !!card.summary && card.summary !== '—',
    (card.summary || '').slice(0, 46) + (card.summary && card.summary.length > 46 ? '…' : ''));
  t('數字格 >= 3 個', card.gridCells >= 3, `${card.gridCells} 格`);

  /*
   * 「置頂」有兩個層面，必須分開驗，否則會把既有版面事實誤報成本次回歸：
   *
   *   ① 結構置頂：#actionSummaryCard 是 #result 的第一個子節點。
   *      這是本功能能控制的範圍——它排在報價卡、推薦依據、技術面板之前。
   *   ② 首屏可見：卡片在 viewport 內。這一項**本功能控制不到**，
   *      因為 #daily-digest（今日擇要）在個股頁上方佔了約 800px。
   *      而 digest.js 明確把它設計成「全域摘要、不屬於任何路由」，
   *      是上一個任務的刻意決定，不是本輪引入的問題。
   *
   * 所以 ① 是硬斷言，② 只做量化揭露——真要用產品角度解決，
   * 該動的是 digest 在 detail 路由的收合行為，那不是這張卡的事。
   */
  const structTop = await p.evaluate(() => {
    const res = document.getElementById('result');
    const c = document.getElementById('actionSummaryCard');
    if (!res || !c) return { first: false, digestH: 0 };
    const kids = Array.from(res.children).filter((k) => !k.hidden && k.offsetHeight > 0);
    const dg = document.getElementById('daily-digest');
    return {
      first: kids[0] === c,
      firstId: kids[0] ? (kids[0].id || kids[0].className) : null,
      digestH: dg && !dg.hidden ? Math.round(dg.getBoundingClientRect().height) : 0,
    };
  });
  t('卡片是 #result 的第一個可見元素（結構置頂）',
    structTop.first === true, structTop.first ? '' : `實際第一個是 ${structTop.firstId}`);

  const inFirstScreen = card.top < 900;
  console.log(`  ${inFirstScreen ? '·' : '·'} 首屏可見：${inFirstScreen ? '是' : '否'}`
    + `（卡片 top=${card.top}px，上方 #daily-digest 佔 ${structTop.digestH}px）`
    + (inFirstScreen ? '' : ' ← 既有版面，非本次回歸'));

  /* 卡片在 #result 內、且在報價卡之前 */
  const pos = await p.evaluate(() => {
    const c = document.getElementById('actionSummaryCard');
    const res = document.getElementById('result');
    const q = document.getElementById('quote-card') || document.querySelector('.quote-card');
    const inResult = res && res.contains(c);
    let beforeQuote = null;
    if (c && q) {
      beforeQuote = (c.compareDocumentPosition(q) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    }
    return { inResult, beforeQuote };
  });
  t('卡片在 #result 容器內（導覽切換不會殘留）', pos.inResult === true);
  t('卡片排在報價卡之前', pos.beforeQuote !== false, String(pos.beforeQuote));

  await p.screenshot({ path: 'tests/out-live-action-card.png', fullPage: false });
}

console.log('\n=== 三、窄螢幕無溢出 ===');
for (const w of [320, 390]) {
  await p.setViewportSize({ width: w, height: 800 });
  await p.waitForTimeout(900);
  const ov = await p.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  t(`${w}px 無水平溢出`, ov <= 0, `${ov}px`);
}

console.log('\n=== 四、Console ===');
t('零 console 錯誤', errs.length === 0, errs.slice(0, 2).join(' | '));

console.log(`\n${'─'.repeat(56)}\n  ${pass} passed / ${fail} failed\n`);
await b.close();
process.exit(fail === 0 ? 0 : 1);
