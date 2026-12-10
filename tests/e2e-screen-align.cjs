/* 篩選結果表：欄頭與資料列的對齊契約（v1.0.91 · 回饋 #9）
 * ================================================================
 *
 * 擋的是「標題沒有對齊內容」——使用者原文，回饋 #9，
 * comp=screenResult，page=/screen?tab=vcp，1528×742。
 *
 * ── 為什麼這條特別難發現 ────────────────────────────────────
 *   偏 3px。不是壞掉、不是錯位到另一欄、console 一句話都不說、
 *   截圖看起來「好像就是這樣」。任何「元素存在 / 有寬高 / 有畫出
 *   像素」的斷言都是綠的。
 *
 *   而且它會動：點欄頭改排序時，偏移**跟著搬到另一欄**。
 *   被排序的那一欄是準的，其餘 8 個數值欄往左偏 3px。
 *   所以使用者看到的不是一個靜止的歪，而是「每次排序都有一欄
 *   在原地跳一下」——這比固定的歪更難忽略，卻更容易被歸因成
 *   「我是不是看錯了」。
 *
 * ── 根因（實測，不是推論）────────────────────────────────────
 *   .screen-table th 內含 <span class="sort-ind">，原本寫
 *   `margin-left: 3px`。而未被排序的欄位裡，那個 span 是**空的**
 *   （textContent 為空字串）。空的 inline 元素配上 margin-left
 *   仍然佔 3px 橫向空間：
 *
 *     被排序欄    spans 10.8px 有 ▼   → 欄頭右緣 = 資料右緣  Δ 0
 *     未排序欄    span 0px + margin 3 → 欄頭右緣比資料多 3px
 *
 *   實測（修正前）：
 *     綜合評分 ▼ sorted=Y siW=10.8 ΔR=0
 *     現價       sorted=n siW=  0  ΔR=3
 *     漲跌       sorted=n siW=  0  ΔR=3      … 其餘同
 *   把排序改成「現價」後：綜合評分變 ΔR=3、現價變 ΔR=0。
 *   偏移確實搬家了。
 *
 * ── 修法 ────────────────────────────────────────────────────
 *   `.sort-ind { display:inline-block; width:1em; text-align:center }`
 *   箭頭有無都佔同樣寬度 → 欄頭右緣恆等於資料右緣，切換排序不位移。
 *
 * ── 兩條同時成立才算通過 ────────────────────────────────────
 *   ① 每個數值欄：欄頭文字右緣 === 資料右緣（±1px 容差）
 *   ② 切換排序後，所有欄位的偏移量不變（不能因為排序而跳動）
 *
 *   為什麼量「文字墨水」而不是元素邊界：
 *     th 與 td 的 padding 相同，元素邊界天生就齊 —— 量邊界永遠是綠的。
 *     真正歪掉的是文字本身，只有 Range.getClientRects() 抓得到。
 *
 * 用法：
 *   BASE=http://127.0.0.1:5177 node tests/e2e-screen-align.cjs
 */
'use strict';

const { chromium } = require('playwright');
const SCREEN_FX = require('./fixtures/screen-us.json');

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
 * 量一輪「每個數值欄的欄頭墨水右緣 vs 資料墨水右緣」。
 *
 * 第一列（tbody tr:first-child）代表資料側。用墨水而不是盒子，
 * 因為盒子的話 th 與 td 的 padding 相同，永遠會齊。
 */
const PROBE = () => {
  const inkR = (el) => {
    try {
      const r = document.createRange();
      r.selectNodeContents(el);
      const rs = Array.prototype.slice.call(r.getClientRects()).filter((x) => x.width > 0);
      if (!rs.length) return null;
      return +Math.max.apply(null, rs.map((x) => x.right)).toFixed(1);
    } catch (e) { return null; }
  };
  const inkL = (el) => {
    try {
      const r = document.createRange();
      r.selectNodeContents(el);
      const rs = Array.prototype.slice.call(r.getClientRects()).filter((x) => x.width > 0);
      if (!rs.length) return null;
      return +Math.min.apply(null, rs.map((x) => x.left)).toFixed(1);
    } catch (e) { return null; }
  };

  const tbl = document.querySelector('.screen-table');
  if (!tbl) return { missing: true };
  const ths = Array.prototype.slice.call(tbl.querySelectorAll('thead th'));
  const tds = Array.prototype.slice.call(tbl.querySelectorAll('tbody tr:first-child td'));

  const num = [];
  const txt = [];
  ths.forEach((th, i) => {
    const td = tds[i];
    if (!td) return;
    const label = String(th.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 12);
    const si = th.querySelector('.sort-ind');
    const rec = {
      /* ⚠ key 必須用 data-sort，不能用 innerText。
         被排序的欄 innerText 會多一個「▼」，切換排序後標籤就變了，
         用它當 key 會讓 before/after 對不上而靜默跳過 ——
         而「跳過」正好會讓「切換排序不位移」那條永遠是綠的。
         這是本專案最典型的假通過：斷言在，但看不到那隻 bug。 */
      key: th.getAttribute('data-sort') || ('colidx:' + i),
      col: label,
      sorted: th.classList.contains('sorted'),
      siW: si ? +si.getBoundingClientRect().width.toFixed(1) : null,
      thR: inkR(th), tdR: inkR(td),
      thL: inkL(th), tdL: inkL(td),
    };
    rec.dR = (rec.thR != null && rec.tdR != null) ? +(rec.tdR - rec.thR).toFixed(1) : null;
    rec.dL = (rec.thL != null && rec.tdL != null) ? +(rec.tdL - rec.thL).toFixed(1) : null;
    if (th.classList.contains('num')) num.push(rec);
    else if (label) txt.push(rec);
  });

  return {
    num, txt,
    rowCount: tbl.querySelectorAll('tbody tr').length,
    docW: document.documentElement.scrollWidth,
    winW: window.innerWidth,
  };
};

async function open(br, viewport) {
  const ctx = await br.newContext({ viewport, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  p.on('console', (m) => {
    if (m.type() === 'error' && !/Failed to load resource/i.test(m.text())) errs.push(m.text());
  });

  await p.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const body = (o) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
    if (u.pathname === '/api/screen') return body(SCREEN_FX);
    if (u.pathname === '/api/health') return body({ ok: true, uptimeSec: 60 });
    return body({ ok: true });
  });

  await p.goto(BASE + '/#/screen', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForSelector('#screenForm', { state: 'attached', timeout: 60000 });

  /* #screenBtn 在「篩選條件」標籤內。預設標籤是「篩選結果」，
     不切過去直接點會 timeout（element is not visible）。
     走使用者真實路徑：切標籤 → 按開始篩選 → 切回結果。 */
  await p.evaluate(() => { const t = document.getElementById('tab-sc-cond'); if (t) t.click(); });
  await p.waitForTimeout(700);
  await p.evaluate(() => { const b = document.getElementById('screenBtn'); if (b) b.click(); });
  await p.waitForTimeout(4000);
  await p.evaluate(() => { const t = document.getElementById('tab-sc-results'); if (t) t.click(); });
  await p.waitForTimeout(1500);

  return { ctx, p, errs };
}

/* 容差 1px：瀏覽器的 subpixel 佈局會有 0.5px 級別的取整。
   3px 的 bug 在這個容差下仍然必被抓到。 */
const TOL = 1;

(async () => {
  const br = await chromium.launch();

  for (const vp of [{ w: 1528, h: 742 }, { w: 1440, h: 900 }, { w: 1366, h: 768 }, { w: 1181, h: 742 }]) {
    console.log(`\n[欄頭對齊] ${vp.w}×${vp.h}`);
    const { ctx, p, errs } = await open(br, { width: vp.w, height: vp.h });

    const m = await p.evaluate(PROBE);
    ok(!m.missing && m.rowCount > 0, '表格有資料列（前提正確）', m.rowCount + ' 列');
    ok(Array.isArray(m.num) && m.num.length >= 6, '數值欄有被量到（不是空掃描）', `${(m.num || []).length} 個數值欄`);

    /* ① 每個數值欄：欄頭右緣 === 資料右緣 */
    const badR = m.num.filter((c) => c.dR == null || Math.abs(c.dR) > TOL);
    ok(badR.length === 0,
      '每個數值欄的欄頭右緣對齊資料右緣（回饋 #9）',
      badR.length
        ? badR.map((c) => `${c.col} Δ${c.dR}px`).join('、')
        : `${m.num.length} 欄全部對齊`);

    /* 左對齊的文字欄同樣要對齊左緣 —— 右緣對齊只修了一半 */
    const badL = m.txt.filter((c) => c.dL == null || Math.abs(c.dL) > TOL);
    ok(badL.length === 0,
      '每個文字欄的欄頭左緣對齊資料左緣',
      badL.length
        ? badL.map((c) => `${c.col} Δ${c.dL}px`).join('、')
        : `${m.txt.length} 欄全部對齊`);

    /* ② 切換排序後，偏移量不得改變（不能因為排序而跳動）
       這是 #9 最惡毒的部分：3px 會跟著排序搬家。 */
    const before = m.num.map((c) => ({ key: c.key, col: c.col, dR: c.dR }));
    await p.evaluate(() => {
      const th = document.querySelector('.screen-table th[data-sort="price"]');
      if (th) th.click();
    });
    await p.waitForTimeout(1200);
    const m2 = await p.evaluate(PROBE);

    ok(m2.num.some((c) => c.sorted), '排序確實切換了（前提正確）',
      (m2.num.find((c) => c.sorted) || {}).col || 'none');

    const drift = [];
    let compared = 0;
    m2.num.forEach((c) => {
      const b = before.find((x) => x.key === c.key);
      if (!b || b.dR == null || c.dR == null) return;
      compared += 1;
      const d = +(c.dR - b.dR).toFixed(1);
      if (Math.abs(d) > TOL) drift.push(`${c.col} ${b.dR}→${c.dR}px`);
    });
    /* 「比對了 0 欄」也算失敗 —— 否則 key 對不上時這條會靜默變綠。
       這正是第一版寫錯的地方：用 innerText 當 key，被排序欄的
       innerText 多了「▼」，before/after 對不上，全被跳過，
       於是負向驗證時這一條沒有轉紅。 */
    ok(compared === m2.num.length && compared > 0,
      '切換排序後每一欄都有被比對到（防止靜默跳過）',
      `${compared} / ${m2.num.length} 欄`);
    ok(drift.length === 0,
      '切換排序時欄頭不位移（箭頭有無佔同樣寬度）',
      drift.length ? drift.join('、') : `${compared} 欄偏移量不變`);

    ok(m2.docW <= m2.winW + 1, '頁面無水平溢出', `docW=${m2.docW} winW=${m2.winW}`);
    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');

    await ctx.close();
  }

  /* ── 手機：圖例／表格的對齊契約在窄螢幕同樣要成立 ──────────────
     手機表格本來就會橫向滾動（.table-wrap overflow-x:auto），
     我們不強求它塞進 390px，但**欄頭仍必須對齊自己的資料欄**。 */
  console.log('\n[欄頭對齊 · 手機] 390×844');
  {
    const { ctx, p, errs } = await open(br, { width: 390, height: 844 });
    const m = await p.evaluate(PROBE);
    if (m.missing || !m.num || !m.num.length) {
      ok(false, '手機上表格可量到', m.missing ? '找不到 .screen-table' : '沒有數值欄');
    } else {
      const bad = m.num.filter((c) => c.dR == null || Math.abs(c.dR) > TOL);
      ok(bad.length === 0, '手機上數值欄欄頭仍對齊資料',
        bad.length ? bad.map((c) => `${c.col} Δ${c.dR}px`).join('、') : `${m.num.length} 欄對齊`);
    }
    ok(errs.length === 0, '無 console / page 錯誤', errs.length ? errs.slice(0, 2).join(' | ') : 'clean');
    await ctx.close();
  }

  await br.close();

  console.log('\n' + '='.repeat(52));
  console.log(`  欄頭對齊契約：${pass} 通過 / ${fail} 失敗`);
  if (fail) { console.log('  失敗項：'); failures.forEach((f) => console.log('    · ' + f)); }
  console.log('='.repeat(52));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('[E2E 崩潰]', e && e.stack ? e.stack : e);
  process.exit(1);
});
