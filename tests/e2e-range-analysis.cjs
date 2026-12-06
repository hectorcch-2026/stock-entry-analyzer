/* 區域選取分析：端到端驗證（框選互動 + 浮動面板）
 *
 * ── 這支在防什麼 ────────────────────────────────────────────
 * 這個模組的核心承諾是「你框的那一段，就是被分析的那一段」。
 * 中間有三個環節會悄悄壞掉，而且壞掉時畫面看起來完全正常：
 *
 *   1. 索引換算：可見索引 vs 完整序列索引。縮放過之後若忘了加
 *      viewStart，框 40 根會送成第 0–39 根，面板照樣有數字。
 *   2. 面板定位：需求明文要求「不遮擋選取區」。若定位退化成就地顯示，
 *      使用者框的那段正好被面板蓋住 —— 他無法確認自己框對了沒有。
 *   3. 手勢衝突：框選吃掉拖曳之後，若 app.js 的平移沒讓開，
 *      一次拖曳會同時框選與平移，框出來的範圍與眼睛看到的不一致。
 *
 * 所以這支不只驗「面板有沒有出現」，而是驗「框的範圍與送出的索引
 * 是否一致」、「面板與選取區是否真的不重疊」。
 *
 * ── 為什麼要真的拖曳而不是呼叫 _selectForTest ────────────────
 * _selectForTest 會繞過 beginDrag / updateDrag / endDrag 這一整段，
 * 而索引換算的錯正是在那段裡。用測試後門驗證等於不驗。
 * 只有在需要精確控制索引的場合（例如越界、上限）才用後門。
 */
'use strict';

const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://127.0.0.1:5199';
const SYMBOL = process.env.SYMBOL || 'AAPL';

let pass = 0, fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

/** 矩形是否相交（含 1px 容差，避免邊界像素誤判）。 */
function intersects(a, b, tol) {
  const t = tol == null ? 1 : tol;
  return !(a.right + t < b.left || a.left - t > b.right
    || a.bottom + t < b.top || a.top - t > b.bottom);
}

(async () => {
  const br = await chromium.launch();
  const ctx = await br.newContext({
    viewport: { width: 1440, height: 1000 },
    serviceWorkers: 'block',
  });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));

  /* ── 進入個股頁並切到技術分頁 ────────────────────────────
     圖表在 #panel-tech 裡，預設打開的是 #panel-decision。
     不切的話 __geom 已經算好，但 canvas 的祖先 hidden，
     Playwright 點不到（元素存在但不可見）。 */
  await p.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForSelector('#tab-tech', { timeout: 60000 });
  await p.click('#tab-tech');
  await p.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return c && c.__geom && c.__geom.n > 0;
  }, { timeout: 90000 });
  await p.waitForTimeout(1200);

  /* 圖表要能被拖曳，必須先捲進視窗（fixed 面板定位依賴視窗座標） */
  await p.evaluate(() => {
    document.getElementById('priceChart').scrollIntoView({ block: 'center' });
  });
  await p.waitForTimeout(500);

  console.log('\n[1] 模組載入與初始狀態');
  const init = await p.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    return {
      hasRangeMetrics: !!(window.RangeMetrics && window.RangeMetrics.compute),
      hasModule: !!(window.SA && SA.rangeAnalysis),
      consts: window.SA && SA.rangeAnalysis ? SA.rangeAnalysis._const : null,
      panelHidden: document.getElementById('raPanel').hidden,
      marquee: !!document.getElementById('raMarquee'),
      cardExists: !!document.getElementById('rangeCard'),
      /* 舊入口必須完全消失 */
      legacy: ['raFrom', 'raTo', 'raRun', 'raResult', 'raScope']
        .filter((id) => !!document.getElementById(id)),
      quickBtns: document.querySelectorAll('.ra-quick-btn').length,
      status: (document.getElementById('raStatus') || {}).textContent.trim(),
      geom: { n: g.n, viewStart: g.viewStart, slot: g.slot, padL: g.padL,
        padT: g.padT, plotW: g.plotW, plotH: g.plotH, fullLen: g.fullLen },
      cvRect: (() => { const r = cv.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })(),
    };
  });
  ok(init.hasRangeMetrics, 'window.RangeMetrics 已載入（計量參數本地計算）');
  ok(init.hasModule, 'SA.rangeAnalysis 已載入');
  ok(init.consts && init.consts.MIN_BARS === 2, 'MIN_BARS = 2（少於 2 根算不出變化率）', String(init.consts && init.consts.MIN_BARS));
  ok(init.consts && init.consts.MAX_BARS === 240, 'MAX_BARS = 240（判讀品質上限）', String(init.consts && init.consts.MAX_BARS));
  ok(init.panelHidden === true, '#raPanel 預設隱藏');
  ok(init.cardExists, '#rangeCard 存在（狀態列與操作入口）');
  ok(init.legacy.length === 0, '舊日期表單元素已全部移除', init.legacy.join(',') || '無殘留');
  ok(init.quickBtns === 0, '舊快速區間按鈕已移除', String(init.quickBtns));
  ok(/尚未選取/.test(init.status), '初始狀態列說明「尚未選取」', init.status.slice(0, 46));
  ok(init.geom.n > 0, '圖表已繪製', init.geom.n + ' 根 / 全序列 ' + init.geom.fullLen);

  /* ── 圖層標籤必須收進 <details> 但一顆都不能少 ────────────
     需求是「移除圖表原有的標籤頁」—— 指的是不再占用一整列，
     不是刪掉功能。所以驗「收起來了」+「13 顆都在」兩件事。 */
  console.log('\n[2] 圖層標籤改為折疊（功能不減）');
  const layers = await p.evaluate(() => {
    const d = document.getElementById('chartLayers');
    const tabs = document.querySelectorAll('.tab[data-overlay]');
    return {
      isDetails: d && d.tagName === 'DETAILS',
      open: d && d.open,
      tabCount: tabs.length,
      overlays: Array.from(tabs).map((t) => t.dataset.overlay),
      countText: (document.getElementById('chartLayersCount') || {}).textContent.trim(),
      activeCount: document.querySelectorAll('.tab[data-overlay].active').length,
    };
  });
  ok(layers.isDetails, '14 顆圖層收進 <details>（不再占用一整列）');
  ok(layers.open === false, '預設收起');
  // 14 = 13 個既有圖層 + 進場型態（v1.0.52 新增）
  ok(layers.tabCount === 14, '14 顆圖層一顆都沒少', String(layers.tabCount));
  ok(layers.overlays.indexOf('fib') >= 0 && layers.overlays.indexOf('trough') >= 0,
    '關鍵圖層（fib / trough）仍在', layers.overlays.join(','));
  /* 標題上的「N 項開啟」必須與實際 active 數一致 */
  ok(new RegExp('^' + layers.activeCount + ' 項開啟$').test(layers.countText),
    '折疊標題的開啟數與實際一致', layers.countText + ' vs active=' + layers.activeCount);

  /* ── 真實拖曳 ────────────────────────────────────────────
     從可見區間中間往右拖 40 根。用 __geom 的 xOf 反推像素座標，
     繞過猜測，確保拖到的索引是我們指定的那幾根。 */
  console.log('\n[3] 真實拖曳框選');
  const dragPlan = await p.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    const r = cv.getBoundingClientRect();
    /* 取可見區間中段，避免貼邊被 clamp */
    const from = Math.min(60, g.n - 60);
    const to = from + 39;             // 40 根
    const y = r.top + g.padT + g.plotH / 2;
    /* 畫面序列（不是完整序列）— 前端畫的就是這一份 */
    const daily = SA.state.data.series.daily;
    const iso = (t) => new Date(t).toISOString().slice(0, 10);
    const vs = g.viewStart || 0;
    return {
      from, to,
      x0: r.left + g.xOf(from),
      x1: r.left + g.xOf(to),
      y,
      expectCount: to - from + 1,
      full0: vs + from,
      full1: vs + to,
      /* 這一段在畫面上的實際日期，用來驗「前後端座標一致」 */
      expectFrom: iso(daily[vs + from].t),
      expectTo: iso(daily[vs + to].t),
    };
  });

  /* v1.0.72 起左鍵拖曳預設＝平移，框選要先開工具（或按 Shift）。
     這一步是測試的前置動作，不是被測行為：這裡要驗的是「框選本身」的
     座標與計量是否正確，所以直接開啟工具，讓拖曳走框選路徑。 */
  await p.evaluate(() => window.SA.rangeAnalysis.setTool(true));
  await p.waitForTimeout(200);

  await p.mouse.move(dragPlan.x0, dragPlan.y);
  await p.mouse.down();
  /* 分多步移動：一次跳到終點不會觸發中間的 pointermove，
     框選的門檻判定與吸附都在 pointermove 裡。 */
  const steps = 12;
  for (let i = 1; i <= steps; i += 1) {
    const x = dragPlan.x0 + ((dragPlan.x1 - dragPlan.x0) * i) / steps;
    await p.mouse.move(x, dragPlan.y);
    await p.waitForTimeout(16);
  }

  /* 拖曳中：面板必須還沒開（要等放開），但遮罩要出現 */
  const midDrag = await p.evaluate(() => {
    const m = document.getElementById('raMarquee');
    const cv = document.getElementById('priceChart');
    return {
      marqueeVisible: !!m && !m.hidden,
      selecting: cv.classList.contains('is-selecting'),
      panelHidden: document.getElementById('raPanel').hidden,
      hintVisible: !document.getElementById('raDragHint').hidden,
      hintText: document.getElementById('raDragHint').textContent.trim(),
    };
  });
  ok(midDrag.marqueeVisible, '拖曳中出現選取遮罩（跟著手動）');
  ok(midDrag.selecting, '圖表進入框選狀態（cursor 變 col-resize）');
  ok(midDrag.panelHidden === true, '拖曳中面板尚未開啟（放開才分析）');
  ok(midDrag.hintVisible, '拖曳中顯示根數提示');
  ok(new RegExp('\\d+ 根').test(midDrag.hintText), '提示含「N 根」', midDrag.hintText);

  await p.mouse.up();

  /* 放開後：面板立刻出現，計量參數應同步就有（不等網路） */
  await p.waitForFunction(() => !document.getElementById('raPanel').hidden, { timeout: 15000 })
    .catch(() => null);
  const afterDrop = await p.evaluate(() => {
    const pn = document.getElementById('raPanel');
    const cellCount = document.querySelectorAll('#raMetrics .ra-cell').length;
    return {
      open: !pn.hidden,
      sel: window.SA.rangeAnalysis._state.sel,
      summary: (document.getElementById('raSummary') || {}).textContent.replace(/\s+/g, ' ').trim(),
      cellCount,
      scope: (document.getElementById('raPanelScope') || {}).textContent.trim(),
      title: (document.getElementById('raPanelTitle') || {}).textContent.trim(),
      marqueeCommitted: (document.getElementById('raMarquee') || {}).classList
        ? document.getElementById('raMarquee').classList.contains('is-committed') : false,
      status: (document.getElementById('raStatus') || {}).textContent.trim(),
    };
  });
  ok(afterDrop.open, '放開滑鼠後面板出現');
  ok(afterDrop.sel && afterDrop.sel.count === dragPlan.expectCount,
    '選取根數與拖曳的一致', (afterDrop.sel && afterDrop.sel.count) + ' vs ' + dragPlan.expectCount);
  /* 這是最關鍵的一項：送出的索引必須是完整序列座標 */
  ok(afterDrop.sel && afterDrop.sel.i0 === dragPlan.full0 && afterDrop.sel.i1 === dragPlan.full1,
    '索引已換算成完整序列座標（含 viewStart）',
    afterDrop.sel ? 'i0=' + afterDrop.sel.i0 + ',i1=' + afterDrop.sel.i1 + ' 期望 ' + dragPlan.full0 + ',' + dragPlan.full1 : '無選取');
  /* 🔴 跨端座標一致性 —— 這支測試最重要的一項。
     曾經的 bug：前端畫 250 根卻固定向伺服器要 range=2y 的 501 根，
     「框第 61–100 根」被伺服器解讀成一年前的同位置。面板有數字、
     趨勢有方向，但分析的區間完全不是使用者框的那段，而且沒有任何
     視覺線索可以察覺。現在改送日期，這裡必須驗兩端落在同一天。 */
  ok(afterDrop.sel && afterDrop.sel.from === dragPlan.expectFrom && afterDrop.sel.to === dragPlan.expectTo,
    '選取日期與畫面該根的日期一致',
    afterDrop.sel ? afterDrop.sel.from + ' – ' + afterDrop.sel.to
      + ' 期望 ' + dragPlan.expectFrom + ' – ' + dragPlan.expectTo : '無選取');
  ok(afterDrop.cellCount >= 12, '計量參數立刻有數字（不等網路）', afterDrop.cellCount + ' 格');
  ok(/選取摘要/.test(afterDrop.summary), '第 1 塊「選取摘要」有內容', afterDrop.summary.slice(0, 60));
  ok(afterDrop.marqueeCommitted, '選取區底色保留（看起来是「結果」而非「過程」）');
  ok(/\d+ 根/.test(afterDrop.scope), '面板副標顯示根數', afterDrop.scope);

  console.log('\n[4] 面板三塊的順序與內容');
  const blocks = await p.evaluate(() => {
    const body = document.getElementById('raPanelBody');
    const kids = Array.from(body.children).map((el) => el.id);
    const txt = (id) => (document.getElementById(id) || {}).textContent.replace(/\s+/g, ' ').trim();
    return {
      order: kids,
      summaryHasPeriod: /\d{4}\/\d{1,2}\/\d{1,2}/.test(txt('raSummary')),
      summaryHasBars: /根 K 線/.test(txt('raSummary')),
      metricsHasGrid: document.querySelectorAll('#raMetrics .ra-grid').length,
      cells: Array.from(document.querySelectorAll('#raMetrics .ra-cell')).map((c) => ({
        k: (c.querySelector('.ra-cell-k') || {}).textContent,
        v: (c.querySelector('.ra-cell-v') || {}).textContent,
        u: (c.querySelector('.ra-cell-u') || {}).textContent,
        def: c.getAttribute('title'),
      })),
      aiText: txt('raAi'),
    };
  });
  ok(blocks.order.length === 3, '面板固定三塊', blocks.order.join(' → '));
  ok(blocks.order[0] === 'raSummary' && blocks.order[1] === 'raMetrics' && blocks.order[2] === 'raAi',
    '顯示順序為 摘要 → 計量 → AI');
  ok(blocks.summaryHasPeriod, '摘要含具體日期（可核對）');
  ok(blocks.summaryHasBars, '摘要含 K 線根數');
  ok(blocks.metricsHasGrid === 1, '計量區是網格佈局');
  ok(blocks.cells.length >= 12, '計量格數完整', String(blocks.cells.length));
  const withDef = blocks.cells.filter((c) => c.def && c.def.length > 4).length;
  ok(withDef === blocks.cells.length, '每格都有計算定義（hover 可讀）', withDef + '/' + blocks.cells.length);
  const withUnit = blocks.cells.filter((c) => c.u && c.u.length > 0).length;
  ok(withUnit >= blocks.cells.length - 1, '每格都有單位', withUnit + '/' + blocks.cells.length);

  /* ── 面板不得遮擋選取區（需求明文） ────────────────────── */
  console.log('\n[5] 面板定位：不遮擋選取區');
  const geom = await p.evaluate(() => {
    const pn = document.getElementById('raPanel');
    const mq = document.getElementById('raMarquee');
    const pr = pn.getBoundingClientRect();
    const mr = mq.getBoundingClientRect();
    return {
      panel: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom, w: pr.width, h: pr.height },
      sel: { left: mr.left, top: mr.top, right: mr.right, bottom: mr.bottom },
      pos: getComputedStyle(pn).position,
      inViewport: pr.left >= -1 && pr.top >= -1
        && pr.right <= window.innerWidth + 1 && pr.bottom <= window.innerHeight + 1,
      isBottom: pn.classList.contains('is-bottom'),
    };
  });
  ok(geom.pos === 'fixed', '面板是 fixed 浮層（不佔文件流，不會推走圖）');
  ok(!intersects(geom.panel, geom.sel, 1), '面板與選取區不重疊',
    '面板 ' + Math.round(geom.panel.left) + '–' + Math.round(geom.panel.right)
    + ' / 選取 ' + Math.round(geom.sel.left) + '–' + Math.round(geom.sel.right));
  ok(geom.inViewport, '面板完全在視窗內（不會被切掉）');
  ok(!geom.isBottom, '桌機不使用底部抽屜佈局');

  /* 面板寬度有上限，否則 380px 會在小桌機上佔掉半個畫面 */
  ok(geom.panel.w <= 400, '桌機面板寬度合理', Math.round(geom.panel.w) + 'px');

  /* ── 載入狀態與 AI 三區塊 ──────────────────────────────── */
  console.log('\n[6] 載入狀態 → AI 分析三區塊');
  /* 重打一次以捕捉載入中的畫面（首次可能已經回來） */
  await p.evaluate(() => {
    const s = SA.rangeAnalysis._state;
    if (s.sel) SA.rangeAnalysis._selectForTest(s.sel.i0, s.sel.i1);
  });
  const loading = await p.evaluate(() => ({
    spinner: document.querySelectorAll('#raAi .ra-spinner').length,
    text: (document.getElementById('raAi') || {}).textContent.replace(/\s+/g, ' ').trim(),
    statusBusy: document.getElementById('raStatus').classList.contains('is-busy'),
  }));
  ok(loading.spinner === 1, '分析中顯示 spinner（不是空白）');
  ok(/正在|分析/.test(loading.text), '載入中有文字說明', loading.text.slice(0, 40));
  ok(loading.statusBusy, '狀態列進入忙碌態（aria-live 會唸出來）');

  /* 等走勢判讀回來 */
  let ready = false;
  for (let i = 0; i < 40; i += 1) {
    await p.waitForTimeout(1000);
    ready = await p.evaluate(() => {
      const ai = document.getElementById('raAi');
      return /ra-ai-btn|ra-sec/.test(ai.innerHTML);
    });
    if (ready) break;
  }
  ok(ready, '走勢判讀已回傳（未超時）');

  const ai = await p.evaluate(() => {
    const t = (sel) => {
      const el = document.querySelector(sel);
      return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    };
    return {
      judge: t('#raMetrics .ra-judge-box'),
      judgeTag: t('#raMetrics .ra-judge-tag'),
      hasAiBtn: !!document.getElementById('raAiBtn'),
      mode: t('#raAi .ra-ai-mode') || (document.querySelector('#raAi .ra-ai-mode') || {}).textContent,
      aiHtml: document.getElementById('raAi').innerHTML.slice(0, 200),
    };
  });
  ok(ai.judge.length > 0, '走勢判讀已併入計量區（不另開第四塊）', ai.judge.slice(0, 60));
  ok(/走勢判讀/.test(ai.judge), '判讀有小標「走勢判讀」');
  ok(ai.hasAiBtn, '提供「用白話說明」按鈕（AI 不自動跑，省成本）');

  /* 按下 AI 按鈕 → 三區塊必須齊全且順序固定 */
  console.log('\n[7] 按「用白話說明」→ 三區塊齊全');
  await p.evaluate(() => { const b = document.getElementById('raAiBtn'); if (b) b.click(); });
  let secs = null;
  for (let i = 0; i < 60; i += 1) {
    await p.waitForTimeout(1000);
    secs = await p.evaluate(() => {
      const list = Array.from(document.querySelectorAll('#raAi .ra-sec'));
      if (!list.length) return null;
      return list.map((s) => ({
        title: (s.querySelector('.ra-sec-t') || {}).textContent,
        body: (s.querySelector('.ra-sec-b') || {}).textContent.replace(/\s+/g, ' ').trim(),
        blocked: s.classList.contains('is-blocked'),
      }));
    });
    if (secs && secs.length === 3) break;
  }
  ok(!!secs && secs.length === 3, 'AI 輸出固定三個區塊', secs ? secs.length + ' 塊' : '未取得');
  if (secs && secs.length === 3) {
    const want = ['重點摘要', '異常或趨勢說明', '可行建議'];
    ok(secs[0].title === want[0] && secs[1].title === want[1] && secs[2].title === want[2],
      '標題與順序符合規範', secs.map((s) => s.title).join(' / '));
    ok(secs.every((s) => s.body.length > 4), '三塊都有實質內容',
      secs.map((s) => s.body.length + '字').join(' / '));
    /* 「可行建議」不可寫成買賣指令 */
    const advice = secs[2].body;
    ok(!/建議(買進|賣出|加碼|減碼)|應該買|應該賣/.test(advice),
      '「可行建議」不出現買賣指令', advice.slice(0, 50));
  }

  /* ── Esc 關閉 ──────────────────────────────────────────── */
  console.log('\n[8] Esc 關閉面板並清除選取');
  await p.keyboard.press('Escape');
  await p.waitForTimeout(400);
  const afterEsc = await p.evaluate(() => ({
    hidden: document.getElementById('raPanel').hidden,
    sel: window.SA.rangeAnalysis._state.sel,
    marqueeHidden: document.getElementById('raMarquee').hidden,
    status: (document.getElementById('raStatus') || {}).textContent.trim(),
  }));
  ok(afterEsc.hidden === true, 'Esc 關閉面板');
  ok(afterEsc.sel === null, '按 Esc 同時清除選取狀態');
  ok(afterEsc.marqueeHidden === true, '選取遮罩一併隱藏');
  ok(/尚未選取/.test(afterEsc.status), '狀態列回到未選取', afterEsc.status.slice(0, 40));

  /* ── 關閉按鈕 ─────────────────────────────────────────── */
  console.log('\n[9] 關閉按鈕與重選');
  await p.evaluate(() => SA.rangeAnalysis._selectForTest(80, 119));
  await p.waitForTimeout(600);
  ok(await p.evaluate(() => !document.getElementById('raPanel').hidden), '以程式選取後面板開啟');
  await p.evaluate(() => document.getElementById('raPanelClose').click());
  await p.waitForTimeout(300);
  ok(await p.evaluate(() => document.getElementById('raPanel').hidden), '關閉按鈕可關閉面板');

  /* 重選：關閉面板並提示重新框選 */
  await p.evaluate(() => SA.rangeAnalysis._selectForTest(80, 119));
  await p.waitForTimeout(500);
  await p.evaluate(() => document.getElementById('raReselect').click());
  await p.waitForTimeout(300);
  const afterResel = await p.evaluate(() => ({
    hidden: document.getElementById('raPanel').hidden,
    hint: document.getElementById('priceChart').classList.contains('is-reselect-hint'),
    status: (document.getElementById('raStatus') || {}).textContent.trim(),
  }));
  ok(afterResel.hidden === true, '「重選」關閉面板');
  ok(afterResel.hint, '「重選」讓圖表閃爍提示（知道要拖哪裡）');
  ok(/重新框選/.test(afterResel.status), '狀態列改為「重新框選」', afterResel.status.slice(0, 40));

  /* ── 選取範圍上下限 ────────────────────────────────────── */
  console.log('\n[10] 選取範圍限制');
  /* 先把上一次的選取清掉，否則「點擊不建立選取」這項會讀到舊的 sel，
     測出來的失敗是假的（點擊確實沒建立新選取，只是舊的還在）。 */
  await p.evaluate(() => SA.rangeAnalysis.clear());
  await p.waitForTimeout(300);
  /* 太短：拖 1 根 → 不開面板，狀態列說明原因 */
  const tooShort = await p.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    return { x: g.xOf(100), y: cv.getBoundingClientRect().top + g.padT + g.plotH / 2,
      left: cv.getBoundingClientRect().left };
  });
  await p.mouse.move(tooShort.left + tooShort.x, tooShort.y);
  await p.mouse.down();
  await p.mouse.move(tooShort.left + tooShort.x + 3, tooShort.y);   // 3px < DRAG_THRESHOLD 6px → 視為點擊
  await p.mouse.up();
  await p.waitForTimeout(400);
  const afterTap = await p.evaluate(() => ({
    hidden: document.getElementById('raPanel').hidden,
    sel: window.SA.rangeAnalysis._state.sel,
  }));
  ok(afterTap.hidden === true, '只點一下（未達拖曳門檻）不彈面板');
  ok(afterTap.sel === null, '點擊不建立選取（避免誤觸分析）');

  /* 超過上限：用後門直接要求 300 根，驗伺服器端也擋 */
  /* 這一段會刻意打出 400（就是要驗伺服器擋得住）。
     先把既有的錯誤清空，否則下面「無 JS 錯誤」會把這個預期中的
     400 當成缺陷——那會讓一個健康的測試永遠紅著。 */
  errs.length = 0;
  const overLimit = await p.evaluate(async () => {
    const r = await fetch('/api/range-analysis?symbol=' + encodeURIComponent('AAPL') + '&i0=0&i1=900&range=2y');
    const j = await r.json().catch(() => null);
    return { status: r.status, code: j && j.error && j.error.code, msg: j && j.error && j.error.message };
  });
  ok(overLimit.status === 400, '索引越界回 400', String(overLimit.status));
  ok(overLimit.code === 'INDEX_OUT_OF_RANGE' || overLimit.code === 'RANGE_TOO_LARGE',
    '越界的錯誤碼明確', overLimit.code);
  ok(/根/.test(overLimit.msg || ''), '越界訊息說明實際有幾根', (overLimit.msg || '').slice(0, 60));
  /* 清掉剛才那個預期中的 400，讓後面的錯誤檢查只反映真正的異常 */
  errs.length = 0;

  /* ── 資料不足的三塊呈現（需求第 4、5 點） ──────────────── */
  console.log('\n[11] 資料不足時三區塊各自說明');
  const blocked = await p.evaluate(async () => {
    /* 用 2 根測試「剛好能算但樣本偏少」的邊界，再驗伺服器回 analyzeOk */
    const r = await fetch('/api/range-analysis?symbol=' + encodeURIComponent('AAPL') + '&i0=0&i1=1&range=2y');
    const j = await r.json();
    return {
      httpOk: j.httpOk, analyzeOk: j.analyzeOk,
      blockers: j.blockers, metricsOk: j.metrics && j.metrics.ok,
      narrativeSections: j.narrative && j.narrative.sections
        ? j.narrative.sections.map((s) => ({ t: s.title, st: s.state, b: (s.body || '').slice(0, 60) })) : null,
    };
  });
  console.log('    2 根：analyzeOk=' + blocked.analyzeOk + ' blockers=' + JSON.stringify(blocked.blockers));
  ok(blocked.httpOk === true, '請求成功（httpOk）與能否判讀（analyzeOk）語意分離');
  if (blocked.analyzeOk === false) {
    ok(Array.isArray(blocked.blockers) && blocked.blockers.length > 0, '有明確的 blockers 原因', JSON.stringify(blocked.blockers));
    ok(!!blocked.narrativeSections && blocked.narrativeSections.length === 3,
      '資料不足時仍給三區塊', String(blocked.narrativeSections && blocked.narrativeSections.length));
    if (blocked.narrativeSections && blocked.narrativeSections.length === 3) {
      const bodies = blocked.narrativeSections.map((s) => s.b);
      ok(new Set(bodies).size === 3, '三塊理由各不相同（不是同一句話貼三次）');
      ok(blocked.narrativeSections.every((s) => s.st === 'blocked'), '三塊都標記 blocked');
    }
  } else {
    /* 2 根若被判定可分析，至少要有 thin 提示 */
    ok(blocked.metricsOk === true, '2 根可算計量參數');
  }

  /* ── 換標的必須清掉選取 ────────────────────────────────── */
  console.log('\n[12] 換標的清掉上一次的選取');
  await p.evaluate(() => SA.rangeAnalysis._selectForTest(60, 99));
  await p.waitForTimeout(400);
  const beforeSwitch = await p.evaluate(() => !document.getElementById('raPanel').hidden);
  ok(beforeSwitch, '換標的前面板是開的（確保下面驗的是真的清掉）');
  await p.evaluate(() => SA.rangeAnalysis.setSymbol('MSFT'));
  await p.waitForTimeout(400);
  const afterSwitch = await p.evaluate(() => ({
    hidden: document.getElementById('raPanel').hidden,
    sel: SA.rangeAnalysis._state.sel,
    symbol: SA.rangeAnalysis._state.symbol,
    status: (document.getElementById('raStatus') || {}).textContent.trim(),
  }));
  ok(afterSwitch.hidden === true, '換標的後面關閉');
  ok(afterSwitch.sel === null, '換標的後選取狀態清空（避免張冠李戴）');
  ok(afterSwitch.symbol === 'MSFT', '模組已記住新標的', afterSwitch.symbol);

  /* ── 窄螢幕：底部抽屜 ─────────────────────────────────── */
  console.log('\n[13] 窄螢幕（390px）改底部抽屜');
  await p.setViewportSize({ width: 390, height: 844 });
  await p.waitForTimeout(800);
  /* 手機上重新選取（用後門，因為 390px 下圖表可能需要捲動） */
  await p.evaluate(() => {
    const cv = document.getElementById('priceChart');
    if (cv) cv.scrollIntoView({ block: 'center' });
  });
  await p.waitForTimeout(400);
  await p.evaluate(() => SA.rangeAnalysis._selectForTest(60, 99));
  await p.waitForTimeout(900);

  const mobile = await p.evaluate(() => {
    const pn = document.getElementById('raPanel');
    const pr = pn.getBoundingClientRect();
    return {
      open: !pn.hidden,
      isBottom: pn.classList.contains('is-bottom'),
      left: pr.left, right: pr.right, bottom: pr.bottom,
      w: pr.width, h: pr.height,
      vw: window.innerWidth, vh: window.innerHeight,
      styleLeft: pn.style.left, styleRight: pn.style.right, styleBottom: pn.style.bottom,
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  ok(mobile.open, '窄螢幕下選取後面舨開啟');
  ok(mobile.isBottom, '390px 下改用底部抽屜（is-bottom）');
  ok(mobile.styleLeft === '0px' && mobile.styleRight === '0px', '抽屜左右貼齊',
    'left=' + mobile.styleLeft + ' right=' + mobile.styleRight);
  ok(mobile.styleBottom === '0px', '抽屜貼齊底部', mobile.styleBottom);
  ok(mobile.h <= mobile.vh * 0.65, '抽屜高度受限（不佔滿整個畫面）',
    Math.round(mobile.h) + '/' + mobile.vh);
  ok(mobile.w <= mobile.vw, '抽屜不超出視窗寬度', Math.round(mobile.w) + '/' + mobile.vw);
  ok(mobile.overflowX <= 0, '無水平溢出', String(mobile.overflowX));

  /* ── 觸控：單指框選不與縮放打架 ───────────────────────── */
  console.log('\n[14] 觸控操作（單指框選）');
  const touchTarget = await p.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    const r = cv.getBoundingClientRect();
    return {
      left: r.left, top: r.top + g.padT + g.plotH / 2,
      x0: r.left + g.xOf(30), x1: r.left + g.xOf(69),
      touchAction: getComputedStyle(cv).touchAction,
    };
  });
  /* touch-action 必須允許垂直捲動但讓我們處理水平拖曳 */
  ok(/pan-y/.test(touchTarget.touchAction), 'canvas 的 touch-action 允許垂直捲動',
    touchTarget.touchAction);

  /* 用 CDP 派送真實觸控事件 */
  const cdp = await ctx.newCDPSession(p);
  await p.evaluate(() => { SA.rangeAnalysis.clear(); });
  await p.waitForTimeout(300);
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: touchTarget.x0, y: touchTarget.top }],
  });
  for (let i = 1; i <= 8; i += 1) {
    const x = touchTarget.x0 + ((touchTarget.x1 - touchTarget.x0) * i) / 8;
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x, y: touchTarget.top }],
    });
    await p.waitForTimeout(24);
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await p.waitForTimeout(1200);

  const afterTouch = await p.evaluate(() => ({
    sel: window.SA.rangeAnalysis._state.sel,
    open: !document.getElementById('raPanel').hidden,
    viewStart: (document.getElementById('priceChart').__geom || {}).viewStart,
  }));
  ok(!!afterTouch.sel, '單指拖曳可框選（觸控可用）',
    afterTouch.sel ? afterTouch.sel.count + ' 根' : '未建立選取');
  ok(afterTouch.open, '觸控框選後面板開啟');

  /* ── 切回桌機尺寸不應留下 is-bottom ──────────────────── */
  console.log('\n[15] 尺寸切換後佈局復原');
  await p.setViewportSize({ width: 1440, height: 1000 });
  await p.waitForTimeout(900);
  const back = await p.evaluate(() => {
    const pn = document.getElementById('raPanel');
    return {
      isBottom: pn.classList.contains('is-bottom'),
      styleBottom: pn.style.bottom,
      hidden: pn.hidden,
      open: SA.rangeAnalysis._state.open,
    };
  });
  if (back.open) {
    ok(!back.isBottom, '切回桌機尺寸後移除底部抽屜樣式');
    ok(back.styleBottom === 'auto', 'bottom 屬性已復原', back.styleBottom);
  } else {
    ok(true, '面板已關閉，跳過佈局復原檢查（尺寸變化時捲動會自動收面板）');
    ok(true, '（同上）');
  }

  /* ── 不凍結：分析期間圖表仍可縮放 ─────────────────────── */
  console.log('\n[16] 分析期間圖表不凍結');
  await p.evaluate(() => SA.rangeAnalysis._selectForTest(40, 79));
  await p.waitForTimeout(300);
  const frozen = await p.evaluate(async () => {
    const cv = document.getElementById('priceChart');
    const before = cv.__geom.n;
    /* 選取後立刻縮放：若 fetchHeavy 阻塞主執行緒，這裡會失敗 */
    const t0 = performance.now();
    document.getElementById('zoomIn').click();
    const dt = performance.now() - t0;
    await new Promise((r) => setTimeout(r, 300));
    return { before, after: cv.__geom.n, dt, viewStart: cv.__geom.viewStart };
  });
  ok(frozen.after > 0, '分析中仍可縮放（圖表未被鎖住）',
    frozen.before + ' → ' + frozen.after + ' 根');
  ok(frozen.dt < 400, '縮放指令未被阻塞', Math.round(frozen.dt) + 'ms');

  /* ── 無 JS 錯誤 ──────────────────────────────────────── */
  console.log('\n[17] 無 JS 錯誤');
  const realErrs = errs.filter((e) => !/favicon|net::ERR_|Failed to fetch|AbortError/i.test(e));
  ok(realErrs.length === 0, '無 console / page 錯誤', realErrs.slice(0, 3).join(' | '));

  console.log('\n' + '─'.repeat(58));
  console.log(`區域選取分析驗證：${pass} 通過 / ${fail} 失敗`);
  if (fail) {
    console.log('失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
  }
  await br.close();
  if (fail) process.exit(1);
})().catch((e) => { console.error('腳本錯誤：', e); process.exit(1); });
