'use strict';

/**
 * E2E：三欄工作台骨架（規格 §2 / §10 P0）
 * ================================================================
 *
 * ── 這個測試在防什麼 ────────────────────────────────────────
 *
 * P0 是「骨架先行」的階段：只做三欄 grid、上欄市場脈動、左欄常駐觀察清單。
 * 骨架的失敗模式全部是**靜音**的：
 *
 *   ① **欄寬寫錯 → 水平溢出。**
 *      三欄是 300 + 彈性 + 300。若哪一欄沒有 min-width:0，內部的大表格
 *      （min-width:380px）會把整個版面撐寬，documentElement 冒出橫向
 *      捲軸。這在桌機上常常只是「右邊多一條」，容易被忽略，但 390px
 *      上就是整頁可左右亂滑。
 *
 *   ② **breakpoint 沒斷乾淨 → 欄位疊在一起。**
 *      1180 要收成兩欄、820 要收成單欄。少一段就會在平板上看到中欄
 *      被 300+300 夾成窄縫。
 *
 *   ③ **上欄拿不到資料 → 整條消失（而不是報錯）。**
 *      pulse.js 失敗時刻意靜默（上欄不該拖垮任何一頁），所以「上欄沒
 *      出現」在 console 是乾淨的。只有斷言它真的畫了 5 個膠囊才擋得住。
 *
 *   ④ **左欄抽屜在手機上沒真的藏起來。**
 *      左欄是 fixed 300px，若 transform 沒生效它就壓在內容上。
 *
 * ── 為什麼量幾何而不是看 class ─────────────────────────────
 * 「.rail 存在」不代表「它排在左邊」。寬度、x 座標、transform 這些
 * 實際渲染值才是使用者看到的東西。所以這裡全部讀 getBoundingClientRect
 * 與 getComputedStyle。
 */

const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5301';

/*
 * 量測目標路由 ── 為什麼不再用裸路徑 '/'
 *
 * 這支測試量的是「看盤工作台」的三欄骨架（左欄／中欄／右欄、#pulseInner）。
 * 裸路徑 '/' 在 P2 之前解析為 predict（工作台），但 P2 把預設落地頁改成
 * #/home（市場總覽）之後，'/' 變成首頁 —— 而首頁**刻意**隱藏右欄
 * （pulse.js 的 HIDE_RIGHT_RAIL_ROUTES 含 home：首頁是新聞流，
 * 右欄的環境脈動會把它擠成窄縫）。於是同一組斷言從此量不到右欄，
 * 六項全紅，但功能本身沒壞。
 *
 * 所以明寫路由，不依賴「裸路徑剛好等於哪一頁」這種隱含假設。
 * 這是測試該修、不是程式該改：首頁藏右欄是設計，不是回歸。
 */
const WORKBENCH_ROUTE = '/#/predict';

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

/** 在指定尺寸下量測骨架的幾何 */
async function measure(browser, width, height) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    serviceWorkers: 'block',
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(BASE + WORKBENCH_ROUTE, { waitUntil: 'networkidle', timeout: 60000 });
  // 給 pulse（一次 API 往返）與左欄（讀 SA.watchlist）時間就位
  await page.waitForTimeout(2000);
  /* 桌機（≥1181px）會進「看盤工作台」：左欄由 300px 觀察清單換成 56px
     工具欄（`cockpit.js`，WB-20261206-06 §P0-3）。它是在載入後才套版面，
     和上面的固定等待是賽跑 —— 同一支測試會隨機器快慢量到 300 或 56，
     變成忽綠忽紅的假陽性。這裡明確等到狀態穩定（或確認不會進）。 */
  await page.waitForFunction(() => window.innerWidth < 1181
    || document.body.classList.contains('is-cockpit'), { timeout: 8000 }).catch(() => {});
  await page.waitForTimeout(300);

  const info = await page.evaluate(() => {
    const de = document.documentElement;
    const rect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.x), w: Math.round(r.width), y: Math.round(r.y), h: Math.round(r.height) };
    };
    const wb = document.getElementById('workbench');
    const railLeft = document.getElementById('railLeft');
    const railRight = document.getElementById('railRight');
    const pulse = document.getElementById('pulseBar');

    /* 葉節點文字溢出（scrollWidth > clientWidth 表示被切掉） */
    let overflowLeaf = 0;
    let tinyText = 0;
    ['#pulseBar', '#railLeft', '#railRight'].forEach((sel) => {
      const root = document.querySelector(sel);
      if (!root) return;
      root.querySelectorAll('*').forEach((el) => {
        if (el.children.length) return;             // 只看葉節點
        if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) overflowLeaf += 1;
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (el.textContent.trim() && fs < 9) tinyText += 1;
      });
    });

    return {
      overflowX: de.scrollWidth - de.clientWidth,
      wbCols: wb ? getComputedStyle(wb).gridTemplateColumns : '',
      cockpit: document.body.classList.contains('is-cockpit'),
      pulseHidden: pulse ? pulse.hidden : true,
      pulseItems: document.querySelectorAll('#pulseInner .pulse-item').length,
      pulseFirstSym: (document.querySelector('#pulseInner .pulse-key') || {}).textContent || '',
      railLeft: rect(railLeft),
      railLeftTransform: railLeft ? getComputedStyle(railLeft).transform : '',
      /* 工作台的左欄是 #cockpitTools（#railLeft 在該版面 display:none） */
      tools: rect(document.getElementById('cockpitTools')),
      railCenter: rect(document.getElementById('railCenter')),
      railRight: rect(railRight),
      railRightHidden: railRight ? railRight.hidden : true,
      envRows: document.querySelectorAll('#railRight .rail-env-row').length,
      /*
       * 左欄觀察清單。這幾項是「左欄真的活了」的證據，不只是「有 DOM」：
       *   railRows    —— 有沒有畫出列
       *   railPx      —— 有沒有報價（骨架先出、值後填的結果）
       *   railSpark   —— 有沒有走勢圖
       * wlItems 是 SA.watchlist 這個唯一真相來源看到的筆數。它若為 0
       * 而伺服器有資料，就代表「沒人去請 watchlist 載入」——這正是
       * 左欄上線時踩到的 bug（清單只在 #/watch 路由才載）。
       * 直接打 API 比對是最省事的獨立驗證。
       */
      railRows: document.querySelectorAll('#railWtList .rail-item').length,
      railPx: document.querySelectorAll('#railWtList .rail-item-px:not(.is-loading)').length,
      railSpark: document.querySelectorAll('#railWtList svg.rail-spark path').length,
      railListHidden: (() => {
        const l = document.getElementById('railWtList');
        return l ? l.hidden : null;
      })(),
      railCount: (() => {
        const c = document.getElementById('railWtCount');
        return c && c.textContent ? c.textContent.trim() : '';
      })(),
      toggleDisplay: (() => {
        const t = document.getElementById('railToggle');
        return t ? getComputedStyle(t).display : 'none';
      })(),
      overflowLeaf,
      tinyText,
    };
  });

  await page.screenshot({ path: `tests/out-p0-${width}.png` });
  await ctx.close();
  return { info, errors };
}

(async () => {
  const browser = await chromium.launch();

  /* ============ A. 桌機 1440：三欄並排 ============ */
  section('A 桌機 1440px：三欄並排');
  {
    const { info, errors } = await measure(browser, 1440, 900);
    const cols = info.wbCols.split(' ').map((v) => Math.round(parseFloat(v)));
    ok(info.overflowX === 0, '無水平溢出', `overflowX=${info.overflowX}`);
    ok(cols.length === 3, '三欄（grid 三段），實得 ' + cols.length);
    /* 左欄寬度取決於版面對不對得上規格，而規格本身有兩套：
       · 一般個股／預測頁（<1181px，或未進工作台）：300px 觀察清單欄
       · 看盤工作台（≥1181px）：56px 圖示工具欄，觀察清單移到右欄
         （WB-20261206-06 §P0-3-4「左欄騰出寬度」）
       兩種都是「左欄就該是這個寬度」，量錯才是 bug。 */
    const leftWant = info.cockpit ? 56 : 300;
    ok(Math.abs(cols[0] - leftWant) <= 1,
      `左欄 ${leftWant}px${info.cockpit ? '（工作台工具欄）' : ''}`,
      `實得 ${cols[0]}（cockpit=${info.cockpit}）`);
    ok(Math.abs(cols[2] - 300) <= 1, '右欄 300px', `實得 ${cols[2]}`);
    ok(cols[1] > 600, '中欄 > 600px（主舞台不被夾死）', `實得 ${cols[1]}`);
    /* 「左欄在中欄左側」要量真的在版面上的那個節點：
       工作台版面下 #railLeft 是 display:none（rect 全 0），
       拿它來比會變成 0 < x 的假通過。 */
    const leftNode = info.cockpit ? info.tools : info.railLeft;
    ok(leftNode && leftNode.w > 0 && info.railCenter && leftNode.x < info.railCenter.x,
      '左欄在中欄左側',
      `左欄 x=${leftNode ? leftNode.x : 'n/a'} w=${leftNode ? leftNode.w : 'n/a'}，中欄 x=${info.railCenter ? info.railCenter.x : 'n/a'}`);
    ok(info.railRight && info.railRight.x > info.railCenter.x, '右欄在中欄右側');
    ok(errors.length === 0, '無 JS 錯誤', errors.slice(0, 2).join(' | '));
  }

  /* ============ B. 上欄市場脈動 ============ */
  section('B 上欄市場脈動（常駐報價條）');
  {
    const { info } = await measure(browser, 1440, 900);
    ok(info.pulseHidden === false, '上欄顯示（不 hidden）');
    ok(info.pulseItems === 5, '五個報價膠囊', `實得 ${info.pulseItems}`);
    ok(/^(VIX|ES|NQ|YM|SOX)$/.test(info.pulseFirstSym),
      '膠囊有序（第一顆是已知指數）', info.pulseFirstSym);
    /* 缺資料要顯示「缺」，不能是空字串（空字串會被讀成 0） */
    const missOk = await (async () => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
      const pg = await ctx.newPage();
      await pg.goto(BASE + WORKBENCH_ROUTE, { waitUntil: 'networkidle', timeout: 60000 });
      await pg.waitForTimeout(1500);
      const r = await pg.evaluate(() => {
        const miss = document.querySelectorAll('#pulseInner .pulse-miss');
        const bad = Array.from(document.querySelectorAll('#pulseInner .pulse-item')).filter((b) => {
          const txt = b.textContent.trim();
          return txt.length === 0;
        }).length;
        return { miss: miss.length, bad };
      });
      await ctx.close();
      return r;
    })();
    ok(missOk.bad === 0, '每個膠囊都有內容（不會出現空膠囊）', `${missOk.bad} 個空`);
  }

  /* ============ C. 右欄：共振分數（同一份 pulse 資料） ============ */
  section('C 右欄：市場環境共振分數');
  {
    const { info } = await measure(browser, 1440, 900);
    ok(info.railRightHidden === false, '右欄在桌機顯示');
    ok(info.envRows >= 3, '至少三列評分（四大指數裡至少三檔有分數）', `實得 ${info.envRows}`);
  }

  /* ============ C2. 左欄觀察清單：報價 + 走勢圖 ============ */
  section('C2 左欄觀察清單：報價與走勢圖');
  {
    /* 先問伺服器「清單裡到底有幾筆」，再跟畫面比對。
       兩邊不一致只有一種可能：前端沒去載。這正是左欄上線時的 bug——
       watchlist.js 只在 #/watch 路由載入，使用者停在首頁時左欄永遠是空的。 */
    let serverCount = 0;
    try {
      const res = await fetch(BASE + '/api/watchlist');
      const j = await res.json();
      serverCount = (j && j.items) ? j.items.length : 0;
    } catch (e) {
      serverCount = -1;
    }

    const { info } = await measure(browser, 1440, 900);

    if (serverCount === 0) {
      /* 清單空的時候，左欄要顯示空狀態而不是一片空白——
         而且不能把「清單空」誤判成「功能壞了」。 */
      ok(info.railRows === 0, '清單為空時不畫列', `實得 ${info.railRows}`);
      ok(info.railListHidden === true, '清單為空時 <ul> 收起來', `hidden=${info.railListHidden}`);
    } else {
      ok(info.railRows === serverCount,
        `左欄列數等於伺服器清單筆數（${serverCount}）`,
        `畫面 ${info.railRows} 列、伺服器 ${serverCount} 筆${serverCount === -1 ? '（API 不可達）' : ''}`);
      ok(info.railListHidden === false, '有資料時 <ul> 顯示', `hidden=${info.railListHidden}`);
      ok(info.railCount === String(serverCount),
        `計數徽章顯示 ${serverCount}`, `實得「${info.railCount}」`);
      /* 報價是非同步補上的。至少要有列，且報價已脫離載入態才算真的活了。
         不強求等於列數：某一檔上游抓不到時，該列顯示「—」是正確行為。 */
      ok(info.railPx >= 1, '至少一列已填上報價（非載入態）', `實得 ${info.railPx}`);
      ok(info.railSpark >= 1, '至少一列有 sparkline 走勢圖', `實得 ${info.railSpark}`);
    }
  }

  /* ============ D. 1180：收成兩欄，右欄下移 ============ */
  section('D 1180px：收成兩欄');
  {
    const { info } = await measure(browser, 1180, 900);
    const cols = info.wbCols.split(' ').map((v) => Math.round(parseFloat(v)));
    ok(info.overflowX === 0, '無水平溢出', `overflowX=${info.overflowX}`);
    ok(cols.length === 2, '兩欄，實得 ' + cols.length);
    ok(info.railRight && info.railCenter &&
      info.railRight.y >= info.railCenter.y + info.railCenter.h - 1,
      '右欄降到中欄下方', `right.y=${info.railRight.y} center.bottom=${info.railCenter.y + info.railCenter.h}`);
  }

  /* ============ E. 820 以下：單欄 + 左欄變抽屜 ============ */
  section('E 390px：單欄，左欄收成抽屜');
  {
    const { info } = await measure(browser, 390, 844);
    const cols = info.wbCols.split(' ').map((v) => Math.round(parseFloat(v)));
    ok(info.overflowX === 0, '無水平溢出', `overflowX=${info.overflowX}`);
    ok(cols.length === 1, '單欄，實得 ' + cols.length);
    /* 抽屜預設在畫面外：x 為負（-300 附近）或 transform 為負位移 */
    ok(info.railLeft && info.railLeft.x <= -1,
      '左欄預設藏在畫面外（x < 0）', `x=${info.railLeft ? info.railLeft.x : 'null'}`);
    ok(/matrix\(.*,\s*-?\d+\)$/.test(info.railLeftTransform) || info.railLeftTransform === 'none',
      '左欄有 transform 位移', info.railLeftTransform);
    ok(info.toggleDisplay !== 'none', '手機版抽屜開關鈕可見', info.toggleDisplay);
    ok(info.railRight && info.railRight.w > 300,
      '右欄在單欄時佔滿寬度', `w=${info.railRight ? info.railRight.w : 'null'}`);
  }

  /* ============ F. 版面健檢（四尺寸） ============ */
  section('F 版面健檢：文字不溢出、無 <9px 小字');
  for (const [w, h] of [[1440, 900], [1180, 900], [834, 1000], [390, 844]]) {
    const { info } = await measure(browser, w, h);
    ok(info.overflowLeaf === 0, `${w}px：無葉節點文字溢出`, `實得 ${info.overflowLeaf}`);
    ok(info.tinyText === 0, `${w}px：無 <9px 小字`, `實得 ${info.tinyText}`);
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
