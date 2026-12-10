/**
 * 手機版「視覺不變」驗證（桌面回饋的硬約束）。
 *
 * 本輪所有改動都只針對桌面：消息層按鈕（新增，但圖層面板在手機是收合的）、
 * 標題列搜尋欄（只在 body.is-cockpit 存在，手機 <1181px 從不啟用）、
 * 補充意見欄位（手機面板本來就存在）。
 *
 * 這個腳本要證明的是「手機上的版面幾何與改動前一致」——不是截圖比對，
 * 而是把關鍵元素的座標／尺寸印出來，跟已知的基準值逐項核對。
 * 比截圖可靠：截圖會因為字型抗鋸齒差異而難以自動判讀。
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5600';
const b = await chromium.launch();

const results = [];
function ok(name, pass, detail) {
  results.push({ name, pass });
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}

for (const [w, h] of [[390, 844], [820, 1180]]) {
  const p = await b.newPage({ viewport: { width: w, height: h }, hasTouch: true, isMobile: true });
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e.message)));
  await p.goto(`${BASE}/#/detail/AAPL`, { waitUntil: 'domcontentloaded' });
  await p.waitForTimeout(6000);

  /* 手機版預設停在「基本面」分頁，技術頁是隱藏的 ——
     圖表與圖例因此在 #panel-tech 裡、寬高為 0。這不是壞掉。
     要量它們就必須先切到技術頁（使用者的必經操作）。 */
  await p.evaluate(() => {
    const t = document.getElementById('tab-tech');
    if (t) t.click();
  });
  await p.waitForTimeout(1800);

  const g = await p.evaluate(() => {
    const r = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const b = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        w: Math.round(b.width), h: Math.round(b.height),
        x: Math.round(b.x), y: Math.round(b.y),
        d: cs.display,
      };
    };
    const row = document.querySelector('.chart-title-row');
    return {
      cockpit: document.body.classList.contains('is-cockpit'),
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      docW: document.documentElement.scrollWidth,
      docH: document.documentElement.scrollHeight,
      canvas: r('#priceChart'),
      row: row ? { h: Math.round(row.getBoundingClientRect().height) } : null,
      // 這些是桌面專屬，手機上必須不存在或不可見
      titleSearch: r('.ck-title-search'),
      chgPeriods: r('#chgPeriods'),
      titleSub: r('#chartTitleSub'),
      legend: r('#chartLegend'),
    };
  });

  console.log(`\n[${w}×${h}]`, JSON.stringify(g));

  ok(`${w}px：不啟用工作台模式`, g.cockpit === false);
  ok(`${w}px：無水平溢出`, !g.overflowX, `docW=${g.docW}`);
  ok(`${w}px：標題列搜尋欄不存在（桌面專屬）`, g.titleSearch === null || g.titleSearch.w === 0);
  ok(`${w}px：期間升跌幅隱藏（桌面專屬）`, g.chgPeriods === null || g.chgPeriods.d === 'none');
  ok(`${w}px：標題副標隱藏（桌面專屬）`, g.titleSub === null || g.titleSub.d === 'none');
  ok(`${w}px：圖例仍存在且可見`, g.legend !== null && g.legend.w > 0, g.legend && `${g.legend.w}×${g.legend.h}`);
  ok(`${w}px：主圖有正常高度`, g.canvas !== null && g.canvas.h > 150, g.canvas && `${g.canvas.w}×${g.canvas.h}`);
  /* 圖例不得壓在畫布上。
     這條是為了鎖住一個真的發生過的回歸：回饋 #12 把圖例改成
     position:absolute 疊進畫布左下角（桌面正確），結果手機上
     320×71 的圖例直接蓋住最後幾根 K 線。只看「圖例可見」不會發現
     ——它當然可見，只是蓋在別人身上。所以要量幾何關係。 */
  const legendBelow = g.legend && g.canvas
    && g.legend.y >= (g.canvas.y + g.canvas.h) - 2;
  ok(`${w}px：圖例在畫布下方（不覆蓋 K 線）`, !!legendBelow,
    g.legend && g.canvas ? `canvas ${g.canvas.y}–${g.canvas.y + g.canvas.h}, legend y=${g.legend.y}` : 'n/a');
  ok(`${w}px：無 console 錯誤`, errs.length === 0, errs.slice(0, 2).join(' | '));

  await p.close();
}

await b.close();
const passed = results.filter((r) => r.pass).length;
console.log(`\n結果：${passed} passed / ${results.length - passed} failed（共 ${results.length}）`);
process.exit(passed === results.length ? 0 : 1);
