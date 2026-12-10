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

/* 兩套 e2e 測試分別用 BASE 與 BASE_URL 命名同一個東西：這裡兩種都吃。
   只認 BASE_URL 的話，用 BASE=<某埠> 執行時會被靜默忽略、改打預設的
   5199——若那個埠上剛好有一台舊伺服器，測試就會對著舊版的 public/*.js
   判定成敗（本輪就因此誤判 B1 的共振分數是壞的）。 */
const BASE = process.env.BASE_URL || process.env.BASE || 'http://127.0.0.1:5199';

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
    /* P2 把導覽第一顆由「主頁」改名「市場總覽」（並成為預設路由）。
       這裡驗的意圖沒變：進 #/home 時，頂欄那顆對應的入口必須亮著——
       亮錯或全不亮，使用者就分不出自己在哪一區。 */
    ok(info.activeNav === '市場總覽', '導覽列高亮「市場總覽」', `實得「${info.activeNav}」`);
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
      const overflowDetail = [];
      const root = document.getElementById('viewHome');
      if (root) {
        root.querySelectorAll('*').forEach((el) => {
          if (el.children.length) return;
          /*
           * ── 為什麼要排除「刻意省略號」的元素（v1.0.94）──────────
           * 原本只看 `scrollWidth > clientWidth`。但這句話對
           * **設計上就要截斷**的元素同樣成立：`.dg-advice` 在窄螢幕
           * 是 `overflow:hidden; text-overflow:ellipsis; white-space:nowrap`
           * 的單行摘要，它天生就是 sw 264 / cw 201。
           *
           * 那不算「文字溢出」，算「文字被省略號收掉」—— 而且那是
           * 規格要求的行為（完整文字在折疊區的燈號卡，title 也帶著全文）。
           * 把兩者混為一談，會讓這條斷言在「移植了一個有省略號的區塊」
           * 時變紅，而紅的理由不是版面壞了。
           *
           * 判準改成：真的有省略號收尾機制的，不算溢出；
           * 其餘（沒有 text-overflow 卻被切掉）才算。
           */
          const cs = getComputedStyle(el);
          const ellipsized = cs.textOverflow === 'ellipsis'
            && (cs.overflow === 'hidden' || cs.overflowX === 'hidden');
          if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0 && !ellipsized) {
            overflowLeaf += 1;
            overflowDetail.push(
              (el.tagName + (el.id ? '#' + el.id : '') +
               (el.className ? '.' + String(el.className).trim().split(/\s+/)[0] : '')) +
              ` sw=${el.scrollWidth} cw=${el.clientWidth}`
            );
          }
          const fs = parseFloat(cs.fontSize);
          if (el.textContent.trim() && fs < 9) tiny += 1;
        });
      }
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        overflowLeaf,
        overflowDetail,
        tiny,
      };
    });

    ok(g.overflowX === 0, `${w}px：無水平溢出`, `實得 ${g.overflowX}`);
    ok(g.overflowLeaf === 0, `${w}px：無葉節點文字溢出`,
      g.overflowLeaf ? g.overflowDetail.join(' | ') : '實得 0');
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

  /* ============ F. 共振分數的三種輸入型別（B1 回歸） ============ */
  /*
   * 這一節釘死一個「靜音」bug 的復發：
   *
   * /api/index-confluence 的 scores[k] 是**物件**（{score, maxScore, items…}），
   * 舊寫法 `a.score != null ? a.score + '/11' : '—'` 擋得住 null 擋不住物件，
   * 於是首頁印出 `[object Object]/11`。console 乾淨、沒有例外，
   * 只有眼睛看得到——所以只能用「畫面上那串字」斷言。
   *
   * 用 route 攔截而不是注入 DOM：走的是「API 回應 → renderMarket」這條
   * 真實路徑，型別對不上的問題才會被重現。
   */
  section('F 共振分數的輸入型別（物件 / 數字 / 缺失）');
  {
    const cases = [
      {
        name: '物件（現行格式）→ 2/8',
        scores: { VIX: { score: 2, maxScore: 8, evaluatedMax: 8, items: [] } },
        expect: '2/8',
      },
      {
        name: '純數字（舊格式）→ 2/11',
        scores: { VIX: 2 },
        expect: '2/11',
      },
      {
        name: '物件但沒有 score 欄位 → —',
        scores: { VIX: { maxScore: 8 } },
        expect: '—',
      },
      {
        name: '整個 scores 缺失 → —',
        scores: null,
        expect: '—',
      },
    ];

    for (const c of cases) {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
      const page = await ctx.newPage();

      const payload = {
        ok: true, vixCooling: false, avgConfluenceScore: null, scoredCount: 1,
        gapAlertCount: 0, gapAlerts: [], missing: [], usingFallback: false,
        summary: '測試用', generatedAt: new Date().toISOString(), elapsedMs: 1,
        sources: [], cached: false, cacheAgeMs: 0,
        assets: { VIX: { key: 'VIX', label: 'VIX', effective: { price: 21.67, changePct: -1.2 } } },
        thresholds: {}, labels: {},
      };
      if (c.scores !== null) payload.scores = c.scores;

      await page.route('**/api/index-confluence**', (route) => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload),
      }));

      await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded', timeout: 60000 });
      /* 切到「市場」分頁：共振卡在這個 panel 裡 */
      await page.click('#tab-home-market').catch(() => {});
      await page.waitForSelector('#homeMarketBody .hm-conf-score', { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(400);

      const r = await page.evaluate(() => {
        const el = document.querySelector('#homeMarketBody .hm-conf-score');
        const rows = document.querySelectorAll('#homeMarketBody .hm-conf-row').length;
        return {
          text: el ? el.textContent.trim() : null,
          rows,
          bodyHasObjectObject: /\[object Object\]/.test(document.getElementById('homeMarketBody').textContent || ''),
          /* 失敗時要能一眼看出「是這筆 payload 沒生效，還是別的東西也畫進來」，
             所以把整個面板的文字帶出來。只印 text 無法區分這兩種情況。 */
          bodyText: (document.getElementById('homeMarketBody').textContent || '').replace(/\s+/g, ' ').slice(0, 180),
        };
      });

      ok(r.rows >= 1, `${c.name}：共振列有渲染`, `rows=${r.rows}`);
      ok(r.text === c.expect, `${c.name}：分數顯示正確`,
        `實得 ${JSON.stringify(r.text)}（rows=${r.rows}）面板：${r.bodyText}`);
      ok(r.bodyHasObjectObject === false, `${c.name}：畫面沒有 [object Object]`, `rows=${r.rows}`);

      await ctx.close();
    }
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
