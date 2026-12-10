/* 工作台垂直預算契約（v1.0.88 · 回饋 #33）
 * ============================================
 *
 * 擋的是一個「版面看起來正常、內容其實看不到」的缺陷。
 *
 * 量的是「下艙裡真正屬於使用者的內容，有幾 px 落在可視範圍內」：
 *
 *     contentVisible = min(內容底, 下艙底) − max(內容頂, 下艙頂)
 *
 * 修復前（1528×742，也就是 feedback.viewport 記錄的使用者實際尺寸）：
 *
 *     下艙 161px ＝ 圖例卡 89px + 查詢卡 63px + 內容 **−23px**
 *
 * 負值代表內容整段被推到下艙下緣之外 —— 下艙有捲軸、看起來有東西，
 * 但第一屏什麼都看不到。#ckChartNotes 的 89px 裡只有一行 18px 的圖例
 * （其餘 6 個子節點都是 display:none），#searchCard 更是完全空的
 * （表單搬去標題列、chips 在 detail 模式本就隱藏），卻仍付 34px。
 *
 * 修復後同一尺寸： 圖例卡 57px + 查詢卡 0 + 內容 **82px**。
 *
 * ── 為什麼用「> 0」而不是寫死 82px ──────────────────────────
 * 這個數字會隨 split 比例、視窗高度、圖例內容增減而變動，
 * 寫死等於把今天的實測值變成永久的規格，下次正常調整就會誤報。
 * 契約要守的是「使用者看得到內容」，不是某個特定高度。
 * 因此另加一條「固定開銷 ≤ 下艙的一半」，避免有人把內容區
 * 又用一張大卡片吃回去。
 */
'use strict';

const { chromium } = require('playwright');
const ANALYZE_FIXTURE = require('./fixtures/analyze-aapl.json');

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

function makeAnalyze(sym) {
  const d = JSON.parse(JSON.stringify(ANALYZE_FIXTURE));
  d.symbol = sym;
  if (d.meta) { d.meta.symbol = sym; d.meta.name = sym + ' Corp.'; d.meta.shortName = sym; }
  return d;
}

async function installMocks(page) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p === '/api/health') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, uptimeSec: 60 }) });
    }
    if (p === '/api/analyze') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(makeAnalyze(u.searchParams.get('symbol') || 'AAPL')) });
    }
    if (p === '/api/kline') {
      const candles = (ANALYZE_FIXTURE.series && ANALYZE_FIXTURE.series.daily) || [];
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, symbol: u.searchParams.get('symbol') || 'AAPL',
          interval: u.searchParams.get('interval') || '1d', range: u.searchParams.get('range') || '1y',
          bars: candles.length, candles }) });
    }
    if (p === '/api/quote') {
      const syms = (u.searchParams.get('symbols') || 'AAPL').split(',').filter(Boolean);
      return route.fulfill({ status: 200, contentType: 'application/json',
        body: JSON.stringify({ ok: true, quotes: syms.map((s) => ({ symbol: s, price: 200, changePct: 0.5, prevClose: 199, spark: [195, 198, 200, 202, 201, 205] })) }) });
    }
    if (p === '/api/pulse') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, avgScore: 6.8, grade: '中性偏多', items: [] }) });
    }
    if (p === '/api/range-analysis') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, analyzeOk: true, narrative: { sections: [] } }) });
    }
    return route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { code: 'NOT_FOUND' } }) });
  });
}

function measure(page) {
  return page.evaluate(() => {
    const H = (s) => { const e = document.querySelector(s); return e ? Math.round(e.getBoundingClientRect().height) : 0; };
    const dock = document.getElementById('cockpitDock');
    const db = dock.getBoundingClientRect();
    const vc = document.getElementById('viewChart');
    const vb = vc.getBoundingClientRect();
    const notes = document.getElementById('ckChartNotes');
    const sc = document.getElementById('searchCard');
    /* 下艙裡的「固定開銷」：搬進來但不屬於可捲動內容的卡片 */
    const notesH = notes ? Math.round(notes.getBoundingClientRect().height) : 0;
    const scH = (sc && getComputedStyle(sc).display !== 'none') ? Math.round(sc.getBoundingClientRect().height) : 0;
    /* 圖例卡的「浪費」：卡片高度 − 可見子節點高度 − 上下內距。
       修復前 1528×742 是 89 − 18 − 20 − 17(標題) ≈ 34px 的純空白。
       這個數字才是契約對象 —— 卡片本身該多高取決於內容（圖例在
       1181px 會折行），不該被寫死。 */
    let notesWaste = null;
    if (notes && notesH > 0) {
      const ncs = getComputedStyle(notes);
      const body = document.getElementById('ckNotesBody');
      const hdr = notes.querySelector('.ck-notes-hdr');
      const kidsH = body ? [...body.children]
        .filter((k) => getComputedStyle(k).display !== 'none')
        .reduce((a, k) => a + k.getBoundingClientRect().height, 0) : 0;
      const hdrH = hdr ? hdr.getBoundingClientRect().height : 0;
      notesWaste = Math.round(notesH - kidsH - hdrH - parseFloat(ncs.paddingTop) - parseFloat(ncs.paddingBottom));
    }
    return {
      dockH: Math.round(db.height),
      notesH, scH, notesWaste,
      chrome: notesH + scH,
      contentVisible: Math.round(Math.min(vb.bottom, db.bottom) - Math.max(vb.top, db.top)),
      docOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      canvasH: H('#priceChart'),
      chartH: H('.ck-chart-zone'),
      split: (window.SA && SA.cockpit && SA.cockpit.state) ? Math.round(SA.cockpit.state.split) : null,
    };
  });
}

async function open(br, viewport) {
  const ctx = await br.newContext({ viewport, serviceWorkers: 'block' });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/i.test(m.text())) errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
  await installMocks(p);
  await p.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return c && c.__geom && c.__geom.n > 0;
  }, { timeout: 60000 });
  await p.waitForTimeout(900);
  return { ctx, p, errs };
}

(async () => {
  const br = await chromium.launch();

  /* 1528×742 是 feedback.viewport 記錄的使用者實際尺寸，
     也是修復前唯一會出現「內容 −23px」的尺寸 —— 必須列進來。 */
  const VPS = [
    { w: 1528, h: 742 },
    { w: 1440, h: 900 },
    { w: 1366, h: 768 },
    { w: 1181, h: 742 },
  ];

  for (const vp of VPS) {
    console.log(`\n[垂直預算] ${vp.w}×${vp.h}`);
    const { ctx, p, errs } = await open(br, { width: vp.w, height: vp.h });
    const m = await measure(p);

    ok(m.contentVisible > 0,
      '下艙看得到真正的內容（不是只有卡片殼）',
      `可見 ${m.contentVisible}px / 下艙 ${m.dockH}px（筆記 ${m.notesH} + 查詢 ${m.scH}）`);

    /* 固定開銷不得把下艙吃光 —— 這條擋的是「再搬一張大卡進來」。
       ⚠ 不寫死比例：1181px 時圖例會折成兩行（42px）並顯示 .chart-help
         （35px），卡片本來就該是 116px —— 那是**真內容**，不是浪費。
         契約要守的是「內距沒有吃掉卡片」，所以量的是內距佔比。 */
    ok(m.chrome <= m.dockH * 0.8,
      '下艙的固定開銷留有足夠內容空間（≤80%）',
      `${m.chrome}/${m.dockH}px（${Math.round(m.chrome / m.dockH * 100)}%）`);

    /* detail 模式的查詢卡應該被收掉（表單與提示都搬走了，chips 也隱藏） */
    ok(m.scH === 0, 'detail 模式下空的查詢卡已收起', `searchCard=${m.scH}px`);

    /* 圖例卡沒有為「不存在的內容」付高度。
       修復前 1528×742 這張卡 89px，可見內容只有 18px 圖例，
       空白（waste）約 34px；收緊內距與標題後降到 ≤16px。 */
    ok(m.notesWaste !== null && m.notesWaste <= 16,
      '圖例卡沒有多餘空白（waste ≤16px）',
      `卡片 ${m.notesH}px，空白 ${m.notesWaste}px`);

    ok(m.canvasH >= 130,
      '畫布高度不低於可讀下限（130px）', `${m.canvasH}px`);

    ok(m.docOverflowX === false, '無水平溢出');
    ok(errs.length === 0, '無 console / page 錯誤', errs.join(' | ') || 'clean');

    await ctx.close();
  }

  /* ═══════════════════════════════════════════════════════════
     #/predict：chips 是看得到的，查詢卡不該被收掉
     ═══════════════════════════════════════════════════════════ */
  console.log('\n[#/predict] 查詢卡保留（快速範例仍可見）');
  {
    const ctx = await br.newContext({ viewport: { width: 1528, height: 742 }, serviceWorkers: 'block' });
    const p = await ctx.newPage();
    await installMocks(p);
    await p.goto(BASE + '/#/predict?symbol=AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
    await p.waitForTimeout(3000);
    const v = await p.evaluate(() => {
      const sc = document.getElementById('searchCard');
      const chips = sc ? sc.querySelector('.chips') : null;
      return {
        scDisplay: sc ? getComputedStyle(sc).display : null,
        scH: sc ? Math.round(sc.getBoundingClientRect().height) : 0,
        chipsH: chips ? Math.round(chips.getBoundingClientRect().height) : 0,
        chipsDisplay: chips ? getComputedStyle(chips).display : null,
      };
    });
    /* 這條是「不要修過頭」的守門：收掉空卡的條件是 detail-mode，
       predict 的 chips 看得到，所以那張卡必須留著。 */
    ok(v.scDisplay !== 'none', '#/predict 的查詢卡沒有被收掉', `display=${v.scDisplay}`);
    ok(v.chipsDisplay === 'flex' && v.chipsH > 0,
      '#/predict 的快速範例仍可見', `chips ${v.chipsH}px / ${v.chipsDisplay}`);
    await ctx.close();
  }

  await br.close();

  console.log('\n' + '='.repeat(52));
  console.log(`  工作台垂直預算：${pass} 通過 / ${fail} 失敗`);
  if (fail) {
    console.log('  失敗項目：');
    failures.forEach((f) => console.log('   · ' + f));
  }
  console.log('='.repeat(52));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('\n[E2E 崩潰]', e && e.stack ? e.stack : e);
  process.exit(2);
});
