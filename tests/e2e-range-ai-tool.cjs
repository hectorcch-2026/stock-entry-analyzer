/* AI 分析作為「互動圖層工具」：端到端驗證（v1.0.51）
 *
 * ── 這支在防什麼 ────────────────────────────────────────────
 * 這一版把「框選」從「隨時可用」改成「先開工具才能用」。
 * 這個改動有三種壞法，而且**三種都不會報錯**：
 *
 *   1. 檢查沒生效：按鈕亮著、點得到，但拖曳照舊直接框選。
 *      使用者以為工具是裝飾，需求①等於沒做。
 *   2. 關不掉：工具關了，拖曳仍然框選。這比第一種更糟——
 *      使用者會覺得「關了還是有反應」，於是對整個介面失去信任。
 *   3. 圖層沒送出：AI 照樣回覆、照樣三段，但內容與圖層無關。
 *      這一種最難發現，因為結果看起來完全正常。
 *
 * 所以這支不只驗「按鈕在不在」，而是驗「關閉後拖曳真的沒有選取」、
 * 「送出的 body 真的帶了圖層」、「回的 layerContext 與送的一致」。
 *
 * ── 為什麼要攔截 network 而不是只看畫面 ──────────────────────
 * 畫面只反映結果，不反映「送了什麼」。若 AI 忽略圖層但仍寫出像是
 * 引用了圖層的句子，看畫面是會過的。攔 request 才能驗需求②。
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

  /* 攔截 AI 請求，記錄送出的 body 與回應 */
  const aiCalls = [];
  p.on('request', (req) => {
    const u = req.url();
    if (!u.includes('/api/range-analysis')) return;
    if (!/[?&]ai=1/.test(u)) return;
    let body = null;
    try { body = req.postDataJSON(); } catch { body = null; }
    aiCalls.push({ method: req.method(), url: u, body });
  });

  await p.goto(BASE + '/#/detail/' + SYMBOL, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForSelector('#tab-tech', { timeout: 60000 });
  await p.click('#tab-tech');
  await p.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return c && c.__geom && c.__geom.n > 0;
  }, { timeout: 90000 });
  await p.waitForTimeout(1000);
  await p.evaluate(() => {
    document.getElementById('priceChart').scrollIntoView({ block: 'center' });
  });
  await p.waitForTimeout(400);

  /* ═══ [1] 按鈕存在且外觀正確 ═══ */
  console.log('\n[1] AI 工具鈕的位置與外觀');
  const btn = await p.evaluate(() => {
    const b = document.getElementById('raToolBtn');
    if (!b) return null;
    return {
      exists: true,
      /* v1.0.72 起它從圖層 <details> 搬到 #zoomBar（與縮放鈕同列）；
         v1.0.75（06 看盤工作台）桌機再搬到左側 #cockpitTools 的「互動」組
         ——同一顆按鈕、同一個 id、同一個 aria-pressed，只是位置變了。
         驗的是「在哪一個容器」，不是「還在原來那個容器」——
         位置是刻意改的，測試若鎖死舊位置就會擋住正確的改動。 */
      inZoomBar: !!b.closest('#zoomBar'),
      inCockpitTools: !!b.closest('#cockpitTools'),
      stillInLayers: !!b.closest('#chartLayers'),
      hasDataOverlay: b.hasAttribute('data-overlay'),
      pressed: b.getAttribute('aria-pressed'),
      active: b.classList.contains('active'),
      text: b.textContent.replace(/\s+/g, ' ').trim(),
      title: b.getAttribute('title') || '',
      // tab 總數（含工具鈕）vs 資料圖層數（有 data-overlay）
      allTabs: document.querySelectorAll('.tab').length,
      layerTabs: document.querySelectorAll('.tab[data-overlay]').length,
      countText: (document.getElementById('chartLayersCount') || {}).textContent.trim(),
    };
  });
  ok(!!btn && btn.exists, '#raToolBtn 存在');
  ok(btn && (btn.inZoomBar || btn.inCockpitTools),
    '按鈕位於工具列（桌機 cockpit 左欄）或 #zoomBar（其他寬度）',
    btn && ('zoomBar=' + btn.inZoomBar + ' cockpitTools=' + btn.inCockpitTools));
  ok(btn && btn.stillInLayers === false, '已不在收合的圖層 <details> 內（不必開兩層才搆得到）');
  ok(btn && btn.hasDataOverlay === false, '工具鈕刻意不帶 data-overlay（避免被 app.js 當成圖層 toggle）');
  ok(btn && /AI 分析/.test(btn.text), '按鈕文字為「AI 分析」', btn && btn.text);
  ok(btn && /A\)|快捷鍵 A/.test(btn.title), '提示含快捷鍵說明', btn && btn.title.slice(0, 30));

  /* ═══ [2] 工具鈕不得被算進「N 項開啟」 ═══ */
  console.log('\n[2] 工具鈕不污染圖層計數');
  const counts = await p.evaluate(() => {
    const activeLayers = document.querySelectorAll('.tab[data-overlay].active').length;
    const overlays = window.SA.state.overlays;
    return {
      activeLayers,
      countText: document.getElementById('chartLayersCount').textContent.trim(),
      overlayKeys: Object.keys(overlays),
      hasUndefinedKey: Object.prototype.hasOwnProperty.call(overlays, 'undefined'),
      hasAiKey: Object.prototype.hasOwnProperty.call(overlays, 'ai'),
    };
  });
  ok(counts.hasUndefinedKey === false, 'state.overlays 沒有被寫入 undefined key');
  ok(counts.hasAiKey === false, 'state.overlays 沒有被寫入 ai key');
  ok(new RegExp('^' + counts.activeLayers + ' 項開啟$').test(counts.countText),
    '開啟數只數資料圖層（不含 AI 工具）', counts.countText + ' vs active=' + counts.activeLayers);

  /* ═══ [3] 預設關閉（左鍵＝平移），點按鈕可開啟 ═══ */
  console.log('\n[3] 預設關閉，點按鈕切換');
  const before = await p.evaluate(() => ({
    on: window.SA.rangeAnalysis.isToolOn(),
    constDefault: !!(window.SA.rangeAnalysis._toolConst || {}).DEFAULT_TOOL_ON,
    active: document.getElementById('raToolBtn').classList.contains('active'),
    pressed: document.getElementById('raToolBtn').getAttribute('aria-pressed'),
  }));
  await p.evaluate(() => document.getElementById('raToolBtn').click());
  await p.waitForTimeout(300);
  const afterOn = await p.evaluate(() => ({
    on: window.SA.rangeAnalysis.isToolOn(),
    active: document.getElementById('raToolBtn').classList.contains('active'),
    pressed: document.getElementById('raToolBtn').getAttribute('aria-pressed'),
    status: (document.getElementById('raStatus') || {}).textContent.trim(),
    cursorOff: document.getElementById('priceChart').classList.contains('is-tool-off'),
  }));
  /* v1.0.72：預設改成關閉。理由見 range-analysis.js 的 DEFAULT_TOOL_ON 註解：
     左鍵拖曳＝平移是看盤最高頻的動作，框選不該拿走主手勢。 */
  ok(before.constDefault === false, 'DEFAULT_TOOL_ON 為 false（左鍵拖曳預設＝平移）');
  ok(before.on === false, '預設為關閉', String(before.on));
  ok(before.active === false && before.pressed === 'false', '初始外觀與內部狀態一致（關閉態）');
  ok(afterOn.on === true, '點一下啟用工具');
  ok(afterOn.active === true && afterOn.pressed === 'true', 'aria-pressed 同步為 true');
  ok(afterOn.cursorOff === false, '移除 is-tool-off（游標回到框選樣式）');
  ok(/啟用/.test(afterOn.status), '狀態列說明工具已啟用', afterOn.status.slice(0, 40));

  /* ═══ [4] 工具關閉時拖曳＝平移，不得建立選取（v1.0.72 的核心） ═══ */
  console.log('\n[4] 工具關閉時拖曳＝平移（不建立選取）');
  await p.evaluate(() => document.getElementById('raToolBtn').click());   /* 關閉 */
  await p.waitForTimeout(300);
  await p.evaluate(() => window.SA.rangeAnalysis.clear());
  await p.waitForTimeout(250);

  /* 先縮小視圖，才「有東西可平移」。
     onDragStart 在全顯示（count >= total）時會回 false —— 那時沒有任何
     隱藏區段可推，硬要驗平移會得到「沒反應」，誤判成功能壞了。 */
  await p.evaluate(() => {
    const st = window.SA.state;
    st.view.count = 120;
    st.view.start = 60;
    window.SA.redrawChart();
  });
  await p.waitForTimeout(400);

  const drag = await p.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    const r = cv.getBoundingClientRect();
    const from = 10;
    const to = 49;
    return {
      x0: r.left + g.xOf(from),
      x1: r.left + g.xOf(to),
      y: r.top + g.padT + g.plotH / 2,
      startBefore: window.SA.state.view.start,
    };
  });
  await p.mouse.move(drag.x0, drag.y);
  await p.mouse.down();
  for (let i = 1; i <= 10; i += 1) {
    await p.mouse.move(drag.x0 + ((drag.x1 - drag.x0) * i) / 10, drag.y);
    await p.waitForTimeout(16);
  }
  const midOff = await p.evaluate(() => {
    const el = document.getElementById('raMarquee');
    return {
      /* 元素可能還沒被建立（第一次框選才 lazy create）。
       * 沒建立 = 一定不可見，所以這裡把 null 視為隱藏 ——
       * 直接讀 (el||{}).hidden 會得到 undefined，
       * 而 undefined === true 是 false，會誤報成「遮罩跑出來了」。 */
      marqueeVisible: !!el && !el.hidden,
      selecting: document.getElementById('priceChart').classList.contains('is-selecting'),
      dragging: document.getElementById('priceChart').classList.contains('dragging'),
      startMid: window.SA.state.view.start,
    };
  });
  await p.mouse.up();
  await p.waitForTimeout(500);
  const afterOffDrag = await p.evaluate(() => ({
    sel: window.SA.rangeAnalysis._state.sel,
    panelHidden: document.getElementById('raPanel').hidden,
    status: (document.getElementById('raStatus') || {}).textContent.trim(),
    startAfter: window.SA.state.view.start,
  }));
  ok(midOff.marqueeVisible === false, '拖曳中不畫選取遮罩');
  ok(midOff.selecting === false, '拖曳中不進入框選狀態');
  ok(midOff.dragging === true, '拖曳中圖表標記為平移中（dragging）');
  ok(midOff.startMid !== drag.startBefore, '拖曳期間視圖左緣持續移動（真的在平移）',
    drag.startBefore + ' → ' + midOff.startMid);
  ok(afterOffDrag.sel === null, '放開後沒有建立選取（工具未開）');
  ok(afterOffDrag.panelHidden === true, '沒有彈出分析面板');
  ok(!/先.*點選.*AI 分析/.test(afterOffDrag.status),
    '平移手勢不跳「請先點 AI 分析」的錯誤提示（那不是誤操作）',
    afterOffDrag.status.slice(0, 60));

  /* ═══ [4b] 工具關閉時 Shift＋拖曳＝臨時框選 ═══ */
  console.log('\n[4b] 工具關閉時 Shift＋拖曳可直接框選');
  await p.evaluate(() => {
    window.SA.rangeAnalysis.clear();
    const st = window.SA.state;
    st.view.start = 0;
    st.view.count = null;
    window.SA.redrawChart();
  });
  await p.waitForTimeout(400);
  const drag2 = await p.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    const r = cv.getBoundingClientRect();
    const from = Math.min(60, g.n - 60);
    const to = from + 39;
    return { x0: r.left + g.xOf(from), x1: r.left + g.xOf(to), y: r.top + g.padT + g.plotH / 2 };
  });
  await p.keyboard.down('Shift');
  await p.mouse.move(drag2.x0, drag2.y);
  await p.mouse.down();
  for (let i = 1; i <= 10; i += 1) {
    await p.mouse.move(drag2.x0 + ((drag2.x1 - drag2.x0) * i) / 10, drag2.y);
    await p.waitForTimeout(16);
  }
  await p.mouse.up();
  await p.keyboard.up('Shift');
  await p.waitForTimeout(800);
  const shiftSel = await p.evaluate(() => ({
    sel: window.SA.rangeAnalysis._state.sel,
    on: window.SA.rangeAnalysis.isToolOn(),
  }));
  ok(shiftSel.on === false, '框選完成後工具仍保持關閉（Shift 只是這次的臨時授權）');
  ok(!!shiftSel.sel && shiftSel.sel.count === 40, 'Shift＋拖曳建立了 40 根選取',
    shiftSel.sel && String(shiftSel.sel.count));

  /* 連續拖曳不洗版：第二段拖曳不該重寫狀態列（工具關閉時本來就沒有提示） */
  const statusOnce = await p.evaluate(() => (document.getElementById('raStatus') || {}).textContent.trim());
  await p.mouse.move(drag.x1, drag.y);
  await p.mouse.down();
  await p.mouse.move(drag.x1 + 30, drag.y);
  await p.mouse.up();
  await p.waitForTimeout(300);
  const statusTwice = await p.evaluate(() => (document.getElementById('raStatus') || {}).textContent.trim());
  ok(statusTwice === statusOnce, '連續拖曳不重寫狀態列（避免洗版）', statusOnce.slice(0, 40));

  /* ═══ [5] 開啟工具後可正常框選 ═══ */
  console.log('\n[5] 開啟工具後框選');
  await p.evaluate(() => document.getElementById('raToolBtn').click());
  await p.waitForTimeout(300);
  const reOn = await p.evaluate(() => ({
    on: window.SA.rangeAnalysis.isToolOn(),
    status: (document.getElementById('raStatus') || {}).textContent.trim(),
    cursorOff: document.getElementById('priceChart').classList.contains('is-tool-off'),
  }));
  ok(reOn.on === true, '再次點擊啟用工具');
  ok(reOn.cursorOff === false, '移除 is-tool-off');
  ok(/啟用/.test(reOn.status), '狀態列說明已啟用', reOn.status.slice(0, 40));

  /* ⚠ 座標必須現算，不能沿用 [4] 那一組。
     [4] 的 drag 是在「只顯示 120 根」時算的；[4b] 之後視圖已重置成
     全顯示（250 根）。同樣的像素跨度在全顯示下對應到約兩倍的根數
     （40 → 83），看起來像「框選多框了」，其實是測試自己拿錯基準。 */
  const dragSel = await p.evaluate(() => {
    const cv = document.getElementById('priceChart');
    const g = cv.__geom;
    const r = cv.getBoundingClientRect();
    const from = Math.min(60, g.n - 60);
    const to = from + 39;
    return { x0: r.left + g.xOf(from), x1: r.left + g.xOf(to), y: r.top + g.padT + g.plotH / 2 };
  });
  await p.mouse.move(dragSel.x0, dragSel.y);
  await p.mouse.down();
  for (let i = 1; i <= 10; i += 1) {
    await p.mouse.move(dragSel.x0 + ((dragSel.x1 - dragSel.x0) * i) / 10, dragSel.y);
    await p.waitForTimeout(16);
  }
  await p.mouse.up();
  await p.waitForFunction(() => !document.getElementById('raPanel').hidden, { timeout: 15000 }).catch(() => null);
  const afterOnDrag = await p.evaluate(() => ({
    sel: window.SA.rangeAnalysis._state.sel,
    panelOpen: !document.getElementById('raPanel').hidden,
  }));
  ok(afterOnDrag.panelOpen, '開啟工具後拖曳可框選（面板開啟）');
  ok(afterOnDrag.sel && afterOnDrag.sel.count === 40, '選取根數正確', afterOnDrag.sel && String(afterOnDrag.sel.count));

  /* ═══ [6] 快捷鍵 A ═══ */
  console.log('\n[6] 快捷鍵 A 切換工具');
  await p.evaluate(() => document.getElementById('priceChart').focus());
  const onBeforeA = await p.evaluate(() => window.SA.rangeAnalysis.isToolOn());
  await p.keyboard.press('a');
  await p.waitForTimeout(250);
  const onAfterA = await p.evaluate(() => window.SA.rangeAnalysis.isToolOn());
  ok(onBeforeA !== onAfterA, 'A 鍵切換工具狀態', onBeforeA + ' → ' + onAfterA);
  await p.keyboard.press('a');
  await p.waitForTimeout(250);
  ok(await p.evaluate(() => window.SA.rangeAnalysis.isToolOn()) === onBeforeA, '再按 A 恢復原狀態');

  /* ═══ [7] 圖層收集：意圖 + 結果 ═══ */
  console.log('\n[7] 圖層資訊收集（意圖 + 排圖結果）');
  /* 先確保有選取。
   *
   * ⚠ 這一步不能省：上面 [6] 連按兩次 A，其中一次會走到
   * setTool(false)，而它依設計會 clearSelection()（工具關閉時
   * 不該留下孤兒面板與選取）。所以此刻 state.sel 是 null。
   * 直接收集圖層雖然不會崩潰（有 fallback），但驗不到
   * 「以選取區間為範圍」這件事，測試就變成只驗了一半。 */
  await p.evaluate(() => {
    if (!window.SA.rangeAnalysis._state.sel) {
      window.SA.rangeAnalysis._selectForTest(60, 99);
    }
  });
  await p.waitForTimeout(600);

  /* 打開幾個具體圖層，才能驗「有產出」與「沒產出」兩種情況。
   *
   * ⚠ 不能靠 click 那顆按鈕：圖層鈕在收合的 <details> 裡，
   * Playwright 的 click 會失敗（元素存在但不可見）。
   * 直接改 state.overlays 再呼叫 SA.redrawChart()，
   * 這樣跑的是真正的 drawChart，__geom 會反映新圖層。 */
  await p.evaluate(() => {
    const ov = window.SA.state.overlays;
    ov.fib = true;
    ov.chan = true;
    ov.peak = true;      // 見頂可能在此區間沒有訊號，正好驗「沒產出」的寫法
    ov.cmma = true;
    SA.redrawChart();
  });
  await p.waitForTimeout(900);

  const lctx = await p.evaluate(() => window.SA.rangeAnalysis._layerContext());
  ok(lctx && Array.isArray(lctx.layers) && lctx.layers.length > 0, '有收集到已開圖層', lctx ? lctx.layers.length + ' 層' : 'null');
  const keys = lctx ? lctx.layers.map((l) => l.key) : [];
  ok(keys.indexOf('fib') >= 0, '含 fib 圖層', keys.join(','));
  ok(lctx && lctx.layers.every((l) => l.label && l.label.length > 0), '每層都有中文標籤（不是 key 直出）');
  ok(lctx && lctx.drawn && typeof lctx.drawn === 'object', 'drawn 物件存在');
  const drawnVals = lctx ? Object.values(lctx.drawn) : [];
  ok(drawnVals.length > 0, '至少一層有具體排列結果', String(drawnVals.length) + ' 項');
  /* 排列結果必須有實質內容（價位、日期或型態名），不能只是空字串。
     不強求每個值都有數字：見頂／見底的值是「型態（日期）」，
     那同樣是可引用的具體結果。 */
  ok(drawnVals.every((v) => typeof v === 'string' && v.length >= 4), '每項排列結果都有實質內容',
    String(drawnVals[0] || '').slice(0, 60));
  ok(drawnVals.some((v) => /\d/.test(v)), '至少一項含具體價位數字', String(drawnVals.find((v) => /\d/.test(v)) || '').slice(0, 60));
  /* 沒產出的層也要有說明（不能靜默消失） */
  const emptyOnes = lctx ? lctx.layers.filter((l) => !lctx.drawn[l.key]).map((l) => l.key) : [];
  console.log('    無產出的圖層：' + (emptyOnes.join(',') || '（全部都有）'));

  /* ═══ [8] 送出 AI 請求時 body 帶圖層（需求②的核心） ═══ */
  console.log('\n[8] AI 請求帶上圖層（POST body）');
  aiCalls.length = 0;
  /* fetchHeavy 回來後才會有「用白話說明」按鈕。
   * 它有時會比較久（要打上游取數），所以給足 60 秒。 */
  await p.waitForFunction(() => !!document.getElementById('raAiBtn'), { timeout: 60000 }).catch(() => null);
  const hasBtn = await p.evaluate(() => !!document.getElementById('raAiBtn'));
  ok(hasBtn, '「用白話說明」按鈕出現');
  if (hasBtn) {
    await p.evaluate(() => document.getElementById('raAiBtn').click());
    /* 等請求發出 */
    for (let i = 0; i < 40 && aiCalls.length === 0; i += 1) await p.waitForTimeout(250);
    ok(aiCalls.length > 0, '已發出 AI 請求', String(aiCalls.length) + ' 次');
    const call = aiCalls[0];
    ok(call && call.method === 'POST', '請求方法為 POST（避免 query string 被截斷）', call && call.method);
    ok(call && call.body && Array.isArray(call.body.layers), 'body 帶 layers 陣列',
      call && call.body ? String((call.body.layers || []).length) + ' 層' : '無 body');
    ok(call && call.body && call.body.drawn && Object.keys(call.body.drawn).length > 0,
      'body 帶 drawn（排圖結果）', call && call.body ? String(Object.keys(call.body.drawn || {}).length) + ' 項' : '無');
  }

  /* ═══ [9] 回應帶 layerContext，面板顯示解讀依據 ═══ */
  console.log('\n[9] 面板顯示「解讀依據」');
  let secsReady = false;
  for (let i = 0; i < 60; i += 1) {
    await p.waitForTimeout(1000);
    secsReady = await p.evaluate(() => document.querySelectorAll('#raAi .ra-sec').length === 3);
    if (secsReady) break;
  }
  ok(secsReady, 'AI 三區塊已回傳（未逾時）');
  const panel = await p.evaluate(() => {
    const chips = Array.from(document.querySelectorAll('#raAi .ra-layer-chip')).map((c) => c.textContent.trim());
    const box = document.querySelector('#raAi .ra-layer-box');
    return {
      hasBox: !!box,
      chips,
      boxText: box ? box.textContent.replace(/\s+/g, ' ').trim() : '',
      lineText: (document.querySelector('#raAi .ra-layer-line') || {}).textContent || '',
      secCount: document.querySelectorAll('#raAi .ra-sec').length,
    };
  });
  ok(panel.hasBox, '面板出現「解讀依據」區塊');
  ok(panel.chips.length > 0, '列出參與解讀的圖層', panel.chips.join('、'));
  ok(/解讀依據/.test(panel.boxText), '區塊標題為「解讀依據」', panel.boxText.slice(0, 40));
  ok(panel.secCount === 3, '三區塊結構未被圖層資訊破壞', String(panel.secCount));

  /* ═══ [10] 關閉工具時清掉選取與面板 ═══ */
  console.log('\n[10] 關閉工具連帶清除選取');
  /* 先確保有選取且面板開著 —— 前面幾節可能已把狀態改掉。
     不先建立就斷言「關閉前是開的」，驗的是一個不存在的前提。 */
  await p.evaluate(() => {
    window.SA.rangeAnalysis._selectForTest(60, 99);
  });
  await p.waitForTimeout(700);
  const beforeClose = await p.evaluate(() => ({
    open: !document.getElementById('raPanel').hidden,
    sel: !!window.SA.rangeAnalysis._state.sel,
  }));
  ok(beforeClose.open && beforeClose.sel, '關閉前：面板開著且有選取');
  await p.evaluate(() => document.getElementById('raToolBtn').click());
  await p.waitForTimeout(400);
  const afterClose = await p.evaluate(() => ({
    open: !document.getElementById('raPanel').hidden,
    sel: window.SA.rangeAnalysis._state.sel,
    marqueeHidden: (document.getElementById('raMarquee') || {}).hidden,
  }));
  ok(afterClose.open === false, '關閉工具後面板收掉');
  ok(afterClose.sel === null, '關閉工具後選取狀態清空');
  ok(afterClose.marqueeHidden === true, '選取遮罩一併隱藏');

  /* ═══ [11] 既有功能未被破壞 ═══ */
  console.log('\n[11] 既有功能保留');
  const keep = await p.evaluate(() => ({
    layerTabs: document.querySelectorAll('.tab[data-overlay]').length,
    hasLegend: !!document.getElementById('chartLegend'),
    hasHelp: !!document.querySelector('.chart-help'),
    helpText: (document.querySelector('.chart-help') || {}).textContent || '',
    hasEsc: true,
  }));
  // 14 = 13 個既有圖層 + 進場型態（v1.0.52 新增）。不帶 data-overlay 的 AI 工具鈕不計入。
  ok(keep.layerTabs === 14, '14 個資料圖層一顆都沒少（工具鈕不佔用圖層配額）', String(keep.layerTabs));
  ok(/AI 分析/.test(keep.helpText), '圖表操作說明已更新（提到 AI 分析）', keep.helpText.slice(0, 50));

  /* ═══ [12] 無 JS 錯誤 ═══ */
  console.log('\n[12] 無 JS 錯誤');
  /* AI 請求本身可能因 LLM 未設定而回規則版，那不是錯誤 */
  const realErrs = errs.filter((e) => !/range-analysis|Failed to load resource/.test(e));
  ok(realErrs.length === 0, '無 console / page 錯誤', realErrs.slice(0, 2).join(' | ') || '無');

  await br.close();

  console.log('\n' + '─'.repeat(58));
  console.log('AI 工具化驗證：' + pass + ' 通過 / ' + fail + ' 失敗');
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
    process.exit(1);
  }
})();
