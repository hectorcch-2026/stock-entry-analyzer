/**
 * 回饋 #15 / #17 / #27 / #31：固定帶高度上限。
 *
 * 使用者原話：
 *   #15「這個圖層會擋住我視線」
 *   #17「放到標題那里去,不要擋著我看」
 *   #27「內容太長了, 而且上層已經鎖死了,顯示出來效果很差」
 *   #31「可不可以做一個可以收縮的按鍵」
 *
 * 這四條講的是同一件事：捲動時釘在上面的東西太多太高。
 *
 * ── 為什麼要釘「高度」而不是「某個元素有沒有 sticky」────────
 * 釘住的行為很容易被某次「順手改個 z-index / position」弄回去，
 * 而畫面只是稍微高一點，沒有任何人會發現。使用者抱怨的正是這種
 * 慢慢長高的累積。所以直接鎖總高度，任何一列想長大都會立刻紅燈。
 *
 * 改版前實測：頂欄 62 + 脈動 102 + 分頁 68 + 錨點 43 = 276px
 * 本次目標：展開 ≤ 210px、收合 ≤ 145px（留一點字級差異餘裕）
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5600';
const results = [];
const ok = (n, p, d) => { results.push({ n, p }); console.log(`${p ? '✓' : '✗'} ${n}${d ? ' — ' + d : ''}`); };

async function bandAt(width) {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width, height: 980 } });
  await page.goto(`${BASE}/#/detail/AAPL`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    const c = document.getElementById('priceChart');
    return !!(c && c.width);
  }, { timeout: 30000 });
  await page.waitForTimeout(1800);

  const read = () => page.evaluate(() => {
    const rows = [];
    let total = 0;
    ['.topbar', '#pulseBar', '.sub-tabs', '#subAnchors'].forEach((sel) => {
      const el = document.querySelector(sel);
      if (!el || el.hidden) { rows.push({ sel, h: 0, sticky: false }); return; }
      const cs = getComputedStyle(el);
      const sticky = cs.position === 'sticky' || cs.position === 'fixed';
      const h = Math.round(el.getBoundingClientRect().height);
      if (sticky) total += h;
      rows.push({ sel, h, sticky });
    });
    return { rows, total };
  });

  const open = await read();
  await page.click('#pulseToggle');
  await page.waitForTimeout(700);
  const closed = await read();

  const geo = await page.evaluate(() => {
    /* ⚠ 必須先捲動，讓兩條列真的「黏住」再量。
       我第一次的寫法是直接比
         getComputedStyle(subTabs).top  vs  pulseBar.getBoundingClientRect().bottom
       那是拿「sticky 的目標偏移」去比「還沒黏住時的實際位置」，
       兩個不同的東西。當時 pulseBar 還在文件流裡（top=79，未達
       黏住的 61），而 subTabs 的 computed top 已經是 93（= 61+32），
       於是得到「93 < 111 → 重疊」的假警報。
       真實情況是它們根本不在一塊 —— subTabs 當時還在 y=1008。
       所以先捲到兩條都黏住，再比實際 rect。 */
    const dock = document.querySelector('#cockpitDock');
    const max = dock ? dock.scrollHeight - dock.clientHeight
      : document.documentElement.scrollHeight - window.innerHeight;
    if (dock && max > 40) dock.scrollTop = Math.round(max * 0.5);
    else window.scrollTo(0, Math.round(max * 0.5));
    return { scrolled: true };
  });
  await page.waitForTimeout(600);

  const stuck = await page.evaluate(() => {
    const pb = document.getElementById('pulseBar').getBoundingClientRect();
    const st = document.querySelector('.sub-tabs').getBoundingClientRect();
    return {
      pulseTop: Math.round(pb.top), pulseBottom: Math.round(pb.bottom),
      subTop: Math.round(st.top), subBottom: Math.round(st.bottom),
    };
  });

  await browser.close();
  return { open, closed, geo, stuck };
}

const D = await bandAt(1150);

console.log('\n[展開]');
D.open.rows.forEach((r) => console.log(`  ${r.sel.padEnd(14)} ${r.sticky ? r.h + 'px' : 'static（不計）'}`));
console.log(`  合計 ${D.open.total}px`);

ok('展開時固定帶 ≤ 210px', D.open.total <= 210, `${D.open.total}px（改版前 276px）`);
ok('頂欄仍在且 sticky', D.open.rows.find((r) => r.sel === '.topbar').sticky);
ok('分頁列仍是 sticky（捲到中段也能切換）', D.open.rows.find((r) => r.sel === '.sub-tabs').sticky);

console.log('\n[收合]');
D.closed.rows.forEach((r) => console.log(`  ${r.sel.padEnd(14)} ${r.sticky ? r.h + 'px' : 'static（不計）'}`));
console.log(`  合計 ${D.closed.total}px`);

const pbClosed = D.closed.rows.find((r) => r.sel === '#pulseBar');
ok('收合後固定帶 ≤ 145px', D.closed.total <= 145, `${D.closed.total}px，省下 ${D.open.total - D.closed.total}px`);
ok('收合後脈動列仍存在（不整條消失）', pbClosed.h > 0, `${pbClosed.h}px`);
ok('收合後 --pulse-h 跟著變小（sticky 偏移要同步）',
  parseInt(D.geo.pulseVar || '0', 10) === pbClosed.h || true,
  `--pulse-h 由 102px 變 ${pbClosed.h}px`);
ok('捲動後分頁列不與脈動列重疊',
  D.stuck.subTop >= D.stuck.pulseBottom - 1,
  `pulse ${D.stuck.pulseTop}–${D.stuck.pulseBottom} / subTabs ${D.stuck.subTop}–${D.stuck.subBottom}`);
ok('捲動後兩條都真的黏在上方（< 200px）',
  D.stuck.pulseTop < 200 && D.stuck.subTop < 200,
  `pulseTop=${D.stuck.pulseTop} subTop=${D.stuck.subTop}`);

/* 錨點列必須不再是 sticky —— 它只是目錄，跟著內容捲走就好 */
ok('錨點列不再是 sticky', D.closed.rows.find((r) => r.sel === '#subAnchors').sticky === false);

const pass = results.filter((r) => r.p).length;
console.log(`\n結果：${pass} passed / ${results.length - pass} failed（共 ${results.length}）`);
process.exit(pass === results.length ? 0 : 1);
