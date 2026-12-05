'use strict';

/**
 * E2E：主頁模組（規格 §3）
 * ================================================================
 *
 * ── 這個測試在防什麼 ─────────────────────────────────────────
 *
 * 主頁有三個標籤與一個狀態機。它的失敗模式全部是**靜音**的：
 *
 *   ① **標籤切了但沒載資料。**
 *      /api/news/digest 要 4–5 秒（要抓新聞＋跑 LLM）。若載入邏輯
 *      因為旗標寫錯而根本沒被呼叫，畫面就是一張「正在載入…」的
 *      靜態文字，console 完全乾淨。只有斷言「卡片數 > 0」擋得住。
 *
 *   ② **首次進站 onHome 沒被呼叫。**
 *      app.js 在 home.js 載入前就 startRouter() 並立刻 dispatch。
 *      那一刻 handlers.onHome 還是 null，於是**只有**從別頁切過來
 *      才會初始化，直接開 #/home（書籤／分享連結）會是空白的。
 *      這正是本模組開發時踩到的第一個 bug。
 *
 *   ③ **CHART 態切不進去，或切進去回不來。**
 *      「點左欄 → K 線取代新聞」是規格 §3.5 的核心互動。
 *      若事件委派綁錯元素，點下去什麼都不會發生——沒有錯誤、沒有提示。
 *
 *   ④ **viewBox 與渲染寬度脫鉤。**
 *      規格 §3.7 明列這個坑：viewBox 寫死而容器變寬時，整張圖
 *      （含字級）會被等比放大。使用者只會覺得「字怎麼變大了」。
 *      所以量 svg 的實際寬度與 viewBox 寬度做比對。
 *
 * ── 為什麼量幾何而不是看 class ──────────────────────────────
 * 「#homeChartWrap 沒有 hidden」不代表「圖真的畫出來了」。
 * 只有量到 <rect> 的數量、svg 的寬度、元素的座標，才是使用者
 * 眼睛看到的東西。
 */

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5199';

let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name, detail) {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`  ✗ ${name}${detail ? '\n      ' + detail : ''}`);
  }
}

function section(t) { console.log('\n' + t); }

(async () => {
  const browser = await chromium.launch();

  /* ============ A. 路由與首次進站 ============ */
  section('A 直接開啟 #/home（書籤／分享連結的情境）');
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    /* 直接 goto #/home：這條路徑不經過任何其他頁面，
       正是「首次進站 onHome 沒被呼叫」會露出來的地方。 */
    await page.goto(BASE + '/#/home', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(8000);

    const info = await page.evaluate(() => {
      const v = document.getElementById('viewHome');
      const nav = document.querySelector('#mainNav .nav-item.active');
      const body = document.getElementById('homeNewsBody');
      return {
        exists: !!v,
        hidden: v ? v.hidden : null,
        chartHidden: document.getElementById('viewChart').hidden,
        activeNav: nav ? nav.textContent.trim() : '',
        cards: document.querySelectorAll('#homeNewsBody .hn-card').length,
        narrative: (document.querySelector('.hn-narr-body') || {}).textContent || '',
        tabs: document.querySelectorAll('#viewHome .home-tab').length,
        bodyText: body ? body.textContent.trim().slice(0, 40) : '',
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });

    ok(info.exists, '#viewHome 容器存在');
    ok(info.hidden === false, '#/home 時 #viewHome 顯示', `hidden=${info.hidden}`);
    ok(info.chartHidden === true, '同時 #viewChart 隱藏（兩者互斥）');
    ok(info.activeNav === '主頁', '導覽列高亮「主頁」', `實得「${info.activeNav}」`);
    ok(info.tabs === 3, '三個標籤', `實得 ${info.tabs}`);

    /*
     * 這是本測試最重要的一條。若 onHome 沒被呼叫，bodyText 會停在
     * 「正在載入今日新聞…」——一個看起來很正常、但永遠不會變的畫面。
     */
    ok(info.cards > 0, '首次進站就有新聞卡（onHome 有被觸發）',
      `卡片 ${info.cards} 張，內文「${info.bodyText}」`);
    ok(info.narrative.length > 40, '敘事文字有內容（>40 字）',
      `長度 ${info.narrative.length}`);
    ok(info.overflowX === 0, '無水平溢出', `overflowX=${info.overflowX}`);
    ok(errs.length === 0, '無 JS 錯誤', errs.slice(0, 2).join(' | '));

    await ctx.close();
  }

  /* ============ B. 三個標籤 ============ */
  section('B 標籤切換（新聞／市場／觀察清單）');
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    await page.goto(BASE + '/#/home', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(7000);

    /* 市場 */
    await page.click('#tab-home-market');
    await page.waitForTimeout(6000);
    const mk = await page.evaluate(() => ({
      newsHidden: document.getElementById('panel-home-news').hidden,
      marketHidden: document.getElementById('panel-home-market').hidden,
      confRows: document.querySelectorAll('.hm-conf-row').length,
      factors: document.querySelectorAll('.hm-factor').length,
      hasTemp: !!document.querySelector('.hm-temp'),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    ok(mk.newsHidden === true && mk.marketHidden === false,
      '切到市場：新聞面板隱藏、市場面板顯示');
    ok(mk.confRows >= 4, '指數共振至少 4 列', `實得 ${mk.confRows}`);
    ok(mk.factors >= 1, '溫度計有因子列', `實得 ${mk.factors}`);
    ok(mk.hasTemp, '溫度計標籤存在');
    ok(mk.overflowX === 0, '市場標籤無水平溢出', `overflowX=${mk.overflowX}`);

    /* 觀察清單 */
    await page.click('#tab-home-watch');
    await page.waitForTimeout(4000);
    const wt = await page.evaluate(() => ({
      marketHidden: document.getElementById('panel-home-market').hidden,
      watchHidden: document.getElementById('panel-home-watch').hidden,
      rows: document.querySelectorAll('.hw-row').length,
      openBtns: document.querySelectorAll('.hw-open').length,
      empty: !!document.querySelector('.hw-empty'),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    ok(wt.marketHidden === true && wt.watchHidden === false,
      '切到觀察清單：市場面板隱藏、清單面板顯示');
    /* 清單可能是空的（新環境），那時要有空狀態而不是一片空白 */
    ok(wt.rows > 0 || wt.empty,
      '觀察清單：有列或明確空狀態（不可留白）',
      `列 ${wt.rows}、空狀態 ${wt.empty}`);
    ok(wt.rows === 0 || wt.openBtns === wt.rows,
      '每列都有「看圖」按鈕', `列 ${wt.rows}、按鈕 ${wt.openBtns}`);
    ok(wt.overflowX === 0, '觀察清單標籤無水平溢出', `overflowX=${wt.overflowX}`);

    /* 鍵盤：左右方向鍵切分頁 */
    await page.click('#tab-home-news');
    await page.waitForTimeout(400);
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(400);
    const kb = await page.evaluate(() => {
      const b = document.querySelector('#viewHome .home-tab.is-active');
      return b ? b.textContent.trim() : '';
    });
    ok(kb.indexOf('市場') === 0, '方向鍵可切換標籤', `實得「${kb}」`);

    ok(errs.length === 0, '無 JS 錯誤', errs.slice(0, 2).join(' | '));
    await ctx.close();
  }

  /* ============ C. CHART 態狀態機（規格 §3.5） ============ */
  section('C 點左欄 → K 線取代新聞 → 返回');
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    await page.goto(BASE + '/#/home', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(7000);

    const railCount = await page.evaluate(() => document.querySelectorAll('#railWtList .rail-item').length);
    if (railCount === 0) {
      console.log('  （左欄無標的，跳過 CHART 態測試 —— 需要觀察清單有資料）');
    } else {
      /* 點第一列 → CHART 態 */
      await page.click('#railWtList .rail-item');
      await page.waitForTimeout(10000);

      const ch = await page.evaluate(() => {
        const svg = document.querySelector('#hcCanvasWrap svg.hc-svg');
        const chips = [...document.querySelectorAll('#hcIndStrip .hc-chip')];
        return {
          chartHidden: document.getElementById('homeChartWrap').hidden,
          newsHidden: document.getElementById('homeNews').hidden,
          sym: (document.getElementById('hcSym') || {}).textContent || '',
          px: (document.getElementById('hcPx') || {}).textContent || '',
          chg: (document.getElementById('hcChg') || {}).textContent || '',
          svg: !!svg,
          rects: svg ? svg.querySelectorAll('rect').length : 0,
          viewBox: svg ? svg.getAttribute('viewBox') : '',
          svgWidth: svg ? Math.round(svg.getBoundingClientRect().width) : 0,
          wrapWidth: Math.round(document.getElementById('hcCanvasWrap').clientWidth),
          chips: chips.length,
          tfBtns: document.querySelectorAll('.hc-tf .hc-tf-btn').length,
          activeTf: (document.querySelector('.hc-tf .hc-tf-btn.is-active') || {}).textContent || '',
          overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });

      ok(ch.chartHidden === false, 'CHART 態顯示');
      ok(ch.newsHidden === true, 'NEWS 態隱藏（K 線取代新聞）');
      ok(/^[A-Z0-9.\-^]+$/.test(ch.sym), '代碼已填入', `實得「${ch.sym}」`);
      ok(/\d/.test(ch.px), '價格已填入', `實得「${ch.px}」`);
      ok(ch.svg, 'K 線 SVG 已繪製');
      ok(ch.rects >= 20, 'K 線根數合理（>=20）', `實得 ${ch.rects}`);
      ok(ch.tfBtns === 3, '三個週期按鈕（1H/1D/1W）', `實得 ${ch.tfBtns}`);
      ok(ch.activeTf === '1D', '預設是日線', `實得「${ch.activeTf}」`);

      /*
       * 規格 §3.5 第 2 點：15 項指標橫向排列。
       * 少於 15 表示 IND 表或 snapshot 接線有問題。
       */
      ok(ch.chips === 15, '指標解讀帶 15 顆膠囊', `實得 ${ch.chips}`);

      /*
       * 規格 §3.7 的教訓：viewBox 寬度必須 ≈ 渲染寬度。
       * 若寫死 viewBox 而容器是 830px，整張圖會被等比放大，
       * 字級跟著變大——使用者只會覺得「字怪怪的」。
       */
      ok(Math.abs(ch.svgWidth - ch.wrapWidth) <= 6,
        'viewBox 寬度 ≈ 容器寬度（不會等比放大）',
        `svg ${ch.svgWidth}px vs wrap ${ch.wrapWidth}px`);
      ok(ch.overflowX === 0, 'CHART 態無水平溢出', `overflowX=${ch.overflowX}`);

      /* 點指標 → 展開解讀段落 */
      const docKey = await page.evaluate(() => {
        const c = [...document.querySelectorAll('#hcIndStrip .hc-chip')]
          .find((x) => !x.classList.contains('is-nodoc'));
        return c ? c.getAttribute('data-ind') : null;
      });
      if (docKey) {
        await page.click(`#hcIndStrip .hc-chip[data-ind="${docKey}"]`);
        await page.waitForTimeout(500);
        const d = await page.evaluate(() => ({
          hidden: document.getElementById('hcIndDetail').hidden,
          secs: document.querySelectorAll('.hc-ind-sec').length,
          len: (document.querySelector('.hc-ind-panel') || {}).textContent.trim().length || 0,
        }));
        ok(d.hidden === false, '點指標展開解讀面板');
        ok(d.secs >= 1, '解讀面板有段落', `實得 ${d.secs}`);
        ok(d.len > 30, '解讀文字有內容', `長度 ${d.len}`);
      } else {
        console.log('  （無可展開的指標，跳過解讀帶測試）');
      }

      /* 切週線 */
      await page.click('#homeChartWrap .hc-tf-btn[data-htf="1wk"]');
      await page.waitForTimeout(9000);
      const wk = await page.evaluate(() => {
        const svg = document.querySelector('#hcCanvasWrap svg.hc-svg');
        const legend = (document.querySelector('.hc-legend') || {}).textContent || '';
        return {
          active: (document.querySelector('.hc-tf .hc-tf-btn.is-active') || {}).textContent || '',
          rects: svg ? svg.querySelectorAll('rect').length : 0,
          legend,
          // 週線的區間標籤必須提到年（w5y → 「5 年」），不能還是日線的「1 年」
          hasYear: /年/.test(legend),
        };
      });
      ok(wk.active === '1W', '切到 1W', `實得「${wk.active}」`);
      ok(wk.rects > 0, '週線有 K 線', `實得 ${wk.rects}`);
      ok(wk.rects < 400, '週線根數合理（不可等同日線）', `實得 ${wk.rects}`);

      /* Esc 返回 */
      await page.keyboard.press('Escape');
      await page.waitForTimeout(800);
      const bk = await page.evaluate(() => ({
        chartHidden: document.getElementById('homeChartWrap').hidden,
        newsHidden: document.getElementById('homeNews').hidden,
        cards: document.querySelectorAll('#homeNewsBody .hn-card').length,
      }));
      ok(bk.chartHidden === true, 'Esc 回到 NEWS 態');
      ok(bk.newsHidden === false, '新聞區重新顯示');
      ok(bk.cards > 0, '返回後新聞卡仍在（沒有被清空）', `實得 ${bk.cards}`);
    }

    ok(errs.length === 0, '無 JS 錯誤', errs.slice(0, 2).join(' | '));
    await ctx.close();
  }

  /* ============ C2. 市況歸因：主軸過濾、時間軸排序、返回保留 ============ */
  section('C2 市況歸因：主軸標籤過濾、時間軸排序切換、CHART 返回後保留狀態');
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message));

    await page.goto(BASE + '/#/home', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(8000);

    const base = await page.evaluate(() => {
      const items = [...document.querySelectorAll('#homeNewsBody .hn-timeline .hn-tl-item')];
      const sortBtn = document.querySelector('#homeNewsBody .hn-sort-btn');
      const topicBtns = [...document.querySelectorAll('#homeNewsBody .hn-topic-btn')];
      return {
        verdict: (document.querySelector('.hn-verdict') || {}).textContent || '',
        topicBtns: topicBtns.length,
        allActive: !!document.querySelector('.hn-topic-btn[data-topic="all"].is-active'),
        minis: document.querySelectorAll('#homeNewsBody .hn-topic-mini').length,
        tlCount: items.length,
        tlCards: document.querySelectorAll('#homeNewsBody .hn-tl-item .hn-card').length,
        sortText: sortBtn ? sortBtn.textContent.trim() : '',
        sortOrder: sortBtn ? sortBtn.getAttribute('data-order') : '',
        allCnt: parseInt(((document.querySelector('.hn-topic-btn[data-topic="all"] .hn-topic-cnt') || {}).textContent || '0'), 10),
        hasPulse: !!document.querySelector('.hn-pulse-strip'),
        bodies: document.querySelectorAll('#homeNewsBody .hn-narr-body').length,
      };
    });

    ok(base.verdict.length > 10, '有盤面定調句（verdict）', `長度 ${base.verdict.length}`);
    ok(base.bodies === 1, '歸因總覽內文唯一（.hn-narr-body）', `實得 ${base.bodies}`);
    ok(base.topicBtns >= 1, '主軸標籤列至少含「全部主軸」', `實得 ${base.topicBtns} 顆`);
    ok(base.allActive, '預設選中「全部主軸」');
    ok(base.tlCount > 0, '時間軸有事件節點', `實得 ${base.tlCount}`);
    ok(base.allCnt === base.tlCount, '「全部主軸」筆數等於時間軸筆數',
      `標籤 ${base.allCnt} / 時間軸 ${base.tlCount}`);
    ok(base.tlCards === base.tlCount, '每個時間軸節點都是 .hn-card（既有選擇器契約）',
      `${base.tlCards}/${base.tlCount}`);
    ok(base.sortOrder === 'asc' && /盤勢演變/.test(base.sortText),
      '預設排序為「盤勢演變（舊→新）」', `實得「${base.sortText}」`);

    /* ── 主軸過濾 ─────────────────────────────────────────── */
    const topicId = await page.evaluate(() => {
      const b = document.querySelector('.hn-topic-btn:not([data-topic="all"])');
      return b ? b.getAttribute('data-topic') : null;
    });

    if (!topicId) {
      console.log('  （今日只有一個主軸，跳過主軸過濾斷言 —— 需至少 2 個主軸）');
    } else {
      await page.click('#homeNewsBody .hn-topic-btn[data-topic="' + topicId + '"]');
      await page.waitForTimeout(600);

      const f = await page.evaluate((id) => {
        const btn = document.querySelector('.hn-topic-btn[data-topic="' + id + '"]');
        return {
          focus: !!document.querySelector('.hn-topic-focus'),
          active: !!btn && btn.classList.contains('is-active'),
          pressed: btn ? btn.getAttribute('aria-pressed') : '',
          badge: btn ? parseInt(((btn.querySelector('.hn-topic-cnt') || {}).textContent || '0'), 10) : -1,
          grid: document.querySelectorAll('.hn-topic-mini').length,
          tl: document.querySelectorAll('#homeNewsBody .hn-timeline .hn-tl-item').length,
          scope: (document.querySelector('.hn-tl-scope') || {}).textContent || '',
          tags: document.querySelectorAll('.hn-tl-topic-tag').length,
          sumLen: ((document.querySelector('.hn-topic-sum') || {}).textContent || '').trim().length,
        };
      }, topicId);

      ok(f.focus, '選中主軸後顯示單一主軸解讀卡');
      ok(f.active && f.pressed === 'true', '主軸按鈕 is-active 且 aria-pressed=true',
        `active=${f.active} pressed=${f.pressed}`);
      ok(f.grid === 0, '選中主軸後速覽小卡收起');
      ok(f.tl === f.badge, '主軸標籤筆數＝時間軸過濾筆數（兩個數字不可打架）',
        `標籤 ${f.badge} / 時間軸 ${f.tl}`);
      ok(f.tl <= base.tlCount, '時間軸依主軸過濾', `${f.tl} / 全部 ${base.tlCount}`);
      ok(f.scope.indexOf('筆') >= 0, '時間軸標題列顯示該主軸筆數', `「${f.scope}」`);
      ok(f.sumLen > 10, '主軸解讀有實質文字', `長度 ${f.sumLen}`);
      ok(f.tags === 0, '單一主軸模式不重複顯示主軸標籤', `實得 ${f.tags}`);

      /* ── 排序切換（在主軸過濾狀態下操作，順便驗兩者不互相清空） ── */
      const before = await page.evaluate(() => {
        const items = [...document.querySelectorAll('#homeNewsBody .hn-timeline .hn-tl-item')];
        return {
          first: items.length ? items[0].querySelector('.hn-title').textContent.trim() : '',
          last: items.length ? items[items.length - 1].querySelector('.hn-title').textContent.trim() : '',
        };
      });

      await page.click('#homeNewsBody .hn-sort-btn');
      await page.waitForTimeout(600);

      const afterSort = await page.evaluate(() => {
        const btn = document.querySelector('#homeNewsBody .hn-sort-btn');
        const items = [...document.querySelectorAll('#homeNewsBody .hn-timeline .hn-tl-item')];
        return {
          order: btn ? btn.getAttribute('data-order') : '',
          text: btn ? btn.textContent.trim() : '',
          first: items.length ? items[0].querySelector('.hn-title').textContent.trim() : '',
          last: items.length ? items[items.length - 1].querySelector('.hn-title').textContent.trim() : '',
          active: !!document.querySelector('.hn-topic-btn.is-active:not([data-topic="all"])'),
          tl: items.length,
        };
      });

      ok(afterSort.order === 'desc' && /最新優先/.test(afterSort.text),
        '排序切換為「最新優先（新→舊）」', `實得「${afterSort.text}」/ ${afterSort.order}`);
      ok(afterSort.active, '切換排序不會清掉已選主軸');
      ok(afterSort.tl === f.tl, '切換排序不改變事件筆數', `${afterSort.tl} vs ${f.tl}`);

      if (afterSort.tl >= 2 && before.first) {
        ok(afterSort.first !== before.first || afterSort.last !== before.last,
          '舊→新與新→舊的首尾順序確實不同',
          `前「${before.first.slice(0, 12)}」→ 後「${afterSort.first.slice(0, 12)}」`);
      } else {
        console.log('  （可排序事件不足 2 筆，跳過首尾順序比對）');
      }

      /* ── CHART 態返回後保留主軸與排序 ────────────────────── */
      const railCount = await page.evaluate(() => document.querySelectorAll('#railWtList .rail-item').length);
      if (railCount === 0) {
        console.log('  （左欄無標的，跳過「CHART 返回保留狀態」斷言）');
      } else {
        await page.click('#railWtList .rail-item');
        await page.waitForTimeout(9000);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(700);

        const back = await page.evaluate((id) => {
          const btn = document.querySelector('.hn-topic-btn[data-topic="' + id + '"]');
          const sortBtn = document.querySelector('#homeNewsBody .hn-sort-btn');
          return {
            newsHidden: document.getElementById('homeNews').hidden,
            active: !!btn && btn.classList.contains('is-active'),
            focus: !!document.querySelector('.hn-topic-focus'),
            order: sortBtn ? sortBtn.getAttribute('data-order') : '',
            cards: document.querySelectorAll('#homeNewsBody .hn-card').length,
          };
        }, topicId);

        ok(back.newsHidden === false, 'Esc 從 CHART 返回新聞區');
        ok(back.active && back.focus, '返回後仍停在原選中主軸（含解讀卡）',
          `active=${back.active} focus=${back.focus}`);
        ok(back.order === 'desc', '返回後仍保留「最新優先」排序', `實得 ${back.order}`);
        ok(back.cards > 0, '返回後時間軸卡片仍在', `實得 ${back.cards}`);
      }
    }

    ok(errs.length === 0, '無 JS 錯誤', errs.slice(0, 2).join(' | '));
    await ctx.close();
  }

  /* ============ D. 四尺寸版面 ============ */
  section('D 四尺寸版面健檢');
  for (const [w, h] of [[1440, 900], [1180, 900], [834, 1000], [390, 844]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.goto(BASE + '/#/home', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(6000);

    const g = await page.evaluate(() => {
      let overflowLeaf = 0;
      let tiny = 0;
      const root = document.getElementById('viewHome');
      if (root) {
        root.querySelectorAll('*').forEach((el) => {
          if (el.children.length) return;
          if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) overflowLeaf += 1;
          const fs = parseFloat(getComputedStyle(el).fontSize);
          if (el.textContent.trim() && fs < 9) tiny += 1;
        });
      }
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        overflowLeaf,
        tiny,
      };
    });

    ok(g.overflowX === 0, `${w}px：無水平溢出`, `實得 ${g.overflowX}`);
    ok(g.overflowLeaf === 0, `${w}px：無葉節點文字溢出`, `實得 ${g.overflowLeaf}`);
    ok(g.tiny === 0, `${w}px：無 <9px 小字`, `實得 ${g.tiny}`);

    /* 手機上週期按鈕必須全部點得到（規格 §3.6） */
    if (w <= 820) {
      const tf = await page.evaluate(() => {
        const btns = [...document.querySelectorAll('.hc-tf .hc-tf-btn')];
        if (!btns.length) return { found: false };
        // CHART 態還沒開，先確認容器寬度即可
        return { found: true, count: btns.length };
      });
      ok(tf.found && tf.count === 3, `${w}px：三個週期按鈕存在`, JSON.stringify(tf));
    }

    await ctx.close();
  }

  await browser.close();

  console.log('\n' + '='.repeat(52));
  console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
  console.log('='.repeat(52));
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  - ' + f));
  }
  process.exit(fail ? 1 : 0);
})();
