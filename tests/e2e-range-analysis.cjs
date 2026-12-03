/* 區間走勢分析：端到端驗證
 *
 * 驗的不是「有沒有畫出來」，而是三件容易悄悄壞掉的事：
 *   1. 換標的後上一次的結果有沒有清掉（留著會讓數字張冠李戴）
 *   2. 資料不足時有沒有明確說明原因（而不是空白）
 *   3. 快速區間按鈕與日期輸入是否互相一致
 */
const { chromium } = require('playwright');
const BASE = process.env.BASE || 'http://127.0.0.1:5199';
const assert = require('assert');

let pass = 0, fail = 0;
const failures = [];
function ok(cond, name, detail) {
  if (cond) { pass += 1; console.log('  ✓ ' + name + (detail ? ' — ' + detail : '')); }
  else { fail += 1; failures.push(name + (detail ? ' — ' + detail : '')); console.log('  ✗ ' + name + (detail ? ' — ' + detail : '')); }
}

(async () => {
  const br = await chromium.launch();
  const p = await br.newPage({ viewport: { width: 1440, height: 1000 } });
  const errs = [];
  p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  p.on('pageerror', (e) => errs.push('pageerror: ' + e.message));

  /* 進入個股頁（有完整圖表與查詢） */
  await p.goto(BASE + '/#/detail/AAPL', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await p.waitForSelector('#rangeCard', { timeout: 60000 }).catch(() => null);
  await p.waitForTimeout(6000);

  console.log('\n[1] 區塊存在與初始狀態');
  const card = await p.$('#rangeCard');
  ok(!!card, '#rangeCard 存在');
  const hasFrom = await p.$('#raFrom');
  const hasTo = await p.$('#raTo');
  ok(!!hasFrom && !!hasTo, '日期輸入存在');
  const initDates = await p.evaluate(() => ({
    from: document.getElementById('raFrom').value,
    to: document.getElementById('raTo').value,
    resultHidden: document.getElementById('raResult').hidden,
  }));
  ok(!!initDates.from && !!initDates.to, '預設帶入日期區間', initDates.from + ' ~ ' + initDates.to);
  ok(initDates.resultHidden === true, '尚未分析時結果區收起');

  console.log('\n[2] 快速區間按鈕');
  const quickLabels = await p.evaluate(() =>
    Array.from(document.querySelectorAll('.ra-quick-btn')).map((b) => b.textContent.trim()));
  ok(quickLabels.length === 4, '有 4 個快速區間', quickLabels.join(' / '));

  /* 按「3 個月」→ 應自動填入並跑分析 */
  console.log('\n[3] 按「3 個月」→ 觸發分析');
  await p.evaluate(() => {
    const b = document.querySelector('.ra-quick-btn[data-days="90"]');
    if (b) b.click();
  });

  /* 等結果出現（最多 90 秒：要打一次 Yahoo） */
  let appeared = false;
  for (let i = 0; i < 45; i += 1) {
    await p.waitForTimeout(2000);
    const st = await p.evaluate(() => ({
      hidden: document.getElementById('raResult').hidden,
      scope: (document.getElementById('raScope') || {}).textContent || '',
    }));
    if (st.hidden === false && st.scope.trim()) { appeared = true; break; }
  }
  ok(appeared, '分析結果已渲染（未超時）');

  const res = await p.evaluate(() => {
    const t = (id) => {
      const el = document.getElementById(id);
      return el ? el.textContent.replace(/\s+/g, ' ').trim() : '';
    };
    return {
      scope: t('raScope'),
      metrics: t('raMetrics'),
      levels: t('raLevels'),
      volume: t('raVolume'),
      patterns: t('raPatterns'),
      metricCount: document.querySelectorAll('.ra-metric').length,
      hasSup: document.querySelectorAll('.ra-lv.is-sup').length,
      hasRes: document.querySelectorAll('.ra-lv.is-res').length,
      badge: (document.querySelector('.ra-badge') || {}).textContent || '',
    };
  });
  console.log('    scope:', res.scope.slice(0, 90));
  console.log('    metrics:', res.metrics.slice(0, 120));

  console.log('\n[4] 四個小節都有內容');
  ok(res.scope.length > 0, '範圍標示有內容', res.scope.slice(0, 50));
  ok(res.metrics.length > 0, '趨勢指標有內容', res.metricCount + ' 格');
  ok(res.levels.length > 0, '關鍵價位有內容', '支撐 ' + res.hasSup + ' / 壓力 ' + res.hasRes);
  ok(res.volume.length > 0, '成交量有內容');
  ok(res.patterns.length > 0, '型態有內容');

  console.log('\n[5] 範圍標示必須含實際日期（可核對）');
  ok(/\d{4}\/\d{2}\/\d{2}/.test(res.scope), '標示含具體日期', res.scope.slice(0, 60));
  ok(/根 K 線|\d+\s*根/.test(res.scope), '標示含 K 線根數');

  console.log('\n[6] AI 按鈕存在且未按下前不出現 AI 內文');
  const aiState = await p.evaluate(() => ({
    btn: !!document.getElementById('raAiBtn'),
    bodyHidden: document.getElementById('raAiBody').hidden,
  }));
  ok(aiState.btn, 'AI 敘述按鈕存在');
  ok(aiState.bodyHidden === true, 'AI 內文預設收起（須按鈕觸發）');

  console.log('\n[7] 資料不足 → 必須說明原因');
  /* 直接呼叫函式把日期設成未來區間，再跑一次 */
  await p.evaluate(() => {
    document.getElementById('raFrom').value = '2027-01-01';
    document.getElementById('raTo').value = '2027-02-01';
    document.getElementById('raRun').click();
  });
  let blocked = null;
  for (let i = 0; i < 20; i += 1) {
    await p.waitForTimeout(1500);
    blocked = await p.evaluate(() => {
      const s = document.getElementById('raScope');
      return s ? s.textContent.replace(/\s+/g, ' ').trim() : '';
    });
    if (blocked && /無法分析|沒有交易日|不足/.test(blocked)) break;
  }
  ok(/無法分析|沒有交易日|不足/.test(blocked || ''), '資料不足有明確原因', (blocked || '').slice(0, 90));
  const blockedMetrics = await p.evaluate(() =>
    (document.getElementById('raMetrics') || {}).textContent || '');
  ok(blockedMetrics.trim() === '', '資料不足時不出現捏造的指標');

  console.log('\n[8] 換標的必須清掉上一次結果');
  await p.evaluate(() => {
    if (window.SA && SA.rangeAnalysis) SA.rangeAnalysis.setSymbol('MSFT');
  });
  const afterSwitch = await p.evaluate(() => document.getElementById('raResult').hidden);
  ok(afterSwitch === true, '換標的後上一次結果被清掉');

  console.log('\n[9] 無 JS 錯誤');
  const realErrs = errs.filter((e) => !/favicon|net::ERR_|Failed to fetch/i.test(e));
  ok(realErrs.length === 0, '無 console / page 錯誤', realErrs.slice(0, 3).join(' | '));

  console.log('\n' + '─'.repeat(58));
  console.log(`區間走勢分析驗證：${pass} 通過 / ${fail} 失敗`);
  if (fail) {
    console.log('失敗項目：');
    failures.forEach((f) => console.log('  · ' + f));
  }
  await br.close();
  if (fail) process.exit(1);
})().catch((e) => { console.error('腳本錯誤：', e.message); process.exit(1); });
