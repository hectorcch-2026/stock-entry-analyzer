/**
 * 副圖技術指標 E2E（WB-20261210-01 · Phase 1 / P0）
 *
 * 驗的不是「按鈕存在」，而是五件會靜默失敗的事：
 *   ① 加了之後**畫面真的多了東西**（canvas 有寬高、不是 0）
 *   ② X 軸與主圖**逐像素對齊**（副圖自己算座標就會慢慢錯開）
 *   ③ 主圖**不會被副圖擠掉**（實測過 3 層時主圖變 0px，console 乾淨）
 *   ④ 重新載入後配置還在（localStorage 沒寫成功）
 *   ⑤ 手機上限 2 層、桌機 3 層（寫死一處就會不一致）
 *
 * 用法：node tests/e2e-chart-sub.cjs（預設 127.0.0.1:5177）
 *
 * ── 為什麼預設埠從 5610 改成 5177 ───────────────────────────
 *   原本寫 `process.env.PORT || 5610`，而 5610 不在
 *   `scripts/run-e2e-suite.cjs` 的 PORTS 清單裡 —— 跑手不會為它開伺服器，
 *   而 runOne() 傳給子進程的是原樣的 process.env（沒有注入 PORT）。
 *   結果是這一支**永遠**以 ERR_CONNECTION_REFUSED 失敗，
 *   看起來像「測試壞了」，實際上只是少一台伺服器。
 *   而且它掛在 Gate 4 的清單裡，會讓整個 Gate 4 紅掉 ——
 *   一紅就會有人去註解掉它，於是又回到「掛了名字但從來沒被跑到」。
 *   5177 是本專案 e2e 的共用約定埠，PIN 在 PORTS 內，必定有伺服器。
 */
'use strict';

const { chromium } = require('playwright');

const PORT = Number(process.env.PORT || 5177);
const BASE = process.env.BASE || ('http://127.0.0.1:' + PORT);

let pass = 0, fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}
function section(t) { console.log('\n' + t); }

const NARROW = 820;

/** 手機要先切到「技術」分頁，否則 #panel-tech 是 display:none（量到 0 是正常的） */
async function ensureTechTab(page, width) {
  if (width > NARROW) return;
  const tab = await page.$('#tab-tech');
  if (tab) { await tab.click(); await page.waitForTimeout(900); }
}

async function openDetail(browser, width, height) {
  const ctx = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width, height: height || 900 },
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('console: ' + m.text().slice(0, 160));
  });
  await page.goto(BASE + '/#/detail/NVDA', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForSelector('#mainNav', { timeout: 60000 });
  await page.waitForTimeout(6000);
  await ensureTechTab(page, width);
  return { ctx, page, errors };
}

/** 清掉副圖配置後重新載入，回到「出廠狀態」 */
async function resetSub(page, width) {
  await page.evaluate(() => {
    try { window.localStorage.removeItem('sa.chart.subcharts'); } catch (e) { /* ignore */ }
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#mainNav', { timeout: 60000 });
  await page.waitForTimeout(5000);
  await ensureTechTab(page, width);
}

async function clickAdd(page, key) {
  await page.evaluate((k) => {
    const btn = document.querySelector('[data-sub-add="' + k + '"]');
    if (btn) btn.click();
  }, key);
  await page.waitForTimeout(450);
}

(async () => {
  const browser = await chromium.launch();

  /* ==================== A. 出廠狀態 ==================== */
  section('A. 出廠狀態 — 沒有副圖時版面與原本完全一致');
  {
    const { ctx, page, errors } = await openDetail(browser, 1440);
    await resetSub(page, 1440);

    const st = await page.evaluate(() => {
      const host = document.getElementById('subChartStack');
      const bar = document.getElementById('subChartBar');
      const cv = document.getElementById('priceChart');
      return {
        hostExists: !!host,
        hostHidden: host ? host.hidden : null,
        layers: host ? host.querySelectorAll('.sub-layer').length : -1,
        hostH: host ? Math.round(host.getBoundingClientRect().height) : -1,
        barVisible: bar ? bar.getBoundingClientRect().width > 0 : false,
        mainH: cv ? cv.clientHeight : 0,
        moduleLoaded: typeof window.ChartSub,
      };
    });
    ok('chart-sub.js 已載入（window.ChartSub 是物件）', st.moduleLoaded === 'object', st.moduleLoaded);
    ok('#subChartStack 存在', st.hostExists === true);
    ok('出廠時 #subChartStack 是 hidden', st.hostHidden === true);
    ok('出廠時沒有任何副圖層', st.layers === 0, String(st.layers));
    ok('出廠時副圖區高度為 0（不佔位）', st.hostH === 0, st.hostH + 'px');
    ok('主圖有高度（載入後不是 0）', st.mainH > 100, st.mainH + 'px');
    ok('快速晶片列可見', st.barVisible === true);

    /* 5 個「快捷」晶片（3 顆常用 + 更多） */
    const chipCount = await page.evaluate(
      () => document.querySelectorAll('#subChartBar [data-sub-add]').length);
    ok('晶片列有 3 顆常用指標', chipCount === 3, String(chipCount));
    ok('沒有 console / page 錯誤', errors.length === 0, errors.slice(0, 2).join(' | '));

    await ctx.close();
  }

  /* ==================== B. 加入 / 繪製 ==================== */
  section('B. 加入副圖 — canvas 真的有寬高、有畫出線');
  {
    const { ctx, page, errors } = await openDetail(browser, 1440);
    await resetSub(page, 1440);

    await clickAdd(page, 'MACD');
    const r = await page.evaluate(() => {
      const host = document.getElementById('subChartStack');
      const cv = host.querySelector('.sub-canvas');
      const main = document.getElementById('priceChart');
      const info = window.ChartSub.Stack.debugInfo();
      return {
        layers: host.querySelectorAll('.sub-layer').length,
        hidden: host.hidden,
        cvW: cv ? cv.clientWidth : 0,
        cvH: cv ? cv.clientHeight : 0,
        mainW: main ? main.clientWidth : 0,
        mainH: main ? main.clientHeight : 0,
        info: info,
        valText: (host.querySelector('[data-sub-val]') || {}).textContent,
        ls: (function () { try { return window.localStorage.getItem('sa.chart.subcharts'); } catch (e) { return null; } })(),
      };
    });

    ok('加入後有 1 層', r.layers === 1, String(r.layers));
    ok('加入後 #subChartStack 不再 hidden', r.hidden === false);
    ok('副圖 canvas 寬度 > 0', r.cvW > 0, r.cvW + 'px');
    ok('副圖 canvas 高度 >= 44（不會塌掉）', r.cvH >= 44, r.cvH + 'px');
    /*
     * X 軸對齊的具體斷言：副圖寬度必須等於主圖寬度。
     * 兩者都是「padL + plotW + padR」，用同一組 geom 算出來，
     * 所以只要相等就代表共用同一個座標系。若副圖自己算，
     * 會在縮放後慢慢偏掉 —— 這一條就是那個 bug 的守門員。
     */
    ok('副圖寬度與主圖寬度一致（X 軸共用同一座標系）',
      r.cvW === r.mainW, `副圖 ${r.cvW} / 主圖 ${r.mainW}`);

    ok('MACD 算出 2 條線（DIF / DEA）',
      r.info.length === 1 && r.info[0].lines === 2,
      r.info.length ? String(r.info[0].lines) : 'no info');
    ok('值域有算出（lo/hi 不是 null）',
      r.info.length === 1 && r.info[0].lo != null && r.info[0].hi != null,
      r.info.length ? r.info[0].lo + '..' + r.info[0].hi : 'none');
    ok('值域 lo < hi', r.info.length === 1 && r.info[0].lo < r.info[0].hi);
    ok('標題列顯示即時數值（不是「—」）',
      !!r.valText && r.valText !== '—' && r.valText.indexOf('DIF') >= 0, r.valText);
    ok('設定已寫進 localStorage', !!r.ls && r.ls.indexOf('MACD') >= 0,
      r.ls ? r.ls.slice(0, 60) : 'null');
    ok('沒有 console / page 錯誤', errors.length === 0, errors.slice(0, 2).join(' | '));

    await ctx.close();
  }

  /* ==================== C. 主圖不被擠掉（真實缺陷的守門員） ==================== */
  section('C. 加到 3 層，主圖仍然有高度（實測過會變 0px 的那個 bug）');
  {
    const { ctx, page } = await openDetail(browser, 1440);
    await resetSub(page, 1440);

    const before = await page.evaluate(
      () => document.getElementById('priceChart').clientHeight);

    await clickAdd(page, 'MACD');
    await clickAdd(page, 'RSI');
    await clickAdd(page, 'KDJ');

    const r = await page.evaluate(() => {
      const host = document.getElementById('subChartStack');
      const main = document.getElementById('priceChart');
      return {
        layers: host.querySelectorAll('.sub-layer').length,
        mainH: main.clientHeight,
        stackH: Math.round(host.getBoundingClientRect().height),
        docW: document.documentElement.scrollWidth,
        winW: window.innerWidth,
      };
    });

    ok('三層都開起來', r.layers === 3, String(r.layers));
    /*
     * 這是本次最關鍵的一條。
     * 修之前實測：3 層 → 主圖 clientHeight = 0（整張 K 線圖消失，
     * console 完全乾淨）。150px 是 CSS 的 min-height，也是
     * 「還能看出陰陽燭形狀」的下限。
     */
    ok('主圖高度 >= 150px（不會被副圖吃掉）', r.mainH >= 150,
      `${before}px → ${r.mainH}px（3 層）`);
    ok('主圖高度不為 0', r.mainH > 0, r.mainH + 'px');
    ok('副圖區真的佔了高度', r.stackH > 100, r.stackH + 'px');
    ok('沒有水平溢出', r.docW <= r.winW + 1, `doc ${r.docW} / win ${r.winW}`);

    await ctx.close();
  }

  /* ==================== D. 上限：桌機 3 / 手機 2 ==================== */
  section('D. 層數上限（桌機 3、手機 2）');
  {
    const { ctx, page } = await openDetail(browser, 1440);
    await resetSub(page, 1440);
    await clickAdd(page, 'MACD');
    await clickAdd(page, 'RSI');
    await clickAdd(page, 'KDJ');
    /* 第 4 個（從「更多」選單挑 OBV）不該成功 */
    await page.evaluate(() => {
      const more = document.getElementById('subMore');
      if (more) more.click();
    });
    await page.waitForTimeout(400);
    const hasMenu = await page.evaluate(() => !!document.getElementById('subMenu'));
    ok('「更多」選單開得起來', hasMenu === true);
    await page.evaluate(() => {
      const item = document.querySelector('#subMenu [data-sub-add="OBV"]');
      if (item) item.click();
    });
    await page.waitForTimeout(500);
    const after4 = await page.evaluate(() => ({
      layers: document.getElementById('subChartStack').querySelectorAll('.sub-layer').length,
      keys: window.ChartSub.Stack.activeKeys(),
    }));
    ok('桌機加第 4 層被擋下（仍為 3 層）', after4.layers === 3,
      after4.layers + ' 層：' + after4.keys.join(','));
    ok('OBV 沒被加入', after4.keys.indexOf('OBV') < 0, after4.keys.join(','));
    await ctx.close();
  }

  {
    const { ctx, page } = await openDetail(browser, 390, 844);
    await resetSub(page, 390);
    ok('手機 maxLayers() 回 2',
      (await page.evaluate(() => window.ChartSub.maxLayers())) === 2);

    await clickAdd(page, 'MACD');
    await clickAdd(page, 'RSI');
    await clickAdd(page, 'KDJ');
    const r = await page.evaluate(() => {
      const host = document.getElementById('subChartStack');
      return {
        layers: host.querySelectorAll('.sub-layer').length,
        keys: window.ChartSub.Stack.activeKeys(),
        docW: document.documentElement.scrollWidth,
        winW: window.innerWidth,
      };
    });
    ok('手機最多 2 層（第 3 個被擋）', r.layers === 2, r.layers + ' 層：' + r.keys.join(','));
    ok('手機沒有水平溢出', r.docW <= r.winW + 1, `doc ${r.docW} / win ${r.winW}`);
    await ctx.close();
  }

  /* ==================== E. 持久化 ==================== */
  section('E. 重新載入後配置還在');
  {
    const { ctx, page } = await openDetail(browser, 1440);
    await resetSub(page, 1440);
    await clickAdd(page, 'RSI');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#mainNav', { timeout: 60000 });
    await page.waitForTimeout(5500);

    const r = await page.evaluate(() => {
      const host = document.getElementById('subChartStack');
      const cv = host.querySelector('.sub-canvas');
      return {
        layers: host.querySelectorAll('.sub-layer').length,
        keys: window.ChartSub.Stack.activeKeys(),
        cvW: cv ? cv.clientWidth : 0,
        cvH: cv ? cv.clientHeight : 0,
        hidden: host.hidden,
      };
    });
    ok('重新載入後仍有 1 層', r.layers === 1, String(r.layers));
    ok('而且是原本那個指標（RSI）', r.keys.join(',') === 'RSI', r.keys.join(','));
    ok('重新載入後 canvas 仍有寬高（不是空殼）',
      r.cvW > 0 && r.cvH >= 44, `${r.cvW}×${r.cvH}`);
    ok('重新載入後不是 hidden', r.hidden === false);
    await ctx.close();
  }

  /* ==================== F. 關閉 / 調序 ==================== */
  section('F. 關閉與上下調序');
  {
    const { ctx, page, errors } = await openDetail(browser, 1440);
    await resetSub(page, 1440);
    await clickAdd(page, 'MACD');
    await clickAdd(page, 'RSI');

    const order0 = await page.evaluate(() => window.ChartSub.Stack.activeKeys());
    ok('初始順序 MACD,RSI', order0.join(',') === 'MACD,RSI', order0.join(','));

    /* 把第二層上移 */
    await page.evaluate(() => {
      const btn = document.querySelector('[data-sub-act="up"][data-sub-idx="1"]');
      if (btn) btn.click();
    });
    await page.waitForTimeout(450);
    const order1 = await page.evaluate(() => window.ChartSub.Stack.activeKeys());
    ok('上移後順序變成 RSI,MACD', order1.join(',') === 'RSI,MACD', order1.join(','));

    /* 關掉第一層 */
    await page.evaluate(() => {
      const btn = document.querySelector('[data-sub-act="close"][data-sub-idx="0"]');
      if (btn) btn.click();
    });
    await page.waitForTimeout(450);
    const afterClose = await page.evaluate(() => ({
      keys: window.ChartSub.Stack.activeKeys(),
      layers: document.getElementById('subChartStack').querySelectorAll('.sub-layer').length,
    }));
    ok('關掉第一層後只剩 MACD', afterClose.keys.join(',') === 'MACD', afterClose.keys.join(','));
    ok('DOM 層數同步（1 層）', afterClose.layers === 1, String(afterClose.layers));

    /* 全關 → 回到 hidden */
    await page.evaluate(() => {
      const btn = document.querySelector('[data-sub-act="close"][data-sub-idx="0"]');
      if (btn) btn.click();
    });
    await page.waitForTimeout(450);
    const empty = await page.evaluate(() => {
      const host = document.getElementById('subChartStack');
      return {
        hidden: host.hidden,
        layers: host.querySelectorAll('.sub-layer').length,
        h: Math.round(host.getBoundingClientRect().height),
      };
    });
    ok('全部關閉後回到 hidden（不佔位）', empty.hidden === true);
    ok('全部關閉後高度回到 0', empty.h === 0, empty.h + 'px');
    ok('過程中沒有 console / page 錯誤', errors.length === 0, errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  /* ==================== G. 參數編輯 ==================== */
  section('G. 參數編輯（⚙ 就地展開，改完真的重算）');
  {
    const { ctx, page } = await openDetail(browser, 1440);
    await resetSub(page, 1440);
    await clickAdd(page, 'RSI');

    const before = await page.evaluate(() => {
      const cs = window.ChartSub.Stack.debugInfo();
      return cs.length ? { lo: cs[0].lo, hi: cs[0].hi } : null;
    });

    await page.evaluate(() => {
      const btn = document.querySelector('[data-sub-act="params"][data-sub-idx="0"]');
      if (btn) btn.click();
    });
    await page.waitForTimeout(400);

    const editor = await page.evaluate(() => {
      const box = document.querySelector('.sub-params');
      if (!box) return null;
      const inp = box.querySelector('[data-sub-pkey="period"]');
      return { inputs: box.querySelectorAll('[data-sub-pkey]').length, period: inp ? inp.value : null };
    });
    ok('參數編輯器展開', !!editor);
    ok('RSI 有一個參數（period）', editor && editor.inputs === 1,
      editor ? String(editor.inputs) : 'no editor');
    ok('參數預設值 14', editor && editor.period === '14', editor ? editor.period : '—');

    /* 改成 5 並套用 → 值域應該改變 */
    await page.evaluate(() => {
      const inp = document.querySelector('.sub-params [data-sub-pkey="period"]');
      if (inp) inp.value = '5';
      const apply = document.querySelector('.sub-param-apply');
      if (apply) apply.click();
    });
    await page.waitForTimeout(600);

    const after = await page.evaluate(() => {
      const ls = (function () { try { return window.localStorage.getItem('sa.chart.subcharts'); } catch (e) { return null; } })();
      const cs = window.ChartSub.Stack.debugInfo();
      return {
        params: ls ? JSON.parse(ls).layers[0].params : null,
        lo: cs.length ? cs[0].lo : null,
        hi: cs.length ? cs[0].hi : null,
        editorGone: !document.querySelector('.sub-params'),
      };
    });
    ok('參數已寫進 localStorage（period=5）',
      after.params && after.params.period === 5,
      after.params ? JSON.stringify(after.params) : 'null');
    ok('套用後編輯器收起', after.editorGone === true);
    ok('改參數後值域有變化（真的有重算）',
      before && after && (before.lo !== after.lo || before.hi !== after.hi),
      before ? `舊 ${before.lo.toFixed(2)}..${before.hi.toFixed(2)} → 新 ${after.lo.toFixed(2)}..${after.hi.toFixed(2)}` : 'no before');
    await ctx.close();
  }

  /* ==================== H. 壞資料容錯 ==================== */
  section('H. localStorage 壞資料整筆丟棄');
  {
    const { ctx, page } = await openDetail(browser, 1440);
    await page.evaluate(() => {
      try {
        window.localStorage.setItem('sa.chart.subcharts', JSON.stringify({
          layers: [
            { key: 'MACD', params: { fast: 12, slow: 26, signal: 9 } },
            { key: 'NOT_A_REAL_INDICATOR' },
            { key: 'RSI' },
            { key: 'RSI' },              /* 重複 */
            null,
            { key: 'KDJ' },
          ],
        }));
      } catch (e) { /* ignore */ }
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#mainNav', { timeout: 60000 });
    await page.waitForTimeout(5500);

    const r = await page.evaluate(() => ({
      layers: document.getElementById('subChartStack').querySelectorAll('.sub-layer').length,
      keys: window.ChartSub.Stack.activeKeys(),
      cap: window.ChartSub.maxLayers(),
    }));
    ok('不存在的指標被過濾掉', r.keys.indexOf('NOT_A_REAL_INDICATOR') < 0, r.keys.join(','));
    ok('重複指標只留一份', r.keys.filter((k) => k === 'RSI').length <= 1, r.keys.join(','));
    ok('null 層被跳過', r.layers === r.keys.length, `${r.layers} 層 / ${r.keys.length} 鍵`);
    ok('層數不超過上限', r.layers <= r.cap, `${r.layers} <= ${r.cap}`);

    /* 完全無法解析的字串 */
    await page.evaluate(() => {
      try { window.localStorage.setItem('sa.chart.subcharts', '{{{ not json'); } catch (e) { /* ignore */ }
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#mainNav', { timeout: 60000 });
    await page.waitForTimeout(5000);
    const r2 = await page.evaluate(() => ({
      layers: document.getElementById('subChartStack').querySelectorAll('.sub-layer').length,
      hidden: document.getElementById('subChartStack').hidden,
    }));
    ok('無法解析的 JSON → 退回出廠狀態（0 層）', r2.layers === 0, String(r2.layers));
    ok('退回出廠後仍是 hidden', r2.hidden === true);
    await ctx.close();
  }

  /* ==================== I. 跨指標 ==================== */
  section('I. 七個指標都能開、都能算出數字');
  {
    const { ctx, page } = await openDetail(browser, 1440);
    const keys = ['VOL', 'TURN', 'OBV', 'BIAS'];
    for (const k of keys) {
      await resetSub(page, 1440);
      await page.evaluate((key) => {
        const more = document.getElementById('subMore');
        if (more) more.click();
      }, k);
      await page.waitForTimeout(350);
      await page.evaluate((key) => {
        const item = document.querySelector('#subMenu [data-sub-add="' + key + '"]');
        if (item) item.click();
      }, k);
      await page.waitForTimeout(600);

      const r = await page.evaluate(() => {
        const host = document.getElementById('subChartStack');
        const cv = host.querySelector('.sub-canvas');
        const info = window.ChartSub.Stack.debugInfo();
        return {
          layers: host.querySelectorAll('.sub-layer').length,
          cvH: cv ? cv.clientHeight : 0,
          lo: info.length ? info[0].lo : null,
          hi: info.length ? info[0].hi : null,
          val: (host.querySelector('[data-sub-val]') || {}).textContent,
        };
      });
      ok(`「更多」可開 ${k}`, r.layers === 1, String(r.layers));
      ok(`${k} canvas 有高度`, r.cvH >= 44, r.cvH + 'px');
      ok(`${k} 值域有效（lo < hi）`, r.lo != null && r.hi != null && r.lo < r.hi,
        `${r.lo} < ${r.hi}`);
      ok(`${k} 標題列有數值`, !!r.val && r.val !== '—', String(r.val).slice(0, 40));
    }
    await ctx.close();
  }

  /* ==================== J. 手機版面 ==================== */
  section('J. 手機（390px）— 副圖可用、不溢出');
  {
    const { ctx, page, errors } = await openDetail(browser, 390, 844);
    await resetSub(page, 390);
    await clickAdd(page, 'MACD');

    const r = await page.evaluate(() => {
      const host = document.getElementById('subChartStack');
      const cv = host.querySelector('.sub-canvas');
      const board = cv.getBoundingClientRect();
      return {
        layers: host.querySelectorAll('.sub-layer').length,
        cvW: cv.clientWidth,
        cvH: cv.clientHeight,
        docW: document.documentElement.scrollWidth,
        winW: window.innerWidth,
        rightOverflow: Math.round(board.right - window.innerWidth),
        mainH: document.getElementById('priceChart').clientHeight,
      };
    });
    ok('手機可加入副圖', r.layers === 1, String(r.layers));
    ok('手機副圖有寬高', r.cvW > 0 && r.cvH >= 44, `${r.cvW}×${r.cvH}`);
    ok('手機沒有水平溢出', r.docW <= r.winW + 1, `doc ${r.docW} / win ${r.winW}`);
    ok('副圖右緣沒有超出視窗', r.rightOverflow <= 1, r.rightOverflow + 'px');
    ok('手機主圖仍有高度', r.mainH > 100, r.mainH + 'px');
    ok('手機沒有 console / page 錯誤', errors.length === 0, errors.slice(0, 2).join(' | '));
    await ctx.close();
  }

  await browser.close();

  console.log('\n' + '─'.repeat(64));
  console.log(`結果：${pass} passed / ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('執行失敗：', e && e.message);
  process.exit(1);
});
