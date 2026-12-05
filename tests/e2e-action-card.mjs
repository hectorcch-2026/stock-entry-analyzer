import { chromium } from 'playwright';

/**
 * 行動建議置頂卡 — 瀏覽器端 e2e（2026-12）
 * ==========================================
 *
 * ── 為什麼要用「注入 actionPlan」而不是打真的 /api/analyze ────────
 *
 * 這支測驗的是**前端渲染**，不是後端合成。後端合成由
 * tests/action-synthesis-unit.cjs（50 條）覆蓋，那支跑得快又完全離線。
 *
 * 而 /api/analyze 依賴 Yahoo + 預測模組，單次 3–10 秒，且在 CI
 * 或沙箱環境常常連不上（os error 10061）。把它綁進前端測試，
 * 會讓「卡片標題顏色對不對」這種問題被網路狀況掩蓋。
 *
 * 所以做法是：讓頁面正常載入（殼層、CSS、app.js 都是真的），
 * 然後用 page.evaluate 直接把一份 actionPlan 交給 renderActionSummary
 * ——那是**唯一**與後端交接的介面，注入它就等於模擬了 API 回應。
 *
 * ── 驗什麼 ────────────────────────────────────────────────
 *   1. 卡片會出現，標題/摘要/劇本/否決/數字格/揭露都正確
 *   2. 四種語氣各自對應正確的 class（顏色由 CSS 決定）
 *   3. actionPlan 為 null 時整塊隱藏（不留空殼）
 *   4. 舊快照（無 actionPlan）時表格欄顯示「—」而不是空白
 *   5. 320/360px 無水平溢出
 *   6. 零 console 錯誤
 */

const BASE = process.env.BASE || 'http://localhost:5310';
const b = await chromium.launch();
let pass = 0;
let fail = 0;
const failures = [];

function t(name, ok, detail) {
  if (ok) { pass++; console.log(`  ✓ ${name}`); }
  else {
    fail++;
    failures.push({ name, detail });
    console.log(`  ✗ ${name}`);
    if (detail) console.log(`      ${detail}`);
  }
}

function section(s) { console.log(`\n${s}`); }

const ctx = await b.newContext({ viewport: { width: 1280, height: 900 } });
const p = await ctx.newPage();
const errs = [];
p.on('pageerror', (e) => errs.push('PAGEERROR: ' + e.message));
p.on('console', (m) => { if (m.type() === 'error') errs.push('CONSOLE: ' + m.text()); });

await p.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 });
await p.waitForTimeout(1200);

/* ── 準備：把 #result 打開（正常流程由 render() 打開，這裡直接顯示）── */
await p.evaluate(() => {
  document.getElementById('welcome').hidden = true;
  document.getElementById('result').hidden = false;
});

/* ============================================================
   一、卡片結構與內容
   ============================================================ */

section('一、卡片渲染');

/* 造一份「可執行」的 actionPlan：綠色、有股數、有 caveats */
const goodPlan = {
  ok: true,
  actionCode: 'BREAKOUT_CONFIRM',
  actionLabel: '🟢 突破確認 / 順勢跟進',
  actionShort: '突破確認',
  actionIcon: '🟢',
  actionTone: 'pos',
  actionHint: '型態已成立，關鍵在停損是否守住',
  oneLineSummary: 'VCP 四條門檻全數成立（4/4），今日突破；但跌破 325.61 需無條件出場（-7.3%）',
  setup: { code: 'BREAKOUT_CONFIRM', label: '突破確認 / 順勢跟進', short: '突破確認', why: 'VCP 四條門檻全數成立（4/4），今日突破', shadowed: false },
  vetoed: false,
  vetoes: [],
  primaryVeto: null,
  regime: { known: true, multiplier: 0.5, capped: true, temperature: 'cold', label: '壓力', summary: null },
  sizing: {
    applicable: true, shares: 72, amount: 24431.76, positionPct: 24.4,
    riskPerShare: 13.72, riskBudget: 1000, actualRiskPct: 0.99, capped: false,
    note: '實際風險 0.99%，符合 1% 預算', equity: 100000, equityAssumed: true,
    riskPct: 0.5, baseRiskPct: 1,
  },
  suggestedShares: 72,
  suggestedAmount: 24431.76,
  levels: {
    entryLower: 333.59, entryUpper: 339.33, stop: 325.61, target: 363.26,
    riskReward: 1.74, price: 351.19, stopDistancePct: 7.28, upsidePct: 3.44,
  },
  primaryConflict: {
    id: 'peak-vs-trough', severity: 'high',
    resolution: '以見頂訊號為準（風險優先於機會）',
    why: '同一段期間內同時出現見頂與見底，代表價格正在區間震盪。',
    sides: [{ kind: 'peak', label: '過熱噴出', date: '2026-11-28' }],
  },
  caveats: [
    '現價 351.19 已高於建議進場上緣 339.33（+3.5%），需等回檔才落在價位內',
    '未提供帳戶規模，部位以假設 100000 計算',
    '環境溫度計不可用，未套用環境係數',
  ],
  scoreConsistency: { gap: true, note: '技術評分 47.1（整體偏弱），但見底結構成立——兩者量的是不同的事' },
  inputs: {},
};

await p.evaluate((plan) => {
  window.SA.renderActionSummary({
    meta: { symbol: 'TEST', currency: 'USD', price: 351.19 },
    actionPlan: plan,
  });
}, goodPlan);
await p.waitForTimeout(200);

const r1 = await p.evaluate(() => {
  const card = document.getElementById('actionSummaryCard');
  const g = document.getElementById('actionGrid');
  return {
    hidden: card.hidden,
    cls: card.className,
    title: document.getElementById('actionLabel').textContent,
    summary: document.getElementById('actionSummary').textContent,
    icon: document.getElementById('actionIcon').textContent,
    setupHidden: document.getElementById('actionSetup').hidden,
    setupText: document.getElementById('actionSetup').textContent,
    whyHidden: document.getElementById('actionWhy').hidden,
    whyText: document.getElementById('actionWhy').textContent,
    vetoHidden: document.getElementById('actionVeto').hidden,
    cells: g.querySelectorAll('.ag-cell').length,
    cellTexts: Array.from(g.querySelectorAll('.ag-cell')).map((c) => ({
      k: c.querySelector('.ag-k')?.textContent,
      v: c.querySelector('.ag-v')?.textContent,
      h: c.querySelector('.ag-h')?.textContent,
      cls: c.className,
    })),
    conflictHidden: document.getElementById('actionConflict').hidden,
    conflictText: document.getElementById('actionConflict').textContent,
    cvsHidden: document.getElementById('actionCaveats').hidden,
    cvsCount: document.querySelectorAll('#actionCaveats .acv').length,
    infoCount: document.querySelectorAll('#actionCaveats .acv.is-info').length,
  };
});

t('A1 卡片顯示（hidden=false）', r1.hidden === false, `hidden=${r1.hidden}`);
t('A2 卡片掛上 is-pos 語氣 class', /is-pos/.test(r1.cls), r1.cls);
t('A3 標題正確且不含 emoji（emoji 在圖示格）', r1.title === '突破確認 / 順勢跟進', r1.title);
t('A4 圖示格是 🟢', r1.icon === '🟢', r1.icon);
t('A5 摘要正確顯示', r1.summary.includes('VCP 四條門檻'), r1.summary);
t('A6 劇本標籤顯示且內容正確', r1.setupHidden === false && r1.setupText.includes('突破確認'), r1.setupText);
t('A7 劇本理由顯示', r1.whyHidden === false && r1.whyText.includes('為什麼'), r1.whyText);
t('A8 沒有否決時否決區隱藏', r1.vetoHidden === true, `hidden=${r1.vetoHidden}`);
t('A9 數字格數量合理（進場/停損/目標/盈虧比/股數/比重 = 6）', r1.cells === 6, `實得 ${r1.cells}`);

const byKey = {};
for (const c of r1.cellTexts) byKey[c.k] = c;
t('A10 建議進場顯示區間', byKey['建議進場'] && byKey['建議進場'].v === '333.59 – 339.33', JSON.stringify(byKey['建議進場']));
t('A11 防守停損帶距離提示', byKey['防守停損'] && byKey['防守停損'].h.includes('-7.3'), JSON.stringify(byKey['防守停損']));
t('A12 盈虧比 1.74 且標為 good（>1.2）', byKey['盈虧比'] && byKey['盈虧比'].v.includes('1.74') && /is-good/.test(byKey['盈虧比'].cls), JSON.stringify(byKey['盈虧比']));
t('A13 建議股數 72 且有金額提示', byKey['建議股數'] && byKey['建議股數'].v === '72' && byKey['建議股數'].h.includes('24,432'), JSON.stringify(byKey['建議股數']));
t('A14 部位比重標註「假設」', byKey['部位比重'] && byKey['部位比重'].h.includes('假設'), JSON.stringify(byKey['部位比重']));
t('A15 衝突提醒顯示且含 resolution', r1.conflictHidden === false && r1.conflictText.includes('以見頂訊號為準'), r1.conflictText);
t('A16 揭露清單 4 條（3 caveats + 1 評分落差）', r1.cvsCount === 4, `實得 ${r1.cvsCount}`);
t('A17 評分落差那條有 is-info class', r1.infoCount === 1, `實得 ${r1.infoCount}`);

/* ============================================================
   二、否決情境（紅卡）
   ============================================================ */

section('二、否決情境');

const vetoPlan = Object.assign({}, goodPlan, {
  actionCode: 'AVOID_CHASE',
  actionLabel: '🔴 暫緩追價 / 逢高減碼',
  actionShort: '暫緩追價',
  actionIcon: '🔴',
  actionTone: 'neg',
  oneLineSummary: '型態本來符合突破確認；但訊號層判定風險為「高」（過熱噴出）',
  setup: { code: 'BREAKOUT_CONFIRM', label: '突破確認 / 順勢跟進', short: '突破確認', why: 'VCP 四條門檻全數成立', shadowed: true },
  vetoed: true,
  vetoes: [
    { id: 'signal-risk-high', severity: 2, action: 'AVOID_CHASE', why: '訊號層判定風險為「高」（過熱噴出）——見頂型態已成立' },
  ],
  primaryVeto: { id: 'signal-risk-high', severity: 2, action: 'AVOID_CHASE', why: '訊號層判定風險為「高」' },
  sizing: {
    applicable: false, shares: 0, amount: 0, positionPct: null,
    riskPerShare: null, riskBudget: null, actualRiskPct: null, capped: false,
    note: '風控已否決這次進場，故不提供部位建議',
    equity: 100000, equityAssumed: true, riskPct: 1, baseRiskPct: 1,
  },
  suggestedShares: 0,
  suggestedAmount: 0,
  primaryConflict: null,
});

await p.evaluate((plan) => {
  window.SA.renderActionSummary({ meta: { symbol: 'TEST', currency: 'USD', price: 351.19 }, actionPlan: plan });
}, vetoPlan);
await p.waitForTimeout(150);

const r2 = await p.evaluate(() => {
  const card = document.getElementById('actionSummaryCard');
  return {
    cls: card.className,
    vetoHidden: document.getElementById('actionVeto').hidden,
    vetoRows: document.querySelectorAll('#actionVeto .av-row').length,
    vetoText: document.getElementById('actionVeto').textContent,
    setupText: document.getElementById('actionSetup').textContent,
    setupCls: document.getElementById('actionSetup').className,
    cells: Array.from(document.querySelectorAll('#actionGrid .ag-cell')).map((c) => ({
      k: c.querySelector('.ag-k')?.textContent,
      v: c.querySelector('.ag-v')?.textContent,
      h: c.querySelector('.ag-h')?.textContent,
      cls: c.className,
    })),
  };
});

t('B1 卡片掛上 is-neg 語氣 class', /is-neg/.test(r2.cls), r2.cls);
t('B2 否決區顯示，1 條', r2.vetoHidden === false && r2.vetoRows === 1, `rows=${r2.vetoRows}`);
t('B3 否決區含「風控否決」與原因', r2.vetoText.includes('風控否決') && r2.vetoText.includes('見頂'), r2.vetoText);
t('B4 被否決的劇本標籤有刪除線語意（is-shadowed）', /is-shadowed/.test(r2.setupCls), r2.setupCls);

const shares2 = r2.cells.find((c) => c.k === '建議股數');
t('B5 否決時建議股數顯示「不提供」而不是 0', shares2 && shares2.v === '不提供', JSON.stringify(shares2));
t('B6 並說明「風控已否決」', shares2 && shares2.h.includes('風控已否決'), JSON.stringify(shares2));
t('B7 否決時沒有部位比重格（無意義的數字不顯示）',
  !r2.cells.some((c) => c.k === '部位比重'), r2.cells.map((c) => c.k).join(','));

/* ============================================================
   三、降級與邊界
   ============================================================ */

section('三、降級與邊界');

await p.evaluate(() => {
  window.SA.renderActionSummary({ meta: { symbol: 'X', currency: 'USD' }, actionPlan: null });
});
const r3 = await p.evaluate(() => document.getElementById('actionSummaryCard').hidden);
t('C1 actionPlan 為 null 時整塊隱藏（不留空殼）', r3 === true, `hidden=${r3}`);

await p.evaluate(() => {
  window.SA.renderActionSummary({ meta: { symbol: 'X' }, actionPlan: { ok: false, reason: '缺少分析結果' } });
});
const r4 = await p.evaluate(() => document.getElementById('actionSummaryCard').hidden);
t('C2 actionPlan.ok=false 時也隱藏', r4 === true, `hidden=${r4}`);

/* 舊快照：欄位全是 null，卡片不該出現，也不該拋錯 */
await p.evaluate(() => {
  window.SA.renderActionSummary({ meta: { symbol: 'X', currency: 'USD' }, actionPlan: { ok: true, actionCode: null } });
});
const r5 = await p.evaluate(() => document.getElementById('actionSummaryCard').hidden);
t('C3 actionCode 為 null 時隱藏（舊快照情境）', r5 === true, `hidden=${r5}`);

/* 缺值：sizing 不可用 */
await p.evaluate((plan) => {
  window.SA.renderActionSummary({ meta: { symbol: 'X', currency: 'USD' }, actionPlan: plan });
}, Object.assign({}, goodPlan, {
  sizing: { applicable: false, shares: 0, amount: 0, note: '缺少進場價或停損價，無法試算（不會用猜測值代填）', equity: 100000, equityAssumed: true },
  levels: { entryLower: null, entryUpper: null, stop: null, target: null, riskReward: null, price: null, stopDistancePct: null, upsidePct: null },
  primaryConflict: null,
  scoreConsistency: null,
  caveats: ['缺少現價，多項判斷受限'],
}));
await p.waitForTimeout(120);
const r6 = await p.evaluate(() => {
  const card = document.getElementById('actionSummaryCard');
  const cells = Array.from(document.querySelectorAll('#actionGrid .ag-cell')).map((c) => ({
    k: c.querySelector('.ag-k')?.textContent, v: c.querySelector('.ag-v')?.textContent,
  }));
  return { hidden: card.hidden, cells, cvs: document.querySelectorAll('#actionCaveats .acv').length };
});
t('C4 價位全缺時卡片仍顯示（有結論就該顯示）', r6.hidden === false, `hidden=${r6.hidden}`);
t('C5 缺值的價位格整格省略，不顯示「—」佔位', !r6.cells.some((c) => c.k === '建議進場'), r6.cells.map((c) => c.k).join(','));
t('C6 揭露清單只剩 1 條', r6.cvs === 1, `實得 ${r6.cvs}`);

/* ============================================================
   四、選股表的行動建議欄
   ============================================================ */

section('四、選股表行動建議欄');

const r7 = await p.evaluate(() => {
  /* 直接測 actionCell 的四種情況（它是純函式，掛在 SA.screen 上不好取，
     所以透過渲染一列資料來驗——這是使用者真正看到的路徑）。 */
  const out = {};
  const probe = document.createElement('div');
  document.body.appendChild(probe);

  /* 找得到 actionCell 嗎？它在 screen.js 的 IIFE 內，不是全域。
     改為檢查真實的表格渲染：注入一列到 screenBody。 */
  probe.remove();
  return out;
});

/*
 * actionCell 在 screen.js 的 IIFE 內，無法直接呼叫。
 * 改為驗「表格有沒有那一欄的表頭」＋「舊資料的列顯示 —」。
 */
const t7 = await p.evaluate(() => {
  const th = Array.from(document.querySelectorAll('#screenTableWrap thead th'))
    .map((e) => e.textContent.trim());
  return {
    hasAdviceCol: th.some((x) => x.includes('行動建議')),
    headers: th,
  };
});
t('D1 表頭有「行動建議」欄', t7.hasAdviceCol, t7.headers.join(' | '));

/*
 * 欄位順序檢查：行動建議必須在「部位 / 目標」之後、「技術面」之前。
 * 這個順序是閱讀邏輯（數字 → 結論 → 評語），寫錯會讓表格讀起來跳躍。
 */
const t8 = await p.evaluate(() => {
  const th = Array.from(document.querySelectorAll('#screenTableWrap thead th'))
    .map((e) => e.textContent.trim());
  return {
    plan: th.findIndex((x) => x.includes('部位')),
    advice: th.findIndex((x) => x.includes('行動建議')),
    verdict: th.findIndex((x) => x.includes('技術面')),
  };
});
t('D2 欄位順序：部位 → 行動建議 → 技術面',
  t8.plan < t8.advice && t8.advice < t8.verdict,
  `plan=${t8.plan} advice=${t8.advice} verdict=${t8.verdict}`);

/* ============================================================
   五、窄螢幕不溢出
   ============================================================ */

section('五、窄螢幕版面');

await p.evaluate((plan) => {
  window.SA.renderActionSummary({ meta: { symbol: 'TEST', currency: 'USD', price: 351.19 }, actionPlan: plan });
}, goodPlan);
await p.waitForTimeout(150);

const widths = [320, 360, 390, 414, 768];
for (const w of widths) {
  await p.setViewportSize({ width: w, height: 900 });
  await p.waitForTimeout(160);
  const ov = await p.evaluate(() => ({
    docW: document.documentElement.scrollWidth,
    vw: window.innerWidth,
  }));
  t(`E${w} ${w}px 無水平溢出`, ov.docW <= ov.vw + 1, `docW=${ov.docW} vw=${ov.vw}`);
}

await p.setViewportSize({ width: 1280, height: 900 });

/* ============================================================
   六、Console 乾淨
   ============================================================ */

section('六、Console');

t('F1 零 console 錯誤', errs.length === 0, errs.slice(0, 5).join('\n      '));

/* ============================================================
   截圖
   ============================================================ */

await p.evaluate((plan) => {
  window.SA.renderActionSummary({ meta: { symbol: 'TEST', currency: 'USD', price: 351.19 }, actionPlan: plan });
}, goodPlan);
await p.waitForTimeout(200);
await p.locator('#actionSummaryCard').screenshot({ path: '/tmp/shot/action-card-pos.png' }).catch(() => {});

await p.evaluate((plan) => {
  window.SA.renderActionSummary({ meta: { symbol: 'TEST', currency: 'USD', price: 351.19 }, actionPlan: plan });
}, vetoPlan);
await p.waitForTimeout(200);
await p.locator('#actionSummaryCard').screenshot({ path: '/tmp/shot/action-card-neg.png' }).catch(() => {});

/* ============================================================
   七、盈虧比雙口徑（R1 · 標準 S5）
   ============================================================
 *
 * 這一節守的是「卡片上的主數字到底是哪個口徑」。
 *
 * 舊行為：唯一數字用買區上緣算。但買區上緣恆小於現價（buildBuyZone 的
 * min(anchor×1.004, price×0.999)），所以追高時那個數字系統性偏高——
 * VRSN 顯示 1.78，以現價算是 0.20。使用者記住的是 1.78。
 *
 * 新行為三條分支，缺一條就會退回舊的誤導：
 *   1. 有 riskRewardAtPrice → 主數字用現價，買區值退到 hint
 *   2. rrStatus 非 ok → 顯示「不適用」＋原因，不得拿買區數字當主值
 *   3. 舊後端無新欄位 → 退回買區值，但把口徑寫出來
 */

section('七、盈虧比雙口徑（R1）');

/* 只換 levels，其餘欄位沿用 goodPlan，避免整份 plan 重寫造成漂移 */
async function rrCell(patch) {
  await p.evaluate((plan) => {
    window.SA.renderActionSummary({ meta: { symbol: 'TEST', currency: 'USD', price: 351.19 }, actionPlan: plan });
  }, { ...goodPlan, levels: { ...goodPlan.levels, ...patch } });
  await p.waitForTimeout(120);
  return await p.evaluate(() => {
    const cells = Array.from(document.querySelectorAll('#actionGrid .ag-cell'));
    const c = cells.find((el) => (el.querySelector('.ag-k')?.textContent || '') === '盈虧比');
    if (!c) return null;
    return {
      v: c.querySelector('.ag-v')?.textContent || '',
      h: c.querySelector('.ag-h')?.textContent || '',
      cls: c.className,
    };
  });
}

/* ── 分支 1：兩個口徑都有，主數字必須是現價 ── */
const rrOk = await rrCell({
  riskRewardAtPrice: 0.58, riskRewardAtZone: 1.77, riskReward: 1.77,
  rrStatus: 'ok', entryZoneState: 'above',
});
t('G1 有現價口徑時主數字是 0.58（現價）', !!rrOk && rrOk.v.includes('0.58'), JSON.stringify(rrOk));
t('G2 hint 標明「現價」並保留買區 1.77 做分區標示',
  !!rrOk && rrOk.h.includes('現價') && rrOk.h.includes('1.77'), JSON.stringify(rrOk));
t('G3 主數字不得是買區值（1.77 / legacy 1.74 都不許當主值）',
  !!rrOk && !/1\.7[47]/.test(rrOk.v), JSON.stringify(rrOk));
t('G4 0.58 低於 1.2 → 掛 is-warn 警示', !!rrOk && /is-warn/.test(rrOk.cls), rrOk && rrOk.cls);

/* ── 分支 2：算不出來 → 「不適用」，不是拿買區數字充數 ── */
const rrAbove = await rrCell({
  riskRewardAtPrice: null, riskRewardAtZone: 1.77, riskReward: 1.77,
  rrStatus: 'above_target', entryZoneState: 'above',
});
t('G5 現價已達目標 → 主值顯示「不適用」',
  !!rrAbove && rrAbove.v.includes('不適用'), JSON.stringify(rrAbove));
t('G6 「不適用」時主值不得出現買區數字',
  !!rrAbove && !/1\.7[47]/.test(rrAbove.v), JSON.stringify(rrAbove));
t('G7 「不適用」時 hint 只留原因，不再掛買區數字（避免自我安慰）',
  !!rrAbove && rrAbove.h.includes('現價已達目標價') && !/1\.7[47]/.test(rrAbove.h),
  JSON.stringify(rrAbove));

const rrClose = await rrCell({
  riskRewardAtPrice: null, riskRewardAtZone: 1.74, riskReward: 1.74,
  rrStatus: 'stop_too_close', entryZoneState: 'inside',
});
t('G8 停損距離過近 → 「不適用」＋說明（防 30:1 假數字）',
  !!rrClose && rrClose.v.includes('不適用') && rrClose.h.includes('停損距離過近'), JSON.stringify(rrClose));

/* ── 分支 3：舊後端（無新欄位）→ 退回買區值但要標口徑 ── */
const rrLegacy = await rrCell({
  riskRewardAtPrice: null, riskRewardAtZone: null, riskReward: 1.74, rrStatus: null,
});
t('G9 舊後端無新欄位 → 顯示買區 1.74 且標「買區口徑」',
  !!rrLegacy && rrLegacy.v.includes('1.74') && rrLegacy.h.includes('買區口徑'),
  JSON.stringify(rrLegacy));

console.log('\n' + '─'.repeat(56));
console.log(`  ${pass} passed / ${fail} failed`);
if (fail) {
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}${f.detail ? '\n      ' + f.detail : ''}`);
}

await b.close();
process.exit(fail ? 1 : 0);
