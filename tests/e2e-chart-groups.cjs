'use strict';

/*
 * E2E：自訂工具組（回饋 #28 / #35）
 * ================================================================
 *
 * 使用者原文：
 *   #28「可不可以將四種模式改為自定義的模型, 將自己定好的工具自由組合?」
 *   #35「將工具欄的四個模式改為可以由使用者自定義的模式,
 *         可以自行將圖層組合並保存模式」
 *
 * ── 這個測試在防什麼 ────────────────────────────────────────
 *
 * 「自訂 + 保存」這個功能有一整排會靜默失敗的方式，全都畫面正常、
 * console 乾淨、按鈕看起來有反應：
 *
 *   ① **存了但沒寫進去。**
 *      localStorage 在隱私模式會 throw。若程式沒接住，畫面照樣
 *      顯示「已儲存」，重新載入後什麼都不剩 —— 使用者會以為
 *      是自己記錯了。所以要驗「重新載入後還在不在」。
 *
 *   ② **套用了，但套錯。**
 *      只斷言「開了幾項」是不夠的：開對數量、錯的圖層，數字一樣。
 *      必須逐鍵比對 state.overlays 與勾選。
 *
 *   ③ **重建後按鈕沒反應。**
 *      cgRender 用 innerHTML 整組重建。逐顆 addEventListener 的話
 *      新按鈕沒有監聽器 —— 但要點一次才會發現。
 *      所以要實際點下去並驗證結果（本專案已在 renderRangeButtons
 *      踩過同一個坑）。
 *
 *   ④ **刪掉了又自己跑回來。**
 *      出廠模式只用 hidden 清單「隱藏」，若 cgList() 忘記過濾，
 *      重新載入後它又出現了 —— 而使用者的訴求正是「把四個模式
 *      改為自定義」。
 *
 *   ⑤ **「恢復出廠」把自訂的也刪了。**
 *      那是兩件不同的事。恢復出廠只該找回出廠的。
 *
 * ── 為什麼每個 case 都要重新載入 ────────────────────────────
 * 持久化 bug 只在「下一次載入」才會顯現。測完立刻讀同一個記憶體
 * 狀態永遠是綠的。
 *
 * ── 執行前提 ────────────────────────────────────────────────
 *   需要一個跑起來的伺服器。預設 5177，可用 BASE 覆寫。
 *
 * 執行：node tests/e2e-chart-groups.cjs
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

/** 打開個股頁並切到技術面板（模式列只在那裡可見） */
async function openTech(page) {
  await page.goto(BASE + '/?symbol=AAPL', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4200);
  await page.evaluate(() => {
    const t = document.getElementById('tab-tech');
    if (t) t.click();
  });
  await page.waitForTimeout(700);
}

/** 讀模式列現況 */
async function modeRow(page) {
  return page.evaluate(() => {
    const btns = [].slice.call(document.querySelectorAll('#modeGroup .mode-btn'));
    return {
      count: btns.length,
      ids: btns.map((b) => b.dataset.modeId || '(cfg)'),
      names: btns.map((b) => String(b.textContent || '').trim()),
      activeId: (() => {
        const a = btns.filter((b) => b.classList.contains('active'))[0];
        return a ? (a.dataset.modeId || null) : null;
      })(),
    };
  });
}

/** 讀 state.overlays 與各圖層按鈕的 active 狀態 */
async function overlays(page) {
  return page.evaluate(() => {
    const st = window.SA && window.SA.state;
    const ov = st ? st.overlays : null;
    const btnOn = {};
    [].slice.call(document.querySelectorAll('.tab[data-overlay]')).forEach((b) => {
      btnOn[b.dataset.overlay] = b.classList.contains('active');
    });
    return { overlays: ov ? JSON.parse(JSON.stringify(ov)) : null, btnOn, modeId: st ? st.modeId : null };
  });
}

/** 清掉使用者設定，回到出廠狀態 */
async function resetGroups(page) {
  await page.evaluate(() => {
    try { window.localStorage.removeItem('sa.chartGroups.v1'); } catch (e) {}
  });
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') pageErrors.push('console: ' + m.text()); });
  await page.setViewportSize({ width: 1440, height: 900 });

  /* ══════════ A. 出廠狀態 ══════════ */
  console.log('\nA. 出廠狀態 — 四個模式 + 自訂入口');

  await openTech(page);
  await resetGroups(page);
  await openTech(page);

  const base = await modeRow(page);
  ok(base.count === 5, '模式列有 5 顆（4 個出廠模式 + 自訂…）', `實得 ${base.count}`);
  ['mode:structure', 'mode:confirm', 'mode:execute', 'mode:tools'].forEach((id) => {
    ok(base.ids.indexOf(id) >= 0, `出廠模式 ${id} 存在`);
  });
  ok(base.ids.indexOf('(cfg)') >= 0, '有「自訂…」入口');
  ok(base.activeId === 'mode:structure', '預設套用結構模式', `實得 ${base.activeId}`);

  const ov0 = await overlays(page);
  ok(ov0.overlays && ov0.overlays.levels === true && ov0.overlays.trend === true,
    '結構模式：支撐壓力與趨勢是開的',
    `levels=${ov0.overlays && ov0.overlays.levels} trend=${ov0.overlays && ov0.overlays.trend}`);
  ok(ov0.overlays && ov0.overlays.cmma === false && ov0.overlays.fib === false,
    '結構模式：四工具圖層是關的',
    `cmma=${ov0.overlays && ov0.overlays.cmma} fib=${ov0.overlays && ov0.overlays.fib}`);

  /* ══════════ B. 切換出廠模式（重建後按鈕要還能用）══════════ */
  console.log('\nB. 切換 — 委派處理器在 innerHTML 重建後仍有效');

  await page.click('#modeGroup [data-mode-id="mode:tools"]');
  await page.waitForTimeout(320);
  const ovTools = await overlays(page);
  ok(ovTools.modeId === 'mode:tools', '點四工具 → state.modeId 更新', `實得 ${ovTools.modeId}`);
  ok(ovTools.overlays.cmma === true && ovTools.overlays.fib === true
    && ovTools.overlays.chan === true && ovTools.overlays.gaps === true,
    '四工具模式：四個工具圖層全開',
    `cmma=${ovTools.overlays.cmma} fib=${ovTools.overlays.fib} chan=${ovTools.overlays.chan} gaps=${ovTools.overlays.gaps}`);
  ok(ovTools.overlays.ma === false, '四工具模式：短均線關閉（避免 9 條線壓在圖上）');
  ok(ovTools.btnOn.cmma === true && ovTools.btnOn.ma === false,
    '圖層按鈕的高亮跟著變（不是只有 state 變）',
    `cmma按鈕=${ovTools.btnOn.cmma} ma按鈕=${ovTools.btnOn.ma}`);

  await page.click('#modeGroup [data-mode-id="mode:structure"]');
  await page.waitForTimeout(320);
  const ovBack = await overlays(page);
  ok(ovBack.overlays.cmma === false && ovBack.overlays.fib === false,
    '切回結構模式：四工具圖層被關掉（不殘留上一模式的圖層）',
    `cmma=${ovBack.overlays.cmma} fib=${ovBack.overlays.fib}`);

  /* ══════════ C. 新增一組自訂 ══════════ */
  console.log('\nC. 新增自訂工具組');

  await page.click('#modeGroup .mode-btn-cfg');
  await page.waitForTimeout(350);
  const modalOpen = await page.evaluate(() => {
    const m = document.getElementById('cgModal');
    return m && !m.hidden;
  });
  ok(modalOpen === true, '點「自訂…」開啟編輯器');

  const editorInit = await page.evaluate(() => ({
    items: document.querySelectorAll('.cg-item').length,
    layers: document.querySelectorAll('#cgLayers input[data-cg-layer]').length,
    builtinBadge: document.querySelectorAll('.cg-badge').length,
    nameVal: (document.getElementById('cgName') || {}).value,
  }));
  ok(editorInit.items === 4, '編輯器列出 4 個出廠模式', `實得 ${editorInit.items}`);
  ok(editorInit.layers === 12, '編輯器有 12 個圖層勾選', `實得 ${editorInit.layers}`);
  ok(editorInit.builtinBadge === 4, '4 個出廠模式都標了「出廠」', `實得 ${editorInit.builtinBadge}`);
  ok(editorInit.nameVal === '結構', '開啟時預設編輯目前套用的那一組', `實得「${editorInit.nameVal}」`);

  /* 新增一組：起點是目前畫面上的圖層 */
  await page.click('#cgNew');
  await page.waitForTimeout(280);
  await page.fill('#cgName', '我的短線');
  await page.waitForTimeout(180);

  /* 只勾「支撐壓力 + 通道」——用來驗證逐鍵一致，不是只看數量 */
  const layerKeys = await page.evaluate(() =>
    [].slice.call(document.querySelectorAll('#cgLayers input[data-cg-layer]'))
      .map((c) => c.dataset.cgLayer));
  ok(layerKeys.length === 12, '可勾選的圖層鍵有 12 個', `${layerKeys.join(',')}`);

  /* 先把全部取消，只留 levels 與 chan */
  for (const k of layerKeys) {
    const el = await page.$(`#cgLayers input[data-cg-layer="${k}"]`);
    if (!el) continue;
    const checked = await el.isChecked();
    const want = (k === 'levels' || k === 'chan');
    if (checked !== want) await el.click();
  }
  await page.waitForTimeout(220);

  const hintAfter = await page.evaluate(() =>
    (document.getElementById('cgHint') || {}).textContent || '');
  ok(/已勾 2/.test(hintAfter), '說明文字反映勾選數（已勾 2 個圖層）', `「${hintAfter}」`);

  await page.click('#cgSave');
  await page.waitForTimeout(500);
  const afterSave = await page.evaluate(() => {
    const btns = [].slice.call(document.querySelectorAll('#modeGroup .mode-btn'));
    const st = window.SA && window.SA.state;
    return {
      names: btns.map((b) => String(b.textContent || '').trim()),
      ids: btns.map((b) => b.dataset.modeId || '(cfg)'),
      active: (btns.filter((b) => b.classList.contains('active'))[0] || {}).textContent,
      modeId: st ? st.modeId : null,
      overlays: st ? JSON.parse(JSON.stringify(st.overlays)) : null,
      ls: (() => { try { return window.localStorage.getItem('sa.chartGroups.v1'); } catch (e) { return null; } })(),
    };
  });
  ok(afterSave.names.indexOf('我的短線') >= 0, '存好後模式列出現「我的短線」',
    afterSave.names.join(','));
  ok(afterSave.modeId && afterSave.modeId.indexOf('cg_') === 0,
    '存好後立刻套用這一組（不必再按一次）', `modeId=${afterSave.modeId}`);
  ok(afterSave.overlays.levels === true && afterSave.overlays.chan === true,
    '套用後：支撐壓力與通道是開的',
    `levels=${afterSave.overlays.levels} chan=${afterSave.overlays.chan}`);
  ok(afterSave.overlays.ma === false && afterSave.overlays.trend === false
    && afterSave.overlays.cmma === false && afterSave.overlays.vol === false,
    '套用後：其餘 10 個圖層是關的（逐鍵，不是只看數量）',
    `ma=${afterSave.overlays.ma} trend=${afterSave.overlays.trend} cmma=${afterSave.overlays.cmma} vol=${afterSave.overlays.vol}`);
  ok(!!afterSave.ls && afterSave.ls.indexOf('我的短線') >= 0,
    '設定有寫進 localStorage', afterSave.ls ? `${afterSave.ls.length} bytes` : 'null');

  /* 編輯器關掉了嗎
     ⚠ `hidden` 為 false 代表「還開著」，不是「關掉了」。
       第一版寫成 `modalClosed !== false`，於是把「開著」判成失敗 ——
       斷言的字面意義與想要的語意相反，是最容易寫反的一種。 */
  const modalHidden = await page.evaluate(() =>
    (document.getElementById('cgModal') || {}).hidden);
  ok(modalHidden === false, '儲存後對話框仍開著（讓使用者連續調整）',
    `hidden=${modalHidden}`);

  /* ══════════ D. 重新載入 → 持久化 ══════════ */
  console.log('\nD. 重新載入 — 自訂組與出廠的隱藏都要留住');

  await page.evaluate(() => {
    const c = document.getElementById('cgClose');
    if (c) c.click();
  });
  await page.waitForTimeout(250);

  await openTech(page);
  const reloaded = await modeRow(page);
  ok(reloaded.names.indexOf('我的短線') >= 0,
    '重新載入後「我的短線」還在',
    reloaded.names.join(','));
  ok(reloaded.count === 6, '模式列有 6 顆（4 出廠 + 1 自訂 + 自訂…）', `實得 ${reloaded.count}`);

  /* 點它 —— 這是「重建後按鈕有沒有監聽器」的實測 */
  const customId = reloaded.ids.filter((id) => id.indexOf('cg_') === 0)[0];
  ok(!!customId, '找得到自訂組的 id', customId || 'none');
  await page.click(`#modeGroup [data-mode-id="${customId}"]`);
  await page.waitForTimeout(350);
  const ovReload = await overlays(page);
  ok(ovReload.modeId === customId, '重新載入後點自訂組仍有效（委派處理器）', `實得 ${ovReload.modeId}`);
  ok(ovReload.overlays.levels === true && ovReload.overlays.chan === true
    && ovReload.overlays.ma === false && ovReload.overlays.fib === false,
    '重新載入後套用結果與儲存時逐鍵一致',
    `levels=${ovReload.overlays.levels} chan=${ovReload.overlays.chan} ma=${ovReload.overlays.ma} fib=${ovReload.overlays.fib}`);

  /* ══════════ E. 把出廠模式移出清單 ══════════ */
  console.log('\nE. 移出出廠模式 — 重新載入不會自己跑回來');

  await page.click('#modeGroup .mode-btn-cfg');
  await page.waitForTimeout(320);
  await page.click('.cg-item[data-cg-pick="mode:execute"]');
  await page.waitForTimeout(220);
  const delLabel = await page.evaluate(() =>
    (document.getElementById('cgDelete') || {}).textContent || '');
  ok(/移除/.test(delLabel), '出廠模式的刪除鈕寫「從清單移除」（不是永久刪除）', `「${delLabel}」`);

  await page.click('#cgDelete');
  await page.waitForTimeout(350);
  const afterDel = await page.evaluate(() => {
    const btns = [].slice.call(document.querySelectorAll('#modeGroup .mode-btn'));
    return {
      ids: btns.map((b) => b.dataset.modeId || '(cfg)'),
      count: btns.length,
      attached: !!document.querySelector('#cgModal'),
    };
  });
  ok(afterDel.ids.indexOf('mode:execute') < 0,
    '「執行」已從模式列消失', afterDel.ids.join(','));
  ok(afterDel.count === 5, '模式列剩 5 顆', `實得 ${afterDel.count}`);

  await page.evaluate(() => {
    const c = document.getElementById('cgClose');
    if (c) c.click();
  });
  await page.waitForTimeout(200);
  await openTech(page);
  const afterDelReload = await modeRow(page);
  ok(afterDelReload.ids.indexOf('mode:execute') < 0,
    '重新載入後「執行」沒有自己跑回來',
    afterDelReload.ids.join(','));

  /* ══════════ F. 恢復出廠模式 ══════════ */
  console.log('\nF. 恢復出廠模式 — 只找回出廠的，不動自訂的');

  await page.click('#modeGroup .mode-btn-cfg');
  await page.waitForTimeout(320);
  await page.click('#cgRestore');
  await page.waitForTimeout(350);
  const afterRestore = await page.evaluate(() => {
    const btns = [].slice.call(document.querySelectorAll('#modeGroup .mode-btn'));
    return {
      ids: btns.map((b) => b.dataset.modeId || '(cfg)'),
      names: btns.map((b) => String(b.textContent || '').trim()),
    };
  });
  ok(afterRestore.ids.indexOf('mode:execute') >= 0,
    '「執行」被找回來了', afterRestore.ids.join(','));
  ok(afterRestore.names.indexOf('我的短線') >= 0,
    '自訂的「我的短線」沒有被恢復動作刪掉',
    afterRestore.names.join(','));

  /* ══════════ G. 刪除自訂組 ══════════ */
  console.log('\nG. 刪除自訂工具組');

  const cid2 = afterRestore.ids.filter((id) => id.indexOf('cg_') === 0)[0];
  await page.click(`.cg-item[data-cg-pick="${cid2}"]`);
  await page.waitForTimeout(250);
  const delLabel2 = await page.evaluate(() =>
    (document.getElementById('cgDelete') || {}).textContent || '');
  ok(/刪除/.test(delLabel2) && !/移除/.test(delLabel2),
    '自訂組的刪除鈕寫「刪除這一組」（是永久刪除）', `「${delLabel2}」`);

  await page.click('#cgDelete');
  await page.waitForTimeout(400);
  const afterDel2 = await page.evaluate(() => {
    const btns = [].slice.call(document.querySelectorAll('#modeGroup .mode-btn'));
    const st = window.SA && window.SA.state;
    return {
      names: btns.map((b) => String(b.textContent || '').trim()),
      ids: btns.map((b) => b.dataset.modeId || '(cfg)'),
      active: (btns.filter((b) => b.classList.contains('active'))[0] || {}).dataset
        ? btns.filter((b) => b.classList.contains('active'))[0].dataset.modeId : null,
      modeId: st ? st.modeId : null,
    };
  });
  ok(afterDel2.names.indexOf('我的短線') < 0, '自訂組已刪除', afterDel2.names.join(','));
  /* 刪掉正在套用的那一組 → 必須退回一組，不能留下「沒高亮但圖層還是舊的」 */
  ok(afterDel2.modeId && afterDel2.modeId.indexOf('cg_') !== 0,
    '刪掉套用中的組之後退回一個出廠模式（不留半套狀態）',
    `modeId=${afterDel2.modeId}`);
  ok(afterDel2.modeId === afterDel2.active,
    'state.modeId 與按鈕高亮一致',
    `state=${afterDel2.modeId} 高亮=${afterDel2.active}`);

  /* ══════════ H. 邊界 ══════════ */
  console.log('\nH. 邊界 — 空名字、壞資料、Esc');

  await page.evaluate(() => {
    const c = document.getElementById('cgClose');
    if (c) c.click();
  });
  await page.waitForTimeout(220);
  await page.click('#modeGroup .mode-btn-cfg');
  await page.waitForTimeout(300);
  await page.click('#cgNew');
  await page.waitForTimeout(220);
  await page.fill('#cgName', '');
  await page.click('#cgSave');
  await page.waitForTimeout(300);
  const emptyName = await page.evaluate(() => ({
    bad: document.getElementById('cgName').classList.contains('is-bad'),
    hint: (document.getElementById('cgHint') || {}).textContent || '',
    stillOpen: !(document.getElementById('cgModal') || {}).hidden,
    count: document.querySelectorAll('#modeGroup .mode-btn').length,
  }));
  ok(emptyName.bad === true, '空名字按儲存 → 輸入框標紅');
  ok(/請先給/.test(emptyName.hint), '空名字給出明確提示', `「${emptyName.hint}」`);
  ok(emptyName.stillOpen === true, '空名字時對話框不關（資料沒丟）');

  /* Esc 關閉 */
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  const escClosed = await page.evaluate(() =>
    (document.getElementById('cgModal') || {}).hidden);
  ok(escClosed === true, 'Esc 關閉編輯器');

  /* 壞資料：直接塞一份半殘的 preset，載入後必須整組丟棄 */
  await page.evaluate(() => {
    try {
      window.localStorage.setItem('sa.chartGroups.v1', JSON.stringify({
        version: 1, hidden: [], order: [],
        custom: [{ id: 'cg_broken', name: '壞的', preset: { ma: true } }],
      }));
    } catch (e) {}
  });
  await openTech(page);
  const broken = await page.evaluate(() => {
    const btns = [].slice.call(document.querySelectorAll('#modeGroup .mode-btn'));
    return {
      names: btns.map((b) => String(b.textContent || '').trim()),
      count: btns.length,
      ls: (() => { try { return window.localStorage.getItem('sa.chartGroups.v1'); } catch (e) { return null; } })(),
    };
  });
  ok(broken.names.indexOf('壞的') < 0,
    '缺鍵的 preset 被整組丟棄（不會套用一半圖層）',
    broken.names.join(','));
  ok(broken.count === 5, '壞資料時退回出廠四模式 + 自訂…', `實得 ${broken.count}`);

  /* 清乾淨，避免影響其他測試 */
  await resetGroups(page);

  ok(pageErrors.length === 0,
    '整個過程沒有 console / page 錯誤',
    pageErrors.slice(0, 3).join(' | ') || 'clean');

  /* ══════════ I. 手機 ══════════ */
  console.log('\nI. 手機（390px）— 對話框可用、不溢出、不動原有版面');

  const mp = await browser.newPage();
  const mErrors = [];
  mp.on('pageerror', (e) => mErrors.push(e.message));
  await mp.setViewportSize({ width: 390, height: 844 });
  await openTech(mp);
  await mp.evaluate(() => {
    try { window.localStorage.removeItem('sa.chartGroups.v1'); } catch (e) {}
    const c = document.getElementById('tab-tech');
    if (c) c.click();
  });
  await mp.waitForTimeout(500);

  await mp.evaluate(() => {
    /* 手機上模式列在摺疊區裡，直接觸發入口即可 */
    const cfg = document.querySelector('#modeGroup .mode-btn-cfg');
    if (cfg) cfg.click();
  });
  await mp.waitForTimeout(400);
  const mob = await mp.evaluate(() => {
    const m = document.getElementById('cgModal');
    const d = document.querySelector('.cg-dialog');
    const doc = document.documentElement;
    const r = d ? d.getBoundingClientRect() : null;
    return {
      open: m && !m.hidden,
      dialogW: r ? Math.round(r.width) : -1,
      winW: doc.clientWidth,
      overflowX: doc.scrollWidth > doc.clientWidth + 1,
      layers: document.querySelectorAll('#cgLayers input[data-cg-layer]').length,
      cols: (() => {
        const cs = document.querySelector('.cg-layers');
        return cs ? getComputedStyle(cs).gridTemplateColumns.split(' ').length : -1;
      })(),
    };
  });
  ok(mob.open === true, '手機也能開啟編輯器');
  ok(mob.dialogW > 0 && mob.dialogW <= mob.winW,
    '對話框不超出螢幕寬度', `對話框 ${mob.dialogW} / 視窗 ${mob.winW}`);
  ok(mob.overflowX === false, '手機無水平溢出');
  ok(mob.layers === 12, '手機也有 12 個圖層勾選', `實得 ${mob.layers}`);
  ok(mob.cols === 1, '手機上圖層勾選排成單欄', `實得 ${mob.cols} 欄`);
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
