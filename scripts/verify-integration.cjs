/**
 * 看盤工作台模組整合 — 瀏覽器層實測（需已啟動 server）
 * ==========================================================================
 *
 * 這支**不進 test:offline**，因為它需要一個真的能回答 /api/analyze 的
 * 伺服器（每次 3–10 秒），放進離線套件會讓 CI 從「幾十秒」變成「十幾分鐘」，
 * 而且冷啟動沒有網路時必然紅。
 *
 * 它與 tests/integration-conflicts-unit.cjs 的分工：
 *   · 單測（test:offline）：驗結構與接線，秒級、無依賴
 *   · 本檔：驗**數字**——真的只打 1 次帳本、真的停在 AAPL、真的零 console 錯誤
 *
 * 兩者都要。只驗結構會漏「接對了但條件寫錯」；只驗數字則無法在 CI 跑。
 *
 * 用法：
 *   1. 另開一個終端：PORT=5177 node server.js
 *   2. BASE=http://127.0.0.1:5177 node scripts/verify-integration.cjs
 *
 * 判準（修正前的實測值 → 修正後）：
 *   進站帳本請求        4 次 → 1 次
 *   帳本請求 payload    limit=200 → limit=1
 *   連切 5 檔後 sym     META → AAPL
 *   查無結果的 console  一條 500 → 零
 */
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://127.0.0.1:5177';

const STATE = `(function(){var s=window.SA&&window.SA.state;if(!s)return null;
  return {sym:(s.data&&s.data.meta&&s.data.meta.symbol)||null,
          picks:(s.pickEvents||[]).length};})()`;

(async () => {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  const reqs = [];
  const errs = [];
  p.on('request', (r) => {
    const u = r.url();
    if (u.includes('/api/')) reqs.push(u.replace(BASE, '').split('&_=')[0]);
  });
  p.on('pageerror', (e) => errs.push('PAGEERROR ' + e.message));
  p.on('console', (m) => { if (m.type() === 'error') errs.push('CONSOLE ' + m.text().slice(0, 140)); });

  const count = (frag) => reqs.filter((u) => u.includes(frag)).length;

  console.log('=== 1. 單次進站：帳本請求 ===');
  await p.goto(BASE + '/?symbol=AAPL', { waitUntil: 'networkidle', timeout: 90000 });
  await p.waitForTimeout(3500);

  const ledgerAll = reqs.filter((u) => u.includes('/api/tracker?') && !u.includes('/status'));
  console.log('  /api/tracker? 總數:', ledgerAll.length, '（修正前為 4）');
  ledgerAll.forEach((u) => console.log('    ' + u));
  const badScan = ledgerAll.filter((u) => u.includes('limit=200'));
  console.log('  仍抓 limit=200 的:', badScan.length, '（應為 0）');

  console.log('\n=== 2. 連續切標的 5 檔：最終 state 與遲到回應 ===');
  reqs.length = 0;
  const chain = ['MSFT', 'NVDA', 'TSLA', 'META', 'AAPL'];
  for (const s of chain) {
    await p.evaluate((x) => { location.hash = '#/detail/' + x; }, s);
    await p.waitForTimeout(80);
  }
  await p.waitForTimeout(9000);
  const st = await p.evaluate(STATE);
  console.log('  最終 sym:', st && st.sym, '（應為 AAPL）');
  console.log('  判定:', st && st.sym === 'AAPL' ? 'PASS' : 'FAIL');
  const evs = reqs.filter((u) => u.includes('/events'));
  console.log('  events 請求:', evs.length, '| analyze 請求:', count('/api/analyze'));

  console.log('\n=== 3. 快取重用：同一檔連查兩次 ===');
  reqs.length = 0;
  await p.evaluate(() => { location.hash = '#/detail/MSFT'; });
  await p.waitForTimeout(5000);
  await p.evaluate(() => { location.hash = '#/detail/AAPL'; });
  await p.waitForTimeout(4000);
  await p.evaluate(() => { location.hash = '#/detail/MSFT'; });
  await p.waitForTimeout(4000);
  const ledger2 = reqs.filter((u) => u.includes('/api/tracker?') && !u.includes('/status'));
  console.log('  三次切換的帳本請求:', ledger2.length);
  ledger2.forEach((u) => console.log('    ' + u));

  console.log('\n=== 4. 不存在的標的 ===');
  reqs.length = 0; errs.length = 0;
  await p.evaluate(() => { location.hash = '#/detail/ZZZZNOTREAL'; });
  await p.waitForTimeout(8000);
  const st4 = await p.evaluate(STATE);
  const ui = await p.evaluate(`({errVisible: !document.getElementById('errorBox').hidden,
                                 resultHidden: document.getElementById('result').hidden})`);
  console.log('  state.sym:', st4 && st4.sym, '| 錯誤卡:', ui.errVisible, '| 結果隱藏:', ui.resultHidden);
  console.log('  錯誤訊息:', errs.length ? errs.join(' | ') : '（無）');

  console.log('\n=== 5. 名稱輸入（騰訊）走不重複路徑 ===');
  reqs.length = 0;
  await p.evaluate(() => { location.hash = '#/predict'; });
  await p.waitForTimeout(700);
  await p.fill('#symbolInput', 'AAPL');
  await p.press('#symbolInput', 'Enter');
  await p.waitForTimeout(7000);
  const st5 = await p.evaluate(STATE);
  const ledger3 = reqs.filter((u) => u.includes('/api/tracker?') && !u.includes('/status'));
  console.log('  state.sym:', st5 && st5.sym, '| 帳本請求:', ledger3.length);
  ledger3.forEach((u) => console.log('    ' + u));

  console.log('\n=== 錯誤彙總 ===');
  console.log(errs.length ? errs.join('\n') : '（無）');
  await b.close();
})();
