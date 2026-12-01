/**
 * VCP 候選池頁 — 端到端驗證
 *
 * 驗證「使用者真的看得到什麼」，而不是「API 回了什麼」。
 * 這一支要能抓到的問題類型：
 *   · 導航點了沒反應（路由沒接上）
 *   · 頁面一片空白（容器存在但沒渲染）
 *   · 說明文字消失（依賴資料才畫 → 空池時整段不見）
 *   · 掃描中毫無回饋（使用者以為當掉）
 *   · 把候選清單誤標成買進建議
 *
 * 用法（需要執行中的伺服器）：
 *   npm run test:e2e-vcp                    # 預設打 http://127.0.0.1:5177
 *   BASE=http://127.0.0.1:5199 npm run test:e2e-vcp
 *
 * 注意：本測試會真的觸發一次背景掃描（500 檔 × 5 年，實測 90 秒以上）。
 * 若要避免，先讓伺服器跑過一次 /api/vcp-pool 產生當日快照，或帶 preview=1
 * 的既有快照。測試本身對「掃描中」的狀態也有斷言，所以不預先建快照也能過，
 * 只是會久一點。
 */
import { chromium } from 'playwright';

const BASE = process.env.BASE || process.env.VCP_E2E_BASE || 'http://127.0.0.1:5177';
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1280, height: 1000 } });
const p = await ctx.newPage();

const errs = [];
p.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
p.on('pageerror', (e) => errs.push('PAGEERROR: ' + e.message));

let pass = 0;
let fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log(`  ✓ ${label}` + (extra ? `  ${extra}` : '')); }
  else { fail++; console.log(`  ✗ ${label}` + (extra ? `  ${extra}` : '')); }
}

console.log('\n=== A. 導航與容器 ===\n');

await p.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await p.waitForTimeout(1200);

const navCount = await p.locator('#mainNav [data-route="vcp"]').count();
ok(navCount === 1, '左側導航有「VCP 突破」項目', `找到 ${navCount} 個`);

// 點導航進頁面
await p.click('#mainNav [data-route="vcp"]');
await p.waitForTimeout(1500);

const visible = await p.evaluate(() => {
  const v = document.getElementById('viewVcp');
  if (!v) return { exists: false };
  return {
    exists: true,
    shown: !v.hidden,
    // 「有內容」的判準：卡片數量 > 0 且高度 > 200px
    cards: v.querySelectorAll('.card').length,
    height: v.getBoundingClientRect().height,
    hash: location.hash,
  };
});
ok(visible.exists, 'index.html 有 #viewVcp 容器');
ok(visible.shown, '點導航後 viewVcp 顯示（未 hidden）', `hash=${visible.hash}`);
ok(visible.cards >= 3, '頁面有多個卡片區塊', `${visible.cards} 張卡`);
ok(visible.height > 200, '頁面有實際高度（不是空白）', `${Math.round(visible.height)}px`);

console.log('\n=== B. 核心文案（不依賴資料就必須存在）===\n');

const copy = await p.evaluate(() => {
  const t = (id) => {
    const el = document.getElementById(id);
    return el ? el.textContent.trim() : '';
  };
  const v = document.getElementById('viewVcp');
  return {
    disclaimer: t('vcpDisclaimer'),
    // 指標說明是「規格」，空池時也必須在
    hardDocs: document.querySelectorAll('#vcpHardDocs .vcp-doc-item').length,
    rankDocs: document.querySelectorAll('#vcpRankDocs .vcp-doc-item').length,
    // 所有指標標題是否都帶 !
    hardTitles: Array.from(document.querySelectorAll('#vcpHardDocs .vcp-doc-k'))
      .map((e) => e.textContent.trim()),
    rankTitles: Array.from(document.querySelectorAll('#vcpRankDocs .vcp-doc-k'))
      .map((e) => e.textContent.trim()),
    fullText: v ? v.textContent : '',
  };
});

ok(/不是買進訊號/.test(copy.disclaimer), '頂部明講「不是買進訊號」',
  `「${copy.disclaimer.slice(0, 30)}…」`);
ok(copy.hardDocs === 4, '硬門檻說明有 4 條', `${copy.hardDocs} 條`);
ok(copy.rankDocs === 3, '排序說明有 3 條', `${copy.rankDocs} 條`);
ok(copy.hardTitles.every((s) => s.startsWith('!')), '4 條硬門檻標題都帶 !');
ok(copy.rankTitles.every((s) => s.startsWith('!')), '3 條排序標題都帶 !');

ok(/門檻|資格/.test(copy.fullText) && /排序/.test(copy.fullText),
  '頁面同時說明「資格」與「排序」兩層');

// 權重 0 必須寫出來（否則會被誤認為在計分）
ok(/權重\s*0%/.test(copy.fullText), '權重 0 的排序項目明確標示「權重 0%」');

// 方向相反的警告必須在
ok(/方向與原始假設相反|越不糾結/.test(copy.fullText),
  '均線糾結度的反向發現有揭露');

console.log('\n=== C. 資料載入（含掃描中的回饋）===\n');

/*
 * 等頁面進入「已就緒」或「掃描中」其中之一。
 * 掃描要 1-2 分鐘，所以這裡的 timeout 要放寬——但也不能無限等，
 * 否則測試會卡住。90 秒足夠涵蓋一次完整掃描。
 */
await p.waitForFunction(() => {
  const s = document.getElementById('vcpState');
  if (!s) return false;
  const txt = s.textContent || '';
  return /已就緒|掃描中|失敗|尚無資料/.test(txt);
}, { timeout: 95000 }).catch(() => {});

const uiState = await p.evaluate(() => {
  const s = document.getElementById('vcpState');
  const prog = document.getElementById('vcpProgress');
  return {
    state: s ? s.textContent.trim() : '',
    progressShown: prog ? !prog.hidden : false,
    progText: document.getElementById('vcpProgText')
      ? document.getElementById('vcpProgText').textContent.trim() : '',
  };
});

ok(/已就緒|掃描中|失敗|尚無資料/.test(uiState.state), '狀態列有明確文字',
  `「${uiState.state}」`);

// 若在掃描中，進度必須可見——沒有進度的長等待等同當掉
if (/掃描中/.test(uiState.state)) {
  ok(uiState.progressShown, '掃描中有進度條（不是無回饋的長等待）');
  ok(/\d+/.test(uiState.progText), '進度文字含數字', `「${uiState.progText}」`);
}

// 等最終結果
await p.waitForFunction(() => {
  const s = document.getElementById('vcpState');
  return s && /已就緒/.test(s.textContent || '');
}, { timeout: 150000 }).catch(() => {});

await p.waitForTimeout(800);

console.log('\n=== D. 結果呈現 ===\n');

const res = await p.evaluate(() => {
  const txt = (id) => {
    const el = document.getElementById(id);
    return el ? el.textContent.trim() : '';
  };
  const wrap = document.getElementById('vcpTableWrap');
  const empty = document.getElementById('vcpEmpty');
  const rows = document.querySelectorAll('#vcpRows tr');
  return {
    state: txt('vcpState'),
    key: txt('vcpKey'),
    universe: txt('vcpStUniverse'),
    qualified: txt('vcpStQualified'),
    duration: txt('vcpStDuration'),
    stale: txt('vcpStale'),
    tableShown: wrap ? !wrap.hidden : false,
    emptyShown: empty ? !empty.hidden : false,
    rowCount: rows.length,
    firstRow: rows.length ? Array.from(rows[0].children).map((c) => c.textContent.trim()) : [],
    headers: Array.from(document.querySelectorAll('.vcp-table th')).map((h) => h.textContent.trim()),
    listBadge: txt('vcpListBadge'),
  };
});

ok(/已就緒/.test(res.state), '最終狀態為「已就緒」', `「${res.state}」`);
ok(/^\d{4}-\d{2}-\d{2}$/.test(res.key), '顯示資料日期', res.key);
ok(/^\d+$/.test(res.universe) && Number(res.universe) > 0,
  '顯示評估標的數', `${res.universe} 檔`);
ok(res.duration !== '—' && res.duration !== '', '顯示掃描耗時', res.duration);
ok(/已收盤交易日|天前/.test(res.stale), '說明資料日期是哪一天', `「${res.stale}」`);

// 表格與空狀態必須恰好出現一個
ok(res.tableShown !== res.emptyShown,
  '表格與空狀態互斥（恰好顯示一個）',
  res.tableShown ? '顯示表格' : '顯示空狀態');

if (res.tableShown) {
  ok(res.rowCount > 0, '表格有資料列', `${res.rowCount} 列`);
  const need = ['跳空', 'RVOL', 'CLV', 'BBW', '排序分'];
  ok(need.every((k) => res.headers.some((h) => h.includes(k))),
    '表格欄位含四項硬門檻 + 排序分', res.headers.join(' / '));
  ok(res.headers.filter((h) => h.includes('!')).length >= 5,
    '欄位標題帶 ! 標記');
  // 排序分若為 n/a，必須有解釋
  const hasNa = res.firstRow.some((c) => c === 'n/a');
  if (hasNa) {
    const note = await p.evaluate(() => {
      const n = document.getElementById('vcpRankNote');
      return n && !n.hidden ? n.textContent.trim() : '';
    });
    ok(/不代表它不好|無法做池內比較/.test(note),
      '排序分 n/a 時有解釋（不是留一個令人誤解的空白）');
  }
  console.log(`      首列：${res.firstRow.join(' | ')}`);
} else {
  ok(/常態|不是故障|12\.3/.test(await p.evaluate(() => {
    const e = document.getElementById('vcpEmptyBody');
    return e ? e.textContent : '';
  })), '空清單說明「這是常態，不是故障」');
  console.log(`      ${res.listBadge}`);
}

console.log('\n=== E. 被拒統計 ===\n');

const rej = await p.evaluate(() => {
  const card = document.getElementById('vcpRejCard');
  const items = document.querySelectorAll('#vcpRejList li');
  return {
    shown: card ? !card.hidden : false,
    count: items.length,
    texts: Array.from(items).map((li) => li.textContent.trim().replace(/\s+/g, ' ')),
  };
});
if (rej.shown) {
  ok(rej.count === 4, '被拒統計列出 4 條門檻', `${rej.count} 條`);
  ok(/加總大於被拒總數/.test(await p.evaluate(() => {
    const n = document.querySelector('.vcp-rej-note');
    return n ? n.textContent : '';
  })), '說明「加總大於被拒總數」的原因');
  rej.texts.forEach((t) => console.log(`      ${t}`));
} else {
  ok(true, '無被拒資料時不顯示統計卡（合理）');
}

console.log('\n=== F. 版面與錯誤 ===\n');

// 檢查是否有橫向溢出（表格常見問題）
const overflow = await p.evaluate(() => {
  const v = document.getElementById('viewVcp');
  if (!v) return null;
  return {
    scrollW: v.scrollWidth,
    clientW: v.clientWidth,
    // 頁面層級的橫向溢出（body 比視窗寬）
    bodyOverflow: document.body.scrollWidth > window.innerWidth + 2,
  };
});
ok(overflow && !overflow.bodyOverflow, '頁面沒有橫向溢出',
  overflow ? `body ${overflow.scrollW}px` : 'n/a');

// 手機寬度
await p.setViewportSize({ width: 390, height: 844 });
await p.waitForTimeout(600);
const mobileOverflow = await p.evaluate(() => document.body.scrollWidth > window.innerWidth + 2);
ok(!mobileOverflow, '手機寬度（390px）也沒有橫向溢出');

await p.setViewportSize({ width: 1280, height: 1000 });
await p.waitForTimeout(400);

ok(errs.length === 0, '整個過程沒有 JS 錯誤',
  errs.length ? errs.slice(0, 3).join(' | ') : '');

// 截圖留證
await p.screenshot({ path: 'docs/vcp-page.png', fullPage: true });
console.log('\n  截圖：docs/vcp-page.png');

console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===\n`);

await b.close();
if (fail > 0) process.exit(1);
