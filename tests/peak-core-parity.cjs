#!/usr/bin/env node
'use strict';

/**
 * 見頂核心 — 前端／回測同源 + 型態正確性驗證（純離線、零依賴）
 * ==============================================================
 *
 * 執行：node tests/peak-core-parity.cjs
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * 與 trend-core-parity 同一個理由：回測報告描述的是 lib/peak-core.js，
 * 若前端自己再算一份，報告上的數字就不再是「使用者螢幕上那些箭頭」的成績。
 *
 * 但這裡多一層防護，因為見頂信號比趨勢信號複雜：
 *   · 它有**四種互斥型態**，型態判定順序錯了不會拋錯，只會悄悄變成另一種
 *   · 它有**兩個索引**（觸發日 idx / 高峰日 peakIdx），混淆不會拋錯
 *   · 它的冷卻期會**取代**既有信號，而不是丟棄新信號——這是本模組
 *     最容易被「簡化」掉的一段（因為「丟棄」寫起來更直覺）
 *
 * 所以除了同源性，這裡還硬性斷言三件具體事實：
 *   E1–E3  NVDA 的三個指定高點必須被標出來，且箭頭在正確的日期上
 *   E4     冷卻期必須「留下更高的頂」，而不是留下先出現的那個
 *   E5     失敗突破必須接受「收黑」這種沒有長上影的型態
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const pc = require(path.join(ROOT, 'lib', 'peak-core.js'));

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail++;
    failures.push({ name, msg: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function section(s) { console.log(`\n=== ${s} ===`); }

const APP = read('public/app.js');
const INDEX = read('public/index.html');
const SERVER = read('server.js');
const SW = read('public/sw.js');

const iso = (t) => {
  const d = new Date(t);
  const mm = d.getMonth() + 1, dd = d.getDate();
  return d.getFullYear() + '-' + (mm < 10 ? '0' : '') + mm + '-' + (dd < 10 ? '0' : '') + dd;
};

/* ============================================================
   A. 單一真相
   ============================================================ */
section('A. 算法單一來源（前端不得有第二份實作）');

/**
 * A1–A3 用同一個手法：在 app.js 裡找「看起來像實作」的痕跡。
 *
 * 為什麼要這樣防：前端最常見的漂移不是「故意寫第二份」，
 * 而是「為了修一個顯示 bug，就在 app.js 裡就地重算一次某個值」。
 * 那種改動很小、很合理，審查時幾乎不會被擋，但它就是第二份真相的起點。
 */
function assertNoImpl(name, re, why) {
  // 先去掉註解，否則「說明這裡不要寫 X」的註解本身會觸發斷言
  const code = APP.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(!re.test(code), `${name}：${why}\n      app.js 仍含有符合 ${re} 的程式碼`);
}

t('A1 app.js 沒有自己計算 EMA（必須用 PeakCore）', () => {
  assertNoImpl('EMA 實作', /k\s*=\s*2\s*\/\s*\(\s*(?:p|period|len)\s*\+\s*1\s*\)/,
    'EMA 平滑常數只該出現在 lib/peak-core.js 或 lib/trend-core.js');
});

t('A2 app.js 沒有自己計算 RSI（必須用 PeakCore）', () => {
  /**
   * 只禁「算式」，不禁「字串」。
   *
   * 第一版用 /avgLoss|avgGain/ 直接比對，結果誤報了——
   * app.js 裡有一個 `.avgLoss` **欄位讀取**（勝率統計的平均虧損），
   * 那是資料而不是 RSI 的 Wilder 平滑變數。
   *
   * 這種誤報比漏報更危險：它會逼人把測試改寬，而改寬的過程
   * 通常連真正的防線一起拆掉。所以正確做法是讓正則精確到
   * 「只有 RSI 算式才會出現的形狀」：
   *   · avgGain = (avgGain * (p - 1) + g) / p      ← Wilder 遞推
   *   · 100 - 100 / (1 + avgGain / avgLoss)        ← RSI 公式本體
   */
  assertNoImpl('RSI 實作', /avgGain\s*\*\s*\(\s*[A-Za-z_.]*(?:p|period)\s*-\s*1\s*\)|100\s*-\s*100\s*\/\s*\(\s*1\s*\+\s*avgGain\s*\/\s*avgLoss\s*\)/,
    'RSI 的 Wilder 遞推與公式本體只該出現在核心模組');
});

t('A3 app.js 沒有自己的「創新高＋收盤位置」判定', () => {
  assertNoImpl('失敗突破判定', /closePos\s*<\s*[A-Za-z_.]*closePosMax/,
    '收盤位置門檻必須由核心決定，前端只負責畫');
});

t('A4 前端確實呼叫 PeakCore.computePeaks', () => {
  ok(/core\.computePeaks\s*\(/.test(APP), 'app.js 找不到 PeakCore.computePeaks 呼叫');
});

t('A5 前端有處理「核心未載入」的情形，不是直接爆掉', () => {
  ok(/PeakCore/.test(APP), 'app.js 完全沒引用 PeakCore');
  ok(/見頂核心未載入/.test(APP), '缺少「核心未載入」的降級訊息');
});

t('A6 index.html 在 app.js 之前載入 peak-core.js', () => {
  const iP = INDEX.indexOf('/lib/peak-core.js');
  const iA = INDEX.indexOf('/app.js');
  ok(iP > 0, 'index.html 沒有引入 /lib/peak-core.js');
  ok(iA > 0, 'index.html 沒有引入 /app.js');
  ok(iP < iA, `載入順序錯誤：peak-core 在 ${iP}、app.js 在 ${iA}，核心必須在前`);
});

t('A7 server.js 白名單包含 peak-core（否則雲端 404，本地卻正常）', () => {
  const m = SERVER.match(/LIB_STATIC_ALLOW\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
  ok(m, '找不到 LIB_STATIC_ALLOW 定義');
  ok(m[1].includes('/lib/peak-core.js'), '白名單沒有 /lib/peak-core.js，部署後前端會取不到核心');
});

t('A8 server.js 仍用白名單而非 /lib/ 前綴放行（避免洩漏含密鑰的模組）', () => {
  ok(!/pathname\.startsWith\('\/lib\/'\)\s*\)\s*\{\s*return\s+serveFile/.test(SERVER),
    '偵測到以 /lib/ 前綴整包放行的寫法，會讓 lib/llm.js 等含密鑰檔案可被下載');
  ok(/LIB_STATIC_ALLOW\.has/.test(SERVER), '找不到白名單比對（LIB_STATIC_ALLOW.has）');
});

t('A9 Service Worker 的預快取清單包含 peak-core，且版本已升', () => {
  ok(/['"]\/lib\/peak-core\.js['"]/.test(SW), 'SHELL_ASSETS 沒有 /lib/peak-core.js，離線時圖層不會出現');
  const v = SW.match(/const VERSION = 'v(\d+)\.(\d+)\.(\d+)'/);
  ok(v, '找不到 VERSION');
  // 只要不是 29 就代表有升版（29 是加入 peak-core 之前的版本）
  ok(!(v[1] === '1' && v[2] === '0' && v[3] === '29'),
    `VERSION 仍是 v1.0.29，加入新資源必須升版，否則使用者拿不到新 sw`);
});

t('A10 Service Worker 版本變更會真的換快取名（不是只改常數）', () => {
  ok(/SHELL_CACHE\s*=\s*`shell-\$\{VERSION\}`/.test(SW), 'SHELL_CACHE 沒有跟著 VERSION 走');
});

/* ============================================================
   B. 前端接線
   ============================================================ */
section('B. 前端接線（圖層、繪製、tooltip、圖例）');

t('B1 圖層開關有 peak，且預設關閉', () => {
  const m = APP.match(/overlays:\s*\{([^}]*)\}/);
  ok(m, '找不到 overlays 定義');
  ok(/peak\s*:\s*false/.test(m[1]), 'peak 圖層預設必須是 false（與趨勢同時全開會過載）');
});

t('B2 index.html 有對應的 data-overlay="peak" 按鈕', () => {
  ok(/data-overlay="peak"/.test(INDEX), '沒有見頂圖層的切換按鈕');
});

t('B3 有繪製函式，且箭頭畫在 peakIdx（不是觸發日 idx）', () => {
  const fn = APP.match(/function drawPeakMarkers[\s\S]*?\n  \}/);
  ok(fn, '找不到 drawPeakMarkers');
  ok(/p\.peakIdx\s*-\s*viewStart/.test(fn[0]),
    'drawPeakMarkers 沒有用 peakIdx 換算位置——箭頭會畫在確認日而不是高點上');
});

t('B4 drawChart 真的呼叫了 drawPeakMarkers', () => {
  ok(/drawPeakMarkers\(ctx/.test(APP), 'drawPeakMarkers 定義了但沒被呼叫（死碼）');
});

t('B5 tooltip 支援見頂信號，且「峰值日」與「確認日」措辭不同', () => {
  ok(/function hoverPeakLines/.test(APP), '找不到 hoverPeakLines');
  ok(/hoverPeakLines\(b\)/.test(APP), 'hoverPeakLines 沒被接到 tooltip');
  const fn = APP.match(/function hoverPeakLines[\s\S]*?\n  \}/);
  ok(fn && /此處確認了/.test(fn[0]),
    'tooltip 沒有區分「這裡是頂」與「這裡確認了某個頂」，使用者會混淆兩者');
});

t('B6 tooltip 揭露「確認時已回落多少」（否則四種型態看起來一樣即時）', () => {
  const fn = APP.match(/function hoverPeakLines[\s\S]*?\n  \}/);
  ok(fn && /drawdownFromPeak/.test(fn[0]), 'tooltip 沒有揭露 drawdownFromPeak');
});

t('B7 四種型態有不同顏色（可靠度不同，不能用同一個紅）', () => {
  const m = APP.match(/PEAK_STYLE\s*=\s*\{([\s\S]*?)\}/);
  ok(m, '找不到 PEAK_STYLE');
  const cols = m[1].match(/#[0-9a-fA-F]{6}/g) || [];
  const uniq = new Set(cols);
  ok(uniq.size >= 4, `四種型態至少需要 4 種不同顏色，實際只有 ${uniq.size} 種`);
});

t('B8 圖例列出四種型態，且按可靠度排序（STRUCT→TREND→OVERHEAT→FAILED）', () => {
  ok(/\['STRUCT',\s*'TREND',\s*'OVERHEAT',\s*'FAILED'\]/.test(APP),
    '圖例的型態順序不是「由可靠到靈敏」，會讓顏色深淺失去意義');
});

t('B9 換股與錯誤時會清空見頂快取（避免殘影）', () => {
  const cnt = (APP.match(/state\.peaks\s*=\s*null/g) || []).length;
  ok(cnt >= 2, `state.peaks = null 只出現 ${cnt} 次，換股與失敗兩條路徑都必須清`);
});

t('B10 快取鍵含序列指紋（長度＋首尾日期），切換時間區間不會錯位', () => {
  const fn = APP.match(/function peakCacheKey[\s\S]*?\n  \}/);
  ok(fn, '找不到 peakCacheKey');
  ok(/full\.length/.test(fn[0]) && /a\.t/.test(fn[0]) && /b\.t/.test(fn[0]),
    '快取鍵沒有序列指紋，切 3m→5y 會沿用舊信號的索引');
});

t('B11 模式切換刻意不控制 peak 圖層（見頂與操作週期無關）', () => {
  const m = APP.match(/var MODES = \{([\s\S]*?)\n  \};/);
  ok(m, '找不到 MODES');
  ok(!/peak\s*:/.test(m[1]), 'MODES 不該控制 peak 圖層：切到 5 分鐘不該讓三週前的頂消失');
});

/* ============================================================
   C. 核心邊界條件
   ============================================================ */
section('C. 核心邊界條件');

t('C1 空序列不拋錯，回 ok=false 且有說明', () => {
  const r = pc.computePeaks([]);
  ok(r && r.ok === false, '空序列應該回 ok=false');
  ok(typeof r.note === 'string' && r.note.length > 0, '空序列沒有給出說明');
  ok(Array.isArray(r.peaks) && r.peaks.length === 0, '空序列不該有 peaks');
});

t('C2 資料不足時明確拒絕，不給半截信號', () => {
  const short = [];
  for (let i = 0; i < 20; i++) short.push({ t: 1e12 + i * 864e5, o: 10, h: 11, l: 9, c: 10, v: 1e6 });
  const r = pc.computePeaks(short);
  ok(r.ok === false, '20 根資料不足，應該拒絕');
  ok(/資料不足/.test(r.note), `說明應含「資料不足」，實際：${r.note}`);
});

t('C3 所有 markerPrice / peakPrice 都是有限數（防 NaN 靜默失效）', () => {
  const bars = mkBars(400);
  const r = pc.computePeaks(bars);
  ok(r.ok, '正常序列應該成功');
  for (const p of r.peaks) {
    ok(isFinite(p.markerPrice), `markerPrice 非有限數：${p.markerPrice}`);
    ok(isFinite(p.peakPrice), `peakPrice 非有限數：${p.peakPrice}`);
    ok(p.markerPrice > p.peakPrice, 'markerPrice 應該在峰值「上方」（見頂箭頭朝下指向高點）');
  }
});

t('C4 同一份序列重複計算，結果完全相同（無隱藏狀態）', () => {
  const bars = mkBars(500);
  const a = pc.computePeaks(bars);
  const b = pc.computePeaks(bars);
  ok(JSON.stringify(a.peaks) === JSON.stringify(b.peaks), '兩次結果不同，存在隱藏狀態');
});

t('C5 參數覆寫真的生效（不是寫死的門檻）', () => {
  const bars = mkBars(500);
  const loose = pc.computePeaks(bars, { rsiOverheat: 99, biasPct: 99, closePosMax: 0, upperWickMin: 1, swingLookback: 999 });
  const tight = pc.computePeaks(bars, { rsiOverheat: 1, biasPct: -99, closePosMax: 1, upperWickMin: 0, swingLookback: 1 });
  ok(loose.peaks.length !== tight.peaks.length,
    `參數覆寫沒生效：寬鬆 ${loose.peaks.length} 筆、嚴格 ${tight.peaks.length} 筆`);
});

t('C6 冷卻期生效：相鄰信號的 peakIdx 間隔 ≥ cooldownBars', () => {
  const bars = mkBars(800);
  for (const cfg of [{}, { cooldownBars: 5 }, { cooldownBars: 20 }]) {
    const r = pc.computePeaks(bars, cfg);
    const cd = r.cfg.cooldownBars;
    for (let i = 1; i < r.peaks.length; i++) {
      const gap = r.peaks[i].peakIdx - r.peaks[i - 1].peakIdx;
      ok(gap >= cd, `冷卻期失效：間隔 ${gap} < ${cd}`);
    }
  }
});

t('C7 每個 peak 的 stage 都是四種之一（不會出現未定義型態）', () => {
  const r = pc.computePeaks(mkBars(800));
  const valid = new Set(['TREND', 'OVERHEAT', 'STRUCT', 'FAILED']);
  for (const p of r.peaks) ok(valid.has(p.stage), `未知型態：${p.stage}`);
});

t('C8 peakIdx 永遠不超過 idx（箭頭不會畫在「未來」）', () => {
  const r = pc.computePeaks(mkBars(1000));
  for (const p of r.peaks) {
    ok(p.peakIdx <= p.idx, `peakIdx ${p.peakIdx} > idx ${p.idx}，箭頭畫到了觸發日之後`);
    ok(p.peakIdx >= 0, `peakIdx 為負：${p.peakIdx}`);
  }
});

t('C9 無未來函數：截斷序列後，前面的信號不變', () => {
  /**
   * 這是最容易被忽略的前視偏誤來源。
   * 若某個條件偷看了 i 之後的資料，截斷序列後「原本的信號」就會消失或改變。
   * 做法：算全序列，再算只到第 N 根，比對 N 之前的所有信號是否一致。
   */
  const bars = mkBars(600);
  const full = pc.computePeaks(bars);
  const cut = 400;
  const part = pc.computePeaks(bars.slice(0, cut));
  const before = full.peaks.filter((p) => p.idx < cut - 30);
  const partMap = new Map(part.peaks.map((p) => [p.idx + '|' + p.stage, p]));
  for (const p of before) {
    const q = partMap.get(p.idx + '|' + p.stage);
    ok(q, `截斷後信號消失：${p.date}/${p.stage}——代表原判定用到了未來的資料`);
    ok(q.peakIdx === p.peakIdx, `截斷後 peakIdx 改變：${p.peakIdx} → ${q.peakIdx}`);
  }
});

/* ============================================================
   D. 型態判定正確性
   ============================================================ */
section('D. 型態判定正確性');

t('D1 四種型態互斥（一筆信號只會有一種 stage）', () => {
  const r = pc.computePeaks(mkBars(1200));
  for (const p of r.peaks) {
    ok(typeof p.stage === 'string' && p.stage.indexOf(',') < 0,
      `stage 可能是多個型態串接：${p.stage}`);
    ok(p.reason && p.reason.length > 0, `信號缺少 reason：${p.date}`);
    ok(p.stageLabel && p.stageLabel !== p.stage, `stageLabel 應為中文，實際：${p.stageLabel}`);
  }
});

t('D2 失敗突破接受「收黑」（不只長上影）', () => {
  /**
   * NVDA 2026-10-06 是這個修正的來源：跳空開高後翻黑，
   * 上影線只佔 29%（開盤即接近最高），舊邏輯漏掉它。
   */
  const bars = [];
  // 先造一段上漲（滿足 priorGain），再放一根「開高收黑、上影很短」的 K
  let px = 100;
  for (let i = 0; i < 60; i++) {
    const h = px * 1.004, l = px * 0.996;
    bars.push({ t: 1e12 + i * 864e5, o: px, h, l, c: px * 1.002, v: 1e6 });
    px *= 1.006;
  }
  // 創新高：開在最高附近，收在當日低位，但上影線很短（因為開盤=最高附近）
  const base = px;
  bars.push({
    t: 1e12 + 60 * 864e5,
    o: base * 1.02,       // 跳空開高
    h: base * 1.024,      // 最高只比開盤高一點 → 上影線很短
    l: base * 0.99,
    c: base * 0.995,      // 收在區間下緣且低於開盤 → 收黑
    v: 2e6,
  });
  const r = pc.computePeaks(bars, { cooldownBars: 0 });
  const hit = r.peaks.filter((p) => p.stage === 'FAILED');
  ok(hit.length > 0, '「開高收黑但上影線短」沒有被判定為失敗突破——這正是 NVDA 10-06 的型態');
});

t('D3 過熱噴出要求三個條件同時成立（缺一不可）', () => {
  /**
   * 分別把三個條件各放寬一個，確認「只放寬其中一個」不會讓所有日子都變成 OVERHEAT。
   * 若判定寫成 `||`，這裡就會爆。
   */
  const bars = mkBars(900);
  const a = pc.computePeaks(bars, { rsiOverheat: 0, biasPct: 99 });      // 只有 RSI 鬆
  const b = pc.computePeaks(bars, { rsiOverheat: 99, biasPct: 0 });      // 只有乖離鬆
  const c = pc.computePeaks(bars, { rsiOverheat: 99, biasPct: 99 });
  const count = (r) => r.peaks.filter((p) => p.stage === 'OVERHEAT').length;
  ok(count(a) < 50 && count(b) < 50 && count(c) < 50,
    `條件疑似用 OR 連接：a=${count(a)} b=${count(b)} c=${count(c)}`);
});

t('D4 結構破壞的 peakIdx 會回溯到前低之前的高點（不是觸發日）', () => {
  const bars = mkBars(1000);
  const r = pc.computePeaks(bars, { cooldownBars: 0 });
  const st = r.peaks.filter((p) => p.stage === 'STRUCT');
  if (!st.length) return;  // 這份合成序列沒有結構破壞，跳過
  for (const p of st) {
    ok(p.peakIdx <= p.idx, '結構破壞的 peakIdx 超過觸發日');
  }
});

t('D5 冷卻期留下「更高的頂」，不是先出現的那個', () => {
  /**
   * 這是本模組最重要的一條規則，也是最容易被「簡化成丟棄」的一條。
   *
   * 造一個明確的場景：先出現一個低一點的失敗突破，兩根後出現更高的失敗突破。
   * 正確行為是留下後者（更高的頂）；錯誤行為（丟棄新信號）會留下前者。
   */
  const bars = [];
  let px = 100;
  for (let i = 0; i < 40; i++) {
    bars.push({ t: 1e12 + i * 864e5, o: px, h: px * 1.004, l: px * 0.996, c: px * 1.002, v: 1e6 });
    px *= 1.01;
  }
  // 第一個假頂：創新高但收在下緣
  const p1 = px;
  bars.push({ t: 1e12 + 40 * 864e5, o: p1 * 1.005, h: p1 * 1.03, l: p1 * 0.98, c: p1 * 0.99, v: 2e6 });
  // 兩根後：更高的假頂
  const p2 = px * 1.02;
  bars.push({ t: 1e12 + 41 * 864e5, o: p2, h: p2 * 1.002, l: p2 * 0.99, c: p2 * 0.992, v: 2e6 });
  bars.push({ t: 1e12 + 42 * 864e5, o: p2 * 1.02, h: p2 * 1.045, l: p2 * 0.98, c: p2 * 0.99, v: 2e6 });

  const withReplace = pc.computePeaks(bars, { cooldownReplace: true, cooldownBars: 10 });
  const noReplace = pc.computePeaks(bars, { cooldownReplace: false, cooldownBars: 10 });

  const maxP = (r) => Math.max.apply(null, r.peaks.filter((p) => p.peakIdx >= 40).map((p) => p.peakPrice).concat([0]));
  const hiW = maxP(withReplace);
  const hiN = maxP(noReplace);
  ok(hiW > hiN,
    `取代規則沒生效：開啟時最高峰 ${hiW.toFixed(2)}、關閉時 ${hiN.toFixed(2)}，開啟應該留下更高的頂`);
});

/* ============================================================
   E. 三個指定驗證日（NVDA 2026）
   ============================================================ */
section('E. 使用者指定的三個高點必須被標出（NVDA 2026）');

/**
 * 這三個日期是使用者明確指定的驗證基準，屬於**硬性需求**，
 * 不是「回測表現」的一部分。所以放在測試裡鎖住：
 * 任何人日後調整門檻，只要弄丟了其中一個，這裡就會紅。
 *
 * 資料來源：tests/fixtures/nvda-daily.json（NVDA 10 年日線，2511 根）。
 * 為什麼不從 API 抓：測試必須離線可重現。這份快照已經進版控。
 */
const NVDA = (() => {
  try {
    return JSON.parse(read('tests/fixtures/nvda-daily.json'));
  } catch (e) {
    return null;
  }
})();

const BASE_CASES = [
  { date: '2026-05-14', why: '強勢噴出頂（RSI 76.7、乖離 +12.4%、收在當日 89%）' },
  { date: '2026-07-29', why: '跌破前波低點（真頂是 07-22 的 214.39）' },
  { date: '2026-10-06', why: '衝高全數回吐（開 242.10、高 243.37、收 239.24，收在當日 7%）' },
];

function peaksNear(peaks, targetIdx, tol) {
  return peaks.filter((p) => Math.abs(p.peakIdx - targetIdx) <= tol || Math.abs(p.idx - targetIdx) <= tol);
}

t('E1 NVDA 快照存在且長度合理（測試資料不能憑空消失）', () => {
  ok(NVDA && Array.isArray(NVDA), '讀不到 tests/fixtures/nvda-daily.json');
  ok(NVDA.length > 2000, `NVDA 快照只有 ${NVDA.length} 根，不足以覆蓋 2026 年`);
});

if (NVDA) {
  const IDX = {};
  NVDA.forEach((b, i) => { IDX[iso(b.t)] = i; });
  const res = pc.computePeaks(NVDA);

  for (let k = 0; k < BASE_CASES.length; k++) {
    const c = BASE_CASES[k];
    t(`E${k + 2} ${c.date} 必須有見頂信號（${c.why}）`, () => {
      const ti = IDX[c.date];
      ok(ti != null, `快照裡沒有 ${c.date} 這一天`);
      const hits = peaksNear(res.peaks, ti, 8);
      ok(hits.length > 0, `${c.date} 附近沒有任何信號`);
      /**
       * 進一步要求：箭頭（peakIdx）必須落在這一天。
       * 只要求「附近有信號」太寬鬆——若箭頭標在 8 天前的另一個高點上，
       * 使用者看到的仍然不是他要找的那個頂。
       */
      const onTarget = hits.some((p) => Math.abs(p.peakIdx - ti) <= 5);
      ok(onTarget,
        `${c.date} 有信號但箭頭不在這天。實際標在：`
        + hits.map((p) => p.peakDate + '/' + p.stage).join('、'));
    });
  }

  t('E5 2026-10-06 的 peakPrice 必須是當日最高 243.37（不能標到別根）', () => {
    const ti = IDX['2026-10-06'];
    const hits = peaksNear(res.peaks, ti, 8).filter((p) => Math.abs(p.peakIdx - ti) <= 5);
    ok(hits.length > 0, '找不到 10-06 的信號');
    const p = hits[0];
    ok(Math.abs(p.peakPrice - NVDA[ti].h) < 0.02,
      `peakPrice 應為 ${NVDA[ti].h}，實際 ${p.peakPrice}`);
  });

  t('E6 2026-07-29 的信號必須回溯到 07-22 的 214.39（當天是低點，不是高點）', () => {
    const ti = IDX['2026-07-29'];
    const hits = peaksNear(res.peaks, ti, 8);
    ok(hits.length > 0, '07-29 附近沒有信號');
    /**
     * 07-29 本身收 190.01、RSI 38、收在當日區間 0%，是波段**低點**。
     * 任何把箭頭畫在這一天的實作都是錯的——那會告訴使用者
     * 「這裡是頂」，而實際上這裡是那一波跌完的地方。
     */
    const wrong = hits.find((p) => Math.abs(p.peakIdx - ti) <= 2);
    ok(!wrong || hits.some((p) => p.peakIdx < ti - 3),
      '07-29 的箭頭被畫在低點當天，應該回溯到 07-22 的高點');
    const good = hits.find((p) => p.peakIdx < ti - 3);
    ok(good, '沒有回溯到 07-29 之前的真正高點');
    ok(Math.abs(good.peakPrice - NVDA[good.peakIdx].h) < 0.02,
      '回溯後的 peakPrice 不等於該根的最高價');
  });

  t('E7 三個基準日全部命中時，各自型態都必須是合理的（不是靠同一種型態硬湊）', () => {
    const stages = BASE_CASES.map((c) => {
      const ti = IDX[c.date];
      const h = peaksNear(res.peaks, ti, 8).filter((p) => Math.abs(p.peakIdx - ti) <= 5);
      return h.length ? h[0].stage : null;
    });
    ok(stages.every(Boolean), `有基準日沒命中：${JSON.stringify(stages)}`);
    ok(stages[0] === 'OVERHEAT', `05-14 應該是過熱噴出，實際 ${stages[0]}`);
    /**
     * 10-06 允許 FAILED 或 STRUCT：前者是當天觸發（靈敏），
     * 後者是隔幾天才確認（保守）。兩者都正確地標在同一個價位上。
     * 硬性要求某一種會鎖死參數，讓日後調整變成「改測試」而不是「改邏輯」。
     */
    ok(stages[2] === 'FAILED' || stages[2] === 'STRUCT',
      `10-06 應該是失敗突破或結構破壞，實際 ${stages[2]}`);
  });
} else {
  t('E2-E7 跳過（缺少 NVDA 快照）', () => {
    throw new Error('缺少 tests/fixtures/nvda-daily.json，無法驗證基準日。這份快照必須進版控。');
  });
}

/* ============================================================
   F. 回測輸出位置（部署陷阱）
   ============================================================ */
section('F. 回測輸出位置');

t('F1 回測腳本存在', () => {
  ok(fs.existsSync(path.join(ROOT, 'scripts/peak-backtest/run.cjs')),
    '找不到 scripts/peak-backtest/run.cjs');
});

t('F2 回測輸出不放在 data/（Render 磁碟會蓋掉整個目錄）', () => {
  const src = read('scripts/peak-backtest/run.cjs');
  ok(!/reports.*data\/peak-backtest|outDir.*['"]data['"]/.test(src),
    '回測輸出路徑指向 data/，部署後會讀不到');
  ok(/reports[\/\\]peak-backtest/.test(src), '回測輸出路徑應為 reports/peak-backtest/');
});

t('F3 回測使用 peak-core，而不是自己的副本', () => {
  const src = read('scripts/peak-backtest/run.cjs');
  ok(/require\([\s\S]{0,80}peak-core/.test(src), '回測沒有 require lib/peak-core.js');
  ok(!/function computePeaks/.test(src), '回測自己實作了 computePeaks（第二份真相）');
});

t('F4 server 有對應的 API 端點', () => {
  const marketRoute = read('routes/market.js');
  ok(/\/api\/peak-backtest/.test(SERVER + '\n' + marketRoute), 'routes/market.js 沒有 /api/peak-backtest 端點');
});

/* ============================================================
   G. 參數取捨的證據必須留著
   ============================================================ */
section('G. 參數取捨的證據');

t('G1 消融腳本存在且用同一份核心', () => {
  const p = path.join(ROOT, 'scripts/peak-backtest/ablation.cjs');
  ok(fs.existsSync(p), '找不到 scripts/peak-backtest/ablation.cjs（參數取捨的證據）');
  const src = fs.readFileSync(p, 'utf8');
  ok(/require\([\s\S]{0,80}peak-core/.test(src), '消融腳本沒有 require peak-core（會變成第二份真相）');
  ok(!/function computePeaks/.test(src), '消融腳本自己實作了 computePeaks');
});

t('G2 消融腳本必須包含「未採用但分數更高」的那一組', () => {
  const src = read('scripts/peak-backtest/ablation.cjs');
  /**
   * 這一條是防止「後人照最高分改參數」。
   *
   * failedNeedsGain=true 的 F1 更高（0.552 vs 0.533），
   * 但它會讓 NVDA 2026-10-06 當天不再觸發。
   * 若日後有人把這個階段從腳本裡刪掉，就等於抹掉了「為什麼不選它」的記錄，
   * 下一個人只看得到「有一個更高分的選項沒被採用」，會以為是疏漏。
   */
  ok(/rejected\s*:\s*true/.test(src), '消融腳本沒有標記被否決的階段');
  ok(/failedNeedsGain\s*:\s*true/.test(src), '消融腳本沒有測 failedNeedsGain=true 這個更高分的選項');
});

t('G3 預設參數必須被消融腳本標為 isDefault，且只有一個', () => {
  const src = read('scripts/peak-backtest/ablation.cjs');
  const hits = src.match(/isDefault\s*:\s*true/g) || [];
  ok(hits.length === 1, `isDefault 標記了 ${hits.length} 個階段，應該恰好 1 個`);
});

t('G4 回測報告的 latest.json 必須存在且是前端唯一來源', () => {
  const p = path.join(ROOT, 'reports/peak-backtest/latest.json');
  ok(fs.existsSync(p), 'reports/peak-backtest/latest.json 不存在，部署後前端會顯示「尚未產生報告」');
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  ok(j.headline && typeof j.headline.precision === 'number', 'latest.json 缺 headline.precision');
  ok(j.headline && typeof j.headline.recall === 'number', 'latest.json 缺 headline.recall');
  ok(typeof j.signalCount === 'number' && j.signalCount > 1000,
    `latest.json 的 signalCount 不合理：${j.signalCount}`);
  /**
   * 精確率與召回率必須成對存在。
   * 只有一個的話，前端那個「必須一起看」的說明就變成謊言。
   */
  ok(j.headline.precision > 0 && j.headline.recall > 0, 'headline 的 P/R 不完整');
});

t('G5 回測報告的參數必須與核心預設一致（防止報告與程式脫鉤）', () => {
  const p = path.join(ROOT, 'reports/peak-backtest/latest.json');
  if (!fs.existsSync(p)) return; // G4 已經報過
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  const d = pc.PEAK_DEFAULTS;
  const keys = ['trendMa', 'trendPeakLookback', 'rsiOverheat', 'biasPct',
    'cooldownBars', 'cooldownReplace', 'priorGainPct', 'failedNeedsGain'];
  const diff = keys.filter((k) => j.cfg && j.cfg[k] !== d[k]);
  ok(diff.length === 0,
    `報告的參數與核心預設不符：${diff.map((k) => `${k} 報告=${j.cfg && j.cfg[k]} 核心=${d[k]}`).join('；')}`
    + '。改了參數就要重跑回測，否則前端顯示的統計是舊參數的。');
});

/* ============================================================
   合成序列工具
   ============================================================ */
function mkBars(n) {
  /**
   * 造一段「有漲有跌、有噴出也有緩跌」的序列。
   *
   * 不能只用隨機漫步：那樣幾乎不會出現「創新高 + 收在區間下緣」這種
   * 特定型態，四種型態的判定就等於沒被測到。
   * 這裡用三個不同斜率疊加一個週期性回檔，製造出可預期的波段結構。
   */
  const out = [];
  let px = 100;
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  for (let i = 0; i < n; i++) {
    const phase = (i % 90) / 90;                 // 每 90 根一個循環
    const trend = 0.0022;                        // 長期上行
    const cycle = phase < 0.55 ? 0.004 : -0.003; // 前半段衝、後半段修
    const noise = (rnd() - 0.5) * 0.02;
    const ret = trend + cycle + noise;
    const prev = px;
    px = px * (1 + ret);
    const hi = Math.max(prev, px) * (1 + rnd() * 0.008);
    const lo = Math.min(prev, px) * (1 - rnd() * 0.008);
    out.push({
      t: 1e12 + i * 864e5,
      o: prev,
      h: hi,
      l: lo,
      c: px,
      v: 1e6 * (1 + rnd()),
    });
  }
  return out;
}

/* ============================================================
   結果
   ============================================================ */
console.log('\n' + '─'.repeat(64));
if (fail === 0) {
  console.log(`結果：${pass} 通過 / 0 失敗`);
} else {
  console.log(`結果：${pass} 通過 / ${fail} 失敗`);
  console.log('\n失敗項目：');
  for (const f of failures) console.log(`  · ${f.name}\n    ${f.msg}`);
}
console.log('─'.repeat(64));
process.exitCode = fail === 0 ? 0 : 1;
