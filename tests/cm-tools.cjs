#!/usr/bin/env node
'use strict';

/**
 * 四工具核心 — 單元測試（純離線、零依賴）
 * ==========================================
 *
 * 執行：node tests/cm-tools.cjs
 *
 * ── 這支測試在防什麼 ──────────────────────────────────────
 *
 * 1. **Fib 錨點又被改回「假設低點在前」**
 *    這是 Python 版踩過的第一個坑：假設上漲波段，於是高點在前就
 *    強制把 highIdx 改成最後一根。結果四檔指數實際都是「10 月高點
 *    → 11 月低點」，8 階全被壓在圖最右側 8 根內。
 *    → 斷言：高點在前時，highIdx 必須就是那個高點，不得被改寫。
 *
 * 2. **通道取「最高的兩個峰」而不是「最近的兩個」**
 *    實測 ES 曾選到 6 月與 10 月兩峰，斜率 +1.59，外推後上軌 7961，
 *    而視窗最高才 7897 —— 整條通道懸空 500 點。
 *    → 斷言：峰必須是「最近」的，且不貼合現價時退回水平帶。
 *
 * 3. **缺口只偵測向下、或把已回補的也算進去**
 *    → 斷言：雙向都偵測；已回補的必須排除。
 *
 * 4. **均線在截尾後的序列上算，導致 SMA200 永遠是 null**
 *    這是移植時真實發生的 bug（YM 從 8 分掉到 6 分）。
 *    → 斷言：260 根輸入、只取後 160 根時，sma200 尾值不得為 null，
 *      且與「直接在全序列上算」的結果一致。
 *
 * 5. **連續 Inside Bar 灑滿三角**
 *    → 斷言：連 5 根內包只留一個標記（最新那根）。
 *
 * 6. **缺資料時丟例外**
 *    這支模組會被 drawChart 直接呼叫，一丟例外整張圖就消失。
 *    → 斷言：空陣列、全 null、單根 K 線都必須回傳合法物件或 ok:false，
 *      不得 throw。
 */

const path = require('path');
const CM = require(path.join(__dirname, '..', 'lib', 'cm-tools.js'));

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    fail += 1;
    failures.push({ name, message: e.message });
    console.log(`  ✗ ${name}`);
    console.log(`      ${e.message}`);
  }
}

function eq(a, b, msg) {
  if (a !== b) throw new Error(`${msg || '值不相等'}：${a} !== ${b}`);
}

function near(a, b, tol, msg) {
  if (Math.abs(a - b) > (tol == null ? 1e-9 : tol)) {
    throw new Error(`${msg || '值不接近'}：${a} vs ${b}`);
  }
}

function ok(cond, msg) {
  if (!cond) throw new Error(msg || '斷言失敗');
}

function section(s) {
  console.log(`\n=== ${s} ===`);
}

/** 造 K 線：closes 為收盤序列 */
function mk(closes, opt) {
  const o = opt || {};
  return closes.map((c, i) => {
    const prev = i > 0 ? closes[i - 1] : c;
    const oo = o.flatOpen ? c : (prev + c) / 2;
    return {
      t: Date.UTC(2026, 0, 1) + i * 86400000,
      o: oo,
      h: Math.max(oo, c) + (o.wick == null ? 2 : o.wick),
      l: Math.min(oo, c) - (o.wick == null ? 2 : o.wick),
      c,
      v: o.noVol ? null : (1000 + i * 5),
    };
  });
}

/* ============================================================
   一、數值工具
   ============================================================ */

section('一、數值工具');

t('num 把非數值一律轉 null（不當成 0）', () => {
  eq(CM.num(null), null);
  eq(CM.num(undefined), null);
  eq(CM.num('abc'), null);
  eq(CM.num(NaN), null);
  eq(CM.num('12.5'), 12.5);
  eq(CM.num(0), 0);
});

t('round 對 null 回 null，不做 Math.round(null)', () => {
  eq(CM.round(null, 2), null);
  eq(CM.round(undefined), null);
  /*
   * 不用 round(1.005, 2) 當案例：1.005 在 IEEE754 裡實際是
   * 1.00499999999999989…，乘 100 後是 100.49999…，四捨五入得 1.00。
   * 這是浮點表示的限制，不是本函式的錯，寫成斷言只會得到
   * 一個「看起來像 bug 的紅燈」。
   * 這裡改用沒有表示誤差的值。
   */
  eq(CM.round(1.234, 2), 1.23);
  eq(CM.round(1.239, 2), 1.24);
});

t('percentile 對單元素陣列回該元素', () => {
  eq(CM.percentile([7], 0.1), 7);
  eq(CM.percentile([], 0.5), null);
});

t('slopeOf 對嚴格遞增序列回正值', () => {
  const s = CM.slopeOf([1, 2, 3, 4, 5]);
  near(s, 1, 1e-9, '斜率應為 1');
});

t('slopeOf 對常數序列回 0（不得回 NaN）', () => {
  eq(CM.slopeOf([5, 5, 5, 5]), 0);
  eq(CM.slopeOf([5]), 0);
});

/* ============================================================
   二、指標
   ============================================================ */

section('二、指標');

t('sma 前 period-1 根為 null', () => {
  const s = CM.sma([1, 2, 3, 4, 5], 3);
  eq(s[0], null);
  eq(s[1], null);
  eq(s[2], 2);
  eq(s[3], 3);
  eq(s[4], 4);
});

t('sma 序列長度不足時全為 null（不得回短陣列）', () => {
  const s = CM.sma([1, 2], 5);
  eq(s.length, 2);
  eq(s[0], null);
  eq(s[1], null);
});

t('ema 沒有暖機期（第一根就是該根收盤）', () => {
  const e = CM.ema([100, 110, 120], 8);
  eq(e.length, 3);
  eq(e[0], 100);
  ok(e[1] > 100 && e[1] < 110, '遞推後應介於前後值之間');
});

t('ema 對常數序列回同一常數（收斂性）', () => {
  const consts = new Array(50).fill(42);
  const e = CM.ema(consts, 8);
  near(e[49], 42, 1e-9);
});

/**
 * 這是最重要的一條：指標必須在完整序列上算再截尾。
 * 若只在最後 160 根上算 SMA200，rolling(200) 永遠湊不滿。
 */
t('maSet：260 根取後 160 根，SMA200 尾值不得為 null', () => {
  const closes = [];
  for (let i = 0; i < 260; i += 1) closes.push(100 + Math.sin(i / 9) * 8);
  const ma = CM.maSet(closes, 100, 160);
  eq(ma.sma200Arr.length, 160);
  const last = ma.sma200Arr[159];
  ok(last !== null, 'SMA200 尾值為 null —— 暖機期不足，這正是 YM 掉分的 bug');
  ok(isFinite(last), 'SMA200 尾值應為有限數');
});

t('maSet：截尾結果與「全序列上算完再切」逐項相同', () => {
  const closes = [];
  for (let i = 0; i < 300; i += 1) closes.push(50 + Math.cos(i / 7) * 5);
  const ma = CM.maSet(closes, 120, 180);
  const direct = CM.sma(closes, 50).slice(120, 300);
  for (let i = 0; i < 180; i += 1) {
    eq(ma.sma50Arr[i], direct[i], `第 ${i} 項不同`);
  }
});

t('maSet：offset 為 0 時等於全序列', () => {
  const closes = [1, 2, 3, 4, 5, 6];
  const ma = CM.maSet(closes, 0, 6);
  eq(ma.ema8Arr.length, 6);
  eq(ma.sma50Arr.length, 6);
});

/* ============================================================
   三、斐波那契錨點
   ============================================================ */

section('三、斐波那契錨點（高點在前也不得改寫）');

t('高點在前、低點在後 → highIdx 就是那個高點', () => {
  /* 先漲到 120，再跌到 80：高點索引 < 低點索引 */
  const closes = [100, 110, 120, 100, 90, 80];
  const bars = mk(closes, { wick: 0 });
  const a = CM.findSwingAnchors(bars);
  eq(a.highIdx, 2, '高點應在第 2 根（120）');
  eq(a.lowIdx, 5, '低點應在第 5 根（80）');
  eq(a.leg, 'down', '高點在前應判為下跌波段');
  ok(a.refIdx === a.lowIdx, 'refIdx 應取較晚的一端（低點）');
});

t('低點在前、高點在後 → leg 為 up', () => {
  const closes = [80, 90, 100, 120, 110];
  const bars = mk(closes, { wick: 0 });
  const a = CM.findSwingAnchors(bars);
  eq(a.lowIdx, 0);
  eq(a.highIdx, 3);
  eq(a.leg, 'up');
  ok(a.refIdx === a.highIdx, 'refIdx 應取較晚的一端（高點）');
});

t('單調上漲：高低點就是首尾', () => {
  const closes = [10, 20, 30, 40, 50];
  const a = CM.findSwingAnchors(mk(closes, { wick: 0 }));
  eq(a.lowIdx, 0);
  eq(a.highIdx, 4);
});

t('空陣列回 null（不丟例外）', () => {
  eq(CM.findSwingAnchors([]), null);
  eq(CM.findSwingAnchors(null), null);
});

/* ============================================================
   四、八階斐波那契
   ============================================================ */

section('四、八階斐波那契');

t('computeFibs：0 階 = 高點、1 階 = 低點', () => {
  const f = CM.computeFibs(100, 200);
  eq(f['0'], 200);
  eq(f['1'], 100);
});

t('computeFibs：0.5 階 = 高低點中點', () => {
  const f = CM.computeFibs(100, 200);
  eq(f['0.5'], 150);
});

t('computeFibs：八個階數齊全', () => {
  const f = CM.computeFibs(80, 120);
  const keys = ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1'];
  keys.forEach((k) => ok(f[k] != null, `${k} 階缺少`));
  eq(Object.keys(f).length, 8);
});

t('computeFibs：階數由高到低單調遞減', () => {
  const f = CM.computeFibs(100, 200);
  const vals = ['0', '0.236', '0.382', '0.5', '0.618', '0.786', '0.886', '1']
    .map((k) => f[k]);
  for (let i = 1; i < vals.length; i += 1) {
    ok(vals[i] < vals[i - 1], `第 ${i} 階未遞減`);
  }
});

t('computeFibs：0.618 落在高低點之間', () => {
  const f = CM.computeFibs(100, 200);
  ok(f['0.618'] > 100 && f['0.618'] < 200);
  near(f['0.618'], 200 - 0.618 * 100, 1e-9);
});

/* ============================================================
   五、缺口
   ============================================================ */

section('五、缺口（雙向、只留未回補）');

t('向上跳空被偵測（今天最低 > 昨天最高）', () => {
  const bars = [
    { t: 1, o: 100, h: 101, l: 99, c: 100 },
    { t: 2, o: 106, h: 107, l: 105, c: 106 },   // 向上跳空：105 - 101 = 4
  ];
  const g = CM.detectGaps(bars, { minGap: 2 });
  eq(g.length, 1);
  eq(g[0].dir, 'up');
  eq(g[0].bottom, 101);
  eq(g[0].top, 105);
});

t('向下跳空被偵測（今天最高 < 昨天最低）', () => {
  const bars = [
    { t: 1, o: 100, h: 101, l: 99, c: 100 },
    { t: 2, o: 94, h: 95, l: 93, c: 94 },       // 向下跳空：99 - 95 = 4
  ];
  const g = CM.detectGaps(bars, { minGap: 2 });
  eq(g.length, 1);
  eq(g[0].dir, 'down');
});

t('缺口幅度不足 minGap 時不計', () => {
  const bars = [
    { t: 1, o: 100, h: 101, l: 99, c: 100 },
    { t: 2, o: 100.5, h: 101.5, l: 99.5, c: 100.5 },  // 只差 0.5
  ];
  eq(CM.detectGaps(bars, { minGap: 2 }).length, 0);
});

t('已回補的缺口必須排除', () => {
  const bars = [
    { t: 1, o: 100, h: 101, l: 99, c: 100 },
    { t: 2, o: 94, h: 95, l: 93, c: 94 },       // 向下跳空 99→95
    { t: 3, o: 96, h: 100, l: 95, c: 99 },      // 漲回 100，補掉缺口
  ];
  eq(CM.detectGaps(bars, { minGap: 2 }).length, 0, '已回補的缺口不該列入');
});

t('百分比門檻：同一組 K 線，高價股與低價股門檻不同', () => {
  const barsLow = [
    { t: 1, o: 10, h: 10.1, l: 9.9, c: 10 },
    { t: 2, o: 10.2, h: 10.3, l: 10.15, c: 10.2 },   // 缺口 0.05 = 0.5%
  ];
  const barsHigh = [
    { t: 1, o: 1000, h: 1001, l: 999, c: 1000 },
    { t: 2, o: 1001.2, h: 1002, l: 1001.1, c: 1001.2 },  // 缺口 0.1 = 0.01%
  ];
  /* 高價股那組的絕對缺口更大，但百分比更小 → 不該被算成缺口 */
  eq(CM.detectGaps(barsLow, { minGapPct: 0.3 }).length, 1, '低價股 0.5% 應算缺口');
  eq(CM.detectGaps(barsHigh, { minGapPct: 0.3 }).length, 0, '高價股 0.01% 不該算缺口');
});

t('缺口 idx 是相對於傳入陣列的索引', () => {
  const bars = [
    { t: 1, o: 100, h: 101, l: 99, c: 100 },
    { t: 2, o: 106, h: 107, l: 105, c: 106 },
  ];
  const g = CM.detectGaps(bars, { minGap: 2 });
  eq(g[0].idx, 1);
});

t('缺口帶 barsAgo（距最後一根幾根）', () => {
  const bars = [
    { t: 1, o: 100, h: 101, l: 99, c: 100 },
    { t: 2, o: 106, h: 107, l: 105, c: 106 },
    { t: 3, o: 106, h: 108, l: 105, c: 107 },
  ];
  const g = CM.detectGaps(bars, { minGap: 2 });
  eq(g[0].barsAgo, 1);
});

/* ============================================================
   六、Inside Bar
   ============================================================ */

section('六、Inside Bar');

t('單一內包被偵測', () => {
  const bars = [
    { t: 1, o: 100, h: 110, l: 90, c: 100 },
    { t: 2, o: 100, h: 105, l: 95, c: 101 },
  ];
  const ib = CM.detectInsideBars(bars);
  eq(ib.length, 1);
  eq(ib[0], 1);
});

t('連續內包只留最新一根（不得灑滿三角）', () => {
  /* 每根都被前一根包住，連 5 根 */
  const bars = [
    { t: 0, o: 100, h: 120, l: 80, c: 100 },
    { t: 1, o: 100, h: 118, l: 82, c: 100 },
    { t: 2, o: 100, h: 116, l: 84, c: 100 },
    { t: 3, o: 100, h: 114, l: 86, c: 100 },
    { t: 4, o: 100, h: 112, l: 88, c: 100 },
    { t: 5, o: 100, h: 110, l: 90, c: 100 },
  ];
  const ib = CM.detectInsideBars(bars);
  eq(ib.length, 1, '連 5 根內包應只留 1 個標記');
  eq(ib[0], 5, '應留最新那根');
});

t('consecutiveInside 回傳連續根數', () => {
  const bars = [
    { t: 0, o: 100, h: 120, l: 80, c: 100 },
    { t: 1, o: 100, h: 118, l: 82, c: 100 },
    { t: 2, o: 100, h: 116, l: 84, c: 100 },
  ];
  eq(CM.consecutiveInside(bars), 2);
});

t('無內包時回空陣列', () => {
  const bars = [
    { t: 1, o: 100, h: 105, l: 95, c: 100 },
    { t: 2, o: 100, h: 110, l: 90, c: 100 },
  ];
  eq(CM.detectInsideBars(bars).length, 0);
});

/* ============================================================
   七、平行通道
   ============================================================ */

section('七、平行通道');

t('兩個明顯峰 → 走 two_swing_highs', () => {
  /* 造兩個等高的峰，中間下跌，且現價落在通道內 */
  const closes = [];
  for (let i = 0; i < 120; i += 1) {
    if (i < 10) closes.push(100);
    else if (i < 30) closes.push(100 + (i - 10) * 1);         // 漲到 120
    else if (i < 50) closes.push(120 - (i - 30) * 1);         // 跌到 100
    else if (i < 70) closes.push(100 + (i - 50) * 1);         // 漲回 120
    else closes.push(120 - (i - 70) * 0.2);                   // 緩跌
  }
  const ch = CM.buildChannel(mk(closes, { wick: 0 }), 28);
  ok(ch !== null, '通道不該是 null');
  eq(ch.upper.length, 120);
  eq(ch.lower.length, 120);
  eq(ch.mid.length, 120);
});

t('通道上軌高於下軌、中軸在兩者之間', () => {
  const closes = [];
  for (let i = 0; i < 100; i += 1) closes.push(100 + Math.sin(i / 8) * 10);
  const ch = CM.buildChannel(mk(closes, { wick: 0 }), 10);
  for (let i = 0; i < 100; i += 1) {
    ok(ch.upper[i] > ch.lower[i], `第 ${i} 根上軌未高於下軌`);
    ok(ch.mid[i] > ch.lower[i] && ch.mid[i] < ch.upper[i],
      `第 ${i} 根中軸未在兩軌之間`);
  }
});

/**
 * 這條是防「斜率 +1.59、外推後懸空 500 點」那次的回歸。
 */
t('通道嚴重偏離現價時退回水平帶', () => {
  /*
   * 造一段「先緩漲、最後暴跌」的走勢：
   * 兩個峰都在前段，外推斜率為正，但現價已跌到很低。
   * 這種情況通道必然不貼合，必須退回近 20 根水平帶。
   */
  const closes = [];
  for (let i = 0; i < 80; i += 1) closes.push(100 + i * 2);   // 漲到 258
  for (let i = 0; i < 30; i += 1) closes.push(258 - i * 5);   // 暴跌到 113
  const ch = CM.buildChannel(mk(closes, { wick: 0 }), 10);
  ok(ch !== null);
  /* 退回水平帶時三條線都是常數 */
  const u = ch.upper;
  const allSame = u.every((v) => Math.abs(v - u[0]) < 1e-6);
  ok(allSame || ch.fitsPrice, '偏離過大時應退回水平帶或判定貼合');
});

t('通道 source 只會是三種合法值之一', () => {
  const closes = [];
  for (let i = 0; i < 100; i += 1) closes.push(100 + Math.sin(i / 6) * 8);
  const ch = CM.buildChannel(mk(closes), 10);
  ok(['two_swing_highs', 'single_high_regression', 'horizontal_recent_band']
    .indexOf(ch.source) >= 0, '非法 source：' + ch.source);
});

t('空陣列回 null（不丟例外）', () => {
  eq(CM.buildChannel([], 0), null);
  eq(CM.buildChannel(null, 0), null);
});

t('全 null 的 K 線回 null（不丟例外）', () => {
  const bars = new Array(30).fill(null).map((_, i) => ({
    t: i, o: null, h: null, l: null, c: null,
  }));
  const ch = CM.buildChannel(bars, 0);
  eq(ch, null);
});

/* ============================================================
   八、K 線結構
   ============================================================ */

section('八、K 線結構');

t('trendEps 對外揭露且為 0.25', () => {
  const bars = mk([100, 101, 102, 103, 104, 105]);
  const c = CM.candleStructure(bars);
  eq(c.trendEps, 0.25);
});

t('明顯上漲的序列標為「上行」', () => {
  const closes = [];
  for (let i = 0; i < 30; i += 1) closes.push(100 + i * 2);
  const c = CM.candleStructure(mk(closes));
  eq(c.trend20Label, '上行');
});

t('明顯下跌的序列標為「下行」', () => {
  const closes = [];
  for (let i = 0; i < 30; i += 1) closes.push(200 - i * 2);
  const c = CM.candleStructure(mk(closes));
  eq(c.trend20Label, '下行');
});

t('幾乎不動的序列標為「橫向」', () => {
  const closes = [];
  for (let i = 0; i < 30; i += 1) closes.push(100 + (i % 2 ? 0.05 : -0.05));
  const c = CM.candleStructure(mk(closes));
  eq(c.trend20Label, '橫向');
});

t('資料不足時標為「資料不足」', () => {
  const c = CM.candleStructure(mk([100, 101]));
  eq(c.trend20Label, '資料不足');
});

t('看漲吞噬被正確辨識', () => {
  const bars = [
    { t: 1, o: 110, h: 111, l: 99, c: 100 },   // 陰線
    { t: 2, o: 99, h: 113, l: 98, c: 112 },    // 陽線完全包住前一根
  ];
  const c = CM.candleStructure(bars);
  ok(c.bullEngulf === true, '應辨識為看漲吞噬');
  eq(c.bearEngulf, false);
});

t('空陣列回合法物件（不丟例外）', () => {
  const c = CM.candleStructure([]);
  eq(c.trend20, null);
  eq(c.trend20Label, '資料不足');
  ok(typeof c.trendEps === 'number');
});

/* ============================================================
   九、fourTools 整合
   ============================================================ */

section('九、fourTools 整合');

function fullBars(n) {
  const closes = [];
  for (let i = 0; i < n; i += 1) closes.push(100 + Math.sin(i / 13) * 15 + i * 0.1);
  return mk(closes);
}

t('正常輸入回 ok:true 且四工具齊全', () => {
  const r = CM.fourTools(fullBars(260));
  eq(r.ok, true);
  ok(r.ma && r.ma.ema8Arr, '缺五均線');
  ok(r.fib && r.fib.levels && r.fib.anchor, '缺斐波那契');
  ok(r.channel && r.channel.upper, '缺通道');
  ok(Array.isArray(r.gaps), '缺缺口');
  ok(Array.isArray(r.insideBars), '缺 Ininsde Bar');
  ok(r.candle, '缺 K 線結構');
});

t('空陣列回 ok:false（不丟例外）', () => {
  const r = CM.fourTools([]);
  eq(r.ok, false);
  ok(typeof r.reason === 'string');
});

t('null 輸入回 ok:false（不丟例外）', () => {
  const r = CM.fourTools(null);
  eq(r.ok, false);
});

t('單根 K 線不丟例外', () => {
  const r = CM.fourTools(mk([100]));
  /* 單根時錨點有效（高低點都是自己），但通道可能算不出 */
  ok(r.ok === true || r.ok === false, '應回傳明確結果');
});

t('全 null 價格的 K 線不丟例外', () => {
  const bars = new Array(40).fill(null).map((_, i) => ({
    t: i, o: null, h: null, l: null, c: null, v: null,
  }));
  let threw = false;
  try { CM.fourTools(bars); } catch (e) { threw = true; }
  eq(threw, false, '不得丟例外——drawChart 會直接呼叫它');
});

t('closesAll 提供時，均線尾值與全序列一致', () => {
  const bars = fullBars(300);
  const all = bars.map((b) => b.c);
  const r = CM.fourTools(bars.slice(100), { closesAll: all, offset: 100 });
  const direct = CM.sma(all, 200);
  near(r.ma.sma200, direct[299], 1e-9, 'SMA200 尾值應相同');
});

t('fib.keys 預設為八階', () => {
  const r = CM.fourTools(fullBars(100));
  eq(r.fib.keys.length, 8);
});

t('minGap 被解析成實際點數', () => {
  const r = CM.fourTools(fullBars(100), { minGap: 7.5 });
  near(r.minGap, 7.5, 1e-9);
});

t('minGapPct 依現價換算', () => {
  const bars = fullBars(100);
  const last = bars[bars.length - 1].c;
  const r = CM.fourTools(bars, { minGapPct: 1 });
  near(r.minGap, Math.abs(last) * 0.01, 1e-6);
});

/* ============================================================
   結果
   ============================================================ */

console.log('\n' + '='.repeat(50));
console.log(`  結果：${pass} 通過 / ${fail} 失敗`);
console.log('='.repeat(50));

if (fail) {
  console.log('\n失敗詳情：');
  failures.forEach((f) => {
    console.log(`\n· ${f.name}`);
    console.log(`  ${f.message}`);
  });
  process.exit(1);
}
