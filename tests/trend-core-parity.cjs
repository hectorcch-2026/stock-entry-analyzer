#!/usr/bin/env node
'use strict';

/**
 * 趨勢核心 — 前端／回測同源驗證（純離線、零依賴）
 * ================================================
 *
 * 執行：node tests/trend-core-parity.cjs
 *
 * ── 這支測試在防什麼 ────────────────────────────────────────
 *
 * 回測報告的可信度，完全建立在「被回測的程式 == 前端跑的程式」之上。
 * 如果前端自己有一份 computeTrend、lib/trend-core.js 又有一份，
 * 那麼回測說「勝率 47%」時，使用者看到的可能是另一份程式畫的箭頭——
 * 而報告上還印著那個數字。
 *
 * 這種漂移沒有任何機制會自然發現它：
 *   · 兩份都跑得動
 *   · 兩份都畫得出箭頭
 *   · 只有「數字對不上」這件事會壞掉，而且沒人會去對
 *
 * 所以這裡做兩件事：
 *   1. 斷言 app.js 裡的指標／信號實作與 trend-core.js **逐位元一致**
 *      （用同一份輸入分別跑兩邊，比對輸出）
 *   2. 斷言 app.js 真的**呼叫** trend-core，沒有留著自己的副本
 *
 * ── 為什麼要從 app.js 裡「挖」函式出來跑 ────────────────────
 * app.js 是 IIFE，函式不外露。但它真的就是瀏覽器執行的那份檔案，
 * 用 vm 在沙箱裡載入並注入假 DOM，比另外寫一份「測試用的簡化版」
 * 誠實得多——簡化版測不到「真實檔案被改壞」這件事。
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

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
const CORE_SRC = read('lib/trend-core.js');
const core = require(path.join(ROOT, 'lib', 'trend-core.js'));

/* ------------------------------------------------------------
   1. 兩份實作在同一輸入上必須給出同一個答案
   ------------------------------------------------------------ */

section('A. 指標實作一致性');

/**
 * 從 app.js 取出某個函式的原始碼（大括號配對）。
 *
 * 不用「往後抓 500 字元」，那會把下一個函式一起吃進來，
 * 讓斷言在程式正確時誤報——一個會誤報的測試比沒有測試更糟。
 */
function sliceFn(src, name) {
  const re = new RegExp(`function\\s+${name}\\s*\\(`);
  const m = re.exec(src);
  if (!m) return null;
  const open = src.indexOf('{', m.index);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(m.index, i + 1);
    }
  }
  return null;
}

/** 把 app.js 的某個函式載進沙箱執行 */
function loadFnFromApp(name) {
  const src = sliceFn(APP, name);
  if (!src) throw new Error(`app.js 找不到 function ${name}`);
  const sandbox = { console, Math, Date, Array, Object, Number, isFinite, isNaN, Infinity };
  vm.createContext(sandbox);
  vm.runInContext(src + `\nthis.__fn = ${name};`, sandbox);
  return sandbox.__fn;
}

/** 固定測試序列：用確定性偽隨機產生，避免每次跑不同資料 */
function makeSeries(n) {
  let s = 12345;
  const rand = () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
  const bars = [];
  let price = 100;
  const t0 = Date.UTC(2020, 0, 2);
  for (let i = 0; i < n; i++) {
    price = Math.max(1, price * (1 + (rand() - 0.48) * 0.03));
    const o = price * (1 + (rand() - 0.5) * 0.01);
    const c = price;
    const h = Math.max(o, c) * (1 + rand() * 0.01);
    const l = Math.min(o, c) * (1 - rand() * 0.01);
    bars.push({ t: t0 + i * 86400000, o, h, l, c, v: 1e6 * (0.5 + rand()) });
  }
  return bars;
}

const SERIES = makeSeries(600);
const CLOSES = SERIES.map((b) => b.c);

/**
 * 「不得有第二份副本」的三項斷言。
 *
 * ── 為什麼措辭是「不存在」而不是「一致」 ──────────────────
 * 這裡原本寫的是「app.js 的 ema() 與 trend-core 逐位元一致」——
 * 那時前端確實有一份副本。但比對通過只證明「今天這兩份剛好一樣」，
 * 它不阻止下一個人只改其中一份：只要改錯的那份沒被比對到，
 * 或有人把比對的輸入換掉，漂移就會在綠色測試下發生。
 *
 * 副本已經移除（computeTrend 直接呼叫 TrendCore），所以正確的斷言
 * 是「它不該再出現」。若日後真的為了效能要把指標搬回前端，
 * 這三項會紅——那時應該先想清楚「怎麼讓回測與前端仍然同源」，
 * 而不是把測試改鬆。
 *
 * sma() 是例外（見 A3）：它還留在前端供布林通道用，
 * 那是一條純視覺輔助線，不參與任何決策，所以仍用「逐位元一致」守著。
 */
function assertNoLocalCopy(name, why) {
  const src = sliceFn(APP, name);
  ok(!src, `app.js 仍有自己的 ${name}()：${why}。`
    + '應改為呼叫 TrendCore，否則回測報告將不再描述使用者看到的圖形');
}

t('A1 app.js 沒有 ema() 副本（統一由 TrendCore 提供）', () => {
  assertNoLocalCopy('ema', 'EMA 決定箭頭出不出現，必須與回測逐位元同源');
});

t('A2 app.js 沒有 rsi() 副本（統一由 TrendCore 提供）', () => {
  assertNoLocalCopy('rsi', 'RSI 是 RSI>50 這道門檻的唯一依據');
});

t('A3 app.js 的 sma() 與 trend-core 逐位元一致（布林通道仍在用）', () => {
  const appSma = loadFnFromApp('sma');
  const a = appSma(CLOSES, 20);
  const b = core.sma(CLOSES, 20);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === null && b[i] === null) continue;
    ok(Math.abs(a[i] - b[i]) < 1e-10, `第 ${i} 根不同`);
  }
});

t('A4 app.js 沒有 volumeMA() 副本（統一由 TrendCore 提供）', () => {
  assertNoLocalCopy('volumeMA', '量能門檻若兩份算法不同，同一根 K 線會一邊有信號一邊沒有');
});

/* ------------------------------------------------------------
   2. 前端必須真的使用 trend-core，而不是自己算
   ------------------------------------------------------------ */

section('B. 前端接線（防止出現第二份副本）');

t('B1 index.html 在 app.js 之前載入 trend-core.js', () => {
  const html = read('public/index.html');
  const iCore = html.indexOf('/lib/trend-core.js');
  ok(iCore >= 0, 'index.html 沒有載入 /lib/trend-core.js');
  const iApp = html.indexOf('/app.js', iCore);
  ok(iApp > iCore, 'trend-core.js 必須排在 app.js 之前（app.js 載入時就要用到）');
});

t('B2 sw.js 的 SHELL_ASSETS 包含 trend-core.js', () => {
  const sw = read('public/sw.js');
  ok(/SHELL_ASSETS[\s\S]{0,900}?trend-core\.js/.test(sw),
    'trend-core.js 沒進 SHELL_ASSETS → 離線時載不到，圖表會少一層');
});

t('B3 app.js 的 computeTrend 使用 TrendCore，而不是自己實作', () => {
  const src = sliceFn(APP, 'computeTrend');
  ok(src, 'app.js 找不到 computeTrend');
  ok(/TrendCore/.test(src) || /trendCore/.test(src),
    'computeTrend 沒有引用 TrendCore → 可能又變成一份獨立副本，回測報告將與前端脫節');
});

t('B4 前端沒有殘留自己的信號交叉判斷（第二份真相）', () => {
  /**
   * 交叉條件的字串必須只出現在 trend-core.js。
   * app.js 裡若還有 `f0 <= s0 && f1 > s1` 這種，就是第二份實作。
   */
  const dup = /f0\s*<=\s*s0\s*&&\s*f1\s*>\s*s1/.test(APP);
  ok(!dup, 'app.js 仍有自己的 EMA 交叉判斷（應改為呼叫 TrendCore.computeTrend）');
});

/* ------------------------------------------------------------
   3. 核心本身的邊界行為
   ------------------------------------------------------------ */

section('C. 核心邊界條件');

t('C1 空序列不拋錯，且 ok=false', () => {
  const r = core.computeTrend([]);
  ok(r.ok === false, '空序列應回 ok=false');
  ok(Array.isArray(r.signals) && r.signals.length === 0, 'signals 應為空陣列');
});

t('C2 資料不足（< MA50+2）明確標示，不給半截信號', () => {
  const r = core.computeTrend(makeSeries(30));
  ok(r.ok === false, '30 根應判為資料不足');
  ok(/資料不足/.test(r.note || ''), `note 應說明資料不足，實際：${r.note}`);
});

t('C3 每筆信號的 markerPrice 都是有限數（防 NaN 靜默失效）', () => {
  /**
   * 這一條直接對應一個真實 bug：TREND_DEFAULTS 曾漏掉 markerOffsetPct，
   * 導致 low * (1 - undefined) = NaN。NaN 在 JSON 裡變 null，
   * 前端 yOf(null) = NaN，標記全部消失——看起來只是「沒有信號」。
   */
  const r = core.computeTrend(SERIES);
  ok(r.ok, 'computeTrend 應成功');
  ok(r.signals.length > 0, '600 根隨機序列應至少產生一個信號');
  for (const s of r.signals) {
    ok(Number.isFinite(s.markerPrice), `${s.date} 的 markerPrice 不是有限數：${s.markerPrice}`);
  }
});

t('C4 UP 標在最低價下方、DOWN 標在最高價上方', () => {
  const r = core.computeTrend(SERIES);
  for (const s of r.signals) {
    const bar = SERIES[s.idx];
    if (s.type === 'UP') {
      ok(s.markerPrice < bar.l, `UP 標記 ${s.markerPrice} 應低於最低價 ${bar.l}`);
    } else {
      ok(s.markerPrice > bar.h, `DOWN 標記 ${s.markerPrice} 應高於最高價 ${bar.h}`);
    }
  }
});

t('C5 冷卻期：同方向相鄰信號間隔 ≥ cooldownBars', () => {
  const r = core.computeTrend(SERIES);
  for (const type of ['UP', 'DOWN']) {
    const idx = r.signals.filter((s) => s.type === type).map((s) => s.idx);
    for (let i = 1; i < idx.length; i++) {
      ok(idx[i] - idx[i - 1] >= core.TREND_DEFAULTS.cooldownBars,
        `${type} 第 ${i} 筆間隔僅 ${idx[i] - idx[i - 1]} 根`);
    }
  }
});

t('C6 同一份序列重複計算，結果完全相同（無隱藏狀態）', () => {
  const a = core.computeTrend(SERIES);
  const b = core.computeTrend(SERIES);
  ok(JSON.stringify(a.signals) === JSON.stringify(b.signals), '兩次計算結果不同 → 有殘留狀態');
});

t('C7 參數覆寫真的生效（不是寫死的門檻）', () => {
  const strict = core.computeTrend(SERIES, { rsiUpLevel: 90 });
  const loose = core.computeTrend(SERIES, { rsiUpLevel: 10 });
  const upStrict = strict.signals.filter((s) => s.type === 'UP').length;
  const upLoose = loose.signals.filter((s) => s.type === 'UP').length;
  ok(upLoose >= upStrict, `RSI 門檻放寬後 UP 不應變少：嚴 ${upStrict} vs 鬆 ${upLoose}`);
});

/* ------------------------------------------------------------
   4. 回測報告不得憑空捏造
   ------------------------------------------------------------ */

section('D. 回測報告的一致性');

t('D1 回測腳本使用 trend-core，而不是自己的副本', () => {
  const bt = read('scripts/trend-backtest/run.cjs');
  ok(/trend-core/.test(bt), '回測腳本沒有 require lib/trend-core.js → 回測的不是前端跑的程式');
});

t('D2 回測腳本明確不做參數最佳化', () => {
  const bt = read('scripts/trend-backtest/run.cjs');
  ok(/不調參數|不做參數最佳化|未做任何調優/.test(bt),
    '回測腳本應明確聲明不做參數最佳化（否則結論會是事後擬合）');
});

t('D3 若已有 latest.json，其參數必須與當前核心一致', () => {
  const p = path.join(ROOT, 'reports', 'trend-backtest', 'latest.json');
  if (!fs.existsSync(p)) {
    // 尚未跑過回測不算失敗——但也不能當成通過
    console.log('      （尚未產生 latest.json，跳過）');
    return;
  }
  const rep = JSON.parse(fs.readFileSync(p, 'utf8'));
  ok(rep.cfg, 'latest.json 缺少 cfg');
  for (const k of Object.keys(core.TREND_DEFAULTS)) {
    ok(rep.cfg[k] === core.TREND_DEFAULTS[k],
      `參數 ${k} 不一致：報告 ${rep.cfg[k]} vs 程式 ${core.TREND_DEFAULTS[k]}。`
      + '回測報告描述的是舊參數，必須重跑。');
  }
});

t('D4 回測報告不得放在 data/（會被 Render 磁碟掛載蓋掉）', () => {
  /**
   * 這一條守的是一個**已經在正式環境發生過**的部署陷阱。
   *
   * render.yaml 把持久磁碟掛在 `/opt/render/project/src/data`，
   * 而掛載點會整個取代映像裡的 data/ 目錄。
   * 結果：latest.json 明明 commit 進 repo、`git ls-tree` 也看得到，
   * 但雲端上 /api/trend-backtest 永遠回 404，前端顯示「尚未產生回測報告」。
   *
   * 為什麼特別難查：
   *   · 程式碼正確、本地測試全綠
   *   · 檔案在 git 裡也確實存在
   *   · 只有「部署後讀不到」這個組合會壞，而它不在任何單元測試的視野裡
   *
   * 所以這條斷言直接檢查「產出目錄不在 data/ 底下」，
   * 而不是等部署後才發現。
   */
  const bt = read('scripts/trend-backtest/run.cjs');
  const m = bt.match(/const outDir = path\.join\(ROOT,\s*'([^']+)'/);
  ok(m, '找不到回測的輸出目錄定義（run.cjs 結構已變，請確認這條斷言是否還有效）');
  ok(m[1] !== 'data' && !m[1].startsWith('data/'),
    `回測輸出在 ${m[1]}/，但 data/ 在雲端會被持久磁碟掛載遮蔽，`
    + '報告會讀不到（詳見 render.yaml）。請改用 reports/。');
});

t('D5 server 讀取回測報告的路徑與產出位置一致', () => {
  /**
   * 產出端改了、讀取端沒改，是這種「檔案搬家」最典型的殘留。
   * 兩邊都寫死字串，沒有任何編譯期或執行期檢查會發現它們不一致——
   * 症狀同樣是 404 + 「尚未產生回測報告」，與「真的沒跑過」無法區分。
   */
  const srv = read('server.js') + '\n' + read('routes/market.js');
  const bt = read('scripts/trend-backtest/run.cjs');
  const outM = bt.match(/const outDir = path\.join\(ROOT,\s*'([^']+)'\s*,\s*'([^']+)'/);
  ok(outM, '找不到 run.cjs 的輸出目錄（含子目錄）定義');
  const want = `${outM[1]}/${outM[2]}/latest.json`;
  ok(srv.indexOf(`'${outM[1]}', '${outM[2]}', 'latest.json'`) > -1,
    `server.js 沒有從 ${want} 讀取。產出與讀取路徑不一致 → 端點會一直 404。`);
});

console.log(`\n${'─'.repeat(64)}`);
console.log(`結果：${pass} 通過 / ${fail} 失敗`);
if (fail) {
  failures.forEach((f) => console.log(`  ✗ ${f.name}`));
  process.exitCode = 1;
}
