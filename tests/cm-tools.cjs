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

/**
 * 通道契約已於「轉折點包絡線」改版時變更，這裡的斷言同步更新。
 *
 * 舊契約（已廢除）：
 *   · 三條線都從第 0 根畫到最後一根，長度固定等於 n
 *   · source 只有 two_swing_highs / single_high_regression /
 *     horizontal_recent_band 三種
 *   · 不貼合現價時「退回近 20 根水平帶」
 *
 * 新契約：
 *   · **startIdx 之前一律是 null**（不再補線，這是「不懸空」的實作）
 *   · 只保證 startIdx 之後有值
 *   · source 反映「用什麼錨定」，見下方合法值清單
 *   · 沒有「退回水平帶」這種全域降級 —— 改用「分段」解決：
 *     結構過時不會整條線變成水平帶，而是只描述最近那一段
 */
t('通道陣列長度固定為 n，但 startIdx 之前必須是 null（不補線）', () => {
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

  /* 這就是「左半邊不懸空」的直接斷言 */
  const leftEmpty = ch.upper.slice(0, ch.startIdx).every((v) => v === null);
  ok(leftEmpty, `startIdx=${ch.startIdx} 之前仍有線（等於左半邊懸空）`);

  /* 右側必須真的有線，否則等於什麼都沒畫 */
  const rightFilled = ch.upper.slice(ch.startIdx).every((v) => v !== null);
  ok(rightFilled, 'startIdx 之後有 null（線斷掉）');
  ok(ch.startIdx >= 0 && ch.startIdx < 120, 'startIdx 越界：' + ch.startIdx);
});

t('startIdx 之後：上軌高於下軌、中軸在兩者之間', () => {
  const closes = [];
  for (let i = 0; i < 100; i += 1) closes.push(100 + Math.sin(i / 8) * 10);
  const ch = CM.buildChannel(mk(closes, { wick: 0 }), 10);
  for (let i = ch.startIdx; i < 100; i += 1) {
    ok(ch.upper[i] > ch.lower[i], `第 ${i} 根上軌未高於下軌`);
    ok(ch.mid[i] > ch.lower[i] && ch.mid[i] < ch.upper[i],
      `第 ${i} 根中軸未在兩軌之間`);
  }
});

/**
 * 這一條取代了舊的「退回水平帶」測試。
 *
 * 舊版遇到「先緩漲、最後暴跌」會把整條線退化成近 20 根的水平帶，
 * 等於放棄描述前面那段結構。新版改成「結構分段」：
 * 暴跌之後就只描述最近這一段，startIdx 會跟著往右移。
 *
 * 真正該守住的不變量是：**不管什麼走勢，畫面右側那段永遠被完整包住**。
 */
t('先緩漲後暴跌 → 只描述最近一段，且仍在包絡內', () => {
  const closes = [];
  for (let i = 0; i < 80; i += 1) closes.push(100 + i * 2);   // 漲到 258
  for (let i = 0; i < 30; i += 1) closes.push(258 - i * 5);   // 暴跌到 113
  const ch = CM.buildChannel(mk(closes, { wick: 0 }), 10);
  ok(ch !== null);

  /* 結構已轉為下跌，起點不該留在最左邊 */
  ok(ch.startIdx > 0, '暴跌後起點仍停在 0（舊結構被硬拉進來）');
  ok(ch.kind === 'down' || ch.kind === 'range',
    '暴跌 30 根後仍判成 ' + ch.kind + '（應為 down 或 range）');
  ok(ch.enclosed === true,
    `有 K 線穿出通道：breachUp=${ch.breachUp} breachDown=${ch.breachDown}`);
});

t('包絡完整性：任何走勢下 startIdx 之後都不得有 K 線穿出', () => {
  /*
   * 五種典型結構，全部檢查同一條不變量。
   * 這是規格那句「確保 100% 的 K 線實體與影線都包絡在通道內部」
   * 的直接驗證 —— 舊版完全沒有這個保證（下軌是上軌平移出來的，
   * 從頭到尾沒碰過任何低點）。
   */
  const cases = [];

  const up = [];
  for (let i = 0; i < 120; i += 1) up.push(100 + i * 0.6 + Math.sin(i / 5) * 1.2);
  cases.push(['純上升', up]);

  const down = [];
  for (let i = 0; i < 120; i += 1) down.push(200 - i * 0.7 + Math.sin(i / 5) * 1.5);
  cases.push(['純下降', down]);

  const box = [];
  for (let i = 0; i < 120; i += 1) box.push(150 + Math.sin(i / 4) * 3);
  cases.push(['橫盤', box]);

  const pop = [];
  for (let i = 0; i < 25; i += 1) pop.push(142.6 + Math.sin(i) * 0.4);
  for (let i = 0; i < 50; i += 1) pop.push(142.6 + i * 0.74);
  for (let i = 0; i < 40; i += 1) {
    const t = i / 39;
    const hi = 179.7 - t * 4.0;
    const lo = 173.5 + t * 2.0;
    pop.push(lo + (hi - lo) * (0.5 + 0.5 * Math.sin(i * 1.1)));
  }
  cases.push(['起漲後高檔收斂', pop]);

  const crash = [];
  for (let i = 0; i < 60; i += 1) crash.push(150 + Math.sin(i / 4) * 2);
  for (let i = 0; i < 60; i += 1) crash.push(150 - i * 1.5);
  cases.push(['橫盤後急跌', crash]);

  cases.forEach(([name, closes]) => {
    const bars = mk(closes, { wick: 0.5 });
    const ch = CM.buildChannel(bars);
    ok(ch !== null, name + '：通道為 null');
    ok(ch.enclosed === true,
      `${name}：有 K 線穿出（up=${ch.breachUp}, down=${ch.breachDown}）`);
    /* 獨立再算一次，不信任模組自己回報的 breach */
    let breach = 0;
    for (let i = ch.startIdx; i < bars.length; i += 1) {
      if (ch.upper[i] !== null && bars[i].h > ch.upper[i] + 1e-9) breach += 1;
      if (ch.lower[i] !== null && bars[i].l < ch.lower[i] - 1e-9) breach += 1;
    }
    eq(breach, 0, name + '：獨立稽核發現 ' + breach + ' 根穿出');
  });
});

t('必須是平行通道：上下軌寬度在整段內恆定', () => {
  /*
   * 通道的定義就是兩條平行線。寬度會變的「通道」其實是扇形，
   * 圖上兩條線會在右端張開或交叉，看起來像雜訊。
   *
   * 這支測試鎖住一個實際發生過的 bug（開發過程中，未上線）：
   *   recent_range 分支曾寫成「上軌與下軌各自獨立擬合 pivot」，
   *   兩條線斜率不同 → 上下軌在右端張開成喇叭口。
   *   VIX 實測：上軌 32.63→40.34、下軌 14.82→7.11，
   *   寬度從 17.81 張到 33.23（近兩倍），中軸卻固定不動。
   *
   * 修法：上軌連 pivot 高點（斜率由它決定），下軌**平行平移**
   * 到區間最低點 —— 與上升／下降通道一致的作法。
   *
   * 註：舊版（HEAD）在真實資料上本來就是平行的，因為它走的是
   * horizontal_recent_band（水平帶）。所以這支測試不是「舊版會失敗」，
   * 而是防止未來有人再把手改成兩條獨立擬合。
   */
  const cases = [];

  const box = [];
  for (let i = 0; i < 120; i += 1) box.push(150 + Math.sin(i / 4) * 3);
  cases.push(['橫盤', box]);

  const pop = [];
  for (let i = 0; i < 25; i += 1) pop.push(142.6 + Math.sin(i) * 0.4);
  for (let i = 0; i < 50; i += 1) pop.push(142.6 + i * 0.74);
  for (let i = 0; i < 40; i += 1) {
    const t = i / 39;
    const hi = 179.7 - t * 4.0;
    const lo = 173.5 + t * 2.0;
    pop.push(lo + (hi - lo) * (0.5 + 0.5 * Math.sin(i * 1.1)));
  }
  cases.push(['起漲後高檔收斂', pop]);

  /* 這段特意做出「離群長影」：左段一根插很深的下影，逼包絡微調
   * 把下軌往下推很多，右段就會顯得浮空 —— 正是喇叭口 bug 的溫床 */
  const spike = [];
  for (let i = 0; i < 60; i += 1) spike.push(150 + Math.sin(i / 3) * 2);
  for (let i = 0; i < 40; i += 1) spike.push(152 + Math.sin(i / 3) * 2);
  cases.push(['含離群長影的震盪', spike]);

  const crash = [];
  for (let i = 0; i < 60; i += 1) crash.push(150 + Math.sin(i / 4) * 2);
  for (let i = 0; i < 60; i += 1) crash.push(150 - i * 1.5);
  cases.push(['橫盤後急跌', crash]);

  cases.forEach(([name, closes]) => {
    const bars = mk(closes, { wick: 0.5 });
    const ch = CM.buildChannel(bars);
    ok(ch !== null, name + '：通道為 null');

    let wMin = Infinity;
    let wMax = -Infinity;
    for (let i = ch.startIdx; i < bars.length; i += 1) {
      if (ch.upper[i] === null || ch.lower[i] === null) continue;
      const w = ch.upper[i] - ch.lower[i];
      ok(w > 0, `${name}：第 ${i} 根上軌未高於下軌（交叉）`);
      if (w < wMin) wMin = w;
      if (w > wMax) wMax = w;
    }
    ok(wMin < Infinity, name + '：整段都沒有通道值');

    /*
     * 容差 1%：包絡微調是各自獨立平移的，浮點誤差會留下極小的寬度差。
     * 但真正的「兩條線斜率不同」會是雙位數百分比的差異，不會被放過。
     */
    const spread = (wMax - wMin) / wMax;
    ok(spread < 0.01,
      `${name}：上下軌不平行，寬度 ${wMin.toFixed(2)} → ${wMax.toFixed(2)}`
      + `（差 ${(spread * 100).toFixed(1)}%）`);
  });
});

t('結構分類正確（上升／下降／震盪）', () => {
  const up = [];
  for (let i = 0; i < 120; i += 1) up.push(100 + i * 0.6 + Math.sin(i / 5) * 1.2);
  eq(CM.buildChannel(mk(up, { wick: 0.5 })).kind, 'up', '純上升應判為 up');

  const down = [];
  for (let i = 0; i < 120; i += 1) down.push(200 - i * 0.7 + Math.sin(i / 5) * 1.5);
  eq(CM.buildChannel(mk(down, { wick: 0.5 })).kind, 'down', '純下降應判為 down');

  const box = [];
  for (let i = 0; i < 120; i += 1) box.push(150 + Math.sin(i / 4) * 3);
  eq(CM.buildChannel(mk(box, { wick: 0.5 })).kind, 'range', '橫盤應判為 range');
});

t('高檔橫盤優先於全段上升趨勢（規格：近期微調通道）', () => {
  /*
   * 這是規格明確點名的情境：主升段之後價格進入高檔橫盤。
   * 全段的中價斜率仍是正的（前面的漲勢決定的），若只看全段斜率
   * 就會畫出「從起漲點拉到現在」的長通道 —— 右半邊整片空白。
   *
   * 必須改判為 range，且起點落在最後 35% 附近。
   */
  const closes = [];
  for (let i = 0; i < 20; i += 1) closes.push(142.6 + Math.sin(i) * 0.5);
  for (let i = 0; i < 40; i += 1) closes.push(142.6 + i * 0.75);
  for (let i = 0; i < 15; i += 1) closes.push(172.6 + i * 0.2);
  for (let i = 0; i < 35; i += 1) closes.push(175.6 + Math.sin(i / 2.2) * 1.8);

  const ch = CM.buildChannel(mk(closes, { wick: 0.4 }));
  eq(ch.kind, 'range', '高檔橫盤應判為 range，實際為 ' + ch.kind);
  eq(ch.segment, 'recent_range', 'segment 應為 recent_range');
  ok(ch.startIdx >= Math.floor(closes.length * 0.6),
    `起點 ${ch.startIdx} 太靠左（應落在最後 35% 內）`);
  eq(ch.source, 'recent_micro_channel', 'source 應為 recent_micro_channel');
});

t('Pivot 偵測：左右各 3 根皆低於該點才算 Pivot High', () => {
  /*
   * 造一個明確的尖峰在 index 10，兩側各 3 根都比它低。
   * 再在 index 20 造一個「只有旁邊兩根較低、第 3 根較高」的偽峰，
   * 它不該被算成 pivot。
   */
  const highs = [
    10, 10, 10, 11, 12, 13, 14, 15, 16, 17, 30, 17, 16, 15, 14, 13, 12, 11,
    10, 10, 20, 10, 10, 10, 25, 10, 10, 10, 10, 10,
  ];
  const lows = highs.map((h) => h - 2);
  const piv = CM.pivotPoints(highs, lows, 3);
  const highIdx = piv.highs.map((p) => p.idx);
  ok(highIdx.indexOf(10) >= 0, 'index 10 的尖峰應被認出（實際：' + highIdx.join(',') + '）');
  eq(piv.highs.find((p) => p.idx === 10).price, 30, '峰價應為 30');
  /* 邊界上的點不可能成 pivot */
  ok(highIdx.every((i) => i >= 3 && i <= highs.length - 4),
    'pivot 出現在邊界（不可能有左右各 3 根可比）');
});

t('pivotWidth 可調，放寬後 pivot 數量不增加', () => {
  const closes = [];
  for (let i = 0; i < 120; i += 1) closes.push(150 + Math.sin(i / 3) * 6);
  const bars = mk(closes, { wick: 0.4 });
  const h = bars.map((b) => b.h);
  const l = bars.map((b) => b.l);
  const p3 = CM.pivotPoints(h, l, 3);
  const p5 = CM.pivotPoints(h, l, 5);
  ok(p5.highs.length <= p3.highs.length,
    `w=5 的 pivot 數 ${p5.highs.length} 不應多於 w=3 的 ${p3.highs.length}`);
});

t('通道 source 只會是合法值之一', () => {
  const closes = [];
  for (let i = 0; i < 100; i += 1) closes.push(100 + Math.sin(i / 6) * 8);
  const ch = CM.buildChannel(mk(closes), 10);
  ok(['pivot_lows', 'pivot_highs', 'recent_micro_channel', 'range_box',
    'range_low', 'range_high', 'flat_band']
    .indexOf(ch.source) >= 0, '非法 source：' + ch.source);
});

t('對外揭露 kind / segment / enclosed（給圖例與測試用）', () => {
  const closes = [];
  for (let i = 0; i < 100; i += 1) closes.push(100 + i * 0.5 + Math.sin(i / 4) * 1);
  const ch = CM.buildChannel(mk(closes, { wick: 0.3 }));
  ok(['up', 'down', 'range'].indexOf(ch.kind) >= 0, 'kind 非法：' + ch.kind);
  ok(typeof ch.segment === 'string' && ch.segment.length > 0, 'segment 缺失');
  ok(typeof ch.enclosed === 'boolean', 'enclosed 必須是布林');
  ok(Array.isArray(ch.anchorIdx) && ch.anchorIdx.length >= 2,
    'anchorIdx 至少要有 2 個（上軌與下軌各一個錨點）');
  ok(Array.isArray(ch.anchorDates), 'anchorDates 必須是陣列');
  eq(ch.anchorDates.length, ch.anchorIdx.length, 'anchorDates 與 anchorIdx 長度不符');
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
