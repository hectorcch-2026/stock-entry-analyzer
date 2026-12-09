/**
 * P2 個股分析 — 二級錨點列與左欄連動回歸測試
 *
 * 為什麼需要這支測試：
 *   P2 的內容「原封不動搬進來」，所以任何一眼可見的差異都不該存在。
 *   真正容易無聲壞掉的是兩件事：
 *
 *   ① 錨點列用錯標籤（h2/h3）→ scripts/verify-blocks.js 的
 *      「H2 ≥ 43」閘門會虛胖，那個閘門存在的意義就是「不准刪功能」，
 *      一旦虛胖，之後真的刪掉一張卡也不會有人發現。
 *      這種錯誤畫面完全正常，只有計數會變。
 *
 *   ② 錨點數量與實際卡片數不一致 → 使用者看到「9 個錨點」，
 *      點第 5 個卻跳到空白（因為那張卡在降級路徑被隱藏）。
 *
 *   ③ 左欄點擊沒換到 #/stock/{symbol} → 使用者被留在原頁，
 *      或回首頁，而這兩種都「看起來有反應」。
 *
 * 驗證項目：
 *   A. 四個標籤的錨點數 = 該面板可見 h2 數；基本面只有 1 張 → 不顯示錨點列
 *   B. 錨點不是 h2/h3，且不改變 verify-blocks 的 H2 計數
 *   C. 點錨點真的捲動，且標題停在 sticky 列之下（不被遮住）
 *   D. 左欄點任一列 → hash 變成 #/stock/{symbol}，且分析跟著換
 *   E. 四尺寸無水平溢出
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:5199 node tests/e2e-anchors.cjs
 */
const { chromium } = require('playwright');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:5199';
const SYMBOL = process.env.SYMBOL || 'AAPL';

let pass = 0;
let fail = 0;
const failures = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log(`  ✓ ${name}${detail ? ' — ' + detail : ''}`); }
  else { fail++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  let seededSymbol = null;

  try {
    /* 若前一輪測試（如 e2e-watchlist）清空了 data/watchlist.json，
       先補一檔非 SYMBOL 的標的，讓「D. 左欄連動換檔」自給自足，並在 finally 清掉。 */
    try {
      const cur = await (await fetch(`${BASE}/api/watchlist`)).json();
      const items = Array.isArray(cur.items) ? cur.items : [];
      const hasOther = items.some((it) => String(it.symbol || '').toUpperCase() !== SYMBOL.toUpperCase());
      if (!hasOther) {
        const candidate = SYMBOL.toUpperCase() === 'MSFT' ? 'NVDA' : 'MSFT';
        const postRes = await fetch(`${BASE}/api/watchlist`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: candidate }),
        });
        const postJson = await postRes.json().catch(() => ({}));
        if (postRes.ok && postJson.ok !== false) {
          seededSymbol = candidate;
        }
      }
    } catch (_) {
      /* 若檢查失敗仍續跑，讓下方斷言如實回報 */
    }

    await page.goto(BASE + '/#/stock/' + encodeURIComponent(SYMBOL), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#result:not([hidden])', { timeout: 90000 });
    await page.waitForTimeout(2500);

    /* ---- A. 錨點數 = 可見 h2 數 ---- */
    console.log('\nA. 錨點與卡片對齊');
    /* 保留清單是「這張分頁一共有幾張卡」，與卡片掛在哪裡無關。
       桌機看盤工作台（cockpit.js，≥1181px）會把走勢圖卡搬到
       `#cockpitChart`（WB-20261206-06 §P0-1：圖表常駐），
       所以 tech 的分頁內 h2 會少 1 —— 卡片沒有消失，只是換了容器。
       兩邊都數，才驗得出來「沒人刪卡」這個原始意圖。 */
    const expect = { decision: 4, tech: 9, fund: 1, news: 2 };
    for (const tab of ['decision', 'tech', 'fund', 'news']) {
      await page.click(`.sub-tab[data-tab="${tab}"]`);
      await page.waitForTimeout(650);
      const r = await page.evaluate((t) => {
        const nav = document.getElementById('subAnchors');
        const panel = document.getElementById('panel-' + t);
        const zone = document.getElementById('cockpitChart');
        const h2 = [...panel.querySelectorAll('h2')].filter((h) => {
          const s = (h.textContent || '').trim();
          return s && s !== '—' && s !== '-';
        });
        const zoneH2 = zone
          ? [...zone.querySelectorAll('h2')].filter((h) => (h.textContent || '').trim()).length
          : 0;
        const btns = [...nav.querySelectorAll('.sub-anchor')];
        const ids = btns.map((b) => b.getAttribute('data-anchor-for'));
        return {
          h2: h2.length, zoneH2, btns: btns.length, hidden: nav.hidden,
          cockpit: document.body.classList.contains('is-cockpit'),
          dangling: ids.filter((id) => !document.getElementById(id)).length,
          dupIds: ids.length - new Set(ids).size,
        };
      }, tab);

      /* 搬走的只有「技術」頁那張走勢圖卡，其他分頁的卡片都在原地 */
      const moved = (r.cockpit && tab === 'tech') ? r.zoneH2 : 0;
      ok(r.h2 + moved === expect[tab], `${tab}：卡片數符合保留清單`,
        `面板 ${r.h2} ＋ 主圖區 ${moved}，應為 ${expect[tab]}`);
      /* 反過來也要驗：主圖區只能有那一張搬走的卡，不能把別的卡也吸進來 */
      ok(r.zoneH2 === (r.cockpit ? 1 : 0), `${tab}：主圖區只放走勢圖卡`,
        `zoneH2=${r.zoneH2}, cockpit=${r.cockpit}`);
      if (expect[tab] < 2) {
        ok(r.hidden === true, `${tab}：只有 1 張卡 → 不顯示錨點列`, `hidden=${r.hidden}`);
      } else {
        ok(r.hidden === false, `${tab}：錨點列顯示`, `hidden=${r.hidden}`);
        /* 錨點只索引「會捲動的內容」；被搬去常駐主圖區的卡片永遠在畫面上，
           給它一顆錨點等於給一顆按了沒反應的按鈕。所以比對對象是面板內 h2。 */
        ok(r.btns === r.h2, `${tab}：錨點數等於捲動區內的卡片數`,
          `錨點 ${r.btns} vs 卡片 ${r.h2}`);
        ok(r.dangling === 0, `${tab}：錨點不指向不存在的元素`, `懸空 ${r.dangling}`);
        ok(r.dupIds === 0, `${tab}：錨點 id 不重複`, `重複 ${r.dupIds}`);
      }
    }

    /* ---- B. 錨點不是標題標籤 ---- */
    console.log('\nB. 錨點不污染區塊基準');
    const tagInfo = await page.evaluate(() => {
      const nav = document.getElementById('subAnchors');
      const dedicated = nav.querySelectorAll('h1,h2,h3,h4,h5,h6').length;
      const panel = document.getElementById('panel-news');
      const inPanel = panel.querySelectorAll('#subAnchors').length;
      return { dedicated, navTag: nav.tagName, inPanel };
    });
    ok(tagInfo.dedicated === 0, '錨點列內沒有 h1~h6', `實得 ${tagInfo.dedicated}`);
    ok(tagInfo.navTag === 'NAV', '錨點列是 <nav>', tagInfo.navTag);

    /* ---- C. 點錨點會捲動且不被 sticky 遮住 ---- */
    console.log('\nC. 錨點跳轉');
    await page.click('.sub-tab[data-tab="tech"]');
    await page.waitForTimeout(650);
    /* 捲動量要讀「真正的捲動容器」。
       桌機看盤工作台把面板搬進 `#cockpitDock`（獨立 overflow-y:auto），
       文件本身不可捲（`window.scrollY` 永遠是 0）——直接量視窗會在
       功能完全正常的情況下得到「0 → 0」。 */
    const y0 = await page.evaluate(() => {
      window.scrollTo(0, 0);
      const dock = document.getElementById('cockpitDock');
      if (dock) dock.scrollTop = 0;
      return dock && dock.scrollHeight > dock.clientHeight + 1 ? dock.scrollTop : window.scrollY;
    });
    await page.waitForTimeout(250);

    await page.click('#subAnchors .sub-anchor:nth-child(4)');
    await page.waitForTimeout(1500);
    const jump = await page.evaluate(() => {
      const btn = document.querySelector('#subAnchors .sub-anchor:nth-child(4)');
      const el = document.getElementById(btn.getAttribute('data-anchor-for'));
      const r = el.getBoundingClientRect();
      const anchors = document.getElementById('subAnchors').getBoundingClientRect();
      const dock = document.getElementById('cockpitDock');
      const dockScrolls = !!(dock && dock.scrollHeight > dock.clientHeight + 1);
      return {
        scrollY: dockScrolls ? dock.scrollTop : window.scrollY,
        dockScrolls,
        headTop: Math.round(r.top),
        anchorBottom: Math.round(anchors.bottom),
        active: document.querySelectorAll('#subAnchors .sub-anchor.is-active').length,
        text: (el.textContent || '').trim().slice(0, 20),
      };
    });
    ok(jump.scrollY > y0 + 40, '點錨點後內容確實捲動',
      `${y0} → ${jump.scrollY}（${jump.dockScrolls ? 'dock' : 'window'}）`);
    /* 標題必須落在錨點列下方：scroll-margin-top 有沒有真的生效就看這條。
       headTop 若小於 anchorBottom，標題就躲在 sticky 列後面。 */
    ok(jump.headTop >= jump.anchorBottom - 4, '標題停在 sticky 列之下（沒被遮住）',
      `標題 top=${jump.headTop} vs 錨點列 bottom=${jump.anchorBottom}`);
    ok(jump.active === 1, '捲到目標後僅一個錨點高亮', `實得 ${jump.active}`);

    /* ---- D. 左欄連動 ---- */
    console.log('\nD. 左欄連動換檔');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForSelector('#railWtList .rail-item', { timeout: 10000 }).catch(() => {});
    const railCount = await page.evaluate(() => document.querySelectorAll('#railWtList .rail-item').length);
    ok(railCount > 0, '左欄有觀察清單列可點', `${railCount} 列`);

    if (railCount > 0) {
      /* 挑一個「不是目前這檔」的列，否則測不出有沒有換成功 */
      const target = await page.evaluate((cur) => {
        const items = [...document.querySelectorAll('#railWtList .rail-item')];
        const other = items.find((a) => (a.getAttribute('data-symbol') || '').toUpperCase() !== cur);
        return other ? { sym: other.getAttribute('data-symbol'), href: other.getAttribute('href') } : null;
      }, SYMBOL.toUpperCase());

      if (target) {
        /* P2：站內連結統一輸出 #/detail/（#/stock/ 只保留為相容轉址）。
           這裡驗的是「左欄可點進個股頁」，路徑格式跟著規格改。 */
        ok(/^#\/detail\//.test(target.href), '左欄連結指向 #/detail/{symbol}', target.href);
        await page.click(`#railWtList .rail-item[data-symbol="${target.sym}"]`);
        await page.waitForTimeout(3200);

        const after = await page.evaluate(() => ({
          hash: location.hash,
          crumb: (document.getElementById('detailCrumb') || {}).textContent || '',
          viewChart: !document.getElementById('viewChart').hidden,
          viewHome: !(document.getElementById('viewHome') || {}).hidden,
          activeNav: (document.querySelector('.nav-item.active') || {}).textContent || '',
        }));
        const wantSym = decodeURIComponent(target.sym).toUpperCase();
        ok(after.hash.toUpperCase().indexOf(wantSym) >= 0, 'hash 換到目標代碼', after.hash);
        ok(after.crumb.toUpperCase().indexOf(wantSym) >= 0, '麵包屑跟著換', after.crumb);
        ok(after.viewChart === true, '留在個股分析視圖（不回首頁）', `viewChart=${after.viewChart}`);
        ok(after.viewHome === false, '主頁視圖沒有同時顯示', `viewHome=${after.viewHome}`);
      } else {
        ok(false, '左欄找不到「非當前標的」可測換檔');
      }
    }

    /* ---- E. 四尺寸無溢出 ---- */
    console.log('\nE. 四尺寸版面');
    for (const w of [1440, 1180, 820, 390]) {
      const ctx = await browser.newContext({ viewport: { width: w, height: 900 } });
      const p2 = await ctx.newPage();
      try {
        await p2.goto(BASE + '/#/stock/' + encodeURIComponent(SYMBOL), { waitUntil: 'domcontentloaded' });
        await p2.waitForSelector('#result:not([hidden])', { timeout: 90000 });
        await p2.waitForTimeout(2200);
        await p2.click('.sub-tab[data-tab="tech"]');
        await p2.waitForTimeout(900);

        const g = await p2.evaluate(() => {
          const nav = document.getElementById('subAnchors');
          const btns = nav ? [...nav.querySelectorAll('.sub-anchor')] : [];
          const boxes = btns.map((b) => b.getBoundingClientRect());
          const card = document.querySelector('.chart-card');
          return {
            overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            navOverflow: nav ? nav.scrollWidth - nav.clientWidth : 0,
            btnH: boxes.length ? Math.round(boxes[0].height) : 0,
            clipped: boxes.filter((b) => b.height < 22).length,
            navHidden: nav ? nav.hidden : null,
            cockpit: document.body.classList.contains('is-cockpit'),
            cardIn: card && card.parentElement ? (card.parentElement.id || card.parentElement.className) : null,
          };
        });
        ok(g.overflowX === 0, `${w}px：頁面無水平溢出`, `實得 ${g.overflowX}`);
        ok(g.navHidden === false, `${w}px：錨點列顯示`, `hidden=${g.navHidden}`);
        ok(g.clipped === 0, `${w}px：錨點按鈕未被壓扁`, `壓扁 ${g.clipped}`);
        ok(g.btnH >= 26, `${w}px：錨點按鈕高度足夠`, `${g.btnH}px`);
        /* 斷點兩側的歸屬要分明：≥1181 圖卡在常駐主圖區，<1181 必須搬回技術頁。
           這條同時是 cockpit 卸載的守門人 —— 卸載漏還原節點時，
           畫面會空白而 console 全乾淨，只有這裡抓得到。 */
        if (w >= 1181) {
          ok(g.cardIn === 'cockpitChart', `${w}px：圖卡在常駐主圖區`, `${g.cardIn}（cockpit=${g.cockpit}）`);
        } else {
          ok(g.cardIn === 'panel-tech' && g.cockpit === false,
            `${w}px：圖卡搬回技術頁（不啟用工作台）`, `${g.cardIn}（cockpit=${g.cockpit}）`);
        }
      } finally {
        await ctx.close();
      }
    }

    ok(errs.length === 0, '無 JS 執行期錯誤', errs.slice(0, 2).join(' | '));
  } finally {
    if (seededSymbol) {
      await fetch(`${BASE}/api/watchlist?symbol=${encodeURIComponent(seededSymbol)}`, {
        method: 'DELETE',
      }).catch(() => {});
    }
    await browser.close();
  }

  console.log('\n' + '='.repeat(52));
  console.log(`  通過 ${pass}　失敗 ${fail}　共 ${pass + fail}`);
  console.log('='.repeat(52));
  if (fail) {
    console.log('\n失敗項目：');
    failures.forEach((f) => console.log('  - ' + f));
  }
  process.exit(fail ? 1 : 0);
})();
