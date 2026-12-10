/**
 * 「補充意見」回歸驗證。
 *
 * 使用者原話：「這個頁面把『補充意見』功能也一併刪除了，請你在這個頁面上
 * 把『補充意見』功能補回來，恢復它原本的介面與操作行為，並確認它能與
 * 頁面現有的其他功能正常整合、不影響既有流程。」
 *
 * 這個測試要證明的是**使用者能感知到的行為**，不是「DOM 裡有個 textarea」。
 * 原本的失敗正是後者成立而前者不成立：
 *   · textarea 在 DOM 裡（11 個），但 display:none，一個都看不到
 *   · 送出後 marks 清空、render() 重畫 → 剛寫的字連同輸入框一起被
 *     「重置」成空白，只留下底部那行筆數 +1
 * 所以以下每一條都量「看不看得見」與「還在不在」。
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:5600';
const results = [];
function ok(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1528, height: 980 } });
const errs = [];
page.on('pageerror', (e) => errs.push(String(e.message)));

await page.goto(`${BASE}/#/detail/AAPL`, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(6000);

await page.click('#dfFab');
await page.waitForTimeout(800);

// ---- 1. 不用先評分就看得到「補充意見」欄位 ----
const visible = await page.evaluate(() => {
  const body = document.getElementById('dfBody');
  const tas = Array.from(body.querySelectorAll('textarea[data-note]'));
  const shown = tas.filter((t) => {
    const cs = getComputedStyle(t);
    const r = t.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 40 && r.height > 10;
  });
  return {
    total: tas.length,
    shown: shown.length,
    placeholder: tas.length ? tas[0].getAttribute('placeholder') : '',
    firstRated: tas.length ? tas[0].closest('.df-c').classList.contains('rated') : null,
  };
});
ok('每個元件都有補充欄位', visible.total >= 5, `total=${visible.total}`);
ok('未評分時補充欄位就可見', visible.shown === visible.total && !visible.firstRated,
  `shown=${visible.shown}/${visible.total} rated=${visible.firstRated}`);
ok('placeholder 說明它是什麼', /補充/.test(visible.placeholder), visible.placeholder);

const genVis = await page.evaluate(() => {
  const g = document.getElementById('dfGeneral');
  const r = g.getBoundingClientRect();
  return { w: Math.round(r.width), h: Math.round(r.height), ph: g.getAttribute('placeholder') };
});
ok('全站補充意見欄位可見', genVis.w > 100 && genVis.h > 20, `${genVis.w}×${genVis.h}`);

// ---- 2. 只留言、不評分，可以送出 ----
const stamp = 'E2E-補充-' + Date.now();
const noteBefore = await page.evaluate(() => {
  return fetch('/api/demo-feedback', { cache: 'no-store' })
    .then((r) => r.json()).then((j) => (j.items || []).length);
});

await page.evaluate((txt) => {
  const body = document.getElementById('dfBody');
  const ta = body.querySelector('textarea[data-note]');
  ta.focus();
  ta.value = txt;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}, stamp);
await page.waitForTimeout(300);

const badge = await page.evaluate(() => {
  const c = document.getElementById('dfCount');
  return { hidden: c.hidden, text: c.textContent };
});
ok('只打字也被算成一筆待送出', badge.hidden === false, `badge=${badge.text}`);

await page.click('#dfSend');
await page.waitForTimeout(2500);

const noteAfter = await page.evaluate(() => {
  return fetch('/api/demo-feedback', { cache: 'no-store' })
    .then((r) => r.json()).then((j) => (j.items || []).length);
});
ok('只留言不評分也能存檔', noteAfter === noteBefore + 1, `${noteBefore} → ${noteAfter}`);

// ---- 3. 送出後「我剛寫的話」還在畫面上（這是最關鍵的一條）----
const afterSubmit = await page.evaluate(() => {
  const body = document.getElementById('dfBody');
  const sents = Array.from(body.querySelectorAll('.df-sent'));
  return {
    count: sents.length,
    text: sents.length ? sents[0].textContent : '',
    vis: sents.length ? getComputedStyle(sents[0]).display !== 'none' : false,
  };
});
ok('送出後出現「已送出」區塊', afterSubmit.count >= 1, `count=${afterSubmit.count}`);
ok('已送出區塊可見', afterSubmit.vis);
ok('已送出區塊保留了剛寫的內容', afterSubmit.text.includes(stamp), afterSubmit.text.slice(0, 60));

// ---- 4. 已送出的內容不會被重複送出（唯讀，不回填輸入框）----
const taEmpty = await page.evaluate(() => {
  const body = document.getElementById('dfBody');
  const ta = body.querySelector('textarea[data-note]');
  return ta ? ta.value : null;
});
ok('輸入框已清空（不會重複送出同一段）', taEmpty === '', JSON.stringify(taEmpty));

// ---- 5. 不影響既有流程：評分照樣可用、既有資料照樣讀得到 ----
await page.evaluate(() => {
  const body = document.getElementById('dfBody');
  const card = body.querySelectorAll('.df-c')[1];
  card.querySelector('.btns button[data-r="bad"]').click();
});
await page.waitForTimeout(400);
const rating = await page.evaluate(() => {
  const body = document.getElementById('dfBody');
  const card = body.querySelectorAll('.df-c')[1];
  const on = card.querySelector('.btns button.on');
  return { on: on ? on.getAttribute('data-r') : null, rated: card.classList.contains('rated') };
});
ok('評分按鈕仍可運作', rating.on === 'bad' && rating.rated, JSON.stringify(rating));

const totals = await page.evaluate(() => {
  const st = document.getElementById('dfStat');
  return st ? st.textContent : '';
});
ok('底部仍顯示累積筆數', /累積|標記/.test(totals), totals);

// ---- 6. 手機版不受影響 ----
const mob = await browser.newPage({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});
const mErr = [];
mob.on('pageerror', (e) => mErr.push(String(e.message)));
await mob.goto(`${BASE}/#/detail/AAPL`, { waitUntil: 'domcontentloaded' });
await mob.waitForTimeout(5000);
await mob.click("#dfFab");
await mob.waitForTimeout(700);
const mInfo = await mob.evaluate(() => {
  const p = document.getElementById('dfPanel');
  const r = p.getBoundingClientRect();
  const ta = p.querySelector('textarea[data-note]');
  const tr = ta ? ta.getBoundingClientRect() : null;
  return {
    open: p.classList.contains('open'),
    panelW: Math.round(r.width),
    taVisible: tr ? (tr.width > 40 && tr.height > 10) : false,
    overflowX: document.documentElement.scrollWidth > 390,
  };
});
ok('手機版面板正常開啟', mInfo.open && mInfo.panelW > 300, `${mInfo.panelW}px`);
ok('手機版補充欄位可見', mInfo.taVisible);
ok('手機版無水平溢出', !mInfo.overflowX);
ok('手機版無 console 錯誤', mErr.length === 0, mErr.slice(0, 2).join(' | '));
await mob.close();

ok('桌面版無 console 錯誤', errs.length === 0, errs.slice(0, 2).join(' | '));

await browser.close();
const passed = results.filter((r) => r.pass).length;
console.log(`\n結果：${passed} passed / ${results.length - passed} failed（共 ${results.length}）`);
process.exit(passed === results.length ? 0 : 1);
