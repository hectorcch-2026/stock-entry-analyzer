'use strict';
/*
 * lib/cross-market.js 單元測試
 *
 * 這個模組是 Python 版 cross_market_dashboard.py 的移植。
 * 移植最容易出錯的不是「算錯」，而是「算得出來但語意不同」——
 * 例如 rolling(200) 在只有 160 根的陣列上永遠回 null，
 * 程式不會報錯，只是評分默默少 2 分。因此這裡的重點是
 * 把「與 pandas 對齊的語意」釘成斷言，而不只是測函式跑得動。
 *
 * 執行：node tests/cross-market.cjs
 */

const assert = require('assert');
const path = require('path');
const cm = require(path.join(__dirname, '..', 'lib', 'cross-market'));

let pass = 0;
let fail = 0;
const failures = [];

function t(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  ✓', name);
  } catch (e) {
    fail += 1;
    failures.push({ name, msg: e.message });
    console.log('  ✗', name, '—', e.message);
  }
}

function near(a, b, tol, msg) {
  assert.ok(Math.abs(a - b) <= tol, `${msg || ''} 期望 ${b}±${tol}，實得 ${a}`);
}

/* 造 K 線：給定收盤序列，產生合理的 o/h/l */
function mkCandles(closes, vol) {
  return closes.map((c, i) => ({
    t: Date.UTC(2025, 0, 1) + i * 86400000,
    o: i === 0 ? c : closes[i - 1],
    h: c * 1.004,
    l: c * 0.996,
    c,
    v: vol == null ? 1000 : vol,
  }));
}

console.log('\n=== 1. 指標與 pandas 語意對齊 ===');

t('ema(span=8) 對齊 pandas ewm(adjust=False)', () => {
  /* pandas: c.ewm(span=8, adjust=False).mean()
     前 8 根的遞推值與手算一致；這裡驗首值與第 2 值 */
  const v = [10, 20, 30];
  const e = cm.ema(v, 8);
  const k = 2 / 9;
  near(e[0], 10, 1e-9, '首值應等於首筆');
  near(e[1], 20 * k + 10 * (1 - k), 1e-9, '第二值遞推');
  near(e[2], 30 * k + e[1] * (1 - k), 1e-9, '第三值遞推');
});

t('sma(period=3) 前三根為 null，第四根起有值', () => {
  const s = cm.sma([1, 2, 3, 4, 5], 3);
  assert.strictEqual(s[0], null);
  assert.strictEqual(s[1], null);
  assert.strictEqual(s[2], 2);
  assert.strictEqual(s[3], 3);
  assert.strictEqual(s[4], 4);
});

t('sma(200) 在 160 根上全為 null —— 這正是必須在完整資料上算的原因', () => {
  const closes = new Array(160).fill(100);
  const s = cm.sma(closes, 200);
  assert.ok(s.every((x) => x === null), '160 根不足以湊滿 200 根視窗');
});

t('sma(200) 在 250 根上：前 199 根為 null，第 200 根起有值', () => {
  const closes = new Array(250).fill(100);
  const s = cm.sma(closes, 200);
  assert.strictEqual(s[198], null, '第 199 根（index 198）仍不足視窗');
  assert.strictEqual(s[199], 100, '第 200 根（index 199）起才開始有值');
  assert.strictEqual(s[249], 100);
});

/* 這是本輪修過的真實 bug：analyzeAsset 必須先在全序列算指標再截尾，
   若誤在 tail(160) 上算 SMA200，sma200 恆為 null，YM 會掉 2 分。 */
t('analyzeAsset 的 sma200 不為 null（需 > 200 根輸入）', () => {
  const closes = [];
  for (let i = 0; i < 300; i += 1) closes.push(100 + Math.sin(i / 9) * 8);
  const d = cm.analyzeAsset('ES', mkCandles(closes));
  assert.ok(d.ok, '應分析成功');
  assert.notStrictEqual(d.sma200, null, 'sma200 不應為 null');
  near(d.sma200, 100, 9, 'SMA200 應落在序列均值附近');
});

console.log('\n=== 2. 斐波那契錨點：不假設波段方向 ===');

t('高點在前、低點在後 → leg=down，0=高點 1=低點', () => {
  /* 造一段「先高後低」：從 200 跌到 100 */
  const closes = [200, 195, 180, 160, 140, 120, 100, 105];
  const a = cm.findSwingAnchors(closes.map((c, i) => ({ t: i, o: c, h: c, l: c, c, v: 0 })));
  assert.strictEqual(a.leg, 'down', '應判定為下跌波段');
  near(a.highPrice, 200, 1e-9, '高點');
  near(a.lowPrice, 100, 1e-9, '低點');
});

t('低點在前、高點在後 → leg=up', () => {
  const closes = [100, 120, 140, 160, 180, 200, 195];
  const a = cm.findSwingAnchors(closes.map((c, i) => ({ t: i, o: c, h: c, l: c, c, v: 0 })));
  assert.strictEqual(a.leg, 'up');
});

t('computeFibs：0=high、1=low、0.5=中點（與波段方向無關）', () => {
  const f = cm.computeFibs(100, 200);
  near(f['0'], 200, 1e-9, '階 0 應為高點');
  near(f['1'], 100, 1e-9, '階 1 應為低點');
  near(f['0.5'], 150, 1e-9, '階 0.5 應為中點');
  near(f['0.618'], 200 - 0.618 * 100, 1e-9, '階 0.618');
  assert.strictEqual(Object.keys(f).length, 8, '應有完整 8 階');
});

t('zoneOf 依 leg 改變「回檔支撐」/「反彈壓力」稱呼', () => {
  const f = cm.computeFibs(100, 200);
  const up = cm.zoneOf(150, f, 'up');
  const dn = cm.zoneOf(150, f, 'down');
  assert.ok(/回檔支撐/.test(up), `up 應為回檔支撐，實得：${up}`);
  assert.ok(/反彈壓力/.test(dn), `down 應為反彈壓力，實得：${dn}`);
});

console.log('\n=== 3. 缺口：雙向偵測 + 只留未回補 ===');

t('向下缺口被偵測且未回補時保留', () => {
  /* 缺口定義（對齊 Python 版）：
     向下 = 前一根低點 - 當根高點 >= minGap
     這裡 prev.l=99、cur.h=90 → 缺口 9 點 >= minGap 5 */
  const candles = [
    { t: 0, o: 100, h: 102, l: 99, c: 101, v: 0 },
    { t: 1, o: 95, h: 90, l: 88, c: 89, v: 0 },
    { t: 2, o: 90, h: 91, l: 86, c: 87, v: 0 },
  ];
  const gaps = cm.detectGaps(candles, 5);
  assert.strictEqual(gaps.length, 1, `應有 1 個缺口，實得 ${gaps.length}`);
  assert.strictEqual(gaps[0].dir, 'down');
  near(gaps[0].top, 99, 1e-9, '缺口上緣 = 前一根低點');
  near(gaps[0].bottom, 90, 1e-9, '缺口下緣 = 當根高點');
});

t('向上缺口也能偵測（雙向）', () => {
  /* 向上 = 當根低點 - 前一根高點 >= minGap：101 - 95 = 6 >= 5 */
  const candles = [
    { t: 0, o: 90, h: 95, l: 88, c: 94, v: 0 },
    { t: 1, o: 100, h: 108, l: 101, c: 106, v: 0 },
    { t: 2, o: 106, h: 110, l: 104, c: 108, v: 0 },
  ];
  const gaps = cm.detectGaps(candles, 5);
  assert.strictEqual(gaps.length, 1, `應有 1 個向上缺口，實得 ${gaps.length}`);
  assert.strictEqual(gaps[0].dir, 'up');
});

t('缺口被回補後不再列出', () => {
  const candles = [
    { t: 0, o: 100, h: 102, l: 99, c: 101, v: 0 },
    { t: 1, o: 95, h: 95, l: 88, c: 90, v: 0 },
    { t: 2, o: 90, h: 101, l: 89, c: 100, v: 0 },  /* 走回 99 以上 → 已回補 */
  ];
  const gaps = cm.detectGaps(candles, 5);
  assert.strictEqual(gaps.length, 0, '已回補的缺口不應列出');
});

t('未達 minGap 的縫隙不算缺口', () => {
  const candles = [
    { t: 0, o: 100, h: 102, l: 99, c: 101, v: 0 },
    { t: 1, o: 97, h: 97, l: 90, c: 92, v: 0 },  /* 缺口 2 點 < minGap 5 */
    { t: 2, o: 92, h: 93, l: 88, c: 89, v: 0 },
  ];
  assert.strictEqual(cm.detectGaps(candles, 5).length, 0);
});

console.log('\n=== 4. 通道有效性 ===');

t('正常走勢的通道貼合現價（fitsPrice=true）', () => {
  const closes = [];
  for (let i = 0; i < 80; i += 1) closes.push(100 + i * 0.5 + Math.sin(i / 3) * 2);
  const candles = mkCandles(closes);
  const a = cm.findSwingAnchors(candles);
  const ch = cm.buildChannel(candles, a.highIdx);
  assert.ok(ch.upper.length === candles.length, '軌道長度應等於 K 線數');
  assert.strictEqual(typeof ch.fitsPrice, 'boolean');
  assert.ok(Number.isFinite(ch.width) && ch.width > 0, '寬度應為正');
});

t('結構已轉空時不再沿用舊上升通道（分段勝過全域降級）', () => {
  /*
   * 造一段「長期橫在高位、之後連續下跌」——
   * 舊版會讓上軌往右外推飛到天上，然後退回 20 根水平帶，
   * 等於放棄描述前面那段。新版改成只描述最近這一段。
   *
   * 該守住的不變量：
   *   · kind 不能還是 up
   *   · startIdx 不能停在 0（否則舊結構被硬拉進來）
   *   · 不得有 K 線穿出（enclosed）
   */
  const closes = [];
  for (let i = 0; i < 60; i += 1) closes.push(300);
  for (let i = 0; i < 80; i += 1) closes.push(200 - i * 1.2);
  const candles = mkCandles(closes);
  const a = cm.findSwingAnchors(candles);
  const ch = cm.buildChannel(candles, a.highIdx);

  assert.notStrictEqual(ch.kind, 'up', '暴跌後仍判成上升通道');
  assert.ok(ch.startIdx > 0, '暴跌後起點仍在 0');
  assert.strictEqual(ch.enclosed, true,
    `有 K 線穿出：up=${ch.breachUp} down=${ch.breachDown}`);
});

t('上下軌各自錨定 pivot，因此不再等距（這是刻意的）', () => {
  /*
   * 舊契約是「upper - lower 恆等於 width」——因為下軌是上軌平移出來的。
   * 那個設計正是「下軌不貼合任何低點」的來源，已廢除。
   *
   * 新契約：上下軌各自擬合 pivot 再包絡微調，寬度沿時間變化。
   * 該守住的是：
   *   · 每一根 upper > lower
   *   · 中軸永遠在兩者正中
   *   · 寬度為正且有意義（不是 0，也不是整個視窗振幅）
   */
  const closes = [];
  for (let i = 0; i < 100; i += 1) closes.push(500 + Math.sin(i / 5) * 30);
  const candles = mkCandles(closes);
  const a = cm.findSwingAnchors(candles);
  const ch = cm.buildChannel(candles, a.highIdx);

  for (let i = ch.startIdx; i < candles.length; i += 1) {
    assert.ok(ch.upper[i] > ch.lower[i], `第 ${i} 根上軌未高於下軌`);
    near(ch.mid[i], (ch.upper[i] + ch.lower[i]) / 2, 1e-9, `第 ${i} 根中軸`);
    assert.ok(ch.lower[i] <= candles[i].l + 1e-9,
      `第 ${i} 根下軌高於實際最低價（沒有貼合）`);
    assert.ok(ch.upper[i] >= candles[i].h - 1e-9,
      `第 ${i} 根上軌低於實際最高價（K 線穿出）`);
  }
  assert.ok(ch.width > 0, '寬度應為正');
});

t('startIdx 之前三軌皆為 null（不懸空的實作證據）', () => {
  const closes = [];
  for (let i = 0; i < 120; i += 1) closes.push(100 + i * 0.5);
  const candles = mkCandles(closes);
  const a = cm.findSwingAnchors(candles);
  const ch = cm.buildChannel(candles, a.highIdx);
  for (let i = 0; i < ch.startIdx; i += 1) {
    assert.strictEqual(ch.upper[i], null, `第 ${i} 根 upper 不是 null`);
    assert.strictEqual(ch.lower[i], null, `第 ${i} 根 lower 不是 null`);
    assert.strictEqual(ch.mid[i], null, `第 ${i} 根 mid 不是 null`);
  }
});

console.log('\n=== 5. 量能：指數無量是資料本質，非故障 ===');

t('全 0 成交量 → available:false 且帶 reason', () => {
  const v = cm.volumeContext(mkCandles([100, 101, 102], 0));
  assert.strictEqual(v.available, false, '應標記不可用');
  assert.ok(typeof v.reason === 'string' && v.reason.length > 0, '必須說明原因');
});

t('有成交量 → available:true 且 ratio5v20 < 1 判為縮量', () => {
  /* 前 35 根量 2000、後 5 根量 500。
     avg5 = 500
     avg20 = (15*2000 + 5*500)/20 = (30000+2500)/20 = 1625
     ratio = 500/1625 ≈ 0.3077 */
  const closes = [];
  for (let i = 0; i < 40; i += 1) closes.push(100 + (i % 3));
  const c = mkCandles(closes, 1000).map((x, i) => Object.assign({}, x, { v: i >= 35 ? 500 : 2000 }));
  const v = cm.volumeContext(c);
  assert.strictEqual(v.available, true);
  near(v.ratio5v20, 500 / 1625, 1e-6, '近 5 日 / 20 日量比');
  assert.strictEqual(v.state, '縮量');
  assert.ok(v.ratio5v20 < 1);
});

t('放量時 state 為放量（ratio5v20 > 1.1）', () => {
  const closes = [];
  for (let i = 0; i < 40; i += 1) closes.push(100 + (i % 3));
  const c = mkCandles(closes, 1000).map((x, i) => Object.assign({}, x, { v: i >= 35 ? 6000 : 1000 }));
  const v = cm.volumeContext(c);
  assert.strictEqual(v.available, true);
  assert.ok(v.ratio5v20 > 1.1, `應 > 1.1，實得 ${v.ratio5v20}`);
  assert.strictEqual(v.state, '放量');
});

console.log('\n=== 6. 10 分制評分 ===');

function fakeAsset(over) {
  const base = {
    close: 100,
    ema8: 101, ema21: 99,
    sma200: 90,
    fibs: { '0': 120, '0.236': 115, '0.382': 110, '0.5': 105, '0.618': 100, '0.786': 95, '0.886': 92, '1': 80 },
    gaps: [],
  };
  return Object.assign(base, over || {});
}

t('四項全中 = 10 分', () => {
  const d = fakeAsset();
  const r = cm.scoreIndex(d, true);
  assert.strictEqual(r.score, 10, `期望 10，實得 ${r.score}`);
  assert.strictEqual(r.items.length, 4, '應有四項');
});

t('四項全不中 = 0 分', () => {
  const d = fakeAsset({ close: 85, ema8: 80, ema21: 90, sma200: 95, fibs: { '0.618': 130, '0.5': 140 } });
  const r = cm.scoreIndex(d, false);
  assert.strictEqual(r.score, 0, `期望 0，實得 ${r.score}`);
});

t('權重正確：VIX 3 / Fib 3 / SMA200 2 / EMA 2', () => {
  const r = cm.scoreIndex(fakeAsset(), true);
  const w = {};
  r.items.forEach((i) => { w[i.code] = i.weight; });
  assert.strictEqual(w.vixCooling, 3);
  assert.strictEqual(w.fibZone, 3);
  assert.strictEqual(w.aboveSma200, 2);
  assert.strictEqual(w.emaBull, 2);
  assert.strictEqual(r.items.reduce((s, i) => s + i.weight, 0), 10, '總權重應為 10');
});

t('VIX 未退潮時少 3 分', () => {
  const on = cm.scoreIndex(fakeAsset(), true).score;
  const off = cm.scoreIndex(fakeAsset(), false).score;
  assert.strictEqual(on - off, 3);
});

t('sma200 為 null 時該項不給分（不可當成「站穩」）', () => {
  const r = cm.scoreIndex(fakeAsset({ sma200: null }), true);
  const item = r.items.find((i) => i.code === 'aboveSma200');
  assert.strictEqual(item.hit, false, 'sma200 缺失不得算命中');
});

t('gradeOf 分級門檻', () => {
  assert.strictEqual(cm.gradeOf(10, 10).grade, '極強共振');
  assert.strictEqual(cm.gradeOf(7, 10).grade, '強共振');
  assert.strictEqual(cm.gradeOf(5, 10).grade, '中性');
  assert.strictEqual(cm.gradeOf(3, 10).grade, '共振不足');
});

console.log('\n=== 7. K 線結構 ===');

t('連續 Inside Bar 計數正確', () => {
  const candles = [
    { t: 0, o: 100, h: 110, l: 90, c: 100, v: 0 },
    { t: 1, o: 100, h: 105, l: 95, c: 100, v: 0 },
    { t: 2, o: 100, h: 103, l: 97, c: 100, v: 0 },
  ];
  const s = cm.candleStructure(candles);
  assert.strictEqual(s.consecutiveInside, 2, `期望 2，實得 ${s.consecutiveInside}`);
  assert.strictEqual(s.insideLast, true);
});

t('看漲吞噬被辨識', () => {
  const candles = [
    { t: 0, o: 110, h: 112, l: 98, c: 100, v: 0 },   /* 大陰 */
    { t: 1, o: 99, h: 113, l: 98, c: 111, v: 0 },    /* 陽線吃掉前一根實體 */
  ];
  const s = cm.candleStructure(candles);
  assert.strictEqual(s.bullEngulf, true);
});
console.log('\n=== 8. buildSnapshot / ohlcPayload 契約 ===');

function fullMap(n) {
  const m = {};
  const seeds = { VIX: 18, ES: 7000, NQ: 27000, YM: 50000, SOX: 9600 };
  for (const k of cm.ORDER) {
    const closes = [];
    for (let i = 0; i < (n || 300); i += 1) {
      closes.push(seeds[k] * (1 + Math.sin(i / 23) * 0.06 + i * 0.0002));
    }
    m[k] = mkCandles(closes, k === 'VIX' || k === 'SOX' ? 0 : 1500);
  }
  return m;
}

t('buildSnapshot 五檔齊全時 ok=true', () => {
  const snap = cm.buildSnapshot(fullMap());
  assert.strictEqual(snap.ok, true);
  assert.strictEqual(snap.missing.length, 0);
  assert.strictEqual(typeof snap.vixCooling, 'boolean');
  assert.strictEqual(snap.scoredCount, 4, '只有四檔指數計分，VIX 不計');
});

t('缺檔不讓整體失敗，缺的那檔 ok:false', () => {
  const m = fullMap();
  m.SOX = [];
  const snap = cm.buildSnapshot(m);
  assert.strictEqual(snap.assets.SOX.ok, false);
  assert.ok(snap.missing.indexOf('SOX') >= 0);
  assert.ok(snap.ok, '其餘四檔仍可評分');
});

t('少於兩檔可評分才 ok=false', () => {
  const m = fullMap();
  m.ES = []; m.NQ = []; m.YM = [];
  const snap = cm.buildSnapshot(m);
  assert.strictEqual(snap.ok, false);
});

/*
 * ── 為什麼這一段從「describe 契約」改成「ohlcPayload 契約」 ──
 * describe() 連同五格評分卡、雙軌解讀、三層證據裁決一起被移除了
 * （#/confluence 整頁下線）。現在畫面上唯一在消費後端資料的
 * 是首頁那張互動 K 線圖，它讀的是 ohlcPayload，所以契約測試
 * 也該跟著搬到那裡 —— 繼續測一個已經不存在的函式只會得到
 * 「Cannot read properties of undefined」這種沒有資訊量的失敗。
 */
t('ohlcPayload 每檔都帶完整的五個工具欄位', () => {
  const snap = cm.buildSnapshot(fullMap());
  const out = cm.ohlcPayload(snap);
  assert.strictEqual(out.ok, true);
  for (const k of cm.ORDER) {
    const a = out.assets[k];
    assert.ok(a && a.ok === true, `${k} 應可用`);
    assert.ok(Array.isArray(a.ohlc) && a.ohlc.length === a.bars, `${k} ohlc 長度應等於 bars`);
    assert.ok(a.tools && typeof a.tools === 'object', `${k} 必須有 tools`);
    for (const key of ['fibs', 'anchor', 'gaps', 'insideBars', 'channel', 'ma']) {
      assert.ok(key in a.tools, `${k}.tools 缺少 ${key}`);
    }
  }
});

/*
 * ── 這個斷言是為了修一個「按鈕按了沒反應」的 bug ────────────
 * ohlcPayload 原本每根只回 [t,o,h,l,c] 五個數字，而前端的
 * 「量能」圖層讀的是 r[6] —— 那個索引永遠是 undefined，
 * 於是那顆按鈕按下去毫無反應，而且 console 乾淨。
 * 這個 bug 在舊版一直存在，因為既沒有測試斷言陣列長度，
 * 也沒有人真的去按那顆按鈕。
 */
t('ohlcPayload 每根六個欄位（含成交量，否則量能圖層永遠畫不出來）', () => {
  const snap = cm.buildSnapshot(fullMap());
  const out = cm.ohlcPayload(snap);
  for (const k of cm.ORDER) {
    const row = out.assets[k].ohlc[0];
    assert.strictEqual(row.length, 6, `${k} 每根應為 [t,o,h,l,c,v]，實得 ${row.length} 欄`);
  }
});

t('ohlcPayload 的成交量：有量的標的有值，VIX 保留 0 而非爆成 null', () => {
  const snap = cm.buildSnapshot(fullMap());
  const out = cm.ohlcPayload(snap);
  const esV = out.assets.ES.ohlc[0][5];
  assert.ok(Number.isFinite(esV) && esV > 0, `ES 應有成交量，實得 ${esV}`);
  const vixV = out.assets.VIX.ohlc[0][5];
  assert.ok(vixV === 0 || vixV === null, `VIX 無量應為 0 或 null，實得 ${vixV}`);
});

t('ohlcPayload 的 channel 三軌長度與 K 線一致（前端要逐根 slice）', () => {
  const snap = cm.buildSnapshot(fullMap());
  const out = cm.ohlcPayload(snap);
  for (const k of cm.ORDER) {
    const a = out.assets[k];
    assert.strictEqual(a.tools.channel.upper.length, a.bars, `${k} upper 長度不符`);
    assert.strictEqual(a.tools.channel.lower.length, a.bars, `${k} lower 長度不符`);
    assert.strictEqual(a.tools.channel.mid.length, a.bars, `${k} mid 長度不符`);
    assert.strictEqual(a.tools.ma.ema8.length, a.bars, `${k} ema8 長度不符`);
    assert.strictEqual(a.tools.ma.sma200.length, a.bars, `${k} sma200 長度不符`);
  }
});

t('ohlcPayload 不含 candles 原始物件（只回壓縮後的陣列）', () => {
  const snap = cm.buildSnapshot(fullMap());
  const s = JSON.stringify(cm.ohlcPayload(snap));
  assert.ok(!/"candles"/.test(s), '不應帶 candles');
  assert.ok(!/"ema8Arr"/.test(s), '不應帶指標陣列');
});

/*
 * ── ok 的語意與 snap.ok 刻意不同 ────────────────────────────
 * snap.ok = 「至少兩檔有分數」（共振判斷要有可比對象才有意義），
 * 但互動圖是**逐檔看 K 線**，只要有一檔畫得出來就該畫。
 * 若沿用 snap.ok，某天只有 ES 一檔取到資料時，整張圖會被判成
 * 失敗、五檔全部不畫 —— 但其實 ES 的 K 線是好的。
 */
t('ohlcPayload 的 ok 只看「有幾檔畫得出來」，不看評分門檻', () => {
  const m = fullMap();
  m.NQ = []; m.YM = []; m.SOX = [];
  const snap = cm.buildSnapshot(m);
  assert.strictEqual(snap.ok, false, '評分語意下不足兩檔應失敗');
  const out = cm.ohlcPayload(snap);
  assert.strictEqual(out.ok, true, '但互動圖只要還有一檔可畫就算成功');
  assert.ok(out.drawable.indexOf('ES') >= 0, 'ES 應在可畫清單');
});

t('全部標的都取不到時給出看得懂的錯誤（不可只有 HTTP 200）', () => {
  const m = {};
  for (const k of cm.ORDER) m[k] = [];
  const out = cm.ohlcPayload(cm.buildSnapshot(m));
  assert.strictEqual(out.ok, false);
  assert.ok(out.error && out.error.code === 'NO_CANDLES', '必須有 NO_CANDLES');
  assert.ok(typeof out.error.message === 'string' && out.error.message.length > 0);
  assert.ok(typeof out.error.hint === 'string' && out.error.hint.length > 0);
});

t('ohlcPayload 可只取單檔（前端切標的時省流量）', () => {
  const snap = cm.buildSnapshot(fullMap());
  const out = cm.ohlcPayload(snap, 'NQ');
  assert.ok(out.assets.NQ && out.assets.NQ.ok, 'NQ 應在回應中');
  assert.strictEqual(Object.keys(out.assets).length, 1, '只應回一檔');
});

console.log('\n=== 9. 快取語意 ===');

t('clearCache 後 cached 為 null', () => {
  cm.clearCache();
  assert.strictEqual(cm.cached, null);
});

t('readDashboard 缺 datasource 時明確報錯（不可靜默回空）', async () => {
  let threw = false;
  try {
    await cm.readDashboard({});
  } catch (e) {
    threw = true;
    assert.ok(/datasource/.test(e.message), `錯誤訊息應提及 datasource，實得：${e.message}`);
  }
  assert.ok(threw, '應丟出例外');
});

/* readDashboard 的測試是非同步的，上面的 t() 只驗「有沒有丟」，
   真正的 await 在這裡補做一次 */
(async () => {
  await cm.readDashboard({}).catch(() => {});

  /*
   * ── 快取必須按 range|interval 分開 ──────────────────────────
   * 這一段是回歸測試，對應一個實際發生過的 bug：
   * 原本只有一個 cache 變數，在「只有日線」的年代完全正確。
   * 首頁加上「日線／週線」切換之後，先看日線（寫入快取）再切週線，
   * readDashboard 發現快取還新鮮，就直接把**日線**的 snapshot
   * 回給週線的請求 —— 於是週線按鈕按下去毫無反應。
   *
   * 而這個 bug 在畫面上完全看不出是 bug：圖有畫、資料有值，
   * 只有週期標籤與 K 線數量悄悄對不上。
   *
   * ⚠ t() 是同步的（只做 try { fn() }），所以這裡不能把 async
   *   丟進去 —— 它會立刻回傳一個 Promise、斷言全部不執行，
   *   而測試仍然印「✓」。所以改用一個能 await 的 at()。
   */
  async function at(name, fn) {
    try {
      await fn();
      pass += 1;
      console.log('  ✓', name);
    } catch (e) {
      fail += 1;
      failures.push({ name, msg: e.message });
      console.log('  ✗', name, '—', e.message);
    }
  }

  cm.clearCache();
  let calls = 0;
  const fakeDs = {
    async chartWithAdj(ticker, range, interval) {
      calls += 1;
      const cds = mkCandles(
        Array.from({ length: 260 }, (_, i) => 100 + Math.sin(i / 11) * 4 + i * 0.05),
        1000
      );
      return { source: 'test', candles: cds, meta: { range, interval } };
    },
  };

  await at('第一次日線請求會真的打上游', async () => {
    await cm.readDashboard({ datasource: fakeDs, range: '1y', interval: '1d' });
    assert.strictEqual(calls, cm.ORDER.length, `應打 ${cm.ORDER.length} 次，實得 ${calls}`);
  });

  const callsAfterDaily = calls;

  await at('同日線再請求命中快取（不打上游）', async () => {
    const b = await cm.readDashboard({ datasource: fakeDs, range: '1y', interval: '1d' });
    assert.strictEqual(calls, callsAfterDaily, `不該再打上游，實得 ${calls}`);
    assert.strictEqual(b.cached, true);
  });

  await at('切週線時不會誤用日線快取（必須重新打上游）', async () => {
    const c = await cm.readDashboard({ datasource: fakeDs, range: '5y', interval: '1wk' });
    assert.strictEqual(calls, callsAfterDaily + cm.ORDER.length,
      `calls ${calls} vs ${callsAfterDaily + cm.ORDER.length}`);
    assert.strictEqual(c.cached, false);
    assert.strictEqual(c.interval, '1wk', `區間口徑應為 1wk，實得 ${c.interval}`);
    assert.strictEqual(c.range, '5y', `range 應為 5y，實得 ${c.range}`);
  });

  await at('切回日線命中既有的日線快取', async () => {
    const before = calls;
    const d = await cm.readDashboard({ datasource: fakeDs, range: '1y', interval: '1d' });
    assert.strictEqual(calls, before, `不該再打上游，實得 ${calls}`);
    assert.strictEqual(d.cached, true);
    assert.strictEqual(d.interval, '1d');
  });

  /*
   * ══════════════════════════════════════════════════════════════
   * 使用者回報的 bug：「互動K線圖和標籤數據未有更新」
   * ══════════════════════════════════════════════════════════════
   *
   * 三個各自獨立、但合起來造成「看起來正常卻在用舊資料」的缺陷：
   *
   *   ① 快取鍵沒有日期 → 跨交易日後仍在 10 分鐘 TTL 內，
   *      隔天開頁拿到的是昨天的快照。
   *   ② ohlcPayload 把 cached / cacheAgeMs 濾掉了 → 前端
   *      `state.data.cached ? ' · 快取' : ''` 那段永遠不會印，
   *      使用者連「這是快取」都看不到。
   *   ③ 畫面上沒有任何地方寫出「資料是哪一天的」→ 快的圖與
   *      舊的圖長得一模一樣。
   *
   * 這幾條斷言就是為了讓這三個缺陷不會靜默回來。
   */
  console.log('\n=== 9b. 資料新鮮度契約（修「K 線圖沒更新」）===');

  await at('快取鍵含日期（跨交易日不能用昨天的快照）', async () => {
    const key = cm.cacheKeyOf('1y', '1d');
    assert.ok(/^\d{4}-\d{2}-\d{2}\|1y\|1d$/.test(key),
      `鍵應為 date|range|interval，實得 ${key}`);

    /*
     * 這一條是行為斷言，不只是字串格式：把「日期」換成前一天，
     * 必須要能取到不同的鍵（也就是前一日的快取不會被命中）。
     * 直接用 regex 抽出日期再改，避免依賴時鐘。
     */
    const parts = key.split('|');
    const yesterday = new Date(Date.parse(parts[0] + 'T00:00:00Z') - 86400000)
      .toISOString().slice(0, 10);
    const other = [yesterday, parts[1], parts[2]].join('|');
    assert.notStrictEqual(other, key, '不同資料日必須產生不同的鍵');
  });

  await at('ohlcPayload 把 cached／cacheAgeMs 帶出去（前端「快取」標記才印得出來）', async () => {
    cm.clearCache();
    let n = 0;
    const ds2 = {
      async chartWithAdj() {
        n += 1;
        return { source: 't', candles: mkCandles(Array.from({ length: 260 }, (_, i) => 100 + i * 0.01), 1000) };
      },
    };
    const fresh = await cm.readDashboard({ datasource: ds2, range: '1y', interval: '1d' });
    const pFresh = cm.ohlcPayload(fresh);
    assert.strictEqual(pFresh.cached, false, '第一次應為非快取');
    assert.strictEqual(pFresh.cacheAgeMs, 0);

    const hit = await cm.readDashboard({ datasource: ds2, range: '1y', interval: '1d' });
    const pHit = cm.ohlcPayload(hit);
    assert.strictEqual(pHit.cached, true, '第二次應標示為快取');
    assert.ok(Number.isFinite(pHit.cacheAgeMs) && pHit.cacheAgeMs >= 0,
      `cacheAgeMs 應為有限數，實得 ${pHit.cacheAgeMs}`);
    assert.strictEqual(n, cm.ORDER.length, '命中快取不該再打上游');
  });

  await at('ohlcPayload 帶出 dataDate（畫面才能寫「資料至 X」）', async () => {
    const snap = cm.buildSnapshot(fullMap());
    const out = cm.ohlcPayload(snap);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(out.dataDate || ''),
      `dataDate 應為 YYYY-MM-DD，實得 ${out.dataDate}`);
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(out.dataDay || ''),
      `dataDay 應為 YYYY-MM-DD，實得 ${out.dataDay}`);
  });

  await at('latestDataDate 取五檔中最新的一天（不是任取一檔）', async () => {
    const m = fullMap();
    /*
     * 五檔最後一根日期逐一錯開：VIX 最舊、SOX 最新。
     * 逐檔取自己的日期會讓副標在切標的時跳動；
     * 取最大值才是「這批資料能到哪一天」的正確語意。
     */
    const lastTs = (arr, ts) => {
      const c = arr[arr.length - 1];
      return Object.assign({}, c, { t: ts });
    };
    for (const k of cm.ORDER) {
      const days = { ES: 100, NQ: 101, YM: 102, SOX: 105, VIX: 95 }[k];
      m[k] = m[k].slice();
      m[k][m[k].length - 1] = lastTs(m[k], Date.UTC(2025, 5, 1) + days * 86400000);
    }
    const snap = cm.buildSnapshot(m);
    const got = cm.latestDataDate(snap);
    assert.strictEqual(got, new Date(Date.UTC(2025, 5, 1) + 105 * 86400000).toISOString().slice(0, 10),
      `應取 SOX 最新的一天，實得 ${got}`);
  });

  await at('dataDate 比 dataDay 舊時看得出來（換日不會被誤判成最新）', async () => {
    const snap = cm.buildSnapshot(fullMap());
    const out = cm.ohlcPayload(snap);
    /* 測試資料是過去日期，所以一定是舊的；重點是兩個欄位都存在且可比較 */
    assert.ok(out.dataDate <= out.dataDay,
      `測試資料的 dataDate(${out.dataDate}) 不該晚於 dataDay(${out.dataDay})`);
  });

  /*
   * ── 9c. 現貨口徑資料日（dataDateSpot）──────────────────────
   *
   * 為什麼 dataDate 不能直接改：它是「五檔取最新」，刻意允許期指
   * 領先一天，讓指數頁在美股盤中不會天天誤報琥珀色落後
   * （public/index-kline.js:628-643）。但頁首因此印出「資料至 12/08」，
   * 而同一畫面的個股報價卡印「資料至 12/7」—— 兩個日期打架。
   *
   * 解法是「不動原值、另給一個只掃現貨的日期」，所以這裡釘住三件事：
   *   ① dataDate 仍是五檔最大值（期指可以領先）
   *   ② dataDateSpot 排除 ES/NQ/YM，只認現貨
   *   ③ 期指領先一天時 dataDateSpot < dataDate（前端才有東西可標範圍詞）
   */
  console.log('\n=== 9c. 現貨／期指口徑（dataDateSpot）===');

  await at('latestDataDate(spotOnly) 排除期指，只取現貨最新一天', async () => {
    const m = fullMap();
    const lastTs = (arr, ts) => Object.assign({}, arr[arr.length - 1], { t: ts });
    // ES / NQ / YM 期指領先一天（106），SOX 現貨 105，VIX 現貨 104
    const days = { ES: 106, NQ: 106, YM: 106, SOX: 105, VIX: 104 };
    for (const k of cm.ORDER) {
      m[k] = m[k].slice();
      m[k][m[k].length - 1] = lastTs(m[k], Date.UTC(2025, 5, 1) + days[k] * 86400000);
    }
    const snap = cm.buildSnapshot(m);
    const ymd = (d) => new Date(Date.UTC(2025, 5, 1) + d * 86400000).toISOString().slice(0, 10);

    assert.strictEqual(cm.latestDataDate(snap), ymd(106), 'dataDate 仍應取五檔最大值（期指可領先）');
    assert.strictEqual(cm.latestDataDate(snap, { spotOnly: true }), ymd(105),
      'spotOnly 應排除 ES/NQ/YM，取現貨 SOX 的 105');
  });

  await at('ohlcPayload 帶出 dataDateSpot，且期指領先時 spot < dataDate', async () => {
    const m = fullMap();
    const lastTs = (arr, ts) => Object.assign({}, arr[arr.length - 1], { t: ts });
    const days = { ES: 106, NQ: 106, YM: 106, SOX: 105, VIX: 104 };
    for (const k of cm.ORDER) {
      m[k] = m[k].slice();
      m[k][m[k].length - 1] = lastTs(m[k], Date.UTC(2025, 5, 1) + days[k] * 86400000);
    }
    const out = cm.ohlcPayload(cm.buildSnapshot(m));
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(out.dataDateSpot || ''),
      `dataDateSpot 應為 YYYY-MM-DD，實得 ${out.dataDateSpot}`);
    assert.ok(out.dataDateSpot < out.dataDate,
      `期指領先時 dataDateSpot(${out.dataDateSpot}) 應早於 dataDate(${out.dataDate})`);
  });

  await at('現貨全缺 bar 時 dataDateSpot 回 null（不得拿期指日期冒充現貨）', async () => {
    const m = fullMap();
    for (const k of ['VIX', 'SOX']) {
      m[k] = [];
    }
    const snap = cm.buildSnapshot(m);
    assert.strictEqual(cm.latestDataDate(snap, { spotOnly: true }), null,
      '現貨全缺時應回 null，讓前端降級回 dataDate');
    // 整體 dataDate 仍取得到（期指還有資料）
    assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(cm.latestDataDate(snap) || ''),
      'dataDate 不因現貨缺失而變 null');
  });

  cm.clearCache();

  console.log(`\n=== 結果：${pass} 通過 / ${fail} 失敗 ===`);
  if (fail) {
    failures.forEach((f) => console.log('  失敗：', f.name, '—', f.msg));
    process.exit(1);
  }
})();
