#!/usr/bin/env node
/* ===================================================
   SOFR 圖 X 軸季別標籤抽樣（R2 / B4）

   ── 為什麼要有這支測試 ────────────────────────────────
   被修掉的 bug：390px 手機上，SOFR 隱含路徑圖右端的
   「2027Q1…2028Q4」擠成一團、互相疊字。

   原因是兩個錯誤疊加：跳格數只看點數不看畫布寬度，而且
   「最後一點一定標」沒有檢查它跟前一個被標的點夠不夠遠。
   Canvas 的輸出沒辦法用斷言檢查（像素比對太脆、字型一換
   就整批紅），所以決策邏輯被抽成純函式 pickQuarterLabels，
   在這裡用假的 measure 函式窮舉驗證。

   ── 這支測試為什麼有牙齒 ─────────────────────────────
   除了驗證新邏輯正確，還特意把「舊演算法」原地重寫一份放進來
   （simulateOld），斷言它在同一組輸入下確實會產生重疊。若哪天
   有人把邏輯改回舊寫法，新邏輯的斷言會紅；若有人不小心讓
   「會重疊」的輸入不再被偵測到，對照組的斷言會紅。兩邊互相
   夾住，測試才不會退化成永遠通過的空殼。
   =================================================== */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, '..', 'public', 'macro-charts.js');
const src = fs.readFileSync(SRC_PATH, 'utf8');

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log('  \u2713 ' + name); }
  else { fail += 1; console.log('  \u2717 ' + name + (detail ? '  \u2192 ' + detail : '')); }
}

/* ---------------- 載入模組 ----------------
   模組是瀏覽器全域腳本（IIFE 掛在 window 上），但所有 DOM 存取
   都發生在 render* 函式內部，載入階段只讀 global.SA 與
   global.addEventListener（有 guard）。因此給一個沒有 DOM 的沙箱
   就足夠，不需要 jsdom。 */
const sandbox = { SA: {}, console };
sandbox.document = { getElementById: () => null, querySelector: () => null, documentElement: {} };
vm.createContext(sandbox);
sandbox.window = sandbox;
vm.runInContext(src, sandbox, { filename: 'macro-charts.js' });

const MC = sandbox.MacroCharts;
ok('載入模組後取得 MacroCharts', !!MC);
const pick = MC && MC._pickQuarterLabels;
ok('_pickQuarterLabels 已匯出供測試使用', typeof pick === 'function');

if (typeof pick !== 'function') {
  console.log('\n無法繼續，模組匯出缺失');
  process.exit(1);
}

/* 11px ui-monospace 的實測字寬約 6.6px／字元；
   季別標籤固定 6 字（YYYYQn），所以寬度約 39.6px。 */
const CHAR_W = 6.6;
const measure = (t) => t.length * CHAR_W;
const Q8 = ['2027Q1', '2027Q2', '2027Q3', '2027Q4', '2028Q1', '2028Q2', '2028Q3', '2028Q4'];
const LABEL_W = measure('2027Q1');

/* 幾何：與 renderRates 一致（padL 46 / padR 14） */
function geom(n, canvasW) {
  const padL = 46;
  const padR = 14;
  const plotW = canvasW - padL - padR;
  const xs = [];
  for (let i = 0; i < n; i += 1) xs.push(padL + (plotW * (i + 1)) / (n + 1));
  return { xs, padL, plotW, canvasW };
}

/* 兩標籤是否重疊（以中心距與半寬比較，等於矩形相交判斷） */
function overlaps(a, b) {
  return Math.abs(b.x - a.x) < (measure(a.text) + measure(b.text)) / 2;
}
function firstOverlap(marks) {
  for (let i = 1; i < marks.length; i += 1) {
    if (overlaps(marks[i - 1], marks[i])) return [marks[i - 1], marks[i]];
  }
  return null;
}

/* ---------------- 對照組：舊演算法 ---------------- */
function simulateOld(labels, xs) {
  const every = labels.length > 8 ? 2 : 1;
  const out = [];
  for (let n = 0; n < labels.length; n += 1) {
    if (n % every !== 0 && n !== labels.length - 1) continue;
    out.push({ index: n, x: xs[n], text: labels[n] });
  }
  return out;
}

console.log('\n[1] 390px 手機上的真實情境（8 個季度、畫布 360px）');
{
  const g = geom(Q8.length, 360);
  const marks = pick(Q8, g.xs, 360, measure);
  ok('有標出標籤', marks.length > 0, `${marks.length} 個`);
  ok('最後一點（2028Q4）一定有標', marks.some((m) => m.index === Q8.length - 1),
    marks.map((m) => m.text).join(' '));
  ok('相鄰標籤不重疊', firstOverlap(marks) === null,
    firstOverlap(marks) ? `${firstOverlap(marks)[0].text} / ${firstOverlap(marks)[1].text}` : '');
  ok('索引嚴格遞增', marks.every((m, i) => i === 0 || m.index > marks[i - 1].index),
    marks.map((m) => m.index).join(','));

  /* 對照：舊演算法在同一組輸入下必須「會重疊」，
     否則代表這組 fixture 已經沒有鑑別力。 */
  const old = simulateOld(Q8, g.xs);
  const oldBad = firstOverlap(old);
  ok('對照：舊演算法在此輸入下確實會重疊（證明本測試抓得到）', oldBad !== null,
    oldBad ? `重疊 ${oldBad[0].text} / ${oldBad[1].text}` : '舊演算法竟然沒重疊，fixture 失去鑑別力');
}

console.log('\n[2] 寬畫布（1440px 桌面）應盡量標滿');
{
  const g = geom(Q8.length, 1200);
  const marks = pick(Q8, g.xs, 1200, measure);
  ok('8 個季度全部標出', marks.length === Q8.length, `${marks.length} 個`);
  ok('相鄰標籤不重疊', firstOverlap(marks) === null);
}

console.log('\n[3] 標籤中心間距 ≥ 最寬標籤 + 16px');
{
  const combos = [
    { n: 6, w: 320 }, { n: 8, w: 360 }, { n: 9, w: 390 },
    { n: 12, w: 420 }, { n: 16, w: 360 }, { n: 5, w: 800 },
  ];
  combos.forEach((c) => {
    const labels = Array.from({ length: c.n }, (_, i) => `20${20 + Math.floor(i / 4)}Q${(i % 4) + 1}`);
    const g = geom(c.n, c.w);
    const marks = pick(labels, g.xs, c.w, measure);
    const minGap = LABEL_W + 16;
    const tooClose = marks.filter((m, i) => i > 0 && Math.abs(m.x - marks[i - 1].x) < minGap - 0.001);
    ok(`${c.n} 點／${c.w}px：間距足額（≥ ${minGap.toFixed(1)}px）`, tooClose.length === 0,
      tooClose.length ? tooClose.map((m) => m.text).join('、') : `${marks.length} 個標籤`);
    ok(`${c.n} 點／${c.w}px：末點必標`, marks[marks.length - 1].index === c.n - 1);
    ok(`${c.n} 點／${c.w}px：無重疊`, firstOverlap(marks) === null);
  });
}

console.log('\n[4] 標籤夾回畫布內');
{
  /* 合成一組「末點貼到右緣」的座標——目前 X() 的公式在
     padL/padR 不變時不會走到這個分支，這裡是防禦性驗證：
     只要有人在別處改了 X()，夾制仍然有效。 */
  const labels = ['2027Q1', '2027Q2', '2027Q3', '2028Q4'];
  const xs = [50, 150, 250, 348];
  const W = 360;
  const marks = pick(labels, xs, W, measure);
  const last = marks[marks.length - 1];
  ok('末點標籤被夾回畫布內', last.x + measure(last.text) / 2 <= W - 2 + 0.01,
    `x=${last.x.toFixed(1)} 右緣=${(last.x + measure(last.text) / 2).toFixed(1)} W=${W}`);
  ok('夾制不會把標籤推到左緣外', marks.every((m) => m.x - measure(m.text) / 2 >= -0.01));
}

console.log('\n[5] 邊界輸入不得拋錯');
{
  ok('空標籤陣列 → []', Array.isArray(pick([], [], 360, measure)) && pick([], [], 360, measure).length === 0);
  ok('長度不一致 → []', pick(['a', 'b'], [1], 360, measure).length === 0);
  ok('單點 → 只標該點', (() => {
    const r = pick(['2027Q1'], [200], 360, measure);
    return r.length === 1 && r[0].index === 0;
  })());
  ok('未給 measure 也不拋錯（退回估算寬度）', (() => {
    try { return pick(Q8, geom(8, 360).xs, 360).length > 0; } catch (e) { return false; }
  })());
}

console.log('\n[6] 原始碼層級的守門');
{
  /* 必須先去掉註解再比對：新程式碼的註解裡刻意引用了舊寫法
     （"舊寫法 every = pts.length > 8 ? 2 : 1 有兩個問題"），
     不去註解就會比對到那句說明，變成永遠紅的假警報。 */
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

  ok('舊的固定跳格規則已移除（不得回頭用 pts.length > 8 ? 2 : 1）',
    !/pts\.length\s*>\s*8\s*\?\s*2\s*:\s*1/.test(code));
  ok('renderRates 真的呼叫了 pickQuarterLabels（不是寫了沒用）',
    /pickQuarterLabels\(\s*labTx\s*,\s*labXs\s*,\s*W\s*,/.test(code));
  ok('抽樣寬度取自 ctx.measureText（實際字寬，非字數猜測）',
    /measureText\(t\)\.width/.test(code));
}

console.log(`\n結果：${pass} passed / ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
